import test from 'node:test';
import assert from 'node:assert/strict';
import {
  geminiAdapter,
  kimiAdapter,
  minimaxAdapter,
  ollamaCloudAdapter,
  openrouterAdapter,
  opencodeAdapter,
  stepfunAdapter,
} from '../src/host/adapters/builtin-providers.js';

// Facts each provider adapter adds to an `ok` snapshot. Every request goes to a fake fetch
// (keyed by exact URL) and the clock is pinned, so nothing here touches the network or the wall clock.
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const DAY = 86_400_000;

const jsonRes = (body, status = 200, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  text: async () => JSON.stringify(body),
});
const notFound = () => jsonRes({ error: 'unexpected' }, 404);
const rateLimited = () => jsonRes({ error: 'Too many requests' }, 429, { 'retry-after': '30' });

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

/** The runtime shape the registry hands an adapter, with a pinned clock. */
const runtimeOf = (fetchImpl, env = {}) => ({ fetchImpl, now: () => NOW, settings: {}, env });

// The adapters stamp instants in the host's local time; computing the expectation the same way
// keeps these tests independent of the machine's time zone.
const localStamp = (ms) => {
  const d = new Date(ms);
  const pad2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

/* ============================================================================
 * OpenRouter
 * ========================================================================== */
const OPENROUTER_KEY = 'https://openrouter.ai/api/v1/key';
const OPENROUTER_CREDITS = 'https://openrouter.ai/api/v1/credits';
const MEMBER_BUDGET = {
  budget_id: null, guardrail_id: 'gd-1', scope: 'member', limit_usd: 50, spend_usd: 32.5, remaining_usd: 17.5,
  reset_interval: 'weekly', resets_at: '2026-12-28T00:00:00.000Z', include_byok: false,
};

async function openrouterSnapshot(routes) {
  const net = fakeFetch(routes);
  const runtime = runtimeOf(net.fetchImpl, { OPENROUTER_API_KEY: 'sk-or-v1-test' });
  const source = await openrouterAdapter.resolveSource(runtime, { matchCtx: { providerId: 'openrouter' } });
  return { ...(await openrouterAdapter.fetch(runtime, source)), net };
}

test('OpenRouter lists budget layers, BYOK spend, the key expiry and credit grants as facts', async () => {
  const snap = await openrouterSnapshot({
    [OPENROUTER_KEY]: { data: {
      label: 'sk-or-v1-test', limit: 100, limit_remaining: 74.5, limit_reset: 'monthly', usage: 25.5,
      is_management_key: true, is_provisioning_key: false, is_free_tier: false, include_byok_in_limit: false,
      budgets: [
        MEMBER_BUDGET,
        // A layer with no interval is a lifetime budget; a negative remainder is the state that rejects requests.
        { budget_id: 'ws-1', guardrail_id: null, scope: 'workspace', limit_usd: 200, spend_usd: 205, remaining_usd: -5, reset_interval: null, resets_at: null, include_byok: false },
        // The key's own limit is already the keyLimit window and must not be repeated as a fact.
        { budget_id: null, guardrail_id: null, scope: 'key_limit', limit_usd: 100, spend_usd: 25.5, remaining_usd: 74.5, reset_interval: 'monthly', resets_at: '2027-01-01T00:00:00.000Z', include_byok: false },
      ],
      effective_budget: MEMBER_BUDGET,
      byok_usage: 17.38, byok_usage_daily: 0, byok_usage_weekly: 17.38, byok_usage_monthly: 17.38,
      expires_at: '2027-12-31T23:59:59Z',
    } },
    [OPENROUTER_CREDITS]: { data: { total_credits: 100.5, total_usage: 25.75, grant_credits: 250, grant_usage: 102.43 } },
  });
  assert.equal(snap.status, 'ok');
  assert.equal(snap.balance.amount, 74.75, 'the balance is still the account credits');
  const reset = localStamp(Date.parse('2026-12-28T00:00:00.000Z'));
  assert.deepEqual(snap.facts, [
    { label: '成员预算', labelEn: 'Member budget', value: '已用 $32.50 / $50.00', valueEn: '$32.50 used of $50.00', sub: `剩余 $17.50 · 每周重置 ${reset}`, subEn: `$17.50 left · weekly reset ${reset}` },
    { label: '工作区预算', labelEn: 'Workspace budget', value: '已用 $205.00 / $200.00', valueEn: '$205.00 used of $200.00', sub: '剩余 $-5.00 · 不重置', subEn: '$-5.00 left · never resets', tone: 'high' },
    { label: 'BYOK 累计用量', labelEn: 'BYOK usage', value: '$17.38', sub: '本周 $17.38 · 本月 $17.38 · 不计入 Key 限额', subEn: 'this week $17.38 · this month $17.38 · outside the key limit' },
    { label: 'Key 到期时间', labelEn: 'Key expires', value: localStamp(Date.parse('2027-12-31T23:59:59Z')) },
    { label: '授予额度', labelEn: 'Credit grants', value: '已用 $102.43 / $250.00', valueEn: '$102.43 used of $250.00', sub: '剩余 $147.57', subEn: '$147.57 left' },
  ]);
  assert.deepEqual(snap.net.urls(), [OPENROUTER_KEY, OPENROUTER_CREDITS]);
});

test('OpenRouter falls back to effective_budget alone and prints nothing for values the service omits', async () => {
  const snap = await openrouterSnapshot({
    [OPENROUTER_KEY]: { data: {
      label: 'sk-or-v1-test', limit: null, limit_remaining: null, limit_reset: null, usage: 3.25,
      is_management_key: false, is_provisioning_key: false, is_free_tier: true, include_byok_in_limit: false,
      budgets: [],
      effective_budget: { scope: 'api_key', limit_usd: 10, spend_usd: 10, remaining_usd: 0, reset_interval: 'daily', resets_at: '2026-12-22T00:00:00.000Z' },
      byok_usage: 0, expires_at: null,
    } },
  });
  assert.equal(snap.status, 'ok');
  const reset = localStamp(Date.parse('2026-12-22T00:00:00.000Z'));
  // No BYOK line for a zero total, no expiry for null, and no grant line without /credits.
  assert.deepEqual(snap.facts, [
    { label: 'Key 护栏预算', labelEn: 'Key guardrail budget', value: '已用 $10.00 / $10.00', valueEn: '$10.00 used of $10.00', sub: `剩余 $0.00 · 每日重置 ${reset}`, subEn: `$0.00 left · daily reset ${reset}`, tone: 'high' },
  ]);
  assert.deepEqual(snap.net.urls(), [OPENROUTER_KEY], 'a normal key never triggers /credits');
});

test('OpenRouter keeps the facts from /key when the optional /credits call is rate-limited', async () => {
  const snap = await openrouterSnapshot({
    [OPENROUTER_KEY]: { data: {
      limit: 100, limit_remaining: 74.5, limit_reset: 'monthly', usage: 25.5, is_management_key: true,
      budgets: [], effective_budget: MEMBER_BUDGET, byok_usage: 2, expires_at: '2027-01-15T00:00:00Z',
    } },
    [OPENROUTER_CREDITS]: rateLimited,
  });
  assert.equal(snap.status, 'ok', 'a 429 on the optional request is not an error state');
  assert.equal(snap.balance.amount, 74.5, 'the key limit stands in for the missing account credits');
  assert.deepEqual(snap.facts.map((f) => f.label), ['成员预算', 'BYOK 累计用量', 'Key 到期时间']);
  assert.equal(snap.facts[1].value, '$2.00');
  assert.equal(snap.facts[1].sub, '', 'no BYOK window and no limit rule were reported, so nothing is made up');
});

/* ============================================================================
 * Gemini
 * ========================================================================== */
const GEMINI_LOAD = 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist';
const GEMINI_QUOTA = 'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota';
const GEMINI_BUCKETS = { buckets: [{ modelId: 'gemini-2.5-pro', remainingFraction: 0.72, resetTime: '2026-12-22T08:00:00Z' }] };

async function geminiSnapshot(loadRoute) {
  const net = fakeFetch({ [GEMINI_LOAD]: loadRoute, [GEMINI_QUOTA]: GEMINI_BUCKETS });
  const runtime = runtimeOf(net.fetchImpl, { GEMINI_OAUTH_TOKEN: 'ya29.test-oauth' });
  const source = await geminiAdapter.resolveSource(runtime, { matchCtx: { providerId: 'google' } });
  return { ...(await geminiAdapter.fetch(runtime, source, { matchCtx: { providerId: 'google' } })), net };
}

test('Gemini lists AI credits and up to two blocked tiers from loadCodeAssist', async () => {
  const snap = await geminiSnapshot({
    currentTier: { id: 'standard-tier', name: 'Gemini Code Assist Standard' },
    paidTier: { id: 'standard-tier', name: 'Gemini Code Assist Standard', availableCredits: [{ creditType: 'GOOGLE_ONE_AI', creditAmount: '1000' }] },
    ineligibleTiers: [
      { tierId: 'free-tier', tierName: 'Free', reasonCode: 'DASHER_USER', reasonMessage: 'Googler accounts use the internal tier.' },
      { tierId: 'legacy-tier', tierName: 'Legacy', reasonCode: 'INELIGIBLE_ACCOUNT', reasonMessage: 'This account is not   eligible.' },
      { tierId: 'extra-tier', tierName: 'Extra', reasonCode: 'UNKNOWN', reasonMessage: 'A third reason that must not be listed.' },
    ],
    cloudaicompanionProject: 'daily-wing-uses-abc',
  });
  assert.equal(snap.status, 'ok');
  assert.equal(snap.plan.tierLabel, 'Gemini Code Assist Standard', 'the current tier stays in the plan header');
  assert.deepEqual(snap.facts, [
    { label: 'Google One AI 点数', labelEn: 'Google One AI credits', value: '1000' },
    { label: '档位「Free」不可用', labelEn: 'Free tier unavailable', value: 'Googler accounts use the internal tier.', sub: 'DASHER_USER', subEn: 'DASHER_USER' },
    { label: '档位「Legacy」不可用', labelEn: 'Legacy tier unavailable', value: 'This account is not eligible.', sub: 'INELIGIBLE_ACCOUNT', subEn: 'INELIGIBLE_ACCOUNT' },
  ]);
  // The tier is already shown as the plan badge, so it is not repeated as a fact.
  assert.equal(snap.facts.some((f) => f.value === 'Gemini Code Assist Standard'), false);
});

test('Gemini sums credits per type from the current tier first and names other types by their own name', async () => {
  const snap = await geminiSnapshot({
    currentTier: { id: 'standard-tier', name: 'Standard', availableCredits: [
      { creditType: 'GOOGLE_ONE_AI', creditAmount: '600' },
      { creditType: 'GOOGLE_ONE_AI', creditAmount: '400' },
      { creditType: 'CREDIT_TYPE_UNSPECIFIED', creditAmount: '5' },
      { creditType: 'BROKEN', creditAmount: 'not-a-number' },
    ] },
    // The paid tier describes the same account: its Google One credits are not added again.
    paidTier: { id: 'standard-tier', name: 'Standard', availableCredits: [
      { creditType: 'GOOGLE_ONE_AI', creditAmount: '9999' },
      { creditType: 'PROMO', creditAmount: '7' },
    ] },
  });
  assert.deepEqual(snap.facts, [
    { label: 'Google One AI 点数', labelEn: 'Google One AI credits', value: '1000' },
    { label: 'CREDIT_TYPE_UNSPECIFIED', labelEn: 'CREDIT_TYPE_UNSPECIFIED', value: '5' },
    { label: 'PROMO', labelEn: 'PROMO', value: '7' },
  ]);
});

test('Gemini keeps its windows and adds no fact when loadCodeAssist fails', async () => {
  for (const loadRoute of [() => jsonRes({ error: 'backend down' }, 500), () => notFound(), '{not-json']) {
    const net = fakeFetch({
      [GEMINI_LOAD]: typeof loadRoute === 'string' ? { ok: true, status: 200, headers: new Headers(), text: async () => loadRoute } : loadRoute,
      [GEMINI_QUOTA]: GEMINI_BUCKETS,
    });
    const runtime = runtimeOf(net.fetchImpl, { GEMINI_OAUTH_TOKEN: 'ya29.test-oauth' });
    const source = await geminiAdapter.resolveSource(runtime, { matchCtx: { providerId: 'google' } });
    const snap = await geminiAdapter.fetch(runtime, source, { matchCtx: { providerId: 'google' } });
    assert.equal(snap.status, 'ok');
    assert.equal(snap.windows[0].remainingPercent, 72, 'the quota buckets do not depend on loadCodeAssist');
    assert.deepEqual(snap.facts, []);
  }
});

/* ============================================================================
 * StepFun
 * ========================================================================== */
const STEPFUN_USAGE = 'https://api.stepfun.com/step_plan/v1/usage';
const STEPFUN_ACCOUNTS = 'https://api.stepfun.com/v1/accounts';

async function stepfunSnapshot(usageBody, accountsBody) {
  const net = fakeFetch({ [STEPFUN_USAGE]: usageBody, [STEPFUN_ACCOUNTS]: accountsBody ?? (() => notFound()) });
  const runtime = runtimeOf(net.fetchImpl, { STEPFUN_API_KEY: 'sk-step-test' });
  const source = await stepfunAdapter.resolveSource(runtime, { matchCtx: { providerId: 'stepfun' } });
  return { ...(await stepfunAdapter.fetch(runtime, source, { matchCtx: { providerId: 'stepfun' } })), net };
}

test('StepFun reports whether the plan may be called now, in red with the reason when it may not', async () => {
  const plan = { state: 'known', family: 'token', name: 'Token-Plus-月付', subscription: { id: '123456', expires_at_ms: NOW + 20 * DAY } };
  const bucket = { type: 'subscription', total: '1600000000', remaining: '800000000', used_percent: 50, expires_at_ms: NOW + 20 * DAY };

  const allowed = await stepfunSnapshot({ plan, quota: { state: 'known', allowed: true, reason: null, windows: [], credit_buckets: [bucket] } });
  assert.equal(allowed.status, 'ok');
  assert.deepEqual(allowed.facts, [{ label: '当前可调用', labelEn: 'Can call now', value: '是', valueEn: 'yes' }]);
  // The plan name and expiry were already part of the plan header and are not repeated as facts.
  assert.equal(allowed.plan.productName, 'Token-Plus-月付');
  assert.equal(allowed.plan.validEnd, '2027-01-10');

  const blocked = await stepfunSnapshot({ plan, quota: { state: 'known', allowed: false, reason: 'subscription expired', windows: [], credit_buckets: [bucket] } });
  assert.equal(blocked.status, 'ok');
  assert.deepEqual(blocked.facts, [{
    label: '当前可调用', labelEn: 'Can call now', value: '否', valueEn: 'no', sub: 'subscription expired', subEn: 'subscription expired', tone: 'high',
  }]);

  const unknown = await stepfunSnapshot({ plan, quota: { state: 'unknown', windows: [], credit_buckets: [bucket] } });
  assert.deepEqual(unknown.facts, [], 'no `allowed` flag, no line');
});

test('StepFun adds no call fact to the pay-as-you-go fallback a key without a plan ends up in', async () => {
  const snap = await stepfunSnapshot(
    { plan: { state: 'unknown' }, quota: { state: 'known', allowed: false, windows: [], credit_buckets: [] } },
    { balance: 12.5, cash_balance: 10, voucher_balance: 2.5 },
  );
  assert.equal(snap.status, 'ok');
  assert.equal(snap.kind, 'balance');
  assert.equal(snap.balance.amount, 12.5);
  // A pay-as-you-go key still calls pay-as-you-go models, so a red "may not call" line would mislead.
  assert.deepEqual(snap.facts, []);
});

/* ============================================================================
 * MiniMax
 * ========================================================================== */
const MINIMAX_CODING = 'https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains';
const MINIMAX_PERCENT = 'https://api.minimaxi.com/backend/account/token_plan/remains_percent';
const MINIMAX_PERCENT_CN = 'https://api.minimax.cn/backend/account/token_plan/remains_percent';
const MATCH_M25 = { matchCtx: { providerId: 'minimax-cn', modelId: 'MiniMax-M2.5' } };
// Count shape of the primary endpoint: no reset time and no window status at all.
const MINIMAX_CODING_BODY = {
  base_resp: { status_code: 0, status_msg: 'success' },
  model_remains: [{ model_name: 'MiniMax-M2.5', current_interval_total_count: 2000, current_interval_usage_count: 500 }],
};
const percentBody = (row) => ({ model_remains: [{ model_name: 'general', ...row }], base_resp: { status_code: 0, status_msg: 'success' } });

async function minimaxSnapshot(routes, matchCtx = MATCH_M25.matchCtx) {
  const net = fakeFetch({ [MINIMAX_CODING]: MINIMAX_CODING_BODY, ...routes });
  const runtime = runtimeOf(net.fetchImpl, { MINIMAX_CN_API_KEY: 'sk-mm-test' });
  const source = await minimaxAdapter.resolveSource(runtime, { matchCtx });
  return { ...(await minimaxAdapter.fetch(runtime, source, { matchCtx })), net };
}

test('MiniMax fills a missing reset time and flags an exhausted window from remains_percent', async () => {
  const snap = await minimaxSnapshot({
    [MINIMAX_PERCENT]: percentBody({
      current_interval_used_percent: '75%', current_interval_total_percent: '100%', current_interval_status: 1,
      end_time: NOW + 3_600_000, remains_time: 3_600_000,
      current_weekly_used_percent: '100%', current_weekly_total_percent: '100%', current_weekly_status: 2,
      weekly_end_time: NOW + DAY, weekly_remains_time: DAY,
    }),
  });
  assert.equal(snap.status, 'ok');
  assert.deepEqual(snap.windows.map((w) => [w.usedPercent, w.used, w.remaining]), [[75, 1500, 500]], 'the percentages come from the primary endpoint');
  assert.equal(snap.windows[0].resetsAt, NOW + 3_600_000, 'the reset time the count shape omits is filled in');
  // An exhausted weekly pool is exactly the case in which the count shape draws no weekly window at all.
  const reset = localStamp(NOW + DAY);
  assert.deepEqual(snap.facts, [{
    label: '周窗口', labelEn: 'Weekly window', value: '额度已用尽', valueEn: 'Quota exhausted', sub: `${reset} 重置`, subEn: `resets ${reset}`, tone: 'high',
  }]);
  assert.equal(snap.net.urls().filter((u) => u.endsWith('/remains_percent')).length, 1, 'one supplement request per refresh');
});

test('MiniMax tries the other documented host when the primary CN host lacks remains_percent', async () => {
  const snap = await minimaxSnapshot({
    [MINIMAX_PERCENT]: () => notFound(),
    [MINIMAX_PERCENT_CN]: percentBody({
      current_interval_used_percent: '100%', current_interval_total_percent: '100%', current_interval_status: 2,
      end_time: NOW + 7_200_000, remains_time: 7_200_000, current_weekly_status: 3,
    }),
  });
  assert.deepEqual(snap.net.urls().filter((u) => u.endsWith('/remains_percent')), [MINIMAX_PERCENT, MINIMAX_PERCENT_CN]);
  assert.equal(snap.windows[0].resetsAt, NOW + 7_200_000);
  const reset = localStamp(NOW + 7_200_000);
  assert.deepEqual(snap.facts, [{
    label: '5 小时窗口', labelEn: '5-hour window', value: '额度已用尽', valueEn: 'Quota exhausted', sub: `${reset} 重置`, subEn: `resets ${reset}`, tone: 'high',
  }]);
});

test('MiniMax leaves the windows exactly as the primary endpoint reported them when remains_percent fails', async () => {
  const failures = [
    ['404 on every host', () => notFound()],
    ['429 with Retry-After', rateLimited],
    ['500', () => jsonRes({ error: 'server error' }, 500)],
    ['a business code', { model_remains: [], base_resp: { status_code: 1016, status_msg: 'invalid api key' } }],
    ['invalid JSON', { ok: true, status: 200, headers: new Headers(), text: async () => '<html>login</html>' }],
    ['no usable row', { model_remains: null, base_resp: { status_code: 0 } }],
  ];
  for (const [name, route] of failures) {
    const snap = await minimaxSnapshot({ [MINIMAX_PERCENT_CN]: () => notFound(), [MINIMAX_PERCENT]: route });
    assert.equal(snap.status, 'ok', name);
    assert.deepEqual(snap.windows.map((w) => [w.id, w.usedPercent, w.resetsAt]), [['fiveHour', 75, null]], `${name}: nothing is invented`);
    assert.deepEqual(snap.facts, [], name);
  }
  // A definitive answer such as 429 is not retried on the second host.
  const limited = await minimaxSnapshot({ [MINIMAX_PERCENT]: rateLimited, [MINIMAX_PERCENT_CN]: () => { throw new Error('must not be asked'); } });
  assert.deepEqual(limited.facts, []);
});

test('MiniMax never asks remains_percent for a key without a plan, and a cancelled supplement stays cancelled', async () => {
  const noPlan = fakeFetch({
    [MINIMAX_CODING]: { model_remains: null, base_resp: { status_code: 2062, status_msg: 'no active token plan subscription' } },
  });
  const runtime = runtimeOf(noPlan.fetchImpl, { MINIMAX_CN_API_KEY: 'sk-mm-payg' });
  const source = await minimaxAdapter.resolveSource(runtime, { matchCtx: MATCH_M25.matchCtx });
  const telemetry = await minimaxAdapter.fetch(runtime, source, MATCH_M25);
  assert.equal(telemetry.status, 'telemetry');
  assert.deepEqual(telemetry.facts, []);
  assert.deepEqual(noPlan.urls(), [MINIMAX_CODING], 'the account-level answer short-circuits before any supplement');

  const hanging = fakeFetch({ [MINIMAX_CODING]: MINIMAX_CODING_BODY, [MINIMAX_PERCENT]: hangUntilAborted });
  const hangingRuntime = runtimeOf(hanging.fetchImpl, { MINIMAX_CN_API_KEY: 'sk-mm-test' });
  const hangingSource = await minimaxAdapter.resolveSource(hangingRuntime, { matchCtx: MATCH_M25.matchCtx });
  const ac = new AbortController();
  const pending = minimaxAdapter.fetch(hangingRuntime, hangingSource, { ...MATCH_M25, signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(pending, (err) => err?.quotaCode === 'caller_aborted');
});

/* ============================================================================
 * Ollama Cloud
 * ========================================================================== */
const OLLAMA_BALANCE = 'https://ollama.com/api/balance';
const OLLAMA_USAGE = 'https://ollama.com/api/usage?range=30d&group_by=model';
const OLLAMA_PLAN = {
  included: { balance_usd: 72.5, allowance_usd: 100, period: { from: '2026-12-15T09:30:00Z', until: '2027-01-15T09:30:00Z' } },
  purchased: { balance_usd: 25 },
};
// One whole day of the `30d` range; the last bucket is the day so far.
const dayBucket = (date, usageUsd, requests, partial = false) => ({
  from: `${date}T00:00:00Z`,
  until: partial ? '2026-12-21T02:30:00Z' : new Date(Date.parse(`${date}T00:00:00Z`) + DAY).toISOString(),
  ...(partial ? { partial: true } : {}),
  request_count: requests,
  usage_usd: usageUsd,
  input_tokens: 1000,
  cached_input_tokens: 0,
  output_tokens: 100,
});
const OLLAMA_USAGE_BODY = {
  range: '30d', scope: 'self', granularity: 'day', group_by: 'model', from: '2026-11-21T00:00:00Z', until: '2026-12-21T02:30:00Z',
  totals: {
    request_count: 16, usage_usd: 0.0268, input_tokens: 116000, cached_input_tokens: 60000, output_tokens: 15000,
    groups: [
      { model: 'glm-5.3-flash', request_count: 12, usage_usd: 0.0132 },
      { model: 'glm-5.3', request_count: 2, usage_usd: 0.01 },
      { model: 'gpt-oss:120b', request_count: 2, usage_usd: 0.0036 },
      { model: 'fourth-model', request_count: 0, usage_usd: 0 },
    ],
    remainder: { request_count: 0, usage_usd: 0 },
  },
  buckets: [
    // Outside the last 7 days: counted in the 30-day total only.
    dayBucket('2026-12-01', 0.0078, 3),
    dayBucket('2026-12-13', 0.01, 4),
    // The seven whole days before today, then today so far: the span the `7d` range covers.
    dayBucket('2026-12-14', 0.001, 1),
    dayBucket('2026-12-15', 0.002, 2),
    dayBucket('2026-12-16', 0, 0),
    dayBucket('2026-12-17', 0.001, 1),
    dayBucket('2026-12-18', 0, 0),
    dayBucket('2026-12-19', 0, 0),
    dayBucket('2026-12-20', 0.002, 2),
    { ...dayBucket('2026-12-21', 0.003, 3, true), groups: [{ model: 'gpt-oss:120b', request_count: 3, usage_usd: 0.003 }] },
  ],
};

async function ollamaSnapshot(balanceBody, usageRoute) {
  const net = fakeFetch({ [OLLAMA_BALANCE]: balanceBody, [OLLAMA_USAGE]: usageRoute });
  const runtime = runtimeOf(net.fetchImpl, { OLLAMA_API_KEY: 'sk-ollama-test' });
  const source = await ollamaCloudAdapter.resolveSource(runtime, { matchCtx: { providerId: 'ollama' } });
  return { ...(await ollamaCloudAdapter.fetch(runtime, source)), net };
}

test('Ollama Cloud adds 30-day and 7-day spend and the three costliest models from one usage call', async () => {
  const snap = await ollamaSnapshot(OLLAMA_PLAN, OLLAMA_USAGE_BODY);
  assert.equal(snap.status, 'ok');
  assert.equal(snap.windows[0].usedPercent, 27.5, 'the plan windows still come from /api/balance');
  assert.deepEqual([snap.balance.amount, snap.balance.currency], [25, 'USD']);
  assert.deepEqual(snap.facts, [
    { label: '近 30 天花费', labelEn: 'Last 30 days', value: '$0.0268', valueEn: '$0.0268', sub: '16 次请求', subEn: '16 requests' },
    { label: '近 7 天花费', labelEn: 'Last 7 days', value: '$0.0090', valueEn: '$0.0090', sub: '9 次请求', subEn: '9 requests' },
    { label: '花费 Top 1', labelEn: 'Top 1 model', value: 'glm-5.3-flash', sub: '$0.0132 · 12 次请求', subEn: '$0.0132 · 12 requests' },
    { label: '花费 Top 2', labelEn: 'Top 2 model', value: 'glm-5.3', sub: '$0.0100 · 2 次请求', subEn: '$0.0100 · 2 requests' },
    { label: '花费 Top 3', labelEn: 'Top 3 model', value: 'gpt-oss:120b', sub: '$0.0036 · 2 次请求', subEn: '$0.0036 · 2 requests' },
  ]);
  assert.deepEqual(snap.net.urls(), [OLLAMA_BALANCE, OLLAMA_USAGE], 'exactly one usage call, for one range');
  assert.equal(snap.net.calls[1].init.headers.authorization, 'Bearer sk-ollama-test', 'the usage call reuses the balance key');
});

test('Ollama Cloud keeps the balance view when the usage call fails, is rate-limited or answers off-topic', async () => {
  // What /api/balance alone produces; every failed usage call must leave exactly this.
  const reference = await ollamaSnapshot(OLLAMA_PLAN, () => notFound());
  assert.equal(reference.windows.length, 1);
  assert.equal(reference.windows[0].usedPercent, 27.5);

  const failures = [
    ['429 with Retry-After', rateLimited],
    ['503', () => jsonRes({ error: 'usage reporting unavailable' }, 503)],
    ['404', () => notFound()],
    ['a balance-shaped body with no totals', OLLAMA_PLAN],
    ['invalid JSON', { ok: true, status: 200, headers: new Headers(), text: async () => 'not json' }],
  ];
  for (const [name, route] of failures) {
    const snap = await ollamaSnapshot(OLLAMA_PLAN, route);
    assert.equal(snap.status, 'ok', name);
    assert.deepEqual(snap.windows, reference.windows, `${name}: the plan windows are unchanged`);
    assert.deepEqual(snap.balance, reference.balance, `${name}: the purchased balance is unchanged`);
    assert.deepEqual(snap.facts, [], name);
  }
});

test('Ollama Cloud shows the usage facts next to a purchased-only balance and asks for nothing else', async () => {
  const snap = await ollamaSnapshot({ purchased: { balance_usd: 25 } }, {
    ...OLLAMA_USAGE_BODY,
    // A range that includes legacy plans ranks by requests and carries no cost.
    totals: { request_count: 5, groups: [{ model: 'legacy-model', request_count: 5 }, { model: 'empty' }] },
    buckets: [{ from: '2026-12-21T00:00:00Z', until: '2026-12-21T02:30:00Z', partial: true, request_count: 5 }],
  });
  assert.equal(snap.kind, 'balance');
  assert.equal(snap.balance.amount, 25);
  assert.deepEqual(snap.facts, [
    { label: '近 30 天花费', labelEn: 'Last 30 days', value: '5 次请求', valueEn: '5 requests', sub: '', subEn: '' },
    { label: '近 7 天花费', labelEn: 'Last 7 days', value: '5 次请求', valueEn: '5 requests', sub: '', subEn: '' },
    { label: '花费 Top 1', labelEn: 'Top 1 model', value: 'legacy-model', sub: '5 次请求', subEn: '5 requests' },
  ]);
  assert.equal(snap.net.urls().includes(OLLAMA_USAGE.replace('30d', '7d')), false, 'the 7-day figure is summed from the 30-day buckets');
});

/* ============================================================================
 * OpenCode
 * ========================================================================== */
const OPENCODE_USAGE = 'https://opencode.ai/inference/go/v1/usage';
const OPENCODE_ME = 'https://opencode.ai/console/api/v2/me';
const OPENCODE_USAGE_BODY = { usage: {
  rolling: { status: 'ok', percent: 30, resetsAt: '2026-12-21T15:00:00.000Z' },
  weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-28T00:00:00.000Z' },
  monthly: { status: 'ok', percent: 50, resetsAt: '2027-01-21T00:00:00.000Z' },
} };
const meBody = (expiresAt) => ({
  workspace: { id: 'org_1', name: 'Acme Inc.' },
  credential: { kind: 'service_key', service_account: { id: 'svcacct_1', name: 'CI Pipeline' }, key_id: 'sk_1', key_prefix: 'oc_sk_1a2b3c4d5e6f', expires_at: expiresAt },
  effective_role: 'admin',
  permissions: 'restricted',
  scopes: ['members:read'],
});

async function opencodeSnapshot(meRoute, { controller, abortAfterMs } = {}) {
  const net = fakeFetch({ [OPENCODE_USAGE]: OPENCODE_USAGE_BODY, [OPENCODE_ME]: meRoute });
  const runtime = runtimeOf(net.fetchImpl, { OPENCODE_API_KEY: 'oc_sk_test' });
  const source = await opencodeAdapter.resolveSource(runtime, { matchCtx: { providerId: 'opencode-go' } });
  const pending = opencodeAdapter.fetch(runtime, source, controller ? { signal: controller.signal } : {});
  if (abortAfterMs) {
    setTimeout(() => controller.abort(), abortAfterMs);
    return { rejected: await pending.then(() => null, (err) => err), net };
  }
  return { ...(await pending), net };
}

test('OpenCode adds the key expiry from the console credential view, coloured by how close it is', async () => {
  const soon = await opencodeSnapshot(meBody('2026-12-24T10:00:00.000Z'));
  assert.equal(soon.status, 'ok');
  assert.deepEqual(soon.windows.map((w) => w.usedPercent), [30, 100, 50], 'the usage meters are untouched');
  assert.deepEqual(soon.facts, [{ label: 'Key 到期时间', labelEn: 'Key expires', value: localStamp(Date.parse('2026-12-24T10:00:00.000Z')), tone: 'mid' }]);
  assert.deepEqual(soon.net.urls(), [OPENCODE_USAGE, OPENCODE_ME], 'the documented usage endpoint is asked first, the expiry is a follow-up');
  assert.equal(soon.net.calls[1].init.headers.authorization, 'Bearer oc_sk_test', 'the same key identifies the follow-up');

  const lapsed = await opencodeSnapshot(meBody('2026-12-01T00:00:00.000Z'));
  assert.equal(lapsed.facts[0].tone, 'high', 'an expired key is an error state');

  const distant = await opencodeSnapshot(meBody('2027-06-30T00:00:00.000Z'));
  assert.equal('tone' in distant.facts[0], false, 'a key with months left is not coloured');
});

test('OpenCode changes nothing when the key never expires or the credential view cannot be read', async () => {
  const cases = [
    ['no expiry', meBody(null)],
    ['404', () => notFound()],
    ['401', () => jsonRes({ error: 'unauthorized' }, 401)],
    ['429 with Retry-After', rateLimited],
    ['a body without a credential', { workspace: { id: 'org_1', name: 'Acme Inc.' }, scopes: [] }],
  ];
  for (const [name, route] of cases) {
    const snap = await opencodeSnapshot(route);
    assert.equal(snap.status, 'ok', name);
    assert.deepEqual(snap.windows.map((w) => [w.id, w.usedPercent]), [['fiveHour', 30], ['weekly', 100], ['monthly', 50]], name);
    assert.deepEqual(snap.facts, [], name);
  }
});

test('OpenCode keeps a cancelled expiry request cancelled instead of caching a snapshot', async () => {
  const ac = new AbortController();
  const { rejected } = await opencodeSnapshot(hangUntilAborted, { controller: ac, abortAfterMs: 20 });
  assert.equal(rejected?.quotaCode, 'caller_aborted');
});

/* ============================================================================
 * Kimi / Moonshot
 * ========================================================================== */
const kimiOrigin = (providerId) => (providerId === 'moonshotai' ? ['api.kimi.ai', 'api.moonshot.ai'] : ['api.kimi.com', 'api.moonshot.cn']);

async function kimiBalanceSnapshot(balance, providerId = 'moonshot') {
  const [kimi, moonshot] = kimiOrigin(providerId);
  const net = fakeFetch({
    // A pay-as-you-go key is rejected by the Kimi Code usage endpoint, which is what leads to the balance.
    [`https://${kimi}/coding/v1/usages`]: () => jsonRes({ error: 'unauthorized' }, 401),
    [`https://${moonshot}/v1/users/me/balance`]: balance,
  });
  const runtime = runtimeOf(net.fetchImpl, { MOONSHOT_API_KEY: 'sk-moon-test' });
  const source = await kimiAdapter.resolveSource(runtime, { matchCtx: { providerId } });
  return { ...(await kimiAdapter.fetch(runtime, source)), net };
}

test('Kimi flags a negative cash balance as arrears; only vouchers are left to spend', async () => {
  const snap = await kimiBalanceSnapshot({ code: 0, data: { available_balance: 46.58893, voucher_balance: 50, cash_balance: -3.41107 }, scode: '0x0', status: true });
  assert.equal(snap.status, 'ok');
  assert.equal(snap.kind, 'balance');
  assert.equal(snap.balance.amount, 46.59, 'the available balance is the vouchers, as the service defines it');
  assert.deepEqual(snap.facts, [{
    label: '欠费', labelEn: 'Arrears', value: '¥3.41',
    sub: '现金余额为负，可用余额仅剩代金券', subEn: 'Cash balance is negative; only vouchers are left to spend', tone: 'high',
  }]);

  const international = await kimiBalanceSnapshot({ data: { available_balance: 10, voucher_balance: 13.5, cash_balance: -3.5 } }, 'moonshotai');
  assert.equal(international.facts[0].value, '$3.50', 'the international wallet is in USD');
});

test('Kimi adds no arrears fact for a funded or an unmixed balance', async () => {
  for (const data of [{ available_balance: 49.58894, voucher_balance: 46.58893, cash_balance: 3.00001 }, { available_balance: 20, voucher_balance: 20 }]) {
    const snap = await kimiBalanceSnapshot({ code: 0, data, scode: '0x0', status: true });
    assert.equal(snap.status, 'ok');
    assert.deepEqual(snap.facts, []);
  }
});
