# Balanced yscvxCRV/CRV LP and gauge zap routing — 2 December 2026

## What changed

Added server-owned balanced routing (`yscvxCrvLpZapIn`, `yscvxCrvLpZapOut`, `yscvxCrvLpMigrate`) for the Curve `yscvxCRV/CRV` StableSwap-NG LP (`0x3e6751c4Be3850bA5b4231339B3F3D3DB6D2FD74`) and its four gauge/vault wrappers:

- Curve Gauge (`0x3a1EdF12445b3329485C486467Fa0789dd3C01bC`, 1:1)
- Stake DAO RewardVault (`0xC87536F09b250D9cC06F48e7F3B68A1229A18eA1`, 1:1 ERC-4626)
- Convex DepositToken (`0xdCDCfA3755be70c6CA463765b7346fe2CE036aaB`, 1:1 Booster pid 599)
- Yearn V2 yVault (`0x88032723E66407a7c94B470f0047Db484F02Fc68`, dynamic `pricePerShare()`)

Key routing and safety behaviour:

- **Balanced entry + on-chain scarce-side cap** (`src/lib/enso/yscvxcrv-lp-pool.ts`, `src/lib/enso/yscvxcrv-lp-routes.ts`): splits inputs proportionally to live pool reserves (`balances(0)/balances(1)`), converts the heavy leg via `cvxCRV` + `yscvxCRV.deposit()` and/or the Maverick V2 kind-15 `yscvxCRV/CRV` pool (`0x57d292957f61C5761faDB16AA7A8244954b89ac0`) scored net of live leg gas, applies an on-chain `math.min` scarce-side cap before `add_liquidity`, and sweeps leftover scarce-side dust back to the owner.
- **Heavy-side exit & 1:1 wrapper migrations**: exits via `remove_liquidity_one_coin` on the heavier reserve (`yscvxCRV` today) and supports zero-swap unwrap/wrap migrations across all 5 LP/gauge/vault tokens.
- **Enso safety boundaries**: blocks all 5 addresses from `plainTokenSwap` (`src/lib/enso-intents.ts`), wraps every route in `EnsoRouter.safeRouteSingle`, enforces positive minima on `exactInputSingle`, `add_liquidity`, and `remove_liquidity_one_coin`, and rejects `enso:balance` actions with `account` or `estimate` (`src/lib/enso-swap-protection.ts`) so user approvals never target `ENSO_SHORTCUTS`.
- **On-chain NAV pricing & composite token logos**: prices all 5 targets + `yscvxCRV` on-chain from live pool reserves (`src/hooks/useUniversalZap.ts`) and adds composite logos in `public/tokens/yscvxcrv-crv-*.png`.

## Why

Enso's default `/shortcuts/route` deposits single-sided CRV into the heavily imbalanced `yscvxCRV/CRV` pool (~3.8% CRV / ~96.2% yscvxCRV), exposing depositors to 33–50% losses to immediate backrun arbitrage (e.g. block `26542193`, arb tx `0x1d61a639…`), and cannot quote routes to the Convex deposit token (`422`). Both Stake DAO and Yearn call Enso `/shortcuts/route` directly and inherit the same single-sided deposit trap.

## Evidence

- **Unit suite**: `pnpm lint` (0 errors), `pnpm type-check` (pass), `pnpm test:unit` (**148/148 files, 2,472/2,472 tests passed**), including:
  - `src/__tests__/lib/yscvxcrv-lp-routes.test.ts` (16 tests: balanced split math, gas-aware Maverick split & unavailable fallback, bundle construction, scarce-side cap, dust sweep)
  - `src/__tests__/lib/enso-swap-protection.test.ts` (9 tests: Maverick/Curve min-out guards + `enso:balance` `account`/`estimate` rejection)
  - `src/__tests__/lib/enso-intents.test.ts` (51 tests) and `src/__tests__/hooks/useUniversalZap.dispatch.test.tsx` (13 tests)
- **Live Tenderly mainnet-fork simulations (19/19 passed)**:
  - `10,000 CRV → LP`: `+19,956.30 LP` vs `13,386.92 LP` naive Enso (`+49.1%`)
  - `1,000 CRV → Curve Gauge / Stake DAO / Convex / Yearn V2`
  - `0.5 ETH → Stake DAO / Curve Gauge`, `100 USDC → Convex`
  - Full 12-tx chain `CRV → LP → Stake DAO → Convex → Curve Gauge → Yearn V2 → CRV` (~0.73% round-trip cost)
  - `yscvxCRV` & `cvxCRV` roundtrips; `Curve Gauge → ETH / USDC`
- **Live `protectEnsoIntentResponse` + `safeRouteSingle` check (7/7 passed)**: all representative Zap In, Zap Out, and Migrate intents coalesced to `routeSingle`, wrapped cleanly into `safeRouteSingle` on `ENSO_ROUTER_V2`, and `0.5 ETH → Stake DAO` simulated `status=true` on Tenderly.

## Not exercised

- Full browser wallet click-through (`pnpm test:e2e`) and live mainnet broadcast (no signing keys used).
