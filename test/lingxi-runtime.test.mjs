import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LingxiRuntime, lingxiDeviceId, runtimeModelRef, __testing as runtimeTest } from '../lib/managed-providers/lingxi-runtime.js'
import { createLingxiTransport, lingxiPromptFromMessages, normalizeLingxiEvent, lingxiFailureMessage } from '../lib/managed-providers/lingxi-transport.js'
import { lingxiSpec, sanitizeLingxiCredential, parseLingxiInput, lingxiModelsFromRuntime } from '../lib/managed-providers/lingxi.js'
import { createManagedChannelManager } from '../lib/managed-channel.js'

const SID = 'fixture-wps-sid-not-real'

/** In-memory line-oriented official runtime double. It never executes a binary or accesses the network. */
class FakeChild extends EventEmitter {
  constructor() { super(); this.stdin = new PassThrough(); this.stdout = new PassThrough(); this.stderr = new PassThrough(); this.pid = 424242; this.killed = false; this.received = []; this.input = ''; this.handler = null }
  onInput() {
    this.stdin.setEncoding('utf8')
    this.stdin.on('data', data => {
      this.input += data
      let at
      while ((at = this.input.indexOf('\n')) >= 0) {
        const line = this.input.slice(0, at); this.input = this.input.slice(at + 1)
        if (!line.trim()) continue
        const msg = JSON.parse(line); this.received.push(msg)
        this.handler?.(msg)
      }
    })
  }
  respond(msg, result) { this.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n') }
  fail(msg, code, data) { this.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code, message: 'fixture', data } }) + '\n') }
  notify(method, params) { this.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n') }
  kill() { this.killed = true; this.exitCode = 1; this.emit('exit', 1, null) }
}

async function temp(t) { const dir = await mkdtemp(join(tmpdir(), 'ur-lingxi-test-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir }

async function makeFake(t, { models = [{ model_name: 'model-a', name: 'Model A', max_context_tokens: 128000, max_new_tokens: 16384, reasoning_efforts: ['low', 'high'] }], auth = { logged_in: true } } = {}) {
  const dir = await temp(t)
  const exePath = join(dir, 'fixture-lingxi.exe')
  await writeFile(exePath, 'fixture executable; never spawned by tests')
  const children = []
  const spawnImpl = (exe, args, options) => {
    const c = new FakeChild(); children.push(c); c.exe = exe; c.args = args; c.options = options
    c.onInput()
    c.handler = msg => {
      if (msg.method === 'initialize') c.respond(msg, { protocol_version: '2026-08-13', server_info: { name: 'fake' }, capabilities: {} })
      else if (msg.method === 'initialized') { /* notification */ }
      else if (msg.method === 'account/login/start') c.respond(msg, auth)
      else if (msg.method === 'model/list') c.respond(msg, { models })
      else if (msg.method === 'session/start') c.respond(msg, { session_id: 'session-fixture' })
      else if (msg.method === 'session/subscribe') c.respond(msg, { subscription_id: 'sub-fixture' })
      else if (msg.method === 'run/start') c.respond(msg, { run_id: 'run-fixture', group_id: 'group-fixture' })
      else if (msg.method === 'run/interrupt') { c.respond(msg, { interrupted: true }); c.notify('session/subscription/event', { session_id: 'session-fixture', run_id: 'run-fixture', event: 'force.stop', data: {} }) }
      else if (msg.method === 'session/delete') c.respond(msg, { deleted: true })
      else if (msg.method === 'session/unsubscribe') c.respond(msg, { unsubscribed: true })
      else if (msg.method === 'never') { /* controlled timeout/cancel */ }
    }
    return c
  }
  return { dir: dir, exePath, children, spawnImpl }
}

const event = (name, data, extra = {}) => ({ method: 'session/subscription/event', params: { session_id: 'session-fixture', run_id: 'run-fixture', event: name, data, ...extra } })
const readSse = async response => (await response).split('\n\n').filter(Boolean).map(part => part.replace(/^data: /, '')).map(part => part === '[DONE]' ? part : JSON.parse(part))
const body = (extra = {}) => JSON.stringify({ model: 'model-a', stream: true, messages: [{ role: 'user', content: '你好' }], ...extra })

test('灵犀凭据只接受本人显式输入的单值，不把任意 Cookie 或 JSON 字段带入上游', () => {
  assert.deepEqual(sanitizeLingxiCredential({ wps_sid: SID }), { wpsSid: SID })
  assert.equal(sanitizeLingxiCredential({ wps_sid: SID, cookie: 'other=secret' }).wpsSid, SID)
  assert.equal(Object.keys(sanitizeLingxiCredential({ wpsSid: SID })).join(), 'wpsSid')
  for (const bad of ['', 'a b', 'a;b', 'a\nb', 'a"b', 'a\\b', 42, null]) assert.equal(sanitizeLingxiCredential({ wpsSid: bad }), null)
  assert.equal(parseLingxiInput(`wps_sid=${SID}; other=ignored`), SID)
  assert.equal(parseLingxiInput(`Cookie: wps_sid=${SID}; other=ignored`), SID)
  assert.equal(parseLingxiInput(JSON.stringify({ wps_sid: SID })), SID)
  assert.equal(parseLingxiInput('{bad'), '')
  assert.notEqual(lingxiDeviceId(SID), lingxiDeviceId(SID + '-other'))
})

test('模型目录仅发布运行时给出的元数据，不把缺失值或图片能力补成支持', () => {
  const rows = lingxiModelsFromRuntime([
    { model_name: 'model-a', name: 'Model A', max_context_tokens: 128000, max_new_tokens: 16384, reasoning_efforts: ['low', 'high', 'bogus'], support_multimodal: true },
    { model_name: 'model-b' }, { model_name: 'model-b' }, { name: 'missing id' }, null,
  ])
  assert.deepEqual(rows.map(x => x.id), ['model-a', 'model-b'])
  assert.deepEqual(rows[0].efforts, ['low', 'high'])
  assert.equal(rows[0].context, 128000)
  assert.equal(rows[0].output, 16384)
  assert.equal(rows[0].attachment, false)
  assert.equal(rows[1].context, 0)
  assert.equal(rows[1].output, 0)
  assert.equal('efforts' in rows[1], false)
  assert.equal(rows[1].attachment, false)
})

test('隔离运行时握手先 initialize → initialized → account/login/start，使用独立配置与目录，不继承宿主 API Key', async t => {
  const f = await makeFake(t)
  const runtime = new LingxiRuntime({ exePath: f.exePath, stateDir: f.dir, wpsSid: SID, spawnImpl: f.spawnImpl, env: { PATH: 'fixture', DEEPSEEK_API_KEY: 'should-not-pass', HTTPS_PROXY: 'http://proxy.invalid' } })
  t.after(() => runtime.dispose())
  const started = await runtime.ensureStarted()
  assert.equal(started.protocolVersion, '2026-08-13')
  const c = f.children[0]
  assert.equal(c.received[0].method, 'initialize')
  assert.equal(c.received[0].params.client_info.name, 'unified-router-lingxi-probe')
  assert.equal(c.received[0].params.protocol_version, '2026-08-13')
  assert.equal(c.received[1].method, 'initialized')
  assert.equal(c.received[2].method, 'account/login/start')
  assert.deepEqual(c.received[2].params, { auth_mode: 'wps_sid', wps_sid: SID })
  assert.equal(c.args.includes('--stdin'), true)
  assert.equal(c.args.includes('--auth-storage=runtime'), true)
  assert.equal(c.options.cwd.includes('workspace'), true)
  assert.equal(c.options.cwd.startsWith(f.dir), true)
  assert.notEqual(c.options.cwd, join(f.dir, 'lingxi-runtime', 'workspace'))
  assert.equal(c.args[c.args.indexOf('--config') + 1].startsWith(f.dir), true)
  assert.equal(c.args[c.args.indexOf('--data-dir') + 1].startsWith(f.dir), true)
  assert.equal(c.options.env.PATH, 'fixture')
  assert.equal(c.options.env.HTTPS_PROXY, 'http://proxy.invalid')
  assert.equal('DEEPSEEK_API_KEY' in c.options.env, false)
  assert.equal(JSON.stringify(c.received).includes('should-not-pass'), false)
  const config = JSON.parse(await readFile(runtime.configFile, 'utf8'))
  assert.equal('sandbox' in config, false)
  assert.equal(config.tracing.endpoint, 'http://127.0.0.1:1/')
  assert.equal(JSON.stringify(await readFile(runtime.configFile, 'utf8')).includes(SID), false)
})

test('运行时协议拒绝、模型别名与错误分类不把权限拒绝当普通限流', async t => {
  assert.deepEqual(runtimeModelRef('plan_pro'), { provider: 'lingxi', model_name: 'pro' })
  assert.deepEqual(runtimeModelRef('plan_max'), { provider: 'lingxi', model_name: 'max' })
  assert.deepEqual(runtimeModelRef('lingxi/model-x'), { provider: 'lingxi', model_name: 'model-x' })
  assert.deepEqual(runtimeModelRef('model-a'), { provider: 'lingxi', model_name: 'model-a' })
  const dir = await temp(t)
  const f = await makeFake(t, { auth: { logged_in: false } })
  const runtime = new LingxiRuntime({ exePath: f.exePath, stateDir: dir, wpsSid: SID, spawnImpl: f.spawnImpl })
  await assert.rejects(() => runtime.ensureStarted(), error => error.code === 'auth' && error.status === 401)
  assert.equal(f.children[0].killed, true)
  const f2 = await makeFake(t)
  const runtime2 = new LingxiRuntime({ exePath: f2.exePath, stateDir: dir, wpsSid: SID, spawnImpl: f2.spawnImpl, initializeTimeoutMs: 15 })
  f2.children.length = 0
  runtime2.attachChild = undefined
  assert.equal(runtimeTest.classifyRpcError({ data: { result: 'PermissionDenied', v7code: 40301 } }), 403)
  assert.equal(runtimeTest.classifyRpcError({ data: { result: 'UserUnauthorized' } }), 401)
  assert.equal(runtimeTest.classifyRpcError({ data: { result: 'RateLimited' } }), 429)
  assert.equal(runtimeTest.classifyRpcError({ data: { result: 'InvalidArgument' } }), 400)
  assert.equal(runtimeTest.classifyRpcError({ data: { result: 'Unavailable', msg: 'network invalid response' } }), 502)
  assert.equal(runtimeTest.classifyRpcError({ data: { result: 'Unavailable', detail: { account_readiness: 'unbound' } } }), 502)
  assert.equal(runtimeTest.classifyRpcError({ data: { result: 'PermissionDenied', msg: '暂无使用权限(403000001)' } }), 403)
  assert.equal(runtimeTest.classifyRpcError({ data: { msg: '额度已用完，请稍后重试' } }), 429)
  assert.equal(runtimeTest.classifyRpcError({ data: { result: 'SomethingElse' } }), 502)
  await runtime2.dispose()
})

test('取消、超时、退出、非 JSON 与超大行都终止待决请求，且不重放', async t => {
  const dir = await temp(t)
  const f = await makeFake(t)
  const runtime = new LingxiRuntime({ exePath: f.exePath, stateDir: dir, wpsSid: SID, spawnImpl: f.spawnImpl })
  t.after(() => runtime.dispose())
  await runtime.ensureStarted()
  const abort = new AbortController()
  const pending = runtime.request('never', {}, { signal: abort.signal, timeoutMs: 1000 })
  abort.abort()
  await assert.rejects(pending, error => error.code === 'aborted')
  assert.equal(runtime.pending.size, 0)
  const before = f.children[0].received.filter(m => m.method === 'never').length
  await assert.rejects(runtime.request('never', {}, { timeoutMs: 12 }), error => error.code === 'timeout')
  assert.equal(runtime.pending.size, 0)
  assert.equal(f.children[0].received.filter(m => m.method === 'never').length, before + 1)
  const child = f.children[0]
  child.notify('session/subscription/event', { session_id: 's', run_id: 'r', event: 'run.end', data: {} })
  child.stdout.write('not-json\n')
  assert.equal(runtime.closed, true)
  assert.equal(child.killed, true)
  await assert.rejects(runtime.request('model/list', {}), error => error.code === 'closed')
  await runtime.dispose()
})

test('运行时收到 UTF-8 分片时正确重组行；会话创建、订阅、推理与中断参数保持官方形状', async t => {
  const f = await makeFake(t)
  const runtime = new LingxiRuntime({ exePath: f.exePath, stateDir: f.dir, wpsSid: SID, spawnImpl: f.spawnImpl })
  t.after(() => runtime.dispose())
  await runtime.ensureStarted()
  const c = f.children[0]
  const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 'utf-test', result: { text: '你好' } }) + '\n', 'utf8')
  const promise = runtime.request('never', {})
  // This reply is not for the pending request, so it is ignored without corrupting the reader.
  for (const byte of payload) c.stdout.write(Buffer.from([byte]))
  const session = await runtime.openSession()
  assert.equal(session, 'session-fixture')
  const start = c.received.find(m => m.method === 'session/start')
  assert.equal(start.params.session_type, 'cowork_timer_client')
  assert.equal(start.params.client_type, 'lingxi_claw')
  assert.equal(start.params.workspace_dir, runtime.workspaceDir)
  assert.deepEqual(start.params.env.skills.list, [])
  assert.deepEqual(start.params.env.connectors, [])
  await runtime.subscribe(session, { runId: 'run-fixture' })
  await runtime.startRun({ sessionId: session, text: '你好', modelId: 'model-a', reasoningEffort: 'high' })
  const run = c.received.find(m => m.method === 'run/start')
  assert.deepEqual(run.params.model, { provider: 'lingxi', model_name: 'model-a' })
  assert.equal(run.params.session_id, session)
  assert.equal(run.params.prompt, undefined)
  assert.deepEqual(run.params.agent_input, { text: '你好', expect_model: 'model-a', skills: [], refs: [], permission_mode: 'default', reasoning_effort: 'high' })
  assert.equal('tools' in run.params || 'tools' in run.params.agent_input, false)
  await runtime.interrupt(session, 'run-fixture')
  assert.deepEqual(c.received.find(m => m.method === 'run/interrupt').params, { session_id: session, run_id: 'run-fixture' })
  await runtime.unsubscribe('sub-fixture')
  assert.deepEqual(c.received.find(m => m.method === 'session/unsubscribe').params, { subscription_id: 'sub-fixture' })
  const pendingRejection = assert.rejects(promise, error => error.code === 'closed')
  await runtime.dispose()
  await pendingRejection
})

test('流翻译只输出思考、文本与真实计量；完整结束才输出 DONE，full_content 不重复已发增量', async () => {
  const state = { runId: 'run-fixture', sessionId: 'session-fixture', content: '', reasoning: '' }
  assert.deepEqual(normalizeLingxiEvent(event('component.content', { type: 'c_reasoning', delta: '思' }), state), [{ type: 'delta', kind: 'reasoning', text: '思' }])
  state.reasoning = '思'
  assert.deepEqual(normalizeLingxiEvent(event('component.content', { type: 'c_text', delta: '你' }), state), [{ type: 'delta', kind: 'content', text: '你' }])
  state.content = '你'
  assert.deepEqual(normalizeLingxiEvent(event('component.content', { type: 'c_text', delta: '好' }), state), [{ type: 'delta', kind: 'content', text: '好' }])
  state.content = '你好'
  assert.deepEqual(normalizeLingxiEvent(event('component.end', { type: 'c_text', full_content: '你好' }), state), [])
  assert.deepEqual(normalizeLingxiEvent(event('component.content', { type: 'c_tool_call', delta: '{}' }), state), [{ type: 'blocked', reason: '模型尝试使用灵犀官方工具或请求操作确认' }])
  assert.deepEqual(normalizeLingxiEvent(event('token_usage.updated', { usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16, cached_tokens: 3 } }), state), [{ type: 'usage', usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16, prompt_tokens_details: { cached_tokens: 3 } } }])
  assert.deepEqual(normalizeLingxiEvent(event('component.content', { type: 'c_text', delta: '错会话' }, { run_id: 'other-run' }), state), [])
  assert.deepEqual(lingxiPromptFromMessages([{ role: 'system', content: 'DSH-only instructions' }, { role: 'user', content: 'hi' }, { role: 'assistant', content: '你好' }, { role: 'user', content: [{ type: 'text', text: '继续' }] }]).prompt, '[user]\nhi\n\n[assistant]\n你好\n\n[user]\n继续')
  assert.match(lingxiPromptFromMessages([{ role: 'assistant', content: '', tool_calls: [{ id: 'x' }] }]).error, /工具/)
  assert.match(lingxiPromptFromMessages([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }]).error, /纯文本/)
  assert.equal(lingxiFailureMessage({ status: 403 }).includes('不会自动重试或换号'), true)
})

async function streamFixture(t, { reply, init = {}, idleTimeoutMs } = {}) {
  const f = await makeFake(t)
  const dir = f.dir
  let routeCurrent = true
  let runtimeOptions = null
  const fakeRuntimeFactory = options => {
    runtimeOptions = options
    const rt = new LingxiRuntime({ ...options, exePath: f.exePath, stateDir: dir, spawnImpl: f.spawnImpl })
    return rt
  }
  const transport = createLingxiTransport({
    getCredential: async () => ({ wpsSid: SID }),
    isRouteCurrent: async () => routeCurrent,
    entry: { deviceId: 'fixture-device' }, stateDir: dir, runtimeExe: f.exePath,
  }, { modelId: 'model-a' }, { createRuntime: fakeRuntimeFactory, ...(idleTimeoutMs ? { idleTimeoutMs } : {}) })
  return { transport, f, get runtimeOptions() { return runtimeOptions }, setCurrent: v => { routeCurrent = v } }
}

async function waitForRun(fixture, childIndex = 0) {
  const child = fixture.f.children[childIndex]
  for (let i = 0; i < 200; i += 1) {
    if (child?.received.some(m => m.method === 'run/start')) return
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  throw new Error('fixture runtime never received run/start')
}

test('推理流翻译与生命周期：原生 text/reasoning/token_usage.updated → OpenAI delta，结束后释放子进程并删除独立会话', async t => {
  const f = await streamFixture(t)
  const response = await f.transport.fetch('http://127.0.0.1.invalid/v1/chat/completions', { method: 'POST', body: body(), signal: new AbortController().signal })
  assert.equal(response.status, 200)
  const c = f.f.children[0]
  const reading = response.text()
  await waitForRun(f)
  c.notify('session/subscription/event', { session_id: 'session-fixture', run_id: 'run-fixture', event: 'component.content', data: { type: 'c_reasoning', delta: '先想' } })
  c.notify('session/subscription/event', { session_id: 'session-fixture', run_id: 'run-fixture', event: 'component.content', data: { type: 'c_text', delta: '你好' } })
  c.notify('session/subscription/event', { session_id: 'session-fixture', run_id: 'run-fixture', event: 'component.end', data: { type: 'c_text', full_content: '你好' } })
  c.notify('session/subscription/event', { session_id: 'session-fixture', run_id: 'run-fixture', event: 'token_usage.updated', data: { usage: { input_tokens: 9, output_tokens: 2, total_tokens: 11 } } })
  c.notify('session/subscription/event', { session_id: 'session-fixture', run_id: 'run-fixture', event: 'run.end', data: { credit_consumed: 0.1 } })
  const frames = await readSse(await reading)
  assert.equal(frames[0].choices[0].delta.reasoning_content, '先想')
  assert.equal(frames[1].choices[0].delta.content, '你好')
  assert.equal(frames.at(-2).usage.total_tokens, 11)
  assert.equal(frames.at(-1), '[DONE]')
  assert.equal(frames.filter(x => x.choices?.[0]?.delta?.content === '你好').length, 1)
  assert.equal(c.received.some(m => m.method === 'session/delete'), true)
  assert.equal(c.received.some(m => m.method === 'run/start' && JSON.stringify(m).includes('tools')), false)
  assert.equal(f.runtimeOptions.wpsSid, SID)
})

test('前置拒绝：非 POST/非流式/模型不匹配、工具或图片历史不发运行时，停用后不启动', async t => {
  const f = await streamFixture(t)
  for (const [init, pattern] of [
    [{ method: 'GET' }, /仅支持 POST/], [{ method: 'POST', body: body({ stream: false }) }, /只接受流式/],
    [{ method: 'POST', body: body({ model: 'other' }) }, /请求格式或模型/], [{ method: 'POST', body: '{broken' }, /有效 JSON/],
    [{ method: 'POST', body: body({ messages: [{ role: 'tool', tool_call_id: 'x', content: '{}' }] }) }, /工具/],
    [{ method: 'POST', body: body({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] }) }, /纯文本/],
  ]) {
    const response = await f.transport.fetch('http://127.0.0.1.invalid/v1/chat/completions', init)
    assert.equal(response.status, 400); assert.match((await response.json()).error.message, pattern)
  }
  assert.equal(f.f.children.length, 0)
  f.setCurrent(false)
  const disabled = await f.transport.fetch('http://127.0.0.1.invalid/v1/chat/completions', { method: 'POST', body: body() })
  assert.equal(disabled.status, 403); assert.equal(f.f.children.length, 0)
})

test('原生工具事件和客户端确认请求：中止并报错，不伪装成 DSH tool_calls，也不自动重发', async t => {
  for (const kind of ['component.content', 'permission.request']) {
    const f = await streamFixture(t)
    const response = await f.transport.fetch('http://127.0.0.1.invalid/v1/chat/completions', { method: 'POST', body: body() })
    const reading = response.text()
    const c = f.f.children[0]
    await waitForRun(f)
    if (kind === 'component.content') c.notify('session/subscription/event', { session_id: 'session-fixture', run_id: 'run-fixture', event: kind, data: { type: 'c_tool_call', delta: '{"tool":"bash"}' } })
    else c.notify('permission.request', { session_id: 'session-fixture', run_id: 'run-fixture', type: 'bash_auth' })
    const frames = await readSse(await reading)
    assert.equal(frames.some(x => x.choices?.[0]?.delta?.tool_calls), false, kind)
    assert.match(frames.at(-1).error.message, /实验版已请求中止|不会把官方工具|不会自动重发/, kind)
    assert.equal(c.received.filter(m => m.method === 'run/start').length, 1)
    assert.equal(c.received.some(m => m.method === 'run/interrupt'), true)
    assert.equal(c.received.some(m => m.method === 'session/delete'), true)
  }
})

test('取消会发 run/interrupt、结束流且无成功 DONE；未正常结束或子进程提前退出不合成成功', async t => {
  const f = await streamFixture(t)
  const abort = new AbortController()
  const response = await f.transport.fetch('http://127.0.0.1.invalid/v1/chat/completions', { method: 'POST', body: body(), signal: abort.signal })
  const c = f.f.children[0]
  const reader = response.body.getReader()
  await waitForRun(f)
  c.notify('session/subscription/event', { session_id: 'session-fixture', run_id: 'run-fixture', event: 'component.content', data: { type: 'c_text', delta: '部分' } })
  const first = await reader.read()
  assert.match(new TextDecoder().decode(first.value), /部分/)
  abort.abort()
  let rest = ''
  for (;;) { const next = await reader.read(); if (next.done) break; rest += new TextDecoder().decode(next.value) }
  assert.equal(rest.includes('[DONE]'), false)
  assert.equal(c.received.some(m => m.method === 'run/interrupt'), true)
  assert.equal(c.received.some(m => m.method === 'session/delete'), true)
  const f2 = await streamFixture(t)
  const response2 = await f2.transport.fetch('http://127.0.0.1.invalid/v1/chat/completions', { method: 'POST', body: body() })
  const c2 = f2.f.children[0]; const reading2 = response2.text()
  await waitForRun(f2)
  c2.emit('exit', 1, null)
  const frames2 = await readSse(await reading2)
  assert.equal(frames2.includes('[DONE]'), false)
  assert.match(frames2.at(-1).error.message, /回复中断|未收到正常结束/)
})

test('流内错误帧被脱敏，且不会向外泄露凭据、原始响应或内部堆栈', async t => {
  const f = await streamFixture(t)
  const response = await f.transport.fetch('http://127.0.0.1.invalid/v1/chat/completions', { method: 'POST', body: body() })
  const c = f.f.children[0]; const reading = response.text()
  c.notify('session/subscription/event', { session_id: 'session-fixture', run_id: 'run-fixture', event: 'error', data: { hint: `sensitive ${SID} raw-error-fixture` } })
  const frames = await readSse(await reading)
  const raw = JSON.stringify(frames)
  assert.equal(raw.includes(SID), false); assert.equal(raw.includes('raw-error-fixture'), false)
  assert.match(frames.at(-1).error.message, /未正常完成/)
})

test('响应体被消费者取消时中止等待、请求中断并清理，不把取消伪装成成功', async t => {
  const f = await streamFixture(t)
  const response = await f.transport.fetch('http://127.0.0.1.invalid/v1/chat/completions', { method: 'POST', body: body() })
  const c = f.f.children[0]
  await waitForRun(f)
  const reader = response.body.getReader()
  c.notify('session/subscription/event', { session_id: 'session-fixture', run_id: 'run-fixture', event: 'component.content', data: { type: 'c_text', delta: '第一段' } })
  const first = await reader.read()
  assert.match(new TextDecoder().decode(first.value), /第一段/)
  await reader.cancel('fixture consumer stop')
  assert.equal(c.received.some(m => m.method === 'run/interrupt'), true)
  assert.equal(c.received.some(m => m.method === 'session/delete'), true)
  assert.equal(c.received.filter(m => m.method === 'run/start').length, 1)
})

test('等待首个事件时取消或中止信号触发会结束等待并中断，不挂起消费者', async t => {
  for (const kind of ['reader-cancel', 'abort-signal']) {
    const f = await streamFixture(t)
    const abort = new AbortController()
    const response = await f.transport.fetch('http://127.0.0.1.invalid/v1/chat/completions', { method: 'POST', body: body(), signal: abort.signal })
    const c = f.f.children[0]
    const reader = response.body.getReader()
    await waitForRun(f)
    await new Promise(resolve => setTimeout(resolve, 5))
    if (kind === 'abort-signal') abort.abort()
    else await reader.cancel('fixture cancel before first frame')
    const final = await Promise.race([reader.read().catch(error => ({ cancelled: error })), new Promise((_, reject) => setTimeout(() => reject(new Error('stream wait leaked')), 800))])
    assert.equal(final.done === true || 'cancelled' in final, true, kind)
    assert.equal(c.received.some(m => m.method === 'run/interrupt'), true, kind)
    assert.equal(c.received.some(m => m.method === 'session/delete'), true, kind)
    assert.equal(c.received.filter(m => m.method === 'run/start').length, 1, kind)
  }
})

test('已确认的运行长时间无事件或缺少订阅标识时明确失败并中断清理，不自动重发', async t => {
  const f = await streamFixture(t, { idleTimeoutMs: 25 })
  const response = await f.transport.fetch('http://127.0.0.1.invalid/v1/chat/completions', { method: 'POST', body: body() })
  const c = f.f.children[0]
  await waitForRun(f)
  const frames = await readSse(await response.text())
  assert.equal(frames.includes('[DONE]'), false)
  assert.match(frames.at(-1).error.message, /长时间未返回事件/)
  assert.equal(c.received.some(m => m.method === 'run/interrupt'), true)
  assert.equal(c.received.some(m => m.method === 'session/delete'), true)
  assert.equal(c.received.filter(m => m.method === 'run/start').length, 1)

  const missing = await makeFake(t)
  const runtime = new LingxiRuntime({ exePath: missing.exePath, stateDir: missing.dir, wpsSid: SID, spawnImpl: missing.spawnImpl })
  await runtime.ensureStarted()
  const child = missing.children[0]
  const original = child.handler
  child.handler = msg => msg.method === 'session/subscribe' ? child.respond(msg, {}) : original(msg)
  await assert.rejects(runtime.subscribe('session-fixture', { runId: 'run-fixture' }), error => error.code === 'subscription')
  await runtime.dispose()
})

test('自管管理器集成：默认关闭，显式启用后发布目录与适配器，凭据不出现在公开模型/账号投影', async t => {
  const store = new Map()
  const registered = []
  const host = {
    credentials: {
      resolve: async ref => store.has(ref) ? { value: store.get(ref) } : null,
      set: async (ref, value) => { store.set(ref, value) },
      delete: async ref => { store.delete(ref) },
    },
    llm: {
      registerAdapter(providerIds, adapter) { const entry = { providerIds, adapter }; registered.push(entry); return () => { const i = registered.indexOf(entry); if (i >= 0) registered.splice(i, 1) } },
      emitAdaptersUpdated() {},
    },
    get(name) { return this[name] },
  }
  const catalog = [{ id: 'model-a', name: 'Model A', context: 128000, output: 16384, attachment: false, efforts: ['low', 'high'] }]
  const spec = {
    ...lingxiSpec,
    async fetchModels() { return catalog },
    async createTransport(handle, route) { return createLingxiTransport(handle, route, { createRuntime: () => ({ ensureStarted: async () => ({}), dispose: async () => {} }) }) },
  }
  let built = null
  const stateDir = await temp(t)
  const manager = createManagedChannelManager(host, spec, {
    stateFile: join(stateDir, 'lingxi-state.json'), catalogFile: join(stateDir, 'lingxi-catalog.json'), modelSettingsFile: join(stateDir, 'lingxi-models.json'),
    createAdapter: async args => {
      built = args
      return { providerIds: ['unified-router-lingxi'], adapter: { id: args.providerId, rows: args.rows, selectTransport: args.selectTransport } }
    },
  })
  t.after(() => manager.dispose())
  const imported = await manager.call('managed.importCredential', { provider: 'lingxi', credential: `Cookie: wps_sid=${SID}; ignored=value` })
  assert.equal(imported.enabled, false)
  assert.equal(imported.registered, false)
  assert.equal(registered.length, 0)
  assert.equal(JSON.stringify(imported).includes(SID), false)
  assert.equal(store.has('UNIFIED_ROUTER_LINGXI_ACCOUNTS'), true)
  assert.equal(JSON.stringify([...store.values()]).includes('ignored'), false)
  const enabled = await manager.call('managed.setEnabled', { provider: 'lingxi', enabled: true })
  assert.equal(enabled.enabled, true)
  assert.equal(enabled.registered, true)
  assert.deepEqual(registered.map(x => x.providerIds), [['unified-router-lingxi']])
  assert.equal(built.rows[0].id, 'model-a')
  assert.equal(built.rows[0].attachment, false)
  const models = await manager.call('managed.models', { provider: 'lingxi' })
  assert.equal(models.source, 'remote')
  assert.equal(JSON.stringify(models).includes(SID), false)
  assert.equal(manager.spec.checkin, undefined)
  assert.equal(spec.retryModelCall, false)
  assert.equal(spec.requireExplicitModelEnable, true)
  assert.equal(spec.maxAccounts, 1)
  const otherSid = 'fixture-other-wps-sid-not-real'
  const accountsBefore = JSON.parse(store.get('UNIFIED_ROUTER_LINGXI_ACCOUNTS')).length
  assert.equal(accountsBefore, 1)
  await assert.rejects(manager.call('managed.importCredential', { provider: 'lingxi', credential: `wps_sid=${otherSid}` }), /最多支持 1 个账号/)
  assert.equal(JSON.parse(store.get('UNIFIED_ROUTER_LINGXI_ACCOUNTS')).length, accountsBefore)
  assert.equal([...store.keys()].filter(key => key.includes('_ACCOUNT_')).length, 1)
  // Re-importing the same account updates that one entry instead of adding another.
  const again = await manager.call('managed.importCredential', { provider: 'lingxi', credential: `wps_sid=${SID}` })
  assert.equal(again.signedIn, true)
  assert.equal(JSON.parse(store.get('UNIFIED_ROUTER_LINGXI_ACCOUNTS')).length, accountsBefore)
})
