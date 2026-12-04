// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { USDC_ADDRESS } from "@/config/addresses";
import { TOKENS, YSCVXCRV_LP } from "@/config/vaults";
import { assertProtectedEnsoBundleActions } from "@/lib/enso-swap-protection";
import type { EnsoBundleAction } from "@/types/enso";
import {
  calcBalancedSplit,
  calcExpectedLpMint,
  calcExpectedWithdrawOneCoin,
  computeYscvxCrvLpUsdPrice,
  heavierCoinIndex,
  lpToTargetShares,
  SCALE,
  selectCrvToYscvxCrvSplit,
  targetSharesToLp,
  type YscvxCrvPoolState,
} from "@/lib/enso/yscvxcrv-lp-pool";
import {
  fetchYscvxCrvLpMigrateRoute,
  fetchYscvxCrvLpZapInRoute,
  fetchYscvxCrvLpZapOutRoute,
} from "@/lib/enso/yscvxcrv-lp-routes";

// Snapshot of the real Curve yscvxCRV/CRV StableSwap-NG pool (~3.8% CRV / ~96.2% yscvxCRV).
const REAL_POOL_STATE: YscvxCrvPoolState = {
  balances: [5265_858446860287548863n, 115368_998127219834536395n],
  rates: [1_000000000000000000n, 1_153856702584129160n],
  A: 50n,
  ampPrecise: 5000n,
  fee: 15_000_000n,
  offpegFeeMultiplier: 20_000_000_000n,
  adminFee: 5_000_000_000n,
  totalSupply: 122183_863943675824143193n,
  yscvxCrvAssetsPerShare: 1_153856856321063739n,
};

const USER = "0x1111111111111111111111111111111111111111";

const mocks = vi.hoisted(() => ({
  readYscvxCrvPoolState: vi.fn(),
  readTargetLpPricePerShare: vi.fn(),
  quoteMaverickCrvToYscvxCrvBatch: vi.fn(),
  quoteCurveCvxCrvToYscvxCrvBatch: vi.fn(),
  quoteCurveCvxCrvToCrv: vi.fn(),
  readGasCostPerUnitYscvxCrv: vi.fn(),
  estimateRouteOutput: vi.fn(),
  fetchDynamicInputEstimate: vi.fn(),
  fetchRestrictedDynamicInputEstimate: vi.fn(),
  fetchBundle: vi.fn(),
}));

vi.mock("@/lib/enso/yscvxcrv-lp-pool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/enso/yscvxcrv-lp-pool")>();
  return {
    ...actual,
    readYscvxCrvPoolState: mocks.readYscvxCrvPoolState,
    readTargetLpPricePerShare: mocks.readTargetLpPricePerShare,
    quoteMaverickCrvToYscvxCrvBatch: mocks.quoteMaverickCrvToYscvxCrvBatch,
    quoteCurveCvxCrvToYscvxCrvBatch: mocks.quoteCurveCvxCrvToYscvxCrvBatch,
    quoteCurveCvxCrvToCrv: mocks.quoteCurveCvxCrvToCrv,
    readGasCostPerUnitYscvxCrv: mocks.readGasCostPerUnitYscvxCrv,
  };
});

vi.mock("@/lib/enso/api", () => ({
  estimateRouteOutput: mocks.estimateRouteOutput,
  fetchDynamicInputEstimate: mocks.fetchDynamicInputEstimate,
  fetchRestrictedDynamicInputEstimate: mocks.fetchRestrictedDynamicInputEstimate,
  fetchBundle: mocks.fetchBundle,
}));

function makeBundleResponse(actions: EnsoBundleAction[]) {
  // Enforce the repo's real bundle swap-protection invariant on every test bundle.
  assertProtectedEnsoBundleActions(actions);
  return {
    tx: { to: "0xF75584eF6673aD213a685a1B58Cc0330B8eA22Cf", data: "0x1234", value: "0", from: USER },
    gas: "450000",
    amountsOut: {},
    route: [],
  };
}

describe("yscvxCRV/CRV LP pool math", () => {
  it("computes the Option B balanced split matching the live ~8.6% CRV / ~91.4% yscvxCRV pool ratio", () => {
    // 1 CRV -> ~2.0659 yscvxCRV at market (2.3838 cvxCRV / 1.1539 convertToAssets)
    const rate = 2_065900000000000000n;
    const amountIn = 1000n * SCALE;
    const { forCrv, forYscvxCrv } = calcBalancedSplit(amountIn, REAL_POOL_STATE.balances, rate);

    expect(forCrv + forYscvxCrv).toBe(amountIn);
    // ~8.62% CRV kept, ~91.38% converted to yscvxCRV
    const crvPct = Number((forCrv * 10_000n) / amountIn) / 100;
    expect(crvPct).toBeGreaterThan(8.4);
    expect(crvPct).toBeLessThan(8.8);

    // Verify Option B balanced deposit dramatically beats Enso's single-sided CRV deposit
    const ysFromBalanced = (forYscvxCrv * rate) / SCALE;
    const balancedLp = calcExpectedLpMint(REAL_POOL_STATE, forCrv, ysFromBalanced);
    const singleSidedCrvLp = calcExpectedLpMint(REAL_POOL_STATE, amountIn, 0n);

    expect(balancedLp).toBeGreaterThan((singleSidedCrvLp * 107n) / 100n); // >+7% more LP at 1k CRV
  });

  it("beats single-sided CRV deposit by >45% at 10,000 CRV", () => {
    const rate = 2_061500000000000000n;
    const amountIn = 10_000n * SCALE;
    const { forCrv, forYscvxCrv } = calcBalancedSplit(amountIn, REAL_POOL_STATE.balances, rate);
    const balancedLp = calcExpectedLpMint(REAL_POOL_STATE, forCrv, (forYscvxCrv * rate) / SCALE);
    const singleSidedCrvLp = calcExpectedLpMint(REAL_POOL_STATE, amountIn, 0n);

    expect(balancedLp).toBeGreaterThan((singleSidedCrvLp * 145n) / 100n);
  });

  it("selects Maverick V2 when it outperforms Enso/Curve baseline or improves a split by >5 bps", () => {
    const sell = 1000n * SCALE;
    const baseOut = 2000n * SCALE;

    // 100% Maverick wins on any strict improvement
    const fullMav = selectCrvToYscvxCrvSplit(sell, [
      { maverickPct: 0, maverickIn: 0n, maverickOut: 0n, ensoIn: sell, ensoOut: baseOut },
      { maverickPct: 100, maverickIn: sell, maverickOut: baseOut + 1n * SCALE, ensoIn: 0n, ensoOut: 0n },
    ]);
    expect(fullMav.maverickIn).toBe(sell);
    expect(fullMav.ensoIn).toBe(0n);

    // 25% Maverick split wins when it improves total by >5 bps (+10 bps here)
    const splitMav = selectCrvToYscvxCrvSplit(sell, [
      { maverickPct: 0, maverickIn: 0n, maverickOut: 0n, ensoIn: sell, ensoOut: baseOut },
      {
        maverickPct: 25,
        maverickIn: 250n * SCALE,
        maverickOut: 505n * SCALE,
        ensoIn: 750n * SCALE,
        ensoOut: 1500n * SCALE,
      },
    ]);
    expect(splitMav.maverickIn).toBe(250n * SCALE);
    expect(splitMav.ensoIn).toBe(750n * SCALE);

    // Tiny 1 bps split gain stays 100% Enso (doesn't add an extra swap call)
    const tinyGain = selectCrvToYscvxCrvSplit(sell, [
      { maverickPct: 0, maverickIn: 0n, maverickOut: 0n, ensoIn: sell, ensoOut: baseOut },
      {
        maverickPct: 25,
        maverickIn: 250n * SCALE,
        maverickOut: 500_200000000000000000n,
        ensoIn: 750n * SCALE,
        ensoOut: 1500n * SCALE,
      },
    ]);
    expect(tinyGain.maverickIn).toBe(0n);
    expect(tinyGain.ensoIn).toBe(sell);
  });

  it("factors live gas cost into Maverick routing and falls back cleanly when Maverick has no liquidity", () => {
    // At 2 gwei, 10,000 CRV/ETH, 2 yscvxCRV/CRV -> 1 gas unit ≈ 4e13 yscvxCRV wei
    // Extra split leg (~215k gas) costs ~8.6 yscvxCRV; 100% Maverick saves ~60k gas (~2.4 yscvxCRV).
    const gasPerUnit = 40_000_000_000_000n;

    // Small trade: +5 yscvxCRV gross gain from splitting does NOT cover ~8.6 yscvxCRV extra gas -> stays 100% Enso
    const smallSell = 100n * SCALE;
    const smallSplit = selectCrvToYscvxCrvSplit(
      smallSell,
      [
        { maverickPct: 0, maverickIn: 0n, maverickOut: 0n, ensoIn: smallSell, ensoOut: 200n * SCALE },
        {
          maverickPct: 25,
          maverickIn: 25n * SCALE,
          maverickOut: 55n * SCALE,
          maverickGasEstimate: 160_000n,
          ensoIn: 75n * SCALE,
          ensoOut: 150n * SCALE,
        },
      ],
      gasPerUnit,
    );
    expect(smallSplit.maverickIn).toBe(0n);
    expect(smallSplit.ensoIn).toBe(smallSell);

    // Large trade: +50 yscvxCRV gross gain easily beats ~8.6 yscvxCRV extra gas -> takes Maverick split
    const largeSell = 50_000n * SCALE;
    const largeSplit = selectCrvToYscvxCrvSplit(
      largeSell,
      [
        { maverickPct: 0, maverickIn: 0n, maverickOut: 0n, ensoIn: largeSell, ensoOut: 100_000n * SCALE },
        {
          maverickPct: 25,
          maverickIn: 12_500n * SCALE,
          maverickOut: 25_050n * SCALE,
          maverickGasEstimate: 160_000n,
          ensoIn: 37_500n * SCALE,
          ensoOut: 75_000n * SCALE,
        },
      ],
      gasPerUnit,
    );
    expect(largeSplit.maverickIn).toBe(12_500n * SCALE);

    // 100% Maverick saves ~60k gas (~2.4 yscvxCRV), so even -1 yscvxCRV gross beats Enso+vault net of gas
    const mavGasWin = selectCrvToYscvxCrvSplit(
      smallSell,
      [
        { maverickPct: 0, maverickIn: 0n, maverickOut: 0n, ensoIn: smallSell, ensoOut: 200n * SCALE },
        {
          maverickPct: 100,
          maverickIn: smallSell,
          maverickOut: 199n * SCALE,
          maverickGasEstimate: 160_000n,
          ensoIn: 0n,
          ensoOut: 0n,
        },
      ],
      gasPerUnit,
    );
    expect(mavGasWin.maverickIn).toBe(smallSell);

    // Maverick unavailable / zero liquidity (all 0n) -> cleanly picks 100% Enso+vault
    const mavDown = selectCrvToYscvxCrvSplit(
      largeSell,
      [
        { maverickPct: 0, maverickIn: 0n, maverickOut: 0n, ensoIn: largeSell, ensoOut: 100_000n * SCALE },
        { maverickPct: 25, maverickIn: 12_500n * SCALE, maverickOut: 0n, ensoIn: 37_500n * SCALE, ensoOut: 75_000n * SCALE },
        { maverickPct: 100, maverickIn: largeSell, maverickOut: 0n, ensoIn: 0n, ensoOut: 0n },
      ],
      gasPerUnit,
    );
    expect(mavDown.maverickIn).toBe(0n);
    expect(mavDown.ensoIn).toBe(largeSell);
  });

  it("identifies yscvxCRV as the heavy coin and computes accurate on-chain NAV USD price", () => {
    expect(heavierCoinIndex(REAL_POOL_STATE)).toBe(1);
    const lpUsd = computeYscvxCrvLpUsdPrice({
      state: REAL_POOL_STATE,
      crvUsd: 0.1728,
      cvxCrvUsd: 0.07258,
    });
    // Each LP ≈ 0.4994 CRV ≈ $0.0863
    expect(lpUsd).toBeGreaterThan(0.085);
    expect(lpUsd).toBeLessThan(0.088);

    // Yearn V2 shares scale by pricePerShare
    const yvPps = 1_050000000000000000n;
    const yvUsd = computeYscvxCrvLpUsdPrice({
      state: REAL_POOL_STATE,
      crvUsd: 0.1728,
      cvxCrvUsd: 0.07258,
      targetPps: yvPps,
    });
    expect(yvUsd).toBeCloseTo(lpUsd * 1.05, 6);
    expect(lpToTargetShares(105n * SCALE, yvPps)).toBe(100n * SCALE);
    expect(targetSharesToLp(100n * SCALE, yvPps)).toBe(105n * SCALE);
  });

  it("computes heavy-side withdrawal with near-zero slippage vs scarce CRV exit", () => {
    const lp = 1000n * SCALE;
    const ysOut = calcExpectedWithdrawOneCoin(REAL_POOL_STATE, lp, 1);
    const crvOut = calcExpectedWithdrawOneCoin(REAL_POOL_STATE, lp, 0);
    // 1000 LP -> ~1033 yscvxCRV (~499 CRV value) vs only ~475.3 CRV single-sided (~5% loss)
    expect(ysOut).toBeGreaterThan(1020n * SCALE);
    expect(crvOut).toBeLessThan(480n * SCALE);
  });
});

describe("yscvxCRV/CRV LP Option B bundle builders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readYscvxCrvPoolState.mockResolvedValue(REAL_POOL_STATE);
    mocks.readTargetLpPricePerShare.mockResolvedValue(SCALE);
    mocks.quoteMaverickCrvToYscvxCrvBatch.mockResolvedValue(
      [0, 1, 2, 3, 4, 5].map(() => ({ out: 0n, gasEstimate: 0n })),
    );
    mocks.quoteCurveCvxCrvToYscvxCrvBatch.mockResolvedValue([0n, 0n, 0n, 0n, 0n, 0n]);
    mocks.quoteCurveCvxCrvToCrv.mockImplementation(async (amt: bigint) =>
      (amt * 418_200000000000000n) / SCALE,
    );
    mocks.readGasCostPerUnitYscvxCrv.mockResolvedValue(null);
    mocks.estimateRouteOutput.mockImplementation(
      async (_from: string, tokenIn: string, tokenOut: string, amountIn: string) => {
        const amt = BigInt(amountIn);
        if (
          tokenIn.toLowerCase() === YSCVXCRV_LP.CRV.toLowerCase() &&
          tokenOut.toLowerCase() === TOKENS.CVXCRV.toLowerCase()
        ) {
          // 1 CRV -> 2.3837 cvxCRV
          return ((amt * 2_383700000000000000n) / SCALE).toString();
        }
        if (tokenIn.toLowerCase() === USDC_ADDRESS.toLowerCase()) {
          // 1 USDC (1e6) -> ~5.787 CRV or ~13.794 cvxCRV
          const scaleFactor = 10n ** 12n;
          if (tokenOut.toLowerCase() === YSCVXCRV_LP.CRV.toLowerCase()) {
            return ((amt * scaleFactor * 5_787000000000000000n) / SCALE).toString();
          }
          if (tokenOut.toLowerCase() === TOKENS.CVXCRV.toLowerCase()) {
            return ((amt * scaleFactor * 13_794000000000000000n) / SCALE).toString();
          }
        }
        return amt.toString();
      },
    );
    mocks.fetchDynamicInputEstimate.mockImplementation(
      async ({ amountIn }: { amountIn: string }) => ({
        amountOut: ((BigInt(amountIn) * 418_200000000000000n) / SCALE).toString(),
        priceImpact: 0.2,
        route: [],
      }),
    );
    mocks.fetchRestrictedDynamicInputEstimate.mockImplementation(
      async ({ amountIn }: { amountIn: string }) => ({
        amountOut: ((BigInt(amountIn) * 418_200000000000000n) / SCALE).toString(),
        priceImpact: 0.2,
        route: [],
      }),
    );
    mocks.fetchBundle.mockImplementation(
      async ({ actions }: { actions: EnsoBundleAction[] }) => makeBundleResponse(actions),
    );
  });

  it("builds a balanced CRV -> LP bundle with Enso CRV->cvxCRV, yscvxCRV deposit, CRV resets, and scarce-side cap", async () => {
    const amountIn = (1000n * SCALE).toString();
    const res = await fetchYscvxCrvLpZapInRoute({
      fromAddress: USER,
      inputToken: YSCVXCRV_LP.CRV,
      outputToken: YSCVXCRV_LP.POOL,
      amountIn,
      slippage: "100",
    });

    expect(mocks.fetchBundle).toHaveBeenCalledTimes(1);
    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };

    // Must NOT route directly into the Curve LP token
    const routeActions = actions.filter((a) => a.protocol === "enso" && a.action === "route");
    expect(routeActions).toHaveLength(1);
    expect(routeActions[0].args.tokenIn).toBe(YSCVXCRV_LP.CRV);
    expect(routeActions[0].args.tokenOut).toBe(TOKENS.CVXCRV);

    // Must deposit cvxCRV into ERC-4626 yscvxCRV
    expect(actions.some((a) => a.protocol === "erc4626" && a.action === "deposit")).toBe(true);

    // Must read live pool balances and cap CRV via math min before add_liquidity
    expect(actions.some((a) => a.protocol === "math" && a.action === "min")).toBe(true);

    // Must bracket CRV approval to Curve pool with 0-allowance resets
    const crvApproves = actions.filter(
      (a) =>
        a.protocol === "enso" &&
        a.action === "call" &&
        a.args.address === YSCVXCRV_LP.CRV &&
        a.args.method === "approve",
    );
    expect(crvApproves.length).toBeGreaterThanOrEqual(3);
    expect((crvApproves[0].args.args as unknown[])[1]).toBe("0");
    expect((crvApproves[crvApproves.length - 1].args.args as unknown[])[1]).toBe("0");

    // Total CRV pulled across route + add_liquidity must equal exact amountIn
    const addLiq = actions.find((a) => a.args.method === "add_liquidity")!;
    expect(BigInt(String(routeActions[0].args.amountIn)) + BigInt(String(addLiq.args.amountIn))).toBe(
      BigInt(amountIn),
    );

    // Output LP should be ~1,999 LP (well above 1,854 single-sided)
    const lpOut = BigInt(res.amountsOut[YSCVXCRV_LP.POOL.toLowerCase()]);
    expect(lpOut).toBeGreaterThan(1980n * SCALE);
  });

  it("splits CRV -> yscvxCRV through Maverick V2 when Maverick improves output", async () => {
    const amountIn = (1000n * SCALE).toString();
    // Simulate Maverick giving 2.20 yscvxCRV/CRV on the 25% slice (>Enso's ~2.066)
    mocks.quoteMaverickCrvToYscvxCrvBatch.mockImplementation(async (amts: bigint[]) =>
      amts.map((a, idx) =>
        idx === 2
          ? { out: (a * 2_200000000000000000n) / SCALE, gasEstimate: 140_000n }
          : { out: 0n, gasEstimate: 0n },
      ),
    );

    const res = await fetchYscvxCrvLpZapInRoute({
      fromAddress: USER,
      inputToken: YSCVXCRV_LP.CRV,
      outputToken: YSCVXCRV_LP.POOL,
      amountIn,
      slippage: "100",
    });

    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    const mavCall = actions.find(
      (a) => a.args.address === YSCVXCRV_LP.MAVERICK_ROUTER && a.args.method === "exactInputSingle",
    );
    expect(mavCall).toBeDefined();
    expect(res.routeInfo.protocols).toContain("Maverick");

    // Exact input accounting: maverickIn + ensoIn + crvKeep === amountIn
    const ensoRoute = actions.find((a) => a.protocol === "enso" && a.action === "route")!;
    const addLiq = actions.find((a) => a.args.method === "add_liquidity")!;
    const totalPulled =
      BigInt(String(mavCall!.args.amountIn)) +
      BigInt(String(ensoRoute.args.amountIn)) +
      BigInt(String(addLiq.args.amountIn));
    expect(totalPulled).toBe(BigInt(amountIn));
  });

  it("splits USDC into CRV + cvxCRV legs matching the pool ratio", async () => {
    const amountIn = (1000n * 10n ** 6n).toString();
    const res = await fetchYscvxCrvLpZapInRoute({
      fromAddress: USER,
      inputToken: USDC_ADDRESS,
      outputToken: YSCVXCRV_LP.POOL,
      amountIn,
      slippage: "100",
    });

    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    const routes = actions.filter((a) => a.protocol === "enso" && a.action === "route");
    expect(routes).toHaveLength(2);
    expect(
      BigInt(String(routes[0].args.amountIn)) + BigInt(String(routes[1].args.amountIn)),
    ).toBe(BigInt(amountIn));
    expect(BigInt(res.amountsOut[YSCVXCRV_LP.POOL.toLowerCase()])).toBeGreaterThan(0n);
  });

  it.each([
    ["Curve gauge", YSCVXCRV_LP.CURVE_GAUGE, "deposit", YSCVXCRV_LP.CURVE_GAUGE],
    ["Stake DAO vault", YSCVXCRV_LP.STAKEDAO_VAULT, "deposit", YSCVXCRV_LP.STAKEDAO_VAULT],
    ["Convex deposit token", YSCVXCRV_LP.CONVEX_TOKEN, "deposit", YSCVXCRV_LP.CONVEX_BOOSTER],
    ["Yearn V2 vault", YSCVXCRV_LP.YEARN_VAULT, "deposit", YSCVXCRV_LP.YEARN_VAULT],
  ])("wraps LP into %s (%s) inside the same balanced bundle", async (_label, targetAddr, method, callTarget) => {
    if (targetAddr === YSCVXCRV_LP.YEARN_VAULT) {
      mocks.readTargetLpPricePerShare.mockResolvedValue(1_050000000000000000n);
    }

    const res = await fetchYscvxCrvLpZapInRoute({
      fromAddress: USER,
      inputToken: YSCVXCRV_LP.CRV,
      outputToken: targetAddr,
      amountIn: (1000n * SCALE).toString(),
      slippage: "100",
    });

    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    const wrapCall = actions.find(
      (a) => a.args.address === callTarget && a.args.method === method,
    );
    expect(wrapCall).toBeDefined();

    // Convex must transfer cvxyscvxCRVLP using a dynamic balance ref (never literal amount)
    if (targetAddr === YSCVXCRV_LP.CONVEX_TOKEN) {
      const transfer = actions.find(
        (a) => a.protocol === "erc20" && a.action === "transfer" && a.args.token === targetAddr,
      );
      expect(transfer).toBeDefined();
      expect(typeof transfer!.args.amount).toBe("object");
    }

    const out = BigInt(res.amountsOut[targetAddr.toLowerCase()]);
    expect(out).toBeGreaterThan(1800n * SCALE);
  });

  it("exits via heavy yscvxCRV side on Zap Out from Stake DAO vault to CRV without Enso route", async () => {
    const res = await fetchYscvxCrvLpZapOutRoute({
      fromAddress: USER,
      inputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
      outputToken: YSCVXCRV_LP.CRV,
      amountIn: (1000n * SCALE).toString(),
      slippage: "100",
    });

    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    // Unwraps Stake DAO via ERC-4626 redeem
    expect(
      actions.some(
        (a) =>
          a.protocol === "erc4626" &&
          a.action === "redeem" &&
          a.args.tokenIn === YSCVXCRV_LP.STAKEDAO_VAULT,
      ),
    ).toBe(true);
    // Removes liquidity single-sided as coin 1 (yscvxCRV), NOT coin 0 (scarce CRV)
    const removeCall = actions.find((a) => a.args.method === "remove_liquidity_one_coin")!;
    expect((removeCall.args.args as unknown[])[1]).toBe("1");
    // Direct Curve cvxCRV/CRV exchange (no Enso route hop needed for CRV exit)
    expect(
      actions.some(
        (a) => a.args.address === YSCVXCRV_LP.CURVE_CVXCRV_POOL && a.args.method === "exchange",
      ),
    ).toBe(true);
    expect(BigInt(res.amountsOut[YSCVXCRV_LP.CRV.toLowerCase()])).toBeGreaterThan(450n * SCALE);
  });

  it("reports the restricted quote for the Enso leg of a USDC exit and keeps the route floor on the standalone estimate", async () => {
    mocks.fetchDynamicInputEstimate.mockResolvedValue({ amountOut: "100000000", priceImpact: 0.2, route: [] });
    mocks.fetchRestrictedDynamicInputEstimate.mockResolvedValue({ amountOut: "98500000", priceImpact: 0.2, route: [] });
    const res = await fetchYscvxCrvLpZapOutRoute({
      fromAddress: USER,
      inputToken: YSCVXCRV_LP.YEARN_VAULT,
      outputToken: USDC_ADDRESS,
      amountIn: (1000n * SCALE).toString(),
      slippage: "50",
    });
    expect(res.amountsOut[USDC_ADDRESS.toLowerCase()]).toBe("98500000");
    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    expect(actions.find((a) => a.protocol === "enso" && a.action === "minamountout")!.args.minAmountOut).toBe("95000000");
  });

  it("exits from Yearn V2 vault to USDC via heavy yscvxCRV -> Curve CRV bridge -> Enso route", async () => {
    const res = await fetchYscvxCrvLpZapOutRoute({
      fromAddress: USER,
      inputToken: YSCVXCRV_LP.YEARN_VAULT,
      outputToken: USDC_ADDRESS,
      amountIn: (1000n * SCALE).toString(),
      slippage: "100",
    });

    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    // Uses enso.balance(CRV) before enso.route so unknown wrapper sources compile cleanly
    expect(actions.some((a) => a.protocol === "enso" && a.action === "balance" && a.args.token === YSCVXCRV_LP.CRV)).toBe(true);
    expect(actions.some((a) => a.protocol === "enso" && a.action === "minamountout")).toBe(true);
    expect(BigInt(res.amountsOut[USDC_ADDRESS.toLowerCase()])).toBeGreaterThan(0n);
  });

  it("migrates 1:1 between Curve LP and gauges/vaults with zero swaps", async () => {
    const amountIn = (500n * SCALE).toString();
    const res = await fetchYscvxCrvLpMigrateRoute({
      fromAddress: USER,
      inputToken: YSCVXCRV_LP.CURVE_GAUGE,
      outputToken: YSCVXCRV_LP.CONVEX_TOKEN,
      amountIn,
      slippage: "100",
    });

    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    expect(actions.some((a) => a.protocol === "enso" && a.action === "route")).toBe(false);
    expect(
      actions.some(
        (a) => a.args.address === YSCVXCRV_LP.CURVE_GAUGE && a.args.method === "withdraw",
      ),
    ).toBe(true);
    expect(
      actions.some(
        (a) => a.args.address === YSCVXCRV_LP.CONVEX_BOOSTER && a.args.method === "deposit",
      ),
    ).toBe(true);
    expect(res.amountsOut[YSCVXCRV_LP.CONVEX_TOKEN.toLowerCase()]).toBe(amountIn);
  });

  it("emits LP as the deposit input step and clean vault shares receive step on LP -> Stake DAO", async () => {
    const amountIn = (361n * SCALE).toString();
    const res = await fetchYscvxCrvLpMigrateRoute({
      fromAddress: USER,
      inputToken: YSCVXCRV_LP.POOL,
      outputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
      amountIn,
      slippage: "100",
    });

    expect(res.routeInfo.steps).toHaveLength(2);
    expect(res.routeInfo.steps?.[0]).toMatchObject({
      tokenSymbol: "yscvxCRV/CRV",
      action: "Deposit",
      description: "into sd-yscvxCRVLP-vault",
      protocol: "Stake DAO",
    });
    expect(res.routeInfo.steps?.[1]).toMatchObject({
      tokenSymbol: "sd-yscvxCRVLP-vault",
      action: "Receive",
      description: "vault shares",
      protocol: "Stake DAO",
    });
  });

  it("balances large yscvxCRV zap-in via Curve cvxCRV/CRV bridge when it beats single-sided deposit", async () => {
    const amountIn = 165_151n * SCALE;
    const directLp = calcExpectedLpMint(REAL_POOL_STATE, 0n, amountIn);
    const res = await fetchYscvxCrvLpZapInRoute({
      fromAddress: USER,
      inputToken: YSCVXCRV_LP.YSCVXCRV,
      outputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
      amountIn: amountIn.toString(),
      slippage: "100",
    });

    const outLp = BigInt(res.amountsOut[YSCVXCRV_LP.STAKEDAO_VAULT.toLowerCase()]);
    expect(outLp).toBeGreaterThan((directLp * 104n) / 100n);
    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    expect(
      actions.some((a) => a.protocol === "erc4626" && a.action === "redeem"),
    ).toBe(true);
    expect(
      actions.some(
        (a) => a.args.address === YSCVXCRV_LP.CURVE_CVXCRV_POOL && a.args.method === "exchange",
      ),
    ).toBe(true);

    // The balanced add_liquidity step carries the per-coin deposit breakdown for the UI.
    const addStep = res.routeInfo.steps.find((s) => s.action === "Add Liquidity")!;
    expect(addStep).toBeDefined();
    expect(addStep.legs).toHaveLength(2);
    expect(addStep.legs!.map((leg) => leg.tokenAddress?.toLowerCase())).toEqual([
      YSCVXCRV_LP.CRV.toLowerCase(),
      YSCVXCRV_LP.YSCVXCRV.toLowerCase(),
    ]);
    const [crvLeg, ysLeg] = addStep.legs!;
    expect(BigInt(crvLeg.rawAmount!)).toBeGreaterThan(0n);
    expect(BigInt(ysLeg.rawAmount!)).toBeGreaterThan(0n);
    expect(crvLeg.shareBps! + ysLeg.shareBps!).toBe(10_000);
    // CRV is the scarce side of this pool, so it is a small share of the deposit.
    expect(crvLeg.shareBps!).toBeLessThan(1_000);
  });

  it("refines large yscvxCRV balanced split under nonlinear Curve slippage so CRV matches exact pool ratio", async () => {
    // Realistic nonlinear Curve cvxCRV -> CRV quote: larger trades suffer steeper slippage
    // (~1.5% worse at 190k cvxCRV than at ~16.5k cvxCRV).
    mocks.quoteCurveCvxCrvToCrv.mockImplementation(async (amt: bigint) => {
      const baseRate = 418_200000000000000n; // 0.4182 CRV / cvxCRV at small size
      const impactBps = (amt * 150n) / (190_000n * SCALE); // up to ~150 bps at 190k cvxCRV
      const effRate = (baseRate * (10_000n - impactBps)) / 10_000n;
      return (amt * effRate) / SCALE;
    });

    const amountIn = 165_151n * SCALE;
    const res = await fetchYscvxCrvLpZapInRoute({
      fromAddress: USER,
      inputToken: YSCVXCRV_LP.YSCVXCRV,
      outputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
      amountIn: amountIn.toString(),
      slippage: "100",
    });

    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    const redeemAction = actions.find((a) => a.protocol === "erc4626" && a.action === "redeem")!;
    const forCrv = BigInt(String(redeemAction.args.amountIn));
    const forYs = amountIn - forCrv;

    // Actual CRV produced by the swap leg must match pool's bal0/bal1 ratio within 5 bps
    // (eliminating the ~123 CRV / $21 excess sweep caused by 100%-size probing).
    const redeemCvx = (forCrv * REAL_POOL_STATE.yscvxCrvAssetsPerShare) / SCALE;
    const actualCrvOut = await mocks.quoteCurveCvxCrvToCrv(redeemCvx);
    const targetCrv = (forYs * REAL_POOL_STATE.balances[0]) / REAL_POOL_STATE.balances[1];
    const diff = actualCrvOut > targetCrv ? actualCrvOut - targetCrv : targetCrv - actualCrvOut;
    expect(diff * 2_000n).toBeLessThanOrEqual(targetCrv);

    // Output LP must reflect the capped deposit amounts accurately.
    const outLp = BigInt(res.amountsOut[YSCVXCRV_LP.STAKEDAO_VAULT.toLowerCase()]);
    expect(outLp).toBeGreaterThan(155_000n * SCALE);
  });

  async function zapInYscvxCrv(amount: bigint) {
    await fetchYscvxCrvLpZapInRoute({
      fromAddress: USER,
      inputToken: YSCVXCRV_LP.YSCVXCRV,
      outputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
      amountIn: amount.toString(),
      slippage: "100",
    });
    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    return actions;
  }
  const hasRedeem = (actions: EnsoBundleAction[]) =>
    actions.some((a) => a.protocol === "erc4626" && a.action === "redeem");
  const hasMaverickSwap = (actions: EnsoBundleAction[]) =>
    actions.some((a) => a.args.address === YSCVXCRV_LP.MAVERICK_ROUTER && a.args.method === "exactInputSingle");

  it("keeps a small yscvxCRV zap-in single-sided when it does not push the pool bid off the market price", async () => {
    const actions = await zapInYscvxCrv(1_000n * SCALE);
    expect(hasRedeem(actions)).toBe(false);
    const addLiq = actions.find((a) => a.args.method === "add_liquidity")!;
    expect((addLiq.args.args as unknown[])[0]).toEqual(["0", (1_000n * SCALE).toString()]);
  });

  it("forces the balanced route for a large yscvxCRV zap-in when gas makes the extra legs cost more than the LP gain, up to the bound", async () => {
    // ~0.6% of the deposit in extra gas: the net-of-gas score alone would pick single-sided.
    mocks.readGasCostPerUnitYscvxCrv.mockResolvedValue(100_000_000_000_000n);
    expect(hasRedeem(await zapInYscvxCrv(10_000n * SCALE))).toBe(true);
  });

  it("does not force the balanced route when its extra gas exceeds the sacrifice bound", async () => {
    // ~6% of the deposit in extra gas.
    mocks.readGasCostPerUnitYscvxCrv.mockResolvedValue(1_000_000_000_000_000n);
    const actions = await zapInYscvxCrv(10_000n * SCALE);
    expect(hasRedeem(actions)).toBe(false);
    expect(hasMaverickSwap(actions)).toBe(false);
  });

  it("picks the zap-in CRV-leg venue net of gas: Maverick wins despite a lower gross quote", async () => {
    // Curve pays ~0.4825 CRV per yscvxCRV in this fixture; Maverick 0.4815 (0.2% lower) but ~400k gas cheaper.
    mocks.quoteMaverickCrvToYscvxCrvBatch.mockImplementation(async (amts: bigint[]) =>
      amts.map((a) => ({ out: (a * 481_500000000000000n) / SCALE, gasEstimate: 150_000n })),
    );
    mocks.readGasCostPerUnitYscvxCrv.mockResolvedValue(null);
    const grossOnly = await zapInYscvxCrv(10_000n * SCALE);
    expect(hasRedeem(grossOnly)).toBe(true);

    mocks.fetchBundle.mockClear();
    mocks.readGasCostPerUnitYscvxCrv.mockResolvedValue(10_000_000_000_000n);
    const netOfGas = await zapInYscvxCrv(10_000n * SCALE);
    expect(hasMaverickSwap(netOfGas)).toBe(true);
    expect(hasRedeem(netOfGas)).toBe(false);
  });

  it("refuses a large zap-in when the CRV-leg quotes fail after a good probe", async () => {
    mocks.quoteCurveCvxCrvToCrv.mockResolvedValueOnce(2_000n * SCALE).mockResolvedValue(0n);
    await expect(zapInYscvxCrv(50_000n * SCALE)).rejects.toThrow(/Could not quote a balanced/);
  });

  it("refuses a large cvxCRV zap-in when the exchange quote fails after a good probe", async () => {
    mocks.quoteCurveCvxCrvToCrv.mockResolvedValueOnce(2_000n * SCALE).mockResolvedValue(0n);
    await expect(
      fetchYscvxCrvLpZapInRoute({
        fromAddress: USER,
        inputToken: TOKENS.CVXCRV,
        outputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
        amountIn: (60_000n * SCALE).toString(),
        slippage: "100",
      }),
    ).rejects.toThrow(/Could not quote a balanced/);
  });

  it("goes single-sided on a moderately large zap-in when gas outweighs the LP gain and the pool stays near market", async () => {
    mocks.readGasCostPerUnitYscvxCrv.mockResolvedValue(1_000_000_000_000_000n);
    const actions = await zapInYscvxCrv(2_000n * SCALE);
    expect(hasRedeem(actions)).toBe(false);
    expect(hasMaverickSwap(actions)).toBe(false);
  });

  it("sells the yscvxCRV slice through Maverick when its quote beats redeem + Curve and gas is live", async () => {
    mocks.readGasCostPerUnitYscvxCrv.mockResolvedValue(1_000_000_000_000n);
    mocks.quoteMaverickCrvToYscvxCrvBatch.mockImplementation(async (amts: bigint[]) =>
      amts.map((a) => ({ out: (a * 485_000000000000000n) / SCALE, gasEstimate: 150_000n })),
    );
    const actions = await zapInYscvxCrv(10_000n * SCALE);
    expect(hasMaverickSwap(actions)).toBe(true);
    expect(hasRedeem(actions)).toBe(false);
  });

  it("refuses a large single-sided yscvxCRV zap-in when the balanced route cannot be quoted", async () => {
    mocks.quoteCurveCvxCrvToCrv.mockResolvedValue(0n);
    await expect(zapInYscvxCrv(50_000n * SCALE)).rejects.toThrow(/Could not quote a balanced/);
    expect(mocks.fetchBundle).not.toHaveBeenCalled();
  });

  it("still builds a small single-sided yscvxCRV zap-in when the balanced route cannot be quoted", async () => {
    mocks.quoteCurveCvxCrvToCrv.mockResolvedValue(0n);
    const actions = await zapInYscvxCrv(1_000n * SCALE);
    expect(hasRedeem(actions)).toBe(false);
    const addLiq = actions.find((a) => a.args.method === "add_liquidity")!;
    expect((addLiq.args.args as unknown[])[0]).toEqual(["0", (1_000n * SCALE).toString()]);
  });

  it("refuses a large cvxCRV zap-in when the cvxCRV -> CRV leg cannot be quoted, but allows a small one", async () => {
    mocks.quoteCurveCvxCrvToCrv.mockResolvedValue(0n);
    await expect(
      fetchYscvxCrvLpZapInRoute({
        fromAddress: USER,
        inputToken: TOKENS.CVXCRV,
        outputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
        amountIn: (60_000n * SCALE).toString(),
        slippage: "100",
      }),
    ).rejects.toThrow(/Could not quote a balanced/);

    mocks.fetchBundle.mockClear();
    await fetchYscvxCrvLpZapInRoute({
      fromAddress: USER,
      inputToken: TOKENS.CVXCRV,
      outputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
      amountIn: (1_000n * SCALE).toString(),
      slippage: "100",
    });
    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    expect(actions.some((a) => a.args.method === "exchange")).toBe(false);
  });

  it("measures the cvxCRV guard in yscvxCRV units: 2,500 cvxCRV (about 2,170 yscvxCRV) stays single-sided", async () => {
    // Guard overshoot is ~187 bps in yscvxCRV units but ~216 bps if the cvxCRV amount were used by mistake;
    // gas makes the balanced route cost more than it gains, so only a wrongly tripped guard would force it.
    mocks.readGasCostPerUnitYscvxCrv.mockResolvedValue(100_000_000_000_000n);
    await fetchYscvxCrvLpZapInRoute({
      fromAddress: USER,
      inputToken: TOKENS.CVXCRV,
      outputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
      amountIn: (2_500n * SCALE).toString(),
      slippage: "100",
    });
    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    expect(actions.some((x) => x.args.method === "exchange")).toBe(false);
  });

  it("keeps a small cvxCRV zap-in single-sided and forces balanced for a large one at ordinary gas", async () => {
    mocks.readGasCostPerUnitYscvxCrv.mockResolvedValue(100_000_000_000_000n);
    const run = async (amount: bigint) => {
      mocks.fetchBundle.mockClear();
      await fetchYscvxCrvLpZapInRoute({
        fromAddress: USER,
        inputToken: TOKENS.CVXCRV,
        outputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
        amountIn: amount.toString(),
        slippage: "100",
      });
      return (mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] }).actions;
    };
    const hasExchange = (a: EnsoBundleAction[]) => a.some((x) => x.args.method === "exchange");
    expect(hasExchange(await run(2_000n * SCALE))).toBe(false);
    expect(hasExchange(await run(12_000n * SCALE))).toBe(true);
  });

  it("exits to CRV through Maverick when Curve's higher gross output is smaller than its extra gas", async () => {
    // Curve path pays ~0.4826 CRV per yscvxCRV in this fixture; Maverick quotes 0.2% less.
    mocks.readGasCostPerUnitYscvxCrv.mockResolvedValue(10_000_000_000_000n);
    mocks.quoteMaverickCrvToYscvxCrvBatch.mockImplementation(async (amts: bigint[]) =>
      amts.map((a) => ({ out: (a * 481_000000000000000n) / SCALE, gasEstimate: 150_000n })),
    );
    await fetchYscvxCrvLpZapOutRoute({
      fromAddress: USER,
      inputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
      outputToken: YSCVXCRV_LP.CRV,
      amountIn: (1000n * SCALE).toString(),
      slippage: "100",
    });
    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    expect(actions.some((a) => a.args.address === YSCVXCRV_LP.MAVERICK_ROUTER && a.args.method === "exactInputSingle")).toBe(true);
    expect(actions.some((a) => a.args.method === "exchange")).toBe(false);
  });

  it("keeps the Curve exit when Maverick is lower and gas pricing is unavailable", async () => {
    mocks.readGasCostPerUnitYscvxCrv.mockResolvedValue(null);
    mocks.quoteMaverickCrvToYscvxCrvBatch.mockImplementation(async (amts: bigint[]) =>
      amts.map((a) => ({ out: (a * 481_000000000000000n) / SCALE, gasEstimate: 150_000n })),
    );
    await fetchYscvxCrvLpZapOutRoute({
      fromAddress: USER,
      inputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
      outputToken: YSCVXCRV_LP.CRV,
      amountIn: (1000n * SCALE).toString(),
      slippage: "100",
    });
    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    expect(actions.some((a) => a.args.method === "exchange")).toBe(true);
  });

  it.each([
    ["yscvxCRV", YSCVXCRV_LP.YSCVXCRV],
    ["cvxCRV", TOKENS.CVXCRV],
  ])("builds a single-sided %s zap-in when the balanced split collapses (the pool holds almost no CRV)", async (_label, inputToken) => {
    // CRV is under 0.25% of the pool's value, so the balanced route would be the same single-sided deposit.
    mocks.readYscvxCrvPoolState.mockResolvedValue({
      ...REAL_POOL_STATE,
      balances: [1n * SCALE, 200_000n * SCALE],
      totalSupply: 100_000n * SCALE,
    });
    await fetchYscvxCrvLpZapInRoute({
      fromAddress: USER,
      inputToken,
      outputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
      amountIn: (10_000n * SCALE).toString(),
      slippage: "100",
    });
    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    expect(actions.some((a) => a.args.method === "add_liquidity")).toBe(true);
    expect(actions.some((a) => a.args.method === "exchange" || (a.protocol === "erc4626" && a.action === "redeem"))).toBe(false);
  });

  it("refuses a collapsed single-sided CRV zap-in that would push the pool's yscvxCRV bid off market", async () => {
    // A CRV-heavy pool: the balanced split keeps all the CRV, so the zap-in is a single-sided CRV deposit.
    mocks.readYscvxCrvPoolState.mockResolvedValue({
      ...REAL_POOL_STATE,
      balances: [100_000n * SCALE, 100n * SCALE],
      totalSupply: 100_000n * SCALE,
    });
    await expect(
      fetchYscvxCrvLpZapInRoute({
        fromAddress: USER,
        inputToken: YSCVXCRV_LP.CRV,
        outputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
        amountIn: (10_000n * SCALE).toString(),
        slippage: "100",
      }),
    ).rejects.toThrow(/further from market/);
    expect(mocks.fetchBundle).not.toHaveBeenCalled();
  });

  it("refines large cvxCRV balanced split under nonlinear Curve slippage so CRV matches exact pool ratio", async () => {
    mocks.quoteCurveCvxCrvToCrv.mockImplementation(async (amt: bigint) => {
      const baseRate = 418_200000000000000n;
      const impactBps = (amt * 150n) / (190_000n * SCALE);
      const effRate = (baseRate * (10_000n - impactBps)) / 10_000n;
      return (amt * effRate) / SCALE;
    });

    const amountIn = 190_000n * SCALE;
    await fetchYscvxCrvLpZapInRoute({
      fromAddress: USER,
      inputToken: TOKENS.CVXCRV,
      outputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
      amountIn: amountIn.toString(),
      slippage: "100",
    });

    const { actions } = mocks.fetchBundle.mock.calls[0][0] as { actions: EnsoBundleAction[] };
    const exchangeAction = actions.find(
      (a) => a.args.address === YSCVXCRV_LP.CURVE_CVXCRV_POOL && a.args.method === "exchange",
    )!;
    const forCrv = BigInt(String((exchangeAction.args.args as unknown[])[2]));
    const forYsCvx = amountIn - forCrv;
    const ysOut = (forYsCvx * SCALE) / REAL_POOL_STATE.yscvxCrvAssetsPerShare;
    const actualCrvOut = await mocks.quoteCurveCvxCrvToCrv(forCrv);
    const targetCrv = (ysOut * REAL_POOL_STATE.balances[0]) / REAL_POOL_STATE.balances[1];
    const diff = actualCrvOut > targetCrv ? actualCrvOut - targetCrv : targetCrv - actualCrvOut;
    expect(diff * 2_000n).toBeLessThanOrEqual(targetCrv);
  });
});
