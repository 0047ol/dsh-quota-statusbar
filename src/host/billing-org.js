/**
 * Billing add-on adapters for the organization behind a provider: the OpenAI API
 * platform (Admin Key), the Anthropic Claude Console (Admin Key) and GitHub
 * Copilot (personal access token).
 *
 * A billing add-on stays out of automatic routing (`match()` is always 0), so the
 * provider adapters keep their snapshots. Once its own credential is configured,
 * the registry appends the rows of `fetchFacts` to the snapshot of every provider
 * the `families` patterns accept, and `fetch` shows the same rows on their own
 * from the settings card. The rows state what the report says: no balance or
 * remaining allowance is estimated from them, and nothing that identifies the
 * account (key, e-mail, organization or user id) is shown.
 *
 * Request shapes and field names were read from the primary sources:
 *   OpenAI     github.com/openai/openai-openapi: /organization/costs,
 *              /organization/usage/completions, /organization/spend_limit
 *   Anthropic  platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api
 *              and the API reference of /v1/organizations/analytics/usage
 *   GitHub     docs.github.com/en/rest/billing/usage and the REST API description
 *              of /users/{username}/settings/billing/ai_credit/usage
 */
import {
  buildStatusSnapshot,
  fetchJson,
  quotaError,
  resolveFirstCredential,
  round1,
  round2,
  sha16,
  toNumber,
} from './adapters/types.js';

const DAY_MS = 86_400_000;
/** The span every row is labelled with: the seven days ending now. */
const WINDOW_MS = 7 * DAY_MS;
/** Names the plugin to the APIs that expect a User-Agent; GitHub refuses a request that has none. */
const USER_AGENT = 'dsh-quota-statusbar';

/* ----------------------------------------------------------------------------
 * Formatting
 * ------------------------------------------------------------------------- */

/**
 * Money as one readable string: two decimals, or four when two would round a
 * real amount to zero (a week of light API traffic can cost fractions of a cent).
 * USD takes its sign; any other currency is spelled out after the amount.
 */
function money(amount, currency = 'USD') {
  const value = Number(amount);
  const code = String(currency || 'USD').toUpperCase();
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const digits = abs > 0 && abs < 0.005 ? 4 : 2;
  return code === 'USD' ? `${sign}$${abs.toFixed(digits)}` : `${sign}${abs.toFixed(digits)} ${code}`;
}

/** A token count in the short engineering form (1.23M, 45.6K); counts below ten thousand stay exact. */
function compact(count) {
  const value = Number(count);
  if (value >= 1e6) return `${trimZeros((value / 1e6).toFixed(2))}M`;
  if (value >= 1e4) return `${trimZeros((value / 1e3).toFixed(1))}K`;
  return String(Math.round(value));
}

function trimZeros(text) {
  return text.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

/** A summed quantity with at most two decimals; a positive sum below that precision reads "<0.01", not "0". */
function quantity(amount) {
  const rounded = round2(amount);
  return rounded === 0 && amount > 0 ? '<0.01' : String(rounded);
}

/** `sum + value` for a sum that starts unknown: it stays null until a number arrives. */
function addTo(sum, value) {
  return value === null ? sum : (sum ?? 0) + value;
}

function requestCount(requests, en) {
  return requests === null ? '' : (en ? `${requests} requests` : `${requests} 次请求`);
}

/** Input and output token counts as [zh, en] parts; a count the report omitted has no part. */
function tokenParts(input, output) {
  return [
    input !== null ? [`输入 ${compact(input)}`, `${compact(input)} in`] : null,
    output !== null ? [`输出 ${compact(output)}`, `${compact(output)} out`] : null,
  ].filter(Boolean);
}

/** The value of a usage line: the reported total, else its input / output split, else the request count. */
function valueOfTokens(total, input, output, requests) {
  if (total !== null) return { value: `${compact(total)} tokens` };
  const parts = tokenParts(input, output);
  if (parts.length > 0) {
    return {
      value: `${parts.map((part) => part[0]).join(' · ')} tokens`,
      valueEn: `${parts.map((part) => part[1]).join(' · ')} tokens`,
    };
  }
  if (requests !== null) return { value: requestCount(requests, false), valueEn: requestCount(requests, true) };
  return null;
}

/**
 * The costliest model of `[model, amount]` pairs and its share of the cost. The
 * share is left out when discounts cancelled the total or outgrew it: of
 * nothing, nothing is a share.
 */
function topModelFact(entries, total, currency) {
  const top = [...entries].sort((a, b) => b[1] - a[1])[0];
  if (!top) return null;
  const share = total > 0 && top[1] <= total ? round1((top[1] / total) * 100) : null;
  return {
    label: '花费最高模型',
    labelEn: 'Top model by cost',
    value: top[0],
    sub: [money(top[1], currency), share !== null ? `占总费用 ${share}%` : ''].filter(Boolean).join(' · '),
    subEn: [money(top[1], currency), share !== null ? `${share}% of cost` : ''].filter(Boolean).join(' · '),
  };
}

/* ----------------------------------------------------------------------------
 * Credentials, requests and the failure policy
 * ------------------------------------------------------------------------- */

/**
 * The add-on's own credential: the user's override name, then the card's
 * credential name, then the well-known environment variables. The DSH provider's
 * key is deliberately not borrowed: these endpoints want an administrative or
 * plan key, and a normal API key would only draw a 403.
 */
async function addonCredential(runtime, adapter) {
  const override = runtime.settings?.providerOverrides?.[adapter.id] || {};
  const refs = [override.credentialRef, adapter.credentialRef, ...(adapter.defaultEnvRefs || [])].filter(Boolean);
  const cred = await resolveFirstCredential(runtime, refs);
  if (!cred) return null;
  return { ...cred, label: cred.source === 'env' ? `env (${cred.ref})` : `dsh (${cred.ref})`, override };
}

function nowOf(runtime) {
  return runtime.now ? runtime.now() : Date.now();
}

/**
 * One optional request, reported as its value or as the error it failed with. A
 * call the caller cancelled stays cancelled, so nothing half-read is ever kept.
 */
async function settle(run, signal) {
  try {
    return { ok: true, value: await run() };
  } catch (err) {
    if (err?.quotaCode === 'caller_aborted' || signal?.aborted) throw err;
    return { ok: false, error: err };
  }
}

/**
 * Run the add-on's independent detail requests one after another (a burst is
 * what trips a per-minute limit) and keep the rows of those that succeeded.
 */
async function collect(groups, { signal, now } = {}) {
  const facts = [];
  const failures = [];
  for (const group of groups) {
    const outcome = await settle(group.run, signal);
    if (outcome.ok) facts.push(...outcome.value);
    else failures.push({ label: group.label, labelEn: group.labelEn, error: outcome.error });
  }
  return { facts: facts.filter(Boolean), failures, attempts: groups.length, now };
}

/**
 * The one error to raise once every request failed. The registry phrases its
 * message and its back-off from `quotaCode`, so a rejected key is reported as
 * that rather than as the network error another request may have hit.
 */
function primaryError(errors) {
  const rank = { auth_failed: 0, rate_limited: 1 };
  const err = errors.slice().sort((a, b) => (rank[a?.quotaCode] ?? 2) - (rank[b?.quotaCode] ?? 2))[0];
  // The registry prints `message`, while fetchJson keeps the service's own reason apart in
  // `serverMessage`; folding it in lets a rejected key be explained in the service's words.
  if (err?.serverMessage && !String(err.message).includes(err.serverMessage)) {
    err.message = `${err.message}: ${err.serverMessage}`;
  }
  return err;
}

/**
 * The rows for the registry. A failed request costs its own rows and nothing
 * else; only when every request failed is the error raised, so the registry can
 * back off and explain it instead of keeping an empty view of a dead key.
 */
function factsOrThrow(outcome) {
  if (outcome.failures.length >= outcome.attempts) throw primaryError(outcome.failures.map((failure) => failure.error));
  return outcome.facts;
}

/** Why a request failed, in the service's own words when it gave one; fetchJson has masked key-like runs in it. */
function reasonOf(err) {
  return String(err?.serverMessage || err?.message || err?.quotaCode || 'request failed').slice(0, 120);
}

/**
 * The settings card's view of an add-on: the rows alone. With no row at all it
 * is a stub that says why, so a "test" click explains an empty report instead of
 * looking like a success. When every request failed the error is raised for the
 * registry instead: it backs off, and keeps a last good snapshot as stale rather
 * than letting a transient failure replace it with an empty view.
 */
function standaloneSnapshot(adapter, source, outcome, texts) {
  factsOrThrow(outcome);
  const failed = (en) => outcome.failures
    .map((failure) => (en ? `${failure.labelEn} (${reasonOf(failure.error)})` : `${failure.label}（${reasonOf(failure.error)}）`))
    .join(en ? ', ' : '、');
  const shared = {
    kind: 'balance',
    source: source.source,
    coverage: texts.coverage,
    coverageEn: texts.coverageEn,
    fetchedAt: outcome.now,
  };
  if (outcome.facts.length === 0) {
    const message = outcome.failures.length > 0
      ? {
          statusMessage: `没有取到任何明细。失败的请求：${failed(false)}；其余请求在所选时间范围内没有数据。`,
          statusMessageEn: `No detail could be read. Failed requests: ${failed(true)}; the others report no data for the period.`,
        }
      : { statusMessage: texts.empty, statusMessageEn: texts.emptyEn };
    return buildStatusSnapshot(adapter, {
      ...shared,
      status: 'stub',
      note: texts.note,
      noteEn: texts.noteEn,
      ...message,
    });
  }
  const partial = outcome.failures.length > 0
    ? { note: `${texts.note} 部分请求失败：${failed(false)}。`, noteEn: `${texts.noteEn} Failed requests: ${failed(true)}.` }
    : { note: texts.note, noteEn: texts.noteEn };
  return buildStatusSnapshot(adapter, { ...shared, status: 'ok', facts: outcome.facts, ...partial });
}

/**
 * Every row of a cursor-paginated report (`has_more` / `next_page`, the cursor
 * passed back as `page`). A report still long after `maxPages`, or one whose
 * later page fails, raises: a half-read report would pass an under-count off as
 * the total.
 */
async function pagedReport(url, request, readPage, maxPages) {
  const rows = [];
  let page = null;
  for (let index = 0; index < maxPages; index++) {
    const body = await fetchJson(page ? `${url}&page=${encodeURIComponent(page)}` : url, request);
    rows.push(...readPage(body));
    if (!body?.has_more || !body?.next_page) return rows;
    page = String(body.next_page);
  }
  throw quotaError('parse_error', 'report has more pages than expected');
}

/* ----------------------------------------------------------------------------
 * OpenAI API platform (Admin Key)
 * ------------------------------------------------------------------------- */
const OPENAI_API = 'https://api.openai.com/v1';
/**
 * A usage page returns at most 31 daily buckets and a costs page takes 1 to 180.
 * The default of 7 could cut a seven-day span that starts mid-day into eight.
 */
const OPENAI_BUCKETS_PER_PAGE = '31';

/** `/organization/usage/*` and `/organization/costs`: `start_time` in Unix seconds, `end_time` exclusive. */
function openaiReportUrl(path, startSec, endSec, groupBy) {
  const query = new URLSearchParams({ start_time: String(startSec), end_time: String(endSec), bucket_width: '1d' });
  if (groupBy) query.set('group_by', groupBy);
  query.set('limit', OPENAI_BUCKETS_PER_PAGE);
  return `${OPENAI_API}${path}?${query}`;
}

/**
 * The model a costs result bills: the model the API associates with it, else the
 * line item's own "model, token_type" prefix. A charge that names no model (a
 * batch discount) returns null: it counts toward the total, never toward a ranking.
 */
function costModel(result) {
  const reported = String(result?.model || '').trim();
  if (reported) return reported.slice(0, 60);
  const lineItem = String(result?.line_item || '');
  const comma = lineItem.indexOf(',');
  return comma > 0 ? lineItem.slice(0, comma).trim().slice(0, 60) : null;
}

/** Spend per currency, then the costliest model of the largest currency. */
function openaiCostFacts(results) {
  const totals = new Map();
  const byModel = new Map();
  for (const result of results) {
    const value = toNumber(result?.amount?.value);
    if (value === null) continue;
    const currency = String(result?.amount?.currency || 'usd').toUpperCase() || 'USD';
    totals.set(currency, (totals.get(currency) ?? 0) + value);
    const model = costModel(result);
    if (model) {
      if (!byModel.has(currency)) byModel.set(currency, new Map());
      byModel.get(currency).set(model, (byModel.get(currency).get(model) ?? 0) + value);
    }
  }
  // The largest currency is the plain cost line; any other is listed beside it with its code.
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) return [];
  const facts = ranked.map(([currency, amount], index) => ({
    label: index === 0 ? '近 7 天费用' : `近 7 天费用（${currency}）`,
    labelEn: index === 0 ? 'Last 7 days cost' : `Last 7 days cost (${currency})`,
    value: money(amount, currency),
  }));
  const [currency, total] = ranked[0];
  const top = byModel.has(currency) ? topModelFact(byModel.get(currency).entries(), total, currency) : null;
  if (top) {
    facts.push(top);
  }
  return facts;
}

function openaiUsageFacts(results) {
  const sum = (field) => results.reduce((total, result) => addTo(total, toNumber(result?.[field])), null);
  const input = sum('input_tokens');
  const cached = sum('input_cached_tokens');
  const output = sum('output_tokens');
  const requests = sum('num_model_requests');
  const value = valueOfTokens(null, input, output, requests);
  if (!value) return [];
  // input_tokens already contains the cached tokens, so the cache is a share of it, not an addition.
  const parts = [
    cached !== null ? [`其中缓存 ${compact(cached)}`, `${compact(cached)} cached`] : null,
    requests !== null ? [requestCount(requests, false), requestCount(requests, true)] : null,
  ].filter(Boolean);
  return [{
    label: '近 7 天 Completions 用量',
    labelEn: 'Last 7 days completions usage',
    ...value,
    sub: parts.map((part) => part[0]).join(' · '),
    subEn: parts.map((part) => part[1]).join(' · '),
  }];
}

/** The organization's hard spend limit. The API states the threshold in cents. */
function openaiSpendLimitFact(body) {
  const threshold = toNumber(body?.threshold_amount);
  if (threshold === null) return null;
  const interval = String(body?.interval || '');
  const status = String(body?.enforcement?.status || '');
  const label = (table, key) => (Object.hasOwn(table, key) ? table[key] : null);
  // Only `month` is published; any other interval is repeated as it came rather than dropped.
  const cadence = label({ month: ['月', 'month'] }, interval) ?? [interval, interval];
  const enforcement = label({
    enforcing: ['生效中，超限请求将被拦截', 'enforcing: requests over the limit are blocked'],
    inactive: ['未生效', 'inactive'],
  }, status) ?? ['', ''];
  return {
    label: '消费上限',
    labelEn: 'Spend limit',
    value: `${money(threshold / 100, body?.currency)}${cadence[0] ? ` / ${cadence[0]}` : ''}`,
    valueEn: `${money(threshold / 100, body?.currency)}${cadence[1] ? ` / ${cadence[1]}` : ''}`,
    sub: enforcement[0],
    subEn: enforcement[1],
  };
}

async function openaiCollect(runtime, source, { signal } = {}) {
  const now = nowOf(runtime);
  // The range is the seven days ending now; the API takes Unix seconds.
  const endSec = Math.floor(now / 1000);
  const startSec = Math.floor((now - WINDOW_MS) / 1000);
  const request = {
    headers: { authorization: `Bearer ${source.token}`, 'user-agent': USER_AGENT },
    signal,
    fetchImpl: runtime.fetchImpl,
  };
  const results = (body) => (Array.isArray(body?.data) ? body.data : [])
    .flatMap((bucket) => (Array.isArray(bucket?.results) ? bucket.results : []));
  const costs = (groupBy) => pagedReport(openaiReportUrl('/organization/costs', startSec, endSec, groupBy), request, results, 3);
  return collect([
    {
      label: '费用',
      labelEn: 'costs',
      run: async () => {
        let rows;
        try {
          // The costs endpoint cannot group by model. Its line items name one ("model, token_type"),
          // and the result carries that model's name when it has one.
          rows = await costs('line_item');
        } catch (err) {
          // Only a report that could not be parsed (normally too large for the response cap) is
          // replaced by the plain totals; any other failure stays a failure.
          if (err?.quotaCode !== 'parse_error') throw err;
          rows = await costs(null);
        }
        return openaiCostFacts(rows);
      },
    },
    {
      label: '用量',
      labelEn: 'usage',
      // Totals only: grouping by model would repeat every model once per day for no extra fact.
      run: async () => openaiUsageFacts(await pagedReport(openaiReportUrl('/organization/usage/completions', startSec, endSec, null), request, results, 3)),
    },
    {
      label: '消费上限',
      labelEn: 'spend limit',
      run: async () => {
        let body;
        try {
          body = await fetchJson(`${OPENAI_API}/organization/spend_limit`, request);
        } catch (err) {
          // 404 is the documented answer for an organization without a hard limit, not a failure.
          if (err?.httpStatus === 404) return [];
          throw err;
        }
        const fact = openaiSpendLimitFact(body);
        return fact ? [fact] : [];
      },
    },
  ], { signal, now });
}

const OPENAI_VIEW = {
  coverage: 'OpenAI 组织 API 平台账单（近 7 天）',
  coverageEn: 'OpenAI organization API platform billing (last 7 days)',
  note: '数据来自 OpenAI /v1/organization/costs、/usage/completions 与 /spend_limit（Admin Key）。单击胶囊立即刷新。',
  noteEn: 'Rows from OpenAI /v1/organization/costs, /usage/completions and /spend_limit (Admin Key). Click chip to refresh.',
  empty: '近 7 天没有读到任何费用、用量或消费上限：组织在此期间可能没有 API 用量。',
  emptyEn: 'No cost, usage or spend limit was read for the last 7 days: the organization may have had no API usage in that time.',
};

/* ----------------------------------------------------------------------------
 * Anthropic Claude Console (Admin Key)
 * ------------------------------------------------------------------------- */
const ANTHROPIC_ANALYTICS = 'https://api.anthropic.com/v1/organizations/analytics';
/** The Usage and Cost Analytics API is in beta and refuses a request that omits this value. */
const ANTHROPIC_BETA = 'analytics-usage-cost-2026-08-24';
/**
 * Rows per page. The default of 20 pages too soon for a list of models, while a
 * 1,000-row page of these wide rows can outgrow the response size cap.
 */
const ANTHROPIC_PAGE_ROWS = 100;

/**
 * `/analytics/usage` and `/analytics/cost`: RFC 3339 timestamps, `starting_at`
 * inclusive and `ending_at` exclusive. The service rounds both ends down to the
 * hour. Groups are listed in the bracket form the API documents.
 */
function anthropicUrl(path, now, groupByModel) {
  const query = `starting_at=${new Date(now - WINDOW_MS).toISOString()}&ending_at=${new Date(now).toISOString()}${groupByModel ? '&group_by[]=model' : ''}&limit=${ANTHROPIC_PAGE_ROWS}`;
  return `${ANTHROPIC_ANALYTICS}/${path}?${query}`;
}

function anthropicUsageFacts(rows) {
  const field = (name) => rows.reduce((total, row) => addTo(total, toNumber(row?.usage?.[name])), null);
  const total = field('total_tokens');
  const input = field('uncached_input_tokens');
  const output = field('output_tokens');
  const cacheRead = field('cache_read_input_tokens');
  // A cache write is reported per retention period; whichever the response carries are added.
  const cacheWrite = rows.reduce((sum, row) => addTo(sum, [toNumber(row?.usage?.cache_creation?.ephemeral_1h_input_tokens), toNumber(row?.usage?.cache_creation?.ephemeral_5m_input_tokens)].reduce(addTo, null)), null);
  const requests = field('requests');
  const value = valueOfTokens(total, input, output, requests);
  if (!value) return [];
  const parts = [
    // Without a total the split is the value itself and is not repeated underneath it.
    ...(total !== null ? tokenParts(input, output) : []),
    cacheRead !== null ? [`缓存读取 ${compact(cacheRead)}`, `${compact(cacheRead)} cache read`] : null,
    cacheWrite !== null ? [`缓存写入 ${compact(cacheWrite)}`, `${compact(cacheWrite)} cache write`] : null,
    requests !== null ? [requestCount(requests, false), requestCount(requests, true)] : null,
  ].filter(Boolean);
  return [{
    label: '近 7 天用量',
    labelEn: 'Last 7 days usage',
    ...value,
    sub: parts.map((part) => part[0]).join(' · '),
    subEn: parts.map((part) => part[1]).join(' · '),
  }];
}

/**
 * Costs come as decimal strings in cents with six decimals ("41280.000000" is
 * $412.80), always in USD. `amount` is the cost after discounts and before any
 * credits, which is what the line says so the figure is not read as amount due.
 */
function anthropicCostFacts(rows) {
  const cents = rows.reduce((total, row) => addTo(total, toNumber(row?.cost?.amount)), null);
  if (cents === null) return [];
  const currency = String(rows.find((row) => toNumber(row?.cost?.amount) !== null)?.cost?.currency || 'USD');
  const requests = rows.reduce((total, row) => addTo(total, toNumber(row?.cost?.requests)), null);
  const total = cents / 100;
  const byModel = new Map();
  for (const row of rows) {
    const model = String(row?.group?.model || '').trim().slice(0, 60);
    const amount = toNumber(row?.cost?.amount);
    // A row without a model (code execution) belongs to the total but to no ranking.
    if (model && amount !== null) byModel.set(model, (byModel.get(model) ?? 0) + amount / 100);
  }
  const parts = [
    requests !== null ? [requestCount(requests, false), requestCount(requests, true)] : null,
    ['折扣后、抵扣积分前的金额', 'after discounts, before credits'],
  ].filter(Boolean);
  const facts = [{
    label: '近 7 天费用',
    labelEn: 'Last 7 days cost',
    value: money(total, currency),
    sub: parts.map((part) => part[0]).join(' · '),
    subEn: parts.map((part) => part[1]).join(' · '),
 }];
  const top = topModelFact(byModel.entries(), total, currency);
  if (top) {
    facts.push(top);
  }
  return facts;
}

async function anthropicCollect(runtime, source, { signal } = {}) {
  const now = nowOf(runtime);
  const request = {
    headers: {
      'x-api-key': source.token,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': ANTHROPIC_BETA,
      'user-agent': USER_AGENT,
    },
    signal,
    fetchImpl: runtime.fetchImpl,
  };
  const rows = (body) => (Array.isArray(body?.data) ? body.data : []);
  const cost = (groupByModel) => pagedReport(anthropicUrl('cost', now, groupByModel), request, rows, 5);
  return collect([
    {
      label: '用量',
      labelEn: 'usage',
      // No grouping and no time bucket: the answer is the single row that totals the whole range.
      run: async () => anthropicUsageFacts(await pagedReport(anthropicUrl('usage', now, false), request, rows, 5)),
    },
    {
      label: '费用',
      labelEn: 'costs',
      run: async () => {
        let costRows;
        try {
          costRows = await cost(true);
        } catch (err) {
          // Only a report that could not be parsed (normally too large for the response cap) is
          // replaced by the plain total; any other failure stays a failure.
          if (err?.quotaCode !== 'parse_error') throw err;
          costRows = await cost(false);
        }
        return anthropicCostFacts(costRows);
      },
    },
  ], { signal, now });
}

const ANTHROPIC_VIEW = {
  coverage: 'Claude Console 组织用量与费用（近 7 天）',
  coverageEn: 'Claude Console organization usage and cost (last 7 days)',
  note: '数据来自 Anthropic /v1/organizations/analytics/usage 与 /cost（Admin Key，beta；数据通常在 4 小时内到齐，最长 24 小时）。单击胶囊立即刷新。',
  noteEn: 'Rows from Anthropic /v1/organizations/analytics/usage and /cost (Admin Key, beta; data usually arrives within 4 hours, up to 24). Click chip to refresh.',
  empty: '近 7 天没有任何用量与费用数据：组织在此期间没有请求，或数据尚未汇总（最长延迟 24 小时）。',
  emptyEn: 'No usage or cost for the last 7 days: the organization had no requests in that time, or the data has not arrived yet (up to 24 hours late).',
};

/* ----------------------------------------------------------------------------
 * GitHub Copilot (personal access token)
 * ------------------------------------------------------------------------- */
const GITHUB_API = 'https://api.github.com';
/** Only AI credits count: a legacy plan's premium requests come as `requests` and must not be added to credits. */
const AI_CREDIT_ITEM = /ai[-_ ]?credits?/i;

function copilotHeaders(token) {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': USER_AGENT,
  };
}

/** The login the report is for, when it was stated: the card's `githubUser` first, then the usual CI variables. */
function statedGithubUser(runtime, override) {
  for (const candidate of [override?.extra?.githubUser, runtime.env?.GITHUB_USERNAME, runtime.env?.GITHUB_ACTOR]) {
    const login = String(candidate || '').trim();
    if (login) return login;
  }
  return '';
}

/**
 * The calendar month a timestamp falls in (`offset` -1 gives the previous one).
 * GitHub resets a plan's AI credits at 00:00 UTC on the first day of a month and
 * logs usage in UTC, so the report's `year` / `month` follow the UTC calendar.
 */
function utcMonth(ms, offset = 0) {
  const date = new Date(ms);
  const first = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1));
  return { year: first.getUTCFullYear(), month: first.getUTCMonth() + 1 };
}

async function copilotCreditItems(request, username, { year, month }) {
  const body = await fetchJson(`${GITHUB_API}/users/${encodeURIComponent(username)}/settings/billing/ai_credit/usage?year=${year}&month=${month}`, request);
  return Array.isArray(body?.usageItems) ? body.usageItems.filter(isAiCreditItem) : [];
}

function isAiCreditItem(item) {
  return AI_CREDIT_ITEM.test(String(item?.unitType || ''));
}

/**
 * One month of AI credits. `grossQuantity` is what was used, `discountQuantity`
 * the part the plan's included allowance covered and `netAmount` what is left to
 * pay (the billing reference states gross - discount = net). No remaining
 * allowance is derived: no API states the plan's allowance.
 */
function copilotCreditRow(items, label, labelEn) {
  const sum = (field) => items.reduce((total, item) => addTo(total, toNumber(item?.[field])), null);
  const gross = sum('grossQuantity');
  if (gross === null) return null;
  const discount = sum('discountQuantity');
  const net = sum('netAmount');
  const parts = [
    discount !== null && discount > 0 ? [`套餐抵扣 ${quantity(discount)} credits`, `${quantity(discount)} credits covered by plan`] : null,
    net !== null ? [`应付 ${money(net)}`, `${money(net)} billable`] : null,
  ].filter(Boolean);
  return {
    label,
    labelEn,
    value: `${quantity(gross)} credits`,
    sub: parts.map((part) => part[0]).join(' · '),
    subEn: parts.map((part) => part[1]).join(' · '),
  };
}

/** The models with the most AI credits of a month, at most `limit`, with their token counts where the report has them. */
function copilotTopModelFacts(items, limit = 3) {
  const byModel = new Map();
  for (const item of items) {
    const model = String(item?.model || '').trim().slice(0, 60);
    const gross = toNumber(item?.grossQuantity);
    if (!model || gross === null) continue;
    const entry = byModel.get(model) ?? { credits: 0, input: null, output: null };
    entry.credits += gross;
    entry.input = addTo(entry.input, toNumber(item?.tokenInput));
    entry.output = addTo(entry.output, toNumber(item?.tokenOutput));
    byModel.set(model, entry);
  }
  return [...byModel.entries()]
    .filter(([, entry]) => entry.credits > 0)
    .sort((a, b) => b[1].credits - a[1].credits)
    .slice(0, limit)
    .map(([model, entry], index) => {
      // Token counts are only reported for recent usage; a zero reads as "not reported", so it gets no part.
      const tokens = tokenParts(entry.input > 0 ? entry.input : null, entry.output > 0 ? entry.output : null);
      const parts = [
        [`${quantity(entry.credits)} credits`, `${quantity(entry.credits)} credits`],
        tokens.length > 0 ? [`${tokens.map((part) => part[0]).join(' · ')} tokens`, `${tokens.map((part) => part[1]).join(' · ')} tokens`] : null,
      ].filter(Boolean);
      return {
        label: `用量 Top ${index + 1}`,
        labelEn: `Top ${index + 1} model`,
        value: model,
        sub: parts.map((part) => part[0]).join(' · '),
        subEn: parts.map((part) => part[1]).join(' · '),
      };
    });
}

async function copilotCollect(runtime, source, { signal } = {}) {
  const request = { headers: copilotHeaders(source.token), signal, fetchImpl: runtime.fetchImpl };
  // The token knows its own login. Asking it costs one request but saves the user from typing the name.
  let username = source.githubUser || statedGithubUser(runtime, runtime.settings?.providerOverrides?.[copilotBillingAdapter.id]);
  if (!username) {
    const me = await settle(() => fetchJson(`${GITHUB_API}/user`, request), signal);
    if (!me.ok) throw me.error;
    username = String(me.value?.login || '').trim();
    if (!username) throw quotaError('parse_error', 'the token has no login');
  }
  const now = nowOf(runtime);
  const current = await settle(() => copilotCreditItems(request, username, utcMonth(now)), signal);
  const previous = await settle(() => copilotCreditItems(request, username, utcMonth(now, -1)), signal);
  const failures = [];
  const failed = (outcome, label, labelEn) => {
    if (!outcome.ok) failures.push({ label, labelEn, error: outcome.error });
  };
  failed(current, '本月', 'this month');
  failed(previous, '上月', 'last month');
  const currentRow = current.ok ? copilotCreditRow(current.value, '本月 AI credits 已用量', 'AI credits used this month') : null;
  const previousRow = previous.ok ? copilotCreditRow(previous.value, '上月 AI credits 已用量', 'AI credits used last month') : null;
  // The ranking belongs to the current month, so it is only read from a month that answered.
  const topModels = current.ok ? copilotTopModelFacts(current.value) : [];
  return { facts: [currentRow, previousRow, ...topModels].filter(Boolean), failures, attempts: 2, now };
}

const COPILOT_VIEW = {
  coverage: 'GitHub Copilot 个人计划的 AI credits（按 UTC 自然月统计）',
  coverageEn: 'AI credits of a personal GitHub Copilot plan (by UTC calendar month)',
  note: '数据来自 GitHub /users/{username}/settings/billing/ai_credit/usage（个人 PAT，Plan 只读权限）。套餐上限没有接口可查，因此不估算剩余额度。单击胶囊立即刷新。',
  noteEn: 'Rows from GitHub /users/{username}/settings/billing/ai_credit/usage (personal PAT, Plan read permission). No API states the plan allowance, so none is estimated. Click chip to refresh.',
  empty: '本月与上月都没有 AI credits 用量：该账号未自购 Copilot 计划，或其用量由组织付费（个人接口不含这部分）。',
  emptyEn: 'No AI credit usage this month or last: the account has no personal Copilot plan, or its usage is billed through an organization (which the user endpoints leave out).',
};

/* ----------------------------------------------------------------------------
 * Adapters
 * ------------------------------------------------------------------------- */
const openaiBillingAdapter = {
  id: 'openai-billing',
  name: 'OpenAI 平台账单',
  shortName: 'OpenAI 账单',
  category: 'balance',
  tier: 'official',
  isBillingAddon: true,
  // API platform usage only: a ChatGPT subscription (the codex adapter) has no organization costs.
  families: { include: [/openai|gpt/i], excludeAdapters: ['codex'] },
  credentialRef: 'QUOTA_OPENAI_ADMIN_KEY',
  defaultEnvRefs: ['OPENAI_ADMIN_KEY'],
  description: 'OpenAI API 平台近 7 天费用、用量与消费上限（组织 Admin Key；不含 ChatGPT 订阅）',
  descriptionEn: 'OpenAI API platform cost, usage and spend limit of the last 7 days (organization Admin Key; not the ChatGPT subscription)',
  setupHintZh: '在 OpenAI 平台「Settings → Organization → API keys」创建 Admin Key 后填写；普通项目 Key 无权读取这些接口。',
  setupHintEn: 'Create an Admin Key under OpenAI platform Settings → Organization → API keys; a project key cannot read these endpoints.',

  match() {
    return 0;
  },

  async resolveSource(runtime) {
    const found = await addonCredential(runtime, this);
    if (!found) return null;
    return { token: found.token, source: found.label, fingerprint: found.fingerprint };
  },

  async detectSource(runtime) {
    const found = await addonCredential(runtime, this);
    return found ? { source: found.label, fingerprint: found.fingerprint } : null;
  },

  async fetchFacts(runtime, source, opts = {}) {
    return factsOrThrow(await openaiCollect(runtime, source, opts));
  },

  async fetch(runtime, source, opts = {}) {
    return standaloneSnapshot(this, source, await openaiCollect(runtime, source, opts), OPENAI_VIEW);
  },
};

const anthropicBillingAdapter = {
  id: 'anthropic-billing',
  name: 'Anthropic Console 用量',
  shortName: 'Claude 用量',
  category: 'balance',
  tier: 'official',
  isBillingAddon: true,
  // Console organizations only: the claude adapter's OAuth windows belong to a claude.ai subscription.
  families: { include: [/anthropic|claude/], excludeAdapters: ['claude'] },
  credentialRef: 'QUOTA_ANTHROPIC_ADMIN_KEY',
  defaultEnvRefs: ['ANTHROPIC_ADMIN_KEY'],
  description: 'Claude Console 组织近 7 天 Token、请求数与费用（Admin Key；不含 claude.ai 订阅）',
  descriptionEn: 'Claude Console organization tokens, requests and cost of the last 7 days (Admin Key; not the claude.ai subscription)',
  setupHintZh: '在 Claude Console 的 Organization settings（platform.claude.com/settings/organization）为组织创建 Admin API Key 后填写；个人 Console 账号需先创建组织。',
  setupHintEn: 'Create an Admin API Key for the organization under Claude Console organization settings (platform.claude.com/settings/organization); a personal Console account must first create an organization.',

  match() {
    return 0;
  },

  async resolveSource(runtime) {
    const found = await addonCredential(runtime, this);
    if (!found) return null;
    return { token: found.token, source: found.label, fingerprint: found.fingerprint };
  },

  async detectSource(runtime) {
    const found = await addonCredential(runtime, this);
    return found ? { source: found.label, fingerprint: found.fingerprint } : null;
  },

  async fetchFacts(runtime, source, opts = {}) {
    return factsOrThrow(await anthropicCollect(runtime, source, opts));
  },

  async fetch(runtime, source, opts = {}) {
    return standaloneSnapshot(this, source, await anthropicCollect(runtime, source, opts), ANTHROPIC_VIEW);
  },
};

async function copilotSource(runtime, adapter) {
  const found = await addonCredential(runtime, adapter);
  if (!found) return null;
  const githubUser = statedGithubUser(runtime, found.override);
  return {
    token: found.token,
    source: found.label,
    // A different login must not reuse the rows cached for the previous one.
    fingerprint: githubUser ? `${found.fingerprint}:${sha16(githubUser)}` : found.fingerprint,
    githubUser,
  };
}

const copilotBillingAdapter = {
  id: 'copilot-billing',
  name: 'GitHub Copilot 账单',
  shortName: 'Copilot 账单',
  category: 'balance',
  tier: 'official',
  isBillingAddon: true,
  // The user endpoints only cover a Copilot plan the person bought themselves; no adapter is excluded.
  families: { include: [/copilot|github/], excludeAdapters: [] },
  credentialRef: 'QUOTA_GITHUB_PAT',
  defaultEnvRefs: ['GITHUB_PAT'],
  description: 'GitHub Copilot 个人计划的 AI credits 月度用量（个人 PAT，Plan 只读权限；不估算剩余额度）',
  descriptionEn: 'Monthly AI credit usage of a personal GitHub Copilot plan (personal PAT with read Plan permission; no remaining allowance is estimated)',
  setupHintZh: '在 GitHub「Settings → Developer settings → Personal access tokens」创建 fine-grained token，账户权限选 Plan（只读）；只反映个人自购 Copilot 计划的用量。',
  setupHintEn: 'Create a fine-grained personal access token under GitHub Settings → Developer settings with the Plan user permission (read); it only reflects a Copilot plan you bought yourself.',

  match() {
    return 0;
  },

  async resolveSource(runtime) {
    return copilotSource(runtime, this);
  },

  async detectSource(runtime) {
    const source = await copilotSource(runtime, this);
    return source ? { source: source.source, fingerprint: source.fingerprint } : null;
  },

  async fetchFacts(runtime, source, opts = {}) {
    return factsOrThrow(await copilotCollect(runtime, source, opts));
  },

  async fetch(runtime, source, opts = {}) {
    return standaloneSnapshot(this, source, await copilotCollect(runtime, source, opts), COPILOT_VIEW);
  },
};

export const BILLING_ORG_ADAPTERS = [openaiBillingAdapter, anthropicBillingAdapter, copilotBillingAdapter];
