"use client";

import Link from "next/link";
import { ExternalLink } from "lucide-react";
import { ZAPS_UNAVAILABLE_MESSAGE } from "@/lib/zap-availability";
import type { ZapFallbackPlan } from "@/lib/zap-fallback";

/** Shown on the vault Zap tab while zaps are unavailable: an Enso link and/or the vault's own deposit or withdraw. */
export function ZapFallbackPanel({
  direction,
  plan,
  onLocalAction,
  localHref,
}: {
  direction: "in" | "out";
  plan: Pick<ZapFallbackPlan, "link"> & { local: { label: string; tab?: "deposit" | "withdraw" } | null };
  onLocalAction?: (tab: "deposit" | "withdraw") => void;
  /** Zap page: the local step is a link to the vault page instead of a tab switch. */
  localHref?: string;
}) {
  const linkStep = plan.link && (
    <a
      href={plan.link.url}
      target="_blank"
      rel="noopener noreferrer"
      className="flex w-full items-center justify-center gap-2 rounded-lg border border-[var(--border)] py-3 text-sm font-medium hover:border-[var(--muted-foreground)]/50 transition-colors"
    >
      {plan.link.label}
      <ExternalLink size={14} aria-hidden />
    </a>
  );
  const localClass = "block w-full rounded-lg bg-[var(--foreground)] py-3 text-center text-sm font-medium text-[var(--background)] hover:opacity-90 transition-all cursor-pointer";
  const local = plan.local;
  const localStep = !local ? null : localHref ? (
    <Link href={localHref} className={localClass}>{local.label}</Link>
  ) : (
    <button type="button" onClick={() => local.tab && onLocalAction?.(local.tab)} className={localClass}>
      {local.label}
    </button>
  );
  const twoSteps = Boolean(plan.link) && !plan.link!.label.startsWith("Zap ");

  return (
    <div role="status" className="space-y-3 rounded-lg border border-[var(--border)] p-4">
      <p className="text-sm font-medium">{ZAPS_UNAVAILABLE_MESSAGE}.</p>
      <p className="text-xs text-[var(--muted-foreground)]">
        {direction === "in"
          ? plan.link
            ? !local
              ? "You can make this swap on Enso."
              : twoSteps
                ? "You can swap on Enso first, then deposit."
                : "You can zap on Enso directly, or deposit the vault's asset."
            : local
              ? "You can deposit the vault's asset."
              : "Please try again later."
          : plan.link
            ? "You can withdraw first, then swap on Enso."
            : "You can withdraw the vault's asset."}
      </p>
      {direction === "in" ? (
        <>
          {linkStep}
          {localStep}
        </>
      ) : (
        <>
          {localStep}
          {linkStep}
        </>
      )}
    </div>
  );
}
