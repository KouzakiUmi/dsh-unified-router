import { ManagedPoolCooldown } from '../managed-llm.js'
import { parseRetryAfterMs } from '../retry-after.js'
import { quotaExhaustedMessage } from '../quota-refusal.js'
import { nextChinaMidnight } from '../quota-evidence.js'
import { QUWORK_BASE_URL } from './quwork-models.js'
import { isSseResponse, readSseFrames } from './sse-frames.js'

const ENDPOINT = `${QUWORK_BASE_URL}/chat/completions`
const MAX_BODY_BYTES = 64 * 1024 * 1024
const encoder = new TextEncoder()
const messages = {
  400: '请求参数不受支持，请检查模型配置',
  401: '模型凭据无效，请检查授权',
  402: '请在 QuWork 确认账号额度',
  403: '请求被拒绝，请在 QuWork 确认模型权限',
  404: '找不到请求的模型，请刷新目录',
  408: '请求超时，请检查本轮任务状态',
  413: '请求过大，请缩短对话或减少附件',
  422: '模型无法处理当前请求，请检查输入',
  429: '请求受到限制，请稍后再试',
}

function failure(status, message = messages[status] ?? '模型服务暂时不可用', retryAfter) {
  const headers = { 'x-should-retry': 'false' }
  if (status === 429 && parseRetryAfterMs(retryAfter) !== undefined) headers['retry-after'] = retryAfter
  return Response.json({ error: { message: `QuWork：${message}` } }, { status, headers })
}

// 明确说积分 / 额度用完的拒单（上游正文窄匹配）：账号级 429 + 日界冷却，交给上层换号。
export const quWorkQuotaRefusals = new WeakSet()
function quotaRefusal() {
  const retryMs = Math.max(1, nextChinaMidnight(Date.now()) - Date.now())
  const refusal = Response.json({ error: { message: 'QuWork：当前账号积分不足或额度受限，已切换账号或稍后重试。' } }, {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': String(Math.ceil(retryMs / 1000)), 'x-should-retry': 'false' },
  })
  quWorkQuotaRefusals.add(refusal)
  return refusal
}

// 读取 Request 输入或非流式 JSON 回复时限制实际字节数，取消期间不再等待下一块。
async function readBody(body, signal) {
  const reader = body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const chunks = []
    let size = 0
    for (;;) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
      size += value.byteLength
      if (size > MAX_BODY_BYTES) throw new Error('QuWork 请求或回复过大')
      chunks.push(value)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

// 只给 SDK 传递成功的 OpenAI 数据。即使是 HTTP 200，错误帧和非 JSON 文案也要脱敏。
function completion(data) {
  const value = JSON.parse(data)
  if (value?.error != null || !Array.isArray(value?.choices) ||
      value.choices.some(choice => !choice || typeof choice !== 'object' || choice.error != null)) return null
  const { id, object, created, model, choices, usage, system_fingerprint } = value
  return { id, object, created, model, choices, usage, system_fingerprint }
}

const hasOutput = data => data.choices.some(choice => {
  const delta = choice?.delta
  return (typeof delta?.content === 'string' && delta.content) || (Array.isArray(delta?.content) && delta.content.length > 0)
    || delta?.reasoning_content || delta?.reasoning || (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0)
    || delta?.function_call != null || choice?.message != null || choice?.finish_reason
    || (typeof choice?.text === 'string' && choice.text)
})

async function* chunks(body, signal, onRetryable) {
  let received = false
  let finished = false
  let emitted = false
  // 替代流（换号重放）逐块透传：传输层交回的是已规范化的 SSE。
  const passthrough = async function* (next) {
    if (!next?.ok || !next.body) {
      try { await next?.body?.cancel?.() } catch {}
      return false
    }
    const reader = next.body.getReader()
    const abortReader = () => { void reader.cancel().catch(() => {}) }
    if (signal?.aborted) abortReader()
    else signal?.addEventListener('abort', abortReader, { once: true })
    try {
      while (true) {
        const step = await reader.read()
        signal?.throwIfAborted()
        if (step.done) break
        yield step.value
      }
    } finally {
      signal?.removeEventListener('abort', abortReader)
      try { await reader.cancel().catch(() => {}) } catch {}
      try { reader.releaseLock() } catch {}
    }
    return true
  }
  // 尚未产出任何正文/工具字节时才请求替代流；已产出或没有备号时输出固定错误帧。
  const fail = async function* () {
    if (!emitted && typeof onRetryable === 'function') {
      const next = await onRetryable(signal).catch(() => null)
      if (next?.body) {
        const forwarded = yield* passthrough(next)
        if (forwarded) return
      }
    }
    yield encoder.encode('data: {"error":{"message":"QuWork：模型回复异常或提前中断"}}\n\n')
  }
  try {
    for await (const frame of readSseFrames(body, { signal, frameTooLarge: () => new Error() })) {
      if (frame.event === 'error') throw new Error()
      if (!frame.data.trim()) continue
      if (frame.data.trim() === '[DONE]') {
        if (!received) break
        yield encoder.encode('data: [DONE]\n\n')
        return
      }
      const data = completion(frame.data)
      if (!data) throw new Error()
      received ||= data.choices.length > 0
      finished ||= data.choices.some(choice => choice.finish_reason)
      emitted ||= hasOutput(data)
      yield encoder.encode(`data: ${JSON.stringify(data)}\n\n`)
    }
    if (finished) return
  } catch {
    signal.throwIfAborted()
  }
  yield* fail()
}

// SDK 提前停止消费时，先取消正在等待的上游 read，再结束迭代器。
function streamBody(body, signal, onRetryable) {
  const consumer = new AbortController()
  const iterator = chunks(body, AbortSignal.any([signal, consumer.signal]), onRetryable)
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await iterator.next()
      if (done) controller.close()
      else controller.enqueue(value)
    },
    async cancel() {
      consumer.abort()
      await iterator.return()
      if (!body.locked) await body.cancel().catch(() => {})
    },
  })
}

export function createQuWorkTransport(handle, { modelId } = {}) {
  const local = new WeakSet()
  const retryableServer = new WeakSet()
  function reject(status, message) {
    const response = failure(status, message)
    local.add(response)
    return response
  }
  function serverFailure(status, message, retryAfter) {
    const response = failure(status, message, retryAfter)
    retryableServer.add(response)
    return response
  }
  return {
    isLocalRejection: response => local.has(response),
    isRetryableServerError: response => retryableServer.has(response),
    async fetch(input, init = {}, context = {}) {
      const request = input instanceof Request ? input : null
      const signal = AbortSignal.any([handle.signal, init.signal, request?.signal, context.request?.signal].filter(Boolean))
      signal.throwIfAborted()
      if ((request?.url ?? String(input)) !== ENDPOINT || (init.method ?? request?.method) !== 'POST') {
        return reject(400, '请求地址或方法无效')
      }
      let body, payload
      try {
        body = init.body ?? await readBody(request?.body, signal)
        if (typeof body !== 'string' || Buffer.byteLength(body) > MAX_BODY_BYTES) return reject(400)
        payload = JSON.parse(body)
        const expected = modelId ?? context.model?.id ?? context.row?.id
        if (!expected || payload?.model !== expected || !Array.isArray(payload.messages) ||
            [context.model?.id, context.row?.id].some(id => id != null && id !== expected)) return reject(400)
      } catch {
        signal.throwIfAborted()
        return reject(400)
      }
      let key
      try {
        key = (await handle.getCredential())?.modelKey
        signal.throwIfAborted()
        if (typeof key !== 'string' || !/^[!-~]{1,8192}$/.test(key)) return reject(401)
        const current = await handle.isRouteCurrent()
        signal.throwIfAborted()
        if (!current) return reject(403, '模型、账号或提供方已停用，请检查设置')
      } catch {
        signal.throwIfAborted()
        return reject(503, '无法确认当前账号和模型，请检查设置')
      }

      // 复用 pi-ai 构造的请求体，不复制宿主的占位凭据、Cookie 或其他请求头。
      try {
        const response = await handle.fetch(ENDPOINT, {
          method: 'POST', body, signal, credentials: 'omit', redirect: 'error',
          headers: new Headers({ authorization: `Bearer ${key}`, 'content-type': 'application/json' }),
        })
        const wrongTarget = response.redirected || (response.url && response.url !== ENDPOINT)
        if (signal.aborted || wrongTarget || response.status !== 200) {
          let exhaustedText = ''
          if (!wrongTarget && response.status >= 400 && response.status < 500
            && response.status !== 401 && response.status !== 429) {
            try { exhaustedText = await response.clone().text() } catch { /* 读不到正文就按原状态处理 */ }
          }
          void response.body?.cancel().catch(() => {})
          signal.throwIfAborted()
          if (wrongTarget || response.status < 400) return failure(502)
          if (quotaExhaustedMessage(exhaustedText)) return quotaRefusal()
          if (response.status >= 500 && response.status < 600) return serverFailure(response.status, undefined, response.headers.get('retry-after'))
          return failure(response.status, undefined, response.headers.get('retry-after'))
        }
        if (!response.body) return failure(502)
        if (isSseResponse(response)) {
          return new Response(streamBody(response.body, signal, context.onRetryableStreamFailure), {
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          })
        }
        if (payload.stream === true || !/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
          void response.body.cancel().catch(() => {})
          return failure(502, '模型返回了无法识别的回复')
        }
        const data = completion(await readBody(response.body, signal))
        return data?.choices.length ? Response.json(data) : failure(502)
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof ManagedPoolCooldown) throw error
        // 网络错误 / 超时：尚未收到任何响应，按可重试服务器失败交给装配层换号。
        return serverFailure(502, '请求未完成，请检查网络及本轮任务状态')
      }
    },
  }
}
