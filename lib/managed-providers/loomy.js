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
import { setTimeout as delay } from 'node:timers/promises'
import { launchIsolatedBrowserCookieLogin, openSystemBrowser } from '../browser-login.js'
import { parseRetryAfterMs } from '../retry-after.js'
import { catalogItems, parseLoomyModels } from './loomy-catalog.js'
import { beginLoomySms, normalizeLoomyPhone, normalizeLoomySmsCode, validLoomySmsMessageId } from './loomy-sms.js'
import { deferredRouteVerdict, modelFamilyOf, routeObservation, servedModelFromTurn } from './loomy-route.js'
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
const ROUTE_STATE_TTL_MS = 24 * 60 * 60_000
const ROUTE_RECHECK_MS = 35 * 60_000
const ROUTE_PROBE_MODEL = 'DeepSeek-V4.1-Flash'
const ROUTE_BY_TURN_DELAYS_MS = [0, 500, 1500, 3000]
// 延迟补判（实测：受限账号晚高峰 TTFT 可超 60s，台账最终一致，数小时后仍能查到落账）。
// 每个绝对偏移只发一次只读 by-turn GET；30 分钟是预算上界，不是「必然落账」的保证。
const ROUTE_DEFERRED_DELAYS_MS = [60_000, 180_000, 600_000, 1_800_000]
const ROUTE_DEFERRED_WINDOW_MS = ROUTE_DEFERRED_DELAYS_MS.at(-1)
// 跨账号并发上限与抖动：补判是后台只读复查，不能齐射上游。
const ROUTE_DEFERRED_MAX_INFLIGHT = 2
let deferredReadsInFlight = 0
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

const ROUTE_STATUSES = new Set(['ready', 'catalog-missing', 'restricted', 'expired', 'rate-limited', 'exhausted', 'missing-credential', 'unknown'])
const routeKey = handle => handle.stateDir ?? handle.transportScope ?? handle.entry?.id ?? 'default'
const routeAccountId = (handle, credential) => handle.entry?.id ?? credential?.userid ?? 'default'

// 路由证据代次：手测开始递增；出站推理只读取当前代次。凭据用官网 Cookie 哈希锚定 ——
// 换票（同 Cookie 新短票）不改代次，重登（新 Cookie）使旧任务自然失效。
// 同代允许 pending→终态（手测自己写的 unknown 不会否决自己的补判）；
// 跨代/跨登录的迟到证据一律不得覆盖新结论。
const websiteKeyOf = credential => createHash('sha256').update(String(credential?.website_session ?? '')).digest('hex').slice(0, 16)
function nextRouteEpoch(store, accountId, credential) {
  const seq = (store.epochs.get(accountId)?.seq ?? 0) + 1
  const token = { seq, websiteKey: websiteKeyOf(credential) }
  store.epochs.set(accountId, token)
  return token
}
function currentRouteEpoch(store, accountId, credential) {
  return store.epochs.get(accountId) ?? nextRouteEpoch(store, accountId, credential)
}
function routeEpochCurrent(store, accountId, token, credential) {
  const current = store.epochs.get(accountId)
  return Boolean(token && current && current.seq === token.seq &&
    current.websiteKey === token.websiteKey && websiteKeyOf(credential) === token.websiteKey)
}

function storedRouteObservation(value) {
  const status = value?.status ?? (value?.verdict === 'routed' ? 'restricted' : value?.verdict === 'clean' ? 'ready' : undefined)
  if (!ROUTE_STATUSES.has(status) || !Number.isSafeInteger(value?.checkedAt) || value.checkedAt <= 0) return undefined
  return {
    status,
    checkedAt: value.checkedAt,
    ...(typeof value.servedModel === 'string' && value.servedModel.length <= 160 ? { servedModel: value.servedModel } : {}),
    ...(typeof value.reason === 'string' && value.reason.length <= 64 ? { reason: value.reason } : {}),
  }
}

async function routeStoreFor(handle) {
  const key = routeKey(handle)
  if (routeStores.has(key)) return routeStores.get(key)
  if (routeStoreLoads.has(key)) return routeStoreLoads.get(key)
  const load = (async () => {
    // deferred / epochs 只存内存：重启后不保留假 pending，磁盘只恢复结论与正常 TTL。
    const store = { version: 1, accounts: {}, byUserId: {}, work: new Map(), deferred: new Map(), epochs: new Map() }
    if (handle.stateDir) {
      try {
        const saved = JSON.parse(await readFile(join(handle.stateDir, ROUTE_STATE_FILE), 'utf8'))
        for (const [id, value] of Object.entries(saved?.accounts ?? {})) {
          const observation = storedRouteObservation(value)
          if (observation) store.accounts[id] = observation
        }
        for (const [id, value] of Object.entries(saved?.byUserId ?? {})) {
          const observation = storedRouteObservation(value)
          if (observation) store.byUserId[id] = observation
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
      await writeFile(temporary, JSON.stringify({ version: 1, accounts: store.accounts, byUserId: store.byUserId }), { mode: 0o600 })
      await rename(temporary, filename)
    } finally { await unlink(temporary).catch(() => {}) }
  })
  routeWrites.set(key, write)
  return write
}

async function routeObservationFor(handle, credential) {
  const store = await routeStoreFor(handle)
  const byAccount = store.accounts[handle.entry?.id]
  const userId = credential?.userid || handle.entry?.uid
  const observation = byAccount || (userId ? store.byUserId[userId] : undefined)
  // 受限/会话过期结论超过 TTL 后同时从 UI 与避让判断消失，避免旧标签和实际选号口径分叉。
  if (observation && ['restricted', 'expired'].includes(observation.status)) {
    const age = Date.now() - observation.checkedAt
    if (age > ROUTE_STATE_TTL_MS) {
      // 例外：补判在途时，刚过期的受限结论在绝对上限（TTL+补判窗口，不续租）内继续参与避让。
      // 过期很久的旧磁盘结论不随首次 pending 复活；expired 是可续期诊断，不参与保持。
      const accountId = routeAccountId(handle, credential)
      if (observation.status === 'restricted' && store.deferred.has(accountId) &&
        age <= ROUTE_STATE_TTL_MS + ROUTE_DEFERRED_WINDOW_MS) return observation
      return undefined
    }
  }
  return observation
}

async function recordRouteObservation(handle, credential, observation, token) {
  const store = await routeStoreFor(handle)
  const accountId = routeAccountId(handle, credential)
  const previous = await routeObservationFor(handle, credential)
  // 代次校验放在最后一个 await 之后、改内存之前：异步检查与写入之间无竞态窗口。
  if (token && !routeEpochCurrent(store, accountId, token, credential)) return previous
  // 只有新的 ready 或更新的受限证据可以改变仍有效的受限结论；未核实/限流/耗尽不能抹掉它。
  if (previous?.status === 'restricted' && observation.status !== 'ready' && observation.status !== 'restricted') return previous
  if (handle.entry?.id) store.accounts[handle.entry.id] = observation
  const userId = credential?.userid || handle.entry?.uid
  if (userId) store.byUserId[userId] = observation
  await persistRouteStore(handle, store)
  return observation
}

function activeRouteObservation(observation) {
  // TTL 与补判保持已由 routeObservationFor 统一裁决，这里不再二次判 TTL（避免分叉）。
  return observation?.status === 'restricted' ? observation : undefined
}

function cancelDeferredLedger(store, accountId) {
  const entry = store.deferred.get(accountId)
  if (!entry) return
  store.deferred.delete(accountId)
  entry.controller.abort()
}

/**
 * 安排延迟台账补判（只读 by-turn，绝不重放推理探测）。
 * - 手测（manual）：取代旧任务，窗口从此刻起算；
 * - 出站超时（background）：手测在跑则不种（手测自带证据）；已有任务则合并 ——
 *   只更新 turn/代次，不刷新窗口；每账号恒只有一个任务。
 * 返回 entry（供测试与状态查询），任务本体后台运行，清理在 finally 按身份比对。
 */
async function scheduleDeferredLedger(handle, credential, { turnId, model, token }, { manual = false } = {}) {
  if (!turnId || !modelFamilyOf(model)) return undefined
  const store = await routeStoreFor(handle)
  const accountId = routeAccountId(handle, credential)
  const existing = store.deferred.get(accountId)
  if (!manual) {
    if (store.work.has(accountId)) return undefined
    if (existing) {
      existing.turnId = turnId
      existing.model = model
      existing.token = token
      return existing
    }
  } else if (existing) {
    cancelDeferredLedger(store, accountId)
  }
  const controller = new AbortController()
  const signal = AbortSignal.any([handle.signal, controller.signal].filter(Boolean))
  const entry = { turnId, model, token, controller, startedAt: Date.now(), task: null }
  store.deferred.set(accountId, entry)
  const delays = Array.isArray(handle.routeDeferredDelaysMs) ? handle.routeDeferredDelaysMs : ROUTE_DEFERRED_DELAYS_MS
  entry.task = runDeferredLedger(handle, credential, entry, signal, delays).catch(() => {}).finally(() => {
    if (store.deferred.get(accountId) === entry) store.deferred.delete(accountId)
  })
  return entry
}

async function runDeferredLedger(handle, credential, entry, signal, delays) {
  const store = await routeStoreFor(handle)
  const accountId = routeAccountId(handle, credential)
  for (const base of delays) {
    if (signal.aborted || store.deferred.get(accountId) !== entry) return
    // 抖动 ±10%：多账号补判不齐射；偏移是绝对预算，合并任务不续租。
    const wait = Math.max(0, Math.round(base * (0.9 + Math.random() * 0.2)))
    try { await delay(wait, undefined, { signal, ref: false }) } catch { return }
    if (signal.aborted || store.deferred.get(accountId) !== entry) return
    // 本 attempt 的 turn/模型/代次在查询前取定，合并写入不影响正在进行的这一轮。
    const { turnId, model, token } = entry
    if (!routeEpochCurrent(store, accountId, token, credential)) return
    if (handle.isAccountPresent && !(await handle.isAccountPresent().catch(() => false))) return
    if (handle.isAccountCurrent && !(await handle.isAccountCurrent().catch(() => false))) return
    if (deferredReadsInFlight >= ROUTE_DEFERRED_MAX_INFLIGHT) continue
    let served
    deferredReadsInFlight += 1
    try {
      const data = await workspaceRequest(handle.fetch, `/api/workspace/points/by-turn?turnId=${encodeURIComponent(turnId)}`, {
        cookie: credential.website_session,
        signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      })
      served = servedModelFromTurn(data)
    } catch (error) {
      if (signal.aborted) return
      // 401/403/402 终止且不换票；429 本轮停止（遵预算，不追加重试）。
      if ([401, 403, 402, 429].includes(error?.status)) return
      // 无状态码的普通 Error 是本地拒绝（账号停用/渠道关闭/冷却），不是台账临时故障。
      if (!error?.status && error?.name === 'Error') return
      continue // 网络/5xx/未落账：不判，等下一个偏移
    } finally {
      deferredReadsInFlight -= 1
    }
    if (!served) continue
    const current = await handle.getCredential().catch(() => null)
    if (!current || current.userid !== credential.userid) return
    if (!routeEpochCurrent(store, accountId, token, current)) return
    const previous = await routeObservationFor(handle, current)
    const verdict = deferredRouteVerdict(model, served, previous?.status)
    if (!verdict) return
    await recordRouteObservation(handle, current, routeObservation(verdict, {
      servedModel: served,
      reason: verdict === 'ready' ? 'ledger-model' : 'ledger-reroute',
    }), token)
    return
  }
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
    windows.push({ name: '每日赠送', balance: daily, unit: '积分', ...(limit !== null && limit > 0 && daily <= limit
      ? { limit, amount: limit - daily, used: (limit - daily) / limit * 100 } : {}) })
  }
  if (permanent !== null) windows.push({ name: '永久积分', balance: permanent, unit: '积分' })
  return { balance, windows }
}

async function fetchCatalog(handle, { signal }) {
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
    return parseLoomyModels(body)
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
    return { ...wallet({ data }), unit: '积分', ...(route ? { routeObservation: route } : {}) }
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

/**
 * 2.0 每日积分领取（官方 Workspace `POST /api/workspace/points/daily-check-in`）。
 *
 * 只认上游回执：`dailyCheckIn.status === 'claimed'` 且业务日是今天才算领取成功。
 * 官网要求安全验证（GT4）时不假装成功，交回明确错误让用户去官网处理。
 */
async function checkin(handle, { signal } = {}) {
  const credential = await handle.getCredential()
  if (!credential) throw new Error('Loomy 凭据缺失')
  if (credential.auth_mode !== 'workspace') throw new Error('该账号不是 2.0 登录态，请重新登录')
  const businessDate = checkinBusinessDate()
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
      // 429 是明确拒单，可以撤预留转退避重试；408/5xx 可能已写到上游，必须保留 pending 查 summary。
      if (error.status === 429) return { outcome: 'failed', retryable: true, unsubmitted: true }
      if (error.status === 408 || error.status >= 500) return { outcome: 'pending', pendingReason: 'no-response' }
      if (error.status >= 200 && error.status < 300) return { outcome: 'pending', pendingReason: 'response-unconfirmed' }
      return { outcome: 'failed' }
    }
    // 网络中断/超时/响应无法确认：保留 pending，绝不伪装成未提交而重放。
    return { outcome: 'pending', pendingReason: 'no-response' }
  }
  const state = dailyCheckInOf(data)
  if (!state) return { outcome: 'pending', pendingReason: 'response-unconfirmed' }
  if (state.status === 'inactive') return { outcome: 'ineligible' }
  if (state.status !== 'claimed') return { outcome: 'failed' }
  if (state.businessDate !== businessDate) return { outcome: 'failed' }
  return { outcome: 'claimed', ...(state.amount !== undefined ? { credit: state.amount } : {}) }
}

/** 只读核实：官网 summary 的 `dailyCheckIn`，不发领取请求。 */
async function checkinStatus(handle, { signal } = {}) {
  const credential = await handle.getCredential()
  if (!credential) return { outcome: 'failed' }
  if (credential.auth_mode !== 'workspace' || !credential.website_session) return { outcome: 'failed' }
  try {
    const data = await workspaceRequest(handle.fetch, WEBSITE_POINTS_PATH, { cookie: credential.website_session, signal })
    const state = dailyCheckInOf(data)
    if (!state) return { outcome: 'failed' }
    if (state.status === 'inactive') return { outcome: 'ineligible' }
    if (state.status !== 'claimed' || state.businessDate !== checkinBusinessDate()) return { outcome: 'not-claimed' }
    return { outcome: 'done', ...(state.amount !== undefined ? { credit: state.amount } : {}) }
  } catch { return { outcome: 'failed' } }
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

async function readServedModelFromTurn(handle, credential, { turnId, signal }) {
  const timeout = AbortSignal.timeout(8_000)
  const guard = signal ? AbortSignal.any([signal, timeout]) : timeout
  for (const wait of ROUTE_BY_TURN_DELAYS_MS) {
    if (wait) await delay(wait, undefined, { signal: guard })
    try {
      const data = await workspaceRequest(handle.fetch, `/api/workspace/points/by-turn?turnId=${encodeURIComponent(turnId)}`, {
        cookie: credential.website_session,
        signal: guard,
      })
      const served = servedModelFromTurn(data)
      if (served) return served
    } catch (error) {
      if (signal?.aborted) throw error
      if ([401, 403, 429, 402].includes(error?.status)) throw error
      // 未落账、短暂网络错误与 5xx：只重试这条只读查询，绝不重放推理探测。
    }
  }
  return undefined
}

function probeModelFromCatalog(catalog) {
  if (!Array.isArray(catalog)) return undefined
  const rows = catalog.filter(row => typeof row?.id === 'string' && row.id.length > 0 &&
    (!row.protocol || row.protocol === 'openai-completions'))
  return rows.find(row => row.id === ROUTE_PROBE_MODEL && modelFamilyOf(row.id))?.id
    ?? rows.find(row => modelFamilyOf(row.id))?.id
}

async function sendRouteProbe(handle, credential, model, guard, turnId) {
  // TurnId 在提交前铸造并交回调用方：超时拿不到返回值时，补判仍能用同一个 turn 查台账。
  const headers = workspaceChatHeaders(credential, { protocol: 'openai-completions', turnId })
  const body = buildWorkspaceChatBody({
    model,
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 1,
    stream: false,
  }, { protocol: 'openai-completions', effort: 'off' })
  const budget = AbortSignal.timeout(handle.routeProbeTimeoutMs ?? 30_000)
  let response
  try {
    response = await handle.fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST', headers, body: JSON.stringify(body), redirect: 'error',
      signal: AbortSignal.any([guard, budget]),
    })
  } catch (error) {
    if (guard.aborted) throw error
    // 只认「本地预算先赢」的超时；异常名不充分，外部取消原样上抛。
    if (budget.aborted && error?.name === 'TimeoutError') return { turnId, response: null, failure: '', timedOut: true }
    throw error
  }
  const payload = await response.json().catch(() => null)
  return { turnId, response, failure: classifyFailure(response, payload), timedOut: false }
}

async function routeStatus(handle) {
  const credential = await handle.getCredential()
  if (!credential) return { routeObservation: routeObservation('missing-credential') }
  const store = await routeStoreFor(handle)
  const accountId = routeAccountId(handle, credential)
  const phase = store.work.get(accountId)?.phase ?? (store.deferred.has(accountId) ? 'ledger-pending' : undefined)
  return {
    ...(phase ? { phase } : {}),
    routeObservation: await routeObservationFor(handle, credential),
  }
}

async function blockedRoute(handle) {
  const credential = await handle.getCredential()
  if (!credential) return undefined
  // 模型会话到期可由官网 Cookie 续期，不属于路由受限；续期交给 transport。
  return activeRouteObservation(await routeObservationFor(handle, credential))
}

async function checkRoute(handle, options = {}) {
  options.signal?.throwIfAborted()
  let credential = await handle.getCredential()
  if (!credential) return routeObservation('missing-credential')
  const store = await routeStoreFor(handle)
  const accountId = routeAccountId(handle, credential)
  if (store.work.has(accountId)) throw new Error('路由检测已在运行')
  if (!options.force) {
    const cached = await routeObservationFor(handle, credential)
    if (cached && Date.now() - cached.checkedAt < ROUTE_RECHECK_MS) return cached
  }
  // 手测优先：取消后台补判并递增代次；缓存命中（上面已返回）不动 pending。
  cancelDeferredLedger(store, accountId)
  const epoch = nextRouteEpoch(store, accountId, credential)
  const work = { phase: 'preflight' }
  store.work.set(accountId, work)
  const guard = AbortSignal.any([options.signal, handle.signal].filter(Boolean))
  let refreshed = false
  let probeTurnId = null
  let probeModel = null
  const refreshCoreAfter401 = async () => {
    if (refreshed || !credential.website_session) return false
    refreshed = true
    credential = await ensureCredential(handle, credential, guard, true)
    return true
  }
  // 先种补判再落 unknown：pending 在途时，刚过期的受限结论由 hold 保留，
  // 合并规则（unknown 不能抹受限）随之生效；顺序颠倒会让旧证据先被 TTL 清掉。
  const finish = async (observation, plant = false) => {
    if (plant && probeTurnId && probeModel) {
      await scheduleDeferredLedger(handle, credential, { turnId: probeTurnId, model: probeModel, token: epoch }, { manual: true })
    }
    return await recordRouteObservation(handle, credential, observation, epoch)
  }
  try {
    credential = await ensureCredential(handle, credential, guard)
    const catalog = await fetchCatalog(handle, { signal: guard })
    credential = await handle.getCredential()
    if (!credential) return routeObservation('missing-credential')
    if (catalog === null) return await finish(routeObservation('unknown', { reason: 'catalog-unavailable' }))
    const model = probeModelFromCatalog(catalog)
    if (!model) return await finish(routeObservation('catalog-missing', { reason: 'no-probe-model' }))
    probeModel = model
    work.phase = 'response'
    probeTurnId = `turn-${randomUUID()}`
    let probe = await sendRouteProbe(handle, credential, model, guard, probeTurnId)
    if (probe.failure === 'expired' && await refreshCoreAfter401()) {
      // 401 换票后的新 attempt 只追踪自己的 TurnId（旧 turn 未执行，无台账）。
      probeTurnId = `turn-${randomUUID()}`
      probe = await sendRouteProbe(handle, credential, model, guard, probeTurnId)
    }
    if (probe.timedOut) return await finish(routeObservation('unknown', { reason: 'probe-timeout' }), true)
    if (probe.failure) return await finish(routeObservation(probe.failure))
    if (!probe.response.ok) return await finish(routeObservation('unknown'))
    work.phase = 'ledger'
    let served
    try {
      served = await readServedModelFromTurn(handle, credential, { turnId: probe.turnId, signal: guard })
    } catch (error) {
      if (guard.aborted) throw error
      // Core 探测已成功：官网台账的 401/403 只说明 Cookie 或台账权限异常，不能据此判定模型被改路由。
      // 尤其 401 换 Core bearer 无效（台账仍用原 Cookie），这里不再换票或重放探测。
      const reason = error?.status === 401 ? 'ledger-cookie-invalid'
        : error?.status === 403 ? 'ledger-forbidden'
          : error?.status === 429 ? 'ledger-rate-limited'
            : error?.status === 402 ? 'ledger-payment-required' : 'ledger-unavailable'
      // 台账暂时读不到（网络/5xx/限流）可补判；Cookie/权限/付费异常补判也无意义。
      return await finish(routeObservation('unknown', { reason }), ['ledger-unavailable', 'ledger-rate-limited'].includes(reason))
    }
    if (!served) return await finish(routeObservation('unknown'), true)
    const expected = modelFamilyOf(model)
    const actual = modelFamilyOf(served)
    if (!expected || !actual) return await finish(routeObservation('unknown'))
    const status = expected === actual ? 'ready' : 'restricted'
    return await finish(routeObservation(status, {
      servedModel: served,
      reason: status === 'ready' ? 'ledger-model' : 'ledger-reroute',
    }))
  } catch (error) {
    if (guard.aborted) throw error
    const status = error?.status === 401 ? 'expired'
      : error?.status === 403 ? 'restricted'
        : error?.status === 429 ? 'rate-limited'
          : error?.status === 402 ? 'exhausted' : 'unknown'
    return await finish(routeObservation(status))
  } finally {
    store.work.delete(accountId)
  }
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
function pureLimitEnvelope(value, top = true) {
  // 正面确认这是一份纯拒单，而不是靠穷举风控码或扫描文案。带结构化风控/共享原因、
  // 输出/用量（包括空 choices 或零 usage），或尚不认识的嵌套载荷时都不能证明未执行。
  return record(value) && Object.entries(value).every(([key, v]) => {
    if (key === 'error') return top && pureLimitEnvelope(v, false)
    if (key === 'code') return v === 429 || (typeof v === 'string' && LIMIT_CODES.has(v))
    if (key === 'type' || key === 'reason') return typeof v === 'string' && LIMIT_CODES.has(v.toUpperCase())
    if (key === 'success') return v === false
    if (key === 'data' || key === 'param') return v === null
    return LIMIT_TEXT_FIELDS.has(key) && typeof v === 'string'
  })
}
function coreLimitScope(response, data) {
  if (!pureLimitEnvelope(data)) return 'provider'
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

async function createTransport(handle, { modelId }) {
  let credential = await handle.getCredential()
  if (!credential) throw new Error('Loomy 凭据缺失')
  return { async fetch(input, init, context) {
    const req = input instanceof Request ? input : null
    if ((init?.method ?? req?.method ?? 'POST') !== 'POST') throw new Error('Loomy 推理地址无效')
    // 预算自解析/换票前起算（与既有行为一致）；保留引用以判定「本地预算先赢」。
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
    // 补判对齐实际出站模型（payload.model），不是 descriptor；auto/未知族无鉴别力，不种。
    const outboundModel = typeof payload.model === 'string' && payload.model ? payload.model : modelId
    signal.throwIfAborted()
    let response
    try {
      response = await handle.fetch(target, { ...init, method: 'POST', headers, body: JSON.stringify(payload), redirect: 'error', signal })
    } catch (error) {
      // 只处理「已提交、无确定结果、本地预算先赢」：外部取消/凭据拒绝原样保留，不种补判。
      // 明确边界：SSE 在响应头即返回，流中途停滞不走这个 catch，本机制不覆盖（也不裸监听已成功流）。
      if (budget.aborted && signal.reason === budget.reason && modelFamilyOf(outboundModel)) {
        const store = await routeStoreFor(handle)
        const token = currentRouteEpoch(store, routeAccountId(handle, credential), credential)
        await scheduleDeferredLedger(handle, credential, { turnId: headers.get('TurnId'), model: outboundModel, token }).catch(() => {})
      }
      throw error
    }
    if (signal.aborted) { void response.body?.cancel().catch(() => {}); signal.throwIfAborted() }
    if (response.ok && isSse(response)) return response
    // 非 SSE 不向 SDK 暴露上游报文。只读一份；HTTP 错误不能借信封的文字变成可轮换的拒单。
    let data = null
    const type = response.headers.get('content-type') ?? ''
    if ((response.status === 200 || response.status === 429) && !isSse(response)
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
      // 额度耗尽是**账号级**事实（每日积分按 UTC+8 自然日重置）：转成带
      // retry-after 的 429 并标记账号级，让管理器冷却该账号并换号
      // （与 magpie 各渠道「额度拒单 → 429 换号」同口径；402 原样返回时
      // 上层不换号，坏号会一直挡在队首）。路由检测仍按 402 分类，不受影响。
      const retryMs = nextUtc8DayStartMs() - Date.now()
      const response = failureResponse(429, 'Loomy 当前账号积分不足，已切换账号或待每日积分重置。',
        { 'retry-after': String(Math.max(1, Math.ceil(retryMs / 1000))) })
      scopedLimits.set(response, 'account')
      return response
    }
    return failureResponse(502, 'Loomy 未返回可用的流式响应。')
  } }
}

const isSse = response => /^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '')

export const loomySpec = Object.freeze({
  id: 'loomy', title: 'Loomy', baseUrl: BASE_URL, protocol: 'openai-completions',
  authMethods: ['browser', 'sms', 'credential'],
  credentialHint: 'Loomy 官网会话 Cookie（loomy_web_session 的值），或 {"website_session":"…"}',
  fallbackModels, sanitizeCredential, parseCredential, fetchModels: fetchCatalog, fetchUsage, createTransport,
  checkRoute, routeStatus, blockedRoute,
  checkin, checkinStatus, checkinResetHour: 0, acceptEmptyCatalog: true,
  // 目录按账号取并集：上游按账号下发模型集合，两个账号可见的模型可能不同。
  catalogUnion: true,
  rateLimitScope: response => scopedLimits.get(response) ?? 'provider', rateLimitAccountAttempts: 8,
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
