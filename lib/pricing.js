/**
 * 计费口径：DeepSeek 官方「按百万 token 计费 + 峰谷打折」的本地实现。
 *
 * 三件事在这里定死，其余模块只读：
 *   1. 金额一律用 **整数单位**（1 单位 = 1e-8 元）传递与累加，避免浮点漂移；
 *   2. 价目表按「模型名子串、最长命中优先」匹配，未知模型落到 _default；
 *   3. 峰谷判定只看北京时间：工作日 09:00–12:00、14:00–18:00 为峰时，
 *      周末（2026-08-23 起）与法定节假日全天为谷时。
 *
 * 价目表是**可配置**的：composition 里给 `prices` 就能整体替换单项，
 * 官方调价时不必改代码。
 */

/** 记账单位：1e-8 元。 */
export const SCALE = 100000000

/** 北京时间相对 UTC 的偏移毫秒数（不依赖宿主时区）。 */
const BEIJING_OFFSET = 8 * 3600 * 1000

/** 峰时段（北京时间整点小时区间，左闭右开）。 */
export const PEAK_HOURS = [
  [9, 12],
  [14, 18],
]

/** 自 2026-08-23（北京时间 00:00）起周末全天按谷价。 */
export const WEEKEND_VALLEY_FROM = Date.UTC(2026, 7, 22, 16, 0, 0)

/** 自 2026-09-19（北京时间 00:00）起法定节假日全天按谷价。 */
export const HOLIDAY_VALLEY_FROM = Date.UTC(2026, 8, 18, 16, 0, 0)

/**
 * 国务院 2026 年放假安排（只列放假日期；调休上班日都落在周末，
 * 周末规则本来就按谷价，无需单列）。
 * ⚠️ 每年 11 月国务院发布次年安排后，需要补下一年的日期。
 */
export const HOLIDAY_VALLEY = new Set([
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
  '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04',
  '2026-10-05', '2026-10-06', '2026-10-07',
])

/** 内置价目表（元 / 百万 token，[谷价, 峰价]）。 */
const FLASH_PRICE = { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] }
const PRO_PRICE = { hit: [0.15, 0.3], miss: [4.5, 9], out: [13.5, 27] }

const BUILTIN_PRICES = {
  'deepseek-v4-flash-vision-exp': FLASH_PRICE,
  'deepseek-v4-flash': FLASH_PRICE,
  'deepseek-v4-pro': PRO_PRICE,
  'deepseek-flash': FLASH_PRICE,
  'deepseek-pro': PRO_PRICE,
  'deepseek-chat': FLASH_PRICE,
  'deepseek-reasoner': PRO_PRICE,
  _default: FLASH_PRICE,
}

/** 数字兜底：非有限值一律当 0，绝不把 NaN 写进账本。 */
function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** 金额（元）→ 记账单位。 */
export function unitsOf(cny) {
  const n = Number(cny)
  if (!Number.isFinite(n)) throw new Error('金额无效')
  const units = Math.round(n * SCALE)
  if (!Number.isSafeInteger(units)) throw new Error('金额超出可记账范围')
  return units
}

/** 记账单位 → 金额（元）。 */
export function cnyOf(units) {
  return Math.round(num(units)) / SCALE
}

/** 单位相加，溢出即抛错（不静默失真）。 */
export function addUnits(a, b) {
  const sum = num(a) + num(b)
  if (!Number.isSafeInteger(sum)) throw new Error('金额合计超出可记账范围')
  return sum
}

/** 北京时间日期键 `YYYY-MM-DD`。 */
export function beijingDay(at = Date.now()) {
  return new Date(num(at) + BEIJING_OFFSET).toISOString().slice(0, 10)
}

/** 北京时间小时（0–23）。 */
export function beijingHour(at) {
  return new Date(num(at) + BEIJING_OFFSET).getUTCHours()
}

/** 北京时间星期（0=周日）。 */
export function beijingWeekday(at) {
  return new Date(num(at) + BEIJING_OFFSET).getUTCDay()
}

/** 是否为法定节假日谷价日。 */
export function isHolidayValley(at) {
  return HOLIDAY_VALLEY.has(beijingDay(at))
}

/**
 * 某一时刻是否处于峰时（决定用 [1] 还是 [0] 档价）。
 * @param {number} at epoch 毫秒
 */
export function isPeak(at = Date.now()) {
  const ms = num(at)
  if (!ms) return false
  if (ms >= WEEKEND_VALLEY_FROM) {
    const dow = beijingWeekday(ms)
    if (dow === 0 || dow === 6) return false
  }
  if (ms >= HOLIDAY_VALLEY_FROM && isHolidayValley(ms)) return false
  const hour = beijingHour(ms)
  for (const [start, end] of PEAK_HOURS) if (hour >= start && hour < end) return true
  return false
}

/**
 * 下一个峰谷切换时刻（epoch 毫秒）；12 天内无切换返回 null。
 * 与 isPeak 同源（含周末与节假日规则），前端倒计时直接用这个值。
 */
export function nextPeakChange(at = Date.now()) {
  const ms = num(at)
  if (!ms) return null
  const current = isPeak(ms)
  const day0 = Math.floor((ms + BEIJING_OFFSET) / 86400000) * 86400000
  for (let d = 0; d <= 12; d++) {
    for (const edge of [0, 9, 12, 14, 18]) {
      const candidate = day0 + d * 86400000 + edge * 3600000 - BEIJING_OFFSET
      if (candidate <= ms + 1) continue
      if (isPeak(candidate) !== current) return candidate
    }
  }
  return null
}

/** 把用户配置的单价格式归一成 {hit,miss,out} 三对 [谷,峰] 价格。 */
function normalizePrice(raw) {
  const out = {}
  for (const key of ['hit', 'miss', 'out']) {
    const value = raw?.[key]
    if (Array.isArray(value)) out[key] = [num(value[0]), num(value[1] ?? value[0])]
    else {
      const both = num(value)
      out[key] = [both, both]
    }
  }
  return out
}

/** 组装生效价目表：自定义项整体覆盖同名内置项，并追加子串键。 */
export function buildPrices(custom) {
  let table = { ...BUILTIN_PRICES }
  if (custom !== null && typeof custom === 'object') {
    table = { ...table }
    for (const [key, value] of Object.entries(custom)) {
      if (typeof key !== 'string' || key === '' || key.length > 80) continue
      if (value === null || typeof value !== 'object') continue
      table[key.toLowerCase()] = normalizePrice(value)
    }
  }
  const keys = Object.keys(table).filter((key) => key !== '_default').sort((a, b) => b.length - a.length)
  return { table, keys, fallback: table._default }
}

/**
 * 按模型名取单价：长子串优先，避免 "pro" 误伤别的模型。
 * @param {{table:object,keys:string[],fallback:object}} prices buildPrices() 的结果
 * @param {string} model
 */
export function priceFor(prices, model) {
  const name = String(model ?? '').toLowerCase()
  if (name !== '') {
    for (const key of prices.keys) if (name.includes(key)) return prices.table[key]
  }
  return prices.fallback
}

/**
 * 一条 provider usage 的费用。
 * @param {object} usage {inputTokens|cacheReadTokens|outputTokens}
 * @param {string} model 模型名
 * @param {number} at epoch 毫秒（决定峰谷）
 * @param {{table:object,keys:string[],fallback:object}} prices
 * @returns {{units:number, peak:boolean, tokens:{input:number,cache:number,output:number}}}
 */
export function usageCost(usage, model, at, prices) {
  const price = priceFor(prices, model)
  const peak = isPeak(at)
  const tier = peak ? 1 : 0
  const input = num(usage?.inputTokens ?? usage?.uncachedInputTokens)
  const cache = num(usage?.cacheReadTokens)
  const output = num(usage?.outputTokens)
  const cny = (cache * price.hit[tier] + input * price.miss[tier] + output * price.out[tier]) / 1e6
  return {
    units: Math.round(cny * SCALE),
    peak,
    tokens: { input, cache, output },
  }
}
