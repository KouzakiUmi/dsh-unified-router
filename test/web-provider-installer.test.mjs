import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { webError } from '../lib/web-provider-utils.js'

const harnessErrorStub = `data:text/javascript,${encodeURIComponent(`
  export class HarnessError extends Error {
    constructor(message, code, options) {
      super(message, options)
      this.code = code
      this.name = new.target.name
    }
  }
`)}`
const missingExportStub = `data:text/javascript,${encodeURIComponent('export const unrelated = true')}`
const { HarnessError } = await import(harnessErrorStub)

let resolveLlm = () => ({ url: harnessErrorStub, shortCircuit: true })
let importAttempts = 0
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-llm') {
      importAttempts++
      return resolveLlm(specifier, context, next)
    }
    return next(specifier, context)
  },
})
test.after(() => hooks.deregister())

async function loadInstaller(id) {
  return import(`../lib/web-provider-installer.js?test=${id}`)
}

function webService() {
  const registered = { search: [], fetch: [] }
  const disposed = []
  return {
    registered,
    disposed,
    registerSearchProvider(provider) {
      registered.search.push(provider)
      return () => disposed.push(provider.id)
    },
    registerFetchProvider(provider) {
      registered.fetch.push(provider)
      return () => disposed.push(provider.id)
    },
  }
}

test('网页提供方安装器：WebError 桥接为 HarnessError 并保留结构化字段', async t => {
  const { createWebProviderInstaller } = await loadInstaller('bridge')
  const installer = createWebProviderInstaller()
  const service = webService()
  const cause = new Error('root cause')
  const errors = [
    webError('搜索失败。', 'WEB_UPSTREAM_ERROR', cause),
    webError('请求过于频繁。', 'WEB_RATE_LIMITED'),
  ]
  let index = 0
  const provider = {
    id: 'fixture-search',
    title: 'Fixture Search',
    description: { zh: '示例', en: 'Fixture' },
    available: () => true,
    ready: async () => true,
    async search() { throw errors[index++] },
  }
  t.after(() => installer.dispose())
  installer.add([{ channelId: 'fixture', capability: 'search', provider }])
  const detach = installer.attach(service)
  t.after(() => detach())

  assert.equal(service.registered.search[0], provider)
  const attempts = importAttempts
  for (const original of errors) {
    await assert.rejects(provider.search(), error => {
      assert.ok(error instanceof HarnessError)
      assert.equal(error.name, 'WebError')
      assert.equal(error.message, original.message)
      assert.equal(error.code, original.code)
      assert.equal(error.cause, original.cause)
      assert.notEqual(error, original)
      return true
    })
  }
  assert.equal(importAttempts, attempts + 1, 'HarnessError 模块只懒加载一次')
})

test('网页提供方安装器：非 WebError 原样抛出且不加载宿主错误类', async t => {
  const { createWebProviderInstaller } = await loadInstaller('plain-error')
  const installer = createWebProviderInstaller()
  const service = webService()
  const original = new Error('plain failure')
  const provider = {
    id: 'fixture-search',
    available: () => true,
    search() { throw original },
  }
  t.after(() => installer.dispose())
  installer.add([{ channelId: 'fixture', capability: 'search', provider }])
  const detach = installer.attach(service)
  t.after(() => detach())

  const attempts = importAttempts
  assert.throws(() => provider.search(), error => error === original)
  assert.equal(importAttempts, attempts, '非 WebError 不触发动态导入')
})

test('网页提供方安装器：保留提供方字段与同步方法，注册/卸载正常', async t => {
  const { createWebProviderInstaller } = await loadInstaller('fields')
  const installer = createWebProviderInstaller()
  const service = webService()
  const result = { sources: [{ url: 'https://example.com/' }], truncated: false }
  const provider = {
    id: 'fixture-fetch',
    title: 'Fixture Fetch',
    description: { zh: '示例抓取', en: 'Fixture fetch' },
    available: () => true,
    ready: () => true,
    fetch: () => result,
    extra: { preserved: true },
  }
  t.after(() => installer.dispose())
  installer.add([{ channelId: 'fixture', capability: 'fetch', provider }])
  assert.equal(installer.isRegistered('fixture', 'fetch'), false)
  const detach = installer.attach(service)
  assert.equal(installer.isRegistered('fixture', 'fetch'), true)
  assert.equal(service.registered.fetch[0], provider)
  assert.equal(provider.id, 'fixture-fetch')
  assert.equal(provider.title, 'Fixture Fetch')
  assert.deepEqual(provider.description, { zh: '示例抓取', en: 'Fixture fetch' })
  assert.deepEqual(provider.extra, { preserved: true })
  assert.equal(provider.available(), true)
  assert.equal(provider.ready(), true)
  assert.equal(provider.fetch(), result, '同步方法仍同步返回原值')

  const wrappedFetch = provider.fetch
  detach()
  assert.equal(installer.isRegistered('fixture', 'fetch'), false)
  assert.deepEqual(service.disposed, ['fixture-fetch'])
  const detachAgain = installer.attach(service)
  t.after(() => detachAgain())
  assert.equal(service.registered.fetch[1], provider)
  assert.equal(provider.fetch, wrappedFetch, '重新挂载不重复包装')
  assert.equal(provider.fetch(), result)
})

test('网页提供方安装器：冻结提供方注册转发代理并桥接错误', async t => {
  const { createWebProviderInstaller } = await loadInstaller('frozen-provider')
  const installer = createWebProviderInstaller()
  const service = webService()
  const original = webError('搜索失败。', 'WEB_UPSTREAM_ERROR')
  const provider = Object.freeze({
    id: 'fixture-search',
    title: 'Frozen Search',
    description: { zh: '冻结示例', en: 'Frozen fixture' },
    available: () => true,
    ready: async () => true,
    async search() { throw original },
  })
  const originalSearch = provider.search
  t.after(() => installer.dispose())
  installer.add([{ channelId: 'fixture', capability: 'search', provider }])
  const detach = installer.attach(service)
  t.after(() => detach())

  const registered = service.registered.search[0]
  assert.notEqual(registered, provider, '不可扩展对象注册包装副本')
  assert.equal(provider.search, originalSearch, '原冻结对象不被修改')
  assert.equal(registered.id, provider.id)
  assert.equal(registered.title, provider.title)
  assert.deepEqual(registered.description, provider.description)
  assert.equal(registered.available(), true)
  assert.equal(await registered.ready(), true)
  await assert.rejects(registered.search(), error => {
    assert.ok(error instanceof HarnessError)
    assert.equal(error.name, 'WebError')
    assert.equal(error.code, original.code)
    assert.equal(error.message, original.message)
    return true
  })
})

test('网页提供方安装器：冻结普通对象通过代理实时读取动态 getter', async t => {
  const { createWebProviderInstaller } = await loadInstaller('frozen-getter')
  const installer = createWebProviderInstaller()
  const service = webService()
  const state = { title: 'Before', enabled: true }
  const provider = Object.freeze({
    id: 'fixture-search',
    get title() { return state.title },
    get description() { return { zh: state.title, en: 'Dynamic fixture' } },
    available() { return state.enabled },
    ready: () => true,
    search: () => ({ sources: [], truncated: false }),
  })
  t.after(() => installer.dispose())
  installer.add([{ channelId: 'fixture', capability: 'search', provider }])
  const detach = installer.attach(service)
  t.after(() => detach())

  const registered = service.registered.search[0]
  assert.equal(registered.title, 'Before')
  assert.deepEqual(registered.description, { zh: 'Before', en: 'Dynamic fixture' })
  state.title = 'After'
  state.enabled = false
  assert.equal(registered.title, 'After', 'getter 每次读取都访问原对象')
  assert.deepEqual(registered.description, { zh: 'After', en: 'Dynamic fixture' })
  assert.equal(registered.available(), false)
})

test('网页提供方安装器：冻结类实例保留原型、私有字段与方法接收者', async t => {
  const { createWebProviderInstaller } = await loadInstaller('frozen-class')
  class FixtureProvider {
    #calls = 0
    #error = null
    constructor() { Object.freeze(this) }
    get id() { return 'fixture-search' }
    get title() { return 'Class Search' }
    available() { return true }
    ready() { return true }
    search() {
      this.#calls++
      if (this.#error) throw this.#error
      return { sources: [], truncated: false }
    }
    fail(error) { this.#error = error }
    get calls() { return this.#calls }
  }
  const installer = createWebProviderInstaller()
  const service = webService()
  const provider = new FixtureProvider()
  const original = webError('类实例搜索失败。', 'WEB_UPSTREAM_ERROR')
  t.after(() => installer.dispose())
  installer.add([{ channelId: 'fixture', capability: 'search', provider }])
  const detach = installer.attach(service)
  t.after(() => detach())

  const registered = service.registered.search[0]
  assert.notEqual(registered, provider)
  assert.ok(registered instanceof FixtureProvider, '代理保留原对象原型')
  assert.equal(registered.id, 'fixture-search')
  assert.equal(registered.title, 'Class Search')
  assert.equal(registered.available(), true)
  assert.equal(registered.ready(), true)
  assert.deepEqual(registered.search(), { sources: [], truncated: false })
  provider.fail(original)
  await assert.rejects(registered.search(), error => {
    assert.ok(error instanceof HarnessError)
    assert.equal(error.name, 'WebError')
    assert.equal(error.code, original.code)
    assert.equal(error.message, original.message)
    return true
  })
  assert.equal(provider.calls, 2, '包装方法以原类实例为接收者执行')
})

test('网页提供方安装器：同一提供方跨 installer 登记不重复包装', async t => {
  const { createWebProviderInstaller } = await loadInstaller('shared-provider')
  const first = createWebProviderInstaller()
  const firstService = webService()
  let calls = 0
  const result = { sources: [], truncated: false }
  const provider = {
    id: 'fixture-search',
    available: () => true,
    search() { calls++; return result },
  }
  t.after(() => first.dispose())
  first.add([{ channelId: 'fixture', capability: 'search', provider }])
  const detachFirst = first.attach(firstService)
  const wrappedSearch = provider.search

  const second = createWebProviderInstaller()
  const secondService = webService()
  t.after(() => second.dispose())
  second.add([{ channelId: 'fixture', capability: 'search', provider }])
  const detachSecond = second.attach(secondService)
  t.after(() => detachFirst())
  t.after(() => detachSecond())

  assert.equal(firstService.registered.search[0], provider)
  assert.equal(secondService.registered.search[0], provider)
  assert.equal(provider.search, wrappedSearch, '第二个 installer 复用已包装方法')
  assert.equal(firstService.registered.search[0].search(), result)
  assert.equal(secondService.registered.search[0].search(), result)
  assert.equal(calls, 2, '每次调用只进入原方法一次')
})

test('网页提供方安装器：HarnessError 缺失或加载失败时回退原 WebError', async t => {
  await t.test('导出缺失', async t => {
    resolveLlm = () => ({ url: missingExportStub, shortCircuit: true })
    const { createWebProviderInstaller } = await loadInstaller('missing-export')
    const installer = createWebProviderInstaller()
    const service = webService()
    const original = webError('搜索失败。', 'WEB_UPSTREAM_ERROR')
    const provider = { id: 'fixture-search', available: () => true, async search() { throw original } }
    t.after(() => installer.dispose())
    installer.add([{ channelId: 'fixture', capability: 'search', provider }])
    const detach = installer.attach(service)
    t.after(() => detach())
    await assert.rejects(provider.search(), error => error === original)
  })

  await t.test('动态导入失败', async t => {
    resolveLlm = () => { throw new Error('module unavailable') }
    const { createWebProviderInstaller } = await loadInstaller('import-failure')
    const installer = createWebProviderInstaller()
    const service = webService()
    const original = webError('抓取失败。', 'WEB_PROVIDER_ERROR')
    const provider = { id: 'fixture-fetch', available: () => true, async fetch() { throw original } }
    t.after(() => installer.dispose())
    installer.add([{ channelId: 'fixture', capability: 'fetch', provider }])
    const detach = installer.attach(service)
    t.after(() => detach())
    await assert.rejects(provider.fetch(), error => error === original)
  })
})
