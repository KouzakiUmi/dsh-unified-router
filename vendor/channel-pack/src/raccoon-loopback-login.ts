/**
 * Raccoon 官方**回环（loopback）授权码登录链路**。
 *
 * ## 依据（app.asar，官方桌面端 1.2.7）
 *
 * 官方桌面端有两条登录链路：
 *
 * | 链路 | 回调 | 宿主进程能否接收 |
 * |---|---|---|
 * | 自定义协议 | `office-raccoon://auth/callback?code=` | ❌ 需注册系统协议处理器 |
 * | **本机回环** | `http://127.0.0.1:<port>/auth/callback?code=&state=` | ✅ 直接监听 |
 *
 * 回环形态由三个文件拼成：
 *
 * - `build/shared/client/web-login.js`：授权页 URL = `/authorize`
 *   + `login_source=desktop` + `appname=${brand.name.zh}客户端`
 *   （brand 默认 `商汤小浣熊`，见 `raccoon-product.ts` 的 `authorization` 注释）；
 * - `build/electron/main/client/account/webLogin.js`：拿到 receiver 后追加
 *   `desktop_callback=loopback` + `redirect=http://127.0.0.1:<port>/auth/callback`
 *   + `state=<64 hex>`；
 * - `build/electron/main/client/account/webLoginLoopback.js`：回环接收端，
 *   **校验非常严格**（host / 来源 / state 逐一核对），本文件逐项照抄。
 *
 * ## 状态码语义（照抄官方 receiver）
 *
 * | 状态码 | 场景 |
 * |---|---|
 * | 403 | 基础校验不过（方法、host、来源、sec-fetch-dest、url 形态） |
 * | 400 | 回调参数非法（路径、state/code 缺失或重复、多余查询参数、code 含控制字符） |
 * | 409 | 同一个 code 第二次回调（已被消费） |
 * | 200 | 兑换成功 |
 * | 502 | 兑换失败（上游拒绝或网络失败） |
 *
 * ⚠️ 403/400 **不产生**结算 —— 攻击形态不是「登录失败」，流程继续等待真正的回调；
 * 只有拿到合法 code 且兑换完成（成功或失败）才结算 result。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { Socket } from 'node:net'
import { type RaccoonCredential } from './raccoon.js'
import { exchangeRaccoonAuthorizationCode } from './raccoon-oauth.js'
import { RACCOON, type RaccoonProduct } from './raccoon-product.js'

/** 回环登录整体超时（毫秒）：照抄官方 receiver 默认 300_000。 */
export const RACCOON_LOOPBACK_TIMEOUT_MS = 300_000

/** 回环回调路径。 */
export const RACCOON_LOOPBACK_CALLBACK_PATH = '/auth/callback'

/** `state` 的形态：64 位小写 hex（`randomBytes(32).toString('hex')`）。 */
const STATE_PATTERN = /^[a-f0-9]{64}$/u

/** `code` 不得含控制字符（官方 receiver 同口径：`/[\x00-\x1f\x7f]/`）。 */
const CONTROL_CHARS = /[\x00-\x1f\x7f]/u

/** 查询参数只允许这两个键（官方 receiver 逐键核对，多余即拒）。 */
const ALLOWED_QUERY_KEYS = new Set(['code', 'state', 'error'])

/** 路径与 code 的长度上限（官方 receiver 同口径）。 */
const MAX_URL_LENGTH = 8192
const MAX_CODE_LENGTH = 4096

/** 授权源：`Origin` 头若存在必须等于它（官方 receiver 的 `authorizationOrigin`）。 */
const AUTHORIZATION_ORIGIN = 'https://xiaohuanxiong.com'

/**
 * 生成回环登录的 `state`（64 位小写 hex）。
 *
 * 依据官方 `webLoginLoopback.js`：`randomBytes(32).toString('hex')`。
 */
export function generateRaccoonLoopbackState(): string {
  return randomBytes(32).toString('hex')
}

/**
 * 构造授权页 URL（回环模式）。
 *
 * 参数全集（先两个固定参数，再三个回环参数，与官方客户端同序）：
 * `login_source=desktop` / `appname=商汤小浣熊客户端` /
 * `desktop_callback=loopback` / `redirect=<回环地址>` / `state=<64 hex>`。
 *
 * ⚠️ `redirect` 与 `state` 必须来自同一个 receiver：拿别的流程的 state
 * 配这个流程的 redirect 会被 `timingSafeEqual` 比对拒掉。
 */
export function buildRaccoonAuthorizationUrl(
  product: RaccoonProduct,
  options: { redirect: string; state: string; language?: 'zh' | 'en' },
): string {
  const url = new URL(product.authorization.authorizePath, product.apiBase)
  // ⚠️ language 目前只有 zh 有实锤值（`brand.name.zh` + 「客户端」）。
  // en 形态（官方英文版 brand）没有实测依据，不猜 —— 先不接。
  void options.language
  url.search = new URLSearchParams({
    login_source: product.authorization.loginSource,
    appname: product.authorization.appName,
  }).toString()
  url.searchParams.set('desktop_callback', 'loopback')
  url.searchParams.set('redirect', options.redirect)
  url.searchParams.set('state', options.state)
  return url.toString()
}

/**
 * 官方 `desktopLoginUrl` 对 base 的合法性校验：**https、无端口、hostname 是
 * `xiaohuanxiong.com` 或其子域**。
 *
 * 本插件的 `apiBase` 是常量（天然满足），保留校验入口是因为官方自己就有
 * `allowLoopbackForDevelopment` 参数 —— 将来若允许按环境换 base，这个闸
 * 必须仍成立，否则授权页可能被打到钓鱼域，用户在假页面完成授权后
 * code 照样回到真回调（流程看起来一切正常）。
 */
export function isRaccoonAuthorizationBaseAllowed(base: string): boolean {
  let url: URL
  try {
    url = new URL(base)
  } catch {
    return false
  }
  if (url.protocol !== 'https:') return false
  if (url.port.length > 0) return false
  const host = url.hostname
  return host === 'xiaohuanxiong.com' || host.endsWith('.xiaohuanxiong.com')
}

/** 一次回环登录流程的句柄（与扫码流程的 `StartedRaccoonLoginFlow` 同形状）。 */
export interface StartedRaccoonLoopbackLogin {
  /** 打开给用户的授权页 URL（**外部** xiaohuanxiong.com，不是本机地址）。 */
  loginUrl: string
  /** 登录结果（凭据）。 */
  result: Promise<RaccoonCredential>
  /** 主动关闭回环服务器。 */
  close: () => Promise<void>
  /** 回环监听端口（诊断用）。 */
  port: number
}

/** `startRaccoonLoopbackLogin` 的选项。 */
export interface RaccoonLoopbackLoginOptions {
  product?: RaccoonProduct
  /** 注入的 fetch（测试用）。 */
  fetcher?: typeof fetch
  /** 超时（毫秒）；默认 {@link RACCOON_LOOPBACK_TIMEOUT_MS}。 */
  timeoutMs?: number
  /**
   * 拉起外部浏览器的回调（可选）。
   *
   * 为什么走回调而不是内部直接拉：宿主环境差异大（proot / 容器 / 无桌面），
   * 「怎么打开浏览器」是宿主自己的事（见 `lib/browser-login.js` 的两种形态）。
   * 不传时由调用方拿着 `loginUrl` 自行处理（界面 `window.open` 或手动复制）。
   */
  openBrowser?: (loginUrl: string) => void | Promise<void>
  /** 外部取消信号（可选）：abort 即按取消结算并收尾。 */
  signal?: AbortSignal
}

/** 响应头全集（照抄官方 receiver；每个响应都带，含错误响应）。 */
const RESPONSE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  Connection: 'close',
}

/** 写出一个完整 HTML 响应。 */
function writeHtml(response: ServerResponse, status: number, title: string, body: string): void {
  response.writeHead(status, RESPONSE_HEADERS)
  response.end(
    `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title></head>`
    + `<body style="font-family:sans-serif;text-align:center;padding-top:4em">${body}</body></html>`,
  )
}

/** 回调解析结果。 */
export interface ParsedLoopbackCallback {
  /** 是否落在回调路径上（不是则与登录无关，按 403 处理、不结算）。 */
  isCallback: boolean
  /** 参数层面的非法原因（为空 = 参数合法）。 */
  invalidReason?: string
  /** 合法时的授权码。 */
  code?: string
  /** 合法时的 state。 */
  state?: string
  /** 授权页明确拒绝；state 匹配后立即失败。 */
  error?: string
}

/**
 * 解析回环回调 URL（照抄官方 `parseCallback`）。
 *
 * 规则（逐条对应官方实现）：
 * - 必须以 `/auth/callback?` 开头，长度 ≤ 8192；
 * - `url.origin === 'http://' + authority`、`pathname === '/auth/callback'`、无 hash；
 * - 查询参数**只允许** `code` 与 `state`；
 * - 两者各只能出现**一次**；
 * - `state` 匹配 `/^[a-f0-9]{64}$/`；
 * - `code` 去空白后非空、≤ 4096、不含控制字符。
 *
 * 导出以便单测直接覆盖解析表（不经网络）。
 */
export function parseRaccoonLoopbackCallback(requestUrl: string, authority: string): ParsedLoopbackCallback {
  if (!requestUrl.startsWith(`${RACCOON_LOOPBACK_CALLBACK_PATH}?`) || requestUrl.length > MAX_URL_LENGTH) {
    return { isCallback: false }
  }
  let url: URL
  try {
    url = new URL(requestUrl, `http://${authority}`)
  } catch {
    return { isCallback: true, invalidReason: '回调 URL 无法解析' }
  }
  const port = authority.slice(authority.indexOf(':') + 1)
  const loopbackOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`])
  if (!loopbackOrigins.has(url.origin) || url.pathname !== RACCOON_LOOPBACK_CALLBACK_PATH || url.hash.length > 0) {
    return { isCallback: true, invalidReason: '回调 URL 形态非法' }
  }
  const params = url.searchParams
  for (const key of params.keys()) {
    if (!ALLOWED_QUERY_KEYS.has(key)) {
      return { isCallback: true, invalidReason: `出现不允许的查询参数：${key}` }
    }
  }
  // ⚠️ getAll 长度判定必须先于取值：重复参数是攻击形态（参数污染），
  // 不能「取第一个」放行 —— 两个 state 一真一假时会骗过单值比对。
  const states = params.getAll('state')
  const codes = params.getAll('code')
  if (states.length !== 1) {
    return { isCallback: true, invalidReason: 'state 与 code 必须各出现且仅出现一次' }
  }
  const state = states[0] ?? ''
  if (!STATE_PATTERN.test(state)) {
    return { isCallback: true, invalidReason: 'state 形态非法' }
  }
  const errors = params.getAll('error')
  if (errors.length > 0) {
    if (errors.length !== 1 || codes.length !== 0) {
      return { isCallback: true, invalidReason: 'error 与 code 不能同时出现或重复' }
    }
    return { isCallback: true, state, error: errors[0] ?? 'authorization_failed' }
  }
  if (codes.length !== 1) {
    return { isCallback: true, invalidReason: 'state 与 code 必须各出现且仅出现一次' }
  }
  const code = (codes[0] ?? '').trim()
  if (code.length === 0 || code.length > MAX_CODE_LENGTH || CONTROL_CHARS.test(code)) {
    return { isCallback: true, invalidReason: 'code 缺失、过长或含控制字符' }
  }
  return { isCallback: true, code, state }
}

/**
 * state 常量时间比对。
 *
 * ⚠️ `timingSafeEqual` 在两边**长度不等**时会抛 TypeError —— 回调里的
 * state 已过 `/^[a-f0-9]{64}$/`（长度必然 64），但那是对**入参**的约束；
 * 这层比对本身是安全语义，不能因为「前面拦过」就假设永远走不到，
 * 长度不等走安全路径返回 false（不崩）。
 *
 * 导出以便单测直接覆盖该路径。
 */
export function raccoonLoopbackStateMatches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * 启动回环授权码登录流程。
 *
 * 起 `127.0.0.1` 随机端口的 HTTP 服务，返回 `{ loginUrl, result, close }` ——
 * 与扫码流程（`raccoon-login-page.ts`）同形状，调用方可按同一契约消费。
 * 拿到合法 code 后用 {@link exchangeRaccoonAuthorizationCode} 兑换凭据。
 */
export async function startRaccoonLoopbackLogin(
  options: RaccoonLoopbackLoginOptions = {},
): Promise<StartedRaccoonLoopbackLogin> {
  const product = options.product ?? RACCOON
  const fetcher = options.fetcher ?? fetch
  const timeoutMs = options.timeoutMs ?? RACCOON_LOOPBACK_TIMEOUT_MS

  if (!isRaccoonAuthorizationBaseAllowed(product.apiBase)) {
    throw new Error(`raccoon: 授权 base 不合法（必须 https、无端口、xiaohuanxiong.com 域）：${product.apiBase}`)
  }

  const state = generateRaccoonLoopbackState()

  let resolveResult!: (value: RaccoonCredential) => void
  let rejectResult!: (reason: unknown) => void
  const result = new Promise<RaccoonCredential>((resolve, reject) => {
    resolveResult = resolve
    rejectResult = reject
  })
  // 先挂空处理器：这个 promise 可能在被消费前就 reject（超时/主动关闭/取消）。
  result.catch(() => {})

  let settled = false
  const settleOk = (value: RaccoonCredential): void => {
    if (settled) return
    settled = true
    resolveResult(value)
  }
  const settleErr = (error: unknown): void => {
    if (settled) return
    settled = true
    rejectResult(error)
  }

  // 一次性消费标记：收到合法 code 立即置位（官方 receiver 同口径）。
  // 授权码是一次性凭证，重复到达多半是中继/重试/攻击 —— 绝不二次兑换
  //（二次兑换会白白消耗上游配额，且「已消费」错误可能把已成功覆盖成失败）。
  let consumed = false

  // 追踪活动 socket：`Connection: close` 下多数连接会自然终结，
  // 但 close() 必须确定性收尾 —— 显式销毁残留 socket，避免
  // server.close 的回调永不触发导致 close() 悬挂。
  const sockets = new Set<Socket>()

  // authority 在 listen 完成后才有值；请求只可能发生在 listen 之后，
  // 故这里用可变占位 + 调用时读取（不用模块级共享 —— 并发登录会串）。
  let authority = ''

  const server = createServer((request, response) => {
    void handleLoopbackRequest(request, response, authority).catch(() => {
      // 处理器内部自己兜底响应；这里是最后的保险（响应可能已发出，忽略）。
    })
  })

  // 服务端参数照抄官方 receiver：连接数、两级超时、socket 兜底销毁。
  // headersTimeout/requestTimeout 防慢速攻击拖死监听；setTimeout 兜底清僵尸连接。
  server.maxConnections = 8
  server.headersTimeout = 5_000
  server.requestTimeout = 10_000
  server.setTimeout(20_000, (socket) => {
    socket.destroy()
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => {
      sockets.delete(socket)
    })
  })

  const port = await listenOnRandomPort(server)
  authority = `127.0.0.1:${port}`

  // ⚠️ redirect 必须用 `127.0.0.1`，**不能用 localhost**（2026-12-14 上游收紧）：
  // 官网授权页对 `desktop_callback=loopback` 的 redirect 做严格正则校验
  // `^http://127\.0\.0\.1:[1-9][0-9]{3,4}/auth/callback$`，localhost 直接被拒
  // （页面报「授权链接无效」）。官方桌面端一直用 127.0.0.1，故照抄它。
  // 0.9.9 曾为「部分手机浏览器只放行 localhost 回环导航」改用 localhost —— 那条
  // 路现在被上游堵死；手机改走转接登录（无头浏览器在 proot 内直达 127.0.0.1，
  // 见 lib/raccoon-relay-login.js），不再依赖系统浏览器的回环导航。
  // 接收器仍同时接受 `127.0.0.1:<port>` 与 `localhost:<port>` 两个 Host（见下）。
  const redirect = `http://127.0.0.1:${port}${RACCOON_LOOPBACK_CALLBACK_PATH}`
  const loginUrl = buildRaccoonAuthorizationUrl(product, { redirect, state })

  /**
   * 处理一次回环请求（基础校验 + 回调解析 + 兑换编排）。
   *
   * 基础校验（任一不过 → 403，不结算）：
   * - 只接受 `GET`；
   * - `Host` 头必须**等于** authority（防 DNS 重绑定打到本服务）；
   * - 来源必须就是 `127.0.0.1`；
   * - `Origin` 若存在必须等于授权源；
   * - `Sec-Fetch-Dest` 若存在必须是 `document`（只接受顶层导航，拒嵌入/XHR）；
   * - `request.url` 以 `/` 开头、不以 `//` 开头、长度 ≤ 8192。
   */
  async function handleLoopbackRequest(
    request: IncomingMessage,
    response: ServerResponse,
    expectedAuthority: string,
  ): Promise<void> {
    const forbidden = (): void => {
      writeHtml(response, 403, 'Raccoon 登录', '<p>请求校验未通过。</p>')
    }

    if (request.method !== 'GET') return forbidden()
    // 防 DNS 重绑定：只接受两个回环 Host —— redirect 用的 `localhost:<port>`
    // 与监听地址 `127.0.0.1:<port>`。其它任何 host（其它端口、`*.nip.io` 等）一律拒绝。
    const loopbackHosts = new Set([expectedAuthority, `localhost:${expectedAuthority.slice(expectedAuthority.indexOf(':') + 1)}`])
    if (typeof request.headers.host !== 'string' || !loopbackHosts.has(request.headers.host)) return forbidden()
    if (request.socket.remoteAddress !== '127.0.0.1') return forbidden()
    const origin = request.headers.origin
    if (origin !== undefined && origin !== AUTHORIZATION_ORIGIN) return forbidden()
    const fetchDest = request.headers['sec-fetch-dest']
    if (fetchDest !== undefined && fetchDest !== 'document') return forbidden()

    const requestUrl = request.url ?? ''
    if (!requestUrl.startsWith('/') || requestUrl.startsWith('//') || requestUrl.length > MAX_URL_LENGTH) {
      return forbidden()
    }

    const parsed = parseRaccoonLoopbackCallback(requestUrl, expectedAuthority)
    if (!parsed.isCallback) {
      // 非回调路径（favicon、探测流量等）：403 且不结算 —— 流程继续等真回调。
      return forbidden()
    }
    if (parsed.invalidReason !== undefined) {
      writeHtml(response, 400, 'Raccoon 登录', '<p>回调参数非法，请回到应用重新发起登录。</p>')
      return
    }
    // state 常量时间比对（长度不等走安全路径返回 false，不崩）。
    if (!raccoonLoopbackStateMatches(state, parsed.state ?? '')) {
      writeHtml(response, 400, 'Raccoon 登录', '<p>登录状态校验失败，请回到应用重新发起登录。</p>')
      return
    }

    if (parsed.error !== undefined) {
      writeHtml(response, 400, 'Raccoon 登录', '<p>登录未获授权，请回到应用重新登录。</p>')
      settleErr(new Error('raccoon: 授权被拒绝，请重新登录'))
      return
    }

    // 合法回调：一次性消费。⚠️ 先消费再兑换 —— 兑换是异步的，
    // 并发到达的第二个相同回调必须在兑换完成前就被 409 挡掉。
    if (consumed) {
      writeHtml(response, 409, 'Raccoon 登录', '<p>该授权码已被使用。</p>')
      return
    }
    consumed = true

    try {
      const credential = await exchangeRaccoonAuthorizationCode(product, parsed.code ?? '', fetcher)
      writeHtml(response, 200, 'Raccoon 登录', '<p>登录成功，可以关闭此页面并回到应用。</p>')
      settleOk(credential)
    } catch (error) {
      writeHtml(response, 502, 'Raccoon 登录', '<p>授权码兑换失败，请回到应用重新发起登录。</p>')
      settleErr(error)
    }
  }

  let closed = false
  const closeServer = (): Promise<void> => {
    return new Promise<void>((resolve) => {
      server.close(() => resolve())
      for (const socket of sockets) socket.destroy()
    })
  }
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    settleErr(new Error('raccoon: 登录流程已关闭'))
    await closeServer()
  }

  const timer = setTimeout(() => {
    settleErr(new Error(`raccoon: 登录超时（${Math.round(timeoutMs / 1000)} 秒内未完成授权）`))
  }, timeoutMs)
  timer.unref?.()

  // 外部取消信号：abort 即按「流程取消」结算。
  const onAbort = (): void => {
    settleErr(new Error('raccoon: 登录流程已取消'))
  }
  if (options.signal !== undefined) {
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })
  }

  // 结果落定即关服务器（含超时、失败与取消路径）。
  void result
    .catch(() => {})
    .finally(() => {
      clearTimeout(timer)
      if (options.signal !== undefined) options.signal.removeEventListener('abort', onAbort)
      if (!closed) {
        closed = true
        void closeServer()
      }
    })

  // 拉起浏览器是**尽力而为**的一步：失败静默 —— 用户仍可手动复制 loginUrl。
  if (options.openBrowser !== undefined) {
    void Promise.resolve(options.openBrowser(loginUrl)).catch(() => {})
  }

  return { loginUrl, result, close, port }
}

/**
 * 在 `127.0.0.1` 的随机空闲端口上启动服务器。
 *
 * 绑 `127.0.0.1` 而非 `0.0.0.0`：回调只可能来自本机浏览器，不对外暴露。
 */
function listenOnRandomPort(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      if (port === 0) {
        reject(new Error('raccoon: 回环登录服务器未能获得端口'))
        return
      }
      resolve(port)
    })
  })
}
