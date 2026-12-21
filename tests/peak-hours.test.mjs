import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beijingClock, isPeakAt, isStatutoryHoliday, nextPeakChange, peakStatusFor } from '../src/host/peak-hours.js';
import { QuotaRegistryService } from '../src/host/adapters/registry.js';
import { quotaError } from '../src/host/adapters/types.js';
import { SettingsStore } from '../src/host/settings.js';

// A Beijing wall-clock moment, written as such.
const bj = (text) => Date.parse(`${text}+08:00`);
const RULES = { zcode: 'zcode-bigmodel', stepfun: 'stepfun', deepseek: 'deepseek' };
const state = (adapter, when) => peakStatusFor(RULES[adapter], when).active;

test('Beijing wall-clock: date, weekday and minute of a moment, whatever the host time zone', () => {
  assert.deepEqual(beijingClock(bj('2026-12-21T15:30:00')), { date: '2026-12-21', weekday: 1, minutes: 930 });
  assert.deepEqual(beijingClock(Date.parse('2026-12-21T17:00:00Z')), { date: '2026-12-22', weekday: 2, minutes: 60 }, '17:00 UTC is already Tuesday 01:00 in Beijing');
  assert.deepEqual(beijingClock(bj('2026-12-20T00:05:00')), { date: '2026-12-20', weekday: 0, minutes: 5 });
});

test('GLM Coding Plan: peak Monday to Friday 14:00-18:00, by calendar weekday', () => {
  const z = RULES.zcode;
  assert.equal(state('zcode', bj('2026-12-21T14:00:00')), true, 'starts at 14:00 sharp');
  assert.equal(state('zcode', bj('2026-12-21T17:59:59')), true);
  assert.equal(state('zcode', bj('2026-12-21T18:00:00')), false, 'over at 18:00');
  assert.equal(state('zcode', bj('2026-12-21T13:59:00')), false);
  assert.equal(state('zcode', bj('2026-12-20T15:00:00')), false, 'Sunday');
  assert.equal(state('zcode', bj('2026-10-01T15:00:00')), true, 'the rule names weekdays only, so a holiday Thursday is a peak day');
  assert.deepEqual(isPeakAt({ windows: [[840, 1080]], holidays: false }, bj('2026-10-01T10:00:00')), { active: false, day: true });
});

test('StepFun Step Plan: two peak windows on weekdays', () => {
  assert.equal(state('stepfun', bj('2026-12-21T09:00:00')), true);
  assert.equal(state('stepfun', bj('2026-12-21T12:00:00')), false, 'lunch break is off-peak');
  assert.equal(state('stepfun', bj('2026-12-21T13:59:00')), false);
  assert.equal(state('stepfun', bj('2026-12-21T14:00:00')), true);
  assert.equal(state('stepfun', bj('2026-12-19T10:00:00')), false, 'Saturday');
  assert.equal(state('stepfun', bj('2026-10-01T10:00:00')), true, 'weekday rule, holiday ignored');
});

test("DeepSeek: the same windows, but statutory holidays are off-peak all day", () => {
  assert.equal(state('deepseek', bj('2026-12-21T10:00:00')), true);
  assert.equal(state('deepseek', bj('2026-10-01T10:00:00')), false, 'National Day');
  assert.equal(state('deepseek', bj('2026-10-08T10:00:00')), true, 'the Thursday after the holiday');
  assert.equal(state('deepseek', bj('2027-02-08T10:00:00')), false, 'Monday inside the 2027 Spring Festival');
  assert.equal(state('deepseek', bj('2026-12-26T10:00:00')), false, 'a make-up Saturday is a weekend for this rule');
  assert.equal(isStatutoryHoliday('2026-10-01'), true);
  assert.equal(isStatutoryHoliday('2026-10-08'), false);
  assert.equal(isStatutoryHoliday('2028-10-01'), false, 'a year without a published arrangement counts as ordinary days');
});

test('The next change of state lands on the right boundary', () => {
  const ruleOf = (id) => ({ windows: id === 'zcode-bigmodel' ? [[840, 1080]] : [[540, 720], [840, 1080]], holidays: id === 'deepseek' });
  const z = ruleOf('zcode-bigmodel'); const s = ruleOf('stepfun'); const d = ruleOf('deepseek');
  assert.equal(nextPeakChange(z, bj('2026-12-21T15:00:00')), bj('2026-12-21T18:00:00'), 'peak ends at 18:00 today');
  assert.equal(nextPeakChange(z, bj('2026-12-21T10:00:00')), bj('2026-12-21T14:00:00'), 'off-peak in the morning: next peak at 14:00 today');
  assert.equal(nextPeakChange(z, bj('2026-12-25T19:00:00')), bj('2026-12-28T14:00:00'), 'Friday evening: next peak is Monday');
  assert.equal(nextPeakChange(s, bj('2026-12-21T13:00:00')), bj('2026-12-21T14:00:00'), 'the lunch break ends at 14:00');
  assert.equal(nextPeakChange(d, bj('2026-09-30T19:00:00')), bj('2026-10-08T09:00:00'), 'the seven-day holiday is skipped');
});

test('The status line names the state and when it changes, in Chinese and English', () => {
  const at = (id, when) => peakStatusFor(id, when);
  assert.equal(at('zcode-bigmodel', bj('2026-12-21T15:00:00')).text, '高峰时段（周一至周五 14:00–18:00）：按基础积分全额抵扣，18:00 结束');
  assert.equal(at('zcode-bigmodel', bj('2026-12-21T10:00:00')).text, '非高峰时段：按基础积分的 50% 抵扣，下次高峰：14:00');
  assert.equal(at('zcode-bigmodel', bj('2026-12-25T19:00:00')).text, '非高峰时段：按基础积分的 50% 抵扣，下次高峰：周一 14:00');
  assert.equal(at('zcode-bigmodel', bj('2026-12-25T19:00:00')).textEn, 'Off-peak: 50% of the base credits, next peak Mon 14:00');
  assert.equal(at('stepfun', bj('2026-12-21T13:00:00')).text, '低谷时段：常规扣减，下次高峰：14:00');
  assert.equal(at('deepseek', bj('2026-10-01T10:00:00')).text, '空闲时段：按空闲价计费（高峰价的一半），下次高峰：周四 09:00');
  assert.equal(at('stepfun', bj('2026-12-21T10:00:00')).textEn, 'Peak hours: credits consumed at 2x the off-peak rate, until 12:00');
  assert.match(at('deepseek', bj('2026-12-21T10:00:00')).note, /法定节假日/);
  assert.equal(at('openrouter', Date.now()), null, 'adapters without a published rule get nothing');
  assert.equal(at('stepfun', bj('2026-12-21T10:00:00')).active, true);
  assert.equal(at('stepfun', bj('2026-12-21T10:00:00')).changeAt, bj('2026-12-21T12:00:00'));
});

test('Every snapshot of an adapter with a peak rule carries the current state, cached or fresh; errors carry none', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dqs-peak-'));
  try {
    const store = new SettingsStore({ filePath: path.join(dir, 'settings.json') });
    const reg = new QuotaRegistryService({ settingsStore: store, env: {} });
    const own = (status) => ({ adapterId: 'stepfun', adapterName: 'StepFun', shortName: 'SF', status, windows: [], fetchedAt: Date.now() });
    let reply = 'ok';
    reg.registerAdapter({ id: 'stepfun', name: 'StepFun', match: ({ providerId }) => (providerId === 'sf-prov' ? 100 : 0), fetch: async () => { if (reply === 'auth_failed') throw quotaError('auth_failed', 'rejected'); return own(reply); } });
    reg.registerAdapter({ id: 'plain', name: 'Plain', match: ({ providerId }) => (providerId === 'plain-prov' ? 100 : 0), fetch: async () => ({ adapterId: 'plain', adapterName: 'Plain', status: 'ok', windows: [], fetchedAt: Date.now() }) });

    const now = Date.now();
    const ok = await reg.getQuota({ provider: 'sf-prov', reason: 'manual' });
    assert.equal(typeof ok.snapshot.peak.active, 'boolean');
    assert.ok(Math.abs(ok.snapshot.peak.changeAt - now) > 0 && ok.snapshot.peak.changeAt > now - 60_000, 'the next boundary is in the future');
    const cached = await reg.getQuota({ provider: 'sf-prov' });
    assert.equal(typeof cached.snapshot.peak.active, 'boolean', 'a cached snapshot is re-stamped for the current time');

    reply = 'auth_failed';
    // A network error keeps the last good reading (marked stale) by design, so an auth failure it is.
    const failed = await reg.getQuota({ provider: 'sf-prov', reason: 'manual' });
    assert.equal(failed.snapshot.status, 'auth_failed');
    assert.equal(failed.snapshot.peak, null);

    const plain = await reg.getQuota({ provider: 'plain-prov', reason: 'manual' });
    assert.equal(plain.snapshot.peak, null, 'no rule, no line');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
