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
  setupHintZh: '在 NewAPI「个人设置」生成系统访问令牌；v0.8 / v0.9 站点还要在「附加参数」里填用户 ID，例如 {"userId": 12}。',
  setupHintEn: 'Generate a system access token on the NewAPI personal settings page; v0.8 / v0.9 sites also need the user ID under "Extra parameters", e.g. {"userId": 12}.',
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

    // Optional: only decides the unit and the currency the amount is shown in.
    const statusBody = await maybeFetchJson(`${source.baseUrl}/api/status`, { signal, fetchImpl: runtime.fetchImpl });
    const units = newApiQuotaUnits(statusBody?.data && typeof statusBody.data === 'object' ? statusBody.data : null);

    const amount = round2((quota / units.perUnit) * units.rate);
    const used = toNumber(user.used_quota);
    const usedAmount = used === null ? null : round2((used / units.perUnit) * units.rate);
    const requests = toNumber(user.request_count);
    const account = String(user.display_name || user.username || '').trim().slice(0, 40);
    const group = typeof user.group === 'string' ? user.group.trim().slice(0, 40) : '';
    const money = (value) => `${units.currency === 'CNY' ? '¥' : units.currency === 'USD' ? '$' : ''}${value.toFixed(2)}${units.currency === 'CNY' || units.currency === 'USD' ? '' : ` ${units.currency}`}`;
    const factsZh = [
      account,
      group ? `分组 ${group}` : '',
      usedAmount !== null ? `已用 ${money(usedAmount)}` : '',
      requests !== null ? `请求 ${requests} 次` : '',
    ].filter(Boolean).join(' · ');
    const factsEn = [
      account,
      group ? `group ${group}` : '',
      usedAmount !== null ? `used ${money(usedAmount)}` : '',
      requests !== null ? `${requests} requests` : '',
    ].filter(Boolean).join(' · ');

    return buildStatusSnapshot(this, {
      status: 'ok',
      kind: 'balance',
      source: source.source,
      balance: { amount, currency: units.currency, parts: [] },
      coverage: `NewAPI 账户余额${factsZh ? ` · ${factsZh}` : ''}`,
      coverageEn: `NewAPI account balance${factsEn ? ` · ${factsEn}` : ''}`,
      note: '余额属于该 NewAPI 账户，账户下的所有令牌与模型共用。数据来自 /api/user/self（个人访问令牌）。单击胶囊立即刷新。',
      noteEn: 'The balance belongs to this NewAPI account and is shared by all of its tokens and models. Data from /api/user/self (personal access token). Click chip to refresh.',
      fetchedAt: now,
    });
  },
};
