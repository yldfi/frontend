import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useAccount, usePublicClient } from "wagmi";

import { useUniversalZap } from "@/hooks/useUniversalZap";
import {
  fetchAnyFromBeefyRoute,
  fetchAnyFromErc4626ExternalVaultRoute,
  fetchAnyFromLpxCvxRoute,
  fetchAnyFromPxCvxRoute,
  fetchAnyFromUCrvRoute,
  fetchAnyFromUCvxRoute,
  fetchAnyToExternalVaultRoute,
  fetchAnyToLpxCvxRoute,
  fetchAnyToPxCvxRoute,
  fetchExternalVaultZapInRoute,
  fetchLegacyMorphoWrapRoute,
  fetchLegacyMorphoZapInRoute,
  fetchLpxCvxZapInRoute,
  fetchPxCvxTokenZapInRoute,
  fetchPxCvxZapInRoute,
  fetchPxCvxZapOutRoute,
  fetchRoute,
  fetchSpecialTokenToExternalVaultRoute,
  fetchSpecialTokenToIlliquidRoute,
  fetchVaultToVaultRoute,
  fetchYldVaultToExternalVaultRoute,
  fetchYldVaultToIlliquidRoute,
  fetchYscvxCrvLpMigrateRoute,
  fetchYscvxCrvLpZapInRoute,
  fetchYscvxCrvLpZapOutRoute,
  fetchCurveLpMigrateRoute,
  fetchCurveLpZapInRoute,
  fetchCurveLpZapOutRoute,
  fetchVerifiedCurveLpTarget,
  fetchZapInRoute,
  fetchZapOutRoute,
} from "@/lib/enso";
import { TOKENS, VAULT_ADDRESSES, YSCVXCRV_LP } from "@/config/vaults";
import { USDC_ADDRESS, YVUSDC1_ADDRESS } from "@/config/addresses";
import type { EnsoToken } from "@/types/enso";

vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-query")>();
  return { ...actual };
});

vi.mock("@/hooks/useVaultCache", () => ({
  useVaultCache: vi.fn(() => ({ data: undefined })),
}));

vi.mock("@/lib/enso", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/enso")>();
  // The dispatcher calls exactly one builder per (input, output) pair. Every
  // builder rejects so the hook settles on `error` as soon as the chosen one
  // runs — the assertions only care about which builder was called.
  const notStubbed = () => vi.fn(async () => {
    throw new Error("builder not stubbed");
  });
  return {
    ...actual,
    fetchTokenPrices: vi.fn(async (addresses: string[]) =>
      addresses.map((address) => ({ address, price: 1 })),
    ),
    fetchQuote: notStubbed(),
    fetchDynamicInputEstimate: notStubbed(),
    fetchRoute: notStubbed(),
    fetchZapInRoute: notStubbed(),
    fetchZapOutRoute: notStubbed(),
    fetchVaultToVaultRoute: notStubbed(),
    fetchYldVaultToExternalVaultRoute: notStubbed(),
    fetchYldVaultToIlliquidRoute: notStubbed(),
    fetchPxCvxZapInRoute: notStubbed(),
    fetchPxCvxZapOutRoute: notStubbed(),
    fetchExternalVaultZapInRoute: notStubbed(),
    fetchLpxCvxZapInRoute: notStubbed(),
    fetchPxCvxTokenZapInRoute: notStubbed(),
    fetchAnyToPxCvxRoute: notStubbed(),
    fetchAnyToLpxCvxRoute: notStubbed(),
    fetchAnyToExternalVaultRoute: notStubbed(),
    fetchAnyFromPxCvxRoute: notStubbed(),
    fetchAnyFromLpxCvxRoute: notStubbed(),
    fetchAnyFromUCvxRoute: notStubbed(),
    fetchAnyFromErc4626ExternalVaultRoute: notStubbed(),
    fetchAnyFromUCrvRoute: notStubbed(),
    fetchAnyFromBeefyRoute: notStubbed(),
    fetchSpecialTokenToIlliquidRoute: notStubbed(),
    fetchSpecialTokenToExternalVaultRoute: notStubbed(),
    fetchLegacyMorphoWrapRoute: notStubbed(),
    fetchLegacyMorphoZapInRoute: notStubbed(),
    fetchYscvxCrvLpZapInRoute: notStubbed(),
    fetchYscvxCrvLpZapOutRoute: notStubbed(),
    fetchYscvxCrvLpMigrateRoute: notStubbed(),
    fetchCurveLpZapInRoute: notStubbed(),
    fetchCurveLpZapOutRoute: notStubbed(),
    fetchCurveLpMigrateRoute: notStubbed(),
    fetchVerifiedCurveLpTarget: vi.fn(async () => null),
  };
});

const USER = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" as `0x${string}`;
const PPS = 1.137657847235088;

function token(
  address: string,
  symbol: string,
  decimals: number,
  type: EnsoToken["type"] = "base",
): EnsoToken {
  return { address, chainId: 1, symbol, name: symbol, decimals, type };
}

const USDC = token(USDC_ADDRESS, "USDC", 6);
const CVX = token(TOKENS.CVX, "CVX", 18);
const CVXCRV = token(TOKENS.CVXCRV, "cvxCRV", 18);
const PXCVX = token(TOKENS.PXCVX, "pxCVX", 18);
const YVUSDC1 = token(YVUSDC1_ADDRESS, "yvUSDC-1", 6, "defi");
const YSCVXCRV = token(VAULT_ADDRESSES.YSCVXCRV, "yscvxCRV", 18, "defi");
const YSCVX = token(VAULT_ADDRESSES.YSCVX, "ysCVX", 18, "defi");
const CRV = token(TOKENS.CRV, "CRV", 18);
const YSCVX_LP = token(YSCVXCRV_LP.POOL, "yscvxCRV/CRV", 18, "defi");
const STAKEDAO_LP = token(YSCVXCRV_LP.STAKEDAO_VAULT, "sd-yscvxCRVLP-vault", 18, "defi");
const YEARN_LP = token(YSCVXCRV_LP.YEARN_VAULT, "yvCurve-yscvxCRVLP-f", 18, "defi");

/** Every route builder the dispatcher can reach; each one is stubbed to reject. */
const BUILDERS = {
  fetchRoute: vi.mocked(fetchRoute),
  fetchZapInRoute: vi.mocked(fetchZapInRoute),
  fetchZapOutRoute: vi.mocked(fetchZapOutRoute),
  fetchVaultToVaultRoute: vi.mocked(fetchVaultToVaultRoute),
  fetchYldVaultToExternalVaultRoute: vi.mocked(fetchYldVaultToExternalVaultRoute),
  fetchYldVaultToIlliquidRoute: vi.mocked(fetchYldVaultToIlliquidRoute),
  fetchPxCvxZapInRoute: vi.mocked(fetchPxCvxZapInRoute),
  fetchPxCvxZapOutRoute: vi.mocked(fetchPxCvxZapOutRoute),
  fetchExternalVaultZapInRoute: vi.mocked(fetchExternalVaultZapInRoute),
  fetchLpxCvxZapInRoute: vi.mocked(fetchLpxCvxZapInRoute),
  fetchPxCvxTokenZapInRoute: vi.mocked(fetchPxCvxTokenZapInRoute),
  fetchAnyToPxCvxRoute: vi.mocked(fetchAnyToPxCvxRoute),
  fetchAnyToLpxCvxRoute: vi.mocked(fetchAnyToLpxCvxRoute),
  fetchAnyToExternalVaultRoute: vi.mocked(fetchAnyToExternalVaultRoute),
  fetchAnyFromPxCvxRoute: vi.mocked(fetchAnyFromPxCvxRoute),
  fetchAnyFromLpxCvxRoute: vi.mocked(fetchAnyFromLpxCvxRoute),
  fetchAnyFromUCvxRoute: vi.mocked(fetchAnyFromUCvxRoute),
  fetchAnyFromErc4626ExternalVaultRoute: vi.mocked(fetchAnyFromErc4626ExternalVaultRoute),
  fetchAnyFromUCrvRoute: vi.mocked(fetchAnyFromUCrvRoute),
  fetchAnyFromBeefyRoute: vi.mocked(fetchAnyFromBeefyRoute),
  fetchSpecialTokenToIlliquidRoute: vi.mocked(fetchSpecialTokenToIlliquidRoute),
  fetchSpecialTokenToExternalVaultRoute: vi.mocked(fetchSpecialTokenToExternalVaultRoute),
  fetchLegacyMorphoWrapRoute: vi.mocked(fetchLegacyMorphoWrapRoute),
  fetchLegacyMorphoZapInRoute: vi.mocked(fetchLegacyMorphoZapInRoute),
  fetchYscvxCrvLpZapInRoute: vi.mocked(fetchYscvxCrvLpZapInRoute),
  fetchYscvxCrvLpZapOutRoute: vi.mocked(fetchYscvxCrvLpZapOutRoute),
  fetchYscvxCrvLpMigrateRoute: vi.mocked(fetchYscvxCrvLpMigrateRoute),
  fetchCurveLpZapInRoute: vi.mocked(fetchCurveLpZapInRoute),
  fetchCurveLpZapOutRoute: vi.mocked(fetchCurveLpZapOutRoute),
  fetchCurveLpMigrateRoute: vi.mocked(fetchCurveLpMigrateRoute),
};

function expectOnlyBuilder(name: keyof typeof BUILDERS) {
  expect(BUILDERS[name], `${name} should have been called`).toHaveBeenCalled();
  for (const [otherName, mock] of Object.entries(BUILDERS)) {
    if (otherName === name) continue;
    expect(mock, `${otherName} should not have been called`).not.toHaveBeenCalled();
  }
}

function expectNoBuilder() {
  for (const [name, mock] of Object.entries(BUILDERS)) {
    expect(mock, `${name} should not have been called`).not.toHaveBeenCalled();
  }
}

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

async function runQuote(inputToken: EnsoToken, outputToken: EnsoToken, inputAmount: string) {
  const { result } = renderHook(
    () => useUniversalZap({ inputToken, outputToken, inputAmount, slippage: "50" }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.quote || result.current.error).toBeTruthy(), { timeout: 8000 });
  return result.current;
}

describe("useUniversalZap dispatch table", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useAccount).mockReturnValue({ address: USER, isConnected: true } as unknown as ReturnType<typeof useAccount>);
    vi.mocked(usePublicClient).mockReturnValue({
      readContract: vi.fn(async ({ functionName }: { functionName: string }) =>
        functionName === "convertToAssets" ? BigInt(Math.round(PPS * 1e18)) : 0n,
      ),
    } as unknown as ReturnType<typeof usePublicClient>);
  });

  it("external ERC-4626 vault share → yld vault uses the external vault zap-in builder", async () => {
    await runQuote(YVUSDC1, YSCVXCRV, "177.73088");
    expectOnlyBuilder("fetchExternalVaultZapInRoute");
  });

  it("yld vault → plain token uses the zap-out builder", async () => {
    await runQuote(YSCVXCRV, USDC, "100");
    expectOnlyBuilder("fetchZapOutRoute");
  });

  it("plain token → yld vault uses the zap-in builder", async () => {
    await runQuote(USDC, YSCVXCRV, "100");
    expectOnlyBuilder("fetchZapInRoute");
  });

  it("yld vault → yld vault uses the vault-to-vault builder", async () => {
    await runQuote(YSCVXCRV, YSCVX, "1000");
    expectOnlyBuilder("fetchVaultToVaultRoute");
  });

  it("plain token → plain token uses the Enso route builder", async () => {
    await runQuote(USDC, CVX, "100");
    expectOnlyBuilder("fetchRoute");
  });

  it("plain token → pxCVX uses the pxCVX output builder", async () => {
    await runQuote(USDC, PXCVX, "100");
    expectOnlyBuilder("fetchAnyToPxCvxRoute");
  });

  it("pxCVX → plain token uses the pxCVX input builder", async () => {
    await runQuote(PXCVX, USDC, "100");
    expectOnlyBuilder("fetchAnyFromPxCvxRoute");
  });

  it("vault underlying → its own vault is a direct deposit with no builder", async () => {
    await runQuote(CVXCRV, YSCVXCRV, "100");
    expectNoBuilder();
  });

  it("CRV → Curve yscvxCRV/CRV LP uses the balanced LP zap-in builder (never fetchRoute)", async () => {
    await runQuote(CRV, YSCVX_LP, "1000");
    expectOnlyBuilder("fetchYscvxCrvLpZapInRoute");
  });

  it("CRV → Stake DAO yscvxCRV/CRV vault uses the balanced LP zap-in builder", async () => {
    await runQuote(CRV, STAKEDAO_LP, "1000");
    expectOnlyBuilder("fetchYscvxCrvLpZapInRoute");
  });

  it("yscvxCRV → Yearn yscvxCRV/CRV vault uses the balanced LP zap-in builder (not fetchZapOutRoute)", async () => {
    await runQuote(YSCVXCRV, YEARN_LP, "1000");
    expectOnlyBuilder("fetchYscvxCrvLpZapInRoute");
  });

  it("Stake DAO yscvxCRV/CRV vault → CRV uses the heavy-side LP zap-out builder", async () => {
    await runQuote(STAKEDAO_LP, CRV, "1000");
    expectOnlyBuilder("fetchYscvxCrvLpZapOutRoute");
  });

  it("Curve yscvxCRV/CRV LP → Stake DAO vault uses the 1:1 LP migrate builder", async () => {
    await runQuote(YSCVX_LP, STAKEDAO_LP, "1000");
    expectOnlyBuilder("fetchYscvxCrvLpMigrateRoute");
  });

  it("USDC → verified generic Curve Stake DAO vault uses fetchCurveLpZapInRoute", async () => {
    const genericSd = token("0xD4467fBCBd3511112D2FD1af667E745D4987C8eb", "sd-crvUSDUSDC", 18, "defi");
    vi.mocked(fetchVerifiedCurveLpTarget).mockImplementation(async (addr) =>
      addr.toLowerCase() === genericSd.address.toLowerCase()
        ? {
            address: genericSd.address as `0x${string}`,
            kind: "erc4626",
            protocol: "Stake DAO",
            lpToken: "0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E",
            pool: "0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E",
            isOneToOne: true,
            poolVariant: "legacy",
            coins: [USDC_ADDRESS as `0x${string}`, "0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E"],
            coinDecimals: [6, 18],
            supportsBalancedZap: true,
            symbol: "sd-crvUSDUSDC",
            name: "Stake DAO crvUSD/USDC Vault",
          }
        : null,
    );
    await runQuote(USDC, genericSd, "100");
    expectOnlyBuilder("fetchCurveLpZapInRoute");
  });

  it("verified generic Curve Convex token → USDC uses fetchCurveLpZapOutRoute", async () => {
    const genericCvx = token("0x75A2F59eC37c18962c53b0244D60B53f749DF25E", "cvxcrvUSDUSDC", 18, "defi");
    vi.mocked(fetchVerifiedCurveLpTarget).mockImplementation(async (addr) =>
      addr.toLowerCase() === genericCvx.address.toLowerCase()
        ? {
            address: genericCvx.address as `0x${string}`,
            kind: "convex",
            protocol: "Convex",
            lpToken: "0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E",
            pool: "0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E",
            convexPid: 182,
            isOneToOne: true,
            poolVariant: "legacy",
            coins: [USDC_ADDRESS as `0x${string}`, "0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E"],
            coinDecimals: [6, 18],
            supportsBalancedZap: true,
            symbol: "cvxcrvUSDUSDC",
            name: "Convex crvUSD/USDC",
          }
        : null,
    );
    await runQuote(genericCvx, USDC, "100");
    expectOnlyBuilder("fetchCurveLpZapOutRoute");
  });

  it("verified generic Curve Stake DAO → Convex (same LP) uses fetchCurveLpMigrateRoute", async () => {
    const genericSd = token("0xD4467fBCBd3511112D2FD1af667E745D4987C8eb", "sd-crvUSDUSDC", 18, "defi");
    const genericCvx = token("0x75A2F59eC37c18962c53b0244D60B53f749DF25E", "cvxcrvUSDUSDC", 18, "defi");
    vi.mocked(fetchVerifiedCurveLpTarget).mockImplementation(async (addr) => {
      if (addr.toLowerCase() === genericSd.address.toLowerCase()) {
        return {
          address: genericSd.address as `0x${string}`,
          kind: "erc4626",
          protocol: "Stake DAO",
          lpToken: "0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E",
          pool: "0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E",
          isOneToOne: true,
          poolVariant: "legacy",
          coins: [USDC_ADDRESS as `0x${string}`, "0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E"],
          coinDecimals: [6, 18],
          supportsBalancedZap: true,
          symbol: "sd-crvUSDUSDC",
          name: "Stake DAO crvUSD/USDC Vault",
        };
      }
      if (addr.toLowerCase() === genericCvx.address.toLowerCase()) {
        return {
          address: genericCvx.address as `0x${string}`,
          kind: "convex",
          protocol: "Convex",
          lpToken: "0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E",
          pool: "0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E",
          convexPid: 182,
          isOneToOne: true,
          poolVariant: "legacy",
          coins: [USDC_ADDRESS as `0x${string}`, "0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E"],
          coinDecimals: [6, 18],
          supportsBalancedZap: true,
          symbol: "cvxcrvUSDUSDC",
          name: "Convex crvUSD/USDC",
        };
      }
      return null;
    });
    await runQuote(genericSd, genericCvx, "100");
    expectOnlyBuilder("fetchCurveLpMigrateRoute");
  });
});
