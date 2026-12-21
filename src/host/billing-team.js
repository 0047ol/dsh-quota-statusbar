/**
 * Billing add-on adapters: a second, more privileged key per provider family reads
 * the bills and usage that the regular quota adapters cannot reach.
 *
 *   minimax-billing  MiniMax pay-as-you-go costs and wallet split     (Admin Key)
 *   kimi-billing     Moonshot / Kimi organization account and usage  (Admin Key)
 *   xai-billing      xAI team invoice preview and issued credits     (Management Key)
 *
 * An add-on never routes (`match()` is 0), so it takes no provider away from the
 * regular adapters. The registry lends the lines of `fetchFacts()` to the snapshots of
 * the providers named in `families.include`; the settings card and the follow-model
 * dropdown show the same lines on their own through `fetch()`. The lines are what the
 * regular adapter leaves out wherever that can be told from inside the add-on.
 *
 * Field names follow the official references:
 *   MiniMax   platform.minimax.cn/docs/api-reference/admin/{overview,billing/costs,account/balance}
 *   Moonshot  platform.kimi.com/docs/admin-api/{overview,billing-account,usage,rate-limits}
 *   xAI       docs.x.ai/developers/rest-api-reference/management/{billing,auth}
 */
import {
  buildStatusSnapshot,
  fetchJson,
  quotaError,
  resolveFirstCredential,
  round2,
  sha16,
  toNumber,
} from './adapters/types.js';

const DAY_MS = 86_400_000;
/** Moonshot cuts its days in CST whatever the site; MiniMax does so on its mainland site. */
const CST_OFFSET_MIN = 8 * 60;

/* ============================================================================
 * Shared helpers
 * ========================================================================== */

function hostnameOf(rawUrl) {
  try {
    return new URL(String(rawUrl || '').trim()).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** Strict hostname match: `evil.com/?x=api.minimax.io` is not an official host. */
function hostMatches(rawUrl, suffixes) {
  const host = hostnameOf(rawUrl);
  return Boolean(host) && suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** Where the DSH provider behind a snapshot points, for the site rules the regular adapters use. */
function dshProviderHost(runtime, matchCtx) {
  if (!matchCtx?.providerId || typeof runtime.getDshProviderProfile !== 'function') return '';
  try {
    return hostnameOf(runtime.getDshProviderProfile(matchCtx.providerId)?.baseURL);
  } catch {
    return '';
  }
}

/**
 * The Base URL override picks the site only when it names an official host: the
 * admin key is never sent anywhere else, and the origin used is always a constant.
 */
function overrideSite(override, { cnHosts, intlHosts }) {
  if (!override?.baseUrl) return '';
  if (hostMatches(override.baseUrl, intlHosts)) return 'intl';
  if (hostMatches(override.baseUrl, cnHosts)) return 'cn';
  return '';
}

/** The UTC instant of the midnight that opens the day `ms` falls on in a zone `offsetMin` east of UTC. */
function startOfDayMs(ms, offsetMin) {
  const shift = offsetMin * 60_000;
  return Math.floor((ms + shift) / DAY_MS) * DAY_MS - shift;
}

/** `MM-DD` of a UTC instant as read in the same zone, for the lines that name a day. */
function monthDayIn(ms, offsetMin) {
  const d = new Date(ms + offsetMin * 60_000);
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

const SYMBOL = { CNY: '¥', USD: '$' };

/** Only the two currencies the services document get a symbol; anything else keeps the site default. */
function currencyOf(raw, fallback) {
  const c = String(raw || '').toUpperCase();
  return c === 'CNY' || c === 'USD' ? c : fallback;
}

function round4(x) {
  const n = Number(x);
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0;
}

/**
 * Every amount in one readable shape: grouped thousands and two decimals. Below one unit
 * up to four decimals are kept so that a day which cost a fraction of a cent is not
 * printed as zero; the unused ones are dropped, but never below two.
 */
function money(amount, currency) {
  const symbol = SYMBOL[currency] || `${currency} `;
  const abs = Math.abs(amount);
  if (abs === 0) return `${symbol}0.00`;
  const [whole, fraction] = (abs >= 1 ? round2(abs).toFixed(2) : round4(abs).toFixed(4)).split('.');
  const significant = fraction.replace(/0+$/, '');
  return `${amount < 0 ? '-' : ''}${symbol}${Number(whole).toLocaleString('en-US')}.${significant.length < 2 ? fraction.slice(0, 2) : significant}`;
}

/** Counts are grouped the same way in both languages, so a line never depends on the host locale. */
function count(n) {
  return Math.round(n).toLocaleString('en-US');
}

const bearer = (token) => ({ authorization: `Bearer ${token}` });

function credentialFields(cred) {
  return {
    token: cred.token,
    source: cred.source === 'env' ? `env (${cred.ref})` : `dsh (${cred.ref})`,
    fingerprint: cred.fingerprint,
  };
}

/**
 * Keep a refused request in the service's own words: `api key is not an admin key`
 * says more than the bare `HTTP 403` the fetch layer reports.
 */
function explain(err) {
  if (!err || typeof err !== 'object') return err;
  const server = String(err.serverMessage || '').trim();
  if (server && !String(err.message).includes(server)) err.message = `${err.message} (${server})`;
  return err;
}

const ERROR_RANK = new Map([['caller_aborted', 0], ['auth_failed', 1], ['rate_limited', 2], ['unconfigured', 3]]);

/** The error to report when nothing answered: an invalid key matters more than a busy endpoint. */
function mostSevere(errors) {
  const rank = (err) => ERROR_RANK.get(err?.quotaCode) ?? 9;
  return errors.slice().sort((a, b) => rank(a) - rank(b))[0];
}

/**
 * The lines of several independent requests. The registry caches an add-on's answer as
 * a whole, so one endpoint that fails or is refused (its own scope, a rate limit) must
 * not hide what the others reported; but a call the caller cancelled stays cancelled,
 * and when nothing answered the failure is passed on instead of an empty list.
 */
async function linesOf(jobs, signal) {
  const results = await Promise.all(jobs.map(async (job) => {
    try {
      return { facts: (await job()) || [] };
    } catch (err) {
      return { err: explain(err) };
    }
  }));
  const aborted = results.find((r) => r.err && (r.err.quotaCode === 'caller_aborted' || signal?.aborted));
  if (aborted) throw aborted.err;
  // A failed request has no lines; it must not leave a hole in the list either.
  const facts = results.flatMap((r) => r.facts || []);
  if (facts.length === 0) {
    const err = mostSevere(results.map((r) => r.err).filter(Boolean));
    if (err) throw err;
  }
  return facts;
}

/**
 * The add-on's own snapshot (settings card, follow-model dropdown): the lines alone.
 * With no line at all the reason is shown instead of an empty card.
 */
function factsSnapshot(adapter, source, facts, now, text) {
  if (facts.length > 0) {
    return buildStatusSnapshot(adapter, {
      status: 'ok',
      kind: 'balance',
      source: source.source,
      facts,
      coverage: text.coverage,
      coverageEn: text.coverageEn,
      note: text.note,
      noteEn: text.noteEn,
      fetchedAt: now,
    });
  }
  return buildStatusSnapshot(adapter, {
    status: 'stub',
    kind: 'balance',
    statusMessage: text.emptyZh,
    statusMessageEn: text.emptyEn,
    source: source.source,
    fetchedAt: now,
  });
}

function nowOf(runtime) {
  return runtime.now ? runtime.now() : Date.now();
}

/** The registry resolves a source before any fetch; a fetch without one only means that no key is configured. */
function requireSource(source, nameZh, nameEn) {
  if (!source?.token) {
    throw quotaError('unconfigured', `未配置 ${nameZh} 的密钥`, { statusMessageEn: `No ${nameEn} key is configured` });
  }
}

/* ============================================================================
 * 1. MiniMax pay-as-you-go billing (Admin Key, Bearer; a gated Beta the sales team enables)
 *
 * minimaxAdapter reads /v1/admin/balance only for a key without an M Plan, where it shows
 * the available amount with its parts. On an M Plan account no snapshot shows the wallet
 * at all, so the add-on adds the daily costs (T+1, 5 RPM per workspace) and the wallet
 * split. For a key without an M Plan the split repeats the parts of that balance: the
 * add-on cannot see which branch the snapshot took.
 * ========================================================================== */
const MINIMAX_ADMIN_SITES = Object.freeze({
  // The same split minimaxAdapter uses: the mainland Admin API lives on api.minimax.cn and
  // aligns its day buckets to UTC+8; the global one is api.minimax.io, aligned to UTC.
  cn: Object.freeze({
    adminOrigin: 'https://api.minimax.cn',
    adminRefs: Object.freeze(['MINIMAX_ADMIN_API_KEY']),
    dayOffsetMin: CST_OFFSET_MIN,
    currency: 'CNY',
  }),
  intl: Object.freeze({
    adminOrigin: 'https://api.minimax.io',
    adminRefs: Object.freeze(['MINIMAX_IO_ADMIN_API_KEY', 'MINIMAX_ADMIN_API_KEY']),
    dayOffsetMin: 0,
    currency: 'USD',
  }),
});

function minimaxSiteKey(runtime, override, matchCtx) {
  const chosen = overrideSite(override, { cnHosts: ['minimax.cn', 'minimaxi.com'], intlHosts: ['minimax.io'] });
  if (chosen) return chosen;
  // Same rule as minimaxAdapter: the `minimax` provider is the global site, `minimax-cn` the mainland one.
  const providerId = String(matchCtx?.providerId || '').toLowerCase();
  const providerHost = dshProviderHost(runtime, matchCtx);
  const onGlobalHost = providerHost ? hostMatches(`https://${providerHost}`, ['minimax.io']) : false;
  return providerId === 'minimax' || onGlobalHost ? 'intl' : 'cn';
}

/**
 * Yesterday's and the last seven days' spend from the daily cost buckets. The data
 * settles on T+1, so the window is the seven whole days before today in the site's
 * zone, and a day the service has not billed yet simply gets no line of its own.
 */
function minimaxCostFacts(body, todayStartMs, offsetMin, fallbackCurrency) {
  const facts = [];
  let currency = fallbackCurrency;
  let week = 0;
  let sawBucket = false;
  let yesterday = null;
  for (const bucket of Array.isArray(body?.data) ? body.data : []) {
    sawBucket = true;
    let sum = 0;
    let spent = false;
    for (const row of Array.isArray(bucket?.results) ? bucket.results : []) {
      const actual = toNumber(row?.amount?.actual_amount);
      if (actual === null) continue;
      currency = currencyOf(row?.amount?.currency, currency);
      sum += actual;
      spent = true;
    }
    week += sum;
    // An empty bucket is either a day without spend or one not settled yet: only a day with rows is claimed.
    const startMs = toNumber(bucket?.start_time);
    if (spent && startMs !== null && startMs * 1000 === todayStartMs - DAY_MS) {
      yesterday = { sum, startMs: startMs * 1000 };
    }
  }
  if (yesterday) {
    facts.push({ label: '昨日花费', labelEn: 'Yesterday', value: money(yesterday.sum, currency), sub: monthDayIn(yesterday.startMs, offsetMin) });
  }
  if (sawBucket) {
    facts.push({
      label: '近 7 天花费',
      labelEn: 'Last 7 days',
      value: money(week, currency),
      sub: '实付现金 · T+1 更新',
      subEn: 'cash paid · updated T+1',
    });
  }
  return facts;
}

/** The wallet split; the available total is left to minimaxAdapter. */
function minimaxBalanceFacts(body, fallbackCurrency) {
  const currency = currencyOf(body?.currency, fallbackCurrency);
  const facts = [];
  const cash = toNumber(body?.cash_balance);
  const voucher = toNumber(body?.voucher_balance);
  const overdraft = toNumber(body?.overdraft_limit);
  const owed = toNumber(body?.owed_amount);
  if (cash !== null) facts.push({ label: '现金余额', labelEn: 'Cash balance', value: money(cash, currency) });
  if (voucher !== null) facts.push({ label: '代金券余额', labelEn: 'Voucher balance', value: money(voucher, currency) });
  // The parts only add up to the available amount while the overdraft allowance is in the list.
  if (overdraft !== null && overdraft > 0) facts.push({ label: '授信透支额度', labelEn: 'Overdraft limit', value: money(overdraft, currency) });
  if (owed !== null && owed > 0) facts.push({ label: '欠费', labelEn: 'Arrears', value: money(owed, currency), tone: 'high' });
  return facts;
}

export const minimaxBillingAdapter = {
  id: 'minimax-billing',
  name: 'MiniMax 按量账单',
  shortName: 'MiniMax 账单',
  category: 'balance',
  tier: 'official',
  isBillingAddon: true,
  families: { include: [/minimax/], excludeAdapters: [] },
  credentialRef: 'QUOTA_MINIMAX_ADMIN_KEY',
  defaultEnvRefs: ['MINIMAX_ADMIN_API_KEY', 'MINIMAX_IO_ADMIN_API_KEY'],
  description: 'MiniMax 按量付费账单附加：用 Admin Key 补充昨日 / 近 7 天花费与钱包拆分（现金 / 代金券 / 透支 / 欠费）',
  descriptionEn: 'MiniMax pay-as-you-go billing add-on: an Admin Key adds yesterday and 7-day spend plus the cash / voucher / overdraft / arrears split',
  setupHintZh: 'Admin API 为 Beta 定向开放，需在 MiniMax 开放平台联系销售开通后创建 Admin Key；国内站存 MINIMAX_ADMIN_API_KEY，国际站存 MINIMAX_IO_ADMIN_API_KEY（或在 Base URL 填 https://api.minimax.io）。',
  setupHintEn: 'The Admin API is a gated Beta: ask MiniMax sales to enable it, then create an Admin Key. Store MINIMAX_ADMIN_API_KEY (CN) or MINIMAX_IO_ADMIN_API_KEY (global), or set the Base URL to https://api.minimax.io.',

  // An add-on never routes: it is reached only by family or by naming it.
  match() {
    return 0;
  },

  async resolveSource(runtime, { matchCtx } = {}) {
    const override = runtime.settings?.providerOverrides?.[this.id] || {};
    const siteKey = minimaxSiteKey(runtime, override, matchCtx);
    const site = MINIMAX_ADMIN_SITES[siteKey];
    const cred = await resolveFirstCredential(runtime, [override.credentialRef, this.credentialRef, ...site.adminRefs].filter(Boolean));
    if (!cred) return null;
    return {
      ...credentialFields(cred),
      site: siteKey,
      adminOrigin: site.adminOrigin,
      fingerprint: `minimax-billing:${siteKey}:${cred.fingerprint}`,
    };
  },

  async detectSource(runtime) {
    const source = await this.resolveSource(runtime, {});
    return source ? { source: source.source, fingerprint: source.fingerprint } : null;
  },

  async fetchFacts(runtime, source, { signal } = {}) {
    const site = MINIMAX_ADMIN_SITES[source?.site] || MINIMAX_ADMIN_SITES.cn;
    const todayStart = startOfDayMs(nowOf(runtime), site.dayOffsetMin);
    // The endpoint takes Unix seconds and aligns 1d buckets itself: exactly seven buckets, one page.
    const costsUrl = `${site.adminOrigin}/v1/admin/billing/costs?start_time=${(todayStart - 7 * DAY_MS) / 1000}&end_time=${todayStart / 1000}&bucket_width=1d&limit=7`;
    const opts = { headers: bearer(source.token), signal, fetchImpl: runtime.fetchImpl };
    return linesOf([
      () => fetchJson(costsUrl, opts).then((body) => minimaxCostFacts(body, todayStart, site.dayOffsetMin, site.currency)),
      () => fetchJson(`${site.adminOrigin}/v1/admin/balance`, opts).then((body) => minimaxBalanceFacts(body, site.currency)),
    ], signal);
  },

  async fetch(runtime, source, opts = {}) {
    requireSource(source, this.name, 'MiniMax Admin');
    const facts = await this.fetchFacts(runtime, source, opts);
    return factsSnapshot(this, source, facts, nowOf(runtime), {
      coverage: 'MiniMax 按量付费钱包（Admin API）',
      coverageEn: 'MiniMax pay-as-you-go wallet (Admin API)',
      note: '花费按实际支出汇总，数据 T+1 更新。单击胶囊立即刷新。',
      noteEn: 'Spend is the cash amount paid, updated T+1. Click chip to refresh.',
      emptyZh: 'Admin API 没有返回可用的账单或余额数据（账号可能尚未开通 Admin API）',
      emptyEn: 'The Admin API returned no usable cost or balance data (the Admin API may not be enabled for this account)',
    });
  },
};

/* ============================================================================
 * 2. Moonshot / Kimi organization billing (Admin Key, sk-admin-*, Bearer)
 *
 * kimiAdapter shows the Kimi Code plan windows, or the pay-as-you-go wallet of a plain
 * API key. Organization-wide figures exist only in the Admin API: lifetime top-ups and
 * spend, the seven-day usage and the organization's rate limits.
 * ========================================================================== */
const KIMI_ADMIN_SITES = Object.freeze({
  cn: Object.freeze({ adminOrigin: 'https://api.moonshot.cn', currency: 'CNY' }),
  intl: Object.freeze({ adminOrigin: 'https://api.moonshot.ai', currency: 'USD' }),
});
/** Moonshot amounts are milli-cents: 100,000 of them make one yuan or dollar. */
const KIMI_MILLI_PER_UNIT = 100_000;
/** Usage rows come grouped by day × model × project × key, 1000 per page. */
const KIMI_MAX_USAGE_PAGES = 5;

/**
 * The two sites issue completely independent keys, so one key belongs to one site.
 * Nothing in the key says which, hence: an explicit choice first (Base URL override on
 * an official host, or MOONSHOT_SITE=cn|intl), then the same provider rule kimiAdapter
 * uses, and the mainland site by default.
 */
function kimiSiteKey(runtime, override, matchCtx) {
  const chosen = overrideSite(override, { cnHosts: ['moonshot.cn'], intlHosts: ['moonshot.ai', 'kimi.ai'] });
  if (chosen) return chosen;
  const envSite = String(runtime.env?.MOONSHOT_SITE || '').trim().toLowerCase();
  if (/^(intl|international|global|ai|overseas)$/.test(envSite)) return 'intl';
  if (/^(cn|china|domestic|mainland)$/.test(envSite)) return 'cn';
  const providerId = String(matchCtx?.providerId || '').toLowerCase();
  const providerHost = dshProviderHost(runtime, matchCtx);
  const international = providerId === 'moonshotai' || /kimi[-_.]?(ai|intl|international)/.test(providerId)
    || (providerHost ? hostMatches(`https://${providerHost}`, ['kimi.ai', 'moonshot.ai']) : false);
  return international ? 'intl' : 'cn';
}

/** One account figure: milli-cents to a plain number, or null when the service left it out. */
function kimiAmount(raw) {
  const n = toNumber(raw);
  return n === null ? null : n / KIMI_MILLI_PER_UNIT;
}

function kimiAccountFacts(account, currency) {
  const facts = [];
  const recharge = kimiAmount(account?.total_recharge_amount);
  const voucher = kimiAmount(account?.total_voucher_amount);
  const consumed = kimiAmount(account?.total_consume);
  const available = kimiAmount(account?.available_balance);
  if (recharge !== null) {
    facts.push({
      label: '累计充值',
      labelEn: 'Total top-ups',
      value: money(recharge, currency),
      // Vouchers are granted, not paid for: they belong next to the top-ups, not inside them.
      ...(voucher !== null && voucher > 0 ? { sub: `代金券累计发放 ${money(voucher, currency)}`, subEn: `plus ${money(voucher, currency)} vouchers` } : {}),
    });
  }
  if (consumed !== null) facts.push({ label: '累计消费', labelEn: 'Total spent', value: money(consumed, currency) });
  if (available !== null) {
    facts.push({ label: '可用余额', labelEn: 'Available balance', value: money(available, currency), ...(available <= 0 ? { tone: 'high' } : {}) });
  }
  return facts;
}

/**
 * Tokens and requests of the last seven whole CST days, plus the model that used most.
 * Today is left out on purpose: the service refuses a window that reaches into a day
 * it has not settled yet (T+1, 07:00 CST). The pages are followed until the service has
 * no more; a window that outgrows the page cap yields nothing rather than a partial total.
 */
async function kimiUsageTotals(runtime, source, site, now, signal) {
  const todayStart = startOfDayMs(now, CST_OFFSET_MIN);
  const base = `${site.adminOrigin}/v1/admin/organizations/usage/completions?start=${todayStart - 7 * DAY_MS}&end=${todayStart}&granularity=1d&limit=1000`;
  const opts = { headers: bearer(source.token), signal, fetchImpl: runtime.fetchImpl };
  const byModel = new Map();
  let tokens = 0;
  let requests = 0;
  let rows = 0;
  let url = base;
  for (let page = 0; page < KIMI_MAX_USAGE_PAGES; page += 1) {
    const body = await fetchJson(url, opts);
    for (const row of Array.isArray(body?.data) ? body.data : []) {
      const prompt = toNumber(row?.prompt_tokens);
      const completion = toNumber(row?.completion_tokens);
      const callCount = toNumber(row?.request_count);
      if (prompt === null && completion === null && callCount === null) continue;
      // cached_tokens is the part of the prompt that hit the cache, not extra tokens.
      const rowTokens = (prompt ?? 0) + (completion ?? 0);
      const rowRequests = callCount ?? 0;
      tokens += rowTokens;
      requests += rowRequests;
      rows += 1;
      const model = String(row?.model_id || '').trim().slice(0, 60);
      if (model) {
        const agg = byModel.get(model) || { tokens: 0, requests: 0 };
        agg.tokens += rowTokens;
        agg.requests += rowRequests;
        byModel.set(model, agg);
      }
    }
    if (body?.has_more !== true || !body?.next) {
      return { tokens, requests, rows, byModel };
    }
    url = `${base}&cursor=${encodeURIComponent(String(body.next))}`;
  }
  return null;
}

function kimiUsageFacts(totals) {
  if (!totals || totals.rows === 0) return [];
  const facts = [{
    label: '近 7 天用量',
    labelEn: 'Last 7 days',
    value: `${count(totals.tokens)} tokens`,
    sub: `${count(totals.requests)} 次请求`,
    subEn: `${count(totals.requests)} requests`,
  }];
  let top = null;
  for (const [model, agg] of totals.byModel) {
    if (!top || agg.tokens > top.agg.tokens) top = { model, agg };
  }
  if (top) {
    facts.push({
      label: '用量最高模型',
      labelEn: 'Top model',
      value: top.model,
      sub: `${count(top.agg.tokens)} tokens · ${count(top.agg.requests)} 次请求`,
      subEn: `${count(top.agg.tokens)} tokens · ${count(top.agg.requests)} requests`,
    });
  }
  return facts;
}

function kimiRateLimitFacts(body) {
  const rpm = toNumber(body?.max_requests_per_minute);
  const tpm = toNumber(body?.max_token_per_minute);
  if (rpm === null && tpm === null) return [];
  const value = rpm !== null ? `RPM ${count(rpm)}` : `TPM ${count(tpm)}`;
  const sub = rpm !== null && tpm !== null ? `TPM ${count(tpm)}` : '';
  return [{ label: '组织限速', labelEn: 'Org rate limits', value, ...(sub ? { sub } : {}) }];
}

export const kimiBillingAdapter = {
  id: 'kimi-billing',
  name: 'Moonshot 组织账单',
  shortName: 'Moonshot 账单',
  category: 'balance',
  tier: 'official',
  isBillingAddon: true,
  families: { include: [/kimi|moonshot/], excludeAdapters: [] },
  credentialRef: 'QUOTA_KIMI_ADMIN_KEY',
  defaultEnvRefs: ['MOONSHOT_ADMIN_KEY', 'KIMI_ADMIN_KEY'],
  description: 'Moonshot / Kimi 组织账单附加：用 Admin Key 补充累计充值 / 消费、可用余额、近 7 天用量与组织限速',
  descriptionEn: 'Moonshot / Kimi organization billing add-on: an Admin Key adds lifetime top-ups and spend, the balance, 7-day usage and the org rate limits',
  setupHintZh: 'Admin API 为 Beta，组织完成企业认证后在「控制台 → 组织管理 → Admin API Keys」创建 Admin Key（账单与用量需 billing:read，限速需 org:read）。默认国内站 api.moonshot.cn；国际站设 MOONSHOT_SITE=intl 或在 Base URL 填 https://api.moonshot.ai。',
  setupHintEn: 'The Admin API is in beta: after organization verification create an Admin Key under Console → Organization → Admin API Keys (billing:read for bills and usage, org:read for rate limits). The mainland site api.moonshot.cn is the default; for the global site set MOONSHOT_SITE=intl or the Base URL to https://api.moonshot.ai.',

  match() {
    return 0;
  },

  async resolveSource(runtime, { matchCtx } = {}) {
    const override = runtime.settings?.providerOverrides?.[this.id] || {};
    const siteKey = kimiSiteKey(runtime, override, matchCtx);
    const site = KIMI_ADMIN_SITES[siteKey];
    const cred = await resolveFirstCredential(runtime, [override.credentialRef, this.credentialRef, ...this.defaultEnvRefs].filter(Boolean));
    if (!cred) return null;
    return {
      ...credentialFields(cred),
      site: siteKey,
      adminOrigin: site.adminOrigin,
      fingerprint: `kimi-billing:${siteKey}:${cred.fingerprint}`,
    };
  },

  async detectSource(runtime) {
    const source = await this.resolveSource(runtime, {});
    return source ? { source: source.source, fingerprint: source.fingerprint } : null;
  },

  async fetchFacts(runtime, source, { signal } = {}) {
    const site = KIMI_ADMIN_SITES[source?.site] || KIMI_ADMIN_SITES.cn;
    const opts = { headers: bearer(source.token), signal, fetchImpl: runtime.fetchImpl };
    // Each endpoint has its own scope, so one key may be allowed some and refused the others.
    return linesOf([
      () => fetchJson(`${site.adminOrigin}/v1/admin/organizations/account`, opts).then((body) => kimiAccountFacts(body, site.currency)),
      () => kimiUsageTotals(runtime, source, site, nowOf(runtime), signal).then(kimiUsageFacts),
      () => fetchJson(`${site.adminOrigin}/v1/admin/organizations/rate_limits`, opts).then(kimiRateLimitFacts),
    ], signal);
  },

  async fetch(runtime, source, opts = {}) {
    requireSource(source, this.name, 'Moonshot Admin');
    const facts = await this.fetchFacts(runtime, source, opts);
    return factsSnapshot(this, source, facts, nowOf(runtime), {
      coverage: 'Moonshot 组织账单（Admin API）',
      coverageEn: 'Moonshot organization billing (Admin API)',
      note: '用量按 CST 自然日统计，T 日数据自 T+1 日 07:00 起可查。单击胶囊立即刷新。',
      noteEn: 'Usage is counted per CST calendar day; data for day T is available from 07:00 on day T+1. Click chip to refresh.',
      emptyZh: 'Admin API 没有返回可用的账单数据（Admin Key 可能缺少 billing:read 作用域）',
      emptyEn: 'The Admin API returned no usable billing data (the Admin Key may lack the billing:read scope)',
    });
  },
};

/* ============================================================================
 * 3. xAI team billing (Management Key, Bearer)
 *
 * grokAdapter already draws the effective spending limit as a window and the remaining
 * prepaid credit as a balance from the same invoice preview, but only when it has a
 * team id of its own. The add-on adds the billing cycle with the amounts around VAT
 * and the credits issued in the period, and fills in the limit and the prepaid credit
 * exactly when grokAdapter could not draw them.
 * ========================================================================== */
const XAI_MANAGEMENT_ORIGIN = 'https://management-api.x.ai';
const XAI_GROK_ADAPTER_ID = 'grok';

/** xAI amounts are USD cents, written either as a string or wrapped as `{ val }`. */
function usd(raw) {
  const n = toNumber(raw && typeof raw === 'object' ? raw.val : raw);
  return n === null ? null : round2(n / 100);
}

/** The team id the regular Grok adapter looks up itself, which decides what it can draw. */
function grokTeamId(runtime) {
  const grokOverride = runtime.settings?.providerOverrides?.[XAI_GROK_ADAPTER_ID];
  return String(grokOverride?.extra?.teamId || runtime.env?.XAI_TEAM_ID || '').trim();
}

/** The first team id the user configured: this add-on's override, grok's override, the environment. */
function xaiConfiguredTeamId(runtime, adapterId) {
  const overrides = runtime.settings?.providerOverrides || {};
  for (const raw of [overrides[adapterId]?.extra?.teamId, overrides[XAI_GROK_ADAPTER_ID]?.extra?.teamId, runtime.env?.XAI_TEAM_ID]) {
    const id = String(raw || '').trim();
    if (id) return id;
  }
  return '';
}

/**
 * The team a management key acts for. Only a team-scoped key names a team, and the
 * billing endpoints are per team, so an organization-wide key is of no help here.
 */
async function xaiDiscoverTeamId(runtime, source, signal) {
  const body = await fetchJson(`${XAI_MANAGEMENT_ORIGIN}/auth/management-keys/validation`, {
    headers: bearer(source.token),
    signal,
    fetchImpl: runtime.fetchImpl,
  });
  return String(body?.scope || '').toUpperCase() === 'SCOPE_TEAM' ? String(body?.scopeId || '').trim() : '';
}

function xaiCycleLabel(cycle) {
  const year = toNumber(cycle?.year);
  const month = toNumber(cycle?.month);
  return year !== null && month !== null && month >= 1 && month <= 12 ? `${year}-${String(month).padStart(2, '0')}` : '';
}

function xaiInvoiceFacts(invoice, grokHasTeam) {
  const facts = [];
  const core = invoice?.coreInvoice && typeof invoice.coreInvoice === 'object' ? invoice.coreInvoice : {};
  const beforeVat = usd(core.amountBeforeVat);
  const afterVat = usd(core.amountAfterVat);
  const cycle = xaiCycleLabel(invoice?.billingCycle);

  if (beforeVat !== null) {
    const sub = [cycle ? `${cycle} 账期` : '', afterVat !== null ? `税后 ${money(afterVat, 'USD')}` : ''].filter(Boolean);
    const subEn = [cycle ? `${cycle} cycle` : '', afterVat !== null ? `${money(afterVat, 'USD')} after VAT` : ''].filter(Boolean);
    facts.push({
      label: '本期账单',
      labelEn: 'This period',
      value: money(beforeVat, 'USD'),
      ...(sub.length ? { sub: sub.join(' · '), subEn: subEn.join(' · ') } : {}),
    });
  }

  const autoCredits = usd(core.autoCreditsIssued);
  const defaultCredits = usd(core.defaultCreditsIssued);
  if (autoCredits !== null || defaultCredits !== null) {
    const issued = (autoCredits ?? 0) + (defaultCredits ?? 0);
    const sub = [autoCredits > 0 ? `自动 ${money(autoCredits, 'USD')}` : '', defaultCredits > 0 ? `默认 ${money(defaultCredits, 'USD')}` : ''].filter(Boolean);
    const subEn = [autoCredits > 0 ? `auto ${money(autoCredits, 'USD')}` : '', defaultCredits > 0 ? `default ${money(defaultCredits, 'USD')}` : ''].filter(Boolean);
    facts.push({
      label: '已发放额度',
      labelEn: 'Credits issued',
      value: money(issued, 'USD'),
      ...(sub.length ? { sub: sub.join(' · '), subEn: subEn.join(' · ') } : {}),
    });
  }

  // grokAdapter draws the spending limit as a window only for a positive limit next to a known amount,
  // and the remaining prepaid credit as a balance only while some is left (a negative prepaidCredits).
  const limit = usd(invoice?.effectiveSpendingLimit);
  const prepaid = usd(core.prepaidCredits);
  const prepaidUsed = usd(core.prepaidCreditsUsed);
  const grokDrawsLimit = grokHasTeam && limit !== null && limit > 0 && beforeVat !== null;
  if (!grokDrawsLimit && limit !== null && limit >= 0) {
    // A limit of 0 is the documented way to run on prepaid credit alone.
    facts.push({
      label: '消费限额',
      labelEn: 'Spending limit',
      value: money(limit, 'USD'),
      ...(limit === 0 ? { sub: '仅使用预付额度', subEn: 'Prepaid credits only' } : {}),
    });
  }
  const grokDrawsPrepaid = grokHasTeam && prepaid !== null && prepaid < 0;
  if (prepaid !== null && prepaid < 0) {
    if (!grokDrawsPrepaid) {
      facts.push({
        label: '预付余额',
        labelEn: 'Prepaid balance',
        value: money(-prepaid, 'USD'),
        ...(prepaidUsed !== null ? { sub: `已用 ${money(prepaidUsed, 'USD')}`, subEn: `${money(prepaidUsed, 'USD')} used` } : {}),
      });
    }
  } else if (prepaidUsed !== null && prepaidUsed > 0) {
    // Nothing is left to draw a balance from, so the spend itself is the line.
    facts.push({
      label: '已用预付额度',
      labelEn: 'Prepaid used',
      value: money(prepaidUsed, 'USD'),
      ...(prepaid !== null ? { sub: '预付额度已用完', subEn: 'Prepaid credit exhausted' } : {}),
    });
  }
  return facts;
}

function xaiMissingTeamError() {
  return quotaError(
    'unconfigured',
    '未配置 xAI team id：请在覆盖项 extra.teamId 填写（本卡片或 grok），或设置环境变量 XAI_TEAM_ID；仅团队范围的 Management Key 可自动识别',
    {
      statusMessageEn: 'xAI team id is not configured: set extra.teamId here or on grok, or the XAI_TEAM_ID environment variable; only a team-scoped management key is detected automatically',
    },
  );
}

export const xaiBillingAdapter = {
  id: 'xai-billing',
  name: 'xAI 团队账单',
  shortName: 'xAI 账单',
  category: 'balance',
  tier: 'official',
  isBillingAddon: true,
  families: { include: [/xai|grok/], excludeAdapters: [] },
  // The same credential grokAdapter reads, so one stored management key serves both.
  credentialRef: 'QUOTA_GROK_MANAGEMENT_KEY',
  defaultEnvRefs: ['XAI_MANAGEMENT_API_KEY', 'XAI_MANAGEMENT_KEY'],
  extraHint: '{"teamId": "<xAI team id>"}',
  description: 'xAI 团队账单附加：复用 grok 的 Management Key，补充本期账单（账期 / 税前税后）与已发放额度',
  descriptionEn: 'xAI team billing add-on: reuses the grok management key to add this period\'s invoice (cycle, before / after VAT) and the credits issued',
  setupHintZh: '在 Grok Console → Settings → Management Keys 创建 Management Key；team id 依次取覆盖项 extra.teamId（本卡片或 grok）、环境变量 XAI_TEAM_ID，或由团队范围的密钥自动识别。',
  setupHintEn: 'Create a management key under Grok Console → Settings → Management Keys. The team id comes from extra.teamId (here or on grok), the XAI_TEAM_ID environment variable, or is detected from a team-scoped key.',

  match() {
    return 0;
  },

  async resolveSource(runtime) {
    const override = runtime.settings?.providerOverrides?.[this.id] || {};
    const cred = await resolveFirstCredential(runtime, [override.credentialRef, this.credentialRef, ...this.defaultEnvRefs].filter(Boolean));
    if (!cred) return null;
    const teamId = xaiConfiguredTeamId(runtime, this.id);
    return {
      ...credentialFields(cred),
      teamId,
      // The team id is an identifier and stays out of the fingerprint in clear.
      fingerprint: `xai-billing:${cred.fingerprint}${teamId ? `:${sha16(teamId)}` : ''}`,
    };
  },

  async detectSource(runtime) {
    const source = await this.resolveSource(runtime, {});
    return source ? { source: source.source, fingerprint: source.fingerprint } : null;
  },

  async fetchFacts(runtime, source, { signal } = {}) {
    // Configured first; only a key without any team id is asked which team it acts for.
    let teamId = String(source?.teamId || '').trim();
    if (!teamId) {
      try {
        teamId = await xaiDiscoverTeamId(runtime, source, signal);
      } catch (err) {
        throw explain(err);
      }
      if (!teamId) throw xaiMissingTeamError();
    }
    const invoice = await fetchJson(
      `${XAI_MANAGEMENT_ORIGIN}/v1/billing/teams/${encodeURIComponent(teamId)}/postpaid/invoice/preview`,
      { headers: bearer(source.token), signal, fetchImpl: runtime.fetchImpl },
    );
    return xaiInvoiceFacts(invoice, Boolean(grokTeamId(runtime)));
  },

  async fetch(runtime, source, opts = {}) {
    requireSource(source, this.name, 'xAI management');
    // A missing team id is a configuration state the card can explain, not a failed request.
    let unconfigured = null;
    const facts = await this.fetchFacts(runtime, source, opts).catch((err) => {
      if (err?.quotaCode === 'unconfigured') { unconfigured = err; return []; }
      throw err;
    });
    return factsSnapshot(this, source, facts, nowOf(runtime), {
      coverage: 'xAI 团队账单（Management API）',
      coverageEn: 'xAI team billing (Management API)',
      note: '金额为美元，来自 Management API 的本期账单预览。单击胶囊立即刷新。',
      noteEn: 'Amounts are USD from the Management API invoice preview. Click chip to refresh.',
      emptyZh: unconfigured ? unconfigured.message : 'Management API 的本期账单预览没有可用金额',
      emptyEn: unconfigured ? unconfigured.statusMessageEn : 'The Management API invoice preview had no usable amounts',
    });
  },
};

/** The three add-ons, in the order the settings card lists them. */
export const BILLING_TEAM_ADAPTERS = [minimaxBillingAdapter, kimiBillingAdapter, xaiBillingAdapter];
