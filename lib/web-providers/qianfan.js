// 千帆百度搜索与网页抓取适配器。只接受宿主注入的凭据解析与 fetch 实现；
// 请求地址固定为千帆官方端点，抓取输入在本地先做公网 URL 校验。
import { publicWebUrl } from '../media-input.js'
import {
  normalizeSearchSources,
  postWebJson,
  publicWebDescription,
  throwIfWebAborted,
  validateWebQuery,
  webError,
  webProviderId,
} from '../web-provider-utils.js'

export const QIANFAN_SEARCH_ENDPOINT = 'https://qianfan.baidubce.com/v2/ai_search/web_search'
export const QIANFAN_FETCH_ENDPOINT = 'https://qianfan.baidubce.com/v2/ai_search/web_fetch'
export const QIANFAN_WEB_TIMEOUT_MS = 30_000
export const QIANFAN_WEB_MAX_BYTES = 4 * 1024 * 1024
export const QIANFAN_SEARCH_MAX_RESULTS = 50
export const QIANFAN_SEARCH_DEFAULT_RESULTS = 10

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function resultLimit(value) {
  if (!Number.isSafeInteger(value) || value <= 0) return QIANFAN_SEARCH_DEFAULT_RESULTS
  return Math.min(value, QIANFAN_SEARCH_MAX_RESULTS)
}

/** 与现有媒体输入同一边界：公网 HTTP/HTTPS、默认端口、无凭据/片段、长度受限。 */
export const publicQianfanWebUrl = publicWebUrl

async function credentialOf(options) {
  let value
  try {
    value = typeof options.resolveKey === 'function' ? await options.resolveKey(options.credentialRef) : options.apiKey
  } catch (error) {
    throw webError('无法读取千帆凭据。', 'WEB_CREDENTIAL_ERROR', error)
  }
  if (typeof value !== 'string' || !value.trim()) throw webError('未配置千帆 API Key。', 'WEB_NOT_CONFIGURED')
  return value.trim()
}

function assertPayload(payload, action) {
  if (!isRecord(payload)) throw webError(`千帆 ${action}响应格式异常。`)
  const code = payload.code
  if (code !== undefined && code !== null && code !== 0 && code !== '0') {
    throw webError(`千帆 ${action}请求失败。`, 'WEB_UPSTREAM_ERROR')
  }
  return payload
}

export function parseQianfanSearch(payload, maxResults = QIANFAN_SEARCH_DEFAULT_RESULTS, stats) {
  const row = assertPayload(payload, '搜索')
  const limit = resultLimit(maxResults)
  const items = (Array.isArray(row.references) ? row.references : [])
    .filter(item => isRecord(item) && (!item.type || item.type === 'web'))
    .map(item => ({
      url: item.url,
      title: item.title,
      snippet: typeof item.content === 'string' && item.content.trim() ? item.content : item.snippet,
      publishedAt: item.date,
    }))
  return normalizeSearchSources(items, limit, stats)
}

function failedRows(payload) {
  const value = payload.failed_results
  if (Array.isArray(value)) return value.filter(isRecord)
  return isRecord(value) ? [value] : []
}

export function parseQianfanFetch(payload, requestedUrl = '') {
  const row = assertPayload(payload, '抓取')
  const rawResults = Array.isArray(row.results) ? row.results : isRecord(row.results) ? [row.results] : []
  const results = rawResults.filter(isRecord)
  const failed = failedRows(row)
  const result = results.find(item => typeof item.url === 'string' && item.url === requestedUrl) ?? results[0]
  const failedMatch = failed.some(item => typeof item.url === 'string' && item.url !== ''
    && (item.url === requestedUrl || (typeof result?.url === 'string' && item.url === result.url)))
  if (!result || failedMatch) {
    throw webError('网页抓取失败。', 'WEB_FETCH_FAILED')
  }
  if (typeof result.content !== 'string') throw webError('网页抓取响应格式异常。')
  const status = [result.statusCode, result.status_code, result.http_status, row.statusCode, row.status_code]
    .map(value => Number(value))
    .find(value => Number.isFinite(value) && value >= 100 && value <= 599)
  const statusCode = status === undefined ? 200 : Math.round(status)
  // 宿主契约：成功获取的非 2xx 是结果（保留状态码与正文）；只有 2xx/未知状态且正文为空才视为抓取失败。
  if (result.content.length === 0 && (status === undefined || (statusCode >= 200 && statusCode < 300))) {
    throw webError('网页抓取失败。', 'WEB_FETCH_FAILED')
  }
  let url = requestedUrl
  if (typeof result.url === 'string' && result.url) {
    const safeUrl = publicWebUrl(result.url)
    if (!safeUrl) throw webError('网页服务返回了不允许的最终地址。', 'WEB_BLOCKED_URL')
    url = safeUrl
  }
  return {
    url,
    statusCode,
    body: { kind: 'text', content: result.content },
    truncated: result.truncated === true,
  }
}

function commonOptions(options, channelId, endpointKey, defaultEndpoint) {
  return {
    channelId: typeof options.channelId === 'string' && options.channelId ? options.channelId : channelId,
    endpoint: typeof options[endpointKey] === 'string' && options[endpointKey] ? options[endpointKey] : defaultEndpoint,
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    timeoutMs: Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : QIANFAN_WEB_TIMEOUT_MS,
    maxBytes: Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : QIANFAN_WEB_MAX_BYTES,
    isEnabled: typeof options.isEnabled === 'function' ? options.isEnabled : () => true,
  }
}

export function createQianfanSearchProvider(options = {}) {
  const config = commonOptions(options, 'qianfan', 'searchEndpoint', QIANFAN_SEARCH_ENDPOINT)
  const channelTitle = typeof options.channelTitle === 'string' && options.channelTitle ? options.channelTitle : '千帆'
  const title = typeof options.title === 'string' && options.title ? options.title : `${channelTitle} Web Search`
  return {
    id: webProviderId(config.channelId, 'search'),
    title,
    description: publicWebDescription(`使用${channelTitle}的百度搜索获取实时网页结果。`, `Real-time web search through ${channelTitle} Baidu Search.`),
    available() { return config.isEnabled(config.channelId, 'search') && typeof config.fetchImpl === 'function' },
    async ready() {
      if (!config.isEnabled(config.channelId, 'search')) return false
      try { return Boolean(await credentialOf(options)) } catch { return false }
    },
    async search(request, signal) {
      throwIfWebAborted(signal)
      if (!config.isEnabled(config.channelId, 'search')) throw webError('千帆网页搜索未启用。', 'WEB_DISABLED')
      const query = validateWebQuery(request)
      const maxResults = resultLimit(request?.maxResults)
      const key = await credentialOf(options)
      if (!config.isEnabled(config.channelId, 'search')) throw webError('千帆网页搜索未启用。', 'WEB_DISABLED')
      const payload = await postWebJson({
        ...config,
        signal,
        label: '千帆',
        action: '搜索',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' },
        body: {
          messages: [{ role: 'user', content: query }],
          search_source: 'baidu_search_v2',
          resource_type_filter: [{ type: 'web', top_k: maxResults }],
        },
      })
      const stats = {}
      const sources = parseQianfanSearch(payload, maxResults, stats)
      return { sources, truncated: stats.truncated === true }
    },
  }
}

export function createQianfanFetchProvider(options = {}) {
  const config = commonOptions(options, 'qianfan', 'fetchEndpoint', QIANFAN_FETCH_ENDPOINT)
  const channelTitle = typeof options.channelTitle === 'string' && options.channelTitle ? options.channelTitle : '千帆'
  const title = typeof options.fetchTitle === 'string' && options.fetchTitle ? options.fetchTitle : `${channelTitle} Web Fetch`
  return {
    id: webProviderId(config.channelId, 'fetch'),
    title,
    description: publicWebDescription(`使用${channelTitle}的官方网页抓取获取公开页面正文。`, `Fetch public page content with the official ${channelTitle} web fetch API.`),
    available() { return config.isEnabled(config.channelId, 'fetch') && typeof config.fetchImpl === 'function' },
    async ready() {
      if (!config.isEnabled(config.channelId, 'fetch')) return false
      try { return Boolean(await credentialOf(options)) } catch { return false }
    },
    async fetch(request, signal) {
      throwIfWebAborted(signal)
      if (!config.isEnabled(config.channelId, 'fetch')) throw webError('千帆网页获取未启用。', 'WEB_DISABLED')
      const url = publicWebUrl(typeof request?.url === 'string' ? request.url.trim() : '')
      if (!url) throw webError('网页地址必须是公网 HTTP/HTTPS 地址。', 'WEB_INVALID_INPUT')
      const key = await credentialOf(options)
      if (!config.isEnabled(config.channelId, 'fetch')) throw webError('千帆网页获取未启用。', 'WEB_DISABLED')
      const payload = await postWebJson({
        ...config,
        signal,
        label: '千帆',
        action: '抓取',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' },
        body: {
          urls: [url],
          content: { format: 'markdown' },
        },
      })
      return parseQianfanFetch(payload, url)
    },
  }
}

export function createQianfanWebProviders(options = {}) {
  return { search: createQianfanSearchProvider(options), fetch: createQianfanFetchProvider(options) }
}
