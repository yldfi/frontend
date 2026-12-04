import type { PublicClient } from "viem";
import { requiresZeroFirstApproval as coreRequiresZeroFirstApproval } from "@yldfi/enso-core";
import { ERC20_APPROVAL_ABI } from "@/lib/abis";

/** Tokens that revert on a non-zero -> non-zero allowance change (USDT, CRV); the list lives in enso-core. */
export function requiresZeroFirstApproval(token: string | undefined): boolean {
  return !!token && coreRequiresZeroFirstApproval(token);
}

export async function shouldResetApprovalToZeroFirst(params: {
  publicClient?: PublicClient | null;
  owner?: `0x${string}`;
  token: `0x${string}`;
  spender: `0x${string}`;
  amount: bigint;
  currentAllowance?: bigint;
}): Promise<boolean> {
  if (params.amount === 0n || !requiresZeroFirstApproval(params.token)) return false;

  let currentAllowance = params.currentAllowance;
  if (currentAllowance === undefined && params.publicClient && params.owner) {
    try {
      currentAllowance = await params.publicClient.readContract({
        address: params.token,
        abi: ERC20_APPROVAL_ABI,
        functionName: "allowance",
        args: [params.owner, params.spender],
      });
    } catch {
      // For known zero-first tokens, prefer the harmless reset path over a
      // direct nonzero approval that can revert when allowance is nonzero.
      return true;
    }
  }

  return currentAllowance === undefined ? true : currentAllowance > 0n;
}
