// Run: node workers/testing/replay-vault-cache.mjs. All outbound reads are fixture-backed.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const __dirname = import.meta.dirname;
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));
const { build } = wranglerRequire('esbuild');
const { Miniflare, convertV4MiniflareOptions, Response: MFResponse } = wranglerRequire('miniflare');
const fixture = JSON.parse(readFileSync(path.join(__dirname, 'fixtures/vault-cache-snapshot.json')));
let mode = 'healthy';
const telegram = [];
const CVX_FEED = '0xd962fC30A72A84cE50161031391756Bf2876Af5D';
const CRVUSD_FEED = '0xEEf0C605546958c1f899b6fB336C20671f9cD49F';
const CVXCRV_ORACLE = '0xD7063E7e5EbF99b55c56F231f374F97C8578653a';
const CVXCRV = '0x62B9c7356A2Dc64a1969e19C23e4f579F9810Aa7';
const vaults = Object.values(fixture).filter(v => v && typeof v === 'object' && v.address);
function response(value, status = 200) { return new MFResponse(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }); }
async function outbound(req) {
  const url = new URL(req.url);
  if (url.hostname === 'chainid.network') return response([{ chainId: 1, rpc: [] }]);
  if (url.hostname === 'kong.yearn.farm') {
    if (mode === 'kong-error') return response({ errors: [{ message: 'Unavailable' }] });
    const data = {};
    for (const key of ['ycvxcrv','yscvxcrv']) {
      const v = fixture[key];
      data[key] = { totalAssets: v.totalAssets, pricePerShare: v.pricePerShare, decimals: '18', tvl: { close: v.tvlUsd } };
    }
    if (mode === 'kong-null') data.yscvxcrv = null;
    if (mode === 'invalid-tvl') data.yscvxcrv.tvl.close = -1;
    return response({ data });
  }
  if (url.hostname === 'api.telegram.org') { telegram.push((await req.json()).text); return response({ ok: true }); }
  if (url.hostname === 'api.enso.finance') {
    if (mode === 'enso-quota') return response({ statusCode: 429, error: 'monthly_credit_quota_exceeded' }, 429);
    return response({ price: mode === 'missing-price' ? 0 : fixture.cvxPrice });
  }
  if (url.hostname === 'coins.llama.fi') {
    if (mode === 'missing-price') return response({ coins: {} });
    const key = decodeURIComponent(url.pathname.split('/').pop());
    const price = key.toLowerCase().endsWith(CVXCRV.toLowerCase()) ? fixture.cvxCrvPrice : fixture.cvxPrice;
    return response({ coins: { [key]: { price, timestamp: Math.floor(Date.now() / 1000) } } });
  }
  if (url.hostname !== 'fixture.invalid') throw new Error(`Unexpected outbound: ${url.hostname}`);
  const body = await req.json();
  if (body.method === 'eth_blockNumber') return response({ result: '0x18c0000' });
  assert.equal(body.method, 'eth_call');
  const { to, data } = body.params[0];
  const chainDown = mode === 'missing-price' || mode === 'chain-down';
  const word = n => BigInt(n).toString(16).padStart(64, '0');
  const round = answer => '0x' + word(1) + word(answer) + word(0) + word(Math.floor(Date.now() / 1000)) + word(1);
  if (to.toLowerCase() === CVX_FEED.toLowerCase() && data === '0xfeaf968c') return chainDown ? response({ error: { code: 3, message: 'execution reverted' } }) : response({ result: round(Math.round(fixture.cvxPrice * 1e8)) });
  if (to.toLowerCase() === CRVUSD_FEED.toLowerCase() && data === '0xfeaf968c') return chainDown ? response({ error: { code: 3, message: 'execution reverted' } }) : response({ result: round(1e8) });
  if (to.toLowerCase() === CVXCRV_ORACLE.toLowerCase() && data === '0xa035b1fe') return chainDown ? response({ error: { code: 3, message: 'execution reverted' } }) : response({ result: '0x' + word(BigInt(Math.round(fixture.cvxCrvPrice * 1e6)) * 10n ** 12n) });
  const v = vaults.find(v => v.address.toLowerCase() === to.toLowerCase());
  if (!v) return response({ result: '0xde0b6b3a7640000' }); // Curve probe output: 1 token.
  if (mode === 'rpc-error' && to.toLowerCase() === fixture.yscvx.address.toLowerCase()) return response({ error: { code: -32000, message: 'Read unavailable' } });
  if (mode === 'apy-error' && data.startsWith('0x07a2d13a')) return response({ error: { code: -32000, message: 'Archive unavailable' } });
  let value = data === '0x01e1d114' ? BigInt(v.totalAssets) : BigInt(v.pricePerShare);
  if (mode === 'zero-assets' && data === '0x01e1d114') value = 0n;
  if (mode === 'invalid-pps' && data === '0x99530b06') value = 0n;
  return response({ result: '0x' + value.toString(16) });
}
(async () => {
  const bundle = await build({ entryPoints: ['workers/vault-cache.ts'], bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022' });
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-09-02', host: '127.0.0.1',
    kvNamespaces: ['VAULT_CACHE'], d1Databases: ['LOGS'], r2Buckets: ['HISTORY'], persist: mkdtempSync(path.join(tmpdir(), 'yld-cache-replay-')),
    bindings: { RPC_URL: 'https://fixture.invalid', ENSO_API_KEY: 'local-fixture', REFRESH_SECRET: 'local-fixture', TELEGRAM_BOT_TOKEN: 'fixture', TELEGRAM_CHAT_ID: 'fixture', ENSO_DAILY_CREDIT_BUDGET: '100' }, outboundService: outbound }));
  try {
    const env = await mf.getBindings();
    await env.LOGS.exec('CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT, level TEXT, source TEXT, message TEXT, meta TEXT)');
    const refresh = () => mf.dispatchFetch('http://localhost/api/vaults/refresh', { method: 'POST', headers: { 'x-refresh-secret': 'local-fixture' } });
    let r = await refresh(); assert.equal(r.status, 200); const healthy = await r.json();
    assert.equal(healthy.yscvx.totalAssets, fixture.yscvx.totalAssets);
    assert.equal(healthy.yscvx.apy, 0);
    assert.deepEqual(healthy.priceSources, { cvxCrvPrice: 'chain', cvxPrice: 'chain', pxCvxPrice: 'chain' });
    assert(Math.abs(healthy.cvxPrice - fixture.cvxPrice) < 1e-6 && Math.abs(healthy.cvxCrvPrice - fixture.cvxCrvPrice) < 1e-5);
    console.log('PASS prices come from chain first');
    const seeded = JSON.stringify({ ...healthy, lastUpdated: '2026-09-13T00:00:00.000Z' });
    for (const failure of ['rpc-error', 'invalid-pps', 'kong-error', 'kong-null', 'invalid-tvl', 'missing-price']) {
      await env.VAULT_CACHE.put('vault-data', seeded); mode = failure;
      r = await refresh(); assert.equal(r.status, 503, failure);
      assert.equal(await env.VAULT_CACHE.get('vault-data'), seeded, failure);
      const retained = await (await mf.dispatchFetch('http://localhost/api/vaults')).json();
      assert.equal(retained.lastUpdated, '2026-09-13T00:00:00.000Z');
      console.log('PASS preserves previous snapshot:', failure);
    }
    mode = 'rpc-error'; await (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' });
    assert.equal(await env.VAULT_CACHE.get('vault-data'), seeded);
    console.log('PASS scheduled refresh failure preserves snapshot');
    mode = 'chain-down'; r = await refresh(); assert.equal(r.status, 200); const viaLlama = await r.json();
    assert.equal(viaLlama.priceSources.cvxPrice, 'defillama'); assert.equal(viaLlama.priceSources.cvxCrvPrice, 'defillama');
    assert.equal(viaLlama.cvxPrice, fixture.cvxPrice);
    console.log('PASS DefiLlama stands in when the chain read fails');
    const fallback = viaLlama;
    // Current snapshot gone and refresh failing: serve the last good copy, marked stale.
    mode = 'rpc-error'; await env.VAULT_CACHE.delete('vault-data');
    r = await mf.dispatchFetch('http://localhost/api/vaults'); assert.equal(r.status, 200);
    const storedLastGood = JSON.parse(await env.VAULT_CACHE.get('vault-data-last-good'));
    assert.equal(storedLastGood.lastUpdated, healthy.lastUpdated); // rewritten at most hourly
    assert.equal(r.headers.get('x-yld-snapshot'), 'stale'); assert.equal((await r.json()).lastUpdated, storedLastGood.lastUpdated);
    assert(await env.VAULT_CACHE.get('vault-data-on-demand-lock'));
    console.log('PASS empty cache serves the last good snapshot');
    await env.VAULT_CACHE.delete('vault-data-on-demand-lock');
    await env.VAULT_CACHE.put('vault-data-last-good', JSON.stringify({ ...fallback, lastUpdated: new Date(Date.now() - 8 * 86400_000).toISOString() }));
    r = await mf.dispatchFetch('http://localhost/api/vaults'); assert.equal(r.status, 503);
    console.log('PASS last good snapshot older than 7 days is not served');
    await env.VAULT_CACHE.delete('vault-data-last-good');
    r = await mf.dispatchFetch('http://localhost/api/vaults'); assert.equal(r.status, 503);
    console.log('PASS cold failure is unavailable, never zero');
    mode = 'zero-assets'; r = await refresh(); assert.equal(r.status, 200); const zero = await r.json(); assert.equal(zero.yscvx.totalAssets, '0'); assert.equal(zero.yscvx.tvlUsd, 0);
    console.log('PASS verified zero balance accepted');
    mode = 'apy-error'; r = await refresh(); assert.equal(r.status, 200); assert.equal((await r.json()).yscvx.apy, null);
    console.log('PASS unavailable APY remains null');
    mode = 'healthy'; r = await refresh(); assert.equal(r.status, 200);
    const entry = (await env.VAULT_CACHE.list()).keys.find(k => k.name === 'vault-data');
    assert(entry.expiration - Math.floor(Date.now()/1000) > 86000);
    const lastGoodEntry = (await env.VAULT_CACHE.list()).keys.find(k => k.name === 'vault-data-last-good');
    assert(lastGoodEntry && !lastGoodEntry.expiration);
    console.log('PASS recovery and 24-hour retention');
    r = await mf.dispatchFetch('http://localhost/api/logs'); assert.equal(r.status, 401);
    r = await mf.dispatchFetch('http://localhost/api/logs', { headers: { 'x-refresh-secret': 'wrong' } }); assert.equal(r.status, 401);
    r = await mf.dispatchFetch('http://localhost/api/logs', { method: 'POST', headers: { 'x-refresh-secret': 'local-fixture' } }); assert.equal(r.status, 401);
    r = await mf.dispatchFetch('http://localhost/api/logs?limit=5', { headers: { 'x-refresh-secret': 'local-fixture' } }); assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), null); assert(Array.isArray(await r.json()));
    console.log('PASS log reads require the refresh secret');
    await (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' });
    assert(await env.HISTORY.get('history/yspxcvx.json'));
    assert.equal(JSON.parse(await env.VAULT_CACHE.get('enso-status')).available, true);
    r = await mf.dispatchFetch('http://localhost/api/enso-status'); assert.equal((await r.json()).available, true);
    console.log('PASS cron records shared Enso availability');
    assert.equal(telegram.length, 0); // first reading 'available': no alert
    // Enso starts refusing: one alert on the change, none on the next unchanged reading.
    const stale = new Date(Date.now() - 20 * 60_000).toISOString();
    await env.VAULT_CACHE.put('enso-status', JSON.stringify({ available: true, checkedAt: stale }));
    mode = 'enso-quota'; await (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' });
    assert.equal(JSON.parse(await env.VAULT_CACHE.get('enso-status')).available, false);
    assert.equal(telegram.length, 1); assert.match(telegram[0], /refusing/);
    await env.VAULT_CACHE.put('enso-status', JSON.stringify({ available: false, checkedAt: stale }));
    await (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' });
    assert.equal(telegram.length, 1);
    console.log('PASS Enso refusal alerts once on the change');
    // Site budget reached: one alert per day.
    await env.LOGS.exec('CREATE TABLE IF NOT EXISTS enso_budget (day TEXT PRIMARY KEY, credits INTEGER NOT NULL)');
    await env.LOGS.prepare('INSERT INTO enso_budget (day, credits) VALUES (?1, ?2)').bind(new Date().toISOString().slice(0, 10), 150).run();
    mode = 'healthy';
    await (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' });
    await (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' });
    const budgetAlerts = telegram.filter(t => /budget/.test(t));
    assert.equal(budgetAlerts.length, 1); assert.match(budgetAlerts[0], /150 of 100/);
    assert(!telegram.some(t => /local-fixture|fixture\.invalid/.test(t)));
    console.log('PASS budget alert once per day, no secrets in messages');
    console.log('PASS healthy scheduled refresh and R2 history sampling');
  } finally { await mf.dispose(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
