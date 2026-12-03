// @vitest-environment node
import * as ensoModule from "@/lib/enso";

import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockGetAggregators,
  mockGetRouteData,
  mockGetBundleData,
} = vi.hoisted(() => ({
  mockGetAggregators: vi.fn(),
  mockGetRouteData: vi.fn(),
  mockGetBundleData: vi.fn(),
}));

vi.mock("@ensofinance/sdk", () => ({
  EnsoClient: class MockEnsoClient {
    getAggregators = mockGetAggregators;
    getRouteData = mockGetRouteData;
    // Estimates use Enso's quoter; serve them from the same route fixtures so existing
    // assertions on mockGetRouteData still see each call (quotes return the route's amountOut).
    getQuoteData = (params: unknown) => mockGetRouteData(params);
    getBundleData = mockGetBundleData;
  },
}));

vi.mock("@/lib/enso-route-decode", () => ({
  extractInnerSwapData: vi.fn(() => "0xinner"),
}));

vi.mock("@/lib/curve", () => ({
  getCurveGetDy: vi.fn(),
  getCurveGetDyFactory: vi.fn(),
  getEthToCvxEstimate: vi.fn(),
  previewRedeem: vi.fn(async (vaultAddress: string) => {
    const lower = vaultAddress.toLowerCase();
    if (lower === "0xbe53a109b494e5c9f97b9cd39fe969be68bf6204") {
      return "10000000";
    }
    if (lower === "0x95f19b19aff698169a1a0bbc28a2e47b14cb9a86") {
      return "4000000000000000000";
    }
    if (lower === "0x8659fc767cad6005de79af65dafe4249c57927af") {
      return "5000000000000000000";
    }
    return "1000000000000000000";
  }),
  findPegPoint: vi.fn(() => 0n),
  calculateMinDy: vi.fn((amount: bigint) => amount.toString()),
  validateSlippage: vi.fn((slippage?: string) => Number(slippage ?? "100")),
  cryptoswap: {
    getDy: vi.fn((_params: unknown, i: number, j: number, dx: bigint) => {
      if (i === 0 && j === 1) return dx + (dx / 10n);
      if (i === 1 && j === 0) return dx - (dx / 10n);
      return dx;
    }),
    findPegPoint: vi.fn(() => 0n),
  },
  getCryptoSwapParams: vi.fn(async () => ({})),
}));

import {
  fetchAnyToExternalVaultRoute,
  fetchAnyToBeefyRoute,
  fetchAnyToUCrvRoute,
  fetchPxCvxZapInRoute,
  fetchAnyFromPxCvxRoute,
  fetchPxCvxTokenZapInRoute,
  fetchAnyFromBeefyRoute,
  fetchAnyFromUCrvRoute,
  fetchAnyFromLpxCvxRoute,
  fetchUCrvZapInRoute,
  fetchBeefyZapInRoute,
  fetchAnyFromUCvxRoute,
  fetchAnyFromErc4626ExternalVaultRoute,
  fetchAnyToPxCvxRoute,
  fetchAnyToLpxCvxRoute,
  fetchBundle,
  fetchDynamicInputEstimate,
  fetchComposableZapInRoute,
  fetchLpxCvxZapInRoute,
  fetchPxCvxZapOutRoute,
  fetchErc4626ExternalVaultZapInRoute,
  fetchUCvxZapInRoute,
  fetchLegacyMorphoWrapRoute,
  fetchLegacyMorphoZapInRoute,
  fetchSpecialTokenToExternalVaultRoute,
  fetchSpecialTokenToIlliquidRoute,
  fetchVaultToVaultRoute,
  fetchYldVaultToIlliquidRoute,
  fetchYldVaultToExternalVaultRoute,
  ENSO_ROUTER_V2,
  ENSO_SHORTCUTS,
  ETH_ADDRESS,
  LEGACY_MORPHO_ADDRESS,
  MORPHO_BUNDLER3_ADDRESS,
  MORPHO_GENERAL_ADAPTER1_ADDRESS,
  MORPHO_TOKEN_ADDRESS,
} from "@/lib/enso";
import { cryptoswap, findPegPoint, getCurveGetDy, getCurveGetDyFactory, previewRedeem } from "@/lib/curve";
import { BEEFY, CONCENTRATOR, LLAMA_AIRFORCE, PIREX, TOKENS, VAULT_ADDRESSES } from "@/config/vaults";
import { USDC_ADDRESS, YVUSDC1_ADDRESS } from "@/config/addresses";
import type { EnsoBundleAction } from "@/types/enso";

const TEST_WALLET = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045";
const BUNDLE_RESPONSE = {
  tx: {
    to: "0xrouter",
    data: "0xdeadbeef",
    value: 0,
    from: TEST_WALLET,
  },
  gas: 123456,
  amountsOut: {},
  priceImpact: 0,
};

type TestBundleAction = EnsoBundleAction & {
  args: Record<string, unknown>;
};

const ONE_ETHER = 10n ** 18n;

function makeRpcResponse(result: string): Response {
  return {
    ok: true,
    json: async () => ({ result }),
  } as unknown as Response;
}

function lastBundleActions(): TestBundleAction[] {
  const calls = mockGetBundleData.mock.calls;
  const lastCall = calls[calls.length - 1];
  expect(lastCall, "expected getBundleData to be called").toBeDefined();
  return lastCall[1] as TestBundleAction[];
}

function isOutputRef(value: unknown): value is { useOutputOfCallAt: number } {
  return typeof value === "object" && value !== null && "useOutputOfCallAt" in value;
}

function fixedErc20Approvals(actions: TestBundleAction[], token: string): TestBundleAction[] {
  return actions.filter((action) =>
    action.protocol === "erc20" &&
    action.action === "approve" &&
    String(action.args.token).toLowerCase() === token.toLowerCase() &&
    typeof action.args.amount === "string"
  );
}

function rawApproveCalls(actions: TestBundleAction[], token: string): TestBundleAction[] {
  return actions.filter((action) =>
    action.protocol === "enso" &&
    action.action === "call" &&
    String(action.args.address).toLowerCase() === token.toLowerCase() &&
    action.args.method === "approve"
  );
}

function rawApproveSpender(action: TestBundleAction): string {
  return String((action.args.args as unknown[])[0]);
}

function rawApproveAmount(action: TestBundleAction): unknown {
  return (action.args.args as unknown[])[1];
}

function callActions(actions: TestBundleAction[], address: string, method: string): TestBundleAction[] {
  return actions.filter((action) =>
    action.protocol === "enso" &&
    action.action === "call" &&
    String(action.args.address).toLowerCase() === address.toLowerCase() &&
    action.args.method === method
  );
}

function balanceIndex(actions: TestBundleAction[], token: string): number {
  return actions.findIndex((action) =>
    action.protocol === "enso" &&
    action.action === "balance" &&
    String(action.args.token).toLowerCase() === token.toLowerCase()
  );
}

function expectRuntimeBalanceRoute(
  actions: TestBundleAction[],
  tokenIn: string,
  tokenOut: string,
): void {
  const runtimeBalanceIdx = balanceIndex(actions, tokenIn);
  expect(runtimeBalanceIdx).toBeGreaterThanOrEqual(0);
  expect(actions).not.toContainEqual(
    expect.objectContaining({ args: expect.objectContaining({ method: "routeMulti" }) }),
  );

  expect(actions).toContainEqual({
    protocol: "enso",
    action: "route",
    args: {
      tokenIn,
      tokenOut,
      amountIn: { useOutputOfCallAt: runtimeBalanceIdx },
      slippage: "100",
      ignoreAggregators: ["0x", "kyberswap"],
    },
  });
}

function mockPxCvxHybridSplit(): void {
  vi.mocked(cryptoswap.getDy).mockImplementation((_params: unknown, i: number, j: number, dx: bigint) => {
    if (i === 0 && j === 1) return dx > ONE_ETHER ? (dx * 9n) / 10n : (dx * 11n) / 10n;
    if (i === 1 && j === 0) return dx - (dx / 10n);
    return dx;
  });
  vi.mocked(cryptoswap.findPegPoint).mockReturnValue(ONE_ETHER);
}

describe("route step amounts", () => {
  beforeEach(() => {
    ensoModule.resetEnsoAggregatorCache();
    vi.clearAllMocks();

    vi.mocked(cryptoswap.getDy).mockImplementation((_params: unknown, i: number, j: number, dx: bigint) => {
      if (i === 0 && j === 1) return dx + (dx / 10n);
      if (i === 1 && j === 0) return dx - (dx / 10n);
      return dx;
    });
    vi.mocked(cryptoswap.findPegPoint).mockReturnValue(0n);
    vi.mocked(findPegPoint).mockReturnValue(0n);
    vi.mocked(getCurveGetDy).mockImplementation(async (_pool: string, i: number, j: number, amount: string) => {
      const rawAmount = BigInt(amount);
      if (_pool.toLowerCase() === "0x4dece678ceceb27446b35c672dc7d61f30bad69e") {
        return rawAmount * (10n ** 12n);
      }
      if (i === 0 && j === 1) return rawAmount + (rawAmount / 10n);
      return rawAmount;
    });
    vi.mocked(getCurveGetDyFactory).mockImplementation(async (pool: string, i: number, j: number, amount: string) => {
      const rawAmount = BigInt(amount);
      if (pool.toLowerCase() === "0x4ebdf703948ddcea3b11f675b4d1fba9d2414a14" && i === 0 && j === 1) {
        return rawAmount / 2000n;
      }
      if (pool.toLowerCase() === "0xb576491f1e6e5e62f1d8f26062ee822b40b0e0d4" && i === 0 && j === 1) {
        return rawAmount * 1000n;
      }
      return rawAmount;
    });

    mockGetBundleData.mockResolvedValue(BUNDLE_RESPONSE);
    mockGetAggregators.mockResolvedValue(["0x", "kyberswap", "grapher", "openocean"]);
    mockGetRouteData.mockImplementation(async ({ tokenIn, tokenOut }: { tokenIn: string[]; tokenOut: string[] }) => {
      const input = tokenIn[0]?.toLowerCase();
      const output = tokenOut[0]?.toLowerCase();

      if (input === USDC_ADDRESS.toLowerCase() && output === TOKENS.CVX.toLowerCase()) {
        return { amountOut: "5000000000000000000", tx: { to: "0xroute", data: "0x1", value: "0" }, route: [] };
      }
      if (input === TOKENS.CVXCRV.toLowerCase() && output === TOKENS.CVX.toLowerCase()) {
        return { amountOut: "2000000000000000000", tx: { to: "0xroute", data: "0x2", value: "0" }, route: [] };
      }
      return { amountOut: "1000000000000000000", tx: { to: "0xroute", data: "0x3", value: "0" }, route: [] };
    });

    globalThis.fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (Array.isArray(body)) {
        const result = `0x${BigInt("5250000000000000000").toString(16)}`;
        return {
          ok: true,
          json: async () => body.map((request) => ({ id: request.id, result })),
        } as unknown as Response;
      }
      if (!Array.isArray(body) && body.method === "eth_call") {
        return makeRpcResponse(`0x${BigInt("5250000000000000000").toString(16)}`);
      }
      return makeRpcResponse("0x0");
    }) as unknown as typeof fetch;
  });

  it("shows both underlying amounts for a standard vault-to-vault route", async () => {
    mockGetRouteData.mockResolvedValueOnce({
      amountOut: "900000000000000000",
      tx: { to: "0xroute", data: "0x4", value: "0" },
      route: [],
    });
    mockGetBundleData.mockResolvedValueOnce({
      ...BUNDLE_RESPONSE,
      amountsOut: {
        [VAULT_ADDRESSES.YSCVXCRV.toLowerCase()]: "800000000000000000",
      },
    });

    const result = await fetchVaultToVaultRoute({
      fromAddress: TEST_WALLET,
      sourceVault: VAULT_ADDRESSES.YSCVX,
      targetVault: VAULT_ADDRESSES.YSCVXCRV,
      amountIn: "1000000000000000000",
      slippage: "100",
    });

    expect(result.routeInfo?.steps.map((step) => ({
      token: step.tokenSymbol,
      amount: step.amount,
    }))).toEqual([
      { token: "ysCVX", amount: "1.0000" },
      { token: "CVX", amount: "1.0000" },
      { token: "cvxCRV", amount: "0.9000" },
      { token: "yscvxCRV", amount: "0.8000" },
    ]);
  });

  it("wraps legacy MORPHO before routing through current MORPHO", async () => {
    mockGetRouteData.mockResolvedValueOnce({
      amountOut: "1110269870387989",
      gas: "368151",
      priceImpact: 33,
      tx: { to: "0xroute", data: "0xrouteData", value: "0" },
      route: [],
    });

    const result = await fetchLegacyMorphoWrapRoute({
      fromAddress: TEST_WALLET,
      outputToken: ETH_ADDRESS,
      amountIn: "1162575544199150998",
      slippage: "100",
    });

    expect(mockGetRouteData).toHaveBeenCalledWith(expect.objectContaining({
      fromAddress: TEST_WALLET,
      tokenIn: [MORPHO_TOKEN_ADDRESS],
      tokenOut: [ETH_ADDRESS],
      amountIn: ["1162575544199150998"],
    }));

    expect(mockGetBundleData).not.toHaveBeenCalled();
    expect(result.tx.to).toBe(MORPHO_BUNDLER3_ADDRESS);
    expect(result.tx.data).toBe("0x");
    expect(result.legacyMorphoPermit).toMatchObject({
      token: LEGACY_MORPHO_ADDRESS,
      spender: MORPHO_GENERAL_ADAPTER1_ADDRESS,
      amount: "1162575544199150998",
    });
    expect(result.legacyMorphoPermit?.postPermitCalls).toHaveLength(3);
    expect(result.legacyMorphoPermit?.postPermitCalls[0].to).toBe(MORPHO_GENERAL_ADAPTER1_ADDRESS);
    expect(result.legacyMorphoPermit?.postPermitCalls[1].to).toBe(MORPHO_GENERAL_ADAPTER1_ADDRESS);
    expect(result.legacyMorphoPermit?.postPermitCalls[2].to).toBe(ENSO_ROUTER_V2);
    expect(result.amountsOut[ETH_ADDRESS.toLowerCase()]).toBe("1110269870387989");
    expect(result.priceImpact).toBe(33);
    expect(result.gas).toBe("528151");
    expect(result.routeInfo?.steps.map((step) => step.action)).toEqual(["Wrap", "Swap", "Receive"]);
  });

  it("wraps legacy MORPHO directly when output is current MORPHO", async () => {
    const result = await fetchLegacyMorphoWrapRoute({
      fromAddress: TEST_WALLET,
      outputToken: MORPHO_TOKEN_ADDRESS,
      amountIn: "1000000000000000000",
      slippage: "100",
    });

    expect(mockGetRouteData).not.toHaveBeenCalled();
    expect(mockGetBundleData).not.toHaveBeenCalled();
    expect(result.tx.to).toBe(MORPHO_BUNDLER3_ADDRESS);
    expect(result.legacyMorphoPermit).toMatchObject({
      token: LEGACY_MORPHO_ADDRESS,
      spender: MORPHO_GENERAL_ADAPTER1_ADDRESS,
      amount: "1000000000000000000",
    });
    expect(result.legacyMorphoPermit?.postPermitCalls).toHaveLength(2);
    expect(result.legacyMorphoPermit?.postPermitCalls[0].to).toBe(MORPHO_GENERAL_ADAPTER1_ADDRESS);
    expect(result.legacyMorphoPermit?.postPermitCalls[1].to).toBe(MORPHO_GENERAL_ADAPTER1_ADDRESS);
    expect(result.amountsOut[MORPHO_TOKEN_ADDRESS.toLowerCase()]).toBe("1000000000000000000");
    expect(result.gas).toBe("150000");
    expect(result.routeInfo?.steps.map((step) => step.action)).toEqual(["Wrap", "Receive"]);
  });

  it("wraps legacy MORPHO before depositing into a yld vault", async () => {
    mockGetRouteData.mockResolvedValueOnce({
      amountOut: "27538222472939391973",
      gas: "411888",
      priceImpact: 0,
      tx: { to: "0xroute", data: "0xrouteData", value: "0" },
      route: [],
    });
    mockGetBundleData.mockResolvedValueOnce({
      ...BUNDLE_RESPONSE,
      gas: "0",
      amountsOut: {},
    });
    globalThis.fetch = vi.fn(async () =>
      makeRpcResponse(`0x${BigInt("25000000000000000000").toString(16)}`)
    ) as unknown as typeof fetch;

    const result = await fetchLegacyMorphoZapInRoute({
      fromAddress: TEST_WALLET,
      vaultAddress: VAULT_ADDRESSES.YCVXCRV,
      amountIn: "1162575544199150998",
      slippage: "100",
      underlyingToken: TOKENS.CVXCRV,
    });

    expect(mockGetRouteData).toHaveBeenCalledWith(expect.objectContaining({
      fromAddress: TEST_WALLET,
      tokenIn: [MORPHO_TOKEN_ADDRESS],
      tokenOut: [TOKENS.CVXCRV],
      amountIn: ["1162575544199150998"],
      receiver: ENSO_SHORTCUTS,
    }));

    const actions = lastBundleActions();
    expect(actions).toHaveLength(3);
    expect(actions[0]).toMatchObject({
      protocol: "enso",
      action: "route",
      args: {
        tokenIn: MORPHO_TOKEN_ADDRESS,
        tokenOut: TOKENS.CVXCRV,
        amountIn: "1162575544199150998",
        slippage: "100",
      },
    });
    expect(actions[1]).toMatchObject({
      protocol: "erc4626",
      action: "deposit",
      args: {
        tokenIn: TOKENS.CVXCRV,
        tokenOut: VAULT_ADDRESSES.YCVXCRV,
        amountIn: { useOutputOfCallAt: 0 },
        primaryAddress: VAULT_ADDRESSES.YCVXCRV,
      },
    });
    expect(actions[2]).toMatchObject({
      protocol: "enso",
      action: "slippage",
      args: {
        amountOut: { useOutputOfCallAt: 1 },
        bps: "100",
      },
    });
    expect(result.tx.to).toBe(MORPHO_BUNDLER3_ADDRESS);
    expect(result.tx.data).toBe("0x");
    expect(result.legacyMorphoPermit).toMatchObject({
      token: LEGACY_MORPHO_ADDRESS,
      spender: MORPHO_GENERAL_ADAPTER1_ADDRESS,
      amount: "1162575544199150998",
    });
    expect(result.legacyMorphoPermit?.postPermitCalls).toHaveLength(3);
    expect(result.legacyMorphoPermit?.postPermitCalls[0].to).toBe(MORPHO_GENERAL_ADAPTER1_ADDRESS);
    expect(result.legacyMorphoPermit?.postPermitCalls[1].to).toBe(MORPHO_GENERAL_ADAPTER1_ADDRESS);
    expect(result.legacyMorphoPermit?.postPermitCalls[2].to).toBe(ENSO_ROUTER_V2);
    expect(result.amountsOut[TOKENS.CVXCRV.toLowerCase()]).toBe("27538222472939391973");
    expect(result.amountsOut[VAULT_ADDRESSES.YCVXCRV.toLowerCase()]).toBe("25000000000000000000");
    expect(result.gas).toBe("571888");
    expect(result.routeInfo?.steps.map((step) => step.action)).toEqual(["Wrap", "Swap", "Deposit", "Receive"]);
  });

  it("shows external -> illiquid intermediate amounts", async () => {
    const result = await fetchSpecialTokenToIlliquidRoute({
      fromAddress: TEST_WALLET,
      inputToken: YVUSDC1_ADDRESS,
      outputToken: TOKENS.PXCVX,
      amountIn: "10000000",
      slippage: "100",
    });

    expect(result.routeInfo?.steps.map((step) => ({
      token: step.tokenSymbol,
      amount: step.amount,
    }))).toEqual([
      { token: "yvUSDC-1", amount: "10.0000" },
      { token: "USDC", amount: "10.0000" },
      { token: "CVX", amount: "5.0000" },
      { token: "pxCVX", amount: "5.5000" }, // runtime CVX x 1.1, not the slippage-buffered 4.95 CVX
    ]);

    const actions = lastBundleActions();
    expect(actions[0]).toMatchObject({
      protocol: "erc4626",
      action: "redeem",
      args: {
        tokenIn: YVUSDC1_ADDRESS,
        tokenOut: USDC_ADDRESS,
        amountIn: "10000000",
      },
    });
    expect(actions[1]).toMatchObject({
      protocol: "erc20",
      action: "approve",
      args: {
        token: USDC_ADDRESS.toLowerCase(),
        amount: { useOutputOfCallAt: 0 },
      },
    });
    expect(actions[2]).toMatchObject({
      protocol: "enso",
      action: "call",
      args: {
        method: "exchange_multiple",
        args: expect.arrayContaining([{ useOutputOfCallAt: 0 }]),
      },
    });
    expect(actions).not.toContainEqual(expect.objectContaining({
      protocol: "enso",
      action: "route",
      args: expect.objectContaining({ tokenIn: USDC_ADDRESS }),
    }));
    expect(actions).not.toContainEqual(expect.objectContaining({
      protocol: "erc20",
      action: "transfer",
      args: expect.objectContaining({ token: USDC_ADDRESS }),
    }));
  });

  it("routes all redeemed USDC through exact runtime amount references", async () => {
    await fetchAnyFromErc4626ExternalVaultRoute({
      fromAddress: TEST_WALLET,
      externalVault: YVUSDC1_ADDRESS,
      externalVaultUnderlying: USDC_ADDRESS,
      outputToken: TOKENS.CVX,
      amountIn: "297900852",
      slippage: "100",
      protocolLabel: "Yearn",
    });

    expect(lastBundleActions()).toEqual([
      {
        protocol: "erc4626",
        action: "redeem",
        args: {
          tokenIn: YVUSDC1_ADDRESS,
          tokenOut: USDC_ADDRESS,
          amountIn: "297900852",
          primaryAddress: YVUSDC1_ADDRESS,
        },
      },
      expect.objectContaining({
        protocol: "erc20",
        action: "approve",
        args: expect.objectContaining({
          token: USDC_ADDRESS.toLowerCase(),
          amount: { useOutputOfCallAt: 0 },
        }),
      }),
      expect.objectContaining({
        protocol: "enso",
        action: "call",
        args: expect.objectContaining({ method: "exchange_multiple" }),
      }),
      // Curve pays EnsoShortcuts; without this the Router sees 0 CVX and reverts AmountTooLow.
      { protocol: "enso", action: "balance", args: { token: TOKENS.CVX } },
      {
        protocol: "erc20",
        action: "transfer",
        args: { token: TOKENS.CVX, amount: { useOutputOfCallAt: 3 }, receiver: TEST_WALLET },
      },
    ]);
  });

  it("excludes unsafe aggregators for every dynamic Enso route input", async () => {
    await fetchBundle({
      fromAddress: TEST_WALLET,
      actions: [
        {
          protocol: "erc4626",
          action: "redeem",
          args: {
            tokenIn: "0xvault",
            tokenOut: "0xunderlying",
            amountIn: "1000000000000000000",
            primaryAddress: "0xvault",
          },
        },
        {
          protocol: "enso",
          action: "route",
          args: {
            tokenIn: "0xunderlying",
            tokenOut: "0xtarget",
            amountIn: { useOutputOfCallAt: 0 },
            slippage: "100",
          },
        },
      ],
    });

    expect(lastBundleActions()[1]).toEqual({
      protocol: "enso",
      action: "route",
      args: {
        tokenIn: "0xunderlying",
        tokenOut: "0xtarget",
        amountIn: { useOutputOfCallAt: 0 },
        slippage: "100",
        ignoreAggregators: ["0x", "kyberswap"],
      },
    });
  });

  it("leaves fixed-input Enso routes unrestricted", async () => {
    await fetchBundle({
      fromAddress: TEST_WALLET,
      actions: [
        {
          protocol: "enso",
          action: "route",
          args: {
            tokenIn: "0xwalletToken",
            tokenOut: "0xtarget",
            amountIn: "1000000000000000000",
            slippage: "100",
          },
        },
      ],
    });

    expect(lastBundleActions()[0]).toEqual({
      protocol: "enso",
      action: "route",
      args: {
        tokenIn: "0xwalletToken",
        tokenOut: "0xtarget",
        amountIn: "1000000000000000000",
        slippage: "100",
      },
    });
    expect(mockGetAggregators).not.toHaveBeenCalled();
  });

  it("keeps non-executable dynamic-input estimates unrestricted", async () => {
    await fetchDynamicInputEstimate({
      fromAddress: TEST_WALLET,
      tokenIn: TOKENS.CVX,
      tokenOut: USDC_ADDRESS,
      amountIn: "1000000000000000000",
      slippage: "100",
    });

    expect(mockGetRouteData).toHaveBeenCalledWith(expect.objectContaining({
      tokenIn: [TOKENS.CVX],
      tokenOut: [USDC_ADDRESS],
      ignoreAggregators: undefined,
    }));
  });

  it("uses runtime balances instead of amount-specific routeMulti calldata after void exits", async () => {
    await fetchAnyFromUCrvRoute({
      fromAddress: TEST_WALLET,
      outputToken: USDC_ADDRESS,
      amountIn: ONE_ETHER.toString(),
      slippage: "100",
    });
    expectRuntimeBalanceRoute(lastBundleActions(), LLAMA_AIRFORCE.UCRV_UNDERLYING, USDC_ADDRESS);

    await fetchAnyFromBeefyRoute({
      fromAddress: TEST_WALLET,
      beefyVault: "0x1111111111111111111111111111111111111111",
      beefyVaultUnderlying: TOKENS.CVXCRV,
      beefyVaultSymbol: "mooCvxCrv",
      outputToken: USDC_ADDRESS,
      amountIn: ONE_ETHER.toString(),
      slippage: "100",
    });
    expectRuntimeBalanceRoute(lastBundleActions(), TOKENS.CVXCRV, USDC_ADDRESS);
  });

  it("uses a runtime balance route between yld-vault redemption and external-vault deposit", async () => {
    await fetchYldVaultToExternalVaultRoute({
      fromAddress: TEST_WALLET,
      sourceVault: VAULT_ADDRESSES.YCVXCRV,
      sourceUnderlying: TOKENS.CVXCRV,
      targetVault: YVUSDC1_ADDRESS,
      targetUnderlying: USDC_ADDRESS,
      targetInterface: "erc4626",
      targetSymbol: "yvUSDC-1",
      targetProtocol: "Yearn",
      amountIn: ONE_ETHER.toString(),
      slippage: "100",
    });

    expectRuntimeBalanceRoute(lastBundleActions(), TOKENS.CVXCRV, USDC_ADDRESS);
  });

  it("selects a better dynamic-input-safe Enso route and excludes unsafe aggregators", async () => {
    mockGetRouteData.mockResolvedValueOnce({
      amountOut: "6000000000000000000",
      gas: "1200000",
      priceImpact: 20,
      tx: { to: "0xroute", data: "0xrouteData", value: "0" },
      route: [{ protocol: "grapher", action: "swap" }],
    });

    const result = await fetchAnyFromErc4626ExternalVaultRoute({
      fromAddress: TEST_WALLET,
      externalVault: YVUSDC1_ADDRESS,
      externalVaultUnderlying: USDC_ADDRESS,
      outputToken: TOKENS.CVX,
      amountIn: "297900852",
      slippage: "100",
      protocolLabel: "Yearn",
    });

    expect(mockGetRouteData).toHaveBeenCalledWith(expect.objectContaining({
      tokenIn: [USDC_ADDRESS],
      tokenOut: [TOKENS.CVX],
      ignoreAggregators: ["0x", "kyberswap"],
    }));
    expect(lastBundleActions()).toEqual([
      {
        protocol: "erc4626",
        action: "redeem",
        args: {
          tokenIn: YVUSDC1_ADDRESS,
          tokenOut: USDC_ADDRESS,
          amountIn: "297900852",
          primaryAddress: YVUSDC1_ADDRESS,
        },
      },
      {
        protocol: "enso",
        action: "route",
        args: {
          tokenIn: USDC_ADDRESS,
          tokenOut: TOKENS.CVX,
          amountIn: { useOutputOfCallAt: 0 },
          slippage: "100",
          ignoreAggregators: ["0x", "kyberswap"],
        },
      },
      { protocol: "enso", action: "balance", args: { token: TOKENS.CVX } },
      {
        protocol: "erc20",
        action: "transfer",
        args: { token: TOKENS.CVX, amount: { useOutputOfCallAt: 2 }, receiver: TEST_WALLET },
      },
    ]);
    expect(result.amountsOut[TOKENS.CVX.toLowerCase()]).toBe("6000000000000000000");
    expect(result.routeInfo?.protocols).toEqual(["Yearn", "Grapher"]);
  });

  it("shows external -> yld vault intermediate amounts", async () => {
    const result = await fetchComposableZapInRoute({
      fromAddress: TEST_WALLET,
      inputToken: YVUSDC1_ADDRESS,
      vaultAddress: VAULT_ADDRESSES.YSPXCVX,
      amountIn: "10000000",
      slippage: "100",
    });

    expect(result.routeInfo?.steps.map((step) => ({
      token: step.tokenSymbol,
      amount: step.amount,
    }))).toEqual([
      { token: "yvUSDC-1", amount: "10.0000" },
      { token: "USDC", amount: "10.0000" },
      { token: "CVX", amount: "5.0000" },
      { token: "pxCVX", amount: "5.5000" }, // runtime CVX x 1.1, not the slippage-buffered 4.95 CVX
      { token: "yspxCVX", amount: "5.2500" },
    ]);

    // The paid bundle call still runs exactly once, with the same amountsOut.
    expect(mockGetBundleData).toHaveBeenCalledTimes(1);
    expect(result.amountsOut[VAULT_ADDRESSES.YSPXCVX.toLowerCase()]).toBe("5250000000000000000");
    expect(result.amountsOut[TOKENS.PXCVX.toLowerCase()]).toBe("5500000000000000000");
  });

  it("shows external -> external vault intermediate amounts", async () => {
    const result = await fetchSpecialTokenToExternalVaultRoute({
      fromAddress: TEST_WALLET,
      inputToken: YVUSDC1_ADDRESS,
      outputVault: LLAMA_AIRFORCE.UCVX,
      amountIn: "10000000",
      slippage: "100",
    });

    expect(result.routeInfo?.steps.map((step) => ({
      token: step.tokenSymbol,
      amount: step.amount,
    }))).toEqual([
      { token: "yvUSDC-1", amount: "10.0000" },
      { token: "USDC", amount: "10.0000" },
      { token: "CVX", amount: "5.0000" },
      { token: "pxCVX", amount: "5.5000" }, // runtime CVX x 1.1, not the slippage-buffered 4.95 CVX
      { token: "uCVX", amount: "5.2500" },
    ]);
  });

  it("shows yld vault -> illiquid intermediate amounts", async () => {
    const result = await fetchYldVaultToIlliquidRoute({
      fromAddress: TEST_WALLET,
      sourceVault: VAULT_ADDRESSES.YCVXCRV,
      sourceUnderlying: TOKENS.CVXCRV,
      outputToken: TOKENS.PXCVX,
      amountIn: "1000000000000000000",
      slippage: "100",
    });

    expect(result.routeInfo?.steps.map((step) => ({
      token: step.tokenSymbol,
      amount: step.amount,
    }))).toEqual([
      { token: "ycvxCRV", amount: "1.0000" },
      { token: "cvxCRV", amount: "4.0000" },
      { token: "CVX", amount: "2.0000" },
      { token: "pxCVX", amount: "2.2000" }, // runtime CVX x 1.1, not the slippage-buffered 1.98 CVX
    ]);
  });

  it("shows same-underlying vault-to-vault intermediate amounts", async () => {
    const result = await fetchVaultToVaultRoute({
      fromAddress: TEST_WALLET,
      sourceVault: VAULT_ADDRESSES.YSCVXCRV,
      targetVault: VAULT_ADDRESSES.YCVXCRV,
      amountIn: "1000000000000000000",
      slippage: "100",
    });

    expect((result as { routeInfo?: { steps: Array<{ tokenSymbol: string; amount?: string }> } }).routeInfo?.steps.map((step) => ({
      token: step.tokenSymbol,
      amount: step.amount,
    }))).toEqual([
      { token: "yscvxCRV", amount: "1.0000" },
      { token: "cvxCRV", amount: "1.0000" },
      { token: "ycvxCRV", amount: undefined },
    ]);
  });

  it("keeps yld vault -> pxCVX hybrid split without classifying intermediate CVX as wallet input", async () => {
    mockPxCvxHybridSplit();

    await fetchYldVaultToIlliquidRoute({
      fromAddress: TEST_WALLET,
      sourceVault: VAULT_ADDRESSES.YCVXCRV,
      sourceUnderlying: TOKENS.CVXCRV,
      outputToken: TOKENS.PXCVX,
      amountIn: "1000000000000000000",
      slippage: "100",
    });

    const actions = lastBundleActions();
    expect(fixedErc20Approvals(actions, TOKENS.CVX)).toEqual([]);

    const cvxApprovals = rawApproveCalls(actions, TOKENS.CVX);
    expect(cvxApprovals.map(rawApproveSpender)).toEqual(expect.arrayContaining([
      PIREX.LPXCVX,
      PIREX.PIREX_CVX,
    ]));
    // Swap leg is sized up front; the mint leg takes whatever CVX the swap left (runtime
    // balance) so the slippage buffer can't stay behind at EnsoShortcuts.
    const swapApproval = cvxApprovals.find((action) => rawApproveSpender(action) === PIREX.LPXCVX)!;
    const mintApproval = cvxApprovals.find((action) => rawApproveSpender(action) === PIREX.PIREX_CVX)!;
    expect(typeof rawApproveAmount(swapApproval)).toBe("string");
    expect(BigInt(rawApproveAmount(swapApproval) as string)).toBeGreaterThan(0n);
    const mintAmountRef = rawApproveAmount(mintApproval);
    expect(isOutputRef(mintAmountRef)).toBe(true);
    const remainingCvxRead = actions[(mintAmountRef as { useOutputOfCallAt: number }).useOutputOfCallAt];
    expect(remainingCvxRead).toMatchObject({ protocol: "enso", action: "balance", args: { token: TOKENS.CVX } });
    expect(actions.indexOf(remainingCvxRead)).toBeGreaterThan(actions.indexOf(swapApproval));
    expect(callActions(actions, PIREX.PIREX_CVX, "deposit")[0].args.args).toEqual([mintAmountRef, ENSO_SHORTCUTS, false, expect.any(String)]);
    expect(callActions(actions, PIREX.LPXCVX, "swap")).toHaveLength(1);
    expect(callActions(actions, PIREX.LPXCVX, "unwrap")).toHaveLength(0);
    expect(callActions(actions, PIREX.LPXCVX_CVX_POOL, "exchange")).toHaveLength(0);

    const pxCvxBalanceIdx = balanceIndex(actions, TOKENS.PXCVX);
    expect(pxCvxBalanceIdx).toBeGreaterThan(-1);
    const finalTransfer = actions[actions.length - 1];
    expect(finalTransfer.protocol).toBe("erc20");
    expect(finalTransfer.action).toBe("transfer");
    expect(finalTransfer.args.token).toBe(TOKENS.PXCVX);
    expect(finalTransfer.args.amount).toEqual({ useOutputOfCallAt: pxCvxBalanceIdx });
  });

  it("uses lpxCVX.swap for any token -> pxCVX hybrid routes", async () => {
    mockPxCvxHybridSplit();

    mockGetBundleData.mockResolvedValueOnce({
      ...BUNDLE_RESPONSE,
      amountsOut: {
        [PIREX.PXCVX.toLowerCase()]: "1100000000000000000",
      },
    });

    const result = await fetchAnyToPxCvxRoute({
      fromAddress: TEST_WALLET,
      inputToken: USDC_ADDRESS,
      amountIn: "10000000",
      slippage: "100",
    });

    const actions = lastBundleActions();
    expect(fixedErc20Approvals(actions, TOKENS.CVX)).toEqual([]);

    const cvxApprovals = rawApproveCalls(actions, TOKENS.CVX);
    expect(cvxApprovals.map(rawApproveSpender)).toEqual(expect.arrayContaining([
      PIREX.LPXCVX,
      PIREX.PIREX_CVX,
    ]));
    expect(callActions(actions, PIREX.LPXCVX, "swap")).toHaveLength(1);
    expect(callActions(actions, PIREX.LPXCVX, "unwrap")).toHaveLength(0);
    expect(callActions(actions, PIREX.LPXCVX_CVX_POOL, "exchange")).toHaveLength(0);
    // Fixed 1 CVX swap leg (1.1 pxCVX) + the runtime remainder of the 5 CVX minted 1:1. The mint
    // takes the remaining balance, so the buffered 3.95 CVX mint estimate (5.05) under-reported.
    expect(result.amountsOut[PIREX.PXCVX.toLowerCase()]).toBe("5100000000000000000");

    const pxCvxBalanceIdx = balanceIndex(actions, TOKENS.PXCVX);
    expect(pxCvxBalanceIdx).toBeGreaterThan(-1);
    const finalTransfer = actions[actions.length - 1];
    expect(finalTransfer.protocol).toBe("erc20");
    expect(finalTransfer.action).toBe("transfer");
    expect(finalTransfer.args.token).toBe(PIREX.PXCVX);
    expect(finalTransfer.args.amount).toEqual({ useOutputOfCallAt: pxCvxBalanceIdx });
  });

  it("wraps produced pxCVX through a balance ref for any token -> lpxCVX hybrid routes", async () => {
    mockPxCvxHybridSplit();

    await fetchAnyToLpxCvxRoute({
      fromAddress: TEST_WALLET,
      inputToken: USDC_ADDRESS,
      amountIn: "10000000",
      slippage: "100",
    });

    const actions = lastBundleActions();
    expect(fixedErc20Approvals(actions, TOKENS.CVX)).toEqual([]);

    const pxCvxApprove = actions.find((action) =>
      action.protocol === "erc20" &&
      action.action === "approve" &&
      String(action.args.token).toLowerCase() === PIREX.PXCVX.toLowerCase() &&
      action.args.spender === PIREX.LPXCVX
    );
    expect(pxCvxApprove).toBeDefined();
    expect(isOutputRef(pxCvxApprove?.args.amount)).toBe(true);
    const pxCvxBalanceIdx = (pxCvxApprove!.args.amount as { useOutputOfCallAt: number }).useOutputOfCallAt;
    expect(actions[pxCvxBalanceIdx]).toMatchObject({
      protocol: "enso",
      action: "balance",
      args: { token: PIREX.PXCVX },
    });

    const lpxCvxBalanceIdx = balanceIndex(actions, PIREX.LPXCVX);
    expect(lpxCvxBalanceIdx).toBeGreaterThan(-1);
    const finalTransfer = actions[actions.length - 1];
    expect(finalTransfer.protocol).toBe("erc20");
    expect(finalTransfer.action).toBe("transfer");
    expect(finalTransfer.args.token).toBe(PIREX.LPXCVX);
    expect(finalTransfer.args.amount).toEqual({ useOutputOfCallAt: lpxCvxBalanceIdx });
  });

  it("sends CVX straight to the user for uCVX -> CVX instead of routing CVX into itself", async () => {
    const bundle = await fetchAnyFromUCvxRoute({ fromAddress: TEST_WALLET, outputToken: TOKENS.CVX, amountIn: ONE_ETHER.toString(), slippage: "100" });
    const actions = lastBundleActions();
    expect(actions.some((action) => action.action === "route" && String(action.args.tokenOut).toLowerCase() === TOKENS.CVX.toLowerCase())).toBe(false);
    expect(actions[actions.length - 1]).toMatchObject({ protocol: "erc20", action: "transfer", args: { token: TOKENS.CVX, receiver: TEST_WALLET } });
    expect(BigInt(bundle.amountsOut[TOKENS.CVX.toLowerCase()])).toBeGreaterThan(0n);

    // The Curve leg spends the full redeem output, so both the reported CVX and min_dy
    // come from the unbuffered amount: slippage must only be applied once, by min_dy.
    const redeemed = BigInt(await previewRedeem(LLAMA_AIRFORCE.UCVX, ONE_ETHER.toString()));
    const fullQuote = redeemed - redeemed / 10n; // mocked lpxCVX → CVX rate on the FULL redeem output
    expect(BigInt(bundle.amountsOut[TOKENS.CVX.toLowerCase()])).toBe(fullQuote);
    const exchange = actions.find((action) => action.action === "call" && action.args.method === "exchange")!;
    expect((exchange.args.args as unknown[])[3]).toBe(fullQuote.toString()); // min_dy (calculateMinDy is mocked to identity)
  });

  it("quotes native ETH for uCVX -> ETH so the intent guard can bind the final output", async () => {
    const bundle = await fetchAnyFromUCvxRoute({ fromAddress: TEST_WALLET, outputToken: ETH_ADDRESS, amountIn: ONE_ETHER.toString(), slippage: "100" });
    expect(BigInt(bundle.amountsOut[ETH_ADDRESS.toLowerCase()])).toBeGreaterThan(0n);
    expect(lastBundleActions()[lastBundleActions().length - 1]).toMatchObject({ protocol: "wrapped-native", action: "redeem" });
  });

  describe("wallet input declaration", () => {
    // Router-mode Enso pulls a token from the wallet when an action uses a fixed amount of it:
    // a fixed erc20 approve, or tokenIn with a fixed amountIn (incl. raw calls). Each bundle must
    // declare exactly the user's input — none (empty routeMulti), a different token, or an extra
    // intermediate all produce transactions that pull the wrong funds or revert.
    function declaredInputs(actions: TestBundleAction[]): string[] {
      const declared = new Set<string>();
      for (const action of actions) {
        if (action.protocol === "erc20" && action.action === "approve" && typeof action.args.amount === "string") {
          declared.add(String(action.args.token).toLowerCase());
        }
        if (typeof action.args.tokenIn === "string" && typeof action.args.amountIn === "string") {
          declared.add(String(action.args.tokenIn).toLowerCase());
        }
        // A fixed-amount transfer of a token the bundle hasn't produced reads as a wallet input too.
        if (action.protocol === "erc20" && action.action === "transfer" && typeof action.args.amount === "string") {
          declared.add(String(action.args.token).toLowerCase());
        }
      }
      return [...declared];
    }

    const amount = (100n * ONE_ETHER).toString();
    const cases: Array<[string, string, () => Promise<unknown>]> = [
      ["mooCvxCVX -> USDC", BEEFY.MOO_CVX_CVX, () => fetchAnyFromBeefyRoute({ fromAddress: TEST_WALLET, beefyVault: BEEFY.MOO_CVX_CVX, beefyVaultUnderlying: TOKENS.CVX, beefyVaultSymbol: "mooCvxCVX", outputToken: USDC_ADDRESS, amountIn: amount, slippage: "100" })],
      ["mooCvxCRV -> ysCVX", BEEFY.MOO_CVX_CRV, () => fetchBeefyZapInRoute({ fromAddress: TEST_WALLET, vaultAddress: VAULT_ADDRESSES.YSCVX, beefyVaultAddress: BEEFY.MOO_CVX_CRV, beefyVaultUnderlying: TOKENS.CVXCRV, beefyVaultSymbol: "mooCvxCRV", amountIn: amount, slippage: "100" })],
      ["uCRV -> USDC", LLAMA_AIRFORCE.UCRV, () => fetchAnyFromUCrvRoute({ fromAddress: TEST_WALLET, outputToken: USDC_ADDRESS, amountIn: amount, slippage: "100" })],
      ["uCRV -> ysCVX", LLAMA_AIRFORCE.UCRV, () => fetchUCrvZapInRoute({ fromAddress: TEST_WALLET, vaultAddress: VAULT_ADDRESSES.YSCVX, amountIn: amount, slippage: "100" })],
      ["lpxCVX -> uCVX", TOKENS.LPXCVX, () => fetchSpecialTokenToExternalVaultRoute({ fromAddress: TEST_WALLET, inputToken: TOKENS.LPXCVX, outputVault: LLAMA_AIRFORCE.UCVX, amountIn: amount, slippage: "100" })],
      ["mooCvxCVX -> uCVX", BEEFY.MOO_CVX_CVX, () => fetchSpecialTokenToExternalVaultRoute({ fromAddress: TEST_WALLET, inputToken: BEEFY.MOO_CVX_CVX, outputVault: LLAMA_AIRFORCE.UCVX, amountIn: amount, slippage: "100" })],
      ["mooCvxCVX -> pxCVX", BEEFY.MOO_CVX_CVX, () => fetchSpecialTokenToIlliquidRoute({ fromAddress: TEST_WALLET, inputToken: BEEFY.MOO_CVX_CVX, outputToken: TOKENS.PXCVX, amountIn: amount, slippage: "100" })],
      ["uCRV -> pxCVX", LLAMA_AIRFORCE.UCRV, () => fetchSpecialTokenToIlliquidRoute({ fromAddress: TEST_WALLET, inputToken: LLAMA_AIRFORCE.UCRV, outputToken: TOKENS.PXCVX, amountIn: amount, slippage: "100" })],
      ["uCVX -> USDC", LLAMA_AIRFORCE.UCVX, () => fetchAnyFromUCvxRoute({ fromAddress: TEST_WALLET, outputToken: USDC_ADDRESS, amountIn: amount, slippage: "100" })],
      ["pxCVX -> lpxCVX", TOKENS.PXCVX, () => fetchSpecialTokenToIlliquidRoute({ fromAddress: TEST_WALLET, inputToken: TOKENS.PXCVX, outputToken: TOKENS.LPXCVX, amountIn: amount, slippage: "100" })],
      ["lpxCVX -> pxCVX", TOKENS.LPXCVX, () => fetchSpecialTokenToIlliquidRoute({ fromAddress: TEST_WALLET, inputToken: TOKENS.LPXCVX, outputToken: TOKENS.PXCVX, amountIn: amount, slippage: "100" })],
    ];

    it.each(cases)("%s declares exactly the user's input token", async (_label, input, build) => {
      await build();
      expect(declaredInputs(lastBundleActions())).toEqual([input.toLowerCase()]);
    });
  });

  describe("illiquid and external vault exits to a token other than CVX or ETH", () => {
    const amount = (100n * ONE_ETHER).toString();
    // Unrestricted quotes pay 1.00; the restricted (dynamic-input-safe) aggregators fill 0.985.
    function priceRestrictedLower() {
      mockGetRouteData.mockImplementation(async (request: { tokenIn: string[]; tokenOut: string[]; ignoreAggregators?: string[]; amountIn: string[] }) => {
        const amountIn = BigInt(request.amountIn[0]);
        const restricted = (request.ignoreAggregators?.length ?? 0) > 0;
        return {
          amountOut: restricted ? ((amountIn * 985n) / 1000n).toString() : amountIn.toString(),
          tx: { to: "0xroute", data: "0x1", value: "0" },
          route: [{ action: "swap", protocol: "grapher", tokenIn: request.tokenIn, tokenOut: request.tokenOut }],
        };
      });
    }

    it.each([
      ["lpxCVX -> USDC", () => fetchAnyFromLpxCvxRoute({ fromAddress: TEST_WALLET, outputToken: USDC_ADDRESS, amountIn: amount, slippage: "50" })],
      ["pxCVX -> USDC", () => fetchAnyFromPxCvxRoute({ fromAddress: TEST_WALLET, outputToken: USDC_ADDRESS, amountIn: amount, slippage: "50" })],
      ["uCVX -> USDC", () => fetchAnyFromUCvxRoute({ fromAddress: TEST_WALLET, outputToken: USDC_ADDRESS, amountIn: amount, slippage: "50" })],
    ])("%s reports the final output at the restricted route's quote", async (_label, build) => {
      priceRestrictedLower();
      const bundle = (await build()) as { amountsOut: Record<string, string> };
      const reported = BigInt(bundle.amountsOut[USDC_ADDRESS.toLowerCase()] ?? "0");
      expect(reported).toBeGreaterThan(0n);
      const quotes = mockGetRouteData.mock.calls.map(([request]) => request as { tokenOut: string[]; ignoreAggregators?: string[]; amountIn: string[] });
      const unrestricted = quotes.find((q) => q.tokenOut[0].toLowerCase() === USDC_ADDRESS.toLowerCase() && !(q.ignoreAggregators?.length))!;
      const restricted = quotes.find((q) => q.tokenOut[0].toLowerCase() === USDC_ADDRESS.toLowerCase() && (q.ignoreAggregators?.length ?? 0) > 0)!;
      expect(restricted.ignoreAggregators).toEqual(expect.arrayContaining(["0x", "kyberswap"]));
      expect(restricted.ignoreAggregators).not.toContain("grapher");
      // Reported = what the executed (restricted) route fills, i.e. 98.5% of the unrestricted figure.
      expect(reported).toBe((BigInt(unrestricted.amountIn[0]) * 985n) / 1000n);
    });

    it.each([
      ["uCRV -> USDC", () => fetchAnyFromUCrvRoute({ fromAddress: TEST_WALLET, outputToken: USDC_ADDRESS, amountIn: amount, slippage: "50" })],
      ["mooCvxCVX -> USDC", () => fetchAnyFromBeefyRoute({ fromAddress: TEST_WALLET, beefyVault: BEEFY.MOO_CVX_CVX, beefyVaultUnderlying: TOKENS.CVX, beefyVaultSymbol: "mooCvxCVX", outputToken: USDC_ADDRESS, amountIn: amount, slippage: "50" })],
    ])("%s reports the restricted quote and keeps the route floor on the standalone estimate", async (_label, build) => {
      priceRestrictedLower();
      const bundle = (await build()) as { amountsOut: Record<string, string> };
      const reported = BigInt(bundle.amountsOut[USDC_ADDRESS.toLowerCase()]);
      const floor = lastBundleActions().find((a) => a.protocol === "enso" && a.action === "minamountout")!;
      // standalone estimate = restricted / 0.985; the floor is that estimate minus 5% (slippage 50 bps -> tolerance 5%)
      const standalone = (reported * 1000n) / 985n;
      expect(BigInt(String(floor.args.minAmountOut))).toBe((standalone * 9_500n) / 10_000n);
    });

    it("ysCVX -> yvUSDC-1 prices the target vault's USDC at the restricted quote", async () => {
      priceRestrictedLower();
      const bundle = (await fetchYldVaultToExternalVaultRoute({
        fromAddress: TEST_WALLET,
        sourceVault: VAULT_ADDRESSES.YSCVX,
        sourceUnderlying: TOKENS.CVX,
        targetVault: YVUSDC1_ADDRESS,
        targetUnderlying: USDC_ADDRESS,
        targetInterface: "erc4626",
        targetSymbol: "yvUSDC-1",
        targetProtocol: "Yearn",
        amountIn: amount,
        slippage: "50",
      })) as { amountsOut: Record<string, string> };
      const reported = BigInt(bundle.amountsOut[USDC_ADDRESS.toLowerCase()]);
      const floor = lastBundleActions().find((a) => a.protocol === "enso" && a.action === "minamountout")!;
      expect(BigInt(String(floor.args.minAmountOut))).toBe((((reported * 1000n) / 985n) * 9_500n) / 10_000n);
    });

    it("the restricted estimate refuses to quote when Enso has no dynamic-input-safe aggregator", async () => {
      mockGetAggregators.mockResolvedValue(["0x", "kyberswap"]);
      ensoModule.resetEnsoAggregatorCache();
      const { fetchRestrictedDynamicInputEstimate } = await import("@/lib/enso/api");
      await expect(
        fetchRestrictedDynamicInputEstimate({ fromAddress: TEST_WALLET, tokenIn: TOKENS.CVX, tokenOut: USDC_ADDRESS, amountIn: amount }),
      ).rejects.toThrow(/no dynamic-input-safe aggregator/);
    });

    it("falls back to the unrestricted estimate minus the route floor's tolerance when the restricted quote is unavailable", async () => {
      // The restricted quote (and its /route fallback) is refused; unrestricted quotes keep working.
      const unrestrictedQuote = mockGetRouteData.getMockImplementation()!;
      mockGetRouteData.mockImplementation(async (request: { ignoreAggregators?: string[] }) => {
        if ((request.ignoreAggregators?.length ?? 0) > 0) throw new Error("restricted quote unavailable");
        return unrestrictedQuote(request as never);
      });
      const bundle = (await fetchAnyFromLpxCvxRoute({ fromAddress: TEST_WALLET, outputToken: USDC_ADDRESS, amountIn: amount, slippage: "50" })) as { amountsOut: Record<string, string> };
      const unrestrictedRequest = mockGetRouteData.mock.calls
        .map(([r]) => r as { tokenOut: string[]; ignoreAggregators?: string[] })
        .find((r) => r.tokenOut[0].toLowerCase() === USDC_ADDRESS.toLowerCase() && !(r.ignoreAggregators?.length))!;
      const unrestrictedOut = BigInt(((await unrestrictedQuote(unrestrictedRequest as never)) as { amountOut: string }).amountOut);
      // slippage 50 -> tolerance max(5%, 1.5%) = 5%
      expect(BigInt(bundle.amountsOut[USDC_ADDRESS.toLowerCase()])).toBe((unrestrictedOut * 9_500n) / 10_000n);
    });
  });

  describe("external vault exits to the vault's own underlying and to ETH", () => {
    const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
    const amount = (100n * ONE_ETHER).toString();

    it.each([
      ["mooCvxCRV -> cvxCRV", TOKENS.CVXCRV, () => fetchAnyFromBeefyRoute({ fromAddress: TEST_WALLET, beefyVault: BEEFY.MOO_CVX_CRV, beefyVaultUnderlying: TOKENS.CVXCRV, beefyVaultSymbol: "mooCvxCRV", outputToken: TOKENS.CVXCRV, amountIn: amount, slippage: "100" })],
      ["uCRV -> cvxCRV", TOKENS.CVXCRV, () => fetchAnyFromUCrvRoute({ fromAddress: TEST_WALLET, outputToken: TOKENS.CVXCRV, amountIn: amount, slippage: "100" })],
    ])("%s delivers the underlying to the user and reports it", async (_label, underlying, build) => {
      const bundle = await build() as { amountsOut: Record<string, string> };
      const actions = lastBundleActions();
      expect(BigInt(bundle.amountsOut[underlying.toLowerCase()])).toBeGreaterThan(0n);
      const last = actions[actions.length - 1];
      const deliveredByTransfer = last.protocol === "erc20" && last.action === "transfer" &&
        String(last.args.token).toLowerCase() === underlying.toLowerCase() && last.args.receiver === TEST_WALLET;
      const deliveredByWithdraw = last.action === "call" && (last.args.args as unknown[])[0] === TEST_WALLET;
      expect(deliveredByTransfer || deliveredByWithdraw).toBe(true);
    });

    it.each([
      ["mooCvxCRV -> ETH", () => fetchAnyFromBeefyRoute({ fromAddress: TEST_WALLET, beefyVault: BEEFY.MOO_CVX_CRV, beefyVaultUnderlying: TOKENS.CVXCRV, beefyVaultSymbol: "mooCvxCRV", outputToken: ETH_ADDRESS, amountIn: amount, slippage: "100" })],
      ["uCRV -> ETH", () => fetchAnyFromUCrvRoute({ fromAddress: TEST_WALLET, outputToken: ETH_ADDRESS, amountIn: amount, slippage: "100" })],
    ])("%s estimates the WETH leg it actually executes", async (_label, build) => {
      await build();
      const quotedOutputs = mockGetRouteData.mock.calls.map(([request]) => String((request as { tokenOut: string[] }).tokenOut[0]).toLowerCase());
      expect(quotedOutputs).toContain(WETH);
      expect(quotedOutputs).not.toContain(ETH_ADDRESS.toLowerCase());
    });
  });

  it.each([
    ["lpxCVX", () => fetchAnyFromLpxCvxRoute({ fromAddress: TEST_WALLET, outputToken: ETH_ADDRESS, amountIn: (100n * ONE_ETHER).toString(), slippage: "100" })],
  ])("reports a native-ETH output for %s -> ETH so the intent guard can bind it", async (_label, build) => {
    const bundle = await build() as { amountsOut: Record<string, string> };
    expect(BigInt(bundle.amountsOut[ETH_ADDRESS.toLowerCase()] ?? "0")).toBeGreaterThan(0n);
  });

  describe("bundle invariants across split builders", () => {
    type Ref = { useOutputOfCallAt: number };
    const NON_PRODUCING = new Set(["approve", "transfer", "transferfrom", "slippage", "minamountout"]);

    function collectRefs(value: unknown, out: Ref[] = []): Ref[] {
      if (Array.isArray(value)) value.forEach((item) => collectRefs(item, out));
      else if (isOutputRef(value)) out.push(value);
      else if (value && typeof value === "object") Object.values(value).forEach((item) => collectRefs(item, out));
      return out;
    }

    function collectStrings(value: unknown, out: string[] = []): string[] {
      if (typeof value === "string") out.push(value);
      else if (Array.isArray(value)) value.forEach((item) => collectStrings(item, out));
      else if (value && typeof value === "object") Object.values(value).forEach((item) => collectStrings(item, out));
      return out;
    }

    function producesOutput(action: TestBundleAction): boolean {
      if (NON_PRODUCING.has(action.action)) return false;
      // A raw call only yields an output when its ABI declares a return value. approve/transfer
      // return a bool, which as an amount is 1 wei.
      if (action.protocol === "enso" && action.action === "call") {
        return /\breturns\s*\(/.test(String(action.args.abi)) && !["approve", "transfer", "transferFrom"].includes(String(action.args.method));
      }
      return true;
    }

    function expectBundleInvariants(actions: TestBundleAction[]): void {
      actions.forEach((action, index) => {
        for (const ref of collectRefs(action.args)) {
          // Refs must point backwards at an action that actually yields a value (catches manual index drift).
          expect(ref.useOutputOfCallAt, `actions[${index}] references a later action`).toBeLessThan(index);
          expect(producesOutput(actions[ref.useOutputOfCallAt]),
            `actions[${index}] references actions[${ref.useOutputOfCallAt}] (${actions[ref.useOutputOfCallAt].action}), which has no output`).toBe(true);
        }
        // Enso encodes the string "false" as true for bool params; booleans must be real booleans.
        expect(collectStrings(action.args).filter((value) => value === "true" || value === "false"),
          `actions[${index}] passes a boolean as a string`).toEqual([]);
        if (action.action === "call" && String(action.args.address).toLowerCase() === PIREX.PIREX_CVX.toLowerCase()) {
          // shouldCompound=true would deposit into uCVX owned by EnsoShortcuts instead of minting pxCVX.
          expect((action.args.args as unknown[])[2], `actions[${index}] PirexCvx.deposit must not compound`).toBe(false);
        }
      });

      const last = actions[actions.length - 1];
      if (last.protocol === "erc20" && last.action === "transfer" && isOutputRef(last.args.amount)) {
        expect(actions[last.args.amount.useOutputOfCallAt]).toMatchObject({ action: "balance", args: { token: last.args.token } });
      }
    }

    // When CVX is produced mid-bundle and split between a swap and a mint, the mint must take the
    // runtime CVX left after the swap; a fixed amount sized from a buffered estimate strands the rest.
    function expectMintTakesRemainingCvx(actions: TestBundleAction[], mintTarget: string): void {
      const mint = actions.findIndex((action) =>
        action.action === "call" &&
        String(action.args.address).toLowerCase() === mintTarget.toLowerCase() &&
        (action.args.method === "deposit" || action.args.method === "mint"));
      expect(mint, "expected a mint leg").toBeGreaterThan(-1);
      const amountArg = (actions[mint].args.args as unknown[]).find(isOutputRef);
      expect(amountArg, "mint amount must be a runtime reference").toBeDefined();
      const source = actions[(amountArg as Ref).useOutputOfCallAt];
      expect(source).toMatchObject({ protocol: "enso", action: "balance", args: { token: TOKENS.CVX } });
    }

    const wallet = TEST_WALLET;
    const builders: Array<[string, () => Promise<unknown>, string | null]> = [
      ["USDC -> pxCVX", () => fetchAnyToPxCvxRoute({ fromAddress: wallet, inputToken: USDC_ADDRESS, amountIn: "10000000", slippage: "100" }), PIREX.PIREX_CVX],
      ["USDC -> lpxCVX", () => fetchAnyToLpxCvxRoute({ fromAddress: wallet, inputToken: USDC_ADDRESS, amountIn: "10000000", slippage: "100" }), PIREX.PIREX_CVX],
      ["USDC -> uCVX", () => fetchAnyToExternalVaultRoute({ fromAddress: wallet, inputToken: USDC_ADDRESS, externalVaultAddress: LLAMA_AIRFORCE.UCVX, amountIn: "10000000", slippage: "100" }), PIREX.PIREX_CVX],
      ["USDC -> yspxCVX", () => fetchPxCvxZapInRoute({ fromAddress: wallet, vaultAddress: VAULT_ADDRESSES.YSPXCVX, inputToken: USDC_ADDRESS, amountIn: "10000000", slippage: "100" }), PIREX.PIREX_CVX],
      ["ycvxCRV -> pxCVX", () => fetchYldVaultToIlliquidRoute({ fromAddress: wallet, sourceVault: VAULT_ADDRESSES.YCVXCRV, sourceUnderlying: TOKENS.CVXCRV, outputToken: TOKENS.PXCVX, amountIn: ONE_ETHER.toString(), slippage: "100" }), PIREX.PIREX_CVX],
      // External-vault / lpxCVX zap-ins into non-pxCVX vaults: no mint leg, invariants only.
      ["uCVX -> yscvxCRV", () => fetchUCvxZapInRoute({ fromAddress: wallet, vaultAddress: VAULT_ADDRESSES.YSCVXCRV, amountIn: ONE_ETHER.toString(), slippage: "100" }), null],
      ["aCVX -> yscvxCRV", () => fetchErc4626ExternalVaultZapInRoute({ fromAddress: wallet, vaultAddress: VAULT_ADDRESSES.YSCVXCRV, externalVaultAddress: CONCENTRATOR.ACVX, externalVaultUnderlying: TOKENS.CVX, externalVaultSymbol: "aCVX", externalVaultProtocol: "Concentrator", amountIn: ONE_ETHER.toString(), slippage: "100" }), null],
      ["lpxCVX -> ysCVX", () => fetchLpxCvxZapInRoute({ fromAddress: wallet, vaultAddress: VAULT_ADDRESSES.YSCVX, amountIn: (5n * ONE_ETHER).toString(), slippage: "100" }), null],
    ];

    it.each(builders)("%s keeps references, booleans and transfers valid (swap-only split)", async (_label, build) => {
      await build();
      expectBundleInvariants(lastBundleActions());
    });

    it.each(builders)("%s keeps invariants and mints the remaining runtime CVX under a swap + mint split", async (_label, build, mintTarget) => {
      mockPxCvxHybridSplit();
      // Redeem enough underlying that the CVX estimate clears the mocked 1 CVX peg point.
      vi.mocked(previewRedeem).mockResolvedValue((5n * ONE_ETHER).toString());
      await build();
      const actions = lastBundleActions();
      expectBundleInvariants(actions);
      if (mintTarget) expectMintTakesRemainingCvx(actions, mintTarget);
    });
  });

  it("quotes pxCVX vault -> CVX vault bundles even in development, since the intent guard needs amountsOut", async () => {
    vi.stubEnv("NODE_ENV", "development");
    try {
      await fetchVaultToVaultRoute({
        fromAddress: TEST_WALLET,
        sourceVault: VAULT_ADDRESSES.YSPXCVX,
        targetVault: VAULT_ADDRESSES.YSCVX,
        amountIn: ONE_ETHER.toString(),
        sourceUnderlyingToken: TOKENS.PXCVX,
        targetUnderlyingToken: TOKENS.CVX,
        slippage: "100",
      });
    } finally {
      vi.unstubAllEnvs();
    }
    const config = mockGetBundleData.mock.calls[mockGetBundleData.mock.calls.length - 1][0] as { skipQuote?: boolean };
    expect(config.skipQuote).toBe(false);
  });

  it("refuses to build a pxCVX vault -> vault bundle when the lpxCVX -> CVX quote is zero", async () => {
    // The off-chain Curve maths fails and every RPC endpoint answers an error, so
    // getLpxCvxToCvxSwapRate falls back to zero. That must not become min_dy=0.
    vi.mocked(cryptoswap.getDy).mockImplementationOnce((_params: unknown, i: number, j: number, dx: bigint) => {
      if (i === 1 && j === 0) throw new Error("cryptoswap unavailable");
      return dx;
    });
    const bundleCallsBefore = mockGetBundleData.mock.calls.length;

    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "unavailable" } }),
    }) as unknown as Response));

    try {
      await expect(fetchVaultToVaultRoute({
        fromAddress: TEST_WALLET,
        sourceVault: VAULT_ADDRESSES.YSPXCVX,
        targetVault: VAULT_ADDRESSES.YSCVX,
        amountIn: ONE_ETHER.toString(),
        sourceUnderlyingToken: TOKENS.PXCVX,
        targetUnderlyingToken: TOKENS.CVX,
        slippage: "100",
      })).rejects.toThrow(/Failed to estimate Curve lpxCVX→CVX swap output/);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(mockGetBundleData.mock.calls.length).toBe(bundleCallsBefore);
  });

  describe("yld vault -> external vault sources", () => {
    it("labels the cvxCRV -> pxCVX legs with the conversion engine's steps (yscvxCRV -> uCVX)", async () => {
      const result = await fetchYldVaultToExternalVaultRoute({
        fromAddress: TEST_WALLET,
        sourceVault: VAULT_ADDRESSES.YSCVXCRV,
        sourceUnderlying: TOKENS.CVXCRV,
        targetVault: LLAMA_AIRFORCE.UCVX,
        targetUnderlying: TOKENS.PXCVX,
        targetInterface: "erc4626",
        targetSymbol: "uCVX",
        targetProtocol: "Llama Airforce",
        amountIn: ONE_ETHER.toString(),
        slippage: "100",
      });
      const steps = result.routeInfo?.steps ?? [];
      // Previously a single hardcoded "CVX for pxCVX" step carrying the buffered cvxCRV amount.
      expect(steps.find((step) => step.description === "CVX for pxCVX (hybrid)")).toBeUndefined();
      expect(steps.some((step) => step.tokenSymbol === "cvxCRV" && step.action === "Swap")).toBe(true);
      expect(steps.at(-2)).toMatchObject({ action: "Deposit", tokenSymbol: "pxCVX" });
    });

    it("formats 6-decimal target amounts correctly (ysCVX -> yvUSDC-1)", async () => {
      mockGetRouteData.mockResolvedValue({
        amountOut: "253000000",
        tx: { to: "0xroute", data: "0x1", value: "0" },
        route: [],
      });
      const result = await fetchYldVaultToExternalVaultRoute({
        fromAddress: TEST_WALLET,
        sourceVault: VAULT_ADDRESSES.YSCVX,
        sourceUnderlying: TOKENS.CVX,
        targetVault: YVUSDC1_ADDRESS,
        targetUnderlying: USDC_ADDRESS,
        targetInterface: "erc4626",
        targetSymbol: "yvUSDC-1",
        targetProtocol: "Yearn",
        amountIn: ONE_ETHER.toString(),
        slippage: "100",
      });
      // 18-decimal formatting showed 253 USDC as 0.0000.
      expect(result.routeInfo?.steps.find((step) => step.action === "Deposit")).toMatchObject({ tokenSymbol: "USDC", amount: "253.0000" });
    });

    it("quotes the external vault's shares from its on-chain preview instead of a 1:1 guess (ysCVX -> yvUSDC-1)", async () => {
      mockGetRouteData.mockResolvedValue({
        amountOut: "253000000",
        tx: { to: "0xroute", data: "0x1", value: "0" },
        route: [],
      });
      const result = await fetchYldVaultToExternalVaultRoute({
        fromAddress: TEST_WALLET,
        sourceVault: VAULT_ADDRESSES.YSCVX,
        sourceUnderlying: TOKENS.CVX,
        targetVault: YVUSDC1_ADDRESS,
        targetUnderlying: USDC_ADDRESS,
        targetInterface: "erc4626",
        targetSymbol: "yvUSDC-1",
        targetProtocol: "Yearn",
        amountIn: ONE_ETHER.toString(),
        slippage: "100",
      });
      // The default RPC mock answers previewDeposit with 5.25e18; a 1:1 fallback would report ~253e6.
      expect(result.amountsOut[YVUSDC1_ADDRESS.toLowerCase()]).toBe("5250000000000000000");
    });

    it("fails closed when the external vault's share preview cannot be read (ysCVX -> yvUSDC-1)", async () => {
      mockGetRouteData.mockResolvedValue({
        amountOut: "253000000",
        tx: { to: "0xroute", data: "0x1", value: "0" },
        route: [],
      });
      const previewFetch = globalThis.fetch;
      globalThis.fetch = vi.fn(async (url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (!Array.isArray(body) && body.method === "eth_call" && String(body.params?.[0]?.data).startsWith("0xef8b30f7")) {
          return makeRpcResponse("0x");
        }
        return previewFetch(url, init);
      }) as unknown as typeof fetch;
      await expect(
        fetchYldVaultToExternalVaultRoute({
          fromAddress: TEST_WALLET,
          sourceVault: VAULT_ADDRESSES.YSCVX,
          sourceUnderlying: TOKENS.CVX,
          targetVault: YVUSDC1_ADDRESS,
          targetUnderlying: USDC_ADDRESS,
          targetInterface: "erc4626",
          targetSymbol: "yvUSDC-1",
          targetProtocol: "Yearn",
          amountIn: ONE_ETHER.toString(),
          slippage: "100",
        }),
      ).rejects.toThrow(/Failed to estimate external vault shares/);
      // the failed preview stops the route before the billed bundle compile
      expect(mockGetBundleData).not.toHaveBeenCalled();
    });

    it("delivers CVX to the user on yspxCVX -> CVX and reports the CVX amount", async () => {
      const result = await fetchPxCvxZapOutRoute({
        fromAddress: TEST_WALLET,
        vaultAddress: VAULT_ADDRESSES.YSPXCVX,
        outputToken: TOKENS.CVX,
        amountIn: ONE_ETHER.toString(),
        slippage: "100",
      });
      const actions = lastBundleActions();
      expect(actions[4]).toMatchObject({ action: "call", args: { method: "exchange" } });
      // The raw exchange pays EnsoShortcuts, so the bundle must end by sending that CVX on.
      expect(actions.at(-1)).toEqual({
        protocol: "erc20",
        action: "transfer",
        args: { token: TOKENS.CVX, amount: { useOutputOfCallAt: 4 }, receiver: TEST_WALLET },
      });
      expect(BigInt(result.amountsOut[TOKENS.CVX.toLowerCase()] ?? "0")).toBeGreaterThan(0n);

      // Same rule as the uCVX exit: the exchange spends the full redeem output.
      const redeemed = BigInt(await previewRedeem(VAULT_ADDRESSES.YSPXCVX, ONE_ETHER.toString()));
      const fullQuote = redeemed - redeemed / 10n; // mocked lpxCVX → CVX rate on the FULL redeem output
      expect(BigInt(result.amountsOut[TOKENS.CVX.toLowerCase()])).toBe(fullQuote);
      expect((actions[4].args.args as unknown[])[3]).toBe(fullQuote.toString()); // min_dy
    });

    it("quotes the uCVX -> CVX leg of a zap-in on the unbuffered redeem output", async () => {
      await fetchUCvxZapInRoute({
        fromAddress: TEST_WALLET,
        vaultAddress: VAULT_ADDRESSES.YSCVX,
        amountIn: ONE_ETHER.toString(),
        slippage: "100",
      });
      const redeemed = BigInt(await previewRedeem(LLAMA_AIRFORCE.UCVX, ONE_ETHER.toString()));
      const fullQuote = redeemed - redeemed / 10n; // mocked lpxCVX → CVX rate on the FULL redeem output
      const exchange = lastBundleActions().find((action) => action.action === "call" && action.args.method === "exchange")!;
      expect((exchange.args.args as unknown[])[3]).toBe(fullQuote.toString()); // min_dy
    });

    it("deposits redeemed pxCVX straight into a pxCVX-backed target (yspxCVX -> uCVX)", async () => {
      await fetchYldVaultToExternalVaultRoute({
        fromAddress: TEST_WALLET,
        sourceVault: VAULT_ADDRESSES.YSPXCVX,
        sourceUnderlying: TOKENS.PXCVX,
        targetVault: LLAMA_AIRFORCE.UCVX,
        targetUnderlying: TOKENS.PXCVX,
        targetInterface: "erc4626",
        targetSymbol: "uCVX",
        targetProtocol: "Llama Airforce",
        amountIn: ONE_ETHER.toString(),
        slippage: "100",
      });
      const actions = lastBundleActions();
      expect(actions.map((action) => action.action)).toEqual(["redeem", "balance", "deposit"]);
      expect(actions[1].args).toEqual({ token: TOKENS.PXCVX });
    });

    it("quotes yspxCVX -> a CVX-backed external vault through the lpxCVX CryptoSwap pool", async () => {
      await fetchYldVaultToExternalVaultRoute({
        fromAddress: TEST_WALLET,
        sourceVault: VAULT_ADDRESSES.YSPXCVX,
        sourceUnderlying: TOKENS.PXCVX,
        targetVault: CONCENTRATOR.ACVX,
        targetUnderlying: TOKENS.CVX,
        targetInterface: "erc4626",
        targetSymbol: "aCVX",
        targetProtocol: "Concentrator",
        amountIn: ONE_ETHER.toString(),
        slippage: "100",
      });
      // getCurveGetDy uses int128 get_dy, which the uint256-index lpxCVX pool rejects on-chain.
      expect(vi.mocked(getCurveGetDy).mock.calls.map(([pool]) => String(pool).toLowerCase())).not.toContain(PIREX.LPXCVX_CVX_POOL.toLowerCase());
      expect(callActions(lastBundleActions(), PIREX.LPXCVX_CVX_POOL, "exchange")).toHaveLength(1);
      expect(lastBundleActions().at(-1)).toMatchObject({ action: "deposit", args: { tokenIn: TOKENS.CVX, tokenOut: CONCENTRATOR.ACVX } });
    });

    it.each([
      ["ysCVX", VAULT_ADDRESSES.YSCVX, TOKENS.CVX],
      ["yscvxCRV", VAULT_ADDRESSES.YSCVXCRV, TOKENS.CVXCRV],
    ])("converts %s -> yspxCVX through pxCVX instead of a share-to-share route", async (_label, sourceVault, sourceUnderlying) => {
      await fetchVaultToVaultRoute({
        fromAddress: TEST_WALLET,
        sourceVault,
        targetVault: VAULT_ADDRESSES.YSPXCVX,
        amountIn: ONE_ETHER.toString(),
        sourceUnderlyingToken: sourceUnderlying,
        targetUnderlyingToken: TOKENS.PXCVX,
        slippage: "100",
      });
      const actions = lastBundleActions();
      // A direct Enso route between the share tokens filled through dust on a mainnet fork (~100% loss).
      expect(actions).not.toContainEqual(expect.objectContaining({
        action: "route",
        args: expect.objectContaining({ tokenIn: sourceVault, tokenOut: VAULT_ADDRESSES.YSPXCVX }),
      }));
      expect(actions[0]).toMatchObject({ protocol: "erc4626", action: "redeem", args: { tokenIn: sourceVault } });
      expect(actions.at(-1)).toMatchObject({
        protocol: "erc4626",
        action: "deposit",
        args: { tokenIn: TOKENS.PXCVX, tokenOut: VAULT_ADDRESSES.YSPXCVX },
      });
    });

    const cases: Array<[string, string, string, string, string, "erc4626"]> = [
      ["ysCVX -> aCVX", VAULT_ADDRESSES.YSCVX, TOKENS.CVX, CONCENTRATOR.ACVX, TOKENS.CVX, "erc4626"],
      ["ysCVX -> aCRV", VAULT_ADDRESSES.YSCVX, TOKENS.CVX, CONCENTRATOR.ACRV, TOKENS.CVXCRV, "erc4626"],
      ["ysCVX -> uCVX", VAULT_ADDRESSES.YSCVX, TOKENS.CVX, LLAMA_AIRFORCE.UCVX, TOKENS.PXCVX, "erc4626"],
      ["yscvxCRV -> uCVX", VAULT_ADDRESSES.YSCVXCRV, TOKENS.CVXCRV, LLAMA_AIRFORCE.UCVX, TOKENS.PXCVX, "erc4626"],
    ];

    it.each(cases)("%s builds from the redeemed underlying and deposits the runtime balance", async (_label, source, sourceUnderlying, target, targetUnderlying, targetInterface) => {
      await fetchYldVaultToExternalVaultRoute({
        fromAddress: TEST_WALLET, sourceVault: source, sourceUnderlying, targetVault: target, targetUnderlying,
        targetInterface, targetSymbol: "target", targetProtocol: "test", amountIn: ONE_ETHER.toString(), slippage: "100",
      });
      const actions = lastBundleActions();
      expect(actions[0]).toMatchObject({ protocol: "erc4626", action: "redeem", args: { tokenIn: source, amountIn: ONE_ETHER.toString() } });
      const deposit = actions.find((action) => action.protocol === "erc4626" && action.action === "deposit");
      expect(deposit?.args.tokenOut).toBe(target);
      const amountRef = deposit?.args.amountIn as { useOutputOfCallAt: number };
      expect(actions[amountRef.useOutputOfCallAt]).toMatchObject({ action: "balance", args: { token: targetUnderlying } });
    });
  });

  it.each([
    ["CVX", () => TOKENS.CVX],
    ["an aggregator-routed token", () => USDC_ADDRESS],
  ])("approves the wrapped lpxCVX with a raw call when selling pxCVX for %s", async (_label, outputToken) => {
    await fetchAnyFromPxCvxRoute({
      fromAddress: TEST_WALLET,
      outputToken: outputToken(),
      amountIn: (96n * ONE_ETHER).toString(),
      slippage: "100",
    });

    const actions = lastBundleActions();
    // A fixed erc20 approval of lpxCVX made Enso pull lpxCVX from the wallet as a second input.
    expect(fixedErc20Approvals(actions, PIREX.LPXCVX)).toEqual([]);
    expect(rawApproveCalls(actions, PIREX.LPXCVX).map(rawApproveSpender)).toEqual([PIREX.LPXCVX_CVX_POOL]);
    expect(fixedErc20Approvals(actions, PIREX.PXCVX)).toHaveLength(1);
  });

  it("approves the wrapped lpxCVX with a raw call for pxCVX -> yld vault zaps", async () => {
    await fetchPxCvxTokenZapInRoute({
      fromAddress: TEST_WALLET,
      vaultAddress: VAULT_ADDRESSES.YSCVX,
      amountIn: (96n * ONE_ETHER).toString(),
      slippage: "100",
    });

    const actions = lastBundleActions();
    expect(fixedErc20Approvals(actions, PIREX.LPXCVX)).toEqual([]);
    expect(rawApproveCalls(actions, PIREX.LPXCVX).map(rawApproveSpender)).toEqual([PIREX.LPXCVX_CVX_POOL]);
  });

  describe("output estimates fail closed", () => {
    // A failed quote or RPC read must fail the zap quote instead of reporting a
    // made-up output amount (which becomes both the shown amount and the intent guard's minimum).
    function failQuotesFor(tokenIn: string, tokenOut: string): void {
      mockGetRouteData.mockImplementation(async (request: { tokenIn: string[]; tokenOut: string[] }) => {
        const input = request.tokenIn[0]?.toLowerCase();
        const output = request.tokenOut[0]?.toLowerCase();
        if (input === tokenIn.toLowerCase() && output === tokenOut.toLowerCase()) {
          throw new Error("quote unavailable");
        }
        return { amountOut: "1000000000000000000", tx: { to: "0xroute", data: "0x4", value: "0" }, route: [] };
      });
    }

    function mockRpcReplies(reply: (id: number, data?: string) => Record<string, unknown>): void {
      globalThis.fetch = vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (Array.isArray(body)) {
          return {
            ok: true,
            json: async () => body.map((request: { id: number; params?: Array<{ data?: string }> }) =>
              reply(request.id, request.params?.[0]?.data)),
          } as unknown as Response;
        }
        return { ok: true, json: async () => reply(body.id, body.params?.[0]?.data) } as unknown as Response;
      }) as unknown as typeof fetch;
    }

    const rpcErrorReply = (id: number) => ({ id, error: { code: -32000, message: "x" } });
    const rpcEmptyReply = (id: number) => ({ id, result: "0x" });

    it("fails the uCRV zap when the cvxCRV pre-quote fails", async () => {
      failQuotesFor(USDC_ADDRESS, LLAMA_AIRFORCE.UCRV_UNDERLYING);

      // The quote has no message of its own: the router error for that pair surfaces as-is.
      await expect(fetchAnyToUCrvRoute({
        fromAddress: TEST_WALLET,
        inputToken: USDC_ADDRESS,
        amountIn: "1000000000",
        slippage: "100",
      })).rejects.toThrow(/quote unavailable/);
    });

    it("fails the uCRV zap when the share RPC reads return an error", async () => {
      mockRpcReplies(rpcErrorReply);

      await expect(fetchAnyToUCrvRoute({
        fromAddress: TEST_WALLET,
        inputToken: USDC_ADDRESS,
        amountIn: "1000000000",
        slippage: "100",
      })).rejects.toThrow(/Failed to estimate uCRV shares/);

      // The paid bundle call must not run when a read fails first.
      expect(mockGetBundleData).not.toHaveBeenCalled();
      expect(mockGetRouteData).not.toHaveBeenCalled();
    });

    it("fails the Beefy zap when the underlying pre-quote fails", async () => {
      failQuotesFor(USDC_ADDRESS, TOKENS.CVXCRV);

      await expect(fetchAnyToBeefyRoute({
        fromAddress: TEST_WALLET,
        inputToken: USDC_ADDRESS,
        beefyVault: BEEFY.MOO_CVX_CRV,
        beefyVaultUnderlying: TOKENS.CVXCRV,
        beefyVaultSymbol: "mooCvxCRV",
        amountIn: "1000000000",
        slippage: "100",
      })).rejects.toThrow(/quote unavailable/);
    });

    it("fails the Beefy zap when the pricePerFullShare read returns an error", async () => {
      mockRpcReplies(rpcErrorReply);

      await expect(fetchAnyToBeefyRoute({
        fromAddress: TEST_WALLET,
        inputToken: USDC_ADDRESS,
        beefyVault: BEEFY.MOO_CVX_CRV,
        beefyVaultUnderlying: TOKENS.CVXCRV,
        beefyVaultSymbol: "mooCvxCRV",
        amountIn: "1000000000",
        slippage: "100",
      })).rejects.toThrow(/Failed to estimate Beefy vault shares/);

      // Neither the paid bundle call nor the pre-quote runs when the read fails.
      expect(mockGetBundleData).not.toHaveBeenCalled();
      expect(mockGetRouteData).not.toHaveBeenCalled();
    });

    it("fails the Beefy zap with its estimate message when pricePerFullShare returns 0x", async () => {
      mockRpcReplies(rpcEmptyReply);

      const error = await fetchAnyToBeefyRoute({
        fromAddress: TEST_WALLET,
        inputToken: USDC_ADDRESS,
        beefyVault: BEEFY.MOO_CVX_CRV,
        beefyVaultUnderlying: TOKENS.CVXCRV,
        beefyVaultSymbol: "mooCvxCRV",
        amountIn: "1000000000",
        slippage: "100",
      }).catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/Failed to estimate Beefy vault shares/);
      expect((error as Error).message).not.toMatch(/Cannot convert 0x to a BigInt/);
      expect(mockGetBundleData).not.toHaveBeenCalled();
      expect(mockGetRouteData).not.toHaveBeenCalled();
    });

    it("fails the external vault zap when previewDeposit returns no result", async () => {
      // Only the previewDeposit read fails; every other read answers healthily.
      mockRpcReplies((id, data) =>
        data && data.startsWith("0xef8b30f7")
          ? rpcEmptyReply(id)
          : { id, result: `0x${ONE_ETHER.toString(16)}` });

      await expect(fetchComposableZapInRoute({
        fromAddress: TEST_WALLET,
        inputToken: YVUSDC1_ADDRESS,
        vaultAddress: VAULT_ADDRESSES.YSPXCVX,
        amountIn: "10000000",
        slippage: "100",
      })).rejects.toThrow(/previewDeposit returned no result/);

      // The paid bundle call must not run when the read fails first.
      expect(mockGetBundleData).not.toHaveBeenCalled();
    });

    it("fails the external vault zap for a special token input when previewDeposit returns no result", async () => {
      // Only the previewDeposit read fails; every other read answers healthily.
      mockRpcReplies((id, data) =>
        data && data.startsWith("0xef8b30f7")
          ? rpcEmptyReply(id)
          : { id, result: `0x${ONE_ETHER.toString(16)}` });

      await expect(fetchSpecialTokenToExternalVaultRoute({
        fromAddress: TEST_WALLET,
        inputToken: YVUSDC1_ADDRESS,
        outputVault: LLAMA_AIRFORCE.UCVX,
        amountIn: "10000000",
        slippage: "100",
      })).rejects.toThrow(/previewDeposit returned no result/);

      // The paid bundle call must not run when the read fails first.
      expect(mockGetBundleData).not.toHaveBeenCalled();
    });

    it("fails the legacy MORPHO zap when previewDeposit returns no result", async () => {
      mockGetRouteData.mockResolvedValueOnce({
        amountOut: "27538222472939391973",
        gas: "411888",
        priceImpact: 0,
        tx: { to: "0xroute", data: "0xrouteData", value: "0" },
        route: [],
      });
      // Only the previewDeposit read fails; every other read answers healthily.
      mockRpcReplies((id, data) =>
        data && data.startsWith("0xef8b30f7")
          ? rpcEmptyReply(id)
          : { id, result: `0x${ONE_ETHER.toString(16)}` });

      await expect(fetchLegacyMorphoZapInRoute({
        fromAddress: TEST_WALLET,
        vaultAddress: VAULT_ADDRESSES.YCVXCRV,
        amountIn: "1162575544199150998",
        slippage: "100",
        underlyingToken: TOKENS.CVXCRV,
      })).rejects.toThrow(/previewDeposit returned no result/);

      // The standalone route quote is expected; the paid bundle call is not.
      expect(mockGetRouteData).toHaveBeenCalledTimes(1);
      expect(mockGetBundleData).not.toHaveBeenCalled();
    });

    it("reports uCRV shares and the cvxCRV amount when every read succeeds", async () => {
      const cvxCrvFromQuote = 1_000_000_000_000_000_000n;
      const totalUnderlying = 2_000_000_000_000_000_000n;
      const totalSupply = 1_000_000_000_000_000_000n;
      mockGetRouteData.mockImplementation(async () => ({
        amountOut: cvxCrvFromQuote.toString(),
        tx: { to: "0xroute", data: "0x4", value: "0" },
        route: [],
      }));
      mockRpcReplies((id) => ({
        id,
        result: `0x${(id === 0 ? totalUnderlying : totalSupply).toString(16)}`,
      }));

      const result = await fetchAnyToUCrvRoute({
        fromAddress: TEST_WALLET,
        inputToken: USDC_ADDRESS,
        amountIn: "1000000000",
        slippage: "100",
      });

      const expectedShares = (cvxCrvFromQuote * totalSupply) / totalUnderlying;
      expect(mockGetBundleData).toHaveBeenCalledTimes(1);
      expect(result.amountsOut[LLAMA_AIRFORCE.UCRV.toLowerCase()]).toBe(expectedShares.toString());
      expect(result.amountsOut[LLAMA_AIRFORCE.UCRV_UNDERLYING.toLowerCase()]).toBe(cvxCrvFromQuote.toString());
    });

    it("reports Beefy shares and the underlying amount when every read succeeds", async () => {
      const underlyingFromQuote = 1_000_000_000_000_000_000n;
      const pps = 5_250_000_000_000_000_000n;
      mockGetRouteData.mockResolvedValue({
        amountOut: underlyingFromQuote.toString(),
        tx: { to: "0xroute", data: "0x4", value: "0" },
        route: [],
      });
      mockRpcReplies((id) => ({ id, result: `0x${pps.toString(16)}` }));

      const result = await fetchAnyToBeefyRoute({
        fromAddress: TEST_WALLET,
        inputToken: USDC_ADDRESS,
        beefyVault: BEEFY.MOO_CVX_CRV,
        beefyVaultUnderlying: TOKENS.CVXCRV,
        beefyVaultSymbol: "mooCvxCRV",
        amountIn: "1000000000",
        slippage: "100",
      });

      const expectedShares = (underlyingFromQuote * (10n ** 18n)) / pps;
      expect(mockGetBundleData).toHaveBeenCalledTimes(1);
      expect(result.amountsOut[BEEFY.MOO_CVX_CRV.toLowerCase()]).toBe(expectedShares.toString());
      expect(result.amountsOut[TOKENS.CVXCRV.toLowerCase()]).toBe(underlyingFromQuote.toString());
    });

    it("fails the uCRV -> yld zap when the withdraw preview has no RPC result", async () => {
      mockRpcReplies(rpcErrorReply);

      await expect(fetchUCrvZapInRoute({
        fromAddress: TEST_WALLET,
        vaultAddress: VAULT_ADDRESSES.YSCVX,
        amountIn: ONE_ETHER.toString(),
        slippage: "100",
      })).rejects.toThrow(/Failed to preview uCRV withdraw/);
    });

    it("fails the Beefy -> yld zap when the withdraw preview has no RPC result", async () => {
      mockRpcReplies(rpcErrorReply);

      await expect(fetchBeefyZapInRoute({
        fromAddress: TEST_WALLET,
        vaultAddress: VAULT_ADDRESSES.YSCVX,
        beefyVaultAddress: BEEFY.MOO_CVX_CRV,
        beefyVaultUnderlying: TOKENS.CVXCRV,
        beefyVaultSymbol: "mooCvxCRV",
        amountIn: ONE_ETHER.toString(),
        slippage: "100",
      })).rejects.toThrow(/Failed to preview Beefy withdraw/);
    });
  });
});
