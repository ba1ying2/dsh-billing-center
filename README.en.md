# dsh-billing-center

[中文](README.md) | English

Balance, per-session spend, one-step top-up and a peak-hours switch for DeepSeek Harness — as one plugin.

| What | Where | Source |
| --- | --- | --- |
| **Balance** | bottom status strip + panel | Platform account (`deepseekAccount.getBalance`), falling back to `GET api.deepseek.com/user/balance` |
| **Session spend** | session-header pill + strip + panel | folds the durable logs under `<DSH_HOME>/sessions/**`, priced from the provider's real `usage` |
| **Top-up** | panel: amount + channel → **official payment QR** | `POST /api/v1/payments` on the platform (reusing the DSH login), returning a WeChat/Alipay/UnionPay payment link that the host renders as a QR |
| **Peak switch** | panel: one checkbox | when off, peak hours refuse to start a new turn; off-peak is always allowed |

## UI

Three seats:

- **Session-header pill** (`conversation.session.header.utilities`): `¥2.25 60.9M`. The slot's
  `inject(sessionId)` hands over the session that is actually open, so the number follows the
  conversation you switch to. Click it to open the panel.
- **Bottom strip** (`shell.bottom`, always mounted): `● Now: off-peak | Balance ¥3.27 | Today ¥1.55 | Peak ¥0.42 | Off-peak ¥1.13 | This session ¥2.25 | Refresh | Top up`.
  Turns red with “Peak disabled · new turns blocked” when the gate is closed.
- **Panel** (`shell.overlay`): balance and bonus, today split by peak/off-peak, a **this session**
  card (cost / tokens / calls / input·cache·output), the session spend table (current row
  highlighted, sortable by time or cost, rescan on demand), top-up (amount + channel → payment QR →
  automatic payment polling) and the peak switch.

Polling: 2.5 s with the panel open, 8 s when collapsed, paused while the tab is hidden.

## Install

```sh
dsh plugin --profile desktop add dsh-billing-center
```

The package declares `dsh.bundle.patch`, so installing it also writes the mount row — no manual
`cordis.patch.yml` edit. Restart DSH once afterwards (the host half loads at boot).

## Configuration (all optional)

```yaml
- insert:
    - id: billing-center
      name: dsh-billing-center
      config:
        # fallback page (used when there is no login or an order fails)
        rechargeUrl: https://platform.deepseek.com/top_up
        rechargePresets: [10, 50, 100, 200, 500]
        rechargeMethods: [WECHAT, ALIPAY, CMB_UNIONPAY]   # exposed channels
        rechargeMethod: WECHAT                            # default channel
        platformOrigin: https://platform.deepseek.com     # platform origin
        credentialsFile: <DSH_HOME>/.credentials.yaml     # credential file (rarely changed)
        balanceTtlMs: 30000        # balance cache
        clientVersion: 0.2.1-rc.3  # client version sent to the Platform account API
        locale: zh-CN
        prices:                    # override / extend the price table (CNY per million tokens, [off-peak, peak])
          deepseek-v4-pro:
            hit: [0.15, 0.3]
            miss: [4.5, 9]
            out: [13.5, 27]
```

The ledger lives in `<DSH_HOME>/.dsh-billing-center.json` (peak switch + top-up settings + fold
cache), written atomically.

## How the peak switch works

One field: `limits.allowPeak` (default `true`). When it is `false`, peak hours (weekdays
**09:00–12:00 and 14:00–18:00** Beijing time; weekends and public holidays count as off-peak)
return `{ kind: 'reject' }` from `agent/pre-step`, so that turn never opens a step and `turn/end`
records `blocked`. Off-peak is unaffected. The check runs only at the start of a turn
(`step === 0`), so a running turn is never cut in half.

## Top-up: a real order and an official payment QR

Pick an amount and a channel (WeChat / Alipay / UnionPay), then press "Create payment QR":

1. the host calls the platform's `POST /api/v1/payments` with
   `{ order_info: { payment_method_type, amount, currency: "CNY", request_id }, terminal_type: "WEB" }`;
2. the platform answers with `payment_order_id` and `url` — WeChat gives
   `weixin://wxpay/bizpayurl?pr=…` (short, used as the QR payload), Alipay gives a cashier page,
   UnionPay gives `qr.95516.com`;
3. the panel renders that as a QR code, then polls `POST /api/v1/payments/{id}/capture` every 2.5 s and
   reports "Paid ✓", refreshing the balance as soon as it clears.

Authentication uses **`x-dsh-auth-token`** (the token DSH stores for the platform account). Putting the
same token in `Authorization: Bearer` returns `40003 invalid token` — that slot only accepts web session
tokens, which is the easiest trap here.

The token comes from the host-side `deepseekAccount.getPlatformSession()`, falling back to the `token`
inside the `deepseek-account-platform/default` record of `<DSH_HOME>/.credentials.yaml`. With neither,
`canRecharge` is `false`: the panel disables ordering and only offers the official page.

The QR is an SVG drawn by the host at `/billing-center/qr` using **Nayuki's qrcodegen** (MIT, vendored from
the `qrcode.react@4.2.0` bundle, see `lib/qr.js`). Payloads are whitelisted: payment schemes and the official
DeepSeek / Alipay / UnionPay hosts only.

> The panel keeps one line visible: **same endpoint the official front-end uses; if it stops working, use the official page.**

Channels and what the code does on a phone (**the QR is scanned by a phone**, which decides the endpoint):

| Channel | platform method | returned link | after scanning |
| --- | --- | --- | --- |
| WeChat | `WECHAT` | `weixin://wxpay/bizpayurl?pr=…` (44 chars) | WeChat opens the payment sheet |
| Alipay | `ALIPAY_WAP` | `openapi.alipay.com/…method=alipay.trade.wap.pay` (~990 chars) | H5 cashier that wakes the Alipay app |
| UnionPay | `CMB_UNIONPAY` | `qr.95516.com/…` (~60 chars) | pays with UnionPay |

Alipay must **not** use `ALIPAY` (`page.pay`, the PC website flow): scanning it on a phone only says
"please finish on your computer". Its ~990-char link makes a 100+ module code, so dense codes default to
error-correction L (105 modules), render at 232 px, and get an "Enlarge QR" button that opens 720 px
full-screen; WeChat/UnionPay are short links and stay at 150 px. The caption under the code names the app
to scan with — a code can only be scanned by its own app.

Failures surface the platform's own reasons: invalid amount, daily limit, risk control, identity
verification required (`biz_code` 1/6/7/8).

## Pricing

Built-in table (CNY per million tokens, `[off-peak, peak]`):

| Model | Cache hit | Uncached input | Output |
| --- | --- | --- | --- |
| `deepseek-flash` (incl. `v4-flash`, `chat`) | 0.02 / 0.04 | 1 / 2 | 4 / 8 |
| `deepseek-v4-pro` (incl. `pro`, `reasoner`) | 0.15 / 0.3 | 4.5 / 9 | 13.5 / 27 |

All money is accumulated as integer units of 1e-8 CNY, never as floating-point sums.

### Fork de-duplication

DSH copies the parent's whole history into a child (fork) session log. Summing every log naively
counts the same usage twice — measured at exactly 2.00× on some days. Attribution rule:

- header `isSeeded !== true` ⇒ the session pays for its own history, everything counts;
- header `isSeeded === true` ⇒ only events with `time >= createdAt` count (its own work after the
  fork); the earlier copied segment is kept as `inherited`, shown in the panel, excluded from
  today's total.

The `end-seed` seq cannot be used as a boundary: the parent appends one marker per fork and the
child inherits the whole chain, so neither min nor max is the real fork point.

Cross-checked against the observed balance decrease over 46 days on this machine: normally within
±2%; the low days are sessions whose logs were deleted (under-count, never over-count).

## Routes

| Method | Path | Notes |
| --- | --- | --- |
| GET / POST | `/billing-center/state?session=<id>` | summary; with `session` also returns `current` (zeros for a session without usage); POST forces a balance refresh |
| POST | `/billing-center/refresh` | force balance refresh + full rescan |
| POST | `/billing-center/rescan` | rescan logs, `{"mode":"all"}` for a full pass |
| POST | `/billing-center/limits` | `{"limits":{"allowPeak":false}}` or top-level `{"allowPeak":false}`; also stores `{"recharge":{...}}` |
| GET | `/billing-center/recharge` | presets, channels, default channel, `canRecharge`, fallback page |
| POST | `/billing-center/recharge/order` | create an order, `{"amount":50,"method":"WECHAT"}` → `{orderId, url, amount, method}` |
| POST | `/billing-center/recharge/status` | poll an order, `{"orderId":"…"}` → `{status, paid, walletUpdated}` |
| GET | `/billing-center/recharge?amount=50` | presets with a resolved fallback page (legacy shape) | top-up URL (`{amount}` already substituted) and presets |
| GET | `/billing-center/qr?data=<payment link>&size=240` | payment QR as SVG (whitelisted payloads; without `data` it encodes the fallback page) |

Every route goes through the host's own `connection.requestRejection` admission.

## Known limits

- **Balance**: the Platform path needs a signed-in desktop app; the API-key path reads the
  `DEEPSEEK_API_KEY` credential. With neither, the strip shows `—` and the panel explains why.
- **The QR is an official payment link**: no payment is proxied and no order is created — DeepSeek has no
  frontend itself uses, with the amount you picked. The plugin never touches money and never stores
  payment credentials. That endpoint is not a documented public API; if it changes, the plugin degrades
  to "open the official page".
- **Spend is a local estimate**: priced from logged provider usage and the built-in table; the
  official invoice is authoritative. Override `config.prices` when prices change.
- **Holiday list** is hard-coded for 2026 in `lib/pricing.js`; extend it when the next year's
  schedule is published.
- **The header pill needs `conversation.session.header.utilities`**; without that seat the pill is
  absent and the strip/panel keep working.

## Development

```sh
node --check lib/index.js && node --check client.js && node --check lib/qr.js

node tools/test-host.mjs      # peak math, pricing, 8 routes, QR whitelist, peak gate, live events, current session
node tools/test-client.mjs    # three seats rendered under a fake React in a vm sandbox
node tools/test-qr.mjs        node tools/test-recharge.mjs  # envelope parsing, error codes, order/capture shapes, token resolution
node tools/e2e-recharge.mjs   # real order (1 CNY, unpaid) through the plugin routes → QR → capture
# module-for-module cross-check against Python `qrcode`
node tools/test-cordis.mjs    # mounts under the real cordis 4.0.5 from app.asar
node tools/crosscheck.mjs     # daily totals vs the observed balance decrease
node tools/pack.mjs           # release tarball + shasum/integrity
node tools/make-market.mjs    # market index (format 1) + submission material
node tools/verify-market.mjs  # validates the index with the host's own parseMarketIndex
node tools/publish-npm.mjs --dry-run   # inspect the registry payload
node tools/publish-npm.mjs             # publish to npm (401/404 means the token is dead)
node tools/serve-market.mjs            # local market: format-1 index, merged catalog, npm registry proxy

# wire the local market into DSH (sets DSHM_REGISTRY_URL / DSHM_NPM_MIRROR + a silent startup entry)
powershell -ExecutionPolicy Bypass -File tools/enable-local-market.ps1
powershell -ExecutionPolicy Bypass -File tools/enable-local-market.ps1 -Disable   # roll back
```

`tools/test-cordis.mjs` and `tools/verify-market.mjs` use packages that only exist inside
`app.asar`; extract them first with `tools/asar.mjs` (see the Chinese README for the exact paths).

## License

MIT. The QR generator embedded in `lib/qr.js` is Project Nayuki's qrcodegen (MIT).
