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
  modelFamilyOf, ledgerModelFamily, pickRouteRecord,
} from './loomy-route.js'
import {
  LOOMY, LOOMY_CLIENT_BODY_COMMENT, LOOMY_CLIENT_VERSION,
  LOOMY_SESSION_TTL_SECONDS, startLoomyWechatLoginFlow, newTraceparent, sessionAffinity,
} from './loomy-login.js'

const BASE_URL = 'https://loomyad.xunfei.cn/api/v1'
const LEDGER_PATH = '/points/records?pageNo=1&pageSize=1&recordType=all'
// 路由检测要读多条扣费记录才能挑出「本次探测落下的那条」，故单独一页。
const ROUTE_LEDGER_PATH = '/points/records?pageNo=1&pageSize=10&recordType=all'
const REFERENCE_MODEL = 'deepseek-v4.1-flash'
const CLOSED_FOR_MS = 3 * 24 * 60 * 60_000
const CATALOG_EVIDENCE_MS = 35 * 60_000
// 最小探测：只为让台账落下一条真实出站模型记录，回复内容不读、不展示。
const PROBE_MAX_TOKENS = 1
const PROBE_TIMEOUT_MS = 60_000
const ROUTE_LEDGER_DELAYS_MS = [0, 350, 800, 1500]
const ROUTE_LEDGER_TIMEOUT_MS = 8000

// 官方客户端 UA（magpie 最新逆向实证：第三方 UA 会被网关 403）。
const CLIENT_USER_AGENT = 'Loomy|Desktop|Electron|macOS'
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

/** 业务端点（模型 / 积分）：token 双头 + 官方客户端 UA（magpie 最新实证）。 */
function businessHeaders(credential) {
  return {
    Accept: 'application/json',
    token: tokenOf(credential),
    Authorization: `Bearer ${tokenOf(credential)}`,
    'User-Agent': CLIENT_USER_AGENT,
  }
}

async function readBusiness(fetchImpl, path, credential, signal) {
  const timeout = AbortSignal.timeout(20_000)
  const response = await fetchImpl(`${BASE_URL}${path}`, {
    headers: businessHeaders(credential), redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  const body = await response.json().catch(() => null)
  return { failure: classifyFailure(response, body) || (body == null ? 'unknown' : ''), body }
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
  const lastCheck = state.lastCheck && Date.now() - state.lastCheck.checkedAt <= CATALOG_EVIDENCE_MS ? state.lastCheck : undefined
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

async function checkRoute(handle, options) {
  options.signal?.throwIfAborted()
  const credential = await handle.getCredential()
  const result = await observeRoute(handle, credential, options)
  options.signal?.throwIfAborted()
  if (credential) stateOf(handle.transportScope, credential).lastCheck = result
  return result
}

async function observeRoute(handle, credential, { signal, force = false }) {
  try {
    if (!credential) return routeObservation('expired')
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

    // ② 最小探测：发一条 max_tokens=1 的请求，只为让上游在积分台账留下真实出站模型。
    const since = Date.now()
    const probe = await probeRoute(handle, credential, { signal, modelId: reference.id })
    if (probe.failure === 'expired' || probe.failure === 'restricted') {
      state.restriction = routeObservation(probe.failure)
      return state.restriction
    }
    if (probe.failure) return routeObservation(probe.failure)

    // ③ 台账核对：响应回显会谎报，只有 `modelName` 记的是真实出站模型。
    const timeout = AbortSignal.timeout(ROUTE_LEDGER_TIMEOUT_MS)
    const ledgerSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    let actual
    for (const delay of ROUTE_LEDGER_DELAYS_MS) {
      if (delay) await waitForLedger(delay, undefined, { signal: ledgerSignal })
      const { failure, body } = await readBusiness(handle.fetch, ROUTE_LEDGER_PATH, credential, ledgerSignal)
      ledgerSignal.throwIfAborted()
      if (failure === 'expired' || failure === 'restricted') {
        state.restriction = routeObservation(failure)
        return state.restriction
      }
      if (failure && failure !== 'unknown') return routeObservation(failure)
      const recorded = pickRouteRecord(body?.data?.list ?? body?.data?.data?.list ?? body?.list, since)
      actual = ledgerModelFamily(recorded)
      if (actual) break
    }
    const expected = modelFamilyOf(REFERENCE_MODEL)
    if (!actual || !expected) return routeObservation('unknown')
    // 判受限要落进暂缓标记：否则「检测有问题」与「自动避开」是两张皮 ——
    // 界面显示受限、选号却照旧挑它，下一次检测又要重发一次最小探测。
    if (actual !== expected) {
      state.restriction = routeObservation('restricted')
      return state.restriction
    }
    // 重测通过：清掉暂缓标记，账号立刻回到自动选号（否则「已恢复」只是界面文案）。
    if (state.restriction?.status === 'restricted') state.restriction = undefined
    return routeObservation('ready')
  } catch (error) {
    if (signal?.aborted) throw error
    return routeObservation('unknown')
  }
}

/**
 * 最小路由探测：按官方客户端形态发一条 `max_tokens=1` 的推理请求。
 *
 * 只判「上游是否接受、是否会话失效」；**不读回复内容**，模型身份一律由台账
 * 的 `modelName` 决定（上游响应体照旧谎报请求的模型名）。
 */
async function probeRoute(handle, credential, { signal, modelId }) {
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const headers = chatHeaders(credential, credential.userid)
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

// ── 推理请求的防风控头（对照官方客户端 0.9.39 与 magpie 最新逆向） ─────────────

function chatIdFor(seed) {
  const text = typeof seed === 'string' && seed.trim() ? seed.trim() : randomUUID()
  const hex = createHash('sha256').update(text).digest('hex')
  return `chat-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function chatHeaders(credential, sessionId) {
  const msgId = `msg-${randomUUID()}`
  const affinitySeed = (typeof sessionId === 'string' && sessionId.trim()) || credential.userid || ''
  const affinity = sessionAffinity(affinitySeed)
  return new Headers({
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${tokenOf(credential)}`,
    token: tokenOf(credential),
    traceparent: newTraceparent(),
    'loomy-version': LOOMY_CLIENT_VERSION,
    'X-Loomy-Request-Purpose': 'chat.message',
    'User-Agent': CLIENT_USER_AGENT,
    'Accept-Language': 'zh-CN,zh;q=0.9',
    InvokeOrigin: 'user',
    ChatId: chatIdFor(affinitySeed),
    MsgId: msgId,
    TurnId: msgId,
    ...(affinity ? { 'X-Session-Affinity': affinity } : {}),
  })
}

/** 按官方客户端形态重建请求体：简化 body 会被上游 429（实证）。 */
function buildChatBody(parsed) {
  const tools = Array.isArray(parsed.tools) ? parsed.tools.filter(record) : []
  const effort = parsed.reasoning_effort !== undefined ? privateEffortFor(String(parsed.reasoning_effort)) : undefined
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
    const payload = buildChatBody(record(parsed) ? parsed : {})
    const headers = chatHeaders(credential, context?.request?.sessionId)
    const timeout = AbortSignal.timeout(300_000)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const response = await handle.fetch(url, { ...init, method: 'POST', headers, body: JSON.stringify(payload), redirect: 'error', signal: requestSignal })
    const restricted = () => { state.restriction = routeObservation('restricted') }
    if (response.ok && /^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '')) {
      return observeLoomyStream(response, { modelId, signal: requestSignal, onMismatch: restricted, onRestricted(value) {
        const failure = classifyFailure(response, value)
        if (failure === 'restricted' || failure === 'expired') state.restriction = routeObservation(failure)
      } })
    }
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
  fallbackModels, sanitizeCredential, parseCredential, fetchModels: fetchCatalog, fetchUsage, createTransport, checkRoute, blockedRoute, acceptEmptyCatalog: true,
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
  chatIdFor,
  privateEffortFor,
  businessHeaders,
  BASE_URL,
}
