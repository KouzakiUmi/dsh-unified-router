// CodeArts（华为云码道）自管多账号渠道规格。
// 参考：officeace-auth@0.3.2 (MIT) 与本机 CodeArts 0.2.9 (app.asar / product.json) 实测。
import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { openSystemBrowser } from '../browser-login.js'
import { channelOutputHardCap } from '../model-catalog.js'
import { dailyTokenBalance, nextChinaMidnight } from '../quota-evidence.js'
import { normalizeCodeArtsStream } from './codearts-stream.js'
import { codeArtsSessionId, holdCodeArtsSession, trackCodeArtsResponse } from './codearts-session.js'
import { acquireCodeArtsStream } from './codearts-gate.js'
import { shortenCodeArtsToolNames } from './codearts-tools.js'

const execFileAsync = promisify(execFile)

const PORTAL_AUTHORIZE_URL = 'https://codearts.huaweicloud.com/portal/authorize'
const STS_ORIGIN = 'https://sts.cn-north-4.myhuaweicloud.com'
const STS_TOKEN_URL = `${STS_ORIGIN}/v1/oauth2/tokens`
const STS_CALLER_URL = `${STS_ORIGIN}/v5/caller-identity`
const SNAP_ORIGIN = 'https://snap-access.cn-north-4.myhuaweicloud.com'
const OPENGW_ORIGIN = 'https://opengw.developer.huaweicloud.com'
const INFER_BASE_URL = `${SNAP_ORIGIN}/api/v2`
const INFER_CHAT_PATH = '/api/v2/chat/completions'
const OUTPUT_BUDGET_CAP = channelOutputHardCap('codearts')
const CLIENT_ID = 'codearts'
const PLUGIN_NAME = 'snap_AIIDE'
const PLUGIN_VERSION = '5.1.0'
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'

// 网关并发会话上限错误码：同账号第 4 条在途会话被拒（HTTP 400，或伪装成 200 SSE 的首个事件）。
// 本地并发闸把在途流压到 3 条以内后仍命中此码，通常意味着账号被其它设备 / 实例占用；
// 统一转成 429 交给上层安全换号，绝不在原账号上重放原请求。
const SESSION_CAP_CODE = 'TM.00001041'
const isCodeArtsSessionCap = text => String(text ?? '').includes(SESSION_CAP_CODE)
const MAX_SIGNED_BODY = 12 * 1024 * 1024
const INFERHUB_BODY_LIMIT = 10 * 1000 * 1000
const sessionCapResponse = () => new Response(
  JSON.stringify({ error: { message: 'CodeArts 并发会话数已达上限，请稍后再试', code: SESSION_CAP_CODE } }),
  { status: 429, headers: { 'Content-Type': 'application/json' } })
const bodyTooLargeResponse = (bytes, limit) => new Response(
  JSON.stringify({ error: { message: `CodeArts 网关只接受 ${limit} MB 以内的请求，这次请求有 ${(bytes / (limit === 12 ? 1024 * 1024 : 1000 * 1000)).toFixed(1)} MB（通常是对话里的图片）。请新开会话、压缩上下文，或去掉较大的图片后再试`, code: 'BODY_TOO_LARGE' } }),
  { status: 413, headers: { 'Content-Type': 'application/json', 'x-should-retry': 'false' } })
const isBodyTooLarge = (text, bytes) => /body too large/i.test(String(text ?? '')) ||
  (bytes > INFERHUB_BODY_LIMIT && /InferHub\.001001005\b/.test(String(text ?? '')))

// 2026-12-08 当前账号目录与官方规格核对；未采样的能力保持未知，不沿用旧猜测值。
export const CODEARTS_FALLBACK_MODELS = Object.freeze([
  { id: 'GLM-5.2', name: 'GLM-5.2', context: 202_752, output: 65_536, rate: 0.7, attachment: false, efforts: ['high', 'max'], defaultEffort: 'high', protocol: 'openai-completions' },
  { id: 'GLM-5.2-ZX', name: 'GLM-5.2-ZX', context: 202_752, output: 65_536, rate: null, attachment: false, efforts: [], protocol: 'openai-completions' },
  { id: 'GLM-5.1', name: 'GLM-5.1', context: 202_745, output: 131_072, rate: null, attachment: false, efforts: [], protocol: 'openai-completions' },
])

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

function hmacHex(key, data) {
  return createHmac('sha256', key).update(data).digest('hex')
}

function formatSdkDate(now = Date.now()) {
  return new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

// 华为云 SDK-HMAC-SHA256 签名（对齐本机 CodeArts AuthService.sign 与 officeace-auth signRequestHuawei）。
export function signHuaweiRequest({ method, url, headers = {}, body = '', accessKey, secretKey, securityToken }) {
  const parsed = new URL(url)
  const sdkDate = formatSdkDate()
  const lowerHeaders = {}
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && v !== null) lowerHeaders[k.toLowerCase()] = String(v).trim()
  }
  lowerHeaders.host = parsed.host
  lowerHeaders['x-sdk-date'] = sdkDate
  if (securityToken) lowerHeaders['x-security-token'] = securityToken

  const signedHeaderNames = Object.keys(lowerHeaders)
    .filter(name => ['host', 'x-sdk-date', 'x-security-token', 'content-type', 'agent-type', 'x-language', 'x-sdk-content-sha256', 'maas_type'].includes(name))
    .sort()
  const canonicalHeaders = signedHeaderNames.map(name => `${name}:${lowerHeaders[name]}\n`).join('')
  const signedHeadersStr = signedHeaderNames.join(';')

  const canonicalUri = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`
  const queryPairs = [...parsed.searchParams.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&')

  const payloadHash = sha256Hex(typeof body === 'string' ? body : '')
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeadersStr,
    payloadHash,
  ].join('\n')

  const stringToSign = `SDK-HMAC-SHA256\n${sdkDate}\n${sha256Hex(canonicalRequest)}`
  const signature = hmacHex(secretKey, stringToSign)
  const authorization = `SDK-HMAC-SHA256 Access=${accessKey}, SignedHeaders=${signedHeadersStr}, Signature=${signature}`

  return {
    ...headers,
    'User-Agent': CHROME_UA,
    'X-Sdk-Date': sdkDate,
    ...(securityToken ? { 'X-Security-Token': securityToken } : {}),
    Authorization: authorization,
  }
}

function parseJwk(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {}
  }
  return null
}

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value)
    if (Number.isFinite(num) && num > 0) return num
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

export function createDpopJwt({ method, url, privateJwk, publicJwk }) {
  const priv = parseJwk(privateJwk)
  const pub = parseJwk(publicJwk)
  if (!priv || !pub || !pub.x || !pub.y) throw new Error('DPoP 密钥格式无效')
  const header = {
    alg: 'ES256',
    typ: 'dpop+jwt',
    jwk: { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y },
  }
  const payload = {
    htm: method.toUpperCase(),
    htu: url,
    iat: Math.floor(Date.now() / 1000),
    jti: randomBytes(16).toString('hex'),
  }
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url')
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signingInput = `${encodedHeader}.${encodedPayload}`
  // Node.js crypto.sign 需要先由 createPrivateKey 从 JWK 构造 KeyObject。
  const keyObject = createPrivateKey({ key: priv, format: 'jwk' })
  const sig = cryptoSign('sha256', Buffer.from(signingInput), {
    key: keyObject,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url')
  return `${signingInput}.${sig}`
}

function generateDpopKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return {
    publicJwk: publicKey.export({ format: 'jwk' }),
    privateJwk: privateKey.export({ format: 'jwk' }),
  }
}

export function sanitizeCodeArtsCredential(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const accessKey = typeof raw.accessKey === 'string' ? raw.accessKey.trim() : typeof raw.access_key_id === 'string' ? raw.access_key_id.trim() : ''
  const secretKey = typeof raw.secretKey === 'string' ? raw.secretKey.trim() : typeof raw.secret_access_key === 'string' ? raw.secret_access_key.trim() : ''
  const securityToken = typeof raw.securityToken === 'string' ? raw.securityToken.trim() : typeof raw.security_token === 'string' ? raw.security_token.trim() : ''
  if (!accessKey || !secretKey || !securityToken) return null
  const out = {
    accessKey: accessKey.slice(0, 256),
    secretKey: secretKey.slice(0, 512),
    securityToken: securityToken.slice(0, 8192),
    clientId: typeof raw.clientId === 'string' && raw.clientId ? raw.clientId.slice(0, 64) : CLIENT_ID,
  }
  if (typeof raw.refreshToken === 'string' && raw.refreshToken) out.refreshToken = raw.refreshToken.slice(0, 8192)
  if (typeof raw.codeVerifier === 'string' && raw.codeVerifier) out.codeVerifier = raw.codeVerifier.slice(0, 256)
  const expiresAt = parseTimestamp(raw.expiresAt)
  if (expiresAt !== undefined) out.expiresAt = expiresAt
  if (typeof raw.userId === 'string' && raw.userId) out.userId = raw.userId.slice(0, 120)
  if (typeof raw.userName === 'string' && raw.userName) out.userName = raw.userName.slice(0, 120)
  // 本机 CodeArts secretStorage 把 DPoP JWK 存成 JSON 字符串；同时兼容对象与字符串。
  const privJwk = parseJwk(raw.dpopPrivateJwk ?? raw.dpopKeyPair?.privateKey)
  const pubJwk = parseJwk(raw.dpopPublicJwk ?? raw.dpopKeyPair?.publicKey)
  if (privJwk) out.dpopPrivateJwk = privJwk
  if (pubJwk) out.dpopPublicJwk = pubJwk
  return out
}

async function dpapiUnprotectBase64(base64Bytes) {
  if (process.platform !== 'win32') throw new Error('仅 Windows 支持 DPAPI 解密本机 CodeArts 凭据')
  const script = [
    'Add-Type -AssemblyName System.Security',
    `$raw = [Convert]::FromBase64String('${base64Bytes}')`,
    '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($plain))',
  ].join('; ')
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 8000 })
  return Buffer.from(stdout.trim(), 'base64')
}

async function readLocalCodeArtsSession() {
  if (process.platform !== 'win32') return null
  const appData = process.env.APPDATA
  if (!appData) return null
  const dir = join(appData, 'codearts')
  const localStatePath = join(dir, 'Local State')
  const encPath = join(dir, 'secretStorage', `${sha256Hex('authSession:cn-north-4')}.enc`)
  if (!existsSync(localStatePath) || !existsSync(encPath)) return null

  const localState = JSON.parse(readFileSync(localStatePath, 'utf8'))
  const encKeyB64 = localState?.os_crypt?.encrypted_key
  if (typeof encKeyB64 !== 'string' || !encKeyB64) return null
  const encKeyBuf = Buffer.from(encKeyB64, 'base64')
  if (encKeyBuf.subarray(0, 5).toString('utf8') !== 'DPAPI') return null
  const aesKey = await dpapiUnprotectBase64(encKeyBuf.subarray(5).toString('base64'))

  const encText = readFileSync(encPath, 'utf8').trim()
  const payload = Buffer.from(encText, 'base64')
  if (payload.subarray(0, 3).toString('utf8') !== 'v10') return null
  const iv = payload.subarray(3, 15)
  const tag = payload.subarray(payload.length - 16)
  const ciphertext = payload.subarray(15, payload.length - 16)
  const decipher = createDecipheriv('aes-256-gcm', aesKey, iv)
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  const parsed = JSON.parse(plaintext)
  const s = parsed?.session
  if (!s) return null
  const cred = sanitizeCodeArtsCredential({
    accessKey: s.accessKey,
    secretKey: s.secretKey,
    securityToken: s.securityToken,
    refreshToken: s.refreshToken,
    expiresAt: s.expiresAt,
    clientId: s.clientId || CLIENT_ID,
    userId: s.userId,
    userName: s.userName,
    codeVerifier: parsed?.loginContext?.pkcePair?.codeVerifier,
    dpopPrivateJwk: parsed?.loginContext?.dpopKeyPair?.privateKey,
    dpopPublicJwk: parsed?.loginContext?.dpopKeyPair?.publicKey,
  })
  if (!cred) return null
  return {
    credential: cred,
    uid: cred.userId || '',
    name: cred.userName || (cred.userId ? `CodeArts (${cred.userId.slice(0, 6)})` : 'CodeArts 本机账号'),
  }
}

async function refreshCodeArtsToken(fetchImpl, cred, signal) {
  if (!cred.refreshToken || !cred.codeVerifier || !cred.dpopPrivateJwk || !cred.dpopPublicJwk) return null
  const dpop = createDpopJwt({ method: 'POST', url: STS_TOKEN_URL, privateJwk: cred.dpopPrivateJwk, publicJwk: cred.dpopPublicJwk })
  const form = new URLSearchParams({
    client_id: cred.clientId || CLIENT_ID,
    code_verifier: cred.codeVerifier,
    grant_type: 'refresh_token',
    refresh_token: cred.refreshToken,
  })
  const res = await fetchImpl(STS_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', DPoP: dpop, 'User-Agent': CHROME_UA },
    body: form.toString(),
    redirect: 'error',
    signal,
  })
  if (!res.ok) return null
  const json = await res.json().catch(() => null)
  const c = json?.credentials
  if (!c?.access_key_id || !c?.secret_access_key || !c?.security_token) return null
  return sanitizeCodeArtsCredential({
    ...cred,
    accessKey: c.access_key_id,
    secretKey: c.secret_access_key,
    securityToken: c.security_token,
    expiresAt: c.expiration ? Date.parse(c.expiration) : Date.now() + 55 * 60_000,
    refreshToken: json.refresh_token || cred.refreshToken,
  })
}

// 按账号单飞刷新：华为云 refresh_token 是一次性轮换，并发刷新会让先到的轮换把后到的作废。
const refreshInFlight = new Map()

function callerUserName(identity, fallback = '') {
  if (typeof identity?.principal_urn === 'string' && identity.principal_urn) {
    const tail = identity.principal_urn.slice(identity.principal_urn.lastIndexOf(':') + 1)
    const name = tail.includes('/') ? tail.slice(tail.indexOf('/') + 1) : tail
    if (name) return name
  }
  return identity?.user_name || identity?.userName || fallback
}

async function ensureFreshCredential(handle, signal, { force = false } = {}) {
  const cred = await handle.getCredential()
  if (!cred) return null
  const needsRefresh = force || (Number.isFinite(cred.expiresAt) && cred.expiresAt - Date.now() < 5 * 60_000)
  if (!needsRefresh) return cred

  const lockKey = handle.entry?.id || cred.userId || 'default'
  if (refreshInFlight.has(lockKey)) {
    const shared = await refreshInFlight.get(lockKey).catch(() => null)
    return shared || cred
  }

  const job = (async () => {
    const latest = await handle.getCredential()
    if (!latest) return null
    if (!force && Number.isFinite(latest.expiresAt) && latest.expiresAt - Date.now() >= 5 * 60_000) return latest

    // 1. 先尝试用当前账号持有的 refreshToken + PKCE + DPoP 刷新
    if (latest.refreshToken) {
      const refreshed = await refreshCodeArtsToken(handle.fetch, latest, signal).catch(() => null)
      if (refreshed) {
        await handle.saveCredential(refreshed, latest)
        return refreshed
      }
    }

    // 2. 本机导入账号自愈：旧版导入缺失 DPoP 密钥，或本机桌面端轮换了 refreshToken 时，
    // 重新读取本机 secretStorage（仅同账号才采纳）。
    if (handle.entry?.source === 'local') {
      const localFound = await readLocalCodeArtsSession().catch(() => null)
      const localCred = localFound?.credential
      const sameUser = localCred && (!latest.userId || !localCred.userId || localCred.userId === latest.userId)
      if (sameUser) {
        if (Number.isFinite(localCred.expiresAt) && localCred.expiresAt - Date.now() >= 5 * 60_000) {
          await handle.saveCredential(localCred, latest)
          return localCred
        }
        if (localCred.refreshToken) {
          const refreshed = await refreshCodeArtsToken(handle.fetch, localCred, signal).catch(() => null)
          if (refreshed) {
            await handle.saveCredential(refreshed, latest)
            return refreshed
          }
        }
      }
    }
    return latest
  })()

  refreshInFlight.set(lockKey, job)
  try {
    return (await job) || cred
  } finally {
    if (refreshInFlight.get(lockKey) === job) refreshInFlight.delete(lockKey)
  }
}

async function signedFetchJson(fetchImpl, cred, { method = 'GET', url, headers = {}, body, signal, timeoutMs = 10_000, observe }) {
  const bodyStr = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body))
  const signedHeaders = signHuaweiRequest({
    method,
    url,
    headers: {
      'X-Language': 'zh-cn',
      'x-snap-traceid': randomBytes(8).toString('hex'),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: bodyStr,
    accessKey: cred.accessKey,
    secretKey: cred.secretKey,
    securityToken: cred.securityToken,
  })
  const deadline = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
  // 错误分级（2026-12-13 修真实缺陷）：旧实现对**任何** HTTP 非 2xx 一律
  // observe('response-unconfirmed') 后 throw，调用方 .catch(()=>null) 吞掉，
  // 400/401/403 的明确拒绝被伪装成「结果不明」→ pending 永不重放，永远卡住。
  // 现在：
  // - 传输中断（无 response）→ observe('no-response')，err.transmission = true；
  // - 5xx / 408 → 结果可能已产生，observe('response-unconfirmed')；
  // - 其余 4xx → **不 observe**（请求被明确拒绝，副作用未发生），读取正文供
  //   调用方分类（err.status / err.body），由调用方决定 failed / ineligible。
  let res
  try {
    res = await fetchImpl(url, {
      method,
      headers: signedHeaders,
      ...(body !== undefined ? { body: bodyStr } : {}),
      signal: combined,
      redirect: 'error',
    })
  } catch (err) {
    if (observe && !combined.aborted) observe('no-response')
    if (err && typeof err === 'object') err.transmission = true
    throw err
  }
  if (!res.ok) {
    if (res.status >= 500 || res.status === 408) observe?.('response-unconfirmed')
    const text = await res.text().catch(() => '')
    let parsed = null
    try { parsed = JSON.parse(text) } catch { /* 网关可能回 HTML */ }
    const err = new Error(`HTTP ${res.status}`)
    err.status = res.status
    err.body = parsed
    throw err
  }
  // 2xx 但业务码未确认前，结果仍属「已收到回包待核实」。
  observe?.('response-unconfirmed')
  return res.json()
}

// 已结算 = CONFIRMED/CONSUMED，或没有状态但带 claimed 布尔位。
// ⚠️ **`status: 'CLAIMED'` 一律不算已结算**，哪怕同时 `claimed: true`：那是
// 「已提交、等结算」，当成 done 会写入整日 .confirmed，把同批仍可领的其它活动
// 一起锁死（Astra 2026-12-13 发现的真实漏领路径）。
function codeArtsDailyClaimed(item) {
  const status = String(item?.status ?? '').toUpperCase()
  if (status === 'CLAIMED') return false
  if (status === 'CONFIRMED' || status === 'CONSUMED') return true
  return status === '' && item?.claimed === true
}

// 「今日已领」的业务拒绝（2026-12-13 活体实测）：无幂等键 claim 对已领账号回
// HTTP 200 + code 40001「尚未到达权益刷新时间，暂时无法领取」。这是**当日已领**
// 的正常表达（权益每日 00:00 刷新），不是故障，更不是可重试的失败。
const CODEARTS_ALREADY_CLAIMED_CLAIM = /尚未到达权益刷新时间|今日已领|已领取/

/**
 * claim/confirm 回执里的 benefit 是否属于今天（北京日）。
 * claimedAt 缺席时按今天处理（上游正常新发放常不带该字段；只有**明确给出
 * 旧日期**才判旧笔 —— 2026-12-13 活体实测幂等重放会回旧业务日的 benefit）。
 */
function codeArtsBenefitToday(benefit, now = Date.now()) {
  const raw = benefit?.claimedAt ?? benefit?.claimed_at ?? benefit?.createdAt ?? benefit?.created_at
  if (raw === undefined || raw === null) return true
  const ms = typeof raw === 'number' ? (raw < 1e12 ? raw * 1000 : raw) : Date.parse(String(raw))
  if (!Number.isFinite(ms)) return true
  const day = t => new Date(t + 8 * 3_600_000).toISOString().slice(0, 10)
  return day(ms) === day(now)
}

// 业务包判定：上游约定 code 缺省或为 0/200 视为成功，其余已定义 code 一律按拒绝处理（对齐 magpie 的 code!==0）。
function codeArtsBizOk(json) {
  return json != null && typeof json === 'object' && !Array.isArray(json)
    && (json.code == null || ['0', '200'].includes(String(json.code)))
}

// 每日领取类活动：只认已知类型；带标题时要求含签到/每日字样。USER_LOGIN 也用于一次性登录礼，
// 标题含「登录」不代表每日活动，不能误领。
const CODEARTS_DAILY_TYPES = new Set(['USER_LOGIN', 'daily_claim', 'DAILY_CLAIM'])
const CODEARTS_DAILY_TITLE = /签到|每日/
const CODEARTS_INELIGIBLE_CLAIM = /需要先通过触发接口激活|未参与|未报名|无资格/

function codeArtsIsDailyReward(item) {
  if (!CODEARTS_DAILY_TYPES.has(String(item?.type ?? ''))) return false
  const title = String(item?.title ?? item?.name ?? '')
  return !title || CODEARTS_DAILY_TITLE.test(title)
}

function codeArtsDeliveryItems(delivery) {
  if (Array.isArray(delivery?.data?.items)) return delivery.data.items
  if (Array.isArray(delivery?.items)) return delivery.items
  if (Array.isArray(delivery?.data)) return delivery.data
  if (Array.isArray(delivery?.campaigns)) return delivery.campaigns
  return null
}

async function codeArtsFetchDelivery(handle, cred, ch, signal) {
  const delivery = await signedFetchJson(handle.fetch, cred, {
    url: `${SNAP_ORIGIN}/v1/ops/delivery?channel=${ch}`,
    headers: { 'Agent-Type': 'PromptCenter' },
    signal,
  })
  if (!codeArtsBizOk(delivery)) return null
  return codeArtsDeliveryItems(delivery)
}

// 收集两个通道里全部每日领取类活动（首个出现的通道保留原 channel，同 campaignId 去重）。
// 返回 { items, listed }：listed 表示成功读取到数组形态的通道数，0 表示所有通道查询均失败。
async function codeArtsDailyItems(handle, cred, signal) {
  const items = []
  const seenIds = new Set()
  let listed = 0
  // IDE 优先（2026-12-13 对齐社区四个实现）：同活动在两通道都下发时，
  // 旧实现 DESKTOP 占先会让 claim/confirm 走非 IDE 参数形态（confirm 传
  // userBenefitId），与上游实测可行的 IDE + campaignId 分叉。
  for (const ch of ['IDE', 'DESKTOP']) {
    try {
      const list = await codeArtsFetchDelivery(handle, cred, ch, signal)
      if (!list) continue
      listed++
      for (const item of list) {
        if (!codeArtsIsDailyReward(item)) continue
        const key = String(item?.campaignId ?? item?.id ?? '')
        if (key && seenIds.has(key)) continue
        if (key) seenIds.add(key)
        items.push({ item, ch })
      }
    } catch {}
  }
  return { items, listed }
}

// 领取/确认结果存疑时重查同 campaignId 的活动状态，区分「已提交成功」与「确实失败」，避免重复提交领取请求。
async function codeArtsFindDailyItem(handle, cred, signal, campaignId) {
  const key = String(campaignId)
  for (const ch of ['IDE', 'DESKTOP']) {
    try {
      const items = await codeArtsFetchDelivery(handle, cred, ch, signal)
      const found = items?.find(it => String(it?.campaignId ?? it?.id ?? '') === key)
      if (found) return found
    } catch {}
  }
  return null
}

async function codeArtsPostOps(handle, cred, path, body, signal, observe) {
  // 返回 { json } 成功 / { error } 失败：不再把 4xx 拒绝吞成 null（null 会让
  // 调用方只能记 pending）。error.status / error.body 供调用方分类；
  // 传输中断与 5xx 已由 signedFetchJson 的 observe 标记结果不明。
  try {
    const json = await signedFetchJson(handle.fetch, cred, {
      method: 'POST',
      url: `${SNAP_ORIGIN}${path}`,
      headers: { 'Agent-Type': 'PromptCenter' },
      body,
      signal,
      observe,
    })
    return { json }
  } catch (error) {
    return { error }
  }
}

// ops 失败的分类：明确拒绝（4xx 且非 408）→ 'rejected'（可记 failed/ineligible，
// 副作用未发生）；传输中断 / 5xx / 408 → 'uncertain'（结果不明，保持 pending）。
// 401 / APIG.0602（STS 过期）单独标 'auth'，调用方可强刷凭据后重试一次。
//
// ⚠️ **顺序不能反**：先把「结果不明」判掉，再看鉴权码。网关可能把鉴权错误
// 包在 5xx 正文里返回（`error_code: APIHUB.0602` 之类），若先判 auth 就会
// 强刷凭据后**重发一个可能已执行的领取**（副作用重复）。5xx/408/无状态码
// 一律 uncertain，宁可按待核实收敛，也不重放。
function codeArtsOpsFailure(error) {
  const status = Number(error?.status)
  const bizCode = String(error?.body?.error_code ?? error?.body?.code ?? '')
  const definite = Number.isFinite(status) && status >= 400 && status < 500 && status !== 408
  if (!definite) return 'uncertain'
  if (status === 401 || bizCode.startsWith('APIG.0602') || bizCode.startsWith('STS5.')) return 'auth'
  return 'rejected'
}

/**
 * confirm 的结算回执是否就是**本次 claim 的那一笔**。
 *
 * 三条判据都要过（Astra 2026-12-13 实测的三种误报）：
 * 1. confirm 自身日期属于今天（显式旧日的回执一律不算本次）；
 * 2. confirm 的状态不是 `CLAIMED`（显式未结算就是没结算）；
 * 3. 两侧 id 归一后相等（`id ?? userBenefitId`），任一侧都没有 id 时**不放行**
 *    —— 旧实现「任一侧缺 id 就直接放行」，今日 claim + 旧日 confirm 会被误报 +100。
 */
function codeArtsConfirmSettledThis(settled, benefit) {
  if (settled == null) return false
  if (typeof settled !== 'object' || Array.isArray(settled)) return false
  if (String(settled.status ?? '').toUpperCase() === 'CLAIMED') return false
  if (!codeArtsBenefitToday(settled)) return false
  const mine = benefit?.id ?? benefit?.userBenefitId
  const theirs = settled.id ?? settled.userBenefitId
  if (mine != null && theirs != null) return String(mine) === String(theirs)
  // 两侧都没有 benefit id 时退一步用 campaignId 核对（活动 id 是稳定的），
  // 仍然要求两侧都已知 —— 不知道是哪一笔就不认。
  const myCampaign = benefit?.campaignId
  const theirCampaign = settled.campaignId
  if (myCampaign != null && theirCampaign != null) return String(myCampaign) === String(theirCampaign)
  return false
}

/**
 * ops 结果是否属于「上游明确拒绝」（可记确定失败、允许手动重试）。
 * 两种形态都算：传输层 4xx（非 408），或 HTTP 200 但业务码非 0 —— 后者同样是
 * 上游对该次操作的明确否定，旧实现只认前者，会把 200+业务拒绝一直挂在 pending。
 */
function codeArtsOpsRejected(result) {
  if (!result) return false
  if (result.error) {
    const kind = codeArtsOpsFailure(result.error)
    // `auth` 说明强刷后仍被拒：凭据失效，请求确定没有执行 —— 与 4xx 拒绝同属
    // 「确定失败」，继续挂 pending 只会让账号卡死（旧实现如此）。
    return kind === 'rejected' || kind === 'auth'
  }
  // 只有**对象形态且带显式失败码**才算业务拒绝；HTTP 200 回数组/空正文是
  // 坏信封 → 结果不明（否则 `[]` 会被记成可重试失败）。
  const json = result.json
  if (json == null || typeof json !== 'object' || Array.isArray(json)) return false
  return !codeArtsBizOk(json)
}

// 拒绝正文里的资格性文案（未参与/未报名/无资格/活动未开始或已结束）。
const codeArtsRejectionMessage = error =>
  String(error?.body?.message ?? error?.body?.msg ?? error?.body?.error_msg ?? '')

function parseRatio(value) {
  const match = typeof value === 'string' && /^(?:[x×]\s*)?(\d+(?:\.\d+)?)(?:\s*[x×])?$/i.exec(value.trim())
  const ratio = match ? Number(match[1]) : value
  return Number.isFinite(ratio) && ratio >= 0 ? Math.max(0, ratio) : null
}

function quotaNumber(value) {
  const n = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : value
  return Number.isFinite(n) && n >= 0 ? n : null
}

const CODEARTS_PACKAGE_METRICS = {
  basic: 'usageBasicPackageCredit',
  ondemand: 'usageOnDemandPackageCredit',
  bonus: 'usageBonusPackageCredit',
}
const CODEARTS_MONTHLY_METRICS = new Set(['usageTotalPackageCredit', 'usageBasicPackageCredit'])

function codeArtsExpiry(value) {
  const raw = quotaNumber(value)
  if (raw !== null && raw > 0) {
    const ms = raw < 1e12 ? raw * 1000 : raw
    return Number.isFinite(ms) && ms <= 8.64e15 ? new Date(ms).toISOString() : undefined
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
  }
  return undefined
}

// 与社区「获取明细」同源：套餐/按需包和活动赠送分别按批读取 expiredTime/expireAt。
// 任一路失败都不阻塞总额；全部失败时返回 undefined，调用方不得编造到期时间。
async function codeArtsCreditBatches(handle, cred, signal) {
  const batches = []
  let reached = false
  const requests = [
    { pageNum: 1, pageSize: 100, sortField: 'created_time', sortOrder: 'desc', packageTypes: ['basic', 'ondemand'] },
    { pageNum: 1, pageSize: 100, packageTypes: ['bonus'] },
  ]
  await Promise.all(requests.map(async query => {
    try {
      const result = await signedFetchJson(handle.fetch, cred, {
        method: 'POST', url: `${SNAP_ORIGIN}/snap-manager/v1/package/credit/page`,
        headers: { 'Agent-Type': 'PromptCenter' }, body: query, signal,
      })
      const list = result?.data?.list
      if (!Array.isArray(list)) return
      reached = true
      for (const row of list) {
        const metric = CODEARTS_PACKAGE_METRICS[row?.packageType]
        const amount = quotaNumber(row?.creditAmount)
        const expiresAt = codeArtsExpiry(row?.expiredTime)
        if (!metric || amount === null || !expiresAt) continue
        batches.push({ metric, left: Math.max(0, amount - (quotaNumber(row?.creditUsed) ?? 0)), expiresAt })
      }
    } catch {}
  }))
  try {
    const overview = await signedFetchJson(handle.fetch, cred, {
      url: `${SNAP_ORIGIN}/v1/ops/credit/overview`, headers: { 'Agent-Type': 'PromptCenter' }, signal,
    })
    const campaigns = overview?.data?.items
    if (Array.isArray(campaigns)) {
      reached = true
      for (const campaign of campaigns) {
        const left = (quotaNumber(campaign?.totalClaimed) ?? 0) - (quotaNumber(campaign?.totalConsumed) ?? 0) - (quotaNumber(campaign?.totalExpired) ?? 0)
        if (left <= 0 || campaign?.campaignId === undefined || campaign.campaignId === null) continue
        try {
          const page = await signedFetchJson(handle.fetch, cred, {
            url: `${SNAP_ORIGIN}/v1/ops/credit/campaign/${encodeURIComponent(campaign.campaignId)}?pageNum=1&pageSize=100`,
            headers: { 'Agent-Type': 'PromptCenter' }, signal,
          })
          for (const row of Array.isArray(page?.data?.benefits) ? page.data.benefits : []) {
            const amount = quotaNumber(row?.claimedAmount)
            const expiresAt = codeArtsExpiry(row?.expireAt)
            if (amount === null || !expiresAt) continue
            batches.push({ metric: CODEARTS_PACKAGE_METRICS.bonus,
              left: Math.max(0, amount - (quotaNumber(row?.consumedAmount) ?? 0) - (quotaNumber(row?.expiredAmount) ?? 0)), expiresAt })
          }
        } catch {}
      }
    }
  } catch {}
  return reached ? batches : undefined
}

function codeArtsSoonestExpiry(batches, metric, now) {
  const live = (batches ?? []).filter(row => row.metric === metric && row.left > 0 && Date.parse(row.expiresAt) > now)
  return live.length ? live.map(row => row.expiresAt).sort()[0] : undefined
}

function codeArtsModelRates(credit) {
  const items = Array.isArray(credit) ? credit : [credit]
  // 缺档时无法判断全时段倍率，尤其不能把某一档的 0 当作全时段免费。
  if (!items.length) return {}
  let min = Infinity
  let max = 0
  const before = parseRatio(items[0]?.before_display_ratio)
  let consistentBefore = before !== null
  for (const item of items) {
    const rate = parseRatio(item?.ratio_display)
    if (rate === null) return {}
    min = Math.min(min, rate)
    max = Math.max(max, rate)
    consistentBefore &&= parseRatio(item?.before_display_ratio) === before
  }
  if (min !== max) return { rateRange: [min, max] }
  return { rate: min, ...(consistentBefore ? { rateWas: before } : {}) }
}

// 合并相邻同角色消息，保留 CodeArts 请求的 user/assistant 交替约定。
export function mergeConsecutiveTurns(messages) {
  if (!Array.isArray(messages)) return messages
  const out = []
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    const prev = out[out.length - 1]
    if (prev && prev.role === msg.role && (msg.role === 'user' || msg.role === 'assistant') && !prev.tool_calls && !msg.tool_calls) {
      if (typeof prev.content === 'string' && typeof msg.content === 'string') {
        prev.content = `${prev.content}\n\n${msg.content}`
        continue
      }
    }
    out.push({ ...msg })
  }
  return out
}

const CODEARTS_STRENGTHS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

export function applyCodeArtsThinkingVariants(rows, variants) {
  const entries = new Map(Object.entries(objectOrEmpty(variants)).map(([id, value]) => [id.toLowerCase(), value]))
  return rows.map(row => {
    const variant = entries.get(row.id.toLowerCase()) ?? entries.get(row.name.toLowerCase())
    const strengths = Array.isArray(variant?.strengths) ? variant.strengths : []
    const efforts = [...new Set(strengths.map(level => level === 'none' ? 'off' : level).filter(level => CODEARTS_STRENGTHS.has(level)))]
    const defaultEffort = variant?.default_strength === 'none' ? 'off' : variant?.default_strength
    return {
      ...row, efforts,
      defaultEffort: efforts.includes(defaultEffort) ? defaultEffort : undefined,
      ...(strengths.includes('none') ? { meta: { ...row.meta, offEffortWire: 'none' } } : {}),
    }
  })
}

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function catalogOutput(model) {
  for (const value of [model.max_tokens, model.output_context_window]) {
    const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value
    if (Number.isSafeInteger(n) && n > 0) return n
  }
  return null
}

// CodeArts 0.2.9 的 flattenBuiltinModels / channelOf。倍率不决定调用哪个权益渠道。
function channelOf(row) {
  const type = row?.meta?.maasType
  return type === 'education' || type === 'benefit' ? type : ''
}

async function channelModels(handle, credential, channel, signal) {
  const get = url => signedFetchJson(handle.fetch, credential, {
    url, headers: { 'Content-Type': 'application/json' }, signal,
  })
  const config = await get(`${SNAP_ORIGIN}/v1/${channel}-gateway-config`)
  if ((config?.enabled ?? config?.result?.enabled) !== true) return []
  signal?.throwIfAborted()
  const query = channel === 'education' ? '?channel=education' : ''
  const data = await get(`${OPENGW_ORIGIN}/api/v1/gateway/config${query}`)
  if (data?.error_code !== '0000' || !Array.isArray(data.result?.models)) return []
  return data.result.models.filter(model => model && typeof model === 'object').map(model => ({
    ...model, model_id: model.model_id || model.modelId || model.id,
    is_free_benefit: true, maas_type: channel,
  }))
}

export function parseCodeArtsBuiltinModels(json) {
  const list = Array.isArray(json?.builtinModels) ? json.builtinModels : Array.isArray(json?.data?.builtinModels) ? json.data.builtinModels : []
  const hidden = new Set(['Qwen3-VL-235B', 'maas-glm-4.7'])
  const out = []
  for (const m of list) {
    const id = typeof m?.model_id === 'string' ? m.model_id.trim() : typeof m?.model_name === 'string' ? m.model_name.trim() : ''
    if (!id || hidden.has(id) || m.display_enabled === false || m.model_type === 'third') continue
    const rawName = typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim()
      : typeof m.model_name === 'string' && m.model_name.trim() ? m.model_name.trim() : id
    const rates = codeArtsModelRates(m.credit)
    out.push({
      id,
      name: rawName,
      context: Number(m.context_window ?? m.input_context_window ?? m.input_length) || 200_000,
      output: catalogOutput(m),
      attachment: m.supports_images === true,
      efforts: [],
      free: m.is_free_benefit === true || rates.rate === 0,
      ...rates,
      protocol: 'openai-completions',
      meta: { maasType: m.maas_type === 'education' ? 'education' : m.is_free_benefit === true ? 'benefit' : '' },
    })
  }
  return out
}

function codeArtsCallbackDecision(method, rawUrl) {
  if (method !== 'GET') return { status: 405, headers: { Allow: 'GET', 'Content-Type': 'text/plain; charset=utf-8' }, body: 'Method not allowed' }
  let u
  try { u = new URL(rawUrl || '/', 'http://127.0.0.1') } catch { return { status: 500, body: 'Error' } }
  if (u.pathname !== '/oauth/callback') return { status: 404, body: 'Not found' }
  const oauthError = u.searchParams.get('error')
  if (oauthError) {
    const desc = u.searchParams.get('error_description') || oauthError
    return { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' },
      body: '<html><body><h3>CodeArts 登录失败，可关闭此页面。</h3></body></html>',
      error: new Error(`CodeArts 授权失败：${desc}`) }
  }
  const secret = u.searchParams.get('secret')
  const redirect = u.searchParams.get('redirect')
  if (secret) {
    let safeRedirect = ''
    if (redirect) {
      try {
        const parsed = new URL(redirect)
        if (parsed.protocol === 'https:') safeRedirect = parsed.href
      } catch {}
    }
    return safeRedirect
      ? { status: 307, headers: { Location: safeRedirect }, body: '', result: { kind: 'ticket', secret } }
      : { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' },
        body: '<html><body><h3>CodeArts 登录成功，可关闭此页面。</h3></body></html>', result: { kind: 'ticket', secret } }
  }
  const code = u.searchParams.get('code')
  if (code) return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' },
    body: '<html><body><h3>CodeArts 登录成功，可关闭此页面。</h3></body></html>', result: { kind: 'code', code } }
  return { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'Missing authorization code',
    error: new Error('CodeArts 授权回调缺少授权码') }
}

function listenCallbackServer(signal) {
  return new Promise((resolve, reject) => {
    const server = createServer()
    let settled = false
    let resolveResult
    let rejectResult
    const callbackPromise = new Promise((res, rej) => { resolveResult = res; rejectResult = rej })
    server.on('request', (req, res) => {
      try {
        const decision = codeArtsCallbackDecision(req.method, req.url)
        res.writeHead(decision.status, decision.headers ?? {})
        res.end(decision.body)
        if (!settled && decision.error) { settled = true; rejectResult(decision.error) }
        else if (!settled && decision.result) { settled = true; resolveResult(decision.result) }
      } catch {
        res.writeHead(500); res.end('Error')
      }
    })
    const onAbort = () => {
      if (!settled) { settled = true; rejectResult(new Error('登录已取消')) }
      server.close()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    // 华为云要求回调端口 >= 10000
    const tryPort = attempt => {
      if (attempt >= 20) return reject(new Error('无法绑定本地回调端口'))
      const port = 10000 + Math.floor(Math.random() * 45000)
      server.once('error', () => tryPort(attempt + 1))
      server.listen(port, '127.0.0.1', () => {
        resolve({
          port,
          callbackPromise,
          close() {
            signal?.removeEventListener('abort', onAbort)
            server.close()
          },
        })
      })
    }
    tryPort(0)
  })
}

async function exchangeTicket(fetchImpl, ticketId, secret, signal) {
  const url = `${SNAP_ORIGIN}/snap-manager/v1/login/ticket?ticket_id=${encodeURIComponent(ticketId)}&secret=${encodeURIComponent(secret)}`
  for (let i = 0; i < 10; i += 1) {
    signal?.throwIfAborted()
    try {
      const res = await fetchImpl(url, {
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          'plugin-name': PLUGIN_NAME,
          'plugin-version': PLUGIN_VERSION,
          'User-Agent': CHROME_UA,
        },
        redirect: 'error',
        signal,
      })
      if (res.ok) {
        const data = await res.json().catch(() => null)
        const c = data?.credential
        if (c?.access && c?.secret && c?.securitytoken) {
          return sanitizeCodeArtsCredential({
            accessKey: c.access,
            secretKey: c.secret,
            securityToken: c.securitytoken,
            expiresAt: parseTimestamp(c.expires_at) ?? Date.now() + 55 * 60_000,
            clientId: CLIENT_ID,
            userId: data.user_id || '',
            userName: data.user_name || '',
          })
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, 2000)
      const onAbort = () => { clearTimeout(timer); reject(new Error('登录已取消')) }
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
  throw new Error('CodeArts Ticket 登录超时')
}

export const codeartsSpec = {
  id: 'codearts',
  title: 'CodeArts',
  protocol: 'openai-completions',
  baseUrl: INFER_BASE_URL,
  catalogCacheRevision: 'account-entitlements-v3',
  catalogUnion: true,
  acceptEmptyCatalog: true,
  catalogRouteKey: channelOf,
  // 权益路由不消耗普通积分；仅在本模型适用、当日 Token 窗口明确见底时避让。
  balanceForModel: (account, model) => channelOf(model) || model?.free ? null : account.balance,
  quotaStateForModel(account, model, now) {
    if (channelOf(model) !== 'benefit') return null
    const left = dailyTokenBalance(account, account.updatedAt, now)
    return left === 0 ? 'empty' : left > 0 ? 'ready' : null
  },
  restoreLegacyCatalog: row => ({ ...row, output: null, reasoning: false, efforts: [], defaultEffort: undefined }),
  authMethods: ['local', 'browser', 'credential'],
  credentialHint: '粘贴含 accessKey / secretKey / securityToken 的 JSON 凭据',
  checkinResetHour: 0,
  taskResetHour: 0,
  fallbackModels: CODEARTS_FALLBACK_MODELS,
  sanitizeCredential: sanitizeCodeArtsCredential,

  async importLocal({ fetch, signal }) {
    const found = await readLocalCodeArtsSession()
    if (!found) throw new Error('未检测到本机 CodeArts 登录态')
    let cred = found.credential
    let identity = null
    const expired = Number.isFinite(cred.expiresAt) && cred.expiresAt - Date.now() < 5 * 60_000
    if (!expired) {
      identity = await signedFetchJson(fetch, cred, { url: STS_CALLER_URL, signal }).catch(() => null)
    }
    if (!identity) {
      const refreshed = await refreshCodeArtsToken(fetch, cred, signal).catch(() => null)
      if (!refreshed) {
        throw new Error('本机 CodeArts 登录态已过期，请先在 CodeArts 客户端重新登录或改用浏览器登录')
      }
      cred = refreshed
      identity = await signedFetchJson(fetch, cred, { url: STS_CALLER_URL, signal }).catch(() => null)
    }
    const uid = identity?.principal_id || cred.userId || found.uid
    const name = callerUserName(identity, cred.userName || found.name)
    return {
      credential: { ...cred, ...(uid ? { userId: uid } : {}), ...(name ? { userName: name } : {}) },
      uid,
      name,
    }
  },

  async loginWithBrowser({ fetch, signal, onUrl }) {
    // 对齐官方 CodeArts 0.2.9：codeVerifier 为 128 位 hex，ticketId 为 64 位 hex。
    const codeVerifier = randomBytes(64).toString('hex')
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
    const ticketId = randomBytes(32).toString('hex')
    const { publicJwk, privateJwk } = generateDpopKeyPair()
    const callback = await listenCallbackServer(signal)
    let timeoutHandle
    try {
      const redirectUri = `http://127.0.0.1:${callback.port}/oauth/callback`
      const params = new URLSearchParams({
        theme: '2',
        locale: 'zh-cn',
        uri_scheme: CLIENT_ID,
        client_id: CLIENT_ID,
        port: String(callback.port),
        code_challenge: codeChallenge,
        code_challenge_method: 'SHA-256',
        ticket_id: ticketId,
        'plugin-name': PLUGIN_NAME,
        'plugin-version': PLUGIN_VERSION,
      })
      const authUrl = `${PORTAL_AUTHORIZE_URL}?${params}`
      onUrl?.(authUrl)
      signal?.throwIfAborted()
      // 回环回调由本地 HTTP 服务器接收，不依赖这个自动打开：手机无 xdg-open 时静默，
      // 用户可点设置页的登录链接（宿主用系统浏览器打开）完成授权后跳回 127.0.0.1。
      try { openSystemBrowser(authUrl) } catch { /* 由客户端登录链接兜底 */ }
      const timeout = new Promise((_, rej) => {
        timeoutHandle = setTimeout(() => rej(new Error('登录超时')), 5 * 60_000)
        timeoutHandle.unref?.()
      })
      const cb = await Promise.race([callback.callbackPromise, timeout])
      let credential
      if (cb.kind === 'ticket') {
        credential = await exchangeTicket(fetch, ticketId, cb.secret, signal)
      } else {
        const dpop = createDpopJwt({ method: 'POST', url: STS_TOKEN_URL, privateJwk, publicJwk })
        const form = new URLSearchParams({
          client_id: CLIENT_ID,
          code: cb.code,
          code_verifier: codeVerifier,
          grant_type: 'authorization_code',
          redirect_uri: redirectUri,
        })
        const res = await fetch(STS_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', DPoP: dpop, 'User-Agent': CHROME_UA },
          body: form.toString(),
          redirect: 'error',
          signal,
        })
        if (!res.ok) throw new Error('CodeArts 凭据交换失败')
        const json = await res.json()
        const c = json?.credentials
        credential = sanitizeCodeArtsCredential({
          accessKey: c?.access_key_id,
          secretKey: c?.secret_access_key,
          securityToken: c?.security_token,
          expiresAt: c?.expiration ? Date.parse(c.expiration) : Date.now() + 55 * 60_000,
          refreshToken: json?.refresh_token,
          clientId: CLIENT_ID,
          codeVerifier,
          dpopPrivateJwk: privateJwk,
          dpopPublicJwk: publicJwk,
        })
      }
      if (!credential) throw new Error('CodeArts 凭据无效')
      const identity = await signedFetchJson(fetch, credential, { url: STS_CALLER_URL, signal }).catch(() => null)
      credential.userId = identity?.principal_id || credential.userId || ''
      credential.userName = callerUserName(identity, credential.userName || '')
      return {
        credential,
        uid: credential.userId,
        name: credential.userName || 'CodeArts 账号',
      }
    } finally {
      clearTimeout(timeoutHandle)
      callback.close()
    }
  },

  async parseCredential(raw, { fetch, signal }) {
    let parsed
    try { parsed = JSON.parse(raw) } catch { throw new Error('请粘贴有效的 JSON 凭据') }
    const credential = sanitizeCodeArtsCredential(parsed)
    if (!credential) throw new Error('缺少 accessKey / secretKey / securityToken')
    const identity = await signedFetchJson(fetch, credential, { url: STS_CALLER_URL, signal })
    return {
      credential: { ...credential, userId: identity?.principal_id || credential.userId, userName: identity?.user_name || credential.userName },
      uid: identity?.principal_id || credential.userId || '',
      name: identity?.user_name || credential.userName || 'CodeArts 账号',
    }
  },

  async fetchModels(handle, { signal }) {
    const cred = await ensureFreshCredential(handle, signal)
    if (!cred) return null
    const [builtin, benefit, education] = await Promise.all([
      signedFetchJson(handle.fetch, cred, {
        url: `${SNAP_ORIGIN}/v1/model/builtin`,
        headers: { 'Agent-Type': 'PromptCenter' },
        signal,
      }).catch(() => null),
      channelModels(handle, cred, 'benefit', signal).catch(() => []),
      channelModels(handle, cred, 'education', signal).catch(() => []),
    ])
    signal?.throwIfAborted()
    // 权益目录先入表，普通目录只补缺席 ID：同名模型必须保留权益行，出站才不会按普通计费。
    const rowsById = new Map()
    for (const row of [
      ...parseCodeArtsBuiltinModels({ builtinModels: [...benefit, ...education] }),
      ...parseCodeArtsBuiltinModels(builtin),
    ]) {
      if (!rowsById.has(row.id)) rowsById.set(row.id, row)
    }
    const rows = [...rowsById.values()]
    // 明确返回空目录时撤回旧权益。目录不可读时保留缓存。
    if (!rows.length) return Array.isArray(builtin?.builtinModels) || Array.isArray(builtin?.data?.builtinModels) ? [] : null
    const variants = await signedFetchJson(handle.fetch, cred, {
      method: 'POST', url: `${SNAP_ORIGIN}/v1/model/thinking-variants`,
      headers: { 'Agent-Type': 'PromptCenter' }, signal,
      body: { model_names: rows.map(row => row.id) },
    }).catch(() => null)
    return applyCodeArtsThinkingVariants(rows, variants?.variants)
  },

  async fetchUsage(handle, { signal }) {
    const cred = await ensureFreshCredential(handle, signal)
    if (!cred) return { signedIn: false, error: 'credential_error' }
    const [stats, freeBal, batches] = await Promise.all([
      signedFetchJson(handle.fetch, cred, {
        url: `${SNAP_ORIGIN}/snap-manager/v1/statistics/plugin`,
        headers: { 'Agent-Type': 'PromptCenter' },
        signal,
      }),
      signedFetchJson(handle.fetch, cred, {
        url: `${OPENGW_ORIGIN}/api/v1/user/tokens/balance?channel=benefit`,
        signal,
      }).catch(() => null),
      codeArtsCreditBatches(handle, cred, signal),
    ])
    const pkg = stats?.package ?? {}
    const metrics = Array.isArray(stats?.metrics) ? stats.metrics : []
    const windows = []
    let totalRemain = null
    const now = Date.now()
    const soonestBonusOrOnDemand = ['usageOnDemandPackageCredit', 'usageBonusPackageCredit']
      .map(metric => codeArtsSoonestExpiry(batches, metric, now)).filter(Boolean).sort()[0]
    for (const m of metrics) {
      if (!m || m.show === false) continue
      const limit = quotaNumber(m.package_credit_amount)
      const remain = quotaNumber(m.package_credit_remain)
      const used = quotaNumber(m.package_credit_used)
      if (m.name === 'usageTotalPackageCredit' && remain !== null) totalRemain = remain
      if (limit > 0 && (remain !== null || used !== null)) {
        const labelMap = {
          usageTotalPackageCredit: '总积分包',
          usageBasicPackageCredit: '基础积分包',
          usageOnDemandPackageCredit: '按需积分包',
          usageBonusPackageCredit: '赠送积分包',
        }
        const consumed = used ?? Math.max(0, limit - remain)
        const expiresAt = m.name === 'usageTotalPackageCredit' ? soonestBonusOrOnDemand
          : codeArtsSoonestExpiry(batches, m.name, now)
        windows.push({
          name: labelMap[m.name] || m.name,
          balance: remain,
          limit,
          amount: consumed,
          used: consumed >= limit ? 100 : Math.min(99.9, Math.round((consumed / limit) * 1000) / 10),
          unit: '积分',
          ...(CODEARTS_MONTHLY_METRICS.has(m.name) && typeof stats?.end_date === 'string' ? { resetsAt: stats.end_date } : {}),
          ...(expiresAt ? { expiresAt } : {}),
        })
      }
    }
    const freeResult = freeBal?.result
    const tokenLimit = quotaNumber(freeResult?.daily_token_limit)
    const usedTokens = quotaNumber(freeResult?.daily_tokens_used)
    if (tokenLimit > 0 && usedTokens !== null) {
      windows.push({
        name: '免费日额度',
        quotaRole: 'primary', period: 'day',
        // 上游不逐窗下发到期时间；免费日额度按 UTC+8 自然日重置，按重置口径推导失效时刻。
        expiresAt: new Date(nextChinaMidnight(Date.now())).toISOString(),
        balance: Math.max(0, tokenLimit - usedTokens),
        limit: tokenLimit,
        amount: usedTokens,
        used: usedTokens >= tokenLimit ? 100 : Math.min(99.9, Math.round((usedTokens / tokenLimit) * 1000) / 10),
        unit: 'Tokens',
      })
    }
    return {
      signedIn: true,
      uid: cred.userId || '',
      plan: typeof pkg.package_name_cn === 'string' ? pkg.package_name_cn : '',
      balance: totalRemain,
      unit: '积分',
      windows,
      updatedAt: Date.now(),
    }
  },

  async checkin(handle, { signal }) {
    // let：401/STS 过期时强刷一次后重赋值（postOps 内），claim/confirm 共用新凭据。
    let cred = await ensureFreshCredential(handle, signal)
    if (!cred) return { outcome: 'ineligible', unsubmitted: true }
    const day = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, '')
    const dayKey = createHash('sha256').update(`${day}:${cred.userId || handle.entry?.id || ''}`).digest('hex').slice(0, 24)
    // 1. 触发每日登录事件上报
    await signedFetchJson(handle.fetch, cred, {
      method: 'POST',
      url: `${SNAP_ORIGIN}/v1/ops/events/trigger`,
      headers: { 'Agent-Type': 'PromptCenter' },
      body: { triggerEvent: 'user.login', channel: 'DESKTOP', idempotentKey: `login-${dayKey}` },
      signal,
    }).catch(() => {})

    // 2. 汇总双通道全部每日领取类活动并逐个处理（旧实现只取首个同类活动，会漏领其余活动）。
    const { items: campaigns, listed } = await codeArtsDailyItems(handle, cred, signal)
    signal?.throwIfAborted()
    if (!campaigns.length) return { outcome: listed > 0 ? 'inactive' : 'failed', unsubmitted: true }

    let claimed = 0
    let creditSum = 0
    let doneCount = 0
    const pendingReasons = new Set()
    let failedCount = 0
    let submitted = false
    // 401/STS 过期只强刷一次并重试当前 ops（幂等：claim 带幂等键、confirm 可重发）。
    let authRetried = false
    const postOps = async (path, body, observe) => {
      let result = await codeArtsPostOps(handle, cred, path, body, signal, observe)
      if (!result.error && result.json != null) return result
      if (result.error && codeArtsOpsFailure(result.error) === 'auth' && !authRetried) {
        authRetried = true
        const refreshed = await ensureFreshCredential(handle, signal, { force: true })
        if (refreshed) {
          cred = refreshed
          result = await codeArtsPostOps(handle, cred, path, body, signal, observe)
        }
      }
      return result
    }
    for (const { item, ch } of campaigns) {
      const campaignId = item?.campaignId ?? item?.id
      // 显式 `status: 'CLAIMED'`（已提交未结算）优先于 `claimed: true` 布尔位：
      // 与 `checkinStatus` 的 settling 判定同源，先尝试补 confirm 推进结算。
      if (String(item?.status ?? '').toUpperCase() === 'CLAIMED') {
        // 已领取待确认：不重发 claim，只尝试补发一次 confirm 推进结算。
        const existingBenefitId = item?.userBenefitId ?? item?.benefitRecordId
        if (campaignId || existingBenefitId != null) {
          // confirm 一律优先 campaignId（社区四实现同口径）；只有缺 campaignId
          // 才回落 userBenefitId。旧实现按通道分叉是 12-08 后持续 pending 的疑点。
          const confirmRes = await postOps('/v1/ops/confirm',
            campaignId ? { campaignId } : { userBenefitId: existingBenefitId })
          if (codeArtsBizOk(confirmRes.json)) {
            // ⚠️ confirm 结算的是该活动**最早未确认**的 benefit，不一定是今天的
            //（2026-12-13 活体实测：confirm 回执 claimedAt=11-25 旧账）。只有
            // 回执明确属于今天才计本次领取；旧账结算按已领处理，不冒报新积分。
            // 与 claim 路径同一核对：回执必须属于今天、不是显式未结算状态、
            // 且（已知两侧 id 时）不是别的笔；否则按已领处理，不冒报新积分。
            const settled = confirmRes.json?.data
            if (codeArtsConfirmSettledThis(settled, { id: existingBenefitId, userBenefitId: existingBenefitId, campaignId })) {
              claimed++
              creditSum += Number(settled?.totalAmount ?? settled?.benefitAmount ?? item?.benefitAmount ?? item?.creditAmount) || 0
            } else {
              doneCount++
            }
            continue
          }
          const seenItem = campaignId ? await codeArtsFindDailyItem(handle, cred, signal, campaignId) : null
          if (codeArtsDailyClaimed(seenItem) && String(seenItem?.status ?? '').toUpperCase() !== 'CLAIMED') {
            claimed++
            creditSum += Number(item?.benefitAmount ?? item?.creditAmount) || 0
            continue
          }
          // confirm 被明确拒绝（4xx 或 200+业务拒绝）且重查仍未结算：claim 已提交过，
          // 结算推进失败是确定事实，记 failed 让手动可重试；只有结果不明才 pending。
          if (codeArtsOpsRejected(confirmRes)) { failedCount++; continue }
        }
        pendingReasons.add('response-unconfirmed')
        continue
      }
      // 已结算（claimed 布尔位或 CONFIRMED/CONSUMED）且不是 CLAIMED：今日已领。
      if (codeArtsDailyClaimed(item)) { doneCount++; continue }
      if (item?.claimable !== true) continue
      if (!campaignId) { failedCount++; continue }
      submitted = true
      let claimReason
      const claimRes = await postOps('/v1/ops/claim',
        ch === 'IDE'
          ? { campaignId, channel: 'IDE', idempotentKey: `claim_${campaignId}_${dayKey}` }
          : { campaignId, idempotentKey: `claim_${campaignId}_${dayKey}`, channel: 'DESKTOP', ...(item.benefitId ? { benefitId: item.benefitId } : {}) },
        reason => { claimReason = reason })
      if (!codeArtsBizOk(claimRes.json)) {
        // 领取响应存疑（传输失败或业务拒绝）：先重查是否已在别处入账，绝不直接重发领取请求。
        const seenItem = await codeArtsFindDailyItem(handle, cred, signal, campaignId)
        if (codeArtsDailyClaimed(seenItem)) { doneCount++; continue }
        const rejectionText = claimRes.error ? codeArtsRejectionMessage(claimRes.error)
          : String(claimRes.json?.message ?? claimRes.json?.msg ?? '')
        // 「尚未到达权益刷新时间」= 今日已领（权益每日 00:00 刷新，2026-12-13
        // 活体实测 code 40001）。按已领处理，不是失败，也不诱导重试。
        // 文本判据只对**确定拒绝**生效：5xx 正文里夹带「无资格」属于结果不明，
        // 按文本归成 ineligible 会诱导重试一个可能已执行过的领取。
        const definiteRejection = codeArtsOpsRejected(claimRes)
        if (definiteRejection && CODEARTS_ALREADY_CLAIMED_CLAIM.test(rejectionText)) { doneCount++; continue }
        if (definiteRejection && CODEARTS_INELIGIBLE_CLAIM.test(rejectionText)) continue
        // 明确拒绝（4xx 非 408 / 业务非 0 码）：副作用未发生或已被上游否定，
        // 记确定失败（可手动重试），不再伪装成 pending 卡死整个账号。
        if (codeArtsOpsRejected(claimRes)) {
          failedCount++
          continue
        }
        pendingReasons.add(claimReason ?? 'response-unconfirmed')
        continue
      }
      const benefit = claimRes.json?.data && typeof claimRes.json.data === 'object' && !Array.isArray(claimRes.json.data) ? claimRes.json.data : {}
      const userBenefitId = benefit.id ?? benefit.userBenefitId
      // 幂等重放可能返回**旧业务日**的 benefit（2026-12-13 活体实测：今日键重放
      // 回昨日笔）。只有 claimedAt 属于今天才计本次领取；旧笔按已领处理。
      const benefitIsToday = codeArtsBenefitToday(benefit)
      const benefitSettled = codeArtsDailyClaimed(benefit)
      let settledThisBenefit = true
      if (userBenefitId != null && !benefitSettled) {
        const confirmRes = await postOps('/v1/ops/confirm', campaignId ? { campaignId } : { userBenefitId })
        // confirm 按 campaignId 结算的是该活动**最早未确认**的 benefit，可能是一笔
        // 旧账（2026-12-13 活体实测）。只认「本次 benefit 已结算」这一条证据。
        const settled = confirmRes.json?.data
        settledThisBenefit = codeArtsBizOk(confirmRes.json) && codeArtsConfirmSettledThis(settled, benefit)
        // confirm 回 200 但不带可核对的数据（data 缺席）：用一次只读回查定性，
        // 不能凭「没字段」把已结算的领取记成待核实。
        if (codeArtsBizOk(confirmRes.json) && settled == null) {
          const seenAfterConfirm = await codeArtsFindDailyItem(handle, cred, signal, campaignId)
          settledThisBenefit = codeArtsDailyClaimed(seenAfterConfirm)
        }
        if (!codeArtsBizOk(confirmRes.json)) {
          // 领取已提交但确认失败：重查结算状态；已确认入账记已领，未确认记 pending 待下轮核实，不重复 claim。
          const seenItem = await codeArtsFindDailyItem(handle, cred, signal, campaignId)
          if (codeArtsDailyClaimed(seenItem) && String(seenItem?.status ?? '').toUpperCase() !== 'CLAIMED') {
            if (benefitIsToday) {
              claimed++
              creditSum += Number(benefit.benefitAmount ?? benefit.amount ?? benefit.creditAmount ?? benefit.totalAmount ?? item.benefitAmount) || 0
            } else {
              doneCount++
            }
          } else if (codeArtsOpsRejected(confirmRes)) {
            // claim 已成功、confirm 被明确拒绝且未结算：确定失败，手动可重试（重跑会走 CLAIMED 补 confirm 分支）。
            failedCount++
          } else {
            pendingReasons.add('response-unconfirmed')
          }
          continue
        }
      }
      // 上游明确「无 benefit id」（id === null）才免 confirm 直接计成功；
      // id 缺席（undefined）≠ null：旧实现 undefined !== null 恒真，把正常
      // 成功也拖进重查/pending（2026-12-13 修）。缺席时重查一次定性。
      //
      // ⚠️ 只有**本次真的发过 confirm** 时才核对「结算的是不是这笔」：
      // confirm 按 campaignId 结算的是该活动最早未确认的 benefit，可能是一笔旧账。
      if (userBenefitId != null && !benefitSettled && (!benefitIsToday || !settledThisBenefit)) {
        pendingReasons.add('response-unconfirmed')
        continue
      }
      if (!benefitSettled && userBenefitId == null && benefit.id !== null) {
        const seenItem = await codeArtsFindDailyItem(handle, cred, signal, campaignId)
        if (codeArtsDailyClaimed(seenItem)) doneCount++
        // 回查仍是 CLAIMED（已提交未结算）：结果不明，记 pending 等只读核实收敛，
        // 不能记失败（旧实现如此，会让实际已提交的领取被当成失败重试）。
        else if (String(seenItem?.status ?? '').toUpperCase() === 'CLAIMED') pendingReasons.add('response-unconfirmed')
        else if (seenItem) failedCount++
        else pendingReasons.add('response-unconfirmed')
        continue
      }
      if (benefitIsToday) {
        claimed++
        creditSum += Number(benefit.benefitAmount ?? benefit.amount ?? benefit.creditAmount ?? benefit.totalAmount ?? item.benefitAmount) || 0
      } else {
        // 旧业务日的幂等重放：今天没有新发放，如实按已领处理。
        doneCount++
      }
    }
    // 未确认优先于任何已完成项，避免把部分结算当成整批成功。
    if (pendingReasons.size > 0) {
      // 不用一个活动的回包代表其他活动：不同原因并存时显示通用待确认。
      const [pendingReason] = pendingReasons
      return { outcome: 'pending', ...(pendingReasons.size === 1 && pendingReason ? { pendingReason } : {}) }
    }
    if (failedCount > 0) return { outcome: 'failed' }
    if (claimed > 0) return { outcome: 'claimed', credit: creditSum > 0 ? creditSum : null }
    if (doneCount > 0) return { outcome: 'already-claimed' }
    return { outcome: 'ineligible', ...(!submitted ? { unsubmitted: true } : {}) }
  },

  // 只读签到状态：不触发事件、不领取、不确认，只按活动列表的结算证据给结论。
  // 'done' 仅当上游证实已入账（claimed 标记或 CONFIRMED/CONSUMED）；CLAIMED 表示已提交未结算。
  async checkinStatus(handle, { signal }) {
    const cred = await ensureFreshCredential(handle, signal)
    if (!cred) return { outcome: 'failed' }
    const { items: campaigns, listed } = await codeArtsDailyItems(handle, cred, signal)
    signal?.throwIfAborted()
    // 只有两路都读成功才据空列表判断没有活动。只读查询失败不能证明签到未提交。
    if (!campaigns.length) return { outcome: listed === 2 ? 'inactive' : 'failed' }
    let doneCount = 0
    let pendingCount = 0
    let unclaimedCount = 0
    let failedCount = 0
    let creditSum = 0
    for (const { item } of campaigns) {
      const status = String(item?.status ?? '').toUpperCase()
      // 明确的未结算状态优先于「已领取」布尔位。
      if (status === 'CLAIMED') {
        pendingCount++
        continue
      }
      if (codeArtsDailyClaimed(item)) {
        doneCount++
        creditSum += Number(item?.benefitAmount) || 0
        continue
      }
      if (item?.claimable === true) {
        if (item?.campaignId ?? item?.id) unclaimedCount++
        else failedCount++
      }
    }
    // 证据分级：已入账（done）/ 已提交未结算（settling）是终态级证据，优先于
    // 「可领未领」与失败读数；只有拿不到任何确认证据时才报读取失败或 failed，
    // 不拿部分失败掩盖已证实的入账结果，也不拿入账掩盖真正失败的项目。
    if (pendingCount > 0) return { outcome: 'settling' }
    // ⚠️ 仍有可领活动时**不能报 done**：`done` 会让调度器写账号整日 `.confirmed`，
    // 之后自动与手动都短路，那个活动的当日额度整天漏领（Astra 发现）。
    if (unclaimedCount > 0) {
      return failedCount > 0 || listed !== 2 ? { outcome: 'failed' } : { outcome: 'not-claimed' }
    }
    if (doneCount > 0) return { outcome: 'done', credit: creditSum > 0 ? creditSum : null }
    return { outcome: 'failed' }
  },

  async createTransport(handle) {
    const initialCred = await ensureFreshCredential(handle)
    if (!initialCred) throw new Error('CodeArts 凭据缺失')
    return {
      async fetch(input, init, { row, request, onRetryableStreamFailure } = {}) {
        const isReq = typeof Request !== 'undefined' && input instanceof Request
        const url = new URL(isReq ? input.url : input)
        const signal = init?.signal ?? (isReq ? input.signal : undefined)
        if (url.origin !== SNAP_ORIGIN || url.pathname !== INFER_CHAT_PATH) {
          throw new Error('CodeArts 请求地址无效')
        }
        let body = init?.body
        body ??= isReq ? await input.clone().text() : undefined
        let toolNames = null
        let chatBody = null
        let thinkingInjected = false
        if (typeof body === 'string') {
          try {
            const parsed = JSON.parse(body)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              // 1. 合并相邻同角色文本消息
              if (Array.isArray(parsed.messages)) parsed.messages = mergeConsecutiveTurns(parsed.messages)
              // 长工具名确定性截断为别名（含历史调用与 tool_choice），响应再还原回原名。
              toolNames = shortenCodeArtsToolNames(parsed)
              // CodeArts v2 网关 RANGE_VALIDATOR 限制输出上限为 65,536，超限夹取至协议硬上限。
              if (Number.isFinite(parsed.max_tokens) && parsed.max_tokens > OUTPUT_BUDGET_CAP) parsed.max_tokens = OUTPUT_BUDGET_CAP
              if (Number.isFinite(parsed.max_completion_tokens) && parsed.max_completion_tokens > OUTPUT_BUDGET_CAP) parsed.max_completion_tokens = OUTPUT_BUDGET_CAP
              // 大陆网关拒绝任何非空 stop（字符串也一样），直接省略。
              delete parsed.stop
              // 只使用官方目录给该模型下发的强度，保留实际档位差异。
              delete parsed.enable_thinking
              const selected = request?.reasoningEffort
              if (selected === 'off') {
                // reasoning_effort:none 仍会产生思考；关闭思考必须用网关自己的 disabled 开关。
                delete parsed.reasoning_effort
                thinkingInjected = parsed.thinking?.type !== 'disabled'
                parsed.thinking = { type: 'disabled' }
              } else if (row?.efforts?.includes(selected)) {
                parsed.reasoning_effort = selected
                delete parsed.thinking
              } else {
                delete parsed.reasoning_effort
                // 未选档位且目录明确可思考时，让思考内容进入 reasoning_content。
                if (row?.efforts?.length && parsed.thinking === undefined) {
                  parsed.thinking = { type: 'enabled' }
                  thinkingInjected = true
                }
              }
              // 5. 码道只对流式计费
              parsed.stream = true
              chatBody = parsed
              body = JSON.stringify(parsed)
            }
          } catch {}
        }
        const sessionId = codeArtsSessionId(request?.sessionId)
        const sessionHeaders = () => ({ 'x-snap-traceid': randomBytes(8).toString('hex'), 'user-session-id': sessionId })
        let bodyBytes = Buffer.byteLength(typeof body === 'string' ? body : '')
        // 许可超时经此控制器真正 abort 上游请求与回复流，再由 track 的同一路径释放许可与心跳；
        // 绝不靠时间直接放行仍存活的流。
        const permitAbort = new AbortController()
        const liveSignal = signal ? AbortSignal.any([signal, permitAbort.signal]) : permitAbort.signal
        const sendWith = cred => {
          const extraHeaders = {
            'Content-Type': 'application/json',
            'Agent-Type': 'PromptCenter',
            'X-Language': 'zh-cn',
            ...sessionHeaders(),
            'x-ot-session-id': sessionId,
            ...(handle.entry?.deviceId ? { 'x-ot-client-id': handle.entry.deviceId } : {}),
            ...(channelOf(row) ? { maas_type: channelOf(row) } : {}),
          }
          const signedHeaders = signHuaweiRequest({
            method: 'POST',
            url: url.href,
            headers: extraHeaders,
            body: typeof body === 'string' ? body : '',
            accessKey: cred.accessKey,
            secretKey: cred.secretKey,
            securityToken: cred.securityToken,
          })
          return handle.fetch(url.href, { ...init, method: 'POST', headers: signedHeaders, body, signal: liveSignal, redirect: 'error' })
        }

        const scope = handle.transportScope ?? handle
        const accountId = handle.entry?.id
        let permit
        let lease
        let cred
        // 并发许可与会话心跳租约在流结束（完成 / 取消 / 异常）时一并释放，两者均幂等。
        const releaseAll = () => { permit?.(); return lease ? lease.release() : Promise.resolve() }
        try {
          cred = (await ensureFreshCredential(handle, signal)) || initialCred
          signal?.throwIfAborted()
          // 按账号三路并发闸：超出的请求在本地排队（可取消、有界），而不是发给上游再被拒。
          permit = await acquireCodeArtsStream(scope, accountId, signal, {
            onExpire: () => permitAbort.abort(new Error('CodeArts 并发许可持有超时，已中止请求')),
            ...(Number.isFinite(handle.permitHoldMs) ? { holdMs: handle.permitHoldMs } : {}),
          })
          liveSignal.throwIfAborted()
          lease = holdCodeArtsSession(scope, accountId, sessionId, status =>
            signedFetchJson(handle.fetch, cred, {
              method: 'PUT', url: `${SNAP_ORIGIN}/snap-manager/v1/chat-session/heartbeat?status=${status}`,
              headers: { ...sessionHeaders(), 'Agent-Type': 'PromptCenter', 'Content-Type': 'application/json' },
              timeoutMs: 2_500,
            }))
          const normalize = resp => trackCodeArtsResponse(resp, liveSignal, releaseAll, (response, streamSignal) =>
            normalizeCodeArtsStream(response, {
              model: request?.model ?? row?.id, signal: streamSignal, toolNames,
              onRetryableFailure: onRetryableStreamFailure,
            }))
          await lease.ready
          liveSignal.throwIfAborted()
          const response = await sendWith(cred)
          // 安全令牌过期时最多刷新一次，并沿用同一会话标识。
          if (response.status === 400 || response.status === 401) {
            const text = await response.clone().text().catch(() => '')
            // APIG 的签名大小限制与 InferHub 的请求体限制都可能伪装成 401/400。
            // 它们是最终 413，不续期、不重放，也不能把账号标记成鉴权失败。
            if (isBodyTooLarge(text, bodyBytes)) {
              void response.body?.cancel().catch(() => {})
              await releaseAll()
              return bodyTooLargeResponse(bodyBytes, text.includes('InferHub.001001005') ? 10 : 12)
            }
            if (isCodeArtsSessionCap(text)) {
              void response.body?.cancel().catch(() => {})
              await releaseAll()
              return sessionCapResponse()
            }
            if (response.status === 400 && thinkingInjected && /thinking/i.test(text)) {
              void response.body?.cancel().catch(() => {})
              thinkingInjected = false
              delete chatBody.thinking
              body = JSON.stringify(chatBody)
              bodyBytes = Buffer.byteLength(body)
              return await normalize(await sendWith(cred))
            }
            if (response.status === 401 || /APIG\.0602|security token has expired/i.test(text)) {
              const refreshed = await ensureFreshCredential(handle, signal, { force: true }).catch(() => null)
              if (refreshed && refreshed.securityToken !== cred.securityToken) {
                void response.body?.cancel().catch(() => {})
                cred = refreshed
                return await normalize(await sendWith(cred))
              }
            }
          }
          // 200 SSE 内嵌的上限错误由流归一化按业务错误处理（固定摘要）；此处不阻塞窥探首帧，
          // 以免上游静默思考时挂起响应、拖慢首字。HTTP 400 形态的上限已在上面转 429 换号。
          return await normalize(response)
        } catch (error) {
          await releaseAll()
          throw error
        }
      },
    }
  },
}
export default codeartsSpec
export const __testing = { codeArtsCallbackDecision, codeArtsIsDailyReward, codeArtsCreditBatches, codeArtsSoonestExpiry, isBodyTooLarge }
