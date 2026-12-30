import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { archivedClient } from './archived-client.mjs'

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
function loadClient(react = reactHarness(), extraGlobals = {}, clientSource = source) {
  let module
  const context = { URL, AbortController, AbortSignal, crypto: globalThis.crypto, setTimeout, clearTimeout, setImmediate, navigator: {}, ...extraGlobals, window: { __ModuleLoader__: { load(spec) {
    assert.equal(spec.id, 'dsh-unified-router')
    module = spec.factory(name => { assert.equal(name, 'react'); return react })
  } } } }
  const exposed = clientSource.replace("return { name: 'dsh-unified-router',", "globalThis.__providerById = providerById; globalThis.__providers = PROVIDERS; return { name: 'dsh-unified-router',")
  vm.runInNewContext(exposed, context, { filename: 'client.js' })
  return { module, react, providerById: context.__providerById, providers: context.__providers }
}
function hostFixture() {
  const calls = []; const overrides = new Map()
  const call = async (method, payload, signal) => {
    calls.push({ method, payload, signal })
    if (overrides.has(method)) return overrides.get(method)(payload, signal)
    const p = payload.provider
    if (method === 'provider.status') return { ok: true, value: { statuses: Object.fromEntries(['raccoon', 'qodercn', 'trae'].map(p => [p, { closed: false, accounts: { enabled: 2 }, models: { total: 31 } }])) } }
    if (method === 'account.list') return { ok: true, value: { accounts: [
      { id: `${p}-a`, provider: p, nickname: '账号 A', enabled: true, credentialRef: 'NEVER_DISPLAY', token: 'NEVER_DISPLAY' },
      { id: `${p}-b`, provider: p, nickname: '账号 B', enabled: false },
    ] } }
    if (method === 'model.list') return { ok: true, value: { models: Array.from({ length: 31 }, (_, i) => ({ id: `${p}-m${i}`, name: `模型 ${i}`, disabled: false, dead: i === 1 })) } }
    if (method === 'model.params') return { ok: true, value: { provider: p, params: {} } }
    if (method === 'model.setParams') return { ok: true, value: { provider: p, params: payload.params ? { [payload.modelId]: payload.params } : {} } }
    if (method === 'account.create') return { ok: true, value: { accountId: `${p}-pending`, ...(payload.method === 'relay'
      ? { loginMode: 'relay', relaySession: payload.relaySession } : { loginUrl: 'http://127.0.0.1:3311/login?state=fixture' }) } }
    if (method === 'login.poll') return { ok: true, value: { done: true, success: true } }
    if (method === 'credits.balances') return { ok: true, value: { accounts: [
      { accountId: `${p}-a`, nickname: '账号 A', balance: { total: 0, packages: [{ name: '今日', remaining: 0, unit: '积分' }] } },
      { accountId: `${p}-b`, nickname: '账号 B', balance: null, error: 'NEVER_DISPLAY' },
    ] } }
    if (method === 'credits.claimAll') return { ok: true, value: { results: [{ outcome: { kind: 'inactive', actionRequired: true } }] } }
    if (method === 'automation.run' || method === 'automation.query') return { ok: true, value: { results: [{ verified: true, outcome: { kind: 'done' } }] } }
    return { ok: true, value: {} }
  }
  return { call, calls, overrides }
}
function treeNodes(tree) { return !tree || typeof tree !== 'object' ? [] : [tree, ...(tree.children || []).flatMap(treeNodes)] }

test('没有会话工具槽时，设置分区仍能实际调用约定 RPC', async () => {
  const { module, react } = loadClient(); const registrations = []; const host = hostFixture(); const transport = []
  const ctx = { slots: { inject(slot, run) { if (slot === 'settings.section') run() }, register(spec, component) { registrations.push({ spec, component }) } }, connection: { rpc: { call(...args) {
    transport.push(args); return host.call(args[2].method, args[2].payload, args[3])
  } } } }
  module.apply(ctx)
  assert.equal(registrations.length, 1, 'Unified Router 只注册一个设置页')
  const router = registrations.find(row => row.spec.id === 'unified-router')
  assert.equal(router.spec.name, 'settings.section')
  assert.equal(router.spec.label, 'Unified Router')
  assert.equal(router.spec.inject().ctx, ctx)
  const Settings = router.component
  react.begin(); const tree = Settings({ ctx }); react.flush(); await tick()
  assert.equal(tree.props.className, 'eac-settings')
  assert.deepEqual(treeNodes(tree).filter(node => node.props.id?.startsWith('eac-settings-tab-')).map(node => node.children[0]), ['渠道', '扩展功能'])
  // 首屏基础读取：settings.snapshot、provider.status、account.list、自动查余额各 1 次，
  // Raccoon 家族卡的目录与参数按两侧各读一次（model.list ×2 + model.params ×2），共 8 项。
  // **外加**快照型渠道的卡片预热（商汤 plan.snapshot、WorkBuddy snapshot + models），
  // 否则那两张渠道 tab 在「点进去之前」永远是「未添加账号 / 状态未读取」（用户反复报障）。
  // API Key 渠道（Agnes、云知声）各预热一份 apikey.snapshot，同样不计入基础读取。
  const coreReads = transport.filter(args => !['plan.snapshot', 'workbuddy.snapshot', 'workbuddy.models', 'apikey.snapshot', 'managed.snapshot', 'managed.models'].includes(args[2].method))
  assert.equal(coreReads.length, 8)
  assert.ok(coreReads.some(args => args[2].method === 'settings.snapshot'))
  assert.deepEqual(transport.map(args => args[2].method).filter(m => ['plan.snapshot', 'workbuddy.snapshot', 'workbuddy.models'].includes(m)).sort(),
    ['plan.snapshot', 'workbuddy.models', 'workbuddy.snapshot'], '卡片预热要读两侧快照')
  assert.ok(transport.every(args => args[0] === '/api' && args[1] === 'unified-router' && args[3] instanceof AbortSignal))
  assert.equal(host.calls.some(c => c.method === 'account.create'), false)
  const before = transport.length
  treeNodes(tree).find(n => n.props['aria-label'] === '切换到 Raccoon').props.onClick()
  await tick()
  assert.equal(transport.length, before, '当前渠道已选中，重复点击不应再触发整页读取')
  react.dispose()
  assert.ok(transport.filter(args => args[2].method !== 'settings.snapshot').every(args => args[3].aborted))
})

test('CodeArts 签到查询区分读取失败、可领未领和已提交待结算', async () => {
  const { module } = loadClient()
  const host = hostFixture()
  host.overrides.set('automation.query', async () => ({ ok: true, value: { results: [
    { outcome: { kind: 'pending' }, verified: false, queryFailed: true },
    { outcome: { kind: 'not-claimed' }, verified: true },
    { outcome: { kind: 'settling' }, verified: true },
    { outcome: { kind: 'already-claimed' }, verified: false, queryFailed: true },
  ] } }))
  const store = module.createRouterStore(host.call, 'codearts')
  try {
    assert.equal(await store.queryAutomationTask('codearts', 'checkin'), true)
    assert.equal(store.getSnapshot().notice, '签到状态：1 个状态读取失败，1 个可领未领，1 个待结算，1 个已签到。')
    assert.deepEqual(host.calls.map(call => call.method), ['automation.query'])
  } finally { store.dispose() }
})

test('登录奖励已领过：按钮撤掉后仍解释每个账号限领一次，本次未新增积分', async t => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  t.after(() => react.dispose())
  const accountId = 'raccoon-a'
  const prior = { kind: 'done', claimed: 0, points: 3000 }
  let submitted = false
  host.overrides.set('settings.snapshot', async () => ({ ok: true, value: { cursor: String(submitted), entries: {
    'automation/automation.status': { value: { tasks: { raccoon: {
      doneScope: 'account', capabilities: { claimRewards: true }, claimRewards: submitted ? [{ accountId, ...prior }] : [],
    } } } },
  } } }))
  host.overrides.set('automation.run', async () => {
    submitted = true
    return { ok: true, value: { results: [{ accountId, repeated: false, outcome: prior }] } }
  })
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_path, _service, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const nodes = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return treeNodes(tree) }
  nodes(); await tick()
  nodes().find(n => n.props.id === 'eac-tab-accounts').props.onClick()
  const reward = n => n.props['aria-label'] === '为 账号 A 领一次性登录奖励'
  const action = nodes().find(reward)
  assert.ok(action?.children.includes('领一次性登录奖励'))
  action.props.onClick()
  assert.equal(nodes().find(reward).props.disabled, true, '领取结果返回前不能重复点击')
  await tick()
  const after = nodes()
  assert.ok(!after.some(reward))
  const notice = after.find(n => n.props.className === 'eac-notice')
  assert.equal(notice.props.role, 'status')
  assert.ok(treeNodes(notice).some(n => n.children.includes('桌面端登录奖励已领过，本次未新增积分。每个账号限领一次。')))
  assert.deepEqual(host.calls.filter(c => c.method.startsWith('automation.')).map(c => [c.method, c.payload.accountId]), [['automation.run', accountId]])
  after.find(n => n.props.id === 'eac-tab-advanced').props.onClick()
  assert.ok(nodes().some(n => n.props['aria-label'] === '自动领取一次性登录奖励'))
})

test('登录奖励：本次发放、历史记录、只读核实和批量结果不会混报', async t => {
  const { module } = loadClient(); const host = hostFixture(); const store = module.createRouterStore(host.call)
  t.after(() => store.dispose())
  await store.load('raccoon')
  const fresh = { repeated: false, outcome: { kind: 'claimed', claimed: 1, points: 3000 } }
  const prior = { ...fresh, repeated: true }
  const pending = { repeated: true, outcome: { kind: 'pending' } }
  let results = [fresh]
  const reply = async () => ({ ok: true, value: { results } })
  host.overrides.set('automation.run', reply); host.overrides.set('automation.query', reply)
  const notice = () => store.getSnapshot().notice
  await store.onboarding('raccoon-a')
  assert.equal(notice(), '本次已领取桌面端登录奖励。每个账号限领一次。')
  results = [prior]
  await store.onboarding('raccoon-a')
  assert.equal(notice(), '桌面端登录奖励已领过，本次未新增积分。每个账号限领一次。')
  for (const uncertain of [pending, { outcome: fresh.outcome }, { repeated: false, outcome: { kind: 'claimed', claimed: 0 } }]) {
    results = [uncertain]
    await store.onboarding('raccoon-a')
    assert.equal(notice(), '桌面端登录奖励：待确认。')
  }
  results = [fresh, prior, pending, { outcome: { kind: 'failed' } }]
  await store.runAutomationTask('raccoon', 'claimRewards')
  assert.equal(notice(), '桌面端登录奖励（每个账号限领一次）：1 个账号本次领取，1 个账号此前已领，1 个账号待确认，1 个账号失败。')
  results = [prior]
  await store.runAutomationTask('raccoon', 'claimRewards')
  assert.match(notice(), /1 个账号此前已领，本次未新增积分/)
  results = [{ ...fresh, verified: true }, { ...prior, verified: false }]
  await store.queryAutomationTask('raccoon', 'claimRewards')
  assert.equal(notice(), '桌面端登录奖励状态：1 个账号已领取，1 个账号已领取（本地记录）。')
  results = [{ outcome: { kind: 'completed' } }]
  await store.runAutomationTask('raccoon', 'completeTasks')
  assert.equal(notice(), '任务执行：1 个成功。')
})

function fixtureImageToolView() {
  const { module, react } = loadClient()
  const registrations = new Map()
  const registered = []
  module.apply({ slots: {
    inject(slot, run) { if (slot === 'tool.call.toolview') for (const dispose of run()) assert.equal(typeof dispose, 'function') },
    register(spec, component) { registered.push(spec.key); registrations.set(spec.key, { spec, component }); return () => registrations.delete(spec.key) },
  } })
  return { react, registrations, registered }
}

// 旧图片键（含历史三渠道名）与新媒体键分别断言：两组各自共用一个组件，
// 总集无重复、每个键只注册一次（入口唯一）。
const IMAGE_TOOL_KEYS = ['image_generate', 'agnes_image_generate', 'sensenova_image_generate', 'bailian_image_generate', 'image_read']
const MEDIA_TOOL_KEYS = ['audio_generate', 'audio_transcribe', 'video_generate', 'video_task_status', 'unisound_synthesize']

test('图片与媒体工具分别共用 keyed 会话视图；旧图片键不回归', () => {
  const { registrations, registered } = fixtureImageToolView()
  // 统一生图工具 image_generate 必须在键表里（宿主只注册它 + image_read）；旧三渠道名留给历史会话。
  assert.deepEqual(IMAGE_TOOL_KEYS.filter(key => registrations.has(key)), IMAGE_TOOL_KEYS, '旧图片键集合原样保留')
  assert.deepEqual(MEDIA_TOOL_KEYS.filter(key => registrations.has(key)), MEDIA_TOOL_KEYS, '新媒体键单独登记')
  assert.deepEqual([...registrations.keys()], [...IMAGE_TOOL_KEYS, ...MEDIA_TOOL_KEYS], '总集 = 旧图片键 + 新媒体键')
  assert.equal(registered.length, registrations.size, '每个键只注册一次，没有重复入口')
  const imageComponents = new Set(IMAGE_TOOL_KEYS.map(key => registrations.get(key).component))
  const mediaComponents = new Set(MEDIA_TOOL_KEYS.map(key => registrations.get(key).component))
  assert.equal(imageComponents.size, 1, '图片键共用 ImageToolView')
  assert.equal(mediaComponents.size, 1, '媒体键共用 MediaToolView')
  assert.notEqual([...imageComponents][0], [...mediaComponents][0], '图片与媒体是不同组件')
  assert.equal([...mediaComponents][0].name, 'MediaToolView')
  // 注入的标题与模态按工具名分派。
  assert.deepEqual(registrations.get('audio_generate').spec.inject().mediaToolKind, 'audio')
  assert.deepEqual(registrations.get('audio_transcribe').spec.inject().mediaToolKind, 'transcribe')
  assert.deepEqual(registrations.get('video_generate').spec.inject().mediaToolKind, 'video')
  assert.deepEqual(registrations.get('video_task_status').spec.inject().mediaToolKind, 'video-status')
  // 旧云知声合成工具复用同一张音频卡（历史会话工具块仍叫旧名）。
  assert.deepEqual(registrations.get('unisound_synthesize').spec.inject().mediaToolKind, 'audio')
  assert.equal(registrations.get('unisound_synthesize').spec.inject().mediaToolTitle, '云知声语音合成')
  assert.equal(registrations.get('video_generate').spec.inject().mediaToolTitle, '生成视频')
  const { component: Tool, spec } = registrations.get('image_read')
  const props = spec.inject()
  const loadImage = async () => 'blob:test'
  const attachment = { attachmentId: 'image-ref', mediaType: 'image/png', width: 8, height: 6, bytes: 128 }
  const image = { type: 'image', attachment }
  const text = { type: 'text', text: '附件找不到' }
  const gallery = tree => treeNodes(tree).filter(node => node.type?.name === 'ImageToolPreview')
  const block = { kind: 'tool-result', content: [image, image, { type: 'image', attachment: { ...attachment, attachmentId: 'invalid', mediaType: 'image/svg+xml' } }] }
  const result = Tool({ ...props, owner: { phase: 'result', block, loadImage } })
  assert.equal(result.props['aria-label'], '读取图片')
  assert.equal(gallery(result).length, 1, '只取内容中的有效图片、去重，不依赖 meta')
  assert.equal(gallery(result)[0].props.attachment, attachment)
  assert.equal(gallery(result)[0].props.loadImage, loadImage)
  assert.equal(gallery(Tool({ ...props, phase: 'start', block })).length, 0)
  const error = Tool({ ...props, phase: 'result', block: { ...block, isError: true, content: [text, image] } })
  assert.equal(gallery(error).length, 0)
  assert.equal(treeNodes(error).find(node => node.props.role === 'alert').children[0], text.text)
  // 状态徽标三态：进行中 busy、成功 success、失败 error。
  assert.equal(treeNodes(result).find(node => node.props.className === 'eac-image-status').props['data-tone'], 'success')
  assert.equal(treeNodes(Tool({ ...props, phase: 'start', block })).find(node => node.props.className === 'eac-image-status').props['data-tone'], 'busy')
  assert.equal(treeNodes(error).find(node => node.props.className === 'eac-image-status').props['data-tone'], 'error')
})

test('图片缩略图加载失败可重试；灯箱可缩放/重置/下载/关闭，扩展名跟随宿主类型', async () => {
  const { react, registrations } = fixtureImageToolView()
  const { component: Tool, spec } = registrations.get('agnes_image_generate')
  const attachment = { attachmentId: 'stored-image', mediaType: 'image/jpeg', width: 640, height: 480, bytes: 2048,
    name: 'source.png', originalDimensions: { width: 1280, height: 960 } }
  const calls = []
  const loadImage = async ref => {
    calls.push(ref)
    if (calls.length === 1) throw new Error('内部附件错误')
    return 'blob:stored-image'
  }
  const result = Tool({ ...spec.inject(), phase: 'result', block: { content: [{ type: 'image', attachment }] }, loadImage })
  const { type: ImagePreview, props } = treeNodes(result).find(node => node.type?.name === 'ImageToolPreview')
  const render = () => { react.begin(); const tree = ImagePreview(props); react.flush(); return treeNodes(tree) }
  assert.equal(render().find(node => node.props.role === 'status').children[0], '正在加载图片…')
  await tick()
  const failed = render()
  assert.equal(failed.find(node => node.props.role === 'status').children[0], '图片加载失败')
  failed.find(node => node.type === 'button' && node.children[0] === '重试').props.onClick()
  render()
  await tick()
  const nodes = render()
  assert.deepEqual(calls, [attachment, attachment])
  // 尺寸与原尺寸合并在灯箱规格行。
  assert.match(nodes.find(node => node.props.className === 'eac-image-dialog-size').children[0], /640 × 480 px（原尺寸 1280 × 960 px）/)
  const dialog = nodes.find(node => node.type === 'dialog')
  const native = { open: false, showModal() { this.open = true }, close() { this.open = false } }
  dialog.props.ref.current = native
  const thumbnail = nodes.find(node => node.props['aria-haspopup'] === 'dialog')
  thumbnail.props.onClick()
  assert.equal(native.open, true)
  assert.equal(thumbnail.children[0].props.src, 'blob:stored-image')
  // 灯箱内下载用宿主 blob URL，扩展名按宿主 mediaType（jpeg→jpg）。
  const downloads = nodes.filter(node => node.type === 'a')
  assert.equal(downloads.length, 1)
  assert.ok(downloads.every(node => node.props.href === 'blob:stored-image' && node.props.download === 'source.jpg'))
  // 缩放：默认 100%，放大到 150%，重置回 100%。
  assert.ok(nodes.some(node => node.children[0] === '100%'))
  nodes.find(node => node.props['aria-label'] === '放大').props.onClick()
  const zoomed = render()
  assert.ok(zoomed.some(node => node.children[0] === '150%'))
  assert.ok(zoomed.some(node => node.props.style?.width === '150%'))
  zoomed.find(node => node.type === 'button' && node.children[0] === '重置').props.onClick()
  assert.ok(render().some(node => node.children[0] === '100%'))
  render().find(node => node.type === 'button' && node.children[0] === '关闭').props.onClick()
  assert.equal(native.open, false)
  react.dispose()
})

test('结果卡片提供下载/复制/再生成动作与详情；再生成经会话 prompt queued 跟随', async () => {
  const { react, registrations } = fixtureImageToolView()
  const { component: Tool, spec } = registrations.get('bailian_image_generate')
  const attachment = { attachmentId: 'sha256:abc', mediaType: 'image/png', width: 2048, height: 1152, bytes: 524288, name: 'bailian-image.png' }
  const prompts = []
  const sessions = { binding: id => ({ session: { prompt: async (content, mode) => { prompts.push({ id, content, mode }); return { ok: true } }, cancel: async () => ({ ok: true }) } }) }
  const loadImage = async () => 'blob:x'
  const block = { kind: 'tool-result', content: [{ type: 'image', attachment }], call: { name: 'bailian_image_generate', argsRaw: JSON.stringify({ prompt: '一只橘猫', references: [] }) } }
  const props = { ...spec.inject(), sessions }
  const render = () => { react.begin(); const tree = Tool({ ...props, phase: 'result', block, loadImage, sessionId: 's1', toolName: 'bailian_image_generate' }); react.flush(); return treeNodes(tree) }
  const nodes = render()
  // 规格行：尺寸 · 格式 · 体积（十进制 KB，与 Grok/Codex 一致）。
  assert.match(nodes.find(node => node.props.className === 'eac-image-spec').children[0], /2048×1152 · PNG · 524 KB/)
  // 操作行有下载按钮与复制图片按钮；再生成按钮（primary）。
  assert.ok(nodes.some(node => node.type?.name === 'ImageToolDownloadButton'))
  assert.ok(nodes.some(node => node.type?.name === 'ImageToolCopyImage'))
  const regen = nodes.find(node => node.type?.name === 'ImageToolSessionButton' && node.props.primary === true)
  assert.equal(regen.props.label, '再生成一张')
  // 详情折叠里给出提示词与图片句柄（ImageToolDetails 是普通函数直接求值）。
  const details = nodes.find(node => node.type === 'details')
  assert.match(treeNodes(details).find(node => node.props.className === 'eac-image-prompt').children[0], /一只橘猫/)
  assert.ok(treeNodes(details).some(node => node.props.className === 'eac-image-handle' && node.children[0] === 'sha256:abc'))
  // 单独渲染再生成按钮并点击：经 sessions.binding(sessionId).session.prompt(…, 'queue')。
  const { type: SessionButton, props: buttonProps } = regen
  const renderButton = () => { react.begin(); const tree = SessionButton(buttonProps); react.flush(); return treeNodes(tree) }
  renderButton().find(node => node.type === 'button').props.onClick()
  await tick()
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].id, 's1')
  assert.equal(prompts[0].mode, 'queue')
  assert.match(prompts[0].content[0].text, /一只橘猫/)
  react.dispose()
})

// ===== 媒体会话卡（语音 / 视频）=====

const MEDIA_FILE_URL = '/api/unified-router/media/file?sessionId=s1&mediaId=m-1&token=tok-1'

function fixtureMediaTool(key, extraGlobals = {}) {
  const { module, react } = loadClient(reactHarness(), extraGlobals)
  const registrations = new Map()
  module.apply({ slots: {
    inject(slot, run) { if (slot === 'tool.call.toolview') for (const dispose of run()) assert.equal(typeof dispose, 'function') },
    register(spec, component) { registrations.set(spec.key, { spec, component }); return () => registrations.delete(spec.key) },
  } })
  const { component, spec } = registrations.get(key)
  return { react, component, props: spec.inject() }
}

function mediaTextOf(tree) {
  return treeNodes(tree).flatMap(n => (n.children || []).filter(child => typeof child === 'string')).join('')
}

test('MediaToolView 三态不持有顶层 Hook，交互封装在具名子组件', () => {
  const { react, component, props } = fixtureMediaTool('video_generate')
  const block = { kind: 'tool-result', meta: { state: 'pending', taskId: 'task-1' }, content: [{ type: 'text', text: '任务已提交' }] }
  for (const phase of ['preparing', 'start', 'result']) {
    react.begin()
    const tree = component({ ...props, phase, block, toolName: 'video_generate', sessionId: 's1' })
    react.flush()
    assert.equal(react.hooks.length, 0, `${phase} 态本体不得占用 Hook 槽`)
    assert.equal(tree.props['aria-label'], '生成视频')
    assert.equal(tree.props.className, 'eac-media-result')
  }
  const nodes = treeNodes(component({ ...props, phase: 'result', block, toolName: 'video_generate', sessionId: 's1' }))
  assert.ok(nodes.some(n => n.type?.name === 'MediaToolCopyButton'), '复制按钮是具名子组件元素')
  assert.ok(!nodes.some(n => n.type?.name === 'MediaToolRetryButton'), 'pending 不给重试')
  assert.ok(!nodes.some(n => n.type?.name === 'ImageToolSessionButton'), '不复用图片卡的会话取消/续跑按钮')
  assert.equal(nodes.find(n => n.props.className === 'eac-media-status').props['data-tone'], 'busy')
  react.dispose()
})

test('音频卡不自动播放；媒体 URL 只认同源能力路由，拒绝上游与畸形地址', () => {
  const { component, props } = fixtureMediaTool('audio_generate')
  const attachment = { attachmentId: 'a-1', name: 'voice.mp3', bytes: 2048 }
  const meta = { state: 'done', mediaId: 'm-1', mediaType: 'audio/mpeg', attachment, mediaUrl: MEDIA_FILE_URL, provider: 'unisound', model: 'u2-tts' }
  const block = { kind: 'tool-result', meta, content: [{ type: 'text', text: '语音已生成' }] }
  const nodes = treeNodes(component({ ...props, phase: 'result', block, toolName: 'audio_generate', sessionId: 's1' }))
  const audio = nodes.find(n => n.type === 'audio')
  assert.ok(audio, 'done 且有同源 URL 时渲染音频播放器')
  assert.equal(audio.props.controls, true)
  assert.equal(audio.props.preload, 'metadata')
  assert.equal(audio.props.src, MEDIA_FILE_URL)
  assert.equal(audio.props.autoPlay, undefined, '不得自动播放')
  assert.equal(audio.props.autoplay, undefined)
  const download = nodes.find(n => n.type === 'a')
  assert.equal(download.props.href, MEDIA_FILE_URL)
  assert.equal(download.props.download, 'voice.mp3')
  assert.match(nodes.find(n => n.props.className === 'eac-media-spec').children[0], /unisound\/u2-tts · audio\/mpeg · 2\.0 KB/)
  for (const bad of [
    'https://upstream.example.com/signed.mp3?token=x',
    '//evil.example.com/media.mp3',
    'javascript:alert(1)',
    'data:audio/mpeg;base64,AAAA',
    '/api/unified-router/media/file?sessionId=s1&mediaId=m-1',
    '/api/unified-router/media/file?sessionId=s1&mediaId=m-1&token=t ok',
    '/api/file?attachmentId=a-1',
    `${MEDIA_FILE_URL}#frag`,
    // 跨会话 URL：sessionId 与 owner 不一致，即使其余参数齐全也拒绝。
    '/api/unified-router/media/file?sessionId=s2&mediaId=m-1&token=tok-1',
    '/api/unified-router/media/file?sessionId=s1%32&mediaId=m-1&token=tok-1',
    // 错 mediaId：与 meta.mediaId 不一致（含编码后不一致）同样拒绝。
    '/api/unified-router/media/file?sessionId=s1&mediaId=m-2&token=tok-1',
    '/api/unified-router/media/file?sessionId=s1&mediaId=m-1%32&token=tok-1',
  ]) {
    const evil = treeNodes(component({ ...props, phase: 'result', block: { ...block, meta: { ...meta, mediaUrl: bad } }, toolName: 'audio_generate', sessionId: 's1' }))
    assert.equal(evil.find(n => n.type === 'audio' || n.type === 'video'), undefined, `拒绝播放：${bad}`)
    assert.equal(evil.find(n => n.type === 'a'), undefined, `拒绝下载：${bad}`)
  }
  // owner 缺席 sessionId：无法证明会话归属，不播放。
  const noSession = treeNodes(component({ ...props, phase: 'result', block, toolName: 'audio_generate' }))
  assert.equal(noSession.find(n => n.type === 'audio'), undefined, 'owner 无 sessionId 时拒绝播放')
  assert.equal(noSession.find(n => n.type === 'a'), undefined)
  // meta 缺席 mediaId：无法证明媒体归属，不播放。
  const noMediaId = treeNodes(component({ ...props, phase: 'result', block: { ...block, meta: { ...meta, mediaId: undefined } }, toolName: 'audio_generate', sessionId: 's1' }))
  assert.equal(noMediaId.find(n => n.type === 'audio'), undefined, 'meta 无 mediaId 时拒绝播放')
  // 百分号编码的 sessionId 解码后与 owner 一致：放行。
  const encoded = treeNodes(component({ ...props, phase: 'result', block: { ...block, meta: { ...meta, mediaUrl: '/api/unified-router/media/file?sessionId=s%31&mediaId=m-1&token=tok-1' } }, toolName: 'audio_generate', sessionId: 's1' }))
  assert.ok(encoded.find(n => n.type === 'audio'), '解码后完全一致才放行')
})

test('视频完成卡：playsInline 不自动播放、规格行、下载与详情', () => {
  const { component, props } = fixtureMediaTool('video_generate')
  // taskId 与 mediaId 同值（设计 §7.4）；URL 的 mediaId 必须与 meta.mediaId 一致。
  const videoUrl = '/api/unified-router/media/file?sessionId=s1&mediaId=task-9&token=tok-9'
  const meta = { state: 'done', taskId: 'task-9', mediaId: 'task-9', provider: 'bailian', model: 'wan3.0-video',
    mediaType: 'video/mp4', mediaUrl: videoUrl, attachment: { attachmentId: 'v-1', name: 'clip.mp4', bytes: 5_242_880 },
    width: 1280, height: 720, durationSeconds: 5, usage: { credits: 12 } }
  const block = { kind: 'tool-result', meta, content: [{ type: 'text', text: '视频已生成' }], call: { argsRaw: JSON.stringify({ prompt: '一只橘猫在奔跑' }) } }
  const nodes = treeNodes(component({ ...props, phase: 'result', block, toolName: 'video_generate', sessionId: 's1' }))
  const video = nodes.find(n => n.type === 'video')
  assert.equal(video.props.controls, true)
  assert.equal(video.props.playsInline, true)
  assert.equal(video.props.preload, 'metadata')
  assert.equal(video.props.autoPlay, undefined, '不得自动播放')
  assert.equal(video.props.src, videoUrl)
  // 跨会话 / 错 mediaId 的 URL 不播放（即使 meta 其余字段齐全）。
  for (const bad of [
    '/api/unified-router/media/file?sessionId=other&mediaId=task-9&token=tok-9',
    '/api/unified-router/media/file?sessionId=s1&mediaId=task-8&token=tok-9',
  ]) {
    const cross = treeNodes(component({ ...props, phase: 'result', block: { ...block, meta: { ...meta, mediaUrl: bad } }, toolName: 'video_generate', sessionId: 's1' }))
    assert.equal(cross.find(n => n.type === 'video'), undefined, `拒绝播放：${bad}`)
    assert.equal(cross.find(n => n.type === 'a'), undefined, `拒绝下载：${bad}`)
  }
  const spec = nodes.find(n => n.props.className === 'eac-media-spec').children[0]
  assert.match(spec, /bailian\/wan3\.0-video/)
  assert.match(spec, /1280×720/)
  assert.match(spec, /时长 5 秒/)
  assert.match(spec, /消耗 12 积分/)
  assert.equal(nodes.find(n => n.type === 'a').props.download, 'clip.mp4')
  assert.ok(nodes.some(n => n.type?.name === 'MediaToolCopyButton' && n.props.label === '复制提示词'))
  const details = nodes.find(n => n.type === 'details')
  assert.match(treeNodes(details).find(n => n.props.className === 'eac-media-prompt').children[0], /一只橘猫在奔跑/)
  assert.ok(treeNodes(details).some(n => n.props.className === 'eac-media-handle' && n.children[0] === 'task-9'))
  assert.equal(nodes.find(n => n.props.className === 'eac-media-status').props['data-tone'], 'success')
})

test('pending/running/downloading/interrupted 只复制任务号与查询指引；不发送创建提示、不取消会话', async () => {
  const copied = []
  const { react, component, props } = fixtureMediaTool('video_generate', { navigator: { clipboard: { writeText: async value => { copied.push(value) } } } })
  const sessionCalls = []
  const sessions = { binding: id => ({ session: {
    prompt: async (...args) => { sessionCalls.push(['prompt', id, ...args]); return { ok: true } },
    cancel: async () => { sessionCalls.push(['cancel', id]); return { ok: true } },
  } }) }
  const states = ['pending', 'running', 'downloading', 'interrupted']
  for (const state of states) {
    const meta = { state, taskId: 'task-7', ...(state === 'interrupted' ? { phase: 'poll' } : {}) }
    const block = { kind: 'tool-result', meta, content: [{ type: 'text', text: '任务进行中' }] }
    const tree = component({ ...props, sessions, phase: 'result', block, toolName: 'video_generate', sessionId: 's1' })
    const nodes = treeNodes(tree)
    assert.ok(!nodes.some(n => n.type?.name === 'MediaToolRetryButton'), `${state} 不给重试`)
    assert.ok(!nodes.some(n => n.type === 'button' && /取消|停止/.test(String(n.children[0]))), `${state} 不提供单工具取消`)
    const copyId = nodes.find(n => n.type?.name === 'MediaToolCopyButton' && n.props.label === '复制任务号')
    const copyQuery = nodes.find(n => n.type?.name === 'MediaToolCopyButton' && n.props.label === '复制查询指引')
    assert.ok(copyId && copyQuery, `${state} 给两个复制入口`)
    assert.equal(copyId.props.value, 'task-7')
    assert.match(copyQuery.props.value, /video_task_status/)
    assert.match(copyQuery.props.value, /task-7/)
    assert.doesNotMatch(copyQuery.props.value, /再生成|重新生成|创建/)
    if (state === 'interrupted') assert.match(mediaTextOf(tree), /轮询中断/)
    else assert.match(mediaTextOf(tree), /停止等待不等于取消上游计费/)
    for (const button of [copyId, copyQuery]) {
      react.begin(); const tree = button.type(button.props); react.flush()
      treeNodes(tree).find(n => n.type === 'button').props.onClick()
      await tick()
    }
  }
  const query = '请用 video_task_status 查询视频任务 task-7 的状态与结果。'
  assert.deepEqual(copied, states.flatMap(() => ['task-7', query]))
  assert.deepEqual(sessionCalls, [], '不触碰 session.prompt / session.cancel')
  react.dispose()
})

test('submission-unknown 不显示重试，给出计费警告与查询入口', () => {
  const { component, props } = fixtureMediaTool('video_generate')
  const sessions = { binding: () => ({ session: { prompt: async () => ({ ok: true }), cancel: async () => ({ ok: true }) } }) }
  const meta = { state: 'submission-unknown', taskId: 'task-8', retryable: true }
  const block = { kind: 'tool-result', meta, content: [{ type: 'text', text: '提交结果未知' }], call: { argsRaw: JSON.stringify({ prompt: '一只橘猫' }) } }
  const nodes = treeNodes(component({ ...props, sessions, phase: 'result', block, toolName: 'video_generate', sessionId: 's1' }))
  assert.ok(!nodes.some(n => n.type?.name === 'MediaToolRetryButton'), '即使 retryable 也不给重试')
  const warning = nodes.find(n => n.props.className === 'eac-media-warning')
  assert.match(warning.children[0], /不要重复创建/)
  assert.match(warning.children[0], /再次计费/)
  assert.equal(warning.props.role, 'alert')
  assert.ok(nodes.some(n => n.type?.name === 'MediaToolCopyButton' && n.props.label === '复制任务号'))
  assert.ok(nodes.some(n => n.type?.name === 'MediaToolCopyButton' && n.props.label === '复制查询指引'))
  assert.equal(nodes.find(n => n.props.className === 'eac-media-status').props['data-tone'], 'warn')
  assert.equal(nodes.find(n => n.props.className === 'eac-media-status').children[0], '提交结果未知')
})

test('failed 只有明确未提交才给重试；重试经会话 prompt queued 跟随', async () => {
  const { react, component, props } = fixtureMediaTool('video_generate')
  const prompts = []
  const sessions = { binding: id => ({ session: { prompt: async (content, mode) => { prompts.push({ id, content, mode }); return { ok: true } } } }) }
  const block = { kind: 'tool-result', isError: true, meta: { state: 'failed', retryable: true }, content: [{ type: 'text', text: '本地校验失败，未提交' }], call: { argsRaw: JSON.stringify({ prompt: '一只橘猫' }) } }
  const render = meta => treeNodes(component({ ...props, sessions, phase: 'result', block: { ...block, meta }, toolName: 'video_generate', sessionId: 's1' }))
  const retry = render({ state: 'failed', retryable: true }).find(n => n.type?.name === 'MediaToolRetryButton')
  assert.ok(retry, '明确未提交（retryable）才给重试')
  assert.equal(retry.props.label, '重试')
  react.begin(); const tree = retry.type(retry.props); react.flush()
  treeNodes(tree).find(n => n.type === 'button').props.onClick()
  await tick()
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].id, 's1')
  assert.equal(prompts[0].mode, 'queue')
  assert.match(prompts[0].content[0].text, /一只橘猫/)
  assert.ok(!render({ state: 'failed' }).some(n => n.type?.name === 'MediaToolRetryButton'), '未声明 retryable 不给重试')
  assert.ok(!render({ state: 'failed', retryable: false }).some(n => n.type?.name === 'MediaToolRetryButton'))
  // sessions 缺席时重试按钮隐藏（复制入口不受影响）。
  const noSessions = treeNodes(component({ ...props, phase: 'result', block, toolName: 'video_generate', sessionId: 's1' }))
  const hidden = noSessions.find(n => n.type?.name === 'MediaToolRetryButton')
  assert.ok(hidden)
  react.begin(); assert.equal(hidden.type(hidden.props), null); react.flush()
  react.dispose()
})

test('历史无 meta / 嵌套调用：媒体卡降级为文本或解析结果 JSON，不崩不播放', () => {
  const { component, props } = fixtureMediaTool('video_generate')
  const plain = { kind: 'tool-result', content: [{ type: 'text', text: '视频已生成（历史记录）' }] }
  const nodes = treeNodes(component({ ...props, phase: 'result', block: plain, toolName: 'video_generate' }))
  assert.equal(nodes.find(n => n.type === 'video' || n.type === 'audio'), undefined, '无同源 URL 不播放')
  assert.ok(nodes.some(n => (n.children || []).includes('视频已生成（历史记录）')))
  // 嵌套调用不持久化 meta：回退解析结果文本里的 canonical JSON。
  const nested = { kind: 'tool-result', content: [{ type: 'text', text: JSON.stringify({ state: 'pending', taskId: 'task-nested' }) }] }
  const nestedNodes = treeNodes(component({ ...props, phase: 'result', block: nested, toolName: 'video_generate' }))
  assert.equal(nestedNodes.find(n => n.props.className === 'eac-media-status').children[0], '等待上游完成')
  assert.ok(nestedNodes.some(n => n.type?.name === 'MediaToolCopyButton' && n.props.value === 'task-nested'))
  const broken = { kind: 'tool-result', meta: { state: 'nonsense', mediaUrl: 42, attachment: { attachmentId: '', bytes: -1 } }, content: [] }
  assert.doesNotThrow(() => component({ ...props, phase: 'result', block: broken, toolName: 'video_generate' }))
})

test('语音转写卡显示转写文本并可复制，没有播放器', async () => {
  const copied = []
  const { react, component, props } = fixtureMediaTool('audio_transcribe', { navigator: { clipboard: { writeText: async value => { copied.push(value) } } } })
  const block = { kind: 'tool-result', meta: { state: 'done', text: '你好，世界。', provider: 'unisound', model: 'u2-asr' }, content: [{ type: 'text', text: '转写完成' }] }
  const nodes = treeNodes(component({ ...props, phase: 'result', block, toolName: 'audio_transcribe' }))
  assert.equal(nodes.find(n => n.props.className === 'eac-media-status').props['data-tone'], 'success')
  assert.ok(nodes.some(n => n.props.className === 'eac-media-prompt' && n.children[0] === '你好，世界。'))
  const copy = nodes.find(n => n.type?.name === 'MediaToolCopyButton' && n.props.label === '复制转写文本')
  assert.equal(copy.props.value, '你好，世界。')
  react.begin(); const tree = copy.type(copy.props); react.flush()
  treeNodes(tree).find(n => n.type === 'button').props.onClick()
  await tick()
  assert.deepEqual(copied, ['你好，世界。'])
  assert.equal(nodes.find(n => n.type === 'audio' || n.type === 'video'), undefined)
  react.dispose()
})

test('旧云知声合成卡复用 MediaToolView：新产物可播放，历史记录降级为文本', () => {
  const { component, props } = fixtureMediaTool('unisound_synthesize')
  // 新产物：宿主复用同一次合成创建媒体绑定，meta 带同源 URL。
  const meta = { state: 'done', mediaId: 'm-1', mediaType: 'audio/mpeg', mediaUrl: MEDIA_FILE_URL, attachment: { attachmentId: 'u-a', name: 'tts.mp3', bytes: 4096 }, provider: 'unisound', model: 'u2-tts' }
  const fresh = treeNodes(component({ ...props, phase: 'result', block: { kind: 'tool-result', meta, content: [{ type: 'text', text: '语音已合成' }] }, toolName: 'unisound_synthesize', sessionId: 's1' }))
  assert.equal(fresh.find(n => n.props.className === 'eac-media-result').props['aria-label'], '云知声语音合成')
  const audio = fresh.find(n => n.type === 'audio')
  assert.ok(audio, '新产物渲染音频播放器')
  assert.equal(audio.props.autoPlay, undefined)
  assert.equal(audio.props.src, MEDIA_FILE_URL)
  // 跨会话 URL 同样拒绝。
  const cross = treeNodes(component({ ...props, phase: 'result', block: { kind: 'tool-result', meta: { ...meta, mediaUrl: '/api/unified-router/media/file?sessionId=s2&mediaId=m-1&token=tok-1' }, content: [] }, toolName: 'unisound_synthesize', sessionId: 's1' }))
  assert.equal(cross.find(n => n.type === 'audio'), undefined)
  // 历史记录：无 meta、纯文本结果 → 降级为文本，不播放、不报错。
  const legacy = treeNodes(component({ ...props, phase: 'result', block: { kind: 'tool-result', content: [{ type: 'text', text: '已保存到 /sdcard/Download/out.mp3' }] }, toolName: 'unisound_synthesize', sessionId: 's1' }))
  assert.equal(legacy.find(n => n.type === 'audio'), undefined)
  assert.ok(legacy.some(n => (n.children || []).includes('已保存到 /sdcard/Download/out.mp3')))
})

test('video_task_status 列表逐条渲染状态与复制入口；跨会话任务不播放', () => {
  const { component, props } = fixtureMediaTool('video_task_status')
  const meta = { tasks: [
    { state: 'done', taskId: 't-done', mediaId: 'm-1', mediaType: 'video/mp4', mediaUrl: MEDIA_FILE_URL, attachment: { attachmentId: 'v', name: 'a.mp4', bytes: 1024 } },
    { state: 'pending', taskId: 't-pending' },
    { state: 'submission-unknown', taskId: 't-unknown' },
    // 列表里混入别的会话的 done 任务：不得在本会话卡片里播放。
    { state: 'done', taskId: 't-cross', mediaId: 'm-2', mediaType: 'video/mp4', mediaUrl: '/api/unified-router/media/file?sessionId=s2&mediaId=m-2&token=tok-2', attachment: { attachmentId: 'v2', name: 'b.mp4', bytes: 2048 } },
  ] }
  const block = { kind: 'tool-result', meta, content: [{ type: 'text', text: '最近任务' }] }
  const nodes = treeNodes(component({ ...props, phase: 'result', block, toolName: 'video_task_status', sessionId: 's1' }))
  const rows = nodes.filter(n => n.props.className === 'eac-media-task')
  assert.equal(rows.length, 4)
  assert.ok(treeNodes(rows[0]).some(n => n.type === 'video'), '本会话 done 任务可播放')
  assert.ok(treeNodes(rows[1]).some(n => n.type?.name === 'MediaToolCopyButton' && n.props.label === '复制任务号'))
  assert.ok(!treeNodes(rows[2]).some(n => n.type?.name === 'MediaToolRetryButton'), 'submission-unknown 无重试')
  assert.equal(treeNodes(rows[3]).find(n => n.type === 'video'), undefined, '跨会话任务不播放')
  assert.equal(treeNodes(rows[3]).find(n => n.type === 'a'), undefined, '跨会话任务不下载')
})

test('结果 JSON 文本只用于显示：capability/mediaUrl/retryable 不从文本恢复', () => {
  const { component, props } = fixtureMediaTool('video_generate')
  const sessions = { binding: () => ({ session: { prompt: async () => ({ ok: true }) } }) }
  // 嵌套调用无 block.meta：文本里即使带 mediaUrl/token/retryable/attachment，也不得播放或重试。
  const text = JSON.stringify({ state: 'done', taskId: 't-text', mediaId: 'm-1', mediaUrl: MEDIA_FILE_URL, token: 'tok-1', retryable: true, attachment: { attachmentId: 'x', name: 'x.mp4', bytes: 10 } })
  const block = { kind: 'tool-result', content: [{ type: 'text', text }] }
  const nodes = treeNodes(component({ ...props, sessions, phase: 'result', block, toolName: 'video_generate', sessionId: 's1' }))
  assert.equal(nodes.find(n => n.type === 'video' || n.type === 'audio'), undefined, '文本里的 mediaUrl 不采用')
  assert.equal(nodes.find(n => n.type === 'a'), undefined, '文本里的 capability 不产生下载')
  assert.ok(!nodes.some(n => n.type?.name === 'MediaToolRetryButton'), '文本里的 retryable 不采用')
  // 显示字段仍可用：状态徽标与任务号来自文本。
  assert.equal(nodes.find(n => n.props.className === 'eac-media-status').children[0], '已完成')
  assert.ok(nodes.some(n => n.props.className === 'eac-media-handle' && n.children[0] === 't-text'))
  // 失败态文本里的 retryable 同样不采用。
  const failedText = JSON.stringify({ state: 'failed', retryable: true, message: '本地拒绝' })
  const failedNodes = treeNodes(component({ ...props, sessions, phase: 'result', block: { kind: 'tool-result', isError: true, content: [{ type: 'text', text: failedText }] }, toolName: 'video_generate', sessionId: 's1' }))
  assert.ok(!failedNodes.some(n => n.type?.name === 'MediaToolRetryButton'), '文本 retryable 不给重试')
  // 文本回退的列表项同样剥离 capability：done 项带 mediaUrl 也不播放。
  const listText = JSON.stringify({ tasks: [{ state: 'done', taskId: 't-list', mediaId: 'm-1', mediaUrl: MEDIA_FILE_URL }] })
  const listNodes = treeNodes(component({ ...props, phase: 'result', block: { kind: 'tool-result', content: [{ type: 'text', text: listText }] }, toolName: 'video_task_status', sessionId: 's1' }))
  assert.equal(listNodes.find(n => n.type === 'video'), undefined, '文本列表里的 mediaUrl 不采用')
})

test('sessions 缺席仍注册媒体基础卡；单个 key 冲突只跳过该 key', () => {
  const { module } = loadClient()
  const registrations = new Map()
  const conflicts = []
  const ctx = {
    slots: {
      inject(slot, run) { if (slot === 'tool.call.toolview') for (const dispose of run()) assert.equal(typeof dispose, 'function') },
      register(spec, component) {
        if (spec.key === 'video_generate') { conflicts.push(spec.key); throw new Error('key already claimed') }
        registrations.set(spec.key, { spec, component }); return () => registrations.delete(spec.key)
      },
    },
    // inject 存在但 sessions 服务缺席：注入回调不执行（fiber 挂起），基础卡仍须注册。
    inject() {},
  }
  module.apply(ctx)
  for (const key of MEDIA_TOOL_KEYS.filter(k => k !== 'video_generate')) assert.ok(registrations.has(key), `媒体键 ${key} 仍注册`)
  assert.ok(!registrations.has('video_generate'), '冲突键被跳过')
  assert.deepEqual(conflicts, ['video_generate'], '只冲突一次，不中断其它键')
  const { spec, component } = registrations.get('audio_generate')
  const props = spec.inject()
  assert.ok(props.sessions == null, 'sessions 缺席时注入为空')
  const meta = { state: 'done', mediaId: 'm-1', mediaType: 'audio/mpeg', mediaUrl: MEDIA_FILE_URL, attachment: { attachmentId: 'a', name: 'a.mp3', bytes: 10 } }
  const nodes = treeNodes(component({ ...props, phase: 'result', block: { kind: 'tool-result', meta, content: [] }, toolName: 'audio_generate', sessionId: 's1' }))
  assert.ok(nodes.find(n => n.type === 'audio'), '基础卡仍渲染播放器')
  assert.ok(nodes.some(n => n.type === 'a'), '基础卡仍渲染下载')
})

test('sessions 后到只更新引用，不重复注册键', () => {
  const { module } = loadClient()
  const registrations = new Map()
  let sessionsCallback = null
  const ctx = {
    slots: {
      inject(slot, run) { if (slot === 'tool.call.toolview') for (const dispose of run()) assert.equal(typeof dispose, 'function') },
      register(spec, component) { registrations.set(spec.key, { spec, component }); return () => registrations.delete(spec.key) },
    },
    inject(deps, cb) { if (deps.includes('sessions')) sessionsCallback = cb },
  }
  module.apply(ctx)
  assert.equal(registrations.size, MEDIA_TOOL_KEYS.length, '基础卡注册一次')
  const { spec } = registrations.get('video_generate')
  assert.ok(spec.inject().sessions == null, '服务未到时为空')
  const service = { binding: id => ({ session: { prompt: async () => ({ ok: true }) } }) }
  sessionsCallback({ sessions: service })
  assert.equal(spec.inject().sessions, service, '后到服务更新引用')
  assert.equal(registrations.size, MEDIA_TOOL_KEYS.length, '没有重复注册键')
})

// ===== 媒体自动化开关（全局硬闸 + 渠道显式许可）=====

function fixtureMediaSettings({ caps = {}, config = {}, automation = {}, mountGate = [] } = {}) {
  const { module, react, providerById, providers } = loadClient()
  // 先清空真实规格的媒体能力，确保「无能力」fixture 不会受主仓声明影响。
  for (const provider of providers) if (provider.caps) delete provider.caps.media
  // fixture caps：真实规格由主仓 channel-specs 声明，集成后补真实断言。
  for (const [id, media] of Object.entries(caps)) providerById(id).caps.media = media
  // 账号绑定媒体渠道的名单闸门（真实 TRAE / WorkBuddy 已声明）。
  for (const id of mountGate) providerById(id).caps.mediaMountedGate = true
  const host = hostFixture()
  const writes = []
  let current = { ...config }
  host.overrides.set('settings.snapshot', async () => ({ ok: true, value: { cursor: 'media-ui', entries: {
    'automation/automation.status': { value: { config: current, ...automation }, at: 100 },
  } } }))
  host.overrides.set('automation.setConfig', async payload => {
    writes.push(JSON.parse(JSON.stringify(payload)))
    if (payload.provider) {
      const { provider, ...patch } = payload
      current = { ...current, providers: { ...current.providers, [provider]: { ...current.providers?.[provider], ...patch } } }
    } else current = { ...current, ...payload }
    return { ok: true, value: { config: current } }
  })
  let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(spec, view) {
    if (spec.name !== 'settings.section') return
    if (spec.id === 'unified-router') Settings = view
  } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const renderExtensions = () => {
    let tree = render()
    const tab = treeNodes(tree).find(node => node.props.id === 'eac-settings-tab-extensions')
    if (tab.props['aria-selected'] !== true) { tab.props.onClick(); tree = render() }
    return tree
  }
  return { react, render, renderExtensions, writes }
}

test('automationFrom 收编 audioTools/videoGeneration：默认关、显式开、分渠道许可、readError fail-closed', async () => {
  const { module } = loadClient()
  const host = hostFixture()
  let config = {}
  host.overrides.set('settings.snapshot', async () => ({ ok: true, value: { cursor: 'media-1', entries: {
    'automation/automation.status': { value: { config }, at: 100 },
  } } }))
  const store = module.createRouterStore(host.call, 'agnes')
  try {
    await store.readHostSnapshots()
    let automation = store.getSnapshot().automation
    assert.equal(automation.config.audioTools, false, '缺省按关')
    assert.equal(automation.config.videoGeneration, false)
    config = { audioTools: true, videoGeneration: true, providers: { agnes: { audioTools: true, videoGeneration: false }, unisound: { audioTools: 'yes' } } }
    await store.readHostSnapshots()
    automation = store.getSnapshot().automation
    assert.equal(automation.config.audioTools, true)
    assert.equal(automation.config.videoGeneration, true)
    // store 在 vm 沙箱中创建对象（跨 realm 原型），用形状断言而非 deepStrictEqual。
    assert.deepEqual(JSON.parse(JSON.stringify(automation.config.providers.agnes)), { audioTools: true, videoGeneration: false })
    assert.equal(automation.config.providers.unisound, undefined, '错型布尔不收编')
    config = { readError: true, audioTools: true, videoGeneration: true }
    await store.readHostSnapshots()
    automation = store.getSnapshot().automation
    assert.equal(automation.config.readError, true)
    assert.equal(automation.config.audioTools, false, 'readError 时付费媒体硬闸按关')
    assert.equal(automation.config.videoGeneration, false)
  } finally { store.dispose() }
})

test('全局设置媒体行按能力显隐：语音/视频硬闸写入全局值', async () => {
  const globalPanel = tree => treeNodes(tree).find(n => n.props.id === 'eac-extension-panel-tools')
  const switchLabels = tree => treeNodes(globalPanel(tree)).filter(n => n.props.role === 'switch').map(n => n.props['aria-label'])
  // 没有任何媒体能力声明时不渲染死开关。
  const plain = fixtureMediaSettings({ config: {} })
  plain.renderExtensions(); await tick()
  assert.ok(!switchLabels(plain.renderExtensions()).includes('语音能力'))
  assert.ok(!switchLabels(plain.renderExtensions()).includes('视频生成'))
  plain.react.dispose()

  const { renderExtensions, writes, react } = fixtureMediaSettings({ caps: { unisound: { audio: true }, agnes: { video: true } }, config: {} })
  renderExtensions(); await tick()
  const labels = switchLabels(renderExtensions())
  assert.ok(labels.includes('语音能力'), '有音频能力声明才显示语音硬闸')
  assert.ok(labels.includes('视频生成'), '有视频能力声明才显示视频硬闸')
  const globalSwitch = label => treeNodes(globalPanel(renderExtensions())).find(n => n.props.role === 'switch' && n.props['aria-label'] === label)
  assert.equal(globalSwitch('语音能力').props['aria-checked'], false)
  assert.equal(globalSwitch('视频生成').props['aria-checked'], false)
  globalSwitch('语音能力').props.onClick()
  await tick()
  assert.deepEqual(writes.at(-1), { audioTools: true })
  assert.equal(globalSwitch('语音能力').props['aria-checked'], true)
  globalSwitch('视频生成').props.onClick()
  await tick()
  assert.deepEqual(writes.at(-1), { videoGeneration: true })
  assert.equal(globalSwitch('视频生成').props['aria-checked'], true)
  react.dispose()
})

test('渠道媒体行三档未授权/允许/禁止；允许仍受全局硬闸控制', async () => {
  const { render, writes, react } = fixtureMediaSettings({ caps: { agnes: { video: true } }, config: { videoGeneration: false } })
  render(); await tick()
  treeNodes(render()).find(n => n.props['aria-label'] === '切换到 Agnes').props.onClick()
  await tick()
  treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
  const row = () => treeNodes(render()).find(n => n.props.className === 'eac-row-item' && treeNodes(n).some(c => c.props.className === 'eac-row-name' && c.children[0] === '视频生成'))
  assert.ok(row(), '声明视频能力的渠道显示媒体许可行')
  const tiers = () => treeNodes(row()).filter(n => n.props.className === 'eac-tier')
  assert.deepEqual(tiers().map(n => n.children[0]), ['未授权', '允许', '禁止'])
  assert.equal(tiers().find(n => n.props['aria-pressed'])?.children[0], '未授权', '缺省未授权')
  assert.match(mediaTextOf(row()), /全局硬闸/)
  tiers().find(n => n.children[0] === '允许').props.onClick()
  await tick()
  assert.deepEqual(writes.at(-1), { provider: 'agnes', videoGeneration: true })
  assert.match(mediaTextOf(row()), /全局硬闸未开启，暂不生效/)
  tiers().find(n => n.children[0] === '禁止').props.onClick()
  await tick()
  assert.deepEqual(writes.at(-1), { provider: 'agnes', videoGeneration: false })
  assert.match(mediaTextOf(row()), /已禁止新建任务/)
  tiers().find(n => n.children[0] === '未授权').props.onClick()
  await tick()
  assert.deepEqual(writes.at(-1), { provider: 'agnes', videoGeneration: null })
  react.dispose()

  // 全局硬闸开启 + 渠道允许：如实说明可新建任务。
  const on = fixtureMediaSettings({ caps: { agnes: { video: true } }, config: { videoGeneration: true, providers: { agnes: { videoGeneration: true } } } })
  on.render(); await tick()
  treeNodes(on.render()).find(n => n.props['aria-label'] === '切换到 Agnes').props.onClick()
  await tick()
  treeNodes(on.render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
  const onRow = treeNodes(on.render()).find(n => n.props.className === 'eac-row-item' && treeNodes(n).some(c => c.props.className === 'eac-row-name' && c.children[0] === '视频生成'))
  assert.match(mediaTextOf(onRow), /全局硬闸开启，可新建任务/)
  assert.equal(treeNodes(onRow).filter(n => n.props.className === 'eac-tier').find(n => n.props['aria-pressed'])?.children[0], '允许')
  on.react.dispose()
})

test('有效媒体名单：automationFrom 逐模态收编并丢弃未知 id，来源缺席 / 错型按空', async () => {
  const { module } = loadClient()
  const host = hostFixture()
  const serve = value => host.overrides.set('settings.snapshot', async () => ({ ok: true, value: { cursor: 'media-list', entries: {
    'automation/automation.status': { value, at: 100 },
  } } }))
  const store = module.createRouterStore(host.call, 'agnes')
  const empty = { image: [], audio: [], video: [] }
  try {
    serve({ config: {}, mediaProviders: { image: ['agnes', 'bailian'], audio: 'agnes', video: ['agnes', 'not-a-channel', 7] } })
    await store.readHostSnapshots()
    // 状态对象由客户端所在的 vm 上下文创建，先做 JSON 往返再比较（避免跨 realm 原型差异）。
    assert.deepEqual(JSON.parse(JSON.stringify(store.getSnapshot().automation.mediaProviders)), { image: ['agnes', 'bailian'], audio: [], video: ['agnes'] },
      '只收编客户端认识的渠道 id；错型的模态按空')
    for (const [label, value] of [
      ['来源缺席（旧宿主 / 旧快照）', { config: {} }],
      ['来源为 null', { config: {}, mediaProviders: null }],
      ['来源错型', { config: {}, mediaProviders: 'agnes' }],
    ]) {
      serve(value)
      await store.readHostSnapshots()
      assert.deepEqual(JSON.parse(JSON.stringify(store.getSnapshot().automation.mediaProviders)), empty, label)
    }
  } finally { store.dispose() }
})

test('账号绑定渠道的媒体许可行按有效名单显隐：对应模态已挂载才出现，名单为空 / 缺席一律隐藏（fail-closed）', async () => {
  // 只在渠道分区的面板内找，且认「未授权 / 允许 / 禁止」三档控件：全局设置里的同名硬闸行是开关，不算。
  const row = (tree, name) => {
    const body = treeNodes(tree).find(n => n.props.role === 'tabpanel' && n.props.id === 'eac-panel-advanced')
    return treeNodes(body).find(n => n.props.className === 'eac-row-item'
      && treeNodes(n).some(c => c.props.className === 'eac-row-name' && c.children[0] === name)
      && treeNodes(n).some(c => c.props.className === 'eac-tier'))
  }
  const open = async (ui, label) => {
    ui.render(); await tick()
    treeNodes(ui.render()).find(n => n.props['aria-label'] === label).props.onClick()
    await tick()
    treeNodes(ui.render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
    return ui.render()
  }
  const caps = { agnes: { audio: true, video: true } }
  for (const [label, automation, video, audio] of [
    ['名单缺席（旧宿主 / 旧快照）', {}, false, false],
    ['名单为空（未挂载）', { mediaProviders: { image: [], audio: [], video: [] } }, false, false],
    ['名单不含本渠道', { mediaProviders: { video: ['bailian'], audio: ['bailian'] } }, false, false],
    ['名单只确认视频已挂载', { mediaProviders: { video: ['agnes'] } }, true, false],
    ['名单确认视频与音频已挂载', { mediaProviders: { video: ['agnes'], audio: ['agnes'] } }, true, true],
  ]) {
    const ui = fixtureMediaSettings({ caps, config: {}, automation, mountGate: ['agnes'] })
    try {
      const tree = await open(ui, '切换到 Agnes')
      assert.equal(!!row(tree, '视频生成'), video, `${label}：视频许可行`)
      assert.equal(!!row(tree, '语音能力'), audio, `${label}：语音许可行按自己的模态独立判断`)
    } finally { ui.react.dispose() }
  }
  // 名单闸门打开期间行隐藏，不会留下可点的写入口；名单到位后恢复的三档行仍可正常写入。
  const ui = fixtureMediaSettings({ caps, config: {}, automation: { mediaProviders: { video: ['agnes'] } }, mountGate: ['agnes'] })
  try {
    const tree = await open(ui, '切换到 Agnes')
    treeNodes(row(tree, '视频生成')).find(n => n.props.className === 'eac-tier' && n.children[0] === '允许').props.onClick()
    await tick()
    assert.deepEqual(ui.writes.at(-1), { provider: 'agnes', videoGeneration: true })
  } finally { ui.react.dispose() }
})

test('WorkBuddy 的媒体能力位探针前保持关闭：只声明名单闸门，设置页不出现媒体许可行', async () => {
  const { providerById } = loadClient()
  assert.equal(providerById('workbuddy').caps.media, undefined, '未完成真实探针前不声明 caps.media')
  assert.equal(providerById('workbuddy').caps.mediaMountedGate, true, '媒体许可行受有效名单闸门约束')
  assert.equal(providerById('trae').caps.media, undefined, 'TRAE 只做账号签到')
})

test('媒体卡样式覆盖变量作用域、亮暗、窄屏、forced-colors 与 reduced-motion', () => {
  // 变量作用域：媒体卡根类与图片卡一样进入 :where() 令牌列表（特异度 0，主题可覆盖）。
  assert.match(source, /:where\(\.eac-settings,\.eac-context-pill,\.eac-quota-pill,\.eac-quota-popover,\.eac-image-result,\.eac-media-result\)\{/)
  assert.match(source, /@media\(prefers-color-scheme:dark\)\{\s*:where\([^)]*\.eac-media-result\)/)
  assert.match(source, /\[data-theme=dark\][^{]*\.eac-media-result/)
  assert.match(source, /\[data-theme=light\][^{]*\.eac-media-result/)
  assert.match(source, /@media\(prefers-reduced-motion:reduce\)\{[^}]*\.eac-media-result/)
  // 窄屏（会话流里没有 eac 容器，用视口查询）与 forced-colors。
  assert.match(source, /@media \(max-width:640px\)\{[\s\S]*?\.eac-media-result\{max-width:100%\}/)
  assert.match(source, /@media\(forced-colors:active\)\{[\s\S]*?\.eac-media-status\{border-color:CanvasText/)
  // 颜色与间距只走令牌。
  assert.match(source, /\.eac-media-result\{[^}]*color:var\(--eac-text\)/)
  assert.match(source, /\.eac-media-warning\{[^}]*var\(--eac-warn\)/)
  assert.match(source, /\.eac-media-video\{[^}]*border:1px solid var\(--eac-border\)/)
})

test('样式模板字面量内部不得出现反引号（会让 CSS 提前闭合、后面的片段被当 JS 执行）', () => {
  const styles = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')
  const TICK = String.fromCharCode(96) // 反引号：本文件里不直接写它，避免自己也踩同一个坑
  const body = styles.slice(styles.indexOf(TICK) + 1, styles.lastIndexOf(TICK))
  assert.ok(body.length > 1000, 'styles.js 结构变了，先修这条断言')
  assert.equal(body.split(TICK).length - 1, 0, 'CLIENT_STYLES 模板体内不能有反引号（包含注释）')
  assert.match(body, /\.eac-switch::before\{[^}]*inset:-3px 0/, '开关扩大触控热区但不改变视觉尺寸')
  const popover = body.match(/\.eac-quota-popover\{[^}]*\}/)?.[0] ?? ''
  assert.doesNotMatch(popover, /color-scheme\s*:\s*light/, '额度浮层不得用高特异度亮色规则压过系统暗色')
})

test('转接与额度样式收敛到设计令牌，不在业务组件里写内联几何', () => {
  const styles = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')
  const panels = readFileSync(new URL('../src/client/panels-core.js', import.meta.url), 'utf8')
  const body = styles.slice(styles.indexOf(String.fromCharCode(96)) + 1, styles.lastIndexOf(String.fromCharCode(96)))
  assert.match(body, /\.eac-relay-frame\{[^}]*var\(--eac-border\)/)
  assert.match(body, /\.eac-console-frame\{[^}]*background:var\(--eac-surface\)/)
  assert.doesNotMatch(body, /\.eac-quota-status\{[^}]*#[0-9a-f]/i)
  assert.doesNotMatch(body, /\.eac-quota-footer \.eac-button\{[^}]*#[0-9a-f]/i)
  assert.doesNotMatch(panels, /className: 'eac-relay[^']*'[^}]*style:/)
  assert.doesNotMatch(panels, /className: 'eac-console-frame'[^}]*style:/)
})

test('模型只有内部代号时也要有人话名（Qoder CN 的 qmodel/qfmodel 这类 id）', () => {
  const { module, react } = loadClient()
  for (const [id, name] of [['qmodel_38max', 'Qwen 3.8 Max'], ['qfmodel', 'Qwen 3.8 Flash'], ['dfmodel', 'DeepSeek Flash'], ['kmodel_latest', 'Kimi K3.1 Pro'], ['mmodel', 'MiniMax M3.1 Flash']]) {
    assert.equal(module.filterModels([{ id, name: id }], name).length, 1, `${id} 缺少兜底显示名`)
  }
  react.dispose()
})

test('亮暗主题使用语义变量，成功读取不占提示位且操作反馈可关闭', async () => {
  assert.match(source, /@media\(prefers-color-scheme:dark\)/)
  assert.match(source, /\[data-theme=dark\]/)
  assert.match(source, /\[data-theme=light\]/)
  assert.match(source, /--eac-surface:var\(--dsw-alias-bg-layer-1/)
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_path, _service, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  let tree = render()
  assert.equal(treeNodes(tree).find(n => n.props.className === 'eac-notice'), undefined)
  const header = treeNodes(tree).find(n => n.props.className === 'eac-header-actions')
  assert.equal(treeNodes(header).find(n => n.props.className === 'eac-status-chip').props['data-tone'], 'success')
  assert.equal(treeNodes(tree).find(n => n.props.id === 'eac-tab-models').props['aria-selected'], true)
  treeNodes(tree).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
  tree = render()
  treeNodes(tree).find(n => n.props.className === 'eac-switch' && n.props['aria-label'] === '参与自动选号 账号 A').props.onClick()
  await tick()
  tree = render()
  const notice = treeNodes(tree).find(n => n.props.className === 'eac-notice')
  assert.ok(treeNodes(notice).some(n => n.children.includes('账号设置已保存。')))
  treeNodes(notice).find(n => n.props.className === 'eac-notice-close').props.onClick()
  assert.equal(treeNodes(render()).find(n => n.props.className === 'eac-notice'), undefined)
  react.dispose()
})

test('账号页手动刷新额度：等待采集和快照读取，按额度结果给出提示', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  const refreshCalls = []
  let quotaRead = null
  host.overrides.set('settings.refresh', async payload => {
    refreshCalls.push(payload)
    return { ok: true, value: null }
  })
  host.overrides.set('settings.snapshot', async () => ({ ok: true, value: quotaRead ? await quotaRead.promise : { cursor: 'initial', entries: {} } }))
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  let tree = render()
  treeNodes(tree).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
  tree = render()
  const refreshButton = tree => treeNodes(tree).find(n => n.props['aria-label'] === '刷新额度')
  quotaRead = deferred()
  refreshButton(tree).props.onClick()
  await tick()
  assert.equal(refreshButton(render()).props.disabled, true)
  // store 在 vm 沙箱中创建 payload（跨 realm 原型），用形状断言而非 deepStrictEqual。
  assert.deepEqual(JSON.parse(JSON.stringify(refreshCalls)), [{ provider: 'raccoon', wait: true }], '手动刷新要等待宿主采集')

  const at = Date.now(), value = { accounts: [{ accountId: 'raccoon-a', balance: { total: 2468 }, updatedAt: at }] }
  const result = (cursor, stale, value) => ({ cursor, entries: { 'raccoon/credits.balances': { at, value, stale } } })
  const hasText = (tree, text) => treeNodes(tree).some(n => n.children.includes(text))
  const notice = () => treeNodes(render()).find(n => n.props.className === 'eac-notice')
  quotaRead.resolve(result('fresh', false, value))
  await tick()
  assert.ok(hasText(notice(), '额度已更新。'))
  assert.ok(hasText(render(), '2,468'))

  quotaRead = deferred()
  refreshButton(render()).props.onClick()
  quotaRead.resolve(result('stale', true, value))
  await tick()
  assert.ok(hasText(notice(), '额度刷新失败，显示上次结果。'))
  assert.ok(hasText(render(), '2,468'))
  assert.ok(hasText(render(), '上次余额'))

  quotaRead = deferred()
  refreshButton(render()).props.onClick()
  quotaRead.resolve(result('partial', false, { accounts: [...value.accounts, { accountId: 'raccoon-b', balance: null, error: '余额读取失败' }] }))
  await tick()
  assert.ok(hasText(notice(), '部分账号额度读取失败。'))
  react.dispose()
})

test('已有目录时，账号读取失败不会把模型搜索无结果显示为读取失败', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const find = (key, value) => treeNodes(render()).find(n => n.props[key] === value)
  render(); await tick()
  assert.ok(find('title', 'raccoon-m0'))
  host.overrides.set('account.list', async () => ({ ok: false }))
  find('id', 'eac-tab-accounts').props.onClick()
  find('aria-label', '刷新渠道与账号').props.onClick()
  await tick()
  const notice = find('className', 'eac-notice')
  assert.ok(treeNodes(notice).some(n => n.children.includes('读取失败，点「刷新渠道」重试。')))
  find('id', 'eac-tab-models').props.onClick()
  find('aria-label', '搜索全部模型').props.onChange({ target: { value: 'unknown-model' } })
  const empty = treeNodes(find('id', 'eac-panel-models')).filter(node => node.props.className === 'eac-empty')
  // 分组渠道搜不到时只在最上面说一次，不在每个分组里重复。
  assert.deepEqual(empty.map(node => node.children[0]), ['没有匹配的模型。'])
  react.dispose()
})

test('账号紧凑列表：两个账号同时可见，点「管理」展开后表单用 provider:accountId 独立 key', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_path, _service, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  let tree = render()
  treeNodes(tree).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
  tree = render()
  // 紧凑列表：不展开也能同时看到两个账号。
  const names = treeNodes(tree).filter(n => n.props.className === 'eac-row-name').map(n => n.children.join(''))
  assert.deepEqual(names, ['账号 A', '账号 B'])
  // 默认不渲染表单。
  assert.equal(treeNodes(tree).find(n => typeof n.type === 'function' && n.type.name === 'AccountForm'), undefined)
  // 点第一个账号的 ⋯ 才出表单。
  const more = treeNodes(tree).filter(n => n.props.className === 'eac-more')[0]
  more.props.onClick()
  tree = render()
  const detail = treeNodes(tree).find(n => n.props.className === 'eac-row-more')
  assert.equal(detail.props.id, more.props['aria-controls'], '展开按钮与详情区域有可访问的关联')
  const form = treeNodes(tree).find(n => typeof n.type === 'function' && n.type.name === 'AccountForm')
  assert.equal(form.props.key, 'raccoon:raccoon-a')
  react.dispose()
})

test('行内账号开关只更新启用状态，不清掉未保存备注草稿', () => {
  const anchor = "  return { name: 'dsh-unified-router',"
  const client = source.replace(anchor, "  return { __accountForm: AccountForm, name: 'dsh-unified-router',")
  const { module, react } = loadClient(reactHarness(), {}, client)
  const Form = module.__accountForm
  let props = { account: { id: 'a', nickname: '远端备注', enabled: true }, disabled: false, save: async () => true }
  const render = () => { react.begin(); const tree = Form(props); react.flush(); return tree }
  const settleRender = () => { render(); return render() }
  const nicknameInput = tree => treeNodes(tree).find(node => node.type === 'input' && node.props.type === 'text')
  const enabledInput = tree => treeNodes(tree).find(node => node.type === 'input' && node.props.type === 'checkbox')
  try {
    nicknameInput(settleRender()).props.onChange({ target: { value: '未保存草稿' } })
    props = { ...props, account: { ...props.account, enabled: false } }
    let tree = settleRender()
    assert.equal(nicknameInput(tree).props.value, '未保存草稿')
    assert.equal(enabledInput(tree).props.checked, false)

    props = { ...props, account: { ...props.account, nickname: '新的远端备注' } }
    tree = settleRender()
    assert.equal(nicknameInput(tree).props.value, '新的远端备注', '远端昵称真正变化时才重置草稿')

    const emoji41 = '😀'.repeat(41)
    nicknameInput(tree).props.onChange({ target: { value: emoji41 } })
    tree = settleRender()
    assert.equal(nicknameInput(tree).props.maxLength, undefined, '不能使用按 UTF-16 计数的原生 maxLength')
    assert.equal(nicknameInput(tree).props.value, emoji41, '41 个 emoji 是 41 个码点，不能被截成 40')
    nicknameInput(tree).props.onChange({ target: { value: '😀'.repeat(81) } })
    tree = settleRender()
    assert.equal(nicknameInput(tree).props.value, '😀'.repeat(80), '超过 80 个码点时才截断')
  } finally { react.dispose() }
})

test('账号备注保存→快照回读→再次打开表单保持 41 个 emoji', async () => {
  const { module, providerById } = loadClient(); const host = hostFixture()
  host.overrides.set('workbuddy.snapshot', async () => workbuddySnapshot([accountRow('workbuddy-aaaaaaaa', '甲')]))
  host.overrides.set('workbuddy.models', async () => ({ ok: true, value: { models: [] } }))
  host.overrides.set('workbuddy.updateAccount', async payload => ({ ok: true, value: { name: payload.patch.nickname, enabled: payload.patch.enabled } }))
  const store = module.createRouterStore(host.call, 'workbuddy')
  try {
    await store.load('workbuddy')
    const emoji41 = '😀'.repeat(41)
    assert.equal(await store.workbuddyUpdateAccount('workbuddy-aaaaaaaa', emoji41, true), true)
    host.overrides.set('workbuddy.snapshot', async () => workbuddySnapshot([
      accountRow('workbuddy-aaaaaaaa', '甲', { name: emoji41 }),
    ]))
    assert.equal(await store.load('workbuddy', false, true), true)
    const view = providerById('workbuddy').accounts(store.getSnapshot())
    assert.equal(view.rows[0].form.account.nickname, emoji41)
    assert.equal(Array.from(view.rows[0].form.account.nickname).length, 41)
  } finally { store.dispose() }
})

test('状态灯使用真实配色档；状态未知时渠道开关禁用且文案与动作不相反', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const byText = (tree, text) => treeNodes(tree).filter(n => n.type === 'button' && n.children.includes(text))
  render(); await tick()
  // Raccoon 家族卡的渠道分区是两个「模型提供方」开关；「关闭渠道」开关是单渠道
  // （Qoder 中国版）的形状，先切过去再断言。
  treeNodes(render()).find(n => n.props['aria-label'] === '切换到 Qoder 中国版').props.onClick()
  await tick()
  let tree = render()
  // 运行中：绿色档（CSS 只定义了 success/warn，旧实现的 is-on 没有配色）。
  assert.equal(treeNodes(tree).find(n => n.props.className === 'eac-status-chip').props['data-tone'], 'success')
  // 账号页只有一个余额刷新入口，不再有第二个重复按钮。
  treeNodes(tree).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
  tree = render()
  assert.equal(byText(tree, '刷新额度').length, 1)
  assert.equal(byText(tree, '刷新渠道').length, 1, '页头只负责渠道信息；额度刷新在账号分区')
  // 渠道启停统一在「渠道」分区：切过去再断言。
  const toAdvanced = () => { const tab = treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced'); tab.props.onClick(); return render() }
  tree = toAdvanced()
  assert.equal(treeNodes(tree).find(n => n.props['aria-label'] === '模型提供方').props.disabled, false)
  assert.equal(byText(treeNodes(tree).find(n => n.props.id === 'eac-panel-advanced'), '重新读取').length, 0,
    '渠道分区不重复提供页头已有的渠道刷新')
  // 状态读不到：按钮禁用，避免显示「打开渠道」却发出关闭指令。
  host.overrides.set('provider.status', async () => ({ ok: true, value: { statuses: {} } }))
  byText(tree, '刷新渠道')[0].props.onClick()
  await tick(); tree = toAdvanced()
  const chip = treeNodes(tree).find(n => n.props.className === 'eac-status-chip')
  assert.equal(chip.props['data-tone'], undefined)
  assert.equal(chip.children.includes('状态未知'), true)
  assert.equal(treeNodes(tree).find(n => n.props['aria-label'] === '模型提供方').props.disabled, true)
  react.dispose()
})

test('渠道卡片按 Agent / API 分组排布：普通 API 与 Plan 独立，Raccoon 仍只占一张卡片', async () => {
  const { module, react } = loadClient(undefined, {
    localStorage: { getItem: key => key === 'eac-unified-router-last-provider' ? 'doubaowork' : null },
  }); const host = hostFixture(); let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  const tree = render()
  const groups = treeNodes(tree).filter(n => n.props?.className === 'eac-provider-group')
  assert.deepEqual(groups.map(g => g.props['data-group']), ['agent', 'api'])
  const tabs = treeNodes(tree).filter(n => typeof n.props['aria-label'] === 'string' && n.props['aria-label'].startsWith('切换到 '))
assert.deepEqual(groups.map(group => treeNodes(group).filter(n => n.props?.className === 'eac-provider').length), [8, 12])
  assert.deepEqual(tabs.map(n => n.props['aria-label'].replace('切换到 ', '')), [
    'Raccoon', 'Qoder 中国版', 'TRAE', 'WorkBuddy', 'CodeArts', '千问办公', 'MiniMax Code', 'QuWork',
    '商汤 Token Plan', 'Agnes', '云知声', '千帆 Token Plan', '阿里云百炼', 'Step Plan', '蚂蚁数科 Token Plan',
    'StepFun API · 按量', '千帆 API · 按量', '百炼 API · 按量', '白鹿 OpenAPI', '天翼 AI',
  ])
  assert.equal(tabs[0].props['aria-selected'], true)
  assert.ok(tabs.every(tab => tab.props['aria-controls'] === 'eac-provider-workspace'))
  const workspace = treeNodes(render()).find(n => n.props.id === 'eac-provider-workspace')
  assert.equal(workspace.props.role, 'tabpanel')
  assert.equal(workspace.props['aria-labelledby'], tabs[0].props.id)

  const store = module.createRouterStore(host.call)
  try {
    await store.load('raccoon')
    // 「一键领取每日额度」走 `credits.claimAll`，Raccoon 没有该端点 → 客户端按
    // `dailyReward: false` 直接短路。**签到是另一条路**（`autoCheckin` 能力位 →
    // automation 的 checkin 任务），两者不可共用一个标志。
    assert.equal(await store.claim(), false)
    assert.equal(host.calls.filter(c => c.method === 'credits.claimAll').length, 0)
    // 登录奖励按家族放行，且带**账号所在池**的 provider 与账号 id。
    store.select('raccoon-a')
    await store.onboarding()
    const claim = host.calls.find(c => c.method === 'automation.run')
    assert.equal(claim.payload.provider, 'raccoon')
    assert.equal(claim.payload.accountId, 'raccoon-a')
    await store.queryAutomationTask('raccoon', 'claimRewards', 'raccoon-a')
    assert.equal(host.calls.filter(c => c.method === 'automation.run').length, 1)
    assert.equal(host.calls.find(c => c.method === 'automation.query').payload.mode, 'claimRewards')

    // 签到是**独立能力位**：Raccoon 1.3.0 起每日积分改为手动领取（客户端要过
    // 阿里云滑块，插件不代做），所以渠道分区**不再**出现「自动每日签到」三选一；
    // 一键领取入口仍由 `dailyReward: false` 关掉。
    treeNodes(render()).find(n => n.props['aria-label'] === '切换到 Raccoon').props.onClick()
    await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced')?.props.onClick()
    await tick()
    const channel = treeNodes(render()).find(n => n.props.id === 'eac-panel-advanced')
    const checkin = treeNodes(channel).find(n => n.props.role === 'group' && n.props['aria-label'] === '自动每日签到')
    assert.equal(checkin, undefined, 'Raccoon 不做自动签到，不应出现该分组')
    // 2026-12-13 用户决定：小浣熊每日积分改在官方 App 领取，插件内不提供任何
    // 领取入口（转接或外链），也不参与自动签到调度。
    const raccoonCaps = loadClient().providerById('raccoon').caps
    assert.equal(raccoonCaps.autoCheckin, false)
    assert.equal(raccoonCaps.claimRelay, undefined)
    assert.equal(raccoonCaps.claimPageUrl, undefined)
  } finally { store.dispose(); react.dispose() }
})

test('渠道分组可折叠：默认只展开当前渠道所在组，标题按钮暴露状态且卡片不卸载', async () => {
  // 手机窄屏 19 张卡全铺开占近十行：首屏只展开当前渠道（默认 raccoon → Agent）所在组，
  // API 组收起。折叠只加 hidden、不卸载卡片，元素树里仍能找到并程序触发任意卡片。
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const groupList = (tree, id) => treeNodes(tree).find(n => n.props?.id === `eac-provider-group-${id}-list`)
  const groupToggle = (tree, id) => treeNodes(tree).find(n => n.type === 'button' && n.props?.['aria-controls'] === `eac-provider-group-${id}-list`)
  try {
    render(); await tick()
    const tree = render()
    assert.equal(groupList(tree, 'agent').props.hidden, undefined, '当前渠道所在的 Agent 组默认展开')
    assert.equal(groupToggle(tree, 'agent').props['aria-expanded'], true)
    assert.equal(groupList(tree, 'api').props.hidden, true, '非当前组（API）默认收起以缩短首屏')
    assert.equal(groupToggle(tree, 'api').props['aria-expanded'], false)
    assert.equal(groupToggle(tree, 'api').props['aria-controls'], 'eac-provider-group-api-list')
    assert.equal(groupList(tree, 'api').props.role, 'tablist')
// 折叠只切换 hidden：20 张卡片全部保留，卡片自身的 aria-controls 仍指向工作区。
    const cards = treeNodes(tree).filter(n => typeof n.props?.['aria-label'] === 'string' && n.props['aria-label'].startsWith('切换到 '))
    assert.equal(cards.length, 20)
    assert.ok(cards.every(card => card.props['aria-controls'] === 'eac-provider-workspace'))
    // 标题按钮的可访问名与可见文本一致：组名 + 卡片数（WCAG 2.5.3 标签包含可见文本）。
    const apiToggle = groupToggle(tree, 'api')
    assert.ok(treeNodes(apiToggle).some(n => n.props?.className === 'eac-provider-group-name' && n.children.includes('API')))
    assert.ok(treeNodes(apiToggle).some(n => n.props?.className === 'eac-provider-group-count' && n.children.includes('12')))
  } finally { react.dispose() }
})

test('点击分组标题切换折叠并持久化，再次点击恢复', async () => {
  const cells = new Map()
  const localStorage = {
    getItem: key => cells.has(key) ? cells.get(key) : null,
    setItem: (key, value) => { cells.set(key, String(value)) },
    removeItem: key => { cells.delete(key) },
  }
  const { module, react } = loadClient(undefined, { localStorage }); const host = hostFixture(); let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const groupList = (tree, id) => treeNodes(tree).find(n => n.props?.id === `eac-provider-group-${id}-list`)
  const groupToggle = (tree, id) => treeNodes(tree).find(n => n.type === 'button' && n.props?.['aria-controls'] === `eac-provider-group-${id}-list`)
  const KEY = 'eac-unified-router-collapsed-groups-v1'
  try {
    render(); await tick()
    let tree = render()
    // 默认 API 组收起；点标题展开并写入显式偏好。
    groupToggle(tree, 'api').props.onClick()
    tree = render()
    assert.equal(groupList(tree, 'api').props.hidden, undefined)
    assert.equal(groupToggle(tree, 'api').props['aria-expanded'], true)
    assert.equal(JSON.parse(cells.get(KEY)).api, false)
    // 再点一次重新收起，偏好同步翻转。
    groupToggle(tree, 'api').props.onClick()
    tree = render()
    assert.equal(groupList(tree, 'api').props.hidden, true)
    assert.equal(groupToggle(tree, 'api').props['aria-expanded'], false)
    assert.equal(JSON.parse(cells.get(KEY)).api, true)
  } finally { react.dispose() }
})

test('已保存的分组偏好覆盖默认：非当前组可保持展开，当前组也可保持收起', async () => {
  const KEY = 'eac-unified-router-collapsed-groups-v1'
  const scenarios = [
    { saved: { api: false }, group: 'api', expectedHidden: undefined, note: '显式展开优先于「非当前组默认收起」' },
    { saved: { agent: true }, group: 'agent', expectedHidden: true, note: '显式折叠当前渠道所在组也被尊重' },
  ]
  for (const scenario of scenarios) {
    const cells = new Map([[KEY, JSON.stringify(scenario.saved)]])
    const localStorage = {
      getItem: key => cells.has(key) ? cells.get(key) : null,
      setItem: (key, value) => { cells.set(key, String(value)) },
    }
    const { module, react } = loadClient(undefined, { localStorage }); const host = hostFixture(); let Settings
    const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
    module.apply(ctx)
    const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
    const groupList = (tree, id) => treeNodes(tree).find(n => n.props?.id === `eac-provider-group-${id}-list`)
    try {
      render(); await tick()
      const tree = render()
      assert.equal(groupList(tree, scenario.group).props.hidden, scenario.expectedHidden, scenario.note)
    } finally { react.dispose() }
  }
})

test('折叠组内的渠道被选中时自动展开该组并记住偏好', async () => {
  const cells = new Map()
  const localStorage = {
    getItem: key => cells.has(key) ? cells.get(key) : null,
    setItem: (key, value) => { cells.set(key, String(value)) },
  }
  const { module, react } = loadClient(undefined, { localStorage }); const host = hostFixture(); let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const groupList = (tree, id) => treeNodes(tree).find(n => n.props?.id === `eac-provider-group-${id}-list`)
  const groupToggle = (tree, id) => treeNodes(tree).find(n => n.type === 'button' && n.props?.['aria-controls'] === `eac-provider-group-${id}-list`)
  const KEY = 'eac-unified-router-collapsed-groups-v1'
  try {
    render(); await tick()
    let tree = render()
    assert.equal(groupList(tree, 'api').props.hidden, true)
    // hidden 不卸载卡片：直接触发 API 组的 Agnes 卡片（等价键盘穿越 / 程序选择）。
    treeNodes(tree).find(n => n.props['aria-label'] === '切换到 Agnes').props.onClick()
    await tick()
    tree = render()
    assert.equal(groupList(tree, 'api').props.hidden, undefined, '选中折叠组内渠道时自动展开')
    assert.equal(groupToggle(tree, 'api').props['aria-expanded'], true)
    assert.equal(JSON.parse(cells.get(KEY)).api, false)
    const workspace = treeNodes(tree).find(n => n.props.id === 'eac-provider-workspace')
    assert.equal(workspace.props['aria-labelledby'], 'eac-provider-agnes')
  } finally { react.dispose() }
})

test('分组折叠样式：hidden 真正隐藏网格，箭头随展开态旋转，触屏高度达标', () => {
  // .eac-providers{display:grid} 的作者样式会压过 UA 的 [hidden]{display:none}，必须显式隐藏。
  assert.match(source, /\.eac-providers\[hidden\]\{display:none\}/)
  assert.match(source, /\.eac-provider-group-title\{[^}]*width:100%[^}]*cursor:pointer/)
  assert.match(source, /\.eac-provider-group-toggle:hover\{/)
  assert.match(source, /\.eac-provider-group-toggle\[aria-expanded=false\] \.eac-provider-group-chevron\{[^}]*rotate\(-45deg\)/)
  assert.match(source, /@media \(pointer:coarse\)\{[\s\S]*?\.eac-provider-group-toggle\{min-height:36px\}/)
})

test('写操作后的自动重读不再重复查询余额且保留已查结果', async () => {
  const { module } = loadClient(); const host = hostFixture()
  const store = module.createRouterStore(host.call)
  try {
    await store.load()
    assert.equal(host.calls.filter(c => c.method === 'credits.balances').length, 1) // 进入渠道自动查一次
    await tick() // 自动查余额是后台请求，等它落地
    assert.ok(store.getSnapshot().balances.length > 0)
    await store.toggleModel('raccoon:raccoon-m2')
    assert.equal(host.calls.filter(c => c.method === 'credits.balances').length, 1) // 启停模型不重复打余额接口
    assert.ok(store.getSnapshot().balances.length > 0, '写操作后的重读保留已查余额，不清空成「待查询」')
    await store.load()
    assert.equal(host.calls.filter(c => c.method === 'credits.balances').length, 2) // 手动刷新仍会查
    await store.load('qodercn')
    assert.equal(store.getSnapshot().balances.some(b => b.accountId.startsWith('raccoon')), false, '切换渠道后不残留旧渠道余额')
  } finally { store.dispose() }
})

test('余额查询在途时写操作不中止它，结果落地后仍显示', async () => {
  const { module } = loadClient(); const host = hostFixture()
  const gate = deferred()
  host.overrides.set('credits.balances', () => gate.promise)
  const store = module.createRouterStore(host.call)
  try {
    await store.load()
    await tick()
    const pending = host.calls.find(c => c.method === 'credits.balances')
    assert.ok(pending, '进入渠道应发起余额查询')
    await store.toggleModel('raccoon:raccoon-m2') // 写操作触发后台重读
    assert.equal(pending.signal.aborted, false, '写操作不应中止在途的余额查询')
    assert.equal(store.getSnapshot().balances.length, 0, '余额未返回时保持空，不清成零')
    gate.resolve({ ok: true, value: { accounts: [{ accountId: 'raccoon-a', balance: { total: 7 } }] } })
    await tick(); await tick()
    assert.equal(store.getSnapshot().balances.length, 1)
    assert.equal(store.getSnapshot().balances[0].total, 7)
  } finally { store.dispose() }
})

test('登录成功但账号列表读取失败时提示未刷新', async () => {
  const { module } = loadClient(); const host = hostFixture()
  const store = module.createRouterStore(host.call)
  try {
    await store.load()
    await store.startLogin()
    host.overrides.set('account.list', async () => ({ ok: false }))
    await store.pollLogin()
    assert.match(store.getSnapshot().notice, /登录成功/)
    assert.match(store.getSnapshot().notice, /列表读取失败/)
    // 重读失败保留已展示的旧列表：清空配一句「登录成功」会让人误以为账号丢了。
    assert.ok(store.getSnapshot().accounts.length > 0, '重读失败不清空列表')
  } finally { store.dispose() }
})

test('账号池登录成功后的重读强制实时，首屏仍优先快照', async () => {
  const { module } = loadClient()
  const calls = []
  let loggedIn = false
  const oldAccount = { id: 'raccoon-a', provider: 'raccoon', nickname: '旧账号', enabled: true }
  const newAccount = { id: 'raccoon-new', provider: 'raccoon', nickname: '新登录账号', enabled: true }
  const rpc = async (method, payload) => {
    calls.push({ method, payload })
    if (method === 'account.list') {
      if (payload.snapshot) return { ok: true, value: { accounts: [oldAccount], snapshot: { at: 100, stale: false } } }
      return { ok: true, value: { accounts: loggedIn ? [oldAccount, newAccount] : [oldAccount] } }
    }
    if (method === 'provider.status') {
      const value = { statuses: { raccoon: { closed: false, accounts: { enabled: 1, total: 1 }, models: { total: 0 } } } }
      return { ok: true, value: payload.snapshot ? { ...value, snapshot: { at: 100, stale: false } } : value }
    }
    if (method === 'model.list' || method === 'model.params') {
      const value = method === 'model.list' ? { models: [], source: 'remote' } : { params: {} }
      return { ok: true, value: payload.snapshot ? { ...value, snapshot: { at: 100, stale: false } } : value }
    }
    if (method === 'account.create') return { ok: true, value: { accountId: 'raccoon-pending', loginUrl: 'http://127.0.0.1:3311/login?state=fixture' } }
    if (method === 'login.poll') { loggedIn = true; return { ok: true, value: { done: true, success: true } } }
    return { ok: true, value: {} }
  }
  const store = module.createRouterStore(rpc, 'raccoon')
  try {
    assert.equal(await store.load('raccoon'), true)
    assert.deepEqual(store.getSnapshot().accounts.map(account => account.id), ['raccoon-a'])
    assert.equal(calls.find(call => call.method === 'account.list').payload.snapshot, true, '首屏仍读宿主持久化快照')
    assert.equal(await store.startLogin(), true)
    assert.equal(await store.pollLogin(), true)
    assert.deepEqual(store.getSnapshot().accounts.map(account => account.id), ['raccoon-a', 'raccoon-new'])
    const accountReads = calls.filter(call => call.method === 'account.list')
    assert.equal(accountReads.at(-1).payload.snapshot, undefined, '登录后重读必须绕过旧快照')
  } finally { store.dispose() }
})

test('登录地址不可用时给出本地原因，不泄露地址本身', async () => {
  const { module } = loadClient(); const host = hostFixture()
  const store = module.createRouterStore(host.call)
  try {
    await store.load()
    host.overrides.set('account.create', async () => ({ ok: true, value: { accountId: 'raccoon-p', loginUrl: 'http://evil.test/login?token=SECRET' } }))
    assert.equal(await store.startLogin(), false)
    assert.match(store.getSnapshot().notice, /登录地址不可用/)
    assert.doesNotMatch(store.getSnapshot().notice, /SECRET|evil\.test/)
    assert.equal(store.getSnapshot().login, null)
  } finally { store.dispose() }
})

test('登录卡片提供复制链接按钮与本机地址提示', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick(); render()
  treeNodes(render()).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
  const storeButton = treeNodes(render()).find(n => n.type === 'button' && n.children.includes('添加账号'))
  storeButton.props.onClick()
  await tick()
  const tree = render()
  const copy = treeNodes(tree).find(n => n.type === 'button' && n.children.includes('复制链接'))
  assert.ok(copy, '等待授权卡片应有复制链接按钮')
  assert.ok(treeNodes(tree).some(n => typeof n.children?.[0] === 'string' && n.children[0].includes('127.0.0.1')), '本机 HTTP 登录应提示地址归属')
  // 测试环境没有剪贴板：走固定中文降级提示，不抛错。
  copy.props.onClick()
  await tick()
  const notice = treeNodes(render()).find(n => n.props.className === 'eac-notice')
  assert.match(JSON.stringify(notice), /复制失败/)
  react.dispose()
})

test('WorkBuddy 长轮询登录只锁登录域，不禁用复制链接与其它操作', async () => {
  const { module } = loadClient(); const host = hostFixture(); const gate = deferred()
  host.overrides.set('workbuddy.login', async () => gate.promise)
  host.overrides.set('workbuddy.snapshot', async () => ({ ok: true, value: { accounts: [], loginUrl: '' } }))
  host.overrides.set('workbuddy.models', async () => ({ ok: true, value: { models: [], source: 'fallback' } }))
  const store = module.createRouterStore(host.call, 'workbuddy')
  try {
    assert.equal(await store.load('workbuddy'), true)
    const pending = store.workbuddyLogin()
    await tick()
    assert.equal(store.getSnapshot().busy, false)
    assert.equal(store.isPending('login:workbuddy'), true)
    gate.resolve({ ok: true, value: { signedIn: false } })
    assert.equal(await pending, true)
  } finally { store.dispose() }
})

test('读取及余额只保留展示字段；零余额与未知余额区分，Qoder 未开通有指引', async () => {
  const { module } = loadClient(); const host = hostFixture(); const store = module.createRouterStore(host.call)
  try {
    await store.load('qodercn')
    assert.doesNotMatch(JSON.stringify(store.getSnapshot()), /NEVER_DISPLAY|credentialRef|token/)
    await store.balances()
    assert.equal(store.getSnapshot().balances[0].total, 0)
    assert.equal(store.getSnapshot().balances[1].total, null)
    assert.doesNotMatch(JSON.stringify(store.getSnapshot()), /NEVER_DISPLAY/)
    await store.claim()
    assert.match(store.getSnapshot().notice, /1 个暂不可领/)
    assert.match(store.getSnapshot().notice, /Qoder 中国版官方客户端/)
  } finally { store.dispose() }
})

test('切换渠道取消旧读请求，忽略不遵守 AbortSignal 的迟到响应', async () => {
  const { module } = loadClient(); const host = hostFixture(); const wait = deferred()
  host.overrides.set('account.list', async (payload, signal) => payload.provider === 'trae'
    ? wait.promise : { ok: true, value: { accounts: [{ id: 'qodercn-a', provider: 'qodercn', nickname: '新渠道账号', enabled: true }] } })
  const store = module.createRouterStore(host.call)
  try {
    const old = store.load('trae'); await tick(); await store.load('qodercn')
    assert.equal(host.calls.find(c => c.method === 'account.list' && c.payload.provider === 'trae').signal.aborted, true)
    wait.resolve({ ok: true, value: { accounts: [{ id: 'old', provider: 'trae', nickname: '旧渠道账号' }] } }); await old
    assert.equal(store.getSnapshot().provider, 'qodercn')
    assert.equal(store.getSnapshot().accounts[0].nickname, '新渠道账号')
  } finally { store.dispose() }
})

test('保存目标精确，删除确认有账号及 nonce，旧确认不会误删另一账号', async () => {
  const { module } = loadClient(); const host = hostFixture(); const store = module.createRouterStore(host.call)
  try {
    await store.load()
    assert.equal(await store.save('raccoon-a', '', true), false)
    assert.equal(host.calls.filter(c => c.method === 'account.update').length, 0)
    await store.save('raccoon-b', 'B 新备注', false)
    const saved = host.calls.find(c => c.method === 'account.update').payload
    assert.equal(saved.accountId, 'raccoon-b'); assert.equal(saved.patch.nickname, 'B 新备注'); assert.equal(saved.patch.enabled, false)
    store.select('raccoon-a'); store.requestDelete('raccoon-a'); const old = { ...store.getSnapshot().pendingDelete }
    store.select('raccoon-b'); store.requestDelete('raccoon-b')
    assert.equal(await store.confirmDelete(old), false)
    assert.equal(host.calls.filter(c => c.method === 'account.delete').length, 0)
    await store.confirmDelete({ ...store.getSnapshot().pendingDelete })
    assert.equal(host.calls.find(c => c.method === 'account.delete').payload.accountId, 'raccoon-b')
  } finally { store.dispose() }
})

test('登录由显式点击准备、检查；网址可用真正链接打开且只允许 HTTPS 或本机 HTTP', async () => {
  const { module } = loadClient(); const host = hostFixture(); const store = module.createRouterStore(host.call)
  try {
    for (const url of ['http://example.com/login', 'javascript:alert(1)', 'https://user:password@example.com/', 'http://127.0.0.1.evil.test/']) assert.throws(() => module.safeLoginUrl(url))
    assert.match(module.safeLoginUrl('https://example.com/login'), /^https:/)
    assert.match(module.safeLoginUrl('http://127.0.0.1:3311/login'), /^http:/)
    await store.load(); assert.equal(host.calls.filter(c => c.method === 'account.create').length, 0)
    await store.startLogin(); assert.equal(store.getSnapshot().login.accountId, 'raccoon-pending')
    const before = host.calls.length; await store.startLogin(); assert.equal(host.calls.length, before)
    assert.equal(host.calls.filter(c => c.method === 'login.poll').length, 0)
    await store.pollLogin(); assert.equal(store.getSnapshot().login, null)
    // 重读完成后提示仍可见（提示在重读完成后才发布，不被空提示清掉）
    assert.match(store.getSnapshot().notice, /登录成功/)
    assert.equal(store.getSnapshot().accounts.length, 2) // 成功后列表自动刷新
  } finally { store.dispose() }
  assert.match(source, /target: '_blank', rel: 'noopener noreferrer'/)
})

test('奖励带选中账号，优先级用 orderedIds，模型恢复与显示按组合键发到模型所属 provider', async () => {
  const { module } = loadClient(); const host = hostFixture(); const store = module.createRouterStore(host.call)
  try {
    await store.load('raccoon'); assert.equal(await store.onboarding(), false)
    store.select('raccoon-b'); await store.onboarding()
    assert.equal(host.calls.find(c => c.method === 'automation.run').payload.accountId, 'raccoon-b')
    await store.prioritize('raccoon-b')
    assert.deepEqual(Array.from(host.calls.find(c => c.method === 'account.reorder').payload.orderedIds), ['raccoon-b', 'raccoon-a'])
    // 家族卡的模型键是 `provider:modelId`：启停必须打到模型自己所属的 provider。
    await store.toggleModel('raccoon-pro:raccoon-pro-m1')
    const cleared = host.calls.find(c => c.method === 'model.clearDead')
    assert.equal(cleared.payload.modelId, 'raccoon-pro-m1')
    assert.equal(cleared.payload.provider, 'raccoon-pro')
    await store.toggleModel('raccoon:raccoon-m0')
    const written = host.calls.find(c => c.method === 'model.setDisabled')
    assert.equal(written.payload.provider, 'raccoon')
    assert.equal(written.payload.disabled, true)
    assert.equal(module.filterModels(store.getSnapshot().models, 'RACCOON-M30').length, 1)
  } finally { store.dispose() }
})

test('网络失败及服务端错误只显示固定中文，写操作不自动重试', async () => {
  const { module } = loadClient(); const host = hostFixture(); const store = module.createRouterStore(host.call)
  try {
    await store.load()
    host.overrides.set('account.update', async () => { throw new Error('secret token NEVER_DISPLAY') })
    assert.equal(await store.save('raccoon-a', '新备注', true), false)
    assert.equal(host.calls.filter(c => c.method === 'account.update').length, 1)
    assert.doesNotMatch(store.getSnapshot().notice, /NEVER_DISPLAY|token/)
    assert.match(store.getSnapshot().notice, /操作失败/)
    host.overrides.set('account.list', async () => ({ ok: false, error: { code: 'NEVER_DISPLAY', message: 'SECRET' } }))
    await store.load(); assert.match(store.getSnapshot().notice, /读取失败/)
    assert.doesNotMatch(JSON.stringify(store.getSnapshot()), /SECRET|NEVER_DISPLAY/)
  } finally { store.dispose() }
})

test('写操作后的旧渠道刷新被取消时不覆盖新渠道提示，卸载取消所有请求', async () => {
  const { module } = loadClient(); const host = hostFixture(); const store = module.createRouterStore(host.call)
  try {
    await store.load()
    const oldRefresh = deferred()
    host.overrides.set('account.list', async payload => payload.provider === 'raccoon' ? oldRefresh.promise : { ok: true, value: { accounts: [] } })
    const write = store.save('raccoon-a', '旧渠道保存', true)
    await tick(); await store.load('qodercn')
    const notice = store.getSnapshot().notice
    oldRefresh.resolve({ ok: true, value: { accounts: [] } }); await write
    assert.equal(store.getSnapshot().provider, 'qodercn'); assert.equal(store.getSnapshot().notice, notice)
    store.dispose()
    assert.ok(host.calls.filter(c => c.method !== 'account.update').every(c => c.signal.aborted))
    assert.equal(await store.load('raccoon'), false)
  } finally { store.dispose() }
})

test('写操作后的后台重读失败：保留旧列表，提示说明是上次结果', async () => {
  const { module } = loadClient(); const host = hostFixture()
  const store = module.createRouterStore(host.call)
  try {
    await store.load()
    assert.ok(store.getSnapshot().accounts.length > 0)
    host.overrides.set('account.list', async () => ({ ok: false }))
    await store.save('raccoon-a', '账号 A', true)
    const snapshot = store.getSnapshot()
    assert.ok(snapshot.accounts.length > 0, '重读失败不应清空账号列表')
    assert.ok(snapshot.models.length > 0, '重读失败不应清空模型列表')
    assert.match(snapshot.notice, /已保存/)
    assert.match(snapshot.notice, /上次结果/, '成功提示不能掩盖重读失败')
  } finally { store.dispose() }
})

test('手动刷新余额不会被慢的自动查询覆盖', async () => {
  const { module } = loadClient(); const host = hostFixture()
  let slow = true
  host.overrides.set('credits.balances', async () => {
    // 第一次是进入渠道的自动查询（慢），第二次是用户手动刷新（快）。
    if (slow) { slow = false; await new Promise(r => setTimeout(r, 40)); return { ok: true, value: { accounts: [{ accountId: 'raccoon-a', balance: { total: 11 } }] } } }
    return { ok: true, value: { accounts: [{ accountId: 'raccoon-a', balance: { total: 99 } }] } }
  })
  const store = module.createRouterStore(host.call)
  try {
    await store.load()
    await store.balances()
    await new Promise(r => setTimeout(r, 80)); await tick(); await tick()
    const snapshot = store.getSnapshot()
    assert.equal(snapshot.balances.length, 1)
    assert.equal(snapshot.balances[0].total, 99, '先发的慢请求不得覆盖后发的新结果')
  } finally { store.dispose() }
})

test('领取每日额度与任务奖励后刷新余额', async () => {
  const { module } = loadClient(); const host = hostFixture()
  let total = 7
  host.overrides.set('credits.balances', async () => ({ ok: true, value: { accounts: [{ accountId: 'trae-a', balance: { total } }] } }))
  host.overrides.set('credits.claimAll', async () => { total = 42; return { ok: true, value: { results: [{ outcome: { kind: 'claimed' } }] } } })
  const store = module.createRouterStore(host.call)
  try {
    // 「一键领取每日额度」是 dailyReward 渠道的动作：Raccoon 没有该端点（claim 直接短路）。
    await store.load('trae'); await tick()
    assert.equal(store.getSnapshot().balances[0].total, 7)
    await store.claim(); await tick(); await tick()
    assert.equal(store.getSnapshot().balances[0].total, 42, '领取后应显示新额度')
  } finally { store.dispose() }
  const fresh = hostFixture()
  // 任务奖励（onboarding.claim）只剩 Raccoon 族：后半段用 Raccoon 断言领取奖励后余额可用。
  fresh.overrides.set('credits.balances', async () => ({ ok: true, value: { accounts: [{ accountId: 'raccoon-a', balance: { total } }] } }))
  const onboarding = module.createRouterStore(fresh.call)
  try {
    await onboarding.load('raccoon'); await tick()
    await onboarding.onboarding('raccoon-a'); await tick(); await tick()
    assert.ok(onboarding.getSnapshot().balances.length > 0, '领取奖励后余额可用')
  } finally { onboarding.dispose() }
})

test('领取后的余额查询纳入统一取消生命周期', async () => {
  const { module } = loadClient(); const host = hostFixture(); const gate = deferred()
  let claiming = false
  host.overrides.set('credits.claimAll', async () => {
    claiming = true
    return { ok: true, value: { results: [{ outcome: { kind: 'claimed' } }] } }
  })
  host.overrides.set('credits.balances', async payload => claiming && payload.provider === 'trae'
    ? gate.promise
    : { ok: true, value: { accounts: [{ accountId: `${payload.provider}-a`, balance: { total: 7 } }] } })
  const store = module.createRouterStore(host.call)
  try {
    await store.load('trae'); await tick()
    const pendingClaim = store.claim()
    await tick(); await tick()
    const pendingBalance = host.calls.filter(c => c.method === 'credits.balances').at(-1)
    assert.ok(pendingBalance, '领取成功后应开始新的余额查询')
    assert.equal(pendingBalance.signal.aborted, false)
    store.dispose()
    assert.equal(pendingBalance.signal.aborted, true, '卸载必须取消领取后的余额查询')
    gate.resolve({ ok: true, value: { accounts: [] } })
    await pendingClaim
  } finally {
    gate.resolve({ ok: true, value: { accounts: [] } })
    store.dispose()
  }
})

test('全部领取在途时按钮按渠道作用域禁用', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); const gate = deferred(); let Settings
  host.overrides.set('credits.claimAll', () => gate.promise)
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const claimButton = tree => treeNodes(tree).find(n => n.type === 'button' && (n.children || []).includes('全部领取'))
  try {
    render(); await tick()
    // 「全部领取」是 dailyReward 渠道的动作：Raccoon 没有该端点（按钮不渲染），
    // 切到 TRAE 再断言按钮的渠道作用域。
    treeNodes(render()).find(n => n.props['aria-label'] === '切换到 TRAE').props.onClick()
    await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
    assert.equal(!claimButton(render()).props.disabled, true)
    claimButton(render()).props.onClick(); await tick()
    assert.equal(claimButton(render()).props.disabled, true, '领取在途时给出按钮级忙碌反馈')
    gate.resolve({ ok: true, value: { results: [{ outcome: { kind: 'claimed' } }] } })
    await tick(); await tick()
  } finally {
    gate.resolve({ ok: true, value: { results: [] } })
    react.dispose()
  }
})

test('商汤只通过 API Key 管理模型，Key 不进入浏览器快照', async () => {
  const { module } = loadClient()
  const calls = []
  const store = module.createRouterStore(async (method, payload) => {
    calls.push({ method, payload })
    return { ok: true, value: { hasApiKey: true, models: [{ id: 'm1' }] } }
  })
  try {
    await store.load('sensenova-token-plan')
    await store.planSetKey('sk-fixture-only')
    assert.equal(typeof store.planLogin, 'undefined')
    assert.equal(calls.find(call => call.method === 'plan.setKey').payload.provider, 'sensenova-token-plan')
    assert.doesNotMatch(JSON.stringify(store.getSnapshot()), /sk-fixture-only/)
  } finally { store.dispose() }
})

test('切换渠道保留其他渠道卡片的最近状态', async () => {
  const { module } = loadClient(); const host = hostFixture()
  const call = (method, payload, signal) => method === 'plan.snapshot'
    ? Promise.resolve({ ok: true, value: { hasApiKey: true, models: [{ id: 'm1' }], pools: [], trend: {} } })
    : host.call(method, payload, signal)
  const store = module.createRouterStore(call)
  try {
    await store.load('trae')
    const statuses = store.getSnapshot().statuses
    assert.ok(statuses.raccoon && statuses.qodercn && statuses.trae)
    await store.load('sensenova-token-plan')
    assert.equal(store.getSnapshot().statuses, statuses)
    const plan = store.getSnapshot().plan
    assert.equal(plan.hasApiKey, true)
    const loading = store.load('raccoon')
    assert.equal(store.getSnapshot().plan, plan)
    assert.equal(store.getSnapshot().statuses, statuses)
    assert.deepEqual(Array.from(store.getSnapshot().accounts), [], '不能保留其他渠道的账号')
    await loading
    assert.equal(store.getSnapshot().plan, plan)
    await store.load('sensenova-token-plan')
    assert.ok(store.getSnapshot().statuses.raccoon)
  } finally { store.dispose() }
})

test('商汤 Plan 额度请求在切换或卸载时会被取消，旧响应不会回写', async () => {
  const { module } = loadClient(); const gate = deferred(); const calls = []
  const call = async (method, payload, signal) => {
    calls.push({ method, payload, signal })
    if (method === 'plan.snapshot') return gate.promise
    return { ok: true, value: {} }
  }
  const store = module.createRouterStore(call)
  const pending = store.load('sensenova-token-plan')
  await tick()
  const request = calls.find(c => c.method === 'plan.snapshot')
  assert.ok(request)
  store.dispose()
  assert.equal(request.signal.aborted, true)
  gate.resolve({ ok: true, value: { configured: false, hasApiKey: false, registerProvider: false, providerRegistered: false, pools: [], models: [], enabledModelIds: [], catalogAvailable: false, trend: {} } })
  await pending
  assert.equal(store.getSnapshot().provider, 'sensenova-token-plan')
})

// WorkBuddy 多账号的呈现形状：snapshot 给 accounts，models 全局。
const workbuddySnapshot = accounts => ({ ok: true, value: { accounts, ...(accounts.length ? {} : { accountsEmptyConfirmed: true }), loginUrl: '', enabled: true } })
const accountRow = (id, half, overrides = {}) => ({
  id, name: `账号${half}`, uid: 'u-1', signedIn: true, plan: 'Pro', signIn: 'kept', updatedAt: 1, error: '',
  windows: [{ name: 'Credits', used: 20, amount: 100, display: '400 / 500', resetsAt: '2026-12-01T00:00:00Z' }],
  ...overrides,
})

test('WorkBuddy 读取落地多账号与全局模型，切换渠道后卡片保留而渠道自有数据清空', async () => {
  const { module } = loadClient(); const host = hostFixture()
  host.overrides.set('workbuddy.snapshot', async () => workbuddySnapshot([
    accountRow('workbuddy-aaaaaaaa', '甲'),
    accountRow('workbuddy-bbbbbbbb', '乙', { signedIn: false, plan: '', updatedAt: 2, error: 'not_configured', windows: [], uid: 'u-2' }),
  ]))
  host.overrides.set('workbuddy.models', async () => ({ ok: true, value: { models: [{ id: 'm1', name: '模型一', free: true }] } }))
  const store = module.createRouterStore(host.call)
  try {
    assert.equal(await store.load('workbuddy'), true)
    const wb = store.getSnapshot().workbuddy
    assert.deepEqual(Array.from(wb.accounts, a => a.id), ['workbuddy-aaaaaaaa', 'workbuddy-bbbbbbbb'])
    const [first, second] = wb.accounts
    assert.equal(first.name, '账号甲')
    assert.equal(first.uid, 'u-1')
    assert.equal(first.signedIn, true)
    assert.equal(first.plan, 'Pro')
    assert.equal(first.error, '')
    assert.equal(first.windows.length, 1)
    assert.equal(first.windows[0].name, 'Credits')
    assert.equal(first.windows[0].used, 20)
    assert.equal(first.windows[0].amount, 100)
    assert.equal(first.windows[0].display, '400 / 500')
    assert.equal(first.windows[0].resetsAt, '2026-12-01T00:00:00Z')
    assert.equal(second.signedIn, false)
    assert.equal(second.error, 'not_configured')
    assert.deepEqual(second.windows, [])
    // 模型目录是全局的，不按账号拆。
    assert.deepEqual(Array.from(wb.models, m => m.id), ['m1'])
    assert.equal(wb.models[0].name, '模型一')
    assert.equal(wb.models[0].free, true)
    // 切到 pack 渠道：账号/模型/余额是渠道自有数据，换渠道必须清空……
    assert.equal(await store.load('trae'), true)
    assert.deepEqual(Array.from(store.getSnapshot().accounts, a => a.id), ['trae-a', 'trae-b'])
    // ……而卡片级状态跨渠道保留（sharedCards 保留同一份对象）。
    assert.equal(store.getSnapshot().workbuddy, wb)
    // 切回 WorkBuddy：不能残留 TRAE 的账号与模型。
    assert.equal(await store.load('workbuddy'), true)
    assert.deepEqual(Array.from(store.getSnapshot().accounts), [])
    assert.deepEqual(Array.from(store.getSnapshot().models), [])
    assert.deepEqual(Array.from(store.getSnapshot().balances), [])
    assert.equal(store.getSnapshot().workbuddy.accounts.length, 2)
    // 未知错误码与无 id 的行在客户端也被丢掉。
    host.overrides.set('workbuddy.snapshot', async () => workbuddySnapshot([
      accountRow('workbuddy-aaaaaaaa', '甲', { error: 'upstream raw text' }),
      { name: '无 id 的行', signedIn: true },
    ]))
    await store.load('workbuddy')
    assert.deepEqual(Array.from(store.getSnapshot().workbuddy.accounts, a => a.id), ['workbuddy-aaaaaaaa'])
    assert.equal(store.getSnapshot().workbuddy.accounts[0].error, '')
  } finally { store.dispose() }
})

test('WorkBuddy 卡片账号口径区分启用数与总数', () => {
  const { providerById } = loadClient()
  const status = providerById('workbuddy').statusFrom({
    workbuddyReady: true,
    workbuddy: { accounts: [accountRow('workbuddy-aaaaaaaa', '甲', { enabled: false })], models: [], enabled: true },
  })
  assert.equal(status.accounts, 0)
  assert.equal(status.totalAccounts, 1)
  assert.equal(status.cardMeta, '启用 0 / 1 账号')
})

test('WorkBuddy 单账号软失败保留上次窗口并标 stale，别的账号不受牵连', async () => {
  const { module, providerById } = loadClient(); const host = hostFixture()
  host.overrides.set('workbuddy.models', async () => ({ ok: true, value: { models: [{ id: 'm1', name: '模型一' }] } }))
  host.overrides.set('workbuddy.snapshot', async () => workbuddySnapshot([accountRow('workbuddy-aaaaaaaa', '甲')]))
  const store = module.createRouterStore(host.call)
  try {
    assert.equal(await store.load('workbuddy'), true)
    assert.equal(store.getSnapshot().workbuddyStale, false)
    // 甲软失败（上游临时错误）、乙正常：甲的窗口沿用上次并标 stale。
    host.overrides.set('workbuddy.snapshot', async () => workbuddySnapshot([
      accountRow('workbuddy-aaaaaaaa', '甲', { plan: '', error: 'upstream_error', windows: [] }),
      accountRow('workbuddy-bbbbbbbb', '乙', { uid: 'u-2' }),
    ]))
    assert.equal(await store.load('workbuddy'), true)
    const snapshot = store.getSnapshot()
    assert.equal(snapshot.workbuddyStale, true)
    const [first, second] = snapshot.workbuddy.accounts
    assert.equal(first.error, 'upstream_error')
    assert.equal(first.windows.length, 1, '软失败保留上次窗口')
    assert.equal(first.plan, 'Pro', '软失败保留上次套餐')
    assert.equal(second.error, '')
    assert.equal(second.windows.length, 1)
    const rows = providerById('workbuddy').accounts(snapshot).rows
    assert.ok(rows[0].tags.some(tag => Array.isArray(tag) && tag[0] === '上次额度'))
    assert.equal(rows[1].tags.some(tag => Array.isArray(tag) && (tag[0] === '上次额度' || tag[0] === '读取失败')), false)
    assert.notEqual(rows[1].metric.value, '—')
  } finally { store.dispose() }
})

test('WorkBuddy 停用账号仍显示，但不计可用额度与连接数', async () => {
  const { module, providerById } = loadClient(); const host = hostFixture()
  host.overrides.set('workbuddy.snapshot', async () => workbuddySnapshot([
    accountRow('workbuddy-aaaaaaaa', '甲', { enabled: false }),
    accountRow('workbuddy-bbbbbbbb', '乙', { uid: 'u-2' }),
  ]))
  host.overrides.set('workbuddy.models', async () => ({ ok: true, value: { models: [] } }))
  const store = module.createRouterStore(host.call, 'workbuddy')
  try {
    assert.equal(await store.load('workbuddy'), true)
    const state = store.getSnapshot()
    const provider = providerById('workbuddy')
    const view = provider.accounts(state)
    assert.equal(view.rows.length, 2, '停用账号仍保留在列表中')
    const enabledOnly = { ...state, workbuddy: { ...state.workbuddy, accounts: state.workbuddy.accounts.filter(account => account.enabled !== false) } }
    assert.equal(view.poolSummary, provider.accounts(enabledOnly).poolSummary, '汇总只含启用账号')
    assert.equal(provider.statusFrom(state).accounts, 1)
  } finally { store.dispose() }
})

test('WorkBuddy 模型快照保留用量 stale/error，并只收编白名单负载', async () => {
  const { module } = loadClient(); const host = hostFixture()
  let revision = 0
  host.overrides.set('settings.snapshot', async () => {
    revision++
    if (revision === 1) return { ok: true, value: { cursor: 'wb-1', entries: {
      'workbuddy/workbuddy.snapshot': { at: 100, stale: true },
      'workbuddy/workbuddy.models': { at: 100, value: { models: [{ id: 'm1', name: '模型一' }] } },
    } } }
    return { ok: true, value: { cursor: 'wb-2', entries: {
      'workbuddy/workbuddy.models': { at: 200, value: { models: [
        { id: 'm1', name: '模型一', busyLevel: 'busy' },
        { id: 'm2', name: '模型二', busyLevel: 'not-a-level' },
      ] } },
    } } }
  })
  const store = module.createRouterStore(host.call, 'workbuddy')
  try {
    assert.equal(await store.readHostSnapshots(), true)
    assert.equal(store.getSnapshot().workbuddyStale, true)
    assert.equal(store.getSnapshot().workbuddyError, true)
    assert.equal(await store.readHostSnapshots(), true, '只有模型快照时背景读取仍应成功')
    const state = store.getSnapshot()
    assert.equal(state.workbuddyStale, true, '模型更新不能清掉用量陈旧状态')
    assert.equal(state.workbuddyError, true, '模型更新不能清掉用量读取失败')
    assert.equal(state.workbuddy.models[0].busyLevel, 'busy')
    assert.equal(Object.hasOwn(state.workbuddy.models[1], 'busyLevel'), false, '未知负载值不进视图')
  } finally { store.dispose() }
})

test('WorkBuddy 签到与退出按账号 id 下发，签到文案按 outcome 枚举', async () => {
  const { module } = loadClient(); const host = hostFixture()
  host.overrides.set('workbuddy.snapshot', async () => workbuddySnapshot([accountRow('workbuddy-aaaaaaaa', '甲')]))
  host.overrides.set('workbuddy.models', async () => ({ ok: true, value: { models: [{ id: 'm1', name: '模型一' }] } }))
  // 主机会把未知 outcome 归一成 failed，这里故意喂未归一值：客户端也不许把它说成成功。
  const outcomes = ['claimed', 'done', 'inactive', 'ineligible', 'failed', 'unexpected']
  let index = 0
  host.overrides.set('workbuddy.checkin', async () => ({ ok: true, value: { outcome: outcomes[index++], credit: 5, streak: 2 } }))
  const store = module.createRouterStore(host.call)
  try {
    await store.load('workbuddy')
    const expected = [
      ['签到成功', '领取 5 积分', '连续 2 天'],
      ['今日已签到'],
      ['活动未开启'],
      ['不支持签到'],
      ['签到未完成'],
      ['签到结果未知'],
    ]
    for (const needles of expected) {
      // mutate 要求非 busy：每次都等上一次（含 result 回调里的快照重读）完成。
      assert.equal(await store.workbuddyCheckin('workbuddy-aaaaaaaa'), true)
      const notice = store.getSnapshot().notice
      for (const needle of needles) assert.match(notice, new RegExp(needle))
    }
    // 每次签到都会补读一次用量：6 次签到 + 进入渠道 1 次。
    const checkins = host.calls.filter(c => c.method === 'workbuddy.checkin')
    assert.equal(checkins.length, expected.length)
    assert.ok(checkins.every(c => c.payload.accountId === 'workbuddy-aaaaaaaa'), '签到必须点名账号')
    assert.equal(host.calls.filter(c => c.method === 'workbuddy.snapshot').length, expected.length + 1)
    // 不点名或点错的账号：不发请求，直接拒绝（多账号没有「当前账号」）。
    assert.equal(await store.workbuddyCheckin(), false)
    assert.equal(await store.workbuddyCheckin('workbuddy-ffffffff'), false)
    assert.equal(host.calls.filter(c => c.method === 'workbuddy.checkin').length, expected.length)
    // 退出登录同样带账号 id，提示说明只退出了该账号。
    assert.equal(await store.workbuddyLogout('workbuddy-aaaaaaaa'), true)
    const logouts = host.calls.filter(c => c.method === 'workbuddy.logout')
    assert.deepEqual(logouts.map(c => c.payload.accountId), ['workbuddy-aaaaaaaa'])
    assert.match(store.getSnapshot().notice, /已退出该 WorkBuddy 账号/)
  } finally { store.dispose() }
})

test('WorkBuddy 使用统一分区、折叠额度明细及按账号确认退出', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  host.overrides.set('workbuddy.snapshot', async () => workbuddySnapshot([
    accountRow('workbuddy-aaaaaaaa', '甲'),
    accountRow('workbuddy-bbbbbbbb', '乙', { plan: 'Free', uid: 'u-2', updatedAt: 2, windows: [{ name: 'Extra credits', used: 0, amount: 0, limit: 10, display: '0 / 10' }] }),
  ]))
  host.overrides.set('workbuddy.models', async () => ({ ok: true, value: { models: [{ id: 'm1', name: '模型一', free: true }] } }))
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const hasText = (tree, needle) => treeNodes(tree).some(n => (n.children || []).some(c => typeof c === 'string' && c.includes(needle)))
  const buttons = tree => treeNodes(tree).filter(n => n.type === 'button')
  render(); await tick()
  treeNodes(render()).find(n => n.props['aria-label'] === '切换到 WorkBuddy').props.onClick()
  await tick()
  let tree = render()
  const sections = view => treeNodes(view).filter(n => n.props.className === 'eac-section-title').map(n => n.children.join(''))
  const rows = () => treeNodes(tree).filter(n => n.props.className === 'eac-row-item')
  const findButton = label => buttons(tree).find(n => n.props['aria-label'] === label)
  assert.equal(treeNodes(tree).find(n => n.props.className === 'eac-status-chip').children.includes('WorkBuddy 已连接'), true)
  assert.deepEqual(sections(tree), ['模型目录'])
  treeNodes(tree).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
  tree = render()
  assert.deepEqual(sections(tree), ['账号与额度'])
  assert.equal(rows().length, 2)
  assert.ok(hasText(tree, '账号甲'))
  assert.ok(hasText(tree, '账号乙'))
  assert.equal(treeNodes(tree).filter(n => n.type === 'progress').length, 2)
  assert.equal(buttons(tree).filter(n => n.children.includes('添加账号')).length, 1)
  // 高频动作在行内：签到不必先展开「管理」；退出登录这类危险动作留在展开区。
  assert.ok(findButton('为 账号甲 签到'), '签到在行内')
  assert.ok(findButton('为 账号乙 签到'))
  assert.equal(findButton('退出 账号甲'), undefined, '危险动作默认收起')
  findButton('管理 账号甲').props.onClick()
  tree = render()
  assert.ok(findButton('退出 账号甲'))
  findButton('为 账号甲 签到').props.onClick()
  await tick(); await tick()
  assert.equal(host.calls.filter(c => c.method === 'workbuddy.checkin').at(-1).payload.accountId, 'workbuddy-aaaaaaaa')
  tree = render()
  findButton('退出 账号甲').props.onClick()
  tree = render()
  assert.equal(host.calls.some(c => c.method === 'workbuddy.logout'), false)
  assert.ok(hasText(tree, '退出「账号甲」？'))
  buttons(tree).find(n => n.children.includes('退出登录') && !n.props['aria-label']).props.onClick()
  await tick(); await tick()
  assert.equal(host.calls.filter(c => c.method === 'workbuddy.logout').at(-1).payload.accountId, 'workbuddy-aaaaaaaa')
  tree = render()
  const tabs = treeNodes(tree).filter(n => n.props.id?.startsWith('eac-tab-'))
  assert.deepEqual(tabs.map(tab => tab.props.id), ['eac-tab-models', 'eac-tab-accounts', 'eac-tab-advanced'])
  tabs[0].props.onClick()
  tree = render()
  assert.deepEqual(sections(tree), ['模型目录'])
  assert.ok(hasText(tree, '模型一'))
  assert.ok(hasText(tree, '免费'))
  assert.equal(treeNodes(tree).filter(n => n.props.role === 'switch').length, 1)
  assert.ok(buttons(tree).some(n => n.children.includes('参数')))
  tabs[2].props.onClick()
  tree = render()
  assert.deepEqual(sections(tree), ['渠道设置'])
  assert.ok(hasText(tree, '浏览器授权'))
  host.overrides.set('workbuddy.snapshot', async () => workbuddySnapshot([]))
  host.overrides.set('workbuddy.models', async () => ({ ok: true, value: { source: 'fallback', models: [{ id: 'builtin-1', name: '内置模型' }] } }))
  findButton('刷新渠道与账号').props.onClick()
  await tick()
  tabs[1].props.onClick()
  tree = render()
  assert.ok(hasText(tree, '还没有账号'))
  tabs[0].props.onClick()
  tree = render()
  assert.ok(hasText(tree, '内置目录'))
  assert.ok(hasText(tree, '内置模型'))
  react.dispose()
})

// ===== Raccoon 家族：一张卡片 + 单账号池 + 按套餐分流的两个模型面 =====

test('风控提示只关联 Agent 模型提供方开关，覆盖小浣熊两个模型面', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  host.overrides.set('managed.snapshot', async ({ provider }) => ({ ok: true, value: { provider, enabled: false, accounts: [] } }))
  host.overrides.set('workbuddy.snapshot', async () => ({ ok: true, value: { enabled: false, accounts: [] } }))
  host.overrides.set('provider.status', async ({ providers }) => ({ ok: true, value: {
    statuses: Object.fromEntries(providers.map(id => [id, { closed: true, accounts: { total: 1, enabled: 1 }, models: { total: 4 } }])),
  } }))
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  try {
    for (const [title, count] of [['Raccoon', 2], ['Qoder 中国版', 1], ['TRAE', 0], ['WorkBuddy', 1], ['CodeArts', 1], ['千问办公', 1], ['MiniMax Code', 1], ['Agnes', 0]]) {
      treeNodes(render()).find(n => n.props['aria-label'] === `切换到 ${title}`).props.onClick()
      render(); await tick()
      treeNodes(render()).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
      const nodes = treeNodes(render())
      const warnings = nodes.filter(n => n.props.className === 'eac-provider-risk')
      assert.equal(warnings.length, count, title)
      for (const warning of warnings) {
        assert.match(warning.children.join(''), /极有可能.*风控.*封号/, `${title} 警告要点明极有可能被封号/风控`)
        assert.match(warning.children.join(''), /使用后果自负/, `${title} 警告要写明使用后果自负`)
        const toggle = nodes.find(node => node.props['aria-describedby'] === warning.props.id)
        assert.equal(toggle?.props.role, 'switch', title)
        assert.equal(toggle.props['aria-checked'], false, title)
      }
    }
    const styles = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')
    assert.match(styles, /\.eac-provider-risk\{[^}]*--eac-danger[^}]*\}/, '风险提示用警示红（--eac-danger）')
    assert.match(styles, /\.eac-provider-risk\{[^}]*border-left:3px solid var\(--eac-danger\)[^}]*\}/, '风险提示带左侧红色警示条')
    assert.match(styles, /\.eac-provider-risk\{[^}]*background:color-mix\(in srgb,var\(--eac-danger\)[^}]*\}/, '风险提示带红色底纹')
  } finally { react.dispose() }
})

test('Raccoon 家族卡：账号只读单池，模型与参数读两侧并按 provider 合并分派', async () => {
  const { module } = loadClient(); const host = hostFixture()
  host.overrides.set('account.list', async () => ({ ok: true, value: { accounts: [
    { id: 'raccoon-a', provider: 'raccoon', nickname: '免费账号', enabled: true, plan: 'free' },
    { id: 'raccoon-b', provider: 'raccoon', nickname: '订阅账号', enabled: true, plan: 'pro' },
  ] } }))
  const store = module.createRouterStore(host.call)
  try {
    await store.load('raccoon')
    const snapshot = store.getSnapshot()
    // 账号：单池（只发 raccoon 一次），plan 跟着投影进来。
    assert.deepEqual(host.calls.filter(c => c.method === 'account.list').map(c => c.payload.provider), ['raccoon'])
    assert.deepEqual(Array.from(snapshot.accounts, a => a.plan), ['free', 'pro'])
    // 模型：两侧各读一次，合并后每条带自己的 provider 与组合键。
    assert.deepEqual(host.calls.filter(c => c.method === 'model.list').map(c => c.payload.provider).sort(), ['raccoon', 'raccoon-pro'])
    assert.deepEqual([...new Set(Array.from(snapshot.models, m => m.provider))], ['raccoon', 'raccoon-pro'])
    assert.ok(Array.from(snapshot.models).every(m => m.key === `${m.provider}:${m.id}`))
    // 参数：两侧各读一次，键按 provider 隔离。
    assert.deepEqual(host.calls.filter(c => c.method === 'model.params').map(c => c.payload.provider).sort(), ['raccoon', 'raccoon-pro'])
    // 保存参数按模型所属 provider 下发，只替换该侧那一份。
    host.overrides.set('model.setParams', async payload => ({ ok: true, value: { provider: payload.provider, params: { [payload.modelId]: payload.params } } }))
    assert.equal(await store.setModelParams('raccoon-pro:raccoon-pro-m0', { contextWindow: 200000 }), true)
    const write = host.calls.filter(c => c.method === 'model.setParams').at(-1)
    assert.equal(write.payload.provider, 'raccoon-pro')
    assert.equal(write.payload.modelId, 'raccoon-pro-m0')
    assert.equal(store.getSnapshot().params['raccoon-pro:raccoon-pro-m0'].contextWindow, 200000)
    assert.equal(store.getSnapshot().params['raccoon:raccoon-m0'], undefined, '另一侧参数不受影响')
    // 渠道开关按模型面分别下发。
    assert.equal(await store.setEnabled(false, 'raccoon-pro'), true)
    assert.equal(host.calls.filter(c => c.method === 'provider.setEnabled').at(-1).payload.provider, 'raccoon-pro')
  } finally { store.dispose() }
})

test('Raccoon 家族卡界面：套餐徽标、合并状态、两个模型分区与两个开关', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  host.overrides.set('account.list', async () => ({ ok: true, value: { accounts: [
    { id: 'raccoon-a', provider: 'raccoon', nickname: '免费账号', enabled: true, plan: 'free' },
    { id: 'raccoon-b', provider: 'raccoon', nickname: '订阅账号', enabled: true, plan: 'pro' },
    { id: 'raccoon-c', provider: 'raccoon', nickname: '未知账号', enabled: true },
  ] } }))
  host.overrides.set('provider.status', async () => ({ ok: true, value: { statuses: {
    raccoon: { closed: false, accounts: { enabled: 3, total: 3 }, models: { total: 2 } },
    'raccoon-pro': { closed: true, accounts: { enabled: 0, total: 0 }, models: { total: 4 } },
  } } }))
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const hasText = (tree, needle) => treeNodes(tree).some(n => (n.children || []).some(c => typeof c === 'string' && c.includes(needle)))
  // Raccoon 现在是默认渠道：首屏读取完成后进模型分区就会自动补拉两侧目录，
  // 先配置好两侧的补拉响应再渲染。
  host.overrides.set('model.refresh', async payload => ({ ok: true, value: payload.provider === 'raccoon'
    ? { count: 2, source: 'remote' } : { count: 4, source: 'fallback' } }))
  render(); await tick()
  // 卡片：一张家族卡，副行是「账号数（单池）· 模型数（两侧之和）」。
  const cards = treeNodes(render()).filter(n => typeof n.props['aria-label'] === 'string' && n.props['aria-label'].startsWith('切换到 '))
  assert.equal(cards.filter(card => /Raccoon/.test(card.props['aria-label'])).length, 1)
  assert.ok(hasText(render(), '3 账号 · 6 模型'))
  let tree = render()
  assert.equal(treeNodes(tree).find(n => n.props.id === 'eac-tab-models').props['aria-selected'], true)
  treeNodes(tree).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
  tree = render()
  // 套餐徽标：体验版 success / 订阅 info / 未知（含没打过标的）warn。
  const badges = treeNodes(tree).filter(n => n.props.className === 'eac-tag' && ['体验版', '订阅', '套餐未知'].includes(n.children[0]))
    .map(n => [n.children[0], n.props['data-tone']])
  assert.deepEqual(badges, [['体验版', 'success'], ['订阅', 'info'], ['套餐未知', 'warn']])
  // 两个模型分区（体验 31 / 订阅 31，来自各自的 model.list）。
  // 两侧目录各刷各的：体验面拉到远端目录、订阅面没拉到 → 来源标识必须分别显示。
  treeNodes(tree).find(n => n.props.id === 'eac-tab-models').props.onClick()
  tree = render()
  await tick(); await tick(); await tick()
  tree = render()
  const groups = treeNodes(tree).filter(n => n.props['data-model-provider'])
  assert.deepEqual(groups.map(n => n.props['data-model-provider']), ['raccoon', 'raccoon-pro'])
  assert.ok(hasText(tree, '体验模型 · 31'))
  assert.ok(hasText(tree, '订阅模型 · 31'))
  // 首屏读取完成后自动补拉两侧目录：每侧各一次 model.refresh，各自记来源。
  assert.deepEqual(host.calls.filter(c => c.method === 'model.refresh' && c.payload.provider.startsWith('raccoon')).map(c => c.payload.provider),
    ['raccoon', 'raccoon-pro'])
  const groupText = group => treeNodes(group).flatMap(n => n.children || []).filter(c => typeof c === 'string').join(' ')
  assert.ok(groupText(groups[0]).includes('远端目录'), '体验面拉到上游目录')
  assert.ok(groupText(groups[1]).includes('内置目录'), '订阅面没拉到 → 如实标兜底')
  assert.equal(groupText(groups[0]).includes('内置目录'), false, '拉到远端时不标兜底')
  // 每侧各一个「刷新目录」按钮，按本侧 provider 下发。
  const refreshButtons = treeNodes(tree).filter(n => n.type === 'button' && n.children.includes('刷新目录'))
  assert.equal(refreshButtons.length, 2)
  refreshButtons[1].props.onClick()
  await tick(); await tick()
  assert.equal(host.calls.filter(c => c.method === 'model.refresh').at(-1).payload.provider, 'raccoon-pro')
  // 渠道分区：两个开关，各自对 free / pro 下发。
  treeNodes(tree).find(n => n.props.id === 'eac-tab-advanced').props.onClick()
  tree = render()
  assert.ok(hasText(tree, '体验模型提供方'))
  assert.ok(hasText(tree, '订阅模型提供方'))
  const byText = (label) => treeNodes(tree).filter(n => n.type === 'button' && n.props['aria-label'] === label)
  assert.equal(byText('体验模型提供方').length, 1, '免费面运行中 → 关闭它')
  assert.equal(byText('订阅模型提供方').length, 1, '订阅面已关闭 → 打开它')
  byText('体验模型提供方')[0].props.onClick()
  await tick()
  assert.equal(host.calls.filter(c => c.method === 'provider.setEnabled').at(-1).payload.provider, 'raccoon')
  assert.equal(host.calls.filter(c => c.method === 'provider.setEnabled').at(-1).payload.enabled, false)
  await tick()
  tree = render()
  treeNodes(tree).filter(n => n.type === 'button' && n.props['aria-label'] === '订阅模型提供方')[0].props.onClick()
  await tick()
  assert.equal(host.calls.filter(c => c.method === 'provider.setEnabled').at(-1).payload.provider, 'raccoon-pro')
  assert.equal(host.calls.filter(c => c.method === 'provider.setEnabled').at(-1).payload.enabled, true)
  react.dispose()
})

// ===== TRAE：账号订阅类型（planLabel）在设置卡与客户端状态里都可见 =====

test('TRAE 卡账号行显示订阅类型，快照状态携带 planLabel', async () => {
  const { module, react } = loadClient(reactHarness(), { localStorage: { getItem: () => 'trae' } })
  const host = hostFixture(); let Settings
  host.overrides.set('provider.status', async () => ({ ok: true, value: { statuses: { trae: { closed: false, accounts: { enabled: 2 }, models: { total: 0 } } } } }))
  host.overrides.set('account.list', async () => ({ ok: true, value: { accounts: [
    { id: 'trae-a', provider: 'trae', nickname: '付费账号', enabled: true, planLabel: 'Pro', accountRateLimitResetAtMs: Date.now() + 120_000 },
    { id: 'trae-b', provider: 'trae', nickname: '免费账号', enabled: true, planLabel: 'Free' },
  ] } }))
  host.overrides.set('model.list', async () => ({ ok: true, value: { models: [] } }))
  host.overrides.set('model.params', async () => ({ ok: true, value: { provider: 'trae', params: {} } }))
  host.overrides.set('model.refresh', async () => ({ ok: true, value: { count: 0, source: 'remote' } }))
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick()
  treeNodes(render()).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
  const tree = render()
  // 订阅类型徽标：Pro / Free 均为 info 色调（与 Raccoon 的套餐映射不同的数据来源，同一展示位）。
  const badges = treeNodes(tree).filter(n => n.props.className === 'eac-tag' && ['Pro', 'Free'].includes(n.children[0]))
    .map(n => [n.children[0], n.props['data-tone']])
  assert.deepEqual(badges, [['Pro', 'info'], ['Free', 'info']])
  assert.equal(treeNodes(tree).filter(n => n.props.className === 'eac-tag' && n.children[0] === '账号限流').length, 1)
  // planLabel 也进入客户端状态，额度药丸直接消费同一份。
  const store = module.createRouterStore(host.call)
  try {
    await store.load('trae')
    assert.deepEqual(Array.from(store.getSnapshot().accounts, account => account.planLabel), ['Pro', 'Free'])
  } finally { store.dispose() }
  react.dispose()
})

// ===== 模型目录：真正拉取上游（model.refresh）+ 来源标识 =====

test('TRAE 只保留账号签到：没有模型分区与提供方开关，账号分区说明原因', async () => {
  const { module, react } = loadClient(reactHarness(), { localStorage: { getItem: () => 'trae' } })
  const host = hostFixture(); let Settings
  host.overrides.set('account.list', async () => ({ ok: true, value: { accounts: [{ id: 'trae-a', provider: 'trae', nickname: '账号 A', enabled: true }] } }))
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick(); render(); await tick()
  let nodes = treeNodes(render())
  assert.ok(!nodes.some(n => n.props.id === 'eac-tab-models'), '没有模型分区')
  assert.ok(nodes.some(n => n.props.className === 'eac-muted' && typeof n.children?.[0] === 'string'
    && /风控和验证步骤.*合法.*只支持账号签到/.test(n.children[0])), '账号分区说明暂时不可用的原因')
  assert.ok(nodes.some(n => n.type === 'button' && n.children.includes('全部领取')), '签到入口保留')
  for (const label of ['优先使用', '重置限流', '重测限流']) {
    assert.ok(!nodes.some(n => n.type === 'button' && n.children.includes(label)), label)
  }
  nodes.find(n => n.props.id === 'eac-tab-advanced').props.onClick()
  nodes = treeNodes(render())
  assert.ok(!nodes.some(n => n.props['aria-label'] === '模型提供方'), '没有提供方开关')
  assert.ok(!nodes.some(n => n.children?.includes?.('思考循环保护')), '没有推理设置')
  assert.ok(nodes.some(n => n.children?.includes?.('自动每日签到')), '自动签到保留')
  assert.deepEqual(host.calls.filter(c => c.method.startsWith('model.') || c.method === 'provider.setEnabled'), [])
  react.dispose()
})

test('订阅限定模型挂独立徽标，与倍率/免费徽标并存且不互相覆盖', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  // raccoon 目录（免费面）：一条订阅限定（带倍率）、一条订阅限定（无倍率）、一条普通免费。
  host.overrides.set('model.list', async payload => payload.provider === 'raccoon'
    ? { ok: true, value: { models: [
      { id: 'pro-model', name: '会员模型', disabled: false, subscriptionOnly: true, rate: { label: 'x0.80', tone: 'neutral' } },
      { id: 'pro-free', name: '会员免费模型', disabled: false, subscriptionOnly: true, isFree: true },
      { id: 'normal', name: '普通模型', disabled: false, isFree: true },
    ] } }
    : { ok: true, value: { models: [] } })
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const tab = (tree, id) => treeNodes(tree).find(n => n.props.id === id)
  render(); await tick()
  tab(render(), 'eac-tab-models').props.onClick()
  let tree = render(); await tick(); await tick()
  const tags = treeNodes(tree).filter(n => n.props.className === 'eac-tag').map(n => [n.children[0], n.props['data-tone']])
  // 订阅限定徽标出现两次（两条订阅限定模型），tone=info。
  assert.equal(tags.filter(t => t[0] === '订阅限定').length, 2)
  assert.ok(tags.every(t => t[0] !== '订阅限定' || t[1] === 'info'))
  // 倍率与免费徽标不被订阅限定覆盖：x0.80 与 免费 仍在。
  assert.ok(tags.some(t => t[0] === 'x0.80'))
  assert.ok(tags.some(t => t[0] === '免费'))
  // 普通模型不挂订阅限定。
  assert.equal(tags.filter(t => t[0] === '订阅限定').length, 2)
  react.dispose()
})

test('CodeArts 模型列表渲染单倍率和多档区间徽标，不改模型名', async () => {
  const { module, react } = loadClient(reactHarness(), {
    localStorage: { getItem: key => key === 'eac-unified-router-last-provider' ? 'codearts' : null },
  })
  const host = hostFixture()
  let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  const modelRows = [
    { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', rate: { label: 'x0.08', tone: 'neutral', multiplier: 0.08 } },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', rate: { label: 'x0.09–x0.18', tone: 'neutral' } },
    { id: 'warning-rate', name: '警告倍率', rate: { label: 'x2', tone: 'warning', multiplier: 2 } },
    { id: 'unknown', name: '倍率未知' },
  ]
  host.overrides.set('managed.models', async ({ provider }) => ({ ok: true, value: { provider, source: 'remote', models: provider === 'codearts' ? modelRows : [] } }))
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  try {
    render(); await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-models').props.onClick()
    render(); await tick()
    const nodes = treeNodes(render())
    const badges = nodes.filter(n => n.props.className === 'eac-tag').map(n => n.children[0])
    assert.deepEqual(badges.filter(label => /^x|免费/.test(label)), ['x0.08', 'x0.09–x0.18', 'x2'])
    assert.ok(nodes.some(n => n.props.className === 'eac-tag' && n.children.includes('x2') && n.props['data-tone'] === 'warn'))
    assert.ok(nodes.some(n => n.children.includes('DeepSeek V4.1 Flash')))
  } finally { react.dispose() }
})

test('模型目录真拉上游：进模型分区自动补拉一次，兜底/远端来源与刷新按钮如实反映', async () => {
  // 默认渠道 Raccoon 是家族卡（首屏后会对两侧各补拉一次）；这个用例断言单渠道的
  // 补拉次数，把首屏直接落在 Qoder 中国版上。
  const { module, react } = loadClient(reactHarness(), {
    localStorage: { getItem: key => key === 'eac-unified-router-last-provider' ? 'qodercn' : null },
  }); const host = hostFixture(); let Settings
  // 主机回报：先是内置目录（上游拉不到），手动刷新后变成远端目录。
  let source = 'fallback'
  host.overrides.set('model.refresh', async () => ({ ok: true, value: { count: source === 'remote' ? 31 : 2, source } }))
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const hasText = (tree, needle) => treeNodes(tree).some(n => (n.children || []).some(c => typeof c === 'string' && c.includes(needle)))
  const byText = (tree, text) => treeNodes(tree).filter(n => n.type === 'button' && n.children.includes(text))
  const tab = (tree, id) => treeNodes(tree).find(n => n.props.id === id)
  render(); await tick()
  // 进「模型」分区：后台自动补拉一次（不置 busy、不写提示），静默完成后重读目录。
  tab(render(), 'eac-tab-models').props.onClick()
  let tree = render()
  await tick(); await tick(); await tick()
  assert.equal(host.calls.filter(c => c.method === 'model.refresh').length, 1)
  assert.equal(host.calls.filter(c => c.method === 'model.refresh').at(-1).payload.provider, 'qodercn')
  tree = render()
  assert.equal(hasText(tree, '内置目录'), true)
  assert.equal(hasText(tree, '远端目录'), false)
  // 自动补拉每渠道只做一次：来回切换分区不会反复打上游。
  tab(tree, 'eac-tab-accounts').props.onClick()
  tree = render()
  tab(tree, 'eac-tab-models').props.onClick()
  tree = render()
  await tick()
  assert.equal(host.calls.filter(c => c.method === 'model.refresh').length, 1)
  // 手动「刷新目录」：来源变远端目录，兜底提示消失，并重读 model.list。
  source = 'remote'
  const readsBefore = host.calls.filter(c => c.method === 'model.list').length
  byText(tree, '刷新目录')[0].props.onClick()
  await tick(); await tick(); await tick()
  tree = render()
  assert.equal(host.calls.filter(c => c.method === 'model.refresh').length, 2)
  assert.equal(hasText(tree, '远端目录'), true)
  assert.equal(hasText(tree, '内置目录'), false)
  assert.equal(host.calls.filter(c => c.method === 'model.list').length, readsBefore + 1, '刷新后必须重读一次目录')
  // 目录本身没变（fixture 恒 31 条），来源结论才是这次刷新的产出。
  assert.equal(host.calls.filter(c => c.method === 'model.list').at(-1).payload.provider, 'qodercn')
  react.dispose()
})

test('Raccoon 家族卡：两侧目录各自刷新、来源各自记录，只刷一侧不清空另一侧', async () => {
  const { module } = loadClient(); const host = hostFixture()
  host.overrides.set('model.refresh', async payload => ({ ok: true, value: payload.provider === 'raccoon'
    ? { count: 2, source: 'remote' } : { count: 4, source: 'fallback' } }))
  const store = module.createRouterStore(host.call)
  try {
    await store.load('raccoon')
    assert.equal(await store.refreshModels('raccoon'), true)
    assert.deepEqual(host.calls.filter(c => c.method === 'model.refresh').map(c => c.payload.provider), ['raccoon'])
    assert.deepEqual({ ...store.getSnapshot().modelSource }, { raccoon: 'remote' })
    // 只刷订阅面：免费面的模型与来源都保持不动。
    const freeModels = store.getSnapshot().models.filter(m => m.provider === 'raccoon').map(m => m.key)
    assert.equal(await store.refreshModels('raccoon-pro'), true)
    assert.deepEqual(host.calls.filter(c => c.method === 'model.refresh').map(c => c.payload.provider), ['raccoon', 'raccoon-pro'])
    assert.deepEqual({ ...store.getSnapshot().modelSource }, { raccoon: 'remote', 'raccoon-pro': 'fallback' })
    assert.deepEqual(store.getSnapshot().models.filter(m => m.provider === 'raccoon').map(m => m.key), freeModels)
    // 不给 target 就是整个渠道两侧一起刷（页头/整卡刷新路径）。
    assert.equal(await store.refreshModels(), true)
    assert.deepEqual(host.calls.filter(c => c.method === 'model.refresh').map(c => c.payload.provider),
      ['raccoon', 'raccoon-pro', 'raccoon', 'raccoon-pro'])
    // 读得到旧目录不等于本轮刷新成功。失败面保留内容和来源；部分成功只更新成功面。
    host.overrides.set('model.list', async ({ provider }) => ({ ok: true, value: { source: 'remote', models: [{ id: `${provider}-new` }] } }))
    host.overrides.set('model.refresh', async ({ provider }) => provider === 'raccoon-pro'
      ? { ok: false, error: { code: 'bad-request', message: 'NEVER_DISPLAY' } } : { ok: true, value: { source: 'remote' } })
    const previous = store.getSnapshot().models
    assert.equal(await store.refreshModels('raccoon-pro'), false)
    assert.match(store.getSnapshot().notice, /刷新未完成/)
    assert.equal(store.getSnapshot().models, previous)
    assert.equal(await store.refreshModels(), false)
    assert.match(store.getSnapshot().notice, /部分模型面.*未完成/)
    assert.equal(store.getSnapshot().modelSource['raccoon-pro'], 'fallback')
    assert.deepEqual(Array.from(store.getSnapshot().models, m => m.id), [
      'raccoon-new', ...previous.filter(m => m.provider === 'raccoon-pro').map(m => m.id),
    ])
    assert.doesNotMatch(store.getSnapshot().notice, /NEVER_DISPLAY/)
  } finally { store.dispose() }
})

// ===== 渠道级缓存：切回已读渠道立刻有内容，重进设置页也能恢复 =====

test('切回已读渠道立即恢复缓存：账号可见、无读取提示、后台仍刷新', async () => {
  const { module } = loadClient(); const host = hostFixture(); const store = module.createRouterStore(host.call)
  try {
    await store.load('trae'); await tick() // 等自动余额落地，缓存里也带上额度
    const raccoon = store.load('raccoon')
    await tick()
    const loading = store.load('trae') // 不 await：切回的瞬间就要有内容
    const snapshot = store.getSnapshot()
    assert.equal(snapshot.provider, 'trae')
    assert.ok(snapshot.accounts.length > 0, '缓存的账号立刻可见')
    assert.equal(snapshot.loading, true, '后台仍在刷新')
    assert.equal(snapshot.notice, '', '有缓存时不显示「正在读取渠道状态…」')
    assert.equal(host.calls.filter(c => c.method === 'account.list' && c.payload.provider === 'trae').length, 2,
      '缓存只影响显示，不跳过任何 RPC')
    await loading; await raccoon
    assert.deepEqual(Array.from(store.getSnapshot().accounts, a => a.id), ['trae-a', 'trae-b'])
    assert.equal(store.getSnapshot().loading, false)
  } finally { store.dispose() }
})

test('打开设置页直接读上次查看的渠道，不再从第一个渠道点起', async () => {
  // ⚠️ 客户端代码跑在 vm 沙箱里，它看到的 `globalThis` 是沙箱全局 ——
  // 所以 sessionStorage 必须注入沙箱，打在测试进程的 globalThis 上无效。
  const memory = new Map([['eac-unified-router-last-provider', 'qodercn']])
  const sessionStorage = {
    getItem: key => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => { memory.set(key, String(value)) },
  }
  const { module, react } = loadClient(reactHarness(), { sessionStorage })
  const host = hostFixture(); let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  react.begin(); Settings({ ctx }); react.flush(); await tick()
  // 首个渠道读取必须落在记住的那个渠道上：不再有一次默认渠道（Raccoon）的整轮读取。
  const firstChannelRead = host.calls.find(c => c.method === 'account.list')
  assert.equal(firstChannelRead.payload.provider, 'qodercn')
  assert.equal(host.calls.some(c => c.method === 'account.list' && c.payload.provider === 'raccoon'), false)
  react.dispose()
})

test('静默刷新只打卡片计数与当前渠道余额，不置 busy 也不写提示', async () => {
  const { module } = loadClient()
  const calls = []
  const store = module.createRouterStore(async (method, payload) => {
    calls.push(method)
    if (method === 'provider.status') return { ok: true, value: { statuses: { trae: { closed: false, accounts: { enabled: 1 }, models: { total: 3 } } } } }
    if (method === 'account.list') return { ok: true, value: { accounts: [{ id: 'trae-a', provider: 'trae', nickname: '账号 A', enabled: true }] } }
    if (method === 'model.list') return { ok: true, value: { models: [{ id: 'm1', name: '模型一' }] } }
    if (method === 'credits.balances') return { ok: true, value: { accounts: [{ accountId: 'trae-a', nickname: '账号 A', balance: { total: 42, packages: [] } }] } }
    return { ok: true, value: {} }
  })
  try {
    await store.load('trae')
    calls.length = 0
    const before = store.getSnapshot()
    await store.refreshLight()
    // 只做两件便宜的事：卡片计数 + 当前渠道余额；不重读账号/模型列表。
    assert.deepEqual(calls.filter(c => c !== 'credits.balances'), ['provider.status'])
    assert.equal(store.getSnapshot().busy, false)
    assert.equal(store.getSnapshot().loading, false)
    assert.equal(store.getSnapshot().notice, before.notice)
  } finally { store.dispose() }
})

test('首次进入的渠道无缓存：仍显示读取提示', async () => {
  const { module } = loadClient(); const host = hostFixture(); const store = module.createRouterStore(host.call)
  try {
    await store.load('trae')
    const loading = store.load('qodercn') // 该渠道还没读过，没有缓存
    const snapshot = store.getSnapshot()
    assert.deepEqual(Array.from(snapshot.accounts), [])
    assert.match(snapshot.notice, /正在读取渠道状态/)
    await loading
    assert.equal(store.getSnapshot().loading, false)
    assert.deepEqual(Array.from(store.getSnapshot().accounts, a => a.id), ['qodercn-a', 'qodercn-b'])
  } finally { store.dispose() }
})

test('sessionStorage 持久化：重进设置页恢复缓存且只含公开字段', async () => {
  const cells = new Map()
  const sessionStorage = {
    getItem: key => cells.has(key) ? cells.get(key) : null,
    setItem: (key, value) => { cells.set(key, String(value)) },
    removeItem: key => { cells.delete(key) },
  }
  let module
  vm.runInNewContext(source, { URL, AbortController, sessionStorage, navigator: {}, window: { __ModuleLoader__: { load(spec) {
    module = spec.factory(() => reactHarness())
  } } } }, { filename: 'client.js' })
  const host = hostFixture()
  const first = module.createRouterStore(host.call)
  await first.load('trae'); await tick()
  const persisted = cells.get('eac-unified-router-cache-v1')
  assert.equal(typeof persisted, 'string', '读取成功后写入渠道缓存')
  assert.doesNotMatch(persisted, /NEVER_DISPLAY|credentialRef|token/, '缓存只含公开展示字段')
  first.dispose()
  assert.ok(cells.has('eac-unified-router-cache-v1'), 'dispose 只清内存缓存，不清 sessionStorage')
  // 「重进设置页」：同一 context 里新建 store，不 await 就能看到账号。
  const second = module.createRouterStore(host.call)
  const loading = second.load('trae')
  const snapshot = second.getSnapshot()
  assert.deepEqual(Array.from(snapshot.accounts, a => a.id), ['trae-a', 'trae-b'])
  assert.ok(snapshot.statuses.trae, '卡片级状态也恢复，状态点不是一片灰')
  assert.equal(snapshot.notice, '')
  await loading
  second.dispose()
  assert.ok(cells.has('eac-unified-router-cache-v1'))
})

test('卡片级状态存 localStorage：重启后渠道 tab 首屏就有上次的数字（含商汤 / WorkBuddy 快照）', async () => {
  const cells = new Map()
  const localStorage = {
    getItem: key => cells.has(key) ? cells.get(key) : null,
    setItem: (key, value) => { cells.set(key, String(value)) },
    removeItem: key => { cells.delete(key) },
  }
  const { module } = loadClient(reactHarness(), { localStorage })
  const host = hostFixture()
  host.overrides.set('plan.snapshot', async () => ({ ok: true, value: {
    planName: '商汤套餐', configured: true, hasApiKey: true, registerProvider: true, providerRegistered: true,
    quotaKnown: true, models: [{ id: 'sensenova-6.8-flash', name: 'SenseNova 6.8 Flash', enabled: true }], pools: [], trend: null,
  } }))
  host.overrides.set('workbuddy.snapshot', async () => ({ ok: true, value: {
    accounts: [{ id: 'wb-1', name: '账号甲', signedIn: true, plan: 'pro', windows: [], updatedAt: 1 }], models: [], loginUrl: '',
  } }))
  host.overrides.set('workbuddy.models', async () => ({ ok: true, value: { models: [{ id: 'hy4std', name: 'Hy4', free: true, busyLevel: 'busy' }] } }))
  const first = module.createRouterStore(host.call)
  await first.load('trae')
  await first.prefetchCards?.()
  await tick()
  const raw = cells.get('eac-unified-router-cache-v1')
  assert.equal(typeof raw, 'string', '卡片快照要落盘')
  assert.doesNotMatch(raw, /NEVER_DISPLAY|credentialRef|token|loginUrl":"http/, '只存公开字段，不存登录地址与凭据')
  const saved = JSON.parse(raw)
  assert.equal(saved.plan.hasApiKey, true)
  assert.equal(saved.workbuddy.accounts[0].name, '账号甲')
  assert.equal(Object.hasOwn(saved.workbuddy.models[0], 'busyLevel'), false, '模型负载只存内存，不随卡片快照落盘')
  first.dispose()

  // 「重启 DSH」：新 store 只靠持久化快照就该有卡片级状态，一次 RPC 都不用发。
  const second = module.createRouterStore(host.call)
  const snapshot = second.getSnapshot()
  assert.equal(snapshot.plan?.hasApiKey, true, '商汤卡片状态要跨重启恢复')
  assert.equal(snapshot.workbuddy?.accounts?.length, 1, 'WorkBuddy 账号要跨重启恢复')
  assert.deepEqual(snapshot.workbuddy?.loginUrl, '', '登录地址不落盘')
  assert.ok(snapshot.statuses.trae, 'pack 渠道的卡片计数同样恢复')
  second.dispose()
})

test('缓存不跨渠道串数据', async () => {
  const { module } = loadClient(); const host = hostFixture(); const store = module.createRouterStore(host.call)
  try {
    await store.load('trae'); await tick()
    const raccoon = store.load('raccoon') // 该渠道首次进入，没有缓存
    assert.deepEqual(Array.from(store.getSnapshot().accounts), [], '首次进入的渠道不能显示上一渠道的账号')
    await raccoon
    const back = store.load('trae')
    const snapshot = store.getSnapshot()
    assert.equal(snapshot.provider, 'trae')
    assert.ok(snapshot.accounts.length > 0)
    assert.ok(snapshot.accounts.every(a => a.provider === 'trae'), '缓存命中的是 TRAE 自己的账号池')
    await back
  } finally { store.dispose() }
})

test('渠道选择器是小卡片网格（不用横向滚动条）', () => {
  // 用户报障：「最上面的 provider 列表是左右拖动的滚动条，很难看」。
  // 现在是自动换行的卡片网格：任何宽度都不会出现横向滚动，也不会把渠道藏起来。
  assert.match(source, /\.eac-providers\{display:grid/)
  assert.match(source, /\.eac-providers\{[^}]*repeat\(3,minmax\(0,1fr\)\)/)
  assert.match(source, /@container eac \(min-width:471px\)\{\.eac-provider-group\[data-group=agent\] \.eac-providers\{[^}]*repeat\(4,minmax\(0,1fr\)\)/)
  assert.match(source, /@container eac \(max-width:470px\)\s*\{\s*\.eac-providers\{[^}]*repeat\(2,minmax\(0,1fr\)\)/)
  assert.doesNotMatch(source, /\.eac-providers\{[^}]*overflow-x:auto/)
  // 窄屏下含分段按钮组（默认输出上限 / 路由优先级）的行必须折到第二行整宽排布，不能把左侧标题挤成竖条。
  assert.match(source, /\.eac-row-item:has\(\.eac-row-controls \.eac-tier-row\)\{[^}]*grid-template-areas:"main switch" "more more"/)
})

test('渠道网格没有上下邻居时，方向键不拦截页面滚动', async () => {
  const { module, react } = loadClient(); const host = hostFixture(); let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  try {
    render(); await tick()
    const tab = treeNodes(render()).find(n => n.props.id === 'eac-provider-raccoon')
    const current = { offsetTop: 0, closest: () => ({ querySelectorAll: () => [current] }) }
    let prevented = false
    tab.props.onKeyDown({ key: 'ArrowDown', currentTarget: current, preventDefault() { prevented = true } })
    assert.equal(prevented, false)
  } finally { react.dispose() }
})

test('家族卡缓存恢复两侧模型不串 provider', async () => {
  const { module } = loadClient(); const host = hostFixture(); const store = module.createRouterStore(host.call)
  try {
    await store.load('raccoon'); await tick()
    await store.load('qodercn')
    const back = store.load('raccoon') // 不 await：缓存立刻命中
    const models = store.getSnapshot().models
    assert.ok(models.some(m => m.provider === 'raccoon'), '免费侧模型还在')
    assert.ok(models.some(m => m.provider === 'raccoon-pro'), '订阅侧模型还在')
    assert.ok(models.every(m => m.key === `${m.provider}:${m.id}`), '组合键仍与 provider 自洽')
    await back
  } finally { store.dispose() }
})

test('设置批量读取宿主快照，切换时恢复额度并静默更新当前账号', async () => {
  const { module } = loadClient()
  const fixture = hostFixture()
  let cursor = 'one'
  let total = 420
  const snapshotCalls = []
  const store = module.createRouterStore(async (method, payload, signal) => {
    if (method === 'settings.refresh') { snapshotCalls.push(method); return { ok: true, value: null } }
    if (method === 'settings.snapshot') {
      snapshotCalls.push(method)
      return { ok: true, value: { cursor, entries: payload.cursor === cursor ? null : {
        'trae/account.list': { value: { accounts: [{ id: 'trae-a', provider: 'trae', nickname: '后台账号' }] }, at: Date.now() + 1000, stale: false },
        'trae/credits.balances': { value: { accounts: [{ accountId: 'trae-a', balance: { total }, updatedAt: 123 }] }, at: 123, stale: false },
        'workbuddy/workbuddy.snapshot': { value: { accounts: [accountRow('workbuddy-aaaaaaaa', '甲')] }, at: 123, stale: false },
      } } }
    }
    if (method === 'credits.balances') {
      assert.equal(payload.snapshot, true)
      return { ok: true, value: { snapshot: { at: null, stale: false } } }
    }
    return fixture.call(method, payload, signal)
  })
  try {
    await store.load('trae')
    await store.readHostSnapshots()
    assert.equal(store.getSnapshot().accounts[0].nickname, '后台账号')
    assert.equal(store.getSnapshot().balances[0].total, 420)
    assert.equal(store.getSnapshot().workbuddy.accounts.length, 1)
    const reads = fixture.calls.length
    await store.refreshSettings()
    total = 400
    cursor = 'two'
    await store.refreshLight(true)
    assert.deepEqual(snapshotCalls, ['settings.snapshot', 'settings.refresh', 'settings.snapshot'])
    assert.equal(fixture.calls.length, reads)
    assert.equal(store.getSnapshot().balances[0].total, 400)
    assert.equal(store.getSnapshot().busy, false)
    assert.equal(store.getSnapshot().loading, false)
  } finally { store.dispose() }
})

test('并行保存全局设置触发的旧快照不能回滚刚保存的模型设置或推进游标', async t => {
  const key = 'qodercn:qodercn-m0', saved = { 'qodercn-m0': { contextWindow: 500_000 } }
  for (const spec of [
    { id: 'qodercn', resource: 'model.params', method: 'model.setParams',
      before: { params: {} }, response: { params: saved }, expected: 500_000,
      write: store => store.setModelParams(key, saved['qodercn-m0']), read: state => state.params[key]?.contextWindow },
    { id: 'sensenova-token-plan', resource: 'plan.snapshot', method: 'plan.setModelEnabled',
      before: { models: [{ id: 'm0', enabled: true }] }, response: { modelId: 'm0', enabled: false }, expected: false,
      write: store => store.planSetModelEnabled('m0', false), read: state => state.plan.models[0]?.enabled },
  ]) await t.test(spec.id, async () => {
    const { module } = loadClient(), host = snapshotHost({ at: 100 })
    const save = deferred(), stale = deferred(), cursors = []
    const snapshot = cursor => ({ ok: true, value: { cursor, entries: {
      [`${spec.id}/${spec.resource}`]: { at: 100, value: spec.before },
    } } })
    host.overrides.set(spec.method, () => save.promise)
    host.overrides.set('settings.snapshot', ({ cursor }) => {
      cursors.push(cursor)
      return cursors.length === 1 ? snapshot('initial') : cursors.length === 2 ? stale.promise : { ok: true, value: { cursor: 'current' } }
    })
    const store = module.createRouterStore(host.call, spec.id)
    try {
      await store.load(spec.id, false)
      await store.readHostSnapshots()
      const writing = spec.write(store)
      await store.setAutomationConfig({ quotaIngest: true }, { globalNotice: true })
      assert.deepEqual(cursors, [null, 'initial'], '另一操作域完成会在模型保存期间读取快照')
      save.resolve({ ok: true, value: spec.response })
      assert.equal(await writing, true)
      assert.equal(spec.read(store.getSnapshot()), spec.expected)
      stale.resolve(snapshot('unrelated-update'))
      await tick()
      assert.equal(spec.read(store.getSnapshot()), spec.expected, '不撤销写入')
      // 写后重读已排队：在途旧读被丢弃后自动补一次新读，且仍从旧游标出发。
      await tick()
      assert.equal(cursors[2], 'initial', '被丢弃的读取不推进游标')
      assert.equal(await store.readHostSnapshots(), true)
    } finally { store.dispose() }
  })
})

test('输入栏写入的账号池模型参数同步到设置页，恢复默认会移除覆盖', async () => {
  const { module } = loadClient()
  const fixture = hostFixture()
  let cursor = 'one', params = { m0: { contextWindow: 500_000, reasoningEffort: 'high' } }
  const store = module.createRouterStore(async (method, payload, signal) => {
    if (method === 'settings.snapshot') return { ok: true, value: { cursor, entries: {
      'raccoon/model.params': { at: Date.now(), value: { provider: 'raccoon', params } },
      'raccoon-pro/model.params': { at: Date.now(), value: { provider: 'raccoon-pro', params: { m0: { contextWindow: 256_000 } } } },
    } } }
    return fixture.call(method, payload, signal)
  })
  try {
    await store.load('raccoon')
    await store.readHostSnapshots()
    assert.equal(store.getSnapshot().params['raccoon:m0'].contextWindow, 500_000)
    params = {}
    cursor = 'two'
    await store.readHostSnapshots()
    assert.equal(store.getSnapshot().params['raccoon:m0'], undefined)
    assert.equal(store.getSnapshot().params['raccoon-pro:m0'].contextWindow, 256_000)
  } finally { store.dispose() }
})

test('设置发布产物使用操作和状态文案', () => {
  assert.doesNotMatch(source, /不代表|不视为|不构成|仅供参考|以上游为准|请勿视为|不能视为|后台操作可能继续/)
})

test('账号行从宿主签到快照显示已签到并停用当轮领取入口', async () => {
  const { module, react } = loadClient()
  const host = hostFixture()
  let Settings
  const date = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
  host.overrides.set('settings.snapshot', async () => ({
    ok: true, value: { cursor: 'checkin-v1', entries: {
      'daily/checkin.status': { value: { enabled: true, providers: {
        trae: { date, resetHour: 0, enabled: false, accounts: [
          { accountId: 'trae-a', kind: 'claimed' }, { accountId: 'trae-b', kind: 'already-claimed' },
        ] },
      } } },
    } },
  }))
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  try {
    render()
    await tick()
    // 「全部领取」入口与签到徽标按 dailyReward 渠道断言：Raccoon 没有一键领取
    // （`dailyReward: false`），切到 TRAE。
    treeNodes(render()).find(n => n.props['aria-label'] === '切换到 TRAE').props.onClick()
    await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
    const nodes = treeNodes(render())
    assert.equal(nodes.filter(node => node.props.className === 'eac-tag' && node.children.includes('已签到')).length, 2)
    assert.equal(nodes.some(node => node.children.includes('自动签到已关闭')), true, '账号页按本渠道生效值显示')
    assert.equal(nodes.find(node => node.children.includes('全部领取')).props.disabled, true)
    assert.equal(host.calls.some(call => call.method === 'credits.claimAll'), false, '设置页只读取状态')
  } finally { react.dispose() }
})

test('Qoder CN 进入模型页从上次目录自动静默刷新为远端目录，静默失败不弹未登录告警', async () => {
  const { module, react } = loadClient()
  const host = hostFixture()
  let sourceTag = 'cached'
  let issue = ''
  let refreshMode = 'cached-fail'
  host.overrides.set('model.list', async payload => payload.provider === 'qodercn'
    ? { ok: true, value: { source: sourceTag, issue, models: [{ id: 'qmodel', name: 'Qwen 3.8 Max', disabled: false, contextWindow: 200_000, contextOptions: [200_000, 400_000] }] } }
    : { ok: true, value: { models: [{ id: 'm0', name: '模型 0', disabled: false }] } })
  host.overrides.set('model.refresh', async payload => {
    if (payload.provider === 'qodercn') {
      if (refreshMode === 'cached-fail') {
        sourceTag = 'cached'
        issue = 'login-required'
        return { ok: true, value: { count: 1, source: 'cached', issue: 'login-required' } }
      }
      if (refreshMode === 'format' || refreshMode === 'partial') {
        issue = refreshMode === 'format' ? 'invalid-format' : 'partial-model-keys'
        return { ok: true, value: { count: 1, source: sourceTag, issue } }
      }
      sourceTag = 'remote'
      issue = ''
      return { ok: true, value: { count: 1, source: 'remote' } }
    }
    return { ok: true, value: { count: 1, source: 'remote' } }
  })
  let Settings
  const ctx = {
    slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } },
  }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const hasText = (tree, needle) => treeNodes(tree).some(n => (n.children || []).some(c => typeof c === 'string' && c.includes(needle)))
  try {
    render(); await tick()
    treeNodes(render()).find(n => n.props['aria-label'] === '切换到 Qoder 中国版').props.onClick()
    await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-models').props.onClick()
    render(); await tick(); await tick(); await tick()
    const qoderRefreshes = host.calls.filter(c => c.method === 'model.refresh' && c.payload?.provider === 'qodercn')
    assert.equal(qoderRefreshes.length, 1, '切到 Qoder 中国版模型页时，上次目录(cached)应自动静默刷新一次')
    let tree = render()
    assert.equal(hasText(tree, '上次目录'), true)
    assert.equal(hasText(tree, 'qoderclicn login'), false, '静默刷新失败但已有上次目录时，不弹 CLI 未登录告警')

    refreshMode = 'format'
    treeNodes(tree).find(n => n.type === 'button' && n.children.includes('刷新目录')).props.onClick()
    await tick(); await tick(); await tick()
    tree = render()
    assert.ok(hasText(tree, '未识别 Qoder CLI 目录格式'))
    refreshMode = 'partial'
    treeNodes(tree).find(n => n.type === 'button' && n.children.includes('刷新目录')).props.onClick()
    await tick(); await tick(); await tick()
    tree = render()
    assert.ok(hasText(tree, '部分模型 ID 未确认'))
    assert.equal(hasText(tree, '未识别 Qoder CLI 目录格式'), false)
    assert.equal(hasText(tree, 'qoderclicn login'), false, '能读名称不等于认证失败')

    // 下次手动刷新成功后升级为「远端目录」并清除告警状态
    refreshMode = 'remote-ok'
    treeNodes(tree).find(n => n.type === 'button' && n.children.includes('刷新目录')).props.onClick()
    await tick(); await tick(); await tick()
    tree = render()
    assert.equal(hasText(tree, '远端目录'), true)
    assert.equal(hasText(tree, '上次目录'), false)
    assert.equal(hasText(tree, '部分模型 ID 未确认'), false)

    treeNodes(tree).find(n => n.type === 'button' && n.children.includes('参数')).props.onClick()
    tree = render()
    const editor = treeNodes(tree).find(n => n.type?.name === 'ModelParams')
    assert.ok(editor, '设置页打开模型参数编辑器')
    const tiers = treeNodes(editor.type(editor.props)).filter(n => n.props['data-tier'])
    assert.deepEqual(tiers.map(n => n.props['data-tier']), ['200K', '400K'])
    assert.equal(tiers[0].props['aria-pressed'], true)
    tiers[1].props.onClick()
    await tick(); await tick()
    const written = host.calls.findLast(c => c.method === 'model.setParams')
    assert.equal(written.payload.field, 'contextWindow')
    assert.equal(written.payload.params.contextWindow, 400_000)
  } finally { react.dispose() }
})

test('各渠道设置页统一展示积分单位、同名包聚合、总计汇总与窗口剩余明细', async () => {
  const { module, react } = loadClient()
  const host = hostFixture()
  host.overrides.set('credits.balances', async payload => payload.provider === 'trae' ? {
    ok: true,
    value: {
      accounts: [{
        accountId: 'trae-a', nickname: 'Trae 主号', updatedAt: 1000,
        balance: {
          total: 250,
          packages: [
            { name: '签到奖励', remaining: 100, unit: 'credits', active: true, expiresAt: 2000 },
            { name: '签到奖励', remaining: 150, unit: 'credits', active: true, expiresAt: 1000 },
            { name: '已用完积分包', remaining: 0, unit: 'credits', active: true, expiresAt: 259_200_000 },
          ],
        },
      }],
    },
  } : { ok: true, value: { accounts: [] } })
  host.overrides.set('managed.snapshot', async payload => payload.provider === 'codearts' ? {
    ok: true,
    value: {
      provider: 'codearts', enabled: true, registered: true,
      accounts: [{
        id: 'ca-1', name: 'CodeArts 主号', signedIn: true, enabled: true, plan: '体验版',
        balance: 500.25, unit: '积分', updatedAt: 1000,
        windows: [
          { name: '总积分包', used: 17, amount: 99.75, limit: 600, balance: 500.25, unit: '积分' },
          { name: '基础积分包', used: 0, amount: 0, limit: 500, balance: 500, unit: '积分' },
          { name: '赠送积分包', used: 100, amount: 99.75, limit: 100, balance: 0.25, unit: '积分' },
        ],
      }],
    },
  } : { ok: true, value: { provider: payload.provider, enabled: true, registered: false, accounts: [] } })
  host.overrides.set('workbuddy.snapshot', async () => ({
    ok: true,
    value: {
      accounts: [{
        id: 'wb-1', name: 'WB 主号', signedIn: true, plan: 'Free', updatedAt: 1000,
        windows: [
          { name: 'Credits', used: 0, amount: 0, limit: 500, unit: 'credits' },
          { name: 'Total credits', used: 20, amount: 200, limit: 1000, unit: 'credits' },
        ],
      }],
    },
  }))
  let Settings
  const ctx = {
    slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } },
  }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const allText = tree => treeNodes(tree).flatMap(n => (n.children || []).filter(c => typeof c === 'string')).join('|')
  try {
    render(); await tick()
    // 1. TRAE：credits 单位归一为积分，多笔签到奖励合并显示
    treeNodes(render()).find(n => n.props['aria-label'] === '切换到 TRAE').props.onClick()
    await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
    render(); await tick()
    let t = render()
    const traeMore = treeNodes(t).find(n => n.props.className === 'eac-more')
    if (traeMore) { traeMore.props.onClick(); t = render() }
    assert.match(allText(t), /签到奖励（2 笔）/)
    // 已用完的积分包显示「已用完」，不再显示它的到期时间。
    assert.match(allText(t), /已用完积分包/)
    assert.match(allText(t), /已用完/)
    const expiredLabel = new Date(259_200_000).toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    })
    assert.equal(allText(t).includes(`到期 ${expiredLabel}`), false)

    // 2. CodeArts：顶部展示总计与临时/永久分项，展开展示剩余 / 上限
    treeNodes(render()).find(n => n.props['aria-label'] === '切换到 CodeArts').props.onClick()
    await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
    t = render()
    assert.match(allText(t), /总计 500\.25 积分（临时 0\.25 · 永久 500）/)
    const caMore = treeNodes(t).find(n => n.props.className === 'eac-more')
    caMore.props.onClick(); t = render()
    assert.match(allText(t), /500\.25 \/ 600 积分 · 83\.4%/)

    // 3. WorkBuddy：顶部展示总计积分，账号行优先展示积分数（保留剩余进度条），展开展示剩余 / 上限与剩余百分比
    treeNodes(render()).find(n => n.props['aria-label'] === '切换到 WorkBuddy').props.onClick()
    await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
    t = render()
    assert.match(allText(t), /总计 800 积分/)
    assert.match(allText(t), /800\|积分/)
    const wbMore = treeNodes(t).find(n => n.props.className === 'eac-more')
    wbMore.props.onClick(); t = render()
    assert.match(allText(t), /800 \/ 1,000 积分 · 80%/)
  } finally { react.dispose() }
})

// 宿主快照协议桩：命中快照读方法时附带 `snapshot: { at, stale }`。
// `at: null` 表示「宿主还没采集过这份资源」——客户端应回落实时读取。
function snapshotHost({ at = null, stale = false } = {}) {
  const host = hostFixture()
  const snapshotMethods = new Set(['provider.status', 'account.list', 'model.list', 'model.params', 'credits.balances'])
  const call = async (method, payload, signal) => {
    const result = await host.call(method, payload, signal)
    if (payload?.snapshot === true && snapshotMethods.has(method) && result?.ok === true) {
      return { ok: true, value: { ...result.value, snapshot: { at, stale } } }
    }
    return result
  }
  return { ...host, call }
}

test('账号池目录与参数使用各自快照水位，较新的参数不会被目录时间挡住', async () => {
  const { module } = loadClient()
  let phase = 0
  let base = 0
  const store = module.createRouterStore(async method => {
    if (method === 'provider.status') return { ok: true, value: { statuses: { qodercn: { closed: false, accounts: { enabled: 1, total: 1 }, models: { total: 1 } } } } }
    if (method === 'account.list') return { ok: true, value: { accounts: [{ id: 'qodercn-a', provider: 'qodercn', nickname: '账号', enabled: true }] } }
    if (method === 'model.list') return { ok: true, value: { source: 'remote', models: [{ id: 'm', name: '模型', disabled: false }] } }
    if (method === 'model.params') return { ok: true, value: { provider: 'qodercn', params: {} } }
    if (method === 'credits.balances') return { ok: true, value: { accounts: [] } }
    if (method !== 'settings.snapshot') return { ok: true, value: {} }
    phase += 1
    return { ok: true, value: { cursor: `c${phase}`, entries: {
      'qodercn/model.list': { at: base + (phase === 1 ? 30 : 40), value: { source: 'remote', models: [{ id: 'm', name: '模型', disabled: false }] } },
      'qodercn/model.params': { at: base + (phase === 1 ? 10 : 20), value: { provider: 'qodercn', params: { m: { contextWindow: phase === 1 ? 1024 : 4096 } } } },
    } } }
  }, 'qodercn')
  try {
    assert.equal(await store.load('qodercn'), true)
    phase = 0
    base = Date.now() + 1_000
    await store.readHostSnapshots()
    assert.equal(store.getSnapshot().params['qodercn:m'].contextWindow, 1024)
    await store.readHostSnapshots()
    assert.equal(store.getSnapshot().params['qodercn:m'].contextWindow, 4096)
  } finally { store.dispose() }
})

test('自管账号与目录使用各自快照水位，历史快照也能继续更新', async () => {
  const { module } = loadClient()
  let phase = 0
  const store = module.createRouterStore(async method => {
    if (method !== 'settings.snapshot') return { ok: true, value: {} }
    phase += 1
    const fresh = phase > 1
    return { ok: true, value: { cursor: `c${phase}`, entries: {
      'qwenwork/managed.snapshot': { at: fresh ? 110 : 100, value: { provider: 'qwenwork', enabled: true, registered: true, accounts: [
        { id: 'a', name: fresh ? '新账号' : '旧账号', enabled: true, signedIn: true, balance: fresh ? 2 : 1, windows: [] },
      ] } },
      'qwenwork/managed.models': { at: fresh ? 110 : 100, value: { provider: 'qwenwork', source: 'remote', models: [{ id: fresh ? 'new' : 'old', name: '模型' }] } },
    } } }
  }, 'qwenwork')
  try {
    await store.readHostSnapshots()
    assert.equal(store.getSnapshot().managed.qwenwork.accounts[0].name, '旧账号')
    await store.readHostSnapshots()
    assert.equal(store.getSnapshot().managed.qwenwork.accounts[0].name, '新账号')
    assert.equal(store.getSnapshot().managed.qwenwork.models[0].id, 'new')
  } finally { store.dispose() }
})

test('Qoder 目录诊断与来源原子更新，刷新成功后清除旧错误', async () => {
  const { module } = loadClient()
  let phase = 0
  let base = 0
  const store = module.createRouterStore(async method => {
    if (method === 'provider.status') return { ok: true, value: { statuses: { qodercn: { closed: false, accounts: { enabled: 1, total: 1 }, models: { total: 1 } } } } }
    if (method === 'account.list') return { ok: true, value: { accounts: [{ id: 'qodercn-a', provider: 'qodercn', nickname: '账号', enabled: true }] } }
    if (method === 'model.list') return { ok: true, value: { source: 'remote', models: [{ id: 'm', name: '模型', disabled: false }] } }
    if (method === 'model.params') return { ok: true, value: { provider: 'qodercn', params: {} } }
    if (method === 'credits.balances') return { ok: true, value: { accounts: [] } }
    if (method !== 'settings.snapshot') return { ok: true, value: {} }
    phase += 1
    return { ok: true, value: { cursor: `c${phase}`, entries: {
      'qodercn/model.list': { at: base + (phase === 1 ? 0 : 10), value: {
        source: phase === 1 ? 'cached' : 'remote',
        ...(phase === 1 ? { issue: 'cli-missing' } : {}),
        models: [{ id: 'm', name: '模型', disabled: false }],
      } },
    } } }
  }, 'qodercn')
  try {
    assert.equal(await store.load('qodercn'), true)
    phase = 0
    base = Date.now() + 1_000
    await store.readHostSnapshots()
    assert.equal(store.getSnapshot().qoderCatalogIssue, 'cli-missing')
    await store.readHostSnapshots()
    assert.equal(store.getSnapshot().qoderCatalogIssue, '')
  } finally { store.dispose() }
})

test('API Key 刷新目录等待宿主采集完成并立即读回最新快照', async () => {
  const { module } = loadClient()
  const host = hostFixture()
  const refreshes = []
  host.overrides.set('settings.snapshot', async () => ({ ok: true, value: { cursor: 'c1', entries: {
    'agnes/apikey.snapshot': { at: Date.now(), value: { provider: 'agnes', hasApiKey: true, catalogSource: 'remote', models: [{ id: 'm', name: '模型', enabled: true }] } },
  } } }))
  host.overrides.set('settings.refresh', async payload => { refreshes.push(payload); return { ok: true, value: null } })
  const store = module.createRouterStore(host.call, 'agnes')
  try {
    await store.readHostSnapshots()
    assert.equal(await store.refreshProviderModels('agnes'), true)
    assert.deepEqual(JSON.parse(JSON.stringify(refreshes)), [{ provider: 'agnes', wait: true }])
    assert.equal(store.getSnapshot().notice, '模型目录已更新。')
  } finally { store.dispose() }
})

test('账号池渠道首屏优先读宿主持久化快照：命中即零实时读取，也不打扰宿主补采', async () => {
  const { module } = loadClient()
  const host = snapshotHost({ at: Date.now() - 1_000 })
  const store = module.createRouterStore(host.call)
  const snapshotMethods = ['provider.status', 'account.list', 'model.list', 'model.params', 'credits.balances']
  try {
    assert.equal(await store.load('raccoon'), true)
    const reads = host.calls.filter(call => snapshotMethods.includes(call.method))
    assert.ok(reads.length > 0, '首屏仍要读数据')
    assert.ok(reads.every(call => call.payload?.snapshot === true), '账号 / 目录 / 参数 / 额度都必须走快照读取')
    assert.equal(host.calls.filter(call => call.method === 'settings.refresh').length, 0, '快照已够用时不请宿主补采')
    const state = store.getSnapshot()
    assert.deepEqual(state.accounts.map(account => account.id).sort(), ['raccoon-a', 'raccoon-b'])
    assert.ok(state.models.length >= 2, '目录同样来自快照')
    assert.equal(state.loadFailed, false)
  } finally { store.dispose() }
})

test('宿主尚未采集该资源时回落实时读取，并请它补采一次', async () => {
  const { module } = loadClient()
  const host = snapshotHost({ at: null })
  const store = module.createRouterStore(host.call)
  try {
    assert.equal(await store.load('raccoon'), true)
    const accountReads = host.calls.filter(call => call.method === 'account.list')
    assert.ok(accountReads.some(call => call.payload?.snapshot === true), '先问快照')
    assert.ok(accountReads.some(call => call.payload?.snapshot !== true), '快照为空时回落实时，界面不空转')
    const refreshes = host.calls.filter(call => call.method === 'settings.refresh')
    assert.ok(refreshes.some(call => call.payload?.provider === 'raccoon'), '请宿主补采该渠道，下次打开即由快照供给')
    // 家族卡有免费 / 订阅两个模型面：每个面各补采一次，但同一个面不因为
    // account.list / model.list / model.params / credits.balances 各问一遍而重复请求。
    assert.deepEqual(refreshes.map(call => call.payload.provider).sort(), ['raccoon', 'raccoon-pro'],
      '同一渠道只补采一次（账号 / 目录 / 参数各问一遍也不重复打扰宿主）')
    assert.deepEqual(store.getSnapshot().accounts.map(account => account.id).sort(), ['raccoon-a', 'raccoon-b'])
  } finally { store.dispose() }
})

test('宿主不认快照标记时（共用模式转发给原插件）按实时数据使用，不空转也不报错', async () => {
  // 共用模式下 RPC 经 sharedTransport 转发给原 channel-pack 插件：它没有本插件的
  // 「snapshot: true → 附带 snapshot.at」扩展，因此返回值里**没有 snapshot 标记**。
  // 客户端必须把这种返回当作实时数据直接用（并照常展示），不能因为「没拿到 at」
  // 就回退重读或当成读取失败 —— 否则共用模式首屏会多打一轮上游。
  const { module } = loadClient()
  const host = hostFixture()
  const store = module.createRouterStore(host.call)
  try {
    assert.equal(await store.load('raccoon'), true)
    // 家族卡有免费 / 订阅两个模型面：model.* 按面各读一次，其余每渠道一次。
    const snapshotMethods = ['provider.status', 'account.list', 'model.list', 'model.params', 'credits.balances']
    const perKey = {}
    for (const call of host.calls.filter(entry => snapshotMethods.includes(entry.method))) {
      const key = `${call.method}|${call.payload?.provider ?? ''}`
      perKey[key] = (perKey[key] ?? 0) + 1
    }
    for (const [key, count] of Object.entries(perKey)) {
      assert.equal(count, 1, `${key} 只读一次（先说快照、拿不到标记也不回退）`)
    }
    assert.deepEqual(Object.keys(perKey).sort(), [
      'account.list|raccoon', 'credits.balances|raccoon',
      'model.list|raccoon', 'model.list|raccoon-pro',
      'model.params|raccoon', 'model.params|raccoon-pro',
      'provider.status|',
    ], '该读的资源一个不少、也没多读')
    assert.equal(host.calls.filter(call => call.method === 'settings.refresh').length, 0,
      '没拿到 at 不等于宿主没采集过，不该反过来请它补采')
    const state = store.getSnapshot()
    assert.deepEqual(state.accounts.map(account => account.id).sort(), ['raccoon-a', 'raccoon-b'])
    assert.ok(state.models.length >= 2)
    assert.equal(state.loadFailed, false, '不因缺少快照标记而判读取失败')
  } finally { store.dispose() }
})

test('MiniMax Code 的登录指引仅来自本次明确点击的 localOnly 轮询，旧宿主、取消和卸载也不留码', async () => {
  const host = hostFixture(), timers = new Map(), cacheWrites = []
  const { module } = loadClient(reactHarness(), {
    localStorage: { getItem: () => null, setItem: (_key, value) => cacheWrites.push(value) },
    setTimeout: (fn, ms) => { timers.set(ms, fn); return ms }, clearTimeout: ms => timers.delete(ms),
  })
  const id = 'minimax-code', url = 'https://account.minimax.cn/device', userCode = 'FIXTURE-PUBLIC-CODE'
  let login = deferred(), pendingPoll = null, code = userCode
  host.overrides.set('managed.login', () => login.promise)
  host.overrides.set('managed.snapshot', async payload => pendingPoll && payload.localOnly ? pendingPoll.promise : { ok: true, value: {
    accounts: [], loginUrl: url, loginUserCode: code, // 普通账号响应即使带了这些字段，也不能进入 store 或界面。
  } })
  const store = module.createRouterStore(host.call, id)
  try {
    await store.load(id)
    assert.doesNotMatch(JSON.stringify(store.getSnapshot()), /account\.minimax\.cn|FIXTURE-PUBLIC-CODE/)
    let action = store[`${id}Login`]()
    await timers.get(250)()
    assert.equal(host.calls.at(-1).payload.localOnly, true, '没有 settings.snapshot 协议标记也只能读即时登录态')
    assert.equal(store.getSnapshot().login.userCode, userCode)
    assert.doesNotMatch(JSON.stringify(store.getSnapshot().managed), /account\.minimax\.cn|FIXTURE-PUBLIC-CODE/)
    for (const invalid of ['x'.repeat(129), 'wrong code', 'A\n', '含中文']) {
      code = invalid; await timers.get(1000)()
      assert.equal(store.getSnapshot().login.userCode, '')
    }
    code = userCode; await timers.get(1000)()
    pendingPoll = deferred(); const late = timers.get(1000)()
    store[`${id}CancelLogin`]()
    assert.equal(store.getSnapshot().login, null, '不等接收端响应就清空指引')
    pendingPoll.resolve({ ok: true, value: { loginUrl: url, loginUserCode: userCode } }); await late
    assert.equal(store.getSnapshot().login, null, '取消后迟到的响应不能回填')
    login.resolve({ ok: true, value: { signedIn: false } }); assert.equal(await action, false)
    pendingPoll = null; login = deferred(); action = store[`${id}Login`]()
    await timers.get(250)(); assert.equal(store.getSnapshot().login.userCode, userCode)
    store.dispose(); assert.equal(store.getSnapshot().login, null)
    login.resolve({ ok: true, value: { signedIn: false } }); await action
    assert.ok(cacheWrites.length > 0); assert.doesNotMatch(cacheWrites.join(' '), /account\.minimax\.cn|FIXTURE-PUBLIC-CODE/)
  } finally { store.dispose() }
})

test('TeleAgent 转接登录忽略旧快照回环链接，浏览器按钮按宿主能力显示', () => {
  const { providerById } = loadClient(undefined, {}, archivedClient('teleagent'))
  const entry = { ready: true, accounts: [], authMethods: ['browser', 'credential'], loginUrl: 'http://127.0.0.1:1234/callback' }
  const view = providerById('teleagent').accounts({ managed: { teleagent: entry } })
  const actions = view.actions.filter(Boolean)
  assert.ok(actions.some(a => a.label === '浏览器登录'))
  assert.equal(view.login, null)
  assert.equal(view.relay, null)
  assert.ok(!actions.some(a => a.label === '导入本机登录'))
})

test('非临时 URL 自管登录按当前渠道流程暴露取消并终止 controller', async () => {
  const anchor = "  return { name: 'dsh-unified-router',"
  const client = source.replace(anchor, "  return { __providerById: providerById, name: 'dsh-unified-router',")
  const timers = new Map()
  const { module } = loadClient(reactHarness(), {
    setTimeout: (fn, ms) => { timers.set(ms, fn); return ms }, clearTimeout: ms => timers.delete(ms),
  }, client)
  const url = 'https://example.com/codearts-login'
  let active = false, loginSignal
  const rpc = async (method, payload, signal) => {
    if (method === 'managed.snapshot') return { ok: true, value: {
      provider: 'codearts', enabled: true, registered: true, authMethods: ['browser'], accounts: [], loginUrl: active ? url : '',
    } }
    if (method === 'managed.models') return { ok: true, value: { provider: 'codearts', models: [], source: 'fallback' } }
    if (method === 'managed.login') {
      active = true
      loginSignal = signal
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    return { ok: true, value: {} }
  }
  const store = module.createRouterStore(rpc, 'codearts')
  try {
    await store.load('codearts')
    const login = store.codeartsLogin()
    await timers.get(250)()
    const view = module.__providerById('codearts').accounts(store.getSnapshot())
    assert.equal(view.login.url, url)
    assert.deepEqual(Array.from(view.login.cancel), ['codeartsCancelLogin'])
    store.codeartsCancelLogin()
    assert.equal(await login, false)
    assert.equal(loginSignal.aborted, true)
    assert.equal(store.getSnapshot().managed.codearts.loginUrl, '')
  } finally { store.dispose() }
})

test('真实默认设置拒绝已启用的归档缓存与快照，不选卡、不装动作、不探测', async t => {
  const archived = ['astudio', 'loomy', 'teleagent']
  const managed = Object.fromEntries(archived.map(id => [id, {
    enabled: true, registered: true, accounts: [{ id: `${id}-a`, name: '归档旧账号', signedIn: true, enabled: true, balance: 9876 }],
  }]))
  const entries = Object.fromEntries(archived.flatMap(id => [
    [`${id}/managed.snapshot`, { at: 100, value: managed[id] }],
    [`${id}/managed.models`, { at: 100, value: { models: [{ id: 'old-model', name: '归档旧模型' }] } }],
  ]))
  for (const saved of archived) await t.test(`上次为 ${saved}`, async () => {
    const timers = new Map(), storage = new Map([
      ['eac-unified-router-last-provider', saved], ['eac-unified-router-cache-v1', JSON.stringify({ managed })],
    ])
    const { module, react } = loadClient(reactHarness(), {
      localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
      document: { hidden: false }, setInterval: (fn, ms) => { timers.set(ms, fn); return ms }, clearInterval: ms => timers.delete(ms),
    })
    let Settings
    const host = hostFixture()
    host.overrides.set('settings.snapshot', async () => ({ ok: true, value: { cursor: 'old', entries } }))
    const ctx = { slots: { inject(slot, run) { if (slot === 'settings.section') run() }, register(_spec, view) { Settings = view } },
      connection: { rpc: { call: (_p, _s, req, signal) => host.call(req.method, req.payload, signal) } } }
    const store = module.createRouterStore(host.call, saved)
    const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
    try {
      assert.equal(store.getSnapshot().provider, 'raccoon')
      assert.deepEqual(Object.keys(store.getSnapshot().managed), [], '浏览器缓存不能恢复归档账号')
      assert.equal(await store.readHostSnapshots(), true)
      assert.deepEqual(Object.keys(store.getSnapshot().managed), [], '宿主旧快照同样不能恢复归档账号')
      for (const id of archived) {
        assert.equal(await store.load(id), false)
        assert.equal(store[`${id}Login`], undefined)
        assert.equal(store[`${id}RouteCheckAll`], undefined)
        assert.equal(await store.runRouteChecks(id, [`${id}-a`]), false)
        await store.refreshRouteStatus(id)
      }
      // 活跃但没有路由检测能力的渠道也不能从通用动作绕过能力闸门。
      assert.equal(await store.runRouteChecks('qwenwork', ['a']), false)
      module.apply(ctx)
      for (let i = 0; i < 2; i++) {
        const tree = render()
        assert.equal(treeNodes(tree).find(n => n.props.id === 'eac-provider-raccoon').props['aria-selected'], true)
        assert.doesNotMatch(JSON.stringify(tree), /切换到 (?:AStudio|Loomy|TeleAgent)|归档旧账号|归档旧模型/)
        await tick()
      }
      treeNodes(render()).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
      assert.doesNotMatch(JSON.stringify(render()), /检测全部账号的路由|重新检测.*账号的路由/)
      assert.equal(timers.has(1500), false)
      timers.get(5000)?.(); await tick()
      assert.ok(host.calls.some(c => c.method === 'settings.snapshot'))
      assert.ok(!host.calls.some(c => /^managed\.route/.test(c.method) || archived.includes(c.payload?.provider) || c.payload?.providers?.some(id => archived.includes(id))))
    } finally { store.dispose(); react.dispose() }
  })
})

// 归档 id 始终禁用。仅在这些离线组件用例的 VM 中，把保留的路由视图能力注入一个
// 已注册的自管视图。宿主是内存桩，不替换规格、不开归档卡，也不代表千问办公支持探测。
function loadRouteFixture(react, globals) {
  const anchor = "  return { name: 'dsh-unified-router'"
  assert.ok(source.includes(anchor))
  // 路由检测的通用视图用一份显式能力位挂在 qwenwork 上，避免依赖真实渠道的 caps。
  const client = source.replace(anchor, `  Object.assign(qwenwork, managedChannel({
    id: qwenwork.id, title: '测试路由视图',
    extraCaps: {
      quotaAccount: { summaryMode: 'amount', poolMode: 'sumAmounts' },
      routeCheck: true,
      accountTags: account => {
        const labels = { ready: ['路由正常 · 台账已核对', 'info'], restricted: ['上游改路由或限制调用', 'warn'], unknown: ['路由未核实', 'info'] }
        const observation = account.routeObservation
        return observation && labels[observation.status] ? [labels[observation.status]] : []
      },
    },
  }))\n${anchor}`)
  return loadClient(react, globals, client)
}

function routeHost() {
  const calls = []
  const overrides = new Map()
  const call = async (method, payload, signal) => {
    calls.push({ method, payload, signal })
    if (overrides.has(method)) return overrides.get(method)(payload, signal)
    if (method === 'managed.snapshot') return { ok: true, value: { provider: payload.provider, enabled: true, registered: true,
      authMethods: ['browser', 'credential'], credentialHint: '', loginUrl: '',
      accounts: [
        { id: 'a', name: '账号 A', uid: 'u1', enabled: true, source: 'browser', signedIn: true, plan: '', balance: 10, unit: '积分', windows: [], updatedAt: Date.now(), error: '' },
        { id: 'b', name: '账号 B', uid: 'u2', enabled: true, source: 'browser', signedIn: true, plan: '', balance: 20, unit: '积分', windows: [], updatedAt: Date.now(), error: '',
          routeObservation: { status: 'restricted', checkedAt: Date.now() } },
      ] } }
    if (method === 'managed.models') return { ok: true, value: { provider: payload.provider, models: [], source: 'remote' } }
    if (method === 'provider.status') return { ok: true, value: { statuses: {} } }
    if (method === 'settings.snapshot') return { ok: true, value: { cursor: '1', entries: {} } }
    return { ok: true, value: {} }
  }
  return { call, calls, overrides }
}

test('离线路由视图从只读状态刷新，等待上游、入账与核实结果分开', async () => {
  const timers = new Map()
  const { module, react } = loadRouteFixture(reactHarness(), {
    localStorage: { getItem: key => key === 'eac-unified-router-last-provider' ? 'qwenwork' : null, setItem() {} },
    document: { hidden: false }, setInterval: (fn, ms) => { timers.set(ms, fn); return ms },
    clearInterval: ms => timers.delete(ms),
  })
  const host = routeHost()
  let Settings, route = { phase: 'response' }
  host.overrides.set('managed.routeStatus', async () => ({ ok: true,
    value: { accounts: [{ accountId: 'a', ...route }] } }))
  const ctx = {
    slots: { inject(slot, run) { if (slot === 'settings.section') run() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } },
  }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const labels = () => JSON.stringify(render())
  try {
    render(); await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
    render(); await tick()
    assert.match(labels(), /等待上游响应/)
    route = { phase: 'ledger' }
    timers.get(1500)(); await tick()
    assert.match(labels(), /等待入账/)
    route = { routeObservation: { status: 'ready', checkedAt: Date.now() + 100 } }
    timers.get(1500)(); await tick()
    assert.match(labels(), /台账已核对/)
    assert.ok(!host.calls.some(call => call.method === 'managed.routeCheck'))
  } finally { react.dispose() }
})

test('离线路由视图一键检测全部：串行推进、进度落进 state、完成后回写每个账号的结论', async () => {
  const { module } = loadRouteFixture(); const host = routeHost()
  const checked = []
  host.overrides.set('managed.routeCheck', async ({ accountId }) => {
    checked.push(accountId)
    return { ok: true, value: { accountId, routeObservation: { status: 'ready', checkedAt: Date.now() } } }
  })
  const store = module.createRouterStore(host.call)
  try {
    await store.load('qwenwork')
    assert.equal(await store.qwenworkRouteCheckAll(), true)
    assert.deepEqual(checked, ['a', 'b'], '逐个串行检测，顺序与账号列表一致')
    const state = store.getSnapshot()
    assert.equal(state.routeChecks.qwenwork.running, false)
    assert.equal(state.routeChecks.qwenwork.total, 2)
    assert.equal(state.routeChecks.qwenwork.done, 2)
    assert.equal(state.routeChecks.qwenwork.failed, 0)
    assert.match(state.notice, /2 个账号已检测，2 个正常/)
    assert.ok(state.managed.qwenwork.accounts.every(account => account.routeObservation.status === 'ready'))
  } finally { store.dispose() }
})

test('离线路由视图重测异常只挑有问题的账号；没有异常时给出提示且不发请求', async () => {
  const { module } = loadRouteFixture(); const host = routeHost()
  const checked = []
  host.overrides.set('managed.routeCheck', async ({ accountId }) => {
    checked.push(accountId)
    return { ok: true, value: { accountId, routeObservation: { status: 'ready', checkedAt: Date.now() } } }
  })
  const store = module.createRouterStore(host.call)
  try {
    await store.load('qwenwork')
    assert.equal(await store.qwenworkRouteCheckProblems(), true)
    assert.deepEqual(checked, ['b'], '只重测明确异常的账号')
    checked.length = 0
    assert.equal(await store.qwenworkRouteCheckProblems(), false, '全部正常时不发请求')
    assert.deepEqual(checked, [])
    assert.match(store.getSnapshot().notice, /没有需要重测的账号/)
  } finally { store.dispose() }
})

test('离线路由视图检测中界面不整页禁用：独立 pending 域 + 可取消，取消后状态复位', async () => {
  const { module } = loadRouteFixture(); const host = routeHost()
  const gate = deferred()
  host.overrides.set('managed.routeCheck', async ({ accountId }) => {
    if (accountId === 'a') await gate.promise
    return { ok: true, value: { accountId, routeObservation: { status: 'ready', checkedAt: Date.now() } } }
  })
  const store = module.createRouterStore(host.call)
  try {
    await store.load('qwenwork')
    assert.equal(await store.readHostSnapshots(), true, '先建立快照协议，显式刷新才走增量回读')
    const running = store.qwenworkRouteCheckAll()
    await tick()
    const during = store.getSnapshot()
    assert.equal(during.routeChecks.qwenwork.running, true)
    assert.equal(during.routeChecks.qwenwork.current, 'a')
    assert.deepEqual(Array.from(during.routeChecks.qwenwork.queued), ['b'])
    assert.equal(during.busy, false, '路由检测不能计入全局 busy')
    assert.equal(during.pending.route, undefined, '整页 loading 不能被拉起')
    assert.equal(during.pending['route:qwenwork'], true, '只锁检测自己的作用域')
    const accounts = store.getSnapshot().managed.qwenwork.accounts
    host.overrides.set('settings.snapshot', async () => ({ ok: true, value: { cursor: 'route-background', entries: {
      'qwenwork/managed.snapshot': { at: Date.now() + 1000, value: { provider: 'qwenwork', enabled: true, registered: true,
        accounts: accounts.map((account, index) => index === 0 ? { ...account, name: '后台更新账号' } : account) } },
    } } }))
    host.overrides.set('settings.refresh', async () => ({ ok: true, value: { updated: 1, failed: 0 } }))
    assert.equal(await store.refreshChannel(), true, '显式刷新不能把非阻塞路由 pending 误判为写冲突')
    assert.equal(store.getSnapshot().managed.qwenwork.accounts[0].name, '后台更新账号')
    // 走 provider 暴露的动作（界面上的「停止检测」按钮就是它），而不是内部函数。
    assert.equal(typeof store.qwenworkRouteCheckCancel, 'function')
    store.qwenworkRouteCheckCancel()
    gate.resolve()
    await running
    const after = store.getSnapshot()
    assert.equal(after.routeChecks.qwenwork.running, false)
    assert.equal(after.routeChecks.qwenwork.current, null)
    assert.match(after.notice, /已取消/)
  } finally { store.dispose() }
})

test('离线路由视图手动刷额度绕开旧快照，分别回填成功账号和失败账号', async () => {
  const { module } = loadRouteFixture(); const host = routeHost()
  const gate = deferred()
  const store = module.createRouterStore(host.call)
  try {
    await store.load('qwenwork')
    const old = store.getSnapshot().managed.qwenwork.accounts
    host.overrides.set('managed.snapshot', async () => gate.promise)
    const refreshing = store.refreshQuota('qwenwork')
    await tick()
    assert.equal(store.getSnapshot().quotaRefresh.qwenwork.running, true)
    assert.equal(store.getSnapshot().managed.qwenwork.accounts[0].balance, 10)
    const call = host.calls.findLast(c => c.method === 'managed.snapshot')
    assert.equal(call.payload.snapshot, undefined, '直接等本次实时采集，不二次请求通用快照')
    gate.resolve({ ok: true, value: { provider: 'qwenwork', accounts: [
      { ...old[0], balance: 0, updatedAt: Date.now() + 10 },
      { ...old[1], balance: null, error: 'upstream_error', updatedAt: null },
    ] } })
    assert.equal(await refreshing, false, '部分失败不能报全部成功')
    const state = store.getSnapshot()
    assert.equal(state.quotaRefresh.qwenwork.running, false)
    assert.equal(state.quotaRefresh.qwenwork.ok, 1)
    assert.equal(state.quotaRefresh.qwenwork.failed, 1)
    assert.equal(state.managed.qwenwork.accounts[0].balance, 0, '有效零余额也要立即更新')
    assert.equal(state.managed.qwenwork.accounts[1].balance, 20)
    assert.equal(state.managed.qwenwork.accounts[1].error, 'upstream_error')
  } finally { store.dispose() }
})

test('额度采集延迟回包不覆盖期间成功的账号状态写入', async () => {
  const { module, providerById } = loadRouteFixture(); const host = routeHost()
  const gate = deferred()
  const store = module.createRouterStore(host.call)
  try {
    await store.load('qwenwork')
    assert.equal(providerById('qwenwork').caps.routeCheck, true)
    const old = store.getSnapshot().managed.qwenwork.accounts
    host.overrides.set('managed.snapshot', async () => gate.promise)
    const refreshing = store.refreshQuota('qwenwork')
    await tick()
    assert.equal(await store.qwenworkUpdateAccount('a', '期间保存的备注', false), true)
    gate.resolve({ ok: true, value: { provider: 'qwenwork', accounts: old.map(account => ({ ...account, balance: 0 })) } })
    assert.equal(await refreshing, false, '出发后账号状态已变化时不能提交旧整卡回包')
    const account = store.getSnapshot().managed.qwenwork.accounts.find(row => row.id === 'a')
    assert.equal(account.name, '期间保存的备注')
    assert.equal(account.enabled, false)
    assert.equal(account.balance, 10, '旧额度回包也不能覆盖期间保留的读数')
    assert.equal(store.getSnapshot().quotaRefresh.qwenwork.error, true)
  } finally { store.dispose() }
})

test('离线路由视图的迟到快照不能覆盖刚完成的检测，临时未知也不能算路由异常', async () => {
  const { module } = loadRouteFixture(); const host = routeHost()
  const store = module.createRouterStore(host.call)
  try {
    await store.load('qwenwork')
    const rows = store.getSnapshot().managed.qwenwork.accounts
    host.overrides.set('managed.routeCheck', async ({ accountId }) => ({
      ok: true, value: { accountId, routeObservation: { status: 'unknown', checkedAt: Date.now() + 500 } },
    }))
    assert.equal(await store.qwenworkRouteCheckProblems(), true)
    assert.match(store.getSnapshot().notice, /1 个台账未能核实/)
    host.overrides.set('settings.snapshot', async () => ({ ok: true, value: {
      cursor: 'stale-route', entries: { 'qwenwork/managed.snapshot': { at: Date.now() + 1000, value: { accounts: rows } } },
    } }))
    assert.equal(await store.readHostSnapshots(), true)
    assert.equal(store.getSnapshot().managed.qwenwork.accounts[1].routeObservation.status, 'unknown')
  } finally { store.dispose() }
})

test('签到汇总区分已领、未确认积分和未收到回包', () => {
  const { module } = loadClient()
  const result = module.claimMessage({ results: [
    { outcome: { kind: 'already-claimed' } },
    { outcome: { kind: 'pending', pendingReason: 'response-unconfirmed' } },
    { outcome: { kind: 'pending', pendingReason: 'no-response' } },
    { outcome: { kind: 'pending' } },
    { outcome: { kind: 'claimed', pendingReason: 'response-unconfirmed' } },
  ] }, 'qodercn')
  for (const part of ['1 个已领', '已收到回包 · 积分未确认', '签到未收到结果', '签到结果未核实', '其中 1 个积分未确认']) assert.ok(result.includes(part), part)
})

test('签到标签区分余额净增量与上游奖励额', () => {
  const { module } = loadClient()
  const date = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
  const state = accounts => ({ checkin: { providers: { trae: { date, resetHour: 0, accounts } } } })
  assert.equal(module.checkinEntry(state([{ accountId: 'a', kind: 'claimed', credit: 100, creditEvidence: 'balance' }]), 'trae', 'a').tag[0], '已签到 +100')
  assert.equal(module.checkinEntry(state([{ accountId: 'a', kind: 'claimed', credit: 100, creditEvidence: 'upstream' }]), 'trae', 'a').tag[0], '已签到 · 奖励100')
  assert.equal(module.checkinEntry(state([{ accountId: 'a', kind: 'claimed', credit: 100 }]), 'trae', 'a').tag[0], '已签到 · 奖励100')
  assert.equal(module.checkinEntry(state([{ accountId: 'a', kind: 'claimed', credit: 100, pendingReason: 'response-unconfirmed' }]), 'trae', 'a').tag[0], '已签到 · 积分未确认')
})

test('千问办公账号管理主动勾选与撤回，目录拒绝显示原因，保存失败不回显同意', async () => {
  const host = hostFixture(), provider = 'qwenwork', id = 'qwenwork-aaaaaaaa'
  const localStorage = { getItem: key => key === 'eac-unified-router-last-provider' ? provider : null, setItem() {} }
  const account = { id, name: '办公账号', enabled: true, signedIn: true }
  host.overrides.set('managed.snapshot', async () => ({ ok: true, value: { provider, accounts: [account] } }))
  host.overrides.set('managed.models', async () => ({ ok: true, value: { provider, models: [], policyBlocked: [id] } }))
  const patches = []
  host.overrides.set('managed.updateAccount', async payload => {
    patches.push(JSON.parse(JSON.stringify(payload)))
    return { ok: true, value: { ...account, ...payload.patch } }
  })
  const { module, react } = loadClient(reactHarness(), { localStorage })
  let Settings
  const ctx = {
    slots: { inject(slot, run) { if (slot === 'settings.section') run() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } },
  }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return treeNodes(tree) }
  const hasText = s => render().some(n => n.children.some(c => typeof c === 'string' && c.includes(s)))
  const box = () => render().find(n => n.children.includes('我同意千问办公的数据使用政策')).children[0]
  try {
    render(); await tick()
    render().find(n => n.props.id === 'eac-tab-models').props.onClick()
    assert.ok(hasText('要求确认数据使用政策'))
    render().find(n => n.props.id === 'eac-tab-accounts').props.onClick()
    assert.ok(hasText('服务端要求同意数据使用政策'))
    render().find(n => n.props.className === 'eac-more').props.onClick()
    assert.equal(box().props.checked, false)
    for (const checked of [true, false]) {
      box().props.onChange({ target: { checked } })
      await tick()
      assert.deepEqual(patches.at(-1), { provider, accountId: id, patch: { dataPolicyAgreed: checked } })
      assert.equal(box().props.checked, checked)
    }
    host.overrides.set('managed.updateAccount', async () => ({ ok: false, error: { message: 'NEVER_DISPLAY' } }))
    box().props.onChange({ target: { checked: true } })
    await tick()
    assert.equal(box().props.checked, false)
    assert.ok(hasText('数据使用偏好保存失败'))
    assert.equal(hasText('NEVER_DISPLAY'), false)
  } finally { react.dispose() }
})

test('账号管理仅调整显示顺序：同名账号可移动，刷新或重开设置后保留，新账号追加', async () => {
  const storage = new Map([['eac-unified-router-last-provider', 'qwenwork']])
  const localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }
  const host = hostFixture()
  const managedRows = ['a', 'b', 'c'].map(id => ({
    id: `qwenwork-${id}`, name: '同名账号', enabled: id !== 'b', signedIn: true, credentialRef: 'DO_NOT_SAVE_ME',
  }))
  host.overrides.set('managed.snapshot', async ({ provider }) => ({
    ok: true, value: { provider, enabled: true, accounts: provider === 'qwenwork' ? managedRows : [] },
  }))
  const openSettings = async () => {
    const { module, react } = loadClient(reactHarness(), { localStorage })
    let Settings
    const ctx = {
      slots: { inject(slot, run) { if (slot === 'settings.section') run() }, register(_spec, view) { Settings = view } },
      connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } },
    }
    module.apply(ctx)
    const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
    render(); await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
    return { react, render }
  }
  const rows = tree => treeNodes(tree).filter(n => n.props.className === 'eac-row-item')
  const order = tree => rows(tree).map(n => n.props.key)
  const key = id => `qwenwork:account:qwenwork-${id}`
  const first = await openSettings()
  try {
    assert.deepEqual(order(first.render()), ['a', 'b', 'c'].map(key))
    treeNodes(rows(first.render())[0]).find(n => n.props.className === 'eac-more').props.onClick()
    const initial = treeNodes(rows(first.render())[0])
    assert.equal(initial.find(n => n.props['aria-label'] === '上移第 1 个账号：同名账号').props.disabled, true)
    const before = host.calls.length
    initial.find(n => n.props['aria-label'] === '下移第 1 个账号：同名账号').props.onClick()
    assert.deepEqual(order(first.render()), ['b', 'a', 'c'].map(key))
    assert.equal(host.calls.length, before, '显示排序不调用后端或改自动选号')
    assert.deepEqual(JSON.parse(storage.get('eac-unified-router-account-display-order')),
      { qwenwork: ['qwenwork-b', 'qwenwork-a', 'qwenwork-c'] })
    assert.ok(treeNodes(rows(first.render())[1]).some(n => n.props['aria-label'] === '上移第 2 个账号：同名账号'),
      '移动后仍保留所选账号的展开状态')
  } finally { first.react.dispose() }

  managedRows.unshift({ id: 'qwenwork-new', name: '新账号', enabled: true, signedIn: true })
  const reopened = await openSettings()
  try {
    assert.deepEqual(order(reopened.render()), ['b', 'a', 'c', 'new'].map(key))
  } finally { reopened.react.dispose() }
})

test('QwenWork 页头刷新等待全量信息并且立即更新计划、额度与模型', async () => {
  const { module } = loadClient()
  const fixture = hostFixture()
  let fresh = false
  let finish
  const gate = new Promise(resolve => { finish = resolve })
  const refreshes = []
  const seenCursors = []
  const store = module.createRouterStore(async (method, payload, signal) => {
    if (method === 'settings.refresh') {
      refreshes.push(payload)
      await gate
      fresh = true
      return { ok: true, value: { updated: 5, failed: 0 } }
    }
    if (method === 'settings.snapshot') {
      seenCursors.push(payload.cursor)
      const stamp = Date.now() + 1000
      return { ok: true, value: { cursor: fresh ? 'next' : 'old', entries: {
        'qwenwork/managed.snapshot': { at: stamp, value: { accounts: [
          { id: 'qwenwork-fixture', signedIn: true, name: '账号', plan: fresh ? 'Pro' : 'Free', balance: fresh ? 15 : 3 },
        ] } },
        'qwenwork/managed.models': { at: stamp, value: { models: [{ id: fresh ? 'new' : 'old', name: '模型' }], source: 'remote' } },
      } } }
    }
    return fixture.call(method, payload, signal)
  }, 'qwenwork')
  try {
    await store.readHostSnapshots()
    assert.equal(store.getSnapshot().managed.qwenwork.accounts[0].plan, 'Free')
    const pending = store.refreshChannel()
    assert.equal(store.isPending('channel-refresh:qwenwork'), true)
    assert.deepEqual(JSON.parse(JSON.stringify(refreshes)), [{ provider: 'qwenwork', full: true, wait: true }])
    assert.equal(store.getSnapshot().managed.qwenwork.accounts[0].balance, 3)
    assert.equal(await store.refreshChannel(), false)
    finish()
    assert.equal(await pending, true)
    assert.equal(store.getSnapshot().managed.qwenwork.accounts[0].plan, 'Pro')
    assert.equal(store.getSnapshot().managed.qwenwork.accounts[0].balance, 15)
    assert.equal(store.getSnapshot().managed.qwenwork.models[0].id, 'new')
    assert.equal(store.getSnapshot().notice, '渠道信息已更新。')
    assert.equal(seenCursors.at(-1), null)
  } finally { finish(); store.dispose() }
})

test('离线路由结论合并：直播空行权威不幽灵复活，unknown 快照让位 hold 受限，新手测优先在途旧读', async () => {
  const { module, providerById } = loadRouteFixture(); const host = routeHost()
  let live = {}
  host.overrides.set('managed.routeStatus', async () => ({ ok: true, value: { accounts: [{ accountId: 'b', ...live }] } }))
  let checkReply = { status: 'unknown', checkedAt: Date.now() + 500 }
  host.overrides.set('managed.routeCheck', async ({ accountId }) => ({ ok: true, value: { accountId, routeObservation: { ...checkReply } } }))
  const store = module.createRouterStore(host.call)
  try {
    await store.load('qwenwork')
    const tagsOf = () => {
      const rows = providerById('qwenwork').accounts(store.getSnapshot())
      return JSON.stringify(rows.rows.find(row => row.id === 'b')?.tags ?? [])
    }
    // 初始快照 b 是 restricted；直播成功读到空 → 权威空，不得退回快照幽灵复活。
    await store.refreshRouteStatus('qwenwork')
    assert.doesNotMatch(tagsOf(), /上游改路由或限制调用/, '直播空行权威，旧快照不得幽灵复活')
    // 直播 hold 中的受限结论（较旧）：快照 restricted 更新 → 仍显示受限。
    live = { routeObservation: { status: 'restricted', checkedAt: Date.now() - 60_000, servedModel: 'spark-x2.6-low' } }
    await store.refreshRouteStatus('qwenwork')
    assert.match(tagsOf(), /上游改路由或限制调用/)
    // 手测返回 unknown（更新）：快照 unknown 让位直播 hold 受限，不显示「路由未核实」。
    await store.qwenworkRouteCheck('b')
    assert.match(tagsOf(), /上游改路由或限制调用/, 'unknown 快照不得盖掉 hold 中的受限结论')
    assert.doesNotMatch(tagsOf(), /路由未核实/)
    // 手测返回 ready（更新、非 unknown）：优先于在途旧读。
    checkReply = { status: 'ready', checkedAt: Date.now() + 1000 }
    await store.qwenworkRouteCheck('b')
    assert.match(tagsOf(), /路由正常/, '新手测结论优先于在途旧读')
    assert.doesNotMatch(tagsOf(), /上游改路由或限制调用/)
    // 直播再次成功读到空：权威空，快照结论也不回填（宿主说没有就是没有）。
    await tick() // 等检测尾部的在途刷新落定，避免去重跳过下一次显式刷新
    live = {}
    await store.refreshRouteStatus('qwenwork')
    assert.doesNotMatch(tagsOf(), /路由正常/, '权威空直播行不回填快照')
    assert.doesNotMatch(tagsOf(), /上游改路由或限制调用/)
  } finally { store.dispose() }
})

test('离线路由状态：跨越手测写操作的在途旧读作废，不盖掉新结论', async () => {
  const { module, providerById } = loadRouteFixture(); const host = routeHost()
  let releaseOld
  const oldGate = new Promise(resolve => { releaseOld = resolve })
  let reads = 0
  host.overrides.set('managed.routeStatus', async () => {
    reads += 1
    if (reads === 1) {
      await oldGate
      return { ok: true, value: { accounts: [{ accountId: 'b' }] } } // 旧读：空行
    }
    return { ok: true, value: { accounts: [{ accountId: 'b', routeObservation: { status: 'restricted', checkedAt: Date.now() - 60_000, servedModel: 'spark-x2.6-low' } }] } }
  })
  host.overrides.set('managed.routeCheck', async ({ accountId }) => ({ ok: true, value: { accountId, routeObservation: { status: 'unknown', checkedAt: Date.now() + 500 } } }))
  const store = module.createRouterStore(host.call)
  try {
    await store.load('qwenwork')
    const tagsOf = () => {
      const rows = providerById('qwenwork').accounts(store.getSnapshot())
      return JSON.stringify(rows.rows.find(row => row.id === 'b')?.tags ?? [])
    }
    const oldRead = store.refreshRouteStatus('qwenwork') // 在途旧读（卡闸门）
    await store.qwenworkRouteCheck('b') // 写操作递增 writeRevision；其尾部刷新因在途去重被跳过
    releaseOld()
    await oldRead
    assert.match(tagsOf(), /路由未核实/, '旧读被作废：无直播行，回填快照 unknown')
    assert.doesNotMatch(tagsOf(), /上游改路由或限制调用/)
    await store.refreshRouteStatus('qwenwork') // 新读带回 hold 受限
    assert.match(tagsOf(), /上游改路由或限制调用/, 'unknown 快照让位直播 hold 受限')
  } finally { releaseOld(); store.dispose() }
})

test('离线路由视图：旧后台复核相位丢弃，不影响已有结论与前台相位', async () => {
  const timers = new Map()
  const { module, react } = loadRouteFixture(reactHarness(), {
    localStorage: { getItem: key => key === 'eac-unified-router-last-provider' ? 'qwenwork' : null, setItem() {} },
    document: { hidden: false }, setInterval: (fn, ms) => { timers.set(ms, fn); return ms },
    clearInterval: ms => timers.delete(ms),
  })
  const host = routeHost()
  let Settings
  let route = { phase: 'ledger-pending', routeObservation: { status: 'restricted', checkedAt: Date.now() + 100, servedModel: 'spark-x2.6-low' } }
  host.overrides.set('managed.routeStatus', async () => ({ ok: true, value: { accounts: [{ accountId: 'b', ...route }] } }))
  const ctx = {
    slots: { inject(slot, run) { if (slot === 'settings.section') run() }, register(_spec, view) { Settings = view } },
    connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } },
  }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  const labels = () => JSON.stringify(render())
  try {
    render(); await tick()
    treeNodes(render()).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
    render(); await tick()
    assert.doesNotMatch(labels(), /台账延迟 · 后台复核中/)
    assert.match(labels(), /上游改路由或限制调用/, '脏相位不压制结论')
    route = { phase: 'response' }
    timers.get(1500)(); await tick()
    assert.match(labels(), /等待上游响应/)
    assert.doesNotMatch(labels(), /上游改路由或限制调用/, '前台检测相位仍按既有语义压制结论标签')
  } finally { react.dispose() }
})

test('Loomy 批量按此次证据分三组；权限拒绝、无台账和缺少 1017 不算降级', async () => {
  const { module, providerById } = loadClient(undefined, {}, archivedClient('loomy')); const host = routeHost()
  const requestedModel = 'deepseek-v4.1-flash-1017', checkedAt = Date.now()
  const outcomes = {
    ledger: { status: 'ready', requestedModel, servedModel: 'spark-x2.6', reason: 'ledger-model' },
    report: { status: 'ready', requestedModel, reportedModel: 'GPT', reason: 'self-report-non-target' },
    hit: { status: 'restricted', requestedModel, reportedModel: 'Spark', reason: 'self-report-spark' },
    denied: { status: 'forbidden', requestedModel }, missing: { status: 'catalog-missing' },
    pending: { status: 'unknown', requestedModel, reason: 'ledger-not-ready', avoidanceUntil: checkedAt + 60_000 },
  }
  const accounts = Object.keys(outcomes).map(id => ({ id, enabled: true, signedIn: true, balance: 1, windows: [] }))
  host.overrides.set('managed.snapshot', async () => ({ ok: true, value: { enabled: true, registered: true, accounts } }))
  host.overrides.set('managed.routeCheck', async ({ accountId }) => ({ ok: true, value: { accountId, routeObservation: { checkedAt, ...outcomes[accountId] } } }))
  const store = module.createRouterStore(host.call, 'loomy')
  try {
    await store.load('loomy')
    assert.equal(await store.loomyRouteCheckAll(), true)
    const state = store.getSnapshot(), report = providerById('loomy').accounts(state).routeCheck
    assert.match(state.notice, /已检查 6 个账号，2 个未检出目标降级，1 个检出降级，3 个未核实/)
    assert.doesNotMatch(state.notice, /已检测|个正常|个异常|后台/)
    assert.equal(report.problemCount, 3) // 命中、403、缺少指定型号，可重测不等于已降级
    assert.equal(report.problemSummary, '3 个账号待重测')
  } finally { store.dispose() }
})

test('Loomy 待重测摘要、批量按钮和实际目标一致；普通未知、新号、过期历史不入批', async () => {
  const { module, providerById } = loadClient(undefined, {}, archivedClient('loomy')); const host = routeHost(), checkedAt = Date.now()
  const requestedModel = 'deepseek-v4.1-flash-1017'
  const previous = { status: 'unknown', reason: 'previous-detection', checkedAt, avoidanceUntil: checkedAt + 60_000 }
  const rows = Object.entries({ historical: previous,
    expired: { ...previous, avoidanceUntil: checkedAt - 1 }, unknown: { status: 'unknown', reason: 'ledger-not-ready', checkedAt },
    fresh: undefined, legit: { status: 'ready', reason: 'ledger-model', requestedModel, servedModel: requestedModel, checkedAt },
  }).map(([id, routeObservation]) => ({ id, routeObservation, signedIn: true, enabled: true, balance: 1, windows: [] }))
  host.overrides.set('managed.snapshot', async () => ({ ok: true, value: { accounts: rows } }))
  host.overrides.set('managed.routeCheck', async ({ accountId }) => ({ ok: true, value: { accountId,
    routeObservation: { status: 'ready', requestedModel, servedModel: requestedModel, reason: 'ledger-model', checkedAt: checkedAt + 1 } } }))
  const store = module.createRouterStore(host.call, 'loomy')
  const view = () => providerById('loomy').accounts(store.getSnapshot())
  try {
    await store.load('loomy')
    assert.equal(view().routeCheck.problemCount, 1)
    assert.equal(view().routeCheck.problemAction, '重测待查账号 1')
    assert.equal(view().routeCheck.problemSummary, '1 个账号待重测')
    assert.match(JSON.stringify(view().rows[0].tags), /待重测/)
    assert.equal(await store.loomyRouteCheckProblems(), true)
    assert.deepEqual(host.calls.filter(c => c.method === 'managed.routeCheck').map(c => c.payload.accountId), ['historical'])
    assert.equal(view().routeCheck.problemCount, 0)
  } finally { store.dispose() }
})

test('Loomy 旧浏览器缓存和迟到的宿主快照不能复活无 1017 证据的假绿', async () => {
  const requestedModel = 'deepseek-v4-flash-1017', checkedAt = Date.now()
  const legacy = { status: 'ready', servedModel: 'spark-x2.6-low', reason: 'ledger-model', checkedAt: checkedAt + 1000 }
  const base = { id: 'b', enabled: true, signedIn: true, balance: 1, windows: [] }
  const managed = { enabled: true, registered: true, accounts: [{ ...base, routeObservation: legacy }] }
  const cache = JSON.stringify({ managed: { loomy: managed } })
  const { module, providerById } = loadClient(reactHarness(), { localStorage: {
    getItem: key => key === 'eac-unified-router-cache-v1' ? cache : null, setItem() {},
  } }, archivedClient('loomy'))
  const host = routeHost(), gate = deferred(); let reads = 0
  const prior = { status: 'restricted', requestedModel, reportedModel: 'Spark', reason: 'self-report-spark', checkedAt: checkedAt - 1000 }
  const now = { status: 'unknown', requestedModel, reason: 'ledger-not-ready', checkedAt }
  host.overrides.set('managed.snapshot', async () => ({ ok: true, value: managed }))
  host.overrides.set('managed.routeStatus', async () => {
    const n = ++reads
    if (n === 2) await gate.promise
    return { ok: true, value: { accounts: [{ accountId: 'b', ...(n === 2 ? {} : { routeObservation: prior }) }] } }
  })
  host.overrides.set('managed.routeCheck', async ({ accountId }) => ({ ok: true, value: { accountId, routeObservation: now } }))
  const store = module.createRouterStore(host.call, 'loomy')
  const stateRow = () => store.getSnapshot().managed.loomy.accounts[0]
  const rendered = () => JSON.stringify(providerById('loomy').accounts(store.getSnapshot()).rows[0].tags)
  try {
    assert.equal(stateRow().routeObservation, undefined, '浏览器缓存收编时丢弃旧口径')
    await store.load('loomy')
    assert.equal(stateRow().routeObservation, undefined, '无 1017 请求 ID 的宿主快照也要过滤')
    await store.refreshRouteStatus('loomy')
    assert.match(rendered(), /本次检出降级/)
    const race = store.refreshRouteStatus('loomy')
    await store.loomyRouteCheck('b')
    assert.match(rendered(), /本次未核实/)
    gate.resolve(); await race
    assert.match(rendered(), /本次未核实/, '跨越写的旧空行不能盖掉刚完成的手测')
    await store.refreshRouteStatus('loomy')
    assert.match(rendered(), /本次未核实/, '时间更旧的受限结果不能假装成本次的结果')
    host.overrides.set('settings.snapshot', async () => ({ ok: true, value: { cursor: 'legacy', entries: {
      'loomy/managed.snapshot': { at: checkedAt + 5000, value: managed },
    } } }))
    await store.readHostSnapshots()
    assert.equal(stateRow().routeObservation.status, 'unknown', '再晚送到、甚至 checkedAt 更新的旧口径也不能覆盖')
    assert.doesNotMatch(rendered(), /路由正常|本次检出降级|本次未检出/)
  } finally { gate.resolve(); store.dispose() }
})

test('刷新额度与刷新渠道同时进行：都等同一个在途读取时，两条都成功（不会有一方误报失败）', async () => {
  const { module } = loadClient()
  const host = hostFixture()
  const slow = deferred()
  let reads = 0
  host.overrides.set('settings.snapshot', async () => {
    reads++
    if (reads === 2) await slow.promise
    return { ok: true, value: { cursor: `c${reads}`, entries: {
      'raccoon/credits.balances': { at: Date.now(), value: { accounts: [{ accountId: 'raccoon-a', balance: { total: 100 } }] } },
    } } }
  })
  host.overrides.set('settings.refresh', async () => ({ ok: true, value: { updated: 1, failed: 0 } }))
  const store = module.createRouterStore(host.call, 'raccoon')
  try {
    await store.load('raccoon', false)
    await store.readHostSnapshots()
    // 第二次读取挂在途：两条强制重读都要等它。
    const inFlight = store.readHostSnapshots()
    const quota = store.refreshQuota('raccoon')
    const channel = store.refreshChannel()
    slow.resolve()
    // 在途的普通读取完成时刷新域正持锁（busy），按既有规则作废；两条强制重读不受影响。
    await inFlight
    assert.equal(await quota, true, '额度刷新完成')
    assert.equal(await channel, true, '渠道刷新也完成：强制重读排队而不是直接判失败')
    assert.equal(reads, 4, '在途读取之后各补一次真正的新读')
  } finally { store.dispose() }
})

// ── 小浣熊转接登录（移动端）：手机系统浏览器不放行 127.0.0.1 回环导航，故移动端经
// 转接无头浏览器承载官方授权页，画面镜像到设置页；桌面仍走官方 loopback 授权。
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function mobileLoginFixture(t) {
  let sequence = 0, Settings
  const jobs = new Map(), host = hostFixture()
  const { module, react } = loadClient(reactHarness(), {
    navigator: { userAgent: ANDROID_UA },
    setTimeout(fn, ms) { const id = ++sequence; jobs.set(id, { fn, ms }); return id },
    clearTimeout(id) { jobs.delete(id) },
  })
  host.overrides.set('relay.frame', async () => ({ ok: true, value: {
    image: 'data:image/jpeg;base64,QUJD', url: 'https://xiaohuanxiong.com/authorize?state=PRIVATE#code', width: 390, height: 844,
  } }))
  host.overrides.set('login.poll', async () => ({ ok: true, value: { done: false } }))
  const calls = method => host.calls.filter(c => c.method === method)
  const run = async ms => {
    const due = [...jobs].filter(([, job]) => job.ms === ms)
    for (const [id, job] of due) if (jobs.delete(id)) void job.fn()
    await tick()
  }
  const mount = async () => {
    const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } },
      connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
    module.apply(ctx)
    const nodes = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return treeNodes(tree) }
    const buttons = label => nodes().filter(n => n.type === 'button' && n.children.includes(label))
    nodes(); await tick(); nodes().find(n => n.props.id === 'eac-tab-accounts').props.onClick()
    const start = async () => { buttons('添加账号')[0].props.onClick(); await tick() }
    return { nodes, buttons, start, text: () => nodes().flatMap(n => n.children.filter(c => typeof c === 'string')).join(' ') }
  }
  t.after(() => react.dispose())
  return { module, host, jobs, calls, run, mount, unmount: () => react.dispose() }
}

test('手机成品面板仅显示一个取消；旧画布、旧按钮及卸载都只能作用于自己的登录', async t => {
  const f = mobileLoginFixture(t), ui = await f.mount()
  await ui.start()
  const waiting = ui.buttons('取消登录')[0]
  assert.ok(waiting && !waiting.props.disabled)
  assert.doesNotMatch(ui.text(), /打开登录页|复制链接|检查登录/)
  await f.run(600)
  const canvas = ui.nodes().find(n => n.type === 'canvas')
  assert.ok(canvas)
  assert.doesNotMatch(ui.text(), /PRIVATE|authorize|打开登录页|复制链接|检查登录/)
  assert.equal(ui.nodes().filter(n => n.type === 'button' && n.children.some(c => /^取消/.test(c))).length, 1)
  const cancel = ui.buttons('取消登录')[0].props.onClick
  cancel(); await tick(); await ui.start(); await f.run(600)
  const [a, b] = f.calls('account.create').map(c => c.payload.relaySession)
  assert.notEqual(a, b)
  const click = node => node.props.onClick({ clientX: 10, clientY: 20,
    currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) } })
  click(canvas); cancel(); waiting.props.onClick(); await tick()
  assert.equal(f.calls('relay.input').length, 0)
  assert.deepEqual(f.calls('relay.cancel').map(c => c.payload.relaySession), [a])
  click(ui.nodes().find(n => n.type === 'canvas')); await tick()
  assert.equal(f.calls('relay.input')[0].payload.relaySession, b)
  f.unmount(); await tick()
  assert.deepEqual(f.calls('relay.cancel').map(c => c.payload.relaySession), [a, b])
  const count = f.calls('relay.frame').length
  await f.run(400); assert.equal(f.calls('relay.frame').length, count)
})

test('手机成品面板：兼容旧宿主及明确回退，普通授权不获取转接画面', async t => {
  for (const loginMode of [undefined, 'url']) {
    const f = mobileLoginFixture(t), ui = await f.mount()
    f.host.overrides.set('account.create', async () => ({ ok: true, value: {
      accountId: 'pending', loginUrl: 'https://xiaohuanxiong.com/authorize', loginMode,
    } }))
    await ui.start(); await f.run(600)
    assert.match(ui.text(), /转接不可用/)
    assert.ok(ui.nodes().some(n => n.type === 'a' && n.children.includes('打开登录页')))
    assert.equal(ui.buttons('检查登录').length, 1)
    assert.equal(f.calls('relay.frame').length + f.calls('login.poll').length, 0)
    f.unmount(); assert.equal(f.calls('relay.cancel').length, 0)
  }
})

test('登录切卡暂停截图，切回恢复，超时清空，不累积已执行定时器', async t => {
  const f = mobileLoginFixture(t), store = f.module.createRouterStore(f.host.call, 'raccoon')
  t.after(() => store.dispose())
  await store.load(); await store.startLogin(); await f.run(600)
  const count = f.jobs.size
  for (let i = 0; i < 16; ++i) { await f.run(400); await f.run(1500) }
  assert.equal(f.jobs.size, count)
  await store.load('trae'); await f.run(400)
  assert.equal(f.calls('relay.frame').length, 17)
  await store.load('raccoon'); await f.run(400)
  assert.equal(f.calls('relay.frame').length, 18)
  await f.run(600_000)
  assert.equal(store.getSnapshot().login, null); assert.equal(store.getSnapshot().relay, null)
  assert.equal(f.calls('relay.cancel').length, 1)
  assert.match(store.getSnapshot().notice, /超时/)
  await f.run(400); await f.run(1500)
  assert.equal(f.calls('relay.frame').length, 18)
})

test('切卡后只查本地登录回执，成功时释放画面且不改当前卡，切回可重新添加', async t => {
  const f = mobileLoginFixture(t), store = f.module.createRouterStore(f.host.call, 'raccoon')
  t.after(() => store.dispose())
  await store.load(); await store.startLogin(); await f.run(600)
  await store.load('trae'); store.message('当前卡操作')
  f.host.overrides.set('login.poll', async () => ({ ok: true, value: { done: true, success: true } }))
  await f.run(400); await f.run(1500)
  assert.equal(f.calls('relay.frame').length, 1)
  assert.equal(store.getSnapshot().provider, 'trae')
  assert.equal(store.getSnapshot().notice, '当前卡操作')
  assert.equal(store.getSnapshot().relay, null)
  await store.load('raccoon'); assert.equal(store.getSnapshot().login, null)
  assert.equal(await store.startLogin(), true)
})

test('转接登录只完成一次：慢截图不阻塞回执，手动检查合并，成功只实时刷新一次', async t => {
  const f = mobileLoginFixture(t), store = f.module.createRouterStore(f.host.call, 'raccoon')
  t.after(() => store.dispose())
  const frame = deferred(), poll = deferred()
  f.host.overrides.set('relay.frame', () => frame.promise)
  f.host.overrides.set('login.poll', () => poll.promise)
  await store.load(); await store.startLogin(); await f.run(600)
  const checking = store.pollLogin()
  assert.equal(f.calls('login.poll').length, 1)
  const before = f.calls('account.list').length
  poll.resolve({ ok: true, value: { done: true, success: true } })
  assert.equal(await checking, true)
  frame.resolve({ ok: true, value: { image: 'late' } }); await tick(); await f.run(1500)
  assert.equal(store.getSnapshot().login, null); assert.ok(!store.getSnapshot().relay)
  assert.equal(f.calls('account.list').length, before + 1)
  assert.equal(f.calls('login.poll').length, 1)
  assert.match(store.getSnapshot().notice, /登录成功/)
})

test('启动期间取消：未确认的会话不会开始截图，延迟回执也不会复活', async t => {
  const f = mobileLoginFixture(t), ui = await f.mount(), gate = deferred()
  f.host.overrides.set('account.create', () => gate.promise)
  await ui.start()
  const pending = f.calls('account.create')[0]
  assert.ok(!ui.buttons('取消登录')[0].props.disabled)
  ui.buttons('取消登录')[0].props.onClick(); await tick()
  assert.ok(pending.signal.aborted)
  assert.equal(f.calls('relay.cancel')[0].payload.relaySession, pending.payload.relaySession)
  gate.resolve({ ok: true, value: { accountId: 'late', loginMode: 'relay', relaySession: pending.payload.relaySession } })
  await tick(); await f.run(600)
  assert.equal(f.calls('relay.frame').length, 0); assert.equal(ui.buttons('取消登录').length, 0)
  assert.equal(ui.buttons('添加账号').length, 1)
})

test('转接连续失败自动退出，不重复取消，失败不显示上游内容', async t => {
  const f = mobileLoginFixture(t), ui = await f.mount()
  f.host.overrides.set('login.poll', async () => { throw new Error('PRIVATE') })
  await ui.start(); await f.run(600)
  for (let i = 0; i < 6; i++) await f.run(1500)
  assert.equal(f.calls('login.poll').length, 5)
  assert.equal(f.calls('relay.cancel').length, 1)
  assert.equal(ui.buttons('取消登录').length, 0)
  assert.match(ui.text(), /转接连接中断/); assert.doesNotMatch(ui.text(), /PRIVATE/)
  f.unmount(); assert.equal(f.calls('relay.cancel').length, 1)
})

test('移动端小浣熊登录走转接：account.create 带 method=relay，轮询画面与回执，输入/取消接线', async () => {
  const { module } = loadClient(reactHarness(), { navigator: { userAgent: ANDROID_UA } })
  const host = hostFixture()
  host.overrides.set('relay.frame', async () => ({ ok: true, value: { image: 'data:image/jpeg;base64,AAA', url: 'https://xiaohuanxiong.com/authorize', width: 390, height: 844 } }))
  host.overrides.set('login.poll', async () => ({ ok: true, value: { done: false } }))
  const store = module.createRouterStore(host.call, 'raccoon')
  try {
    await store.load('raccoon')
    assert.equal(await store.startLogin(), true)
    assert.equal(host.calls.find(call => call.method === 'account.create').payload.method, 'relay')
    assert.equal(store.getSnapshot().login.relay, true)
    // 轮询：画面帧 + 登录回执。
    await new Promise(resolve => setTimeout(resolve, 900))
    assert.ok(host.calls.some(call => call.method === 'relay.frame'), '应轮询转接画面')
    assert.ok(host.calls.some(call => call.method === 'login.poll'), '应轮询登录回执')
    const relay = store.getSnapshot().relay
    assert.equal(relay?.provider, 'raccoon')
    assert.equal(relay?.inputCall?.join(','), `relayInput,${relay.session}`)
    assert.equal(relay?.cancelCall?.join(','), `relayCancel,${relay.session}`)
    assert.equal(relay.session, host.calls.find(call => call.method === 'account.create').payload.relaySession)
    await store.relayInput(relay.session, { type: 'click', x: 10, y: 20 })
    const forwarded = host.calls.at(-1)
    assert.equal(forwarded.method, 'relay.input')
    assert.equal(forwarded.payload.type, 'click')
    assert.equal(forwarded.payload.x, 10)
    assert.equal(forwarded.payload.y, 20)
    assert.equal(forwarded.payload.relaySession, relay.session)
    assert.equal(forwarded.payload.provider, 'raccoon')
    await store.relayCancel(relay.session)
    assert.ok(host.calls.some(call => call.method === 'relay.cancel'))
    assert.equal(store.getSnapshot().relay, null)
    assert.equal(store.getSnapshot().login, null)
  } finally { store.dispose() }
})

test('转接登录落定即自动刷新账号列表并收掉画面与登录等待', async () => {
  const { module } = loadClient(reactHarness(), { navigator: { userAgent: ANDROID_UA } })
  const host = hostFixture()
  host.overrides.set('relay.frame', async () => ({ ok: true, value: { image: 'data:image/jpeg;base64,AAA', url: 'https://xiaohuanxiong.com/authorize', width: 390, height: 844 } }))
  host.overrides.set('login.poll', async () => ({ ok: true, value: { done: true, success: true } }))
  const store = module.createRouterStore(host.call, 'raccoon')
  try {
    await store.load('raccoon')
    assert.equal(await store.startLogin(), true)
    await new Promise(resolve => setTimeout(resolve, 900))
    assert.equal(store.getSnapshot().relay, null)
    assert.equal(store.getSnapshot().login, null)
    const reads = host.calls.filter(call => call.method === 'account.list')
    assert.equal(reads.at(-1).payload.snapshot, undefined, '登录后重读必须绕过旧快照')
  } finally { store.dispose() }
})

test('桌面端小浣熊登录不带转接：仍走官方 loopback 授权，界面保留「打开登录页」', async () => {
  const { module, react } = loadClient(reactHarness(), { navigator: { userAgent: DESKTOP_UA } })
  const host = hostFixture(); let Settings
  const ctx = { slots: { inject(_slot, run) { run() }, register(_spec, view) { Settings = view } }, connection: { rpc: { call(_p, _s, req, signal) { return host.call(req.method, req.payload, signal) } } } }
  module.apply(ctx)
  const render = () => { react.begin(); const tree = Settings({ ctx }); react.flush(); return tree }
  render(); await tick(); render()
  treeNodes(render()).find(n => n.props.id === 'eac-tab-accounts').props.onClick()
  treeNodes(render()).find(n => n.type === 'button' && n.children.includes('添加账号')).props.onClick()
  await tick()
  const create = host.calls.find(call => call.method === 'account.create')
  assert.equal(create.payload.method, undefined, '桌面端不声明转接')
  const tree = render()
  assert.ok(treeNodes(tree).some(n => n.type === 'a' && n.children.includes('打开登录页')), '桌面端保留打开登录页入口')
  assert.ok(!host.calls.some(call => call.method === 'relay.frame'), '桌面端不轮询转接画面')
  react.dispose()
})
