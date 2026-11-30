# Zap price-impact cap and unverifiable quotes — 30 November 2026

## What changed

Every zap quote now passes `assertZapQuoteVerifiable` (`src/lib/price-impact.ts`), applied to the result of the quote hook (`useUniversalZap`), so both the vault Zap tab and `/zap`, and the transaction preview, see the same decision.

- **Hard cap.** A quote whose price impact is 10% or more is refused: "Price impact too high: about N% of the value would be lost (limit 10%)…". The CONFIRM step (5% and above) no longer lets a user accept these. Between 5% and 10% CONFIRM still applies.
- **Can't verify.** A quote whose route swaps value (a value-changing step) but whose price impact can't be computed (a USD price is unknown) is refused: "Can't verify this quote: the value of what you would receive can't be checked right now…". Routes with no swap (a plain deposit or redeem) have no price impact by design and are unaffected.
- **Route panel.** On the two vault-deposit builders that run the route-estimate check, the panel's Deposit step now shows the amount the executed bundle deposits (bundle shares × assets per share), not the standalone estimate. The estimate check itself still compares against the standalone figure.
- The zap button reads "Price impact too high" or "Can't verify price"; these errors are not retried (the 60 s refresh re-quotes).

## Why

Item 394 (5 Nov: a bundle 38% worse than the market, shown alongside a standalone figure). The route-estimate check only works where a builder supplies an independent estimate; elsewhere the fallback route copies the bundle's own output into the estimate, so it compares the bundle with itself. The remaining safeguard, the CONFIRM step, is skipped when price impact is unknown, so such a quote went through with no independent check at all.

Compared on 30 Nov: yearn's vault widget blocks a zap when its USD valuation is incomplete and hard-blocks at 5% worst-case impact; Stake DAO's zap page only colours price impact red below −3% and never blocks. The cap here is 10%, not 5%, because pxCVX (one Curve pool) can show genuine 5–10% impact at size. pxCVX quotes are priced from the lpxCVX/CVX pool and CVX, so they are verifiable and not affected by the "can't verify" rule.

## Evidence

- `src/__tests__/lib/zap-quote-verifiable.test.ts`: cap boundary, unknown impact on a swap refused, no-swap route allowed, NaN treated as unknown, panel amount replaced only when known and matching.
- Zap-out market-check tests moved from 40% to 7% impact (inside the CONFIRM band) so they still exercise the standalone-quote check; a new case asserts 40% is refused by the cap. The vault-to-vault shortfall tests use realistic relative prices (all-$1 mocks read as a 91% loss).
- `pnpm test:unit` 2,428/2,428; `pnpm test:sweep` pass; lint; type-check.

## Not exercised

- A live quote in a browser (Enso was refusing the account on 30 Nov until the 1 Dec reset).
- How often real tokens lack a USD price (that is how often "Can't verify" will appear). Watch for user reports or quote-error logs after deploy.
