// 验证版：每轮新建 Playground 会话并携带本轮历史，不复用网页工作区。
const origin = 'https://studio.stepfun.com'
const dashboard = '/api/step.openapi.devcenter.Dashboard/'
const title = '阶跃 AI Studio（验证版）'
const invalid = () => new Error('Studio 响应格式异常或请求未完成')
function sanitizeCredential(c) {
  return typeof c?.token === 'string' && /^[A-Za-z0-9._~-]{1,16384}$/.test(c.token) ? { token: c.token } : null
}
async function post(fetch, credential, path, body, signal, stream = false) {
  if (!sanitizeCredential(credential)) throw new Error('请重新设置 Studio 凭据')
  const response = await fetch(origin + path, { method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', Accept: stream ? 'text/event-stream' : 'application/json',
      Origin: origin, 'oasis-appid': '10300', 'oasis-platform': 'web', 'oasis-language': 'zh', Cookie: `Oasis-Token=${credential.token}` }, body: JSON.stringify(body) })
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Studio 请求失败（HTTP ${response.status}）`) }
  if (stream) {
    if (!response.body || !/^text\/event-stream\b/i.test(response.headers.get('content-type') || '')) { await response.body?.cancel(); throw invalid() }
    return response
  }
  try { return await response.json() } catch { throw invalid() }
}
async function catalog(fetch, credential, signal) {
  const data = await post(fetch, credential, dashboard + 'GetStudioPlaygroundConfig', {}, signal)
  if (!Array.isArray(data?.chat?.models)) throw invalid()
  return data.chat.models.filter(m => typeof m?.model === 'string' && m.model).map(m => ({ id: m.model, name: typeof m.display_name === 'string' ? m.display_name : m.model,
    context: 0, output: Number(m.config?.find?.(v => v.key === 'max_tokens')?.max) || 0, efforts: [], attachment: false }))
}
// 保留角色、调用 id 和结果；用户文本中的角色标记不会变成消息边界。
function makeChat(body, model) {
  if (!Array.isArray(body.messages) || !body.messages.length) throw invalid()
  const system = [], history = []
  for (const m of body.messages) {
    let content = m.content ?? ''
    if (Array.isArray(content) && content.every(p => p?.type === 'text')) content = content.map(p => p.text).join('')
    if (typeof content !== 'string') throw new Error('Studio 验证版只支持文本')
    if (['system','developer'].includes(m.role)) system.push(content)
    else if (['assistant','user','tool'].includes(m.role)) history.push({ role: m.role, content, tool_calls: m.tool_calls, tool_call_id: m.tool_call_id })
    else throw invalid()
  }
  const tools = (body.tools || []).map(t => t.function).filter(t => t?.name)
  if (tools.length) system.push('若需调用工具，只输出一个 JSON 对象 {"studio_tool":{"name":"工具名","arguments":{}}}，不用代码围栏。否则直接回答。工具：' + JSON.stringify(tools))
  return { tools, chat: { model: { model_id: model, config: Number.isSafeInteger(body.max_tokens) ? { max_tokens: body.max_tokens } : {} }, content: JSON.stringify(history), system_prompt: system.join('\n'), asset_ids: [], enable_web_search: false } }
}
function translate(response, model, tools) {
  const decoder = new TextDecoder(), encoder = new TextEncoder(); let pending = '', answer = '', done = false
  const id = 'chatcmpl-' + crypto.randomUUID()
  function emit(c, delta, finish_reason = null) { c.enqueue(encoder.encode('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n')) }
  function frame(c, block) {
    const raw = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n'); if (!raw) return
    let e; try { e = JSON.parse(raw) } catch { throw invalid() }
    if (e.type === 'error') throw invalid()
    if (e.type === 'text_delta' && typeof e.data?.delta === 'string') {
      if (!tools.length) emit(c, { content: e.data.delta }); else { answer += e.data.delta; if (answer.length > 1024 * 1024) throw invalid() }
    }
    if (e.type !== 'done') return
    if (e.data?.final_status && e.data.final_status !== 'MESSAGE_STATUS_SUCCESS') throw invalid()
    let result; try { result = JSON.parse(answer) } catch {}
    let finish = 'stop'
    if (tools.length && result && Object.hasOwn(result, 'studio_tool')) {
      const call = result.studio_tool
      if (!tools.some(t => t.name === call?.name) || !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) throw invalid()
      emit(c, { tool_calls: [{ index: 0, id: 'call_' + crypto.randomUUID(), type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }); finish = 'tool_calls'
    } else if (answer) emit(c, { content: answer })
    emit(c, {}, finish); c.enqueue(encoder.encode('data: [DONE]\n\n')); done = true; c.terminate()
  }
  return new Response(response.body.pipeThrough(new TransformStream({
    start(c) { emit(c, { role: 'assistant' }) },
    transform(chunk, c) { pending += decoder.decode(chunk, { stream: true }); let split; while (!done && (split = /\r?\n\r?\n/.exec(pending))) { const block = pending.slice(0, split.index); pending = pending.slice(split.index + split[0].length); frame(c, block) } if (pending.length > 1024 * 1024) throw invalid() },
    flush() { if (!done) throw invalid() },
  })), { headers: { 'Content-Type': 'text/event-stream' } })
}
export const stepfunStudioSpec = Object.freeze({ id: 'stepfun-studio', title, baseUrl: origin + '/v1', protocol: 'openai-completions',
  authMethods: ['credential'], fallbackModels: [], acceptEmptyCatalog: true, pauseDisabledAccounts: true, retryRateLimited: false, sanitizeCredential,
  async parseCredential(raw, { fetch, signal }) { const credential = sanitizeCredential({ token: raw.trim() }); await catalog(fetch, credential, signal); return { credential, uid: 'studio-preview-slot', name: 'Studio 验证账号' } },
  async fetchModels(handle, { signal }) { const c = await handle.getCredential(); return c ? catalog(handle.fetch, c, signal) : [] },
  async createTransport(handle) { return { async fetch(input, init, { row }) {
    const req = input instanceof Request ? input : null
    if (new URL(req?.url ?? input).href !== origin + '/v1/chat/completions') throw invalid()
    const signal = init?.signal ?? req?.signal, credential = await handle.getCredential()
    const { chat, tools } = makeChat(JSON.parse(init?.body ?? await req?.text()), row.id)
    const created = await post(handle.fetch, credential, dashboard + 'CreateConversation', { type: 'CONVERSATION_TYPE_CHAT' }, signal)
    const conv = created?.conversation?.conversation_id; if (!conv) throw invalid()
    return translate(await post(handle.fetch, credential, '/api/stdhttp/v1/studio/stream', { conversation_id: String(conv), kind: 'chat', chat }, signal, true), row.id, tools)
  } } },
})
