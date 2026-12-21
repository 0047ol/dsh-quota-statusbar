/**
 * Peak-hour rules that providers publish: at peak hours the same usage costs more of the
 * allowance. All three are stated in Beijing time (UTC+8; China has no daylight saving).
 *
 *   - GLM Coding Plan (ZCode / BigModel): peak is Monday to Friday 14:00–18:00 at the full rate;
 *     off peak "模型调用按基础积分消耗的 50% 抵扣".
 *     https://docs.bigmodel.cn/cn/coding-plan/overview
 *   - StepFun Step Plan: peak is Monday to Friday 09:00–12:00 and 14:00–18:00 and "高峰时段消耗的
 *     Credit 为低谷时段的 2 倍". Some older subscriptions are exempt from the time-of-day rule.
 *     https://platform.stepfun.com/docs/zh/step-plan/pricing
 *   - DeepSeek pay-as-you-go prices: peak is Monday to Friday 09:00–12:00 and 14:00–18:00,
 *     excluding China's statutory holidays, and the peak price is twice the off-peak price.
 *     https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 *
 * The first two rules name weekdays only, so they follow the calendar weekday even on a holiday.
 * Only DeepSeek's rule mentions holidays, so only there is the holiday table consulted.
 */

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const pad = (n) => String(n).padStart(2, '0');

/** Every day from `first` to `last` inclusive, both `YYYY-MM-DD`. */
function dayRange(first, last) {
  const out = [];
  for (let t = Date.parse(`${first}T00:00:00Z`); t <= Date.parse(`${last}T00:00:00Z`); t += DAY) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * Days designated as holidays by China's State Council. A year that has no entry yet (the
 * arrangement is published in November) counts as ordinary weekdays; only DeepSeek consults this.
 *   2026: 国办发明电〔2025〕7号  https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm
 *   2027: 国办发明电〔2026〕10号 https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm
 */
const STATUTORY_HOLIDAYS = new Set([
  ...dayRange('2026-01-01', '2026-01-03'),
  ...dayRange('2026-02-15', '2026-02-23'),
  ...dayRange('2026-04-04', '2026-04-06'),
  ...dayRange('2026-05-01', '2026-05-05'),
  ...dayRange('2026-06-19', '2026-06-21'),
  ...dayRange('2026-09-25', '2026-09-27'),
  ...dayRange('2026-10-01', '2026-10-07'),
  ...dayRange('2027-01-01', '2027-01-03'),
  ...dayRange('2027-02-05', '2027-02-13'),
  ...dayRange('2027-04-03', '2027-04-05'),
  ...dayRange('2027-05-01', '2027-05-05'),
  '2027-06-09',
  '2027-09-15',
  ...dayRange('2027-10-01', '2027-10-07'),
]);

const h = (hour) => hour * 60;

/** `[labelZh, labelEn]` for the two states, and the rule's source for the tooltip. */
const PEAK_RULES = {
  'zcode-bigmodel': {
    windows: [[h(14), h(18)]],
    holidays: false,
    onZh: '高峰时段（周一至周五 14:00–18:00）：按基础积分全额抵扣',
    onEn: 'Peak hours (Mon–Fri 14:00–18:00): full base credits',
    offZh: '非高峰时段：按基础积分的 50% 抵扣',
    offEn: 'Off-peak: 50% of the base credits',
    noteZh: '规则出自智谱 GLM Coding Plan 套餐说明，均为北京时间',
    noteEn: 'Rule from the GLM Coding Plan overview; Beijing time',
  },
  stepfun: {
    windows: [[h(9), h(12)], [h(14), h(18)]],
    holidays: false,
    onZh: '高峰时段：Credit 扣减为低谷的 2 倍',
    onEn: 'Peak hours: credits consumed at 2x the off-peak rate',
    offZh: '低谷时段：常规扣减',
    offEn: 'Off-peak: regular deduction',
    noteZh: '规则出自 StepFun Step Plan 计费说明，均为北京时间；部分历史订阅不受分时段扣减约束',
    noteEn: 'Rule from the StepFun Step Plan pricing page; Beijing time. Some older subscriptions are exempt',
  },
  deepseek: {
    windows: [[h(9), h(12)], [h(14), h(18)]],
    holidays: true,
    onZh: '高峰时段：按高峰价计费（空闲价的 2 倍）',
    onEn: 'Peak hours: peak price (2x the off-peak price)',
    offZh: '空闲时段：按空闲价计费（高峰价的一半）',
    offEn: 'Off-peak: off-peak price (half the peak price)',
    noteZh: '规则出自 DeepSeek 价格说明，均为北京时间；法定节假日全天为空闲时段',
    noteEn: 'Rule from the DeepSeek pricing page; Beijing time. Statutory holidays are off-peak all day',
  },
};

/** The Beijing wall-clock date, weekday (0 = Sunday) and minute of day of a moment. */
export function beijingClock(now) {
  const shifted = new Date(now + BEIJING_OFFSET_MS);
  return {
    date: `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`,
    weekday: shifted.getUTCDay(),
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  };
}

export function isStatutoryHoliday(date) {
  return STATUTORY_HOLIDAYS.has(String(date));
}

function isPeakDay(rule, clock) {
  if (clock.weekday === 0 || clock.weekday === 6) return false;
  return !(rule.holidays && isStatutoryHoliday(clock.date));
}

/** Whether `now` is inside a peak window, and whether the day as a whole counts as a peak day. */
export function isPeakAt(rule, now) {
  const clock = beijingClock(now);
  const day = isPeakDay(rule, clock);
  const inWindow = rule.windows.some(([from, to]) => clock.minutes >= from && clock.minutes < to);
  return { active: day && inWindow, day };
}

/** Half-open `[start, end)` intervals of all peak windows from `now` over the next `days` days. */
function peakIntervals(rule, now, days = 10) {
  const out = [];
  for (let offset = 0; offset < days; offset += 1) {
    const clock = beijingClock(now + offset * DAY);
    if (!isPeakDay(rule, clock)) continue;
    const dayStart = Date.parse(`${clock.date}T00:00:00Z`) - BEIJING_OFFSET_MS;
    for (const [from, to] of rule.windows) out.push([dayStart + from * MINUTE, dayStart + to * MINUTE]);
  }
  return out;
}

/** When the peak state next changes after `now`. */
export function nextPeakChange(rule, now) {
  const intervals = peakIntervals(rule, now);
  const current = intervals.find(([start, end]) => start <= now && now < end);
  if (current) return current[1];
  const upcoming = intervals.find(([start]) => start > now);
  return upcoming ? upcoming[0] : null;
}

const WEEKDAY_ZH = ['日', '一', '二', '三', '四', '五', '六'];
const WEEKDAY_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** `14:00` on the same Beijing day, else `周二 09:00` / `Tue 09:00`. */
function labelBeijing(at, now) {
  const clock = beijingClock(at);
  const time = `${pad(Math.floor(clock.minutes / 60))}:${pad(clock.minutes % 60)}`;
  if (clock.date === beijingClock(now).date) return time;
  return { zh: `周${WEEKDAY_ZH[clock.weekday]} ${time}`, en: `${WEEKDAY_EN[clock.weekday]} ${time}` };
}

/**
 * The peak-hour state of an adapter at `now`, or null for adapters without a published rule.
 * Attached to snapshots by the registry and shown as a line in the quota card.
 */
export function peakStatusFor(adapterId, now = Date.now()) {
  const rule = PEAK_RULES[adapterId];
  if (!rule) return null;
  const { active } = isPeakAt(rule, now);
  const changeAt = nextPeakChange(rule, now);
  const when = changeAt !== null ? labelBeijing(changeAt, now) : null;
  return {
    active,
    changeAt,
    text: active
      ? `${rule.onZh}${when ? `，${typeof when === 'string' ? when : when.zh} 结束` : ''}`
      : `${rule.offZh}${when ? `，下次高峰：${typeof when === 'string' ? when : when.zh}` : ''}`,
    textEn: active
      ? `${rule.onEn}${when ? `, until ${typeof when === 'string' ? when : when.en}` : ''}`
      : `${rule.offEn}${when ? `, next peak ${typeof when === 'string' ? when : when.en}` : ''}`,
    note: rule.noteZh,
    noteEn: rule.noteEn,
  };
}
