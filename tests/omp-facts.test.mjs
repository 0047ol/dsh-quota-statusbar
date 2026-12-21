import test from 'node:test';
import assert from 'node:assert/strict';
import { ohMyPiAdapter, parseOmpFacts, parseOmpWindows, runOmpUsage, snapshotFromOmpUsage } from '../src/host/adapters/local-tools.js';

// `omp usage --json` as oh-my-pi main prints it: the UsageReport / UsageLimit
// types of packages/ai/src/usage.ts inside the payload assembled by
// packages/coding-agent/src/cli/usage-cli.ts. Nothing here runs a real omp or
// touches the network: the executable and fetch are always fakes.
const HOUR = 3_600_000;
// Local noon, so the clock strings below hold in every time zone.
const T0 = new Date(2026, 11, 21, 12, 0, 0).getTime();
const RESET_AT = T0 + 2 * HOUR;

function nestedReport(overrides = {}) {
  return {
    provider: 'anthropic',
    fetchedAt: T0 - 5 * 60_000,
    limits: [
      {
        id: '5h', label: '5 Hour', scope: { provider: 'anthropic', accountId: 'acc_123' },
        window: { id: '5h', label: '5 Hour', durationMs: 5 * HOUR, resetsAt: T0 + HOUR },
        amount: { used: 40, remaining: 60, usedFraction: 0.4, remainingFraction: 0.6, unit: 'percent' },
      },
      {
        id: 'weekly', label: 'Weekly', scope: { provider: 'anthropic', accountId: 'acc_123' },
        window: { id: '7d', label: '7 Day', durationMs: 168 * HOUR, resetsAt: T0 + 24 * HOUR },
        amount: { used: 75, remaining: 25, usedFraction: 0.75, remainingFraction: 0.25, unit: 'percent' },
      },
      {
        id: 'spend', label: 'Spend', scope: { provider: 'anthropic', modelId: 'claude-opus-4-6' },
        amount: { used: 12.5, limit: 100, unit: 'usd' },
      },
      {
        id: 'spark', label: 'Spark requests', scope: { provider: 'anthropic', modelId: 'claude-haiku' },
        window: { id: 'spark', label: 'Spark', resetsAt: RESET_AT },
        amount: { used: 150, limit: 500, unit: 'requests' },
      },
    ],
    metadata: { subscriptionPlan: 'Max 20x' },
    ...overrides,
  };
}

function nestedPayload(report = nestedReport(), generatedAt = T0) {
  return { generatedAt, reports: [report], accountsWithoutUsage: [], disabledCredentials: [], capacity: {} };
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

test('runOmpUsage keeps the documented arguments in order and adds --no-extensions', async () => {
  const calls = [];
  const fakeExec = (file, args, options, callback) => {
    calls.push({ file, args, options });
    callback(null, '{"generatedAt":1}');
  };
  assert.equal(await runOmpUsage(1_000, fakeExec), '{"generatedAt":1}', 'stdout is handed back verbatim');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['usage', '--json', '--no-extensions']);
  assert.deepEqual(calls[0].args.slice(0, 2), ['usage', '--json'], 'the documented arguments keep their order');
  assert.equal(calls[0].file, process.platform === 'win32' ? 'omp.cmd' : 'omp');
  assert.equal(calls[0].options.timeout, 1_000);
  assert.equal(calls[0].options.windowsHide, true);
});

test('runOmpUsage retries the bare omp name with the same arguments when omp.cmd is missing', async () => {
  const calls = [];
  const fakeExec = (file, args, options, callback) => {
    calls.push({ file, args });
    if (calls.length === 1) callback(Object.assign(new Error('spawn omp.cmd ENOENT'), { code: 'ENOENT' }));
    else callback(null, '{}');
  };
  if (process.platform === 'win32') {
    assert.equal(await runOmpUsage(1_000, fakeExec), '{}');
    assert.deepEqual(calls.map((c) => c.file), ['omp.cmd', 'omp']);
  } else {
    await assert.rejects(() => runOmpUsage(1_000, fakeExec), (err) => err.quotaCode === 'not_found');
    assert.equal(calls.length, 1, 'the bare-name retry only exists on Windows');
  }
  assert.ok(calls.every((c) => c.args.includes('--no-extensions')), 'every spawn carries the flag');
});

test('runOmpUsage classifies a non-zero exit and a timeout the way it did before', async () => {
  await assert.rejects(
    () => runOmpUsage(1_000, (file, args, options, callback) => callback(Object.assign(new Error('Command failed'), { code: 2 }))),
    (err) => err.quotaCode === 'parse_error' && /exited non-zero/.test(err.message),
  );
  await assert.rejects(
    () => runOmpUsage(1_000, (file, args, options, callback) => callback(Object.assign(new Error('Command failed'), { killed: true }))),
    (err) => err.quotaCode === 'network_error' && /timed out/.test(err.message),
  );
});

test('runOmpUsage falls back to the plain command line for an omp that rejects --no-extensions', async () => {
  const calls = [];
  const olderOmp = (file, args, options, callback) => {
    calls.push(args);
    // An unknown flag: omp exits non-zero and prints its help instead of JSON.
    if (args.includes('--no-extensions')) callback(Object.assign(new Error('unknown flag'), { code: 1 }), 'Usage: omp usage [options]');
    else callback(null, '{"generatedAt":1}');
  };
  assert.equal(await runOmpUsage(1_000, olderOmp), '{"generatedAt":1}', "the plain command's output is used");
  assert.deepEqual(calls, [['usage', '--json', '--no-extensions'], ['usage', '--json']], 'exactly one retry, without the flag');

  // Some CLIs accept an unknown flag, print help and still exit 0: not JSON, so retried as well.
  const chatty = [];
  const helpfulOmp = (file, args, options, callback) => {
    chatty.push(args);
    if (args.includes('--no-extensions')) callback(null, 'Usage: omp usage [options]');
    else callback(null, '{"generatedAt":2}');
  };
  assert.equal(await runOmpUsage(1_000, helpfulOmp), '{"generatedAt":2}');
  assert.equal(chatty.length, 2);

  // A timeout or a missing executable would fail the same way twice: no retry.
  const timedOut = [];
  await assert.rejects(
    () => runOmpUsage(1_000, (file, args, options, callback) => { timedOut.push(args); callback(Object.assign(new Error('killed'), { killed: true })); }),
    (err) => err.quotaCode === 'network_error',
  );
  assert.equal(timedOut.length, process.platform === 'win32' ? 1 : 1, 'the timeout is final on the first run');
  const failing = [];
  await assert.rejects(
    () => runOmpUsage(1_000, (file, args, options, callback) => { failing.push(args); callback(Object.assign(new Error('Command failed'), { code: 2 })); }),
    (err) => err.quotaCode === 'parse_error' && /exited non-zero/.test(err.message),
  );
  assert.ok(failing.length >= 2 && failing.some((args) => !args.includes('--no-extensions')), 'both command lines were tried before giving up');
});

// ---------------------------------------------------------------------------
// Windows: the nested shape, next to the flat one
// ---------------------------------------------------------------------------

test('parseOmpWindows reads the nested amount / window shape omp prints today', () => {
  const { windows, listKey, unparsed } = parseOmpWindows(nestedReport());
  assert.equal(listKey, 'limits');
  assert.deepEqual(unparsed, []);
  assert.deepEqual(windows.map((w) => [w.id, w.label, w.usedPercent, w.remainingPercent, w.resetsAt]), [
    ['omp_5_hour', '5 Hour', 40, 60, T0 + HOUR],
    ['omp_weekly', 'Weekly', 75, 25, T0 + 24 * HOUR],
    ['omp_spend', 'Spend', 12.5, 87.5, null],
    ['omp_spark_requests', 'Spark requests', 30, 70, RESET_AT],
  ]);
  // The absolute counts ride along on the window, as they do for the flat shape; a percent limit is not a count.
  assert.deepEqual([windows[2].used, windows[2].total], [12.5, 100]);
  assert.deepEqual([windows[0].used, windows[0].total], [null, null]);
});

test('parseOmpWindows nested variants: percent-only counts, lone fractions, overage and missing labels', () => {
  const { windows } = parseOmpWindows({ limits: [
    { id: 'monthly', label: 'Monthly', scope: { provider: 'p' }, amount: { used: 10, unit: 'percent' } },
    { id: 'cached', label: 'Cache writes', scope: { provider: 'p' }, amount: { remainingFraction: 0.25, unit: 'percent' } },
    { id: 'over', label: 'Overage', scope: { provider: 'p' }, amount: { used: 150, limit: 100, unit: 'requests' } },
    { id: 'z9', scope: { provider: 'openai-codex', modelId: 'gpt-5.1-codex' }, amount: { usedFraction: 0.5, unit: 'percent' } },
    { id: 'none', label: 'No numbers', scope: { provider: 'p' }, amount: { unit: 'unknown' } },
  ] });
  assert.deepEqual(windows.map((w) => [w.id, w.label, w.usedPercent, w.remainingPercent]), [
    ['omp_monthly', 'Monthly', 10, 90],
    ['omp_cache_writes', 'Cache writes', 75, 25],
    ['omp_overage', 'Overage', 100, 0],
    // no label: named by the model and provider it is scoped to
    ['omp_gpt_5_1_codex_openai_codex', 'gpt-5.1-codex · openai-codex', 50, 50],
  ]);
});

test('an entry carrying both shapes yields one window and the flat keys win', () => {
  const resetAt = '2026-12-21T13:00:00Z';
  const both = parseOmpWindows({ limits: [
    { label: '5h', usedPercent: 40, resetAt, amount: { used: 80, usedFraction: 0.8, unit: 'percent' }, window: { resetsAt: RESET_AT } },
  ] });
  assert.equal(both.windows.length, 1, 'one entry is one window');
  assert.deepEqual([both.windows[0].usedPercent, both.windows[0].remainingPercent, both.windows[0].resetsAt], [40, 60, Date.parse(resetAt)]);
  // side by side in one report, each entry is read by its own shape
  const mixed = parseOmpWindows({ limits: [{ label: 'flat', usedPercent: 40 }, { label: 'nested', amount: { usedFraction: 0.8, unit: 'percent' } }] });
  assert.deepEqual(mixed.windows.map((w) => [w.label, w.usedPercent]), [['flat', 40], ['nested', 80]]);
});

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

test('parseOmpFacts shows metadata.subscriptionPlan as the plan fact and nothing without it', () => {
  assert.deepEqual(parseOmpFacts(nestedReport(), T0)[0], { label: '套餐', labelEn: 'Plan', value: 'Max 20x' });
  assert.equal(parseOmpFacts({ provider: 'anthropic', limits: [], metadata: { subscriptionPlan: '   ' } }, T0).length, 0);
  assert.equal(parseOmpFacts(null, T0).length, 0);
});

test('parseOmpFacts lists absolute usage with a readable unit and reset time, percent windows aside', () => {
  const usage = parseOmpFacts(nestedReport(), T0).filter((f) => f.value.startsWith('已用'));
  assert.deepEqual(usage, [
    { label: 'Spend · claude-opus-4-6', labelEn: 'Spend · claude-opus-4-6', value: '已用 12.5 / 100 美元', valueEn: '12.5 / 100 USD used' },
    {
      label: 'Spark requests · claude-haiku', labelEn: 'Spark requests · claude-haiku',
      value: '已用 150 / 500 次请求', valueEn: '150 / 500 requests used',
      sub: '重置于 12-21 14:00', subEn: 'resets 12-21 14:00',
    },
  ]);
});

test('parseOmpFacts names every absolute unit the same way and formats amounts readably', () => {
  const value = (unit, amount) => parseOmpFacts({ limits: [{ id: 'x', label: 'x', amount: { ...amount, unit } }] }, null, T0)[0].value;
  assert.deepEqual([
    value('tokens', { used: 1_234_567.891, limit: 5_000_000 }),
    value('requests', { used: 3, limit: 1_000 }),
    value('credits', { used: 2, limit: 5 }),
    value('usd', { used: 0.5, limit: 20 }),
    value('minutes', { used: 15, limit: 60 }),
    value('bytes', { used: 1_048_576, limit: 10_737_418_240 }),
  ], ['已用 1,234,567.89 / 5,000,000 Token', '已用 3 / 1,000 次请求', '已用 2 / 5 点额度', '已用 0.5 / 20 美元', '已用 15 / 60 分钟', '已用 1,048,576 / 10,737,418,240 字节']);
});

test('parseOmpFacts keeps at most six absolute facts and skips what it cannot read', () => {
  const limit = (id, amount) => ({ id, label: id, amount });
  const report = { limits: [
    // unreadable: unknown unit, a percentage window, no cap, a zero cap, a prototype-ish unit name
    limit('h', { used: 1, limit: 10, unit: 'unknown' }),
    limit('i', { used: 10, limit: 100, unit: 'percent' }),
    limit('j', { used: 3, unit: 'tokens' }),
    limit('k', { used: 0, limit: 0, unit: 'tokens' }),
    limit('l', { used: 1, limit: 10, unit: 'constructor' }),
    ...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => limit(id, { used: 1, limit: 10, unit: 'tokens' })),
  ] };
  assert.deepEqual(parseOmpFacts(report, null, T0).map((f) => f.label), ['a', 'b', 'c', 'd', 'e', 'f']);
  // `remaining` alone is enough to state what was used
  assert.equal(parseOmpFacts({ limits: [limit('m', { remaining: 4, limit: 10, unit: 'credits' })] })[0].value, '已用 6 / 10 点额度');
  // a nameless limit falls back to its unit
  assert.equal(parseOmpFacts({ limits: [{ amount: { used: 1, limit: 2, unit: 'requests' } }] })[0].label, '次请求');
});

test('parseOmpFacts stamps when the data was fetched and flags anything older than 30 minutes', () => {
  const stamp = (fetchedAt, generatedAt = T0) => parseOmpFacts({ limits: [], fetchedAt }, generatedAt, T0).at(-1);
  assert.deepEqual(stamp(T0 - 5 * 60_000), { label: '数据取自', labelEn: 'Data as of', value: '12-21 11:55' }, 'fresh data carries no warning');
  assert.equal(stamp(new Date(T0 - 5 * 60_000).toISOString()).value, '12-21 11:55', 'an ISO timestamp reads the same');
  assert.equal(stamp(T0 - 30 * 60_000).tone, undefined, 'exactly 30 minutes still counts as fresh');
  const stale = stamp(T0 - 31 * 60_000);
  assert.deepEqual(
    [stale.value, stale.tone, stale.sub, stale.subEn],
    ['12-21 11:29', 'mid', '上游暂不可用，显示的是上一次成功的结果', 'Upstream unavailable; showing the last successful result'],
  );
  // Without a generatedAt the moment of the call is the reference; without a fetchedAt there is no stamp at all.
  assert.equal(stamp(T0 - 31 * 60_000, undefined).tone, 'mid');
  assert.equal(stamp(T0 - 5 * 60_000, undefined).tone, undefined);
  assert.equal(stamp(undefined), undefined);
});

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

test('snapshotFromOmpUsage turns the nested output into an ok snapshot that carries the facts', () => {
  const snap = snapshotFromOmpUsage(JSON.stringify(nestedPayload()), { source: 'omp usage --json', now: T0 });
  assert.equal(snap.status, 'ok');
  assert.equal(snap.adapterId, 'oh-my-pi');
  assert.equal(snap.source, 'omp usage --json · anthropic');
  assert.deepEqual(snap.windows.map((w) => w.id), ['omp_5_hour', 'omp_weekly', 'omp_spend', 'omp_spark_requests']);
  assert.deepEqual(snap.facts.map((f) => [f.label, f.value, f.tone ?? '']), [
    ['套餐', 'Max 20x', ''],
    ['Spend · claude-opus-4-6', '已用 12.5 / 100 美元', ''],
    ['Spark requests · claude-haiku', '已用 150 / 500 次请求', ''],
    ['数据取自', '12-21 11:55', ''],
  ]);
  assert.equal(JSON.stringify(snap.facts).includes('acc_123'), false, 'account ids never reach the card');
});

test('snapshotFromOmpUsage flags a report omp served from its last successful fetch', () => {
  const stale = snapshotFromOmpUsage(JSON.stringify(nestedPayload(nestedReport(), T0 + 2 * HOUR)), { now: T0 });
  assert.equal(stale.status, 'ok');
  assert.deepEqual([stale.facts.at(-1).tone, stale.facts.at(-1).sub], ['mid', '上游暂不可用，显示的是上一次成功的结果']);
});

test('snapshotFromOmpUsage still reports a stub for output without windows and rejects non-JSON', async () => {
  const stub = snapshotFromOmpUsage(JSON.stringify({ generatedAt: T0, reports: [{ provider: 'anthropic', limits: [{ id: 'x', label: 'x', amount: { unit: 'unknown' } }] }] }), { now: T0 });
  assert.equal(stub.status, 'stub');
  assert.equal(stub.facts.length, 0);
  assert.match(stub.statusMessage, /id,label,amount/);
  // The call throws synchronously; the async wrapper lets assert.rejects run its validator.
  await assert.rejects(async () => snapshotFromOmpUsage('not json'), (err) => err.quotaCode === 'parse_error');
});

test('a custom endpoint that mirrors omp output yields the same ok snapshot with facts', async () => {
  const body = JSON.stringify(nestedPayload());
  const snap = await ohMyPiAdapter.fetch(
    { fetchImpl: async () => new Response(body, { status: 200 }) },
    { baseUrl: 'https://omp.invalid/usage', token: '', source: 'custom-endpoint' },
    {},
  );
  assert.equal(snap.status, 'ok');
  assert.equal(snap.windows.length, 4);
  assert.deepEqual(snap.facts.map((f) => f.label), ['套餐', 'Spend · claude-opus-4-6', 'Spark requests · claude-haiku', '数据取自']);
});
