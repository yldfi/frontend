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

/** Account-level refusal: a quota-exceeded body on a 429, or 401/403 from the upstream. */
export function isEnsoAccountRefusal(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { statusCode?: number; responseData?: unknown; message?: unknown };
  if (err.statusCode === 401 || err.statusCode === 403) return true;
  const body = err.responseData as { error?: unknown } | string | undefined;
  const code = typeof body === "object" && body !== null ? body.error : body;
  const text = `${typeof code === "string" ? code : ""} ${typeof err.message === "string" ? err.message : ""}`;
  return /quota_exceeded|quota exceeded/i.test(text);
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
