import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SettingsStore } from '../src/host/settings.js';
import { QuotaRegistryService } from '../src/host/adapters/registry.js';
import { AutoRedeemHistoryStore } from '../src/host/auto-redeem.js';
import { normalizeSub2ApiUsage } from '../src/host/adapters/custom-http.js';

const def = { id: 'sub2api', name: 'Relay', shortName: 'Relay' };
const norm = (body) => normalizeSub2ApiUsage(def, body, { source: 'env (QUOTA_TEST) (sub2api)', now: Date.parse('2026-12-21T10:00:00Z'), def });

test('Sub2API: wallet balance and key quota are independent (quota.remaining is never a wallet)', () => {
  const limited = norm({ isValid: true, mode: 'quota_limited', unit: 'USD', quota: { limit: 100, used: 30, remaining: 70, unit: 'USD' }, rate_limits: [{ window: '5h', limit: 20, used: 5, remaining: 15, unit: 'USD' }] });
  assert.equal(limited.kind, 'plan');
  assert.equal(limited.balance, null);
  assert.deepEqual(limited.windows.map((w) => [w.id, w.usedPercent]), [['keyQuota', 30], ['fiveHour', 25]]);
  assert.equal(limited.plan.level, 'quota_limited');

  // Explicit balance wins over remaining.
  const explicit = norm({ isValid: true, mode: 'balance', unit: 'USD', remaining: 9, balance: 42.5 });
  assert.equal(explicit.kind, 'balance');
  assert.deepEqual([explicit.balance.amount, explicit.balance.currency, explicit.balance.note], [42.5, 'USD', 'account-wallet']);
  assert.deepEqual(explicit.facts, [{ label: '钱包余额', labelEn: 'Wallet balance', value: '$42.5' }]);
});

test('Sub2API: balance-only key reports remaining as the wallet; unrestricted marks level unlimited', () => {
  const only = norm({ isValid: true, mode: 'balance', unit: 'USD', remaining: 42.5 });
  assert.deepEqual([only.kind, only.balance.amount], ['balance', 42.5]);

  const unlim = norm({ isValid: true, mode: 'unrestricted', unit: 'USD', remaining: 38, planName: 'Pro Plan', subscription: { daily_limit_usd: 10, daily_usage_usd: 2, weekly_limit_usd: 50, weekly_usage_usd: 12, monthly_limit_usd: 100, monthly_usage_usd: 62 } });
  assert.equal(unlim.plan.level, 'unlimited');
  assert.equal(unlim.balance, null); // subscription is not a wallet
  assert.equal(unlim.windows.length, 1);
});

test('Client: generic display/selection port is present (key capsule, inline mode, unitCount, source binding)', async () => {
  const client = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8');
  const index = await fs.readFile(new URL('../index.js', import.meta.url), 'utf8');
  for (const marker of [
    'function keyCaption(', 'function keyVisual(', 'function DockViewSwitch(', 'function dockView(',
    'function directSource(', 'function directOptions(', 'async function queryAccount(',
    'data-wallet-direct', 'data-dqs-view', 'dqs-inline-mode', 'const unitCount=',
    "['amount','金额','percent'],['percent','剩余百分比','amount']", '胶囊显示',
    'walletMode:\'passive\',explicitSource:\'1\'',
  ]) assert.ok(client.includes(marker), 'client missing: ' + marker);
  // Popover used/remaining/both secondary line only in both mode; old controls toggle removed.
  assert.ok(client.includes("mode==='both'&&h('span', { className: 'dqs-muted' }, ` (${secondaryText})`)"));
  assert.ok(!client.includes("hasPercentQuota(snapshot)&&h('div', { className: 'dqs-seg', role: 'group', 'aria-label': t('sec.displayMode') }"));
  // Host validates explicitSource requests (manual + passive + custom JSON/newapi only).
  for (const marker of ["parsed.searchParams.get('explicitSource') === '1'", "a.protocol === 'json'", "reason !== 'manual'", "!passiveQuery", "Upstream source unavailable"]) {
    assert.ok(index.includes(marker), 'index missing: ' + marker);
  }
});

test('Client: no private gateway/local-only integration is shipped in the public port', async () => {
  const files = ['client.js', 'index.js', 'src/host/adapters/custom-http.js', 'src/host/adapters/newapi.js'];
  const text = (await Promise.all(files.map((f) => fs.readFile(new URL('../' + f, import.meta.url), 'utf8')))).join('\n');
  for (const marker of ['dsh-quota-statusbar.wallet', 'linkedAccount(', 'data-wallet-hover', 'refreshLinkedWallet']) {
    assert.equal(text.includes(marker), false, 'private/local-only marker leaked: ' + marker);
  }
});

// Real-behaviour regression for the passive explicit-source read (index.js: walletMode=passive
// -> service.getQuota({passive}) -> registry). It must perform zero writes: no auto-redeem (nor
// its retry/invalidation), no cache entry, no issue report, no billing-facts cache, no inflight.
test('Passive getQuota is read-only: no auto-redeem, cache, issue report, billing cache or inflight', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dqs-passive-read-'));
  try {
    const now = Date.UTC(2026, 11, 19, 3, 0, 0);
    const store = new SettingsStore({ filePath: path.join(dir, 'settings.json') });
    await store.update({
      autoRedeem: {
        enabled: true, thresholdRemainingPct: 0.1, minMinutesBeforeReset: 10, windowScope: 'fiveHour',
        cooldownSec: 300, maxPerDay: 3, adapterIds: [], confirmedAt: now - 1000,
      },
    });
    const history = new AutoRedeemHistoryStore({ filePath: path.join(dir, 'history.json'), now: () => now });
    const reports = [];
    const issueReporter = { record: (report) => { reports.push(report); return { path: path.join(dir, 'report.json') }; } };
    const reg = new QuotaRegistryService({ settingsStore: store, autoRedeemHistory: history, issueReporter, now: () => now, env: {} });
    let fetches = 0; let redeemCount = 0; let billingFetches = 0;
    reg.registerAdapter({
      id: 'pas-test', name: 'Passive Test',
      match: ({ providerId }) => (providerId === 'pas-prov' ? 100 : 0),
      fetch: async () => {
        fetches += 1;
        return { adapterId: 'pas-test', adapterName: 'Passive Test', shortName: 'Passive', status: 'ok', kind: 'plan', source: 'test', fetchedAt: now,
          windows: [{ id: 'fiveHour', label: '5小时窗口', labelEn: '5h', shortLabel: '5时', shortLabelEn: '5h', usedPercent: 99.9, remainingPercent: 0.1, resetsAt: now + 3600_000 }],
          resetCards: { canRedeem: true, cards: [{ recordId: 'c-1', kind: 'fiveHour', resetType: 'FIVE_HOUR', available: true, expireAt: now + 86400_000 }] } };
      },
      redeemResetCard: async () => { redeemCount += 1; return { ok: true }; },
    });
    reg.registerAdapter({
      id: 'pas-billing', name: 'Passive Billing', isBillingAddon: true,
      families: { include: [/^pas-prov$/], excludeAdapters: [] },
      resolveSource: async () => ({ fingerprint: 'k', source: 'env' }),
      fetch: async () => ({ adapterId: 'pas-billing', adapterName: 'Passive Billing', shortName: 'Billing', status: 'unsupported', kind: 'plan', windows: [], fetchedAt: now }),
      fetchFacts: async () => { billingFetches += 1; return [{ label: '账单行', labelEn: 'Billing line', value: '1' }]; },
    });
    reg.registerAdapter({
      id: 'pas-err', name: 'Passive Error',
      match: ({ providerId }) => (providerId === 'pas-err-prov' ? 100 : 0),
      fetch: async () => { const err = new Error('boom'); err.quotaCode = 'network_error'; throw err; },
    });

    // Passive read of the healthy adapter: zero writes, zero side effects.
    const passiveOk = await reg.getQuota({ provider: 'pas-prov', model: 'm', reason: 'manual', passive: true });
    assert.equal(passiveOk.snapshot.status, 'ok');
    assert.equal(passiveOk.snapshot.windows[0].remainingPercent, 0.1);
    assert.equal(passiveOk.snapshot.autoRedeemEvent, undefined);
    assert.deepEqual(
      [fetches, redeemCount, billingFetches, history.list().length, reg.cache.size, reg.billingFactsCache.size, reg.inflight.size, reports.length],
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    assert.equal(await fs.stat(path.join(dir, 'history.json')).then(() => true).catch(() => false), false);

    // Passive read of a failing adapter: still no cache entry, no issue report.
    const passiveErr = await reg.getQuota({ provider: 'pas-err-prov', model: 'm', reason: 'manual', passive: true });
    assert.equal(passiveErr.snapshot.status, 'network_error');
    assert.equal(passiveErr.snapshot.issueReport, undefined);
    assert.deepEqual([reg.cache.size, reports.length], [0, 0]);

    // Control: the same read without passive is NOT read-only (auto-redeem, cache, billing facts, history).
    const active = await reg.getQuota({ provider: 'pas-prov', model: 'm', reason: 'manual' });
    assert.equal(active.snapshot.autoRedeemEvent?.ok, true);
    assert.equal(redeemCount, 1);
    assert.equal(history.list().length, 1);
    assert.ok(reg.cache.size >= 1);
    assert.ok(reg.billingFactsCache.size >= 1);
    assert.ok(billingFetches >= 1);
    assert.equal(fetches, 3); // passive read + active read + post-redeem refresh
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Explicit-source guard is wired to passive forwarding and has no misleading loopback wording', async () => {
  const index = await fs.readFile(new URL('../index.js', import.meta.url), 'utf8');
  const registry = await fs.readFile(new URL('../src/host/adapters/registry.js', import.meta.url), 'utf8');
  assert.ok(index.includes('passive: passiveQuery'));
  assert.ok(index.includes('walletMode=passive is forwarded to the registry as `passive`'));
  assert.equal(index.includes('loopback-free'), false);
  assert.ok(registry.includes("async getQuota({ provider = '', model = '', adapterId = '', reason = 'poll', signal, passive = false } = {})"));
  assert.ok(registry.includes('if (!passive && this.inflight.has(cacheKey))'));
  assert.ok(registry.includes('if (!passive) this.inflight.set(cacheKey, task);'));
  assert.ok(registry.includes('if (!passive) this.attachIssueReport('));
  assert.ok(registry.includes('if (!passive && !skipAutoRedeem && snap.status'));
  assert.ok(registry.includes('const snap = passive ? raw : await this.withBillingFacts('));
});
