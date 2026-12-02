import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAccount, useReadContract, useReadContracts, useWaitForTransactionReceipt } from "wagmi";
import { parseUnits, stringToHex } from "viem";
import { toast } from "sonner";

import { estimateLikelySettlementAt, isAuctionKickSafe, VaultHarvestPanel } from "@/components/VaultHarvestPanel";
import { PERMISSIONLESS_KEEPER } from "@/config/harvest";
import { TOKENS, VAULT_ADDRESSES } from "@/config/vaults";
import { useDirectWriteContract } from "@/hooks/useDirectWriteContract";
import { useVaultCache } from "@/hooks/useVaultCache";
import { fetchTokenPrices } from "@/lib/enso";

vi.mock("wagmi", () => ({
  useAccount: vi.fn(),
  useReadContract: vi.fn(),
  useReadContracts: vi.fn(),
  useWaitForTransactionReceipt: vi.fn(),
}));
vi.mock("@rainbow-me/rainbowkit", () => ({ useConnectModal: () => ({ openConnectModal: vi.fn() }) }));
vi.mock("@/hooks/useDirectWriteContract", () => ({ useDirectWriteContract: vi.fn() }));
vi.mock("@/hooks/useVaultCache", () => ({ useVaultCache: vi.fn() }));
vi.mock("@/hooks/useTokenMetadata", () => ({ useTokenMetadata: () => ({ token: null }) }));
vi.mock("@/lib/enso", () => ({ fetchTokenPrices: vi.fn(async () => []) }));
vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
  },
}));
vi.mock("next/image", () => ({ default: ({ alt }: { alt: string }) => <span role="img" aria-label={alt} /> }));

const mockUseAccount = vi.mocked(useAccount);
const mockUseReadContract = vi.mocked(useReadContract);
const mockUseReadContracts = vi.mocked(useReadContracts);
const mockUseReceipt = vi.mocked(useWaitForTransactionReceipt);
const mockUseDirectWrite = vi.mocked(useDirectWriteContract);
const mockUseVaultCache = vi.mocked(useVaultCache);
const mockFetchTokenPrices = vi.mocked(fetchTokenPrices);
const writeContractAsync = vi.fn(async () => "0x123" as `0x${string}`);
const refetch = vi.fn();

describe("auction market crossing", () => {
  const params = {
    kicked: 1_000_000n,
    initialAvailable: parseUnits("15.8117", 18),
    startingPrice: 1000n,
    stepDuration: 36n,
    stepDecayRate: 50n,
    fromDecimals: 18,
    fromPriceUsd: 1,
    toPriceUsd: 1 / 6.9559,
  };

  it("uses the contract's raw startingPrice and rounds to the first qualifying step", () => {
    expect(estimateLikelySettlementAt(params)).toBe(1_000_000 + 442 * 36);
    const target = 6.9559 / 1.0045;
    expect((1000 / 15.8117) * 0.995 ** 441).toBeGreaterThan(target);
    expect((1000 / 15.8117) * 0.995 ** 442).toBeLessThanOrEqual(target);
  });

  it("normalizes the auctioned token's decimals", () => {
    expect(estimateLikelySettlementAt({ ...params, fromDecimals: 6, initialAvailable: parseUnits("15.8117", 6) }))
      .toBe(1_000_000 + 442 * 36);
  });

  it("omits an estimate without initial inventory or when crossing is after close", () => {
    expect(estimateLikelySettlementAt({ ...params, initialAvailable: 0n })).toBeUndefined();
    expect(estimateLikelySettlementAt({ ...params, endsAt: 1_000_000 + 441 * 36 })).toBeUndefined();
  });
});

describe("auction kick safety", () => {
  it("blocks kicking when starting value is below market (2 Dec 2026 yscvxCRV incident)", () => {
    expect(isAuctionKickSafe({
      kickableAmount: parseUnits("96.512402331852477599", 18),
      startingPrice: 1000n,
      fromDecimals: 18,
      fromPriceUsd: 1,
      toPriceUsd: 0.0719,
      auctionVersion: "1.0.3",
    })).toBe(false);
  });

  it("allows kicking when starting value is strictly above market", () => {
    expect(isAuctionKickSafe({
      kickableAmount: parseUnits("50", 18),
      startingPrice: 1000n,
      fromDecimals: 18,
      fromPriceUsd: 1,
      toPriceUsd: 0.0719,
      auctionVersion: "1.0.3",
    })).toBe(true);
  });

  it("treats exact market parity as unsafe and requires strictly above market", () => {
    expect(isAuctionKickSafe({
      kickableAmount: parseUnits("100", 18),
      startingPrice: 1000n,
      fromDecimals: 18,
      fromPriceUsd: 1,
      toPriceUsd: 0.1,
    })).toBe(false);
    expect(isAuctionKickSafe({
      kickableAmount: parseUnits("99.99", 18),
      startingPrice: 1000n,
      fromDecimals: 18,
      fromPriceUsd: 1,
      toPriceUsd: 0.1,
    })).toBe(true);
  });

  it("handles WAD-scaled startingPrice for Auction v1.0.5", () => {
    expect(isAuctionKickSafe({
      kickableAmount: parseUnits("96.5124", 18),
      startingPrice: parseUnits("1000", 18),
      fromDecimals: 18,
      fromPriceUsd: 1,
      toPriceUsd: 0.0719,
      auctionVersion: "1.0.5",
    })).toBe(false);
    expect(isAuctionKickSafe({
      kickableAmount: parseUnits("50", 18),
      startingPrice: parseUnits("1000", 18),
      fromDecimals: 18,
      fromPriceUsd: 1,
      toPriceUsd: 0.0719,
      auctionVersion: "1.0.5",
    })).toBe(true);
  });

  it("normalizes non-18-decimal auction tokens", () => {
    expect(isAuctionKickSafe({
      kickableAmount: parseUnits("1000", 6),
      startingPrice: 100n,
      fromDecimals: 6,
      fromPriceUsd: 1,
      toPriceUsd: 2,
    })).toBe(false);
    expect(isAuctionKickSafe({
      kickableAmount: parseUnits("150", 6),
      startingPrice: 100n,
      fromDecimals: 6,
      fromPriceUsd: 1,
      toPriceUsd: 2,
    })).toBe(true);
  });

  it("fails closed when startingPrice, prices, or decimals are missing or invalid", () => {
    const base = {
      kickableAmount: parseUnits("10", 18),
      startingPrice: 1000n,
      fromDecimals: 18 as number | undefined,
      fromPriceUsd: 1,
      toPriceUsd: 0.1,
    };
    expect(isAuctionKickSafe({ ...base, startingPrice: 0n })).toBe(false);
    expect(isAuctionKickSafe({ ...base, fromPriceUsd: 0 })).toBe(false);
    expect(isAuctionKickSafe({ ...base, toPriceUsd: 0 })).toBe(false);
    expect(isAuctionKickSafe({ ...base, fromPriceUsd: Number.NaN })).toBe(false);
    expect(isAuctionKickSafe({ ...base, fromDecimals: undefined })).toBe(false);
    expect(isAuctionKickSafe({ ...base, kickableAmount: 0n, startingPrice: 0n, fromPriceUsd: 0 })).toBe(true);
  });
});

describe("VaultHarvestPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    window.history.replaceState({}, "", "/vaults/yscvx");
    mockUseAccount.mockReturnValue({
      isConnected: true,
      address: "0x0000000000000000000000000000000000000002",
    } as unknown as ReturnType<typeof useAccount>);
    mockUseReceipt.mockReturnValue({ isLoading: false, isSuccess: false } as ReturnType<typeof useWaitForTransactionReceipt>);
    mockUseReadContract.mockReturnValue({ data: undefined, refetch } as unknown as ReturnType<typeof useReadContract>);
    mockUseDirectWrite.mockReturnValue({
      writeContractAsync,
      data: undefined,
      status: "idle",
      error: null,
      reset: vi.fn(),
    } as unknown as ReturnType<typeof useDirectWriteContract>);
    mockUseVaultCache.mockReturnValue({
      data: {
        cvxCrvPrice: 0.05,
        cvxPrice: 1,
        pxCvxPrice: 0.9,
      },
    } as unknown as ReturnType<typeof useVaultCache>);
  });

  it("links a wallet without the payment token to a prefilled Zap", () => {
    vi.stubEnv("NODE_ENV", "development");
    window.history.replaceState({}, "", "/vaults/yscvx?auction-preview=no-balance");
    mockUseReadContracts.mockReturnValue({ data: [], isLoading: false, refetch } as unknown as ReturnType<typeof useReadContracts>);

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVX} />);

    const link = screen.getByRole("link", { name: "Buy CVX" });
    const href = link.getAttribute("href")!;
    expect(href).toContain("/zap?input=0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
    expect(href).toContain(`output=${TOKENS.CVX}`);
    expect(href).toContain("outputAmount=150");
    const params = new URL(href, "https://yldfi.co").searchParams;
    expect(params.has("outputSymbol")).toBe(false);
    expect(params.has("outputDecimals")).toBe(false);
    expect(params.has("outputLogo")).toBe(false);
  });

  it.each(["zero", "failed"])("omits the Zap output target when the auction payment read is %s", (paymentRead) => {
    mockUseReadContract.mockImplementation((parameters) => ({
      data: parameters?.functionName === "auction" ? "0x0000000000000000000000000000000000000001" : undefined,
      refetch,
    }) as unknown as ReturnType<typeof useReadContract>);
    mockUseReadContracts.mockImplementation((parameters) => {
      const contracts = parameters?.contracts as readonly { functionName?: string }[] | undefined;
      return {
        data: contracts?.[0]?.functionName === "isActive"
          ? contracts.map(({ functionName }) => {
            if (functionName === "isActive") return { status: "success", result: true };
            if (functionName === "available") return { status: "success", result: 10n ** 18n };
            if (functionName === "getAmountNeeded" && paymentRead === "failed") return { status: "failure", error: new Error("Read failed") };
            return { status: "success", result: 0n };
          })
          : [],
        isLoading: false,
        refetch,
      } as unknown as ReturnType<typeof useReadContracts>;
    });

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVX} />);

    const href = screen.getByRole("link", { name: "Buy CVX" }).getAttribute("href")!;
    const params = new URL(href, "https://yldfi.co").searchParams;
    expect(params.get("output")).toBe(TOKENS.CVX);
    expect(params.has("outputAmount")).toBe(false);
  });

  it.each([0n, 1n])("requires a positive remaining amount to display an active auction (%s wei)", (available) => {
    mockUseReadContract.mockImplementation((parameters) => ({
      data: parameters?.functionName === "auction" ? "0x0000000000000000000000000000000000000001" : undefined,
      refetch,
    }) as unknown as ReturnType<typeof useReadContract>);
    mockUseReadContracts.mockImplementation((parameters) => {
      const contracts = parameters?.contracts as readonly { functionName?: string }[] | undefined;
      return {
        data: contracts?.[0]?.functionName === "isActive"
          ? contracts.map(({ functionName }) => {
            if (functionName === "isActive") return { status: "success", result: true };
            if (functionName === "available") return { status: "success", result: available };
            return { status: "success", result: 0n };
          })
          : [],
        isLoading: false,
        refetch,
      } as unknown as ReturnType<typeof useReadContracts>;
    });

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVX} />);

    if (available === 0n) {
      expect(screen.queryByText("Auction in progress")).toBeNull();
      expect(screen.queryByRole("link", { name: "Buy CVX" })).toBeNull();
      expect(screen.queryByRole("button", { name: "No CVX balance" })).toBeNull();
      expect(screen.getByRole("button", { name: "Start auction" }).hasAttribute("disabled")).toBe(true);
      expect(screen.getByText("No strategy-owned tokens are waiting for an auction.")).toBeTruthy();
    } else {
      expect(screen.getByText("Auction in progress")).toBeTruthy();
      expect(screen.getByRole("link", { name: "Buy CVX" })).toBeTruthy();
    }
  });

  it("shows ysCVX pending cvxCRV and submits report through the permissionless keeper", () => {
    mockUseReadContract.mockImplementation((parameters) => ({
      data: parameters?.functionName === "auction" ? "0x0000000000000000000000000000000000000001" : undefined,
      refetch,
    }) as unknown as ReturnType<typeof useReadContract>);
    mockUseReadContracts.mockImplementation((parameters) => {
      const contracts = parameters?.contracts as readonly { functionName?: string }[] | undefined;
      return {
        data: contracts?.[0]?.functionName === "isActive"
          ? contracts.map(({ functionName }) => {
            if (functionName === "isActive") return { status: "success", result: false };
            if (functionName === "startingPrice") return { status: "success", result: 60n };
            return { status: "success", result: 0n };
          })
          : [
            { status: "success", result: 16413800000000000000n },
            { status: "success", result: [true, "0x"] },
            { status: "success", result: 4200000000000000000n },
          ],
        isLoading: false,
        refetch,
      } as unknown as ReturnType<typeof useReadContracts>;
    });

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVX} />);

    expect(mockUseReadContracts).toHaveBeenCalledWith(expect.objectContaining({
      contracts: expect.arrayContaining([
        expect.objectContaining({
          functionName: "strategyReportTrigger",
          args: [VAULT_ADDRESSES.YSCVX],
        }),
      ]),
    }));
    expect(screen.getByText("16.4138 cvxCRV")).toBeTruthy();
    expect(screen.getByText("4.2 cvxCRV")).toBeTruthy();
    expect(screen.getByLabelText("Auction route cvxCRV to CVX")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Harvest for vault" }));
    expect(writeContractAsync).toHaveBeenCalledWith(expect.objectContaining({
      address: PERMISSIONLESS_KEEPER,
      functionName: "report",
      args: [VAULT_ADDRESSES.YSCVX],
    }));
  });

  it("explains why claiming is disabled when the report interval has not passed", () => {
    mockUseReadContracts.mockReturnValue({
      data: [
        { status: "success", result: 16413800000000000000n },
        { status: "success", result: [false, "0x2606a10b"] },
        { status: "success", result: 0n },
        { status: "success", result: 1787613911n },
        { status: "success", result: 259200n },
      ],
      isLoading: false,
      refetch,
    } as unknown as ReturnType<typeof useReadContracts>);

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVX} />);

    expect(screen.getByRole("button", { name: "Harvest for vault" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/The strategy can harvest these rewards around/)).toBeTruthy();
    expect(screen.getByText("No strategy-owned tokens are waiting for an auction.")).toBeTruthy();
  });

  it("shows progress toward the minimum reward threshold", () => {
    mockUseReadContract.mockImplementation((parameters) => ({
      data: parameters?.functionName === "minAmountToSell" ? 100n * 10n ** 18n : undefined,
      refetch,
    }) as unknown as ReturnType<typeof useReadContract>);
    mockUseReadContracts.mockReturnValue({
      data: [
        { status: "success", result: 16413800000000000000n },
        { status: "success", result: [false, stringToHex("Not enough pending cvxCRV rewards")] },
        { status: "success", result: 0n },
        { status: "success", result: 0n },
        { status: "success", result: 864000n },
      ],
      isLoading: false,
      refetch,
    } as unknown as ReturnType<typeof useReadContracts>);

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVX} />);

    expect(screen.getByText("16.41 / 100 cvxCRV accumulated by the strategy. It needs more before it can harvest.")).toBeTruthy();
  });

  it.each(["full", "partial", "missing-initial"])("keeps the screenshot auction above market with %s inventory data", (scenario) => {
    const kicked = BigInt(Math.floor(Date.now() / 1000) - (4 * 3600 + 6 * 60));
    const available = parseUnits(scenario === "partial" ? "1" : "15.8117", 18);
    mockUseVaultCache.mockReturnValue({ data: { cvxCrvPrice: 1 / 6.9559 } } as unknown as ReturnType<typeof useVaultCache>);
    mockUseReadContract.mockImplementation((parameters) => ({
      data: parameters?.functionName === "auction" ? "0x0000000000000000000000000000000000000001" : undefined,
      refetch,
    }) as unknown as ReturnType<typeof useReadContract>);
    mockUseReadContracts.mockImplementation((parameters) => {
      const contracts = parameters?.contracts as readonly { functionName?: string }[] | undefined;
      const values: Record<string, unknown> = {
        isActive: true,
        available,
        kicked,
        auctionLength: 86400n,
        startingPrice: 1000n,
        stepDuration: 36n,
        stepDecayRate: 50n,
        auctions: [kicked, 1n, parseUnits("15.8117", 18)],
        getAmountNeeded: available * 80595n / 10000n,
        balanceOf: 0n,
        allowance: 0n,
      };
      return {
        data: contracts?.[0]?.functionName === "isActive"
          ? contracts.map(({ functionName }) => functionName === "auctions" && scenario === "missing-initial"
            ? { status: "failure", error: new Error("Read failed") }
            : { status: "success", result: values[functionName!] })
          : [],
        isLoading: false,
        refetch,
      } as unknown as ReturnType<typeof useReadContracts>;
    });

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVXCRV} />);

    expect(screen.queryByText("Auction is at the current crvUSD/cvxCRV market price")).toBeNull();
    expect(screen.getByText(scenario === "missing-initial"
      ? "Market price estimate unavailable"
      : "Auction will reach the current crvUSD/cvxCRV market price in ~20 mins")).toBeTruthy();
    expect(screen.getByText("8.0595 cvxCRV")).toBeTruthy();
    expect(screen.getByText("≈ 6.9559 cvxCRV")).toBeTruthy();
    expect(screen.getAllByText("per crvUSD")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "No cvxCRV balance" }).hasAttribute("disabled")).toBe(true);
    expect(writeContractAsync).not.toHaveBeenCalled();
  });

  it("shows an active auction timeline and market-price comparison", () => {
    const kicked = BigInt(Math.floor(Date.now() / 1000) - 3_600);
    mockUseReadContract.mockImplementation((parameters) => ({
      data: parameters?.functionName === "auction" ? "0x0000000000000000000000000000000000000001" : undefined,
      refetch,
    }) as unknown as ReturnType<typeof useReadContract>);
    mockUseReadContracts.mockImplementation((parameters) => {
      const contracts = parameters?.contracts as readonly { functionName?: string }[] | undefined;
      const isAuctionStateRead = contracts?.[0]?.functionName === "isActive";
      return {
        data: isAuctionStateRead ? [
          { status: "success", result: true },
          { status: "success", result: 2500000000000000000n },
          { status: "success", result: kicked },
          { status: "success", result: 86400n },
          { status: "success", result: 60n },
          { status: "success", result: 60n },
          { status: "success", result: 150n },
          { status: "success", result: [kicked, 1n, 100n * 10n ** 18n] },
          { status: "success", result: 10n ** 17n },
          { status: "success", result: 10n ** 17n },
          { status: "success", result: 0n },
        ] : [
          { status: "success", result: 16413800000000000000n },
          { status: "success", result: [false, stringToHex("Not enough pending cvxCRV rewards")] },
          { status: "success", result: 0n },
          { status: "success", result: 0n },
          { status: "success", result: 864000n },
        ],
        isLoading: false,
        refetch,
      } as unknown as ReturnType<typeof useReadContracts>;
    });

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVX} />);

    expect(screen.getByText("2.5 cvxCRV")).toBeTruthy();
    expect(screen.getByText("Auction in progress")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Auction in progress" })).toBeNull();
    expect(screen.getByRole("button", { name: "Approve CVX to participate" })).toBeTruthy();
    expect(screen.getByText(/If you’d like to participate, approve CVX first/)).toBeTruthy();
    expect(screen.getByLabelText("Auction timeline")).toBeTruthy();
    expect(screen.getByText("Auction will reach the current cvxCRV/CVX market price in ~2 hrs")).toBeTruthy();
    expect(screen.getByText("Auction now")).toBeTruthy();
    expect(screen.getByText("0.04 CVX")).toBeTruthy();
    expect(screen.getByText("Market")).toBeTruthy();
    expect(screen.getByText("≈ 0.05 CVX")).toBeTruthy();
  });

  it("allows a wallet with the payment token to take part of an attractive auction", () => {
    const account = "0x0000000000000000000000000000000000000002" as const;
    const auction = "0x0000000000000000000000000000000000000001" as const;
    const kicked = BigInt(Math.floor(Date.now() / 1000) - 4 * 3_600);
    mockUseAccount.mockReturnValue({ isConnected: true, address: account } as unknown as ReturnType<typeof useAccount>);
    mockUseReadContract.mockImplementation((parameters) => ({
      data: parameters?.functionName === "auction" ? auction : undefined,
      refetch,
    }) as unknown as ReturnType<typeof useReadContract>);
    mockUseReadContracts.mockImplementation((parameters) => {
      const contracts = parameters?.contracts as readonly { functionName?: string }[] | undefined;
      return {
        data: contracts?.[0]?.functionName === "isActive" ? [
          { status: "success", result: true },
          { status: "success", result: 25n * 10n ** 17n },
          { status: "success", result: kicked },
          { status: "success", result: 86400n },
          { status: "success", result: 60n },
          { status: "success", result: 60n },
          { status: "success", result: 150n },
          { status: "success", result: [kicked, 1n, 100n * 10n ** 18n] },
          { status: "success", result: 10n ** 17n },
          { status: "success", result: 5n * 10n ** 16n },
          { status: "success", result: 5n * 10n ** 16n },
        ] : [
          { status: "success", result: 16413800000000000000n },
          { status: "success", result: [false, stringToHex("Not enough pending cvxCRV rewards")] },
          { status: "success", result: 0n },
          { status: "success", result: 0n },
          { status: "success", result: 864000n },
        ],
        isLoading: false,
        refetch,
      } as unknown as ReturnType<typeof useReadContracts>;
    });

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVX} />);

    expect(screen.getByText(/Swap up to/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Take .* with .*/ }));
    expect(writeContractAsync).toHaveBeenCalledWith(expect.objectContaining({
      address: auction,
      functionName: "take",
      args: [TOKENS.CVXCRV, 1249999999999999987n, account],
    }));
  });

  it("warns before participating when the auction price is above market value", () => {
    const account = "0x0000000000000000000000000000000000000002" as const;
    const auction = "0x0000000000000000000000000000000000000001" as const;
    const kicked = BigInt(Math.floor(Date.now() / 1000) - 4 * 3_600);
    mockUseReadContract.mockImplementation((parameters) => ({
      data: parameters?.functionName === "auction" ? auction : undefined,
      refetch,
    }) as unknown as ReturnType<typeof useReadContract>);
    mockUseReadContracts.mockImplementation((parameters) => {
      const contracts = parameters?.contracts as readonly { functionName?: string }[] | undefined;
      return {
        data: contracts?.[0]?.functionName === "isActive" ? [
          { status: "success", result: true },
          { status: "success", result: 25n * 10n ** 17n },
          { status: "success", result: kicked },
          { status: "success", result: 86400n },
          { status: "success", result: 60n },
          { status: "success", result: 60n },
          { status: "success", result: 150n },
          { status: "success", result: [kicked, 1n, 100n * 10n ** 18n] },
          { status: "success", result: 15n * 10n ** 16n },
          { status: "success", result: 15n * 10n ** 16n },
          { status: "success", result: 15n * 10n ** 16n },
        ] : [
          { status: "success", result: 16413800000000000000n },
          { status: "success", result: [false, stringToHex("Not enough pending cvxCRV rewards")] },
          { status: "success", result: 0n },
          { status: "success", result: 0n },
          { status: "success", result: 864000n },
        ],
        isLoading: false,
        refetch,
      } as unknown as ReturnType<typeof useReadContracts>;
    });

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVX} />);
    fireEvent.click(screen.getByRole("button", { name: /Take .* with .*/ }));

    const warningDialog = screen.getByRole("dialog", { name: "Auction price is above market value" });
    expect(warningDialog).toBeTruthy();
    expect(screen.getByText(/approximately 20% more than the estimated market price/)).toBeTruthy();
    expect(writeContractAsync).not.toHaveBeenCalled();

    fireEvent.click(within(warningDialog).getByRole("button", { name: /Take .* with .*/ }));
    expect(writeContractAsync).toHaveBeenCalledWith(expect.objectContaining({
      address: auction,
      functionName: "take",
      args: [TOKENS.CVXCRV, 25n * 10n ** 17n, account],
    }));
  });

  it("shows an error, not a success toast, when the transaction reverted", () => {
    mockUseReceipt.mockReturnValue({
      isLoading: false,
      isSuccess: true,
      data: { status: "reverted" },
    } as unknown as ReturnType<typeof useWaitForTransactionReceipt>);
    mockUseReadContracts.mockReturnValue({ data: [], isLoading: false, refetch } as unknown as ReturnType<typeof useReadContracts>);

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVX} />);

    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("reverted"));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("shows the success toast when the transaction succeeded", () => {
    mockUseReceipt.mockReturnValue({
      isLoading: false,
      isSuccess: true,
      data: { status: "success" },
    } as unknown as ReturnType<typeof useWaitForTransactionReceipt>);
    mockUseReadContracts.mockReturnValue({ data: [], isLoading: false, refetch } as unknown as ReturnType<typeof useReadContracts>);

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVX} />);

    expect(toast.success).toHaveBeenCalledWith("Harvest report submitted");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("refreshes on-chain reads after a reverted transaction", () => {
    mockUseReceipt.mockReturnValue({
      isLoading: false,
      isSuccess: true,
      data: { status: "reverted" },
    } as unknown as ReturnType<typeof useWaitForTransactionReceipt>);
    mockUseReadContracts.mockReturnValue({ data: [], isLoading: false, refetch } as unknown as ReturnType<typeof useReadContracts>);

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVX} />);

    expect(refetch).toHaveBeenCalled();
  });

  it("hides the auction kick card when kicking would start below market value (yscvxCRV incident)", () => {
    mockUseVaultCache.mockReturnValue({
      data: { cvxCrvPrice: 0.0719, cvxPrice: 2.05, pxCvxPrice: 1.9 },
    } as unknown as ReturnType<typeof useVaultCache>);
    mockUseReadContract.mockImplementation((parameters) => ({
      data: parameters?.functionName === "auction"
        ? "0x5Fb81419f48FeB9C403df43eC1Fd6E035A8dEb60"
        : parameters?.functionName === "version"
          ? "1.0.3"
          : undefined,
      refetch,
    }) as unknown as ReturnType<typeof useReadContract>);
    mockUseReadContracts.mockImplementation((parameters) => {
      const contracts = parameters?.contracts as readonly { functionName?: string }[] | undefined;
      return {
        data: contracts?.[0]?.functionName === "isActive"
          ? contracts.map(({ functionName }) => {
            if (functionName === "isActive") return { status: "success", result: false };
            if (functionName === "startingPrice") return { status: "success", result: 1000n };
            return { status: "success", result: 0n };
          })
          : [
            { status: "success", result: [] },
            { status: "success", result: [false, "0x2606a10b"] },
            { status: "success", result: parseUnits("96.512402331852477599", 18) },
            { status: "success", result: 1796040911n },
            { status: "success", result: 259200n },
          ],
        isLoading: false,
        refetch,
      } as unknown as ReturnType<typeof useReadContracts>;
    });

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVXCRV} />);

    expect(screen.getByText("Vault strategy rewards")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start auction" })).toBeNull();
    expect(screen.queryByLabelText(/Auction route/)).toBeNull();
  });

  it("shows the auction kick card when kicking starts strictly above market value", () => {
    mockUseVaultCache.mockReturnValue({
      data: { cvxCrvPrice: 0.0719, cvxPrice: 2.05, pxCvxPrice: 1.9 },
    } as unknown as ReturnType<typeof useVaultCache>);
    mockUseReadContract.mockImplementation((parameters) => ({
      data: parameters?.functionName === "auction"
        ? "0x5Fb81419f48FeB9C403df43eC1Fd6E035A8dEb60"
        : parameters?.functionName === "version"
          ? "1.0.3"
          : undefined,
      refetch,
    }) as unknown as ReturnType<typeof useReadContract>);
    mockUseReadContracts.mockImplementation((parameters) => {
      const contracts = parameters?.contracts as readonly { functionName?: string }[] | undefined;
      return {
        data: contracts?.[0]?.functionName === "isActive"
          ? contracts.map(({ functionName }) => {
            if (functionName === "isActive") return { status: "success", result: false };
            if (functionName === "startingPrice") return { status: "success", result: 1000n };
            return { status: "success", result: 0n };
          })
          : [
            { status: "success", result: [] },
            { status: "success", result: [false, "0x2606a10b"] },
            { status: "success", result: parseUnits("50", 18) },
            { status: "success", result: 1796040911n },
            { status: "success", result: 259200n },
          ],
        isLoading: false,
        refetch,
      } as unknown as ReturnType<typeof useReadContracts>;
    });

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVXCRV} />);

    const button = screen.getByRole("button", { name: "Start auction" });
    expect(button.hasAttribute("disabled")).toBe(false);
    fireEvent.click(button);
    expect(writeContractAsync).toHaveBeenCalledWith(expect.objectContaining({
      address: VAULT_ADDRESSES.YSCVXCRV,
      functionName: "kickAuction",
      args: ["0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E"],
    }));
  });

  it("hides the kick card when prices or startingPrice cannot be verified", () => {
    mockUseVaultCache.mockReturnValue({ data: undefined } as unknown as ReturnType<typeof useVaultCache>);
    mockUseReadContract.mockImplementation((parameters) => ({
      data: parameters?.functionName === "auction" ? "0x0000000000000000000000000000000000000001" : undefined,
      refetch,
    }) as unknown as ReturnType<typeof useReadContract>);
    mockUseReadContracts.mockImplementation((parameters) => {
      const contracts = parameters?.contracts as readonly { functionName?: string }[] | undefined;
      return {
        data: contracts?.[0]?.functionName === "isActive"
          ? contracts.map(({ functionName }) => {
            if (functionName === "isActive") return { status: "success", result: false };
            if (functionName === "startingPrice") return { status: "success", result: 60n };
            return { status: "success", result: 0n };
          })
          : [
            { status: "success", result: 0n },
            { status: "success", result: [false, "0x2606a10b"] },
            { status: "success", result: parseUnits("10", 18) },
          ],
        isLoading: false,
        refetch,
      } as unknown as ReturnType<typeof useReadContracts>;
    });

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVX} />);

    expect(screen.queryByRole("button", { name: "Start auction" })).toBeNull();
  });

  it("keeps an already-active auction visible even if startingPrice is below current lot market value", () => {
    const kicked = BigInt(Math.floor(Date.now() / 1000) - 60);
    mockUseVaultCache.mockReturnValue({
      data: { cvxCrvPrice: 0.0719, cvxPrice: 2.05, pxCvxPrice: 1.9 },
    } as unknown as ReturnType<typeof useVaultCache>);
    mockUseReadContract.mockImplementation((parameters) => ({
      data: parameters?.functionName === "auction" ? "0x5Fb81419f48FeB9C403df43eC1Fd6E035A8dEb60" : undefined,
      refetch,
    }) as unknown as ReturnType<typeof useReadContract>);
    mockUseReadContracts.mockImplementation((parameters) => {
      const contracts = parameters?.contracts as readonly { functionName?: string }[] | undefined;
      const available = parseUnits("96.5124", 18);
      return {
        data: contracts?.[0]?.functionName === "isActive"
          ? contracts.map(({ functionName }) => {
            if (functionName === "isActive") return { status: "success", result: true };
            if (functionName === "available") return { status: "success", result: available };
            if (functionName === "kicked") return { status: "success", result: kicked };
            if (functionName === "auctionLength") return { status: "success", result: 86400n };
            if (functionName === "startingPrice") return { status: "success", result: 1000n };
            if (functionName === "stepDuration") return { status: "success", result: 36n };
            if (functionName === "stepDecayRate") return { status: "success", result: 50n };
            if (functionName === "auctions") return { status: "success", result: [kicked, 1n, available] };
            if (functionName === "getAmountNeeded") return { status: "success", result: parseUnits("1000", 18) };
            return { status: "success", result: 0n };
          })
          : [
            { status: "success", result: [] },
            { status: "success", result: [false, "0x2606a10b"] },
            { status: "success", result: 0n },
          ],
        isLoading: false,
        refetch,
      } as unknown as ReturnType<typeof useReadContracts>;
    });

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSCVXCRV} />);

    expect(screen.getByText("Auction in progress")).toBeTruthy();
  });

  it("hides only below-market reward tokens on yspxCVX using fetched prices and decimals", async () => {
    const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as const;
    mockFetchTokenPrices.mockResolvedValue([
      { chainId: 1, address: USDC, price: 1, decimals: 6, symbol: "USDC" },
    ]);
    mockUseVaultCache.mockReturnValue({
      data: { cvxCrvPrice: 0.08, cvxPrice: 2, pxCvxPrice: 2 },
    } as unknown as ReturnType<typeof useVaultCache>);
    mockUseReadContract.mockImplementation((parameters) => ({
      data: parameters?.functionName === "auction" ? "0x0000000000000000000000000000000000000001" : undefined,
      refetch,
    }) as unknown as ReturnType<typeof useReadContract>);
    mockUseReadContracts.mockImplementation((parameters) => {
      const contracts = parameters?.contracts as readonly { functionName?: string }[] | undefined;
      return {
        data: contracts?.[0]?.functionName === "isActive"
          ? contracts.map(({ functionName }) => {
            if (functionName === "isActive") return { status: "success", result: false };
            // 100 pxCVX * $2 = $200 starting value
            if (functionName === "startingPrice") return { status: "success", result: 100n };
            return { status: "success", result: 0n };
          })
          : [
            { status: "success", result: [[], []] },
            { status: "success", result: [false, "0x2606a10b"] },
            // 150 USDC ($150 < $200, safe) and 3000 cvxCRV ($240 > $200, unsafe)
            { status: "success", result: [[USDC, TOKENS.CVXCRV], [parseUnits("150", 6), parseUnits("3000", 18)]] },
          ],
        isLoading: false,
        refetch,
      } as unknown as ReturnType<typeof useReadContracts>;
    });

    render(<VaultHarvestPanel vaultAddress={VAULT_ADDRESSES.YSPXCVX} />);

    // cvxCRV ($240 > $200) stays hidden immediately; USDC appears once priced ($150 < $200).
    expect(screen.queryByLabelText("Auction route cvxCRV to pxCVX")).toBeNull();
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: "Start auction" })).toHaveLength(1);
    });
    expect(screen.queryByLabelText("Auction route cvxCRV to pxCVX")).toBeNull();
  });
});
