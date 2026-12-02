"use client";

import { useQuery } from "@tanstack/react-query";
import { useAccount, usePublicClient } from "wagmi";
import { encodeFunctionData, parseUnits, formatUnits } from "viem";
import {
  fetchRoute,
  fetchZapInRoute,
  fetchZapOutRoute,
  fetchVaultToVaultRoute,
  fetchYldVaultToExternalVaultRoute,
  fetchPxCvxZapInRoute,
  fetchPxCvxZapOutRoute,
  fetchExternalVaultZapInRoute,
  fetchLpxCvxZapInRoute,
  fetchPxCvxTokenZapInRoute,
  fetchAnyToPxCvxRoute,
  fetchAnyToLpxCvxRoute,
  fetchAnyToExternalVaultRoute,
  fetchAnyFromPxCvxRoute,
  fetchAnyFromLpxCvxRoute,
  fetchAnyFromUCvxRoute,
  fetchAnyFromErc4626ExternalVaultRoute,
  fetchAnyFromUCrvRoute,
  fetchAnyFromBeefyRoute,
  fetchSpecialTokenToIlliquidRoute,
  fetchSpecialTokenToExternalVaultRoute,
  fetchYldVaultToIlliquidRoute,
  fetchYscvxCrvLpMigrateRoute,
  fetchYscvxCrvLpZapInRoute,
  fetchYscvxCrvLpZapOutRoute,
  fetchCurveLpMigrateRoute,
  fetchCurveLpZapInRoute,
  fetchCurveLpZapOutRoute,
  fetchVerifiedCurveLpTarget,
  computeCurveLpUsdPrice,
  readCurveTargetPricePerShare,
  readCurveTwoCoinPoolState,
  type VerifiedCurveLpTarget,
  fetchLegacyMorphoWrapRoute,
  fetchLegacyMorphoZapInRoute,
  computeYscvxCrvLpUsdPrice,
  readTargetLpPricePerShare,
  readYscvxCrvPoolState,
  previewUCrvWithdraw,
  previewBeefyWithdraw,
  fetchTokenPrices,
  fetchQuote,
  getTokenDecimals,
  getPxCvxSwapRate,
  getLpxCvxToCvxSwapRate,
  isYldfiVault,
  isPxCvxToken,
  isLpxCvxToken,
  isLegacyMorphoToken,
  MORPHO_TOKEN_ADDRESS,
  getTokenSymbol,
} from "@/lib/enso";
import {
  TOKENS,
  YSCVXCRV_LP,
  getVaultByAddress,
  getYscvxCrvLpTarget,
  isExternalVaultToken,
  getExternalVaultConfig as getExternalVaultConfigFn,
  isVaultEntryDisabled,
} from "@/config/vaults";
import { useVaultCache } from "@/hooks/useVaultCache";
import { PUBLIC_RPC_URLS } from "@/config/rpc";
import { ERC4626_ABI, VAULT_ABI } from "@/lib/abis";
import { isRetryableQuoteError } from "@/lib/quote-errors";
import { needsPriceImpactConfirm } from "@/components/PriceImpactConfirmModal";
import {
  annotateEnsoStepSlippage,
  assertBundleMatchesRouteEstimate,
  assertZapQuoteVerifiable,
  withBundleDepositAmount,
  assertBundleOutputMatchesEstimate,
  calculateCvxLegPriceImpact,
  calculateRoutePriceImpact,
  calculateValueDeltaImpact,
} from "@/lib/price-impact";
import type { EnsoToken, ZapQuote, RouteInfo, RouteStep } from "@/types/enso";

interface UseUniversalZapParams {
  inputToken: EnsoToken | null;
  outputToken: EnsoToken | null;
  inputAmount: string;
  slippage?: string;
  paused?: boolean;
  /**
   * Re-quote every 60 s while true (default). Each quote costs ~30-45 Enso
   * credits, so the zap page turns this off when the user is idle.
   */
  autoRefresh?: boolean;
}

function buildSimpleRouteInfo(
  inputSymbol: string,
  outputSymbol: string,
): RouteInfo {
  return {
    steps: [
      {
        tokenSymbol: inputSymbol,
        action: "Swap",
        description: `${inputSymbol} for ${outputSymbol}`,
        protocol: "Enso",
      },
      {
        tokenSymbol: outputSymbol,
        action: "Receive",
        description: "tokens",
        protocol: "Enso",
      },
    ],
  };
}

// convertToAssets(uint256) selector + uint256(1e18) zero-padded to 32 bytes
const CONVERT_TO_ASSETS_1E18_CALLDATA =
  "0x07a2d13a0000000000000000000000000000000000000000000000000de0b6b3a7640000";

async function readPpsViaRpc(vaultAddress: string): Promise<number | null> {
  const rpcUrls = [
    PUBLIC_RPC_URLS.publicnode,
    PUBLIC_RPC_URLS.onerpc,
    PUBLIC_RPC_URLS.payload,
    PUBLIC_RPC_URLS.drpc,
  ].filter(Boolean);
  for (const url of rpcUrls) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_call",
          params: [{ to: vaultAddress, data: CONVERT_TO_ASSETS_1E18_CALLDATA }, "latest"],
        }),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as { result?: string };
      if (json.result && json.result !== "0x") {
        return Number(BigInt(json.result)) / 1e18;
      }
    } catch {
      // try next RPC
    }
  }
  return null;
}

async function getAssetsPerShare(
  publicClient: ReturnType<typeof usePublicClient>,
  vaultAddress: `0x${string}`,
  vaultCachePps?: number | null,
): Promise<number | null> {
  // Prefer cache value (updated by worker every minute, doesn't depend on the
  // user's connected chain/RPC).
  if (vaultCachePps != null && vaultCachePps > 0) return vaultCachePps;
  // Try wagmi's publicClient first (uses configured transport), then fall back
  // to direct RPC calls — ensures this works even if wagmi's client is in a
  // weird state or the user's wallet chain isn't mainnet.
  if (publicClient) {
    try {
      const oneShare = BigInt(10 ** 18);
      const assets = await publicClient.readContract({
        address: vaultAddress,
        abi: ERC4626_ABI,
        functionName: "convertToAssets",
        args: [oneShare],
      });
      return Number(assets) / 1e18;
    } catch {
      // fall through to direct RPC
    }
  }
  return readPpsViaRpc(vaultAddress);
}

async function getPrices(addresses: string[]): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  if (addresses.length === 0) return out;
  const lpTargetsRequested = addresses
    .map((a) => getYscvxCrvLpTarget(a))
    .filter((t): t is NonNullable<typeof t> => t !== undefined);
  const needsLpNav = lpTargetsRequested.length > 0;
  const fetchAddrs = needsLpNav
    ? Array.from(new Set([...addresses, YSCVXCRV_LP.CRV, TOKENS.CVXCRV]))
    : addresses;

  try {
    const prices = await fetchTokenPrices(fetchAddrs);
    for (const p of prices) out.set(p.address.toLowerCase(), p.price);
  } catch {
    // swallow
  }
  for (const a of addresses) {
    if (!out.has(a.toLowerCase())) out.set(a.toLowerCase(), null);
  }

  // Price Curve yscvxCRV/CRV LP and its 4 gauge/vault wrappers on-chain from
  // live pool balances + yscvxCRV.convertToAssets(1e18), since Enso often lacks
  // feeds for gauge/vault wrappers and Curve's USD feed can drift from market.
  if (needsLpNav) {
    const crvPx = out.get(YSCVXCRV_LP.CRV.toLowerCase()) ?? null;
    const cvxCrvPx = out.get(TOKENS.CVXCRV.toLowerCase()) ?? null;
    if (crvPx !== null && cvxCrvPx !== null) {
      try {
        const poolState = await readYscvxCrvPoolState();
        const ppsList = await Promise.all(
          lpTargetsRequested.map((t) => readTargetLpPricePerShare(t)),
        );
        lpTargetsRequested.forEach((target, idx) => {
          const usd = computeYscvxCrvLpUsdPrice({
            state: poolState,
            crvUsd: crvPx,
            cvxCrvUsd: cvxCrvPx,
            targetPps: ppsList[idx],
          });
          if (usd > 0) {
            out.set(target.address.toLowerCase(), usd);
          }
        });
        const yscvxCrvKey = YSCVXCRV_LP.YSCVXCRV.toLowerCase();
        if (addresses.some((a) => a.toLowerCase() === yscvxCrvKey)) {
          out.set(yscvxCrvKey, (Number(poolState.yscvxCrvAssetsPerShare) / 1e18) * cvxCrvPx);
        }
      } catch {
        // fall back to whatever Enso returned
      }
    }
  }

  // For pxCVX / lpxCVX the Curve pool mid-rate is the authoritative
  // price (these tokens trade on one pool each, and Enso's aggregator feed can
  // lag by a few percent). We OVERRIDE any Enso value with a fresh Curve-derived
  // price when we have a CVX reference price. Falls back to whatever Enso
  // returned if the pool query fails.
  const cvxKey = TOKENS.CVX.toLowerCase();
  const pxCvxKey = TOKENS.PXCVX.toLowerCase();
  const lpxCvxKey = TOKENS.LPXCVX.toLowerCase();
  const needsPxCvx =
    addresses.some((a) => a.toLowerCase() === pxCvxKey) ||
    addresses.some((a) => a.toLowerCase() === lpxCvxKey);
  const cvxPx = out.get(cvxKey) ?? null;
  if (cvxPx !== null && needsPxCvx) {
    const probe = (10n ** 18n).toString();
    try {
      const lpxCvxOut = await getPxCvxSwapRate(probe);
      if (lpxCvxOut > 0n) {
        const rate = Number(lpxCvxOut) / 1e18;
        const price = cvxPx / rate;
        out.set(lpxCvxKey, price);
        out.set(pxCvxKey, price); // wraps 1:1
      }
    } catch {
      // fall back to Enso value (if any)
    }
  }

  return out;
}

function bundleHasOutput(amountsOut: Record<string, string> | undefined, token: string): boolean {
  if (!amountsOut) return false;
  return amountsOut[token.toLowerCase()] != null || amountsOut[token] != null;
}

const ILLIQUID_TOKENS = new Set([TOKENS.PXCVX.toLowerCase(), TOKENS.LPXCVX.toLowerCase()]);

/**
 * Bundles whose swap leg takes a runtime amount (redeem → route) are routed by
 * Enso with only the grapher/openocean aggregators (fetchBundle's
 * ignoreAggregators), and on 5 Nov 2026 such a bundle quoted ~38% below every
 * on-chain path. When a quote already shows a price impact high enough to
 * need typed CONFIRM, fetch one standalone quote for that leg (full
 * aggregator set, ~16 credits) and refuse the bundle if it is far below it,
 * so the user retries instead of confirming a bad quote as "market impact".
 * Fails open: if the standalone quote errors, the CONFIRM gate still applies.
 * pxCVX/lpxCVX have no Enso market to compare against, so they are skipped.
 */
async function assertDynamicLegNotFarBelowMarket(params: {
  fromAddress: string;
  priceImpact: number | null;
  tokenIn: string;
  tokenOut: string;
  amountIn: number | null;
  bundleAmountOut: number | null;
  tokenOutDecimals: number;
  tokenOutSymbol: string;
  slippage: string;
}): Promise<void> {
  if (!needsPriceImpactConfirm(params.priceImpact)) return;
  const tokenIn = params.tokenIn.toLowerCase();
  const tokenOut = params.tokenOut.toLowerCase();
  if (tokenIn === tokenOut || ILLIQUID_TOKENS.has(tokenIn) || ILLIQUID_TOKENS.has(tokenOut)) return;
  if (params.amountIn === null || !(params.amountIn > 0) || params.bundleAmountOut === null) return;

  const inDecimals = getTokenDecimals(params.tokenIn);
  let estimate: number;
  try {
    const amountInWei = parseUnits(params.amountIn.toFixed(Math.min(inDecimals, 18)), inDecimals);
    const standalone = await fetchQuote({
      fromAddress: params.fromAddress,
      tokenIn: params.tokenIn,
      tokenOut: params.tokenOut,
      amountIn: amountInWei.toString(),
    });
    estimate = Number(formatUnits(BigInt(standalone.amountOut), params.tokenOutDecimals));
  } catch {
    return;
  }
  assertBundleOutputMatchesEstimate({
    estimate,
    bundleAmount: params.bundleAmountOut,
    symbol: params.tokenOutSymbol,
    verb: "deliver",
    slippageBps: params.slippage,
  });
}

/**
 * Universal zap dispatcher — works for any (input, output) pair:
 *   - yld vault → yld vault          (vault-to-vault)
 *   - yld vault → token              (zap out)
 *   - token → yld vault              (zap in, incl. pxCVX/external vault sources)
 *   - token → token                  (plain Enso swap)
 */
export function useUniversalZap({
  inputToken,
  outputToken,
  inputAmount,
  slippage = "50",
  paused = false,
  autoRefresh = true,
}: UseUniversalZapParams) {
  const { address: userAddress } = useAccount();
  const publicClient = usePublicClient({ chainId: 1 });
  const vaultCacheQuery = useVaultCache();
  const vaultCache = vaultCacheQuery.data;
  // Wait only for the first attempt: the vault cache retries with backoff and
  // has no timeout of its own, so a slow /api/vaults must not hold up the quote.
  // The cache is an optimisation — the hook falls back to RPC for pps.
  const vaultCacheFirstLoad =
    vaultCacheQuery.isPending &&
    vaultCacheQuery.failureCount === 0 &&
    vaultCacheQuery.dataUpdatedAt === 0 &&
    vaultCacheQuery.errorUpdatedAt === 0;

  let amountInWei = "0";
  try {
    if (inputToken && inputAmount && Number(inputAmount) > 0) {
      amountInWei = parseUnits(inputAmount, inputToken.decimals).toString();
    }
  } catch {
    // invalid amount
  }

  const enabled =
    !vaultCacheFirstLoad &&
    !paused &&
    !!userAddress &&
    !!inputToken &&
    !!outputToken &&
    amountInWei !== "0" &&
    inputToken.address.toLowerCase() !== outputToken.address.toLowerCase();

  const { data, isLoading, error, refetch, isFetching, dataUpdatedAt } = useQuery({
    queryKey: [
      "universal-zap",
      inputToken?.address,
      outputToken?.address,
      amountInWei,
      slippage,
      userAddress,
      // The query now waits for the first vault-cache answer, so this flag only
      // flips after a failed first load — it re-runs the query once pps data
      // arrives (otherwise the closure captures undefined vaultCache forever).
      !!vaultCache,
    ],
    // Every quote passes the impact cap and the "can't verify" check (price-impact.ts).
    queryFn: async (): Promise<ZapQuote | null> => assertZapQuoteVerifiable(await (async (): Promise<ZapQuote | null> => {
      if (!userAddress || !inputToken || !outputToken) return null;

      const inputVault = getVaultByAddress(inputToken.address);
      const outputVault = getVaultByAddress(outputToken.address);
      const inputIsYld = !!inputVault && isYldfiVault(inputToken.address);
      const outputIsYld = !!outputVault && isYldfiVault(outputToken.address);
      const inputIsExternal = isExternalVaultToken(inputToken.address);

      if (outputVault && isVaultEntryDisabled(outputVault)) {
        throw new Error(`New ${outputVault.symbol} entry is hidden in the UI. Exchange to yscvxCRV instead.`);
      }

      const outputDecimals = outputToken.decimals ?? 18;

      // ──────────────────────────────────────────────────────────
      // Case 0: direct vault deposit / withdraw — underlying ⇄ shares at NAV.
      // A deposit mints shares from the underlying (pps), a withdraw redeems
      // shares into the underlying — neither is a market swap, so Enso is not
      // needed (and would only inflate gas + surface phantom price impact).
      // Detected purely by address: input token IS the vault's underlying
      // (deposit) or output token IS the vault's underlying (withdraw).
      // ──────────────────────────────────────────────────────────
      const isDirectDeposit =
        !inputIsYld &&
        !!outputVault &&
        outputVault.assetAddress.toLowerCase() === inputToken.address.toLowerCase();
      const isDirectWithdraw =
        !outputIsYld &&
        !!inputVault &&
        inputVault.assetAddress.toLowerCase() === outputToken.address.toLowerCase();

      if (isDirectDeposit || isDirectWithdraw) {
        const vault = (isDirectDeposit ? outputVault : inputVault)!;
        const vaultAddress = vault.address as `0x${string}`;
        const underlying = vault.assetAddress as `0x${string}`;
        const inAmountWei = BigInt(amountInWei);
        const inNum = Number(inputAmount);

        // Preview the exact output the tx will produce (pps-aware).
        let outputRaw: bigint;
        try {
          if (!publicClient) throw new Error("No mainnet client");
          outputRaw = (await publicClient.readContract({
            address: vaultAddress,
            abi: ERC4626_ABI,
            functionName: isDirectDeposit ? "previewDeposit" : "previewRedeem",
            args: [inAmountWei],
          })) as bigint;
        } catch {
          // previewDeposit/previewRedeem missing on an old vault (or no client) —
          // estimate from assets-per-share; the real number is still verified by
          // the on-chain simulation.
          const aps = await getAssetsPerShare(publicClient, vaultAddress);
          if (aps !== null && aps > 0) {
            outputRaw = isDirectDeposit
              ? BigInt(Math.round((inNum / aps) * 1e18))
              : BigInt(Math.round(inNum * aps * 1e18));
          } else {
            outputRaw = inAmountWei;
          }
        }

        const calldata = encodeFunctionData({
          abi: VAULT_ABI,
          functionName: isDirectDeposit ? "deposit" : "redeem",
          args: isDirectDeposit
            ? [inAmountWei, userAddress]
            : [inAmountWei, userAddress, userAddress],
        });

        const outFmt = formatUnits(outputRaw, outputDecimals);
        const outNum = Number(outFmt);
        const vaultCachePps =
          (vaultCache as Record<string, { pps?: number }> | undefined)?.[vault.id]?.pps;
        const [priceMap, aps] = await Promise.all([
          getPrices([underlying]),
          getAssetsPerShare(publicClient, vaultAddress, vaultCachePps),
        ]);
        const underPx = priceMap.get(underlying.toLowerCase()) ?? null;
        // The share side is worth shares × assets-per-share × underlying price,
        // not shares × underlying price. Without aps, value the shares at NAV
        // (equal to the underlying side): deposit/redeem has no swap, so that
        // is the honest fallback, rather than a 1:1 share-to-underlying guess.
        const underlyingNum = isDirectDeposit ? inNum : outNum;
        const shareNum = isDirectDeposit ? outNum : inNum;
        const underlyingUsd = underPx !== null ? underlyingNum * underPx : null;
        const shareUsd =
          underPx !== null
            ? aps !== null && aps > 0
              ? shareNum * aps * underPx
              : underlyingUsd
            : null;
        const inUsd = isDirectDeposit ? underlyingUsd : shareUsd;
        const outUsd = isDirectDeposit ? shareUsd : underlyingUsd;

        const routeInfo: RouteInfo = isDirectDeposit
          ? {
              steps: [
                {
                  tokenSymbol: inputToken.symbol,
                  action: "Deposit",
                  description: `into ${vault.symbol}`,
                  protocol: "yld",
                },
                {
                  tokenSymbol: vault.symbol,
                  action: "Receive",
                  description: `${vault.symbol} shares`,
                  protocol: "yld",
                },
              ],
            }
          : {
              steps: [
                {
                  tokenSymbol: inputToken.symbol,
                  action: "Redeem",
                  description: `${inputToken.symbol} for ${getTokenSymbol(vault.assetAddress)}`,
                  protocol: "yld",
                },
                {
                  tokenSymbol: getTokenSymbol(vault.assetAddress),
                  action: "Receive",
                  description: "tokens",
                  protocol: "yld",
                },
              ],
            };

        return {
          inputToken,
          inputAmount,
          outputAmount: outputRaw.toString(),
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          outputUsdValue: outUsd,
          // No swap step → null (same as direct deposits elsewhere in the UI).
          priceImpact: calculateRoutePriceImpact(inUsd, outUsd, routeInfo, null),
          gasEstimate: "",
          tx: { to: vaultAddress, data: calldata, value: "0" },
          route: [],
          routeInfo,
          directVault: {
            vaultAddress,
            action: isDirectDeposit ? "deposit" : "withdraw",
            symbol: vault.symbol,
          },
        };
      }

      // ──────────────────────────────────────────────────────────
      // Case 0.5: Curve yscvxCRV/CRV LP & gauge/vault wrappers
      // (Curve LP, Curve gauge, Stake DAO vault, Convex deposit token, Yearn V2).
      // Never fall through to Enso /route (which deposits single-sided CRV into
      // the imbalanced pool and gets backrun). Always use balanced Option B
      // zap-in, heavy-side zap-out, or 1:1 / exact-PPS migration.
      // ──────────────────────────────────────────────────────────
      const inputLpTarget = getYscvxCrvLpTarget(inputToken.address);
      const outputLpTarget = getYscvxCrvLpTarget(outputToken.address);
      const inputIsYscvxCrv =
        inputToken.address.toLowerCase() === YSCVXCRV_LP.YSCVXCRV.toLowerCase();
      const outputIsYscvxCrv =
        outputToken.address.toLowerCase() === YSCVXCRV_LP.YSCVXCRV.toLowerCase();
      const inputIsPxOrLpx =
        isPxCvxToken(inputToken.address) || isLpxCvxToken(inputToken.address);
      const outputIsPxOrLpx =
        isPxCvxToken(outputToken.address) || isLpxCvxToken(outputToken.address);
      const outputIsExternalEarly = isExternalVaultToken(outputToken.address);

      if (inputLpTarget && outputLpTarget) {
        const bundle = await fetchYscvxCrvLpMigrateRoute({
          fromAddress: userAddress,
          inputToken: inputToken.address,
          outputToken: outputToken.address,
          amountIn: amountInWei,
          slippage,
        });
        const outKey = outputToken.address.toLowerCase();
        const outRaw = bundle.amountsOut[outKey] || bundle.amountsOut[outputToken.address] || "0";
        const outFmt = formatUnits(BigInt(outRaw), outputDecimals);
        const inNum = Number(inputAmount);
        const outNum = Number(outFmt);

        const priceMap = await getPrices([inputToken.address, outputToken.address]);
        const inPx = priceMap.get(inputToken.address.toLowerCase()) ?? null;
        const outPx = priceMap.get(outKey) ?? null;
        const inUsd = inPx !== null ? inNum * inPx : null;
        const outUsd = outPx !== null ? outNum * outPx : null;

        return {
          inputToken,
          inputAmount,
          outputAmount: outRaw,
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          outputUsdValue: outUsd,
          priceImpact: calculateRoutePriceImpact(inUsd, outUsd, bundle.routeInfo, null),
          gasEstimate: bundle.gas,
          tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
          route: [],
          routeInfo: bundle.routeInfo,
        };
      }

      if (
        outputLpTarget &&
        (!inputIsYld || inputIsYscvxCrv) &&
        !inputIsExternal &&
        !inputIsPxOrLpx &&
        !isLegacyMorphoToken(inputToken.address)
      ) {
        const bundle = await fetchYscvxCrvLpZapInRoute({
          fromAddress: userAddress,
          inputToken: inputToken.address,
          outputToken: outputToken.address,
          amountIn: amountInWei,
          slippage,
        });
        const outKey = outputToken.address.toLowerCase();
        const outRaw = bundle.amountsOut[outKey] || bundle.amountsOut[outputToken.address] || "0";
        const outFmt = formatUnits(BigInt(outRaw), outputDecimals);
        const inNum = Number(inputAmount);
        const outNum = Number(outFmt);

        const priceMap = await getPrices([inputToken.address, outputToken.address]);
        const inPx = priceMap.get(inputToken.address.toLowerCase()) ?? null;
        const outPx = priceMap.get(outKey) ?? null;
        const inUsd = inPx !== null ? inNum * inPx : null;
        const outUsd = outPx !== null ? outNum * outPx : null;
        const priceImpact = calculateRoutePriceImpact(
          inUsd,
          outUsd,
          bundle.routeInfo,
          bundle.priceImpact ?? null,
        );
        const routeInfo = annotateEnsoStepSlippage(bundle.routeInfo, priceImpact);

        return {
          inputToken,
          inputAmount,
          outputAmount: outRaw,
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          outputUsdValue: outUsd,
          priceImpact,
          gasEstimate: bundle.gas,
          tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
          route: [],
          routeInfo,
        };
      }

      if (
        inputLpTarget &&
        (!outputIsYld || outputIsYscvxCrv) &&
        !outputIsExternalEarly &&
        !outputIsPxOrLpx
      ) {
        const bundle = await fetchYscvxCrvLpZapOutRoute({
          fromAddress: userAddress,
          inputToken: inputToken.address,
          outputToken: outputToken.address,
          amountIn: amountInWei,
          slippage,
        });
        const outKey = outputToken.address.toLowerCase();
        const outRaw = bundle.amountsOut[outKey] || bundle.amountsOut[outputToken.address] || "0";
        const outFmt = formatUnits(BigInt(outRaw), outputDecimals);
        const inNum = Number(inputAmount);
        const outNum = Number(outFmt);

        const priceMap = await getPrices([inputToken.address, outputToken.address]);
        const inPx = priceMap.get(inputToken.address.toLowerCase()) ?? null;
        const outPx = priceMap.get(outKey) ?? null;
        const inUsd = inPx !== null ? inNum * inPx : null;
        const outUsd = outPx !== null ? outNum * outPx : null;
        const priceImpact = calculateRoutePriceImpact(
          inUsd,
          outUsd,
          bundle.routeInfo,
          bundle.priceImpact ?? null,
        );
        const routeInfo = annotateEnsoStepSlippage(bundle.routeInfo, priceImpact);

        return {
          inputToken,
          inputAmount,
          outputAmount: outRaw,
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          outputUsdValue: outUsd,
          priceImpact,
          gasEstimate: bundle.gas,
          tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
          route: [],
          routeInfo,
        };
      }

      // ──────────────────────────────────────────────────────────
      // Case 1: yld vault → yld vault
      // ──────────────────────────────────────────────────────────
      if (inputIsYld && outputIsYld) {
        const bundle = await fetchVaultToVaultRoute({
          fromAddress: userAddress,
          sourceVault: inputToken.address,
          targetVault: outputToken.address,
          amountIn: amountInWei,
          slippage,
        });
        const outRaw =
          bundle.amountsOut[outputToken.address.toLowerCase()] ||
          bundle.amountsOut[outputToken.address] ||
          "0";
        const outFmt = formatUnits(BigInt(outRaw), 18);
        const inNum = Number(inputAmount);
        const outNum = Number(outFmt);

        const sourceUnderlying = inputVault!.assetAddress;
        const targetUnderlying = outputVault!.assetAddress;
        const sourceCachePps =
          (vaultCache as Record<string, { pps?: number }> | undefined)?.[inputVault!.id]?.pps;
        const targetCachePps =
          (vaultCache as Record<string, { pps?: number }> | undefined)?.[outputVault!.id]?.pps;
        // Include CVX in price fetch whenever either side's underlying is an
        // illiquid token, so getPrices can derive the Curve-pool mid-rate.
        const illiquidUnderlyings = [TOKENS.PXCVX, TOKENS.LPXCVX].map((a) => a.toLowerCase());
        const hasIlliquid =
          illiquidUnderlyings.includes(sourceUnderlying.toLowerCase()) ||
          illiquidUnderlyings.includes(targetUnderlying.toLowerCase());
        const [priceMap, sourceAps, targetAps] = await Promise.all([
          getPrices(
            hasIlliquid
              ? [sourceUnderlying, targetUnderlying, TOKENS.CVX]
              : [sourceUnderlying, targetUnderlying],
          ),
          getAssetsPerShare(publicClient, inputToken.address as `0x${string}`, sourceCachePps),
          getAssetsPerShare(publicClient, outputToken.address as `0x${string}`, targetCachePps),
        ]);
        const srcPx = priceMap.get(sourceUnderlying.toLowerCase()) ?? null;
        const tgtPx = priceMap.get(targetUnderlying.toLowerCase()) ?? null;
        const inUsd = srcPx !== null && sourceAps !== null ? inNum * sourceAps * srcPx : null;
        const outUsd = tgtPx !== null && targetAps !== null ? outNum * targetAps * tgtPx : null;
        const sameUnderlying =
          sourceUnderlying.toLowerCase() === targetUnderlying.toLowerCase();
        const routeInfo = (bundle as { routeInfo?: RouteInfo }).routeInfo ?? {
          steps: sameUnderlying
            ? [
                { tokenSymbol: inputToken.symbol, action: "Redeem", description: `${inputToken.symbol} for ${getTokenSymbol(sourceUnderlying)}`, protocol: "yld" },
                { tokenSymbol: outputToken.symbol, action: "Deposit", description: `into ${outputToken.symbol}`, protocol: "yld" },
                { tokenSymbol: outputToken.symbol, action: "Receive", description: `${outputToken.symbol} shares`, protocol: "yld" },
              ]
            : [
                { tokenSymbol: inputToken.symbol, action: "Redeem", description: `${inputToken.symbol} for ${getTokenSymbol(sourceUnderlying)}`, protocol: "yld" },
                { tokenSymbol: getTokenSymbol(sourceUnderlying), action: "Swap", description: `for ${getTokenSymbol(targetUnderlying)}`, protocol: "Enso" },
                { tokenSymbol: getTokenSymbol(targetUnderlying), action: "Deposit", description: `into ${outputToken.symbol}`, protocol: "yld" },
                { tokenSymbol: outputToken.symbol, action: "Receive", description: `${outputToken.symbol} shares`, protocol: "yld" },
              ],
        };
        const bundleTargetUnderlying =
          targetAps !== null && bundleHasOutput(bundle.amountsOut, outputToken.address)
            ? outNum * targetAps
            : null;
        assertBundleMatchesRouteEstimate({
          routeInfo,
          underlyingSymbol: getTokenSymbol(targetUnderlying),
          bundleUnderlying: bundleTargetUnderlying,
          slippageBps: slippage,
        });
        // The panel shows what the bundle deposits, not the standalone estimate.
        const shownRouteInfo = withBundleDepositAmount(routeInfo, getTokenSymbol(targetUnderlying), bundleTargetUnderlying);

        return {
          inputToken,
          inputAmount,
          outputAmount: outRaw,
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          outputUsdValue: outUsd,
          priceImpact: calculateRoutePriceImpact(inUsd, outUsd, routeInfo, bundle.priceImpact ?? null),
          gasEstimate: bundle.gas,
          tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
          route: [],
          routeInfo: shownRouteInfo,
          legacyMorphoPermit: bundle.legacyMorphoPermit,
        };
      }

      // ──────────────────────────────────────────────────────────
      // Case 2: yld vault → token (zap out)
      // ──────────────────────────────────────────────────────────
      if (inputIsYld && !outputIsYld) {
        const underlying = inputVault!.assetAddress;
        const isPx = underlying.toLowerCase() === TOKENS.PXCVX.toLowerCase();

        // yld vault → external vault: Enso can't route CVX/cvxCRV directly to
        // tokens like uCVX/aCVX, so the standard zap-out path would fall to a
        // bad "no route" quote. Use a dedicated builder that redeems, converts
        // to the external vault's underlying, then runs the vault-specific
        // deposit — all atomic.
        const outputExternalConfig = isExternalVaultToken(outputToken.address)
          ? getExternalVaultConfigFn(outputToken.address)
          : undefined;
        if (outputExternalConfig) {
          const bundle = await fetchYldVaultToExternalVaultRoute({
            fromAddress: userAddress,
            sourceVault: inputToken.address,
            sourceUnderlying: underlying,
            targetVault: outputToken.address,
            targetUnderlying: outputExternalConfig.underlying,
            targetInterface: outputExternalConfig.interface,
            targetSymbol: outputExternalConfig.symbol,
            targetProtocol: outputExternalConfig.protocol,
            amountIn: amountInWei,
            slippage,
          });

          const outRaw =
            bundle.amountsOut[outputToken.address.toLowerCase()] ||
            bundle.amountsOut[outputToken.address] ||
            "0";
          const outFmt = formatUnits(BigInt(outRaw), outputDecimals);
          const inNum = Number(inputAmount);
          const outNum = Number(outFmt);

          const inputCachePps =
            (vaultCache as Record<string, { pps?: number }> | undefined)?.[inputVault!.id]?.pps;
          const isUcvxTarget =
            outputExternalConfig.interface === "erc4626" &&
            outputExternalConfig.underlying.toLowerCase() === TOKENS.PXCVX.toLowerCase();
          const priceAddrs = [underlying, outputExternalConfig.underlying, TOKENS.CVX];
          if (isUcvxTarget) priceAddrs.push(TOKENS.PXCVX);
          const [priceMap, sourceAps, targetSharePrice] = await Promise.all([
            getPrices(priceAddrs),
            getAssetsPerShare(publicClient, inputToken.address as `0x${string}`, inputCachePps),
            getAssetsPerShare(publicClient, outputToken.address as `0x${string}`),
          ]);
          const underPx =
            priceMap.get(underlying.toLowerCase()) ??
            priceMap.get(TOKENS.CVX.toLowerCase()) ??
            null;
          const targetUnderPx = isUcvxTarget
            ? priceMap.get(TOKENS.PXCVX.toLowerCase()) ?? null
            : priceMap.get(outputExternalConfig.underlying.toLowerCase()) ?? null;
          const inUsd =
            underPx !== null && sourceAps !== null ? inNum * sourceAps * underPx : null;
          const outUsd =
            targetUnderPx !== null && targetSharePrice !== null
              ? outNum * targetSharePrice * targetUnderPx
              : null;
          const cvxPx = priceMap.get(TOKENS.CVX.toLowerCase()) ?? null;
          const priceImpact = isUcvxTarget
            ? calculateCvxLegPriceImpact({
                inputUsd: inUsd,
                cvxUsd: cvxPx,
                routeInfo: bundle.routeInfo,
              }) ?? calculateRoutePriceImpact(inUsd, outUsd, bundle.routeInfo, bundle.priceImpact ?? null)
            : calculateRoutePriceImpact(inUsd, outUsd, bundle.routeInfo, bundle.priceImpact ?? null);
          // No standalone check here: fetchYldVaultToExternalVaultRoute uses
          // skipQuote and fills amountsOut from the same unrestricted estimate,
          // so it would compare a quote with itself (see the builder for the
          // executed route's protection).

          return {
            inputToken,
            inputAmount,
            outputAmount: outRaw,
            outputAmountFormatted: outFmt,
            exchangeRate: inNum > 0 ? outNum / inNum : 0,
            inputUsdValue: inUsd,
            outputUsdValue: outUsd,
            priceImpact,
            gasEstimate: bundle.gas,
            tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
            route: [],
            routeInfo: bundle.routeInfo,
          };
        }

        const outputIsIlliquid =
          outputToken.address.toLowerCase() === TOKENS.PXCVX.toLowerCase() ||
          outputToken.address.toLowerCase() === TOKENS.LPXCVX.toLowerCase();
        if (outputIsIlliquid) {
          const bundle = await fetchYldVaultToIlliquidRoute({
            fromAddress: userAddress,
            sourceVault: inputToken.address,
            sourceUnderlying: underlying,
            outputToken: outputToken.address,
            amountIn: amountInWei,
            slippage,
          });

          const outRaw =
            bundle.amountsOut[outputToken.address.toLowerCase()] ||
            bundle.amountsOut[outputToken.address] ||
            "0";
          const outFmt = formatUnits(BigInt(outRaw), outputDecimals);
          const inNum = Number(inputAmount);
          const outNum = Number(outFmt);
          const inputCachePps =
            (vaultCache as Record<string, { pps?: number }> | undefined)?.[inputVault!.id]?.pps;
          const [priceMap, aps] = await Promise.all([
            getPrices([underlying, outputToken.address, TOKENS.CVX]),
            getAssetsPerShare(publicClient, inputToken.address as `0x${string}`, inputCachePps),
          ]);
          const underPx =
            priceMap.get(underlying.toLowerCase()) ??
            priceMap.get(TOKENS.CVX.toLowerCase()) ??
            null;
          const outPx = priceMap.get(outputToken.address.toLowerCase()) ?? null;
          const cvxPx = priceMap.get(TOKENS.CVX.toLowerCase()) ?? null;
          const inUsd =
            underPx !== null && aps !== null ? inNum * aps * underPx : null;
          const outUsd = outPx !== null ? outNum * outPx : null;
          const priceImpact =
            calculateCvxLegPriceImpact({
              inputUsd: inUsd,
              cvxUsd: cvxPx,
              routeInfo: bundle.routeInfo,
            }) ?? calculateRoutePriceImpact(inUsd, outUsd, bundle.routeInfo, bundle.priceImpact ?? null);

          return {
            inputToken,
            inputAmount,
            outputAmount: outRaw,
            outputAmountFormatted: outFmt,
            exchangeRate: inNum > 0 ? outNum / inNum : 0,
            inputUsdValue: inUsd,
            outputUsdValue: outUsd,
            priceImpact,
            gasEstimate: bundle.gas,
            tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
            route: [],
            routeInfo: bundle.routeInfo,
          };
        }

        const bundle = isPx
          ? await fetchPxCvxZapOutRoute({
              fromAddress: userAddress,
              vaultAddress: inputToken.address,
              outputToken: outputToken.address,
              amountIn: amountInWei,
              slippage,
            })
          : await fetchZapOutRoute({
              fromAddress: userAddress,
              vaultAddress: inputToken.address,
              outputToken: outputToken.address,
              amountIn: amountInWei,
              slippage,
              underlyingToken: underlying,
            });

        const outRaw =
          bundle.amountsOut[outputToken.address.toLowerCase()] ||
          bundle.amountsOut[outputToken.address] ||
          "0";
        const outFmt = formatUnits(BigInt(outRaw), outputDecimals);
        const inNum = Number(inputAmount);
        const outNum = Number(outFmt);

        // For pxCVX/lpxCVX underlyings Enso often has no price feed,
        // so fall back to CVX price (1:1 CVX-equivalent via mint/wrap).
        const underlyingNeedsCvxFallback =
          underlying.toLowerCase() === TOKENS.PXCVX.toLowerCase() ||
          underlying.toLowerCase() === TOKENS.LPXCVX.toLowerCase();
        const inputCachePps =
          (vaultCache as Record<string, { pps?: number }> | undefined)?.[inputVault!.id]?.pps;
        const [priceMap, aps] = await Promise.all([
          getPrices(
            underlyingNeedsCvxFallback
              ? [outputToken.address, underlying, TOKENS.CVX]
              : [outputToken.address, underlying],
          ),
          getAssetsPerShare(publicClient, inputToken.address as `0x${string}`, inputCachePps),
        ]);
        const outPx = priceMap.get(outputToken.address.toLowerCase()) ?? null;
        const underPxRaw = priceMap.get(underlying.toLowerCase()) ?? null;
        // Curve-pool fallback runs inside getPrices; only use CVX as a last
        // resort when Enso and Curve both failed (rare).
        const cvxFallbackPx = underlyingNeedsCvxFallback
          ? priceMap.get(TOKENS.CVX.toLowerCase()) ?? null
          : null;
        const underPx = underPxRaw ?? cvxFallbackPx;
        // Don't invent an aps: if convertToAssets fails, display blank rather
        // than a misleading 1:1 share-to-underlying ratio.
        const inUsd =
          underPx !== null && aps !== null ? inNum * aps * underPx : null;
        const outUsd = outPx !== null ? outNum * outPx : null;

        // Intermediate underlying amount (redeemed vault shares × assetsPerShare)
        const intermediateUnderlyingAmount =
          aps !== null ? (inNum * aps).toFixed(4) : undefined;

        // Build detailed fallback route. For pxCVX vaults the underlying
        // isn't directly swappable on Enso, so the real route goes through a
        // wrap + Curve pool. Matches the detailed display used on the vault
        // pages for consistency.
        const isPxCvxUnderlying =
          underlying.toLowerCase() === TOKENS.PXCVX.toLowerCase();

        // Estimate the CVX amount mid-bundle by simulating the Curve pool swap
        // of the redeemed underlying, so the route can display "X CVX".
        let cvxIntermediateAmount: string | undefined;
        if (aps !== null && isPxCvxUnderlying) {
          try {
            const redeemedWei = parseUnits((inNum * aps).toFixed(18), 18).toString();
            const cvxOut = await getLpxCvxToCvxSwapRate(redeemedWei);
            if (cvxOut > 0n) {
              cvxIntermediateAmount = (Number(cvxOut) / 1e18).toFixed(4);
            }
          } catch {
            // leave undefined
          }
        }

        // When the output IS CVX, the CVX → output swap step is redundant.
        // The bundle produces CVX directly; skip the extra "Swap CVX for CVX"
        // hop and let the previous step flow into the final receive row.
        const outputIsCvx =
          outputToken.address.toLowerCase() === TOKENS.CVX.toLowerCase();

        let fallbackRouteInfo: RouteInfo;
        if (isPxCvxUnderlying) {
          fallbackRouteInfo = {
            steps: [
              {
                tokenSymbol: inputToken.symbol,
                action: "Redeem",
                description: `${inputToken.symbol} for pxCVX`,
                protocol: "yld",
              },
              {
                tokenSymbol: "pxCVX",
                amount: intermediateUnderlyingAmount,
                action: "Swap",
                description: "pxCVX → lpxCVX → CVX",
                protocol: "Pirex",
              },
              ...(outputIsCvx
                ? [
                    {
                      tokenSymbol: "CVX",
                      amount: cvxIntermediateAmount,
                      action: "Receive",
                      description: "tokens",
                      protocol: "Pirex",
                    } satisfies RouteStep,
                  ]
                : [
                    {
                      tokenSymbol: "CVX",
                      amount: cvxIntermediateAmount,
                      action: "Swap",
                      description: `CVX for ${outputToken.symbol}`,
                      protocol: "Enso",
                    } satisfies RouteStep,
                    {
                      tokenSymbol: outputToken.symbol,
                      action: "Receive",
                      description: "tokens",
                      protocol: "Enso",
                    } satisfies RouteStep,
                  ]),
            ],
          };
        } else {
          fallbackRouteInfo = {
            steps: [
              {
                tokenSymbol: inputToken.symbol,
                action: "Redeem",
                description: `${inputToken.symbol} for ${getTokenSymbol(underlying)}`,
                protocol: "yld",
              },
              {
                tokenSymbol: getTokenSymbol(underlying),
                amount: intermediateUnderlyingAmount,
                action: "Swap",
                description: `for ${outputToken.symbol}`,
                protocol: "Enso",
              },
              {
                tokenSymbol: outputToken.symbol,
                action: "Receive",
                description: "tokens",
                protocol: "Enso",
              },
            ],
          };
        }
        const routeInfo = (bundle as { routeInfo?: RouteInfo }).routeInfo ?? fallbackRouteInfo;
        const priceImpact = calculateRoutePriceImpact(inUsd, outUsd, routeInfo, bundle.priceImpact ?? null);
        await assertDynamicLegNotFarBelowMarket({
          fromAddress: userAddress,
          priceImpact,
          tokenIn: underlying,
          tokenOut: outputToken.address,
          amountIn: aps !== null ? inNum * aps : null,
          bundleAmountOut: outNum,
          tokenOutDecimals: outputDecimals,
          tokenOutSymbol: outputToken.symbol,
          slippage,
        });

        return {
          inputToken,
          inputAmount,
          outputAmount: outRaw,
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          outputUsdValue: outUsd,
          priceImpact,
          gasEstimate: bundle.gas,
          tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
          route: [],
          routeInfo,
          legacyMorphoPermit: bundle.legacyMorphoPermit,
        };
      }

      // ──────────────────────────────────────────────────────────
      // Case 3: token → yld vault (zap in)
      // ──────────────────────────────────────────────────────────
      if (!inputIsYld && outputIsYld) {
        const underlying = outputVault!.assetAddress;
        const targetIsPx = underlying.toLowerCase() === TOKENS.PXCVX.toLowerCase();

        let bundle;
        if (isLegacyMorphoToken(inputToken.address)) {
          bundle = await fetchLegacyMorphoZapInRoute({
            fromAddress: userAddress,
            vaultAddress: outputToken.address,
            amountIn: amountInWei,
            slippage,
            underlyingToken: underlying,
          });
        } else if (inputIsExternal) {
          bundle = await fetchExternalVaultZapInRoute({
            fromAddress: userAddress,
            vaultAddress: outputToken.address,
            externalVaultAddress: inputToken.address,
            amountIn: amountInWei,
            slippage,
          });
        } else if (isLpxCvxToken(inputToken.address)) {
          bundle = await fetchLpxCvxZapInRoute({
            fromAddress: userAddress,
            vaultAddress: outputToken.address,
            amountIn: amountInWei,
            slippage,
          });
        } else if (isPxCvxToken(inputToken.address) && !targetIsPx) {
          bundle = await fetchPxCvxTokenZapInRoute({
            fromAddress: userAddress,
            vaultAddress: outputToken.address,
            amountIn: amountInWei,
            slippage,
          });
        } else if (targetIsPx) {
          bundle = await fetchPxCvxZapInRoute({
            fromAddress: userAddress,
            vaultAddress: outputToken.address,
            inputToken: inputToken.address,
            amountIn: amountInWei,
            slippage,
          });
        } else {
          bundle = await fetchZapInRoute({
            fromAddress: userAddress,
            vaultAddress: outputToken.address,
            inputToken: inputToken.address,
            amountIn: amountInWei,
            slippage,
            underlyingToken: underlying,
          });
        }

        const outRaw =
          bundle.amountsOut[outputToken.address.toLowerCase()] ||
          bundle.amountsOut[outputToken.address] ||
          "0";
        const outFmt = formatUnits(BigInt(outRaw), 18);
        const inNum = Number(inputAmount);
        const outNum = Number(outFmt);

        const underlyingNeedsCvxFallback =
          underlying.toLowerCase() === TOKENS.PXCVX.toLowerCase() ||
          underlying.toLowerCase() === TOKENS.LPXCVX.toLowerCase();
        const outputCachePps =
          (vaultCache as Record<string, { pps?: number }> | undefined)?.[outputVault!.id]?.pps;
        const inputIsLegacyMorpho = isLegacyMorphoToken(inputToken.address);
        const priceAddresses = [
          inputToken.address,
          ...(inputIsLegacyMorpho ? [MORPHO_TOKEN_ADDRESS] : []),
          underlying,
          ...(underlyingNeedsCvxFallback ? [TOKENS.CVX] : []),
        ];
        const [priceMap, aps] = await Promise.all([
          getPrices(priceAddresses),
          getAssetsPerShare(publicClient, outputToken.address as `0x${string}`, outputCachePps),
        ]);
        const inPx =
          priceMap.get(inputToken.address.toLowerCase()) ??
          (inputIsLegacyMorpho ? priceMap.get(MORPHO_TOKEN_ADDRESS.toLowerCase()) ?? null : null);
        const underPxRaw = priceMap.get(underlying.toLowerCase()) ?? null;
        const cvxFallbackPx = underlyingNeedsCvxFallback
          ? priceMap.get(TOKENS.CVX.toLowerCase()) ?? null
          : null;
        const underPx = underPxRaw ?? cvxFallbackPx;
        const inUsd = inPx !== null ? inNum * inPx : null;
        const outUsd =
          underPx !== null && aps !== null ? outNum * aps * underPx : null;

        const intermediateUnderlyingAmount =
          aps !== null ? (outNum * aps).toFixed(4) : undefined;

        const fallbackRouteInfo: RouteInfo = {
          steps: [
            {
              tokenSymbol: inputToken.symbol,
              action: "Swap",
              description: `for ${getTokenSymbol(underlying)}`,
              protocol: "Enso",
            },
            {
              tokenSymbol: getTokenSymbol(underlying),
              amount: intermediateUnderlyingAmount,
              action: "Deposit",
              description: `into ${outputToken.symbol}`,
              protocol: "yld",
            },
            {
              tokenSymbol: outputToken.symbol,
              action: "Receive",
              description: `${outputToken.symbol} shares`,
              protocol: "yld",
            },
          ],
        };
        const routeInfo = (bundle as { routeInfo?: RouteInfo }).routeInfo ?? fallbackRouteInfo;
        const bundleUnderlying =
          aps !== null && bundleHasOutput(bundle.amountsOut, outputToken.address)
            ? outNum * aps
            : null;
        assertBundleMatchesRouteEstimate({
          routeInfo,
          underlyingSymbol: getTokenSymbol(underlying),
          bundleUnderlying,
          slippageBps: slippage,
        });
        // The panel shows what the bundle deposits, not the standalone estimate.
        const shownRouteInfo = withBundleDepositAmount(routeInfo, getTokenSymbol(underlying), bundleUnderlying);
        const priceImpact = underlyingNeedsCvxFallback
          ? calculateCvxLegPriceImpact({
              inputUsd: inUsd,
              cvxUsd: cvxFallbackPx,
              routeInfo,
            }) ?? calculateRoutePriceImpact(inUsd, outUsd, routeInfo, bundle.priceImpact ?? null)
          : calculateRoutePriceImpact(inUsd, outUsd, routeInfo, bundle.priceImpact ?? null);

        return {
          inputToken,
          inputAmount,
          outputAmount: outRaw,
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          outputUsdValue: outUsd,
          priceImpact,
          gasEstimate: bundle.gas,
          tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
          route: [],
          routeInfo: shownRouteInfo,
          legacyMorphoPermit: bundle.legacyMorphoPermit,
        };
      }

      // ──────────────────────────────────────────────────────────
      // Case 4: token → token (plain Enso swap or custom illiquid routes)
      // ──────────────────────────────────────────────────────────
      const inAddr = inputToken.address.toLowerCase();
      const outAddr = outputToken.address.toLowerCase();
      const inputIsPxCvx = inAddr === TOKENS.PXCVX.toLowerCase();
      const inputIsLpxCvx = inAddr === TOKENS.LPXCVX.toLowerCase();
      const outputIsPxCvx = outAddr === TOKENS.PXCVX.toLowerCase();
      const outputIsLpxCvx = outAddr === TOKENS.LPXCVX.toLowerCase();
      const inputExternalConfig = isExternalVaultToken(inputToken.address)
        ? getExternalVaultConfigFn(inputToken.address)
        : undefined;
      const inputIsSpecialInput =
        !!inputExternalConfig || inputIsPxCvx || inputIsLpxCvx;

      // External vaults as output (uCVX / aCVX / aCRV / afCVX / mooCvxCRV /
      // mooCvxCVX / uCRV / scrvUSD). Enso's aggregator can't build routes to
      // these tokens directly — we route to the underlying first, then deposit
      // via the vault's specific interface.
      const outputExternalConfig = isExternalVaultToken(outputToken.address)
        ? getExternalVaultConfigFn(outputToken.address)
        : undefined;
      if (inputIsSpecialInput && outputExternalConfig) {
        const bundle = await fetchSpecialTokenToExternalVaultRoute({
          fromAddress: userAddress,
          inputToken: inputToken.address,
          outputVault: outputToken.address,
          amountIn: amountInWei,
          slippage,
        });

        const outRaw =
          bundle.amountsOut[outAddr] || bundle.amountsOut[outputToken.address] || "0";
        const outFmt = formatUnits(BigInt(outRaw), outputDecimals);
        const inNum = Number(inputAmount);
        const outNum = Number(outFmt);

        const [priceMap, underlyingAmount, targetSharePrice] = await Promise.all([
          getPrices([
            outputExternalConfig.underlying,
            TOKENS.CVX,
            TOKENS.PXCVX,
          ]),
          (async (): Promise<number> => {
            if (!inputExternalConfig) return Number(inputAmount);
            try {
              if (inputExternalConfig.interface === "ucrv") {
                const raw = await previewUCrvWithdraw(amountInWei);
                return Number(raw) / 1e18;
              }
              if (inputExternalConfig.interface === "beefy") {
                const raw = await previewBeefyWithdraw(inputToken.address, amountInWei);
                return Number(raw) / 1e18;
              }
              const aps = await getAssetsPerShare(
                publicClient,
                inputToken.address as `0x${string}`,
              );
              if (aps !== null) return Number(inputAmount) * aps;
            } catch {
              // fall through
            }
            return 0;
          })(),
          (async (): Promise<number | null> => {
            try {
              if (outputExternalConfig.interface === "erc4626") {
                return getAssetsPerShare(
                  publicClient,
                  outputToken.address as `0x${string}`,
                );
              }
              if (outputExternalConfig.interface === "ucrv") {
                const raw = await previewUCrvWithdraw((10n ** 18n).toString());
                return Number(raw) / 1e18;
              }
              const raw = await previewBeefyWithdraw(
                outputToken.address,
                (10n ** 18n).toString(),
              );
              return Number(raw) / 1e18;
            } catch {
              return null;
            }
          })(),
        ]);

        const underPx =
          priceMap.get(outputExternalConfig.underlying.toLowerCase()) ??
          priceMap.get(TOKENS.PXCVX.toLowerCase()) ??
          priceMap.get(TOKENS.CVX.toLowerCase()) ??
          null;
        const cvxPx = priceMap.get(TOKENS.CVX.toLowerCase()) ?? null;
        const inUsd = inputExternalConfig
          ? underPx !== null && underlyingAmount > 0
            ? underlyingAmount * underPx
            : null
          : cvxPx !== null
            ? inNum * cvxPx
            : null;
        const outUsd =
          underPx !== null && targetSharePrice !== null
            ? outNum * targetSharePrice * underPx
            : null;
        const outputUnderlyingIsIlliquid =
          outputExternalConfig.underlying.toLowerCase() === TOKENS.PXCVX.toLowerCase() ||
          outputExternalConfig.underlying.toLowerCase() === TOKENS.LPXCVX.toLowerCase();
        const priceImpact = outputUnderlyingIsIlliquid
          ? calculateCvxLegPriceImpact({
              inputUsd: inUsd,
              cvxUsd: cvxPx,
              routeInfo: bundle.routeInfo,
            }) ?? calculateRoutePriceImpact(inUsd, outUsd, bundle.routeInfo, bundle.priceImpact ?? null)
          : calculateRoutePriceImpact(inUsd, outUsd, bundle.routeInfo, bundle.priceImpact ?? null);

        return {
          inputToken,
          inputAmount,
          outputAmount: outRaw,
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          outputUsdValue: outUsd,
          priceImpact,
          gasEstimate: bundle.gas,
          tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
          route: [],
          routeInfo: bundle.routeInfo,
        };
      }

      if (inputIsSpecialInput && (outputIsPxCvx || outputIsLpxCvx)) {
        const bundle = await fetchSpecialTokenToIlliquidRoute({
          fromAddress: userAddress,
          inputToken: inputToken.address,
          outputToken: outputToken.address,
          amountIn: amountInWei,
          slippage,
        });

        const outRaw =
          bundle.amountsOut[outAddr] || bundle.amountsOut[outputToken.address] || "0";
        const outFmt = formatUnits(BigInt(outRaw), outputDecimals);
        const inNum = Number(inputAmount);
        const outNum = Number(outFmt);

        const [priceMap, underlyingAmount] = await Promise.all([
          getPrices([
            outputToken.address,
            TOKENS.CVX,
            ...(inputExternalConfig ? [inputExternalConfig.underlying] : []),
          ]),
          (async (): Promise<number> => {
            if (!inputExternalConfig) return Number(inputAmount);
            try {
              if (inputExternalConfig.interface === "ucrv") {
                const raw = await previewUCrvWithdraw(amountInWei);
                return Number(raw) / 1e18;
              }
              if (inputExternalConfig.interface === "beefy") {
                const raw = await previewBeefyWithdraw(inputToken.address, amountInWei);
                return Number(raw) / 1e18;
              }
              const aps = await getAssetsPerShare(
                publicClient,
                inputToken.address as `0x${string}`,
              );
              if (aps !== null) return Number(inputAmount) * aps;
            } catch {
              // fall through
            }
            return 0;
          })(),
        ]);
        const cvxPx = priceMap.get(TOKENS.CVX.toLowerCase()) ?? null;
        const underPx = inputExternalConfig
          ? priceMap.get(inputExternalConfig.underlying.toLowerCase()) ?? cvxPx
          : cvxPx;
        const outPx = priceMap.get(outputToken.address.toLowerCase()) ?? null;
        const inUsd = inputExternalConfig
          ? underPx !== null && underlyingAmount > 0
            ? underlyingAmount * underPx
            : null
          : cvxPx !== null
            ? inNum * cvxPx
            : null;
        const outUsd = outPx !== null ? outNum * outPx : null;
        const priceImpact =
          calculateCvxLegPriceImpact({
            inputUsd: inUsd,
            cvxUsd: cvxPx,
            routeInfo: bundle.routeInfo,
          }) ?? calculateRoutePriceImpact(inUsd, outUsd, bundle.routeInfo, bundle.priceImpact ?? null);

        return {
          inputToken,
          inputAmount,
          outputAmount: outRaw,
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          outputUsdValue: outUsd,
          priceImpact,
          gasEstimate: bundle.gas,
          tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
          route: [],
          routeInfo: bundle.routeInfo,
        };
      }

      if (outputExternalConfig) {
        const extUnderlying = outputExternalConfig.underlying.toLowerCase();
        const isUcvxOutput =
          outputExternalConfig.interface === "erc4626" &&
          extUnderlying === TOKENS.PXCVX.toLowerCase();
        const bundle = await fetchAnyToExternalVaultRoute({
          fromAddress: userAddress,
          inputToken: inputToken.address,
          externalVaultAddress: outputToken.address,
          amountIn: amountInWei,
          slippage,
        });

        const outRaw =
          bundle.amountsOut[outAddr] || bundle.amountsOut[outputToken.address] || "0";
        const outFmt = formatUnits(BigInt(outRaw), outputDecimals);
        const inNum = Number(inputAmount);
        const outNum = Number(outFmt);

        // Value via the underlying × underlying price × vault share price.
        // For uCVX we use the captured pxCVX-equivalent instead.
        const priceMap = await getPrices([
          inputToken.address,
          outputExternalConfig.underlying,
          TOKENS.PXCVX,
          TOKENS.CVX,
        ]);
        const inPx = priceMap.get(inputToken.address.toLowerCase()) ?? null;
        const underPx = priceMap.get(outputExternalConfig.underlying.toLowerCase()) ?? null;
        const inUsd = inPx !== null ? inNum * inPx : null;

        let outUsd: number | null = null;
        let underlyingAmountFromShares: number | null = null;
        if (isUcvxOutput) {
          const pxCvxPx = priceMap.get(TOKENS.PXCVX.toLowerCase()) ?? null;
          const pxCvxEquivalentRaw = bundle.amountsOut[TOKENS.PXCVX.toLowerCase()] || "0";
          const pxCvxEquivalent = Number(formatUnits(BigInt(pxCvxEquivalentRaw), 18));
          outUsd =
            pxCvxPx !== null && pxCvxEquivalent > 0 ? pxCvxEquivalent * pxCvxPx : null;
        } else if (underPx !== null && outNum > 0) {
          // Share → underlying ratio via the appropriate preview method.
          // Reuse getAssetsPerShare for ERC4626 — it falls back to direct RPC
          // when wagmi's publicClient hits a transient transport error (common
          // with fallback RPCs under load).
          let sharePrice: number | null = null;
          try {
            if (outputExternalConfig.interface === "erc4626") {
              sharePrice = await getAssetsPerShare(
                publicClient,
                outputToken.address as `0x${string}`,
              );
            } else if (outputExternalConfig.interface === "ucrv") {
              const raw = await previewUCrvWithdraw((10n ** 18n).toString());
              sharePrice = Number(raw) / 1e18;
            } else if (outputExternalConfig.interface === "beefy") {
              const raw = await previewBeefyWithdraw(
                outputToken.address,
                (10n ** 18n).toString(),
              );
              sharePrice = Number(raw) / 1e18;
            }
          } catch {
            sharePrice = null;
          }
          if (sharePrice !== null) {
            underlyingAmountFromShares = outNum * sharePrice;
            outUsd = underlyingAmountFromShares * underPx;
          }
        }

        // Inject the intermediate underlying amount into the deposit step if
        // the bundle didn't already supply one.
        const routeInfo = bundle.routeInfo;
        if (routeInfo && underlyingAmountFromShares !== null) {
          const underlyingAddr = outputExternalConfig.underlying.toLowerCase();
          const depositStep = routeInfo.steps.find(
            (s) =>
              s.action?.toLowerCase() === "deposit" &&
              s.tokenSymbol.toLowerCase() === getTokenSymbol(underlyingAddr).toLowerCase() &&
              !s.amount,
          );
          if (depositStep) {
            depositStep.amount = underlyingAmountFromShares.toFixed(4);
          }
        }
        const cvxPx = priceMap.get(TOKENS.CVX.toLowerCase()) ?? null;
        const priceImpact = isUcvxOutput
          ? calculateCvxLegPriceImpact({
              inputUsd: inUsd,
              cvxUsd: cvxPx,
              routeInfo,
            }) ?? calculateRoutePriceImpact(inUsd, outUsd, routeInfo, bundle.priceImpact ?? null)
          : calculateRoutePriceImpact(inUsd, outUsd, routeInfo, bundle.priceImpact ?? null);

        return {
          inputToken,
          inputAmount,
          outputAmount: outRaw,
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          outputUsdValue: outUsd,
          priceImpact,
          gasEstimate: bundle.gas,
          tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
          route: [],
          routeInfo,
          legacyMorphoPermit: bundle.legacyMorphoPermit,
        };
      }

      // Custom routes for external vault inputs (uCVX, aCVX, aCRV, afCVX, scrvUSD)
      // Enso's aggregator can't route arbitrary external-vault tokens, so we
      // redeem them to their underlying first and then route to the output.
      if (
        inputExternalConfig &&
        !(outputIsPxCvx || outputIsLpxCvx) &&
        !outputIsYld
      ) {
        const isUcvx =
          inputExternalConfig.interface === "erc4626" &&
          inputExternalConfig.underlying.toLowerCase() === TOKENS.PXCVX.toLowerCase();
        const bundle =
          isUcvx
            ? await fetchAnyFromUCvxRoute({
                fromAddress: userAddress,
                outputToken: outputToken.address,
                amountIn: amountInWei,
                slippage,
              })
            : inputExternalConfig.interface === "ucrv"
              ? await fetchAnyFromUCrvRoute({
                  fromAddress: userAddress,
                  outputToken: outputToken.address,
                  amountIn: amountInWei,
                  slippage,
                })
              : inputExternalConfig.interface === "beefy"
                ? await fetchAnyFromBeefyRoute({
                    fromAddress: userAddress,
                    beefyVault: inputToken.address,
                    beefyVaultUnderlying: inputExternalConfig.underlying,
                    beefyVaultSymbol: inputExternalConfig.symbol,
                    outputToken: outputToken.address,
                    amountIn: amountInWei,
                    slippage,
                  })
                : await fetchAnyFromErc4626ExternalVaultRoute({
                    fromAddress: userAddress,
                    externalVault: inputToken.address,
                    externalVaultUnderlying: inputExternalConfig.underlying,
                    outputToken: outputToken.address,
                    amountIn: amountInWei,
                    slippage,
                    protocolLabel: inputExternalConfig.protocol,
                  });

        const outRaw =
          bundle.amountsOut[outAddr] || bundle.amountsOut[outputToken.address] || "0";
        const outFmt = formatUnits(BigInt(outRaw), outputDecimals);
        const inNum = Number(inputAmount);
        const outNum = Number(outFmt);

        // Input uCVX/uCRV/Beefy etc. don't have Enso price feeds; value via
        // the vault's underlying (estimated using the same preview helpers
        // the route builders use) × underlying market price.
        const [priceMap, underlyingAmount] = await Promise.all([
          getPrices([inputExternalConfig.underlying, outputToken.address, TOKENS.PXCVX]),
          (async (): Promise<number> => {
            try {
              if (inputExternalConfig.interface === "ucrv") {
                const raw = await previewUCrvWithdraw(amountInWei);
                return Number(raw) / 1e18;
              }
              if (inputExternalConfig.interface === "beefy") {
                const raw = await previewBeefyWithdraw(
                  inputToken.address,
                  amountInWei,
                );
                return Number(raw) / 1e18;
              }
              // ERC4626: assetsPerShare × share count (resilient across RPCs).
              const aps = await getAssetsPerShare(
                publicClient,
                inputToken.address as `0x${string}`,
              );
              if (aps !== null) return Number(inputAmount) * aps;
            } catch {
              // fall through
            }
            return 0;
          })(),
        ]);
        const underPx =
          priceMap.get(inputExternalConfig.underlying.toLowerCase()) ?? null;
        const outPx = priceMap.get(outputToken.address.toLowerCase()) ?? null;
        const inUsd =
          underPx !== null && underlyingAmount > 0
            ? underlyingAmount * underPx
            : null;
        const outUsd = outPx !== null ? outNum * outPx : null;
        const priceImpact = calculateRoutePriceImpact(
          inUsd,
          outUsd,
          bundle.routeInfo,
          bundle.priceImpact ?? null,
        );
        // Only the ERC-4626 builder returns a real bundle quote; the uCRV,
        // Beefy and uCVX builders use skipQuote and display the unrestricted
        // standalone estimate, so a check there would compare it with itself.
        if (!isUcvx && inputExternalConfig.interface === "erc4626") await assertDynamicLegNotFarBelowMarket({
          fromAddress: userAddress,
          priceImpact,
          tokenIn: inputExternalConfig.underlying,
          tokenOut: outputToken.address,
          amountIn: underlyingAmount > 0 ? underlyingAmount : null,
          bundleAmountOut: outNum,
          tokenOutDecimals: outputDecimals,
          tokenOutSymbol: outputToken.symbol,
          slippage,
        });

        return {
          inputToken,
          inputAmount,
          outputAmount: outRaw,
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          outputUsdValue: outUsd,
          priceImpact,
          gasEstimate: bundle.gas,
          tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
          route: [],
          routeInfo: bundle.routeInfo,
        };
      }

      // Custom routes for illiquid inputs (pxCVX/lpxCVX → any token)
      if (
        (inputIsPxCvx || inputIsLpxCvx) &&
        !(outputIsPxCvx || outputIsLpxCvx)
      ) {
        const bundle = inputIsPxCvx
          ? await fetchAnyFromPxCvxRoute({
              fromAddress: userAddress,
              outputToken: outputToken.address,
              amountIn: amountInWei,
              slippage,
            })
          : await fetchAnyFromLpxCvxRoute({
              fromAddress: userAddress,
              outputToken: outputToken.address,
              amountIn: amountInWei,
              slippage,
            });

        const outRaw =
          bundle.amountsOut[outAddr] || bundle.amountsOut[outputToken.address] || "0";
        const outFmt = formatUnits(BigInt(outRaw), outputDecimals);
        const inNum = Number(inputAmount);
        const outNum = Number(outFmt);

        // Price impact: treat the illiquid input as 1 CVX-equivalent. The loss
        // vs market mid-price captures Curve pool depth + any Enso slippage on
        // the CVX → output hop.
        const priceMap = await getPrices([TOKENS.CVX, outputToken.address]);
        const cvxPx = priceMap.get(TOKENS.CVX.toLowerCase()) ?? null;
        const outPx = priceMap.get(outputToken.address.toLowerCase()) ?? null;
        const inUsd = cvxPx !== null ? inNum * cvxPx : null;
        const outUsd = outPx !== null ? outNum * outPx : null;
        const priceImpact = calculateRoutePriceImpact(
          inUsd,
          outUsd,
          bundle.routeInfo,
          bundle.priceImpact ?? null,
        );

        return {
          inputToken,
          inputAmount,
          outputAmount: outRaw,
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          outputUsdValue: outUsd,
          priceImpact,
          gasEstimate: bundle.gas,
          tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
          route: [],
          routeInfo: bundle.routeInfo,
        };
      }

      // Custom hybrid routes for illiquid targets (Enso aggregator has no good route)
      if (outputIsPxCvx || outputIsLpxCvx) {
        const bundle = outputIsPxCvx
          ? await fetchAnyToPxCvxRoute({
              fromAddress: userAddress,
              inputToken: inputToken.address,
              amountIn: amountInWei,
              slippage,
            })
          : await fetchAnyToLpxCvxRoute({
              fromAddress: userAddress,
              inputToken: inputToken.address,
              amountIn: amountInWei,
              slippage,
            });

        const outRaw =
          bundle.amountsOut[outAddr] || bundle.amountsOut[outputToken.address] || "0";
        const outFmt = formatUnits(BigInt(outRaw), outputDecimals);
        const inNum = Number(inputAmount);
        const outNum = Number(outFmt);

        // Price impact should measure only actual routing slippage (the
        // input → CVX Enso leg). The CVX → pxCVX/lpxCVX leg is either a
        // 1:1 mint (no slippage) or a Curve pool swap that can return a peg
        // bonus (shown as "+X vs mint" on the route). Conflating the bonus
        // with slippage would cause the summary to show a "gain" that the user
        // can't actually realize on secondary markets.
        const priceMap = await getPrices([inputToken.address, TOKENS.CVX, outputToken.address]);
        const inPx = priceMap.get(inputToken.address.toLowerCase()) ?? null;
        const cvxPx = priceMap.get(TOKENS.CVX.toLowerCase()) ?? null;
        const marketOutPx = priceMap.get(outputToken.address.toLowerCase()) ?? null;
        const inUsd = inPx !== null ? inNum * inPx : null;
        const marketOutUsd = marketOutPx !== null ? outNum * marketOutPx : null;
        const priceImpact = calculateCvxLegPriceImpact({
          inputUsd: inUsd,
          cvxUsd: cvxPx,
          routeInfo: bundle.routeInfo,
        });
        const routeInfo = annotateEnsoStepSlippage(bundle.routeInfo, priceImpact);

        return {
          inputToken,
          inputAmount,
          outputAmount: outRaw,
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          // Market-price value (what pxCVX/lpxCVX is worth today).
          outputUsdValue: marketOutUsd,
          priceImpact,
          gasEstimate: bundle.gas,
          tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
          route: [],
          routeInfo,
          legacyMorphoPermit: bundle.legacyMorphoPermit,
        };
      }

      if (isLegacyMorphoToken(inputToken.address)) {
        const bundle = await fetchLegacyMorphoWrapRoute({
          fromAddress: userAddress,
          outputToken: outputToken.address,
          amountIn: amountInWei,
          slippage,
        });
        const outRaw =
          bundle.amountsOut[outputToken.address.toLowerCase()] ||
          bundle.amountsOut[outputToken.address] ||
          "0";
        const outFmt = formatUnits(BigInt(outRaw), outputDecimals);
        const inNum = Number(inputAmount);
        const outNum = Number(outFmt);

        const priceMap = await getPrices([inputToken.address, MORPHO_TOKEN_ADDRESS, outputToken.address]);
        const morphoPx = priceMap.get(MORPHO_TOKEN_ADDRESS.toLowerCase()) ?? null;
        const legacyPx = priceMap.get(inputToken.address.toLowerCase()) ?? null;
        const outPx = priceMap.get(outputToken.address.toLowerCase()) ?? null;
        const inputPrice = morphoPx ?? legacyPx;
        const inUsd = inputPrice !== null ? inNum * inputPrice : null;
        const outUsd = outPx !== null ? outNum * outPx : null;
        const priceImpact = calculateValueDeltaImpact(inUsd, outUsd, bundle.priceImpact ?? null);
        const routeInfo = annotateEnsoStepSlippage(bundle.routeInfo, priceImpact);

        return {
          inputToken,
          inputAmount,
          outputAmount: outRaw,
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          outputUsdValue: outUsd,
          priceImpact,
          gasEstimate: bundle.gas,
          tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
          route: [],
          routeInfo,
          legacyMorphoPermit: bundle.legacyMorphoPermit,
        };
      }

      // Case 3.5: Generalized canonical Curve LP & gauge/Stake DAO/Convex/Yearn wrappers
      const [inCurveTarget, outCurveTarget] = await Promise.all([
        fetchVerifiedCurveLpTarget(inputToken.address),
        fetchVerifiedCurveLpTarget(outputToken.address),
      ]);

      const isSameCurveLpMigration =
        inCurveTarget !== null &&
        outCurveTarget !== null &&
        inCurveTarget.lpToken.toLowerCase() === outCurveTarget.lpToken.toLowerCase();
      const canCurveLpZapIn =
        inCurveTarget === null &&
        outCurveTarget !== null &&
        outCurveTarget.supportsBalancedZap;
      const canCurveLpZapOut =
        outCurveTarget === null &&
        inCurveTarget !== null &&
        inCurveTarget.supportsBalancedZap;

      if (isSameCurveLpMigration || canCurveLpZapIn || canCurveLpZapOut) {
        const bundle = isSameCurveLpMigration
          ? await fetchCurveLpMigrateRoute({
              fromAddress: userAddress,
              inputToken: inputToken.address,
              outputToken: outputToken.address,
              amountIn: amountInWei,
              slippage,
            })
          : canCurveLpZapIn
            ? await fetchCurveLpZapInRoute({
                fromAddress: userAddress,
                inputToken: inputToken.address,
                outputToken: outputToken.address,
                amountIn: amountInWei,
                slippage,
              })
            : await fetchCurveLpZapOutRoute({
                fromAddress: userAddress,
                inputToken: inputToken.address,
                outputToken: outputToken.address,
                amountIn: amountInWei,
                slippage,
              });

        const outRaw =
          bundle.amountsOut[outputToken.address.toLowerCase()] ||
          bundle.amountsOut[outputToken.address] ||
          "0";
        const outFmt = formatUnits(BigInt(outRaw), outputDecimals);
        const inNum = Number(inputAmount);
        const outNum = Number(outFmt);

        const priceAddrs = new Set<string>([inputToken.address, outputToken.address]);
        for (const t of [inCurveTarget, outCurveTarget]) {
          if (t && t.coins.length === 2) {
            priceAddrs.add(t.coins[0]);
            priceAddrs.add(t.coins[1]);
          }
        }
        const priceMap = await getPrices([...priceAddrs]);

        const resolveNavPrice = async (
          target: VerifiedCurveLpTarget | null,
          fallbackAddr: string,
        ): Promise<number | null> => {
          const existing = priceMap.get(fallbackAddr.toLowerCase()) ?? null;
          if (!target || target.coins.length !== 2) return existing;
          const p0 = priceMap.get(target.coins[0].toLowerCase()) ?? null;
          const p1 = priceMap.get(target.coins[1].toLowerCase()) ?? null;
          if (p0 === null || p1 === null) return existing;
          try {
            const [state, pps] = await Promise.all([
              readCurveTwoCoinPoolState(target),
              readCurveTargetPricePerShare(target),
            ]);
            const nav = computeCurveLpUsdPrice({
              state,
              coin0Usd: p0,
              coin1Usd: p1,
              coin0Decimals: target.coinDecimals[0] ?? 18,
              coin1Decimals: target.coinDecimals[1] ?? 18,
              targetPps: pps,
            });
            return nav > 0 ? nav : existing;
          } catch {
            return existing;
          }
        };

        const [inPx, outPx] = await Promise.all([
          resolveNavPrice(inCurveTarget, inputToken.address),
          resolveNavPrice(outCurveTarget, outputToken.address),
        ]);
        const inUsd = inPx !== null ? inNum * inPx : null;
        const outUsd = outPx !== null ? outNum * outPx : null;
        const priceImpact = calculateRoutePriceImpact(
          inUsd,
          outUsd,
          bundle.routeInfo,
          bundle.priceImpact ?? null,
        );
        const routeInfo = annotateEnsoStepSlippage(bundle.routeInfo, priceImpact);

        return {
          inputToken,
          inputAmount,
          outputAmount: outRaw,
          outputAmountFormatted: outFmt,
          exchangeRate: inNum > 0 ? outNum / inNum : 0,
          inputUsdValue: inUsd,
          outputUsdValue: outUsd,
          priceImpact,
          gasEstimate: bundle.gas,
          tx: { to: bundle.tx.to, data: bundle.tx.data, value: bundle.tx.value },
          route: [],
          routeInfo,
        };
      }

      const route = await fetchRoute({
        fromAddress: userAddress,
        tokenIn: inputToken.address,
        tokenOut: outputToken.address,
        amountIn: amountInWei,
        slippage,
        receiver: userAddress,
      });
      const outFmt = formatUnits(BigInt(route.amountOut), outputDecimals);
      const inNum = Number(inputAmount);
      const outNum = Number(outFmt);

      const priceMap = await getPrices([inputToken.address, outputToken.address]);
      const inPx = priceMap.get(inputToken.address.toLowerCase()) ?? null;
      const outPx = priceMap.get(outputToken.address.toLowerCase()) ?? null;
      const inUsd = inPx !== null ? inNum * inPx : null;
      const outUsd = outPx !== null ? outNum * outPx : null;

      return {
        inputToken,
        inputAmount,
        outputAmount: route.amountOut,
        outputAmountFormatted: outFmt,
        exchangeRate: inNum > 0 ? outNum / inNum : 0,
        inputUsdValue: inUsd,
        outputUsdValue: outUsd,
        priceImpact: calculateValueDeltaImpact(inUsd, outUsd, route.priceImpact ?? null),
        gasEstimate: route.gas,
        tx: { to: route.tx.to, data: route.tx.data, value: route.tx.value },
        route: route.route,
        routeInfo: buildSimpleRouteInfo(inputToken.symbol, outputToken.symbol),
      };
    })()),
    enabled,
    staleTime: 15 * 1000,
    refetchInterval: enabled && autoRefresh ? 60 * 1000 : false,
    // Route discovery depends on several upstream RPC/API reads. A single
    // transient failure should not become a sticky "No route found" state
    // that only a full page refresh can clear.
    // …transient failures only: every attempt re-spends Enso credits, and the
    // server already retries "Swap not found" on dynamic routes and backs off 429s.
    retry: (failureCount, error) =>
      failureCount < 2 && isRetryableQuoteError(error, failureCount),
    retryDelay: (attemptIndex) => Math.min(500 * 2 ** attemptIndex, 2_000),
  });

  return {
    quote: data,
    /** When the current quote was fetched (ms epoch; 0 before the first). */
    quoteUpdatedAt: dataUpdatedAt,
    isLoading: isLoading || isFetching,
    error: error as Error | null,
    refetch,
  };
}
