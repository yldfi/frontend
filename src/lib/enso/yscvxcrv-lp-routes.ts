import type {
  CustomBundleResponse,
  EnsoBundleAction,
  RouteStep,
} from "@/types/enso";
import { WETH_ADDRESS } from "@/config/addresses";
import {
  getYscvxCrvLpTarget,
  TOKENS,
  YSCVXCRV_LP,
  type YscvxCrvLpTargetConfig,
} from "@/config/vaults";
import { calculateMinDy, validateSlippage } from "@/lib/curve";
import { fetchEnsoIntent } from "@/lib/enso-intents";
import {
  estimateRouteOutput,
  fetchBundle,
} from "./api";
import {
  appendDynamicRouteFloor,
  appendETHUnwrapIfNeeded,
  buildRouteMetadataFromSteps,
  createRouteStep,
  getBufferedSlippageBps,
  quoteDynamicFinalLeg,
  rawApproveCallAction,
  rawCallConsumingInput,
  type BundleAmountRef,
  type RouteTraceLeg,
} from "./bundle-helpers";
import { ENSO_SHORTCUTS, ETH_ADDRESS, isNativeETH } from "./constants";
import { getTokenSymbol } from "./tokens";
import {
  BALANCED_CVXCRV_EXTRA_GAS,
  BALANCED_MAVERICK_EXTRA_GAS,
  BALANCED_REDEEM_CURVE_EXTRA_GAS,
  calcBalancedSplit,
  calcExpectedLpMint,
  calcExpectedWithdrawOneCoin,
  DIRECT_DEPOSIT_MAX_OVERSHOOT_BPS,
  DIRECT_DEPOSIT_MAX_UNPRICED_MOVE_BPS,
  depositDeviationIncreaseBps,
  directDepositBidMoveBps,
  directDepositOvershootIncreaseBps,
  heavierCoinIndex,
  lpToTargetShares,
  MAVERICK_SPLIT_CANDIDATES,
  quoteCurveCvxCrvToCrv,
  quoteCurveCvxCrvToYscvxCrvBatch,
  quoteMaverickCrvToYscvxCrvBatch,
  readGasCostPerUnitYscvxCrv,
  readTargetLpPricePerShare,
  readYscvxCrvPoolState,
  SCALE,
  selectCrvToYscvxCrvSplit,
  selectYscvxCrvExitVenue,
  selectYscvxCrvZapInMode,
  targetSharesToLp,
  type YscvxCrvPoolState,
} from "./yscvxcrv-lp-pool";

const BALANCE_OF_ABI = "function balanceOf(address account) view returns (uint256)";
const BALANCES_ABI = "function balances(uint256 i) view returns (uint256)";
const ADD_LIQUIDITY_ABI =
  "function add_liquidity(uint256[] _amounts, uint256 _min_mint_amount, address _receiver) returns (uint256)";
const REMOVE_LIQUIDITY_ONE_COIN_ABI =
  "function remove_liquidity_one_coin(uint256 _burn_amount, int128 i, uint256 _min_received, address _receiver) returns (uint256)";
const MAVERICK_EXACT_INPUT_ABI =
  "function exactInputSingle(address recipient, address pool, bool tokenAIn, uint256 amountIn, uint256 amountOutMinimum) returns (uint256 amountOut)";
const CURVE_GAUGE_DEPOSIT_ABI = "function deposit(uint256 _value, address _addr)";
const CURVE_GAUGE_WITHDRAW_ABI = "function withdraw(uint256 _value)";
const ERC4626_DEPOSIT_ABI =
  "function deposit(uint256 assets, address receiver) returns (uint256)";
const ERC4626_REDEEM_ABI =
  "function redeem(uint256 shares, address receiver, address owner) returns (uint256)";
const CURVE_EXCHANGE_ABI =
  "function exchange(int128 i, int128 j, uint256 _dx, uint256 _min_dy, address _receiver) returns (uint256)";
const CONVEX_BOOSTER_DEPOSIT_ABI =
  "function deposit(uint256 _pid, uint256 _amount, bool _stake) returns (bool)";
const CONVEX_BOOSTER_WITHDRAW_ABI =
  "function withdraw(uint256 _pid, uint256 _amount) returns (bool)";
const YEARN_V2_DEPOSIT_ABI =
  "function deposit(uint256 _amount, address recipient) returns (uint256)";
const YEARN_V2_WITHDRAW_ABI =
  "function withdraw(uint256 maxShares, address recipient) returns (uint256)";

function ref(index: number): { useOutputOfCallAt: number } {
  return { useOutputOfCallAt: index };
}

function pushAction(actions: EnsoBundleAction[], action: EnsoBundleAction): number {
  actions.push(action);
  return actions.length - 1;
}

function readExecutorBalance(actions: EnsoBundleAction[], token: string): number {
  return pushAction(actions, {
    protocol: "enso",
    action: "call",
    args: {
      address: token,
      method: "balanceOf",
      abi: BALANCE_OF_ABI,
      args: [ENSO_SHORTCUTS],
    },
  });
}

function readPoolBalance(actions: EnsoBundleAction[], coinIndex: 0 | 1): number {
  return pushAction(actions, {
    protocol: "enso",
    action: "call",
    args: {
      address: YSCVXCRV_LP.POOL,
      method: "balances",
      abi: BALANCES_ABI,
      args: [String(coinIndex)],
    },
  });
}

function mathAction(
  actions: EnsoBundleAction[],
  op: "mul" | "div" | "min",
  aIdx: number,
  bIdx: number,
): number {
  return pushAction(actions, {
    protocol: "math",
    action: op,
    args: { amountA: ref(aIdx), amountB: ref(bIdx) },
  });
}

/**
 * CRV reverts when changing a non-zero allowance to another non-zero value, and
 * ENSO_SHORTCUTS is a shared singleton. Bracket every CRV approval with 0 resets.
 */
function pushCrvApproveReset(actions: EnsoBundleAction[], spender: string): void {
  pushAction(actions, rawApproveCallAction(YSCVXCRV_LP.CRV, spender, "0"));
}

/**
 * Wraps Curve yscvxCRV/CRV LP held on ENSO_SHORTCUTS into the target gauge/vault
 * and delivers the target token to `receiver`. No-op for raw LP (caller sends
 * directly to `receiver`).
 */
export function appendWrapLpToTarget(
  actions: EnsoBundleAction[],
  target: YscvxCrvLpTargetConfig,
  lpRef: BundleAmountRef,
  receiver: string,
): void {
  if (target.kind === "lp") return;

  switch (target.kind) {
    case "curve-gauge": {
      pushAction(actions, rawApproveCallAction(YSCVXCRV_LP.POOL, target.address, lpRef));
      pushAction(actions, {
        protocol: "enso",
        action: "call",
        args: {
          address: target.address,
          method: "deposit",
          abi: CURVE_GAUGE_DEPOSIT_ABI,
          args: [lpRef, receiver],
        },
      });
      return;
    }
    case "erc4626": {
      pushAction(actions, rawApproveCallAction(YSCVXCRV_LP.POOL, target.address, lpRef));
      pushAction(actions, {
        protocol: "enso",
        action: "call",
        args: {
          address: target.address,
          method: "deposit",
          abi: ERC4626_DEPOSIT_ABI,
          args: [lpRef, receiver],
        },
      });
      return;
    }
    case "convex": {
      pushAction(
        actions,
        rawApproveCallAction(YSCVXCRV_LP.POOL, YSCVXCRV_LP.CONVEX_BOOSTER, lpRef),
      );
      pushAction(actions, {
        protocol: "enso",
        action: "call",
        args: {
          address: YSCVXCRV_LP.CONVEX_BOOSTER,
          method: "deposit",
          abi: CONVEX_BOOSTER_DEPOSIT_ABI,
          args: [String(YSCVXCRV_LP.CONVEX_PID), lpRef, false],
        },
      });
      // Booster.deposit(..., false) mints cvxyscvxCRVLP 1:1 to ENSO_SHORTCUTS.
      // Read live balance via dynamic ref so Enso never treats the transfer as a wallet pull.
      const cvxHeld = readExecutorBalance(actions, target.address);
      pushAction(actions, {
        protocol: "erc20",
        action: "transfer",
        args: {
          token: target.address,
          amount: ref(cvxHeld),
          receiver,
        },
      });
      return;
    }
    case "yearn-v2": {
      pushAction(actions, rawApproveCallAction(YSCVXCRV_LP.POOL, target.address, lpRef));
      pushAction(actions, {
        protocol: "enso",
        action: "call",
        args: {
          address: target.address,
          method: "deposit",
          abi: YEARN_V2_DEPOSIT_ABI,
          args: [lpRef, receiver],
        },
      });
      return;
    }
  }
}

/**
 * Unwraps a source gauge/vault token into Curve yscvxCRV/CRV LP held on
 * ENSO_SHORTCUTS. Returns the BundleAmountRef of the resulting LP balance.
 */
export function appendUnwrapTargetToLp(
  actions: EnsoBundleAction[],
  source: YscvxCrvLpTargetConfig,
  amountIn: string,
): BundleAmountRef {
  switch (source.kind) {
    case "lp":
      return amountIn;
    case "curve-gauge": {
      pushAction(
        actions,
        rawCallConsumingInput(amountIn, source.address, {
          address: source.address,
          method: "withdraw",
          abi: CURVE_GAUGE_WITHDRAW_ABI,
          args: [amountIn],
        }),
      );
      return amountIn;
    }
    case "erc4626": {
      const idx = pushAction(actions, {
        protocol: "erc4626",
        action: "redeem",
        args: {
          tokenIn: source.address,
          tokenOut: YSCVXCRV_LP.POOL,
          amountIn,
          primaryAddress: source.address,
        },
      });
      return ref(idx);
    }
    case "convex": {
      pushAction(
        actions,
        rawCallConsumingInput(amountIn, source.address, {
          address: YSCVXCRV_LP.CONVEX_BOOSTER,
          method: "withdraw",
          abi: CONVEX_BOOSTER_WITHDRAW_ABI,
          args: [String(YSCVXCRV_LP.CONVEX_PID), amountIn],
        }),
      );
      return amountIn;
    }
    case "yearn-v2": {
      const idx = pushAction(
        actions,
        rawCallConsumingInput(amountIn, source.address, {
          address: source.address,
          method: "withdraw",
          abi: YEARN_V2_WITHDRAW_ABI,
          args: [amountIn, ENSO_SHORTCUTS],
        }),
      );
      return ref(idx);
    }
  }
}

/**
 * Mirrors the on-chain scarce-side ratio cap in `appendBalancedAddLiquidity`
 * so expected LP / minMint estimates match what `add_liquidity` actually receives.
 */
function capBalancedDepositAmounts(
  poolState: YscvxCrvPoolState,
  crvAmount: bigint,
  ysAmount: bigint,
): [bigint, bigint] {
  const [bal0, bal1] = poolState.balances;
  if (bal0 <= 0n || bal1 <= 0n) return [crvAmount, ysAmount];
  if (heavierCoinIndex(poolState) === 1) {
    const crvCap = (ysAmount * bal0) / bal1;
    return [crvAmount < crvCap ? crvAmount : crvCap, ysAmount];
  }
  const ysCap = (crvAmount * bal1) / bal0;
  return [crvAmount, ysAmount < ysCap ? ysAmount : ysCap];
}

/**
 * Per-coin breakdown for a balanced add_liquidity step so the route display can
 * show what actually goes into the pool and in what proportion. Shares are taken
 * from rate-normalised amounts, so they stay correct if the pool's rates diverge.
 */
function balancedDepositLegs(
  poolState: YscvxCrvPoolState,
  crvAmount: bigint,
  ysAmount: bigint,
): RouteTraceLeg[] | undefined {
  if (crvAmount <= 0n || ysAmount <= 0n) return undefined;
  const crvRate = poolState.rates[0] > 0n ? poolState.rates[0] : SCALE;
  const ysRate = poolState.rates[1] > 0n ? poolState.rates[1] : SCALE;
  const normalizedCrv = (crvAmount * crvRate) / SCALE;
  const normalizedYs = (ysAmount * ysRate) / SCALE;
  const total = normalizedCrv + normalizedYs;
  if (total <= 0n) return undefined;
  const crvShareBps = Number((normalizedCrv * 10_000n) / total);
  return [
    { tokenAddress: YSCVXCRV_LP.CRV, amount: crvAmount, shareBps: crvShareBps },
    { tokenAddress: YSCVXCRV_LP.YSCVXCRV, amount: ysAmount, shareBps: 10_000 - crvShareBps },
  ];
}

/**
 * Adds the scarce-side dust the on-chain cap leaves in the executor as a route
 * step, so the display shows it being returned instead of losing it silently.
 */
function pushLeftoverStep(
  steps: RouteStep[],
  poolState: YscvxCrvPoolState,
  crvAmount: bigint,
  ysAmount: bigint,
): void {
  const [depCrv, depYs] = capBalancedDepositAmounts(poolState, crvAmount, ysAmount);
  const dustCrv = crvAmount - depCrv;
  const dustYs = ysAmount - depYs;
  if (dustCrv > 0n) {
    steps.push(createRouteStep({
      tokenAddress: YSCVXCRV_LP.CRV,
      amount: dustCrv,
      action: "Leftover",
      description: "returned to wallet",
      protocol: "yld",
    }));
  } else if (dustYs > 0n) {
    steps.push(createRouteStep({
      tokenAddress: YSCVXCRV_LP.YSCVXCRV,
      amount: dustYs,
      action: "Leftover",
      description: "returned to wallet",
      protocol: "yld",
    }));
  }
}

/**
 * A quote read failing must not silently turn a large deposit into the worse
 * single-sided route. When the balanced route could not be priced, refuse a
 * single-sided yscvxCRV deposit that alone would move the pool's own yscvxCRV bid
 * by more than DIRECT_DEPOSIT_MAX_UNPRICED_MOVE_BPS.
 */
function assertDirectDepositAcceptableWithoutBalancedQuote(
  poolState: YscvxCrvPoolState,
  yscvxCrvAmount: bigint,
): void {
  const moveBps = directDepositBidMoveBps(poolState, yscvxCrvAmount);
  if (moveBps > DIRECT_DEPOSIT_MAX_UNPRICED_MOVE_BPS) {
    throw new Error(
      "Could not quote a balanced yscvxCRV/CRV zap-in; a single-sided deposit of this size would move the pool price by " +
        `${Number(moveBps) / 100}%. Try again shortly or use a smaller amount.`,
    );
  }
}

/**
 * When the balanced split collapses to a single-sided deposit (the other leg is under 0.5% of the value) there
 * is no balanced route to switch to, so refuse a deposit that would still push the pool's yscvxCRV bid more
 * than DIRECT_DEPOSIT_MAX_OVERSHOOT_BPS further from the market exit price.
 */
function assertCollapsedDepositKeepsPoolNearMarket(
  poolState: YscvxCrvPoolState,
  amounts: readonly [bigint, bigint],
  referenceBidCrv: bigint,
): void {
  const increase = depositDeviationIncreaseBps(poolState, amounts, referenceBidCrv);
  if (increase > DIRECT_DEPOSIT_MAX_OVERSHOOT_BPS) {
    throw new Error(
      "A single-sided yscvxCRV/CRV zap-in of this size would push the pool price " +
        `${Number(increase) / 100}% further from market. Try a smaller amount.`,
    );
  }
}

/**
 * Appends on-chain scarce-side ratio cap + Curve add_liquidity + dust sweep.
 *
 * When the pool is yscvxCRV-heavy (current ~96.2% yscvxCRV / ~3.8% CRV), CRV is
 * capped to `min(crvHeld, ysHeld * bal0 / bal1)` so CRV can never over-deposit
 * into the scarce reserve and leak value to backrun arbs; all yscvxCRV is
 * deposited (negligible impact on the heavy side) and any dust CRV is swept back.
 * Symmetrically, if the pool is ever CRV-heavy, yscvxCRV is capped instead.
 */
function appendBalancedAddLiquidity(params: {
  actions: EnsoBundleAction[];
  poolState: YscvxCrvPoolState;
  minMint: string;
  lpRecipient: string;
  dustReceiver: string;
  /** If add_liquidity pulls raw input directly from wallet (CRV/yscvxCRV keep leg). */
  directInputPull?: { token: string; amount: string };
}): number {
  const { actions, poolState, minMint, lpRecipient, dustReceiver, directInputPull } = params;
  const crvHeld = readExecutorBalance(actions, YSCVXCRV_LP.CRV);
  const ysHeld = readExecutorBalance(actions, YSCVXCRV_LP.YSCVXCRV);
  const bal0 = readPoolBalance(actions, 0);
  const bal1 = readPoolBalance(actions, 1);

  const heavy = heavierCoinIndex(poolState);
  let crvDepositIdx: number;
  let ysDepositIdx: number;
  let sweepToken: string;

  if (heavy === 1) {
    // Pool is yscvxCRV-heavy: cap scarce CRV to ysHeld * bal0 / bal1.
    const mul = mathAction(actions, "mul", ysHeld, bal0);
    const crvCap = mathAction(actions, "div", mul, bal1);
    crvDepositIdx = mathAction(actions, "min", crvCap, crvHeld);
    ysDepositIdx = ysHeld;
    sweepToken = YSCVXCRV_LP.CRV;
  } else {
    // Pool is CRV-heavy: cap scarce yscvxCRV to crvHeld * bal1 / bal0.
    const mul = mathAction(actions, "mul", crvHeld, bal1);
    const ysCap = mathAction(actions, "div", mul, bal0);
    crvDepositIdx = crvHeld;
    ysDepositIdx = mathAction(actions, "min", ysCap, ysHeld);
    sweepToken = YSCVXCRV_LP.YSCVXCRV;
  }

  pushCrvApproveReset(actions, YSCVXCRV_LP.POOL);
  pushAction(actions, rawApproveCallAction(YSCVXCRV_LP.CRV, YSCVXCRV_LP.POOL, ref(crvDepositIdx)));
  pushAction(
    actions,
    rawApproveCallAction(YSCVXCRV_LP.YSCVXCRV, YSCVXCRV_LP.POOL, ref(ysDepositIdx)),
  );

  const addCall = {
    address: YSCVXCRV_LP.POOL,
    method: "add_liquidity",
    abi: ADD_LIQUIDITY_ABI,
    args: [[ref(crvDepositIdx), ref(ysDepositIdx)], minMint, lpRecipient],
  };
  const addIdx = pushAction(
    actions,
    directInputPull
      ? rawCallConsumingInput(directInputPull.amount, directInputPull.token, addCall)
      : { protocol: "enso", action: "call", args: addCall },
  );

  pushCrvApproveReset(actions, YSCVXCRV_LP.POOL);

  // Sweep any leftover scarce-side dust back to the owner.
  const dustLeft = readExecutorBalance(actions, sweepToken);
  pushAction(actions, {
    protocol: "erc20",
    action: "transfer",
    args: {
      token: sweepToken,
      amount: ref(dustLeft),
      receiver: dustReceiver,
    },
  });

  return addIdx;
}

/**
 * Option B balanced Zap In from any token into Curve yscvxCRV/CRV LP or any of
 * its 4 gauge/vault wrappers (Curve gauge, Stake DAO, Convex, Yearn V2).
 *
 * - Never calls Enso /route directly into the Curve LP token.
 * - Splits input proportionally to the live pool reserve ratio (currently ~8.6%
 *   CRV / ~91.4% yscvxCRV) using market cvxCRV + ERC-4626 yscvxCRV.deposit()
 *   (and Maverick V2 kind-15 when it improves CRV -> yscvxCRV execution).
 * - Applies an on-chain scarce-side ratio cap before add_liquidity so the pool
 *   cannot be pushed off-market and backrun.
 */
export async function fetchYscvxCrvLpZapInRoute(params: {
  fromAddress: string;
  inputToken: string;
  outputToken: string;
  amountIn: string;
  slippage?: string;
}): Promise<CustomBundleResponse> {
  if (typeof window !== "undefined") {
    return fetchEnsoIntent<CustomBundleResponse>({
      intent: "yscvxCrvLpZapIn",
      fromAddress: params.fromAddress,
      inputToken: params.inputToken,
      outputToken: params.outputToken,
      amountIn: params.amountIn,
      slippage: params.slippage ?? "100",
      receiver: params.fromAddress,
    });
  }

  const target = getYscvxCrvLpTarget(params.outputToken);
  if (!target) {
    throw new Error(`Unsupported yscvxCRV/CRV LP target: ${params.outputToken}`);
  }

  const slippageBps = validateSlippage(params.slippage);
  const slippage = String(slippageBps);
  const totalSlippageBps = getBufferedSlippageBps(slippageBps);
  const amountInBig = BigInt(params.amountIn);
  if (amountInBig <= 0n) {
    throw new Error("Input amount must be positive");
  }

  const [poolState, targetPps] = await Promise.all([
    readYscvxCrvPoolState(),
    readTargetLpPricePerShare(target),
  ]);

  const inputLower = params.inputToken.toLowerCase();
  const isCrvInput = inputLower === YSCVXCRV_LP.CRV.toLowerCase();
  const isCvxCrvInput = inputLower === TOKENS.CVXCRV.toLowerCase();
  const isYscvxCrvInput = inputLower === YSCVXCRV_LP.YSCVXCRV.toLowerCase();
  const inputSymbol = getTokenSymbol(params.inputToken);
  const lpRecipient = target.kind === "lp" ? params.fromAddress : ENSO_SHORTCUTS;

  const actions: EnsoBundleAction[] = [];
  const steps: RouteStep[] = [];
  let expectedLp = 0n;

  if (isYscvxCrvInput) {
    // Compare direct single-sided yscvxCRV deposit vs balanced split (converting
    // ~bal0/bal1 value into CRV via Maverick V2 or Redeem + Curve cvxCRV/CRV NG).
    // Even when yscvxCRV is the heavy coin (~91.4%), large deposits relative to
    // pool TVL still suffer heavy Curve AMM imbalance fees unless balanced.
    const directLp = calcExpectedLpMint(poolState, 0n, amountInBig);
    const [bal0, bal1] = poolState.balances;
    // Probe at roughly the CRV leg size (not 100% of amountIn) so Curve slippage
    // on an oversized probe does not bias the initial split toward excess CRV.
    const roughCrvShare = bal0 + bal1 > 0n ? (amountInBig * bal0) / (bal0 + bal1) : amountInBig;
    const probeYs = roughCrvShare > 0n ? roughCrvShare : amountInBig;
    const probeCvx = (probeYs * poolState.yscvxCrvAssetsPerShare) / SCALE;
    const probeCrvOut = await quoteCurveCvxCrvToCrv(probeCvx);

    let useBalanced = false;
    let balForCrv = 0n;
    let balForYscvxCrv = amountInBig;
    let balCrvOut = 0n;
    let balRedeemCvxEst = 0n;
    let balUseMaverick = false;
    let balExtraGas = BALANCED_REDEEM_CURVE_EXTRA_GAS;
    let balancedLp = 0n;
    // yscvxCRV wei per gas unit; null keeps the gas-blind fallbacks.
    let gasCostPerUnitYscvxCrv: bigint | null = null;
    // How much a single-sided deposit would push the pool bid below the market exit price.
    let directOvershootBps: bigint | null = null;
    // A balanced route was wanted (the pool is skewed) but its legs could not be quoted.
    let balancedUnquotable = probeCrvOut <= 0n;

    // Venue choice for the yscvxCRV -> CRV leg: Maverick direct vs redeem + Curve cvxCRV/CRV.
    // With live gas pricing the venues are compared by LP minted net of their gas;
    // otherwise by gross CRV out.
    const quoteYscvxCrvToCrvLeg = async (forCrv: bigint, forYs: bigint) => {
      const redeemCvxEst = (forCrv * poolState.yscvxCrvAssetsPerShare) / SCALE;
      const [[mavQuote], curveCrvOut] = await Promise.all([
        quoteMaverickCrvToYscvxCrvBatch([forCrv], true),
        quoteCurveCvxCrvToCrv(redeemCvxEst),
      ]);
      const options = [
        { useMaverick: false, crvOut: curveCrvOut, extraGas: BALANCED_REDEEM_CURVE_EXTRA_GAS },
        { useMaverick: true, crvOut: mavQuote.out, extraGas: BALANCED_MAVERICK_EXTRA_GAS },
      ].filter((o) => o.crvOut > 0n);
      let best = { useMaverick: false, crvOut: 0n, extraGas: BALANCED_REDEEM_CURVE_EXTRA_GAS };
      let bestScore: bigint | null = null;
      for (const o of options) {
        let score = o.crvOut;
        if (gasCostPerUnitYscvxCrv !== null && gasCostPerUnitYscvxCrv > 0n) {
          const [effCrv, effYs] = capBalancedDepositAmounts(poolState, o.crvOut, forYs);
          score =
            calcExpectedLpMint(poolState, effCrv, effYs) -
            (o.extraGas * gasCostPerUnitYscvxCrv * directLp) / amountInBig;
        }
        if (bestScore === null || score > bestScore) {
          bestScore = score;
          best = o;
        }
      }
      return { redeemCvxEst, ...best };
    };

    if (probeCrvOut > 0n) {
      const ysPerCrvScaled = (probeYs * SCALE) / probeCrvOut;
      gasCostPerUnitYscvxCrv = await readGasCostPerUnitYscvxCrv(ysPerCrvScaled);
      directOvershootBps = directDepositOvershootIncreaseBps(
        poolState,
        amountInBig,
        (probeCrvOut * SCALE) / probeYs,
      );
      const split = calcBalancedSplit(amountInBig, poolState.balances, ysPerCrvScaled);
      if (split.forCrv > 0n) {
        balForCrv = split.forCrv;
        balForYscvxCrv = split.forYscvxCrv;
        const firstLeg = await quoteYscvxCrvToCrvLeg(balForCrv, balForYscvxCrv);
        balRedeemCvxEst = firstLeg.redeemCvxEst;
        balUseMaverick = firstLeg.useMaverick;
        balCrvOut = firstLeg.crvOut;
        balExtraGas = firstLeg.extraGas;

        // Refine once using the actual leg's marginal rate if CRV output differs
        // from the pool's exact bal0/bal1 target by >5 bps (eliminates excess CRV sweep).
        if (balCrvOut > 0n && bal1 > 0n) {
          const targetCrv = (balForYscvxCrv * bal0) / bal1;
          const diff = balCrvOut > targetCrv ? balCrvOut - targetCrv : targetCrv - balCrvOut;
          if (targetCrv > 0n && diff * 2_000n > targetCrv) {
            const refinedRate = (balForCrv * SCALE) / balCrvOut;
            const refined = calcBalancedSplit(amountInBig, poolState.balances, refinedRate);
            if (refined.forCrv > 0n && refined.forCrv !== balForCrv) {
              const refinedLeg = await quoteYscvxCrvToCrvLeg(refined.forCrv, refined.forYscvxCrv);
              if (refinedLeg.crvOut > 0n) {
                balForCrv = refined.forCrv;
                balForYscvxCrv = refined.forYscvxCrv;
                balRedeemCvxEst = refinedLeg.redeemCvxEst;
                balUseMaverick = refinedLeg.useMaverick;
                balCrvOut = refinedLeg.crvOut;
                balExtraGas = refinedLeg.extraGas;
              }
            }
          }
        }

        if (balCrvOut <= 0n) balancedUnquotable = true;
        if (balCrvOut > 0n) {
          const [effCrv, effYs] = capBalancedDepositAmounts(poolState, balCrvOut, balForYscvxCrv);
          balancedLp = calcExpectedLpMint(poolState, effCrv, effYs);
          useBalanced = selectYscvxCrvZapInMode({
            amountIn: amountInBig,
            directLp,
            balancedLp,
            balancedExtraGas: balExtraGas,
            gasCostPerUnitYscvxCrv,
            directOvershootIncreaseBps: directOvershootBps,
          }).useBalanced;
        }
      }
    }

    if (!useBalanced) {
      if (balancedUnquotable) assertDirectDepositAcceptableWithoutBalancedQuote(poolState, amountInBig);
      if (!balancedUnquotable && balancedLp === 0n && probeCrvOut > 0n) {
        // The split collapsed to single-sided: there is no balanced route to switch to.
        assertCollapsedDepositKeepsPoolNearMarket(
          poolState,
          [0n, amountInBig],
          (probeCrvOut * SCALE) / probeYs,
        );
      }
      expectedLp = directLp;
      const minMint = calculateMinDy(expectedLp, totalSlippageBps);
      pushAction(actions, rawApproveCallAction(YSCVXCRV_LP.YSCVXCRV, YSCVXCRV_LP.POOL, params.amountIn));
      const addIdx = pushAction(
        actions,
        rawCallConsumingInput(params.amountIn, YSCVXCRV_LP.YSCVXCRV, {
          address: YSCVXCRV_LP.POOL,
          method: "add_liquidity",
          abi: ADD_LIQUIDITY_ABI,
          args: [["0", params.amountIn], minMint, lpRecipient],
        }),
      );
      steps.push(
        createRouteStep({
          tokenAddress: YSCVXCRV_LP.YSCVXCRV,
          outputTokenSymbol: "yscvxCRV/CRV",
          amount: amountInBig,
          action: "Add Liquidity",
          description: "to yscvxCRV/CRV pool",
          protocol: "Curve",
        }),
      );
      appendWrapLpToTarget(actions, target, ref(addIdx), params.fromAddress);
    } else {
      expectedLp = balancedLp;
      const minMint = calculateMinDy(expectedLp, totalSlippageBps);
      const minCrvOut = calculateMinDy(balCrvOut, totalSlippageBps);

      if (balUseMaverick) {
        pushAction(
          actions,
          rawApproveCallAction(YSCVXCRV_LP.YSCVXCRV, YSCVXCRV_LP.MAVERICK_ROUTER, balForCrv.toString()),
        );
        pushAction(
          actions,
          rawCallConsumingInput(balForCrv.toString(), YSCVXCRV_LP.YSCVXCRV, {
            address: YSCVXCRV_LP.MAVERICK_ROUTER,
            method: "exactInputSingle",
            abi: MAVERICK_EXACT_INPUT_ABI,
            args: [
              ENSO_SHORTCUTS,
              YSCVXCRV_LP.MAVERICK_POOL,
              true,
              balForCrv.toString(),
              minCrvOut,
            ],
          }),
        );
        steps.push(
          createRouteStep({
            tokenAddress: YSCVXCRV_LP.YSCVXCRV,
            outputTokenSymbol: "CRV",
            amount: balForCrv,
            action: "Swap",
            description: "for CRV",
            protocol: "Maverick",
          }),
        );
      } else {
        const redeemIdx = pushAction(actions, {
          protocol: "erc4626",
          action: "redeem",
          args: {
            tokenIn: YSCVXCRV_LP.YSCVXCRV,
            tokenOut: TOKENS.CVXCRV,
            amountIn: balForCrv.toString(),
            primaryAddress: YSCVXCRV_LP.YSCVXCRV,
          },
        });
        pushAction(
          actions,
          rawApproveCallAction(TOKENS.CVXCRV, YSCVXCRV_LP.CURVE_CVXCRV_POOL, ref(redeemIdx)),
        );
        pushAction(actions, {
          protocol: "enso",
          action: "call",
          args: {
            address: YSCVXCRV_LP.CURVE_CVXCRV_POOL,
            method: "exchange",
            abi: CURVE_EXCHANGE_ABI,
            args: ["1", "0", ref(redeemIdx), minCrvOut, ENSO_SHORTCUTS],
          },
        });
        steps.push(
          createRouteStep({
            tokenAddress: YSCVXCRV_LP.YSCVXCRV,
            outputTokenSymbol: "cvxCRV",
            amount: balForCrv,
            action: "Redeem",
            description: "for cvxCRV",
            protocol: "yld",
          }),
          createRouteStep({
            tokenAddress: TOKENS.CVXCRV,
            outputTokenSymbol: "CRV",
            amount: balRedeemCvxEst,
            action: "Swap",
            description: "for CRV",
            protocol: "Curve",
          }),
        );
      }

      const addIdx = appendBalancedAddLiquidity({
        actions,
        poolState,
        minMint,
        lpRecipient,
        dustReceiver: params.fromAddress,
        directInputPull:
          balForYscvxCrv > 0n ? { token: YSCVXCRV_LP.YSCVXCRV, amount: balForYscvxCrv.toString() } : undefined,
      });
      steps.push(
        createRouteStep({
          tokenAddress: YSCVXCRV_LP.POOL,
          amount: expectedLp,
          action: "Add Liquidity",
          description: "balanced CRV + yscvxCRV",
          protocol: "Curve",
          legs: balancedDepositLegs(
            poolState,
            ...capBalancedDepositAmounts(poolState, balCrvOut, balForYscvxCrv),
          ),
        }),
      );
      pushLeftoverStep(steps, poolState, balCrvOut, balForYscvxCrv);
      appendWrapLpToTarget(actions, target, ref(addIdx), params.fromAddress);
    }
  } else if (isCvxCrvInput) {
    const fullYs = (amountInBig * SCALE) / poolState.yscvxCrvAssetsPerShare;
    const directLp = calcExpectedLpMint(poolState, 0n, fullYs);
    const [bal0, bal1] = poolState.balances;
    const roughCrvShare = bal0 + bal1 > 0n ? (amountInBig * bal0) / (bal0 + bal1) : amountInBig;
    const probeCvx = roughCrvShare > 0n ? roughCrvShare : amountInBig;
    const probeCrvOut = await quoteCurveCvxCrvToCrv(probeCvx);

    let useBalanced = false;
    let balForCrv = 0n;
    let balForYscvxCrv = amountInBig;
    let balCrvOut = 0n;
    let ysOut = 0n;
    let balancedLp = 0n;
    let gasCostPerUnitYscvxCrv: bigint | null = null;
    let directOvershootBps: bigint | null = null;
    // A balanced route was wanted (the pool is skewed) but its legs could not be quoted.
    let balancedUnquotable = probeCrvOut <= 0n;

    if (probeCrvOut > 0n) {
      const probeYs = (probeCvx * SCALE) / poolState.yscvxCrvAssetsPerShare;
      const ysPerCrvScaled = (probeYs * SCALE) / probeCrvOut;
      gasCostPerUnitYscvxCrv = await readGasCostPerUnitYscvxCrv(ysPerCrvScaled);
      directOvershootBps = directDepositOvershootIncreaseBps(
        poolState,
        fullYs,
        (probeCrvOut * SCALE) / probeYs,
      );
      const split = calcBalancedSplit(amountInBig, poolState.balances, ysPerCrvScaled);
      if (split.forCrv > 0n) {
        balForCrv = split.forCrv;
        balForYscvxCrv = split.forYscvxCrv;
        balCrvOut = await quoteCurveCvxCrvToCrv(balForCrv);
        ysOut = (balForYscvxCrv * SCALE) / poolState.yscvxCrvAssetsPerShare;

        if (balCrvOut > 0n && bal1 > 0n) {
          const targetCrv = (ysOut * bal0) / bal1;
          const diff = balCrvOut > targetCrv ? balCrvOut - targetCrv : targetCrv - balCrvOut;
          if (targetCrv > 0n && diff * 2_000n > targetCrv) {
            const legYs = (balForCrv * SCALE) / poolState.yscvxCrvAssetsPerShare;
            const refinedRate = (legYs * SCALE) / balCrvOut;
            const refined = calcBalancedSplit(amountInBig, poolState.balances, refinedRate);
            if (refined.forCrv > 0n && refined.forCrv !== balForCrv) {
              const refinedCrvOut = await quoteCurveCvxCrvToCrv(refined.forCrv);
              if (refinedCrvOut > 0n) {
                balForCrv = refined.forCrv;
                balForYscvxCrv = refined.forYscvxCrv;
                balCrvOut = refinedCrvOut;
                ysOut = (balForYscvxCrv * SCALE) / poolState.yscvxCrvAssetsPerShare;
              }
            }
          }
        }

        if (balCrvOut <= 0n) balancedUnquotable = true;
        if (balCrvOut > 0n) {
          const [effCrv, effYs] = capBalancedDepositAmounts(poolState, balCrvOut, ysOut);
          balancedLp = calcExpectedLpMint(poolState, effCrv, effYs);
          useBalanced = selectYscvxCrvZapInMode({
            amountIn: fullYs,
            directLp,
            balancedLp,
            balancedExtraGas: BALANCED_CVXCRV_EXTRA_GAS,
            gasCostPerUnitYscvxCrv,
            directOvershootIncreaseBps: directOvershootBps,
          }).useBalanced;
        }
      }
    }

    if (!useBalanced) {
      if (balancedUnquotable) assertDirectDepositAcceptableWithoutBalancedQuote(poolState, fullYs);
      if (!balancedUnquotable && balancedLp === 0n && probeCrvOut > 0n) {
        const probeYsCvx = (probeCvx * SCALE) / poolState.yscvxCrvAssetsPerShare;
        assertCollapsedDepositKeepsPoolNearMarket(poolState, [0n, fullYs], (probeCrvOut * SCALE) / probeYsCvx);
      }
      expectedLp = directLp;
      const minMint = calculateMinDy(expectedLp, totalSlippageBps);
      const depIdx = pushAction(actions, {
        protocol: "erc4626",
        action: "deposit",
        args: {
          tokenIn: TOKENS.CVXCRV,
          tokenOut: YSCVXCRV_LP.YSCVXCRV,
          amountIn: params.amountIn,
          primaryAddress: YSCVXCRV_LP.YSCVXCRV,
        },
      });
      pushAction(actions, rawApproveCallAction(YSCVXCRV_LP.YSCVXCRV, YSCVXCRV_LP.POOL, ref(depIdx)));
      const addIdx = pushAction(actions, {
        protocol: "enso",
        action: "call",
        args: {
          address: YSCVXCRV_LP.POOL,
          method: "add_liquidity",
          abi: ADD_LIQUIDITY_ABI,
          args: [["0", ref(depIdx)], minMint, lpRecipient],
        },
      });
      steps.push(
        createRouteStep({
          tokenAddress: TOKENS.CVXCRV,
          outputTokenSymbol: "yscvxCRV",
          amount: amountInBig,
          action: "Deposit",
          description: "into yscvxCRV",
          protocol: "yld",
        }),
        createRouteStep({
          tokenAddress: YSCVXCRV_LP.YSCVXCRV,
          outputTokenSymbol: "yscvxCRV/CRV",
          amount: fullYs,
          action: "Add Liquidity",
          description: "to yscvxCRV/CRV pool",
          protocol: "Curve",
        }),
      );
      appendWrapLpToTarget(actions, target, ref(addIdx), params.fromAddress);
    } else {
      expectedLp = balancedLp;
      const minMint = calculateMinDy(expectedLp, totalSlippageBps);
      const minCrvOut = calculateMinDy(balCrvOut, totalSlippageBps);

      pushAction(
        actions,
        rawApproveCallAction(TOKENS.CVXCRV, YSCVXCRV_LP.CURVE_CVXCRV_POOL, balForCrv.toString()),
      );
      pushAction(
        actions,
        rawCallConsumingInput(balForCrv.toString(), TOKENS.CVXCRV, {
          address: YSCVXCRV_LP.CURVE_CVXCRV_POOL,
          method: "exchange",
          abi: CURVE_EXCHANGE_ABI,
          args: ["1", "0", balForCrv.toString(), minCrvOut, ENSO_SHORTCUTS],
        }),
      );
      if (balForYscvxCrv > 0n) {
        pushAction(actions, {
          protocol: "erc4626",
          action: "deposit",
          args: {
            tokenIn: TOKENS.CVXCRV,
            tokenOut: YSCVXCRV_LP.YSCVXCRV,
            amountIn: balForYscvxCrv.toString(),
            primaryAddress: YSCVXCRV_LP.YSCVXCRV,
          },
        });
      }
      const addIdx = appendBalancedAddLiquidity({
        actions,
        poolState,
        minMint,
        lpRecipient,
        dustReceiver: params.fromAddress,
      });
      steps.push(
        createRouteStep({
          tokenAddress: TOKENS.CVXCRV,
          outputTokenSymbol: "CRV",
          amount: balForCrv,
          action: "Swap",
          description: "for CRV",
          protocol: "Curve",
        }),
        createRouteStep({
          tokenAddress: TOKENS.CVXCRV,
          outputTokenSymbol: "yscvxCRV",
          amount: balForYscvxCrv,
          action: "Deposit",
          description: "into yscvxCRV",
          protocol: "yld",
        }),
        createRouteStep({
          tokenAddress: YSCVXCRV_LP.POOL,
          amount: expectedLp,
          action: "Add Liquidity",
          description: "balanced CRV + yscvxCRV",
          protocol: "Curve",
          legs: balancedDepositLegs(poolState, ...capBalancedDepositAmounts(poolState, balCrvOut, ysOut)),
        }),
      );
      pushLeftoverStep(steps, poolState, balCrvOut, ysOut);
      appendWrapLpToTarget(actions, target, ref(addIdx), params.fromAddress);
    }
  } else if (isCrvInput) {
    // Option B for CRV input: solve balanced split + evaluate Maverick V2 kind-15
    // direct CRV -> yscvxCRV against Enso CRV -> cvxCRV + yscvxCRV.deposit().
    const fullCvxCrvOut = BigInt(
      await estimateRouteOutput(params.fromAddress, YSCVXCRV_LP.CRV, TOKENS.CVXCRV, params.amountIn, slippage),
    );
    const fullYsFromEnso = (fullCvxCrvOut * SCALE) / poolState.yscvxCrvAssetsPerShare;
    const initRateScaled = (fullYsFromEnso * SCALE) / amountInBig;
    const { forCrv: crvKeep, forYscvxCrv: sellCrv } = calcBalancedSplit(
      amountInBig,
      poolState.balances,
      initRateScaled,
    );

    if (sellCrv === 0n) {
      // The split collapsed to a single-sided CRV deposit (a CRV-heavy pool): refuse one that would push the
      // pool's yscvxCRV bid off the market exit price (the CRV exit rate is the inverse of the entry rate).
      if (initRateScaled > 0n) {
        assertCollapsedDepositKeepsPoolNearMarket(poolState, [amountInBig, 0n], (SCALE * SCALE) / initRateScaled);
      }
      expectedLp = calcExpectedLpMint(poolState, amountInBig, 0n);
      const minMint = calculateMinDy(expectedLp, totalSlippageBps);
      pushCrvApproveReset(actions, YSCVXCRV_LP.POOL);
      pushAction(actions, rawApproveCallAction(YSCVXCRV_LP.CRV, YSCVXCRV_LP.POOL, params.amountIn));
      const addIdx = pushAction(
        actions,
        rawCallConsumingInput(params.amountIn, YSCVXCRV_LP.CRV, {
          address: YSCVXCRV_LP.POOL,
          method: "add_liquidity",
          abi: ADD_LIQUIDITY_ABI,
          args: [[params.amountIn, "0"], minMint, lpRecipient],
        }),
      );
      pushCrvApproveReset(actions, YSCVXCRV_LP.POOL);
      steps.push(
        createRouteStep({
          tokenAddress: YSCVXCRV_LP.CRV,
          outputTokenSymbol: "yscvxCRV/CRV",
          amount: amountInBig,
          action: "Add Liquidity",
          description: "to yscvxCRV/CRV pool",
          protocol: "Curve",
        }),
      );
      appendWrapLpToTarget(actions, target, ref(addIdx), params.fromAddress);
    } else {
      // Batch Maverick V2 + Curve cvxCRV + gas price on-chain (0 extra Enso credits) to pick net-of-gas split.
      const mavAmounts = MAVERICK_SPLIT_CANDIDATES.map((pct) => (sellCrv * BigInt(pct)) / 100n);
      const curveAmounts = mavAmounts.map((mavIn) => sellCrv - mavIn);
      const [mavQuotes, curveQuotes, sellEnsoCvxOut, gasCostPerUnitYscvxCrv] = await Promise.all([
        quoteMaverickCrvToYscvxCrvBatch(mavAmounts),
        quoteCurveCvxCrvToYscvxCrvBatch(curveAmounts, poolState.yscvxCrvAssetsPerShare),
        estimateRouteOutput(
          params.fromAddress,
          YSCVXCRV_LP.CRV,
          TOKENS.CVXCRV,
          sellCrv.toString(),
          slippage,
        ).then(BigInt),
        readGasCostPerUnitYscvxCrv(initRateScaled),
      ]);

      const sellEnsoYsOut = (sellEnsoCvxOut * SCALE) / poolState.yscvxCrvAssetsPerShare;
      // Scale Curve NG reference quotes to the live Enso baseline so partial splits
      // reflect Enso's multi-venue aggregator output accurately.
      const curveFull = curveQuotes[0] > 0n ? curveQuotes[0] : sellEnsoYsOut;
      const candidates = MAVERICK_SPLIT_CANDIDATES.map((maverickPct, idx) => {
        const maverickIn = mavAmounts[idx];
        const ensoIn = curveAmounts[idx];
        const ensoOut =
          ensoIn === 0n
            ? 0n
            : maverickPct === 0
              ? sellEnsoYsOut
              : curveFull > 0n && curveQuotes[idx] > 0n
                ? (curveQuotes[idx] * sellEnsoYsOut) / curveFull
                : (sellEnsoYsOut * ensoIn) / sellCrv;
        return {
          maverickPct,
          maverickIn,
          maverickOut: mavQuotes[idx].out,
          maverickGasEstimate: mavQuotes[idx].gasEstimate,
          ensoIn,
          ensoOut,
        };
      });

      const split = selectCrvToYscvxCrvSplit(sellCrv, candidates, gasCostPerUnitYscvxCrv);

      // Re-quote exact Enso leg when a partial split is selected.
      let ensoExpectedYs = split.ensoExpectedOut;
      if (split.maverickIn > 0n && split.ensoIn > 0n) {
        const exactCvx = BigInt(
          await estimateRouteOutput(
            params.fromAddress,
            YSCVXCRV_LP.CRV,
            TOKENS.CVXCRV,
            split.ensoIn.toString(),
            slippage,
          ),
        );
        ensoExpectedYs = (exactCvx * SCALE) / poolState.yscvxCrvAssetsPerShare;
      }

      const totalYsExpected = split.maverickExpectedOut + ensoExpectedYs;
      const [effCrv, effYs] =
        crvKeep > 0n
          ? capBalancedDepositAmounts(poolState, crvKeep, totalYsExpected)
          : [0n, totalYsExpected];
      expectedLp = calcExpectedLpMint(poolState, effCrv, effYs);
      const minMint = calculateMinDy(expectedLp, totalSlippageBps);

      // Leg 1: Maverick V2 direct CRV -> yscvxCRV (when selected)
      if (split.maverickIn > 0n) {
        const minMavOut = calculateMinDy(split.maverickExpectedOut, totalSlippageBps);
        pushCrvApproveReset(actions, YSCVXCRV_LP.MAVERICK_ROUTER);
        pushAction(
          actions,
          rawApproveCallAction(
            YSCVXCRV_LP.CRV,
            YSCVXCRV_LP.MAVERICK_ROUTER,
            split.maverickIn.toString(),
          ),
        );
        pushAction(
          actions,
          rawCallConsumingInput(split.maverickIn.toString(), YSCVXCRV_LP.CRV, {
            address: YSCVXCRV_LP.MAVERICK_ROUTER,
            method: "exactInputSingle",
            abi: MAVERICK_EXACT_INPUT_ABI,
            args: [
              ENSO_SHORTCUTS,
              YSCVXCRV_LP.MAVERICK_POOL,
              false,
              split.maverickIn.toString(),
              minMavOut,
            ],
          }),
        );
        pushCrvApproveReset(actions, YSCVXCRV_LP.MAVERICK_ROUTER);
        steps.push(
          createRouteStep({
            tokenAddress: YSCVXCRV_LP.CRV,
            outputTokenSymbol: "yscvxCRV",
            amount: split.maverickIn,
            action: "Swap",
            description: "for yscvxCRV",
            protocol: "Maverick",
          }),
        );
      }

      // Leg 2: Enso CRV -> cvxCRV + ERC-4626 yscvxCRV.deposit() (when selected)
      if (split.ensoIn > 0n) {
        const routeIdx = pushAction(actions, {
          protocol: "enso",
          action: "route",
          args: {
            tokenIn: YSCVXCRV_LP.CRV,
            tokenOut: TOKENS.CVXCRV,
            amountIn: split.ensoIn.toString(),
            slippage,
          },
        });
        pushAction(actions, {
          protocol: "erc4626",
          action: "deposit",
          args: {
            tokenIn: TOKENS.CVXCRV,
            tokenOut: YSCVXCRV_LP.YSCVXCRV,
            amountIn: ref(routeIdx),
            primaryAddress: YSCVXCRV_LP.YSCVXCRV,
          },
        });
        steps.push(
          createRouteStep({
            tokenAddress: YSCVXCRV_LP.CRV,
            outputTokenSymbol: "cvxCRV",
            amount: split.ensoIn,
            action: "Swap",
            description: "for cvxCRV",
            protocol: "Enso",
          }),
          createRouteStep({
            tokenAddress: TOKENS.CVXCRV,
            outputTokenSymbol: "yscvxCRV",
            amount: (ensoExpectedYs * poolState.yscvxCrvAssetsPerShare) / SCALE,
            action: "Deposit",
            description: "into yscvxCRV",
            protocol: "yld",
          }),
        );
      }

      // Deposit balanced CRV + yscvxCRV into Curve pool (with scarce-side cap).
      let addIdx: number;
      if (crvKeep > 0n) {
        addIdx = appendBalancedAddLiquidity({
          actions,
          poolState,
          minMint,
          lpRecipient,
          dustReceiver: params.fromAddress,
          directInputPull: { token: YSCVXCRV_LP.CRV, amount: crvKeep.toString() },
        });
      } else {
        const ysHeld = readExecutorBalance(actions, YSCVXCRV_LP.YSCVXCRV);
        pushAction(actions, rawApproveCallAction(YSCVXCRV_LP.YSCVXCRV, YSCVXCRV_LP.POOL, ref(ysHeld)));
        addIdx = pushAction(actions, {
          protocol: "enso",
          action: "call",
          args: {
            address: YSCVXCRV_LP.POOL,
            method: "add_liquidity",
            abi: ADD_LIQUIDITY_ABI,
            args: [["0", ref(ysHeld)], minMint, lpRecipient],
          },
        });
      }
      steps.push(
        createRouteStep({
          tokenAddress: YSCVXCRV_LP.POOL,
          amount: expectedLp,
          action: "Add Liquidity",
          description:
            crvKeep > 0n
              ? "balanced CRV + yscvxCRV"
              : "to yscvxCRV/CRV pool",
          protocol: "Curve",
          legs: crvKeep > 0n ? balancedDepositLegs(poolState, effCrv, effYs) : undefined,
        }),
      );
      if (crvKeep > 0n) pushLeftoverStep(steps, poolState, crvKeep, totalYsExpected);
      appendWrapLpToTarget(actions, target, ref(addIdx), params.fromAddress);
    }
  } else {
    // Arbitrary liquid input (ETH, USDC, WETH, crvUSD, etc.):
    // Quote both CRV and cvxCRV rates in parallel to compute exact Option B split.
    const [fullCrvOut, fullCvxCrvOut] = await Promise.all([
      estimateRouteOutput(params.fromAddress, params.inputToken, YSCVXCRV_LP.CRV, params.amountIn, slippage).then(BigInt),
      estimateRouteOutput(params.fromAddress, params.inputToken, TOKENS.CVXCRV, params.amountIn, slippage).then(BigInt),
    ]);
    const fullYsOut = (fullCvxCrvOut * SCALE) / poolState.yscvxCrvAssetsPerShare;
    const ysPerCrvScaled = (fullYsOut * SCALE) / fullCrvOut;
    const { forCrv, forYscvxCrv } = calcBalancedSplit(amountInBig, poolState.balances, ysPerCrvScaled);

    const [crvLegOut, cvxLegOut] = await Promise.all([
      forCrv > 0n
        ? estimateRouteOutput(params.fromAddress, params.inputToken, YSCVXCRV_LP.CRV, forCrv.toString(), slippage).then(BigInt)
        : Promise.resolve(0n),
      forYscvxCrv > 0n
        ? estimateRouteOutput(params.fromAddress, params.inputToken, TOKENS.CVXCRV, forYscvxCrv.toString(), slippage).then(BigInt)
        : Promise.resolve(0n),
    ]);
    const ysLegOut = (cvxLegOut * SCALE) / poolState.yscvxCrvAssetsPerShare;
    const [effCrv, effYs] =
      forCrv > 0n && forYscvxCrv > 0n
        ? capBalancedDepositAmounts(poolState, crvLegOut, ysLegOut)
        : [crvLegOut, ysLegOut];
    expectedLp = calcExpectedLpMint(poolState, effCrv, effYs);
    const minMint = calculateMinDy(expectedLp, totalSlippageBps);

    if (forCrv > 0n) {
      pushAction(actions, {
        protocol: "enso",
        action: "route",
        args: {
          tokenIn: params.inputToken,
          tokenOut: YSCVXCRV_LP.CRV,
          amountIn: forCrv.toString(),
          slippage,
        },
      });
      steps.push(
        createRouteStep({
          tokenAddress: params.inputToken,
          tokenSymbol: inputSymbol,
          outputTokenSymbol: "CRV",
          amount: forCrv,
          action: "Swap",
          description: "for CRV",
          protocol: "Enso",
        }),
      );
    }

    let ysDepositIdx = -1;
    if (forYscvxCrv > 0n) {
      const routeIdx = pushAction(actions, {
        protocol: "enso",
        action: "route",
        args: {
          tokenIn: params.inputToken,
          tokenOut: TOKENS.CVXCRV,
          amountIn: forYscvxCrv.toString(),
          slippage,
        },
      });
      ysDepositIdx = pushAction(actions, {
        protocol: "erc4626",
        action: "deposit",
        args: {
          tokenIn: TOKENS.CVXCRV,
          tokenOut: YSCVXCRV_LP.YSCVXCRV,
          amountIn: ref(routeIdx),
          primaryAddress: YSCVXCRV_LP.YSCVXCRV,
        },
      });
      steps.push(
        createRouteStep({
          tokenAddress: params.inputToken,
          tokenSymbol: inputSymbol,
          outputTokenSymbol: "cvxCRV",
          amount: forYscvxCrv,
          action: "Swap",
          description: "for cvxCRV",
          protocol: "Enso",
        }),
        createRouteStep({
          tokenAddress: TOKENS.CVXCRV,
          outputTokenSymbol: "yscvxCRV",
          amount: cvxLegOut,
          action: "Deposit",
          description: "into yscvxCRV",
          protocol: "yld",
        }),
      );
    }

    let addIdx: number;
    if (forCrv > 0n && forYscvxCrv > 0n) {
      addIdx = appendBalancedAddLiquidity({
        actions,
        poolState,
        minMint,
        lpRecipient,
        dustReceiver: params.fromAddress,
      });
    } else if (forYscvxCrv > 0n && ysDepositIdx >= 0) {
      pushAction(actions, rawApproveCallAction(YSCVXCRV_LP.YSCVXCRV, YSCVXCRV_LP.POOL, ref(ysDepositIdx)));
      addIdx = pushAction(actions, {
        protocol: "enso",
        action: "call",
        args: {
          address: YSCVXCRV_LP.POOL,
          method: "add_liquidity",
          abi: ADD_LIQUIDITY_ABI,
          args: [["0", ref(ysDepositIdx)], minMint, lpRecipient],
        },
      });
    } else {
      const crvHeld = readExecutorBalance(actions, YSCVXCRV_LP.CRV);
      pushCrvApproveReset(actions, YSCVXCRV_LP.POOL);
      pushAction(actions, rawApproveCallAction(YSCVXCRV_LP.CRV, YSCVXCRV_LP.POOL, ref(crvHeld)));
      addIdx = pushAction(actions, {
        protocol: "enso",
        action: "call",
        args: {
          address: YSCVXCRV_LP.POOL,
          method: "add_liquidity",
          abi: ADD_LIQUIDITY_ABI,
          args: [[ref(crvHeld), "0"], minMint, lpRecipient],
        },
      });
      pushCrvApproveReset(actions, YSCVXCRV_LP.POOL);
    }

    steps.push(
      createRouteStep({
        tokenAddress: YSCVXCRV_LP.POOL,
        amount: expectedLp,
        action: "Add Liquidity",
        description:
          forCrv > 0n && forYscvxCrv > 0n
            ? "balanced CRV + yscvxCRV"
            : "to yscvxCRV/CRV pool",
        protocol: "Curve",
        legs:
          forCrv > 0n && forYscvxCrv > 0n
            ? balancedDepositLegs(poolState, effCrv, effYs)
            : undefined,
      }),
    );
    if (forCrv > 0n && forYscvxCrv > 0n) pushLeftoverStep(steps, poolState, crvLegOut, ysLegOut);
    appendWrapLpToTarget(actions, target, ref(addIdx), params.fromAddress);
  }

  const expectedTargetOut = lpToTargetShares(expectedLp, targetPps);
  const receiveDescription =
    target.kind === "erc4626" || target.kind === "yearn-v2" ? "vault shares" : "tokens";
  if (target.kind !== "lp") {
    steps.push(
      createRouteStep({
        tokenAddress: YSCVXCRV_LP.POOL,
        tokenSymbol: "yscvxCRV/CRV",
        outputTokenSymbol: target.symbol,
        amount: expectedLp,
        action: "Deposit",
        description: `into ${target.symbol}`,
        protocol: target.protocol,
      }),
    );
  }
  steps.push(
    createRouteStep({
      tokenAddress: target.address,
      tokenSymbol: target.symbol,
      amount: expectedTargetOut,
      action: "Receive",
      description: receiveDescription,
      protocol: target.protocol,
    }),
  );

  const bundleResult = await fetchBundle({
    fromAddress: params.fromAddress,
    actions,
    receiver: params.fromAddress,
    routingStrategy: "router",
    skipQuote: true,
  });

  bundleResult.amountsOut = {
    ...bundleResult.amountsOut,
    [target.address.toLowerCase()]: expectedTargetOut.toString(),
  };

  return {
    ...bundleResult,
    routeInfo: {
      steps,
      ...buildRouteMetadataFromSteps(steps),
    },
  };
}

/**
 * Zap Out from Curve yscvxCRV/CRV LP or any of its 4 gauge/vault wrappers into
 * any liquid token (or yscvxCRV). Exits via the pool's heavy side (yscvxCRV
 * today at ~96.2%) so users never get crushed removing scarce CRV.
 */
export async function fetchYscvxCrvLpZapOutRoute(params: {
  fromAddress: string;
  inputToken: string;
  outputToken: string;
  amountIn: string;
  slippage?: string;
}): Promise<CustomBundleResponse> {
  if (typeof window !== "undefined") {
    return fetchEnsoIntent<CustomBundleResponse>({
      intent: "yscvxCrvLpZapOut",
      fromAddress: params.fromAddress,
      inputToken: params.inputToken,
      outputToken: params.outputToken,
      amountIn: params.amountIn,
      slippage: params.slippage ?? "100",
      receiver: params.fromAddress,
    });
  }

  const source = getYscvxCrvLpTarget(params.inputToken);
  if (!source) {
    throw new Error(`Unsupported yscvxCRV/CRV LP source: ${params.inputToken}`);
  }

  const slippageBps = validateSlippage(params.slippage);
  const slippage = String(slippageBps);
  const totalSlippageBps = getBufferedSlippageBps(slippageBps);
  const amountInBig = BigInt(params.amountIn);
  if (amountInBig <= 0n) {
    throw new Error("Input amount must be positive");
  }

  const [poolState, sourcePps] = await Promise.all([
    readYscvxCrvPoolState(),
    readTargetLpPricePerShare(source),
  ]);

  const expectedLp = targetSharesToLp(amountInBig, sourcePps);
  const heavyIdx = heavierCoinIndex(poolState);
  const expectedCoinOut = calcExpectedWithdrawOneCoin(poolState, expectedLp, heavyIdx);
  if (expectedCoinOut <= 0n) {
    throw new Error("Failed to estimate Curve yscvxCRV/CRV withdrawal output");
  }
  const minCoinOut = calculateMinDy(expectedCoinOut, totalSlippageBps);

  const outputLower = params.outputToken.toLowerCase();
  const outputSymbol = getTokenSymbol(params.outputToken);
  const actions: EnsoBundleAction[] = [];
  const steps: RouteStep[] = [];

  const lpRef = appendUnwrapTargetToLp(actions, source, params.amountIn);
  if (source.kind !== "lp") {
    steps.push(
      createRouteStep({
        tokenAddress: source.address,
        tokenSymbol: source.symbol,
        outputTokenSymbol: "yscvxCRV/CRV",
        amount: amountInBig,
        action: "Withdraw",
        description: "to yscvxCRV/CRV",
        protocol: source.protocol,
      }),
    );
  }

  const heavyToken = heavyIdx === 1 ? YSCVXCRV_LP.YSCVXCRV : YSCVXCRV_LP.CRV;
  const outputIsHeavyToken = outputLower === heavyToken.toLowerCase();
  const removeRecipient = outputIsHeavyToken ? params.fromAddress : ENSO_SHORTCUTS;

  const removeCall = {
    address: YSCVXCRV_LP.POOL,
    method: "remove_liquidity_one_coin",
    abi: REMOVE_LIQUIDITY_ONE_COIN_ABI,
    args: [lpRef, String(heavyIdx), minCoinOut, removeRecipient],
  };
  const removeIdx = pushAction(
    actions,
    source.kind === "lp"
      ? rawCallConsumingInput(params.amountIn, YSCVXCRV_LP.POOL, removeCall)
      : { protocol: "enso", action: "call", args: removeCall },
  );
  steps.push(
    createRouteStep({
      tokenAddress: YSCVXCRV_LP.POOL,
      outputTokenSymbol: heavyIdx === 1 ? "yscvxCRV" : "CRV",
      amount: expectedLp,
      action: "Remove Liquidity",
      description: `for ${heavyIdx === 1 ? "yscvxCRV" : "CRV"}`,
      protocol: "Curve",
    }),
  );

  let expectedFinalOut = expectedCoinOut;
  let finalProtocol = "Curve";
  if (!outputIsHeavyToken) {
    const outputIsCrv = outputLower === YSCVXCRV_LP.CRV.toLowerCase();

    // Direct CRV exit from heavy yscvxCRV side: compare Maverick V2 direct
    // yscvxCRV -> CRV (skips redeem) vs Curve cvxCRV/CRV NG exchange (no Enso
    // dynamic route needed, so unknown LP wrapper sources like Yearn/Gauge/Convex
    // never trip Enso's bundle estimator).
    if (heavyIdx === 1 && outputIsCrv) {
      const expectedCvxCrv = (expectedCoinOut * poolState.yscvxCrvAssetsPerShare) / SCALE;
      const [[mavQuote], curveCrvOut, crvPerGasUnit] = await Promise.all([
        quoteMaverickCrvToYscvxCrvBatch([expectedCoinOut], true),
        quoteCurveCvxCrvToCrv(expectedCvxCrv),
        // Passing 1 CRV per CRV yields the CRV wei cost of one gas unit.
        readGasCostPerUnitYscvxCrv(SCALE),
      ]);
      const useMaverick =
        selectYscvxCrvExitVenue({
          maverickOut: mavQuote.out,
          curveOut: curveCrvOut,
          crvPerGasUnit,
        }) === "maverick";

      if (useMaverick) {
        expectedFinalOut = mavQuote.out;
        finalProtocol = "Maverick";
        const minCrvOut = calculateMinDy(expectedFinalOut, totalSlippageBps);
        pushAction(
          actions,
          rawApproveCallAction(YSCVXCRV_LP.YSCVXCRV, YSCVXCRV_LP.MAVERICK_ROUTER, ref(removeIdx)),
        );
        pushAction(actions, {
          protocol: "enso",
          action: "call",
          args: {
            address: YSCVXCRV_LP.MAVERICK_ROUTER,
            method: "exactInputSingle",
            abi: MAVERICK_EXACT_INPUT_ABI,
            args: [
              params.fromAddress,
              YSCVXCRV_LP.MAVERICK_POOL,
              true,
              ref(removeIdx),
              minCrvOut,
            ],
          },
        });
        steps.push(
          createRouteStep({
            tokenAddress: YSCVXCRV_LP.YSCVXCRV,
            outputTokenSymbol: "CRV",
            amount: expectedCoinOut,
            action: "Swap",
            description: "for CRV",
            protocol: "Maverick",
          }),
        );
      } else {
        if (curveCrvOut <= 0n) {
          throw new Error("Failed to quote Curve cvxCRV -> CRV exit");
        }
        expectedFinalOut = curveCrvOut;
        finalProtocol = "Curve";
        const minCrvOut = calculateMinDy(expectedFinalOut, totalSlippageBps);
        const redeemIdx = pushAction(actions, {
          protocol: "enso",
          action: "call",
          args: {
            address: YSCVXCRV_LP.YSCVXCRV,
            method: "redeem",
            abi: ERC4626_REDEEM_ABI,
            args: [ref(removeIdx), ENSO_SHORTCUTS, ENSO_SHORTCUTS],
          },
        });
        pushAction(
          actions,
          rawApproveCallAction(TOKENS.CVXCRV, YSCVXCRV_LP.CURVE_CVXCRV_POOL, ref(redeemIdx)),
        );
        pushAction(actions, {
          protocol: "enso",
          action: "call",
          args: {
            address: YSCVXCRV_LP.CURVE_CVXCRV_POOL,
            method: "exchange",
            abi: CURVE_EXCHANGE_ABI,
            args: ["1", "0", ref(redeemIdx), minCrvOut, params.fromAddress],
          },
        });
        steps.push(
          createRouteStep({
            tokenAddress: YSCVXCRV_LP.YSCVXCRV,
            outputTokenSymbol: "cvxCRV",
            amount: expectedCoinOut,
            action: "Redeem",
            description: "for cvxCRV",
            protocol: "yld",
          }),
          createRouteStep({
            tokenAddress: TOKENS.CVXCRV,
            outputTokenSymbol: "CRV",
            amount: expectedCvxCrv,
            action: "Swap",
            description: "for CRV",
            protocol: "Curve",
          }),
        );
      }
    } else {
      let swapTokenIn: string;
      let expectedSwapIn: bigint;

      if (heavyIdx === 1) {
        // Use raw redeem call + enso.balance so Enso doesn't attempt to trace
        // static quotes from unknown wrapper tokens (Yearn/Gauge/Convex).
        const redeemIdx = pushAction(actions, {
          protocol: "enso",
          action: "call",
          args: {
            address: YSCVXCRV_LP.YSCVXCRV,
            method: "redeem",
            abi: ERC4626_REDEEM_ABI,
            args: [ref(removeIdx), ENSO_SHORTCUTS, ENSO_SHORTCUTS],
          },
        });
        expectedSwapIn = (expectedCoinOut * poolState.yscvxCrvAssetsPerShare) / SCALE;
        steps.push(
          createRouteStep({
            tokenAddress: YSCVXCRV_LP.YSCVXCRV,
            outputTokenSymbol: "cvxCRV",
            amount: expectedCoinOut,
            action: "Redeem",
            description: "for cvxCRV",
            protocol: "yld",
          }),
        );
        if (outputLower === TOKENS.CVXCRV.toLowerCase()) {
          expectedFinalOut = expectedSwapIn;
          finalProtocol = "yld";
          pushAction(actions, {
            protocol: "erc20",
            action: "transfer",
            args: {
              token: TOKENS.CVXCRV,
              amount: ref(redeemIdx),
              receiver: params.fromAddress,
            },
          });
          swapTokenIn = "";
        } else {
          // Convert cvxCRV -> CRV directly on Curve NG first, then route CRV -> outputToken
          // via Enso (deep CRV/ETH/USDC liquidity and avoids Enso quoting unknown source -> cvxCRV).
          const curveCrvOut = await quoteCurveCvxCrvToCrv(expectedSwapIn);
          if (curveCrvOut <= 0n) {
            throw new Error("Failed to quote Curve cvxCRV -> CRV bridge leg");
          }
          const minCrvOut = calculateMinDy(curveCrvOut, totalSlippageBps);
          pushAction(
            actions,
            rawApproveCallAction(TOKENS.CVXCRV, YSCVXCRV_LP.CURVE_CVXCRV_POOL, ref(redeemIdx)),
          );
          pushAction(actions, {
            protocol: "enso",
            action: "call",
            args: {
              address: YSCVXCRV_LP.CURVE_CVXCRV_POOL,
              method: "exchange",
              abi: CURVE_EXCHANGE_ABI,
              args: ["1", "0", ref(redeemIdx), minCrvOut, ENSO_SHORTCUTS],
            },
          });
          steps.push(
            createRouteStep({
              tokenAddress: TOKENS.CVXCRV,
              outputTokenSymbol: "CRV",
              amount: expectedSwapIn,
              action: "Swap",
              description: "for CRV",
              protocol: "Curve",
            }),
          );
          swapTokenIn = YSCVXCRV_LP.CRV;
          expectedSwapIn = curveCrvOut;
        }
      } else {
        expectedSwapIn = expectedCoinOut;
        swapTokenIn = YSCVXCRV_LP.CRV;
      }

      if (swapTokenIn) {
        // Report what the executed (restricted-aggregator) route is expected to fill; the floor below stays on
        // the standalone estimate. Both quotes depend on the same inputs, so they are fetched together.
        const finalLegQuote = await quoteDynamicFinalLeg({
          fromAddress: params.fromAddress,
          tokenIn: swapTokenIn,
          tokenOut: isNativeETH(params.outputToken) ? WETH_ADDRESS : params.outputToken,
          amountIn: expectedSwapIn.toString(),
          slippage,
        });
        const standaloneOut = finalLegQuote.standaloneOut;
        expectedFinalOut = finalLegQuote.reportedOut;
        finalProtocol = "Enso";
        const balIdx = pushAction(actions, {
          protocol: "enso",
          action: "balance",
          args: { token: swapTokenIn },
        });
        const routeIdx = pushAction(actions, {
          protocol: "enso",
          action: "route",
          args: {
            tokenIn: swapTokenIn,
            tokenOut: params.outputToken,
            amountIn: ref(balIdx),
            slippage,
          },
        });
        appendETHUnwrapIfNeeded(actions, params.outputToken);
        appendDynamicRouteFloor(actions, routeIdx, standaloneOut, slippage);
        steps.push(
          createRouteStep({
            tokenAddress: swapTokenIn,
            outputTokenSymbol: outputSymbol,
            amount: expectedSwapIn,
            action: "Swap",
            description: `for ${outputSymbol}`,
            protocol: "Enso",
          }),
        );
      }
    }
  }

  steps.push(
    createRouteStep({
      tokenAddress: params.outputToken,
      tokenSymbol: outputSymbol,
      amount: expectedFinalOut,
      action: "Receive",
      description: "tokens",
      protocol: finalProtocol,
    }),
  );

  const bundleResult = await fetchBundle({
    fromAddress: params.fromAddress,
    actions,
    receiver: params.fromAddress,
    routingStrategy: "router",
    skipQuote: true,
  });

  const outKey = isNativeETH(params.outputToken)
    ? ETH_ADDRESS.toLowerCase()
    : outputLower;
  bundleResult.amountsOut = {
    ...bundleResult.amountsOut,
    [outKey]: expectedFinalOut.toString(),
  };

  return {
    ...bundleResult,
    routeInfo: {
      steps,
      ...buildRouteMetadataFromSteps(steps),
    },
  };
}

/**
 * Atomic 1:1 (or exact Yearn V2 PPS) migration between Curve yscvxCRV/CRV LP
 * and any of its 4 gauge/vault wrappers with zero swaps and zero pool impact.
 */
export async function fetchYscvxCrvLpMigrateRoute(params: {
  fromAddress: string;
  inputToken: string;
  outputToken: string;
  amountIn: string;
  slippage?: string;
}): Promise<CustomBundleResponse> {
  if (typeof window !== "undefined") {
    return fetchEnsoIntent<CustomBundleResponse>({
      intent: "yscvxCrvLpMigrate",
      fromAddress: params.fromAddress,
      inputToken: params.inputToken,
      outputToken: params.outputToken,
      amountIn: params.amountIn,
      slippage: params.slippage ?? "100",
      receiver: params.fromAddress,
    });
  }

  const source = getYscvxCrvLpTarget(params.inputToken);
  const target = getYscvxCrvLpTarget(params.outputToken);
  if (!source || !target) {
    throw new Error("Both source and target must be yscvxCRV/CRV LP or gauge/vault tokens");
  }
  if (source.address.toLowerCase() === target.address.toLowerCase()) {
    throw new Error("Source and target tokens must be different");
  }

  const amountInBig = BigInt(params.amountIn);
  if (amountInBig <= 0n) {
    throw new Error("Input amount must be positive");
  }

  const [sourcePps, targetPps] = await Promise.all([
    readTargetLpPricePerShare(source),
    readTargetLpPricePerShare(target),
  ]);
  const expectedLp = targetSharesToLp(amountInBig, sourcePps);
  const expectedOut = lpToTargetShares(expectedLp, targetPps);

  const actions: EnsoBundleAction[] = [];
  const steps: RouteStep[] = [];

  if (source.kind === "lp") {
    // Pulling raw LP directly into the target gauge/vault wrapper.
    if (target.kind === "curve-gauge") {
      pushAction(actions, rawApproveCallAction(YSCVXCRV_LP.POOL, target.address, params.amountIn));
      pushAction(
        actions,
        rawCallConsumingInput(params.amountIn, YSCVXCRV_LP.POOL, {
          address: target.address,
          method: "deposit",
          abi: CURVE_GAUGE_DEPOSIT_ABI,
          args: [params.amountIn, params.fromAddress],
        }),
      );
    } else if (target.kind === "erc4626") {
      pushAction(actions, rawApproveCallAction(YSCVXCRV_LP.POOL, target.address, params.amountIn));
      pushAction(
        actions,
        rawCallConsumingInput(params.amountIn, YSCVXCRV_LP.POOL, {
          address: target.address,
          method: "deposit",
          abi: ERC4626_DEPOSIT_ABI,
          args: [params.amountIn, params.fromAddress],
        }),
      );
    } else if (target.kind === "convex") {
      pushAction(
        actions,
        rawApproveCallAction(YSCVXCRV_LP.POOL, YSCVXCRV_LP.CONVEX_BOOSTER, params.amountIn),
      );
      pushAction(
        actions,
        rawCallConsumingInput(params.amountIn, YSCVXCRV_LP.POOL, {
          address: YSCVXCRV_LP.CONVEX_BOOSTER,
          method: "deposit",
          abi: CONVEX_BOOSTER_DEPOSIT_ABI,
          args: [String(YSCVXCRV_LP.CONVEX_PID), params.amountIn, false],
        }),
      );
      const cvxHeld = readExecutorBalance(actions, target.address);
      pushAction(actions, {
        protocol: "erc20",
        action: "transfer",
        args: {
          token: target.address,
          amount: ref(cvxHeld),
          receiver: params.fromAddress,
        },
      });
    } else if (target.kind === "yearn-v2") {
      pushAction(actions, rawApproveCallAction(YSCVXCRV_LP.POOL, target.address, params.amountIn));
      pushAction(
        actions,
        rawCallConsumingInput(params.amountIn, YSCVXCRV_LP.POOL, {
          address: target.address,
          method: "deposit",
          abi: YEARN_V2_DEPOSIT_ABI,
          args: [params.amountIn, params.fromAddress],
        }),
      );
    }
  } else {
    const lpRef = appendUnwrapTargetToLp(actions, source, params.amountIn);
    steps.push(
      createRouteStep({
        tokenAddress: source.address,
        tokenSymbol: source.symbol,
        outputTokenSymbol: "yscvxCRV/CRV",
        amount: amountInBig,
        action: "Withdraw",
        description: "to yscvxCRV/CRV",
        protocol: source.protocol,
      }),
    );

    if (target.kind === "lp") {
      const lpHeld = readExecutorBalance(actions, YSCVXCRV_LP.POOL);
      pushAction(actions, {
        protocol: "erc20",
        action: "transfer",
        args: {
          token: YSCVXCRV_LP.POOL,
          amount: ref(lpHeld),
          receiver: params.fromAddress,
        },
      });
    } else {
      appendWrapLpToTarget(actions, target, lpRef, params.fromAddress);
    }
  }

  const migrateReceiveDescription =
    target.kind === "erc4626" || target.kind === "yearn-v2" ? "vault shares" : "tokens";
  if (target.kind !== "lp") {
    steps.push(
      createRouteStep({
        tokenAddress: YSCVXCRV_LP.POOL,
        tokenSymbol: "yscvxCRV/CRV",
        outputTokenSymbol: target.symbol,
        amount: expectedLp,
        action: "Deposit",
        description: `into ${target.symbol}`,
        protocol: target.protocol,
      }),
    );
  }
  steps.push(
    createRouteStep({
      tokenAddress: target.address,
      tokenSymbol: target.symbol,
      amount: expectedOut,
      action: "Receive",
      description: migrateReceiveDescription,
      protocol: target.protocol,
    }),
  );

  const bundleResult = await fetchBundle({
    fromAddress: params.fromAddress,
    actions,
    receiver: params.fromAddress,
    routingStrategy: "router",
    skipQuote: true,
  });

  bundleResult.amountsOut = {
    ...bundleResult.amountsOut,
    [target.address.toLowerCase()]: expectedOut.toString(),
  };

  return {
    ...bundleResult,
    routeInfo: {
      steps,
      ...buildRouteMetadataFromSteps(steps),
    },
  };
}
