/**
 * Shared between the /api/enso proxy and the browser. When the routing service
 * refuses our account (not a per-request error), the proxy answers with this
 * neutral message and code, and the UI offers other ways to get in or out.
 */
export const ZAPS_UNAVAILABLE_CODE = "zaps_unavailable";
export const ZAPS_UNAVAILABLE_MESSAGE = "Zaps are temporarily unavailable";

export function isZapsUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String((error as { message?: unknown })?.message ?? "");
  return message.startsWith(ZAPS_UNAVAILABLE_MESSAGE);
}
