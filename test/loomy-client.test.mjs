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

test('签到安全验证结果在客户端提示到官网领取', async () => {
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
    assert.equal(store.getSnapshot().notice, '每日积分需要到官网完成安全验证后领取。')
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

test('Loomy 账号行显示路由结论与实际服务模型', () => {
  const react = reactHarness()
  const module = loadClient(react, { document: { hidden: false }, localStorage: { getItem: () => null, setItem() {} } })
  const account = {
    id: 'loomy-1', name: '测试账号', uid: 'u-1', enabled: true, signedIn: true, source: 'sms',
    balance: 100, unit: '积分', windows: [], updatedAt: Date.now(), error: '',
    routeObservation: { status: 'restricted', checkedAt: Date.now(), servedModel: 'spark-x2.6-low' },
  }
  const view = module.providerById('loomy').accounts({ managed: { loomy: { accounts: [account], enabled: true, registered: true } } })
  // 结论留在标签里；实际服务的模型名进副行，不和右侧额度数字抢位置。
  assert.ok(view.rows[0].tags.some(tag => Array.isArray(tag) && tag[0] === '上游改路由或限制调用'))
  assert.match(view.rows[0].note, /spark-x2\.6-low/)
  react.dispose()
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
  const accounts = [{ ...base, id: 'loomy-gt4' }, { ...base, id: 'loomy-done' }]
  const state = {
    managed: { loomy: { accounts, enabled: true, registered: true } },
    checkin: { providers: { loomy: { date: businessDate, resetHour: 0, accounts: [
      { accountId: 'loomy-gt4', kind: 'failed', actionRequired: true, retryable: true },
      { accountId: 'loomy-done', kind: 'claimed', credit: 5000, retryable: false },
    ] } } },
  }
  const view = module.providerById('loomy').accounts(state)
  const help = view.rows.find(row => row.id === 'loomy-gt4').actions.find(action => action.label === '去官网领取')
  assert.ok(help, '需人机验证的账号应给出官网领取入口')
  assert.equal(help.href, 'https://loomy.xunfei.cn/', 'href 由渠道能力声明，App 据此调起浏览器')
  assert.ok(!view.rows.find(row => row.id === 'loomy-done').actions.some(action => action.label === '去官网领取'), '已签到不显示官网入口')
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
