import { describe, expect, it } from "vitest";
import {
  assertZapQuoteVerifiable,
  withBundleDepositAmount,
  ZAP_IMPACT_HARD_CAP_PCT,
  ZAP_IMPACT_TOO_HIGH_PREFIX,
  ZAP_UNVERIFIED_QUOTE_PREFIX,
} from "@/lib/price-impact";
import type { RouteInfo } from "@/types/enso";

const swapRoute: RouteInfo = {
  steps: [
    { tokenSymbol: "ETH", action: "Swap", description: "for CVX", protocol: "Enso" },
    { tokenSymbol: "CVX", amount: "1000.0000", action: "Deposit", description: "into ysCVX", protocol: "yld" },
    { tokenSymbol: "ysCVX", action: "Receive", description: "ysCVX shares", protocol: "yld" },
  ],
};
const depositOnly: RouteInfo = {
  steps: [
    { tokenSymbol: "CVX", action: "Deposit", description: "into ysCVX", protocol: "yld" },
    { tokenSymbol: "ysCVX", action: "Receive", description: "ysCVX shares", protocol: "yld" },
  ],
};

describe("assertZapQuoteVerifiable", () => {
  it("passes a priced swap below the cap, and null", () => {
    const quote = { priceImpact: 0.5, routeInfo: swapRoute };
    expect(assertZapQuoteVerifiable(quote)).toBe(quote);
    expect(assertZapQuoteVerifiable({ priceImpact: ZAP_IMPACT_HARD_CAP_PCT - 0.01, routeInfo: swapRoute })).not.toBeNull();
    expect(assertZapQuoteVerifiable(null)).toBeNull();
  });

  it("refuses at or above the hard cap, whatever the route", () => {
    expect(() => assertZapQuoteVerifiable({ priceImpact: ZAP_IMPACT_HARD_CAP_PCT, routeInfo: swapRoute })).toThrow(ZAP_IMPACT_TOO_HIGH_PREFIX);
    expect(() => assertZapQuoteVerifiable({ priceImpact: 38, routeInfo: swapRoute })).toThrow(/38\.0%/);
  });

  it("refuses a swap whose impact can't be computed", () => {
    expect(() => assertZapQuoteVerifiable({ priceImpact: null, routeInfo: swapRoute })).toThrow(ZAP_UNVERIFIED_QUOTE_PREFIX);
    expect(() => assertZapQuoteVerifiable({ priceImpact: Number.NaN, routeInfo: swapRoute })).toThrow(ZAP_UNVERIFIED_QUOTE_PREFIX);
  });

  it("allows a route with no swap (impact is undefined by design)", () => {
    expect(assertZapQuoteVerifiable({ priceImpact: null, routeInfo: depositOnly })).not.toBeNull();
  });
});

describe("withBundleDepositAmount", () => {
  it("replaces the Deposit step amount with the bundle's", () => {
    const out = withBundleDepositAmount(swapRoute, "CVX", 612.5);
    expect(out.steps[1].amount).toBe("612.5000");
    expect(swapRoute.steps[1].amount).toBe("1000.0000"); // input untouched
  });

  it("leaves the route alone when the bundle amount is unknown or no step matches", () => {
    expect(withBundleDepositAmount(swapRoute, "CVX", null)).toBe(swapRoute);
    expect(withBundleDepositAmount(swapRoute, "cvxCRV", 5)).toBe(swapRoute);
  });
});
