// 以实际宿主、打包后端、账号池和回环接收器串联验证。只替换浏览器、上游和宿主服务。
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply } from '../lib/web-host.js'
import { __testing as raccoon } from '../lib/raccoon-relay-login.js'
import { __testing as quwork } from '../lib/managed-providers/quwork-login.js'

const turn = () => new Promise(resolve => setImmediate(resolve))
const waitFor = async check => {
  for (let i = 0; i < 150; ++i) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('等待离线登录状态超时')
}
const owner = (provider, n) => ({ provider, relaySession: `offline-${provider}-${String(n).padStart(10, '0')}` })
const payload = n => ({ ...owner('raccoon', n), method: 'relay' })

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ur-relay-auth-'))
  const kernel = new URL('./kernel.mjs', import.meta.url).href
  const hooks = registerHooks({ resolve(id, ctx, next) {
    return id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, ctx)
  } })
  const saved = { home: process.env.DSH_HOME, state: process.env.DSH_CHANNEL_PACK_STATE_DIR, fetch: globalThis.fetch }
  process.env.DSH_HOME = dir; process.env.DSH_CHANNEL_PACK_STATE_DIR = dir
  const credentials = new Map(), events = [], opened = [], released = [], sharedCalls = []
  let exchanges = 0, permission = true
  globalThis.fetch = async url => {
    if (String(url).endsWith('/login_with_authorization_code')) {
      exchanges++
      return Response.json({ code: 0, data: { access_token: 'OFFLINE_ACCESS', refresh_token: 'OFFLINE_REFRESH' } })
    }
    if (String(url).endsWith('/user_info')) return Response.json({ code: 0, data: { name: '离线账号' } })
    throw new Error('禁止联网')
  }
  const browser = (provider, url) => {
    const index = opened.push({ provider, url }) - 1
    return { disposed: false,
      getFrame: async () => ({ image: 'data:image/jpeg;base64,QUJD', width: 390, height: 844, url }),
      sendInput: async event => { events.push([provider, event.type]); return { ok: true } },
      dispose() { released.push(index); this.disposed = true },
    }
  }
  raccoon.setBrowserFinder(() => '/fixture'); quwork.setBrowserFinder(() => '/fixture')
  raccoon.setRelayFactory(async ({ url }) => browser('raccoon', url))
  quwork.setRelayFactory(async ({ url }) => {
    const session = browser('quwork', url + '?state=PRIVATE')
    return { url: 'http://127.0.0.1:30303', session, dispose: () => session.dispose() }
  })
  let cleanup = []
  const release = async () => { while (cleanup.length) await cleanup.pop()() }
  t.after(async () => {
    await release()
    for (const driver of [raccoon, quwork]) { driver.setBrowserFinder(null); driver.setRelayFactory(null) }
    hooks.deregister(); globalThis.fetch = saved.fetch
    if (saved.home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = saved.home
    if (saved.state === undefined) delete process.env.DSH_CHANNEL_PACK_STATE_DIR; else process.env.DSH_CHANNEL_PACK_STATE_DIR = saved.state
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  function mount(backend = 'standalone', extraDeps = {}) {
    const routes = new Map(), adapters = new Map()
    const ctx = {
      profileContext: { home: dir }, logger: { warn() {}, info() {}, error() {}, debug() {} },
      credentials: { resolve: async ref => credentials.get(ref), describe: async () => ({}),
        set: async (ref, value) => credentials.set(ref, { value }), unset: async ref => credentials.delete(ref) },
      llm: { registerAdapter(ids, adapter) { for (const id of ids) adapters.set(id, adapter) },
        listProviders: () => [...adapters.keys()].map(id => ({ id })), listModels: async id => adapters.get(id)?.listModels(id) },
      connection: {
        requestRejection: () => permission ? undefined : 403,
        createPeer: () => ({ dispose() {} }),
        createSharedFetchHandler: () => ({ async fetch(req) {
          const msg = await req.json(); sharedCalls.push(msg.payload)
          const value = msg.payload.method === 'account.create'
            ? { accountId: 'shared-id', loginUrl: 'https://xiaohuanxiong.com/authorize?state=example' } : {}
          return Response.json({ type: 'server-response', rpcId: msg.rpcId, result: { ok: true, value } })
        } }),
        fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
      },
      get: key => ctx[key], provide(key, value) { ctx[key] = value }, emit() {}, on() { return () => {} },
      effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanup.push(stop) },
      inject(deps, fn) { if (deps.every(key => ctx[key])) fn(ctx) },
    }
    apply(ctx, { backend }, { providerSwitchMigration: false, autoCollect: backend === 'standalone',
      snapshotFile: join(dir, 'settings.json'), managedProviderIds: ['quwork'], ...extraDeps })
    const call = async (method, data, signal) => {
      const reply = await routes.get('/api/unified-router').fetch(new Request('http://dsh.internal/api/unified-router', {
        method: 'POST', signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method: 'unified-router', payload: { method, payload: data } }),
      }))
      return (await reply.json()).result
    }
    const rows = async (snapshot = false) => (await call('account.list', { provider: 'raccoon', snapshot })).value?.accounts
    return { ctx, call, rows, start: n => call('account.create', payload(n)),
      poll: accountId => call('login.poll', { provider: 'raccoon', accountId }) }
  }
  async function callback(loginUrl) {
    const page = new URL(loginUrl), url = new URL(page.searchParams.get('redirect'))
    assert.equal(url.hostname, '127.0.0.1'); assert.equal(url.pathname, '/auth/callback')
    url.searchParams.set('state', page.searchParams.get('state')); url.searchParams.set('code', 'offline-only')
    const reply = await saved.fetch(url, { redirect: 'error', signal: AbortSignal.timeout(3000) })
    await reply.text(); assert.equal(reply.status, 200)
  }
  return { mount, release, callback, credentials, events, opened, released, sharedCalls,
    deny() { permission = false }, exchanges: () => exchanges }
}

test('手机：真实宿主转接不露授权参数，成功仅兑换一次；取消后没有占位快照', async t => {
  const f = await fixture(t), h = f.mount()
  const first = await h.start(1), key = owner('raccoon', 1)
  assert.equal(first.ok, true)
  assert.equal(first.value.loginMode, 'relay'); assert.equal(first.value.relaySession, key.relaySession)
  assert.equal(first.value.loginUrl, undefined)
  assert.deepEqual(await h.rows(), [])
  const frame = await h.call('relay.frame', key)
  assert.equal(frame.value.url, 'https://xiaohuanxiong.com')
  assert.doesNotMatch(JSON.stringify(frame), /state|redirect|authorize/)
  assert.equal((await h.call('managed.relayFrame', { ...key, provider: 'quwork' })).value.image, '')
  assert.equal((await h.call('relay.input', { ...owner('raccoon', 2), type: 'key' })).value.ok, false)
  assert.equal((await h.call('relay.input', { ...key, type: 'click' })).value.ok, true)
  assert.deepEqual(f.events, [['raccoon', 'click']])
  assert.equal((await h.call('relay.cancel', {})).ok, false)
  await f.callback(f.opened[0].url)
  await waitFor(async () => (await h.poll(first.value.accountId)).value.success)
  await waitFor(async () => (await h.rows(true))?.length === 1)
  assert.equal(f.exchanges(), 1); assert.deepEqual(f.released, [0])
  assert.doesNotMatch(JSON.stringify(await h.rows()), /OFFLINE|credentialRef/)
  const second = await h.start(2)
  assert.equal((await h.call('relay.cancel', key)).value.ok, false)
  assert.equal((await h.call('relay.cancel', owner('raccoon', 2))).value.ok, true)
  assert.deepEqual((await h.poll(second.value.accountId)).value, { done: true, success: false })
  assert.equal((await h.rows()).length, 1); assert.equal((await h.rows(true)).length, 1)
  assert.equal((await h.ctx.unifiedRouterPool.listAllAccounts()).length, 1)
  assert.deepEqual(f.released, [0, 1])
})

test('宿主：QuWork 与小浣熊先后发起都不能抢占、跨读、串输入或跨取消', async t => {
  const f = await fixture(t), h = f.mount(), q = owner('quwork', 1), r = owner('raccoon', 1)
  const running = h.call('managed.login', q)
  await waitFor(() => f.opened.length === 1)
  assert.equal((await h.call('managed.relayFrame', q)).value.url, 'https://quwork.cn')
  assert.equal((await h.call('managed.relayFrame', owner('quwork', 2))).value.image, '')
  assert.equal((await h.call('managed.snapshot', { ...q, localOnly: true })).value.loginUrl, 'http://127.0.0.1:30303/')
  assert.equal((await h.call('managed.snapshot', { ...owner('quwork', 2), localOnly: true })).value.loginUrl, '')
  assert.match((await h.start(1)).error.message, /已有转接/)
  assert.equal((await h.call('relay.frame', r)).value.image, '')
  assert.equal((await h.call('relay.cancel', r)).value.ok, false)
  assert.equal((await h.call('managed.relayInput', { ...q, type: 'click' })).value.ok, true)
  assert.deepEqual(f.events, [['quwork', 'click']])
  assert.equal((await h.call('relay.cancel', q)).value.ok, true)
  await running
  const second = await h.start(2)
  assert.equal(second.ok, true)
  assert.match((await h.call('managed.login', owner('quwork', 2))).error.message, /已有转接/)
  assert.equal((await h.call('relay.cancel', q)).value.ok, false)
  assert.equal(f.opened.length, 2)
  f.deny()
  for (const op of ['relay.frame', 'relay.input', 'relay.cancel']) assert.equal((await h.call(op, owner('raccoon', 2))).error.code, 'unified-router/forbidden')
})

test('宿主：卸载先关闭登录再关池，重挂只清理本插件标记的无凭据占位', async t => {
  const f = await fixture(t), h = f.mount()
  const pending = await h.start(1)
  assert.equal(pending.ok, true)
  const pool = h.ctx.unifiedRouterPool
  assert.equal((await pool.listAllAccounts()).length, 1)
  const entry = { provider: 'raccoon', enabled: true, refreshable: false, createdAt: 1, nickname: 'fixture' }
  await pool.addAccount({ ...entry, id: 'existing', credentialRef: 'EXISTING' })
  await pool.addAccount({ ...entry, id: 'interrupted', credentialRef: 'EMPTY', pendingLogin: true })
  await pool.addAccount({ ...entry, id: 'saved', credentialRef: 'SAVED', pendingLogin: true })
  f.credentials.set('SAVED', { value: JSON.stringify({ access_token: 'OFFLINE' }) })
  await f.release()
  assert.deepEqual(f.released, [0])
  assert.equal((await pool.listAllAccounts()).length, 3)
  const again = f.mount()
  assert.deepEqual((await again.rows()).map(a => a.id), ['existing', 'saved'])
  assert.deepEqual((await again.poll(pending.value.accountId)).value, { done: true, success: false })
  assert.equal((await again.ctx.unifiedRouterPool.listAllAccounts()).length, 2)
  assert.ok(f.credentials.has('SAVED'))
})

test('无本机浏览器与共用池返回普通链接；共用池不接收转接请求或会话标识', async t => {
  const f = await fixture(t), h = f.mount()
  raccoon.setBrowserFinder(() => null)
  const plain = await h.start(1)
  assert.equal(plain.value.loginMode, 'url'); assert.equal(plain.value.relaySession, undefined)
  await f.callback(plain.value.loginUrl)
  await waitFor(async () => (await h.poll(plain.value.accountId)).value.success)
  await f.release()
  const shared = f.mount('shared')
  const external = await shared.start(2)
  assert.equal(external.value.loginMode, 'url')
  assert.deepEqual(f.sharedCalls.find(c => c.method === 'account.create').payload, { provider: 'raccoon' })
  assert.equal(f.opened.length, 0)
})

test('宿主：浏览器启动中取消，迟到结果不入池且下一代可以立即启动', async t => {
  const f = await fixture(t), h = f.mount()
  let resume, disposed = 0
  raccoon.setRelayFactory(() => new Promise(resolve => { resume = () => resolve({ dispose() { disposed++ } }) }))
  const launching = h.start(1)
  await waitFor(() => !!resume)
  const cancel = h.call('relay.cancel', owner('raccoon', 1))
  assert.equal((await cancel).value.ok, true, '不等迟到的浏览器才能完成取消')
  assert.equal((await launching).ok, false)
  raccoon.setRelayFactory(async () => ({ dispose() { disposed++ } }))
  const next = await h.start(2)
  resume(); await turn()
  assert.equal(next.ok, true); assert.equal(disposed, 1)
  assert.equal((await h.ctx.unifiedRouterPool.listAllAccounts()).length, 1)
  await h.call('relay.cancel', owner('raccoon', 2))
  assert.equal(disposed, 2); assert.equal(f.credentials.size, 0)
})

test('卸载不等待卡住的浏览器启动；迟到句柄仅释放一次，不复活占位', { timeout: 5000 }, async t => {
  const f = await fixture(t), h = f.mount()
  let resolve, closed = 0
  raccoon.setRelayFactory(() => new Promise(r => { resolve = r }))
  const pending = h.start(1)
  await waitFor(() => !!resolve)
  await f.release()
  assert.equal((await pending).ok, false)
  resolve({ dispose() { closed++ } }); await turn()
  assert.equal(closed, 1)
  assert.equal((await h.ctx.unifiedRouterPool.listAllAccounts()).length, 0)
  assert.deepEqual(await f.mount().rows(), [])
})

test('真实宿主：启动错误只显示固定文案，不携带异常文本或授权参数', async t => {
  const f = await fixture(t), h = f.mount()
  raccoon.setRelayFactory(async () => { throw new Error('无法启动账号授权，请检查登录环境后重新添加账号。state=PRIVATE') })
  const result = await h.start(1)
  assert.equal(result.ok, false)
  assert.equal(result.error.message, '无法启动账号授权，请检查登录环境后重新添加账号。')
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
  assert.equal((await h.ctx.unifiedRouterPool.listAllAccounts()).length, 0)
})

test('回调已到、资料仍在读取时撤销：终止在途写入，空行不进入账号与快照', async t => {
  const f = await fixture(t), h = f.mount(), synthetic = globalThis.fetch
  let reading
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/user_info')) return synthetic(url, init)
    reading = init.signal
    return new Promise((_, reject) => reading.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
  }
  const { value } = await h.start(1)
  await f.callback(f.opened[0].url)
  await waitFor(() => !!reading)
  assert.equal((await h.call('relay.cancel', owner('raccoon', 1))).value.ok, true)
  assert.ok(reading.aborted)
  assert.deepEqual((await h.poll(value.accountId)).value, { done: true, success: false })
  assert.equal(f.credentials.size, 0)
  assert.deepEqual(await h.rows(), [])
  await waitFor(async () => (await h.rows(true))?.length === 0)
})

test('宿主：未声明能力的 API Key 渠道不接转接——白鹿画面/输入/取消与 relay 登录一律拒', async t => {
  const f = await fixture(t), h = f.mount()
  const key = { provider: 'bailu', relaySession: 'b'.repeat(32) }
  assert.equal((await h.call('relay.frame', key)).ok, false)
  assert.equal((await h.call('relay.input', { ...key, type: 'click' })).ok, false)
  assert.equal((await h.call('relay.cancel', key)).ok, false)
  const login = await h.call('apikey.consoleLogin', { ...key, method: 'relay' })
  assert.equal(login.ok, false)
  // 宿主对外只投影安全文案，原始拒绝原因在管理器层用例里断言。
  assert.equal(typeof login.error.message, 'string')
  // 账号池转接不受影响：小浣熊仍能起转接。
  const first = await h.start(1)
  assert.equal(first.value.loginMode, 'relay')
  assert.equal((await h.call('relay.frame', owner('raccoon', 1))).value.url, 'https://xiaohuanxiong.com')
  assert.equal((await h.call('relay.cancel', owner('raccoon', 1))).value.ok, true)
})
