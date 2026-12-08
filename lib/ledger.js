/**
 * 会话账本：把 `<DSH_HOME>/sessions/**` 里的持久化会话日志折叠成「每个会话花了多少钱」。
 *
 * 为什么读日志而不是读 projection：projection 只给累计 token 数，
 * 而「峰谷限制」必须知道**每一笔用量发生在峰时还是谷时**。持久化日志里
 * 每条 `assistant/message` 都带 `time` 与 provider 真实 usage，这才是唯一能
 * 按小时分账的原始凭据。
 *
 * 日志格式（v4）：`session.v4.jsonl.zstd` —— 不是一个大 frame，而是**追加写的
 * 多 frame 拼接**。Node 的 zstdDecompressSync 只解第一个 frame，所以要自己按
 * magic 切帧：(1) 扫 magic；(2) 以「下一个 magic」为边界试解；(3) 失败说明那是
 * 压缩数据里的伪 magic，换下一个边界。
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import * as zlib from 'node:zlib'

import { addUnits, beijingDay, usageCost } from './pricing.js'

/** 日志文件名：`session.v4.jsonl.zstd` / `session.jsonl` 之类。 */
const LOG_NAME = /^session.*\.jsonl(?:\.zstd)?$/i

/** 单文件上限：超过就不折叠（防止误读巨型文件把宿主拖死）。 */
const MAX_LOG_BYTES = 96 * 1024 * 1024

/** 一次解析里最多保留的天数（够看很久了，且防止异常日志膨胀缓存）。 */
const MAX_DAYS = 400

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** Node 24 才有 zstd；老运行时下 zstd 日志会被跳过而不是抛错。 */
const zstdSync = typeof zlib.zstdDecompressSync === 'function' ? zlib.zstdDecompressSync : null

/**
 * 解一个字节流里的**全部** zstd frame。
 * @param {Buffer} buf
 * @returns {string} 拼接后的明文
 */
export function decodeZstdFrames(buf) {
  if (zstdSync === null) throw new Error('当前 Node 运行时没有 zstd 支持')
  const starts = []
  for (let i = 0; i <= buf.length - 4;) {
    const at = buf.indexOf(ZSTD_MAGIC, i)
    if (at < 0) break
    starts.push(at)
    i = at + 4
  }
  if (starts.length === 0) return ''
  let text = ''
  for (let i = 0; i < starts.length; i++) {
    let decoded = null
    // 边界候选：后续若干个 magic，最后兜底到文件末尾。
    for (let k = i + 1; k < starts.length && k <= i + 8; k++) {
      try {
        decoded = zstdSync(buf.subarray(starts[i], starts[k]))
        break
      } catch {
        /* 伪 magic：这个边界截断在 frame 中间 */
      }
    }
    if (decoded === null) {
      try {
        decoded = zstdSync(buf.subarray(starts[i]))
      } catch {
        continue
      }
    }
    text += decoded.toString('utf8')
  }
  return text
}

/** 读日志明文字节（zstd 或纯文本）。 */
export function decodeLogBytes(buf, name) {
  if (/\.zstd$/i.test(String(name ?? ''))) return decodeZstdFrames(buf)
  return buf.toString('utf8')
}

/** 从 user/message 内容里取第一段文字，作为标题兜底。 */
function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      return block.text.trim().slice(0, 120)
    }
  }
  return ''
}

/** 事件时间：v4 事件是 `time`（epoch 毫秒），个别旧记录是 `at`。 */
function timeOf(event) {
  const raw = Number(event?.time ?? event?.at ?? 0)
  return Number.isFinite(raw) && raw > 0 ? raw : 0
}

/**
 * 折叠一份会话日志。
 *
 * ⚠️ fork 去重：DSH 创建子会话（fork/spawn）时，会把父会话的历史**整段复制**进
 * 子会话日志，并在继承段末尾打一条 `session/end-seed`。若逐日志无脑求和，
 * 继承段的 usage 会被算两遍（实测某些日子账本正好是真实值的 2.00 倍）。
 *
 * 归属规则 —— 每个 usage 事件只记到**真正跑过它的那个会话**。判据是日志头里的
 * `isSeeded` 加上会话创建时间：DSH 给子会话打上 `isSeeded: true` 并把父会话的历史
 * **整段复制**进来；被复制的事件时间必然早于子会话的 `createdAt`，所以
 *   · `isSeeded === false` ⇒ 自己的历史由自己付账，整段都算；
 *   · `isSeeded === true` ⇒ 只算 `time >= createdAt` 的事件（fork 之后自己跑的），
 *     更早的复制段记进 `inherited`，只作展示、不进今日合计，避免同一笔被算两遍。
 *
 * 不能用 `session/end-seed` 的 seq 当边界：那个标记在父会话里被 fork 一次就追加一条，
 * 子会话又会把父会话的一串标记原样继承下来，min/max 都不等于真正的 fork 点。
 *
 * @param {string} text 日志明文（每行一条 JSON 事件）
 * @param {object} prices buildPrices() 的结果
 * @param {{sessionId?:string, project?:string}} fallback 目录名等外部信息
 */
export function foldSessionLog(text, prices, fallback = {}) {
  let sessionId = String(fallback.sessionId ?? '')
  let cwd = ''
  let createdAt = 0
  let title = ''
  let firstUserText = ''
  let lastEventAt = 0
  let turns = 0
  let steps = 0
  let seeded = false
  /** @type {Array<{seq:number,time:number,units:number,peak:boolean,model:string,tokens:{input:number,cache:number,output:number}}>} */
  const records = []

  for (const line of text.split('\n')) {
    if (line === '') continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event === null || typeof event !== 'object') continue
    const at = timeOf(event)
    if (at > lastEventAt) lastEventAt = at
    const seq = Number.isFinite(Number(event.seq)) ? Number(event.seq) : -1
    switch (event.type) {
      case 'session': {
        if (typeof event.id === 'string' && event.id !== '') sessionId = event.id
        if (typeof event.cwd === 'string') cwd = event.cwd
        if (event.isSeeded === true) seeded = true
        const created = Number(event.createdAt)
        if (Number.isFinite(created) && created > 0) createdAt = created
        break
      }
      case 'session/end-seed': {
        // 只作诊断用：fork 标记的条数不作为归属边界（见函数头注释）。
        break
      }
      case 'session/title': {
        const next = event.data?.title
        if (typeof next === 'string' && next.trim() !== '') title = next.trim().slice(0, 200)
        break
      }
      case 'user/message': {
        if (firstUserText === '') firstUserText = textOfContent(event.data?.content)
        break
      }
      case 'turn/end': {
        turns += 1
        break
      }
      case 'step/end': {
        steps += 1
        break
      }
      case 'assistant/message': {
        const usage = event.data?.usage
        if (usage === null || typeof usage !== 'object') break
        const model = String(event.data?.message?.source?.model ?? event.data?.source?.model ?? '')
        const cost = usageCost(usage, model, at || Date.now(), prices)
        if (cost.units <= 0 && cost.tokens.input === 0 && cost.tokens.cache === 0 && cost.tokens.output === 0) break
        records.push({ seq, time: at || Date.now(), units: cost.units, peak: cost.peak, model, tokens: cost.tokens })
        break
      }
      default:
        break
    }
  }

  // 只有「日志头自报 isSeeded」的会话才是子会话，才需要排除复制段。
  // （childCut 已由 createdAt 判定取代，这里只保留 seeded 供返回与界面使用。）

  let units = 0
  let peakUnits = 0
  let valleyUnits = 0
  let samples = 0
  const tokens = { input: 0, cache: 0, output: 0, total: 0 }
  const byModel = {}
  const days = {}
  const inherited = { units: 0, calls: 0 }

  for (const record of records) {
    // seeded 会话里，早于自身 createdAt 的事件都是从父会话复制来的，不算它的花费。
    const own = !seeded || createdAt <= 0 || record.time >= createdAt
    if (!own) {
      inherited.units = addUnits(inherited.units, record.units)
      inherited.calls += 1
      continue
    }
    samples += 1
    units = addUnits(units, record.units)
    if (record.peak) peakUnits = addUnits(peakUnits, record.units)
    else valleyUnits = addUnits(valleyUnits, record.units)
    tokens.input += record.tokens.input
    tokens.cache += record.tokens.cache
    tokens.output += record.tokens.output
    tokens.total += record.tokens.input + record.tokens.cache + record.tokens.output
    const key = record.model === '' ? '未知模型' : record.model
    byModel[key] = addUnits(byModel[key] ?? 0, record.units)
    const day = beijingDay(record.time)
    const row = days[day] ?? (days[day] = { units: 0, peak: 0, valley: 0, calls: 0 })
    row.units = addUnits(row.units, record.units)
    row.calls += 1
    if (record.peak) row.peak = addUnits(row.peak, record.units)
    else row.valley = addUnits(row.valley, record.units)
  }

  const dayKeys = Object.keys(days).sort()
  if (dayKeys.length > MAX_DAYS) {
    for (const day of dayKeys.slice(0, dayKeys.length - MAX_DAYS)) delete days[day]
  }

  return {
    sessionId,
    project: String(fallback.project ?? ''),
    cwd,
    createdAt,
    lastEventAt,
    title: title !== '' ? title : firstUserText,
    seeded,
    /** 继承段（已排除出花费，仅作展示） */
    inherited,
    turns,
    steps,
    samples,
    units,
    peakUnits,
    valleyUnits,
    tokens,
    byModel,
    days,
  }
}

/**
 * 枚举所有会话日志。
 * @param {string} root `<DSH_HOME>/sessions`
 * @returns {Promise<Array<{sessionId:string,project:string,file:string,size:number,mtimeMs:number}>>}
 */
export async function listSessionLogs(root) {
  const found = []
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch {
    return found
  }
  for (const projectEntry of projects) {
    if (!projectEntry.isDirectory()) continue
    const projectDir = join(root, projectEntry.name)
    let sessions
    try {
      sessions = await readdir(projectDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sessionEntry of sessions) {
      if (!sessionEntry.isDirectory()) continue
      const sessionDir = join(projectDir, sessionEntry.name)
      let files
      try {
        files = await readdir(sessionDir, { withFileTypes: true })
      } catch {
        continue
      }
      const candidates = files.filter((file) => file.isFile() && LOG_NAME.test(file.name))
      if (candidates.length === 0) continue
      // 同一目录里若有多份日志，取版本号最大的那份（v4 > v3 > …）。
      candidates.sort((a, b) => b.name.localeCompare(a.name, 'en'))
      const file = join(sessionDir, candidates[0].name)
      let info
      try {
        info = await stat(file)
      } catch {
        continue
      }
      if (!info.isFile() || info.size > MAX_LOG_BYTES) continue
      found.push({
        sessionId: sessionEntry.name,
        project: projectEntry.name,
        file,
        size: info.size,
        mtimeMs: info.mtimeMs,
      })
    }
  }
  return found
}

/**
 * 折叠一个日志文件（读盘 + 解码 + 计费）。
 * @param {{file:string,size:number,mtimeMs:number,sessionId:string,project:string}} entry
 * @param {object} prices
 */
export async function foldLogFile(entry, prices) {
  const bytes = await readFile(entry.file)
  const text = decodeLogBytes(bytes, entry.file)
  return foldSessionLog(text, prices, { sessionId: entry.sessionId, project: entry.project })
}

/**
 * 限制配置：**只有一个开关** —— 峰时到底给不给用。
 *
 * 之前那套「峰时/谷时/每日合计三个金额上限 + 预警比例 + 提示/阻断策略」被砍掉，
 * 只留一件事：`allowPeak === false` 时，峰时（工作日 09:00–12:00、14:00–18:00）
 * 不会开新的一轮对话；谷时不受影响。默认允许。
 */
export function defaultLimits() {
  return { allowPeak: true }
}

/**
 * 归一化限制配置：只认布尔值，非法值静默回落。
 * 旧版（金额上限那套）的字段一律忽略，`allowPeak` 缺失即视为允许。
 * @param {unknown} input
 * @param {ReturnType<typeof defaultLimits>} base
 */
export function normalizeLimits(input, base = defaultLimits()) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const allowPeak = typeof source.allowPeak === 'boolean' ? source.allowPeak : base.allowPeak
  return { allowPeak }
}

/**
 * 限制状态：只看「现在是不是峰时」和「峰时给不给用」。
 * @param {{allowPeak:boolean}} limits
 * @param {number} at epoch 毫秒
 * @param {(at:number)=>boolean} isPeakTime 峰谷判定（由 pricing 注入，避免这里再写一套）
 */
export function peakGate(limits, at, isPeakTime) {
  const peak = isPeakTime(at) === true
  const allow = limits.allowPeak !== false
  return {
    peak,
    allow,
    // 生效中的拦截：峰时 + 不允许峰时
    blocked: peak && !allow,
    reason: peak && allow ? 'peak-allowed' : peak ? 'peak-blocked' : 'off-peak',
  }
}

