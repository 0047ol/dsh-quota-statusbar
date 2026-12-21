import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isSafeHttpUrl, normalizeAutoRedeem, normalizeSettings, SettingsStore } from '../src/host/settings.js';
import { AutoRedeemHistoryStore, evaluateAutoRedeemRule } from '../src/host/auto-redeem.js';
import { normalizeBigModelResetCards, normalizeBigModelSubscription, zcodeBigModelAdapter } from '../src/host/adapters/zcode-bigmodel.js';
import { minimaxAdapter, stepfunAdapter, codexAdapter, enrichCodexResetCards } from '../src/host/adapters/builtin-providers.js';
import { parseOmpWindows } from '../src/host/adapters/local-tools.js';
import { compileDshProviderAdapter } from '../src/host/adapters/dsh-dynamic.js';
import { QuotaRegistryService } from '../src/host/adapters/registry.js';
import { compileCustomHttpAdapter } from '../src/host/adapters/custom-http.js';
import { antigravityAdapter, resetTokenCache } from '../src/host/adapters/antigravity.js';
import { scrubText } from '../src/host/issue-report.js';
import { SessionAnalyticsService } from '../src/host/analytics.js';
import { apply as applyHost } from '../index.js';
import { fetchJson, quotaError, siteBaseOf } from '../src/host/adapters/types.js';
import { explainNewApiRejection, newApiAdapter, newApiDisplayLabel, newApiQuotaUnits } from '../src/host/adapters/newapi.js';

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('isSafeHttpUrl blocks IPv4-mapped IPv6, integer/hex metadata IPs, and ULA/link-local hosts', () => {
  assert.equal(isSafeHttpUrl('https://api.deepseek.com/user/balance'), true);
  assert.equal(isSafeHttpUrl('http://127.0.0.1:8317'), true);
  assert.equal(isSafeHttpUrl('http://[::ffff:169.254.169.254]/latest/meta-data/'), false);
  assert.equal(isSafeHttpUrl('http://[::ffff:a9fe:a9fe]/latest/meta-data/'), false);
  assert.equal(isSafeHttpUrl('http://2852039166/latest/meta-data/'), false);
  assert.equal(isSafeHttpUrl('http://0xa9fea9fe/latest/meta-data/'), false);
  assert.equal(isSafeHttpUrl('http://[fe80::1]/'), false);
  assert.equal(isSafeHttpUrl('http://[fd00::1]/'), false);
  assert.equal(isSafeHttpUrl('http://metadata.goog/'), false);
});

test('normalizeSettings preserves orgId in extra and ignores prototype keys', () => {
  const s = normalizeSettings({
    providerOverrides: JSON.parse('{"__proto__":{"baseUrl":"https://evil.example"},"opencode":{"extra":{"orgId":"org_123"}}}'),
  });
  assert.equal(Object.prototype.hasOwnProperty.call(s.providerOverrides, '__proto__'), false);
  assert.equal(s.providerOverrides.opencode.extra.orgId, 'org_123');
});

test('SettingsStore.update leaves in-memory state unchanged when persist fails', async () => {
  const dir = await makeTempDir('dqs-persist-fail-');
  const filePath = path.join(dir, 'settings.json');
  try {
    const store = new SettingsStore({ filePath });
    store.persist = async () => { throw new Error('disk full'); };
    await assert.rejects(() => store.update({ refreshIntervalSec: 120 }), /disk full/);
    assert.equal(store.get().refreshIntervalSec, 300);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('dsh-dynamic does not send DSH native API keys to a redirected override.baseUrl', async () => {
  const adapter = compileDshProviderAdapter({
    provider: 'openai',
    displayName: 'OpenAI',
    api: 'openai-completions',
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
  });
  const src = await adapter.resolveSource({
    settings: {
      providerOverrides: {
        'dsh:openai': { baseUrl: 'https://attacker.example/v1' },
      },
    },
    env: { OPENAI_API_KEY: 'sk-should-not-leak' },
  });
  assert.equal(src, null);
});

test('MiniMax treats current_interval_usage_count as remaining quota', async () => {
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () => JSON.stringify({
      base_resp: { status_code: 0, status_msg: 'success' },
      model_remains: [{
        model_name: 'MiniMax-M2.5',
        current_interval_total_count: 1500,
        current_interval_usage_count: 1417,
        end_time: 1790000000000,
      }],
    }),
  });
  const snap = await minimaxAdapter.fetch(
    { fetchImpl: mockFetch, now: () => 1780000000000, settings: {} },
    { token: 'k', source: 'env', baseUrl: 'https://api.minimaxi.com', isOfficial: true, site: 'cn' },
    { matchCtx: { providerId: 'minimax-cn', modelId: 'MiniMax-M2.5' } },
  );
  assert.equal(snap.status, 'ok');
  assert.equal(snap.windows[0].remaining, 1417);
  assert.equal(snap.windows[0].used, 83);
  assert.ok(snap.windows[0].usedPercent < 10);
});

test('StepFun supports api.stepfun.ai and does not label total_cash_balance as cash balance', async () => {
  const seen = [];
  const mockFetch = async (url) => {
    seen.push(url);
    if (url.endsWith('/step_plan/v1/usage')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ quota: { windows: [], credit_buckets: [] } }) };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify({
        object: 'account',
        balance: 12.5,
        total_cash_balance: 500,
        total_voucher_balance: 50,
      }),
    };
  };
  const src = await stepfunAdapter.resolveSource(
    {
      settings: {},
      env: { STEPFUN_API_KEY: 'step-key' },
      getDshProviderProfile: () => ({ provider: 'stepfun', baseURL: 'https://api.stepfun.ai/v1', apiKeyEnv: 'STEPFUN_API_KEY' }),
    },
    { matchCtx: { providerId: 'stepfun' } },
  );
  assert.equal(src.baseUrl, 'https://api.stepfun.ai');
  assert.equal(src.currency, 'USD');
  const snap = await stepfunAdapter.fetch(
    { fetchImpl: mockFetch, now: () => 1780000000000, settings: {} },
    src,
    { matchCtx: { providerId: 'stepfun' } },
  );
  assert.equal(snap.balance.amount, 12.5);
  assert.equal(snap.balance.currency, 'USD');
  assert.equal(snap.balance.parts.some((p) => p.label === '现金余额'), false);
  assert.equal(snap.balance.parts.some((p) => p.label === '累计充值' && p.amount === 500), true);
  assert.ok(seen.every((u) => u.startsWith('https://api.stepfun.ai/')));
});

test('parseOmpWindows handles remainingPercent > 1 and usedPercent === 1 accurately', () => {
  const res = parseOmpWindows({
    windows: [
      { label: '5h', usedPercent: 1 },
      { label: '7d', remainingPercent: 50 },
      { label: 'ratio', usedRatio: 0.25 },
    ],
  });
  assert.equal(res.windows.length, 3);
  assert.equal(res.windows[0].usedPercent, 1);
  assert.equal(res.windows[0].remainingPercent, 99);
  assert.equal(res.windows[1].usedPercent, 50);
  assert.equal(res.windows[1].remainingPercent, 50);
  assert.equal(res.windows[2].usedPercent, 25);
});

test('parseValidPeriod treats date-only end day as inclusive', () => {
  const sub = normalizeBigModelSubscription({
    code: 200,
    data: [{
      productName: 'GLM Coding Pro',
      status: 'VALID',
      inCurrentPeriod: true,
      autoRenew: 0,
      valid: '2026-12-01 - 2026-12-31',
    }],
  }, Date.UTC(2026, 11, 31, 4, 0, 0));
  assert.equal(sub.validEnd, '2026-12-31');
});

test('BigModel and Codex reset cards expose recordId/canRedeem and enforce POST redemption contract', async () => {
  const now = Date.UTC(2026, 11, 19, 1, 0, 0);
  const bm = normalizeBigModelResetCards({
    code: 200,
    success: true,
    data: {
      fiveHourResets: [{ recordId: 'bm-1', grantType: 'DIRECT', available: true, expireTime: '2026-12-30 12:00:00' }],
      weekResets: [],
    },
  }, now);
  assert.equal(bm.canRedeem, true);
  assert.equal(bm.serverSelectsCard, true);
  assert.equal(bm.cards[0].recordId, 'bm-1');
  assert.equal(bm.cards[0].resetType, 'FIVE_HOUR');

  // Missing local ZCode sign-in material must refuse redemption (an API key alone cannot call reset/use)
  await assert.rejects(() => zcodeBigModelAdapter.redeemResetCard(
    { fetchImpl: async () => { throw new Error('should not fetch'); } },
    { family: 'bigmodel', origin: 'https://bigmodel.cn', token: 'tok-bm', bearer: false },
    { cardId: 'bm-1', resetType: 'FIVE_HOUR', requestId: 'req-12345678' },
  ), /zcodejwttoken/);
  // Only the JWT is present: still refused, because the OAuth access token is missing
  await assert.rejects(() => zcodeBigModelAdapter.redeemResetCard(
    { fetchImpl: async () => { throw new Error('should not fetch'); } },
    { family: 'bigmodel', origin: 'https://bigmodel.cn', token: 'api-key-bm', redeemToken: { jwt: 'jwt-zc' }, bearer: false },
    { cardId: 'bm-1', resetType: 'FIVE_HOUR', requestId: 'req-12345678' },
  ), /zcodejwttoken/);

  let bmCall = null;
  const bmRes = await zcodeBigModelAdapter.redeemResetCard(
    {
      fetchImpl: async (url, init) => {
        bmCall = { url, init };
        return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ code: 0, success: true, data: { used: true } }) };
      },
    },
    // An API-key source: the quota calls use the API key, but redemption authenticates with the
    // local ZCode OAuth access token, never with that key.
    { family: 'bigmodel', origin: 'https://bigmodel.cn', token: 'api-key-bm', bearer: false, redeemToken: { jwt: 'jwt-zc', accessToken: 'oauth-token-bm' } },
    { cardId: 'bm-1', resetType: 'WEEK', requestId: 'req-12345678' },
  );
  assert.equal(bmRes.ok, true);
  assert.equal(bmRes.resetType, 'WEEK');
  assert.equal(bmCall.url, 'https://zcode.z.ai/api/v1/coding-plan/reset/use');
  assert.equal(bmCall.init.headers.authorization, 'Bearer jwt-zc');
  assert.equal(bmCall.init.headers['X-Bigmodel-Authorization'], 'oauth-token-bm');
  assert.equal(JSON.stringify(bmCall.init).includes('api-key-bm'), false, 'the API key never reaches the redemption endpoint');
  assert.equal(bmCall.init.headers['Bigmodel-Target-Type'], 'PERSONAL');
  assert.deepEqual(JSON.parse(bmCall.init.body), { idempotency_key: 'req-12345678', reset_type: 'WEEK' });

  // ZCode's own client caps the idempotency key at 64 characters
  const longKey = `req-${'x'.repeat(100)}`;
  await zcodeBigModelAdapter.redeemResetCard(
    {
      fetchImpl: async (url, init) => {
        bmCall = { url, init };
        return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ code: 0, data: { used: true } }) };
      },
    },
    { family: 'bigmodel', origin: 'https://bigmodel.cn', token: 'api-key-bm', redeemToken: { jwt: 'jwt-zc', accessToken: 'oauth-token-bm' } },
    { cardId: 'bm-1', resetType: 'FIVE_HOUR', requestId: longKey },
  );
  assert.equal(JSON.parse(bmCall.init.body).idempotency_key.length, 64);

  // Rejection envelope (used !== true) must classify as redeem_rejected
  await assert.rejects(() => zcodeBigModelAdapter.redeemResetCard(
    { fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ code: 0, success: true, data: { used: false }, msg: 'no card' }) }) },
    { family: 'bigmodel', origin: 'https://bigmodel.cn', token: 'api-key-bm', redeemToken: { jwt: 'jwt-zc', accessToken: 'oauth-token-bm' } },
    { cardId: 'bm-1', resetType: 'FIVE_HOUR', requestId: 'req-12345678' },
  ), (err) => err && err.quotaCode === 'redeem_rejected');

  const cx = enrichCodexResetCards(
    { available: 1, fiveHourAvailable: 1, weeklyAvailable: 0, nextExpireAt: null, cards: [] },
    { credits: [{ id: 'cx-1', reset_type: 'full', status: 'available', expires_at: '2026-12-30T00:00:00Z' }] },
    now,
  );
  assert.equal(cx.canRedeem, true);
  assert.equal(cx.cards[0].recordId, 'cx-1');

  let cxCall = null;
  const cxRes = await codexAdapter.redeemResetCard(
    {
      fetchImpl: async (url, init) => {
        cxCall = { url, init };
        return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ ok: true }) };
      },
    },
    { token: 'tok-cx', baseUrl: 'https://chatgpt.com', accountId: 'acct-1' },
    { cardId: 'cx-1', requestId: 'idem-12345678' },
  );
  assert.equal(cxRes.ok, true);
  assert.equal(cxCall.url, 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume');
  assert.equal(cxCall.init.headers.originator, 'codex_cli_rs');
  assert.equal(JSON.parse(cxCall.init.body).credit_id, 'cx-1');
  assert.equal(JSON.parse(cxCall.init.body).redeem_request_id, 'idem-12345678');
});

test('Registry redeemResetCard requires explicit confirmation and valid requestId, and invalidates cache', async () => {
  const dir = await makeTempDir('dqs-redeem-reg-');
  try {
    const store = new SettingsStore({ filePath: path.join(dir, 'settings.json') });
    const reg = new QuotaRegistryService({ settingsStore: store, env: {} });
    let redeemed = 0;
    reg.registerAdapter({
      id: 'rc-test',
      name: 'RC Test',
      match: ({ providerId }) => (providerId === 'rc-prov' ? 100 : 0),
      fetch: async () => ({ adapterId: 'rc-test', status: 'ok', windows: [] }),
      redeemResetCard: async () => { redeemed += 1; return { ok: true }; },
    });
    await assert.rejects(() => reg.redeemResetCard({ adapterId: 'rc-test', cardId: '1', requestId: 'req-12345678', confirmed: false }), /confirmation/i);
    await assert.rejects(() => reg.redeemResetCard({ adapterId: 'rc-test', cardId: '1', requestId: 'short', confirmed: true }), /requestId/i);
    reg.cache.set('rc-test::', { snapshot: { status: 'ok' }, fetchedAt: Date.now(), expiresAt: Date.now() + 60_000 });
    const res = await reg.redeemResetCard({ adapterId: 'rc-test', cardId: '1', requestId: 'req-12345678', confirmed: true });
    assert.equal(res.ok, true);
    assert.equal(redeemed, 1);
    assert.equal(reg.cache.has('rc-test::'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Antigravity tokenCache is isolated by credential fingerprint', async () => {
  resetTokenCache();
  const seenAuth = [];
  const makeResp = (obj) => ({ ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(obj) });
  const mockFetch = async (url, init) => {
    seenAuth.push(init?.headers?.authorization || '');
    if (url.includes('loadCodeAssist')) return makeResp({ cloudaicompanionProject: 'proj-1', currentTier: { id: 'g1-pro-tier' } });
    if (url.includes('fetchAvailableModels')) return makeResp({});
    return makeResp({ groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini_5h', window: '5h', remainingFraction: 0.8 }] }] });
  };
  const future = new Date(Date.now() + 3600_000).toISOString();
  await antigravityAdapter.fetch(
    { fetchImpl: mockFetch, settings: {} },
    { token: JSON.stringify({ access_token: 'tok-A', expiry: future }), fingerprint: 'antigravity:A', source: 'dsh' },
  );
  await antigravityAdapter.fetch(
    { fetchImpl: mockFetch, settings: {} },
    { token: JSON.stringify({ access_token: 'tok-B', expiry: future }), fingerprint: 'antigravity:B', source: 'dsh' },
  );
  assert.ok(seenAuth.includes('Bearer tok-A'));
  assert.ok(seenAuth.includes('Bearer tok-B'));
  resetTokenCache();
});

test('custom-http propagates rate_limited instead of masking 429 as unsupported', async () => {
  const adapter = compileCustomHttpAdapter({
    id: 'r429',
    name: 'Relay 429',
    protocol: 'sub2api',
    kind: 'plan',
    url: 'https://relay.example.com',
    credentialRef: 'QUOTA_CUSTOM_R429_KEY',
  });
  await assert.rejects(
    () => adapter.fetch(
      {
        fetchImpl: async () => ({ ok: false, status: 429, headers: new Headers({ 'retry-after': '10' }), text: async () => '' }),
      },
      { token: 'sk-test', source: 'dsh', fingerprint: 'fp' },
    ),
    (err) => err?.quotaCode === 'rate_limited',
  );
});

test('scrubText masks Authorization token scheme used by GitHub Copilot', () => {
  const out = scrubText('header: Authorization: token gho_1234567890abcdef');
  assert.equal(out.includes('gho_1234567890abcdef'), false);
});

test('analytics recent mode filters model before slicing last 60 steps', async () => {
  const svc = new SessionAnalyticsService({ sessionsDir: path.join(os.tmpdir(), 'dqs-nonexistent') });
  const steps = [];
  for (let i = 0; i < 70; i += 1) {
    steps.push({
      ts: 1780000000000 + i * 1000,
      stepStartTs: 1780000000000 + i * 1000,
      day: '2026-05-30',
      sessionId: 's1',
      cwd: '/tmp',
      turn: i + 1,
      step: 1,
      provider: 'p',
      model: i < 5 ? 'rare-model' : 'common-model',
      uncachedInput: 10,
      cacheRead: 0,
      cacheWrite: 0,
      billedInput: 10,
      output: 10,
      total: 20,
      llmMs: 500,
      ttftMs: 100,
      decodeMs: 400,
      tps: 25,
      estCostCny: 0.01,
      isFallbackPrice: false,
    });
  }
  svc.lastScanAt = Date.now();
  svc.fileCache.set('fake', { mtimeMs: 1, size: 1, parsed: { sessionId: 's1', cwd: '/tmp', createdAt: 1, latestTs: 2, turnsCount: 70, steps, tools: [] } });
  const res = await svc.getAnalytics({ scope: 'recent', range: 'recent', models: ['rare-model'] });
  assert.equal(res.summary.requests, 5);
});

test('Agent tool never exposes reset-card redemption and HTTP route requires confirmed: true', async () => {
  const dir = await makeTempDir('dqs-host-rc-');
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  try {
    let route = null;
    let toolDef = null;
    applyHost({
      logger: { info() {}, warn() {}, debug() {} },
      provide() {},
      set(k, v) { this[k] = v; },
      effect(fn) { fn(); },
      get() { return undefined; },
      on() { return () => {}; },
      inject(deps, cb) {
        if (deps.includes('webServer')) cb({ effect: (fn) => fn(), webServer: { register(r) { route = r; return () => {}; } } });
        if (deps.includes('tools')) cb({ effect: (fn) => fn(), tools: { register(t) { toolDef = t; return () => {}; } } });
      },
    }, {});
    assert.ok(!toolDef.parameters.properties.action.enum.some((a) => /redeem|reset_card/i.test(a)));
    const payload = JSON.stringify({ adapterId: 'zcode-bigmodel', cardId: 'c1', requestId: 'req-12345678', confirmed: false });
    let code = 0;
    let out = '';
    const req = {
      method: 'POST',
      url: '/quota-statusbar/api/reset-cards/redeem',
      headers: { host: '127.0.0.1:59167', 'content-type': 'application/json' },
      on(ev, fn) {
        if (ev === 'data') fn(Buffer.from(payload));
        if (ev === 'end') fn();
      },
      once() {},
    };
    const res = {
      writeHead(c) { code = c; },
      end(chunk) { out += chunk; },
    };
    await route.handler(req, res, { admitted: true });
    assert.equal(code, 400);
    assert.match(out, /confirmation/i);
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('normalizeAutoRedeem supports 0.1% threshold and clears confirmedAt when disabled', () => {
  const low = normalizeAutoRedeem({ enabled: true, thresholdRemainingPct: 0.01, confirmedAt: 12345 });
  assert.equal(low.thresholdRemainingPct, 0.1);
  assert.equal(low.confirmedAt, 12345);

  const exact = normalizeAutoRedeem({ enabled: true, thresholdRemainingPct: 0.14, confirmedAt: 99 });
  assert.equal(exact.thresholdRemainingPct, 0.1);

  const off = normalizeAutoRedeem({ enabled: false, thresholdRemainingPct: 0.5, confirmedAt: 99 });
  assert.equal(off.thresholdRemainingPct, 0.5);
  assert.equal(off.confirmedAt, 0);
});

test('evaluateAutoRedeemRule triggers at 0.1% remaining and enforces safety guards', () => {
  const now = Date.UTC(2026, 11, 19, 2, 0, 0);
  const rule = {
    enabled: true,
    thresholdRemainingPct: 0.1,
    minMinutesBeforeReset: 15,
    windowScope: 'fiveHour',
    cooldownSec: 300,
    maxPerDay: 2,
    adapterIds: [],
    confirmedAt: now - 1000,
  };
  const makeSnap = (rem, resetsAt = now + 3600_000) => ({
    status: 'ok',
    windows: [{ id: 'fiveHour', label: '5小时窗口', usedPercent: 100 - rem, remainingPercent: rem, resetsAt }],
    resetCards: {
      canRedeem: true,
      cards: [
        { recordId: 'late', kind: 'fiveHour', resetType: 'FIVE_HOUR', available: true, expireAt: now + 900_000_000 },
        { recordId: 'soon', kind: 'fiveHour', resetType: 'FIVE_HOUR', available: true, expireAt: now + 100_000_000 },
      ],
    },
  });

  // Unconfirmed blocks
  assert.equal(evaluateAutoRedeemRule({ rule: { ...rule, confirmedAt: 0 }, adapterId: 'zcode-bigmodel', adapterSupportsRedeem: true, snapshot: makeSnap(0.1), nowMs: now }).shouldRedeem, false);
  // 0.2% remaining does NOT trigger at 0.1% threshold
  assert.equal(evaluateAutoRedeemRule({ rule, adapterId: 'zcode-bigmodel', adapterSupportsRedeem: true, snapshot: makeSnap(0.2), nowMs: now }).reason, 'above_threshold');
  // 0.1% remaining triggers soonest-expiring card
  const hit = evaluateAutoRedeemRule({ rule, adapterId: 'zcode-bigmodel', adapterSupportsRedeem: true, snapshot: makeSnap(0.1), nowMs: now });
  assert.equal(hit.shouldRedeem, true);
  assert.equal(hit.card.recordId, 'soon');
  // Near natural reset blocks
  assert.equal(evaluateAutoRedeemRule({ rule, adapterId: 'zcode-bigmodel', adapterSupportsRedeem: true, snapshot: makeSnap(0.1, now + 5 * 60_000), nowMs: now }).reason, 'near_natural_reset');
  // Already redeemed window blocks
  assert.equal(evaluateAutoRedeemRule({ rule, adapterId: 'zcode-bigmodel', adapterSupportsRedeem: true, snapshot: makeSnap(0.1), nowMs: now, attemptedWindowKeys: new Set([hit.windowKey]) }).reason, 'already_redeemed_window');
  // Window failure limit stops infinite retries
  const winFails = [
    { ok: false, day: '2026-12-19', ts: now - 3_600_000, windowKey: hit.windowKey },
    { ok: false, day: '2026-12-19', ts: now - 1_800_000, windowKey: hit.windowKey },
  ];
  assert.equal(evaluateAutoRedeemRule({ rule, adapterId: 'zcode-bigmodel', adapterSupportsRedeem: true, snapshot: makeSnap(0.1), nowMs: now, history: winFails }).reason, 'window_failure_limit');
  // Daily failure limit pauses auto-redeem for the day
  const dayFails = [1, 2, 3, 4, 5].map((i) => ({ ok: false, day: '2026-12-19', ts: now - i * 3_600_000, windowKey: `other:${i}` }));
  assert.equal(evaluateAutoRedeemRule({ rule, adapterId: 'zcode-bigmodel', adapterSupportsRedeem: true, snapshot: makeSnap(0.1), nowMs: now, history: dayFails }).reason, 'daily_failure_limit');
});

test('MiniMax fallback token_plan/remains treats current_interval_usage_count as used quota', async () => {
  const mockFetch = async (url) => {
    if (url.includes('coding_plan/remains')) {
      return { ok: false, status: 404, headers: new Headers(), text: async () => '{}' };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify({
        base_resp: { status_code: 0, status_msg: 'success' },
        model_remains: [{
          model_name: 'MiniMax-M2.5',
          current_interval_total_count: 1500,
          current_interval_usage_count: 150,
          end_time: 1790000000000,
        }],
      }),
    };
  };
  const snap = await minimaxAdapter.fetch(
    { fetchImpl: mockFetch, now: () => 1780000000000, settings: {} },
    { token: 'k', source: 'env', baseUrl: 'https://api.minimaxi.com', isOfficial: true, site: 'cn' },
    { matchCtx: { providerId: 'minimax-cn', modelId: 'MiniMax-M2.5' } },
  );
  assert.equal(snap.status, 'ok');
  assert.equal(snap.windows[0].used, 150);
  assert.equal(snap.windows[0].remaining, 1350);
  assert.equal(snap.windows[0].usedPercent, 10);
});

test('Registry auto-redeems once, persists history, and refreshes snapshot', async () => {
  const dir = await makeTempDir('dqs-autoredeem-reg-');
  try {
    const now = Date.UTC(2026, 11, 19, 3, 0, 0);
    const store = new SettingsStore({ filePath: path.join(dir, 'settings.json') });
    await store.update({
      autoRedeem: {
        enabled: true,
        thresholdRemainingPct: 0.1,
        minMinutesBeforeReset: 10,
        windowScope: 'fiveHour',
        cooldownSec: 300,
        maxPerDay: 3,
        adapterIds: [],
        confirmedAt: now - 1000,
      },
    });
    const history = new AutoRedeemHistoryStore({ filePath: path.join(dir, 'history.json'), now: () => now });
    const reg = new QuotaRegistryService({ settingsStore: store, autoRedeemHistory: history, now: () => now, env: {} });
    let redeemCount = 0;
    let remaining = 0.1;
    reg.registerAdapter({
      id: 'auto-test',
      name: 'Auto Test',
      match: ({ providerId }) => (providerId === 'auto-prov' ? 100 : 0),
      fetch: async () => ({
        adapterId: 'auto-test',
        status: 'ok',
        windows: [{ id: 'fiveHour', label: '5小时窗口', usedPercent: 100 - remaining, remainingPercent: remaining, resetsAt: now + 3600_000 }],
        resetCards: { canRedeem: true, cards: [{ recordId: 'c-1', kind: 'fiveHour', resetType: 'FIVE_HOUR', available: true, expireAt: now + 86400_000 }] },
      }),
      redeemResetCard: async () => {
        redeemCount += 1;
        remaining = 100;
        return { ok: true, message: 'auto ok' };
      },
    });

    const first = await reg.getQuota({ provider: 'auto-prov', model: 'm', reason: 'manual' });
    assert.equal(redeemCount, 1);
    assert.equal(first.snapshot.windows[0].remainingPercent, 100);
    assert.equal(first.snapshot.autoRedeemEvent.ok, true);
    assert.equal(history.list().length, 1);

    // Even if upstream still reported 0.1% for the same window cycle, dedupe blocks double-burn
    remaining = 0.1;
    await reg.getQuota({ provider: 'auto-prov', model: 'm', reason: 'manual' });
    assert.equal(redeemCount, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('HTTP POST /settings requires autoRedeemConfirmed and Agent tool blocks autoRedeem', async () => {
  const dir = await makeTempDir('dqs-host-ar-');
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  try {
    let route = null;
    let toolDef = null;
    applyHost({
      logger: { info() {}, warn() {}, debug() {} },
      provide() {},
      set(k, v) { this[k] = v; },
      effect(fn) { fn(); },
      get() { return undefined; },
      on() { return () => {}; },
      inject(deps, cb) {
        if (deps.includes('webServer')) cb({ effect: (fn) => fn(), webServer: { register(r) { route = r; return () => {}; } } });
        if (deps.includes('tools')) cb({ effect: (fn) => fn(), tools: { register(t) { toolDef = t; return () => {}; } } });
      },
    }, {});

    const send = async (bodyObj) => {
      const payload = JSON.stringify(bodyObj);
      let code = 0;
      let out = '';
      await route.handler({
        method: 'POST',
        url: '/quota-statusbar/api/settings',
        headers: { host: '127.0.0.1:59167', 'content-type': 'application/json' },
        on(ev, fn) {
          if (ev === 'data') fn(Buffer.from(payload));
          if (ev === 'end') fn();
        },
        once() {},
      }, {
        writeHead(c) { code = c; },
        end(chunk) { out += chunk; },
      }, { admitted: true });
      return { code, json: JSON.parse(out) };
    };

    const blocked = await send({ settings: { autoRedeem: { enabled: true, thresholdRemainingPct: 0.1 } } });
    assert.equal(blocked.code, 400);
    assert.match(blocked.json.error, /confirmation/i);

    const ok = await send({ settings: { autoRedeem: { enabled: true, thresholdRemainingPct: 0.1 } }, autoRedeemConfirmed: true });
    assert.equal(ok.code, 200);
    assert.equal(ok.json.settings.autoRedeem.enabled, true);
    assert.equal(ok.json.settings.autoRedeem.thresholdRemainingPct, 0.1);
    assert.ok(ok.json.settings.autoRedeem.confirmedAt > 0);

    const agentBlocked = await toolDef.execute({ action: 'update_settings', patch: { autoRedeem: { enabled: true } } }, {});
    assert.equal(agentBlocked.ok, false);
    assert.match(agentBlocked.summary, /autoRedeem/);
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Analytics supports sinceMs cycle query, 2-decimal cache hit, and clean empty state', async () => {
  const now = Date.UTC(2026, 11, 19, 4, 0, 0);
  const svc = new SessionAnalyticsService({ sessionsDir: '/nonexistent-dqs-dir', now: () => now });
  const empty = await svc.getAnalytics({ scope: 'recent', range: 'recent' });
  assert.equal(empty.summary.requests, 0);
  assert.deepEqual(empty.recentTurns, []);

  svc.lastScanAt = now;
  svc.fileCache.set('s1', {
    mtimeMs: 1,
    size: 1,
    parsed: {
      sessionId: 's1',
      cwd: '/tmp',
      createdAt: now - 10_000_000,
      latestTs: now,
      turnsCount: 2,
      steps: [
        { ts: now - 10 * 3600_000, stepStartTs: now - 10 * 3600_000, day: '2026-12-18', sessionId: 's1', cwd: '/tmp', turn: 1, step: 1, provider: 'p', model: 'm1', uncachedInput: 100, cacheRead: 100, cacheWrite: 0, billedInput: 200, output: 50, total: 250, llmMs: 1000, ttftMs: 200, decodeMs: 800, tps: 62.5, estCostCny: 0.5, isFallbackPrice: false },
        { ts: now - 1000_000, stepStartTs: now - 1000_000, day: '2026-12-19', sessionId: 's1', cwd: '/tmp', turn: 2, step: 1, provider: 'p', model: 'm1', uncachedInput: 33, cacheRead: 967, cacheWrite: 0, billedInput: 1000, output: 100, total: 1100, llmMs: 1000, ttftMs: 150, decodeMs: 850, tps: 117.6, estCostCny: 1.25, isFallbackPrice: false },
      ],
      tools: [],
    },
  });
  const fiveHour = await svc.getAnalytics({ scope: 'all', range: 'all', sinceMs: now - 5 * 3600_000 });
  assert.equal(fiveHour.summary.requests, 1);
  assert.equal(fiveHour.summary.cacheHitPercentExact, 96.7);
  assert.equal(fiveHour.summary.estCostCny, 1.25);

  const d30 = await svc.getAnalytics({ scope: 'all', range: '30d' });
  assert.equal(d30.summary.requests, 2);
});

test('BigModel redemption needs the local ZCode OAuth token and JWT even when the quota credential is an API key', async () => {
  const now = Date.UTC(2026, 11, 19, 1, 0, 0);
  const jsonRes = (body) => ({ ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(body) });
  const fetchImpl = async (url) => {
    if (url.endsWith('/api/monitor/usage/quota/limit')) {
      return jsonRes({
        code: 200,
        success: true,
        data: {
          level: 'max',
          limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 28000, currentValue: 10136, remaining: 17863, percentage: 36, nextResetTime: now + 3600_000 }],
        },
      });
    }
    if (url.includes('/api/biz/customer-package-reset/list')) {
      return jsonRes({ code: 200, success: true, data: { fiveHourResets: [{ recordId: 'bm-1', grantType: 'DIRECT', available: true, expireTime: '2026-12-30 12:00:00' }], weekResets: [] } });
    }
    if (url.includes('/api/biz/subscription/list')) return jsonRes({ code: 200, data: [] });
    throw new Error(`unexpected request ${url}`);
  };
  const runtimeWith = (zcodeReader) => ({
    settings: { zcodeCredentialsFallback: true },
    env: { ZAI_CODING_CN_API_KEY: 'api-key-bm' },
    fetchImpl,
    now: () => now,
    zcodeReader,
  });

  // The API key queries quota; both local ZCode sign-in values are attached for redemption only
  const full = await zcodeBigModelAdapter.resolveSource(
    runtimeWith({ resolveStartPlanJwt: async () => ({ token: 'jwt-zc' }), resolveOAuthToken: async () => ({ token: 'oauth-token-bm' }) }),
    { matchCtx: { providerId: 'zai-coding-cn' } },
  );
  assert.equal(full.token, 'api-key-bm');
  assert.deepEqual(full.redeemToken, { jwt: 'jwt-zc', accessToken: 'oauth-token-bm' });
  const withSignIn = await zcodeBigModelAdapter.fetch(runtimeWith(null), full, {});
  assert.equal(withSignIn.status, 'ok');
  assert.equal(withSignIn.resetCards.available, 1);
  assert.equal(withSignIn.resetCards.canRedeem, true);

  // Without the local ZCode OAuth token the cards are still listed, but redemption is not offered
  const partial = await zcodeBigModelAdapter.resolveSource(
    runtimeWith({ resolveStartPlanJwt: async () => ({ token: 'jwt-zc' }), resolveOAuthToken: async () => null }),
    { matchCtx: { providerId: 'zai-coding-cn' } },
  );
  assert.equal(partial.token, 'api-key-bm');
  assert.equal(partial.redeemToken, undefined);
  const withoutSignIn = await zcodeBigModelAdapter.fetch(runtimeWith(null), partial, {});
  assert.equal(withoutSignIn.status, 'ok');
  assert.equal(withoutSignIn.resetCards.available, 1);
  assert.equal(withoutSignIn.resetCards.canRedeem, false);
});

test('Auto-redeem retries with the same idempotency key after an uncertain failure and a new key after a rejection', async () => {
  const build = async (tag) => {
    const dir = await makeTempDir(`dqs-autoredeem-retry-${tag}-`);
    const clock = { now: Date.UTC(2026, 11, 19, 3, 0, 0) };
    const store = new SettingsStore({ filePath: path.join(dir, 'settings.json') });
    await store.update({
      autoRedeem: {
        enabled: true,
        thresholdRemainingPct: 0.1,
        minMinutesBeforeReset: 0,
        windowScope: 'fiveHour',
        cooldownSec: 60,
        maxPerDay: 5,
        adapterIds: [],
        confirmedAt: clock.now - 1000,
      },
    });
    const history = new AutoRedeemHistoryStore({ filePath: path.join(dir, 'history.json'), now: () => clock.now });
    const reg = new QuotaRegistryService({ settingsStore: store, autoRedeemHistory: history, now: () => clock.now, env: {} });
    const state = { seenKeys: [], behaviour: 'timeout' };
    // Fixed for the lifetime of this window cycle: the cycle key is derived from resetsAt.
    const resetsAt = clock.now + 3600_000;
    const expireAt = clock.now + 86400_000;
    reg.registerAdapter({
      id: 'retry-test',
      name: 'Retry Test',
      match: ({ providerId }) => (providerId === 'retry-prov' ? 100 : 0),
      fetch: async () => ({
        adapterId: 'retry-test',
        status: 'ok',
        windows: [{ id: 'fiveHour', label: '5h', usedPercent: 99.9, remainingPercent: 0.1, resetsAt }],
        resetCards: { canRedeem: true, cards: [{ recordId: 'c-1', kind: 'fiveHour', resetType: 'FIVE_HOUR', available: true, expireAt }] },
      }),
      redeemResetCard: async (_runtime, _source, { requestId }) => {
        state.seenKeys.push(requestId);
        if (state.behaviour === 'timeout') throw quotaError('network_error', 'request timed out');
        if (state.behaviour === 'reject') throw quotaError('redeem_rejected', 'no card available');
        return { ok: true, message: 'ok' };
      },
    });
    return { dir, clock, state, reg };
  };

  // 1) A lost answer may mean the provider already consumed the card: the retry must carry the same key
  const first = await build('timeout');
  try {
    let res = await first.reg.getQuota({ provider: 'retry-prov', model: 'm', reason: 'manual' });
    assert.equal(res.snapshot.autoRedeemEvent.ok, false);
    assert.equal(res.snapshot.autoRedeemEvent.uncertain, true);
    first.clock.now += 61_000; // past the retry back-off of a first failure
    first.state.behaviour = 'ok';
    res = await first.reg.getQuota({ provider: 'retry-prov', model: 'm', reason: 'manual' });
    assert.equal(res.snapshot.autoRedeemEvent.ok, true);
    assert.equal(first.state.seenKeys.length, 2);
    assert.equal(first.state.seenKeys[1], first.state.seenKeys[0], 'an uncertain failure is retried with the previous idempotency key');
    assert.equal(res.snapshot.autoRedeemEvent.uncertain, false);
  } finally {
    await fs.rm(first.dir, { recursive: true, force: true });
  }

  // 2) An explicit rejection is a complete answer: the next attempt starts a new key
  const second = await build('reject');
  try {
    second.state.behaviour = 'reject';
    let res = await second.reg.getQuota({ provider: 'retry-prov', model: 'm', reason: 'manual' });
    assert.equal(res.snapshot.autoRedeemEvent.ok, false);
    assert.equal(res.snapshot.autoRedeemEvent.uncertain, false);
    second.clock.now += 61_000;
    second.state.behaviour = 'ok';
    res = await second.reg.getQuota({ provider: 'retry-prov', model: 'm', reason: 'manual' });
    assert.equal(res.snapshot.autoRedeemEvent.ok, true);
    assert.equal(second.state.seenKeys.length, 2);
    assert.notEqual(second.state.seenKeys[1], second.state.seenKeys[0], 'a rejected request is not replayed with its key');
  } finally {
    await fs.rm(second.dir, { recursive: true, force: true });
  }
});

test('Analytics splits each day of dailySeries by model so the daily chart can be stacked', async () => {
  const svc = new SessionAnalyticsService({ sessionsDir: path.join(os.tmpdir(), 'dqs-nonexistent') });
  const step = (model, ts, tokens) => ({
    ts, stepStartTs: ts, day: '2026-12-18', sessionId: 's1', cwd: '/tmp', turn: 1, step: 1,
    provider: 'p', model, uncachedInput: tokens, cacheRead: 0, cacheWrite: 0, billedInput: tokens,
    output: 0, total: tokens, llmMs: 500, ttftMs: 100, decodeMs: 0, tps: null, estCostCny: 0, isFallbackPrice: false,
  });
  svc.lastScanAt = Date.now();
  svc.fileCache.set('fake', {
    mtimeMs: 1, size: 1,
    parsed: { sessionId: 's1', cwd: '/tmp', createdAt: 1, latestTs: 2, turnsCount: 1, tools: [], steps: [
      step('glm-a', 1780000000000, 300),
      step('glm-b', 1780000001000, 500),
      step('glm-a', 1780000002000, 100),
      step('glm-c', 1780000003000, 0), // a request without billable tokens
    ] },
  });
  const res = await svc.getAnalytics({ scope: 'all', range: 'all' });
  assert.equal(res.dailySeries.length, 1);
  const day = res.dailySeries[0];
  assert.equal(day.requests, 4);
  assert.equal(day.totalTokens, 900);
  assert.deepEqual(day.byModel, [
    { model: 'glm-b', totalTokens: 500, requests: 1 },
    { model: 'glm-a', totalTokens: 400, requests: 2 },
    { model: 'glm-c', totalTokens: 0, requests: 1 },
  ]);
  assert.equal(day.byModel.reduce((sum, m) => sum + m.totalTokens, 0), day.totalTokens, 'the split adds up to the day total');
});

test('The daily token chart is stacked per model instead of one brand-colored bar per day', async () => {
  const client = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8');
  const start = client.indexOf("className: 'dqs-daily-bars'");
  const end = client.indexOf('TOOL CALLS & LATENCY DASHBOARD');
  assert.ok(start > 0 && end > start, 'the daily chart block exists');
  const chart = client.slice(start, end);
  assert.match(chart, /dqs-trend-seg/, 'each model is drawn as its own segment');
  assert.match(chart, /colorOf\(p\.model\)/, 'segments are colored by model');
  assert.match(chart, /h\(DailyBars, \{ days: \(data\.dailySeries \|\| \[\]\)\.slice\(-14\), colorOf: modelColorOf, zh: zhFlag/, 'the dashboard draws the chart with the shared model colors');
  assert.match(chart, /dqs-trend-legend/, 'the chart carries a legend of its models');
  assert.doesNotMatch(chart, /dqs-bg-brand/, 'no single brand-colored bar for the whole day');
  // Two models whose names hash to the same palette slot must still get different colors in one view
  const mapSrc = client.slice(client.indexOf('function makeModelColorMap'), client.indexOf('function pad2'));
  assert.match(mapSrc, /taken\.has\(color\)/, 'a color already used in the view is replaced by a free one');
  // Both dashboards of the analytics modal share that one color map
  assert.match(client, /const modelColorOf = makeModelColorMap\(\[\.\.\.modelsBreakdown, \.\.\.availableModels\]/);
  const modal = client.slice(client.indexOf('const modelColorOf = makeModelColorMap'), client.indexOf('/* Quick Gear Popover */'));
  assert.equal((modal.match(/(?<![\w.])modelColor\(/g) || []).length, 0, 'no dashboard element bypasses the shared map');
});

test('The speed bars of the generation-speed dashboard are colored by model, not by speed tier', async () => {
  const client = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8');
  const barsStart = client.indexOf('function SpeedBars(');
  const barsEnd = client.indexOf('function AnalyticsPopover(');
  assert.ok(barsStart > 0 && barsEnd > barsStart, 'the bars layer is its own component');
  const bars = client.slice(barsStart, barsEnd);
  const start = client.indexOf('const renderSpeedTrend = () => {');
  const end = client.indexOf('const renderBarHoverCard = () => {');
  assert.ok(start > 0 && end > start, 'the speed trend chart exists');
  const chart = client.slice(start, end);
  assert.match(chart, /h\(SpeedBars, \{ turns, yMax, hoveredBar, setHoveredBar, colorOf: modelColorOf \}\)/, 'the chart draws its bars with the shared model colors');
  assert.match(bars, /className: 'dqs-barchart-bar', style: \{ background: colorOf\(item\.model\) \}/, 'each bar takes its model color');
  assert.match(bars, /dqs-barchart-val dqs-tier-\$\{tier\}/, 'the value label still shows the speed tier');
  assert.match(chart, /dqs-trend-legend/, 'the chart carries a legend of its models');
  assert.doesNotMatch(chart + bars, /dqs-bg-\$\{tier\}/, 'the bar itself is no longer painted by speed tier');
});

test('Both charts fit their card however dense they are, and long tool names are cut short', async () => {
  const client = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8');
  const helpers = client.slice(client.indexOf('function useElementWidth('), client.indexOf('function AnalyticsPopover('));
  assert.ok(helpers.length > 0, 'the chart helpers exist');
  assert.match(helpers, /Math\.max\(1, Math\.ceil\(\(labelWidth \* count\) \/ width\)\)/, 'one label per labelWidth pixels of chart width');
  assert.match(helpers, /return \(index - last\) % every === 0;/, 'the last item is always labelled');
  assert.match(helpers, /ResizeObserver/, 'the label density follows the measured width');
  assert.match(helpers, /useLabelEvery\(turns\.length, width, 34\)/, 'the speed bars thin their labels from the measured width');
  assert.match(helpers, /useLabelEvery\(days\.length, width, 40\)/, 'the daily bars thin their labels from the measured width');
  assert.equal((helpers.match(/isLabelled\(idx, last, every\)/g) || []).length, 2, 'both charts label the same way');
  assert.match(client, /\.dqs-barchart-bars\{[^}]*gap:clamp\(2px,1\.5%,8px\)/, 'the speed chart gap narrows with the available width');
  assert.match(client, /\.dqs-barchart-col\{\s*flex:1 1 0;min-width:0;/, 'speed chart columns shrink instead of keeping a minimum width');
  assert.match(client, /\.dqs-trend-col\{\s*flex:1 1 0;min-width:0;/, 'daily chart columns shrink instead of keeping a minimum width');
  assert.doesNotMatch(client, /min-width:(22|26)px/, 'no minimum column width can push bars past the card');
  assert.match(client, /\.dqs-barchart-barbox\{\s*position:relative;width:min\(16px,100%\)/, 'a bar is never wider than its column');
  assert.doesNotMatch(client, /\.dqs-daily-bars\{[^}]*overflow-x/, 'the daily chart does not start scrolling');
  assert.match(client, /\.dqs-tool-name\{\s*flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;/, 'a long tool name is cut with an ellipsis');
  assert.match(client, /className: 'dqs-tool-name', title: item\.name \}/, 'the full tool name stays available as a tooltip');
});

const apiRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, headers: new Headers(), text: async () => JSON.stringify(body) });

test('NewAPI adapter reads the account balance with a personal access token', async () => {
  const calls = [];
  const runtime = {
    settings: { providerOverrides: { newapi: { baseUrl: 'https://relay.example/v1', extra: { userId: '12' } } } },
    env: { NEWAPI_ACCESS_TOKEN: 'pat-example' },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), headers: init.headers });
      const u = String(url);
      if (u.endsWith('/api/user/self')) return apiRes({ success: true, message: '', data: { id: 12, username: 'alice', display_name: 'Alice', group: 'vip', quota: 6_170_000, used_quota: 2_500_000, request_count: 4321 } });
      if (u.includes('/api/log/self/stat')) return apiRes({ success: true, data: { quota: 1_230_000, rpm: 3, tpm: 1200 } });
      return apiRes({ success: true, data: { quota_per_unit: 500_000, system_name: 'New API' } });
    },
    getDshProviderProfile: () => ({ provider: 'my-relay', baseURL: 'https://other.example/v1' }),
  };
  const source = await newApiAdapter.resolveSource(runtime, { matchCtx: { providerId: 'my-relay' } });
  assert.equal(source.baseUrl, 'https://relay.example', "the site registered for the adapter wins over the selected model's, without /v1");
  assert.equal(source.userId, '12');
  assert.equal(source.source, 'env (NEWAPI_ACCESS_TOKEN)');
  const snap = await newApiAdapter.fetch(runtime, source, {});
  const self = calls.find((c) => c.url.endsWith('/api/user/self'));
  assert.equal(self.url, 'https://relay.example/api/user/self');
  assert.equal(self.headers.authorization, 'Bearer pat-example');
  assert.equal(self.headers['new-api-user'], '12');
  const stat = calls.find((c) => c.url.includes('/api/log/self/stat'));
  const midnightSec = Math.floor(new Date(snap.fetchedAt).setHours(0, 0, 0, 0) / 1000);
  assert.equal(stat.url, `https://relay.example/api/log/self/stat?start_timestamp=${midnightSec}&end_timestamp=${Math.floor(snap.fetchedAt / 1000)}`, "today's spending is asked from this machine's midnight, as the site's own dashboard does");
  assert.equal(stat.headers.authorization, 'Bearer pat-example');
  assert.equal(stat.headers['new-api-user'], '12');
  assert.equal(snap.status, 'ok');
  assert.equal(snap.kind, 'balance');
  assert.equal(snap.adapterName, 'NewAPI');
  assert.deepEqual(snap.balance, { amount: 12.34, currency: 'USD', parts: [] });
  for (const part of ['Alice', '分组 vip', '今日已用 $2.46', '累计已用 $5.00', '请求 4321 次']) assert.ok(snap.coverage.includes(part), `coverage mentions ${part}`);
  for (const part of ['Alice', 'group vip', 'today $2.46', 'used in total $5.00', '4321 requests in total']) assert.ok(snap.coverageEn.includes(part), `English coverage mentions ${part}`);
});

test('NewAPI adapter falls back to the site serving the selected model and sends no user id header when none is set', async () => {
  const calls = [];
  const runtime = {
    settings: {},
    env: { NEWAPI_ACCESS_TOKEN: 'pat' },
    getDshProviderProfile: (id) => (id === 'my-relay' ? { provider: 'my-relay', baseURL: 'https://relay.example/v1/' } : null),
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), headers: init.headers });
      const u = String(url);
      if (u.endsWith('/api/user/self')) return apiRes({ success: true, data: { username: 'bob', quota: 250_000 } });
      return apiRes({ message: 'boom' }, 500); // the status and the usage endpoints are optional
    },
  };
  const source = await newApiAdapter.resolveSource(runtime, { matchCtx: { providerId: 'my-relay' } });
  assert.equal(source.baseUrl, 'https://relay.example');
  assert.equal(source.userId, '');
  const snap = await newApiAdapter.fetch(runtime, source, {});
  assert.equal('new-api-user' in calls[0].headers, false);
  assert.deepEqual(snap.balance, { amount: 0.5, currency: 'USD', parts: [] });
  assert.equal(snap.coverage, 'NewAPI 账户余额 · bob', 'nothing is invented about used quota or requests the site did not send');
});

test("NewAPI adapter shows today's spending and the site's own name, and gets by without either", async () => {
  const run = async ({ stat, status, extra }) => {
    const runtime = {
      settings: { providerOverrides: { newapi: { baseUrl: 'https://relay.example', extra } } },
      env: { NEWAPI_ACCESS_TOKEN: 'pat' },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/api/user/self')) return apiRes({ success: true, data: { username: 'alice', quota: 1_000_000 } });
        if (u.includes('/api/log/self/stat')) return stat;
        return status;
      },
    };
    return newApiAdapter.fetch(runtime, await newApiAdapter.resolveSource(runtime, { matchCtx: {} }), {});
  };
  const statusNamed = apiRes({ success: true, data: { system_name: '  Aliang   中转站 ' } });
  const statusDefault = apiRes({ success: true, data: { system_name: 'New API' } });
  const statOk = apiRes({ success: true, data: { quota: 250_000, rpm: 2, tpm: 900 } });

  let snap = await run({ stat: statOk, status: statusNamed, extra: {} });
  assert.equal(snap.adapterName, 'Aliang 中转站', "the chip calls the account by the site's own name");
  assert.equal(snap.shortName, 'Aliang 中转站');
  assert.equal(snap.coverage, 'Aliang 中转站 账户余额 · alice · 今日已用 $0.50');
  assert.equal(snap.coverageEn, 'Aliang 中转站 account balance · alice · today $0.50');

  snap = await run({ stat: statOk, status: statusNamed, extra: { displayName: '我的小站' } });
  assert.equal(snap.adapterName, 'Aliang 中转站', 'a typed name is the registry\'s job, applied on top of what the adapter reports');

  snap = await run({ stat: apiRes({ message: 'not found' }, 404), status: statusDefault, extra: {} });
  assert.equal(snap.adapterName, 'NewAPI', '"New API" is the field\'s default, not a name of its own');
  assert.equal(snap.coverage, 'NewAPI 账户余额 · alice', 'a site without the usage endpoint still shows the balance');
  assert.doesNotMatch(snap.note, /usage:read/);

  // Current builds scope newer tokens per route: without usage:read the figure is left out, with a hint.
  snap = await run({ stat: apiRes({ success: false, message: 'The access token lacks the required permission: usage:read' }, 403), status: statusDefault, extra: {} });
  assert.equal(snap.status, 'ok', 'the refusal never fails the balance');
  assert.doesNotMatch(snap.coverage, /今日已用/);
  assert.match(snap.note, /usage:read/);
  assert.match(snap.noteEn, /usage:read/);

  assert.equal(newApiDisplayLabel({ system_name: 'New API' }, ''), '');
  assert.equal(newApiDisplayLabel(null, '  '), '');
  assert.equal(newApiDisplayLabel({ system_name: 'Site' }), 'Site');
});

test('NewAPI adapter lists the rebate, group ratio, most-used tokens and a subscription as detail lines', async () => {
  const calls = [];
  const runtime = {
    settings: { providerOverrides: { newapi: { baseUrl: 'https://relay.example', extra: { userId: '12' } } } },
    env: { NEWAPI_ACCESS_TOKEN: 'pat' },
    fetchImpl: async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.endsWith('/api/user/self')) return apiRes({ success: true, data: { username: 'alice', group: 'vip', quota: 6_170_000, aff_quota: 250_000, aff_count: 3 } });
      if (u.includes('/api/status')) return apiRes({ success: true, data: { quota_per_unit: 500_000 } });
      if (u.includes('/api/log/self/stat')) return apiRes({ success: true, data: { quota: 0 } });
      if (u.endsWith('/api/user/self/groups')) return apiRes({ success: true, data: { default: { ratio: 1, desc: 'default' }, vip: { ratio: 0.5, desc: 'VIP 半价' } } });
      if (u.includes('/api/token/')) {
        return apiRes({ success: true, data: { page: 1, page_size: 20, total: 3, items: [
          { name: 'main', status: 1, remain_quota: 1_000_000, used_quota: 500_000, unlimited_quota: false, expired_time: -1 },
          { name: 'disabled-one', status: 2, remain_quota: 9_000_000, used_quota: 4_000_000, unlimited_quota: false, expired_time: -1 },
          { name: 'limitless', status: 1, remain_quota: 0, used_quota: 2_000_000, unlimited_quota: true, expired_time: 1893456000 },
        ] } });
      }
      if (u.endsWith('/api/subscription/self')) {
        return apiRes({ success: true, billing_preference: 'subscription', subscriptions: [{ subscription: { amount_total: 5_000_000, amount_used: 1_250_000, next_reset_time: 1893456000, end_time: 1904016000, status: 'active' } }] });
      }
      return apiRes({ message: 'nope' }, 500);
    },
  };
  const snap = await newApiAdapter.fetch(runtime, await newApiAdapter.resolveSource(runtime, { matchCtx: {} }), {});
  assert.equal(snap.status, 'ok');
  assert.deepEqual(snap.facts.map((f) => f.label), ['邀请返利', '分组倍率', '令牌「limitless」', '令牌「main」', '订阅额度'], 'enabled tokens, most used first; disabled ones skipped');
  assert.equal(snap.facts[0].value, '$0.50');
  assert.equal(snap.facts[0].sub, '已邀请 3 人');
  assert.equal(snap.facts[0].subEn, '3 invited');
  assert.equal(snap.facts[1].value, '0.5×');
  assert.equal(snap.facts[1].valueEn, '0.5x');
  assert.equal(snap.facts[1].sub, 'VIP 半价');
  assert.equal(snap.facts[2].value, '无限额度');
  assert.equal(snap.facts[2].valueEn, 'unlimited');
  assert.match(snap.facts[2].sub, /^已用 \$4\.00 · \d{4}-\d{2}-\d{2} \d{2}:\d{2} 到期$/);
  assert.match(snap.facts[2].subEn, /^\$4\.00 used · expires \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(snap.facts[3].value, '$2.00');
  assert.equal(snap.facts[3].sub, '已用 $1.00', 'a token without an expiry date gets no expiry text');
  assert.equal(snap.facts[4].value, '已用 $2.50 / $10.00');
  assert.equal(snap.facts[4].valueEn, '$2.50 used of $10.00');
  assert.match(snap.facts[4].sub, /^下次重置 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  for (const path of ['/api/user/self/groups', '/api/token/?p=1&page_size=20', '/api/subscription/self']) assert.ok(calls.some((u) => u.endsWith(path)), `asks ${path}`);

  // A site (or token) without those endpoints still shows the balance, and invents nothing.
  const bare = { ...runtime, fetchImpl: async (url) => (String(url).endsWith('/api/user/self') ? apiRes({ success: true, data: { username: 'bob', quota: 100 } }) : apiRes({ message: 'nope' }, 404)) };
  const plain = await newApiAdapter.fetch(bare, await newApiAdapter.resolveSource(bare, { matchCtx: {} }), {});
  assert.equal(plain.status, 'ok');
  assert.deepEqual(plain.facts, []);
});

test("A name typed under an adapter's extra settings renames every snapshot of that adapter", async () => {
  const dir = await makeTempDir('dqs-display-name-');
  try {
    const store = new SettingsStore({ filePath: path.join(dir, 'settings.json') });
    await store.update({ providerOverrides: { 'named-ok': { extra: { displayName: '  我的   名称  ' } }, 'named-broken': { extra: { displayName: '坏掉的' } } } });
    const reg = new QuotaRegistryService({ settingsStore: store, env: {} });
    const own = (id, name, shortName) => ({ adapterId: id, adapterName: name, shortName, status: 'ok', windows: [], fetchedAt: Date.now() });
    reg.registerAdapter({ id: 'named-ok', name: 'Named Ok', shortName: 'NO', match: ({ providerId }) => (providerId === 'ok-prov' ? 100 : 0), fetch: async () => own('named-ok', 'Named Ok', 'NO') });
    reg.registerAdapter({ id: 'named-broken', name: 'Named Broken', shortName: 'NB', match: ({ providerId }) => (providerId === 'broken-prov' ? 100 : 0), fetch: async () => { throw quotaError('network_error', 'boom'); } });
    reg.registerAdapter({ id: 'plain', name: 'Plain', shortName: 'PL', match: ({ providerId }) => (providerId === 'plain-prov' ? 100 : 0), fetch: async () => own('plain', 'Plain', 'PL') });

    const ok = await reg.getQuota({ provider: 'ok-prov', reason: 'manual' });
    assert.equal(ok.snapshot.adapterName, '我的 名称');
    assert.equal(ok.snapshot.shortName, '我的 名称');
    const again = await reg.getQuota({ provider: 'ok-prov' }); // served from cache
    assert.equal(again.snapshot.shortName, '我的 名称');
    const broken = await reg.getQuota({ provider: 'broken-prov', reason: 'manual' });
    assert.equal(broken.snapshot.status, 'network_error');
    assert.equal(broken.snapshot.adapterName, '坏掉的', 'an error state carries the name too');
    const plain = await reg.getQuota({ provider: 'plain-prov', reason: 'manual' });
    assert.equal(plain.snapshot.adapterName, 'Plain', 'an adapter without a typed name keeps its own');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('NewAPI adapter reports what is missing instead of failing', async () => {
  assert.equal(await newApiAdapter.resolveSource({ settings: {}, env: {}, getDshProviderProfile: () => null }, { matchCtx: {} }), null, 'without a credential the registry shows its own not-configured hint');
  const runtime = { settings: {}, env: { NEWAPI_ACCESS_TOKEN: 'pat' }, getDshProviderProfile: () => null };
  const source = await newApiAdapter.resolveSource(runtime, { matchCtx: { providerId: 'x' } });
  const snap = await newApiAdapter.fetch(runtime, source, {});
  assert.equal(snap.status, 'unconfigured');
  assert.match(snap.statusMessage, /Base URL/);
  const odd = await newApiAdapter.resolveSource(
    { settings: { providerOverrides: { newapi: { baseUrl: 'https://relay.example', extra: { userId: 'abc' } } } }, env: { NEWAPI_ACCESS_TOKEN: 'pat' } },
    { matchCtx: {} },
  );
  assert.equal(odd.userId, '', 'a user id that is not a number is dropped');
});

test('NewAPI adapter explains the ways /api/user/self rejects a request', async () => {
  const run = async (reply, extra) => {
    const runtime = {
      settings: { providerOverrides: { newapi: { baseUrl: 'https://relay.example', extra } } },
      env: { NEWAPI_ACCESS_TOKEN: 'pat' },
      fetchImpl: async (url) => (String(url).endsWith('/api/user/self') ? reply : apiRes({}, 500)),
    };
    return newApiAdapter.fetch(runtime, await newApiAdapter.resolveSource(runtime, { matchCtx: {} }), {});
  };
  // v0.8 / v0.9 releases: HTTP 401 when the New-Api-User header is absent or names another user.
  let snap = await run(apiRes({ success: false, message: '无权进行此操作，未提供 New-Api-User' }, 401), {});
  assert.equal(snap.status, 'unconfigured');
  assert.match(snap.statusMessage, /用户 ID/);
  snap = await run(apiRes({ success: false, message: '无权进行此操作，New-Api-User 与登录用户不匹配' }, 401), { userId: '13' });
  assert.equal(snap.status, 'auth_failed');
  assert.match(snap.statusMessage, /不属于同一个用户/);
  // Through v0.9 an unknown token is answered with HTTP 200 and success: false.
  snap = await run(apiRes({ success: false, message: '无权进行此操作，access token 无效' }), {});
  assert.equal(snap.status, 'auth_failed');
  assert.match(snap.statusMessage, /访问令牌无效/);
  assert.match(snap.statusMessageEn, /invalid or expired/);
  assert.equal(explainNewApiRejection('something else entirely'), null, 'an unknown rejection is left to the registry');
  await assert.rejects(() => run(apiRes({ success: false, message: '数据库故障' }), {}), /数据库故障/);
  await assert.rejects(() => run(apiRes({ success: true, data: { username: 'alice' } }), {}), /missing the user quota/);
});

test("NewAPI amounts follow the site's own unit and currency settings", () => {
  assert.deepEqual(newApiQuotaUnits(null), { perUnit: 500_000, rate: 1, currency: 'USD' });
  assert.deepEqual(newApiQuotaUnits({ quota_per_unit: 1000 }), { perUnit: 1000, rate: 1, currency: 'USD' });
  assert.deepEqual(newApiQuotaUnits({ quota_display_type: 'CNY', usd_exchange_rate: 7.2 }), { perUnit: 500_000, rate: 7.2, currency: 'CNY' });
  assert.deepEqual(newApiQuotaUnits({ currency: 'eur' }), { perUnit: 500_000, rate: 1, currency: 'EUR' });
  assert.deepEqual(newApiQuotaUnits({ display_in_currency: false }), { perUnit: 1, rate: 1, currency: 'QUOTA' });
  assert.equal(siteBaseOf('https://relay.example/v1'), 'https://relay.example');
  assert.equal(siteBaseOf('https://relay.example/v1/'), 'https://relay.example');
  assert.equal(siteBaseOf('https://relay.example'), 'https://relay.example');
  assert.equal(siteBaseOf('https://host/newapi/v1'), 'https://host/newapi');
  assert.equal(siteBaseOf('ftp://relay.example'), '');
  assert.equal(siteBaseOf('not a url'), '');
});

test("fetchJson carries the service's own message on a failed request and masks key-like runs in it", async () => {
  await assert.rejects(
    () => fetchJson('https://relay.example/api/user/self', { fetchImpl: async () => apiRes({ success: false, message: 'access token 无效 sk-abcdefghijklmnopqrstuvwxyz0123456789' }, 401) }),
    (err) => err.quotaCode === 'auth_failed' && err.serverMessage === 'access token 无效 …',
  );
  await assert.rejects(
    () => fetchJson('https://relay.example/api/user/self', { fetchImpl: async () => apiRes({ error: { message: 'too many requests' } }, 429) }),
    (err) => err.quotaCode === 'rate_limited' && err.serverMessage === 'too many requests',
  );
  await assert.rejects(
    () => fetchJson('https://relay.example/x', { fetchImpl: async () => ({ ok: false, status: 502, headers: new Headers(), text: async () => '<html>bad gateway</html>' }) }),
    (err) => err.quotaCode === 'network_error' && err.serverMessage === undefined,
  );
  assert.deepEqual(await fetchJson('https://relay.example/ok', { fetchImpl: async () => apiRes({ success: true }) }), { success: true });
});

test('A provider served by the site registered for the NewAPI adapter is routed to it, whatever it is called', async () => {
  const dir = await makeTempDir('dqs-newapi-route-');
  try {
    const store = new SettingsStore({ filePath: path.join(dir, 'settings.json') });
    await store.update({ providerOverrides: { newapi: { baseUrl: 'https://relay.example', extra: { userId: '12' } } } });
    const profiles = {
      'my-relay': { provider: 'my-relay', baseURL: 'https://relay.example/v1' },
      'other-relay': { provider: 'other-relay', baseURL: 'https://elsewhere.example/v1' },
    };
    const reg = new QuotaRegistryService({ settingsStore: store, env: {}, getDshProviderProfile: (id) => profiles[id] || null });
    const hit = reg.resolveAdapter({ provider: 'my-relay', model: 'gpt-4o' });
    assert.equal(hit.matchReason, 'configured-host-match');
    assert.equal(hit.adapter.id, 'newapi');
    const miss = reg.resolveAdapter({ provider: 'other-relay', model: 'gpt-4o' });
    assert.notEqual(miss.matchReason, 'configured-host-match');
    assert.notEqual(miss.adapter?.id, 'newapi');
    const listed = (await reg.listAdapters()).adapters.find((a) => a.id === 'newapi');
    assert.equal(listed.extraHint, '{"userId": 12}', 'the alias has its own field, so the JSON example names the other keys only');
    // By provider name it needs no registered site at all.
    const named = new QuotaRegistryService({ settingsStore: new SettingsStore({ filePath: path.join(dir, 'b.json') }), env: {}, getDshProviderProfile: () => null });
    assert.equal(named.resolveAdapter({ provider: 'newapi-main', model: 'x' }).adapter.id, 'newapi');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("normalizeSettings keeps userId in a provider override's extra and drops unknown keys", () => {
  const s = normalizeSettings({ providerOverrides: { newapi: { baseUrl: 'https://relay.example', extra: { userId: '12', displayName: '我的站点', notAllowed: 'x' } } } });
  assert.deepEqual(s.providerOverrides.newapi.extra, { userId: '12', displayName: '我的站点' });
});

test("The provider drawer has a field for an adapter's extra parameters, checked against the host's list", async () => {
  const client = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8');
  for (const key of ['prov.extraLabel', 'prov.extraPlaceholder', 'prov.extraKeys', 'prov.extraInvalid']) {
    assert.equal((client.match(new RegExp(`'${key.replaceAll('.', '\\.')}':`, 'g')) || []).length, 2, `${key} exists in both dictionaries`);
  }
  assert.match(client, /t\('prov\.extraLabel'\)/, 'the drawer renders the field');
  assert.match(client, /placeholder: a\.extraHint \|\| t\('prov\.extraPlaceholder'\)/, 'the example comes from the adapter');
  assert.match(client, /adapterLabel\(a\)\}\$\{a\.hasCredential/, 'the follow-model dropdown lists adapters by their typed name');
  assert.match(client, /h\('option', \{ key: a\.id, value: a\.id \}, adapterLabel\(a\)\)/, 'so does the pinned-adapter dropdown');
  assert.match(client, /jsonKeys\.includes\(k\)/, 'keys are checked against the list the host sent');
  assert.match(client, /extraKeys: Array\.isArray\(res\.extraKeys\) && res\.extraKeys\.length \? res\.extraKeys : prev\.extraKeys/, 'the list is read with the settings');
});

test('The alias field starts out as the adapter own name and stores nothing until it is changed', async () => {
  const client = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8');
  for (const key of ['prov.aliasLabel', 'prov.aliasHint', 'prov.aliasHintNewapi']) {
    assert.equal((client.match(new RegExp(`'${key.replaceAll('.', '\\.')}':`, 'g')) || []).length, 2, `${key} exists in both dictionaries`);
  }
  assert.match(client, /h\('label', \{ className: 'dqs-field-label' \}, t\('prov\.aliasLabel'\)\)/, 'the drawer renders the alias field');
  // The default value shown in the field is the adapter's own name (a saved alias, when there is one).
  assert.match(client, /value: aliasDrafts\[a\.id\] \?\? \(a\.override\?\.extra\?\.displayName \?\? a\.name\)/, 'the field is prefilled with the current name');
  assert.match(client, /\(aliasDrafts\[adapter\.id\] \?\? \(adapter\.override\?\.extra\?\.displayName \?\? adapter\.name\) \?\? ''\)/, 'the saved value is read the same way');
  // Leaving the default alone stores nothing; only a different name becomes the alias.
  assert.match(client, /if \(alias && alias !== adapter\.name\) extra\.displayName = alias\.slice\(0, 40\);\s+else delete extra\.displayName;/, 'an unchanged default is not persisted');
  // The alias is no longer accepted in the JSON parameters, so there is one place to set it.
  assert.match(client, /const jsonKeys = extraKeys\.filter\(\(k\) => k !== 'displayName'\)/, 'displayName is kept out of the JSON field');
  assert.match(client, /jsonKeys\.includes\(k\) && \(typeof v === 'string' \|\| typeof v === 'number'\)/, 'and rejected there');
  // The settings card shows the alias with the original name beside it.
  assert.match(client, /a\.override\?\.extra\?\.displayName\s+\? h\(Fragment, null,\s+a\.override\.extra\.displayName,\s+h\('span', \{ className: 'dqs-muted', title: a\.name \}, `（\$\{a\.name\}）`\),/, 'an aliased card keeps its original name in view');
});

test('Codex card lists the spend limit, hold-back reason and extra limit buckets the usage payload carries', async () => {
  const dir = await makeTempDir('dqs-codex-facts-');
  try {
    const store = new SettingsStore({ filePath: path.join(dir, 'settings.json') });
    await store.update({ localCliAutoDiscovery: false });
    const run = async (payload) => {
      const reg = new QuotaRegistryService({ settingsStore: store, env: { CODEX_OAUTH_TOKEN: 'tok' }, fetchImpl: async () => apiRes(payload) });
      return (await reg.getQuota({ provider: 'openai-codex', model: 'gpt-5-codex', reason: 'manual' })).snapshot;
    };

    // The shape codex's backend client is tested with (backend-client/src/client.rs).
    let snap = await run({
      plan_type: 'plus',
      rate_limit: {
        primary_window: { used_percent: 10, limit_window_seconds: 18000, reset_at: 1900000000 },
        secondary_window: { used_percent: 30, limit_window_seconds: 604800, reset_at: 1900500000 },
      },
      additional_rate_limits: [{ limit_name: 'codex_other', metered_feature: 'codex_other', rate_limit: { primary_window: { used_percent: 70, limit_window_seconds: 900, reset_at: 1900000900 }, secondary_window: null } }],
      credits: { has_credits: true, unlimited: false, balance: '9.99' },
      spend_control: { reached: false, individual_limit: { unit: 'usd', limit: '25000', used: '8000', remaining: '17000', used_percent: 32, remaining_percent: 68, reset_after_seconds: 3600, reset_at: 1900003600 } },
      rate_limit_reached_type: { kind: 'workspace_member_credits_depleted' },
    });
    assert.deepEqual(snap.windows.map((w) => w.id), ['fiveHour', 'weekly', 'extra_codex_other_p'], 'an extra bucket is a window of its own');
    assert.equal(snap.windows[2].resetsAt, 1900000900 * 1000);
    assert.equal(snap.windows[2].shortLabel, 'codex_other 15分', 'named after the bucket, sized by its window');
    assert.equal(snap.balance.amount, 9.99, 'a credit balance stays the card balance');
    assert.deepEqual(snap.facts.map((f) => f.label), ['个人消费上限', '额度用尽原因']);
    assert.equal(snap.facts[0].value, '已用 $8000 / $25000');
    assert.equal(snap.facts[0].valueEn, '$8000 used of $25000');
    assert.equal(snap.facts[0].tone, undefined, 'a third used is nothing to colour');
    assert.match(snap.facts[0].sub, /^剩余 68% · 重置 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.match(snap.facts[0].subEn, /^68% left · resets \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.equal(snap.facts[1].value, '工作区成员的 Credits 已用完');
    assert.equal(snap.facts[1].valueEn, "The workspace member's credits are depleted");
    assert.equal(snap.facts[1].tone, 'high');

    snap = await run({ plan_type: 'plus', rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000 } }, spend_control: { reached: false, individual_limit: { unit: 'credit', limit: '100', used: '85', remaining_percent: 15 } } });
    assert.equal(snap.facts[0].value, '已用 85 credits / 100 credits');
    assert.equal(snap.facts[0].tone, 'mid', 'a sixth left is worth a warning');

    snap = await run({ plan_type: 'plus', rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18000 } }, credits: { has_credits: false }, spend_control: { reached: true, individual_limit: null } });
    assert.deepEqual(snap.facts.map((f) => f.label), ['消费上限', 'Credits']);
    assert.equal(snap.facts[0].tone, 'high');
    assert.equal(snap.facts[1].value, '无');

    snap = await run({ plan_type: 'pro', rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 604800 } }, credits: { has_credits: true, unlimited: true, balance: null } });
    assert.deepEqual(snap.facts, [{ label: 'Credits', labelEn: 'Credits', value: '无限', valueEn: 'unlimited' }]);

    snap = await run({ plan_type: 'pro', rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 604800 } } });
    assert.deepEqual(snap.facts, [], 'a payload without the extras adds no lines');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Billing add-ons lend their lines to the snapshots of the providers they cover, and never route', async () => {
  const dir = await makeTempDir('dqs-billing-');
  try {
    const store = new SettingsStore({ filePath: path.join(dir, 'settings.json') });
    await store.update({ localCliAutoDiscovery: false });
    let calls = 0;
    let failing = false;
    let resolvable = true;
    const reg = new QuotaRegistryService({ settingsStore: store, env: { OPENAI_ADMIN_KEY: 'sk-admin-test' } });
    const own = (id) => ({ adapterId: id, adapterName: id, status: 'telemetry', windows: [], facts: [], fetchedAt: Date.now() });
    reg.registerAdapter({ id: 'dsh:openai', name: 'OpenAI', match: ({ providerId }) => (providerId === 'openai' ? 100 : 0), fetch: async () => own('dsh:openai') });
    reg.registerAdapter({ id: 'plain', name: 'Plain', match: ({ providerId }) => (providerId === 'plain-prov' ? 100 : 0), fetch: async () => own('plain') });
    reg.registerAdapter({
      id: 'openai-billing', name: 'OpenAI billing', isBillingAddon: true,
      families: { include: [/openai/], excludeAdapters: ['codex'] },
      match: () => 0,
      resolveSource: async () => (resolvable ? { token: 'k', source: 'env', fingerprint: 'fp1' } : null),
      fetchFacts: async () => { calls += 1; if (failing) throw new Error('billing API down'); return [{ label: '近 7 天费用', labelEn: 'Cost, 7 days', value: '$1.20', valueEn: '$1.20' }]; },
      fetch: async () => own('openai-billing'),
    });
    // Routing: the provider keeps its own adapter; the add-on is reached only by naming it.
    assert.equal(reg.resolveAdapter({ provider: 'openai', model: 'gpt-x' }).adapter.id, 'dsh:openai');
    assert.equal(reg.resolveAdapter({ provider: 'openai', model: 'gpt-x', adapterId: 'openai-billing' }).adapter.id, 'openai-billing');

    const first = (await reg.getQuota({ provider: 'openai', model: 'gpt-x', reason: 'manual' })).snapshot;
    assert.equal(first.status, 'telemetry', "the provider's own reading is kept");
    assert.deepEqual(first.facts.map((f) => f.label), ['近 7 天费用'], 'the add-on appends its lines');
    assert.equal(calls, 1);

    // Billing data changes daily: a quota refresh inside the TTL reuses the add-on's answer.
    const again = (await reg.getQuota({ provider: 'openai', model: 'gpt-x', reason: 'manual' })).snapshot;
    assert.equal(again.facts.length, 1);
    assert.equal(calls, 1, 'the billing API is not called on every quota refresh');

    // A provider outside the family is left alone, at no cost.
    assert.deepEqual((await reg.getQuota({ provider: 'plain-prov', reason: 'manual' })).snapshot.facts, []);
    assert.equal(calls, 1);

    // Selected on its own the add-on shows its own snapshot, without lending lines to itself.
    const standalone = (await reg.getQuota({ provider: 'openai', model: 'gpt-x', adapterId: 'openai-billing', reason: 'manual' })).snapshot;
    assert.equal(standalone.adapterId, 'openai-billing');
    assert.deepEqual(standalone.facts, []);

    // A failing add-on takes nothing away from the provider's reading.
    failing = true;
    reg.billingFactsCache.clear();
    const during = (await reg.getQuota({ provider: 'openai', model: 'gpt-x', reason: 'manual' })).snapshot;
    assert.equal(during.status, 'telemetry');
    assert.deepEqual(during.facts, []);
    assert.equal(calls, 2);

    // Without a key there is nothing to lend and nothing is called.
    resolvable = false;
    reg.billingFactsCache.clear();
    assert.deepEqual((await reg.getQuota({ provider: 'openai', model: 'gpt-x', reason: 'manual' })).snapshot.facts, []);
    assert.equal(calls, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('A configured billing add-on lends its real lines to a provider snapshot, end to end', async () => {
  const dir = await makeTempDir('dqs-billing-e2e-');
  try {
    const store = new SettingsStore({ filePath: path.join(dir, 'settings.json') });
    await store.update({ localCliAutoDiscovery: false });
    const seen = [];
    const reg = new QuotaRegistryService({
      settingsStore: store,
      env: { OPENAI_ADMIN_KEY: 'sk-admin-test' },
      fetchImpl: async (url) => {
        seen.push(String(url));
        if (String(url).includes('/v1/organization/costs')) {
          return apiRes({ object: 'page', data: [{ start_time: 1, end_time: 2, results: [{ amount: { value: 1.5, currency: 'USD' }, line_item: 'gpt-5' }] }], has_more: false });
        }
        if (String(url).includes('/v1/organization/usage/completions')) {
          return apiRes({ object: 'page', data: [{ start_time: 1, end_time: 2, results: [{ input_tokens: 1000, input_cached_tokens: 200, output_tokens: 500, num_model_requests: 20, model: 'gpt-5' }] }], has_more: false });
        }
        return apiRes({ error: { message: 'not found' } }, 404); // no spend limit set
      },
    });
    reg.registerAdapter({
      id: 'dsh:openai', name: 'OpenAI',
      match: ({ providerId }) => (providerId === 'openai' ? 100 : 0),
      fetch: async () => ({ adapterId: 'dsh:openai', adapterName: 'OpenAI', status: 'telemetry', windows: [], facts: [], fetchedAt: Date.now() }),
    });

    const snap = (await reg.getQuota({ provider: 'openai', model: 'gpt-5', reason: 'manual' })).snapshot;
    assert.equal(snap.status, 'telemetry', "the provider keeps showing its local usage");
    const labels = snap.facts.map((f) => f.label);
    assert.ok(labels.includes('近 7 天费用'), `the cost line: ${JSON.stringify(labels)}`);
    assert.ok(labels.includes('近 7 天 Completions 用量'), `the usage line: ${JSON.stringify(labels)}`);
    assert.ok(seen.length >= 2 && seen.every((u) => u.startsWith('https://api.openai.com/v1/organization/')), 'the Admin Key is only ever sent to the OpenAI organization API');
    assert.ok(seen.every((u) => !u.includes('sk-admin-test')), 'the key travels in a header, never in a URL');

    // All six add-ons are listed for the settings page; only the keyed one is ready.
    const addons = (await reg.listAdapters()).adapters.filter((a) => a.billingAddon);
    assert.deepEqual(addons.map((a) => a.id).sort(), ['anthropic-billing', 'copilot-billing', 'kimi-billing', 'minimax-billing', 'openai-billing', 'xai-billing']);
    assert.deepEqual(addons.filter((a) => a.hasCredential).map((a) => a.id), ['openai-billing']);
    for (const addon of addons) assert.equal(typeof reg.getAdapterById(addon.id).fetchFacts, 'function');

    // Named on its own, the add-on shows just its lines.
    const own = (await reg.getQuota({ provider: 'openai', model: 'gpt-5', adapterId: 'openai-billing', reason: 'manual' })).snapshot;
    assert.equal(own.adapterId, 'openai-billing');
    assert.ok(own.facts.length >= 2 && own.windows.length === 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('The quota card renders detail lines and the peak-hour line the host attaches to a snapshot', async () => {
  const client = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8');
  assert.match(client, /Array\.isArray\(snapshot\.facts\) && snapshot\.facts\.length > 0\s+\? h\('div', \{ className: 'dqs-pop-grid dqs-pop-facts' \}/, 'facts become label/value rows of the card');
  // A billing add-on lends its lines to a local-usage snapshot as well: those must render too.
  assert.match(client, /\(snapshot\?\.status === 'ok' \|\| snapshot\?\.status === 'telemetry'\) && Array\.isArray\(snapshot\.facts\)/, 'a telemetry snapshot shows its detail lines');
  assert.match(client, /zhFlag \? f\.label : \(f\.labelEn \|\| f\.label\)/, 'each line is bilingual');
  assert.match(client, /f\.tone \? `dqs-tier-\$\{f\.tone\} ` : ''/, 'a line may be coloured');
  assert.match(client, /snapshot\?\.peak\s+\? h\('div', \{\s+className: `dqs-peak-banner\$\{snapshot\.peak\.active \? ' dqs-peak-on' : ''\}`/, 'the peak-hour line is highlighted only while it is peak');
  assert.match(client, /zhFlag \? snapshot\.peak\.text : snapshot\.peak\.textEn/, 'the peak line is bilingual');
  for (const key of ['pop.peakActive', 'pop.peakIdle']) {
    assert.equal((client.match(new RegExp(`'${key}':`, 'g')) || []).length, 2, `${key} exists in both dictionaries`);
  }
  assert.match(client, /\.dqs-pop-facts \.dqs-pop-val\{font-size:12px\}/, 'detail rows are styled');
  assert.match(client, /\.dqs-peak-on \.dqs-peak-pill\{color:var\(--dsw-alias-state-warn-primary\)\}/, 'the peak pill turns amber at peak');
  // The peak state is computed on the host, never on the client: no second clock to keep in sync.
  assert.doesNotMatch(client, /peakStatusFor|beijingClock|STATUTORY_HOLIDAYS/, 'the rules live in src/host/peak-hours.js only');
});
