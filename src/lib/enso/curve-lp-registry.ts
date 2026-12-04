import { decodeAbiParameters, encodeFunctionData, parseAbi } from "viem";
import {
  getExternalVaultConfig,
  getVaultByAddress,
  getYscvxCrvLpTarget,
  TOKENS,
  YSCVXCRV_LP,
} from "@/config/vaults";
import { CRVUSD_ADDRESS, WETH_ADDRESS } from "@/config/addresses";
import { fetchSameOrigin } from "@/lib/api-region-guard";
import { LEGACY_MORPHO, MORPHO_TOKEN } from "@/lib/enso-addresses";
import { rpcWithFallback } from "./api";
import { ETH_ADDRESS, isNativeETH } from "./constants";

export const CURVE_METAREGISTRY = "0xF98B45FA17DE75FB1aD0e7aFD971b0ca00e379fC" as const;
export const STAKEDAO_CURVE_CONTROLLER = "0x2d8BcE1FaE00a959354aCD9eBf9174337A64d4fb" as const;
export const CONVEX_BOOSTER = "0xF403C135812408BFbE8713b5A23a04b3D48AAE31" as const;
export const YEARN_V2_CURVE_FACTORY = "0x21b1FC8A52f179757bf555346130bF27c0C2A17A" as const;
export const YEARN_V2_REGISTRY = "0xaF1f5e1c19cB68B30aAD73846eFfDf78a5863319" as const;
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;

const MULTICALL3_ABI = parseAbi([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])",
]);

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export type CurveLpWrapperKind =
  | "lp"
  | "curve-gauge"
  | "erc4626"
  | "convex"
  | "yearn-v2";

export type CurvePoolVariant = "ng" | "legacy" | "unsupported";

export interface VerifiedCurveLpTarget {
  address: `0x${string}`;
  kind: CurveLpWrapperKind;
  protocol: "Curve" | "Stake DAO" | "Convex" | "Yearn";
  lpToken: `0x${string}`;
  pool: `0x${string}`;
  gauge?: `0x${string}`;
  convexPid?: number;
  isOneToOne: boolean;
  poolVariant: CurvePoolVariant;
  coins: `0x${string}`[];
  coinDecimals: number[];
  /** True when the pool is a 2-coin ERC-20 StableSwap (NG or legacy) eligible for balanced Zap In / heavy-side Zap Out. */
  supportsBalancedZap: boolean;
  symbol: string;
  name: string;
  logoURI?: string;
}

const KNOWN_NON_CURVE_LP_TOKENS = new Set<string>([
  ETH_ADDRESS.toLowerCase(),
  WETH_ADDRESS.toLowerCase(),
  CRVUSD_ADDRESS.toLowerCase(),
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // USDC
  "0xdac17f958d2ee523a2206206994597c13d831ec7", // USDT
  "0x6b175474e89094c44da98b954eedcdecb5be4dbf", // DAI
  "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", // WBTC
  TOKENS.CRV.toLowerCase(),
  TOKENS.CVX.toLowerCase(),
  TOKENS.CVXCRV.toLowerCase(),
  TOKENS.STKCVXCRV.toLowerCase(),
  TOKENS.PXCVX.toLowerCase(),
  TOKENS.LPXCVX.toLowerCase(),
  LEGACY_MORPHO.toLowerCase(),
  MORPHO_TOKEN.toLowerCase(),
]);

const META_REGISTRY_ABI = parseAbi([
  "function get_pool_from_lp_token(address lp) view returns (address)",
  "function get_n_coins(address pool) view returns (uint256)",
  "function get_coins(address pool) view returns (address[8])",
  "function get_gauge(address pool) view returns (address)",
]);

const WRAPPER_PROBE_ABI = parseAbi([
  "function lp_token() view returns (address)",
  "function asset() view returns (address)",
  "function gauge() view returns (address)",
  "function token() view returns (address)",
  "function operator() view returns (address)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function name() view returns (string)",
]);

const STAKEDAO_CONTROLLER_ABI = parseAbi([
  "function vault(address gauge) view returns (address)",
  "function asset(address gauge) view returns (address)",
  "function isShutdown(address gauge) view returns (bool)",
]);

const YEARN_FACTORY_ABI = parseAbi([
  "function latestStandardVaultFromGauge(address gauge) view returns (address)",
  "function getPid(address gauge) view returns (uint256)",
]);

const YEARN_REGISTRY_ABI = parseAbi([
  "function latestVault(address token) view returns (address)",
]);

const CONVEX_BOOSTER_ABI = parseAbi([
  "function poolLength() view returns (uint256)",
  "function poolInfo(uint256 pid) view returns (address lptoken, address token, address gauge, address crvRewards, address stash, bool shutdown)",
]);

const POOL_VARIANT_PROBE_ABI = parseAbi([
  "function stored_rates() view returns (uint256[])",
  "function calc_token_amount(uint256[2] amounts, bool is_deposit) view returns (uint256)",
  "function calc_withdraw_one_coin(uint256 burn_amount, int128 i) view returns (uint256)",
]);

const TARGET_CACHE_HIT_MS = 10 * 60 * 1000;
const TARGET_CACHE_MISS_MS = 2 * 60 * 1000;
const targetCache = new Map<string, { at: number; value: VerifiedCurveLpTarget | null }>();

const CONVEX_INDEX_CACHE_MS = 10 * 60 * 1000;
let convexDepositIndexCache: {
  at: number;
  byDepositToken: Map<string, { pid: number; lptoken: `0x${string}`; gauge: `0x${string}`; shutdown: boolean }>;
} | null = null;

const clientTargetCache = new Map<string, Promise<VerifiedCurveLpTarget | null>>();

/** Test hook: clear server-side Curve LP target and Convex index caches. */
export function resetCurveLpRegistryCache(): void {
  targetCache.clear();
  clientTargetCache.clear();
  convexDepositIndexCache = null;
}

export function isKnownNonCurveLpToken(address: string): boolean {
  const lower = address.toLowerCase();
  if (KNOWN_NON_CURVE_LP_TOKENS.has(lower)) return true;
  if (getVaultByAddress(lower) !== undefined) return true;
  if (getExternalVaultConfig(lower) !== undefined) return true;
  return false;
}

async function ethCallRaw(to: string, data: string): Promise<string | null> {
  try {
    const reply = await rpcWithFallback<{ result?: string; error?: unknown }>({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_call",
      params: [{ to, data }, "latest"],
    });
    if (reply.error || !reply.result || reply.result === "0x") return null;
    return reply.result;
  } catch {
    return null;
  }
}

/**
 * Runs multiple view probes in ONE non-reverting Multicall3 `aggregate3` call
 * (`allowFailure: true`) so expected-to-revert probes never trigger RPC retries.
 */
async function multicallTry(
  calls: ReadonlyArray<{ target: `0x${string}`; callData: `0x${string}` }>,
): Promise<Array<`0x${string}` | null>> {
  return (await multicallProbe(calls)).results;
}

/**
 * Like `multicallTry`, but also reports when the multicall itself failed (RPC error or an
 * undecodable reply) so a caller can tell "the probes said no" from "the probes did not run".
 */
async function multicallProbe(
  calls: ReadonlyArray<{ target: `0x${string}`; callData: `0x${string}` }>,
): Promise<{ results: Array<`0x${string}` | null>; transportFailed: boolean }> {
  if (calls.length === 0) return { results: [], transportFailed: false };
  const data = encodeFunctionData({
    abi: MULTICALL3_ABI,
    functionName: "aggregate3",
    args: [calls.map((c) => ({ target: c.target, allowFailure: true, callData: c.callData }))],
  });
  const hex = await ethCallRaw(MULTICALL3, data);
  if (!hex) return { results: calls.map(() => null), transportFailed: true };
  try {
    const [results] = decodeAbiParameters(
      [
        {
          type: "tuple[]",
          components: [
            { name: "success", type: "bool" },
            { name: "returnData", type: "bytes" },
          ],
        },
      ],
      hex as `0x${string}`,
    );
    return {
      results: results.map((r) => (r.success && r.returnData && r.returnData !== "0x" ? r.returnData : null)),
      transportFailed: false,
    };
  } catch {
    return { results: calls.map(() => null), transportFailed: true };
  }
}

function decodeAddressResult(hex: `0x${string}` | null): `0x${string}` | null {
  if (!hex || hex.length < 66) return null;
  try {
    const [addr] = decodeAbiParameters([{ type: "address" }], hex);
    return addr.toLowerCase() === ZERO_ADDRESS ? null : addr;
  } catch {
    return null;
  }
}

function decodeUintResult(hex: `0x${string}` | null): bigint | null {
  if (!hex || hex.length < 66) return null;
  try {
    const [val] = decodeAbiParameters([{ type: "uint256" }], hex);
    return val;
  } catch {
    return null;
  }
}

function decodeStringResult(hex: `0x${string}` | null): string | null {
  if (!hex) return null;
  try {
    const [str] = decodeAbiParameters([{ type: "string" }], hex);
    return str || null;
  } catch {
    if (hex.length === 66) {
      try {
        const bytes = Buffer.from(hex.slice(2), "hex");
        const trimmed = bytes.toString("utf8").replace(/\0+$/, "").trim();
        return trimmed || null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function getConvexDepositTokenIndex(): Promise<
  Map<string, { pid: number; lptoken: `0x${string}`; gauge: `0x${string}`; shutdown: boolean }>
> {
  const now = Date.now();
  if (convexDepositIndexCache && now - convexDepositIndexCache.at < CONVEX_INDEX_CACHE_MS) {
    return convexDepositIndexCache.byDepositToken;
  }

  const [lenHex] = await multicallTry([
    {
      target: CONVEX_BOOSTER,
      callData: encodeFunctionData({ abi: CONVEX_BOOSTER_ABI, functionName: "poolLength" }),
    },
  ]);
  const poolLength = Number(decodeUintResult(lenHex) ?? 0n);
  const byDepositToken = new Map<
    string,
    { pid: number; lptoken: `0x${string}`; gauge: `0x${string}`; shutdown: boolean }
  >();
  if (poolLength <= 0 || poolLength > 5_000) return byDepositToken;

  // Query all Convex pools in parallel Multicall3 chunks of 200.
  const CHUNK_SIZE = 200;
  const chunkPromises: Array<Promise<Array<{ pid: number; hex: `0x${string}` | null }>>> = [];
  for (let start = 0; start < poolLength; start += CHUNK_SIZE) {
    const end = Math.min(poolLength, start + CHUNK_SIZE);
    const calls: Array<{ target: `0x${string}`; callData: `0x${string}` }> = [];
    for (let pid = start; pid < end; pid++) {
      calls.push({
        target: CONVEX_BOOSTER,
        callData: encodeFunctionData({
          abi: CONVEX_BOOSTER_ABI,
          functionName: "poolInfo",
          args: [BigInt(pid)],
        }),
      });
    }
    chunkPromises.push(
      multicallTry(calls).then((results) =>
        results.map((hex, idx) => ({ pid: start + idx, hex })),
      ),
    );
  }
  const allChunks = await Promise.all(chunkPromises);
  for (const chunk of allChunks) {
    for (const { pid, hex } of chunk) {
      if (!hex) continue;
      try {
        const [lptoken, token, gauge, , , shutdown] = decodeAbiParameters(
          [
            { type: "address" },
            { type: "address" },
            { type: "address" },
            { type: "address" },
            { type: "address" },
            { type: "bool" },
          ],
          hex,
        );
        if (token.toLowerCase() !== ZERO_ADDRESS && lptoken.toLowerCase() !== ZERO_ADDRESS) {
          byDepositToken.set(token.toLowerCase(), {
            pid,
            lptoken,
            gauge,
            shutdown,
          });
        }
      } catch {
        // ignore malformed pool entry
      }
    }
  }

  if (byDepositToken.size > 0) {
    convexDepositIndexCache = { at: now, byDepositToken };
  }
  return byDepositToken;
}

async function resolvePoolMetadata(
  pool: `0x${string}`,
): Promise<{
  gauge?: `0x${string}`;
  coins: `0x${string}`[];
  coinDecimals: number[];
  poolVariant: CurvePoolVariant;
  supportsBalancedZap: boolean;
  /** True when a metadata probe did not run or a decimals() read failed: the result must not be cached. */
  incomplete: boolean;
}> {
  const registryProbe = await multicallProbe([
    {
      target: CURVE_METAREGISTRY,
      callData: encodeFunctionData({ abi: META_REGISTRY_ABI, functionName: "get_n_coins", args: [pool] }),
    },
    {
      target: CURVE_METAREGISTRY,
      callData: encodeFunctionData({ abi: META_REGISTRY_ABI, functionName: "get_gauge", args: [pool] }),
    },
    {
      target: CURVE_METAREGISTRY,
      callData: encodeFunctionData({ abi: META_REGISTRY_ABI, functionName: "get_coins", args: [pool] }),
    },
  ]);
  const [nCoinsHex, gaugeHex, coinsHex] = registryProbe.results;

  const nCoins = Number(decodeUintResult(nCoinsHex) ?? 0n);
  const gauge = decodeAddressResult(gaugeHex) ?? undefined;

  let coins: `0x${string}`[] = [];
  if (coinsHex && nCoins > 0) {
    try {
      const [rawCoins] = decodeAbiParameters([{ type: "address[8]" }], coinsHex);
      coins = rawCoins
        .slice(0, nCoins)
        .filter((c) => c.toLowerCase() !== ZERO_ADDRESS);
    } catch {
      coins = [];
    }
  }

  if (coins.length !== 2 || coins.some((c) => isNativeETH(c))) {
    return {
      gauge,
      coins,
      coinDecimals: coins.map(() => 18),
      poolVariant: "unsupported",
      supportsBalancedZap: false,
      incomplete: registryProbe.transportFailed,
    };
  }

  const poolProbe = await multicallProbe([
    { target: coins[0], callData: encodeFunctionData({ abi: WRAPPER_PROBE_ABI, functionName: "decimals" }) },
    { target: coins[1], callData: encodeFunctionData({ abi: WRAPPER_PROBE_ABI, functionName: "decimals" }) },
    { target: pool, callData: encodeFunctionData({ abi: POOL_VARIANT_PROBE_ABI, functionName: "stored_rates" }) },
    {
      target: pool,
      callData: encodeFunctionData({
        abi: POOL_VARIANT_PROBE_ABI,
        functionName: "calc_token_amount",
        args: [[1_000_000n, 1_000_000n], true],
      }),
    },
    {
      target: pool,
      callData: encodeFunctionData({
        abi: POOL_VARIANT_PROBE_ABI,
        functionName: "calc_withdraw_one_coin",
        args: [10n ** 15n, 0n],
      }),
    },
  ]);
  const [dec0Hex, dec1Hex, ratesHex, legacyCalcHex, wocHex] = poolProbe.results;

  // A coin's decimals() that cannot be read (or is out of range) must not default to 18: that mis-rates
  // the pool for legacy variants. Treat the pool as unsupported and do not cache the answer.
  const dec0 = decodeUintResult(dec0Hex);
  const dec1 = decodeUintResult(dec1Hex);
  const decimalsValid = (d: bigint | null): d is bigint => d !== null && d > 0n && d <= 36n;
  if (!decimalsValid(dec0) || !decimalsValid(dec1)) {
    return {
      gauge,
      coins,
      coinDecimals: coins.map(() => 18),
      poolVariant: "unsupported",
      supportsBalancedZap: false,
      incomplete: true,
    };
  }
  const coinDecimals = [Number(dec0), Number(dec1)];

  // Require calc_withdraw_one_coin(uint256, int128) to succeed (rules out CryptoSwap / non-StableSwap pools).
  let poolVariant: CurvePoolVariant = "unsupported";
  if (wocHex) {
    if (ratesHex) {
      try {
        const [rates] = decodeAbiParameters([{ type: "uint256[]" }], ratesHex as `0x${string}`);
        if (rates.length === 2) {
          poolVariant = "ng";
        }
      } catch {
        // fall through to legacy probe
      }
    }
    if (poolVariant === "unsupported" && legacyCalcHex) {
      poolVariant = "legacy";
    }
  }

  return {
    gauge,
    coins,
    coinDecimals,
    poolVariant,
    supportsBalancedZap: poolVariant !== "unsupported",
    incomplete: registryProbe.transportFailed || poolProbe.transportFailed,
  };
}

/**
 * Resolves and cryptographically verifies on-chain whether `address` is a
 * canonical Curve LP token or one of its canonical wrappers:
 *   - Curve LP (registered in Curve MetaRegistry)
 *   - Curve Gauge (`lp_token()` + `MetaRegistry.get_gauge(pool) == address`)
 *   - Stake DAO V2 RewardVault (`ProtocolController.vault(gauge) == address`)
 *   - Yearn V2 Curve yVault (`YearnCurveFactory.latestStandardVaultFromGauge` or `YearnRegistry.latestVault`)
 *   - Convex DepositToken (`operator() == ConvexBooster` + verified `Booster.poolInfo(pid).token == address`)
 *
 * Returns `null` for any unrecognized or unverified contract so attackers
 * cannot route arbitrary addresses through `ENSO_SHORTCUTS`.
 */
export async function resolveVerifiedCurveLpTarget(
  address: string,
  /** Called when the answer is incomplete (a probe did not run or metadata could not be read): do not cache it. */
  onIncomplete?: () => void,
): Promise<VerifiedCurveLpTarget | null> {
  if (!/^0x[a-fA-F0-9]{40}$/.test(address)) return null;
  const lower = address.toLowerCase();

  // Fast path: known yscvxCRV/CRV LP & its 4 wrappers (0 RPC calls).
  const knownYscvxCrv = getYscvxCrvLpTarget(lower);
  if (knownYscvxCrv) {
    return {
      address: knownYscvxCrv.address,
      kind: knownYscvxCrv.kind,
      protocol: knownYscvxCrv.protocol as VerifiedCurveLpTarget["protocol"],
      lpToken: YSCVXCRV_LP.POOL,
      pool: YSCVXCRV_LP.POOL,
      gauge: YSCVXCRV_LP.CURVE_GAUGE,
      convexPid: knownYscvxCrv.kind === "convex" ? YSCVXCRV_LP.CONVEX_PID : undefined,
      isOneToOne: knownYscvxCrv.isOneToOne,
      poolVariant: "ng",
      coins: [YSCVXCRV_LP.CRV, YSCVXCRV_LP.YSCVXCRV],
      coinDecimals: [18, 18],
      supportsBalancedZap: true,
      symbol: knownYscvxCrv.symbol,
      name: knownYscvxCrv.name,
      logoURI: knownYscvxCrv.logoURI,
    };
  }

  if (isKnownNonCurveLpToken(lower)) return null;

  const now = Date.now();
  const cached = targetCache.get(lower);
  if (cached) {
    const ttl = cached.value ? TARGET_CACHE_HIT_MS : TARGET_CACHE_MISS_MS;
    if (now - cached.at < ttl) return cached.value;
  }

  // A probe that did not run (RPC failure) must not be cached as "not a Curve LP".
  let probeFailed = false;
  const probe = async (
    calls: ReadonlyArray<{ target: `0x${string}`; callData: `0x${string}` }>,
  ): Promise<Array<`0x${string}` | null>> => {
    const { results, transportFailed } = await multicallProbe(calls);
    if (transportFailed) probeFailed = true;
    return results;
  };

  const addrHex = address as `0x${string}`;
  const [
    directPoolHex,
    gaugeLpHex,
    erc4626AssetHex,
    sdGaugeHex,
    yearnLpHex,
    convexOpHex,
    symbolHex,
    nameHex,
  ] = await probe([
    {
      target: CURVE_METAREGISTRY,
      callData: encodeFunctionData({
        abi: META_REGISTRY_ABI,
        functionName: "get_pool_from_lp_token",
        args: [addrHex],
      }),
    },
    { target: addrHex, callData: encodeFunctionData({ abi: WRAPPER_PROBE_ABI, functionName: "lp_token" }) },
    { target: addrHex, callData: encodeFunctionData({ abi: WRAPPER_PROBE_ABI, functionName: "asset" }) },
    { target: addrHex, callData: encodeFunctionData({ abi: WRAPPER_PROBE_ABI, functionName: "gauge" }) },
    { target: addrHex, callData: encodeFunctionData({ abi: WRAPPER_PROBE_ABI, functionName: "token" }) },
    { target: addrHex, callData: encodeFunctionData({ abi: WRAPPER_PROBE_ABI, functionName: "operator" }) },
    { target: addrHex, callData: encodeFunctionData({ abi: WRAPPER_PROBE_ABI, functionName: "symbol" }) },
    { target: addrHex, callData: encodeFunctionData({ abi: WRAPPER_PROBE_ABI, functionName: "name" }) },
  ]);

  const directPool = decodeAddressResult(directPoolHex);
  const gaugeLp = decodeAddressResult(gaugeLpHex);
  const erc4626Asset = decodeAddressResult(erc4626AssetHex);
  const sdGauge = decodeAddressResult(sdGaugeHex);
  const yearnLp = decodeAddressResult(yearnLpHex);
  const convexOperator = decodeAddressResult(convexOpHex);
  const symbol = decodeStringResult(symbolHex);
  const name = decodeStringResult(nameHex);

  let verified: {
    kind: CurveLpWrapperKind;
    protocol: VerifiedCurveLpTarget["protocol"];
    lpToken: `0x${string}`;
    pool: `0x${string}`;
    convexPid?: number;
    isOneToOne: boolean;
  } | null = null;

  // 1. Direct Curve LP registered in Curve MetaRegistry
  if (directPool) {
    verified = {
      kind: "lp",
      protocol: "Curve",
      lpToken: addrHex,
      pool: directPool,
      isOneToOne: true,
    };
  }

  // 2. Curve Gauge: lp_token() -> MetaRegistry pool -> MetaRegistry.get_gauge(pool) == address
  if (!verified && gaugeLp) {
    const [poolHex] = await probe([
      {
        target: CURVE_METAREGISTRY,
        callData: encodeFunctionData({
          abi: META_REGISTRY_ABI,
          functionName: "get_pool_from_lp_token",
          args: [gaugeLp],
        }),
      },
    ]);
    const pool = decodeAddressResult(poolHex);
    if (pool) {
      const [regGaugeHex] = await probe([
        {
          target: CURVE_METAREGISTRY,
          callData: encodeFunctionData({
            abi: META_REGISTRY_ABI,
            functionName: "get_gauge",
            args: [pool],
          }),
        },
      ]);
      const regGauge = decodeAddressResult(regGaugeHex);
      if (regGauge && regGauge.toLowerCase() === lower) {
        verified = {
          kind: "curve-gauge",
          protocol: "Curve",
          lpToken: gaugeLp,
          pool,
          isOneToOne: true,
        };
      }
    }
  }

  // 3. Stake DAO V2 RewardVault: ProtocolController.vault(gauge) == address & asset(gauge) == asset
  if (!verified && erc4626Asset && sdGauge) {
    const [ctrlVaultHex, ctrlAssetHex, poolHex] = await probe([
      {
        target: STAKEDAO_CURVE_CONTROLLER,
        callData: encodeFunctionData({
          abi: STAKEDAO_CONTROLLER_ABI,
          functionName: "vault",
          args: [sdGauge],
        }),
      },
      {
        target: STAKEDAO_CURVE_CONTROLLER,
        callData: encodeFunctionData({
          abi: STAKEDAO_CONTROLLER_ABI,
          functionName: "asset",
          args: [sdGauge],
        }),
      },
      {
        target: CURVE_METAREGISTRY,
        callData: encodeFunctionData({
          abi: META_REGISTRY_ABI,
          functionName: "get_pool_from_lp_token",
          args: [erc4626Asset],
        }),
      },
    ]);
    const ctrlVault = decodeAddressResult(ctrlVaultHex);
    const ctrlAsset = decodeAddressResult(ctrlAssetHex);
    const pool = decodeAddressResult(poolHex);
    if (
      pool &&
      ctrlVault &&
      ctrlAsset &&
      ctrlVault.toLowerCase() === lower &&
      ctrlAsset.toLowerCase() === erc4626Asset.toLowerCase()
    ) {
      verified = {
        kind: "erc4626",
        protocol: "Stake DAO",
        lpToken: erc4626Asset,
        pool,
        isOneToOne: true,
      };
    }
  }

  // 4. Yearn V2 Curve Factory yVault or Yearn V2 Registry yVault
  if (!verified && yearnLp) {
    const [poolHex] = await probe([
      {
        target: CURVE_METAREGISTRY,
        callData: encodeFunctionData({
          abi: META_REGISTRY_ABI,
          functionName: "get_pool_from_lp_token",
          args: [yearnLp],
        }),
      },
    ]);
    const pool = decodeAddressResult(poolHex);
    if (pool) {
      const [gaugeHex, regLatestHex] = await probe([
        {
          target: CURVE_METAREGISTRY,
          callData: encodeFunctionData({
            abi: META_REGISTRY_ABI,
            functionName: "get_gauge",
            args: [pool],
          }),
        },
        {
          target: YEARN_V2_REGISTRY,
          callData: encodeFunctionData({
            abi: YEARN_REGISTRY_ABI,
            functionName: "latestVault",
            args: [yearnLp],
          }),
        },
      ]);
      const poolGauge = decodeAddressResult(gaugeHex);
      const regLatest = decodeAddressResult(regLatestHex);
      let factoryMatch = false;
      if (poolGauge) {
        const [factVaultHex] = await probe([
          {
            target: YEARN_V2_CURVE_FACTORY,
            callData: encodeFunctionData({
              abi: YEARN_FACTORY_ABI,
              functionName: "latestStandardVaultFromGauge",
              args: [poolGauge],
            }),
          },
        ]);
        const factVault = decodeAddressResult(factVaultHex);
        factoryMatch = !!factVault && factVault.toLowerCase() === lower;
      }
      const registryMatch = !!regLatest && regLatest.toLowerCase() === lower;
      if (factoryMatch || registryMatch) {
        verified = {
          kind: "yearn-v2",
          protocol: "Yearn",
          lpToken: yearnLp,
          pool,
          isOneToOne: false,
        };
      }
    }
  }

  // 5. Convex DepositToken: operator() == Convex Booster + Booster.poolInfo(pid).token == address
  if (!verified && convexOperator && convexOperator.toLowerCase() === CONVEX_BOOSTER.toLowerCase()) {
    const index = await getConvexDepositTokenIndex();
    const entry = index.get(lower);
    if (entry) {
      const [poolHex] = await probe([
        {
          target: CURVE_METAREGISTRY,
          callData: encodeFunctionData({
            abi: META_REGISTRY_ABI,
            functionName: "get_pool_from_lp_token",
            args: [entry.lptoken],
          }),
        },
      ]);
      const pool = decodeAddressResult(poolHex);
      if (pool) {
        verified = {
          kind: "convex",
          protocol: "Convex",
          lpToken: entry.lptoken,
          pool,
          convexPid: entry.pid,
          isOneToOne: true,
        };
      }
    }
  }

  if (!verified) {
    if (probeFailed) onIncomplete?.();
    else targetCache.set(lower, { at: now, value: null });
    return null;
  }

  const poolMeta = await resolvePoolMetadata(verified.pool);

  const resolved: VerifiedCurveLpTarget = {
    address: addrHex,
    kind: verified.kind,
    protocol: verified.protocol,
    lpToken: verified.lpToken,
    pool: verified.pool,
    gauge: poolMeta.gauge,
    convexPid: verified.convexPid,
    isOneToOne: verified.isOneToOne,
    poolVariant: poolMeta.poolVariant,
    coins: poolMeta.coins,
    coinDecimals: poolMeta.coinDecimals,
    supportsBalancedZap: poolMeta.supportsBalancedZap,
    symbol: symbol ?? `${address.slice(0, 6)}...${address.slice(-4)}`,
    name: name ?? symbol ?? `${verified.protocol} Curve LP`,
  };

  if (!poolMeta.incomplete && !probeFailed) targetCache.set(lower, { at: now, value: resolved });
  else onIncomplete?.();
  return resolved;
}

/**
 * Resolves a verified Curve LP / gauge / Stake DAO / Convex / Yearn target on
 * either server (direct RPC + cache) or browser (via `/api/enso/curve-lp` +
 * per-session cache). Fast-paths known yscvxCRV/CRV targets and known non-LP
 * tokens with zero network calls.
 */
export async function fetchVerifiedCurveLpTarget(
  address: string,
): Promise<VerifiedCurveLpTarget | null> {
  if (!/^0x[a-fA-F0-9]{40}$/.test(address)) return null;
  const lower = address.toLowerCase();

  const knownYscvxCrv = getYscvxCrvLpTarget(lower);
  if (knownYscvxCrv) {
    return {
      address: knownYscvxCrv.address,
      kind: knownYscvxCrv.kind,
      protocol: knownYscvxCrv.protocol as VerifiedCurveLpTarget["protocol"],
      lpToken: YSCVXCRV_LP.POOL,
      pool: YSCVXCRV_LP.POOL,
      gauge: YSCVXCRV_LP.CURVE_GAUGE,
      convexPid: knownYscvxCrv.kind === "convex" ? YSCVXCRV_LP.CONVEX_PID : undefined,
      isOneToOne: knownYscvxCrv.isOneToOne,
      poolVariant: "ng",
      coins: [YSCVXCRV_LP.CRV, YSCVXCRV_LP.YSCVXCRV],
      coinDecimals: [18, 18],
      supportsBalancedZap: true,
      symbol: knownYscvxCrv.symbol,
      name: knownYscvxCrv.name,
      logoURI: knownYscvxCrv.logoURI,
    };
  }

  if (isKnownNonCurveLpToken(lower)) return null;

  if (typeof window === "undefined") {
    return resolveVerifiedCurveLpTarget(address);
  }

  const existing = clientTargetCache.get(lower);
  if (existing) return existing;

  const pending = (async (): Promise<VerifiedCurveLpTarget | null> => {
    try {
      const res = await fetchSameOrigin("/api/enso/curve-lp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address }),
      });
      if (!res.ok) {
        clientTargetCache.delete(lower);
        return null;
      }
      const data = (await res.json()) as { target: VerifiedCurveLpTarget | null; incomplete?: boolean };
      // An incomplete answer (RPC trouble on the server) must not stick for the whole session.
      if (data.incomplete) clientTargetCache.delete(lower);
      return data.target ?? null;
    } catch {
      clientTargetCache.delete(lower);
      return null;
    }
  })();

  clientTargetCache.set(lower, pending);
  return pending;
}
