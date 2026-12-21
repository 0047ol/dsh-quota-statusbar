/**
 * Adapters for local coding-agent ecosystems that have no vendor quota API of
 * their own, or whose usage is only exposed through a local CLI / database.
 *
 *  - Oh My Pi (`omp`): `omp usage --json` is the documented machine-readable
 *    way to list plan limits across the providers omp is signed in to. Its JSON
 *    shape follows `UsageReport` in oh-my-pi's packages/ai/src/usage.ts, but no
 *    schema is published, so the parser stays tolerant and reports the top-level
 *    keys it could not interpret instead of failing silently.
 *  - WorkBuddy (Tencent): no official quota API. `~/.workbuddy/workbuddy.db`
 *    records credits and requests consumed on this machine; it says nothing
 *    about the remaining plan balance, which only the WorkBuddy app shows.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildStatusSnapshot, clampPct, fetchJson, makeWindow, quotaError, toNumber } from './types.js';

/**
 * argv of the documented `omp usage --json` command, shared by both spawn
 * sites below. `--no-extensions` is the official flag that skips extension
 * discovery (`UsageCommandArgs.noExtensions` in oh-my-pi's
 * packages/coding-agent/src/cli/usage-cli.ts): a status-bar poll must not load
 * and run the user's extension code.
 */
const OMP_USAGE_ARGS = ['usage', '--json', '--no-extensions'];
/** The command line as it was before `--no-extensions` existed. */
const OMP_USAGE_ARGS_PLAIN = ['usage', '--json'];

/**
 * Run the documented `omp usage --json` command. The command line is a constant:
 * the executable is never taken from settings, so plugin settings cannot turn
 * into arbitrary code execution. stderr is never surfaced (account identifiers).
 * `execFileImpl` is replaced only by the tests, which never run a real omp.
 *
 * The flag is the one addition to the documented command line, so it is the one thing that can
 * make an older omp fail. A run that exits non-zero or prints something other than JSON (its
 * help text, for an unknown flag) is repeated once with the plain command line; only the
 * executable missing or a timeout is final on the first run.
 */
export function runOmpUsage(timeout = 25_000, execFileImpl = execFile) {
  const options = { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true };
  return new Promise((resolve, reject) => {
    const attempt = (args, onDone) => {
      const file = process.platform === 'win32' ? 'omp.cmd' : 'omp';
      execFileImpl(file, args, options, (err, stdout) => {
        if (err && err.code === 'ENOENT' && process.platform === 'win32') {
          execFileImpl('omp', args, options, onDone);
          return;
        }
        onDone(err, stdout);
      });
    };
    const failure = (err) => {
      if (err.code === 'ENOENT') return quotaError('not_found', 'omp executable not found');
      const killed = err.killed || err.signal === 'SIGTERM';
      return quotaError(killed ? 'network_error' : 'parse_error', killed ? 'omp usage --json timed out' : 'omp usage --json exited non-zero');
    };
    attempt(OMP_USAGE_ARGS, (err, stdout) => {
      const text = String(stdout || '');
      if (!err && text.trim().startsWith('{')) {
        resolve(text);
        return;
      }
      // An omp released before the flag rejects it (non-zero exit, or its help text instead of
      // JSON). The plain command line works there, so that is the one retry. A missing
      // executable or a timeout would fail the same way twice and is final.
      if (err && (err.code === 'ENOENT' || err.killed || err.signal === 'SIGTERM')) {
        reject(failure(err));
        return;
      }
      attempt(OMP_USAGE_ARGS_PLAIN, (plainErr, plainOut) => {
        if (plainErr) reject(failure(plainErr));
        else resolve(String(plainOut || ''));
      });
    });
  });
}

function firstNumber(source, keys) {
  for (const key of keys) {
    const value = toNumber(source?.[key]);
    if (value !== null) return value;
  }
  return null;
}

const WINDOW_LIST_KEYS = ['windows', 'limits', 'meters', 'quotas', 'buckets', 'quota'];
const RESET_KEYS = ['resetAt', 'resetsAt', 'reset_time', 'resetTime', 'reset', 'reset_at'];

function windowName(entry, index) {
  const text = (value) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 24) : '');
  // The current omp shape names a limit in `label`; without one, the model or
  // provider it is scoped to still says what it covers. The other keys belong to
  // the older flat shapes.
  const scoped = [entry?.scope?.modelId, entry?.scope?.provider].map(text).filter(Boolean).join(' · ').slice(0, 40);
  return text(entry?.label) || scoped || ['name', 'window', 'id', 'kind', 'type'].map((key) => text(entry?.[key])).find(Boolean) || `window-${index + 1}`;
}

/** `reset` may be an ISO timestamp, epoch seconds / ms, or a relative "{ value, unit }". */
function resetToMs(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') {
    const n = toNumber(value.value ?? value.seconds ?? value.ms);
    if (n === null) return null;
    const unit = String(value.unit || '').toLowerCase();
    return Date.now() + n * (unit.startsWith('ms') ? 1 : (unit.startsWith('h') ? 3_600_000 : (unit.startsWith('m') ? 60_000 : 1000)));
  }
  if (typeof value === 'number') return value > 1e12 ? value : (value > 1e9 ? value * 1000 : null);
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/** Turn whatever omp returned into windows; `unparsed` collects what was not understood. */
export function parseOmpWindows(report) {
  const windows = [];
  const unparsed = [];
  const listKey = WINDOW_LIST_KEYS.find((key) => Array.isArray(report?.[key]));
  const entries = listKey ? report[listKey] : [];
  if (!listKey) {
    for (const [key, value] of Object.entries(report || {})) {
      if (value && typeof value === 'object' && !Array.isArray(value)) entries.push({ __key: key, ...value });
    }
  }
  entries.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') return;
    // Both output shapes have to parse. Older or simplified sources put the
    // numbers on the entry itself; the current omp nests them in `amount` and
    // the reset time in `window.resetsAt` (UsageLimit in oh-my-pi's
    // packages/ai/src/usage.ts), where a `percent` unit means `used` and
    // `remaining` are already percentages and any other unit leaves counts for
    // `used / limit`. The flat keys win wherever both shapes are present.
    const amount = entry.amount && typeof entry.amount === 'object' ? entry.amount : null;
    const percent = amount?.unit === 'percent';
    const usedPctRaw = firstNumber(entry, ['usedPercent', 'used_percent', 'percent']) ?? (percent ? toNumber(amount.used) : null);
    const usedFracRaw = firstNumber(entry, ['utilization', 'usedRatio', 'used_ratio']) ?? toNumber(amount?.usedFraction);
    const remPctRaw = firstNumber(entry, ['remainingPercent', 'remaining_percent']) ?? (percent ? toNumber(amount.remaining) : null);
    const remFracRaw = firstNumber(entry, ['remainingFraction', 'remaining_fraction', 'remainingRatio']) ?? toNumber(amount?.remainingFraction);
    const usedCount = firstNumber(entry, ['used', 'usage']) ?? (percent ? null : toNumber(amount?.used));
    const total = firstNumber(entry, ['total', 'limit', 'allowance', 'entitlement']) ?? (percent ? null : toNumber(amount?.limit));
    const name = windowName(entry, index);

    let usedPercent = usedPctRaw !== null ? clampPct(usedPctRaw) : null;
    if (usedPercent === null && usedFracRaw !== null) {
      usedPercent = clampPct(usedFracRaw <= 1 ? usedFracRaw * 100 : usedFracRaw);
    }
    let remainingPercent = remPctRaw !== null ? clampPct(remPctRaw) : null;
    if (remainingPercent === null && remFracRaw !== null) {
      remainingPercent = clampPct(remFracRaw <= 1 ? remFracRaw * 100 : remFracRaw);
    }
    if (usedPercent === null && remainingPercent !== null) usedPercent = clampPct(100 - remainingPercent);
    if (remainingPercent === null && usedPercent !== null) remainingPercent = clampPct(100 - usedPercent);

    const window = makeWindow({
      id: `omp_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 28) || index}`,
      shortLabel: name.slice(0, 10),
      shortLabelEn: name.slice(0, 10),
      label: name,
      labelEn: name,
      usedPercent,
      remainingPercent,
      used: usedCount,
      total,
      resetsAt: RESET_KEYS.map((key) => resetToMs(entry[key])).find((ms) => ms !== null) ?? resetToMs(entry.window?.resetsAt) ?? null,
    });
    if (window) windows.push(window);
    else unparsed.push(Object.keys(entry).filter((k) => k !== '__key').slice(0, 8).join(','));
  });
  return { windows, unparsed, listKey };
}

const OMP_STALE_AFTER_MS = 30 * 60_000;
const OMP_MAX_ABSOLUTE_FACTS = 6;

/** Names for the absolute units of `amount.unit`; a percent limit is a window, and `unknown` has no readable name. */
const OMP_UNIT_NAMES = {
  tokens: { zh: 'Token', en: 'tokens' },
  requests: { zh: '次请求', en: 'requests' },
  credits: { zh: '点额度', en: 'credits' },
  usd: { zh: '美元', en: 'USD' },
  minutes: { zh: '分钟', en: 'minutes' },
  bytes: { zh: '字节', en: 'bytes' },
};

/** `12-21 18:05` on the user's own clock. */
function ompClock(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** At most two decimals and grouped thousands, in a fixed format so tests do not depend on the machine locale. */
function ompAmount(n) {
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/**
 * Facts for the card, read off one UsageReport as oh-my-pi defines it in
 * packages/ai/src/usage.ts: the subscription plan, every limit with an
 * absolute cap that is not a percentage window, and when the report was last
 * fetched. omp keeps serving the previous successful report when a refresh
 * fails, so `fetchedAt` can lag far behind `generatedAt`; that is flagged
 * rather than passed off as live. Only values that are present become facts,
 * and nothing that identifies an account is copied.
 */
export function parseOmpFacts(report, generatedAt, now = Date.now()) {
  const facts = [];
  const plan = typeof report?.metadata?.subscriptionPlan === 'string' ? report.metadata.subscriptionPlan.trim() : '';
  if (plan) facts.push({ label: '套餐', labelEn: 'Plan', value: plan.slice(0, 40) });

  let absolute = 0;
  for (const limit of Array.isArray(report?.limits) ? report.limits : []) {
    const amount = limit?.amount;
    const unit = amount && Object.hasOwn(OMP_UNIT_NAMES, amount.unit) ? OMP_UNIT_NAMES[amount.unit] : null;
    const cap = toNumber(amount?.limit);
    let used = toNumber(amount?.used);
    const remaining = toNumber(amount?.remaining);
    if (used === null && remaining !== null && cap !== null) used = cap - remaining;
    if (!unit || cap === null || !(cap > 0) || used === null) continue;
    if (absolute >= OMP_MAX_ABSOLUTE_FACTS) break;
    absolute += 1;
    const model = String(limit.scope?.modelId || '').trim().slice(0, 40);
    const label = [String(limit.label || '').trim().slice(0, 24), model].filter(Boolean).join(' · ') || unit.zh;
    const resetsAt = resetToMs(limit.window?.resetsAt);
    facts.push({
      label, labelEn: label,
      value: `已用 ${ompAmount(used)} / ${ompAmount(cap)} ${unit.zh}`,
      valueEn: `${ompAmount(used)} / ${ompAmount(cap)} ${unit.en} used`,
      ...(resetsAt === null ? {} : { sub: `重置于 ${ompClock(resetsAt)}`, subEn: `resets ${ompClock(resetsAt)}` }),
    });
  }

  const fetchedAt = resetToMs(report?.fetchedAt);
  if (fetchedAt !== null) {
    const stale = (resetToMs(generatedAt) ?? now) - fetchedAt > OMP_STALE_AFTER_MS;
    facts.push({
      label: '数据取自', labelEn: 'Data as of', value: ompClock(fetchedAt),
      ...(stale ? { tone: 'mid', sub: '上游暂不可用，显示的是上一次成功的结果', subEn: 'Upstream unavailable; showing the last successful result' } : {}),
    });
  }
  return facts;
}

/**
 * The snapshot for what `omp usage --json` printed. Kept apart from running
 * the command so both output shapes can be tested without a real omp.
 */
export function snapshotFromOmpUsage(stdout, { source = 'omp usage --json', matchCtx = null, now = Date.now() } = {}) {
  let parsed;
  try { parsed = JSON.parse(stdout); } catch { throw quotaError('parse_error', 'omp usage --json did not return JSON'); }
  const reports = Array.isArray(parsed?.reports) ? parsed.reports : [];
  const providerOf = (report) => String(report?.provider || report?.providerId || report?.vendor || '').toLowerCase();
  const model = String(matchCtx?.modelId || '').toLowerCase();
  // Prefer the report whose provider matches the selected model, else the first with windows.
  const ordered = [...reports].sort((a, b) => Number(/claude|sonnet|opus/.test(model) && /anthropic|claude/.test(providerOf(b)) ? 1 : 0) - Number(/claude|sonnet|opus/.test(model) && /anthropic|claude/.test(providerOf(a)) ? 1 : 0));
  let best = null;
  const unparsed = [];
  for (const report of ordered) {
    const result = parseOmpWindows(report);
    if (result.windows.length > 0 && !best) best = { report, ...result };
    else if (result.windows.length === 0) unparsed.push(...result.unparsed.map((u) => `${providerOf(report) || 'report'}{${u}}`));
  }
  if (!best) {
    return buildStatusSnapshot(ohMyPiAdapter, {
      status: 'stub',
      kind: 'plan',
      source,
      statusMessage: `omp 未返回可识别的额度窗口（omp usage 的 JSON 结构未公开）。返回的顶层字段：${Object.keys(parsed || {}).join(', ')}${reports[0] ? `；报告字段：${Object.keys(reports[0]).join(', ')}` : ''}${unparsed.length ? `；未识别：${unparsed.slice(0, 3).join(' | ')}` : ''}`,
      statusMessageEn: `omp returned no recognised quota windows (its JSON schema is unpublished). Top-level keys: ${Object.keys(parsed || {}).join(', ')}${reports[0] ? `; report keys: ${Object.keys(reports[0]).join(', ')}` : ''}`,
      fetchedAt: now,
    });
  }
  const provider = providerOf(best.report) || 'omp';
  const tierLabel = String(best.report?.plan || best.report?.tier || best.report?.planName || '').trim().slice(0, 24);
  return buildStatusSnapshot(ohMyPiAdapter, {
    status: 'ok',
    kind: 'plan',
    source: `${source} · ${provider}`,
    plan: { productName: `Oh My Pi · ${provider}`, tier: provider, tierLabel, version: '', level: provider, validEnd: '', renewAt: '' },
    windows: best.windows,
    facts: parseOmpFacts(best.report, parsed.generatedAt, now),
    coverage: `Oh My Pi 已登录的 ${provider} 账号额度`,
    coverageEn: `Plan limits of the ${provider} account signed in to Oh My Pi`,
    note: '数据来自官方命令 omp usage --json（按已登录账号实时查询）。单击胶囊立即刷新。',
    noteEn: 'Served by the official omp usage --json command (live, per signed-in account). Click chip to refresh.',
    fetchedAt: now,
  });
}

export const ohMyPiAdapter = {
  id: 'oh-my-pi',
  name: 'Oh My Pi (omp)',
  shortName: 'OhMyPi',
  category: 'plan',
  tier: 'beta',
  credentialRef: 'QUOTA_OMP_TOKEN',
  defaultEnvRefs: ['OH_MY_PI_API_KEY', 'OMP_API_KEY'],
  modelScoped: true,
  description: 'Oh My Pi：通过官方 `omp usage --json` 读取已登录各供应商的套餐额度窗口',
  descriptionEn: 'Oh My Pi: plan limits of every signed-in provider through the official `omp usage --json`',
  setupHintZh: '安装并登录 Oh My Pi（omp）后自动读取；需要 omp 命令在 PATH 中（只运行官方的 omp usage --json）。',
  setupHintEn: 'Detected automatically once Oh My Pi (omp) is installed and signed in; the omp command must be on PATH (only the official omp usage --json is run).',

  match({ providerId = '', modelId = '' }) {
    const p = String(providerId || '').toLowerCase();
    const m = String(modelId || '').toLowerCase();
    if (/oh[-_ ]?my[-_ ]?pi/.test(p) || /\bomp\b/.test(p)) return 94;
    if (/^omp[-_]/.test(m) || /oh[-_ ]?my[-_ ]?pi/.test(m)) return 86;
    return 0;
  },

  async resolveSource(runtime) {
    const override = runtime.settings.providerOverrides?.[this.id] || {};
    if (override.baseUrl) {
      return { token: '', baseUrl: override.baseUrl.replace(/\/+$/, ''), source: 'custom-endpoint', fingerprint: `oh-my-pi:${override.baseUrl}` };
    }
    if (runtime.settings.localCliAutoDiscovery === false) return null;
    for (const rel of [['.omp'], ['.pi', 'agent']]) {
      if (fs.existsSync(path.join(os.homedir(), ...rel))) {
        return { token: '', source: 'omp usage --json', fingerprint: 'oh-my-pi:local' };
      }
    }
    return null;
  },

  async fetch(runtime, source, { signal, matchCtx } = {}) {
    const now = runtime.now ? runtime.now() : Date.now();
    if (signal?.aborted) throw quotaError('caller_aborted', 'request aborted');
    // Custom endpoint: any JSON that carries omp-style usage windows.
    if (source.baseUrl) {
      const body = await fetchJson(source.baseUrl, {
        headers: source.token ? { authorization: `Bearer ${source.token}` } : {},
        signal,
        fetchImpl: runtime.fetchImpl,
      });
      const { windows } = parseOmpWindows(body?.reports?.[0] && body.reports[0] || body);
      if (windows.length === 0) throw quotaError('parse_error', 'Custom Oh My Pi endpoint returned no recognisable windows');
      return buildStatusSnapshot(this, {
        status: 'ok', kind: 'plan', source: source.source,
        plan: { productName: 'Oh My Pi', version: '', level: '', validEnd: '', renewAt: '' },
        windows, coverage: 'Oh My Pi（自定义端点）', coverageEn: 'Oh My Pi (custom endpoint)',
        facts: parseOmpFacts(body?.reports?.[0] || body, body?.generatedAt, now),
        fetchedAt: now,
      });
    }
    let stdout;
    try {
      stdout = await runOmpUsage();
    } catch (err) {
      if (err?.quotaCode === 'not_found') {
        return buildStatusSnapshot(this, {
          status: 'stub',
          kind: 'plan',
          source: source.source,
          statusMessage: '未能在 PATH 中运行 omp：请确认已安装 Oh My Pi 且 omp 命令可用',
          statusMessageEn: 'Could not run omp from PATH: install Oh My Pi and make sure the omp command is available',
          fetchedAt: now,
        });
      }
      throw err;
    }
    return snapshotFromOmpUsage(stdout, { source: source.source, matchCtx, now });
  },
};

function workbuddyDataDirs(env = process.env) {
  const out = [];
  for (const base of [env.WB_DATA_DIR, env.CODEBUDDY_CONFIG_DIR, path.join(os.homedir(), '.workbuddy'), path.join(os.homedir(), '.workbuddy-ai')]) {
    if (base && fs.existsSync(path.join(base, 'workbuddy.db')) && !out.includes(base)) out.push(base);
  }
  return out;
}

/** Copy the database (and its WAL) aside, then read it read-only so WorkBuddy's own writes never block. */
function snapshotSqlite(dbFile) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dqs-workbuddy-'));
  const target = path.join(dir, 'workbuddy.db');
  try {
    fs.copyFileSync(dbFile, target);
    for (const suffix of ['-wal', '-shm']) {
      try { fs.copyFileSync(`${dbFile}${suffix}`, `${target}${suffix}`); } catch {}
    }
    return { dir, target };
  } catch (err) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

/** Credits and requests this machine has burned through, from `session_usage`. Tolerant to schema drift. */
export async function readWorkBuddyUsage(dbFile) {
  const { DatabaseSync } = await import('node:sqlite');
  const copy = snapshotSqlite(dbFile);
  try {
    const db = new DatabaseSync(copy.target, { readOnly: true });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name));
      if (!tables.includes('session_usage')) return { supported: false, tables, requests: 0, credits: 0, sessions: 0 };
      const columns = db.prepare('PRAGMA table_info(session_usage)').all().map((row) => String(row.name));
      const requests = toNumber(db.prepare('SELECT COUNT(*) AS n FROM session_usage').get()?.n) ?? 0;
      const sessions = toNumber(db.prepare('SELECT COUNT(DISTINCT session_id) AS n FROM session_usage').get()?.n) ?? 0;
      let credits = 0;
      if (columns.includes('credit_json')) {
        for (const row of db.prepare('SELECT credit_json AS c FROM session_usage LIMIT 20000').all()) {
          try {
            const map = JSON.parse(row.c || 'null');
            if (map && typeof map === 'object') for (const value of Object.values(map)) credits += toNumber(value) ?? 0;
          } catch {}
        }
      }
      return { supported: true, tables, columns, requests, sessions, credits: Math.round(credits * 1e6) / 1e6 };
    } finally {
      db.close();
    }
  } finally {
    try { fs.rmSync(copy.dir, { recursive: true, force: true }); } catch {}
  }
}

export const workbuddyAdapter = {
  id: 'workbuddy',
  name: 'WorkBuddy',
  shortName: 'WorkBuddy',
  category: 'plan',
  tier: 'beta',
  credentialRef: 'QUOTA_WORKBUDDY_TOKEN',
  defaultEnvRefs: ['WORKBUDDY_API_KEY', 'WORKBUDDY_TOKEN'],
  description: '腾讯 WorkBuddy：读取本机 workbuddy.db 的积分与请求消耗（官方未提供余额接口）',
  descriptionEn: 'Tencent WorkBuddy: credits and requests consumed on this machine from workbuddy.db (no official balance API)',
  setupHintZh: '检测到 ~/.workbuddy/workbuddy.db 后自动读取本机消耗；剩余积分请在 WorkBuddy 应用的「套餐与积分」页查看。',
  setupHintEn: 'Detected from ~/.workbuddy/workbuddy.db; it shows local consumption only. See the remaining credits in the WorkBuddy app (Plan & Credits).',

  match({ providerId = '', modelId = '' }) {
    const p = String(providerId || '').toLowerCase();
    const m = String(modelId || '').toLowerCase();
    if (/work[-_ ]?buddy|\bwb[-_]/.test(p)) return 94;
    if (/^work[-_]?buddy/.test(m)) return 86;
    return 0;
  },

  async resolveSource(runtime) {
    const override = runtime.settings.providerOverrides?.[this.id] || {};
    if (override.baseUrl) return { token: '', baseUrl: override.baseUrl.replace(/\/+$/, ''), source: 'custom-endpoint', fingerprint: `workbuddy:${override.baseUrl}` };
    if (runtime.settings.localCliAutoDiscovery === false) return null;
    const dirs = workbuddyDataDirs(runtime.env);
    if (dirs.length === 0) return null;
    return { token: '', baseUrl: '', dbFile: path.join(dirs[0], 'workbuddy.db'), source: `local (${dirs[0]})`, fingerprint: `workbuddy:${dirs[0]}` };
  },

  async fetch(runtime, source, { signal } = {}) {
    const now = runtime.now ? runtime.now() : Date.now();
    if (signal?.aborted) throw quotaError('caller_aborted', 'request aborted');
    if (source.baseUrl) {
      const body = await fetchJson(source.baseUrl, {
        headers: source.token ? { authorization: `Bearer ${source.token}` } : {},
        signal,
        fetchImpl: runtime.fetchImpl,
      });
      const amount = toNumber(body?.balance ?? body?.credits ?? body?.data?.balance);
      if (amount === null) throw quotaError('parse_error', 'Custom WorkBuddy endpoint returned unrecognized payload');
      return buildStatusSnapshot(this, { status: 'ok', kind: 'balance', source: source.source, balance: { amount, currency: 'credits' }, fetchedAt: now });
    }
    let usage;
    try {
      usage = await readWorkBuddyUsage(source.dbFile);
    } catch (err) {
      throw quotaError('parse_error', `读取 WorkBuddy 本地数据库失败 (${String(err?.message || err).slice(0, 80)})`);
    }
    if (!usage.supported) {
      return buildStatusSnapshot(this, {
        status: 'stub',
        kind: 'plan',
        source: source.source,
        statusMessage: 'WorkBuddy 本地数据库中没有 session_usage 表（可能是新版本变更了结构）',
        statusMessageEn: 'The WorkBuddy database has no session_usage table (the schema may have changed)',
        fetchedAt: now,
      });
    }
    return buildStatusSnapshot(this, {
      status: 'telemetry',
      kind: 'telemetry',
      source: source.source,
      plan: { productName: 'WorkBuddy', tier: 'local', tierLabel: 'Local', version: '', level: 'local', validEnd: '', renewAt: '' },
      windows: usage.credits > 0 ? [makeWindow({
        id: 'creditsUsed', shortLabel: '已耗积分', shortLabelEn: 'Credits used', label: '本机已消耗积分', labelEn: 'Credits consumed on this machine',
        usedPercent: 0, used: usage.credits, total: null, unit: 'credits',
      })] : [],
      coverage: 'WorkBuddy 本机消费记录（剩余积分无官方接口）',
      coverageEn: 'WorkBuddy local consumption (no official balance API)',
      statusMessage: 'WorkBuddy 未提供官方余额接口；当前展示本机累计消耗，剩余积分请在 WorkBuddy 应用内查看',
      statusMessageEn: 'WorkBuddy exposes no official balance API; showing local consumption. See the remaining credits in the WorkBuddy app',
      note: `本机共 ${usage.sessions} 个会话、${usage.requests} 条用量记录${usage.credits > 0 ? `、约 ${usage.credits} 积分` : ''}。单击胶囊立即刷新。`,
      noteEn: `${usage.sessions} sessions and ${usage.requests} usage records on this machine${usage.credits > 0 ? `, about ${usage.credits} credits` : ''}. Click chip to refresh.`,
      telemetry: {
        protocol: 'workbuddy', protocolLabel: 'WorkBuddy (local SQLite)', baseHost: 'local',
        todayTokens: 0, todayRequests: 0, totalTokens: 0, totalRequests: usage.requests,
        avgTps: null, avgTtftMs: null, cacheHitPercent: null,
      },
      fetchedAt: now,
    });
  },
};
