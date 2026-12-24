import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readQuWorkJson } from './quwork-json.js'

// Chat 的发码和登录使用同一账号服务。旧登录没有来源标记，继续绑定原服务，不跨域重试。
const CHAT_ORIGIN = 'https://platform.quwork.cn'
const LEGACY_ORIGIN = 'https://llm.rrzu.com'
const LOGIN = '/api/user/client/login'
const SELF = '/api/user/self'
const STATUS = '/api/user/daily-reward/status'
const CLAIM = '/api/user/daily-reward/claim'
const refreshJobs = new WeakMap()
const token = value => typeof value === 'string' && /^[!-~]{1,8192}$/.test(value)
const uidOf = value => Number.isSafeInteger(value) && value > 0 ? String(value)
  : typeof value === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(value) && value !== '0' ? value : ''
const accountError = (code = 'upstream_error') => Object.assign(new Error('QuWork 账号请求未完成'), { code })

// UR 的安装标识，随机生成且在同一宿主配置中保持不变。绝不读取其他客户端的标识。
async function installationId(stateDir) {
  const id = randomBytes(32).toString('hex')
  if (!stateDir) return id
  const file = join(stateDir, 'quwork-installation.txt')
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  try {
    await writeFile(file, id, { mode: 0o600, flag: 'wx' })
    return id
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const saved = await readFile(file, 'utf8')
    if (!/^[0-9a-f]{64}$/.test(saved)) throw accountError()
    return saved
  }
}

export function sanitizeQuWorkCredential(value) {
  if (!token(value?.accessToken) || !token(value.modelKey) || value.accessToken === value.modelKey) return null
  const { accessToken, modelKey, expiresAt, accountService } = value
  if (accountService !== undefined && accountService !== 'chat') return null
  return { accessToken, modelKey, ...(accountService ? { accountService } : {}),
    ...(Number.isSafeInteger(expiresAt) && expiresAt > 0 ? { expiresAt } : {}) }
}

function fromSession(data, previous) {
  const expiresAt = Number(data?.expire) * 1000
  return sanitizeQuWorkCredential({
    accountService: previous ? previous.accountService : 'chat',
    accessToken: data?.token, modelKey: data?.llm_token ?? data?.llmToken ?? previous?.modelKey, expiresAt,
  })
}

// 业务错误和 HTTP 4xx 可能回显用户输入。只识别固定类别，不保留原文。
function loginRejection(row) {
  const message = typeof row?.message === 'string' ? row.message : ''
  if (/验证码|verification code/i.test(message)) {
    return accountError(/过期|失效|expired/i.test(message) ? 'code_expired' : 'code_rejected')
  }
  return accountError('login_rejected')
}

// 公开投影前先把敏感值收齐：凭据两把钥匙、安装标识、本次手机号与验证码。
// 登录与转接登录共用同一套判据，不各写一份。
function displayGuard({ credential, deviceId = '', phone = '', code = '' }) {
  const secrets = [credential?.accessToken, credential?.modelKey, deviceId].filter(Boolean)
  const digits = [phone, code].filter(part => typeof part === 'string' && part)
  return value => {
    if (typeof value !== 'string' || !value) return false
    if (secrets.some(part => value.includes(part))) return false
    const normalized = value.normalize('NFKC').replace(/\D/g, '')
    return !digits.some(part => normalized.includes(part))
  }
}

const uidShape = value => Number.isSafeInteger(value) && value > 0 ? String(value)
  : typeof value === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(value) && value !== '0' ? value : ''

/**
 * 转接登录收割：用户在真实浏览器里完成官网登录（短信或微信），插件只读取
 * `client/login` 的成功回执，不代发验证码、不接触滑块。回执缺模型授权时
 * 与短信登录同一判据：明确失败，请用户核对账号权益。
 */
export function quWorkLoginFromResponse(data, { deviceId = '', reportMissingModelAuth = false } = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  // 与 accountApi 相同：外层的成功标记不能覆盖**内层**的拒绝。两层都要看
  // —— 实测 HTTP 200 时内层仍可能 `success:false` / `error` / `code:429`，
  // 旧实现只看外层，会把这类回执当成登录成功并接收凭据（Astra 2026-12-13）。
  const row = Object.hasOwn(data, 'data') ? data.data : data
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null
  const envelopeRejected = value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return true
    const success = typeof value.success === 'string' ? value.success.trim().toLowerCase() : value.success
    if (success !== undefined && ![true, 1, '1', 'true'].includes(success)) return true
    if (value.error != null) return true
    return value.code !== undefined && ![0, '0', 200, '200'].includes(value.code)
  }
  if (envelopeRejected(data) || (row !== data && envelopeRejected(row))) return null
  if (!token(row.token)) return null
  const credential = fromSession(row)
  // 「登录成功但没有独立模型授权」与「还没登录上」是两件事：前者必须让登录
  // 立刻失败并提示核对权益（否则转接会一直等到超时）。默认仍返回 null
  //（短信登录路径自己判），需要区分的调用方传 `reportMissingModelAuth`。
  if (!credential) return reportMissingModelAuth && token(row.token) ? { missingModelAuthorization: true } : null
  const safeToDisplay = displayGuard({ credential, deviceId })
  const user = row.user
  const uid = uidShape(user?.id)
  if (!uid || !safeToDisplay(uid)) return null
  const name = [user?.display_name, user?.nickname, user?.nickName].find(label =>
    typeof label === 'string' && /^[\p{L}\p{N} ._()-]{1,48}$/u.test(label) &&
    !/\d{7}/.test(label) && safeToDisplay(label))
  return { credential, uid, name: name?.trim() || 'QuWork 用户 ' + uid }
}

// 登录与账号侧只有这一个请求边界。模型密钥不参与账号查询或签到。
async function accountApi(fetch, path, { signal, credential, body }) {
  const request = AbortSignal.any([signal, AbortSignal.timeout(10_000)].filter(Boolean))
  const login = path === LOGIN
  const url = (login || credential?.accountService === 'chat' ? CHAT_ORIGIN : LEGACY_ORIGIN) + path
  request.throwIfAborted()
  let data
  try {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET', signal: request, redirect: 'error', credentials: 'omit',
      headers: {
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(credential ? { Authorization: 'Bearer ' + credential.accessToken } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    if (response.status === 429 || (!login && response.status === 401)) {
      void response.body?.cancel().catch(() => {})
      throw accountError(response.status === 429 ? 'rate_limited' : 'auth_expired')
    }
    if (login && response.status >= 400 && response.status < 500) {
      // 即使响应内容声称成功，4xx 也只能分类为拒绝，绝不接收其中的凭据。
      const reason = await readQuWorkJson(response, url, request, { readClientError: true }).catch(() => null)
      throw loginRejection(reason)
    }
    if (!login && response.status >= 400 && response.status < 500) {
      void response.body?.cancel().catch(() => {})
      throw accountError('request_rejected')
    }
    data = await readQuWorkJson(response, url, request)
  } catch (error) {
    signal?.throwIfAborted()
    throw accountError(['auth_expired', 'rate_limited', 'request_rejected', 'login_rejected', 'code_expired', 'code_rejected'].includes(error?.code) ? error.code : 'upstream_error')
  }
  // 账号服务既有 data 包装也有直接对象。不能用外层的成功标记覆盖内层拒绝。
  const check = row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw accountError()
    if (row.code === 429 || row.code === '429') throw accountError('rate_limited')
    if (!login && (row.code === 401 || row.code === '401')) throw accountError('auth_expired')
    const success = typeof row.success === 'string' ? row.success.trim().toLowerCase() : row.success
    if ((success !== undefined && ![true, 1, '1', 'true'].includes(success)) || row.error != null ||
        (row.code !== undefined && ![0, '0', 200, '200'].includes(row.code))) {
      throw login ? loginRejection(row) : accountError('request_rejected')
    }
    return row
  }
  return Object.hasOwn(check(data), 'data') ? check(data.data) : data
}

export async function loginQuWork({ fetch, stateDir, phone, code, agreed, signal }) {
  signal?.throwIfAborted()
  if (agreed !== true) throw new Error('短信登录未完成，请先阅读并同意 QuWork 服务协议和隐私政策。')
  if (typeof phone !== 'string' || !/^1[3-9]\d{9}$/.test(phone.trim())) throw new Error('请输入正确的手机号')
  if (typeof code !== 'string' || !/^\d{4,8}$/.test(code.trim())) throw new Error('短信登录未完成，请输入本次获取的短信验证码。')
  const deviceId = await installationId(stateDir).catch(() => {
    throw new Error('短信登录未完成，请检查插件状态目录是否可读写。')
  })
  let data
  try {
    data = await accountApi(fetch, LOGIN, {
      signal, body: {
        phone: phone.trim(), verification_code: code.trim(), platform: 'qurvis',
        device_identifier: deviceId, device_uuid: '', channelId: 'quwork_chat',
      },
    })
  } catch (error) {
    signal?.throwIfAborted()
    if (error?.code === 'rate_limited') throw new Error('操作过于频繁，请稍后重试。')
    if (error?.code === 'code_expired') throw new Error('短信验证码已过期，请在 QuWork Chat 登录页重新获取。')
    if (error?.code === 'code_rejected') throw new Error('短信登录未完成，验证码校验失败。请核对手机号和 QuWork Chat 本次登录短信。')
    if (error?.code === 'login_rejected') throw new Error('短信登录未完成，QuWork Chat 拒绝登录。请核对账号和短信来源。')
    throw new Error('短信登录未完成，未收到有效的 QuWork Chat 登录响应。请检查网络后重试。')
  }
  signal?.throwIfAborted()
  if (!token(data.token)) throw new Error('短信登录未完成，未收到有效的账号授权。请重新登录。')
  const credential = fromSession(data)
  if (!credential) throw new Error('短信登录未完成，QuWork 未签发模型授权。请在官网确认账号权益。')
  const safeToDisplay = value => {
    if (!value || [credential.accessToken, credential.modelKey, deviceId].some(part => value.includes(part))) return false
    const digits = value.normalize('NFKC').replace(/\D/g, '')
    return !digits.includes(phone.trim()) && !digits.includes(code.trim())
  }
  let user = data.user
  if (!safeToDisplay(uidOf(user?.id))) {
    user = await accountApi(fetch, SELF, { signal, credential }).catch(() => null)
    signal?.throwIfAborted()
  }
  const uid = uidOf(user?.id)
  if (!safeToDisplay(uid)) throw new Error('短信登录未完成，无法确认 QuWork 账号身份。请重新登录。')
  const name = [user.display_name, user.nickname, user.nickName].find(label =>
    typeof label === 'string' && /^[\p{L}\p{N} ._()-]{1,48}$/u.test(label) &&
    !/\d{7}/.test(label) && safeToDisplay(label))
  return { credential, uid, name: name?.trim() || 'QuWork 用户 ' + uid }
}

// 同一管理器、同一次登录只允许一个并发续期。覆盖凭据前由管理器核对登录代次和旧值。
async function refreshSession(handle, previous, signal) {
  const scope = handle.transportScope ?? handle
  let jobs = refreshJobs.get(scope)
  if (!jobs) refreshJobs.set(scope, jobs = new Map())
  const key = JSON.stringify([handle.entry.id, handle.entry.commitId])
  if (jobs.has(key)) return jobs.get(key)
  const job = (async () => {
    const latest = sanitizeQuWorkCredential(await handle.getCredential())
    if (!latest) throw accountError('auth_expired')
    if (latest.accessToken !== previous.accessToken) return latest
    const data = await accountApi(handle.fetch, '/api/user/refresh', { signal, credential: previous })
    if (data.user?.id !== undefined && uidOf(data.user.id) !== handle.entry.uid) throw accountError('auth_expired')
    const next = fromSession(data, previous)
    if (!next || !await handle.saveCredential(next, previous)) throw accountError('auth_expired')
    return next
  })().finally(() => jobs.delete(key))
  jobs.set(key, job)
  return job
}

export async function quWorkAccountRequest(handle, path, { signal, method = 'GET' } = {}) {
  if (!(method === 'GET' && (path === SELF || path === STATUS)) &&
      !(method === 'POST' && path === CLAIM)) throw accountError()
  const request = AbortSignal.any([signal, handle.signal].filter(Boolean))
  request.throwIfAborted()
  let credential = sanitizeQuWorkCredential(await handle.getCredential())
  if (!credential) throw accountError('auth_expired')
  const renewing = credential.expiresAt <= Date.now() + 60_000
  if (renewing) credential = await refreshSession(handle, credential, request)
  const send = () => accountApi(handle.fetch, path, {
    signal: request, credential, ...(method === 'POST' ? { body: {} } : {}),
  })
  let data
  try {
    data = await send()
  } catch (error) {
    // 仅只读查询可以在明确的鉴权失败后补一次。任何写操作即使超时也不重放。
    if (method !== 'GET' || renewing || error?.code !== 'auth_expired') throw error
    credential = await refreshSession(handle, credential, request)
    data = await send()
  }
  request.throwIfAborted()
  if (path === SELF && handle.entry.uid && uidOf(data.id) !== handle.entry.uid) throw accountError('auth_expired')
  return data
}
