# Bundle output floor follows the requested slippage — 4 December 2026

## What changed

`getMinimumOutputAmount` (`src/lib/enso-intents.ts`) now takes the request's slippage as the
Router V2 output floor for bundle responses (`minAmountsOut`). Route responses (`minAmountOut`)
still take the stricter of Enso's quoted minimum and the request's floor.

## Why

`/shortcuts/bundle` has no slippage parameter — the Enso API accepts `chainId`, `fromAddress`,
`referralCode`, `routingStrategy`, `swapType`, `executionMode`, `receiver`, `spender`,
`refundReceiver`, the bridge refund receivers, `ignoreAggregators` and `skipQuote`, nothing else.
Enso therefore pins `minAmountsOut` at its own default, 50 bps in every bundle observed.

`protectEnsoIntentResponse` took `max(Enso's minimum, request floor)`. With a 2.5% request that
made `safeRouteSingle` enforce a 0.5% floor while the bundle's own `add_liquidity` / `exchange`
mins were built from the requested slippage (plus `HYBRID_EXTRA_BUFFER_BPS`). The outer floor
therefore reverted first, so a route that would have filled inside the user's chosen slippage
failed instead. At the app's default 50 bps the two agree, which is why this only shows up when
the slippage is raised.

## Evidence

A real Safe batch (`0x8baecb…8A6f`, nonce 66, 10,000 yscvxCRV → sd-yscvxCRVLP-vault, 2.5%
slippage) carried:

| Bound | Value | Distance below the 9,671.4688 quote |
|---|---|---|
| `add_liquidity` `min_mint_amount` | 9,429.6820 | 2.5% |
| Maverick `min_dy` (CRV leg) | 406.3799 | 2.5% |
| `safeRouteSingle` `tokenOut` amount | 9,623.1114 | 0.5% |

After the change the outer floor is 9,429.6820 — the requested slippage, and never stricter than
the bundle's own minima.

Unit: `src/__tests__/lib/enso-intents.test.ts` adds "follows the requested slippage for a bundle
whose compiled minimum is Enso's default" (50 bps quote + 250 bps request → `975000`).

`pnpm lint` 0 errors, `pnpm type-check` clean, `pnpm test:unit` 2,594/2,594.

## Not exercised

- No live execution against the deployed site; the change only widens the revert threshold to the
  caller's own slippage and never below it, and every bundle leg keeps its own minimum.
- Bundles built for callers that omit slippage now use the default 100 bps rather than Enso's 50.
- Route-intent behaviour is unchanged.
