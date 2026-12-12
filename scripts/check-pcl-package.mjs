import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const provider = 'phanthy-pcl-test'

export async function withPclPackage(dshRoot, packageRoot, run) {
  if (!dshRoot || !packageRoot) throw new Error('请依次提供 DSH 依赖目录与离线测试包解压后的 package 目录')
  const manifest = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8'))
  assert.equal(manifest.name, 'dsh-unified-router')
  assert.equal(manifest.private, true)
  assert.match(manifest.version, /-pcl\.test\.\d+$/)
  const home = await mkdtemp(join(tmpdir(), 'pcl-dsh-host-'))
  const originalHome = process.env.DSH_HOME
  const originalFetch = globalThis.fetch
  const originalConnect = Socket.prototype.connect
  const parentURL = pathToFileURL(resolve(dshRoot, 'package.json')).href
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (/^@(deepseek-ai|earendil-works)\//.test(specifier)) return next(specifier, { ...context, parentURL })
      return next(specifier, context)
    },
  })
  const attempts = []
  const block = operation => () => {
    attempts.push(operation)
    throw new Error('离线测试不允许访问外部资源')
  }
  globalThis.fetch = block('fetch')
  Socket.prototype.connect = block('connect')
  process.env.DSH_HOME = home
  const stops = []
  const credentials = new Map()
  const routes = new Map()
  let adapter
  try {
    const { apply } = await import(pathToFileURL(resolve(packageRoot, 'lib/web-host.js')))
    const ctx = {
      connection: {
        createPeer() { return { dispose() {} } },
        createSharedFetchHandler() {
          return {
            async fetch(request) {
              const { rpcId } = await request.json()
              return Response.json({ type: 'server-response', rpcId, result: { ok: true, value: { accounts: [], models: [], providers: [] } } })
            },
          }
        },
        fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
      },
      credentials: {
        async resolve(ref) { return { value: credentials.get(ref) } },
        async set(ref, value) { credentials.set(ref, value) },
        async unset(ref) { credentials.delete(ref) },
      },
      llm: {
        registerAdapter(ids, instance) {
          assert.deepEqual(ids, [provider])
          adapter = instance
          return () => { if (instance === adapter) adapter = null }
        },
      },
      get: key => ctx[key],
      inject(deps, invoke) { if (deps.every(key => ctx[key])) invoke(ctx) },
      effect(start) { stops.push(start()) },
      on() { return () => {} },
    }
    apply(ctx, { backend: 'shared' }, {
      providerSwitchMigration: false, autoCollect: true, managedProviderIds: [provider],
      createApiKeyManager: () => ({ collectSnapshot: async () => ({}), call: async () => ({}), dispose() {} }),
      snapshotFile: join(home, 'settings.json'),
    })
    const route = routes.get('/api/unified-router')
    assert.ok(route)
    async function rpc(method, payload = {}) {
      const request = new Request('http://dsh.internal/api/unified-router', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'test-pcl', method: 'unified-router', payload: { method, payload } }),
      })
      const response = await route.fetch(request)
      const { result } = await response.json()
      assert.doesNotMatch(JSON.stringify(result), /credentialRef|accessToken|refreshToken|modelCacheScope|"offline:|code_verifier/)
      return result
    }
    const call = async (method, payload = {}) => {
      const result = await rpc('managed.' + method, { provider, ...payload })
      assert.equal(result.ok, true, method + ' ' + JSON.stringify(result.error))
      return result.value
    }
    await run({ rpc, call, provider, packageRoot, get adapter() { return adapter } })
    assert.deepEqual(attempts, [])
    console.log(manifest.version, '离线宿主检查通过，网络调用 0')
  } finally {
    for (const dispose of stops.reverse()) dispose?.()
    hooks.deregister()
    globalThis.fetch = originalFetch
    Socket.prototype.connect = originalConnect
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
    assert.equal(dirname(resolve(home)), resolve(tmpdir()))
    await rm(home, { recursive: true, force: true, maxRetries: 4 })
  }
}

async function verify(host) {
  const { call, provider } = host
  assert.equal((await call('snapshot')).accounts.length, 0)
  const account = await call('login')
  assert.ok(account.signedIn)
  const first = await call('snapshot')
  assert.equal(first.accounts.length, 1)
  assert.equal(first.accounts[0].balance, null)
  assert.equal(first.enabled, false)
  assert.equal((await call('models')).models.length, 0)
  const activation = await call('setEnabled', { enabled: true })
  assert.equal(activation.registered, true)
  const catalog = await call('models')
  assert.equal(catalog.models.length, 3)
  const quotaRefresh = await host.rpc('settings.refresh', { provider, wait: true })
  assert.equal(quotaRefresh.ok, true)
  assert.equal((await call('snapshot', { snapshot: true })).accounts[0].balance, 12)
  const refreshed = await call('snapshot', { live: true })
  assert.equal(refreshed.accounts[0].balance, 12)
  assert.equal(refreshed.accounts[0].windows[0].amount, 10)
  const cached = await call('snapshot', { snapshot: true })
  assert.equal(cached.accounts[0].balance, 12)
  for (const { id } of catalog.models) {
    const prepared = await host.adapter.prepareCall(provider, id)
    const stream = prepared.stream({
      provider, model: id, messages: [{ role: 'user', content: [{ type: 'text', text: '离线验收' }] }],
      maxTokens: 512, signal: AbortSignal.timeout(5000),
    })
    const events = []
    for await (const event of stream) events.push(event)
    const reply = events.filter(event => event.type === 'text-delta').map(event => event.text).join('')
    assert.match(reply, /离线测试.*未连接上游/)
    assert.equal(events.at(-1)?.reason?.kind, 'stop')
    console.log(id, reply)
  }
  const bound = await call('login')
  assert.equal(bound.id, account.id)
  const second = await call('snapshot')
  assert.equal(second.accounts.length, 1)
  assert.equal(second.accounts[0].balance, null)
  assert.equal((await call('models')).models.length, 0)
  await call('refreshModels')
  assert.ok(host.adapter)
  await call('logout', { accountId: second.accounts[0].id })
  assert.equal((await call('snapshot')).accounts.length, 0)
  assert.equal((await call('models')).models.length, 0)
  assert.ok(!host.adapter)
}

if (import.meta.main) await withPclPackage(process.argv[2], process.argv[3], verify)
