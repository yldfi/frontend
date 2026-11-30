import { afterEach, describe, expect, it, vi } from "vitest";
import { ensoBudgetExhausted, ensoMethodCost, spendEnsoBudget } from "@/lib/enso/budget";

/** Minimal stand-in for the two statements the budget runs. */
function fakeDb() {
  const rows = new Map<string, number>();
  return {
    rows,
    exec: async () => undefined,
    prepare(query: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async first<T>() {
              const day = String(values[0]);
              if (query.startsWith("INSERT")) {
                const next = (rows.get(day) ?? 0) + Number(values[1]);
                rows.set(day, next);
                return { credits: next } as T;
              }
              return (rows.has(day) ? { credits: rows.get(day) } : null) as T | null;
            },
            async run() { return undefined; },
          };
        },
      };
    },
  };
}

afterEach(() => vi.unstubAllEnvs());

describe("Enso daily budget", () => {
  const day = Date.parse("2026-11-30T12:00:00Z");

  it("allows calls until the day's total reaches the budget, then refuses", async () => {
    vi.stubEnv("ENSO_DAILY_CREDIT_BUDGET", "100");
    const db = fakeDb();
    expect(await spendEnsoBudget(45, day, db)).toBe(true); // 45
    expect(await spendEnsoBudget(45, day, db)).toBe(true); // 90
    expect(await spendEnsoBudget(45, day, db)).toBe(true); // 90 < 100 before this call
    expect(await spendEnsoBudget(2, day, db)).toBe(false); // 135 already
    expect(await ensoBudgetExhausted(day, db)).toBe(true);
  });

  it("starts again the next UTC day", async () => {
    vi.stubEnv("ENSO_DAILY_CREDIT_BUDGET", "10");
    const db = fakeDb();
    await spendEnsoBudget(30, day, db);
    expect(await ensoBudgetExhausted(day, db)).toBe(true);
    const next = day + 24 * 60 * 60 * 1000;
    expect(await ensoBudgetExhausted(next, db)).toBe(false);
    expect(await spendEnsoBudget(2, next, db)).toBe(true);
  });

  it("fails open without a database or on errors", async () => {
    expect(await spendEnsoBudget(45, day, null)).toBe(true);
    expect(await ensoBudgetExhausted(day, null)).toBe(false);
    const broken = { exec: async () => { throw new Error("down"); }, prepare: () => { throw new Error("down"); } };
    expect(await spendEnsoBudget(45, day, broken as never)).toBe(true);
    expect(await ensoBudgetExhausted(day, broken as never)).toBe(false);
  });

  it("uses a default budget for an invalid setting and known method costs", async () => {
    vi.stubEnv("ENSO_DAILY_CREDIT_BUDGET", "abc");
    const db = fakeDb();
    expect(await spendEnsoBudget(14_999, day, db)).toBe(true);
    expect(await spendEnsoBudget(1, day, db)).toBe(true);
    expect(await spendEnsoBudget(1, day, db)).toBe(false); // 15,000 reached
    expect(ensoMethodCost("intent")).toBe(45);
    expect(ensoMethodCost("prices")).toBe(2);
    expect(ensoMethodCost("unknown")).toBe(10);
  });
});
