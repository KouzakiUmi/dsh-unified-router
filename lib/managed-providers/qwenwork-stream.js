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

async function* unwrapStream(body, signal) {
  let sawChoice = false
  let finished = false
  const events = readSseFrames(body, { signal, frameTooLarge: () => new Error('千问办公回复事件过大') })
  for await (const frame of events) {
    const event = parseChunk(frame)
    if (event.kind === 'skip') continue
    if (event.kind === 'chunk') {
      sawChoice ||= event.value.choices.length > 0
      finished ||= event.value.choices.some(choice => typeof choice.finish_reason === 'string' && choice.finish_reason !== '')
      yield encode(event.value)
      continue
    }
    if (event.kind === 'done' && sawChoice) yield encode('[DONE]')
    else if (event.kind === 'rejected') yield eventError('千问办公返回了流式请求错误')
    else yield eventError('千问办公未返回可用的流式回复')
    return
  }
  if (!finished) yield eventError('千问办公回复提前中断')
}

// 只处理已有的流式响应，不发送请求、不处理登录或鉴权。
export function normalizeQwenWorkStream(response, { signal } = {}) {
  signal?.throwIfAborted()
  if (!response.ok || !response.body || !isSseResponse(response)) return null
  return new Response(ReadableStream.from(unwrapStream(response.body, signal)), {
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}
