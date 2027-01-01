import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { publicWebUrl } from '../lib/media-input.js'
import { createWebProviderInstaller } from '../lib/web-provider-installer.js'
import { clearWebProviderEntries, listWebProviderEntries, registerWebProviderEntry } from '../lib/web-provider-registry.js'
import { createWorkBuddyWebProvider, parseWorkBuddySearch } from '../lib/web-providers/workbuddy.js'
import { publicAutomationStatus } from '../lib/settings-providers.js'
import { publicResult } from '../lib/web-host.js'
import { createWorkBuddyManager, WORKBUDDY_ACCOUNTS_REF, WORKBUDDY_ACCOUNT_REF_PREFIX } from '../lib/workbuddy.js'
import { createAutomationSettings } from '../lib/automation-settings.js'

async function loadBackend() {
  const kernel = new URL('./kernel.mjs', import.meta.url).href
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return specifier.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(specifier, context)
    },
  })
  try { return await import('../lib/backend.js') } finally { hook.deregister() }
}

const credential = {
  access_token: 'access', security_oauth_token: 'security', refresh_token: 'refresh',
  uid: 'user', machine_id: 'machine', expire_time: Date.now() + 60_000,
}

function poolFixture(value = credential) {
  const credentials = Array.isArray(value) ? value : [value]
  const accounts = credentials.map((_, index) => ({
    id: credentials.length === 1 ? 'account' : `account-${index}`,
    credentialRef: credentials.length === 1 ? 'REF' : `REF-${index}`,
    enabled: true,
  }))
  const calls = []
  return {
    calls,
    async getAvailableAccount(provider, modelId, excluded = new Set()) {
      calls.push({ provider, modelId, excluded: new Set(excluded) })
      const index = accounts.findIndex(entry => !excluded.has(entry.id))
      return index < 0 ? null : { entry: accounts[index], credential: credentials[index] }
    },
    async resolveCredentialForAccount(id) { return credentials[accounts.findIndex(entry => entry.id === id)] },
    async hasLoggedInAccount() { return true },
    listAccountsByProvider() { return accounts },
  }
}

const authFixture = { async refreshAccountCredential() { return credential } }

test('网页 URL：只允许公网 HTTP/HTTPS，拒绝私网、凭据、片段与异常端口', () => {
  assert.equal(publicWebUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1')
  assert.equal(publicWebUrl('http://example.com/'), 'http://example.com/')
  for (const value of [
    'http://127.0.0.1/', 'http://localhost/', 'http://10.1.2.3/', 'http://169.254.1.1/',
    'http://[::1]/', 'https://user:pass@example.com/', 'https://example.com/#x',
    'https://example.com:8443/', 'file:///etc/passwd', 'not a url',
  ]) assert.equal(publicWebUrl(value), '', value)
})

test('网页提供方安装器：晚到服务排队、注册、卸载与重新挂载都使用 disposer', () => {
  const installer = createWebProviderInstaller()
  const search = { id: 'fixture-search', available: () => true, async search() { return { sources: [], truncated: false } } }
  installer.add([{ channelId: 'fixture', capability: 'search', provider: search }])
  assert.equal(installer.isRegistered('fixture', 'search'), false)
  const registered = [], disposed = []
  const detach = installer.attach({
    registerSearchProvider(provider) { registered.push(provider); return () => disposed.push(provider.id) },
    registerFetchProvider() { throw new Error('not used') },
  })
  assert.deepEqual(registered, [search])
  assert.equal(installer.isRegistered('fixture', 'search'), true)
  detach()
  assert.deepEqual(disposed, ['fixture-search'])
  assert.equal(installer.isRegistered('fixture', 'search'), false)
  installer.dispose()
})

test('网页提供方安装器：动态 sync 支持按条件挂卸、并发合并与 detach 防竞态', async () => {
  let eligible = false
  const registered = [], disposed = []
  const gate = Promise.withResolvers()
  let slow = false
  const installer = createWebProviderInstaller({
    async shouldRegister() {
      if (slow) await gate.promise
      return eligible
    },
  })
  const search = { id: 'dyn-search', available: () => true, async search() { return { sources: [], truncated: false } } }
  installer.add([{ channelId: 'dyn', capability: 'search', provider: search }])
  const detach = installer.attach({
    registerSearchProvider(provider) { registered.push(provider.id); return () => disposed.push(provider.id) },
    registerFetchProvider() { throw new Error('not used') },
  })
  assert.equal(await installer.sync(), false)
  assert.equal(installer.isRegistered('dyn', 'search'), false)
  eligible = true
  assert.equal(await installer.sync(), true)
  assert.equal(installer.isRegistered('dyn', 'search'), true)
  assert.deepEqual(registered, ['dyn-search'])
  // 并发 sync 合并并在 eligible 变为 false 时卸载。
  slow = true
  const first = installer.sync()
  eligible = false
  const second = installer.sync()
  slow = false
  gate.resolve()
  assert.equal((await Promise.all([first, second])).some(Boolean), true)
  assert.equal(installer.isRegistered('dyn', 'search'), false)
  assert.deepEqual(disposed, ['dyn-search'])
  // 在途 sync 返回前 detach 不得把提供方重新挂回。
  eligible = true
  slow = true
  const pendingGate = Promise.withResolvers()
  const raceInstaller = createWebProviderInstaller({ shouldRegister: () => pendingGate.promise })
  const raceRegistered = []
  raceInstaller.add([{ channelId: 'race', capability: 'search', provider: search }])
  const detachRace = raceInstaller.attach({
    registerSearchProvider(provider) { raceRegistered.push(provider.id); return () => {} },
    registerFetchProvider() { throw new Error('not used') },
  })
  const racing = raceInstaller.sync()
  detachRace()
  pendingGate.resolve(true)
  await racing
  assert.deepEqual(raceRegistered, [])
  assert.equal(raceInstaller.isRegistered('race', 'search'), false)
  raceInstaller.dispose()
  detach()
  installer.dispose()
})

test('网页提供方登记表：按渠道与能力隔离，注销只删除自己的条目', () => {
  clearWebProviderEntries()
  const make = id => ({ id, available: () => true, async search() { return { sources: [], truncated: false } } })
  const first = make('first'), second = make('second')
  const releaseFirst = registerWebProviderEntry({ channelId: 'fixture', capability: 'search', provider: first })
  registerWebProviderEntry({ channelId: 'fixture', capability: 'search', provider: second })
  releaseFirst()
  assert.equal(listWebProviderEntries()[0].provider, second)
  clearWebProviderEntries()
})

test('WorkBuddy 搜索响应：扁平结构、去重、上限与业务错误', () => {
  const items = [
    { title: 'A', url: 'https://a.example', snippet: 'a' },
    { title: 'A2', url: 'https://a.example', snippet: 'duplicate' },
    { title: 'B', url: 'https://b.example', snippet: 'b' },
  ]
  const stats = {}
  assert.deepEqual(parseWorkBuddySearch({ code: 0, results: items }, 1, stats), [{ url: 'https://a.example', title: 'A', snippet: 'a' }])
  assert.equal(stats.truncated, true)
  assert.deepEqual(parseWorkBuddySearch({ code: 0, results: items.slice(0, 2) }, 1, stats), [{ url: 'https://a.example', title: 'A', snippet: 'a' }])
  assert.equal(stats.truncated, false, '达到上限后只有重复 URL 时不标记截断')
  assert.throws(() => parseWorkBuddySearch({ code: 15003, msg: 'unsupported' }), /拒绝/)
})

test('WorkBuddy provider：就绪闸门与显式搜索调用', async () => {
  let ready = false, called = 0
  const provider = createWorkBuddyWebProvider({
    isEnabled: () => true,
    hasReadyAccount: async () => ready,
    search: async (query, maxResults) => { called++; assert.equal(query, 'hello'); assert.equal(maxResults, 3); return [{ url: 'https://example.com' }] },
  })
  assert.equal(await provider.ready(), false)
  ready = true
  assert.equal(await provider.ready(), true)
  const result = await provider.search({ query: 'hello', maxResults: 3 })
  assert.equal(called, 1)
  assert.deepEqual(result, { sources: [{ url: 'https://example.com' }], truncated: false })
})

test('WorkBuddy provider wrapper：兼容对象桩并透传真实 truncated', async () => {
  const sources = [{ url: 'https://a.example' }, { url: 'https://b.example' }]
  const provider = createWorkBuddyWebProvider({
    isEnabled: () => true,
    hasReadyAccount: async () => true,
    search: async () => ({ sources, truncated: true }),
  })
  assert.deepEqual(await provider.search({ query: 'hello', maxResults: 2 }), { sources, truncated: true })
})

test('Raccoon provider：MCP 初始化、工具调用与来源归一', async () => {
  const { createRaccoonWebProvider } = await loadBackend()
  let call = 0
  const fetchImpl = async (_url, init) => {
    call++
    assert.equal(init.headers.authorization, 'Bearer access')
    if (call === 1) return new Response('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n', { headers: { 'mcp-session-id': 'session' } })
    if (call === 2) return new Response('', { status: 202 })
    const text = JSON.stringify({ Result: { WebResults: [
      { Url: 'https://example.com', Title: 'Example', Snippet: 'A page' },
      { Url: 'https://example.com', Title: 'Duplicate', Snippet: 'Again' },
      { Url: 'https://extra.example', Title: 'Extra', Snippet: 'More' },
    ] } })
    return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text }] } })}\n\n`, { headers: { 'mcp-session-id': 'session' } })
  }
  const provider = createRaccoonWebProvider({ pool: poolFixture(), auth: authFixture, isEnabled: () => true, fetchImpl })
  assert.equal(await provider.ready(), true)
  const result = await provider.search({ query: 'hello', maxResults: 1 })
  assert.equal(call, 3)
  assert.deepEqual(result.sources, [{ url: 'https://example.com', title: 'Example', snippet: 'A page' }])
  assert.equal(result.truncated, true)
})

test('Raccoon provider：跳过不完整凭据账号并继续使用下一个账号', async () => {
  const { createRaccoonWebProvider } = await loadBackend()
  const pool = poolFixture([{ ...credential, access_token: '' }, credential])
  const requests = []
  const fetchImpl = async (_url, init) => {
    requests.push(init)
    if (requests.length === 1) return new Response('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n', { headers: { 'mcp-session-id': 'session' } })
    if (requests.length === 2) return new Response('', { status: 202 })
    return new Response('data: {"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"{\\"Result\\":{\\"WebResults\\":[]}}"}]}}\n\n')
  }
  const provider = createRaccoonWebProvider({ pool, auth: authFixture, isEnabled: () => true, fetchImpl })
  const result = await provider.search({ query: 'hello' })
  assert.deepEqual(result, { sources: [], truncated: false })
  assert.deepEqual(pool.calls.map(call => call.excluded), [new Set(), new Set(['account-0'])])
  assert.ok(requests.every(init => init.headers.authorization === 'Bearer access'), '只使用下一个完整凭据账号出站')
})

test('Raccoon provider：刷新失败后跳过当前账号并继续下一个账号', async () => {
  const { createRaccoonWebProvider } = await loadBackend()
  const expired = { ...credential, access_token: 'expired', expires_at: '1' }
  const pool = poolFixture([expired, credential])
  const refreshed = [], requests = []
  const auth = { async refreshAccountCredential(ref) { refreshed.push(ref); throw new Error('secret refresh detail') } }
  const fetchImpl = async (_url, init) => {
    requests.push(init)
    if (requests.length === 1) return new Response('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n', { headers: { 'mcp-session-id': 'session' } })
    if (requests.length === 2) return new Response('', { status: 202 })
    return new Response('data: {"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"{\\"Result\\":{\\"WebResults\\":[]}}"}]}}\n\n')
  }
  const provider = createRaccoonWebProvider({ pool, auth, isEnabled: () => true, fetchImpl })
  await provider.search({ query: 'hello' })
  assert.deepEqual(refreshed, ['REF-0'])
  assert.deepEqual(pool.calls.map(call => call.excluded), [new Set(), new Set(['account-0'])])
  assert.ok(requests.every(init => init.headers.authorization === 'Bearer access'), '失败账号不得继续出站')
})

test('Raccoon provider：MCP initialized 返回 result.isError 时安全失败且不继续调用工具', async () => {
  const { createRaccoonWebProvider } = await loadBackend()
  let calls = 0
  const fetchImpl = async () => {
    calls++
    if (calls === 1) return new Response('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n', { headers: { 'mcp-session-id': 'session' } })
    return new Response('data: {"jsonrpc":"2.0","result":{"isError":true,"content":[{"type":"text","text":"secret initialized detail"}]}}\n\n')
  }
  const provider = createRaccoonWebProvider({ pool: poolFixture(), auth: authFixture, isEnabled: () => true, fetchImpl })
  await assert.rejects(provider.search({ query: 'hello' }), error => {
    assert.match(error.message, /初始化失败/)
    assert.doesNotMatch(error.message, /secret initialized detail/)
    return true
  })
  assert.equal(calls, 2, '初始化失败后不得发送 tools/call')
})

test('Raccoon provider：MCP tools/call 返回 result.isError 时安全失败', async () => {
  const { createRaccoonWebProvider } = await loadBackend()
  let calls = 0
  const fetchImpl = async () => {
    calls++
    if (calls === 1) return new Response('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n', { headers: { 'mcp-session-id': 'session' } })
    if (calls === 2) return new Response('', { status: 202 })
    return new Response('data: {"jsonrpc":"2.0","id":2,"result":{"isError":true,"content":[{"type":"text","text":"secret tool detail"}]}}\n\n')
  }
  const provider = createRaccoonWebProvider({ pool: poolFixture(), auth: authFixture, isEnabled: () => true, fetchImpl })
  await assert.rejects(provider.search({ query: 'hello' }), error => {
    assert.match(error.message, /搜索失败/)
    assert.doesNotMatch(error.message, /secret tool detail/)
    return true
  })
})

test('Raccoon provider：initialize 返回 JSON-RPC error 或 result.isError 时停止初始化', async t => {
  const { createRaccoonWebProvider } = await loadBackend()
  for (const [label, result] of [
    ['JSON-RPC error', { error: { message: 'secret initialize detail' } }],
    ['result.isError', { result: { isError: true, content: [{ type: 'text', text: 'secret initialize detail' }] } }],
  ]) await t.test(label, async () => {
    let calls = 0
    const fetchImpl = async () => {
      calls++
      return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, ...result })}\n\n`, { headers: { 'mcp-session-id': 'session' } })
    }
    const provider = createRaccoonWebProvider({ pool: poolFixture(), auth: authFixture, isEnabled: () => true, fetchImpl })
    await assert.rejects(provider.search({ query: 'hello' }), error => {
      assert.match(error.message, /初始化失败/)
      assert.doesNotMatch(error.message, /secret initialize detail/)
      return true
    })
    assert.equal(calls, 1, '初始化失败后不得发送 initialized 或 tools/call')
  })
})

test('Raccoon provider：initialize 非 JSON 安全失败且请求停在一次', async () => {
  const { createRaccoonWebProvider } = await loadBackend()
  let calls = 0
  const fetchImpl = async () => {
    calls++
    return new Response('secret invalid initialize json', { headers: { 'mcp-session-id': 'session', 'content-type': 'text/plain' } })
  }
  const provider = createRaccoonWebProvider({ pool: poolFixture(), auth: authFixture, isEnabled: () => true, fetchImpl })
  await assert.rejects(provider.search({ query: 'hello' }), error => {
    assert.match(error.message, /初始化失败/)
    assert.doesNotMatch(error.message, /secret invalid initialize json/)
    return true
  })
  assert.equal(calls, 1)
})

test('Raccoon provider：notifications/initialized 的 202 空包仍可继续', async () => {
  const { createRaccoonWebProvider } = await loadBackend()
  let calls = 0
  const fetchImpl = async () => {
    calls++
    if (calls === 1) return new Response('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n', { headers: { 'mcp-session-id': 'session' } })
    if (calls === 2) return new Response('', { status: 202 })
    return new Response('data: {"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"{\\"Result\\":{\\"WebResults\\":[]}}"}]}}\n\n')
  }
  const provider = createRaccoonWebProvider({ pool: poolFixture(), auth: authFixture, isEnabled: () => true, fetchImpl })
  assert.deepEqual(await provider.search({ query: 'hello' }), { sources: [], truncated: false })
  assert.equal(calls, 3)
})

test('Raccoon provider：tools/call 末包非 JSON 时抛安全格式错误', async () => {
  const { createRaccoonWebProvider } = await loadBackend()
  let calls = 0
  const fetchImpl = async () => {
    calls++
    if (calls === 1) return new Response('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n', { headers: { 'mcp-session-id': 'session' } })
    if (calls === 2) return new Response('', { status: 202 })
    return new Response('secret invalid json', { headers: { 'content-type': 'text/plain' } })
  }
  const provider = createRaccoonWebProvider({ pool: poolFixture(), auth: authFixture, isEnabled: () => true, fetchImpl })
  await assert.rejects(provider.search({ query: 'hello' }), error => {
    assert.match(error.message, /格式异常/)
    assert.doesNotMatch(error.message, /secret invalid json/)
    return true
  })
})

test('Raccoon provider：tools/call 内层 content/JSON/WebResults 结构必须完整', async t => {
  const { createRaccoonWebProvider } = await loadBackend()
  const cases = [
    ['缺少 content', {}],
    ['缺少字符串 text', { content: [{ type: 'image', data: 'secret' }] }],
    ['非 JSON', { content: [{ type: 'text', text: 'secret not json' }] }],
    ['缺少 Result', { content: [{ type: 'text', text: '{}' }] }],
    ['WebResults 非数组', { content: [{ type: 'text', text: '{"Result":{"WebResults":{}}}' }] }],
  ]
  for (const [label, result] of cases) await t.test(label, async () => {
    let calls = 0
    const fetchImpl = async () => {
      calls++
      if (calls === 1) return new Response('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n', { headers: { 'mcp-session-id': 'session' } })
      if (calls === 2) return new Response('', { status: 202 })
      return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result })}\n\n`)
    }
    const provider = createRaccoonWebProvider({ pool: poolFixture(), auth: authFixture, isEnabled: () => true, fetchImpl })
    await assert.rejects(provider.search({ query: 'hello' }), error => {
      assert.match(error.message, /格式异常/)
      assert.doesNotMatch(error.message, /secret/)
      return true
    })
  })
})

test('Qoder providers：跳过不完整凭据账号并继续使用下一个账号', async () => {
  const { createQoderWebProviders } = await loadBackend()
  const pool = poolFixture([{ ...credential, uid: '' }, credential])
  const [search] = createQoderWebProviders({ pool, auth: authFixture, isEnabled: () => true, fetchImpl: async () => Response.json({ pageItems: [] }) })
  assert.deepEqual(await search.search({ query: 'hello' }), { sources: [], truncated: false })
  assert.deepEqual(pool.calls.map(call => call.excluded), [new Set(), new Set(['account-0'])])
})

test('Qoder providers：刷新失败后跳过当前账号并继续下一个账号', async () => {
  const { createQoderWebProviders } = await loadBackend()
  const expired = { ...credential, access_token: 'expired', expire_time: Date.now() - 1_000 }
  const pool = poolFixture([expired, credential])
  const refreshed = []
  const auth = { async refreshAccountCredential(ref) { refreshed.push(ref); throw new Error('secret refresh detail') } }
  const [search] = createQoderWebProviders({ pool, auth, isEnabled: () => true, fetchImpl: async () => Response.json({ pageItems: [] }) })
  assert.deepEqual(await search.search({ query: 'hello' }), { sources: [], truncated: false })
  assert.deepEqual(refreshed, ['REF-0'])
  assert.deepEqual(pool.calls.map(call => call.excluded), [new Set(), new Set(['account-0'])])
})

test('Qoder providers：续期或换号期间取消则停止且不出站', async t => {
  const { createQoderWebProviders } = await loadBackend()
  for (const stage of ['select', 'refresh', 'resolve']) await t.test(stage, async () => {
    const controller = new AbortController(), pool = poolFixture([{ ...credential, uid: '' }, credential])
    const select = pool.getAvailableAccount
    let selections = 0, fetches = 0
    pool.getAvailableAccount = async (...args) => {
      const selected = await select(...args)
      selections++
      if (stage === 'select' && selected?.entry.id === 'account-1') controller.abort()
      return stage === 'select' ? { ...selected, credential: { ...credential, uid: '' } } : selected
    }
    if (stage === 'resolve') pool.resolveCredentialForAccount = async id => {
      controller.abort()
      return id === 'account-0' ? null : credential
    }
    const auth = { async refreshAccountCredential() {
      if (stage === 'refresh') { controller.abort(); throw new Error('secret refresh detail') }
    } }
    const [search] = createQoderWebProviders({ pool, auth, isEnabled: () => true, fetchImpl: async () => { fetches++; return Response.json({ pageItems: [] }) } })
    const first = stage === 'select' ? { ...credential, uid: '' } : { ...credential, expire_time: 1 }
    const originalSelect = pool.getAvailableAccount
    pool.getAvailableAccount = async (...args) => {
      const selected = await originalSelect(...args)
      return selected?.entry.id === 'account-0' ? { ...selected, credential: first } : selected
    }
    await assert.rejects(search.search({ query: 'hello' }, controller.signal), error => error.code === 'WEB_ABORTED')
    assert.equal(selections, stage === 'select' ? 2 : 1)
    assert.equal(fetches, 0)
  })
})

test('Qoder providers：续期超时错误不被覆盖成登录失效', async () => {
  const { createQoderWebProviders } = await loadBackend()
  const pool = poolFixture([{ ...credential, expire_time: 1 }, credential])
  let fetches = 0
  const auth = { async refreshAccountCredential() { throw Object.assign(new Error('secret timeout detail'), { name: 'TimeoutError' }) } }
  const [search] = createQoderWebProviders({ pool, auth, isEnabled: () => true, fetchImpl: async () => { fetches++; return Response.json({ pageItems: [] }) } })
  await assert.rejects(search.search({ query: 'hello' }), error => {
    assert.equal(error.code, 'WEB_TIMEOUT')
    assert.match(error.message, /超时/)
    assert.doesNotMatch(error.message, /secret timeout detail|登录已失效/)
    return true
  })
  assert.equal(pool.calls.length, 1)
  assert.equal(fetches, 0)
})

test('Qoder providers：异步选号期间关闭对应能力则停止且不出站', async t => {
  const { createQoderWebProviders } = await loadBackend()
  for (const capability of ['search', 'fetch']) await t.test(capability, async () => {
    let enabled = true, selections = 0, fetches = 0
    const pool = poolFixture(), select = pool.getAvailableAccount
    pool.getAvailableAccount = async (...args) => { selections++; enabled = false; return select(...args) }
    const providers = createQoderWebProviders({
      pool, auth: authFixture, isEnabled: (_id, requested) => requested === capability && enabled,
      fetchImpl: async () => { fetches++; return Response.json({ pageItems: [], results: [] }) },
    })
    const request = capability === 'search'
      ? providers[0].search({ query: 'hello' }) : providers[1].fetch({ url: 'https://example.com' })
    await assert.rejects(request, error => error.code === 'WEB_DISABLED' && /未启用/.test(error.message))
    assert.equal(selections, 1)
    assert.equal(fetches, 0)
  })
})

test('Qoder post：凭据解析后关闸仍返回 WEB_DISABLED 且零出站', async () => {
  const { createQoderWebProviders } = await loadBackend()
  let enabled = true, fetches = 0
  const value = { ...credential, get refresh_token() { enabled = false; return 'refresh' } }
  const [search] = createQoderWebProviders({
    pool: poolFixture(value), auth: authFixture, isEnabled: () => enabled,
    fetchImpl: async () => { fetches++; return Response.json({ pageItems: [] }) },
  })
  await assert.rejects(search.search({ query: 'hello' }), error => error.code === 'WEB_DISABLED' && /未启用/.test(error.message))
  assert.equal(fetches, 0)
})

test('Qoder 等待响应头：TimeoutError 信号与普通父取消分别归类', async t => {
  const { createQoderWebProviders } = await loadBackend()
  for (const [label, reason, code] of [
    ['timeout', Object.assign(new Error('timeout'), { name: 'TimeoutError' }), 'WEB_TIMEOUT'],
    ['parent abort', new Error('cancelled'), 'WEB_ABORTED'],
  ]) await t.test(label, async () => {
    const controller = new AbortController(), entered = Promise.withResolvers()
    let fetches = 0
    const [search] = createQoderWebProviders({
      pool: poolFixture(), auth: authFixture, isEnabled: () => true,
      fetchImpl: async (_url, init) => {
        fetches++
        entered.resolve()
        return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))
      },
    })
    const pending = search.search({ query: 'hello' }, controller.signal)
    await entered.promise
    controller.abort(reason)
    await assert.rejects(pending, error => error.code === code)
    assert.equal(fetches, 1)
  })
})

test('Raccoon provider：续期或换号期间取消则停止且不出站', async t => {
  const { createRaccoonWebProvider } = await loadBackend()
  for (const stage of ['select', 'refresh', 'resolve']) await t.test(stage, async () => {
    const controller = new AbortController(), pool = poolFixture([{ ...credential, access_token: '' }, credential])
    const select = pool.getAvailableAccount
    let selections = 0, fetches = 0
    pool.getAvailableAccount = async (...args) => {
      const selected = await select(...args)
      selections++
      if (stage === 'select' && selected?.entry.id === 'account-1') controller.abort()
      return stage === 'select' ? { ...selected, credential: { ...credential, access_token: '' } } : selected
    }
    if (stage === 'resolve') pool.resolveCredentialForAccount = async id => {
      controller.abort()
      return id === 'account-0' ? null : credential
    }
    const auth = { async refreshAccountCredential() {
      if (stage === 'refresh') { controller.abort(); throw new Error('secret refresh detail') }
    } }
    const provider = createRaccoonWebProvider({ pool, auth, isEnabled: () => true, fetchImpl: async () => { fetches++; return new Response('', { status: 202 }) } })
    const first = stage === 'select' ? { ...credential, access_token: '' } : { ...credential, expires_at: '1' }
    const originalSelect = pool.getAvailableAccount
    pool.getAvailableAccount = async (...args) => {
      const selected = await originalSelect(...args)
      return selected?.entry.id === 'account-0' ? { ...selected, credential: first } : selected
    }
    await assert.rejects(provider.search({ query: 'hello' }, controller.signal), error => error.code === 'WEB_ABORTED')
    assert.equal(selections, stage === 'select' ? 2 : 1)
    assert.equal(fetches, 0)
  })
})

test('Raccoon provider：续期超时错误不被覆盖成登录失效', async () => {
  const { createRaccoonWebProvider } = await loadBackend()
  const pool = poolFixture([{ ...credential, expires_at: '1' }, credential])
  let fetches = 0
  const auth = { async refreshAccountCredential() { throw Object.assign(new Error('secret timeout detail'), { name: 'TimeoutError' }) } }
  const provider = createRaccoonWebProvider({ pool, auth, isEnabled: () => true, fetchImpl: async () => { fetches++; return new Response('', { status: 202 }) } })
  await assert.rejects(provider.search({ query: 'hello' }), error => {
    assert.equal(error.code, 'WEB_TIMEOUT')
    assert.match(error.message, /超时/)
    assert.doesNotMatch(error.message, /secret timeout detail|登录已失效/)
    return true
  })
  assert.equal(pool.calls.length, 1)
  assert.equal(fetches, 0)
})

test('Raccoon 等待响应头：TimeoutError 信号与普通父取消分别归类', async t => {
  const { createRaccoonWebProvider } = await loadBackend()
  for (const [label, reason, code] of [
    ['timeout', Object.assign(new Error('timeout'), { name: 'TimeoutError' }), 'WEB_TIMEOUT'],
    ['parent abort', new Error('cancelled'), 'WEB_ABORTED'],
  ]) await t.test(label, async () => {
    const controller = new AbortController(), entered = Promise.withResolvers()
    let fetches = 0
    const provider = createRaccoonWebProvider({
      pool: poolFixture(), auth: authFixture, isEnabled: () => true,
      fetchImpl: async (_url, init) => {
        fetches++
        entered.resolve()
        return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))
      },
    })
    const pending = provider.search({ query: 'hello' }, controller.signal)
    await entered.promise
    controller.abort(reason)
    await assert.rejects(pending, error => error.code === code)
    assert.equal(fetches, 1)
  })
})

test('Raccoon provider：异步选号期间关闭开关则停止且不出站', async () => {
  const { createRaccoonWebProvider } = await loadBackend()
  let enabled = true, selections = 0, fetches = 0
  const pool = poolFixture(), select = pool.getAvailableAccount
  pool.getAvailableAccount = async (...args) => { selections++; enabled = false; return select(...args) }
  const provider = createRaccoonWebProvider({
    pool, auth: authFixture, isEnabled: () => enabled,
    fetchImpl: async () => { fetches++; return new Response('', { status: 202 }) },
  })
  await assert.rejects(provider.search({ query: 'hello' }), error => error.code === 'WEB_DISABLED' && /未启用/.test(error.message))
  assert.equal(selections, 1)
  assert.equal(fetches, 0)
})

test('Raccoon provider：前序 MCP 请求期间关闸则不再发送下一请求', async t => {
  const { createRaccoonWebProvider } = await loadBackend()
  for (const [stage, expectedCalls] of [['initialize', 1], ['initialized', 2]]) await t.test(stage, async () => {
    let enabled = true, calls = 0
    const fetchImpl = async () => {
      calls++
      if (calls === 1) {
        if (stage === 'initialize') enabled = false
        return new Response('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n', { headers: { 'mcp-session-id': 'session' } })
      }
      enabled = false
      return new Response('', { status: 202 })
    }
    const provider = createRaccoonWebProvider({ pool: poolFixture(), auth: authFixture, isEnabled: () => enabled, fetchImpl })
    await assert.rejects(provider.search({ query: 'hello' }), error => error.code === 'WEB_DISABLED')
    assert.equal(calls, expectedCalls)
  })
})

test('Qoder providers：编码体、COSY 签名、搜索与抓取解析', async () => {
  const { createQoderWebProviders } = await loadBackend()
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (url.includes('webSearch')) return Response.json({ requestId: 'r', pageItems: [
      { title: 'Qoder', link: 'https://example.com', snippet: 'Search', publishedTime: '2026-12-29' },
    ] })
    return Response.json({ requestId: 'f', results: [{ statusCode: 200, url: 'https://example.com/final', markdown: '# Hello' }] })
  }
  const [search, fetch] = createQoderWebProviders({ pool: poolFixture(), auth: authFixture, isEnabled: () => true, fetchImpl })
  assert.equal(await search.ready(), true)
  assert.equal(await fetch.ready(), true)
  const found = await search.search({ query: 'hello', maxResults: 5 })
  assert.equal(found.sources[0].url, 'https://example.com')
  assert.match(calls[0].url, /\/algo\/api\/v1\/webSearch\/oneSearch\?Encode=1$/)
  assert.match(calls[0].init.headers.authorization, /^Bearer COSY\./)
  assert.notEqual(calls[0].init.body, JSON.stringify({ payload: JSON.stringify({ query: 'hello', timeRange: 'NoLimit', contents: { mainText: false, markdownText: false, summary: false } }), encodeVersion: '1' }))
  const page = await fetch.fetch({ url: 'https://example.com' })
  assert.equal(page.url, 'https://example.com/final')
  assert.deepEqual(page.body, { kind: 'text', content: '# Hello' })
  assert.equal(page.body.content, '# Hello')
  await assert.rejects(fetch.fetch({ url: 'http://127.0.0.1/' }), /公网/)
})

test('Qoder providers：超过 maxResults 且存在额外唯一 URL 时返回真实 truncated', async () => {
  const { createQoderWebProviders } = await loadBackend()
  const [search] = createQoderWebProviders({
    pool: poolFixture(), auth: authFixture, isEnabled: () => true,
    fetchImpl: async () => Response.json({ pageItems: [
      { url: 'https://a.example' },
      { url: 'https://a.example', title: 'duplicate' },
      { url: 'https://b.example' },
      { url: 'https://c.example' },
    ] }),
  })
  const result = await search.search({ query: 'hello', maxResults: 2 })
  assert.equal(result.sources.length, 2)
  assert.deepEqual(result.sources.map(source => source.url), ['https://a.example', 'https://b.example'])
  assert.equal(result.truncated, true)
})

test('Qoder fetch：finalUrl 优先于 url，markdown/text 为 text，html/rawHtml 为 html', async () => {
  const { createQoderWebProviders } = await loadBackend()
  const cases = [
    { row: { finalUrl: 'https://example.com/final', url: 'https://example.com/original', markdown: '# Markdown' }, url: 'https://example.com/final', kind: 'text', content: '# Markdown' },
    { row: { url: 'https://example.com/fallback', text: 'Plain text' }, url: 'https://example.com/fallback', kind: 'text', content: 'Plain text' },
    { row: { html: '', rawHtml: '<h1>ok</h1>' }, url: 'https://example.com/', kind: 'html', content: '<h1>ok</h1>' },
    { row: { html: '<p>HTML</p>' }, url: 'https://example.com/', kind: 'html', content: '<p>HTML</p>' },
    { row: { rawHtml: '<p>Raw HTML</p>' }, url: 'https://example.com/', kind: 'html', content: '<p>Raw HTML</p>' },
    { row: { statusCode: 404, markdown: '' }, url: 'https://example.com/', kind: 'text', content: '' },
  ]
  let index = 0
  const [, fetch] = createQoderWebProviders({
    pool: poolFixture(), auth: authFixture, isEnabled: () => true,
    fetchImpl: async () => Response.json({ results: [{ statusCode: 200, ...(cases[index++]?.row ?? {}) }] }),
  })
  for (const expected of cases) {
    const page = await fetch.fetch({ url: 'https://example.com' })
    assert.equal(page.url, expected.url)
    assert.deepEqual(page.body, { kind: expected.kind, content: expected.content })
    assert.equal(page.truncated, false)
  }
  await assert.rejects(fetch.fetch({ url: 'https://example.com' }), /未返回可读取正文/, '2xx 空正文仍失败')
})

test('公开投影：网页提供方选项与测试结果不携带凭据或上游正文', () => {
  const status = publicAutomationStatus({
    config: { webSearch: true, webFetch: false },
    webProviderOptions: { search: [{ id: 'fixture', title: { zh: '示例', en: 'Fixture' } }], fetch: [] },
    webSelection: { search: 'fixture', fetch: '' },
    webProviders: [{ provider: 'raccoon', capability: 'search', id: 'unified-router-raccoon-search', title: 'Raccoon', registered: true }],
  })
  assert.deepEqual(status.webProviderOptions.search, [{ id: 'fixture', title: '示例' }])
  assert.equal(status.webSelection.search, 'fixture')
  assert.equal(status.webProviders[0].provider, 'raccoon')
  assert.deepEqual(publicResult('extensions.test', { provider: 'raccoon', capability: 'search', ok: true, count: 2, secret: 'x' }),
    { provider: 'raccoon', capability: 'search', ok: true, count: 2 })
})

test('网页开关持久化：默认关、能力校验、渠道覆盖与读取失败 fail-closed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'web-settings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'automation.json')
  const settings = createAutomationSettings({ file, allowedProviders: ['raccoon', 'qodercn', 'workbuddy', 'agnes'] })
  assert.equal(settings.isWebSearchEnabled(), false)
  assert.equal(settings.isWebFetchEnabled(), false)
  await settings.update({ webSearch: true, webFetch: true })
  await settings.update({ provider: 'qodercn', webFetch: false })
  assert.equal(settings.isWebSearchEnabled('qodercn'), true)
  assert.equal(settings.isWebFetchEnabled('qodercn'), false)
  await assert.rejects(settings.update({ provider: 'agnes', webSearch: true }), /不支持此网页能力/)
  await writeFile(file, JSON.stringify({ version: 1, webSearch: 'yes' }))
  const broken = createAutomationSettings({ file, allowedProviders: ['raccoon'] })
  assert.equal(broken.snapshot().readError, true)
  assert.equal(broken.isWebSearchEnabled(), false)
  assert.equal(broken.isWebFetchEnabled(), false)
})

test('网页提供方：直接调用 search/fetch 也受开关约束，且不泄露上游错误', async () => {
  const workbuddy = createWorkBuddyWebProvider({
    isEnabled: () => false,
    hasReadyAccount: async () => true,
    search: async () => { throw new Error('must not search') },
  })
  assert.equal(workbuddy.available(), false)
  await assert.rejects(workbuddy.search({ query: 'hello' }), /未启用/)

  const { createRaccoonWebProvider, createQoderWebProviders } = await loadBackend()
  const raccoonOff = createRaccoonWebProvider({ pool: poolFixture(), auth: authFixture, isEnabled: () => false, fetchImpl: async () => { throw new Error('must not fetch') } })
  assert.equal(raccoonOff.available(), false)
  await assert.rejects(raccoonOff.search({ query: 'hello' }), /未启用/)
  const raccoonErr = createRaccoonWebProvider({
    pool: poolFixture(),
    auth: authFixture,
    isEnabled: () => true,
    fetchImpl: async () => Response.json({ jsonrpc: '2.0', error: { message: 'secret-upstream-detail' } }, { status: 403 }),
  })
  await assert.rejects(raccoonErr.search({ query: 'hello' }), error => {
    assert.doesNotMatch(error.message, /secret-upstream-detail/)
    assert.match(error.message, /登录已失效/)
    return true
  })

  const [qoderSearchOff, qoderFetchOff] = createQoderWebProviders({ pool: poolFixture(), auth: authFixture, isEnabled: () => false, fetchImpl: async () => { throw new Error('must not fetch') } })
  assert.equal(qoderSearchOff.available(), false)
  assert.equal(qoderFetchOff.available(), false)
  await assert.rejects(qoderSearchOff.search({ query: 'hello' }), /未启用/)
  await assert.rejects(qoderFetchOff.fetch({ url: 'https://example.com' }), /未启用/)
  const [qoderSearchErr] = createQoderWebProviders({
    pool: poolFixture(),
    auth: authFixture,
    isEnabled: () => true,
    fetchImpl: async () => Response.json({ errorCode: 4001, message: 'secret-qoder-detail' }),
  })
  await assert.rejects(qoderSearchErr.search({ query: 'hello' }), error => {
    assert.doesNotMatch(error.message, /secret-qoder-detail/)
    assert.match(error.message, /拒绝了请求/)
    return true
  })
})

test('WorkBuddy searchWeb：异步读取账号期间关闭网页搜索则不出站', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-web-gate-accounts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ref = `${WORKBUDDY_ACCOUNT_REF_PREFIX}ABCDEF`
  const store = new Map([
    [WORKBUDDY_ACCOUNTS_REF, JSON.stringify([{ id: 'workbuddy-abcdef12', credentialRef: ref, name: 'wb', uid: 'u', createdAt: 1 }])],
    [ref, JSON.stringify({ access: 'token', accountId: 'wb', uid: 'u' })],
  ])
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let enabled = true, builds = 0
  const ctx = {
    credentials: { async resolve(key) {
      if (key === WORKBUDDY_ACCOUNTS_REF) { entered.resolve(); await release.promise }
      return store.has(key) ? { value: store.get(key) } : null
    } },
    llm: { registerAdapter() { return () => {} } },
  }
  const manager = createWorkBuddyManager(ctx, { stateFile: join(dir, 'state.json') }, {
    plugin: () => { builds++; throw new Error('must not build transport') },
  })
  try {
    const request = manager.searchWeb('hello', 5, undefined, () => enabled)
    await entered.promise
    enabled = false
    release.resolve()
    await assert.rejects(request, error => error.code === 'WEB_DISABLED' && /未启用/.test(error.message))
    assert.equal(builds, 0, '关闸后不得加载账号 transport')
  } finally { release.resolve(); manager.dispose() }
})

test('WorkBuddy searchWeb：异步加载 transport 期间关闭网页搜索则不出站', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-web-gate-transport-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ref = `${WORKBUDDY_ACCOUNT_REF_PREFIX}ABCDEF`
  const store = new Map([
    [WORKBUDDY_ACCOUNTS_REF, JSON.stringify([{ id: 'workbuddy-abcdef12', credentialRef: ref, name: 'wb', uid: 'u', createdAt: 1 }])],
    [ref, JSON.stringify({ access: 'token', accountId: 'wb', uid: 'u' })],
  ])
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let enabled = true, fetches = 0
  const ctx = {
    credentials: { async resolve(key) { return store.has(key) ? { value: store.get(key) } : null } },
    llm: { registerAdapter() { return () => {} } },
  }
  const manager = createWorkBuddyManager(ctx, { stateFile: join(dir, 'state.json') }, {
    plugin: () => ({ auth: { async loader() {
      entered.resolve(); await release.promise
      return { fetch: async () => { fetches++; return Response.json({ code: 0, results: [] }) } }
    } } }),
  })
  try {
    const request = manager.searchWeb('hello', 5, undefined, () => enabled)
    await entered.promise
    enabled = false
    release.resolve()
    await assert.rejects(request, error => error.code === 'WEB_DISABLED' && /未启用/.test(error.message))
    assert.equal(fetches, 0, '关闸后不得发出搜索请求')
  } finally { release.resolve(); manager.dispose() }
})

test('WorkBuddy searchWeb：流式超大响应在上限处取消并抛出安全错误', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-web-size-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const auth = { access: 'tok', accountId: 'wb', uid: 'u' }
  const ref = 'UNIFIED_ROUTER_WORKBUDDY_ACCOUNT_AB12CD'
  const store = new Map([
    ['UNIFIED_ROUTER_WORKBUDDY_ACCOUNTS', JSON.stringify([{ id: 'workbuddy-12345678', credentialRef: ref, name: 'wb', uid: 'u', createdAt: 1 }])],
    [ref, JSON.stringify(auth)],
  ])
  const ctx = {
    credentials: {
      async resolve(key) { return store.has(key) ? { value: store.get(key) } : null },
      async set(key, value) { store.set(key, value) },
      async delete(key) { store.delete(key) },
    },
    llm: { registerAdapter() { return () => {} } },
  }
  const manager = createWorkBuddyManager(ctx, {
    stateFile: join(dir, 'state.json'),
    modelSettingsFile: join(dir, 'models.json'),
    catalogFile: join(dir, 'catalog.json'),
  }, {
    plugin: () => ({
      auth: {
        loader: async () => ({
          fetch: async () => new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(600 * 1024))
              controller.enqueue(new Uint8Array(600 * 1024))
              controller.close()
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } }),
        }),
      },
    }),
  })
  try {
    await assert.rejects(manager.searchWeb('hello', 3), /大小上限/)
  } finally { manager.dispose() }
})
