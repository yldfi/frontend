# Dynamic-input exits report the restricted-aggregator quote — 3 December 2026

Follow-up to `2026-12-03-enso-routing-followups.md` (PR #32).

## What changed

The five remaining exits that route a runtime balance through Enso and reported the standalone (unrestricted) estimate as the route's output now report `quoteRestrictedFinalLeg` instead: the restricted-aggregator quote, never above the standalone estimate, with the route floor's tolerance as the fallback. The route floor itself (`appendDynamicRouteFloor`) stays on the standalone estimate.

- generic Curve LP zap-out (`curve-lp-routes.ts`)
- yscvxCRV LP zap-out to tokens other than CRV (`yscvxcrv-lp-routes.ts`)
- uCRV exits (`fetchAnyFromUCrvRoute`) and Beefy exits (`fetchAnyFromBeefyRoute`)
- yld vault → external vault, where the target vault's shares (and so the enforced minimum) follow the intermediate swap (`fetchYldVaultToExternalVaultRoute`)

The reported amount can only go down compared with before, so the enforced minimum can only go down; each build costs one more Enso quote.

## Evidence

Real route builders, real Enso compile, `protectEnsoIntentResponse`, real Router V2, executed from the Safe on a local mainnet fork that was started immediately before the routes were built (50 bps slippage). Fill is the amount received divided by the reported amount:

| Exit | Fill / reported (3 fresh-fork runs) |
|---|---|
| yscvxCRV LP (Stake DAO shares) → USDC | 0.9990, 1.0003, 0.9995 |
| yscvxCRV LP → ETH | 1.0000, 1.0000, 1.0000 |
| crvUSD/USDC LP → USDT | 0.9998, 1.0000, 1.0001 |
| crvUSD/USDC LP → ETH | 1.0019, 0.9999, 0.9989 |
| uCRV → USDC | 0.9986, 0.9984, 0.9992 |
| uCRV → ETH | 0.9975, 0.9975, 0.9975 |
| mooCvxCRV → USDC | 0.9968, 0.9999, 1.0007 |
| yscvxCRV (yld vault) → yvUSDC-1 | 0.9982, 1.0009, 1.0228 |
| mooCvxCVX → USDC | 1.0017, 1.0023 (+ 1.0005, 0.9978, 1.0007 in separate short trials) |
| ysCVX (yld vault) → yvUSDC-1 | 1.0000 (+ 1.0004, 0.9989, 0.9985 in separate short trials) |

Every execution recorded here succeeded. Some rows have fewer than three fresh-fork values (the CVX-based rows); the extra values listed are from separate short trials, and fork runs that reverted because the fork had aged are described in the caveat below. Before the change, with the same harness, one run of the same scenarios also passed (fills 0.9960–1.0013), so on a fresh fork the switch is neutral; its purpose is that the reported amount matches the route that executes.

**Caveat on testing exits against live Enso quotes:** the cvxCRV/CRV pool and CVX pools move about 1% within a few minutes. A fork older than roughly a minute when the route is built reverted some CVX-based exits (and an earlier yscvxCRV → USDC exit) at 50 bps; the same routes passed when built and executed right after the fork started, so those failures were stale state, not routing.

**Live-state check (no fork):** the same builders were also run against live Enso quotes and simulated as Tenderly bundles at the latest block (holdings seeded by token transfers from large holders inside the bundle, then approve and the protected route transaction), which removes the fork-lag problem above. Six exits, 50 bps: yscvxCRV LP → USDC 0.9993, crvUSD/USDC LP → USDT 1.0000, uCRV → USDC 0.9968, mooCvxCRV → USDC 0.9990, ysCVX → yvUSDC-1 1.0093 passed; mooCvxCVX → USDC reverted (`AmountTooLow`). Four more trials of the two CVX-based exits: 7 of 8 passed (fills 0.9961–1.0088) and one ysCVX → yvUSDC-1 run reverted (`AmountTooLow`). So on live state the CVX-based exits to USDC still revert occasionally at 50 bps (2 of about 10 runs); the route Enso picks and its fill vary by more than the 0.5% minimum. That is independent of this change (the minimum is never higher than before) and is open: a wider default for these exits or a minimum derived from a fresher quote would be the next step.

Unit: new route-level cases in `route-step-amounts.test.ts`, `yscvxcrv-lp-routes.test.ts` and `curve-lp-routes.test.ts` check the reported amount is the restricted quote and the floor is still 95% of the standalone estimate.

## Fallback behaviour

If the restricted-aggregator quote is unavailable, the reported amount falls back to the standalone estimate discounted by the route floor's tolerance (5% at the default settings), so it can sit well below the real output; it never sits above the floor. At 900 bps slippage or more the UI refuses to confirm such a route. A build-time error when the restricted quote lands more than the tolerance below the standalone estimate would save the user a certain revert; it applies to the #32 exits too and is left as a follow-up.

## Not exercised

- No test ran against a quote that differs from the fill by more than 0.5% on a fresh fork, so the benefit shown in the lpxCVX → USDC case (1.2% gap) is not reproduced for these five exits today; the change is for the days it appears.
- Block pinning for quote reads and the generic path's gas term remain open.
