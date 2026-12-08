/**
 * dsh-billing-center — browser half.
 *
 * 三个座位：
 *   · `conversation.session.header.utilities`：会话标题栏的小胶囊，显示**这个会话**已花多少
 *     （插槽的 `inject(sessionId)` 把当前会话 id 送进来，切会话就自动跟着换）；
 *   · `shell.bottom`：常驻状态条（峰/谷、余额、今日、本会话、拦截状态、刷新、充值）；
 *   · `shell.overlay`：详情面板（余额、今日分峰谷、本会话、会话花费表、充值二维码、峰谷开关）。
 *
 * 数据全部来自宿主端 `lib/index.js` 的 `/billing-center/*` 路由，页面相对 URL，
 * 反向代理前缀下同样能用。轮询：面板打开 2.5s、收起 8s，标签页不可见时暂停。
 */
window.__ModuleLoader__.load({
  id: 'dsh-billing-center',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')

    const CHIP_SLOT = 'conversation.session.header.utilities'
    const STRIP_SLOT = 'shell.bottom'
    const OVERLAY_SLOT = 'shell.overlay'
    const BASE = 'billing-center'

    // ------------------------------------------------------------ 文案

    function lang() {
      try {
        const tag = String(document.documentElement.lang || navigator.language || 'zh').toLowerCase()
        return tag.startsWith('zh') ? 'zh' : 'en'
      } catch {
        return 'zh'
      }
    }

    const COPY = {
      zh: {
        title: '余额与花费',
        subtitle: '余额 · 会话花费 · 充值 · 峰谷限制',
        balance: '余额',
        balanceUnknown: '余额不可用',
        bonus: '赠额',
        today: '今日',
        peakLabel: '峰时',
        valleyLabel: '谷时',
        totalLabel: '合计',
        peakNow: '当前：峰时',
        valleyNow: '当前：谷时',
        peakBlocked: '峰时已禁用 · 新对话会被拦截',
        nextChange: '下次切换',
        thisSession: '本会话',
        noSession: '还没打开会话',
        noSessionHint: '在侧栏点开一个会话，这里就会显示它已经花了多少。',
        sessions: '会话花费',
        sessionsEmpty: '还没有可用于统计的会话日志',
        colSession: '会话',
        colWhen: '最后活动',
        colCost: '花费',
        colTokens: 'Token',
        sortRecent: '按时间',
        sortCost: '按花费',
        scanProgress: (done, total) => `扫描中 ${done}/${total}`,
        scanDone: (total) => `已统计 ${total} 个会话`,
        scanStale: '数据同步中',
        rescan: '重新扫描',
        refresh: '刷新',
        recharge: '充值',
        rechargeTitle: '充值',
        rechargeHint: '选金额和支付方式 → 生成官方支付二维码 → 微信/支付宝扫码付款；到账后余额自动刷新。',
        rechargeOpen: '打开官方充值页',
        rechargeAmount: '金额',
        rechargeNoAuth: '没有可用的平台登录态：先在 DSH 里登录 DeepSeek 平台账号，就能直接下单出支付二维码。',
        rechargeCreate: '生成支付二维码',
        rechargeCreating: '下单中…',
        rechargeWaiting: '等待支付（每 2.5 秒自动查单）',
        rechargePaid: '已到账 ✓',
        rechargeExpired: '订单已过期，重新生成一张',
        rechargeOrderId: '订单号',
        rechargeCheck: '我已完成支付',
        rechargeAgain: '重新生成',
        rechargeDone: '完成',
        rechargeOpenOrder: '在浏览器打开支付',
        rechargeFailed: '下单失败：',
        rechargeFallbackHint: '充不了就点这里，去官方页面自己充。',
        rechargeManualHint: '点这里打开官方充值页手动充值。',
        rechargeApiNote: '接口为官方前端同款，如失效请用官方页面。',
        rechargeScanHint: (app) => `用${app}扫一扫`,
        rechargeEnlarge: '放大二维码',
        rechargeDenseHint: '支付宝的码内容较长，建议点「放大二维码」全屏扫。',
        limitsTitle: '峰谷限制',
        limitsSwitch: '允许峰时使用',
        limitsHint: '关掉后，峰时（工作日 09:00–12:00、14:00–18:00，北京时间）不会开新的一轮对话；谷时不受影响。',
        limitsOn: '峰时可用',
        limitsOff: '峰时已禁用',
        limitsBlockedNow: '现在是峰时，新的一轮会被拦下',
        limitsFreeNow: '现在可以正常使用',
        save: '保存',
        saved: '已保存',
        savedTemplate: '充值地址已保存',
        close: '关闭',
        loading: '读取中…',
        errorPrefix: '出错了：',
        tokensHint: (tokens) => `输入 ${fmtInt(tokens.input)} · 命中缓存 ${fmtInt(tokens.cache)} · 输出 ${fmtInt(tokens.output)}`,
        minuteAgo: (n) => `${n} 分钟前`,
        hourAgo: (n) => `${n} 小时前`,
        dayAgo: (n) => `${n} 天前`,
        justNow: '刚刚',
        calls: (n) => `${fmtInt(n)} 次调用`,
        forkInherited: (v) => `fork 继承 ¥${v}（不计入）`,
      },
      en: {
        title: 'Balance & spend',
        subtitle: 'Balance · session cost · top-up · peak limits',
        balance: 'Balance',
        balanceUnknown: 'Balance unavailable',
        bonus: 'Bonus',
        today: 'Today',
        peakLabel: 'Peak',
        valleyLabel: 'Off-peak',
        totalLabel: 'Total',
        peakNow: 'Now: peak',
        valleyNow: 'Now: off-peak',
        peakBlocked: 'Peak disabled · new turns blocked',
        nextChange: 'Next switch',
        thisSession: 'This session',
        noSession: 'No session open',
        noSessionHint: 'Open a conversation in the sidebar and its spend shows up here.',
        sessions: 'Session spend',
        sessionsEmpty: 'No session logs to account yet',
        colSession: 'Session',
        colWhen: 'Last active',
        colCost: 'Cost',
        colTokens: 'Tokens',
        sortRecent: 'Recent',
        sortCost: 'Cost',
        scanProgress: (done, total) => `Scanning ${done}/${total}`,
        scanDone: (total) => `${total} sessions accounted`,
        scanStale: 'Syncing',
        rescan: 'Rescan',
        refresh: 'Refresh',
        recharge: 'Top up',
        rechargeTitle: 'Top up',
        rechargeHint: 'Pick an amount and a channel, create the official payment QR, then scan it with WeChat/Alipay. The balance refreshes as soon as it clears.',
        rechargeOpen: 'Open the official page',
        rechargeAmount: 'Amount',
        rechargeNoAuth: 'No platform login available: sign in to the DeepSeek platform account in DSH to create payment orders directly.',
        rechargeCreate: 'Create payment QR',
        rechargeCreating: 'Creating…',
        rechargeWaiting: 'Waiting for payment (checks every 2.5 s)',
        rechargePaid: 'Paid ✓',
        rechargeExpired: 'Order expired — create a new one',
        rechargeOrderId: 'Order',
        rechargeCheck: 'I have paid',
        rechargeAgain: 'Create another',
        rechargeDone: 'Done',
        rechargeOpenOrder: 'Open the payment page',
        rechargeFailed: 'Could not create the order: ',
        rechargeFallbackHint: 'If that fails, use the official page instead.',
        rechargeManualHint: 'Open the official page to top up manually.',
        rechargeApiNote: 'Same endpoint the official front-end uses; if it stops working, use the official page.',
        rechargeScanHint: (app) => `Scan with ${app}`,
        rechargeEnlarge: 'Enlarge QR',
        rechargeDenseHint: 'The Alipay link is long, so the code is dense — use “Enlarge QR” and scan it full-screen.',
        limitsTitle: 'Peak limit',
        limitsSwitch: 'Allow use during peak',
        limitsHint: 'When off, peak hours (weekdays 09:00–12:00 and 14:00–18:00 Beijing time) cannot start a new turn. Off-peak is unaffected.',
        limitsOn: 'Peak allowed',
        limitsOff: 'Peak disabled',
        limitsBlockedNow: 'It is peak time now; the next turn will be rejected',
        limitsFreeNow: 'Free to use now',
        save: 'Save',
        saved: 'Saved',
        savedTemplate: 'Top-up URL saved',
        close: 'Close',
        loading: 'Loading…',
        errorPrefix: 'Failed: ',
        tokensHint: (tokens) => `in ${fmtInt(tokens.input)} · cache hit ${fmtInt(tokens.cache)} · out ${fmtInt(tokens.output)}`,
        minuteAgo: (n) => `${n} min ago`,
        hourAgo: (n) => `${n} h ago`,
        dayAgo: (n) => `${n} d ago`,
        justNow: 'just now',
        calls: (n) => `${fmtInt(n)} calls`,
        forkInherited: (v) => `fork inherited ¥${v} (not counted)`,
      },
    }

    const t = () => COPY[lang()]

    // ------------------------------------------------------------ 格式化

    function fmtMoney(value) {
      const n = Number(value)
      if (!Number.isFinite(n)) return '—'
      if (n !== 0 && Math.abs(n) < 0.01) return n.toFixed(4)
      return n.toFixed(2)
    }

    function fmtInt(value) {
      const n = Number(value)
      if (!Number.isFinite(n)) return '0'
      if (n >= 1e8) return (n / 1e8).toFixed(2) + '亿'
      if (n >= 1e4) return (n / 1e4).toFixed(1) + '万'
      return String(Math.round(n))
    }

    function fmtClock(ms) {
      const n = Number(ms)
      if (!Number.isFinite(n) || n <= 0) return '—'
      const d = new Date(n)
      const pad = (v) => String(v).padStart(2, '0')
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    function fmtAgo(ms) {
      const n = Number(ms)
      if (!Number.isFinite(n) || n <= 0) return '—'
      const diff = Date.now() - n
      if (diff < 60_000) return t().justNow
      if (diff < 3_600_000) return t().minuteAgo(Math.floor(diff / 60_000))
      if (diff < 86_400_000) return t().hourAgo(Math.floor(diff / 3_600_000))
      return t().dayAgo(Math.floor(diff / 86_400_000))
    }

    const token = (name, fallback) => `var(${name}, ${fallback})`

    const C = {
      text: token('--dsw-alias-label-primary', '#1a1a1a'),
      textDim: token('--dsw-alias-label-secondary', '#666'),
      textFaint: token('--dsw-alias-label-tertiary', '#999'),
      bg1: token('--dsw-alias-bg-layer-1', '#ffffff'),
      bg2: token('--dsw-alias-bg-layer-2', '#f6f7f9'),
      bgBase: token('--dsw-alias-bg-base', '#ffffff'),
      border: token('--dsw-alias-border-l2', 'rgba(0,0,0,.10)'),
      hairline: token('--dsw-alias-hairline', 'rgba(0,0,0,.06)'),
      accent: token('--dsw-alias-brand-primary', '#4d6bfe'),
      primaryFill: token('--dsw-alias-button-primary-fill', '#4d6bfe'),
      danger: token('--dsw-alias-state-error-primary', '#d93f3f'),
      warn: token('--dsw-alias-state-warn-primary', '#c8871a'),
      ok: token('--dsw-alias-state-success-primary', '#2f9e6f'),
      radius: token('--dsw-radius-md', '10px'),
      radiusSm: token('--dsw-radius-sm', '6px'),
      shadow: token('--dsw-shadow-lv3', '0 12px 40px rgba(0,0,0,.18)'),
      fontXxs: token('--dsw-font-xxs-12', '12px'),
      fontXxxs: token('--dsw-font-xxxs-11', '11px'),
    }

    const btn = (variant) => ({
      border: variant === 'primary' ? 'none' : `1px solid ${C.border}`,
      background: variant === 'primary' ? C.primaryFill : 'transparent',
      color: variant === 'primary' ? '#fff' : C.text,
      borderRadius: C.radiusSm,
      padding: '5px 11px',
      fontSize: C.fontXxs,
      cursor: 'pointer',
      lineHeight: '18px',
      whiteSpace: 'nowrap',
      fontFamily: 'inherit',
    })

    const inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      border: `1px solid ${C.border}`,
      background: C.bgBase,
      color: C.text,
      borderRadius: C.radiusSm,
      padding: '5px 8px',
      fontSize: C.fontXxs,
      outline: 'none',
    }

    // ------------------------------------------------------------ 数据仓库

    const store = (() => {
      const listeners = new Set()
      let snapshot = {
        data: null,
        error: null,
        loading: false,
        open: false,
        busy: false,
        notice: null,
        sort: 'recent',
        /** 当前打开的会话 id：由会话标题栏的胶囊上报。 */
        session: null,
        /** 正在进行的充值单：{orderId, url, amount, method, status, paid…} */
        order: null,
        orderBusy: false,
        orderError: null,
        orderFallback: null,
      }
      let timer = null
      let inflight = null
      /** 查单轮询定时器与截止时间。 */
      let orderTimer = null
      let orderDeadline = 0

      function set(patch) {
        snapshot = { ...snapshot, ...patch }
        for (const listener of listeners) listener()
      }

      function withSession(url) {
        if (typeof snapshot.session === 'string' && snapshot.session !== '') url.searchParams.set('session', snapshot.session)
        return url
      }

      async function request(path, options = {}) {
        const url = new URL(BASE + path, document.baseURI)
        if (typeof options.session === 'string' && options.session !== '') url.searchParams.set('session', options.session)
        const response = await fetch(url.href, {
          method: options.method ?? 'GET',
          headers: options.body === undefined ? undefined : { 'content-type': 'application/json' },
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          cache: 'no-store',
        })
        const parsed = await response.json().catch(() => null)
        if (!response.ok || parsed === null || parsed.ok !== true) {
          const message = parsed && typeof parsed.error === 'string' ? parsed.error : `HTTP ${response.status}`
          const error = new Error(message)
          // 失败响应里可能带着兜底地址、bizCode 之类的东西，调用方要能拿到
          error.payload = parsed
          throw error
        }
        return parsed.value
      }

      async function load(options = {}) {
        if (inflight !== null && options.force !== true) return inflight
        const run = (async () => {
          if (snapshot.data === null) set({ loading: true })
          try {
            const response = await fetch(withSession(new URL(BASE + '/state', document.baseURI)).href, {
              method: options.force === true ? 'POST' : 'GET',
              cache: 'no-store',
            })
            const parsed = await response.json().catch(() => null)
            if (!response.ok || parsed === null || parsed.ok !== true) {
              throw new Error(parsed && typeof parsed.error === 'string' ? parsed.error : `HTTP ${response.status}`)
            }
            set({ data: parsed.value, error: null, loading: false })
          } catch (error) {
            set({ error: error instanceof Error ? error.message : String(error), loading: false })
          }
        })()
        if (options.force !== true) inflight = run
        await run
        if (options.force !== true) inflight = null
        return run
      }

      function schedule() {
        if (timer !== null) clearTimeout(timer)
        const delay = snapshot.open ? 2500 : 8000
        timer = setTimeout(() => {
          timer = null
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            schedule()
            return
          }
          void load().then(schedule, schedule)
        }, delay)
      }

      function subscribe(listener) {
        listeners.add(listener)
        if (listeners.size === 1) void load().then(schedule, schedule)
        return () => {
          listeners.delete(listener)
          if (listeners.size === 0 && timer !== null) {
            clearTimeout(timer)
            timer = null
          }
        }
      }

      function get() {
        return snapshot
      }

      /** 会话标题栏上报当前会话；变了就立刻重新取一次状态。 */
      function setSession(sessionId) {
        const next = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null
        if (snapshot.session === next) return
        set({ session: next })
        void load({ force: true }).then(schedule, schedule)
      }

      function clearSession(sessionId) {
        if (snapshot.session === null) return
        if (typeof sessionId === 'string' && snapshot.session !== sessionId) return
        set({ session: null })
      }

      async function refreshBalance() {
        set({ busy: true })
        try {
          const value = await request('/state', { method: 'POST', session: snapshot.session ?? '' })
          set({ data: value, error: null, busy: false, notice: null })
        } catch (error) {
          set({ busy: false, error: error instanceof Error ? error.message : String(error) })
        }
      }

      async function rescan() {
        set({ busy: true })
        try {
          await request('/rescan', { method: 'POST', body: { mode: 'all' } })
          const value = await request('/state', { session: snapshot.session ?? '' })
          set({ data: value, busy: false })
        } catch (error) {
          set({ busy: false, error: error instanceof Error ? error.message : String(error) })
        }
      }

      async function save(payload, notice) {
        set({ busy: true })
        try {
          const value = await request('/limits', {
            method: 'POST',
            body: { ...payload, session: snapshot.session ?? '' },
          })
          set({ data: value, busy: false, notice: notice ?? t().saved })
          return true
        } catch (error) {
          set({ busy: false, error: error instanceof Error ? error.message : String(error) })
          return false
        }
      }

      function open() {
        set({ open: true })
        void load({ force: true }).then(schedule, schedule)
      }

      function close() {
        set({ open: false })
        schedule()
      }

      function toggleSort() {
        set({ sort: snapshot.sort === 'recent' ? 'cost' : 'recent' })
      }

      // -------------------------------------------------- 充值：真下单 + 查单轮询

      function stopOrderPoll() {
        if (orderTimer !== null) clearTimeout(orderTimer)
        orderTimer = null
      }

      function scheduleOrderPoll() {
        stopOrderPoll()
        if (snapshot.order === null || snapshot.order.status === 'SUCCESS') return
        if (Date.now() > orderDeadline) {
          set({ order: { ...snapshot.order, expired: true } })
          return
        }
        orderTimer = setTimeout(() => {
          orderTimer = null
          void checkOrder().then(() => {
            if (snapshot.order !== null && snapshot.order.status !== 'SUCCESS') scheduleOrderPoll()
          }, () => scheduleOrderPoll())
        }, 2500)
        orderTimer.unref?.()
      }

      /** 下单：金额 + 通道 → 平台支付单 → 支付链接（二维码内容）。 */
      async function createOrder(amount, method) {
        set({ orderBusy: true, orderError: null })
        try {
          const value = await request('/recharge/order', {
            method: 'POST',
            body: { amount, method, session: snapshot.session ?? '' },
          })
          set({
            orderBusy: false,
            orderError: null,
            order: { ...value, status: 'CREATED', createdAt: Date.now() },
          })
          orderDeadline = Date.now() + 10 * 60_000
          scheduleOrderPoll()
          return true
        } catch (error) {
          const payload = error?.payload?.value ?? {}
          set({
            orderBusy: false,
            order: null,
            orderError: error instanceof Error ? error.message : String(error),
            orderFallback: typeof payload.fallbackUrl === 'string' ? payload.fallbackUrl : null,
          })
          return false
        }
      }

      /** 查一次单；到 SUCCESS 就刷新余额并停轮询。 */
      async function checkOrder() {
        if (snapshot.order === null) return
        const orderId = snapshot.order.orderId
        try {
          const value = await request('/recharge/status', {
            method: 'POST',
            body: { orderId, session: snapshot.session ?? '' },
          })
          if (snapshot.order === null || snapshot.order.orderId !== orderId) return
          set({ order: { ...snapshot.order, status: value.status, paid: value.paid === true, walletUpdated: value.walletUpdated === true } })
          if (value.paid === true) {
            stopOrderPoll()
            void refreshBalance()
          }
        } catch (error) {
          if (snapshot.order !== null && snapshot.order.orderId === orderId) {
            set({ order: { ...snapshot.order, status: 'UNKNOWN', checkError: error instanceof Error ? error.message : String(error) } })
          }
        }
      }

      function clearOrder() {
        stopOrderPoll()
        set({ order: null, orderError: null, orderFallback: null })
      }

      return {
        subscribe, get, load, refreshBalance, rescan, save, open, close, toggleSort, setSession, clearSession,
        createOrder, checkOrder, clearOrder,
      }
    })()

    function useStore() {
      return React.useSyncExternalStore(store.subscribe, store.get, store.get)
    }

    /** 状态里的「本会话」：宿主按 `?session=` 回的那一行。 */
    function currentRow(state) {
      const data = state.data
      if (data === null) return null
      if (data.current !== null && data.current !== undefined) return data.current
      const id = state.session
      if (id === null) return null
      const rows = Array.isArray(data.sessions) ? data.sessions : []
      return rows.find((row) => row.id === id) ?? null
    }

    // ------------------------------------------------------------ 小组件

    function SectionTitle(props) {
      return React.createElement(
        'div',
        {
          style: {
            fontSize: C.fontXxs,
            fontWeight: 600,
            color: C.textDim,
            margin: '0 0 8px',
            letterSpacing: '.02em',
          },
        },
        props.children,
      )
    }

    function Money(props) {
      return React.createElement(
        'div',
        { style: { textAlign: props.align ?? 'left', minWidth: '70px' } },
        props.label === '' || props.label === undefined
          ? null
          : React.createElement('div', { style: { fontSize: C.fontXxxs, color: C.textDim } }, props.label),
        React.createElement(
          'div',
          {
            style: {
              fontSize: props.big === true ? '22px' : '15px',
              fontWeight: 600,
              color: props.color ?? C.text,
              fontVariantNumeric: 'tabular-nums',
              lineHeight: props.big === true ? '28px' : '21px',
            },
          },
          `¥${fmtMoney(props.value)}`,
        ),
      )
    }

    // ------------------------------------------------------------ 会话头部胶囊

    /**
     * 会话标题栏里的用量胶囊：切到哪个会话就显示哪个会话的已用金额。
     * `props.sessionId` 由插槽的 `inject(sessionId)` 送进来。
     */
    function SessionUsageChip(props) {
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : null
      React.useEffect(() => {
        if (sessionId !== null) store.setSession(sessionId)
        return () => {
          if (sessionId !== null) store.clearSession(sessionId)
        }
      }, [sessionId])
      const state = useStore()
      const copy = t()
      const row = currentRow(state)
      const blocked = state.data?.gate?.blocked === true
      const cost = row === null ? null : Number(row.cost)
      const tokens = row?.tokens ?? { total: 0 }
      return React.createElement(
        'button',
        {
          type: 'button',
          onClick: () => store.open(),
          title: [
            `${copy.thisSession}: ¥${fmtMoney(cost ?? 0)}`,
            copy.tokensHint(tokens),
            row === null ? '' : copy.calls(row.calls),
            blocked ? copy.peakBlocked : '',
          ].filter(Boolean).join('\n'),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            margin: '0 4px',
            padding: '2px 8px',
            border: `1px solid ${C.border}`,
            background: 'transparent',
            color: blocked ? C.danger : C.textDim,
            borderRadius: '999px',
            fontSize: C.fontXxxs,
            lineHeight: '16px',
            cursor: 'pointer',
            fontVariantNumeric: 'tabular-nums',
            fontFamily: 'inherit',
            whiteSpace: 'nowrap',
          },
        },
        React.createElement('span', {
          style: {
            width: '6px',
            height: '6px',
            borderRadius: '50%',
            background: blocked ? C.danger : state.data?.peak === true ? C.warn : C.ok,
          },
        }),
        React.createElement('span', null, cost === null ? '¥—' : `¥${fmtMoney(cost)}`),
        React.createElement('span', { style: { color: C.textFaint } }, fmtInt(tokens.total)),
      )
    }

    // ------------------------------------------------------------ 状态条

    function StatusStrip() {
      const state = useStore()
      const data = state.data
      const copy = t()
      if (data === null) {
        return React.createElement(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: '10px',
              height: '26px',
              padding: '0 12px',
              borderTop: `1px solid ${C.hairline}`,
              background: C.bg1,
              fontSize: C.fontXxxs,
              color: C.textFaint,
            },
          },
          state.error !== null ? `${copy.errorPrefix}${state.error}` : copy.loading,
        )
      }

      const blocked = data.gate?.blocked === true
      const peak = data.peak === true
      const today = data.today ?? { peak: 0, valley: 0, total: 0 }
      const balance = data.balance ?? {}
      const row = currentRow(state)

      const chip = (label, value, color) => React.createElement(
        'span',
        { style: { display: 'inline-flex', gap: '4px', alignItems: 'baseline', whiteSpace: 'nowrap' } },
        React.createElement('span', { style: { color: C.textFaint } }, label),
        React.createElement('span', { style: { color: color ?? C.text, fontVariantNumeric: 'tabular-nums' } }, value),
      )

      return React.createElement(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '14px',
            height: '26px',
            padding: '0 12px',
            borderTop: `1px solid ${blocked ? C.danger : C.hairline}`,
            background: blocked ? 'rgba(217,63,63,.10)' : C.bg1,
            fontSize: C.fontXxxs,
            color: C.textDim,
            overflow: 'hidden',
          },
        },
        React.createElement(
          'button',
          {
            type: 'button',
            onClick: () => (state.open ? store.close() : store.open()),
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              border: 'none',
              background: 'transparent',
              color: C.text,
              cursor: 'pointer',
              fontSize: C.fontXxxs,
              padding: 0,
              fontFamily: 'inherit',
            },
            title: copy.subtitle,
          },
          React.createElement('span', {
            style: {
              width: '6px',
              height: '6px',
              borderRadius: '50%',
              background: blocked ? C.danger : peak ? C.warn : C.ok,
              display: 'inline-block',
            },
          }),
          React.createElement('span', null, peak ? copy.peakNow : copy.valleyNow),
        ),
        chip(
          copy.balance,
          balance.status === 'ready' ? `¥${fmtMoney(balance.total)}` : '—',
          balance.status === 'ready' ? C.text : C.textFaint,
        ),
        chip(copy.today, `¥${fmtMoney(today.total)}`),
        chip(copy.peakLabel, `¥${fmtMoney(today.peak)}`, peak ? C.warn : C.textDim),
        chip(copy.valleyLabel, `¥${fmtMoney(today.valley)}`, peak ? C.textDim : C.ok),
        row !== null ? chip(copy.thisSession, `¥${fmtMoney(row.cost)}`, blocked ? C.danger : C.accent) : null,
        blocked
          ? React.createElement('span', { style: { color: C.danger, fontWeight: 600 } }, copy.peakBlocked)
          : null,
        data.scan?.complete === false
          ? React.createElement('span', { style: { color: C.textFaint } }, `${copy.scanStale} ${data.scan.done}/${data.scan.total}`)
          : null,
        React.createElement('span', { style: { marginLeft: 'auto', display: 'inline-flex', gap: '8px' } },
          React.createElement(
            'button',
            { type: 'button', onClick: () => store.refreshBalance(), style: btn('ghost'), title: copy.refresh },
            state.busy ? '…' : copy.refresh,
          ),
          React.createElement(
            'button',
            { type: 'button', onClick: () => store.open(), style: btn('primary') },
            copy.recharge,
          ),
        ),
      )
    }

    // ------------------------------------------------------------ 会话表

    function SessionTable(props) {
      const copy = t()
      const rows = Array.isArray(props.sessions) ? props.sessions.slice() : []
      if (props.sort === 'cost') rows.sort((a, b) => Number(b.cost) - Number(a.cost))
      if (rows.length === 0) {
        return React.createElement('div', { style: { color: C.textFaint, fontSize: C.fontXxs, padding: '10px 0' } }, copy.sessionsEmpty)
      }
      const head = (label, style) => React.createElement(
        'div',
        { style: { fontSize: C.fontXxxs, color: C.textFaint, fontWeight: 600, ...style } },
        label,
      )
      return React.createElement(
        'div',
        { style: { display: 'flex', flexDirection: 'column' } },
        React.createElement(
          'div',
          {
            style: {
              display: 'grid',
              gridTemplateColumns: '1fr 76px 84px 96px',
              gap: '8px',
              padding: '0 8px 6px',
              borderBottom: `1px solid ${C.hairline}`,
            },
          },
          head(copy.colSession),
          head(copy.colWhen, { textAlign: 'right' }),
          head(copy.colCost, { textAlign: 'right' }),
          head(copy.colTokens, { textAlign: 'right' }),
        ),
        React.createElement(
          'div',
          { style: { maxHeight: '240px', overflowY: 'auto' } },
          rows.map((row) => {
            const active = typeof props.activeId === 'string' && row.id === props.activeId
            return React.createElement(
              'div',
              {
                key: row.id,
                title: [
                  row.cwd,
                  copy.tokensHint(row.tokens ?? {}),
                  Object.entries(row.byModel ?? {}).map(([model, cost]) => `${model} ¥${fmtMoney(cost)}`).join(' · '),
                  Number(row.inheritedCost) > 0 ? copy.forkInherited(fmtMoney(row.inheritedCost)) : '',
                ].filter(Boolean).join('\n'),
                style: {
                  display: 'grid',
                  gridTemplateColumns: '1fr 76px 84px 96px',
                  gap: '8px',
                  alignItems: 'center',
                  padding: '6px 8px',
                  borderRadius: C.radiusSm,
                  fontSize: C.fontXxs,
                  background: active ? 'rgba(77,107,254,.10)' : 'transparent',
                },
              },
              React.createElement(
                'div',
                { style: { minWidth: 0 } },
                React.createElement(
                  'div',
                  {
                    style: {
                      color: C.text,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                  },
                  row.title !== '' ? row.title : row.id,
                ),
                React.createElement(
                  'div',
                  {
                    style: {
                      color: C.textFaint,
                      fontSize: C.fontXxxs,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                  },
                  [row.project, copy.calls(row.calls ?? 0), row.seeded === true ? 'fork' : ''].filter(Boolean).join(' · '),
                ),
              ),
              React.createElement('div', { style: { textAlign: 'right', color: C.textDim } }, fmtAgo(row.lastAt)),
              React.createElement(
                'div',
                { style: { textAlign: 'right', color: C.text, fontVariantNumeric: 'tabular-nums', fontWeight: 600 } },
                `¥${fmtMoney(row.cost)}`,
              ),
              React.createElement(
                'div',
                { style: { textAlign: 'right', color: C.textFaint, fontVariantNumeric: 'tabular-nums' } },
                fmtInt(row.tokens?.total),
              ),
            )
          }),
        ),
      )
    }

    // ------------------------------------------------------------ 充值（真下单 → 支付二维码 → 查单到账）

    function RechargeSection(props) {
      const copy = t()
      const state = useStore()
      const recharge = props.recharge ?? {}
      const presets = Array.isArray(recharge.presets) && recharge.presets.length > 0 ? recharge.presets : [10, 50, 100, 200]
      const catalog = Array.isArray(recharge.methods) && recharge.methods.length > 0
        ? recharge.methods
        : [{ id: 'WECHAT', label: { zh: '微信', en: 'WeChat' }, kind: 'qr' }]
      const methodIds = catalog.map((item) => item.id)
      const [amount, setAmount] = React.useState(String(presets[1] ?? presets[0] ?? 50))
      const [method, setMethod] = React.useState(
        methodIds.includes(recharge.defaultMethod) ? recharge.defaultMethod : methodIds[0],
      )
      const order = state.order
      const fallbackUrl = state.orderFallback ?? recharge.fallbackUrl ?? ''
      const canRecharge = recharge.canRecharge === true
      const methodLabel = (id) => {
        const found = catalog.find((item) => item.id === id)
        if (found === undefined) return id
        return found.label?.[lang()] ?? found.label?.zh ?? id
      }
      const openFallback = () => {
        if (/^https?:\/\//i.test(fallbackUrl)) window.open(fallbackUrl, '_blank', 'noopener,noreferrer')
      }
      const openOrderUrl = () => {
        if (order !== null && /^https?:\/\//i.test(String(order.url ?? ''))) {
          window.open(order.url, '_blank', 'noopener,noreferrer')
        }
      }
      // 支付宝收银台是近千字符的长链接（二维码 100+ 模块），微信/云闪付是短链。
      // 长链接要多做两件事：屏幕上给更大的显示尺寸，并且能一键放大到整屏。
      const orderKind = order?.kind ?? catalog.find((item) => item.id === order?.method)?.kind ?? 'qr'
      const isDenseQr = orderKind === 'link'
      const qrSize = isDenseQr ? 720 : 320
      // 长链用 L 级纠错：同样的内容少 12 个模块/边，屏幕上更容易扫中
      const qrLevel = isDenseQr ? '&level=L' : ''
      const qrSrc = order !== null && typeof order.url === 'string' && order.url !== ''
        ? new URL(`${BASE}/qr?size=${qrSize}${qrLevel}&data=${encodeURIComponent(order.url)}`, document.baseURI).href
        : null
      const enlargeQr = () => {
        if (qrSrc === null) return
        window.open(new URL(`${BASE}/qr?size=720${qrLevel}&data=${encodeURIComponent(order.url)}`, document.baseURI).href, '_blank', 'noopener,noreferrer')
      }
      const scanApp = order === null
        ? null
        : order.scan?.[lang()] ?? order.scan?.zh ?? methodLabel(order.method)
      const statusText = order === null
        ? null
        : order.paid === true
          ? copy.rechargePaid
          : order.expired === true
            ? copy.rechargeExpired
            : copy.rechargeWaiting

      return React.createElement(
        'div',
        null,
        React.createElement(SectionTitle, null, copy.rechargeTitle),

        // 没有平台登录态：只给兜底网页
        canRecharge
          ? null
          : React.createElement(
            'div',
            {
              style: {
                fontSize: C.fontXxxs,
                color: C.warn,
                background: 'rgba(200,135,26,.10)',
                border: `1px solid ${C.border}`,
                borderRadius: C.radiusSm,
                padding: '6px 8px',
                marginBottom: '8px',
                lineHeight: '17px',
              },
            },
            copy.rechargeNoAuth,
          ),

        // 选金额 + 选通道（已经出单时收起，避免误以为能改现有订单）
        order === null
          ? React.createElement(
            'div',
            null,
            React.createElement(
              'div',
              { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '8px' } },
              presets.map((preset) => React.createElement(
                'button',
                {
                  key: preset,
                  type: 'button',
                  onClick: () => setAmount(String(preset)),
                  style: {
                    ...btn('ghost'),
                    borderColor: String(preset) === amount ? C.accent : C.border,
                    color: String(preset) === amount ? C.accent : C.text,
                  },
                },
                `¥${preset}`,
              )),
              React.createElement('input', {
                value: amount,
                onChange: (event) => setAmount(event.target.value.replace(/[^\d.]/g, '')),
                inputMode: 'decimal',
                'aria-label': copy.rechargeAmount,
                style: { ...inputStyle, width: '88px', flex: '0 0 auto' },
              }),
            ),
            React.createElement(
              'div',
              { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '8px' } },
              catalog.map((item) => React.createElement(
                'button',
                {
                  key: item.id,
                  type: 'button',
                  onClick: () => setMethod(item.id),
                  style: {
                    ...btn('ghost'),
                    borderColor: method === item.id ? C.accent : C.border,
                    color: method === item.id ? C.accent : C.text,
                  },
                },
                item.label?.[lang()] ?? item.label?.zh ?? item.id,
              )),
              React.createElement(
                'button',
                {
                  type: 'button',
                  disabled: state.orderBusy === true || canRecharge !== true,
                  onClick: () => store.createOrder(Number(amount) || 0, method),
                  style: {
                    ...btn('primary'),
                    marginLeft: 'auto',
                    opacity: canRecharge === true ? 1 : 0.5,
                  },
                },
                state.orderBusy === true ? copy.rechargeCreating : copy.rechargeCreate,
              ),
            ),
            React.createElement(
              'div',
              { style: { fontSize: C.fontXxxs, color: C.textFaint, lineHeight: '17px' } },
              copy.rechargeHint,
            ),
          )
          : null,

        // 出单后：二维码 + 状态
        order === null
          ? null
          : React.createElement(
            'div',
            { style: { display: 'flex', gap: '14px', alignItems: 'center', flexWrap: 'wrap' } },
            qrSrc === null
              ? null
              : React.createElement(
                'div',
                {
                  style: {
                    padding: '8px',
                    background: '#fff',
                    border: `1px solid ${C.border}`,
                    borderRadius: C.radius,
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: '6px',
                  },
                },
                React.createElement('img', {
                  src: qrSrc,
                  width: isDenseQr ? 232 : 150,
                  height: isDenseQr ? 232 : 150,
                  alt: copy.rechargeTitle,
                  style: {
                    display: 'block',
                    // 长链二维码模块很密：放大显示 + 不做平滑，边界更锐利，手机更好识读
                    width: isDenseQr ? '232px' : '150px',
                    height: isDenseQr ? '232px' : '150px',
                    imageRendering: 'pixelated',
                  },
                }),
                // 这张码只能用对应的 App 扫：微信的码拿支付宝扫是扫不出来的
                React.createElement(
                  'div',
                  { style: { fontSize: C.fontXxxs, color: '#374151', lineHeight: '14px' } },
                  copy.rechargeScanHint(scanApp),
                ),
                isDenseQr
                  ? React.createElement(
                    'button',
                    {
                      type: 'button',
                      onClick: enlargeQr,
                      style: {
                        fontSize: C.fontXxxs,
                        padding: '2px 8px',
                        border: '1px solid #d1d5db',
                        borderRadius: '999px',
                        background: '#fff',
                        color: '#374151',
                        cursor: 'pointer',
                        fontFamily: 'inherit',
                      },
                    },
                    copy.rechargeEnlarge,
                  )
                  : null,
                isDenseQr
                  ? React.createElement(
                    'div',
                    { style: { fontSize: C.fontXxxs, color: '#6b7280', lineHeight: '13px', textAlign: 'center', maxWidth: '180px' } },
                    copy.rechargeDenseHint,
                  )
                  : null,
              ),
            React.createElement(
              'div',
              { style: { flex: '1 1 210px', minWidth: '190px' } },
              React.createElement(
                'div',
                { style: { fontSize: C.fontXxs, color: C.text, fontWeight: 600, marginBottom: '2px' } },
                `¥${fmtMoney(order.amount)} · ${methodLabel(order.method)}`,
              ),
              React.createElement(
                'div',
                { style: { fontSize: C.fontXxxs, color: order.paid === true ? C.ok : order.expired === true ? C.danger : C.warn, marginBottom: '6px' } },
                statusText,
              ),
              React.createElement(
                'div',
                { style: { fontSize: C.fontXxxs, color: C.textFaint, marginBottom: '8px', wordBreak: 'break-all' } },
                `${copy.rechargeOrderId} ${order.orderId}`,
              ),
              React.createElement(
                'div',
                { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                order.paid === true
                  ? null
                  : React.createElement(
                    'button',
                    { type: 'button', onClick: () => store.checkOrder(), style: btn('primary') },
                    copy.rechargeCheck,
                  ),
                /^https?:\/\//i.test(String(order.url ?? ''))
                  ? React.createElement('button', { type: 'button', onClick: openOrderUrl, style: btn('ghost') }, copy.rechargeOpenOrder)
                  : null,
                React.createElement(
                  'button',
                  { type: 'button', onClick: () => store.clearOrder(), style: btn('ghost') },
                  order.paid === true ? copy.rechargeDone : copy.rechargeAgain,
                ),
              ),
            ),
          ),

        // 下单失败：错误 + 兜底
        state.orderError === null || state.orderError === undefined
          ? null
          : React.createElement(
            'div',
            { style: { fontSize: C.fontXxxs, color: C.danger, marginTop: '6px', lineHeight: '17px' } },
            `${copy.rechargeFailed}${state.orderError}`,
          ),

        React.createElement(
          'div',
          { style: { marginTop: '8px', display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
          React.createElement(
            'button',
            { type: 'button', onClick: openFallback, style: btn('ghost') },
            copy.rechargeOpen,
          ),
          React.createElement(
            'span',
            { style: { fontSize: C.fontXxxs, color: C.textFaint } },
            canRecharge ? copy.rechargeFallbackHint : copy.rechargeManualHint,
          ),
        ),
        // 这句必须在：下单走的是官方前端同款接口，属于非公开 API，失效时用户要知道去哪儿充。
        React.createElement(
          'div',
          {
            style: {
              fontSize: C.fontXxxs,
              color: C.textFaint,
              marginTop: '6px',
              lineHeight: '17px',
            },
          },
          copy.rechargeApiNote,
        ),
      )
    }

    // ------------------------------------------------------------ 限制（就一个开关）

    function LimitsSection(props) {
      const copy = t()
      const allowPeak = props.limits?.allowPeak !== false
      const peak = props.peak === true
      const blocked = props.gate?.blocked === true
      const toggle = () => {
        void store.save({ limits: { allowPeak: !allowPeak } })
      }
      return React.createElement(
        'div',
        null,
        React.createElement(SectionTitle, null, copy.limitsTitle),
        React.createElement(
          'label',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              cursor: 'pointer',
              fontSize: C.fontXxs,
              color: C.text,
            },
          },
          React.createElement('input', {
            type: 'checkbox',
            checked: allowPeak,
            onChange: toggle,
            style: { width: '15px', height: '15px' },
          }),
          React.createElement('span', { style: { fontWeight: 600 } }, copy.limitsSwitch),
          React.createElement(
            'span',
            { style: { fontSize: C.fontXxxs, color: blocked ? C.danger : allowPeak ? C.ok : C.warn } },
            blocked ? copy.limitsBlockedNow : allowPeak ? copy.limitsOn : copy.limitsOff,
          ),
        ),
        React.createElement(
          'div',
          { style: { fontSize: C.fontXxxs, color: C.textFaint, marginTop: '6px', lineHeight: '17px' } },
          copy.limitsHint,
        ),
        peak
          ? React.createElement(
            'div',
            { style: { fontSize: C.fontXxxs, color: allowPeak ? C.textDim : C.danger, marginTop: '4px' } },
            allowPeak ? copy.limitsFreeNow : copy.limitsBlockedNow,
          )
          : null,
      )
    }

    // ------------------------------------------------------------ 详情面板

    function DetailPanel() {
      const state = useStore()
      const copy = t()
      const data = state.data
      if (!state.open) return null
      const close = () => store.close()
      const balance = data?.balance ?? {}
      const today = data?.today ?? { peak: 0, valley: 0, total: 0 }
      const row = currentRow(state)
      const blocked = data?.gate?.blocked === true
      const balanceText = balance.status === 'ready' ? `¥${fmtMoney(balance.total)}` : '—'

      return React.createElement(
        'div',
        {
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 2400,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(0,0,0,.32)',
            pointerEvents: 'auto',
          },
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) close()
          },
        },
        React.createElement(
          'div',
          {
            role: 'dialog',
            'aria-label': copy.title,
            style: {
              width: 'min(760px, calc(100vw - 40px))',
              maxHeight: 'min(88vh, 820px)',
              overflowY: 'auto',
              background: C.bg1,
              color: C.text,
              borderRadius: C.radius,
              boxShadow: C.shadow,
              border: `1px solid ${C.border}`,
              padding: '18px 20px 20px',
              display: 'flex',
              flexDirection: 'column',
              gap: '16px',
              fontSize: C.fontXxs,
            },
            onKeyDown: (event) => {
              if (event.key === 'Escape') close()
            },
          },
          React.createElement(
            'div',
            { style: { display: 'flex', alignItems: 'flex-start', gap: '12px' } },
            React.createElement(
              'div',
              { style: { flex: '1 1 auto' } },
              React.createElement('div', { style: { fontSize: '15px', fontWeight: 600 } }, copy.title),
              React.createElement('div', { style: { fontSize: C.fontXxxs, color: C.textFaint, marginTop: '2px' } }, copy.subtitle),
            ),
            React.createElement(
              'div',
              { style: { textAlign: 'right' } },
              React.createElement('div', { style: { fontSize: C.fontXxxs, color: C.textFaint } }, copy.balance),
              React.createElement(
                'div',
                {
                  style: {
                    fontSize: '22px',
                    fontWeight: 600,
                    fontVariantNumeric: 'tabular-nums',
                    color: balance.status === 'ready' ? C.text : C.textFaint,
                  },
                },
                balanceText,
              ),
              balance.status === 'ready' && balance.bonus !== null && balance.bonus !== undefined
                ? React.createElement('div', { style: { fontSize: C.fontXxxs, color: C.ok } }, `${copy.bonus} ¥${fmtMoney(balance.bonus)}`)
                : null,
            ),
            React.createElement(
              'button',
              { type: 'button', onClick: close, style: { ...btn('ghost'), padding: '2px 8px' }, 'aria-label': copy.close },
              '✕',
            ),
          ),

          balance.status !== 'ready'
            ? React.createElement(
              'div',
              {
                style: {
                  fontSize: C.fontXxxs,
                  color: C.warn,
                  background: 'rgba(200,135,26,.10)',
                  border: `1px solid ${C.border}`,
                  borderRadius: C.radiusSm,
                  padding: '6px 8px',
                },
              },
              `${copy.balanceUnknown}${balance.error ? `：${balance.error}` : ''}`,
            )
            : null,

          // 今日 + 本会话
          React.createElement(
            'div',
            { style: { display: 'flex', gap: '22px', flexWrap: 'wrap', alignItems: 'stretch' } },
            React.createElement(
              'div',
              { style: { flex: '1 1 300px' } },
              React.createElement(
                'div',
                { style: { display: 'flex', alignItems: 'baseline', gap: '8px', marginBottom: '8px' } },
                React.createElement(SectionTitle, null, `${copy.today} ${data?.day ?? ''}`),
                React.createElement('span', { style: { fontSize: C.fontXxxs, color: data?.peak ? C.warn : C.ok } },
                  data?.peak ? copy.peakNow : copy.valleyNow),
                data?.nextChangeAt
                  ? React.createElement('span', { style: { fontSize: C.fontXxxs, color: C.textFaint } },
                    `${copy.nextChange} ${fmtClock(data.nextChangeAt)}`)
                  : null,
              ),
              React.createElement(
                'div',
                { style: { display: 'flex', gap: '18px' } },
                React.createElement(Money, { label: copy.peakLabel, value: today.peak, color: data?.peak ? C.warn : C.text }),
                React.createElement(Money, { label: copy.valleyLabel, value: today.valley, color: data?.peak ? C.text : C.ok }),
                React.createElement(Money, { label: copy.totalLabel, value: today.total }),
              ),
            ),
            React.createElement(
              'div',
              {
                style: {
                  flex: '1 1 220px',
                  borderLeft: `1px solid ${C.hairline}`,
                  paddingLeft: '20px',
                  minWidth: '200px',
                },
              },
              React.createElement(SectionTitle, null, copy.thisSession),
              row === null
                ? React.createElement(
                  'div',
                  { style: { fontSize: C.fontXxxs, color: C.textFaint, lineHeight: '17px' } },
                  `${copy.noSession}：${copy.noSessionHint}`,
                )
                : React.createElement(
                  'div',
                  null,
                  React.createElement(
                    'div',
                    { style: { display: 'flex', gap: '16px', alignItems: 'baseline', flexWrap: 'wrap' } },
                    React.createElement(Money, { label: '', value: row.cost, big: true, color: blocked ? C.danger : C.text }),
                    React.createElement(
                      'div',
                      { style: { fontSize: C.fontXxxs, color: C.textDim, lineHeight: '17px' } },
                      React.createElement('div', null, `${fmtInt(row.tokens?.total)} token · ${copy.calls(row.calls ?? 0)}`),
                      React.createElement('div', { style: { color: C.textFaint } }, copy.tokensHint(row.tokens ?? {})),
                    ),
                  ),
                  React.createElement(
                    'div',
                    {
                      style: {
                        fontSize: C.fontXxxs,
                        color: C.textFaint,
                        marginTop: '4px',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      },
                      title: row.title !== '' ? row.title : row.id,
                    },
                    row.title !== '' ? row.title : row.id,
                  ),
                ),
            ),
          ),

          // 会话表
          React.createElement(
            'div',
            null,
            React.createElement(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' } },
              React.createElement(SectionTitle, null, copy.sessions),
              React.createElement('span', { style: { fontSize: C.fontXxxs, color: C.textFaint, marginRight: 'auto' } },
                data?.scan?.running
                  ? copy.scanProgress(data.scan.done, data.scan.total)
                  : copy.scanDone(data?.sessionCount ?? 0)),
              React.createElement(
                'button',
                { type: 'button', onClick: () => store.toggleSort(), style: btn('ghost') },
                state.sort === 'recent' ? copy.sortRecent : copy.sortCost,
              ),
              React.createElement(
                'button',
                { type: 'button', onClick: () => store.rescan(), style: btn('ghost'), disabled: state.busy },
                copy.rescan,
              ),
            ),
            React.createElement(SessionTable, {
              sessions: data?.sessions ?? [],
              sort: state.sort,
              activeId: row === null ? null : row.id,
            }),
          ),

          // 充值
          React.createElement(RechargeSection, { recharge: data?.recharge }),

          // 峰谷开关
          React.createElement(LimitsSection, {
            limits: data?.limits,
            peak: data?.peak,
            gate: data?.gate,
            busy: state.busy,
          }),

          state.error !== null
            ? React.createElement('div', { style: { fontSize: C.fontXxxs, color: C.danger } }, `${copy.errorPrefix}${state.error}`)
            : state.notice !== null
              ? React.createElement('div', { style: { fontSize: C.fontXxxs, color: C.ok } }, state.notice)
              : null,
        ),
      )
    }

    // ------------------------------------------------------------ 注册

    function apply(ctx) {
      // 会话标题栏胶囊：插槽用 inject(sessionId) 把当前会话 id 送进来。
      ctx.slots.inject(CHIP_SLOT, () => ctx.slots.register({
        name: CHIP_SLOT,
        id: 'billing-center-session-usage',
        order: 40,
        registrant: 'dsh-billing-center',
        inject: (sessionId) => ({ sessionId }),
      }, SessionUsageChip))
      ctx.slots.inject(STRIP_SLOT, () => ctx.slots.register({
        name: STRIP_SLOT,
        id: 'billing-center-status',
        order: 120,
      }, StatusStrip))
      ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
        name: OVERLAY_SLOT,
        id: 'billing-center-panel',
        order: 640,
      }, DetailPanel))
    }

    exports.name = 'dsh-billing-center'
    exports.inject = ['slots']
    exports.apply = apply
    return module.exports
  },
})
