// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ batchRpcCalls: vi.fn(), rpcWithFallback: vi.fn() }));

vi.mock("@/lib/curve", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/curve")>();
  return { ...actual, batchRpcCalls: mocks.batchRpcCalls };
});
vi.mock("@/lib/enso/api", () => ({ rpcWithFallback: mocks.rpcWithFallback }));

import {
  curveBidForCoin,
  curveDepositDeviationIncreaseBps,
  readCurveExactPoolModel,
  type CurveExactPoolModel,
  type CurveTwoCoinPoolState,
} from "@/lib/enso/curve-lp-pool";

const d = (n: bigint) => n * 10n ** 18n;

// The Curve cvxCRV/CRV pool (legacy family, A = 50) at block 26,550,352: coin 0 CRV, coin 1 cvxCRV.
const CVXCRV_STATE: CurveTwoCoinPoolState = {
  balances: [2235415367899386925083885n, 57575578686179342316054340n],
  rates: [10n ** 18n, 10n ** 18n],
  totalSupply: d(1_000_000n),
};

describe("readCurveExactPoolModel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // offpeg_fee_multiplier() does not exist on legacy pools
    mocks.rpcWithFallback.mockResolvedValue({ error: { code: 3 } });
  });

  const target = { pool: "0x971add32Ea87f10bD192671630be3BE8A11b8623", poolVariant: "legacy" } as const;

  async function expectedDy(i: 0 | 1, dx: bigint): Promise<bigint> {
    const { stableswapExact } = await import("@/lib/curve");
    return stableswapExact.getDyVariant(
      {
        variant: "plain",
        balances: [...CVXCRV_STATE.balances],
        rates: [...CVXCRV_STATE.rates],
        A: 50n,
        ampPrecise: 5000n,
        fee: 15_000_000n,
        offpegFeeMultiplier: 0n,
        adminFee: 5_000_000_000n,
        totalSupply: CVXCRV_STATE.totalSupply,
      } as never,
      i,
      i === 0 ? 1 : 0,
      dx,
    );
  }

  it("returns a model that reproduces the pool's get_dy in both directions", async () => {
    const dx0 = CVXCRV_STATE.balances[0] / 1000n;
    const dx1 = CVXCRV_STATE.balances[1] / 1000n;
    // Live values at the block above: get_dy(0, 1, 1000 CRV) = 2438.296... cvxCRV, get_dy(1, 0, 1000 cvxCRV) = 408.748... CRV
    mocks.batchRpcCalls.mockResolvedValue([5000n, 15_000_000n, 5_000_000_000n, await expectedDy(0, dx0), await expectedDy(1, dx1)]);
    const model = await readCurveExactPoolModel(target, CVXCRV_STATE);
    expect(model).not.toBeNull();
    // 1,000 CRV bid on the live pool: 2,438.296298644336279086 cvxCRV (read on chain)
    const live = 2_438_296_298_644_336_279_086n;
    expect(curveBidForCoin(model!, 0, d(1000n))).toBe(live);
  });

  it("returns null when the maths does not reproduce the pool, or a read is missing", async () => {
    mocks.batchRpcCalls.mockResolvedValue([5000n, 15_000_000n, 5_000_000_000n, 1n, 1n]);
    expect(await readCurveExactPoolModel(target, CVXCRV_STATE)).toBeNull();
    mocks.batchRpcCalls.mockResolvedValue([5000n, null, 5_000_000_000n, 1n, 1n]);
    expect(await readCurveExactPoolModel(target, CVXCRV_STATE)).toBeNull();
    mocks.batchRpcCalls.mockRejectedValue(new Error("rpc down"));
    expect(await readCurveExactPoolModel(target, CVXCRV_STATE)).toBeNull();
  });
});

describe("curveDepositDeviationIncreaseBps", () => {
  const cvxCrvModel = {
    params: {
      variant: "plain",
      balances: [...CVXCRV_STATE.balances],
      rates: [...CVXCRV_STATE.rates],
      A: 50n,
      ampPrecise: 5000n,
      fee: 15_000_000n,
      offpegFeeMultiplier: 0n,
      adminFee: 5_000_000_000n,
      totalSupply: CVXCRV_STATE.totalSupply,
    },
  } as unknown as CurveExactPoolModel;
  // The pool's own current price for 1 CRV, standing in for the market price.
  const refCvxPerCrv = 2_438_296_298_644_336_279_086n / 1000n;

  it("flags a single-sided deposit into the scarce coin of an off-balance pool that is priced at its imbalance", () => {
    expect(curveDepositDeviationIncreaseBps(cvxCrvModel, [d(1_000n), 0n], 0, d(1n), refCvxPerCrv)).toBe(0n);
    expect(curveDepositDeviationIncreaseBps(cvxCrvModel, [d(50_000n), 0n], 0, d(1n), refCvxPerCrv)).toBeGreaterThan(200n);
    expect(curveDepositDeviationIncreaseBps(cvxCrvModel, [d(300_000n), 0n], 0, d(1n), refCvxPerCrv)).toBeGreaterThan(1_000n);
  });

  it("does not flag a deposit that moves a pegged pool toward its peg", () => {
    // USDT (6 dec, scarce) / crvUSD (18 dec, heavy), A = 2000, market 1:1: adding USDT lowers its above-peg bid toward 1.
    const pegged = {
      params: {
        variant: "plain",
        balances: [100_000_000_000n, d(900_000n)],
        rates: [10n ** 30n, 10n ** 18n],
        A: 2000n,
        ampPrecise: 200_000n,
        fee: 1_000_000n,
        offpegFeeMultiplier: 0n,
        adminFee: 5_000_000_000n,
        totalSupply: d(1_000_000n),
      },
    } as unknown as CurveExactPoolModel;
    expect(curveDepositDeviationIncreaseBps(pegged, [100_000n * 10n ** 6n, 0n], 0, 10n ** 6n, 10n ** 18n)).toBe(0n);
  });

  it("returns zero for empty deposits or a missing reference", () => {
    expect(curveDepositDeviationIncreaseBps(cvxCrvModel, [0n, 0n], 0, d(1n), refCvxPerCrv)).toBe(0n);
    expect(curveDepositDeviationIncreaseBps(cvxCrvModel, [d(1n), 0n], 0, d(1n), 0n)).toBe(0n);
  });
});
