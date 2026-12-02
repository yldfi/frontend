import { describe, expect, it } from "vitest";
import type { EnsoBundleAction } from "@/types/enso";
import {
  assertProtectedEnsoBundleActions,
  assertSafeSlippageBps,
} from "@/lib/enso-swap-protection";

function route(args: Record<string, unknown>): EnsoBundleAction {
  return {
    protocol: "enso",
    action: "route",
    args,
  };
}

function call(method: string, args: unknown[]): EnsoBundleAction {
  return {
    protocol: "enso",
    action: "call",
    args: { method, args },
  };
}

describe("Enso swap protection", () => {
  it("accepts route actions with exactly one effective output bound", () => {
    expect(() => assertProtectedEnsoBundleActions([
      route({ slippage: "50" }),
      route({ minAmountOut: "1" }),
    ])).not.toThrow();
  });

  it("rejects route actions without an explicit output bound", () => {
    expect(() => assertProtectedEnsoBundleActions([
      route({ tokenIn: "0x1", tokenOut: "0x2", amountIn: "1" }),
    ])).toThrow("must specify exactly one of slippage or minAmountOut");
  });

  it("rejects conflicting route output bounds", () => {
    expect(() => assertProtectedEnsoBundleActions([
      route({ slippage: "50", minAmountOut: "1" }),
    ])).toThrow("must specify exactly one of slippage or minAmountOut");
  });

  it("rejects ineffective or excessive protection", () => {
    expect(() => assertProtectedEnsoBundleActions([
      route({ minAmountOut: "0" }),
    ])).toThrow("must be greater than zero");

    expect(() => assertSafeSlippageBps("5001")).toThrow(
      "must be between 0 and 5000 basis points",
    );
  });

  it("requires positive minima on raw Curve, Maverick, and Pirex swaps/liquidity", () => {
    expect(() => assertProtectedEnsoBundleActions([
      call("exchange", ["0", "1", "100", 90n]),
      call("exchange_multiple", [[], [], "100", "90"]),
      call("swap", ["0", "100", "90", "0", "1"]),
      call("exactInputSingle", ["0x1", "0x2", false, "100", "90"]),
      call("add_liquidity", [["100", "100"], "90", "0x1"]),
      call("remove_liquidity_one_coin", ["100", "1", "90", "0x1"]),
    ])).not.toThrow();

    expect(() => assertProtectedEnsoBundleActions([
      call("exchange", ["0", "1", "100", "0"]),
    ])).toThrow("exchange minimum output must be greater than zero");

    expect(() => assertProtectedEnsoBundleActions([
      call("exactInputSingle", ["0x1", "0x2", false, "100", "0"]),
    ])).toThrow("exactInputSingle minimum output must be greater than zero");

    expect(() => assertProtectedEnsoBundleActions([
      call("add_liquidity", [["100", "100"], "0", "0x1"]),
    ])).toThrow("add_liquidity minimum output must be greater than zero");

    expect(() => assertProtectedEnsoBundleActions([
      call("remove_liquidity_one_coin", ["100", "1", "0", "0x1"]),
    ])).toThrow("remove_liquidity_one_coin minimum output must be greater than zero");
  });

  it("rejects enso:balance with account or estimate to prevent Enso Shortcuts approvals", () => {
    expect(() => assertProtectedEnsoBundleActions([{
      protocol: "enso",
      action: "balance",
      args: { token: "0x1" },
    }])).not.toThrow();

    expect(() => assertProtectedEnsoBundleActions([{
      protocol: "enso",
      action: "balance",
      args: { token: "0x1", account: "0x2", estimate: "100" },
    }])).toThrow("unsafe Enso Shortcuts approval");
  });

  it("requires positive explicit minamountout guards", () => {
    expect(() => assertProtectedEnsoBundleActions([{
      protocol: "enso",
      action: "minamountout",
      args: { amountOut: { useOutputOfCallAt: 0 }, minAmountOut: "1" },
    }])).not.toThrow();

    expect(() => assertProtectedEnsoBundleActions([{
      protocol: "enso",
      action: "minamountout",
      args: { minAmountOut: "0" },
    }])).toThrow("must be greater than zero");

    expect(() => assertProtectedEnsoBundleActions([{
      protocol: "enso",
      action: "minamountout",
      args: { amountOut: "1", minAmountOut: "1" },
    }])).toThrow("must reference a previous action output");
  });

  it("validates terminal slippage guards", () => {
    expect(() => assertProtectedEnsoBundleActions([{
      protocol: "enso",
      action: "slippage",
      args: { amountOut: { useOutputOfCallAt: 0 }, bps: "100" },
    }])).not.toThrow();

    expect(() => assertProtectedEnsoBundleActions([{
      protocol: "enso",
      action: "slippage",
      args: { amountOut: "100", bps: "100" },
    }])).toThrow("must reference a previous action output");

    expect(() => assertProtectedEnsoBundleActions([{
      protocol: "enso",
      action: "slippage",
      args: { amountOut: { useOutputOfCallAt: 0 }, bps: "5001" },
    }])).toThrow("must be between 0 and 5000 basis points");
  });

  it("does not classify fixed-ratio calls as market swaps", () => {
    expect(() => assertProtectedEnsoBundleActions([
      call("wrap", ["100"]),
      call("withdraw", ["100"]),
    ])).not.toThrow();
  });
});
