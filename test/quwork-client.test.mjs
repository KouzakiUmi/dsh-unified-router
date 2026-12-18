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
    URL, AbortController, AbortSignal,
    localStorage: { getItem: () => null, setItem: (_key, value) => cache.push(value) },
    setTimeout: (_fn, ms) => timers.push(ms), clearTimeout() {},
    window: { __ModuleLoader__: { load(spec) { client = spec.factory(() => react) } } },
  })
  const snapshot = { provider: 'quwork', enabled: false, registered: false, accounts: options.accounts ?? [],
    authMethods: ['local', 'browser', 'credential', 'sms'], loginUrl: 'https://example.invalid/untrusted' }
  const rpc = async (method, payload, signal) => {
    calls.push({ method, payload, signal })
    if (method === 'managed.snapshot') return ok(snapshot)
    if (method === 'managed.models') return ok({ models: [], source: 'fallback' })
    if (method === 'managed.refreshModels') return ok({ models: [], source: 'remote' })
    if (method === 'managed.checkin') return ok({ outcome: 'ineligible', actionRequired: true })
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
    act(method, arg) { if (method === 'toggleSmsForm') ui.smsOpen = arg; else return store[method](arg) },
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
  return { store, provider, client, panel, render, open, ui, timers, calls, cache }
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

test('QuWork 独立账号卡只提供短信入口，链接固定，同意默认关闭，未确认或无效输入不发起请求', async t => {
  const { client, store, panel, open, render, calls } = await fixture(t)
  assert.ok(client.PROVIDER_GROUPS.find(group => group.id === 'agent').providers.some(provider => provider.id === 'quwork' && provider.title === 'QuWork'))
  assert.doesNotMatch(content(panel()), /浏览器登录|粘贴凭据|本机登录|密码|打开登录页/)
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
