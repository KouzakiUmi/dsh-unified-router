const observeLimit = 262_144

export function pclRequestStats(bytes, expectedModel) {
  const oversized = bytes.byteLength > observeLimit
  if (oversized && expectedModel === undefined) return {}
  let data
  try { data = JSON.parse(new TextDecoder().decode(bytes)) } catch {}
  if (expectedModel !== undefined && data?.model !== expectedModel) throw new Error('PCL：模型不匹配')
  if (oversized || !data) return {}
  const messages = Array.isArray(data.messages) ? data.messages : data.input
  return {
    ...(typeof data.model === 'string' ? { model: data.model } : {}),
    ...(Array.isArray(messages) ? { message_count: messages.length } : {}),
    ...(Array.isArray(data.tools) ? { tool_count: data.tools.length } : {}),
  }
}

export function pclResponseStats(contentType) {
  const decoder = new TextDecoder()
  const events = contentType.includes('text/event-stream')
  const stats = { response_bytes: 0 }
  let pending = ''
  let oversized = false

  function note(key, value) {
    if (Number.isFinite(value) && value >= 0) stats[key] = Math.max(stats[key] ?? 0, value)
  }

  function observe(line) {
    if (oversized || line.length > observeLimit || (events && !line.startsWith('data:'))) return
    let frame
    try { frame = JSON.parse(events ? line.slice(5).trim() : line) } catch { return }
    const usage = frame?.usage || frame?.response?.usage || frame?.message?.usage
    if (usage) {
      note('inputTokens', usage.input_tokens ?? usage.prompt_tokens)
      note('outputTokens', usage.output_tokens ?? usage.completion_tokens)
      note('cachedInputTokens', usage.cache_read_input_tokens ?? usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens)
      note('cacheCreationInputTokens', usage.cache_creation_input_tokens)
      note('reasoningTokens', usage.output_tokens_details?.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens)
      note('totalTokens', usage.total_tokens)
    }
    const reason = frame?.delta?.stop_reason || frame?.stop_reason || frame?.choices?.[0]?.finish_reason || frame?.response?.status
    if (typeof reason === 'string') stats.finish_reason = reason
    if (frame?.error || frame?.type === 'error' || frame?.type === 'response.failed') stats.error_type = 'provider_error'
  }

  function accept(text) {
    pending += text
    if (events) {
      let end
      while ((end = pending.indexOf('\n')) !== -1) {
        observe(pending.slice(0, end))
        pending = pending.slice(end + 1)
        oversized = false
      }
    }
    if (pending.length > observeLimit) {
      pending = ''
      oversized = true
    }
  }

  return {
    push(bytes) {
      stats.response_bytes += bytes.byteLength
      accept(decoder.decode(bytes, { stream: true }))
    },
    finish() {
      accept(decoder.decode())
      observe(pending)
      pending = ''
      return { ...stats }
    },
  }
}

export function observePclStream(response, signal, done) {
  const headers = new Headers(response.headers)
  const points = headers.get('x-phanthy-cost-points')
  const cost = points !== null && Number.isFinite(Number(points)) && Number(points) >= 0 ? { cost_points: Number(points) } : {}
  const stats = pclResponseStats(headers.get('content-type') ?? '')
  for (const key of ['content-encoding', 'content-length', 'transfer-encoding', 'connection']) headers.delete(key)
  const reader = response.body?.getReader()
  let ended = false
  let controller
  const finish = error => {
    if (ended) return
    ended = true
    signal?.removeEventListener('abort', abort)
    done({ status: response.status, ...cost, ...stats.finish(), ...(error ? { error_type: error } : {}) })
  }
  const abort = () => {
    if (ended) return
    finish('cancelled')
    controller.error(signal.reason)
    void reader.cancel(signal.reason).catch(() => {})
  }
  if (!reader) {
    finish()
    return response
  }
  const stream = new ReadableStream({
    start(target) {
      controller = target
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
    },
    async pull(target) {
      try {
        const next = await reader.read()
        if (ended) return
        if (next.done) {
          finish()
          target.close()
        } else {
          stats.push(next.value)
          target.enqueue(next.value)
        }
      } catch {
        if (ended) return
        finish('stream_error')
        target.error(new Error('PCL：响应流中断，本次未重试'))
      }
    },
    cancel(reason) {
      finish('cancelled')
      return reader.cancel(reason).catch(() => {})
    },
  })
  return new Response(stream, { status: response.status, headers })
}
