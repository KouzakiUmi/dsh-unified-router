// WorkBuddy 官方 /agenttool/v1/search 适配器。账号选择、续期与出站头由 WorkBuddy
// manager/vendor transport 负责；本模块只声明 DSH provider 并归一化公开结果。
import { normalizeSearchSources, publicWebDescription, throwIfWebAborted, validateWebQuery, webError, webProviderId } from '../web-provider-utils.js'

export const WORKBUDDY_SEARCH_PATH = '/agenttool/v1/search'
export const WORKBUDDY_SEARCH_TIMEOUT_MS = 20_000
export const WORKBUDDY_SEARCH_MAX_RESULTS = 10

export function parseWorkBuddySearch(payload, maxResults = 5, stats) {
  const row = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
  const code = Number(row.code ?? 0)
  if (Number.isFinite(code) && code !== 0) throw webError('WorkBuddy 搜索请求被拒绝。')
  const items = Array.isArray(row.results) ? row.results : []
  const limit = Number.isSafeInteger(maxResults) && maxResults > 0
    ? Math.min(maxResults, WORKBUDDY_SEARCH_MAX_RESULTS) : 5
  return normalizeSearchSources(items, limit, stats)
}

export function createWorkBuddyWebProvider(options) {
  return {
    id: webProviderId('workbuddy', 'search'),
    title: 'WorkBuddy Web Search',
    description: publicWebDescription('使用 WorkBuddy 账号的官方联网搜索。', 'Official web search using the signed-in WorkBuddy account.'),
    available() { return options.isEnabled('workbuddy', 'search') },
    async ready() {
      return options.isEnabled('workbuddy', 'search') && await options.hasReadyAccount()
    },
    async search(request, signal) {
      throwIfWebAborted(signal)
      if (!options.isEnabled('workbuddy', 'search')) throw webError('WorkBuddy 网页搜索未启用。', 'WEB_DISABLED')
      const query = validateWebQuery(request, { minLength: 2 })
      const maxResults = Number.isSafeInteger(request.maxResults) && request.maxResults > 0
        ? Math.min(request.maxResults, WORKBUDDY_SEARCH_MAX_RESULTS) : 5
      const result = await options.search(query, maxResults, signal)
      return Array.isArray(result) ? { sources: result, truncated: false } : result
    },
  }
}
