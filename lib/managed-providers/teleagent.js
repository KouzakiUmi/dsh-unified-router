// TeleAgent 自管渠道：用用户自己的账号直连云端网关，只把输入入口换成 DSH。
//
// 鉴权与出站对齐官方客户端 3.2.0（签名见 teleagent-sign.js，实测通过）。
// 计费由服务端计量：插件按官方形态发请求即可，不在本地判定计费是否成功，
// 也不重发已出站的请求（`retryModelCall: false`，避免重复扣分）。
//
// 目录从官方模型选项读取，故障时只使用同账号缓存。固定表只用于无目录的离线场景。
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readLocalTeleAgentAccount, teleAgentDataDir } from './teleagent-local.js'
import { TELEAGENT_FALLBACK_MODELS, teleAgentCatalog, teleAgentQuota } from './teleagent-data.js'
import { createTeleAgentTransport, TELEAGENT_API_BASE } from './teleagent-transport.js'
import { loginTeleAgentWithBrowser, loginTeleAgentWithRelay, exchangeTeleAgentToken, relayFrame, relayInput, hasRelayBrowser } from './teleagent-login.js'
import { hasAutomaticBrowser } from '../browser-login.js'
import { loginRequired } from './teleagent-stream.js'
import { createTeleAgentTaskScope } from './teleagent-tasks.js'
import { managedServiceFields } from './teleagent-contract.js'
import { teleAgentAccountDetails } from './teleagent-account.js'

const USER_CENTER = 'https://agent.teleai.com.cn/meter/super-agent/user/portal/companyStore/userCenter'
const MODEL_OPTIONS = TELEAGENT_API_BASE + '/model-options?language=zh-CN'
const ACCOUNT_READS = {
  settings: TELEAGENT_API_BASE + '/user-settings',
  agreements: TELEAGENT_API_BASE + '/compliance/agreements/current',
  benefits: 'https://agent.teleai.com.cn/meter/super-agent/user/portal/benefits/my',
}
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
  const declaredUser = text(payload.userId, 128) || text(payload.accountId, 128)
  if ((declaredUser && declaredUser !== userId) || (text(raw.tenantId, 128) && raw.tenantId !== tenantId)
    || (text(payload.tenant, 128) && payload.tenant !== tenantId)) return null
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

async function readCatalogFile(env, userId, file) {
  const root = teleAgentDataDir(env)
  if (!root || !/^[A-Za-z0-9_-]+$/.test(userId)) return null
  const dir = join(root, 'users', `v1_public_${userId}`)
  try {
    return JSON.parse(await readFile(join(dir, file), 'utf8'))?.state
  } catch { return null }
}

const expired = () => Object.assign(new Error(loginRequired), { code: 'auth_expired' })

async function accountData(res, center = false) {
  if (res.status === 401 || (center && res.status === 403)) {
    await res.body?.cancel().catch(() => {})
    throw expired()
  }
  const data = await res.json().catch(() => null)
  if (['40108', '40115'].includes(String(data?.code ?? data?.error?.code))) throw expired()
  if (!res.ok || !data || data.error || data.success === false) return null
  if (data.code != null && ![0, 200].includes(data.code) && data.success !== true) return null
  return data.data ?? data
}

async function readAccount(handle, cred, url, signal) {
  const res = await handle.fetch(url, {
    method: 'GET', headers: { 'X-Token': cred.token }, redirect: 'error', signal,
  })
  const data = await accountData(res, url === USER_CENTER)
  signal.throwIfAborted()
  if (!await handle.isAccountCurrent()) throw expired()
  if (url === USER_CENTER) handle.taskScope?.update(handle.entry.id, data?.max_concurrent_tasks)
  return data
}

function deadline(signal, ms) {
  const timer = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([timer, signal]) : timer
}

async function readDetails(handle, cred, center, signal) {
  const timeout = deadline(signal, 5000)
  const now = new Date()
  const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
  const overview = 'https://agent.teleai.com.cn/meter/super-agent/user/portal/usage/stats/overview?startDate=' + date + '&endDate=' + date
  const entries = await Promise.all(Object.entries({ ...ACCOUNT_READS, overview }).map(async ([key, url]) => {
    try { return [key, await readAccount(handle, cred, url, timeout)] }
    catch { return [key, null] } // 附属功能不可用不应抹掉已读到的余额。
  }))
  signal?.throwIfAborted()
  if (!await handle.isAccountCurrent()) throw expired()
  return teleAgentAccountDetails(center, Object.fromEntries(entries), date)
}

// token 剩不到一天就用网页会话续一次。实测续期回执会滚动下发新会话，所以能长期自持。
const RENEW_AHEAD_MS = 24 * 3_600_000
const renewals = new WeakMap()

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
  const scope = handle.transportScope ?? handle
  if (!renewals.has(scope)) renewals.set(scope, new Map())
  const jobs = renewals.get(scope)
  const key = JSON.stringify([handle.entry?.id, handle.entry?.commitId, cred.tenantId, cred.userId])
  let job = jobs.get(key)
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
    })().finally(() => jobs.delete(key))
    jobs.set(key, job)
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
  managedServiceFields,
  id: 'teleagent', title: 'TeleAgent',
  protocol: 'openai-completions', baseUrl: TELEAGENT_API_BASE,
  authMethods: Object.freeze(teleAgentAuthMethods(process.platform, hasAutomaticBrowser(), hasRelayBrowser())),
  credentialHint: '粘贴含 token 与 installId 的 JSON 凭据（token 保留 <tenant>: 前缀）',
  fallbackModels: TELEAGENT_FALLBACK_MODELS,
  acceptEmptyCatalog: true, catalogUnion: true, catalogCacheRevision: 'subscription-v3',
  enforceCatalogLimits: true,
  mergeCredential(previous, next) {
    if (previous && (previous.tenantId !== next.tenantId || previous.userId !== next.userId)) {
      throw new Error('TeleAgent 登录未完成，账号或租户与已有记录不一致，请核对账号')
    }
    return next
  },
  // 同名模型的实际能力可因账号而异，选号和真正出站时都要核对。
  catalogRouteKey(row, selected = row) {
    const preset = selected?.params?.contextWindow
    const input = row?.contextOptions?.includes(preset) ? preset : row?.maxInputLength
    return row && JSON.stringify([row.context, row.output, row.attachment, row.toolStream,
      input, row.contextOptions])
  },
  createTaskScope: createTeleAgentTaskScope,
  pauseDisabledAccounts: true,
  sanitizeCredential: sanitizeTeleAgentCredential,
  // 已出站的请求不重发：服务端按次计量，重发会重复扣分。
  retryModelCall: false, retryRateLimited: true, rateLimitScope: () => 'provider',
  // 推理走同一套续期：传输层每次取凭据时按需续，不额外重发已出站请求。
  async createTransport(handle, route) {
    return createTeleAgentTransport({
      ...handle,
      getCredential: () => freshCredential(handle, { signal: handle.signal }),
      beginTask: (cred, signal) => handle.taskScope?.acquire(handle, route.request, async () => {
        const deadline = AbortSignal.timeout(3000)
        try {
          await readAccount(handle, cred, USER_CENTER, handle.signal ? AbortSignal.any([deadline, handle.signal]) : deadline)
        } catch (error) {
          if (error?.code === 'auth_expired') throw error
          // 用户中心暂不可读时保留已知上限。实际发送前管理器仍会复核账号与提供方开关。
        }
      }, signal),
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
    if (!credential) throw new Error('TeleAgent 登录未完成，授权信息无效，请重试')
    return { credential, uid: credential.userId, name: `TeleAgent (${credential.userId.slice(0, 6)})` }
  },

  relayFrame({ signal } = {}) { return relayFrame() },
  relayInput(payload) { return relayInput(payload) },

  async importLocal() {
    const found = await readLocalTeleAgentAccount()
    if (!found) throw new Error('TeleAgent 登录未完成，未检测到本机登录，请登录官方客户端后重试')
    const credential = sanitizeTeleAgentCredential(found)
    if (!credential) throw new Error('TeleAgent 登录未完成，本机账号信息不一致或不完整，请重新登录')
    if (credential.expiresAt <= Date.now()) {
      throw new Error('TeleAgent 登录未完成，本机登录已过期，请重新登录')
    }
    return { credential, uid: credential.userId, name: found.name || `TeleAgent (${credential.userId.slice(0, 6)})` }
  },

  async parseCredential(raw, { fetch: fetchImpl = globalThis.fetch, signal } = {}) {
    let parsed
    try { parsed = JSON.parse(raw) } catch { throw new Error('TeleAgent 登录未完成，凭据不是有效 JSON') }
    const credential = sanitizeTeleAgentCredential(parsed)
    if (!credential) throw new Error('TeleAgent 登录未完成，凭据不完整或账号不一致，请重新导入')
    if (credential.expiresAt <= Date.now()) throw new Error('TeleAgent 登录未完成，凭据已过期，请重新登录')
    // 就地校验一次：明确鉴权失败才拒；网络故障不阻断保存（额度稍后如实显示）。
    try {
      const res = await fetchImpl(USER_CENTER, {
        method: 'GET', headers: { 'X-Token': credential.token }, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
      })
      await accountData(res, true)
    } catch (error) {
      signal?.throwIfAborted()
      if (error?.code === 'auth_expired') throw new Error('TeleAgent 登录未完成，凭据被上游拒绝，请重新登录')
    }
    return { credential, uid: credential.userId, name: `TeleAgent (${credential.userId.slice(0, 6)})` }
  },

  async fetchAccountCatalog(handle, { signal, hasPrevious } = {}) {
    try {
      const cred = await freshCredential(handle, { signal })
      signal?.throwIfAborted()
      const preset = await readCatalogFile(process.env, cred.userId, 'preset-context.json')
      const options = { presetContextLength: preset?.contextLength }
      let rows = null
      try {
        const data = await readAccount(handle, cred, MODEL_OPTIONS, deadline(signal, 6000))
        rows = teleAgentCatalog(data, options)
      } catch (error) {
        signal?.throwIfAborted()
        if (error?.code === 'auth_expired') throw error
      }
      const source = rows ? 'remote' : 'cached'
      if (!rows && !hasPrevious) {
        const cache = await readCatalogFile(process.env, cred.userId, 'model-catalog.json')
        rows = teleAgentCatalog(cache?.catalog, options)
      }
      signal?.throwIfAborted()
      if (!await handle.isAccountCurrent()) return null
      return { rows, source }
    } catch (error) {
      signal?.throwIfAborted()
      if (error?.code === 'auth_expired') {
        if (!await handle.isAccountCurrent()) return null
        return { rows: [], source: 'cached' }
      }
      throw error
    }
  },

  async fetchModels(handle, options) {
    const result = await teleagentSpec.fetchAccountCatalog(handle, options)
    return result && (result.rows ?? TELEAGENT_FALLBACK_MODELS.map(row => ({ ...row })))
  },

  async fetchUsage(handle, { signal } = {}) {
    try {
      const cred = await freshCredential(handle, { signal })
      const center = await readAccount(handle, cred, USER_CENTER, deadline(signal, 15000))
      const quota = teleAgentQuota(center)
      if (quota.error) return quota
      const details = await readDetails(handle, cred, center, signal)
      return { ...quota, plan: details.plan || quota.plan, serviceInfo: details.serviceInfo }
    } catch (error) {
      signal?.throwIfAborted()
      return error?.code === 'auth_expired' ? { signedIn: false, error: 'auth_expired' } : { error: 'upstream_error' }
    }
  },
})

export const __testing = { jwtPayload, sanitizeTeleAgentCredential, USER_CENTER }
