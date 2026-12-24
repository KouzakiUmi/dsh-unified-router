// 千问办公（QwenWork）自管多账号渠道规格。
//
// 协议事实（2026-11-29，依据 modelmux 协议记录与 magpie 社区插件的公开描述）：
// - 设备码授权（PKCE S256）挂在 gateway.qwenwork.cn，client_id 与 Qoder 桌面端一致；
// - 模型目录 GET /algo/api/v2/model/list?Encode=1，走 COSY 签名，模型在 `qwork` 桶；
// - 钱包 / 账号现状在 /api/v1/adapter/user/*（openapi 侧），需要 Bearer device token
//   加一组 X-QwenWork-* 桌面端身份头；
// - 推理走 /algo/api/v2/service/pro/sse/agent_chat_generation?Encode=1，请求体由
//   qoder_auth_wasm（同族 WASM）加密，响应是嵌套信封 SSE（qwenwork-stream.js 解包）；
// - 无每日签到；日钱包的余额不代表每日登录赠分。
//
// 本文件不做真实请求的常量采样：无凭据时目录为空，登录后以远端目录为准。
import { createHash, randomBytes, randomUUID } from 'node:crypto'
// 登录地址经 onUrl 回传客户端打开；自动拉起系统浏览器仅在可用时尽力而为（手机 proot 无 xdg-open）。
import { enrichQwenWorkCatalog, parseQwenWorkCatalog, parseQwenWorkPersonalUsage, parseQwenWorkWallets } from './qwenwork-data.js'
import { normalizeQwenWorkStream } from './qwenwork-stream.js'
import { dataPolicyMessage, qwenRefusal } from './qwenwork-policy.js'
import { QwenworkEncryptedInfer, QWENWORK_COSY_VERSION, buildQwenworkInferPayload } from './qwenwork-request.js'
import { newQwenworkCosySession, qwenworkCosyHeaders } from './qwenwork-cosy.js'

const BASE_URL = 'https://gateway.qwenwork.cn'
const CLIENT_ID = 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb'
const REDIRECT_URI = 'qwenwork-cn://'
const DEVICE_SELECT_PATH = '/device/selectAccounts'
const POLL_PATH = '/api/v1/deviceToken/poll'
const REFRESH_PATH = '/api/v1/deviceToken/refresh'
const ACCOUNT_CONTEXT_PATH = '/api/v1/adapter/user/account-context?include=user,plan,quota'
const WALLETS_PATH = '/api/v1/adapter/user/wallets'
const MODEL_LIST_PATH = '/algo/api/v2/model/list?Encode=1'
const DESKTOP_MODEL_LIST_PATH = '/api/desktop/chat-modes'

// 测试可替换的浏览器打开入口（默认打开系统浏览器）。
let openLoginBrowser = null

const LOGIN_TIMEOUT_MS = 300_000
const POLL_INTERVAL_MS = 1_000
const POLL_MAX_FAILURES = 5
const REQUEST_TIMEOUT_MS = 20_000

// 本机 QwenWorkCN 2.1.0（目录名 2.1.0-26111906）核实的客户端身份。
const CLIENT_VERSION = '2.1.0'
const CLIENT_BUILD = '26111906'
const PLATFORM = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
const ARCH = ['arm64', 'x64'].includes(process.arch) ? process.arch : 'x64'

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const finite = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null
const text = (value, max = 160) => typeof value === 'string' ? value.slice(0, max) : ''

function clientIdentityHeaders() {
  return {
    'User-Agent': `qoderwork/${CLIENT_VERSION}`,
    'X-QwenWork-Version': CLIENT_VERSION,
    'X-QwenWork-Release-Version': `${CLIENT_VERSION}-${CLIENT_BUILD}`,
    'X-QwenWork-Build': CLIENT_BUILD,
    'X-QwenWork-Platform': PLATFORM,
    'X-QwenWork-Arch': ARCH,
    'X-QwenWork-Channel': 'stable',
    'X-QwenWork-App-Mode': 'standard',
  }
}

function pickString(source, keys) {
  for (const key of keys) {
    const value = source?.[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/** 读业务响应：兼容裸对象与 `{code, data}` 信封；显式非 ok code 返回 null。 */
function readData(payload) {
  if (!record(payload)) return null
  if (Object.hasOwn(payload, 'code') && !['ok', '200', 200].includes(payload.code)) return null
  return Object.hasOwn(payload, 'data') ? (record(payload.data) ? payload.data : null) : payload
}

function parseTokenPayload(value) {
  const source = record(value) ? value : {}
  const data = record(source.data) ? source.data : source
  const accessToken = pickString(data, ['token', 'device_token', 'access_token', 'accessToken']) ?? ''
  const refreshToken = pickString(data, ['refresh_token', 'refreshToken'])
  const expiresAt = parseTimestamp(data.expires_at ?? data.expiresAt ?? data.expire_time ?? data.expireTime)
  const refreshTokenExpiresAt = parseTimestamp(data.refresh_token_expires_at ?? data.refreshTokenExpiresAt)
  const uid = pickString(data, ['user_id', 'userId'])
  const userName = pickString(data, ['user_name', 'userName'])
  return {
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(refreshTokenExpiresAt === undefined ? {} : { refreshTokenExpiresAt }),
    ...(uid === undefined ? {} : { uid }),
    ...(userName === undefined ? {} : { userName }),
  }
}

export function sanitizeQwenworkCredential(raw) {
  if (!record(raw)) return null
  const deviceToken = pickString(raw, ['deviceToken', 'device_token', 'access_token', 'accessToken', 'security_oauth_token', 'token'])
  if (!deviceToken || deviceToken.length > 8192) return null
  const uid = pickString(raw, ['uid', 'user_id', 'userId'])
  const machineId = pickString(raw, ['machineId', 'machine_id'])
  const name = pickString(raw, ['name', 'nickname', 'user_name', 'userName'])
  const expiresAt = parseTimestamp(raw.expireTime ?? raw.expire_time ?? raw.expiresAt ?? raw.expires_at)
  const refreshTokenExpiresAt = parseTimestamp(raw.refreshTokenExpiresAt ?? raw.refresh_token_expires_at)
  const refreshToken = pickString(raw, ['refreshToken', 'refresh_token'])
  return {
    deviceToken,
    ...(refreshToken && refreshToken.length <= 8192 ? { refreshToken } : {}),
    ...(uid ? { uid: uid.slice(0, 120) } : {}),
    ...(name ? { name: name.slice(0, 80) } : {}),
    // machine_id 参与服务端设备绑定，必须稳定；缺失时从 uid 确定性派生。
    machineId: (machineId || (uid ? createHash('md5').update(`qwenwork-machine|${uid}`).digest('hex') : createHash('md5').update(deviceToken).digest('hex'))).slice(0, 64),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt } : {}),
  }
}

function buildCredential(payload, machineId) {
  const clean = sanitizeQwenworkCredential({
    deviceToken: payload.accessToken,
    refreshToken: payload.refreshToken,
    uid: payload.uid,
    name: payload.userName,
    expireTime: payload.expiresAt,
    refreshTokenExpiresAt: payload.refreshTokenExpiresAt,
    machineId,
  })
  return clean
}

function applyRefresh(credential, payload) {
  if (credential.uid && payload.uid && credential.uid !== payload.uid) return credential
  const next = buildCredential(payload, credential.machineId)
  if (!next) return credential
  if (next.refreshToken === undefined && credential.refreshToken !== undefined) {
    next.refreshToken = credential.refreshToken
  }
  if (next.uid === undefined && credential.uid !== undefined) next.uid = credential.uid
  if (next.name === undefined && credential.name !== undefined) next.name = credential.name
  if (next.refreshTokenExpiresAt === undefined && credential.refreshTokenExpiresAt !== undefined) {
    next.refreshTokenExpiresAt = credential.refreshTokenExpiresAt
  }
  return next
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('登录已取消'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('登录已取消'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function createDeviceSession() {
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge, nonce: randomUUID(), machineId: randomUUID() }
}

function buildAuthUrl(session) {
  const query = new URLSearchParams({
    challenge: session.challenge,
    challenge_method: 'S256',
    nonce: session.nonce,
    machine_id: session.machineId,
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
  })
  return `${BASE_URL}${DEVICE_SELECT_PATH}?${query.toString()}`
}

function buildPollUrl(session) {
  const query = new URLSearchParams({
    nonce: session.nonce,
    verifier: session.verifier,
    challenge_method: 'S256',
  })
  return `${BASE_URL}${POLL_PATH}?${query.toString()}`
}

async function fetchAccountContext(fetchImpl, credential, signal) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const response = await fetchImpl(`${BASE_URL}${ACCOUNT_CONTEXT_PATH}`, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${credential.deviceToken}`,
      ...clientIdentityHeaders(),
    },
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}`)
    error.status = response.status
    throw error
  }
  return response.json().catch(() => null)
}

function accountIdentity(accountContext) {
  const data = readData(accountContext)
  const user = record(data?.user) ? data.user : {}
  const plan = record(data?.plan) ? data.plan : {}
  const uid = pickString(user, ['id', 'user_id', 'userId']) ?? ''
  const name = pickString(user, ['name', 'user_name', 'userName']) ?? ''
  return {
    uid,
    name: name || uid,
    plan,
  }
}

/** 额度读取：个人版读钱包三桶 + quota.remaining；商务/企业版只展示套餐名。 */
async function fetchUsageWith(handle, credential, signal) {
  signal?.throwIfAborted()
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${credential.deviceToken}`,
    ...clientIdentityHeaders(),
  }
  async function readUsage(path) {
    requestSignal.throwIfAborted()
    const response = await handle.fetch(`${BASE_URL}${path}`, { headers, redirect: 'error', signal: requestSignal }).catch(() => null)
    requestSignal.throwIfAborted()
    if (!response?.ok) {
      await response?.body?.cancel().catch(() => {})
      // 钱包单独拒绝授权不否定刚成功读取的账号和总余额。
      if (response?.status === 401 || (path === ACCOUNT_CONTEXT_PATH && response?.status === 403)) {
        throw Object.assign(new Error('auth_expired'), { status: response.status })
      }
      return null
    }
    const body = await response.json().catch(() => null)
    requestSignal.throwIfAborted()
    return body
  }
  const contextBody = await readUsage(ACCOUNT_CONTEXT_PATH)
  const identity = accountIdentity(contextBody)
  const boundUids = [handle.entry?.uid, credential.uid].filter(Boolean)
  if (!readData(contextBody) || (identity.uid && boundUids.some(uid => uid !== identity.uid))) {
    return { signedIn: true, plan: '', balance: null, windows: [], error: 'upstream_error' }
  }
  const usage = parseQwenWorkPersonalUsage(contextBody)
  const windows = usage ? parseQwenWorkWallets(await readUsage(WALLETS_PATH)) : []
  return {
    signedIn: true,
    uid: identity.uid || credential.uid || '',
    name: identity.name || credential.name || '',
    plan: usage?.plan ?? identity.plan?.name ?? '',
    balance: usage?.balance ?? null,
    unit: usage?.unit,
    windows,
    updatedAt: Date.now(),
    error: '',
  }
}

function raceAbort(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('请求已取消'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('请求已取消'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

// 刷新单飞：按管理器实例（transportScope）隔离，同一账号并发的目录/额度/推理请求只触发一次 deviceToken/refresh。
const refreshScopes = new WeakMap()
function refreshMapFor(scope) {
  if (!scope || typeof scope !== 'object') return new Map()
  let map = refreshScopes.get(scope)
  if (!map) { map = new Map(); refreshScopes.set(scope, map) }
  return map
}

async function ensureFreshCredential(handle, signal, { force = false } = {}) {
  signal?.throwIfAborted()
  const credential = await handle.getCredential()
  signal?.throwIfAborted()
  if (!credential) return null
  const needsRefresh = force || (Number.isFinite(credential.expiresAt) && credential.expiresAt - Date.now() < 5 * 60_000)
  if (!needsRefresh) return credential

  const refreshInFlight = refreshMapFor(handle.transportScope)
  const lockKey = handle.entry?.id || credential.uid || 'default'
  if (refreshInFlight.has(lockKey)) {
    const joined = await raceAbort(refreshInFlight.get(lockKey), signal).catch(error => {
      if (signal?.aborted) throw error
      return null
    })
    return joined || credential
  }

  const job = (async () => {
    const latest = await handle.getCredential()
    if (!latest) return null
    if (!force && (!Number.isFinite(latest.expiresAt) || latest.expiresAt - Date.now() >= 5 * 60_000)) return latest
    if (!latest.refreshToken) return latest

    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const response = await handle.fetch(`${BASE_URL}${REFRESH_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': `qoderwork/${CLIENT_VERSION}`,
      },
      body: JSON.stringify({ refresh_token: latest.refreshToken }),
      redirect: 'error',
      signal: timeout,
    }).catch(() => null)
    if (!response) return latest
    if (response.status === 401 || response.status === 403) {
      // 终态：refresh_token 已失效，保留凭据让后续调用按 401 报「需重新登录」。
      return latest
    }
    if (!response.ok) return latest
    const body = await response.json().catch(() => null)
    const payload = parseTokenPayload(body)
    if (!payload.accessToken) return latest
    const next = applyRefresh(latest, payload)
    if (JSON.stringify(next) !== JSON.stringify(latest)) {
      await handle.saveCredential(next, latest)
    }
    return next
  })()

  refreshInFlight.set(lockKey, job)
  // 单个调用方取消等待时，共享续期仍在运行；只在续期本身结束后移除记录。
  const clear = () => {
    if (refreshInFlight.get(lockKey) === job) refreshInFlight.delete(lockKey)
  }
  void job.then(clear, clear)
  return (await raceAbort(job, signal)) || credential
}

async function fetchCatalogWith(handle, credential, signal) {
  const session = newQwenworkCosySession({
    uid: credential.uid || '',
    dataPolicyAgreed: handle.entry?.dataPolicyAgreed === true,
    securityOauthToken: credential.deviceToken,
    refreshToken: credential.refreshToken,
    machineId: credential.machineId,
  })
  const url = `${BASE_URL}${MODEL_LIST_PATH}`
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const response = await handle.fetch(url, {
    headers: qwenworkCosyHeaders(session, url, ''),
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  const body = response.ok ? await response.json().catch(() => null) : await readRejection(response)
  if (isPolicyRejection(body)) {
    const error = new Error(dataPolicyMessage(handle.entry))
    error.code = 'data_policy_required'
    throw error
  }
  if (response.status === 401 || response.status === 403) {
    const error = new Error('auth_expired')
    error.status = response.status
    throw error
  }
  if (!response.ok) return null
  const catalog = parseQwenWorkCatalog(body)
  if (!catalog?.some(row => row.thinkingPolicy?.toggle)) return catalog
  // Only augment IDs that this account already advertises on the legacy
  // inference route. A denied/unavailable desktop catalog must not affect it.
  try {
    const desktopTimeout = AbortSignal.timeout(4_000)
    const desktop = await handle.fetch(BASE_URL + DESKTOP_MODEL_LIST_PATH, {
      headers: { ...clientIdentityHeaders(), Authorization: 'Bearer ' + credential.deviceToken, Accept: 'application/json' },
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, desktopTimeout]) : desktopTimeout,
    })
    if (!desktop.ok) { await desktop.body?.cancel().catch(() => {}); return catalog }
    return enrichQwenWorkCatalog(catalog, await desktop.json())
  } catch {
    signal?.throwIfAborted()
    return catalog
  }
}

// ── 推理请求构造 ─────────────────────────────────────────────────────────────

function contentText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('')
  }
  return ''
}

function normalizeToolCall(call) {
  if (!record(call)) return null
  const fn = record(call.function) ? call.function : {}
  const name = typeof fn.name === 'string' ? fn.name : ''
  if (!name || call.type !== 'function') return null
  return {
    id: typeof call.id === 'string' && call.id ? call.id : `call_${randomUUID()}`,
    type: 'function',
    ...(typeof call.index === 'number' && Number.isFinite(call.index) ? { index: call.index } : {}),
    function: {
      name,
      ...(typeof fn.arguments === 'string' ? { arguments: fn.arguments } : { arguments: '{}' }),
      ...(typeof fn.description === 'string' && fn.description ? { description: fn.description.slice(0, 2048) } : {}),
      ...(record(fn.parameters) ? { parameters: fn.parameters } : {}),
    },
  }
}

function normalizeToolDefinition(tool) {
  if (!record(tool) || tool.type !== 'function' || !record(tool.function)) return null
  const fn = tool.function
  if (typeof fn.name !== 'string' || !fn.name) return null
  return {
    type: 'function',
    function: {
      name: fn.name,
      ...(typeof fn.description === 'string' && fn.description ? { description: fn.description.slice(0, 2048) } : {}),
      ...(record(fn.parameters) ? { parameters: fn.parameters } : {}),
    },
  }
}

function normalizeHistory(messages) {
  const history = []
  for (const message of messages) {
    if (!record(message)) continue
    const role = message.role
    if (role !== 'user' && role !== 'assistant' && role !== 'tool') continue
    const row = {
      role,
      content: message.content === undefined ? '' : message.content,
    }
    if (Array.isArray(message.tool_calls)) {
      const calls = message.tool_calls.map(normalizeToolCall).filter(Boolean)
      if (calls.length) row.tool_calls = calls
    }
    if (typeof message.tool_call_id === 'string' && message.tool_call_id) {
      row.tool_call_id = message.tool_call_id
    }
    history.push(row)
  }
  return history
}

function buildInferAsk(parsed, row, request) {
  const messages = Array.isArray(parsed.messages) ? parsed.messages.filter(record) : []
  const systemText = messages
    .filter(message => message.role === 'system')
    .map(message => contentText(message.content))
    .filter(Boolean)
    .join('\n\n') || undefined
  const history = normalizeHistory(messages.filter(message => message.role !== 'system'))
  const lastUser = [...history].reverse().find(message => message.role === 'user')
  const userText = lastUser ? contentText(lastUser.content) : ''
  const maxTokens = finite(request?.maxTokens) ?? finite(parsed.max_tokens) ?? finite(parsed.max_completion_tokens)
  const selected = typeof request?.reasoningEffort === 'string' && request.reasoningEffort
    ? request.reasoningEffort
    : (typeof parsed.reasoning_effort === 'string' ? parsed.reasoning_effort : undefined)
  const policy = row?.thinkingPolicy
  const effort = policy?.toggle ? undefined
    : policy?.controls ? (Object.hasOwn(policy.controls, selected) ? policy.controls[selected] : undefined)
    : Array.isArray(row?.efforts) && !row.efforts.includes(selected === 'none' ? 'off' : selected) ? undefined : selected
  const tools = Array.isArray(parsed.tools)
    ? parsed.tools.map(normalizeToolDefinition).filter(Boolean)
    : []
  const isReasoning = policy?.toggle ? selected !== 'off' && selected !== 'none' : effort !== undefined
    ? effort !== 'off' && effort !== 'none' && row?.reasoning !== false
    : row?.reasoning === true
  const contextWindow = finite(row?.contextWindow) ?? finite(row?.context) ?? undefined
  return {
    modelKey: typeof parsed.model === 'string' && parsed.model ? parsed.model : row?.id,
    userText,
    ...(systemText !== undefined ? { systemText } : {}),
    isReasoning,
    history,
    ...(maxTokens !== null ? { maxTokens } : {}),
    ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    contextWindow,
    maxInputTokens: contextWindow,
    displayName: row?.name ?? '',
    isVl: (row?.vision ?? row?.attachment) === true,
    tools,
    source: 'system',
    format: 'openai',
  }
}

function failureResponse(status, message, retryAfter) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...(retryAfter ? { 'retry-after': retryAfter } : {}) },
  })
}

function parseErrorBody(text) {
  try {
    const parsed = JSON.parse(text)
    if (record(parsed) && typeof parsed.body === 'string') {
      try {
        return JSON.parse(parsed.body)
      } catch {
        return parsed
      }
    }
    return parsed
  } catch {
    return null
  }
}

async function readRejection(response) {
  const raw = await response.text().catch(() => '')
  return parseErrorBody(raw) ?? (!response.ok && raw.length < 512 && !raw.includes('<') ? { message: raw } : null)
}

function isPolicyRejection(data) {
  return (qwenRefusal(data) ?? qwenRefusal(typeof data?.body === 'string' ? parseErrorBody(data.body) : data?.body)) === 'policy'
}

/** 只标记本模块刚生成的额度拒单响应（账号级冷却换号；同 Loomy 的弱引用纪律）。 */
const quotaRefusals = new WeakSet()
/** UTC+8 次日 0 点（日钱包按自然日重置；与账号池额度冷却同口径）。 */
function nextUtc8DayStartMs(nowMs = Date.now()) {
  const shifted = nowMs + 8 * 3_600_000
  return nowMs + (86_400_000 - ((shifted % 86_400_000) + 86_400_000) % 86_400_000)
}

// 额度码/额度文案拒单 → 账号级 429 + retry-after 到每日重置；传输层据此冷却换号。
function quotaRefusal() {
  const retryMs = nextUtc8DayStartMs() - Date.now()
  const refusal = new Response(JSON.stringify({ error: { message: '千问办公当前账号积分不足或额度受限，已切换账号或待每日重置。' } }), {
    status: 429,
    headers: { 'content-type': 'application/json; charset=utf-8', 'retry-after': String(Math.max(1, Math.ceil(retryMs / 1000))) },
  })
  quotaRefusals.add(refusal)
  return refusal
}

async function sendInfer(handle, credential, ask, signal) {
  const client = await QwenworkEncryptedInfer.create({
    user: {
      uid: credential.uid || '',
      dataPolicyAgreed: handle.entry?.dataPolicyAgreed === true,
      securityOauthToken: credential.deviceToken,
    },
    machineId: credential.machineId,
    host: BASE_URL,
    clientVersion: QWENWORK_COSY_VERSION,
  })
  let prepared
  try {
    prepared = client.prepareInfer(ask)
  } finally {
    client.dispose()
  }
  const target = prepared.url.startsWith('http')
    ? prepared.url
    : `${BASE_URL}${prepared.url.startsWith('/') ? '' : '/'}${prepared.url}`
  const timeout = AbortSignal.timeout(180_000)
  return handle.fetch(target, {
    method: 'POST',
    headers: {
      ...prepared.headers,
      ...clientIdentityHeaders(),
      'x-internal-model-key': ask.modelKey,
    },
    body: prepared.body,
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
}

// ── 渠道规格 ─────────────────────────────────────────────────────────────────

export const qwenworkSpec = Object.freeze({
  id: 'qwenwork',
  title: '千问办公',
  protocol: 'openai-completions',
  baseUrl: `${BASE_URL}/v1`,

  authMethods: ['browser', 'credential'],
  credentialHint: '粘贴含 device_token / refresh_token 的 JSON 凭据（或直接粘贴 device token）',
  // 目录带账号身份及同意状态。不能拿第一个号的型号给高余额但无此型号的备号试发。
  catalogUnion: true,
  catalogRouteKey: row => row && JSON.stringify([row.id, row.context, row.contextOptions, row.output, row.attachment, row.efforts, row.thinkingPolicy, row.free]),
  balanceForModel: (account, model) => model?.free || model?.rate === 0 ? null : account.balance,
  fallbackModels: [],
  acceptEmptyCatalog: true,
  catalogCacheRevision: 'thinking-policy-2',
  // 桌面目录的 default_level 是上游权威声明；共享设置层不得再把它提升成更高档。
  preserveDeclaredEffort: true,
  restoreLegacyCatalog(row) {
    return row.reasoning === true && (!Array.isArray(row.efforts) || !row.efforts.length)
      ? { ...row, efforts: ['off', 'medium'], defaultEffort: 'medium', thinkingPolicy: { toggle: true } }
      : row
  },
  sanitizeCredential: sanitizeQwenworkCredential,
  retryRateLimited: true,
  // 额度码拒单（内部标记）→ 账号级冷却换号；其余 429 是频控，provider 级。
  rateLimitScope: response => (quotaRefusals.has(response) ? 'account' : 'provider'),
  compat: { supportsStore: false },

  async loginWithBrowser({ fetch, signal, onUrl }) {
    const session = createDeviceSession()
    const loginUrl = buildAuthUrl(session)
    onUrl?.(loginUrl)
    if (typeof openLoginBrowser === 'function') { try { openLoginBrowser(loginUrl) } catch { /* 由客户端登录链接兜底 */ } }

    const pollUrl = buildPollUrl(session)
    const deadline = Date.now() + LOGIN_TIMEOUT_MS
    let payload = null
    let failures = 0
    while (Date.now() < deadline) {
      signal?.throwIfAborted()
      try {
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        const response = await fetch(pollUrl, {
          method: 'GET',
          headers: { Accept: 'application/json', 'User-Agent': `qoderwork/${CLIENT_VERSION}` },
          redirect: 'error',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        })
        failures = 0
        if (response.status === 404) {
          await sleep(POLL_INTERVAL_MS, signal)
          continue
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const body = await response.json().catch(() => null)
        const parsed = parseTokenPayload(body)
        if (parsed.accessToken) {
          payload = parsed
          break
        }
        await sleep(POLL_INTERVAL_MS, signal)
      } catch (error) {
        if (signal?.aborted) throw error
        failures += 1
        if (failures >= POLL_MAX_FAILURES) throw new Error('无法连接千问办公登录服务，请稍后重试')
        await sleep(POLL_INTERVAL_MS, signal)
      }
    }
    if (!payload?.accessToken) throw new Error('登录等待已超时，请重新发起登录')

    const credential = buildCredential(payload, session.machineId)
    if (!credential) throw new Error('登录响应缺少有效的访问令牌')

    const context = await fetchAccountContext(fetch, credential, signal).catch(() => null)
    const identity = context ? accountIdentity(context) : null
    if (identity?.uid && credential.uid && identity.uid !== credential.uid) throw new Error('千问办公账号身份不一致，请重新登录')
    const uid = identity?.uid || credential.uid || ''
    const name = identity?.name || credential.name || (uid ? `千问办公账号 ${uid.slice(0, 8)}` : '千问办公账号')
    return {
      credential: { ...credential, uid, name },
      uid,
      name,
    }
  },

  async parseCredential(raw, { fetch, signal, resolveRef }) {
    let input = raw
    if (input.startsWith('ref:')) {
      const ref = input.slice(4).trim()
      if (!/^(UNIFIED_ROUTER_)?QWENWORK_ACCOUNT_[0-9A-F]{6}$/.test(ref)) throw new Error('未知的凭据引用')
      input = await resolveRef?.(ref)
      if (!input) throw new Error('凭据引用不存在')
    }
    let parsed
    try {
      parsed = JSON.parse(input)
    } catch {
      parsed = { deviceToken: input }
    }
    const credential = sanitizeQwenworkCredential(parsed)
    if (!credential) throw new Error('缺少有效的千问办公 device token')
    const context = await fetchAccountContext(fetch, credential, signal).catch(() => null)
    if (!context) throw new Error('凭据无效或已过期，请重新登录')
    const identity = accountIdentity(context)
    if (credential.uid && identity.uid && credential.uid !== identity.uid) throw new Error('千问办公账号身份不一致，请重新登录')
    const uid = credential.uid || identity.uid
    return {
      credential: {
        ...credential,
        uid,
        name: credential.name || identity.name || (uid ? `千问办公账号 ${uid.slice(0, 8)}` : '千问办公账号'),
      },
      uid,
      name: credential.name || identity.name || '千问办公账号',
    }
  },

  async fetchModels(handle, { signal }) {
    const credential = await ensureFreshCredential(handle, signal)
    if (!credential) return null
    try {
      return await fetchCatalogWith(handle, credential, signal)
    } catch (error) {
      if (error?.status === 401 || error?.status === 403) {
        const refreshed = await ensureFreshCredential(handle, signal, { force: true }).catch(() => null)
        if (refreshed && refreshed.deviceToken !== credential.deviceToken) {
          return fetchCatalogWith(handle, refreshed, signal)
        }
      }
      throw error
    }
  },

  async fetchUsage(handle, { signal }) {
    const credential = await ensureFreshCredential(handle, signal)
    if (!credential) return { signedIn: false, error: 'credential_error' }
    try {
      return await fetchUsageWith(handle, credential, signal)
    } catch (error) {
      if (error?.status !== 401 && error?.status !== 403) throw error
    }
    const refreshed = await ensureFreshCredential(handle, signal, { force: true }).catch(() => null)
    signal?.throwIfAborted()
    if (refreshed && refreshed.deviceToken !== credential.deviceToken) {
      try { return await fetchUsageWith(handle, refreshed, signal) } catch (error) {
        if (error?.status !== 401 && error?.status !== 403) throw error
      }
    }
    return { signedIn: false, error: 'auth_expired' }
  },

  async createTransport(handle) {
    const initialCredential = await ensureFreshCredential(handle)
    const expired = credential => !credential || Number.isFinite(credential.expiresAt) && credential.expiresAt <= Date.now()
    if (expired(initialCredential)) throw new Error('千问办公凭据缺失或已过期，请重新登录')
    const final = new WeakSet()
    return {
      isFinalRejection: response => response.status === 400 || final.has(response),
      async fetch(input, init, { row, request, onQuotaRefusal, onQuotaObserved, onLowBalanceFailure } = {}) {
        const isRequest = typeof Request !== 'undefined' && input instanceof Request
        const url = new URL(isRequest ? input.url : input)
        if (url.origin !== BASE_URL) throw new Error('千问办公推理地址无效')
        const signal = init?.signal ?? (isRequest ? input.signal : undefined)
        let body = init?.body
        if (body === undefined && isRequest) body = await input.clone().text()
        let parsed = {}
        if (typeof body === 'string' && body) {
          try { parsed = JSON.parse(body) } catch { parsed = {} }
        }
        const ask = buildInferAsk(record(parsed) ? parsed : {}, row, request)

        let credential = await ensureFreshCredential(handle, signal)
        if (expired(credential)) return failureResponse(401, '千问办公登录已失效，请重新登录。')
        let response = await sendInfer(handle, credential, ask, signal)

        // 鉴权失败（401/403）：刷新 device token 后重试一次。
        let rejection
        if (response.status === 401 || response.status === 403) {
          // 政策拒绝不会因重新登录而解决。先归类，避免重复请求和误报登录失效。
          rejection = await readRejection(response)
          if (isPolicyRejection(rejection)) return failureResponse(400, dataPolicyMessage(handle.entry))
          if (qwenRefusal(rejection) === 'quota') return quotaRefusal()
          const refreshed = await ensureFreshCredential(handle, signal, { force: true }).catch(() => null)
          if (refreshed && refreshed.deviceToken !== credential.deviceToken) {
            credential = refreshed
            response = await sendInfer(handle, credential, ask, signal)
            rejection = undefined
          }
        }

        if (response.ok && /^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '')) {
          // 流内额度拒单（HTTP 200 + 错误信封/错误事件）：点数不够时上游可能不带
          // 额度码、只回拒绝事件，宿主侧表现为「流式传输错误」。这里把拒单报告给
          // 推理装配层：尚未投递任何字节时立即换号重放；已投递或池耗尽则按
          // 拒单帧收尾（装配层已冷却该账号到每日重置）。
          const stream = normalizeQwenWorkStream(response, {
            signal,
            entry: handle.entry,
            onQuotaRefusal: consumer => onQuotaRefusal?.(quotaRefusal(), consumer),
            onQuotaObserved: () => onQuotaObserved?.(quotaRefusal()),
            onRateLimited: () => onQuotaObserved?.(new Response(null, { status: 429 })),
            // 未分类流错误（「流式请求错误」/提前中断等）：装配层按该账号
            // 已知余额决定是否换号（余额 < 50 默认切换重试）。
            onStreamError: onLowBalanceFailure,
          })
          if (stream) return stream
          return failureResponse(502, '千问办公未返回可用的流式响应。')
        }

        const data = rejection === undefined ? await readRejection(response) : rejection
        if (isPolicyRejection(data)) return failureResponse(400, dataPolicyMessage(handle.entry))
        const kind = qwenRefusal(data)
        if (kind === 'quota') {
          // 额度码是**账号级**事实（日钱包按 UTC+8 自然日重置）：带 retry-after
          // 并内部标记，让管理器冷却该账号并换号；无标记的 429 是频率限制，
          // provider 级、不换号（对齐 magpie「额度拒单 → 429 换号」口径）。
          return quotaRefusal()
        }
        if (response.status === 401 || response.status === 403 || kind === 'auth') {
          return failureResponse(401, '千问办公登录已失效，请重新登录。')
        }
        if (response.status === 429 || kind === 'limited') return failureResponse(429, '千问办公请求频率受限，请稍后重试。', response.headers.get('retry-after'))
        if (kind === 'output' || kind === 'ambiguous') {
          const failure = failureResponse(502, '千问办公未返回可用的流式响应。')
          final.add(failure)
          return failure
        }
        if (response.ok) {
          return failureResponse(502, '千问办公未返回可用的流式响应。')
        }
        return failureResponse(502, '千问办公推理请求失败。')
      },
    }
  },
})

export default qwenworkSpec

// 供测试直接调用的纯函数/内部实现。
export const __testing = {
  buildAuthUrl,
  buildPollUrl,
  createDeviceSession,
  parseTokenPayload,
  sanitizeQwenworkCredential,
  buildCredential,
  applyRefresh,
  buildInferAsk,
  buildInferPayload: buildQwenworkInferPayload,
  parseErrorBody,
  accountIdentity,
  setOpenLoginBrowser(fn) { openLoginBrowser = fn },
  BASE_URL,
  CLIENT_ID,
  MODEL_LIST_PATH,
}
