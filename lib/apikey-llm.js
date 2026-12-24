import { AsyncLocalStorage } from 'node:async_hooks'
import { PLAN_EFFORTS } from './sensenova-params.js'
import { detectApiKeyRateLimit } from './apikey-quota.js'
import { rateBadgeFromRow, withListedRateBadges } from './rate-badge.js'

/**
 * API Key 类渠道（Agnes / 云知声）的推理适配器，契约见 docs/APIKEY-CHANNELS.md。
 *
 * 与 workbuddy-llm.js 同构：pi-ai 描述符、AsyncLocalStorage 传递请求选项、
 * 自定义 fetch 校验请求地址并按 spec.effortBody 合并思考字段。全部渠道差异都
 * 收敛进 spec，本文件不落地任何厂商名与地址。
 *
 * peer（pi-ai / dsh-llm / dsh-llm-pi-ai 经 vendor 的 llm-adapter-core）随宿主
 * 分发、仓库内不可解析，因此本模块顶层不静态引用它们：纯函数全部可离线测试，
 * peer 在 createApiKeyAdapter 调用时才用动态 import() 载入——与 workbuddy-llm.js
 * 的静态 import 走同一条宿主解析链（宿主按插件所在位置解析 @earendil-works/pi-ai）。
 * @module dsh-unified-router/apikey-llm
 */

let peers
/** 惰性加载 peer 实现（只加载一次）。 */
async function loadPeers() {
  if (peers) return peers
  const [{ t: assemblePiAiAdapter }, { openAICompletionsApi }, anthropicMod] = await Promise.all([
    import('../vendor/sensenova-token-plan/llm-adapter-core.js'),
    import('@earendil-works/pi-ai/api/openai-completions.lazy'),
    import('@earendil-works/pi-ai/api/anthropic-messages.lazy').catch(() => null),
  ])
  peers = {
    assemblePiAiAdapter,
    openAICompletionsApi,
    anthropicMessagesApi: anthropicMod?.anthropicMessagesApi ?? null,
  }
  return peers
}

/** 渠道声明的推理协议，缺省 OpenAI Completions。 */
export function apiKeyProtocol(spec) {
  return spec?.protocol === 'anthropic-messages' ? 'anthropic-messages' : 'openai-completions'
}

/**
 * 行 → 选择器徽标：免费 / 需付费。
 *
 * 这两项来自渠道规格的策展证据（官方文档的免费/付费声明，见
 * `lib/apikey-providers.js` 的 `AGNES_SPECS`），**不是倍率** —— API Key 渠道的
 * 上游目录不下发扣费倍率，故这里只表达「这个模型对本账号免费」与「要付费余额/
 * 订阅才能调用」。两者都没有时返回 `undefined`（未知不挂标，也不谎报免费）。
 */
export function apiKeyRowBadge(row) {
  if (row?.free === true) return { text: { zh: '免费', en: 'Free' }, tone: 'success' }
  if (row?.paidOnly === true) return { text: { zh: '需付费', en: 'Paid' }, tone: 'info' }
  // 官方文档的参考倍率（如蚂蚁 Token Plan 的 Credits 消耗倍率表）。
  if (row?.referenceRate != null) return rateBadgeFromRow({ referenceRate: row.referenceRate })
  return undefined
}

/**
 * 管理器快照行 → pi-ai 聊天模型描述符。
 * `vision` 是参数覆盖后的生效值，`attachment` 是目录原值；显式 vision:false
 * （supportsImage:false 参数覆盖）优先，不回退到 attachment。
 * @param {object} row - 已启用的快照行。
 * @param {string} providerId - 适配器注册的 provider id。
 * @param {string} baseUrl - spec.baseUrl，交给 pi-ai。
 */
export function toModelDescriptor(row, providerId, baseUrl, spec) {
  const efforts = Array.isArray(row.efforts) ? PLAN_EFFORTS.filter(level => row.efforts.includes(level)) : []
  // ⚠️ 描述符上的 `badge` 会被 `PiAiAdapter.listModels()` 丢掉（已核验），
  // 真正生效的是 `createApiKeyAdapter()` 在适配器外层补的那次。
  const badge = apiKeyRowBadge(row)
  const api = apiKeyProtocol(spec)
  const compat = api === 'anthropic-messages'
    ? (row.compat ? { ...row.compat } : undefined)
    : { supportsDeveloperRole: false, maxTokensField: 'max_tokens', ...(row.compat ?? {}) }
  return {
    id: row.id, name: row.name,
    api,
    provider: providerId, baseUrl,
    reasoning: efforts.length > 0,
    thinkingLevelMap: Object.fromEntries(PLAN_EFFORTS.map(level => [
      level, efforts.includes(level) ? level : null,
    ])),
    input: (row.vision ?? row.attachment) ? ['text', 'image'] : ['text'],
    contextWindow: row.contextWindow ?? 128_000,
    maxTokens: row.maxOutputLength ?? 32_768,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(compat ? { compat } : {}),
    ...(badge ? { badge } : {}),
  }
}

/**
 * 与 workbuddy 相同的 AsyncLocalStorage 传递：iterator.next() 在
 * requestContext.run(options, ...) 里执行，流内触发的 fetch 才能读到
 * 当次请求选项（reasoningEffort、sessionId 等）。
 * @param {AsyncLocalStorage} requestContext - 本适配器实例的上下文。
 * @returns {(source: AsyncIterable, options: object) => AsyncGenerator}
 */
export function makeStreamWrapper(requestContext) {
  return async function* wrapStream(source, options) {
    const iterator = source[Symbol.asyncIterator]()
    try {
      while (true) {
        const next = await requestContext.run(options, () => iterator.next())
        if (next.done) return
        yield next.value
      }
    } finally { await iterator.return?.() }
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 拦截 fetch 工厂：只允许请求落在 spec 声明的 origin + chatPath；请求体是
 * JSON 对象且当次请求带 reasoningEffort 时调用 spec.effortBody，把返回的
 * 普通对象浅合并进 body（同名字段以 effortBody 为准）。可选的 requestBody 先规范化请求，effortBody 返回 undefined 或
 * 非对象则原样放行。不设任何会话头；错误文案只含 spec.title，不带 Key。
 * @param {object} options
 * @param {object} options.spec - 渠道规格。
 * @param {Map<string, object>} options.byId - 模型 id → 快照行，给 effortBody 用。
 * @param {AsyncLocalStorage} options.requestContext - 当前请求选项来源。
 * @param {Function} options.upstream - 真正的 fetch（默认调用方从 options.fetch
 *   取，缺省回退 globalThis.fetch）。
 * @param {object} [options.model] - pi-ai 描述符，用于请求选项缺 model 时的回退。
 */
export function createApiKeyFetch({ spec, byId, requestContext, upstream, model, onRateLimit }) {
  const isAnthropic = apiKeyProtocol(spec) === 'anthropic-messages'
  const expectedOrigin = new URL(spec.endpoint).origin
  return async (input, init) => {
    const isRequest = typeof Request !== 'undefined' && input instanceof Request
    const url = new URL(isRequest ? input.url : input)
    // OpenAI：pi-ai 拼 baseUrl + '/chat/completions'，与 spec.chatPath 完全一致，严格校验。
    // Anthropic：pi-ai SDK 拼的路径随版本（/messages 或 /v1/messages）不确定，
    // 只校验 origin，出站强制重写到 spec.chatPath（与 loomy / minimax transport 同模式）。
    if (url.origin !== expectedOrigin) throw new Error(`${spec.title} 请求地址无效`)
    if (!isAnthropic && url.pathname !== spec.chatPath) throw new Error(`${spec.title} 请求地址无效`)
    const target = isAnthropic ? `${expectedOrigin}${spec.chatPath}${url.search}` : input
    const headers = new Headers(init?.headers ?? (isRequest ? input.headers : undefined))
    const request = requestContext.getStore()
    const effort = request?.reasoningEffort
    let body = init?.body
    const normalize = typeof spec.requestBody === 'function'
    const patchEffort = effort != null && typeof spec.effortBody === 'function'
    if (normalize || patchEffort) {
      body ??= isRequest ? await input.clone().text() : undefined
      if (typeof body === 'string') {
        let parsed
        try { parsed = JSON.parse(body) } catch { parsed = undefined }
        if (isPlainObject(parsed)) {
          const row = byId.get(request?.model ?? model?.id ?? parsed.model)
          const normalized = normalize ? spec.requestBody(parsed, row, effort) : parsed
          const patch = patchEffort ? spec.effortBody(effort, row) : undefined
          if (normalize || isPlainObject(patch)) body = JSON.stringify({ ...normalized, ...patch })
        }
      }
    }
    const response = await upstream(target, { ...init, headers, ...(spec.resolveConnection ? { redirect: 'error' } : {}), ...(body === undefined ? {} : { body }) })
    if (onRateLimit) void detectApiKeyRateLimit(spec, response).then(hit => hit && onRateLimit(hit)).catch(() => {})
    return response
  }
}

/**
 * 把渠道规格与启用行装配成 pi-ai 适配器。
 * @param {object} options
 * @param {object} options.spec - 渠道规格（apikey-providers.js）。
 * @param {object[]} options.rows - 已启用的管理器快照行。
 * @param {() => Promise<string>} options.resolveKey - 按请求解析 API Key。
 * @param {(service: string) => unknown} [options.get] - 宿主服务（attachments/fs）。
 * @param {string} [options.providerId] - 缺省 spec.id。
 * @param {object} [peers] - 测试注入；缺省惰性加载宿主 peer。
 * @returns {Promise<{adapter: object, providerIds: string[]}>}
 */
export async function createApiKeyAdapter({ spec, rows, resolveKey, get, providerId = spec.id, onRateLimit }, injected) {
  const { assemblePiAiAdapter, openAICompletionsApi, anthropicMessagesApi } = injected ?? await loadPeers()
  const protocol = apiKeyProtocol(spec)
  const requestContext = new AsyncLocalStorage()
  // 懒实例化流：只创建本渠道协议需要的那个（anthropic 渠道不加载 openai SDK 流，反之亦然）。
  const streamFactories = {
    'openai-completions': openAICompletionsApi,
    ...(protocol === 'anthropic-messages' ? { 'anthropic-messages': anthropicMessagesApi } : {}),
  }
  const streams = {}
  const streamFor = method => (model, context, options) => {
    const factory = streamFactories[model.api]
    if (!factory) throw new Error(`${spec.title} 不支持的请求协议：${model.api}`)
    streams[model.api] ??= factory()
    const upstream = options?.fetch ?? ((input, init) => globalThis.fetch(input, init))
    return streams[model.api][method](model, context, {
      ...options,
      fetch: createApiKeyFetch({ spec, byId, requestContext, upstream, model, onRateLimit }),
    })
  }
  const models = rows.map(row => toModelDescriptor(row, providerId, spec.baseUrl, spec))
  const byId = new Map(rows.map(row => [row.id, row]))
  const wrapStream = makeStreamWrapper(requestContext)


  const built = assemblePiAiAdapter({
    providerId,
    displayName: spec.title,
    apiKeyName: `${spec.title} API Key`,
    models, get, wrapStream,
    resolveCredential: () => resolveKey(),
    configuredMaxTokens: new Map(models.map(model => [model.id, model.maxTokens])),
    modelEfforts: new Map(rows.map(row => [row.id, row.effectiveEffort])),
    normalizeEffort: typeof spec.normalizeEffort === 'function' ? spec.normalizeEffort.bind(spec) : undefined,
    api: { stream: streamFor('stream'), streamSimple: streamFor('streamSimple') },
  })
  // 会话模型名旁的免费/需付费徽标：`PiAiAdapter.listModels()` 只回四个基础字段，
  // 描述符上的 `badge` 到不了选择器，故在适配器外层按同一份行再补一次。
  const badges = new Map(rows.map(row => [row.id, apiKeyRowBadge(row)]))
  return {
    ...built,
    adapter: withListedRateBadges(built.adapter, id => badges.get(id)),
  }
}
