import { NextRequest, NextResponse } from "next/server";
import { EnsoClient } from "@ensofinance/sdk";
import {
  assertValidEnsoIntentRequest,
  getIntentVault,
  protectEnsoIntentResponse,
  type EnsoIntentResponse,
} from "@/lib/enso-intents";
import { assertAddress, assertPositiveAmount, assertTokenAddress, failValidation, isHexAddress } from "@/lib/enso-intent-validation";
import { ENSO_PRICE_MAX_ADDRESSES, fetchPricesInBatches } from "@/lib/enso-price-batches";
import {
  dedupeEnsoPrices,
  ensoPricesCacheIdentity,
  ensoPricesCacheKey,
  readCachedEnsoPrices,
  writeCachedEnsoPrices,
} from "@/lib/enso-prices-cache";
import { redactUrlsInText } from "@/lib/rpc-redact";
import { isCrossSiteBrowserRequest } from "@/lib/request-origin";
import { safeLogData, upstreamErrorBody } from "@/lib/safe-log";
import { getExternalVaultConfig, LLAMA_AIRFORCE, TOKENS } from "@/config/vaults";

export const dynamic = "force-dynamic";

const CHAIN_ID = 1;

// Server-side Enso client — API key is never exposed to the browser
const ensoClient = new EnsoClient({
  apiKey: process.env.ENSO_API_KEY || "",
});

// Simple origin check to prevent external abuse
const ALLOWED_ORIGINS = [
  "https://yldfi.co",
  "https://www.yldfi.co",
  ...(process.env.NODE_ENV === "development" ? ["http://localhost:3000"] : []),
];

function getCorsHeaders(request: NextRequest): Record<string, string> {
  const origin = request.headers.get("origin") ?? "";
  const isAllowed = ALLOWED_ORIGINS.includes(origin);
  return {
    "Access-Control-Allow-Origin": isAllowed ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}

function getFriendlyEnsoError(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes("could not quote shortcuts") || lower.includes("could not quote")) {
    return "No swap route could be quoted for this transaction. Increase the amount, increase slippage, or use a different token.";
  }
  return message;
}

import { createSharedRateLimiter, getClientIp } from "@/lib/rate-limit";
import { EnsoUnavailableError, ensoBudgetExhausted, ensoMethodCost, isEnsoAccountRefusal, isEnsoUnavailable, markEnsoUnavailable, spendEnsoBudget } from "@/lib/enso";
import { ZAPS_UNAVAILABLE_CODE, ZAPS_UNAVAILABLE_MESSAGE } from "@/lib/zap-availability";
import { CACHE_WORKER_ENSO_STATUS_PATH, getCacheWorkerFetch } from "@/lib/cache-worker";

const isRateLimited = createSharedRateLimiter("RL_ENSO", 120);

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: getCorsHeaders(request) });
}

/**
 * Site-wide daily budget (shared D1 counter), charged right before an upstream
 * Enso call, after validation: unknown or retired methods, bad input and cache
 * hits cost nothing. Past the budget, throws EnsoUnavailableError (the catch
 * below answers with the neutral 503) and opens this isolate's breaker.
 */
async function chargeEnsoBudget(method: string): Promise<void> {
  if (await spendEnsoBudget(ensoMethodCost(method))) return;
  markEnsoUnavailable();
  console.error(`[Enso Proxy] ${method} refused: daily budget reached`);
  throw new EnsoUnavailableError();
}

/** The cache worker's probe result, if it says unavailable and is under 45 minutes old. Fails open. */
async function sharedEnsoUnavailable(): Promise<boolean> {
  const fetchCacheWorker = getCacheWorkerFetch();
  if (!fetchCacheWorker) return false;
  try {
    const response = await fetchCacheWorker(CACHE_WORKER_ENSO_STATUS_PATH, { signal: AbortSignal.timeout(2_000) });
    if (!response.ok) return false;
    const status = (await response.json()) as { available?: unknown; checkedAt?: unknown };
    const at = typeof status.checkedAt === "string" ? Date.parse(status.checkedAt) : NaN;
    return status.available === false && Number.isFinite(at) && Date.now() - at < 45 * 60 * 1000;
  } catch {
    return false;
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ method: string }> }
) {
  const { method } = await params;
  const cors = getCorsHeaders(request);

  if (isCrossSiteBrowserRequest(request)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: cors });
  }

  const clientIp = getClientIp(request);
  if (await isRateLimited(clientIp)) {
    return NextResponse.json(
      { error: "Rate limit exceeded" },
      { status: 429, headers: cors }
    );
  }

  // Availability check for the UI: no upstream call. Unavailable if this
  // isolate's breaker is open or the cache worker's shared probe says so.
  if (method === "status") {
    const sharedDown = (await sharedEnsoUnavailable()) || (await ensoBudgetExhausted());
    if (sharedDown) markEnsoUnavailable();
    return NextResponse.json(
      { available: !(sharedDown || isEnsoUnavailable()) },
      { headers: { ...cors, "Cache-Control": "no-store" } }
    );
  }

  // Breaker open: answer at once, without an upstream call.
  if (isEnsoUnavailable()) {
    return NextResponse.json(
      { error: ZAPS_UNAVAILABLE_MESSAGE, code: ZAPS_UNAVAILABLE_CODE },
      { status: 503, headers: { ...cors, "Retry-After": "300" } }
    );
  }

  if (!process.env.ENSO_API_KEY) {
    return NextResponse.json(
      { error: "Enso API key not configured" },
      { status: 500, headers: cors }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body" },
      { status: 400, headers: cors }
    );
  }

  try {
    switch (method) {
      case "intent": {
        assertValidEnsoIntentRequest(body);
        await chargeEnsoBudget(method);
        const intentStartedAt = Date.now();
        const respond = (response: EnsoIntentResponse) => {
          const protectedResponse = protectEnsoIntentResponse(body, response);
          console.log("[Enso Proxy] intent timing", JSON.stringify({
            intent: body.intent,
            ms: Date.now() - intentStartedAt,
            ok: true,
          }));
          return NextResponse.json(protectedResponse, { headers: cors });
        };

        const {
          fetchAnyFromBeefyRoute,
          fetchAnyFromErc4626ExternalVaultRoute,
          fetchAnyFromLpxCvxRoute,
          fetchAnyFromPxCvxRoute,
          fetchAnyFromUCvxRoute,
          fetchAnyFromUCrvRoute,
          fetchAnyToExternalVaultRoute,
          fetchAnyToLpxCvxRoute,
          fetchAnyToPxCvxRoute,
          fetchExternalVaultZapInRoute,
          fetchLpxCvxZapInRoute,
          fetchPxCvxTokenZapInRoute,
          fetchLegacyMorphoWrapRoute,
          fetchLegacyMorphoZapInRoute,
          fetchPxCvxZapInRoute,
          fetchPxCvxZapOutRoute,
          fetchRoute,
          fetchSpecialTokenToExternalVaultRoute,
          fetchSpecialTokenToIlliquidRoute,
          fetchYldVaultToExternalVaultRoute,
          fetchYldVaultToIlliquidRoute,
          fetchYscvxCrvLpMigrateRoute,
          fetchYscvxCrvLpZapInRoute,
          fetchYscvxCrvLpZapOutRoute,
          fetchCurveLpMigrateRoute,
          fetchCurveLpZapInRoute,
          fetchCurveLpZapOutRoute,
          fetchZapInRoute,
          fetchZapOutRoute,
          fetchVaultToVaultRoute,
        } = await import("@/lib/enso");

        try {
        switch (body.intent) {
          case "plainTokenSwap": {
            const route = await fetchRoute({
              fromAddress: body.fromAddress,
              tokenIn: body.tokenIn,
              tokenOut: body.tokenOut,
              amountIn: body.amountIn,
              slippage: body.slippage,
              receiver: body.receiver ?? body.fromAddress,
            });
            return respond(route);
          }

          case "yldVaultZapIn": {
            const vault = getIntentVault(body.vaultAddress);
            if (!vault) throw new Error("vaultAddress must be a known YLD vault");

            const bundle = await fetchZapInRoute({
              fromAddress: body.fromAddress,
              vaultAddress: body.vaultAddress,
              inputToken: body.inputToken,
              amountIn: body.amountIn,
              slippage: body.slippage,
              underlyingToken: vault.assetAddress,
            });
            return respond(bundle);
          }

          case "yldVaultZapOut": {
            const vault = getIntentVault(body.vaultAddress);
            if (!vault) throw new Error("vaultAddress must be a known YLD vault");

            const bundle = await fetchZapOutRoute({
              fromAddress: body.fromAddress,
              vaultAddress: body.vaultAddress,
              outputToken: body.outputToken,
              amountIn: body.amountIn,
              slippage: body.slippage,
              underlyingToken: vault.assetAddress,
            });
            return respond(bundle);
          }

          case "yldVaultToPxCvxVault":
          case "pxCvxVaultToYldVault": {
            const sourceVault = getIntentVault(body.sourceVault);
            const targetVault = getIntentVault(body.targetVault);
            if (!sourceVault || !targetVault) {
              throw new Error("sourceVault and targetVault must be known YLD vaults");
            }

            const bundle = await fetchVaultToVaultRoute({
              fromAddress: body.fromAddress,
              sourceVault: body.sourceVault,
              targetVault: body.targetVault,
              amountIn: body.amountIn,
              sourceUnderlyingToken: sourceVault.assetAddress,
              targetUnderlyingToken: targetVault.assetAddress,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "pxCvxZapIn": {
            const bundle = await fetchPxCvxZapInRoute({
              fromAddress: body.fromAddress,
              vaultAddress: body.vaultAddress,
              inputToken: body.inputToken,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "pxCvxZapOut": {
            const bundle = await fetchPxCvxZapOutRoute({
              fromAddress: body.fromAddress,
              vaultAddress: body.vaultAddress,
              outputToken: body.outputToken,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "externalVaultZapInToYld": {
            const bundle = await fetchExternalVaultZapInRoute({
              fromAddress: body.fromAddress,
              vaultAddress: body.vaultAddress,
              externalVaultAddress: body.externalVaultAddress,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "illiquidToYldVault": {
            const input = body.inputToken.toLowerCase();
            const routeParams = {
              fromAddress: body.fromAddress,
              vaultAddress: body.vaultAddress,
              amountIn: body.amountIn,
              slippage: body.slippage,
            };
            const bundle = input === TOKENS.LPXCVX.toLowerCase()
              ? await fetchLpxCvxZapInRoute(routeParams)
              : await fetchPxCvxTokenZapInRoute(routeParams);
            return respond(bundle);
          }

          case "anyToExternalVault": {
            const bundle = await fetchAnyToExternalVaultRoute({
              fromAddress: body.fromAddress,
              inputToken: body.inputToken,
              externalVaultAddress: body.externalVaultAddress,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "yldVaultToExternalVault": {
            const sourceVault = getIntentVault(body.sourceVault);
            const targetVault = getExternalVaultConfig(body.targetVault);
            if (!sourceVault || !targetVault) {
              throw new Error("sourceVault and targetVault must be known vaults");
            }

            const bundle = await fetchYldVaultToExternalVaultRoute({
              fromAddress: body.fromAddress,
              sourceVault: body.sourceVault,
              sourceUnderlying: sourceVault.assetAddress,
              targetVault: targetVault.address,
              targetUnderlying: targetVault.underlying,
              targetInterface: targetVault.interface,
              targetSymbol: targetVault.symbol,
              targetProtocol: targetVault.protocol,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "yldVaultToIlliquid": {
            const sourceVault = getIntentVault(body.sourceVault);
            if (!sourceVault) throw new Error("sourceVault must be a known YLD vault");

            const bundle = await fetchYldVaultToIlliquidRoute({
              fromAddress: body.fromAddress,
              sourceVault: body.sourceVault,
              sourceUnderlying: sourceVault.assetAddress,
              outputToken: body.outputToken,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "specialTokenToExternalVault": {
            const bundle = await fetchSpecialTokenToExternalVaultRoute({
              fromAddress: body.fromAddress,
              inputToken: body.inputToken,
              outputVault: body.outputVault,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "specialTokenToIlliquid": {
            const bundle = await fetchSpecialTokenToIlliquidRoute({
              fromAddress: body.fromAddress,
              inputToken: body.inputToken,
              outputToken: body.outputToken,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "externalVaultToAny": {
            const config = getExternalVaultConfig(body.externalVaultAddress);
            if (!config) throw new Error("externalVaultAddress must be a known external vault");

            const bundle =
              config.address.toLowerCase() === LLAMA_AIRFORCE.UCVX.toLowerCase()
                ? await fetchAnyFromUCvxRoute({
                    fromAddress: body.fromAddress,
                    outputToken: body.outputToken,
                    amountIn: body.amountIn,
                    slippage: body.slippage,
                  })
                : config.interface === "ucrv"
                  ? await fetchAnyFromUCrvRoute({
                      fromAddress: body.fromAddress,
                      outputToken: body.outputToken,
                      amountIn: body.amountIn,
                      slippage: body.slippage,
                    })
                  : config.interface === "beefy"
                    ? await fetchAnyFromBeefyRoute({
                        fromAddress: body.fromAddress,
                        beefyVault: config.address,
                        beefyVaultUnderlying: config.underlying,
                        beefyVaultSymbol: config.symbol,
                        outputToken: body.outputToken,
                        amountIn: body.amountIn,
                        slippage: body.slippage,
                      })
                    : await fetchAnyFromErc4626ExternalVaultRoute({
                        fromAddress: body.fromAddress,
                        externalVault: config.address,
                        externalVaultUnderlying: config.underlying,
                        outputToken: body.outputToken,
                        amountIn: body.amountIn,
                        slippage: body.slippage,
                        protocolLabel: config.protocol,
                      });
            return respond(bundle);
          }

          case "illiquidToAny": {
            const input = body.inputToken.toLowerCase();
            const bundle =
              input === TOKENS.PXCVX.toLowerCase()
                ? await fetchAnyFromPxCvxRoute({
                    fromAddress: body.fromAddress,
                    outputToken: body.outputToken,
                    amountIn: body.amountIn,
                    slippage: body.slippage,
                  })
                : await fetchAnyFromLpxCvxRoute({
                    fromAddress: body.fromAddress,
                    outputToken: body.outputToken,
                    amountIn: body.amountIn,
                    slippage: body.slippage,
                  });
            return respond(bundle);
          }

          case "anyToIlliquid": {
            const output = body.outputToken.toLowerCase();
            const bundle =
              output === TOKENS.PXCVX.toLowerCase()
                ? await fetchAnyToPxCvxRoute({
                    fromAddress: body.fromAddress,
                    inputToken: body.inputToken,
                    amountIn: body.amountIn,
                    slippage: body.slippage,
                  })
                : await fetchAnyToLpxCvxRoute({
                    fromAddress: body.fromAddress,
                    inputToken: body.inputToken,
                    amountIn: body.amountIn,
                    slippage: body.slippage,
                  });
            return respond(bundle);
          }

          case "legacyMorphoWrap": {
            const bundle = await fetchLegacyMorphoWrapRoute({
              fromAddress: body.fromAddress,
              outputToken: body.outputToken,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "legacyMorphoZapIn": {
            const vault = getIntentVault(body.vaultAddress);
            if (!vault) throw new Error("vaultAddress must be a known YLD vault");

            const bundle = await fetchLegacyMorphoZapInRoute({
              fromAddress: body.fromAddress,
              vaultAddress: body.vaultAddress,
              amountIn: body.amountIn,
              slippage: body.slippage,
              underlyingToken: vault.assetAddress,
            });
            return respond(bundle);
          }

          case "yscvxCrvLpZapIn": {
            const bundle = await fetchYscvxCrvLpZapInRoute({
              fromAddress: body.fromAddress,
              inputToken: body.inputToken,
              outputToken: body.outputToken,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "yscvxCrvLpZapOut": {
            const bundle = await fetchYscvxCrvLpZapOutRoute({
              fromAddress: body.fromAddress,
              inputToken: body.inputToken,
              outputToken: body.outputToken,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "yscvxCrvLpMigrate": {
            const bundle = await fetchYscvxCrvLpMigrateRoute({
              fromAddress: body.fromAddress,
              inputToken: body.inputToken,
              outputToken: body.outputToken,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "curveLpZapIn": {
            const bundle = await fetchCurveLpZapInRoute({
              fromAddress: body.fromAddress,
              inputToken: body.inputToken,
              outputToken: body.outputToken,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "curveLpZapOut": {
            const bundle = await fetchCurveLpZapOutRoute({
              fromAddress: body.fromAddress,
              inputToken: body.inputToken,
              outputToken: body.outputToken,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "curveLpMigrate": {
            const bundle = await fetchCurveLpMigrateRoute({
              fromAddress: body.fromAddress,
              inputToken: body.inputToken,
              outputToken: body.outputToken,
              amountIn: body.amountIn,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          case "yldVaultToVault": {
            const sourceVault = getIntentVault(body.sourceVault);
            const targetVault = getIntentVault(body.targetVault);
            if (!sourceVault || !targetVault) {
              throw new Error("sourceVault and targetVault must be known YLD vaults");
            }

            const bundle = await fetchVaultToVaultRoute({
              fromAddress: body.fromAddress,
              sourceVault: body.sourceVault,
              targetVault: body.targetVault,
              amountIn: body.amountIn,
              sourceUnderlyingToken: sourceVault.assetAddress,
              targetUnderlyingToken: targetVault.assetAddress,
              slippage: body.slippage,
            });
            return respond(bundle);
          }

          default:
            throw new Error(`Unhandled Enso intent: ${(body as { intent: string }).intent}`);
        }
        } catch (error) {
          console.log("[Enso Proxy] intent timing", JSON.stringify({
            intent: body.intent,
            ms: Date.now() - intentStartedAt,
            ok: false,
          }));
          throw error;
        }
      }

      case "route": {
        return NextResponse.json(
          { error: "Raw Enso routes are disabled; use /api/enso/intent" },
          { status: 410, headers: cors }
        );
      }

      case "quote": {
        // Output estimate only: Enso's quoter returns no calldata, costs about half a route
        // and has its own rate limit.
        const [tokenIn] = Array.isArray(body.tokenIn) ? body.tokenIn : [];
        const [tokenOut] = Array.isArray(body.tokenOut) ? body.tokenOut : [];
        const [amountIn] = Array.isArray(body.amountIn) ? body.amountIn : [];
        if (![body.tokenIn, body.tokenOut, body.amountIn].every((v) => Array.isArray(v) && v.length === 1)) {
          failValidation("tokenIn, tokenOut and amountIn must each be a single-element array");
        }
        assertAddress(body.fromAddress, "fromAddress");
        assertTokenAddress(tokenIn, "tokenIn");
        assertTokenAddress(tokenOut, "tokenOut");
        assertPositiveAmount(amountIn);
        const ignoreAggregators = body.ignoreAggregators;
        if (ignoreAggregators !== undefined && !(Array.isArray(ignoreAggregators) && ignoreAggregators.every((a) => typeof a === "string"))) {
          failValidation("ignoreAggregators must be an array of strings");
        }
        await chargeEnsoBudget(method);
        const quoteData = await ensoClient.getQuoteData({
          chainId: CHAIN_ID,
          fromAddress: body.fromAddress,
          routingStrategy: "router",
          tokenIn: [tokenIn],
          tokenOut: [tokenOut],
          amountIn: [amountIn],
          ignoreAggregators: ignoreAggregators as string[] | undefined,
        });
        return NextResponse.json({
          amountOut: String(quoteData.amountOut),
          priceImpact: quoteData.priceImpact != null ? Number(quoteData.priceImpact) : undefined,
          route: quoteData.route.map((hop) => ({
            action: hop.action,
            protocol: hop.protocol,
            tokenIn: hop.tokenIn as string[],
            tokenOut: hop.tokenOut as string[],
          })),
        }, { headers: cors });
      }

      case "bundle": {
        return NextResponse.json(
          { error: "Raw Enso bundle actions are disabled; use /api/enso/intent" },
          { status: 410, headers: cors }
        );
      }

      case "tokens": {
        if (body.chainId !== undefined && body.chainId !== CHAIN_ID) {
          failValidation("chainId must be 1");
        }
        if (body.type !== undefined && body.type !== "base" && body.type !== "defi") {
          failValidation("type must be \"base\" or \"defi\"");
        }
        const page = body.page;
        if (page !== undefined && !(typeof page === "number" && Number.isInteger(page) && page >= 1 && page <= 100)) {
          failValidation("page must be an integer between 1 and 100");
        }
        if (body.includeMetadata !== undefined && typeof body.includeMetadata !== "boolean") {
          failValidation("includeMetadata must be a boolean");
        }
        await chargeEnsoBudget(method);
        const tokenData = await ensoClient.getTokenData({
          chainId: CHAIN_ID,
          type: body.type as "base" | "defi" | undefined,
          page: page as number | undefined,
          includeMetadata: body.includeMetadata as boolean | undefined,
        });
        return NextResponse.json(tokenData, { headers: cors });
      }

      case "prices": {
        const addresses = body.addresses;
        if (!Array.isArray(addresses) || !addresses.every(isHexAddress)) {
          failValidation("addresses must be an array of token addresses");
        }
        if (addresses.length > ENSO_PRICE_MAX_ADDRESSES) {
          failValidation(`at most ${ENSO_PRICE_MAX_ADDRESSES} addresses per request`);
        }
        // Bursts of identical requests would each fan out into several sequential Enso
        // calls; serve repeats from a short-lived cache instead.
        const cacheKey = ensoPricesCacheKey(addresses);
        const cacheIdentity = ensoPricesCacheIdentity(addresses);
        const cached = await readCachedEnsoPrices(cacheKey, cacheIdentity);
        if (cached !== null) {
          return NextResponse.json(cached, {
            headers: { ...cors, "X-Enso-Price-Cache": "hit" },
          });
        }
        // Batched: one Enso GET with hundreds of addresses fails with HTTP 431.
        // dedupeEnsoPrices collapses concurrent identical requests onto one fan-out.
        await chargeEnsoBudget(method);
        const priceData = await dedupeEnsoPrices(cacheKey, cacheIdentity, async () => {
          const data = await fetchPricesInBatches(addresses, (batch) =>
            ensoClient.getMultiplePriceData({ chainId: CHAIN_ID, addresses: batch as `0x${string}`[] }),
          );
          await writeCachedEnsoPrices(cacheKey, cacheIdentity, data);
          return data;
        });
        return NextResponse.json(priceData, {
          headers: { ...cors, "X-Enso-Price-Cache": "miss" },
        });
      }

      case "balances": {
        assertAddress(body.eoaAddress, "eoaAddress");
        await chargeEnsoBudget(method);
        const balances = await ensoClient.getBalances({
          chainId: CHAIN_ID,
          eoaAddress: body.eoaAddress,
          useEoa: true,
        });
        return NextResponse.json(balances, { headers: cors });
      }

      case "curve-lp": {
        assertAddress(body.address, "address");
        const { resolveVerifiedCurveLpTarget } = await import("@/lib/enso");
        let incomplete = false;
        const target = await resolveVerifiedCurveLpTarget(body.address, () => {
          incomplete = true;
        });
        return NextResponse.json({ target, ...(incomplete ? { incomplete: true } : {}) }, { headers: cors });
      }

      default:
        return NextResponse.json(
          { error: `Unknown method: ${method}` },
          { status: 404, headers: cors }
        );
    }
  } catch (error: unknown) {
    // Account-level refusal (some calls bypass the client queue): open the
    // breaker and answer neutrally; no upstream text reaches the browser.
    if (error instanceof EnsoUnavailableError || isEnsoAccountRefusal(error)) {
      if (!(error instanceof EnsoUnavailableError)) markEnsoUnavailable();
      console.error(`[Enso Proxy] ${method} unavailable: account-level refusal; breaker open`);
      return NextResponse.json(
        { error: ZAPS_UNAVAILABLE_MESSAGE, code: ZAPS_UNAVAILABLE_CODE },
        { status: 503, headers: { ...cors, "Retry-After": "300" } }
      );
    }
    const err = error as { statusCode?: number; message?: string };
    const status = err.statusCode || 500;
    const message = redactUrlsInText(getFriendlyEnsoError(err.message || "Enso API error"));
    console.error(`[Enso Proxy] ${method} error:`, {
      status,
      message: safeLogData(err.message) ?? message,
      upstream: safeLogData(upstreamErrorBody(error)),
    });
    return NextResponse.json({ error: message }, { status, headers: cors });
  }
}
