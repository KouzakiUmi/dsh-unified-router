// pi-ai 适配器共用胶水：惰性 peer 加载、请求上下文透传、取消信号合并、JSON body 解析与徽标挂载。
import { withListedRateBadges } from './rate-badge.js'

let cachedPeers = null
let loadingPeers = null

/** 惰性加载宿主侧 peer 实现；失败时不缓存 rejected promise，允许后续重试。 */
export function loadPiAiPeers() {
  if (cachedPeers) return Promise.resolve(cachedPeers)
  if (loadingPeers) return loadingPeers
  loadingPeers = Promise.all([
    import('../vendor/sensenova-token-plan/llm-adapter-core.js'),
    import('@earendil-works/pi-ai/api/openai-completions.lazy'),
    import('@earendil-works/pi-ai/api/anthropic-messages.lazy').catch(() => null),
    import('@earendil-works/pi-ai/api/openai-responses.lazy').catch(() => null),
  ]).then(([
    { t: assemblePiAiAdapter },
    { openAICompletionsApi },
    anthropicMod,
    responsesMod,
  ]) => {
    cachedPeers = {
      assemblePiAiAdapter,
      openAICompletionsApi,
      anthropicMessagesApi: anthropicMod?.anthropicMessagesApi ?? null,
      openAIResponsesApi: responsesMod?.openAIResponsesApi ?? null,
    }
    loadingPeers = null
    return cachedPeers
  }).catch(error => {
    loadingPeers = null
    throw error
  })
  return loadingPeers
}

/** 共享 AsyncLocalStorage 流包装器，确保流内 fetch 可读取当次请求上下文。 */
export function createRequestContextStreamWrapper(requestContext, {
  beforeStart,
  createScope = options => options,
  onFinally,
} = {}) {
  return async function* wrapStream(source, options) {
    if (typeof beforeStart === 'function') beforeStart(options)
    const iterator = source[Symbol.asyncIterator]()
    const scope = createScope(options)
    try {
      while (true) {
        const next = await requestContext.run(scope, () => iterator.next())
        if (next.done) return
        yield next.value
      }
    } finally {
      try { await iterator.return?.() }
      finally { if (typeof onFinally === 'function') await onFinally(scope) }
    }
  }
}

/** 去重并合并多个取消信号。 */
export function mergeAbortSignals(...signals) {
  const unique = [...new Set(signals.filter(Boolean))]
  return unique.length > 1 ? AbortSignal.any(unique) : unique[0]
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 读取并安全解析 JSON 请求体；非字符串或非普通对象 JSON 返回 parsed: undefined。 */
export async function parseJsonRequestBody(init, input, isRequest) {
  const body = init?.body ?? (isRequest ? await input.clone().text() : undefined)
  if (typeof body !== 'string') return { body, parsed: undefined }
  let parsed
  try { parsed = JSON.parse(body) } catch { parsed = undefined }
  return { body, parsed: isPlainObject(parsed) ? parsed : undefined }
}

/** 装配 pi-ai 适配器并在 listModels() 出口补齐徽标。 */
export function assembleBadgedPiAiAdapter({ assemblePiAiAdapter, options, badgeFor }) {
  const built = assemblePiAiAdapter(options)
  return {
    ...built,
    adapter: withListedRateBadges(built.adapter, badgeFor),
  }
}
