// 账号行与设置页骨架的交互回归（2026-12-07 UX 整改）：
// 高频动作在行内、禁用原因看得见、危险动作分层、排序不必逐行展开、全局设置不挡工作区。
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

function loadClient(react, globals = {}) {
  let module
  const context = {
    URL, AbortController, AbortSignal, navigator: {}, console,
    localStorage: { getItem: () => null, setItem() {} }, sessionStorage: { getItem: () => null, setItem() {} },
    ...globals,
    window: { __ModuleLoader__: { load(spec) { module = spec.factory(() => react) } } },
  }
  const exposed = source.replace("return { name: 'dsh-unified-router',",
    'globalThis.__providerById = providerById; globalThis.__accountsPanel = AccountsPanel; return { name: \'dsh-unified-router\',')
  vm.runInNewContext(exposed, context, { filename: 'client.js' })
  return { ...module, providerById: context.__providerById, AccountsPanel: context.__accountsPanel }
}

function treeNodes(tree) {
  return !tree || typeof tree !== 'object' ? [] : [tree, ...(tree.children || []).flatMap(treeNodes)]
}
const textOf = node => treeNodes(node).flatMap(item => item.children || []).filter(child => typeof child === 'string').join('')
const buttonsOf = tree => treeNodes(tree).filter(node => node.type === 'button')

const businessDate = () => new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
const account = (id, extra = {}) => ({
  id, name: id, uid: `u-${id}`, enabled: true, signedIn: true, source: 'sms', balance: 100, unit: '积分', windows: [],
  updatedAt: Date.now(), error: '', modelRateLimits: {}, ...extra,
})
const makeUi = (overrides = {}) => ({
  providerId: 'codearts', loading: false, disabled: false, isPending: () => false, act: () => {}, invoke() {},
  accountDisplayOrder: {}, more: {}, reorder: false, setReorder() {}, ...overrides,
})
const managedState = (rows, checkinRows = []) => ({
  managed: { codearts: { accounts: rows, enabled: true, registered: true } },
  checkin: { enabled: true, providers: { codearts: { date: businessDate(), resetHour: 0, accounts: checkinRows } } },
})
const rowOf = (tree, name) => treeNodes(tree).find(node => node.props?.className === 'eac-row-item' && treeNodes(node).some(child => child.props?.className === 'eac-row-name' && child.children[0] === name))

test('签到在行内：不必展开「管理」；已签到不再出现按钮；结果未确认时换成只读核实', () => {
  const react = reactHarness()
  const module = loadClient(react)
  const state = managedState(
    [account('待签'), account('已签'), account('未确认'), account('被拒')],
    [
      { accountId: '已签', kind: 'claimed', credit: 5000, retryable: false },
      { accountId: '未确认', kind: 'pending', pendingReason: 'no-response', retryable: false },
      { accountId: '被拒', kind: 'failed', rejected: true, retryable: false },
    ])
  const tree = module.AccountsPanel(module.providerById('codearts').accounts(state), makeUi())
  const controls = name => treeNodes(rowOf(tree, name)).find(node => node.props?.className === 'eac-row-controls')
  const labels = name => buttonsOf(controls(name)).map(button => button.children[0])

  // 行内快捷：待签账号直接给「签到」，不用先点「管理」。
  assert.ok(labels('待签').includes('签到'))
  assert.ok(labels('待签').includes('管理'))
  // 已签到：状态在标签里，按钮不再出现（不留一个永远点不动的灰按钮）。
  assert.ok(!labels('已签').includes('签到'))
  assert.ok(!labels('已签').includes('重试签到'))
  // 结果未确认：签到禁用并写明原因，行内给只读核实入口。
  const pending = labels('未确认')
  assert.ok(pending.includes('查询状态'))
  const pendingCheckin = buttonsOf(controls('未确认')).find(button => button.children[0] === '签到')
  assert.equal(pendingCheckin.props.disabled, true)
  assert.match(textOf(controls('未确认')), /不会重复提交/, '禁用原因必须印在按钮旁，不能只写 title')
  // 被上游拒绝：说明原因，不给核实入口（核实也无意义）。
  assert.ok(!labels('被拒').includes('查询状态'))
  assert.match(textOf(controls('被拒')), /上游拒绝领取/)
  react.dispose()
})

test('确定失败且宿主允许重试：按钮直接叫「重试签到」；危险动作与维护动作分层', () => {
  const react = reactHarness()
  const module = loadClient(react)
  const state = managedState([account('失败号')], [{ accountId: '失败号', kind: 'failed', retryable: true }])
  const row = rowOf(module.AccountsPanel(module.providerById('codearts').accounts(state), makeUi({ more: { 'codearts:account:失败号': true } })), '失败号')
  const quick = buttonsOf(row).find(button => button.children[0] === '重试签到')
  assert.ok(quick, '可重试的失败直接叫「重试签到」')
  assert.notEqual(quick.props.disabled, true, '宿主允许重试时按钮可点')
  // 危险动作独占一行：与维护动作、排序不再同权重混排。
  const danger = treeNodes(row).find(node => node.props?.className === 'eac-row-danger')
  assert.ok(danger, '移除账号在独立的危险区')
  assert.deepEqual(buttonsOf(danger).map(button => button.children[0]), ['移除账号'])
  const maintenance = treeNodes(row).filter(node => node.props?.className === 'eac-row-links' && !node.props.role)
  assert.ok(maintenance.every(group => !buttonsOf(group).some(button => button.children[0] === '移除账号')))
  react.dispose()
})

test('可核实 pending 标记 retryable：行内可点「重试签到」，不可核实的 pending 仍禁用并说明原因', () => {
  const react = reactHarness()
  const module = loadClient(react)
  const calls = []
  const state = managedState(
    [account('可核实'), account('不可核实'), account('被拒')],
    [
      { accountId: '可核实', kind: 'pending', pendingReason: 'response-unconfirmed', retryable: true },
      { accountId: '不可核实', kind: 'pending', pendingReason: 'no-response', retryable: false },
      { accountId: '被拒', kind: 'failed', rejected: true, retryable: true },
    ])
  const tree = module.AccountsPanel(module.providerById('codearts').accounts(state), makeUi({ act: (...args) => calls.push(args) }))
  const controls = name => treeNodes(rowOf(tree, name)).find(node => node.props?.className === 'eac-row-controls')
  const labels = name => buttonsOf(controls(name)).map(button => button.children[0])

  // pending 且宿主标记 retryable：按钮可点、文案叫「重试签到」，点击直接下发该账号签到。
  const retry = buttonsOf(controls('可核实')).find(button => button.children[0] === '重试签到')
  assert.ok(retry, '可核实 pending 行内显示「重试签到」')
  assert.notEqual(retry.props.disabled, true, '宿主标记 retryable 的 pending 按钮必须可点')
  retry.props.onClick()
  assert.deepEqual(calls, [['codeartsCheckin', '可核实']])

  // pending 不可核实：仍禁用并保留现有原因，同时保留只读核实入口。
  const locked = buttonsOf(controls('不可核实')).find(button => button.children[0] === '签到')
  assert.ok(locked, '不可核实的 pending 仍显示「签到」')
  assert.equal(locked.props.disabled, true)
  assert.equal(locked.props.title, '今日提交结果未确认：用「查询状态」核实，不会重复提交。')
  assert.ok(labels('不可核实').includes('查询状态'))
  assert.match(textOf(controls('不可核实')), /今日提交结果未确认/)

  // 被上游拒绝：即使宿主带 retryable 也保持禁用与原原因，不给核实入口。
  const rejected = buttonsOf(controls('被拒')).find(button => button.children[0] === '签到')
  assert.ok(rejected, '被拒账号仍显示禁用的「签到」')
  assert.equal(rejected.props.disabled, true)
  assert.equal(rejected.props.title, '上游拒绝领取：重试无益，等下一个周期。')
  assert.ok(!labels('被拒').includes('重试签到'))
  assert.ok(!labels('被拒').includes('查询状态'))
  react.dispose()
})

test('调整顺序模式：一次点击把末位账号置顶，不必逐行展开', () => {
  const react = reactHarness()
  const module = loadClient(react)
  const state = managedState([account('甲'), account('乙'), account('丙')])
  const view = module.providerById('codearts').accounts(state)
  const orders = []
  const ui = makeUi({ reorder: true, setAccountDisplayOrder: (provider, ids) => orders.push([provider, ids]) })
  const tree = module.AccountsPanel(view, ui)
  const toggle = buttonsOf(tree).find(button => button.props['aria-label'] === '完成排序')
  assert.equal(toggle.props['aria-pressed'], true, '开启后按钮变成「完成排序」并保持按下态')
  const last = rowOf(tree, '丙')
  const top = buttonsOf(last).find(button => button.children[0] === '置顶')
  assert.ok(top, '排序模式下每行直接给置顶 / 上移 / 下移')
  assert.equal(top.props['aria-label'], '置顶第 3 个账号：丙')
  top.props.onClick()
  assert.deepEqual(orders, [['codearts', ['丙', '甲', '乙']]])
  // 第一行的置顶 / 上移不可点。
  const first = rowOf(tree, '甲')
  assert.equal(buttonsOf(first).find(button => button.children[0] === '置顶').props.disabled, true)
  assert.equal(buttonsOf(first).find(button => button.children[0] === '上移').props.disabled, true)
  // 排序模式给出可见说明：只影响显示顺序。
  assert.match(textOf(tree), /只改变这里的排列，不影响自动选号/)
  // 默认关闭时不占行内位置。
  const plain = module.AccountsPanel(view, makeUi())
  assert.ok(!buttonsOf(rowOf(plain, '丙')).some(button => button.children[0] === '置顶'))
  react.dispose()
})

test('禁用原因印在按钮旁：智能选号模式下「优先使用」不生效要看得见', () => {
  const react = reactHarness()
  const module = loadClient(react)
  const view = module.providerById('raccoon').accounts({
    accounts: [account('r1', { provider: 'raccoon', nickname: 'r1', plan: 'free' })],
    balances: [], statuses: {}, loading: false, loadFailed: false, provider: 'raccoon',
    automation: { config: { routingMode: 'free' }, tasks: { raccoon: { capabilities: { claimRewards: false, completeTasks: false } } } },
  })
  const tree = module.AccountsPanel(view, makeUi({ providerId: 'raccoon', more: { 'raccoon:account:r1': true } }))
  const row = rowOf(tree, 'r1')
  const prioritize = buttonsOf(row).find(button => button.children[0] === '优先使用')
  assert.equal(prioritize.props.disabled, true)
  const note = treeNodes(row).find(node => node.props?.className === 'eac-action-note' && /智能选号模式/.test(textOf(node)))
  assert.ok(note, '原因必须可见；触屏没有悬停，title 等于不存在')
  react.dispose()
})

test('账号池「全部领取」禁用时区分没有启用账号与今日动作已处理', () => {
  const react = reactHarness(), module = loadClient(react)
  const base = {
    balances: [], statuses: {}, loading: false, loadFailed: false, provider: 'qodercn',
    automation: { config: { routingMode: 'manual' } },
  }
  for (const [rows, checkin, reason] of [
    [[account('r1', { provider: 'qodercn', nickname: 'r1', enabled: false })], undefined, /没有启用的账号/],
    [[account('r1', { provider: 'qodercn', nickname: 'r1' })], { enabled: true, providers: { qodercn: { date: businessDate(), resetHour: 0,
      accounts: [{ accountId: 'r1', kind: 'claimed', retryable: false }] } } }, /今日动作均已处理/],
  ]) {
    const view = module.providerById('qodercn').accounts({ ...base, accounts: rows, checkin })
    const tree = module.AccountsPanel(view, makeUi({ providerId: 'qodercn' }))
    const claim = buttonsOf(tree).find(button => button.children[0] === '全部领取')
    assert.equal(claim.props.disabled, true)
    assert.ok(treeNodes(tree).some(node => node.props?.className === 'eac-action-note' && reason.test(textOf(node))), '禁用原因必须可见')
  }
  react.dispose()
})

test('骨架：页头与分区 tab 一起吸顶，全局设置迁出渠道页，页头只留一个刷新', async () => {
  const react = reactHarness()
  let module
  const host = {
    call: async method => method === 'settings.snapshot'
      ? { ok: true, value: { cursor: 'c1', entries: {} } }
      : { ok: true, value: {} },
  }
  const context = {
    URL, AbortController, AbortSignal, navigator: {}, console,
    localStorage: { getItem: () => null, setItem() {} }, sessionStorage: { getItem: () => null, setItem() {} },
    setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, clearTimeout() {},
    document: { hidden: false, addEventListener() {}, removeEventListener() {}, querySelector: () => null, getElementById: () => null },
    window: { __ModuleLoader__: { load(spec) { module = spec.factory(() => react) } } },
  }
  vm.runInNewContext(source, context, { filename: 'client.js' })
  const registrations = []
  module.apply({
    slots: { inject(_slot, run) { run() }, register(spec, component) { registrations.push({ spec, component }) } },
    connection: { rpc: { call(_p, _s, req) { return host.call(req.method, req.payload) } } },
    effect() {},
  })
  const Settings = registrations.find(row => row.spec.id === 'unified-router').component
  let tree
  for (let i = 0; i < 3; i++) { react.begin(); tree = Settings({ ctx: {} }); react.flush(); await tick() }
  const top = tree.children.map(child => child.props?.className)
  // 同一设置页内用顶层 Tab 切换渠道与扩展功能；默认仍是渠道网格与工作区。
  assert.deepEqual(top, ['eac-settings-nav', 'eac-settings-view', 'eac-settings-view'])
  const view = tree.children[1]
  assert.equal(tree.children[2].props.hidden, true, '未激活的扩展功能面板保留占位但隐藏')
  const channelChildren = () => {
    const children = tree.children[1].children
    return children[0].type === 'fragment' ? children[0].children : children
  }
  assert.deepEqual(channelChildren().map(child => child.props?.className), ['eac-provider-groups', 'eac-workspace'])
  const workspace = channelChildren()[1]
  assert.equal(workspace.children[0].props.className, 'eac-workspace-head')
  const head = workspace.children[0]
  assert.ok(head.children.some(node => node.props?.className === 'eac-header'))
  assert.ok(head.children.some(node => node.props?.className === 'eac-panels'))
  const headerButtons = () => buttonsOf(channelChildren()[1].children[0].children.find(node => node.props?.className === 'eac-header'))
    .map(button => button.children[0])
  // 模型分区由分区内的「刷新目录」负责，页头不再重复放一个刷新。
  assert.deepEqual(headerButtons(), ['切换渠道'])
  treeNodes(tree).find(node => node.props?.id === 'eac-tab-accounts').props.onClick()
  react.begin(); tree = Settings({ ctx: {} }); react.flush(); await tick()
  assert.deepEqual(headerButtons(), ['切换渠道', '刷新渠道'])
  // 账号分区的刷新额度与页头的刷新渠道不是同一个东西，名字必须不同。
  assert.ok(!headerButtons().includes('刷新额度'))
  const styles = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')
  assert.match(styles, /\.eac-workspace-head\{[^}]*position:sticky/, '页头吸顶')
  // 吸顶页头必须用不透明底色：--eac-subtle 只是 4% 色调，拿它当底色会让整行内容从页头后面透出来
  // （2026-12-07 实机截图：标题、按钮、分区 tab 全压在展开区内容上）。
  const headRule = styles.match(/\.eac-workspace-head\{([^}]*)\}/)?.[1] ?? ''
  assert.match(headRule, /background:var\(--eac-surface\)/, '吸顶页头必须不透明')
  assert.doesNotMatch(headRule, /background:var\(--eac-subtle\)/)
  // 页头与灰底工作区里的其他白框同形：边框 + 圆角。裸白矩形在灰底上突兀（2026-12-08 用户截图反馈）。
  assert.match(headRule, /border:1px solid var\(--eac-border\)/, '页头卡片要有边框')
  assert.match(headRule, /border-radius:var\(--eac-r\)/, '页头卡片要有圆角')
  // 窄屏压紧：页头一行不换行、标题可省略；极窄屏隐藏状态灯，保证吸顶区只占一行 + 分区 tab。
  assert.match(styles, /max-width:640px\)\{[\s\S]*?\.eac-header\{[^}]*flex-wrap:nowrap/)
  assert.match(styles, /max-width:470px\)\{[\s\S]*?\.eac-header-actions \.eac-status-chip\{display:none\}/)
  react.dispose()
})

test('一次性登录奖励领取完成后不再挂标签：账号行只留订阅类型与额度', () => {
  // 2026-12-13 用户报障：小浣熊登录奖励（+3000）领完后，账号行永久显示
  // 「已完成 +3000」。那是一次性成就记录，不是持续状态；且 +3000 是累计额度，
  // 不是本次到账，留在每一行上既占位又像没领。
  const react = reactHarness()
  const module = loadClient(react)
  const done = module.providerById('raccoon').accounts({
    accounts: [account('r1', { provider: 'raccoon', nickname: 'r1', plan: 'free' })],
    balances: [], statuses: {}, loading: false, loadFailed: false, provider: 'raccoon',
    automation: {
      config: { routingMode: 'manual' },
      tasks: { raccoon: { doneScope: 'account', capabilities: { claimRewards: true },
        claimRewards: [{ accountId: 'r1', kind: 'done', points: 3000, retryable: false }] } },
    },
  })
  // 跨 realm 的数组原型不同，比较前先收成本域数组。
  const tags = Array.from(done.rows[0].tags).filter(Boolean).map(tag => tag[0])
  assert.deepEqual(tags, ['体验版'], '完成后不应再挂「已完成 +3000」')
  // 未完成状态照旧显示，用户才知道要处理。
  const pending = module.providerById('raccoon').accounts({
    accounts: [account('r1', { provider: 'raccoon', nickname: 'r1', plan: 'free' })],
    balances: [], statuses: {}, loading: false, loadFailed: false, provider: 'raccoon',
    automation: {
      config: { routingMode: 'manual' },
      tasks: { raccoon: { doneScope: 'account', capabilities: { claimRewards: true },
        claimRewards: [{ accountId: 'r1', kind: 'failed', retryable: true }] } },
    },
  })
  assert.ok(pending.rows[0].tags.filter(Boolean).some(tag => tag[0] === '任务失败'), '失败状态必须可见')
  react.dispose()
})

test('转接画面输入动作由渠道声明，共享面板不写死动作名', () => {
  // 测实际打包的面板是否把画面自己的会话参数和用户事件交给所声明的动作。
  const react = reactHarness(), client = loadClient(react), calls = []
  const view = { rows: [], ready: true, relay: { url: 'http://127.0.0.1:1', width: 390, height: 844,
    cancelLabel: '关闭画面', cancelCall: ['fixtureCancel', 7], inputCall: ['fixtureInput', 7] } }
  const panel = client.AccountsPanel(view, makeUi({ act: (...args) => calls.push(args) }))
  treeNodes(panel).find(n => n.type === 'canvas').props.onClick({ clientX: 10, clientY: 20,
    currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) } })
  buttonsOf(panel).find(n => n.children.includes('关闭画面')).props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['fixtureInput', 7, { type: 'click', x: 10, y: 20 }], ['fixtureCancel', 7]])
  const canvas = treeNodes(panel).find(n => n.type === 'canvas')
  assert.equal(canvas.props.role, 'img')
  assert.match(canvas.props['aria-label'], /指针操作/)
  assert.equal(treeNodes(panel).find(n => n.type === 'input').props['aria-label'], '输入到官方登录页的文字')
  assert.equal(canvas.props.style, undefined, '转接画布几何样式应集中在 styles.js')
  react.dispose()
})

test('转接画面旧帧异步加载不能覆盖新帧', () => {
  const images = []
  class FakeImage {
    set src(value) { this.value = value; images.push(this) }
  }
  const react = reactHarness(), client = loadClient(react, { Image: FakeImage })
  const view = { rows: [], ready: true, relay: { image: 'data:image/jpeg;base64,AAA', width: 390, height: 844,
    cancelCall: ['fixtureCancel', 7], inputCall: ['fixtureInput', 7] } }
  const panel = client.AccountsPanel(view, makeUi({ act() {} }))
  const canvas = treeNodes(panel).find(n => n.type === 'canvas')
  let draws = 0
  const surface = { width: 390, height: 844, getContext: () => ({ drawImage() { draws++ } }) }
  canvas.props.ref(surface)
  canvas.props.ref(surface)
  images[0].onload()
  assert.equal(draws, 0, '旧帧晚到必须丢弃')
  images[1].onload()
  assert.equal(draws, 1, '只绘制当前帧')
  react.dispose()
})
