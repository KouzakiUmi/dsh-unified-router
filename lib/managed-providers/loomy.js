// Loomy（讯飞办公助手）自管多账号渠道规格。
//
// 协议事实（2026-11-29，对照本仓库被删的 vendor 实现与 magpie 最新插件
// `magpie-plugin-loomy-auth` 0.1.36 / `@roadkid/opencode-loomy-auth` 0.2.3）：
// - 登录：微信扫码（本地服务器承载二维码 + 绑定手机号表单）或手机短信验证码；
//   会话固定 14 天，无续期端点；
// - 业务端点（模型/积分）鉴权 = `token` + `Authorization: Bearer` 双头 + 官方客户端 UA；
// - `/chat/completions` 必须携带 `traceparent`（缺失会挂死）、`ChatId`/`MsgId`/`TurnId`、
//   `X-Loomy-Request-Purpose: chat.message`、`InvokeOrigin`、`loomy-version`、
//   `X-Session-Affinity`，请求体带 `$comment` 与 `stream_options`（简化 body 会被 429）；
// - 响应为标准 OpenAI SSE；部分错误是 HTTP 200 + 信封 `{code:"100002"|"020002"}`。
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as waitForLedger } from 'node:timers/promises'
import { openSystemBrowser } from '../browser-login.js'
import { isSseResponse, readSseFrames } from './sse-frames.js'
import {
  observeLoomyStream, modelWasRerouted, routeObservation,
  modelFamilyOf, ledgerModelFamily, pickRouteRecord, servedModelFromTurn,
} from './loomy-route.js'
import {
  LOOMY, LOOMY_CLIENT_BODY_COMMENT, LOOMY_CLIENT_VERSION,
  LOOMY_CLIENT_USER_AGENT, LOOMY_SESSION_TTL_SECONDS,
  startLoomyWechatLoginFlow, newTraceparent,
} from './loomy-login.js'

const BASE_URL = 'https://loomyad.xunfei.cn/api/v1'
const LEDGER_PATH = '/points/records?pageNo=1&pageSize=1&recordType=all'
// 路由检测要读多条扣费记录才能挑出「本次探测落下的那条」，故单独一页。
//
// ⚠ `pageSize` **不能用 10**：实测该形状命中了上游 CDN 的边缘缓存页，同一账号同一
// 时刻返回的是 28 小时前的 total/pageNo（`pageSize=9/11/20` 都是新鲜数据）。用 9
// 既能拿到足够多的记录挑本次落账那条，又绕开了那一格缓存。
const ROUTE_LEDGER_PATH = '/points/records?pageNo=1&pageSize=9&recordType=all'
// 按 turnId 精确回溯「本次调用实际由谁服务」的权威端点（见 servedModelFromTurn）。
const BY_TURN_PATH = '/points/by-turn?turnId='
const BY_TURN_DELAYS_MS = [0, 400, 1200, 2500]
// 会话有效性探针：只读、不产生推理、不扣积分（实测前后 availableBalance 不变）。
const IDENTITY_PATH = '/user/identity'
const REFERENCE_MODEL = 'deepseek-v4.1-flash'
const CLOSED_FOR_MS = 3 * 24 * 60 * 60_000
const CATALOG_EVIDENCE_MS = 35 * 60_000
// 最小探测：只为让台账落下一条真实出站模型记录，回复内容不读、不展示。
const PROBE_MAX_TOKENS = 1
const PROBE_TIMEOUT_MS = 60_000
const ROUTE_LEDGER_DELAYS_MS = [0, 350, 800, 1500]
const ROUTE_LEDGER_TIMEOUT_MS = 8000
const PASSIVE_ROUTE_INTERVAL_MS = 15_000 // At most one verification per account in this interval.

// 官方客户端的 chat UA。
//
// 实测本机 Loomy 0.9.39（`resources/app.asar.unpacked/electron/`）：Electron 主进程
// `llm-completion.js` / `stream-coordinator.js` **都不设置 User-Agent**，chat 请求的 UA
// 由内嵌的 opencode(Bun) 运行时发出，即下面这一串。
// `Loomy|Desktop|Electron|macOS` 是**账号网关（登录）**的 UA（见 loomy-login.js 的
// LOOMY_CLIENT_USER_AGENT），两条链路的 UA 不能混用。
const CLIENT_USER_AGENT = LOOMY_CLIENT_USER_AGENT
// 登录失效的业务码（HTTP 200 信封也可能携带）。
const AUTH_CODES = new Set(['020002', '100002'])

// 远端 reasoning_efforts 值 → DSH 规范档位名（none 映射为 off）。
const EFFORT_BY_REMOTE = { none: 'off', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' }
// DSH 规范档位 → Loomy 接受的私档位（远端最高 xhigh）。
function privateEffortFor(effort) {
  if (effort === 'off' || effort === 'none') return 'none'
  if (['low', 'medium', 'high', 'xhigh'].includes(effort)) return effort
  if (effort === 'minimal') return 'low'
  if (effort === 'max') return 'xhigh'
  return undefined
}

// 历史目录采样（2026-11-18）。远端一旦返回有效目录即以该目录为准。
//
// ⚠️ 1017 的 id 是 `deepseek-v4-flash-1017`（上游与 vendor 的 loomy-product.ts 一致，
// 早前写成 `deepseek-flash-1017` 会请求一个不存在的 id）；它是 4.1 的**最新快照**，
// 无后缀的 `DeepSeek-V4.1-Flash` 是更早的一版 —— 世代归一见
// `lib/model-catalog.js` 的 `catalogIdentities.loomy`。
const fallbackModels = [
  ['spark-x2.6', 'Spark X2.6', 1048576, 2.5],
  ['deepseek-v4-flash-1017', 'DeepSeek V4.1 Flash 1017', 1048576, 2],
  ['DeepSeek-V4.1-Flash', 'DeepSeek V4.1 Flash', 1048576, 2],
  ['GLM-5.3-Flash', 'GLM 5.3 Flash', 1048576, 0.8],
  ['qwen3.8-flash', 'Qwen 3.8 Flash', 1000000, 0.8],
  ['mimo-v2.5', 'MiMo V2.5', 1024000, 3.3],
  ['auto', '自动 · 均衡', null, null],
].map(([id, name, context, rate]) => ({ id, name, context, rate, ...(id === 'auto' ? {} : { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' }) }))

const number = value => {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(\.\d+)?$/.test(value))) return null
  const result = Number(value)
  return Number.isFinite(result) && result >= 0 ? result : null
}
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// 非对话模型的 id / 显示名词表：上游把生图（`type:"image"`）与视频模型混在
// 同一份目录里下发，列进模型选择器就是让用户选中一个必然失败的东西。
// `type` 缺失的行靠这张表识别（本渠道实测：视频模型不带 `type`）。
const NON_CHAT_WORDS = [
  'seedance', 'seedream', 'video', 'image', 'imagen', 'dall-e', 'flux',
  'cogview', 'stable-diffusion', 'sdxl', 'wanx', 'wan2', 'kolors', 'hidream',
  'banana', 'qwen-image', 'sensenova-u1',
]
const isNonChatModel = (id, name) => NON_CHAT_WORDS.some(word => `${id}\n${name}`.toLowerCase().includes(word))

export function parseLoomyModels(payload) {
  const items = catalogItems(payload) ?? []
  const seen = new Set()
  return items.slice(0, 256).flatMap(row => {
    if (row?.type !== 'chat' || typeof row.id !== 'string' || !/^[\w.-]{1,128}$/.test(row.id) || seen.has(row.id)) return []
    seen.add(row.id)
    const title = typeof row.name === 'string' ? row.name : row.id
    if (isNonChatModel(row.id, title)) return []
    const suffix = /\s*[（(][x×]\s*(\d+(?:\.\d+)?)[）)]\s*$/i.exec(title)
    // 档位原样保留远端顺序：none→off、low/medium/high/xhigh 原样；未知值丢弃。
    const efforts = [...new Set((Array.isArray(row.reasoning_efforts) ? row.reasoning_efforts : [])
      .map(item => EFFORT_BY_REMOTE[item]).filter(Boolean))]
    const declared = EFFORT_BY_REMOTE[row.default_reasoning_effort]
    const defaultEffort = efforts.includes(declared) ? declared
      : efforts.includes('high') ? 'high'
        : efforts.includes('medium') ? 'medium'
          : efforts.includes('low') ? 'low'
            : efforts.includes('off') ? 'off' : undefined
    const modalities = row.capabilities?.input_modalities ?? row.input_modalities
    const output = number(row.max_output_tokens ?? row.max_output_length ?? row.capabilities?.max_output_tokens)
    return [{ id: row.id, name: suffix ? title.slice(0, suffix.index).trim() : title,
      context: number(row.context_length), rate: number(suffix?.[1]),
      ...(Number.isSafeInteger(output) && output > 0 ? { output } : {}),
      ...(Array.isArray(modalities) ? { attachment: modalities.includes('image') } : {}),
      reasoning: row.capabilities?.reasoning === true,
      efforts, defaultEffort }]
  })
}

const catalogItems = value => Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : null

function pickString(source, keys) {
  for (const key of keys) {
    const value = source?.[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

function credentialExpiresAtMs(credential) {
  const parsed = Number(credential?.expires_at)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function sanitizeCredential(raw) {
  if (!record(raw)) return null
  const session = pickString(raw, ['access_token', 'session', 'token', 'session_token'])
  if (!session || !/^[!-~]{1,8192}$/.test(session)) return null
  const userid = pickString(raw, ['userid', 'user_id', 'uid']) ?? ''
  const phone = pickString(raw, ['phone']) ?? ''
  const nickname = pickString(raw, ['nickname', 'name']) ?? ''
  const expiresAt = credentialExpiresAtMs(raw)
  return {
    access_token: session,
    userid: userid.slice(0, 64),
    phone: phone.slice(0, 20),
    ...(nickname ? { nickname: nickname.slice(0, 80) } : {}),
    ...(expiresAt !== undefined ? { expires_at: String(expiresAt) } : {}),
  }
}

function classifyFailure(response, value) {
  const code = String(value?.error?.code ?? value?.code ?? '')
  const message = value?.desc ?? value?.message ?? value?.error?.message
  if (AUTH_CODES.has(code) || response.status === 401) return 'expired'
  if (code === '100003' && typeof message === 'string' && /停用|禁用|封禁|受限/.test(message)) return 'restricted'
  if (response.status === 429) return 'rate-limited'
  if (response.status === 402) return 'exhausted'
  if (looksLikeInsufficientPoints(message)) return 'exhausted'
  return !response.ok || (code && !['0', '000000'].includes(code)) ? 'unknown' : ''
}

function looksLikeInsufficientPoints(value) {
  const text = String(value ?? '')
  return /积分余额不足|积分不足|余额不足，请获取积分|请获取积分后再试/.test(text)
}

/**
 * 业务端点的鉴权头 —— **逐端点对照本机客户端 0.9.39 源码**。
 *
 * 两条链路的头不一样，混用会让请求看起来不像客户端（也会给上游额外的判定信号）：
 *
 * - 积分网关（`points-service.js` 的 `request()`）：**只有 `token`**。没有
 *   `Accept`、没有 `Authorization`、没有 `User-Agent`（POST 时才加 `Content-Type`）。
 * - 模型目录（`model-service.js` 的 `fetchModelsFromProvider`，`authMode: 'token'`）：
 *   `Accept: application/json` + `Content-Type: application/json` + `token`，
 *   **同样不发 `Authorization`，也不发 `User-Agent`**。
 *
 * 我们此前对两者都多发 `Authorization` 与 `User-Agent`，是按第三方逆向写的；
 * 以本机源码为准之后去掉。
 */
function businessHeaders(credential, path = '') {
  const token = tokenOf(credential)
  // 模型目录带 Accept + Content-Type；积分网关只带 token。
  return path === '/models'
    ? { Accept: 'application/json', 'Content-Type': 'application/json', token }
    : { token }
}

async function readBusiness(fetchImpl, path, credential, signal) {
  const timeout = AbortSignal.timeout(20_000)
  const response = await fetchImpl(`${BASE_URL}${path}`, {
    headers: businessHeaders(credential, path), redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  const body = await response.json().catch(() => null)
  return { failure: classifyFailure(response, body) || (body == null ? 'unknown' : ''), body, httpStatus: response.status }
}

function wallet(body) {
  const data = body?.data?.data ?? body?.data
  const daily = number(data?.dailyRemainingPoints ?? data?.dailyBalance)
  const permanent = number(data?.permanentBalance ?? data?.balance)
  const limit = number(data?.dailyLimitPoints ?? data?.dailyQuota)
  const balance = number(data?.availableBalance) ?? (daily !== null && permanent !== null ? daily + permanent : null)
  const windows = []
  if (daily !== null) windows.push({ name: '每日赠送', balance: daily, unit: '积分', ...(limit !== null && limit > 0 && daily <= limit
    ? { limit, amount: limit - daily, used: (limit - daily) / limit * 100 } : {}) })
  if (permanent !== null) windows.push({ name: '永久积分', balance: permanent, unit: '积分' })
  return { balance, windows }
}

// Per-manager state, keyed by the credential, not user IDs. Bounded to the maximum account count plus recently replaced credentials.
const scopes = new WeakMap()
const tokenOf = credential => credential?.access_token ?? credential?.session ?? ''
const keyOf = credential => createHash('sha256').update(tokenOf(credential)).digest('hex')
function stateOf(scope, credential) {
  let accounts = scopes.get(scope)
  if (!accounts) scopes.set(scope, accounts = new Map())
  const key = keyOf(credential)
  if (!accounts.has(key)) {
    if (accounts.size >= 24) accounts.delete(accounts.keys().next().value)
    accounts.set(key, {})
  }
  return accounts.get(key)
}

async function fetchCatalog(handle, { signal }) {
  const credential = await handle.getCredential()
  if (!credential) return null
  const state = stateOf(handle.transportScope, credential)
  if (credentialExpiresAtMs(credential) !== undefined && credentialExpiresAtMs(credential) <= Date.now()) {
    state.restriction = routeObservation('expired')
    return null
  }
  const { failure, body } = await readBusiness(handle.fetch, '/models', credential, signal)
  state.catalog = failure ? routeObservation(failure) : undefined
  if (failure === 'expired' || failure === 'restricted') state.restriction = routeObservation(failure)
  if (failure || !catalogItems(body)) return null
  if (state.restriction?.status === 'expired') state.restriction = undefined
  const rows = parseLoomyModels(body)
  state.catalog = routeObservation(rows.some(row => row.id.toLowerCase() === REFERENCE_MODEL) ? 'ready' : 'catalog-missing')
  return rows
}

function activeRestriction(state) {
  const value = state.restriction
  return value && (value.status === 'expired' || Date.now() - value.checkedAt < CLOSED_FOR_MS) ? value : undefined
}

async function fetchUsage(handle, { signal }) {
  const credential = await handle.getCredential()
  if (!credential) return { signedIn: false, error: 'credential_error' }
  const state = stateOf(handle.transportScope, credential)
  if (credentialExpiresAtMs(credential) !== undefined && credentialExpiresAtMs(credential) <= Date.now()) {
    state.restriction = routeObservation('expired')
    return { signedIn: false, error: 'auth_expired' }
  }
  const { failure, body } = await readBusiness(handle.fetch, LEDGER_PATH, credential, signal)
  if (failure === 'restricted' || failure === 'expired') state.restriction = routeObservation(failure)
  const lastCheck = recentRouteCheck(state)
  if (failure) return { signedIn: failure !== 'expired', error: failure === 'expired' ? 'auth_expired' : 'upstream_error',
    routeObservation: activeRestriction(state) ?? lastCheck ?? routeObservation(failure) }
  if (state.restriction?.status === 'expired') state.restriction = undefined
  const usage = wallet(body)
  const currentCatalog = state.catalog && Date.now() - state.catalog.checkedAt <= CATALOG_EVIDENCE_MS ? state.catalog : undefined
  // The model being listed is not proof that a request used it.
  const observation = activeRestriction(state) ?? (usage.balance === 0 ? routeObservation('exhausted')
    : lastCheck ?? (currentCatalog?.status !== 'ready' ? currentCatalog : undefined) ?? routeObservation('unknown'))
  return { ...usage, unit: '积分', routeObservation: observation, ...(usage.balance === null && !usage.windows.length ? { error: 'upstream_error' } : {}) }
}

async function parseCredential(raw, { fetch, signal, resolveRef }) {
  let input = raw
  if (input.startsWith('ref:')) {
    const ref = input.slice(4).trim()
    if (!/^(UNIFIED_ROUTER_)?LOOMY_ACCOUNT_[0-9A-F]{4,32}$/.test(ref) && ref !== 'LOOMY_ACCESS_TOKEN') return null
    input = await resolveRef?.(ref)
    if (!input) return null
  }
  let parsed
  try { parsed = JSON.parse(input) } catch { parsed = { access_token: input } }
  const credential = sanitizeCredential(parsed)
  if (!credential) return null
  // 上游只读校验（模型目录），识别登录失效码。
  const { failure, body } = await readBusiness(fetch, '/models', credential, signal)
  if (failure || !catalogItems(body)) return null
  return {
    credential,
    uid: credential.userid || keyOf(credential).slice(0, 16),
    name: credential.nickname || credential.phone || 'Loomy 账号',
  }
}

/**
 * 选号前的路由闸：返回当前生效的限制观察（`restricted` / `expired`），没有则 `undefined`。
 *
 * 与 `createTransport` 里的 403 不同：这里在**选号阶段**就把已知受限的账号排掉，
 * 让「自动避开有问题路由」开关真正省掉一次必然失败的请求（403 只在出站时才发生，
 * 那时账号已经被选中、本轮请求已经浪费）。
 */
async function blockedRoute(handle) {
  const credential = await handle.getCredential()
  // 无凭据不算「路由有问题」：交给选号循环里既有的 `getCredential()` 分支报
  // 「凭据缺失，请重新登录」。这里返回 expired 会把真正的原因盖掉。
  if (!credential) return undefined
  const state = stateOf(handle.transportScope, credential)
  if (credentialExpiresAtMs(credential) !== undefined && credentialExpiresAtMs(credential) <= Date.now()) {
    state.restriction = routeObservation('expired')
    return state.restriction
  }
  return activeRestriction(state)
}

function recentRouteCheck(state) {
  return state.lastCheck && Date.now() - state.lastCheck.checkedAt <= CATALOG_EVIDENCE_MS ? state.lastCheck : undefined
}

// Exposes only local phase and result. Polling settings never reaches Loomy.
async function routeStatus(handle) {
  const credential = await handle.getCredential()
  if (!credential) return { routeObservation: routeObservation('missing-credential') }
  const state = stateOf(handle.transportScope, credential)
  return {
    phase: state.routeWork?.phase,
    routeObservation: activeRestriction(state) ?? recentRouteCheck(state),
  }
}

function beginRouteWork(state, mode, phase) {
  state.routeWork?.abort.abort()
  const work = { mode, phase, abort: new AbortController() }
  state.routeWork = work
  return work
}

function finishRouteWork(state, work, result) {
  if (state.routeWork !== work) return
  state.routeWork = undefined
  if (result) state.lastCheck = result
}

async function checkRoute(handle, options = {}) {
  options.signal?.throwIfAborted()
  const credential = await handle.getCredential()
  if (!credential) return routeObservation('missing-credential')
  const state = stateOf(handle.transportScope, credential)
  if (state.routeWork?.mode === 'manual') throw new Error('路由检测已在运行')
  const work = beginRouteWork(state, 'manual', 'preflight')
  const signal = [options.signal, handle.signal, work.abort.signal].filter(Boolean)
  const guard = AbortSignal.any(signal)
  let result
  try {
    result = await observeRoute(handle, credential, { ...options, signal: guard, phase: value => { work.phase = value } })
    guard.throwIfAborted()
    return result
  } finally {
    finishRouteWork(state, work, guard.aborted ? undefined : result)
  }
}

function applyLedgerEvidence(state, expected, actual) {
  if (!actual || !expected) return routeObservation('unknown')
  if (actual !== expected) {
    state.restriction = routeObservation('restricted')
    return state.restriction
  }
  if (state.restriction?.status === 'restricted') state.restriction = undefined
  return routeObservation('ready')
}

async function verifyPassiveRoute(handle, credential, state, work, { modelId, turnId, since }) {
  if (state.routeWork !== work) return
  work.phase = 'ledger'
  const signal = handle.signal ? AbortSignal.any([handle.signal, work.abort.signal]) : work.abort.signal
  let result
  try {
    signal.throwIfAborted()
    if (handle.isRouteCurrent && !await handle.isRouteCurrent()) return
    const currentCredential = await handle.getCredential()
    if (!currentCredential || keyOf(currentCredential) !== keyOf(credential)) return
    signal.throwIfAborted()
    const actual = await readServedModelFamily(handle, credential, { signal, turnId, since })
    signal.throwIfAborted()
    if (handle.isRouteCurrent && !await handle.isRouteCurrent()) return
    // A newer explicit upstream restriction must not be erased by prior passive evidence.
    if (state.routeWork !== work || state.restriction !== work.initialRestriction) return
    result = applyLedgerEvidence(state, modelFamilyOf(modelId), actual)
  } catch {
    if (signal.aborted || state.routeWork !== work || state.restriction !== work.initialRestriction) return
    // A ledger endpoint returning an error does not prove the chat was rerouted or
    // that its credential cannot chat. Only an exact matching receipt can do that here.
    result = routeObservation('unknown')
  } finally {
    if (state.routeWork === work) state.passiveAfter = Date.now() + PASSIVE_ROUTE_INTERVAL_MS
    finishRouteWork(state, work, result)
  }
}

async function observeRoute(handle, credential, { signal, force = false, phase }) {
  try {
    if (!credential) return routeObservation('missing-credential')
    const state = stateOf(handle.transportScope, credential)
    if (credentialExpiresAtMs(credential) !== undefined && credentialExpiresAtMs(credential) <= Date.now()) {
      state.restriction = routeObservation('expired')
      return state.restriction
    }

    // ① 目录：拿不到会话有效性直接定论；目录可读但缺参考型号说明这条线已被换掉。
    // 目录读通会清掉过期的会话标记（见 fetchCatalog），所以这一步必须先行。
    const rows = await fetchCatalog(handle, { signal })
    // 只认仍在暂缓期内的限制；期满的旧标记不阻塞本次检测（检测正是要重新取证）。
    // `force`（设置页的「检测路由 / 重测异常」）跳过暂缓：用户明确要求重新取证时
    // 直接回一句缓存结论，看起来就是「按钮没反应」。
    if (!force && activeRestriction(state)) return activeRestriction(state)
    if (!rows) return state.catalog ?? routeObservation('unknown')
    // 出站用目录里的原样 id（上游大小写敏感），不拿小写常量去请求。
    const reference = rows.find(row => row.id.toLowerCase() === REFERENCE_MODEL)
    if (!reference) {
      return routeObservation('catalog-missing')
    }

    // ①.5 零积分前置探针：`GET /user/identity` 只验证会话、不产生推理也不扣积分
    // （本机四个账号实测：前后 `availableBalance` 分文未动，45–134ms）。
    // 它挡在付费探测前面 —— 会话已经死了的账号不该再花 1 积分去发一条必然失败的 chat。
    // 目录已经读通说明会话大概率没问题，但目录有 35 分钟缓存，这里补的是「刚刚这一下」。
    const session = await checkSession(handle, credential, { signal })
    if (session.failure === 'expired' || session.failure === 'restricted') {
      state.restriction = routeObservation(session.failure)
      return state.restriction
    }
    if (session.failure) return routeObservation(session.failure)

    // ② 最小探测：发一条 max_tokens=1 的请求，只为让上游在积分台账留下真实出站模型。
    // 每次探测造一个独立 `turnId` 并随请求发出：上游会把它连同真实出站模型落进
    // 台账，于是 `/points/by-turn?turnId=` 能**精确回溯这一次**。
    const turnId = `msg-${randomUUID()}`
    const since = Date.now()
    phase?.('response')
    const probe = await probeRoute(handle, credential, { signal, modelId: reference.id, turnId })
    if (probe.failure === 'expired' || probe.failure === 'restricted') {
      state.restriction = routeObservation(probe.failure)
      return state.restriction
    }
    if (probe.failure) return routeObservation(probe.failure)

    // ③ 核对「本次调用实际由谁服务」。响应回显照旧谎报请求的模型名，不能作为判据。
    //
    // **首选 `/points/by-turn?turnId=`**：按 turnId 精确回溯本次那一笔，实测立刻
    // `found:true`。`/points/records` 是分页副本 —— 实测探测后 10 分钟仍看不到该
    // 记录（换 `pageSize` 也躲不掉），拿它当判据会让检测恒为「未核实」。
    // 台账只在 by-turn 不可用时兜底（老会话 / 端点变更）。
    phase?.('ledger')
    let actual
    try {
      actual = await readServedModelFamily(handle, credential, { signal, turnId, since })
    } catch (error) {
      // 证据链本身报了明确的账号状态（会话失效 / 账号受限）：直接定论并落暂缓标记。
      if (error?.routeFailure) {
        const observation = routeObservation(error.routeFailure)
        if (['expired', 'restricted'].includes(error.routeFailure)) state.restriction = observation
        return observation
      }
      throw error
    }
    return applyLedgerEvidence(state, modelFamilyOf(REFERENCE_MODEL), actual)
  } catch (error) {
    if (signal?.aborted) throw error
    return routeObservation('unknown')
  }
}

/**
 * 零积分会话探针：`GET /user/identity`。
 *
 * 这是**最便宜的已鉴权读取**（实测不消耗任何积分），专门挡在付费的最小探测前面：
 * 会话已失效的账号不该再花 1 积分发一条必然失败的 chat。
 *
 * 只区分「明确的账号级结论」与「读不了」：
 * - 会话失效 / 账号停用 / 受限 → 返回对应 failure，调用方据此定论并落暂缓标记；
 * - 网络或网关错误 → 返回空 failure（**不**据此判定账号有问题），让流程继续 ——
 *   这只探针的职责是省积分，不是给账号下定论。
 */
async function checkSession(handle, credential, { signal }) {
  try {
    const { failure } = await readBusiness(handle.fetch, IDENTITY_PATH, credential, signal)
    // `rate-limited` / `exhausted` 不是会话问题，但也没必要时再发一条付费探测。
    if (failure === 'expired' || failure === 'restricted' || failure === 'rate-limited' || failure === 'exhausted') {
      return { failure }
    }
    return { failure: '' }
  } catch (error) {
    if (signal?.aborted) throw error
    return { failure: '' }
  }
}

/**
 * 核对「本次探测实际由哪个模型族服务」。
 *
 * 两条证据链，**优先用按 turnId 精确回溯的那条**：
 *
 * ① `GET /points/by-turn?turnId=` —— 本次调用专项，实测请求结束即 `found:true`；
 * ② `GET /points/records` —— 仅兜底。它是分页副本，实测可能滞后十几分钟以上
 *    （而且 `pageSize=10` 那一格会命中边缘缓存，返回几小时前的整页），所以只在
 *    by-turn 完全拿不到结论时用它，并且用 `pickRouteRecord` 的时间下限判断
 *    「这一笔到底是不是本次落下的」。
 *
 * 返回模型族（`deepseek` / `spark` / …）；两条链都拿不到结论时返回 `undefined`
 * —— 调用方据此保留原状态，不误判成「正常」或「受限」。
 */
async function readServedModelFamily(handle, credential, { signal, turnId, since }) {
  const timeout = AbortSignal.timeout(ROUTE_LEDGER_TIMEOUT_MS)
  const guard = signal ? AbortSignal.any([signal, timeout]) : timeout

  // ① by-turn：权威。上游把 turnId 连同真实出站模型落账，按键精确取回。
  //
  // 任何**明确的**账号级失败（会话失效 / 受限 / 限流 / 积分耗尽）都在这里定论，
  // 不再去读台账 —— 那只会把一个已知结论拖成 `unknown`。
  //
  // 未落账、短暂网络错误和 5xx 只重试这条只读查询；不重发探测，
  // 明确限流/失效照旧立即返回，其他 4xx 直接看可关联的台账。
  for (const delay of BY_TURN_DELAYS_MS) {
    if (delay) await waitForLedger(delay, undefined, { signal: guard })
    let failure = ''
    let body
    let httpStatus
    try {
      ({ failure, body, httpStatus } = await readBusiness(handle.fetch, `${BY_TURN_PATH}${encodeURIComponent(turnId)}`, credential, guard))
    } catch (error) {
      if (signal?.aborted) throw error
      // 明确的账号级失败由 classifyFailure 抛出 routeFailure；其余（网络 / 超时）落到台账。
      if (error?.routeFailure) throw error
      if (guard.aborted) break
      continue
    }
    if (failure && failure !== 'unknown') throw Object.assign(new Error(failure), { routeFailure: failure })
    if (httpStatus >= 500) continue
    if (httpStatus >= 400 || body == null || failure) break
    const served = servedModelFromTurn(body)
    if (served) return ledgerModelFamily(served)
  }

  // ② 台账兜底：同一 turnId 且不早于发出探测。没有关联 ID 就保留未核实。
  let recorded
  for (const delay of ROUTE_LEDGER_DELAYS_MS) {
    if (delay) await waitForLedger(delay, undefined, { signal: guard })
    const { failure, body } = await readBusiness(handle.fetch, ROUTE_LEDGER_PATH, credential, guard)
    guard.throwIfAborted()
    if (failure === 'expired' || failure === 'restricted') throw Object.assign(new Error(failure), { routeFailure: failure })
    if (failure && failure !== 'unknown') break
    recorded = pickRouteRecord(body?.data?.list ?? body?.data?.data?.list ?? body?.list, since, turnId)
    if (recorded) break
  }
  return ledgerModelFamily(recorded)
}

/**
 * 最小路由探测：按官方客户端形态发一条 `max_tokens=1` 的推理请求。
 *
 * 只判「上游是否接受、是否会话失效」；**不读回复内容**，模型身份一律由台账
 * 的 `modelName` 决定（上游响应体照旧谎报请求的模型名）。
 */
async function probeRoute(handle, credential, { signal, modelId, turnId }) {
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const headers = chatHeaders(credential, { turnId })
  const body = buildChatBody({
    model: modelId,
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: PROBE_MAX_TOKENS,
    stream: true,
  })
  const response = await handle.fetch(`${BASE_URL}/chat/completions`, {
    method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: requestSignal,
  })
  if (response.ok && isSseResponse(response) && response.body) {
    // 流式：读掉首帧就够（错误多为 HTTP 200 + 信封），不消费整段回复。
    for await (const frame of readSseFrames(response.body, { signal: requestSignal, frameTooLarge: () => new Error('Loomy 探测事件过大') })) {
      const raw = frame.data.trim()
      if (raw === '[DONE]') return { failure: '' }
      let value
      try { value = JSON.parse(raw) } catch { value = raw }
      if (frame.event === 'error' || value?.error || (value?.code != null && !['0', '000000'].includes(String(value.code)))) {
        return { failure: classifyFailure(response, value) || 'unknown' }
      }
      return { failure: '' }
    }
    return { failure: '' }
  }
  const data = await response.clone?.().json().catch(() => response.json().catch(() => null))
  return { failure: classifyFailure(response, data) || 'unknown' }
}

// ── 推理请求的防风控头 ───────────────────────────────────────────────────────
//
// 形态**以本机 Loomy 0.9.39 的源码为准**（`resources/app.asar.unpacked/electron/`），
// 不是以第三方抓包转述为准。三处关键事实：
//
// ① `llm-completion.js` 在 `useSessionAuth` 时**同时**发 `Authorization: Bearer` 与
//    `token`（Loomy 不存 apiKey，走登录态），`Accept` 是 `application/json`；
// ② `request-headers.js` 的 `buildRequestHeaders` 只产出 traceparent / ChatId /
//    MsgId / TurnId / 用途头 / InvokeOrigin，**没有 `X-Session-Affinity`** —— 那个
//    头属于账号网关（登录），chat 链路上发它反而不同于官方客户端；
// ③ `ChatId` / `MsgId` / `TurnId` 由每轮 `requestContext` 铸造（`chat-<uuid>` /
//    `msg-<uuid>`），**不是**按账号派生的固定值。
//
// 所以这里：ChatId 每请求新建、不再发 `X-Session-Affinity`、UA 用 opencode 那一串。

/** 每轮一个 `chat-<uuid>`（对照客户端 `stream-coordinator` 的 requestContext 铸造）。 */
const newChatId = () => `chat-${randomUUID()}`

function chatHeaders(credential, { turnId } = {}) {
  const msgId = typeof turnId === 'string' && turnId.trim() ? turnId.trim() : `msg-${randomUUID()}`
  return new Headers({
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${tokenOf(credential)}`,
    token: tokenOf(credential),
    traceparent: newTraceparent(),
    'loomy-version': LOOMY_CLIENT_VERSION,
    'X-Loomy-Request-Purpose': 'chat.message',
    'User-Agent': CLIENT_USER_AGENT,
    InvokeOrigin: 'user',
    ChatId: newChatId(),
    MsgId: msgId,
    // 客户端 TurnId 与 MsgId 同值（`msg-<uuid>`）；路由检测要拿它回查 by-turn，
    // 所以允许调用方指定一个已知的 turnId。
    TurnId: msgId,
  })
}

/** 按官方客户端形态重建请求体：简化 body 会被上游 429（实证）。 */
function buildChatBody(parsed, selectedEffort) {
  const tools = parsed.tool_choice !== 'none' && Array.isArray(parsed.tools) ? parsed.tools.filter(record) : []
  const requestedEffort = selectedEffort ?? parsed.reasoning_effort
  const effort = typeof requestedEffort === 'string' ? privateEffortFor(requestedEffort) : undefined
  const maxTokens = number(parsed.max_tokens) ?? number(parsed.max_completion_tokens) ?? 32_768
  return {
    model: parsed.model,
    messages: Array.isArray(parsed.messages) ? parsed.messages : [],
    stream: true,
    max_tokens: maxTokens,
    $comment: LOOMY_CLIENT_BODY_COMMENT,
    stream_options: { include_usage: true },
    ...(tools.length ? { tool_choice: 'auto', tools } : {}),
    ...(parsed.temperature !== undefined ? { temperature: parsed.temperature } : {}),
    ...(parsed.stop !== undefined ? { stop: parsed.stop } : {}),
    ...(effort !== undefined ? { reasoning_effort: effort } : {}),
  }
}

function failureResponse(status, message) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

async function createTransport(handle, { modelId }) {
  const credential = await handle.getCredential()
  if (!credential) throw new Error('Loomy 凭据缺失')
  const state = stateOf(handle.transportScope, credential)
  return { async fetch(input, init, context) {
    if (credentialExpiresAtMs(credential) !== undefined && credentialExpiresAtMs(credential) <= Date.now()) {
      state.restriction = routeObservation('expired')
      return failureResponse(401, 'Loomy 登录已失效，请重新登录。')
    }
    if (activeRestriction(state)) return failureResponse(403, 'Loomy 该账号当前受限或登录已失效。')
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (url.href !== `${BASE_URL}/chat/completions` || (init?.method ?? 'POST') !== 'POST') throw new Error('Loomy 推理地址无效')
    const signal = init?.signal ?? (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined)
    let body = init?.body
    if (body === undefined && typeof Request !== 'undefined' && input instanceof Request) body = await input.clone().text()
    let parsed = {}
    try { parsed = typeof body === 'string' && body ? JSON.parse(body) : {} } catch { parsed = {} }
    const effort = context?.request?.reasoningEffort
    const payload = buildChatBody(record(parsed) ? parsed : {}, context?.row?.efforts?.includes(effort) ? effort : undefined)
    // 推理主链路：ChatId / MsgId / TurnId 每轮新建（对照客户端 requestContext 铸造），
    // 不再按 sessionId 派生固定 ChatId，也不发 X-Session-Affinity。
    const headers = chatHeaders(credential)
    const requestSignal = AbortSignal.any([signal, handle.signal, AbortSignal.timeout(300_000)].filter(Boolean))
    const turnId = headers.get('turnid')
    const since = Date.now()
    const work = modelFamilyOf(modelId) && !state.routeWork && since >= (state.passiveAfter ?? 0)
      ? beginRouteWork(state, 'passive', 'response') : null
    if (work) work.initialRestriction = state.restriction
    const onAbort = () => { if (work) finishRouteWork(state, work) }
    if (work) requestSignal.addEventListener('abort', onAbort, { once: true })
    const settle = complete => {
      if (!work) return
      requestSignal.removeEventListener('abort', onAbort)
      if (state.routeWork !== work) return
      if (!complete) return finishRouteWork(state, work)
      // The chat's own signal may be closed once the reply is delivered. The bounded
      // read-only job uses the manager lifetime, never delays or replays the chat.
      work.phase = 'ledger'
      void Promise.resolve().then(() => verifyPassiveRoute(handle, credential, state, work, { modelId, turnId, since }))
    }
    let response
    try {
      response = await handle.fetch(url, { ...init, method: 'POST', headers, body: JSON.stringify(payload), redirect: 'error', signal: requestSignal })
    } catch (error) { settle(false); throw error }
    const restricted = () => { state.restriction = routeObservation('restricted') }
    if (response.ok && /^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '')) {
      return observeLoomyStream(response, { modelId, signal: requestSignal, onMismatch: restricted, onSettled: settle, onRestricted(value) {
        const failure = classifyFailure(response, value)
        if (failure === 'restricted' || failure === 'expired') state.restriction = routeObservation(failure)
      } })
    }
    settle(false)
    // 非 SSE：上游错误多为 HTTP 200/400 + JSON 信封（含 100002/020002）。
    const data = await response.clone?.().json().catch(() => response.json().catch(() => null))
    const failure = classifyFailure(response, data)
    if (failure === 'expired' || failure === 'restricted') state.restriction = routeObservation(failure)
    if (modelWasRerouted(modelId, data?.model)) restricted()
    if (failure === 'rate-limited' || failure === 'exhausted') {
      return failureResponse(429, 'Loomy 积分不足或请求受限，请稍后重试。')
    }
    if (failure === 'expired') {
      return failureResponse(401, 'Loomy 登录已失效，请重新登录。')
    }
    if (response.status === 401 || response.status === 403) {
      return failureResponse(401, 'Loomy 登录已失效，请重新登录。')
    }
    return failureResponse(502, 'Loomy 未返回可用的流式响应。')
  } }
}

// 测试可替换的浏览器打开入口（默认打开系统浏览器）。
let openLoginBrowser = openSystemBrowser

export const loomySpec = Object.freeze({
  id: 'loomy', title: 'Loomy', baseUrl: BASE_URL, protocol: 'openai-completions',
  authMethods: ['browser', 'credential'],
  credentialHint: 'Loomy 会话凭据 JSON、或 ref:LOOMY_ACCOUNT_…（登录请使用浏览器扫码 / 手机验证码）',
  fallbackModels, sanitizeCredential, parseCredential, fetchModels: fetchCatalog, fetchUsage, createTransport, checkRoute, routeStatus, blockedRoute, acceptEmptyCatalog: true,
  // 目录按账号取并集：上游按账号下发模型集合，两个账号可见的模型可能不同。
  // 共享管理器逐账号拉取合并（lib/managed-catalog），选号先按「该账号目录里
  // 有没有这个模型」过滤再排序；单账号失败保留其上次目录，禁用/删号本地收缩。
  catalogUnion: true,
  retryRateLimited: true, compat: { supportsStore: false },

  async loginWithBrowser({ fetch, signal, onUrl }) {
    const flow = await startLoomyWechatLoginFlow({ product: LOOMY, fetcher: fetch })
    onUrl?.(flow.loginUrl)
    openLoginBrowser(flow.loginUrl)

    let abortReject
    const aborted = new Promise((_, reject) => { abortReject = reject })
    const onAbort = () => abortReject(new Error('登录已取消'))
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const login = await Promise.race([flow.result, aborted])
      const credential = sanitizeCredential({
        access_token: login.session,
        userid: login.userid,
        phone: login.phone,
        ...(login.nickname ? { nickname: login.nickname } : {}),
        // Loomy 无续期接口：会话固定 14 天，过期时间由登录时刻推算。
        expires_at: String(Date.now() + LOOMY_SESSION_TTL_SECONDS * 1000),
      })
      if (!credential) throw new Error('登录响应缺少有效的 Loomy 会话')
      return {
        credential,
        uid: login.userid,
        name: login.nickname || login.phone || 'Loomy 账号',
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      void flow.close()
    }
  },
})

export const __testing = {
  setOpenLoginBrowser(fn) { openLoginBrowser = fn },
  parseLoomyModels,
  sanitizeCredential,
  buildChatBody,
  chatHeaders,
  newChatId,
  privateEffortFor,
  businessHeaders,
  BASE_URL,
}
