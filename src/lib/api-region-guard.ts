/**
 * Region-block detection for same-origin API calls.
 *
 * The site is geo-blocked per request (src/middleware.ts). A document request from a
 * blocked region gets the branded 451 "Access Restricted" page, but a tab that was
 * already open when the visitor's region changed keeps running and only its API calls
 * fail — previously surfacing as the generic "No route found". Any of those responses
 * means this session cannot work, so send the browser back through the document request
 * and let the middleware render the block page.
 */

export type RedirectTarget = { reload: () => void };

let redirectStarted = false;

/**
 * 451 is our middleware's block page. 403 with an HTML body is a Cloudflare block page
 * in front of the Worker; our own API routes only ever answer with JSON.
 */
export function isRegionBlockedResponse(res: Pick<Response, "status" | "headers">): boolean {
  if (res.status === 451) return true;
  if (res.status !== 403) return false;
  const contentType = res.headers.get("content-type") ?? "";
  return contentType.includes("text/html");
}

/** Reload once, so the document request itself is blocked and the block page renders. */
export function redirectToRegionBlockPage(target?: RedirectTarget): void {
  if (redirectStarted || !target) return;
  redirectStarted = true;
  target.reload();
}

/** Drop-in `fetch` for same-origin `/api/*` calls that redirects a blocked session. */
export async function fetchSameOrigin(
  input: RequestInfo | URL,
  init?: RequestInit,
  redirect?: RedirectTarget,
): Promise<Response> {
  const res = await fetch(input, init);
  if (isRegionBlockedResponse(res)) {
    redirectToRegionBlockPage(
      redirect ?? (typeof window === "undefined" ? undefined : window.location),
    );
  }
  return res;
}
