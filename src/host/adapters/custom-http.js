/**
 * Multi-protocol custom gateway / relay adapter compiler.
 *
 * Supports 5 protocols out of the box:
 *  - `newapi`  : NewAPI / OneAPI / OneHub / DoneHub / Veloera / VoAPI
 *                (`/api/usage/token` + `/api/status`, fallback to OpenAI `/v1/dashboard/billing/*`)
 *  - `sub2api` : Sub2API (`/v1/usage` — subscription / quota / balance / unrestricted)
 *  - `cpa`     : CPA / CLIProxyAPI / CLIProxyAPIHome / EasyCLIProxyAPI
 *                (official `/v0/management/quota/*` first, then the panel route
 *                `/quota/credentials` and the legacy `/v0/management/usage`)
 *  - `auto`    : Zero-config relay auto-probe (NewAPI → Sub2API → OpenAI Billing → CPA)
 *  - `json`    : Arbitrary JSON endpoint with dot-path field extraction (OpenRouter, SiliconFlow, etc.)
 */
import {
  buildStatusSnapshot,
  clampPct,
  fetchJson,
  getByDotPath,
  makeWindow,
  maybeFetchJson,
  normalizeResetMs,
  quotaError,
  resolveFirstCredential,
  round1,
  round2,
  sha16,
  toNumber,
} from './types.js';
import { isSafeHttpUrl } from '../settings.js';

function normalizeRelayBase(rawUrl) {
  if (!isSafeHttpUrl(rawUrl)) {
    throw quotaError('unsupported', 'Invalid or disallowed relay URL');
  }
  const u = new URL(rawUrl);
  const pathClean = u.pathname.replace(/\/+$/, '');
  const rootPath = pathClean
    .replace(/\/v1\/(chat\/completions|responses|messages|models|usage)$/i, '')
    .replace(/\/v0\/management(\/.*)?$/i, '')
    .replace(/\/api\/usage\/token$/i, '')
    .replace(/\/v1$/i, '');
  const originRoot = `${u.origin}${rootPath}`;
  return {
    origin: u.origin,
    root: originRoot,
    v1Base: `${originRoot}/v1`,
    raw: rawUrl.replace(/\/+$/, ''),
  };
}

function buildAuthHeaders(def, token, extra = {}) {
  const headers = { ...extra };
  if (token && def.authHeader) {
    headers[def.authHeader] = `${def.authPrefix ?? 'Bearer '}${token}`;
  }
  return headers;
}

function billingDateRange(nowMs) {
  const end = new Date(nowMs + 86_400_000);
  const start = new Date(nowMs - 90 * 86_400_000);
  const fmt = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  return `start_date=${fmt(start)}&end_date=${fmt(end)}`;
}

/* ============================================================================
 * Protocol 1: NewAPI / OneAPI (/api/usage/token + /api/status + legacy billing)
 * ========================================================================== */
export function normalizeNewApiTokenUsage(adapter, body, statusBody, { source, now, def }) {
  if (!body || typeof body !== 'object') return null;
  if (body.code === false || body.success === false) return null;
  const d = body.data && typeof body.data === 'object' ? body.data : body;
  if (d.object !== 'token_usage' && d.total_granted === undefined && d.total_available === undefined && d.unlimited_quota === undefined) {
    return null;
  }

  const stData = statusBody?.data && typeof statusBody.data === 'object' ? statusBody.data : null;
  const statusQpu = toNumber(stData?.quota_per_unit);
  const explicitQpu = toNumber(def?.quotaPerUnit);
  const qpu = explicitQpu && explicitQpu > 0 ? explicitQpu : (statusQpu && statusQpu > 0 ? statusQpu : 500_000);

  const rawGranted = toNumber(d.total_granted);
  const rawUsed = toNumber(d.total_used) ?? 0;
  const rawAvail = toNumber(d.total_available);
  const unlimited = d.unlimited_quota === true;
  const tokenName = typeof d.name === 'string' && d.name.trim() ? d.name.trim() : def.name;
  const expSec = toNumber(d.expires_at);
  const expiresMs = expSec && expSec > 0 ? normalizeResetMs(expSec) : null;
  const validEnd = expiresMs ? new Date(expiresMs).toISOString().slice(0, 10) : '';

  // NewAPI upstream returns integer internal quota units (500,000 = $1) whereas some
  // forks (e.g. ProAPI) return decimal USD floats directly.
  const hasDecimalFloat = (rawGranted !== null && !Number.isInteger(rawGranted))
    || (rawAvail !== null && !Number.isInteger(rawAvail))
    || !Number.isInteger(rawUsed);
  const looksLikeQuotaUnits = explicitQpu > 0
    || statusQpu > 0
    || (!hasDecimalFloat && ((rawGranted ?? 0) >= 1_000 || (rawAvail ?? 0) >= 1_000 || rawUsed >= 1_000));
  const scale = looksLikeQuotaUnits ? qpu : 1;
  const currency = typeof stData?.currency === 'string' && stData.currency
    ? stData.currency.toUpperCase()
    : (stData?.quota_display_type === 'CNY' ? 'CNY' : 'USD');

  const usedAmt = round2(rawUsed / scale);
  const availAmt = rawAvail !== null ? round2(rawAvail / scale) : null;
  const grantedAmt = rawGranted !== null ? round2(rawGranted / scale) : (availAmt !== null ? round2(usedAmt + availAmt) : null);

  if (unlimited) {
    return buildStatusSnapshot(adapter, {
      status: 'ok',
      kind: 'plan',
      source,
      plan: { productName: `${tokenName} (无限令牌)`, version: 'NewAPI', level: 'unlimited', validEnd, renewAt: '' },
      windows: [makeWindow({
        id: 'plan',
        shortLabel: '无限',
        shortLabelEn: 'Unlim',
        label: '令牌额度（无限）',
        labelEn: 'Token quota (unlimited)',
        usedPercent: 0,
        remainingPercent: 100,
        used: usedAmt,
        unit: currency,
        resetsAt: expiresMs,
        expires: Boolean(expiresMs),
      })],
      coverage: `${def.name} · 已用 ${currency === 'CNY' ? '¥' : '$'}${usedAmt}`,
      coverageEn: `${def.name} · Used ${currency === 'CNY' ? '¥' : '$'}${usedAmt}`,
      note: def.note || 'NewAPI 令牌设为无限额度（实际仍受站点账户余额限制）。单击胶囊立即刷新。',
      noteEn: def.note || 'NewAPI token has unlimited quota (still bounded by account balance). Click chip to refresh.',
      fetchedAt: now,
    });
  }

  if (grantedAmt !== null && grantedAmt >= 0 && availAmt !== null) {
    const usedPct = grantedAmt > 0 ? round1(clampPct((usedAmt / grantedAmt) * 100)) : (availAmt > 0 ? 0 : 100);
    const remPct = round1(clampPct(100 - usedPct));
    return buildStatusSnapshot(adapter, {
      status: 'ok',
      kind: 'balance',
      source,
      plan: { productName: tokenName, version: 'NewAPI', level: '', validEnd, renewAt: '' },
      balance: {
        amount: availAmt,
        currency,
        parts: [
          { label: '总额', labelEn: 'Granted', amount: grantedAmt },
          { label: '已用', labelEn: 'Used', amount: usedAmt },
        ],
      },
      windows: [makeWindow({
        id: 'plan',
        shortLabel: '额度',
        shortLabelEn: 'Quota',
        label: '令牌额度',
        labelEn: 'Token quota',
        usedPercent: usedPct,
        remainingPercent: remPct,
        used: usedAmt,
        remaining: availAmt,
        total: grantedAmt,
        unit: currency,
        resetsAt: expiresMs,
        expires: Boolean(expiresMs),
      })],
      coverage: `${def.name} (${tokenName})`,
      coverageEn: `${def.name} (${tokenName})`,
      note: def.note || '数据来自 NewAPI /api/usage/token。单击胶囊立即刷新。',
      noteEn: def.note || 'Quota from NewAPI /api/usage/token. Click chip to refresh.',
      fetchedAt: now,
    });
  }

  return null;
}

async function fetchOpenAiLegacyBilling(adapter, base, headers, { signal, fetchImpl, source, now, def }) {
  const sub = await maybeFetchJson(`${base.v1Base}/dashboard/billing/subscription`, { headers, signal, fetchImpl });
  if (!sub || typeof sub !== 'object') return null;
  const hard = toNumber(sub.hard_limit_usd ?? sub.system_hard_limit_usd);
  if (hard === null || hard < 0) return null;

  const accessUntil = toNumber(sub.access_until);
  const expiresMs = accessUntil && accessUntil > 0 ? normalizeResetMs(accessUntil) : null;
  const validEnd = expiresMs ? new Date(expiresMs).toISOString().slice(0, 10) : '';

  if (hard >= 1e8) {
    return buildStatusSnapshot(adapter, {
      status: 'ok',
      kind: 'plan',
      source: `${source} (billing)`,
      plan: { productName: `${def.name} (无限额度)`, version: '', level: 'unlimited', validEnd, renewAt: '' },
      windows: [makeWindow({
        id: 'plan',
        shortLabel: '无限',
        shortLabelEn: 'Unlim',
        label: '令牌额度（无限）',
        labelEn: 'Unlimited quota',
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: expiresMs,
        expires: Boolean(expiresMs),
      })],
      coverage: def.name,
      coverageEn: def.name,
      note: def.note || '中转站返回无限额度（/v1/dashboard/billing/subscription）。单击胶囊立即刷新。',
      noteEn: def.note || 'Relay reports unlimited quota. Click chip to refresh.',
      fetchedAt: now,
    });
  }

  const usage = await maybeFetchJson(
    `${base.v1Base}/dashboard/billing/usage?${billingDateRange(now)}`,
    { headers, signal, fetchImpl },
  );
  const cents = toNumber(usage?.total_usage);
  const usedUsd = cents !== null && cents >= 0 ? round2(cents / 100) : 0;
  const remainingUsd = round2(Math.max(0, hard - usedUsd));
  const usedPct = hard > 0 ? round1(clampPct((usedUsd / hard) * 100)) : 100;

  return buildStatusSnapshot(adapter, {
    status: 'ok',
    kind: 'balance',
    source: `${source} (billing)`,
    plan: { productName: def.name, version: 'OneAPI/NewAPI', level: '', validEnd, renewAt: '' },
    balance: {
      amount: remainingUsd,
      currency: 'USD',
      parts: [
        { label: '总额', labelEn: 'Limit', amount: round2(hard) },
        { label: '已用', labelEn: 'Used', amount: usedUsd },
      ],
    },
    windows: [makeWindow({
      id: 'plan',
      shortLabel: '额度',
      shortLabelEn: 'Quota',
      label: '中转额度',
      labelEn: 'Relay quota',
      usedPercent: usedPct,
      remainingPercent: round1(clampPct(100 - usedPct)),
      used: usedUsd,
      remaining: remainingUsd,
      total: round2(hard),
      unit: 'USD',
      resetsAt: expiresMs,
      expires: Boolean(expiresMs),
    })],
    coverage: def.name,
    coverageEn: def.name,
    note: def.note || '数据来自 OpenAI 兼容账单接口 (/v1/dashboard/billing/*)。单击胶囊立即刷新。',
    noteEn: def.note || 'Quota from OpenAI-compatible billing endpoints. Click chip to refresh.',
    fetchedAt: now,
  });
}

async function fetchNewApi(adapter, base, headers, opts) {
  const statusPromise = maybeFetchJson(`${base.root}/api/status`, {
    headers: {},
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  });

  let tokenBody = null;
  let lastErr = null;
  for (const p of ['/api/usage/token', '/api/usage/token/']) {
    try {
      tokenBody = await fetchJson(`${base.root}${p}`, {
        headers,
        signal: opts.signal,
        fetchImpl: opts.fetchImpl,
      });
      break;
    } catch (err) {
      if (err?.quotaCode === 'caller_aborted' || opts.signal?.aborted) throw err;
      if (err?.quotaCode === 'auth_failed' || err?.quotaCode === 'rate_limited') { lastErr = err; break; }
      if (err?.httpStatus && err.httpStatus >= 500) { lastErr = err; break; }
      if (err?.httpStatus && err.httpStatus !== 404 && err.httpStatus !== 405 && err?.quotaCode !== 'parse_error') {
        lastErr = err;
        break;
      }
    }
  }
  const statusBody = await statusPromise;
  const normalized = normalizeNewApiTokenUsage(adapter, tokenBody, statusBody, opts);
  if (normalized) return normalized;

  // Fallback to OpenAI-compatible /v1/dashboard/billing/subscription + /usage
  const legacy = await fetchOpenAiLegacyBilling(adapter, base, headers, opts);
  if (legacy) return legacy;

  if (lastErr) throw lastErr;
  return null;
}

/** Money the way this file already writes it in coverage lines: `$12.5`, `¥3`. */
function formatMoney(amount, currency) {
  if (currency === 'CNY') return `¥${amount}`;
  if (currency !== 'USD') return `${amount} ${currency}`;
  return `$${amount}`;
}

/**
 * Standard id and labels for a short window code (`5h`, `1d`, `7d`, `30d`) such
 * as Sub2API rate limits and CLIProxyAPI quota plugins send; null for the rest.
 */
function rateWindowMeta(raw) {
  const w = String(raw || '').toLowerCase();
  if (w === '5h') return { id: 'fiveHour', shortLabel: '5时', shortLabelEn: '5h', label: '5小时窗口', labelEn: '5-hour window' };
  if (w === '1d' || w === 'daily') return { id: 'daily', shortLabel: '今日', shortLabelEn: '1d', label: '每日窗口', labelEn: 'Daily window' };
  if (w === '7d' || w === 'weekly') return { id: 'weekly', shortLabel: '7天', shortLabelEn: '7d', label: '本周窗口', labelEn: 'Weekly window' };
  if (w === '30d' || w === 'month' || w === 'monthly') return { id: 'monthly', shortLabel: '月度', shortLabelEn: 'Mo', label: '月度窗口', labelEn: 'Monthly window' };
  return null;
}

/** `fn` over `items`, at most `limit` in flight, results in input order. */
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

/** Expiry as a card line: the date, plus the days left when the response counts them. */
function pushExpiryFact(facts, expiresAt, days) {
  const ms = normalizeResetMs(expiresAt);
  if (typeof ms !== 'number') return;
  const gone = days !== null && days <= 0;
  facts.push({
    label: '到期时间',
    labelEn: 'Expires',
    value: new Date(ms).toISOString().slice(0, 10),
    sub: days === null ? '' : (gone ? '已过期' : `还剩 ${days} 天`),
    subEn: days === null ? '' : (gone ? 'expired' : `${days} days left`),
  });
}

const sub2ApiUnrestricted = (mode) => mode === 'unrestricted' || mode === 'unlimited';

/**
 * Real account wallet returned by Sub2API /v1/usage. The explicit `balance` field wins.
 * Without one, an unrestricted / balance-only key with no subscription reports its
 * top-level `remaining` as the wallet. `quota.remaining` is key quota headroom, never a wallet.
 */
function sub2ApiAccountWallet(body) {
  const explicit = toNumber(body.balance);
  if (explicit !== null) return explicit;
  const subscription = body.subscription && typeof body.subscription === 'object' ? body.subscription : null;
  if (!subscription && (sub2ApiUnrestricted(body.mode) || body.mode === 'balance')) return toNumber(body.remaining);
  return null;
}

function sub2ApiAccountBalance(body, currency) {
  const wallet = sub2ApiAccountWallet(body);
  return wallet === null ? null : { amount: round2(wallet), currency, note: 'account-wallet' };
}

/**
 * What one `/v1/usage` response carries beyond its windows, as card lines: the
 * key's total quota and expiry, today's and total requests and spend
 * (`actual_cost` before `cost`), and for an unrestricted key the wallet balance
 * or the subscription's period limits. A field the response leaves out adds nothing.
 */
function buildSub2ApiFacts(body, currency) {
  const facts = [];
  const fmt = (amount) => formatMoney(round2(amount), currency);
  const quota = body.quota && typeof body.quota === 'object' ? body.quota : null;
  const subscription = body.subscription && typeof body.subscription === 'object' ? body.subscription : null;

  const limit = toNumber(quota?.limit);
  const used = toNumber(quota?.used);
  const remaining = toNumber(quota?.remaining);
  if (limit !== null && limit > 0) {
    facts.push({
      label: 'Key 总额度',
      labelEn: 'Key quota',
      value: `${fmt(used ?? 0)} / ${fmt(limit)}`,
      sub: remaining !== null ? `剩余 ${fmt(remaining)}` : '',
      subEn: remaining !== null ? `${fmt(remaining)} left` : '',
    });
  }

  if (subscription) {
    // An unrestricted subscription reports one flat `*_usage_usd` / `*_limit_usd` pair per period.
    const left = toNumber(body.remaining);
    if (left !== null) facts.push({ label: '订阅剩余额度', labelEn: 'Subscription remaining', value: fmt(left) });
    for (const [period, label, labelEn] of [
      ['daily', '每日限额', 'Daily limit'],
      ['weekly', '每周限额', 'Weekly limit'],
      ['monthly', '每月限额', 'Monthly limit'],
    ]) {
      const periodLimit = toNumber(subscription[`${period}_limit_usd`]);
      const periodUsed = toNumber(subscription[`${period}_usage_usd`]);
      if (periodLimit === null || periodLimit <= 0 || periodUsed === null) continue;
      facts.push({ label, labelEn, value: `${fmt(periodUsed)} / ${fmt(periodLimit)}`, sub: `${round1(clampPct((periodUsed / periodLimit) * 100))}%` });
    }
    pushExpiryFact(facts, subscription.expires_at, null);
  }
  // The real account wallet, from the same source as snapshot.balance (`quota.remaining` is not one).
  const wallet = sub2ApiAccountWallet(body);
  if (wallet !== null) facts.push({ label: '钱包余额', labelEn: 'Wallet balance', value: fmt(wallet) });

  pushExpiryFact(facts, body.expires_at, toNumber(body.days_until_expiry));

  for (const [key, label, labelEn] of [['today', '今日用量', 'Today'], ['total', '累计用量', 'Total']]) {
    const usage = body.usage && typeof body.usage === 'object' ? body.usage[key] : null;
    const requests = toNumber(usage?.requests);
    const cost = toNumber(usage?.actual_cost ?? usage?.cost);
    if (requests === null && cost === null) continue;
    facts.push({
      label,
      labelEn,
      value: requests !== null ? `${requests} 次请求` : fmt(cost),
      valueEn: requests !== null ? `${requests} requests` : fmt(cost),
      sub: requests !== null && cost !== null ? fmt(cost) : '',
    });
  }
  return facts;
}

/* ============================================================================
 * Protocol 2: Sub2API (/v1/usage)
 * ========================================================================== */
export function normalizeSub2ApiUsage(adapter, body, { source, now, def }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (body.isValid === false) throw quotaError('auth_failed', 'Sub2API key invalid or disabled');
  if (!('isValid' in body) && !('mode' in body)) return null;
  if (body.isValid !== true) return null;

  const mode = String(body.mode || '');
  const unit = body.unit == null && mode === 'quota_limited' ? 'USD' : (body.unit || 'USD');
  const currency = unit === 'credits' ? 'CR' : unit;
  const planText = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
  const planName = planText(body.planName);
  const windows = [];
  // Real unlimited plans are marked `unlimited`; finite modes keep their own level.
  const level = sub2ApiUnrestricted(mode) ? 'unlimited' : mode;
  const keyLimit = toNumber(body.quota?.limit);
  const remaining = toNumber(body.quota?.remaining);
  const keyUsed = toNumber(body.quota?.used) ?? (remaining !== null && keyLimit !== null ? Math.max(0,keyLimit-remaining) : null);
  if (level !== 'unlimited' && keyLimit > 0 && keyUsed !== null) {
    windows.push(makeWindow({id:'keyQuota', shortLabel:'密钥', shortLabelEn:'Key', label:'令牌额度', labelEn:'Token quota',
      used:keyUsed, remaining:remaining ?? Math.max(0,keyLimit-keyUsed), total:keyLimit, unit:currency}));
  }

  if (Array.isArray(body.rate_limits)) {
    for (const rl of body.rate_limits) {
      const lim = toNumber(rl?.limit);
      const used = toNumber(rl?.used);
      const rem = toNumber(rl?.remaining);
      if (lim === null || lim <= 0 || used === null) continue;
      const wRaw = String(rl.window || '').toLowerCase();
      const known = rateWindowMeta(wRaw);
      const wId = known ? known.id : (wRaw || 'plan');
      const meta = known
        ? [known.shortLabel, known.shortLabelEn, known.label, known.labelEn]
        : [wId.slice(0, 6), wId.slice(0, 6), `${wId} 窗口`, `${wId} window`];
      windows.push(makeWindow({
        id: wId,
        shortLabel: meta[0],
        shortLabelEn: meta[1],
        label: meta[2],
        labelEn: meta[3],
        usedPercent: round1(clampPct((used / lim) * 100)),
        used: round2(used),
        remaining: rem !== null ? round2(rem) : round2(Math.max(0, lim - used)),
        total: round2(lim),
        unit: currency,
        resetsAt: rl.reset_at ?? null,
      }));
    }
  }

  if (body.subscription && typeof body.subscription === 'object') {
    const sub = body.subscription;
    for (const [k, id, sZh, sEn, lZh, lEn] of [
      ['daily', 'daily', '今日', '1d', '每日订阅', 'Daily limit'],
      ['weekly', 'weekly', '7天', '7d', '每周订阅', 'Weekly limit'],
      ['monthly', 'monthly', '月度', 'Mo', '月度订阅', 'Monthly limit'],
    ]) {
      const entry = sub[k];
      if (!entry || typeof entry !== 'object') continue;
      const lim = toNumber(entry.limit);
      const used = toNumber(entry.used);
      if (lim === null || lim <= 0 || used === null) continue;
      windows.push(makeWindow({
        id,
        shortLabel: sZh,
        shortLabelEn: sEn,
        label: lZh,
        labelEn: lEn,
        usedPercent: round1(clampPct((used / lim) * 100)),
        used: round2(used),
        remaining: round2(Math.max(0, lim - used)),
        total: round2(lim),
        unit: currency,
        resetsAt: entry.reset_at ?? entry.resets_at ?? null,
      }));
    }
  }

  if (windows.length > 0) {
    return buildStatusSnapshot(adapter, {
      status: 'ok',
      kind: 'plan',
      source: `${source} (sub2api)`,
      plan: { productName: planName || planText(body.plan_name) || def.name, version: 'Sub2API', level, validEnd: '', renewAt: '' },
      windows,
      balance: sub2ApiAccountBalance(body, currency),
      facts: buildSub2ApiFacts(body, currency),
      coverage: def.name,
      coverageEn: def.name,
      note: def.note || '数据来自 Sub2API /v1/usage。单击胶囊立即刷新。',
      noteEn: def.note || 'Quota from Sub2API /v1/usage. Click chip to refresh.',
      fetchedAt: now,
    });
  }

  if (mode === 'balance' || mode === 'quota' || mode === 'quota_limited') {
    const account = sub2ApiAccountBalance(body, currency);
    if (account) {
      return buildStatusSnapshot(adapter, {
        status: 'ok',
        kind: 'balance',
        source: `${source} (sub2api)`,
        plan: { productName: def.name, version: 'Sub2API', level, validEnd: '', renewAt: '' },
        balance: account,
        facts: buildSub2ApiFacts(body, currency),
        coverage: def.name,
        coverageEn: def.name,
        note: def.note || '数据来自 Sub2API /v1/usage。单击胶囊立即刷新。',
        noteEn: def.note || 'Balance from Sub2API /v1/usage. Click chip to refresh.',
        fetchedAt: now,
      });
    }
  }

  if (sub2ApiUnrestricted(mode)) {
    return buildStatusSnapshot(adapter, {
      status: 'ok',
      kind: 'plan',
      source: `${source} (sub2api)`,
      plan: { productName: planName ? `${def.name} · ${planName}` : `${def.name} (无限制)`, version: 'Sub2API', level: 'unlimited', validEnd: '', renewAt: '' },
      windows: [makeWindow({ id: 'plan', shortLabel: '无限', shortLabelEn: 'Unlim', label: '无限制套餐', labelEn: 'Unrestricted', usedPercent: 0, remainingPercent: 100 })],
      balance: sub2ApiAccountBalance(body, currency),
      facts: buildSub2ApiFacts(body, currency),
      coverage: def.name,
      coverageEn: def.name,
      fetchedAt: now,
    });
  }

  return null;
}

async function fetchSub2Api(adapter, base, headers, opts) {
  let body = null;
  try {
    body = await fetchJson(`${base.v1Base}/usage`, {
      headers,
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    });
  } catch (err) {
    if (err?.quotaCode === 'caller_aborted' || opts.signal?.aborted) throw err;
    if (err?.quotaCode === 'auth_failed' || err?.quotaCode === 'rate_limited') throw err;
    if (err?.httpStatus && err.httpStatus >= 500) throw err;
    return null;
  }
  return normalizeSub2ApiUsage(adapter, body, opts);
}

/* ============================================================================
 * Protocol 3: CPA (CLIProxyAPI / CLIProxyAPIHome / EasyCLIProxyAPI)
 * ========================================================================== */
/** The credential family a model id belongs to, by provider name (`claude`, `codex`, `gemini`…). */
function cpaProviderMatchesModel(provider, modelLower) {
  const p = String(provider || '').toLowerCase();
  if (!p) return false;
  if (modelLower.includes('claude') && p.includes('claude')) return true;
  if ((modelLower.includes('codex') || modelLower.includes('gpt')) && p.includes('codex')) return true;
  if (modelLower.includes('gemini') && (p.includes('gemini') || p.includes('antigravity'))) return true;
  if (modelLower.includes('kimi') && p.includes('kimi')) return true;
  if (modelLower.includes('grok') && (p.includes('xai') || p.includes('grok'))) return true;
  return false;
}

export function normalizeCpaResponse(adapter, credBody, usageBody, { source, now, def, matchCtx }) {
  // 1. CLIProxyAPIHome / CPAMP `/quota/credentials` — upstream subscription windows
  const items = Array.isArray(credBody?.items)
    ? credBody.items
    : (Array.isArray(credBody?.credentials) ? credBody.credentials : (Array.isArray(credBody?.data) ? credBody.data : null));

  if (items && items.length > 0) {
    const pick = items.find((c) => cpaProviderMatchesModel(c?.provider, String(matchCtx?.modelId || '').toLowerCase())) || items[0];

    const rawWins = Array.isArray(pick?.windows)
      ? pick.windows
      : (Array.isArray(pick?.quota?.windows) ? pick.quota.windows : []);
    const windows = [];
    for (const w of rawWins.slice(0, 2)) {
      const u = toNumber(w?.used_percent ?? w?.usedPercent ?? w?.utilization);
      const r = toNumber(w?.remaining_percent ?? w?.remainingPercent);
      if (u === null && r === null) continue;
      const isWeekly = /7d|week/i.test(String(w?.window || w?.id || w?.label || ''));
      windows.push(makeWindow({
        id: isWeekly ? 'weekly' : (windows.length === 0 ? 'fiveHour' : 'weekly'),
        shortLabel: isWeekly ? '7天' : '5时',
        shortLabelEn: isWeekly ? '7d' : '5h',
        label: w?.label || (isWeekly ? '本周窗口' : '5小时窗口'),
        labelEn: w?.label || (isWeekly ? 'Weekly window' : '5-hour window'),
        usedPercent: u,
        remainingPercent: r,
        resetsAt: w?.reset_at ?? w?.resets_at ?? w?.resetsAt ?? null,
      }));
    }
    if (windows.length > 0) {
      return buildStatusSnapshot(adapter, {
        status: 'ok',
        kind: 'plan',
        source: `${source} (cpa)`,
        plan: {
          productName: `${def.name}${pick?.provider ? ` · ${pick.provider}` : ''}`,
          version: 'CPA',
          level: String(pick?.quota_status || ''),
          validEnd: '',
          renewAt: '',
        },
        windows,
        coverage: `${def.name} 上游凭据池 (${items.length} 凭据)`,
        coverageEn: `${def.name} upstream pool (${items.length} credentials)`,
        note: def.note || '数据来自 CLIProxyAPI /quota/credentials。单击胶囊立即刷新。',
        noteEn: def.note || 'Quota from CLIProxyAPI /quota/credentials. Click chip to refresh.',
        fetchedAt: now,
      });
    }
  }

  // 2. CLIProxyAPI / Pro `/v0/management/usage` — live proxy request & token telemetry
  const u = usageBody?.usage && typeof usageBody.usage === 'object' ? usageBody.usage : usageBody;
  if (u && typeof u === 'object' && (toNumber(u.total_requests) !== null || toNumber(u.total_tokens) !== null)) {
    const reqs = toNumber(u.total_requests) ?? 0;
    const ok = toNumber(u.success_count) ?? reqs;
    const fail = toNumber(u.failure_count) ?? Math.max(0, reqs - ok);
    const tokens = toNumber(u.total_tokens) ?? 0;
    const okPct = reqs > 0 ? round1((ok / reqs) * 100) : 100;
    return buildStatusSnapshot(adapter, {
      status: 'ok',
      kind: 'plan',
      source: `${source} (cpa-mgmt)`,
      plan: { productName: def.name, version: 'CLIProxyAPI', level: '', validEnd: '', renewAt: '' },
      windows: [makeWindow({
        id: 'plan',
        shortLabel: 'CPA',
        shortLabelEn: 'CPA',
        label: '代理累计请求',
        labelEn: 'Proxy requests',
        usedPercent: reqs > 0 ? round1(clampPct((fail / reqs) * 100)) : 0,
        remainingPercent: okPct,
        used: reqs,
        total: reqs || 1,
      unit: `reqs · ${Math.round(tokens).toLocaleString()} tok`,
      })],
      coverage: `${def.name} · 请求 ${reqs} (失败 ${fail}) · Token ${Math.round(tokens).toLocaleString()}`,
      coverageEn: `${def.name} · ${reqs} reqs (${fail} failed) · ${Math.round(tokens).toLocaleString()} tokens`,
      note: def.note || '数据来自 CLIProxyAPI 旧版接口 /v0/management/usage（代理累计用量）。上游 5h/7d 剩余窗口来自 /v0/management/quota，需要远程管理密钥。',
      noteEn: def.note || 'Usage from the legacy CLIProxyAPI /v0/management/usage route. Upstream 5h/7d windows come from /v0/management/quota and need the management key.',
      fetchedAt: now,
    });
  }

  return null;
}

/* ----------------------------------------------------------------------------
 * Official CLIProxyAPI quota routes (read-only)
 *
 * Upstream CLIProxyAPI reports per-credential quota through plugin routes under
 * `/v0/management`: `GET quota/providers` lists the quota plugins, `GET
 * auth-files` flags the credentials they cover, and `POST quota/fetch` returns
 * one normalized payload per credential. `/quota/reset` and `/usage-queue`
 * (which pops queued records) are write-side routes and are never called.
 * ------------------------------------------------------------------------- */
const CPA_MAX_QUOTA_CREDENTIALS = 8;
const CPA_QUOTA_CONCURRENCY = 4;

/**
 * `buildAuthFileEntryLocked` sets `supports_quota: true` on a credential that a
 * quota plugin (or, on the v0 routes, a declarative `quota_probe`) can report
 * for. Its `quota` object is written on every entry and only holds passive
 * observations, so it is not a capability signal.
 */
function cpaCredentialSupportsQuota(file) {
  if (!file || typeof file !== 'object') return false;
  if (file.disabled === true || file.status === 'disabled') return false;
  if (typeof file.auth_index !== 'string' || !file.auth_index.trim()) return false;
  return file.supports_quota === true;
}

/** `label` when the operator set one, else the auth file name without its `.json` suffix. */
function cpaCredentialName(file) {
  const label = String(file.label || '').trim();
  if (label) return label;
  return String(file.name || '').trim().replace(/\.json$/i, '') || String(file.provider || file.auth_index || '').trim();
}

/** The provider while it is unique among the reported credentials, else the name (two accounts of one provider). */
function cpaCredentialShortName(file, providerCounts) {
  const provider = String(file?.provider || '').trim().toLowerCase();
  return (provider && providerCounts.get(provider) === 1 ? provider : cpaCredentialName(file)).slice(0, 10);
}

/** A `summary` metric the plugin published (balance, credits left…), formatted the way it declares. */
function cpaSummaryFact(metric, owner) {
  const value = toNumber(metric?.value);
  const label = String(metric?.label || '').trim();
  if (value === null || !label) return null;
  const code = String(metric.currency || '').trim().toUpperCase();
  const text = metric.format === 'currency' && code
    ? formatMoney(round2(value), code)
    : `${round2(value)}${metric.unit ? ` ${metric.unit}` : ''}`;
  return { label: `${owner} · ${label}`, labelEn: `${owner} · ${label}`, value: text };
}

/**
 * Windows and facts for every credential that answered. The credential serving
 * the current model comes first (see the sort in `fetchCpaOfficialQuota`), so
 * the chip's two windows are the relevant ones, and it takes the standard
 * window ids the chip and the status bar look up; every other window gets a
 * derived id so ids never collide.
 */
function buildCpaOfficialSnapshot(adapter, entries, { source, now, def, candidateCount }) {
  const windows = [];
  const facts = [];
  const taken = new Set();
  const summaries = [];
  const providerCounts = new Map();
  for (const entry of entries) {
    const provider = String(entry.file.provider || '').trim().toLowerCase();
    providerCounts.set(provider, (providerCounts.get(provider) || 0) + 1);
  }

  entries.forEach((entry) => {
    const { file, quota } = entry;
    const name = cpaCredentialName(file);
    const short = cpaCredentialShortName(file, providerCounts);
    const subscription = quota.subscription && typeof quota.subscription === 'object' ? quota.subscription : {};
    const plan = [subscription.plan, subscription.tierName].map((v) => String(v || '').trim()).filter(Boolean).join(' · ');
    if (plan) facts.push({ label: name, labelEn: name, value: plan });

    // One window per bucket with a usable `remainingFraction` (0–1), the rule the Antigravity adapter uses.
    (Array.isArray(quota.groups) ? quota.groups : []).forEach((group, groupIndex) => {
      (Array.isArray(group?.buckets) ? group.buckets : []).forEach((bucket, bucketIndex) => {
        const fraction = toNumber(bucket?.remainingFraction);
        if (fraction === null || fraction < 0 || fraction > 1) return;
        const code = String(bucket?.window || '').toLowerCase();
        const meta = rateWindowMeta(code);
        const title = (code || String(bucket?.description || '').trim() || `window ${bucketIndex + 1}`).slice(0, 24);
        let id = null;
        if (meta && !taken.has(meta.id)) {
          id = meta.id;
        } else {
          id = `cpa_${sha16(`${file.auth_index}:${group?.displayName || ''}:${code}:${groupIndex}:${bucketIndex}`).slice(0, 8)}`;
          if (taken.has(id)) return;
        }
        taken.add(id);
        const window = makeWindow({
          id,
          shortLabel: `${short} ${meta ? meta.shortLabel : title.slice(0, 6)}`,
          shortLabelEn: `${short} ${meta ? meta.shortLabelEn : title.slice(0, 6)}`,
          label: `${name} · ${meta ? meta.label : `${title} 窗口`}`,
          labelEn: `${name} · ${meta ? meta.labelEn : `${title} window`}`,
          remainingPercent: clampPct(fraction * 100),
          resetsAt: bucket?.resetTime ?? null,
        });
        if (window) windows.push(window);
      });
    });

    summaries.push((Array.isArray(quota.summary) ? quota.summary : []).map((metric) => cpaSummaryFact(metric, name)).filter(Boolean));
  });

  // Plan lines come first; summary metrics then take turns so one verbose plugin cannot use up the 12-line budget.
  for (let depth = 0; facts.length < 12; depth += 1) {
    let added = false;
    for (const metrics of summaries) {
      if (metrics[depth] && facts.length < 12) {
        facts.push(metrics[depth]);
        added = true;
      }
    }
    if (!added) break;
  }

  if (windows.length === 0 && facts.length === 0) return null;

  const lead = entries[0];
  const subscription = lead.quota.subscription && typeof lead.quota.subscription === 'object' ? lead.quota.subscription : {};
  const leadShort = cpaCredentialShortName(lead.file, providerCounts);
  return buildStatusSnapshot(adapter, {
    status: 'ok',
    kind: 'plan',
    source: `${source} (cpa-quota)`,
    plan: {
      productName: entries.length > 1 ? `${def.name} · ${leadShort} +${entries.length - 1}` : `${def.name} · ${leadShort}`,
      version: 'CLIProxyAPI',
      tier: String(subscription.tierId || '').trim().toLowerCase(),
      tierLabel: String(subscription.tierName || subscription.plan || '').trim(),
      level: String(subscription.plan || '').trim(),
      validEnd: '',
      renewAt: '',
    },
    windows,
    facts,
    coverage: `${def.name} 上游凭据额度 (${entries.length}/${candidateCount} 凭据)`,
    coverageEn: `${def.name} upstream credentials (${entries.length}/${candidateCount})`,
    note: def.note || '数据来自 CLIProxyAPI 管理接口 /v0/management/quota（只读查询，不会调用 /quota/reset）。单击胶囊立即刷新。',
    noteEn: def.note || 'Quota from the CLIProxyAPI management API /v0/management/quota (read-only; /quota/reset is never called). Click chip to refresh.',
    fetchedAt: now,
  });
}

/**
 * Quota of every credential the upstream can report for. Returns no snapshot
 * whenever the server does not offer these routes (404 / 501 / no provider) or
 * nothing could be fetched, so the caller falls back to the panel and legacy
 * routes unchanged; `hint` then says what the management API did answer.
 */
async function fetchCpaOfficialQuota(adapter, base, cpaHeaders, opts) {
  const outcome = { snapshot: null, hint: '' };
  // Only a caller abort ends the whole fetch; every other failure falls back to the legacy routes.
  const fallBack = (err) => {
    if (err?.quotaCode === 'caller_aborted' || opts.signal?.aborted) throw err;
    const status = toNumber(err?.httpStatus);
    if (status === 401 || status === 403) {
      outcome.hint = `已连上 CLIProxyAPI 管理接口，但所填密钥被拒绝（HTTP ${status}）：查询额度需要远程管理的 Management Key，而不是调用模型用的 API Key`;
    }
    return null;
  };
  const request = async (path, extra = {}) => {
    try {
      return await fetchJson(`${base.root}/v0/management${path}`, {
        headers: cpaHeaders, signal: opts.signal, fetchImpl: opts.fetchImpl, ...extra,
      });
    } catch (err) {
      return fallBack(err);
    }
  };

  const providers = await request('/quota/providers');
  const providerList = Array.isArray(providers) ? providers : providers?.providers;
  if (!Array.isArray(providerList)) return outcome;
  if (providerList.length === 0) {
    outcome.hint = '已连上 CLIProxyAPI 管理接口，但服务端没有可用的额度提供方（quota/providers 为空）';
    return outcome;
  }

  const authFiles = await request('/auth-files');
  if (authFiles === null) return outcome;
  const modelLower = String(opts.matchCtx?.modelId || '').toLowerCase();
  const candidates = (Array.isArray(authFiles?.files) ? authFiles.files : [])
    .filter(cpaCredentialSupportsQuota)
    // The credential serving the current model leads: the chip shows the first two windows.
    .sort((a, b) => Number(cpaProviderMatchesModel(b.provider, modelLower)) - Number(cpaProviderMatchesModel(a.provider, modelLower)))
    .slice(0, CPA_MAX_QUOTA_CREDENTIALS);
  if (candidates.length === 0) {
    outcome.hint = '已连上 CLIProxyAPI 管理接口，但没有可查询额度的凭据（凭据需处于启用状态且有额度插件支持）';
    return outcome;
  }

  const fetched = await mapWithConcurrency(candidates, CPA_QUOTA_CONCURRENCY, async (file) => {
    // `auth_index` alone is enough: the server picks the same plugin that made the credential `supports_quota`.
    const quota = await request('/quota/fetch', {
      method: 'POST',
      headers: { ...cpaHeaders, 'content-type': 'application/json' },
      body: { auth_index: file.auth_index, ...(file.provider ? { provider: file.provider } : {}) },
    });
    return quota && typeof quota === 'object' && !Array.isArray(quota) ? { file, quota } : null;
  });
  const entries = fetched.filter(Boolean);
  if (entries.length === 0) return outcome;

  outcome.snapshot = buildCpaOfficialSnapshot(adapter, entries, {
    source: opts.source, now: opts.now, def: opts.def, candidateCount: candidates.length,
  });
  return outcome;
}

async function fetchCpa(adapter, base, headers, opts) {
  const cpaHeaders = { ...headers };
  if (opts.token && !cpaHeaders['X-Management-Key']) {
    cpaHeaders['X-Management-Key'] = opts.token;
  }

  let authErr = null;
  let credBody = null;
  let usageBody = null;

  // The official routes sit behind the management auth, so they are only probed with a key at hand.
  let officialHint = '';
  if (Object.keys(cpaHeaders).some((name) => /^(x-management-key|authorization)$/i.test(name))) {
    const official = await fetchCpaOfficialQuota(adapter, base, cpaHeaders, opts);
    if (official.snapshot) return official.snapshot;
    officialHint = official.hint;
  }

  for (const p of ['/quota/credentials', '/v0/management/quota/credentials']) {
    try {
      credBody = await fetchJson(`${base.root}${p}`, {
        headers: cpaHeaders,
        signal: opts.signal,
        fetchImpl: opts.fetchImpl,
      });
      if (credBody) break;
    } catch (err) {
      if (err?.quotaCode === 'auth_failed') authErr = err;
    }
  }

  if (!credBody) {
    try {
      usageBody = await fetchJson(`${base.root}/v0/management/usage`, {
        headers: cpaHeaders,
        signal: opts.signal,
        fetchImpl: opts.fetchImpl,
      });
    } catch (err) {
      if (err?.quotaCode === 'auth_failed') authErr = err;
    }
  }

  const normalized = normalizeCpaResponse(adapter, credBody, usageBody, opts);
  if (normalized) return normalized;

  // Only run relay billing fallbacks in explicit `cpa` mode; `auto` mode already ran them before CPA.
  if (opts.allowRelayFallback !== false) {
    const fallback = (await fetchNewApi(adapter, base, headers, opts))
      || (await fetchSub2Api(adapter, base, headers, opts));
    if (fallback) return fallback;
  }

  if (authErr) throw authErr;
  // Nothing answered anywhere: when the official routes did answer, say what they said.
  if (officialHint) throw quotaError('unsupported', `${opts.def.name} ${officialHint}`);
  return null;
}

/* ============================================================================
 * Protocol 4: Custom JSON dot-path extraction
 * ========================================================================== */
async function fetchCustomJson(adapter, def, headers, { signal, fetchImpl, source, now }) {
  const body = await fetchJson(def.url, {
    method: def.method || 'GET',
    headers,
    signal,
    fetchImpl,
  });
  const p = def.paths || {};
  const windows = [];

  const u5 = toNumber(getByDotPath(body, p.fiveHourUsed));
  const r5 = toNumber(getByDotPath(body, p.fiveHourRemain));
  if (u5 !== null || r5 !== null) {
    windows.push(makeWindow({
      id: 'fiveHour',
      shortLabel: '5时',
      shortLabelEn: '5h',
      label: '5小时窗口',
      labelEn: '5-hour window',
      usedPercent: u5,
      remainingPercent: r5,
      resetsAt: getByDotPath(body, p.fiveHourReset) ?? null,
    }));
  }

  const u7 = toNumber(getByDotPath(body, p.weeklyUsed));
  const r7 = toNumber(getByDotPath(body, p.weeklyRemain));
  if (u7 !== null || r7 !== null) {
    windows.push(makeWindow({
      id: 'weekly',
      shortLabel: '7天',
      shortLabelEn: '7d',
      label: '本周窗口',
      labelEn: 'Weekly window',
      usedPercent: u7,
      remainingPercent: r7,
      resetsAt: getByDotPath(body, p.weeklyReset) ?? null,
    }));
  }

  const balNum = toNumber(getByDotPath(body, p.balance));
  const currencyVal = getByDotPath(body, p.currency);
  const planName = getByDotPath(body, p.planName);
  const planTier = getByDotPath(body, p.planTier);
  const validEnd = getByDotPath(body, p.planValidEnd);
  const resetAvail = toNumber(getByDotPath(body, p.resetCardsAvailable));
  const resetCards = resetAvail !== null && resetAvail >= 0
    ? { available: Math.round(resetAvail), fiveHourAvailable: Math.round(resetAvail), weeklyAvailable: 0, nextExpireAt: null, recentExpiredCount: 0, cards: [] }
    : null;
  const tierStr = typeof planTier === 'string' && planTier.trim() ? planTier.trim().slice(0, 24) : '';

  if (windows.length > 0) {
    return buildStatusSnapshot(adapter, {
      status: 'ok',
      kind: 'plan',
      source,
      plan: {
        productName: typeof planName === 'string' && planName ? planName : def.name,
        tier: tierStr.toLowerCase(),
        tierLabel: tierStr,
        version: '',
        level: tierStr.toLowerCase(),
        validEnd: typeof validEnd === 'string' ? validEnd : '',
        renewAt: '',
      },
      windows,
      resetCards,
      coverage: def.name,
      coverageEn: def.name,
      note: def.note || '自定义 HTTP 额度适配器。单击胶囊立即刷新。',
      noteEn: def.note || 'Custom HTTP quota adapter. Click chip to refresh.',
      fetchedAt: now,
    });
  }

  if (balNum !== null) {
    return buildStatusSnapshot(adapter, {
      status: 'ok',
      kind: 'balance',
      source,
      balance: {
        amount: round2(balNum),
        currency: typeof currencyVal === 'string' && currencyVal ? currencyVal : 'USD',
      },
      coverage: def.name,
      coverageEn: def.name,
      note: def.note || '自定义 HTTP 余额适配器。单击胶囊立即刷新。',
      noteEn: def.note || 'Custom HTTP balance adapter. Click chip to refresh.',
      fetchedAt: now,
    });
  }

  throw quotaError('parse_error', `Custom adapter "${def.name}" matched no configured JSON paths`);
}

/* ============================================================================
 * Public Compiler
 * ========================================================================== */
const PROTOCOL_LABELS = {
  auto: '自动探测 (NewAPI / Sub2API / CPA)',
  newapi: 'NewAPI / OneAPI',
  sub2api: 'Sub2API',
  cpa: 'CPA / CLIProxyAPI',
  json: '自定义 JSON',
};

export function compileCustomHttpAdapter(def) {
  let compiledRe = null;
  if (def.matchPattern) {
    try { compiledRe = new RegExp(def.matchPattern, 'i'); } catch {}
  }
  const protocol = def.protocol || (def.paths && Object.keys(def.paths).length > 0 ? 'json' : 'auto');
  const protoLabel = PROTOCOL_LABELS[protocol] || protocol;

  return {
    id: `custom:${def.id}`,
    customId: def.id,
    name: def.name,
    shortName: def.name.slice(0, 12),
    category: def.kind || (protocol === 'newapi' ? 'balance' : 'plan'),
    tier: 'custom',
    isCustom: true,
    protocol,
    credentialRef: def.credentialRef || '',
    defaultEnvRefs: def.credentialRef ? [def.credentialRef] : [],
    description: `[${protoLabel}] → ${def.url}`,
    descriptionEn: `[${protocol}] → ${def.url}`,
    setupHintZh: protocol === 'cpa'
      ? '填写 CLIProxyAPI 的 Management Key（远程管理密钥，用于 /v0/management/quota 查询各凭据额度；本地无鉴权代理可留空）。'
      : '填写该中转站对应的 API Key（sk-...）。',
    setupHintEn: protocol === 'cpa'
      ? 'Enter your CLIProxyAPI management key (it reads per-credential quota from /v0/management/quota; optional for unauthenticated local proxies).'
      : 'Enter the relay API key (sk-...).',
    customDef: def,

    match({ providerId = '', modelId = '' }) {
      if (!compiledRe) return 0;
      if (compiledRe.test(String(providerId || ''))) return 96;
      if (compiledRe.test(String(modelId || ''))) return 90;
      return 0;
    },

    async resolveSource(runtime) {
      const refs = def.credentialRef ? [def.credentialRef] : [];
      const cred = refs.length ? await resolveFirstCredential(runtime, refs) : null;
      // For NewAPI / Sub2API / Auto relays, require an API key up front unless `auto` targets loopback (e.g. local CPA proxy)
      const isLoopbackTarget = (() => {
        try {
          const h = new URL(def.url).hostname.toLowerCase();
          return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
        } catch {
          return false;
        }
      })();
      if (!cred && (protocol === 'newapi' || protocol === 'sub2api' || (protocol === 'auto' && !isLoopbackTarget))) {
        return null;
      }
      return {
        token: cred?.token || '',
        source: cred ? `dsh (${cred.ref})` : `${protocol} (no-auth)`,
        fingerprint: `custom:${def.id}:${protocol}:${sha16(def.url + ':' + (cred?.fingerprint || ''))}`,
      };
    },

    async fetch(runtime, source, { signal, matchCtx } = {}) {
      const now = runtime.now ? runtime.now() : Date.now();
      const fetchImpl = runtime.fetchImpl || globalThis.fetch;
      const headers = buildAuthHeaders(def, source.token);
      const base = normalizeRelayBase(def.url);
      const opts = {
        signal,
        fetchImpl,
        source: source.source,
        token: source.token,
        now,
        def,
        matchCtx,
      };

      if (protocol === 'json') {
        return fetchCustomJson(this, def, headers, opts);
      }

      if (protocol === 'newapi') {
        const res = await fetchNewApi(this, base, headers, opts);
        if (res) return res;
        throw quotaError('unsupported', `${def.name} 未响应 NewAPI (/api/usage/token) 或 OpenAI 账单接口`);
      }

      if (protocol === 'sub2api') {
        const res = await fetchSub2Api(this, base, headers, opts);
        if (res) return res;
        throw quotaError('unsupported', `${def.name} 未响应 Sub2API (/v1/usage) 接口`);
      }

      if (protocol === 'cpa') {
        const res = await fetchCpa(this, base, headers, opts);
        if (res) return res;
        throw quotaError('unsupported', `${def.name} 未响应 CPA 额度接口（/v0/management/quota、/quota/credentials 或 /v0/management/usage）`);
      }

      // protocol === 'auto': probe NewAPI → Sub2API → CPA (no duplicate NewAPI/Sub2API probes!)
      const probed = (await fetchNewApi(this, base, headers, opts))
        || (await fetchSub2Api(this, base, headers, opts))
        || (await fetchCpa(this, base, headers, { ...opts, allowRelayFallback: false }));
      if (probed) return probed;

      throw quotaError('unsupported', `${def.name} 未识别为 NewAPI / Sub2API / OpenAI Billing / CPA，可改用「自定义 JSON」协议指定字段路径`);
    },
  };
}
