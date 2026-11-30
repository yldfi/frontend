import { TOKENS, VAULT_ADDRESSES } from "@/config/vaults";

/**
 * What to offer when zaps are unavailable (see zap-availability.ts): a link to
 * Enso's own swap app (Happy Path) and/or the vault's own deposit or withdraw.
 *
 * Checked by hand on Happy Path, 30 Nov 2026: plain tokens to CVX / cvxCRV and
 * straight into ysCVX and yscvxCRV quote normally; anything to pxCVX or yspxCVX
 * quoted a ~100% loss, so no outside link is ever built for the pxCVX family.
 */
const HAPPY_PATH_SWAP_URL = "https://happypath.enso.build/swap";

/** Vaults that Happy Path can enter directly (swap + deposit in one go). */
const DIRECT_ENTRY_VAULTS = new Set<string>([VAULT_ADDRESSES.YSCVX, VAULT_ADDRESSES.YSCVXCRV].map((a) => a.toLowerCase()));

/** Never link to Happy Path for these, in either direction. */
const NO_OUTSIDE_LINK = new Set<string>(
  [TOKENS.PXCVX, TOKENS.LPXCVX, VAULT_ADDRESSES.YSPXCVX].map((a) => a.toLowerCase()),
);

export interface FallbackToken {
  address: string;
  symbol: string;
}

export interface ZapFallbackInput {
  direction: "in" | "out";
  vault: { address: string; symbol: string; assetAddress: string; assetSymbol: string };
  /** The token the user is zapping from (in) or to (out). */
  token: FallbackToken | null;
  amount: string;
  /** Basis points, as stored by useSettings. */
  slippageBps: string;
}

export interface ZapFallbackLink {
  label: string;
  url: string;
}

export interface ZapFallbackPlan {
  /** Happy Path link, shown before the local step for zap in and after it for zap out. */
  link: ZapFallbackLink | null;
  /** The vault's own action: deposit (in) or withdraw (out) of its asset. */
  local: { tab: "deposit" | "withdraw"; label: string };
}

export function happyPathSwapUrl(params: { from: string; to: string; amount?: string; slippageBps?: string }): string {
  const search = new URLSearchParams({ fromChain: "1", fromToken: params.from, toChain: "1", toToken: params.to });
  const amount = params.amount && Number(params.amount) > 0 ? params.amount : undefined;
  if (amount) search.set("amount", amount);
  const bps = Number(params.slippageBps);
  if (Number.isFinite(bps) && bps > 0) search.set("slippage", String(Math.round(bps)));
  return `${HAPPY_PATH_SWAP_URL}?${search.toString()}`;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function zapFallbackPlan(input: ZapFallbackInput): ZapFallbackPlan {
  const { direction, vault, token, amount, slippageBps } = input;
  const local = direction === "in"
    ? { tab: "deposit" as const, label: `Deposit ${vault.assetSymbol} here` }
    : { tab: "withdraw" as const, label: `Withdraw ${vault.assetSymbol} here` };

  const blocked =
    !token ||
    [token.address, vault.address, vault.assetAddress].some((a) => NO_OUTSIDE_LINK.has(a.toLowerCase())) ||
    same(token.address, vault.assetAddress) ||
    same(token.address, vault.address);
  if (blocked) return { link: null, local };

  if (direction === "in") {
    if (DIRECT_ENTRY_VAULTS.has(vault.address.toLowerCase())) {
      return {
        link: {
          label: `Zap ${token.symbol} → ${vault.symbol} on Enso`,
          url: happyPathSwapUrl({ from: token.address, to: vault.address, amount, slippageBps }),
        },
        local,
      };
    }
    return {
      link: {
        label: `Swap ${token.symbol} → ${vault.assetSymbol} on Enso`,
        url: happyPathSwapUrl({ from: token.address, to: vault.assetAddress, amount, slippageBps }),
      },
      local,
    };
  }

  // Out: withdraw the asset here, then swap it. The amount is in vault shares, so leave it to the user.
  return {
    link: {
      label: `Swap ${vault.assetSymbol} → ${token.symbol} on Enso`,
      url: happyPathSwapUrl({ from: vault.assetAddress, to: token.address, slippageBps }),
    },
    local,
  };
}

export interface ZapPageVault {
  id: string;
  address: string;
  symbol: string;
  assetAddress: string;
  assetSymbol: string;
}

/**
 * Zap page: if one side of the pair is a yld vault, the vault's plan with its
 * page as the local step; otherwise a plain Enso swap link (never for the pxCVX
 * family) and no local step.
 */
export function zapPageFallbackPlan(params: {
  from: FallbackToken;
  to: FallbackToken;
  amount: string;
  slippageBps: string;
  vaults: ZapPageVault[];
}): { link: ZapFallbackLink | null; local: { href: string; label: string } | null } {
  const { from, to, amount, slippageBps, vaults } = params;
  const byAddress = (a: string) => vaults.find((v) => same(v.address, a));
  const target = byAddress(to.address);
  const source = byAddress(from.address);
  const vault = target ?? source;
  if (vault) {
    const direction = target ? "in" : "out";
    const plan = zapFallbackPlan({ direction, vault, token: target ? from : to, amount, slippageBps });
    return {
      link: plan.link,
      local: { href: `/vaults/${vault.id}`, label: direction === "in" ? `Deposit ${vault.assetSymbol} on the ${vault.symbol} page` : `Withdraw on the ${vault.symbol} page` },
    };
  }
  const blocked = [from.address, to.address].some((a) => NO_OUTSIDE_LINK.has(a.toLowerCase()));
  return {
    link: blocked ? null : { label: `Swap ${from.symbol} → ${to.symbol} on Enso`, url: happyPathSwapUrl({ from: from.address, to: to.address, amount, slippageBps }) },
    local: null,
  };
}
