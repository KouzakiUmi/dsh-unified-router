import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { teleagentSpec } from '../lib/managed-providers/teleagent.js'
import { createTeleAgentTaskScope } from '../lib/managed-providers/teleagent-tasks.js'
import { TELEAGENT_API_BASE } from '../lib/managed-providers/teleagent-transport.js'

const model = 'chat-pro'
const url = TELEAGENT_API_BASE + '/chat/completions'
const body = JSON.stringify({ model, messages: [{ role: 'user', content: 'fixture' }], stream: true })
const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url')
const credential = () => JSON.stringify({
  token: 'test:' + encode({ alg: 'HS256' }) + '.' + encode({
    tenant: 'test', userId: 'test-user', exp: Math.floor(Date.now() / 1000) + 604800,
  }) + '.fixture',
  installId: '11111111-2222-3333-4444-555555555555',
})
const completion = () => new Response(
  'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } },
)

async function fixture(t, limit) {
  const dir = await mkdtemp(join(tmpdir(), 'teleagent-concurrency-'))
  const home = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const original = process.env[home]
  process.env[home] = dir
  t.mock.method(globalThis, 'fetch', () => assert.fail('不应访问网络'))
  const store = new Map(), agents = new Map(), events = new EventEmitter()
  let manager, adapter
  t.after(async () => {
    manager?.dispose()
    if (original === undefined) delete process.env[home]
    else process.env[home] = original
    await rm(dir, { recursive: true, force: true })
  })
  const host = {
    get(key) { return this[key] },
    agents,
    on(name, fn) { events.on(name, fn); return () => events.off(name, fn) },
    inject(_services, setup) { setup(host); return { dispose: () => events.removeAllListeners() } },
    credentials: {
      async resolve(ref) { return store.has(ref) ? { value: store.get(ref) } : null },
      async set(ref, value) { store.set(ref, value) },
      async delete(ref) { store.delete(ref) },
    },
    llm: { registerAdapter(_providers, value) { adapter = value; return () => { adapter = null } } },
  }
  const state = {
    limit, sends: 0, reads: 0, reply: completion,
    running(id) { agents.set(id, { id, status: 'running', session: { id } }) },
    idle(id) {
      const agent = agents.get(id)
      agent.status = 'idle'
      events.emit('agent/status', { agent, status: 'idle' })
    },
    dispose(id) {
      const agent = agents.get(id)
      agents.delete(id)
      events.emit('agent/disposed', { agent })
    },
    endTurn(id) { events.emit('session/event', agents.get(id).session, { type: 'turn/end' }) },
    async open(sessionId, signal) {
      const route = await adapter.selectTransport(model, { sessionId, signal })
      const response = await route.fetch(url, { method: 'POST', body, signal })
      return { response, end: () => route.onStreamEnd?.() }
    },
  }
  manager = createManagedChannelManager(host, teleagentSpec, {
    stateFile: join(dir, 'state.json'),
    createAdapter: async ({ selectTransport }) => ({ adapter: { selectTransport } }),
    fetch: async input => {
      if (/userCenter$/.test(String(input))) {
        state.reads++
        // 确保并发预检有机会交错，不用计时器猜测请求先后。
        await new Promise(resolve => setImmediate(resolve))
        if (state.quotaReply) return state.quotaReply()
        return Response.json({ code: 0, data: { current_points_balance: 10, max_concurrent_tasks: state.limit } })
      }
      if (/\/model-options\b/.test(String(input))) {
        return Response.json({ code: 0, data: { schemaVersion: 1, version: 'fixture', groups: [
          { key: 'preset', category: 'preset', models: [
            { modelID: model, displayName: '智能', limits: { context: 400000, output: 65536 } },
          ] },
        ] } })
      }
      assert.equal(String(input), url)
      state.sends++
      return state.reply()
    },
  })
  const call = (method, args) => manager.call('managed.' + method, { provider: 'teleagent', ...args })
  await call('importCredential', { credential: credential() })
  assert.equal((await call('setEnabled', { enabled: true })).registered, true)
  return state
}

async function complete({ response, end }) {
  try {
    assert.equal(response.status, 200)
    assert.match(await response.text(), /\[DONE\]/)
  } finally { await end() }
}

test('TeleAgent 各账号的额度和占用隔离，缩减上限不强制中止已有任务', async t => {
  const scope = createTeleAgentTaskScope()
  t.after(() => scope.dispose())
  const take = id => scope.acquire({ entry: { id } }, {}, async () => {}, new AbortController().signal)
  scope.update('a', 1)
  scope.update('b', 5)
  const first = await take('a')
  assert.equal((await take('a')).limit, 1)
  const group = await Promise.all(Array.from({ length: 5 }, () => take('b')))
  assert.equal((await take('b')).limit, 5)
  scope.update('b', 1)
  group.slice(0, 4).forEach(task => task.release())
  assert.equal((await take('b')).limit, 1)
  group[4].release()
  ;(await take('b')).release()
  first.release()
})

async function refused({ response, end }, limit) {
  try {
    assert.equal(response.status, 409)
    const message = (await response.json()).error.message
    assert.match(message, /并发/)
    assert.ok(message.includes(String(limit)))
  } finally { await end() }
}

test('TeleAgent 缺少并发声明时默认 3，真实并发预检只允许三条流出站', async t => {
  const host = await fixture(t)
  const before = host.reads
  const calls = await Promise.all(Array.from({ length: 8 }, () => host.open()))
  assert.equal(host.reads - before, 1, '同一账号并发预检共享一次额度读取')
  assert.equal(host.sends, 3)
  for (const call of calls) {
    if (call.response.ok) await complete(call)
    else await refused(call, 3)
  }
  await complete(await host.open())
  assert.equal(host.sends, 4)
})

test('TeleAgent 账号上限可从 0 更新到 6，明确 null 不限制并发', async t => {
  const host = await fixture(t, 0)
  await refused(await host.open(), 0)
  assert.equal(host.sends, 0)
  host.limit = 6
  const active = []
  for (let i = 0; i < 6; i++) active.push(await host.open())
  await refused(await host.open(), 6)
  assert.equal(host.sends, 6)
  host.limit = null
  active.push(await host.open(), await host.open())
  assert.equal(host.sends, 8)
  await Promise.all(active.map(complete))
})

test('TeleAgent 同一运行任务共享名额并跨工具回合保留，idle、turn/end 与 disposed 都释放名额', async t => {
  const host = await fixture(t, 1)
  host.running('a')
  host.running('b')
  const first = await host.open('a')
  await complete(await host.open('a'))
  await complete(first)
  await refused(await host.open('b'), 1)
  await complete(await host.open('a'))
  assert.equal(host.sends, 3)
  host.idle('a')
  await complete(await host.open('b'))
  await refused(await host.open(), 1)
  host.endTurn('b')
  await complete(await host.open())
  await complete(await host.open('b'))
  await refused(await host.open(), 1)
  host.dispose('b')
  await complete(await host.open())
  assert.equal(host.sends, 7)
})

test('TeleAgent 无运行任务时取消未读取的响应不会占住名额', async t => {
  const host = await fixture(t, 1)
  const abort = new AbortController()
  const pending = await host.open('no-agent', abort.signal)
  assert.equal(pending.response.status, 200)
  await refused(await host.open(), 1)
  abort.abort()
  try { await complete(await host.open()) }
  finally { await pending.response.body.cancel().catch(() => {}); await pending.end() }
  assert.equal(host.sends, 2)
})

test('TeleAgent 无运行任务时出站异常释放名额，不重放失败的请求', async t => {
  const host = await fixture(t, 1)
  host.reply = () => { throw new Error('fixture network failure') }
  await assert.rejects(host.open(), /fixture network failure/)
  assert.equal(host.sends, 1)
  host.reply = completion
  await complete(await host.open())
  assert.equal(host.sends, 2)
})

test('TeleAgent 读取失败或异常值保留最近有效并发上限，无 Agent 同名请求按独立流计算', async t => {
  const host = await fixture(t, 1)
  const first = await host.open('no-agent')
  for (const limit of [undefined, -1, 1.2, '10']) {
    host.limit = limit
    await refused(await host.open('no-agent'), 1)
  }
  host.quotaReply = () => Response.json({ code: 500, data: { max_concurrent_tasks: null } })
  await refused(await host.open(), 1)
  host.quotaReply = () => new Response(null, { status: 503 })
  await refused(await host.open(), 1)
  assert.equal(host.sends, 1)
  await complete(first)
})

test('TeleAgent 取消一个并发预检不影响其他等待者，挂起的流可直接取消', async t => {
  const host = await fixture(t, 1)
  const ready = Promise.withResolvers()
  const pending = Promise.withResolvers()
  host.quotaReply = () => { ready.resolve(); return pending.promise }
  const stop = new AbortController()
  const cancelled = host.open('cancel', stop.signal)
  const another = host.open('keep')
  await ready.promise
  stop.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  host.reply = () => new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } })
  pending.resolve(Response.json({ code: 0, data: { max_concurrent_tasks: 1 } }))
  const active = await another
  assert.equal(active.response.status, 200)
  await active.response.body.cancel()
  host.quotaReply = null
  host.reply = completion
  await complete(await host.open())
  assert.equal(host.sends, 2)
})
