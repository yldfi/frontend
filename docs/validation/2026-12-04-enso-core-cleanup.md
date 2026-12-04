# enso-core cleanup: one implementation of the safety helpers, and parallel final-leg quotes (2026-12-04)

Two follow-ups from the enso-core adoption (`2026-12-04-enso-core-guard-adoption.md`), no route
shape changed.

## Duplicated helpers now delegate to `@yldfi/enso-core` 0.1.2

| Module | Before | After |
| --- | --- | --- |
| `src/lib/approval-safety.ts` | Own Shortcuts address constant and string compare | `isEnsoShortcutsAddress` from enso-core; the module keeps its exported error message and helpers so call sites are unchanged |
| `src/lib/approval-reset.ts` | Own CRV/USDT zero-first token list | `requiresZeroFirstApproval` from enso-core, which owns the list |
| `src/lib/enso/bundle-helpers.ts` `applySlippageBuffer` | Own copy of `amount * (1 - bps)` | `applySlippageBps` from enso-core, returned as a string |

The public behaviour is unchanged: `assertSafeApprovalSpender` still throws
`FORBIDDEN_APPROVAL_SPENDER_ERROR`, `shouldResetApprovalToZeroFirst` still treats an unreadable
allowance for a zero-first token as "reset first", and `applySlippageBuffer` still floors.

## Final-leg quotes run in parallel

`quoteDynamicFinalLeg({ fromAddress, tokenIn, tokenOut, amountIn, slippage })` starts the standalone
estimate and the restricted-aggregator quote together (`Promise.allSettled`) and returns both:
`standaloneOut` is the route floor's basis, `reportedOut` is what the executed route is expected to
fill, capped at the estimate and refused (`QuoteBelowFloorError`) if it lands under the floor.

All eight call sites use it: `curve-lp-routes.ts` (generic Curve exit), `yscvxcrv-lp-routes.ts`
(heavy-coin exit), `external-vault-routes.ts` (uCRV, Beefy, yld-vault to external vault, CVX leg) and
`pirex-routes.ts` (both CVX legs). The failure semantics are the ones already reviewed: a failed
restricted quote falls back to the discounted estimate, a failed standalone estimate propagates, and an
under-floor restricted quote fails the build.

## Evidence

- 2,582 unit tests pass (153 files); `pnpm type-check` clean; `pnpm lint` 0 errors (2 pre-existing
  warnings).
- New cases in `restricted-final-leg.test.ts`: both requests are started before either resolves
  (call order), the fallback keeps the standalone estimate, a failed standalone estimate propagates,
  and an under-floor restricted quote throws.
- Existing approval-safety, approval-reset, slippage-buffer and route specs pass unchanged through the
  delegating modules.

## Not exercised

- No live Enso quote or live-state simulation: the requests are the same ones as before, only issued
  together, and no route shape changed. The next route-builder change should carry a live-state replay.
- Zaplet's adoption of enso-core is a separate change in that repo.
