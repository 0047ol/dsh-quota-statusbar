/**
 * NewAPI account balance.
 *
 * NewAPI (QuantumNous/new-api) serves the signed-in user's own record at
 * `GET /api/user/self`. Besides the browser session it accepts that user's personal access
 * token ("系统访问令牌"), sent as `Authorization: Bearer <token>`.
 *
 * Two generations of that check have to be served:
 *   - the v0.8 and v0.9 releases also require a `New-Api-User: <user id>` header equal to the
 *     id of the token's owner (the token alone is not enough there);
 *   - current builds drop that header and scope newer tokens per route instead.
 * The user id therefore is an optional setting (`extra.userId`). When a site asks for it and it
 * is missing, the snapshot says so instead of failing with a bare 401.
 *
 * Amounts are internal quota units. `/api/status` (public) says how many of them make one unit
 * of the site's display currency (`quota_per_unit`, 500,000 = $1 by default).
 */
import {
  buildStatusSnapshot,
  makeWindow,
  fetchJson,
  maybeFetchJson,
  quotaError,
  resolveFirstCredential,
  round2,
  siteBaseOf,
  toNumber,
} from './types.js';

const DEFAULT_QUOTA_PER_UNIT = 500_000;

/** How NewAPI turns quota units into the amount it shows, from the public `/api/status` data. */
export function newApiQuotaUnits(statusData) {
  if (statusData?.display_in_currency === false) return { perUnit: 1, rate: 1, currency: 'QUOTA' };
  const currency = typeof statusData?.currency === 'string' && statusData.currency
    ? statusData.currency.toUpperCase()
    : (statusData?.quota_display_type === 'CNY' ? 'CNY' : 'USD');
  const fromStatus = toNumber(statusData?.quota_per_unit);
  const rate = currency === 'CNY' ? (toNumber(statusData?.usd_exchange_rate) > 0 ? toNumber(statusData?.usd_exchange_rate) : 1) : 1;
  return { perUnit: fromStatus > 0 ? fromStatus : DEFAULT_QUOTA_PER_UNIT, rate, currency };
}

/**
 * The snapshot that tells the user what to do about a rejected `/api/user/self` call, or null
 * when the rejection is not one of the known ones. Through v0.9 an unknown token is answered
 * with HTTP 200 and `success: false` ("access token 无效"); the user-id checks answer 401.
 */
export function explainNewApiRejection(message, { userId = '' } = {}) {
  const m = String(message || '');
  const aboutUserId = /new-?api-?user/i.test(m);
  const notProvided = aboutUserId && /未提供|not provided|missing/i.test(m);
  const mismatch = /不匹配|mismatch/i.test(m) || (aboutUserId && !notProvided);
  const invalid = /无效|过期|invalid|expired|revoked/i.test(m);
  if (notProvided && !userId) {
    return {
      status: 'unconfigured',
      statusMessage: '该 NewAPI 站点要求同时提供用户 ID（请求头 New-Api-User）：请在「配置」的「附加参数」里填写，例如 {"userId": 12}。用户 ID 见 NewAPI 个人设置页。',
      statusMessageEn: 'This NewAPI site also requires the user ID (header New-Api-User): enter it under "Extra parameters" in Configure, e.g. {"userId": 12}. The ID is on the NewAPI personal settings page.',
    };
  }
  if (notProvided || mismatch) {
    return {
      status: 'auth_failed',
      statusMessage: '用户 ID 与访问令牌不属于同一个用户：请核对「附加参数」里的 userId 与生成该令牌的 NewAPI 账号。',
      statusMessageEn: 'The user ID and the access token belong to different users: check the userId under "Extra parameters" against the NewAPI account the token was generated for.',
    };
  }
  if (invalid) {
    return {
      status: 'auth_failed',
      statusMessage: '访问令牌无效或已过期：请在 NewAPI「个人设置」重新生成系统访问令牌，再更新密钥。',
      statusMessageEn: 'The access token is invalid or expired: generate a new system access token on the NewAPI personal settings page, then update the credential.',
    };
  }
  return null;
}

const pad2 = (n) => String(n).padStart(2, '0');

/** `2026-12-21 15:04` in the host's local time. */
function stamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** `moneyOf(units)(value)` formats an amount in the site's display currency. */
function moneyOf(units) {
  const sign = units.currency === 'CNY' ? '¥' : units.currency === 'USD' ? '$' : '';
  const suffix = sign ? '' : ` ${units.currency}`;
  return (value) => `${sign}${value.toFixed(2)}${suffix}`;
}

/**
 * What else the personal access token can read about the account, one line each: the referral
 * rebate (already in the account record), the user group's billing ratio, the per-token
 * allowances and an active subscription. Every request is optional: a site without the endpoint,
 * or a token without the scope for it, only leaves its own line out.
 */
async function collectAccountFacts(runtime, source, headers, user, units, signal, windows) {
  const money = moneyOf(units);
  const cash = (quotaUnits) => money(round2((quotaUnits / units.perUnit) * units.rate));
  const facts = [];
  const optional = async (path) => {
    try {
      return await fetchJson(`${source.baseUrl}${path}`, { headers, signal, fetchImpl: runtime.fetchImpl });
    } catch (err) {
      if (err?.quotaCode === 'caller_aborted' || signal?.aborted) throw err;
      return null;
    }
  };

  const rebate = toNumber(user.aff_quota);
  const invitees = toNumber(user.aff_count);
  if ((rebate !== null && rebate > 0) || (invitees !== null && invitees > 0)) {
    facts.push({
      label: '邀请返利',
      labelEn: 'Referral rebate',
      value: cash(rebate ?? 0),
      sub: invitees ? `已邀请 ${invitees} 人` : '',
      subEn: invitees ? `${invitees} invited` : '',
    });
  }

  // `/api/user/self/groups` maps each usable group to its billing ratio and description.
  const groupsBody = await optional('/api/user/self/groups');
  const groups = groupsBody?.data && typeof groupsBody.data === 'object' ? groupsBody.data : null;
  const own = typeof user.group === 'string' && groups ? groups[user.group] : null;
  if (own && own.ratio !== undefined && own.ratio !== null) {
    const desc = typeof own.desc === 'string' ? own.desc.trim().slice(0, 40) : '';
    facts.push({
      label: '分组倍率',
      labelEn: 'Group ratio',
      value: typeof own.ratio === 'number' ? `${own.ratio}×` : String(own.ratio),
      valueEn: typeof own.ratio === 'number' ? `${own.ratio}x` : String(own.ratio),
      sub: desc,
      subEn: desc,
    });
  }

  // The most-used enabled tokens, never more than five lines.
  const tokensBody = await optional('/api/token/?p=1&page_size=20');
  const data = tokensBody?.data;
  const tokens = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
  const live = tokens.filter((t) => t && typeof t === 'object' && Number(t.status) === 1);
  live.sort((a, b) => (toNumber(b.used_quota) ?? 0) - (toNumber(a.used_quota) ?? 0));
  for (const token of live.slice(0, 5)) {
    const name = String(token.name || '').trim().slice(0, 30) || '未命名';
    const remain = toNumber(token.remain_quota);
    const spent = toNumber(token.used_quota);
    const expiry = toNumber(token.expired_time);
    const expiryText = expiry !== null && expiry > 0 ? stamp(expiry * 1000) : '';
    const spentText = spent !== null ? cash(spent) : '';
    facts.push({
      label: `令牌「${name}」`,
      labelEn: `Token "${name}"`,
      value: token.unlimited_quota === true ? '无限额度' : (remain !== null ? cash(remain) : ''),
      valueEn: token.unlimited_quota === true ? 'unlimited' : undefined,
      sub: [spentText ? `已用 ${spentText}` : '', expiryText ? `${expiryText} 到期` : ''].filter(Boolean).join(' · '),
      subEn: [spentText ? `${spentText} used` : '', expiryText ? `expires ${expiryText}` : ''].filter(Boolean).join(' · '),
    });
  }

  // Only current releases have subscriptions; `subscriptions` lists the active ones.
  const subscriptionBody = await optional('/api/subscription/self');
  for (const item of (Array.isArray(subscriptionBody?.subscriptions) ? subscriptionBody.subscriptions : []).slice(0, 2)) {
    const subscription = item?.subscription;
    const total = toNumber(subscription?.amount_total);
    const spent = toNumber(subscription?.amount_used);
    if (total === null || spent === null) continue;
    const reset = toNumber(subscription.next_reset_time);
    const end = toNumber(subscription.end_time);
    const resets = reset !== null && reset > 0 ? stamp(reset * 1000) : '';
    const expires = !resets && end !== null && end > 0 ? stamp(end * 1000) : '';
    if (total > 0 && spent >= 0) {
      const n = windows.length + 1;
      const value = q => round2(q / units.perUnit * units.rate);
      windows.push(makeWindow({
        id: `subscription-${n}`, shortLabel: `套餐${n}`, shortLabelEn: `Plan ${n}`,
        label: `订阅额度 ${n}`, labelEn: `Subscription ${n}`, usedPercent: spent / total * 100,
        used: value(spent), total: value(total), remaining: value(Math.max(0,total-spent)), unit: units.currency,
        resetsAt: resets ? reset * 1000 : expires ? end * 1000 : null, expires: Boolean(expires),
      }));
    }
    facts.push({
      label: '订阅额度',
      labelEn: 'Subscription',
      value: `已用 ${cash(spent)} / ${cash(total)}`,
      valueEn: `${cash(spent)} used of ${cash(total)}`,
      sub: resets ? `下次重置 ${resets}` : (expires ? `到期 ${expires}` : ''),
      subEn: resets ? `resets ${resets}` : (expires ? `expires ${expires}` : ''),
    });
  }

  return facts.filter((fact) => fact && fact.value);
}

/**
 * What the account spent since this machine's midnight. `/api/log/self/stat` sums the
 * consumption logs between two timestamps (the site's own dashboard asks the same way), so
 * "today" starts at local midnight. On current builds a scoped token needs `usage:read` for it:
 * a refusal leaves the figure out, it never fails the balance.
 */
async function fetchTodayUsage(runtime, source, headers, units, now, signal) {
  const none = { amount: null, hint: '', hintEn: '' };
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const url = `${source.baseUrl}/api/log/self/stat?start_timestamp=${Math.floor(midnight.getTime() / 1000)}&end_timestamp=${Math.floor(now / 1000)}`;
  let body;
  try {
    body = await fetchJson(url, { headers, signal, fetchImpl: runtime.fetchImpl });
  } catch (err) {
    if (err?.quotaCode === 'caller_aborted' || signal?.aborted) throw err;
    if (/usage:read/i.test(String(err?.serverMessage || ''))) {
      return {
        amount: null,
        hint: '访问令牌没有 usage:read 权限，未显示今日已用；重新生成令牌时授予该权限即可。',
        hintEn: 'The access token lacks the usage:read scope, so today\'s spending is not shown; grant it when generating the token.',
      };
    }
    return none;
  }
  const spent = toNumber(body?.data?.quota);
  if (body?.success === false || spent === null) return none;
  return { amount: round2((spent / units.perUnit) * units.rate), hint: '', hintEn: '' };
}

/**
 * The site's own name when it set one, else nothing (the adapter's own name is used; a name the
 * user typed under `displayName` is applied by the registry on top). "New API" is that field's
 * default and is not treated as a name of its own.
 */
export function newApiDisplayLabel(statusData) {
  const site = String(statusData?.system_name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return site && !/^new\s*api$/i.test(site) ? site : '';
}

export const newApiAdapter = {
  id: 'newapi',
  name: 'NewAPI',
  shortName: 'NewAPI',
  category: 'balance',
  tier: 'official',
  credentialRef: 'QUOTA_NEWAPI_ACCESS_TOKEN',
  defaultEnvRefs: ['NEWAPI_ACCESS_TOKEN'],
  // Every provider served by the site registered as this adapter's Base URL is routed here
  // (see QuotaRegistryService.resolveAdapter), whatever that provider is called.
  matchesConfiguredHost: true,
  setupHintZh: '在 NewAPI「个人设置」生成系统访问令牌；v0.8 / v0.9 站点还要在「附加参数」里填用户 ID，例如 {"userId": 12}；显示名称默认取站点的系统名称，也可用 displayName 指定。',
  setupHintEn: 'Generate a system access token on the NewAPI personal settings page; v0.8 / v0.9 sites also need the user ID under "Extra parameters", e.g. {"userId": 12}; the name shown defaults to the site\'s system name and can be set with displayName.',
  // Shown as the example in the settings field for the adapter's `extra` parameters.
  extraHint: '{"userId": 12}',
  description: 'NewAPI 用户余额：用个人访问令牌读取账户剩余额度、已用额度与请求数',
  descriptionEn: 'NewAPI account balance from a personal access token: remaining quota, spent quota and request count',

  match({ providerId = '' } = {}) {
    return /new-?api/.test(String(providerId || '').toLowerCase()) ? 95 : 0;
  },

  async resolveSource(runtime, { matchCtx = {} } = {}) {
    const override = runtime.settings.providerOverrides?.[this.id] || {};
    const cred = await resolveFirstCredential(runtime, [override.credentialRef, this.credentialRef, ...this.defaultEnvRefs].filter(Boolean));
    if (!cred) return null;
    // The site: the one registered for this adapter, else the one serving the selected model.
    const profile = matchCtx.providerId && typeof runtime.getDshProviderProfile === 'function'
      ? runtime.getDshProviderProfile(matchCtx.providerId)
      : null;
    const userId = String(override.extra?.userId || '').trim();
    return {
      token: cred.token,
      source: cred.source === 'env' ? `env (${cred.ref})` : `dsh (${cred.ref})`,
      fingerprint: `${cred.fingerprint}|${siteBaseOf(override.baseUrl) || siteBaseOf(profile?.baseURL)}`,
      baseUrl: siteBaseOf(override.baseUrl) || siteBaseOf(profile?.baseURL),
      userId: /^\d{1,12}$/.test(userId) ? userId : '',
    };
  },

  /** Detection-only probe for the settings list: reports the access token when one is stored. */
  async detectSource(runtime) {
    const override = runtime.settings.providerOverrides?.[this.id] || {};
    const cred = await resolveFirstCredential(runtime, [override.credentialRef, this.credentialRef, ...this.defaultEnvRefs].filter(Boolean));
    return cred ? { source: cred.source === 'env' ? `env (${cred.ref})` : `dsh (${cred.ref})`, fingerprint: cred.fingerprint } : null;
  },

  async fetch(runtime, source, { signal } = {}) {
    const now = runtime.now ? runtime.now() : Date.now();
    if (!source.baseUrl) {
      return buildStatusSnapshot(this, {
        status: 'unconfigured',
        statusMessage: '未找到 NewAPI 站点地址：请在「配置」的「自定义端点 / Base URL」里填入站点首页地址（如 https://api.example.com）。',
        statusMessageEn: 'No NewAPI site address: enter the site root (e.g. https://api.example.com) under "Custom endpoint / Base URL" in Configure.',
        source: source.source,
        fetchedAt: now,
      });
    }

    const headers = { authorization: `Bearer ${source.token}` };
    if (source.userId) headers['new-api-user'] = source.userId;

    let body;
    try {
      body = await fetchJson(`${source.baseUrl}/api/user/self`, { headers, signal, fetchImpl: runtime.fetchImpl });
    } catch (err) {
      if (err?.quotaCode === 'caller_aborted' || signal?.aborted) throw err;
      const explained = explainNewApiRejection(err?.serverMessage || '', source);
      if (!explained) throw err;
      return buildStatusSnapshot(this, { ...explained, source: source.source, fetchedAt: now });
    }

    if (!body || typeof body !== 'object') throw quotaError('parse_error', 'NewAPI response is not an object');
    if (body.success === false) {
      const explained = explainNewApiRejection(body.message, source);
      if (explained) return buildStatusSnapshot(this, { ...explained, source: source.source, fetchedAt: now });
      throw quotaError('parse_error', `NewAPI: ${String(body.message || 'request rejected').slice(0, 120)}`);
    }
    const user = body.data && typeof body.data === 'object' ? body.data : null;
    const quota = toNumber(user?.quota);
    if (!user || quota === null) throw quotaError('parse_error', 'NewAPI response missing the user quota');

    // Optional: decides the unit and the currency of the amounts, and names the site.
    const statusBody = await maybeFetchJson(`${source.baseUrl}/api/status`, { signal, fetchImpl: runtime.fetchImpl });
    const statusData = statusBody?.data && typeof statusBody.data === 'object' ? statusBody.data : null;
    const units = newApiQuotaUnits(statusData);
    const today = await fetchTodayUsage(runtime, source, headers, units, now, signal);
    const windows = [];
    const facts = await collectAccountFacts(runtime, source, headers, user, units, signal, windows);
    const label = newApiDisplayLabel(statusData);
    const who = label || this.shortName;

    const amount = round2((quota / units.perUnit) * units.rate);
    const used = toNumber(user.used_quota);
    const usedAmount = used === null ? null : round2((used / units.perUnit) * units.rate);
    const requests = toNumber(user.request_count);
    const account = String(user.display_name || user.username || '').trim().slice(0, 40);
    const group = typeof user.group === 'string' ? user.group.trim().slice(0, 40) : '';
    const money = moneyOf(units);
    const factsZh = [
      account,
      group ? `分组 ${group}` : '',
      today.amount !== null ? `今日已用 ${money(today.amount)}` : '',
      usedAmount !== null ? `累计已用 ${money(usedAmount)}` : '',
      requests !== null ? `请求 ${requests} 次` : '',
    ].filter(Boolean).join(' · ');
    const factsEn = [
      account,
      group ? `group ${group}` : '',
      today.amount !== null ? `today ${money(today.amount)}` : '',
      usedAmount !== null ? `used in total ${money(usedAmount)}` : '',
      requests !== null ? `${requests} requests in total` : '',
    ].filter(Boolean).join(' · ');
    const hint = today.hint ? ` ${today.hint}` : '';
    const hintEn = today.hintEn ? ` ${today.hintEn}` : '';

    const snap = buildStatusSnapshot(this, {
      status: 'ok',
      kind: 'balance',
      source: source.source,
      balance: { amount, currency: units.currency, parts: [] },
      windows,
      facts,
      coverage: `${who} 账户余额${factsZh ? ` · ${factsZh}` : ''}`,
      coverageEn: `${who} account balance${factsEn ? ` · ${factsEn}` : ''}`,
      note: `余额属于该 ${who} 账户，账户下的所有令牌与模型共用。数据来自 /api/user/self 与 /api/log/self/stat（个人访问令牌）。单击胶囊立即刷新。${hint}`,
      noteEn: `The balance belongs to this ${who} account and is shared by all of its tokens and models. Data from /api/user/self and /api/log/self/stat (personal access token). Click chip to refresh.${hintEn}`,
      fetchedAt: now,
    });
    // The chip and the card call the account by the site's own name when there is one.
    return label ? { ...snap, adapterName: label, shortName: label } : snap;
  },
};
