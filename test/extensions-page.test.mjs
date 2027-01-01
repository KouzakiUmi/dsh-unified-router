import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function reactHarness() {
  const hooks = []; let cursor = 0; const scheduled = []; let stateless = false
  return {
    hooks, scheduled, begin() { cursor = 0; stateless = false }, freeze() { stateless = true }, flush() { for (const run of scheduled.splice(0)) run() },
    dispose() { for (const hook of hooks) hook?.cleanup?.() },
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

function loadClient(react, storage = new Map(), globals = {}) {
  let module
  vm.runInNewContext(source, {
    URL, AbortController, AbortSignal, navigator: {}, console, setTimeout, clearTimeout,
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) },
    document: { hidden: false, addEventListener() {}, removeEventListener() {}, getElementById() {} },
    ...globals,
    window: { __ModuleLoader__: { load(spec) { module = spec.factory(() => react) } } },
  }, { filename: 'client.js' })
  return module
}

function nodes(tree) {
  return !tree || typeof tree !== 'object' ? [] : [tree, ...(tree.children || []).flatMap(nodes)]
}

const text = node => typeof node === 'string' || typeof node === 'number' ? String(node) : (node?.children ?? []).map(text).join('')

function extensionStatus(overrides = {}) {
  return {
    config: {
      webSearch: false, webFetch: false, imageGeneration: false, audioTools: false, videoGeneration: false,
      decision: false, autoCheckin: true, autoClaimRewards: true, autoCompleteTasks: false, cotLoopGuard: true,
      routingMode: 'manual', lowBalanceRotation: true, quotaIngest: false, providers: {},
    },
    tasks: {}, quotaProviders: [], unifiedModelProviders: [], mediaProviders: { image: [], audio: [], video: [] },
    webProviders: [], webProviderOptions: { search: [], fetch: [] }, webSelection: { search: '', fetch: '' },
    decisionProviders: [],
    ...overrides,
  }
}

async function mountExtensions(react, status, calls = []) {
  const module = loadClient(react)
  let Settings
  const ctx = {
    slots: {
      inject(_slot, run) { run() },
      register(spec, component) {
        if (spec.name === 'settings.section' && spec.id === 'unified-router') Settings = component
      },
    },
    connection: {
      rpc: {
        call: async (_p, _s, request) => {
          calls.push({ method: request.method, payload: JSON.parse(JSON.stringify(request.payload ?? null)) })
          if (request.method === 'settings.snapshot') return { ok: true, value: { cursor: 'v1', entries: {
            'automation/automation.status': { value: status, at: 1, stale: false },
          } } }
          if (request.method === 'automation.setConfig') return { ok: true, value: status }
          return { ok: true, value: {} }
        },
      },
    },
  }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render()
  await new Promise(resolve => setImmediate(resolve))
  let tree = render()
  const tab = nodes(tree).find(node => node.props.id === 'eac-settings-tab-extensions')
  if (tab.props['aria-selected'] !== true) { tab.props.onClick(); tree = render() }
  return { tree, render }
}

test('统一设置页：扩展功能四个 Tab、渠道网页开关、徽标渲染、默认提供方与显式测试', async () => {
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
  let Settings
  const registrations = []
  const ctx = { slots: { inject(_slot, run) { run() }, register(spec, component) {
    if (spec.name === 'settings.section') registrations.push({ spec, component })
    if (spec.name === 'settings.section' && spec.id === 'unified-router') Settings = component
  } }, connection: { rpc: { call: (_p, _s, request) => rpc(request.method, request.payload) } } }
  module.apply(ctx)
  assert.equal(registrations.length, 1, '扩展功能不能注册成独立设置页')
  assert.equal(registrations[0].spec.id, 'unified-router')
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const openExtensions = () => {
    let tree = render()
    const tab = nodes(tree).find(node => node.props.id === 'eac-settings-tab-extensions')
    if (tab.props['aria-selected'] !== true) { tab.props.onClick(); tree = render() }
    return tree
  }
  const assertTabTargets = tree => {
    const panelIds = new Set(nodes(tree).map(node => node.props.id).filter(Boolean))
    for (const tab of nodes(tree).filter(node => node.props.role === 'tab' && node.props['aria-controls'])) {
      assert.ok(panelIds.has(tab.props['aria-controls']), `${tab.props.id} 的 aria-controls 必须指向已挂载面板`)
    }
  }
  render()
  assertTabTargets(render())
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(calls.some(call => call.method === 'settings.snapshot'))
  let tree = openExtensions()
  assert.deepEqual(nodes(tree).filter(node => node.props.id?.startsWith('eac-settings-tab-')).map(node => text(node)), ['渠道', '扩展功能'])
  assert.deepEqual(nodes(tree).filter(node => node.props.id?.startsWith('eac-extension-tab-')).map(node => text(node)), ['工具', '自动化', '路由', '数据'])
  assert.ok(nodes(tree).some(node => node.type === 'button' && text(node) === '返回渠道'), '扩展页头提供返回渠道入口')
  // 四个扩展面板都保留 DOM 占位，未激活面板隐藏；不存在悬空 aria-controls。
  assert.equal(nodes(tree).filter(node => node.props.className === 'eac-panel-body').length, 4)
  assert.equal(nodes(tree).filter(node => node.props.className === 'eac-panel-body' && node.props.hidden).length, 3)
  assertTabTargets(tree)
  const toolsTab = nodes(tree).find(node => node.props.id === 'eac-extension-tab-tools')
  toolsTab.props.onKeyDown({ key: 'ArrowRight', preventDefault() {} })
  tree = render()
  assert.equal(nodes(tree).find(node => node.props.id === 'eac-extension-tab-automation').props['aria-selected'], true, '扩展 Tab 支持方向键导航')
  nodes(tree).find(node => node.props.id === 'eac-extension-tab-tools').props.onClick()
  tree = render()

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

test('统一设置页：扩展功能读取失败显示失败状态与重试，无选项时隐藏默认网页提供方区块', async () => {
  const react = reactHarness()
  const focusListeners = []
  const module = loadClient(react, new Map(), {
    setInterval() { return 1 }, clearInterval() {},
    addEventListener(type, listener) { if (type === 'focus') focusListeners.push(listener) },
  })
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
  let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(spec, component) {
    if (spec.name === 'settings.section' && spec.id === 'unified-router') Settings = component
  } }, connection: { rpc: { call: async () => fail ? { ok: false } : { ok: true, value: { cursor: 'v1', entries: { 'automation/automation.status': { value: status, at: 1, stale: false } } } } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const openExtensions = () => {
    let tree = render()
    const tab = nodes(tree).find(node => node.props.id === 'eac-settings-tab-extensions')
    if (tab.props['aria-selected'] !== true) { tab.props.onClick(); tree = render() }
    return tree
  }
  render()
  await new Promise(resolve => setImmediate(resolve))
  let tree = openExtensions()
  assert.ok(nodes(tree).some(node => node.props.className === 'eac-status-chip' && text(node) === '读取失败'))
  assert.ok(nodes(tree).some(node => node.type === 'button' && text(node) === '重试'))
  fail = false
  nodes(tree).find(node => node.type === 'button' && text(node) === '重试').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  tree = render()
  assert.equal(nodes(tree).some(node => node.props.id === 'eac-extension-web-selection'), false)
  assert.ok(nodes(tree).some(node => node.props.className === 'eac-status-chip' && /已启用 0 \/ 3 项工具/.test(text(node))))

  fail = true
  for (const listener of focusListeners) listener()
  await new Promise(resolve => setImmediate(resolve))
  tree = render()
  assert.ok(nodes(tree).some(node => node.props.className === 'eac-status-chip' && text(node) === '显示上次结果'), '有旧配置时读取失败显示上次结果')
  const retry = nodes(tree).find(node => node.type === 'button' && node.props['aria-label'] === '重试读取扩展设置')
  assert.ok(retry, '有旧配置时仍提供可见重试')
  fail = false
  retry.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  tree = render()
  assert.ok(nodes(tree).some(node => node.props.className === 'eac-status-chip' && /已启用 0 \/ 3 项工具/.test(text(node))))
})

test('扩展功能：测试动作按渠道与能力细粒度加锁，互不阻塞', async () => {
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

test('扩展功能：重试等待在途快照并真正重发', async () => {
  const module = loadClient(reactHarness())
  const first = Promise.withResolvers()
  let calls = 0
  const store = module.createRouterStore(async method => {
    if (method === 'settings.snapshot') {
      calls++
      return calls === 1 ? first.promise : { ok: true, value: { cursor: 'v2', entries: {} } }
    }
    return { ok: true, value: {} }
  })
  try {
    const initial = store.readHostSnapshots()
    const retry = store.retryHostSnapshots()
    assert.equal(calls, 1, '在途读取期间不重复发起')
    first.resolve({ ok: false })
    assert.equal(await initial, false)
    assert.equal(await retry, true, '旧读取结束后补发一次真正重试')
    assert.equal(calls, 2)
  } finally { store.dispose() }
})

test('扩展功能：快照成功但游标未变时清除旧读取失败', async () => {
  const module = loadClient(reactHarness())
  let mode = 'ok'
  const store = module.createRouterStore(async method => {
    if (method !== 'settings.snapshot') return { ok: true, value: {} }
    if (mode === 'fail') return { ok: false }
    return { ok: true, value: { cursor: 'v1', entries: mode === 'empty'
      ? null
      : { 'automation/automation.status': { value: { config: {} }, at: 1, stale: false } } } }
  })
  try {
    assert.equal(await store.readHostSnapshots(), true)
    assert.ok(store.getSnapshot().automation?.config)
    mode = 'fail'
    assert.equal(await store.readHostSnapshots(), false)
    assert.equal(store.getSnapshot().automationFailed, true)
    mode = 'empty'
    assert.equal(await store.retryHostSnapshots(), true)
    assert.equal(store.getSnapshot().automationFailed, false, '成功读取代价不变也要清除旧传输失败')
  } finally { store.dispose() }
})

test('统一设置页：只注册一个设置入口，扩展 Tab 不增加第二套快照轮询', async () => {
  const react = reactHarness()
  const intervals = []
  const module = loadClient(react, new Map(), {
    setInterval(fn, ms) { intervals.push({ fn, ms }); return intervals.length },
    clearInterval() {},
  })
  const registrations = []
  const ctx = { slots: { inject(_slot, run) { run() }, register(spec, component) {
    if (spec.name === 'settings.section') registrations.push({ spec, component })
  } }, connection: { rpc: { call: async () => ({ ok: true, value: { cursor: 'v1', entries: {} } }) } } }
  module.apply(ctx)
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].spec.id, 'unified-router')
  assert.equal(module.createExtensionsStore, undefined, '不再创建独立扩展存储')
  const Settings = registrations[0].component
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  try {
    render()
    assert.deepEqual(intervals.map(entry => entry.ms), [5000], '主设置页只有一套快照轮询')
    const channelsTab = nodes(render()).find(node => node.props.id === 'eac-settings-tab-channels')
    const extensionsTab = nodes(render()).find(node => node.props.id === 'eac-settings-tab-extensions')
    const tablist = { querySelectorAll: () => [channelsTab, extensionsTab] }
    let prevented = false
    channelsTab.props.onKeyDown({ key: 'ArrowRight', currentTarget: { closest: () => tablist }, preventDefault() { prevented = true } })
    const tree = render()
    assert.equal(prevented, true, '顶层 Tab 支持方向键导航')
    assert.equal(nodes(tree).find(node => node.props.id === 'eac-settings-tab-extensions').props['aria-selected'], true)
    assert.ok(nodes(tree).some(node => node.props.id === 'eac-extension-panel-tools'))
    assert.deepEqual(intervals.map(entry => entry.ms), [5000], '切换到扩展 Tab 不新增轮询')
  } finally { react.dispose() }
})

test('扩展功能：显式测试使用非阻塞锁，不拉高整页 busy，同 scope 仍互斥', async () => {
  const module = loadClient(reactHarness())
  const webGate = Promise.withResolvers()
  const decisionGate = Promise.withResolvers()
  const calls = []
  const store = module.createRouterStore(async (method, payload) => {
    calls.push({ method, payload: JSON.parse(JSON.stringify(payload ?? null)) })
    if (method === 'extensions.test') return webGate.promise
    if (method === 'extensions.testDecision') return decisionGate.promise
    if (method === 'automation.setConfig') return { ok: true, value: { config: { webSearch: true } } }
    return { ok: true, value: {} }
  })
  try {
    const webPending = store.testWebProvider('raccoon', 'search', { query: 'hi' })
    assert.equal(store.getSnapshot().busy, false, '显式测试不能拉高整页 busy')
    assert.deepEqual(JSON.parse(JSON.stringify(store.getSnapshot().pending)), { 'extensions:web:raccoon:search': true })
    assert.equal(store.isPending('extensions:web:raccoon:search'), true)
    assert.equal(store.isPending('extensions:web:raccoon:fetch'), false)
    assert.equal(await store.testWebProvider('raccoon', 'search', { query: 'dup' }), false, '同 scope 重复提交被拒绝')
    assert.equal(calls.filter(call => call.method === 'extensions.test').length, 1, '同 scope 互斥时不再发起请求')
    assert.equal(await store.setAutomationConfig({ webSearch: true }), true, '非阻塞测试期间其它操作域仍可保存')
    assert.equal(calls.filter(call => call.method === 'automation.setConfig').length, 1)
    webGate.resolve({ ok: true, value: { ok: true, count: 1 } })
    assert.equal(await webPending, true)
    assert.equal(store.isPending('extensions:web:raccoon:search'), false)
    assert.equal(store.getSnapshot().busy, false)

    const decisionPending = store.testDecisionProvider('agnes', { state: 'x', questions: { urgent: { type: 'noul', instructions: 'q' } } })
    assert.equal(store.getSnapshot().busy, false, '决策测试同样不能拉高整页 busy')
    assert.deepEqual(JSON.parse(JSON.stringify(store.getSnapshot().pending)), { 'extensions:decision:agnes': true })
    assert.equal(await store.testDecisionProvider('agnes', { state: 'dup', questions: { urgent: { type: 'noul', instructions: 'q' } } }), false, '同 scope 重复提交被拒绝')
    assert.equal(calls.filter(call => call.method === 'extensions.testDecision').length, 1, '同 scope 互斥时不再发起请求')
    decisionGate.resolve({ ok: true, value: { ok: true, provider: 'agnes', model: 'agnes-sys1-1.0', answers: {} } })
    assert.equal(await decisionPending, true)
    assert.equal(store.isPending('extensions:decision:agnes'), false)
    assert.equal(store.getSnapshot().busy, false)
  } finally { store.dispose() }
})

test('扩展功能：setAutomationConfig 成功与失败都清理互斥通知', async () => {
  const module = loadClient(reactHarness())
  let fail = false
  const calls = []
  const store = module.createRouterStore(async (method, payload) => {
    calls.push({ method, payload: JSON.parse(JSON.stringify(payload ?? null)) })
    if (method !== 'automation.setConfig') return { ok: true, value: {} }
    if (fail) return { ok: false, error: { message: '写入失败' } }
    return { ok: true, value: { config: { webSearch: true } } }
  })
  try {
    // 全局保存成功：覆盖渠道提示
    store.message('渠道旧提示')
    assert.equal(await store.setAutomationConfig({ webFetch: true }, { globalNotice: true }), true)
    assert.equal(store.getSnapshot().globalSettingsNotice, '全局设置已保存。')
    assert.equal(store.getSnapshot().notice, '', '全局保存成功应清除渠道提示')

    // 渠道保存成功：覆盖旧的全局提示
    assert.equal(store.getSnapshot().globalSettingsNotice, '全局设置已保存。')
    assert.equal(await store.setAutomationConfig({ provider: 'agnes', webSearch: true }), true)
    assert.equal(store.getSnapshot().notice, '自动化设置已保存。')
    assert.equal(store.getSnapshot().globalSettingsNotice, '', '渠道保存成功应清除全局提示')

    // 渠道保存失败：同样清除旧的全局提示
    assert.equal(await store.setAutomationConfig({ webFetch: true }, { globalNotice: true }), true)
    assert.equal(store.getSnapshot().globalSettingsNotice, '全局设置已保存。')
    fail = true
    assert.equal(await store.setAutomationConfig({ provider: 'agnes', webSearch: true }), false)
    assert.equal(store.getSnapshot().notice, '自动化设置保存失败。')
    assert.equal(store.getSnapshot().globalSettingsNotice, '', '渠道保存失败应清除全局提示')

    // 全局保存失败：同样清除旧的渠道提示
    store.message('渠道旧提示')
    assert.equal(await store.setAutomationConfig({ webFetch: false }, { globalNotice: true }), false)
    assert.equal(store.getSnapshot().globalSettingsNotice, '全局设置保存失败，请重试。')
    assert.equal(store.getSnapshot().notice, '', '全局保存失败应清除渠道提示')

    assert.deepEqual(calls.filter(call => call.method === 'automation.setConfig').map(call => call.payload), [
      { webFetch: true },
      { provider: 'agnes', webSearch: true },
      { webFetch: true },
      { provider: 'agnes', webSearch: true },
      { webFetch: false },
    ], 'globalNotice 等界面提示选项不能漏进 RPC 负载')
  } finally { store.dispose() }
})

test('统一设置页：网页提供方选项未加载时保留已选值并追加未加载选项', async () => {
  const react = reactHarness()
  const status = extensionStatus({
    webProviderOptions: { search: [], fetch: [{ id: 'http', title: '本机直接获取' }] },
    webSelection: { search: 'legacy-search', fetch: 'legacy-fetch' },
  })
  const { tree } = await mountExtensions(react, status)
  assert.equal(nodes(tree).some(node => node.props.id === 'eac-extension-web-selection'), true, '有已选值时仍渲染默认网页提供方区块')
  const rowOf = title => nodes(tree).find(node => node.props.className === 'eac-row-item'
    && nodes(node).some(child => child.props.className === 'eac-row-name' && text(child) === title))
  const metaOf = row => text(nodes(row).find(node => node.props.className === 'eac-row-meta'))

  // options 为空但已选值非空：仍渲染行，追加未加载项并标注提供方未加载。
  const searchRow = rowOf('网页搜索提供方')
  assert.ok(searchRow, '选项为空但已有 selected 时仍渲染行')
  assert.equal(metaOf(searchRow), '提供方未加载')
  const searchSelect = nodes(searchRow).find(node => node.type === 'select')
  assert.equal(searchSelect.props['aria-label'], '网页搜索提供方')
  assert.equal(searchSelect.props.value, 'legacy-search')
  const searchOptions = nodes(searchSelect).filter(node => node.type === 'option')
  assert.deepEqual(searchOptions.map(option => option.props.value), ['', 'legacy-search'])
  assert.deepEqual(searchOptions.map(text), ['自动选择', 'legacy-search（未加载）'])

  // options 非空但选中项不在其中：保留已加载选项并追加未加载项。
  const fetchRow = rowOf('网页获取提供方')
  assert.ok(fetchRow, '未加载的已选值仍应渲染行')
  assert.equal(metaOf(fetchRow), '提供方未加载')
  const fetchSelect = nodes(fetchRow).find(node => node.type === 'select')
  assert.equal(fetchSelect.props.value, 'legacy-fetch')
  const fetchOptions = nodes(fetchSelect).filter(node => node.type === 'option')
  assert.deepEqual(fetchOptions.map(option => option.props.value), ['', 'http', 'legacy-fetch'])
  assert.deepEqual(fetchOptions.map(text), ['自动选择', '本机直接获取', 'legacy-fetch（未加载）'])
  react.dispose()
})

test('统一设置页：决策模型下拉提供恢复默认并提交 decisionModel: null', async () => {
  const react = reactHarness()
  const calls = []
  const status = extensionStatus({
    decisionProviders: [{
      provider: 'agnes', title: 'Agnes', models: ['agnes-sys1-1.0', 'agnes-sys2-0.9'], model: 'agnes-sys1-1.0',
      enabled: true, hasKey: true, available: true,
    }],
  })
  const { tree } = await mountExtensions(react, status, calls)
  const select = nodes(tree).find(node => node.type === 'select' && node.props['aria-label'] === 'Agnes 决策模型')
  assert.ok(select, '决策渠道行应渲染模型下拉')
  assert.equal(select.props.value, 'agnes-sys1-1.0')
  const options = nodes(select).filter(node => node.type === 'option')
  assert.deepEqual(options.map(option => option.props.value), ['', 'agnes-sys1-1.0', 'agnes-sys2-0.9'])
  assert.deepEqual(options.map(text), ['恢复默认', 'agnes-sys1-1.0', 'agnes-sys2-0.9'])

  select.props.onChange({ target: { value: '' } })
  await new Promise(resolve => setImmediate(resolve))
  const resetCall = calls.find(call => call.method === 'automation.setConfig')
  assert.ok(resetCall, '选择恢复默认应调用 automation.setConfig')
  assert.deepEqual(resetCall.payload, { provider: 'agnes', decisionModel: null }, '恢复默认必须提交 null 清除渠道覆盖')

  select.props.onChange({ target: { value: 'agnes-sys2-0.9' } })
  await new Promise(resolve => setImmediate(resolve))
  const modelCalls = calls.filter(call => call.method === 'automation.setConfig')
  assert.equal(modelCalls.length, 2)
  assert.deepEqual(modelCalls[1].payload, { provider: 'agnes', decisionModel: 'agnes-sys2-0.9' })
  react.dispose()
})

test('扩展功能：网页提供方保存与全局保存并行失败后只保留最新失败提示', async () => {
  const module = loadClient(reactHarness())
  const webGate = Promise.withResolvers()
  const store = module.createRouterStore(async (method) => {
    if (method === 'extensions.setWebProvider') return webGate.promise
    if (method === 'automation.setConfig') return { ok: true, value: { config: { webSearch: true } } }
    return { ok: true, value: {} }
  })
  try {
    const webSave = store.setWebProvider('search', 'deepseek-search-api')
    assert.equal(store.isPending('extensions:web-select:search'), true)
    assert.equal(await store.setAutomationConfig({ webSearch: true }, { globalNotice: true }), true)
    assert.equal(store.getSnapshot().globalSettingsNotice, '全局设置已保存。')
    webGate.resolve({ ok: false, error: { message: '保存失败' } })
    assert.equal(await webSave, false)
    assert.equal(store.getSnapshot().notice, '网页提供方保存失败，请稍后重试。')
    assert.equal(store.getSnapshot().globalSettingsNotice, '', '网页保存失败必须清除旧的全局成功提示')
    assert.equal(store.getSnapshot().globalSettingsNotice || store.getSnapshot().notice, '网页提供方保存失败，请稍后重试。')
  } finally { store.dispose() }
})

test('统一设置页：区分未开启与未配置状态，已选 UR 提供方停用或无凭据时渲染禁用回退选项', async () => {
  const react = reactHarness()
  const status = extensionStatus({
    config: {
      ...extensionStatus().config,
      webSearch: false,
      webFetch: true,
      providers: { qodercn: { webFetch: true }, raccoon: { webSearch: false } },
    },
    webProviders: [
      { provider: 'raccoon', capability: 'search', id: 'unified-router-raccoon-search', title: 'Raccoon Web Search', registered: false },
      { provider: 'qodercn', capability: 'fetch', id: 'unified-router-qodercn-fetch', title: 'Qoder 中国版 Web Fetch', registered: false },
    ],
    webProviderOptions: { search: [], fetch: [{ id: 'http', title: '本机直接获取' }] },
    webSelection: { search: 'unified-router-raccoon-search', fetch: 'unified-router-qodercn-fetch' },
  })
  const { tree, render } = await mountExtensions(react, status)
  const tools = nodes(tree).find(node => node.props.id === 'eac-extension-panel-tools')
  const tags = nodes(tools).filter(node => node.props.className === 'eac-tag')
  assert.ok(tags.some(node => text(node) === '未开启' && !node.props['data-tone']))
  assert.ok(tags.some(node => text(node) === '未配置' && node.props['data-tone'] === 'warn'))

  const rowOf = (root, title) => nodes(root).find(node => node.props.className === 'eac-row-item'
    && nodes(node).some(child => child.props.className === 'eac-row-name' && text(child) === title))
  const searchRow = rowOf(tree, '网页搜索提供方')
  assert.equal(text(nodes(searchRow).find(node => node.props.className === 'eac-row-meta')), '当前已选提供方已停用或未配置')
  const searchOpts = nodes(searchRow).filter(node => node.type === 'option')
  assert.equal(searchOpts[1].props.disabled, true)
  assert.equal(text(searchOpts[1]), 'Raccoon Web Search（已停用或未配置）')

  const fetchRow = rowOf(tree, '网页获取提供方')
  const fetchOpts = nodes(fetchRow).filter(node => node.type === 'option')
  assert.equal(fetchOpts[2].props.disabled, true)
  assert.equal(text(fetchOpts[2]), 'Qoder 中国版 Web Fetch（已停用或未配置）')

  nodes(rowOf(tree, 'Qoder 中国版 · 网页获取')).find(node => node.props.className === 'eac-more').props.onClick()
  const updated = render()
  const testView = nodes(rowOf(updated, 'Qoder 中国版 · 网页获取')).find(node => typeof node.type === 'function' && node.type.name === 'WebProviderTest')
  assert.ok(testView)
  assert.equal(testView.props.enabled, true)
  const testFormTree = testView.type(testView.props)
  assert.ok(nodes(testFormTree).some(node => node.props.className === 'eac-action-note' && /未配置可用的 API Key 或已登录账号/.test(text(node))))
  react.dispose()
})
