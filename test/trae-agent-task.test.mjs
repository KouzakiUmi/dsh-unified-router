import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const kernel = new URL('./kernel.mjs', import.meta.url).href
const hooks = registerHooks({
  resolve(id, context, next) {
    return id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, context)
  },
})

async function loadModule(path) {
  const entry = new URL(path, import.meta.url)
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
    platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'],
  })
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)
}

const agentTask = await loadModule('../vendor/channel-pack/src/trae-agent-task.ts')
const { TraeAdapter } = await loadModule('../vendor/channel-pack/src/trae-adapter.ts')
const {
  buildTraeAgentTaskBody, flattenTraeAgentTaskMessages, mergeTraeAgentArgumentPieces,
  sealTraeAgentTaskBody, traeAgentTaskHeaders, traeAgentTaskModelId, traeAgentTaskToolNote,
  unsealTraeAgentTaskBody, unwrapTraeAgentToolCall, uploadTraeAgentTaskImage,
  TRAE_AGENT_TASK_CLIENT, TRAE_AGENT_TASK_PATH, TRAE_AGENT_TASK_UPLOAD_PATH,
  TRAE_AGENT_TASK_UPLOAD_DONE_PATH, TRAE_AGENT_TASK_BILLING_HOST,
} = agentTask

const frame = (event, data) => `event:${event}\ndata:${JSON.stringify(data)}\n\n`
const taskResponse = (text, content = 'text/event-stream') => new Response(text, {
  status: 200, headers: { 'content-type': content },
})
const userMessage = text => ({ role: 'user', content: [{ type: 'text', text }] })
const CREDENTIAL = {
  uid: 'fixture-uid', access_token: 'fixture-token', machine_id: 'fixture-machine',
  device_id: '123456789012345',
}
const PRODUCT = { appId: '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8', deviceBrand: 'PC' }

test('seal 固定客户端格式：pin 是 8 字节 hex、nonce 在前、at 作 AAD', () => {
  const salt = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7])
  const nonce = Buffer.from([...Array(12).keys()])
  const sealed = sealTraeAgentTaskBody('{"hello":"world"}', { salt, nonce, at: 1700000000 })
  assert.equal(sealed.pin, '0001020304050607')
  assert.equal(sealed.at, '1700000000')
  assert.equal(sealed.body, 'AAECAwQFBgcICQoLxWu/Gu71sow70S4EH04bt4IjhTvVsuLR5pyDqsUVJVsS')
  const blob = Buffer.from(sealed.body, 'base64')
  assert.deepEqual(blob.subarray(0, 12), nonce)
  assert.equal(blob.length, 12 + 17 + 16)
  assert.equal(unsealTraeAgentTaskBody(sealed.body, sealed.pin, sealed.at), '{"hello":"world"}')
  assert.throws(() => unsealTraeAgentTaskBody(sealed.body, sealed.pin, '1700000001'))
  assert.throws(() => unsealTraeAgentTaskBody(sealed.body, '0001020304050608', sealed.at))
  assert.throws(() => sealTraeAgentTaskBody('x', { salt: Buffer.alloc(4) }), /8 字节/)
  assert.notEqual(sealTraeAgentTaskBody('x').body, sealTraeAgentTaskBody('x').body)
})

test('Agent 任务请求头对齐当前客户端身份与设备', () => {
  const sealed = { pin: '0001020304050607', at: '1700000000' }
  const headers = traeAgentTaskHeaders(CREDENTIAL, PRODUCT, sealed)
  assert.equal(headers['User-Agent'], 'TraeClient/TTNet')
  assert.equal(headers['X-App-Version'], TRAE_AGENT_TASK_CLIENT.version)
  assert.equal(headers['X-Ide-Version-Code'], TRAE_AGENT_TASK_CLIENT.code)
  assert.equal(headers['X-Plugin-Channel'], 'stable_cn')
  assert.equal(headers['X-Harness'], '1')
  assert.equal(headers['X-Bridge-Transport'], 'aha')
  assert.equal(headers['X-Request-Pin'], sealed.pin)
  assert.equal(headers['X-Requested-At'], sealed.at)
  assert.equal(headers['X-Device-Id'], '123456789012345')
  assert.equal(headers['X-Machine-Id'], CREDENTIAL.machine_id)
  assert.match(headers.Traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  assert.match(headers['X-Flow-Traceparent'], /^04-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  assert.equal('X-Helios' in headers, false)
  assert.equal('X-Medusa' in headers, false)
})

test('旧设备存档在 Agent 任务头与体中使用同一个 15 位设备号', () => {
  const legacy = { ...CREDENTIAL, device_id: 'b'.repeat(32), machine_id: 'a'.repeat(32) }
  const sealed = { pin: '0001020304050607', at: '1700000000' }
  const headers = traeAgentTaskHeaders(legacy, PRODUCT, sealed)
  const body = buildTraeAgentTaskBody({
    model: 'DeepSeek-V4-Flash', credential: legacy,
    messages: [userMessage('hi')], now: new Date('2026-12-26T00:00:00Z'),
  })
  assert.ok(body)
  assert.match(headers['X-Device-Id'], /^\d{15}$/)
  assert.equal(body.device_id, headers['X-Device-Id'])
  assert.equal(JSON.parse(body.render_context.variables).unique_user_id, headers['X-Device-Id'])
})

test('Agent 任务请求体：system 规则、单条 prompt、工具 MCP 映射与推理档位', () => {
  const body = buildTraeAgentTaskBody({
    model: 'DeepSeek-V4-Flash__dev',
    credential: CREDENTIAL,
    system: 'be brief',
    messages: [
      { role: 'system', content: 'developer rule' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '晴' },
      { role: 'user', content: '再说一次' },
    ],
    tools: [{ name: 'get_weather', description: 'weather', parameters: { city: { type: 'string', required: true } } }],
    effort: 'high',
    conversationId: 'conv-1',
    now: new Date('2026-12-22T08:00:00Z'),
  })
  assert.equal(body.config_name, 'DeepSeek-V4-Flash')
  assert.equal(body.model_name, 'DeepSeek-V4-Flash')
  assert.equal(body.agent_type, 'solo_agent')
  assert.equal(body.function, 'solo_agent')
  assert.equal(body.agent_version, 'v3')
  assert.equal(body.conversation_id, 'conv-1')
  assert.equal(body.user_id, CREDENTIAL.uid)
  assert.equal(body.device_id, CREDENTIAL.device_id)
  assert.equal(body.ide_version, TRAE_AGENT_TASK_CLIENT.version)
  assert.equal(body.plugin_channel, 'stable_cn')
  assert.equal(body.reasoning_effort_level, 'high')
  assert.deepEqual(body.raw_rules, [
    { file_path: 'SYSTEM_INSTRUCTIONS.md', content: 'be brief\n\ndeveloper rule', rule_type: 'always_apply' },
  ])
  const prompt = body.user_input.messages[0].text_content
  assert.match(prompt, /User: hi/)
  assert.match(prompt, /Assistant called tool get_weather/)
  assert.match(prompt, /Tool result \(call_id=c1, name=get_weather\):\n晴/)
  assert.match(prompt, /User: 再说一次/)
  assert.ok(prompt.includes(traeAgentTaskToolNote(['get_weather'])))
  assert.deepEqual(JSON.parse(body.query), [{ type: 'text', data: { content: prompt } }])
  assert.deepEqual(body.mcp_tool_name, { client: ['get_weather'] })
  assert.equal(body.mcp_tool_list[0].server_name, 'client')
  assert.deepEqual(body.mcp_tool_list[0].tools[0], {
    name: 'get_weather',
    full_label: 'client_get_weather',
    description: 'weather',
    input_schema: JSON.stringify({ type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }),
  })
  const vars = JSON.parse(body.render_context.variables)
  assert.equal(vars.custom_agent_prompt, 'be brief\n\ndeveloper rule')
  assert.equal(vars.powered_by, 'DeepSeek-V4-Flash')
  assert.equal(vars.date, '2026-12-22')
  assert.equal(vars.input, prompt)
  assert.equal(traeAgentTaskModelId('glm-5__max'), 'glm-5')
  assert.equal(traeAgentTaskModelId('qwen4-max'), 'qwen4-max')
})

test('当前轮带图进入上传清单，历史图片记占位，远程 URL 无法上传时回退', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const flat = flattenTraeAgentTaskMessages([
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: png } }] },
  ])
  assert.ok(flat)
  assert.equal(flat.images.length, 1)
  assert.match(flat.prompt, /\[Image #1\]/)
  const body = buildTraeAgentTaskBody({
    model: 'fixture', credential: CREDENTIAL,
    messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: png } }] }],
    flat, imageIds: ['resource-1'],
  })
  assert.ok(body)
  assert.deepEqual(JSON.parse(body.query), [
    { type: 'text', data: { content: body.user_input.messages[0].text_content } },
    { type: 'image', data: { image_id: 'resource-1' } },
  ])
  assert.deepEqual(body.user_input.messages[1], { type: 'image', image_id: 'resource-1' })
  assert.equal(flattenTraeAgentTaskMessages([
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/a.png' } }] },
  ]), undefined)
  const unseen = flattenTraeAgentTaskMessages([
    { role: 'user', content: [{ type: 'image_url', image_url: { url: png } }] },
  ], { sees: false })
  assert.equal(unseen.images.length, 0)
  assert.match(unseen.prompt, /can't see/)
  const earlier = buildTraeAgentTaskBody({
    model: 'fixture', credential: CREDENTIAL,
    messages: [
      { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'x' } }] },
      { role: 'assistant', content: '看到了' },
      { role: 'user', content: '继续说' },
    ],
  })
  assert.match(earlier.user_input.messages[0].text_content, /\[历史图片/)
})

test('Agent 任务图片上传请求、CRC32 与资源 ID 回写', async () => {
  const calls = []
  const image = { data: Buffer.from('png-bytes'), mime: 'image/png' }
  const id = await uploadTraeAgentTaskImage(CREDENTIAL, PRODUCT, image, {
    cache: new Map(),
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init })
      if (calls.length === 1) return Response.json({
        store_infos: [{ store_uri: 'obj/a.png', auth: 'store-key' }],
        upload_hosts: ['upload.example'], session_key: 'session-1',
      })
      if (calls.length === 2) return new Response(null, { status: 200 })
      return Response.json({ override_resource_id: 'resource-1' })
    },
  })
  assert.equal(id, 'resource-1')
  assert.equal(calls.length, 3)
  assert.equal(calls[0].url, TRAE_AGENT_TASK_BILLING_HOST + TRAE_AGENT_TASK_UPLOAD_PATH)
  assert.equal(calls[1].url, 'https://upload.example/obj/a.png')
  assert.equal(calls[1].init.method, 'PUT')
  assert.equal(calls[1].init.headers.Authorization, 'store-key')
  assert.equal(calls[1].init.headers['Content-CRC32'], '5153b5a2')
  assert.equal(calls[1].init.headers['Content-Type'], 'image/png')
  assert.equal(calls[2].url, TRAE_AGENT_TASK_BILLING_HOST + TRAE_AGENT_TASK_UPLOAD_DONE_PATH)
  assert.deepEqual(JSON.parse(calls[2].init.body), {
    oids: ['obj/a.png'], success_oids: ['obj/a.png'], session_key: 'session-1', biz_type: 'image',
  })
})

test('工具参数分片合并与 run_mcp 解包', () => {
  assert.deepEqual(mergeTraeAgentArgumentPieces(['{"city":"北"}', '{"city":"京"}']), { city: '北京' })
  assert.deepEqual(mergeTraeAgentArgumentPieces(['{"city":"北京"}', '{"city":"北京"}']), { city: '北京' })
  assert.deepEqual(mergeTraeAgentArgumentPieces(['{"city":', '"北京"}']), { city: '北京' })
  assert.equal(mergeTraeAgentArgumentPieces(['{"city":']), undefined)
  const declared = new Set(['get_weather'])
  assert.deepEqual(
    unwrapTraeAgentToolCall('run_mcp', JSON.stringify({ args: { city: '北京' }, server_name: 'client', tool_name: 'get_weather' }), declared),
    { name: 'get_weather', arguments: '{"city":"北京"}' },
  )
  assert.deepEqual(
    unwrapTraeAgentToolCall('run_mcp', JSON.stringify({ args: { city: '北京' }, tool_name: 'client_get_weather' }), declared),
    { name: 'get_weather', arguments: '{"city":"北京"}' },
  )
  assert.deepEqual(unwrapTraeAgentToolCall('Get-Weather', '{"city":"北京"}', declared), { name: 'get_weather', arguments: '{"city":"北京"}' })
})

test('上游 Task 还原到唯一的新建 subagent 工具，并保留类型与语言', () => {
  const offered = [
    { name: 'subagent_fork', description: 'Fork an existing conversation into another agent.', parameters: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] } },
    { name: 'subagent', description: 'Start a new agent that knows only its prompt.', parameters: { type: 'object', properties: {
      prompt: { type: 'string' }, subagent_type: { type: 'string', enum: ['general-purpose'] }, response_language: { type: 'string' },
    }, required: ['prompt'] } },
  ]
  const declared = new Set(offered.map(tool => tool.name))
  const call = unwrapTraeAgentToolCall('Task', JSON.stringify({ query: '调研', subagent_type: 'general-purpose', response_language: 'zh' }), declared, offered)
  assert.equal(call.name, 'subagent')
  assert.deepEqual(JSON.parse(call.arguments), { prompt: '调研', response_language: 'zh', subagent_type: 'general-purpose' })
})

test('Task 遇到多个新建 agent 工具、fork 语义或参数形状不符时不猜测', () => {
  const fork = { name: 'subagent_fork', description: 'Fork the current conversation.', parameters: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] } }
  const fresh = { name: 'subagent', description: 'Start a new agent from a prompt.', parameters: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] } }
  const args = JSON.stringify({ query: '调研' })
  assert.equal(unwrapTraeAgentToolCall('Task', args, new Set(['subagent_fork', 'subagent']), [fork, fresh]).name, 'subagent')
  assert.equal(unwrapTraeAgentToolCall('Task', args, new Set(['subagent_fork']), [fork]).name, 'Task')
  assert.equal(unwrapTraeAgentToolCall('Task', args, new Set(['subagent', 'spawn_agent']), [fresh, { ...fresh, name: 'spawn_agent' }]).name, 'Task')
  assert.equal(unwrapTraeAgentToolCall('Task', JSON.stringify({ query: '调研', unknown: true }), new Set(['subagent']), [fresh]).name, 'Task')
})

function fixture(replies, options = {}) {
  const requests = []
  const adapter = new TraeAdapter({
    ...options,
    resolveCredential: async () => CREDENTIAL,
    refresh: async () => CREDENTIAL,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/api/v1/commercial/get_session_usage')) {
        return options.billingReply?.() ?? Response.json({ data: { user_usage_group_by_session: {
          extra_info: { input_token: 1 },
        } } })
      }
      requests.push({ url: String(url), init })
      assert.ok(replies.length > 0, '不应再发起一次请求')
      return replies.shift()()
    },
  })
  return { requests, adapter, run: request => Array.fromAsync(adapter.stream(request)) }
}
const textOf = rows => rows.filter(row => row.type === 'block-end' && row.block.type === 'text').map(row => row.block.text).join('')
const reasoningOf = rows => rows.filter(row => row.type === 'block-end' && row.block.type === 'reasoning').map(row => row.block.text).join('')
const toolBlocks = rows => rows.filter(row => row.type === 'block-end' && row.block.type === 'tool-call').map(row => row.block)

test('llm_utils_chat 返回 403+4011 时回退 Agent 任务，成功后在 1 小时内直接走任务', async () => {
  const taskText = frame('thought', { thought: '', reasoning_content: 'thinking' })
    + frame('thought', { thought: '你好' })
    + frame('token_usage', { prompt_tokens: 10, completion_tokens: 3, reasoning_tokens: 1, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 })
    + frame('turn_completion', { task_completion: true })
  const t = fixture([
    () => Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 }),
    () => taskResponse(taskText),
    () => taskResponse(taskText),
  ])
  const request = { model: 'DeepSeek-V4-Flash', sessionId: 'conv-1', messages: [userMessage('hi')] }
  const rows = await t.run(request)
  assert.equal(textOf(rows), '你好')
  assert.equal(reasoningOf(rows), 'thinking')
  assert.equal(rows.at(-1).reason.kind, 'stop')
  assert.equal(t.requests.length, 2)
  assert.match(t.requests[0].url, /llm_utils_chat$/)
  assert.match(t.requests[1].url, new RegExp(`${TRAE_AGENT_TASK_PATH.replaceAll('/', '\\/')}$`))
  const taskHeaders = new Headers(t.requests[1].init.headers)
  const pin = taskHeaders.get('x-request-pin')
  const at = taskHeaders.get('x-requested-at')
  assert.match(pin, /^[0-9a-f]{16}$/)
  assert.match(at, /^\d{10}$/)
  const plain = unsealTraeAgentTaskBody(t.requests[1].init.body, pin, at)
  const body = JSON.parse(plain)
  assert.equal(body.config_name, 'DeepSeek-V4-Flash')
  assert.equal(body.conversation_id, 'conv-1')
  assert.match(body.user_input.messages[0].text_content, /User: hi/)

  const second = await t.run(request)
  assert.equal(textOf(second), '你好')
  assert.equal(t.requests.length, 3)
  assert.match(t.requests[2].url, /create_agent_task$/)
})

test('dsh-providers-hub 网关头实现开启时，仅 Agent 任务自动生成与 trace 同源的两个头', async () => {
  const taskText = frame('thought', { thought: '你好' }) + frame('turn_completion', { task_completion: true })
  const t = fixture([
    () => Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 }),
    () => taskResponse(taskText),
  ], { gatewaySignature: () => ({ enabled: true }) })
  const rows = await t.run({ model: 'DeepSeek-V4-Flash', messages: [userMessage('hi')] })
  assert.equal(textOf(rows), '你好')
  assert.equal(t.requests.length, 2)
  const solo = new Headers(t.requests[0].init.headers)
  assert.equal(solo.get('x-helios'), null)
  assert.equal(solo.get('x-medusa'), null)
  const task = new Headers(t.requests[1].init.headers)
  const trace = task.get('x-custom-trace-id')
  const traceSpan = task.get('traceparent').split('-')[2]
  assert.match(trace, /^[0-9a-f]{32}$/)
  assert.equal(task.get('x-helios'), `1:${trace}:${traceSpan}`)
  assert.equal(task.get('x-medusa'), `m${trace.slice(0, 16)}`)
})

test('Agent 任务的 run_mcp 工具调用还原成声明工具与参数对象', async () => {
  const toolCall = {
    toolcall_id: 'call_1', tool_name: 'run_mcp',
    arguments: JSON.stringify({ args: { city: '北京' }, server_name: 'client', tool_name: 'get_weather' }),
  }
  const taskText = frame('thought', { thought: '', reasoning_content: '需要查天气' })
    + frame('tool_call', toolCall)
    + frame('turn_completion', { task_completion: false })
  const t = fixture([
    () => Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 }),
    () => taskResponse(taskText),
  ])
  const rows = await t.run({
    model: 'DeepSeek-V4-Flash', messages: [userMessage('查北京天气')],
    tools: [{ name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
  })
  assert.deepEqual(toolBlocks(rows).map(({ id, name, arguments: args }) => ({ id, name, arguments: args })), [
    { id: 'call_1', name: 'get_weather', arguments: '{"city":"北京"}' },
  ])
  assert.equal(rows.at(-1).reason.kind, 'tool-calls')
})

test('Agent 任务的内置 Task 事件经适配器还原为 subagent', async () => {
  const taskText = frame('tool_call', {
    toolcall_id: 'call_task', tool_name: 'Task', arguments: JSON.stringify({ query: '调研' }),
  }) + frame('turn_completion', { task_completion: false })
  const t = fixture([
    () => Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 }),
    () => taskResponse(taskText),
  ])
  const rows = await t.run({
    model: 'DeepSeek-V4-Flash', messages: [userMessage('启动子代理')],
    tools: [
      { name: 'subagent_fork', description: 'Fork the current conversation.', parameters: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] } },
      { name: 'subagent', description: 'Start a new agent from a prompt.', parameters: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] } },
    ],
  })
  assert.deepEqual(toolBlocks(rows).map(({ id, name, arguments: args }) => ({ id, name, args: JSON.parse(args) })), [
    { id: 'call_task', name: 'subagent', args: { prompt: '调研' } },
  ])
})

test('Agent 任务拒绝本次请求时保留它的错误码，而不是旧的 4011', async () => {
  const t = fixture([
    () => Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 }),
    () => Response.json({ code: 4001, message: 'private-upstream-detail' }, { status: 400 }),
  ])
  await assert.rejects(t.run({ model: 'fixture-model', messages: [userMessage('hi')] }), error => {
    assert.equal(error.code, 'INVALID_REQUEST')
    assert.match(error.message, /code=4001/)
    assert.doesNotMatch(error.message, /private-upstream-detail/)
    return true
  })
  assert.equal(t.requests.length, 2)
})

test('access_rejected [U001] 且输入接近实测上限时判上下文超限，不当账号受限或需要重新登录', async () => {
  const huge = userMessage('字'.repeat(500_000))
  const t = fixture([
    () => Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 }),
    () => Response.json({ code: 4011, message: 'access_rejected [U001]' }, { status: 403 }),
  ])
  await assert.rejects(t.run({ model: 'fixture-model', messages: [huge] }), error => {
    assert.equal(error.code, 'CONTEXT_WINDOW_EXCEEDED')
    assert.doesNotMatch(error.message, /重新登录|重新授权/)
    return true
  })
  // 不重放、不换号：确认只有这两次请求，没有第三次重试。
  assert.equal(t.requests.length, 2)
})

test('access_rejected [U001] 但输入明显没到上限时保持原判（账号受限，按现有分类处理）', async () => {
  const t = fixture([
    () => Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 }),
    () => Response.json({ code: 4011, message: 'access_rejected [U001]' }, { status: 403 }),
  ])
  await assert.rejects(t.run({ model: 'fixture-model', messages: [userMessage('hi')] }), error => {
    assert.notEqual(error.code, 'CONTEXT_WINDOW_EXCEEDED')
    assert.equal(error.code, 'PERMISSION_DENIED')
    return true
  })
})

test('access_rejected [U002] 不受上下文超限判据影响（由网关签名头单独处理）', async () => {
  const huge = userMessage('字'.repeat(500_000))
  const t = fixture([
    () => Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 }),
    () => Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 }),
  ])
  await assert.rejects(t.run({ model: 'fixture-model', messages: [huge] }), error => {
    assert.notEqual(error.code, 'CONTEXT_WINDOW_EXCEEDED')
    return true
  })
})

test('Agent 任务多帧 usage 只发累计值：首帧 prompt，后续 completion/reasoning 求和', async () => {
  const taskText = frame('thought', { thought: 'thinking' })
    + frame('token_usage', { prompt_tokens: 10, completion_tokens: 3, reasoning_tokens: 1 })
    + frame('token_usage', { prompt_tokens: 14, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 2 } })
    + frame('token_usage', { prompt_tokens: 14, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 2 } })
    + frame('turn_completion', { task_completion: true })
  const t = fixture([
    () => Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 }),
    () => taskResponse(taskText),
  ], {
    billingReply: () => Response.json({ data: { user_usage_group_by_session: {
      extra_info: { input_token: 14, output_token: 8, cache_read_token: 9 },
      credits_by_source: { model: 0.04 },
    } } }),
  })
  const rows = await t.run({ model: 'fixture-model', messages: [userMessage('hi')] })
  const usages = rows.filter(row => row.type === 'usage')
  assert.equal(usages.length, 1, '不能逐帧覆盖，也不能重复计数同一调用')
  assert.deepEqual(usages[0].usage, { inputTokens: 4, outputTokens: 8, reasoningTokens: 3, cacheReadTokens: 6 })
})

test('已优先任务通道的账号带图请求先上传再走任务，不重放也不冷却账号', async () => {
  const taskText = frame('thought', { thought: 'ok' }) + frame('turn_completion', { task_completion: true })
  let cooldowns = 0
  const t = fixture([
    () => Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 }),
    () => taskResponse(taskText),
    () => Response.json({
      store_infos: [{ store_uri: 'obj/image.png', auth: 'store-key' }],
      upload_hosts: ['upload.example'], session_key: 'session-1',
    }),
    () => new Response(null, { status: 200 }),
    () => Response.json({ override_resource_id: 'resource-1' }),
    () => taskResponse(taskText),
  ], {
    readImage: async () => ({ data: Uint8Array.of(1, 2, 3), mediaType: 'image/png' }),
    accountPool: {
      findAccountIdByCredential: async () => 'fixture-account',
      credentialLeaseForAccount: () => ({ accountId: 'fixture-account', credentialRef: 'FIXTURE', generation: 1 }),
      isAccountCredentialLeaseCurrent: () => true,
      findAccount: () => ({ enabled: true }),
      updateModelRateLimit: async () => { cooldowns++ },
    },
  })
  await t.run({ model: 'deepseek-v4.1-flash', messages: [userMessage('hi')] })
  const rows = await t.run({ model: 'deepseek-v4.1-flash', messages: [{
    role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'image-1' } }],
  }] })
  assert.equal(textOf(rows), 'ok')
  assert.equal(t.requests.length, 6)
  assert.match(t.requests[2].url, /get_resource_upload_url$/)
  assert.match(t.requests[3].url, /^https:\/\/upload\.example\/obj\/image\.png$/)
  assert.match(t.requests[4].url, /commit_resource_upload_result$/)
  assert.match(t.requests[5].url, /create_agent_task$/)
  const taskHeaders = new Headers(t.requests[5].init.headers)
  const taskBody = JSON.parse(unsealTraeAgentTaskBody(
    t.requests[5].init.body,
    taskHeaders.get('x-request-pin'),
    taskHeaders.get('x-requested-at'),
  ))
  assert.deepEqual(taskBody.user_input.messages[1], { type: 'image', image_id: 'resource-1' })
  assert.equal(cooldowns, 0)
})

test.after(() => hooks.deregister())
