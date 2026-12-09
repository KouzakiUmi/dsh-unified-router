// Loomy 短信登录客户端回归：官方验证页链接、手机号/验证码两步表单与 sms 账号来源。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const tick = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }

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

function loadClient(react, globals) {
  let module
  const context = {
    URL, AbortController, AbortSignal, navigator: {},
    ...globals,
    window: { __ModuleLoader__: { load(spec) { module = spec.factory(() => react) } } },
  }
  const exposed = source.replace("return { name: 'dsh-unified-router',", "globalThis.__providerById = providerById; globalThis.__renderSettingsPanel = renderSettingsPanel; globalThis.__smsLoginForm = SmsLoginForm; globalThis.__accountsPanel = AccountsPanel; return { name: 'dsh-unified-router',")
  vm.runInNewContext(exposed, context, { filename: 'client.js' })
  return { ...module, providerById: context.__providerById, renderSettingsPanel: context.__renderSettingsPanel, SmsLoginForm: context.__smsLoginForm, AccountsPanel: context.__accountsPanel }
}

function treeNodes(tree) {
  return !tree || typeof tree !== 'object' ? [] : [tree, ...(tree.children || []).flatMap(treeNodes)]
}

test('Loomy 短信登录：手机号 → 官方人机验证 → 短信码 → sms 账号', async () => {
  const intervals = new Map(), timers = new Map()
  const react = reactHarness()
  const module = loadClient(react, {
    document: { hidden: false },
    localStorage: { getItem: () => null, setItem() {} },
    setInterval: (fn, ms) => { intervals.set(ms, fn); return ms }, clearInterval: ms => intervals.delete(ms),
    setTimeout: (fn, ms) => { timers.set(ms, fn); return ms }, clearTimeout: ms => timers.delete(ms),
  })
  const calls = []
  let accounts = []
  const snapshot = () => ({ provider: 'loomy', enabled: false, registered: false, authMethods: ['browser', 'sms', 'credential'], credentialHint: 'Cookie', accounts, loginUrl: '' })
  const rpc = async (method, payload) => {
    calls.push({ method, payload })
    if (method === 'settings.snapshot') return { ok: true, value: { cursor: 'v1', entries: {
      'loomy/managed.snapshot': { value: snapshot(), at: Date.now() },
      'loomy/managed.models': { value: { provider: 'loomy', models: [], source: 'fallback' }, at: Date.now() },
    } } }
    if (method === 'managed.snapshot') return { ok: true, value: snapshot() }
    if (method === 'managed.models') return { ok: true, value: { provider: 'loomy', models: [], source: 'fallback' } }
    if (method === 'managed.login') {
      if (payload.sms?.phone) {
        return { ok: true, value: { provider: 'loomy', signedIn: false, challengeId: 'challenge-public', expiresAt: Date.now() + 300_000, resendAfter: Date.now() + 60_000, maskedPhone: '138****0000' } }
      }
      accounts = [{ id: 'loomy-sms1', name: '短信账号', uid: 'u-sms', enabled: true, source: 'sms', signedIn: true, balance: null, windows: [] }]
      return { ok: true, value: { provider: 'loomy', id: 'loomy-sms1', name: '短信账号', uid: 'u-sms', signedIn: true, source: 'sms', enabled: false, registered: false } }
    }
    return { ok: true, value: {} }
  }
  let Settings
  const ctx = { slots: { inject(slot, fn) { if (slot === 'settings.section') fn() }, register(_spec, component) { Settings = component } },
    connection: { rpc: { call: (_p, _s, request) => rpc(request.method, request.payload) } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const settle = async () => { render(); await tick(); return render() }
  const byLabel = (tree, label) => treeNodes(tree).find(node => node.props['aria-label'] === label)
  const byText = (tree, type, label) => treeNodes(tree).find(node => node.type === type && node.children.includes(label))
  const byId = (tree, id) => treeNodes(tree).find(node => node.props.id === id)
  try {
    byLabel(await settle(), '切换到 Loomy').props.onClick()
    let tree = await settle()
    byId(tree, 'eac-tab-accounts').props.onClick()
    tree = await settle()
    byText(tree, 'button', '短信登录').props.onClick()
    tree = await settle()
    const smsNode = treeNodes(tree).find(node => typeof node.type === 'function' && node.type.name === 'SmsLoginForm')
    assert.ok(smsNode)
    assert.equal(typeof smsNode.props.onSave, 'function')

    const store = module.createRouterStore(rpc, 'loomy')
    try {
      await store.load('loomy')
      const begun = await store.loomySmsLogin({ phone: '13800000000' })
      assert.equal(begun.challengeId, 'challenge-public')
      const done = await store.loomySmsLogin({ challengeId: begun.challengeId, code: '123456' })
      assert.equal(done.signedIn, true)
      assert.equal(store.getSnapshot().managed.loomy.accounts[0].source, 'sms')
    } finally { store.dispose() }
    const logins = calls.filter(call => call.method === 'managed.login')
    assert.equal(JSON.stringify(logins.map(call => call.payload.sms)), JSON.stringify([
      { phone: '13800000000' },
      { challengeId: 'challenge-public', code: '123456' },
    ]))
    assert.equal(accounts[0].name, '短信账号')
    assert.equal(accounts[0].source, 'sms')
  } finally { react.dispose() }
})

test('Loomy 人机验证链接只走 localOnly 即时轮询，不写 managed 缓存', async () => {
  const timers = new Map(), cacheWrites = []
  const react = reactHarness()
  const module = loadClient(react, {
    document: { hidden: false },
    localStorage: { getItem: () => null, setItem(_key, value) { cacheWrites.push(value) } },
    setTimeout: (fn, ms) => { timers.set(ms, fn); return ms }, clearTimeout: ms => timers.delete(ms),
  })
  const verificationUrl = 'https://loomy.xunfei.cn/api/workspace/auth/sms-verification#challengeId=c&pageToken=p'
  const login = deferred(), calls = []
  const rpc = async (method, payload) => {
    calls.push({ method, payload })
    if (method === 'managed.snapshot') return { ok: true, value: payload.localOnly ? { loginUrl: verificationUrl } : { provider: 'loomy', enabled: false, registered: false, authMethods: ['browser', 'sms', 'credential'], accounts: [], loginUrl: '' } }
    if (method === 'managed.models') return { ok: true, value: { provider: 'loomy', models: [], source: 'fallback' } }
    if (method === 'managed.login') return login.promise
    return { ok: true, value: {} }
  }
  const store = module.createRouterStore(rpc, 'loomy')
  try {
    await store.load('loomy')
    const pending = store.loomySmsLogin({ phone: '13800000000' })
    await tick()
    await timers.get(250)()
    await tick()
    assert.equal(store.getSnapshot().login.url, verificationUrl)
    // 人机验证等待期间不能锁整页：否则「打开登录页」「取消」和所有设置都点不了。
    assert.equal(store.getSnapshot().busy, false)
    assert.equal(store.getSnapshot().pending?.['login:loomy'], true, '非阻塞 pending 仍用于防止重复提交')
    assert.equal(store.getSnapshot().managed.loomy.loginUrl, '')
    assert.equal(await store.loomySmsLogin({ phone: '13800000000' }), null, '重复提交不伪装成发送失败')
    assert.equal(calls.filter(call => call.method === 'managed.login').length, 1)
    const view = module.providerById('loomy').accounts(store.getSnapshot())
    assert.equal(view.login.url, verificationUrl, '非阻塞等待期间必须保留验证页入口')
    assert.equal(view.login.cancel.length, 1)
    assert.equal(view.login.cancel[0], 'loomyCancelLogin', '非阻塞等待期间必须保留取消入口')
    assert.ok(calls.some(call => call.method === 'managed.snapshot' && call.payload.localOnly === true))
    assert.doesNotMatch(cacheWrites.join(' '), /pageToken|sms-verification/)
    login.resolve({ ok: true, value: { provider: 'loomy', signedIn: false, challengeId: 'challenge-public', expiresAt: Date.now() + 300_000, resendAfter: Date.now() + 60_000, maskedPhone: '138****0000' } })
    assert.equal((await pending).challengeId, 'challenge-public')
    assert.equal(store.getSnapshot().login, null)
    assert.equal(store.getSnapshot().pending?.['login:loomy'], undefined)
  } finally { store.dispose(); react.dispose() }
})

test('短信等待表单本地防重，取消保持可用且空结果不误报发送失败', async () => {
  const react = reactHarness()
  const module = loadClient(react)
  const Form = module.SmsLoginForm
  const gate = deferred()
  let calls = 0
  let response = gate.promise
  const props = { disabled: false, onSave: () => { calls++; return response }, onCancel() {} }
  const render = () => { react.begin(); const tree = Form(props); react.flush(); return tree }
  try {
    let tree = render()
    treeNodes(tree).find(node => node.type === 'input' && node.props.type === 'tel').props.onChange({ target: { value: '13800000000' } })
    tree = render()
    const waiting = tree.props.onSubmit({ preventDefault() {} })
    tree = render()
    assert.equal(calls, 1)
    assert.equal(treeNodes(tree).find(node => node.type === 'button' && node.props.type === 'submit').props.disabled, true)
    assert.equal(treeNodes(tree).find(node => node.type === 'button' && node.children.includes('取消')).props.disabled, false)
    await tree.props.onSubmit({ preventDefault() {} })
    assert.equal(calls, 1, '同一帧重复提交也要被本地同步锁拦住')

    gate.resolve(null)
    assert.equal(await waiting, null)
    tree = render()
    assert.equal(treeNodes(tree).find(node => node.props.role === 'alert'), undefined, '取消/重复的空结果不能显示发送失败')
    assert.equal(treeNodes(tree).find(node => node.type === 'button' && node.props.type === 'submit').props.disabled, false)

    response = Promise.resolve(false)
    await render().props.onSubmit({ preventDefault() {} })
    assert.match(treeNodes(render()).find(node => node.props.role === 'alert').children[0], /验证码发送失败/)

    response = Promise.resolve({ challengeId: 'challenge-public', resendAfter: Date.now() + 60_000, maskedPhone: '138****0000' })
    await render().props.onSubmit({ preventDefault() {} })
    tree = render()
    assert.ok(treeNodes(tree).some(node => node.type === 'input' && node.props.inputMode === 'numeric'))
    assert.ok(treeNodes(tree).some(node => node.type === 'button' && node.children.includes('验证并登录')))
  } finally { react.dispose() }
})

test('短信表单取消先终止本渠道认证再关闭表单', () => {
  const react = reactHarness()
  const module = loadClient(react)
  const calls = []
  const view = { ready: true, rows: [], actions: [], smsForm: { call: ['loomySmsLogin'], cancel: ['loomyCancelSmsLogin'] } }
  const ui = { providerId: 'loomy', smsOpen: 'loomy', loading: false, isPending: () => false,
    act: (...args) => calls.push(args), invoke() {}, disabled: false, accountDisplayOrder: {}, more: {} }
  const tree = module.AccountsPanel(view, ui)
  const form = treeNodes(tree).find(node => node.type?.name === 'SmsLoginForm')
  assert.ok(form)
  form.props.onCancel()
  assert.deepEqual(calls, [['loomyCancelSmsLogin'], ['toggleSmsForm', '']])
  react.dispose()
})

test('空短信表单取消不终止同渠道正在进行的浏览器授权', async () => {
  const timers = new Map()
  const react = reactHarness()
  const module = loadClient(react, {
    document: { hidden: false },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: (fn, ms) => { timers.set(ms, fn); return ms }, clearTimeout: ms => timers.delete(ms),
  })
  let loginSignal
  const rpc = async (method, payload, signal) => {
    if (method === 'managed.snapshot') return { ok: true, value: {
      provider: 'loomy', enabled: false, registered: false, authMethods: ['browser', 'sms', 'credential'], accounts: [], loginUrl: '',
    } }
    if (method === 'managed.models') return { ok: true, value: { provider: 'loomy', models: [], source: 'fallback' } }
    if (method === 'managed.login') {
      loginSignal = signal
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    return { ok: true, value: {} }
  }
  const store = module.createRouterStore(rpc, 'loomy')
  try {
    await store.load('loomy')
    const browser = store.loomyLogin()
    await tick()
    const view = module.providerById('loomy').accounts(store.getSnapshot())
    assert.deepEqual(Array.from(view.smsForm.cancel), ['loomyCancelSmsLogin'])
    store.loomyCancelSmsLogin()
    await tick()
    assert.equal(loginSignal.aborted, false, '空短信表单取消不能 abort 浏览器流程')
    store.loomyCancelLogin()
    assert.equal(await browser, false)
    assert.equal(loginSignal.aborted, true)
  } finally { store.dispose(); react.dispose() }
})

test('取消短信等待终止请求、清除非阻塞 pending 且不返回失败', async () => {
  const timers = new Map()
  const react = reactHarness()
  const module = loadClient(react, {
    document: { hidden: false },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: (fn, ms) => { timers.set(ms, fn); return ms }, clearTimeout: ms => timers.delete(ms),
  })
  let loginSignal
  const rpc = async (method, payload, signal) => {
    if (method === 'managed.snapshot') return { ok: true, value: payload.localOnly
      ? { loginUrl: 'https://loomy.xunfei.cn/api/workspace/auth/sms-verification#challengeId=c&pageToken=p' }
      : { provider: 'loomy', enabled: false, registered: false, authMethods: ['sms'], accounts: [], loginUrl: '' } }
    if (method === 'managed.models') return { ok: true, value: { provider: 'loomy', models: [], source: 'fallback' } }
    if (method === 'managed.login') {
      loginSignal = signal
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    return { ok: true, value: {} }
  }
  const store = module.createRouterStore(rpc, 'loomy')
  try {
    await store.load('loomy')
    const waiting = store.loomySmsLogin({ phone: '13800000000' })
    await tick()
    assert.equal(store.getSnapshot().pending['login:loomy'], true)
    store.loomyCancelLogin()
    assert.equal(await waiting, null)
    assert.equal(loginSignal.aborted, true)
    assert.equal(store.getSnapshot().login, null)
    assert.equal(store.getSnapshot().pending['login:loomy'], undefined)
    assert.equal(store.getSnapshot().busy, false)
    assert.match(store.getSnapshot().notice, /请求已取消/)
  } finally { store.dispose(); react.dispose() }
})

test('短信验证码过期等宿主安全提示原样到达界面', async () => {
  const react = reactHarness()
  const module = loadClient(react, { document: { hidden: false }, localStorage: { getItem: () => null, setItem() {} } })
  const rpc = async method => {
    if (method === 'managed.snapshot') return { ok: true, value: { provider: 'loomy', enabled: false, registered: false, authMethods: ['browser', 'sms', 'credential'], accounts: [], loginUrl: '' } }
    if (method === 'managed.models') return { ok: true, value: { provider: 'loomy', models: [], source: 'fallback' } }
    if (method === 'managed.login') return { ok: false, error: { message: '短信验证码已过期，请重新获取' } }
    return { ok: true, value: {} }
  }
  const store = module.createRouterStore(rpc, 'loomy')
  try {
    await store.load('loomy')
    assert.equal(await store.loomySmsLogin({ challengeId: 'challenge-public', code: '123456' }), false)
    assert.equal(store.getSnapshot().notice, '短信验证码已过期，请重新获取')
  } finally { store.dispose(); react.dispose() }
})

test('签到人机验证提示建议停用该账号，保留官网入口，不替用户更改账号开关', async () => {
  const react = reactHarness()
  const module = loadClient(react, { document: { hidden: false }, localStorage: { getItem: () => null, setItem() {} } })
  const account = { id: 'loomy-1', name: '测试账号', enabled: true, signedIn: true, balance: null, windows: [] }
  const rpc = async method => {
    if (method === 'managed.snapshot') return { ok: true, value: { provider: 'loomy', enabled: false, registered: false, authMethods: ['browser', 'sms', 'credential'], accounts: [account], loginUrl: '' } }
    if (method === 'managed.models') return { ok: true, value: { provider: 'loomy', models: [], source: 'fallback' } }
    if (method === 'managed.checkin') return { ok: true, value: { provider: 'loomy', outcome: 'failed', actionRequired: true } }
    return { ok: true, value: {} }
  }
  const store = module.createRouterStore(rpc, 'loomy')
  try {
    await store.load('loomy')
    assert.equal(await store.loomyCheckin('loomy-1'), true)
    assert.match(store.getSnapshot().notice, /人机验证.*建议.*停用.*官网/)
    assert.equal(store.getSnapshot().managed.loomy.accounts[0].enabled, true)
  } finally { store.dispose(); react.dispose() }
})

test('Loomy 2.0 暴露路由检测与自动避开能力', () => {
  const react = reactHarness()
  const module = loadClient(react, { document: { hidden: false }, localStorage: { getItem: () => null, setItem() {} } })
  const provider = module.providerById('loomy')
  assert.equal(provider.caps.routeCheck, true)
  const state = { managed: { loomy: { enabled: true, registered: true, accounts: [] } }, automation: { config: { avoidRestrictedRoutes: true, providers: {} } } }
  const ui = { providerId: 'loomy', loading: false, isPending: () => false, act: () => {}, more: {} }
  assert.match(JSON.stringify(module.renderSettingsPanel('channel', provider, state, ui)), /自动避开有问题路由/)
  react.dispose()
})

test('Loomy 账号行分开显示本次降级、模型自报、台账非目标型号与历史避让', () => {
  const react = reactHarness()
  const module = loadClient(react, { document: { hidden: false }, localStorage: { getItem: () => null, setItem() {} } })
  const requestedModel = 'DeepSeek-V4.1-Flash-1017'
  const account = {
    id: 'loomy-1', name: '测试账号', uid: 'u-1', enabled: true, signedIn: true, source: 'sms',
    balance: 100, unit: '积分', windows: [], updatedAt: Date.now(), error: '',
  }
  function row(extra, avoid = true) {
    const routeObservation = { checkedAt: Date.now(), ...extra }
    return module.providerById('loomy').accounts({ managed: { loomy: { accounts: [{ ...account, routeObservation }] } },
      automation: { config: { avoidRestrictedRoutes: avoid } } }).rows[0]
  }
  const tags = result => result.tags.filter(Array.isArray).map(tag => tag[0]).join(' ')
  try {
    const checkedAt = Date.now() - 23 * 3_600_000
    const ledger = row({ status: 'restricted', reason: 'ledger-reroute', requestedModel, servedModel: 'spark-x2.6-low', checkedAt })
    assert.match(tags(ledger), /本次检出降级/)
    assert.equal(ledger.note, `请求 ${requestedModel} · 台账型号 spark-x2.6-low`)
    const panel = module.AccountsPanel({ ready: true, rows: [ledger] }, { providerId: 'loomy', isPending: () => false, act() {}, more: {} })
    const meta = treeNodes(panel).find(node => node.props?.className === 'eac-row-meta')
    const clock = time => new Date(time).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit' })
    assert.ok(meta.children.some(text => typeof text === 'string' && text === `额度更新 ${clock(ledger.updatedAt)}`))
    const evidence = meta.children.find(node => node?.props?.style?.color === 'var(--eac-text)').children[0]
    assert.match(evidence, /^检测于 /)
    assert.ok(evidence.includes(clock(checkedAt)) && evidence.endsWith(ledger.note), '检测时间取自身 checkedAt，不取额度更新时间')
    for (const reportedModel of ['X2.6', 'Spark', 'Spark-X2.6-low']) {
      const report = row({ status: 'restricted', reason: 'self-report-spark', requestedModel, reportedModel, servedModel: 'spark-x2.6-low' })
      assert.match(tags(report), /本次检出降级/)
      assert.equal(report.note, `请求 ${requestedModel} · 模型自报 ${reportedModel}`)
      assert.doesNotMatch(tags(report) + report.note, /台账|实际服务|原文/)
    }
    const plain = row({ status: 'ready', reason: 'ledger-model', requestedModel, servedModel: 'spark-x2.6' })
    assert.match(tags(plain), /本次未检出 Spark-X2\.6-low/)
    assert.equal(plain.note, `请求 ${requestedModel} · 台账型号 spark-x2.6`)
    assert.doesNotMatch(tags(plain), /路由正常|真实模型|请求一致/)
    for (const reportedModel of ['DeepSeek', 'GPT', 'Claude']) {
      const reply = row({ status: 'ready', reason: 'self-report-non-target', requestedModel, reportedModel, servedModel: requestedModel })
      assert.match(tags(reply), /本次未检出 Spark-X2\.6-low/)
      assert.equal(reply.note, `请求 ${requestedModel} · 模型自报 ${reportedModel}`)
      assert.doesNotMatch(reply.note, /台账|实际服务|DeepSeek-V3|GPT-4o/)
    }
    const other = row({ status: 'ready', reason: 'self-report-non-target', requestedModel, reportedModel: 'Other' })
    assert.match(tags(other), /本次未检出 Spark-X2\.6-low/)
    assert.equal(other.note, `请求 ${requestedModel} · 回答未出现星火身份特征`)
    assert.doesNotMatch(other.note, /Other|台账|实际服务/)
    const same = row({ status: 'ready', reason: 'ledger-model', requestedModel, servedModel: requestedModel })
    assert.equal(same.note, `请求与台账同为 ${requestedModel}`, '同名时不重复长 ID')
    const unknown = { status: 'unknown', reason: 'ledger-not-ready', requestedModel, avoidanceUntil: Date.now() + 60_000 }
    assert.match(tags(row(unknown)), /本次未核实/)
    assert.match(row(unknown).note, /台账尚无本次记录 · 此前检出降级，仍暂避/)
    assert.doesNotMatch(row({ ...unknown, servedModel: 'spark-x2.6-low' }).note, /台账型号|spark-x2\.6-low/)
    assert.doesNotMatch(row(unknown, false).note, /仍暂避/)
    assert.doesNotMatch(row({ ...unknown, avoidanceUntil: 1 }).note, /此前检出降级/)
    const expired = row({ status: 'ready', reason: 'ledger-model', requestedModel, servedModel: requestedModel, checkedAt: Date.now() - 24 * 3_600_000 })
    assert.doesNotMatch(tags(expired), /本次未检出/, '首屏离线缓存和直播一样遵守 TTL')
    assert.equal(expired.note, undefined)
    assert.match(tags(row({ status: 'forbidden' })), /请求被拒/)
    assert.doesNotMatch(tags(row({ status: 'forbidden' })), /降级/)
    assert.match(tags(row({ status: 'catalog-missing' })), /目录无 1017，未探测/)
    assert.equal(row({ status: 'catalog-missing' }).note, undefined)
    for (const legacy of [{ status: 'ready', servedModel: 'spark-x2.6-low', reason: 'ledger-model' },
      { status: 'restricted', requestedModel: 'spark-x2.6', reason: 'ledger-reroute' }]) {
      assert.doesNotMatch(tags(row(legacy)), /路由正常|本次检出|本次未检出/)
      assert.equal(row(legacy).note, undefined)
    }
  } finally { react.dispose() }
})

test('Loomy 账号行：上游拒绝领取与需官网验证分别显示专门文案', () => {
  const react = reactHarness()
  const module = loadClient(react, { document: { hidden: false }, localStorage: { getItem: () => null, setItem() {} } })
  const businessDate = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
  const base = { name: '测试账号', uid: 'u-1', enabled: true, signedIn: true, source: 'sms', balance: 100, unit: '积分', windows: [], updatedAt: Date.now(), error: '' }
  const accounts = [
    { ...base, id: 'loomy-rejected' },
    { ...base, id: 'loomy-verify' },
  ]
  const state = {
    managed: { loomy: { accounts, enabled: true, registered: true } },
    checkin: { providers: { loomy: { date: businessDate, resetHour: 0, accounts: [
      { accountId: 'loomy-rejected', kind: 'failed', rejected: true, retryable: false },
      { accountId: 'loomy-verify', kind: 'failed', actionRequired: true, retryable: true },
    ] } } },
  }
  const view = module.providerById('loomy').accounts(state)
  const tagsOf = id => view.rows.find(row => row.id === id).tags
  assert.ok(tagsOf('loomy-rejected').some(tag => Array.isArray(tag) && tag[0] === '无权限领取'), '拒绝与通用「签到失败」区分')
  assert.ok(tagsOf('loomy-verify').some(tag => Array.isArray(tag) && tag[0] === '需到官网领取'))
  react.dispose()
})

test('Loomy 账号行：需人机验证时给出「去官网领取」浏览器入口，已签到不显示', () => {
  const react = reactHarness()
  const module = loadClient(react, { document: { hidden: false }, localStorage: { getItem: () => null, setItem() {} } })
  const businessDate = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
  const base = { name: '测试账号', uid: 'u-1', enabled: true, signedIn: true, source: 'sms', balance: 100, unit: '积分', windows: [], updatedAt: Date.now(), error: '' }
  const accounts = [{ ...base, id: 'loomy-gt4' }, { ...base, id: 'loomy-done' }, { ...base, id: 'loomy-paused', enabled: false }]
  const state = {
    managed: { loomy: { accounts, enabled: true, registered: true } },
    checkin: { providers: { loomy: { date: businessDate, resetHour: 0, accounts: [
      { accountId: 'loomy-gt4', kind: 'failed', actionRequired: true, retryable: true },
      { accountId: 'loomy-done', kind: 'claimed', credit: 5000, retryable: false },
      { accountId: 'loomy-paused', kind: 'failed', actionRequired: true, retryable: true },
    ] } } },
  }
  const view = module.providerById('loomy').accounts(state)
  const help = view.rows.find(row => row.id === 'loomy-gt4').actions.find(action => action.label === '去官网领取')
  assert.ok(help, '需人机验证的账号应给出官网领取入口')
  assert.equal(help.href, 'https://loomy.xunfei.cn/', 'href 由渠道能力声明，App 据此调起浏览器')
  assert.ok(!view.rows.find(row => row.id === 'loomy-done').actions.some(action => action.label === '去官网领取'), '已签到不显示官网入口')
  const paused = view.rows.find(row => row.id === 'loomy-paused')
  assert.deepEqual(Array.from(paused.actions.filter(Boolean), action => action.label), ['移除账号'])
  assert.equal(paused.quick.filter(Boolean).length, 0)
  react.dispose()
})

test('Loomy 账号行：无权限领取（rejected）不给官网入口——风控/活动结束官网也领不了', () => {
  const react = reactHarness()
  const module = loadClient(react, { document: { hidden: false }, localStorage: { getItem: () => null, setItem() {} } })
  const businessDate = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
  const account = { id: 'loomy-rejected', name: '测试账号', uid: 'u-1', enabled: true, signedIn: true, source: 'sms', balance: 100, unit: '积分', windows: [], updatedAt: Date.now(), error: '' }
  const state = {
    managed: { loomy: { accounts: [account], enabled: true, registered: true } },
    checkin: { providers: { loomy: { date: businessDate, resetHour: 0, accounts: [
      { accountId: 'loomy-rejected', kind: 'failed', rejected: true, retryable: false },
    ] } } },
  }
  const view = module.providerById('loomy').accounts(state)
  const actions = view.rows[0].actions
  const checkin = view.rows[0].quick.find(action => action.label === '签到')
  assert.ok(checkin, '签到按钮仍在行内（跨日自动会再核）')
  assert.equal(checkin.disabled, true, '被拒后今天不再重试')
  assert.match(checkin.title, /拒绝领取/, '禁用原因必须写出来，不能只留一个灰按钮')
  assert.ok(!actions.some(action => action.label === '去官网领取'), 'rejected 不给官网入口')
  assert.ok(!view.rows[0].quick.some(action => action.label === '查询状态'), '被拒后核实也无意义，不给入口')
  react.dispose()
})

test('Loomy 刷新额度当场读回官网已领状态：旧验证、拒绝和待确认收敛，不以余额代替签到', async () => {
  const react = reactHarness(), module = loadClient(react, { document: { hidden: false } })
  const date = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
  const old = [
    { accountId: 'verify', kind: 'failed', actionRequired: true, retryable: true },
    { accountId: 'rejected', kind: 'failed', rejected: true },
    { accountId: 'pending', kind: 'pending' },
    { accountId: 'unverified', kind: 'failed', actionRequired: true, retryable: true },
  ]
  const confirmed = old.map((row, i) => i < 3 ? { accountId: row.accountId, kind: 'already-claimed' } : row)
  const rows = (balance) => old.map(({ accountId }) => ({ id: accountId, signedIn: true, enabled: true, balance, windows: [] }))
  const calls = [], oldGate = deferred(), gotLive = deferred()
  let reads = 0
  function ledger(accounts) {
    return { ok: true, value: { cursor: `cursor-${reads}`, entries: {
      'daily/checkin.status': { value: { enabled: true, providers: { loomy: { date, resetHour: 0, accounts } } } },
      // 全量回读还可带上一次旧的额度快照；不能覆盖刚拿到的实时额度。
      'loomy/managed.snapshot': { at: 1, value: { accounts: rows(100) } },
    } } }
  }
  const rpc = async (method, payload) => {
    calls.push({ method, payload })
    if (method === 'managed.snapshot') {
      if (!payload.snapshot) gotLive.resolve()
      return { ok: true, value: { accounts: rows(payload.snapshot ? 100 : 9999) } }
    }
    if (method === 'managed.models') return { ok: true, value: { models: [] } }
    if (method === 'settings.snapshot') {
      const n = ++reads
      if (n === 2) await oldGate.promise
      return ledger(n <= 2 ? old : confirmed)
    }
    return { ok: true, value: {} }
  }
  const store = module.createRouterStore(rpc, 'loomy')
  const view = () => module.providerById('loomy').accounts(store.getSnapshot())
  const tags = row => row.tags.filter(Array.isArray).map(([label]) => label).join(' ')
  try {
    await store.load('loomy')
    await store.readHostSnapshots()
    assert.match(tags(view().rows[0]), /需到官网领取/)
    assert.match(tags(view().rows[1]), /无权限领取/)
    const priorRead = store.readHostSnapshots() // 未完成的旧游标读不能覆盖官网新回执。
    const from = calls.length
    const updating = store.refreshQuota('loomy')
    await gotLive.promise
    assert.equal(store.getSnapshot().quotaRefresh.loomy.running, true)
    oldGate.resolve(); await priorRead
    assert.equal(await updating, true)
    const current = view()
    assert.match(current.notice, /桌面端官网钱包.*手机已显示的同一笔每日积分.*不重复相加/)
    assert.match(current.notice, /刷新额度只同步官网当天的已领回执，不会再次领取/)
    for (const row of current.rows.slice(0, 3)) {
      assert.match(tags(row), /已签到/)
      assert.doesNotMatch(tags(row), /需到官网领取|无权限领取|待确认|未核实/)
      assert.ok(!row.quick.filter(Boolean).some(action => action.label === '签到' || action.label === '重试签到'))
      assert.ok(!row.actions.filter(Boolean).some(action => action.label === '去官网领取'))
    }
    assert.match(tags(current.rows[3]), /需到官网领取/)
    assert.doesNotMatch(tags(current.rows[3]), /已签到/, '余额同样增长却没有本账号回执时不补签')
    assert.ok(store.getSnapshot().managed.loomy.accounts.every(row => row.balance === 9999), '本地签到回读不撤销实时额度')
    assert.deepEqual(calls.slice(from).map(call => call.method), ['managed.snapshot', 'settings.snapshot'], '只取一次官网 summary 后读本地快照，不重放领取或强制补采')
    assert.equal(calls.at(-1).payload.cursor, null, '读回必须是新一轮全量快照')
  } finally { oldGate.resolve(); store.dispose(); react.dispose() }
})
