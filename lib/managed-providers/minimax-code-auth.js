// MiniMax Code（国内版）原生鉴权：逐项对照官方 `@minimax-ai/code` 0.8.2 的实现。
//
// - OAuth 设备码 + PKCE S256：`account.minimax.cn/oauth2/device/code` → `/oauth2/token`，
//   `client_id=mcode-public`、`scope=agent.default`、`audience=agent-backend`（官方 chunk-KFDJUZHD）。
// - 续期：`grant_type=refresh_token`，响应缺 `refresh_token` 时沿用旧值（官方 `Je(t, e)`）。
// - 账号身份：`agent.minimaxi.com/v1/api/user/info`，带官方 `yy` / `x-signature` 签名（chunk-ZD3UUY6A）。
// - 业务签名 `signedRequest` 对照官方 `sYe`（签到 / 反馈共用）。
//
// 令牌只存在宿主凭据服务里，公开快照、日志与错误文案都不带令牌。
import { createHash, randomBytes, randomUUID } from 'node:crypto'

export const CLI_VERSION = '0.8.8'
export const ACCOUNT_ORIGIN = 'https://account.minimax.cn'
// 官方 Zd / Ylm 的国内项都是 agent.minimaxi.com（模型网关另见 transport）。
export const AGENT_API_ORIGIN = 'https://agent.minimaxi.com'
const CLIENT_ID = 'mcode-public'
const SCOPE = 'agent.default'
const AUDIENCE = 'agent-backend'
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
const DEVICE_ENDPOINT = `${ACCOUNT_ORIGIN}/oauth2/device/code`
const TOKEN_ENDPOINT = `${ACCOUNT_ORIGIN}/oauth2/token`
const USER_INFO_PATH = '/v1/api/user/info'
const SIGN_SALT = 'I*7Cf%WZ#S&%1RlZJ&C2'
// 官方 `ah`：statusInfo.code 等于它表示登录失效。
const AUTH_EXPIRED_CODE = 1000048
const REQUEST_TIMEOUT_MS = 30_000
const REFRESH_MARGIN_MS = 60_000

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const str = (source, key) => {
  const value = record(source) ? source[key] : undefined
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}
const positive = (source, key) => {
  const value = record(source) ? source[key] : undefined
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}
const token = value => typeof value === 'string' && /^[!-~]{1,16384}$/.test(value)
// 轮换只按旧令牌与登录 owner 做 CAS；realUserID 等身份字段允许被独立合并。
const tokenExpectation = credential => ({
  accessToken: credential.accessToken, refreshToken: credential.refreshToken, loginEpoch: credential.loginEpoch,
})
const matchesToken = (current, expected) => Boolean(current && expected &&
  current.accessToken === expected.accessToken && current.refreshToken === expected.refreshToken && current.loginEpoch === expected.loginEpoch)
const md5 = value => createHash('md5').update(value).digest('hex')
const sha256 = value => createHash('sha256').update(value).digest('hex')
const timeoutSignal = signal => signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS)
const timezoneOffsetSeconds = () => String(new Date().getTimezoneOffset() * -60)
const timezoneId = () => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch { return 'UTC' }
}

export class MiniMaxAuthError extends Error {
  constructor(message = 'MiniMax Code 登录已失效，请重新登录') { super(message); this.code = 'MINIMAX_AUTH' }
}

/** 凭据白名单：只保留官方 OAuth 记录中的必要字段。 */
export function sanitizeMiniMaxCredential(value) {
  if (!record(value) || value.version !== 2 || value.region !== 'cn' || !token(value.accessToken) || !token(value.refreshToken) ||
      !Number.isFinite(value.expiresAtMs) || typeof value.loginEpoch !== 'string' || !/^[0-9a-f-]{36}$/.test(value.loginEpoch)) return null
  const optional = key => typeof value[key] === 'string' && value[key].trim() && value[key].length <= 512 ? { [key]: value[key].trim() } : {}
  return {
    version: 2, region: 'cn', accessToken: value.accessToken, refreshToken: value.refreshToken,
    expiresAtMs: value.expiresAtMs, loginEpoch: value.loginEpoch,
    ...optional('subject'), ...optional('accountId'), ...optional('realUserID'),
  }
}

/** 与旧版绑定同口径的账号标识（重登同一账号会落到同一账号行）。 */
export function miniMaxUid(credential) {
  const id = [credential.subject, credential.accountId]
  if (id.some(Boolean)) return `mc-${sha256(JSON.stringify(['cn', ...id])).slice(0, 32)}`
  return `mc-${sha256(`mcode-grant-v1\0${JSON.stringify(['cn', credential.loginEpoch])}`).slice(0, 32)}`
}

async function postForm(fetchImpl, url, form, signal) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form), redirect: 'error', signal: timeoutSignal(signal),
  })
  const text = await response.text()
  let body
  try { body = JSON.parse(text) } catch {
    throw Object.assign(new Error('MiniMax Code 授权服务返回无效响应'), { code: 'invalid_json_response', status: response.status })
  }
  if (!record(body)) throw Object.assign(new Error('MiniMax Code 授权服务返回无效响应'), { code: 'invalid_json_response', status: response.status })
  const error = str(body, 'error')
  return { ok: response.ok && !error, status: response.status, body, error }
}

function jwtClaims(value) {
  const parts = value.split('.')
  if (parts.length !== 3 || !parts[1]) return undefined
  try { const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); return record(claims) ? claims : undefined } catch { return undefined }
}

/** 官方 `Je`：校验令牌响应并解析 JWT 里的 sub / account_id。 */
function tokenResult(body, previousRefresh) {
  const accessToken = str(body, 'access_token')
  const refreshToken = str(body, 'refresh_token') ?? previousRefresh
  const expiresIn = positive(body, 'expires_in')
  const claims = accessToken ? jwtClaims(accessToken) : undefined
  const scope = body.scope ?? claims?.scope ?? claims?.scp
  const scopes = typeof scope === 'string' ? scope.split(/\s+/u).filter(Boolean) : Array.isArray(scope) ? scope.filter(s => typeof s === 'string') : []
  const tokenType = str(body, 'token_type')
  if (!accessToken || !refreshToken || (tokenType && tokenType.toLowerCase() !== 'bearer') || !expiresIn ||
      (scope !== undefined && !scopes.includes(SCOPE)) ||
      !token(accessToken) || !token(refreshToken)) throw new MiniMaxAuthError('MiniMax Code 授权服务返回无效令牌')
  return {
    accessToken, refreshToken, expiresAtMs: Date.now() + expiresIn * 1000,
    ...(str(claims, 'sub') ? { subject: str(claims, 'sub') } : {}),
    ...(str(claims, 'account_id') ? { accountId: str(claims, 'account_id') } : {}),
  }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason)
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
  const onAbort = () => { clearTimeout(timer); reject(signal.reason) }
  signal?.addEventListener('abort', onAbort, { once: true })
})

function transientDeviceError(error) {
  const code = error?.code ?? error?.cause?.code
  if (['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNREFUSED', 'EAI_AGAIN'].includes(code) || error?.name === 'TimeoutError') return true
  const status = Number(error?.status)
  if (['invalid_grant', 'access_denied', 'expired_token', 'invalid_client', 'unauthorized_client'].includes(code)) return false
  return status === 408 || status === 429 || (status >= 500 && status <= 599) || (code === 'invalid_json_response' && status === 400)
}

/** 官方 `b()`：展示给用户的授权页附带 `client_surface=tui` 与 `download_source=mcode-internal`。 */
function verificationPage(url) {
  try {
    const page = new URL(url)
    if (page.origin !== ACCOUNT_ORIGIN || page.username || page.password || page.hash) return null
    page.searchParams.set('client_surface', 'tui')
    page.searchParams.set('download_source', 'mcode-internal')
    return page.href
  } catch { return null }
}

/**
 * 设备码登录（官方 `startDeviceAuthorization` + `pollDeviceToken`）。
 * `onUrl(url, userCode?)`：授权页已含用户码时只给链接，否则另给公开用户码。
 */
export async function deviceLogin({ fetch: fetchImpl, signal, onUrl }) {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url')
  const start = await postForm(fetchImpl, DEVICE_ENDPOINT, {
    client_id: CLIENT_ID, scope: SCOPE, audience: AUDIENCE, code_challenge: challenge, code_challenge_method: 'S256',
  }, signal)
  if (!start.ok) throw new MiniMaxAuthError('MiniMax Code 登录失败，请稍后重试')
  const userCode = str(start.body, 'user_code')
  const deviceCode = str(start.body, 'device_code')
  // 官方兼容形态：没有 device_code 时以 user_code 轮询，`expired_in` 是毫秒时间戳、`interval` 是毫秒。
  const expiredAt = positive(start.body, 'expired_in')
  const byUserCode = !deviceCode && Boolean(userCode) && expiredAt !== undefined
  const rawUri = str(start.body, 'verification_uri_complete') ?? str(start.body, 'verification_uri') ?? str(start.body, 'verification_url')
  const expiresIn = positive(start.body, 'expires_in') ?? (expiredAt === undefined ? undefined : expiredAt < 1e12 ? expiredAt : Math.ceil((expiredAt - Date.now()) / 1000))
  const rawInterval = positive(start.body, 'interval')
  let intervalMs = (byUserCode && rawInterval !== undefined ? rawInterval / 1000 : rawInterval ?? 5) * 1000
  const page = rawUri && verificationPage(rawUri)
  if (!userCode || !/^[A-Za-z0-9_-]{1,128}$/.test(userCode) || !(deviceCode || byUserCode) || !page || !expiresIn || expiresIn <= 0) {
    throw new MiniMaxAuthError('MiniMax Code 登录失败，请稍后重试')
  }
  const embedsCode = new URL(page).searchParams.get('user_code') === userCode
  if (embedsCode) onUrl?.(page)
  else onUrl?.(page, userCode)
  const deadline = Date.now() + expiresIn * 1000
  let failures = 0
  let retryDelayMs = intervalMs
  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    let poll
    try {
      poll = await postForm(fetchImpl, TOKEN_ENDPOINT, {
        grant_type: DEVICE_GRANT, ...(byUserCode ? { user_code: userCode } : { device_code: deviceCode }),
        client_id: CLIENT_ID, code_verifier: verifier,
      }, signal)
    } catch (error) {
      signal?.throwIfAborted()
      if (!transientDeviceError(error) || ++failures > 3) throw new MiniMaxAuthError('MiniMax Code 登录失败，请稍后重试')
      await sleep(Math.min(retryDelayMs, Math.max(0, deadline - Date.now())), signal)
      retryDelayMs = Math.max(intervalMs, Math.min(30_000, Math.max(intervalMs, 1000) * 2 ** failures))
      continue
    }
    failures = 0
    retryDelayMs = intervalMs
    const status = str(poll.body, 'status')
    if ((poll.ok && status === 'pending') || poll.error === 'authorization_pending') { await sleep(intervalMs, signal); continue }
    if ((poll.ok && status === 'slow_down') || poll.error === 'slow_down') { intervalMs += 5000; retryDelayMs = intervalMs; await sleep(intervalMs, signal); continue }
    if (['denied', 'access_denied'].includes(status) || poll.error === 'access_denied') throw new MiniMaxAuthError('MiniMax Code 授权已被拒绝')
    if (['expired', 'expired_token'].includes(status) || poll.error === 'expired_token') break
    if (!poll.ok) throw new MiniMaxAuthError('MiniMax Code 登录失败，请稍后重试')
    return { version: 2, region: 'cn', loginEpoch: randomUUID(), ...tokenResult(poll.body) }
  }
  throw new MiniMaxAuthError('MiniMax Code 授权已过期，请重新登录')
}

/** 官方 `refreshToken`：只有 invalid_grant + HTTP 400 表示签出；其余失败保留凭据。 */
export async function refreshMiniMaxCredential(fetchImpl, credential, signal) {
  const result = await postForm(fetchImpl, TOKEN_ENDPOINT, {
    grant_type: 'refresh_token', refresh_token: credential.refreshToken, client_id: CLIENT_ID, scope: SCOPE, audience: AUDIENCE,
  }, signal)
  if (!result.ok) {
    if (result.error === 'invalid_grant' && result.status === 400) throw new MiniMaxAuthError()
    throw new Error('MiniMax Code 续期暂时失败')
  }
  const next = tokenResult(result.body, credential.refreshToken)
  return sanitizeMiniMaxCredential({ ...credential, ...next, ...(next.subject ? {} : { subject: credential.subject }), ...(next.accountId ? {} : { accountId: credential.accountId }) })
}

// 同一账号的并发续期只发一次（refresh_token 可能轮换，重复续期会让后一次作废）。
const refreshing = new Map()
// 已消费的旧 refresh token 在本进程内永远不再发送；保存失败时沿旧 token 找到新令牌继续用。
const renewed = new WeakMap()

function latestRenewed(scope, credential) {
  let latest = credential
  const tokens = renewed.get(scope)
  for (let i = 0; i < 16 && latest.refreshToken; i++) {
    const done = tokens?.get(latest.refreshToken)
    if (!done) break
    latest = { ...latest, ...done.got }
  }
  return latest
}

async function persistRenewed(handle, scope, stored, current) {
  const patch = {
    accessToken: current.accessToken, refreshToken: current.refreshToken, expiresAtMs: current.expiresAtMs,
    ...(current.subject ? { subject: current.subject } : {}),
    ...(current.accountId ? { accountId: current.accountId } : {}),
  }
  let saved
  try {
    saved = typeof handle.saveCredentialPatch === 'function'
      ? await handle.saveCredentialPatch(patch, tokenExpectation(stored))
      : await handle.saveCredential?.({ ...stored, ...patch }, tokenExpectation(stored))
  } catch { return current }
  const persisted = sanitizeMiniMaxCredential(record(saved) ? saved : saved ? await handle.getCredential?.() : null)
  if (persisted && persisted.accessToken === current.accessToken && persisted.refreshToken === current.refreshToken) {
    const tokens = renewed.get(scope)
    for (let token = stored.refreshToken, i = 0; i < 16 && token; i++) {
      const done = tokens?.get(token)
      if (!done) break
      done.unsaved = false
      token = done.got.refreshToken
    }
    return persisted
  }
  return current
}

/** 取一份可用凭据：临近过期（或 `force`）时续期并写回宿主凭据服务。 */
export async function freshMiniMaxCredential(handle, { signal, force = false } = {}) {
  const stored = sanitizeMiniMaxCredential(await handle.getCredential())
  if (!stored) throw new MiniMaxAuthError()
  const key = handle.entry?.id ?? stored.loginEpoch
  const renewalScope = handle.transportScope ?? handle
  const pending = refreshing.get(key)
  if (pending) return pending
  const job = (async () => {
    let current = latestRenewed(renewalScope, stored)
    // 上次续期成功但落盘失败：先按磁盘旧值 CAS 补存，绝不重新消费旧 refresh token。
    if (current.accessToken !== stored.accessToken || current.refreshToken !== stored.refreshToken) {
      current = await persistRenewed(handle, renewalScope, stored, current)
    }
    if (!force && current.expiresAtMs - Date.now() > REFRESH_MARGIN_MS) return current
    const next = await refreshMiniMaxCredential(handle.fetch, current, signal)
    if (!next) throw new MiniMaxAuthError()
    const got = {
      accessToken: next.accessToken, refreshToken: next.refreshToken, expiresAtMs: next.expiresAtMs,
      ...(next.subject ? { subject: next.subject } : {}),
      ...(next.accountId ? { accountId: next.accountId } : {}),
    }
    let tokens = renewed.get(renewalScope)
    if (!tokens) renewed.set(renewalScope, tokens = new Map())
    tokens.set(current.refreshToken, { got, unsaved: true })
    return await persistRenewed(handle, renewalScope, stored, { ...current, ...got })
  })().finally(() => refreshing.delete(key))
  refreshing.set(key, job)
  return job
}

function checkBusiness(body) {
  const info = record(body?.statusInfo) ? body.statusInfo : undefined
  if (typeof info?.code === 'number' && info.code !== 0) {
    if (info.code === AUTH_EXPIRED_CODE) throw new MiniMaxAuthError()
    throw Object.assign(new Error('MiniMax Code 服务返回错误'), { code: 'MINIMAX_BUSINESS' })
  }
  const base = record(body?.base_resp) ? body.base_resp : undefined
  if (typeof base?.status_code === 'number' && base.status_code !== 0) {
    throw Object.assign(new Error('MiniMax Code 服务返回错误'), { code: 'MINIMAX_BUSINESS' })
  }
}

/** 官方 `buildUrl`：账号类接口的公共查询参数（`device_platform=mcode`）。 */
function accountUrl(path, now, userId) {
  const url = new URL(path, AGENT_API_ORIGIN)
  url.search = new URLSearchParams({
    device_platform: 'mcode', biz_id: '3', app_id: '3001', version_code: '22201', unix: String(now),
    timezone_offset: timezoneOffsetSeconds(), sys_language: 'zh', lang: 'zh', device_id: '0', os_name: process.platform,
    browser_name: 'mcode', user_id: userId?.trim() || '0', client: 'mcode',
  }).toString()
  return url
}

/** 官方 `fetchAccountIdentity`：取 realUserID（签到等业务接口必需）。 */
export async function fetchMiniMaxIdentity(fetchImpl, accessToken, signal) {
  const now = Date.now(), url = accountUrl(USER_INFO_PATH, now), signed = `${url.pathname}${url.search}`, ts = Math.floor(now / 1000)
  const response = await fetchImpl(url, {
    method: 'GET', redirect: 'error', signal: timeoutSignal(signal),
    headers: {
      Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'MiniMaxCode', Authorization: `Bearer ${accessToken}`,
      yy: md5(`${encodeURIComponent(signed)}_{}${md5(String(now))}ooui`), 'x-timestamp': String(ts), 'x-signature': md5(`${ts}${SIGN_SALT}`),
    },
  })
  if (response.status === 401) throw new MiniMaxAuthError()
  if (response.status === 403) throw new Error('MiniMax Code 账号信息暂不可读')
  if (!response.ok) throw new Error('MiniMax Code 账号信息暂不可读')
  const body = await response.json().catch(() => null)
  if (!record(body)) throw new Error('MiniMax Code 账号信息暂不可读')
  checkBusiness(body)
  const data = record(body.data) ? body.data : undefined
  const info = [data?.userInfo, data?.user_info, body.userInfo, body.user_info].find(record)
  const realUserID = str(info, 'realUserID') ?? str(info, 'real_user_id')
  if (!realUserID) throw new Error('MiniMax Code 账号信息暂不可读')
  return { realUserID }
}

// 官方 `SBl`：Matrix（会员/工作区）接口的国内正式版域名。
export const MATRIX_ORIGIN = 'https://agent.minimax.cn'

/**
 * 签名请求。`style: 'cloud'`（默认）对照官方 `sYe`（签到等 Code 业务接口）；
 * `style: 'matrix'` 对照官方 `dMt.matrix`（会员与工作区接口，域名与查询参数不同）。
 * 两者共用同一套 `yy` / `x-signature` 签名。
 */
export function signedRequest({ path, method = 'GET', accessToken, realUserID, body, now = Date.now(), style = 'cloud' }) {
  const url = new URL(path, style === 'matrix' ? MATRIX_ORIGIN : AGENT_API_ORIGIN)
  // 保留路径自带的查询参数（如分页），公共参数追加在后；签名覆盖最终的完整查询串。
  url.search = new URLSearchParams([...url.searchParams, ...Object.entries(style === 'matrix' ? {
    device_platform: 'web', biz_id: '3', app_id: '3001', version_code: '22201', unix: String(now),
    timezone_offset: timezoneOffsetSeconds(), sys_language: 'zh', lang: 'zh', device_id: '0',
    user_id: realUserID.trim(), client: 'desktop', region: 'cn', is_desktop: '1',
  } : {
    device_platform: 'web', biz_id: '3', app_id: '3001', version_code: '22201', is_desktop: '1', desktop_version: CLI_VERSION,
    unix: String(now), timezone_offset: timezoneOffsetSeconds(), sys_language: 'zh', lang: 'zh', device_id: '0', os_name: process.platform,
    browser_name: 'mcode', user_id: realUserID.trim(), client: 'mcode',
    timezone_id: timezoneId(),
  })]).toString()
  const raw = body ?? '', signedBody = body ?? '{}', ts = Math.floor(now / 1000), signed = `${url.pathname}${url.search}`
  return {
    url,
    init: {
      method, redirect: 'error',
      headers: {
        Accept: 'application/json', 'Content-Type': 'application/json', ...(style === 'matrix' ? {} : { 'User-Agent': 'MiniMaxCode' }), Authorization: `Bearer ${accessToken}`,
        yy: md5(`${encodeURIComponent(signed)}_${signedBody}${md5(String(now))}ooui`), 'x-timestamp': String(ts), 'x-signature': md5(`${ts}${SIGN_SALT}${raw}`),
      },
      ...(body === undefined ? {} : { body }),
    },
  }
}

/** 业务接口的统一调用：401 时强制续期重试一次（官方签到同口径）。 */
export async function miniMaxBusinessRequest(handle, { path, method = 'GET', body, signal, style = 'cloud', requireData = true }) {
  let credential = await freshMiniMaxCredential(handle, { signal })
  for (let attempt = 0; ; attempt += 1) {
    let realUserID = credential.realUserID
    if (!realUserID) {
      const identity = await fetchMiniMaxIdentity(handle.fetch, credential.accessToken, signal)
      const patch = { realUserID: identity.realUserID }
      const persistIdentity = async base => {
        if (typeof handle.saveCredentialPatch === 'function') {
          return handle.saveCredentialPatch(patch, tokenExpectation(base))
        }
        // 兼容旧 handle：仍只补身份字段，并按旧令牌 CAS，绝不无条件覆盖整份凭据。
        const latest = sanitizeMiniMaxCredential(await handle.getCredential?.())
        if (!matchesToken(latest, base)) return null
        const merged = { ...latest, ...patch }
        return await handle.saveCredential?.(merged, tokenExpectation(latest)) ? merged : null
      }
      let saved = await persistIdentity(credential).catch(() => null)
      let latest = null
      if (!record(saved)) {
        latest = sanitizeMiniMaxCredential(await handle.getCredential?.().catch(() => null))
        // 身份读取期间令牌已轮换：旧 CAS 失败后按最新令牌再合并一次，既不回滚也不丢身份。
        if (latest && !matchesToken(latest, credential)) saved = await persistIdentity(latest).catch(() => null)
      }
      if (record(saved)) credential = sanitizeMiniMaxCredential(saved) ?? credential
      else if (latest) credential = latest
      // 保存失败时本次请求仍可用刚读到的身份，但不会把旧整份凭据写回。
      realUserID = credential.realUserID ?? identity.realUserID
    }
    const { url, init } = signedRequest({ path, method, accessToken: credential.accessToken, realUserID, body, style })
    const response = await handle.fetch(url, { ...init, signal: timeoutSignal(signal) })
    if (response.status === 401 && attempt === 0) {
      await response.body?.cancel?.().catch(() => {})
      credential = await freshMiniMaxCredential(handle, { signal, force: true })
      continue
    }
    if (response.status === 401) throw new MiniMaxAuthError()
    if (!response.ok) throw Object.assign(new Error('MiniMax Code 服务暂不可用'), { status: response.status })
    const payload = await response.json().catch(() => null)
    if (!record(payload)) throw new Error('MiniMax Code 服务返回无效响应')
    checkBusiness(payload)
    if (!requireData) return payload
    if (payload.data === null || payload.data === undefined) throw new Error('MiniMax Code 服务返回无效响应')
    return payload.data
  }
}

export const __testing = { verificationPage, tokenResult, accountUrl, md5, SIGN_SALT, DEVICE_ENDPOINT, TOKEN_ENDPOINT, CLIENT_ID, refreshing, transientDeviceError }
