import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readQuWorkJson } from './quwork-json.js'

const ORIGIN = 'https://llm.rrzu.com'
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
  const { accessToken, modelKey, expiresAt } = value
  return { accessToken, modelKey, ...(Number.isSafeInteger(expiresAt) && expiresAt > 0 ? { expiresAt } : {}) }
}

function fromSession(data, previous) {
  const expiresAt = Number(data?.expire) * 1000
  return sanitizeQuWorkCredential({
    accessToken: data?.token, modelKey: data?.llm_token ?? data?.llmToken ?? previous?.modelKey, expiresAt,
  })
}

// 登录与账号侧只有这一个请求边界。模型密钥不参与账号查询或签到。
async function accountApi(fetch, path, { signal, accessToken, body }) {
  const request = AbortSignal.any([signal, AbortSignal.timeout(10_000)].filter(Boolean))
  const url = ORIGIN + path
  request.throwIfAborted()
  let data
  try {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET', signal: request, redirect: 'error', credentials: 'omit',
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(accessToken ? { Authorization: 'Bearer ' + accessToken } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    if (response.status === 401 || response.status === 429) {
      void response.body?.cancel().catch(() => {})
      throw accountError(response.status === 401 ? 'auth_expired' : 'rate_limited')
    }
    data = await readQuWorkJson(response, url, request)
  } catch (error) {
    signal?.throwIfAborted()
    throw accountError(['auth_expired', 'rate_limited'].includes(error?.code) ? error.code : 'upstream_error')
  }
  // 账号服务既有 data 包装也有直接对象。不能用外层的成功标记覆盖内层拒绝。
  const check = row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw accountError()
    if (row.code === 401 || row.code === '401') throw accountError('auth_expired')
    if ((row.success !== undefined && row.success !== true) || row.error != null ||
        (row.code !== undefined && ![0, '0', 200, '200'].includes(row.code))) throw accountError()
    return row
  }
  return Object.hasOwn(check(data), 'data') ? check(data.data) : data
}

export async function loginQuWork({ fetch, stateDir, phone, code, agreed, signal }) {
  signal?.throwIfAborted()
  if (agreed !== true) throw new Error('短信登录未完成，请先阅读并同意 QuWork 服务协议和隐私政策。')
  if (typeof phone !== 'string' || !/^1\d{10}$/.test(phone.trim())) throw new Error('请输入正确的手机号')
  if (typeof code !== 'string' || !/^\d{4,8}$/.test(code.trim())) throw new Error('短信登录未完成，请输入本次获取的短信验证码。')
  const deviceId = await installationId(stateDir).catch(() => {
    throw new Error('短信登录未完成，请检查插件状态目录是否可读写。')
  })
  let data
  try {
    data = await accountApi(fetch, '/api/user/client/login', {
      signal, body: {
        phone: phone.trim(), verification_code: code.trim(), platform: 'qurvis',
        type: 'login', device_identifier: deviceId, device_uuid: '',
      },
    })
  } catch (error) {
    signal?.throwIfAborted()
    if (error?.code === 'rate_limited') throw new Error('操作过于频繁，请稍后重试。')
    throw new Error('短信登录未完成，请检查网络和手机号，并在 QuWork 官网重新获取验证码。')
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
    user = await accountApi(fetch, SELF, { signal, accessToken: credential.accessToken }).catch(() => null)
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
    const data = await accountApi(handle.fetch, '/api/user/refresh', { signal, accessToken: previous.accessToken })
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
    signal: request, accessToken: credential.accessToken, ...(method === 'POST' ? { body: {} } : {}),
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
