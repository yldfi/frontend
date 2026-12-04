import type {
  CustomBundleResponse,
  EnsoBundleAction,
  RouteStep,
} from "@/types/enso";
import { WETH_ADDRESS } from "@/config/addresses";
import { YSCVXCRV_LP } from "@/config/vaults";
import { requiresZeroFirstApproval } from "@/lib/approval-reset";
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
  rawApproveCallAction,
  rawCallConsumingInput,
  type BundleAmountRef,
  type RouteTraceLeg,
  quoteDynamicFinalLeg,
} from "./bundle-helpers";
import { ENSO_SHORTCUTS, ETH_ADDRESS, isNativeETH } from "./constants";
import {
  calcGenericBalancedSplit,
  CURVE_SCALE,
  curveLpToTargetShares,
  curveTargetSharesToLp,
  heavierPoolCoinIndex,
  quoteCurveAddLiquidity,
  curveDepositDeviationIncreaseBps,
  quoteCurveWithdrawOneCoin,
  readCurveExactPoolModel,
  readCurveTargetPricePerShare,
  readCurveTwoCoinPoolState,
  type CurveTwoCoinPoolState,
} from "./curve-lp-pool";
import {
  CONVEX_BOOSTER,
  resolveVerifiedCurveLpTarget,
  type VerifiedCurveLpTarget,
} from "./curve-lp-registry";
import { getTokenSymbol } from "./tokens";
import { selectYscvxCrvZapInMode } from "./yscvxcrv-lp-pool";
import {
  fetchYscvxCrvLpMigrateRoute,
  fetchYscvxCrvLpZapInRoute,
  fetchYscvxCrvLpZapOutRoute,
} from "./yscvxcrv-lp-routes";

const BALANCE_OF_ABI = "function balanceOf(address account) view returns (uint256)";
const BALANCES_ABI = "function balances(uint256 i) view returns (uint256)";
const NG_ADD_LIQUIDITY_ABI =
  "function add_liquidity(uint256[] _amounts, uint256 _min_mint_amount, address _receiver) returns (uint256)";
const LEGACY_ADD_LIQUIDITY_ABI =
  "function add_liquidity(uint256[2] amounts, uint256 min_mint_amount)";
const NG_REMOVE_LIQUIDITY_ONE_COIN_ABI =
  "function remove_liquidity_one_coin(uint256 _burn_amount, int128 i, uint256 _min_received, address _receiver) returns (uint256)";
const LEGACY_REMOVE_LIQUIDITY_ONE_COIN_ABI =
  "function remove_liquidity_one_coin(uint256 _burn_amount, int128 i, uint256 _min_received)";
const CURVE_GAUGE_DEPOSIT_ABI = "function deposit(uint256 _value, address _addr)";
const CURVE_GAUGE_WITHDRAW_ABI = "function withdraw(uint256 _value)";
const ERC4626_DEPOSIT_ABI =
  "function deposit(uint256 assets, address receiver) returns (uint256)";
const CONVEX_BOOSTER_DEPOSIT_ABI =
  "function deposit(uint256 _pid, uint256 _amount, bool _stake) returns (bool)";
const CONVEX_BOOSTER_WITHDRAW_ABI =
  "function withdraw(uint256 _pid, uint256 _amount) returns (bool)";
const YEARN_V2_DEPOSIT_ABI =
  "function deposit(uint256 _amount, address recipient) returns (uint256)";
const YEARN_V2_WITHDRAW_ABI =
  "function withdraw(uint256 maxShares, address recipient) returns (uint256)";

/**
 * If the swap leg of a balanced zap-in cannot be quoted, a single-sided deposit is only built
 * when the input is at most this share (bps) of the pool's reserve of that coin, whichever coin
 * it is.
 */
const UNQUOTED_DIRECT_MAX_RESERVE_SHARE_BPS = 500n;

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

function readPoolBalance(actions: EnsoBundleAction[], pool: string, coinIndex: 0 | 1): number {
  return pushAction(actions, {
    protocol: "enso",
    action: "call",
    args: {
      address: pool,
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

function pushSafeApprove(
  actions: EnsoBundleAction[],
  token: string,
  spender: string,
  amount: BundleAmountRef,
): void {
  if (requiresZeroFirstApproval(token)) {
    pushAction(actions, rawApproveCallAction(token, spender, "0"));
  }
  pushAction(actions, rawApproveCallAction(token, spender, amount));
}

function pushPostApproveCleanup(
  actions: EnsoBundleAction[],
  token: string,
  spender: string,
): void {
  if (requiresZeroFirstApproval(token)) {
    pushAction(actions, rawApproveCallAction(token, spender, "0"));
  }
}

function appendTransferExecutorBalance(
  actions: EnsoBundleAction[],
  token: string,
  receiver: string,
): void {
  const held = readExecutorBalance(actions, token);
  pushAction(actions, {
    protocol: "erc20",
    action: "transfer",
    args: {
      token,
      amount: ref(held),
      receiver,
    },
  });
}

/**
 * Wraps Curve LP held on ENSO_SHORTCUTS into any canonical Curve gauge / Stake DAO /
 * Convex / Yearn V2 wrapper and delivers the wrapper token to `receiver`.
 */
export function appendWrapGenericLpToTarget(
  actions: EnsoBundleAction[],
  target: VerifiedCurveLpTarget,
  lpRef: BundleAmountRef,
  receiver: string,
): void {
  if (target.kind === "lp") return;

  switch (target.kind) {
    case "curve-gauge": {
      pushSafeApprove(actions, target.lpToken, target.address, lpRef);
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
      pushSafeApprove(actions, target.lpToken, target.address, lpRef);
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
      if (target.convexPid === undefined) {
        throw new Error(`Missing Convex pool id for ${target.address}`);
      }
      pushSafeApprove(actions, target.lpToken, CONVEX_BOOSTER, lpRef);
      pushAction(actions, {
        protocol: "enso",
        action: "call",
        args: {
          address: CONVEX_BOOSTER,
          method: "deposit",
          abi: CONVEX_BOOSTER_DEPOSIT_ABI,
          args: [String(target.convexPid), lpRef, false],
        },
      });
      appendTransferExecutorBalance(actions, target.address, receiver);
      return;
    }
    case "yearn-v2": {
      pushSafeApprove(actions, target.lpToken, target.address, lpRef);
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
 * Unwraps a canonical Curve LP wrapper into raw Curve LP held on ENSO_SHORTCUTS.
 */
export function appendUnwrapGenericTargetToLp(
  actions: EnsoBundleAction[],
  source: VerifiedCurveLpTarget,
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
          tokenOut: source.lpToken,
          amountIn,
          primaryAddress: source.address,
        },
      });
      return ref(idx);
    }
    case "convex": {
      if (source.convexPid === undefined) {
        throw new Error(`Missing Convex pool id for ${source.address}`);
      }
      pushAction(
        actions,
        rawCallConsumingInput(amountIn, source.address, {
          address: CONVEX_BOOSTER,
          method: "withdraw",
          abi: CONVEX_BOOSTER_WITHDRAW_ABI,
          args: [String(source.convexPid), amountIn],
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
 * Appends Curve `add_liquidity` for either NG (`uint256[]`, receiver arg) or
 * Legacy (`uint256[2]`, mints to ENSO_SHORTCUTS) pools, returning the BundleAmountRef
 * of the minted LP on ENSO_SHORTCUTS (or delivering directly to `receiver` for NG LP).
 */
function appendCurveAddLiquidityCall(params: {
  actions: EnsoBundleAction[];
  target: VerifiedCurveLpTarget;
  amount0: BundleAmountRef;
  amount1: BundleAmountRef;
  minMint: string;
  receiver: string;
  directInputPull?: { token: string; amount: string };
}): BundleAmountRef {
  const { actions, target, amount0, amount1, minMint, receiver, directInputPull } = params;
  const isNg = target.poolVariant === "ng";
  const ngRecipient = target.kind === "lp" ? receiver : ENSO_SHORTCUTS;

  const call = isNg
    ? {
        address: target.pool,
        method: "add_liquidity",
        abi: NG_ADD_LIQUIDITY_ABI,
        args: [[amount0, amount1], minMint, ngRecipient],
      }
    : {
        address: target.pool,
        method: "add_liquidity",
        abi: LEGACY_ADD_LIQUIDITY_ABI,
        args: [[amount0, amount1], minMint],
      };

  const addIdx = pushAction(
    actions,
    directInputPull
      ? rawCallConsumingInput(directInputPull.amount, directInputPull.token, call)
      : { protocol: "enso", action: "call", args: call },
  );

  if (isNg) {
    return ref(addIdx);
  }

  // Legacy add_liquidity mints LP to ENSO_SHORTCUTS and may return void on older
  // pools. Reading live LP balance works universally and stays zero-residue.
  const lpHeld = readExecutorBalance(actions, target.lpToken);
  if (target.kind === "lp") {
    pushAction(actions, {
      protocol: "erc20",
      action: "transfer",
      args: {
        token: target.lpToken,
        amount: ref(lpHeld),
        receiver,
      },
    });
  }
  return ref(lpHeld);
}

/**
 * Generic on-chain scarce-side ratio cap + Curve add_liquidity + dust sweep
 * for any 2-coin ERC-20 StableSwap (NG or Legacy) pool.
 */
function appendGenericBalancedAddLiquidity(params: {
  actions: EnsoBundleAction[];
  target: VerifiedCurveLpTarget;
  poolState: CurveTwoCoinPoolState;
  minMint: string;
  receiver: string;
  directInputPull?: { token: string; amount: string };
}): BundleAmountRef {
  const { actions, target, poolState, minMint, receiver, directInputPull } = params;
  const [coin0, coin1] = target.coins;

  const held0 = readExecutorBalance(actions, coin0);
  const held1 = readExecutorBalance(actions, coin1);
  const bal0 = readPoolBalance(actions, target.pool, 0);
  const bal1 = readPoolBalance(actions, target.pool, 1);

  const heavy = heavierPoolCoinIndex(poolState);
  let dep0Idx: number;
  let dep1Idx: number;
  let sweepToken: string;

  if (heavy === 1) {
    const mul = mathAction(actions, "mul", held1, bal0);
    const cap0 = mathAction(actions, "div", mul, bal1);
    dep0Idx = mathAction(actions, "min", cap0, held0);
    dep1Idx = held1;
    sweepToken = coin0;
  } else {
    const mul = mathAction(actions, "mul", held0, bal1);
    const cap1 = mathAction(actions, "div", mul, bal0);
    dep0Idx = held0;
    dep1Idx = mathAction(actions, "min", cap1, held1);
    sweepToken = coin1;
  }

  pushSafeApprove(actions, coin0, target.pool, ref(dep0Idx));
  pushSafeApprove(actions, coin1, target.pool, ref(dep1Idx));

  const lpRef = appendCurveAddLiquidityCall({
    actions,
    target,
    amount0: ref(dep0Idx),
    amount1: ref(dep1Idx),
    minMint,
    receiver,
    directInputPull,
  });

  pushPostApproveCleanup(actions, coin0, target.pool);
  pushPostApproveCleanup(actions, coin1, target.pool);

  // Sweep any leftover scarce-side dust back to the owner.
  appendTransferExecutorBalance(actions, sweepToken, receiver);

  return lpRef;
}

/**
 * Mirrors the on-chain scarce-side cap in `appendGenericBalancedAddLiquidity` so a
 * displayed split matches the amounts `add_liquidity` actually receives.
 */
function capGenericDepositAmounts(
  poolState: CurveTwoCoinPoolState,
  amounts: [bigint, bigint],
): [bigint, bigint] {
  const [bal0, bal1] = poolState.balances;
  if (bal0 <= 0n || bal1 <= 0n) return amounts;
  if (heavierPoolCoinIndex(poolState) === 1) {
    const cap0 = (amounts[1] * bal0) / bal1;
    return [amounts[0] < cap0 ? amounts[0] : cap0, amounts[1]];
  }
  const cap1 = (amounts[0] * bal1) / bal0;
  return [amounts[0], amounts[1] < cap1 ? amounts[1] : cap1];
}

/** Per-coin breakdown for a balanced add_liquidity step, as pool-ratio shares. */
function genericDepositLegs(
  target: VerifiedCurveLpTarget,
  poolState: CurveTwoCoinPoolState,
  amounts: [bigint, bigint],
): RouteTraceLeg[] | undefined {
  const [coin0, coin1] = target.coins;
  const [dep0, dep1] = capGenericDepositAmounts(poolState, amounts);
  if (dep0 <= 0n || dep1 <= 0n) return undefined;
  const rate0 = poolState.rates[0] > 0n ? poolState.rates[0] : CURVE_SCALE;
  const rate1 = poolState.rates[1] > 0n ? poolState.rates[1] : CURVE_SCALE;
  const value0 = (dep0 * rate0) / CURVE_SCALE;
  const value1 = (dep1 * rate1) / CURVE_SCALE;
  const total = value0 + value1;
  if (total <= 0n) return undefined;
  const share0 = Number((value0 * 10_000n) / total);
  return [
    { tokenAddress: coin0, amount: dep0, shareBps: share0 },
    { tokenAddress: coin1, amount: dep1, shareBps: 10_000 - share0 },
  ];
}

/** Scarce-side dust the on-chain cap leaves behind, as a returned-to-wallet step. */
function pushGenericLeftoverStep(
  steps: RouteStep[],
  target: VerifiedCurveLpTarget,
  poolState: CurveTwoCoinPoolState,
  amounts: [bigint, bigint],
): void {
  const [coin0, coin1] = target.coins;
  const [dep0, dep1] = capGenericDepositAmounts(poolState, amounts);
  const dust0 = amounts[0] - dep0;
  const dust1 = amounts[1] - dep1;
  if (dust0 > 0n) {
    steps.push(createRouteStep({
      tokenAddress: coin0,
      amount: dust0,
      action: "Leftover",
      description: "returned to wallet",
      protocol: "yld",
    }));
  } else if (dust1 > 0n) {
    steps.push(createRouteStep({
      tokenAddress: coin1,
      amount: dust1,
      action: "Leftover",
      description: "returned to wallet",
      protocol: "yld",
    }));
  }
}

/**
 * Generalized balanced Zap In for any canonical 2-coin Curve StableSwap (NG or Legacy)
 * LP token or its Curve Gauge / Stake DAO / Convex / Yearn V2 wrappers.
 *
 * Delegates `yscvxCRV/CRV` targets to the specialized route builder that includes
 * Maverick V2 kind-15 direct routing + `cvxCRV -> yscvxCRV` ERC-4626 handling.
 */
export async function fetchCurveLpZapInRoute(params: {
  fromAddress: string;
  inputToken: string;
  outputToken: string;
  amountIn: string;
  slippage?: string;
}): Promise<CustomBundleResponse> {
  if (typeof window !== "undefined") {
    return fetchEnsoIntent<CustomBundleResponse>({
      intent: "curveLpZapIn",
      fromAddress: params.fromAddress,
      inputToken: params.inputToken,
      outputToken: params.outputToken,
      amountIn: params.amountIn,
      slippage: params.slippage ?? "100",
      receiver: params.fromAddress,
    });
  }

  const target = await resolveVerifiedCurveLpTarget(params.outputToken);
  if (!target) {
    throw new Error(`Unsupported or unverified Curve LP target: ${params.outputToken}`);
  }
  if (target.pool.toLowerCase() === YSCVXCRV_LP.POOL.toLowerCase()) {
    return fetchYscvxCrvLpZapInRoute(params);
  }
  if (!target.supportsBalancedZap || target.poolVariant === "unsupported" || target.coins.length !== 2) {
    throw new Error(`Balanced Curve LP zap-in is not supported for pool ${target.pool}`);
  }

  const slippageBps = validateSlippage(params.slippage);
  const slippage = String(slippageBps);
  const totalSlippageBps = getBufferedSlippageBps(slippageBps);
  const amountInBig = BigInt(params.amountIn);
  if (amountInBig <= 0n) {
    throw new Error("Input amount must be positive");
  }

  const [poolState, targetPps] = await Promise.all([
    readCurveTwoCoinPoolState(target),
    readCurveTargetPricePerShare(target),
  ]);

  const [coin0, coin1] = target.coins;
  const inputLower = params.inputToken.toLowerCase();
  const inputCoinIdx: 0 | 1 | -1 =
    inputLower === coin0.toLowerCase()
      ? 0
      : inputLower === coin1.toLowerCase()
        ? 1
        : -1;
  const inputSymbol = getTokenSymbol(params.inputToken);
  const sym0 = getTokenSymbol(coin0);
  const sym1 = getTokenSymbol(coin1);
  const variant = target.poolVariant;

  const actions: EnsoBundleAction[] = [];
  const steps: RouteStep[] = [];
  let expectedLp = 0n;

  if (inputCoinIdx !== -1) {
    const otherIdx: 0 | 1 = inputCoinIdx === 0 ? 1 : 0;
    const inputCoin = target.coins[inputCoinIdx];
    const otherCoin = target.coins[otherIdx];
    const directAmounts: [bigint, bigint] =
      inputCoinIdx === 0 ? [amountInBig, 0n] : [0n, amountInBig];

    let swapQuoteFailed = false;
    const [directLp, fullOtherOutStr, exactModel] = await Promise.all([
      quoteCurveAddLiquidity(target.pool, variant, directAmounts),
      estimateRouteOutput(params.fromAddress, inputCoin, otherCoin, params.amountIn, slippage).catch(
        () => {
          swapQuoteFailed = true;
          return "0";
        },
      ),
      readCurveExactPoolModel(target, poolState),
    ]);
    const fullOtherOut = BigInt(fullOtherOutStr);
    if (fullOtherOut <= 0n) swapQuoteFailed = true;

    // How far a single-sided deposit would push the pool's price for the input coin further from the market
    // price (the swap quote), where exact pool maths verified against the pool is available.
    const inputDxUnit = 10n ** BigInt(target.coinDecimals[inputCoinIdx] ?? 18);
    // The model is verified against get_dy only; if the add-liquidity maths throws, keep the old rule.
    let directOvershootBps: bigint | null = null;
    if (exactModel && fullOtherOut > 0n) {
      try {
        directOvershootBps = curveDepositDeviationIncreaseBps(
          exactModel,
          directAmounts,
          inputCoinIdx,
          inputDxUnit,
          (inputDxUnit * fullOtherOut) / amountInBig,
        );
      } catch {
        directOvershootBps = null;
      }
    }

    let useBalanced = false;
    let keepAmt = amountInBig;
    let sellAmt = 0n;
    let balancedLp = 0n;
    let balancedAmounts: [bigint, bigint] | null = null;

    if (fullOtherOut > 0n) {
      const coin1PerCoin0Scaled =
        inputCoinIdx === 0
          ? (fullOtherOut * CURVE_SCALE) / amountInBig
          : (amountInBig * CURVE_SCALE) / fullOtherOut;
      const split = calcGenericBalancedSplit(amountInBig, poolState.balances, coin1PerCoin0Scaled);
      keepAmt = inputCoinIdx === 0 ? split.forCoin0 : split.forCoin1;
      sellAmt = inputCoinIdx === 0 ? split.forCoin1 : split.forCoin0;

      if (sellAmt > 0n) {
        const legOtherOut = BigInt(
          await estimateRouteOutput(params.fromAddress, inputCoin, otherCoin, sellAmt.toString(), slippage),
        );
        const balAmounts: [bigint, bigint] =
          inputCoinIdx === 0 ? [keepAmt, legOtherOut] : [legOtherOut, keepAmt];
        balancedAmounts = balAmounts;
        balancedLp = await quoteCurveAddLiquidity(target.pool, variant, balAmounts);
        if (balancedLp <= 0n) swapQuoteFailed = true;
        if (balancedLp > 0n) {
          // directLp <= 0 means the single-sided deposit could not be quoted: balanced is the only option.
          // Otherwise the +10 bps LP rule applies, and a single-sided deposit that would push the pool off the
          // market price is refused while balanced costs at most the guard's sacrifice bound.
          useBalanced =
            directLp <= 0n ||
            selectYscvxCrvZapInMode({
              amountIn: amountInBig,
              directLp,
              balancedLp,
              balancedExtraGas: 0n,
              gasCostPerUnitYscvxCrv: null,
              directOvershootIncreaseBps: directOvershootBps,
            }).useBalanced;
        }
      }
    }

    if (!useBalanced) {
      if (directLp <= 0n) {
        throw new Error(`Failed to quote Curve add_liquidity for ${target.symbol}`);
      }
      // A failed swap quote must not silently turn a large deposit into the worse single-sided route.
      // Either side can be refused: a pool's reserves are not its fair price (a deposit into the
      // scarce coin of an off-balance pool pushes its price off market and is backrun).
      const inputReserve = poolState.balances[inputCoinIdx];
      if (
        swapQuoteFailed &&
        inputReserve > 0n &&
        (amountInBig * 10_000n) / inputReserve > UNQUOTED_DIRECT_MAX_RESERVE_SHARE_BPS
      ) {
        throw new Error(
          `Could not quote a balanced zap-in for ${target.symbol}; a single-sided deposit of this size would move the pool. Try again shortly or use a smaller amount.`,
        );
      }
      expectedLp = directLp;
      const minMint = calculateMinDy(expectedLp, totalSlippageBps);
      pushSafeApprove(actions, inputCoin, target.pool, params.amountIn);
      const lpRef = appendCurveAddLiquidityCall({
        actions,
        target,
        amount0: inputCoinIdx === 0 ? params.amountIn : "0",
        amount1: inputCoinIdx === 1 ? params.amountIn : "0",
        minMint,
        receiver: params.fromAddress,
        directInputPull: { token: inputCoin, amount: params.amountIn },
      });
      pushPostApproveCleanup(actions, inputCoin, target.pool);
      steps.push(
        createRouteStep({
          tokenAddress: inputCoin,
          outputTokenSymbol: target.kind === "lp" ? target.symbol : `${sym0}/${sym1}`,
          amount: amountInBig,
          action: "Add Liquidity",
          description: `to ${sym0}/${sym1} pool`,
          protocol: "Curve",
        }),
      );
      appendWrapGenericLpToTarget(actions, target, lpRef, params.fromAddress);
    } else {
      expectedLp = balancedLp;
      const minMint = calculateMinDy(expectedLp, totalSlippageBps);
      const swapIdx = pushAction(actions, {
        protocol: "enso",
        action: "route",
        args: {
          tokenIn: inputCoin,
          tokenOut: otherCoin,
          amountIn: sellAmt.toString(),
          slippage,
        },
      });
      steps.push(
        createRouteStep({
          tokenAddress: inputCoin,
          outputTokenSymbol: getTokenSymbol(otherCoin),
          amount: sellAmt,
          action: "Swap",
          description: `for ${getTokenSymbol(otherCoin)}`,
          protocol: "Enso",
        }),
      );

      let lpRef: BundleAmountRef;
      if (keepAmt > 0n) {
        lpRef = appendGenericBalancedAddLiquidity({
          actions,
          target,
          poolState,
          minMint,
          receiver: params.fromAddress,
          directInputPull: { token: inputCoin, amount: keepAmt.toString() },
        });
      } else {
        pushSafeApprove(actions, otherCoin, target.pool, ref(swapIdx));
        lpRef = appendCurveAddLiquidityCall({
          actions,
          target,
          amount0: otherIdx === 0 ? ref(swapIdx) : "0",
          amount1: otherIdx === 1 ? ref(swapIdx) : "0",
          minMint,
          receiver: params.fromAddress,
        });
        pushPostApproveCleanup(actions, otherCoin, target.pool);
      }

      steps.push(
        createRouteStep({
          tokenAddress: target.lpToken,
          tokenSymbol: target.kind === "lp" ? target.symbol : `${sym0}/${sym1}`,
          amount: expectedLp,
          action: "Add Liquidity",
          description:
            keepAmt > 0n
              ? `balanced ${sym0} + ${sym1}`
              : `to ${sym0}/${sym1} pool`,
          protocol: "Curve",
          legs:
            keepAmt > 0n && balancedAmounts
              ? genericDepositLegs(target, poolState, balancedAmounts)
              : undefined,
        }),
      );
      if (keepAmt > 0n && balancedAmounts) pushGenericLeftoverStep(steps, target, poolState, balancedAmounts);
      appendWrapGenericLpToTarget(actions, target, lpRef, params.fromAddress);
    }
  } else {
    // Arbitrary liquid input (ETH, USDC, WETH, etc.) -> quote both coins in parallel.
    const [full0Out, full1Out] = await Promise.all([
      estimateRouteOutput(params.fromAddress, params.inputToken, coin0, params.amountIn, slippage).then(BigInt),
      estimateRouteOutput(params.fromAddress, params.inputToken, coin1, params.amountIn, slippage).then(BigInt),
    ]);
    const coin1PerCoin0Scaled = (full1Out * CURVE_SCALE) / full0Out;
    const { forCoin0, forCoin1 } = calcGenericBalancedSplit(
      amountInBig,
      poolState.balances,
      coin1PerCoin0Scaled,
    );

    // The single-sided entry coin: the pool's heavy coin, unless the balanced split collapsed to one leg, in
    // which case it is the coin whose leg survived (the split prices the coins at market; the heavy coin comes
    // from the pool's own rates, and the two can disagree if a rate is wrong).
    const collapsed = forCoin0 === 0n || forCoin1 === 0n;
    const singleIdx: 0 | 1 = collapsed ? (forCoin0 === 0n ? 1 : 0) : heavierPoolCoinIndex(poolState);
    const heavySingleAmounts: [bigint, bigint] =
      singleIdx === 0 ? [full0Out, 0n] : [0n, full1Out];

    const [leg0Out, leg1Out, heavyOnlyLp, exactModel] = await Promise.all([
      forCoin0 > 0n
        ? estimateRouteOutput(params.fromAddress, params.inputToken, coin0, forCoin0.toString(), slippage).then(BigInt)
        : Promise.resolve(0n),
      forCoin1 > 0n
        ? estimateRouteOutput(params.fromAddress, params.inputToken, coin1, forCoin1.toString(), slippage).then(BigInt)
        : Promise.resolve(0n),
      quoteCurveAddLiquidity(target.pool, variant, heavySingleAmounts),
      readCurveExactPoolModel(target, poolState),
    ]);
    const balancedLp = await quoteCurveAddLiquidity(target.pool, variant, [leg0Out, leg1Out]);
    // How far the single-sided deposit would push the pool's price for the entry coin further from the market
    // price (the two swap quotes), where exact pool maths verified against the pool is available.
    const singleFullOut = singleIdx === 0 ? full0Out : full1Out;
    const otherFullOut = singleIdx === 0 ? full1Out : full0Out;
    const singleDxUnit = 10n ** BigInt(target.coinDecimals[singleIdx] ?? 18);
    let singleOvershootBps: bigint | null = null;
    if (exactModel && singleFullOut > 0n && otherFullOut > 0n) {
      try {
        singleOvershootBps = curveDepositDeviationIncreaseBps(
          exactModel,
          heavySingleAmounts,
          singleIdx,
          singleDxUnit,
          (singleDxUnit * otherFullOut) / singleFullOut,
        );
      } catch {
        singleOvershootBps = null;
      }
    }
    if (forCoin0 > 0n && forCoin1 > 0n && balancedLp <= 0n) {
      // The balanced deposit could not be priced: only continue single-sided into the heavy coin
      // when that deposit is a small share of the heavy coin's reserve.
      const heavyReserve = poolState.balances[singleIdx];
      const heavyAmount = singleIdx === 0 ? full0Out : full1Out;
      if (heavyReserve > 0n && (heavyAmount * 10_000n) / heavyReserve > UNQUOTED_DIRECT_MAX_RESERVE_SHARE_BPS) {
        throw new Error(
          `Could not quote a balanced zap-in for ${target.symbol}; a single-sided deposit of this size would move the pool. Try again shortly or use a smaller amount.`,
        );
      }
    }

    // Prefer single-sided heavy-coin entry when it matches or beats balanced within 10 bps
    // (saves a full Enso swap leg's gas).
    // A single-sided entry that would push the pool off the market price is refused while balanced costs at
    // most the guard's sacrifice bound.
    const useSingleHeavy =
      collapsed ||
      (heavyOnlyLp > 0n &&
        !selectYscvxCrvZapInMode({
          amountIn: amountInBig,
          directLp: heavyOnlyLp,
          balancedLp,
          balancedExtraGas: 0n,
          gasCostPerUnitYscvxCrv: null,
          directOvershootIncreaseBps: singleOvershootBps,
        }).useBalanced);

    if (useSingleHeavy && heavyOnlyLp > 0n) {
      const heavyCoin = target.coins[singleIdx];
      expectedLp = heavyOnlyLp;
      const minMint = calculateMinDy(expectedLp, totalSlippageBps);
      const swapIdx = pushAction(actions, {
        protocol: "enso",
        action: "route",
        args: {
          tokenIn: params.inputToken,
          tokenOut: heavyCoin,
          amountIn: params.amountIn,
          slippage,
        },
      });
      pushSafeApprove(actions, heavyCoin, target.pool, ref(swapIdx));
      const lpRef = appendCurveAddLiquidityCall({
        actions,
        target,
        amount0: singleIdx === 0 ? ref(swapIdx) : "0",
        amount1: singleIdx === 1 ? ref(swapIdx) : "0",
        minMint,
        receiver: params.fromAddress,
      });
      pushPostApproveCleanup(actions, heavyCoin, target.pool);
      steps.push(
        createRouteStep({
          tokenAddress: params.inputToken,
          tokenSymbol: inputSymbol,
          outputTokenSymbol: getTokenSymbol(heavyCoin),
          amount: amountInBig,
          action: "Swap",
          description: `for ${getTokenSymbol(heavyCoin)}`,
          protocol: "Enso",
        }),
        createRouteStep({
          tokenAddress: target.lpToken,
          tokenSymbol: target.kind === "lp" ? target.symbol : `${sym0}/${sym1}`,
          amount: expectedLp,
          action: "Add Liquidity",
          description: `to ${sym0}/${sym1} pool`,
          protocol: "Curve",
        }),
      );
      appendWrapGenericLpToTarget(actions, target, lpRef, params.fromAddress);
    } else {
      expectedLp = balancedLp;
      const minMint = calculateMinDy(expectedLp, totalSlippageBps);
      pushAction(actions, {
        protocol: "enso",
        action: "route",
        args: {
          tokenIn: params.inputToken,
          tokenOut: coin0,
          amountIn: forCoin0.toString(),
          slippage,
        },
      });
      pushAction(actions, {
        protocol: "enso",
        action: "route",
        args: {
          tokenIn: params.inputToken,
          tokenOut: coin1,
          amountIn: forCoin1.toString(),
          slippage,
        },
      });
      const lpRef = appendGenericBalancedAddLiquidity({
        actions,
        target,
        poolState,
        minMint,
        receiver: params.fromAddress,
      });
      steps.push(
        createRouteStep({
          tokenAddress: params.inputToken,
          tokenSymbol: inputSymbol,
          outputTokenSymbol: sym0,
          amount: forCoin0,
          action: "Swap",
          description: `for ${sym0}`,
          protocol: "Enso",
        }),
        createRouteStep({
          tokenAddress: params.inputToken,
          tokenSymbol: inputSymbol,
          outputTokenSymbol: sym1,
          amount: forCoin1,
          action: "Swap",
          description: `for ${sym1}`,
          protocol: "Enso",
        }),
        createRouteStep({
          tokenAddress: target.lpToken,
          tokenSymbol: target.kind === "lp" ? target.symbol : `${sym0}/${sym1}`,
          amount: expectedLp,
          action: "Add Liquidity",
          description: `balanced ${sym0} + ${sym1}`,
          protocol: "Curve",
          legs: genericDepositLegs(target, poolState, [leg0Out, leg1Out]),
        }),
      );
      pushGenericLeftoverStep(steps, target, poolState, [leg0Out, leg1Out]);
      appendWrapGenericLpToTarget(actions, target, lpRef, params.fromAddress);
    }
  }

  const expectedTargetOut = curveLpToTargetShares(expectedLp, targetPps);
  const lpSymbol = target.kind === "lp" ? target.symbol : `${sym0}/${sym1}`;
  const receiveDescription =
    target.kind === "erc4626" || target.kind === "yearn-v2" ? "vault shares" : "tokens";
  if (target.kind !== "lp") {
    steps.push(
      createRouteStep({
        tokenAddress: target.lpToken,
        tokenSymbol: lpSymbol,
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
 * Generalized heavy-side Zap Out from any canonical 2-coin Curve StableSwap
 * (NG or Legacy) LP or gauge/Stake DAO/Convex/Yearn wrapper into any token.
 */
export async function fetchCurveLpZapOutRoute(params: {
  fromAddress: string;
  inputToken: string;
  outputToken: string;
  amountIn: string;
  slippage?: string;
}): Promise<CustomBundleResponse> {
  if (typeof window !== "undefined") {
    return fetchEnsoIntent<CustomBundleResponse>({
      intent: "curveLpZapOut",
      fromAddress: params.fromAddress,
      inputToken: params.inputToken,
      outputToken: params.outputToken,
      amountIn: params.amountIn,
      slippage: params.slippage ?? "100",
      receiver: params.fromAddress,
    });
  }

  const source = await resolveVerifiedCurveLpTarget(params.inputToken);
  if (!source) {
    throw new Error(`Unsupported or unverified Curve LP source: ${params.inputToken}`);
  }
  if (source.pool.toLowerCase() === YSCVXCRV_LP.POOL.toLowerCase()) {
    return fetchYscvxCrvLpZapOutRoute(params);
  }
  if (!source.supportsBalancedZap || source.poolVariant === "unsupported" || source.coins.length !== 2) {
    throw new Error(`Curve LP zap-out is not supported for pool ${source.pool}`);
  }

  const slippageBps = validateSlippage(params.slippage);
  const slippage = String(slippageBps);
  const totalSlippageBps = getBufferedSlippageBps(slippageBps);
  const amountInBig = BigInt(params.amountIn);
  if (amountInBig <= 0n) {
    throw new Error("Input amount must be positive");
  }

  const [poolState, sourcePps] = await Promise.all([
    readCurveTwoCoinPoolState(source),
    readCurveTargetPricePerShare(source),
  ]);

  const expectedLp = curveTargetSharesToLp(amountInBig, sourcePps);
  const heavyIdx = heavierPoolCoinIndex(poolState);
  const expectedCoinOut = await quoteCurveWithdrawOneCoin(source.pool, expectedLp, heavyIdx);
  if (expectedCoinOut <= 0n) {
    throw new Error(`Failed to estimate Curve withdrawal output for ${source.symbol}`);
  }
  const minCoinOut = calculateMinDy(expectedCoinOut, totalSlippageBps);

  const heavyCoin = source.coins[heavyIdx];
  const outputLower = params.outputToken.toLowerCase();
  const outputIsHeavyCoin = outputLower === heavyCoin.toLowerCase();
  const outputSymbol = getTokenSymbol(params.outputToken);
  const heavySymbol = getTokenSymbol(heavyCoin);
  const isNg = source.poolVariant === "ng";

  const actions: EnsoBundleAction[] = [];
  const steps: RouteStep[] = [];

  const lpRef = appendUnwrapGenericTargetToLp(actions, source, params.amountIn);
  if (source.kind !== "lp") {
    const zapOutLpSymbol =
      source.coins.length === 2
        ? `${getTokenSymbol(source.coins[0])}/${getTokenSymbol(source.coins[1])}`
        : "Curve LP";
    steps.push(
      createRouteStep({
        tokenAddress: source.address,
        tokenSymbol: source.symbol,
        outputTokenSymbol: zapOutLpSymbol,
        amount: amountInBig,
        action: "Withdraw",
        description: `to ${zapOutLpSymbol}`,
        protocol: source.protocol,
      }),
    );
  }

  // Some separate-LP legacy pools pull LP via transferFrom during remove_liquidity_one_coin.
  if (source.lpToken.toLowerCase() !== source.pool.toLowerCase()) {
    pushSafeApprove(actions, source.lpToken, source.pool, lpRef);
  }

  const removeRecipient = outputIsHeavyCoin ? params.fromAddress : ENSO_SHORTCUTS;
  const removeCall = isNg
    ? {
        address: source.pool,
        method: "remove_liquidity_one_coin",
        abi: NG_REMOVE_LIQUIDITY_ONE_COIN_ABI,
        args: [lpRef, String(heavyIdx), minCoinOut, removeRecipient],
      }
    : {
        address: source.pool,
        method: "remove_liquidity_one_coin",
        abi: LEGACY_REMOVE_LIQUIDITY_ONE_COIN_ABI,
        args: [lpRef, String(heavyIdx), minCoinOut],
      };

  pushAction(
    actions,
    source.kind === "lp"
      ? rawCallConsumingInput(params.amountIn, source.lpToken, removeCall)
      : { protocol: "enso", action: "call", args: removeCall },
  );

  steps.push(
    createRouteStep({
      tokenAddress: source.lpToken,
      outputTokenSymbol: heavySymbol,
      amount: expectedLp,
      action: "Remove Liquidity",
      description: `for ${heavySymbol}`,
      protocol: "Curve",
    }),
  );

  let expectedFinalOut = expectedCoinOut;
  let finalProtocol = "Curve";

  if (outputIsHeavyCoin) {
    if (!isNg) {
      // Legacy remove_liquidity_one_coin delivers to ENSO_SHORTCUTS -> transfer to owner.
      appendTransferExecutorBalance(actions, heavyCoin, params.fromAddress);
    }
  } else if (isNativeETH(params.outputToken) && heavyCoin.toLowerCase() === WETH_ADDRESS.toLowerCase()) {
    // The pool's heavy coin is WETH and the user wants ETH: there is nothing to swap (a WETH -> WETH route
    // cannot be built). The withdrawal lands on the executor as WETH; unwrap that balance to ETH.
    const heldIdx = readExecutorBalance(actions, WETH_ADDRESS);
    pushAction(actions, {
      protocol: "wrapped-native",
      action: "redeem",
      args: {
        tokenIn: WETH_ADDRESS.toLowerCase(),
        tokenOut: ETH_ADDRESS,
        amountIn: ref(heldIdx),
        primaryAddress: WETH_ADDRESS.toLowerCase(),
      },
    });
    finalProtocol = "Curve";
  } else {
    // Report what the executed (restricted-aggregator) route is expected to fill; the floor below stays on
    // the standalone estimate. Both quotes depend on the same inputs, so they are fetched together.
    const finalLegQuote = await quoteDynamicFinalLeg({
      fromAddress: params.fromAddress,
      tokenIn: heavyCoin,
      tokenOut: isNativeETH(params.outputToken) ? WETH_ADDRESS : params.outputToken,
      amountIn: expectedCoinOut.toString(),
      slippage,
    });
    const standaloneOut = finalLegQuote.standaloneOut;
    expectedFinalOut = finalLegQuote.reportedOut;
    finalProtocol = "Enso";

    const balIdx = pushAction(actions, {
      protocol: "enso",
      action: "balance",
      args: { token: heavyCoin },
    });
    const routeIdx = pushAction(actions, {
      protocol: "enso",
      action: "route",
      args: {
        tokenIn: heavyCoin,
        tokenOut: params.outputToken,
        amountIn: ref(balIdx),
        slippage,
      },
    });
    appendETHUnwrapIfNeeded(actions, params.outputToken);
    appendDynamicRouteFloor(actions, routeIdx, standaloneOut, slippage);

    steps.push(
      createRouteStep({
        tokenAddress: heavyCoin,
        outputTokenSymbol: outputSymbol,
        amount: expectedCoinOut,
        action: "Swap",
        description: `for ${outputSymbol}`,
        protocol: "Enso",
      }),
    );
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
 * Generalized atomic 1:1 (or exact Yearn V2 PPS) migration between ANY
 * canonical Curve LP and its Curve Gauge / Stake DAO / Convex / Yearn V2
 * wrappers. Works for every Curve pool registered in MetaRegistry (including
 * 3-coin / CryptoSwap / ETH pools) with zero swaps and zero pool impact.
 */
export async function fetchCurveLpMigrateRoute(params: {
  fromAddress: string;
  inputToken: string;
  outputToken: string;
  amountIn: string;
  slippage?: string;
}): Promise<CustomBundleResponse> {
  if (typeof window !== "undefined") {
    return fetchEnsoIntent<CustomBundleResponse>({
      intent: "curveLpMigrate",
      fromAddress: params.fromAddress,
      inputToken: params.inputToken,
      outputToken: params.outputToken,
      amountIn: params.amountIn,
      slippage: params.slippage ?? "100",
      receiver: params.fromAddress,
    });
  }

  const [source, target] = await Promise.all([
    resolveVerifiedCurveLpTarget(params.inputToken),
    resolveVerifiedCurveLpTarget(params.outputToken),
  ]);
  if (!source || !target) {
    throw new Error("Both source and target must be verified Curve LP or gauge/vault tokens");
  }
  if (source.address.toLowerCase() === target.address.toLowerCase()) {
    throw new Error("Source and target tokens must be different");
  }
  if (source.lpToken.toLowerCase() !== target.lpToken.toLowerCase()) {
    throw new Error("Source and target must wrap the same Curve LP token");
  }

  if (source.pool.toLowerCase() === YSCVXCRV_LP.POOL.toLowerCase()) {
    return fetchYscvxCrvLpMigrateRoute(params);
  }

  const amountInBig = BigInt(params.amountIn);
  if (amountInBig <= 0n) {
    throw new Error("Input amount must be positive");
  }

  const [sourcePps, targetPps] = await Promise.all([
    readCurveTargetPricePerShare(source),
    readCurveTargetPricePerShare(target),
  ]);
  const expectedLp = curveTargetSharesToLp(amountInBig, sourcePps);
  const expectedOut = curveLpToTargetShares(expectedLp, targetPps);

  const actions: EnsoBundleAction[] = [];
  const steps: RouteStep[] = [];

  const migrateLpSymbol =
    source.kind === "lp"
      ? source.symbol
      : target.kind === "lp"
        ? target.symbol
        : target.coins.length === 2
          ? `${getTokenSymbol(target.coins[0])}/${getTokenSymbol(target.coins[1])}`
          : "Curve LP";

  if (source.kind === "lp") {
    if (target.kind === "curve-gauge") {
      pushSafeApprove(actions, target.lpToken, target.address, params.amountIn);
      pushAction(
        actions,
        rawCallConsumingInput(params.amountIn, target.lpToken, {
          address: target.address,
          method: "deposit",
          abi: CURVE_GAUGE_DEPOSIT_ABI,
          args: [params.amountIn, params.fromAddress],
        }),
      );
    } else if (target.kind === "erc4626") {
      pushSafeApprove(actions, target.lpToken, target.address, params.amountIn);
      pushAction(
        actions,
        rawCallConsumingInput(params.amountIn, target.lpToken, {
          address: target.address,
          method: "deposit",
          abi: ERC4626_DEPOSIT_ABI,
          args: [params.amountIn, params.fromAddress],
        }),
      );
    } else if (target.kind === "convex") {
      if (target.convexPid === undefined) {
        throw new Error(`Missing Convex pool id for ${target.address}`);
      }
      pushSafeApprove(actions, target.lpToken, CONVEX_BOOSTER, params.amountIn);
      pushAction(
        actions,
        rawCallConsumingInput(params.amountIn, target.lpToken, {
          address: CONVEX_BOOSTER,
          method: "deposit",
          abi: CONVEX_BOOSTER_DEPOSIT_ABI,
          args: [String(target.convexPid), params.amountIn, false],
        }),
      );
      appendTransferExecutorBalance(actions, target.address, params.fromAddress);
    } else if (target.kind === "yearn-v2") {
      pushSafeApprove(actions, target.lpToken, target.address, params.amountIn);
      pushAction(
        actions,
        rawCallConsumingInput(params.amountIn, target.lpToken, {
          address: target.address,
          method: "deposit",
          abi: YEARN_V2_DEPOSIT_ABI,
          args: [params.amountIn, params.fromAddress],
        }),
      );
    }
  } else {
    const lpRef = appendUnwrapGenericTargetToLp(actions, source, params.amountIn);
    steps.push(
      createRouteStep({
        tokenAddress: source.address,
        tokenSymbol: source.symbol,
        outputTokenSymbol: migrateLpSymbol,
        amount: amountInBig,
        action: "Withdraw",
        description: `to ${migrateLpSymbol}`,
        protocol: source.protocol,
      }),
    );

    if (target.kind === "lp") {
      appendTransferExecutorBalance(actions, target.lpToken, params.fromAddress);
    } else {
      appendWrapGenericLpToTarget(actions, target, lpRef, params.fromAddress);
    }
  }

  const migrateReceiveDescription =
    target.kind === "erc4626" || target.kind === "yearn-v2" ? "vault shares" : "tokens";
  if (target.kind !== "lp") {
    steps.push(
      createRouteStep({
        tokenAddress: target.lpToken,
        tokenSymbol: migrateLpSymbol,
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
