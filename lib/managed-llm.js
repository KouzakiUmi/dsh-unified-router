// 自管多账号渠道共用的推理适配器装配器：
// 支持标准 OpenAI Completions / OpenAI Responses / Anthropic Messages，
// 以及渠道自定义流式协议（spec.stream）；多账号按健康队列轮询，单号失败可自动回退。
import { AsyncLocalStorage } from 'node:async_hooks'
import { PLAN_EFFORTS } from './sensenova-params.js'
import { parseRetryAfterMs } from './retry-after.js'
import { rateBadgeFromRow, rateBadgeIndex, withListedRateBadges } from './rate-badge.js'

let peers
async function loadPeers() {
  if (peers) return peers
  const [
    { t: assemblePiAiAdapter },
    { openAICompletionsApi },
    { anthropicMessagesApi },
    responsesMod,
  ] = await Promise.all([
    import('../vendor/sensenova-token-plan/llm-adapter-core.js'),
    import('@earendil-works/pi-ai/api/openai-completions.lazy'),
    import('@earendil-works/pi-ai/api/anthropic-messages.lazy'),
    import('@earendil-works/pi-ai/api/openai-responses.lazy').catch(() => null),
  ])
  peers = {
    assemblePiAiAdapter,
    openAICompletionsApi,
    anthropicMessagesApi,
    openAIResponsesApi: responsesMod?.openAIResponsesApi ?? null,
  }
  return peers
}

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
    ? { supportsDeveloperRole: false, maxTokensField: 'max_tokens', ...(spec.compat ?? {}), ...(row.params?.compat ?? {}) }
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

export async function createManagedAdapter({ spec, rows, selectTransport, get, providerId = spec.id }, injected) {
  const loaded = injected ?? await loadPeers()
  const { assemblePiAiAdapter, openAICompletionsApi, anthropicMessagesApi, openAIResponsesApi } = loaded
  const requestContext = new AsyncLocalStorage()
  const streams = {
    'openai-completions': openAICompletionsApi(),
    'anthropic-messages': anthropicMessagesApi(),
    ...(openAIResponsesApi ? { 'openai-responses': openAIResponsesApi() } : {}),
  }
  const enabledRows = rows.filter(row => row.enabled)
  const models = enabledRows.map(row => toManagedModelDescriptor(row, providerId, spec))
  const byId = new Map(enabledRows.map(row => [row.id, row]))

  async function* wrapStream(source, options) {
    const iterator = source[Symbol.asyncIterator]()
    try {
      while (true) {
        const next = await requestContext.run(options, () => iterator.next())
        if (next.done) return
        yield next.value
      }
    } finally { await iterator.return?.() }
  }

  const streamFor = method => (model, context, options) => {
    const request = requestContext.getStore()
    const row = byId.get(request?.model ?? model.id)
    const target = streams[model.api]
    if (typeof target?.[method] !== 'function') throw new Error(`${spec.title}：宿主缺少 ${model.api} 协议支持`)
    return target[method](model, context, {
      ...options,
      ...(spec.retryRateLimited === false ? { maxRetries: 0 } : {}),
      async fetch(input, init) {
        const tried = new Set()
        let nextTransport = await selectTransport(model.id, request, tried)
        // 429 的重试轮数有上限（3 轮）；账号级永久失败**不消耗**这个预算 —— 池上限是 8 个账号，
        // 坏号多于 2 个时若仍按 3 轮截断，好号排在后面就会整轮 401。它的终止由 `tried` 保证：
        // 每轮把账号记入 tried，selectTransport 排除已试账号，池耗尽即返回 null → 退出并保留原响应。
        let attempt = 0
        while (attempt < 3) {
          const transport = nextTransport
          tried.add(transport.accountId)
          // 本机模型运行时使用同一 PiAI 消息/DSH 工具声明，不把已有历史压成一条 prompt。
          const response = await transport.fetch(input, init, { model, row, request, context })
          // 账号级永久失败（如 AStudio 的 API_KEY_DISABLED）：渠道声明 `accountFailure`
          // 时按它给的窗口冷却该账号并换号，避免池里一个坏号把整轮对话打成 401。
          let dead = null
          if (typeof spec.accountFailure === 'function') {
            try { dead = await spec.accountFailure(response, { modelId: model.id }) } catch { dead = null }
          }
          if (response?.status === 429 || dead) {
            if (response?.status === 429) {
              const delay = parseRetryAfterMs(response.headers?.get?.('retry-after'))
              transport.markRateLimited?.(delay ?? 60_000)
              attempt += 1
            } else {
              transport.markRateLimited?.(dead.retryMs ?? 600_000)
            }
            const mayRetry = response?.status === 429 ? spec.retryRateLimited !== false : true
            if (attempt < 3 && mayRetry) {
              // 先确认池内确有下一个可用账号，再取消当前响应体；单账号或池耗尽时保留原始响应体可读。
              const candidate = await selectTransport(model.id, request, tried).catch(() => null)
              if (candidate) {
                try { await response.body?.cancel?.() } catch {}
                nextTransport = candidate
                continue
              }
            }
          }
          return response
        }
      },
    })
  }

  const built = assemblePiAiAdapter({
    providerId,
    displayName: spec.title,
    apiKeyName: `${spec.title} 账号`,
    models,
    get,
    wrapStream,
    ...(spec.retryModelCall === false ? { retryPolicy: { mode: 'normal', maxRetries: 0 } } : {}),
    resolveCredential: async () => providerId,
    configuredMaxTokens: new Map(models.map(model => [model.id, model.maxTokens])),
    modelEfforts: new Map(enabledRows.map(row => [row.id, row.effectiveEffort])),
    modelEffortLabels: new Map(enabledRows.filter(row => row.thinkingPolicy?.toggle)
      .map(row => [row.id, { off: '关闭', medium: '开启' }])),
    api: { stream: streamFor('stream'), streamSimple: streamFor('streamSimple') },
  })
  // 会话模型名旁的倍率/免费徽标：`PiAiAdapter.listModels()` 只回
  // provider/id/name/inputModalities，描述符上的 `badge` 到不了选择器，
  // 故在适配器外层按同一份目录行再补一次（未知模型不给徽标）。
  const badges = rateBadgeIndex(enabledRows)
  return {
    ...built,
    adapter: withListedRateBadges(built.adapter, id => badges.get(id)),
  }
}
