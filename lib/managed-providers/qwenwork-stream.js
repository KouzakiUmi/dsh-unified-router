import { isSseResponse, readSseFrames } from './sse-frames.js'

const encoder = new TextEncoder()
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const encode = value => encoder.encode(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`)
const eventError = message => encode({ error: { message } })

function parseChunk(frame) {
  if (frame.event === 'error') return { kind: 'rejected' }
  const data = frame.data.trim()
  if (!data) return { kind: 'skip' }
  if (data === '[DONE]') return { kind: 'done' }
  try {
    const envelope = JSON.parse(data)
    if (!record(envelope)) return { kind: 'invalid' }
    if (envelope.statusCodeValue !== 200 && envelope.statusCodeValue !== '200') {
      return { kind: envelope.statusCodeValue == null ? 'invalid' : 'rejected' }
    }
    if (typeof envelope.body !== 'string') return { kind: 'invalid' }
    const body = envelope.body.trim()
    if (body === '[DONE]') return { kind: 'done' }
    const value = JSON.parse(body)
    if (!record(value)) return { kind: 'invalid' }
    if (value.error != null || (!Array.isArray(value.choices) && value.code != null)) return { kind: 'rejected' }
    if (!Array.isArray(value.choices) || !value.choices.every(record)) return { kind: 'invalid' }
    return { kind: 'chunk', value }
  } catch { return { kind: 'invalid' } }
}

// Tool arguments must be a single JSON object. Never split a concatenation
// into separate calls or choose one of two different commands. A repeated
// full snapshot is safe to coalesce only if the entire sequence is cumulative.
function canonicalArguments(parts) {
  const objectJson = value => {
    try { return record(JSON.parse(value)) } catch { return false }
  }
  const joined = parts.join('')
  if (objectJson(joined)) return joined
  const last = parts.at(-1)
  if (parts.length > 1 && objectJson(last)
    && parts.every((part, i) => i === 0 || part.startsWith(parts[i - 1]))) return last
  return null
}

const INVALID_TOOLS = '千问办公返回了冲突或损坏的工具参数；本轮工具未执行，请重试。'
const MAX_TOOL_BYTES = 2 * 1024 * 1024

async function* unwrapStream(body, signal) {
  let sawChoice = false
  let finished = false
  let toolBytes = 0
  const calls = new Map()
  const ids = new Set()
  const closed = new Set()
  const flush = choice => {
    const items = calls.get(choice.index)
    if (!items) return []
    if (choice.finish_reason !== 'tool_calls') return null
    const tools = []
    for (const [index, item] of items.entries()) {
      const args = canonicalArguments(item.parts)
      if (args === null || !item.id || !item.name) return null
      tools.push({ index, id: item.id, type: 'function', function: { name: item.name, arguments: args } })
    }
    calls.delete(choice.index)
    closed.add(choice.index)
    return tools
  }
  const events = readSseFrames(body, { signal, frameTooLarge: () => new Error('千问办公回复事件过大') })
  for await (const frame of events) {
    const event = parseChunk(frame)
    if (event.kind === 'skip') continue
    if (event.kind === 'chunk') {
      sawChoice ||= event.value.choices.length > 0
      let invalid = false
      const choices = []
      for (const choice of event.value.choices) {
        const delta = choice.delta
        if (delta?.tool_calls != null) {
          if (!Number.isSafeInteger(choice.index) || !Array.isArray(delta.tool_calls) || closed.has(choice.index)) { invalid = true; break }
          const items = calls.get(choice.index) ?? new Map()
          for (const tool of delta.tool_calls) {
            if (!Number.isSafeInteger(tool?.index) || tool.index < 0 || tool.index > 127 || tool.type != null && tool.type !== 'function') { invalid = true; break }
            const item = items.get(tool.index) ?? { id: '', name: '', parts: [] }
            const next = tool.function ?? {}
            if (tool.id != null && (typeof tool.id !== 'string' || tool.id && (item.id ? tool.id !== item.id : ids.has(tool.id))) ||
                next.name != null && (typeof next.name !== 'string' || item.name && next.name && next.name !== item.name) ||
                next.arguments != null && typeof next.arguments !== 'string') { invalid = true; break }
            if (tool.id) { item.id = tool.id; ids.add(tool.id) }
            if (next.name) item.name = next.name
            if (next.arguments) {
              toolBytes += encoder.encode(next.arguments).byteLength
              if (toolBytes > MAX_TOOL_BYTES) { invalid = true; break }
              item.parts.push(next.arguments)
            }
            items.set(tool.index, item)
          }
          if (invalid) break
          if (items.size) calls.set(choice.index, items)
        }
        if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
          const tools = flush(choice)
          if (tools === null || choice.finish_reason === 'tool_calls' && tools.length === 0) { invalid = true; break }
          finished = true
          if (tools.length) {
            choices.push({ ...choice, delta: { ...delta, tool_calls: tools } })
            continue
          }
        }
        if (delta?.tool_calls == null) choices.push(choice)
        else {
          const { tool_calls: _tools, ...other } = delta
          if (Object.keys(other).length || choice.finish_reason) choices.push({ ...choice, delta: other })
        }
      }
      if (invalid) { yield eventError(INVALID_TOOLS); return }
      if (choices.length || !event.value.choices.length || event.value.usage) yield encode({ ...event.value, choices })
      continue
    }
    if (event.kind === 'done' && calls.size) yield eventError(INVALID_TOOLS)
    else if (event.kind === 'done' && sawChoice) yield encode('[DONE]')
    else if (event.kind === 'rejected') yield eventError('千问办公返回了流式请求错误')
    else yield eventError('千问办公未返回可用的流式回复')
    return
  }
  if (calls.size) yield eventError(INVALID_TOOLS)
  else if (!finished) yield eventError('千问办公回复提前中断')
}

// 只处理已有的流式响应，不发送请求、不处理登录或鉴权。
export function normalizeQwenWorkStream(response, { signal } = {}) {
  signal?.throwIfAborted()
  if (!response.ok || !response.body || !isSseResponse(response)) return null
  return new Response(ReadableStream.from(unwrapStream(response.body, signal)), {
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}
