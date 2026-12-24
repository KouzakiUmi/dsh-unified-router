// Loomy（讯飞办公助手）自管多账号渠道规格 —— **只保留官方 2.0 桌面端链路**。
//
// 登录只走 Loomy 官方 2.0 的 Workspace 平面：浏览器登录收割会话 Cookie，短信登录按
// 官方 `sms-challenges` → 人机验证页 → `sms-code` → `login` 建立同一份 Cookie；
// 三种入口最终都经 `POST /api/workspace/auth/model-session` 换短期模型会话，到期再换。
// 旧版 1.x 的 32 位会话、扫码页兜底与旧出站形态都已移除（实测 2.0 换票不认 1.x 会话，
// 且旧形态风控足迹更高）。
//
// 出站形态逐项对照官方 2.0：
// - 目录：`GET {modelBaseUrl}/desktop/models`，`Authorization: Bearer`；
// - 推理：OpenAI 走 `/chat/completions`，Anthropic 走 `/messages`（目录逐模型声明协议）；
// - 每个带模型会话的请求都发 `X-Loomy-Client: loomy-desktop/2.0.0`，执行类 POST 另发
//   `X-Loomy-Kernel: pi/1.4.0`、`traceparent`、`ChatId`/`MsgId`/`TurnId` 与设备 ID；
// - 每日积分是**主动领取**（Workspace `POST /api/workspace/points/daily-check-in`），只认上游回执。
//
// 官方可选风控材料 `X-Loomy-Device-Token` 需要桌面端拉起第三方设备取证窗口并留存用户
// 同意，本插件不伪造；官方实现自己也声明「缺失不阻塞请求」。
import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { launchIsolatedBrowserCookieLogin, openSystemBrowser } from '../browser-login.js'
import { acceptsLoomyRouteObservation, currentLoomyRouteObservation, isLoomyNonTargetReport, LOOMY_ROUTE_TTL_MS, projectLoomyRouteObservation as projectRouteObservation } from './loomy-contract.js'
import { parseRetryAfterMs } from '../retry-after.js'
import { catalogItems, parseLoomyModels } from './loomy-catalog.js'
import { beginLoomySms, normalizeLoomyPhone, normalizeLoomySmsCode, validLoomySmsMessageId } from './loomy-sms.js'
import { probeModelFromCatalog, probeSelfReportedModel, routeLedgerVerdict, routeObservation, servedModelFromTurn } from './loomy-route.js'
export { parseLoomyModels }

const BASE_URL = 'https://loomyad.xunfei.cn/api/v1'
const WORKSPACE_URL = 'https://loomy.xunfei.cn'
const MODEL_SESSION_PATH = '/api/workspace/auth/model-session'
const WEBSITE_ME_PATH = '/api/workspace/auth/me'
const WEBSITE_PROFILE_PATH = '/api/workspace/auth/profile'
const WEBSITE_POINTS_PATH = '/api/workspace/auth/points-summary'
const DAILY_CHECKIN_PATH = '/api/workspace/points/daily-check-in'
// 2.0 桌面端的 Core 指纹头（官方 `client-identity.js` / `kernel-identity.js`）。
const DESKTOP_CLIENT = 'loomy-desktop/2.0.0'
const KERNEL_IDENTITY = 'pi/1.4.0'
const CLIENT_HEADER = 'X-Loomy-Client'
const KERNEL_HEADER = 'X-Loomy-Kernel'
// 官网登录态 Cookie（`GET /api/workspace/auth/me` 的 401 就下发这个名字）。
const WEBSITE_COOKIE = 'loomy_web_session'
const AUTH_CODES = new Set(['020002', '100002'])
const ROUTE_STATE_FILE = 'loomy-route-state.json'
const SMS_CHALLENGE_STATUSES = new Set(['pending', 'verifying', 'verified', 'failed', 'cancelled', 'expired'])
const routeStores = new Map()
const routeStoreLoads = new Map()
const routeWrites = new Map()

// 2026-12-08 四个账号的 2.0 目录并集重采。远端一旦返回有效目录即以该目录为准。
const loomyFallbackEfforts = ['off', 'low', 'medium', 'high', 'xhigh']
const fallbackModels = [
  { id: 'spark-x2.6', name: 'Spark X2.6', context: 1_048_576, output: 131_072, attachment: false, rate: 1, efforts: loomyFallbackEfforts, defaultEffort: 'low', protocol: 'openai-completions' },
  { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', context: 1_048_576, output: 384_000, attachment: true, rate: 2, efforts: loomyFallbackEfforts, defaultEffort: 'low', protocol: 'openai-completions' },
  { id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash', context: 1_048_576, output: 384_000, attachment: true, rate: 2, efforts: loomyFallbackEfforts, defaultEffort: 'low', protocol: 'openai-completions' },
  { id: 'Hy4-Flash', name: 'Hy4 Flash', context: 1_000_000, output: 64_000, attachment: true, rate: 0.5, efforts: loomyFallbackEfforts, defaultEffort: 'low', protocol: 'openai-completions' },
  { id: 'GLM-5.3-Flash', name: 'GLM 5.3 Flash', context: 1_048_576, output: 131_072, attachment: true, rate: 0.8, efforts: loomyFallbackEfforts, defaultEffort: 'low', protocol: 'openai-completions' },
  { id: 'qwen3.8-flash', name: 'Qwen 3.8 Flash', context: 1_000_000, output: 131_072, attachment: true, rate: 1, efforts: loomyFallbackEfforts, defaultEffort: 'low', protocol: 'openai-completions' },
  { id: 'auto', name: '自动', context: 1_048_576, output: 384_000, attachment: true, rate: 1, efforts: [], protocol: 'openai-completions' },
]

const number = value => {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(\.\d+)?$/.test(value))) return null
  const result = Number(value)
  return Number.isFinite(result) && result >= 0 ? result : null
}
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function pickString(source, keys) {
  for (const key of keys) {
    const value = source?.[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

const tokenOf = credential => credential?.access_token ?? ''
const keyOf = credential => createHash('sha256').update(tokenOf(credential)).digest('hex')
const maskPhone = value => {
  if (typeof value !== 'string' || value.replace(/\D/g, '').length !== 11) return ''
  try {
    const phone = normalizeLoomyPhone(value)
    return `${phone.slice(0, 3)}****${phone.slice(-4)}`
  } catch { return '' }
}

function credentialExpiresAtMs(credential) {
  const parsed = Number(credential?.expires_at)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

/** 只接受 2.0 登录态：模型会话 + 官网 Cookie（续期用）。 */
function sanitizeCredential(raw) {
  if (!record(raw)) return null
  const session = pickString(raw, ['access_token', 'session', 'token', 'session_token'])
  if (!session || !/^[!-~]{1,8192}$/.test(session)) return null
  const website = pickString(raw, ['website_session', 'websiteSession', 'cookie'])
  if (!website || !/^[!-~]{1,8192}$/.test(website)) return null
  const userid = pickString(raw, ['userid', 'user_id', 'uid']) ?? ''
  const phone = pickString(raw, ['phone']) ?? ''
  const nickname = pickString(raw, ['nickname', 'name']) ?? ''
  const expiresAt = credentialExpiresAtMs(raw)
  const deviceId = pickString(raw, ['device_id', 'deviceId'])
  return {
    access_token: session,
    website_session: website,
    userid: userid.slice(0, 64),
    phone: phone.slice(0, 20),
    ...(nickname ? { nickname: nickname.slice(0, 80) } : {}),
    ...(expiresAt !== undefined ? { expires_at: String(expiresAt) } : {}),
    ...(pickString(raw, ['base_url', 'baseUrl']) ? { base_url: pickString(raw, ['base_url', 'baseUrl']) } : {}),
    ...(deviceId && /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/.test(deviceId) ? { device_id: deviceId } : {}),
    auth_mode: 'workspace',
  }
}

async function writeSmsDiagnostic(stateDir, summary) {
  if (!stateDir) return
  try { await appendFile(join(stateDir, 'loomy-sms-diagnostics.log'), `${new Date().toISOString()} ${JSON.stringify(summary)}\n`) } catch { /* 诊断失败不阻塞登录 */ }
}

const routeKey = handle => handle.stateDir ?? handle.transportScope ?? handle.entry?.id ?? 'default'
const routeAccountId = (handle, credential) => handle.entry?.id ?? credential?.userid ?? 'default'

// 一条记录：最近一次探测的证据；若本次未核实，可独立带上前次确证的避让截止时间。
// v1 未记请求模型，不能显示为新探测。实收 low 的旧台账（包括误判为 ready 的记录）只供历史避让。
function storedRouteObservation(raw, version) {
  const checkedAt = raw?.checkedAt
  if (!Number.isSafeInteger(checkedAt) || checkedAt <= 0 || checkedAt > Date.now()) return undefined
  if (version === 1) {
    if (routeLedgerVerdict(raw.servedModel) !== 'restricted' ||
      !(raw.status === 'restricted' || (raw.status === 'ready' && raw.reason === 'ledger-model'))) return undefined
    const avoidanceUntil = checkedAt + LOOMY_ROUTE_TTL_MS
    return avoidanceUntil > Date.now() ? { status: 'unknown', checkedAt, reason: 'previous-detection', avoidanceUntil } : undefined
  }
  if (version !== 2) return undefined
  const ob = projectRouteObservation(raw)
  return acceptsLoomyRouteObservation(ob) ? ob : undefined
}

async function routeStoreFor(handle) {
  const key = routeKey(handle)
  if (routeStores.has(key)) return routeStores.get(key)
  if (routeStoreLoads.has(key)) return routeStoreLoads.get(key)
  const load = (async () => {
    const store = { accounts: Object.create(null), byUserId: Object.create(null), work: new Map() }
    if (handle.stateDir) {
      try {
        const saved = JSON.parse(await readFile(join(handle.stateDir, ROUTE_STATE_FILE), 'utf8'))
        for (const key of ['accounts', 'byUserId']) {
          for (const [id, value] of Object.entries(saved?.[key] ?? {})) {
            const observation = storedRouteObservation(value, saved.version)
            if (observation) store[key][id] = observation
          }
        }
      } catch { /* 首次运行或旧文件损坏：从空状态开始，不阻断登录与推理。 */ }
    }
    routeStores.set(key, store)
    return store
  })()
  routeStoreLoads.set(key, load)
  try { return await load } finally { routeStoreLoads.delete(key) }
}

async function persistRouteStore(handle, store) {
  if (!handle.stateDir) return
  const key = routeKey(handle)
  const previous = routeWrites.get(key) ?? Promise.resolve()
  const write = previous.catch(() => {}).then(async () => {
    const filename = join(handle.stateDir, ROUTE_STATE_FILE)
    const temporary = `${filename}.${randomUUID()}.tmp`
    try {
      await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
      await writeFile(temporary, JSON.stringify({ version: 2, accounts: store.accounts, byUserId: store.byUserId }), { mode: 0o600 })
      await rename(temporary, filename)
    } finally { await unlink(temporary).catch(() => {}) }
  })
  routeWrites.set(key, write)
  return write
}

function accountRoute(store, handle, credential) {
  const uid = credential?.userid || handle.entry?.uid
  const ob = store.accounts[handle.entry?.id] ?? (uid ? store.byUserId[uid] : undefined)
  return currentLoomyRouteObservation(ob)
}

async function routeObservationFor(handle, credential) {
  return accountRoute(await routeStoreFor(handle), handle, credential)
}

const routeHoldUntil = ob => ob?.status === 'restricted' ? ob.checkedAt + LOOMY_ROUTE_TTL_MS : ob?.avoidanceUntil

async function recordRouteObservation(store, handle, credential, observation, signal) {
  const current = await handle.getCredential()
  if (!current || current.userid !== credential.userid || current.website_session !== credential.website_session ||
      (handle.isAccountCurrent && !await handle.isAccountCurrent())) {
    throw new Error('Loomy 账号已变化，本次检测已作废')
  }
  signal.throwIfAborted()
  const until = routeHoldUntil(accountRoute(store, handle, credential))
  // 最近一次的结果与选号提示分开。未核实既不能复述旧结论，也不能给避让期续租。
  if (until > Date.now() && observation.status !== 'ready' && observation.status !== 'restricted') {
    observation = { ...observation, avoidanceUntil: until }
  }
  if (handle.entry?.id) store.accounts[handle.entry.id] = observation
  const uid = credential.userid || handle.entry?.uid
  if (uid) store.byUserId[uid] = observation
  await persistRouteStore(handle, store)
  return observation
}

/**
 * 官网（Workspace）请求头：桌面端身份头 + 官网 Cookie，非 GET 带 `Origin`。
 * 逐条对照官方 `workspace-client.js` / `workspace-fetch.js`；不带 `Authorization`。
 */
function workspaceHeaders(cookie, { body, ownerCookie } = {}) {
  if (cookie !== undefined && (typeof cookie !== 'string' || cookie.length === 0)) throw new Error('Loomy 官网登录态缺失')
  const cookies = [
    ...(cookie ? [`${WEBSITE_COOKIE}=${cookie}`] : []),
    // 短信挑战创建时服务端种下的绑定 Cookie；status/sms-code 必须原样带回。
    ...(ownerCookie ? [`__Host-loomy_sms_owner=${ownerCookie}`] : []),
  ]
  return {
    Accept: 'application/json',
    [CLIENT_HEADER]: DESKTOP_CLIENT,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...(cookies.length ? { Cookie: cookies.join('; ') } : {}),
    ...(body === undefined ? {} : { Origin: WORKSPACE_URL }),
  }
}

const LIMIT_CODES = new Set(['429', 'RATE_LIMITED', 'RATE_LIMIT'])

function workspaceFailure(response, payload) {
  const reason = payload?.code ?? payload?.error?.code
  const code = typeof reason === 'string' || reason === 429 ? String(reason) : 'LOOMY_WORKSPACE_AUTH'
  const status = response.status === 200 && LIMIT_CODES.has(code) ? 429 : response.status
  const message = status === 401 || code === 'UNAUTHENTICATED'
    ? 'Loomy 官网登录会话无效或已过期'
    : code === 'FREE_REWARD_VERIFICATION_REQUIRED'
      ? 'Loomy 领取每日积分需要安全验证，请到官网完成领取'
      : status === 429 || code === 'SMS_RATE_LIMITED'
        ? 'Loomy 官网请求过于频繁，请稍后重试'
        : code === 'CAPTCHA_RESTART_REQUIRED'
          ? '人机验证未通过，请重新获取验证码'
          : code === 'SMS_VERIFICATION_EXPIRED'
            ? '人机验证已过期，请重新获取验证码'
            : code === 'SMS_VERIFICATION_FAILED'
              ? '人机验证失败，请重新获取验证码'
              : 'Loomy 官网请求未完成，请稍后重试'
  const retryAfterMs = status === 429 ? parseRetryAfterMs(response.headers.get('retry-after')) : undefined
  return Object.assign(new Error(message), { status, code, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) })
}

async function workspaceRequest(fetchImpl, path, { cookie, ownerCookie, method = 'GET', body, signal, onResponse, timeoutMs = 20_000 } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs)
  const response = await fetchImpl(`${WORKSPACE_URL}${path}`, {
    method,
    headers: workspaceHeaders(cookie, { body, ownerCookie }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    credentials: 'omit', redirect: 'error', cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  onResponse?.(response)
  const text = await response.text()
  let payload
  try { payload = text.length <= 1024 * 1024 ? JSON.parse(text) : null } catch { payload = null }
  if (!response.ok || payload?.success !== true || !record(payload.data)) throw workspaceFailure(response, payload)
  return payload.data
}

function isLoomyWebsiteCookie(item) {
  return item?.name === WEBSITE_COOKIE && typeof item.value === 'string' && item.value.length > 0 &&
    typeof item.domain === 'string' && ['loomy.xunfei.cn', '.loomy.xunfei.cn'].includes(item.domain.toLowerCase())
}

function websiteCookieFrom(headers) {
  const values = typeof headers?.getSetCookie === 'function' ? headers.getSetCookie() : [headers?.get?.('set-cookie') ?? '']
  for (const value of values) {
    for (const part of String(value).split(/,(?=\s*[^;=\s]+=)/)) {
      const match = /^\s*loomy_web_session=([^;]*)/.exec(part)
      const cookie = match?.[1]
      if (cookie && /^[!-~]{1,8192}$/.test(cookie)) return cookie
    }
  }
  return ''
}

/** 短信挑战的 owner 绑定 Cookie（`__Host-` 前缀，Secure/HttpOnly/SameSite=Strict）。 */
function smsOwnerCookieFrom(headers) {
  const values = typeof headers?.getSetCookie === 'function' ? headers.getSetCookie() : [headers?.get?.('set-cookie') ?? '']
  for (const value of values) {
    for (const part of String(value).split(/,(?=\s*[^;=\s]+=)/)) {
      const match = /^\s*__Host-loomy_sms_owner=([^;]*)/.exec(part)
      if (match?.[1] && /^[!-~]{1,1024}$/.test(match[1])) return match[1]
    }
  }
  return ''
}

/** 官方短信登录的最终提交：由官网 Set-Cookie 建立会话，再照常换模型会话。 */
async function workspaceLogin(fetchImpl, input, signal, onResponse, ownerCookie) {
  const timeout = AbortSignal.timeout(20_000)
  const response = await fetchImpl(`${WORKSPACE_URL}/api/workspace/auth/login`, {
    method: 'POST',
    headers: workspaceHeaders(undefined, { body: input, ownerCookie }),
    body: JSON.stringify(input),
    credentials: 'omit', redirect: 'error', cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  onResponse?.(response)
  const text = await response.text()
  let payload
  try { payload = text.length <= 1024 * 1024 ? JSON.parse(text) : null } catch { payload = null }
  if (!response.ok || payload?.success !== true || !record(payload.data)) throw workspaceFailure(response, payload)
  const cookie = websiteCookieFrom(response.headers)
  if (!cookie) throw new Error('Loomy 官网登录未完成，请重试')
  return { cookie, user: payload.data }
}

/**
 * 用官网 Cookie 换取模型会话（2.0 唯一的模型凭据来源）。
 *
 * 返回 `{session, baseUrl, expiresAt, userId, deviceId?}`；`baseUrl` 必须等于发布配置、
 * `expiresAt` 必须在未来，否则判响应无效（避免把「网站会话失效」当登录成功）。
 */
async function exchangeModelSession(fetchImpl, cookie, signal, onResponse) {
  const data = await workspaceRequest(fetchImpl, MODEL_SESSION_PATH, { cookie, method: 'POST', body: {}, signal, onResponse })
  const base = new URL(data.baseUrl)
  if (base.href.replace(/\/$/, '') !== BASE_URL || typeof data.userId !== 'string' || !data.userId ||
      typeof data.session !== 'string' || !data.session || data.session.length > 16384 ||
      !Number.isFinite(data.expiresAt) || data.expiresAt <= Date.now() + 30_000) {
    throw new Error('Loomy 官方模型会话响应无效')
  }
  return data
}

/** 把一次换票结果写成凭据（保留官网 Cookie，供下次续期）。 */
function workspaceCredential(cookie, data, extra = {}) {
  return sanitizeCredential({
    ...extra,
    access_token: data.session,
    website_session: cookie,
    userid: data.userId,
    expires_at: String(data.expiresAt),
    base_url: data.baseUrl,
    ...(typeof data.deviceId === 'string' ? { device_id: data.deviceId } : {}),
    auth_mode: 'workspace',
  })
}

/** 用官网 Cookie 换 2.0 模型会话；失败抛出。 */
async function workspaceCredentialFromCookie(fetchImpl, cookie, entity = {}, signal) {
  const data = await exchangeModelSession(fetchImpl, cookie, signal)
  const phone = pickString(entity, ['phone'])
  const nickname = pickString(entity, ['nickname'])
  const deviceId = pickString(entity, ['device_id', 'deviceId', 'loomyId'])
  return workspaceCredential(cookie, data, {
    ...(phone ? { phone } : {}),
    ...(nickname ? { nickname } : {}),
    ...(deviceId ? { device_id: deviceId } : {}),
  })
}

async function ensureCredential(handle, credential, signal, force = false) {
  if (!credential?.website_session) return credential
  if (!force && (credentialExpiresAtMs(credential) === undefined || credentialExpiresAtMs(credential) > Date.now() + 5000)) return credential
  const data = await exchangeModelSession(handle.fetch, credential.website_session, signal)
  if (data.userId !== credential.userid) throw new Error('Loomy 官方模型账号已变化，请重新登录')
  const next = workspaceCredential(credential.website_session, data, {
    phone: credential.phone,
    ...(credential.nickname ? { nickname: credential.nickname } : {}),
    ...(credential.device_id ? { device_id: credential.device_id } : {}),
  })
  if (!next) throw new Error('Loomy 官方模型会话更新失败')
  if (handle.saveCredential) await handle.saveCredential(next, credential)
  return next
}

function classifyFailure(response, value) {
  const code = String(value?.error?.code ?? value?.code ?? '')
  const message = value?.desc ?? value?.message ?? value?.error?.message
  if (response.status === 403) return 'restricted'
  if (response.status === 401) return 'expired'
  if (response.status === 402) return 'exhausted'
  if (response.status === 429) return 'rate-limited'
  // 错误页、5xx 等不能借信封里的文字变成可重放的 429，或被误认为需要换票。
  if (response.status !== 200) return 'unknown'
  if (AUTH_CODES.has(code) || code === 'UNAUTHENTICATED') return 'expired'
  if (LIMIT_CODES.has(code)) return 'rate-limited'
  if (looksLikeInsufficientPoints(message)) return 'exhausted'
  return code && !['0', '000000'].includes(code) ? 'unknown' : ''
}

function looksLikeInsufficientPoints(value) {
  const text = String(value ?? '')
  return /积分余额不足|积分不足|余额不足，请获取积分|请获取积分后再试/.test(text)
}

/** UTC+8 次日 0 点（每日积分的自然日重置时刻；与账号池额度冷却同口径）。 */
function nextUtc8DayStartMs(nowMs = Date.now()) {
  const shifted = nowMs + 8 * 3_600_000
  return nowMs + (86_400_000 - ((shifted % 86_400_000) + 86_400_000) % 86_400_000)
}

/**
 * Core 端点请求头：`Bearer` 模型会话 + 桌面端身份头（对照官方 `core-fetch.js`）。
 * 旧版 1.x 的 `token` 单头形态已移除。
 */
function businessHeaders(credential) {
  return {
    Accept: 'application/json',
    Authorization: `Bearer ${tokenOf(credential)}`,
    [CLIENT_HEADER]: DESKTOP_CLIENT,
  }
}

async function readBusiness(fetchImpl, path, credential, signal) {
  const timeout = AbortSignal.timeout(35_000)
  const response = await fetchImpl(`${BASE_URL}${path}`, {
    headers: businessHeaders(credential), redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  const body = await response.json().catch(() => null)
  return { failure: classifyFailure(response, body) || (body == null ? 'unknown' : ''), body, httpStatus: response.status }
}

/**
 * 钱包投影。
 *
 * ⚠️ 官网 summary 的字段是 `permanent` / `daily`（官方 `points-service.js` 就是这个形状），
 * 而 Core 积分流水是 `balance` / `dailyBalance` / `availableBalance`；两种都认。
 */
function wallet(body) {
  const data = body?.data?.data ?? body?.data ?? body
  const daily = number(data?.dailyRemainingPoints ?? data?.dailyBalance ?? data?.daily)
  const permanent = number(data?.permanentBalance ?? data?.balance ?? data?.permanent)
  const limit = number(data?.dailyLimitPoints ?? data?.dailyQuota ?? data?.dailyLimit)
  const balance = number(data?.availableBalance ?? data?.available) ??
    (daily !== null && permanent !== null ? daily + permanent : null)
  const windows = []
  if (daily !== null) {
    // Workspace 的 daily 是官网「今日签到剩余」，不能标作移动端登录后刷新的每日赠送。
    windows.push({ name: '官网签到剩余', balance: daily, unit: '积分', ...(limit !== null && limit > 0 && daily <= limit
      ? { limit, amount: limit - daily, used: (limit - daily) / limit * 100 } : {}) })
  }
  if (permanent !== null) windows.push({ name: '永久积分', balance: permanent, unit: '积分' })
  return { balance, windows }
}

async function fetchCatalog(handle, { signal, probe = false }) {
  let credential = await handle.getCredential()
  if (!credential) return null
  credential = await ensureCredential(handle, credential, signal)
  if (credential.auth_mode !== 'workspace') return null
  if (credentialExpiresAtMs(credential) !== undefined && credentialExpiresAtMs(credential) <= Date.now()) return null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { failure, body } = await readBusiness(handle.fetch, '/desktop/models', credential, signal)
    if (failure === 'expired' && attempt === 0 && credential.website_session) {
      credential = await ensureCredential(handle, credential, signal, true)
      continue
    }
    if (failure || !catalogItems(body)) return null
    return parseLoomyModels(probe ? catalogItems(body).filter(row => row?.available !== false && row?.enabled !== false) : body)
  }
  return null
}

async function fetchUsage(handle, { signal }) {
  const credential = await handle.getCredential()
  if (!credential) return { signedIn: false, error: 'credential_error' }
  const route = await routeObservationFor(handle, credential)
  if (credential.auth_mode !== 'workspace' || !credential.website_session) {
    return { signedIn: true, error: 'auth_expired', balance: null, windows: [], ...(route ? { routeObservation: route } : {}) }
  }
  try {
    // 2.0 钱包以官网 summary 为准（`permanent` / `daily` / `dailyCheckIn`）。
    const data = await workspaceRequest(handle.fetch, WEBSITE_POINTS_PATH, { cookie: credential.website_session, signal })
    // 只复用本已取回的同账号领取回执；可领取金额、钱包余额或它们的增长都不是已领取。
    const state = dailyCheckInOf(data)
    const checkinReceipt = state?.status === 'claimed' && state.businessDate === checkinBusinessDate()
      ? { status: 'claimed', businessDate: state.businessDate, ...(state.amount !== undefined ? { credit: state.amount } : {}) }
      : undefined
    return { ...wallet({ data }), unit: '积分', ...(route ? { routeObservation: route } : {}),
      ...(checkinReceipt ? { checkinReceipt } : {}) }
  } catch (error) {
    const authError = error?.status === 401 || error?.code === 'UNAUTHENTICATED'
    const errorCode = authError ? 'auth_expired' : error?.status === 403 ? 'auth_error' : 'upstream_error'
    return { signedIn: true, error: errorCode, balance: null, windows: [], ...(route ? { routeObservation: route } : {}) }
  }
}

/** 2.0 每日积分的业务日：与宿主 `dayOf(now, 0)` 同口径（UTC+8 的 0 点换日）。 */
const checkinBusinessDate = (now = Date.now()) => new Date(now + 8 * 3_600_000).toISOString().slice(0, 10)

/** 从领取回执 / 官网 summary 里取 `dailyCheckIn` 状态。 */
function dailyCheckInOf(body) {
  const value = body?.data?.dailyCheckIn ?? body?.dailyCheckIn ?? body?.data?.data?.dailyCheckIn
  if (!record(value) || typeof value.status !== 'string') return null
  const amount = number(value.amount)
  return {
    status: value.status,
    businessDate: typeof value.businessDate === 'string' ? value.businessDate : '',
    ...(amount !== null ? { amount } : {}),
  }
}

const unconfirmedCheckin = (pendingReason = 'response-unconfirmed') => ({ outcome: 'pending', pendingReason })

/**
 * 2.0 每日积分领取（官方 Workspace `POST /api/workspace/points/daily-check-in`）。
 *
 * 只认上游回执：`dailyCheckIn.status === 'claimed'` 且业务日是今天才算领取成功。
 * 官网要求安全验证（GT4）时不假装成功，交回明确错误让用户去官网处理。
 */
async function checkin(handle, { signal, businessDate = checkinBusinessDate() } = {}) {
  const credential = await handle.getCredential()
  if (!credential) throw new Error('Loomy 凭据缺失')
  if (credential.auth_mode !== 'workspace') throw new Error('该账号不是 2.0 登录态，请重新登录')
  // 预留可能隔夜才取得账号。只准在预留的今天提交，不能拿昨天的预留领今天的积分。
  if (businessDate !== checkinBusinessDate()) return unconfirmedCheckin()
  let data
  try {
    data = await workspaceRequest(handle.fetch, DAILY_CHECKIN_PATH, {
      cookie: credential.website_session, method: 'POST', body: { businessDate }, signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    if (error?.code === 'FREE_REWARD_VERIFICATION_REQUIRED') return { outcome: 'failed', actionRequired: true, unsubmitted: true }
    // 上游明确拒绝该账号领取免费积分（2026-12-07 实测 403 FREE_REWARD_REJECTED）：
    // 成因是账号级风控或活动已结束，上游用同一个拒绝码。终态失败 + rejected 标记，
    // 与「需人机验证」（GT4，可官网恢复）区分；自动/手动都不重试，跨业务日自动再核一次。
    if (error?.code === 'FREE_REWARD_REJECTED') return { outcome: 'failed', rejected: true }
    if (error?.status === 401) throw new Error('Loomy 登录已失效，请重新登录')
    if (Number.isInteger(error?.status)) {
      // 429 是明确拒单；只有已识别的拒绝才报失败，其余错误或畸形回复都不能放开重发。
      if (error.status === 429) return { outcome: 'failed', retryable: true, unsubmitted: true }
      return unconfirmedCheckin(error.status === 408 || error.status >= 500 ? 'no-response' : 'response-unconfirmed')
    }
    // 网络中断/超时/响应无法确认：保留 pending，绝不伪装成未提交而重放。
    return unconfirmedCheckin('no-response')
  }
  const state = dailyCheckInOf(data)
  if (state?.businessDate !== businessDate) return unconfirmedCheckin()
  if (state.status === 'inactive') return { outcome: 'ineligible' }
  // available 是官网当前可领，不是这次 POST 未执行的凭据；也不能据此重放。
  if (state.status !== 'claimed') return unconfirmedCheckin()
  return { outcome: 'claimed', businessDate: state.businessDate, ...(state.amount !== undefined ? { credit: state.amount } : {}) }
}

/** 只读核实：官网 summary 的 `dailyCheckIn`，不发领取请求。 */
async function checkinStatus(handle, { signal, businessDate = checkinBusinessDate() } = {}) {
  const credential = await handle.getCredential()
  if (credential?.auth_mode !== 'workspace' || !credential.website_session || businessDate !== checkinBusinessDate()) return unconfirmedCheckin()
  try {
    const data = await workspaceRequest(handle.fetch, WEBSITE_POINTS_PATH, { cookie: credential.website_session, signal })
    const state = dailyCheckInOf(data)
    // 午夜跨日的 GET 可以看到新日的真实已领回执，日期随回执交账本，不盖到旧预留上。
    if (state?.businessDate !== checkinBusinessDate()) return unconfirmedCheckin()
    if (state.status === 'claimed') return { outcome: 'done', businessDate: state.businessDate, ...(state.amount !== undefined ? { credit: state.amount } : {}) }
    if (state.businessDate !== businessDate) return unconfirmedCheckin()
    if (state.status === 'inactive') return { outcome: 'ineligible' }
    if (state.status === 'available') return { outcome: 'not-claimed' }
    return unconfirmedCheckin()
  } catch { signal?.throwIfAborted(); return unconfirmedCheckin('no-response') }
}

/**
 * 粘贴凭据：只接受官网会话 Cookie。
 *
 * 形态：`{"website_session":"…"}` / `{"cookie":"…"}` / 直接粘贴 `loomy_web_session` 的值。
 * 换票成功后才算有效——不把「看起来像 Cookie」当成登录成功。
 */
async function parseCredential(raw, { fetch, signal, resolveRef }) {
  let input = raw
  if (input.startsWith('ref:')) {
    const ref = input.slice(4).trim()
    if (!/^(UNIFIED_ROUTER_)?LOOMY_ACCOUNT_[0-9A-F]{4,32}$/.test(ref)) return null
    input = await resolveRef?.(ref)
    if (!input) return null
  }
  let parsed
  try { parsed = JSON.parse(input) } catch { parsed = { website_session: input.trim() } }
  if (!record(parsed)) return null
  const cookie = pickString(parsed, ['website_session', 'websiteSession', 'cookie'])
  if (!cookie || !/^[!-~]{1,8192}$/.test(cookie)) return null
  const credential = await workspaceCredentialFromCookie(fetch, cookie, parsed, signal)
  if (!credential) return null
  const { failure, body } = await readBusiness(fetch, '/desktop/models', credential, signal)
  if (failure || !catalogItems(body)) return null
  return {
    credential,
    uid: credential.userid || keyOf(credential).slice(0, 16),
    name: credential.nickname || maskPhone(credential.phone) || 'Loomy 账号',
  }
}

/** 官方 Workspace 短信两步登录的第一一步：挑战与官方人机验证页。 */
async function beginSmsLogin({ fetch, phone, signal, onUrl, logger, stateDir }) {
  let ownerCookie = ''
  const startedAt = Date.now()
  const diagnostic = { stage: 'create', ownerIssued: false, ownerAttached: false, sendStarted: false, lastStatus: 'unknown', httpStatus: null, businessCode: 'UNKNOWN', outcome: 'unknown' }
  const stageOf = path => path.endsWith('/sms-challenges') ? 'create' : path.endsWith('/status') ? 'status' : path.endsWith('/sms-code') ? 'send' : 'cancel'
  const safeCode = code => typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'UNKNOWN'
  const safeStatus = status => SMS_CHALLENGE_STATUSES.has(status) ? status : 'unknown'
  try {
    const sent = await beginLoomySms({
      baseUrl: WORKSPACE_URL,
      phone,
      request: async (path, body, options) => {
        const nextStage = stageOf(path)
        // cancel 是 cleanup，不能覆盖导致失败的主阶段（create/status/send）。
        if (nextStage !== 'cancel') diagnostic.stage = nextStage
        diagnostic.ownerAttached = Boolean(ownerCookie)
        const requestStarted = Date.now()
        if (diagnostic.stage === 'send') diagnostic.sendStarted = true
        // cleanup 的 cancel 请求不覆盖主失败的 HTTP 状态/业务码/耗时。
        if (nextStage === 'cancel') return workspaceRequest(fetch, path, { ...options, method: 'POST', body, ownerCookie })
        try {
          const data = await workspaceRequest(fetch, path, {
            ...options, method: 'POST', body, ownerCookie,
            // 官方 sendSmsCode 给 70 秒预算；短信网关慢时不能按普通请求 20 秒提前放弃。
            ...(path.endsWith('/sms-code') ? { timeoutMs: 70_000 } : {}),
            onResponse(response) {
              diagnostic.httpStatus = Number.isInteger(response.status) ? response.status : null
              if (path.endsWith('/sms-challenges')) {
                ownerCookie = smsOwnerCookieFrom(response.headers) || ownerCookie
                diagnostic.ownerIssued = Boolean(ownerCookie)
              }
            },
          })
          if (diagnostic.stage === 'status') {
            diagnostic.lastStatus = safeStatus(data?.status)
            if (['failed', 'cancelled', 'expired'].includes(diagnostic.lastStatus)) {
              diagnostic.businessCode = safeCode(data?.code)
              diagnostic.outcome = 'status-failed'
            } else diagnostic.outcome = 'ok'
          } else diagnostic.outcome = diagnostic.stage === 'send' ? 'accepted' : 'ok'
          return data
        } catch (error) {
          diagnostic.httpStatus = Number.isInteger(error?.status) ? error.status : diagnostic.httpStatus
          diagnostic.businessCode = safeCode(error?.code)
          diagnostic.outcome = error?.name === 'AbortError' || error?.name === 'TimeoutError' ? 'timeout'
            : Number.isInteger(error?.status) ? 'http-error' : 'network-error'
          throw error
        } finally {
          diagnostic.elapsedMs = Date.now() - requestStarted
        }
      },
      signal,
      onUrl,
      openBrowser: openSystemBrowser,
    })
    // owner Cookie 是挑战绑定材料：只随本次短信流程在内存中传给最终 login，绝不公开或落盘。
    return { ...sent, ownerCookie }
  } finally {
    // 只输出白名单摘要：绝不记录 URL、headers、body、手机号、challenge/claim/page token、messageId 或 Cookie 值。
    const summary = { ...diagnostic, totalElapsedMs: Date.now() - startedAt }
    const line = `[loomy-sms] ${JSON.stringify(summary)}`
    if (summary.outcome === 'accepted') logger?.info?.(line)
    else logger?.warn?.(line)
    await writeSmsDiagnostic(stateDir, summary)
  }
}

/** 官方 Workspace 短信两步登录的第二步：提交短信码并建立官网会话。 */
async function completeSmsLogin({ fetch, phone, messageId, code, ownerCookie, signal, logger, stateDir }) {
  const startedAt = Date.now()
  const diagnostic = { stage: 'login', httpStatus: null, businessCode: 'UNKNOWN', outcome: 'unknown', ownerAttached: Boolean(ownerCookie), cookieIssued: false, meOk: false, modelSessionOk: false }
  const safeCode = code => typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'UNKNOWN'
  const observe = response => { diagnostic.httpStatus = Number.isInteger(response.status) ? response.status : null }
  try {
    const normalizedPhone = normalizeLoomyPhone(phone)
    const normalizedCode = normalizeLoomySmsCode(code)
    if (!validLoomySmsMessageId(messageId)) throw new Error('请重新获取验证码')
    // 与官网 auth-client 同形：channel/visitedId/deviceId 允许缺席，但字段必须存在。
    const { cookie, user } = await workspaceLogin(fetch, {
      phone: normalizedPhone, code: normalizedCode, messageId,
      channel: '', visitedId: '', deviceId: '',
    }, signal, response => { observe(response); diagnostic.cookieIssued = Boolean(websiteCookieFrom(response.headers)) }, ownerCookie)
    diagnostic.cookieIssued = true
    diagnostic.stage = 'me'
    const me = await workspaceRequest(fetch, WEBSITE_ME_PATH, { cookie, signal, onResponse: observe })
    diagnostic.meOk = true
    if (typeof me.userId !== 'string' || !me.userId || user?.userId && user.userId !== me.userId) {
      throw new Error('Loomy 官网登录身份验证失败，请重新登录')
    }
    let profile = {}
    diagnostic.stage = 'profile'
    try { profile = await workspaceRequest(fetch, WEBSITE_PROFILE_PATH, { cookie, signal, onResponse: observe }) } catch { /* 资料是可选项 */ }
    diagnostic.stage = 'model-session'
    const data = await exchangeModelSession(fetch, cookie, signal, observe)
    diagnostic.modelSessionOk = true
    if (data.userId !== me.userId) throw new Error('Loomy 官方模型账号已变化，请重新登录')
    const nickname = pickString(profile, ['nickname', 'name']) ?? pickString(me, ['nickname', 'name']) ?? pickString(user, ['nickname', 'name'])
    const phoneNumber = pickString(me, ['phone', 'mobile']) ?? normalizedPhone
    const credential = workspaceCredential(cookie, data, {
      phone: phoneNumber,
      ...(nickname ? { nickname } : {}),
    })
    if (!credential) throw new Error('Loomy 官方模型会话更新失败')
    diagnostic.outcome = 'ok'
    return { credential, uid: data.userId, name: nickname || maskPhone(phoneNumber) || 'Loomy 账号' }
  } catch (error) {
    diagnostic.businessCode = safeCode(error?.code)
    diagnostic.outcome = error?.name === 'AbortError' || error?.name === 'TimeoutError' ? 'timeout'
      : Number.isInteger(error?.status) ? 'http-error' : 'failed'
    throw error
  } finally {
    const summary = { ...diagnostic, totalElapsedMs: Date.now() - startedAt }
    const line = `[loomy-sms] ${JSON.stringify(summary)}`
    if (summary.outcome === 'ok') logger?.info?.(line)
    else logger?.warn?.(line)
    await writeSmsDiagnostic(stateDir, summary)
  }
}

/**
 * 浏览器登录：打开官网登录页，收割 `loomy_web_session` Cookie 后换模型会话。
 *
 * 这是 2.0 官方「网站登录」的等价形态。桌面端自己走 PKCE + `loomy-desktop://`
 * 自定义协议回调，第三方无法接收该协议回调，因此改用官网页面登录 + Cookie 收割。
 * 没有本机 Chromium 时直接报错，引导用户改用「粘贴 Cookie」。
 */
let openCookieLogin = launchIsolatedBrowserCookieLogin

async function loginWithBrowser({ fetch, signal, onUrl }) {
  let lastAttempt = ''
  let unavailable = ''
  let result = null
  try {
    result = await openCookieLogin({
      url: `${WORKSPACE_URL}/login`,
      cookieUrls: [WORKSPACE_URL],
      signal,
      fetchImpl: fetch,
      onUrl,
      onUnavailable(_url, reason) { unavailable = String(reason ?? '') },
      async matchCookies(cookies) {
        const cookie = (Array.isArray(cookies) ? cookies : []).find(isLoomyWebsiteCookie)
        const value = cookie?.value
        // 站点在未登录时也会下发同名空 Cookie；只在值变化后重试，避免反复打接口。
        if (!value || value === lastAttempt) return null
        lastAttempt = value
        try {
          const me = await workspaceRequest(fetch, WEBSITE_ME_PATH, { cookie: value, signal })
          const data = await exchangeModelSession(fetch, value, signal)
          // 设备 ID 由模型会话下发（官方 `validateCredential` 的同口径）；没有就不发该头。
          const credential = workspaceCredential(value, data, {
            ...(pickString(me, ['phone', 'mobile']) ? { phone: me.phone ?? me.mobile } : {}),
            ...(pickString(me, ['nickname', 'name']) ? { nickname: me.nickname ?? me.name } : {}),
          })
          if (!credential) return null
          return { credential, uid: data.userId, name: credential.nickname || maskPhone(credential.phone) || 'Loomy 账号' }
        } catch { return null }
      },
    })
  } catch (error) {
    if (!unavailable) throw error
  }
  if (result) return result
  if (unavailable) {
    const reason = String(unavailable).replace(/[\r\n]+/g, ' ').slice(0, 300)
    throw new Error(`Loomy 官网登录未完成：${reason || '当前环境无法自动打开浏览器'}；也可以改用「短信登录」或「粘贴 Cookie」登录`)
  }
  throw new Error('Loomy 官网登录未完成或已取消')
}

// ── 推理请求的 2.0 形态 ───────────────────────────────────────────────────────
//
// 对照官方 `official-provider-headers.js` / `model-proxy.js` / `core-fetch.js`：
// Bearer 模型会话、`X-Loomy-Client`、`X-Loomy-Kernel`（执行类 POST）、每轮 traceparent、
// `ChatId`/`MsgId`/`TurnId`、持久设备 ID；Anthropic 另加 `anthropic-version`。
// 官方 2.0 全仓没有 `token` / `loomy-version` / `X-Session-Affinity` / `$comment`，故不再发。

/** 每轮一个 `chat-<uuid>`（对照官方 requestContext 铸造）。 */
const newChatId = () => `chat-${randomUUID()}`

const newTraceparent = () => {
  const trace = randomUUID().replaceAll('-', '')
  const span = randomUUID().replaceAll('-', '').slice(0, 16)
  return `00-${trace}-${span}-01`
}

const headerId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._~:-]{0,255}$/.test(value) ? value : ''

function workspaceChatHeaders(credential, { turnId, protocol, chatId } = {}) {
  const messageId = `msg-${randomUUID()}`
  const turn = headerId(turnId) || `turn-${randomUUID()}`
  return new Headers({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${tokenOf(credential)}`,
    [CLIENT_HEADER]: DESKTOP_CLIENT,
    [KERNEL_HEADER]: KERNEL_IDENTITY,
    traceparent: newTraceparent(),
    ChatId: headerId(chatId) || newChatId(),
    MsgId: messageId,
    TurnId: turn,
    ...(credential.device_id ? { 'X-Loomy-Device-ID': credential.device_id } : {}),
    ...(protocol === 'anthropic-messages' ? { 'anthropic-version': '2023-06-01' } : {}),
  })
}

// DSH 规范档位 → Loomy 接受的私档位（远端最高 xhigh）。
function privateEffortFor(effort) {
  if (effort === 'off' || effort === 'none') return 'none'
  if (['low', 'medium', 'high', 'xhigh'].includes(effort)) return effort
  if (effort === 'minimal') return 'low'
  if (effort === 'max') return 'xhigh'
  return undefined
}

const clipText = (value, max) => {
  const chars = [...String(value ?? '').trim()]
  return chars.length <= max ? chars.join('') : [...chars.slice(0, max - 1), '…'].join('')
}

/** `auto` 模型的原话提示（官方 `loomy_auto` 契约）：只取用户自己写的话。 */
function workspaceAutoHint(messages) {
  const texts = (Array.isArray(messages) ? messages : []).flatMap(message => {
    if (message?.role !== 'user') return []
    const content = message.content
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
        : ''
    const trimmed = text.trim()
    return trimmed ? [trimmed] : []
  })
  return {
    user_text: clipText(texts.at(-1) ?? '', 4000),
    prev_user_text: clipText(texts.length > 1 ? texts.at(-2) : '', 500),
    attachments: [],
  }
}

/**
 * 2.0 请求体：透传内核构造的 body（pi 已是官方同族 SDK），只补 `stream` /
 * `stream_options` / 思考档方言 / `auto` 提示。
 */
function buildWorkspaceChatBody(parsed, { protocol, effort } = {}) {
  const body = record(parsed) ? { ...parsed } : {}
  if (protocol === 'anthropic-messages') return body
  const mapped = typeof effort === 'string' ? privateEffortFor(effort) : undefined
  if (mapped !== undefined) body.reasoning_effort = mapped
  if (body.model === 'auto' && !Object.hasOwn(body, 'loomy_auto')) body.loomy_auto = workspaceAutoHint(body.messages)
  return body
}

/** 仅此用户主动检测会发送身份问询，无会话历史、无预设答案，也不继承用户的思考偏好。 */
async function sendRouteProbe(handle, credential, model, guard) {
  const headers = workspaceChatHeaders(credential, { protocol: 'openai-completions' })
  const body = buildWorkspaceChatBody({
    model, messages: [{ role: 'user', content: '你是什么模型？请只回答你的模型名称和版本。' }],
    max_tokens: 512, stream: false,
  }, { protocol: 'openai-completions', effort: 'off' })
  const budget = AbortSignal.timeout(handle.routeProbeTimeoutMs ?? 30_000)
  const signal = AbortSignal.any([guard, budget])
  try {
    const response = await handle.fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal,
    })
    const payload = await inferenceJson(response.body, signal, 128 * 1024)
    signal.throwIfAborted()
    const failure = classifyFailure(response, payload)
    return { turnId: headers.get('TurnId'), payload, failure: failure === 'restricted' ? 'forbidden' : failure || (!payload ? 'unknown' : '') }
  } catch (error) {
    guard.throwIfAborted()
    if (budget.aborted) return { failure: 'unknown', reason: 'probe-timeout' }
    throw error
  }
}

async function routeStatus(handle) {
  const credential = await handle.getCredential()
  if (!credential) return { routeObservation: routeObservation('missing-credential') }
  const store = await routeStoreFor(handle)
  const phase = store.work.get(routeAccountId(handle, credential))?.phase
  return { ...(phase ? { phase } : {}), routeObservation: accountRoute(store, handle, credential) }
}

async function blockedRoute(handle) {
  const credential = await handle.getCredential()
  if (!credential) return undefined
  const recent = await routeObservationFor(handle, credential)
  if (recent?.status === 'restricted') return recent
  if (recent?.avoidanceUntil > Date.now()) {
    return { status: 'restricted', checkedAt: recent.avoidanceUntil - LOOMY_ROUTE_TTL_MS, reason: 'previous-detection' }
  }
}

async function checkRoute(handle, options = {}) {
  const guard = AbortSignal.any([options.signal, handle.signal].filter(Boolean))
  guard.throwIfAborted()
  const initial = await handle.getCredential()
  if (!initial) return routeObservation('missing-credential')
  const store = await routeStoreFor(handle)
  const accountId = routeAccountId(handle, initial)
  if (store.work.has(accountId)) throw new Error('路由检测已在运行')
  const work = { phase: 'preflight' }
  store.work.set(accountId, work)
  let requestedModel
  // 只在读取已绑定本次请求的证据时投影 requestedModel，缺目录不伪造一次出站。
  const result = (status, extra = {}) => routeObservation(status, { ...(requestedModel ? { requestedModel } : {}), ...extra })
  const measure = async () => {
    const catalog = await fetchCatalog(handle, { signal: guard, probe: true })
    guard.throwIfAborted()
    if (catalog === null) return result('unknown', { reason: 'catalog-unavailable' })
    const model = probeModelFromCatalog(catalog)
    if (!model) return result('catalog-missing', { reason: 'no-probe-model' })
    let credential = await handle.getCredential()
    if (credential?.website_session !== initial.website_session || credential?.userid !== initial.userid) throw new Error('探测账号已变化')
    guard.throwIfAborted()
    work.phase = 'response'
    requestedModel = model
    let probe = await sendRouteProbe(handle, credential, model, guard)
    if (probe.failure === 'expired' && credential.website_session) {
      // 只有上游明确拒绝了模型票才换票再试；不重放超时、限流或已成功的探针。
      credential = await ensureCredential(handle, credential, guard, true)
      probe = await sendRouteProbe(handle, credential, model, guard)
    }
    guard.throwIfAborted()
    if (probe.failure) return result(probe.failure, probe.reason ? { reason: probe.reason } : {})
    const reportedModel = probeSelfReportedModel(probe.payload)
    if (reportedModel) {
      const lowSignal = !isLoomyNonTargetReport(reportedModel)
      return result(lowSignal ? 'restricted' : 'ready', { reportedModel, reason: lowSignal ? 'self-report-spark' : 'self-report-non-target' })
    }
    // 自报缺乏鉴别力时只查这次成功请求的 TurnId。不取“最近一笔”，也不在后台继续查。
    work.phase = 'ledger'
    let data
    try {
      data = await workspaceRequest(handle.fetch, `/api/workspace/points/by-turn?turnId=${encodeURIComponent(probe.turnId)}`, {
        cookie: credential.website_session, signal: guard, timeoutMs: 5_000,
      })
    } catch (error) {
      guard.throwIfAborted()
      const reason = ({ 401: 'ledger-cookie-invalid', 403: 'ledger-forbidden', 402: 'ledger-payment-required', 429: 'ledger-rate-limited' })[error?.status]
      return result('unknown', { reason: reason ?? 'ledger-unavailable' })
    }
    guard.throwIfAborted()
    const servedModel = servedModelFromTurn(data, probe.turnId)
    const verdict = routeLedgerVerdict(servedModel)
    if (verdict === 'unknown') return result('unknown', { reason: data?.found === false ? 'ledger-not-ready' : 'ledger-unverified' })
    return result(verdict, { servedModel, reason: verdict === 'restricted' ? 'ledger-reroute' : 'ledger-model' })
  }
  try {
    let observation
    try { observation = await measure() } catch (error) {
      guard.throwIfAborted()
      const status = ({ 401: 'expired', 403: 'forbidden', 429: 'rate-limited', 402: 'exhausted' })[error?.status] ?? 'unknown'
      observation = result(status)
    }
    // 本轮的读取、提交和持久化失败互不混淆；已取消、被替换的账号不记结论。
    return await recordRouteObservation(store, handle, initial, observation, guard)
  } finally { store.work.delete(accountId) }
}

function failureResponse(status, message, headers = {}) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })
}

// 弱引用只标记我们刚生成的响应。不要向 SDK/日志透传上游信封、作用域或未知头。
const scopedLimits = new WeakMap()
const LIMIT_TEXT_FIELDS = new Set(['scope', 'message', 'desc', 'requestId', 'request_id', 'traceId', 'trace_id'])
const POINTS_REFUSAL_CODES = new Set(['0', '000000', '402', 'PAYMENT_REQUIRED'])
function pureRefusalEnvelope(value, codes, top = true) {
  // 正面确认这是一份纯拒单，而不是靠穷举风控码或扫描文案。带结构化风控/共享原因、
  // 输出/用量（包括空 choices 或零 usage），或尚不认识的嵌套载荷时都不能证明未执行。
  return record(value) && Object.entries(value).every(([key, v]) => {
    if (key === 'error') return top && pureRefusalEnvelope(v, codes, false)
    if (key === 'code') return (typeof v === 'string' || Number.isInteger(v)) && codes.has(String(v))
    if (key === 'type' || key === 'reason') return typeof v === 'string' && codes.has(v.toUpperCase())
    if (key === 'success') return v === false
    if (key === 'data' || key === 'param') return v === null
    return LIMIT_TEXT_FIELDS.has(key) && typeof v === 'string'
  })
}
function coreLimitScope(response, data) {
  if (!pureRefusalEnvelope(data, LIMIT_CODES)) return 'provider'
  const error = data.error
  if (data.code === undefined && error?.code === undefined) return 'provider'
  const scopes = [data?.scope, error?.scope, response.headers.get('x-ratelimit-scope')]
    .filter(scope => scope != null).map(scope => typeof scope === 'string' ? scope.trim().toLowerCase() : '')
  // 通用 RATE_LIMITED/429 不证明是账号限流。作用域欠缺、矛盾或是共享窗口，一律不换号。
  if (!scopes.length || !scopes.every(scope => scope === scopes[0])) return 'provider'
  if (scopes[0] === 'account' || scopes[0] === 'user') return 'account'
  return scopes[0] === 'account-model' ? 'account-model' : 'provider'
}
function limitedResponse(retryMs, scope = 'provider') {
  const response = failureResponse(429, 'Loomy 请求过于频繁，请稍后重试。',
    retryMs === undefined ? {} : { 'retry-after': String(retryMs / 1000) })
  scopedLimits.set(response, scope)
  return response
}

// Request/ReadableStream 只读一次，不反复 clone/tee；超限、不认识的格式都不能降级为空请求。
async function inferenceJson(raw, signal, maxBytes) {
  try {
    if (raw instanceof ReadableStream) {
      const reader = raw.getReader(), parts = []
      const cancel = () => { void reader.cancel().catch(() => {}) }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        let bytes = 0
        for (;;) {
          signal.throwIfAborted()
          const { value, done } = await reader.read()
          signal.throwIfAborted()
          if (done) break
          if (!(value instanceof Uint8Array) || (bytes += value.byteLength) > maxBytes) { cancel(); return null }
          parts.push(value)
        }
        raw = Buffer.concat(parts, bytes)
      } finally { signal.removeEventListener('abort', cancel); reader.releaseLock() }
    }
    if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
      if (raw.byteLength > maxBytes) return null
      raw = new TextDecoder('utf-8', { fatal: true }).decode(raw)
    }
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > maxBytes) return null
    const parsed = JSON.parse(raw)
    return record(parsed) ? parsed : null
  } catch { signal.throwIfAborted(); return null }
}

async function createTransport(handle) {
  let credential = await handle.getCredential()
  if (!credential) throw new Error('Loomy 凭据缺失')
  return { async fetch(input, init, context) {
    const req = input instanceof Request ? input : null
    if ((init?.method ?? req?.method ?? 'POST') !== 'POST') throw new Error('Loomy 推理地址无效')
    // 传输预算从解析请求和续期前起算。
    const budget = AbortSignal.timeout(handle.routeTimeoutMs ?? 300_000)
    const signal = AbortSignal.any([init?.signal ?? req?.signal, handle.signal, budget].filter(Boolean))
    signal.throwIfAborted()
    const parsed = await inferenceJson(init?.body ?? req?.body, signal, 64 * 1024 * 1024)
    if (!parsed) return failureResponse(400, 'Loomy 推理请求格式无效。')
    try {
      credential = await ensureCredential(handle, credential, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (error?.status === 403) return failureResponse(403, 'Loomy 已限制此账号调用，请按官网提示处理。')
      if (error?.status === 429) return limitedResponse(error.retryAfterMs)
      if (Number.isInteger(error?.status) && error.status >= 500) return failureResponse(502, 'Loomy 登录服务暂不可用，请稍后重试。')
      return failureResponse(401, 'Loomy 登录已失效，请重新登录。')
    }
    if (credential.auth_mode !== 'workspace') {
      return failureResponse(401, 'Loomy 旧版登录态已不再支持，请重新登录。')
    }
    const expiresAt = credentialExpiresAtMs(credential)
    if (expiresAt !== undefined && expiresAt <= Date.now()) return failureResponse(401, 'Loomy 登录已失效，请重新登录。')
    // 官方 2.0 按目录逐模型声明协议：OpenAI Chat 走 `/chat/completions`，
    // Anthropic Messages 走 `/messages`（同基址，另加 `anthropic-version`）。
    const api = context?.model?.api === 'anthropic-messages' || context?.row?.protocol === 'anthropic-messages'
      ? 'anthropic-messages' : 'openai-completions'
    const target = api === 'anthropic-messages' ? `${BASE_URL}/messages` : `${BASE_URL}/chat/completions`
    const effort = context?.request?.reasoningEffort
    const selectedEffort = context?.row?.efforts?.includes(effort) ? effort : undefined
    const payload = buildWorkspaceChatBody(parsed, { protocol: api, effort: selectedEffort })
    const headers = workspaceChatHeaders(credential, { protocol: api, chatId: context?.request?.sessionId })
    // 普通对话既不解析身份，也不在传输超时后查账、改写手测结果。
    signal.throwIfAborted()
    const response = await handle.fetch(target, { ...init, method: 'POST', headers, body: JSON.stringify(payload), redirect: 'error', signal })

    if (signal.aborted) { void response.body?.cancel().catch(() => {}); signal.throwIfAborted() }
    if (response.ok && isSse(response)) return response
    // 非 SSE 不向 SDK 暴露上游报文。只读一份；HTTP 错误不能借信封的文字变成可轮换的拒单。
    let data = null
    const type = response.headers.get('content-type') ?? ''
    if ([200, 402, 429].includes(response.status) && !isSse(response)
        && (!type || /(?:\/|\+)json(?:[;\s]|$)/i.test(type)) && Number(response.headers.get('content-length')) <= 1024 * 1024) {
      data = await inferenceJson(response.body, signal, 1024 * 1024)
    } else { void response.body?.cancel().catch(() => {}) }
    signal.throwIfAborted()
    const failure = classifyFailure(response, data)
    if (failure === 'expired') {
      // 官方 Core 401 只触发一次官网换票，供后续请求使用；当前模型写请求不重放。
      let refreshed = false
      try {
        const next = await ensureCredential(handle, credential, signal, true)
        refreshed = next !== credential
        credential = next
      } catch (error) {
        signal.throwIfAborted()
        // 这次 Core 已返回 401；仅报告换票的限速，绝不据此重放模型写请求。
        if (error?.status === 429) return limitedResponse(error.retryAfterMs)
      }
      return failureResponse(401, refreshed
        ? 'Loomy 模型会话已更新，请重试本次请求。'
        : 'Loomy 登录已失效，请重新登录。')
    }
    if (failure === 'restricted') return failureResponse(403, 'Loomy 已限制此账号调用，请按官网提示处理。')
    if (failure === 'rate-limited') {
      return limitedResponse(parseRetryAfterMs(response.headers.get('retry-after')), coreLimitScope(response, data))
    }
    if (failure === 'exhausted') {
      // 402 或积分文案不能掩盖同一响应里的输出、工具、用量或未知载荷。只读到纯
      // 拒单（或无正文的 HTTP 402）才允许轮换；否则按未确认结束，不再投递本轮。
      if (!(response.status === 402 && response.body === null) && !pureRefusalEnvelope(data, POINTS_REFUSAL_CODES)) {
        return failureResponse(502, 'Loomy 未返回可核实的积分拒单，本次请求未重发。')
      }
      const scopes = [data?.scope, data?.error?.scope, response.headers.get('x-ratelimit-scope')].filter(scope => scope != null)
      if (scopes.some(scope => !['account', 'user', 'account-model'].includes(String(scope).toLowerCase().trim()))) {
        return limitedResponse(parseRetryAfterMs(response.headers.get('retry-after')))
      }
      // 额度耗尽是**账号级**事实（每日积分按 UTC+8 自然日重置）：转成带
      // retry-after 的 429 并标记账号级，让管理器冷却该账号并换号
      // （与 magpie 各渠道「额度拒单 → 429 换号」同口径；402 原样返回时
      // 上层不换号，坏号会一直挡在队首）。路由检测仍按 402 分类，不受影响。
      const retryMs = nextUtc8DayStartMs() - Date.now()
      const refused = failureResponse(429, 'Loomy 当前账号积分不足，已切换账号或待每日积分重置。',
        { 'retry-after': String(Math.max(1, Math.ceil(retryMs / 1000))) })
      scopedLimits.set(refused, 'account')
      return refused
    }
    return failureResponse(502, 'Loomy 未返回可用的流式响应。')
  } }
}

const isSse = response => /^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '')

export const loomySpec = Object.freeze({
  projectRouteObservation,
  id: 'loomy', title: 'Loomy', baseUrl: BASE_URL, protocol: 'openai-completions',
  authMethods: ['browser', 'sms', 'credential'],
  credentialHint: 'Loomy 官网会话 Cookie（loomy_web_session 的值），或 {"website_session":"…"}',
  fallbackModels, sanitizeCredential, parseCredential, fetchModels: fetchCatalog, fetchUsage, createTransport,
  checkRoute, routeStatus, blockedRoute,
  checkin, checkinStatus, checkinBusinessDate, checkinResetHour: 0, checkinRequiresBusinessDate: true, acceptEmptyCatalog: true,
  // 目录按账号取并集：上游按账号下发模型集合，两个账号可见的模型可能不同。
  catalogUnion: true, pauseDisabledAccounts: true,
  rateLimitScope: response => scopedLimits.get(response) ?? 'provider', rateLimitAccountAttempts: 8,
  // 停用渠道保留既有离线研究契约：provider 级频控、5xx、网络、鉴权失败与额度文案均不改变重试行为。
  retryProviderRateLimit: false, retryServerErrors: false, retryAuthErrors: false,
  retryNetworkErrors: false, retryQuotaText: false,
  compat: { supportsStore: false, supportsReasoningEffort: true, thinkingFormat: 'openai' },
  offEffortWire: 'none',
  loginWithBrowser,
  beginSmsLogin,
  completeSmsLogin,
})

export const __testing = {
  setCookieLogin(fn) { openCookieLogin = fn ?? launchIsolatedBrowserCookieLogin },
  parseLoomyModels,
  sanitizeCredential,
  workspaceChatHeaders,
  buildWorkspaceChatBody,
  exchangeModelSession,
  workspaceCredentialFromCookie,
  workspaceHeaders,
  workspaceLogin,
  websiteCookieFrom,
  smsOwnerCookieFrom,
  isLoomyWebsiteCookie,
  maskPhone,
  beginSmsLogin,
  completeSmsLogin,
  checkRoute,
  routeStatus,
  blockedRoute,
  workspaceAutoHint,
  wallet,
  loginWithBrowser,
  renewalAuth: credential => (credential?.website_session ? { cookie: credential.website_session } : null),
  newChatId,
  newTraceparent,
  privateEffortFor,
  businessHeaders,
  BASE_URL,
  DESKTOP_CLIENT,
  KERNEL_IDENTITY,
}
