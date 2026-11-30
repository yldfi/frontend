// Cloudflare Worker for caching vault data
// Runs on a cron schedule to fetch vault data from Kong/Yearn API
import { notifyTelegram, type TelegramAlertEnv } from "./telegram-alert";
import { timingSafeEqual } from "./timing-safe-equal";
import { historyResponse, isHistoryKey, maintainHistory } from "./vault-history";

const KONG_API_URL = "https://kong.yearn.farm/api/gql";

// Keyless, privacy-safe public RPCs (tracking: "none" in DefiLlama chainlist).
// This is the exact output of the previous chainid.network filter; the list is
// static because parsing the 1.2 MB chains.json used most of the Free-plan
// 10 ms CPU budget and pushed invocations into exceededCpu.
const PUBLIC_RPC_URLS = [
  "https://ethereum-rpc.publicnode.com",
  "https://rpc.flashbots.net",
  "https://rpc.flashbots.net/fast",
  "https://rpc.mevblocker.io",
  "https://rpc.mevblocker.io/fast",
  "https://rpc.mevblocker.io/noreverts",
  "https://rpc.mevblocker.io/fullprivacy",
  "https://eth.drpc.org",
  "https://api.securerpc.com/v1",
];

// Each read falls through every URL in order, so the list length bounds the
// subrequests one failing read can use (Free plan: 50 per invocation).
const MAX_PUBLIC_RPCS = 3;

// Separate cron for archive history so its block search and R2 rewrites get
// their own CPU/subrequest budget instead of starving the 5-minute cache refresh.
const HISTORY_CRON = "2,17,32,47 * * * *";

/**
 * Resolve the configured archive node's RPC URL. RPC_URL comes from Secrets
 * Store (a SecretsStoreSecret read via .get()), but tests bind it as a plain
 * string, so both shapes are handled.
 */
async function resolveRpcUrl(env: Env): Promise<string | undefined> {
  const rpc = env.RPC_URL as string | SecretsStoreSecret | undefined;
  if (!rpc) return undefined;
  if (typeof rpc === "string") return rpc;
  try {
    return await rpc.get();
  } catch {
    return undefined;
  }
}

/** Short error text for logs; never includes URLs (the archive URL carries a key). */
function errorReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/https?:\/\/\S+/g, "[url]").slice(0, 120);
}

/**
 * Priority: the configured private node → alchemy → infura → a shuffled sample of public RPCs.
 */
async function getRpcUrls(env: Env): Promise<{ rpcUrls: string[]; privateCount: number; publicCount: number }> {
  const privateRpcs = (
    await Promise.all([resolveRpcUrl(env), Promise.resolve(env.ALCHEMY_RPC_URL), Promise.resolve(env.INFURA_RPC_URL)])
  ).filter((url): url is string => !!url);
  const publicRpcs = [...PUBLIC_RPC_URLS];
  // Shuffle so we spread load across RPCs
  for (let i = publicRpcs.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [publicRpcs[i], publicRpcs[j]] = [publicRpcs[j], publicRpcs[i]];
  }
  const sampled = publicRpcs.slice(0, MAX_PUBLIC_RPCS);
  return { rpcUrls: [...privateRpcs, ...sampled], privateCount: privateRpcs.length, publicCount: sampled.length };
}

// Contract addresses
const CVXCRV_TOKEN = "0x62B9c7356A2Dc64a1969e19C23e4f579F9810Aa7";
const YCVXCRV_VAULT = "0x95f19B19aff698169a1A0BBC28a2e47B14CB9a86";
const YSCVXCRV_VAULT = "0xCa960E6DF1150100586c51382f619efCCcF72706";
const YSPXCVX_VAULT = "0xB246DB2A73EEE3ee026153660c74657C123f8E42";
const YSCVX_VAULT = "0x1Fd0A85084fC61c397AC619c4F0bA2350eA1cE9e";

// Function selectors
const TOTAL_ASSETS = "0x01e1d114"; // totalAssets()
const PRICE_PER_SHARE = "0x99530b06"; // pricePerShare()
// convertToAssets(1e18) — selector + uint256(1e18) zero-padded to 32 bytes
const CONVERT_TO_ASSETS_1E18 = "0x07a2d13a0000000000000000000000000000000000000000000000000de0b6b3a7640000";

const BLOCKS_PER_DAY = 7200; // ~86400s / 12s per block

/**
 * Convert BigInt with 18 decimals to Number
 * Divides first to reduce magnitude before Number conversion.
 * Note: Precision loss possible if intPart > Number.MAX_SAFE_INTEGER (~9e15),
 * but typical vault TVLs are well below this threshold.
 */
function bigIntToNumber18(value: bigint): number {
  const divisor = 10n ** 18n;
  const intPart = value / divisor;
  const fracPart = value % divisor;
  return Number(intPart) + Number(fracPart) / 1e18;
}

interface Env extends CacheWorkerEnv, TelegramAlertEnv {
  REFRESH_SECRET?: string;
  /** Must match the site's value (default 15000); used only for the budget alert. */
  ENSO_DAILY_CREDIT_BUDGET?: string;
  ALCHEMY_RPC_URL?: string;
  INFURA_RPC_URL?: string;
  ENSO_API_KEY?: string;
}

type LogLevel = "info" | "warn" | "error";

class Logger {
  private batch: { level: LogLevel; source: string; message: string; meta?: string }[] = [];

  log(level: LogLevel, source: string, message: string, meta?: Record<string, unknown>) {
    this.batch.push({ level, source, message, meta: meta ? JSON.stringify(meta) : undefined });
    // Mirror to console for wrangler tail
    const fn = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
    fn(`[${source}] ${message}`, meta ?? "");
  }

  info(source: string, message: string, meta?: Record<string, unknown>) { this.log("info", source, message, meta); }
  warn(source: string, message: string, meta?: Record<string, unknown>) { this.log("warn", source, message, meta); }
  error(source: string, message: string, meta?: Record<string, unknown>) { this.log("error", source, message, meta); }

  async flush(db: D1Database) {
    if (this.batch.length === 0) return;
    try {
      const stmt = db.prepare("INSERT INTO logs (timestamp, level, source, message, meta) VALUES (?, ?, ?, ?, ?)");
      await db.batch(this.batch.map((e) =>
        stmt.bind(new Date().toISOString(), e.level, e.source, e.message, e.meta ?? null)
      ));
    } catch (e) {
      console.error("Failed to flush logs to D1:", e);
    }
    this.batch = [];
  }
}

/**
 * Fetch with retry for worker environment
 */
async function fetchWithRetry(
  url: string,
  init?: RequestInit,
  maxRetries = 3
): Promise<Response> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(url, init);
      if (response.ok || attempt === maxRetries) {
        return response;
      }
      // Retry on 5xx and 429
      if (response.status >= 500 || response.status === 429) {
        await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
        continue;
      }
      return response;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
        continue;
      }
    }
  }

  throw lastError || new Error("Failed after retries");
}

/**
 * Build fetch headers for an RPC URL, extracting basic auth if embedded in the URL.
 * CF Workers strip userinfo from URLs, so we must send it as an Authorization header.
 */
function rpcHeaders(rpcUrl: string): { url: string; headers: Record<string, string> } {
  const parsed = new URL(rpcUrl);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (parsed.username) {
    headers["Authorization"] = "Basic " + btoa(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`);
    parsed.username = "";
    parsed.password = "";
  }
  return { url: parsed.toString(), headers };
}

async function ethCall(to: string, data: string, rpcUrls: string[], logger: Logger, block: string = "latest"): Promise<string> {
  let lastError: Error | null = null;
  const rpcLabel = (url: string) => new URL(url).hostname;

  for (const rpcUrl of rpcUrls) {
    try {
      const { url: cleanUrl, headers } = rpcHeaders(rpcUrl);
      const response = await fetchWithRetry(cleanUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_call",
          params: [{ to, data }, block],
        }),
      }, 1); // Only 1 retry per RPC, then try next

      if (response.ok) {
        const json = (await response.json()) as { result?: string; error?: { message: string; code?: number } };
        if (json.result && json.result !== "0x") {
          return json.result;
        }
        const errMsg = json.error?.message ?? "empty result";
        logger.warn("ethCall", `${rpcLabel(rpcUrl)} RPC error`, { contract: to, rpc: rpcLabel(rpcUrl), error: errMsg });
        lastError = new Error(errMsg);
        continue;
      }
      logger.warn("ethCall", `${rpcLabel(rpcUrl)} HTTP ${response.status}`, { contract: to, rpc: rpcLabel(rpcUrl), status: response.status });
      lastError = new Error(`HTTP ${response.status}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logger.warn("ethCall", `${rpcLabel(rpcUrl)} threw`, { contract: to, rpc: rpcLabel(rpcUrl), error: msg });
      lastError = e instanceof Error ? e : new Error(msg);
      continue;
    }
  }

  throw lastError ?? new Error("All RPCs failed");
}

async function getBlockNumber(rpcUrls: string[], _logger: Logger): Promise<bigint> {
  for (const rpcUrl of rpcUrls) {
    try {
      const { url: cleanUrl, headers } = rpcHeaders(rpcUrl);
      const response = await fetchWithRetry(cleanUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      }, 1);
      if (response.ok) {
        const json = (await response.json()) as { result?: string };
        if (json.result) return BigInt(json.result);
      }
    } catch { /* try next */ }
  }
  throw new Error("Failed to get block number from all RPCs");
}

/**
 * Calculate on-chain APY for a vault using convertToAssets at current vs 24h-ago block.
 * Formula: ((priceNow / priceYesterday) ** 365 - 1) * 100
 * Matches DefiLlama's getERC4626Info methodology.
 */
async function getVaultAPY(vaultAddress: string, currentBlock: bigint, rpcUrls: string[], logger: Logger): Promise<number | null> {
  try {
    const blockYesterday = currentBlock - BigInt(BLOCKS_PER_DAY);
    const blockNowHex = "0x" + currentBlock.toString(16);
    const blockYesterdayHex = "0x" + blockYesterday.toString(16);

    const [priceNowHex, priceYesterdayHex] = await Promise.all([
      ethCall(vaultAddress, CONVERT_TO_ASSETS_1E18, rpcUrls, logger, blockNowHex),
      ethCall(vaultAddress, CONVERT_TO_ASSETS_1E18, rpcUrls, logger, blockYesterdayHex),
    ]);

    const priceNow = BigInt(priceNowHex);
    const priceYesterday = BigInt(priceYesterdayHex);
    if (priceYesterday === 0n) return null;

    const ratio = Number(priceNow) / Number(priceYesterday);
    const apy = (ratio ** 365 - 1) * 100;
    return Number.isFinite(apy) ? apy : null;
  } catch (e) {
    logger.warn("getVaultAPY", `Failed for ${vaultAddress}`, { error: String(e) });
    return null;
  }
}

async function getVaultData(vaultAddress: string, rpcUrls: string[], logger: Logger) {
  const [totalAssetsHex, pricePerShareHex] = await Promise.all([
    ethCall(vaultAddress, TOTAL_ASSETS, rpcUrls, logger),
    ethCall(vaultAddress, PRICE_PER_SHARE, rpcUrls, logger),
  ]);

  const totalAssets = BigInt(totalAssetsHex);
  const pricePerShare = BigInt(pricePerShareHex);
  if (totalAssets < 0n || pricePerShare <= 0n) {
    throw new Error("Invalid vault assets or share price");
  }

  return {
    totalAssets: totalAssets.toString(),
    pricePerShare: pricePerShare.toString(),
    // Convert to human readable (18 decimals) - using safe conversion
    tvl: bigIntToNumber18(totalAssets),
    pps: bigIntToNumber18(pricePerShare),
  };
}

// Underlying token addresses for price lookups
const PXCVX_TOKEN = "0xBCe0Cf87F513102F22232436CCa2ca49e815C3aC";
const CVX_TOKEN = "0x4e3FBD56CD56c3e72c1403e103b45Db9da5B9D2B";

// Curve pools for Curve-pool price fallback (when Enso has no feed)
const LPXCVX_CVX_POOL = "0x72725C0C879489986D213A9A6D2116dE45624c1c"; // CryptoSwap: coin0=CVX, coin1=lpxCVX

// Chainlink CVX/USD price feed — used to convert on-chain CVX balances to USD
// when building historical (backfilled) TVL. latestRoundData() answer is 8dp.
const CVX_USD_FEED = "0xc27e191714b429c51e18fafba6a4c31135b2e157";
const LATEST_ROUND_DATA = "0xfeaf968c"; // latestRoundData()

// get_dy selector — encoded with abi.encodeWithSelector
// CryptoSwap: get_dy(uint256 i, uint256 j, uint256 dx) → 0x556d6e9f
const GET_DY_UINT256 = "0x556d6e9f";

function padHex32(value: bigint | number | string): string {
  const hex = typeof value === "bigint" ? value.toString(16) : BigInt(value).toString(16);
  return hex.padStart(64, "0");
}

/**
 * Curve-pool market price derivation for pxCVX/lpxCVX.
 * Uses a 1-CVX probe against the pool's get_dy to read the mid-rate.
 *   1 CVX → X lpxCVX → 1 lpxCVX (= 1 pxCVX) market = cvxPrice / X
 * Returns 0 on failure (caller treats as "no price").
 */
async function getPxCvxPriceFromCurve(
  cvxPrice: number,
  rpcUrls: string[],
  logger: Logger,
): Promise<number> {
  if (cvxPrice <= 0) return 0;
  try {
    // get_dy(0, 1, 1e18): i=CVX, j=lpxCVX, dx=1 CVX
    const data =
      GET_DY_UINT256 + padHex32(0) + padHex32(1) + padHex32(10n ** 18n);
    const resultHex = await ethCall(LPXCVX_CVX_POOL, data, rpcUrls, logger);
    const lpxCvxOut = BigInt(resultHex);
    if (lpxCvxOut === 0n) return 0;
    const rate = Number(lpxCvxOut) / 1e18; // lpxCVX per 1 CVX
    return cvxPrice / rate;
  } catch (e) {
    logger.warn("getPxCvxPriceFromCurve", "Curve price derivation failed", {
      error: String(e),
    });
    return 0;
  }
}

interface KongVaultData {
  tvl: { close: number } | null;
  totalAssets: string | null;
  pricePerShare: string | null;
  decimals: string | null;
}

interface KongResponse {
  errors?: { message: string }[];
  data: {
    ycvxcrv: KongVaultData | null;
    yscvxcrv: KongVaultData | null;
  };
}

/**
 * Fetch token price from Enso API (corrected URL format)
 */
async function getTokenPrice(tokenAddress: string, apiKey: string | undefined, logger: Logger): Promise<number> {
  if (!apiKey) return 0;
  try {
    const response = await fetchWithRetry(
      `https://api.enso.finance/api/v1/prices/1/${tokenAddress}`,
      { headers: { Authorization: `Bearer ${apiKey}` } },
      2
    );
    if (response.ok) {
      const data = (await response.json()) as { price: number };
      return data.price || 0;
    }
    // Record why: a quota or auth refusal looks the same as a missing price otherwise.
    const body = (await response.text().catch(() => "")).slice(0, 160);
    logger.warn("getTokenPrice", "Enso price request refused", { token: tokenAddress, status: response.status, body });
  } catch (e) {
    logger.warn("getTokenPrice", "Enso price request failed", { token: tokenAddress, error: String(e) });
  }
  return 0;
}

const LAST_GOOD_KEY = "vault-data-last-good";
const ON_DEMAND_LOCK_KEY = "vault-data-on-demand-lock";
// On-chain price sources (free, current). Chainlink answers are 8dp; reject any
// older than one 24 h heartbeat plus margin.
const CVX_USD_FEED_PROXY = "0xd962fC30A72A84cE50161031391756Bf2876Af5D"; // Chainlink CVX / USD proxy
const CRVUSD_USD_FEED = "0xEEf0C605546958c1f899b6fB336C20671f9cD49F"; // Chainlink crvUSD / USD
const CVXCRV_CRVUSD_ORACLE = "0xD7063E7e5EbF99b55c56F231f374F97C8578653a"; // LlamaLend cvxCRV/crvUSD oracle, 18dp
const ORACLE_PRICE = "0xa035b1fe"; // price()
const CHAINLINK_MAX_AGE_S = 26 * 60 * 60;

type PriceSource = "chain" | "defillama" | "enso";

async function chainlinkUsd(feed: string, rpcUrls: string[], logger: Logger): Promise<number> {
  const hex = await ethCall(feed, LATEST_ROUND_DATA, rpcUrls, logger);
  if (hex.length < 2 + 64 * 5) throw new Error("short latestRoundData");
  const answer = BigInt("0x" + hex.slice(66, 130));
  const updatedAt = Number(BigInt("0x" + hex.slice(194, 258)));
  if (answer <= 0n || answer >= 2n ** 255n) throw new Error("non-positive answer");
  if (Date.now() / 1000 - updatedAt > CHAINLINK_MAX_AGE_S) throw new Error("stale answer");
  return Number(answer) / 1e8;
}

async function cvxPriceOnChain(rpcUrls: string[], logger: Logger): Promise<number> {
  return chainlinkUsd(CVX_USD_FEED_PROXY, rpcUrls, logger);
}

async function cvxCrvPriceOnChain(rpcUrls: string[], logger: Logger): Promise<number> {
  const [oracleHex, crvUsd] = await Promise.all([
    ethCall(CVXCRV_CRVUSD_ORACLE, ORACLE_PRICE, rpcUrls, logger),
    chainlinkUsd(CRVUSD_USD_FEED, rpcUrls, logger),
  ]);
  const inCrvUsd = bigIntToNumber18(BigInt(oracleHex.slice(0, 66)));
  if (!(inCrvUsd > 0)) throw new Error("non-positive oracle price");
  return inCrvUsd * crvUsd;
}

/** Keyless DefiLlama coins API; refuses a quote older than three hours. */
async function defillamaPrice(tokenAddress: string, logger: Logger): Promise<number> {
  const key = `ethereum:${tokenAddress}`;
  try {
    const response = await fetchWithRetry(`https://coins.llama.fi/prices/current/${key}`, {}, 1);
    if (!response.ok) {
      logger.warn("defillamaPrice", "DefiLlama price request refused", { token: tokenAddress, status: response.status });
      return 0;
    }
    const data = (await response.json()) as { coins?: Record<string, { price?: number; timestamp?: number }> };
    const coin = data.coins?.[key] ?? Object.values(data.coins ?? {})[0];
    if (!coin || typeof coin.price !== "number" || !(coin.price > 0)) return 0;
    if (typeof coin.timestamp === "number" && Date.now() / 1000 - coin.timestamp > 3 * 3600) return 0;
    return coin.price;
  } catch (e) {
    logger.warn("defillamaPrice", "DefiLlama price request failed", { token: tokenAddress, error: String(e) });
    return 0;
  }
}

/** First positive price from the sources, in order, and which one gave it. */
async function firstPrice(
  label: string,
  sources: [PriceSource, () => Promise<number>][],
  logger: Logger,
): Promise<{ price: number; source: PriceSource | null }> {
  for (const [source, read] of sources) {
    try {
      const price = await read();
      if (Number.isFinite(price) && price > 0) return { price, source };
    } catch (e) {
      logger.warn("price", `${label}: ${source} unavailable`, { error: String(e) });
    }
  }
  return { price: 0, source: null };
}

/** A last-good snapshot older than this is not served; the endpoint returns 503 instead. */
const LAST_GOOD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function isServableLastGood(raw: string): boolean {
  try {
    const { lastUpdated } = JSON.parse(raw) as { lastUpdated?: unknown };
    const at = typeof lastUpdated === "string" ? Date.parse(lastUpdated) : NaN;
    return Number.isFinite(at) && Date.now() - at <= LAST_GOOD_MAX_AGE_MS;
  } catch {
    return false;
  }
}

// Shared Enso availability for the site's zap UI (read through /api/enso-status).
const ENSO_STATUS_KEY = "enso-status";
const ENSO_PROBE_INTERVAL_MS = 15 * 60 * 1000;

/**
 * At most every 15 minutes, one Enso price request: ok means available; 401/403
 * or a quota refusal means unavailable; anything else (timeouts, per-second
 * limits, 5xx) leaves the stored value as it was.
 */
async function probeEnso(env: Env, logger: Logger): Promise<void> {
  if (!env.ENSO_API_KEY) return;
  const previous = await env.VAULT_CACHE.get(ENSO_STATUS_KEY);
  if (previous) {
    try {
      const at = Date.parse((JSON.parse(previous) as { checkedAt?: string }).checkedAt ?? "");
      if (Number.isFinite(at) && Date.now() - at < ENSO_PROBE_INTERVAL_MS) return;
    } catch { /* rewrite a malformed value */ }
  }
  let available: boolean | null = null;
  try {
    const response = await fetch(`https://api.enso.finance/api/v1/prices/1/${CVX_TOKEN}`, {
      headers: { Authorization: `Bearer ${env.ENSO_API_KEY}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) available = true;
    else if (response.status === 401 || response.status === 403) available = false;
    else if (response.status === 429 && /quota/i.test(await response.text().catch(() => ""))) available = false;
  } catch (e) {
    logger.warn("probeEnso", "Enso availability probe failed", { error: String(e) });
  }
  if (available === null) return;
  await env.VAULT_CACHE.put(ENSO_STATUS_KEY, JSON.stringify({ available, checkedAt: new Date().toISOString() }));
  if (!available) logger.warn("probeEnso", "Enso refusing requests; zaps reported unavailable");

  // Alert on a change (and on a first reading that is already "refused").
  let wasAvailable: boolean | null = null;
  try {
    wasAvailable = previous ? Boolean((JSON.parse(previous) as { available?: unknown }).available) : null;
  } catch { /* treat as unknown */ }
  if (wasAvailable !== available && !(wasAvailable === null && available)) {
    await notifyTelegram(env, available
      ? "yld: Enso is answering again; zaps are available."
      : "yld: Enso is refusing our requests; zaps show the unavailable panel. Deposits and withdrawals are unaffected.");
  }
}

const BUDGET_ALERT_KEY = "enso-budget-alerted";

/**
 * Once per UTC day, alert when the site's Enso budget (counted by the site in
 * the shared LOGS D1 table enso_budget) has been reached. Quietly does nothing
 * if the table does not exist yet.
 */
async function checkSiteEnsoBudget(env: Env, logger: Logger): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  if ((await env.VAULT_CACHE.get(BUDGET_ALERT_KEY)) === day) return;
  const raw = Number(env.ENSO_DAILY_CREDIT_BUDGET?.trim());
  const budget = Number.isFinite(raw) && raw > 0 ? raw : 15_000;
  let credits = 0;
  try {
    const row = await env.LOGS.prepare("SELECT credits FROM enso_budget WHERE day = ?1").bind(day).first<{ credits: number }>();
    credits = Number(row?.credits ?? 0);
  } catch {
    return;
  }
  if (credits < budget) return;
  await env.VAULT_CACHE.put(BUDGET_ALERT_KEY, day, { expirationTtl: 2 * 86400 });
  logger.warn("checkSiteEnsoBudget", "Site Enso daily budget reached", { credits, budget });
  await notifyTelegram(env, `yld: the site's daily Enso budget is used up (${credits} of ${budget}); zaps show the unavailable panel until 00:00 UTC.`);
}

/** The last-good copy is rewritten at most this often, to keep KV writes low. */
const LAST_GOOD_WRITE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Writes the current snapshot (24 h), then refreshes the last-good copy (no
 * expiry) if it is missing or over an hour old. A failed last-good write is
 * logged and does not fail the refresh.
 */
async function storeSnapshot(env: Env, data: { lastUpdated: string }, logger: Logger): Promise<void> {
  const body = JSON.stringify(data);
  await env.VAULT_CACHE.put("vault-data", body, { expirationTtl: 86400 });
  try {
    const existing = await env.VAULT_CACHE.get(LAST_GOOD_KEY);
    const at = existing ? Date.parse((JSON.parse(existing) as { lastUpdated?: string }).lastUpdated ?? "") : NaN;
    if (Number.isFinite(at) && Date.parse(data.lastUpdated) - at < LAST_GOOD_WRITE_INTERVAL_MS) return;
    await env.VAULT_CACHE.put(LAST_GOOD_KEY, body);
  } catch (e) {
    logger.warn("storeSnapshot", "Last-good snapshot write failed", { error: String(e) });
  }
}

/**
 * Fetch all vault data from Kong/Yearn API
 * Kong provides totalAssets, pricePerShare, and TVL (with proper redemption values)
 */
async function fetchKongVaults(): Promise<KongResponse> {
  const query = `{
    ycvxcrv: vault(chainId: 1, address: "${YCVXCRV_VAULT}") { tvl { close } totalAssets pricePerShare decimals }
    yscvxcrv: vault(chainId: 1, address: "${YSCVXCRV_VAULT}") { tvl { close } totalAssets pricePerShare decimals }
  }`;

  const response = await fetchWithRetry(KONG_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });

  if (!response.ok) {
    throw new Error(`Kong API error: ${response.status}`);
  }

  const result = (await response.json()) as KongResponse;
  if (result.errors?.length || !result.data) {
    throw new Error("Kong returned an incomplete vault response");
  }
  for (const key of ["ycvxcrv", "yscvxcrv"] as const) {
    const vault = result.data[key];
    if (!vault || !/^\d+$/.test(vault.totalAssets ?? "") ||
        !/^\d+$/.test(vault.pricePerShare ?? "") || BigInt(vault.pricePerShare!) <= 0n) {
      throw new Error(`Kong returned invalid data for ${key}`);
    }
  }
  return result;
}

/**
 * Convert Kong vault data to our response format.
 * Kong's `tvl.close` can be null for new/small vaults whose TVL timeseries the
 * indexer hasn't backfilled yet. In that case fall back to the on-chain
 * `totalAssets * price` (we already fetch on-chain assets + token prices), so
 * the card never renders $0.
 */
function formatKongVault(address: string, data: KongVaultData | null, price: number) {
  const totalAssets = data?.totalAssets ? BigInt(data.totalAssets) : 0n;
  const pricePerShare = data?.pricePerShare ? BigInt(data.pricePerShare) : 0n;

  const totalAssetsUsd = bigIntToNumber18(totalAssets) * price;
  const tvlUsd = data?.tvl?.close ? Number(data.tvl.close) : totalAssetsUsd;
  if (!Number.isFinite(tvlUsd) || tvlUsd < 0) throw new Error("Invalid vault TVL");

  return {
    address,
    totalAssets: totalAssets.toString(),
    pricePerShare: pricePerShare.toString(),
    tvl: bigIntToNumber18(totalAssets),
    pps: bigIntToNumber18(pricePerShare),
    tvlUsd,
  };
}

async function fetchVaultData(env: Env, logger: Logger) {
  const { rpcUrls, privateCount, publicCount } = await getRpcUrls(env);
  logger.info("fetchVaultData", `Using ${rpcUrls.length} RPCs (${privateCount} private, ${publicCount} public)`);

  // Use allSettled so one failure doesn't kill the entire update
  // Prices: on-chain first, then DefiLlama, then Enso (a billed upstream, used last).
  const [kongResult, yspxcvxResult, yscvxResult, cvxCrvPriceResult, cvxPriceResult] = await Promise.allSettled([
    fetchKongVaults(),
    getVaultData(YSPXCVX_VAULT, rpcUrls, logger),
    getVaultData(YSCVX_VAULT, rpcUrls, logger),
    firstPrice("cvxCRV", [
      ["chain", () => cvxCrvPriceOnChain(rpcUrls, logger)],
      ["defillama", () => defillamaPrice(CVXCRV_TOKEN, logger)],
      ["enso", () => getTokenPrice(CVXCRV_TOKEN, env.ENSO_API_KEY, logger)],
    ], logger),
    firstPrice("CVX", [
      ["chain", () => cvxPriceOnChain(rpcUrls, logger)],
      ["defillama", () => defillamaPrice(CVX_TOKEN, logger)],
      ["enso", () => getTokenPrice(CVX_TOKEN, env.ENSO_API_KEY, logger)],
    ], logger),
  ]);

  // Kong is critical — if it fails, throw so we don't overwrite cache with empty data
  if (kongResult.status === "rejected") {
    logger.error("fetchVaultData", "Kong API failed", { error: String(kongResult.reason) });
    throw new Error(`Kong API failed: ${kongResult.reason}`);
  }
  const kongData = kongResult.value;
  logger.info("fetchVaultData", "Kong data fetched");

  // Publish complete snapshots only. A failed read is not a zero balance:
  // throwing leaves the previous KV snapshot and its timestamp unchanged.
  if (yspxcvxResult.status === "rejected" || yscvxResult.status === "rejected") {
    throw new Error("Vault RPC data unavailable; retaining previous snapshot");
  }
  const yspxcvxData = yspxcvxResult.value;
  const yscvxData = yscvxResult.value;
  const cvxCrv = cvxCrvPriceResult.status === "fulfilled" ? cvxCrvPriceResult.value : { price: 0, source: null };
  const cvx = cvxPriceResult.status === "fulfilled" ? cvxPriceResult.value : { price: 0, source: null };
  const cvxCrvPrice = cvxCrv.price;
  const cvxPrice = cvx.price;
  const priceSources: Record<string, PriceSource | null> = { cvxCrvPrice: cvxCrv.source, cvxPrice: cvx.source };

  // pxCVX trades on one Curve pool, so its rate against CVX is the authoritative
  // price; DefiLlama and Enso (which can lag the pool) only if that read fails.
  const pxCvx = await firstPrice("pxCVX", [
    ["chain", async () => (cvxPrice > 0 ? getPxCvxPriceFromCurve(cvxPrice, rpcUrls, logger) : 0)],
    ["defillama", () => defillamaPrice(PXCVX_TOKEN, logger)],
    ["enso", () => getTokenPrice(PXCVX_TOKEN, env.ENSO_API_KEY, logger)],
  ], logger);
  const pxCvxPrice = pxCvx.price;
  priceSources.pxCvxPrice = pxCvx.source;
  logger.info("fetchVaultData", "Prices", { cvxCrvPrice, cvxPrice, pxCvxPrice, priceSources });

  for (const [token, price] of Object.entries({ cvxCrvPrice, pxCvxPrice, cvxPrice })) {
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(`${token} unavailable; retaining previous snapshot`);
    }
  }

  // On-chain APY: convertToAssets now vs 24h ago (matches DefiLlama getERC4626Info)
  let apys: Record<string, number | null> = {};
  try {
    const currentBlock = await getBlockNumber(rpcUrls, logger);
    const vaultAPYs = await Promise.allSettled([
      getVaultAPY(YCVXCRV_VAULT, currentBlock, rpcUrls, logger),
      getVaultAPY(YSCVXCRV_VAULT, currentBlock, rpcUrls, logger),
      getVaultAPY(YSCVX_VAULT, currentBlock, rpcUrls, logger),
    ]);
    apys = {
      ycvxcrv: vaultAPYs[0].status === "fulfilled" ? vaultAPYs[0].value : null,
      yscvxcrv: vaultAPYs[1].status === "fulfilled" ? vaultAPYs[1].value : null,
      yscvx: vaultAPYs[2].status === "fulfilled" ? vaultAPYs[2].value : null,
    };
    logger.info("fetchVaultData", "On-chain APYs computed", apys as Record<string, unknown>);
  } catch (e) {
    logger.warn("fetchVaultData", "APY computation failed (non-critical)", { error: String(e) });
  }

  return {
    ycvxcrv: { ...formatKongVault(YCVXCRV_VAULT, kongData.data.ycvxcrv, cvxCrvPrice), apy: apys.ycvxcrv ?? null },
    yscvxcrv: { ...formatKongVault(YSCVXCRV_VAULT, kongData.data.yscvxcrv, cvxCrvPrice), apy: apys.yscvxcrv ?? null },
    // yscvx not yet indexed by Kong (standalone strategy, no Yearn allocator vault) — direct RPC
    yscvx: {
      address: YSCVX_VAULT,
      totalAssets: yscvxData.totalAssets,
      pricePerShare: yscvxData.pricePerShare,
      tvl: yscvxData.tvl,
      pps: yscvxData.pps,
      tvlUsd: yscvxData.tvl * cvxPrice,
      apy: apys.yscvx ?? null,
    },
    yspxcvx: {
      address: YSPXCVX_VAULT,
      totalAssets: yspxcvxData.totalAssets,
      pricePerShare: yspxcvxData.pricePerShare,
      tvl: yspxcvxData.tvl,
      pps: yspxcvxData.pps,
      tvlUsd: yspxcvxData.tvl * pxCvxPrice,
      apy: null,
    },
    cvxCrvPrice,
    cvxPrice,
    pxCvxPrice,
    priceSources,
    lastUpdated: new Date().toISOString(),
  };
}

/**
 * Legacy sampler for yspxCVX. The other tracked vaults use vault-history.ts.
 * We sample totalAssets/pricePerShare ourselves on each cron and append to the
 * R2 history so the frontend can render TVL/performance charts for them.
 */
const SELF_SAMPLED_VAULTS = [
  { key: "yspxcvx", address: YSPXCVX_VAULT },
] as const;

interface HistorySeries {
  version: number;
  generatedAt: string;
  tvl: { t: number; v: number }[];
  pps: { t: number; v: number }[];
}

// Round down to the start of the UTC day to dedupe to one sample/day.
function toDayBucket(unixSec: number): number {
  return Math.floor(unixSec / 86400) * 86400;
}

async function readHistorySeries(bucket: R2Bucket, key: string): Promise<HistorySeries> {
  const obj = await bucket.get(key);
  if (!obj) return { version: 1, generatedAt: "1970-01-01T00:00:00.000Z", tvl: [], pps: [] };
  const raw = await obj.text();
  // Best-effort parse — corrupt/old shapes are discarded.
  try {
    return JSON.parse(raw) as HistorySeries;
  } catch {
    return { version: 1, generatedAt: "1970-01-01T00:00:00.000Z", tvl: [], pps: [] };
  }
}

// Append (or replace the current day's) point to a series, keeping the raw
// list compact and strictly time-ascending.
function appendSeriesPoint(series: { t: number; v: number }[], t: number, v: number): void {
  if (series.length > 0 && series[series.length - 1].t === t) {
    series[series.length - 1].v = v;
    return;
  }
  if (series.length > 0 && series[series.length - 1].t > t) return; // out-of-order, ignore
  series.push({ t, v });
  // Keep history bounded to ~2 years to keep the JSON small.
  const MAX_POINTS = 730;
  if (series.length > MAX_POINTS) series.splice(0, series.length - MAX_POINTS);
}

// Insert/replace a point at its sorted position (used by backfill, which adds
// past days before the existing "today" point, unlike the forward sampler).
function upsertSeriesPoint(series: { t: number; v: number }[], t: number, v: number): void {
  for (let i = 0; i < series.length; i++) {
    if (series[i].t === t) {
      series[i].v = v;
      return;
    }
    if (series[i].t > t) {
      series.splice(i, 0, { t, v });
      return;
    }
  }
  series.push({ t, v });
  const MAX_POINTS = 730;
  if (series.length > MAX_POINTS) series.splice(0, series.length - MAX_POINTS);
}

/**
 * Sample totalAssets/pps for self-hosted strategies into R2 history.
 * Runs on every cron; dedupes to one point per day per metric.
 */
async function sampleHistory(env: Env, logger: Logger, rpcUrls: string[], cvxPrice: number, pxCvxPrice: number) {
  for (const { key, address } of SELF_SAMPLED_VAULTS) {
    try {
      const data = await getVaultData(address, rpcUrls, logger);
      const underlyingPrice = pxCvxPrice;
      if (underlyingPrice <= 0) {
        logger.warn("sampleHistory", `Skipping ${key} — underlying price unavailable`, { cvxPrice, pxCvxPrice });
        continue;
      }
      const t = toDayBucket(Math.floor(Date.now() / 1000));
      const series = await readHistorySeries(env.HISTORY, `history/${key}.json`);
      appendSeriesPoint(series.tvl, t, data.tvl * underlyingPrice);
      appendSeriesPoint(series.pps, t, data.pps);
      series.generatedAt = new Date().toISOString();
      await env.HISTORY.put(`history/${key}.json`, JSON.stringify(series), {
        httpMetadata: { contentType: "application/json" },
      });
      logger.info("sampleHistory", `Recorded ${key}`, { tvlUsd: data.tvl * underlyingPrice, pps: data.pps });
    } catch (e) {
      logger.warn("sampleHistory", `Failed for ${key}`, { error: String(e) });
    }
  }
}

// Inception (deploy) block for the self-sampled strategies. Used by the
// archive backfill to scope the historical range. Verified on-chain:
//   yspxcvx:  tx 0xe7b7... created block 23926415
const BACKFILL_INCEPTION: Record<string, { block: number }> = {
  yspxcvx: { block: 23926415 },
};

// Historical underlying USD price for backfilled TVL, from the Chainlink
// CVX/USD feed (8dp). pxCVX is a 1:1 wrapped CVX, so CVX/USD applies to both
// vaults. Uses latestRoundData() at the given historical block.
async function historicalUnderlyingPrice(key: string, blockHex: string, rpcUrls: string[], logger: Logger): Promise<number> {
  try {
    const answerHex = await ethCall(CVX_USD_FEED, LATEST_ROUND_DATA, rpcUrls, logger, blockHex);
    if (!answerHex || answerHex === "0x") return 0;
    // latestRoundData() → (roundId, answer, startedAt, updatedAt, answeredInRound);
    // answer is word index 1 (8dp). Parse the 32-byte slot starting at byte 32.
    const answer = BigInt("0x" + answerHex.slice(66, 130));
    return Number(answer) / 1e8;
  } catch (e) {
    logger.warn("backfill", "Price read failed", { key, error: String(e) });
    return 0;
  }
}

/**
 * Backfill daily tvl/pps history for self-sampled strategies back to inception
 * (deployment). Reads on-chain state at historical blocks using an archive RPC.
 * Samples one point per UTC day from the deploy block to today.
 *
 * Runs in bounded resumable batches: each invocation processes at most
 * `maxDays` missing days (oldest-first) in parallel, then exits. Repeated calls
 * continue. Idempotent — existing day buckets are preserved and skipped.
 */
async function backfillHistory(env: Env, logger: Logger, rpcUrls: string[], maxDays = 12) {
  const currentBlock = await getBlockNumber(rpcUrls, logger);
  const now = Math.floor(Date.now() / 1000);

  for (const { key, address } of SELF_SAMPLED_VAULTS) {
    const inceptionBlock = BACKFILL_INCEPTION[key];
    if (!inceptionBlock) continue;

    const series = await readHistorySeries(env.HISTORY, `history/${key}.json`);
    // Track tvl and pps separately: a day must be (re)processed if either metric
    // is missing for it. pps is cheap and often already complete, so this keeps
    // TVL backfill from being skipped just because pps happened to be filled.
    const tvlDays = new Set(series.tvl.map((p) => p.t));
    const ppsDays = new Set(series.pps.map((p) => p.t));

    const inceptionSec = await blockToSeconds(inceptionBlock.block, rpcUrls, logger);
    if (inceptionSec === 0) {
      logger.warn("backfill", `Cannot resolve inception timestamp for ${key}`, { block: inceptionBlock.block });
      continue;
    }

    // Measure the actual mean block time between inception and now, so we don't
    // assume 12s/block (avg is ~12.05s but drifts; this anchors the estimate).
    const measuredSecondsPerBlock = (now - inceptionSec) / (Number(currentBlock) - inceptionBlock.block);
    if (measuredSecondsPerBlock <= 0) continue;

    // Start from the first full UTC day at/after deployment (the floored day 0
    // would estimate a block before the vault existed, causing reverts).
    const firstDay = toDayBucket(inceptionSec + 86400);
    const totalDays = Math.floor((now - firstDay) / 86400);

    // Collect missing day buckets (oldest-first), capped at maxDays.
    // A day is a target if either metric is missing for it.
    const targets: { dayStart: number; block: number }[] = [];
    for (let d = 0; d <= totalDays && targets.length < maxDays; d++) {
      const dayStart = firstDay + d * 86400;
      if (dayStart >= now) continue;
      if (tvlDays.has(dayStart) && ppsDays.has(dayStart)) continue;
      const block = inceptionBlock.block + Math.round((dayStart - inceptionSec) / measuredSecondsPerBlock);
      if (block > Number(currentBlock)) continue;
      targets.push({ dayStart, block });
    }

    if (targets.length === 0) {
      logger.info("backfill", `${key} already complete`, { totalDays });
      continue;
    }

        // Fetch in parallel batches to stay within worker subrequest/time limits.
    // Batch to ~12 days (~40 RPC calls) to stay under the 50-subrequest cap.
    const CONCURRENCY = 6;
    let added = 0;
    for (let i = 0; i < targets.length; i += CONCURRENCY) {
      const batch = targets.slice(i, i + CONCURRENCY);
      const results = await Promise.all(batch.map(async ({ dayStart, block }) => {
        const blockHex = "0x" + block.toString(16);
        try {
          const [totalAssetsHex, ppsHex, price] = await Promise.all([
            ethCall(address, TOTAL_ASSETS, rpcUrls, logger, blockHex),
            ethCall(address, PRICE_PER_SHARE, rpcUrls, logger, blockHex),
            historicalUnderlyingPrice(key, blockHex, rpcUrls, logger),
          ]);
          return { dayStart, totalAssets: BigInt(totalAssetsHex), pps: BigInt(ppsHex), price };
        } catch (e) {
          logger.warn("backfill", `Day fetch failed for ${key}`, { dayStart, block, error: String(e) });
          return null;
        }
      }));

      let batchAdded = 0;
      for (const r of results) {
        if (!r) continue;
        // Only write the metric(s) that were actually missing for this day.
        if (!tvlDays.has(r.dayStart) && r.price > 0) {
          upsertSeriesPoint(series.tvl, r.dayStart, bigIntToNumber18(r.totalAssets) * r.price);
          tvlDays.add(r.dayStart);
        }
        if (!ppsDays.has(r.dayStart)) {
          upsertSeriesPoint(series.pps, r.dayStart, bigIntToNumber18(r.pps));
          ppsDays.add(r.dayStart);
        }
        batchAdded++;
      }
      added += batchAdded;

      if (batchAdded > 0) {
        series.generatedAt = new Date().toISOString();
        await env.HISTORY.put(`history/${key}.json`, JSON.stringify(series), {
          httpMetadata: { contentType: "application/json" },
        });
      }
    }

    logger.info("backfill", `Backfilled ${key}`, { totalDays, processed: added, measuredSecondsPerBlock });
  }
}

// Estimate a block's unix timestamp (used to compute day buckets for backfill).
async function blockToSeconds(block: number, rpcUrls: string[], _logger: Logger): Promise<number> {
  const blockHex = "0x" + block.toString(16);
  for (const rpcUrl of rpcUrls) {
    try {
      const { url: cleanUrl, headers } = rpcHeaders(rpcUrl);
      const response = await fetchWithRetry(cleanUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: [blockHex, false] }),
      }, 1);
      if (response.ok) {
      const json = (await response.json()) as { result?: { timestamp?: string } };
      if (json.result?.timestamp) return parseInt(json.result.timestamp, 16);
      }
    } catch { /* try next */ }
  }
  return 0;
}

/** True only when REFRESH_SECRET is configured and the request carries it. */
function hasRefreshSecret(request: Request, env: Env): boolean {
  const secret = env.REFRESH_SECRET;
  if (!secret) return false;
  return timingSafeEqual(request.headers.get("x-refresh-secret") ?? "", secret);
}

export default {
  // Cron trigger handler
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    const logger = new Logger();
    // Historical sampling is independent of the current-value cache and Kong.
    // Use the configured archive provider only; don't hide archive failures
    // behind a different public endpoint.
    if (controller.cron === HISTORY_CRON) {
      const archiveRpcUrl = await resolveRpcUrl(env);
      if (!archiveRpcUrl) logger.warn("history", "No archive RPC URL resolved; history sampling skipped");
      else try {
        const { url, headers } = rpcHeaders(archiveRpcUrl);
        await maintainHistory(env.HISTORY, async (method, params) => {
          const response = await fetch(url, { method: "POST", headers,
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15000) });
          if (!response.ok) throw new Error(`Archive HTTP ${response.status}`);
          const body = await response.json() as { result?: unknown; error?: unknown };
          if (body.error || body.result === undefined) throw new Error("Archive read unavailable");
          return body.result;
        }, (key, error) => logger.warn("history", "History sample failed for vault", { key, reason: errorReason(error) }));
      } catch { logger.warn("history", "Archive sampling failed; stored history retained"); }
      ctx.waitUntil(logger.flush(env.LOGS));
      return;
    }
    try {
      await probeEnso(env, logger);
      await checkSiteEnsoBudget(env, logger);
    } catch (e) {
      logger.warn("scheduled", "Enso probe failed (non-fatal)", { error: String(e) });
    }
    try {
      const data = await fetchVaultData(env, logger);
      await storeSnapshot(env, data, logger);
      logger.info("scheduled", "Vault data cached", { lastUpdated: data.lastUpdated });

      // Retain the legacy yspxCVX sampler; tracked history runs on HISTORY_CRON.
      // Must not block/short-circuit the main cache write if it fails.
      try {
        const { rpcUrls } = await getRpcUrls(env);
        await sampleHistory(env, logger, rpcUrls, (data as { cvxPrice?: number }).cvxPrice ?? 0, (data as { pxCvxPrice?: number }).pxCvxPrice ?? 0);
      } catch (e) {
        logger.error("scheduled", "History sampling failed (non-fatal)", { error: String(e) });
      }
    } catch (error) {
      logger.error("scheduled", "Failed to cache vault data", { error: String(error) });
    }
    ctx.waitUntil(logger.flush(env.LOGS));
  },

  // HTTP handler for manual trigger and reading cache
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // GET /api/logs - View recent logs (requires secret)
    if (url.pathname === "/api/logs") {
      if (request.method !== "GET" || !hasRefreshSecret(request, env)) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      const level = url.searchParams.get("level");
      const limit = Math.min(Number(url.searchParams.get("limit") || 100), 500);
      const source = url.searchParams.get("source");

      let query = "SELECT * FROM logs WHERE 1=1";
      const params: string[] = [];
      if (level) { query += " AND level = ?"; params.push(level); }
      if (source) { query += " AND source = ?"; params.push(source); }
      query += " ORDER BY id DESC LIMIT ?";
      params.push(String(limit));

      const result = await env.LOGS.prepare(query).bind(...params).all();
      return new Response(JSON.stringify(result.results), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    // GET /api/enso-status - Shared Enso availability (written by the cron probe)
    if (url.pathname === "/api/enso-status") {
      const status = await env.VAULT_CACHE.get(ENSO_STATUS_KEY);
      return new Response(status ?? JSON.stringify({ available: null }), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    // GET /api/vaults - Read cached data (with fallback to live fetch)
    if (url.pathname === "/api/vaults") {
      const cached = await env.VAULT_CACHE.get("vault-data");
      if (cached) {
        return new Response(cached, {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=60",
            "Access-Control-Allow-Origin": "*",
          },
        });
      }

      // Cache empty: fetch on demand, at most once a minute across requests
      // (each attempt makes paid upstream calls), else serve the last good snapshot.
      const logger = new Logger();
      try {
        if (!(await env.VAULT_CACHE.get(ON_DEMAND_LOCK_KEY))) {
          await env.VAULT_CACHE.put(ON_DEMAND_LOCK_KEY, "1", { expirationTtl: 60 });
          try {
            const data = await fetchVaultData(env, logger);
            await storeSnapshot(env, data, logger);
            return new Response(JSON.stringify(data), {
              headers: {
                "Content-Type": "application/json",
                "Cache-Control": "public, max-age=60",
                "Access-Control-Allow-Origin": "*",
              },
            });
          } catch (error) {
            logger.error("fetch", "Failed to fetch vault data on demand", { error: String(error) });
          }
        }
        const lastGood = await env.VAULT_CACHE.get(LAST_GOOD_KEY);
        if (lastGood && isServableLastGood(lastGood)) {
          logger.warn("fetch", "Serving the last good snapshot; current one unavailable");
          return new Response(lastGood, {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "public, max-age=60",
              "Access-Control-Allow-Origin": "*",
              "x-yld-snapshot": "stale",
            },
          });
        }
        return new Response(JSON.stringify({ error: "Failed to fetch vault data" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      } finally {
        ctx.waitUntil(logger.flush(env.LOGS));
      }
    }

    // POST /api/vaults/refresh - Manual refresh (requires secret)
    if (url.pathname === "/api/vaults/refresh" && request.method === "POST") {
      if (!hasRefreshSecret(request, env)) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }

      const logger = new Logger();
      try {
        const data = await fetchVaultData(env, logger);
        await storeSnapshot(env, data, logger);
        return new Response(JSON.stringify(data), {
          headers: { "Content-Type": "application/json" },
        });
      } catch {
        logger.warn("refresh", "Refresh failed; previous snapshot retained");
        return new Response(JSON.stringify({ error: "Refresh failed; previous snapshot retained" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      } finally {
        ctx.waitUntil(logger.flush(env.LOGS));
      }
    }

    // POST /api/backfill - One-shot archive backfill of self-sampled history
    // to inception (requires secret). Makes many RPC calls, so must be
    // triggered explicitly rather than run on every cron.
    if (url.pathname === "/api/backfill" && request.method === "POST") {
      if (!hasRefreshSecret(request, env)) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }

      const logger = new Logger();
      try {
        // Backfill needs archive-capable RPCs (historical eth_call). Use the
        // configured archive node (RPC_URL) exclusively — it's the primary
        // archive provider and the public/other nodes reject past-block reads
        // and waste subrequests.
        const archiveRpcUrl = await resolveRpcUrl(env);
        if (!archiveRpcUrl) throw new Error("No archive RPC configured");
        const rpcUrls = [archiveRpcUrl];
        await backfillHistory(env, logger, rpcUrls);
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "Content-Type": "application/json" },
        });
      } catch (e) {
        logger.error("backfill", "Backfill failed", { error: String(e) });
        return new Response(JSON.stringify({ error: "Backfill failed" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      } finally {
        ctx.waitUntil(logger.flush(env.LOGS));
      }
    }

    // GET /api/history?vault=yscvx&metric=tvl|pps - Serve self-sampled R2 history
    if (url.pathname === "/api/history") {
      const key = url.searchParams.get("key");
      const metric = url.searchParams.get("metric") === "pps" ? "pps" : "tvl";
      if (isHistoryKey(key)) return historyResponse(env.HISTORY, key, metric);
      const allowed = SELF_SAMPLED_VAULTS.some((v) => v.key === key);
      if (!key || !allowed) {
        return new Response(JSON.stringify({ error: "Invalid key" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      const series = await readHistorySeries(env.HISTORY, `history/${key}.json`);
      const points = (series[metric] ?? []).map((p) => ({ time: p.t, value: p.v }));
      return new Response(JSON.stringify({ data: { timeseries: points } }), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=3600",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }

    return new Response("Not found", { status: 404 });
  },
};
