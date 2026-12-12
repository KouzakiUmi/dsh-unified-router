// TeleAgent 自管渠道：用用户自己的账号直连云端网关，只把输入入口换成 DSH。
//
// 鉴权与出站对齐官方客户端 3.2.0（签名见 teleagent-sign.js，实测通过）。
// 计费由服务端计量：插件按官方形态发请求即可，不在本地判定计费是否成功，
// 也不重发已出站的请求（`retryModelCall: false`，避免重复扣分）。
//
// 目录来源：官方客户端同步到本机的账号目录缓存（`model-catalog.json`，内容带 version）。
// 云端网关未暴露模型列表端点（`/api/v1/models` 与 `/api/v1/session-catalog/updates` 实测 404），
// 因此拿不到缓存时回落到最近一次真拉的兜底表。
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { readLocalTeleAgentAccount, teleAgentDataDir } from './teleagent-local.js'
import { TELEAGENT_FALLBACK_MODELS, teleAgentCatalog, teleAgentQuota } from './teleagent-data.js'
import { createTeleAgentTransport, TELEAGENT_API_BASE } from './teleagent-transport.js'
import { loginTeleAgentWithBrowser, loginTeleAgentWithRelay, exchangeTeleAgentToken, relayFrame, relayInput, hasRelayBrowser } from './teleagent-login.js'
import { hasAutomaticBrowser, findChromiumBrowser } from '../browser-login.js'
import { loginRequired } from './teleagent-stream.js'

const USER_CENTER = 'https://agent.teleai.com.cn/meter/super-agent/user/portal/companyStore/userCenter'
const MAX_TOKEN = 8192

const text = (value, max) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : ''

/** 解 JWT payload（不验签，只取身份与到期声明）。 */
function jwtPayload(token) {
  const at = token.indexOf(':')
  const parts = (at >= 0 ? token.slice(at + 1) : token).split('.')
  if (parts.length !== 3) return null
  try {
    const json = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const parsed = JSON.parse(json)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch { return null }
}

const millis = value => {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return null
  // 秒级声明转毫秒；已经是毫秒的原样用。
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n)
}

export function sanitizeTeleAgentCredential(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const token = text(raw.token, MAX_TOKEN)
  const installId = text(raw.installId, 64)
  if (!token || !installId) return null
  const payload = jwtPayload(token)
  if (!payload) return null
  const at = token.indexOf(':')
  const tenantId = text(at >= 0 ? token.slice(0, at) : raw.tenantId, 128) || text(payload.tenant, 128)
  const userId = text(raw.userId, 128) || text(payload.userId, 128) || text(payload.accountId, 128)
  if (!tenantId || !userId) return null
  const expiresAt = millis(raw.expiresAt) ?? millis(payload.exp)
  if (!expiresAt) return null
  // 网页会话随凭据保存：续期靠它，且每次续期会滚动换成新的（实测会话本体 29 天）。
  const session = text(raw.session, MAX_TOKEN)
  const sessionExpiresAt = millis(raw.sessionExpiresAt)
  return {
    token, installId, tenantId, userId, expiresAt,
    ...(text(raw.deviceId, 64) ? { deviceId: text(raw.deviceId, 64) } : {}),
    ...(session ? { session, ...(sessionExpiresAt ? { sessionExpiresAt } : {}) } : {}),
  }
}

/** 本账号的目录缓存目录：优先匹配 userId，否则取最近修改的那个。 */
async function accountDir(env, userId) {
  const root = teleAgentDataDir(env)
  if (!root) return null
  const users = join(root, 'users')
  let names
  try { names = await readdir(users) } catch { return null }
  const candidates = names.filter(n => n.startsWith('v1_public_'))
  if (!candidates.length) return null
  const exact = candidates.find(n => n === `v1_public_${userId}`)
  if (exact) return join(users, exact)
  let best = null
  let bestMs = -1
  for (const name of candidates) {
    const file = join(users, name, 'model-catalog.json')
    try {
      const info = await stat(file)
      if (info.mtimeMs > bestMs) { bestMs = info.mtimeMs; best = join(users, name) }
    } catch { /* 该账号没有目录缓存 */ }
  }
  return best
}

async function readCatalogCache(env, userId) {
  const dir = await accountDir(env, userId)
  if (!dir) return null
  try {
    const catalog = JSON.parse(await readFile(join(dir, 'model-catalog.json'), 'utf8'))?.state?.catalog
    const preset = JSON.parse(await readFile(join(dir, 'preset-context.json'), 'utf8'))?.state?.contextLength
    return teleAgentCatalog(catalog, { presetContextLength: preset })
  } catch { return null }
}

const expired = () => Object.assign(new Error(loginRequired), { code: 'auth_expired' })

// token 剩不到一天就用网页会话续一次。实测续期回执会滚动下发新会话，所以能长期自持。
const RENEW_AHEAD_MS = 24 * 3_600_000
const renewals = new Map()

/**
 * 取可用凭据，必要时续期。按账号单飞：并发的目录、额度与推理共享同一次续期。
 * 没有网页会话（如本机导入或粘贴凭据）时不续期——token 还能用就照用，过期则判重新登录。
 */
async function freshCredential(handle, { signal, force = false } = {}) {
  const cred = sanitizeTeleAgentCredential(await handle.getCredential())
  if (!cred) throw expired()
  const now = Date.now()
  if (!force && cred.expiresAt > now + RENEW_AHEAD_MS) return cred
  const sessionLive = cred.session && (!cred.sessionExpiresAt || cred.sessionExpiresAt > now)
  if (!sessionLive) {
    if (cred.expiresAt > now) return cred
    throw expired()
  }
  const key = handle.entry?.id || cred.userId
  let job = renewals.get(key)
  if (!job) {
    job = (async () => {
      const got = await exchangeTeleAgentToken(handle.fetch, cred.session,
        { installId: cred.installId, deviceId: cred.deviceId }, signal)
      if (!got) throw expired()
      // 身份必须从**新 token** 重新解析：展开旧凭据会让旧 userId/tenantId 盖住新 token 的身份，
      // 那样换账号的回执会被误判为同一账号（本用例抓到的真实缺陷）。
      const next = sanitizeTeleAgentCredential({
        token: got.token, installId: cred.installId, deviceId: cred.deviceId,
        expiresAt: got.expiresAt, session: got.session, sessionExpiresAt: got.sessionExpiresAt,
      })
      // 续期不得串号：身份必须与原凭据一致。
      if (!next || next.userId !== cred.userId || next.tenantId !== cred.tenantId) throw expired()
      if (!await handle.saveCredential(next, cred)) throw expired()
      return next
    })().finally(() => renewals.delete(key))
    renewals.set(key, job)
  }
  return job
}

// 外部官网是普通链接，不是一种能向插件交回授权的方式。
export function teleAgentAuthMethods(platform, automaticBrowser, relayBrowser) {
  return [
    ...(automaticBrowser || relayBrowser ? ['browser'] : []),
    ...(platform === 'win32' ? ['local'] : []),
    'credential',
  ]
}

export const teleagentSpec = Object.freeze({
  id: 'teleagent', title: 'TeleAgent',
  protocol: 'openai-completions', baseUrl: TELEAGENT_API_BASE,
  authMethods: Object.freeze(teleAgentAuthMethods(process.platform, hasAutomaticBrowser(), hasRelayBrowser())),
  credentialHint: '粘贴含 token 与 installId 的 JSON 凭据（token 保留 <tenant>: 前缀）',
  fallbackModels: TELEAGENT_FALLBACK_MODELS,
  acceptEmptyCatalog: true, catalogUnion: true, catalogCacheRevision: 'subscription-v1',
  pauseDisabledAccounts: true,
  sanitizeCredential: sanitizeTeleAgentCredential,
  // 已出站的请求不重发：服务端按次计量，重发会重复扣分。
  retryModelCall: false, retryRateLimited: true, rateLimitScope: () => 'provider',
  // 推理走同一套续期：传输层每次取凭据时按需续，不额外重发已出站请求。
  async createTransport(handle, route) {
    return createTeleAgentTransport({
      ...handle,
      getCredential: () => freshCredential(handle, { signal: handle.signal }),
    }, route)
  },

  async loginWithBrowser({ fetch: fetchImpl, signal, onUrl }) {
    signal?.throwIfAborted()
    const found = hasAutomaticBrowser()
      ? await loginTeleAgentWithBrowser({ fetch: fetchImpl, signal, onUrl })
      : await loginTeleAgentWithRelay({ fetch: fetchImpl, signal, onUrl })
    signal?.throwIfAborted()
    const credential = sanitizeTeleAgentCredential({
      token: found.exchanged.token, installId: found.installId, deviceId: found.deviceId,
      expiresAt: found.exchanged.expiresAt,
      session: found.exchanged.session, sessionExpiresAt: found.exchanged.sessionExpiresAt,
    })
    if (!credential) throw new Error('TeleAgent 登录回执缺少可用的 token，请重试')
    return { credential, uid: credential.userId, name: `TeleAgent (${credential.userId.slice(0, 6)})` }
  },

  relayFrame({ signal } = {}) { return relayFrame() },
  relayInput(payload) { return relayInput(payload) },

  async importLocal() {
    const found = await readLocalTeleAgentAccount()
    if (!found) throw new Error('未检测到本机 TeleAgent 登录态，请先在 TeleAgent 客户端登录')
    const credential = sanitizeTeleAgentCredential(found)
    if (!credential) throw new Error('本机 TeleAgent 登录材料不完整，请改用粘贴凭据')
    if (credential.expiresAt <= Date.now()) {
      throw new Error('本机 TeleAgent 登录态已过期，请先在 TeleAgent 客户端重新登录')
    }
    return { credential, uid: credential.userId, name: found.name || `TeleAgent (${credential.userId.slice(0, 6)})` }
  },

  async parseCredential(raw, { fetch: fetchImpl = globalThis.fetch, signal } = {}) {
    let parsed
    try { parsed = JSON.parse(raw) } catch { throw new Error('凭据不是有效 JSON，请粘贴含 token 与 installId 的对象') }
    const credential = sanitizeTeleAgentCredential(parsed)
    if (!credential) throw new Error('凭据缺少 token 或 installId，或 token 不是可解析的 JWT')
    if (credential.expiresAt <= Date.now()) throw new Error('该凭据已过期，请重新获取')
    // 就地校验一次：明确鉴权失败才拒；网络故障不阻断保存（额度稍后如实显示）。
    try {
      const res = await fetchImpl(USER_CENTER, {
        method: 'GET', headers: { 'X-Token': credential.token }, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
      })
      const status = res.status
      await res.body?.cancel?.().catch(() => {})
      if (status === 401 || status === 403) throw expired()
    } catch (error) {
      if (error?.code === 'auth_expired') throw new Error('该凭据被上游拒绝，请确认 token 与 installId 来自同一次登录')
    }
    return { credential, uid: credential.userId, name: `TeleAgent (${credential.userId.slice(0, 6)})` }
  },

  async fetchModels(handle, { signal } = {}) {
    try {
      const cred = await freshCredential(handle, { signal })
      signal?.throwIfAborted()
      const rows = await readCatalogCache(process.env, cred.userId)
      if (!await handle.isAccountCurrent()) return null
      // 缓存缺席不是错误：回落兜底表（最近一次真拉结果）。
      return rows ?? TELEAGENT_FALLBACK_MODELS.map(row => ({ ...row }))
    } catch (error) {
      signal?.throwIfAborted()
      if (error?.code === 'auth_expired') return []
      throw error
    }
  },

  async fetchUsage(handle, { signal } = {}) {
    try {
      const cred = await freshCredential(handle, { signal })
      const res = await handle.fetch(USER_CENTER, {
        method: 'GET', headers: { 'X-Token': cred.token }, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
      })
      if (res.status === 401 || res.status === 403) { await res.body?.cancel?.().catch(() => {}); throw expired() }
      if (!res.ok) { await res.body?.cancel?.().catch(() => {}); return { error: 'upstream_error' } }
      const data = await res.json().catch(() => null)
      signal?.throwIfAborted()
      if (!await handle.isAccountCurrent()) throw expired()
      // 该端点把业务数据包在 data 里，也兼容平铺形态。
      return teleAgentQuota(data?.data ?? data)
    } catch (error) {
      signal?.throwIfAborted()
      return error?.code === 'auth_expired' ? { signedIn: false, error: 'auth_expired' } : { error: 'upstream_error' }
    }
  },
})

export const __testing = { jwtPayload, sanitizeTeleAgentCredential, USER_CENTER }
