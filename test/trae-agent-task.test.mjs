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
  unsealTraeAgentTaskBody, unwrapTraeAgentToolCall, TRAE_AGENT_TASK_CLIENT, TRAE_AGENT_TASK_PATH,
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

test('当前轮带图无法走 Agent 任务，历史图片记占位', () => {
  assert.equal(flattenTraeAgentTaskMessages([
    { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] },
  ]), undefined)
  assert.equal(buildTraeAgentTaskBody({
    model: 'fixture', credential: CREDENTIAL,
    messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'x' } }] }],
  }), undefined)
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

function fixture(replies, options = {}) {
  const requests = []
  const adapter = new TraeAdapter({
    ...options,
    resolveCredential: async () => CREDENTIAL,
    refresh: async () => CREDENTIAL,
    fetchImpl: async (url, init) => {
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

test('Agent 任务多帧 usage 只发累计值：首帧 prompt，后续 completion/reasoning 求和', async () => {
  const taskText = frame('thought', { thought: 'thinking' })
    + frame('token_usage', { prompt_tokens: 10, completion_tokens: 3, reasoning_tokens: 1 })
    + frame('token_usage', { prompt_tokens: 14, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 2 } })
    + frame('token_usage', { prompt_tokens: 14, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 2 } })
    + frame('turn_completion', { task_completion: true })
  const t = fixture([
    () => Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 }),
    () => taskResponse(taskText),
  ])
  const rows = await t.run({ model: 'fixture-model', messages: [userMessage('hi')] })
  const usages = rows.filter(row => row.type === 'usage')
  assert.equal(usages.length, 1, '不能逐帧覆盖，也不能重复计数同一调用')
  assert.deepEqual(usages[0].usage, { inputTokens: 10, outputTokens: 8, reasoningTokens: 3 })
})

test('已优先任务通道的账号带图请求收到 4011 时明确拒绝，不重放也不冷却账号', async () => {
  const taskText = frame('thought', { thought: 'ok' }) + frame('turn_completion', { task_completion: true })
  let cooldowns = 0
  const t = fixture([
    () => Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 }),
    () => taskResponse(taskText),
    () => Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 }),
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
  await assert.rejects(t.run({ model: 'deepseek-v4.1-flash', messages: [{
    role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'image-1' } }],
  }] }), error => {
    assert.equal(error.code, 'UNSUPPORTED_CONTENT')
    assert.match(error.message, /暂不支持图片输入，请换账号或去掉图片/)
    return true
  })
  assert.equal(t.requests.length, 3, '带图请求只试旧通道，不再尝试任务通道或重放')
  assert.match(t.requests[2].url, /llm_utils_chat$/)
  assert.equal(cooldowns, 0)
})

test.after(() => hooks.deregister())
