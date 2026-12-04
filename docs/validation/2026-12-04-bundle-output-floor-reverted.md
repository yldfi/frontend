# Bundle output floor change reverted — 4 December 2026

## What was tried

#39 changed `getMinimumOutputAmount` (`src/lib/enso-intents.ts`) so that bundle responses
(`minAmountsOut`) used the request's slippage as the Router V2 output floor, instead of
`max(Enso's quoted minimum, request floor)`. The reason given was that Enso's
`/shortcuts/bundle` has no slippage parameter, so its minimum is pinned at Enso's own default
(50 bps observed), which would hold a caller asking for more than 50 bps to a tighter bound.

## Why it was reverted

The evidence behind it was misread. The recorded Safe batch (`0x8baecb…8A6f`, nonce 66,
10,000 yscvxCRV → sd-yscvxCRVLP-vault) used the app's **default 0.5%** slippage, not 2.5%:

| Bound | Value | Distance below its own quote |
|---|---|---|
| LP quote / vault share quote | 9,671.4688 / 9,663.8618 | — |
| `add_liquidity` `min_mint_amount` | 9,429.6820 | 2.50% = 0.5% + `HYBRID_EXTRA_BUFFER_BPS` (200) |
| Maverick `min_dy` (CRV leg) | 406.3799 | 2.50% = 0.5% + 200 bps |
| `safeRouteSingle` `tokenOut` amount | 9,615.5425 | 0.50% |

The outer floor already equalled the requested slippage. At the default the change is a no-op,
and its only effect is to widen the accepted fill for requests above 50 bps — while removing the
de-facto 0.5% cap, since the server accepts up to 5,000 bps and the custom field allows 50%. A
2.5% zap signed by a Safe can wait minutes before execution; the min-out floor is the only bound
that survives that wait, so keeping it strict is the safer default.

Probe at the parent and at #39 (enforced `safeRouteSingle` tokenOut, `amountsOut = 1,000,000`):

| Request | Old | New |
|---|---|---|
| 0 bps | 995000 | 1,000,000 |
| 50 bps (default) | 995000 | 995000 |
| 100 bps | 995000 | 990000 |
| 250 bps | 995000 | 975000 |

## What would make it acceptable

Honouring a slippage above the default is defensible — the UI's "Min. received" and the Safe note
already promise the user's number — but it should land with:

1. a server-side ceiling on bundle slippage (around 300 bps) instead of the current 5,000;
2. the absolute worst case shown next to the control (the 3% preset permits 300 tokens on a
   10,000-token zap with no warning today);
3. a deadline if we ever want to bound *when* a signed batch may execute. Enso offers none:
   `safeRouteSingle` has no timestamp check (the router's only bound is `_checkMinAmountOut`), and
   the API's `validUntil` is quote metadata, not calldata. A deadline would need our own wrapper
   or Safe module.

## Checks

Reverting restores the parent implementation and test file. `pnpm lint` 0 errors,
`pnpm type-check` clean, `pnpm test:unit` 2,593/2,593 (the #39 case is gone with the behaviour it
tested).
