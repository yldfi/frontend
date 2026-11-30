import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockGetBalances, mockGetCloudflareContext } = vi.hoisted(() => ({
  mockGetBalances: vi.fn(),
  mockGetCloudflareContext: vi.fn(),
}));

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: mockGetCloudflareContext }));
vi.mock("@ensofinance/sdk", () => ({
  EnsoClient: class MockEnsoClient {
    getBalances = mockGetBalances;
  },
}));

import { POST } from "@/app/api/enso/[method]/route";
import { resetEnsoAvailability } from "@/lib/enso/availability";

/** Stand-in for the LOGS D1 database: counts budget upserts. */
function fakeDb(start = 0) {
  let credits = start;
  const inserts: number[] = [];
  return {
    inserts,
    exec: async () => undefined,
    prepare(query: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async first<T>() {
              if (query.startsWith("INSERT")) {
                credits += Number(values[1]);
                inserts.push(Number(values[1]));
                return { credits } as T;
              }
              return { credits } as T;
            },
            async run() { return undefined; },
          };
        },
      };
    },
  };
}

const call = (method: string, body: unknown) =>
  POST(
    new Request(`https://yldfi.co/api/enso/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://yldfi.co" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ method }) },
  );

const EOA = "0x1234567890123456789012345678901234567890";

describe("Enso proxy daily budget", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetEnsoAvailability();
    vi.stubEnv("ENSO_API_KEY", "test-key");
    vi.stubEnv("ENSO_DAILY_CREDIT_BUDGET", "100");
  });

  it("charges nothing for requests that never reach Enso", async () => {
    const db = fakeDb();
    mockGetCloudflareContext.mockReturnValue({ env: { LOGS: db } });
    expect((await call("unknown", {})).status).toBe(404);
    expect((await call("bundle", { fromAddress: EOA, actions: [] })).status).toBe(410);
    expect((await call("balances", "{not json")).status).toBe(400);
    expect((await call("balances", { eoaAddress: "not-an-address" })).status).toBe(400);
    expect(db.inserts).toEqual([]);
    expect(mockGetBalances).not.toHaveBeenCalled();
  });

  it("charges a real upstream call", async () => {
    const db = fakeDb();
    mockGetCloudflareContext.mockReturnValue({ env: { LOGS: db } });
    mockGetBalances.mockResolvedValue([]);
    expect((await call("balances", { eoaAddress: EOA })).status).toBe(200);
    expect(db.inserts).toEqual([2]);
  });

  it("answers the neutral 503 without calling Enso once the budget is used up", async () => {
    mockGetCloudflareContext.mockReturnValue({ env: { LOGS: fakeDb(100) } });
    const response = await call("balances", { eoaAddress: EOA });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "Zaps are temporarily unavailable", code: "zaps_unavailable" });
    expect(mockGetBalances).not.toHaveBeenCalled();
  });
});
