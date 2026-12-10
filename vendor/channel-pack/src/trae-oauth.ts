/**
 * TRAE 登录流程：AuthCode 换 Token + 用户信息查询。
 *
 * 与 LobsterAI 同样采用**本地回调**方式——TRAR 强制回调 `127.0.0.1`，
 * 浏览器与服务器无需同机（回调链接可粘贴到浏览器所在机器执行授权）。
 *
 * ## 回调端口策略
 *
 * TRAE 登录页 `https://www.trae.cn/authorization` 强制回调
 * `http://127.0.0.1:18080/authorize`（端口固定 18080，对齐 Go 端默认）。
 *
 * ## 两步式模式
 *
 * 与 `lobsterai-oauth.ts` 的 `startLobsteraiLoginFlow` 同款模式：
 * - `startTraeLoginFlow`：起回调服务器并立即返回 `loginUrl`，由调用方先打开窗口；
 * - `runTraeLoginFlow`：阻塞式，等待回调完成后再返回（供 CLI / E2E 使用）。
 * - `exchangeTraeCallback`：纯函数，用回调解出的凭证直接换凭据（供两步式回调服务器使用）。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { release as osRelease } from 'node:os'
import { credentialExpiresAtMs } from './credential-expiry.js'
import {
  TRAE_LOGIN_TIMEOUT_MS,
  TRAE_REQUEST_TIMEOUT_MS,
  TRAE_USER_INFO_PATH,
  buildTraeCredential,
  generateDeviceId,
  generateMachineId,
  parseTraeUserInfoResponse,
  traeOAuthHeaders,
  type TraeCredential,
  type TraeExchangeResult,
  type TraeUserInfoResult,
} from './trae.js'
import {
  buildTraeDeviceInfo,
  generateTraeDeviceKeyPair,
  generateTraePkce,
  type TraeDeviceInfo,
  type TraeDeviceKeyPair,
} from './trae-device.js'
import { exchangeTraeAuthorizationCode, exchangeTraeRefreshToken } from './trae-exchange.js'
import { TRAE, type TraeProduct } from './trae-product.js'

/** 回调端口：TRAE 默认 18080（被占用时自动回退随机端口，见 `listenWithFallback`）。 */
const TRAE_CALLBACK_PORT = 18080

/**
 * 登录流程选项。
 */
export interface TraeLoginFlowOptions {
  /** 可选的 fetch 实现（测试用）。 */
  fetcher?: typeof fetch
  /** 自定义回调端口（默认 18080）。 */
  callbackPort?: number
  /** 阻塞式入口监听成功后将登录页交给宿主打开；两步式入口直接返回 loginUrl。 */
  onLoginUrl?: (url: string) => void | Promise<void>
}

/** 登录流程的结果。 */
export interface TraeLoginFlowResult {
  /** 可持久化的凭据 JSON 字符串。 */
  access: string
  /** 凭据过期的毫秒时间戳（无法解析时为 0）。 */
  expires: number
  /** 打开的登录 URL。 */
  loginUrl: string
  /** 凭据是否携带 refresh_token。 */
  refreshable: boolean
}

/**
 * 由 machineId + deviceId 派生稳定的 `login_trace_id`（hex16）。
 *
 * 对齐 Go 端 `machineTraceID`（`callback.go:55-63`）：取拼接串的**尾部 16 字符**。
 * 作用是让回调能被关联回本次登录的 pending（TRAE 回调不保证回传
 * machine_id/device_id，但会回传 login_trace_id）。
 */
export function machineTraceId(machineId: string, deviceId: string): string {
  const joined = machineId + deviceId
  return joined.length >= 16
    ? joined.slice(-16)
    : joined.padStart(16, '0')
}

/**
 * 构建 TRAE 登录 URL。
 *
 * 对齐 `login.sh:47-72` / Go 端 `BuildLoginURL`（`callback.go:28-51`）的
 * **完整 17 参数集**。
 *
 * ## ⚠️ 为什么参数一个都不能少（真实缺陷）
 *
 * 早期实现只发了 `client_id` / `machine_id` / `device_id` / `callback_url`
 * / `redirect_uri` 五个参数 —— 与真实协议**完全不匹配**：
 *
 * 1. **回调地址的参数名是 `auth_callback_url`**，不是 `callback_url`
 *    （也没有 `redirect_uri`）。名字错了，TRAE 拿不到回调地址，
 *    登录页会**永远停在授权中**，既不跳转也不回传任何东西。
 * 2. `auth_from` / `login_channel` / `auth_type` / `redirect` 决定走哪条
 *    授权通道；缺失时授权流程不会走到本地回传分支。
 * 3. `login_trace_id` 是回调**反查 pending** 的唯一凭据。
 * 4. `x_*` 系列是客户端形态伪装（设备/应用信息），缺席可能被风控拦截。
 *
 * 用户症状即为「网页一直停在认证中的界面」。
 */
export function buildTraeLoginURL(
  product: TraeProduct,
  machineId: string,
  deviceId: string,
  callbackUrl: string,
  codeChallenge?: string,
): string {
  const params = new URLSearchParams({
    login_version: '1',
    auth_from: 'trae',
    login_channel: 'native_ide',
    plugin_version: product.pluginVersion,
    auth_type: 'local',
    client_id: product.clientId,
    redirect: '0',
    login_trace_id: machineTraceId(machineId, deviceId),
    // ⚠️ 参数名必须是 auth_callback_url（见函数注释）。
    auth_callback_url: callbackUrl,
    machine_id: machineId,
    device_id: deviceId,
    x_device_id: deviceId,
    x_machine_id: machineId,
    x_device_brand: product.deviceBrand || 'PC',
    x_device_type: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform,
    x_os_version: product.osVersion || (process.platform === 'win32' ? `Windows ${osRelease()}` : osRelease()),
    x_app_version: product.ideVersion,
    x_app_type: 'stable',
    loginScope: 'toc',
    channel_name: 'common',
  })
  if (codeChallenge !== undefined && codeChallenge.length > 0) {
    params.set('code_challenge', codeChallenge)
    params.set('code_challenge_method', 'S256')
  }
  return `${product.consoleHost}/authorization?${params.toString()}`
}

/**
 * TRAE 登录回调解出的原始凭证。
 *
 * 对齐 Go 端 `CallbackInfo`（`callback.go:66-73`）与 `login.sh:153-166`。
 */
export interface TraeCallbackInfo {
  /** 优先取 query.refreshToken；缺失时回退 userJwt.RefreshToken。 */
  refreshToken: string
  /** 无 refreshToken 时的兜底 access token（userJwt.Token）。 */
  accessToken: string
  uid: string
  nickname: string
  /** ⚠️ 回调里字段名是 **TenantID**（不是 EnterpriseID）。 */
  enterpriseId: string
  /**
   * **PKCE 新流程**携带的授权码（`code` / `authCode` / `authCodeInfo.AuthCode`）。
   *
   * ## 为什么需要它（对齐 `Trae2api-cn/src/main.py:478-484`）
   *
   * TRAE 授权页实际会走**两套并列的流程**：
   *
   * 1. **新流程**（`code_challenge` / PKCE）：回调带 `authCodeInfo` / `code`；
   * 2. **老流程**（`refreshToken`）：回调**直接回传 token**（部分授权页仍走这条）。
   *
   * 早期实现只认第 2 条，并把「没有 refreshToken」一律判为**无效回调** ——
   * 一旦上游切到 PKCE 流程，合法回调会被误判为失败，症状与「一直认证中」
   * 一模一样（因为失败路径当时不会落定结果 Promise）。
   *
   * 本字段用于识别 PKCE 形态；调用方用登录时保存的 code_verifier 调新
   * ExchangeToken。没有 verifier 时会明确报错，而不是误报“缺少 refreshToken”。
   */
  authCode?: string
  /** 已有授权协议的回传关联值；旧直传票没有 PKCE，必须与发起登录的值一致。 */
  loginTraceId?: string
}

/**
 * `parseTraeCallback` 的详细结果。
 *
 * 除了「解出了什么」，还回答「**为什么没解出来**」—— 回调服务器需要把原因
 * 写进 HTTP 响应与日志，否则用户只看到一句含糊的
 * `missing refreshToken / userJwt.Token`，无法区分「上游换了流程」与「参数名变了」。
 */
export type TraeCallbackParseResult =
  | { ok: true; info: TraeCallbackInfo }
  | { ok: false; reason: string; authCodeFlow: boolean }

/**
 * 解析回调里 URL 编码的 JSON 参数（`userInfo` / `userJwt`）。
 *
 * 对齐 Go 端 `parseJSONParam`（`callback.go:77-92`）与 `login.sh:122-133`：
 * `URLSearchParams` 已解一层 percent-encoding，但 TRAE 的 `userInfo` 中文
 * 存在**双重编码**（实测昵称乱码 `Óû§8847309959`），故再容错解一层。
 */
function parseJsonParam(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null || raw.length === 0) return undefined
  const candidates = [raw]
  try {
    const unescaped = decodeURIComponent(raw)
    if (unescaped !== raw) candidates.push(unescaped)
  } catch { /* 非法编码：只用原串 */ }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch { /* 试下一个 */ }
  }
  return undefined
}

/** 从 JSON 对象读字符串（兼容数字）。 */
function jsonString(source: Record<string, unknown> | undefined, key: string): string {
  if (source === undefined) return ''
  const value = source[key]
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/**
 * 修复回调 `userInfo.ScreenName` 的**双重编码乱码**。
 *
 * 对齐 `login.sh:135-150` 的 `fix_mojibake`：TRAE 回调的中文昵称会被错误地
 * 按 latin-1/cp1252 解读一次，实测得到 `Óû§8847309959` 这类乱码。
 * 尝试回转编码；无法修复且**不含任何 CJK 字符**时，回退为「用户+uid末4位」。
 */
export function fixNicknameMojibake(raw: string, uid: string): string {
  if (raw.length === 0) return raw
  // 只尝试 latin1：Node 的 Buffer 没有 cp1252 编码名（`Buffer.from(s,'cp1252')` 抛
  // ERR_UNKNOWN_ENCODING）。latin1 已覆盖实测的乱码形态。
  for (const encoding of ['latin1'] as const) {
    try {
      const fixed = Buffer.from(raw, encoding).toString('utf8')
      if (fixed.length > 0 && !fixed.includes('\uFFFD')
        && [...fixed].every((ch) => ch.charCodeAt(0) >= 32)) {
        return fixed
      }
    } catch { /* 解码失败：走下面的兜底 */ }
  }
  // 无 CJK → 判定为乱码，回退到可读占位（防止把乱码写进凭据）。
  if (!/[\u4e00-\u9fff]/.test(raw)) return `用户${uid.slice(-4)}`
  return raw
}

/**
 * 解析 TRAE 登录回调 URL，提取凭证字段。
 *
 * ## ⚠️ 回调**没有** `code` 参数（真实缺陷的根因）
 *
 * 真实回调形如（`login.sh:117` 注释、`callback.go:117`）：
 * ```
 * http://127.0.0.1:18080/authorize?refreshToken=...&userInfo={...}&userJwt={...}
 * ```
 * 即它**直接回传 token**，不是 OAuth 的 `?code=` 授权码交换。
 *
 * 早期实现按 OAuth 惯例去找 `?code=`，于是 `parseAuthCode` **恒返回 undefined**
 * → 回调服务器回 400 "Missing code" → 结果 Promise 永不落定
 * → 前端 `login.poll` 永远拿不到 `done:true` → **网页一直停在认证中**。
 *
 * ## ⚠️ 但「带 code」的回调**不是**无效回调（第二次修正）
 *
 * 上述结论只说明「token 直传」是**当时实测的**流程，并不意味着带 `code` 的
 * 回调可以判为非法。TRAE 授权页并存两套流程（`Trae2api-cn/src/main.py:478-484`）：
 * 新流程走 PKCE（回带 `code` / `authCodeInfo`），老流程直传 `refreshToken`。
 *
 * 因此本函数对两种形态**都返回结果**：
 * - 有 token（refreshToken / userJwt.Token）→ 正常解出；
 * - 只有 `code` / `authCodeInfo` → 也解出，把 code 放进 `authCode`，
 *   由调用方用 PKCE verifier 走新 ExchangeToken。
 *
 * 需要区分失败原因时用 {@link parseTraeCallbackDetailed}。
 */
export function parseTraeCallback(rawUrl: string): TraeCallbackInfo | undefined {
  const result = parseTraeCallbackDetailed(rawUrl)
  return result.ok ? result.info : undefined
}

/**
 * 解析回调并**带回失败原因**（供回调服务器写出可读文案与日志）。
 *
 * @see parseTraeCallback 了解两套流程的背景
 */
export function parseTraeCallbackDetailed(rawUrl: string): TraeCallbackParseResult {
  let query: URLSearchParams
  try {
    const url = new URL(rawUrl, 'http://127.0.0.1')
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/authorize'
      || url.username || url.password || rawUrl.includes('#') || rawUrl.includes('\\')) {
      return { ok: false, reason: '回调地址不匹配', authCodeFlow: false }
    }
    query = url.searchParams
    if (['login_trace_id', 'code', 'authCode', 'authCodeInfo', 'refreshToken', 'userInfo', 'userJwt']
      .some(key => query.getAll(key).length > 1)) return { ok: false, reason: '回调字段重复', authCodeFlow: false }
  } catch {
    return { ok: false, reason: '回调 URL 无法解析', authCodeFlow: false }
  }

  const userInfo = parseJsonParam(query.get('userInfo'))
  const userJwt = parseJsonParam(query.get('userJwt'))

  let refreshToken = query.get('refreshToken') ?? ''
  const uid = jsonString(userInfo, 'UserID')
  const nicknameRaw = jsonString(userInfo, 'ScreenName')
  // ⚠️ 回调字段名是 TenantID（见 TraeCallbackInfo 说明）。
  const enterpriseId = jsonString(userInfo, 'TenantID')

  const jwtToken = jsonString(userJwt, 'Token')
  const jwtRefresh = jsonString(userJwt, 'RefreshToken')

  // 对齐 login.sh:165-166：query 缺 refreshToken 时回退 userJwt.RefreshToken。
  if (refreshToken.length === 0) refreshToken = jwtRefresh

  // ── PKCE 形态探测：code / authCodeInfo.code ──
  //
  // `authCodeInfo` 可能是 JSON 字符串，也可能是纯 code 字符串。
  const rawInfo = query.get('authCodeInfo')?.trim() ?? ''
  const authCodeInfo = parseJsonParam(rawInfo)
  // 某些旧回调只附空的 authCodeInfo 对象；不得把整个 JSON 当作授权码。
  const authCodeCandidates: string[] = [
    query.get('code') ?? '',
    query.get('authCode') ?? '',
    jsonString(authCodeInfo, 'AuthCode'),
    jsonString(authCodeInfo, 'code'),
    jsonString(authCodeInfo, 'authCode'),
    !authCodeInfo && !['{', '[', '"', '%'].some(prefix => rawInfo.startsWith(prefix)) ? rawInfo : '',
  ]
  const codes = new Set(authCodeCandidates.map(candidate => candidate.trim()).filter(Boolean))
  if (codes.size > 1) return { ok: false, reason: '回调授权码不一致', authCodeFlow: true }
  const [authCode] = codes

  const info: TraeCallbackInfo = {
    refreshToken,
    // 仅在「无 refreshToken」时才用 userJwt.Token 兜底（login.sh:186-195）。
    accessToken: refreshToken.length === 0 ? jwtToken : '',
    uid,
    nickname: fixNicknameMojibake(nicknameRaw, uid),
    enterpriseId,
  }
  if (authCode !== undefined) info.authCode = authCode
  if (query.has('login_trace_id')) info.loginTraceId = query.get('login_trace_id')!

  // ── 判定 ──
  if (info.refreshToken.length === 0 && info.accessToken.length === 0 && authCode === undefined) {
    return {
      ok: false,
      authCodeFlow: false,
      reason: '回调未携带 refreshToken / userJwt.Token / code',
    }
  }
  // PKCE 回调只有授权码也是合法结果；由 exchangeTraeCallback 用登录时保存的
  // code_verifier 走新 ExchangeToken，不能再把它误报成“缺少 refreshToken”。
  return { ok: true, info }
}

/**
 * 用**回调解出的凭证**换取最终凭据（供回调服务器与 E2E 复用）。
 *
 * 对齐 `login.sh:168-212` 的两条分支：
 * 1. 有 `refreshToken` → `ExchangeToken` 换新 access（并**轮换** refreshToken）；
 * 2. 无 `refreshToken` → 直接用 `userJwt.Token` 兜底，不走 ExchangeToken。
 *
 * 三条登录分支（还包括 PKCE）都由签发地 `GetUserInfo` 确认身份，
 * 失败时不得用浏览器可控的 `userInfo` 代替。
 *
 * 不涉及本地服务器，纯 HTTP 请求。
 *
 * @param callback `parseTraeCallback` 的解出结果
 * @param session 登录时生成的 machineId / deviceId
 * @param product 产品配置
 * @param fetcher fetch 实现
 * @param nowMs 当前时间（测试注入）
 */
export async function exchangeTraeCallback(
  callback: TraeCallbackInfo,
  session: {
    machineId: string
    deviceId: string
    device?: TraeDeviceKeyPair
    deviceInfo?: TraeDeviceInfo
  },
  product: TraeProduct,
  fetcher: typeof fetch = fetch,
  nowMs: number = Date.now(),
  pkce?: { codeVerifier: string },
): Promise<TraeCredential> {
  const hasCode = typeof callback.authCode === 'string' && callback.authCode.length > 0
  const expectedTrace = machineTraceId(session.machineId, session.deviceId)
  if (callback.loginTraceId !== expectedTrace && (!hasCode || callback.loginTraceId !== undefined)) {
    throw new Error('TRAE 回调未关联本次登录，请重新授权')
  }
  let exchange: TraeExchangeResult
  let exchangeHost = product.oauthHost
  let exchangeMode: 'device' | 'legacy' = 'legacy'
  if (hasCode) {
    // ── 新 PKCE 分支：AuthCode + CodeVerifier + DeviceInfo ──
    if (pkce === undefined || pkce.codeVerifier.length === 0) {
      throw new Error('TRAE 返回了 PKCE 授权码，但登录会话缺少 code_verifier')
    }
    if (session.device === undefined || session.deviceInfo === undefined) {
      throw new Error('TRAE PKCE 登录缺少设备密钥或 DeviceInfo')
    }
    const result = await exchangeTraeAuthorizationCode({
      authCode: callback.authCode!,
      codeVerifier: pkce.codeVerifier,
      deviceInfo: session.deviceInfo,
      product,
      fetcher,
    })
    exchange = result.exchange
    exchangeHost = result.host
    exchangeMode = 'device'
  } else if (callback.refreshToken.length > 0) {
    // ── 旧网页授权分支：refreshToken 直接换 token ──
    const result = await exchangeTraeRefreshToken({
      credential: {
        refresh_token: callback.refreshToken,
        exchange_mode: 'legacy',
      },
      product,
      fetcher,
      preferDevice: false,
    })
    exchange = result.exchange
    exchangeHost = result.host
  } else {
    // ── 无 refreshToken，直接用 userJwt.Token 兜底 ──
    exchange = {
      accessToken: callback.accessToken,
      refreshToken: '',
      tokenExpireAt: 0,
      tokenExpireDuration: 0,
      refreshExpireAt: 0,
    }
  }

  if (!exchange.accessToken) throw new Error('TRAE 登录缺少访问令牌')
  // query 中的 userInfo 是浏览器输入，不是确认身份的证据；access-only 尤其不能自报 uid。
  let userInfo: TraeUserInfoResult | undefined
  try {
    const response = await fetcher(`${exchangeHost}${TRAE_USER_INFO_PATH}`, {
      method: 'POST', redirect: 'error',
      headers: { ...traeOAuthHeaders(product), 'X-Cloudide-Token': exchange.accessToken },
      body: JSON.stringify({ ReqSource: 'IDE', IDEVersion: product.ideVersion }),
      signal: AbortSignal.timeout(TRAE_REQUEST_TIMEOUT_MS),
    })
    if (response.ok) userInfo = parseTraeUserInfoResponse(await response.json() as Record<string, unknown>)
  } catch { /* 传输错误或响应原文不离开此边界。 */ }
  if (!userInfo?.uid.trim()) throw new Error('TRAE 未能从官方服务确认账号身份，请重新授权')
  const credential = buildTraeCredential(exchange, userInfo, {
    machineId: session.machineId,
    deviceId: session.deviceId,
    // 只有在授权码交换中登记过的公钥才是该票的设备材料。
    ...(exchangeMode === 'device' && session.device ? {
      devicePrivateKey: session.device.privateKeyPem,
      devicePublicKey: session.device.publicKeyPem,
      deviceInfo: session.deviceInfo,
    } : {}),
    exchangeMode,
  }, nowMs)
  return { ...credential, api_host: exchangeHost }
}

/**
 * 在 `port` 上启动 server，**把启动期的 listen 失败转成 Promise reject**。
 *
 * ## 为什么必须单独封装（真实缺陷）
 *
 * Node 的 `server.listen()` 失败（最典型的是 `EADDRINUSE`：端口已被占用）
 * 是**通过 `'error'` 事件异步抛出**的，它不属于任何 Promise 链 ——
 * `await` 一个内部调用 `listen()` 的 Promise **捕获不到**这个错误。
 *
 * 若不给 `'error'` 注册处理器，该事件会成为**进程级 unhandled error**，
 * 直接终止整个宿主进程。用户实际症状是：TRAE 面板点「+ 新建账号」时若
 * 18080 被占用，不是看到一条可读错误，而是
 * ```
 * Error: listen EADDRINUSE: address already in use :::18080
 *     at Server.setupListenHandle [as _listen2] (node:net:2167:16)
 * ```
 * 加整堆栈、process 退出（整个 DSH 一起挂掉）。
 *
 * 修法：在 `listen()` **之前**注册 `'error'`，把首个错误 reject 出去，
 * 让上层（RPC 层）能照常返回规范错误响应，前端展示可读文案。
 *
 * 启动成功后把一次性处理器**降级为常驻监听**：运行期仍可能出现 `'error'`
 * （如 EMFILE），届时没有监听者会再次变成进程级崩溃。
 *
 * @param server 待启动的 server
 * @param port 期望监听端口；传 `0` 表示由系统分配空闲端口
 * @param onError 启动失败时的清理钩子（如 clearTimeout）
 * @returns 实际监听的端口
 */
function listenOrReject(
  server: Server,
  port: number,
  onError?: (error: Error) => void,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let settled = false
    const onListenError = (error: Error): void => {
      if (settled) {
        // 启动成功**之后**的运行时错误：此时 Promise 已 resolve，
        // 不能再 reject（会被忽略），但必须有监听者以免进程崩溃。
        return
      }
      settled = true
      onError?.(error)
      reject(error)
    }
    // 必须**先**注册 'error' 再 listen：listen 失败是异步事件，不注册就成
    // 进程级 unhandled error（本缺陷的根因，详见函数头注释）。
    server.once('error', onListenError)
    // 绑定 **127.0.0.1** 而不是 `::`/`0.0.0.0`：这是本地 OAuth 回调服务器，
    // 只应接受本机浏览器的重定向。绑定所有网卡会让同局域网的其它机器也能
    // 向该端口投递伪造的 `?code=`，把攻击者的授权码写进用户凭据。
    // （`src/login.ts` 与 `src/lobsterai-oauth.ts` 同样只绑回环。）
    server.listen(port, '127.0.0.1', () => {
      settled = true
      // 启动成功后把一次性错误处理器降级为常驻监听：运行期仍可能出现
      // 'error'（如 EMFILE），没有监听者会再次变成进程级崩溃。
      server.removeListener('error', onListenError)
      server.on('error', () => { /* 运行期错误：吞掉以免崩进程，由上层超时兜底 */ })
      const address = server.address()
      resolve(typeof address === 'object' && address !== null ? address.port : port)
    })
  })
}

/**
 * 启动回调服务器：优先用 `preferredPort`，被占用时回退到系统分配的随机端口。
 *
 * ## 为什么要回退（而非直接报错）
 *
 * TRAE 的 `redirect_uri` 是**由我们构造并随登录 URL 一起发给服务端**的，
 * 服务端会原样回跳 —— 因此端口不固定也能工作（`buildTraeLoginURL` 用实际
 * 监听到的端口重算 URL）。而固定的 18080 极易被别的程序占用（用户报障即是
 * 此因），直接失败会让「新建账号」功能在那种机器上完全不可用。
 *
 * @returns 实际端口与（用该端口重算的）回调地址
 */
async function listenWithFallback(
  server: Server,
  preferredPort: number,
): Promise<number> {
  try {
    return await listenOrReject(server, preferredPort)
  } catch (error) {
    // 仅在「端口被占用」这类可恢复的启动错误上回退；其它错误（如权限不足
    // 绑定低端口）重试也无意义，直接冒泡。
    const code = (error as { code?: string }).code
    if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error
    return await listenOrReject(server, 0)
  }
}

/** 信任检查与凭据交换共用一个 receiver；在第一次异步交换之前消费回调。 */
async function openCallbackReceiver<T>(options: {
  port: number
  consoleHost: string
  trace?: string
  timeoutMs: number
  exchange: (callback: TraeCallbackInfo, port: number) => Promise<T>
}) {
  const server = createServer()
  let resolve!: (result: T) => void
  let reject!: (error: Error) => void
  const result = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  result.catch(() => {}) // 监听结束到宿主取得句柄之间也可能被取消。
  let port = 0
  let consumed = false
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let closing: Promise<void> | undefined
  const shutdown = () => closing ??= new Promise<void>(done => server.close(() => done()))
  const stop = (error?: Error) => {
    settled = true
    if (timer) clearTimeout(timer)
    if (error) reject(error)
    return shutdown()
  }
  const reply = (res: ServerResponse, status: number, text: string) => {
    res.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', Connection: 'close',
    })
    res.end(text)
  }
  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const raw = req.url ?? ''
    if (port === 0 || req.method !== 'GET' || req.socket.remoteAddress !== '127.0.0.1'
      || req.headers.host !== `127.0.0.1:${port}`
      || (req.headers.origin !== undefined && req.headers.origin !== options.consoleHost)) {
      return reply(res, 403, 'TRAE 回调来源不匹配')
    }
    if (!(raw === '/authorize' || raw.startsWith('/authorize?'))) return reply(res, 404, '不是 TRAE 回调路径')
    if (consumed || settled) return reply(res, 409, '本次授权已处理，请返回面板')
    const parsed = parseTraeCallbackDetailed(raw)
    if (!parsed.ok) {
      reply(res, 400, `TRAE 登录回调无效：${parsed.reason}`)
      // 外来探测不能提前结算；明确关联本次会话的坏回调要及时通知面板。
      const traces = new URLSearchParams(raw.split('?').slice(1).join('?')).getAll('login_trace_id')
      if (options.trace && traces.length === 1 && traces[0] === options.trace) void stop(new Error('TRAE 登录回调无效，请重新授权'))
      return
    }
    const { loginTraceId, authCode } = parsed.info
    // 代码仅由本次 verifier 换票，不要求上游回传它从未承诺的 state。
    // 裸票没有这层保障，Origin/Referer 也不能替代会话绑定。
    if ((loginTraceId !== undefined && loginTraceId !== options.trace)
      || (!authCode && (!options.trace || loginTraceId !== options.trace))) {
      return reply(res, 403, 'TRAE 回调未关联本次登录，请重新授权')
    }
    consumed = true
    void options.exchange(parsed.info, port).then(value => {
      if (settled) return reply(res, 410, 'TRAE 登录已关闭')
      reply(res, 200, '已收到 TRAE 授权，可以关闭此页面并返回面板。')
      resolve(value)
      void stop()
    }, error => {
      reply(res, 502, 'TRAE 登录未完成，请返回面板重新授权。')
      void stop(error instanceof Error ? error : new Error('TRAE 登录失败'))
    })
  })
  try {
    port = await listenWithFallback(server, options.port)
  } catch {
    const error = new Error('TRAE 回调端口无法监听，请检查端口后重试')
    reject(error)
    throw error
  }
  timer = setTimeout(() => { void stop(new Error('TRAE 登录超时')) }, options.timeoutMs)
  timer.unref?.()
  return { port, result, close: () => stop(new Error('TRAE 登录已关闭')) }
}

/** 阻塞式入口同样使用自己的 PKCE 会话；需要显示登录地址的调用方可传 onLoginUrl。 */
export async function runTraeLoginFlow(options: TraeLoginFlowOptions & { product: TraeProduct }): Promise<TraeLoginFlowResult> {
  const started = await startTraeLoginFlow(options)
  try {
    await options.onLoginUrl?.(started.loginUrl)
    return await started.result
  } finally { await started.close() }
}

/** 优先用固定端口、被占用时回退随机端口；只有监听成功才发布匹配的 auth_callback_url。 */
export async function startTraeLoginFlow(options: TraeLoginFlowOptions & { product: TraeProduct }): Promise<{
  loginUrl: string
  result: Promise<TraeLoginFlowResult>
  close: () => Promise<void>
}> {
  const machineId = generateMachineId()
  const deviceId = generateDeviceId()
  const device = generateTraeDeviceKeyPair()
  const pkce = generateTraePkce()
  const deviceInfo = buildTraeDeviceInfo({ machineId, deviceId, publicKeyPem: device.publicKeyPem, clientVersion: options.product.ideVersion })
  const receiver = await openCallbackReceiver({
    port: options.callbackPort ?? TRAE_CALLBACK_PORT, consoleHost: options.product.consoleHost,
    trace: machineTraceId(machineId, deviceId), timeoutMs: TRAE_LOGIN_TIMEOUT_MS,
    exchange: callback => exchangeTraeCallback(callback, { machineId, deviceId, device, deviceInfo }, options.product, options.fetcher, undefined, pkce),
  })
  const loginUrl = buildTraeLoginURL(options.product, machineId, deviceId, `http://127.0.0.1:${receiver.port}/authorize`, pkce.codeChallenge)
  const result = receiver.result.then(credential => ({
    access: JSON.stringify(credential), expires: credentialExpiresAtMs(credential) ?? 0,
    loginUrl, refreshable: credential.refresh_token.length > 0,
  }))
  result.catch(() => {})
  return { loginUrl, result, close: receiver.close }
}

/** 兼容只取回调的调用方。要接收 token 直传，须提供其登录 URL 对应的 login_trace_id。 */
export async function startCallbackServer(
  port = TRAE_CALLBACK_PORT,
  consoleHost = TRAE.consoleHost,
  timeoutMs = TRAE_LOGIN_TIMEOUT_MS,
  expectedLoginTraceId?: string,
): Promise<{ callback: TraeCallbackInfo; port: number }> {
  const receiver = await openCallbackReceiver({
    port, consoleHost, trace: expectedLoginTraceId, timeoutMs,
    exchange: async (callback, actualPort) => ({ callback, port: actualPort }),
  })
  return receiver.result
}
