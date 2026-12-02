# Hide below-market auction kick card — 2 December 2026

## What changed

`VaultHarvestPanel` (`src/components/VaultHarvestPanel.tsx`) now evaluates `isAuctionKickSafe` for every inactive, kickable auction item (`!auctionState.active && item.amount > 0n`) and hides the auction card (`return null`) unless kicking the lot would start strictly above current market value:

- Computes the immediate step-0 auction value in USD as `startingWantTokens * toPriceUsd`, where `startingWantTokens` respects Yearn `Auction.version()` (whole payment tokens on `v1.0.3`/`v1.0.4`, WAD `1e18`-scaled on `v1.0.5`).
- Computes the kickable lot's market value in USD as `formatUnits(kickableAmount, fromDecimals) * fromPriceUsd`.
- **Fail closed:** hides the kick card whenever `initialValueUsd <= marketValueUsd`, or when `startingPrice`, `version()` (while loading), `fromDecimals`, or either token's USD price is missing/unavailable.
- For dynamic `yspxcvx` reward tokens not present in `/api/vaults` (`useVaultCache`), fetches price and decimals via `fetchTokenPrices` (refreshed every 60 s) and fails closed until resolved.
- Leaves already-active auctions (`auctionState.active === true`) and empty kickable states (`item.amount === 0n`, button already disabled) visible.

## Why

On 2 December 2026 (block `26541037`, tx `0xfa340dcd…`), `yscvxCRV`'s auction (`0x5Fb81419f48FeB9C403df43eC1Fd6E035A8dEb60`, `v1.0.3`, `startingPrice = 1000 cvxCRV`) had `96.5124 crvUSD` kickable while `cvxCRV` traded around `$0.0719` (`1,000 cvxCRV ≈ $71.90 < $96.51`). Zaplet's keeper blocked auto-kicking it, but a manual kick started ~25.6% below market and was swept on the next block (`26541038`) at an instant `~$24.60` loss to the vault. Hiding the kick card whenever a kick would start at or below market prevents users from triggering an immediate loss from the vault UI.

## Evidence

- `src/__tests__/components/VaultHarvestPanel.test.tsx` (31/31 tests):
  - `isAuctionKickSafe`: 2 Dec `yscvxCRV` incident (`96.5124 crvUSD`, `startingPrice = 1000`, `cvxCRV = $0.0719` → blocked), safe lot (`50 crvUSD` → allowed), exact parity (`false`), `v1.0.5` WAD scaling, 6-decimal token normalization, missing/invalid inputs fail closed.
  - Component tests: hides card for the 2 Dec `yscvxCRV` incident while preserving the rewards card; shows & kicks for safe lots; fails closed when prices or `startingPrice` are missing; keeps already-active auctions visible; hides only below-market reward tokens on `yspxCVX` using fetched prices and decimals.
- `pnpm lint`, `pnpm type-check`, and `pnpm test:unit` pass.

## Not exercised

- Live browser interaction against a below-market mainnet strategy (the 2 Dec lot was already swept). Verified via unit + jsdom component regression tests matching the exact on-chain parameters and prices from block `26541037`.
