/** A vault-cache snapshot older than this is shown with its time. */
export const STALE_SNAPSHOT_MS = 60 * 60 * 1000;

/**
 * "Data as of <time>" for a snapshot older than STALE_SNAPSHOT_MS, else null.
 * An unparseable or missing timestamp also returns null (nothing to show).
 */
export function staleSnapshotLabel(lastUpdated: string | undefined, now: number = Date.now()): string | null {
  if (!lastUpdated) return null;
  const at = Date.parse(lastUpdated);
  if (!Number.isFinite(at) || now - at <= STALE_SNAPSHOT_MS) return null;
  const when = new Date(at).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  return `Data as of ${when}`;
}
