import { describe, expect, it } from "vitest";
import { STALE_SNAPSHOT_MS, staleSnapshotLabel } from "@/lib/snapshot-age";

describe("staleSnapshotLabel", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");

  it("returns null for a fresh snapshot", () => {
    expect(staleSnapshotLabel(new Date(now - 5 * 60_000).toISOString(), now)).toBeNull();
    expect(staleSnapshotLabel(new Date(now - STALE_SNAPSHOT_MS).toISOString(), now)).toBeNull();
  });

  it("labels a snapshot older than an hour", () => {
    expect(staleSnapshotLabel(new Date(now - STALE_SNAPSHOT_MS - 1).toISOString(), now)).toMatch(/^Data as of /);
  });

  it("returns null for a missing or invalid timestamp", () => {
    expect(staleSnapshotLabel(undefined, now)).toBeNull();
    expect(staleSnapshotLabel("not a date", now)).toBeNull();
  });
});
