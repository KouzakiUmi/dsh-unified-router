// 自管多账号渠道共用的推理适配器装配器：
// 支持标准 OpenAI Completions / OpenAI Responses / Anthropic Messages，
// 以及渠道自定义流式协议（spec.stream）；多账号按健康队列轮询，单号失败可自动回退。
import { AsyncLocalStorage } from 'node:async_hooks'
import { PLAN_EFFORTS } from './sensenova-params.js'
import { parseRetryAfterMs } from './retry-after.js'
import { rateBadgeFromRow, rateBadgeIndex, withListedRateBadges } from './rate-badge.js'

/** 低余额换号的冷却窗口：与未识别失败兜底同口径（5 分钟，到期自动恢复）。 */
const LOW_BALANCE_COOLDOWN_MS = 5 * 60_000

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

// 选号阶段已知道最早解封时间，直接返回本地 429；不能把它当成传输故障再发一次。
export class ManagedPoolCooldown extends Error {
  constructor(title, retryMs) {
    super(`${title}：当前可用账号仍在限流中`)
    this.status = 429
    this.retryAfterMs = retryMs
  }
  response() {
    return Response.json({ error: { message: this.message } }, {
      status: 429, headers: { 'retry-after': String(Math.ceil(this.retryAfterMs / 1000)) },
    })
  }
}

function replayableBody(input, init) {
  const body = init?.body ?? (input instanceof Request ? input.body : null)
  // Request.body 与直接传入的流都是一次性输入，不能靠反复 clone/tee 实现换号。
  return body == null || typeof body === 'string' || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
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
  const rateLimitAttempts = Number.isInteger(spec.rateLimitAccountAttempts)
    ? Math.min(8, Math.max(1, spec.rateLimitAccountAttempts)) : 3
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
    // 生命周期跟随这一条流。只收尾实际返回响应的传输，不能重新选号。
    const scope = { request: options, onStreamEnd: null }
    try {
      while (true) {
        const next = await requestContext.run(scope, () => iterator.next())
        if (next.done) return
        yield next.value
      }
    } finally {
      try { await iterator.return?.() }
      finally { await scope.onStreamEnd?.() }
    }
  }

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
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? options?.signal
        signal?.throwIfAborted()
        const tried = new Set()
        // 流内账号级拒单（HTTP 200 的流里才报额度耗尽，如千问办公点数不足）：
        // 渠道传输层在**尚未向宿主投递任何字节**时经 context.onQuotaRefusal(refusal)
        // 请求换号。这里按既有 429 换号口径冷却该账号、在剩余候选里重放同一请求；
        // 返回新响应表示已换号（调用方丢弃旧流、续读新流），null 表示不换
        // （已投递、预算耗尽、请求体不可重放或池耗尽），只冷却供下次选号避开。
        let streamAttempt = 0
        let lowBalanceAttempt = 0
        // 低余额换号用兜底冷却窗口（余额不是上游明示的限流，不能冒充
        // 「冷却到每日重置」；到期自动恢复，读数刷新后自然纠正）。
        const rotateInStream = async (transport, refusal, lowBalance) => {
          // 低余额换号只在判据证实「该账号已知余额 < 50」时发生；
          // 判据缺席或余额充足保持原错误（未分类错误不盲目重放）。
          if (lowBalance && lowBalanceAccount?.(spec.id, transport.accountId) !== true) return null
          const delay = parseRetryAfterMs(refusal?.headers?.get?.('retry-after'))
            ?? (lowBalance ? LOW_BALANCE_COOLDOWN_MS : 60_000)
          const refusalScope = !lowBalance && refusal?.status === 429 && scopedRateLimits
            ? spec.rateLimitScope(refusal) : 'account'
          const accountLimited = refusalScope === 'account' || refusalScope === 'account-model'
          // 当前账号已被证实拒单/低余额：先冷却，再判断是否还有重放预算。
          // 否则预算耗尽或请求体不可重放时，坏号不会留下冷却标记。
          transport.markRateLimited?.(delay, accountLimited ? refusalScope : 'provider')
          transport.noteSuccess?.()
          if (!accountLimited) return null
          // 低余额换号是独立预算：不与额度拒单/限流的重放预算混用。
          const budget = lowBalance ? lowBalanceAttempt : streamAttempt
          if (budget + 1 >= rateLimitAttempts || spec.retryRateLimited === false
              || !replayableBody(input, init) || signal?.aborted) return null
          const candidate = await selectTransport(model.id, request, tried).catch(() => null)
          if (signal?.aborted || !candidate || tried.has(candidate.accountId)) return null
          if (lowBalance) lowBalanceAttempt += 1
          else streamAttempt += 1
          tried.add(candidate.accountId)
          if (scope && typeof candidate.onStreamEnd === 'function') scope.onStreamEnd = () => candidate.onStreamEnd()
          const response = await candidate.fetch(input, init, {
            model, row, request, context,
            onQuotaRefusal: next => rotateInStream(candidate, next),
            onLowBalanceFailure: () => rotateInStream(candidate, null, true),
          })
            .catch(() => null) // 换号失败不影响当前流按拒单收尾
          if (response?.status === 429) {
            const delay = parseRetryAfterMs(response.headers?.get?.('retry-after')) ?? 60_000
            const scope = scopedRateLimits ? spec.rateLimitScope(response) : 'account-model'
            const accountLimited = scope === 'account' || scope === 'account-model'
            try { await response.body?.cancel?.() } catch {}
            if (!accountLimited) {
              candidate.markRateLimited?.(delay, 'provider')
              candidate.noteSuccess?.()
              return null
            }
            return rotateInStream(candidate, response, false)
          }
          return response
        }
        let nextTransport
        try { nextTransport = await selectTransport(model.id, request, tried) } catch (err) {
          signal?.throwIfAborted()
          if (err instanceof ManagedPoolCooldown) return err.response()
          throw err
        }
        // 每轮排除已试账号；只有明确限流消耗限流预算，池耗尽则保留最后可读的响应。
        let attempt = 0
        while (attempt < rateLimitAttempts) {
          signal?.throwIfAborted()
          const transport = nextTransport
          tried.add(transport.accountId)
          // 本机模型运行时使用同一 PiAI 消息/DSH 工具声明，不把已有历史压成一条 prompt。
          let response
          try {
            response = await transport.fetch(input, init, {
              model, row, request, context,
              onQuotaRefusal: refusal => rotateInStream(transport, refusal),
              // 流内**未分类**错误（如「流式请求错误」/提前中断）：该账号已知
              // 余额 < 50 时按用户要求默认换号重试，不等跨请求的 5 次兜底。
              onLowBalanceFailure: () => rotateInStream(transport, null, true),
            })
          } catch (err) {
            signal?.throwIfAborted()
            if (err instanceof ManagedPoolCooldown) return err.response()
            throw err
          }
          if (scope && typeof transport.onStreamEnd === 'function') scope.onStreamEnd = () => transport.onStreamEnd()
          if (signal?.aborted) { void response?.body?.cancel().catch(() => {}); signal.throwIfAborted() }
          // 账号级永久失败（如 AStudio 的 API_KEY_DISABLED）：渠道声明 `accountFailure`
          // 时按它给的窗口冷却该账号并换号，避免池里一个坏号把整轮对话打成 401。
          let dead = null
          if (typeof spec.accountFailure === 'function') {
            try { dead = await spec.accountFailure(response, { modelId: model.id }) } catch { dead = null }
          }
          if (response?.status === 429 || dead) {
            transport.noteSuccess?.() // 专属限流/账号失败路径：清零未识别兜底计数
            let mayRetry = true
            if (response?.status === 429) {
              const delay = parseRetryAfterMs(response.headers?.get?.('retry-after')) ?? 60_000
              const scope = scopedRateLimits ? spec.rateLimitScope(response) : 'account-model'
              const accountLimited = scope === 'account' || scope === 'account-model'
              transport.markRateLimited?.(delay, accountLimited ? scope : 'provider')
              mayRetry = accountLimited && spec.retryRateLimited !== false
              attempt += 1
            } else {
              transport.markRateLimited?.(dead.retryMs ?? 600_000)
            }
            if (attempt < rateLimitAttempts && mayRetry && replayableBody(input, init)) {
              // 先确认池内确有下一个可用账号，再取消当前响应体；单账号或池耗尽时保留原始响应体可读。
              const candidate = await selectTransport(model.id, request, tried).catch(() => null)
              if (signal?.aborted) { void response.body?.cancel().catch(() => {}); signal.throwIfAborted() }
              if (candidate && !tried.has(candidate.accountId)) {
                try { await response.body?.cancel?.() } catch {}
                nextTransport = candidate
                continue
              }
            }
          } else if (response && response.status >= 400 && !transport.isLocalRejection?.(response)) {
            const retryableServer = spec.retryServerErrors === true && transport.isRetryableServerError?.(response) === true
            if (retryableServer) {
              // 渠道显式声明的 5xx（QuWork 502 等）发生在任何流输出之前，可按账号切换重放。
              attempt += 1
              transport.markRateLimited?.(60_000, 'account')
              transport.noteSuccess?.()
              if (attempt < rateLimitAttempts && replayableBody(input, init)) {
                const candidate = await selectTransport(model.id, request, tried).catch(() => null)
                if (signal?.aborted) { void response.body?.cancel().catch(() => {}); signal.throwIfAborted() }
                if (candidate && !tried.has(candidate.accountId)) {
                  try { await response.body?.cancel?.() } catch {}
                  nextTransport = candidate
                  continue
                }
              }
            } else {
              // 兜底：429 以外的未识别失败（400/403/5xx 等，含未被分类识别的额度耗尽）
              // 到阈值仍可冷却账号供下一次独立请求选号。显式作用域渠道只有上面已经
              // 证实的拒单才准重发本轮：5xx 也可能是已执行请求的回包丢失/格式不符。
              // 未声明作用域的老渠道保留原兜底；池耗尽时保留原始响应体可读。
              // 例外（用户要求 2026-12-13）：该账号**已知余额 < 50** 时不等阈值，
              // 立即冷却换号 —— 低余额是快照证实的账号事实，不是盲目重放。
              const lowBalance = lowBalanceAccount?.(spec.id, transport.accountId) === true
              const cooled = lowBalance || transport.noteFailure?.() === true
              if (lowBalance) transport.markRateLimited?.(LOW_BALANCE_COOLDOWN_MS, 'account')
              // 与流内换号一致，明确禁用重试时只冷却，不能用低余额重放本次请求。
              if (cooled && spec.retryRateLimited !== false && (!scopedRateLimits || lowBalance) && replayableBody(input, init)) {
                const candidate = await selectTransport(model.id, request, tried).catch(() => null)
                if (signal?.aborted) { void response.body?.cancel().catch(() => {}); signal.throwIfAborted() }
                if (candidate && !tried.has(candidate.accountId)) {
                  try { await response.body?.cancel?.() } catch {}
                  nextTransport = candidate
                  continue
                }
              }
            }
          } else if (response?.ok) {
            transport.noteSuccess?.()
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
    ...(scopedRateLimits || spec.retryModelCall === false ? { retryPolicy: { mode: 'normal', maxRetries: 0 } } : {}),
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
