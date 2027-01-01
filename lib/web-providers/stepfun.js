// StepFun 官方网页搜索适配器。凭据解析、渠道开关与出站实现均由宿主注入；
// 本模块只负责请求构造、有界读取与公开结果归一化。
import {
  normalizeSearchSources,
  postWebJson,
  publicWebDescription,
  throwIfWebAborted,
  validateWebQuery,
  webError,
  webProviderId,
} from '../web-provider-utils.js'

export const STEPFUN_SEARCH_ENDPOINT = 'https://api.stepfun.com/v1/search'
export const STEPFUN_SEARCH_TIMEOUT_MS = 30_000
export const STEPFUN_SEARCH_MAX_BYTES = 2 * 1024 * 1024
export const STEPFUN_SEARCH_MAX_RESULTS = 20
export const STEPFUN_SEARCH_DEFAULT_RESULTS = 10
export const STEPFUN_SEARCH_CATEGORIES = Object.freeze(['programming', 'research', 'gov', 'business'])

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

async function credentialOf(options) {
  let value
  try {
    value = typeof options.resolveKey === 'function' ? await options.resolveKey(options.credentialRef) : options.apiKey
  } catch (error) {
    throw webError('无法读取搜索凭据。', 'WEB_CREDENTIAL_ERROR', error)
  }
  if (typeof value !== 'string' || !value.trim()) throw webError('未配置搜索 API Key。', 'WEB_NOT_CONFIGURED')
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
