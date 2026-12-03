// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchVerifiedCurveLpTarget } from "@/lib/enso/curve-lp-registry";

const respond = (body: unknown, ok = true) => ({ ok, json: async () => body }) as unknown as Response;

describe("fetchVerifiedCurveLpTarget browser cache", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  it("keeps a complete negative answer for the session", async () => {
    // A fresh address so the module-level cache from other tests cannot interfere.
    const token = "0x4444444444444444444444444444444444444441";
    fetchMock.mockResolvedValue(respond({ target: null }));
    expect(await fetchVerifiedCurveLpTarget(token)).toBeNull();
    expect(await fetchVerifiedCurveLpTarget(token)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not keep an incomplete answer (the server's probes did not run)", async () => {
    const token = "0x4444444444444444444444444444444444444442";
    fetchMock.mockResolvedValue(respond({ target: null, incomplete: true }));
    await fetchVerifiedCurveLpTarget(token);
    await fetchVerifiedCurveLpTarget(token);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not keep an answer from a failed request", async () => {
    const token = "0x4444444444444444444444444444444444444443";
    fetchMock.mockResolvedValue(respond({ error: "boom" }, false));
    expect(await fetchVerifiedCurveLpTarget(token)).toBeNull();
    await fetchVerifiedCurveLpTarget(token);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

});
