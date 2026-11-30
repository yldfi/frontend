import { getCloudflareContext } from "@opennextjs/cloudflare";

/**
 * Site-wide daily budget for Enso API calls made through /api/enso, kept in the
 * LOGS D1 database (atomic per-day counter, shared by every isolate). The Enso
 * allowance is shared with other consumers, so a bot within the per-IP rate
 * limit, or a runaway client, must not be able to spend all of it.
 *
 * Costs are estimates per proxy method, not exact upstream figures. When the
 * day's total reaches the budget, the proxy treats Enso as unavailable (the
 * same neutral response and UI as an upstream refusal). Fails open: without
 * the binding (local dev) or on a database error, calls are not limited.
 */
const DEFAULT_DAILY_BUDGET = 15_000;

const METHOD_COST: Record<string, number> = {
  intent: 45, // a route plus a bundle, typically
  route: 30,
  bundle: 30,
  quote: 16,
  prices: 2,
  balances: 2,
  tokens: 2,
};
const DEFAULT_COST = 10;

export function ensoMethodCost(method: string): number {
  return METHOD_COST[method] ?? DEFAULT_COST;
}

export function ensoDailyBudget(): number {
  const raw = process.env.ENSO_DAILY_CREDIT_BUDGET?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_DAILY_BUDGET;
}

interface D1Like {
  prepare(query: string): { bind(...values: unknown[]): { first<T>(): Promise<T | null>; run(): Promise<unknown> } };
  exec(query: string): Promise<unknown>;
}

function getBudgetDb(): D1Like | null {
  try {
    const env = getCloudflareContext().env as { LOGS?: D1Like };
    return env.LOGS ?? null;
  } catch {
    return null;
  }
}

let tableReady: Promise<unknown> | null = null;
function ensureTable(db: D1Like): Promise<unknown> {
  tableReady ??= db
    .exec("CREATE TABLE IF NOT EXISTS enso_budget (day TEXT PRIMARY KEY, credits INTEGER NOT NULL)")
    .catch((e) => {
      tableReady = null;
      throw e;
    });
  return tableReady;
}

const today = (now: number) => new Date(now).toISOString().slice(0, 10);

/**
 * Adds `cost` to today's total and reports whether the call may proceed (the
 * total before this call was under the budget). Fails open.
 */
export async function spendEnsoBudget(cost: number, now: number = Date.now(), db: D1Like | null = getBudgetDb()): Promise<boolean> {
  if (!db) return true;
  try {
    await ensureTable(db);
    const row = await db
      .prepare(
        "INSERT INTO enso_budget (day, credits) VALUES (?1, ?2) ON CONFLICT(day) DO UPDATE SET credits = credits + ?2 RETURNING credits",
      )
      .bind(today(now), cost)
      .first<{ credits: number }>();
    const after = Number(row?.credits ?? cost);
    return after - cost < ensoDailyBudget();
  } catch {
    return true;
  }
}

/** Whether today's budget is already used up (for the status check). Fails open. */
export async function ensoBudgetExhausted(now: number = Date.now(), db: D1Like | null = getBudgetDb()): Promise<boolean> {
  if (!db) return false;
  try {
    await ensureTable(db);
    const row = await db.prepare("SELECT credits FROM enso_budget WHERE day = ?1").bind(today(now)).first<{ credits: number }>();
    return Number(row?.credits ?? 0) >= ensoDailyBudget();
  } catch {
    return false;
  }
}
