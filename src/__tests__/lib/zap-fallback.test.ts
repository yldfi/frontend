import { describe, expect, it } from "vitest";
import { TOKENS, VAULTS, VAULT_ADDRESSES } from "@/config/vaults";
import { happyPathSwapUrl, zapFallbackPlan, zapPageFallbackPlan } from "@/lib/zap-fallback";

const ETH = { address: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", symbol: "ETH" };
const vaultInput = (id: string) => {
  const v = VAULTS[id as keyof typeof VAULTS];
  return { address: v.address, symbol: v.symbol, assetAddress: v.assetAddress, assetSymbol: v.assetSymbol };
};

describe("happyPathSwapUrl", () => {
  it("builds the swap URL with amount and slippage in basis points", () => {
    const url = new URL(happyPathSwapUrl({ from: ETH.address, to: TOKENS.CVX, amount: "1.5", slippageBps: "50" }));
    expect(url.origin + url.pathname).toBe("https://happypath.enso.build/swap");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      fromChain: "1", fromToken: ETH.address, toChain: "1", toToken: TOKENS.CVX, amount: "1.5", slippage: "50",
    });
  });

  it("omits an empty amount and invalid slippage", () => {
    const url = new URL(happyPathSwapUrl({ from: ETH.address, to: TOKENS.CVX, amount: "", slippageBps: "abc" }));
    expect(url.searchParams.has("amount")).toBe(false);
    expect(url.searchParams.has("slippage")).toBe(false);
  });
});

describe("zapFallbackPlan", () => {
  it("links straight into ysCVX and yscvxCRV", () => {
    for (const id of ["yscvx", "yscvxcrv"]) {
      const plan = zapFallbackPlan({ direction: "in", vault: vaultInput(id), token: ETH, amount: "1", slippageBps: "50" });
      expect(new URL(plan.link!.url).searchParams.get("toToken")).toBe(VAULTS[id as keyof typeof VAULTS].address);
      expect(plan.local.tab).toBe("deposit");
    }
  });

  it("links to the underlying asset for other vaults", () => {
    const plan = zapFallbackPlan({ direction: "in", vault: vaultInput("ycvxcrv"), token: ETH, amount: "1", slippageBps: "50" });
    expect(new URL(plan.link!.url).searchParams.get("toToken")).toBe(VAULTS.ycvxcrv.assetAddress);
    expect(plan.link!.label).toContain(VAULTS.ycvxcrv.assetSymbol);
  });

  it("never links anything in the pxCVX family", () => {
    const pxVault = { address: VAULT_ADDRESSES.YSPXCVX, symbol: "yspxCVX", assetAddress: TOKENS.PXCVX, assetSymbol: "pxCVX" };
    for (const direction of ["in", "out"] as const) {
      expect(zapFallbackPlan({ direction, vault: pxVault, token: ETH, amount: "1", slippageBps: "50" }).link).toBeNull();
      for (const t of [TOKENS.PXCVX, TOKENS.LPXCVX, VAULT_ADDRESSES.YSPXCVX]) {
        const plan = zapFallbackPlan({ direction, vault: vaultInput("yscvx"), token: { address: t, symbol: "x" }, amount: "1", slippageBps: "50" });
        expect(plan.link).toBeNull();
      }
    }
  });

  it("offers withdraw then swap for zap out, without an amount", () => {
    const plan = zapFallbackPlan({ direction: "out", vault: vaultInput("yscvx"), token: ETH, amount: "10", slippageBps: "50" });
    const url = new URL(plan.link!.url);
    expect(url.searchParams.get("fromToken")).toBe(TOKENS.CVX);
    expect(url.searchParams.get("toToken")).toBe(ETH.address);
    expect(url.searchParams.has("amount")).toBe(false);
    expect(plan.local).toEqual({ tab: "withdraw", label: "Withdraw CVX here" });
  });

  it("offers only the local action when the token is the vault asset or no token is chosen", () => {
    expect(zapFallbackPlan({ direction: "in", vault: vaultInput("yscvx"), token: { address: TOKENS.CVX, symbol: "CVX" }, amount: "1", slippageBps: "50" }).link).toBeNull();
    expect(zapFallbackPlan({ direction: "in", vault: vaultInput("yscvx"), token: null, amount: "1", slippageBps: "50" }).link).toBeNull();
  });
});

describe("zapPageFallbackPlan", () => {
  const vaults = ["yscvx", "yscvxcrv"].map((id) => ({ id, ...vaultInput(id) }));
  const CVX = { address: TOKENS.CVX, symbol: "CVX" };

  it("uses the vault plan and links its page when one side is a yld vault", () => {
    const toVault = zapPageFallbackPlan({ from: ETH, to: { address: VAULTS.yscvx.address, symbol: "ysCVX" }, amount: "1", slippageBps: "50", vaults });
    expect(new URL(toVault.link!.url).searchParams.get("toToken")).toBe(VAULTS.yscvx.address);
    expect(toVault.local?.href).toBe("/vaults/yscvx");
    const fromVault = zapPageFallbackPlan({ from: { address: VAULTS.yscvx.address, symbol: "ysCVX" }, to: ETH, amount: "1", slippageBps: "50", vaults });
    expect(fromVault.local?.label).toContain("Withdraw");
  });

  it("links a plain swap otherwise, but never for the pxCVX family", () => {
    expect(zapPageFallbackPlan({ from: ETH, to: CVX, amount: "1", slippageBps: "50", vaults }).link).not.toBeNull();
    expect(zapPageFallbackPlan({ from: ETH, to: { address: TOKENS.PXCVX, symbol: "pxCVX" }, amount: "1", slippageBps: "50", vaults }).link).toBeNull();
  });
});
