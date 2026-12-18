// WPS 灵犀 2.0 实验渠道的文本流翻译。
//
// 边界：只把普通文本对话交给本机官方运行时；DSH 的工具定义不会转发给
// 灵犀，历史中已有工具调用/结果或图片的请求会被拒绝。若运行时发出原生
// 工具、确认请求或未知 c_* 组件事件，立即请求中断并返回错误，不把它们
// 伪装成 DSH 工具结果。官方运行时是否已执行某动作不在本层可控范围。
import { randomUUID } from 'node:crypto'
import { createLingxiRuntime, resolveLingxiRuntimeExe } from './lingxi-runtime.js'

const MAX_BODY_BYTES = 16 * 1024 * 1024
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000
const PREFIX = '灵犀实验版：'
const encoder = new TextEncoder()
const frame = data => encoder.encode(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`)
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function failureResponse(status, message) {
  return Response.json({ error: { message: `${PREFIX}${message}` } }, {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'x-should-retry': 'false' },
  })
}

export function lingxiFailureMessage(error) {
  switch (error?.status) {
    case 401: return 'WPS 灵犀登录态无效或已过期，请重新导入 wps_sid。'
    case 403: return '灵犀拒绝调用，可能是权限、额度或风控限制；请先核对官方客户端，实验版不会自动重试或换号。'
    case 429: return '灵犀返回限流信号，请稍后手动重试；实验版不会自动重发。'
    case 400: return '灵犀运行时不接受本次请求格式，请查看实验版限制。'
    case 503: return '本机 WPS 灵犀运行时不可用或已退出，请确认 2.0 已正确安装。'
    case 504: return '等待灵犀运行时超时，本轮未自动重发。'
    default: return '灵犀运行时未完成本轮请求，请核对官方客户端和本机运行时状态。'
  }
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') { parts.push(part); continue }
    if (!object(part) || part.type !== 'text' || typeof part.text !== 'string') return null
    parts.push(part.text)
  }
  return parts.join('\n')
}

/** Convert plain user/assistant history into a single prompt. DSH system/tool directives are not forwarded. */
export function lingxiPromptFromMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return { error: '请求没有可发送的消息。' }
  const lines = []
  for (const message of messages) {
    if (!object(message)) return { error: '消息格式不受支持。' }
    if (message.role === 'tool' || message.tool_calls?.length || message.function_call) {
      return { error: '实验版只支持普通文本对话，不能重放工具调用或工具结果历史。' }
    }
    if (message.role === 'system' || message.role === 'developer') continue
    if (!['user', 'assistant'].includes(message.role)) return { error: '消息角色不受支持。' }
    const text = contentText(message.content)
    if (text === null) return { error: '实验版只支持纯文本，不能发送图片或其他内容类型。' }
    if (text.trim()) lines.push(`[${message.role}]\n${text}`)
  }
  if (!lines.length) return { error: '请求没有可发送的文本。' }
  return { prompt: lines.join('\n\n') }
}

function normalizeUsage(value) {
  if (!object(value)) return null
  const input = value.input_tokens ?? value.prompt_tokens
  const output = value.output_tokens ?? value.completion_tokens
  const count = n => Number.isSafeInteger(n) && n >= 0
  if (!count(input) || !count(output)) return null
  const total = count(value.total_tokens) ? value.total_tokens : input + output
  const usage = { prompt_tokens: input, completion_tokens: output, total_tokens: total }
  if (count(value.cached_tokens)) usage.prompt_tokens_details = { cached_tokens: value.cached_tokens }
  return usage
}

function eventData(event) {
  const p = event.params
  if (event.method === 'session/subscription/event') {
    const payload = p && object(p.data) ? p.data : p
    return { name: String(p?.event ?? payload?.event ?? '').replaceAll('.', '/'), data: payload ?? {}, envelope: p ?? {} }
  }
  if (event.method === 'session/subscription/end') return { name: 'subscription/end', data: {}, envelope: p ?? {} }
  return { name: String(event.method ?? '').replaceAll('.', '/'), data: p && object(p.data) ? p.data : p ?? {}, envelope: p ?? {} }
}

function isToolComponent(type) {
  return typeof type === 'string' && type.startsWith('c_') && type !== 'c_text' && type !== 'c_reasoning'
}

function blockedEvent(name, type) {
  if (isToolComponent(type)) return '模型尝试使用灵犀官方工具或请求操作确认'
  if (name.startsWith('tool/') || name.includes('tool_call') || name.includes('tool_use')) return '运行时发出了工具调用事件'
  if (['permission/request', 'client/operation/start', 'bash_auth', 'server_request', 'ask_user_question', 'plan_review'].includes(name)) return '运行时请求了权限、确认或未实现的客户端操作'
  return ''
}

/** Translate a single runtime event into zero or more OpenAI-shaped stream signals. */
export function normalizeLingxiEvent(event, state) {
  if (!event || typeof event !== 'object') return []
  if (event.method === 'runtime_closed') return [{ type: 'closed' }]
  if (event.method === 'server_request') return [{ type: 'blocked', reason: blockedEvent('server_request') }]
  const { name, data, envelope } = eventData(event)
  if (!name) return []
  const runId = envelope.run_id ?? data.run_id
  const sessionId = envelope.session_id ?? data.session_id
  if (state.runId && runId && runId !== state.runId) return []
  if (state.sessionId && sessionId && sessionId !== state.sessionId) return []
  if (runId && !state.runId) state.runId = runId
  if (name === 'run/start') {
    const id = data.run_id ?? data.id ?? envelope.run_id
    if (typeof id === 'string' && id) state.runId = id
    return []
  }
  if (name === 'component/start' || name === 'component/content' || name === 'component/end') {
    const type = data.type ?? data.component_type ?? envelope.component_type ?? envelope.type
    if (isToolComponent(type)) return [{ type: 'blocked', reason: blockedEvent(name, type) }]
    if (type !== 'c_text' && type !== 'c_reasoning') return []
    if (name === 'component/start') return []
    const kind = type === 'c_reasoning' ? 'reasoning' : 'content'
    if (name === 'component/content') {
      const delta = data.delta ?? envelope.delta
      return typeof delta === 'string' && delta ? [{ type: 'delta', kind, text: delta }] : []
    }
    const full = data.full_content ?? envelope.full_content
    if (typeof full !== 'string' || !full) return []
    const seen = kind === 'reasoning' ? state.reasoning : state.content
    if (!seen) return [{ type: 'delta', kind, text: full }]
    if (full.startsWith(seen) && full.length > seen.length) return [{ type: 'delta', kind, text: full.slice(seen.length) }]
    return []
  }
  if (name === 'token_usage/updated') {
    const usage = normalizeUsage(data.usage ?? envelope.usage)
    return usage ? [{ type: 'usage', usage }] : []
  }
  if (name === 'run/end' || name === 'stream/end') return [{ type: 'end' }]
  if (name === 'force/stop' || name === 'run/cancelled') return [{ type: 'cancelled' }]
  if (['run/error', 'error', 'agent/error', 'stream/error'].includes(name)) return [{ type: 'failed' }]
  if (name === 'subscription/end') return [{ type: 'subscription_end' }]
  const reason = blockedEvent(name, data.type)
  return reason ? [{ type: 'blocked', reason }] : []
}

function chunk(modelId, id, created, delta, finishReason = null) {
  return { id, object: 'chat.completion.chunk', created, model: modelId, choices: [{ index: 0, delta, finish_reason: finishReason }] }
}

function terminalError(message) {
  return { error: { message: `${PREFIX}${message}` } }
}

export function createLingxiTransport(handle, { modelId, request } = {}, deps = {}) {
  const makeRuntime = deps.createRuntime ?? (options => createLingxiRuntime({ ...options, exePath: options.exePath ?? resolveLingxiRuntimeExe() }))

  async function fetch(input, init = {}) {
    const raw = input instanceof Request ? input.url : String(input)
    const method = init.method ?? (input instanceof Request ? input.method : 'GET')
    if (method !== 'POST') return failureResponse(400, '仅支持 POST 请求。')
    let body
    try {
      const text = init.body ?? (input instanceof Request ? await input.clone().text() : '')
      if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BODY_BYTES) return failureResponse(400, '请求内容过大或格式不受支持。')
      body = JSON.parse(text)
    } catch { return failureResponse(400, '请求体不是有效 JSON。') }
    if (!object(body) || body.model !== modelId || !Array.isArray(body.messages)) return failureResponse(400, '请求格式或模型参数不受支持。')
    if (body.stream !== true) return failureResponse(400, '实验版只接受流式文本请求。')
    // Tools are deliberately not forwarded. A history already containing tool
    // calls cannot be replayed faithfully and is refused rather than flattened.
    const converted = lingxiPromptFromMessages(body.messages)
    if (converted.error) return failureResponse(400, converted.error)
    const externalSignal = AbortSignal.any([init.signal, input instanceof Request ? input.signal : undefined, handle.signal, request?.signal].filter(Boolean))
    if (externalSignal.aborted) throw externalSignal.reason ?? new Error('aborted')
    let credential
    try {
      credential = await handle.getCredential()
      if (!await handle.isRouteCurrent()) return failureResponse(403, '当前模型、账号或实验渠道已停用，请刷新后重试。')
    } catch { return failureResponse(503, '无法确认当前账号和模型设置。') }
    if (typeof credential?.wpsSid !== 'string' || !credential.wpsSid) return failureResponse(401, 'WPS 灵犀登录态缺失，请重新导入 wps_sid。')
    const runtime = makeRuntime({
      exePath: deps.exePath ?? handle.runtimeExe, stateDir: handle.stateDir, wpsSid: credential.wpsSid,
      deviceId: handle.entry?.deviceId ? `ur-lingxi-${handle.entry.deviceId}` : undefined,
      spawnImpl: deps.spawnImpl,
    })
    try {
      await runtime.ensureStarted()
    } catch (error) {
      await runtime.dispose()
      return failureResponse(error?.status ?? 502, lingxiFailureMessage(error))
    }
    const id = `chatcmpl-lingxi-${randomUUID()}`, created = Math.floor(Date.now() / 1000)
    const reasoningEffort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : undefined
    const consumer = new AbortController()
    const signal = AbortSignal.any([externalSignal, consumer.signal])
    const stream = lingxiStream(runtime, { prompt: converted.prompt, modelId, reasoningEffort, signal, id, created, idleTimeoutMs: deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS })
    return new Response(new ReadableStream({
      async pull(controller) {
        try {
          const next = await stream.next()
          if (next.done) controller.close()
          else controller.enqueue(next.value)
        } catch (error) { controller.error(error) }
      },
      async cancel(reason) { consumer.abort(reason); await stream.return(reason) },
    }), { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' } })
  }
  return { fetch }
}

async function* lingxiStream(runtime, { prompt, modelId, reasoningEffort, signal, id, created, idleTimeoutMs }) {
  const state = { runId: '', sessionId: '', reasoning: '', content: '', usage: null }
  const queue = []
  let wake = null
  let sessionId = ''
  let subscriptionId = null
  let terminal = false
  let interrupted = false
  let idle = null
  let idleExpired = false
  let unsubscribe = () => {}
  const wakeup = () => { const fn = wake; wake = null; fn?.() }
  const abort = () => wakeup()
  // An acknowledged run can stall without ending its subscription. Silence
  // ends this generation, not the whole DSH host; never replay the request.
  const armIdle = () => {
    if (idle) clearTimeout(idle)
    idle = setTimeout(() => { idleExpired = true; wakeup() }, idleTimeoutMs)
  }
  signal?.addEventListener('abort', abort, { once: true })
  armIdle()
  unsubscribe = runtime.onEvent(event => {
    armIdle()
    for (const signalItem of normalizeLingxiEvent(event, state)) {
      if (signalItem.type === 'delta') state[signalItem.kind] += signalItem.text
      if (signalItem.type === 'usage') state.usage = signalItem.usage
      if (['end', 'cancelled', 'failed', 'closed', 'blocked', 'subscription_end'].includes(signalItem.type)) terminal = true
      queue.push(signalItem)
    }
    wakeup()
  })
  const next = async () => {
    while (!queue.length && !signal?.aborted && !idleExpired) {
      await new Promise(resolve => { wake = resolve })
    }
    if (queue.length) return queue.shift()
    if (signal?.aborted) return { type: 'aborted' }
    if (idleExpired) return { type: 'idle_timeout' }
    return { type: 'aborted' }
  }
  const stop = async () => {
    if (!sessionId || !state.runId) return
    if (!interrupted) { interrupted = true; await runtime.interrupt(sessionId, state.runId) }
  }
  try {
    sessionId = await runtime.openSession({ signal })
    state.sessionId = sessionId
    const started = await runtime.startRun({ sessionId, text: prompt, modelId, reasoningEffort, signal })
    state.runId = typeof started.run_id === 'string' ? started.run_id : ''
    // The observed official renderer subscribes after run/start with the run_id
    // returned in its acknowledgement. Do not keep a second session-wide
    // subscription that could receive events from other runs.
    subscriptionId = await runtime.subscribe(sessionId, { runId: state.runId, signal })
    if (signal?.aborted) { await stop(); return }
    let textStarted = false
    for (;;) {
      const item = await next()
      if (item.type === 'aborted') { await stop(); return }
      if (item.type === 'idle_timeout') {
        await stop()
        yield frame(terminalError('灵犀长时间未返回事件，本轮已请求中断且未正常完成，实验版不会自动重发。'))
        return
      }
      if (item.type === 'delta') {
        if (item.kind === 'reasoning') yield frame(chunk(modelId, id, created, { reasoning_content: item.text }))
        else {
          textStarted = true
          yield frame(chunk(modelId, id, created, { content: item.text }))
        }
        continue
      }
      if (item.type === 'usage') continue
      if (item.type === 'end') {
        yield frame(chunk(modelId, id, created, textStarted || state.reasoning ? {} : { role: 'assistant', content: '' }, 'stop'))
        if (state.usage) yield frame({ id, object: 'chat.completion.chunk', created, model: modelId, choices: [], usage: state.usage })
        yield frame('[DONE]')
        return
      }
      if (item.type === 'blocked') {
        await stop()
        yield frame(terminalError(`${item.reason}。实验版已请求中止，不会把官方工具当作 DSH 工具执行；请核对官方客户端状态。`))
        return
      }
      if (item.type === 'cancelled') {
        yield frame(terminalError('运行已中止，本轮未正常完成，实验版不会自动重发。'))
        return
      }
      if (item.type === 'failed') {
        yield frame(terminalError('灵犀返回了运行错误，本轮未正常完成。请核对官方客户端中的权限或额度状态。'))
        return
      }
      if (item.type === 'subscription_end' || item.type === 'closed') {
        yield frame(terminalError('灵犀回复中断，未收到正常结束事件。本轮不会自动重发。'))
        return
      }
    }
  } catch (error) {
    if (signal?.aborted) return
    yield frame(terminalError(error?.status ? lingxiFailureMessage(error) : '灵犀回复中断，未收到正常结束事件。本轮不会自动重发。'))
  } finally {
    if (idle) clearTimeout(idle)
    signal?.removeEventListener('abort', abort)
    unsubscribe()
    if (!terminal) await stop().catch(() => {})
    if (subscriptionId) await runtime.unsubscribe(subscriptionId).catch(() => {})
    if (sessionId) await runtime.deleteSession(sessionId).catch(() => {})
    await runtime.dispose()
  }
}

export const __testing = { normalizeUsage, isToolComponent }
