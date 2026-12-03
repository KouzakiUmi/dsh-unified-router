import test from 'node:test'
import assert from 'node:assert/strict'
import { createMiniMaxTransport } from '../lib/managed-providers/minimax-code-transport.js'

const url = 'https://mcode.invalid/v1/chat/completions', m4 = 'MiniMax-M4', flash = 'MiniMax-M3.1-Flash'
const usage = { input: 8, output: 7, cacheRead: 5, cacheWrite: 3 }
const makeTool = (name = 'functions.read') => ({ name, description: '查看提供的数据', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } })
const asTool = t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })
const makeHandle = () => ({ isRouteCurrent: async () => true, fetch() { assert.fail('必须不发 HTTP') }, getCredential() { assert.fail('传输不自行读取凭据') } })

function fixture(modelId = m4) {
  const window = modelId === flash ? 512_000 : 400_000
  const row = { id: modelId, contextOptions: [window, 1_000_000], contextWindow: window, maxOutputLength: 128_000, output: 128_000 }
  const model = { id: modelId, api: 'openai-completions', provider: 'minimax-code', contextWindow: window, maxTokens: 128_000 }
  const request = { model: modelId, provider: model.provider }, context = { messages: [{ role: 'user', content: '你好', timestamp: 10 }] }
  return { modelId, handle: makeHandle(), request, model, row, context,
    body: { model: modelId, messages: [{ role: 'user', content: '你好' }], stream: true, stream_options: { include_usage: true }, store: false, max_tokens: 24 } }
}
const defaultRun = async (_handle, _payload, { onEvent }) => { await onEvent({ type: 'text', delta: '好' }); await onEvent({ type: 'done', reason: 'stop' }) }
function send(f, runProcess = defaultRun, init = {}, input = url, request = f.request) {
  return createMiniMaxTransport(f.handle, { modelId: f.modelId, request }, { runProcess }).fetch(input,
    { method: 'POST', body: JSON.stringify(f.body), ...init }, { row: f.row, model: f.model, request: f.request, context: f.context })
}
const events = async r => (await r.text()).trim().split(/\n\n/).map(s => { assert.match(s, /^data: /); return s === 'data: [DONE]' ? '[DONE]' : JSON.parse(s.slice(6)) })

function history(f) {
  const tool = makeTool(), old = makeTool('retired'), sys = '只用声明的工具', args = { path: '--command=这是历史参数' }
  const fields = { api: 'openai-completions', provider: 'other', model: 'old-model', timestamp: 22, usage: { ...usage, totalTokens: 23 } }
  f.context = { systemPrompt: sys, tools: [old], messages: [
    { role: 'system', content: '', sections: { bit: '旧版', tail: '当前约束' }, toolsAdded: [{ ...tool, execute() { assert.fail('不能执行') }, secret: 'secret-tool' }] },
    { role: 'user', content: [{ type: 'text', text: '位置？', textSignature: 'secret-signature' }] },
    { role: 'assistant', ...fields, diagnostics: ['secret-internal'], responseId: 'secret-trace', stopReason: 'toolUse', content: [
      { type: 'thinking', thinking: '历史思考' }, { type: 'text', text: '我来查' }, { type: 'toolCall', id: 'call_1', name: tool.name, arguments: args, thoughtSignature: 'secret-replay' }] },
    { role: 'toolResult', toolCallId: 'call_1', toolName: tool.name, isError: false, content: [{ type: 'text', text: '第一行' }, { type: 'text', text: '结果' }], details: 'secret-details' },
    { role: 'system', content: '第二段', sections: { bit: null }, toolsRemoved: [{ name: old.name }] },
    { role: 'user', content: '继续' },
  ] }
  f.body.messages = [{ role: 'system', content: sys + '\n\n第二段\n\n当前约束' }, { role: 'user', content: [{ type: 'text', text: '位置？' }] },
    { role: 'assistant', content: '我来查', tool_calls: [{ id: 'call_1', type: 'function', function: { name: tool.name, arguments: JSON.stringify(args) } }] },
    { role: 'tool', content: '第一行\n结果', tool_call_id: 'call_1' }, { role: 'user', content: '继续' }]
  f.body.tools = [asTool(tool)]
  return f
}

test('真实多轮只传 PiAi 字段、折叠系统和工具变更，不传宿主元数据、签名、Cookie 或进程配置', async () => {
  const f = history(fixture())
  let ran = 0, captured
  const response = await send(f, async (h, payload, { onEvent }) => {
    assert.equal(h, f.handle); captured = payload; ran++
    await onEvent({ type: 'thinking', delta: '想' }); await onEvent({ type: 'text', delta: '答' })
    await onEvent({ type: 'tool', id: 'res1', name: 'functions.read', arguments: { path: '文件' } })
    await onEvent({ type: 'tool', id: 'res2', name: 'functions.read', arguments: { path: '第二个' } })
    await onEvent({ type: 'done', reason: 'toolUse', usage })
  }, { headers: { authorization: 'Bearer secret-http', cookie: 'secret-cookie' } })
  const frames = await events(response)
  assert.deepEqual(Object.keys(captured).sort(), ['modelId', 'context', 'contextWindow', 'maxTokens'].sort())
  assert.equal(ran, 1); assert.equal(captured.modelId, m4); assert.equal(captured.contextWindow, 400_000); assert.equal(captured.maxTokens, 24)
  assert.deepEqual(captured.context.tools, [makeTool()]); assert.equal(captured.context.systemPrompt, f.body.messages[0].content)
  assert.deepEqual(captured.context.messages.map(m => m.role), ['user', 'assistant', 'toolResult', 'user'])
  assert.equal(captured.context.messages[1].usage.input, 8); assert.deepEqual(captured.context.messages[1].content[2].arguments, { path: '--command=这是历史参数' })
  assert.equal(captured.context.messages[2].toolCallId, 'call_1'); assert.doesNotMatch(JSON.stringify(captured), /secret-|execute|diagnostics/)
  assert.deepEqual(frames[0].choices[0].delta, { role: 'assistant', reasoning_content: '想' }); assert.equal(frames[1].choices[0].delta.content, '答')
  assert.deepEqual(frames[2].choices[0].delta.tool_calls.map(c => [c.index, c.id, c.function.arguments]), [[0, 'res1', '{"path":"文件"}'], [1, 'res2', '{"path":"第二个"}']])
  assert.equal(frames[3].choices[0].finish_reason, 'tool_calls'); assert.deepEqual(frames[3].usage, { prompt_tokens: 16, completion_tokens: 7, total_tokens: 23, prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 3 } })
  assert.equal(frames[4], '[DONE]'); assert.equal(response.headers.get('x-should-retry'), 'false')
})

test('两模型各两档；短预算、非流、usage 缺省、Request 入参按实际绑定处理', async () => {
  for (const modelId of [m4, flash]) for (const large of [true, false]) {
    const f = fixture(modelId)
    const window = large ? 1_000_000 : f.row.contextWindow
    f.row.contextWindow = f.model.contextWindow = window
    delete f.body.max_tokens; f.body.max_completion_tokens = 5; f.body.stream = false; f.request.maxTokens = 6
    const request = new Request(url, { method: 'POST', body: JSON.stringify(f.body) })
    let ran = 0
    const r = await createMiniMaxTransport(f.handle, { modelId, request: f.request }, { runProcess: async (_, p, { onEvent }) => {
      ran++; assert.equal(p.contextWindow, window); assert.equal(p.modelId, modelId); assert.equal(p.maxTokens, 5)
      onEvent({ type: 'thinking', delta: '想' }); onEvent({ type: 'text', delta: '一' }); onEvent({ type: 'text', delta: '二' }); onEvent({ type: 'done', reason: 'length' })
    } }).fetch(request, {}, f)
    const reply = await r.json()
    assert.equal(ran, 1); assert.equal(reply.model, modelId); assert.ok(!Object.hasOwn(reply, 'usage'))
    assert.deepEqual(reply.choices[0], { index: 0, finish_reason: 'length', message: { role: 'assistant', content: '一二', reasoning_content: '想' } })
  }
})

test('正常 agent-loop 的冻结请求允许 sessionId/toolHistory/signal，单发允许 purpose，不透传这些本地元数据', async () => {
  const f = fixture(), tool = makeTool()
  f.context.tools = [tool]; f.body.tools = [asTool(tool)]
  const config = { provider: 'minimax-code', model: m4, maxTokens: 128_000 }
  const header = { config, adapterDefaults: { maxTokens: true }, tools: [tool] }
  f.request = Object.freeze({ ...header.config, messages: Object.freeze([{ role: 'user', content: [{ type: 'text', text: '你好' }] }]),
    toolHistory: { tools: [tool], updates: [{ messageId: 'secret-history-id', additions: [tool] }] }, tools: header.tools,
    sessionId: 'secret-agent-loop-session', signal: new AbortController().signal })
  let ran = 0
  const run = async (_, payload, { onEvent }) => {
    ran++; assert.doesNotMatch(JSON.stringify(payload), /secret-|toolHistory|sessionId|adapterDefaults|signal|purpose/)
    await onEvent({ type: 'done', reason: 'stop' })
  }
  assert.equal((await events(await send(f, run))).at(-1), '[DONE]')
  f.request = { ...config, purpose: 'session-title', messages: f.request.messages }
  assert.equal((await events(await send(f, run))).at(-1), '[DONE]'); assert.equal(ran, 2)
})

test('错误型号、上下文、端点、参数、图像及命令路径覆盖均在 worker 前拒绝', async () => {
  const changes = [f => { f.modelId = 'minimax/' + m4 }, f => { f.model.id = flash }, f => { f.row.id = flash }, f => { f.request.model = 'MiniMax-M3' },
    f => { f.row.contextWindow = 1_000_000; f.row.contextOptions = [400_000] }, f => { f.row.contextOptions = [512_000]; f.model.contextWindow = f.row.contextWindow = 512_000 },
    f => { f.row.enabled = false }, f => { f.body.max_tokens = 128_001 }, f => { f.body.max_tokens = null }, f => { f.body.max_tokens = -3 }, f => { f.body.max_completion_tokens = 3 },
    f => { f.body.context_window = 1_000_000 }, f => { f.body.tool_choice = 'required' }, f => { f.body.stop = ['x'] }, f => { f.body.store = true }, f => { f.body.n = 2 },
    f => { f.request.maxTokens = 5 }, f => { f.request.temperature = 0 }, f => { f.request.reasoningEffort = 'off' }, f => { f.request.stop = ['stop'] },
    f => { f.request.captureTokens = true }, f => { f.request.providerOptions = {} }, f => { f.request.reasoning = 'medium' },
    f => { f.body.messages = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;secret-image' } }] }] },
    f => { f.context.messages[0].content = [{ type: 'image', data: 'secret-img', mimeType: 'image/png' }] }, f => { f.request.messages = [{ role: 'user', content: [{ type: 'file', path: '/secret-path' }] }] },
    f => { f.request.cliEntry = '/secret-path' }, f => { f.context.workspaceDir = '/secret-path' }, f => { f.body.extra_body = { cwd: '/secret-path' } },
    f => { f.request.provider = 'openai' }, f => { f.model.api = 'openai-responses' }, f => { f.model.baseUrl = 'file:///secret-path' },
    f => { f.body.messages[0].content += 'secret-altered' }, f => { f.body.tools = [asTool(makeTool('new_tool'))] },
    f => { f.handle.signal = 'not an AbortSignal' }, f => { f.context = undefined }]
  for (const change of changes) {
    const f = fixture(); change(f)
    let ran = 0
    const r = await send(f, async () => ran++)
    assert.equal(r.status, 400, change.toString()); assert.equal(ran, 0); assert.doesNotMatch(await r.text(), /secret-|AbortSignal|Error:/)
  }
  for (const [input, opts] of [['https://agent.minimax.cn/v1/chat/completions', {}], [url + '?q=secret-key', {}], [url + '#secret', {}], [url, { method: 'GET' }], [url, { body: '{secret-body' }]]) {
    const r = await send(fixture(), () => assert.fail('禁止启动'), opts, input)
    assert.equal(r.status, 400); assert.doesNotMatch(await r.text(), /secret/)
  }
})

test('跨渠道 Responses 的长工具 ID 按真实 wire 精确成对缩短，不允许串轮或覆盖原生历史', async () => {
  const f = history(fixture()), long = 'call_1|' + 'long_item'.repeat(65), short = 'call_1_3z2tc91t'
  const toolCall = f.context.messages[2].content[2], result = f.context.messages[3]
  toolCall.id = result.toolCallId = long
  f.body.messages[2].tool_calls[0].id = f.body.messages[3].tool_call_id = short
  let payload
  const res = await send(f, async (_, p, { onEvent }) => { payload = p; await onEvent({ type: 'done', reason: 'stop' }) })
  assert.equal((await events(res)).at(-1), '[DONE]')
  assert.equal(payload.context.messages[1].content[2].id, short); assert.equal(payload.context.messages[2].toolCallId, short)
  assert.equal(toolCall.id, long); assert.equal(result.toolCallId, long)
  f.body.messages[3].tool_call_id = long
  assert.equal((await send(f, () => assert.fail('错误配对不得出站'))).status, 400)
})

test('超限 JSON 在入口拒绝；积压的流式文本施加背压直至读取，末帧不伪造 usage', async () => {
  const f = fixture(), large = 'x'.repeat(32 * 1024 * 1024 + 10)
  const rejected = await send(f, () => assert.fail('输入超大不得启动'), { body: large }); assert.equal(rejected.status, 400)
  const ready = Promise.withResolvers(); let afterFirst = false
  const r = await send(f, async (_, __, { onEvent }) => {
    ready.resolve(); await onEvent({ type: 'text', delta: 'y'.repeat(65 * 1024) }); afterFirst = true
    await onEvent({ type: 'done', reason: 'stop' })
  })
  await ready.promise; await Promise.resolve(); assert.equal(afterFirst, false)
  const frames = await events(r); assert.ok(afterFirst); assert.equal(frames.at(-1), '[DONE]'); assert.ok(!Object.hasOwn(frames.at(-2), 'usage'))
})

test('工具形状及历史绑定不匹配 fail closed；tool 仅在干净收尾后提交，异常不上交半个批次', async () => {
  for (const change of [f => { f.body.tools[0].function.description = 'other' }, f => { f.body.tools[0].function.strict = true },
    f => { f.body.messages[2].tool_calls[0].function.arguments = '{}' }, f => { f.context.messages[3].toolCallId = 'missing' },
    f => { f.context.messages[2].content[2].argumentsError = 'secret-broken-json' },
    f => { f.context.messages[3].content = [{ type: 'image', data: 'secret' }] }]) {
    const f = history(fixture()); change(f)
    assert.equal((await send(f, () => assert.fail('禁止启动'))).status, 400)
  }
  for (const sequence of [[], [{ type: 'done', reason: 'toolUse' }], [{ type: 'tool', id: 'i', name: 'unlisted', arguments: {} }],
    [{ type: 'tool', id: 'i', name: 'functions.read', arguments: {} }, { type: 'done', reason: 'stop' }],
    [{ type: 'tool', id: 'i', name: 'functions.read', arguments: {} }, { type: 'tool', id: 'i', name: 'functions.read', arguments: {} }],
    [{ type: 'done', reason: 'stop' }, { type: 'text', delta: 'late' }], [{ type: 'done', reason: 'stop', usage: { input: 0 } }]]) {
    const f = history(fixture())
    const r = await send(f, async (_, __, { onEvent }) => { for (const e of sequence) await onEvent(e) })
    const frames = await events(r); assert.deepEqual(frames.map(v => !!v.error), [true]); assert.doesNotMatch(JSON.stringify(frames), /tool_calls|\[DONE\]|unlisted/)
  }
  const f = history(fixture())
  const r = await send(f, async (_, __, { onEvent }) => {
    await onEvent({ type: 'text', delta: '部分' }); await onEvent({ type: 'tool', id: 'i', name: 'functions.read', arguments: { x: 'secret-arg' } })
    await onEvent({ type: 'done', reason: 'toolUse' }); throw Object.assign(new Error('secret-stderr'), { code: 'MINIMAX_PROCESS_QUOTA' })
  })
  const frames = await events(r); assert.equal(frames[0].choices[0].delta.content, '部分'); assert.match(frames[1].error.message, /额度/)
  assert.doesNotMatch(JSON.stringify(frames), /secret|tool_calls|\[DONE\]/)
})

test('停用或固定错误不换号不重试；未识别的 stderr/细节不泄露', async () => {
  const f = fixture(); f.body.stream = false; let runs = 0
  f.handle.isRouteCurrent = async () => false
  const r = await send(f, () => runs++); assert.equal(runs, 0); assert.equal(r.status, 422); assert.match((await r.json()).error.message, /绑定/)
  f.handle.isRouteCurrent = async () => true
  for (const code of ['MINIMAX_PROCESS_AUTH', 'private-error-code']) {
    const r = await send(f, () => { runs++; throw Object.assign(new Error('secret-error'), { code }) })
    assert.equal(r.status, 422); assert.equal(r.headers.get('x-should-retry'), 'false'); const text = await r.text()
    assert.doesNotMatch(text, /private-error|secret-error/); assert.match(text, code.endsWith('AUTH') ? /重新登录/ : /未完成/)
  }
  assert.equal(runs, 2)
})

test('调用前/读取请求/读流/宿主卸载均取消，外部 abort reason 不泄露', async () => {
  const f = fixture(); const pre = new AbortController(); pre.abort('secret-before')
  await assert.rejects(send(f, () => assert.fail('禁止启动'), { signal: pre.signal }), { name: 'AbortError', message: 'MiniMax Code 操作已取消' })
  const mid = new AbortController(); let inputCancelled = false
  const req = new Request(url, { method: 'POST', signal: mid.signal, duplex: 'half', body: new ReadableStream({ cancel() { inputCancelled = true } }) })
  const pending = createMiniMaxTransport(f.handle, f, { runProcess: () => assert.fail('禁止启动') }).fetch(req, {}, f)
  mid.abort('secret-read'); await assert.rejects(pending, { name: 'AbortError' }); assert.equal(inputCancelled, true)
  const nonstream = fixture(); nonstream.body.stream = false
  const checked = Promise.withResolvers(), grant = Promise.withResolvers(), abortCheck = new AbortController(); let runs = 0
  nonstream.handle.isRouteCurrent = () => { checked.resolve(); return grant.promise }
  const waitingForCheck = send(nonstream, () => runs++, { signal: abortCheck.signal })
  await checked.promise; abortCheck.abort('secret-check'); await assert.rejects(waitingForCheck, { name: 'AbortError' }); grant.resolve(true)
  await Promise.resolve(); assert.equal(runs, 0)
  for (const side of ['reader', 'host', 'caller']) {
    const f = fixture(), kill = new AbortController(); f.handle.signal = side === 'host' ? kill.signal : undefined
    if (side === 'caller') f.request.signal = kill.signal
    let notify; const workerAborted = new Promise(resolve => { notify = resolve })
    const r = await send(f, (_, __, { signal, onEvent }) => new Promise(resolve => {
      signal.addEventListener('abort', () => { notify(); resolve() }, { once: true }); onEvent({ type: 'text', delta: '开始' })
    }))
    const reader = r.body.getReader(); assert.equal((await reader.read()).done, false)
    if (side === 'reader') await reader.cancel('secret-cancel')
    else { const waiting = reader.read(); kill.abort('secret-cancel'); await assert.rejects(waiting, { name: 'AbortError', message: 'MiniMax Code 操作已取消' }) }
    await workerAborted
  }
})
