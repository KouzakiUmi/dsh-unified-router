import test from 'node:test'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, publicResult } from '../lib/web-host.js'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { WORKBUDDY_ACCOUNTS_REF, WORKBUDDY_ACCOUNT_REF_PREFIX, WORKBUDDY_LEGACY_AUTH_REF } from '../lib/workbuddy.js'
import { guardedRpc, PROVIDERS, loginUrl } from '../lib/rpc.js'
import { createSettingsSnapshots, SNAPSHOT_INTERVAL_MS } from '../lib/settings-snapshots.js'
import { createDailyCheckin } from '../lib/daily-checkin.js'
import { settingsCheckinAdapters, settingsResources } from '../lib/settings-providers.js'
import { HOST_INTERNAL_METHODS, KIND_METHODS, channelSpec } from '../lib/channel-specs.js'
import { registerMediaProvider as registerMediaEntry, listMediaProviders } from '../lib/media-registry.js'
import { registerImageProvider, listImageProviders, listUsableImageProviders } from '../lib/image-registry.js'
import { registerSenseNovaTools, registerBailianTools, registerAgnesTools, pickImageProvider } from '../lib/image-tools.js'

function fixture({ autoCollect = false, snapshotFile, balance, testDeps, requestRejection, subUsage, credentials = {}, logger, backend = 'shared', web, settings, tools } = {}) {
  const routes = new Map(); const calls = []; const cleanup = []; let disposed = false
  const account = { id: 'a', provider: 'raccoon', nickname: '测试', enabled: true, credentialRef: 'PRIVATE_REF', token: 'NEVER_DISPLAY', refreshToken: 'PRIVATE_REFRESH' }
  const raw = async (method, payload) => {
    calls.push({ method, payload })
    if (method === 'account.list') return { ok: true, value: { accounts: [account] } }
    if (method === 'account.update') return { ok: true, value: account }
    if (method === 'credits.balances') return balance ? balance(payload) : { ok: true, value: { accounts: [{ accountId: 'a', balance: null, error: 'token=NEVER_DISPLAY' }] } }
    return { ok: false, error: { code: 'upstream', message: 'secret=NEVER_DISPLAY' } }
  }
  const connection = {
    requestRejection,
    createPeer() { return { dispose() { disposed = true } } },
    createSharedFetchHandler(base) { assert.equal(base, '/api'); return { async fetch(request) { const body = await request.json(); return Response.json({ type: 'server-response', rpcId: body.rpcId, result: await raw(body.payload.method, body.payload.payload) }) } } },
    fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
  }
  const streamHooks = []
  const listeners = new Map()
  // 与真实 Cordis 一致：inject 回调收到的是作用域上下文（服务挂在 scope.web / scope.tools 上），
  // 不是服务本身。旧桩在单依赖时直接传服务，掩盖了 extensions-host 取错 web 的缺陷。
  const ctx = { connection, credentials, logger, llm: {}, subUsage, web, settings, tools, get: key => ctx[key], inject(deps, fn) { fn(this) }, effect(fn) { cleanup.push(fn()) },
    on(name, fn) {
      if (name === 'llm/stream') streamHooks.push(fn)
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(fn)
      return () => listeners.get(name)?.delete(fn)
    },
    emit(name, ...args) { for (const fn of listeners.get(name) ?? []) fn(...args) },
  }
  // 迁移默认关掉：本文件的 manager 都是测试替身，迁移会多打一次 setEnabled 污染调用断言。
  // 迁移集成测试会显式打开。
  apply(ctx, { backend }, { providerSwitchMigration: false, autoCollect, snapshotFile, ...testDeps })
  const route = routes.get('/api/unified-router')
  const call = async (method, payload) => { const response = await route.fetch(new Request('http://dsh.internal/api/unified-router', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'test-rpc', method: 'unified-router', payload: { method, payload } }) })); return response.json() }
  return { routes, calls, call, route, streamHooks, emit: ctx.emit, dispose() { for (const stop of cleanup.reverse()) stop?.() }, get disposed() { return disposed } }
}

test('扩展 RPC：网页提供方按开关与凭据动态注册，关闭或无 Key 不可选', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-web-dynamic-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const search = new Map(), fetch = new Map(), mutations = []
  const selection = { search: 'fixture-search', fetch: '' }
  const secretStore = new Map()
  const credentials = {
    async resolve(ref) { return secretStore.has(ref) ? { value: secretStore.get(ref) } : null },
  }
  const info = provider => ({ id: provider.id, title: provider.title, description: provider.description })
  const web = {
    config: {
      searchProvider: { get: () => selection.search || undefined },
      fetchProvider: { get: () => selection.fetch || undefined },
    },
    registerSearchProvider(provider) { search.set(provider.id, provider); return () => search.delete(provider.id) },
    registerFetchProvider(provider) { fetch.set(provider.id, provider); return () => fetch.delete(provider.id) },
    async listProviders() { return { search: [...search.values()].map(info), fetch: [...fetch.values()].map(info) } },
  }
  web.registerSearchProvider({ id: 'fixture-search', title: 'Fixture Search', available: () => true, async search() { return { sources: [], truncated: false } } })
  const settings = {
    async mutate(ns, ops) {
      mutations.push({ ns, ops })
      for (const op of ops) {
        if (op.path[0] === 'searchProvider') selection.search = op.op === 'unset' ? '' : op.value
        if (op.path[0] === 'fetchProvider') selection.fetch = op.op === 'unset' ? '' : op.value
      }
    },
  }
  const host = fixture({ snapshotFile: join(dir, 'settings.json'), credentials, web, settings, testDeps: { automationFile: join(dir, 'automation.json') } })
  try {
    // 默认关闭且无 Key/账号：UR 提供方不得进入 ctx.web 或选择器，也不能被选中。
    const initial = await host.call('automation.status', {})
    assert.equal(initial.result.ok, true)
    assert.equal(search.has('unified-router-stepfun-search'), false)
    assert.equal(fetch.has('unified-router-stepfun-fetch'), false)
    assert.equal(search.has('unified-router-workbuddy-search'), false)
    assert.equal(initial.result.value.webProviderOptions.search.some(row => row.id.startsWith('unified-router-')), false)
    assert.equal(initial.result.value.webProviderOptions.fetch.some(row => row.id.startsWith('unified-router-')), false)
    assert.equal(initial.result.value.webSelection.search, 'fixture-search')
    const rejectedClosed = await host.call('extensions.setWebProvider', { capability: 'search', providerId: 'unified-router-stepfun-search' })
    assert.equal(rejectedClosed.result.ok, false)
    assert.match(rejectedClosed.result.error.message, /未开启或未配置/)

    // 仅开启开关但无 Key：仍不进入 ctx.web / 选择器，但显式测试仍给出缺 Key 诊断。
    await host.call('automation.setConfig', { provider: 'stepfun', webSearch: true, webFetch: true })
    const noKeyStatus = await host.call('automation.status', {})
    assert.equal(search.has('unified-router-stepfun-search'), false)
    assert.equal(fetch.has('unified-router-stepfun-fetch'), false)
    assert.equal(noKeyStatus.result.value.webProviders.find(row => row.provider === 'stepfun' && row.capability === 'search').registered, false)
    assert.equal(noKeyStatus.result.value.webProviders.find(row => row.provider === 'stepfun' && row.capability === 'fetch').registered, false)
    const rejectedNoKey = await host.call('extensions.setWebProvider', { capability: 'fetch', providerId: 'unified-router-stepfun-fetch' })
    assert.equal(rejectedNoKey.result.ok, false)
    const failed = await host.call('extensions.test', { provider: 'stepfun', capability: 'search', query: 'hello' })
    assert.equal(failed.result.ok, true)
    assert.equal(failed.result.value.ok, false)
    assert.match(failed.result.value.message, /API Key/)

    // 补上 Key 并触发凭据更新：search 与 fetch 动态注册并进入选择器。
    secretStore.set('UNIFIED_ROUTER_STEPFUN_API_KEY', 'sk-step-plan')
    host.emit('credentials/reference-updated', 'UNIFIED_ROUTER_STEPFUN_API_KEY')
    const readyStatus = await host.call('automation.status', {})
    assert.ok(search.has('unified-router-stepfun-search'))
    assert.ok(fetch.has('unified-router-stepfun-fetch'))
    assert.ok(readyStatus.result.value.webProviderOptions.search.some(row => row.id === 'unified-router-stepfun-search'))
    assert.ok(readyStatus.result.value.webProviderOptions.fetch.some(row => row.id === 'unified-router-stepfun-fetch'))
    assert.equal(readyStatus.result.value.webProviders.find(row => row.provider === 'stepfun' && row.capability === 'fetch').registered, true)
    assert.equal(readyStatus.result.value.webProviderOptions.search.some(row => row.id === 'unified-router-stepfun-api-search'), false)

    const changed = await host.call('extensions.setWebProvider', { capability: 'fetch', providerId: 'unified-router-stepfun-fetch' })
    assert.equal(changed.result.ok, true)
    assert.equal(changed.result.value.ok, true)
    assert.deepEqual(mutations.at(-1), { ns: 'web', ops: [{ op: 'set', path: ['fetchProvider'], value: 'unified-router-stepfun-fetch' }] })
    assert.equal(selection.fetch, 'unified-router-stepfun-fetch')

    // 关闭 fetch 或移除 Key 后立即从 ctx.web 卸载并拒绝选择。
    await host.call('automation.setConfig', { provider: 'stepfun', webFetch: false })
    assert.equal(fetch.has('unified-router-stepfun-fetch'), false)
    assert.ok(search.has('unified-router-stepfun-search'))
    const rejectedAfterDisable = await host.call('extensions.setWebProvider', { capability: 'fetch', providerId: 'unified-router-stepfun-fetch' })
    assert.equal(rejectedAfterDisable.result.ok, false)

    secretStore.delete('UNIFIED_ROUTER_STEPFUN_API_KEY')
    host.emit('credentials/reference-updated', 'UNIFIED_ROUTER_STEPFUN_API_KEY')
    const clearedStatus = await host.call('automation.status', {})
    assert.equal(search.has('unified-router-stepfun-search'), false)
    assert.equal(clearedStatus.result.value.webProviderOptions.search.some(row => row.id === 'unified-router-stepfun-search'), false)

    // 账号类提供方（WorkBuddy）：启用且存在可用账号后注册，清空账号后卸载。
    await host.call('automation.setConfig', { provider: 'workbuddy', webSearch: true })
    assert.equal(search.has('unified-router-workbuddy-search'), false)
    secretStore.set(WORKBUDDY_ACCOUNTS_REF, JSON.stringify([{ id: 'workbuddy-12345678', credentialRef: `${WORKBUDDY_ACCOUNT_REF_PREFIX}AB12CD`, name: 'WB', uid: 'u1', enabled: true, createdAt: 1 }]))
    secretStore.set(`${WORKBUDDY_ACCOUNT_REF_PREFIX}AB12CD`, JSON.stringify({ access: 'tok', accountId: 'wb', uid: 'u1' }))
    host.emit('credentials/reference-updated', WORKBUDDY_ACCOUNTS_REF)
    const wbStatus = await host.call('automation.status', {})
    assert.ok(search.has('unified-router-workbuddy-search'))
    assert.ok(wbStatus.result.value.webProviderOptions.search.some(row => row.id === 'unified-router-workbuddy-search'))
    const wbSelect = await host.call('extensions.setWebProvider', { capability: 'search', providerId: 'unified-router-workbuddy-search' })
    assert.equal(wbSelect.result.ok, true)
    assert.equal(selection.search, 'unified-router-workbuddy-search')
    const snap = await host.call('settings.snapshot', {})
    const autoSnap = snap.result.value.entries['automation/automation.status'].value
    assert.equal(autoSnap.webSelection.search, 'unified-router-workbuddy-search')
    assert.ok(autoSnap.webProviders.some(row => row.provider === 'workbuddy' && row.registered === true))
    await host.call('extensions.setWebProvider', { capability: 'search', providerId: '' })
    assert.deepEqual(mutations.at(-1), { ns: 'web', ops: [{ op: 'unset', path: ['searchProvider'] }] })
    assert.equal(selection.search, '')
    secretStore.delete(WORKBUDDY_ACCOUNTS_REF)
    secretStore.delete(`${WORKBUDDY_ACCOUNT_REF_PREFIX}AB12CD`)
    host.emit('credentials/reference-updated', WORKBUDDY_ACCOUNTS_REF)
    await host.call('automation.status', {})
    assert.equal(search.has('unified-router-workbuddy-search'), false)
  } finally { host.dispose() }
})

test('结构化决策：工具注册、渠道状态、模型覆盖、配置闸门与显式测试 RPC', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-decision-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const definitions = []
  const requests = []
  const host = fixture({
    credentials: { async resolve(ref) { return ref === 'UNIFIED_ROUTER_AGNES_API_KEY' ? { value: 'secret-key' } : ref === 'UNIFIED_ROUTER_ANTMAAS_API_KEY' ? { value: 'ant-key' } : null } },
    tools: { register(definition) { definitions.push(definition); return () => {} } },
    testDeps: {
      automationFile: join(dir, 'automation.json'),
      loadToolsRuntime: async () => ({ defineTool: value => value }),
      decisionFetchImpl: async (url, init) => {
        requests.push({ url, init })
        const body = JSON.parse(init.body)
        return Response.json({ model: body.model, answers: { urgent: { type: 'noul', noul: 0.99 } }, usage: { input_tokens: 3 }, latency_ms: 42 })
      },
    },
  })
  try {
    const deadline = Date.now() + 2000
    while (!definitions.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(definitions[0]?.name, 'decision')
    const before = await host.call('automation.status', {})
    assert.equal(before.result.value.decisionProviders.find(row => row.provider === 'agnes').available, false)
    const disabled = await host.call('extensions.testDecision', { provider: 'agnes', state: 'x', questions: { urgent: { type: 'noul', instructions: '是否紧急？' } } })
    assert.equal(disabled.result.value.ok, false)
    assert.match(disabled.result.value.message, /未开启/)
    await host.call('automation.setConfig', { provider: 'agnes', decision: true })
    const tested = await host.call('extensions.testDecision', { provider: 'agnes', state: 'x', questions: { urgent: { type: 'noul', instructions: '是否紧急？' } } })
    assert.equal(tested.result.ok, true)
    assert.equal(tested.result.value.ok, true)
    assert.equal(tested.result.value.answers.urgent.noul, 0.99)
    assert.equal(tested.result.value.latencyMs, 42)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'https://api.agnes-ai.cn/v1/systemone')
    assert.equal(requests[0].init.headers.authorization, 'Bearer secret-key')
    assert.doesNotMatch(JSON.stringify(tested.result.value), /secret-key/)
    const after = await host.call('automation.status', {})
    assert.equal(after.result.value.decisionProviders.find(row => row.provider === 'agnes').available, true)
    await host.call('automation.setConfig', { provider: 'antmaas', decision: true, decisionModel: 'lingdt-decision-1.1-27b' })
    const antTested = await host.call('extensions.testDecision', { provider: 'antmaas', state: 'x', questions: { urgent: { type: 'noul', instructions: '是否紧急？' } } })
    assert.equal(antTested.result.value.ok, true)
    assert.equal(antTested.result.value.model, 'lingdt-decision-1.1-27b')
    assert.equal(JSON.parse(requests.at(-1).init.body).model, 'lingdt-decision-1.1-27b')
  } finally { host.dispose() }
})

test('结构化决策：apikey.setKey 后立即刷新快照中的决策可用状态', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-decision-apikey-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  let storedKey = ''
  const host = fixture({
    autoCollect: true,
    snapshotFile: join(dir, 'settings.json'),
    credentials: {
      async resolve(ref) { return ref === 'UNIFIED_ROUTER_AGNES_API_KEY' && storedKey ? { value: storedKey } : null },
      async set(ref, value) { if (ref === 'UNIFIED_ROUTER_AGNES_API_KEY') storedKey = value },
    },
    testDeps: {
      automationFile: join(dir, 'automation.json'),
      apiKeyProviders: { agnes: { id: 'agnes', title: 'Agnes', credentialRef: 'UNIFIED_ROUTER_AGNES_API_KEY', defaultEnabled: false, fallbackModels: [] } },
      createApiKeyManager: () => ({
        async call(method, payload) {
          if (method === 'apikey.setKey') { storedKey = payload.apiKey; return { hasApiKey: true, published: false } }
          return { hasApiKey: Boolean(storedKey), models: [] }
        },
        async invalidate() {},
        dispose() {},
      }),
    },
  })
  try {
    await host.call('automation.setConfig', { provider: 'agnes', decision: true })
    const before = (await host.call('settings.snapshot', {})).result.value.entries['automation/automation.status'].value
    assert.equal(before.decisionProviders.find(row => row.provider === 'agnes').available, false)
    const saved = await host.call('apikey.setKey', { provider: 'agnes', apiKey: 'sk-fixture' })
    assert.equal(saved.result.ok, true)
    const after = (await host.call('settings.snapshot', {})).result.value.entries['automation/automation.status'].value
    assert.equal(after.decisionProviders.find(row => row.provider === 'agnes').available, true)
  } finally { host.dispose() }
})

test('结构化决策：百炼按量 Key 自动解析工作空间端点', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-decision-bailian-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  let requested = ''
  const host = fixture({
    credentials: { async resolve(ref) { return ref === 'UNIFIED_ROUTER_BAILIAN_STANDARD_API_KEY' ? { value: 'llm-test:sk-secret' } : null } },
    testDeps: {
      automationFile: join(dir, 'automation.json'),
      decisionFetchImpl: async url => {
        requested = url
        return Response.json({ answers: { urgent: { type: 'noul', noul: 1 } } })
      },
    },
  })
  try {
    await host.call('automation.setConfig', { provider: 'bailian', decision: true })
    const tested = await host.call('extensions.testDecision', { provider: 'bailian', state: 'x', questions: { urgent: { type: 'noul', instructions: '是否紧急？' } } })
    assert.equal(tested.result.value.ok, true)
    assert.equal(requested, 'https://llm-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone')
  } finally { host.dispose() }
})

test('宿主迁移：账号存储暂时不可读时不写标记，下次启动恢复旧渠道', async t => {
  const accountRef = WORKBUDDY_ACCOUNT_REF_PREFIX + 'AB12CD'
  for (const [label, failedRef] of [
    ['托管渠道列表', null],
    ['WorkBuddy 账号索引', WORKBUDDY_ACCOUNTS_REF],
    ['WorkBuddy 旧账号凭据', WORKBUDDY_LEGACY_AUTH_REF],
    ['WorkBuddy 独立账号凭据', accountRef],
  ]) {
    await t.test(label, async t => {
      const failingProvider = failedRef ? 'workbuddy' : 'codearts'
      const dir = await mkdtemp(join(tmpdir(), 'router-provider-switch-'))
      t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
      const snapshotFile = join(dir, 'settings.json')
      const marker = join(dir, 'provider-switch-migration.json')
      const enabled = []
      const warnings = []
      const readMarker = async () => {
        try { return JSON.parse(await readFile(marker, 'utf8')) }
        catch (err) { if (err.code === 'ENOENT') return null; throw err }
      }
      const waitFor = async condition => {
        const deadline = Date.now() + 3000
        while (Date.now() < deadline) {
          const value = await condition()
          if (value) return value
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        assert.fail('等待宿主迁移超时')
      }

      const start = first => fixture({
        snapshotFile,
        logger: { warn: message => warnings.push(message) },
        credentials: {
          async resolve(ref) {
            if (first && ref === failedRef) throw new Error('fixture: temporary credential read failure')
            if (first && failedRef === accountRef && ref === WORKBUDDY_ACCOUNTS_REF) {
              return { value: JSON.stringify([{ id: 'workbuddy-1234abcd', credentialRef: accountRef }]) }
            }
            return null
          },
        },
        testDeps: {
          providerSwitchMigration: true,
          managedProviderIds: ['codearts', 'minimax-code'],
          createManagedManager(_ctx, spec) {
            return {
              async listAccounts() {
                assert.notEqual(spec.id, 'minimax-code', '不能把此前仅签到的账号当成推理授权')
                if (first && failingProvider === 'codearts') throw new Error('fixture: temporary list failure')
                return first ? [] : [{ id: 'legacy', name: '旧账号' }]
              },
              async call(method, payload) {
                assert.equal(method, 'managed.setEnabled')
                assert.deepEqual(payload, { provider: 'codearts', enabled: true })
                enabled.push('codearts')
              },
              dispose() {},
            }
          },
        },
      })

      const first = start(true)
      try {
        const outcome = await waitFor(async () => {
          const completed = await readMarker()
          return completed ? 'marked' : warnings.some(m => m.includes('采纳 ' + failingProvider + ' 失败')) && 'retry'
        })
        assert.equal(outcome, 'retry', '账号读取失败不能当成空列表并完成迁移')
        assert.equal(await readMarker(), null)
        assert.deepEqual(enabled, [])
      } finally { first.dispose() }

      const second = start(false)
      try {
        const completed = await waitFor(readMarker)
        assert.deepEqual(completed.adopted, ['codearts'])
        assert.deepEqual(enabled, ['codearts'])
      } finally { second.dispose() }
    })
  }
})
test('额度推送撤回停服和已确认空账号的来源，保留其余陈旧来源', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-quota-revoke-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const snapshotFile = join(dir, 'settings.json')
  const at = Date.now()
  await writeFile(snapshotFile, JSON.stringify({ version: 1, entries: {
    'codearts/managed.snapshot': { at, value: { provider: 'codearts', accounts: [] } },
    'workbuddy/workbuddy.snapshot': { at, value: { accounts: [] } },
    'astudio/managed.snapshot': { at, value: { provider: 'astudio', accounts: [{ id: 'old', balance: 200 }] } },
    'qwenwork/managed.snapshot': { at, stale: true, value: { provider: 'qwenwork', accounts: [] } },
  } }))
  const revoked = []
  const host = fixture({ snapshotFile, subUsage: {
    ingest() { assert.fail('空快照不应生成额度条目') },
    revokeIngest(source) { revoked.push(source); return { ok: true } },
  } })
  try {
    await host.call('settings.snapshot', {})
    assert.equal((await host.call('automation.setConfig', { quotaIngest: true })).result.ok, true)
    assert.deepEqual(revoked.sort(), ['unified-router-astudio', 'unified-router-codearts', 'unified-router-loomy', 'unified-router-teleagent'])
  } finally { host.dispose() }
})

test('关闭渠道时旧额度推送仍在途：本次写后最终撤卡，不等分钟定时器也不重采外部服务', { timeout: 8000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-quota-inflight-')), snapshotFile = join(dir, 'settings.json')
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }))
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), removed = Promise.withResolvers()
  const events = []; let enabled = true
  const host = fixture({ snapshotFile, autoCollect: true, testDeps: { managedProviderIds: ['qwenwork'],
    createManagedManager() { return {
      async collectSnapshot() { return { provider: 'qwenwork', enabled, accounts: [{ id: 'a', signedIn: true, balance: 42, unit: '积分' }] } },
      async listAccounts() { return [] },
      async call(method, payload) {
        if (method === 'managed.setEnabled') { enabled = payload.enabled; return { enabled } }
        return { models: [] }
      }, dispose() {},
    } },
  }, subUsage: {
    async ingest(payload) {
      if (payload.source === 'unified-router-qwenwork') { entered.resolve(); await release.promise; events.push('ingest') }
      return { ok: true }
    },
    async revokeIngest(source) { if (source === 'unified-router-qwenwork') { events.push('revoke'); removed.resolve() } return { ok: true } },
  } })
  try {
    await host.call('managed.snapshot', { provider: 'qwenwork', live: true })
    const reporting = host.call('automation.setConfig', { quotaIngest: true })
    await entered.promise
    const close = await host.call('managed.setEnabled', { provider: 'qwenwork', enabled: false })
    assert.equal(close.result.ok, true); assert.deepEqual(events, [])
    release.resolve(); await reporting; await removed.promise
    assert.deepEqual(events, ['ingest', 'revoke'])
  } finally { release.resolve(); host.dispose() }
})

test('全局设置保存完成前同步宿主快照：已有和冷启动快照都能立即读到新值', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-automation-snapshot-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const resource = 'automation/automation.status'
  for (const existing of [true, false]) {
    const snapshotFile = join(dir, `settings-${existing}.json`)
    if (existing) await writeFile(snapshotFile, JSON.stringify({ version: 1, entries: {
      [resource]: { at: 100, value: { config: { quotaIngest: false } } },
    } }))
    const host = fixture({ snapshotFile, testDeps: { automationFile: join(dir, `auto-${existing}.json`) } })
    try {
      const before = (await host.call('settings.snapshot', {})).result.value
      assert.equal(Boolean(before.entries[resource]), existing)
      const write = (await host.call('automation.setConfig', { quotaIngest: true })).result
      assert.equal(write.value.config.quotaIngest, true)
      const after = (await host.call('settings.snapshot', { cursor: before.cursor })).result.value
      assert.notEqual(after.cursor, before.cursor)
      assert.equal(after.entries[resource].value.config.quotaIngest, true)
      assert.equal((await host.call('automation.setConfig', { quotaIngest: false })).result.ok, true)
      assert.equal((await host.call('settings.snapshot', { cursor: after.cursor })).result.value.entries[resource].value.config.quotaIngest, false)
    } finally { host.dispose() }
  }
})

test('启动用当前宿主和实际配置恢复，已挂载管理器首次选号和失败兜底同步响应全局开关', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-live-balance-'))
  const snapshotFile = join(dir, 'settings.json'), at = Date.now(), provider = 'qwenwork'
  await writeFile(snapshotFile, JSON.stringify({ version: 1, entries: {
    'automation/automation.status': { at, value: { config: { lowBalanceRotation: true }, unifiedModelProviders: ['raccoon'], maxModeProviders: ['trae'] } },
    'qwenwork/managed.snapshot': { at, value: { provider, accounts: ['a', 'b'].map((id, i) => ({ id, signedIn: true, updatedAt: at, balance: i ? 100 : 0 })) } },
  } }))
  await writeFile(join(dir, 'automation.json'), JSON.stringify({ version: 1, lowBalanceRotation: false }))
  let routing
  const f = fixture({ snapshotFile, testDeps: { managedProviderIds: [provider], createManagedManager(_host, _spec, deps) {
    routing = deps
    return { call: async () => ({ accounts: [] }), dispose() {} }
  } } })
  t.after(async () => { f.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  const status = (await f.call('settings.snapshot', {})).result.value.entries['automation/automation.status'].value
  assert.equal(status.config.lowBalanceRotation, false)
  assert.deepEqual(status.unifiedModelProviders, [])
  await f.call('managed.snapshot', { provider })
  for (const enabled of [false, true, false]) {
    const result = (await f.call('automation.setConfig', { lowBalanceRotation: enabled })).result
    assert.equal(result.value.config.lowBalanceRotation, enabled)
    assert.equal(routing.lowBalanceAccount(provider, 'a'), enabled)
    assert.deepEqual(routing.quotaAccountOrder(provider, ['a', 'b']), enabled ? ['b', 'a'] : ['a', 'b'])
  }
})

test('额度账号 RPC 仅返回命中的会话和模型，不写入设置快照，且经宿主授权', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'router-quota-account-'))
  let note, reject, order
  const f = fixture({ snapshotFile: join(dir, 'settings.json'), requestRejection: () => reject,
    testDeps: { createManagedManager(_host, _spec, deps) {
      note = deps.noteQuotaAccount
      order = deps.quotaAccountOrder
      return { call: async () => ({ accounts: [] }), dispose() {} }
    } } })
  const route = { provider: 'codearts', model: 'test-model', sessionId: 'session-one' }
  try {
    await f.call('managed.snapshot', { provider: route.provider })
    assert.equal(typeof note, 'function')
    assert.equal(typeof order, 'function')
    const stream = f.streamHooks[0](route, async function* () { note('codearts', 'account-two', route.model); yield 1 })
    await stream.next()
    assert.deepEqual((await f.call('quota.account', route)).result, { ok: true, value: { accountId: 'account-two', live: true } })
    // 智能选号模式接线：sticky 下 managed 的选号重排把最近服务账号置顶，
    // manual 下原样返回（模式经 automation.setConfig 动态切换，无需重启）。
    assert.equal((await f.call('automation.setConfig', { routingMode: 'sticky' })).result.ok, true)
    assert.deepEqual(order('codearts', ['account-one', 'account-two', 'account-three'], { modelId: route.model }),
      ['account-two', 'account-one', 'account-three'])
    assert.deepEqual(order('codearts', ['account-one', 'account-three'], { modelId: route.model }), ['account-one', 'account-three'])
    assert.equal((await f.call('automation.setConfig', { routingMode: 'manual' })).result.ok, true)
    assert.deepEqual(order('codearts', ['account-one', 'account-two'], { modelId: route.model }), ['account-one', 'account-two'])
    assert.equal((await f.call('quota.account', { ...route, sessionId: 'session-two' })).result.value, null)
    assert.equal((await f.call('quota.account', { ...route, model: 'other' })).result.value, null)
    await stream.return()
    assert.equal((await f.call('quota.account', route)).result.value.live, false)
    assert.doesNotMatch(JSON.stringify(await f.call('settings.snapshot', {})), /session-one|account-two/)
    reject = 403
    assert.equal((await f.call('quota.account', route)).result.error.code, 'unified-router/forbidden')
  } finally { f.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }) }
})
test('QuWork 宿主登录有独立授权检查，账号记录只关联 UR 自己的推理路由', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-quwork-rpc-'))
  const provider = 'quwork'
  const storage = new Map()
  let note, blocked = 403, logins = 0
  const f = fixture({
    snapshotFile: join(dir, 'settings.json'), requestRejection: () => blocked,
    credentials: {
      async resolve(ref) { return storage.has(ref) ? { value: storage.get(ref) } : null },
      async set(ref, value) { storage.set(ref, value) }, async delete(ref) { storage.delete(ref) },
    },
    testDeps: { managedProviderIds: [provider], createManagedManager(host, spec, deps) {
      note = deps.noteQuotaAccount
      return createManagedChannelManager(host, spec, { ...deps, fetch: async url => {
        if (url.endsWith('/client/login')) {
          logins++
          return Response.json({ success: true, data: { user: { id: 11 }, token: 'fixture-session',
            ...(logins === 2 ? { llm_token: 'fixture-model' } : {}) } })
        }
        if (url.endsWith('/models')) return Response.json({ data: [] })
        if (url.endsWith('/self')) return Response.json({ data: { id: 11, points_entitlement: { total_points: 0 } } })
        throw new Error('unexpected URL')
      } })
    } },
  })
  t.after(async () => { f.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  const login = async agreed => (await f.call('managed.login', { provider, sms: { phone: '13000000000', code: '054321', agreed } })).result
  assert.equal((await login(true)).error.code, 'unified-router/forbidden')
  blocked = undefined
  assert.match((await login(false)).error.message, /同意/)
  assert.equal(logins, 0)
  assert.match((await login(true)).error.message, /未签发模型授权/)
  assert.equal(storage.size, 0)
  const { value } = await login(true)
  assert.deepEqual([value.source, value.signedIn, value.enabled], ['sms', true, false])
  const route = { provider, model: 'fixture', sessionId: 'offline' }
  const record = async id => {
    const stream = f.streamHooks[0]({ ...route, provider: id }, async function* () { note(provider, value.id, route.model); yield 1 })
    await stream.next()
    await stream.return()
    return (await f.call('quota.account', route)).result.value
  }
  assert.equal(await record('quwork'), null)
  assert.equal(await record('qurwork'), null)
  assert.deepEqual(await record('unified-router-quwork'), { accountId: value.id, live: false })
  assert.doesNotMatch(JSON.stringify([value, await f.call('settings.snapshot', {})]), /fixture-(model|session)|13000000000|054321/)
})

test('安装清单同时提供 Web 设置客户端与 DSH Go 原生额度面板', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.dshGo.v, 1); assert.equal(pkg.main, 'lib/web-host.js')
  assert.deepEqual(pkg.dshGo.contributes.panels.map(panel => panel.id), ['quota'])
  assert.equal(pkg.exports['./client'], './lib/client.js'); assert.equal(pkg.dsh.client.platform, 'web')
  // Raccoon 家族在**模型层**是两个 provider（免费面 / 订阅面），宿主仍按两个 id
  // 做 provider.status 与模型 RPC；账号只有一个池（`raccoon`），卡片也只有一张。
  assert.deepEqual(PROVIDERS.map(p => p.id), ['raccoon','raccoon-pro','qodercn','trae'])
})
test('停服与退役渠道不恢复快照、不装配管理器，也不受理旧调用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'router-retired-provider-'))
  const snapshotFile = join(dir, 'settings.json')
  const unavailable = ['astudio', 'loomy', 'teleagent', 'coze', 'doubaowork']
  const oldRows = value => Object.fromEntries(unavailable.map(id => [id, value]))
  const prior = JSON.stringify({ version: 1, entries: {
    ...Object.fromEntries(unavailable.flatMap(provider => [
      [`${provider}/managed.models`, { at: 1, value: { provider, models: [{ id: 'legacy' }] } }],
      [`${provider}/managed.snapshot`, { at: 1, value: { provider, enabled: true, registered: true, accounts: [{ id: 'legacy' }] } }],
    ])),
    'daily/checkin.status': { at: 1, value: { providers: oldRows({ date: '2026-12-02', accounts: [] }) } },
    'automation/automation.status': { at: 1, value: { config: { providers: oldRows({ autoCheckin: true }) }, tasks: oldRows({}), quotaProviders: unavailable } },
    'codearts/managed.models': { at: 1, value: { provider: 'codearts', models: [{ id: 'openpangu-2.0-flash' }] } },
  } })
  await writeFile(snapshotFile, prior)
  const mounted = []
  const host = fixture({ snapshotFile, testDeps: { createManagedManager(_host, spec) {
    mounted.push(spec.id)
    throw new Error('不应装配已停用渠道')
  } } })
  try {
    const { result } = await host.call('settings.snapshot', {})
    assert.equal(result.ok, true)
    assert.ok(result.value.entries['codearts/managed.models'])
    for (const provider of unavailable) {
      assert.ok(!Object.keys(result.value.entries).some(key => key.startsWith(`${provider}/`)))
      assert.doesNotMatch(JSON.stringify(result.value.entries), new RegExp(`"${provider}"`))
      for (const method of ['managed.models', 'managed.snapshot', 'managed.login', 'managed.importLocal', 'managed.importCredential', 'managed.refreshModels', 'managed.setEnabled', 'managed.routeCheck', 'managed.checkin', 'automation.run', 'automation.setConfig', 'settings.refresh']) {
        assert.equal((await host.call(method, { provider, enabled: true, accountId: 'legacy' })).result.ok, false, method)
      }
      assert.equal((await host.call('managed.snapshot', { provider, localOnly: true })).result.ok, false)
      assert.equal((await host.call('managed.models', { provider, snapshot: true })).result.ok, false)
      assert.equal((await host.call('quota.account', { provider, sessionId: 'old', model: '9' })).result.value, null)
      assert.ok(!host.calls.some(call => call.payload?.provider === provider))
    }
    assert.deepEqual(mounted, [])
    assert.equal(await readFile(snapshotFile, 'utf8'), prior, '只读检查不清理历史状态盘')
  } finally { host.dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('account.list 投影白名单带 plan，枚举外的值一律丢弃', async () => {
  const { publicResult } = await import('../lib/web-host.js')
  const rows = publicResult('account.list', { accounts: [
    { id: 'a', provider: 'raccoon', nickname: '甲', enabled: true, plan: 'pro' },
    { id: 'b', provider: 'raccoon', nickname: '乙', enabled: true, plan: 'free' },
    { id: 'c', provider: 'raccoon', nickname: '丙', enabled: true, plan: 'unknown' },
    { id: 'd', provider: 'raccoon', nickname: '丁', enabled: true, plan: 'PRO; DROP TABLE' },
    { id: 'e', provider: 'raccoon', nickname: '戊', enabled: true },
  ] }).accounts
  assert.deepEqual(rows.map(a => a.plan), ['pro', 'free', 'unknown', undefined, undefined])
})
test('共享主机注册独立接口，保持 RPC 信封并投影公开账号字段', async () => {
  const f = fixture()
  try {
    assert.equal(f.routes.size, 1)
    const body = await f.call('account.list', { provider: 'raccoon' })
    assert.equal(body.type, 'server-response'); assert.equal(body.rpcId, 'test-rpc'); assert.equal(body.result.ok, true)
    assert.equal(body.result.value.accounts[0].nickname, '测试')
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE_REF|NEVER_DISPLAY|PRIVATE_REFRESH|credentialRef|refreshToken/)
  } finally { f.dispose() }
  assert.equal(f.disposed, true); assert.equal(f.routes.size, 0)
})
test('共用模式不向外部旧后端转发上下文单字段写入', async () => {
  const f = fixture()
  try {
    const body = await f.call('model.setParams', { provider: 'raccoon', modelId: 'm1', contextOnly: true, params: { contextWindow: 200_000 } })
    assert.equal(body.result.ok, false)
    assert.ok(!f.calls.some(call => call.method === 'model.setParams'))
  } finally { f.dispose() }
})

test('接口拒绝其它渠道和跨渠道账号', async () => {
  const f = fixture()
  try {
    assert.equal((await f.call('model.list', { provider: 'qoder' })).result.ok, false)
    assert.equal((await f.call('account.delete', { provider: 'trae', accountId: 'a' })).result.ok, false)
    assert.deepEqual(f.calls.map(c => c.method), ['account.list'])
  } finally { f.dispose() }
})
test('账号设置只允许昵称和启停，禁止修改凭据引用与归属', async () => {
  const f = fixture()
  try {
    assert.equal((await f.call('account.update', { provider: 'raccoon', accountId: 'a', patch: { credentialRef: 'OTHER' } })).result.ok, false)
    assert.equal((await f.call('account.update', { provider: 'raccoon', accountId: 'a', patch: { provider: 'trae' } })).result.ok, false)
    assert.equal(f.calls.length, 0)
    const body = await f.call('account.update', { provider: 'raccoon', accountId: 'a', patch: { nickname: '新名称', enabled: false } })
    assert.equal(body.result.ok, true); assert.equal(body.result.value, null)
    assert.deepEqual(f.calls.at(-1).payload.patch, { nickname: '新名称', enabled: false })
  } finally { f.dispose() }
})
test('上游错误和余额失败不会向 Web 回显密钥或响应正文', async () => {
  const f = fixture()
  try {
    const failure = await f.call('credits.claimAll', { provider: 'raccoon' })
    assert.equal(failure.result.ok, false); assert.doesNotMatch(JSON.stringify(failure), /NEVER_DISPLAY/)
    const balance = await f.call('credits.balances', { provider: 'raccoon' })
    assert.equal(balance.result.value.accounts[0].balance, null); assert.doesNotMatch(JSON.stringify(balance), /NEVER_DISPLAY/)
  } finally { f.dispose() }
})
test('HTTP 接口拒绝错误方法、格式和超大请求', async () => {
  const f = fixture()
  try {
    assert.equal((await f.route.fetch(new Request('http://dsh.internal/api/unified-router'))).status, 405)
    assert.equal((await f.route.fetch(new Request('http://dsh.internal/api/unified-router', { method: 'POST', body: '{}' }))).status, 415)
    assert.equal((await f.route.fetch(new Request('http://dsh.internal/api/unified-router', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{broken' }))).status, 400)
    assert.equal((await f.route.fetch(new Request('http://dsh.internal/api/unified-router', { method: 'POST', headers: { 'content-type': 'application/json' }, body: ' '.repeat(65537) }))).status, 413)
    assert.equal(f.calls.length, 0)
  } finally { f.dispose() }
})
test('登录地址只允许 HTTPS 或本机 HTTP，不接受用户信息和脚本', () => {
  assert.match(loginUrl('http://127.0.0.1:3311/login'), /^http:/)
  for (const url of ['http://example.com/login','https://user:pass@example.com','javascript:alert(1)']) assert.throws(() => loginUrl(url))
})
test('渠道后端就绪前不得直接抛「未就绪」：首屏请求要等挂载完成（真实缺陷）', () => {
  // 症状：每次打开设置页都是「未识别 / 无账号」，必须手动刷新。
  // 根因：独立后端是异步 import + mountBackend，设置页先挂载时 channelRpc 还是 null，
  // 旧实现立刻抛「渠道后端未就绪」→ 首屏那批 RPC 全失败。
  // 现在请求先 await 就绪信号（有 15s 上限），拿到 channelRpc 再转发。
  const source = readFileSync(new URL('../lib/web-host.js', import.meta.url), 'utf8')
  const dispatchAt = source.indexOf('const dispatch = async (method, payload, signal) => {')
  assert.ok(dispatchAt > 0, 'dispatch 实现变了，先修这条断言')
  const body = source.slice(dispatchAt, source.indexOf('const rpc = guardedRpc(dispatch)', dispatchAt))
  const waitAt = body.indexOf('await Promise.race([ready')
  const throwAt = body.indexOf("throw new Error('渠道后端未就绪')")
  assert.ok(waitAt > 0, 'dispatch 必须先等后端就绪')
  assert.ok(throwAt > waitAt, '「未就绪」只能在等待超时之后抛出')
})

test('Qoder 目录投影区分未登录、无 ID 和部分 ID，不回传 CLI 原始错误', () => {
  for (const method of ['model.list', 'model.refresh']) {
    for (const issue of ['login-required', 'no-model-key', 'partial-model-keys', 'invalid-format']) {
      const projected = publicResult(method, { models: [], count: 0, source: 'cached', issue })
      assert.equal(projected.issue, issue)
    }
    assert.ok(!Object.hasOwn(publicResult(method, { models: [], count: 0, issue: 'fixture-untrusted-error' }), 'issue'))
  }
})

test('Qoder 未开通每日额度与零余额保留真实语义', () => {
  const claim = publicResult('credits.claimAll', { results: [{ outcome: { kind: 'inactive', actionRequired: true, message: 'secret=NEVER_DISPLAY' } }] })
  assert.equal(claim.results[0].outcome.kind, 'inactive'); assert.equal(claim.results[0].outcome.actionRequired, true)
  assert.doesNotMatch(JSON.stringify(claim), /NEVER_DISPLAY/)
  assert.equal(publicResult('credits.balances', { accounts: [{ balance: { total: 0, packages: [] } }] }).accounts[0].balance.total, 0)
})
test('已取消的调用不触发上游；服务拒绝未支持方法', async () => {
  let calls = 0; const call = guardedRpc(async () => { calls++; return { ok: true } })
  const abort = new AbortController(); abort.abort()
  await assert.rejects(call('credits.claimAll', { provider: 'raccoon' }, abort.signal))
  await assert.rejects(call('gateway.setEnabled', { provider: 'raccoon' }))
  assert.equal(calls, 0)
})

test('模型参数方法穿过全部白名单层：rpc 守卫、投影与后端', async () => {
  const { guardedRpc } = await import('../lib/rpc.js')
  const { publicResult } = await import('../lib/web-host.js')
  // 1) 守卫层放行（否则抛「不支持此操作」）
  const seen = []
  const raw = async (method, payload) => {
    seen.push(method)
    if (method === 'account.list') return { ok: true, value: { accounts: [] } }
    return { ok: true, value: { provider: payload.provider, params: { m0: { maxTokens: 4096, contextWindow: 200000, reasoningEffort: 'high' } } } }
  }
  const rpc = guardedRpc(raw)
  const read = await rpc('model.params', { provider: 'raccoon' })
  assert.equal(read.params.m0.maxTokens, 4096)
  const written = await rpc('model.setParams', { provider: 'raccoon', modelId: 'm0', params: { maxTokens: 1024 } })
  assert.equal(written.provider, 'raccoon')
  // 2) 投影层保留界面真正会用的字段，丢弃其余（含未支持的 temperature）
  const projected = publicResult('model.params', { provider: 'raccoon', params: { m0: { maxTokens: 4096, contextWindow: 200000, reasoningEffort: 'high', temperature: 0.7, extra: 'DROP' } } })
  assert.equal(projected.params.m0.maxTokens, 4096)
  assert.equal(projected.params.m0.contextWindow, 200000)
  assert.equal(projected.params.m0.reasoningEffort, 'high')
  // 后端 setModelParams 与客户端 paramsFrom 都不认 temperature：投影放行它会让人误以为已支持。
  assert.equal(projected.params.m0.temperature, undefined, '未落盘的参数不应投影给前端')
  assert.equal(projected.params.m0.extra, undefined)
  // 3) 非法渠道仍被拒绝
  await assert.rejects(() => rpc('model.params', { provider: 'evil' }))
})

test('模型目录刷新穿过全部白名单层：rpc 守卫、家族 provider 与投影来源归一', async () => {
  const { guardedRpc } = await import('../lib/rpc.js')
  const { publicResult } = await import('../lib/web-host.js')
  const seen = []
  const rpc = guardedRpc(async (method, payload) => { seen.push(method); return { ok: true, value: { count: 5, source: 'remote' } } })
  // 1) 守卫层放行：普通渠道与 Raccoon 订阅面（`raccoon-pro`）都在 PROVIDERS 内。
  assert.deepEqual(await rpc('model.refresh', { provider: 'raccoon' }), { count: 5, source: 'remote' })
  assert.deepEqual(await rpc('model.refresh', { provider: 'raccoon-pro' }), { count: 5, source: 'remote' })
  assert.deepEqual(seen, ['model.refresh', 'model.refresh'])
  // 未接入的渠道仍被守卫拒绝（不发请求）。
  await assert.rejects(() => rpc('model.refresh', { provider: 'devin' }))
  assert.deepEqual(seen, ['model.refresh', 'model.refresh'])
  // 2) 投影层：只回 count + 白名单 source；未知/非法 source 一律按离线兜底，
  //    非法 count 归一成 null（界面显示「—」，不虚报条数）。
  assert.deepEqual(publicResult('model.refresh', { count: 3, source: 'remote' }), { count: 3, source: 'remote' })
  assert.deepEqual(publicResult('model.refresh', { count: 2, source: 'fallback' }), { count: 2, source: 'fallback' })
  assert.deepEqual(publicResult('model.refresh', { count: Number.NaN, source: 'upstream' }), { count: null, source: 'fallback' })
  assert.deepEqual(publicResult('model.refresh', { count: '9', source: 'remote', models: ['NEVER_DISPLAY'] }),
    { count: null, source: 'remote' })
})

test('商汤 Plan RPC 走独立白名单，快照只投影公开字段', async () => {
  const { guardedRpc, PLAN_PROVIDER_ID } = await import('../lib/rpc.js')
  const { publicResult } = await import('../lib/web-host.js')
  const seen = []
  const rpc = guardedRpc(async (method, payload) => { seen.push(method); return { ok: true, value: { accepted: payload.provider === PLAN_PROVIDER_ID } } })
  const result = await rpc('plan.setEnabled', { provider: PLAN_PROVIDER_ID, enabled: true })
  assert.equal(result.accepted, true)
  assert.deepEqual(seen, ['plan.setEnabled'])
  await assert.rejects(() => rpc('provider.status', { providers: [PLAN_PROVIDER_ID] }))
  const projected = publicResult('plan.snapshot', {
    now: 1700000000000,
    auth: { configured: true, error: 'password=NEVER_DISPLAY' },
    llm: { hasApiKey: true, registerProvider: true, providerRegistered: true, models: [], enabledModelIds: [] },
    pools: { plan: { name: 'Token Plan', secret: 'NEVER_DISPLAY' }, pools: [{ id: 'p', name: '主池', window5h: { limit: 100, used: 0, remaining: 0, resetAt: 1 }, window7d: { limit: 200, used: 0, remaining: 200, resetAt: 2 }, grantBalance: 3 }] },
    quotaError: { code: 'auth_error', message: 'Bearer NEVER_DISPLAY' },
    shapeWarnings: [], trend: { hours: 24, models: [{ model: 'm', credits: 0 }] },
  })
  assert.equal(projected.quotaError, undefined)
  assert.equal(projected.pools, undefined)
  assert.doesNotMatch(JSON.stringify(projected), /NEVER_DISPLAY|Bearer|password/)
})

test('公开写方法与敏感读方法均服从主机授权；内部调度方法不开放给 Web', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-rpc-policy-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const f = fixture({ snapshotFile: join(dir, 'settings.json'), requestRejection: () => 403 })
  try {
    const gated = new Set([...Object.values(KIND_METHODS).flatMap(group => group.write),
      'automation.setConfig', 'automation.run', 'automation.query', 'settings.refresh',
      'plan.snapshot', 'workbuddy.snapshot', 'managed.snapshot', 'managed.models', 'quota.account',
      'managed.relayFrame', 'managed.relayInput', 'apikey.snapshot', 'workbuddy.models'])
    for (const method of gated) {
      assert.equal((await f.call(method, {})).result.error?.code, 'unified-router/forbidden', method)
    }
    for (const method of HOST_INTERNAL_METHODS) {
      assert.equal((await f.call(method, {})).result.error?.code, 'unified-router/bad-request', method)
    }
    const cachedModels = await f.call('workbuddy.models', { provider: 'workbuddy', snapshot: true })
    assert.equal(cachedModels.result.ok, true, '宿主快照读取不需要实时目录的敏感门禁')
    assert.equal((await f.call('settings.snapshot', {})).result.ok, true, '公开只读快照仍可读')
    assert.deepEqual(f.calls, [])
  } finally { f.dispose() }
})

test('API Key 临时登录地址只供即时轮询，采集和恢复均不保留', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-console-address-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const provider = 'unisound', consoleLoginUrl = 'https://console.example/login?flow=fixture'
  const raw = { provider, consoleLoginUrl, hasConsoleSession: false }
  const resource = settingsResources(async () => raw, publicResult).get(`${provider}/apikey.snapshot`)
  for (const value of [await resource.collect(), resource.restore(raw), resource.restore({ ...raw, consoleLoginUrl: 'invalid' })]) {
    assert.equal(value.hasConsoleSession, false)
    assert.equal('consoleLoginUrl' in value, false)
  }
  const f = fixture({ snapshotFile: join(dir, 'settings.json'), testDeps: {
    createApiKeyManager: () => ({
      collectSnapshot: () => assert.fail('临时登录轮询不该采集额度'),
      call(method, payload) {
        assert.equal(method, 'apikey.snapshot'); assert.equal(payload.localOnly, true)
        return { consoleLoginUrl }
      },
    }),
  } })
  try {
    const result = (await f.call('apikey.snapshot', { provider, localOnly: true })).result
    assert.equal(result.value?.consoleLoginUrl, consoleLoginUrl)
  } finally { f.dispose() }
})

test('MiniMax 手输用户码只在授权的即时登录轮询出现；旧快照、其它渠道、错误站点不得带出', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-ephemeral-code-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const provider = 'minimax-code', official = 'https://account.minimax.cn/device', code = 'ABCD-EFGH'
  let raw = { provider, loginUrl: official, loginUserCode: code, device_code: 'PRIVATE-DEVICE' }
  const resource = settingsResources(async () => raw, publicResult).get(`${provider}/managed.snapshot`)
  for (const value of [await resource.collect(), resource.restore(raw)]) {
    assert.doesNotMatch(JSON.stringify(value), /loginUrl|loginUserCode|ABCD-EFGH|PRIVATE-DEVICE/)
  }
  assert.equal(publicResult('managed.snapshot', raw).loginUserCode, undefined, '正常 RPC 投影也不是公开码的出口')
  const f = fixture({ snapshotFile: join(dir, 'settings.json'), testDeps: {
    managedProviderIds: [provider, 'qwenwork'], createManagedManager: () => ({ getLoginState: () => raw, collectSnapshot: () => raw, dispose() {} }),
  } })
  const poll = async id => (await f.call('managed.snapshot', { provider: id, localOnly: true })).result.value
  try {
    assert.equal((await poll(provider)).loginUserCode, undefined, '临时轮询本身不唤醒未加载渠道')
    for (const id of [provider, 'qwenwork']) {
      const value = (await f.call('managed.snapshot', { provider: id })).result.value
      assert.equal(value.loginUserCode, undefined, '正常读会初始化管理器，但不返回手输码')
    }
    assert.equal((await poll(provider)).loginUserCode, code)
    assert.equal((await poll('qwenwork')).loginUserCode, undefined)
    assert.equal((await poll(provider)).device_code, undefined)
    for (const [url, userCode] of [[official, 'A\n'], [official, 'x'.repeat(129)], ['', code], ['https://account.minimax.cn.example/', code], ['https://user@account.minimax.cn/', code], ['http://127.0.0.1/device', code]]) {
      raw = { loginUrl: url, loginUserCode: userCode }
      assert.equal((await poll(provider)).loginUserCode, undefined)
    }
  } finally { f.dispose() }
})

test('商汤 Plan 写操作拒绝跨 Origin 请求，不触发后端或旧渠道', async () => {
  const f = fixture()
  try {
    for (const method of ['plan.setEnabled', 'plan.consoleLogin', 'automation.query']) {
      const response = await f.route.fetch(new Request('http://dsh.internal/api/unified-router', {
        method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'plan-rpc', method: 'unified-router', payload: { method, payload: { provider: 'sensenova-token-plan', enabled: true } } }),
      }))
      const body = await response.json()
      assert.equal(body.result.ok, false)
      assert.equal(body.result.error.code, 'unified-router/forbidden')
      assert.deepEqual(body.result.error.details, {}, '失败信封须符合 DSH 客户端 RPC 协议')
    }
    assert.equal(f.calls.length, 0)
  } finally { f.dispose() }
})

test('宿主手动查询只触发渠道核实，已确认的签到不再提交', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'router-query-'))
  const calls = []
  let deny
  let status = 'failed'
  const host = fixture({ snapshotFile: join(dir, 'settings.json'), requestRejection: () => deny, testDeps: {
    createManagedManager(_ctx, spec) {
      return {
        async listAccounts() { return [{ id: 'fixture-account', name: '测试' }] },
        async call(method) {
          calls.push([spec.id, method])
          return { outcome: status, credit: status === 'done' ? 80 : null, token: 'NEVER_DISPLAY' }
        },
        dispose() {},
      }
    },
  } })
  const target = { provider: 'codearts', mode: 'checkin', accountId: 'fixture-account' }
  try {
    deny = 403
    assert.equal((await host.call('automation.query', target)).result.error.code, 'unified-router/forbidden')
    deny = undefined
    const failed = (await host.call('automation.query', target)).result.value.results[0]
    assert.equal(failed.outcome.kind, 'pending', '读取失败不覆盖本地状态')
    assert.equal(failed.queryFailed, true)
    assert.equal(failed.verified, false)
    for (const kind of ['not-claimed', 'settling']) {
      status = kind
      const read = (await host.call('automation.query', target)).result.value.results[0]
      assert.equal(read.outcome.kind, kind)
      assert.equal(read.queryFailed, undefined)
      assert.equal(read.verified, true)
    }
    status = 'done'
    const { result } = await host.call('automation.query', target)
    assert.equal(result.ok, true)
    assert.equal(result.value.results[0].verified, true)
    assert.equal(result.value.results[0].outcome.kind, 'already-claimed')
    assert.doesNotMatch(JSON.stringify(result), /NEVER_DISPLAY/)
    const ledger = (await host.call('automation.query', target)).result.value.results[0]
    assert.equal(ledger.outcome.kind, 'already-claimed')
    assert.equal((await host.call('managed.checkin', target)).result.value.outcome, 'done')
    assert.ok(calls.length >= 1)
    assert.ok(calls.every(([id, method]) => id === 'codearts' && method === 'managed.checkinStatus'))
  } finally { host.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }) }
})

test('MiniMax Code 签到 RPC：查询只读面板不领取，手动连点共用一次提交，宿主重启后保留回执', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'minimax-code-host-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
  const requests = [], target = { provider: 'minimax-code', accountId: 'fixture-account' }
  let claimed = false
  const start = () => fixture({ snapshotFile: join(dir, 'settings.json'), testDeps: {
    managedProviderIds: [target.provider], createManagedManager(_ctx, spec) {
      assert.equal(typeof spec.checkin, 'function', '正式渠道必须装配签到能力')
      assert.equal(typeof spec.checkinStatus, 'function', '签到面板可只读核实')
      return {
        listAccounts: async () => [{ id: target.accountId, name: '测试账号' }],
        async call(method) {
          requests.push(method)
          if (method === 'managed.checkinStatus') return { outcome: claimed ? 'done' : 'not-claimed', ...(claimed ? { credit: 12 } : {}) }
          claimed = true
          return { outcome: 'claimed', credit: 12, private: 'NEVER_DISPLAY' }
        },
        dispose() {},
      }
    },
  } })
  let host = start()
  try {
    const query = () => host.call('automation.query', { ...target, mode: 'checkin' })
    assert.notEqual((await query()).result.value.results[0].outcome.kind, 'claimed')
    assert.ok(requests.every(method => method === 'managed.checkinStatus'), '查询不发领取')
    const rows = await Promise.all([host.call('managed.checkin', target), host.call('managed.checkin', target)])
    assert.deepEqual(rows.map(body => body.result.value.outcome).sort(), ['claimed', 'done'])
    host.dispose(); host = start()
    const record = (await query()).result.value.results[0]
    assert.equal(record.outcome.kind, 'claimed')
    assert.equal(record.outcome.credit, 12)
    assert.doesNotMatch(JSON.stringify(record), /NEVER_DISPLAY/)
    assert.equal((await host.call('managed.checkin', target)).result.value.outcome, 'done')
    assert.equal(requests.filter(method => method === 'managed.checkin').length, 1)
  } finally { host.dispose() }
})

test('MiniMax Code 登录错误不透出上游细节，宿主通过公开快照分开恢复账号与模型', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'minimax-setup-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const provider = 'minimax-code', snapshotFile = join(dir, 'settings.json')
  await writeFile(snapshotFile, JSON.stringify({ version: 1, entries: {
    [`${provider}/managed.models`]: { at: 100, value: { provider, source: 'remote', models: [{ id: 'MiniMax-M4', contextWindow: 400000, contextOptions: [400000,1000000], private: 'NEVER_DISPLAY' }] } },
    [`${provider}/managed.snapshot`]: { at: 100, value: { provider, enabled: true, registered: true, accounts: [] } },
  } }))
  let suffix = '', expected
  const host = fixture({ snapshotFile, testDeps: { managedProviderIds: [provider], createManagedManager(_ctx, spec) {
    expected = spec.setupNotice
    return { call() { throw new Error(expected + suffix) }, dispose() {} }
  } } })
  try {
    assert.equal(expected, undefined, '原生登录不再需要本机安装提示')
    suffix = '：stderr=NEVER_DISPLAY'
    assert.equal((await host.call('managed.login', { provider })).result.error.message, '操作失败。')
    suffix = ''
    assert.equal((await host.call('managed.importCredential', { provider })).result.error.message, '操作失败。')
    const { entries } = (await host.call('settings.snapshot', {})).result.value
    assert.deepEqual(entries[`${provider}/managed.models`].value.models.map(m => [m.id, m.contextOptions]), [['MiniMax-M4', [400000, 1000000]]])
    assert.doesNotMatch(JSON.stringify(entries), /NEVER_DISPLAY/)
    assert.equal(entries[`${provider}/managed.snapshot`].value.enabled, true)
    assert.equal((await host.call('managed.models', { provider, snapshot: true })).result.ok, true)
  } finally { host.dispose() }
})

test('WorkBuddy 投影逐账号白名单：错误码、窗口与登录地址过滤，凭据与上游原文不外放', () => {
  // 上游/损坏的凭据对象可能整块被带进来，投影层是最后一道白名单。
  const snapshot = publicResult('workbuddy.snapshot', {
    accounts: [
      {
        id: 'workbuddy-aaaaaaaa', name: '账号甲', uid: 'u-1', signedIn: true, plan: 'Pro', signIn: 'renewed',
        updatedAt: 1700000000000, access: 'NEVER_DISPLAY', refresh: 'NEVER_DISPLAY', error: '上游原文 NEVER_DISPLAY',
        windows: [
          { name: 'Credits', used: 20, amount: 100, display: '400 / 500', resetsAt: '2026-12-01T00:00:00Z', token: 'NEVER_DISPLAY' },
          { used: 1, token: 'NEVER_DISPLAY' },
        ],
        models: [{ id: 'm1', name: '模型一', free: true, api: { key: 'NEVER_DISPLAY' } }],
      },
      { id: 'workbuddy-bbbbbbbb', name: '账号乙', uid: 'u-2', signedIn: false, error: 'not_configured' },
      // 无 id 的行不是账号，投影层直接丢弃（客户端也有同样的兜底）。
      { signedIn: true, access: 'NEVER_DISPLAY' },
    ],
    loginUrl: 'https://copilot.tencent.com/login',
    // 旧单账号字段与模型目录不再出现在快照面（目录走 workbuddy.models）。
    signedIn: true, plan: 'Pro', access: 'NEVER_DISPLAY',
    models: [{ id: 'm1', name: '模型一', free: true, api: { key: 'NEVER_DISPLAY' } }],
  })
  assert.doesNotMatch(JSON.stringify(snapshot), /NEVER_DISPLAY/)
  assert.equal(snapshot.loginUrl, 'https://copilot.tencent.com/login')
  assert.equal(snapshot.models, undefined, '快照不带模型目录')
  assert.equal(snapshot.accounts.length, 2)
  const [first, second] = snapshot.accounts
  // 非白名单错误码丢弃成空串，不让上游原文借着 error 字段流出。
  assert.equal(first.id, 'workbuddy-aaaaaaaa')
  assert.equal(first.name, '账号甲')
  assert.equal(first.uid, 'u-1')
  assert.equal(first.signedIn, true)
  assert.equal(first.plan, 'Pro')
  assert.equal(first.signIn, 'renewed')
  assert.equal(first.error, '')
  assert.equal(first.updatedAt, 1700000000000)
  // 窗口逐字段白名单：夹带的 token 不出现在任何一行。
  assert.equal(first.windows.length, 2)
  assert.ok(first.windows.every(w => w.token === undefined))
  // 缺 name 的窗口投影层仍保留结构，客户端 workbuddyWindowFrom 会再丢掉。
  assert.equal(first.windows[1].name, '')
  assert.equal(first.windows[0].name, 'Credits')
  assert.equal(first.windows[0].display, '400 / 500')
  assert.equal(second.signedIn, false)
  assert.equal(second.error, 'not_configured')
  // 白名单内的错误码保留；非法登录地址只丢地址，不拖垮整次快照。
  const errored = publicResult('workbuddy.snapshot', { accounts: [{ id: 'workbuddy-cccccccc', signedIn: true, error: 'auth_error' }] })
  assert.equal(errored.accounts[0].error, 'auth_error')
  const badUrl = publicResult('workbuddy.snapshot', { accounts: [], error: '', loginUrl: 'javascript:alert(1)' })
  assert.equal(badUrl.loginUrl, '')
  assert.deepEqual(badUrl.accounts, [])
  // 模型目录单独投影（能力字段白名单）。
  const models = publicResult('workbuddy.models', { models: [{
    id: 'm1', name: '模型一', free: true, enabled: false, defaultEffort: 'high',
    params: { maxTokens: 16384, compat: { supportsStore: false }, secret: 'NEVER_DISPLAY' }, api: { key: 'NEVER_DISPLAY' },
  }] })
  assert.equal(models.models[0].enabled, false)
  assert.equal(models.models[0].defaultEffort, 'high')
  assert.deepEqual(models.models[0].params, { maxTokens: 16384 })
  assert.equal(models.models[0].api, undefined)
  assert.doesNotMatch(JSON.stringify(models), /NEVER_DISPLAY/)
  const paid = publicResult('workbuddy.models', { models: [{ id: 'm2', rate: 0.135, attachment: null }] })
  assert.equal(paid.models[0].rate.multiplier, 0.135)
  assert.equal(paid.models[0].attachment, null)
  assert.deepEqual(publicResult('workbuddy.models', JSON.parse(JSON.stringify(paid))), paid)
  // 签到：上游 message 原文不透出，未知 outcome 归一成 failed。
  assert.deepEqual(publicResult('workbuddy.checkin', { outcome: 'claimed', credit: 5, streak: 2, message: 'NEVER_DISPLAY' }),
    { outcome: 'claimed', credit: 5, streak: 2 })
  assert.deepEqual(publicResult('workbuddy.checkin', { outcome: 'claimed', credit: 5, creditEvidence: 'balance' }),
    { outcome: 'claimed', credit: 5, streak: null, creditEvidence: 'balance' })
  assert.equal(publicResult('workbuddy.checkin', { outcome: ' bogus' }).outcome, 'failed')
  // login/logout 只回账号标识与登录状态，不回凭据。
  assert.deepEqual(publicResult('workbuddy.login', { id: 'workbuddy-aaaaaaaa', signedIn: true, accountId: 'acc', uid: 'u1', access: 'NEVER_DISPLAY' }),
    { id: 'workbuddy-aaaaaaaa', signedIn: true, accountId: 'acc', uid: 'u1' })
  assert.deepEqual(publicResult('workbuddy.logout', { signedIn: false, access: 'NEVER_DISPLAY' }), { signedIn: false })
})

test('数据政策投影只保留已声明渠道的布尔选择与受影响账号，写后快照保持其他账号', async () => {
  const { updateSettingsSnapshots } = await import('../lib/settings-providers.js')
  const provider = 'qwenwork', id = 'qwenwork-aaaaaaaa'
  const account = { provider, id, enabled: true, name: '测试账号', dataPolicyAgreed: true }
  const saved = publicResult('managed.updateAccount', account)
  assert.equal(saved.dataPolicyAgreed, true)
  const snapshot = publicResult('managed.snapshot', { provider, accounts: [{ ...account, dataPolicyAgreed: false }, { id: 'second' }] })
  let next
  await updateSettingsSnapshots({ changed(key, patch) { next = patch(snapshot) } }, 'managed.updateAccount', { provider, accountId: id }, saved)
  assert.equal(next.accounts[0].dataPolicyAgreed, true)
  assert.equal(next.accounts[1].dataPolicyAgreed, undefined)
  assert.equal(publicResult('managed.updateAccount', { ...account, provider: 'codearts' }).dataPolicyAgreed, undefined)
  assert.deepEqual(publicResult('managed.models', { provider, policyBlocked: [id, 'NEVER_DISPLAY', 'qwenwork-NEVER_DISPLAY'] }).policyBlocked, [id])
})

test('账号备注公开投影按码点限长，41 个 emoji 不在 RPC 出口截断', () => {
  const name = '😀'.repeat(41)
  const projected = [
    publicResult('managed.updateAccount', { id: 'demo-aaaaaaaa', name }),
    publicResult('managed.login', { name }),
    publicResult('managed.snapshot', { accounts: [{ id: 'demo-aaaaaaaa', name }] }).accounts[0],
    publicResult('workbuddy.updateAccount', { name }),
    publicResult('workbuddy.snapshot', { accounts: [{ id: 'workbuddy-aaaaaaaa', name }] }).accounts[0],
    { name: publicResult('account.list', { accounts: [{ id: 'trae-a', provider: 'trae', nickname: name }] }).accounts[0].nickname },
  ]
  for (const row of projected) {
    assert.equal(row.name, name)
    assert.equal([...row.name].length, 41)
  }
})

test('模型公开投影可重复恢复，旧式思考开关与自动档不丢失', () => {
  const once = publicResult('managed.models', { provider: 'qwenwork', models: [{
    id: 'qwenwork-aaaaaaaa', name: '旧式思考模型', enabled: true,
    thinkingPolicy: { toggle: true, automatic: true },
  }] })
  const twice = publicResult('managed.models', once)
  assert.equal(once.models[0].thinkingToggle, true)
  assert.equal(once.models[0].thinkingAutomatic, true)
  assert.equal(twice.models[0].thinkingToggle, true)
  assert.equal(twice.models[0].thinkingAutomatic, true)
})

test('模型开关写后乐观补丁立即更新公开目录，不等后台重采', async () => {
  const { updateSettingsSnapshots } = await import('../lib/settings-providers.js')
  const previous = publicResult('model.list', { source: 'remote', models: [
    { id: 'm1', name: '模型一', disabled: false, dead: false },
    { id: 'm2', name: '模型二', disabled: true, dead: true },
  ] })
  const cases = [
    {
      method: 'model.setDisabled', payload: { provider: 'trae', modelId: 'm1', disabled: true },
      value: publicResult('model.setDisabled', { provider: 'trae', disabledModels: { trae: { m1: true, m2: true } } }),
      disabled: [true, true],
    },
    {
      method: 'model.setAllDisabled', payload: { provider: 'trae', disabled: false },
      value: publicResult('model.setAllDisabled', { provider: 'trae', disabledModels: { trae: { m1: false, m2: false } } }),
      disabled: [false, false],
    },
    {
      method: 'model.resetDefaults', payload: { provider: 'trae' },
      value: publicResult('model.resetDefaults', { provider: 'trae', disabledModels: { trae: {} } }),
      disabled: [false, false],
    },
    {
      method: 'model.clearDead', payload: { provider: 'trae', modelId: 'm2' },
      value: publicResult('model.clearDead', { provider: 'trae', deadModels: [] }),
      disabled: [false, true], dead: [false, false],
    },
  ]
  for (const item of cases) {
    let next
    const touched = []
    await updateSettingsSnapshots({
      changed(key, patch) {
        touched.push(key)
        if (key === 'trae/model.list') next = patch(previous)
        return Promise.resolve()
      },
    }, item.method, item.payload, item.value)
    assert.ok(touched.includes('trae/model.list'), item.method)
    assert.deepEqual(next.models.map(model => model.disabled), item.disabled, item.method)
    if (item.dead) assert.deepEqual(next.models.map(model => model.dead), item.dead, item.method)
  }
})

test('自管账号启停与数据政策变化同时失效目录，纯改名不重采', async () => {
  const { updateSettingsSnapshots } = await import('../lib/settings-providers.js')
  const cases = [
    { method: 'managed.updateAccount', payload: { provider: 'codearts', accountId: 'a', patch: { nickname: '新备注' } }, catalog: false },
    { method: 'managed.updateAccount', payload: { provider: 'codearts', accountId: 'a', patch: { enabled: false } }, catalog: true },
    { method: 'managed.updateAccount', payload: { provider: 'qwenwork', accountId: 'a', patch: { dataPolicyAgreed: true } }, catalog: true },
    { method: 'managed.setEnabled', payload: { provider: 'codearts', enabled: false }, catalog: true },
  ]
  for (const item of cases) {
    const touched = []
    await updateSettingsSnapshots({ changed(key) { touched.push(key); return Promise.resolve() } },
      item.method, item.payload, { provider: item.payload.provider, id: 'a', name: '新备注', enabled: false, registered: false, dataPolicyAgreed: true })
    assert.equal(touched.includes(`${item.payload.provider}/managed.models`), item.catalog, item.method)
  }
})

test('WorkBuddy 写操作拒绝跨 Origin 请求，管理器与后端都不会被触达', async () => {
  const f = fixture()
  try {
    // snapshot 名为读，但 token 续期会落盘凭据，所以四个方法都在写门禁里。
    for (const method of ['workbuddy.login', 'workbuddy.logout', 'workbuddy.checkin', 'workbuddy.snapshot', 'workbuddy.setEnabled', 'managed.routeCheck', 'provider.setEnabled']) {
      const response = await f.route.fetch(new Request('http://dsh.internal/api/unified-router', {
        method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body: JSON.stringify({ type: 'client-request', rpcId: `wb-${method}`, method: 'unified-router', payload: { method, payload: { provider: 'workbuddy' } } }),
      }))
      const body = await response.json()
      assert.equal(body.result.ok, false, `${method} 必须被写门禁拦下`)
      assert.equal(body.result.error.code, 'unified-router/forbidden', method)
      assert.deepEqual(body.result.error.details, {}, '失败信封须符合 DSH 客户端 RPC 协议')
    }
    // 跨 Origin 在到达管理器之前就返回：没走到快照（未登录时会正常返回 ok）也没到渠道后端。
    assert.equal(f.calls.length, 0)
  } finally { f.dispose() }
})

test('WorkBuddy 无账号时快照经真实管理器返回空账户列表', async () => {
  const f = fixture()
  try {
    // fixture 的 credentials 是空对象：管理器读不到账号索引与旧单账号引用，
    // 按空账号处理，不抛错、不去碰渠道后端。
    const body = await f.call('workbuddy.snapshot', { provider: 'workbuddy' })
    assert.equal(body.result.ok, true)
    const value = body.result.value
    assert.deepEqual(value.accounts, [])
    assert.equal(value.loginUrl, '')
    assert.equal(f.calls.length, 0)
  } finally { f.dispose() }
})

test('WorkBuddy 带 accountId 的方法不触发账号池归属检查', async () => {
  const f = fixture()
  try {
    // 陷阱：guardedRpc 对带 accountId 的方法会先 raw('account.list') 验证归属，
    // 而 WorkBuddy 的账号不在 channel-pack 账号池里——未豁免时 checkin/logout 必然失败。
    for (const method of ['workbuddy.checkin', 'workbuddy.logout', 'workbuddy.models']) {
      const body = await f.call(method, { provider: 'workbuddy', accountId: 'workbuddy-aaaaaaaa' })
      // 管理器本身不认这个账号（索引为空）而失败，但**没有**去问账号池。
      assert.equal(body.result.ok, false, method)
      assert.equal(body.result.error.code, 'unified-router/operation-failed', method)
    }
    assert.equal(f.calls.some(c => c.method === 'account.list'), false, '不得为 WorkBuddy 调用 account.list')
  } finally { f.dispose() }
})

test('宿主后台按分钟采集，删除后的旧请求不能复活账号', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-snapshots-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
  t.mock.timers.enable({ apis: ['setInterval'] })
  const key = 'fixture/account.list'
  let count = 0
  let finish
  const stalled = new Promise(resolve => { finish = resolve })
  const resource = {
    restore: value => value,
    async collect() {
      count++
      if (count === 2) return stalled
      return { accounts: count === 1 ? [{ id: 'old' }] : [] }
    },
  }
  const snapshots = createSettingsSnapshots(join(dir, 'settings.json'), new Map([[key, resource]]))
  try {
    await snapshots.refresh([key])
    assert.deepEqual((await snapshots.read(key)).value.accounts, [{ id: 'old' }])
    t.mock.timers.tick(SNAPSHOT_INTERVAL_MS)
    await Promise.resolve()
    assert.equal(count, 2)
    assert.deepEqual((await snapshots.read(key)).value.accounts, [{ id: 'old' }], '上游挂起时仍可读上次快照')
    await snapshots.changed(key, () => ({ accounts: [] }))
    finish({ accounts: [{ id: 'old' }] })
    await snapshots.refresh([key])
    assert.equal(count, 3)
    assert.deepEqual((await snapshots.read(key)).value.accounts, [])
    const first = await snapshots.readAll()
    assert.deepEqual((await snapshots.readAll(first.cursor)).entries, null)
  } finally { finish({ accounts: [] }); snapshots.dispose() }
})

test('设置读取只读宿主快照，失败保留独立账号的上次额度，重启可恢复', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-snapshots-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const snapshotFile = join(dir, 'settings.json')
  let mode = 'offline'
  const live = fixture({
    autoCollect: true, snapshotFile,
    async balance({ provider }) {
      if (provider !== 'raccoon') return { ok: true, value: { accounts: [] } }
      if (mode === 'offline') return { ok: false }
      return { ok: true, value: { accounts: mode === 'partial'
        ? [{ accountId: 'a', balance: null, error: 'upstream secret=NEVER_DISPLAY' }]
        : [{ accountId: 'a', balance: { total: 420, packages: [] } }] } }
    },
  })
  const read = host => host.call('credits.balances', { provider: 'raccoon', snapshot: true })
  const until = async callback => {
    for (let i = 0; i < 100; i++) {
      const value = await callback()
      if (value) return value
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('快照未完成')
  }
  try {
    await until(async () => (await read(live)).result.value.snapshot.stale)
    mode = 'online'
    assert.equal((await live.call('settings.refresh', { provider: 'raccoon' })).result.ok, true)
    await until(async () => (await read(live)).result.value.accounts?.[0]?.balance?.total === 420)
    const upstreamCalls = live.calls.filter(call => call.method === 'credits.balances' && call.payload.provider === 'raccoon').length
    const stored = await live.call('settings.snapshot', {})
    const accounts = stored.result.value.entries['raccoon/account.list'].value.accounts
    assert.equal(accounts[0].id, 'a')
    assert.doesNotMatch(JSON.stringify(stored), /NEVER_DISPLAY|PRIVATE_REF|PRIVATE_REFRESH|loginUrl/)
    await read(live)
    assert.equal(live.calls.filter(call => call.method === 'credits.balances' && call.payload.provider === 'raccoon').length, upstreamCalls)
    mode = 'partial'
    assert.equal((await live.call('settings.refresh', { provider: 'raccoon' })).result.ok, true)
    const cached = await until(async () => {
      try {
        const saved = JSON.parse(await readFile(snapshotFile, 'utf8'))
        return saved.entries['raccoon/credits.balances'].value.accounts[0].error ? saved : null
      } catch { return null }
    })
    assert.equal(cached.entries['raccoon/credits.balances'].value.accounts[0].balance.total, 420)
    assert.doesNotMatch(JSON.stringify(cached), /NEVER_DISPLAY|PRIVATE_REF|PRIVATE_REFRESH|loginUrl/)
  } finally { live.dispose() }
  const reopened = fixture({ snapshotFile })
  try {
    assert.equal((await read(reopened)).result.value.accounts[0].balance.total, 420)
    assert.equal(reopened.calls.length, 0)
  } finally { reopened.dispose() }
})

test('自动签到共用逐账号持久记录，手动并发和重启都不会重复提交', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-checkin-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let resume
  let started
  const startedClaim = new Promise(resolve => { started = resolve })
  const claimResponse = new Promise(resolve => { resume = resolve })
  const calls = []
  const adapters = new Map([['raccoon', {
    list: async () => [{ id: 'first' }, { id: 'second' }],
    async claim(id) {
      calls.push(id)
      if (id === 'first') { started(); return claimResponse }
      throw new Error('private response')
    },
  }]])
  const options = { dir, adapters, now: () => Date.parse('2026-11-18T07:00:00Z') }
  const first = createDailyCheckin(options)
  const nextHost = createDailyCheckin(options)
  try {
    const automatic = first.tick()
    await startedClaim
    const manual = first.claim('raccoon', 'first')
    // Simulates a plugin reload while the previous host's request is in flight.
    const [pending] = await nextHost.claim('raccoon', 'first')
    assert.equal(pending.outcome.kind, 'pending')
    assert.equal(pending.repeated, true)
    resume({ kind: 'claimed', credit: 20 })
    await automatic
    assert.equal((await manual)[0].outcome.kind, 'claimed')
    assert.equal((await nextHost.claim('raccoon', 'first'))[0].repeated, true)
    await nextHost.tick()
    assert.deepEqual(calls, ['first', 'second'])
    const status = (await nextHost.status()).providers.raccoon
    assert.deepEqual(Object.fromEntries(status.accounts.map(row => [row.accountId, row.kind])), { first: 'claimed', second: 'pending' })
    assert.equal(status.accounts.find(row => row.accountId === 'second').pendingReason, 'no-response')
    assert.doesNotMatch(JSON.stringify(status), /private response/)
  } finally { resume({ kind: 'failed' }); first.dispose(); nextHost.dispose() }
})

test('每日定时任务跨日继续运行，Qoder 在 10:00 港时开始当轮签到', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-checkin-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let clock = Date.parse('2026-11-18T01:59:00Z')
  const calls = []
  const adapters = new Map([['trae', 0], ['qodercn', 10]].map(([provider, resetHour]) => [provider, {
    resetHour,
    list: async () => [{ id: provider }],
    claim: async () => { calls.push(provider); return { kind: 'already-claimed' } },
  }]))
  const checkin = createDailyCheckin({ dir, adapters, now: () => clock })
  try {
    checkin.start(0)
    t.mock.timers.tick(0)
    await checkin.tick()
    assert.deepEqual(calls, ['trae'])
    const [yesterday] = await checkin.claim('qodercn', 'qodercn')
    assert.equal(yesterday.outcome.kind, 'already-claimed')
    assert.equal((await checkin.status()).providers.qodercn.date, '2026-11-17')
    clock += 60_000
    t.mock.timers.tick(60_000)
    await checkin.tick()
    assert.deepEqual(calls, ['trae', 'qodercn', 'qodercn'])
    assert.equal((await checkin.status()).providers.qodercn.date, '2026-11-18')
    clock = Date.parse('2026-11-18T16:01:00Z')
    t.mock.timers.tick(60_000)
    await checkin.tick()
    assert.deepEqual(calls, ['trae', 'qodercn', 'qodercn', 'trae'])
  } finally { checkin.dispose() }
})

test('独立模式使用三个签到渠道（Raccoon 已移除），共用模式由原后端负责共用账号池', () => {
  const managed = new Map([['codearts', { supportsCheckin: true, listAccounts: async () => [] }]])
  const standalone = settingsCheckinAdapters({ standalone: true, managed })
  // 小浣熊每日领取 2026-12-13 整体移除（上游强制人机验证，改由官方 App 领取），
  // 因此不再有 Raccoon 的签到适配器。
  assert.deepEqual([...standalone.keys()], ['qodercn', 'trae', 'workbuddy', 'codearts'])
  assert.deepEqual([...settingsCheckinAdapters({ standalone: false }).keys()], ['workbuddy'])
  assert.deepEqual(
    Object.fromEntries([...standalone.entries()].map(([id, a]) => [id, { claimMethod: a.claimMethod ?? null, claimShape: a.claimShape ?? null, writeMethod: a.writeMethod }])),
    {
      qodercn: { claimMethod: 'credits.claimAll', claimShape: 'results', writeMethod: 'credits.claimAll' },
      trae: { claimMethod: 'credits.claimAll', claimShape: 'results', writeMethod: 'credits.claimAll' },
      workbuddy: { claimMethod: 'workbuddy.checkin', claimShape: 'single', writeMethod: 'workbuddy.checkin' },
      codearts: { claimMethod: 'managed.checkin', claimShape: 'single', writeMethod: 'managed.checkin' },
    },
  )
})

test('独立模式签到名单过滤停用账号，只读状态查询不受影响', async () => {
  const rpc = async (method, payload) => {
    assert.equal(method, 'account.list')
    return { accounts: [
      { id: 'enabled', provider: payload.provider, nickname: '启用', enabled: true },
      { id: 'disabled', provider: payload.provider, nickname: '停用', enabled: false },
    ] }
  }
  const adapters = settingsCheckinAdapters({ standalone: true, rpc, workbuddy: {}, managed: new Map() })
  assert.deepEqual(await adapters.get('trae').list(), [{ id: 'enabled', name: '启用' }])
  // 小浣熊每日领取已移除：不再注册签到适配器。
  assert.equal(adapters.has('raccoon'), false)
})

test('只读预检暂不可领：自动当日停手，手动触发才重试，提交成功后停止', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-checkin-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let clock = Date.parse('2026-11-18T03:00:00Z')
  let calls = 0
  const adapters = new Map([['qodercn', {
    resetHour: 10,
    list: async () => [{ id: 'account' }],
    claim: async () => ++calls === 1 ? { kind: 'inactive', unsubmitted: true } : { kind: 'claimed' },
  }]])
  const checkin = createDailyCheckin({ dir, adapters, now: () => clock })
  try {
    await checkin.tick()
    assert.deepEqual((await checkin.status()).providers.qodercn.accounts, [{ accountId: 'account', kind: 'inactive', retryable: true }])
    clock += 60_000
    await checkin.tick()
    assert.equal(calls, 1)
    clock += 15 * 60_000
    await checkin.tick()
    await checkin.tick()
    assert.equal(calls, 1, '退避到期自动路径也不重试')
    // 手动触发 → 重试成功，此后自动/手动都不再提交。
    await checkin.claim('qodercn', 'account')
    assert.equal(calls, 2)
    assert.deepEqual((await checkin.status()).providers.qodercn.accounts, [{ accountId: 'account', kind: 'claimed', pendingReason: 'response-unconfirmed', retryable: false }])
  } finally { checkin.dispose() }
})

test('settings.refresh 的 wait=true 等待本轮采集完成才返回', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-refresh-wait-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const snapshotFile = join(dir, 'settings.json')
  let release
  const gate = new Promise(resolve => { release = resolve })
  const host = fixture({
    snapshotFile,
    async balance() {
      await gate
      return { ok: true, value: { accounts: [] } }
    },
  })
  try {
    const pending = host.call('settings.refresh', { provider: 'raccoon', wait: true })
    let settled = false
    void pending.then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(settled, false, '采集未完成时不应提前返回')
    release()
    assert.equal((await pending).result.ok, true)
    assert.ok(host.calls.some(call => call.method === 'credits.balances'))
  } finally {
    release()
    host.dispose()
  }
})

test('页头全量刷新只采集当前渠道；等待额度和真实目录，权限检查仍生效', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-full-refresh-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 }))
  let total = 19, requested = []
  let modelsLevel = 'cached'
  let release
  let waitUsage = Promise.resolve()
  const host = fixture({
    snapshotFile: join(dir, 'settings.json'),
    testDeps: {
      managedProviderIds: ['codearts', 'qwenwork'],
      createManagedManager(_ctx, spec) {
        return {
          async call(method) {
            requested.push([spec.id, method])
            assert.equal(method, 'managed.refreshModels')
            return { provider: spec.id, source: modelsLevel, models: [{ id: 'fixture' }] }
          },
          async collectSnapshot() {
            requested.push([spec.id, 'usage'])
            await waitUsage
            return { accounts: [{ id: 'fixture-a', signedIn: true, plan: 'Pro', balance: total }] }
          },
          dispose() {},
        }
      },
    },
  })
  try {
    const payload = { provider: 'qwenwork', full: true, wait: true }
    waitUsage = new Promise(resolve => { release = resolve })
    const result = host.call('settings.refresh', payload)
    let settled = false
    void result.then(() => { settled = true })
    for (let n = 0; n < 100 && requested.length < 2; n++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(settled, false)
    assert.deepEqual(requested.sort(), [['qwenwork', 'managed.refreshModels'], ['qwenwork', 'usage']])
    release()
    const partial = (await result).result
    assert.equal(partial.ok, true)
    assert.ok(partial.value.failed >= 1, '缓存目录不能报完整成功')
    assert.equal((await host.call('managed.snapshot', { provider: 'qwenwork', snapshot: true })).result.value.accounts[0].plan, 'Pro')

    total = 27
    modelsLevel = 'remote'
    requested = []
    const next = await host.call('settings.refresh', payload)
    assert.equal(next.result.ok, true)
    assert.deepEqual(requested.sort(), [['qwenwork', 'managed.refreshModels'], ['qwenwork', 'usage']])
    const latest = (await host.call('managed.snapshot', { provider: 'qwenwork', snapshot: true })).result.value
    assert.equal(latest.accounts[0].balance, 27)

    const crossOrigin = await host.route.fetch(new Request('http://dsh.internal/api/unified-router', {
      method: 'POST', headers: { origin: 'http://not-dsh.internal', 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'forbidden', method: 'unified-router', payload: { method: 'settings.refresh', payload } }),
    }))
    assert.equal((await crossOrigin.json()).result.error.code, 'unified-router/forbidden')
    assert.equal(requested.length, 2)
  } finally { release?.(); host.dispose() }
})

test('常规采集已经在途时，页头刷新仍开启真正的新采集', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-current-refresh-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 }))
  const flags = []
  let began, finish
  const running = new Promise(resolve => { began = resolve })
  const blocked = new Promise(resolve => { finish = resolve })
  const snapshots = createSettingsSnapshots(join(dir, 'settings.json'), new Map([['fixture', {
    restore: value => value,
    async collect(_signal, { fresh }) {
      flags.push(fresh)
      if (!fresh) { began(); await blocked }
      return { fresh }
    },
  }]]))
  try {
    const prior = snapshots.refresh(['fixture'])
    await running
    const manual = snapshots.refreshFresh(['fixture'])
    finish()
    await Promise.all([prior, manual])
    assert.deepEqual(flags, [false, true])
    assert.deepEqual(snapshots.peek('fixture').value, { fresh: true })
  } finally { finish(); snapshots.dispose() }
})

// ---- 有效媒体 provider 名单（P2-0）：语义 = 已注册（mounted），贯通直接 RPC / 快照 / 写后补丁 ----

const MEDIA_RESOURCE = 'automation/automation.status'
const NO_MEDIA = { image: [], audio: [], video: [] }
const mediaEntry = (id, modalities) => ({ id, title: id, modalities, resolveContexts: async () => [], isEnabled: () => true })
const imageEntry = id => ({ id, title: id, image: { models: ['m'], sizes: ['1K'], ratios: ['1:1'], request: () => ({}) }, resolveKey: async () => 'k' })
async function tempHost(t, options) {
  const dir = await mkdtemp(join(tmpdir(), 'router-media-providers-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  return fixture({ snapshotFile: join(dir, 'settings.json'), ...options, testDeps: { automationFile: join(dir, 'automation.json'), ...options?.testDeps } })
}
const waitFor = async check => {
  for (let i = 0; i < 300; i++) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('等待条件超时')
}

test('有效媒体名单（共用模式）：RPC 回包、写后回包与快照一致；按注册表实际条目入选，pack 渠道与未声明能力位的渠道不进名单', async t => {
  const host = await tempHost(t)
  const release = [
    registerMediaEntry(mediaEntry('agnes', { audio: false, video: true })),
    registerMediaEntry(mediaEntry('unisound', { audio: true, video: false })),
    // pack 渠道：共用模式下由原插件管理，注册了条目也不进名单。
    registerMediaEntry(mediaEntry('trae', { audio: true, video: true })),
    // 注册了但规格未声明媒体能力位（能力位未探针前保持关闭）→ 不进名单。
    registerMediaEntry(mediaEntry('qianfan', { audio: true, video: false })),
    registerImageProvider(imageEntry('bailian')),
  ]
  const expected = { image: ['bailian'], audio: ['unisound'], video: ['agnes'] }
  try {
    assert.deepEqual(listMediaProviders().map(entry => entry.id).sort(), ['agnes', 'qianfan', 'trae', 'unisound'])
    assert.deepEqual(listImageProviders().map(provider => provider.id), ['bailian'])
    assert.deepEqual((await host.call('automation.status', {})).result.value.mediaProviders, expected)
    assert.deepEqual((await host.call('automation.setConfig', { autoCheckin: true })).result.value.mediaProviders, expected)
    assert.deepEqual((await host.call('settings.snapshot', {})).result.value.entries[MEDIA_RESOURCE].value.mediaProviders, expected)
  } finally {
    for (const dispose of release.reverse()) dispose()
    host.dispose()
  }
  assert.deepEqual(listMediaProviders(), [])
  assert.deepEqual(listImageProviders(), [])
})

test('名单 restore 与写后补丁都注入当前 live 值：旧快照不得把未挂载显示成已挂载，也不得把已挂载显示成未挂载', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-media-restore-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const snapshotFile = join(dir, 'settings.json')
  // 磁盘上的旧快照带着一份早于本次装配的名单。
  await writeFile(snapshotFile, JSON.stringify({ version: 1, entries: {
    [MEDIA_RESOURCE]: { at: Date.now(), value: { config: { autoCheckin: true }, mediaProviders: { image: ['bailian'], audio: [], video: ['agnes'] } } },
  } }))
  const automationFile = join(dir, 'automation.json')
  const host = fixture({ snapshotFile, testDeps: { automationFile } })
  try {
    // 当前注册表为空：旧快照里的 bailian / agnes 不能被当成已挂载。
    const restored = (await host.call('settings.snapshot', {})).result.value.entries[MEDIA_RESOURCE].value
    assert.deepEqual(restored.mediaProviders, NO_MEDIA)
    assert.equal(restored.config.autoCheckin, true)

    // 注册后写一次配置：写后补丁立即带上 live 名单，不等下一轮定时采集。
    const releaseVideo = registerMediaEntry(mediaEntry('agnes', { video: true }))
    try {
      const written = await host.call('automation.setConfig', { autoCheckin: false })
      assert.deepEqual(written.result.value.mediaProviders, { image: [], audio: [], video: ['agnes'] })
      assert.deepEqual((await host.call('settings.snapshot', {})).result.value.entries[MEDIA_RESOURCE].value.mediaProviders, { image: [], audio: [], video: ['agnes'] })
    } finally { releaseVideo() }
    // 注销后（账号移除 / 换 Key 重建）：同样不得沿用上一份名单。
    await host.call('automation.setConfig', { autoCheckin: true })
    assert.deepEqual((await host.call('settings.snapshot', {})).result.value.entries[MEDIA_RESOURCE].value.mediaProviders, NO_MEDIA)
  } finally { host.dispose() }
})

test('额度推送不消费有效媒体名单：媒体 provider 注册前后推送内容一致，payload 不含 mediaProviders', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-media-ingest-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const snapshotFile = join(dir, 'settings.json'), at = Date.now()
  await writeFile(snapshotFile, JSON.stringify({ version: 1, entries: {
    'qwenwork/managed.snapshot': { at, value: { provider: 'qwenwork', accounts: [{ id: 'a', signedIn: true, balance: 42, unit: '积分' }] } },
  } }))
  const ingested = []
  const host = fixture({ snapshotFile, testDeps: { automationFile: join(dir, 'automation.json') }, subUsage: {
    // 第一次回执不确认送达：下一轮仍会重推同一份内容，便于比较名单变化前后的 payload。
    async ingest(payload) { ingested.push(JSON.parse(JSON.stringify(payload))); return { ok: ingested.length > 1 } },
    async revokeIngest() { return { ok: true } },
  } })
  // 推送时间戳每次不同，比较时剔除。
  const content = ({ receivedAt: _receivedAt, ...payload }) => payload
  try {
    await host.call('settings.snapshot', {})
    await host.call('automation.setConfig', { quotaIngest: true })
    await waitFor(() => ingested.length >= 1)
    const before = content(ingested.at(-1))
    assert.ok(before.quotas?.length, '确有额度条目被推送')
    assert.ok(!JSON.stringify(before).includes('mediaProviders'), '额度推送 payload 不带媒体名单')
    const release = [
      registerMediaEntry(mediaEntry('agnes', { video: true })),
      registerImageProvider(imageEntry('bailian')),
    ]
    try {
      const pushed = ingested.length
      await host.call('automation.setConfig', { autoCheckin: false })
      await waitFor(() => ingested.length > pushed)
      assert.deepEqual(content(ingested.at(-1)), before, '名单变化不改变额度推送内容')
    } finally { for (const dispose of release) dispose() }
  } finally { host.dispose() }
})

test('独立后端挂载收到宿主侧媒体注入：注册表入口与 image_generate 同源；规格未声明能力位时闸门恒为 false', async t => {
  let options
  const host = await tempHost(t, { backend: 'standalone', testDeps: {
    loadBackend: async () => ({
      startRaccoonLoopbackLogin() {},
      mountBackend(_host, _onRpc, injected) { options = injected; return { listAccountsByProvider: () => [] } },
    }),
  } })
  try {
    await waitFor(() => options?.media)
    assert.equal(typeof options.media.registerImageProvider, 'function')
    assert.equal(typeof options.media.isMediaEnabled, 'function')
    assert.equal(Object.hasOwn(options.media, 'fetchImpl'), false, 'fetchImpl 仅供测试注入，缺省不传（渠道发送器用全局 fetch）')
    await host.call('automation.setConfig', { imageGeneration: true })
    for (const modality of ['image', 'audio', 'video']) {
      assert.equal(options.media.isMediaEnabled(modality), false, `${modality}：能力位未声明 → 闸门关闭`)
    }
    // 注入的入口写进的是宿主模块实例的注册表：image_generate 与有效名单读的是同一张表。
    // 装配期注册表里可能已有渠道骨架登记的条目（如 WorkBuddy 图像，能力位未声明 → 不可用）：
    // 只比较本次注入新增的条目，并确认那些既有条目同样不进名单。
    const preexisting = new Set(listImageProviders().map(provider => provider.id))
    const added = () => listImageProviders().map(provider => provider.id).filter(id => !preexisting.has(id))
    let contextReads = 0
    const dispose = options.media.registerImageProvider({ id: 'trae', title: 'TRAE',
      image: { models: ['m'], sizes: ['2K'], ratios: ['1:1'], execute: async () => ({ bytes: Buffer.alloc(0) }) },
      resolveContext: async () => { contextReads += 1; return { id: 'acct-1' } }, isEnabled: () => options.media.isMediaEnabled('image') })
    try {
      assert.deepEqual(added(), ['trae'])
      assert.deepEqual(await listUsableImageProviders(), [], '闸门关闭 → 条目不可用（含装配期既有的骨架条目）')
      assert.equal(contextReads, 0, '闸门关闭时不解析账号上下文（不读凭据）')
      assert.deepEqual((await host.call('automation.status', {})).result.value.mediaProviders, NO_MEDIA, '规格未声明能力位 → 不进名单')
    } finally { dispose() }
    assert.deepEqual(added(), [], '注销函数只撤销本次注入的条目，不动装配期既有条目')
    assert.deepEqual(listImageProviders().map(provider => provider.id).sort(), [...preexisting].sort())
  } finally { host.dispose() }
})

test('独立后端媒体闸门与候选（能力来源经测试注入）：闸门随能力位与全局开关；注入的能力位不进入公开名单', async t => {
  // 注入的能力来源只用来驱动闸门，覆盖「能力位打开之后」的分支；公开名单始终按真实规格投影，
  // 所以本用例对名单的断言是真实规格下的事实（TRAE 未声明媒体能力位 → 名单为空），不是伪装出来的。
  let options
  const host = await tempHost(t, { backend: 'standalone', testDeps: {
    mediaCapabilityOf: id => (id === 'trae' ? { image: true } : undefined),
    loadBackend: async () => ({
      startRaccoonLoopbackLogin() {},
      mountBackend(_host, _onRpc, injected) { options = injected; return { listAccountsByProvider: () => [] } },
    }),
  } })
  try {
    await waitFor(() => options?.media)
    assert.equal(channelSpec('trae').capabilities.media, undefined, '真实规格：TRAE 的媒体能力位未声明')
    assert.equal(options.media.isMediaEnabled('image'), false, '能力位已声明但全局图像开关关闭')
    assert.equal(options.media.isMediaEnabled('video'), false, '未声明的模态恒为 false')
    await host.call('automation.setConfig', { imageGeneration: true })
    assert.equal(options.media.isMediaEnabled('image'), true)
    const dispose = options.media.registerImageProvider({ id: 'trae', title: 'TRAE',
      image: { models: ['m'], sizes: ['2K'], ratios: ['1:1'], execute: async () => ({ bytes: Buffer.alloc(0) }) },
      resolveContext: async () => ({ id: 'acct-1' }), isEnabled: () => options.media.isMediaEnabled('image') })
    try {
      assert.deepEqual((await listUsableImageProviders()).map(provider => provider.id), ['trae'], '闸门打开 → 条目进入候选')
      // 公开名单不受测试注入影响：RPC 回包与快照都按真实规格投影，能力位未声明的渠道不进名单。
      const status = await host.call('automation.status', {})
      assert.deepEqual(status.result.value.mediaProviders, NO_MEDIA, 'RPC 回包：真实规格未声明能力位 → 名单为空')
      const snapshot = await host.call('settings.snapshot', {})
      assert.deepEqual(snapshot.result.value.entries[MEDIA_RESOURCE].value.mediaProviders, NO_MEDIA, '快照同理')
    } finally { dispose() }
  } finally { host.dispose() }
})

test('legacy 图像三渠道经真实登记入口进入有效名单：商汤按别名归一成渠道 id，工具契约里的 provider 不变；RPC 回包与快照一致', async t => {
  const host = await tempHost(t)
  // 与 lib/sensenova.js / apikey-channel 相同的登记入口：条目 id 就是统一生图工具里的 provider。
  const key = async () => 'k'
  const release = [
    registerSenseNovaTools({ resolveKey: key, isEnabled: () => true }),
    registerBailianTools({ resolveKey: key, isEnabled: () => true }),
    registerAgnesTools({ resolveKey: key, isEnabled: () => true }),
  ]
  const expected = { image: ['sensenova-token-plan', 'agnes', 'bailian'], audio: [], video: [] }
  try {
    assert.deepEqual(listImageProviders().map(provider => provider.id), ['sensenova', 'bailian', 'agnes'], '注册表条目 id 不变')
    const usable = await listUsableImageProviders()
    assert.equal(pickImageProvider(usable, 'sensenova/sensenova-u1.6-lite').spec.id, 'sensenova', '工具契约：provider/model 仍用条目 id')
    assert.deepEqual((await host.call('automation.status', {})).result.value.mediaProviders, expected, '直接 RPC 回包按规格渠道 id 列出')
    assert.deepEqual((await host.call('automation.setConfig', { autoCheckin: true })).result.value.mediaProviders, expected, '写后回包一致')
    assert.deepEqual((await host.call('settings.snapshot', {})).result.value.entries[MEDIA_RESOURCE].value.mediaProviders, expected, '快照一致')
  } finally {
    for (const dispose of release.reverse()) dispose()
    host.dispose()
  }
  assert.deepEqual(listImageProviders(), [])
})

test('卸载后迟到的独立后端不再挂载：工具模块加载期间插件已停服', async t => {
  let mounted = 0
  const imageTools = Promise.withResolvers()
  const host = await tempHost(t, { backend: 'standalone', testDeps: {
    loadBackend: async () => ({ startRaccoonLoopbackLogin() {}, mountBackend() { mounted += 1; return { listAccountsByProvider: () => [] } } }),
    loadImageTools: () => imageTools.promise,
  } })
  // 让后端模块加载完成，停在等待工具模块的那一步。
  await new Promise(resolve => setTimeout(resolve, 30))
  host.dispose()
  imageTools.resolve({ registerImageProvider: () => () => {} })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(mounted, 0, '停服之后才就绪的后端不得挂载')
})

test('单资源快照 per-key 游标：未变更返回 entry:null，其他资源更新不惊动，自身更新推进', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-per-key-cursor-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  // 1) 直接验证持久化层 per-key 修订隔离：无关资源发布不推进目标资源游标。
  let valA = 'a', valB = 'b'
  const resources = new Map([
    ['a/res', { collect: async () => ({ v: valA }), restore: v => v }],
    ['b/res', { collect: async () => ({ v: valB }), restore: v => v }],
  ])
  const snap = createSettingsSnapshots(join(dir, 'iso.json'), resources, { interval: 60_000 })
  try {
    await snap.refresh(['a/res', 'b/res'])
    const initA = await snap.read('a/res', null)
    assert.deepEqual(initA.entry.value, { v: 'a' })
    valB = 'b2'
    await snap.changed('b/res', () => ({ v: 'b2' }))
    await snap.refresh(['b/res'])
    const afterB = await snap.read('a/res', initA.cursor)
    assert.equal(afterB.cursor, initA.cursor)
    assert.equal(afterB.entry, null)
    valA = 'a2'
    await snap.changed('a/res', () => ({ v: 'a2' }))
    await snap.refresh(['a/res'])
    const afterA = await snap.read('a/res', initA.cursor)
    assert.notEqual(afterA.cursor, initA.cursor)
    assert.deepEqual(afterA.entry.value, { v: 'a2' })
    assert.equal('cursor' in (await snap.read('a/res')), false)
  } finally { snap.dispose() }
  // 2) 验证宿主 RPC settings.snapshot 单资源游标透传与向后兼容。
  const host = fixture({ snapshotFile: join(dir, 'settings.json'), testDeps: { automationFile: join(dir, 'automation.json') } })
  try {
    // 等待启动期 WorkBuddy 等异步初始化触发的 onMediaChanged 快照刷新落定，避免与首读竞态。
    await host.call('workbuddy.snapshot', { provider: 'workbuddy' })
    await host.call('settings.refresh', { provider: 'workbuddy', wait: true })
    const first = (await host.call('settings.snapshot', { resource: 'automation.status', provider: 'automation', cursor: null })).result.value
    assert.equal(typeof first.cursor, 'string')
    const same = (await host.call('settings.snapshot', { resource: 'automation.status', provider: 'automation', cursor: first.cursor })).result.value
    assert.equal(same.cursor, first.cursor)
    assert.equal(same.entry, null)
    await host.call('automation.setConfig', { webSearch: true })
    const afterSelf = (await host.call('settings.snapshot', { resource: 'automation.status', provider: 'automation', cursor: first.cursor })).result.value
    assert.notEqual(afterSelf.cursor, first.cursor)
    assert.equal(afterSelf.entry.value.config.webSearch, true)
    const legacy = (await host.call('settings.snapshot', { resource: 'automation.status', provider: 'automation' })).result.value
    assert.equal(legacy.value.config.webSearch, true)
    assert.equal('cursor' in legacy, false)
  } finally { host.dispose() }
})

test('model.params 带 snapshot:true 时 standalone 返回 contextQuickWrite:true，shared 模式不返回', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-params-snap-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const seeded = { version: 1, entries: {
    'qodercn/model.params': { at: 100, stale: false, value: { provider: 'qodercn', params: { m1: { contextWindow: 256_000 } } } },
  } }
  const standaloneFile = join(dir, 'standalone.json')
  const sharedFile = join(dir, 'shared.json')
  await writeFile(standaloneFile, JSON.stringify(seeded))
  await writeFile(sharedFile, JSON.stringify(seeded))
  const standalone = fixture({
    backend: 'standalone',
    snapshotFile: standaloneFile,
    testDeps: { loadBackend: async () => ({ startRaccoonLoopbackLogin() {}, mountBackend() { return { listAccountsByProvider: () => [] } } }) },
  })
  const shared = fixture({ backend: 'shared', snapshotFile: sharedFile })
  try {
    const a = (await standalone.call('model.params', { provider: 'qodercn', snapshot: true })).result.value
    assert.equal(a.contextQuickWrite, true)
    assert.equal(a.snapshot.at, 100)
    const b = (await shared.call('model.params', { provider: 'qodercn', snapshot: true })).result.value
    assert.equal('contextQuickWrite' in b, false)
    assert.equal(b.snapshot.at, 100)
  } finally { standalone.dispose(); shared.dispose() }
})

test('冷启动恢复 automation.status 时同步对齐磁盘上的 decisionProviders 与最新 automation.json', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-decision-restore-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const snapshotFile = join(dir, 'settings.json')
  const automationFile = join(dir, 'automation.json')
  await writeFile(automationFile, JSON.stringify({
    version: 1,
    global: { decision: false },
    providers: { agnes: { decision: true, decisionModel: 'agnes-sys1-1.0' }, antmaas: { decision: false, decisionModel: 'lingdt-decision-1.1-27b' } },
  }))
  await writeFile(snapshotFile, JSON.stringify({ version: 1, entries: {
    'automation/automation.status': { at: 500, stale: false, value: {
      config: {}, tasks: {}, quotaProviders: [], unifiedModelProviders: [],
      decisionProviders: [
        { provider: 'agnes', title: 'Agnes', models: ['agnes-sys1-1.0'], model: 'agnes-sys1-1.0', enabled: false, hasKey: true, available: false },
        { provider: 'antmaas', title: 'Ant', models: ['lingdt-decision-1.1-4b'], model: 'lingdt-decision-1.1-4b', enabled: true, hasKey: true, available: true },
      ],
    } },
  } }))
  const host = fixture({ snapshotFile, testDeps: { automationFile } })
  try {
    const restored = (await host.call('settings.snapshot', { resource: 'automation.status', provider: 'automation' })).result.value.value
    const agnes = restored.decisionProviders.find(row => row.provider === 'agnes')
    const antmaas = restored.decisionProviders.find(row => row.provider === 'antmaas')
    assert.deepEqual([agnes.enabled, agnes.hasKey, agnes.available], [true, true, true])
    assert.deepEqual([antmaas.enabled, antmaas.hasKey, antmaas.available, antmaas.model], [false, true, false, 'lingdt-decision-1.1-27b'])
  } finally { host.dispose() }
})
