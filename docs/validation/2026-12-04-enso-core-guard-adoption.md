# Adopting the enso-core LP guards (2026-12-04)

The yscvxCRV/CRV guard maths, the generic Curve helpers and the Maverick quote tick window now come
from `@yldfi/enso-core` 0.1.2 instead of living in this repo. Behaviour is intended to be identical,
with one deliberate exception (a build-time error, below).

## What moved

| Frontend | Now |
| --- | --- |
| `poolYscvxCrvBidInCrv`, `directDepositOvershootIncreaseBps`, `depositDeviationIncreaseBps`, `directDepositBidMoveBps` | `curveBidForCoin`, `curveDepositOvershootIncreaseBps`, `curveDepositDeviationIncreaseBps`, `curveDepositBidMoveBps` from `@yldfi/enso-core/curve-lp`, called with the pool params the local wrappers already built |
| `calcExpectedLpMint`, `calcExpectedWithdrawOneCoin`, `heavierCoinIndex` | Same names from `@yldfi/enso-core/curve-lp` |
| `calcBalancedSplit`, `calcGenericBalancedSplit` | `computeBalancedCurveSplit` (one implementation for both; they were two copies of the same algorithm) |
| `selectYscvxCrvZapInMode` | `selectBalancedZapInMode`; the local name is kept as a thin adapter so call sites are unchanged |
| `selectYscvxCrvExitVenue` | `selectBetterExitVenue` (first = Maverick, second = redeem + Curve) |
| `DIRECT_DEPOSIT_MAX_OVERSHOOT_BPS`, `DIRECT_DEPOSIT_MAX_UNPRICED_MOVE_BPS`, `GUARD_MAX_LP_SACRIFICE_BPS`, `BALANCED_FALLBACK_MIN_ADVANTAGE_BPS` | `DEFAULT_LP_GUARD_LIMITS` fields, so both apps cite one set of numbers |
| `MAVERICK_TICK_LIMIT_SELL_A/B` and the `usedIn < amount` check | `maverickTickLimit(tokenAIn)` and `isMaverickPartialFill(...)` from `@yldfi/enso-core` |

The RPC-reading code stays here: `readYscvxCrvPoolState`, `readCurveExactPoolModel`,
`quoteMaverickCrvToYscvxCrvBatch`, `readGasCostPerUnitYscvxCrv`, the registry and every route builder.
`heavierPoolCoinIndex` also stays local (4 lines; enso-core's version wants full pool params).

## Deliberate behaviour change

`quoteRestrictedFinalLeg` now throws `QuoteBelowFloorError` when the restricted-aggregator quote lands
below the route's own minimum (the standalone estimate less the floor tolerance, at least 5%). That
route could only revert on-chain, so the build fails and the caller re-quotes instead of asking the
user to pay gas for a certain failure. A quote that is unavailable still falls back to the discounted
estimate exactly as before, and a quote exactly on the floor is accepted.

## Evidence

- **Unit:** 2,582 tests pass (153 files), `pnpm type-check` clean, `pnpm lint` 0 errors (2 pre-existing
  warnings).
- **Equivalence, not just green tests:** the retained specs still assert the pinned-block values through
  the new imports — the pool bid is exactly `480_183_862_881_131_703` (`get_dy(1,0,1e18)` at the
  replayed block), a 1,000 yscvxCRV single-sided deposit moves it 80–95 bps, a 10,000 deposit widens the
  market gap 600–680 bps, and every `selectYscvxCrvZapInMode` branch (price guard, guard too costly with
  and without gas, +10 bps fallback, net of gas, no balanced option) and `selectYscvxCrvExitVenue` case
  returns what it did before the move.
- **New test:** `restricted-final-leg.test.ts` covers the below-floor error (94% of the estimate throws,
  95% is accepted at the default tolerance) and the unchanged fallbacks.
- **Registry of the one behaviour change:** `yscvxcrv-lp-routes.test.ts` had a mock that returned a
  restricted quote three orders of magnitude under the estimate; it now mirrors the estimate, which is
  what a real restricted quote does for these legs.

## Not exercised

- No live Enso quote or live-state simulation was re-run for this change: the moved functions are pure
  (same inputs, same outputs, asserted above) and no route shape changed. The next change to a route
  builder should carry a live-state replay.
- The duplicate safety helpers in `src/lib/approval-safety.ts` and `src/lib/approval-reset.ts`, and
  `applySlippageBuffer`, still predate this move and are left for a follow-up so this PR stays a
  behaviour-preserving move.
- Fable's second follow-up (run the standalone and restricted quotes in parallel) is also left open.
