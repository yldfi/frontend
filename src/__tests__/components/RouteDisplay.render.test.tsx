import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { RouteDisplay } from "@/components/RouteDisplay";

describe("RouteDisplay rendering", () => {
  it("uses via for deposit steps that already describe the destination", () => {
    const { container } = render(
      <RouteDisplay
        routeInfo={{
          steps: [
            {
              tokenSymbol: "pxCVX",
              amount: "11.3112",
              action: "Deposit",
              description: "pxCVX into uCVX",
              protocol: "Llama Airforce",
            },
          ],
        }}
      />,
    );

    expect(container.textContent).toContain("Deposit pxCVX into uCVX via Llama Airforce");
    expect(container.textContent).not.toContain("Deposit pxCVX into uCVX into Llama Airforce");
  });

  it("shows a per-coin breakdown with shares under a balanced add-liquidity step", () => {
    const { container } = render(
      <RouteDisplay
        routeInfo={{
          steps: [
            {
              tokenSymbol: "yscvxCRV",
              amount: "10,000.0000",
              action: "Add Liquidity",
              description: "balanced CRV + yscvxCRV",
              protocol: "Curve",
              legs: [
                { tokenSymbol: "CRV", tokenAddress: "0xd533a949740bb3306d119cc777fa900ba034cd52", amount: "416.8000", shareBps: 436 },
                { tokenSymbol: "yscvxCRV", tokenAddress: "0xca960e6df1150100586c51382f619efcccf72706", amount: "9,132.0779", shareBps: 9564 },
              ],
            },
          ],
        }}
      />,
    );

    expect(container.textContent).toContain("416.8000CRV");
    expect(container.textContent).toContain("4.4%");
    expect(container.textContent).toContain("9,132.0779yscvxCRV");
    expect(container.textContent).toContain("95.6%");
    // Bulleted, nested rows: no lettered labels.
    expect(container.textContent).not.toContain("a)");
    expect(container.textContent).not.toContain("b)");
    expect(container.textContent?.match(/•/g)).toHaveLength(2);
    // The percentage follows the symbol rather than being pushed to the right edge.
    expect(container.textContent).toContain("416.8000CRV4.4%");
    expect(container.textContent).toContain("9,132.0779yscvxCRV95.6%");
    // Both coins keep their real token logos inside the breakdown.
    expect(screen.getAllByAltText("CRV").map((img) => img.getAttribute("src"))).toContain(
      "/tokens/crv.png",
    );
    expect(screen.getAllByAltText("yscvxCRV").map((img) => img.getAttribute("src"))).toContain(
      "/yscvxcrv-64.png",
    );
  });

  it("hides repeated protocol text on the terminal receive step", () => {    const { container } = render(
      <RouteDisplay
        routeInfo={{
          steps: [
            {
              tokenSymbol: "pxCVX",
              amount: "11.3112",
              action: "Deposit",
              description: "pxCVX into uCVX",
              protocol: "Llama Airforce",
            },
            {
              tokenSymbol: "uCVX",
              amount: "5.0554",
              action: "Receive",
              description: "vault shares",
              protocol: "Llama Airforce",
            },
          ],
        }}
      />,
    );

    expect(container.textContent).toContain("Receive vault shares");
    expect(container.textContent?.match(/Llama Airforce/g)).toHaveLength(1);
  });

  it("preserves explicit split amounts on the first hybrid route step", () => {
    const { container } = render(
      <RouteDisplay
        inputAmount="100000.0000"
        outputAmount="100001.2134"
        routeInfo={{
          steps: [
            {
              tokenSymbol: "CVX",
              amount: "18043.2485",
              action: "Swap",
              description: "CVX for pxCVX",
              protocol: "Curve",
              bonus: 0.0067,
              bonusAmount: "1.2134",
              bonusSymbol: "pxCVX",
            },
            {
              tokenSymbol: "CVX",
              amount: "81956.7515",
              action: "Mint",
              description: "pxCVX with CVX (1:1)",
              protocol: "Pirex",
            },
            {
              tokenSymbol: "pxCVX",
              action: "Receive",
              description: "tokens",
              protocol: "Pirex",
            },
          ],
        }}
      />,
    );

    expect(container.textContent).toContain("18043.2485CVX");
    expect(container.textContent).toContain("81956.7515CVX");
    expect(container.textContent).not.toContain("100000.0000CVXSwap");
    expect(container.textContent).toContain("100001.2134pxCVX");
  });

  it("shows the error with a retry instead of the fallback route when there is no route", () => {
    const onRetry = vi.fn();
    render(<RouteDisplay inputSymbol="CVX" outputSymbol="ysCVX" errorMessage="No route available right now." onRetry={onRetry} />);

    expect(screen.getByText("No route available right now.")).toBeTruthy();
    expect(screen.queryByText("Direct swap")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("keeps the last route visible and explains a failed re-quote", () => {
    const onRetry = vi.fn();
    const { container } = render(
      <RouteDisplay
        routeInfo={{
          steps: [
            {
              tokenSymbol: "yscvxCRV",
              amount: "10,000.0000",
              action: "Swap",
              description: "for CRV",
              protocol: "Maverick",
            },
          ],
        }}
        errorMessage="No route available - insufficient liquidity"
        onRetry={onRetry}
      />,
    );

    expect(container.textContent).toContain("10,000.0000yscvxCRV");
    expect(container.textContent).toContain("Quote failed — showing the last route.");
    expect(container.textContent).toContain("No route available - insufficient liquidity");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("shows returned dust as its own labelled step", () => {
    const { container } = render(
      <RouteDisplay
        routeInfo={{
          steps: [
            {
              tokenSymbol: "yscvxCRV/CRV",
              amount: "9,667.7194",
              action: "Add Liquidity",
              description: "balanced CRV + yscvxCRV",
              protocol: "Curve",
            },
            {
              tokenSymbol: "CRV",
              tokenAddress: "0xd533a949740bb3306d119cc777fa900ba034cd52",
              amount: "0.0141",
              action: "Leftover",
              description: "returned to wallet",
              protocol: "yld",
            },
          ],
        }}
      />,
    );

    expect(container.textContent).toContain("0.0141CRV");
    expect(container.textContent).toContain("Leftover returned to wallet via yld");
    expect(screen.getByAltText("CRV").getAttribute("src")).toBe("/tokens/crv.png");
  });

  it("prefers the loading skeleton over the error while a quote is in flight", () => {
    render(<RouteDisplay inputSymbol="CVX" outputSymbol="ysCVX" isLoading errorMessage="No route available right now." />);

    expect(screen.queryByText("No route available right now.")).toBeNull();
  });

  it("shows the token logo for a known symbol, case-insensitively", () => {
    render(
      <RouteDisplay
        routeInfo={{ steps: [{ tokenSymbol: "Eth", action: "Swap", description: "ETH for CVX", protocol: "Curve" }] }}
      />,
    );

    expect(screen.getByAltText("Eth").getAttribute("src")).toBe("/tokens/eth.png");
  });

  it("maps lpxCVX to the pxCVX logo and the Union tokens to the Llama Airforce logo", () => {
    render(
      <RouteDisplay
        routeInfo={{
          steps: [
            { tokenSymbol: "lpxCVX", action: "Wrap", protocol: "Pirex" },
            { tokenSymbol: "uCVX", action: "Redeem", protocol: "Llama Airforce" },
            { tokenSymbol: "uCRV", action: "Redeem", protocol: "Llama Airforce" },
          ],
        }}
      />,
    );

    expect(screen.getByAltText("lpxCVX").getAttribute("src")).toBe("/tokens/pxcvx.png");
    expect(screen.getByAltText("uCVX").getAttribute("src")).toBe("/tokens/llama-airforce.png");
    expect(screen.getByAltText("uCRV").getAttribute("src")).toBe("/tokens/llama-airforce.png");
  });

  it("maps Yearn v3 symbols to their logo and falls back to the vault config logo", () => {
    render(
      <RouteDisplay
        routeInfo={{
          steps: [
            { tokenSymbol: "yvusdc-1", action: "Redeem", protocol: "Yearn" },
            { tokenSymbol: "yCVX", action: "Deposit", protocol: "yld" },
          ],
        }}
      />,
    );

    expect(screen.getByAltText("yvusdc-1").getAttribute("src")).toBe("/tokens/yearn-v3.svg");
    expect(screen.getByAltText("yCVX").getAttribute("src")).toBe("/ycvx-64.png");
  });

  it("falls back to the symbol initials when a token has no logo", () => {
    render(
      <RouteDisplay
        routeInfo={{ steps: [{ tokenSymbol: "UNKNOWN_TOKEN", action: "Swap", protocol: "Curve" }] }}
      />,
    );

    expect(screen.queryByAltText("UNKNOWN_TOKEN")).toBeNull();
    expect(screen.getByText("UN")).toBeTruthy();
  });

  it("links a known protocol with its display name", () => {
    render(
      <RouteDisplay
        routeInfo={{
          steps: [
            { tokenSymbol: "ETH", action: "Swap", description: "ETH for CVX", protocol: "enso" },
            { tokenSymbol: "CVX", action: "Swap", description: "CVX for pxCVX", protocol: "uniswap_v3" },
          ],
        }}
      />,
    );

    const enso = screen.getByRole("link", { name: /Enso/ });
    expect(enso.getAttribute("href")).toBe("https://enso.build");
    expect(enso.getAttribute("target")).toBe("_blank");

    const uniswap = screen.getByRole("link", { name: /Uniswap V3/ });
    expect(uniswap.getAttribute("href")).toBe("https://uniswap.org");
  });

  it("handles compound protocol names and their links", () => {
    render(
      <RouteDisplay
        routeInfo={{
          steps: [
            { tokenSymbol: "crvUSD", action: "Repay", description: "loan", protocol: "curve llamalend" },
            { tokenSymbol: "crvUSD", action: "Swap", description: "crvUSD for CVX", protocol: "cow swap" },
          ],
        }}
      />,
    );

    expect(screen.getByRole("link", { name: /Curve LlamaLend/ }).getAttribute("href")).toBe("https://www.curve.finance/lend");
    expect(screen.getByRole("link", { name: /CoW Swap/ }).getAttribute("href")).toBe("https://cow.fi");
  });

  it("resolves a protocol name by partial match", () => {
    render(
      <RouteDisplay
        routeInfo={{ steps: [{ tokenSymbol: "ETH", action: "Swap", protocol: "uniswap_v3_pool" }] }}
      />,
    );

    const link = screen.getByRole("link", { name: "Uniswap" });
    expect(link.getAttribute("href")).toBe("https://uniswap.org");
  });

  it("resolves a protocol link by reverse partial match", () => {
    render(
      <RouteDisplay
        routeInfo={{ steps: [{ tokenSymbol: "ETH", action: "Swap", protocol: "uni" }] }}
      />,
    );

    const link = screen.getByRole("link", { name: "Uni" });
    expect(link.getAttribute("href")).toBe("https://uniswap.org");
  });

  it("handles ether.fi, Rocket Pool and sushi name and link variants", () => {
    render(
      <RouteDisplay
        routeInfo={{
          steps: [
            { tokenSymbol: "ETH", action: "Stake", protocol: "ether.fi" },
            { tokenSymbol: "ETH", action: "Stake", protocol: "etherfi" },
            { tokenSymbol: "ETH", action: "Stake", protocol: "rocket pool" },
            { tokenSymbol: "ETH", action: "Stake", protocol: "rocketpool" },
            { tokenSymbol: "ETH", action: "Swap", protocol: "sushi" },
            { tokenSymbol: "ETH", action: "Swap", protocol: "sushiswap" },
          ],
        }}
      />,
    );

    const etherFi = screen.getAllByRole("link", { name: "Ether.fi" });
    expect(etherFi).toHaveLength(2);
    expect(etherFi.every((link) => link.getAttribute("href") === "https://ether.fi")).toBe(true);

    const rocketPool = screen.getAllByRole("link", { name: "Rocket Pool" });
    expect(rocketPool).toHaveLength(2);
    expect(rocketPool.every((link) => link.getAttribute("href") === "https://rocketpool.net")).toBe(true);

    expect(screen.getByRole("link", { name: "Sushi" }).getAttribute("href")).toBe("https://sushi.com");
    expect(screen.getByRole("link", { name: "SushiSwap" }).getAttribute("href")).toBe("https://sushi.com");
  });

  it("capitalizes an unknown protocol and renders it without a link", () => {
    render(
      <RouteDisplay
        routeInfo={{ steps: [{ tokenSymbol: "ETH", action: "Swap", description: "ETH for CVX", protocol: "newprotocol" }] }}
      />,
    );

    expect(screen.getByText("Newprotocol")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Newprotocol/ })).toBeNull();
  });

  it("labels a plain yld deposit as a yld vault", () => {
    const { container } = render(
      <RouteDisplay
        routeInfo={{ steps: [{ tokenSymbol: "CVX", action: "Deposit", protocol: "yld" }] }}
      />,
    );

    expect(container.textContent).toContain("Deposit into yld vault");
  });

  it("renders Curve LP to Stake DAO vault cleanly with linked protocol and no duplicate text", () => {
    const { container } = render(
      <RouteDisplay
        routeInfo={{
          steps: [
            {
              tokenSymbol: "yscvxCRV/CRV",
              amount: "361.4584",
              action: "Deposit",
              description: "into sd-yscvxCRVLP-vault",
              protocol: "Stake DAO",
            },
            {
              tokenSymbol: "sd-yscvxCRVLP-vault",
              amount: "361.4584",
              action: "Receive",
              description: "vault shares",
              protocol: "Stake DAO",
            },
          ],
        }}
      />,
    );

    expect(container.textContent).toContain("361.4584yscvxCRV/CRV");
    expect(container.textContent).toContain("Deposit into sd-yscvxCRVLP-vault via Stake DAO");
    expect(container.textContent).toContain("361.4584sd-yscvxCRVLP-vault");
    expect(container.textContent).toContain("Receive vault shares");
    expect(container.textContent?.match(/Stake DAO/g)).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Stake DAO" }).getAttribute("href")).toBe(
      "https://stakedao.org",
    );
    expect(screen.getByAltText("yscvxCRV/CRV").getAttribute("src")).toBe(
      "/tokens/yscvxcrv-crv-lp.png",
    );
    expect(screen.getByAltText("sd-yscvxCRVLP-vault").getAttribute("src")).toBe(
      "/tokens/yscvxcrv-crv-stakedao.png",
    );
  });
});
