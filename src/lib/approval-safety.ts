import { ENSO_SHORTCUTS_ADDRESS as SHORTCUTS, isEnsoShortcutsAddress } from "@yldfi/enso-core";

export const ENSO_SHORTCUTS_ADDRESS = SHORTCUTS;

export const FORBIDDEN_APPROVAL_SPENDER_ERROR =
  "Refusing to request approval for Enso Shortcuts. User approvals must target Enso Router V2 or an explicit trusted protocol spender.";

/** Whether `spender` is the shared Enso Shortcuts executor (never a valid approval target). */
export function isForbiddenApprovalSpender(spender: string | null | undefined): boolean {
  return typeof spender === "string" && isEnsoShortcutsAddress(spender);
}

export function assertSafeApprovalSpender(spender: string | null | undefined): void {
  if (isForbiddenApprovalSpender(spender)) {
    throw new Error(FORBIDDEN_APPROVAL_SPENDER_ERROR);
  }
}

export function findForbiddenApproval<T extends { spender?: string | null }>(
  approvals: readonly T[]
): T | undefined {
  return approvals.find((approval) => isForbiddenApprovalSpender(approval.spender));
}
