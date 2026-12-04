// Enso API Types
// SDK types: https://github.com/EnsoBuild/sdk-ts
import type { BundleData, BundleAction as SdkBundleAction } from "@ensofinance/sdk";

// Re-export SDK types for convenience
export type { BundleData, SdkBundleAction as BundleAction };

// Extract Hop type from BundleData.route (SDK doesn't export it directly)
export type Hop = NonNullable<BundleData["route"]>[number];

// Simplified token type for UI display
// SDK's TokenData has more fields (project, protocolSlug, apy, tvl, etc.)
// and nullable name/symbol which complicates UI usage
export interface EnsoToken {
  address: string;
  chainId: number;
  name: string;     // Non-nullable for UI convenience (SDK has string | null)
  symbol: string;   // Non-nullable for UI convenience (SDK has string | null)
  decimals: number;
  logoURI?: string; // Single logo URL (SDK has logosUri: string[])
  type: "base" | "defi";
}

export interface EnsoTokensResponse {
  data: EnsoToken[];
  meta: {
    total: number;
    // Nullable since @ensofinance/sdk 2.6.0 (PaginationMeta), e.g. for an empty result.
    lastPage: number | null;
    currentPage: number | null;
    perPage: number;
  };
}

// Route response from Enso /v1/shortcuts/route endpoint
export interface EnsoRouteResponse {
  tx: {
    to: string;
    data: string;
    value: string;
  };
  gas: string;
  amountOut: string;
  minAmountOut?: string;
  // Enso SDK returns route price impact in basis points, or null/undefined
  // when it cannot price one side of the route.
  priceImpact?: number | null;
  route: EnsoRouteStep[];
}

// Quote response from Enso /v1/shortcuts/quote: the output estimate without calldata.
export interface EnsoQuoteResponse {
  amountOut: string;
  // Basis points, or null/undefined when Enso cannot price one side.
  priceImpact?: number | null;
  route: Array<Pick<EnsoRouteStep, "action" | "protocol" | "tokenIn" | "tokenOut">>;
}

export interface EnsoRouteStep {
  action: string;
  protocol: string;
  tokenIn: string[];
  tokenOut: string[];
  amountIn: string[];
  amountOut: string[];
}

// Processed zap quote for UI
export interface ZapQuote {
  inputToken: EnsoToken;
  inputAmount: string;
  outputAmount: string;
  outputAmountFormatted: string;
  exchangeRate: number;
  // USD values for calculating real price impact
  inputUsdValue: number | null;
  outputUsdValue: number | null;
  // Calculated from USD values: ((inputUsd - outputUsd) / inputUsd) × 100
  // Positive = loss, Negative = gain
  priceImpact: number | null;
  gasEstimate: string;
  tx: EnsoRouteResponse["tx"];
  route: EnsoRouteStep[];
  // Route info for display (custom routes)
  routeInfo?: RouteInfo;
  legacyMorphoPermit?: LegacyMorphoPermitRequest;
  /**
   * Set when the swap is actually a direct ERC4626 vault deposit/withdraw at NAV
   * (input is the vault's underlying → deposit, or input is the vault share →
   * redeem). Bypasses Enso entirely; `tx` targets the vault directly and the
   * approval spender is the vault itself, not the Enso router.
   */
  directVault?: {
    vaultAddress: string;
    action: "deposit" | "withdraw";
    /** Vault share token symbol — used as the approval spender display name */
    symbol: string;
  };
}

// Zap direction
export type ZapDirection = "in" | "out";

// Simplified bundle action type for our use cases
// SDK exports strict BundleAction union type (RouteAction | DepositAction | RedeemAction | ...)
// We use this simpler type for flexibility with custom actions
export interface EnsoBundleAction {
  protocol: string;
  action: string;
  args: {
    tokenIn?: string;
    tokenOut?: string;
    amountIn?: string | { useOutputOfCallAt: number };
    primaryAddress?: string;
    receiver?: string;
    [key: string]: unknown;
  };
}

// Simplified bundle response type
// SDK's BundleData has more fields (bundle, createdAt, feeAmount)
// We use this subset for our response handling
export interface EnsoBundleResponse {
  tx: {
    to: string;
    data: string;
    value: string;
    from: string;
  };
  gas: string;
  amountsOut: Record<string, string>;
  minAmountsOut?: Record<string, string>;
  route?: Hop[];  // Route steps from SDK BundleData.route
  priceImpact?: number | null;
  routeInfo?: RouteInfo;
  legacyMorphoPermit?: LegacyMorphoPermitRequest;
}

export interface LegacyMorphoPermitCall {
  to: string;
  data: string;
  value: string;
  skipRevert: boolean;
  callbackHash: string;
}

export interface LegacyMorphoPermitRequest {
  token: string;
  spender: string;
  amount: string;
  postPermitCalls: LegacyMorphoPermitCall[];
}

// Individual route step for detailed display
export interface RouteStep {
  tokenSymbol: string;      // Token symbol shown in the pill
  tokenAddress?: string;    // Address for icon lookup
  outputTokenSymbol?: string; // Optional output token symbol for [in -> out] display
  action: string;           // "Swap", "Mint", "Add Liquidity", "Remove Liquidity", "Stake", "Deposit", "Redeem", "Withdraw"
  description?: string;     // Optional: "for CVX", "from crvUSD", etc. (action is primary label)
  protocol: string;         // Protocol name (e.g., "Enso", "Curve", "Convex", "Yearn")
  amount?: string;          // Optional: formatted amount for this step
  rawAmount?: string;       // Optional raw token amount, for quote math
  bonus?: number;           // Optional: bonus % for this step (e.g., +2.5% from Curve swap)
  bonusAmount?: string;     // Optional: bonus amount (e.g., "2.5" extra tokens vs 1:1 mint)
  bonusSymbol?: string;     // Optional: token symbol for bonus (e.g., "pxCVX")
  slippage?: number;        // Optional: price-impact % for this step (e.g., 8.03 for 8.03% loss vs market mid-price)
  legs?: RouteStepLeg[];    // Optional: per-token breakdown of a multi-token step (e.g. a balanced add_liquidity)
}

// One coin deposited into / withdrawn from a pool by a multi-token route step.
export interface RouteStepLeg {
  tokenSymbol: string;      // Token symbol shown in the breakdown list
  tokenAddress?: string;    // Address for icon lookup
  amount: string;           // Formatted amount for this coin
  rawAmount?: string;       // Raw token amount, for quote math
  shareBps?: number;        // Share of the step's deposit/withdrawal, in bps (10000 = 100%)
}

// Route info for display
export interface RouteInfo {
  steps: RouteStep[];       // Detailed steps for visual display
  // Legacy format (backward compat)
  tokens?: string[];        // Token symbols: ["ETH", "CVX", "pxCVX", "yspxCVX"]
  protocols?: string[];     // Protocols: ["Enso", "Curve", "Yearn"]
  // Hybrid route details (pxCVX/lpxCVX only)
  hybrid?: {
    swapAmount: string;     // Amount swapped via Curve (formatted)
    mintAmount: string;     // Amount minted 1:1 (formatted)
    swapBonus: number;      // Bonus % from swap (e.g., 2.5 = +2.5%)
    swapProtocol: string;   // "Curve"
    mintProtocol: string;   // "Convex" or "Pirex"
  };
}

// Extended bundle response with route info
export interface CustomBundleResponse extends EnsoBundleResponse {
  routeInfo: RouteInfo;
}

// Simulation result types
export interface SimulationAssetChange {
  type: "send" | "receive" | "repay" | "borrow" | "deposit";
  symbol: string;
  amount: string;       // Human readable
  rawAmount: string;    // Wei/raw units
  address: string;      // Token address
  decimals: number;
  logo?: string;
  dollarValue?: string;
  /** Optional annotation, e.g. "leftover" for dust returned by a balanced deposit. */
  label?: string;
}

export interface SimulationResult {
  success: boolean;
  gasUsed: number | null;
  errorMessage: string | { id?: string; slug?: string; message?: string } | null;
  simulationId: string | null;
  tenderlyUrl: string | null;
  assetChanges: SimulationAssetChange[];
  // When Tenderly is unavailable but eth_call passed
  simulationUnavailable?: boolean;
  simulationUnavailableReason?: string;
}
