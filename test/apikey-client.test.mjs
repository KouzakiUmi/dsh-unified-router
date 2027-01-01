import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const tick = () => new Promise(resolve => setImmediate(resolve))
function reactHarness() {
  const hooks = []; let cursor = 0; const scheduled = []
  return {
    hooks, begin() { cursor = 0 }, flush() { for (const run of scheduled.splice(0)) run() },
    dispose() { for (const hook of hooks) hook?.cleanup?.() },
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
      const index = cursor++
      if (!hooks[index]) hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
      return [hooks[index].value, value => { hooks[index].value = typeof value === 'function' ? value(hooks[index].value) : value }]
    },
    useRef(initial) { const index = cursor++; if (!hooks[index]) hooks[index] = { current: initial }; return hooks[index] },
    useEffect(run, deps) {
      const index = cursor++, old = hooks[index]
      if (!old || deps.some((value, i) => value !== old.deps[i])) scheduled.push(() => { old?.cleanup?.(); hooks[index] = { deps, cleanup: run() } })
    },
  }
}
function memoryStorage() {
  const data = new Map()
  return { getItem: key => data.has(key) ? data.get(key) : null, setItem: (key, value) => { data.set(key, String(value)) }, removeItem: key => { data.delete(key) } }
}
function loadClient(extraGlobals = {}) {
  const react = reactHarness(); let module
  vm.runInNewContext(source, { URL, AbortController, navigator: {}, ...extraGlobals, window: { __ModuleLoader__: { load(spec) {
    module = spec.factory(() => react)
  } } } }, { filename: 'client.js' })
  return { module, react }
}
const model = (id, extra = {}) => ({ id, name: id, enabled: true, vision: false, contextWindow: 524288, maxOutputLength: 65536,
  thinkingLevels: ['off', 'low'], defaultEffort: 'off', defaultVision: false, defaultContextWindow: 524288, defaultMaxOutputLength: 65536, params: {}, ...extra })
const snapshotOf = (provider, patch = {}) => ({ provider, hasApiKey: true, registerProvider: true, providerRegistered: true,
  catalogSource: 'remote', catalogError: false, updatedAt: 1, models: [model(provider + '-a'), model(provider + '-b', { enabled: false })], balance: null, ...patch })
function hostFixture() {
  const calls = []; const state = {}; const overrides = new Map()
  const snapshot = provider => (state[provider] ??= snapshotOf(provider))
  const call = async (method, payload, signal) => {
    calls.push({ method, payload })
    if (overrides.has(method)) return overrides.get(method)(payload, signal)
    const p = payload.provider
    if (method === 'apikey.snapshot') return { ok: true, value: snapshot(p) }
    if (method === 'apikey.setKey') { state[p] = { ...snapshot(p), hasApiKey: true }; return { ok: true, value: { hasApiKey: true } } }
    if (method === 'apikey.setEnabled') { state[p] = { ...snapshot(p), registerProvider: payload.enabled }; return { ok: true, value: { enabled: payload.enabled, providerRegistered: payload.enabled } } }
    if (method === 'apikey.setModelEnabled') return { ok: true, value: { modelId: payload.modelId, enabled: payload.enabled } }
    if (method === 'apikey.setModelParams') return { ok: true, value: { modelId: payload.modelId, ...model(payload.modelId), params: payload.params, contextWindow: payload.params.contextWindow ?? 524288 } }
    if (method === 'apikey.resetModels') return { ok: true, value: { enabledModelIds: [p + '-a'] } }
    if (method === 'provider.status') return { ok: true, value: { statuses: {} } }
    if (method === 'settings.snapshot') return { ok: true, value: { cursor: 'c1', entries: Object.fromEntries(Object.keys(state).map(id => [id + '/apikey.snapshot', { at: 5, stale: false, value: state[id] }])) } }
    return { ok: true, value: {} }
  }
  return { call, calls, state, overrides }
}
const treeNodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...(tree.children || []).flatMap(treeNodes)]
const textOf = tree => treeNodes(tree).flatMap(node => (node.children || []).filter(child => typeof child === 'string')).join('|')
const buttons = tree => treeNodes(tree).filter(node => node.type === 'button')

async function credentialFormFixture(providerId, providerTitle, rowName, componentName) {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  host.state[providerId] = snapshotOf(providerId, providerId === 'unisound'
    ? { hasConsoleSession: false, consoleLoginUrl: '', toolsSupported: true } : {})
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  treeNodes(render()).find(n => n.props['aria-label'] === `切换到 ${providerTitle}`).props.onClick(); await tick()
  treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
  treeNodes(render()).find(n => n.props['aria-label'] === `配置 ${rowName}`).props.onClick()
  const node = treeNodes(render()).find(n => n.type?.name === componentName)
  assert.ok(node, `找不到 ${componentName}`)
  return { node, react }
}

async function assertClearsOnlyAfterSuccess(node, react) {
  let succeeds = false
  const props = { ...node.props, onSave: async () => succeeds }
  const render = () => { react.begin(); const tree = node.type(props); react.flush(); return tree }
  const input = () => treeNodes(render()).find(n => (n.type === 'input' && n.props.type === 'password') || n.type === 'textarea')
  input().props.onChange({ target: { value: 'fixture-secret' } })
  await render().props.onSubmit({ preventDefault() {} })
  assert.equal(input().props.value, 'fixture-secret', '保存失败必须保留输入供修正或重试')
  succeeds = true
  await render().props.onSubmit({ preventDefault() {} })
  assert.equal(input().props.value, '', '保存成功后才清空凭据')
}

test('渠道快照按渠道 id 收编：只留白名单字段，Key 与脏值不进状态', async () => {
  const { module } = loadClient(); const host = hostFixture()
  host.state.agnes = { ...snapshotOf('agnes'), apiKey: 'NEVER_DISPLAY', token: 'NEVER_DISPLAY', catalogSource: 'bogus',
    balance: { used: 1.25, limit: 10, unlimited: false, unit: 'EUR' },
    models: [model('agnes-a', { secret: 'NEVER_DISPLAY' }), { id: '' }, null] }
  const store = module.createRouterStore(host.call, 'agnes')
  try {
    await store.load('agnes')
    const entry = store.getSnapshot().apikeys.agnes
    assert.equal(entry.ready, true)
    assert.equal(entry.catalogSource, 'fallback', '未知目录来源按离线兜底')
    assert.equal(entry.balance, null, '未知单位的用量丢弃')
    assert.deepEqual(entry.models.map(row => row.id), ['agnes-a'])
    assert.equal(JSON.stringify(store.getSnapshot()).includes('NEVER_DISPLAY'), false)
    assert.deepEqual(host.calls.filter(c => c.method === 'apikey.snapshot').map(c => c.payload.provider), ['agnes'])
  } finally { store.dispose() }
})

test('两个渠道的快照互不覆盖：切换渠道保留另一家已读到的状态', async () => {
  const { module } = loadClient(); const host = hostFixture()
  host.state.unisound = snapshotOf('unisound', { hasApiKey: false, registerProvider: false, providerRegistered: false })
  const store = module.createRouterStore(host.call, 'agnes')
  try {
    await store.load('agnes'); await store.load('unisound')
    const { apikeys } = store.getSnapshot()
    assert.equal(apikeys.agnes.hasApiKey, true)
    assert.equal(apikeys.unisound.hasApiKey, false)
  } finally { store.dispose() }
})

test('宿主快照同时更新两个渠道（后一个渠道看得到前一个的写入）', async () => {
  const { module } = loadClient(); const host = hostFixture()
  host.state.agnes = snapshotOf('agnes', { models: [model('agnes-a')] })
  host.state.unisound = snapshotOf('unisound', { models: [model('u2'), model('u2-flash')] })
  const store = module.createRouterStore(host.call, 'agnes')
  try {
    assert.equal(await store.readHostSnapshots(), true)
    const { apikeys } = store.getSnapshot()
    assert.equal(apikeys.agnes.models.length, 1)
    assert.equal(apikeys.unisound.models.length, 2)
  } finally { store.dispose() }
})

test('保存 Key：提供方未启用时自动启用；空 Key 不发请求', async () => {
  const { module } = loadClient(); const host = hostFixture()
  host.state.agnes = snapshotOf('agnes', { hasApiKey: false, registerProvider: false, providerRegistered: false })
  const store = module.createRouterStore(host.call, 'agnes')
  try {
    await store.load('agnes')
    host.calls.length = 0
    assert.equal(await store.agnesSetKey('   '), false)
    assert.equal(host.calls.length, 0)
    assert.match(store.getSnapshot().notice, /请输入 Agnes API Key/)
    assert.equal(await store.agnesSetKey('sk-fixture-key'), true)
    const methods = host.calls.map(c => c.method).filter(method => method !== 'apikey.snapshot')
    assert.deepEqual(methods, ['apikey.setKey', 'apikey.setEnabled'])
    assert.equal(JSON.stringify(host.calls.find(c => c.method === 'apikey.setKey').payload), JSON.stringify({ provider: 'agnes', apiKey: 'sk-fixture-key' }))
    assert.equal(store.getSnapshot().apikeys.agnes.registerProvider, true)
    assert.equal(JSON.stringify(store.getSnapshot()).includes('sk-fixture-key'), false)
  } finally { store.dispose() }
})

test('已启用提供方换 Key：凭据已保存但重新发布失败，提示区分两个结果', async () => {
  const { module } = loadClient(); const host = hostFixture()
  host.overrides.set('apikey.setKey', () => ({ ok: true, value: { hasApiKey: true, published: false } }))
  const store = module.createRouterStore(host.call, 'agnes')
  try {
    await store.load('agnes')
    assert.equal(await store.agnesSetKey('fixture'), true)
    assert.match(store.getSnapshot().notice, /已保存，模型提供方未能刷新/)
    assert.equal(host.calls.some(call => call.method === 'apikey.setEnabled'), false)
  } finally { store.dispose() }
})

test('保存 Key：提供方已启用时不重复启用', async () => {
  const { module } = loadClient(); const host = hostFixture()
  const store = module.createRouterStore(host.call, 'unisound')
  try {
    await store.load('unisound')
    host.calls.length = 0
    assert.equal(await store.unisoundSetKey('sk-fixture-key'), true)
    assert.equal(host.calls.some(c => c.method === 'apikey.setEnabled'), false)
  } finally { store.dispose() }
})

test('模型开关与参数：成功后就地更新，未知模型与异常响应不落状态', async () => {
  const { module } = loadClient(); const host = hostFixture()
  const store = module.createRouterStore(host.call, 'agnes')
  try {
    await store.load('agnes')
    host.calls.length = 0
    assert.equal(await store.agnesSetModelEnabled('missing', true), false)
    assert.equal(host.calls.length, 0)
    assert.equal(await store.agnesSetModelEnabled('agnes-b', true), true)
    assert.equal(store.getSnapshot().apikeys.agnes.models.find(row => row.id === 'agnes-b').enabled, true)
    assert.equal(host.calls.filter(c => c.method === 'apikey.snapshot').length, 0, '开关不触发重读')
    assert.equal(await store.agnesSetModelParams('agnes-a', { contextWindow: 200000 }), true)
    assert.equal(store.getSnapshot().apikeys.agnes.models.find(row => row.id === 'agnes-a').contextWindow, 200000)
    assert.equal(await store.agnesSetModelParams('agnes-a', { contextWindow: -1 }), false)
    assert.match(store.getSnapshot().notice, /模型参数无效/)
    host.overrides.set('apikey.setModelEnabled', async () => ({ ok: true, value: { modelId: 'other', enabled: true } }))
    assert.equal(await store.agnesSetModelEnabled('agnes-a', false), false)
    assert.equal(store.getSnapshot().apikeys.agnes.models.find(row => row.id === 'agnes-a').enabled, true)
    host.overrides.delete('apikey.setModelEnabled')
    assert.equal(await store.agnesResetModels(), true)
    assert.deepEqual(store.getSnapshot().apikeys.agnes.models.map(row => row.enabled), [true, false])
  } finally { store.dispose() }
})

test('其他渠道的方法与 provider 被拒：apikey 方法只认注册的渠道', async () => {
  const { module } = loadClient(); const host = hostFixture()
  const store = module.createRouterStore(host.call, 'agnes')
  try {
    await store.load('agnes')
    assert.equal(typeof store.unisoundSetKey, 'function')
    assert.equal(typeof store.agnesSetKey, 'function')
    assert.equal(store.sensenovaSetKey, undefined)
  } finally { store.dispose() }
})

test('设置页：卡片状态、模型分区与渠道分区按快照呈现', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  host.state.agnes = snapshotOf('agnes', { balance: { used: 1.25, limit: 10, unlimited: false, unit: 'USD', updatedAt: 3 } })
  host.state.unisound = snapshotOf('unisound', { hasApiKey: false, registerProvider: false, providerRegistered: false })
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req) { return host.call(req.method, req.payload) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  const tabs = treeNodes(render()).filter(n => typeof n.props['aria-label'] === 'string' && n.props['aria-label'].startsWith('切换到 '))
  const tab = name => tabs.find(n => n.props['aria-label'] === '切换到 ' + name)
  await tick()
  const cards = textOf(render())
  assert.match(cards, /Key 已配置 · 2 模型/)
  assert.match(cards, /待配置 Key · 2 模型/)

  tab('Agnes').props.onClick(); await tick(); render()
  let screen = textOf(render())
  assert.match(screen, /2 个模型|1 \/ 2 已启用/)
  assert.match(screen, /渠道运行中/)
  assert.ok(treeNodes(render()).some(n => n.props.role === 'switch' && /^启用模型 /.test(n.props['aria-label'] ?? '')), '模型行带开关')
  // 渠道分区：提供方开关、API Key、用量。
  treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick(); render()
  screen = textOf(render())
  assert.match(screen, /模型提供方/); assert.match(screen, /API Key/); assert.match(screen, /api\.agnes-ai\.cn/)
  assert.match(screen, /账户用量/); assert.match(screen, /已用 \$1\.25 \/ \$10\.00/)

  tab('云知声').props.onClick(); await tick(); render()
  treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick(); render()
  screen = textOf(render())
  assert.match(screen, /待配置 Key/); assert.match(screen, /先配置 API Key/)
  assert.doesNotMatch(screen, /账户用量/)
  const providerSwitch = treeNodes(render()).find(n => n.props.role === 'switch' && n.props['aria-label'] === '模型提供方')
  assert.equal(providerSwitch.props.disabled, true, '没有 Key 时提供方开关不可用')
})

test('媒体诊断收编：只留安全字段；Key/主机清单/签名 URL 不进状态', async () => {
  const { module } = loadClient(); const host = hostFixture()
  host.state.agnes = { ...snapshotOf('agnes'),
    media: { audio: false, video: true, models: [{ id: 'agnes-video-2.5', name: 'Agnes Video 2.5', modality: 'video', key: 'NEVER_DISPLAY' }],
      catalogSource: 'fallback', catalogError: false, downloadHostsMissing: true,
      allowedHosts: ['secret.example'], signedUrl: 'https://secret.example/?token=NEVER_DISPLAY' } }
  const store = module.createRouterStore(host.call, 'agnes')
  try {
    await store.load('agnes')
    const media = JSON.parse(JSON.stringify(store.getSnapshot().apikeys.agnes.media))
    assert.deepEqual(media, { audio: false, video: true, models: [{ id: 'agnes-video-2.5', name: 'Agnes Video 2.5', modality: 'video' }],
      catalogSource: 'fallback', catalogError: false, downloadHostsMissing: true })
    assert.doesNotMatch(JSON.stringify(store.getSnapshot()), /NEVER_DISPLAY|secret\.example|allowedHosts|signedUrl/)
  } finally { store.dispose() }
})

test('旧宿主快照无 media：不写键、不报错（共用模式兼容）', async () => {
  const { module } = loadClient(); const host = hostFixture()
  host.state.agnes = snapshotOf('agnes')
  const store = module.createRouterStore(host.call, 'agnes')
  try {
    await store.load('agnes')
    assert.equal(Object.hasOwn(store.getSnapshot().apikeys.agnes, 'media'), false)
  } finally { store.dispose() }
})

test('Agnes 媒体诊断展示可用模型；下载主机缺失时只禁「允许」，保留撤权与配置指引', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  host.state.agnes = snapshotOf('agnes', {
    media: { audio: false, video: true, models: [{ id: 'agnes-video-2.5', name: 'Agnes Video 2.5', modality: 'video' }],
      catalogSource: 'fallback', catalogError: false, downloadHostsMissing: true },
  })
  // 自动化配置经 settings.snapshot 的 automation/automation.status 条目收编；
  // 配置在场才能区分「读取中」与「下载主机缺失导致的禁用」。
  host.overrides.set('settings.snapshot', async () => ({ ok: true, value: { cursor: 'c1', entries: {
    ...Object.fromEntries(Object.keys(host.state).map(id => [id + '/apikey.snapshot', { at: 5, stale: false, value: host.state[id] }])),
    'automation/automation.status': { at: 5, stale: false, value: { config: { audioTools: false, videoGeneration: false, providers: {} } } },
  } } }))
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  treeNodes(render()).find(n => n.props['aria-label'] === '切换到 Agnes').props.onClick(); await tick(); render()
  treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
  const screen = render()
  const text = textOf(screen)
  // 媒体模型行：已实现模型 + 目录来源。
  assert.match(text, /媒体模型/)
  assert.match(text, /Agnes Video 2\.5/)
  assert.match(text, /内置清单/)
  // 视频许可行：下载主机缺失 → 可见警告 + 环境变量配置指引。
  assert.match(text, /下载主机未配置/)
  assert.match(text, /UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS/)
  const videoGroup = treeNodes(screen).find(n => n.props.role === 'group' && n.props['aria-label'] === '视频生成')
  assert.ok(videoGroup, '视频生成许可行存在')
  const tiers = treeNodes(videoGroup).filter(n => n.type === 'button')
  assert.ok(tiers.length >= 3, '三档许可')
  const tierByLabel = label => tiers.find(b => b.children[0] === label)
  assert.equal(tierByLabel('允许').props.disabled, true, '下载主机缺失时只禁「允许」')
  assert.notEqual(tierByLabel('未授权').props.disabled, true, '「未授权」仍可点（撤权路径）')
  assert.notEqual(tierByLabel('禁止').props.disabled, true, '「禁止」仍可点（撤权路径）')
  react.dispose()
})

test('下载主机缺失但既有「允许」：仍可点「禁止」撤权（Astra P2）', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  host.state.agnes = snapshotOf('agnes', {
    media: { audio: false, video: true, models: [{ id: 'agnes-video-2.5', name: 'Agnes Video 2.5', modality: 'video' }],
      catalogSource: 'remote', catalogError: false, downloadHostsMissing: true },
  })
  // 既有许可为 true（允许），但下载主机缺失：必须仍能撤权。
  const config = { audioTools: false, videoGeneration: true, providers: { agnes: { videoGeneration: true } } }
  host.overrides.set('settings.snapshot', async () => ({ ok: true, value: { cursor: 'c1', entries: {
    ...Object.fromEntries(Object.keys(host.state).map(id => [id + '/apikey.snapshot', { at: 5, stale: false, value: host.state[id] }])),
    'automation/automation.status': { at: 5, stale: false, value: { config } },
  } } }))
  const setConfigCalls = []
  host.overrides.set('automation.setConfig', async payload => {
    setConfigCalls.push(payload)
    if (payload.provider === 'agnes' && payload.videoGeneration === false) config.providers.agnes.videoGeneration = false
    return { ok: true, value: { config } }
  })
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  treeNodes(render()).find(n => n.props['aria-label'] === '切换到 Agnes').props.onClick(); await tick(); render()
  treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
  const screen = render()
  const videoGroup = treeNodes(screen).find(n => n.props.role === 'group' && n.props['aria-label'] === '视频生成')
  const tiers = treeNodes(videoGroup).filter(n => n.type === 'button')
  const allow = tiers.find(b => b.children[0] === '允许')
  const deny = tiers.find(b => b.children[0] === '禁止')
  assert.equal(allow.props.disabled, true, '「允许」禁用')
  assert.equal(allow.props['aria-pressed'], true, '既有允许态如实呈现')
  assert.notEqual(deny.props.disabled, true, '「禁止」可点')
  deny.props.onClick(); await tick()
  assert.ok(setConfigCalls.some(p => p.provider === 'agnes' && p.videoGeneration === false), '撤权写入 videoGeneration:false')
  react.dispose()
})

test('下载主机已配置时视频许可行恢复可用（对照）', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  host.state.agnes = snapshotOf('agnes', {
    media: { audio: false, video: true, models: [{ id: 'agnes-video-2.5', name: 'Agnes Video 2.5', modality: 'video' }],
      catalogSource: 'remote', catalogError: false },
  })
  host.overrides.set('settings.snapshot', async () => ({ ok: true, value: { cursor: 'c1', entries: {
    ...Object.fromEntries(Object.keys(host.state).map(id => [id + '/apikey.snapshot', { at: 5, stale: false, value: host.state[id] }])),
    'automation/automation.status': { at: 5, stale: false, value: { config: { audioTools: false, videoGeneration: false, providers: {} } } },
  } } }))
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  treeNodes(render()).find(n => n.props['aria-label'] === '切换到 Agnes').props.onClick(); await tick(); render()
  treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
  const screen = render()
  assert.doesNotMatch(textOf(screen), /下载主机未配置/)
  const videoGroup = treeNodes(screen).find(n => n.props.role === 'group' && n.props['aria-label'] === '视频生成')
  const tiers = treeNodes(videoGroup).filter(n => n.type === 'button')
  assert.ok(tiers.every(b => b.props.disabled !== true), '主机就绪时许可行可用')
  react.dispose()
})

test('云知声渠道：能力工具开关与控制台会话行按快照呈现，开关走对应 RPC', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  host.state.unisound = snapshotOf('unisound', {
    toolsSupported: true, toolsEnabled: false, toolsRegistered: false,
    hasConsoleSession: false, consoleLoginUrl: '',
    quota: { status: 'needs-console' },
  })
  host.state.agnes = snapshotOf('agnes', { toolsSupported: true, toolsEnabled: false, toolsRegistered: false })
  host.overrides.set('apikey.setToolsEnabled', async payload => {
    host.state[payload.provider] = { ...host.state[payload.provider], toolsEnabled: payload.enabled, toolsRegistered: payload.enabled }
    return { ok: true, value: { toolsEnabled: payload.enabled, toolsRegistered: payload.enabled } }
  })
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req) { return host.call(req.method, req.payload) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  treeNodes(render()).find(n => n.props['aria-label'] === '切换到 云知声').props.onClick(); await tick(); render()
  treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
  let screen = render()
  let text = textOf(screen)
  // 工具行与控制台会话行都在；额度行显示未配置会话。
  assert.match(text, /多模态能力工具/)
  assert.match(text, /控制台会话/)
  assert.match(text, /未配置控制台会话/)
  const toolsSwitch = treeNodes(screen).find(n => n.props.role === 'switch' && n.props['aria-label'] === '多模态能力工具')
  assert.ok(toolsSwitch, '工具行带开关')
  assert.equal(toolsSwitch.props['aria-checked'], false)
  // 控制台会话行有「浏览器登录」动作。
  assert.ok(treeNodes(screen).some(n => n.type === 'button' && (n.children || []).includes('浏览器登录')))
  // Agnes 显示独立的图像工具开关，不继承云知声文案及控制台会话。
  treeNodes(render()).find(n => n.props['aria-label'] === '切换到 Agnes').props.onClick(); await tick(); render()
  treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
  assert.doesNotMatch(textOf(render()), /多模态能力工具/)
  assert.doesNotMatch(textOf(render()), /控制台会话/)
  const imageSwitch = () => treeNodes(render()).find(n => n.props.role === 'switch' && n.props['aria-label'] === '图像生成与编辑')
  assert.equal(imageSwitch().props['aria-checked'], false)
  imageSwitch().props.onClick(); await tick()
  assert.equal(imageSwitch().props['aria-checked'], true)
  assert.ok(host.calls.some(c => c.method === 'apikey.setToolsEnabled' && c.payload.provider === 'agnes' && c.payload.enabled))
})

test('Agnes 不渲染控制台会话行；含空白 Key 本地拒绝不发请求；行内动作与展开按钮同容器不重叠', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  // Agnes 快照不含 hasConsoleSession（宿主只对云知声透出）→ 不应出现控制台行。
  host.state.agnes = snapshotOf('agnes')
  host.state.unisound = snapshotOf('unisound', { hasConsoleSession: false, toolsSupported: true })
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req) { return host.call(req.method, req.payload) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  treeNodes(render()).find(n => n.props['aria-label'] === '切换到 Agnes').props.onClick(); await tick(); render()
  treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
  const agnesScreen = render()
  assert.doesNotMatch(textOf(agnesScreen), /控制台会话/)
  assert.doesNotMatch(textOf(agnesScreen), /浏览器登录/)
  // 云知声有控制台行，且「浏览器登录」与「配置」展开按钮同处一个 eac-row-controls 容器（不叠格）。
  treeNodes(render()).find(n => n.props['aria-label'] === '切换到 云知声').props.onClick(); await tick(); render()
  treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
  const uScreen = render()
  assert.match(textOf(uScreen), /控制台会话/)
  const controlsBoxes = treeNodes(uScreen).filter(n => n.props.className === 'eac-row-controls')
  const consoleBox = controlsBoxes.find(box => treeNodes(box).some(n => n.type === 'button' && (n.children || []).includes('浏览器登录')))
  assert.ok(consoleBox, '控制台动作在 eac-row-controls 容器内')
  assert.ok(treeNodes(consoleBox).some(n => n.props.className === 'eac-more'), '展开按钮与动作同容器，不再各占 more 格')
  // 含内部空白的 Key：本地拒绝，不发 setKey。
  const store = module.createRouterStore(host.call, 'agnes')
  try {
    await store.load('agnes')
    host.calls.length = 0
    assert.equal(await store.agnesSetKey('sk-' + 'a'.repeat(24) + ' ' + 'a'.repeat(24)), false)
    assert.equal(host.calls.filter(c => c.method === 'apikey.setKey').length, 0)
    assert.match(store.getSnapshot().notice, /含空格或换行/)
    // 首尾换行的合法 Key 仍可保存（trim 后无空白）。
    assert.equal(await store.agnesSetKey('sk-' + 'a'.repeat(48) + '\n'), true)
    assert.ok(host.calls.some(c => c.method === 'apikey.setKey'))
  } finally { store.dispose() }
})

test('云知声动作：工具开关/控制台会话粘贴/清除/浏览器登录走对应 RPC 且不泄凭据', async () => {
  const { module } = loadClient(); const host = hostFixture()
  host.state.unisound = snapshotOf('unisound', { toolsSupported: true, toolsEnabled: false, toolsRegistered: false, hasConsoleSession: false })
  host.overrides.set('apikey.setToolsEnabled', async payload => ({ ok: true, value: { toolsEnabled: payload.enabled, toolsRegistered: payload.enabled } }))
  host.overrides.set('apikey.setConsoleSession', async () => ({ ok: true, value: { hasConsoleSession: true } }))
  host.overrides.set('apikey.clearConsoleSession', async () => ({ ok: true, value: { hasConsoleSession: false } }))
  host.overrides.set('apikey.consoleLogin', async () => ({ ok: true, value: { signedIn: true, hasConsoleSession: true } }))
  const store = module.createRouterStore(host.call, 'unisound')
  try {
    await store.load('unisound')
    assert.equal(await store.unisoundSetToolsEnabled(true), true)
    assert.ok(host.calls.some(c => c.method === 'apikey.setToolsEnabled' && c.payload.enabled === true))
    // 空 Cookie 不发请求。
    host.calls.length = 0
    assert.equal(await store.unisoundSetConsole('  '), false)
    assert.equal(host.calls.filter(c => c.method === 'apikey.setConsoleSession').length, 0)
    assert.equal(await store.unisoundSetConsole('sessionid=abc'), true)
    assert.ok(host.calls.some(c => c.method === 'apikey.setConsoleSession'))
    assert.equal(await store.unisoundClearConsole(), true)
    assert.ok(host.calls.some(c => c.method === 'apikey.clearConsoleSession'))
    assert.equal(await store.unisoundConsoleLogin(), true)
    assert.ok(host.calls.some(c => c.method === 'apikey.consoleLogin'))
    assert.equal(store.getSnapshot().apikeys.unisound.hasConsoleSession, true)
    assert.doesNotMatch(JSON.stringify(store.getSnapshot()), /sessionid=abc/)
  } finally { store.dispose() }
})

test('云知声控制台登录无浏览器时显示官方登录页与粘贴提示', async () => {
  const { module } = loadClient(); const host = hostFixture()
  host.state.unisound = snapshotOf('unisound', { hasConsoleSession: false })
  host.overrides.set('apikey.consoleLogin', async () => ({ ok: true, value: {
    signedIn: false, manual: true, consoleLoginUrl: 'https://maas.unisound.com/login',
  } }))
  const store = module.createRouterStore(host.call, 'unisound')
  try {
    await store.load('unisound')
    assert.equal(await store.unisoundConsoleLogin(), true)
    assert.equal(store.getSnapshot().apikeys.unisound.consoleLoginUrl, 'https://maas.unisound.com/login')
    assert.match(store.getSnapshot().notice, /打开登录页后粘贴 Cookie/)
  } finally { store.dispose() }
})

test('控制台切换/清除后立即擦除本地旧额度，刷新失败或重新打开都不能复活它', async t => {
  for (const [action, method, configured] of [
    ['unisoundSetConsole', 'apikey.setConsoleSession', true],
    ['unisoundClearConsole', 'apikey.clearConsoleSession', false],
    ['unisoundConsoleLogin', 'apikey.consoleLogin', true],
  ]) await t.test(action, async () => {
    const storage = memoryStorage(), { module } = loadClient({ localStorage: storage }), host = hostFixture()
    const balance = { used: 1, limit: 10, unlimited: false, unit: 'USD', updatedAt: 1 }
    host.state.unisound = snapshotOf('unisound', { hasConsoleSession: true, balance,
      quota: { status: 'ready', balance: 37, updatedAt: 2, windows: [] } })
    host.overrides.set(method, () => ({ ok: true, value: { hasConsoleSession: configured, signedIn: configured } }))
    const store = module.createRouterStore(host.call, 'unisound')
    try {
      await store.load('unisound')
      assert.equal(store.getSnapshot().apikeys.unisound.quota.balance, 37)
      host.overrides.set('apikey.snapshot', () => ({ ok: false })) // 新会话采集失败，不能显示旧结果
      assert.equal(await store[action](...(action === 'unisoundSetConsole' ? ['fixture-only'] : [])), true)
      for (const entry of [store.getSnapshot().apikeys.unisound, JSON.parse(storage.getItem('eac-unified-router-cache-v1')).apikeys.unisound]) {
        assert.equal(entry.hasConsoleSession, configured)
        assert.equal(entry.quota, null)
        assert.deepEqual({ ...entry.balance }, balance, '独立 Key 账单不随控制台会话清除')
      }
    } finally { store.dispose() }
  })
})

test('浏览器重登提交后，迟到的旧渠道直读不会覆盖已经读到的新会话额度', async () => {
  const { module } = loadClient(); const host = hostFixture()
  const snapshot = cash => snapshotOf('unisound', { hasConsoleSession: true, quota: { status: 'ready', balance: cash, windows: [] } })
  host.state.unisound = snapshot(37)
  const store = module.createRouterStore(host.call, 'unisound')
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  try {
    await store.load('unisound')
    host.overrides.set('apikey.snapshot', async () => { entered.resolve(); await release.promise; return { ok: true, value: snapshot(37) } })
    const pending = store.load('unisound')
    await entered.promise
    host.overrides.set('apikey.consoleLogin', () => {
      host.state.unisound = snapshot(12)
      return { ok: true, value: { signedIn: true, hasConsoleSession: true } }
    })
    assert.equal(await store.unisoundConsoleLogin(), true)
    assert.equal(await store.readHostSnapshots(), true)
    assert.equal(store.getSnapshot().apikeys.unisound.quota.balance, 12)
    release.resolve(); await pending
    assert.equal(store.getSnapshot().apikeys.unisound.quota.balance, 12)
    assert.equal(store.getSnapshot().loading, false)
  } finally { release.resolve(); store.dispose() }
})

test('控制台登录失败不抛弃同一会话正在进行的正常读取', async () => {
  const { module } = loadClient(); const host = hostFixture()
  const snapshot = cash => snapshotOf('unisound', { hasConsoleSession: true, quota: { status: 'ready', balance: cash, windows: [] } })
  host.state.unisound = snapshot(37)
  const store = module.createRouterStore(host.call, 'unisound')
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  try {
    await store.load('unisound')
    host.overrides.set('apikey.snapshot', async () => { entered.resolve(); await release.promise; return { ok: true, value: snapshot(12) } })
    const pending = store.load('unisound'); await entered.promise
    host.overrides.set('apikey.consoleLogin', () => ({ ok: false }))
    assert.equal(await store.unisoundConsoleLogin(), false)
    assert.equal(store.getSnapshot().apikeys.unisound.quota.balance, 37)
    release.resolve()
    assert.equal(await pending, true)
    assert.equal(store.getSnapshot().apikeys.unisound.quota.balance, 12)
    assert.equal(store.getSnapshot().loading, false)
  } finally { release.resolve(); store.dispose() }
})

test('渠道展示控制台额度和可到期的限速提醒', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  host.state.unisound = snapshotOf('unisound', {
    quota: {
      status: 'ready',
      plan: 'Standard',
      windows: [
        { id: 'window-points', remaining: 300, limit: 500 },
        { id: 'weekly-points', remaining: 10000, limit: 10000 },
      ],
      gifts: [
        { modelId: 'u2-asr', remaining: 30, limit: 30, unit: '小时' },
        { modelId: 'u2-tts', remaining: 150000, limit: 150000, unit: '字' },
      ],
    },
    rateLimit: { until: Date.now() + 60_000, reason: 'tpm', estimated: true },
  })
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req) { return host.call(req.method, req.payload) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  treeNodes(render()).find(n => n.props['aria-label'] === '切换到 云知声').props.onClick(); await tick(); render()
  treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
  const screen = render()
  const text = textOf(screen)
  assert.match(text, /当前套餐\|Standard/)
  assert.match(text, /5 小时积分\|剩余 300 \/ 500/)
  assert.match(text, /周积分\|剩余 10,000 \/ 10,000/)
  assert.match(text, /u2-asr 赠送额度\|剩余 30 \/ 30 小时/)
  assert.match(text, /u2-tts 赠送额度\|剩余 150,000 \/ 150,000 字/)
  const cooldown = treeNodes(screen).find(n => n.type?.name === 'Cooldown')
  assert.equal(cooldown.props.limit.reason, 'tpm')
  assert.equal(cooldown.props.limit.estimated, true)
})

test('无限额度、免费用户与读取失败的用量行', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  host.state.agnes = snapshotOf('agnes', { balance: { used: 1.5, limit: null, unlimited: true, unit: 'USD' } })
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req) { return host.call(req.method, req.payload) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  const open = async () => {
    treeNodes(render()).find(n => n.props['aria-label'] === '切换到 Agnes').props.onClick(); await tick(); render()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick(); return textOf(render())
  }
  let screen = await open()
  assert.match(screen, /已用 \$1\.50/); assert.match(screen, /无限额度/)
  host.state.agnes = snapshotOf('agnes', { balance: { used: 0, limit: null, unlimited: true, unit: 'USD' } })
  treeNodes(render()).find(n => n.props['aria-label'] === '切换到 云知声').props.onClick(); await tick(); render()
  screen = await open()
  assert.match(screen, /免费用户/)
  host.state.agnes = snapshotOf('agnes', { balance: { error: true } })
  treeNodes(render()).find(n => n.props['aria-label'] === '切换到 云知声').props.onClick(); await tick(); render()
  screen = await open()
  assert.match(screen, /读取失败/)
})

test('重进设置页：卡片快照从本地缓存恢复，只含公开字段', async () => {
  const storage = memoryStorage()
  const first = loadClient({ localStorage: storage }); const host = hostFixture()
  host.state.agnes = snapshotOf('agnes', { consoleLoginUrl: 'https://example.test/NEVER_DISPLAY', balance: { used: 2, limit: 10, unlimited: false, unit: 'USD' } })
  const store = first.module.createRouterStore(host.call, 'agnes')
  try { await store.load('agnes') } finally { store.dispose() }
  const raw = storage.getItem('eac-unified-router-cache-v1')
  assert.ok(raw, '快照落盘')
  assert.equal(JSON.parse(raw).apikeys.agnes.ready, undefined, '缓存里不存运行期标记')
  assert.equal(raw.includes('NEVER_DISPLAY'), false)
  const second = loadClient({ localStorage: storage })
  const restored = second.module.createRouterStore(async () => ({ ok: false }), 'agnes')
  try {
    const entry = restored.getSnapshot().apikeys.agnes
    assert.equal(entry.ready, true)
    assert.equal(entry.models.length, 2)
    assert.equal(restored.getSnapshot().loading, false, '有缓存时首屏不显示读取中')
  } finally { restored.dispose() }
})

test('API Key 与控制台会话表单只在保存成功后清空', async () => {
  for (const fixture of [
    ['agnes', 'Agnes', 'API Key', 'PlanKeyForm'],
    ['unisound', '云知声', '控制台会话', 'ConsoleCookieForm'],
  ]) {
    const { node, react } = await credentialFormFixture(...fixture)
    try { await assertClearsOnlyAfterSuccess(node, react) } finally { react.dispose() }
  }
})

test('云知声控制台登录可取消，在途时禁用粘贴且渠道页提供刷新', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  host.state.unisound = snapshotOf('unisound', { hasConsoleSession: false, consoleLoginUrl: '', toolsSupported: true })
  let loginSignal
  host.overrides.set('apikey.consoleLogin', (_payload, signal) => {
    loginSignal = signal
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
  })
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  try {
    render(); await tick()
    treeNodes(render()).find(n => n.props['aria-label'] === '切换到 云知声').props.onClick(); await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
    assert.ok(treeNodes(render()).find(n => n.props['aria-label'] === '刷新渠道与用量'), '渠道页可直接刷新渠道与用量')
    treeNodes(render()).find(n => n.props['aria-label'] === '配置 控制台会话').props.onClick()
    buttons(render()).find(n => (n.children || []).includes('浏览器登录')).props.onClick(); await tick()
    let tree = render()
    const cancel = buttons(tree).find(n => (n.children || []).includes('取消登录'))
    assert.ok(cancel, '登录在途时提供取消入口')
    assert.equal(buttons(tree).find(n => n.props['aria-label'] === '刷新渠道与用量')?.props.disabled, false, '长登录只锁控制台会话行，不锁页头刷新')
    assert.equal(buttons(tree).some(n => (n.children || []).includes('浏览器登录')), false)
    assert.equal(treeNodes(tree).find(n => n.type?.name === 'ConsoleCookieForm')?.props.disabled, true, '登录在途时禁止粘贴另一份会话')
    cancel.props.onClick(); await tick(); await tick()
    assert.equal(loginSignal.aborted, true, '取消必须中止实际在途请求')
    tree = render()
    assert.ok(buttons(tree).some(n => (n.children || []).includes('浏览器登录')))
    assert.equal(buttons(tree).some(n => (n.children || []).includes('取消登录')), false)
  } finally { react.dispose() }
})

test('Step Plan 真实 Credit 额度按 M 显示，百分比窗口仍按百分比显示', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  const now = Date.now()
  host.state.stepfun = snapshotOf('stepfun', {
    quota: { status: 'ready', plan: 'Token-Pro-季付-官方原价', windows: [
      { id: 'monthly-credits', used: 2000000000, limit: 8000000000, remaining: 6000000000, resetInMs: 10 * 86_400_000 },
      { id: 'weekly-percent', used: 25, limit: 100, remaining: 75, resetInMs: 3 * 86_400_000 },
      { id: 'pack-credits', used: 5999000, limit: 6000000, remaining: 1000 },
    ], caps: [{ id: 'deepseek-monthly', modelId: 'deepseek-v4.1-flash', label: 'DeepSeek 月度上限', limit: 800000000, sharePercent: 10 }],
    balance: null, updatedAt: now },
  })
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  try {
    render(); await tick()
    treeNodes(render()).find(n => n.props['aria-label'] === '切换到 Step Plan').props.onClick(); await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
    const text = JSON.stringify(render())
    assert.match(text, /月度 Credits/)
    assert.match(text, /剩余 6,000M \/ 8,000M · 75%/)
    assert.match(text, /剩余 75%/)
    assert.match(text, /剩余 <0\.01M \/ 6M · <0\.1%/)
    assert.doesNotMatch(text, /剩余 6,000,000,000/)
    assert.match(text, /DeepSeek 月度上限/)
    assert.match(text, /上限 800M Credits · 月度总额度的 10%/)
  } finally { react.dispose() }
})

test('Step Plan 专属池真值渲染「剩余 / 上限」，控制台会话只给粘贴入口', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  const now = Date.now()
  host.state.stepfun = snapshotOf('stepfun', {
    hasConsoleSession: false,
    consoleQuotaUrl: 'https://platform.stepfun.com/step-plan',
    quota: { status: 'ready', plan: 'Token-Pro-季付', windows: [
      { id: 'monthly-credits', used: 1063823847, limit: 8000000000, remaining: 6936176153, resetInMs: 7 * 86_400_000 },
    ], caps: [{ id: 'deepseek-monthly', modelId: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash 专属额度', limit: 800000000, used: 100000000, remaining: 700000000, resetInMs: 7 * 86_400_000 }],
    balance: null, updatedAt: now },
  })
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  try {
    render(); await tick()
    treeNodes(render()).find(n => n.props['aria-label'] === '切换到 Step Plan').props.onClick(); await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
    const tree = render()
    const text = JSON.stringify(tree)
    assert.match(text, /DeepSeek V4\.1 Flash 专属额度/)
    assert.match(text, /剩余 700M \/ 上限 800M Credits/)
    assert.match(text, /专属池/)
    // 控制台会话行存在：桌面给浏览器登录，保留粘贴与打开控制台。
    assert.match(text, /控制台会话/)
    assert.ok(buttons(tree).some(n => (n.children || []).includes('浏览器登录')))
    assert.ok(treeNodes(tree).some(n => n.type === 'a' && n.props?.href === 'https://platform.stepfun.com/step-plan'))
  } finally { react.dispose() }
})

test('Step Plan 手机转接登录：跨子域 SSO 走 relay，按钮是通用官方页登录', async t => {
  const { module, react, run } = mobileConsoleFixture()
  t.after(() => react.dispose())
  const host = hostFixture()
  host.state.stepfun = snapshotOf('stepfun', { hasConsoleSession: false })
  const login = Promise.withResolvers()
  host.overrides.set('apikey.consoleLogin', () => login.promise)
  host.overrides.set('apikey.snapshot', payload => payload.localOnly
    ? { ok: true, value: { consoleLoginUrl: 'http://127.0.0.1:39996' } }
    : { ok: true, value: host.state.stepfun })
  let Settings
  const ctx = { slots: { inject(_slot, fn) { fn() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const nodes = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return treeNodes(tree) }
  nodes()
  nodes().find(node => node.props?.['aria-label'] === '切换到 Step Plan').props.onClick()
  await tick(); await tick(); await tick()
  nodes().find(node => node.props?.id === 'eac-tab-advanced').props.onClick()
  await tick()
  // 阶跃登录是短信/密码，不是支付宝扫码：共享层默认通用措辞。
  const button = nodes().find(node => node.type === 'button' && node.children.includes('官方页登录'))
  assert.ok(button, '手机 Step Plan 入口显示通用官方页登录')
  assert.equal(nodes().some(node => node.type === 'button' && node.children.includes('扫码登录')), false)
  const pending = button.props.onClick()
  await run(800)
  assert.equal(host.calls.find(call => call.method === 'apikey.consoleLogin')?.payload.method, 'relay')
  assert.equal(nodes().find(node => node.type === 'iframe')?.props.src, 'http://127.0.0.1:39996')
  login.resolve({ ok: true, value: { signedIn: false } })
  await pending
})

test('千帆与阿里云百炼卡片：控制台会话行、月度额度与百分比窗口正常渲染', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  const now = Date.now()
  host.state.qianfan = snapshotOf('qianfan', {
    hasConsoleSession: true,
    consoleQuotaUrl: 'https://console.bce.baidu.com/qianfan/resource/token-plan',
    quota: { status: 'ready', windows: [{ id: 'monthly-credits', used: 1500, limit: 11500, remaining: 10000, resetInMs: 10 * 86_400_000 }], balance: null, updatedAt: now },
  })
  host.state.bailian = snapshotOf('bailian', {
    hasConsoleSession: true,
    consoleQuotaUrl: 'https://bailian.console.aliyun.com/cn-beijing?tab=plan',
    quota: { status: 'ready', windows: [
      { id: 'weekly-percent', used: 33.1, limit: 100, remaining: 66.9, resetInMs: 3 * 86_400_000 },
      { id: 'monthly-percent', used: 12.5, limit: 100, remaining: 87.5, resetInMs: 20 * 86_400_000 },
    ], balance: null, updatedAt: now },
  })
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  try {
    render(); await tick()
    treeNodes(render()).find(n => n.props['aria-label'] === '切换到 千帆 Token Plan').props.onClick(); await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
    let text = JSON.stringify(render())
    assert.match(text, /用于读取千帆 Token Plan 个人版月度额度/)
    assert.match(text, /月度 Credits/)
    assert.match(text, /剩余 10,000 \/ 11,500/)
    treeNodes(render()).find(n => n.props['aria-label'] === '切换到 阿里云百炼').props.onClick(); await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
    text = JSON.stringify(render())
    assert.match(text, /用于读取百炼 Token Plan 个人版周期额度/)
    assert.match(text, /周额度/)
    assert.match(text, /剩余 66\.9%/)
    assert.match(text, /月度额度/)
    assert.match(text, /剩余 87\.5%/)
  } finally { react.dispose() }
})

// ── 白鹿控制台会话手机登录：proxy 主路径 + 转接镜像兜底（能力位驱动） ──────────
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
function mobileConsoleFixture() {
  let sequence = 0
  const jobs = new Map()
  const copied = []
  const { module, react } = loadClient({
    navigator: { userAgent: ANDROID_UA, clipboard: { writeText: async value => { copied.push(value) } } },
    crypto: globalThis.crypto,
    setTimeout(fn, ms) { const id = ++sequence; jobs.set(id, { fn, ms }); return id },
    clearTimeout(id) { jobs.delete(id) },
  })
  const run = async ms => {
    const due = [...jobs].filter(([, job]) => job.ms === ms)
    for (const [id, job] of due) if (jobs.delete(id)) void job.fn()
    await tick()
  }
  return { module, react, run, copied }
}
const RELAY_FRAME = { ok: true, value: { image: 'data:image/jpeg;base64,QUJD', url: 'https://bailucode.com/auth/login', width: 390, height: 844 } }

test('白鹿控制台登录：手机走 proxy 反代，桌面保持独立浏览器收割', async () => {
  for (const [id, mobile] of [['bailu', true], ['bailu', false], ['unisound', true], ['unisound', false]]) {
    const { module } = mobile ? mobileConsoleFixture() : loadClient()
    const host = hostFixture()
    host.state[id] = snapshotOf(id, { hasConsoleSession: false })
    host.overrides.set('apikey.consoleLogin', async () => ({ ok: true, value: { signedIn: true, hasConsoleSession: true } }))
    const store = module.createRouterStore(host.call, id)
    try {
      await store.load(id)
      assert.equal(await store[id + 'ConsoleLogin'](), true)
      const call = host.calls.find(c => c.method === 'apikey.consoleLogin')
      assert.equal(call.payload.method, mobile ? 'proxy' : undefined)
    } finally { store.dispose() }
  }
})

test('反代宿主侧失败只提示重试：白鹿不接转接，不再起转接画面', async () => {
  const { module } = mobileConsoleFixture()
  const host = hostFixture()
  host.state.bailu = snapshotOf('bailu', { hasConsoleSession: false })
  host.overrides.set('apikey.consoleLogin', async () => ({ ok: false, error: { code: 'unified-router/proxy', message: '反代不可用' } }))
  const store = module.createRouterStore(host.call, 'bailu')
  try {
    await store.load('bailu')
    assert.equal(await store.bailuConsoleLogin(), false)
    assert.ok(!store.getSnapshot().relay)
    assert.equal(host.calls.some(c => c.method.startsWith('relay.')), false)
    assert.equal(typeof store.bailuConsoleRelayLogin, 'undefined', '转接入口已撤掉')
  } finally { store.dispose() }
})

test('渠道分区：白鹿任何端都不显示转接入口，浏览器登录入口保留', async t => {
  for (const mobile of [true, false]) {
    const { module, react, run } = mobile ? mobileConsoleFixture() : loadClient({ setTimeout, clearTimeout })
    t.after(() => react.dispose())
    const host = hostFixture()
    host.state.bailu = snapshotOf('bailu', { hasConsoleSession: false })
    const login = Promise.withResolvers()
    host.overrides.set('apikey.consoleLogin', () => login.promise)
    host.overrides.set('relay.frame', async () => RELAY_FRAME)
    let Settings
    const ctx = { slots: { inject(_slot, fn) { fn() }, register(_spec, view) { Settings = view } },
      connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
    module.apply(ctx)
    const nodes = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return treeNodes(tree) }
    const click = label => nodes().find(node => node.type === 'button' && node.children.includes(label)).props.onClick()
    nodes()
    // 视图用的是 apply 内部 store：切卡必须走界面按钮，外部 store 实例不共享状态。
    nodes().find(node => node.props?.['aria-label'] === '切换到 白鹿 OpenAPI').props.onClick()
    await tick(); await tick(); await tick()
    nodes().find(node => node.props?.id === 'eac-tab-advanced').props.onClick()
    await tick()
    const labels = () => nodes().filter(node => node.type === 'button').flatMap(node => node.children.filter(child => typeof child === 'string'))
    // 白鹿不接转接兜底（cap PoW 过不了合成输入）：任何端都不该有转接入口。
    assert.equal(labels().includes('转接画面登录'), false)
    assert.equal(labels().includes('浏览器登录'), true)
    login.resolve({ ok: true, value: { signedIn: false } })
  }
})

test('反代登录地址是 http 回环：「打开登录页」必须是可点链接而非死按钮', async t => {
  const { module, react, run, copied } = mobileConsoleFixture()
  t.after(() => react.dispose())
  const host = hostFixture()
  host.state.bailu = snapshotOf('bailu', { hasConsoleSession: false })
  const login = Promise.withResolvers()
  host.overrides.set('apikey.consoleLogin', () => login.promise)
  host.overrides.set('apikey.snapshot', payload => payload.localOnly
    ? { ok: true, value: { consoleLoginUrl: 'http://127.0.0.1:39999' } }
    : { ok: true, value: host.state.bailu })
  let Settings
  const ctx = { slots: { inject(_slot, fn) { fn() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const nodes = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return treeNodes(tree) }
  nodes()
  nodes().find(node => node.props?.['aria-label'] === '切换到 白鹿 OpenAPI').props.onClick()
  await tick(); await tick(); await tick()
  nodes().find(node => node.props?.id === 'eac-tab-advanced').props.onClick()
  await tick()
  const pending = nodes().find(node => node.type === 'button' && node.children.includes('浏览器登录')).props.onClick()
  await run(800)
  const anchor = nodes().find(node => node.type === 'a' && node.props?.href === 'http://127.0.0.1:39999')
  assert.ok(anchor, 'http 回环登录地址必须渲染成链接（只认 https 会落成死按钮）')
  assert.equal(anchor.props.target, '_blank')
  // 手机主路径是同站 iframe 内嵌：父页存活，维持反代的长请求才不会被导航中止。
  const frame = nodes().find(node => node.type === 'iframe')
  assert.ok(frame, '反代登录页必须内嵌在渠道分区')
  assert.equal(frame.props.src, 'http://127.0.0.1:39999')
  const copy = nodes().find(node => node.type === 'button' && node.children.includes('复制登录地址'))
  assert.ok(copy, '剪贴板兜底入口必须可见')
  copy.props.onClick()
  await tick()
  assert.deepEqual(copied, ['http://127.0.0.1:39999'])
  login.resolve({ ok: true, value: { signedIn: false } })
  await pending
})

test('蚂蚁手机扫码登录：走 relay，内嵌官方转接画面且不借用通用 relay RPC', async t => {
  const { module, react, run } = mobileConsoleFixture()
  t.after(() => react.dispose())
  const host = hostFixture()
  host.state.antmaas = snapshotOf('antmaas', { hasConsoleSession: false })
  const login = Promise.withResolvers()
  host.overrides.set('apikey.consoleLogin', () => login.promise)
  host.overrides.set('apikey.snapshot', payload => payload.localOnly
    ? { ok: true, value: { consoleLoginUrl: 'http://127.0.0.1:39995' } }
    : { ok: true, value: host.state.antmaas })
  let Settings
  const ctx = { slots: { inject(_slot, fn) { fn() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const nodes = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return treeNodes(tree) }
  nodes()
  nodes().find(node => node.props?.['aria-label'] === '切换到 蚂蚁数科 Token Plan').props.onClick()
  await tick(); await tick(); await tick()
  nodes().find(node => node.props?.id === 'eac-tab-advanced').props.onClick()
  await tick()
  const button = nodes().find(node => node.type === 'button' && node.children.includes('扫码登录'))
  assert.ok(button, '手机蚂蚁入口必须明确显示扫码登录')
  const pending = button.props.onClick()
  await run(800)
  assert.equal(host.calls.find(call => call.method === 'apikey.consoleLogin')?.payload.method, 'relay')
  assert.equal(host.calls.some(call => call.method.startsWith('relay.')), false)
  assert.equal(nodes().find(node => node.type === 'iframe')?.props.src, 'http://127.0.0.1:39995')
  assert.match(JSON.stringify(nodes()), /官方二维码/)
  login.resolve({ ok: true, value: { signedIn: false } })
  await pending

  const desktop = loadClient(), desktopHost = hostFixture()
  desktopHost.state.antmaas = snapshotOf('antmaas', { hasConsoleSession: false })
  desktopHost.overrides.set('apikey.consoleLogin', async () => ({ ok: true, value: { signedIn: true, hasConsoleSession: true } }))
  const store = desktop.module.createRouterStore(desktopHost.call, 'antmaas')
  try {
    await store.load('antmaas')
    assert.equal(await store.antmaasConsoleLogin(), true)
    assert.equal(desktopHost.calls.find(call => call.method === 'apikey.consoleLogin')?.payload.method, undefined)
  } finally { store.dispose() }
})
