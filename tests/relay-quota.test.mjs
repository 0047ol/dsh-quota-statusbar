import test from 'node:test';
import assert from 'node:assert/strict';
import { compileCustomHttpAdapter } from '../src/host/adapters/custom-http.js';

// Quota of relay gateways whose API moved on: the official CLIProxyAPI plugin
// routes (`/v0/management/quota/*`) and the full Sub2API `/v1/usage` payload.
// Every request goes to a fake `fetchImpl`; nothing touches the network.

const BASE = 'http://127.0.0.1:8317';
const NOW = Date.parse('2026-12-21T12:00:00Z');
const WRITE_ROUTES = /\/quota\/reset|\/usage-queue|\/reset-quota|\/api-call/;

function jsonRes(obj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(),
    text: async () => JSON.stringify(obj),
  };
}

/**
 * A fake `fetchImpl` that answers by `path` (200) or by `METHOD path` (a
 * function returning any status), records every call and returns 404 for
 * everything else, like a relay without that route.
 */
function fakeRelay(routes = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const method = String(init.method || 'GET').toUpperCase();
    calls.push({
      method,
      path: pathname,
      headers: { ...(init.headers || {}) },
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
    });
    const route = routes[`${method} ${pathname}`] ?? routes[pathname];
    if (typeof route === 'function') return route(calls.at(-1).body);
    return route === undefined ? jsonRes({ error: 'not found' }, 404) : jsonRes(route);
  };
  return { fetchImpl, calls };
}

function compileAdapter(protocol) {
  return compileCustomHttpAdapter({ id: 'relay', name: 'Relay', protocol, matchPattern: 'relay', url: BASE, credentialRef: 'QUOTA_RELAY_KEY' });
}

function runAdapter(adapter, fetchImpl, { token = 'mgmt-key', model = '', source = 'env (QUOTA_RELAY_KEY)' } = {}) {
  return adapter.fetch(
    { fetchImpl, now: () => NOW },
    { token, source, fingerprint: 'fp' },
    { matchCtx: { providerId: 'relay', rawProviderId: 'relay', modelId: model } },
  );
}

const pathsOf = (calls) => calls.map((c) => `${c.method} ${c.path}`);

/** The quota paths only ever read: the single non-GET request is `quota/fetch`. */
function assertReadOnly(calls) {
  assert.deepEqual(calls.filter((c) => WRITE_ROUTES.test(c.path)), []);
  assert.deepEqual(calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`)
    .filter((p) => p !== 'POST /v0/management/quota/fetch'), []);
}

/** What upstream answers today, in the shape of `buildAuthFileEntryLocked` and `QuotaFetchResponse`. */
const OFFICIAL_ROUTES = {
  'GET /v0/management/quota/providers': {
    providers: [
      { plugin_id: 'quota-claude', provider: 'claude', display_name: 'Claude Quota', supports_reset: true },
      { plugin_id: 'quota-codex', provider: 'codex', display_name: 'Codex Quota', supported_providers: ['codex', 'openai'], supports_reset: false },
    ],
  },
  'GET /v0/management/auth-files': {
    observed_at: '2026-12-21T12:00:00Z',
    files: [
      { id: 'c1', auth_index: 'codex:1', name: 'codex-a.json', type: 'codex', provider: 'codex', label: '', status: 'active', status_message: '', disabled: false, unavailable: false, quota: { signals: {} }, supports_quota: true, quota_provider: 'codex' },
      { id: 'c2', auth_index: 'claude:1', name: 'claude-b.json', type: 'claude', provider: 'claude', label: 'Work Claude', status: 'active', status_message: '', disabled: false, unavailable: false, quota: { signals: {} }, supports_quota: true, quota_provider: 'claude' },
      // `quota` is present on every entry; without `supports_quota` no plugin can report for it.
      { id: 'c3', auth_index: 'gemini:1', name: 'gemini-c.json', type: 'gemini', provider: 'gemini', status: 'active', status_message: '', disabled: false, unavailable: false, quota: { signals: {} } },
      // Disabled credentials are skipped although they support quota.
      { id: 'c4', auth_index: 'claude:2', name: 'claude-off.json', type: 'claude', provider: 'claude', status: 'disabled', status_message: '', disabled: true, unavailable: false, quota: { signals: {} }, supports_quota: true, quota_provider: 'claude' },
    ],
  },
  'POST /v0/management/quota/fetch': (body) => {
    if (body.auth_index === 'claude:1') {
      return jsonRes({
        subscription: { plan: 'Pro', tierName: 'Claude Pro', tierId: 'pro' },
        summary: [
          { key: 'balance', label: 'Balance', value: 12.5, format: 'currency', currency: 'USD' },
          { key: 'requests', label: 'Requests', value: 42, unit: 'reqs' },
        ],
        serverTimeOffsetMs: 120,
        groups: [{
          displayName: 'Claude',
          buckets: [
            { window: '5h', remainingFraction: 0.25, resetTime: '2026-12-21T15:00:00.123456789Z', description: '5-hour limit' },
            { window: 'weekly', remainingFraction: 0.8, resetTime: '2026-12-28T03:00:00Z' },
            // A fraction outside 0–1 is dropped rather than clamped, as the Antigravity adapter does.
            { window: 'monthly', remainingFraction: 1.5 },
          ],
        }],
      });
    }
    if (body.auth_index === 'codex:1') {
      return jsonRes({
        subscription: { plan: 'Plus' },
        groups: [{
          displayName: 'Codex',
          buckets: [
            { window: '5h', remainingFraction: 0.6, resetTime: '2026-12-21T16:00:00Z' },
            { window: '7d', remainingFraction: 0.3, resetTime: '2026-12-28T03:00:00Z' },
          ],
        }],
      });
    }
    return jsonRes({ error: 'auth not found' }, 404);
  },
};

const PANEL_ROUTE = { items: [{ provider: 'claude', quota_status: 'ok', windows: [{ window: '5h', used_percent: 32 }, { window: '7d', used_percent: 61 }] }] };

/* ============================================================================
 * CPA / CLIProxyAPI
 * ========================================================================== */

test('CPA: the official quota routes assemble per-credential windows, plan and facts', async () => {
  const relay = fakeRelay(OFFICIAL_ROUTES);
  const snap = await runAdapter(compileAdapter('cpa'), relay.fetchImpl, { model: 'claude-sonnet-4' });
  assertReadOnly(relay.calls);

  // The official routes answered, so no panel or legacy route is touched.
  assert.deepEqual(pathsOf(relay.calls), [
    'GET /v0/management/quota/providers',
    'GET /v0/management/auth-files',
    'POST /v0/management/quota/fetch',
    'POST /v0/management/quota/fetch',
  ]);
  // Only the credentials flagged `supports_quota` and not disabled are fetched, by `auth_index`.
  assert.deepEqual(relay.calls.filter((c) => c.method === 'POST').map((c) => c.body), [
    { auth_index: 'claude:1', provider: 'claude' },
    { auth_index: 'codex:1', provider: 'codex' },
  ]);
  assert.equal(relay.calls[2].headers['content-type'], 'application/json');
  // The management key travels the way the legacy routes already send it, and only there.
  for (const call of relay.calls) assert.equal(call.headers['X-Management-Key'], 'mgmt-key');
  assert.equal(JSON.stringify(snap).includes('mgmt-key'), false);

  assert.equal(snap.status, 'ok');
  assert.equal(snap.source, 'env (QUOTA_RELAY_KEY) (cpa-quota)');
  assert.equal(snap.coverage, 'Relay 上游凭据额度 (2/2 凭据)');

  // The credential serving the current model leads and takes the standard window
  // ids; the other credential gets derived ids so nothing collides.
  assert.deepEqual(snap.windows.map((w) => [w.id, w.shortLabel, w.shortLabelEn, w.usedPercent, w.remainingPercent]), [
    ['fiveHour', 'claude 5时', 'claude 5h', 75, 25],
    ['weekly', 'claude 7天', 'claude 7d', 20, 80],
    [snap.windows[2].id, 'codex 5时', 'codex 5h', 40, 60],
    [snap.windows[3].id, 'codex 7天', 'codex 7d', 70, 30],
  ]);
  assert.match(snap.windows[2].id, /^cpa_[0-9a-f]{8}$/);
  assert.match(snap.windows[3].id, /^cpa_[0-9a-f]{8}$/);
  assert.notEqual(snap.windows[2].id, snap.windows[3].id);
  // Labels name the credential, and reset times survive Go's nanosecond precision.
  assert.deepEqual([snap.windows[0].label, snap.windows[0].labelEn], ['Work Claude · 5小时窗口', 'Work Claude · 5-hour window']);
  assert.equal(snap.windows[0].resetsAt, Date.parse('2026-12-21T15:00:00.123Z'));
  assert.equal(snap.windows[1].resetsAt, Date.parse('2026-12-28T03:00:00Z'));
  assert.equal(snap.windows[2].resetsAt, Date.parse('2026-12-21T16:00:00Z'));

  // `subscription` of the leading credential becomes the plan headline.
  assert.deepEqual(snap.plan, { productName: 'Relay · claude +1', version: 'CLIProxyAPI', tier: 'pro', tierLabel: 'Claude Pro', level: 'Pro', validEnd: '', renewAt: '' });

  // Every credential's plan, then the `summary` metrics worth a line.
  assert.deepEqual(snap.facts, [
    { label: 'Work Claude', labelEn: 'Work Claude', value: 'Pro · Claude Pro' },
    { label: 'codex-a', labelEn: 'codex-a', value: 'Plus' },
    { label: 'Work Claude · Balance', labelEn: 'Work Claude · Balance', value: '$12.5' },
    { label: 'Work Claude · Requests', labelEn: 'Work Claude · Requests', value: '42 reqs' },
  ]);
});

test('CPA: the credential matching the current model leads the windows', async () => {
  const relay = fakeRelay(OFFICIAL_ROUTES);
  const snap = await runAdapter(compileAdapter('cpa'), relay.fetchImpl, { model: 'gpt-5' });
  assertReadOnly(relay.calls);
  assert.deepEqual(snap.windows.slice(0, 2).map((w) => [w.id, w.shortLabel, w.usedPercent]), [
    ['fiveHour', 'codex 5时', 40],
    ['weekly', 'codex 7天', 70],
  ]);
  // Without a tier the plan itself is the badge.
  assert.deepEqual([snap.plan.productName, snap.plan.tier, snap.plan.tierLabel, snap.plan.level], ['Relay · codex +1', '', 'Plus', 'Plus']);
  assert.deepEqual(snap.facts.slice(0, 2).map((f) => [f.label, f.value]), [['codex-a', 'Plus'], ['Work Claude', 'Pro · Claude Pro']]);
});

test('CPA: a 404 or 501 on quota/providers means "not supported" and falls back to the legacy routes', async () => {
  for (const answer of [undefined, () => jsonRes({ error: 'no quota provider available' }, 501)]) {
    const relay = fakeRelay({
      ...(answer ? { 'GET /v0/management/quota/providers': answer } : {}),
      '/quota/credentials': PANEL_ROUTE,
    });
    const snap = await runAdapter(compileAdapter('cpa'), relay.fetchImpl);
    assertReadOnly(relay.calls);
    // The panel route produced the snapshot, exactly as before.
    assert.deepEqual([snap.status, snap.windows.map((w) => w.usedPercent), snap.source], ['ok', [32, 61], 'env (QUOTA_RELAY_KEY) (cpa)']);
    assert.deepEqual(pathsOf(relay.calls), ['GET /v0/management/quota/providers', 'GET /quota/credentials']);
  }
});

test('CPA: an empty provider list falls back to the legacy usage route without an error', async () => {
  const relay = fakeRelay({
    'GET /v0/management/quota/providers': { providers: [] },
    '/v0/management/usage': { usage: { total_requests: 42, success_count: 40, failure_count: 2, total_tokens: 123456 } },
  });
  const snap = await runAdapter(compileAdapter('cpa'), relay.fetchImpl);
  assertReadOnly(relay.calls);
  assert.deepEqual([snap.status, snap.windows[0].used, snap.source], ['ok', 42, 'env (QUOTA_RELAY_KEY) (cpa-mgmt)']);
  assert.deepEqual(pathsOf(relay.calls), [
    'GET /v0/management/quota/providers',
    'GET /quota/credentials',
    'GET /v0/management/quota/credentials',
    'GET /v0/management/usage',
  ]);
});

test('CPA: credentials no quota plugin covers are never fetched', async () => {
  const relay = fakeRelay({
    'GET /v0/management/quota/providers': OFFICIAL_ROUTES['GET /v0/management/quota/providers'],
    'GET /v0/management/auth-files': { files: OFFICIAL_ROUTES['GET /v0/management/auth-files'].files.slice(2) },
    '/quota/credentials': PANEL_ROUTE,
  });
  const snap = await runAdapter(compileAdapter('cpa'), relay.fetchImpl);
  assertReadOnly(relay.calls);
  assert.deepEqual(pathsOf(relay.calls), ['GET /v0/management/quota/providers', 'GET /v0/management/auth-files', 'GET /quota/credentials']);
  assert.deepEqual(snap.windows.map((w) => w.usedPercent), [32, 61]);
});

test('CPA: one credential whose quota/fetch fails is skipped and the others still show', async () => {
  const files = ['a:1', 'b:1', 'c:1', 'd:1'].map((authIndex, n) => ({ auth_index: authIndex, name: `acct-${n}.json`, provider: 'claude', status: 'active', disabled: false, quota: { signals: {} }, supports_quota: true }));
  const relay = fakeRelay({
    'GET /v0/management/quota/providers': OFFICIAL_ROUTES['GET /v0/management/quota/providers'],
    'GET /v0/management/auth-files': { files },
    'POST /v0/management/quota/fetch': (body) => {
      if (body.auth_index === 'a:1') return jsonRes({ error: 'failed to fetch quota: upstream 500' }, 502);
      if (body.auth_index === 'c:1') return jsonRes({ error: 'auth not found' }, 404);
      return jsonRes({ subscription: { plan: 'Max' }, groups: [{ displayName: 'Claude', buckets: [{ window: '5h', remainingFraction: 0.9 }] }] });
    },
  });
  const snap = await runAdapter(compileAdapter('cpa'), relay.fetchImpl, { model: 'claude' });
  assertReadOnly(relay.calls);
  assert.equal(relay.calls.filter((c) => c.path.endsWith('/quota/fetch')).length, 4);
  assert.deepEqual([snap.status, snap.coverage, snap.coverageEn], ['ok', 'Relay 上游凭据额度 (2/4 凭据)', 'Relay upstream credentials (2/4)']);
  // Two credentials of one provider are told apart by name instead.
  assert.deepEqual(snap.windows.map((w) => [w.shortLabel, w.labelEn, w.usedPercent]), [
    ['acct-1 5时', 'acct-1 · 5-hour window', 10],
    ['acct-3 5时', 'acct-3 · 5-hour window', 10],
  ]);
  assert.deepEqual(snap.facts.map((f) => [f.label, f.value]), [['acct-1', 'Max'], ['acct-3', 'Max']]);
});

test('CPA: when no credential yields quota the legacy routes take over', async () => {
  const relay = fakeRelay({
    ...OFFICIAL_ROUTES,
    'POST /v0/management/quota/fetch': () => jsonRes({ error: 'no quota provider available for credential' }, 501),
    '/quota/credentials': PANEL_ROUTE,
  });
  const snap = await runAdapter(compileAdapter('cpa'), relay.fetchImpl);
  assertReadOnly(relay.calls);
  assert.deepEqual([snap.windows[0].usedPercent, snap.source], [32, 'env (QUOTA_RELAY_KEY) (cpa)']);
  assert.deepEqual(pathsOf(relay.calls), [
    'GET /v0/management/quota/providers',
    'GET /v0/management/auth-files',
    'POST /v0/management/quota/fetch',
    'POST /v0/management/quota/fetch',
    'GET /quota/credentials',
  ]);
});

test('CPA: at most eight credentials are fetched and window ids stay unique', async () => {
  const files = Array.from({ length: 12 }, (_, n) => ({ auth_index: `k:${n}`, name: `acct-${n}.json`, provider: 'claude', status: 'active', disabled: false, quota: { signals: {} }, supports_quota: true }));
  const relay = fakeRelay({
    'GET /v0/management/quota/providers': OFFICIAL_ROUTES['GET /v0/management/quota/providers'],
    'GET /v0/management/auth-files': { files },
    'POST /v0/management/quota/fetch': () => jsonRes({ subscription: { plan: 'Free' }, groups: [{ buckets: [{ window: '5h', remainingFraction: 0.5 }] }] }),
  });
  const snap = await runAdapter(compileAdapter('cpa'), relay.fetchImpl);
  assertReadOnly(relay.calls);
  const fetched = relay.calls.filter((c) => c.path.endsWith('/quota/fetch')).map((c) => c.body.auth_index);
  assert.deepEqual(fetched, Array.from({ length: 8 }, (_, n) => `k:${n}`));
  assert.equal(snap.windows.length, 8);
  assert.equal(new Set(snap.windows.map((w) => w.id)).size, 8);
  assert.equal(snap.windows[0].id, 'fiveHour');
  assert.equal(snap.facts.length, 8);
});

test('CPA: without a management key the official routes are never probed', async () => {
  const relay = fakeRelay({
    ...OFFICIAL_ROUTES,
    '/v0/management/usage': { usage: { total_requests: 7, total_tokens: 1000 } },
  });
  const snap = await runAdapter(compileAdapter('cpa'), relay.fetchImpl, { token: '', source: 'cpa (no-auth)' });
  assertReadOnly(relay.calls);
  // The old sequence runs untouched: panel route, then the legacy usage route.
  assert.deepEqual(pathsOf(relay.calls), ['GET /quota/credentials', 'GET /v0/management/quota/credentials', 'GET /v0/management/usage']);
  assert.deepEqual([snap.windows[0].used, snap.source], [7, 'cpa (no-auth) (cpa-mgmt)']);
  for (const call of relay.calls) assert.equal('X-Management-Key' in call.headers, false);
});

test('CPA: the auto-probe reaches the official routes after NewAPI and Sub2API stay silent', async () => {
  const relay = fakeRelay(OFFICIAL_ROUTES);
  const snap = await runAdapter(compileAdapter('auto'), relay.fetchImpl, { model: 'gpt-5' });
  assertReadOnly(relay.calls);
  assert.equal(snap.source, 'env (QUOTA_RELAY_KEY) (cpa-quota)');
  assert.deepEqual(snap.windows.slice(0, 2).map((w) => [w.id, w.usedPercent]), [['fiveHour', 40], ['weekly', 70]]);
  assert.ok(pathsOf(relay.calls).indexOf('GET /api/status') < pathsOf(relay.calls).indexOf('GET /v0/management/quota/providers'));
  assert.ok(pathsOf(relay.calls).indexOf('GET /v1/usage') < pathsOf(relay.calls).indexOf('GET /v0/management/quota/providers'));
});

test('CPA: a rejected management key falls back silently and only shapes the final error', async () => {
  const rejected = () => jsonRes({ error: 'Unauthorized' }, 401);
  // The panel route still answers, so the rejected key changes nothing.
  const panel = fakeRelay({ 'GET /v0/management/quota/providers': rejected, '/quota/credentials': PANEL_ROUTE });
  assert.deepEqual((await runAdapter(compileAdapter('cpa'), panel.fetchImpl)).windows.map((w) => w.usedPercent), [32, 61]);
  assertReadOnly(panel.calls);

  // Nothing else answers: the error names the key problem instead of a missing route.
  const dead = fakeRelay({ 'GET /v0/management/quota/providers': rejected });
  await assert.rejects(
    () => runAdapter(compileAdapter('cpa'), dead.fetchImpl),
    (err) => err?.quotaCode === 'unsupported' && /HTTP 401/.test(err.message) && /Management Key/.test(err.message),
  );
  assertReadOnly(dead.calls);
});

test('CPA: /quota/reset and /usage-queue are never requested, whatever the server answers', async () => {
  const scenarios = [
    OFFICIAL_ROUTES,
    { ...OFFICIAL_ROUTES, 'GET /v0/management/quota/providers': () => jsonRes({ error: 'not found' }, 404) },
    { ...OFFICIAL_ROUTES, 'GET /v0/management/quota/providers': () => jsonRes({ error: 'forbidden' }, 403) },
    { ...OFFICIAL_ROUTES, 'GET /v0/management/quota/providers': { providers: [] } },
    { ...OFFICIAL_ROUTES, 'GET /v0/management/auth-files': () => jsonRes({ error: 'not found' }, 404) },
    { ...OFFICIAL_ROUTES, 'GET /v0/management/auth-files': { files: [] } },
    { ...OFFICIAL_ROUTES, 'POST /v0/management/quota/fetch': () => jsonRes({ error: 'failed to fetch quota' }, 502) },
  ];
  for (const routes of scenarios) {
    const relay = fakeRelay(routes);
    await runAdapter(compileAdapter('cpa'), relay.fetchImpl).catch(() => null);
    assertReadOnly(relay.calls);
    assert.ok(relay.calls.length > 0);
  }
});

/* ============================================================================
 * Sub2API (/v1/usage)
 * ========================================================================== */

async function runSub2(body) {
  const relay = fakeRelay({ '/v1/usage': body });
  const snap = await runAdapter(compileAdapter('sub2api'), relay.fetchImpl, { token: 'sk-sub2' });
  // Everything comes from the one response: no extra request is made.
  assert.deepEqual(pathsOf(relay.calls), ['GET /v1/usage']);
  assert.equal(JSON.stringify(snap).includes('sk-sub2'), false);
  return snap;
}

test('Sub2API quota_limited: rate-limit windows keep their reset times and facts show key quota, expiry and spend', async () => {
  const snap = await runSub2({
    mode: 'quota_limited',
    isValid: true,
    status: 'active',
    quota: { limit: 100, used: 30, remaining: 70, unit: 'USD' },
    remaining: 70,
    unit: 'USD',
    rate_limits: [
      { window: '5h', limit: 20, used: 5, remaining: 15, window_start: '2026-12-21T08:00:00Z', reset_at: '2026-12-21T13:00:00Z' },
      { window: '1d', limit: 50, used: 10, remaining: 40, window_start: '2026-12-21T00:00:00Z', reset_at: '2026-12-22T00:00:00Z' },
      { window: '7d', limit: 200, used: 50, remaining: 150, window_start: '2026-12-20T00:00:00Z', reset_at: '2026-12-27T00:00:00Z' },
    ],
    expires_at: '2027-01-01T00:00:00Z',
    days_until_expiry: 11,
    usage: {
      today: { requests: 12, input_tokens: 1000, output_tokens: 500, cache_creation_tokens: 0, cache_read_tokens: 200, total_tokens: 1700, cost: 1.5, actual_cost: 1.2 },
      total: { requests: 340, input_tokens: 50000, output_tokens: 20000, cache_creation_tokens: 0, cache_read_tokens: 8000, total_tokens: 78000, cost: 25, actual_cost: 20.5 },
      average_duration_ms: 3200,
      rpm: 3,
      tpm: 400,
    },
    daily_usage: [{ date: '2026-12-20', requests: 10, tokens: 900, cost: 1 }],
  });
  assert.deepEqual(snap.windows.map((w) => [w.id, w.shortLabel, w.shortLabelEn, w.usedPercent, w.used, w.total, w.resetsAt]), [
    ['keyQuota', '密钥', 'Key', 30, 30, 100, null],
    ['fiveHour', '5时', '5h', 25, 5, 20, Date.parse('2026-12-21T13:00:00Z')],
    ['daily', '今日', '1d', 20, 10, 50, Date.parse('2026-12-22T00:00:00Z')],
    ['weekly', '7天', '7d', 25, 50, 200, Date.parse('2026-12-27T00:00:00Z')],
  ]);
  // quota.remaining is key-quota headroom, not an account wallet; without an explicit balance there is none.
  assert.equal(snap.balance, null);
  // `actual_cost` wins over `cost`; rpm / tpm are not worth a line.
  assert.deepEqual(snap.facts, [
    { label: 'Key 总额度', labelEn: 'Key quota', value: '$30 / $100', sub: '剩余 $70', subEn: '$70 left' },
    { label: '到期时间', labelEn: 'Expires', value: '2027-01-01', sub: '还剩 11 天', subEn: '11 days left' },
    { label: '今日用量', labelEn: 'Today', value: '12 次请求', valueEn: '12 requests', sub: '$1.2' },
    { label: '累计用量', labelEn: 'Total', value: '340 次请求', valueEn: '340 requests', sub: '$20.5' },
  ]);
  assert.deepEqual([snap.kind, snap.plan.productName, snap.plan.level, snap.source], ['plan', 'Relay', 'quota_limited', 'env (QUOTA_RELAY_KEY) (sub2api)']);
});

test('Sub2API unrestricted subscription: the plan name and the period limits become facts', async () => {
  const snap = await runSub2({
    mode: 'unrestricted',
    isValid: true,
    planName: 'Pro Plan',
    unit: 'USD',
    remaining: 38,
    subscription: {
      daily_usage_usd: 2,
      weekly_usage_usd: 12,
      monthly_usage_usd: 62,
      daily_limit_usd: 10,
      weekly_limit_usd: 50,
      monthly_limit_usd: 100,
      weekly_window_start: '2026-12-20T00:00:00Z',
      expires_at: '2027-03-01T00:00:00Z',
    },
    usage: {
      today: { requests: 3, input_tokens: 100, output_tokens: 50, cache_creation_tokens: 0, cache_read_tokens: 0, total_tokens: 150, cost: 0.3, actual_cost: 0.25 },
      total: { requests: 90, input_tokens: 9000, output_tokens: 4000, cache_creation_tokens: 0, cache_read_tokens: 1000, total_tokens: 14000, cost: 9, actual_cost: 8 },
    },
  });
  assert.deepEqual([snap.plan.productName, snap.plan.level], ['Relay · Pro Plan', 'unlimited']);
  assert.deepEqual(snap.windows.map((w) => [w.id, w.usedPercent, w.remainingPercent]), [['plan', 0, 100]]);
  assert.deepEqual(snap.facts, [
    { label: '订阅剩余额度', labelEn: 'Subscription remaining', value: '$38' },
    { label: '每日限额', labelEn: 'Daily limit', value: '$2 / $10', sub: '20%' },
    { label: '每周限额', labelEn: 'Weekly limit', value: '$12 / $50', sub: '24%' },
    { label: '每月限额', labelEn: 'Monthly limit', value: '$62 / $100', sub: '62%' },
    { label: '到期时间', labelEn: 'Expires', value: '2027-03-01', sub: '', subEn: '' },
    { label: '今日用量', labelEn: 'Today', value: '3 次请求', valueEn: '3 requests', sub: '$0.25' },
    { label: '累计用量', labelEn: 'Total', value: '90 次请求', valueEn: '90 requests', sub: '$8' },
  ]);
});

test('Sub2API unrestricted wallet: the balance becomes a fact', async () => {
  const snap = await runSub2({ mode: 'unrestricted', isValid: true, planName: '钱包余额', remaining: 42.5, unit: 'USD', balance: 42.5 });
  assert.deepEqual([snap.plan.productName, snap.facts], ['Relay · 钱包余额', [{ label: '钱包余额', labelEn: 'Wallet balance', value: '$42.5' }]]);
});

test('Sub2API: a quota-limited key without rate limits still gets its facts', async () => {
  const snap = await runSub2({
    mode: 'quota_limited',
    isValid: true,
    quota: { limit: 50, used: 50, remaining: 0, unit: 'USD' },
    remaining: 0,
    unit: 'USD',
    expires_at: '2026-12-01T00:00:00Z',
    days_until_expiry: -20,
    usage: { today: { requests: 2, cost: 1.5, actual_cost: 0 } },
  });
  assert.deepEqual([snap.kind, snap.balance, snap.windows[0].id, snap.windows[0].usedPercent], ['plan', null, 'keyQuota', 100]);
  assert.deepEqual(snap.facts, [
    { label: 'Key 总额度', labelEn: 'Key quota', value: '$50 / $50', sub: '剩余 $0', subEn: '$0 left' },
    { label: '到期时间', labelEn: 'Expires', value: '2026-12-01', sub: '已过期', subEn: 'expired' },
    // An `actual_cost` of 0 is a value, not a fallback to `cost`.
    { label: '今日用量', labelEn: 'Today', value: '2 次请求', valueEn: '2 requests', sub: '$0' },
  ]);
});

test('Sub2API: older or thinner payloads keep working and add no facts', async () => {
  // Windows only, as in the existing matrix test.
  const thin = await runSub2({ isValid: true, mode: 'quota_limited', unit: 'USD', rate_limits: [{ window: '5h', limit: 10, used: 2.5, remaining: 7.5, unit: 'USD' }] });
  assert.deepEqual([thin.windows[0].id, thin.windows[0].usedPercent, thin.windows[0].resetsAt], ['fiveHour', 25, null]);
  assert.deepEqual(thin.facts, []);

  // Quota totals without expiry or usage, as in the existing relay test.
  const quotaOnly = await runSub2({
    isValid: true,
    mode: 'quota_limited',
    unit: 'USD',
    quota: { limit: 100, used: 30, remaining: 70, unit: 'USD' },
    rate_limits: [{ window: '5h', limit: 20, used: 5, remaining: 15, unit: 'USD', reset_at: '2026-12-12T23:00:00Z' }],
  });
  assert.deepEqual([quotaOnly.windows.map((w) => w.id), quotaOnly.windows.map((w) => w.usedPercent), quotaOnly.balance], [['keyQuota', 'fiveHour'], [30, 25], null]);
  assert.deepEqual(quotaOnly.facts, [{ label: 'Key 总额度', labelEn: 'Key quota', value: '$30 / $100', sub: '剩余 $70', subEn: '$70 left' }]);

  // Balance mode is untouched.
  const balance = await runSub2({ isValid: true, mode: 'balance', unit: 'USD', remaining: 42.5 });
  assert.deepEqual([balance.kind, balance.balance.amount, balance.balance.note, balance.windows.length, balance.facts], ['balance', 42.5, 'account-wallet', 0, [{ label: '钱包余额', labelEn: 'Wallet balance', value: '$42.5' }]]);

  // No plan name: the headline stays as it was.
  const unnamed = await runSub2({ isValid: true, mode: 'unrestricted', unit: 'USD' });
  assert.deepEqual([unnamed.plan.productName, unnamed.facts], ['Relay (无限制)', []]);
});
