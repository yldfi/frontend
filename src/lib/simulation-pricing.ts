/** A zero, negative or non-finite quote is not usable USD pricing. */
export function validSimulationUsd(value: unknown): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export interface SimulationVaultPriceInfo {
  underlying: string;
  underlyingDecimals: number;
}

export interface PricedSimulationAsset {
  address: string;
  rawAmount: string;
  decimals: number;
  dollarValue?: string;
}

interface PricingDependencies {
  fetchPrice: (address: string) => Promise<number | undefined>;
  /** Optional authoritative per-token USD price override (e.g. live Curve LP NAV). */
  resolveOverridePrice?: (address: string) => Promise<number | undefined>;
  knownVault?: (address: string) => SimulationVaultPriceInfo | null;
  lookupVault: (address: string) => Promise<SimulationVaultPriceInfo | null>;
  convertToAssets: (address: string, rawAmount: string) => Promise<bigint>;
  timeoutMs: number;
  onFailure?: (stage: string, address: string, reason: "timeout" | "lookup_failed") => void;
}

/**
 * Prefer Enso even for nonzero Tenderly values. Vault shares use on-chain NAV
 * and the underlying's actual price when available. Independent lookups share
 * one deadline, so a slow/unpriced token cannot discard another token's price.
 */
export async function enrichSimulationPrices<T extends PricedSimulationAsset>(
  changes: T[],
  dependencies: PricingDependencies,
): Promise<T[]> {
  const deadline = Date.now() + dependencies.timeoutMs;
  const prices = new Map<string, Promise<number | undefined>>();
  const overridePrices = new Map<string, Promise<number | undefined>>();
  const vaults = new Map<string, Promise<SimulationVaultPriceInfo | null | undefined>>();
  const conversions = new Map<string, Promise<bigint | undefined>>();

  async function bounded<V>(stage: string, address: string, work: () => Promise<V>): Promise<V | undefined> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Error("pricing deadline");
    try {
      return await Promise.race([
        Promise.resolve().then(work),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeout), remaining); }),
      ]);
    } catch (error) {
      // Upstream errors/URLs may contain credentials; record only the failure class.
      dependencies.onFailure?.(stage, address, error === timeout ? "timeout" : "lookup_failed");
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  function overridePrice(address: string) {
    if (!dependencies.resolveOverridePrice) return Promise.resolve(undefined);
    const key = address.toLowerCase();
    if (!overridePrices.has(key)) {
      overridePrices.set(
        key,
        bounded("override_price", key, () => dependencies.resolveOverridePrice!(key))
          .then(validSimulationUsd),
      );
    }
    return overridePrices.get(key)!;
  }

  function price(address: string) {
    const key = address.toLowerCase();
    if (!prices.has(key)) {
      prices.set(key, bounded("enso_price", key, () => dependencies.fetchPrice(key))
        .then(validSimulationUsd));
    }
    return prices.get(key)!;
  }

  function vault(address: string) {
    const key = address.toLowerCase();
    if (!vaults.has(key)) vaults.set(key, bounded("vault_lookup", key, () => dependencies.lookupVault(key)));
    return vaults.get(key)!;
  }

  async function nav(change: T): Promise<number | undefined> {
    const info = await vault(change.address);
    if (!info) return undefined;
    // Two rows for the same vault can have different amounts.
    const key = `${change.address.toLowerCase()}:${change.rawAmount}`;
    if (!conversions.has(key)) {
      conversions.set(key, bounded("vault_conversion", change.address,
        () => dependencies.convertToAssets(change.address, change.rawAmount)));
    }
    const [underlyingPrice, assets] = await Promise.all([price(info.underlying), conversions.get(key)!]);
    if (underlyingPrice === undefined || assets === undefined) return undefined;
    return validSimulationUsd(Number(assets) / 10 ** info.underlyingDecimals * underlyingPrice);
  }

  return Promise.all(changes.map(async (change) => {
    const override = await overridePrice(change.address);
    if (override !== undefined) {
      const overrideValue = validSimulationUsd(Number(change.rawAmount) / 10 ** change.decimals * override);
      if (overrideValue !== undefined) {
        return { ...change, dollarValue: overrideValue.toString() };
      }
    }
    // Avoid asking Enso for known vault shares unless their NAV cannot be priced.
    let directPrice: number | undefined;
    let vaultValue: number | undefined;
    if (dependencies.knownVault?.(change.address)) {
      vaultValue = await nav(change);
      if (vaultValue === undefined) directPrice = await price(change.address);
    } else {
      [directPrice, vaultValue] = await Promise.all([price(change.address), nav(change)]);
    }
    const directValue = directPrice === undefined ? undefined
      : validSimulationUsd(Number(change.rawAmount) / 10 ** change.decimals * directPrice);
    const dollarValue = vaultValue ?? directValue ?? validSimulationUsd(change.dollarValue);
    return { ...change, dollarValue: dollarValue?.toString() };
  }));
}

interface QuoteUsdLeg {
  address: string;
  amount: number;
  usd: number | null | undefined;
}

/**
 * Fills send/receive rows the simulation could not price from the quote's own USD
 * estimate, scaled to the simulated amount. Rows that already have a valid value are
 * never overwritten, so this cannot mask a simulation mispricing.
 */
export function fillMissingSimulationUsd<T extends { type: string; address: string; rawAmount: string; decimals: number; dollarValue?: string }>(
  changes: T[],
  legs: { input: QuoteUsdLeg; output: QuoteUsdLeg },
): T[] {
  const legFor = (change: T) => {
    const leg = change.type === "send" ? legs.input : change.type === "receive" ? legs.output : null;
    return leg && leg.address.toLowerCase() === change.address.toLowerCase() ? leg : null;
  };

  return changes.map((change) => {
    if (validSimulationUsd(change.dollarValue) !== undefined) return change;
    const leg = legFor(change);
    const legUsd = validSimulationUsd(leg?.usd);
    if (!leg || legUsd === undefined || !(leg.amount > 0)) return change;
    const amount = Number(change.rawAmount) / 10 ** change.decimals;
    const dollarValue = validSimulationUsd(legUsd * (amount / leg.amount));
    return dollarValue === undefined ? change : { ...change, dollarValue: dollarValue.toString() };
  });
}

/**
 * Marks the small receive that the balanced-deposit cap sends back to the wallet, so
 * the simulation can label it as dust rather than as an unexplained transfer.
 */
export function labelDustReceives<T extends { type: string; address: string; label?: string }>(
  changes: T[],
  dustTokenAddress: string | undefined,
): T[] {
  if (!dustTokenAddress) return changes;
  const dust = dustTokenAddress.toLowerCase();
  return changes.map((change) =>
    change.type === "receive" && change.address.toLowerCase() === dust
      ? { ...change, label: "leftover" }
      : change,
  );
}

/**
 * Token address of the scarce side the balanced deposit can return as leftover.
 * Uses the explicit Leftover step when the quote estimated dust, and otherwise falls
 * back to the smaller leg of a balanced add_liquidity — execution can leave dust even
 * when the quote said zero (a rate move between build and execution).
 */
export function routeDustTokenAddress(
  routeInfo: {
    steps?: {
      action?: string;
      tokenAddress?: string;
      legs?: { tokenAddress?: string; shareBps?: number }[];
    }[];
  } | undefined,
): string | undefined {
  const steps = routeInfo?.steps ?? [];
  const leftover = steps.find((step) => step.action === "Leftover")?.tokenAddress;
  if (leftover) return leftover;
  const balanced = steps.find((step) => step.action === "Add Liquidity" && (step.legs?.length ?? 0) > 1);
  const legs = balanced?.legs ?? [];
  if (legs.length < 2) return undefined;
  return legs.reduce((a, b) => ((a.shareBps ?? 0) <= (b.shareBps ?? 0) ? a : b)).tokenAddress;
}
