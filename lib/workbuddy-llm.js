import { AsyncLocalStorage } from 'node:async_hooks'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { t as assemblePiAiAdapter } from '../vendor/sensenova-token-plan/llm-adapter-core.js'
import { PLAN_EFFORTS } from './sensenova-params.js'
import { rateBadgeIndex } from './rate-badge.js'
import {
  assembleBadgedPiAiAdapter,
  createRequestContextStreamWrapper,
  mergeAbortSignals,
  parseJsonRequestBody,
} from './pi-ai-adapter.js'

// DSH 的 GenerateOptions：声明可以随请求给出，也可以出现在会话历史里。
// 不把工具结果降成普通文本，也不把带工具的请求改写成另一个请求。
function usesTools(request) {
  return request.tools?.length > 0 || request.toolHistory?.tools?.length > 0
    // 单纯撤回也是一次历史更新，其 additions 为空。
    || request.toolHistory?.updates?.length > 0
    || request.messages?.some(message => message.role === 'tool' || Array.isArray(message.content)
      && message.content.some(block => block.type === 'tool-call' || block.type === 'tool-addition' || block.type === 'tool-removal'))
}

export function workBuddyModelDescriptor(row, providerId, endpoint) {
  const native = row.api?.npm === '@ai-sdk/anthropic'
  const efforts = Array.isArray(row.efforts) ? PLAN_EFFORTS.filter(level => row.efforts.includes(level)) : []
  return {
    id: row.id, name: row.name, api: native ? 'anthropic-messages' : 'openai-completions',
    provider: providerId, baseUrl: endpoint + (native ? '/v1' : '/v2'),
    reasoning: efforts.length > 0,
    thinkingLevelMap: Object.fromEntries(PLAN_EFFORTS.map(level => [
      level, efforts.includes(level) ? level : null,
    ])),
    input: row.vision ? ['text', 'image'] : ['text'],
    contextWindow: row.contextWindow ?? 128_000, maxTokens: row.maxOutputLength ?? 32_768,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // WorkBuddy 的 Claude 走 Anthropic Messages；非 api.anthropic.com 端点必须显式
    // forceAdaptiveThinking，否则 pi-ai 会改发 budget_tokens，所选 effort 到不了上游。
    compat: native ? { forceAdaptiveThinking: true } : { supportsDeveloperRole: false, maxTokensField: 'max_tokens' },
  }
}

export function createWorkBuddyAdapter({ catalog, getFetch, get, sessionHeader, providerId, endpoint }) {
  const requestContext = new AsyncLocalStorage()
  const streams = {
    'openai-completions': openAICompletionsApi(),
    'anthropic-messages': anthropicMessagesApi(),
  }
  // 启用行上的倍率/免费证据（上游 `provider.models` 的 `free` / `rate` / `rateWas`，
  // 语义见 vendor/workbuddy 的 `priceOf`：rate 是 credits 倍数，x0.00 即免费）。
  const enabled = catalog.filter(row => row.enabled)
  const badges = rateBadgeIndex(enabled)
  const noTools = new Set(enabled.filter(row => row.supportsToolCall === false).map(row => row.id))
  const models = enabled.map(row => workBuddyModelDescriptor(row, providerId, endpoint))

  const wrapStream = createRequestContextStreamWrapper(requestContext, {
    beforeStart(options) {
      if (noTools.has(options.model) && usesTools(options)) {
        throw LlmError.fromFailure({ code: 'UNSUPPORTED_CONTENT', message: '此 WorkBuddy 模型不支持工具调用。请选用支持工具的模型，或发起不带工具的对话。' })
      }
    },
  })

  const streamFor = method => (model, context, options) => {
    const request = requestContext.getStore()
    return streams[model.api][method](model, context, {
      ...options,
      async fetch(input, init) {
        const isRequest = typeof Request !== 'undefined' && input instanceof Request
        const upstreamSignal = init?.signal ?? (isRequest ? input.signal : undefined)
        const signal = mergeAbortSignals(options?.signal, upstreamSignal)
        signal?.throwIfAborted()
        const url = new URL(isRequest ? input.url : input)
        const native = model.api === 'anthropic-messages'
        const path = native ? '/v1/messages' : '/v2/chat/completions'
        if (url.origin !== endpoint || url.pathname !== path) throw new Error('WorkBuddy 请求地址无效')
        const headers = new Headers(init?.headers ?? (isRequest ? input.headers : undefined))
        if (request?.sessionId != null) headers.set(sessionHeader, String(request.sessionId).slice(0, 128))
        let body = init?.body
        if (!native && request?.reasoningEffort === 'off') {
          const { body: rawBody, parsed } = await parseJsonRequestBody(init, input, isRequest)
          body = parsed ? JSON.stringify({ ...parsed, reasoning_effort: 'none' }) : rawBody
        }
        // 把**真实当前模型**交给宿主：选号（低余额排后、同模型限流避让）必须知道
        // 这次出站是哪个模型，不能用目录来源账号或上一次请求的模型代替。
        const fetch = await getFetch(model.id)
        return fetch(input, { ...init, headers, ...(signal ? { signal } : {}), ...(body === undefined ? {} : { body }) })
      },
    })
  }
  return assembleBadgedPiAiAdapter({
    assemblePiAiAdapter,
    options: {
      providerId, displayName: 'WorkBuddy', apiKeyName: 'WorkBuddy 登录',
      models, get, wrapStream,
      resolveCredential: async () => 'workbuddy',
      configuredMaxTokens: new Map(models.map(model => [model.id, model.maxTokens])),
      modelEfforts: new Map(catalog.map(row => [row.id, row.effectiveEffort])),
      api: { stream: streamFor('stream'), streamSimple: streamFor('streamSimple') },
    },
    badgeFor: id => badges.get(id),
  })
}
