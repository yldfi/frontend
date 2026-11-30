import { afterEach, describe, expect, it, vi } from "vitest";
import { isEnsoAccountRefusal, isEnsoUnavailable, markEnsoUnavailable, resetEnsoAvailability } from "@/lib/enso/availability";
import { isZapsUnavailableError, ZAPS_UNAVAILABLE_MESSAGE } from "@/lib/zap-availability";
import { isRetryableQuoteError, parseQuoteError } from "@/lib/quote-errors";

afterEach(() => {
  resetEnsoAvailability();
  vi.unstubAllEnvs();
});

describe("isEnsoAccountRefusal", () => {
  it("recognises the quota body on a 429 and key rejections", () => {
    expect(isEnsoAccountRefusal({ statusCode: 429, responseData: { error: "monthly_credit_quota_exceeded" } })).toBe(true);
    expect(isEnsoAccountRefusal({ statusCode: 401, responseData: {} })).toBe(true);

  });

  it("does not treat a per-second 429 or other errors as a refusal", () => {
    expect(isEnsoAccountRefusal({ statusCode: 429, responseData: { error: "Too many requests" } })).toBe(false);
    expect(isEnsoAccountRefusal({ statusCode: 500, message: "boom" })).toBe(false);
    expect(isEnsoAccountRefusal(null)).toBe(false);
  });

  it("ignores free text, including our own errors that echo request input", () => {
    expect(isEnsoAccountRefusal(new Error("Unhandled Enso intent: quota_exceeded"))).toBe(false);
    expect(isEnsoAccountRefusal({ message: "monthly_credit_quota_exceeded" })).toBe(false);
    expect(isEnsoAccountRefusal({ statusCode: 401 })).toBe(false); // not an upstream error object
    expect(isEnsoAccountRefusal({ statusCode: 403, responseData: "Forbidden" })).toBe(false); // may depend on the request
    expect(isEnsoAccountRefusal({ statusCode: 500, responseData: { error: "monthly_credit_quota_exceeded" } })).toBe(false);
  });
});

describe("breaker", () => {
  it("opens for five minutes", () => {
    const now = 1_000_000;
    expect(isEnsoUnavailable(now)).toBe(false);
    markEnsoUnavailable(now);
    expect(isEnsoUnavailable(now + 4 * 60_000)).toBe(true);
    expect(isEnsoUnavailable(now + 5 * 60_000 + 1)).toBe(false);
  });

  it("can be forced outside production only", () => {
    vi.stubEnv("ZAPS_FORCE_UNAVAILABLE", "1");
    vi.stubEnv("NODE_ENV", "development");
    expect(isEnsoUnavailable()).toBe(true);
    vi.stubEnv("NODE_ENV", "production");
    expect(isEnsoUnavailable()).toBe(false);
  });
});

describe("browser-side handling", () => {
  it("shows the neutral message and does not retry", () => {
    const error = new Error(ZAPS_UNAVAILABLE_MESSAGE);
    expect(isZapsUnavailableError(error)).toBe(true);
    expect(parseQuoteError(error)).toBe(ZAPS_UNAVAILABLE_MESSAGE);
    expect(isRetryableQuoteError(error)).toBe(false);
  });
});
