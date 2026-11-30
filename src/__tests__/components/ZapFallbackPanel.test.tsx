import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ZapFallbackPanel } from "@/components/ZapFallbackPanel";

const link = { label: "Zap ETH → ysCVX on Enso", url: "https://happypath.enso.build/swap?fromChain=1" };

describe("ZapFallbackPanel", () => {
  it("shows the neutral message, the Enso link and the local action for zap in", () => {
    const onLocalAction = vi.fn();
    render(<ZapFallbackPanel direction="in" plan={{ link, local: { tab: "deposit", label: "Deposit CVX here" } }} onLocalAction={onLocalAction} />);
    expect(screen.getByText("Zaps are temporarily unavailable.")).toBeTruthy();
    const anchor = screen.getByRole("link", { name: /Zap ETH → ysCVX on Enso/ });
    expect(anchor.getAttribute("href")).toBe(link.url);
    expect(anchor.getAttribute("target")).toBe("_blank");
    expect(anchor.getAttribute("rel")).toContain("noopener");
    fireEvent.click(screen.getByRole("button", { name: "Deposit CVX here" }));
    expect(onLocalAction).toHaveBeenCalledWith("deposit");
  });

  it("puts the withdraw step first for zap out", () => {
    render(<ZapFallbackPanel direction="out" plan={{ link: { label: "Swap CVX → ETH on Enso", url: "https://happypath.enso.build/swap" }, local: { tab: "withdraw", label: "Withdraw CVX here" } }} onLocalAction={() => undefined} />);
    const withdraw = screen.getByRole("button", { name: "Withdraw CVX here" });
    const swap = screen.getByRole("link", { name: /Swap CVX → ETH on Enso/ });
    expect(withdraw.compareDocumentPosition(swap) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("offers only the local action when there is no safe outside link", () => {
    render(<ZapFallbackPanel direction="in" plan={{ link: null, local: { tab: "deposit", label: "Deposit pxCVX here" } }} onLocalAction={() => undefined} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByRole("button", { name: "Deposit pxCVX here" })).toBeTruthy();
  });

  it("links the vault page on the zap page", () => {
    render(<ZapFallbackPanel direction="in" plan={{ link, local: { label: "Deposit CVX on the ysCVX page" } }} localHref="/vaults/yscvx" />);
    expect(screen.getByRole("link", { name: "Deposit CVX on the ysCVX page" }).getAttribute("href")).toBe("/vaults/yscvx");
  });
});
