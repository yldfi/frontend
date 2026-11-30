import { ZAPS_UNAVAILABLE_MESSAGE } from "@/lib/zap-availability";

/**
 * Server-side circuit breaker for account-level refusals by the Enso API
 * (an exhausted allowance or a rejected key). Retrying those cannot succeed, so
 * calls stop for a few minutes instead of being retried or repeated by every
 * quote refresh. State is per isolate: a fresh isolate makes one call, sees the
 * refusal and opens its own breaker (fails open, never blocks longer).
 */
const BREAKER_MS = 5 * 60 * 1000;
let unavailableUntil = 0;

export class EnsoUnavailableError extends Error {
  constructor() {
    super(ZAPS_UNAVAILABLE_MESSAGE);
    this.name = "EnsoUnavailableError";
  }
}

/**
 * Account-level refusal, from the upstream's structured error only (the SDK's
 * error carries statusCode and responseData): a 429 whose body code is the
 * quota code, or 401 (key rejected). A 403 is not counted: it may depend on
 * the request. Free-text messages are never matched: some of our own
 * errors echo request input, which would let any caller open the breaker.
 */
export function isEnsoAccountRefusal(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("responseData" in error)) return false;
  const err = error as { statusCode?: unknown; responseData?: unknown };
  if (err.statusCode === 401) return true;
  const body = err.responseData;
  return (
    err.statusCode === 429 &&
    typeof body === "object" &&
    body !== null &&
    (body as { error?: unknown }).error === "monthly_credit_quota_exceeded"
  );
}

export function markEnsoUnavailable(now: number = Date.now()): void {
  unavailableUntil = now + BREAKER_MS;
}

/** True while the breaker is open. Outside production, ZAPS_FORCE_UNAVAILABLE=1 opens it for local testing. */
export function isEnsoUnavailable(now: number = Date.now()): boolean {
  if (process.env.NODE_ENV !== "production" && process.env.ZAPS_FORCE_UNAVAILABLE === "1") return true;
  return now < unavailableUntil;
}

/** Test helper. */
export function resetEnsoAvailability(): void {
  unavailableUntil = 0;
}
