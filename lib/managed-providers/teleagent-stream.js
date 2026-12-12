import { isSseResponse, readSseFrames } from './sse-frames.js'

const encoder = new TextEncoder()
const frame = data => encoder.encode('data: ' + (typeof data === 'string' ? data : JSON.stringify(data)) + '\n\n')
const failure = message => frame({ error: { message } })
const count = v => Number.isSafeInteger(v) && v >= 0
const sessionError = code => String(code) === '40115' || String(code) === '40108'
export const loginRequired = 'TeleAgent 登录会话已失效，请重新登录该账号。'

function usageSnapshot(value) {
  if (![value?.prompt_tokens, value?.completion_tokens, value?.total_tokens].every(count)) return null
  const result = {
    prompt_tokens: value.prompt_tokens, completion_tokens: value.completion_tokens, total_tokens: value.total_tokens,
  }
  for (const key of ['prompt_cache_hit_tokens', 'prompt_cache_miss_tokens']) {
    if (count(value[key])) result[key] = value[key]
  }
  const reasoning = value.completion_tokens_details?.reasoning_tokens
  if (count(reasoning)) result.completion_tokens_details = { reasoning_tokens: reasoning }
  const cached = value.prompt_tokens_details?.cached_tokens ?? result.prompt_cache_hit_tokens
  if (count(cached)) result.prompt_tokens_details = { cached_tokens: cached }
  return result
}

// 每帧 usage 都是快照。正文与工具调用即时转发，最后一份有效统计只在正常终止时交给宿主一次。
async function* normalized(body, signal, release) {
  let usage, last, finished = false
  try {
    for await (const event of readSseFrames(body, { signal, frameTooLarge: () => new Error() })) {
      const data = event.data.trim()
      if (!data) continue
      if (data === '[DONE]' && event.event !== 'error') {
        if (!finished) break
        if (usage) yield frame({ ...last, choices: [], usage })
        release?.(true)
        yield frame('[DONE]')
        return
      }
      const chunk = JSON.parse(data)
      if (event.event === 'error' || chunk?.error != null || !Array.isArray(chunk?.choices)) {
        yield failure(sessionError(chunk?.error?.code ?? chunk?.code) ? loginRequired : 'TeleAgent 未完成本次请求，请核对任务状态。')
        return
      }
      if (chunk.choices.some(c => !c || typeof c !== 'object')) break
      const { id, object, created, model } = chunk
      last = { id, object, created, model }
      usage = usageSnapshot(chunk.usage) ?? usage
      if (chunk.choices.length) {
        finished ||= chunk.choices.some(c => typeof c.finish_reason === 'string' && c.finish_reason.length > 0)
        yield frame({ ...last, choices: chunk.choices })
      }
    }
  } catch {
    signal?.throwIfAborted()
  } finally {
    release?.()
  }
  yield failure('TeleAgent 回复中断，用量待核对。此次请求未自动重发。')
}

export async function teleAgentResponse(response, signal, release) {
  signal?.throwIfAborted()
  if (response.ok && response.body && isSseResponse(response)) {
    const stop = new AbortController()
    const frames = normalized(response.body, signal ? AbortSignal.any([signal, stop.signal]) : stop.signal, release)
    return new Response(new ReadableStream({
      async pull(controller) {
        const { value, done } = await frames.next()
        if (done) controller.close()
        else controller.enqueue(value)
      },
      cancel(reason) {
        stop.abort(reason)
        release?.()
        return frames.return()
      },
    }), {
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    })
  }
  const error = await response.json().catch(() => null)
  signal?.throwIfAborted()
  const expired = response.status === 401 || sessionError(error?.error?.code ?? error?.code)
  const limited = response.status === 429
  const message = expired ? loginRequired : limited ? 'TeleAgent 请求受限，请稍后重试。' : 'TeleAgent 未返回可用的流式响应，请核对任务状态。'
  return Response.json({ error: { message } }, { status: expired ? 401 : limited ? 429 : 502 })
}
