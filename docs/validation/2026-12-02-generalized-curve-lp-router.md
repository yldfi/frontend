# Generalized Curve LP & Gauge/Vault balanced zap router — 2 December 2026

## What changed

Generalized balanced Curve LP entry, heavy-side exit, and 1:1/PPS wrapper migration to work for any canonical Ethereum mainnet Curve LP token and its Curve Gauge, Stake DAO V2 RewardVault, Convex DepositToken, and Yearn V2 yVault wrappers, while keeping the Maverick V2 kind-15 direct venue scoped exclusively to `yscvxCRV/CRV`:

- **Canonical on-chain verification** (`src/lib/enso/curve-lp-registry.ts`): resolves and cryptographically verifies candidate addresses via Multicall3 against Curve MetaRegistry (`0xF98B45FA17DE75FB1aD0e7aFD971b0ca00e379fC`), Stake DAO Curve ProtocolController (`0x2d8BcE1FaE00a959354aCD9eBf9174337A64d4fb`), Convex Booster (`0xF403C135812408BFbE8713b5A23a04b3D48AAE31`), and Yearn V2 Curve Factory / Registry (`0x21b1FC8A52f179757bf555346130bF27c0C2A17A` / `0xaF1f5e1c19cB68B30aAD73846eFfDf78a5863319`). Unrecognized or spoofed contracts return `null` fail-closed.
- **Generic pool math & on-chain quoting** (`src/lib/enso/curve-lp-pool.ts`): supports both StableSwap-NG (`stored_rates()`, `uint256[]` ABI) and Legacy 2-coin StableSwap (`uint256[2]` ABI), mixed coin decimals (e.g. 6/18), on-chain `calc_token_amount` / `calc_withdraw_one_coin`, and mark-to-market NAV pricing.
- **Generic route builders & Maverick delegation** (`src/lib/enso/curve-lp-routes.ts`):
  - `fetchCurveLpZapInRoute`: compares balanced split (with on-chain `math.min` scarce-side cap + dust sweep + zero-reset approvals for CRV/USDT) against single-sided heavy-coin entry; delegates `yscvxCRV/CRV` targets to `fetchYscvxCrvLpZapInRoute` (which adds gas-aware Maverick V2 routing).
  - `fetchCurveLpZapOutRoute`: unwraps any verified wrapper, exits on the heavier reserve via `remove_liquidity_one_coin`, and adds `appendDynamicRouteFloor` + `appendETHUnwrapIfNeeded` on the Enso exit leg.
  - `fetchCurveLpMigrateRoute`: atomic zero-swap unwrap/wrap migration between any two wrappers of the same Curve LP (works for every MetaRegistry pool, including 3-coin / CryptoSwap / ETH pools).
- **Server intents & UI dispatch**: added `curveLpZapIn`, `curveLpZapOut`, `curveLpMigrate` in `src/lib/enso-intents.ts` (all wrapped in `EnsoRouter.safeRouteSingle` on `ENSO_ROUTER_V2`), read-only `/api/enso/curve-lp` lookup in `src/app/api/enso/[method]/route.ts`, and Case 3.5 dispatch + NAV pricing in `src/hooks/useUniversalZap.ts`.

## Evidence

- **Canonical verification live on mainnet (11/11 passed)**: verified Curve LP, Curve Gauge, Stake DAO, Convex (`pid 157` & `pid 182`), and Yearn V2 wrappers for both `cvxCRV/CRV` (18/18) and `crvUSD/USDC` (6/18), and rejected spoofed/non-LP token (`UNI` → `null`).
- **Live Enso + `safeRouteSingle` + Tenderly mainnet-fork simulations (12/12 passed)**:
  - `0.5 ETH → cvxCRV/CRV LP` (legacy), `Stake DAO`, `Convex (pid 157)`
  - `0.5 ETH → crvUSD/USDC Gauge`, `Stake DAO`, `Yearn V2` (6/18 decimals, dynamic PPS)
  - `0.5 ETH → yscvxCRV/CRV Stake DAO` (delegated cleanly to NG + Maverick path)
  - `0.5 ETH → crvUSD/USDT LP` (USDT 0-reset approval path)
  - Full 4-step chain: `0.5 ETH → crvUSD/USDC Stake DAO → Migrate Convex → Migrate Yearn V2 → Zap Out ETH` (`status=true` on every tx, all wrapped in `safeRouteSingle`).
- **Unit suite**: `pnpm lint` (0 errors), `pnpm type-check` (pass), and `pnpm test:unit` (**149/149 files, 2,485/2,485 tests passed**), including `src/__tests__/lib/curve-lp-routes.test.ts` (9 tests), `src/__tests__/lib/enso-intents.test.ts` (52 tests), and `src/__tests__/hooks/useUniversalZap.dispatch.test.tsx` (16 tests).

## Not exercised

- Full browser e2e click-through (`pnpm test:e2e`) and live mainnet broadcast.
