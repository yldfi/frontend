import { decodeAbiParameters, encodeFunctionData, parseAbi } from "viem";
import { YSCVXCRV_LP, type YscvxCrvLpTargetConfig } from "@/config/vaults";
import { batchRpcCalls, stableswapExact } from "@/lib/curve";
import { rpcWithFallback } from "./api";
import { CURVE_TRICRV_POOL } from "./bundle-helpers";

export const SCALE = 10n ** 18n;
const UINT128_MAX = (1n << 128n) - 1n;
/** Fallback relative gain (bps) for a 2-leg Maverick split when live gas pricing is unavailable. */
const MAVERICK_SPLIT_MIN_GAIN_BPS = 5n;
/** Approximate gas units for the Enso CRV->cvxCRV + ERC-4626 yscvxCRV.deposit() leg. */
export const ENSO_CVXCRV_VAULT_GAS = 260_000n;
/** Extra gas overhead for CRV 0-reset approvals + wrapper when 100% Maverick replaces Enso+vault. */
export const MAVERICK_ONLY_OVERHEAD_GAS = 40_000n;
/** Extra gas overhead when adding Maverick as a second leg alongside Enso+vault. */
export const MAVERICK_SPLIT_OVERHEAD_GAS = 55_000n;
export const DEFAULT_MAVERICK_SWAP_GAS = 160_000n;
/**
 * Extra gas of a balanced yscvxCRV zap-in over the single-sided deposit when the
 * CRV leg is yscvxCRV.redeem() + Curve cvxCRV/CRV exchange (measured on a mainnet
 * simulation: 1,634,913 vs 1,011,906 total gas, ~623k).
 */
export const BALANCED_REDEEM_CURVE_EXTRA_GAS = 625_000n;
/**
 * Extra gas of a balanced yscvxCRV zap-in over the single-sided deposit when the
 * CRV leg is a Maverick V2 swap (router swap ~150k, plus approval and the
 * balanced add_liquidity wrapper). Measured through the real router on a mainnet
 * fork: +204k (a 10k deposit against a 1k one) and ~218k in an action replay.
 */
export const BALANCED_MAVERICK_EXTRA_GAS = 220_000n;
/**
 * Extra gas of a balanced cvxCRV zap-in over the single-sided cvxCRV -> yscvxCRV
 * deposit: one Curve cvxCRV/CRV exchange (~105k) plus the balanced add_liquidity
 * wrapper (~70k). Measured once through the real router on a mainnet fork: +188k
 * (a 12k deposit against a 2k one).
 */
export const BALANCED_CVXCRV_EXTRA_GAS = 200_000n;
/**
 * Gas of the yscvxCRV -> CRV exit legs used to compare venues on zap-out:
 * ERC-4626 redeem (~549k) + Curve cvxCRV/CRV exchange (~105k) + approvals, versus
 * a Maverick router swap (~150k) + approval. Only the difference (~500k) matters.
 * Not measured end to end; the zap-in data puts the same gap at ~405k-450k.
 */
export const EXIT_REDEEM_CURVE_LEG_GAS = 680_000n;
export const EXIT_MAVERICK_LEG_GAS = 180_000n;
/**
 * Largest additional shortfall (bps) of the pool's yscvxCRV bid below the market
 * exit price that a single-sided yscvxCRV deposit may cause before the balanced
 * route is forced regardless of gas.
 */
export const DIRECT_DEPOSIT_MAX_OVERSHOOT_BPS = 200n;
/**
 * When no balanced quote is available at all, a single-sided deposit is refused
 * if it alone would move the pool's yscvxCRV bid by more than this (bps).
 */
export const DIRECT_DEPOSIT_MAX_UNPRICED_MOVE_BPS = 200n;
/**
 * The price guard may force the balanced route only while it costs at most this
 * much (bps of the single-sided LP), counting the balanced route's extra gas.
 */
export const GUARD_MAX_LP_SACRIFICE_BPS = 100n;
/** Extra LP (bps) the balanced route must mint to win when live gas pricing is unavailable. */
export const BALANCED_FALLBACK_MIN_ADVANTAGE_BPS = 10n;
/**
 * Tick window for Maverick quotes, relative to the pool's active tick region (the kind-15 pool sits near
 * tick 150). A zero limit reverts when selling token A; an unbounded one (INT32 extremes) makes a swap that
 * exhausts the pool's liquidity walk empty ticks until the node gives up (seconds, then provider cooldowns).
 * Within this window a swap larger than the pool's depth returns a partial fill, which the quote rejects.
 */
const MAVERICK_TICK_LIMIT_SELL_A = 10_000;
const MAVERICK_TICK_LIMIT_SELL_B = -10_000;
/** Fractions of the CRV->yscvxCRV sell leg considered for Maverick V2. */
export const MAVERICK_SPLIT_CANDIDATES = [0, 10, 25, 50, 75, 100] as const;

const POOL_STATE_ABI = parseAbi([
  "function balances(uint256 i) view returns (uint256)",
  "function stored_rates() view returns (uint256[])",
  "function A() view returns (uint256)",
  "function A_precise() view returns (uint256)",
  "function fee() view returns (uint256)",
  "function offpeg_fee_multiplier() view returns (uint256)",
  "function admin_fee() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
]);

const ERC4626_CONVERT_ABI = parseAbi([
  "function convertToAssets(uint256 shares) view returns (uint256)",
]);

const YEARN_V2_PPS_ABI = parseAbi([
  "function pricePerShare() view returns (uint256)",
]);

const MAVERICK_QUOTER_ABI = parseAbi([
  "function calculateSwap(address pool, uint128 amount, bool tokenAIn, bool exactOutput, int32 tickLimit) returns (uint256 amountIn, uint256 amountOut, uint256 gasEstimate)",
]);

const CURVE_GET_DY_ABI = parseAbi([
  "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
]);

const TRICRV_GET_DY_ABI = parseAbi([
  "function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256)",
]);

export interface MaverickSwapQuote {
  out: bigint;
  gasEstimate: bigint;
}

export interface YscvxCrvPoolState {
  balances: [bigint, bigint];
  rates: [bigint, bigint];
  A: bigint;
  ampPrecise: bigint;
  fee: bigint;
  offpegFeeMultiplier: bigint;
  adminFee: bigint;
  totalSupply: bigint;
  /** yscvxCRV.convertToAssets(1e18): cvxCRV per 1 yscvxCRV (1e18 scaled). */
  yscvxCrvAssetsPerShare: bigint;
}

export interface BalancedSplit {
  /** Input portion routed to CRV (coin 0). */
  forCrv: bigint;
  /** Input portion routed to yscvxCRV (coin 1). */
  forYscvxCrv: bigint;
}

export interface CrvToYscvxCrvVenueSplit {
  /** CRV routed directly through Maverick V2 kind-15 yscvxCRV/CRV pool. */
  maverickIn: bigint;
  /** Expected yscvxCRV from the Maverick leg. */
  maverickExpectedOut: bigint;
  /** CRV routed through Enso CRV -> cvxCRV + yscvxCRV.deposit(). */
  ensoIn: bigint;
  /** Expected yscvxCRV from the Enso + vault leg. */
  ensoExpectedOut: bigint;
  /** Total expected yscvxCRV across both legs. */
  totalExpectedOut: bigint;
}

function requireUint256(val: bigint | null | undefined, label: string): bigint {
  if (val == null) {
    throw new Error(`Empty RPC response for ${label}`);
  }
  return val;
}

async function ethCallRaw(to: string, data: string): Promise<string | null> {
  const reply = await rpcWithFallback<{ result?: string }>({
    jsonrpc: "2.0",
    id: 1,
    method: "eth_call",
    params: [{ to, data }, "latest"],
  });
  return reply.result && reply.result !== "0x" ? reply.result : null;
}

/**
 * Reads the complete Curve yscvxCRV/CRV StableSwap-NG pool state and yscvxCRV
 * ERC-4626 convertToAssets(1e18). Single-word getters run in one batchRpcCalls
 * batch; multi-word stored_rates() runs in parallel via ethCallRaw.
 */
export async function readYscvxCrvPoolState(): Promise<YscvxCrvPoolState> {
  const pool = YSCVXCRV_LP.POOL;
  const [scalarResults, ratesHex] = await Promise.all([
    batchRpcCalls([
      { to: pool, data: encodeFunctionData({ abi: POOL_STATE_ABI, functionName: "balances", args: [0n] }) },
      { to: pool, data: encodeFunctionData({ abi: POOL_STATE_ABI, functionName: "balances", args: [1n] }) },
      { to: pool, data: encodeFunctionData({ abi: POOL_STATE_ABI, functionName: "A" }) },
      { to: pool, data: encodeFunctionData({ abi: POOL_STATE_ABI, functionName: "A_precise" }) },
      { to: pool, data: encodeFunctionData({ abi: POOL_STATE_ABI, functionName: "fee" }) },
      { to: pool, data: encodeFunctionData({ abi: POOL_STATE_ABI, functionName: "offpeg_fee_multiplier" }) },
      { to: pool, data: encodeFunctionData({ abi: POOL_STATE_ABI, functionName: "admin_fee" }) },
      { to: pool, data: encodeFunctionData({ abi: POOL_STATE_ABI, functionName: "totalSupply" }) },
      {
        to: YSCVXCRV_LP.YSCVXCRV,
        data: encodeFunctionData({ abi: ERC4626_CONVERT_ABI, functionName: "convertToAssets", args: [SCALE] }),
      },
    ]),
    ethCallRaw(
      pool,
      encodeFunctionData({ abi: POOL_STATE_ABI, functionName: "stored_rates" }),
    ),
  ]);

  const bal0 = requireUint256(scalarResults[0], "balances(0)");
  const bal1 = requireUint256(scalarResults[1], "balances(1)");
  if (!ratesHex) {
    throw new Error("Empty RPC response for stored_rates()");
  }
  const [rates] = decodeAbiParameters([{ type: "uint256[]" }], ratesHex as `0x${string}`);
  if (rates.length !== 2) {
    throw new Error(`Unexpected stored_rates length ${rates.length} for yscvxCRV/CRV pool`);
  }
  const A = requireUint256(scalarResults[2], "A()");
  const ampPrecise = requireUint256(scalarResults[3], "A_precise()");
  const fee = requireUint256(scalarResults[4], "fee()");
  const offpegFeeMultiplier = requireUint256(scalarResults[5], "offpeg_fee_multiplier()");
  const adminFee = requireUint256(scalarResults[6], "admin_fee()");
  const totalSupply = requireUint256(scalarResults[7], "totalSupply()");
  const yscvxCrvAssetsPerShare = requireUint256(scalarResults[8], "yscvxCRV.convertToAssets(1e18)");

  if (bal0 <= 0n || bal1 <= 0n || totalSupply <= 0n || yscvxCrvAssetsPerShare <= 0n) {
    throw new Error("Invalid zero state returned for yscvxCRV/CRV pool");
  }

  return {
    balances: [bal0, bal1],
    rates: [rates[0], rates[1]],
    A,
    ampPrecise,
    fee,
    offpegFeeMultiplier,
    adminFee,
    totalSupply,
    yscvxCrvAssetsPerShare,
  };
}

/**
 * Returns Curve LP per 1 target token share (1e18 scaled).
 * Curve LP, Curve Gauge, Stake DAO RewardVault, and Convex DepositToken are 1:1;
 * Yearn V2 reads live pricePerShare().
 */
export async function readTargetLpPricePerShare(target: YscvxCrvLpTargetConfig): Promise<bigint> {
  if (target.isOneToOne) return SCALE;
  const [res] = await batchRpcCalls([
    {
      to: target.address,
      data: encodeFunctionData({ abi: YEARN_V2_PPS_ABI, functionName: "pricePerShare" }),
    },
  ]);
  const pps = requireUint256(res, `${target.symbol}.pricePerShare()`);
  if (pps <= 0n) {
    throw new Error(`Invalid zero pricePerShare for ${target.symbol}`);
  }
  return pps;
}

export function lpToTargetShares(lpAmount: bigint, targetPps: bigint): bigint {
  if (targetPps === SCALE) return lpAmount;
  return (lpAmount * SCALE) / targetPps;
}

export function targetSharesToLp(shares: bigint, targetPps: bigint): bigint {
  if (targetPps === SCALE) return shares;
  return (shares * targetPps) / SCALE;
}

/**
 * Quotes CRV -> yscvxCRV (or yscvxCRV -> CRV when `tokenAIn = true`) on the
 * Maverick V2 kind-15 pool for multiple candidate sizes in parallel eth_call
 * requests. Returns `{ out: 0n, gasEstimate: 0n }` for sizes that exceed
 * uint128, revert, or partially fill (insufficient tick liquidity).
 */
export async function quoteMaverickCrvToYscvxCrvBatch(
  amountsIn: readonly bigint[],
  tokenAIn = false,
): Promise<MaverickSwapQuote[]> {
  return Promise.all(
    amountsIn.map(async (amount): Promise<MaverickSwapQuote> => {
      if (amount <= 0n || amount > UINT128_MAX) return { out: 0n, gasEstimate: 0n };
      try {
        const hex = await ethCallRaw(
          YSCVXCRV_LP.MAVERICK_QUOTER,
          encodeFunctionData({
            abi: MAVERICK_QUOTER_ABI,
            functionName: "calculateSwap",
            args: [
              YSCVXCRV_LP.MAVERICK_POOL,
              amount,
              tokenAIn,
              false,
              tokenAIn ? MAVERICK_TICK_LIMIT_SELL_A : MAVERICK_TICK_LIMIT_SELL_B,
            ],
          }),
        );
        if (!hex) return { out: 0n, gasEstimate: 0n };
        const [usedIn, amountOut, gasEstimate] = decodeAbiParameters(
          [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
          hex as `0x${string}`,
        );
        // Reject partial fills (Maverick can stop at tick limit and return usedIn < requested).
        if (usedIn < amount || amountOut <= 0n) {
          return { out: 0n, gasEstimate: 0n };
        }
        return {
          out: amountOut,
          gasEstimate: gasEstimate > 0n ? gasEstimate : DEFAULT_MAVERICK_SWAP_GAS,
        };
      } catch {
        return { out: 0n, gasEstimate: 0n };
      }
    }),
  );
}

/**
 * Quotes Curve cvxCRV/CRV NG pool get_dy(1, 0, dx) (cvxCRV -> CRV).
 */
export async function quoteCurveCvxCrvToCrv(amountIn: bigint): Promise<bigint> {
  if (amountIn <= 0n) return 0n;
  try {
    const [crvOut] = await batchRpcCalls([
      {
        to: YSCVXCRV_LP.CURVE_CVXCRV_POOL,
        data: encodeFunctionData({
          abi: CURVE_GET_DY_ABI,
          functionName: "get_dy",
          args: [1n, 0n, amountIn],
        }),
      },
    ]);
    return crvOut ?? 0n;
  } catch {
    return 0n;
  }
}

/**
 * Reads live on-chain gas price converted into yscvxCRV wei per 1 gas unit
 * using eth_gasPrice and Curve TriCRV WETH -> CRV rate (0 Enso credits).
 * Returns null if either RPC call fails so callers can fall back safely.
 */
export async function readGasCostPerUnitYscvxCrv(
  yscvxCrvPerCrvScaled: bigint,
): Promise<bigint | null> {
  if (yscvxCrvPerCrvScaled <= 0n) return null;
  try {
    const [gasReply, crvPerEthList] = await Promise.all([
      rpcWithFallback<{ result?: string }>({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_gasPrice",
        params: [],
      }),
      batchRpcCalls([
        {
          to: CURVE_TRICRV_POOL,
          data: encodeFunctionData({
            abi: TRICRV_GET_DY_ABI,
            functionName: "get_dy",
            args: [1n, 2n, SCALE], // 1 WETH -> CRV
          }),
        },
      ]),
    ]);
    if (!gasReply.result || gasReply.result === "0x") return null;
    const gasPriceWei = BigInt(gasReply.result);
    const crvPerEth = crvPerEthList[0];
    if (gasPriceWei <= 0n || crvPerEth == null || crvPerEth <= 0n) return null;
    // yscvxCRV wei per 1 gas unit = gasPriceWei * (crvPerEth / 1e18) * (yscvxCrvPerCrvScaled / 1e18)
    const crvPerGas = (gasPriceWei * crvPerEth) / SCALE;
    return (crvPerGas * yscvxCrvPerCrvScaled) / SCALE;
  } catch {
    return null;
  }
}

/**
 * Quotes Curve cvxCRV/CRV NG pool get_dy(0, 1, dx) -> yscvxCRV shares (using convertToAssets)
 * for multiple candidate sizes in one RPC batch. Used to evaluate Maverick split sizes
 * without spending extra Enso quote credits.
 */
export async function quoteCurveCvxCrvToYscvxCrvBatch(
  amountsIn: readonly bigint[],
  yscvxCrvAssetsPerShare: bigint,
): Promise<bigint[]> {
  const validIndexes: number[] = [];
  const calls: Array<{ to: string; data: string }> = [];

  amountsIn.forEach((amount, idx) => {
    if (amount > 0n) {
      validIndexes.push(idx);
      calls.push({
        to: YSCVXCRV_LP.CURVE_CVXCRV_POOL,
        data: encodeFunctionData({
          abi: CURVE_GET_DY_ABI,
          functionName: "get_dy",
          args: [0n, 1n, amount],
        }),
      });
    }
  });

  const out = amountsIn.map(() => 0n);
  if (calls.length === 0) return out;

  try {
    const raw = await batchRpcCalls(calls);
    raw.forEach((cvxCrvOut, i) => {
      if (cvxCrvOut != null && cvxCrvOut > 0n) {
        out[validIndexes[i]] = (cvxCrvOut * SCALE) / yscvxCrvAssetsPerShare;
      }
    });
  } catch {
    // leave 0n
  }

  return out;
}

/**
 * Computes the Option B balanced input split so that after converting `forCrv`
 * into CRV and `forYscvxCrv` into yscvxCRV (at relative rate `yscvxCrvPerCrvScaled`
 * yscvxCRV per 1 CRV), the resulting CRV / yscvxCRV ratio matches `bal0 / bal1`.
 *
 * Derivation:
 *   R = bal0 / bal1  (CRV per yscvxCRV in the pool)
 *   forCrv / (forYscvxCrv * r) = R  =>  forYscvxCrv = amountIn / (1 + R * r)
 */
export function calcBalancedSplit(
  amountIn: bigint,
  poolBalances: [bigint, bigint],
  yscvxCrvPerCrvScaled: bigint,
): BalancedSplit {
  if (amountIn <= 0n) {
    throw new Error("Input amount must be positive");
  }
  const [bal0, bal1] = poolBalances;
  if (bal0 <= 0n || bal1 <= 0n || yscvxCrvPerCrvScaled <= 0n) {
    throw new Error("Pool balances and exchange rate must be positive");
  }

  const ratioScaled = (bal0 * SCALE) / bal1;
  const denominator = SCALE + (ratioScaled * yscvxCrvPerCrvScaled) / SCALE;
  const forYscvxCrv = (amountIn * SCALE) / denominator;
  const forCrv = amountIn - forYscvxCrv;

  // Collapse sub-0.5% dust legs so we don't pay extra swap gas for negligible value.
  if (forCrv * 200n < amountIn) {
    return { forCrv: 0n, forYscvxCrv: amountIn };
  }
  if (forYscvxCrv * 200n < amountIn) {
    return { forCrv: amountIn, forYscvxCrv: 0n };
  }
  return { forCrv, forYscvxCrv };
}

/**
 * Selects the best split of `sellCrv` between Maverick V2 direct (CRV -> yscvxCRV)
 * and Enso/Curve vault (CRV -> cvxCRV -> yscvxCRV), scoring net yscvxCRV after
 * marginal leg gas cost when `gasCostPerUnitYscvxCrv` is provided.
 *
 * - 0% Maverick (Enso + vault): ~260k leg gas
 * - 100% Maverick (1-hop swap): mavGas + 40k (saves gas vs Enso + vault)
 * - Partial split (2 legs): 260k + mavGas + 55k (must beat Enso + vault net of extra gas)
 * - If Maverick is unavailable / reverts / partially fills (`maverickOut === 0n`),
 *   all Maverick candidates are skipped and 100% Enso + vault is chosen cleanly.
 */
export function selectCrvToYscvxCrvSplit(
  sellCrv: bigint,
  candidates: ReadonlyArray<{
    maverickPct: number;
    maverickIn: bigint;
    maverickOut: bigint;
    maverickGasEstimate?: bigint;
    ensoIn: bigint;
    ensoOut: bigint;
  }>,
  gasCostPerUnitYscvxCrv: bigint | null = null,
): CrvToYscvxCrvVenueSplit {
  const baseline = candidates.find((c) => c.maverickPct === 0);
  if (!baseline || baseline.ensoOut <= 0n) {
    // Fallback to 100% Maverick if Enso/Curve baseline is unavailable.
    const fullMav = candidates.find((c) => c.maverickPct === 100);
    if (fullMav && fullMav.maverickOut > 0n) {
      return {
        maverickIn: sellCrv,
        maverickExpectedOut: fullMav.maverickOut,
        ensoIn: 0n,
        ensoExpectedOut: 0n,
        totalExpectedOut: fullMav.maverickOut,
      };
    }
    throw new Error("No CRV -> yscvxCRV route available");
  }

  const netScore = (
    grossOut: bigint,
    maverickIn: bigint,
    ensoIn: bigint,
    mavGasEst?: bigint,
  ): bigint => {
    if (gasCostPerUnitYscvxCrv === null || gasCostPerUnitYscvxCrv <= 0n) return grossOut;
    const mavGas =
      mavGasEst && mavGasEst > 0n ? mavGasEst : DEFAULT_MAVERICK_SWAP_GAS;
    let legGas: bigint;
    if (maverickIn === 0n) {
      legGas = ENSO_CVXCRV_VAULT_GAS;
    } else if (ensoIn === 0n) {
      legGas = mavGas + MAVERICK_ONLY_OVERHEAD_GAS;
    } else {
      legGas = ENSO_CVXCRV_VAULT_GAS + mavGas + MAVERICK_SPLIT_OVERHEAD_GAS;
    }
    return grossOut - legGas * gasCostPerUnitYscvxCrv;
  };

  let best: CrvToYscvxCrvVenueSplit = {
    maverickIn: 0n,
    maverickExpectedOut: 0n,
    ensoIn: sellCrv,
    ensoExpectedOut: baseline.ensoOut,
    totalExpectedOut: baseline.ensoOut,
  };
  let bestScore = netScore(baseline.ensoOut, 0n, sellCrv);

  for (const c of candidates) {
    if (c.maverickPct === 0) continue;
    if (c.maverickIn > 0n && c.maverickOut <= 0n) continue;
    if (c.ensoIn > 0n && c.ensoOut <= 0n) continue;

    const total = c.maverickOut + c.ensoOut;
    const isSplit = c.maverickIn > 0n && c.ensoIn > 0n;

    if (gasCostPerUnitYscvxCrv !== null && gasCostPerUnitYscvxCrv > 0n) {
      const score = netScore(total, c.maverickIn, c.ensoIn, c.maverickGasEstimate);
      if (score > bestScore) {
        bestScore = score;
        best = {
          maverickIn: c.maverickIn,
          maverickExpectedOut: c.maverickOut,
          ensoIn: c.ensoIn,
          ensoExpectedOut: c.ensoOut,
          totalExpectedOut: total,
        };
      }
    } else {
      // Fallback heuristic when gas pricing is unavailable.
      const minRequired = isSplit
        ? (baseline.ensoOut * (10_000n + MAVERICK_SPLIT_MIN_GAIN_BPS)) / 10_000n
        : baseline.ensoOut;
      if (total > minRequired && total > best.totalExpectedOut) {
        best = {
          maverickIn: c.maverickIn,
          maverickExpectedOut: c.maverickOut,
          ensoIn: c.ensoIn,
          ensoExpectedOut: c.ensoOut,
          totalExpectedOut: total,
        };
      }
    }
  }

  return best;
}

function toStableLiquidityParams(state: YscvxCrvPoolState) {
  return {
    variant: "ng" as const,
    balances: [...state.balances],
    rates: [...state.rates],
    A: state.A,
    ampPrecise: state.ampPrecise,
    fee: state.fee,
    offpegFeeMultiplier: state.offpegFeeMultiplier,
    adminFee: state.adminFee,
    totalSupply: state.totalSupply,
  };
}

/**
 * Pool's marginal bid for 1 yscvxCRV in CRV (1e18 scaled), from exact pool math.
 * `balances` overrides the state's balances (e.g. after a candidate deposit).
 */
export function poolYscvxCrvBidInCrv(
  state: YscvxCrvPoolState,
  balances: readonly bigint[] = state.balances,
): bigint {
  return stableswapExact.getDyVariant(
    { ...toStableLiquidityParams(state), balances: [...balances] },
    1,
    0,
    SCALE,
  );
}

/**
 * How many bps the single-sided yscvxCRV deposit of `amountIn` pushes the pool's
 * yscvxCRV bid further below `referenceBidCrv` (the market exit price of
 * yscvxCRV in CRV, 1e18 scaled). A pool already below the reference only counts
 * the increase; moves that bring the bid up to the reference count as 0.
 */
export function directDepositOvershootIncreaseBps(
  state: YscvxCrvPoolState,
  amountIn: bigint,
  referenceBidCrv: bigint,
): bigint {
  if (amountIn <= 0n || referenceBidCrv <= 0n) return 0n;
  const shortfallBps = (bid: bigint) =>
    bid >= referenceBidCrv ? 0n : ((referenceBidCrv - bid) * 10_000n) / referenceBidCrv;
  const before = shortfallBps(poolYscvxCrvBidInCrv(state));
  const after = stableswapExact.calcAddLiquidityExact(toStableLiquidityParams(state), [0n, amountIn]);
  const afterBps = shortfallBps(poolYscvxCrvBidInCrv(state, after.balances));
  return afterBps > before ? afterBps - before : 0n;
}

/**
 * How many bps `amounts` ([CRV, yscvxCRV]) added to the pool push the pool's yscvxCRV bid further from
 * `referenceBidCrv` (the market exit price of yscvxCRV in CRV, 1e18 scaled), in either direction. A
 * deposit that moves the bid toward the reference counts as 0. Used where a split collapsed to a
 * single-sided deposit and there is no balanced route to switch to.
 */
export function depositDeviationIncreaseBps(
  state: YscvxCrvPoolState,
  amounts: readonly [bigint, bigint],
  referenceBidCrv: bigint,
): bigint {
  if ((amounts[0] <= 0n && amounts[1] <= 0n) || referenceBidCrv <= 0n) return 0n;
  const deviationBps = (bid: bigint) => {
    const gap = bid >= referenceBidCrv ? bid - referenceBidCrv : referenceBidCrv - bid;
    return (gap * 10_000n) / referenceBidCrv;
  };
  const before = deviationBps(poolYscvxCrvBidInCrv(state));
  const after = stableswapExact.calcAddLiquidityExact(toStableLiquidityParams(state), [...amounts]);
  const afterBps = deviationBps(poolYscvxCrvBidInCrv(state, after.balances));
  return afterBps > before ? afterBps - before : 0n;
}

/**
 * How far (bps) a single-sided yscvxCRV deposit of `amountIn` lowers the pool's
 * own yscvxCRV bid, without any external reference price. Used to refuse a
 * single-sided deposit when no balanced route can be quoted.
 */
export function directDepositBidMoveBps(state: YscvxCrvPoolState, amountIn: bigint): bigint {
  if (amountIn <= 0n) return 0n;
  const before = poolYscvxCrvBidInCrv(state);
  if (before <= 0n) return 0n;
  const after = stableswapExact.calcAddLiquidityExact(toStableLiquidityParams(state), [0n, amountIn]);
  const afterBid = poolYscvxCrvBidInCrv(state, after.balances);
  return afterBid >= before ? 0n : ((before - afterBid) * 10_000n) / before;
}

export interface ZapInModeChoice {
  useBalanced: boolean;
  reason:
    | "no-balanced-option"
    | "price-guard"
    | "guard-too-costly"
    | "gas-unavailable"
    | "net-of-gas";
}

/**
 * Chooses between a single-sided yscvxCRV deposit and a balanced deposit.
 *
 * The balanced route mints more LP at large sizes but costs `balancedExtraGas`
 * more gas. With live gas pricing both are compared in LP net of that gas. The
 * single-sided route is refused when it would push the pool's yscvxCRV bid more
 * than `DIRECT_DEPOSIT_MAX_OVERSHOOT_BPS` further below the market exit price
 * (`directOvershootIncreaseBps`; null when no reference is available), because
 * the pool is then left open to a backrun and to sandwiching. Without live gas
 * pricing the previous fixed +10 bps LP rule applies.
 */
export function selectYscvxCrvZapInMode(params: {
  amountIn: bigint;
  directLp: bigint;
  balancedLp: bigint;
  balancedExtraGas: bigint;
  /** yscvxCRV wei per 1 gas unit, or null when gas pricing is unavailable. */
  gasCostPerUnitYscvxCrv: bigint | null;
  directOvershootIncreaseBps: bigint | null;
}): ZapInModeChoice {
  const { amountIn, directLp, balancedLp, balancedExtraGas, gasCostPerUnitYscvxCrv } = params;
  if (balancedLp <= 0n || amountIn <= 0n) {
    return { useBalanced: false, reason: "no-balanced-option" };
  }
  const gasKnown = gasCostPerUnitYscvxCrv !== null && gasCostPerUnitYscvxCrv > 0n;
  const extraGasLp = gasKnown
    ? (balancedExtraGas * gasCostPerUnitYscvxCrv * directLp) / amountIn
    : 0n;
  if (
    params.directOvershootIncreaseBps !== null &&
    params.directOvershootIncreaseBps > DIRECT_DEPOSIT_MAX_OVERSHOOT_BPS
  ) {
    // The guard must not cost the depositor more than a small sacrifice, counting the
    // balanced route's extra gas (in LP) when gas pricing is known.
    const floor = (directLp * (10_000n - GUARD_MAX_LP_SACRIFICE_BPS)) / 10_000n;
    return balancedLp - extraGasLp >= floor
      ? { useBalanced: true, reason: "price-guard" }
      : { useBalanced: false, reason: "guard-too-costly" };
  }
  if (!gasKnown) {
    return {
      useBalanced:
        balancedLp * 10_000n > directLp * (10_000n + BALANCED_FALLBACK_MIN_ADVANTAGE_BPS),
      reason: "gas-unavailable",
    };
  }
  return { useBalanced: balancedLp > directLp + extraGasLp, reason: "net-of-gas" };
}

/**
 * Chooses the venue for the yscvxCRV -> CRV exit leg: Maverick V2 direct, or
 * redeem + Curve cvxCRV/CRV exchange. With live gas pricing (`crvPerGasUnit` =
 * CRV wei per gas unit) the outputs are compared net of the legs' gas; without
 * it the gross outputs decide. A venue with no quote is never chosen.
 */
export function selectYscvxCrvExitVenue(params: {
  maverickOut: bigint;
  curveOut: bigint;
  crvPerGasUnit: bigint | null;
}): "maverick" | "curve" | null {
  const { maverickOut, curveOut, crvPerGasUnit } = params;
  if (maverickOut <= 0n && curveOut <= 0n) return null;
  if (maverickOut <= 0n) return "curve";
  if (curveOut <= 0n) return "maverick";
  if (crvPerGasUnit === null || crvPerGasUnit <= 0n) {
    return maverickOut > curveOut ? "maverick" : "curve";
  }
  const maverickNet = maverickOut - EXIT_MAVERICK_LEG_GAS * crvPerGasUnit;
  const curveNet = curveOut - EXIT_REDEEM_CURVE_LEG_GAS * crvPerGasUnit;
  return maverickNet > curveNet ? "maverick" : "curve";
}

/** Exact LP minted by Curve yscvxCRV/CRV add_liquidity([crvAmount, ysAmount]). */
export function calcExpectedLpMint(
  state: YscvxCrvPoolState,
  crvAmount: bigint,
  ysAmount: bigint,
): bigint {
  if (crvAmount <= 0n && ysAmount <= 0n) return 0n;
  return stableswapExact.calcAddLiquidityExact(
    toStableLiquidityParams(state),
    [crvAmount, ysAmount],
  ).lpAmount;
}

/** Exact coin output of Curve yscvxCRV/CRV remove_liquidity_one_coin(lpAmount, coinIndex). */
export function calcExpectedWithdrawOneCoin(
  state: YscvxCrvPoolState,
  lpAmount: bigint,
  coinIndex: 0 | 1,
): bigint {
  if (lpAmount <= 0n) return 0n;
  const [dy] = stableswapExact.calcWithdrawOneCoinExact(
    toStableLiquidityParams(state),
    lpAmount,
    coinIndex,
  );
  return dy;
}

/** Index of the heavier coin in rate-adjusted pool units (1 = yscvxCRV today at ~96.2%). */
export function heavierCoinIndex(state: YscvxCrvPoolState): 0 | 1 {
  const xp0 = (state.balances[0] * state.rates[0]) / SCALE;
  const xp1 = (state.balances[1] * state.rates[1]) / SCALE;
  return xp0 > xp1 ? 0 : 1;
}

/**
 * Computes exact mark-to-market USD price of 1 Curve LP token (or 1 target wrapper share)
 * from live pool balances, yscvxCRV.convertToAssets(1e18), and CRV / cvxCRV USD prices.
 */
export function computeYscvxCrvLpUsdPrice(params: {
  state: YscvxCrvPoolState;
  crvUsd: number;
  cvxCrvUsd: number;
  targetPps?: bigint;
}): number {
  const { state, crvUsd, cvxCrvUsd, targetPps = SCALE } = params;
  const crvBal = Number(state.balances[0]) / 1e18;
  const ysBal = Number(state.balances[1]) / 1e18;
  const supply = Number(state.totalSupply) / 1e18;
  if (!(supply > 0)) return 0;

  const yscvxCrvUsd = (Number(state.yscvxCrvAssetsPerShare) / 1e18) * cvxCrvUsd;
  const lpUsd = (crvBal * crvUsd + ysBal * yscvxCrvUsd) / supply;
  return lpUsd * (Number(targetPps) / 1e18);
}
