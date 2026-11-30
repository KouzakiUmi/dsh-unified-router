// AStudio（科大讯飞 Astron Studio）自管多账号渠道规格。
// 参考：@jianmu-plugins/opencode-astudio-auth (MIT)、dsh-astudio-connect (MIT) 与本机 AStudio 3.6.x 实测。
import { existsSync, readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { launchIsolatedBrowserCookieLogin } from '../browser-login.js'

const execFileAsync = promisify(execFile)

const GATEWAY_ORIGIN = 'https://astronstudio-api-volces-prod.xf-yun.com'
const MODELS_URL = `${GATEWAY_ORIGIN}/api/v1/model-manager/models`
const RESPONSES_BASE_URL = `${GATEWAY_ORIGIN}/model-gateway/v1`
const RESPONSES_PATH = '/model-gateway/v1/responses'
const STUDIO_ORIGIN = 'https://agent.xfyun.cn'
const SSO_ORIGIN = 'https://sso.xfyun.cn'
const STUDIO_VERSION = '3.7.1'
const CLIENT_TYPE = process.platform === 'darwin' ? '22' : '21'

// 兜底表 = 2026-11-30 真拉结果（带 `clientVersion` 头，账号 22094604066）：
// 网关 model-manager 共发布 9 条，逐条抄自上游字段（context/output/思考档/免费标）。
// ⚠️ 不带 `clientVersion` 时同一账号只回 6 条（少 zhipu/glm-5.3、zhipu/glm-5.3-flash、
// xdeepseek-flash-in），那是**头的差异**、不是账号权限差异 —— 见 readModelCatalog。
export const ASTUDIO_FALLBACK_MODELS = Object.freeze([
  { id: 'xopglm52', name: 'GLM-5.2', context: 1_048_576, output: 100_000, efforts: ['off', 'high', 'max'], defaultEffort: 'high', protocol: 'openai-responses' },
  { id: 'astronclaw-auto', name: 'Auto', context: 262_144, output: 100_000, efforts: ['off', 'high'], defaultEffort: 'high', protocol: 'openai-responses' },
  { id: 'xopdsv4flash0731in', name: 'DeepSeek-V4-Flash', context: 1_048_576, output: 100_000, efforts: ['off', 'high', 'max'], defaultEffort: 'high', protocol: 'openai-responses' },
  { id: 'xopdeepseekv4pro0813', name: 'DeepSeek-V4-Pro', context: 1_048_576, output: 100_000, efforts: ['off', 'high', 'max'], defaultEffort: 'high', protocol: 'openai-responses' },
  { id: 'spark-x2.6', name: 'Spark-X2.6', context: 1_048_576, output: 100_000, efforts: ['off', 'high'], defaultEffort: 'high', protocol: 'openai-responses' },
  { id: 'spark-x2.6-4b', name: 'Spark-X2.6-Lite', context: 1_048_576, output: 110_000, efforts: ['off', 'high'], defaultEffort: 'high', free: true, protocol: 'openai-responses' },
  { id: 'zhipu/glm-5.3', name: 'GLM-5.3', context: 1_048_576, output: 100_000, efforts: ['off', 'high', 'max'], defaultEffort: 'high', protocol: 'openai-responses' },
  { id: 'zhipu/glm-5.3-flash', name: 'GLM-5.3-Flash', context: 1_048_576, output: 100_000, efforts: ['off', 'high', 'max'], defaultEffort: 'high', protocol: 'openai-responses' },
  { id: 'xdeepseek-flash-in', name: 'DeepSeek-V4.1-Flash', context: 1_048_576, output: 100_000, efforts: ['off', 'high', 'max'], defaultEffort: 'high', attachment: true, protocol: 'openai-responses' },
])

function isValidJwt(token) {
  if (typeof token !== 'string' || !token || token.length > 4096) return false
  const parts = token.split('.')
  if (parts.length !== 3) return false
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return header?.alg === 'HS256' && Boolean(payload?.uid)
  } catch { return false }
}

function jwtUid(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'))
    return typeof payload?.uid === 'string' || typeof payload?.uid === 'number' ? String(payload.uid) : ''
  } catch { return '' }
}

/**
 * 是否有**网页会话**凭据（决定能否读积分 / 签到）。
 *
 * ⚠️ 判据只能是 `ssoSessionId`：实测（2026-11-24，本机登录态逐项对照）
 * `points/balance` 的放行条件——
 *
 * | 携带的 cookie | 结果 |
 * |---|---|
 * | `account_id` 单独 | `code 80000` 登录异常 |
 * | `token` 单独 | `code 80000` |
 * | `account_id` + `token` | `code 80000` |
 * | `ssoSessionId` 单独 | `code 0`，正常返回余额 |
 *
 * 即 `account_id` / `token` 都**不是**会话凭据。故不能用「cookieHeader 非空」
 * 当判据：只有 `account_id` 的账号会走进联网分支、再被 80000 判成 `auth_expired`，
 * 用户看到的是「额度读不到 + 登录已失效」，而账号其实只是没导入网页会话。
 */
function hasWebSession(cred) {
  return typeof cred?.ssoSessionId === 'string' && cred.ssoSessionId.trim().length > 0
}

function cookieHeader(cred) {
  if (!hasWebSession(cred)) return ''
  const sso = cred.ssoSessionId.trim()
  const token = cred.sessionToken || sso
  const parts = [`ssoSessionId=${sso}`, `sso_sessionid=${sso}`]
  if (cred.accountId) parts.push(`account_id=${cred.accountId}`)
  if (token) parts.push(`token=${token}`)
  return parts.join('; ')
}

/**
 * 从「只有网页会话」的粘贴内容里取出会话三件套。
 *
 * 支持三种形态（无图形桌面 / proot 等环境里，用户能在系统浏览器登录、但插件收割不到
 * Cookie，只能手动粘贴）：
 * 1. JSON：`{"ssoSessionId":"…","accountId":"…"}`（`token` / `uid` 可选）；
 * 2. Cookie 串：`ssoSessionId=…; account_id=…; token=…`；
 * 3. 裸 `ssoSessionId`（UUID 形态）。
 * 返回 null 表示这不是网页会话（例如裸 modelBearerToken）。
 */
function parseWebSession(raw) {
  const text = String(raw ?? '').trim()
  if (!text || text.length > 8192) return null
  let ssoSessionId = ''
  let accountId = ''
  let sessionToken = ''
  if (text.startsWith('{')) {
    let json
    try { json = JSON.parse(text) } catch { return null }
    if (!json || typeof json !== 'object') return null
    ssoSessionId = typeof json.ssoSessionId === 'string' ? json.ssoSessionId.trim() : ''
    accountId = typeof json.accountId === 'string' ? json.accountId.trim()
      : typeof json.uid === 'string' ? json.uid.trim() : ''
    sessionToken = typeof json.token === 'string' ? json.token.trim() : ''
  } else if (text.includes('=')) {
    // 换行复制（从控制台 / 聊天里粘）与分号都要能切；值做形态校验，避免把整段带
    // 换行的内容当成 ssoSessionId 去换 Token，最后报「换取失败」这种误导方向。
    for (const part of text.split(/[\n;]\s*/)) {
      const eq = part.indexOf('=')
      if (eq < 0) continue
      const key = part.slice(0, eq).trim().toLowerCase()
      const value = part.slice(eq + 1).trim()
      if (!value || /[\s"'<>]/.test(value)) continue
      if (key === 'ssosessionid' || key === 'sso_sessionid') ssoSessionId ||= value
      else if (key === 'account_id' || key === 'accountid' || key === 'uid') accountId ||= value
      else if (key === 'token') sessionToken ||= value
    }
  } else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) {
    ssoSessionId = text
  }
  // 形态校验：只接受会话 ID 的字符集，拒绝把任意长串当会话（换行 / 引号 / 尖括号）。
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(ssoSessionId)) return null
  return { ssoSessionId, ...(sessionToken ? { sessionToken } : {}), ...(accountId ? { accountId } : {}) }
}

function studioHeaders(cred) {
  return {
    accept: 'application/json',
    clientType: CLIENT_TYPE,
    studioVersion: STUDIO_VERSION,
    clientVersion: STUDIO_VERSION,
    ...(cookieHeader(cred) ? { cookie: cookieHeader(cred) } : {}),
  }
}

function beijingDateRange(now = Date.now()) {
  const bj = new Date(now + 8 * 3_600_000)
  const day = bj.toISOString().slice(0, 10)
  return {
    day,
    startTime: `${day} 00:00:00`,
    endTime: `${day} 23:59:59`,
  }
}

function parseBeijingIso(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  const trimmed = value.trim()
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed)) return trimmed
  return trimmed.includes('T') ? `${trimmed}+08:00` : `${trimmed.replace(' ', 'T')}+08:00`
}

async function discoverAStudioDataRoots() {
  const roots = []
  const push = dir => { if (typeof dir === 'string' && dir.trim() && !roots.includes(dir.trim())) roots.push(dir.trim()) }
  if (process.env.ASTUDIO_HOME) push(process.env.ASTUDIO_HOME)
  if (process.env.SYNARA_HOME) push(process.env.SYNARA_HOME)
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('reg', ['query', 'HKCU\\Software\\AStudioStorage'], { timeout: 3000 })
      for (const key of ['ProductionDataRoot', 'CanaryDataRoot', 'DevelopmentDataRoot']) {
        const match = new RegExp(`${key}\\s+REG_\\w+\\s+(.+)`).exec(stdout)
        if (match?.[1]) push(match[1].trim())
      }
    } catch {}
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    push(join(localAppData, 'Programs', 'AStudio Data'))
  }
  push(join(homedir(), '.acode', 'acode'))
  return roots
}

function readTomlBearer(tomlPath) {
  try {
    const raw = readFileSync(tomlPath, 'utf8')
    const tokenMatch = /experimental_bearer_token\s*=\s*"([^"]+)"/.exec(raw)
    const uidMatch = /\buid\s*=\s*"([^"]+)"/.exec(raw)
    return {
      modelBearerToken: tokenMatch?.[1] || '',
      uid: uidMatch?.[1] || '',
    }
  } catch { return { modelBearerToken: '', uid: '' } }
}

export function sanitizeAStudioCredential(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const modelBearerToken = typeof raw.modelBearerToken === 'string' ? raw.modelBearerToken.trim() : ''
  if (!modelBearerToken || modelBearerToken.length > 4096) return null
  const ssoSessionId = typeof raw.ssoSessionId === 'string' ? raw.ssoSessionId.trim().slice(0, 512) : ''
  const sessionToken = typeof raw.sessionToken === 'string' ? raw.sessionToken.trim().slice(0, 512)
    : typeof raw.token === 'string' ? raw.token.trim().slice(0, 512) : ''
  const accountId = typeof raw.accountId === 'string' ? raw.accountId.trim().slice(0, 120) : ''
  const uid = typeof raw.uid === 'string' ? raw.uid.trim().slice(0, 120) : (accountId || jwtUid(modelBearerToken))
  return {
    modelBearerToken,
    ...(ssoSessionId ? { ssoSessionId } : {}),
    ...(sessionToken ? { sessionToken } : {}),
    ...(accountId ? { accountId } : {}),
    ...(uid ? { uid } : {}),
  }
}

export function parseAStudioCatalog(json) {
  const list = json?.data?.models
  if (!astudioBizOk(json) || !Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    const id = typeof item?.slug === 'string' ? item.slug.trim() : ''
    if (!id || id.startsWith('builtin/') || seen.has(id)) continue
    if (item.visibility !== 'list' || item.supported_in_api === false) continue
    seen.add(id)
    const rawEfforts = Array.isArray(item.supported_reasoning_levels)
      ? item.supported_reasoning_levels.map(x => x?.effort).filter(Boolean)
      : []
    const efforts = rawEfforts.map(e => e === 'none' ? 'off' : e)
    const badgeEn = item.badge?.text?.en
    const free = typeof badgeEn === 'string' && badgeEn.toLowerCase() === 'free'
    const modalities = Array.isArray(item.input_modalities) ? item.input_modalities : []
    out.push({
      id,
      name: typeof item.display_name === 'string' && item.display_name.trim() ? item.display_name.trim() : id,
      context: [item.context_window, item.max_context_window].find(value => Number.isSafeInteger(value) && value > 0) ?? 262_144,
      output: [item.max_output_tokens, item.max_tokens].find(value => Number.isSafeInteger(value) && value > 0) ?? 100_000,
      attachment: modalities.includes('image'),
      efforts,
      defaultEffort: item.default_reasoning_level === 'none' ? 'off' : (typeof item.default_reasoning_level === 'string' ? item.default_reasoning_level : undefined),
      free,
      protocol: 'openai-responses',
    })
  }
  return out
}

async function fetchJsonSafe(fetchImpl, url, init, timeoutMs = 10_000) {
  const deadline = AbortSignal.timeout(timeoutMs)
  const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline
  const res = await fetchImpl(url, { ...init, signal, redirect: 'error' })
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status })
  return res.json()
}

// 会话/账号失效业务码：响应到达但不能再代表「操作成功」，需要重新登录。
const ASTUDIO_DEAD_CODES = [1002, 1005, 80000]
const ONBOARDING_POPUPS = new Set(['NEW_USER_DIALOG', 'NEW_USER_DIALOG_V2'])

// 业务层成功判定：code 缺省或 '0'/'200' 视为成功；其余（含字符串码）都是拒绝。
function astudioBizOk(json) {
  if (!json || typeof json !== 'object') return false
  return json.code == null || ['0', '200'].includes(String(json.code))
}

// 账号级**永久**失效：上游把该账号的模型 Key 停用（实测 2026-11-30，本机 4 个账号里 2 个
// 命中）。它与「token 过期」不同 —— 重新登录也解不开，只能换号或联系上游；因此不能
// 和普通 401 一样直接抛给会话，否则池里只要轮到这个号，整轮对话就 401 失败。
const ASTUDIO_ACCOUNT_DEAD_CODES = new Set(['API_KEY_DISABLED'])
const ASTUDIO_DEAD_HEADER = 'x-unified-router-astudio-account-dead'
const ASTUDIO_DEAD_RETRY_MS = 10 * 60_000

function accountDeadReason(json) {
  const code = String(json?.code ?? json?.error?.code ?? '').toUpperCase()
  return ASTUDIO_ACCOUNT_DEAD_CODES.has(code) ? code : ''
}

function gatewayAuthStatus(status, json) {
  if (status === 401 || status === 403) return status
  // 业务码形态的封禁（HTTP 200 + `code: API_KEY_DISABLED`）同样按 401 处理：
  // `Number('API_KEY_DISABLED')` 是 NaN，不匹配下面的会话失效码表。
  if (ASTUDIO_ACCOUNT_DEAD_CODES.has(String(json?.code ?? json?.error?.code ?? '').toUpperCase())) return 401
  const businessCode = Number(json?.code)
  if (ASTUDIO_DEAD_CODES.includes(businessCode)) return 401
  const code = String(json?.error?.code ?? json?.error?.type ?? '').toLowerCase()
  if (['invalid_api_key', 'invalid_token', 'authentication_error'].includes(code)) return 401
  if (['permission_denied', 'forbidden', 'insufficient_permissions'].includes(code)) return 403
  return 0
}

const authMessage = (status, dead = '') => dead
  ? 'AStudio 账号已被平台封禁（API_KEY_DISABLED），请改用其他账号或联系 AStudio 支持。'
  : status === 403
    ? 'AStudio 模型网关拒绝授权，请检查当前账号是否有权调用此模型。'
    : 'AStudio 模型网关凭据失效，请重新登录或导入有效的模型凭据。'

async function readModelCatalog(fetchImpl, credential, signal, timeoutMs) {
  const deadline = AbortSignal.timeout(timeoutMs ?? 10_000)
  const res = await fetchImpl(MODELS_URL, {
    headers: {
      authorization: `Bearer ${credential.modelBearerToken}`,
      accept: 'application/json',
      // ⚠️ `clientVersion` 不是可选装饰：实测（2026-11-30，本机桌面端 3.7.1 对照）
      // 不带它时 model-manager 只回 6 条，带 `clientVersion`（或 `studioVersion`）才回
      // 完整 9 条 —— 少掉的正是 zhipu/glm-5.3、zhipu/glm-5.3-flash、xdeepseek-flash-in。
      // 桌面端由 `withClientVersionHeaders` 自动加这个头，本插件必须显式补齐。
      clientVersion: STUDIO_VERSION,
    },
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    redirect: 'error',
  })
  if (!res.ok) {
    const detail = await readSmallJson(res).catch(() => null)
    const status = gatewayAuthStatus(res.status, detail)
    if (!status) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status })
    const dead = accountDeadReason(detail)
    throw Object.assign(new Error(authMessage(status, dead)), { status, ...(dead ? { dead } : {}) })
  }
  const json = await res.json()
  const dead = accountDeadReason(json)
  const status = gatewayAuthStatus(0, json)
  if (status) throw Object.assign(new Error(authMessage(status, dead)), { status, ...(dead ? { dead } : {}) })
  if (!astudioBizOk(json) || !Array.isArray(json?.data?.models)) throw new Error('AStudio 模型目录读取失败。')
  return parseAStudioCatalog(json)
}

async function readSmallJson(response) {
  if (!/^application\/(?:json|[\w.+-]+\+json)(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')
    || Number(response.headers.get('content-length')) > 16_384) return null
  const reader = response.clone().body?.getReader()
  if (!reader) return null
  const decoder = new TextDecoder()
  const deadline = setTimeout(() => { void reader.cancel().catch(() => {}) }, 2_000)
  deadline.unref?.()
  let length = 0, text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(text + decoder.decode())
      length += value.byteLength
      if (length > 16_384) return null
      text += decoder.decode(value, { stream: true })
    }
  } catch { return null }
  finally { clearTimeout(deadline); void reader.cancel().catch(() => {}); reader.releaseLock() }
}

function authFailureResponse(status, dead = '') {
  return Response.json({ error: {
    // dead 优先：403 + API_KEY_DISABLED 时信封必须自洽，否则 code 说「拒绝授权」而 message 说「已封禁」。
    code: dead ? 'account_disabled' : status === 403 ? 'permission_denied' : 'invalid_api_key',
    message: authMessage(status, dead),
  } }, { status, headers: dead ? { [ASTUDIO_DEAD_HEADER]: '1' } : undefined })
}

async function exchangeBearerToken(fetchImpl, cred, signal) {
  const res = await fetchImpl(`${STUDIO_ORIGIN}/xingchen-studio/auth/bearer-token`, {
    method: 'POST',
    headers: { ...studioHeaders(cred), 'content-type': 'application/json' },
    body: '{}',
    signal,
  })
  if (!res.ok) return null
  const json = await res.json().catch(() => null)
  const token = json?.data?.modelBearerToken || json?.data?.token || json?.modelBearerToken
  return typeof token === 'string' && token.length > 20 ? token : null
}

async function readLocalAStudio() {
  const roots = await discoverAStudioDataRoots()
  for (const root of roots) {
    const sessionPath = join(root, 'userdata', 'astron-session.json')
    if (existsSync(sessionPath)) {
      try {
        const data = JSON.parse(readFileSync(sessionPath, 'utf8'))
        if (data?.banned === true) throw new Error('本机 AStudio 账号处于受限状态')
        const cred = sanitizeAStudioCredential({
          modelBearerToken: data.modelBearerToken,
          ssoSessionId: data.ssoSessionId,
          sessionToken: data.token,
          accountId: data.accountId || data.uid,
          uid: data.uid || data.accountId,
        })
        if (cred) {
          return {
            credential: cred,
            uid: cred.uid || cred.accountId || '',
            name: cred.uid ? `AStudio (${cred.uid.slice(-4)})` : 'AStudio 本机账号',
          }
        }
      } catch (err) {
        if (err?.message?.includes('受限')) throw err
      }
    }
    const tomlPath = join(root, 'runtime', 'acode-home', 'config.toml')
    if (existsSync(tomlPath)) {
      const parsed = readTomlBearer(tomlPath)
      const cred = sanitizeAStudioCredential(parsed)
      if (cred) {
        return {
          credential: cred,
          uid: cred.uid || '',
          name: cred.uid ? `AStudio (${cred.uid.slice(-4)})` : 'AStudio 本机账号',
        }
      }
    }
  }
  return null
}

export const astudioSpec = {
  id: 'astudio',
  title: 'AStudio',
  protocol: 'openai-responses',
  baseUrl: RESPONSES_BASE_URL,
  authMethods: ['local', 'browser', 'credential'],
  credentialHint: '粘贴 modelBearerToken（JWT）、astron-session.json 内容，或仅 ssoSessionId（自动换取推理 Token）',
  checkinResetHour: 0,
  taskResetHour: 0,
  taskDoneScope: 'account',
  fallbackModels: ASTUDIO_FALLBACK_MODELS,
  acceptEmptyCatalog: true,
  // Older cache files may contain a row synthesized by the client, not approved by the upstream catalog.
  // v3：目录请求补 `clientVersion` 后上游从 6 条变 9 条，旧缓存必须失效重采。
  catalogCacheRevision: 'gateway-evidence-v3',
  sanitizeCredential: sanitizeAStudioCredential,

  // 账号级永久失效（API_KEY_DISABLED）由推理层换号，而不是把 401 抛给会话。
  // 返回 null 表示这次失败不属于账号自身，保持原有「直接返回响应」的行为。
  accountFailure(response) {
    return response?.headers?.get?.(ASTUDIO_DEAD_HEADER) ? { retryMs: ASTUDIO_DEAD_RETRY_MS } : null
  },

  async importLocal({ fetch, signal }) {
    const found = await readLocalAStudio()
    if (!found) throw new Error('未检测到本机 AStudio 登录态')
    // 校验 bearer 可用
    await readModelCatalog(fetch, found.credential, signal)
    return found
  },

  async loginWithBrowser({ fetch, signal, onUrl }) {
    // 独立临时 Profile 浏览器打开官网登录页（支持手机验证码 / 微信扫码 / 账号密码，天然支持多账号隔离）
    const loginUrl = `${STUDIO_ORIGIN}/studio-credits`
    const rankDomain = domain => {
      const d = String(domain || '').toLowerCase().replace(/^\./, '')
      if (d === 'agent.xfyun.cn') return 3
      if (d === 'xfyun.cn') return 2
      if (d.endsWith('.xfyun.cn')) return 1
      return 0
    }
    const harvested = await launchIsolatedBrowserCookieLogin({
      url: loginUrl,
      cookieUrls: [STUDIO_ORIGIN, 'https://xfyun.cn', SSO_ORIGIN],
      onUrl,
      signal,
      fetchImpl: fetch,
      async matchCookies(cookies) {
        const picked = new Map()
        for (const c of cookies) {
          const rank = rankDomain(c?.domain)
          if (rank === 0 || !c?.name || typeof c.value !== 'string' || !c.value) continue
          const prev = picked.get(c.name)
          if (!prev || rank >= prev.rank) picked.set(c.name, { value: c.value, rank })
        }
        const ssoSessionId = picked.get('ssoSessionId')?.value || picked.get('sso_sessionid')?.value || ''
        const accountId = picked.get('account_id')?.value || ''
        const sessionToken = picked.get('token')?.value || ssoSessionId
        if (!ssoSessionId || !accountId) return null
        const baseCred = { ssoSessionId, sessionToken, accountId, uid: accountId }
        const bearer = await exchangeBearerToken(fetch, baseCred, signal).catch(() => null)
        if (!bearer) return null
        const credential = sanitizeAStudioCredential({ ...baseCred, modelBearerToken: bearer })
        if (!credential) return null
        const me = await fetchJsonSafe(fetch, `${STUDIO_ORIGIN}/xingchen-studio/membership/me`, { headers: studioHeaders(credential), signal }, 6000).catch(() => null)
        const uid = String(me?.data?.uid || credential.uid || accountId)
        return {
          credential: { ...credential, uid },
          uid,
          name: uid ? `AStudio (${uid.slice(-4)})` : 'AStudio 账号',
        }
      },
    })
    return harvested ?? { signedIn: false }
  },

  async parseCredential(raw, { fetch, signal }) {
    const text = String(raw ?? '').trim()
    // 只粘网页会话（ssoSessionId / Cookie 串）时没有推理 Token，先用它换一个；
    // 无图形桌面（proot、纯终端）里用户能在系统浏览器登录但插件收割不到 Cookie，
    // 这条路径是唯一可行的自动登录方式。
    // 判据是「能解析出会话」而不是「含 =」：带 padding 的不透明 token（base64 等）
    // 也含 `=`，按旧实现应走 modelBearerToken 直连，不能误判成网页会话。
    const looksLikeSession = parseWebSession(text) !== null
    let credential = null
    if (text.startsWith('{')) {
      let parsed
      try { parsed = JSON.parse(text) } catch { throw new Error('JSON 凭据格式无效') }
      credential = sanitizeAStudioCredential(parsed)
    } else if (!looksLikeSession) {
      credential = sanitizeAStudioCredential({ modelBearerToken: text })
    }
    if (!credential) {
      const session = parseWebSession(text)
      if (!session) throw new Error('需要有效的 AStudio modelBearerToken 或 ssoSessionId')
      const bearer = await exchangeBearerToken(fetch, session, signal).catch(() => null)
      if (!bearer) throw new Error('网页会话换取推理 Token 失败，请重新复制 ssoSessionId 与 account_id')
      credential = sanitizeAStudioCredential({ ...session, modelBearerToken: bearer })
      if (!credential) throw new Error('需要有效的 AStudio modelBearerToken 或 ssoSessionId')
    }
    if (!isValidJwt(credential.modelBearerToken) && credential.modelBearerToken.length < 20) {
      throw new Error('需要有效的 AStudio modelBearerToken 或 ssoSessionId')
    }
    await readModelCatalog(fetch, credential, signal)
    return {
      credential,
      uid: credential.uid || '',
      name: credential.uid ? `AStudio (${credential.uid.slice(-4)})` : 'AStudio 账号',
    }
  },

  async fetchModels(handle, { signal }) {
    const cred = await handle.getCredential()
    if (!cred?.modelBearerToken) return null
    const rows = await readModelCatalog(handle.fetch, cred, signal)
    // 如果有网页会话 Cookie，顺带拉 bot/models/configs 补齐倍率展示
    if (cookieHeader(cred)) {
      try {
        const cfg = await fetchJsonSafe(handle.fetch, `${STUDIO_ORIGIN}/xingchen-studio/bot/models/configs`, {
          headers: studioHeaders(cred),
          signal,
        }, 6000)
        const rateMap = new Map()
        for (const item of astudioBizOk(cfg) && Array.isArray(cfg.data) ? cfg.data : []) {
          // 实测（2026-11-26，AStudio 3.7.1）：point_multiplier 常带前缀如 "x2.0" / "x0.5"。
          const rawRate = typeof item?.point_multiplier === 'string'
            ? Number(item.point_multiplier.trim().replace(/^[x×]/i, ''))
            : Number(item?.point_multiplier)
          if (typeof item?.model === 'string' && Number.isFinite(rawRate) && rawRate > 0) {
            rateMap.set(item.model, rawRate)
          }
        }
        for (const row of rows) {
          if (!row.free && rateMap.has(row.id)) row.rate = rateMap.get(row.id)
        }
      } catch {}
    }
    return rows
  },

  async fetchUsage(handle, { signal }) {
    const cred = await handle.getCredential()
    // ⚠️ 读积分只需要**网页会话**（`ssoSessionId`），不需要推理 Token。
    // 早期把「有 modelBearerToken」当前置条件，只导入网页会话的账号会被判
    // `credential_error` —— 明明能读额度却被报成凭据有问题。
    if (!cred || (!cred.modelBearerToken && !hasWebSession(cred))) {
      return { signedIn: false, error: 'credential_error' }
    }
    if (!hasWebSession(cred)) {
      // 仅配置了 modelBearerToken 时，用目录接口核验登录有效
      try {
        await readModelCatalog(handle.fetch, cred, signal, 8000)
        // ⚠️ 必须报 `no_web_session`：积分读的是网页会话（`ssoSessionId`），
        // 推理 Token 换不出来。不报错会让账号行的数值位长期显示「额度待更新」——
        // 那暗示「下次会更新」，而实际永远不会（真实报障：额度一直读不到）。
        return {
          signedIn: true, plan: '仅推理 Token', balance: null, windows: [],
          error: 'no_web_session', updatedAt: Date.now(),
        }
      } catch (error) {
        signal?.throwIfAborted()
        if (error?.status === 401) return { signedIn: false, error: 'auth_expired' }
        return { signedIn: true, error: error?.status === 403 ? 'auth_error' : 'upstream_error' }
      }
    }
    const headers = studioHeaders(cred)
    const [balJson, meJson] = await Promise.all([
      fetchJsonSafe(handle.fetch, `${STUDIO_ORIGIN}/xingchen-studio/points/balance`, { headers, signal }, 8000).catch(() => null),
      fetchJsonSafe(handle.fetch, `${STUDIO_ORIGIN}/xingchen-studio/membership/me`, { headers, signal }, 8000).catch(() => null),
    ])
    signal?.throwIfAborted()
    const member = astudioBizOk(meJson) ? meJson.data : null
    const planName = typeof member?.planName === 'string' ? member.planName.trim() : ''
    const d = astudioBizOk(balJson) ? balJson.data ?? {} : {}
    const authRejected = [balJson, meJson].some(json => ASTUDIO_DEAD_CODES.includes(Number(json?.code)))
    const totalBalance = Number.isFinite(d.totalBalance) ? d.totalBalance : null
    const windows = []
    if (Number.isFinite(d.activityBalance) && (d.activityTotal > 0 || d.activityBalance > 0)) {
      windows.push({
        name: '活动赠送积分',
        balance: d.activityBalance,
        limit: Number.isFinite(d.activityTotal) ? d.activityTotal : null,
        used: d.activityTotal > 0 ? Math.round((1 - d.activityBalance / d.activityTotal) * 100) : null,
        unit: '积分',
        expiresAt: parseBeijingIso(d.activityNextExpireTime),
      })
    }
    if (Number.isFinite(d.memberBalance) && (d.memberTotal > 0 || d.memberBalance > 0)) {
      windows.push({
        name: '会员积分',
        balance: d.memberBalance,
        limit: Number.isFinite(d.memberTotal) ? d.memberTotal : null,
        used: d.memberTotal > 0 ? Math.round((1 - d.memberBalance / d.memberTotal) * 100) : null,
        unit: '积分',
        expiresAt: parseBeijingIso(d.memberNextExpireTime),
      })
    }
    if (Number.isFinite(d.buyBalance) && (d.buyTotal > 0 || d.buyBalance > 0)) {
      windows.push({
        name: '购买积分',
        balance: d.buyBalance,
        limit: Number.isFinite(d.buyTotal) ? d.buyTotal : null,
        unit: '积分',
        expiresAt: parseBeijingIso(d.buyNextExpireTime),
      })
    }
    if (Number.isFinite(d.sparkTotalBalance) && d.sparkTotalBalance > 0) {
      windows.push({ name: '星火积分', balance: d.sparkTotalBalance, unit: '积分' })
    }
    const hasBalance = totalBalance !== null || windows.length > 0
    // A successful same-account membership response is independent evidence.
    // Do not hide its plan (or report the whole login expired) on a points-only failure.
    if (authRejected && !planName && !hasBalance) return { signedIn: false, error: 'auth_expired' }
    return {
      signedIn: true,
      uid: cred.uid || String(member?.uid ?? ''),
      plan: planName,
      balance: totalBalance,
      unit: '积分',
      windows,
      ...(hasBalance ? { updatedAt: Date.now() } : { updatedAt: null, error: 'upstream_error' }),
    }
  },

  async checkin(handle, { signal }) {
    const cred = await handle.getCredential()
    if (!cred || !cookieHeader(cred)) return { outcome: 'ineligible', unsubmitted: true }
    const headers = studioHeaders(cred)
    const { startTime, endTime } = beijingDateRange()
    const queryTodayGrant = async () => {
      const qs = new URLSearchParams({ pageNum: '1', pageSize: '20', direction: 'CREDIT', startTime, endTime })
      const details = await fetchJsonSafe(handle.fetch, `${STUDIO_ORIGIN}/xingchen-studio/points/details?${qs}`, { headers, signal }, 8000)
        .catch(() => null)
      if (details == null) return null
      if (ASTUDIO_DEAD_CODES.includes(details?.code)) return { dead: true }
      // 到达但业务拒绝（非死会话）：与「查不到」区分，不能当成未入账。
      if (details && !astudioBizOk(details)) return { refused: true }
      const rows = Array.isArray(details?.data?.records) ? details.data.records
        : Array.isArray(details?.data?.list) ? details.data.list
          : Array.isArray(details?.data) ? details.data : []
      const grant = rows.find(row => row?.operation === 'GRANT' && /每日|登录/.test(String(row?.reason ?? '')))
      return { grant }
    }
    // 1. 先查今日流水，已入账则零写返回
    const before = await queryTodayGrant()
    // 流水查询失败（传输/解析异常）或业务拒绝：不能断言未入账，记 failed 交给重试，而不是继续写。
    if (before == null || before.refused) return { outcome: 'failed', unsubmitted: true }
    if (before.dead) return { outcome: 'ineligible', unsubmitted: true }
    if (before.grant) return { outcome: 'already-claimed', credit: Number(before.grant.amount) || null }

    // 2. 触发 init-app 结算今日登录积分
    const initReply = await handle.fetch(`${STUDIO_ORIGIN}/xingchen-studio/tenant-app/v2/init-app`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: '{}',
      signal,
    }).catch(() => null)

    // 3. 查询待处理弹窗并关闭每日奖励弹窗（popupId 必须为正整数）
    try {
      const pending = await fetchJsonSafe(handle.fetch, `${STUDIO_ORIGIN}/xingchen-studio/client-popups/pending`, { headers, signal }, 8000)
      const list = Array.isArray(pending?.data) ? pending.data : []
      for (const popup of list) {
        if (popup?.componentType === 'DAILY_REWARD_DIALOG' && Number.isSafeInteger(popup.popupId) && popup.popupId > 0 && typeof popup.instanceKey === 'string' && popup.instanceKey) {
          await handle.fetch(`${STUDIO_ORIGIN}/xingchen-studio/client-popups/complete`, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({ popupId: popup.popupId, instanceKey: popup.instanceKey }),
            signal,
          }).catch(() => {})
        }
      }
    } catch {}

    // 4. 以流水再次认定结果
    const after = await queryTodayGrant()
    if (after?.grant) return { outcome: 'claimed', credit: Number(after.grant.amount) || null }
    // 写入已发出但无法取得入账证据（查询失败/业务拒绝/流水无记录）：记 pending 等下轮核实，
    // 不再无证据返回 done——旧实现把「流水查不到」误报为已完成。
    return { outcome: 'pending', pendingReason: initReply ? 'response-unconfirmed' : 'no-response' }
  },

  async claimRewards(handle, { signal }) {
    const cred = await handle.getCredential()
    if (!cred || !cookieHeader(cred)) return { kind: 'empty', retryable: false }
    const headers = studioHeaders(cred)
    const pending = await fetchJsonSafe(handle.fetch, `${STUDIO_ORIGIN}/xingchen-studio/client-popups/pending`, { headers, signal }, 8000)
      .catch(() => null)
    if (ASTUDIO_DEAD_CODES.includes(pending?.code)) return { kind: 'failed', retryable: true }
    // 弹窗列表读取失败或非数组形态：无法枚举任务，记 failed 可重试；data 缺失按空列表处理。
    if (!astudioBizOk(pending) || !Array.isArray(pending.data)) return { kind: 'failed', retryable: true }
    const list = pending.data
    let claimed = 0
    let failedCount = 0
    for (const popup of list) {
      if (!ONBOARDING_POPUPS.has(popup?.componentType)) continue
      if (!Number.isSafeInteger(popup.popupId) || popup.popupId <= 0 || typeof popup.instanceKey !== 'string' || !popup.instanceKey) continue
      const res = await fetchJsonSafe(handle.fetch, `${STUDIO_ORIGIN}/xingchen-studio/client-popups/complete`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ popupId: popup.popupId, instanceKey: popup.instanceKey }),
        signal,
      }, 8000).catch(() => null)
      if (res == null || ASTUDIO_DEAD_CODES.includes(res?.code)) return { kind: 'pending', claimed }
      if (!astudioBizOk(res)) {
        // 只看 HTTP 层的旧实现会把业务拒领误计为已领；现在按业务码区分：到达但拒绝不可重试，传输失败可重试。
        failedCount++
        continue
      }
      claimed += 1
    }
    if (failedCount > 0) return { kind: 'failed', claimed }
    if (claimed > 0) return { kind: 'claimed', claimed }
    return { kind: 'empty', claimed: 0, retryable: true }
  },

  // 只读签到状态：只查今日积分流水，不触发 init-app、不关闭弹窗。
  // 'done' 仅当流水里存在今日 GRANT 记录；查不到证据（含未入账与查询异常难区分）记 pending，绝不按空流水误报 done。
  async checkinStatus(handle, { signal }) {
    const cred = await handle.getCredential()
    if (!cred || !cookieHeader(cred)) return { outcome: 'ineligible', unsubmitted: true }
    const headers = studioHeaders(cred)
    const { startTime, endTime } = beijingDateRange()
    const qs = new URLSearchParams({ pageNum: '1', pageSize: '20', direction: 'CREDIT', startTime, endTime })
    const details = await fetchJsonSafe(handle.fetch, `${STUDIO_ORIGIN}/xingchen-studio/points/details?${qs}`, { headers, signal }, 8000)
      .catch(() => null)
    if (details == null) return { outcome: 'failed', unsubmitted: true }
    if (ASTUDIO_DEAD_CODES.includes(details?.code)) return { outcome: 'ineligible', unsubmitted: true }
    if (!astudioBizOk(details)) return { outcome: 'failed', unsubmitted: true }
    const rows = Array.isArray(details?.data?.records) ? details.data.records
      : Array.isArray(details?.data?.list) ? details.data.list
        : Array.isArray(details?.data) ? details.data : []
    const grant = rows.find(row => row?.operation === 'GRANT' && /每日|登录/.test(String(row?.reason ?? '')))
    if (grant) return { outcome: 'done', credit: Number(grant.amount) || null, unsubmitted: true }
    return { outcome: 'pending', unsubmitted: true }
  },

  // 只读奖励状态：只枚举待处理弹窗，不执行 complete。
  // 上游不提供已结算任务的查询端点，'done' 不可达：无待领弹窗记 'empty'，有待领或形态不可证记 'pending'。
  async rewardStatus(handle, { signal }) {
    const cred = await handle.getCredential()
    if (!cred || !cookieHeader(cred)) return { kind: 'failed', retryable: false }
    const headers = studioHeaders(cred)
    const pending = await fetchJsonSafe(handle.fetch, `${STUDIO_ORIGIN}/xingchen-studio/client-popups/pending`, { headers, signal }, 8000)
      .catch(() => null)
    if (ASTUDIO_DEAD_CODES.includes(pending?.code)) return { kind: 'failed', retryable: true }
    if (!astudioBizOk(pending) || !Array.isArray(pending.data)) return { kind: 'failed', retryable: true }
    const list = pending.data
    let claimable = 0
    let unconfirmed = 0
    for (const popup of list) {
      if (!ONBOARDING_POPUPS.has(popup?.componentType)) continue
      if (!Number.isSafeInteger(popup.popupId) || popup.popupId <= 0 || typeof popup.instanceKey !== 'string' || !popup.instanceKey) {
        // 声称可领但字段残缺：状态无法证实，按 pending 处理而不是忽略。
        unconfirmed++
        continue
      }
      claimable++
    }
    if (claimable > 0 || unconfirmed > 0) return { kind: 'pending' }
    return { kind: 'empty' }
  },

  async createTransport(handle) {
    const cred = await handle.getCredential()
    if (!cred?.modelBearerToken) throw new Error('AStudio 凭据缺失')
    return {
      async fetch(input, init, { request } = {}) {
        const isReq = typeof Request !== 'undefined' && input instanceof Request
        const url = new URL(isReq ? input.url : input)
        if (url.origin !== GATEWAY_ORIGIN || url.pathname !== RESPONSES_PATH) {
          throw new Error('AStudio 请求地址无效')
        }
        const headers = new Headers(init?.headers ?? (isReq ? input.headers : undefined))
        headers.set('authorization', `Bearer ${cred.modelBearerToken}`)
        headers.set('content-type', 'application/json')
        let body = init?.body
        body ??= isReq ? await input.clone().text() : undefined
        if (typeof body === 'string') {
          try {
            const parsed = JSON.parse(body)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              parsed.store = false
              // 实测关闭思考必须发 effort: "none"（"off" 会仍产出 reasoning）
              const eff = request?.reasoningEffort
              if (eff === 'off' || eff === 'none') {
                parsed.reasoning = { ...(parsed.reasoning ?? {}), effort: 'none' }
              } else if (typeof eff === 'string' && eff) {
                parsed.reasoning = { ...(parsed.reasoning ?? {}), effort: eff }
              }
              body = JSON.stringify(parsed)
            }
          } catch {}
        }
        const response = await handle.fetch(url.href, { ...init, method: init?.method || 'POST', headers, body, redirect: 'error' })
        let status = gatewayAuthStatus(response.status)
        // 401/403 的响应体是唯一能区分「token 过期」与「账号被封」的证据，读掉再判。
        const dead = response.status === 401 || response.status === 403
          ? accountDeadReason(await readSmallJson(response).catch(() => null))
          : ''
        if (!status && response.ok) status = gatewayAuthStatus(0, await readSmallJson(response))
        if (!status) return response
        void response.body?.cancel().catch(() => {})
        return authFailureResponse(status, dead)
      },
    }
  },
}
