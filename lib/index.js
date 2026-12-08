/**
 * dsh-billing-center — host half.
 *
 * 一个插件把四件事做在一处：
 *   1. **余额**：优先问 `deepseekAccount` 服务（桌面端登录态走 Platform），
 *      没登录或取不到时退回 API key 的 `GET https://api.deepseek.com/user/balance`；
 *   2. **每个会话的花费**：把 `<DSH_HOME>/sessions/**` 的持久化日志折叠成账本
 *      （见 lib/ledger.js），并叠加本轮实时事件，按峰/谷、按天、按模型分账；
 *   3. **充值入口**：给出官方充值地址与预设金额，由前端直接打开；
 *   4. **峰谷用量限制**：自然日内的峰时/谷时/合计上限，超限可只提示，
 *      也可在 `agent/pre-step` 上直接 reject —— 那一轮根本不会开步（turn/end 记 `blocked`）。
 *
 * 所有对外接口都是本机的 JSON 路由，准入沿用宿主统一的 `connection.requestRejection`。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  PEAK_HOURS,
  addUnits,
  beijingDay,
  buildPrices,
  cnyOf,
  isPeak,
  nextPeakChange,
  usageCost,
} from './pricing.js'
import {
  defaultLimits,
  foldLogFile,
  listSessionLogs,
  normalizeLimits,
  peakGate,
} from './ledger.js'
import { qrSvg } from './qr.js'
import {
  DEFAULT_ORIGIN,
  PAYMENT_METHODS,
  capturePayment,
  createPayment,
  isAllowedQrPayload,
  normalizeAmount,
  normalizeMethod,
  resolvePlatformAuth,
} from './recharge.js'

export const name = 'billing-center'

/** 需要宿主先就绪的服务；其余服务一律用 ctx.get 软取。 */
export const inject = ['webServer']

const ROUTE_PREFIX = '/billing-center'
const STATE_SCHEMA_VERSION = 1
/** 折叠算法版本：改了 lib/ledger.js 的口径就要 +1，让旧缓存失效。 */
const FOLD_VERSION = 2
const DEFAULT_RECHARGE_URL = 'https://platform.deepseek.com/top_up'
const DEFAULT_PRESETS = [10, 50, 100, 200, 500]
/** 余额缓存时长：官方接口对频率敏感，默认 30s。 */
const DEFAULT_BALANCE_TTL_MS = 30_000
/** 每个扫描 tick 折叠几个会话，以及 tick 间隔。 */
const SCAN_BATCH = 3
const SCAN_DELAY_MS = 120
/** 每个会话保留的实时用量事件条数上限。 */
const LIVE_EVENT_CAP = 2000

// ---------------------------------------------------------------- 小工具

/** JSON 响应，禁止缓存。 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', String(Buffer.byteLength(body)))
  res.end(body)
}

/** 读取有上限的 JSON 请求体。 */
async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (total === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** DSH 主目录：优先问服务，其次环境变量，最后回落 ~/.dsh。 */
function dshHome(ctx) {
  try {
    const home = ctx.get('homePaths')?.home
    if (typeof home === 'string' && home !== '') return home
  } catch {
    /* 服务缺失，继续兜底 */
  }
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  return join(homedir(), '.dsh')
}

/** 数字兜底。 */
function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** 元 → 展示用两位小数。 */
function money(units) {
  return Math.round(cnyOf(units) * 10000) / 10000
}

/** 客户端身份头/元数据需要的版本号。 */
function clientMeta(config) {
  return {
    version: typeof config.clientVersion === 'string' && config.clientVersion !== '' ? config.clientVersion : '0.2.1-rc.3',
    locale: typeof config.locale === 'string' && config.locale !== '' ? config.locale : 'zh-CN',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  }
}

/**
 * composition 里的充值配置 → 归一化后的充值设置。
 *
 * 现在是**真下单**：金额 + 支付通道 → 平台 `/api/v1/payments` → 支付二维码。
 * `fallbackUrl` 只是「token 不可用 / 接口报错时」的兜底网页。
 */
function rechargeFromConfig(config) {
  const fallbackUrl = typeof config.rechargeUrl === 'string' && /^https?:\/\//i.test(config.rechargeUrl.trim())
    ? config.rechargeUrl.trim().slice(0, 500)
    : DEFAULT_RECHARGE_URL
  const presets = Array.isArray(config.rechargePresets)
    ? config.rechargePresets
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value > 0 && value <= 100000)
      .slice(0, 8)
    : []
  const methods = Array.isArray(config.rechargeMethods)
    ? config.rechargeMethods
      .map((value) => String(value ?? '').toUpperCase())
      .filter((id) => PAYMENT_METHODS.some((method) => method.id === id))
    : []
  return {
    fallbackUrl,
    presets: presets.length > 0 ? presets : DEFAULT_PRESETS.slice(),
    methods: methods.length > 0 ? [...new Set(methods)] : PAYMENT_METHODS.map((method) => method.id),
    defaultMethod: normalizeMethod(config.rechargeMethod),
  }
}

// ---------------------------------------------------------------- 插件主体

/**
 * 插件入口。
 * @param {object} ctx cordis 上下文
 * @param {object} config composition 里给的配置（可空）
 */
export function apply(ctx, config = {}) {
  const settings = config !== null && typeof config === 'object' ? config : {}
  const home = dshHome(ctx)
  // stateFile / sessionsRoot 可覆盖：自测与多 profile 隔离时用得上。
  const statePath = typeof settings.stateFile === 'string' && settings.stateFile !== ''
    ? settings.stateFile
    : join(home, '.dsh-billing-center.json')
  const ledgerRoot = typeof settings.sessionsRoot === 'string' && settings.sessionsRoot !== ''
    ? settings.sessionsRoot
    : join(home, 'sessions')
  /** 平台凭据文件：测试/多 profile 时可覆盖，默认 <DSH_HOME>/.credentials.yaml。 */
  const credentialsPath = typeof settings.credentialsFile === 'string' && settings.credentialsFile !== ''
    ? settings.credentialsFile
    : join(home, '.credentials.yaml')
  const prices = buildPrices(settings.prices)
  const balanceTtlMs = Number.isFinite(Number(settings.balanceTtlMs)) && Number(settings.balanceTtlMs) > 0
    ? Number(settings.balanceTtlMs)
    : DEFAULT_BALANCE_TTL_MS

  /** 磁盘账本：{ version, limits, recharge, ledger: { file: { size, mtimeMs, summary } } } */
  const store = {
    version: STATE_SCHEMA_VERSION,
    limits: defaultLimits(),
    recharge: rechargeFromConfig(settings),
    ledger: {},
    updatedAt: 0,
  }

  /** 余额缓存。 */
  let balanceCache = null
  let balanceInFlight = null
  /** sessionId → 实时用量事件（折叠脚本还没覆盖到的那部分）。 */
  const live = new Map()
  /** sessionId → 已折叠到的最后事件时间。 */
  const foldedLastAt = new Map()
  /** 扫描状态。 */
  const scan = { running: false, total: 0, done: 0, startedAt: 0, finishedAt: 0, queue: [], mode: 'idle' }
  /** 首次枚举完成前，`complete` 一律为 false —— 否则界面会先报「已统计 0 个会话」。 */
  let scanPending = true
  /** 枚举互斥：多个客户端同时打 /state 时不要并发排队。 */
  let scanBusy = false
  let scanTimer = null
  let persistTimer = null
  let disposed = false

  // -------------------------------------------------------------- 持久化

  function applyRecharge(input) {
    const source = input !== null && typeof input === 'object' ? input : {}
    const fallbackUrl = typeof source.fallbackUrl === 'string' && /^https?:\/\//i.test(source.fallbackUrl.trim())
      ? source.fallbackUrl.trim().slice(0, 500)
      : typeof source.url === 'string' && /^https?:\/\//i.test(source.url.trim()) // 旧账本字段
        ? source.url.trim().slice(0, 500)
        : store.recharge.fallbackUrl
    const presets = Array.isArray(source.presets)
      ? source.presets
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value > 0 && value <= 100000)
        .slice(0, 8)
      : store.recharge.presets
    const methods = Array.isArray(source.methods)
      ? [...new Set(source.methods
        .map((value) => String(value ?? '').toUpperCase())
        .filter((id) => PAYMENT_METHODS.some((method) => method.id === id)))]
      : store.recharge.methods
    store.recharge = {
      fallbackUrl,
      presets: presets.length > 0 ? presets : DEFAULT_PRESETS.slice(),
      methods: methods.length > 0 ? methods : PAYMENT_METHODS.map((method) => method.id),
      defaultMethod: normalizeMethod(source.defaultMethod ?? store.recharge.defaultMethod),
    }
  }

  async function loadStore() {
    let raw
    try {
      raw = await readFile(statePath, 'utf8')
    } catch {
      return
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      ctx.logger?.warn?.('billing-center: 账本文件不是合法 JSON，已忽略')
      return
    }
    if (parsed === null || typeof parsed !== 'object') return
    if (parsed.limits !== undefined) store.limits = normalizeLimits(parsed.limits, defaultLimits())
    if (parsed.recharge !== undefined) applyRecharge(parsed.recharge)
    if (parsed.ledger !== null && typeof parsed.ledger === 'object') {
      for (const [file, entry] of Object.entries(parsed.ledger)) {
        if (entry === null || typeof entry !== 'object') continue
        const summary = entry.summary
        if (summary === null || typeof summary !== 'object') continue
        store.ledger[file] = {
          size: num(entry.size),
          mtimeMs: num(entry.mtimeMs),
          summary,
        }
        if (typeof summary.sessionId === 'string' && summary.sessionId !== '') {
          foldedLastAt.set(summary.sessionId, num(summary.lastEventAt))
        }
      }
    }
    store.updatedAt = num(parsed.updatedAt)
  }

  function schedulePersist() {
    if (disposed) return
    if (persistTimer !== null) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      void persistStore()
    }, 1200)
    persistTimer.unref?.()
  }

  async function persistStore() {
    store.updatedAt = Date.now()
    const body = JSON.stringify({
      version: STATE_SCHEMA_VERSION,
      limits: store.limits,
      recharge: store.recharge,
      ledger: store.ledger,
      updatedAt: store.updatedAt,
    })
    try {
      await mkdir(dirname(statePath), { recursive: true })
      const temp = statePath + '.tmp'
      await writeFile(temp, body, 'utf8')
      await rename(temp, statePath)
    } catch (error) {
      ctx.logger?.warn?.(`billing-center: 账本写入失败：${String(error?.message ?? error)}`)
    }
  }

  // -------------------------------------------------------------- 扫描与折叠

  function queueOf(entries, mode) {
    const queue = []
    for (const entry of entries) {
      const cached = store.ledger[entry.file]
      // 折叠算法版本变了就必须重算，否则旧缓存会一直顶着旧口径。
      const fresh = cached !== undefined
        && num(cached.v) === FOLD_VERSION
        && num(cached.size) === entry.size
        && num(cached.mtimeMs) === entry.mtimeMs
      if (mode === 'all' || !fresh) queue.push(entry)
    }
    return queue
  }

  async function scanTick() {
    scanTimer = null
    if (disposed) return
    if (scan.queue.length === 0) {
      scan.running = false
      scan.finishedAt = Date.now()
      scan.mode = 'idle'
      schedulePersist()
      return
    }
    const batch = scan.queue.splice(0, SCAN_BATCH)
    for (const entry of batch) {
      try {
        const summary = await foldLogFile(entry, prices)
        store.ledger[entry.file] = { v: FOLD_VERSION, size: entry.size, mtimeMs: entry.mtimeMs, summary }
        if (summary.sessionId !== '') foldedLastAt.set(summary.sessionId, num(summary.lastEventAt))
        scan.done += 1
      } catch (error) {
        scan.done += 1
        ctx.logger?.warn?.(`billing-center: 折叠 ${entry.file} 失败：${String(error?.message ?? error)}`)
      }
    }
    if (scan.done % 15 === 0) schedulePersist()
    scanTimer = setTimeout(() => { scanTick().catch((error) => ctx.logger?.warn?.('billing-center: 扫描 tick 异常：' + String(error?.message ?? error))) }, SCAN_DELAY_MS)
    scanTimer.unref?.()
  }

  /**
   * 重新枚举日志并排队折叠。
   * @param {'stale'|'all'} mode stale 只处理新增/变更的文件
   */
  async function startScan(mode = 'stale') {
    if (scanBusy) return
    scanBusy = true
    try {
      const entries = await listSessionLogs(ledgerRoot)
      scanPending = false
      // 清掉已经不存在的日志
      const alive = new Set(entries.map((entry) => entry.file))
      let pruned = false
      for (const file of Object.keys(store.ledger)) {
        if (alive.has(file)) continue
        delete store.ledger[file]
        pruned = true
      }
      const queue = queueOf(entries, mode)
      scan.total = entries.length
      scan.done = Math.max(0, entries.length - queue.length)
      scan.mode = queue.length === 0 ? 'idle' : mode
      scan.queue = queue
      if (queue.length === 0) {
        scan.finishedAt = Date.now()
        scan.running = false
        if (pruned) schedulePersist()
        return
      }
      scan.running = true
      scan.startedAt = Date.now()
      if (scanTimer === null && !disposed) scanTimer = setTimeout(() => { scanTick().catch((error) => ctx.logger?.warn?.('billing-center: 扫描 tick 异常：' + String(error?.message ?? error))) }, 30)
    } finally {
      scanBusy = false
    }
  }

  // -------------------------------------------------------------- 实时用量

  function pushLive(sessionId, record) {
    let list = live.get(sessionId)
    if (list === undefined) {
      list = []
      live.set(sessionId, list)
    }
    list.push(record)
    if (list.length > LIVE_EVENT_CAP) list.splice(0, list.length - LIVE_EVENT_CAP)
  }

  function liveTotals(sessionId) {
    const list = live.get(sessionId)
    if (list === undefined || list.length === 0) return { units: 0, peak: 0, valley: 0, calls: 0, byDay: {} }
    const since = num(foldedLastAt.get(sessionId))
    let units = 0
    let peak = 0
    let valley = 0
    let calls = 0
    const byDay = {}
    for (const record of list) {
      if (record.time <= since) continue
      units = addUnits(units, record.units)
      if (record.peak) peak = addUnits(peak, record.units)
      else valley = addUnits(valley, record.units)
      calls += 1
      const row = byDay[record.day] ?? (byDay[record.day] = { units: 0, peak: 0, valley: 0, calls: 0 })
      row.units = addUnits(row.units, record.units)
      row.calls += 1
      if (record.peak) row.peak = addUnits(row.peak, record.units)
      else row.valley = addUnits(row.valley, record.units)
    }
    return { units, peak, valley, calls, byDay }
  }

  function onSessionEvent(session, event) {
    try {
      const sessionId = session !== null && typeof session === 'object' && typeof session.id === 'string'
        ? session.id
        : ''
      if (sessionId === '' || event === null || typeof event !== 'object') return
      if (event.type !== 'assistant/message') return
      const usage = event.data?.usage
      if (usage === null || typeof usage !== 'object') return
      const at = num(event.time ?? event.at ?? Date.now()) || Date.now()
      const model = String(event.data?.message?.source?.model ?? event.data?.source?.model ?? '')
      const cost = usageCost(usage, model, at, prices)
      if (cost === null || typeof cost !== 'object') return
      pushLive(sessionId, {
        time: at,
        units: cost.units,
        peak: cost.peak,
        day: beijingDay(at),
      })
    } catch (error) {
      ctx.logger?.warn?.(`billing-center: 实时用量记账失败：${String(error?.message ?? error)}`)
    }
  }

  // -------------------------------------------------------------- 汇总

  /** 会话账本 + 实时增量的合并视图。 */
  function sessionRows() {
    const rows = []
    const seen = new Set()
    for (const entry of Object.values(store.ledger)) {
      const summary = entry.summary
      const sessionId = String(summary.sessionId ?? '')
      if (sessionId === '') continue
      seen.add(sessionId)
      const extra = liveTotals(sessionId)
      rows.push({
        id: sessionId,
        title: String(summary.title ?? ''),
        project: String(summary.project ?? ''),
        cwd: String(summary.cwd ?? ''),
        createdAt: num(summary.createdAt) || null,
        lastAt: num(summary.lastEventAt) || null,
        turns: num(summary.turns),
        steps: num(summary.steps),
        calls: num(summary.samples) + extra.calls,
        seeded: summary.seeded === true,
        /** fork 继承段的花费：已排除在 cost / 今日合计之外，只作说明。 */
        inheritedCost: money(num(summary.inherited?.units)),
        cost: money(addUnits(num(summary.units), extra.units)),
        peakCost: money(addUnits(num(summary.peakUnits), extra.peak)),
        valleyCost: money(addUnits(num(summary.valleyUnits), extra.valley)),
        tokens: {
          input: num(summary.tokens?.input),
          cache: num(summary.tokens?.cache),
          output: num(summary.tokens?.output),
          total: num(summary.tokens?.total),
        },
        byModel: summary.byModel ?? {},
      })
    }
    // 只有实时事件、还没折叠过的会话（新会话）
    for (const [sessionId, list] of live) {
      if (seen.has(sessionId) || list.length === 0) continue
      const extra = liveTotals(sessionId)
      if (extra.units <= 0) continue
      rows.push({
        id: sessionId,
        title: '',
        project: '',
        cwd: '',
        createdAt: list[0]?.time ?? null,
        lastAt: list[list.length - 1]?.time ?? null,
        turns: 0,
        steps: 0,
        calls: extra.calls,
        seeded: false,
        inheritedCost: 0,
        cost: money(extra.units),
        peakCost: money(extra.peak),
        valleyCost: money(extra.valley),
        tokens: { input: 0, cache: 0, output: 0, total: 0 },
        byModel: {},
      })
    }
    rows.sort((a, b) => num(b.lastAt) - num(a.lastAt))
    return rows
  }

  /** 今天的分峰谷用量（账本 + 实时）。 */
  function todayTotals(day = beijingDay()) {
    let peak = 0
    let valley = 0
    let calls = 0
    for (const entry of Object.values(store.ledger)) {
      const row = entry.summary?.days?.[day]
      if (row === undefined) continue
      peak = addUnits(peak, num(row.peak))
      valley = addUnits(valley, num(row.valley))
      calls += num(row.calls)
    }
    for (const sessionId of live.keys()) {
      const extra = liveTotals(sessionId).byDay[day]
      if (extra === undefined) continue
      peak = addUnits(peak, num(extra.peak))
      valley = addUnits(valley, num(extra.valley))
      calls += num(extra.calls)
    }
    return { peak: money(peak), valley: money(valley), total: money(addUnits(peak, valley)), calls }
  }

  /**
   * 限制状态：只回答「现在能不能用」。
   * 谷时永远放行；峰时看那一个开关。
   */
  function limitsState(at = Date.now()) {
    return peakGate(store.limits, at, isPeak)
  }

  // -------------------------------------------------------------- 余额

  async function readBalanceFromAccount() {
    let account
    try {
      account = ctx.get('deepseekAccount')
    } catch {
      return null
    }
    if (account === null || account === undefined || typeof account.getBalance !== 'function') return null
    try {
      const details = await account.getBalance(clientMeta(settings))
      if (details === null || typeof details !== 'object') return null
      if (details.status !== 'ready') {
        return {
          status: 'unavailable',
          source: 'account',
          error: details.status === 'failed' ? '平台余额查询失败（登录可能已过期）' : null,
          wallets: [],
          bonusWallets: [],
          updatedAt: Date.now(),
        }
      }
      const wallets = Array.isArray(details.value) ? details.value : []
      const bonusWallets = Array.isArray(details.bonusWallets) ? details.bonusWallets : []
      const pick = (list) => {
        const cny = list.find((wallet) => String(wallet?.currency ?? '').toUpperCase() === 'CNY')
        return cny ?? list[0] ?? null
      }
      const wallet = pick(wallets)
      const bonus = pick(bonusWallets)
      const toMoney = (value) => {
        const n = Number(value)
        return Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : null
      }
      const total = toMoney(wallet?.balance)
      return {
        status: total === null ? 'unavailable' : 'ready',
        source: 'account',
        currency: String(wallet?.currency ?? 'CNY').toUpperCase(),
        total,
        recharge: total,
        bonus: bonus === null ? null : toMoney(bonus?.balance),
        wallets: wallets.map((item) => ({ currency: String(item?.currency ?? ''), balance: toMoney(item?.balance) })),
        bonusWallets: bonusWallets.map((item) => ({ currency: String(item?.currency ?? ''), balance: toMoney(item?.balance) })),
        error: total === null ? '平台没有返回余额数值' : null,
        updatedAt: Date.now(),
      }
    } catch (error) {
      return {
        status: 'unavailable',
        source: 'account',
        error: String(error?.message ?? error).slice(0, 200),
        wallets: [],
        bonusWallets: [],
        updatedAt: Date.now(),
      }
    }
  }

  async function readBalanceFromApiKey() {
    let key = ''
    try {
      const credentials = ctx.get('credentials')
      const resolved = await credentials?.resolve?.('DEEPSEEK_API_KEY')
      key = typeof resolved === 'string' ? resolved : String(resolved?.value ?? '')
    } catch {
      key = ''
    }
    if (key === '') return null
    try {
      const response = await fetch('https://api.deepseek.com/user/balance', {
        headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      })
      if (!response.ok) {
        return {
          status: 'unavailable',
          source: 'apikey',
          error: `余额接口 HTTP ${response.status}`,
          wallets: [],
          bonusWallets: [],
          updatedAt: Date.now(),
        }
      }
      const data = await response.json()
      const infos = Array.isArray(data?.balance_infos) ? data.balance_infos : []
      const info = infos.find((item) => String(item?.currency ?? '').toUpperCase() === 'CNY') ?? infos[0] ?? null
      if (info === null) {
        return {
          status: 'unavailable',
          source: 'apikey',
          error: '余额接口未返回币种信息',
          wallets: [],
          bonusWallets: [],
          updatedAt: Date.now(),
        }
      }
      const toMoney = (value) => {
        const n = Number(value)
        return Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : null
      }
      const total = toMoney(info.total_balance)
      return {
        status: total === null ? 'unavailable' : 'ready',
        source: 'apikey',
        currency: String(info.currency ?? 'CNY').toUpperCase(),
        total,
        recharge: toMoney(info.topped_up_balance),
        bonus: toMoney(info.granted_balance),
        wallets: [{ currency: String(info.currency ?? 'CNY').toUpperCase(), balance: total }],
        bonusWallets: [],
        error: null,
        updatedAt: Date.now(),
      }
    } catch (error) {
      return {
        status: 'unavailable',
        source: 'apikey',
        error: String(error?.message ?? error).slice(0, 200),
        wallets: [],
        bonusWallets: [],
        updatedAt: Date.now(),
      }
    }
  }

  async function readBalance(force = false) {
    const now = Date.now()
    if (!force && balanceCache !== null && now - num(balanceCache.updatedAt) < balanceTtlMs) return balanceCache
    if (balanceInFlight !== null) return balanceInFlight
    balanceInFlight = (async () => {
      const account = await readBalanceFromAccount()
      if (account !== null && account.status === 'ready') return account
      const apiKey = await readBalanceFromApiKey()
      if (apiKey !== null && apiKey.status === 'ready') return apiKey
      if (account !== null) return account
      if (apiKey !== null) return apiKey
      return {
        status: 'unavailable',
        source: null,
        error: '未登录 Platform 账号，也没有可用的 DEEPSEEK_API_KEY',
        wallets: [],
        bonusWallets: [],
        updatedAt: Date.now(),
      }
    })()
      .then((result) => {
        balanceCache = result
        return result
      })
      .finally(() => {
        balanceInFlight = null
      })
    return balanceInFlight
  }

  // -------------------------------------------------------------- 状态组装

  /**
   * 组装给前端的完整状态。
   * @param {{forceBalance?:boolean, session?:string}} options
   *   `session` 是浏览器当前打开的会话 id：即使它没有用量，也要回一行全零，
   *   好让「本会话已用」立刻显示 ¥0.00 而不是空白。
   */
  async function buildState(options = {}) {
    const now = Date.now()
    const day = beijingDay(now)
    const used = todayTotals(day)
    const balance = await readBalance(options.forceBalance === true)
    const auth = await platformAuthCached()
    const rows = sessionRows()
    const limits = store.limits
    const gate = limitsState(now)
    const currentId = typeof options.session === 'string' ? options.session : ''
    const current = currentId === ''
      ? null
      : rows.find((row) => row.id === currentId) ?? {
        id: currentId,
        title: '',
        project: '',
        cwd: '',
        createdAt: null,
        lastAt: null,
        turns: 0,
        steps: 0,
        calls: 0,
        seeded: false,
        inheritedCost: 0,
        cost: 0,
        peakCost: 0,
        valleyCost: 0,
        tokens: { input: 0, cache: 0, output: 0, total: 0 },
        byModel: {},
      }
    return {
      version: '1.3.0',
      now,
      day,
      peak: gate.peak,
      peakHours: PEAK_HOURS,
      nextChangeAt: nextPeakChange(now),
      balance,
      today: used,
      limits,
      gate,
      current,
      sessions: rows.slice(0, 200),
      sessionCount: rows.length,
      scan: {
        running: scan.running,
        pending: scanPending,
        total: scan.total,
        done: scan.done,
        mode: scan.mode,
        startedAt: scan.startedAt,
        finishedAt: scan.finishedAt,
        complete: !scanPending && !scan.running && scan.done >= scan.total,
      },
      recharge: {
        presets: store.recharge.presets,
        methods: rechargeMethodList(),
        defaultMethod: store.recharge.defaultMethod,
        fallbackUrl: store.recharge.fallbackUrl,
        canRecharge: auth.token !== '',
        authSource: auth.source,
      },
      prices: {
        models: prices.keys.slice(),
        custom: settings.prices !== null && typeof settings.prices === 'object' ? Object.keys(settings.prices) : [],
      },
    }
  }

  // -------------------------------------------------------------- 路由

  function admissionRejection(req) {
    try {
      const connection = ctx.get('connection')
      if (connection === null || connection === undefined || typeof connection.requestRejection !== 'function') return null
      return connection.requestRejection(req)
    } catch {
      return 'forbidden'
    }
  }

  function route(pattern, handler) {
    return ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_PREFIX + pattern,
      handler: async (req, res) => {
        const rejection = admissionRejection(req)
        if (rejection !== null && rejection !== undefined && rejection !== false) {
          sendJson(res, 403, { ok: false, error: 'forbidden' })
          return
        }
        try {
          await handler(req, res)
        } catch (error) {
          ctx.logger?.warn?.(`billing-center: ${pattern} 处理失败：${String(error?.message ?? error)}`)
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
        }
      },
    })
  }

  /** 平台 origin（配置可覆盖，默认官方域名）。 */
  function platformOrigin() {
    const configured = settings.platformOrigin
    if (typeof configured === 'string' && /^https?:\/\//i.test(configured)) return configured.replace(/\/+$/, '')
    return DEFAULT_ORIGIN
  }

  /**
   * 支付通道清单：state 与 /recharge 都返回同一份带 label/kind 的对象数组，
   * 客户端不需要再自己维护一遍通道文案。
   */
  function rechargeMethodList() {
    return store.recharge.methods.map((id) => {
      const definition = PAYMENT_METHODS.find((method) => method.id === id)
      return {
        id,
        label: definition?.label ?? { zh: id, en: id },
        kind: definition?.kind ?? 'qr',
        // 二维码必须用同一个 App 扫，提示要跟着通道走
        scan: definition?.scan ?? { zh: id, en: id },
      }
    })
  }

  /** 平台登录态缓存：状态轮询不该每次都去读凭据文件。 */
  let authCache = null
  async function platformAuthCached(force = false) {
    const now = Date.now()
    if (!force && authCache !== null && now - authCache.at < 60_000) return authCache.auth
    const auth = await resolvePlatformAuth(ctx, credentialsPath, platformOrigin())
    authCache = { at: now, auth }
    return auth
  }

  /**
   * 兜底网页地址：只在「拿不到 token / 下单失败」时给用户一个能自己充的出口。
   * 模板里写了 `{amount}` 就替换（某些镜像站支持），否则原样返回。
   */
  function fallbackUrlFor(amount) {
    const base = store.recharge.fallbackUrl
    const value = Number(amount)
    if (!Number.isFinite(value) || value <= 0) return base
    if (!base.includes('{amount}')) return base
    return base.replace(/\{amount\}/g, String(Math.round(value * 100) / 100))
  }

  /** 解析请求 URL 上的查询参数（只用于本机路由，不依赖 Host 头）。 */
  function queryOf(req) {
    try {
      return new URL(String(req.url ?? '/'), 'http://127.0.0.1').searchParams
    } catch {
      return new URLSearchParams()
    }
  }

  ctx.effect(() => route('/state', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    const query = queryOf(req)
    const force = req.method === 'POST' || query.get('force') === '1'
    const session = query.get('session') ?? ''
    const value = await buildState({ forceBalance: force, session })
    sendJson(res, 200, { ok: true, value })
    if (!scan.running && scan.done < scan.total) void startScan('stale').catch(() => {})
  }), 'billing-center: state route')

  ctx.effect(() => route('/refresh', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    await readBalance(true)
    void startScan('all').catch(() => {})
    sendJson(res, 200, { ok: true, value: await buildState({ forceBalance: false }) })
  }), 'billing-center: refresh route')

  ctx.effect(() => route('/rescan', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    let mode = 'stale'
    try {
      const body = await readJsonBody(req)
      if (body?.mode === 'all') mode = 'all'
    } catch {
      /* 空体等价于默认模式 */
    }
    if (scan.running) {
      sendJson(res, 200, { ok: true, value: { scan: { ...scan, queue: undefined }, already: true } })
      return
    }
    await startScan(mode)
    sendJson(res, 200, { ok: true, value: { scan: { running: scan.running, total: scan.total, done: scan.done, mode } } })
  }), 'billing-center: rescan route')

  ctx.effect(() => route('/limits', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${String(error?.message ?? error)}` })
      return
    }
    if (body?.limits !== null && typeof body?.limits === 'object') {
      store.limits = normalizeLimits(body.limits, store.limits)
    }
    // 也接受直接把开关拍在顶层：{"allowPeak": false}
    if (typeof body?.allowPeak === 'boolean') {
      store.limits = normalizeLimits({ allowPeak: body.allowPeak }, store.limits)
    }
    if (body?.recharge !== null && typeof body?.recharge === 'object') {
      applyRecharge({ ...store.recharge, ...body.recharge })
    }
    schedulePersist()
    const session = typeof body?.session === 'string' ? body.session : ''
    sendJson(res, 200, { ok: true, value: await buildState({ forceBalance: false, session }) })
  }), 'billing-center: limits route')

  // 充值：先看能不能真下单（有平台 token 才行），不能就只给兜底网页。
  ctx.effect(() => route('/recharge', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    const query = queryOf(req)
    const auth = await platformAuthCached()
    sendJson(res, 200, {
      ok: true,
      value: {
        presets: store.recharge.presets,
        methods: rechargeMethodList(),
        defaultMethod: store.recharge.defaultMethod,
        canRecharge: auth.token !== '',
        authSource: auth.source,
        fallbackUrl: fallbackUrlFor(query.get('amount')),
        amount: Number(query.get('amount')) || null,
      },
    })
  }), 'billing-center: recharge route')

  // 下单：金额 + 通道 → 平台支付单 → 支付二维码内容。
  ctx.effect(() => route('/recharge/order', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${String(error?.message ?? error)}` })
      return
    }
    let amount
    try {
      amount = normalizeAmount(body?.amount)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
      return
    }
    const method = normalizeMethod(body?.method ?? store.recharge.defaultMethod)
    if (!store.recharge.methods.includes(method)) {
      sendJson(res, 400, { ok: false, error: `该支付方式未启用：${method}` })
      return
    }
    const auth = await platformAuthCached(true)
    if (auth.token === '') {
      sendJson(res, 409, {
        ok: false,
        error: '没有可用的平台登录态，无法下单',
        code: 'NO_AUTH',
        value: { fallbackUrl: fallbackUrlFor(amount) },
      })
      return
    }
    const result = await createPayment(auth, { amount, method })
    if (result.ok !== true) {
      if (result.code === 40003) authCache = null
      ctx.logger?.warn?.(`billing-center: 充值下单失败（${method} ${amount} 元）：${result.message}`)
      sendJson(res, 502, {
        ok: false,
        error: result.message,
        bizCode: result.bizCode,
        code: result.code,
        value: { fallbackUrl: fallbackUrlFor(amount) },
      })
      return
    }
    sendJson(res, 200, { ok: true, value: result })
  }), 'billing-center: recharge order route')

  // 查单：轮询到 SUCCESS 就清掉余额缓存，让界面立刻看到新余额。
  ctx.effect(() => route('/recharge/status', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    const query = queryOf(req)
    let orderId = query.get('orderId') ?? ''
    if (req.method === 'POST') {
      try {
        const body = await readJsonBody(req)
        if (typeof body?.orderId === 'string') orderId = body.orderId
      } catch {
        /* 空体就用查询参数 */
      }
    }
    const auth = await platformAuthCached()
    if (auth.token === '') {
      sendJson(res, 409, { ok: false, error: '没有可用的平台登录态', code: 'NO_AUTH' })
      return
    }
    const result = await capturePayment(auth, orderId)
    if (result.ok !== true) {
      sendJson(res, 502, { ok: false, error: result.message, bizCode: result.bizCode, code: result.code })
      return
    }
    if (result.paid) balanceCache = null
    sendJson(res, 200, { ok: true, value: result })
  }), 'billing-center: recharge status route')

  // 二维码：纯渲染，不落盘、不缓存。
  //   /billing-center/qr?data=<支付链接>      下单拿到的 weixin://… 或收银台地址
  //   /billing-center/qr?amount=50            没有 data 时编码兜底网页
  //   &size=240                               像素尺寸（默认 240，上限 720）
  //   &level=L|M|Q|H                          纠错级别（默认 M；近千字符的支付宝长链建议 L，
  //                                           105 模块而不是 117，屏幕上更容易扫）
  // 内容走白名单（支付协议 + 官方域名），这个路由不做「任意字符串二维码生成器」。
  ctx.effect(() => route('/qr', async (req, res) => {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    const query = queryOf(req)
    const data = query.get('data')
    const text = data !== null && data !== '' ? data : fallbackUrlFor(query.get('amount'))
    if (!isAllowedQrPayload(text)) {
      sendJson(res, 400, { ok: false, error: '二维码内容不在白名单内（只支持支付链接与 DeepSeek 官方地址）' })
      return
    }
    const size = Math.min(720, Math.max(96, Number(query.get('size')) || 240))
    const level = ['L', 'M', 'Q', 'H'].includes(String(query.get('level') ?? '').toUpperCase())
      ? String(query.get('level')).toUpperCase()
      : 'M'
    const svg = qrSvg(text, { size, level })
    const body = Buffer.from(svg, 'utf8')
    res.statusCode = 200
    res.setHeader('content-type', 'image/svg+xml; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-length', String(body.length))
    res.end(body)
  }), 'billing-center: qr route')

  // -------------------------------------------------------------- 峰谷闸门

  ctx.effect(() => {
    const off = ctx.on('agent/pre-step', async (payload, next) => {
      try {
        // 只有一个开关：允许峰时就直接放行，谷时永远放行。
        if (store.limits.allowPeak !== false) return await next()
        const step = Number(payload?.step)
        // 只在「一轮的起点」判定：半路的工具步不硬刹车，否则会留半截工作。
        if (Number.isFinite(step) && step > 0) return await next()
        const gate = limitsState(Date.now())
        if (!gate.blocked) return await next()
        ctx.logger?.warn?.('billing-center: 当前是峰时且「峰时使用」已关闭，本轮已阻断')
        return { kind: 'reject' }
      } catch (error) {
        ctx.logger?.warn?.(`billing-center: 闸门判定失败，放行：${String(error?.message ?? error)}`)
        return next()
      }
    })
    return () => {
      if (typeof off === 'function') off()
    }
  }, 'billing-center: pre-step gate')

  // -------------------------------------------------------------- 生命周期

  // 启动初始化整体包一层 try/catch：插件初始化失败绝不能把宿主启动带崩
  // （Node 24 默认把未处理的 rejection 当致命错误）。
  void (async () => {
    try {
      await loadStore()
    } catch (error) {
      ctx.logger?.warn?.(`billing-center: 账本读取失败，按空账本启动：${String(error?.message ?? error)}`)
    }
    try {
      await startScan('stale')
    } catch (error) {
      ctx.logger?.warn?.(`billing-center: 会话扫描失败：${String(error?.message ?? error)}`)
      scanPending = false
    }
    // 余额预热：失败不算错，第一次请求状态时再试。
    void readBalance(false).catch(() => {})
    ctx.logger?.info?.(`billing-center: 就绪（账本 ${Object.keys(store.ledger).length} 个会话，日志根 ${ledgerRoot}）`)
  })().catch((error) => {
    ctx.logger?.warn?.(`billing-center: 初始化异常（已忽略）：${String(error?.message ?? error)}`)
  })

  ctx.effect(() => {
    const offEvent = ctx.on('session/event', (session, event) => onSessionEvent(session, event))
    return () => {
      disposed = true
      if (typeof offEvent === 'function') offEvent()
      if (scanTimer !== null) clearTimeout(scanTimer)
      if (persistTimer !== null) clearTimeout(persistTimer)
      void persistStore()
    }
  }, 'billing-center: session events')
}
