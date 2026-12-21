import test from 'node:test';
import assert from 'node:assert/strict';
import { BILLING_ORG_ADAPTERS } from '../src/host/billing-org.js';

// Every request goes to a fake fetch keyed by exact URL and the clock is pinned, so nothing here
// touches the network, the wall clock or a real credential. The response bodies follow the
// published examples of each API, with only the values made up.
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0); // 2026-12-21T12:00:00Z
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();

const jsonRes = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(),
  text: async () => JSON.stringify(body),
});
const notFound = () => jsonRes({ message: 'Not Found' }, 404);
const unauthorized = () => jsonRes({ message: 'Incorrect API key provided' }, 401);
const forbidden = () => jsonRes({ message: 'Resource not accessible by integration' }, 403);
const serverError = () => jsonRes({ error: 'backend down' }, 500);
const rateLimited = () => jsonRes({ message: 'Too many requests' }, 429, { 'retry-after': '30' });
/** A 200 whose body is not JSON: what a page too large to read looks like to fetchJson. */
const notJson = () => ({ ok: true, status: 200, headers: new Headers(), text: async () => '<html>truncated</html>' });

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
const runtimeOf = (fetchImpl, env = {}, settings = {}, now = () => NOW) => ({ fetchImpl, now, settings, env });

/** The mounting rule the registry applies: the lower-cased provider id and the adapter id are tested against `include`, and `excludeAdapters` vetoes a hit. */
function mountsOn(adapter, providerId, adapterId) {
  const texts = [String(providerId || '').toLowerCase(), adapterId].filter(Boolean);
  const included = adapter.families.include.some((pattern) => texts.some((text) => pattern.test(text)));
  return included && !adapter.families.excludeAdapters.includes(adapterId);
}

const openai = BILLING_ORG_ADAPTERS.find((adapter) => adapter.id === 'openai-billing');
const anthropic = BILLING_ORG_ADAPTERS.find((adapter) => adapter.id === 'anthropic-billing');
const copilot = BILLING_ORG_ADAPTERS.find((adapter) => adapter.id === 'copilot-billing');

/* ============================================================================
 * Contract shared by the three add-ons
 * ========================================================================== */
test('every billing add-on stays out of routing, names its own QUOTA_ credential and describes itself in both languages', () => {
  assert.deepEqual(BILLING_ORG_ADAPTERS.map((adapter) => adapter.id), ['openai-billing', 'anthropic-billing', 'copilot-billing']);
  for (const adapter of BILLING_ORG_ADAPTERS) {
    assert.equal(adapter.isBillingAddon, true);
    assert.equal(adapter.category, 'balance');
    assert.equal(adapter.tier, 'official');
    assert.match(adapter.credentialRef, /^QUOTA_[A-Z0-9_]+$/, 'the settings card keys its key input on this prefix');
    for (const field of ['name', 'shortName', 'description', 'descriptionEn', 'setupHintZh', 'setupHintEn']) {
      assert.equal(typeof adapter[field], 'string', `${adapter.id}.${field}`);
      assert.ok(adapter[field].trim().length > 0, `${adapter.id}.${field}`);
    }
    for (const method of ['match', 'resolveSource', 'detectSource', 'fetchFacts', 'fetch']) {
      assert.equal(typeof adapter[method], 'function', `${adapter.id}.${method}`);
    }
    // Even the provider it supplements is left to that provider's own adapter.
    assert.equal(adapter.match(), 0);
    for (const providerId of ['openai', 'anthropic', 'github-copilot', 'my-gpt-relay']) {
      assert.equal(adapter.match({ providerId, modelId: 'gpt-4o' }), 0, `${adapter.id} must not route ${providerId}`);
    }
  }
});

test('the families match the provider id or the adapter id, and the exclusions veto the subscription adapters', () => {
  // OpenAI: API platform usage only. A ChatGPT provider served by the codex adapter is out, even under a relay's own name.
  assert.equal(mountsOn(openai, 'openai', 'dsh-openai'), true);
  assert.equal(mountsOn(openai, 'my-gpt-relay', 'newapi_relay'), true, 'matched through the provider id');
  assert.equal(mountsOn(openai, 'azure-relay', 'gpt-4o-mini'), true, 'matched through the adapter id');
  assert.equal(mountsOn(openai, 'chatgpt', 'codex'), false);
  assert.equal(mountsOn(openai, 'openai', 'codex'), false);
  assert.equal(mountsOn(openai, 'deepseek', 'deepseek'), false);
  assert.equal(mountsOn(openai, '', ''), false);

  // Anthropic: Console organizations only. The claude adapter's windows belong to a claude.ai subscription.
  assert.equal(mountsOn(anthropic, 'anthropic', 'dsh-anthropic'), true);
  assert.equal(mountsOn(anthropic, 'claude-console', 'newapi_relay'), true);
  assert.equal(mountsOn(anthropic, 'bedrock', 'claude'), false, 'vetoed by the adapter id');
  assert.equal(mountsOn(anthropic, 'claude', 'claude'), false);
  assert.equal(mountsOn(anthropic, 'openai', 'openai'), false);

  // Copilot: nothing excluded, the add-on complements the copilot adapter's own rows.
  assert.equal(mountsOn(copilot, 'github-copilot', 'copilot'), true);
  assert.equal(mountsOn(copilot, 'github-copilot', 'dsh-github-copilot'), true);
  assert.equal(mountsOn(copilot, 'openai', 'openai'), false);
});

/* ============================================================================
 * OpenAI API platform (Admin Key)
 * ========================================================================== */
const START_SEC = (NOW - 7 * DAY) / 1000;
const END_SEC = NOW / 1000;
const costsUrl = (middle) => `https://api.openai.com/v1/organization/costs?start_time=${START_SEC}&end_time=${END_SEC}&bucket_width=1d&${middle}limit=31`;
const OPENAI_COSTS = costsUrl('group_by=line_item&');
const OPENAI_COSTS_PAGE_2 = `${OPENAI_COSTS}&page=page_AAA`;
const OPENAI_COSTS_TOTAL = costsUrl('');
const OPENAI_USAGE = `https://api.openai.com/v1/organization/usage/completions?start_time=${START_SEC}&end_time=${END_SEC}&bucket_width=1d&limit=31`;
const OPENAI_SPEND_LIMIT = 'https://api.openai.com/v1/organization/spend_limit';

const costResult = (value, lineItem, model = null, currency = 'usd') => ({
  object: 'organization.costs.result',
  amount: { value, currency },
  list_amount: { value: value * 1.2, currency },
  line_item: lineItem, model, token_type: null, model_family: null, api_source: null, completion_window: null, project_id: null,
});
const bucket = (startTime, results) => ({ object: 'bucket', start_time: startTime, end_time: startTime + 86400, results });
const OPENAI_COSTS_PAGES = [
  { object: 'page', has_more: true, next_page: 'page_AAA', data: [
    bucket(START_SEC, [
      costResult(3.5, 'gpt-5.2, input_tokens', 'gpt-5.2'),
      // No `model` on this one: the line item alone names it.
      costResult(1.25, 'gpt-4.1-mini, output_tokens'),
      // A charge that names no model lowers the total and is ranked nowhere.
      costResult(-0.05, 'Batch API Discount'),
    ]),
    bucket(START_SEC + 86400, [costResult(6.8, 'gpt-5.2, output_tokens', 'gpt-5.2')]),
  ] },
  { object: 'page', has_more: false, next_page: null, data: [
    bucket(START_SEC + 2 * 86400, [costResult(0.84, 'gpt-4.1-mini, input_tokens')]),
  ] },
];
const usageResult = (fields) => ({
  object: 'organization.usage.completions.result',
  input_tokens: 0, input_cached_tokens: 0, input_cache_write_tokens: 0, input_uncached_tokens: 0, output_tokens: 0,
  input_text_tokens: 0, output_text_tokens: 0, input_audio_tokens: 0, output_audio_tokens: 0, num_model_requests: 0,
  project_id: null, user_id: null, api_key_id: null, model: null, batch: null, service_tier: null,
  ...fields,
});
const OPENAI_USAGE_BODY = { object: 'page', has_more: false, next_page: null, data: [
  bucket(START_SEC, [usageResult({ input_tokens: 1000000, input_cached_tokens: 400000, output_tokens: 100000, num_model_requests: 2100 })]),
  bucket(START_SEC + 86400, [usageResult({ input_tokens: 236000, output_tokens: 356700, num_model_requests: 1234 })]),
] };
const OPENAI_SPEND_LIMIT_BODY = {
  object: 'organization.spend_limit', threshold_amount: 10000, currency: 'USD', interval: 'month',
  enforcement: { status: 'enforcing' }, notification_channel: { type: 'email', recipients: ['owner@example.com'] },
};
const OPENAI_ROUTES = {
  [OPENAI_COSTS]: OPENAI_COSTS_PAGES[0],
  [OPENAI_COSTS_PAGE_2]: OPENAI_COSTS_PAGES[1],
  [OPENAI_USAGE]: OPENAI_USAGE_BODY,
  [OPENAI_SPEND_LIMIT]: OPENAI_SPEND_LIMIT_BODY,
};
const OPENAI_COST_FACTS = [
  { label: '近 7 天费用', labelEn: 'Last 7 days cost', value: '$12.34' },
  { label: '花费最高模型', labelEn: 'Top model by cost', value: 'gpt-5.2', sub: '$10.30 · 占总费用 83.5%', subEn: '$10.30 · 83.5% of cost' },
];
const OPENAI_USAGE_FACT = {
  label: '近 7 天 Completions 用量', labelEn: 'Last 7 days completions usage',
  value: '输入 1.24M · 输出 456.7K tokens', valueEn: '1.24M in · 456.7K out tokens',
  sub: '其中缓存 400K · 3334 次请求', subEn: '400K cached · 3334 requests',
};
const OPENAI_SPEND_LIMIT_FACT = {
  label: '消费上限', labelEn: 'Spend limit', value: '$100.00 / 月', valueEn: '$100.00 / month',
  sub: '生效中，超限请求将被拦截', subEn: 'enforcing: requests over the limit are blocked',
};

async function openaiRun(routes, { settings = {}, env = { OPENAI_ADMIN_KEY: 'sk-admin-test' } } = {}) {
  const net = fakeFetch(routes);
  const runtime = runtimeOf(net.fetchImpl, env, settings);
  const source = await openai.resolveSource(runtime);
  return { facts: await openai.fetchFacts(runtime, source), net, runtime, source };
}

test('OpenAI lists the cost, the costliest model, the completions usage and the spend limit of the last seven days', async () => {
  const { facts, net } = await openaiRun(OPENAI_ROUTES);
  assert.deepEqual(facts, [...OPENAI_COST_FACTS, OPENAI_USAGE_FACT, OPENAI_SPEND_LIMIT_FACT]);
  // Both cost pages are read; the other reports answer in one page.
  assert.deepEqual(net.urls(), [OPENAI_COSTS, OPENAI_COSTS_PAGE_2, OPENAI_USAGE, OPENAI_SPEND_LIMIT]);
  const range = new URL(OPENAI_USAGE).searchParams;
  assert.deepEqual(
    [range.get('start_time'), range.get('end_time'), range.get('bucket_width'), range.get('limit')],
    [String(START_SEC), String(END_SEC), '1d', '31'],
    'start_time is Unix seconds seven days back, end_time is now',
  );
  assert.equal(range.has('group_by'), false, 'usage is read as totals, not per model');
  assert.equal(new URL(OPENAI_COSTS).searchParams.get('group_by'), 'line_item', 'costs group by line item: the endpoint has no model group');
  assert.ok(net.calls.every((call) => call.init.headers.authorization === 'Bearer sk-admin-test'), 'every call carries the Admin Key');
  const shown = JSON.stringify(facts);
  assert.equal(shown.includes('sk-admin-test'), false, 'the key is never a row');
  assert.equal(shown.includes('example.com'), false, 'nor is any other identifier from the responses');
});

test('OpenAI lists each currency of the costs on its own line and ranks the models within the largest one', async () => {
  const { facts } = await openaiRun({
    ...OPENAI_ROUTES,
    [OPENAI_COSTS_PAGE_2]: { object: 'page', has_more: false, next_page: null, data: [
      bucket(START_SEC + 2 * 86400, [costResult(0.84, 'gpt-4.1-mini, input_tokens'), costResult(3.5, 'gpt-4o, input_tokens', 'gpt-4o', 'eur')]),
    ] },
  });
  assert.deepEqual(facts.slice(0, 3), [
    { label: '近 7 天费用', labelEn: 'Last 7 days cost', value: '$12.34' },
    { label: '近 7 天费用（EUR）', labelEn: 'Last 7 days cost (EUR)', value: '3.50 EUR' },
    { label: '花费最高模型', labelEn: 'Top model by cost', value: 'gpt-5.2', sub: '$10.30 · 占总费用 83.5%', subEn: '$10.30 · 83.5% of cost' },
  ]);
});

test('OpenAI falls back to the plain cost totals when the per-line-item report cannot be read', async () => {
  const totals = { object: 'page', has_more: false, next_page: null, data: [
    bucket(START_SEC, [costResult(11.5, null)]),
    bucket(START_SEC + 86400, [costResult(0.84, null)]),
  ] };
  const { facts, net } = await openaiRun({ ...OPENAI_ROUTES, [OPENAI_COSTS]: () => notJson(), [OPENAI_COSTS_TOTAL]: totals });
  assert.deepEqual(net.urls().slice(0, 2), [OPENAI_COSTS, OPENAI_COSTS_TOTAL]);
  assert.equal(new URL(OPENAI_COSTS_TOTAL).searchParams.has('group_by'), false);
  assert.deepEqual(facts, [{ label: '近 7 天费用', labelEn: 'Last 7 days cost', value: '$12.34' }, OPENAI_USAGE_FACT, OPENAI_SPEND_LIMIT_FACT]);
});

test('OpenAI leaves the share out when a discount has cancelled most of the cost', async () => {
  const { facts } = await openaiRun({
    ...OPENAI_ROUTES,
    [OPENAI_COSTS]: { object: 'page', has_more: false, next_page: null, data: [
      bucket(START_SEC, [costResult(3.5, 'gpt-5.2, input_tokens', 'gpt-5.2'), costResult(-3.2, 'Batch API Discount')]),
    ] },
  });
  assert.deepEqual(facts.slice(0, 2), [
    { label: '近 7 天费用', labelEn: 'Last 7 days cost', value: '$0.30' },
    { label: '花费最高模型', labelEn: 'Top model by cost', value: 'gpt-5.2', sub: '$3.50', subEn: '$3.50' },
  ]);
});

test('OpenAI does not retry the detailed cost report for any other failure, and keeps the rows of the requests that succeeded', async () => {
  const failedCosts = await openaiRun({ ...OPENAI_ROUTES, [OPENAI_COSTS]: serverError });
  assert.deepEqual(failedCosts.net.urls(), [OPENAI_COSTS, OPENAI_USAGE, OPENAI_SPEND_LIMIT], 'no second costs call');
  assert.deepEqual(failedCosts.facts, [OPENAI_USAGE_FACT, OPENAI_SPEND_LIMIT_FACT]);

  // A report whose later page fails is dropped whole: a half-read total would under-count.
  const failedPage = await openaiRun({ ...OPENAI_ROUTES, [OPENAI_COSTS_PAGE_2]: serverError });
  assert.deepEqual(failedPage.net.urls(), [OPENAI_COSTS, OPENAI_COSTS_PAGE_2, OPENAI_USAGE, OPENAI_SPEND_LIMIT]);
  assert.deepEqual(failedPage.facts, [OPENAI_USAGE_FACT, OPENAI_SPEND_LIMIT_FACT]);

  const limitedUsage = await openaiRun({ ...OPENAI_ROUTES, [OPENAI_USAGE]: rateLimited });
  assert.deepEqual(limitedUsage.facts, [...OPENAI_COST_FACTS, OPENAI_SPEND_LIMIT_FACT]);

  // 404 is the documented answer of an organization without a hard limit: no row and no failure.
  const noLimit = await openaiRun({ ...OPENAI_ROUTES, [OPENAI_SPEND_LIMIT]: notFound });
  assert.deepEqual(noLimit.facts, [...OPENAI_COST_FACTS, OPENAI_USAGE_FACT]);
});

test('OpenAI raises the credential error once every request is rejected, so the registry backs off instead of caching an empty view', async () => {
  const allRejected = { ...OPENAI_ROUTES, [OPENAI_COSTS]: unauthorized, [OPENAI_USAGE]: unauthorized, [OPENAI_SPEND_LIMIT]: unauthorized };
  const err = await openaiRun(allRejected).catch((error) => error);
  assert.equal(err?.quotaCode, 'auth_failed');
  assert.equal(err.message, 'HTTP 401: Incorrect API key provided', "the service's reason is folded into the message the registry prints");
  // A rejected key outranks the server error another request may have returned.
  const mixed = { ...OPENAI_ROUTES, [OPENAI_COSTS]: serverError, [OPENAI_USAGE]: unauthorized, [OPENAI_SPEND_LIMIT]: unauthorized };
  await assert.rejects(openaiRun(mixed), (err) => err?.quotaCode === 'auth_failed');
});

test('OpenAI prints nothing the reports leave out', async () => {
  // No cache and no request count on the usage, and a limit that is set but not enforced.
  const bareUsage = { object: 'organization.usage.completions.result', input_tokens: 500, output_tokens: 20 };
  const bare = await openaiRun({
    ...OPENAI_ROUTES,
    [OPENAI_USAGE]: { object: 'page', has_more: false, next_page: null, data: [bucket(START_SEC, [bareUsage])] },
    [OPENAI_SPEND_LIMIT]: { ...OPENAI_SPEND_LIMIT_BODY, enforcement: { status: 'inactive' } },
  });
  assert.deepEqual(bare.facts.slice(2), [
    { label: '近 7 天 Completions 用量', labelEn: 'Last 7 days completions usage', value: '输入 500 · 输出 20 tokens', valueEn: '500 in · 20 out tokens', sub: '', subEn: '' },
    { label: '消费上限', labelEn: 'Spend limit', value: '$100.00 / 月', valueEn: '$100.00 / month', sub: '未生效', subEn: 'inactive' },
  ]);

  // An unknown enforcement status and an interval the API has not published are repeated as they came.
  const odd = await openaiRun({ ...OPENAI_ROUTES, [OPENAI_SPEND_LIMIT]: { ...OPENAI_SPEND_LIMIT_BODY, interval: 'week', enforcement: { status: 'paused' } } });
  assert.deepEqual(odd.facts[3], { label: '消费上限', labelEn: 'Spend limit', value: '$100.00 / week', valueEn: '$100.00 / week', sub: '', subEn: '' });

  const empty = await openaiRun({
    ...OPENAI_ROUTES,
    [OPENAI_COSTS]: { object: 'page', has_more: false, next_page: null, data: [] },
    [OPENAI_USAGE]: { object: 'page', has_more: false, next_page: null, data: [] },
    [OPENAI_SPEND_LIMIT]: { object: 'organization.spend_limit', threshold_amount: null },
  });
  assert.deepEqual(empty.facts, [], 'no amount, no token, no threshold: no row');
});

test('OpenAI on its own shows the rows, explains a partial failure, and turns an empty report into a stub', async () => {
  const net = fakeFetch(OPENAI_ROUTES);
  const runtime = runtimeOf(net.fetchImpl, { OPENAI_ADMIN_KEY: 'sk-admin-test' });
  const source = await openai.resolveSource(runtime);
  const snap = await openai.fetch(runtime, source);
  assert.equal(snap.status, 'ok');
  assert.equal(snap.kind, 'balance');
  assert.equal(snap.balance, null);
  assert.equal(snap.adapterId, 'openai-billing');
  assert.equal(snap.source, 'env (OPENAI_ADMIN_KEY)');
  assert.equal(snap.fetchedAt, NOW);
  assert.deepEqual(snap.facts, [...OPENAI_COST_FACTS, OPENAI_USAGE_FACT, OPENAI_SPEND_LIMIT_FACT]);
  assert.match(snap.note, /organization\/costs/);

  // Two of three reports still make a view, and the note names the one that did not.
  const partialNet = fakeFetch({ ...OPENAI_ROUTES, [OPENAI_USAGE]: serverError });
  const partialRuntime = runtimeOf(partialNet.fetchImpl, { OPENAI_ADMIN_KEY: 'sk-admin-test' });
  const partial = await openai.fetch(partialRuntime, await openai.resolveSource(partialRuntime));
  assert.equal(partial.status, 'ok');
  assert.deepEqual(partial.facts, [...OPENAI_COST_FACTS, OPENAI_SPEND_LIMIT_FACT]);
  assert.match(partial.note, /部分请求失败：用量（backend down）。$/);
  assert.match(partial.noteEn, /Failed requests: usage \(backend down\)\.$/);

  // Nothing read, nothing failed: the stub says the period is empty.
  const emptyNet = fakeFetch({
    [OPENAI_COSTS]: { object: 'page', has_more: false, next_page: null, data: [] },
    [OPENAI_USAGE]: { object: 'page', has_more: false, next_page: null, data: [] },
    [OPENAI_SPEND_LIMIT]: notFound,
  });
  const emptyRuntime = runtimeOf(emptyNet.fetchImpl, { OPENAI_ADMIN_KEY: 'sk-admin-test' });
  const stub = await openai.fetch(emptyRuntime, await openai.resolveSource(emptyRuntime));
  assert.equal(stub.status, 'stub');
  assert.deepEqual(stub.facts, []);
  assert.match(stub.statusMessage, /近 7 天没有读到任何费用/);
  assert.match(stub.statusMessageEn, /No cost, usage or spend limit/);

  // Something failed and the rest is empty: the stub names the failure.
  const mixedRuntime = runtimeOf(fakeFetch({
    [OPENAI_COSTS]: serverError,
    [OPENAI_USAGE]: { object: 'page', has_more: false, next_page: null, data: [] },
    [OPENAI_SPEND_LIMIT]: notFound,
  }).fetchImpl, { OPENAI_ADMIN_KEY: 'sk-admin-test' });
  const mixed = await openai.fetch(mixedRuntime, await openai.resolveSource(mixedRuntime));
  assert.equal(mixed.status, 'stub');
  assert.match(mixed.statusMessage, /失败的请求：费用（backend down）；其余请求在所选时间范围内没有数据。$/);
  assert.match(mixed.statusMessageEn, /Failed requests: costs \(backend down\); the others report no data for the period\.$/);

  // When every report is rejected the error is left to the registry.
  const deadRuntime = runtimeOf(fakeFetch({
    [OPENAI_COSTS]: unauthorized, [OPENAI_USAGE]: unauthorized, [OPENAI_SPEND_LIMIT]: unauthorized,
  }).fetchImpl, { OPENAI_ADMIN_KEY: 'sk-admin-test' });
  await assert.rejects(openai.fetch(deadRuntime, await openai.resolveSource(deadRuntime)), (err) => err?.quotaCode === 'auth_failed');
});

test("OpenAI resolves its own credential, the user's name first, and never borrows a provider key", async () => {
  const net = fakeFetch(OPENAI_ROUTES);
  const projectKey = runtimeOf(net.fetchImpl, { OPENAI_API_KEY: 'sk-project-test' });
  assert.equal(await openai.resolveSource(projectKey), null, 'a project key is not an Admin Key');
  assert.equal(await openai.detectSource(projectKey), null);

  const runtime = runtimeOf(net.fetchImpl, { OPENAI_ADMIN_KEY: 'sk-admin-test' });
  const source = await openai.resolveSource(runtime);
  assert.deepEqual(source, {
    token: 'sk-admin-test',
    source: 'env (OPENAI_ADMIN_KEY)',
    fingerprint: source.fingerprint,
  });
  assert.match(source.fingerprint, /^env:OPENAI_ADMIN_KEY:[0-9a-f]{16}$/);
  const detected = await openai.detectSource(runtime);
  assert.deepEqual(detected, { source: 'env (OPENAI_ADMIN_KEY)', fingerprint: source.fingerprint });
  assert.equal('token' in detected, false, 'detection never hands out the secret');

  const override = runtimeOf(net.fetchImpl, { OPENAI_ADMIN_KEY: 'sk-admin-test', MY_ADMIN_KEY: 'sk-other-test' }, { providerOverrides: { 'openai-billing': { credentialRef: 'MY_ADMIN_KEY' } } });
  assert.equal((await openai.resolveSource(override)).token, 'sk-other-test', "the user's credential name wins");

  const stored = runtimeOf(net.fetchImpl);
  stored.resolveCredential = async (ref) => (ref === 'QUOTA_OPENAI_ADMIN_KEY' ? { value: '  sk-stored-test  ', source: 'keychain' } : null);
  const fromStore = await openai.resolveSource(stored);
  assert.equal(fromStore.token, 'sk-stored-test', 'the stored value is trimmed');
  assert.equal(fromStore.source, 'dsh (QUOTA_OPENAI_ADMIN_KEY)');
  assert.match(fromStore.fingerprint, /^cred:QUOTA_OPENAI_ADMIN_KEY:[0-9a-f]{16}$/);
  assert.deepEqual(net.urls(), [], 'resolving a credential asks nothing over the network');
});

test('OpenAI keeps a cancelled request cancelled', async () => {
  const net = fakeFetch({ [OPENAI_COSTS]: hangUntilAborted });
  const runtime = runtimeOf(net.fetchImpl, { OPENAI_ADMIN_KEY: 'sk-admin-test' });
  const source = await openai.resolveSource(runtime);
  const ac = new AbortController();
  const pending = openai.fetchFacts(runtime, source, { signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(pending, (err) => err?.quotaCode === 'caller_aborted');
  assert.deepEqual(net.urls(), [OPENAI_COSTS], 'nothing is requested once the caller went away');
});

/* ============================================================================
 * Anthropic Claude Console (Admin Key)
 * ========================================================================== */
const anthropicUrl = (path, middle) => `https://api.anthropic.com/v1/organizations/analytics/${path}?starting_at=${iso(NOW - 7 * DAY)}&ending_at=${iso(NOW)}&${middle}limit=100`;
const ANTHROPIC_USAGE = anthropicUrl('usage', '');
const ANTHROPIC_COST = anthropicUrl('cost', 'group_by[]=model&');
const ANTHROPIC_COST_TOTAL = anthropicUrl('cost', '');
const period = { starting_at: iso(NOW - 7 * DAY), ending_at: iso(NOW) };

const usageRow = (model, usage) => ({ ...period, group: { product: null, model, workspace_id: null, api_key_id: null }, usage });
const costRow = (model, amount, requests) => ({ ...period, group: { model }, cost: { currency: 'USD', amount, list_amount: '0.000000', requests } });
const ANTHROPIC_USAGE_BODY = {
  data: [
    usageRow('claude-sonnet-5', {
      uncached_input_tokens: 1284500, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 215300 },
      cache_read_input_tokens: 3200000, output_tokens: 891200, total_tokens: 5591000,
      server_tool_use: { web_search_requests: 12 }, requests: 4210,
    }),
    usageRow('claude-opus-5', {
      uncached_input_tokens: 87500, cache_creation: { ephemeral_1h_input_tokens: 10000, ephemeral_5m_input_tokens: 0 },
      cache_read_input_tokens: 410000, output_tokens: 50000, total_tokens: 547500, requests: 300,
    }),
    // Code execution is reported without a model and without cache fields.
    usageRow(null, { uncached_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0, total_tokens: 1200, requests: 40 }),
  ],
  has_more: false, next_page: null, data_refreshed_at: '2026-12-21T08:02:11Z',
};
const ANTHROPIC_COST_BODY = {
  data: [costRow('claude-opus-5', '30210.000000', 300), costRow('claude-sonnet-5', '11070.000000', 4210), costRow(null, '0.000000', 40)],
  has_more: false, next_page: null,
};
const ANTHROPIC_ROUTES = { [ANTHROPIC_USAGE]: ANTHROPIC_USAGE_BODY, [ANTHROPIC_COST]: ANTHROPIC_COST_BODY };
const ANTHROPIC_USAGE_FACT = {
  label: '近 7 天用量', labelEn: 'Last 7 days usage', value: '6.14M tokens',
  sub: '输入 1.37M · 输出 941.2K · 缓存读取 3.61M · 缓存写入 225.3K · 4550 次请求',
  subEn: '1.37M in · 941.2K out · 3.61M cache read · 225.3K cache write · 4550 requests',
};
const ANTHROPIC_COST_FACTS = [
  { label: '近 7 天费用', labelEn: 'Last 7 days cost', value: '$412.80', sub: '4550 次请求 · 折扣后、抵扣积分前的金额', subEn: '4550 requests · after discounts, before credits' },
  { label: '花费最高模型', labelEn: 'Top model by cost', value: 'claude-opus-5', sub: '$302.10 · 占总费用 73.2%', subEn: '$302.10 · 73.2% of cost' },
];

async function anthropicRun(routes, { settings = {}, env = { ANTHROPIC_ADMIN_KEY: 'sk-admin-anthropic' } } = {}) {
  const net = fakeFetch(routes);
  const runtime = runtimeOf(net.fetchImpl, env, settings);
  const source = await anthropic.resolveSource(runtime);
  return { facts: await anthropic.fetchFacts(runtime, source), net, runtime, source };
}

test('Anthropic lists tokens, requests and the cost of the last seven days with the costliest model', async () => {
  const { facts, net } = await anthropicRun(ANTHROPIC_ROUTES);
  assert.deepEqual(facts, [ANTHROPIC_USAGE_FACT, ...ANTHROPIC_COST_FACTS]);
  assert.deepEqual(net.urls(), [ANTHROPIC_USAGE, ANTHROPIC_COST]);
  const range = new URL(ANTHROPIC_USAGE).searchParams;
  assert.deepEqual([range.get('starting_at'), range.get('ending_at')], [iso(NOW - 7 * DAY), iso(NOW)], 'RFC 3339 bounds, seven days back to now');
  assert.equal(range.has('time_bucket_width'), false, 'no buckets: one row totals the whole range');
  assert.equal(new URL(ANTHROPIC_COST).searchParams.get('group_by[]'), 'model', 'costs are grouped by model to name the costliest one');
  for (const call of net.calls) {
    assert.deepEqual(
      [call.init.headers['x-api-key'], call.init.headers['anthropic-version'], call.init.headers['anthropic-beta']],
      ['sk-admin-anthropic', '2023-06-01', 'analytics-usage-cost-2026-08-24'],
    );
    assert.equal(call.init.headers.authorization, undefined, 'the key travels in x-api-key, not as a bearer token');
  }
  assert.equal(JSON.stringify(facts).includes('sk-admin-anthropic'), false);
});

test('Anthropic follows the cursor when the cost report spans pages', async () => {
  const first = { data: [costRow('claude-opus-5', '30210.000000', 300)], has_more: true, next_page: 'page_V2mQ4' };
  const second = { data: [costRow('claude-sonnet-5', '11070.000000', 4210), costRow(null, '0.000000', 40)], has_more: false, next_page: null };
  const { facts, net } = await anthropicRun({ ...ANTHROPIC_ROUTES, [ANTHROPIC_COST]: first, [`${ANTHROPIC_COST}&page=page_V2mQ4`]: second });
  assert.deepEqual(net.urls(), [ANTHROPIC_USAGE, ANTHROPIC_COST, `${ANTHROPIC_COST}&page=page_V2mQ4`]);
  assert.deepEqual(facts, [ANTHROPIC_USAGE_FACT, ...ANTHROPIC_COST_FACTS]);
});

test('Anthropic falls back to the plain cost total when the per-model report cannot be read', async () => {
  const total = { data: [{ ...costRow(null, '41280.000000', 4550), group: {} }], has_more: false, next_page: null };
  const { facts, net } = await anthropicRun({ ...ANTHROPIC_ROUTES, [ANTHROPIC_COST]: () => notJson(), [ANTHROPIC_COST_TOTAL]: total });
  assert.deepEqual(net.urls(), [ANTHROPIC_USAGE, ANTHROPIC_COST, ANTHROPIC_COST_TOTAL]);
  assert.equal(new URL(ANTHROPIC_COST_TOTAL).searchParams.has('group_by[]'), false);
  assert.deepEqual(facts, [ANTHROPIC_USAGE_FACT, ANTHROPIC_COST_FACTS[0]], 'the total, without a model to rank');
});

test('Anthropic keeps the rows of the request that succeeded and raises only when both fail', async () => {
  // A key without the cost permission: the usage it can read is still shown, and nothing is retried.
  const noCost = await anthropicRun({ ...ANTHROPIC_ROUTES, [ANTHROPIC_COST]: () => jsonRes({ type: 'error', error: { type: 'permission_error', message: 'not found' } }, 403) });
  assert.deepEqual(noCost.net.urls(), [ANTHROPIC_USAGE, ANTHROPIC_COST]);
  assert.deepEqual(noCost.facts, [ANTHROPIC_USAGE_FACT]);

  const noUsage = await anthropicRun({ ...ANTHROPIC_ROUTES, [ANTHROPIC_USAGE]: rateLimited });
  assert.deepEqual(noUsage.facts, ANTHROPIC_COST_FACTS);

  const both = { ...ANTHROPIC_ROUTES, [ANTHROPIC_USAGE]: unauthorized, [ANTHROPIC_COST]: unauthorized };
  await assert.rejects(anthropicRun(both), (err) => err?.quotaCode === 'auth_failed');
});

test('Anthropic prints nothing the report leaves out', async () => {
  // No total and no cache fields; a request count only on the second row.
  const { facts } = await anthropicRun({
    ...ANTHROPIC_ROUTES,
    [ANTHROPIC_USAGE]: { data: [
      { ...period, group: { model: 'claude-sonnet-5' }, usage: { uncached_input_tokens: 1000, output_tokens: 200 } },
      { ...period, group: { model: 'claude-opus-5' }, usage: { uncached_input_tokens: 500, output_tokens: 50, requests: 7 } },
    ], has_more: false, next_page: null },
  });
  assert.deepEqual(facts[0], {
    label: '近 7 天用量', labelEn: 'Last 7 days usage', value: '输入 1500 · 输出 250 tokens', valueEn: '1500 in · 250 out tokens',
    sub: '7 次请求', subEn: '7 requests',
  });

  // A week before the organization's first request: no row at all, and no error.
  const none = await anthropicRun({
    ...ANTHROPIC_ROUTES,
    [ANTHROPIC_USAGE]: { data: [], has_more: false, next_page: null, data_refreshed_at: null },
    [ANTHROPIC_COST]: { data: [], has_more: false, next_page: null },
  });
  assert.deepEqual(none.facts, []);
});

test('Anthropic on its own shows the rows and turns an empty report into a stub', async () => {
  const net = fakeFetch(ANTHROPIC_ROUTES);
  const runtime = runtimeOf(net.fetchImpl, { ANTHROPIC_ADMIN_KEY: 'sk-admin-anthropic' });
  const source = await anthropic.resolveSource(runtime);
  const snap = await anthropic.fetch(runtime, source);
  assert.equal(snap.status, 'ok');
  assert.equal(snap.kind, 'balance');
  assert.equal(snap.adapterId, 'anthropic-billing');
  assert.equal(snap.source, 'env (ANTHROPIC_ADMIN_KEY)');
  assert.equal(snap.fetchedAt, NOW);
  assert.deepEqual(snap.facts, [ANTHROPIC_USAGE_FACT, ...ANTHROPIC_COST_FACTS]);
  assert.match(snap.note, /analytics\/usage/);

  const emptyRuntime = runtimeOf(fakeFetch({ [ANTHROPIC_USAGE]: { data: [] }, [ANTHROPIC_COST]: { data: [] } }).fetchImpl, { ANTHROPIC_ADMIN_KEY: 'sk-admin-anthropic' });
  const stub = await anthropic.fetch(emptyRuntime, await anthropic.resolveSource(emptyRuntime));
  assert.equal(stub.status, 'stub');
  assert.deepEqual(stub.facts, []);
  assert.match(stub.statusMessage, /数据尚未汇总/);
  assert.match(stub.statusMessageEn, /has not arrived yet/);
  // When both reports are rejected the error is left to the registry.
  const deadRuntime = runtimeOf(fakeFetch({ [ANTHROPIC_USAGE]: unauthorized, [ANTHROPIC_COST]: unauthorized }).fetchImpl, { ANTHROPIC_ADMIN_KEY: 'sk-admin-anthropic' });
  await assert.rejects(anthropic.fetch(deadRuntime, await anthropic.resolveSource(deadRuntime)), (err) => err?.quotaCode === 'auth_failed');

  // The regular API key of a DSH provider is not an Admin Key: nothing is resolved.
  const quiet = fakeFetch(ANTHROPIC_ROUTES);
  const projectKey = runtimeOf(quiet.fetchImpl, { ANTHROPIC_API_KEY: 'sk-ant-project' });
  assert.equal(await anthropic.resolveSource(projectKey), null);
  assert.equal(await anthropic.detectSource(projectKey), null);
  assert.deepEqual(quiet.urls(), [], 'resolving a credential asks nothing over the network');
});

/* ============================================================================
 * GitHub Copilot (personal access token)
 * ========================================================================== */
const GITHUB_USER = 'https://api.github.com/user';
const copilotUsage = (year, month) => `https://api.github.com/users/octocat/settings/billing/ai_credit/usage?year=${year}&month=${month}`;
const COPILOT_DECEMBER = copilotUsage(2026, 12);
const COPILOT_NOVEMBER = copilotUsage(2026, 11);
const COPILOT_PAT = 'github_pat_test';

const creditItem = (model, gross, extra = {}) => ({
  product: 'Copilot AI Credits', sku: 'AI Credit', model, unitType: 'ai-credits', pricePerUnit: 0.04,
  grossQuantity: gross, grossAmount: 0, discountQuantity: 0, discountAmount: 0, netQuantity: gross, netAmount: 0,
  tokenInput: 0, tokenOutput: 0,
  ...extra,
});
const COPLOT_DECEMBER_BODY = {
  timePeriod: { year: 2026, month: 12 }, user: 'octocat', product: 'Copilot AI Credits', model: null,
  usageItems: [
    // gross is what was used, discount what the plan's allowance covered, net what is left to pay.
    creditItem('GPT-5.1', 60, { discountQuantity: 40, discountAmount: 0.4, netQuantity: 20, netAmount: 0.2, tokenInput: 300000, tokenOutput: 120000 }),
    creditItem('Claude Sonnet 4.5', 35.5, { discountQuantity: 35.5, discountAmount: 1.42, netQuantity: 0, netAmount: 0, tokenInput: 90000, tokenOutput: 4000 }),
    creditItem('GPT-5.1', 12, { netAmount: 0.48, tokenInput: 50000, tokenOutput: 9000 }),
    creditItem('Gemini 3 Pro', 4.25, { netAmount: 0.17, tokenInput: 1200, tokenOutput: 0 }),
    // A fourth model stays below the three that are listed.
    creditItem('Llama 3.3', 1, { netAmount: 0.04 }),
    // No usage at all is not a ranking; a legacy plan's premium requests are not AI credits.
    creditItem('Grok', 0),
    creditItem('GPT-4.1', 100, { product: 'Copilot', sku: 'Copilot Premium Request', unitType: 'requests' }),
  ],
};
const COPLOT_NOVEMBER_BODY = {
  timePeriod: { year: 2026, month: 11 }, user: 'octocat',
  usageItems: [creditItem('GPT-5.1', 210, { discountQuantity: 200, discountAmount: 8, netQuantity: 10, netAmount: 0.4 })],
};
const COPILOT_ROUTES = { [COPILOT_DECEMBER]: COPLOT_DECEMBER_BODY, [COPILOT_NOVEMBER]: COPLOT_NOVEMBER_BODY };
const WITH_LOGIN = { providerOverrides: { 'copilot-billing': { extra: { githubUser: 'octocat' } } } };
const NO_LOGIN = { providerOverrides: { 'copilot-billing': {} } };
const COPILOT_CURRENT_FACT = {
  label: '本月 AI credits 已用量', labelEn: 'AI credits used this month', value: '112.75 credits',
  sub: '套餐抵扣 75.5 credits · 应付 $0.89', subEn: '75.5 credits covered by plan · $0.89 billable',
};
const COPILOT_PREVIOUS_FACT = {
  label: '上月 AI credits 已用量', labelEn: 'AI credits used last month', value: '210 credits',
  sub: '套餐抵扣 200 credits · 应付 $0.40', subEn: '200 credits covered by plan · $0.40 billable',
};
const COPILOT_TOP_FACTS = [
  { label: '用量 Top 1', labelEn: 'Top 1 model', value: 'GPT-5.1', sub: '72 credits · 输入 350K · 输出 129K tokens', subEn: '72 credits · 350K in · 129K out tokens' },
  { label: '用量 Top 2', labelEn: 'Top 2 model', value: 'Claude Sonnet 4.5', sub: '35.5 credits · 输入 90K · 输出 4000 tokens', subEn: '35.5 credits · 90K in · 4000 out tokens' },
  { label: '用量 Top 3', labelEn: 'Top 3 model', value: 'Gemini 3 Pro', sub: '4.25 credits · 输入 1200 tokens', subEn: '4.25 credits · 1200 in tokens' },
];

async function copilotRun(routes, { settings = WITH_LOGIN, env = { GITHUB_PAT: COPILOT_PAT }, now } = {}) {
  const net = fakeFetch(routes);
  const runtime = runtimeOf(net.fetchImpl, env, settings, now);
  const source = await copilot.resolveSource(runtime);
  return { facts: await copilot.fetchFacts(runtime, source), net, runtime, source };
}

test('Copilot lists this month and last month of AI credits and the three models that used the most', async () => {
  const { facts, net, source } = await copilotRun(COPILOT_ROUTES);
  assert.deepEqual(facts, [COPILOT_CURRENT_FACT, COPILOT_PREVIOUS_FACT, ...COPILOT_TOP_FACTS]);
  // The stated login spares the /user lookup; the current month is asked first.
  assert.deepEqual(net.urls(), [COPILOT_DECEMBER, COPILOT_NOVEMBER]);
  for (const call of net.calls) {
    assert.deepEqual(
      [call.init.headers.authorization, call.init.headers.accept, call.init.headers['x-github-api-version'], call.init.headers['user-agent']],
      [`Bearer ${COPILOT_PAT}`, 'application/vnd.github+json', '2022-11-28', 'dsh-quota-statusbar'],
    );
  }
  const shown = JSON.stringify(facts);
  assert.equal(shown.includes(COPILOT_PAT), false, 'the token is never a row');
  assert.equal(shown.includes('octocat'), false, 'nor is the login, which identifies the account');
  assert.equal(source.githubUser, 'octocat');
});

test('Copilot follows the UTC calendar across a year boundary', async () => {
  const january = copilotUsage(2027, 1);
  const december = copilotUsage(2026, 12);
  const { facts, net } = await copilotRun({ [january]: COPLOT_DECEMBER_BODY, [december]: COPLOT_NOVEMBER_BODY }, { now: () => Date.UTC(2027, 0, 15, 0, 30) });
  assert.deepEqual(net.urls(), [january, december]);
  assert.deepEqual(facts, [COPILOT_CURRENT_FACT, COPILOT_PREVIOUS_FACT, ...COPILOT_TOP_FACTS]);
});

test('Copilot takes the login from the card, then from the environment, and only then asks the token', async () => {
  const byEnv = await copilotRun(COPILOT_ROUTES, { settings: NO_LOGIN, env: { GITHUB_PAT: COPILOT_PAT, GITHUB_USERNAME: 'octocat' } });
  assert.equal(byEnv.net.urls().includes(GITHUB_USER), false);

  const byActor = await copilotRun(COPILOT_ROUTES, { settings: NO_LOGIN, env: { GITHUB_PAT: COPILOT_PAT, GITHUB_ACTOR: 'octocat' } });
  assert.equal(byActor.net.urls().includes(GITHUB_USER), false);
  assert.match(byActor.source.fingerprint, /^env:GITHUB_PAT:[0-9a-f]{16}:[0-9a-f]{16}$/, 'the login is part of the fingerprint so another account never reuses its rows');

  const asked = await copilotRun({ ...COPILOT_ROUTES, [GITHUB_USER]: { login: 'octocat', id: 1, type: 'User' } }, { settings: NO_LOGIN });
  assert.deepEqual(asked.net.urls(), [GITHUB_USER, COPILOT_DECEMBER, COPILOT_NOVEMBER]);
  assert.equal(asked.net.calls[0].init.headers.authorization, `Bearer ${COPILOT_PAT}`, 'the same token identifies the lookup');
  assert.equal(asked.source.githubUser, '', 'the login is unknown until the token answers');
  assert.deepEqual(asked.facts, [COPILOT_CURRENT_FACT, COPILOT_PREVIOUS_FACT, ...COPILOT_TOP_FACTS]);
});

test('Copilot raises when the token cannot name its login or cannot read either month', async () => {
  await assert.rejects(copilotRun({ ...COPILOT_ROUTES, [GITHUB_USER]: unauthorized }, { settings: NO_LOGIN }), (err) => err?.quotaCode === 'auth_failed');
  await assert.rejects(copilotRun({ ...COPILOT_ROUTES, [GITHUB_USER]: { id: 1 } }, { settings: NO_LOGIN }), (err) => err?.quotaCode === 'parse_error');

  const rejected = { [COPILOT_DECEMBER]: forbidden, [COPILOT_NOVEMBER]: forbidden };
  const err = await copilotRun(rejected).catch((error) => error);
  assert.equal(err?.quotaCode, 'auth_failed');
  assert.equal(err.message, 'HTTP 403: Resource not accessible by integration', "the service's own reason travels with the error");
  await assert.rejects(copilotRun({ [COPILOT_DECEMBER]: serverError, [COPILOT_NOVEMBER]: serverError }), (err2) => err2?.quotaCode === 'network_error');
});

test('Copilot keeps the month that answered; the ranking belongs to the current month', async () => {
  const noLast = await copilotRun({ ...COPILOT_ROUTES, [COPILOT_NOVEMBER]: serverError });
  assert.deepEqual(noLast.facts, [COPILOT_CURRENT_FACT, ...COPILOT_TOP_FACTS]);

  const noCurrent = await copilotRun({ ...COPILOT_ROUTES, [COPILOT_DECEMBER]: serverError });
  assert.deepEqual(noCurrent.facts, [COPILOT_PREVIOUS_FACT], 'no ranking without the month it belongs to');
});

test('Copilot prints nothing the report leaves out and estimates no allowance', async () => {
  const { facts } = await copilotRun({
    [COPILOT_DECEMBER]: { timePeriod: { year: 2026, month: 12 }, usageItems: [
      // Full price with nothing covered, another spelling of the unit, and no token counts before December 2026.
      creditItem('GPT-5.1', 12, { unitType: 'AI Credits', netAmount: 0.48 }),
      creditItem('Claude Sonnet 4.5', 3, { discountQuantity: null, discountAmount: null, netAmount: null }),
    ] },
    [COPILOT_NOVEMBER]: { timePeriod: { year: 2026, month: 11 }, usageItems: [] },
  });
  assert.deepEqual(facts, [
    { label: '本月 AI credits 已用量', labelEn: 'AI credits used this month', value: '15 credits', sub: '应付 $0.48', subEn: '$0.48 billable' },
    { label: '用量 Top 1', labelEn: 'Top 1 model', value: 'GPT-5.1', sub: '12 credits', subEn: '12 credits' },
    { label: '用量 Top 2', labelEn: 'Top 2 model', value: 'Claude Sonnet 4.5', sub: '3 credits', subEn: '3 credits' },
  ]);
  const text = facts.map((fact) => `${fact.label} ${fact.value} ${fact.sub} ${fact.labelEn} ${fact.subEn}`).join(' ');
  assert.equal(/剩余|remaining|left/i.test(text), false, 'no API states the allowance, so none is worked out');
});

test('Copilot on its own shows the rows, turns an empty report into a stub, and wants a personal PAT', async () => {
  const net = fakeFetch(COPILOT_ROUTES);
  const runtime = runtimeOf(net.fetchImpl, { GITHUB_PAT: COPILOT_PAT }, WITH_LOGIN);
  const source = await copilot.resolveSource(runtime);
  const snap = await copilot.fetch(runtime, source);
  assert.equal(snap.status, 'ok');
  assert.equal(snap.kind, 'balance');
  assert.equal(snap.adapterId, 'copilot-billing');
  assert.equal(snap.source, 'env (GITHUB_PAT)');
  assert.equal(snap.fetchedAt, NOW);
  assert.deepEqual(snap.facts, [COPILOT_CURRENT_FACT, COPILOT_PREVIOUS_FACT, ...COPILOT_TOP_FACTS]);
  assert.match(snap.note, /不估算剩余额度/);
  assert.match(snap.noteEn, /so none is estimated/);

  const emptyRuntime = runtimeOf(fakeFetch({
    [COPILOT_DECEMBER]: { usageItems: [] }, [COPILOT_NOVEMBER]: { usageItems: [] },
  }).fetchImpl, { GITHUB_PAT: COPILOT_PAT }, WITH_LOGIN);
  const stub = await copilot.fetch(emptyRuntime, await copilot.resolveSource(emptyRuntime));
  assert.equal(stub.status, 'stub');
  assert.deepEqual(stub.facts, []);
  assert.match(stub.statusMessage, /本月与上月都没有 AI credits 用量/);
  assert.match(stub.statusMessageEn, /No AI credit usage this month or last/);

  const detected = await copilot.detectSource(runtime);
  assert.deepEqual(detected, { source: 'env (GITHUB_PAT)', fingerprint: source.fingerprint });
  assert.equal('token' in detected, false);
  // The token an Actions runner exports has no Plan permission and is not picked up.
  const quiet = fakeFetch(COPILOT_ROUTES);
  const actionToken = runtimeOf(quiet.fetchImpl, { GITHUB_TOKEN: 'ghs_action_token' }, WITH_LOGIN);
  assert.equal(await copilot.resolveSource(actionToken), null);
  assert.equal(await copilot.detectSource(actionToken), null);
  assert.deepEqual(quiet.urls(), [], 'resolving a credential asks nothing over the network');
});
