import test from 'node:test';
import assert from 'node:assert/strict';
import { BILLING_TEAM_ADAPTERS } from '../src/host/billing-team.js';
import { sha16 } from '../src/host/adapters/types.js';

// The billing add-ons, each against a fake fetch keyed by exact URL and a pinned clock, so
// nothing here touches the network or the wall clock.
const byId = (id) => BILLING_TEAM_ADAPTERS.find((a) => a.id === id);
const minimax = byId('minimax-billing');
const kimi = byId('kimi-billing');
const xai = byId('xai-billing');

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0); // 2026-12-21 20:00 CST
const DAY = 86_400_000;
// Day boundaries as UTC instants: a CST day opens at 16:00Z of the day before, a UTC day at 00:00Z.
const cstToday = Date.UTC(2026, 11, 20, 16);
const cstStart = cstToday - 7 * DAY;
const utcToday = Date.UTC(2026, 11, 21);
const utcStart = utcToday - 7 * DAY;

const jsonRes = (body, status = 200, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  text: async () => JSON.stringify(body),
});
const notFound = () => jsonRes({ error: 'unexpected' }, 404);
const serverError = () => jsonRes({ error: 'down' }, 500);
const rateLimited = () => jsonRes({ error: { message: 'rate limit exceeded' } }, 429, { 'retry-after': '42' });
const unauthorized = (message) => () => jsonRes({ error: { type: 'authentication_error', code: 'invalid_api_key', message } }, 401);

/** Never answers unless the caller aborts, the way a real socket behaves. */
const hangUntilAborted = (init) => new Promise((_, reject) => {
  const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  if (init?.signal?.aborted) return fail();
  init?.signal?.addEventListener('abort', fail, { once: true });
});

/** A fetch stub keyed by exact URL: a body answers 200, a function returns the response. Unrouted URLs get 404. */
function fakeFetch(routes = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const route = routes[String(url)];
    if (route === undefined) return notFound();
    return typeof route === 'function' ? route(init) : jsonRes(route);
  };
  return { fetchImpl, calls, urls: () => calls.map((c) => c.url) };
}

/** The runtime shape the registry hands an adapter; `creds` stands in for the DSH credential store. */
function runtimeOf(fetchImpl, env = {}, settings = {}, creds = {}) {
  return {
    fetchImpl,
    now: () => NOW,
    settings,
    env,
    ...(Object.keys(creds).length ? { resolveCredential: async (ref) => (creds[ref] ? { value: creds[ref], source: 'dsh-credentials' } : null) } : {}),
  };
}

/**
 * Resolve an add-on's source and collect its lines, the way the registry does when it lends
 * them to a provider. `baseURL` is what the DSH provider behind the snapshot points at.
 */
async function collect(adapter, routes, { env = {}, settings = {}, creds = {}, matchCtx = {}, baseURL = null, signal } = {}) {
  const net = fakeFetch(routes);
  const runtime = runtimeOf(net.fetchImpl, env, settings, creds);
  if (baseURL) runtime.getDshProviderProfile = () => ({ baseURL });
  const source = await adapter.resolveSource(runtime, { matchCtx });
  const facts = source ? await adapter.fetchFacts(runtime, source, { matchCtx, signal }) : null;
  return { source, facts, net, runtime };
}

const CN_ADMIN = { MINIMAX_ADMIN_API_KEY: 'admin-cn-test' };
const KIMI_ADMIN = { MOONSHOT_ADMIN_KEY: 'sk-admin-test' };
const XAI_KEY = { XAI_MANAGEMENT_API_KEY: 'xai-mgmt-test' };

/* ============================================================================
 * Contract
 * ========================================================================== */
test('Billing add-ons never route, hold a QUOTA_ credential of their own and cover only their provider family', () => {
  assert.deepEqual(BILLING_TEAM_ADAPTERS.map((a) => a.id), ['minimax-billing', 'kimi-billing', 'xai-billing']);
  for (const adapter of BILLING_TEAM_ADAPTERS) {
    assert.equal(adapter.isBillingAddon, true);
    assert.equal(adapter.category, 'balance');
    assert.equal(adapter.tier, 'official');
    assert.equal(adapter.match({ providerId: 'minimax', modelId: 'MiniMax-M2.5' }), 0, `${adapter.id} never routes`);
    assert.equal(adapter.match({ providerId: adapter.id, modelId: '' }), 0, 'not even for a provider named after it');
    assert.match(adapter.credentialRef, /^QUOTA_/, 'the settings card shows a key field for a QUOTA_ ref');
    assert.equal(typeof adapter.fetchFacts, 'function');
    assert.equal(typeof adapter.detectSource, 'function');
    for (const text of ['name', 'shortName', 'description', 'descriptionEn', 'setupHintZh', 'setupHintEn']) {
      assert.ok(String(adapter[text]).trim(), `${adapter.id}.${text}`);
    }
    assert.ok(Array.isArray(adapter.defaultEnvRefs) && adapter.defaultEnvRefs.length > 0);
    assert.ok(Array.isArray(adapter.families.include) && adapter.families.include.length > 0);
    assert.deepEqual(adapter.families.excludeAdapters, []);
  }
  // The registry's rule: lowercased provider / adapter ids against `include`, minus `excludeAdapters`.
  const covers = (adapter, id) => adapter.families.include.some((pattern) => pattern.test(String(id).toLowerCase()));
  for (const id of ['minimax', 'minimax-cn', 'MiniMax-CN', 'dsh:minimax']) assert.equal(covers(minimax, id), true, `minimax-billing covers ${id}`);
  for (const id of ['kimi', 'kimi-coding', 'moonshotai', 'moonshotai-cn', 'MoonshotAI']) assert.equal(covers(kimi, id), true, `kimi-billing covers ${id}`);
  for (const id of ['xai', 'grok', 'XAI']) assert.equal(covers(xai, id), true, `xai-billing covers ${id}`);
  const strangers = ['openai', 'deepseek', 'codex', 'claude', 'gemini', 'zcode-bigmodel', 'ollama', 'stepfun', 'copilot'];
  for (const adapter of BILLING_TEAM_ADAPTERS) {
    for (const id of strangers) assert.equal(covers(adapter, id), false, `${adapter.id} must not cover ${id}`);
  }
  assert.equal(covers(minimax, 'kimi-coding'), false);
  assert.equal(covers(minimax, 'xai'), false);
  assert.equal(covers(kimi, 'minimax-cn'), false);
  assert.equal(covers(kimi, 'xai'), false);
  assert.equal(covers(xai, 'minimax-cn'), false);
  assert.equal(covers(xai, 'kimi-coding'), false);
  // The env names are the ones the regular adapters already read, so nobody configures a key twice.
  assert.equal(xai.credentialRef, 'QUOTA_GROK_MANAGEMENT_KEY', 'the same stored management key serves grok and this add-on');
  assert.deepEqual(xai.defaultEnvRefs.slice(0, 1), ['XAI_MANAGEMENT_API_KEY']);
  assert.deepEqual(minimax.defaultEnvRefs, ['MINIMAX_ADMIN_API_KEY', 'MINIMAX_IO_ADMIN_API_KEY']);
  assert.deepEqual(kimi.defaultEnvRefs, ['MOONSHOT_ADMIN_KEY', 'KIMI_ADMIN_KEY']);
});

/* ============================================================================
 * MiniMax pay-as-you-go billing
 * ========================================================================== */
const MINIMAX_COSTS_CN = `https://api.minimax.cn/v1/admin/billing/costs?start_time=${cstStart / 1000}&end_time=${cstToday / 1000}&bucket_width=1d&limit=7`;
const MINIMAX_BALANCE_CN = 'https://api.minimax.cn/v1/admin/balance';
const MINIMAX_COSTS_IO = `https://api.minimax.io/v1/admin/billing/costs?start_time=${utcStart / 1000}&end_time=${utcToday / 1000}&bucket_width=1d&limit=7`;
const MINIMAX_BALANCE_IO = 'https://api.minimax.io/v1/admin/balance';

/** The start of a December 2026 day, in the seconds the costs endpoint counts from. */
const cstDay = (day) => Date.UTC(2026, 11, day - 1, 16) / 1000;
const utcDay = (day) => Date.UTC(2026, 11, day) / 1000;
const costBucket = (startSec, currency, ...actual) => ({
  start_time: startSec,
  end_time: startSec + 86400,
  results: actual.map((value) => ({
    amount: { list_amount: '57', discounted_amount: '51.3', voucher_amount: '0', actual_amount: value, currency },
    fee_id: 'CN-TEXT-HYNGYXTZ', fee_name: 'MiniMax-M4 输出 token', product_id: 'MiniMax-M4',
    usage_item: 'output_tokens', usage_item_name: '输出 token',
    api_key_id: '2125915780615778336', api_key_name: 'prod-agent-key', quantity: '2850000', quantity_unit: 'token',
  })),
});
const cstCosts = (...days) => ({ data: days.map(([day, ...actual]) => costBucket(cstDay(day), 'CNY', ...actual)), has_more: false, next_page: null });
const utcCosts = (...days) => ({ data: days.map(([day, ...actual]) => costBucket(utcDay(day), 'USD', ...actual)), has_more: false, next_page: null });
// The seven whole days before today (12-14 … 12-20); two amounts are full-precision strings.
const MINIMAX_WEEK = cstCosts([14, '10'], [15], [16, '4.995', '0.005'], [17, '20.5'], [18, '1'], [19, '3.5'], [20, '30.5', '10.8']);
// The two documented examples of /v1/admin/balance.
const MINIMAX_FUNDED = { group_id: '1900000000000000001', available_amount: '152.35', cash_balance: '102.35', voucher_balance: '20.00', overdraft_limit: '30.00', owed_amount: '0.00', currency: 'CNY', balance_as_of: 1793548800 };
const MINIMAX_OVERDUE = { group_id: '1900000000000000001', available_amount: '-7.30', cash_balance: '0.00', voucher_balance: '2.00', overdraft_limit: '3.00', owed_amount: '12.30', currency: 'CNY', balance_as_of: 1793548800 };

const minimaxCollect = (routes, options = {}) => collect(minimax, routes, { env: CN_ADMIN, matchCtx: { providerId: 'minimax-cn' }, ...options });

test('MiniMax billing has no source until an Admin Key exists, and an inference key is never taken for one', async () => {
  const net = fakeFetch({});
  const runtime = runtimeOf(net.fetchImpl, { MINIMAX_CN_API_KEY: 'sk-mm-inference', MINIMAX_API_KEY: 'sk-mm-inference' });
  assert.equal(await minimax.resolveSource(runtime, { matchCtx: { providerId: 'minimax-cn' } }), null);
  assert.equal(await minimax.detectSource(runtime), null);
  assert.deepEqual(net.urls(), []);

  // The DSH credential wins over the environment and names the site in its fingerprint.
  const stored = runtimeOf(net.fetchImpl, CN_ADMIN, {}, { QUOTA_MINIMAX_ADMIN_KEY: 'stored-admin' });
  const source = await minimax.resolveSource(stored, { matchCtx: { providerId: 'minimax-cn' } });
  assert.equal(source.token, 'stored-admin');
  assert.equal(source.source, 'dsh (QUOTA_MINIMAX_ADMIN_KEY)');
  assert.equal(source.adminOrigin, 'https://api.minimax.cn', 'the documented mainland Admin API host');
  assert.equal(source.fingerprint, `minimax-billing:cn:cred:QUOTA_MINIMAX_ADMIN_KEY:${sha16('stored-admin')}`);
  assert.deepEqual(await minimax.detectSource(stored), { source: 'dsh (QUOTA_MINIMAX_ADMIN_KEY)', fingerprint: source.fingerprint });

  const fromEnv = await minimax.resolveSource(runtimeOf(net.fetchImpl, CN_ADMIN), { matchCtx: { providerId: 'minimax-cn' } });
  assert.equal(fromEnv.source, 'env (MINIMAX_ADMIN_API_KEY)');
});

test('MiniMax billing asks for the seven whole days before today in site time and sums what was actually paid', async () => {
  const { facts, net } = await minimaxCollect({ [MINIMAX_COSTS_CN]: MINIMAX_WEEK, [MINIMAX_BALANCE_CN]: MINIMAX_FUNDED });
  assert.deepEqual(facts, [
    { label: '昨日花费', labelEn: 'Yesterday', value: '¥41.30', sub: '12-20' },
    { label: '近 7 天花费', labelEn: 'Last 7 days', value: '¥81.30', sub: '实付现金 · T+1 更新', subEn: 'cash paid · updated T+1' },
    { label: '现金余额', labelEn: 'Cash balance', value: '¥102.35' },
    { label: '代金券余额', labelEn: 'Voucher balance', value: '¥20.00' },
    { label: '授信透支额度', labelEn: 'Overdraft limit', value: '¥30.00' },
  ]);
  assert.deepEqual(net.urls(), [MINIMAX_COSTS_CN, MINIMAX_BALANCE_CN]);
  for (const call of net.calls) assert.equal(call.init.headers.authorization, 'Bearer admin-cn-test');
  // The endpoint documents Unix seconds and aligns 1d buckets itself: one request, seven buckets, no grouping.
  const query = new URL(MINIMAX_COSTS_CN).searchParams;
  assert.equal(query.get('start_time'), String(cstStart / 1000));
  assert.equal(query.get('end_time'), String(cstToday / 1000));
  assert.equal(query.get('bucket_width'), '1d');
  assert.equal(query.get('group_by'), null);
  // Identifiers and the available total stay out: a workspace id is nobody's business in a card, and the
  // total is what minimaxAdapter shows.
  const text = JSON.stringify(facts);
  for (const secret of ['1900000000000000001', '2125915780615778336', 'prod-agent-key', '¥152.35']) assert.equal(text.includes(secret), false, secret);
});

test('MiniMax billing follows the provider to the global site: api.minimax.io, UTC days, USD', async () => {
  const global = { group_id: '1900000000000000002', available_amount: '152.35', cash_balance: '102.35', voucher_balance: '20.00', overdraft_limit: '0.00', owed_amount: '5.00', currency: 'USD', balance_as_of: 1793548800 };
  const routes = {
    [MINIMAX_COSTS_IO]: utcCosts([19, '2'], [20, '7.5']),
    [MINIMAX_BALANCE_IO]: global,
    // A mainland call would answer 404 here, so a wrong site choice cannot pass unnoticed.
    [MINIMAX_COSTS_CN]: notFound,
  };
  const ioAdmin = { MINIMAX_IO_ADMIN_API_KEY: 'admin-io-test' };
  const byProvider = await minimaxCollect(routes, { env: ioAdmin, matchCtx: { providerId: 'minimax' } });
  assert.deepEqual(byProvider.net.urls(), [MINIMAX_COSTS_IO, MINIMAX_BALANCE_IO]);
  assert.equal(byProvider.source.site, 'intl');
  assert.equal(byProvider.source.fingerprint.startsWith('minimax-billing:intl:'), true);
  assert.deepEqual(byProvider.facts, [
    { label: '昨日花费', labelEn: 'Yesterday', value: '$7.50', sub: '12-20' },
    { label: '近 7 天花费', labelEn: 'Last 7 days', value: '$9.50', sub: '实付现金 · T+1 更新', subEn: 'cash paid · updated T+1' },
    { label: '现金余额', labelEn: 'Cash balance', value: '$102.35' },
    { label: '代金券余额', labelEn: 'Voucher balance', value: '$20.00' },
    { label: '欠费', labelEn: 'Arrears', value: '$5.00', tone: 'high' },
  ]);

  // The Base URL override picks the site, and the global site also accepts the plain MINIMAX_ADMIN_API_KEY
  // name, as minimaxAdapter does.
  const byOverride = await minimaxCollect(routes, { settings: { providerOverrides: { 'minimax-billing': { baseUrl: 'https://api.minimax.io' } } } });
  assert.equal(byOverride.source.site, 'intl');
  assert.equal(byOverride.net.calls[0].init.headers.authorization, 'Bearer admin-cn-test');

  // A DSH provider that points at the global host, whatever it is called.
  const byHost = await minimaxCollect(routes, { env: ioAdmin, matchCtx: { providerId: 'my-relay' }, baseURL: 'https://api.minimax.io/v1' });
  assert.equal(byHost.source.site, 'intl');
  assert.deepEqual(byHost.net.urls(), [MINIMAX_COSTS_IO, MINIMAX_BALANCE_IO]);

  // Any other host in the override is ignored: the admin key only ever goes to a fixed official origin.
  const bogus = await minimaxCollect(
    { [MINIMAX_COSTS_CN]: MINIMAX_WEEK, [MINIMAX_BALANCE_CN]: MINIMAX_FUNDED },
    { settings: { providerOverrides: { 'minimax-billing': { baseUrl: 'https://evil.example.com' } } } },
  );
  assert.equal(bogus.source.site, 'cn');
  assert.deepEqual(bogus.net.urls(), [MINIMAX_COSTS_CN, MINIMAX_BALANCE_CN]);
});

test('MiniMax billing prints only what the service reports', async () => {
  // Yesterday is not settled yet: its bucket is absent, so there is no line for it and the week sums six days.
  const truncated = await minimaxCollect({
    [MINIMAX_COSTS_CN]: cstCosts([14, '10'], [15], [16, '4.995', '0.005'], [17, '20.5'], [18, '1'], [19, '3.5']),
    [MINIMAX_BALANCE_CN]: MINIMAX_OVERDUE,
  });
  assert.deepEqual(truncated.facts, [
    { label: '近 7 天花费', labelEn: 'Last 7 days', value: '¥40.00', sub: '实付现金 · T+1 更新', subEn: 'cash paid · updated T+1' },
    { label: '现金余额', labelEn: 'Cash balance', value: '¥0.00' },
    { label: '代金券余额', labelEn: 'Voucher balance', value: '¥2.00' },
    { label: '授信透支额度', labelEn: 'Overdraft limit', value: '¥3.00' },
    { label: '欠费', labelEn: 'Arrears', value: '¥12.30', tone: 'high' },
  ]);

  // An empty bucket is either a day without spend or one not settled yet: it is never claimed as a zero day.
  const emptyYesterday = await minimaxCollect({ [MINIMAX_COSTS_CN]: cstCosts([19, '3'], [20]), [MINIMAX_BALANCE_CN]: MINIMAX_FUNDED });
  assert.deepEqual(emptyYesterday.facts.map((f) => f.label), ['近 7 天花费', '现金余额', '代金券余额', '授信透支额度']);
  assert.equal(emptyYesterday.facts[0].value, '¥3.00');

  // No bucket at all, a balance without voucher / overdraft / owed, and a currency other than the site default.
  const sparse = await minimaxCollect({ [MINIMAX_COSTS_CN]: { data: [], has_more: false, next_page: null }, [MINIMAX_BALANCE_CN]: { cash_balance: '5', currency: 'USD' } });
  assert.deepEqual(sparse.facts, [{ label: '现金余额', labelEn: 'Cash balance', value: '$5.00' }]);

  // Amounts below one unit keep up to four decimals so a fraction of a cent stays visible; unused ones are dropped.
  const tiny = await minimaxCollect({ [MINIMAX_COSTS_CN]: cstCosts([19, '0.0268'], [20, '0.0001', '0.002']), [MINIMAX_BALANCE_CN]: {} });
  assert.deepEqual(tiny.facts.map((f) => [f.label, f.value]), [['昨日花费', '¥0.0021'], ['近 7 天花费', '¥0.0289']]);
  const half = await minimaxCollect({ [MINIMAX_COSTS_CN]: cstCosts([20, '0.5']), [MINIMAX_BALANCE_CN]: {} });
  assert.deepEqual(half.facts.map((f) => f.value), ['¥0.50', '¥0.50']);
});

test('MiniMax billing keeps the wallet lines when the 5 RPM costs endpoint fails, and passes a refused key on', async () => {
  const walletOnly = ['现金余额', '代金券余额', '授信透支额度'];
  const failures = [
    ['429 with Retry-After', rateLimited],
    ['500', serverError],
    ['404', notFound],
    ['invalid JSON', { ok: true, status: 200, headers: new Headers(), text: async () => '<html>login</html>' }],
    ['a body without buckets', { base_resp: { status_code: 0 } }],
  ];
  for (const [name, route] of failures) {
    const { facts } = await minimaxCollect({ [MINIMAX_COSTS_CN]: route, [MINIMAX_BALANCE_CN]: MINIMAX_FUNDED });
    assert.deepEqual(facts.map((f) => f.label), walletOnly, name);
  }

  // Nothing answered at all: the failure is passed on for the registry to cache briefly, in the service's own words.
  const refused = unauthorized('invalid admin api key');
  await assert.rejects(
    minimaxCollect({ [MINIMAX_COSTS_CN]: refused, [MINIMAX_BALANCE_CN]: refused }),
    (err) => err.quotaCode === 'auth_failed' && err.httpStatus === 401 && err.message === 'HTTP 401 (invalid admin api key)',
  );
  const notAdmin = () => jsonRes({ error: { type: 'permission_error', code: 'token_type_mismatch', message: 'api key is not an admin key' } }, 403);
  await assert.rejects(
    minimaxCollect({ [MINIMAX_COSTS_CN]: notAdmin, [MINIMAX_BALANCE_CN]: notAdmin }),
    (err) => err.quotaCode === 'auth_failed' && err.message === 'HTTP 403 (api key is not an admin key)',
  );
  await assert.rejects(
    minimaxCollect({ [MINIMAX_COSTS_CN]: notFound, [MINIMAX_BALANCE_CN]: serverError }),
    (err) => err.quotaCode === 'network_error' && err.httpStatus === 404,
    'the first failed request is reported when nothing answered',
  );

  // A balance that answered but carries no figure, with no costs either, is an empty answer rather than an error.
  assert.deepEqual((await minimaxCollect({ [MINIMAX_COSTS_CN]: { data: [] }, [MINIMAX_BALANCE_CN]: { currency: 'CNY' } })).facts, []);
});

test('MiniMax billing on its own is a snapshot of lines only, or a stub that says why', async () => {
  const net = fakeFetch({ [MINIMAX_COSTS_CN]: MINIMAX_WEEK, [MINIMAX_BALANCE_CN]: MINIMAX_FUNDED });
  const runtime = runtimeOf(net.fetchImpl, CN_ADMIN);
  const snap = await minimax.fetch(runtime, await minimax.resolveSource(runtime, {}));
  assert.equal(snap.adapterId, 'minimax-billing');
  assert.equal(snap.status, 'ok');
  assert.equal(snap.kind, 'balance');
  assert.deepEqual([snap.windows, snap.balance, snap.plan], [[], null, null], 'nothing but the lines');
  assert.deepEqual(snap.facts.map((f) => f.label), ['昨日花费', '近 7 天花费', '现金余额', '代金券余额', '授信透支额度']);
  assert.equal(snap.fetchedAt, NOW);
  assert.ok(snap.coverage && snap.coverageEn && snap.note && snap.noteEn);

  const emptyRuntime = runtimeOf(fakeFetch({ [MINIMAX_COSTS_CN]: { data: [] }, [MINIMAX_BALANCE_CN]: {} }).fetchImpl, CN_ADMIN);
  const stub = await minimax.fetch(emptyRuntime, await minimax.resolveSource(emptyRuntime, {}));
  assert.equal(stub.status, 'stub');
  assert.deepEqual(stub.facts, []);
  assert.ok(stub.statusMessage && stub.statusMessageEn, 'the stub explains itself in both languages');

  await assert.rejects(minimax.fetch(runtime, null), (err) => err.quotaCode === 'unconfigured');
});

test('A cancelled MiniMax billing request stays cancelled instead of lending half of its lines', async () => {
  const net = fakeFetch({ [MINIMAX_COSTS_CN]: MINIMAX_WEEK, [MINIMAX_BALANCE_CN]: hangUntilAborted });
  const runtime = runtimeOf(net.fetchImpl, CN_ADMIN);
  const ac = new AbortController();
  const pending = minimax.fetchFacts(runtime, await minimax.resolveSource(runtime, {}), { signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(pending, (err) => err.quotaCode === 'caller_aborted');
});

/* ============================================================================
 * Moonshot / Kimi organization billing
 * ========================================================================== */
const KIMI_ACCOUNT_CN = 'https://api.moonshot.cn/v1/admin/organizations/account';
const KIMI_USAGE_CN = `https://api.moonshot.cn/v1/admin/organizations/usage/completions?start=${cstStart}&end=${cstToday}&granularity=1d&limit=1000`;
const KIMI_LIMITS_CN = 'https://api.moonshot.cn/v1/admin/organizations/rate_limits';
const KIMI_ACCOUNT_AI = 'https://api.moonshot.ai/v1/admin/organizations/account';
const KIMI_USAGE_AI = `https://api.moonshot.ai/v1/admin/organizations/usage/completions?start=${cstStart}&end=${cstToday}&granularity=1d&limit=1000`;
const KIMI_LIMITS_AI = 'https://api.moonshot.ai/v1/admin/organizations/rate_limits';

// Milli-cents, the unit every Moonshot figure comes in.
const KIMI_ACCOUNT = { available_balance: 81543210, total_consume: 23456789, total_recharge_amount: 100000000, total_voucher_amount: 5000000 };
const usageRow = (model, key, promptTokens, completionTokens, requestCount) => ({
  bucket_time: '2026-12-20T00:00:00+08:00', model_id: model, project_id: 'proj-secret-1', key,
  prompt_tokens: promptTokens, completion_tokens: completionTokens, cached_tokens: 400000, request_count: requestCount,
});
const KIMI_USAGE = {
  data: [
    usageRow('kimi-k2.5', 'key-secret-1', 500000, 100000, 800),
    usageRow('kimi-k2-thinking', 'key-secret-1', 100000, 34567, 434),
    usageRow('kimi-k2.5', 'key-secret-2', 200000, 0, 100),
  ],
  has_more: false,
  next: null,
};
const KIMI_LIMITS = { max_concurrency: 5, max_requests_per_minute: 60, max_token_per_minute: 1000000, max_token_per_day: 50000000 };
const INTL_ROUTES = {
  [KIMI_ACCOUNT_AI]: { available_balance: 12345678, total_consume: 7654321, total_recharge_amount: 20000000 },
  [KIMI_USAGE_AI]: { data: [usageRow('kimi-k2.5', 'key-secret-1', 1000, 500, 7)], has_more: false, next: null },
  [KIMI_LIMITS_AI]: { max_requests_per_minute: 3, max_token_per_minute: 32000, max_token_per_day: 1000000, max_concurrency: 2 },
};
const INTL_FACTS = [
  { label: '累计充值', labelEn: 'Total top-ups', value: '$200.00' },
  { label: '累计消费', labelEn: 'Total spent', value: '$76.54' },
  { label: '可用余额', labelEn: 'Available balance', value: '$123.46' },
  { label: '近 7 天用量', labelEn: 'Last 7 days', value: '1,500 tokens', sub: '7 次请求', subEn: '7 requests' },
  { label: '用量最高模型', labelEn: 'Top model', value: 'kimi-k2.5', sub: '1,500 tokens · 7 次请求', subEn: '1,500 tokens · 7 requests' },
  { label: '组织限速', labelEn: 'Org rate limits', value: 'RPM 3', sub: 'TPM 32,000' },
];

const kimiCollect = (routes, options = {}) => collect(kimi, routes, { env: KIMI_ADMIN, ...options });
const kimiSite = (env, options = {}) => kimi.resolveSource(runtimeOf(fakeFetch({}).fetchImpl, env, options.settings), { matchCtx: options.matchCtx });

test('Kimi billing has no source without an Admin Key; both env names and the DSH credential work', async () => {
  const net = fakeFetch({});
  const inference = { KIMI_CODING_API_KEY: 'sk-inference', MOONSHOT_API_KEY: 'sk-inference', KIMI_API_KEY: 'sk-inference' };
  assert.equal(await kimi.resolveSource(runtimeOf(net.fetchImpl, inference), {}), null, 'an inference key is never taken for an admin key');
  assert.equal(await kimi.detectSource(runtimeOf(net.fetchImpl, {})), null);
  assert.deepEqual(net.urls(), []);

  const alias = await kimi.resolveSource(runtimeOf(net.fetchImpl, { KIMI_ADMIN_KEY: 'sk-admin-alias' }), {});
  assert.equal(alias.source, 'env (KIMI_ADMIN_KEY)');
  assert.equal(alias.adminOrigin, 'https://api.moonshot.cn');

  const stored = await kimi.resolveSource(runtimeOf(net.fetchImpl, KIMI_ADMIN, {}, { QUOTA_KIMI_ADMIN_KEY: 'sk-admin-stored' }), {});
  assert.equal(stored.token, 'sk-admin-stored', 'the plugin credential comes before the environment');
  assert.equal(stored.source, 'dsh (QUOTA_KIMI_ADMIN_KEY)');
  assert.equal(stored.fingerprint, `kimi-billing:cn:cred:QUOTA_KIMI_ADMIN_KEY:${sha16('sk-admin-stored')}`);
});

test('Kimi billing reports the organization account in yuan, the seven-day usage and the rate limits', async () => {
  const { facts, net } = await kimiCollect({ [KIMI_ACCOUNT_CN]: KIMI_ACCOUNT, [KIMI_USAGE_CN]: KIMI_USAGE, [KIMI_LIMITS_CN]: KIMI_LIMITS });
  assert.deepEqual(facts, [
    { label: '累计充值', labelEn: 'Total top-ups', value: '¥1,000.00', sub: '代金券累计发放 ¥50.00', subEn: 'plus ¥50.00 vouchers' },
    { label: '累计消费', labelEn: 'Total spent', value: '¥234.57' },
    { label: '可用余额', labelEn: 'Available balance', value: '¥815.43' },
    { label: '近 7 天用量', labelEn: 'Last 7 days', value: '934,567 tokens', sub: '1,334 次请求', subEn: '1,334 requests' },
    { label: '用量最高模型', labelEn: 'Top model', value: 'kimi-k2.5', sub: '800,000 tokens · 900 次请求', subEn: '800,000 tokens · 900 requests' },
    { label: '组织限速', labelEn: 'Org rate limits', value: 'RPM 60', sub: 'TPM 1,000,000' },
  ]);
  // Account, usage, limits: each asked once, all with the Admin Key as a Bearer token.
  assert.deepEqual(net.urls(), [KIMI_ACCOUNT_CN, KIMI_USAGE_CN, KIMI_LIMITS_CN]);
  for (const call of net.calls) assert.equal(call.init.headers.authorization, 'Bearer sk-admin-test');
  // The window is in epoch milliseconds and covers the seven whole CST days before today; today is left out
  // because the service refuses a day it has not settled yet.
  const query = new URL(KIMI_USAGE_CN).searchParams;
  assert.equal(query.get('start'), String(cstStart));
  assert.equal(query.get('end'), String(cstToday));
  assert.equal(query.get('granularity'), '1d');
  // Project and key ids are identifiers and stay out of the lines.
  const text = JSON.stringify(facts);
  for (const secret of ['proj-secret-1', 'key-secret-1', 'key-secret-2']) assert.equal(text.includes(secret), false, secret);
});

test('Kimi billing picks the site from an explicit choice first, then the provider, and defaults to the mainland', async () => {
  // MOONSHOT_SITE beats what the provider would suggest; the boundaries stay CST on both sites and the wallet is in USD.
  const byEnv = await kimiCollect(INTL_ROUTES, { env: { ...KIMI_ADMIN, MOONSHOT_SITE: 'intl' }, matchCtx: { providerId: 'moonshotai-cn' } });
  assert.equal(byEnv.source.site, 'intl');
  assert.deepEqual(byEnv.facts, INTL_FACTS);
  assert.deepEqual(byEnv.net.urls(), [KIMI_ACCOUNT_AI, KIMI_USAGE_AI, KIMI_LIMITS_AI]);

  // Without an explicit choice, the same provider rule as kimiAdapter applies.
  assert.equal((await kimiSite(KIMI_ADMIN, { matchCtx: { providerId: 'moonshotai' } })).site, 'intl');
  assert.equal((await kimiSite(KIMI_ADMIN, { matchCtx: { providerId: 'kimi-intl' } })).site, 'intl');
  assert.equal((await kimiSite(KIMI_ADMIN, { matchCtx: { providerId: 'moonshotai-cn' } })).site, 'cn');
  assert.equal((await kimiSite(KIMI_ADMIN, { matchCtx: { providerId: 'kimi-coding' } })).site, 'cn');
  assert.equal((await kimiSite(KIMI_ADMIN)).site, 'cn', 'the mainland site is the default');
  assert.equal((await kimiSite({ ...KIMI_ADMIN, MOONSHOT_SITE: 'china' }, { matchCtx: { providerId: 'moonshotai' } })).site, 'cn');

  // A DSH provider that points at the international host.
  const viaHost = await kimiCollect(INTL_ROUTES, { matchCtx: { providerId: 'my-kimi' }, baseURL: 'https://api.moonshot.ai/v1' });
  assert.equal(viaHost.source.site, 'intl');

  // The Base URL override picks the site on an official host only, ahead of everything else.
  const viaOverride = await kimiCollect(INTL_ROUTES, { settings: { providerOverrides: { 'kimi-billing': { baseUrl: 'https://api.moonshot.ai' } } }, matchCtx: { providerId: 'moonshotai-cn' } });
  assert.equal(viaOverride.source.site, 'intl');
  assert.equal(viaOverride.source.fingerprint.startsWith('kimi-billing:intl:'), true);
  const overrideCn = { providerOverrides: { 'kimi-billing': { baseUrl: 'https://api.moonshot.cn/v1/admin' } } };
  assert.equal((await kimiSite({ ...KIMI_ADMIN, MOONSHOT_SITE: 'intl' }, { settings: overrideCn, matchCtx: { providerId: 'moonshotai' } })).site, 'cn');
  const bogus = await kimiSite(KIMI_ADMIN, { settings: { providerOverrides: { 'kimi-billing': { baseUrl: 'https://evil.example.com' } } }, matchCtx: { providerId: 'moonshotai-cn' } });
  assert.equal(bogus.site, 'cn');
  assert.equal(bogus.adminOrigin, 'https://api.moonshot.cn');
});

test('Kimi billing follows the usage pages and drops the usage rather than report a partial total', async () => {
  const first = { data: [usageRow('kimi-k2.5', 'key-secret-1', 1000, 250, 10)], has_more: true, next: 'cur+1=' };
  const second = { data: [usageRow('kimi-k2-thinking', 'key-secret-1', 3000, 750, 5)], has_more: true, next: 'cur/2' };
  const third = { data: [usageRow('kimi-k2.5', 'key-secret-2', 0, 4000, 2)], has_more: false, next: null };
  const { facts, net } = await kimiCollect({
    [KIMI_ACCOUNT_CN]: KIMI_ACCOUNT,
    [KIMI_USAGE_CN]: first,
    [`${KIMI_USAGE_CN}&cursor=${encodeURIComponent('cur+1=')}`]: second,
    [`${KIMI_USAGE_CN}&cursor=${encodeURIComponent('cur/2')}`]: third,
    [KIMI_LIMITS_CN]: KIMI_LIMITS,
  });
  assert.deepEqual(net.urls().filter((u) => u.includes('/usage/')), [
    KIMI_USAGE_CN,
    `${KIMI_USAGE_CN}&cursor=cur%2B1%3D`,
    `${KIMI_USAGE_CN}&cursor=cur%2F2`,
  ], 'the cursor goes back as it came, with every other parameter repeated');
  // 1,250 + 3,750 + 4,000 = 9,000 tokens over 17 requests; the top model is k2.5 with 5,250.
  assert.deepEqual(facts.slice(3, 5), [
    { label: '近 7 天用量', labelEn: 'Last 7 days', value: '9,000 tokens', sub: '17 次请求', subEn: '17 requests' },
    { label: '用量最高模型', labelEn: 'Top model', value: 'kimi-k2.5', sub: '5,250 tokens · 12 次请求', subEn: '5,250 tokens · 12 requests' },
  ]);

  // A window that still has more pages after the cap yields no usage lines at all, while the other endpoints stand.
  const more = (next) => ({ data: [usageRow('kimi-k2.5', 'key-secret-1', 1, 1, 1)], has_more: true, next });
  const chain = ['next', 'next2', 'next3', 'next4', 'next5'];
  const endless = { [KIMI_ACCOUNT_CN]: KIMI_ACCOUNT, [KIMI_USAGE_CN]: more(chain[0]), [KIMI_LIMITS_CN]: KIMI_LIMITS };
  chain.slice(0, -1).forEach((cursor, i) => { endless[`${KIMI_USAGE_CN}&cursor=${cursor}`] = more(chain[i + 1]); });
  const capped = await kimiCollect(endless);
  assert.equal(capped.net.urls().filter((u) => u.includes('/usage/')).length, 5, 'the cap is five pages');
  assert.deepEqual(capped.facts.map((f) => f.label), ['累计充值', '累计消费', '可用余额', '组织限速']);

  // No rows is a quiet week, not an error: no usage lines, and nothing invented.
  const quiet = await kimiCollect({ [KIMI_ACCOUNT_CN]: KIMI_ACCOUNT, [KIMI_USAGE_CN]: { data: [], has_more: false, next: null }, [KIMI_LIMITS_CN]: KIMI_LIMITS });
  assert.deepEqual(quiet.facts.map((f) => f.label), ['累计充值', '累计消费', '可用余额', '组织限速']);
});

test('Kimi billing leaves out what a key is not allowed to read or the service leaves blank', async () => {
  // Rate limits need org:read while the account and usage need billing:read: a key with one scope only loses that line.
  const noOrgScope = () => jsonRes({ error: { type: 'permission_error', code: 'insufficient_scope', message: 'Admin Key lacks org:read' } }, 403);
  const scoped = await kimiCollect({ [KIMI_ACCOUNT_CN]: KIMI_ACCOUNT, [KIMI_USAGE_CN]: KIMI_USAGE, [KIMI_LIMITS_CN]: noOrgScope });
  assert.deepEqual(scoped.facts.map((f) => f.label), ['累计充值', '累计消费', '可用余额', '近 7 天用量', '用量最高模型']);

  const notReady = () => jsonRes({ error: { type: 'invalid_request_error', code: 'data_not_ready', message: 'data for the day is not ready' } }, 400);
  const unsettled = await kimiCollect({ [KIMI_ACCOUNT_CN]: KIMI_ACCOUNT, [KIMI_USAGE_CN]: notReady, [KIMI_LIMITS_CN]: rateLimited });
  assert.deepEqual(unsettled.facts.map((f) => f.label), ['累计充值', '累计消费', '可用余额']);

  // When every endpoint fails the failure is passed on; an invalid key in the service's own words.
  for (const route of [notFound, serverError]) {
    await assert.rejects(kimiCollect({ [KIMI_ACCOUNT_CN]: route, [KIMI_USAGE_CN]: route, [KIMI_LIMITS_CN]: route }), (err) => err.quotaCode === 'network_error');
  }
  const refused = unauthorized('invalid admin api key');
  await assert.rejects(
    kimiCollect({ [KIMI_ACCOUNT_CN]: refused, [KIMI_USAGE_CN]: refused, [KIMI_LIMITS_CN]: rateLimited }),
    (err) => err.quotaCode === 'auth_failed' && err.message === 'HTTP 401 (invalid admin api key)',
    'a refused key outranks a busy endpoint',
  );

  // Optional figures: no vouchers, a negative balance, a limit object with TPM only.
  const sparse = await kimiCollect({
    [KIMI_ACCOUNT_CN]: { available_balance: -50000, total_consume: 2500000, total_recharge_amount: 2000000, total_voucher_amount: 0 },
    [KIMI_LIMITS_CN]: { max_token_per_minute: 128000, max_concurrency: 0 },
  });
  assert.deepEqual(sparse.facts, [
    { label: '累计充值', labelEn: 'Total top-ups', value: '¥20.00' },
    { label: '累计消费', labelEn: 'Total spent', value: '¥25.00' },
    { label: '可用余额', labelEn: 'Available balance', value: '-¥0.50', tone: 'high' },
    { label: '组织限速', labelEn: 'Org rate limits', value: 'TPM 128,000' },
  ]);
  // A small balance keeps four decimals instead of rounding to zero; a limit without RPM or TPM prints nothing.
  const tiny = await kimiCollect({ [KIMI_ACCOUNT_CN]: { available_balance: 1234 }, [KIMI_LIMITS_CN]: { max_concurrency: 3 } });
  assert.deepEqual(tiny.facts, [{ label: '可用余额', labelEn: 'Available balance', value: '¥0.0123' }]);
});

test('Kimi billing on its own is a snapshot of lines only, and a cancelled request stays cancelled', async () => {
  const net = fakeFetch({ [KIMI_ACCOUNT_CN]: KIMI_ACCOUNT, [KIMI_USAGE_CN]: KIMI_USAGE, [KIMI_LIMITS_CN]: KIMI_LIMITS });
  const runtime = runtimeOf(net.fetchImpl, KIMI_ADMIN);
  const snap = await kimi.fetch(runtime, await kimi.resolveSource(runtime, {}));
  assert.equal(snap.adapterId, 'kimi-billing');
  assert.equal(snap.status, 'ok');
  assert.equal(snap.kind, 'balance');
  assert.deepEqual([snap.windows, snap.balance, snap.plan], [[], null, null]);
  assert.deepEqual(snap.facts.map((f) => f.label), ['累计充值', '累计消费', '可用余额', '近 7 天用量', '用量最高模型', '组织限速']);
  assert.equal(snap.fetchedAt, NOW);

  // Everything answers but carries no figure: a stub that says so, not a failure.
  const emptyRuntime = runtimeOf(fakeFetch({ [KIMI_ACCOUNT_CN]: {}, [KIMI_USAGE_CN]: { data: [] }, [KIMI_LIMITS_CN]: {} }).fetchImpl, KIMI_ADMIN);
  const stub = await kimi.fetch(emptyRuntime, await kimi.resolveSource(emptyRuntime, {}));
  assert.equal(stub.status, 'stub');
  assert.deepEqual(stub.facts, []);
  assert.ok(stub.statusMessage && stub.statusMessageEn);

  const hanging = fakeFetch({ [KIMI_ACCOUNT_CN]: KIMI_ACCOUNT, [KIMI_USAGE_CN]: hangUntilAborted, [KIMI_LIMITS_CN]: KIMI_LIMITS });
  const hangingRuntime = runtimeOf(hanging.fetchImpl, KIMI_ADMIN);
  const ac = new AbortController();
  const pending = kimi.fetchFacts(hangingRuntime, await kimi.resolveSource(hangingRuntime, {}), { signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(pending, (err) => err.quotaCode === 'caller_aborted');
});

/* ============================================================================
 * xAI team billing
 * ========================================================================== */
const XAI_VALIDATION_URL = 'https://management-api.x.ai/auth/management-keys/validation';
const xaiInvoiceUrl = (teamId) => `https://management-api.x.ai/v1/billing/teams/${encodeURIComponent(teamId)}/postpaid/invoice/preview`;
const XAI_TEAM = '65c1e471-205f-4566-9c5a-07198bcdf4ce';
const XAI_OTHER_TEAM = '09a1b2c3-1111-2222-3333-444455556666';
// The documented response of the validation endpoint.
const XAI_VALIDATION = {
  apiKeyId: 'b86ba29d-9f47-4b3a-a6ae-e69432d5f0dc',
  teamId: XAI_TEAM,
  scope: 'SCOPE_TEAM',
  scopeId: XAI_TEAM,
  ownerUserId: '4d52c406-6ec6-4361-9b7c-40dc7e8ff284',
  createTime: '2025-12-10T23:17:49.460374Z',
  name: 'test key',
  acls: ['team-token:endpoint:ListApiKeys'],
};
// The documented invoice preview: strings in cents for most amounts, `{ val }` for the prepaid ones.
const XAI_INVOICE = {
  coreInvoice: {
    lines: [],
    amountBeforeVat: '1234',
    vatCost: '116',
    amountAfterVat: '1350',
    autoCreditsIssued: '1500',
    defaultCreditsIssued: '1000',
    totalWithCorr: { val: '0' },
    prepaidCredits: { val: '-4500' },
    prepaidCreditsUsed: { val: '500' },
  },
  effectiveSpendingLimit: '20000',
  defaultCredits: '2500',
  billingCycle: { year: 2026, month: 12 },
};
const INVOICE_FACTS = [
  { label: '本期账单', labelEn: 'This period', value: '$12.34', sub: '2026-12 账期 · 税后 $13.50', subEn: '2026-12 cycle · $13.50 after VAT' },
  { label: '已发放额度', labelEn: 'Credits issued', value: '$25.00', sub: '自动 $15.00 · 默认 $10.00', subEn: 'auto $15.00 · default $10.00' },
];
const OWN_TEAM = { providerOverrides: { 'xai-billing': { extra: { teamId: XAI_TEAM } } } };
const GROK_TEAM = { providerOverrides: { grok: { extra: { teamId: XAI_TEAM } } } };

const xaiCollect = (routes, options = {}) => collect(xai, routes, { env: XAI_KEY, ...options });

test('xAI billing has no source without a management key and never takes an inference key for one', async () => {
  const net = fakeFetch({});
  assert.equal(await xai.resolveSource(runtimeOf(net.fetchImpl, { XAI_API_KEY: 'xai-inference', GROK_API_KEY: 'xai-inference' })), null);
  assert.equal(await xai.detectSource(runtimeOf(net.fetchImpl, {})), null);
  assert.deepEqual(net.urls(), []);

  // The credential grokAdapter reads is read here too, before the environment.
  const stored = runtimeOf(net.fetchImpl, XAI_KEY, {}, { QUOTA_GROK_MANAGEMENT_KEY: 'stored-mgmt' });
  const source = await xai.resolveSource(stored);
  assert.equal(source.token, 'stored-mgmt');
  assert.equal(source.source, 'dsh (QUOTA_GROK_MANAGEMENT_KEY)');
  assert.equal(source.teamId, '');
  assert.equal(source.fingerprint, `xai-billing:cred:QUOTA_GROK_MANAGEMENT_KEY:${sha16('stored-mgmt')}`, 'no team id, no team suffix');
  assert.deepEqual(await xai.detectSource(stored), { source: 'dsh (QUOTA_GROK_MANAGEMENT_KEY)', fingerprint: source.fingerprint });
  // The name the official examples use is accepted as an alias.
  assert.equal((await xai.resolveSource(runtimeOf(net.fetchImpl, { XAI_MANAGEMENT_KEY: 'doc-name' }))).source, 'env (XAI_MANAGEMENT_KEY)');
});

test('xAI billing takes the team id from its own override, then grok\'s, then the environment, and only then asks the key', async () => {
  const routes = {
    [xaiInvoiceUrl(XAI_TEAM)]: XAI_INVOICE,
    [xaiInvoiceUrl(XAI_OTHER_TEAM)]: XAI_INVOICE,
    [XAI_VALIDATION_URL]: XAI_VALIDATION,
  };
  // Each configured source works on its own, and none of them needs the validation call.
  const configured = [
    ['own override', { settings: OWN_TEAM }],
    ['grok override', { settings: GROK_TEAM }],
    ['environment', { env: { ...XAI_KEY, XAI_TEAM_ID: XAI_TEAM } }],
  ];
  for (const [name, options] of configured) {
    const { source, net } = await xaiCollect(routes, options);
    assert.equal(source.teamId, XAI_TEAM, name);
    assert.deepEqual(net.urls(), [xaiInvoiceUrl(XAI_TEAM)], `${name}: no discovery call`);
    assert.equal(net.calls[0].init.headers.authorization, 'Bearer xai-mgmt-test');
  }

  // The most specific one wins when several are set.
  const both = await xaiCollect(routes, {
    env: { ...XAI_KEY, XAI_TEAM_ID: XAI_OTHER_TEAM },
    settings: { providerOverrides: { 'xai-billing': { extra: { teamId: XAI_TEAM } }, grok: { extra: { teamId: XAI_OTHER_TEAM } } } },
  });
  assert.deepEqual(both.net.urls(), [xaiInvoiceUrl(XAI_TEAM)]);
  const grokFirst = await xaiCollect(routes, { env: { ...XAI_KEY, XAI_TEAM_ID: XAI_OTHER_TEAM }, settings: GROK_TEAM });
  assert.deepEqual(grokFirst.net.urls(), [xaiInvoiceUrl(XAI_TEAM)]);

  // The fingerprint tells two teams of the same key apart without carrying the id in clear.
  const own = await xaiCollect(routes, { settings: OWN_TEAM });
  assert.equal(own.source.fingerprint, `xai-billing:env:XAI_MANAGEMENT_API_KEY:${sha16('xai-mgmt-test')}:${sha16(XAI_TEAM)}`);
  assert.equal(own.source.fingerprint.includes(XAI_TEAM), false);

  // Nothing configured: the key is asked which team it acts for, and a team-scoped key answers.
  const discovered = await xaiCollect(routes);
  assert.deepEqual(discovered.net.urls(), [XAI_VALIDATION_URL, xaiInvoiceUrl(XAI_TEAM)]);
  assert.equal(discovered.net.calls[0].init.headers.authorization, 'Bearer xai-mgmt-test');
  assert.equal(discovered.source.fingerprint, `xai-billing:env:XAI_MANAGEMENT_API_KEY:${sha16('xai-mgmt-test')}`);
  assert.deepEqual(discovered.facts, own.facts, 'a discovered team reads exactly like a configured one');

  // The id goes into the path encoded, whatever it looks like.
  const odd = await xaiCollect({ [XAI_VALIDATION_URL]: { ...XAI_VALIDATION, scopeId: 'team/1?x=2' }, [xaiInvoiceUrl('team/1?x=2')]: XAI_INVOICE });
  assert.equal(odd.net.urls()[1].includes('/teams/team%2F1%3Fx%3D2/'), true);
});

test('xAI billing says plainly when no team id can be had, and never guesses a team for a key that is not team-scoped', async () => {
  // An organization-wide key names an organization, and the billing endpoints are per team.
  const orgKey = { ...XAI_VALIDATION, scope: 'SCOPE_ORGANIZATION', scopeId: 'org-123' };
  const net = fakeFetch({ [XAI_VALIDATION_URL]: orgKey });
  const runtime = runtimeOf(net.fetchImpl, XAI_KEY);
  const source = await xai.resolveSource(runtime);
  assert.ok(source, 'a management key alone is a source: the registry caches the explanation instead of re-resolving');
  await assert.rejects(xai.fetchFacts(runtime, source), (err) => err.quotaCode === 'unconfigured' && /team id/.test(err.message) && /team id/.test(err.statusMessageEn));
  assert.deepEqual(net.urls(), [XAI_VALIDATION_URL], 'no billing endpoint is called with a team that is not known');
  for (const scope of ['SCOPE_UNSPECIFIED', '']) {
    const keyless = runtimeOf(fakeFetch({ [XAI_VALIDATION_URL]: { ...XAI_VALIDATION, scope } }).fetchImpl, XAI_KEY);
    await assert.rejects(xai.fetchFacts(keyless, await xai.resolveSource(keyless)), (err) => err.quotaCode === 'unconfigured', `scope ${scope || 'missing'} names no team`);
  }

  // The card shows the explanation as a stub rather than as a failed request.
  const stub = await xai.fetch(runtime, source);
  assert.equal(stub.status, 'stub');
  assert.deepEqual(stub.facts, []);
  assert.match(stub.statusMessage, /team id/);
  assert.match(stub.statusMessageEn, /team id/);

  // A key the service refuses is an authentication failure, not a configuration gap.
  const refusedRuntime = runtimeOf(fakeFetch({ [XAI_VALIDATION_URL]: unauthorized('invalid management key') }).fetchImpl, XAI_KEY);
  await assert.rejects(
    xai.fetchFacts(refusedRuntime, await xai.resolveSource(refusedRuntime)),
    (err) => err.quotaCode === 'auth_failed' && err.message === 'HTTP 401 (invalid management key)',
  );
});

test('xAI billing adds the billing cycle and the issued credits, and leaves to grok what grok draws itself', async () => {
  // grok has a team id of its own (the environment here), so it draws the spending limit and the prepaid balance.
  const grokKnows = await xaiCollect({ [xaiInvoiceUrl(XAI_TEAM)]: XAI_INVOICE }, { env: { ...XAI_KEY, XAI_TEAM_ID: XAI_TEAM }, settings: OWN_TEAM });
  assert.deepEqual(grokKnows.facts, INVOICE_FACTS);
  // Key, team and owner ids are identifiers and stay out of the lines.
  const text = JSON.stringify(grokKnows.facts);
  for (const secret of [XAI_TEAM, 'b86ba29d', '4d52c406']) assert.equal(text.includes(secret), false, secret);
});

test('xAI billing fills in the spending limit and the prepaid credit exactly when grok cannot draw them', async () => {
  // The team id is known only to the add-on: grok would show its "no team id" telemetry, so the lines are its own.
  const full = await xaiCollect({ [xaiInvoiceUrl(XAI_TEAM)]: XAI_INVOICE }, { settings: OWN_TEAM });
  assert.deepEqual(full.facts, [
    ...INVOICE_FACTS,
    { label: '消费限额', labelEn: 'Spending limit', value: '$200.00' },
    { label: '预付余额', labelEn: 'Prepaid balance', value: '$45.00', sub: '已用 $5.00', subEn: '$5.00 used' },
  ]);

  // A limit of 0 is the documented prepaid-only mode, which grok draws no window for; with no credit left, the
  // spend is what remains to show.
  const prepaidOnly = { ...XAI_INVOICE, effectiveSpendingLimit: '0', coreInvoice: { ...XAI_INVOICE.coreInvoice, prepaidCredits: { val: '0' }, prepaidCreditsUsed: '700' } };
  const own = await xaiCollect({ [xaiInvoiceUrl(XAI_TEAM)]: prepaidOnly }, { settings: OWN_TEAM });
  assert.deepEqual(own.facts.slice(2), [
    { label: '消费限额', labelEn: 'Spending limit', value: '$0.00', sub: '仅使用预付额度', subEn: 'Prepaid credits only' },
    { label: '已用预付额度', labelEn: 'Prepaid used', value: '$7.00', sub: '预付额度已用完', subEn: 'Prepaid credit exhausted' },
  ]);
  // grok knowing the team changes nothing here: it cannot draw either line from this invoice.
  const grokKnows = await xaiCollect({ [xaiInvoiceUrl(XAI_TEAM)]: prepaidOnly }, { env: { ...XAI_KEY, XAI_TEAM_ID: XAI_TEAM } });
  assert.deepEqual(grokKnows.facts, own.facts);

  // A positive limit next to an unknown amount leaves grok without a window, so the limit is spelled out; the
  // remaining prepaid credit is still grok's own balance, since grok knows the team here.
  const noAmount = { ...XAI_INVOICE, coreInvoice: { ...XAI_INVOICE.coreInvoice, amountBeforeVat: null, prepaidCredits: '-3000', prepaidCreditsUsed: '0' } };
  const spelled = await xaiCollect({ [xaiInvoiceUrl(XAI_TEAM)]: noAmount }, { settings: GROK_TEAM });
  assert.deepEqual(spelled.facts, [
    { label: '已发放额度', labelEn: 'Credits issued', value: '$25.00', sub: '自动 $15.00 · 默认 $10.00', subEn: 'auto $15.00 · default $10.00' },
    { label: '消费限额', labelEn: 'Spending limit', value: '$200.00' },
  ]);
  // String and `{ val }` shapes of the prepaid amounts read the same when the line is the add-on's own.
  const strings = await xaiCollect({
    [xaiInvoiceUrl(XAI_TEAM)]: { ...XAI_INVOICE, coreInvoice: { ...XAI_INVOICE.coreInvoice, prepaidCredits: '-3000', prepaidCreditsUsed: '900' } },
  }, { settings: OWN_TEAM });
  assert.deepEqual(strings.facts.slice(-1), [{ label: '预付余额', labelEn: 'Prepaid balance', value: '$30.00', sub: '已用 $9.00', subEn: '$9.00 used' }]);
  // A negative limit has no documented meaning and is not printed.
  const negative = await xaiCollect({ [xaiInvoiceUrl(XAI_TEAM)]: { ...XAI_INVOICE, effectiveSpendingLimit: '-1' } }, { settings: OWN_TEAM });
  assert.deepEqual(negative.facts.map((f) => f.label), ['本期账单', '已发放额度', '预付余额']);
});

test('xAI billing prints only the figures the preview carries', async () => {
  const grokEnv = { ...XAI_KEY, XAI_TEAM_ID: XAI_TEAM };
  // No cycle and no after-VAT amount; credits of both kinds zero: a zero is a figure and is shown as such.
  const bare = await xaiCollect({ [xaiInvoiceUrl(XAI_TEAM)]: { coreInvoice: { amountBeforeVat: 250, amountAfterVat: null, autoCreditsIssued: '0', defaultCreditsIssued: '0' }, effectiveSpendingLimit: '0' } }, { env: grokEnv });
  assert.deepEqual(bare.facts, [
    { label: '本期账单', labelEn: 'This period', value: '$2.50' },
    { label: '已发放额度', labelEn: 'Credits issued', value: '$0.00' },
    { label: '消费限额', labelEn: 'Spending limit', value: '$0.00', sub: '仅使用预付额度', subEn: 'Prepaid credits only' },
  ]);
  // Only the default credits are issued: the line says so and names nothing else.
  const cycleOnly = await xaiCollect({
    [xaiInvoiceUrl(XAI_TEAM)]: { coreInvoice: { amountBeforeVat: '1234', amountAfterVat: 999999, defaultCreditsIssued: '500' }, billingCycle: { year: 2027, month: 1 } },
  }, { env: grokEnv });
  assert.deepEqual(cycleOnly.facts, [
    { label: '本期账单', labelEn: 'This period', value: '$12.34', sub: '2027-01 账期 · 税后 $9,999.99', subEn: '2027-01 cycle · $9,999.99 after VAT' },
    { label: '已发放额度', labelEn: 'Credits issued', value: '$5.00', sub: '默认 $5.00', subEn: 'default $5.00' },
  ]);
  // A month out of calendar range is no cycle; a bare number is read like a string.
  const oddCycle = await xaiCollect({
    [xaiInvoiceUrl(XAI_TEAM)]: { coreInvoice: { amountBeforeVat: '100', autoCreditsIssued: 300 }, billingCycle: { year: 2026, month: 13 } },
  }, { env: grokEnv });
  assert.deepEqual(oddCycle.facts, [
    { label: '本期账单', labelEn: 'This period', value: '$1.00' },
    { label: '已发放额度', labelEn: 'Credits issued', value: '$3.00', sub: '自动 $3.00', subEn: 'auto $3.00' },
  ]);
  // A preview with nothing usable is an empty answer, not an error.
  assert.deepEqual((await xaiCollect({ [xaiInvoiceUrl(XAI_TEAM)]: { coreInvoice: { lines: [] }, billingCycle: { year: 2026, month: 12 } } }, { env: grokEnv })).facts, []);
});

test('xAI billing on its own is a snapshot of lines only; a failed or cancelled preview is passed on', async () => {
  const grokEnv = { ...XAI_KEY, XAI_TEAM_ID: XAI_TEAM };
  const net = fakeFetch({ [xaiInvoiceUrl(XAI_TEAM)]: XAI_INVOICE });
  const runtime = runtimeOf(net.fetchImpl, grokEnv);
  const snap = await xai.fetch(runtime, await xai.resolveSource(runtime));
  assert.equal(snap.adapterId, 'xai-billing');
  assert.equal(snap.status, 'ok');
  assert.equal(snap.kind, 'balance');
  assert.deepEqual([snap.windows, snap.balance, snap.plan], [[], null, null]);
  assert.deepEqual(snap.facts, INVOICE_FACTS);
  assert.equal(snap.fetchedAt, NOW);
  assert.deepEqual(net.urls(), [xaiInvoiceUrl(XAI_TEAM)], 'only the preview is read: the prepaid balance is grokAdapter\'s line');

  const emptyRuntime = runtimeOf(fakeFetch({ [xaiInvoiceUrl(XAI_TEAM)]: {} }).fetchImpl, grokEnv);
  const stub = await xai.fetch(emptyRuntime, await xai.resolveSource(emptyRuntime));
  assert.equal(stub.status, 'stub');
  assert.deepEqual(stub.facts, []);
  assert.ok(stub.statusMessage && stub.statusMessageEn);

  const refusedRuntime = runtimeOf(fakeFetch({ [xaiInvoiceUrl(XAI_TEAM)]: unauthorized('invalid management key') }).fetchImpl, grokEnv);
  await assert.rejects(xai.fetch(refusedRuntime, await xai.resolveSource(refusedRuntime)), (err) => err.quotaCode === 'auth_failed');
  await assert.rejects(xai.fetch(runtime, null), (err) => err.quotaCode === 'unconfigured');

  const hanging = fakeFetch({ [XAI_VALIDATION_URL]: hangUntilAborted });
  const hangingRuntime = runtimeOf(hanging.fetchImpl, XAI_KEY);
  const ac = new AbortController();
  const pending = xai.fetchFacts(hangingRuntime, await xai.resolveSource(hangingRuntime), { signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(pending, (err) => err.quotaCode === 'caller_aborted');
});
