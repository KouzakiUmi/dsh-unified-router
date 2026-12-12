import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { createManagedAdapter } from '../lib/managed-llm.js'
import { channelSpec, isRegisteredChannel } from '../lib/channel-specs.js'
import { managedProvider } from '../lib/managed-providers/index.js'
import { createPclSpec } from '../lib/managed-providers/pcl.js'
import { createPclSimulator, pclTestOrigin } from '../lib/managed-providers/pcl-offline.js'
import { createSettingsSnapshots } from '../lib/settings-snapshots.js'
import { settingsResources } from '../lib/settings-providers.js'
import { publicResult } from '../lib/web-host.js'
import { quotaIngestResourceKeys, quotaIngestSourcesToRevoke } from '../lib/quota-ingest.js'

const provider = 'phanthy-pcl-test'
const model = 'pcl-offline-chat'
const accountKey = 'UNIFIED_ROUTER_PHANTHY_PCL_TEST_ACCOUNTS'
const routes = {
  'openai-completions': '/v1/chat/completions',
  'anthropic-messages': '/v1/messages',
  'openai-responses': '/v1/responses',
}
const secrets = /accessToken|refreshToken|modelCacheScope|credentialRef|code_verifier|"offline:|DO_NOT_SHOW/

async function fixture(context, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pcl-offline-'))
  const stored = new Map()
  const events = []
  const reads = []
  const exchanges = []
  const services = createPclSimulator()
  const spec = {
    ...createPclSpec({
      ...services,
      read(part, options) { reads.push(part); return services.read(part, options) },
      exchange(args) { exchanges.push(args.format); return services.exchange(args) },
      observe(event) { events.push(event) },
      ...overrides.services,
    }),
    ...overrides.spec,
  }
  let adapter
  let attempts = 0
  const unexpected = () => { attempts++; throw new Error('离线渠道不应访问网络') }
  context.mock.method(globalThis, 'fetch', unexpected)
  const host = {
    credentials: {
      resolve: async ref => ({ value: stored.get(ref) }),
      set: async (ref, raw) => { stored.set(ref, raw) },
      unset: async ref => { stored.delete(ref) },
    },
    llm: {
      registerAdapter(ids, current) {
        assert.deepEqual(ids, [provider])
        adapter = current
        return () => { if (adapter === current) adapter = null }
      },
    },
  }
  const catalogFile = join(directory, 'catalog.json')
  const options = {
    stateFile: join(directory, 'state.json'), catalogFile, modelSettingsFile: join(directory, 'models.json'),
    fetch: unexpected,
    createAdapter: async parts => overrides.adapter?.(parts) ?? { adapter: parts },
  }
  const open = () => createManagedChannelManager(host, spec, options)
  let manager = open()
  const call = (method, payload = {}, signal) => manager.call('managed.' + method, { provider, ...payload }, signal)
  context.after(async () => {
    manager.dispose()
    await rm(directory, { recursive: true, force: true })
    assert.equal(attempts, 0)
  })
  return {
    events, reads, exchanges, stored, directory, catalogFile, call, spec, host, options,
    get manager() { return manager },
    get adapter() { return adapter },
    reopen() { manager.dispose(); manager = open() },
    async start() {
      const login = await call('login')
      assert.equal((await call('setEnabled', { enabled: true })).registered, true)
      return login
    },
    async prepare(id = model) {
      const row = adapter.rows.find(item => item.id === id)
      const route = await adapter.selectTransport(id, {})
      return async (body = { model: id, messages: [{ role: 'user', content: 'DO_NOT_SHOW' }] }, options = {}) =>
        route.fetch(pclTestOrigin + routes[row.protocol], {
          method: 'POST', body: JSON.stringify(body), ...options,
        }, { row })
    },
  }
}

test('PCL 标准构建不加入正式注册、自动任务或额度推送', () => {
  assert.equal(isRegisteredChannel(provider), false)
  assert.equal(managedProvider(provider), undefined)
  assert.equal(channelSpec(provider).capabilities.requireExplicitModelEnable, true)
  assert.equal(channelSpec(provider).claim, false)
  assert.equal(quotaIngestResourceKeys().some(key => key.startsWith(provider + '/')), false)
  assert.equal(quotaIngestSourcesToRevoke({}).some(source => source.includes(provider)), false)
})

test('PCL 管理器：首次授权、冷启动、热启动与手动更新严格分离', async context => {
  const lab = await fixture(context)
  await writeFile(lab.options.stateFile, '{}')
  lab.reopen()
  const login = await lab.call('login')
  assert.equal(login.enabled, false)
  assert.equal(login.registered, false)
  assert.deepEqual(lab.exchanges, ['form'])
  const first = await lab.call('snapshot')
  assert.equal(first.accounts.length, 1)
  assert.equal(first.accounts[0].balance, null)
  assert.equal(first.accounts[0].updatedAt, null)
  assert.deepEqual((await lab.call('models')).models, [])
  assert.deepEqual(lab.reads, [])
  assert.equal((await lab.call('setEnabled', { enabled: true })).registered, true)
  assert.deepEqual(lab.reads, ['models'])
  assert.equal(lab.adapter.rows.length, 3)
  assert.deepEqual(lab.adapter.rows.map(row => row.maxOutputLength), [32_000, 16_000, 32_000])
  const before = await lab.call('models')
  await lab.manager.invalidate()
  await lab.call('snapshot')
  await lab.call('models')
  await lab.call('setEnabled', { enabled: false })
  assert.equal(lab.adapter, null)
  await lab.call('setEnabled', { enabled: true })
  assert.deepEqual(lab.reads, ['models'])
  lab.reopen()
  assert.equal((await lab.call('snapshot')).registered, true)
  assert.equal((await lab.call('models')).source, 'cached')
  assert.deepEqual(lab.reads, ['models'])
  await lab.call('refreshModels')
  assert.deepEqual(lab.reads, ['models', 'models'])
  assert.doesNotMatch(JSON.stringify([login, before, first]) + await readFile(lab.catalogFile, 'utf8'), secrets)
  for (const name of ['importCredential', 'importLocal', 'checkin', 'routeCheck']) {
    await assert.rejects(lab.call(name, { accountId: login.id }))
  }
})

test('PCL 默认预算取目录和版本上限，保留小窗口的宿主限制', async context => {
  const lab = await fixture(context, { services: {
    async read(part) {
      assert.equal(part, 'models')
      return { models: [
        { id: 'large', context_window: 512_000, max_output_tokens: 96_000 },
        { id: 'standard', context_window: 128_000, max_output_tokens: 24_000 },
        { id: 'small', context_window: 8192 },
        { id: 'unknown' },
      ] }
    },
  } })
  await lab.start()
  assert.deepEqual(lab.adapter.rows.map(row => [row.id, row.output, row.maxOutputLength]), [
    ['large', 96_000, 32_000], ['standard', 24_000, 24_000], ['small', 8192, 2048],
  ])
})

test('PCL 只有显式额度刷新才读三项，快照轮询不续期、不暴露令牌或原始响应', async context => {
  let instant = 1_700_000_000_000
  const lab = await fixture(context, { services: { now: () => instant } })
  await lab.call('login')
  const file = join(lab.directory, 'snapshot.json')
  const resources = settingsResources((method, payload, signal) => lab.manager.call(method, payload, signal),
    publicResult, { managedIds: [provider] })
  const key = provider + '/managed.snapshot'
  const snapshots = createSettingsSnapshots(file, new Map([[key, resources.get(key)]]))
  try {
    instant += 3_600_000
    await snapshots.refresh([key])
    assert.deepEqual(lab.exchanges, ['form'])
    assert.deepEqual(lab.reads, [])
    const result = await snapshots.collectPersisted(key, undefined, { fresh: true })
    assert.equal(result.value.accounts[0].balance, 12)
    assert.equal(result.value.accounts[0].windows[0].used, 50)
    assert.equal(result.value.accounts[0].windows[0].amount, 10)
    assert.deepEqual(lab.exchanges, ['form', 'json'])
    assert.deepEqual(lab.reads.toSorted(), ['balance', 'profile', 'usage'])
    instant += 3_600_000
    await snapshots.refresh([key])
    assert.equal((await snapshots.read(key)).value.accounts[0].updatedAt, instant - 3_600_000)
    assert.equal(lab.reads.length, 3)
    assert.equal(lab.exchanges.length, 2)
    await snapshots.flushed()
    assert.doesNotMatch(await readFile(file, 'utf8'), secrets)
  } finally { snapshots.dispose() }
})

test('PCL 第二个身份被串行写锁拒绝，坏索引不截断也不覆盖', async context => {
  let uid = 'one'
  const original = createPclSpec()
  const lab = await fixture(context, { spec: { async loginWithBrowser(args) {
    return { ...await original.loginWithBrowser(args), uid }
  } } })
  const account = await lab.call('login')
  uid = 'two'
  await assert.rejects(lab.call('login'), /仅支持一个账号/)
  const raw = lab.stored.get(accountKey)
  const [saved] = JSON.parse(raw)
  assert.equal(saved.id, account.id)
  assert.equal(saved.uid, 'one')
  for (const damaged of ['not-json', JSON.stringify([{}]), JSON.stringify([saved, saved])]) {
    lab.stored.set(accountKey, damaged)
    await assert.rejects(lab.call('login'), /索引异常/)
    await assert.rejects(lab.call('snapshot'), /暂不可读/)
    assert.equal(lab.stored.get(accountKey), damaged)
  }
})

test('PCL 两个管理器同时登录不同身份，最多提交一份账号和凭据', async context => {
  const lab = await fixture(context)
  const second = createManagedChannelManager(lab.host, {
    ...lab.spec,
    async loginWithBrowser(args) { return { ...await lab.spec.loginWithBrowser(args), uid: 'other' } },
  }, lab.options)
  try {
    const results = await Promise.allSettled([lab.call('login'), second.call('managed.login', { provider })])
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
    assert.equal(JSON.parse(lab.stored.get(accountKey)).length, 1)
    assert.equal(lab.stored.size, 2)
  } finally { second.dispose() }
})

test('PCL 授权换代使旧目录、已选路由和旧适配器失效；退出清理凭据及本地目录', async context => {
  const lab = await fixture(context)
  const login = await lab.start()
  const previous = lab.adapter
  const oldRequest = await lab.prepare()
  const second = await lab.call('login')
  assert.equal(second.id, login.id)
  assert.equal((await lab.call('models')).models.length, 0)
  assert.equal(lab.adapter, null)
  assert.deepEqual(lab.reads, ['models'])
  await lab.call('refreshModels')
  await assert.rejects(oldRequest())
  await assert.rejects(previous.selectTransport(model, {}))
  await lab.call('logout', { accountId: second.id })
  assert.equal(lab.adapter, null)
  assert.equal(lab.stored.size, 1)
  assert.deepEqual(JSON.parse(lab.stored.get(accountKey)), [])
  await assert.rejects(readFile(lab.catalogFile), { code: 'ENOENT' })
  assert.deepEqual((await lab.call('models')).models, [])
})

test('PCL 空目录保留有效缓存；刷新在途退出不会复活目录或注册', async context => {
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let count = 0
  const simulator = createPclSimulator()
  const lab = await fixture(context, { services: {
    async read(part, options) {
      count++
      if (count === 2) return { models: [] }
      if (count === 3) { entered.resolve(); await resume.promise }
      return simulator.read(part, options)
    },
  } })
  const login = await lab.start()
  const before = await readFile(lab.catalogFile, 'utf8')
  assert.equal((await lab.call('refreshModels')).models.length, 3)
  assert.equal(await readFile(lab.catalogFile, 'utf8'), before)
  const refresh = lab.call('refreshModels')
  await entered.promise
  await lab.call('logout', { accountId: login.id })
  resume.resolve()
  assert.equal((await refresh).models.length, 0)
  assert.equal(lab.adapter, null)
  assert.equal(count, 3)
})

test('PCL 模型停用、账号停用、渠道停用和取消均阻止待发请求', async context => {
  const lab = await fixture(context)
  const login = await lab.start()
  const send = await lab.prepare()
  await lab.call('setModelEnabled', { modelId: model, enabled: false })
  await assert.rejects(send())
  await lab.call('setModelEnabled', { modelId: model, enabled: true })
  const again = await lab.prepare()
  await lab.call('updateAccount', { accountId: login.id, patch: { enabled: false } })
  await assert.rejects(again())
  await lab.call('refreshModels')
  await lab.call('snapshot', { live: true })
  assert.deepEqual(lab.reads, ['models'])
  await lab.call('updateAccount', { accountId: login.id, patch: { enabled: true } })
  await assert.rejects(again())
  const third = await lab.prepare()
  await assert.rejects(third(undefined, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  await lab.call('setEnabled', { enabled: false })
  await assert.rejects(third())
  assert.deepEqual(lab.events, [])
})

test('PCL 观察上限不影响大正文的模型归属检查', async context => {
  const lab = await fixture(context)
  await lab.start()
  const send = await lab.prepare()
  const messages = [{ role: 'user', content: 'x'.repeat(262_144) }]
  await assert.rejects(send({ model: 'wrong', messages }), /模型不匹配/)
  await assert.rejects(send({ messages }), /模型不匹配/)
  assert.deepEqual(lab.events, [])
  const response = await send({ model, messages })
  assert.match(await response.text(), /离线测试/)
  assert.deepEqual(Object.keys(lab.events[0]).sort(), ['requestId', 'type'])
})

test('PCL 三套协议内存流保留正文、关联请求，去掉本地认证', async context => {
  const simulator = createPclSimulator()
  let sends = 0
  const lab = await fixture(context, { services: {
    async infer(packet) {
      sends++
      assert.equal(packet.redirect, 'manual')
      assert.equal(packet.path, routes[packet.protocol])
      assert.equal(packet.method, 'POST')
      assert.equal(packet.device.platform, process.platform)
      for (const key of ['authorization', 'x-api-key', 'host', 'connection', 'content-length']) assert.equal(packet.headers.has(key), false)
      assert.equal(packet.headers.get('content-type'), 'application/json')
      assert.equal(JSON.parse(new TextDecoder().decode(packet.body)).model, packet.model)
      return simulator.infer(packet)
    },
  } })
  await lab.start()
  for (const row of lab.adapter.rows) {
    const send = await lab.prepare(row.id)
    const response = await send(undefined, { headers: {
      'content-type': 'application/json', authorization: 'DO_NOT_SHOW', 'x-api-key': 'DO_NOT_SHOW', connection: 'keep-alive',
    } })
    assert.equal(response.status, 200)
    assert.match(await response.text(), /离线测试/)
  }
  assert.equal(sends, 3)
  assert.deepEqual(lab.events.map(item => item.type), ['query', 'success', 'query', 'success', 'query', 'success'])
  assert.equal(new Set(lab.events.map(item => item.requestId)).size, 3)
  assert.doesNotMatch(JSON.stringify(lab.events), secrets)
})

test('PCL 授权拒绝、权限拒绝和限流分开记录，等待时间只保留合法值', async context => {
  const waiting = [[401, '11'], [403, '12'], [429, '21'], [503, 'invalid-DO_NOT_SHOW']]
  const lab = await fixture(context, { services: {
    async infer() {
      const [status, wait] = waiting.shift()
      return Response.json({ error: 'DO_NOT_SHOW' }, { status, headers: { 'retry-after': wait } })
    },
  } })
  await lab.start()
  for (const [status, kind, delay] of [
    [401, 'upstream_auth_rejected', null], [403, 'upstream_access_denied', null], [429, 'http_error', '21'], [503, 'http_error', null],
  ]) {
    const response = await (await lab.prepare())()
    assert.equal(response.status, status)
    assert.equal(response.headers.get('retry-after'), delay)
    assert.equal(response.headers.get('x-should-retry'), 'false')
    assert.equal(lab.events.at(-1).error_type, kind)
    assert.equal(lab.events.at(-1).retryable, false)
    assert.doesNotMatch(await response.text(), secrets)
  }
  assert.equal(lab.events.length, 8)
  assert.equal(waiting.length, 0)
})

test('PCL PiAI 和宿主重试均关，401/403/429/5xx 与连接失败各只转发一次', async context => {
  let nextStatus
  let attempts = 0
  const lab = await fixture(context, {
    services: {
      async infer() {
        attempts++
        if (!nextStatus) throw new TypeError('DO_NOT_SHOW')
        return new Response('DO_NOT_SHOW', { status: nextStatus })
      },
      observe() { throw new Error('统计失败') },
    },
    adapter: options => createManagedAdapter(options, {
      assemblePiAiAdapter: parts => ({ adapter: parts }),
      openAICompletionsApi: () => ({
        stream(row, _context, options) {
          assert.equal(options.maxRetries, 0)
          return options.fetch(row.baseUrl + '/chat/completions', { method: 'POST', body: JSON.stringify({ model: row.id }) })
        },
      }),
      anthropicMessagesApi: () => ({}), openAIResponsesApi: () => ({}),
    }),
  })
  await lab.start()
  const adapter = lab.adapter
  assert.equal(adapter.retryPolicy.maxRetries, 0)
  for (const status of [401, 403, 500, 503, 0, 429]) {
    nextStatus = status
    const before = attempts
    const response = await adapter.api.stream(adapter.models.find(item => item.id === model), {}, {})
    assert.equal(response.status, status || 502)
    assert.equal(attempts, before + 1)
    assert.equal(response.headers.get('x-should-retry'), 'false')
    assert.doesNotMatch(await response.text(), secrets)
  }
  assert.deepEqual(lab.exchanges, ['form'])
  assert.equal((await adapter.api.stream(adapter.models[0], {}, {})).status, 429)
  assert.equal(attempts, 6)
})
