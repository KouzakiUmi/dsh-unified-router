// 一次推理只有一个选号集合。HTTP 和流内信封只是同一次请求的不同拒单位置，
// 不能各自重置次数；明确额度拒单与低余额兜底则分别计数。
import { parseRetryAfterMs } from './retry-after.js'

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
  const remaining = { quota: attempts - 1, low: attempts - 1, fallback: attempts - 1 }
  const tried = new Set()
  const isLow = transport => lowBalanceAccount?.(spec.id, transport.accountId, { model: row, balanceForModel: spec.balanceForModel }) === true
  const select = () => selectTransport(model.id, request, tried)

  // 即使已经输出、没有备号、禁止重放或次数用尽，也要记住明确拒单的作用域。
  function observeLimit(transport, refusal) {
    const kind = scoped ? spec.rateLimitScope(refusal) : 'account-model'
    const account = kind === 'account' || kind === 'account-model'
    const delay = parseRetryAfterMs(refusal.headers?.get?.('retry-after')) ?? 60_000
    transport.markRateLimited?.(delay, account ? kind : 'provider')
    transport.noteSuccess?.()
    return account
  }

  async function next(transport, reason, active) {
    if (!reason || !replayable || active?.aborted || (spec.retryRateLimited === false && reason !== 'server')) return null
    const budget = reason === 'server' ? 'quota' : reason
    if (!remaining[budget]) return null
    let candidate
    try { candidate = await select() } catch { return null }
    if (active?.aborted || !candidate || tried.has(candidate.accountId)) return null
    // 预选不会冷却。失败后也先找得到替代，不能因余额低把唯一可用号或全低池锁死。
    if (reason === 'low') {
      if (!isLow(transport)) return null
      if (!isLow(candidate)) transport.markRateLimited?.(5 * 60_000, 'account')
    }
    remaining[budget]--
    return candidate
  }

  async function classify(transport, response) {
    if (response?.ok) { transport.noteSuccess?.(); return null }
    if (!response || transport.isLocalRejection?.(response)) return null
    if (response.status === 429) return observeLimit(transport, response) ? 'quota' : null
    if (spec.accountFailure) {
      let dead
      try { dead = await spec.accountFailure(response, { modelId: model.id }) } catch { return null }
      if (dead) {
        transport.noteSuccess?.()
        transport.markRateLimited?.(dead.retryMs ?? 600_000)
        return 'fallback'
      }
    }
    if (response.status < 400 || [401, 403].includes(response.status) || transport.isFinalRejection?.(response)) return null
    if (spec.retryServerErrors === true && transport.isRetryableServerError?.(response) === true) {
      transport.markRateLimited?.(60_000, 'account')
      transport.noteSuccess?.()
      return 'server'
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
        try { return await send(other, consumerSignal) } catch { return null }
      }
      const response = await current.fetch(input, active && active !== init?.signal ? { ...init, signal: active } : init, {
        model, row, request, context,
        onQuotaObserved: refusal => observeLimit(current, refusal),
        onQuotaRefusal: (refusal, consumer) => observeLimit(current, refusal) ? replace('quota', consumer) : null,
        onLowBalanceFailure: consumer => isLow(current) ? replace('low', consumer) : null,
      })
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
