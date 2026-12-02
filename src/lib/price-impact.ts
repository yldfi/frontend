import { TOKENS } from "@/config/vaults";
import type { RouteInfo, RouteStep } from "@/types/enso";

function isSwapStep(step: RouteStep): boolean {
  return step.action?.toLowerCase() === "swap";
}

// A mint at par (CVX -> pxCVX) or Curve AMM liquidity add/remove changes market value
// like a swap does (imbalance fee / slippage / bonus), so large zaps must show real
// price impact even without an explicit "Swap" step.
// 1:1 vault/gauge deposits, wraps, unwraps, and NAV redeems stay excluded.
function isValueChangingStep(step: RouteStep): boolean {
  // Compound labels such as "Swap + Mint" count too.
  return /\b(swap|mint|add liquidity|remove liquidity)\b/i.test(step.action ?? "");
}

function parseRawTokenAmount(value: string | undefined, decimals = 18): number | null {
  if (!value) return null;
  try {
    return Number(BigInt(value)) / 10 ** decimals;
  } catch {
    const parsed = Number(value.replace(/,/g, ""));
    return Number.isFinite(parsed) ? parsed : null;
  }
}

function cvxAmountFromHybrid(routeInfo: RouteInfo): number | null {
  const hybrid = routeInfo.hybrid;
  if (!hybrid) return null;

  const swapAmount = parseRawTokenAmount(hybrid.swapAmount);
  const mintAmount = parseRawTokenAmount(hybrid.mintAmount);
  if (swapAmount === null && mintAmount === null) return null;
  return (swapAmount ?? 0) + (mintAmount ?? 0);
}

function cvxAmountFromSteps(routeInfo: RouteInfo): number | null {
  let total = 0;

  for (const step of routeInfo.steps) {
    const tokenAddress = step.tokenAddress?.toLowerCase();
    const tokenSymbol = step.tokenSymbol?.toLowerCase();
    const isCvxStep =
      tokenAddress === TOKENS.CVX.toLowerCase() ||
      tokenSymbol === "cvx";
    const action = step.action?.toLowerCase();

    if (!isCvxStep || (action !== "swap" && action !== "mint")) continue;

    const amount = parseRawTokenAmount(step.rawAmount) ?? parseRawTokenAmount(step.amount);
    if (amount !== null && amount > 0) total += amount;
  }

  return total > 0 ? total : null;
}

export function normalizeEnsoPriceImpact(priceImpactBps: number | null | undefined): number | null {
  if (priceImpactBps == null) return null;
  if (!Number.isFinite(priceImpactBps)) return null;
  return priceImpactBps / 100;
}

export function calculateValueDeltaImpact(
  inputUsd: number | null,
  outputUsd: number | null,
  fallbackEnsoPriceImpactBps?: number | null,
): number | null {
  if (inputUsd === null || outputUsd === null || inputUsd === 0) {
    return normalizeEnsoPriceImpact(fallbackEnsoPriceImpactBps);
  }
  return ((inputUsd - outputUsd) / inputUsd) * 100;
}

export function routeHasSwap(routeInfo: RouteInfo | null | undefined): boolean {
  return Boolean(routeInfo?.steps.some(isValueChangingStep));
}

export function routeHasEnsoSwap(routeInfo: RouteInfo | null | undefined): boolean {
  return Boolean(
    routeInfo?.steps.some(
      (step) => isSwapStep(step) && step.protocol?.toLowerCase() === "enso",
    ),
  );
}

export function calculateRoutePriceImpact(
  inputUsd: number | null,
  outputUsd: number | null,
  routeInfo?: RouteInfo | null,
  fallbackEnsoPriceImpactBps?: number | null,
): number | null {
  if (routeInfo && !routeHasSwap(routeInfo)) return null;
  return calculateValueDeltaImpact(inputUsd, outputUsd, fallbackEnsoPriceImpactBps);
}

export function calculateCvxLegPriceImpact(params: {
  inputUsd: number | null;
  cvxUsd: number | null;
  routeInfo?: RouteInfo | null;
}): number | null {
  const { inputUsd, cvxUsd, routeInfo } = params;
  if (inputUsd === null || cvxUsd === null || inputUsd === 0 || cvxUsd === 0 || !routeInfo) {
    return null;
  }
  if (!routeHasEnsoSwap(routeInfo)) return null;

  const cvxAmount = cvxAmountFromHybrid(routeInfo) ?? cvxAmountFromSteps(routeInfo);
  if (cvxAmount === null || cvxAmount <= 0) return null;

  const idealCvxAtMarket = inputUsd / cvxUsd;
  if (idealCvxAtMarket <= 0) return null;
  return ((idealCvxAtMarket - cvxAmount) / idealCvxAtMarket) * 100;
}

export function annotateEnsoStepSlippage(
  routeInfo: RouteInfo | undefined,
  priceImpact: number | null,
): RouteInfo | undefined {
  if (!routeInfo?.steps.length || priceImpact === null || priceImpact <= 0.05) {
    return routeInfo;
  }

  let targetStepIdx = routeInfo.steps.findIndex((step) => step.protocol === "Enso");
  if (targetStepIdx < 0) {
    targetStepIdx = routeInfo.steps.findIndex((step) =>
      /\b(add liquidity|remove liquidity)\b/i.test(step.action ?? ""),
    );
  }
  if (targetStepIdx < 0) return routeInfo;

  return {
    ...routeInfo,
    steps: routeInfo.steps.map((step, index) =>
      index === targetStepIdx ? { ...step, slippage: priceImpact } : step,
    ),
  };
}

// A bundle quote this far below the route's own standalone estimate is a bad
// Enso quote, not market impact: the standalone leg and the bundle are priced
// in the same request, so honest quotes agree to within a few tenths of a
// percent. 5 Nov 2026: yvUSDC-1 → yscvxCRV bundled 1,095.65 shares while every
// on-chain path (and the standalone leg, 2,028 cvxCRV) gave ~1,777 shares. The
// bundle's slippage floor is derived from its own quote, so executing it would
// have locked in the ~38% loss.
export const ROUTE_QUOTE_SHORTFALL_LIMIT_PCT = 5;

export const ROUTE_QUOTE_SHORTFALL_MESSAGE_PREFIX = "Enso returned a bad quote";

function parseDisplayAmount(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number(value.replace(/,/g, ""));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Amount of the vault's underlying that the route's standalone estimate says
 * will be deposited (the "Deposit" step that feeds the target vault).
 */
export function routeDepositEstimate(
  routeInfo: RouteInfo | null | undefined,
  underlyingSymbol: string,
): number | null {
  const symbol = underlyingSymbol.toLowerCase();
  const steps = routeInfo?.steps ?? [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.action?.toLowerCase() !== "deposit") continue;
    if (step.tokenSymbol?.toLowerCase() !== symbol) continue;
    return parseDisplayAmount(step.amount);
  }
  return null;
}

/** Percent by which the bundle delivers less than the estimate (negative = more). */
export function routeQuoteShortfallPct(
  estimatedUnderlying: number | null,
  bundleUnderlying: number | null,
): number | null {
  if (estimatedUnderlying === null || bundleUnderlying === null) return null;
  // A real 0 is a 100% shortfall. Callers pass null when the bundle has no
  // amountsOut entry for the output (Enso omits some vault outputs).
  if (!(estimatedUnderlying > 0) || !Number.isFinite(bundleUnderlying) || bundleUnderlying < 0) {
    return null;
  }
  return ((estimatedUnderlying - bundleUnderlying) / estimatedUnderlying) * 100;
}

/**
 * Throws when a zap into a vault would deposit far less of the underlying than
 * the route's standalone estimate. `bundleUnderlying` is the bundle's share
 * output × assets-per-share. Skips silently when either side is unknown.
 */
export function assertBundleMatchesRouteEstimate(params: {
  routeInfo: RouteInfo | null | undefined;
  underlyingSymbol: string;
  bundleUnderlying: number | null;
  /** User slippage in bps. Some builders size bundle legs with this buffer, so the limit never drops below it. */
  slippageBps?: string | number;
}): void {
  assertBundleOutputMatchesEstimate({
    estimate: routeDepositEstimate(params.routeInfo, params.underlyingSymbol),
    bundleAmount: params.bundleUnderlying,
    symbol: params.underlyingSymbol,
    verb: "deposit",
    slippageBps: params.slippageBps,
  });
}

/**
 * Throws the bad-quote error when the bundle delivers more than
 * max(5%, slippage + 1%) less `symbol` than an independent estimate of the
 * same leg. Skips when either side is unknown.
 */
export function assertBundleOutputMatchesEstimate(params: {
  estimate: number | null;
  bundleAmount: number | null;
  symbol: string;
  /** "deposit" (into a vault) or "deliver" (to the wallet). */
  verb: "deposit" | "deliver";
  slippageBps?: string | number;
}): void {
  const shortfall = routeQuoteShortfallPct(params.estimate, params.bundleAmount);
  const slippagePct = Number(params.slippageBps ?? 0) / 100;
  const limit = Math.max(
    ROUTE_QUOTE_SHORTFALL_LIMIT_PCT,
    Number.isFinite(slippagePct) ? slippagePct + 1 : 0,
  );
  if (shortfall === null || shortfall <= limit) return;
  const fmt = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  throw new Error(
    `${ROUTE_QUOTE_SHORTFALL_MESSAGE_PREFIX}: the zap would ${params.verb} ~${fmt(params.bundleAmount!)} ` +
      `${params.symbol}, ${shortfall.toFixed(1)}% below the ~${fmt(params.estimate!)} ` +
      `${params.symbol} the market route gives. Try again in a moment or change the amount.`,
  );
}

// A negative impact means the quote returns more USD than it takes. Small
// negatives are noise or positive slippage; a large one means the quote beats
// every real pool and will most likely revert on-chain (min-out above what
// the market can fill), costing gas. 10 Nov 2026: 0.0265 CRV → ETH quoted
// 0.00000417 ETH vs 0.00000331 on Curve TriCRV, shown as a green "-25.69%".
// Warn rather than block: for illiquid tokens (pxCVX etc.) our USD prices are
// approximations, so a large negative can also mean our price is off.
export const ABOVE_MARKET_WARN_PCT = 5;

export function isQuoteAboveMarket(priceImpact: number | null | undefined): boolean {
  return priceImpact != null && Number.isFinite(priceImpact) && priceImpact < -ABOVE_MARKET_WARN_PCT;
}

/** Text colour for the Price Impact value on the zap UIs. */
export function priceImpactClassName(priceImpact: number | null | undefined): string {
  if (priceImpact == null) return "";
  if (isQuoteAboveMarket(priceImpact)) return "text-[var(--warning)]";
  if (priceImpact < 0) return "text-green-500";
  if (priceImpact > 2) return "text-[var(--destructive)]";
  if (priceImpact > 1) return "text-[var(--warning)]";
  return "";
}

export function aboveMarketWarning(priceImpact: number | null | undefined): string | null {
  if (!isQuoteAboveMarket(priceImpact)) return null;
  return `This quote is ${Math.abs(priceImpact!).toFixed(1)}% above market and will likely fail on-chain (gas is still spent). Try again or change the amount.`;
}

/**
 * Zaps are refused outright at or above this price impact (no CONFIRM
 * override). Between PRICE_IMPACT_CONFIRM_THRESHOLD (5%) and this, the user
 * must type CONFIRM. Higher than yearn's 5% hard cap because some of our
 * vaults hold illiquid assets (pxCVX) where 5-10% can be genuine at size.
 */
export const ZAP_IMPACT_HARD_CAP_PCT = 10;
export const ZAP_IMPACT_TOO_HIGH_PREFIX = "Price impact too high";
export const ZAP_UNVERIFIED_QUOTE_PREFIX = "Can't verify this quote";

/**
 * Refuses a zap quote that is either above the hard cap, or that swaps value
 * (a route with a value-changing step) while its price impact can't be
 * computed (a USD price is unknown), so nothing independent has checked it.
 * Routes with no swap (a plain deposit or redeem) have no impact by design.
 */
export function assertZapQuoteVerifiable<T extends { priceImpact: number | null; routeInfo?: RouteInfo | null }>(
  quote: T | null,
): T | null {
  if (!quote) return quote;
  const impact = quote.priceImpact;
  if (impact !== null && Number.isFinite(impact) && impact >= ZAP_IMPACT_HARD_CAP_PCT) {
    throw new Error(
      `${ZAP_IMPACT_TOO_HIGH_PREFIX}: about ${impact.toFixed(1)}% of the value would be lost (limit ${ZAP_IMPACT_HARD_CAP_PCT}%). ` +
        "Try a smaller amount, or swap to the vault's asset first and deposit it.",
    );
  }
  if ((impact === null || !Number.isFinite(impact)) && routeHasSwap(quote.routeInfo)) {
    throw new Error(
      `${ZAP_UNVERIFIED_QUOTE_PREFIX}: the value of what you would receive can't be checked right now. ` +
        "Try again shortly, or deposit the vault's asset directly.",
    );
  }
  return quote;
}

/**
 * Sets the route panel's Deposit step to the amount the executed bundle
 * deposits (when known), so the panel matches what will happen instead of a
 * standalone estimate. Call after the estimate check has used the original.
 */
export function withBundleDepositAmount(routeInfo: RouteInfo, underlyingSymbol: string, bundleUnderlying: number | null): RouteInfo {
  if (bundleUnderlying === null || !Number.isFinite(bundleUnderlying)) return routeInfo;
  let replaced = false;
  const steps = routeInfo.steps.map((step) => {
    if (replaced || step.action !== "Deposit" || step.tokenSymbol !== underlyingSymbol) return step;
    replaced = true;
    return { ...step, amount: bundleUnderlying.toFixed(4) };
  });
  return replaced ? { ...routeInfo, steps } : routeInfo;
}
