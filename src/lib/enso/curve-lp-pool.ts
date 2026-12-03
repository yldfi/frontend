import { decodeAbiParameters, encodeFunctionData, parseAbi } from "viem";
import { computeCurveLpNavUsd } from "@yldfi/enso-core/curve-lp";
import { batchRpcCalls, stableswapExact } from "@/lib/curve";
import { rpcWithFallback } from "./api";
import type { CurvePoolVariant, VerifiedCurveLpTarget } from "./curve-lp-registry";

export const CURVE_SCALE = 10n ** 18n;

const POOL_READ_ABI = parseAbi([
  "function balances(uint256 i) view returns (uint256)",
  "function stored_rates() view returns (uint256[])",
  "function totalSupply() view returns (uint256)",
  "function calc_token_amount(uint256[] amounts, bool is_deposit) view returns (uint256)",
  "function calc_withdraw_one_coin(uint256 burn_amount, int128 i) view returns (uint256)",
]);

const LEGACY_CALC_ABI = parseAbi([
  "function calc_token_amount(uint256[2] amounts, bool is_deposit) view returns (uint256)",
]);

const YEARN_V2_PPS_ABI = parseAbi([
  "function pricePerShare() view returns (uint256)",
]);

export interface CurveTwoCoinPoolState {
  balances: [bigint, bigint];
  /** Rate multipliers scaling raw token balances to 1e18 comparable value units. */
  rates: [bigint, bigint];
  totalSupply: bigint;
}

/** Exact StableSwap math for a pool, verified against the pool's own `get_dy` (see `readCurveExactPoolModel`). */
export interface CurveExactPoolModel {
  params: Parameters<typeof stableswapExact.getDyVariant>[0];
}

export interface GenericBalancedSplit {
  forCoin0: bigint;
  forCoin1: bigint;
}

function requireUint256(val: bigint | null | undefined, label: string): bigint {
  if (val == null) {
    throw new Error(`Empty RPC response for ${label}`);
  }
  return val;
}

async function ethCallRaw(to: string, data: string): Promise<string | null> {
  const reply = await rpcWithFallback<{ result?: string; error?: unknown }>({
    jsonrpc: "2.0",
    id: 1,
    method: "eth_call",
    params: [{ to, data }, "latest"],
  });
  if (reply.error || !reply.result || reply.result === "0x") return null;
  return reply.result;
}

/**
 * Reads live balances, totalSupply, and precision/stored_rates for any 2-coin
 * Curve StableSwap (NG or Legacy) pool.
 */
export async function readCurveTwoCoinPoolState(
  target: Pick<VerifiedCurveLpTarget, "pool" | "lpToken" | "poolVariant" | "coinDecimals">,
): Promise<CurveTwoCoinPoolState> {
  const calls = [
    {
      to: target.pool,
      data: encodeFunctionData({ abi: POOL_READ_ABI, functionName: "balances", args: [0n] }),
    },
    {
      to: target.pool,
      data: encodeFunctionData({ abi: POOL_READ_ABI, functionName: "balances", args: [1n] }),
    },
    {
      to: target.lpToken,
      data: encodeFunctionData({ abi: POOL_READ_ABI, functionName: "totalSupply" }),
    },
  ];

  const [scalarResults, ratesHex] = await Promise.all([
    batchRpcCalls(calls),
    target.poolVariant === "ng"
      ? ethCallRaw(
          target.pool,
          encodeFunctionData({ abi: POOL_READ_ABI, functionName: "stored_rates" }),
        )
      : Promise.resolve(null),
  ]);

  const bal0 = requireUint256(scalarResults[0], `balances(0) on ${target.pool}`);
  const bal1 = requireUint256(scalarResults[1], `balances(1) on ${target.pool}`);
  const totalSupply = requireUint256(scalarResults[2], `totalSupply() on ${target.lpToken}`);
  if (bal0 <= 0n || bal1 <= 0n || totalSupply <= 0n) {
    throw new Error(`Invalid zero state for Curve pool ${target.pool}`);
  }

  let rates: [bigint, bigint];
  if (target.poolVariant === "ng" && ratesHex) {
    const [decoded] = decodeAbiParameters([{ type: "uint256[]" }], ratesHex as `0x${string}`);
    if (decoded.length !== 2) {
      throw new Error(`Unexpected stored_rates length ${decoded.length} on ${target.pool}`);
    }
    rates = [decoded[0], decoded[1]];
  } else {
    const dec0 = target.coinDecimals[0] ?? 18;
    const dec1 = target.coinDecimals[1] ?? 18;
    rates = [10n ** BigInt(Math.max(0, 36 - dec0)), 10n ** BigInt(Math.max(0, 36 - dec1))];
  }

  return {
    balances: [bal0, bal1],
    rates,
    totalSupply,
  };
}

const EXACT_POOL_ABI = parseAbi([
  "function A_precise() view returns (uint256)",
  "function fee() view returns (uint256)",
  "function offpeg_fee_multiplier() view returns (uint256)",
  "function admin_fee() view returns (uint256)",
  "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
]);

/**
 * Builds exact StableSwap math for a 2-coin pool and checks it against the pool: the model is only
 * returned if it reproduces the pool's own `get_dy` in both directions at a probe size (0.1% of each
 * reserve). Pools that do not match (other contract families, odd rounding, state that moved between
 * the reads) return null and callers keep their un-modelled rule.
 */
export async function readCurveExactPoolModel(
  target: Pick<VerifiedCurveLpTarget, "pool" | "poolVariant">,
  state: CurveTwoCoinPoolState,
): Promise<CurveExactPoolModel | null> {
  try {
    const dx0 = state.balances[0] / 1000n > 0n ? state.balances[0] / 1000n : 1n;
    const dx1 = state.balances[1] / 1000n > 0n ? state.balances[1] / 1000n : 1n;
    const pool = target.pool;
    const [offpegHex, mandatory] = await Promise.all([
      ethCallRaw(pool, encodeFunctionData({ abi: EXACT_POOL_ABI, functionName: "offpeg_fee_multiplier" })),
      batchRpcCalls([
        { to: pool, data: encodeFunctionData({ abi: EXACT_POOL_ABI, functionName: "A_precise" }) },
        { to: pool, data: encodeFunctionData({ abi: EXACT_POOL_ABI, functionName: "fee" }) },
        { to: pool, data: encodeFunctionData({ abi: EXACT_POOL_ABI, functionName: "admin_fee" }) },
        { to: pool, data: encodeFunctionData({ abi: EXACT_POOL_ABI, functionName: "get_dy", args: [0n, 1n, dx0] }) },
        { to: pool, data: encodeFunctionData({ abi: EXACT_POOL_ABI, functionName: "get_dy", args: [1n, 0n, dx1] }) },
      ]),
    ]);
    const [ampPrecise, fee, adminFee, dy01, dy10] = mandatory;
    if (ampPrecise == null || fee == null || adminFee == null || dy01 == null || dy10 == null) return null;
    const offpeg = offpegHex ? BigInt(offpegHex) : 0n;

    const variants = target.poolVariant === "ng" ? (["ng"] as const) : (["plain", "legacy"] as const);
    for (const variant of variants) {
      const params = {
        variant,
        balances: [...state.balances],
        rates: [...state.rates],
        A: ampPrecise / 100n,
        ampPrecise,
        fee,
        offpegFeeMultiplier: offpeg,
        adminFee,
        totalSupply: state.totalSupply,
      } as CurveExactPoolModel["params"];
      try {
        if (
          stableswapExact.getDyVariant(params, 0, 1, dx0) === dy01 &&
          stableswapExact.getDyVariant(params, 1, 0, dx1) === dy10
        ) {
          return { params };
        }
      } catch {
        // try the next variant
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** The pool's marginal bid for `dxUnit` of coin `i`, in coin (1 - i) native units. */
export function curveBidForCoin(
  model: CurveExactPoolModel,
  i: 0 | 1,
  dxUnit: bigint,
  balances: readonly bigint[] = model.params.balances,
): bigint {
  return stableswapExact.getDyVariant({ ...model.params, balances: [...balances] }, i, i === 0 ? 1 : 0, dxUnit);
}

/**
 * How many bps adding `amounts` pushes the pool's bid for coin `i` further from `referenceBid` (the market
 * price of `dxUnit` of coin i in the other coin's native units), in either direction. A move toward the
 * reference counts as 0.
 */
export function curveDepositDeviationIncreaseBps(
  model: CurveExactPoolModel,
  amounts: readonly [bigint, bigint],
  i: 0 | 1,
  dxUnit: bigint,
  referenceBid: bigint,
): bigint {
  if ((amounts[0] <= 0n && amounts[1] <= 0n) || referenceBid <= 0n || dxUnit <= 0n) return 0n;
  const deviationBps = (bid: bigint) => {
    const gap = bid >= referenceBid ? bid - referenceBid : referenceBid - bid;
    return (gap * 10_000n) / referenceBid;
  };
  const before = deviationBps(curveBidForCoin(model, i, dxUnit));
  const after = stableswapExact.calcAddLiquidityExact(model.params, [...amounts]);
  const afterBps = deviationBps(curveBidForCoin(model, i, dxUnit, after.balances));
  return afterBps > before ? afterBps - before : 0n;
}

/**
 * Returns Curve LP per 1 target share (1e18 scaled).
 * Raw LP, Curve Gauge, Stake DAO RewardVault, and Convex DepositToken are 1:1;
 * Yearn V2 reads live pricePerShare().
 */
export async function readCurveTargetPricePerShare(
  target: Pick<VerifiedCurveLpTarget, "address" | "symbol" | "isOneToOne">,
): Promise<bigint> {
  if (target.isOneToOne) return CURVE_SCALE;
  const [ppsWord] = await batchRpcCalls([
    {
      to: target.address,
      data: encodeFunctionData({ abi: YEARN_V2_PPS_ABI, functionName: "pricePerShare" }),
    },
  ]);
  const pps = requireUint256(ppsWord, `${target.symbol}.pricePerShare()`);
  if (pps <= 0n) {
    throw new Error(`Invalid zero pricePerShare for ${target.symbol}`);
  }
  return pps;
}

export function curveLpToTargetShares(lpAmount: bigint, targetPps: bigint): bigint {
  if (targetPps === CURVE_SCALE) return lpAmount;
  return (lpAmount * CURVE_SCALE) / targetPps;
}

export function curveTargetSharesToLp(shares: bigint, targetPps: bigint): bigint {
  if (targetPps === CURVE_SCALE) return shares;
  return (shares * targetPps) / CURVE_SCALE;
}

/**
 * Quotes exact LP minted by Curve `calc_token_amount` directly on-chain for
 * either StableSwap-NG (`uint256[]`) or Legacy (`uint256[2]`).
 */
export async function quoteCurveAddLiquidity(
  pool: string,
  variant: Exclude<CurvePoolVariant, "unsupported">,
  amounts: [bigint, bigint],
): Promise<bigint> {
  if (amounts[0] <= 0n && amounts[1] <= 0n) return 0n;
  const data =
    variant === "ng"
      ? encodeFunctionData({
          abi: POOL_READ_ABI,
          functionName: "calc_token_amount",
          args: [[amounts[0], amounts[1]], true],
        })
      : encodeFunctionData({
          abi: LEGACY_CALC_ABI,
          functionName: "calc_token_amount",
          args: [[amounts[0], amounts[1]], true],
        });
  const [lpOut] = await batchRpcCalls([{ to: pool, data }]);
  return lpOut ?? 0n;
}

/**
 * Quotes exact single-coin withdrawal output via Curve `calc_withdraw_one_coin`.
 */
export async function quoteCurveWithdrawOneCoin(
  pool: string,
  lpAmount: bigint,
  coinIndex: 0 | 1,
): Promise<bigint> {
  if (lpAmount <= 0n) return 0n;
  const [coinOut] = await batchRpcCalls([
    {
      to: pool,
      data: encodeFunctionData({
        abi: POOL_READ_ABI,
        functionName: "calc_withdraw_one_coin",
        args: [lpAmount, BigInt(coinIndex)],
      }),
    },
  ]);
  return coinOut ?? 0n;
}

/**
 * Computes the proportional balanced input split for any 2-coin Curve pool so
 * that after converting `forCoin0` into coin0 and `forCoin1` into coin1 (at
 * relative raw-unit rate `coin1PerCoin0Scaled = (coin1Out * 1e18) / coin0Out`),
 * the deposited amounts match `balances[0] / balances[1]`.
 *
 * Derivation:
 *   R = bal0 / bal1
 *   forCoin0 / (forCoin1 * r) = R  =>  forCoin1 = amountIn / (1 + R * r)
 */
export function calcGenericBalancedSplit(
  amountIn: bigint,
  poolBalances: [bigint, bigint],
  coin1PerCoin0Scaled: bigint,
): GenericBalancedSplit {
  if (amountIn <= 0n) {
    throw new Error("Input amount must be positive");
  }
  const [bal0, bal1] = poolBalances;
  if (bal0 <= 0n || bal1 <= 0n || coin1PerCoin0Scaled <= 0n) {
    throw new Error("Pool balances and exchange rate must be positive");
  }

  const ratioScaled = (bal0 * CURVE_SCALE) / bal1;
  const denominator = CURVE_SCALE + (ratioScaled * coin1PerCoin0Scaled) / CURVE_SCALE;
  const forCoin1 = (amountIn * CURVE_SCALE) / denominator;
  const forCoin0 = amountIn - forCoin1;

  // Collapse sub-0.5% dust legs so we don't pay extra swap gas for negligible value.
  if (forCoin0 * 200n < amountIn) {
    return { forCoin0: 0n, forCoin1: amountIn };
  }
  if (forCoin1 * 200n < amountIn) {
    return { forCoin0: amountIn, forCoin1: 0n };
  }
  return { forCoin0, forCoin1 };
}

/** Index of the heavier coin in rate-adjusted pool units. */
export function heavierPoolCoinIndex(state: CurveTwoCoinPoolState): 0 | 1 {
  const xp0 = (state.balances[0] * state.rates[0]) / CURVE_SCALE;
  const xp1 = (state.balances[1] * state.rates[1]) / CURVE_SCALE;
  return xp0 >= xp1 ? 0 : 1;
}

/**
 * Computes exact mark-to-market USD price of 1 Curve LP token (or 1 target
 * wrapper share) from live pool balances and coin USD prices.
 */
export function computeCurveLpUsdPrice(params: {
  state: CurveTwoCoinPoolState;
  coin0Usd: number;
  coin1Usd: number;
  coin0Decimals: number;
  coin1Decimals: number;
  targetPps?: bigint;
}): number {
  const {
    state,
    coin0Usd,
    coin1Usd,
    coin0Decimals,
    coin1Decimals,
    targetPps = CURVE_SCALE,
  } = params;
  const lpUsd = computeCurveLpNavUsd({
    balances: state.balances,
    decimals: [coin0Decimals, coin1Decimals],
    pricesUsd: [coin0Usd, coin1Usd],
    totalSupply: state.totalSupply,
  });
  if (lpUsd == null) return 0;
  return lpUsd * (Number(targetPps) / 1e18);
}
