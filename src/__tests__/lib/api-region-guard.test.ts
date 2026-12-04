import { describe, expect, it, vi } from "vitest";

import { isRegionBlockedResponse } from "@/lib/api-region-guard";

const MODULE = "@/lib/api-region-guard";

async function freshModule() {
  vi.resetModules();
  return import(MODULE);
}

const htmlResponse = (status: number) =>
  new Response("<!DOCTYPE html><html></html>", {
    status,
    headers: { "content-type": "text/html; charset=UTF-8" },
  });

const jsonResponse = (status: number) =>
  new Response(JSON.stringify({ error: "nope" }), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("api region guard", () => {
  it("treats the middleware 451 as a region block", async () => {
    expect(isRegionBlockedResponse(htmlResponse(451))).toBe(true);
  });

  it("treats a Cloudflare 403 HTML block page as a region block", async () => {
    expect(isRegionBlockedResponse(htmlResponse(403))).toBe(true);
  });

  it("ignores JSON 403s, other errors and successful responses", async () => {
    expect(isRegionBlockedResponse(jsonResponse(403))).toBe(false);
    expect(isRegionBlockedResponse(htmlResponse(500))).toBe(false);
    expect(isRegionBlockedResponse(jsonResponse(422))).toBe(false);
    expect(isRegionBlockedResponse(jsonResponse(200))).toBe(false);
    // 451 is unambiguous whatever the body.
    expect(isRegionBlockedResponse(jsonResponse(451))).toBe(true);
  });

  it("reloads once even when several blocked responses arrive", async () => {
    const { redirectToRegionBlockPage } = await freshModule();
    const target = { reload: vi.fn() };
    redirectToRegionBlockPage(target);
    redirectToRegionBlockPage(target);
    redirectToRegionBlockPage(target);
    expect(target.reload).toHaveBeenCalledTimes(1);
  });

  it("redirects a same-origin call that comes back as a block page", async () => {
    const { fetchSameOrigin } = await freshModule();
    const reload = vi.fn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(htmlResponse(451)));
    const res = await fetchSameOrigin("/api/enso/quote", {}, { reload });
    expect(res.status).toBe(451);
    expect(reload).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("leaves working responses and ordinary errors alone", async () => {
    const { fetchSameOrigin } = await freshModule();
    const reload = vi.fn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(jsonResponse(200)).mockResolvedValueOnce(jsonResponse(500)));
    await fetchSameOrigin("/api/enso/quote", {}, { reload });
    await fetchSameOrigin("/api/enso/quote", {}, { reload });
    expect(reload).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
