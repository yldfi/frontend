# Zap fallback when the routing service is unavailable — 30 November 2026

## What changed

When the Enso API refuses requests at the account level (an exhausted allowance or a rejected key), zaps cannot be quoted. Before this change the server retried the refusal as if it were a per-second limit, the browser re-quoted every 60 s, and users saw "Too many requests - please wait a moment".

- **Server.** An account-level refusal (a 429 whose structured body code is the quota code, or a 401) is no longer retried. Only the SDK's structured error is read, never message text, so request input cannot open the breaker. It opens a five-minute circuit breaker in that isolate; while it is open, `/api/enso/*` answers `503 {"error":"Zaps are temporarily unavailable","code":"zaps_unavailable"}` without an upstream call. No upstream text reaches the browser.
- **Shared status.** The cache worker's cron probes Enso at most every 15 minutes with one price request and stores `{available, checkedAt}` in KV (only a clear ok or refusal is recorded; timeouts and per-second limits leave it unchanged). `POST /api/enso/status` reports unavailable if that value says so (under 45 minutes old) or the isolate's breaker is open. No upstream call; fails open.
- **UI.** With a wallet connected and zaps unavailable, the vault Zap tab and the zap page replace the form's quote parts with a panel: a link to Enso's own swap app (Happy Path) and/or the vault's own deposit or withdraw. Without a wallet the page looks as before.
- **No wallet.** Zap amount inputs are disabled until a wallet connects (quotes are paid and built for the user's address), as on yearn.fi.

## Link rules (src/lib/zap-fallback.ts)

Checked by hand on Happy Path, 30 November 2026, quotes only, nothing signed (1,000 USDC in unless noted):

| Destination | Result | Rule |
| --- | --- | --- |
| CVX | 912.27 CVX, 0.00% impact | link |
| cvxCRV | 13,773.7, −1.03% | link |
| pxCVX | 0.07 pxCVX for $1,000 (−100%) | never link |
| yscvxCRV | 11,958.7, −0.95% | direct link |
| ysCVX | 701.66, −0.14%; 1 ETH → 1,163.10, −0.53% | direct link |
| yspxCVX | −100% | never link |
| CVX → ETH (zap out) | 0.6565 ETH for 1,000 CVX, −0.30% | link |

The URL takes `fromToken`, `toToken`, `amount` and `slippage` in basis points (100 → 1%, 50 → 0.5%); native ETH is `0xeeee…eeee`. Zap in: direct link for ysCVX and yscvxCRV, else swap to the vault's asset then deposit here. Zap out: withdraw here, then swap the asset (no amount: it is in shares). Nothing links pxCVX, lpxCVX or yspxCVX in either direction.

## Evidence

- Local dev with `ZAPS_FORCE_UNAVAILABLE=1` (honoured outside production only): `/api/enso/status` → `{"available":false}`; `/api/enso/intent` → the neutral 503. Vault page Zap In / Zap Out and the zap page checked in a browser without a wallet: the panel layout before the wallet gate was added, then the normal disabled form once it was.
- Unit: `zap-fallback.test.ts` (link rules, pxCVX family never linked), `enso-availability.test.ts` (refusal detection, breaker window, production ignores the switch, neutral message not retried), `ZapFallbackPanel.test.tsx`.
- `replay-vault-cache.mjs`: the cron records shared availability.

## Not exercised

- A real account-level refusal through the deployed proxy (the shape is from the SDK's error type and Enso's documented refusal body).
- The panel with a real wallet connected (the local check used the test switch; wallet connection was not automated).
- Executing anything on Happy Path.
