// Raccoon 托管 MCP 网页搜索。协议来自仓库内已有 vendor 实现，改为 UR 账号池解析凭据，
// 并通过 DSH 公共 ctx.web 注册；不接管宿主私有 searchProviderId。
import type { AccountPool } from '../../../vendor/channel-pack/src/account-pool.js'
import type { RaccoonAuth } from '../../../vendor/channel-pack/src/raccoon-auth.js'
import { isRaccoonExpired, isRaccoonRefreshable, type RaccoonCredential } from '../../../vendor/channel-pack/src/raccoon.js'
import { RACCOON } from '../../../vendor/channel-pack/src/raccoon-product.js'
import { normalizeSearchSources, publicWebDescription, readWebText, throwIfWebAborted, validateWebQuery, webError, webProviderId, withWebTimeout } from '../../../lib/web-provider-utils.js'

const SEARCH_URL = 'https://xiaohuanxiong.com/api/web/mcp/web_search/v1/mcp'
const PROTOCOL = '2024-11-05'
const MAX_BODY = 1024 * 1024

type McpEnvelope = Record<string, unknown>

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function parseMcpBody(raw: string): McpEnvelope[] {
  const out: McpEnvelope[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (!payload) continue
    try { out.push(record(JSON.parse(payload))) } catch {}
  }
  if (out.length) return out
  try { return [record(JSON.parse(raw))] } catch { return [] }
}

function envelopeOf(envelopes: McpEnvelope[]): McpEnvelope {
  return envelopes.find(entry => entry.method === undefined || entry.method === null) ?? envelopes[0] ?? {}
}

function raccoonHttpMessage(status: number): string {
  if (status === 401 || status === 403) return 'Raccoon 登录已失效，请重新授权。'
  if (status === 429) return 'Raccoon 搜索请求过于频繁，请稍后重试。'
  if (status >= 500) return 'Raccoon 搜索服务暂时不可用。'
  return 'Raccoon 搜索失败。'
}

async function mcpPost(options: {
  token: string
  body: unknown
  sessionId?: string
  signal: AbortSignal
  fetchImpl: typeof fetch
}): Promise<{ ok: boolean; status: number; sessionId: string; envelopes: McpEnvelope[]; message?: string }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${options.token}`,
  }
  if (options.sessionId) headers['mcp-session-id'] = options.sessionId
  let response: Response
  try {
    response = await options.fetchImpl(SEARCH_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(options.body),
      redirect: 'error',
      signal: options.signal,
    })
  } catch (error) {
    throwIfWebAborted(options.signal)
    throw webError('Raccoon 搜索请求失败。', 'WEB_PROVIDER_ERROR', error)
  }
  const sessionId = response.headers.get('mcp-session-id') ?? ''
  if (!response.ok) {
    try { await response.body?.cancel() } catch {}
    return { ok: false, status: response.status, sessionId, envelopes: [], message: raccoonHttpMessage(response.status) }
  }
  const raw = await readWebText(response, MAX_BODY, options.signal)
  const envelopes = parseMcpBody(raw)
  return { ok: true, status: response.status, sessionId, envelopes }
}

export function createRaccoonWebProvider(options: {
  pool: AccountPool
  auth: RaccoonAuth
  isEnabled: (provider: string, capability: 'search' | 'fetch') => boolean
  fetchImpl?: typeof fetch
}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const assertSearchEnabled = () => {
    if (!options.isEnabled(RACCOON.id, 'search')) throw webError('Raccoon 网页搜索未启用。', 'WEB_DISABLED')
  }
  const resolveCredential = async (signal?: AbortSignal): Promise<RaccoonCredential> => {
    throwIfWebAborted(signal)
    assertSearchEnabled()
    const excluded = new Set<string>()
    let lastError: Error | null = null
    for (;;) {
      assertSearchEnabled()
      const selected = await options.pool.getAvailableAccount(RACCOON.id, '', excluded)
      throwIfWebAborted(signal)
      assertSearchEnabled()
      if (!selected) break
      excluded.add(selected.entry.id)
      let credential = selected.credential as unknown as RaccoonCredential
      if (!credential?.access_token) {
        lastError = webError('Raccoon 登录已失效，请重新授权。')
        continue
      }
      if (isRaccoonExpired(credential)) {
        if (!isRaccoonRefreshable(credential)) {
          lastError = webError('Raccoon 登录已失效，请重新授权。')
          continue
        }
        try {
          await options.auth.refreshAccountCredential(selected.entry.credentialRef, options.pool, selected.entry.id)
        } catch (error) {
          throwIfWebAborted(signal)
          assertSearchEnabled()
          if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.code === 'ETIMEDOUT') {
            throw webError('Raccoon 搜索请求超时。', 'WEB_TIMEOUT', error)
          }
          lastError = webError('Raccoon 登录已失效，请重新授权。')
          continue
        }
        throwIfWebAborted(signal)
        assertSearchEnabled()
        const refreshed = await options.pool.resolveCredentialForAccount(selected.entry.id)
        throwIfWebAborted(signal)
        assertSearchEnabled()
        if (!refreshed) {
          lastError = webError('Raccoon 账号凭据已变化，请重试。')
          continue
        }
        credential = refreshed as unknown as RaccoonCredential
        if (!credential?.access_token) {
          lastError = webError('Raccoon 登录已失效，请重新授权。')
          continue
        }
      }
      throwIfWebAborted(signal)
      assertSearchEnabled()
      return credential
    }
    throw lastError ?? webError('Raccoon 没有可用的已登录账号。')
  }

  return {
    id: webProviderId(RACCOON.id, 'search'),
    title: 'Raccoon Web Search',
    description: publicWebDescription('使用 Raccoon 账号的托管网页搜索。', 'Hosted web search using the signed-in Raccoon account.'),
    available() { return options.isEnabled(RACCOON.id, 'search') },
    async ready() {
      if (!options.isEnabled(RACCOON.id, 'search')) return false
      for (const entry of options.pool.listAccountsByProvider(RACCOON.id)) {
        if (!entry.enabled) continue
        const credential = await options.pool.resolveCredentialForAccount(entry.id) as RaccoonCredential | undefined
        if (credential?.access_token && (!isRaccoonExpired(credential) || isRaccoonRefreshable(credential))) return true
      }
      return false
    },
    async search(request: { query: string; maxResults?: number }, signal?: AbortSignal) {
      throwIfWebAborted(signal)
      if (!options.isEnabled(RACCOON.id, 'search')) throw webError('Raccoon 网页搜索未启用。', 'WEB_DISABLED')
      const query = validateWebQuery(request)
      const maxResults = Number.isSafeInteger(request.maxResults) && request.maxResults! > 0 ? Math.min(request.maxResults!, 50) : 5
      return withWebTimeout(signal, 60_000, async timeout => {
        throwIfWebAborted(timeout)
        const credential = await resolveCredential(timeout)
        const token = credential.access_token
        if (!token) throw webError('Raccoon 登录已失效，请重新授权。')
        throwIfWebAborted(timeout)
        assertSearchEnabled()
        const init = await mcpPost({ token, fetchImpl, signal: timeout, body: {
          jsonrpc: '2.0', id: 1, method: 'initialize', params: {
            protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'dsh-unified-router', version: '1' },
          },
        } })
        const initEnvelope = envelopeOf(init.envelopes)
        if (!init.ok || !init.sessionId || !init.envelopes.length || initEnvelope.error || record(initEnvelope.result).isError === true) {
          throw webError(init.message ?? 'Raccoon 搜索初始化失败。')
        }
        throwIfWebAborted(timeout)
        assertSearchEnabled()
        const notified = await mcpPost({ token, fetchImpl, signal: timeout, sessionId: init.sessionId, body: {
          jsonrpc: '2.0', method: 'notifications/initialized',
        } })
        const notifiedEnvelope = envelopeOf(notified.envelopes)
        if (!notified.ok || notifiedEnvelope.error || record(notifiedEnvelope.result).isError === true) {
          throw webError('Raccoon 搜索初始化失败。')
        }
        throwIfWebAborted(timeout)
        assertSearchEnabled()
        const called = await mcpPost({ token, fetchImpl, signal: timeout, sessionId: init.sessionId, body: {
          jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
            name: 'web_search', arguments: { Query: query, Count: maxResults },
          },
        } })
        if (!called.ok) throw webError(called.message ?? 'Raccoon 搜索失败。')
        if (!called.envelopes.length) throw webError('Raccoon 搜索响应格式异常。')
        const envelope = envelopeOf(called.envelopes)
        if (envelope.error) throw webError('Raccoon 搜索失败。')
        const result = record(envelope.result)
        if (result.isError === true) throw webError('Raccoon 搜索失败。')
        const content = Array.isArray(result.content) ? result.content : []
        const text = content.map(part => record(part).text).find(value => typeof value === 'string')
        if (typeof text !== 'string') throw webError('Raccoon 搜索响应格式异常。')
        let parsed: unknown
        try { parsed = JSON.parse(text) } catch { throw webError('Raccoon 搜索响应格式异常。') }
        const items = record(record(parsed).Result).WebResults
        if (!Array.isArray(items)) throw webError('Raccoon 搜索响应格式异常。')
        const stats: { truncated?: boolean } = {}
        const sources = normalizeSearchSources(items.map(item => {
          const row = record(item)
          return { url: row.Url, title: row.Title, snippet: row.Snippet }
        }), maxResults, stats)
        return { sources, truncated: stats.truncated === true }
      })
    },
  }
}
