// 一次推理只有一个选号集合。HTTP 和流内信封只是同一次请求的不同拒单位置，
// 不能各自重置次数；明确额度拒单与低余额兜底则分别计数。
import { parseRetryAfterMs } from './retry-after.js'
import { quotaExhaustedMessage } from './quota-refusal.js'
import { nextChinaMidnight } from './quota-evidence.js'

// 可重试失败的默认冷却窗口：额度按 UTC+8 自然日重置，其余为短窗口。
const DEFAULT_RETRY_AFTER_MS = 60_000
const SERVER_COOLDOWN_MS = 60_000
const NETWORK_COOLDOWN_MS = 60_000
const AUTH_COOLDOWN_MS = 5 * 60_000

const isAuthFailure = response => response.status === 401 || response.status === 403

// 明确说积分 / 额度用完的非 429 响应（400/402/403 等）：只认文案，不按状态码猜。
async function exhaustedRefusal(response) {
  // HTTP 402 Payment Required 本身就是额度/计费拒绝；其余状态只认明确文案。
  if (response.status !== 402) {
    let text = ''
    try { text = await response.clone().text() } catch { return null }
    if (!quotaExhaustedMessage(text)) return null
  }
  const retry = parseRetryAfterMs(response.headers?.get?.('retry-after'))
  const delay = retry ?? Math.max(DEFAULT_RETRY_AFTER_MS, nextChinaMidnight(Date.now()) - Date.now())
  return { delay }
}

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

const cancel = response => { void response?.body?.cancel().catch(() => {}) }
const abortIfStopped = (signal, response) => {
  if (!signal?.aborted) return
  cancel(response)
  signal.throwIfAborted()
}

export async function sendManagedRequest({ spec, selectTransport, lowBalanceAccount, scope, model, row, context, input, init, signal }) {
  const request = scope?.request
  const body = init?.body ?? (input instanceof Request ? input.body : null)
  const replayable = body == null || typeof body === 'string' || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
  const scoped = typeof spec.rateLimitScope === 'function'
  const attempts = Number.isInteger(spec.rateLimitAccountAttempts) ? Math.min(8, Math.max(1, spec.rateLimitAccountAttempts)) : 3
  const remaining = {
    quota: attempts - 1, rate: attempts - 1, server: attempts - 1,
    auth: attempts - 1, network: attempts - 1, low: attempts - 1, fallback: attempts - 1,
  }
  const tried = new Set()
  const isLow = transport => lowBalanceAccount?.(spec.id, transport.accountId, {
    model: row, balanceForModel: spec.balanceForModel, quotaStateForModel: spec.quotaStateForModel,
  }) === true
  const select = () => selectTransport(model.id, request, tried)

  // 即使已经输出、没有备号、禁止重放或次数用尽，也要记住明确拒单的作用域。
  // provider 级频控也换号，但只冷却当前账号×模型，不锁整个池。
  function observeLimit(transport, refusal) {
    const kind = scoped ? spec.rateLimitScope(refusal) : 'account-model'
    const account = kind === 'account' || kind === 'account-model'
    const delay = parseRetryAfterMs(refusal.headers?.get?.('retry-after')) ?? DEFAULT_RETRY_AFTER_MS
    // 声明不因 provider 级频控换号的渠道保留原有作用域冷却（停用/研究性渠道的既有契约）。
    if (!account && spec.retryProviderRateLimit === false) {
      transport.markRateLimited?.(delay, 'provider')
      transport.noteSuccess?.()
      return null
    }
    transport.markRateLimited?.(delay, account ? kind : 'account-model')
    transport.noteSuccess?.()
    return account ? 'quota' : 'rate'
  }

  async function next(transport, reason, active) {
    if (!reason || !replayable || active?.aborted) return null
    // retryRateLimited:false 只禁止额度/限流换号；服务器、网络、鉴权与兜底失败仍可换号。
    if (spec.retryRateLimited === false && (reason === 'quota' || reason === 'rate')) return null
    if (!remaining[reason]) return null
    let candidate
    try { candidate = await select() } catch { return null }
    if (active?.aborted || !candidate || tried.has(candidate.accountId)) return null
    // 预选不会冷却。失败后也先找得到替代，不能因余额低把唯一可用号或全低池锁死。
    if (reason === 'low') {
      if (!isLow(transport)) return null
      if (!isLow(candidate)) transport.markRateLimited?.(5 * 60_000, 'account')
    }
    remaining[reason]--
    return candidate
  }

  async function classify(transport, response) {
    if (response?.ok) { transport.noteSuccess?.(); return null }
    if (!response || transport.isLocalRejection?.(response)) return null
    if (response.status === 429) return observeLimit(transport, response)
    if (spec.accountFailure) {
      let dead
      try { dead = await spec.accountFailure(response, { modelId: model.id }) } catch { return null }
      if (dead) {
        transport.noteSuccess?.()
        transport.markRateLimited?.(dead.retryMs ?? 600_000, 'account')
        return 'fallback'
      }
    }
    if (response.status < 400 || transport.isFinalRejection?.(response)) return null
    // 明确说积分 / 额度用尽的非 429 拒单：账号级冷却并换号（未声明额度码的渠道也能识别）。
    if (spec.retryQuotaText !== false && response.status >= 400 && response.status < 500 && response.status !== 401) {
      const exhausted = await exhaustedRefusal(response)
      if (exhausted) {
        transport.markRateLimited?.(exhausted.delay, 'account')
        transport.noteSuccess?.()
        return 'quota'
      }
    }
    // 凭据过期 / 账号级权限拒绝：刷新失败后换下一个账号；传输层已标记最终拒绝的不重试。
    if (isAuthFailure(response)) {
      if (spec.retryAuthErrors === false) return null
      transport.markRateLimited?.(AUTH_COOLDOWN_MS, 'account')
      transport.noteSuccess?.()
      return 'auth'
    }
    // 5xx：传输层声明了可重试判定时严格按其结果，否则默认重试；可用 retryServerErrors:false 关闭。
    if (response.status >= 500) {
      const serverRetry = spec.retryServerErrors !== false
        && (typeof transport.isRetryableServerError !== 'function' || transport.isRetryableServerError(response) === true)
      if (serverRetry) {
        // 低余额账号上的 5xx 走低余额兜底（不冷却），避免全低池被连锁锁死。
        if (spec.retryRateLimited !== false && isLow(transport)) return 'low'
        transport.markRateLimited?.(SERVER_COOLDOWN_MS, 'account')
        transport.noteSuccess?.()
        return 'server'
      }
    }
    if (spec.retryRateLimited !== false && isLow(transport)) return 'low'
    return await transport.noteFailure?.() === true && !scoped ? 'fallback' : null
  }

  async function send(transport, active) {
    while (true) {
      active?.throwIfAborted()
      const current = transport
      tried.add(current.accountId)
      // 这个回调可能到下游消费流时才触发。必须绑定本跳账号，不能读可变循环变量。
      const replace = async (reason, consumerSignal = active) => {
        const other = await next(current, reason, consumerSignal)
        if (!other) return null
        if (scope?.onStreamEnd) {
          const releasePrevious = scope.onStreamEnd
          scope.onStreamEnd = null
          releasePrevious()
        }
        try { return await send(other, consumerSignal) } catch (error) {
          if (consumerSignal?.aborted || active?.aborted || signal?.aborted) throw error
          return null
        }
      }
      let response
      try {
        response = await current.fetch(input, active && active !== init?.signal ? { ...init, signal: active } : init, {
          model, row, request, context,
          onQuotaObserved: refusal => observeLimit(current, refusal),
          onQuotaRefusal: (refusal, consumer) => observeLimit(current, refusal) ? replace('quota', consumer) : null,
          onLowBalanceFailure: consumer => isLow(current) ? replace('low', consumer) : null,
          // 流内错误（HTTP 200 之后）：只在尚未向宿主产出任何内容时换号重放。
          onRetryableStreamFailure: consumer => {
            current.markRateLimited?.(SERVER_COOLDOWN_MS, 'account')
            return replace('server', consumer)
          },
        })
      } catch (error) {
        // 取消、本地池冷却与不可重放请求原样抛出；其余网络/超时异常在未收到响应时换号重试。
        if (active?.aborted || signal?.aborted || error instanceof ManagedPoolCooldown) throw error
        if (spec.retryNetworkErrors === false) throw error
        current.markRateLimited?.(NETWORK_COOLDOWN_MS, 'account')
        const other = await next(current, 'network', active)
        if (!other) throw error
        transport = other
        continue
      }
      if (scope) scope.onStreamEnd = current.onStreamEnd ? () => current.onStreamEnd() : null
      abortIfStopped(active, response)
      const reason = await classify(current, response)
      const candidate = await next(current, reason, active)
      abortIfStopped(active, response)
      if (!candidate) return response
      // 池耗尽时保留最后一份可读的响应；只有确定换号后才释放它。
      cancel(response)
      transport = candidate
    }
  }

  try {
    signal?.throwIfAborted()
    return await send(await select(), signal)
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof ManagedPoolCooldown) return error.response()
    throw error
  }
}
