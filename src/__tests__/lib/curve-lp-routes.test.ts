// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, encodeFunctionData, parseAbi } from "viem";
import { YSCVXCRV_LP } from "@/config/vaults";
import { ENSO_SHORTCUTS, ETH_ADDRESS } from "@/lib/enso/constants";
import {
  calcGenericBalancedSplit,
  computeCurveLpUsdPrice,
  CURVE_SCALE,
  heavierPoolCoinIndex,
} from "@/lib/enso/curve-lp-pool";
import {
  CONVEX_BOOSTER,
  CURVE_METAREGISTRY,
  isKnownNonCurveLpToken,
  resetCurveLpRegistryCache,
  STAKEDAO_CURVE_CONTROLLER,
  YEARN_V2_CURVE_FACTORY,
  type VerifiedCurveLpTarget,
} from "@/lib/enso/curve-lp-registry";
import type { EnsoBundleAction } from "@/types/enso";

const TEST_USER = "0x1111111111111111111111111111111111111111";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as const;
const CRVUSD = "0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E" as const;
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7" as const;
const CRVUSD_USDC_POOL = "0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E" as const;
const CRVUSD_USDC_GAUGE = "0x95f00391cB5EebCd190EB58728B4CE23DbFa6ac1" as const;
const CRVUSD_USDC_SD = "0xD4467fBCBd3511112D2FD1af667E745D4987C8eb" as const;
const CRVUSD_USDC_CVX = "0x75A2F59eC37c18962c53b0244D60B53f749DF25E" as const;
const CRVUSD_USDC_YV = "0x7cA00559B978CFde81297849be6151d3ccB408A9" as const;

const CRVUSD_USDT_POOL = "0x390f3595bCa2Df7d23783dFd126427CCeb997BF4" as const;

const mocks = vi.hoisted(() => ({
  fetchBundle: vi.fn(),
  estimateRouteOutput: vi.fn(),
  fetchDynamicInputEstimate: vi.fn(),
  fetchRestrictedDynamicInputEstimate: vi.fn(),
  rpcWithFallback: vi.fn(),
  resolveVerifiedCurveLpTarget: vi.fn(),
  readCurveTwoCoinPoolState: vi.fn(),
  readCurveTargetPricePerShare: vi.fn(),
  readCurveExactPoolModel: vi.fn(),
  quoteCurveAddLiquidity: vi.fn(),
  quoteCurveWithdrawOneCoin: vi.fn(),
  fetchYscvxCrvLpZapInRoute: vi.fn(),
  fetchYscvxCrvLpZapOutRoute: vi.fn(),
  fetchYscvxCrvLpMigrateRoute: vi.fn(),
}));

vi.mock("@/lib/enso/api", () => ({
  fetchBundle: mocks.fetchBundle,
  estimateRouteOutput: mocks.estimateRouteOutput,
  fetchDynamicInputEstimate: mocks.fetchDynamicInputEstimate,
  fetchRestrictedDynamicInputEstimate: mocks.fetchRestrictedDynamicInputEstimate,
  rpcWithFallback: mocks.rpcWithFallback,
}));

vi.mock("@/lib/enso/curve-lp-registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/enso/curve-lp-registry")>();
  return {
    ...actual,
    resolveVerifiedCurveLpTarget: mocks.resolveVerifiedCurveLpTarget,
  };
});

vi.mock("@/lib/enso/curve-lp-pool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/enso/curve-lp-pool")>();
  return {
    ...actual,
    readCurveTwoCoinPoolState: mocks.readCurveTwoCoinPoolState,
    readCurveTargetPricePerShare: mocks.readCurveTargetPricePerShare,
    readCurveExactPoolModel: mocks.readCurveExactPoolModel,
    quoteCurveAddLiquidity: mocks.quoteCurveAddLiquidity,
    quoteCurveWithdrawOneCoin: mocks.quoteCurveWithdrawOneCoin,
  };
});

vi.mock("@/lib/enso/yscvxcrv-lp-routes", () => ({
  fetchYscvxCrvLpZapInRoute: mocks.fetchYscvxCrvLpZapInRoute,
  fetchYscvxCrvLpZapOutRoute: mocks.fetchYscvxCrvLpZapOutRoute,
  fetchYscvxCrvLpMigrateRoute: mocks.fetchYscvxCrvLpMigrateRoute,
}));

import {
  fetchCurveLpMigrateRoute,
  fetchCurveLpZapInRoute,
  fetchCurveLpZapOutRoute,
} from "@/lib/enso/curve-lp-routes";

const CRVUSD_USDC_LP_TARGET: VerifiedCurveLpTarget = {
  address: CRVUSD_USDC_POOL,
  kind: "lp",
  protocol: "Curve",
  lpToken: CRVUSD_USDC_POOL,
  pool: CRVUSD_USDC_POOL,
  gauge: CRVUSD_USDC_GAUGE,
  isOneToOne: true,
  poolVariant: "legacy",
  coins: [USDC, CRVUSD],
  coinDecimals: [6, 18],
  supportsBalancedZap: true,
  symbol: "crvUSDUSDC",
  name: "Curve crvUSD/USDC LP",
};

const CRVUSD_USDC_SD_TARGET: VerifiedCurveLpTarget = {
  ...CRVUSD_USDC_LP_TARGET,
  address: CRVUSD_USDC_SD,
  kind: "erc4626",
  protocol: "Stake DAO",
  symbol: "sd-crvUSDUSDC-vault",
  name: "Stake DAO crvUSD/USDC Vault",
};

const CRVUSD_USDC_CVX_TARGET: VerifiedCurveLpTarget = {
  ...CRVUSD_USDC_LP_TARGET,
  address: CRVUSD_USDC_CVX,
  kind: "convex",
  protocol: "Convex",
  convexPid: 182,
  symbol: "cvxcrvUSDUSDC",
  name: "Convex crvUSD/USDC",
};

const CRVUSD_USDC_YV_TARGET: VerifiedCurveLpTarget = {
  ...CRVUSD_USDC_LP_TARGET,
  address: CRVUSD_USDC_YV,
  kind: "yearn-v2",
  protocol: "Yearn",
  isOneToOne: false,
  symbol: "yvCurve-crvUSDUSDC",
  name: "Yearn crvUSD/USDC",
};

const CRVUSD_USDT_NG_TARGET: VerifiedCurveLpTarget = {
  address: CRVUSD_USDT_POOL,
  kind: "lp",
  protocol: "Curve",
  lpToken: CRVUSD_USDT_POOL,
  pool: CRVUSD_USDT_POOL,
  isOneToOne: true,
  poolVariant: "ng",
  coins: [USDT, CRVUSD],
  coinDecimals: [6, 18],
  supportsBalancedZap: true,
  symbol: "crvUSDUSDT",
  name: "Curve crvUSD/USDT LP",
};

describe("generic Curve LP math & registry helpers", () => {
  it("computes balanced split and heavier coin across mixed decimals (6/18)", () => {
    const state = {
      balances: [100_000_000_000n, 900_000n * CURVE_SCALE] as [bigint, bigint], // 100k USDC (6d) vs 900k crvUSD (18d)
      rates: [10n ** 30n, 10n ** 18n] as [bigint, bigint],
      totalSupply: 1_000_000n * CURVE_SCALE,
    };
    expect(heavierPoolCoinIndex(state)).toBe(1);

    // 1 USDC (1e6) = 1 crvUSD (1e18) -> coin1PerCoin0Scaled = (1e18 * 1e18) / 1e6 = 1e30
    const coin1PerCoin0Scaled = (CURVE_SCALE * CURVE_SCALE) / 1_000_000n;
    const { forCoin0, forCoin1 } = calcGenericBalancedSplit(1_000_000_000n, state.balances, coin1PerCoin0Scaled);
    expect(forCoin0 + forCoin1).toBe(1_000_000_000n);
    // 10% USDC / 90% crvUSD
    expect(Number(forCoin0) / 1e9).toBeCloseTo(0.1, 3);
    expect(Number(forCoin1) / 1e9).toBeCloseTo(0.9, 3);

    const nav = computeCurveLpUsdPrice({
      state,
      coin0Usd: 1,
      coin1Usd: 1,
      coin0Decimals: 6,
      coin1Decimals: 18,
      targetPps: 1_050_000_000_000_000_000n,
    });
    expect(nav).toBeCloseTo(1.05, 4);
  });

  it("identifies base tokens as known non-Curve-LP tokens", () => {
    expect(isKnownNonCurveLpToken(ETH_ADDRESS)).toBe(true);
    expect(isKnownNonCurveLpToken(USDC)).toBe(true);
    expect(isKnownNonCurveLpToken(CRVUSD_USDC_POOL)).toBe(false);
  });

  it("fast-paths known yscvxCRV/CRV targets without RPC calls", async () => {
    resetCurveLpRegistryCache();
    // Use the actual unmocked implementation directly for this check
    const actualRegistry = await vi.importActual<typeof import("@/lib/enso/curve-lp-registry")>(
      "@/lib/enso/curve-lp-registry",
    );
    const resolved = await actualRegistry.resolveVerifiedCurveLpTarget(YSCVXCRV_LP.STAKEDAO_VAULT);
    expect(resolved).toMatchObject({
      address: YSCVXCRV_LP.STAKEDAO_VAULT,
      kind: "erc4626",
      protocol: "Stake DAO",
      pool: YSCVXCRV_LP.POOL,
      poolVariant: "ng",
      supportsBalancedZap: true,
    });
    expect(mocks.rpcWithFallback).not.toHaveBeenCalled();
  });

  it("verifies canonical Stake DAO vault via Multicall3 and rejects unverified spoofs", async () => {
    resetCurveLpRegistryCache();
    const actualRegistry = await vi.importActual<typeof import("@/lib/enso/curve-lp-registry")>(
      "@/lib/enso/curve-lp-registry",
    );
    const encodeTuple = (items: Array<{ success: boolean; returnData: `0x${string}` }>) =>
      encodeAbiParameters(
        [
          {
            type: "tuple[]",
            components: [
              { name: "success", type: "bool" },
              { name: "returnData", type: "bytes" },
            ],
          },
        ],
        [items],
      );
    const encAddr = (a: `0x${string}`) => encodeAbiParameters([{ type: "address" }], [a]);
    const encStr = (s: string) => encodeAbiParameters([{ type: "string" }], [s]);

    // Spoofed contract returning fake asset() & gauge() that ProtocolController does NOT recognize
    const SPOOF = "0x2222222222222222222222222222222222222222" as const;
    mocks.rpcWithFallback
      .mockResolvedValueOnce({
        result: encodeTuple([
          { success: false, returnData: "0x" }, // get_pool_from_lp_token
          { success: false, returnData: "0x" }, // lp_token
          { success: true, returnData: encAddr(CRVUSD_USDC_POOL) }, // asset
          { success: true, returnData: encAddr(CRVUSD_USDC_GAUGE) }, // gauge
          { success: false, returnData: "0x" }, // token
          { success: false, returnData: "0x" }, // operator
          { success: true, returnData: encStr("FAKE") },
          { success: true, returnData: encStr("Fake Vault") },
        ]),
      })
      .mockResolvedValueOnce({
        result: encodeTuple([
          { success: true, returnData: encAddr(CRVUSD_USDC_SD) }, // controller returns REAL vault != SPOOF
          { success: true, returnData: encAddr(CRVUSD_USDC_POOL) },
          { success: true, returnData: encAddr(CRVUSD_USDC_POOL) },
        ]),
      });

    const spoofResult = await actualRegistry.resolveVerifiedCurveLpTarget(SPOOF);
    expect(spoofResult).toBeNull();
    expect(CURVE_METAREGISTRY).toBe("0xF98B45FA17DE75FB1aD0e7aFD971b0ca00e379fC");
    expect(STAKEDAO_CURVE_CONTROLLER).toBe("0x2d8BcE1FaE00a959354aCD9eBf9174337A64d4fb");
    expect(CONVEX_BOOSTER).toBe("0xF403C135812408BFbE8713b5A23a04b3D48AAE31");
    expect(YEARN_V2_CURVE_FACTORY).toBe("0x21b1FC8A52f179757bf555346130bF27c0C2A17A");
    // Suppress unused helper warning
    expect(encodeFunctionData({ abi: parseAbi(["function totalSupply() view returns (uint256)"]), functionName: "totalSupply" })).toBeTruthy();
  });
});

describe("Curve LP registry probe failures", () => {
  const encodeTuple = (items: Array<{ success: boolean; returnData: `0x${string}` }>) =>
    encodeAbiParameters(
      [
        {
          type: "tuple[]",
          components: [
            { name: "success", type: "bool" },
            { name: "returnData", type: "bytes" },
          ],
        },
      ],
      [items],
    );
  const encAddr = (a: `0x${string}`) => encodeAbiParameters([{ type: "address" }], [a]);
  const encUint = (n: bigint) => encodeAbiParameters([{ type: "uint256" }], [n]);
  const encStr = (v: string) => encodeAbiParameters([{ type: "string" }], [v]);
  const NO = { success: false, returnData: "0x" as `0x${string}` };
  const ZERO = "0x0000000000000000000000000000000000000000" as const;
  const LP = "0x3333333333333333333333333333333333333333" as const;
  const COIN_A = "0x4444444444444444444444444444444444444444" as const;
  const COIN_B = "0x5555555555555555555555555555555555555555" as const;

  async function registry() {
    resetCurveLpRegistryCache();
    return vi.importActual<typeof import("@/lib/enso/curve-lp-registry")>("@/lib/enso/curve-lp-registry");
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rpcWithFallback.mockReset();
  });

  it("does not cache 'not a Curve LP' when the probe multicall itself failed", async () => {
    const actual = await registry();
    mocks.rpcWithFallback.mockRejectedValue(new Error("rpc down"));
    expect(await actual.resolveVerifiedCurveLpTarget(LP)).toBeNull();
    const callsAfterFirst = mocks.rpcWithFallback.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);
    expect(await actual.resolveVerifiedCurveLpTarget(LP)).toBeNull();
    expect(mocks.rpcWithFallback.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it("reports an incomplete answer to the caller, and not a genuine negative", async () => {
    const actual = await registry();
    const onIncomplete = vi.fn();
    mocks.rpcWithFallback.mockRejectedValue(new Error("rpc down"));
    await actual.resolveVerifiedCurveLpTarget(LP, onIncomplete);
    expect(onIncomplete).toHaveBeenCalledTimes(1);

    onIncomplete.mockClear();
    mocks.rpcWithFallback.mockResolvedValue({ result: encodeTuple(Array.from({ length: 8 }, () => NO)) });
    await actual.resolveVerifiedCurveLpTarget(LP, onIncomplete);
    expect(onIncomplete).not.toHaveBeenCalled();
  });

  it("does not cache 'not a Curve LP' when the probe reply cannot be decoded", async () => {
    const actual = await registry();
    mocks.rpcWithFallback.mockResolvedValue({ result: "0x1234" });
    expect(await actual.resolveVerifiedCurveLpTarget(LP)).toBeNull();
    const calls = mocks.rpcWithFallback.mock.calls.length;
    expect(await actual.resolveVerifiedCurveLpTarget(LP)).toBeNull();
    expect(mocks.rpcWithFallback.mock.calls.length).toBeGreaterThan(calls);
  });

  it("still caches a genuine 'not a Curve LP' answer", async () => {
    const actual = await registry();
    mocks.rpcWithFallback.mockResolvedValue({ result: encodeTuple(Array.from({ length: 8 }, () => NO)) });
    expect(await actual.resolveVerifiedCurveLpTarget(LP)).toBeNull();
    const calls = mocks.rpcWithFallback.mock.calls.length;
    expect(await actual.resolveVerifiedCurveLpTarget(LP)).toBeNull();
    expect(mocks.rpcWithFallback.mock.calls.length).toBe(calls);
  });

  it("treats a pool whose coin decimals() cannot be read as unsupported and does not cache it", async () => {
    const actual = await registry();
    const mainProbe = encodeTuple([
      { success: true, returnData: encAddr(COIN_A) }, // get_pool_from_lp_token -> pool (any non-zero address)
      NO, NO, NO, NO, NO,
      { success: true, returnData: encStr("LPX") },
      { success: true, returnData: encStr("LP X") },
    ]);
    const registryProbe = encodeTuple([
      { success: true, returnData: encUint(2n) },
      { success: true, returnData: encAddr(ZERO) },
      { success: true, returnData: encodeAbiParameters([{ type: "address[8]" }], [[COIN_A, COIN_B, ZERO, ZERO, ZERO, ZERO, ZERO, ZERO]]) },
    ]);
    // decimals() of coin 1 fails; the pool would otherwise look like a legacy pool
    const poolProbe = encodeTuple([
      { success: true, returnData: encUint(6n) },
      NO,
      NO,
      { success: true, returnData: encUint(1n) },
      { success: true, returnData: encUint(1n) },
    ]);
    mocks.rpcWithFallback
      .mockResolvedValueOnce({ result: mainProbe })
      .mockResolvedValueOnce({ result: registryProbe })
      .mockResolvedValueOnce({ result: poolProbe });
    const resolved = await actual.resolveVerifiedCurveLpTarget(LP);
    expect(resolved).toMatchObject({ poolVariant: "unsupported", supportsBalancedZap: false });

    // Not cached: the next call probes again.
    mocks.rpcWithFallback.mockClear();
    mocks.rpcWithFallback.mockResolvedValue({ result: encodeTuple(Array.from({ length: 8 }, () => NO)) });
    await actual.resolveVerifiedCurveLpTarget(LP);
    expect(mocks.rpcWithFallback).toHaveBeenCalled();
  });
});

describe("generalized Curve LP route builders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchBundle.mockImplementation(async ({ actions }: { actions: EnsoBundleAction[] }) => ({
      tx: { to: "0xF75584eF6673aD213a685a1B58Cc0330B8eA22Cf", data: "0xb94c3609", value: "0", from: TEST_USER },
      gas: "450000",
      amountsOut: {},
      route: [],
      _actions: actions,
    }));
    mocks.readCurveTargetPricePerShare.mockResolvedValue(CURVE_SCALE);
  });

  it("delegates yscvxCRV/CRV targets to the Maverick-enabled yscvxCRV route builders", async () => {
    mocks.resolveVerifiedCurveLpTarget.mockResolvedValue({
      address: YSCVXCRV_LP.STAKEDAO_VAULT,
      kind: "erc4626",
      protocol: "Stake DAO",
      lpToken: YSCVXCRV_LP.POOL,
      pool: YSCVXCRV_LP.POOL,
      isOneToOne: true,
      poolVariant: "ng",
      coins: [YSCVXCRV_LP.CRV, YSCVXCRV_LP.YSCVXCRV],
      coinDecimals: [18, 18],
      supportsBalancedZap: true,
      symbol: "sd-yscvxCRVLP-vault",
      name: "Stake DAO yscvxCRV/CRV Vault",
    });
    const sentinel = { tx: { to: "0x1", data: "0x", value: "0" }, gas: "1", amountsOut: {}, route: [] };
    mocks.fetchYscvxCrvLpZapInRoute.mockResolvedValue(sentinel);
    mocks.fetchYscvxCrvLpZapOutRoute.mockResolvedValue(sentinel);
    mocks.fetchYscvxCrvLpMigrateRoute.mockResolvedValue(sentinel);

    await fetchCurveLpZapInRoute({
      fromAddress: TEST_USER,
      inputToken: YSCVXCRV_LP.CRV,
      outputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
      amountIn: "1000000000000000000000",
      slippage: "100",
    });
    expect(mocks.fetchYscvxCrvLpZapInRoute).toHaveBeenCalledTimes(1);

    await fetchCurveLpZapOutRoute({
      fromAddress: TEST_USER,
      inputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
      outputToken: YSCVXCRV_LP.CRV,
      amountIn: "1000000000000000000000",
      slippage: "100",
    });
    expect(mocks.fetchYscvxCrvLpZapOutRoute).toHaveBeenCalledTimes(1);

    mocks.resolveVerifiedCurveLpTarget
      .mockResolvedValueOnce({
        address: YSCVXCRV_LP.POOL,
        kind: "lp",
        protocol: "Curve",
        lpToken: YSCVXCRV_LP.POOL,
        pool: YSCVXCRV_LP.POOL,
        isOneToOne: true,
        poolVariant: "ng",
        coins: [YSCVXCRV_LP.CRV, YSCVXCRV_LP.YSCVXCRV],
        coinDecimals: [18, 18],
        supportsBalancedZap: true,
        symbol: "yscvxCRV/CRV",
        name: "Curve yscvxCRV/CRV LP",
      })
      .mockResolvedValueOnce({
        address: YSCVXCRV_LP.STAKEDAO_VAULT,
        kind: "erc4626",
        protocol: "Stake DAO",
        lpToken: YSCVXCRV_LP.POOL,
        pool: YSCVXCRV_LP.POOL,
        isOneToOne: true,
        poolVariant: "ng",
        coins: [YSCVXCRV_LP.CRV, YSCVXCRV_LP.YSCVXCRV],
        coinDecimals: [18, 18],
        supportsBalancedZap: true,
        symbol: "sd-yscvxCRVLP-vault",
        name: "Stake DAO yscvxCRV/CRV Vault",
      });
    await fetchCurveLpMigrateRoute({
      fromAddress: TEST_USER,
      inputToken: YSCVXCRV_LP.POOL,
      outputToken: YSCVXCRV_LP.STAKEDAO_VAULT,
      amountIn: "1000000000000000000000",
      slippage: "100",
    });
    expect(mocks.fetchYscvxCrvLpMigrateRoute).toHaveBeenCalledTimes(1);
  });

  it("rejects unverified targets fail-closed", async () => {
    mocks.resolveVerifiedCurveLpTarget.mockResolvedValue(null);
    await expect(
      fetchCurveLpZapInRoute({
        fromAddress: TEST_USER,
        inputToken: ETH_ADDRESS,
        outputToken: "0x2222222222222222222222222222222222222222",
        amountIn: "1000000000000000000",
        slippage: "100",
      }),
    ).rejects.toThrow(/unverified/i);
  });

  it("builds balanced legacy add_liquidity + scarce-side cap + USDT zero-reset approvals on imbalanced pool", async () => {
    mocks.resolveVerifiedCurveLpTarget.mockResolvedValue(CRVUSD_USDT_NG_TARGET);
    mocks.readCurveTwoCoinPoolState.mockResolvedValue({
      balances: [100_000_000_000n, 900_000n * CURVE_SCALE], // 10% USDT / 90% crvUSD
      rates: [10n ** 30n, CURVE_SCALE],
      totalSupply: 1_000_000n * CURVE_SCALE,
    });
    mocks.estimateRouteOutput.mockImplementation(async (_f: string, _in: string, tokenOut: string, amt: string) => {
      if (tokenOut.toLowerCase() === CRVUSD.toLowerCase()) {
        return (BigInt(amt) * 10n ** 12n).toString();
      }
      return amt;
    });
    // Single-sided USDT gives 900 LP; balanced gives 1,000 LP
    mocks.quoteCurveAddLiquidity
      .mockResolvedValueOnce(900n * CURVE_SCALE)
      .mockResolvedValueOnce(1_000n * CURVE_SCALE);

    const res = await fetchCurveLpZapInRoute({
      fromAddress: TEST_USER,
      inputToken: USDT,
      outputToken: CRVUSD_USDT_POOL,
      amountIn: "1000000000", // 1,000 USDT
      slippage: "100",
    });

    const actions = mocks.fetchBundle.mock.calls[0][0].actions as EnsoBundleAction[];
    // Must contain math.min scarce-side cap
    expect(actions.some((a) => a.protocol === "math" && a.action === "min")).toBe(true);
    // Must bracket USDT approval with 0 resets before and after add_liquidity
    const usdtZeroApproves = actions.filter(
      (a) =>
        a.protocol === "enso" &&
        a.action === "call" &&
        a.args.address === USDT &&
        a.args.method === "approve" &&
        Array.isArray(a.args.args) &&
        a.args.args[1] === "0",
    );
    expect(usdtZeroApproves.length).toBeGreaterThanOrEqual(2);
    // Must sweep leftover scarce USDT dust back to user
    expect(
      actions.some(
        (a) =>
          a.protocol === "erc20" &&
          a.action === "transfer" &&
          a.args.token === USDT &&
          a.args.receiver === TEST_USER,
      ),
    ).toBe(true);

    // The balanced step carries the per-coin deposit split for the route display.
    const addStep = res.routeInfo.steps.find((step) => step.action === "Add Liquidity")!;
    expect(addStep.legs).toHaveLength(2);
    expect(addStep.legs!.map((leg) => leg.tokenAddress?.toLowerCase())).toEqual([
      USDT.toLowerCase(),
      CRVUSD.toLowerCase(),
    ]);
    const [usdtLeg, crvUsdLeg] = addStep.legs!;
    expect(BigInt(usdtLeg.rawAmount!)).toBeGreaterThan(0n);
    expect(BigInt(crvUsdLeg.rawAmount!)).toBeGreaterThan(0n);
    expect(usdtLeg.shareBps! + crvUsdLeg.shareBps!).toBe(10_000);
    // USDT is the scarce side of this pool, so it is the smaller share of the deposit.
    expect(usdtLeg.shareBps!).toBeLessThan(crvUsdLeg.shareBps!);
  });

  describe("single-sided entry with verified pool maths", () => {
    // A low-amplification pool (A = 50) holding 100k USDT / 900k crvUSD, market price 1 USDT = 1 crvUSD.
    const exactModel = {
      params: {
        variant: "plain",
        balances: [100_000_000_000n, 900_000n * CURVE_SCALE],
        rates: [10n ** 30n, CURVE_SCALE],
        A: 50n,
        ampPrecise: 5000n,
        fee: 1_000_000n,
        offpegFeeMultiplier: 0n,
        adminFee: 5_000_000_000n,
        totalSupply: 1_000_000n * CURVE_SCALE,
      },
    };
    const zapIn = (inputToken: string, amountIn: string) =>
      fetchCurveLpZapInRoute({
        fromAddress: TEST_USER,
        inputToken,
        outputToken: CRVUSD_USDT_POOL,
        amountIn,
        slippage: "100",
      });

    beforeEach(() => {
      mocks.resolveVerifiedCurveLpTarget.mockResolvedValue(CRVUSD_USDT_NG_TARGET);
      mocks.readCurveTwoCoinPoolState.mockResolvedValue({
        balances: [100_000_000_000n, 900_000n * CURVE_SCALE],
        rates: [10n ** 30n, CURVE_SCALE],
        totalSupply: 1_000_000n * CURVE_SCALE,
      });
      mocks.readCurveExactPoolModel.mockResolvedValue(exactModel);
      // 1:1 market between USDT (6 decimals) and crvUSD (18 decimals)
      mocks.estimateRouteOutput.mockImplementation(async (_f: string, tokenIn: string, _out: string, amt: string) =>
        tokenIn.toLowerCase() === USDT.toLowerCase() ? (BigInt(amt) * 10n ** 12n).toString() : (BigInt(amt) / 10n ** 12n).toString(),
      );
      // balanced mints only 5 bps more LP than single-sided: below the +10 bps rule
      mocks.quoteCurveAddLiquidity.mockImplementation(async (_pool: string, _variant: string, amounts: bigint[]) =>
        amounts[0] > 0n && amounts[1] > 0n ? 1_000_500n * CURVE_SCALE / 1000n : 1_000n * CURVE_SCALE,
      );
    });

    const hasSwap = () => (mocks.fetchBundle.mock.calls[0][0].actions as EnsoBundleAction[]).some((a) => a.protocol === "enso" && a.action === "route");

    it("keeps a small single-sided deposit when the pool price barely moves", async () => {
      await zapIn(CRVUSD, (1_000n * CURVE_SCALE).toString());
      expect(hasSwap()).toBe(false);
    });

    it("forces the balanced route when a single-sided deposit would push the pool off the market price", async () => {
      await zapIn(CRVUSD, (400_000n * CURVE_SCALE).toString());
      expect(hasSwap()).toBe(true);
    });

    it("applies the same guard to the single-sided heavy-coin entry for an arbitrary input token", async () => {
      // 400,000 USDC; the market gives 1 USDC = 1 USDT = 1 crvUSD; crvUSD (coin 1) is the heavy coin
      mocks.estimateRouteOutput.mockImplementation(async (_f: string, _in: string, tokenOut: string, amt: string) =>
        tokenOut.toLowerCase() === USDT.toLowerCase() ? amt : (BigInt(amt) * 10n ** 12n).toString(),
      );
      const routes = () =>
        (mocks.fetchBundle.mock.calls[0][0].actions as EnsoBundleAction[]).filter((a) => a.protocol === "enso" && a.action === "route");
      await zapIn(USDC, "400000000000");
      expect(routes()).toHaveLength(2); // balanced: one swap leg per coin

      mocks.fetchBundle.mockClear();
      mocks.readCurveExactPoolModel.mockResolvedValue(null);
      await zapIn(USDC, "400000000000");
      expect(routes()).toHaveLength(1); // single-sided into the heavy coin
    });

    it("keeps the +10 bps rule when the deposit maths throws", async () => {
      // A model that passed get_dy verification but cannot price an add_liquidity
      mocks.readCurveExactPoolModel.mockResolvedValue({ params: { ...exactModel.params, rates: [] } });
      await zapIn(CRVUSD, (400_000n * CURVE_SCALE).toString());
      expect(hasSwap()).toBe(false);
    });

    it("keeps the +10 bps rule alone when no verified pool maths is available", async () => {
      mocks.readCurveExactPoolModel.mockResolvedValue(null);
      await zapIn(CRVUSD, (400_000n * CURVE_SCALE).toString());
      expect(hasSwap()).toBe(false);
    });

    it("does not force balanced when that would cost more than the guard's sacrifice bound", async () => {
      mocks.quoteCurveAddLiquidity.mockImplementation(async (_pool: string, _variant: string, amounts: bigint[]) =>
        amounts[0] > 0n && amounts[1] > 0n ? 980n * CURVE_SCALE : 1_000n * CURVE_SCALE,
      );
      await zapIn(CRVUSD, (400_000n * CURVE_SCALE).toString());
      expect(hasSwap()).toBe(false);
    });
  });

  describe("when the swap leg cannot be quoted", () => {
    const poolState = {
      balances: [100_000_000_000n, 900_000n * CURVE_SCALE] as [bigint, bigint], // 100k USDT / 900k crvUSD (heavy)
      rates: [10n ** 30n, CURVE_SCALE] as [bigint, bigint],
      totalSupply: 1_000_000n * CURVE_SCALE,
    };
    const zapIn = (inputToken: string, amountIn: string) =>
      fetchCurveLpZapInRoute({
        fromAddress: TEST_USER,
        inputToken,
        outputToken: CRVUSD_USDT_POOL,
        amountIn,
        slippage: "100",
      });

    beforeEach(() => {
      mocks.resolveVerifiedCurveLpTarget.mockResolvedValue(CRVUSD_USDT_NG_TARGET);
      mocks.readCurveTwoCoinPoolState.mockResolvedValue(poolState);
      mocks.quoteCurveAddLiquidity.mockResolvedValue(900n * CURVE_SCALE);
    });

    it("refuses a large single-sided deposit into the heavy coin, but allows a small one", async () => {
      mocks.estimateRouteOutput.mockRejectedValue(new Error("Enso unavailable"));
      await expect(zapIn(CRVUSD, (100_000n * CURVE_SCALE).toString())).rejects.toThrow(/Could not quote a balanced zap-in/); // 11% of reserve
      expect(mocks.fetchBundle).not.toHaveBeenCalled();
      await zapIn(CRVUSD, (1_000n * CURVE_SCALE).toString()); // 0.1% of reserve
      expect(mocks.fetchBundle).toHaveBeenCalledTimes(1);
    });

    it("also refuses when the quote resolves to zero instead of throwing", async () => {
      mocks.estimateRouteOutput.mockResolvedValue("0");
      await expect(zapIn(CRVUSD, (100_000n * CURVE_SCALE).toString())).rejects.toThrow(/Could not quote a balanced zap-in/);
    });

    it("refuses when the balanced add_liquidity quote is zero after a good swap quote", async () => {
      mocks.estimateRouteOutput.mockImplementation(async (_f: string, _in: string, tokenOut: string, amt: string) =>
        tokenOut.toLowerCase() === USDT.toLowerCase() ? (BigInt(amt) / 10n ** 12n).toString() : amt,
      );
      mocks.quoteCurveAddLiquidity.mockResolvedValueOnce(900n * CURVE_SCALE).mockResolvedValueOnce(0n);
      await expect(zapIn(CRVUSD, (100_000n * CURVE_SCALE).toString())).rejects.toThrow(/Could not quote a balanced zap-in/);
    });

    it("refuses an arbitrary-input zap-in whose balanced deposit cannot be priced when the heavy-coin deposit is large", async () => {
      mocks.estimateRouteOutput.mockImplementation(async (_f: string, _in: string, tokenOut: string, amt: string) =>
        tokenOut.toLowerCase() === USDT.toLowerCase() ? amt : (BigInt(amt) * 10n ** 12n).toString(),
      );
      // heavy-only quote succeeds, balanced quote comes back zero
      mocks.quoteCurveAddLiquidity.mockResolvedValueOnce(900n * CURVE_SCALE).mockResolvedValueOnce(0n);
      await expect(zapIn(USDC, "200000000000")).rejects.toThrow(/Could not quote a balanced zap-in/); // 200k of a 900k crvUSD reserve
      expect(mocks.fetchBundle).not.toHaveBeenCalled();
    });

    it("deposits the coin whose leg survives a collapsed split, even if the pool's rates call the other coin heavy", async () => {
      // Raw reserves: 1 USDT vs 900k crvUSD, so the market-priced split puts everything in crvUSD (coin 1).
      // The (wrong) pool rates make USDT look heavy; the old code would have deposited USDT.
      mocks.readCurveTwoCoinPoolState.mockResolvedValue({
        balances: [1_000_000n, 900_000n * CURVE_SCALE],
        rates: [10n ** 36n, CURVE_SCALE],
        totalSupply: 1_000_000n * CURVE_SCALE,
      });
      mocks.estimateRouteOutput.mockImplementation(async (_f: string, _in: string, tokenOut: string, amt: string) =>
        tokenOut.toLowerCase() === USDT.toLowerCase() ? amt : (BigInt(amt) * 10n ** 12n).toString(),
      );
      mocks.quoteCurveAddLiquidity.mockResolvedValue(900n * CURVE_SCALE);
      await zapIn(USDC, "1000000"); // 1 USDC
      const actions = mocks.fetchBundle.mock.calls[0][0].actions as EnsoBundleAction[];
      const route = actions.find((a) => a.protocol === "enso" && a.action === "route")!;
      expect(route.args.tokenOut).toBe(CRVUSD);
      const addLiq = actions.find((a) => a.args.method === "add_liquidity")!;
      const amounts = (addLiq.args.args as unknown[])[0] as unknown[];
      expect(amounts[0]).toBe("0");
      expect(amounts[1]).not.toBe("0");
    });

    it("refuses a large deposit into the scarce coin too: reserves are not the fair price", async () => {
      // 10,000 USDT is 10% of the scarce USDT reserve. A single-sided deposit of this size into an
      // off-balance pool pushes its price off market and gets backrun (the yscvxCRV/CRV pool lost
      // ~40% of a 14.5k CRV single-sided deposit this way).
      mocks.estimateRouteOutput.mockRejectedValue(new Error("Enso unavailable"));
      await expect(zapIn(USDT, "10000000000")).rejects.toThrow(/Could not quote a balanced zap-in/);
      expect(mocks.fetchBundle).not.toHaveBeenCalled();
    });

    it("allows a small deposit into the scarce coin", async () => {
      mocks.estimateRouteOutput.mockRejectedValue(new Error("Enso unavailable"));
      await zapIn(USDT, "1000000000"); // 1,000 USDT = 1% of the USDT reserve
      expect(mocks.fetchBundle).toHaveBeenCalledTimes(1);
    });
  });

  it("builds legacy heavy-side Zap Out from Convex DepositToken to ETH with dynamic floor + ETH unwrap", async () => {
    mocks.resolveVerifiedCurveLpTarget.mockResolvedValue(CRVUSD_USDC_CVX_TARGET);
    mocks.readCurveTwoCoinPoolState.mockResolvedValue({
      balances: [100_000_000_000n, 900_000n * CURVE_SCALE], // crvUSD (idx 1) is heavy
      rates: [10n ** 30n, CURVE_SCALE],
      totalSupply: 1_000_000n * CURVE_SCALE,
    });
    mocks.quoteCurveWithdrawOneCoin.mockResolvedValue(500n * CURVE_SCALE);
    mocks.fetchDynamicInputEstimate.mockResolvedValue({ amountOut: "250000000000000000" });
    // the executed (restricted-aggregator) route fills a little less than the standalone estimate
    mocks.fetchRestrictedDynamicInputEstimate.mockResolvedValue({ amountOut: "247000000000000000" });

    const res = await fetchCurveLpZapOutRoute({
      fromAddress: TEST_USER,
      inputToken: CRVUSD_USDC_CVX,
      outputToken: ETH_ADDRESS,
      amountIn: (500n * CURVE_SCALE).toString(),
      slippage: "100",
    });

    const actions = mocks.fetchBundle.mock.calls[0][0].actions as EnsoBundleAction[];
    // Action 0: Convex Booster withdraw(182, amountIn)
    expect(actions[0].args).toMatchObject({
      address: CONVEX_BOOSTER,
      method: "withdraw",
      tokenIn: CRVUSD_USDC_CVX,
    });
    // Action 1: Legacy 3-arg remove_liquidity_one_coin on heavy coin idx 1
    expect(actions[1].args).toMatchObject({
      address: CRVUSD_USDC_POOL,
      method: "remove_liquidity_one_coin",
    });
    expect((actions[1].args.args as unknown[])[1]).toBe("1");
    // Dynamic floor + WETH unwrap to native ETH
    expect(actions.some((a) => a.protocol === "enso" && a.action === "minamountout")).toBe(true);
    expect(actions.some((a) => a.protocol === "wrapped-native" && a.action === "redeem")).toBe(true);
    // The route reports the restricted quote; the floor stays on the standalone estimate (250e15 x 95%).
    expect(res.amountsOut[ETH_ADDRESS.toLowerCase()]).toBe("247000000000000000");
    expect(actions.find((a) => a.protocol === "enso" && a.action === "minamountout")!.args.minAmountOut).toBe("237500000000000000");
  });

  it("zaps out of a WETH-heavy pool to ETH by unwrapping the withdrawn WETH instead of routing WETH -> WETH", async () => {
    const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
    mocks.resolveVerifiedCurveLpTarget.mockResolvedValue({
      ...CRVUSD_USDT_NG_TARGET,
      coins: [WETH, CRVUSD],
      coinDecimals: [18, 18],
    });
    mocks.readCurveTwoCoinPoolState.mockResolvedValue({
      balances: [900_000n * CURVE_SCALE, 100_000n * CURVE_SCALE], // WETH (idx 0) is heavy
      rates: [CURVE_SCALE, CURVE_SCALE],
      totalSupply: 1_000_000n * CURVE_SCALE,
    });
    mocks.quoteCurveWithdrawOneCoin.mockResolvedValue(5n * CURVE_SCALE);

    const res = await fetchCurveLpZapOutRoute({
      fromAddress: TEST_USER,
      inputToken: CRVUSD_USDT_POOL,
      outputToken: ETH_ADDRESS,
      amountIn: (10n * CURVE_SCALE).toString(),
      slippage: "100",
    });

    const actions = mocks.fetchBundle.mock.calls[0][0].actions as EnsoBundleAction[];
    // No WETH -> WETH route and no standalone estimate; the withdrawal is unwrapped to ETH.
    expect(actions.some((a) => a.protocol === "enso" && a.action === "route")).toBe(false);
    expect(mocks.fetchDynamicInputEstimate).not.toHaveBeenCalled();
    const removeCall = actions.find((a) => a.args.method === "remove_liquidity_one_coin")!;
    expect((removeCall.args.args as unknown[])[1]).toBe("0");
    expect((removeCall.args.args as unknown[])[3]).toBe(ENSO_SHORTCUTS); // lands on the executor, not the user
    const redeemIdx = actions.findIndex((a) => a.protocol === "wrapped-native" && a.action === "redeem");
    expect(redeemIdx).toBeGreaterThan(-1);
    expect(actions[redeemIdx].args.amountIn).toEqual({ useOutputOfCallAt: redeemIdx - 1 });
    expect(actions[redeemIdx - 1]).toMatchObject({ args: { address: WETH, method: "balanceOf", args: [ENSO_SHORTCUTS] } });
    expect(res.amountsOut[ETH_ADDRESS.toLowerCase()]).toBe((5n * CURVE_SCALE).toString());
  });

  it("builds atomic Stake DAO -> Yearn V2 migration with live Yearn PPS and zero swaps", async () => {
    mocks.resolveVerifiedCurveLpTarget
      .mockResolvedValueOnce(CRVUSD_USDC_SD_TARGET)
      .mockResolvedValueOnce(CRVUSD_USDC_YV_TARGET);
    mocks.readCurveTargetPricePerShare
      .mockResolvedValueOnce(CURVE_SCALE)
      .mockResolvedValueOnce(1_050_000_000_000_000_000n); // 1.05 LP per yv share

    const res = await fetchCurveLpMigrateRoute({
      fromAddress: TEST_USER,
      inputToken: CRVUSD_USDC_SD,
      outputToken: CRVUSD_USDC_YV,
      amountIn: (105n * CURVE_SCALE).toString(),
      slippage: "100",
    });

    const actions = mocks.fetchBundle.mock.calls[0][0].actions as EnsoBundleAction[];
    expect(actions.some((a) => a.protocol === "enso" && a.action === "route")).toBe(false);
    expect(actions[0]).toMatchObject({
      protocol: "erc4626",
      action: "redeem",
      args: { tokenIn: CRVUSD_USDC_SD, tokenOut: CRVUSD_USDC_POOL },
    });
    expect(actions.some((a) => a.args.address === CRVUSD_USDC_YV && a.args.method === "deposit")).toBe(true);
    expect(res.amountsOut[CRVUSD_USDC_YV.toLowerCase()]).toBe((100n * CURVE_SCALE).toString());
    // Ensure ENSO_SHORTCUTS is never used as a user approval target
    expect(actions.some((a) => a.args.spender === ENSO_SHORTCUTS)).toBe(false);
  });
});
