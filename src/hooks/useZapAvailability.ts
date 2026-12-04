"use client";

import { useQuery } from "@tanstack/react-query";

import { fetchSameOrigin } from "@/lib/api-region-guard";

/**
 * Whether zaps are available, from the /api/enso proxy's circuit breaker (no
 * upstream call). Defaults to available while loading or if the check fails, so
 * a failed check never hides working zaps; a refused quote still shows the
 * fallback through isZapsUnavailableError.
 */
export function useZapAvailability(): { unavailable: boolean } {
  const { data } = useQuery({
    queryKey: ["zap-availability"],
    queryFn: async () => {
      const res = await fetchSameOrigin("/api/enso/status", { method: "POST", signal: AbortSignal.timeout(5_000) });
      if (!res.ok) return { available: true };
      return (await res.json()) as { available?: boolean };
    },
    staleTime: 60_000,
    refetchInterval: 2 * 60_000,
    retry: false,
  });
  return { unavailable: data?.available === false };
}
