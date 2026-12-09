import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/web-host.js'

// 走宿主注册的真实 RPC，工厂/账号/快照和状态目录全部隔离，无需实际渠道。
async function fixture(t, factory) {
  const dir = await mkdtemp(join(tmpdir(), 'router-lazy-unload-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  const cleanups = []
  let route
  const host = {
    inject(deps, fn) { if (deps.includes('connection')) fn(this) },
    effect(fn) { cleanups.push(fn()) }, credentials: {}, llm: {},
    connection: {
      createPeer: () => ({ dispose() {} }), createSharedFetchHandler: () => ({}),
      fetch: { register(value) { route = value; return () => {} } },
    },
  }
  try {
    apply(host, { backend: 'shared' }, {
      snapshotFile: join(dir, 'settings.json'), autoCollect: false, providerSwitchMigration: false,
      managedProviderIds: ['codearts'], managedProviders: { codearts: { id: 'codearts' } }, createManagedManager: factory,
      apiKeyProviders: { agnes: { id: 'agnes' } }, createApiKeyManager: factory,
    })
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
  const dispose = () => { for (const stop of cleanups.splice(0).reverse()) stop?.() }
  t.after(dispose)
  async function call(method, provider) {
    const response = await route.fetch(new Request('http://dsh.internal/api/unified-router', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method: 'unified-router', payload: { method, payload: { provider } } }),
    }))
    return (await response.json()).result
  }
  return { dispose, call }
}

const settle = () => new Promise(resolve => setImmediate(resolve))
for (const [method, provider] of [['apikey.snapshot', 'agnes'], ['managed.snapshot', 'codearts']]) {
  test(`${provider} 已就绪管理器在卸载后也只释放一次`, async t => {
    let disposed = 0
    const { call, dispose } = await fixture(t, () => ({
      collectSnapshot: () => ({ provider }), dispose() { disposed++ },
    }))
    assert.equal((await call(method, provider)).ok, true)
    dispose()
    await settle() // 不能只在同步释放的当下断言，另一个 then 回调可能尚未执行。
    assert.equal(disposed, 1)
  })

  test(`${provider} 首次装配遇卸载：无游离拒绝、晚到的实例只释放一次`, async t => {
    for (const succeeds of [true, false]) {
      const started = Promise.withResolvers(), ready = Promise.withResolvers()
      let disposed = 0, collected = 0
      const { call, dispose } = await fixture(t, () => { started.resolve(); return ready.promise })
      const pending = call(method, provider)
      await started.promise
      dispose()
      if (succeeds) ready.resolve({ collectSnapshot() { collected++; return {} }, dispose() { disposed++ } })
      else ready.reject(new Error('PRIVATE_FACTORY_FAILURE'))
      const result = await pending
      assert.equal(result.ok, false)
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FACTORY_FAILURE/)
      await settle() // node:test 会把此处发生的 unhandledRejection 记为失败。
      assert.equal(disposed, succeeds ? 1 : 0)
      assert.equal(collected, 0)
    }
  })
}
