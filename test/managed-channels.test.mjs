import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { createManagedAdapter, toManagedModelDescriptor } from '../lib/managed-llm.js'
import { astudioSpec, parseAStudioCatalog, sanitizeAStudioCredential } from '../lib/managed-providers/astudio.js'
import { createHash, createVerify, generateKeyPairSync } from 'node:crypto'
import { applyCodeArtsThinkingVariants, codeartsSpec, createDpopJwt, signHuaweiRequest, parseCodeArtsBuiltinModels, mergeConsecutiveTurns, sanitizeCodeArtsCredential, __testing as codeartsTesting } from '../lib/managed-providers/codearts.js'
import { acquireCodeArtsStream, codeArtsStreamGateStats } from '../lib/managed-providers/codearts-gate.js'
import { nextChinaMidnight } from '../lib/quota-evidence.js'

test('CodeArts none is selectable without losing the declared wire value', () => {
  const [row] = applyCodeArtsThinkingVariants([{ id: 'example', name: 'Example' }], {
    example: { strengths: ['none', 'high', 'unknown'], default_strength: 'none' },
  })
  assert.deepEqual(row.efforts, ['off', 'high'])
  assert.equal(row.defaultEffort, 'off')
  assert.equal(row.meta.offEffortWire, 'none')
})
import { MANAGED_PROVIDERS, MANAGED_PROVIDER_IDS, managedProvider } from '../lib/managed-providers/index.js'
import { MANAGED_PROVIDER_IDS as rpcManagedIds } from '../lib/rpc.js'
import { channelSpec, RETIRED_CHANNEL_IDS } from '../lib/channel-specs.js'

test('码道兼容累计正文和旧版增量，标准帧与用量原样保留', async () => {
  const { normalizeCodeArtsStream } = await import('../lib/managed-providers/codearts-stream.js')
  const model = 'openpangu-2.0-flash'
  const source = frames => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream', 'content-length': '100' } })
  const read = async response => (await normalizeCodeArtsStream(response, { model }).text()).trim().split('\n\n')
    .map(line => line.slice(6)).map(data => data === '[DONE]' ? data : JSON.parse(data))
  const legacy = await read(source([{ type: 'answer' }, { text: '你' }, { text: '你好' }, { text: '你好' },
    { delta: { content: '！' } }, { text: '[DONE]', error_code: '0' }]))
  assert.deepEqual(legacy.slice(0, 3).map(event => event.choices[0].delta.content), ['你', '好', '！'])
  assert.equal(legacy.at(-2).choices[0].finish_reason, 'stop')
  assert.equal(legacy.at(-1), '[DONE]')
  const standard = [{ model, choices: [{ index: 0, delta: { content: '你好', reasoning_content: '思考' }, finish_reason: 'stop' }] },
    { model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 4 } }]
  assert.deepEqual(await read(source(standard)), standard)
  const failed = await read(source([{ error_code: 'fixture-error', error_msg: 'raw fixture' }, { text: '[DONE]' }]))
  assert.equal(failed.length, 1)
  assert.match(failed[0].error.message, /CodeArts/)
  assert.doesNotMatch(failed[0].error.message, /raw fixture/)
})

test('码道完整消息中的 Context7 工具调用：JSON 和 SSE 都可还原给 PiAi', async () => {
  const { normalizeCodeArtsStream } = await import('../lib/managed-providers/codearts-stream.js')
  const model = 'openpangu-2.0-flash'
  const call = { id: 'call_fixture', type: 'function', function: { name: 'mcp__context7__resolve-library-id', arguments: '{}' } }
  const message = { role: 'assistant', content: null, tool_calls: [call] }
  const object = { model, choices: [{ index: 0, delta: {}, message, finish_reason: 'stop' }], usage: { completion_tokens: 5 } }
  for (const response of [Response.json(object), new Response(`data: ${JSON.stringify(object)}\n\ndata: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } })]) {
    const normalized = normalizeCodeArtsStream(response, { model })
    assert.equal(normalized.headers.get('content-type'), 'text/event-stream')
    const lines = (await normalized.text()).trim().split('\n\n')
    const first = JSON.parse(lines[0].slice(6))
    assert.deepEqual(first.choices[0].delta.tool_calls, [{ ...call, index: 0 }])
    assert.equal(first.choices[0].finish_reason, 'tool_calls')
    assert.deepEqual(first.usage, object.usage)
    assert.equal(lines.at(-1), 'data: [DONE]')
  }
})

test('码道工具增量保留原样，按真实终止帧结束且不重发消息快照', async () => {
  const { normalizeCodeArtsStream } = await import('../lib/managed-providers/codearts-stream.js')
  const model = 'openpangu-2.0-flash'
  const call = { index: 0, id: 'call_fixture', type: 'function', function: { name: 'mcp__context7__query-docs', arguments: '{}' } }
  const delta = { choices: [{ index: 0, delta: { content: '查阅文档', tool_calls: [call] }, finish_reason: null }] }
  const terminal = { choices: [{ index: 0, message: { content: '查阅文档', tool_calls: [call] }, delta: {}, finish_reason: 'other' }] }
  const frames = (end = '') => new Response(`data: ${JSON.stringify(delta)}\n\n${end}`,
    { headers: { 'content-type': 'text/event-stream' } })
  const read = async response => (await normalizeCodeArtsStream(response, { model }).text()).trim().split('\n\n')
  const [original, final] = await read(frames(`data: ${JSON.stringify(terminal)}\n\ndata: [DONE]\n\n`))
  assert.deepEqual(JSON.parse(original.slice(6)), delta)
  assert.deepEqual(JSON.parse(final.slice(6)).choices[0].delta, {})
  assert.equal(JSON.parse(final.slice(6)).choices[0].finish_reason, 'tool_calls')
  const [, finish] = await read(frames('data: [DONE]\n\n'))
  assert.equal(JSON.parse(finish.slice(6)).choices[0].finish_reason, 'tool_calls')
  assert.equal((await read(frames())).length, 1, '没有明确的服务端终止信号，不能合成成功')
})

function memoryHost() {
  const store = new Map()
  const registered = []
  return {
    store,
    registered,
    credentials: {
      async resolve(ref) { return store.has(ref) ? { value: store.get(ref) } : null },
      async set(ref, value) { store.set(ref, value) },
      async delete(ref) { store.delete(ref) },
    },
    llm: {
      registerAdapter(providerIds, adapter) {
        assert.ok(Array.isArray(providerIds) && providerIds.length > 0, 'registerAdapter 第一参必须为非空 providerIds 数组')
        assert.ok(adapter && typeof adapter === 'object', 'registerAdapter 第二参必须为 adapter 对象')
        const entry = { providerIds, adapter }
        registered.push(entry)
        return () => {
          const idx = registered.indexOf(entry)
          if (idx >= 0) registered.splice(idx, 1)
        }
      },
      emitAdaptersUpdated() {},
    },
    get(name) { return this[name] },
  }
}

test('自管注册表与 RPC 同步；停服渠道保留规格但不装配、不清数据', () => {
  assert.deepEqual(MANAGED_PROVIDER_IDS, rpcManagedIds)
  assert.deepEqual(MANAGED_PROVIDERS.map(spec => spec.id), rpcManagedIds)
  for (const spec of MANAGED_PROVIDERS) {
    assert.equal(typeof spec.checkin === 'function', channelSpec(spec.id).claim, spec.id)
    assert.equal(typeof spec.checkinStatus === 'function', channelSpec(spec.id).claim, spec.id)
  }
  for (const id of ['astudio', 'loomy', 'teleagent']) {
    assert.equal(channelSpec(id).registered, false)
    assert.equal(channelSpec(id).card, false)
    assert.equal(managedProvider(id), undefined)
    assert.ok(!RETIRED_CHANNEL_IDS.includes(id))
  }
  for (const id of ['codearts', 'qwenwork', 'minimax-code', 'quwork']) assert.equal(managedProvider(id)?.id, id)
})

test('MiniMax Code：签到绑定不自动开推理，显式开启才发布，模型档位切换进入实际路由', async t => {
  const provider = 'minimax-code', dir = await mkdtemp(join(tmpdir(), 'managed-mcode-route-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const host = memoryHost(), stateFile = join(dir, 'state.json'), modelSettingsFile = join(dir, 'params.json')
  const modelId = 'MiniMax-M4', contextOptions = [400_000, 1_000_000], sent = []
  await writeFile(stateFile, '{}')
  await writeFile(modelSettingsFile, JSON.stringify({ params: { [modelId]: { supportsImage: true, maxTokens: 5, reasoningEffort: 'high', contextWindow: 999999 } } }))
  const manager = createManagedChannelManager(host, {
    id: provider, title: 'MiniMax Code', fallbackModels: [], lockModelSelection: true,
    isKnownModelWindow: managedProvider(provider).isKnownModelWindow,
    async loginWithBrowser() { return { uid: 'fixture', credential: { test: true } } },
    async fetchModels() { return [{ id: modelId, context: 400_000, contextOptions, output: 128_000, attachment: false }] },
    async createTransport(handle, { modelId }) { return { async fetch(input) {
      if (!await handle.isRouteCurrent()) throw new Error('模型设置已变化')
      sent.push([handle.entry.id, modelId, input]); return new Response('fixture text')
    } } },
  }, { stateFile, modelSettingsFile, createAdapter: async ({ selectTransport, rows }) => ({ adapter: { rows, selectTransport } }) })
  t.after(() => manager.dispose())
  const login = await manager.call('managed.login', { provider })
  assert.equal(login.signedIn, true)
  const data = await manager.collectSnapshot()
  assert.equal(data.accounts.length, 1)
  assert.deepEqual([data.enabled, data.registered, data.accounts[0].balance, data.accounts[0].updatedAt], [false, false, null, null])
  assert.equal(host.registered.length, 0)
  const [row] = (await manager.call('managed.models', { provider })).models
  assert.deepEqual([row.contextOptions, row.contextWindow, row.vision, row.params], [contextOptions, 400_000, false, { maxTokens: 5 }])
  const params = value => manager.call('managed.setModelParams', { provider, modelId, params: value })
  for (const patch of [{ contextWindow: 999999 }, { supportsImage: true }, { compat: {} }]) await assert.rejects(params(patch), /上下文/)
  await assert.rejects(params({ reasoningEffort: 'off' }), /模型参数无效/, '目录未声明的思考档位不可写')
  assert.equal((await manager.call('managed.setEnabled', { provider, enabled: true })).registered, true)
  assert.equal(host.registered[0].adapter.rows[0].contextWindow, 400_000)
  await params({ contextWindow: 1_000_000 })
  const { adapter } = host.registered.at(-1)
  const route = await adapter.selectTransport(modelId, {})
  assert.equal(await (await route.fetch(adapter.rows[0].contextWindow)).text(), 'fixture text')
  assert.deepEqual(sent, [[login.id, modelId, 1_000_000]])
  contextOptions.pop() // 官方仍发布 M4，但不再提供用户选定的 1M。
  const [withdrawn] = (await manager.call('managed.refreshModels', { provider })).models
  assert.equal(withdrawn.enabled, true, '保留用户对模型的启用偏好，行仍可编辑')
  assert.deepEqual([withdrawn.contextUnavailable, withdrawn.params.contextWindow, withdrawn.contextOptions], [true, 1_000_000, [400_000]])
  assert.equal(host.registered.length, 0, '不能以默认 400K 发布替代用户选择的 1M')
  await assert.rejects(route.fetch(1_000_000), /模型设置已变化/)
  await params({ contextWindow: 400_000 })
  assert.equal(host.registered[0].adapter.rows[0].contextWindow, 400_000, '显式重选后才恢复注册')
  await assert.rejects(route.fetch(1_000_000), /模型设置已变化/)
  await manager.call('managed.setEnabled', { provider, enabled: false })
  await assert.rejects(async () => route.fetch(1_000_000), /已关闭/)
  assert.equal(sent.length, 1)
})

test('公共模型目录不读取账号凭据；绑定缺失也不会让产品目录消失', async t => {
  const provider = 'minimax-code', host = memoryHost(), accountRef = 'UNIFIED_ROUTER_MINIMAX_CODE_ACCOUNT_ABCDEF'
  host.store.set('UNIFIED_ROUTER_MINIMAX_CODE_ACCOUNTS', JSON.stringify([{ id: 'minimax-code-12345678', credentialRef: accountRef }]))
  let queries = 0, credentialReads = 0
  const resolve = host.credentials.resolve
  host.credentials.resolve = async ref => { if (ref === accountRef) credentialReads++; return resolve(ref) }
  const manager = createManagedChannelManager(host, { ...managedProvider(provider), async fetchModels(handle) {
    assert.equal(handle.entry, null); assert.equal(await handle.getCredential(), null); queries++
    return [{ id: 'MiniMax-M4', name: 'M4', context: 400_000, contextOptions: [400_000], output: 128_000 }]
  } })
  t.after(() => manager.dispose())
  const { models } = await manager.call('managed.models', { provider })
  assert.deepEqual(models.map(row => row.id), ['MiniMax-M4']); assert.equal(queries, 1)
  assert.equal(credentialReads, 0); assert.equal(host.registered.length, 0)
})

test('官方手输码只属于当前进行中的登录；取消与迟到输出不会使它重新出现', async t => {
  const provider = 'minimax-code', loginUrl = 'https://account.minimax.cn/device', loginUserCode = 'ABCD-EFGH'
  let ready, finish, late
  const started = new Promise(resolve => { ready = resolve })
  const manager = createManagedChannelManager(memoryHost(), { id: provider, title: '账号渠道',
    async loginWithBrowser({ onUrl }) {
      late = onUrl; onUrl(loginUrl, loginUserCode); ready()
      return new Promise(resolve => { finish = resolve })
    },
  })
  t.after(() => manager.dispose())
  const controller = new AbortController(), login = manager.call('managed.login', { provider }, controller.signal)
  await started
  assert.deepEqual(manager.getLoginState(), { loginUrl, loginUserCode })
  let snapshot = await manager.collectSnapshot()
  assert.deepEqual([snapshot.loginUrl, snapshot.loginUserCode], ['', undefined])
  const complete = `${loginUrl}?user_code=${loginUserCode}`
  late(complete)
  assert.deepEqual(manager.getLoginState(), { loginUrl: complete })
  snapshot = await manager.collectSnapshot()
  assert.equal(JSON.stringify(snapshot).includes(loginUserCode), false, '带码的完整授权链接也不能进入通用快照')
  controller.abort()
  assert.deepEqual(manager.getLoginState(), { loginUrl: '' }, '不等待 CLI 进程关闭才撤销展示')
  finish(null)
  await assert.rejects(login, { name: 'AbortError' })
  assert.deepEqual(manager.getLoginState(), { loginUrl: '' })
  late(loginUrl, loginUserCode)
  assert.deepEqual(manager.getLoginState(), { loginUrl: '' })
})

test('仅有模型元信息、没有推理传输的规格不会注册到宿主', async t => {
  const provider = 'demo', host = memoryHost()
  let attempts = 0
  const manager = createManagedChannelManager(host, { id: provider, title: 'Demo', fallbackModels: [{ id: 'test-id', name: '测试目录项' }],
    async loginWithBrowser() { return { uid: 'user', credential: { test: true } } },
  }, { createAdapter() { attempts++; return null } })
  t.after(() => manager.dispose())
  await manager.call('managed.login', { provider })
  await manager.call('managed.setEnabled', { provider, enabled: true })
  const snapshot = await manager.collectSnapshot()
  assert.equal(snapshot.enabled, true)
  assert.deepEqual([snapshot.registered, attempts, host.registered.length], [false, 0, 0])
})

test('自管 logout 优先 unset；清理失败恢复索引并可重试', async () => {
  const host = memoryHost()
  const accountId = 'demo-aaaaaaaa', credentialRef = 'UNIFIED_ROUTER_DEMO_ACCOUNT_AAAAAA'
  const rawIndex = JSON.stringify([{ id: accountId, credentialRef, name: '甲', uid: 'u-1' }])
  host.store.set('UNIFIED_ROUTER_DEMO_ACCOUNTS', rawIndex)
  host.store.set(credentialRef, '{"secret":"FIXTURE"}')
  let fail = true
  const unsets = []
  host.credentials.unset = async ref => {
    unsets.push(ref)
    if (fail) throw new Error('fixture unset failure')
    host.store.delete(ref)
  }
  host.credentials.delete = () => assert.fail('有 unset 时不得走 delete/set 空值兜底')
  const manager = createManagedChannelManager(host, { id: 'demo', title: 'Demo', fallbackModels: [] })
  try {
    await assert.rejects(manager.call('managed.logout', { provider: 'demo', accountId }), /退出登录失败/)
    assert.equal(host.store.get('UNIFIED_ROUTER_DEMO_ACCOUNTS'), rawIndex, '清理失败必须恢复原索引，用户才能重试')
    assert.equal(host.store.has(credentialRef), true)
    fail = false
    await manager.call('managed.logout', { provider: 'demo', accountId })
    assert.equal(host.store.has(credentialRef), false)
    assert.deepEqual(JSON.parse(host.store.get('UNIFIED_ROUTER_DEMO_ACCOUNTS')), [])
    assert.deepEqual(unsets, [credentialRef, credentialRef])
  } finally { manager.dispose() }
})

test('自管 logout 中止在途浏览器登录，迟到结果不得建号', async () => {
  const host = memoryHost()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let loginSignal = null
  const spec = {
    id: 'demo', title: 'Demo', fallbackModels: [],
    async parseCredential(raw) { return { uid: raw, credential: { tok: raw } } },
    async loginWithBrowser({ signal }) {
      loginSignal = signal
      entered.resolve()
      await release.promise
      return { uid: 'late-user', credential: { tok: 'late-token' } }
    },
  }
  const manager = createManagedChannelManager(host, spec)
  try {
    const existing = await manager.call('managed.importCredential', { provider: 'demo', credential: 'existing' })
    const pending = manager.call('managed.login', { provider: 'demo' })
    await entered.promise
    await assert.rejects(manager.call('managed.logout', { provider: 'demo', accountId: 'demo-ffffffff' }), /账号已变化/)
    assert.equal(loginSignal.aborted, false, '无效 accountId 不得中止当前登录')
    await manager.call('managed.logout', { provider: 'demo', accountId: existing.id })
    assert.equal(loginSignal.aborted, true, 'logout 必须立即使在途登录信号中止')
    release.resolve()
    await assert.rejects(pending, { name: 'AbortError' })
    assert.deepEqual(await manager.listAccounts(), [], '迟到登录不得重新建号')
  } finally { release.resolve(); manager.dispose() }
})

test('停用账号不参与自管签到/任务，异步返回后也会复核启用状态', async () => {
  const host = memoryHost()
  const disabledId = 'demo-aaaaaaaa', enabledId = 'demo-bbbbbbbb'
  const disabledRef = 'UNIFIED_ROUTER_DEMO_ACCOUNT_AAAAAA', enabledRef = 'UNIFIED_ROUTER_DEMO_ACCOUNT_BBBBBB'
  host.store.set('UNIFIED_ROUTER_DEMO_ACCOUNTS', JSON.stringify([
    { id: disabledId, credentialRef: disabledRef, uid: 'u-1', enabled: false },
    { id: enabledId, credentialRef: enabledRef, uid: 'u-2' },
  ]))
  host.store.set(disabledRef, '{"secret":"A"}')
  host.store.set(enabledRef, '{"secret":"B"}')
  const calls = []
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const spec = {
    id: 'demo', title: 'Demo', fallbackModels: [],
    async checkin() { calls.push('checkin'); entered.resolve(); await release.promise; return { outcome: 'claimed' } },
    async claimRewards() { calls.push('claimRewards'); return { kind: 'claimed' } },
    async completeTasks() { calls.push('completeTasks'); return { kind: 'completed' } },
  }
  const manager = createManagedChannelManager(host, spec)
  try {
    assert.deepEqual((await manager.listAccounts()).map(row => row.id), [enabledId])
    for (const method of ['managed.checkin', 'managed.claimRewards', 'managed.completeTasks']) {
      await assert.rejects(manager.call(method, { provider: 'demo', accountId: disabledId }), /账号已停用/)
    }
    assert.deepEqual(calls, [], '停用账号不得进入任何写操作')
    const pending = manager.call('managed.checkin', { provider: 'demo', accountId: enabledId })
    await entered.promise
    await manager.call('managed.updateAccount', { provider: 'demo', accountId: enabledId, patch: { enabled: false } })
    release.resolve()
    await assert.rejects(pending, /账号已停用/)
  } finally { release.resolve(); manager.dispose() }
})

test('自管管理写操作在真正 POST 前复核账号，停用后不得出站', async () => {
  const host = memoryHost()
  const accountId = 'demo-aaaaaaaa', credentialRef = 'UNIFIED_ROUTER_DEMO_ACCOUNT_AAAAAA'
  host.store.set('UNIFIED_ROUTER_DEMO_ACCOUNTS', JSON.stringify([{ id: accountId, credentialRef, uid: 'u-1' }]))
  host.store.set(credentialRef, '{"secret":"A"}')
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let requests = 0
  const spec = {
    id: 'demo', title: 'Demo', fallbackModels: [],
    async checkin(handle) {
      entered.resolve()
      await release.promise
      return handle.fetch('https://demo.invalid/checkin', { method: 'POST' })
    },
  }
  const manager = createManagedChannelManager(host, spec, {
    fetch: async () => { requests += 1; return Response.json({}) },
  })
  try {
    const pending = manager.call('managed.checkin', { provider: 'demo', accountId })
    await entered.promise
    await manager.call('managed.updateAccount', { provider: 'demo', accountId, patch: { enabled: false } })
    release.resolve()
    await assert.rejects(pending, /停用|移除/)
    assert.equal(requests, 0, '账号停用后不得发出管理写请求')
  } finally { release.resolve(); manager.dispose() }
})

test('自管只读 POST 额度不受停用影响，rotating token 按 entry/ref/CAS 写回但旧代拒绝', async () => {
  const host = memoryHost()
  const accountId = 'demo-aaaaaaaa', credentialRef = 'UNIFIED_ROUTER_DEMO_ACCOUNT_AAAAAA'
  host.store.set('UNIFIED_ROUTER_DEMO_ACCOUNTS', JSON.stringify([{ id: accountId, credentialRef, uid: 'u-1', enabled: false }]))
  host.store.set(credentialRef, '{"tok":"OLD"}')
  let oldHandle = null, requests = 0
  const spec = {
    id: 'demo', title: 'Demo', fallbackModels: [],
    async parseCredential(raw) { return { uid: 'u-1', credential: { tok: raw } } },
    async fetchUsage(handle) {
      oldHandle = handle
      const current = await handle.getCredential()
      assert.equal(await handle.saveCredential({ tok: 'ROTATED' }, current), true)
      const response = await handle.fetch('https://demo.invalid/usage', { method: 'POST' })
      return { signedIn: true, balance: (await response.json()).balance, windows: [] }
    },
  }
  const manager = createManagedChannelManager(host, spec, {
    fetch: async () => { requests += 1; return Response.json({ balance: 7 }) },
  })
  try {
    const snapshot = await manager.collectSnapshot()
    assert.equal(requests, 1, '只读 POST 额度不应因账号停用被拒绝')
    assert.equal(snapshot.accounts[0].enabled, false)
    assert.equal(snapshot.accounts[0].balance, 7)
    assert.equal(JSON.parse(host.store.get(credentialRef)).tok, 'ROTATED')
    await manager.call('managed.importCredential', { provider: 'demo', credential: 'NEW_GENERATION' })
    assert.equal(await oldHandle.saveCredential({ tok: 'STALE_GENERATION' }, { tok: 'ROTATED' }), false)
    assert.equal(JSON.parse(host.store.get(credentialRef)).tok, 'NEW_GENERATION')
  } finally { manager.dispose() }
})

test('自管取消登录的补偿删除核对 upsert 所有权，不误删并发 B 的新凭据', async () => {
  const host = memoryHost()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let catalogCalls = 0
  const spec = {
    id: 'demo', title: 'Demo', fallbackModels: [],
    async parseCredential(raw) { return { uid: 'same-user', credential: { tok: raw } } },
    async fetchModels() {
      catalogCalls += 1
      if (catalogCalls === 1) { entered.resolve(); await release.promise }
      return []
    },
  }
  const manager = createManagedChannelManager(host, spec)
  try {
    const controller = new AbortController()
    const first = manager.call('managed.importCredential', { provider: 'demo', credential: 'A' }, controller.signal)
    await entered.promise
    await manager.call('managed.importCredential', { provider: 'demo', credential: 'B' })
    controller.abort()
    release.resolve()
    await assert.rejects(first, { name: 'AbortError' })
    const rows = JSON.parse(host.store.get('UNIFIED_ROUTER_DEMO_ACCOUNTS'))
    assert.equal(rows.length, 1)
    assert.equal(JSON.parse(host.store.get(rows[0].credentialRef)).tok, 'B')
  } finally { release.resolve(); manager.dispose() }
})

test('自管取消登录清凭据失败时保留禁用待清理行，重试可删且不重新注册', async () => {
  const host = memoryHost(), entered = Promise.withResolvers(), release = Promise.withResolvers()
  let failUnset = true
  const unsets = []
  host.credentials.unset = async ref => {
    unsets.push(ref)
    if (failUnset) throw new Error('fixture unset failure')
    host.store.delete(ref)
  }
  const spec = {
    id: 'demo', title: 'Demo', fallbackModels: [{ id: 'm' }],
    async parseCredential(raw) { return { uid: 'same-user', credential: { tok: raw } } },
    async fetchModels() { entered.resolve(); await release.promise; return [] },
    async createTransport() { return { fetch: async () => new Response('{}') } },
  }
  const manager = createManagedChannelManager(host, spec, {
    createAdapter: async ({ rows, selectTransport }) => ({ adapter: { rows, selectTransport } }),
  })
  try {
    await manager.call('managed.setEnabled', { provider: 'demo', enabled: true })
    const controller = new AbortController()
    const pending = manager.call('managed.importCredential', { provider: 'demo', credential: 'A' }, controller.signal)
    await entered.promise
    controller.abort(); release.resolve()
    await assert.rejects(pending, { name: 'AbortError' })
    const rows = JSON.parse(host.store.get('UNIFIED_ROUTER_DEMO_ACCOUNTS'))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].enabled, false, '清理失败不能恢复取消账号的启用状态')
    assert.equal(rows[0].cleanupPending, true, '失败状态必须持久化以便后续实例重试')
    assert.equal(host.store.has(rows[0].credentialRef), true)
    assert.equal(host.registered.length, 0, '取消后的禁用账号不得重新注册')

    failUnset = false
    const retryManager = createManagedChannelManager(host, spec)
    try {
      const snapshot = await retryManager.collectSnapshot()
      assert.deepEqual(snapshot.accounts, [], '新实例应凭持久待清理标记完成重试')
      assert.equal(host.store.has(rows[0].credentialRef), false)
      assert.deepEqual(JSON.parse(host.store.get('UNIFIED_ROUTER_DEMO_ACCOUNTS')), [])
      assert.deepEqual(unsets, [rows[0].credentialRef, rows[0].credentialRef])
      assert.equal(host.registered.length, 0)
    } finally { retryManager.dispose() }
  } finally { release.resolve(); manager.dispose() }
})

test('dispose 后旧实例的取消补偿按持久提交标记不删新实例同 UID 接管', async () => {
  const host = memoryHost(), entered = Promise.withResolvers(), release = Promise.withResolvers()
  let catalogCalls = 0
  const spec = {
    id: 'demo', title: 'Demo', fallbackModels: [],
    async parseCredential(raw) { return { uid: 'same-user', credential: { tok: raw } } },
    async fetchModels() {
      catalogCalls += 1
      if (catalogCalls === 1) { entered.resolve(); await release.promise }
      return []
    },
  }
  const oldManager = createManagedChannelManager(host, spec)
  const controller = new AbortController()
  const pending = oldManager.call('managed.importCredential', { provider: 'demo', credential: 'A' }, controller.signal)
  let newManager
  try {
    await entered.promise
    const firstRows = JSON.parse(host.store.get('UNIFIED_ROUTER_DEMO_ACCOUNTS'))
    const firstCommit = firstRows[0].commitId
    assert.match(firstCommit, /^[0-9a-f-]{36}$/)
    oldManager.dispose()

    newManager = createManagedChannelManager(host, spec)
    await newManager.call('managed.importCredential', { provider: 'demo', credential: 'B' })
    const rows = JSON.parse(host.store.get('UNIFIED_ROUTER_DEMO_ACCOUNTS'))
    assert.equal(rows.length, 1)
    assert.notEqual(rows[0].commitId, firstCommit, '新实例接管必须生成新的持久所有权标记')
    release.resolve()
    await assert.rejects(pending, /请求已结束/)
    assert.equal(JSON.parse(host.store.get(rows[0].credentialRef)).tok, 'B', '旧实例不能清掉新实例刚接管的凭据')
  } finally { release.resolve(); oldManager.dispose(); newManager?.dispose() }
})

test('跨实例共享队列：旧补偿 unset 等待时新登录排队，不删新号', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-cross-instance-cleanup-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'state.json'), host = memoryHost()
  const catalogEntered = Promise.withResolvers(), releaseCatalog = Promise.withResolvers()
  const unsetEntered = Promise.withResolvers(), releaseUnset = Promise.withResolvers()
  let unsetCalls = 0
  host.credentials.unset = async ref => {
    unsetCalls += 1
    if (unsetCalls === 1) { unsetEntered.resolve(); await releaseUnset.promise }
    host.store.delete(ref)
  }
  let catalogCalls = 0
  const spec = {
    id: 'demo', title: 'Demo', fallbackModels: [],
    async parseCredential(raw) { return { uid: 'same-user', credential: { tok: raw } } },
    async fetchModels() {
      catalogCalls += 1
      if (catalogCalls === 1) { catalogEntered.resolve(); await releaseCatalog.promise }
      return []
    },
  }
  const oldManager = createManagedChannelManager(host, spec, { stateFile })
  const controller = new AbortController()
  const pending = oldManager.call('managed.importCredential', { provider: 'demo', credential: 'A' }, controller.signal)
  let newManager
  try {
    await catalogEntered.promise
    controller.abort(); releaseCatalog.resolve()
    await unsetEntered.promise
    const oldRef = JSON.parse(host.store.get('UNIFIED_ROUTER_DEMO_ACCOUNTS'))[0].credentialRef

    newManager = createManagedChannelManager(host, spec, { stateFile })
    let loginDone = false
    const login = newManager.call('managed.importCredential', { provider: 'demo', credential: 'B' })
      .then(result => { loginDone = true; return result })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(loginDone, false, '旧补偿持有共享队列时，新实例登录必须排队')
    assert.equal(host.store.has(oldRef), true)

    releaseUnset.resolve()
    await assert.rejects(pending, { name: 'AbortError' })
    await login
    const rows = JSON.parse(host.store.get('UNIFIED_ROUTER_DEMO_ACCOUNTS'))
    assert.equal(rows.length, 1)
    assert.notEqual(rows[0].credentialRef, oldRef, '旧行清理完后新登录才创建新引用')
    assert.equal(JSON.parse(host.store.get(rows[0].credentialRef)).tok, 'B')
    assert.equal(host.store.has(oldRef), false)
  } finally {
    releaseCatalog.resolve(); releaseUnset.resolve()
    oldManager.dispose(); newManager?.dispose()
  }
})

test('跨实例共享队列：身份补全读取等待时新实例轮换排队，旧 patch 不回滚令牌', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-cross-instance-patch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'state.json'), host = memoryHost()
  const accountId = 'demo-aaaaaaaa', credentialRef = 'UNIFIED_ROUTER_DEMO_ACCOUNT_AAAAAA'
  host.store.set('UNIFIED_ROUTER_DEMO_ACCOUNTS', JSON.stringify([{ id: accountId, credentialRef, name: '甲', uid: 'u-1' }]))
  host.store.set(credentialRef, '{"tok":"OLD"}')
  let oldHandle
  const spec = {
    id: 'demo', title: 'Demo', fallbackModels: [],
    async parseCredential(raw) { return { uid: 'u-1', credential: { tok: raw } } },
    async fetchUsage(handle) { oldHandle = handle; return { signedIn: true, windows: [] } },
  }
  const oldManager = createManagedChannelManager(host, spec, { stateFile })
  const newManager = createManagedChannelManager(host, spec, { stateFile })
  const readEntered = Promise.withResolvers(), releaseRead = Promise.withResolvers()
  const originalResolve = host.credentials.resolve
  let blockRead = false
  host.credentials.resolve = async ref => {
    if (blockRead && ref === credentialRef) { readEntered.resolve(); await releaseRead.promise }
    return originalResolve(ref)
  }
  try {
    await oldManager.collectSnapshot()
    const current = await oldHandle.getCredential()
    blockRead = true
    const patch = oldHandle.saveCredentialPatch({ realUserID: '77' }, current)
    await readEntered.promise

    let loginDone = false
    const login = newManager.call('managed.importCredential', { provider: 'demo', credential: 'ROTATED_B' })
      .then(result => { loginDone = true; return result })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(loginDone, false, '身份补全的读/比较/写必须与新实例轮换共用队列')

    releaseRead.resolve()
    assert.equal((await patch).realUserID, '77')
    await login
    assert.equal(JSON.parse(host.store.get(credentialRef)).tok, 'ROTATED_B', '旧实例不得在轮换后写回旧令牌')
  } finally {
    blockRead = false; releaseRead.resolve()
    oldManager.dispose(); newManager.dispose()
  }
})

test('cleanupPending 行保持不可用：拒绝启用且不参与选号', async () => {
  const host = memoryHost()
  const pendingId = 'demo-aaaaaaaa', pendingRef = 'UNIFIED_ROUTER_DEMO_ACCOUNT_AAAAAA'
  const readyId = 'demo-bbbbbbbb', readyRef = 'UNIFIED_ROUTER_DEMO_ACCOUNT_BBBBBB'
  host.store.set('UNIFIED_ROUTER_DEMO_ACCOUNTS', JSON.stringify([
    { id: pendingId, credentialRef: pendingRef, name: '待清理', uid: 'pending', enabled: true, cleanupPending: true },
    { id: readyId, credentialRef: readyRef, name: '正常', uid: 'ready', enabled: true },
  ]))
  host.store.set(pendingRef, '{"tok":"PENDING"}')
  host.store.set(readyRef, '{"tok":"READY"}')
  const sent = []
  const spec = {
    id: 'demo', title: 'Demo', fallbackModels: [{ id: 'm' }],
    async parseCredential(raw) { return { uid: 'pending', credential: { tok: raw } } },
    async createTransport(handle) { return { fetch: async () => { sent.push(handle.entry.uid); return new Response('ok') } } },
  }
  const manager = createManagedChannelManager(host, spec, {
    createAdapter: async ({ rows, selectTransport }) => ({ adapter: { rows, selectTransport } }),
  })
  try {
    await assert.rejects(manager.call('managed.updateAccount', { provider: 'demo', accountId: pendingId, patch: { enabled: true } }), /清理/)
    await assert.rejects(manager.call('managed.importCredential', { provider: 'demo', credential: 'NEW' }), /清理/)
    await manager.call('managed.setEnabled', { provider: 'demo', enabled: true })
    const route = await host.registered.at(-1).adapter.selectTransport('m', {})
    assert.equal(route.accountId, readyId)
    await route.fetch()
    assert.deepEqual(sent, ['ready'])
    assert.deepEqual((await manager.listAccounts()).map(row => row.id), [readyId])
  } finally { manager.dispose() }
})

test('千问办公按账号目录真实首发：高余额但无型号、已拒绝、无凭据都不能挡住合格号', async t => {
  const { createBalanceRouting } = await import('../lib/low-balance.js')
  const host = memoryHost(), provider = 'qwenwork', sent = []
  const at = Date.now(), snapshot = { at, value: { accounts: [] } }
  let active = true, seq = 0, blocked = false
  const routing = createBalanceRouting({ read: () => snapshot, enabled: () => active })
  const manager = createManagedChannelManager(host, {
    ...managedProvider(provider), sanitizeCredential: c => c,
    async loginWithBrowser() { return { uid: String(++seq), credential: { uid: String(seq) } } },
    async fetchModels(handle) {
      if (blocked && handle.entry.uid === '3') throw Object.assign(new Error('fixture'), { code: 'data_policy_required' })
      return [{ id: handle.entry.uid === '2' ? 'other' : 'm', name: 'M', rate: 1 }]
    },
    async createTransport(handle) { return { fetch: () => handle.fetch(handle.entry.uid) } },
  }, { ...routing,
    createAdapter: async ({ selectTransport }) => ({ providerIds: [provider], adapter: { selectTransport } }),
    fetch: async uid => { sent.push(uid); return new Response('ok') },
  })
  t.after(() => manager.dispose())
  for (const balance of [12, 999, 70, 80]) {
    const { id } = await manager.call('managed.login', { provider })
    snapshot.value.accounts.push({ id, balance, signedIn: true, updatedAt: at })
  }
  await manager.call('managed.refreshModels', { provider })
  await manager.call('managed.setEnabled', { provider, enabled: true })
  const send = async () => (await host.registered.at(-1).adapter.selectTransport('m', {})).fetch()
  await send()
  assert.deepEqual(sent, ['3'], '不是先发低号或无权号再重试')
  active = false
  await send()
  active = true
  blocked = true
  const { policyBlocked } = await manager.call('managed.refreshModels', { provider })
  assert.deepEqual(policyBlocked, [snapshot.value.accounts[2].id])
  await send()
  const last = JSON.parse(host.store.get('UNIFIED_ROUTER_QWENWORK_ACCOUNTS')).at(-1)
  host.store.delete(last.credentialRef)
  await send()
  assert.deepEqual(sent, ['3', '1', '4', '1'])
  const select = host.registered.at(-1).adapter.selectTransport
  const only = await select('m', {})
  for (let i = 0; i < 5; i++) assert.equal(await only.noteFailure(), false)
  assert.equal((await select('m', {})).accountId, only.accountId, '不能拿已拒绝、无凭据或无型号的账号抵作备号')
})

test('千问办公同意按账号保存，拒绝原因随目录发布，撤回阻止已选请求沿用旧同意', async t => {
  const host = memoryHost(), provider = 'qwenwork'
  let seq = 0, sent = 0
  const spec = {
    id: provider, title: '千问办公', authMethods: ['browser'], sanitizeCredential: c => c,
    async loginWithBrowser() { return { uid: String(++seq), credential: { dataPolicyAgreed: true } } },
    async fetchModels(handle) {
      if (handle.entry.uid === '1' && !handle.entry.dataPolicyAgreed) {
        throw Object.assign(new Error('fixture'), { code: 'data_policy_required' })
      }
      return [{ id: 'model', name: 'model' }]
    },
    async createTransport(handle) { return { fetch: () => handle.fetch('https://fixture.invalid') } },
  }
  const open = () => createManagedChannelManager(host, spec, {
    createAdapter: async ({ selectTransport }) => ({ adapter: { selectTransport } }),
    fetch: async () => { sent++; return Response.json({}) },
  })
  let manager = open()
  t.after(() => manager.dispose())
  const first = await manager.call('managed.login', { provider })
  await manager.call('managed.login', { provider })
  const update = patch => manager.call('managed.updateAccount', { provider, accountId: first.id, patch })
  const choices = async () => (await manager.collectSnapshot()).accounts.map(a => a.dataPolicyAgreed)
  assert.deepEqual(await choices(), [false, false])
  assert.deepEqual((await manager.call('managed.refreshModels', { provider })).policyBlocked, [first.id])
  await assert.rejects(update({ dataPolicyAgreed: 'true' }), /选项无效/)
  assert.equal((await update({ dataPolicyAgreed: true })).dataPolicyAgreed, true)
  await update({ nickname: '新备注' })
  manager.dispose()
  manager = open()
  assert.deepEqual(await choices(), [true, false])
  assert.deepEqual((await manager.call('managed.refreshModels', { provider })).policyBlocked, [])
  await manager.call('managed.setEnabled', { provider, enabled: true })
  const route = await host.registered.at(-1).adapter.selectTransport('model', {})
  assert.equal(route.accountId, first.id)
  await update({ dataPolicyAgreed: false })
  await assert.rejects(route.fetch(), /数据使用偏好已更改/)
  assert.equal(sent, 0)
  assert.deepEqual(await choices(), [false, false])
})

test('自管备注按码点往返，41 个 emoji 不被截断或误报', async () => {
  const host = memoryHost()
  const accountId = 'demo-aaaaaaaa', credentialRef = 'UNIFIED_ROUTER_DEMO_ACCOUNT_AAAAAA'
  host.store.set('UNIFIED_ROUTER_DEMO_ACCOUNTS', JSON.stringify([{ id: accountId, credentialRef, name: '旧备注', uid: 'u-1' }]))
  host.store.set(credentialRef, '{"tok":"FIXTURE"}')
  const manager = createManagedChannelManager(host, { id: 'demo', title: 'Demo', fallbackModels: [] })
  try {
    await assert.rejects(manager.call('managed.updateAccount', { provider: 'demo', accountId, patch: { dataPolicyAgreed: true } }), /选项无效/)
    const nickname = '😀'.repeat(41)
    const updated = await manager.call('managed.updateAccount', { provider: 'demo', accountId, patch: { nickname } })
    assert.equal(updated.name, nickname)
    const rows = JSON.parse(host.store.get('UNIFIED_ROUTER_DEMO_ACCOUNTS'))
    assert.equal(rows[0].name, nickname)
    assert.equal([...rows[0].name].length, 41)
    assert.equal((await manager.collectSnapshot()).accounts[0].name, nickname)
  } finally { manager.dispose() }
})

test('自管凭据身份字段独立合并，轮换按旧令牌与持久 owner CAS', async () => {
  const host = memoryHost()
  const accountId = 'demo-aaaaaaaa', credentialRef = 'UNIFIED_ROUTER_DEMO_ACCOUNT_AAAAAA'
  host.store.set('UNIFIED_ROUTER_DEMO_ACCOUNTS', JSON.stringify([{ id: accountId, credentialRef, name: '甲', uid: 'u-1' }]))
  host.store.set(credentialRef, '{"tok":"OLD"}')
  let oldHandle
  const spec = {
    id: 'demo', title: 'Demo', fallbackModels: [],
    async parseCredential(raw) { return { uid: 'u-1', credential: { tok: raw } } },
    async fetchUsage(handle) { oldHandle = handle; return { signedIn: true, windows: [] } },
  }
  const manager = createManagedChannelManager(host, spec)
  let newManager
  try {
    await manager.collectSnapshot()
    const current = await oldHandle.getCredential()
    const withIdentity = await oldHandle.saveCredentialPatch({ realUserID: '77' }, current)
    assert.equal(withIdentity.realUserID, '77')
    const rotated = await oldHandle.saveCredentialPatch({ tok: 'ROTATED' }, current)
    assert.deepEqual(rotated, { tok: 'ROTATED', realUserID: '77' }, '令牌轮换不能抹掉并发补全的身份')
    assert.equal(await oldHandle.saveCredentialPatch({ tok: 'STALE' }, current), null, '旧令牌 CAS 失败必须拒绝写回')

    newManager = createManagedChannelManager(host, spec)
    await newManager.call('managed.importCredential', { provider: 'demo', credential: 'NEW_OWNER' })
    const latest = JSON.parse(host.store.get(credentialRef))
    assert.equal(await oldHandle.saveCredentialPatch({ tok: 'OLD_HANDLE' }, latest), null, '持久 owner 变化后旧 handle 不得写回')
    assert.equal(JSON.parse(host.store.get(credentialRef)).tok, 'NEW_OWNER')
  } finally { manager.dispose(); newManager?.dispose() }
})

test('独立 CLI 账号资源：同资源重登不删，换资源、取消、删号只回收未再引用的目录', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-profile-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const released = [], host = memoryHost()
  let next = 'first', abort = null
  const manager = createManagedChannelManager(host, {
    id: 'demo', title: 'Demo',
    credentialResourceKey: clean => clean.profile,
    async loginWithBrowser({ stateDir }) {
      assert.equal(stateDir, dir)
      abort?.abort()
      return { uid: 'same-user', credential: { profile: next } }
    },
    async fetchModels(handle) { assert.equal(handle.stateDir, dir); return [] },
    async releaseCredential(credential, { stateDir }) { assert.equal(stateDir, dir); released.push(credential.profile) },
  }, { stateFile: join(dir, 'state.json') })
  t.after(() => manager.dispose())
  const login = () => manager.call('managed.login', { provider: 'demo' }, abort?.signal)
  const first = await login()
  assert.equal((await login()).id, first.id)
  assert.deepEqual(released, [])
  next = 'second'
  assert.equal((await login()).id, first.id)
  assert.deepEqual(released, ['first'])
  const ref = 'UNIFIED_ROUTER_DEMO_ACCOUNTS'
  const index = host.store.get(ref)
  host.store.set(ref, '{broken')
  next = 'unknown'
  await assert.rejects(login(), /索引异常/)
  assert.deepEqual(released, ['first'], '索引损坏时不能证明资源未被引用')
  host.store.set(ref, JSON.stringify([...JSON.parse(index), { id: 'bad-entry' }]))
  await assert.rejects(login(), /索引异常/)
  await assert.rejects(manager.call('managed.logout', { provider: 'demo', accountId: first.id }), /索引异常/)
  assert.deepEqual(released, ['first'], '索引有不可识别的行也不能回收')
  host.store.set(ref, index)
  abort = new AbortController(); next = 'cancelled'
  await assert.rejects(login(), { name: 'AbortError' })
  assert.deepEqual(released, ['first', 'cancelled'])
  await manager.call('managed.logout', { provider: 'demo', accountId: first.id })
  assert.deepEqual(released, ['first', 'cancelled', 'second'])
})

test('自管目录并发刷新：晚到的旧目录不得覆盖适配器、设置页和磁盘', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-catalog-race-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const host = memoryHost()
  const provider = 'demo'
  host.store.set('UNIFIED_ROUTER_DEMO_ACCOUNTS', JSON.stringify([{ id: 'demo-12345678', credentialRef: 'UNIFIED_ROUTER_DEMO_ACCOUNT_AABBCC' }]))
  host.store.set('UNIFIED_ROUTER_DEMO_ACCOUNT_AABBCC', '{"fixture":true}')
  const jobs = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()]
  const started = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()]
  let i = 0
  const file = join(dir, 'catalog.json')
  const manager = createManagedChannelManager(host, {
    id: provider, title: 'Demo', fetchModels() { const n = i++; started[n].resolve(); return jobs[n].promise },
    createTransport: async () => ({ fetch() { throw new Error('测试不应发出推理请求') } }),
  }, { catalogFile: file, createAdapter: async ({ rows }) => ({ adapter: { rows } }) })
  try {
    const enabling = manager.call('managed.setEnabled', { provider, enabled: true })
    await started[0].promise
    jobs[0].resolve([{ id: 'initial-model' }]); await enabling
    const before = manager.call('managed.refreshModels', { provider }); await started[1].promise
    const after = manager.call('managed.refreshModels', { provider }); await started[2].promise
    jobs[2].resolve([{ id: 'new-model' }]); await after
    jobs[1].resolve([{ id: 'old-model' }])
    assert.equal((await before).models[0].id, 'new-model')
    assert.equal((await manager.call('managed.models', { provider })).models[0].id, 'new-model')
    assert.equal(host.registered[0].adapter.rows[0].id, 'new-model')
    assert.equal(JSON.parse(await readFile(file, 'utf8')).models[0].id, 'new-model')
  } finally { manager.dispose() }
})

test('自管推理：已选号但尚未发出的请求，停用或退出该账号后不得出站', async t => {
  for (const method of ['managed.updateAccount', 'managed.logout']) await t.test(method, async () => {
    const provider = 'demo', host = memoryHost(), sent = []
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const manager = createManagedChannelManager(host, {
      id: provider, title: 'Demo', fallbackModels: [{ id: 'm' }],
      parseCredential: async uid => ({ uid, credential: { uid } }),
      createTransport: async handle => ({ async fetch() {
        // 模拟选号后的异步装配或并发排队（例如 CodeArts）；只在最后才真正使用凭据。
        if (handle.entry.uid === 'first') { entered.resolve(); await release.promise }
        return handle.fetch('https://demo.invalid', { method: 'POST', body: handle.entry.uid })
      } }),
    }, { fetch: async (_url, init) => { sent.push(init.body); return Response.json({}) },
      createAdapter: async ({ selectTransport }) => ({ adapter: { selectTransport } }),
    })
    try {
      const first = await manager.call('managed.importCredential', { provider, credential: 'first' })
      await manager.call('managed.importCredential', { provider, credential: 'second' })
      await manager.call('managed.setEnabled', { provider, enabled: true })
      const route = await host.registered[0].adapter.selectTransport('m', {})
      assert.equal(route.accountId, first.id)
      const pending = route.fetch()
      await entered.promise
      try { await manager.call(method, { provider, accountId: first.id, patch: { enabled: false } }) } finally { release.resolve() }
      await assert.rejects(pending, /停用|移除/)
      await (await host.registered[0].adapter.selectTransport('m', {})).fetch()
      assert.deepEqual(sent, ['second'])
    } finally { release.resolve(); manager.dispose() }
  })
})

test('CodeArts 额度：空值不推导为满额或耗尽，零与已知用量保留', async () => {
  const fetchUsage = (remain, used, tokenUsed) => codeartsSpec.fetchUsage({
    getCredential: async () => ({ accessKey: 'fixture', secretKey: 'fixture', securityToken: 'fixture' }),
    fetch: async url => new URL(url).pathname.includes('statistics') ? Response.json({ metrics: [{
      name: 'usageTotalPackageCredit', package_credit_amount: '100', package_credit_remain: remain, package_credit_used: used,
    }] }) : Response.json({ result: { daily_token_limit: '1000', daily_tokens_used: tokenUsed } }),
  }, {})
  const unknown = await fetchUsage(null, ' ', null)
  assert.equal(unknown.balance, null)
  assert.deepEqual(unknown.windows, [])
  const dayEndBefore = nextChinaMidnight(Date.now())
  const actual = await fetchUsage(0, null, '0')
  assert.equal(actual.balance, 0)
  assert.deepEqual(actual.windows.map(w => [w.amount, w.used, w.balance]), [[100, 100, 0], [0, 0, 1000]])
  // 免费日额度带自然日失效时刻；总积分包无已确认到期，不推导。
  const dailyEnds = [dayEndBefore, nextChinaMidnight(Date.now())].map(ms => new Date(ms).toISOString())
  assert.ok(dailyEnds.includes(actual.windows[1].expiresAt))
  assert.equal('expiresAt' in actual.windows[0], false)
  const usageOnly = await fetchUsage(null, 20, null)
  assert.equal(usageOnly.balance, null)
  assert.equal(usageOnly.windows[0].used, 20)
})

test('通用自管多账号管理器：导入/去重/备注/删号防复活/凭据脱敏/compat 模型参数', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-channel-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const host = memoryHost()
  let savedRefHandle = null
  let preferredAccount, passedModel
  const spec = {
    id: 'demo',
    title: 'Demo',
    protocol: 'openai-completions',
    baseUrl: 'https://demo.invalid/v1',
    authMethods: ['local', 'browser', 'credential'],
    credentialHint: 'paste token',
    fallbackModels: [
      { id: 'demo-1', name: 'Demo 1', context: 128_000, output: 16_384, efforts: ['off', 'high'], defaultEffort: 'high', rate: 0.5 },
    ],
    sanitizeCredential: raw => raw?.secret ? { secret: String(raw.secret) } : null,
    async importLocal() { return { credential: { secret: 'SECRET_LOCAL_1' }, uid: 'u-1', name: '本机号' } },
    async parseCredential(raw) { return { credential: { secret: raw }, uid: 'u-2', name: '粘贴号' } },
    async fetchUsage(handle) {
      savedRefHandle = handle
      return { signedIn: true, plan: 'Pro', balance: 500, unit: '积分', windows: [{ name: '月度', used: 20, balance: 400, limit: 500, unit: '积分' }] }
    },
    async fetchModels() {
      return [{ id: 'demo-1', name: 'Demo 1 Live', context: 256_000, output: 32_000, efforts: ['off', 'high'], defaultEffort: 'high', rate: 0.5 }]
    },
    async createTransport() { return { fetch: globalThis.fetch } },
  }
  const manager = createManagedChannelManager(host, spec, {
    stateFile: join(dir, 'state.json'),
    catalogFile: join(dir, 'catalog.json'),
    modelSettingsFile: join(dir, 'models.json'),
    quotaAccountOrder: (_provider, ids, context) => {
      passedModel = context?.model?.id ?? context?.modelId
      return ids.includes(preferredAccount) ? [preferredAccount, ...ids.filter(id => id !== preferredAccount)] : ids
    },
    createAdapter: async ({ rows, providerId, selectTransport }) => ({ providerIds: [providerId], adapter: { id: providerId, rows, selectTransport } }),
  })
  try {
    const imported = await manager.call('managed.importLocal', { provider: 'demo' })
    assert.equal(imported.enabled, false)
    assert.equal(host.registered.length, 0)
    await manager.call('managed.setEnabled', { provider: 'demo', enabled: true })
    assert.equal(imported.signedIn, true)
    assert.equal(imported.name, '本机号')
    assert.doesNotMatch(JSON.stringify(imported), /SECRET_LOCAL_1/)

    // 同 uid 再次导入：原地更新不新增重复账号
    const reimported = await manager.call('managed.importLocal', { provider: 'demo' })
    assert.equal(reimported.id, imported.id)

    const pasted = await manager.call('managed.importCredential', { provider: 'demo', credential: 'SECRET_PASTE_2' })
    assert.equal(pasted.signedIn, true)
    assert.notEqual(pasted.id, imported.id)
    const manualPick = host.registered[0].adapter.selectTransport
    for (let i = 0; i < 3; i++) assert.equal((await manualPick('demo-1', {})).accountId, imported.id)
    preferredAccount = pasted.id
    const pick = host.registered[0].adapter.selectTransport
    assert.equal((await pick('demo-1', {})).accountId, pasted.id)
    assert.equal(passedModel, 'demo-1')
    assert.equal((await pick('demo-1', {}, new Set([pasted.id]))).accountId, imported.id)

    const snap = await manager.collectSnapshot()
    assert.equal(snap.accounts.length, 2)
    assert.doesNotMatch(JSON.stringify(snap), /SECRET_LOCAL_1|SECRET_PASTE_2/)
    // 每账号独立持久化固定随机 32-hex deviceId，互不相同且不泄露进公开快照
    const savedIndex = JSON.parse(host.store.get('UNIFIED_ROUTER_DEMO_ACCOUNTS'))
    assert.equal(savedIndex.length, 2)
    assert.match(savedIndex[0].deviceId, /^[0-9a-f]{32}$/)
    assert.match(savedIndex[1].deviceId, /^[0-9a-f]{32}$/)
    assert.notEqual(savedIndex[0].deviceId, savedIndex[1].deviceId)

    // 更新模型参数含合法 compat
    const paramsRes = await manager.call('managed.setModelParams', {
      provider: 'demo',
      modelId: 'demo-1',
      params: { maxTokens: 8192, reasoningEffort: 'high', compat: { supportsStore: false, maxTokensField: 'max_tokens' } },
    })
    assert.equal(paramsRes.models[0].maxOutputLength, 8192)
    assert.equal(paramsRes.models[0].params.compat.supportsStore, false)
    const desc = toManagedModelDescriptor(paramsRes.models[0], 'demo', spec)
    assert.equal(desc.compat.supportsStore, false)
    assert.equal(desc.compat.maxTokensField, 'max_tokens')

    // 删号后旧 handle 的 saveCredential 不得复活凭据
    const removedId = pasted.id
    await manager.call('managed.logout', { provider: 'demo', accountId: removedId })
    assert.equal(await savedRefHandle.saveCredential({ secret: 'ZOMBIE' }), false)
    assert.equal((await manager.collectSnapshot()).accounts.length, 1)
  } finally { manager.dispose() }
})

test('AStudio：目录只报告本网关发布的模型、凭据收敛与思考 off→none', async () => {
  const catalog = parseAStudioCatalog({
    data: {
      models: [
        { slug: 'spark-x2.6-4b', display_name: 'Spark-X2.6-Lite', visibility: 'list', supported_in_api: true, context_window: 1048576, max_output_tokens: 110000, supported_reasoning_levels: [{ effort: 'none' }, { effort: 'high' }], default_reasoning_level: 'high', badge: { text: { en: 'Free' } } },
        { slug: 'builtin/hidden', visibility: 'list', supported_in_api: true },
        { slug: 'valid-alt-window', visibility: 'list', context_window: 0, max_context_window: 1_048_576 },
        { slug: 'old-hidden', visibility: 'hidden', supported_in_api: true },
      ],
    },
  })
  assert.equal(catalog.some(m => m.id === 'spark-x2.6-4b' && m.free === true), true)
  assert.equal(catalog.some(m => m.id === 'xdeepseek-flash-in'), false, '未发布的模型不得补位')
  assert.equal(catalog.some(m => m.id.startsWith('builtin/')), false)
  assert.equal(catalog.some(m => m.id === 'old-hidden'), false)
  assert.equal(catalog.find(m => m.id === 'valid-alt-window').context, 1_048_576)

  // 若远端明确把 xdeepseek-flash-in 标为 hidden，则不发布
  const hiddenCatalog = parseAStudioCatalog({
    data: { models: [{ slug: 'xdeepseek-flash-in', visibility: 'hidden', supported_in_api: false }] },
  })
  assert.equal(hiddenCatalog.some(m => m.id === 'xdeepseek-flash-in'), false)

  // 推理传输：off 映射为 reasoning.effort = "none" 且 store = false
  let sentBody = null
  const transport = await astudioSpec.createTransport({
    getCredential: async () => sanitizeAStudioCredential({ modelBearerToken: 'eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOiIxMjMifQ.sig' }),
    fetch: async (_url, init) => { sentBody = JSON.parse(init.body); return new Response('{}', { status: 200 }) },
  })
  await transport.fetch('https://astronstudio-api-volces-prod.xf-yun.com/model-gateway/v1/responses', {
    method: 'POST',
    body: JSON.stringify({ model: 'spark-x2.6', input: 'hi' }),
  }, { request: { reasoningEffort: 'off' } })
  assert.equal(sentBody.store, false)
  assert.equal(sentBody.reasoning.effort, 'none')
})


test('AStudio：只粘网页会话（ssoSessionId / Cookie 串）时自动换取推理 Token', async () => {
  const calls = []
  const fetch = async (url, init) => {
    const href = String(url)
    calls.push({ href, headers: new Headers(init?.headers) })
    if (href.includes('/xingchen-studio/auth/bearer-token')) {
      return Response.json({ code: 0, data: { modelBearerToken: 'eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOiIyMjA5NDYwNDA2NiJ9.sig' } })
    }
    if (href.includes('/api/v1/model-manager/models')) {
      return Response.json({ code: 0, data: { models: [{ slug: 'spark-x2.6', visibility: 'list', supported_in_api: true }] } })
    }
    return Response.json({ code: 0, data: {} })
  }
  const out = await astudioSpec.parseCredential('ssoSessionId=1c1e104c-470a-4172-b2df-778c28fb2fe7; account_id=22094604066', { fetch })
  assert.equal(out.uid, '22094604066')
  const exchange = calls.find(call => call.href.includes('/auth/bearer-token'))
  assert.ok(exchange, '必须先用网页会话换取推理 Token')
  assert.match(exchange.headers.get('cookie') ?? '', /ssoSessionId=1c1e104c-470a-4172-b2df-778c28fb2fe7/)
  assert.ok(calls.some(call => call.href.includes('/model-manager/models')), '换到 Token 后要顺带校验目录')

  // 裸 ssoSessionId（UUID）同样可用
  const bare = await astudioSpec.parseCredential('1c1e104c-470a-4172-b2df-778c28fb2fe7', { fetch })
  assert.equal(bare.credential.ssoSessionId, '1c1e104c-470a-4172-b2df-778c28fb2fe7')

  // 既没 Token 也没会话：明确报错，不泄露内容
  await assert.rejects(() => astudioSpec.parseCredential('garbage-input', { fetch }), /modelBearerToken 或 ssoSessionId/)
})

test('AStudio：旧幽灵目录不能恢复；业务拒绝/坏数据不是远端目录，真实空目录则是', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'astudio-gateway-catalog-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const host = memoryHost()
  host.store.set('UNIFIED_ROUTER_ASTUDIO_ACCOUNTS', JSON.stringify([{ id: 'astudio-12345678', credentialRef: 'UNIFIED_ROUTER_ASTUDIO_ACCOUNT_ABC123' }]))
  host.store.set('UNIFIED_ROUTER_ASTUDIO_ACCOUNT_ABC123', JSON.stringify({ modelBearerToken: 'fixture-model-token' }))
  const catalogFile = join(dir, 'catalog.json')
  await writeFile(catalogFile, JSON.stringify({ version: 1, scope: 'astudio', models: [{ id: 'ghost-phantom', name: 'phantom' }] }))
  let payload = { code: '80000', data: { models: [{ slug: 'never-publish', visibility: 'list' }] } }
  // 断言必须留在桩外：`managed-channel` 对 `spec.fetchModels` 抛出的任何错误都是
  // `catch {}` 后换下一个账号，桩内断言会被吞掉，回归只会在后面的 `source` 断言上
  // 以 `'fallback' !== 'remote'` 的形式暴露，指不到根因。
  let sentHeaders = null
  let sentRedirect = null
  const fetch = async (url, init) => {
    sentHeaders = new Headers(init.headers)
    sentRedirect = init.redirect
    return Response.json(payload)
  }
  const manager = createManagedChannelManager(host, astudioSpec, { catalogFile, fetch })
  const refresh = () => manager.call('managed.refreshModels', { provider: 'astudio' })
  try {
    const first = await refresh()
    assert.equal(first.source, 'fallback')
    // 目录请求必须带 `clientVersion`：不带时上游只回 6 条（少 3 条 5.3 / 4.1-Flash）。
    assert.equal(sentHeaders.get('authorization'), 'Bearer fixture-model-token')
    assert.equal(sentHeaders.get('clientversion'), '3.7.1')
    assert.equal(sentRedirect, 'error')
    assert.ok(first.models.every(model => !['ghost-phantom', 'never-publish'].includes(model.id)))
    // 兜底表 = 2026-11-30 真拉的 9 条，5.3 系列与 4.1-Flash 必须在列。
    assert.ok(first.models.some(model => model.id === 'zhipu/glm-5.3'), '兜底表应含真拉的 GLM-5.3')
    assert.ok(first.models.some(model => model.id === 'xdeepseek-flash-in'), '兜底表应含真拉的 DeepSeek-V4.1-Flash')
    assert.deepEqual(parseAStudioCatalog(payload), [])
    payload = { code: 0, data: {} }
    assert.equal((await refresh()).source, 'fallback')
    payload = { code: 0, data: { models: [{ slug: 'xdeepseek-flash-in', visibility: 'list', supported_in_api: true }] } }
    const live = await refresh()
    assert.equal(live.source, 'remote')
    assert.deepEqual(live.models.map(model => model.id), ['xdeepseek-flash-in'], '明确发布则不永久屏蔽')
    payload = { code: 0, data: { models: [] } }
    const empty = await refresh()
    assert.equal(empty.source, 'remote')
    assert.deepEqual(empty.models, [])
  } finally { manager.dispose() }
})

test('AStudio：目录和推理鉴权错误按证据区分，不重试或泄露上游错误', async () => {
  const token = 'fixture-model-token-long-enough'
  for (const [reply, status, code] of [
    [() => Response.json({ private: token }, { status: 401 }), 401, 'auth_expired'],
    [() => Response.json({ private: token }, { status: 403 }), 403, 'auth_error'],
    [() => Response.json({ code: '80000', message: token }), 401, 'auth_expired'],
    [() => Response.json({ error: { code: 'permission_denied', message: token } }), 403, 'auth_error'],
    [() => Response.json({ private: token }, { status: 503 }), 503, 'upstream_error'],
    [() => Response.json({ code: 0, data: {} }), 200, 'upstream_error'],
  ]) {
    let sent = 0
    const fetch = async (_url, init) => {
      sent++
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + token)
      return reply()
    }
    const handle = { fetch, getCredential: async () => ({ modelBearerToken: token }) }
    const usage = await astudioSpec.fetchUsage(handle, {})
    assert.equal(usage.error, code)
    assert.equal(usage.signedIn, status !== 401)
    await assert.rejects(() => astudioSpec.parseCredential(token, { fetch }), error => !String(error).includes(token))
    const transport = await astudioSpec.createTransport(handle)
    const response = await transport.fetch(astudioSpec.baseUrl + '/responses', { method: 'POST', body: '{}' })
    assert.equal(response.status, status)
    if (status === 401 || status === 403) {
      const body = await response.text()
      assert.doesNotMatch(body, /fixture-model-token/)
      assert.match(body, status === 401 ? /重新登录/ : /拒绝授权/)
    }
    assert.equal(sent, 3, '每个操作只有一次请求')
  }
})

test('MiniMax 走 Anthropic Messages 直连托管网关，完整历史与工具声明送入同一次调用，DSH 与 HTTP SDK 均不重试', async () => {
  const spec = managedProvider('minimax-code'), seen = []
  const model = { id: 'MiniMax-M4', api: 'anthropic-messages' }
  const row = { ...model, name: 'M4', enabled: true, contextWindow: 400_000, maxOutputLength: 128_000, protocol: 'anthropic-messages' }
  const context = { messages: [{ role: 'user', content: 'fixture' }], tools: [{ name: 'fixture_read', parameters: { type: 'object' } }] }
  const { adapter } = await createManagedAdapter({ spec, rows: [row], selectTransport: async () => ({ accountId: 'fixture',
    fetch: async (_url, _init, extra) => { seen.push(extra); return new Response(null, { status: 429 }) },
  }) }, {
    assemblePiAiAdapter: parts => ({ adapter: parts }), openAICompletionsApi: () => ({}),
    anthropicMessagesApi: () => ({ streamSimple: (target, _context, options) => {
      assert.equal(target.baseUrl, 'https://agent.minimax.cn/mavis/api/v1/llm')
      assert.equal(options.maxRetries, 0); return options.fetch('https://agent.minimax.cn/mavis/api/v1/llm/v1/messages', {})
    } }),
  })
  assert.equal(adapter.retryPolicy?.maxRetries, 0)
  assert.equal(adapter.models[0].api, 'anthropic-messages')
  assert.equal((await adapter.api.streamSimple(adapter.models[0], context, {})).status, 429)
  assert.equal(seen.length, 1); assert.equal(seen[0].context, context); assert.equal(seen[0].row, row)
})

test('managed-llm 429 处理：单账号保留原始 429 响应体可读，三账号 A/B=429 时自动轮换至 C=200', async () => {
  const makePeers = () => {
    let capturedFetch = null
    return {
      getFetch: () => capturedFetch,
      assemblePiAiAdapter: ({ api }) => ({ providerIds: ['demo'], adapter: { api } }),
      openAICompletionsApi: () => ({
        stream: (_model, _ctx, opts) => { capturedFetch = opts.fetch; return [] },
        streamSimple: (_model, _ctx, opts) => { capturedFetch = opts.fetch; return [] },
      }),
      anthropicMessagesApi: () => ({}),
      openAIResponsesApi: null,
    }
  }
  const spec = { id: 'demo', title: 'Demo', protocol: 'openai-completions', baseUrl: 'https://demo.invalid/v1' }
  const rows = [{ id: 'm1', name: 'M1', enabled: true, contextWindow: 128_000, maxOutputLength: 8192, efforts: [] }]

  // 场景 1：单账号 429 —— 不得提前 cancel body，调用方应能正常读出 response.text()
  const p1 = makePeers()
  let marked = 0
  const built1 = await createManagedAdapter({
    spec, rows,
    selectTransport: async (_m, _r, exclude) => {
      if (exclude?.has('acc-1')) throw new Error('no more accounts')
      return {
        accountId: 'acc-1',
        markRateLimited() { marked += 1 },
        fetch: async () => new Response('{"error":"rate_limited"}', { status: 429 }),
      }
    },
  }, p1)
  built1.adapter.api.stream({ id: 'm1', api: 'openai-completions' }, {}, {})
  const singleRes = await p1.getFetch()('https://demo.invalid/v1/chat/completions', { method: 'POST' })
  assert.equal(singleRes.status, 429)
  assert.equal(marked, 1)
  assert.equal(await singleRes.text(), '{"error":"rate_limited"}', '单账号 429 必须保留原始 body 可读')

  // 场景 2：三账号 A=429, B=429, C=200 —— 自动轮换完 3 轮直到 C 成功
  const p2 = makePeers()
  const accounts = [
    { id: 'A', status: 429, body: 'limit-A' },
    { id: 'B', status: 429, body: 'limit-B' },
    { id: 'C', status: 200, body: 'ok-from-C' },
  ]
  const triedOrder = []
  const built2 = await createManagedAdapter({
    spec, rows,
    selectTransport: async (_m, _r, exclude) => {
      const pick = accounts.find(a => !exclude?.has(a.id))
      if (!pick) throw new Error('exhausted')
      return {
        accountId: pick.id,
        markRateLimited() {},
        fetch: async () => {
          triedOrder.push(pick.id)
          return new Response(pick.body, { status: pick.status })
        },
      }
    },
  }, p2)
  built2.adapter.api.stream({ id: 'm1', api: 'openai-completions' }, {}, {})
  const multiRes = await p2.getFetch()('https://demo.invalid/v1/chat/completions', { method: 'POST' })
  assert.deepEqual(triedOrder, ['A', 'B', 'C'])
  assert.equal(multiRes.status, 200)
  assert.equal(await multiRes.text(), 'ok-from-C')
})

test('managed-llm 账号级永久失败：渠道声明 accountFailure 时冷却该号并换号，不整轮 401', async () => {
  const makePeers = () => {
    let capturedFetch = null
    return {
      getFetch: () => capturedFetch,
      assemblePiAiAdapter: ({ api }) => ({ providerIds: ['demo'], adapter: { api } }),
      openAICompletionsApi: () => ({
        stream: (_model, _ctx, opts) => { capturedFetch = opts.fetch; return [] },
        streamSimple: (_model, _ctx, opts) => { capturedFetch = opts.fetch; return [] },
      }),
      anthropicMessagesApi: () => ({}),
      openAIResponsesApi: null,
    }
  }
  const spec = {
    id: 'demo', title: 'Demo', protocol: 'openai-completions', baseUrl: 'https://demo.invalid/v1',
    accountFailure: response => response?.headers?.get?.('x-demo-account-dead') ? { retryMs: 5_000 } : null,
  }
  const rows = [{ id: 'm1', name: 'M1', enabled: true, contextWindow: 128_000, maxOutputLength: 8192, efforts: [] }]
  const peers = makePeers()
  const tried = []
  const marked = []
  const built = await createManagedAdapter({
    spec, rows,
    selectTransport: async (_m, _r, exclude) => {
      const pick = ['A', 'B'].find(id => !exclude?.has(id))
      if (!pick) throw new Error('exhausted')
      return {
        accountId: pick,
        markRateLimited(ms) { marked.push([pick, ms]) },
        fetch: async () => {
          tried.push(pick)
          if (pick === 'A') return new Response('{"code":"API_KEY_DISABLED"}', {
            status: 401,
            headers: { 'x-demo-account-dead': '1' },
          })
          return new Response('ok-from-B', { status: 200 })
        },
      }
    },
  }, peers)
  built.adapter.api.stream({ id: 'm1', api: 'openai-completions' }, {}, {})
  const res = await peers.getFetch()('https://demo.invalid/v1/chat/completions', { method: 'POST' })
  assert.deepEqual(tried, ['A', 'B'], '坏号必须被跳过后换到下一个账号')
  assert.deepEqual(marked, [['A', 5_000]], '按渠道给的窗口冷却该账号')
  assert.equal(res.status, 200)
  assert.equal(await res.text(), 'ok-from-B')
})

test('AStudio：API_KEY_DISABLED 标记为账号级永久失败，普通 401 保持原样', async () => {
  const token = 'fixture-model-token-long-enough'
  const handle = dead => ({
    getCredential: async () => ({ modelBearerToken: token }),
    fetch: async () => Response.json({ code: dead ? 'API_KEY_DISABLED' : '1002', message: 'x' }, { status: 401 }),
  })
  const deadTransport = await astudioSpec.createTransport(handle(true))
  const deadRes = await deadTransport.fetch(astudioSpec.baseUrl + '/responses', { method: 'POST', body: '{}' })
  assert.equal(deadRes.status, 401)
  assert.deepEqual(astudioSpec.accountFailure(deadRes), { retryMs: 10 * 60_000 })
  assert.match((await deadRes.json()).error.message, /已被平台封禁/)

  const plainTransport = await astudioSpec.createTransport(handle(false))
  const plainRes = await plainTransport.fetch(astudioSpec.baseUrl + '/responses', { method: 'POST', body: '{}' })
  assert.equal(plainRes.status, 401)
  assert.equal(astudioSpec.accountFailure(plainRes), null, '普通凭据失效不得触发换号')
})

test('AStudio：账号被封（API_KEY_DISABLED）经适配器换号，不把 401 抛给会话', async () => {
  let capturedFetch = null
  const peers = {
    assemblePiAiAdapter: ({ api }) => ({ providerIds: ['astudio'], adapter: { api } }),
    openAICompletionsApi: () => ({}),
    anthropicMessagesApi: () => ({}),
    openAIResponsesApi: () => ({
      stream: (_m, _c, o) => { capturedFetch = o.fetch; return [] },
      streamSimple: (_m, _c, o) => { capturedFetch = o.fetch; return [] },
    }),
  }
  const token = 'fixture-model-token-long-enough'
  const trA = await astudioSpec.createTransport({
    getCredential: async () => ({ modelBearerToken: token }),
    fetch: async () => Response.json({ code: 'API_KEY_DISABLED', message: 'banned' }, { status: 401 }),
  })
  const trB = await astudioSpec.createTransport({
    getCredential: async () => ({ modelBearerToken: token }),
    fetch: async () => new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  })
  const order = []
  const built = await createManagedAdapter({
    spec: astudioSpec,
    rows: [{ id: 'spark-x2.6', name: 'Spark-X2.6', enabled: true, contextWindow: 1_048_576, maxOutputLength: 100_000, efforts: ['off', 'high'] }],
    selectTransport: async (_m, _r, exclude) => {
      const pick = exclude?.has('acc-A') ? { id: 'acc-B', tr: trB } : { id: 'acc-A', tr: trA }
      order.push(pick.id)
      return { accountId: pick.id, markRateLimited() {}, fetch: pick.tr.fetch }
    },
  }, peers)
  built.adapter.api.stream({ id: 'spark-x2.6', api: 'openai-responses' }, {}, {})
  const res = await capturedFetch('https://astronstudio-api-volces-prod.xf-yun.com/model-gateway/v1/responses', {
    method: 'POST',
    body: JSON.stringify({ model: 'spark-x2.6', input: 'hi' }),
  })
  assert.deepEqual(order, ['acc-A', 'acc-B'], '被封账号必须被跳过后换到下一个账号')
  assert.equal(res.status, 200)
})

test('自管管理器异步注册竞态与多账号故障切换：删号/dispose 不复活注册，单号失败自动切下一个号', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-race-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const host = memoryHost()
  let releaseFactory
  let capturedSelect = null
  const spec = {
    id: 'race',
    title: 'Race',
    protocol: 'openai-completions',
    baseUrl: 'https://race.invalid/v1',
    authMethods: ['credential'],
    fallbackModels: [{ id: 'm1', name: 'M1', context: 128_000, output: 8192 }],
    sanitizeCredential: raw => raw?.tok ? { tok: raw.tok } : null,
    async parseCredential(raw) { return { credential: { tok: raw }, uid: raw, name: raw } },
    async createTransport(handle) {
      const cred = await handle.getCredential()
      if (cred.tok === 'bad-account') throw new Error('no modelToken')
      return { fetch: async () => new Response('ok', { status: 200 }), tokenUsed: cred.tok }
    },
  }
  const manager = createManagedChannelManager(host, spec, {
    stateFile: join(dir, 'state.json'),
    catalogFile: join(dir, 'catalog.json'),
    modelSettingsFile: join(dir, 'models.json'),
    createAdapter: async ({ providerId, selectTransport }) => {
      capturedSelect = selectTransport
      await new Promise(resolve => { releaseFactory = resolve })
      return { providerIds: [providerId], adapter: { id: providerId } }
    },
  })
  try {
    await manager.call('managed.setEnabled', { provider: 'race', enabled: true })
    const pImport = manager.call('managed.importCredential', { provider: 'race', credential: 'bad-account' })
    while (!releaseFactory) await new Promise(r => setImmediate(r))
    const pendingRelease = releaseFactory
    releaseFactory = null
    // 在首次注册尚未完成时删除唯一账号，再放行旧 factory
    const savedIndex = JSON.parse(host.store.get('UNIFIED_ROUTER_RACE_ACCOUNTS'))
    const pLogout = manager.call('managed.logout', { provider: 'race', accountId: savedIndex[0].id })
    pendingRelease()
    // logout 会使尚未完成的登录提交失效；旧注册仍不得复活，但导入 RPC 明确失败。
    await assert.rejects(pImport, /请求已结束/)
    await pLogout
    assert.equal(host.registered.length, 0, '旧异步 factory 返回不得复活已删除账号的注册')

    // 故障切换：导入 bad-account 与 good-account，selectTransport 应跳过 bad-account 选到 good-account
    const addBad = manager.call('managed.importCredential', { provider: 'race', credential: 'bad-account' })
    while (!releaseFactory) await new Promise(r => setImmediate(r))
    releaseFactory(); releaseFactory = null
    await addBad
    const addGood = manager.call('managed.importCredential', { provider: 'race', credential: 'good-account' })
    while (!releaseFactory) await new Promise(r => setImmediate(r))
    releaseFactory(); releaseFactory = null
    await addGood
    for (let i = 0; i < 4; i += 1) {
      const tr = await capturedSelect('m1', {})
      assert.equal(tr.tokenUsed, 'good-account', '每次都应自动跳过坏账号选到可用账号')
    }
  } finally { manager.dispose() }
})

test('CodeArts：按模型发布思考档位并应用输出硬上限', async () => {
  const { createManagedModelSettings } = await import('../lib/managed-models.js')
  const codeartsParsed = await codeartsSpec.fetchModels({
    getCredential: async () => ({ accessKey: 'a', secretKey: 's', securityToken: 't' }),
    fetch: async (url, init) => {
      if (url.endsWith('/v1/model/builtin')) return Response.json({ builtinModels: [
        { model_id: 'glm-5.3-flash', display_name: 'GLM-5.3-Flash', context_window: 1_048_576, max_tokens: 131_072 },
        { model_id: 'openpangu-2.1-pro', think_level: 'high', context_window: 200_000, max_tokens: 32_000 },
      ] })
      if (url.endsWith('-gateway-config')) return Response.json({ enabled: false })
      assert.match(url, /\/v1\/model\/thinking-variants$/)
      assert.equal(init.method, 'POST')
      assert.deepEqual(JSON.parse(init.body), { model_names: ['glm-5.3-flash', 'openpangu-2.1-pro'] })
      return Response.json({ variants: {
        'GLM-5.3-FLASH': { strengths: ['low', 'high', 'max', 'invalid', 'low'], default_strength: 'high' },
        'openpangu-2.1-pro': { strengths: [], default_strength: 'high' },
      } })
    },
  }, {})
  assert.deepEqual(codeartsParsed[0].efforts, ['low', 'high', 'max'])
  assert.deepEqual(codeartsParsed[1].efforts, [])
  const reasoning = toManagedModelDescriptor(codeartsParsed[0], 'codearts', codeartsSpec)
  const plain = toManagedModelDescriptor(codeartsParsed[1], 'codearts', codeartsSpec)
  assert.equal(reasoning.reasoning, true)
  assert.equal(reasoning.thinkingLevelMap.high, 'high')
  assert.equal(reasoning.thinkingLevelMap.max, 'max')
  assert.equal(reasoning.thinkingLevelMap.off, null)
  assert.equal(plain.reasoning, false)
  assert.equal(plain.thinkingLevelMap, undefined)
  const caModels = await createManagedModelSettings(null, 'codearts').list(codeartsParsed)
  assert.equal(caModels[0].output, 131_072, '保留目录规格')
  assert.equal(caModels[0].maxOutputLength, 65_536, '默认输出先按上下文级别收口，再按 CodeArts v2 网关硬上限 65,536 夹取（64K）')
  const zxModels = await createManagedModelSettings(null, 'codearts').list([codeartsSpec.fallbackModels[1]])
  assert.equal(zxModels[0].defaultMaxOutputLength, 16_384, 'GLM-5.2-ZX 兜底 202,752 窗口的默认输出按级别取 16K 档（不超过窗口 1/4）')
  const glm52 = codeartsSpec.fallbackModels.find(row => row.id === 'GLM-5.2')
  assert.deepEqual([glm52.context, glm52.output, glm52.rate, glm52.efforts, glm52.defaultEffort], [202_752, 65_536, 0.7, ['high', 'max'], 'high'])
  assert.equal(codeartsSpec.fallbackModels.find(row => row.id === 'GLM-5.1').context, 202_745)
})

test('CodeArts：共用账号会话并保持模型档位；最后一条流取消后空闲释放', async () => {
  const calls = []
  const transport = await codeartsSpec.createTransport({
    entry: { id: 'codearts-fixture' },
    getCredential: async () => ({ accessKey: 'a', secretKey: 's', securityToken: 't' }),
    fetch: async (url, init) => {
      const status = new URL(url).searchParams.get('status')
      assert.equal(init.headers['user-session-id'], 'fixture-session')
      if (status) {
        assert.equal(init.method, 'PUT')
        assert.equal(init.signal.aborted, false, '释放不能复用请求已取消的 signal')
        calls.push(status)
        return Response.json({ status: 'ok' })
      }
      assert.equal(init.headers['x-ot-session-id'], 'fixture-session')
      const body = JSON.parse(init.body)
      assert.equal(body.enable_thinking, undefined)
      assert.equal(body.max_tokens, 65_536)
      assert.equal(body.max_completion_tokens, 65_536)
      calls.push([body.model, body.reasoning_effort])
      return new Response(new ReadableStream({}), { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const send = (model, reasoningEffort, efforts, signal) => transport.fetch(`${codeartsSpec.baseUrl}/chat/completions`, {
    body: JSON.stringify({ model, max_tokens: 131_072, max_completion_tokens: 131_072, enable_thinking: true, reasoning_effort: 'unverified' }), signal,
  }, { row: { id: model, efforts }, request: { sessionId: 'fixture-session', model, reasoningEffort } })
  const controller = new AbortController()
  const a = await send('glm-5.3-flash', 'low', ['low', 'high', 'max'])
  const b = await send('openpangu-2.1-pro', 'high', [], controller.signal)
  assert.deepEqual(calls, ['busy', ['glm-5.3-flash', 'low'], ['openpangu-2.1-pro', undefined]])
  await a.body.cancel()
  assert.equal(calls.includes('idle'), false)
  controller.abort()
  await b.body.cancel().catch(() => {})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.at(-1), 'idle')
})

test('CodeArts 已计量协议保留零用量与结束帧', async () => {
  const usage = { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
  const finish = { type: 'finish', reason: { kind: 'stop' } }
  const provider = spec => createManagedAdapter({ spec, rows: [], selectTransport: () => assert.fail() }, {
    assemblePiAiAdapter: ({ wrapStream }) => ({ adapter: { wrapStream } }),
    openAICompletionsApi: () => ({}), anthropicMessagesApi: () => ({}),
  })
  const generated = async function* () { yield usage; yield finish }
  assert.deepEqual(await Array.fromAsync((await provider(codeartsSpec)).adapter.wrapStream(generated(), {})), [usage, finish])
})

test('CodeArts：旧输出覆盖受 64K（65,536）硬上限约束，拒绝新超限写入', async () => {
  const { createManagedModelSettings } = await import('../lib/managed-models.js')
  const home = await mkdtemp(join(tmpdir(), 'unified-router-budget-'))
  try {
    const file = join(home, 'models.json')
    const modelId = 'openpangu-2.0-flash'
    await writeFile(file, JSON.stringify({ params: { [modelId]: { maxTokens: 131_072, reasoningEffort: 'high' } } }))
    const catalog = [{ id: modelId, context: 200_000, output: 65_536, efforts: [] }]
    const settings = createManagedModelSettings(file, 'codearts')
    const [row] = await settings.list(catalog)
    assert.equal(row.effectiveEffort, undefined)
    assert.equal(row.maxOutputLength, 65_536)
    assert.equal(toManagedModelDescriptor(row, 'codearts', codeartsSpec).maxTokens, 65_536)
    const change = params => settings.change('managed.setModelParams', { modelId, params }, () => catalog)
    await assert.rejects(change({ maxTokens: 65_537 }), /输出上限超出渠道限制/)
    await assert.rejects(change({ contextWindow: 65_536 }), /输出上限须小于上下文窗口/)
    const [repaired] = await change({ maxTokens: 10_000, contextWindow: 65_536 })
    assert.equal(repaired.maxOutputLength, 10_000)
    assert.equal(repaired.contextWindow, 65_536)
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('自管目录撤回上下文档位时保留其它已保存输出与思考覆盖', async () => {
  const { createManagedModelSettings } = await import('../lib/managed-models.js')
  const home = await mkdtemp(join(tmpdir(), 'unified-router-withdraw-'))
  try {
    const file = join(home, 'models.json'), modelId = 'fixture-model'
    await writeFile(file, JSON.stringify({ params: { [modelId]: { contextWindow: 256_000, maxTokens: 12_000, reasoningEffort: 'high' } } }))
    const settings = createManagedModelSettings(file, 'qwenwork')
    const catalog = [{ id: modelId, context: 512_000, contextOptions: [256_000, 512_000], output: 131_072, efforts: ['high'] }]
    assert.equal((await settings.list(catalog))[0].params.maxTokens, 12_000)
    const [withdrawn] = await settings.list([{ ...catalog[0], contextOptions: [512_000] }])
    assert.deepEqual(withdrawn.params, { maxTokens: 12_000, reasoningEffort: 'high' })
    assert.equal(withdrawn.maxOutputLength, 12_000)
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('缺少 Responses peer 时不向 AStudio 发送 Chat Completions 请求', async () => {
  let chatCalls = 0
  const { adapter } = await createManagedAdapter({ spec: astudioSpec, rows: [{ id: 'fixture', enabled: true }],
    selectTransport: () => assert.fail('不应选择传输账号') }, {
    assemblePiAiAdapter: ({ api, models }) => ({ adapter: { api, model: models[0] } }),
    openAICompletionsApi: () => ({ streamSimple() { chatCalls++ } }),
    anthropicMessagesApi: () => ({}),
  })
  assert.equal(adapter.model.api, 'openai-responses')
  assert.throws(() => adapter.api.streamSimple(adapter.model, {}, {}), /宿主缺少 openai-responses 协议支持/)
  assert.equal(chatCalls, 0)
})

test('CodeArts：SDK-HMAC-SHA256 签名、builtin 目录输出与相邻消息合并', async () => {
  const signed = signHuaweiRequest({
    method: 'POST',
    url: 'https://snap-access.cn-north-4.myhuaweicloud.com/api/v1/chat/completions',
    headers: { 'Content-Type': 'application/json', 'Agent-Type': 'PromptCenter', 'X-Language': 'zh-cn' },
    body: '{"model":"GLM-5.2"}',
    accessKey: 'AK_TEST',
    secretKey: 'SK_TEST',
    securityToken: 'ST_TEST',
  })
  assert.match(signed.Authorization, /^SDK-HMAC-SHA256 Access=AK_TEST, SignedHeaders=.*, Signature=[0-9a-f]{64}$/)
  assert.equal(signed['X-Security-Token'], 'ST_TEST')
  assert.match(signed['X-Sdk-Date'], /^\d{8}T\d{6}Z$/)

  const models = parseCodeArtsBuiltinModels({
    builtinModels: [
      { model_id: 'GLM-5.2', model_name: 'GLM-5.2\n', context_window: 1048576, max_tokens: 65536, think_level: 'high', supports_images: true, credit: { ratio_display: '0.62x' } },
      { model_id: 'maas-glm-4.7', model_name: 'Hidden' },
      { model_id: 'unknown-output', max_tokens: -1 },
      { model_id: 'alternate-output', max_tokens: '', output_context_window: '32768' },
    ],
  })
  assert.equal(models.length, 3)
  assert.equal(models[0].name, 'GLM-5.2')
  assert.equal(models[0].output, 65_536)
  assert.equal(models[1].output, null)
  assert.equal(models[2].output, 32_768)
  assert.equal(models[0].rate, 0.62)
  assert.deepEqual(models[0].efforts, [], '旧目录标记不能代替官方档位列表')
  const oldRow = { ...models[0], efforts: ['off', 'high'], reasoning: true, defaultEffort: 'high' }
  assert.deepEqual(codeartsSpec.restoreLegacyCatalog(oldRow), {
    ...oldRow, output: null, efforts: [], reasoning: false, defaultEffort: undefined,
  })

  const merged = mergeConsecutiveTurns([
    { role: 'user', content: 'A' },
    { role: 'user', content: 'B' },
    { role: 'assistant', content: 'C' },
  ])
  assert.deepEqual(merged, [
    { role: 'user', content: 'A\n\nB' },
    { role: 'assistant', content: 'C' },
  ])
  assert.equal(sanitizeCodeArtsCredential({ accessKey: 'a' }), null)
  assert.ok(sanitizeCodeArtsCredential({ accessKey: 'a', secretKey: 's', securityToken: 't' }))

  // CodeArts 每日签到：从 IDE 通道 data.items 解析 USER_LOGIN 活动并完成 claim + confirm
  const hitUrls = []
  const ck = await codeartsSpec.checkin({
    fetch: async (url, init) => {
      hitUrls.push(String(url))
      if (String(url).includes('/v1/ops/delivery?channel=IDE')) {
        return new Response(JSON.stringify({ code: 0, data: { items: [{ type: 'USER_LOGIN', campaignId: 'camp-1', claimable: true, status: 'PENDING', benefitAmount: 200 }] } }), { status: 200 })
      }
      if (String(url).includes('/v1/ops/claim')) {
        return new Response(JSON.stringify({ code: 0, data: { id: 'ben-1', benefitAmount: 200 } }), { status: 200 })
      }
      if (String(url).includes('/v1/ops/confirm')) {
        // 真实上游确认成功会回带 id/status/claimedAt：结算核对按这三项判本次。
        return new Response(JSON.stringify({ code: 0, data: { id: 'ben-1', status: 'CONFIRMED', claimedAt: new Date().toISOString() } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
    },
    getCredential: async () => ({ accessKey: 'AK', secretKey: 'SK', securityToken: 'ST', expiresAt: Date.now() + 3_600_000 }),
    saveCredential: async () => true,
  }, {})
  assert.equal(ck.outcome, 'claimed')
  assert.equal(ck.credit, 200)
  assert.ok(hitUrls.some(u => u.includes('/v1/ops/delivery?channel=IDE')))
})

test('CodeArts：已领取不重复领取，CLAIMED 只补确认，空列表和查询失败分别处理', async () => {
  const confirms = []
  const run = data => codeartsSpec.checkin({
    getCredential: async () => ({ accessKey: 'AK', secretKey: 'SK', securityToken: 'ST', expiresAt: Date.now() + 3_600_000 }),
    fetch: async (url) => {
      const path = new URL(url).pathname
      // 绝不重发 claim；CLAIMED 只是补一次 confirm 推进结算（幂等）。
      assert.ok(!path.endsWith('/claim'), `不得重发领取：${path}`)
      if (path.endsWith('/confirm')) {
        confirms.push(path)
        // 真实上游确认成功会回带 campaignId/status/claimedAt：结算核对按这三项判本次。
        return Response.json({ code: 0, data: { campaignId: 34, status: 'CONFIRMED', claimedAt: new Date().toISOString(), totalAmount: 100 } })
      }
      return path.endsWith('/delivery') ? Response.json(data) : Response.json({ code: 0 })
    },
  }, {})
  assert.equal((await run({ code: 0, data: { items: [{ type: 'USER_LOGIN', status: 'CONFIRMED', claimable: false }] } })).outcome, 'already-claimed')
  // CLAIMED = 已提交未结算：补 confirm 成功后按已领计（与 checkinStatus 的 settling 同源）。
  assert.equal((await run({ code: 0, data: { items: [{ type: 'USER_LOGIN', campaignId: 34, status: 'CLAIMED', claimable: true }] } })).outcome, 'claimed')
  assert.equal(confirms.length, 1)
  assert.deepEqual(await run({ code: 0, data: { items: [] } }), { outcome: 'inactive', unsubmitted: true })
  assert.deepEqual(await run({ code: 500, data: { items: [] } }), { outcome: 'failed', unsubmitted: true })
})

test('CodeArts：DPoP ES256 签名合法、本机字符串 JWK 保留，推理遇 APIG.0602 自动刷新重试', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const pubJwk = publicKey.export({ format: 'jwk' })
  const privJwk = privateKey.export({ format: 'jwk' })

  // 1. 本机 secretStorage 把 DPoP 密钥存为 JSON 字符串，sanitize 必须解析保留而非丢弃。
  const sanitized = sanitizeCodeArtsCredential({
    accessKey: 'AK_OLD',
    secretKey: 'SK_OLD',
    securityToken: 'ST_OLD',
    refreshToken: 'RT_OLD',
    codeVerifier: 'v'.repeat(128),
    expiresAt: '2099-01-01T00:00:00.000Z',
    dpopPrivateJwk: JSON.stringify(privJwk),
    dpopPublicJwk: JSON.stringify(pubJwk),
  })
  assert.ok(sanitized?.dpopPrivateJwk?.d)
  assert.ok(sanitized?.dpopPublicJwk?.x)
  assert.ok(Number.isFinite(sanitized.expiresAt))

  // 2. createDpopJwt 使用 createPrivateKey 签出 64 字节 IEEE-P1363 签名并能被对应公钥验签。
  const jwt = createDpopJwt({
    method: 'POST',
    url: 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens',
    privateJwk: sanitized.dpopPrivateJwk,
    publicJwk: sanitized.dpopPublicJwk,
  })
  const parts = jwt.split('.')
  assert.equal(parts.length, 3)
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
  assert.equal(header.alg, 'ES256')
  assert.equal(header.typ, 'dpop+jwt')
  const verifier = createVerify('sha256')
  verifier.update(`${parts[0]}.${parts[1]}`)
  assert.equal(verifier.verify({ key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2], 'base64url')), true)

  // 3. 推理命中 APIG.0602（security token has expired）时，通过 DPoP + refresh_token 自动刷新并重签重发一次。
  let stored = { ...sanitized }
  const seenTokens = []
  const inferUrl = 'https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions'
  assert.equal(`${codeartsSpec.baseUrl}/chat/completions`, inferUrl)
  let dpopHeaderSeen = ''
  const transport = await codeartsSpec.createTransport({
    entry: { id: 'codearts-test', source: 'browser', deviceId: 'dev-1' },
    getCredential: async () => stored,
    saveCredential: async next => { stored = next; return true },
    fetch: async (url, init) => {
      const target = String(url)
      if (target.includes('/chat-session/heartbeat')) return Response.json({ status: 'ok' })
      if (target.includes('/v1/oauth2/tokens')) {
        dpopHeaderSeen = init.headers.DPoP || ''
        return Response.json({
          credentials: {
            access_key_id: 'AK_NEW',
            secret_access_key: 'SK_NEW',
            security_token: 'ST_NEW',
            expiration: new Date(Date.now() + 3_600_000).toISOString(),
          },
          refresh_token: 'RT_NEW',
        })
      }
      assert.equal(target, inferUrl)
      const tok = init.headers['X-Security-Token']
      seenTokens.push(tok)
      if (tok === 'ST_OLD') {
        return new Response(JSON.stringify({ error_msg: 'Bad request: the security token has expired', error_code: 'APIG.0602' }), { status: 400 })
      }
      return new Response('data: [DONE]\n\n', { status: 200 })
    },
  })
  const res = await transport.fetch(inferUrl, {
    method: 'POST',
    body: JSON.stringify({ model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(seenTokens, ['ST_OLD', 'ST_NEW'])
  assert.equal(dpopHeaderSeen.split('.').length, 3)
  assert.equal(stored.securityToken, 'ST_NEW')
  assert.equal(stored.refreshToken, 'RT_NEW')
})

// —— 已确认状态误报修复：CodeArts 多活动汇总、歧义重查、严格 claimable 与只读状态方法 ——

const codeartsHandle = fetch => ({
  fetch,
  getCredential: async () => ({ accessKey: 'AK', secretKey: 'SK', securityToken: 'ST', expiresAt: Date.now() + 3_600_000 }),
  saveCredential: async () => true,
})

test('CodeArts 签到：双通道多个每日活动全部处理，不遗漏首个之外的活动', async () => {
  const claimedIds = []
  const res = await codeartsSpec.checkin(codeartsHandle(async (url, init) => {
    const target = String(url)
    if (target.includes('/delivery?channel=DESKTOP')) {
      return Response.json({ code: 0, data: { items: [
        { type: 'daily_claim', campaignId: 'desk-1', claimable: true, status: 'PENDING', benefitAmount: 100 },
        { type: 'USER_LOGIN', campaignId: 'dup-in-both', claimable: true, status: 'PENDING', benefitAmount: 50 },
      ] } })
    }
    if (target.includes('/delivery?channel=IDE')) {
      return Response.json({ code: 0, data: { items: [
        { type: 'USER_LOGIN', campaignId: 'ide-1', claimable: true, status: 'PENDING', benefitAmount: 200 },
        { type: 'USER_LOGIN', campaignId: 'dup-in-both', claimable: true, status: 'PENDING', benefitAmount: 50 },
      ] } })
    }
    if (target.endsWith('/v1/ops/claim')) {
      claimedIds.push(JSON.parse(init.body).campaignId)
      const credit = { 'desk-1': 100, 'ide-1': 200, 'dup-in-both': 50 }[claimedIds.at(-1)] ?? 0
      return Response.json({ code: 0, data: { id: `ben-${claimedIds.length}`, benefitAmount: credit, claimedAt: new Date().toISOString() } })
    }
    if (target.endsWith('/v1/ops/confirm')) {
      const body = JSON.parse(init.body)
      const id = `ben-${claimedIds.length}`
      return Response.json({ code: 0, data: { id, campaignId: body.campaignId, status: 'CONFIRMED', claimedAt: new Date().toISOString() } })
    }
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(res.outcome, 'claimed')
  assert.equal(res.credit, 350, '三个去重活动（desk-1 + ide-1 + dup-in-both）的积分应累加')
  assert.equal(claimedIds.length, 3)
  assert.equal(new Set(claimedIds).size, 3, '同 campaignId 跨通道出现两次时只领一次')
})

test('CodeArts 签到：claim 存疑先重查活动状态，已入账则不重发', async () => {
  let claimPosts = 0
  let deliveryCalls = 0
  const res = await codeartsSpec.checkin(codeartsHandle(async (url, init) => {
    const target = String(url)
    if (target.includes('/v1/ops/delivery')) {
      deliveryCalls++
      return Response.json({ code: 0, data: { items: [
        { type: 'USER_LOGIN', campaignId: 'camp-9', claimable: deliveryCalls <= 2, status: deliveryCalls <= 2 ? 'PENDING' : 'CONFIRMED' },
      ] } })
    }
    if (target.endsWith('/v1/ops/claim')) {
      claimPosts++
      assert.equal(init.method, 'POST')
      return Response.json({ code: 500, message: 'gateway error' })
    }
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(res.outcome, 'already-claimed', '重查发现已入账应按已领处理')
  assert.equal(claimPosts, 1, '领取请求只发出一次，绝不重复提交')
})

test('CodeArts 签到：claim 成功而 confirm 被业务拒绝且重查未结算时记 failed', async () => {
  let claimPosts = 0
  const res = await codeartsSpec.checkin(codeartsHandle(async (url) => {
    const target = String(url)
    if (target.includes('/v1/ops/delivery')) {
      return Response.json({ code: 0, data: { items: [
        // 初始列出为可领取；confirm 失败后重查仍停留在 CLAIMED（已提交未结算），用于验证 pending 分支
        { type: 'USER_LOGIN', campaignId: 'camp-2', claimable: true, status: 'PENDING' },
      ] } })
    }
    if (target.endsWith('/v1/ops/claim')) {
      claimPosts++
      return Response.json({ code: 0, data: { id: 'ben-9' } })
    }
    if (target.endsWith('/v1/ops/confirm')) return Response.json({ code: 409, message: 'confirm failed' })
    return Response.json({ code: 0, data: {} })
  }), {})
  // HTTP 200 + 业务非 0 是上游对结算的**明确拒绝**（不是结果不明）：记确定失败，
  // 手动重试会走 CLAIMED 补 confirm 分支；旧实现挂 pending 会让账号卡死。
  assert.deepEqual(res, { outcome: 'failed' })
  assert.equal(claimPosts, 1)
})

test('CodeArts pending claim distinguishes missing reply from unreadable reply', async () => {
  for (const pendingReason of ['no-response', 'response-unconfirmed']) {
    let posts = 0
    const res = await codeartsSpec.checkin(codeartsHandle(async url => {
      const target = String(url)
      if (target.includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [
        { type: 'USER_LOGIN', campaignId: 'camp-no-reply', claimable: true, status: 'PENDING' },
      ] } })
      if (target.endsWith('/v1/ops/claim')) {
        posts++
        if (pendingReason === 'no-response') throw new TypeError('network down')
        return new Response('<html>gateway</html>', { status: 502 })
      }
      return Response.json({ code: 0, data: {} })
    }), {})
    assert.deepEqual(res, { outcome: 'pending', pendingReason })
    assert.equal(posts, 1)
  }
})

test('CodeArts 日常活动只有签到一个入口，业务拒绝不计已领', async () => {
  assert.equal(codeartsSpec.claimRewards, undefined)
  let claimPosts = 0
  const res = await codeartsSpec.checkin(codeartsHandle(async (url) => {
    const target = String(url)
    if (target.includes('/delivery?channel=IDE')) {
      return Response.json({ code: 0, data: { items: [
        { type: 'USER_LOGIN', campaignId: 'claimable-1', claimable: true, status: 'PENDING' },
        { type: 'USER_LOGIN', campaignId: 'settled-1', claimable: false, status: 'CONFIRMED' },
        { type: 'UNKNOWN_TYPE', campaignId: 'unknown-1', claimable: true, status: 'PENDING' },
      ] } })
    }
    if (target.includes('/delivery?channel=DESKTOP')) return Response.json({ code: 0, data: { items: [] } })
    if (target.endsWith('/v1/ops/claim')) {
      claimPosts++
      return Response.json({ code: 9001, message: 'no reward' })
    }
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(claimPosts, 1, 'UNKNOWN_TYPE 与非 claimable 项不得触发领取')
  // 2026-12-13 错误分级：HTTP 200 + 业务非 0 码是上游**明确拒绝**（副作用已被
  // 否定），记确定 failed（手动可重试），不再伪装成 pending 卡死整个账号。
  assert.equal(res.outcome, 'failed')
  assert.notEqual(res.unsubmitted, true)
})

test('CodeArts 签到：claim+confirm 全成功才计 claimed', async () => {
  const res = await codeartsSpec.checkin(codeartsHandle(async (url) => {
    const target = String(url)
    if (target.includes('/delivery?channel=IDE')) {
      return Response.json({ code: 0, data: { items: [
        { type: 'USER_LOGIN', campaignId: 'camp-ok', claimable: true, status: 'PENDING' },
      ] } })
    }
    if (target.includes('/delivery?channel=DESKTOP')) return Response.json({ code: 0, data: { items: [] } })
    if (target.endsWith('/v1/ops/claim')) return Response.json({ code: 0, data: { id: 'ben-ok' } })
    if (target.endsWith('/v1/ops/confirm')) return Response.json({ code: 0, data: { id: 'ben-ok', status: 'CONFIRMED', claimedAt: new Date().toISOString() } })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.deepEqual(res, { outcome: 'claimed', credit: null })
})

test('CodeArts 只读签到状态按证据分级，查询不提交申请', async () => {
  const writes = []
  const run = delivery => {
    const handle = codeartsHandle(async (url, init) => {
      if (init?.method && init.method !== 'GET') writes.push(String(url))
      return Response.json(typeof delivery === 'function' ? delivery(new URL(url).searchParams.get('channel')) : delivery)
    })
    return handle
  }
  const evidence = { code: 0, data: { items: [{ type: 'USER_LOGIN', campaignId: 'c1', status: 'CONFIRMED', claimable: false, benefitAmount: 80 }] } }
  assert.equal((await codeartsSpec.checkinStatus(run(evidence), {})).outcome, 'done')
  const claimable = { code: 0, data: { items: [{ type: 'USER_LOGIN', campaignId: 'c2', status: 'PENDING', claimable: true }] } }
  assert.deepEqual(await codeartsSpec.checkinStatus(run(claimable), {}), { outcome: 'not-claimed' })
  const claimed = { code: 0, data: { items: [{ type: 'USER_LOGIN', campaignId: 'c3', status: 'CLAIMED', claimed: true }] } }
  assert.deepEqual(await codeartsSpec.checkinStatus(run(claimed), {}), { outcome: 'settling' })
  const empty = { code: 0, data: { items: [] } }
  assert.equal((await codeartsSpec.checkinStatus(run(empty), {})).outcome, 'inactive')
  const broken = { code: 500, message: 'boom' }
  assert.deepEqual(await codeartsSpec.checkinStatus(run(broken), {}), { outcome: 'failed' })
  assert.deepEqual(await codeartsSpec.checkinStatus(run(ch => ch === 'IDE' ? broken : empty), {}), { outcome: 'failed' })
  // 一路失败但另一路已证实入账：按终态证据报 done，不拿部分失败掩盖已证实的入账结果。
  assert.deepEqual(await codeartsSpec.checkinStatus(run(ch => ch === 'IDE' ? broken : evidence), {}), { outcome: 'done', credit: 80 })
  assert.equal(writes.length, 0, '状态查询不得触发 trigger/claim/confirm 等写端点')
})

test('CodeArts 错误分级：4xx 明确拒绝记 failed 不卡 pending；同活动 IDE 通道占先', async () => {
  // ① claim 被 403 明确拒绝（WAF/资格）：副作用未发生，记确定 failed（可手动重试），
  //    不再伪装成 pending response-unconfirmed 卡死整个账号（2026-12-13 实缺陷）。
  let claimPosts = 0
  const rejected = await codeartsSpec.checkin(codeartsHandle(async (url) => {
    const target = String(url)
    if (target.includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [
      { type: 'USER_LOGIN', campaignId: 'camp-403', claimable: true, status: 'PENDING' },
    ] } })
    if (target.endsWith('/v1/ops/claim')) {
      claimPosts++
      return Response.json({ error_code: 'TM.00000001', message: 'waf blocked' }, { status: 403 })
    }
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(rejected.outcome, 'failed')
  assert.equal(claimPosts, 1, '明确拒绝不重放')

  // ② 同活动两通道都下发：IDE 占先，claim 带 channel:'IDE' + 幂等键，
  //    confirm 一律 campaignId（不再按通道分叉成 userBenefitId）。
  const claimBodies = [], confirmBodies = []
  const dual = await codeartsSpec.checkin(codeartsHandle(async (url, init) => {
    const target = String(url)
    if (target.includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [
      { type: 'USER_LOGIN', campaignId: 'dup-1', claimable: true, status: 'PENDING', benefitAmount: 50, userBenefitId: 'ub-1' },
    ] } })
    if (target.endsWith('/v1/ops/claim')) { claimBodies.push(JSON.parse(init.body)); return Response.json({ code: 0, data: { id: 'ben-1', benefitAmount: 50, claimedAt: new Date().toISOString() } }) }
    if (target.endsWith('/v1/ops/confirm')) {
      confirmBodies.push(JSON.parse(init.body))
      return Response.json({ code: 0, data: { id: 'ben-1', status: 'CONFIRMED', claimedAt: new Date().toISOString() } })
    }
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(dual.outcome, 'claimed')
  assert.equal(claimBodies.length, 1)
  assert.equal(claimBodies[0].channel, 'IDE', '同活动 IDE 通道占先')
  assert.ok(claimBodies[0].idempotentKey, 'IDE claim 也带幂等键')
  assert.deepEqual(confirmBodies[0], { campaignId: 'dup-1' }, 'confirm 一律 campaignId')

  // ③ claim 401（STS 提前失效）：强刷凭据一次并重试，成功后正常 claimed。
  let refreshed = 0, attempts = 0
  const authHandle = {
    fetch: async (url, init) => {
      const target = String(url)
      if (target.includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [
        { type: 'USER_LOGIN', campaignId: 'camp-auth', claimable: true, status: 'PENDING' },
      ] } })
      if (target.endsWith('/v1/ops/claim')) {
        attempts++
        if (attempts === 1) return Response.json({ error_code: 'APIG.0602', message: 'token expired' }, { status: 401 })
        return Response.json({ code: 0, data: { id: 'ben-auth', claimedAt: new Date().toISOString() } })
      }
      if (target.endsWith('/v1/ops/confirm')) {
        return Response.json({ code: 0, data: { id: 'ben-auth', status: 'CONFIRMED', claimedAt: new Date().toISOString() } })
      }
      return Response.json({ code: 0, data: {} })
    },
    getCredential: async () => ({ accessKey: 'AK', secretKey: 'SK', securityToken: refreshed ? 'ST-NEW' : 'ST', expiresAt: Date.now() + 3_600_000, refreshToken: 'RT' }),
    saveCredential: async () => true,
  }
  // 强刷走 refreshToken 路径会打 STS 端点；这里让刷新失败回落原凭据，
  // 但 postOps 的 auth 重试仍应发生（用原凭据重试一次，上游第二次放行）。
  const authRes = await codeartsSpec.checkin(authHandle, {})
  assert.equal(attempts, 2, '401 后重试一次')
  assert.ok(['claimed', 'already-claimed'].includes(authRes.outcome))
})

test('CodeArts 今日已领与旧笔幂等重放：40001 按已领、旧 claimedAt 不冒报新积分', async () => {
  // ① 无键 claim 回 200 + 40001「尚未到达权益刷新时间」= 今日已领（2026-12-13
  //    活体实测），按 already-claimed 处理，不是 failed 也不诱导重试。
  const already = await codeartsSpec.checkin(codeartsHandle(async (url) => {
    const target = String(url)
    if (target.includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [
      { type: 'USER_LOGIN', campaignId: 34, claimable: true, status: 'PENDING', benefitAmount: 100 },
    ] } })
    if (target.endsWith('/v1/ops/claim')) return Response.json({ code: 40001, message: '尚未到达权益刷新时间，暂时无法领取', data: null })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(already.outcome, 'already-claimed')

  // ② 幂等重放回**旧业务日**的 benefit（claimedAt 昨天）：不冒报本次 +100，
  //    按已领处理（活体实测：今日键重放回 11-25 旧笔）。
  // 用 -24h 而不是 -20h：北京 20:00–24:00 时 -20h 仍落在同一天（Astra 发现）
  const yesterday = new Date(Date.now() - 24 * 3_600_000).toISOString()
  const replay = await codeartsSpec.checkin(codeartsHandle(async (url) => {
    const target = String(url)
    if (target.includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [
      { type: 'USER_LOGIN', campaignId: 34, claimable: true, status: 'PENDING', benefitAmount: 100 },
    ] } })
    if (target.endsWith('/v1/ops/claim')) return Response.json({ code: 0, data: { id: 3938376, totalAmount: 100, claimedAt: yesterday, status: 'CONFIRMED' } })
    if (target.endsWith('/v1/ops/confirm')) return Response.json({ code: 0, data: { id: 2427619, totalAmount: 1800, claimedAt: '2026-11-25T20:22:53.909Z', status: 'CONFIRMED' } })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(replay.outcome, 'already-claimed', '旧笔重放不得冒报 claimed +100')

  // ③ CLAIMED 补 confirm 结算旧账（回执 claimedAt 旧日）：同样按已领，不冒报。
  const settleOld = await codeartsSpec.checkin(codeartsHandle(async (url) => {
    const target = String(url)
    if (target.includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [
      { type: 'USER_LOGIN', campaignId: 34, claimable: false, status: 'CLAIMED', benefitAmount: 100 },
    ] } })
    if (target.endsWith('/v1/ops/confirm')) return Response.json({ code: 0, data: { id: 2427619, totalAmount: 1800, claimedAt: '2026-11-25T20:22:53.909Z', status: 'CONFIRMED' } })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(settleOld.outcome, 'already-claimed')

  // ④ 今日新发放（claimedAt 今天）照常计 claimed +100。
  const fresh = await codeartsSpec.checkin(codeartsHandle(async (url) => {
    const target = String(url)
    if (target.includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [
      { type: 'USER_LOGIN', campaignId: 34, claimable: true, status: 'PENDING', benefitAmount: 100 },
    ] } })
    if (target.endsWith('/v1/ops/claim')) return Response.json({ code: 0, data: { id: 999, totalAmount: 100, claimedAt: new Date().toISOString(), status: 'CLAIMED' } })
    if (target.endsWith('/v1/ops/confirm')) return Response.json({ code: 0, data: { id: 999, totalAmount: 100, claimedAt: new Date().toISOString(), status: 'CONFIRMED' } })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(fresh.outcome, 'claimed')
  assert.equal(fresh.credit, 100)
})

// —— 已确认状态误报修复：AStudio 入账证据、业务码判定与只读状态方法 ——

const ASTUDIO_CRED = { ssoSessionId: 'sso-1', sessionToken: 'tok-1', accountId: 'acc-1' }
const astudioHandle = fetch => ({ fetch, getCredential: async () => ASTUDIO_CRED })

test('AStudio 签到：无入账证据记 pending，查询失败记 failed，不再误报 done', async () => {
  // 触发写入后流水仍无 GRANT：旧实现误报 done，现在必须 pending
  const pendingRes = await astudioSpec.checkin(astudioHandle(async (url) => {
    const target = String(url)
    if (target.includes('/points/details')) return Response.json({ code: 0, data: { records: [] } })
    if (target.includes('/client-popups/pending')) return Response.json({ code: 0, data: [] })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.deepEqual(pendingRes, { outcome: 'pending', pendingReason: 'response-unconfirmed' })

  let posts = 0
  const noReply = await astudioSpec.checkin(astudioHandle(async url => {
    const target = String(url)
    if (target.endsWith('/init-app')) {
      posts++
      throw new TypeError('network down')
    }
    if (target.includes('/points/details')) return Response.json({ code: 0, data: { records: [] } })
    return Response.json({ code: 0, data: [] })
  }), {})
  assert.deepEqual(noReply, { outcome: 'pending', pendingReason: 'no-response' })
  assert.equal(posts, 1)

  // 流水查询直接失败：不能继续写，记 failed + unsubmitted
  let wrote = false
  const failedRes = await astudioSpec.checkin(astudioHandle(async (url, init) => {
    if (init?.method === 'POST') wrote = true
    throw new Error('network down')
  }), {})
  assert.equal(failedRes.outcome, 'failed')
  assert.equal(failedRes.unsubmitted, true)
  assert.equal(wrote, false)

  // 业务拒绝（非死会话）：同样不能断言未入账
  const refusedRes = await astudioSpec.checkin(astudioHandle(async (url) => {
    const target = String(url)
    if (target.includes('/points/details')) return Response.json({ code: 9001, message: 'denied' })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(refusedRes.outcome, 'failed')

  // 有今日 GRANT 流水：already-claimed，不触发任何写
  let wrote2 = false
  const grantRow = { operation: 'GRANT', reason: '每日登录奖励', amount: 30 }
  const doneRes = await astudioSpec.checkin(astudioHandle(async (url, init) => {
    if (init?.method === 'POST') wrote2 = true
    const target = String(url)
    if (target.includes('/points/details')) return Response.json({ code: 0, data: { records: [grantRow] } })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(doneRes.outcome, 'already-claimed')
  assert.equal(doneRes.credit, 30)
  assert.equal(wrote2, false)
})

test('AStudio claimRewards：业务码判定成败，HTTP 200 但 code 拒绝不得计已领', async () => {
  const popup = { componentType: 'NEW_USER_DIALOG', popupId: 7, instanceKey: 'inst-7' }
  // /complete 业务拒绝：claimed 不得增长，记 failed 且不可盲目重试
  const refused = await astudioSpec.claimRewards(astudioHandle(async (url) => {
    const target = String(url)
    if (target.includes('/client-popups/pending')) return Response.json({ code: 0, data: [popup] })
    if (target.includes('/client-popups/complete')) return Response.json({ code: 5001, message: 'already taken' })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(refused.kind, 'failed')

  // /complete 业务成功：才计 claimed
  const ok = await astudioSpec.claimRewards(astudioHandle(async (url) => {
    const target = String(url)
    if (target.includes('/client-popups/pending')) return Response.json({ code: 0, data: [popup] })
    if (target.includes('/client-popups/complete')) return Response.json({ code: 0, data: {} })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.deepEqual(ok, { kind: 'claimed', claimed: 1 })

  // 无可领弹窗：done
  const none = await astudioSpec.claimRewards(astudioHandle(async (url) => {
    const target = String(url)
    if (target.includes('/client-popups/pending')) return Response.json({ code: 0, data: [{ ...popup, componentType: 'DAILY_REWARD_DIALOG' }] })
    assert.fail('每日弹窗只能由签到提交')
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.deepEqual(none, { kind: 'empty', claimed: 0, retryable: true })

  // 弹窗查询传输失败：failed + retryable
  const boom = await astudioSpec.claimRewards(astudioHandle(async () => { throw new Error('down') }), {})
  assert.equal(boom.kind, 'failed')
  assert.equal(boom.retryable, true)
})

test('AStudio 只读状态：checkinStatus 按流水证据分级，rewardStatus 按弹窗分级', async () => {
  const grantRow = { operation: 'GRANT', reason: '每日登录奖励', amount: 10 }
  // 有入账证据 → done；无证据 → pending；查询异常 → failed
  const done = await astudioSpec.checkinStatus(astudioHandle(async (url) => {
    if (String(url).includes('/points/details')) return Response.json({ code: 0, data: { records: [grantRow] } })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(done.outcome, 'done')
  assert.equal(done.credit, 10)
  const pendingRes = await astudioSpec.checkinStatus(astudioHandle(async (url) => {
    if (String(url).includes('/points/details')) return Response.json({ code: 0, data: { records: [] } })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(pendingRes.outcome, 'pending')
  const failedRes = await astudioSpec.checkinStatus(astudioHandle(async () => { throw new Error('down') }), {})
  assert.equal(failedRes.outcome, 'failed')

  // rewardStatus：可领弹窗 → pending；无弹窗 → empty；死会话/查询失败 → failed
  const popup = { componentType: 'NEW_USER_DIALOG', popupId: 3, instanceKey: 'k3' }
  const p1 = await astudioSpec.rewardStatus(astudioHandle(async (url) => {
    if (String(url).includes('/client-popups/pending')) return Response.json({ code: 0, data: [popup] })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(p1.kind, 'pending')
  const p2 = await astudioSpec.rewardStatus(astudioHandle(async (url) => {
    if (String(url).includes('/client-popups/pending')) return Response.json({ code: 0, data: [] })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(p2.kind, 'empty')
  const p3 = await astudioSpec.rewardStatus(astudioHandle(async (url) => {
    if (String(url).includes('/client-popups/pending')) return Response.json({ code: 1002 })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(p3.kind, 'failed')
})

test('AStudio 额度：只有推理 Token 时报 no_web_session，不去请求积分接口', async () => {
  // 真实报障：账号能推理，但账号行的数值位一直停在「额度待更新」。
  // 根因：没有网页会话（ssoSessionId）时积分根本读不到，旧实现只返回 balance:null
  // 且不带 error，界面于是以为「下次会更新」。
  const requests = []
  const usage = await astudioSpec.fetchUsage({
    getCredential: async () => ({ modelBearerToken: 'mb-1', accountId: 'acc-1' }),
    fetch: async (url) => {
      requests.push(String(url))
      return Response.json({ code: 0, data: { models: [] } })
    },
  }, {})

  assert.equal(usage.signedIn, true, '推理 Token 有效，账号仍是已登录')
  assert.equal(usage.error, 'no_web_session')
  assert.equal(usage.balance, null)
  assert.deepEqual(usage.windows, [])
  // 关键：不得拿 account_id / token 去撞积分接口（实测必回 80000 并被误判登录失效）。
  assert.equal(requests.some(url => url.includes('/points/balance')), false,
    '无网页会话时不该请求积分接口')
})

test('AStudio 额度：account_id 不是会话凭据，仍按 no_web_session 处理', async () => {
  // 实测对照（2026-11-24）：points/balance 只认 ssoSessionId；
  // 单独带 account_id、单独带 token、或两者同带都回 code 80000。
  // 旧实现用「cookieHeader 非空」当判据，只有 accountId 的账号会走进联网分支，
  // 再被 80000 判成 auth_expired —— 用户看到「额度读不到 + 登录已失效」。
  for (const credential of [
    { modelBearerToken: 'mb-1', accountId: 'acc-1' },
    { modelBearerToken: 'mb-1', sessionToken: 'tok-1' },
    { modelBearerToken: 'mb-1', accountId: 'acc-1', sessionToken: 'tok-1' },
  ]) {
    const requests = []
    const usage = await astudioSpec.fetchUsage({
      getCredential: async () => credential,
      fetch: async (url) => {
        requests.push(String(url))
        return Response.json({ code: 0, data: { models: [] } })
      },
    }, {})
    assert.equal(usage.error, 'no_web_session', JSON.stringify(credential))
    assert.equal(usage.signedIn, true, '不能因缺网页会话就报登录失效')
    assert.equal(requests.some(url => url.includes('/points/balance')), false)
  }
})

test('AStudio 额度：有 ssoSessionId 时正常读积分并按分项给出窗口', async () => {
  const requests = []
  const usage = await astudioSpec.fetchUsage({
    getCredential: async () => ({ ssoSessionId: 'sso-1', accountId: 'acc-1' }),
    fetch: async (url) => {
      const target = String(url)
      requests.push(target)
      if (target.includes('/points/balance')) {
        return Response.json({
          code: 0,
          data: {
            totalBalance: 1300, memberTotal: 0, memberBalance: 0, buyTotal: 0, buyBalance: 0,
            activityTotal: 2000, activityBalance: 1300, activityNextExpireTime: '2026-12-23T17:59:17',
            sparkTotalBalance: 0,
          },
        })
      }
      if (target.includes('/membership/me')) return Response.json({ code: 0, data: { planName: '体验版' } })
      return Response.json({ code: 0, data: {} })
    },
  }, {})

  assert.ok(!usage.error)
  assert.equal(usage.balance, 1300)
  assert.equal(usage.plan, '体验版')
  assert.equal(usage.windows.length, 1, '只有活动包有额度，其余 0 不进窗口')
  assert.equal(usage.windows[0].name, '活动赠送积分')
  assert.equal(usage.windows[0].balance, 1300)
  // sparkTotalBalance 为 0 时不得编造出「星火积分」窗口。
  assert.equal(usage.windows.some(w => w.name === '星火积分'), false)
  assert.ok(requests.some(url => url.includes('/points/balance')))
})

test('AStudio 会员资料独立于额度：额度失败时保留已核实套餐，不把失败信封当套餐', async () => {
  const fetchUsage = (balance, member) => astudioSpec.fetchUsage({
    getCredential: async () => ({ ssoSessionId: 'fixture-sso' }),
    fetch: async url => String(url).endsWith('/points/balance') ? balance : member,
  }, {})
  const partial = await fetchUsage(new Response(null, { status: 503 }), Response.json({ code: 0, data: { planName: '专业版' } }))
  assert.equal(partial.signedIn, true)
  assert.equal(partial.plan, '专业版')
  assert.equal(partial.error, 'upstream_error')
  assert.equal(partial.updatedAt, null)
  const verifiedBalance = await fetchUsage(Response.json({ code: 0, data: { totalBalance: 0 } }),
    Response.json({ code: 1005, data: { planName: '不可展示' } }))
  assert.equal(verifiedBalance.plan, '')
  assert.equal(verifiedBalance.balance, 0)
  assert.equal(verifiedBalance.error, undefined)
  const expired = await fetchUsage(new Response(null, { status: 503 }), Response.json({ code: '80000' }))
  assert.deepEqual(expired, { signedIn: false, error: 'auth_expired' })
})

test('AStudio 额度：只有网页会话（无推理 Token）也能读积分', async () => {
  // 读额度只需要 ssoSessionId；早期把 modelBearerToken 当前置条件会误报 credential_error。
  const usage = await astudioSpec.fetchUsage({
    getCredential: async () => ({ ssoSessionId: 'sso-1' }),
    fetch: async (url) => {
      if (String(url).includes('/points/balance')) return Response.json({ code: 0, data: { totalBalance: 42 } })
      return Response.json({ code: 0, data: {} })
    },
  }, {})
  assert.ok(!usage.error)
  assert.equal(usage.balance, 42)
})

// —— CodeArts 并发闸与长工具名：离线请求链 mock 回归 ——

const codeartsInferUrl = `${codeartsSpec.baseUrl}/chat/completions`
const codeartsCutName = name => `${name.slice(0, 55)}_${createHash('sha256').update(name).digest('hex').slice(0, 8)}`

test('CodeArts 出站权益按目录声明，倍率与 free 展示标记不能添加权益头', async () => {
  const rows = parseCodeArtsBuiltinModels({ builtinModels: [
    { model_id: 'zero', credit: { ratio_display: 0 }, maas_type: 'standard', is_free_benefit: false },
    { model_id: 'promotion', credit: { ratio_display: '0' } },
    { model_id: 'unconfirmed', maas_type: 'benefit', is_free_benefit: 'false' },
    { model_id: 'benefit', is_free_benefit: true },
    { model_id: 'edu', is_free_benefit: true, maas_type: 'education' },
    { model_id: 'other', model_type: 'third' },
  ] })
  assert.equal(rows[0].rate, 0)
  const sent = []
  const transport = await codeartsSpec.createTransport(codeartsMockHandle({ account: 'fixture', scope: {},
    chat: async (_, init) => {
      sent.push(new Headers(init.headers).get('maas_type'))
      return Response.json({}, { status: 400 })
    },
  }))
  for (const row of rows) {
    const response = await transport.fetch(codeartsInferUrl, {
      method: 'POST', body: JSON.stringify({ model: row.id, messages: [] }),
    }, { row, request: { sessionId: 'fixture', model: row.id } })
    await response.body?.cancel()
  }
  assert.deepEqual(sent, [null, null, null, 'benefit', 'education'])
})

test('CodeArts 福利与教育分别查开关、校验业务回执，权益目录同名行优先于普通目录', async () => {
  for (const enabled of [false, true, 'true']) {
    const requests = []
    const models = await codeartsSpec.fetchModels({
      getCredential: async () => ({ accessKey: 'a', secretKey: 's', securityToken: 't' }),
      async fetch(url) {
        const { pathname, search } = new URL(url)
        if (pathname.endsWith('/builtin')) return Response.json({ builtinModels: [{ model_id: 'standard' }] })
        if (pathname.endsWith('/benefit-gateway-config')) return Response.json({ enabled })
        if (pathname.endsWith('/education-gateway-config')) return Response.json({ result: { enabled: true } })
        if (pathname.endsWith('/gateway/config')) {
          requests.push(search)
          return Response.json({ error_code: !search && enabled === 'true' ? 'failed' : '0000',
            result: { models: search ? [{ modelId: 'edu' }] : [{ modelId: 'gift' }, { model_id: 'standard' }] } })
        }
        return Response.json({ variants: {} })
      },
    }, {})
    assert.deepEqual(requests.sort(), enabled === true ? ['', '?channel=education'] : ['?channel=education'])
    assert.deepEqual(models.map(row => [row.id, row.meta.maasType]), enabled === true ? [
      ['gift', 'benefit'], ['standard', 'benefit'], ['edu', 'education'],
    ] : [
      ['edu', 'education'], ['standard', ''],
    ])
  }
})

test('CodeArts 额度：月度保留重置日，赠送/按需使用逐批到期且不冒用套餐 end_date', async () => {
  const now = Date.now(), end = new Date(now + 20 * 86_400_000).toISOString()
  const bonusExpiry = new Date(now + 3 * 86_400_000).toISOString()
  const onDemandExpiry = new Date(now + 7 * 86_400_000).toISOString()
  const grantExpiry = new Date(now + 2 * 86_400_000).toISOString()
  const requests = []
  const usage = await codeartsSpec.fetchUsage({
    getCredential: async () => ({ accessKey: 'a', secretKey: 's', securityToken: 't' }),
    fetch: async (url, init) => {
      requests.push([url, init])
      if (url.endsWith('/statistics/plugin')) return Response.json({ end_date: end, metrics: [
        { name: 'usageTotalPackageCredit', package_credit_amount: 100, package_credit_remain: 80 },
        { name: 'usageBasicPackageCredit', package_credit_amount: 60, package_credit_remain: 50 },
        { name: 'usageOnDemandPackageCredit', package_credit_amount: 20, package_credit_remain: 20 },
        { name: 'usageBonusPackageCredit', package_credit_amount: 20, package_credit_remain: 10 },
      ] })
      if (url.includes('/user/tokens/balance')) return Response.json({ result: { daily_token_limit: 100, daily_tokens_used: 0 } })
      if (url.endsWith('/package/credit/page')) {
        const query = JSON.parse(init.body)
        return Response.json({ data: { list: query.packageTypes.includes('ondemand')
          ? [{ packageType: 'ondemand', creditAmount: 20, creditUsed: 0, expiredTime: onDemandExpiry }]
          : [{ packageType: 'bonus', creditAmount: 20, creditUsed: 10, expiredTime: bonusExpiry },
            { packageType: 'bonus', creditAmount: 5, creditUsed: 0, expiredTime: new Date(now - 86_400_000).toISOString() }] } })
      }
      if (url.endsWith('/v1/ops/credit/overview')) return Response.json({ data: { items: [{ campaignId: 'c1', totalClaimed: 10, totalConsumed: 0, totalExpired: 0 }] } })
      if (url.includes('/v1/ops/credit/campaign/c1')) return Response.json({ data: { benefits: [{ claimedAmount: 10, consumedAmount: 0, expiredAmount: 0, expireAt: grantExpiry }] } })
      throw new Error('unexpected ' + url)
    },
  }, {})
  const byName = Object.fromEntries(usage.windows.map(row => [row.name, row]))
  assert.equal(byName['总积分包'].resetsAt, end)
  assert.equal(byName['基础积分包'].resetsAt, end)
  assert.equal(byName['赠送积分包'].resetsAt, undefined)
  assert.equal(byName['按需积分包'].resetsAt, undefined)
  assert.equal(byName['赠送积分包'].expiresAt, grantExpiry)
  assert.equal(byName['按需积分包'].expiresAt, onDemandExpiry)
  assert.equal(byName['总积分包'].expiresAt, grantExpiry)
  assert.ok(requests.every(([, init]) => init.redirect === 'error'), '所有签名读取都禁止跟随重定向')

  const unavailable = await codeartsSpec.fetchUsage({
    getCredential: async () => ({ accessKey: 'a', secretKey: 's', securityToken: 't' }),
    fetch: async url => {
      if (url.endsWith('/statistics/plugin')) return Response.json({ end_date: end, metrics: [
        { name: 'usageBonusPackageCredit', package_credit_amount: 20, package_credit_remain: 10 },
      ] })
      if (url.includes('/user/tokens/balance')) return Response.json({ result: {} })
      return new Response('unavailable', { status: 503 })
    },
  }, {})
  assert.equal(unavailable.windows[0].resetsAt, undefined)
  assert.equal(unavailable.windows[0].expiresAt, undefined, '逐批到期读取失败时缺席，不编造')
})

test('CodeArts OAuth 回调：非 GET 为 405，缺 code 或 error 立即给出拒绝结果', () => {
  const decide = codeartsTesting.codeArtsCallbackDecision
  assert.equal(decide('POST', '/oauth/callback?code=x').status, 405)
  assert.equal(decide('GET', '/oauth/callback').status, 400)
  assert.match(decide('GET', '/oauth/callback').error.message, /缺少授权码/)
  assert.match(decide('GET', '/oauth/callback?error=access_denied').error.message, /授权失败/)
  assert.deepEqual(decide('GET', '/oauth/callback?code=ok').result, { kind: 'code', code: 'ok' })
})

test('CodeArts 每日活动不把标题含登录的一次性 USER_LOGIN 礼包当每日签到', async () => {
  assert.equal(codeartsTesting.codeArtsIsDailyReward({ type: 'USER_LOGIN', title: '新手登录礼' }), false)
  assert.equal(codeartsTesting.codeArtsIsDailyReward({ type: 'USER_LOGIN', title: '每日登录' }), true)
  let claims = 0
  const result = await codeartsSpec.checkin(codeartsHandle(async url => {
    if (String(url).includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [
      { type: 'USER_LOGIN', campaignId: 'one-time', title: '登录礼包', claimable: true, status: 'PENDING' },
    ] } })
    if (String(url).endsWith('/v1/ops/claim')) claims++
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.deepEqual(result, { outcome: 'inactive', unsubmitted: true })
  assert.equal(claims, 0)
})

test('CodeArts 请求体超限伪装成 401/400 时最终返回 413，不续期不重放', async () => {
  for (const [status, text, content] of [
    [401, '{"error_code":"APIG.0301","error_msg":"calc ak sk signature fail:body too large"}', 'small'],
    [400, '{"error_code":"InferHub.001001005.400","error_msg":"The request param is invalid"}', 'x'.repeat(10_000_001)],
  ]) {
    let credentialReads = 0, chats = 0
    const scope = {}
    const transport = await codeartsSpec.createTransport({
      entry: { id: 'acc-large' }, transportScope: scope,
      getCredential: async () => { credentialReads++; return { accessKey: 'a', secretKey: 's', securityToken: 't', refreshToken: 'r' } },
      fetch: async (url, init) => {
        if (new URL(url).pathname.includes('/chat-session/heartbeat')) return Response.json({ status: 'ok' })
        chats++
        return new Response(text, { status })
      },
    })
    const credentialReadsBefore = credentialReads
    const response = await codeartsSend(transport, { model: 'GLM-5.2', messages: [{ role: 'user', content }] })
    assert.equal(response.status, 413)
    assert.equal(chats, 1)
    assert.equal(credentialReads, credentialReadsBefore + 1, '仅保留发送前的常规凭据检查，不触发强制续期')
    assert.equal((await response.json()).error.code, 'BODY_TOO_LARGE')
    assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-large'), { active: 0, waiting: 0 })
  }
})

test('CodeArts 正常空目录撤回旧权益，查询失败与空目录分开处理', async () => {
  assert.equal(codeartsSpec.acceptEmptyCatalog, true)
  const read = builtin => codeartsSpec.fetchModels({
    getCredential: async () => ({ accessKey: 'a', secretKey: 's', securityToken: 't' }),
    fetch: async url => url.endsWith('/builtin') ? Response.json(builtin) : Response.json({ enabled: false }),
  }, {})
  assert.deepEqual(await read({ data: { builtinModels: [] } }), [])
  assert.equal(await read({ error: true }), null)
})

test('CodeArts 同名模型权益按账号隔离，换号与已选传输不能沿用他号或旧目录的权益', async t => {
  const host = memoryHost(), provider = 'codearts'
  let sequence = 0, firstType = 'education'
  const manager = createManagedChannelManager(host, {
    ...codeartsSpec, sanitizeCredential: c => c, fetchUsage: undefined,
    async loginWithBrowser() { return { uid: String(++sequence), credential: { test: true } } },
    async fetchModels(handle) {
      return [{ id: 'same', name: 'same', meta: { maasType: handle.entry.uid === '1' ? firstType : '' } }]
    },
    async createTransport(handle) { return { fetch: () => handle.fetch('https://fixture.invalid') } },
  }, { createAdapter: async ({ rows, selectTransport }) => ({ adapter: { rows, selectTransport } }),
    fetch: async () => { throw new Error('unexpected request') } })
  t.after(() => manager.dispose())
  const first = await manager.call('managed.login', { provider })
  await manager.call('managed.login', { provider })
  await manager.call('managed.refreshModels', { provider })
  await manager.call('managed.setEnabled', { provider, enabled: true })
  const { adapter } = host.registered.at(-1)
  const route = await adapter.selectTransport('same', {})
  assert.equal(route.accountId, first.id)
  await assert.rejects(adapter.selectTransport('same', {}, new Set([first.id])), /不提供该模型/)
  firstType = ''
  await manager.call('managed.refreshModels', { provider })
  await assert.rejects(route.fetch(), /权益已变更/)
})

function codeartsMockHandle({ account, scope, chat }) {
  return {
    entry: { id: account },
    transportScope: scope,
    getCredential: async () => ({ accessKey: 'a', secretKey: 's', securityToken: 't' }),
    fetch: async (url, init) => {
      if (new URL(url).pathname.includes('/chat-session/heartbeat')) return Response.json({ status: 'ok' })
      return chat(url, init)
    },
  }
}

const codeartsSend = (transport, body, signal, sessionId = 'fixture-session') => transport.fetch(codeartsInferUrl, {
  method: 'POST', body: JSON.stringify(body), signal,
}, { row: { id: body.model, efforts: [] }, request: { sessionId, model: body.model } })

test('CodeArts 思考出站：off 用 disabled，未选档位注入 enabled，已选档位只发 reasoning_effort；大陆网关省略 stop', async () => {
  const cases = [
    { row: { id: 'GLM-5.2', efforts: ['off', 'high'], meta: { offEffortWire: 'none' } }, request: { reasoningEffort: 'off' },
      input: { reasoning_effort: 'none', stop: ['###'] }, expected: { thinking: { type: 'disabled' } } },
    { row: { id: 'GLM-5.2', efforts: ['high'] }, request: {},
      input: { stop: '###' }, expected: { thinking: { type: 'enabled' } } },
    { row: { id: 'GLM-5.2', efforts: ['high'] }, request: { reasoningEffort: 'high' },
      input: { thinking: { type: 'adaptive' }, stop: ['x', 'y'] }, expected: { reasoning_effort: 'high' } },
    { row: { id: 'GLM-5.2', efforts: [] }, request: {}, input: { stop: 'x' }, expected: {} },
  ]
  for (const item of cases) {
    const sent = []
    const transport = await codeartsSpec.createTransport(codeartsMockHandle({ account: 'acc-thinking', scope: {},
      chat: (_url, init) => { sent.push(JSON.parse(init.body)); return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }) } }))
    const response = await transport.fetch(codeartsInferUrl, { method: 'POST', body: JSON.stringify({ model: 'GLM-5.2', messages: [], ...item.input }) },
      { row: item.row, request: { sessionId: 'thinking-session', model: 'GLM-5.2', ...item.request } })
    await response.text()
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0].thinking, item.expected.thinking)
    assert.equal(sent[0].reasoning_effort, item.expected.reasoning_effort)
    assert.equal('stop' in sent[0], false)
  }
})

test('CodeArts 上游 400 拒绝注入的 thinking 时删除该字段重试一次', async () => {
  const sent = []
  const transport = await codeartsSpec.createTransport(codeartsMockHandle({ account: 'thinking-retry', scope: {},
    chat: (_url, init) => {
      sent.push(JSON.parse(init.body))
      return sent.length === 1
        ? new Response('{"error_msg":"thinking is not supported"}', { status: 400 })
        : new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    } }))
  const response = await transport.fetch(codeartsInferUrl, { method: 'POST', body: JSON.stringify({ model: 'GLM-5.2', messages: [] }) },
    { row: { id: 'GLM-5.2', efforts: ['high'] }, request: { sessionId: 'thinking-retry', model: 'GLM-5.2' } })
  assert.equal(response.status, 200)
  await response.text()
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[0].thinking, { type: 'enabled' })
  assert.equal('thinking' in sent[1], false)
})

// 一条保持打开、可由测试关闭（EOF）的 SSE 响应，用于精确控制在途流的释放时机。
function codeartsHeldChat(calls, account) {
  return () => {
    let controller
    const body = new ReadableStream({ start(c) { controller = c } })
    calls.push({ account, close: () => controller.close() })
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  }
}

test('CodeArts 并发闸：同账号最多 3 条在途，第 4 条排队、释放后放行，跨账号独立', async () => {
  const scope = {}
  const calls = []
  const transportA = await codeartsSpec.createTransport(codeartsMockHandle({ account: 'acc-A', scope, chat: codeartsHeldChat(calls, 'acc-A') }))
  const transportB = await codeartsSpec.createTransport(codeartsMockHandle({ account: 'acc-B', scope, chat: codeartsHeldChat(calls, 'acc-B') }))
  const body = { model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }] }
  const countA = () => calls.filter(c => c.account === 'acc-A').length
  const r1 = await codeartsSend(transportA, body)
  const r2 = await codeartsSend(transportA, body)
  const r3 = await codeartsSend(transportA, body)
  assert.equal(countA(), 3)
  let admitted = false
  const p4 = codeartsSend(transportA, body).then(r => { admitted = true; return r })
  await new Promise(r => setImmediate(r))
  assert.equal(admitted, false, '第 4 条应排队而非直达上游')
  assert.equal(countA(), 3)
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-A'), { active: 3, waiting: 1 })
  const rB = await codeartsSend(transportB, body)
  assert.equal(calls.filter(c => c.account === 'acc-B').length, 1, '跨账号独立，不受 acc-A 占满影响')
  await r1.body.cancel()
  const r4 = await p4
  assert.equal(admitted, true)
  assert.equal(countA(), 4, '释放一条后排队者放行')
  await Promise.all([r2.body.cancel(), r3.body.cancel(), r4.body.cancel(), rB.body.cancel()])
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-A'), { active: 0, waiting: 0 })
})

test('CodeArts 并发闸：排队有界，满员后直接拒绝', async () => {
  const scope = {}
  const calls = []
  const transport = await codeartsSpec.createTransport(codeartsMockHandle({ account: 'acc-Q', scope, chat: codeartsHeldChat(calls, 'acc-Q') }))
  const body = { model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }] }
  const active = [await codeartsSend(transport, body), await codeartsSend(transport, body), await codeartsSend(transport, body)]
  const controllers = []
  const waiters = []
  for (let i = 0; i < 8; i += 1) {
    const c = new AbortController()
    controllers.push(c)
    waiters.push(codeartsSend(transport, body, c.signal).catch(() => {}))
  }
  await new Promise(r => setImmediate(r))
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-Q'), { active: 3, waiting: 8 })
  await assert.rejects(codeartsSend(transport, body), /并发排队已满/)
  controllers.forEach(c => c.abort())
  await Promise.all(waiters)
  await Promise.all(active.map(r => r.body.cancel()))
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-Q'), { active: 0, waiting: 0 })
})

test('CodeArts 并发闸：排队可取消，取消的请求不直达上游', async () => {
  const scope = {}
  const calls = []
  const transport = await codeartsSpec.createTransport(codeartsMockHandle({ account: 'acc-X', scope, chat: codeartsHeldChat(calls, 'acc-X') }))
  const body = { model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }] }
  const r1 = await codeartsSend(transport, body)
  const r2 = await codeartsSend(transport, body)
  const r3 = await codeartsSend(transport, body)
  const c = new AbortController()
  const p4 = codeartsSend(transport, body, c.signal)
  await new Promise(r => setImmediate(r))
  assert.equal(calls.length, 3)
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-X'), { active: 3, waiting: 1 })
  c.abort()
  await assert.rejects(p4, e => e.name === 'AbortError')
  assert.equal(calls.length, 3, '取消的排队请求未发出上游')
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-X'), { active: 3, waiting: 0 })
  await r1.body.cancel()
  await new Promise(r => setImmediate(r))
  assert.equal(calls.length, 3, '队列已空，释放许可不会幽灵放行')
  await Promise.all([r2.body.cancel(), r3.body.cancel()])
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-X'), { active: 0, waiting: 0 })
})

test('CodeArts 并发闸：上游异常与非 200 响应释放许可，不泄漏并发位', async () => {
  const scope = {}
  let mode = 'throw'
  const transport = await codeartsSpec.createTransport(codeartsMockHandle({
    account: 'acc-E', scope,
    chat: () => {
      if (mode === 'throw') throw new Error('network down')
      if (mode === '500') return new Response('err', { status: 500 })
      return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    },
  }))
  const body = { model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }] }
  await assert.rejects(codeartsSend(transport, body), /network down/)
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-E'), { active: 0, waiting: 0 })
  mode = '500'
  const r500 = await codeartsSend(transport, body)
  assert.equal(r500.status, 500)
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-E'), { active: 0, waiting: 0 })
})

test('CodeArts 并发闸：流读完（EOF）释放许可并放行排队者', async () => {
  const scope = {}
  const calls = []
  const transport = await codeartsSpec.createTransport(codeartsMockHandle({ account: 'acc-F', scope, chat: codeartsHeldChat(calls, 'acc-F') }))
  const body = { model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }] }
  const r1 = await codeartsSend(transport, body)
  const r2 = await codeartsSend(transport, body)
  const r3 = await codeartsSend(transport, body)
  const p4 = codeartsSend(transport, body)
  await new Promise(r => setImmediate(r))
  assert.equal(calls.length, 3)
  calls[0].close()
  assert.equal(await r1.text(), '')
  const r4 = await p4
  assert.equal(calls.length, 4, '读完释放后排队者放行')
  await Promise.all([r2.body.cancel(), r3.body.cancel(), r4.body.cancel()])
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-F'), { active: 0, waiting: 0 })
})

test('CodeArts 长工具名：出站确定性别名（历史/tool_choice/碰撞保护），SSE 响应还原原名', async () => {
  const prefix = 'mcp__server__' + 'x'.repeat(42) // 55 字符公共前缀
  const longA = `${prefix}_discover_project`
  const longB = `${prefix}_discover_project_extra`
  const longC = 'mcp__another__' + 'y'.repeat(60)
  const naturalC = codeartsCutName(longC) // 64 字符，作为已有短名制造碰撞
  const short = 'read_file'
  const tools = [longA, longB, longC, naturalC, short].map(name => ({ type: 'function', function: { name, description: 'd', parameters: {} } }))
  const messages = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: longA, arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_1', name: longA, content: 'ok' },
  ]
  let sent
  const transport = await codeartsSpec.createTransport(codeartsMockHandle({
    account: 'acc-T', scope: {},
    chat: (url, init) => {
      sent = JSON.parse(init.body)
      const aliasA = sent.tools[0].function.name
      const frame = { model: 'GLM-5.2', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_x', type: 'function', function: { name: aliasA, arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }
      return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    },
  }))
  const res = await codeartsSend(transport, { model: 'GLM-5.2', messages, tools, tool_choice: { type: 'function', function: { name: longB } } })
  // 出站：全部不超 64，确定性截断，公共前缀靠哈希区分，碰撞加盐。
  assert.ok(sent.tools.every(t => t.function.name.length <= 64))
  const [aliasA, aliasB, aliasC] = sent.tools.slice(0, 3).map(t => t.function.name)
  assert.equal(aliasA, codeartsCutName(longA), '同一名字每次截成同一别名')
  assert.equal(aliasB, codeartsCutName(longB))
  assert.notEqual(aliasA, aliasB, '公共前缀相同的两个长名靠哈希区分')
  assert.notEqual(aliasC, naturalC, '与已有短名碰撞时加盐重截')
  assert.equal(sent.tools[3].function.name, naturalC, '已有短名不被改动')
  assert.equal(sent.tools[4].function.name, short)
  // 历史调用与 tool_choice 与工具声明用同一别名。
  assert.equal(sent.messages[1].tool_calls[0].function.name, aliasA)
  assert.equal(sent.messages[2].name, aliasA)
  assert.equal(sent.tool_choice.function.name, aliasB)
  // 响应：别名还原回 Agent 自己的原名。
  const frames = (await res.text()).trim().split('\n\n').map(l => l.slice(6)).map(d => d === '[DONE]' ? d : JSON.parse(d))
  assert.equal(frames[0].choices[0].delta.tool_calls[0].function.name, longA)
  assert.equal(frames[0].choices[0].finish_reason, 'tool_calls')
  assert.equal(frames.at(-1), '[DONE]')
})

test('CodeArts 长工具名：名字逐片到达仍拼回原名', async () => {
  const long = 'mcp__server__' + 'z'.repeat(52)
  const alias = codeartsCutName(long)
  const pieces = [alias.slice(0, 10), alias.slice(10, 55), alias.slice(55, 60), alias.slice(60)]
  const frames = pieces.map((p, i) => ({
    model: 'GLM-5.2',
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...(i === 0 ? { id: 'call_f', type: 'function' } : {}), function: { name: p, ...(i === pieces.length - 1 ? { arguments: '{}' } : {}) } }] }, finish_reason: i === pieces.length - 1 ? 'tool_calls' : null }],
  }))
  const transport = await codeartsSpec.createTransport(codeartsMockHandle({
    account: 'acc-S', scope: {},
    chat: () => new Response(`${frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }),
  }))
  const res = await codeartsSend(transport, { model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: long, description: 'd', parameters: {} } }] })
  const out = (await res.text()).trim().split('\n\n').map(l => l.slice(6)).map(d => d === '[DONE]' ? d : JSON.parse(d))
  const joined = out.filter(f => f !== '[DONE]').flatMap(f => f.choices?.[0]?.delta?.tool_calls?.map(c => c.function?.name ?? '') ?? []).join('')
  assert.equal(joined, long, '分片别名还原后拼接应等于原名')
  assert.equal(out.filter(f => f !== '[DONE]').at(-1).choices[0].finish_reason, 'tool_calls')
})

test('CodeArts 长工具名：JSON 完成体还原原名', async () => {
  const long = 'mcp__server__' + 'j'.repeat(52)
  let sent
  const transport = await codeartsSpec.createTransport(codeartsMockHandle({
    account: 'acc-J', scope: {},
    chat: (url, init) => {
      sent = JSON.parse(init.body)
      const alias = sent.tools[0].function.name
      return Response.json({ model: 'GLM-5.2', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'cJ', type: 'function', function: { name: alias, arguments: '{}' } }] }, finish_reason: 'stop' }] }, { headers: { 'content-type': 'application/json' } })
    },
  }))
  const res = await codeartsSend(transport, { model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: long, description: 'd', parameters: {} } }] })
  const first = JSON.parse((await res.text()).trim().split('\n\n')[0].slice(6))
  assert.equal(first.choices[0].delta.tool_calls[0].function.name, long)
  assert.equal(first.choices[0].finish_reason, 'tool_calls')
})

test('CodeArts 名字分片未凑齐：收尾补发残留不丢失', async () => {
  const long = 'mcp__server__' + 'k'.repeat(52)
  const partial = codeartsCutName(long).slice(0, 60)
  const frame = { model: 'GLM-5.2', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'cK', type: 'function', function: { name: partial } }] }, finish_reason: null }] }
  const transport = await codeartsSpec.createTransport(codeartsMockHandle({
    account: 'acc-K', scope: {},
    chat: () => new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }),
  }))
  const res = await codeartsSend(transport, { model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: long, description: 'd', parameters: {} } }] })
  const out = (await res.text()).trim().split('\n\n').map(l => l.slice(6)).map(d => d === '[DONE]' ? d : JSON.parse(d))
  const joined = out.filter(f => f !== '[DONE]').flatMap(f => f.choices?.[0]?.delta?.tool_calls?.map(c => c.function?.name ?? '') ?? []).join('')
  assert.equal(joined, partial, '暂存的别名残留应在收尾补发')
})

test('CodeArts 并发上限 TM.00001041 转 429 安全换号，不重放原请求', async () => {
  const scope = {}
  let chatPosts = 0
  const transport = await codeartsSpec.createTransport(codeartsMockHandle({
    account: 'acc-C', scope,
    chat: () => {
      chatPosts += 1
      return new Response(JSON.stringify({ error_code: 'TM.00001041', error_msg: '并发会话数已达上限(3个)' }), { status: 400 })
    },
  }))
  const res = await codeartsSend(transport, { model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(res.status, 429)
  assert.equal(chatPosts, 1, '上限错误只发一次，绝不重放')
  const body = await res.json()
  assert.equal(body.error.code, 'TM.00001041')
  assert.match(body.error.message, /CodeArts/)
  assert.doesNotMatch(JSON.stringify(body), /error_msg|已达上限\(3个\)/, '不泄露上游原始错误文本')
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-C'), { active: 0, waiting: 0 })
})

test('CodeArts 上限 429 经适配器轮换到另一账号（完整请求链）', async () => {
  let capturedFetch = null
  const peers = {
    assemblePiAiAdapter: ({ api }) => ({ providerIds: ['codearts'], adapter: { api } }),
    openAICompletionsApi: () => ({ stream: (_m, _c, o) => { capturedFetch = o.fetch; return [] }, streamSimple: (_m, _c, o) => { capturedFetch = o.fetch; return [] } }),
    anthropicMessagesApi: () => ({}),
    openAIResponsesApi: null,
  }
  const scope = {}
  const trA = await codeartsSpec.createTransport(codeartsMockHandle({ account: 'acc-A', scope, chat: () => new Response(JSON.stringify({ error_code: 'TM.00001041' }), { status: 400 }) }))
  const trB = await codeartsSpec.createTransport(codeartsMockHandle({ account: 'acc-B', scope, chat: () => new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }) }))
  const order = []
  const built = await createManagedAdapter({
    spec: codeartsSpec,
    rows: [{ id: 'GLM-5.2', name: 'GLM-5.2', enabled: true, contextWindow: 1_048_576, maxOutputLength: 65_536, efforts: [] }],
    selectTransport: async (_m, _r, exclude) => {
      const pick = exclude?.has('acc-A') ? { id: 'acc-B', tr: trB } : { id: 'acc-A', tr: trA }
      order.push(pick.id)
      return { accountId: pick.id, markRateLimited() {}, fetch: pick.tr.fetch }
    },
  }, peers)
  built.adapter.api.stream({ id: 'GLM-5.2', api: 'openai-completions' }, {}, {})
  const res = await capturedFetch(codeartsInferUrl, { method: 'POST', body: JSON.stringify({ model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }] }) })
  assert.deepEqual(order, ['acc-A', 'acc-B'])
  assert.equal(res.status, 200)
})

test('CodeArts 并发闸：许可超时只通知中止，不直接放行仍存活的流', async () => {
  const scope = {}
  let expired = false
  const release = await acquireCodeArtsStream(scope, 'acc-G', undefined, { onExpire: () => { expired = true }, holdMs: 20 })
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-G'), { active: 1, waiting: 0 })
  await new Promise(r => setTimeout(r, 60))
  assert.equal(expired, true, '超时触发中止回调')
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-G'), { active: 1, waiting: 0 }, '超时不得直接释放仍存活的许可')
  release()
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-G'), { active: 0, waiting: 0 })
})

test('CodeArts 许可超时真正 abort 原流，并经同一路径释放许可与心跳', async () => {
  const scope = {}
  const heartbeats = []
  let chatSignal
  const handle = {
    entry: { id: 'acc-H' }, transportScope: scope, permitHoldMs: 30,
    getCredential: async () => ({ accessKey: 'a', secretKey: 's', securityToken: 't' }),
    fetch: async (url, init) => {
      if (new URL(url).pathname.includes('/chat-session/heartbeat')) {
        heartbeats.push(new URL(url).searchParams.get('status'))
        return Response.json({ status: 'ok' })
      }
      chatSignal = init.signal
      return new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'text/event-stream' } })
    },
  }
  const transport = await codeartsSpec.createTransport(handle)
  const res = await codeartsSend(transport, { model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }] })
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-H'), { active: 1, waiting: 0 })
  const readEnd = res.body.getReader().read().then(r => r, e => e)
  await new Promise(r => setTimeout(r, 90))
  assert.equal(chatSignal.aborted, true, '超时应 abort 上游请求')
  const ended = await readEnd
  assert.ok(ended?.done === true || ended instanceof Error, '回复流应被中止或结束')
  assert.deepEqual(codeArtsStreamGateStats(scope, 'acc-H'), { active: 0, waiting: 0 }, '经同一路径释放许可')
  assert.ok(heartbeats.includes('idle'), '心跳租约一并释放')
})

test('CodeArts 名字还原边界：整名重复/分片后整名只补未发部分，不拼出重复', async () => {
  const long = 'mcp__server__' + 'w'.repeat(52)
  const alias = codeartsCutName(long)
  const scenarios = [[alias], [alias, alias], [alias.slice(0, 55), alias], [alias.slice(0, 10), alias.slice(10, 55), alias]]
  for (const pieces of scenarios) {
    const frames = pieces.map((p, i) => ({
      model: 'GLM-5.2',
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...(i === 0 ? { id: 'c', type: 'function' } : {}), function: { name: p, ...(i === pieces.length - 1 ? { arguments: '{}' } : {}) } }] }, finish_reason: i === pieces.length - 1 ? 'tool_calls' : null }],
    }))
    const transport = await codeartsSpec.createTransport(codeartsMockHandle({
      account: 'acc-W', scope: {},
      chat: () => new Response(`${frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }),
    }))
    const res = await codeartsSend(transport, { model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: long, description: 'd', parameters: {} } }] })
    const out = (await res.text()).trim().split('\n\n').map(l => l.slice(6)).map(d => d === '[DONE]' ? d : JSON.parse(d))
    const joined = out.filter(f => f !== '[DONE]').flatMap(f => f.choices?.[0]?.delta?.tool_calls?.map(c => c.function?.name ?? '') ?? []).join('')
    assert.equal(joined, long, `pieces=${JSON.stringify(pieces.map(p => p.length))} 不应拼出重复名字`)
  }
})

test('CodeArts 名字尾部在 finish 前发出（[DONE] 合成与显式 finish）', async () => {
  const long = 'mcp__server__' + 'v'.repeat(52)
  const partial = codeartsCutName(long).slice(0, 60)
  for (const ending of ['done', 'explicit']) {
    const first = { model: 'GLM-5.2', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c', type: 'function', function: { name: partial } }] }, finish_reason: null }] }
    let sse = `data: ${JSON.stringify(first)}\n\n`
    sse += ending === 'done'
      ? 'data: [DONE]\n\n'
      : `data: ${JSON.stringify({ model: 'GLM-5.2', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`
    const transport = await codeartsSpec.createTransport(codeartsMockHandle({ account: 'acc-V', scope: {}, chat: () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } }) }))
    const res = await codeartsSend(transport, { model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: long, description: 'd', parameters: {} } }] })
    const out = (await res.text()).trim().split('\n\n').map(l => l.slice(6)).map(d => d === '[DONE]' ? d : JSON.parse(d))
    const finishIdx = out.findIndex(f => f !== '[DONE]' && f.choices?.some(c => c.finish_reason != null))
    assert.ok(finishIdx >= 0)
    const namesOf = arr => arr.filter(f => f !== '[DONE]').flatMap(f => f.choices?.[0]?.delta?.tool_calls?.map(c => c.function?.name ?? '') ?? []).join('')
    assert.equal(namesOf(out.slice(0, finishIdx)), partial, `ending=${ending}: 名字尾部应在 finish 前发完`)
    assert.equal(namesOf(out.slice(finishIdx + 1)), '', `ending=${ending}: finish 后不应再有名字分片`)
  }
})

test('CodeArts 分类顺序与拒绝判据：5xx 不因正文鉴权码被重试，200+业务拒绝记失败', async () => {
  // ① 5xx 正文里夹带 APIG.0602：不得判成 auth 后强刷重发（领取可能已执行），
  //    必须按结果不明收敛。
  let claimPosts = 0
  const uncertain = await codeartsSpec.checkin(codeartsHandle(async (url) => {
    const target = String(url)
    if (target.includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [
      { type: 'USER_LOGIN', campaignId: 34, claimable: true, status: 'PENDING', benefitAmount: 100 },
    ] } })
    if (target.endsWith('/v1/ops/claim')) {
      claimPosts++
      return Response.json({ error_code: 'APIG.0602', message: 'gateway' }, { status: 502 })
    }
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(claimPosts, 1, '5xx 不得重放')
  assert.equal(uncertain.outcome, 'pending', '结果不明按待核实收敛')

  // ② claim 回 HTTP 200 + 业务非 0（非「已领」文案）：明确拒绝 → failed，可手动重试。
  let posts = 0
  const rejected = await codeartsSpec.checkin(codeartsHandle(async (url) => {
    const target = String(url)
    if (target.includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [
      { type: 'USER_LOGIN', campaignId: 34, claimable: true, status: 'PENDING', benefitAmount: 100 },
    ] } })
    if (target.endsWith('/v1/ops/claim')) { posts++; return Response.json({ code: 40010, message: '活动繁忙' }) }
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(posts, 1)
  assert.equal(rejected.outcome, 'failed')

  // ③ confirm 回 200 + 业务非 0 且重查未结算：claim 已提交、结算被拒 → failed（旧实现挂 pending）。
  const confirmRejected = await codeartsSpec.checkin(codeartsHandle(async (url) => {
    const target = String(url)
    if (target.includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [
      { type: 'USER_LOGIN', campaignId: 34, claimable: true, status: 'PENDING', benefitAmount: 100 },
    ] } })
    if (target.endsWith('/v1/ops/claim')) return Response.json({ code: 0, data: { id: 1, totalAmount: 100, claimedAt: new Date().toISOString() } })
    if (target.endsWith('/v1/ops/confirm')) return Response.json({ code: 40002, message: '结算繁忙' })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(confirmRejected.outcome, 'failed')
})

test('CodeArts 漏领防线：CLAIMED 不算已结算，混合状态核实不写整日已签', async () => {
  // ① status:'CLAIMED' + claimed:true 是「已提交未结算」，不得当成已领：
  //    claim 回该组合且带 id 时必须真的发 confirm（Astra 发现：旧实现 0 次 confirm 就报 claimed）。
  let confirms = 0
  const res = await codeartsSpec.checkin(codeartsHandle(async (url) => {
    const target = String(url)
    if (target.includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [
      { type: 'USER_LOGIN', campaignId: 34, claimable: true, status: 'PENDING', benefitAmount: 100 },
    ] } })
    if (target.endsWith('/v1/ops/claim')) {
      return Response.json({ code: 0, data: { id: 900, claimed: true, status: 'CLAIMED', totalAmount: 100, claimedAt: new Date().toISOString() } })
    }
    if (target.endsWith('/v1/ops/confirm')) { confirms++; return Response.json({ code: 0, data: { id: 900, status: 'CONFIRMED', totalAmount: 100 } }) }
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(confirms, 1, 'CLAIMED 必须补 confirm')
  assert.equal(res.outcome, 'claimed')

  // ② 只读核实：A 已 CONFIRMED、B 仍 claimable → 不得报 done（报 done 会写整日
  //    .confirmed，让 B 当天彻底漏领）。
  const mixed = await codeartsSpec.checkinStatus(codeartsHandle(async () =>
    Response.json({ code: 0, data: { items: [
      { type: 'USER_LOGIN', campaignId: 34, status: 'CONFIRMED', claimed: true, claimable: false, benefitAmount: 100 },
      { type: 'USER_LOGIN', campaignId: 35, status: 'PENDING', claimable: true, benefitAmount: 1000 },
    ] } })), {})
  assert.equal(mixed.outcome, 'not-claimed', '仍有可领活动时不能报 done')

  // ③ 全部已结算才报 done。
  const allDone = await codeartsSpec.checkinStatus(codeartsHandle(async () =>
    Response.json({ code: 0, data: { items: [
      { type: 'USER_LOGIN', campaignId: 34, status: 'CONFIRMED', claimed: true, claimable: false, benefitAmount: 100 },
    ] } })), {})
  assert.equal(allDone.outcome, 'done')

  // ④ 502 后回查命中 CLAIMED+claimed:true：结果不明（pending），不是 already-claimed。
  const replay = await codeartsSpec.checkin(codeartsHandle(async (url) => {
    const target = String(url)
    if (target.includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [
      { type: 'USER_LOGIN', campaignId: 34, claimable: true, status: 'PENDING', benefitAmount: 100 },
    ] } })
    if (target.endsWith('/v1/ops/claim')) return Response.json({ error_code: 'X' }, { status: 502 })
    return Response.json({ code: 0, data: {} })
  }), {})
  assert.equal(replay.outcome, 'pending')
})

test('CodeArts 补确认也要核对：显式未结算或结算了别的笔不冒报 +100', async () => {
  const base = {
    type: 'USER_LOGIN', campaignId: 34, claimable: false, status: 'CLAIMED', benefitAmount: 100, userBenefitId: 41,
  }
  const run = confirmData => codeartsSpec.checkin(codeartsHandle(async (url) => {
    const target = String(url)
    if (target.includes('/v1/ops/delivery')) return Response.json({ code: 0, data: { items: [base] } })
    if (target.endsWith('/v1/ops/confirm')) return Response.json({ code: 0, data: confirmData })
    return Response.json({ code: 0, data: {} })
  }), {})
  // ① confirm 回执仍是 CLAIMED：没结算，记不出 +100（按已领处理，不重放）。
  const stillClaimed = await run({ userBenefitId: 41, status: 'CLAIMED', claimedAt: new Date().toISOString() })
  assert.equal(stillClaimed.outcome, 'already-claimed')
  // ② 结算的是另一笔（id 42 vs 已知 41）：不冒报本次 +100。
  const other = await run({ id: 42, status: 'CONFIRMED', claimedAt: new Date().toISOString() })
  assert.equal(other.outcome, 'already-claimed')
  // ③ 结算的就是这一笔且是今天：正常计 claimed。
  const mine = await run({ userBenefitId: 41, status: 'CONFIRMED', claimedAt: new Date().toISOString(), totalAmount: 100 })
  assert.equal(mine.outcome, 'claimed')
  assert.equal(mine.credit, 100)
})
