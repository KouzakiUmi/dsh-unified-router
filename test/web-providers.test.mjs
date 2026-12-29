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
import { createWorkBuddyManager } from '../lib/workbuddy.js'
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
  return {
    async getAvailableAccount() { return { entry: { id: 'account', credentialRef: 'REF' }, credential: value } },
    async resolveCredentialForAccount() { return value },
    async hasLoggedInAccount() { return true },
    listAccountsByProvider() { return [{ id: 'account', credentialRef: 'REF', enabled: true }] },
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
  const sources = parseWorkBuddySearch({ code: 0, results: [
    { title: 'A', url: 'https://a.example', snippet: 'a' },
    { title: 'A2', url: 'https://a.example', snippet: 'duplicate' },
    { title: 'B', url: 'https://b.example', snippet: 'b' },
  ] }, 1)
  assert.deepEqual(sources, [{ url: 'https://a.example', title: 'A', snippet: 'a' }])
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
  assert.equal(result.sources[0].url, 'https://example.com')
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
    ] } })
    return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text }] } })}\n\n`, { headers: { 'mcp-session-id': 'session' } })
  }
  const provider = createRaccoonWebProvider({ pool: poolFixture(), auth: authFixture, isEnabled: () => true, fetchImpl })
  assert.equal(await provider.ready(), true)
  const result = await provider.search({ query: 'hello', maxResults: 5 })
  assert.equal(call, 3)
  assert.deepEqual(result.sources, [{ url: 'https://example.com', title: 'Example', snippet: 'A page' }])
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
  assert.equal(page.body.content, '# Hello')
  await assert.rejects(fetch.fetch({ url: 'http://127.0.0.1/' }), /公网/)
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
  await assert.rejects(workbuddy.search({ query: 'hello' }), /未启用/)

  const { createRaccoonWebProvider, createQoderWebProviders } = await loadBackend()
  const raccoonOff = createRaccoonWebProvider({ pool: poolFixture(), auth: authFixture, isEnabled: () => false, fetchImpl: async () => { throw new Error('must not fetch') } })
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
