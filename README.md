# dsh-billing-center

DSH 的「余额 + 会话花费 + 一步充值 + 峰时开关」。一个插件把四件事做在一起：

| 能力 | 在哪看 | 数据来源 |
| --- | --- | --- |
| **余额** | 底部状态条 + 详情面板 | Platform 账号（`deepseekAccount.getBalance`），取不到时退回 `GET api.deepseek.com/user/balance` |
| **会话花费** | 会话标题栏胶囊 + 状态条「本会话」+ 面板 | 折叠 `<DSH_HOME>/sessions/**` 的持久化日志，按 provider 真实 usage × 价目表计费 |
| **充值** | 面板：选金额 + 支付方式 → **官方支付二维码** | 平台 `POST /api/v1/payments` 下单（复用 DSH 登录态），返回微信/支付宝/云闪付的官方支付链接，宿主端画成二维码 |
| **峰时开关** | 面板：一个勾选框 | 关掉后峰时不开新的一轮对话；谷时永远放行 |

## 界面

三个座位：

- **会话标题栏胶囊**（`conversation.session.header.utilities`）：`¥2.25 6095.5万`。
  插槽用 `inject(sessionId)` 把当前会话 id 送进来，**切到哪个会话就显示哪个会话的用量**；
  点一下打开面板。
- **底部状态条**（`shell.bottom`，常驻）：`● 当前：谷时 ｜ 余额 ¥3.27 ｜ 今日 ¥1.55 ｜ 峰时 ¥0.42 ｜ 谷时 ¥1.13 ｜ 本会话 ¥2.25 ｜ 刷新 ｜ 充值`。
  峰时被禁用时整条变红并写「峰时已禁用 · 新对话会被拦截」。
- **详情面板**（`shell.overlay`，3 处入口都能展开）：余额与赠额、今日分峰谷、
  **本会话**卡片（金额 / token / 调用次数 / 输入·缓存·输出拆分）、会话花费表（当前会话高亮、
  按时间或花费排序、可全量重扫）、充值（金额 + 通道 → 支付二维码 → 自动查单到账）、峰时开关。

面板 2.5s 轮询、收起时 8s 轮询、标签页不可见时暂停。

## 安装

```sh
dsh plugin --profile desktop add dsh-billing-center
```

或在**设置 → 插件**里装。插件声明了 `dsh.bundle.patch`，安装本身就会把挂载行写进组合，
不用手改 `cordis.patch.yml`。装完需要重启一次 DSH（宿主半侧在启动时加载）。

本机开发时也可以直接把包目录挂进 profile：

```yaml
# <DSH_HOME>/profiles/<profile>/cordis.patch.yml
- insert:
    - id: billing-center
      name: dsh-billing-center
```

## 配置（全部可选）

```yaml
- insert:
    - id: billing-center
      name: dsh-billing-center
      config:
        # 兜底网页（下单失败 / 没登录态时给用户一个出口）
        rechargeUrl: https://platform.deepseek.com/top_up
        rechargePresets: [10, 50, 100, 200, 500]
        rechargeMethods: [WECHAT, ALIPAY, CMB_UNIONPAY]   # 开放哪几条支付通道
        rechargeMethod: WECHAT                            # 默认通道
        platformOrigin: https://platform.deepseek.com     # 平台 origin
        credentialsFile: <DSH_HOME>/.credentials.yaml     # 凭据文件（一般不用改）
        balanceTtlMs: 30000        # 余额缓存时长
        clientVersion: 0.2.1-rc.3  # 平台账号请求头里的客户端版本
        locale: zh-CN
        prices:                    # 覆盖/追加内置价目表（元/百万 token，[谷价, 峰价]）
          deepseek-v4-pro:
            hit: [0.15, 0.3]
            miss: [4.5, 9]
            out: [13.5, 27]
```

账本落在 `<DSH_HOME>/.dsh-billing-center.json`（峰时开关 + 充值设置 + 折叠缓存），原子写入。

## 峰时开关是怎么生效的

只有一个字段：`limits.allowPeak`（默认 `true`）。

- **开**：峰时、谷时都正常用。
- **关**：峰时（工作日 **09:00–12:00、14:00–18:00**，北京时间；周末与法定节假日全按谷时）
  在 `agent/pre-step` 上返回 `{ kind: 'reject' }` —— 那一轮根本不会开步，`turn/end` 记 `blocked`。
  谷时不受影响。

判定只在**一轮的起点**（`step === 0`）做，进行中的一轮不会被硬刹车，免得留下半截工具调用。
旧版的「峰时/谷时/每日合计三个金额上限 + 预警比例 + 提示/阻断策略」已经删掉，
读旧账本时那些字段一律忽略。

## 充值：真下单，出官方支付码

选金额（预设或手填）+ 选通道（微信 / 支付宝 / 云闪付），点「生成支付二维码」：

1. 宿主调平台 `POST /api/v1/payments`，body 是
   `{ order_info: { payment_method_type, amount, currency: "CNY", request_id }, terminal_type: "WEB" }`；
2. 平台返回 `payment_order_id` 与 `url` —— 微信是 `weixin://wxpay/bizpayurl?pr=…`（短链，直接当二维码内容），
   支付宝是收银台长链，云闪付是 `qr.95516.com`；
3. 面板把它画成二维码，手机扫一下就进官方收银台；之后每 2.5 秒 `POST /api/v1/payments/{id}/capture` 查单，
   `SUCCESS` 即提示「已到账」并刷新余额。

鉴权用 **`x-dsh-auth-token`**（DSH 保存的平台 token）。放 `Authorization: Bearer` 会被平台回
`40003 invalid token` —— 那个位置只认网页会话 token，这条最容易踩。

token 由宿主侧 `deepseekAccount.getPlatformSession()` 提供；取不到时回退读
`<DSH_HOME>/.credentials.yaml` 里 `deepseek-account-platform/default` 的 `token`。都没有就
`canRecharge: false`：面板禁用下单，只留「打开官方充值页」。

二维码是宿主端 `/billing-center/qr` 现场画的 SVG，编码器是 **Nayuki qrcodegen**
（MIT，从 `qrcode.react@4.2.0` 的内联 bundle 原样搬来，见 `lib/qr.js`）；
内容走白名单，只接受支付协议与 DeepSeek / 支付宝 / 云闪付的官方域名。

通道与扫码形态（**二维码是手机扫的**，这点决定用哪个接口）：

| 通道 | 平台 method | 返回的链接 | 扫码后 |
| --- | --- | --- | --- |
| 微信 | `WECHAT` | `weixin://wxpay/bizpayurl?pr=…`（44 字符） | 微信直接拉起支付 |
| 支付宝 | `ALIPAY_WAP` | `openapi.alipay.com/…method=alipay.trade.wap.pay`（≈990 字符） | 打开 H5 收银台并唤起支付宝 App |
| 云闪付 | `CMB_UNIONPAY` | `qr.95516.com/…`（≈60 字符） | 云闪付扫码付款 |

支付宝**不要**用 `ALIPAY`（`page.pay` 电脑网站支付）：手机扫开只会提示「请在电脑上完成支付」。
它近千字符的链接会让二维码涨到 100+ 模块，所以长链默认用 L 级纠错（105 模块）、显示放大到 232px，
并给一个「放大二维码」按钮开到 720px 全屏扫；微信/云闪付仍是短链，150px 就够。
二维码下方会注明该用哪个 App 扫（同一个码拿别的 App 扫是扫不出来的）。

下单失败会带平台的中文原因：金额不合法 / 超出当日限额 / 账号风控 / 需要实名（`biz_code` 1/6/7/8）。

> 面板里常驻一句「**接口为官方前端同款，如失效请用官方页面**」——这套接口是平台 Web 前端在用的，不是文档化的公开 API。

## 计费口径

内置价目表（元 / 百万 token，`[谷价, 峰价]`）：

| 模型 | 缓存命中 | 未命中输入 | 输出 |
| --- | --- | --- | --- |
| `deepseek-flash`（含 `v4-flash`、`chat`） | 0.02 / 0.04 | 1 / 2 | 4 / 8 |
| `deepseek-v4-pro`（含 `pro`、`reasoner`） | 0.15 / 0.3 | 4.5 / 9 | 13.5 / 27 |

所有金额以 1e-8 元为整数单位累加，不靠浮点相加。

### fork 去重

DSH 给子会话写日志时会把父会话历史整段复制进去。若逐日志直接求和，同一笔 usage 会被算两遍
（实测某些日子正好是真实值的 2.00 倍）。归属规则：

- 日志头 `isSeeded !== true` ⇒ 自己的历史自己付账，全部计入；
- 日志头 `isSeeded === true` ⇒ 只计 `time >= createdAt` 的事件（fork 之后自己跑的那部分），
  更早的复制段记进 `inherited`，只在面板里作说明、不进今日合计。

不能用 `end-seed` 的 seq 当边界：父会话每被 fork 一次就追加一条标记，子会话又会把父会话的
一串标记原样继承下来，min/max 都不等于真正的 fork 点。

与「余额下降观测」的交叉校验（本机 46 天历史）：正常日子偏差在 ±2% 以内；偏低的那些天是
会话日志已被删除（余额下降里有、账本里没有），偏差方向是少算，不会多算。

## 路由

全部是本机 JSON 接口，准入沿用宿主统一的 `connection.requestRejection`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET / POST | `/billing-center/state?session=<id>` | 汇总状态；带 `session` 会额外回一行 `current`（本会话，没有用量也回零）；POST 强制刷新余额 |
| POST | `/billing-center/refresh` | 强制刷新余额 + 全量重扫 |
| POST | `/billing-center/rescan` | 重扫会话日志，`{"mode":"all"}` 全量 |
| POST | `/billing-center/limits` | `{"limits":{"allowPeak":false}}` 或顶层 `{"allowPeak":false}`；也可存 `{"recharge":{...}}` |
| GET | `/billing-center/recharge` | 预设金额、支付通道、默认通道、`canRecharge`、兜底网页 |
| POST | `/billing-center/recharge/order` | 下单，`{"amount":50,"method":"WECHAT"}` → `{orderId, url, amount, method}` |
| POST | `/billing-center/recharge/status` | 查单，`{"orderId":"…"}` → `{status, paid, walletUpdated}`；到账即清余额缓存 |
| GET | `/billing-center/qr?data=<支付链接>&size=240` | 支付二维码（SVG，内容走白名单；不带 `data` 时编码兜底网页） |

## 边界与已知限制

- **余额**：Platform 账号路径需要桌面端已登录；API key 路径读 `DEEPSEEK_API_KEY` 凭据。
  两者都没有时状态条显示 `—`，面板给出原因。
- **二维码是官方支付链接**：下单走的是平台对外的充值接口，金额就是所选金额；代码本身不经手任何款项，也不存支付凭据。
  接口是平台前端在用的那套，属于非公开 API，将来若变更插件会退化成「打开官方充值页」。
- **花费是本地估算**：按日志里的 provider usage 与内置价目表计算，官方账单才是最终口径；
  调价时用 `config.prices` 覆盖即可，不必改代码。
- **实时增量**：会话运行中每轮结算后立刻计入；折叠过的部分按 `time > 折叠到的最后事件时间` 过滤，不会重复。
- **扫描**：首次启动后台全量折叠（56 个会话约 4 秒，每 tick 3 个、间隔 120ms）；之后按 `size + mtime` 增量。
- **节假日清单**：2026 年硬编码；每年 11 月国务院发布次年安排后需要补下一年（`lib/pricing.js`）。
- **胶囊依赖会话标题栏插槽**：`conversation.session.header.utilities` 不存在时（例如别的发行版没这个座位）
  胶囊不出现，状态条与面板照常工作。

## 开发

```sh
# 语法
node --check lib/index.js && node --check client.js && node --check lib/qr.js

# 宿主端自测（峰谷、计费、8 条路由、二维码白名单、峰时闸门、实时事件、本会话）
node tools/test-host.mjs

# 客户端冒烟测试（vm + React 假实现跑三个座位）
node tools/test-client.mjs

# 充值模块单测（三层外壳解析、错误码映射、下单/查单请求形状、token 三条路径）
node tools/test-recharge.mjs

# 真实端到端：走插件自己的路由下单（1 元未支付单）→ 出码 → 查单
node tools/e2e-recharge.mjs

# 二维码与 Python `qrcode` 逐格交叉验证（5 文本 × 8 掩码）
node tools/test-qr.mjs

# 真实 cordis 集成测试（需要先把 cordis 从 app.asar 抽出来，见下）
node tools/test-cordis.mjs

# 与「余额下降观测」交叉校验
node tools/crosscheck.mjs

# 重新生成 lib/qr.js（改了 qrcode.react 版本时才需要）
node tools/build-qr.mjs

# 打包与发布
node tools/pack.mjs                    # 打发布 tarball + shasum/integrity
node tools/make-market.mjs             # 生成市场物料（format 1 索引 + 提交说明）
node tools/verify-market.mjs           # 用宿主的 parseMarketIndex 校验物料
node tools/publish-npm.mjs --dry-run   # 看要 PUT 给 registry 的内容
node tools/publish-npm.mjs             # 真发到 npm（token 失效会明确报 401/404）
node tools/serve-market.mjs            # 本地市场：format 1 索引 + 目录合并 + npm registry 透传代理

# 把本机市场接进 DSH（写 DSHM_REGISTRY_URL / DSHM_NPM_MIRROR + 加开机静默启动项）
powershell -ExecutionPolicy Bypass -File tools/enable-local-market.ps1
powershell -ExecutionPolicy Bypass -File tools/enable-local-market.ps1 -Disable   # 撤销
```

`tools/test-cordis.mjs` 用的是 app.asar 里那份真 cordis 4.0.5。第一次跑之前先抽出来
（路径放在 workspace 的 `.cache` 下，不进包）：

```sh
node tools/asar.mjs "<安装目录>/resources/app.asar" extract \
  node_modules/@deepseek-ai/cordis \
  ../.cache/dsh-billing-center-deps/deps/node_modules/@deepseek-ai/cordis
# cosmokit、@standard-schema/spec 同理（cordis 的依赖）
```

目录说明：

| 路径 | 说明 |
| --- | --- |
| `lib/pricing.js` | 价目表、峰谷判定、金额整数单位 |
| `lib/ledger.js` | 日志折叠（含 fork 去重）、峰时开关判定 |
| `lib/recharge.js` | 平台充值：取 token、下单、查单、金额/通道规整、二维码内容白名单 |
| `lib/qr.js` | 二维码（vendor 的 Nayuki qrcodegen + `qrMatrix()` / `qrSvg()`） |
| `lib/index.js` | 路由、余额、扫描调度、`agent/pre-step` 闸门、生命周期 |
| `client.js` | 浏览器半侧，免构建（`window.__ModuleLoader__.load`） |
| `tools/` | 自测与探测脚本、`asar.mjs`、`build-qr.mjs` |
| `ref/` | 从 app.asar 抽出来的 DSH 官方文档，改代码时对照用（不进发布包） |

`package.json` 的 `files` 只发布 `lib` / `client.js` / `cordis.patch.yml` / `locale` / `icon.svg` / `README.md`。

改完 `client.js` 后刷新一次 GUI 即可（`dsh-client-modules` 按文件元数据派生 rev）；
改 `lib/**` 需要重启宿主。

## 卸载 / 回滚

- 从 profile 的 `cordis.patch.yml` 删掉那段 `- insert: { id: billing-center }`（改动前的备份是
  `cordis.patch.yml.bak-billing-center-*`），再删掉 profile 的 `node_modules/dsh-billing-center` 链接。
- 账本文件 `<DSH_HOME>/.dsh-billing-center.json` 可以直接删除，下次启动重建。

## License

MIT。`lib/qr.js` 里的编码器是 Project Nayuki 的 qrcodegen（MIT，SPDX 保留在文件头）。
