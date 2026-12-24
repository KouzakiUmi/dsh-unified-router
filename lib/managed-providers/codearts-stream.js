import { isSseResponse, MAX_FRAME_CHARS, readSseFrames } from './sse-frames.js'
import { createCodeArtsNameRestorer } from './codearts-tools.js'

const applyNames = (restorer, choice, ci) => restorer ? restorer.choice(choice, ci) : choice

const encoder = new TextEncoder()
const encode = value => encoder.encode(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`)
const gatewayError = { error: { message: 'CodeArts 网关返回了流式请求错误' } }
const malformed = { error: { message: 'CodeArts 网关返回了无法解析的回复' } }
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const hasCalls = value => Array.isArray(value?.tool_calls) && value.tool_calls.length > 0
const hasText = value => typeof value === 'string' && value.length > 0
const reasoningKeys = ['reasoning_content', 'reasoning', 'reasoning_text']
const reasoningKey = value => reasoningKeys.find(key => hasText(value?.[key]))

// 快照不能覆盖已发给 DSH 的字符。先计入同帧显式 delta，只有完整快照确实延长
// 该前缀时才补尾。一个快照不可能超过 SSE 单帧上限；超过后只透传增量，不再留存前缀。
function reconcileText(state, field, part, snapshot) {
  part = typeof part === 'string' ? part : ''
  const prefix = state[field]
  if (prefix === null) return part
  const sent = (prefix ?? '') + part
  if (sent.length > MAX_FRAME_CHARS) { state[field] = null; return part }
  if (hasText(snapshot) && snapshot.length > sent.length && snapshot.startsWith(sent)) {
    state[field] = snapshot
    return part + snapshot.slice(sent.length)
  }
  state[field] = sent
  return part
}

export function normalizeCodeArtsStream(response, { model, signal, toolNames, onRetryableFailure }) {
  if (!response.ok || !response.body) return response
  const sse = isSseResponse(response)
  if (!sse && !/^application\/(?:[\w.-]+\+)?json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')) return response
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  headers.set('content-type', 'text/event-stream')
  const restorer = createCodeArtsNameRestorer(toolNames)
  const body = ReadableStream.from(sse
    ? codeArtsFrames(response.body, { model, signal, restorer, onRetryableFailure })
    : codeArtsJson(response.body, signal, restorer))
  return new Response(body, { status: response.status, statusText: response.statusText, headers })
}

function hasBusinessError(value) {
  return value?.error || (value?.error_code != null && String(value.error_code) !== '0')
}

function normalizeChoice(choice, state, complete = false) {
  if (!isObject(choice)) return choice
  const message = isObject(choice.message) ? choice.message : null
  let delta = choice.delta
  const rk = reasoningKey(delta)
  const rkFull = reasoningKey(message)
  const text = reconcileText(state, 'text', delta?.content, message?.content)
  const reasoning = reconcileText(state, 'reasoning', rk && delta[rk], rkFull && message[rkFull])
  if (message) {
    delta = isObject(delta) ? { ...delta } : {}
    if (text) delta.content = text
    if (reasoning) delta[rk ?? 'reasoning_content'] = reasoning
    if (!state.tools && !hasCalls(delta) && hasCalls(message)) {
      delta.tool_calls = message.tool_calls.map((call, index) => ({ ...call, index: call?.index ?? index }))
    }
  }
  state.tools ||= hasCalls(delta)
  let reason = choice.finish_reason ?? (complete ? 'stop' : null)
  if (reason === 'other' || (reason === 'stop' && state.tools)) reason = state.tools ? 'tool_calls' : 'stop'
  state.finished ||= Boolean(reason)
  return { ...choice, delta, finish_reason: reason }
}

async function* codeArtsJson(body, signal, restorer) {
  const decoder = new TextDecoder()
  const reader = body.getReader()
  const abort = () => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', abort, { once: true })
  let size = 0, data = ''
  try {
    for (;;) {
      signal?.throwIfAborted()
      const { value, done } = await reader.read()
      signal?.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > 2 * 1024 * 1024) { yield encode(malformed); return }
      data += decoder.decode(value, { stream: true })
    }
    let value
    try { value = JSON.parse(data + decoder.decode()) } catch { yield encode(malformed); return }
    if (hasBusinessError(value)) { yield encode(gatewayError); return }
    if (!Array.isArray(value?.choices) || !value.choices.length || !value.choices.every(choice => isObject(choice?.message))) {
      yield encode(malformed)
      return
    }
    const normalized = value.choices.map((choice, index) => applyNames(restorer, normalizeChoice(choice, {}, true), choice?.index ?? index))
    const held = restorer?.flush() ?? []
    if (held.length) yield encode({ model: value.model, choices: held })
    yield encode({ ...value, object: 'chat.completion.chunk', choices: normalized })
    yield encode('[DONE]')
  } finally {
    signal?.removeEventListener('abort', abort)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function* codeArtsFrames(body, { model, signal, restorer, onRetryableFailure }) {
  const chunk = (content, finish_reason = null) => ({ model, choices: [{ index: 0, delta: { content }, finish_reason }] })
  const choices = new Map()
  let emitted = false
  function stateFor(key) {
    if (!choices.has(key)) choices.set(key, {})
    return choices.get(key)
  }
  // 替代流（换号重放）逐块透传：替代响应来自另一个账号的同一规范化流程。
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
        emitted = true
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
  const fail = async function* (frame) {
    if (!emitted && typeof onRetryableFailure === 'function') {
      const next = await onRetryableFailure(signal).catch(() => null)
      if (next?.body) {
        const forwarded = yield* passthrough(next)
        if (forwarded) return
      }
    }
    yield encode(frame)
  }
  for await (const frame of readSseFrames(body, { signal, frameTooLarge: () => new Error('CodeArts 回复事件过大') })) {
    const data = frame.data.trim()
    if (!data) continue
    const rawDone = data === '[DONE]'
    if (frame.event === 'error') { yield* fail(gatewayError); return }
    let value
    try { value = rawDone ? null : JSON.parse(data) } catch { yield* fail(malformed); return }
    if (hasBusinessError(value)) {
      yield* fail(gatewayError)
      return
    }
    if (rawDone || value?.text === '[DONE]') {
      // 先补发暂存的名字尾部，再合成 finish：严格客户端见 finish 即停，尾部在后会被丢掉。
      const held = restorer?.flush() ?? []
      if (held.length) { emitted = true; yield encode({ model, choices: held }) }
      const primary = choices.get(0)
      if (!primary?.finished) { emitted = true; yield encode(chunk('', primary?.tools ? 'tool_calls' : 'stop')) }
      yield encode('[DONE]')
      return
    }
    if (Array.isArray(value?.choices)) {
      const keys = value.choices.map((choice, index) => choice?.index ?? index)
      const normalized = value.choices.map((choice, index) => {
        const key = keys[index]
        return applyNames(restorer, normalizeChoice(choice, stateFor(key)), key)
      })
      // 显式 finish：先把对应选择项暂存的名字尾部补发，再发带 finish 的帧。
      if (restorer) {
        const tails = []
        normalized.forEach((choice, index) => {
          if (choice?.finish_reason != null) tails.push(...restorer.flushChoice(keys[index]))
        })
        if (tails.length) { emitted = true; yield encode({ model, choices: tails }) }
      }
      if (normalized.some(choice => {
        const delta = choice?.delta
        return hasText(delta?.content) || (Array.isArray(delta?.content) && delta.content.length > 0)
          || reasoningKey(delta) || hasCalls(delta) || hasText(choice?.finish_reason)
      })) emitted = true
      yield encode({ ...value, choices: normalized })
      continue
    }
    // The legacy gateway sends single deltas or cumulative `text` snapshots.
    const part = reconcileText(stateFor(0), 'text', value?.delta?.content, value?.text)
    if (part) { emitted = true; yield encode(chunk(part)) }
  }
  // 裸断流（无 [DONE]）：仍补发暂存的名字残留，但不合成成功终止。
  const held = restorer?.flush() ?? []
  if (held.length) { emitted = true; yield encode({ model, choices: held }) }
  const finished = [...choices.values()].some(state => state.finished)
  if (!finished && !emitted && typeof onRetryableFailure === 'function') {
    const next = await onRetryableFailure(signal).catch(() => null)
    if (next?.body) yield* passthrough(next)
  }
}
