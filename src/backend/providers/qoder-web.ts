// Qoder 中国版官方 WebSearch / WebFetch。请求体编码与 COSY 签名复用现有纯 JS 实现；
// 只走独立工具端点，不修改推理请求或私有宿主选择字段。
import type { AccountPool } from '../../../vendor/channel-pack/src/account-pool.js'
import type { QoderAuth } from '../../../vendor/channel-pack/src/qoder-auth.js'
import { isQoderExpired, isQoderRefreshable, type QoderCredential } from '../../../vendor/channel-pack/src/qoder.js'
import { QODER_CN } from '../../../vendor/channel-pack/src/qoder-product.js'
import { encodeInferBody } from '../../../vendor/channel-pack/src/qoder-request.js'
import { cosyHeaders, newCosySession } from '../../../vendor/channel-pack/src/qoder-cosy.js'
import { publicWebUrl } from '../../../lib/media-input.js'
import { isWebError, normalizeSearchSources, publicWebDescription, readWebJson, throwIfWebAborted, validateWebQuery, webError, webProviderId, withWebTimeout } from '../../../lib/web-provider-utils.js'

const SEARCH_PATH = '/algo/api/v1/webSearch/oneSearch?Encode=1'
const FETCH_PATH = '/algo/api/v1/webFetch?Encode=1'
const MAX_FETCH_CHARS = 20_000

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function businessError(payload: unknown): string | null {
  const row = record(payload)
  const code = row.errorCode ?? row.error_code
  if (code === undefined || code === null || code === 0 || code === '0' || code === '') return null
  return 'Qoder 网页服务拒绝了请求。'
}

export function createQoderWebProviders(options: {
  pool: AccountPool
  auth: QoderAuth
  isEnabled: (provider: string, capability: 'search' | 'fetch') => boolean
  fetchImpl?: typeof fetch
}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const base = QODER_CN.encryptedInferBase

  const assertEnabled = (capability: 'search' | 'fetch') => {
    if (!options.isEnabled(QODER_CN.id, capability)) {
      throw webError(`Qoder 中国版网页${capability === 'search' ? '搜索' : '获取'}未启用。`, 'WEB_DISABLED')
    }
  }

  const resolveCredential = async (capability: 'search' | 'fetch', signal?: AbortSignal): Promise<QoderCredential> => {
    throwIfWebAborted(signal)
    assertEnabled(capability)
    const excluded = new Set<string>()
    let lastError: Error | null = null
    for (;;) {
      assertEnabled(capability)
      const selected = await options.pool.getAvailableAccount(QODER_CN.id, '', excluded)
      throwIfWebAborted(signal)
      assertEnabled(capability)
      if (!selected) break
      excluded.add(selected.entry.id)
      let credential = selected.credential as unknown as QoderCredential
      if (!credential?.uid || !(credential.security_oauth_token || credential.access_token)) {
        lastError = webError('Qoder 中国版账号缺少网页工具所需身份。')
        continue
      }
      if (isQoderExpired(credential)) {
        if (!isQoderRefreshable(credential)) {
          lastError = webError('Qoder 中国版登录已失效，请重新授权。')
          continue
        }
        try {
          await options.auth.refreshAccountCredential(selected.entry.credentialRef, options.pool, selected.entry.id)
        } catch (error) {
          throwIfWebAborted(signal)
          assertEnabled(capability)
          if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.code === 'ETIMEDOUT') {
            throw webError('Qoder 中国版网页请求超时。', 'WEB_TIMEOUT', error)
          }
          lastError = webError('Qoder 中国版登录已失效，请重新授权。')
          continue
        }
        throwIfWebAborted(signal)
        assertEnabled(capability)
        const refreshed = await options.pool.resolveCredentialForAccount(selected.entry.id)
        throwIfWebAborted(signal)
        assertEnabled(capability)
        if (!refreshed) {
          lastError = webError('Qoder 中国版账号凭据已变化，请重试。')
          continue
        }
        credential = refreshed as unknown as QoderCredential
        if (!credential?.uid || !(credential.security_oauth_token || credential.access_token)) {
          lastError = webError('Qoder 中国版账号缺少网页工具所需身份。')
          continue
        }
      }
      throwIfWebAborted(signal)
      assertEnabled(capability)
      return credential
    }
    throw lastError ?? webError('Qoder 中国版没有可用的已登录账号。')
  }

  const post = async (path: string, inner: unknown, capability: 'search' | 'fetch', signal: AbortSignal) => {
    const credential = await resolveCredential(capability, signal)
    const session = newCosySession({
      uid: credential.uid!,
      securityOauthToken: credential.security_oauth_token || credential.access_token,
      refreshToken: credential.refresh_token,
    })
    const outer = { payload: JSON.stringify(inner), encodeVersion: '1' }
    const body = encodeInferBody(JSON.stringify(outer))
    const url = `${base}${path}`
    const headers = cosyHeaders(session, url, body, 'application/json')
    let response: Response
    throwIfWebAborted(signal)
    assertEnabled(capability)
    try {
      response = await fetchImpl(url, { method: 'POST', headers, body, redirect: 'error', signal })
    } catch (error) {
      throwIfWebAborted(signal)
      if (isWebError(error)) throw error
      throw webError('Qoder 中国版网页请求失败。', 'WEB_PROVIDER_ERROR', error)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw webError(`Qoder 中国版网页服务暂时不可用（HTTP ${response.status}）。`)
    }
    const payload = await readWebJson(response, undefined, signal)
    const failure = businessError(payload)
    if (failure) throw webError(failure)
    return payload
  }

  const hasReadyAccount = async () => {
    for (const entry of options.pool.listAccountsByProvider(QODER_CN.id)) {
      if (!entry.enabled) continue
      const credential = await options.pool.resolveCredentialForAccount(entry.id) as QoderCredential | undefined
      if (credential?.uid && (credential.security_oauth_token || credential.access_token)
        && (!isQoderExpired(credential) || isQoderRefreshable(credential))) return true
    }
    return false
  }

  const search = {
    id: webProviderId(QODER_CN.id, 'search'),
    title: 'Qoder 中国版 Web Search',
    description: publicWebDescription('使用 Qoder 中国版账号的官方网页搜索。', 'Official web search using the signed-in Qoder CN account.'),
    available() { return options.isEnabled(QODER_CN.id, 'search') },
    async ready() {
      return options.isEnabled(QODER_CN.id, 'search') && await hasReadyAccount()
    },
    async search(request: { query: string; maxResults?: number }, signal?: AbortSignal) {
      throwIfWebAborted(signal)
      if (!options.isEnabled(QODER_CN.id, 'search')) throw webError('Qoder 中国版网页搜索未启用。', 'WEB_DISABLED')
      const query = validateWebQuery(request)
      const maxResults = Number.isSafeInteger(request.maxResults) && request.maxResults! > 0 ? Math.min(request.maxResults!, 10) : 5
      return withWebTimeout(signal, 30_000, async timeout => {
        const payload = await post(SEARCH_PATH, {
          query,
          timeRange: 'NoLimit',
          contents: { mainText: false, markdownText: false, summary: false },
        }, 'search', timeout)
        const items = record(payload).pageItems
        const stats: { truncated?: boolean } = {}
        const sources = normalizeSearchSources(Array.isArray(items) ? items : [], maxResults, stats)
        return { sources, truncated: stats.truncated === true }
      })
    },
  }

  const fetchProvider = {
    id: webProviderId(QODER_CN.id, 'fetch'),
    title: 'Qoder 中国版 Web Fetch',
    description: publicWebDescription('使用 Qoder 中国版账号抓取公开网页正文。', 'Fetch public page text using the signed-in Qoder CN account.'),
    available() { return options.isEnabled(QODER_CN.id, 'fetch') },
    async ready() {
      return options.isEnabled(QODER_CN.id, 'fetch') && await hasReadyAccount()
    },
    async fetch(request: { url: string }, signal?: AbortSignal) {
      throwIfWebAborted(signal)
      if (!options.isEnabled(QODER_CN.id, 'fetch')) throw webError('Qoder 中国版网页获取未启用。', 'WEB_DISABLED')
      const url = publicWebUrl(typeof request?.url === 'string' ? request.url.trim() : '')
      if (!url) throw webError('只允许抓取公网 HTTP / HTTPS 地址。', 'WEB_BLOCKED_URL')
      return withWebTimeout(signal, 30_000, async timeout => {
        const payload = await post(FETCH_PATH, { url, maxAge: 0, timeout: 14_000, formats: ['markdown'] }, 'fetch', timeout)
        const results = record(payload).results
        const first = Array.isArray(results) ? record(results[0]) : {}
        const finalUrl = publicWebUrl(typeof first.finalUrl === 'string' && first.finalUrl ? first.finalUrl
          : typeof first.url === 'string' && first.url ? first.url : url)
        if (!finalUrl) throw webError('网页服务返回了不允许的最终地址。', 'WEB_BLOCKED_URL')
        const statusCode = typeof first.statusCode === 'number' && Number.isFinite(first.statusCode)
          ? Math.max(100, Math.min(599, Math.round(first.statusCode))) : 200
        const markdown = typeof first.markdown === 'string' ? first.markdown : ''
        const text = typeof first.text === 'string' ? first.text : ''
        const html = typeof first.html === 'string' && first.html
          ? first.html : typeof first.rawHtml === 'string' ? first.rawHtml : ''
        const content = markdown || text || html
        if (!content && statusCode >= 200 && statusCode < 300) throw webError('网页服务未返回可读取正文。')
        const emptyTextField = !html && (typeof first.markdown === 'string' || typeof first.text === 'string')
        const kind: 'text' | 'html' = markdown || text || emptyTextField ? 'text' : 'html'
        return {
          url: finalUrl,
          statusCode,
          body: { kind, content: content.slice(0, MAX_FETCH_CHARS) },
          truncated: content.length > MAX_FETCH_CHARS,
        }
      })
    },
  }

  return [search, fetchProvider]
}
