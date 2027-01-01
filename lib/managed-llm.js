// 自管多账号渠道共用的推理适配器装配器：
// 支持标准 OpenAI Completions / OpenAI Responses / Anthropic Messages，
// 以及渠道自定义流式协议（spec.stream）；多账号按健康队列轮询，单号失败可自动回退。
import { AsyncLocalStorage } from 'node:async_hooks'
import { PLAN_EFFORTS } from './sensenova-params.js'
import { sendManagedRequest } from './managed-retry.js'
import { rateBadgeFromRow, rateBadgeIndex } from './rate-badge.js'
import {
  assembleBadgedPiAiAdapter,
  createRequestContextStreamWrapper,
  loadPiAiPeers,
  mergeAbortSignals,
} from './pi-ai-adapter.js'
export { ManagedPoolCooldown } from './managed-retry.js'

const loadPeers = loadPiAiPeers

function protocolOf(row, spec) {
  const declared = row.protocol || row.api?.protocol || spec.protocol || 'openai-completions'
  if (['openai-completions', 'openai-responses', 'anthropic-messages'].includes(declared)) return declared
  if (row.api?.npm === '@ai-sdk/anthropic') return 'anthropic-messages'
  if (row.api?.npm === '@ai-sdk/openai-responses') return 'openai-responses'
  return 'openai-completions'
}

export function toManagedModelDescriptor(row, providerId, spec) {
  const api = protocolOf(row, spec)
  const efforts = Array.isArray(row.efforts) ? PLAN_EFFORTS.filter(level => row.efforts.includes(level)) : []
  const wireEffort = level => level === 'off' && spec.offEffortWire === 'none' ? 'none' : level
  const baseUrl = row.api?.url || (typeof spec.baseUrlFor === 'function' ? spec.baseUrlFor(row, api) : spec.baseUrl) || 'https://localhost.invalid/v1'
  // 倍率/免费徽标：规则在 `lib/rate-badge.js`（与设置页 `rate` 投影同口径）。
  // ⚠️ 描述符上的 `badge` 会被 `PiAiAdapter.listModels()` 丢掉（已核验），
  // 真正生效的是下面 `withListedRateBadges()` 在适配器外层补的那次。
  const badge = rateBadgeFromRow(row)
  const baseCompat = api === 'openai-completions'
    ? { supportsDeveloperRole: false, maxTokensField: 'max_tokens', ...(spec.compat ?? {}), ...(spec.compatFor?.(row) ?? {}), ...(row.params?.compat ?? {}),
        ...(row.toolStream === true ? { zaiToolStream: true } : {}) }
    : api === 'anthropic-messages' && (spec.anthropicCompat || row.params?.compat)
      ? { ...(spec.anthropicCompat ?? {}), ...(row.params?.compat ?? {}) }
      : (row.params?.compat ? { ...row.params.compat } : undefined)
  return {
    id: row.id,
    name: row.name,
    api,
    provider: providerId,
    baseUrl,
    // 只有模型确实声明了有效思考档位时才启用 reasoning，否则 DSH Core 会因空 efforts 报 invalid reasoning metadata。
    reasoning: efforts.length > 0,
    ...(efforts.length > 0 ? {
      thinkingLevelMap: Object.fromEntries(PLAN_EFFORTS.map(level => [
        level, efforts.includes(level) ? wireEffort(level) : null,
      ])),
    } : {}),
    input: (row.vision ?? row.attachment) ? ['text', 'image'] : ['text'],
    contextWindow: row.contextWindow ?? 128_000,
    maxTokens: row.maxOutputLength ?? 32_768,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(baseCompat ? { compat: baseCompat } : {}),
    ...(badge ? { badge } : {}),
  }
}

export async function createManagedAdapter({ spec, rows, selectTransport, get, providerId = spec.id, lowBalanceAccount }, injected) {
  const loaded = injected ?? await loadPeers()
  const { assemblePiAiAdapter, openAICompletionsApi, anthropicMessagesApi, openAIResponsesApi } = loaded
  const requestContext = new AsyncLocalStorage()
  // 显式作用域模式：只有传输层证实的本账号限流才由当前 fetch 换号。
  // SDK 和宿主不能再独立重试，否则池耗尽、超时或已开始的流都可能重放。
  const scopedRateLimits = typeof spec.rateLimitScope === 'function'
  const streams = {
    'openai-completions': openAICompletionsApi(),
    'anthropic-messages': anthropicMessagesApi(),
    ...(openAIResponsesApi ? { 'openai-responses': openAIResponsesApi() } : {}),
  }
  const enabledRows = rows.filter(row => row.enabled)
  const models = enabledRows.map(row => toManagedModelDescriptor(row, providerId, spec))
  const byId = new Map(enabledRows.map(row => [row.id, row]))

  const wrapStream = createRequestContextStreamWrapper(requestContext, {
    createScope: options => ({ request: options, onStreamEnd: null }),
    onFinally: scope => scope.onStreamEnd?.(),
  })

  const streamFor = method => (model, context, options) => {
    const scope = requestContext.getStore()
    const request = scope?.request
    const row = byId.get(request?.model ?? model.id)
    const target = streams[model.api]
    if (typeof target?.[method] !== 'function') throw new Error(`${spec.title}：宿主缺少 ${model.api} 协议支持`)
    return target[method](model, context, {
      ...options,
      ...(scopedRateLimits || spec.retryRateLimited === false ? { maxRetries: 0 } : {}),
      async fetch(input, init) {
        const signal = mergeAbortSignals(options?.signal, request?.signal, init?.signal, input instanceof Request && input.signal)
        return sendManagedRequest({ spec, selectTransport, lowBalanceAccount, scope, model, row, context, input, init, signal })
      },
    })
  }

  const badges = rateBadgeIndex(enabledRows)
  return assembleBadgedPiAiAdapter({
    assemblePiAiAdapter,
    options: {
      providerId,
      displayName: spec.title,
      apiKeyName: `${spec.title} 账号`,
      models,
      get,
      wrapStream,
      ...(scopedRateLimits || spec.retryModelCall === false ? { retryPolicy: { mode: 'normal', maxRetries: 0 } } : {}),
      resolveCredential: async () => providerId,
      configuredMaxTokens: new Map(models.map(model => [model.id, model.maxTokens])),
      modelEfforts: new Map(enabledRows.map(row => [row.id, row.effectiveEffort])),
      modelEffortLabels: new Map(enabledRows.filter(row => row.thinkingPolicy?.toggle)
        .map(row => [row.id, { off: '关闭', medium: '开启' }])),
      api: { stream: streamFor('stream'), streamSimple: streamFor('streamSimple') },
    },
    badgeFor: id => badges.get(id),
  })
}
