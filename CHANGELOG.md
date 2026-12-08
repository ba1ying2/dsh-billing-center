# Changelog

## 1.3.0

- **充值改成真下单**：走平台 `POST /api/v1/payments`（`x-dsh-auth-token` 鉴权），
  拿到的是官方支付链接 —— 微信 `weixin://wxpay/bizpayurl?…`、支付宝收银台、
  云闪付 `qr.95516.com` —— 面板直接把它画成支付二维码；`POST /api/v1/payments/{id}/capture`
  轮询查单，到账后自动刷新余额。
  上一版「二维码只是充值网页地址、选金额不影响任何东西」的问题由此修掉。
- 新增路由 `POST /billing-center/recharge/order`、`POST /billing-center/recharge/status`。
- `/billing-center/qr` 加内容白名单：只接受支付协议（`weixin://`、`alipays://`）与
  DeepSeek / 支付宝 / 云闪付的官方域名，不再是一个任意字符串的二维码生成器。
- 新增配置 `rechargeMethods`、`rechargeMethod`、`platformOrigin`、`credentialsFile`。
- 金额四舍五入改走 epsilon 补偿，`1.005` 正确进位到 `1.01`。
- 没有平台登录态时不再假装能充：`/recharge` 返回 `canRecharge: false`，面板禁用下单并给出兜底网页。
- **支付宝改走 H5 收银台**（`ALIPAY_WAP` → `alipay.trade.wap.pay`，`product_code=QUICK_WAP_WAY`）：
  二维码是手机扫的，之前用 `ALIPAY`（`page.pay`，电脑网站支付）扫码只会提示「请在电脑上完成支付」。
  微信（`weixin://` 短链）与云闪付（`qr.95516.com`）本来就是扫码形态，不变。
- 二维码旁按通道标注「用微信/支付宝/云闪付扫一扫」（同一个码只能用对应 App 扫）。
- 支付宝链接近千字符、二维码 100+ 模块：默认改 L 级纠错（105 模块，比 M 的 117 稀），
  显示尺寸放大到 232px 并加「放大二维码」按钮（720px 全屏扫）。`/qr` 新增 `level` 参数。
- 充值区常驻一行说明「接口为官方前端同款，如失效请用官方页面」，接口属性与退路都写在用户眼前。

## 1.2.0

- **峰谷限制收敛成一个开关**：`limits.allowPeak`。关掉后峰时（工作日 09:00–12:00、14:00–18:00 北京时间）
  不开新的一轮对话，谷时永远放行；旧的峰时/谷时/每日合计三个金额上限、预警比例、提示/阻断策略全部移除，
  读旧账本时这些字段忽略。判定仍只在一轮的起点（`step === 0`）。
- **会话用量跟着会话走**：新增 `conversation.session.header.utilities` 座位，
  标题栏胶囊显示当前会话花费与 token；状态条与面板同步显示「本会话」；
  `GET /state?session=<id>` 回一行 `current`，没有用量的新会话也回 ¥0。
- **充值一步到位**：面板里选金额即出官方二维码（宿主端 `/billing-center/qr` 现场画 SVG，
  内容为官方充值地址，模板里的 `{amount}` 会替换成所选金额），旁边保留「在浏览器打开」。
- 二维码编码器为 vendor 的 Nayuki qrcodegen（MIT），与 Python `qrcode` 做过 5 文本 × 8 掩码
  共 40 组逐格交叉验证。
- 路由增至 6 条；`/limits` 也接受顶层 `{"allowPeak": false}`。

## 1.0.0

- 首个版本：余额（Platform 账号 / API key 两条路径）、按会话的花费账本
  （折叠 `session.v4.jsonl.zstd` 多帧日志、fork 继承段去重、按峰谷与日期分账）、
  充值入口、峰谷用量限制（金额上限 + 提示/阻断）、底部状态条与详情面板。
- 与「余额下降观测」46 天交叉校验：正常日偏差 ±2% 以内。
