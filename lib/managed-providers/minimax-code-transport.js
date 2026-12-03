// PiAi's fetch seam, not an HTTP client. Only the selected model, budgets and JSON conversation cross into mcode.
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { miniMaxModelWindow } from './minimax-code-models.js'

const endpoint = 'https://mcode.invalid/v1/chat/completions'
const maxBytes = 32 * 1024 * 1024
const bodyKeys = 'model messages tools tool_choice stream stream_options store max_tokens max_completion_tokens'.split(' ')
// DSH 0.2.3-alpha.3 builds { ...header.config, messages, toolHistory, tools?, sessionId, signal }.
// system/purpose belong to standalone calls. adapterDefaults/context and the loop's WeakSet mark aren't request fields.
const requestKeys = 'provider model messages system tools toolHistory maxTokens signal sessionId purpose'.split(' ')
const safeMessages = new Map(Object.entries({ SETUP: '请检查固定版本的 mcode 和 Node.js 是否可用', AUTH: '请重新登录当前账号',
  MODEL: '指定模型或上下文档位不可用', QUOTA: '当前账号额度不足', LIMIT: '请求超过模型限额', ROUTE: '提供方已关闭或账号绑定已变化',
  TIMEOUT: '模型调用超时', BUSY: '本地模型进程繁忙', INVALID: '请求格式或模型参数不受支持' }).map(([k, v]) => ['MINIMAX_PROCESS_' + k, v]))
const invalid = () => Object.assign(new Error('MiniMax Code 请求格式或模型参数不受支持'), { code: 'MINIMAX_PROCESS_INVALID' })
const aborted = () => new DOMException('MiniMax Code 操作已取消', 'AbortError')
const need = ok => { if (!ok) throw invalid() }
const record = v => v !== null && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))
const only = (v, keys) => record(v) && Object.keys(v).every(k => keys.includes(k))
const uint = n => Number.isSafeInteger(n) && n >= 0
const nameOf = n => { need(typeof n === 'string' && /^[a-zA-Z0-9_.-]{1,256}$/.test(n)); return n }
const idOf = id => { need(typeof id === 'string' && id.length <= 2048 && id.length > 0 && !/[\s\u0000-\u001f\u007f]/u.test(id)); return id }
const text = s => { need(typeof s === 'string' && s.length <= maxBytes); return s }
const list = a => { need(Array.isArray(a)); return a }
function historyUsage(u) {
  const counts = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'], costs = [...counts.slice(0, 4), 'total']
  const pick = (src, keys, valid) => Object.fromEntries(keys.map(k => { const n = src?.[k] ?? 0; need(valid(n)); return [k, n] }))
  return { ...pick(u, counts, uint), cost: pick(u?.cost, costs, n => Number.isFinite(n) && n >= 0) }
}

// TypeBox's symbol annotations aren't wire data. Reject executable/accessor values rather than invoking a toJSON hook.
function jsonData(v, depth = 0) {
  need(depth < 128)
  if (typeof v === 'string') return text(v)
  if (v === null || typeof v === 'boolean' || Number.isFinite(v)) return v
  if (Array.isArray(v)) return v.map(item => jsonData(item, depth + 1))
  need(record(v))
  return Object.fromEntries(Object.keys(v).map(k => {
    const d = Object.getOwnPropertyDescriptor(v, k)
    need(d && 'value' in d && !['__proto__', 'prototype', 'constructor'].includes(k))
    return [k, jsonData(d.value, depth + 1)]
  }))
}

function addTools(map, additions) {
  for (const t of list(additions)) {
    const name = nameOf(t.name)
    need(record(t.parameters) && t.parameters.type === 'object' && (t.constrainedSampling === undefined || t.constrainedSampling === false))
    map.set(name, { name, description: text(t.description), parameters: jsonData(t.parameters) })
  }
}

function blocks(input, assistant = false) {
  return list(input).map(b => {
    if (b?.type === 'text') return { type: 'text', text: text(b.text) }
    if (assistant && b?.type === 'thinking') return { type: 'thinking', thinking: text(b.thinking) }
    need(assistant && b?.type === 'toolCall' && record(b.arguments) && b.argumentsError === undefined && b.namespace === undefined)
    return { type: 'toolCall', id: idOf(b.id), name: nameOf(b.name), arguments: jsonData(b.arguments) }
  })
}

function historyMessage(m, pending, seen) {
  const { role, timestamp = 0 } = m
  need(uint(timestamp))
  if (role === 'toolResult') {
    const toolCallId = idOf(m.toolCallId), toolName = nameOf(m.toolName)
    need(pending.get(toolCallId) === toolName && typeof m.isError === 'boolean')
    pending.delete(toolCallId)
    return { role, toolCallId, toolName, isError: m.isError, content: blocks(m.content), timestamp }
  }
  need(!pending.size)
  if (role === 'user') return { role, content: typeof m.content === 'string' ? text(m.content) : blocks(m.content), timestamp }
  need(role === 'assistant' && ['stop', 'length', 'toolUse'].includes(m.stopReason))
  const content = blocks(m.content, true)
  for (const b of content.filter(b => b.type === 'toolCall')) {
    need(!seen.has(b.id)); seen.add(b.id); pending.set(b.id, b.name)
  }
  // Foreign/previous turn identities are history, never a model selection. Exclude replay signatures, diagnostics and traces.
  return { role, content, api: idOf(m.api), provider: idOf(m.provider), model: idOf(m.model), stopReason: m.stopReason, timestamp, usage: historyUsage(m.usage) }
}

function projectContext(context) {
  need(only(context, ['systemPrompt', 'messages', 'tools']))
  const parts = [], sections = new Map(), tools = new Map(), pending = new Map(), seen = new Set(), messages = []
  if (context.systemPrompt !== undefined) parts.push(text(context.systemPrompt))
  if (context.tools !== undefined) addTools(tools, context.tools)
  // PiAi 1.3 also represents the prompt and tool-set changes as system messages. Its completions adapter folds them.
  for (const m of list(context.messages)) {
    if (m.role !== 'system') { messages.push(historyMessage(m, pending, seen)); continue }
    parts.push(typeof m.content === 'string' ? text(m.content) : blocks(m.content).map(b => b.text).join('\n'))
    if (m.sections !== undefined) {
      need(record(m.sections))
      for (const [k, v] of Object.entries(m.sections)) v === null ? sections.delete(k) : sections.set(k, text(v))
    }
    for (const t of list(m.toolsRemoved ?? [])) tools.delete(nameOf(t.name))
    addTools(tools, m.toolsAdded ?? [])
  }
  need(messages.length && !pending.size)
  const systemPrompt = [...parts, ...sections.values()].filter(Boolean).join('\n\n')
  return { ...(systemPrompt ? { systemPrompt } : {}), messages, ...(tools.size ? { tools: [...tools.values()] } : {}) }
}

// Compare substantive wire data, not opaque PiAi replay metadata. Never derive an executable tool or command from this body.
function checkTranscript(body, context) {
  const tools = list(body.tools === undefined ? [] : body.tools).map(t => {
    need(t?.type === 'function' && only(t, ['type', 'function']) && only(t.function, ['name', 'description', 'parameters', 'strict']) && [false, undefined].includes(t.function.strict))
    const { name, description, parameters } = t.function
    return { name, description, parameters }
  })
  need(isDeepStrictEqual(tools, context.tools ?? []))
  const expected = []
  if (context.systemPrompt) expected.push({ role: 'system', content: context.systemPrompt })
  for (const m of context.messages) {
    if (m.role === 'toolResult') expected.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content.map(b => b.text).join('\n') || '(no tool output)' })
    else if (m.role === 'user') {
      const content = typeof m.content === 'string' ? m.content : m.content.filter(b => b.text.length)
      if (typeof content === 'string' || content.length) expected.push({ role: 'user', content })
    } else {
      const calls = m.content.filter(b => b.type === 'toolCall').map(b => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.arguments) } }))
      const content = m.content.filter(b => b.type === 'text' && b.text.trim()).map(b => b.text).join('') || null
      if (content || calls.length) expected.push({ role: 'assistant', content, ...(calls.length ? { tool_calls: calls } : {}) })
    }
  }
  const ids = new Map(), replay = new Map()
  const actual = list(body.messages).map((m, i) => {
    if (m?.role === 'tool') return { ...m, tool_call_id: ids.get(m.tool_call_id) }
    if (m?.role !== 'assistant') return m
    need(only(m, ['role', 'content', 'tool_calls', 'reasoning_content', 'reasoning', 'reasoning_text', 'reasoning_details']))
    const { role, content, tool_calls } = m
    return { role, content, ...(tool_calls === undefined ? {} : { tool_calls: list(tool_calls).map((c, j) => {
      need(only(c, ['id', 'type', 'function', 'extra_content']))
      const id = expected[i]?.tool_calls?.[j]?.id
      // PiAi shortens opaque `call_id|item_id` from Responses when switching providers. Bind the two
      // representations 1:1 by call position, function and arguments; every result must match the same wire id.
      need(typeof id === 'string' && !ids.has(c.id) && (c.id === id || (id.includes('|') && typeof c.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(c.id))))
      ids.set(c.id, id); replay.set(id, c.id)
      return { id, type: c.type, function: c.function }
    }) }) }
  })
  need(isDeepStrictEqual(actual, expected))
  for (const m of context.messages) {
    if (m.role === 'toolResult') m.toolCallId = replay.get(m.toolCallId)
    if (m.role === 'assistant') for (const b of m.content) if (b.type === 'toolCall') b.id = replay.get(b.id)
  }
}

function checkCaller(request, modelId, maxTokens) {
  if (request === undefined) return
  need(record(request) && Object.keys(request).every(k => request[k] === undefined || requestKeys.includes(k)))
  need(request.provider === undefined || request.provider === 'minimax-code')
  need(request.model === undefined || request.model === modelId)
  if (request.maxTokens !== undefined) need(uint(request.maxTokens) && maxTokens <= request.maxTokens)
  // A non-vision PiAi provider can substitute text placeholders for attachments. Don't submit such a downgraded request.
  for (const m of list(request.messages ?? [])) if (Array.isArray(m.content)) need(!m.content.some(b => b?.type === 'image' || b?.type === 'file'))
}

function makePayload(body, state, meta) {
  need(only(body, bodyKeys) && body.model === state.modelId && (body.store === undefined || body.store === false))
  need(body.tool_choice === undefined || body.tool_choice === 'auto')
  need(body.stream === undefined || typeof body.stream === 'boolean')
  need(body.stream_options === undefined || (only(body.stream_options, ['include_usage']) && body.stream_options.include_usage === true))
  const { row, model } = meta
  const modelId = state.modelId, contextWindow = miniMaxModelWindow(modelId, row.contextWindow)
  need((model.provider === undefined || model.provider === 'minimax-code') && (model.api === undefined || model.api === 'openai-completions'))
  need(model.baseUrl === undefined || model.baseUrl === 'https://mcode.invalid/v1')
  need(row.id === modelId && model.id === modelId && row.enabled !== false && list(row.contextOptions).includes(contextWindow))
  need(model.contextWindow === undefined || model.contextWindow === contextWindow)
  const limits = [row.maxOutputLength, row.output, model.maxTokens].filter(n => n !== undefined)
  need(limits.length && limits.every(n => uint(n) && n > 0))
  const ceiling = Math.min(...limits, contextWindow, 128_000)
  const maxTokens = Object.hasOwn(body, 'max_tokens') ? body.max_tokens : Object.hasOwn(body, 'max_completion_tokens') ? body.max_completion_tokens : ceiling
  need(!(Object.hasOwn(body, 'max_tokens') && Object.hasOwn(body, 'max_completion_tokens')))
  need(uint(maxTokens) && maxTokens > 0 && maxTokens <= ceiling)
  checkCaller(state.request, modelId, maxTokens)
  if (meta.request !== state.request) checkCaller(meta.request, modelId, maxTokens)
  const context = projectContext(meta.context)
  checkTranscript(body, context)
  return { modelId, contextWindow, maxTokens, context }
}

async function readBody(input, init, signal) {
  const req = input instanceof Request ? input : null
  need((req?.url ?? (input instanceof URL ? input.href : input)) === endpoint && (init.method ?? req?.method) === 'POST')
  const body = init.body ?? req?.body
  if (typeof body === 'string') { need(Buffer.byteLength(body) <= maxBytes); return JSON.parse(body) }
  need(req && init.body === undefined && body && !req.bodyUsed)
  const reader = body.getReader(), chunks = []
  let size = 0
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (!signal.aborted) {
      const p = await reader.read()
      if (p.done) break
      size += p.value.byteLength
      if (size > maxBytes) { cancel(); throw invalid() }
      if (p.value.byteLength) chunks.push(p.value)
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
  } finally { signal.removeEventListener('abort', cancel); reader.releaseLock() }
}

function wireUsage(v) {
  if (v === undefined) return undefined
  need(record(v) && [v.input, v.output, v.cacheRead, v.cacheWrite].every(uint))
  const prompt = v.input + v.cacheRead + v.cacheWrite, total = prompt + v.output
  need(uint(total))
  return { prompt_tokens: prompt, completion_tokens: v.output, total_tokens: total, prompt_tokens_details: { cached_tokens: v.cacheRead, cache_write_tokens: v.cacheWrite } }
}

function completion(payload, send) {
  const base = { id: 'chatcmpl-' + randomUUID(), created: Math.floor(Date.now() / 1000), model: payload.modelId }
  const calls = [], ids = new Set(), names = new Set(payload.context.tools?.map(t => t.name)), visible = [], reasoning = []
  let done, bytes = 0, first = true
  const chunk = (delta, finish_reason = null, usage) => {
    const choice = { index: 0, delta: first ? { role: 'assistant', ...delta } : delta, finish_reason }; first = false
    return { ...base, object: 'chat.completion.chunk', choices: [choice], ...(usage ? { usage } : {}) }
  }
  return {
    event(e) {
      need(!done)
      if (e.type === 'done') {
        need(['stop', 'length', 'toolUse'].includes(e.reason) && (e.reason === 'toolUse') === !!calls.length)
        done = { finish: e.reason === 'toolUse' ? 'tool_calls' : e.reason, usage: wireUsage(e.usage) }
        return
      }
      if (e.type === 'tool') {
        const id = idOf(e.id), name = nameOf(e.name)
        need(names.has(name) && !ids.has(id) && record(e.arguments)); ids.add(id)
        const args = JSON.stringify(jsonData(e.arguments))
        bytes += Buffer.byteLength(args); need(bytes <= maxBytes)
        calls.push({ id, type: 'function', function: { name, arguments: args } }); return
      }
      need(e.type === 'thinking' || e.type === 'text')
      const delta = text(e.delta); bytes += Buffer.byteLength(delta); need(bytes <= maxBytes)
      if (send) return send(chunk(e.type === 'text' ? { content: delta } : { reasoning_content: delta }))
      const parts = e.type === 'text' ? visible : reasoning
      parts.push(delta)
    },
    finish() {
      need(done)
      if (send) {
        if (calls.length) send(chunk({ tool_calls: calls.map((c, index) => ({ index, ...c })) }))
        send(chunk({}, done.finish, done.usage)); return
      }
      const message = { role: 'assistant', content: visible.join('') || null, ...(reasoning.length ? { reasoning_content: reasoning.join('') } : {}), ...(calls.length ? { tool_calls: calls } : {}) }
      return { ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: done.finish }], ...(done.usage ? { usage: done.usage } : {}) }
    },
  }
}

const headers = { 'cache-control': 'no-store', 'x-should-retry': 'false' }
const publicMessage = err => 'MiniMax Code：' + (safeMessages.get(err?.code) ?? '本地模型调用未完成')
const failure = (err, status) => Response.json({ error: { message: publicMessage(err) } }, { status, headers })
async function defaultRun(...args) { return (await import('./minimax-code-process.js')).runMiniMaxProcess(...args) }

function streamResponse(run, stop, signal, payload) {
  const encode = new TextEncoder()
  let resume
  return new Response(new ReadableStream({
    start(controller) {
      const push = s => controller.enqueue(encode.encode('data: ' + s + '\n\n'))
      const output = completion(payload, json => {
        push(JSON.stringify(json))
        if (controller.desiredSize <= 0) return new Promise(resolve => { resume = resolve })
      })
      const cancel = () => { controller.error(aborted()); resume?.() }
      signal.addEventListener('abort', cancel, { once: true })
      void (async () => {
        try {
          if (signal.aborted) throw aborted()
          await run(output.event)
          if (signal.aborted) throw aborted()
          output.finish(); push('[DONE]'); controller.close()
        } catch (err) {
          if (!signal.aborted) { push(JSON.stringify({ error: { message: publicMessage(err) } })); controller.close() }
        } finally { signal.removeEventListener('abort', cancel) }
      })()
    },
    pull() { resume?.(); resume = undefined },
    cancel() { stop.abort() },
  }, { highWaterMark: 64 * 1024, size: chunk => chunk.byteLength }), { headers: { ...headers, 'content-type': 'text/event-stream; charset=utf-8' } })
}

// Also cancel while awaiting the host's async route check, before a worker even exists. The
// operation keeps its signal guard so a late affirmative check cannot start a cancelled call.
function untilAbort(action, signal) {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(aborted())
    if (signal.aborted) return cancel()
    signal.addEventListener('abort', cancel, { once: true })
    action().then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

export function createMiniMaxTransport(handle, state, { runProcess = defaultRun } = {}) {
  return { async fetch(input, init = {}, meta = {}) {
    const stop = new AbortController()
    let signal, body, payload
    try {
      signal = AbortSignal.any([stop.signal, handle.signal, state.request?.signal, meta.request?.signal, input?.signal, init.signal].filter(Boolean))
      if (signal.aborted) throw aborted()
      body = await readBody(input, init, signal)
      payload = makePayload(body, state, meta)
    } catch { if (signal?.aborted) throw aborted(); return failure(invalid(), 400) }
    if (signal.aborted) throw aborted()
    const run = async onEvent => {
      if (signal.aborted) throw aborted()
      if (await handle.isRouteCurrent() !== true) throw Object.assign(new Error(), { code: 'MINIMAX_PROCESS_ROUTE' })
      if (signal.aborted) throw aborted()
      await runProcess(handle, payload, { signal, onEvent: e => { if (signal.aborted) throw aborted(); return onEvent(e) } })
    }
    if (body.stream === true) return streamResponse(run, stop, signal, payload)
    const output = completion(payload)
    try { await untilAbort(() => run(output.event), signal); if (signal.aborted) throw aborted(); return Response.json(output.finish(), { headers }) }
    catch (err) { if (signal.aborted) throw aborted(); return failure(err, 422) }
  } }
}
