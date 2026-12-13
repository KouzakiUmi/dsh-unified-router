import { dataPolicyMessage, dataPolicyRequired } from './qwenwork-policy.js'
import { isSseResponse, readSseFrames } from './sse-frames.js'

const encoder = new TextEncoder()
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const encode = value => encoder.encode(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`)
const eventError = message => encode({ error: { message } })
const MAX_METADATA_FRAMES = 64
const MAX_METADATA_BYTES = 256 * 1024

// 额度拒单判据：数字码表 + 明确的额度耗尽文案（与 MiniMax Code 同口径的语义匹配，
// 千问办公在点数不够时可能只回文案、不带码）。只用于**流内拒绝事件**，
// 不扫正文 delta —— 正文里出现「积分不足」是回复内容，不是拒单证据。
const QUOTA_CODES = new Set(['110', '111', '112', '113', '114', '115', '116', '117', '118', '119', '122'])
const QUOTA_TEXT = /insufficient|balance|credit|quota|exhaust|余额|积分|额度|点数|不足|用完|用尽|上限/i
function quotaEvidence(value) {
  if (!record(value)) return false
  if (QUOTA_CODES.has(String(value.code ?? value.error?.code ?? ''))) return true
  const message = value.error?.message ?? value.message ?? value.msg
  return typeof message === 'string' && QUOTA_TEXT.test(message.slice(0, 512))
}

function parseChunk(frame) {
  if (frame.event === 'error') {
    let parsed
    try { parsed = JSON.parse(frame.data) } catch { parsed = { message: frame.data } }
    if (dataPolicyRequired(parsed)) return { kind: 'policy' }
    return { kind: quotaEvidence(parsed) ? 'quota' : 'rejected' }
  }
  const data = frame.data.trim()
  if (!data) return { kind: 'skip' }
  if (data === '[DONE]') return { kind: 'done' }
  try {
    const envelope = JSON.parse(data)
    if (!record(envelope)) return { kind: 'invalid' }
    if (envelope.statusCodeValue !== 200 && envelope.statusCodeValue !== '200') {
      if (dataPolicyRequired(envelope)) return { kind: 'policy' }
      if (envelope.statusCodeValue != null) {
        let error = envelope.body
        if (typeof error === 'string') {
          try { error = JSON.parse(error) } catch { error = { message: error } }
        }
        if (dataPolicyRequired(error)) return { kind: 'policy' }
        if (quotaEvidence(error)) return { kind: 'quota' }
      }
      return { kind: envelope.statusCodeValue == null ? 'invalid' : 'rejected' }
    }
    if (typeof envelope.body !== 'string') return { kind: 'invalid' }
    const body = envelope.body.trim()
    if (body === '[DONE]') return { kind: 'done' }
    const value = JSON.parse(body)
    if (!record(value)) return { kind: 'invalid' }
    if (value.error != null || (!Array.isArray(value.choices) && (value.code != null || quotaEvidence(value)))) {
      if (dataPolicyRequired(value)) return { kind: 'policy' }
      return { kind: quotaEvidence(value) ? 'quota' : 'rejected' }
    }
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
const completeArguments = item => item.canonical !== undefined
  ? item.canonical : (item.canonical = canonicalArguments(item.parts))

// 上游以「工具调用」收尾的两种写法。pi-ai 的 `mapStopReason` 把
// `tool_calls` 与 `function_call` 都映射成 `toolUse`，这里沿用同一套词表，
// 不自己发明第三种判据。
const TOOL_FINISH_REASONS = new Set(['tool_calls', 'function_call'])

// onQuotaRefusal：流内额度拒单时向传输层要一条**已规范化**的替代流（换号重放）。
// onStreamError：未分类流错误（rejected/invalid/提前中断）时同样可要替代流，
// 由装配层按该账号已知余额决定是否换号（余额 < 50 默认切换重试）。
// 两者都只在尚未产出任何正文/工具字节时调用，已投递的流绝不重放。
async function* unwrapStream(body, signal, entry, onQuotaRefusal, onStreamError) {
  let emitted = false
  let metadata = []
  let metadataBytes = 0
  const hasText = value => typeof value === 'string' && value.length > 0
  const hasChoiceOutput = choice => {
    const delta = choice?.delta
    return hasText(delta?.content) || Array.isArray(delta?.content) && delta.content.length > 0
      || hasText(delta?.reasoning_content) || hasText(delta?.reasoning)
      || Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0
      || hasText(choice?.text) || hasText(choice?.finish_reason)
  }
  const flushMetadata = function* () {
    for (const packet of metadata) yield packet
    metadata = []
    metadataBytes = 0
  }
  // 替代流（换号重放）逐块透传：传输层交回的是已规范化的裸 OpenAI SSE，
  // 含 [DONE] 与错误帧，不能当信封重新解析。
  const passthrough = async function* (next) {
    if (!next?.ok || !isSseResponse(next)) {
      try { await next?.body?.cancel?.() } catch {}
      return false
    }
    try { await events.return?.() } catch {}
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
  let sawChoice = false
  let finished = false
  let toolBytes = 0
  const calls = new Map()
  const ids = new Map()
  const closed = new Set()
  const flush = choice => {
    const state = calls.get(choice.index)
    if (!state) return []
    const tools = []
    for (const item of state.ordered) {
      const args = completeArguments(item)
      // 参数残缺/缺 id/缺名：只有上游**明确以工具调用收尾**时才算冲突。
      // 以 `stop`/`length`/无 finish_reason 收尾时，这是一个没写完的工具调用，
      // 按普通收尾处理（丢弃该调用），不再把整轮判成「损坏」。
      if (args === null || !item.id || !item.name) {
        calls.delete(choice.index)
        closed.add(choice.index)
        return TOOL_FINISH_REASONS.has(choice.finish_reason) ? null : []
      }
      const index = state.reusedIndex ? tools.length : item.index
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
          const state = calls.get(choice.index) ?? { slots: new Map(), ordered: [], reusedIndex: false }
          for (const tool of delta.tool_calls) {
            if (!Number.isSafeInteger(tool?.index) || tool.index < 0 || tool.index > 127 || tool.type != null && tool.type !== 'function') { invalid = true; break }
            const next = tool.function ?? {}
            if (tool.id != null && typeof tool.id !== 'string' ||
                next.name != null && typeof next.name !== 'string' ||
                next.arguments != null && typeof next.arguments !== 'string') { invalid = true; break }
            let slot = state.slots.get(tool.index)
            if (!slot) {
              slot = { active: null, previous: [] }
              state.slots.set(tool.index, slot)
            }
            const known = tool.id ? ids.get(tool.id) : undefined
            if (known && known.slot !== slot) { invalid = true; break }
            let item = known ?? slot.active
            if (!item || !known && tool.id && item.id) {
              if (state.ordered.length >= 128) { invalid = true; break }
              if (item) {
                slot.previous.push(item)
                state.reusedIndex = true
              }
              item = { index: tool.index, slot, id: '', name: '', parts: [] }
              state.ordered.push(item)
              slot.active = item
            }
            // QwenWork may reuse index 0 for distinct calls. An explicit ID
            // always owns its fragment. Without an ID, a reused slot has only
            // one eligible receiver if all older calls already have complete
            // arguments. Do not infer ownership from a later successful parse.
            if (!tool.id && (next.arguments || next.name) && slot.previous.length) {
              if (slot.previous.some(previous => {
                const args = previous.name && completeArguments(previous)
                return !args || args === next.arguments
              })) { invalid = true; break }
            }
            if (item.name && next.name && item.name !== next.name) { invalid = true; break }
            if (tool.id && !item.id) { item.id = tool.id; ids.set(tool.id, item) }
            if (next.name) item.name = next.name
            if (next.arguments) {
              toolBytes += encoder.encode(next.arguments).byteLength
              if (toolBytes > MAX_TOOL_BYTES) { invalid = true; break }
              item.parts.push(next.arguments)
              item.canonical = undefined
            }
          }
          if (invalid) break
          if (state.ordered.length) calls.set(choice.index, state)
        }
        if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
          const tools = flush(choice)
          if (tools === null || TOOL_FINISH_REASONS.has(choice.finish_reason) && tools.length === 0) { invalid = true; break }
          finished = true
          if (tools.length) {
            // 产出了工具调用就把收尾原因归一成 `tool_calls`：pi-ai 的
            // `mapStopReason` 只认 `tool_calls`/`function_call` 为 `toolUse`，
            // 上游若以 `stop`/`length` 收尾（实测千问办公会），照原样透出去
            // 会让宿主按普通收尾处理、丢掉这一轮工具。
            choices.push({ ...choice, finish_reason: 'tool_calls', delta: { ...delta, tool_calls: tools } })
            continue
          }
        }
        if (delta?.tool_calls == null) choices.push(choice)
        else {
          const { tool_calls: _tools, ...other } = delta
          if (Object.keys(other).length || choice.finish_reason) choices.push({ ...choice, delta: other })
        }
      }
      if (invalid) {
        // 冲突/损坏的工具参数：本轮工具未执行，低余额账号同样值得换号重试。
        const next = emitted ? null : await onStreamError?.()
        if (next?.body) {
          metadata = []
          const forwarded = yield* passthrough(next)
          if (forwarded) return
        }
        metadata = []
        emitted = true; yield eventError(INVALID_TOOLS); return
      }
      const outputEvidence = event.value.usage != null || event.value.choices.some(hasChoiceOutput)
      if (!outputEvidence) {
        // role / 空 delta / 空 choices 只是元数据，不是实际输出；先缓冲，额度拒单时才可安全换号。
        const packet = encode({ ...event.value, choices })
        if (emitted) {
          if (choices.length || !event.value.choices.length || event.value.usage) yield packet
          continue
        }
        if (metadata.length >= MAX_METADATA_FRAMES || metadataBytes + packet.byteLength > MAX_METADATA_BYTES) {
          yield* flushMetadata()
          emitted = true
          if (choices.length || !event.value.choices.length || event.value.usage) yield packet
          continue
        }
        metadata.push(packet)
        metadataBytes += packet.byteLength
        continue
      }
      yield* flushMetadata()
      emitted = true
      if (choices.length || !event.value.choices.length || event.value.usage) yield encode({ ...event.value, choices })
      continue
    }
    if (event.kind === 'done' && calls.size) {
      const next = emitted ? null : await onStreamError?.()
      if (next?.body) {
        metadata = []
        const forwarded = yield* passthrough(next)
        if (forwarded) return
      }
      metadata = []
      emitted = true; yield eventError(INVALID_TOOLS); return
    }
    if (event.kind === 'done' && sawChoice) { yield* flushMetadata(); emitted = true; yield encode('[DONE]'); return }
    if (event.kind === 'policy') { metadata = []; emitted = true; yield eventError(dataPolicyMessage(entry)); return }
    if (event.kind === 'quota') {
      // 额度拒单是**账号级**事实：报告给传输层，由它冷却该账号并换号重试
      // （HTTP 200 的流内拒单不经过传输层的 429 分支，漏报会让坏号一直报错）。
      const next = emitted ? null : await onQuotaRefusal?.()
      if (next?.body) {
        metadata = []
        const forwarded = yield* passthrough(next)
        if (forwarded) return
      }
      metadata = []
      emitted = true
      yield eventError('千问办公当前账号积分不足或额度受限，已切换账号或待每日重置。')
      return
    }
    // 未分类错误（rejected / invalid）：低余额账号默认换号重试。
    {
      const next = emitted ? null : await onStreamError?.()
      if (next?.body) {
        metadata = []
        const forwarded = yield* passthrough(next)
        if (forwarded) return
      }
      metadata = []
      emitted = true
      yield eventError(event.kind === 'rejected' ? '千问办公返回了流式请求错误' : '千问办公未返回可用的流式回复')
      return
    }
  }
  if (finished && !calls.size && metadata.length) yield* flushMetadata()
  if (calls.size || !finished) {
    const next = emitted ? null : await onStreamError?.()
    if (next?.body) {
      metadata = []
      const forwarded = yield* passthrough(next)
      if (forwarded) return
    }
    metadata = []
    emitted = true
    yield eventError(calls.size ? INVALID_TOOLS : '千问办公回复提前中断')
  }
}

// 只处理已有的流式响应，不发送请求、不处理登录或鉴权。
// onQuotaRefusal：流内额度拒单的回调（传输层据此标记账号冷却并换号）。
// onStreamError：未分类流错误的回调（装配层按低余额判据决定换号）。
export function normalizeQwenWorkStream(response, { signal, entry, onQuotaRefusal, onStreamError } = {}) {
  signal?.throwIfAborted()
  if (!response.ok || !response.body || !isSseResponse(response)) return null
  const local = new AbortController()
  const combined = signal ? AbortSignal.any([signal, local.signal]) : local.signal
  const iterator = unwrapStream(response.body, combined, entry, onQuotaRefusal, onStreamError)
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const step = await iterator.next()
        if (step.done) controller.close()
        else controller.enqueue(step.value)
      } catch (error) {
        controller.error(error)
      }
    },
    async cancel() {
      local.abort()
      try { await iterator.return?.() } catch {}
      try { if (!response.body.locked) await response.body.cancel() } catch {}
    },
  }, { highWaterMark: 0 })
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}
