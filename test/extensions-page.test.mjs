import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function reactHarness() {
  const hooks = []; let cursor = 0; const scheduled = []; let stateless = false
  return {
    hooks, scheduled, begin() { cursor = 0; stateless = false }, freeze() { stateless = true }, flush() { for (const run of scheduled.splice(0)) run() },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
      if (stateless) return [typeof initial === 'function' ? initial() : initial, () => {}]
      const index = cursor++
      if (!hooks[index]) hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
      return [hooks[index].value, value => { hooks[index].value = typeof value === 'function' ? value(hooks[index].value) : value }]
    },
    useRef(initial) { if (stateless) return { current: initial }; const index = cursor++; if (!hooks[index]) hooks[index] = { current: initial }; return hooks[index] },
    useEffect(run, deps) {
      if (stateless) return
      const index = cursor++, old = hooks[index]
      if (!old || deps.some((value, i) => value !== old.deps[i])) scheduled.push(() => { old?.cleanup?.(); hooks[index] = { deps, cleanup: run() } })
    },
  }
}

function loadClient(react, storage = new Map()) {
  let module
  vm.runInNewContext(source, {
    URL, AbortController, AbortSignal, navigator: {}, console, setTimeout, clearTimeout,
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) },
    document: { hidden: false, addEventListener() {}, removeEventListener() {}, getElementById() {} },
    window: { __ModuleLoader__: { load(spec) { module = spec.factory(() => react) } } },
  }, { filename: 'client.js' })
  return module
}

function nodes(tree) {
  return !tree || typeof tree !== 'object' ? [] : [tree, ...(tree.children || []).flatMap(nodes)]
}

const text = node => typeof node === 'string' || typeof node === 'number' ? String(node) : (node?.children ?? []).map(text).join('')

test('扩展页：四个 Tab、渠道网页开关、徽标渲染、默认提供方与显式测试', async () => {
  const react = reactHarness()
  const module = loadClient(react)
  const calls = []
  const status = {
    config: {
      webSearch: false, webFetch: false, imageGeneration: false, audioTools: false, videoGeneration: false,
      decision: false,
      autoCheckin: true, autoClaimRewards: true, autoCompleteTasks: false, cotLoopGuard: true,
      routingMode: 'manual', lowBalanceRotation: true, quotaIngest: false, providers: { raccoon: { webSearch: false }, agnes: { decision: true } },
    },
    tasks: {}, quotaProviders: [], unifiedModelProviders: [], mediaProviders: { image: [], audio: [], video: [] },
    webProviders: [
      { provider: 'raccoon', capability: 'search', id: 'unified-router-raccoon-search', title: 'Raccoon Web Search', registered: true },
      { provider: 'qodercn', capability: 'fetch', id: 'unified-router-qodercn-fetch', title: 'Qoder 中国版 Web Fetch', registered: true },
    ],
    webProviderOptions: {
      search: [{ id: 'deepseek-search-api', title: 'DeepSeek Search API' }, { id: 'unified-router-raccoon-search', title: 'Raccoon Web Search' }],
      fetch: [{ id: 'http', title: '本机直接获取' }, { id: 'unified-router-qodercn-fetch', title: 'Qoder 中国版 Web Fetch' }],
    },
    webSelection: { search: 'deepseek-search-api', fetch: 'http' },
    decisionProviders: [{
      provider: 'agnes', title: 'Agnes', models: ['agnes-sys1-1.0'], model: 'agnes-sys1-1.0',
      enabled: true, hasKey: true, available: true,
    }],
  }
  const rpc = async (method, payload) => {
    calls.push({ method, payload: JSON.parse(JSON.stringify(payload)) })
    if (method === 'settings.snapshot') return { ok: true, value: { cursor: 'v1', entries: {
      'automation/automation.status': { value: status, at: 1, stale: false },
    } } }
    if (method === 'automation.setConfig') return { ok: true, value: status }
    if (method === 'extensions.setWebProvider') return { ok: true, value: { ok: true, capability: payload.capability, provider: payload.providerId } }
    if (method === 'extensions.test') return { ok: true, value: { ok: true, capability: payload.capability, provider: payload.provider, count: 2 } }
    if (method === 'extensions.testDecision') return { ok: true, value: { ok: true, provider: payload.provider, model: 'agnes-sys1-1.0', answers: { urgent: { noul: 1 } }, usage: { input_tokens: 12, output_tokens: 0 }, latencyMs: 38 } }
    return { ok: true, value: {} }
  }
  let Extensions
  const ctx = { slots: { inject(_slot, run) { run() }, register(spec, component) {
    if (spec.name === 'settings.section' && spec.id === 'unified-router-extensions') Extensions = component
  } }, connection: { rpc: { call: (_p, _s, request) => rpc(request.method, request.payload) } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Extensions({ ctx }); react.flush(); return tree }
  render()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.find(call => call.method === 'settings.snapshot').payload,
    { resource: 'automation.status', provider: 'automation', cursor: null })
  let tree = render()
  assert.deepEqual(nodes(tree).filter(node => node.props.role === 'tab').map(node => text(node)), ['工具', '自动化', '路由', '数据'])
  // 只有单层 .eac-panel-body（外层 tabpanel）。
  assert.equal(nodes(tree).filter(node => node.props.className === 'eac-panel-body').length, 1)

  const tools = nodes(tree).find(node => node.props.id === 'eac-extension-panel-tools')
  assert.ok(nodes(tools).some(node => node.props.role === 'switch' && node.props['aria-label'] === '网页搜索'))
  assert.ok(nodes(tools).some(node => node.props.role === 'switch' && node.props['aria-label'] === '网页获取'))
  assert.ok(nodes(tools).some(node => node.props.role === 'switch' && node.props['aria-label'] === '结构化决策'))
  assert.ok(nodes(tools).some(node => node.type === 'select' && node.props['aria-label'] === 'Agnes 决策模型'))
  assert.ok(nodes(tools).some(node => node.type === 'select' && node.props['aria-label'] === '网页搜索提供方'))

  // 徽标必须渲染成 .eac-tag，不得把元组直接当文本输出。
  const tags = nodes(tools).filter(node => node.props.className === 'eac-tag')
  assert.ok(tags.some(node => text(node) === '已注册' && node.props['data-tone'] === 'success'))
  assert.ok(tags.some(node => text(node) === '可用' && node.props['data-tone'] === 'success'))
  assert.doesNotMatch(text(tools), /已注册success|可用success|agnes-sys1-1\.0info/)

  const searchSelect = nodes(tools).find(node => node.type === 'select' && node.props['aria-label'] === '网页搜索提供方')
  searchSelect.props.onChange({ target: { value: 'unified-router-raccoon-search' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(JSON.parse(JSON.stringify(calls.find(call => call.method === 'extensions.setWebProvider').payload)),
    { capability: 'search', providerId: 'unified-router-raccoon-search' })

  const searchSwitch = nodes(tools).find(node => node.props.role === 'switch' && node.props['aria-label'] === '网页搜索')
  searchSwitch.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(JSON.parse(JSON.stringify(calls.find(call => call.method === 'automation.setConfig').payload)), { webSearch: true })

  // 网页能力关闭时：展开后测试按钮禁用并显示可见原因。
  const raccoonRow = () => nodes(render()).find(node => node.props.className === 'eac-row-item' && nodes(node).some(child => child.props.className === 'eac-row-name' && text(child) === 'Raccoon · 网页搜索'))
  nodes(raccoonRow()).find(node => node.props.className === 'eac-more').props.onClick()
  tree = render()
  const testView = nodes(raccoonRow()).find(node => typeof node.type === 'function' && node.type.name === 'WebProviderTest')
  assert.ok(testView, '展开后应挂载测试表单')
  assert.equal(testView.props.enabled, false)
  const testFormTree = testView.type(testView.props)
  assert.ok(nodes(testFormTree).some(node => node.props.className === 'eac-action-note' && /未开启/.test(text(node))))
  await testView.props.ui.invoke('testWebProvider', 'raccoon', 'search', { query: 'DeepSeek Harness' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(JSON.parse(JSON.stringify(calls.find(call => call.method === 'extensions.test').payload)),
    { provider: 'raccoon', capability: 'search', query: 'DeepSeek Harness' })
  // 新提示不得被先前的 globalSettingsNotice 遮挡。
  assert.match(text(render()), /返回 2 条结果/)

  const decisionRow = () => nodes(render()).find(node => node.props.className === 'eac-row-item' && nodes(node).some(child => child.props.className === 'eac-row-name' && text(child) === 'Agnes'))
  nodes(decisionRow()).find(node => node.props.className === 'eac-more').props.onClick()
  const decisionTest = nodes(decisionRow()).find(node => typeof node.type === 'function' && node.type.name === 'DecisionProviderTest')
  assert.ok(decisionTest, '展开后应挂载决策测试表单')
  await decisionTest.props.ui.invoke('testDecisionProvider', 'agnes', { state: 'x', questions: { urgent: { type: 'noul', instructions: '是否紧急？' } } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(JSON.parse(JSON.stringify(calls.find(call => call.method === 'extensions.testDecision').payload)),
    { provider: 'agnes', state: 'x', questions: { urgent: { type: 'noul', instructions: '是否紧急？' } } })

  // 决策测试结果内联渲染（含 answers JSON 与耗时 / Token 信息）。
  const updatedDecision = nodes(decisionRow()).find(node => typeof node.type === 'function' && node.type.name === 'DecisionProviderTest')
  assert.equal(updatedDecision.props.result.ok, true)
  const decisionFormTree = updatedDecision.type(updatedDecision.props)
  assert.ok(nodes(decisionFormTree).some(node => node.props.className === 'eac-test-result' && /38 ms/.test(text(node))))
  assert.ok(nodes(decisionFormTree).some(node => node.props.className === 'eac-test-output' && /"noul": 1/.test(text(node))))
})

test('扩展页：读取失败显示失败状态与重试，无选项时隐藏默认网页提供方区块', async () => {
  const react = reactHarness()
  const module = loadClient(react)
  let fail = true
  const status = {
    config: {
      webSearch: false, webFetch: false, imageGeneration: false, audioTools: false, videoGeneration: false,
      decision: false, autoCheckin: true, autoClaimRewards: true, autoCompleteTasks: false, cotLoopGuard: true,
      routingMode: 'manual', lowBalanceRotation: true, quotaIngest: false, providers: {},
    },
    tasks: {}, quotaProviders: [], unifiedModelProviders: [], mediaProviders: { image: [], audio: [], video: [] },
    webProviders: [], webProviderOptions: { search: [], fetch: [] }, webSelection: { search: '', fetch: '' },
    decisionProviders: [],
  }
  let Extensions
  const ctx = { slots: { inject(_slot, run) { run() }, register(spec, component) {
    if (spec.name === 'settings.section' && spec.id === 'unified-router-extensions') Extensions = component
  } }, connection: { rpc: { call: async () => fail ? { ok: false } : { ok: true, value: { cursor: 'v1', entries: { 'automation/automation.status': { value: status, at: 1, stale: false } } } } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Extensions({ ctx }); react.flush(); return tree }
  render()
  await new Promise(resolve => setImmediate(resolve))
  let tree = render()
  assert.ok(nodes(tree).some(node => node.props.className === 'eac-status-chip' && text(node) === '读取失败'))
  assert.ok(nodes(tree).some(node => node.type === 'button' && text(node) === '重试'))
  fail = false
  nodes(tree).find(node => node.type === 'button' && text(node) === '重试').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  tree = render()
  assert.equal(nodes(tree).some(node => node.props.id === 'eac-extension-web-selection'), false)
  assert.ok(nodes(tree).some(node => node.props.className === 'eac-status-chip' && /已启用 0 \/ 3 项工具/.test(text(node))))
})

test('扩展页：测试动作按渠道与能力细粒度加锁，互不阻塞', async () => {
  const react = reactHarness()
  const module = loadClient(react)
  const pendingWeb = Promise.withResolvers()
  const store = module.createRouterStore(async (method) => {
    if (method === 'extensions.test') return pendingWeb.promise
    if (method === 'extensions.testDecision') return { ok: true, value: { ok: true, provider: 'agnes', model: 'agnes-sys1-1.0', answers: { urgent: { noul: 1 } } } }
    return { ok: true, value: {} }
  })
  try {
    const webCall = store.testWebProvider('raccoon', 'search', { query: 'hi' })
    assert.equal(store.isPending('extensions:web:raccoon:search'), true)
    assert.equal(store.isPending('extensions:decision:agnes'), false)
    assert.equal(await store.testDecisionProvider('agnes', { state: 'x', questions: { urgent: { type: 'noul', instructions: 'q' } } }), true)
    pendingWeb.resolve({ ok: true, value: { ok: true, count: 1 } })
    assert.equal(await webCall, true)
    assert.equal(store.isPending('extensions:web:raccoon:search'), false)
  } finally { store.dispose() }
})

test('扩展页隔离：只读 automation.status 单资源游标、entry:null 保留视图、不读写渠道缓存', async () => {
  const react = reactHarness()
  const storage = new Map()
  const module = loadClient(react, storage)
  const calls = []
  let tick = 0
  const status = {
    config: {
      webSearch: true, webFetch: false, imageGeneration: false, audioTools: false, videoGeneration: false,
      decision: false, autoCheckin: true, autoClaimRewards: true, autoCompleteTasks: false, cotLoopGuard: true,
      routingMode: 'manual', lowBalanceRotation: true, quotaIngest: false, providers: {},
    },
    tasks: {}, quotaProviders: [], unifiedModelProviders: [], mediaProviders: { image: [], audio: [], video: [] },
    webProviders: [{ provider: 'workbuddy', capability: 'search', id: 'unified-router-workbuddy-search', title: 'WorkBuddy Web Search', registered: true }],
    webProviderOptions: { search: [], fetch: [] }, webSelection: { search: '', fetch: '' },
    decisionProviders: [],
  }
  const store = module.createExtensionsStore(async (method, payload) => {
    calls.push({ method, payload: JSON.parse(JSON.stringify(payload)) })
    if (method === 'settings.snapshot') {
      tick++
      return tick === 1
        ? { ok: true, value: { cursor: 'inst:1', entry: { value: status, at: 1, stale: false } } }
        : { ok: true, value: { cursor: 'inst:1', entry: null } }
    }
    return { ok: true, value: status }
  })
  try {
    assert.equal(await store.readHostSnapshots(), true)
    assert.deepEqual(calls[0], { method: 'settings.snapshot', payload: { resource: 'automation.status', provider: 'automation', cursor: null } })
    assert.equal(store.getSnapshot().automation.config.webSearch, true)
    assert.equal(await store.readHostSnapshots(), true)
    assert.deepEqual(calls[1], { method: 'settings.snapshot', payload: { resource: 'automation.status', provider: 'automation', cursor: 'inst:1' } })
    assert.equal(store.getSnapshot().automation.config.webSearch, true, 'entry:null 必须保留既有状态')
    assert.equal(storage.has('eac-unified-router-cache-v1'), false, '扩展存储不得读写渠道卡片缓存')
  } finally { store.dispose() }
})

test('createExtensionsStore：写后重读竞争保护与失败重试', async () => {
  const react = reactHarness()
  const module = loadClient(react)
  const pendingRead = Promise.withResolvers()
  const statusWith = webSearch => ({
    config: {
      webSearch, webFetch: false, imageGeneration: false, audioTools: false, videoGeneration: false,
      decision: false, autoCheckin: true, autoClaimRewards: true, autoCompleteTasks: false, cotLoopGuard: true,
      routingMode: 'manual', lowBalanceRotation: true, quotaIngest: false, providers: {},
    },
    tasks: {}, quotaProviders: [], unifiedModelProviders: [], mediaProviders: { image: [], audio: [], video: [] },
    webProviders: [], webProviderOptions: { search: [], fetch: [] }, webSelection: { search: '', fetch: '' },
    decisionProviders: [],
  })
  let readCount = 0
  const store = module.createExtensionsStore(async (method, payload) => {
    if (method === 'settings.snapshot') {
      readCount++
      if (readCount === 1) return { ok: false }
      if (readCount === 2) return pendingRead.promise
      return { ok: true, value: { cursor: 'inst:3', entry: { value: statusWith(true), at: 3, stale: false } } }
    }
    if (method === 'automation.setConfig') return { ok: true, value: statusWith(payload.webSearch === true) }
    return { ok: true, value: {} }
  })
  try {
    assert.equal(await store.readHostSnapshots(), false)
    assert.equal(store.getSnapshot().automationFailed, true)
    const staleRead = store.readHostSnapshots()
    await store.setAutomationConfig({ webSearch: true }, { globalNotice: true })
    pendingRead.resolve({ ok: true, value: { cursor: 'inst:2', entry: { value: statusWith(false), at: 2, stale: false } } })
    await staleRead
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(store.getSnapshot().automationFailed, false)
    assert.equal(store.getSnapshot().automation.config.webSearch, true, '写期间的旧读不得覆盖写入结果，且应补读一次')
    assert.equal(readCount >= 3, true)
  } finally { store.dispose() }
})
