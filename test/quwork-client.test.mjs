import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  .replace("return { name: 'dsh-unified-router',", "return { providerById, PROVIDER_GROUPS, AccountsPanel, ModelsPanel, quotaPillData, settingsChannelForRoute, name: 'dsh-unified-router',")
const flatten = node => node && typeof node === 'object' ? [node, ...node.children.flatMap(flatten)] : []
const content = tree => flatten(tree).flatMap(node => node.children.filter(child => typeof child === 'string')).join(' ')
const byText = (tree, label) => flatten(tree).find(node => node.children.includes(label))
const byType = (tree, type) => flatten(tree).find(node => node.props.type === type)
const input = { phone: '13800000000', code: '06781234', agreed: true }
const account = { id: 'quwork-one', name: '测试账号', source: 'sms', enabled: true, signedIn: true, balance: 40, unit: '积分', windows: [] }
const ok = value => ({ ok: true, value })

// 用客户端实际打包产物与模拟的宿主 RPC，两个非受控输入框只由 ref 持有。
async function fixture(t, options = {}) {
  const hooks = [], calls = [], timers = [], cache = []
  let cursor = 0, client
  const scheduled = new Map()
  let seq = 0
  const react = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useRef(value) { return hooks[cursor++] ??= { current: value } },
    useState(value) {
      const state = hooks[cursor++] ??= { value }
      return [state.value, next => { state.value = next }]
    },
  }
  vm.runInNewContext(source, {
    URL, AbortController, AbortSignal, crypto: globalThis.crypto,
    localStorage: { getItem: () => null, setItem: (_key, value) => cache.push(value) },
    setTimeout: options.runTimers
      ? (fn, ms) => { const id = ++seq; scheduled.set(id, { fn, ms }); return id }
      : (_fn, ms) => timers.push(ms),
    clearTimeout: options.runTimers ? id => scheduled.delete(id) : () => {},
    window: { __ModuleLoader__: { load(spec) { client = spec.factory(() => react) } } },
  })
  const snapshot = { provider: 'quwork', enabled: false, registered: false, accounts: options.accounts ?? [],
    authMethods: ['local', 'browser', 'credential', 'sms'], loginUrl: 'https://example.invalid/untrusted' }
  const rpc = async (method, payload, signal) => {
    calls.push({ method, payload, signal })
    if (method === 'managed.snapshot') {
      // 即时登录轮询（localOnly）只带当前登录指引，不能污染账号快照。
      if (payload.localOnly === true) return ok({ provider: 'quwork', ...(options.relayUrl ? { loginUrl: options.relayUrl } : {}) })
      return ok(snapshot)
    }
    if (method === 'managed.models') return ok({ models: [], source: 'fallback' })
    if (method === 'managed.refreshModels') return ok({ models: [], source: 'remote' })
    if (method === 'managed.checkin') return ok({ outcome: 'ineligible', actionRequired: true })
    if (method === 'managed.relayFrame') return ok(options.frame ?? { image: '', url: '', width: 0, height: 0 })
    if (method === 'managed.relayInput') return ok({ ok: true })
    if (method === 'managed.login') {
      if (options.login) return options.login(signal)
      snapshot.accounts = [account]
      return ok({ ...account, enabled: false, registered: false })
    }
    return ok({})
  }
  const store = client.createRouterStore(rpc, 'quwork')
  t.after(() => store.dispose())
  await store.load('quwork')
  const provider = client.providerById('quwork')
  const ui = {
    providerId: 'quwork', page: 0, query: '', more: {}, loading: false, smsOpen: '', isPending: () => false,
    act(method, ...args) { if (method === 'toggleSmsForm') ui.smsOpen = args[0]; else return store[method](...args) },
    invoke: (method, ...args) => store[method](...args),
  }
  const panel = () => client.AccountsPanel(provider.accounts(store.getSnapshot()), ui)
  const render = () => {
    const form = flatten(panel()).find(node => node.type?.name === 'WebsiteSmsLoginForm')
    if (!form) return null
    cursor = 0
    const tree = form.type(form.props)
    for (const node of flatten(tree)) if (node.props.ref) node.props.ref.current ??= { value: '' }
    return tree
  }
  const open = () => {
    byText(panel(), '短信登录').props.onClick()
    return render()
  }
  const tick = async ms => {
    const due = [...scheduled.entries()].filter(([, job]) => job.ms === ms)
    for (const [id, job] of due) { scheduled.delete(id); await job.fn() }
  }
  return { store, provider, client, panel, render, open, ui, timers, calls, cache, tick }
}

const submit = tree => tree.props.onSubmit({ preventDefault() {} })
const agree = tree => byType(tree, 'checkbox').props.onChange({ target: { checked: true } })
const fill = tree => {
  const phone = byType(tree, 'tel').props.ref.current
  const code = byType(tree, 'password').props.ref.current
  phone.value = input.phone
  code.value = input.code
  return { phone, code }
}

test('QuWork 账号卡提供转接与短信两个入口，短信链接固定，同意默认关闭，未确认或无效输入不发起请求', async t => {
  const { client, store, panel, open, render, calls } = await fixture(t)
  assert.equal(client.PROVIDER_GROUPS.find(group => group.id === 'agent').providers.at(-1).title, 'QuWork')
  assert.match(content(panel()), /浏览器登录/)
  assert.doesNotMatch(content(panel()), /粘贴凭据|本机登录|密码|打开登录页/)
  const form = open()
  assert.match(content(form), /非官方.*本人.*platform\.quwork\.cn.*标识.*自动创建账号/)
  assert.match(content(form), /自动签到.*「渠道」/)
  assert.match(content(form), /人机验证.*只在 UR 提交一次.*保存登录状态/)
  const links = flatten(form).filter(node => node.type === 'a')
  assert.deepEqual(links.map(link => link.props.href), ['https://quwork.cn/chat/login', 'https://quwork.cn/terms', 'https://quwork.cn/privacy'])
  assert.ok(links.every(link => link.props.target === '_blank' && link.props.rel === 'noopener noreferrer'))
  assert.equal(byText(form, '打开 QuWork Chat 登录页').type, 'a')
  assert.equal(byType(form, 'checkbox').props.checked, false)
  assert.equal(byType(form, 'submit').props.disabled, true)
  const { phone, code } = fill(form)
  await submit(form)
  assert.match(content(render()), /请先阅读并勾选/)
  agree(form)
  phone.value = '1234'
  await submit(render())
  assert.match(content(render()), /请输入正确的 11 位手机号/)
  phone.value = input.phone
  code.value = '123456789'
  await submit(render())
  assert.match(content(render()), /请输入 4 至 8 位数字/)
  for (const bad of [{ phone: input.phone }, { ...input, phone: '12000000000' }, { ...input, agreed: 1 }, { ...input, code: '123' }, { ...input, code: 4567 }]) {
    assert.equal(await store.quworkSmsLogin(bad), false)
  }
  assert.equal(calls.some(call => call.method === 'managed.login'), false)
  byText(render(), '取消').props.onClick()
  assert.equal(render(), null)
  assert.equal(phone.value + code.value, '')
  assert.equal(byType(open(), 'checkbox').props.checked, false)
})

test('QuWork 用户确认后仅提交一次，不发短信、不轮询链接、不保存表单内容，成功即清空收起', async t => {
  const { store, open, render, timers, calls, cache } = await fixture(t)
  const form = open()
  const { phone, code } = fill(form)
  agree(form)
  timers.length = 0
  const confirmed = render()
  await Promise.all([submit(confirmed), submit(confirmed)])
  const payloads = calls.filter(call => call.method === 'managed.login').map(call => call.payload)
  assert.deepEqual(JSON.parse(JSON.stringify(payloads)), [{ provider: 'quwork', sms: input }])
  assert.equal(timers.includes(250), false)
  assert.equal(phone.value + code.value, '')
  assert.equal(render(), null)
  assert.equal(store.getSnapshot().managed.quwork.accounts[0].source, 'sms')
  assert.doesNotMatch(JSON.stringify([store.getSnapshot(), cache]), /13800000000|06781234/)
})

test('QuWork 失败显示宿主安全原因，过滤额外字段并清空验证码', async t => {
  const message = '短信登录未完成，QuWork 未签发模型授权。请在官网确认账号权益。'
  const { store, open, render, calls } = await fixture(t, { login: () => ({ ok: false, error: { message } }) })
  const form = open()
  const { code } = fill(form)
  agree(form)
  await submit(render())
  assert.equal(store.getSnapshot().notice, message)
  assert.equal(code.value, '')
  assert.ok(render())
  await store.quworkSmsLogin({ ...input, code: '0001', challengeId: 'unused', password: 'unused' })
  const sms = calls.filter(call => call.method === 'managed.login').at(-1).payload.sms
  assert.deepEqual(JSON.parse(JSON.stringify(sms)), { ...input, code: '0001' })
})

test('QuWork 验证中取消会中止请求并丢弃迟到的登录结果', async t => {
  let finish
  const { store, open, render, calls } = await fixture(t, { login: () => new Promise(resolve => { finish = resolve }) })
  const form = open()
  const { phone, code } = fill(form)
  agree(form)
  const pending = submit(render())
  const call = calls.find(item => item.method === 'managed.login')
  assert.equal(byType(render(), 'submit').props.disabled, true)
  byText(render(), '取消').props.onClick()
  assert.ok(call.signal.aborted)
  finish(ok(account))
  await pending
  assert.equal(phone.value + code.value, '')
  assert.equal(store.getSnapshot().notice, '请求已取消。')
  assert.equal(store.getSnapshot().managed.quwork.accounts.length, 0)
})

test('QuWork 浏览器登录走内嵌画面：非阻塞发起、轮询出画面、输入按当前渠道转发、取消即中止', async t => {
  let finish, loginSignal
  const frame = { image: 'data:image/jpeg;base64,QUJD', url: 'https://quwork.cn/', width: 390, height: 844 }
  const { store, panel, calls, tick } = await fixture(t, {
    frame, relayUrl: 'http://127.0.0.1:30303/',
    runTimers: true,
    login: signal => new Promise(resolve => { loginSignal = signal; finish = resolve }),
  })
  const pending = store.quworkLogin()
  // 转接登录不锁整页：发起后其它操作域仍可写。
  assert.equal(store.isPending('login:quwork'), true)
  assert.equal(store.getSnapshot().loading, false)
  assert.ok(byText(panel(), '取消登录'), '首帧前可取消')
  await tick(250)
  assert.ok(byText(panel(), '打开登录页'), '保留本机全屏入口')
  assert.ok(byText(panel(), '取消授权'))
  // 首帧轮询（800ms）把画面发布到 state.relay。
  await tick(800)
  const tree = panel()
  assert.ok(!byText(tree, '取消授权') && byText(tree, '取消登录'), '画面出现后只保留一个取消按钮')
  const img = flatten(tree).find(node => node.props.className === 'eac-relay-frame')
  assert.ok(img, '账号分区应出现转接画面')
  // 必须是 canvas：img 在 Android 上会被图片手势接管，点击与拖动会被吞掉。
  assert.equal(img.type, 'canvas')
  assert.equal(img.props.width, frame.width)
  assert.equal(img.props.height, frame.height)
  // 短按的按下和松开构成一次点击，不能再补发第二次。
  img.props.onPointerDown({ currentTarget: { setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) }, clientX: 100, clientY: 200, pointerId: 1 })
  img.props.onPointerUp({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) }, clientX: 100, clientY: 200, pointerId: 1 })
  img.props.onClick({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) }, clientX: 100, clientY: 200 })
  await new Promise(resolve => setImmediate(resolve))
  const sent = calls.filter(call => call.method === 'managed.relayInput')
  assert.deepEqual(sent.map(call => call.payload.type), ['mousePressed', 'mouseReleased'])
  assert.equal(sent[0].payload.provider, 'quwork')
  assert.equal(sent[0].payload.relaySession, calls.find(c => c.method === 'managed.login').payload.relaySession)
  assert.equal(sent[0].payload.relaySession, calls.find(c => c.method === 'managed.relayFrame').payload.relaySession)
  assert.equal(sent[0].payload.type, 'mousePressed')
  // 拖动（按下 + 移动 + 抬起）不再补 click，避免落点误触。
  const before = calls.filter(call => call.method === 'managed.relayInput' && call.payload.type === 'click').length
  img.props.onPointerDown({ currentTarget: { setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) }, clientX: 50, clientY: 100, pointerId: 2 })
  img.props.onPointerMove({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) }, clientX: 120, clientY: 300, pointerId: 2 })
  // 帧轮询会跨拖动重渲染；新树必须继承“已拖动”状态，不能补 click。
  const nextFrame = flatten(panel()).find(node => node.props.className === 'eac-relay-frame')
  nextFrame.props.onPointerUp({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) }, clientX: 120, clientY: 300, pointerId: 2 })
  nextFrame.props.onClick({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) }, clientX: 120, clientY: 300 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.filter(call => call.method === 'managed.relayInput' && call.payload.type === 'click').length, before,
    '拖动结束时不能再补一次 click')
  // 取消：中止登录请求，画面清空。
  store.quworkCancelLogin()
  assert.ok(loginSignal.aborted)
  finish(ok({ ...account, source: 'browser' }))
  await pending
  assert.equal(store.getSnapshot().relay ?? null, null)
})

test('QuWork 目录按登录、停用、网络失败和已确认空目录分别提示，支持刷新，签到需微信确认时给出指引', async t => {
  const { store, ui, provider, client } = await fixture(t, { accounts: [account] })
  const models = () => client.ModelsPanel(provider.models(store.getSnapshot()), ui)
  const explain = accounts => provider.models({ managed: { quwork: { accounts, ready: true } } }).groups[0].emptyText
  assert.match(explain([]), /添加 QuWork 账号/)
  assert.match(explain([{ ...account, enabled: false }]), /已停用/)
  assert.match(explain([{ ...account, signedIn: false }]), /重新登录/)
  assert.match(content(models()), /未能读取 QuWork 模型目录/)
  assert.doesNotMatch(content(models()), /内置目录/)
  await byText(models(), '刷新目录').props.onClick()
  assert.match(content(models()), /没有可用的 QuWork 模型/)
  assert.match(store.getSnapshot().notice, /没有可用的 QuWork 模型/)
  await store.quworkCheckin(account.id)
  assert.match(store.getSnapshot().notice, /微信确认/)
  const date = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const checkin = { providers: { quwork: { date, resetHour: 0, accounts: [{ accountId: account.id, kind: 'ineligible', actionRequired: true }] } } }
  const row = provider.accounts({ ...store.getSnapshot(), checkin }).rows[0]
  assert.match(row.note, /微信确认/)
  assert.equal(row.actions.find(action => action?.href)?.href, 'https://quwork.cn/')
})

test('QuWork 设置与药丸只加账号总额，明细允许重叠和同额，不反推永久积分', async t => {
  const windows = [
    { name: '永久积分', balance: 40 }, { name: '限时积分', balance: 10 }, { name: '订阅积分', balance: 30, limit: 60 },
  ]
  const accounts = [{ ...account, windows }, { ...account, id: 'quwork-two', balance: 25 }, { ...account, id: 'quwork-off', enabled: false }]
  const { store, client, provider } = await fixture(t, { accounts })
  const view = provider.accounts(store.getSnapshot())
  assert.equal(view.poolSummary, '总计 65 积分')
  assert.equal(view.rows[0].groups[0].items.length, 3)
  const channel = client.settingsChannelForRoute('unified-router-quwork')
  assert.equal(channel, 'quwork')
  assert.equal(client.settingsChannelForRoute('quwork'), undefined)
  const pill = rows => client.quotaPillData(channel, 'managed', { entries: [{ value: { accounts: rows } }] })
  const { summary, rows, pool } = pill(accounts)
  assert.equal(pool.total, 65)
  assert.equal(pool.permanent, 0)
  assert.equal(pool.hasPackages, false)
  assert.equal(summary, '65 积分')
  assert.equal(rows[0].details.length, 3)
  const missing = pill([{ ...account, windows, balance: null }])
  assert.equal(missing.pool.known, false)
  assert.equal(missing.rows[0].amount, null)
  assert.equal(missing.summary, '')
})

test('QuWork 目录允许输出高于默认预算时，模型行标出「目录输出」（能力声明，不按渠道名分支）', async t => {
  const { provider } = await fixture(t, { accounts: [account] })
  // deepseek-flash：目录 384K、默认预算按上下文收口为 128K；qwen4-max：两者一致不标注。
  const model = (id, output, defaultMaxOutputLength) => ({
    id, name: id, enabled: true, context: 1_000_000, output,
    contextWindow: 1_000_000, defaultContextWindow: 1_000_000,
    maxOutputLength: defaultMaxOutputLength, defaultMaxOutputLength,
    efforts: [], thinkingLevels: [], params: {}, attachment: true, vision: true, defaultVision: true,
  })
  const view = provider.models({ managed: { quwork: { ready: true, accounts: [account], modelSource: 'remote',
    models: [model('deepseek-flash', 384_000, 131_072), model('qwen4-max', 128_000, 128_000)] } } })
  const rows = view.groups[0].rows
  assert.match(rows[0].defaults, /目录输出 384K/)
  assert.doesNotMatch(rows[1].defaults, /目录输出/)
})
