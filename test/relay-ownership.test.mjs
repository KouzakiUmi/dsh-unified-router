// 审计 05：QuWork 登录画面会留在其他渠道，取消操作指向错误对象。
// 回归口径：转接状态按「渠道 + 登录代次」归属 —— 切走立即隐藏、切回仍在、
// 输入与取消只作用于匹配会话、旧会话的迟到帧不覆盖也不清空新会话、没有转接能力的卡不接收画面。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  .replace("return { name: 'dsh-unified-router',", "return { providerById, AccountsPanel, name: 'dsh-unified-router',")
const flatten = node => node && typeof node === 'object' ? [node, ...(node.children || []).flatMap(flatten)] : []
const ok = value => ({ ok: true, value })
const FRAME_A = { image: 'data:image/jpeg;base64,QUJD', url: 'https://quwork.cn/a', width: 390, height: 844 }
const FRAME_B = { image: 'data:image/jpeg;base64,WFla', url: 'https://quwork.cn/b', width: 390, height: 844 }
const FRAME_LATE = { image: 'data:image/jpeg;base64,TGF0ZQ==', url: 'https://quwork.cn/late', width: 390, height: 844 }

async function fixture(t) {
  const hooks = [], calls = [], scheduled = new Map(), frameGates = [], logins = []
  let cursor = 0, seq = 0, client
  const react = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useRef(value) { return hooks[cursor++] ??= { current: value } },
    useState(value) {
      const slot = hooks[cursor++] ??= { value: typeof value === 'function' ? value() : value }
      return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
    },
    useEffect() {},
  }
  vm.runInNewContext(source, {
    URL, AbortController, AbortSignal, crypto: globalThis.crypto,
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: (fn, ms) => { const id = ++seq; scheduled.set(id, { fn, ms }); return id },
    clearTimeout: id => { scheduled.delete(id) },
    window: { __ModuleLoader__: { load(spec) { client = spec.factory(() => react) } } },
  })
  const rpc = async (method, payload, signal) => {
    calls.push({ method, payload, signal })
    if (method === 'managed.snapshot') {
      return ok({ provider: payload.provider, enabled: true, registered: true, authMethods: ['browser'], accounts: [], loginUrl: '' })
    }
    if (method === 'managed.models') return ok({ models: [], source: 'fallback' })
    if (method === 'managed.relayFrame') return new Promise(resolve => { frameGates.push({ provider: payload.provider, resolve }) })
    if (method === 'managed.relayInput') return ok({ ok: true })
    if (method === 'managed.login') return new Promise(resolve => { logins.push({ signal, resolve }) })
    if (method === 'provider.status') return ok({ statuses: {} })
    if (method === 'account.list') return ok({ accounts: [] })
    if (method === 'model.list' || method === 'model.params') return ok({ models: [], params: {} })
    return ok({})
  }
  const store = client.createRouterStore(rpc, 'quwork')
  t.after(() => store.dispose())
  await store.load('quwork')
  const uiFor = id => ({
    providerId: id, loading: false, disabled: false, failed: false, importOpen: '', smsOpen: '', more: {},
    isPending: () => false, accountDisplayOrder: {}, reorder: false, setReorder() {}, confirmKey: '',
    act(method, ...args) { return store[method]?.(...args) },
    invoke: (method, ...args) => store[method]?.(...args),
  })
  const panel = id => {
    cursor = 0
    return client.AccountsPanel(client.providerById(id).accounts(store.getSnapshot()), uiFor(id))
  }
  const canvas = id => flatten(panel(id)).find(node => node.props.className === 'eac-relay-frame')
  const cancelButton = id => flatten(panel(id)).find(node => node.props.key === 'relay-cancel')
  // 帧请求由 `deliverFrame` 手动放行，所以定时器只触发、不等待（否则会与放行互相死锁）。
  const tick = async ms => {
    const due = [...scheduled.entries()].filter(([, job]) => job.ms === ms)
    for (const [id, job] of due) { scheduled.delete(id); void job.fn() }
    await new Promise(resolve => setImmediate(resolve))
  }
  // 逐个放行转接帧请求；`index` 用于在多个在途请求里挑（迟到帧要先于 / 后于新会话回包）。
  const deliverFrame = async (frame, index = 0) => {
    const [gate] = frameGates.splice(index, 1)
    assert.ok(gate, '应有一个在途的帧请求')
    gate.resolve(ok(frame))
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
  }
  const inputs = () => calls.filter(call => call.method === 'managed.relayInput')
  return { store, calls, panel, canvas, cancelButton, tick, deliverFrame, inputs, logins, frameGates }
}

test('切卡：QuWork 转接画面立即隐藏，输入与取消都不指向别的渠道；切回仍在', async t => {
  const f = await fixture(t)
  const pending = f.store.quworkLogin()
  await f.tick(800)
  await f.deliverFrame(FRAME_A)
  assert.ok(f.canvas('quwork'), '原卡应出现转接画面')
  assert.equal(f.store.getSnapshot().relay.provider, 'quwork')
  const oldCancel = f.cancelButton('quwork')
  const click = f.canvas('quwork').props.onClick
  const pointer = { clientX: 1, clientY: 2, currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) } }

  // 切到自管卡（无转接能力）与账号池卡：两卡都不得再出现画布或取消按钮。
  await f.store.load('codearts')
  assert.equal(f.canvas('codearts'), undefined, '自管卡不得残留别的渠道的登录画面')
  assert.equal(f.cancelButton('codearts'), undefined, '别的卡不得出现指向错误对象的取消按钮')
  assert.equal(f.store.getSnapshot().relay.provider, 'quwork', '归属不变（切回仍可显示）')
  // 切走期间残留回调不得误输入：共享输入动作静默丢弃，不给宿主发请求。
  click(pointer)
  oldCancel.props.onClick()
  assert.equal(f.logins[0].signal.aborted, false)
  assert.equal(f.inputs().length, 0, '切走后不得向宿主转发输入')

  await f.store.load('raccoon')
  assert.equal(f.canvas('raccoon'), undefined, '支持转接的账号池卡也不接收其他渠道的画面')
  assert.equal(f.cancelButton('raccoon'), undefined)

  // 切回：画面仍在，且输入重新可用。
  await f.store.load('quwork')
  assert.ok(f.canvas('quwork'), '切回应恢复显示同一会话的画面')
  f.canvas('quwork').props.onClick(pointer)
  assert.equal(f.inputs().length, 1)
  assert.equal(f.inputs()[0].payload.provider, 'quwork')

  f.logins[0].resolve(ok({ id: 'quwork-one', signedIn: true, name: '账号', source: 'browser' }))
  await pending
  assert.equal(f.store.getSnapshot().relay ?? null, null, '登录结束后清空')
})

test('切走期间在途帧不得发布；旧会话的迟到帧不覆盖也不清空新会话', async t => {
  const f = await fixture(t)
  const first = f.store.quworkLogin()
  await f.tick(800)
  await f.deliverFrame(FRAME_A)
  assert.equal(f.store.getSnapshot().relay.image, FRAME_A.image)
  const click = f.canvas('quwork').props.onClick
  const cancel = f.cancelButton('quwork').props.onClick

  // 帧请求在途时切走：回包不得写进状态（否则会把别的渠道的卡当成归属方）。
  await f.tick(400)
  assert.equal(f.frameGates.length, 1, '应有一个在途的帧请求')
  await f.store.load('codearts')
  await f.deliverFrame(FRAME_LATE)
  assert.equal(f.store.getSnapshot().relay.image, FRAME_A.image, '切走期间的帧不得覆盖')

  // 旧会话收尾后再起新会话：旧会话的迟到帧不得覆盖或清空新会话。
  await f.store.load('quwork')
  await f.tick(400)
  assert.equal(f.frameGates.length, 1, '旧会话还有一个在途帧请求')
  f.logins[0].resolve(ok({ id: 'quwork-one', signedIn: true, name: '账号', source: 'browser' }))
  await first
  assert.equal(f.store.getSnapshot().relay ?? null, null)
  // 会话已结束：按渠道的输入动作也必须静默丢弃（旧实现无条件转发到宿主）。
  await f.store.quworkRelayInput({ type: 'click', x: 9, y: 9 })
  assert.equal(f.inputs().length, 0, '会话结束后不得再转发输入')

  const second = f.store.quworkLogin()
  await f.tick(800)
  // 在途请求有两个：旧会话遗留的那个（index 0）与新会话的首帧（index 1）。
  assert.equal(f.frameGates.length, 2, '旧会话遗留帧与新会话首帧都在途')
  await f.deliverFrame(FRAME_B, 1)
  assert.equal(f.store.getSnapshot().relay.image, FRAME_B.image)
  const sessionB = f.store.getSnapshot().relay.session
  click({ clientX: 8, clientY: 9, currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) } })
  cancel()
  assert.equal(f.inputs().length, 0, '上一代的点击不得发给新的登录窗口')
  assert.equal(f.logins[1].signal.aborted, false, '上一代的取消不得中止新的登录')
  // 放行旧会话遗留的帧请求。
  await f.deliverFrame(FRAME_LATE, 0)
  assert.equal(f.store.getSnapshot().relay.image, FRAME_B.image, '旧会话的迟到帧不得覆盖新会话')
  assert.equal(f.store.getSnapshot().relay.session, sessionB, '旧会话不得改写新会话的代次')
  f.logins[1].resolve(ok({ id: 'quwork-two', signedIn: true, name: '账号二', source: 'browser' }))
  await second
  assert.equal(f.store.getSnapshot().relay ?? null, null)
})

test('取消：只作用于归属渠道的当前会话，画面立即隐藏，迟到帧不再出现', async t => {
  const f = await fixture(t)
  const pending = f.store.quworkLogin()
  await f.tick(800)
  await f.deliverFrame(FRAME_A)
  assert.ok(f.canvas('quwork'))
  // 在途帧请求（取消后才回包）不得让画面复活。
  await f.tick(400)
  assert.equal(f.frameGates.length, 1)

  const cancel = f.cancelButton('quwork')
  const session = f.store.getSnapshot().relay.session
  assert.ok(cancel, '原卡应有取消按钮')
  cancel.props.onClick()
  assert.equal(f.store.getSnapshot().relay ?? null, null, '取消后画面立即隐藏')
  assert.ok(f.logins[0].signal.aborted, '取消必须中止归属会话的登录请求')
  assert.equal(f.canvas('quwork'), undefined)

  await f.deliverFrame(FRAME_LATE)
  assert.equal(f.store.getSnapshot().relay ?? null, null, '已取消会话的迟到帧不得复活画面')
  await f.store.quworkRelayInput(session, { type: 'click', x: 3, y: 3 })
  assert.equal(f.inputs().length, 0, '会话已结束，输入必须静默丢弃')

  f.logins[0].resolve(ok({ id: 'quwork-one', signedIn: true, name: '账号', source: 'browser' }))
  await pending
  assert.equal(f.store.getSnapshot().relay ?? null, null)
})

test('取消旧登录并等待收尾后可以重新登录并显示新画面', async t => {
  const f = await fixture(t)
  const first = f.store.quworkLogin()
  await f.tick(800)
  await f.deliverFrame(FRAME_A)
  f.store.quworkCancelLogin()
  assert.equal(f.store.getSnapshot().relay ?? null, null)
  // 旧登录请求仍在途，不能让它挡住新登录：先让旧请求收尾（真实宿主会返回）。
  f.logins[0].resolve(ok({ id: 'quwork-one', signedIn: false }))
  await first

  const second = f.store.quworkLogin()
  await f.tick(800)
  await f.deliverFrame(FRAME_B)
  assert.equal(f.store.getSnapshot().relay.image, FRAME_B.image)
  f.logins[1].resolve(ok({ id: 'quwork-two', signedIn: true, name: '账号二', source: 'browser' }))
  await second
  assert.equal(f.store.getSnapshot().relay ?? null, null)
})
