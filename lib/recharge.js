/**
 * DeepSeek 平台充值接口（下单 / 查单）。
 *
 * 这是真·官方支付链路，不是「打开网页让你自己填金额」：
 *
 *   POST /api/v1/payments                       下单 → payment_order_id + url
 *   POST /api/v1/payments/{orderId}/capture     查单/对账 → order.status
 *
 * 鉴权是最容易踩错的一环：DSH 保存的平台 token 必须放进 `x-dsh-auth-token`，
 * 放 `Authorization: Bearer` 会得到 40003（那个位置只认网页会话 token）。
 *
 * 响应统一三层：`{ code, msg, data: { biz_code, biz_msg, biz_data } }`，HTTP 常年 200，
 * 业务错误落在 biz_code 上，所以不能只看 HTTP 状态。
 *
 * token 来源：
 *   1. Host 侧的 `deepseekAccount.getPlatformSession()`（正式 API，返回 origin + token）；
 *   2. 回退：直接读 `<DSH_HOME>/.credentials.yaml` 里 `deepseek-account-platform/default` 的 token。
 */
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'

export const DEFAULT_ORIGIN = 'https://platform.deepseek.com'

/**
 * 对外的支付通道表。
 *
 * ⚠️ 二维码是**手机**扫的，所以支付宝必须走 **H5 收银台**（`ALIPAY_WAP` →
 * `alipay.trade.wap.pay`）。用 `ALIPAY`（`alipay.trade.page.pay`）拿到的是**电脑网站支付**，
 * 手机扫开只会提示"请在电脑上完成支付" —— 这就是之前那个 bug。
 *
 * `terminal_type` 实测对返回的 url 形态没有影响（WEB 与 WAP 返回一致），真正决定收银台的是
 * `payment_method_type`，所以这里只区分 platformMethod，不再让用户去理解 web/wap。
 *
 * `scan` 是给人看的扫码提示：二维码必须用**同一个 App** 扫（微信的码不能拿支付宝扫）。
 */
export const PAYMENT_METHODS = [
  { id: 'WECHAT', platformMethod: 'WECHAT', label: { zh: '微信', en: 'WeChat' }, kind: 'qr', scan: { zh: '微信', en: 'WeChat' } },
  { id: 'ALIPAY', platformMethod: 'ALIPAY_WAP', label: { zh: '支付宝', en: 'Alipay' }, kind: 'link', scan: { zh: '支付宝', en: 'Alipay' } },
  { id: 'CMB_UNIONPAY', platformMethod: 'CMB_UNIONPAY', label: { zh: '云闪付', en: 'UnionPay' }, kind: 'qr', scan: { zh: '云闪付', en: 'UnionPay' } },
]
export const DEFAULT_METHOD = 'WECHAT'

/** 对外 id ↔ 平台 method（平台那两个都认，归一化时折叠成对外 id）。 */
const PLATFORM_METHOD_ALIASES = {
  ALIPAY_WAP: 'ALIPAY',
  ALIPAY_PAGE: 'ALIPAY',
}

/** 对外的通道 id 查表。 */
export function methodDefinition(id) {
  const normalized = normalizeMethod(id)
  return PAYMENT_METHODS.find((method) => method.id === normalized) ?? PAYMENT_METHODS[0]
}


/** 订单终态：出现即停止轮询。 */
export const TERMINAL_STATUSES = new Set(['SUCCESS', 'FAILED', 'CLOSED', 'CANCELLED', 'CANCELED', 'EXPIRED', 'REFUND', 'REFUNDED'])

/** biz_code → 人话。 */
const BIZ_MESSAGES = {
  1: '金额不合法（1–100000 元）',
  2: '币种不支持',
  3: '远端下单失败，稍后重试',
  4: '支付方式不支持',
  5: '订单不存在或已失效',
  6: '超出当日充值限额',
  7: '账号风控拦截，换个时间或到平台页面重试',
  8: '需要先完成实名/身份验证',
}

/** 金额规整：1–100000 元，最多两位小数，返回「元」的字符串。 */
export function normalizeAmount(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) throw new Error('金额无效')
  // 1e-9 的补偿让 1.005 这类二进制浮点误差也能按「四舍五入到分」进位
  const rounded = Math.round((n + 1e-9) * 100) / 100
  if (rounded < 1) throw new Error('金额不能小于 1 元')
  if (rounded > 100000) throw new Error('金额不能超过 100000 元')
  return String(rounded)
}

/** 归一化支付方式：接受对外 id，也接受平台原生 method（ALIPAY_WAP → ALIPAY）。 */
export function normalizeMethod(value) {
  const id = String(value ?? '').toUpperCase()
  const folded = PLATFORM_METHOD_ALIASES[id] ?? id
  return PAYMENT_METHODS.some((method) => method.id === folded) ? folded : DEFAULT_METHOD
}

/**
 * 取平台 token 与 origin。
 * @param {object} ctx cordis 上下文
 * @param {string} credentialsPath .credentials.yaml 的绝对路径
 * @param {string} configuredOrigin 配置里的 origin
 * @returns {Promise<{origin:string, token:string, source:string}>}
 */
export async function resolvePlatformAuth(ctx, credentialsPath, configuredOrigin) {
  let session = null
  try {
    const account = ctx.get('deepseekAccount')
    if (account !== null && account !== undefined && typeof account.getPlatformSession === 'function') {
      session = await account.getPlatformSession()
    }
  } catch {
    session = null
  }
  if (session !== null && session !== undefined && typeof session.token === 'string' && session.token !== '') {
    return {
      origin: typeof session.origin === 'string' && session.origin !== '' ? session.origin : configuredOrigin,
      token: session.token,
      source: 'account',
    }
  }

  // 回退：直接读凭据文件（平铺 YAML，按行扫，不引 yaml 依赖）
  const file = credentialsPath
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return { origin: configuredOrigin, token: '', source: 'none' }
  }
  const record = 'deepseek-account-platform/default:'
  let inside = false
  let recordIndent = -1
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    const trimmed = line.trim()
    if (trimmed === record) {
      inside = true
      recordIndent = indent
      continue
    }
    if (inside && indent <= recordIndent) inside = false
    if (inside && trimmed.startsWith('token:')) {
      const token = trimmed.slice('token:'.length).trim().replace(/^["']|["']$/g, '')
      if (token !== '') return { origin: configuredOrigin, token, source: 'credentials' }
    }
  }
  return { origin: configuredOrigin, token: '', source: 'none' }
}

/**
 * 调一次平台接口，剥掉三层外壳。
 * @returns {Promise<{ok:true, data:any} | {ok:false, httpStatus:number, code?:number, bizCode?:number, message:string}>}
 */
async function platformCall(auth, method, path, body, timeoutMs = 20000) {
  const headers = {
    accept: 'application/json',
    'x-dsh-auth-token': auth.token,
    origin: auth.origin,
    referer: `${auth.origin}/top_up`,
    'user-agent': 'dsh-billing-center/1.3',
  }
  if (body !== undefined) headers['content-type'] = 'application/json'
  let response
  try {
    response = await fetch(auth.origin + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    return { ok: false, httpStatus: 0, message: `网络请求失败：${String(error?.message ?? error).slice(0, 160)}` }
  }
  const raw = await response.text().catch(() => '')
  let payload
  try {
    payload = raw === '' ? null : JSON.parse(raw)
  } catch {
    return { ok: false, httpStatus: response.status, message: `响应不是 JSON（HTTP ${response.status}）：${raw.slice(0, 160)}` }
  }
  if (payload === null || typeof payload !== 'object') {
    return { ok: false, httpStatus: response.status, message: '平台返回空响应' }
  }
  if (payload.code !== 0) {
    const code = Number(payload.code)
    return {
      ok: false,
      httpStatus: response.status,
      code,
      message: code === 40003 ? '登录态失效（40003），重新登录 DeepSeek 平台账号后再试' : `接口错误 code=${code} ${String(payload.msg ?? '').slice(0, 120)}`.trim(),
    }
  }
  const data = payload.data ?? {}
  const bizCode = Number(data.biz_code ?? 0)
  if (bizCode !== 0) {
    return {
      ok: false,
      httpStatus: response.status,
      code: 0,
      bizCode,
      message: BIZ_MESSAGES[bizCode] ?? `业务错误 biz_code=${bizCode} ${String(data.biz_msg ?? '').slice(0, 120)}`.trim(),
    }
  }
  return { ok: true, data: data.biz_data ?? null }
}

/**
 * 下单。
 *
 * `order.method` 收对外 id（WECHAT / ALIPAY / CMB_UNIONPAY）；真正下发的是该通道的
 * `platformMethod` —— 支付宝因此走 H5 收银台，手机扫码才能直接付。
 *
 * @param {{origin:string, token:string}} auth
 * @param {{amount:string, method:string}} order
 * @returns {Promise<{ok:true, orderId:string, url:string, amount:string, method:string, platformMethod:string, kind:string, scan:object, fallback:boolean} | {ok:false, message:string, bizCode?:number, code?:number}>}
 */
export async function createPayment(auth, order) {
  const definition = methodDefinition(order.method)
  const platformMethod = definition.platformMethod
  const body = {
    order_info: {
      payment_method_type: platformMethod,
      amount: order.amount,
      currency: 'CNY',
      request_id: randomUUID(),
    },
    // WEB 与 WAP 实测返回一致的支付链接（决定收银台的是 payment_method_type），
    // 这里固定 WEB，不额外引入 os_type 的不确定性。
    terminal_type: 'WEB',
  }
  const result = await platformCall(auth, 'POST', '/api/v1/payments', body)
  if (!result.ok) return result
  const data = result.data ?? {}
  const orderId = typeof data.payment_order_id === 'string' ? data.payment_order_id : ''
  const url = typeof data.url === 'string' ? data.url : ''
  if (orderId === '' || url === '') {
    return { ok: false, message: '平台没有返回支付订单号或支付链接', code: 0 }
  }
  return {
    ok: true,
    orderId,
    url,
    amount: data.amount !== undefined && data.amount !== null ? String(data.amount) : order.amount,
    method: definition.id,
    platformMethod,
    kind: definition.kind,
    scan: definition.scan,
    fallback: data.fallback === true,
  }
}

/**
 * 查单（顺带触发对账）。
 * @param {{origin:string, token:string}} auth
 * @param {string} orderId
 */
export async function capturePayment(auth, orderId) {
  const id = String(orderId ?? '')
  if (!/^[A-Za-z0-9_-]{6,96}$/.test(id)) return { ok: false, message: '订单号不合法' }
  const result = await platformCall(auth, 'POST', `/api/v1/payments/${encodeURIComponent(id)}/capture`)
  if (!result.ok) return result
  const order = result.data?.order ?? result.data ?? {}
  const status = typeof order.status === 'string' ? order.status : 'UNKNOWN'
  return {
    ok: true,
    orderId: id,
    status,
    terminal: TERMINAL_STATUSES.has(status),
    paid: status === 'SUCCESS',
    walletUpdated: order.wallet_updated === true,
    paidAt: order.paid_at ?? null,
  }
}

/**
 * 二维码内容白名单：只允许支付协议与官方域名。
 * 这个路由不能变成「任意字符串都能编码」的开放二维码生成器。
 */
export function isAllowedQrPayload(text) {
  const value = String(text ?? '')
  if (value === '') return false
  if (/^weixin:\/\/wxpay\//i.test(value)) return true
  if (/^alipays?:\/\//i.test(value)) return true
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
    const host = url.hostname.toLowerCase()
    return host === 'platform.deepseek.com'
      || host.endsWith('.deepseek.com')
      || host === 'qr.95516.com'
      || host.endsWith('.95516.com')
      || host === 'openapi.alipay.com'
      || host === 'render.alipay.com'
      || host.endsWith('.alipay.com')
  } catch {
    return false
  }
}
