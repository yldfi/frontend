// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchRestrictedDynamicInputEstimate: vi.fn(),
  fetchDynamicInputEstimate: vi.fn(),
}));

vi.mock("@/lib/enso/api", () => ({
  estimateRouteOutput: vi.fn(),
  fetchDynamicInputEstimate: mocks.fetchDynamicInputEstimate,
  fetchRestrictedDynamicInputEstimate: mocks.fetchRestrictedDynamicInputEstimate,
}));

import {
  QuoteBelowFloorError,
  quoteDynamicFinalLeg,
  quoteRestrictedFinalLeg,
} from "@/lib/enso/bundle-helpers";

const base = {
  fromAddress: "0x1111111111111111111111111111111111111111",
  tokenIn: "0x4e3FBD56CD56c3e72c1403e103b45Db9da5B9D2B",
  tokenOut: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  amountIn: "1000000000000000000",
};

describe("quoteRestrictedFinalLeg", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reports the restricted-aggregator quote when it is below the unrestricted estimate", async () => {
    mocks.fetchRestrictedDynamicInputEstimate.mockResolvedValue({ amountOut: "98500000" });
    expect(await quoteRestrictedFinalLeg({ ...base, unrestrictedEstimate: "100000000" })).toBe("98500000");
  });

  it("never reports more than the unrestricted estimate", async () => {
    mocks.fetchRestrictedDynamicInputEstimate.mockResolvedValue({ amountOut: "101000000" });
    expect(await quoteRestrictedFinalLeg({ ...base, unrestrictedEstimate: "100000000" })).toBe("100000000");
  });

  it("discounts the unrestricted estimate by the route floor's tolerance when the restricted quote fails", async () => {
    mocks.fetchRestrictedDynamicInputEstimate.mockRejectedValue(new Error("no safe aggregator"));
    // slippage 50 bps -> tolerance max(5%, 1.5%) = 5%; slippage 800 bps -> 9%
    expect(await quoteRestrictedFinalLeg({ ...base, unrestrictedEstimate: "100000000", slippage: "50" })).toBe("95000000");
    expect(await quoteRestrictedFinalLeg({ ...base, unrestrictedEstimate: "100000000", slippage: "800" })).toBe("91000000");
  });

  it("falls back the same way when the restricted quote is zero", async () => {
    mocks.fetchRestrictedDynamicInputEstimate.mockResolvedValue({ amountOut: "0" });
    expect(await quoteRestrictedFinalLeg({ ...base, unrestrictedEstimate: "100000000", slippage: "50" })).toBe("95000000");
  });

  it("refuses a quote under the route floor instead of building a certain revert", async () => {
    // floor tolerance is max(5%, slippage + 1%): at the default that is 5%, so 94M cannot pass the floor
    mocks.fetchRestrictedDynamicInputEstimate.mockResolvedValue({ amountOut: "94000000" });
    await expect(
      quoteRestrictedFinalLeg({ ...base, unrestrictedEstimate: "100000000" }),
    ).rejects.toBeInstanceOf(QuoteBelowFloorError);
    // exactly on the floor is allowed: the minimum is floor >= floor
    mocks.fetchRestrictedDynamicInputEstimate.mockResolvedValue({ amountOut: "95000000" });
    expect(await quoteRestrictedFinalLeg({ ...base, unrestrictedEstimate: "100000000" })).toBe("95000000");
  });

  it("reports nothing when there is no unrestricted estimate", async () => {
    expect(await quoteRestrictedFinalLeg({ ...base, unrestrictedEstimate: "0" })).toBe("0");
    expect(mocks.fetchRestrictedDynamicInputEstimate).not.toHaveBeenCalled();
  });
});

describe("quoteDynamicFinalLeg", () => {
  beforeEach(() => vi.clearAllMocks());

  it("fetches both quotes together and reports the capped restricted value", async () => {
    mocks.fetchDynamicInputEstimate.mockResolvedValue({ amountOut: "100000000" });
    mocks.fetchRestrictedDynamicInputEstimate.mockResolvedValue({ amountOut: "99000000" });
    const quote = await quoteDynamicFinalLeg(base);
    expect(quote).toEqual({ standaloneOut: 100000000n, reportedOut: 99000000n });
    expect(mocks.fetchDynamicInputEstimate).toHaveBeenCalledTimes(1);
    expect(mocks.fetchRestrictedDynamicInputEstimate).toHaveBeenCalledTimes(1);
    // both requests leave before either resolves: they are awaited together
    const dynamicOrder = mocks.fetchDynamicInputEstimate.mock.invocationCallOrder[0];
    const restrictedOrder = mocks.fetchRestrictedDynamicInputEstimate.mock.invocationCallOrder[0];
    expect(Math.abs(dynamicOrder - restrictedOrder)).toBeLessThan(3);
  });

  it("falls back to the floor when the restricted quote fails, keeping the standalone estimate", async () => {
    mocks.fetchDynamicInputEstimate.mockResolvedValue({ amountOut: "100000000" });
    mocks.fetchRestrictedDynamicInputEstimate.mockRejectedValue(new Error("no safe aggregator"));
    expect(await quoteDynamicFinalLeg(base)).toEqual({ standaloneOut: 100000000n, reportedOut: 95000000n });
  });

  it("propagates a failed standalone estimate and refuses an under-floor quote", async () => {
    mocks.fetchDynamicInputEstimate.mockRejectedValue(new Error("upstream down"));
    await expect(quoteDynamicFinalLeg(base)).rejects.toThrow("upstream down");
    mocks.fetchDynamicInputEstimate.mockResolvedValue({ amountOut: "100000000" });
    mocks.fetchRestrictedDynamicInputEstimate.mockResolvedValue({ amountOut: "90000000" });
    await expect(quoteDynamicFinalLeg(base)).rejects.toBeInstanceOf(QuoteBelowFloorError);
  });
});
