// @vitest-environment node
import { decodeFunctionData, parseAbi } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DIRECT_DEPOSIT_MAX_OVERSHOOT_BPS,
  depositDeviationIncreaseBps,
  directDepositBidMoveBps,
  directDepositOvershootIncreaseBps,
  EXIT_MAVERICK_LEG_GAS,
  EXIT_REDEEM_CURVE_LEG_GAS,
  poolYscvxCrvBidInCrv,
  quoteMaverickCrvToYscvxCrvBatch,
  SCALE,
  selectYscvxCrvExitVenue,
  selectYscvxCrvZapInMode,
  type YscvxCrvPoolState,
} from "@/lib/enso/yscvxcrv-lp-pool";

const mocks = vi.hoisted(() => ({ rpcWithFallback: vi.fn() }));

vi.mock("@/lib/enso/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/enso/api")>();
  return { ...actual, rpcWithFallback: mocks.rpcWithFallback };
});

// Pool state at mainnet block 26,549,292 (~91% yscvxCRV by value, quoted ~2.1% above market).
const STATE: YscvxCrvPoolState = {
  balances: [5265_858446860287548863n, 115368_998127219834536395n],
  rates: [1_000000000000000000n, 1_154770690925404487n],
  A: 50n,
  ampPrecise: 5000n,
  fee: 15_000_000n,
  offpegFeeMultiplier: 20_000_000_000n,
  adminFee: 5_000_000_000n,
  totalSupply: 122183_863943675824143193n,
  yscvxCrvAssetsPerShare: 1_154770690925404487n,
};
// Market exit price of yscvxCRV in CRV (yscvxCRV -> cvxCRV at NAV -> CRV on the deep pool).
const MARKET_BID = 470_333_162_233_236_396n;

// yscvxCRV wei per gas unit: 4 gwei, ETH ~ 9,580 CRV, 1 CRV ~ 2.07 yscvxCRV.
const GAS_4_GWEI = 79_000_000_000_000n;
const GAS_0_5_GWEI = GAS_4_GWEI / 8n;

describe("poolYscvxCrvBidInCrv", () => {
  it("matches the on-chain get_dy(1, 0, 1e18) at the replayed block", () => {
    expect(poolYscvxCrvBidInCrv(STATE)).toBe(480_183_862_881_131_703n);
  });
});

describe("directDepositOvershootIncreaseBps", () => {
  it("is zero for a small deposit that moves the pool bid toward the market price", () => {
    expect(directDepositOvershootIncreaseBps(STATE, 1_000n * SCALE, MARKET_BID)).toBe(0n);
  });

  it("grows past the guard for a 10,000 yscvxCRV single-sided deposit (bid lands ~6.4% below market)", () => {
    const bps = directDepositOvershootIncreaseBps(STATE, 10_000n * SCALE, MARKET_BID);
    expect(bps).toBeGreaterThan(600n);
    expect(bps).toBeLessThan(680n);
  });

  it("crosses the guard between 3,000 and 5,000 yscvxCRV", () => {
    expect(directDepositOvershootIncreaseBps(STATE, 3_000n * SCALE, MARKET_BID)).toBeLessThan(
      DIRECT_DEPOSIT_MAX_OVERSHOOT_BPS,
    );
    expect(directDepositOvershootIncreaseBps(STATE, 5_000n * SCALE, MARKET_BID)).toBeGreaterThan(
      DIRECT_DEPOSIT_MAX_OVERSHOOT_BPS,
    );
  });

  it("only counts the increase when the pool already sits below the market price", () => {
    // Market bid 5% above the pool's own bid: the pool is already short before the deposit.
    const ref = (poolYscvxCrvBidInCrv(STATE) * 105n) / 100n;
    const small = directDepositOvershootIncreaseBps(STATE, 1_000n * SCALE, ref);
    expect(small).toBeGreaterThan(70n);
    expect(small).toBeLessThan(100n);
  });

  it("returns zero for a zero amount or missing reference", () => {
    expect(directDepositOvershootIncreaseBps(STATE, 0n, MARKET_BID)).toBe(0n);
    expect(directDepositOvershootIncreaseBps(STATE, 1_000n * SCALE, 0n)).toBe(0n);
  });
});

describe("depositDeviationIncreaseBps", () => {
  // Pool state at the end of block 26,542,192, before a 14,491 CRV single-sided deposit that was backrun.
  const INCIDENT_STATE: YscvxCrvPoolState = {
    balances: [4470_001651651402059461n, 98729_319970778380555831n],
    rates: [1_000000000000000000n, 1_153677003867190498n],
    A: 50n,
    ampPrecise: 5000n,
    fee: 15_000_000n,
    offpegFeeMultiplier: 20_000_000_000n,
    adminFee: 5_000_000_000n,
    totalSupply: 104523_000774202164970153n,
    yscvxCrvAssetsPerShare: 1_153677003867190498n,
  };

  it("flags the single-sided CRV deposit that was backrun for ~40% of its value", () => {
    expect(depositDeviationIncreaseBps(INCIDENT_STATE, [14_491n * SCALE, 0n], MARKET_BID)).toBeGreaterThan(5_000n);
  });

  it("does not flag a small single-sided CRV deposit or a proportional deposit", () => {
    expect(depositDeviationIncreaseBps(INCIDENT_STATE, [10n * SCALE, 0n], MARKET_BID)).toBeLessThan(
      DIRECT_DEPOSIT_MAX_OVERSHOOT_BPS,
    );
    // 1,000 yscvxCRV with the CRV it would need to stay at the pool ratio moves the bid by under 1 bp
    expect(depositDeviationIncreaseBps(INCIDENT_STATE, [45n * SCALE, 1_000n * SCALE], MARKET_BID)).toBeLessThan(10n);
  });

  it("counts a move toward the market price as zero, whichever side the pool is on", () => {
    // The incident state's bid (0.476) is above the market exit price (0.4703): a yscvxCRV deposit lowers it toward market.
    expect(depositDeviationIncreaseBps(INCIDENT_STATE, [0n, 500n * SCALE], MARKET_BID)).toBe(0n);
    expect(depositDeviationIncreaseBps(INCIDENT_STATE, [0n, 0n], MARKET_BID)).toBe(0n);
    expect(depositDeviationIncreaseBps(INCIDENT_STATE, [SCALE, 0n], 0n)).toBe(0n);
  });
});

describe("directDepositBidMoveBps", () => {
  it("measures the pool's own bid move with no reference price", () => {
    expect(directDepositBidMoveBps(STATE, 1_000n * SCALE)).toBeGreaterThan(80n);
    expect(directDepositBidMoveBps(STATE, 1_000n * SCALE)).toBeLessThan(95n);
    expect(directDepositBidMoveBps(STATE, 10_000n * SCALE)).toBeGreaterThan(800n);
    expect(directDepositBidMoveBps(STATE, 10_000n * SCALE)).toBeLessThan(860n);
    expect(directDepositBidMoveBps(STATE, 0n)).toBe(0n);
  });
});

describe("selectYscvxCrvExitVenue", () => {
  // CRV wei per gas unit at ~4 gwei, ETH ~9,580 CRV.
  const crvPerGas = 38_000_000_000_000n;
  const gasGap = (EXIT_REDEEM_CURVE_LEG_GAS - EXIT_MAVERICK_LEG_GAS) * crvPerGas;

  it("uses gross output when gas pricing is unavailable", () => {
    expect(selectYscvxCrvExitVenue({ maverickOut: 483n * SCALE, curveOut: 488n * SCALE, crvPerGasUnit: null })).toBe("curve");
    expect(selectYscvxCrvExitVenue({ maverickOut: 490n * SCALE, curveOut: 488n * SCALE, crvPerGasUnit: null })).toBe("maverick");
  });

  it("flips to Maverick when Curve's higher output is smaller than its extra gas", () => {
    const curveOut = 488n * SCALE;
    const maverickOut = curveOut - gasGap / 2n;
    expect(selectYscvxCrvExitVenue({ maverickOut, curveOut, crvPerGasUnit: crvPerGas })).toBe("maverick");
    expect(selectYscvxCrvExitVenue({ maverickOut, curveOut, crvPerGasUnit: null })).toBe("curve");
  });

  it("keeps Curve when its advantage exceeds the extra gas", () => {
    const curveOut = 488n * SCALE;
    const maverickOut = curveOut - gasGap * 2n;
    expect(selectYscvxCrvExitVenue({ maverickOut, curveOut, crvPerGasUnit: crvPerGas })).toBe("curve");
  });

  it("never picks a venue that has no quote", () => {
    expect(selectYscvxCrvExitVenue({ maverickOut: 0n, curveOut: 1n, crvPerGasUnit: crvPerGas })).toBe("curve");
    expect(selectYscvxCrvExitVenue({ maverickOut: 1n, curveOut: 0n, crvPerGasUnit: crvPerGas })).toBe("maverick");
    expect(selectYscvxCrvExitVenue({ maverickOut: 0n, curveOut: 0n, crvPerGasUnit: crvPerGas })).toBeNull();
  });
});

describe("selectYscvxCrvZapInMode", () => {
  it("does not let the price guard force a balanced route that costs more than the bound, counting gas", () => {
    const base = { amountIn: 1_000n * SCALE, directLp: 1_000n * SCALE, balancedExtraGas: 625_000n, directOvershootIncreaseBps: 900n };
    // Without gas the bound applies to LP alone.
    expect(selectYscvxCrvZapInMode({ ...base, balancedLp: (base.directLp * 98n) / 100n, gasCostPerUnitYscvxCrv: null })).toEqual({
      useBalanced: false,
      reason: "guard-too-costly",
    });
    expect(selectYscvxCrvZapInMode({ ...base, balancedLp: (base.directLp * 9_995n) / 10_000n, gasCostPerUnitYscvxCrv: null })).toEqual({
      useBalanced: true,
      reason: "price-guard",
    });
    // With cheap gas (~0.6% of the deposit) the guard still forces balanced; at 4 gwei (~4.9%) it does not.
    expect(
      selectYscvxCrvZapInMode({ ...base, balancedLp: (base.directLp * 9_995n) / 10_000n, gasCostPerUnitYscvxCrv: GAS_0_5_GWEI }),
    ).toEqual({ useBalanced: true, reason: "price-guard" });
    expect(
      selectYscvxCrvZapInMode({ ...base, balancedLp: (base.directLp * 9_995n) / 10_000n, gasCostPerUnitYscvxCrv: GAS_4_GWEI }),
    ).toEqual({ useBalanced: false, reason: "guard-too-costly" });
  });

  // LP quotes replayed at block 26,549,292.
  const small = { amountIn: 1_000n * SCALE, directLp: 966_829_347n * 10n ** 9n, balancedLp: 965_384_267n * 10n ** 9n };
  const large = { amountIn: 10_000n * SCALE, directLp: 9_635_481_318n * 10n ** 9n, balancedLp: 9_653_842_667n * 10n ** 9n };
  const redeemGas = 625_000n;

  it("keeps the small deposit single-sided with and without live gas", () => {
    expect(
      selectYscvxCrvZapInMode({ ...small, balancedExtraGas: redeemGas, gasCostPerUnitYscvxCrv: null, directOvershootIncreaseBps: 0n }),
    ).toEqual({ useBalanced: false, reason: "gas-unavailable" });
    expect(
      selectYscvxCrvZapInMode({ ...small, balancedExtraGas: redeemGas, gasCostPerUnitYscvxCrv: GAS_4_GWEI, directOvershootIncreaseBps: 0n }),
    ).toEqual({ useBalanced: false, reason: "net-of-gas" });
  });

  it("forces the balanced route for the large deposit when direct would push the pool off market, at ordinary gas", () => {
    // At 4 gwei the extra gas (~0.5% of the deposit) outweighs the +19 bps LP gain, yet the guard still forces balanced.
    expect(
      selectYscvxCrvZapInMode({ ...large, balancedExtraGas: redeemGas, gasCostPerUnitYscvxCrv: GAS_4_GWEI, directOvershootIncreaseBps: 638n }),
    ).toEqual({ useBalanced: true, reason: "price-guard" });
    // At extreme gas the bound stops it.
    expect(
      selectYscvxCrvZapInMode({ ...large, balancedExtraGas: redeemGas, gasCostPerUnitYscvxCrv: GAS_4_GWEI * 100n, directOvershootIncreaseBps: 638n }),
    ).toEqual({ useBalanced: false, reason: "guard-too-costly" });
  });

  it("falls back to the fixed +10 bps LP rule without gas pricing (large deposit +19 bps -> balanced)", () => {
    expect(
      selectYscvxCrvZapInMode({ ...large, balancedExtraGas: redeemGas, gasCostPerUnitYscvxCrv: null, directOvershootIncreaseBps: null }),
    ).toEqual({ useBalanced: true, reason: "gas-unavailable" });
  });

  it("compares LP net of gas when the price guard does not apply", () => {
    const at4 = selectYscvxCrvZapInMode({ ...large, balancedExtraGas: redeemGas, gasCostPerUnitYscvxCrv: GAS_4_GWEI, directOvershootIncreaseBps: null });
    expect(at4).toEqual({ useBalanced: false, reason: "net-of-gas" });
    const cheapGas = selectYscvxCrvZapInMode({ ...large, balancedExtraGas: redeemGas, gasCostPerUnitYscvxCrv: GAS_0_5_GWEI, directOvershootIncreaseBps: null });
    expect(cheapGas).toEqual({ useBalanced: true, reason: "net-of-gas" });
  });

  it("a cheaper Maverick leg wins where the redeem + Curve leg does not", () => {
    const maverickGas = 250_000n;
    expect(
      selectYscvxCrvZapInMode({ ...large, balancedExtraGas: maverickGas, gasCostPerUnitYscvxCrv: GAS_4_GWEI, directOvershootIncreaseBps: null }).useBalanced,
    ).toBe(false);
    expect(
      selectYscvxCrvZapInMode({ ...large, balancedExtraGas: maverickGas, gasCostPerUnitYscvxCrv: GAS_0_5_GWEI * 2n, directOvershootIncreaseBps: null }).useBalanced,
    ).toBe(true);
  });

  it("never picks balanced when there is no balanced quote", () => {
    expect(
      selectYscvxCrvZapInMode({ ...large, balancedLp: 0n, balancedExtraGas: redeemGas, gasCostPerUnitYscvxCrv: GAS_4_GWEI, directOvershootIncreaseBps: 900n }),
    ).toEqual({ useBalanced: false, reason: "no-balanced-option" });
  });
});

describe("quoteMaverickCrvToYscvxCrvBatch tick limit", () => {
  const QUOTER_ABI = parseAbi([
    "function calculateSwap(address pool, uint128 amount, bool tokenAIn, bool exactOutput, int32 tickLimit) returns (uint256 amountIn, uint256 amountOut, uint256 gasEstimate)",
  ]);
  const word = (n: bigint) => n.toString(16).padStart(64, "0");

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rpcWithFallback.mockResolvedValue({
      result: `0x${word(10n * SCALE)}${word(4n * SCALE)}${word(100_000n)}`,
    });
  });

  async function sentTickLimit(tokenAIn: boolean): Promise<number> {
    await quoteMaverickCrvToYscvxCrvBatch([10n * SCALE], tokenAIn);
    const call = mocks.rpcWithFallback.mock.calls[0][0] as { params: [{ data: `0x${string}` }] };
    const { args } = decodeFunctionData({ abi: QUOTER_ABI, data: call.params[0].data });
    return args[4] as number;
  }

  it("sells yscvxCRV (token A) with a bounded upward tick limit; a zero limit reverts and an unbounded one stalls the node", async () => {
    expect(await sentTickLimit(true)).toBe(10_000);
  });

  it("sells CRV (token B) with a bounded downward tick limit", async () => {
    expect(await sentTickLimit(false)).toBe(-10_000);
  });

  it("rejects a partial fill (a swap larger than the pool's depth) instead of using it", async () => {
    // usedIn is 10 of the 12 requested: Maverick stopped at the tick limit
    mocks.rpcWithFallback.mockResolvedValue({
      result: `0x${word(10n * SCALE)}${word(4n * SCALE)}${word(100_000n)}`,
    });
    expect(await quoteMaverickCrvToYscvxCrvBatch([12n * SCALE], true)).toEqual([{ out: 0n, gasEstimate: 0n }]);
  });
});
