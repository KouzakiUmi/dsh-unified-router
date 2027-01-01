// 阿里云百炼 ACS3 签名、CLI Token 缓存与控制台用量网关工具。
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { apiQuotaAmount as amount, apiQuotaWindow as windowOf } from '../apikey-quota-projection.js'
import { parseCstTimeMs } from './shared.js'

const BAILIAN_USAGE_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage'
export const BAILIAN_CONSOLE_PAGE = 'https://bailian.console.aliyun.com/cn-beijing?tab=plan'
const BAILIAN_GATEWAY_URL = `https://bailian-cs.console.aliyun.com/data/api.json?action=BroadScopeAspnGateway&product=sfm_bailian&api=${encodeURIComponent(BAILIAN_USAGE_API)}`
const BAILIAN_CLI_TOKEN_URL = 'https://modelstudio.cn-beijing.aliyuncs.com/modelstudio/cli/generateAccessToken'
// RAM 子账号读个人版 Token Plan 用量需要的完整授权（阿里云 Token Plan 文档 / 官方 bl CLI 同口径）：
// ① 换 CLI token 需 modelstudio:GenerateCLIAccessToken（Token Plan 只读策略不含）；
// ② 读用量网关需 AliyunTokenPlanReadOnlyAccess + AliyunBSSReadOnlyAccess + Model Studio 账号管理页授权。
const BAILIAN_RAM_HINT = 'RAM 子账号读个人版 Token Plan 需主账号授予：① modelstudio:GenerateCLIAccessToken（可用 AliyunBailianFullAccess，或自定义策略单授此动作；AliyunTokenPlanReadOnlyAccess 等只读策略不含）；② AliyunTokenPlanReadOnlyAccess + AliyunBSSReadOnlyAccess 系统策略；③ Model Studio（百炼）控制台「账号管理」页给该 RAM 用户 Administrator 或 Subscribe Plan 权限。或直接用主账号 AccessKey。'

/** 用量网关 params：CLI token 与 Cookie 两条路都必须带 cornerstoneParam，否则网关回 Bad Request。 */
function bailianUsageParams() {
  return JSON.stringify({
    Api: BAILIAN_USAGE_API,
    V: '1.0',
    Data: {
      cornerstoneParam: {
        feURL: `${BAILIAN_CONSOLE_PAGE}#/efm/subscription/token-plan/personal`,
        protocol: 'V2',
        console: 'ONE_CONSOLE',
        productCode: 'p_efm',
        switchUserType: 3,
        domain: 'bailian.console.aliyun.com',
        consoleSite: 'BAILIAN_ALIYUN',
        userNickName: '',
        userPrincipalName: '',
      },
    },
  })
}

/** 网关 NotAuthorised（第②层授权缺失）：重签无益，带完整授权指引抛出，保存路径透给用户。 */
function bailianNotAuthorisedError(errCode) {
  const err = new Error(BAILIAN_RAM_HINT)
  err.expired = true
  err.userMessage = `百炼控制台拒绝（${errCode}）：${BAILIAN_RAM_HINT}`
  return err
}
const BAILIAN_CLI_GATEWAY_URL = `https://bailian-cs.console.aliyun.com/cli/api.json?action=BroadScopeAspnGateway&product=sfm_bailian&api=${encodeURIComponent(BAILIAN_USAGE_API)}`
const MAX_BAILIAN_CLI_TOKENS = 64
const bailianCliTokenCache = new Map()

/**
 * 解析阿里云 AccessKey 凭据（支持 `AccessKeyId:AccessKeySecret` 或 JSON 对象）。
 * 与 Cookie 区分：Cookie 一定含 `=` 且不以 `LTAI` 开头，或经显式 JSON 指定。
 */
export function parseAliyunAccessKey(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text) return null
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text)
      const id = String(parsed?.accessKeyId ?? parsed?.AccessKeyId ?? '').trim()
      const secret = String(parsed?.accessKeySecret ?? parsed?.AccessKeySecret ?? '').trim()
      if (id && secret && !/\s/.test(id) && !/\s/.test(secret)) return { id, secret }
    } catch { return null }
    return null
  }
  const colon = text.indexOf(':')
  if (colon <= 0 || text.includes(';')) return null
  const id = text.slice(0, colon).trim()
  const secret = text.slice(colon + 1).trim()
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(id) || !secret || /\s/.test(secret) || secret.length > 256) return null
  return { id, secret }
}

/** 阿里云 OpenAPI V3 签名（ACS3-HMAC-SHA256），零外部依赖。 */
export function signAliyunAcs3({ accessKeyId, accessKeySecret, method = 'POST', url, action, version, body = '', now = new Date(), nonce = randomUUID() }) {
  const parsed = new URL(url)
  const payloadHash = createHash('sha256').update(body, 'utf8').digest('hex')
  const date = now.toISOString().replace(/\.\d{3}Z$/, 'Z')
  const canonicalHeaders = {
    host: parsed.host,
    'x-acs-action': action,
    'x-acs-content-sha256': payloadHash,
    'x-acs-date': date,
    'x-acs-signature-nonce': nonce,
    'x-acs-version': version,
  }
  const signedNames = Object.keys(canonicalHeaders).sort()
  const headerLines = signedNames.map(name => `${name}:${canonicalHeaders[name]}\n`).join('')
  const signedHeaders = signedNames.join(';')
  const queryPairs = [...parsed.searchParams.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')
  const canonicalRequest = [method.toUpperCase(), parsed.pathname || '/', queryPairs, headerLines, signedHeaders, payloadHash].join('\n')
  const hashedCanonical = createHash('sha256').update(canonicalRequest, 'utf8').digest('hex')
  const stringToSign = `ACS3-HMAC-SHA256\n${hashedCanonical}`
  const signature = createHmac('sha256', accessKeySecret).update(stringToSign, 'utf8').digest('hex')
  return {
    ...canonicalHeaders,
    accept: 'application/json',
    'content-type': 'application/json',
    authorization: `ACS3-HMAC-SHA256 Credential=${accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`,
  }
}

/**
 * 把阿里云 mint 拒绝映射成可读中文原因（只输出预定义文案与错误码枚举，不回显原始正文/密钥）。
 * `.expired=true` 让额度读取按过期处理；`.userMessage` 让手动保存把真实原因透给用户。
 */
function bailianAkError(error) {
  const code = String(error?.upstreamCode ?? '')
  const messages = {
    'InvalidAccessKeyId.NotFound': 'AccessKey 不存在或已禁用，请检查 AccessKeyId。',
    'InvalidAccessKeyId': 'AccessKey 无效，请检查 AccessKeyId。',
    'SignatureDoesNotMatch': 'AccessKeySecret 不正确（签名不匹配），请检查 Secret。',
    'NoPermission': `该 AccessKey 缺少 modelstudio:GenerateCLIAccessToken 权限。${BAILIAN_RAM_HINT}`,
    'Forbidden': `该 AccessKey 被拒绝访问。${BAILIAN_RAM_HINT}`,
    'Forbidden.RAM': `该 AccessKey 被 RAM 策略拒绝。${BAILIAN_RAM_HINT}`,
  }
  const userMessage = messages[code] ?? (code ? `阿里云拒绝该 AccessKey（${code}），请检查凭据与 RAM 授权。` : '')
  const err = new Error(userMessage || 'bailian_ak_invalid')
  err.expired = true
  if (userMessage) err.userMessage = userMessage
  return err
}

async function mintBailianCliToken(ak, fetchJson, signal, { force = false } = {}) {
  const cacheKey = createHash('sha256').update(`${ak.id}:${ak.secret}`).digest('hex').slice(0, 16)
  const cached = !force ? bailianCliTokenCache.get(cacheKey) : null
  if (cached && cached.expiresAt > Date.now()) return cached.token
  const body = '{}'
  const headers = signAliyunAcs3({
    accessKeyId: ak.id,
    accessKeySecret: ak.secret,
    method: 'POST',
    url: BAILIAN_CLI_TOKEN_URL,
    action: 'GenerateCLIAccessToken',
    version: '2026-02-10',
    body,
  })
  let json
  try {
    json = await fetchJson({ url: BAILIAN_CLI_TOKEN_URL, method: 'POST', headers, body }, signal)
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
    throw bailianAkError(error)
  }
  const token = json?.cliAccessToken ?? json?.data?.cliAccessToken ?? json?.Data?.cliAccessToken
  if (typeof token !== 'string' || !token.trim()) {
    throw bailianAkError({ upstreamCode: json?.Code ?? json?.code })
  }
  // 官方 token 有效期约 20 分钟；本地缓存 15 分钟，遇到 NotLogined 强制重签一次。
  const now = Date.now()
  for (const [k, entry] of bailianCliTokenCache) {
    if (!entry || entry.expiresAt <= now) bailianCliTokenCache.delete(k)
  }
  while (bailianCliTokenCache.size >= MAX_BAILIAN_CLI_TOKENS) {
    const oldest = bailianCliTokenCache.keys().next().value
    if (oldest === undefined) break
    bailianCliTokenCache.delete(oldest)
  }
  bailianCliTokenCache.set(cacheKey, { token: token.trim(), expiresAt: now + 15 * 60_000 })
  return token.trim()
}

async function fetchBailianCliGateway(ak, fetchJson, signal) {
  const invoke = async force => {
    const cliToken = await mintBailianCliToken(ak, fetchJson, signal, { force })
    const body = new URLSearchParams({
      product: 'sfm_bailian',
      action: 'BroadScopeAspnGateway',
      region: 'cn-beijing',
      params: bailianUsageParams(),
    }).toString()
    return fetchJson({
      url: BAILIAN_CLI_GATEWAY_URL,
      method: 'POST',
      headers: {
        authorization: `Bearer ${cliToken}`,
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        accept: 'application/json',
      },
      body,
    }, signal)
  }
  let json = await invoke(false)
  const errCodeOf = res => String(res?.data?.errorCode ?? res?.errorCode ?? '')
  const codeOf = res => String(res?.code ?? '')
  const needsRemint = res => codeOf(res) === '401' || codeOf(res) === '403' || /NotLogined|Login/i.test(errCodeOf(res))
  if (needsRemint(json)) json = await invoke(true)
  if (/NotAuthorised|NotAuthorized/i.test(errCodeOf(json))) throw bailianNotAuthorisedError(errCodeOf(json))
  const expired = codeOf(json) === '401' || codeOf(json) === '403' || /NotLogined|Unauth|Login/i.test(errCodeOf(json))
  return { expired, json }
}

export function bailianPercentWindow(id, rawPct, rawResetMs, now) {
  const pct = amount(rawPct)
  if (pct === null) return null
  const clamped = Math.min(1, Math.max(0, pct))
  const used = Math.round(clamped * 1000) / 10
  const remaining = Math.max(0, Math.round((1 - clamped) * 1000) / 10)
  const resetMs = parseCstTimeMs(rawResetMs)
  const resetInMs = resetMs !== null && resetMs > now ? Math.round(resetMs - now) : undefined
  return windowOf(id, used, 100, remaining, resetInMs)
}

/**
 * 读取百炼 Token Plan 个人版用量，支持两种凭据形态：
 * 1) 阿里云 AccessKey（`AccessKeyId:AccessKeySecret` / JSON）：走官方 `bl` CLI 同款
 *    ACS3-HMAC-SHA256 `GenerateCLIAccessToken` → `POST /cli/api.json`（全平台免浏览器、长期有效）；
 * 2) 控制台浏览器 Cookie：GET 控制台页提取 `SEC_TOKEN` → `POST /data/api.json`。
 * ⚠️ Cookie 模式 `cornerstoneParam` 绝不可硬编码某账号的 `switchAgent`。
 */
export async function fetchBailianConsoleGateway(session, fetchJson, signal) {
  const ak = parseAliyunAccessKey(session)
  if (ak) return fetchBailianCliGateway(ak, fetchJson, signal)
  const html = await fetchJson({
    url: BAILIAN_CONSOLE_PAGE,
    headers: { cookie: session, accept: 'text/html,application/xhtml+xml' },
    responseType: 'text',
    maxBytes: 1_048_576,
  }, signal)
  const secToken = typeof html === 'string' ? /\bSEC_TOKEN\s*:\s*"([^"]+)"/.exec(html)?.[1] : null
  if (!secToken) return { expired: true, json: null }
  const body = new URLSearchParams({
    product: 'sfm_bailian',
    action: 'BroadScopeAspnGateway',
    region: 'cn-beijing',
    sec_token: secToken,
    params: bailianUsageParams(),
  }).toString()
  const json = await fetchJson({
    url: BAILIAN_GATEWAY_URL,
    method: 'POST',
    headers: {
      cookie: session,
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      accept: 'application/json',
      origin: 'https://bailian.console.aliyun.com',
      referer: BAILIAN_CONSOLE_PAGE,
    },
    body,
  }, signal)
  const code = String(json?.code ?? '')
  const errCode = String(json?.data?.errorCode ?? '')
  if (/NotAuthorised|NotAuthorized/i.test(errCode)) throw bailianNotAuthorisedError(errCode)
  if (code === '401' || code === '403' || /NotLogined|Unauth|Login/i.test(errCode)) {
    return { expired: true, json }
  }
  return { expired: false, json }
}

/**
 * 解析百炼按量付费的凭据，支持官方三种接入域名里的两种：
 *
 * - **DashScope 共享域名**（`dashscope.aliyuncs.com`）：接受**任意工作空间**的 API Key，
 *   即最常见的裸 `sk-…` 形态。官方 Base URL 文档明确这是「按量付费」的合法入口
 *   （<https://help.aliyun.com/zh/model-studio/base-url>）。
 * - **业务空间专属域名**（`<workspace-id>.cn-beijing.maas.aliyuncs.com`）：需要
 *   `工作空间 ID:API Key` 形态（`llm-…:sk-…` 或 `ws-…:sk-…`），吞吐更高、带空间级隔离。
 *
 * ⚠️ 真实事故：旧实现**只**接受工作空间形态，于是正常的按量 `sk-…` Key 被本地校验
 * 直接挡掉，界面报「操作失败。」（校验提示又被通用 catch 吞了），用户反复重填也存不上。
 * 第三种「试用域名」（`trial.<region>.maas.aliyuncs.com`）不单独建模 —— 它由上游按
 * 账号类型路由，用 DashScope 域名即可覆盖。
 */
const BAILIAN_DASHSCOPE_ENDPOINT = 'https://dashscope.aliyuncs.com'
const BAILIAN_WORKSPACE_REF = /^((?:llm|ws)-[a-z0-9]{1,48}):(sk-[!-~]{1,4000})$/i
const BAILIAN_BARE_KEY = /^sk-[!-~]{1,4000}$/i

export function bailianWorkspaceConnection(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) throw new Error('请输入百炼 API Key（形如 sk-…），或「工作空间 ID:API Key」')
  const scoped = BAILIAN_WORKSPACE_REF.exec(text)
  if (scoped) {
    if (scoped[2].includes(':')) throw new Error('请输入百炼 API Key（形如 sk-…），或「工作空间 ID:API Key」')
    return { endpoint: 'https://' + scoped[1].toLowerCase() + '.cn-beijing.maas.aliyuncs.com', apiKey: scoped[2] }
  }
  // 裸 Key → DashScope 共享域名（官方「按量付费」入口，接受任意工作空间的 Key）。
  if (BAILIAN_BARE_KEY.test(text) && !text.includes(':')) {
    return { endpoint: BAILIAN_DASHSCOPE_ENDPOINT, apiKey: text }
  }
  throw new Error('请输入百炼 API Key（形如 sk-…），或「工作空间 ID:API Key」')
}

// 百炼的决策专用模型：官方明确只做结构化决策、不生成文本（`capabilities` 标 TG
