# yscvxCRV zap routing: Maverick quote fix, gas-aware route choice, price guard and fail-closed quotes — 3 December 2026

## What changed

1. **Maverick quote tick limit** (`src/lib/enso/yscvxcrv-lp-pool.ts`). `quoteMaverickCrvToYscvxCrvBatch` passed `tickLimit = 0` in both directions. Selling yscvxCRV (token A) reverts on-chain with `PoolCurrentTickBeyondSwapLimit(150)`, the `catch` returned 0, and Maverick was never used for yscvxCRV → CRV (zap-in CRV leg and zap-out exit). It now passes `INT32_MAX` selling token A and `INT32_MIN` selling token B.
2. **Gas-aware choice, yscvxCRV and cvxCRV zap-in** (`src/lib/enso/yscvxcrv-lp-routes.ts`). The fixed "balanced must mint >10 bps more LP" rule ignored gas. With live gas pricing, single-sided and balanced are compared in LP net of the extra gas of the balanced legs (`BALANCED_REDEEM_CURVE_EXTRA_GAS` 625k, `BALANCED_MAVERICK_EXTRA_GAS` 220k, `BALANCED_CVXCRV_EXTRA_GAS` 200k), and the CRV-leg venue (Maverick vs redeem + Curve) is chosen the same way. Without live gas pricing the old +10 bps rule applies.
3. **Price guard** (`selectYscvxCrvZapInMode`). A single-sided deposit is refused, whatever the gas, when it would push the pool's yscvxCRV bid more than 200 bps further below the market exit price (yscvxCRV → cvxCRV at NAV → CRV) than it already is. The guard may only force the balanced route while that costs at most 100 bps of LP (`guard-too-costly` otherwise).
4. **Fail closed when the balanced route cannot be priced.** A failed cvxCRV/CRV quote used to become `0n`, which silently skipped the balanced route at any size. Now, if the balanced route was wanted but could not be quoted, a single-sided yscvxCRV or cvxCRV deposit is only built when it alone moves the pool's own yscvxCRV bid by at most 200 bps; otherwise the route throws. The generic Curve LP zap-in (`src/lib/enso/curve-lp-routes.ts`) gets the same rule when the swap-leg quote fails, using the input's share of the pool reserve (at most 500 bps). The price-guard throw in the yscvxCRV branch no longer swallows errors.
5. **Zap-out venue choice is net of gas** (`selectYscvxCrvExitVenue`). yscvxCRV → CRV exits compare Maverick against redeem + Curve net of gas (`EXIT_MAVERICK_LEG_GAS` 180k, `EXIT_REDEEM_CURVE_LEG_GAS` 680k). With the tick fix this branch is now reachable.
6. **External-vault share estimate fails closed** (`src/lib/enso/external-vault-routes.ts`). The enforced minimum no longer falls back to a 1:1 guess when the share preview read fails; it uses `estimateExternalVaultShares`, which throws.

## Why

Two shared simulations of the same Safe zapping yscvxCRV into the Stake DAO vault showed single-sided at 1,000 and balanced at 10,000, explained by the fixed 10 bps rule. A pure gas-versus-LP comparison would pick single-sided at 10,000 too, leaving the pool's yscvxCRV bid ~6.4% below market. Review also found the Maverick quote bug, a venue choice that ignored gas, and quote failures that silently produced the worse route; at 50,000 / 100,000 yscvxCRV a silent single-sided route would mint 1.65% / 3.37% less LP and leave the pool bid 32% / 52% below market.

## Evidence (local mainnet fork, block ~26,549,845)

All routes below were built by the real route builders against the fork, compiled by the real Enso API, wrapped by `protectEnsoIntentResponse` into `safeRouteSingle` on Router V2, and executed from the Safe through the real router. Quoted shares matched minted shares to within 0.003 bps and the executor kept no dust.

| Route | Path chosen | Gas | Result vs quote | Pool bid after |
|---|---|---|---|---|
| 1,000 yscvxCRV → Stake DAO vault | single-sided | 1,011,870 | 966.8292 shares, 0.000 bps | −0.87% |
| 10,000 yscvxCRV → Stake DAO vault | balanced, Maverick leg | 1,216,412 | 9,650.1943 shares, 0.000 bps | 0.00% |
| 2,000 cvxCRV → Stake DAO vault | single-sided | 1,481,776 | 1,673.9010 shares, −0.001 bps | −1.5% |
| 12,000 cvxCRV → Stake DAO vault | balanced | 1,669,836 | 10,035.2216 shares, −0.003 bps | 0.00% |
| 1,000 Stake DAO shares → CRV | Maverick exit | 1,253,674 | 483.5460 CRV, 0.000 bps | n/a |

- **Measured gas gaps match the constants:** balanced via Maverick costs +204k over single-sided (constant 220k); balanced cvxCRV costs +188k (constant 200k). Earlier measurements on the same pool put balanced via redeem + Curve at about +623k (constant 625k).
- **Old rule at 10,000 yscvxCRV (redeem + Curve):** about 9,647.3 shares and about 452k more gas than the new Maverick route (replayed action by action on the fork); the new route mints about 2.9 more shares.
- **Single-sided 10,000** would mint 9,635.5 shares, use about 1.01M gas and leave the pool bid at 0.4403 (−8.3%, ~6.4% below market). The best backrun is about 250 CRV in for roughly $1 before gas (about $5 of gas to execute), so the realised leak is small, but the pool would sit far off market. The guard costs about break-even at 10,000 and matters at larger sizes.
- **Maverick leg:** the quoter with `INT32_MAX` returns 414.2754828 CRV for 884.5632 yscvxCRV (a zero limit reverts); the router executes the same swap for exactly that amount.
- **Stake DAO deposit** succeeds when called from the Enso executor (Tenderly simulation), so the real router path is not blocked by the vault.
- **Unit:** `pnpm lint` (0 errors), `pnpm type-check` (pass), `pnpm test:unit` (150 files, 2,525 tests). New specs cover the pure helpers (`yscvxcrv-zap-in-mode.test.ts`: pool maths against the replayed state, decision matrix, exit venue, tick limit in both directions) and route-level cases for the guard, the fail-closed paths (yscvxCRV, cvxCRV, generic Curve) and the zap-out venue. Removing each of the guard, the fail-closed check, the generic fail-closed check and the gas-aware exit choice in turn makes the matching test fail.

## Not exercised

- The external-vault fail-closed change has no new unit test (the builder needs many mocks); it now delegates to `estimateExternalVaultShares`, which already throws on a failed read.
- The generic Curve LP zap-in only gets the fail-closed rule: its pool state has no amplification or fee data for exact price impact, and its gas cost cannot be converted into LP units for arbitrary coins, so the gas term and price guard are not extended there. Its +10 bps rule is unchanged.
- The 200 bps guard, the 100 bps LP-sacrifice bound and the 500 bps reserve-share limit are judgement calls, not derived from a loss model.
- `BALANCED_CVXCRV_EXTRA_GAS` was measured once (+188k) on a single size.
- The pxCVX mint-everything fallback was left as is: its quote is truthful and it only forgoes the swap bonus.
- Browser wallet flows (`pnpm test:e2e`) and live mainnet broadcast.
