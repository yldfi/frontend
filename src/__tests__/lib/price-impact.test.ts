import { describe, expect, it } from "vitest";

import {
  annotateEnsoStepSlippage,
  calculateCvxLegPriceImpact,
  calculateRoutePriceImpact,
  routeHasEnsoSwap,
  routeHasSwap,
} from "@/lib/price-impact";
import type { RouteInfo } from "@/types/enso";

describe("price impact route semantics", () => {
  it("hides price impact for direct vault actions with no swap", () => {
    const routeInfo: RouteInfo = {
      steps: [
        { tokenSymbol: "yvUSDC-1", action: "Redeem", protocol: "yld" },
        { tokenSymbol: "yvUSDC-2", action: "Deposit", protocol: "yld" },
        { tokenSymbol: "yvUSDC-2", action: "Receive", protocol: "yld" },
      ],
    };

    expect(routeHasSwap(routeInfo)).toBe(false);
    expect(calculateRoutePriceImpact(100, 98, routeInfo)).toBeNull();
  });

  it("uses USD delta for routes that actually swap", () => {
    const routeInfo: RouteInfo = {
      steps: [
        { tokenSymbol: "USDC", action: "Swap", protocol: "Enso" },
        { tokenSymbol: "CVX", action: "Receive", protocol: "Enso" },
      ],
    };

    expect(routeHasSwap(routeInfo)).toBe(true);
    expect(calculateRoutePriceImpact(100, 98, routeInfo)).toBe(2);
  });

  it("uses USD delta for routes whose value-changing leg is a mint at par", () => {
    // aCVX -> yspxCVX at size: exit at NAV, then mint pxCVX 1:1 though it trades well below CVX.
    // With no "Swap" step this used to report no impact, so the high-impact CONFIRM never fired.
    const routeInfo: RouteInfo = {
      steps: [
        { tokenSymbol: "aCVX", action: "Exit", protocol: "Concentrator" },
        { tokenSymbol: "CVX", action: "Swap + Mint", protocol: "Curve+Pirex" },
        { tokenSymbol: "pxCVX", action: "Deposit", protocol: "yld" },
        { tokenSymbol: "yspxCVX", action: "Receive", protocol: "yld" },
      ],
    };

    expect(routeHasSwap(routeInfo)).toBe(true);
    expect(calculateRoutePriceImpact(40991.97, 31678.75, routeInfo)).toBeCloseTo(22.72, 2);
    expect(routeHasSwap({ steps: [{ tokenSymbol: "CVX", action: "Mint", protocol: "Pirex" }] })).toBe(true);
  });

  it("still treats 1:1 wraps and NAV exits as no-impact", () => {
    const routeInfo: RouteInfo = {
      steps: [
        { tokenSymbol: "pxCVX", action: "Wrap", protocol: "Pirex" },
        { tokenSymbol: "uCVX", action: "Exit", protocol: "Llama Airforce" },
        { tokenSymbol: "lpxCVX", action: "Unwrap", protocol: "Pirex" },
      ],
    };

    expect(routeHasSwap(routeInfo)).toBe(false);
    expect(calculateRoutePriceImpact(100, 99, routeInfo)).toBeNull();
  });

  it("falls back to Enso bps for swap routes when USD values are missing", () => {
    const routeInfo: RouteInfo = {
      steps: [{ tokenSymbol: "USDC", action: "Swap", protocol: "Enso" }],
    };

    expect(calculateRoutePriceImpact(null, null, routeInfo, 0)).toBe(0);
    expect(calculateRoutePriceImpact(null, null, routeInfo, 75)).toBe(0.75);
  });

  it("calculates CVX-leg impact for hybrid CVX-derivative routes", () => {
    const routeInfo: RouteInfo = {
      steps: [{ tokenSymbol: "USDC", action: "Swap", protocol: "Enso" }],
      hybrid: {
        swapAmount: (49n * 10n ** 18n).toString(),
        mintAmount: 0n.toString(),
        swapBonus: 0,
        swapProtocol: "Curve",
        mintProtocol: "Pirex",
      },
    };

    expect(calculateCvxLegPriceImpact({
      inputUsd: 100,
      cvxUsd: 2,
      routeInfo,
    })).toBe(2);
  });

  it("hides CVX-leg price impact when the route starts from CVX directly", () => {
    const routeInfo: RouteInfo = {
      steps: [
        { tokenSymbol: "CVX", action: "Swap", protocol: "Curve" },
        { tokenSymbol: "CVX", action: "Mint", protocol: "Pirex" },
        { tokenSymbol: "pxCVX", action: "Receive", protocol: "Pirex" },
      ],
      hybrid: {
        swapAmount: (18_043n * 10n ** 18n).toString(),
        mintAmount: (81_957n * 10n ** 18n).toString(),
        swapBonus: 0.0067,
        swapProtocol: "Curve",
        mintProtocol: "Pirex",
      },
    };

    expect(routeHasSwap(routeInfo)).toBe(true);
    expect(routeHasEnsoSwap(routeInfo)).toBe(false);
    expect(calculateCvxLegPriceImpact({
      inputUsd: 167_339.2,
      cvxUsd: 1.673392,
      routeInfo,
    })).toBeNull();
  });

  it("can derive CVX-leg impact from raw route step amounts", () => {
    const routeInfo: RouteInfo = {
      steps: [
        { tokenSymbol: "USDC", action: "Swap", protocol: "Enso" },
        {
          tokenSymbol: "CVX",
          tokenAddress: "0x4e3FBD56CD56c3e72c1403e103b45d2fB6b4ccd",
          action: "Swap",
          protocol: "Curve",
          rawAmount: (49n * 10n ** 18n).toString(),
        },
      ],
    };

    expect(calculateCvxLegPriceImpact({
      inputUsd: 100,
      cvxUsd: 2,
      routeInfo,
    })).toBe(2);
  });

  it("adds slippage only to the Enso step when impact is meaningful", () => {
    const routeInfo: RouteInfo = {
      steps: [
        { tokenSymbol: "USDC", action: "Swap", protocol: "Enso" },
        { tokenSymbol: "CVX", action: "Swap", protocol: "Curve" },
      ],
    };

    const annotated = annotateEnsoStepSlippage(routeInfo, 0.75);

    expect(annotated?.steps[0].slippage).toBe(0.75);
    expect(annotated?.steps[1].slippage).toBeUndefined();
  });

  it("computes USD price impact and annotates Curve AMM add/remove liquidity steps", () => {
    const addRoute: RouteInfo = {
      steps: [
        { tokenSymbol: "yscvxCRV", outputTokenSymbol: "yscvxCRV/CRV", action: "Add Liquidity", protocol: "Curve" },
        { tokenSymbol: "yscvxCRV/CRV", outputTokenSymbol: "sd-yscvxCRVLP-vault", action: "Deposit", protocol: "Stake DAO" },
        { tokenSymbol: "sd-yscvxCRVLP-vault", action: "Receive", description: "vault shares", protocol: "Stake DAO" },
      ],
    };

    expect(routeHasSwap(addRoute)).toBe(true);
    const impact = calculateRoutePriceImpact(13_050, 12_991.49, addRoute);
    expect(impact).toBeCloseTo(0.45, 2);

    const annotated = annotateEnsoStepSlippage(addRoute, impact);
    expect(annotated?.steps[0].slippage).toBeCloseTo(0.45, 2);
    expect(annotated?.steps[1].slippage).toBeUndefined();

    const removeRoute: RouteInfo = {
      steps: [
        { tokenSymbol: "sd-yscvxCRVLP-vault", action: "Withdraw", protocol: "Stake DAO" },
        { tokenSymbol: "yscvxCRV/CRV", action: "Remove Liquidity", protocol: "Curve" },
        { tokenSymbol: "yscvxCRV", action: "Receive", description: "tokens", protocol: "Curve" },
      ],
    };
    expect(routeHasSwap(removeRoute)).toBe(true);
    expect(calculateRoutePriceImpact(13_000, 12_900, removeRoute)).toBeCloseTo(0.77, 2);
  });
});
