// Loomy 短信登录客户端回归：官方验证页链接、手机号/验证码两步表单与 sms 账号来源。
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

function loadClient(react, globals) {
  let module
  vm.runInNewContext(source, {
    URL, AbortController, AbortSignal, navigator: {},
    ...globals,
    window: { __ModuleLoader__: { load(spec) { module = spec.factory(() => react) } } },
  }, { filename: 'client.js' })
  return module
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
  const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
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
    assert.equal(store.getSnapshot().pending?.['login:loomy'], undefined)
    assert.equal(store.getSnapshot().managed.loomy.loginUrl, '')
    assert.ok(calls.some(call => call.method === 'managed.snapshot' && call.payload.localOnly === true))
    assert.doesNotMatch(cacheWrites.join(' '), /pageToken|sms-verification/)
    login.resolve({ ok: true, value: { provider: 'loomy', signedIn: false, challengeId: 'challenge-public', expiresAt: Date.now() + 300_000, resendAfter: Date.now() + 60_000, maskedPhone: '138****0000' } })
    assert.equal((await pending).challengeId, 'challenge-public')
    assert.equal(store.getSnapshot().login, null)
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
