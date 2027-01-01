// StepFun 官方网页搜索与 Step Plan MCP 网页抓取适配器。
// 凭据解析、渠道开关与出站实现均由宿主注入；本模块只负责请求构造、有界读取与公开结果归一化。
import { publicWebUrl } from '../media-input.js'
import {
  isWebError,
  normalizeSearchSources,
  postWebJson,
  publicWebDescription,
  readWebText,
  throwIfWebAborted,
  validateWebQuery,
  webError,
  webProviderId,
  withWebTimeout,
} from '../web-provider-utils.js'

export const STEPFUN_SEARCH_ENDPOINT = 'https://api.stepfun.com/v1/search'
export const STEPFUN_SEARCH_TIMEOUT_MS = 30_000
export const STEPFUN_SEARCH_MAX_BYTES = 2 * 1024 * 1024
export const STEPFUN_SEARCH_MAX_RESULTS = 20
export const STEPFUN_SEARCH_DEFAULT_RESULTS = 10
export const STEPFUN_SEARCH_CATEGORIES = Object.freeze(['programming', 'research', 'gov', 'business'])
export const STEPFUN_MCP_ENDPOINT = 'https://api.stepfun.com/step_plan/v1/mcp/web_search/mcp'
export const STEPFUN_FETCH_TIMEOUT_MS = 30_000
export const STEPFUN_FETCH_MAX_BYTES = 4 * 1024 * 1024
export const STEPFUN_MCP_PROTOCOL = '2024-11-05'

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function resultLimit(value) {
  if (!Number.isSafeInteger(value) || value <= 0) return STEPFUN_SEARCH_DEFAULT_RESULTS
  return Math.min(value, STEPFUN_SEARCH_MAX_RESULTS)
}

function categoryOf(request) {
  const category = typeof request?.category === 'string' ? request.category.trim() : ''
  if (category && !STEPFUN_SEARCH_CATEGORIES.includes(category)) {
    throw webError('搜索场景无效。', 'WEB_INVALID_INPUT')
  }
  return category
}

async function credentialOf(options, label = '搜索') {
  let value
  try {
    value = typeof options.resolveKey === 'function' ? await options.resolveKey(options.credentialRef) : options.apiKey
  } catch (error) {
    throw webError(`无法读取${label}凭据。`, 'WEB_CREDENTIAL_ERROR', error)
  }
  if (typeof value !== 'string' || !value.trim()) throw webError(`未配置${label} API Key。`, 'WEB_NOT_CONFIGURED')
  return value.trim()
}

export function parseStepFunSearch(payload, maxResults = STEPFUN_SEARCH_DEFAULT_RESULTS, stats) {
  if (!isRecord(payload)) throw webError('搜索服务响应格式异常。')
  if (payload.error !== undefined && payload.error !== null) {
    throw webError('搜索服务拒绝了请求。', 'WEB_UPSTREAM_ERROR')
  }
  const limit = resultLimit(maxResults)
  const items = Array.isArray(payload.results) ? payload.results : []
  return normalizeSearchSources(items.map(item => ({
    url: item?.url,
    title: item?.title,
    snippet: typeof item?.snippet === 'string' && item.snippet.trim() ? item.snippet : item?.content,
    publishedAt: item?.time,
  })), limit, stats)
}

export function createStepFunWebProvider(options = {}) {
  const channelId = typeof options.channelId === 'string' && options.channelId ? options.channelId : 'stepfun'
  const channelTitle = typeof options.channelTitle === 'string' && options.channelTitle ? options.channelTitle : 'StepFun'
  const title = typeof options.title === 'string' && options.title ? options.title : `${channelTitle} Web Search`
  const endpoint = typeof options.endpoint === 'string' && options.endpoint ? options.endpoint : STEPFUN_SEARCH_ENDPOINT
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : STEPFUN_SEARCH_TIMEOUT_MS
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : STEPFUN_SEARCH_MAX_BYTES
  const isEnabled = typeof options.isEnabled === 'function' ? options.isEnabled : () => true

  async function ready() {
    if (!isEnabled(channelId, 'search')) return false
    try { return Boolean(await credentialOf(options)) } catch { return false }
  }

  async function search(request, signal) {
    throwIfWebAborted(signal)
    if (!isEnabled(channelId, 'search')) throw webError('StepFun 网页搜索未启用。', 'WEB_DISABLED')
    const query = validateWebQuery(request)
    const category = categoryOf(request)
    const maxResults = resultLimit(request?.maxResults)
    const key = await credentialOf(options)
    if (!isEnabled(channelId, 'search')) throw webError('StepFun 网页搜索未启用。', 'WEB_DISABLED')
    const body = { query, n: maxResults }
    if (category) body.category = category
    const payload = await postWebJson({
      endpoint,
      fetchImpl,
      timeoutMs,
      maxBytes,
      signal,
      label: '搜索',
      action: '',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' },
      body,
    })
    const stats = {}
    const sources = parseStepFunSearch(payload, maxResults, stats)
    return { sources, truncated: stats.truncated === true }
  }

  return {
    id: webProviderId(channelId, 'search'),
    title,
    description: publicWebDescription(`使用${channelTitle}的官方网页搜索，返回标题、摘要与网页内容。`, `Official ${channelTitle} web search with titles, snippets, and page content.`),
    available() { return isEnabled(channelId, 'search') && typeof fetchImpl === 'function' },
    ready,
    search,
  }
}

const SINGLE_URL_KEYS = ['url', 'URL', 'target_url', 'targetUrl', 'webpage_url', 'link', 'uri']
const PLURAL_URL_KEYS = ['urls', 'URLs', 'target_urls', 'links']
const TEXT_BODY_KEYS = ['markdown', 'markdownText', 'content', 'mainText', 'text', 'body']
const HTML_BODY_KEYS = ['html', 'rawHtml']

function parseMcpEnvelopes(raw) {
  const out = []
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const parsed = JSON.parse(payload)
      if (isRecord(parsed)) out.push(parsed)
    } catch {}
  }
  if (out.length) return out
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return []
  try {
    const parsed = JSON.parse(trimmed)
    return isRecord(parsed) ? [parsed] : []
  } catch { return [] }
}

function envelopeOf(envelopes, expectedId) {
  if (expectedId !== undefined) {
    const matched = envelopes.find(entry => entry.id === expectedId)
    if (matched) return matched
  }
  return envelopes.find(entry => entry.method === undefined || entry.method === null) ?? envelopes[0] ?? null
}

function mcpHttpError(status) {
  if (status === 401 || status === 403) return webError('抓取 API Key 无效或没有权限。', 'WEB_AUTH_ERROR')
  if (status === 429) return webError('抓取请求过于频繁，请稍后重试。', 'WEB_RATE_LIMITED')
  if (status >= 500) return webError('抓取服务暂时不可用。', 'WEB_UPSTREAM_ERROR')
  return webError('抓取请求被拒绝。', 'WEB_REQUEST_ERROR')
}

export function buildStepFunFetchArgs(tool, url) {
  const schema = isRecord(tool?.inputSchema) ? tool.inputSchema : null
  const props = isRecord(schema?.properties) ? schema.properties : null
  if (!props) return { url }
  for (const key of SINGLE_URL_KEYS) {
    if (!Object.hasOwn(props, key)) continue
    const type = isRecord(props[key]) ? props[key].type : undefined
    return { [key]: type === 'array' ? [url] : url }
  }
  for (const key of PLURAL_URL_KEYS) {
    if (!Object.hasOwn(props, key)) continue
    const type = isRecord(props[key]) ? props[key].type : undefined
    return { [key]: type === 'string' ? url : [url] }
  }
  const required = Array.isArray(schema.required) ? schema.required : []
  const fallbackKeys = [...required, ...Object.keys(props)]
  for (const key of fallbackKeys) {
    if (typeof key !== 'string' || !Object.hasOwn(props, key)) continue
    const type = isRecord(props[key]) ? props[key].type : undefined
    if (type === 'array') return { [key]: [url] }
    if (type === 'string' || type === undefined) return { [key]: url }
  }
  return { url }
}

function extractBodyFromRecord(item) {
  for (const key of TEXT_BODY_KEYS) {
    if (typeof item[key] === 'string' && item[key].length > 0) return { kind: 'text', content: item[key] }
  }
  for (const key of HTML_BODY_KEYS) {
    if (typeof item[key] === 'string' && item[key].length > 0) return { kind: 'html', content: item[key] }
  }
  for (const key of TEXT_BODY_KEYS) {
    if (typeof item[key] === 'string') return { kind: 'text', content: item[key] }
  }
  for (const key of HTML_BODY_KEYS) {
    if (typeof item[key] === 'string') return { kind: 'html', content: item[key] }
  }
  return null
}

function parseStructuredFetch(parsed, requestedUrl) {
  const row = isRecord(parsed) ? parsed : null
  if (row) {
    if (row.error !== undefined && row.error !== null) throw webError('网页抓取失败。', 'WEB_FETCH_FAILED')
    if (row.code !== undefined && row.code !== null && row.code !== 0 && row.code !== '0') {
      throw webError('网页抓取请求失败。', 'WEB_UPSTREAM_ERROR')
    }
  }
  const pickList = value => Array.isArray(value) ? value.filter(isRecord) : isRecord(value) ? [value] : []
  const failed = row ? pickList(row.failed_results) : []
  let candidates = []
  if (Array.isArray(parsed)) {
    candidates = parsed.filter(isRecord)
  } else if (row) {
    for (const key of ['results', 'data', 'pages']) {
      if (row[key] !== undefined && row[key] !== null) {
        candidates = pickList(row[key])
        break
      }
    }
    if (!candidates.length && row.results === undefined && row.data === undefined && row.pages === undefined) {
      candidates = [row]
    }
  }
  const item = candidates.find(entry => entry.url === requestedUrl || entry.finalUrl === requestedUrl || entry.final_url === requestedUrl)
    ?? candidates[0]
  const failedMatch = failed.some(entry => typeof entry.url === 'string' && entry.url !== ''
    && (entry.url === requestedUrl || (typeof item?.url === 'string' && entry.url === item.url)))
  if (!item || failedMatch) throw webError('网页抓取失败。', 'WEB_FETCH_FAILED')
  if (item.error !== undefined && item.error !== null) throw webError('网页抓取失败。', 'WEB_FETCH_FAILED')
  const statusCandidates = [item.statusCode, item.status_code, item.http_status, item.status]
  if (row && row !== item) statusCandidates.push(row.statusCode, row.status_code, row.http_status)
  const parsedStatus = statusCandidates
    .map(value => Number(value))
    .find(value => Number.isFinite(value) && value >= 100 && value <= 599)
  const statusCode = parsedStatus === undefined ? 200 : Math.round(parsedStatus)
  const body = extractBodyFromRecord(item)
  if (!body || (body.content.length === 0 && (parsedStatus === undefined || (statusCode >= 200 && statusCode < 300)))) {
    throw webError('网页抓取失败。', 'WEB_FETCH_FAILED')
  }
  const finalCandidate = [item.finalUrl, item.final_url, item.url]
    .find(value => typeof value === 'string' && value.trim().length > 0)
  let url = requestedUrl
  if (finalCandidate) {
    const safeUrl = publicWebUrl(finalCandidate.trim())
    if (!safeUrl) throw webError('网页服务返回了不允许的最终地址。', 'WEB_BLOCKED_URL')
    url = safeUrl
  }
  return {
    url,
    statusCode,
    body,
    truncated: item.truncated === true,
  }
}

export function parseStepFunMcpFetch(result, requestedUrl = '') {
  if (!isRecord(result) || result.isError === true) throw webError('网页抓取失败。', 'WEB_FETCH_FAILED')
  if (isRecord(result.structuredContent)) return parseStructuredFetch(result.structuredContent, requestedUrl)
  const parts = Array.isArray(result.content) ? result.content : []
  const text = parts
    .filter(part => isRecord(part) && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
  const trimmed = text.trim()
  if (!trimmed) throw webError('网页抓取失败。', 'WEB_FETCH_FAILED')
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed
    try { parsed = JSON.parse(trimmed) } catch { parsed = undefined }
    if (isRecord(parsed) || (Array.isArray(parsed) && parsed.some(isRecord))) {
      return parseStructuredFetch(parsed, requestedUrl)
    }
  }
  return {
    url: requestedUrl,
    statusCode: 200,
    body: { kind: 'text', content: text },
    truncated: false,
  }
}

export function createStepFunFetchProvider(options = {}) {
  const channelId = typeof options.channelId === 'string' && options.channelId ? options.channelId : 'stepfun'
  const channelTitle = typeof options.channelTitle === 'string' && options.channelTitle ? options.channelTitle : 'Step Plan'
  const title = typeof options.fetchTitle === 'string' && options.fetchTitle ? options.fetchTitle : `${channelTitle} Web Fetch`
  const endpoint = typeof options.mcpEndpoint === 'string' && options.mcpEndpoint ? options.mcpEndpoint : STEPFUN_MCP_ENDPOINT
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : STEPFUN_FETCH_TIMEOUT_MS
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : STEPFUN_FETCH_MAX_BYTES
  const isEnabled = typeof options.isEnabled === 'function' ? options.isEnabled : () => true

  const assertEnabled = () => {
    if (!isEnabled(channelId, 'fetch')) throw webError('Step Plan 网页获取未启用。', 'WEB_DISABLED')
  }

  async function mcpPost({ key, sessionId, body, timeout, parentSignal, allowEmpty = false }) {
    throwIfWebAborted(timeout)
    assertEnabled()
    const headers = {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    if (sessionId) headers['mcp-session-id'] = sessionId
    let response
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal: timeout,
      })
    } catch (error) {
      if (isWebError(error)) throw error
      if (parentSignal?.aborted === true) throw webError('抓取请求已取消。', 'WEB_ABORTED', error)
      if (timeout.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.code === 'ETIMEDOUT') {
        throw webError('抓取请求超时。', 'WEB_TIMEOUT', error)
      }
      throw webError('抓取服务暂时不可用。', 'WEB_PROVIDER_ERROR', error)
    }
    const nextSession = response.headers?.get?.('mcp-session-id') || sessionId || ''
    if (!response.ok) {
      try { await response.body?.cancel() } catch {}
      throw mcpHttpError(response.status)
    }
    const raw = await readWebText(response, maxBytes, timeout)
    const envelopes = parseMcpEnvelopes(raw)
    if (!allowEmpty && !envelopes.length) throw webError('抓取服务响应格式异常。', 'WEB_PROVIDER_ERROR')
    return { sessionId: nextSession, envelopes }
  }

  async function ready() {
    if (!isEnabled(channelId, 'fetch')) return false
    try { return Boolean(await credentialOf(options, '抓取')) } catch { return false }
  }

  async function fetchPage(request, signal) {
    throwIfWebAborted(signal)
    assertEnabled()
    const url = publicWebUrl(typeof request?.url === 'string' ? request.url.trim() : '')
    if (!url) throw webError('网页地址必须是公网 HTTP/HTTPS 地址。', 'WEB_INVALID_INPUT')
    const key = await credentialOf(options, '抓取')
    throwIfWebAborted(signal)
    assertEnabled()
    return withWebTimeout(signal, timeoutMs, async timeout => {
      const init = await mcpPost({
        key, timeout, parentSignal: signal,
        body: {
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: STEPFUN_MCP_PROTOCOL, capabilities: {}, clientInfo: { name: 'dsh-unified-router', version: '1' } },
        },
      })
      const initEnvelope = envelopeOf(init.envelopes, 1)
      if (!initEnvelope || initEnvelope.error || (isRecord(initEnvelope.result) && initEnvelope.result.isError === true)) {
        throw webError('抓取服务初始化失败。', 'WEB_UPSTREAM_ERROR')
      }
      const notified = await mcpPost({
        key, sessionId: init.sessionId, timeout, parentSignal: signal, allowEmpty: true,
        body: { jsonrpc: '2.0', method: 'notifications/initialized' },
      })
      const notifiedEnvelope = envelopeOf(notified.envelopes)
      if (notifiedEnvelope && (notifiedEnvelope.error || (isRecord(notifiedEnvelope.result) && notifiedEnvelope.result.isError === true))) {
        throw webError('抓取服务初始化失败。', 'WEB_UPSTREAM_ERROR')
      }
      const listed = await mcpPost({
        key, sessionId: notified.sessionId, timeout, parentSignal: signal,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      })
      const listEnvelope = envelopeOf(listed.envelopes, 2)
      if (!listEnvelope || listEnvelope.error || !isRecord(listEnvelope.result) || listEnvelope.result.isError === true) {
        throw webError('抓取服务工具列表读取失败。', 'WEB_UPSTREAM_ERROR')
      }
      const tools = Array.isArray(listEnvelope.result.tools) ? listEnvelope.result.tools.filter(isRecord) : []
      const tool = tools.find(entry => entry.name === 'web_fetch')
        ?? tools.find(entry => typeof entry.name === 'string' && entry.name.toLowerCase().includes('fetch'))
      if (!tool || typeof tool.name !== 'string') throw webError('抓取服务未提供 web_fetch 工具。', 'WEB_UPSTREAM_ERROR')
      const called = await mcpPost({
        key, sessionId: listed.sessionId, timeout, parentSignal: signal,
        body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: tool.name, arguments: buildStepFunFetchArgs(tool, url) } },
      })
      const callEnvelope = envelopeOf(called.envelopes, 3)
      if (!callEnvelope || callEnvelope.error) throw webError('网页抓取失败。', 'WEB_FETCH_FAILED')
      return parseStepFunMcpFetch(callEnvelope.result, url)
    })
  }

  return {
    id: webProviderId(channelId, 'fetch'),
    title,
    description: publicWebDescription(`使用${channelTitle}官方 MCP 抓取公开页面正文。`, `Fetch public page content with the official ${channelTitle} MCP server.`),
    available() { return isEnabled(channelId, 'fetch') && typeof fetchImpl === 'function' },
    ready,
    fetch: fetchPage,
  }
}
