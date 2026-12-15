// 统一生图工具（`image_generate`）回归：
// 三个渠道（Agnes / 百炼 / 商汤）不再各注册一个工具，而是共用一个；
// 模型清单按「已启用且能取到 Key」的渠道现算，全局开关关闭时直接拒绝。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  registerTools, registerBailianTools, registerSenseNovaTools, registerImageProvider,
  registerUnifiedImageTool, pickImageProvider, IMAGE_GENERATE_TOOL_NAME,
} from '../lib/image-tools.js'
import {
  __resetImageProviders, listImageProviders, listUsableImageProviders,
} from '../lib/image-registry.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2sAAAAASUVORK5CYII=', 'base64')
const out = { attachmentId: 'sha256:' + 'c'.repeat(64), mediaType: 'image/png', bytes: PNG.length, width: 1, height: 1 }

function options(key, calls) {
  return {
    tools: { register(tool) { options.definition = tool; return () => {} } },
    defineTool: value => value,
    resolveKey: async () => key,
    attachments: {
      async readImage() { return { data: PNG } },
      async saveImage(data) { return { ...out, bytes: data.length } },
    },
    async fetchImpl(url, init) {
      calls.push({ url, body: JSON.parse(init.body) })
      return Response.json({ data: [{ b64_json: PNG.toString('base64') }] })
    },
  }
}

test('三个渠道只登记数据，工具只有一个', () => {
  __resetImageProviders()
  const disposeAgnes = registerTools(options('k1', []))
  const disposeBailian = registerBailianTools(options('k2', []))
  const disposeSense = registerSenseNovaTools(options('k3', []))
  try {
    assert.deepEqual(listImageProviders().map(provider => provider.id), ['agnes', 'bailian', 'sensenova'])
    // 每个渠道只声明自己的图像模型。
    const agnes = listImageProviders().find(provider => provider.id === 'agnes')
    assert.deepEqual(agnes.image.models, ['agnes-image-2.5-flash', 'agnes-image-2.1-flash'])
  } finally {
    disposeAgnes(); disposeBailian(); disposeSense()
  }
  assert.deepEqual(listImageProviders(), [])
})

test('工具名统一为 image_generate，模型按可用渠道枚举', async () => {
  __resetImageProviders()
  const calls = []
  const opts = options('k1', calls)
  const disposeData = registerTools(opts)
  const disposeTool = registerUnifiedImageTool({ ...opts, isEnabled: () => true })
  try {
    assert.equal(options.definition.name, IMAGE_GENERATE_TOOL_NAME)
    assert.equal(IMAGE_GENERATE_TOOL_NAME, 'image_generate')
    // 省略 model → 第一个可用渠道的第一个模型。
    const usable = await listUsableImageProviders()
    assert.deepEqual(usable.map(provider => provider.id), ['agnes'])
    const picked = pickImageProvider(usable, undefined)
    assert.equal(picked.spec.id, 'agnes')
    assert.equal(picked.spec.models[0], 'agnes-image-2.5-flash')
    // `provider/model` 精确命中。
    const pickedSecond = pickImageProvider(usable, 'agnes/agnes-image-2.1-flash')
    assert.equal(pickedSecond.spec.id, 'agnes')
    assert.ok(pickedSecond.spec.models.includes('agnes-image-2.1-flash'))
    // 未登记的模型 → null（不静默换模型）。
    assert.equal(pickImageProvider(usable, 'agnes/nope'), null)
    assert.equal(pickImageProvider(usable, 'other/agnes-image-2.5-flash'), null)
  } finally { disposeTool(); disposeData() }
})

test('全局开关关闭时拒绝执行，且不读 Key 不发请求', async () => {
  __resetImageProviders()
  const calls = []
  const opts = options('k1', calls)
  const disposeData = registerTools(opts)
  let enabled = false
  const disposeTool = registerUnifiedImageTool({ ...opts, isEnabled: () => enabled })
  try {
    await assert.rejects(
      options.definition.execute({ prompt: '画图' }, { signal: new AbortController().signal }),
      /图像生成未启用/)
    assert.equal(calls.length, 0, '关闭时不得发请求')
    enabled = true
    await options.definition.execute({ prompt: '画图' }, { signal: new AbortController().signal })
    assert.equal(calls.length, 1, '打开后正常出图')
  } finally { disposeTool(); disposeData() }
})

test('没有可用渠道时给出可操作提示（不静默失败）', async () => {
  __resetImageProviders()
  const calls = []
  const opts = options(null, calls)
  const disposeData = registerTools(opts)
  const disposeTool = registerUnifiedImageTool({ ...opts, isEnabled: () => true })
  try {
    assert.deepEqual(await listUsableImageProviders(), [], '没 Key 的渠道不算可用')
    await assert.rejects(
      options.definition.execute({ prompt: '画图' }, { signal: new AbortController().signal }),
      /没有可用的图像渠道/)
  } finally { disposeTool(); disposeData() }
})

test('注销幂等：重复调用不抛，且不会误删别的渠道登记', () => {
  __resetImageProviders()
  const disposeAgnes = registerTools(options('k1', []))
  const disposeBailian = registerBailianTools(options('k2', []))
  disposeAgnes(); disposeAgnes()
  assert.deepEqual(listImageProviders().map(provider => provider.id), ['bailian'])
  disposeBailian()
  assert.deepEqual(listImageProviders(), [])
})

// ---- 账号绑定执行钩子（P2-0）：请求构造 / 出站 / 响应解析整段委托给渠道，公开输出形状不变 ----

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20, 0x11)])
const PUBLIC_KEYS = ['provider', 'model', 'operation', 'image']

/** 账号绑定条目 + 统一工具的测试装配；`hooks` 记录钩子实际收到的参数。 */
function hookHarness({ context = { id: 'acct-1' }, bytes = PNG, declaredType, usage, enabled = () => true, toolEnabled = () => true,
  onExecute, references } = {}) {
  const hooks = []
  const saved = []
  const reads = { context: 0, key: 0, fetch: 0 }
  const entry = {
    id: 'fixture-bound', title: 'Fixture Bound',
    image: { models: ['bound-a', 'bound-b'], sizes: ['2K', '3K'], ratios: ['1:1', '16:9'],
      async execute(params, images, options) {
        hooks.push({ params, images, options })
        if (onExecute) return onExecute(params, images, options)
        return { bytes, ...(declaredType ? { mediaType: declaredType } : {}), ...(usage ? { usage } : {}) }
      } },
    resolveContext: async () => { reads.context += 1; return typeof context === 'function' ? context() : context },
    // 账号绑定条目即使带 resolveKey 也不该被读到。
    resolveKey: async () => { reads.key += 1; return 'should-not-be-read' },
    isEnabled: enabled,
  }
  const opts = {
    tools: { register(tool) { opts.definition = tool; return () => {} } },
    defineTool: value => value,
    attachments: {
      async readImage() { return { data: PNG } },
      async saveImage(data) {
        saved.push(data)
        return { ...out, mediaType: data.mediaType, bytes: data.data.length }
      },
    },
    async fetchImpl() { reads.fetch += 1; assert.fail('账号绑定路径不得经执行器的 fetchImpl 出站') },
  }
  const disposeData = registerImageProvider(entry)
  const disposeTool = registerUnifiedImageTool({ ...opts, isEnabled: toolEnabled })
  const run = (args = {}, exec = {}) => opts.definition.execute({ prompt: '画一只猫', ...args },
    { signal: new AbortController().signal, ...exec })
  return { hooks, saved, reads, run, dispose() { disposeTool(); disposeData() } }
}

test('执行钩子：可用性按 resolveContext 判定并进入模型枚举；显式 provider/model 精确命中，错配不静默换渠道', async () => {
  __resetImageProviders()
  const h = hookHarness()
  const legacyDispose = registerTools(options('legacy-key', []))
  try {
    const usable = await listUsableImageProviders()
    assert.deepEqual(usable.map(provider => provider.id), ['fixture-bound', 'agnes'])
    assert.equal(pickImageProvider(usable, 'fixture-bound/bound-b').model, 'bound-b')
    assert.equal(pickImageProvider(usable, 'agnes/bound-a'), null, '模型不得跨渠道命中')
    assert.equal(pickImageProvider(usable, 'fixture-bound/nope'), null)
    const value = await h.run({ model: 'fixture-bound/bound-b', size: '3K', ratio: '16:9' })
    assert.deepEqual(Object.keys(value), PUBLIC_KEYS, '公开输出形状不变')
    assert.equal(value.provider, 'fixture-bound')
    assert.equal(value.model, 'bound-b')
    assert.equal(h.reads.key, 0, '账号绑定条目不读 Key')
    assert.equal(h.reads.fetch, 0, '钩子自行出站，执行器不发请求')
  } finally { h.dispose(); legacyDispose() }
})

test('执行钩子：收到的是档位原值（已按声明校验）与 data URI 参考图；context 与可用性判据同源', async () => {
  __resetImageProviders()
  const context = { id: 'acct-7', extra: 'kept' }
  const h = hookHarness({ context })
  try {
    const session = { deriveMessages: () => [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:' + 'a'.repeat(64), bytes: PNG.length } }] }] }
    const controller = new AbortController()
    const value = await h.run({ references: ['sha256:' + 'a'.repeat(64)], size: '3K' }, { signal: controller.signal, agent: { session } })
    const [call] = h.hooks
    // refs 不进 params：参考图已由共享执行器读成 data URI 放在 images 里（与 legacy 的 request 同口径）。
    assert.deepEqual(call.params, { model: 'bound-a', size: '3K', ratio: '1:1', prompt: '画一只猫' })
    assert.equal(call.images.length, 1)
    assert.match(call.images[0], /^data:image\/png;base64,/)
    assert.equal(call.options.context, context, '执行时重新解析的上下文对象原样交给钩子（附加字段保留）')
    // 钩子收到的是「调用方 signal × 工具生命周期 × 超时」的合成 signal（取消行为见下一条用例）。
    assert.ok(call.options.signal instanceof AbortSignal)
    assert.equal(value.operation, 'edit')
    // listUsable 一次 + 执行前复核一次：同源判据，不多读。
    assert.equal(h.reads.context, 2)
  } finally { h.dispose() }
})

test('执行钩子：落盘格式以魔数为准，不信任钩子声明的 mediaType；usage 回执不进公开输出', async () => {
  __resetImageProviders()
  const jpeg = hookHarness({ bytes: JPEG, declaredType: 'image/png' })
  try {
    await jpeg.run()
    assert.equal(jpeg.saved[0].mediaType, 'image/jpeg')
    assert.equal(jpeg.saved[0].name, 'fixture-bound-image.jpg')
  } finally { jpeg.dispose() }
  const png = hookHarness({ declaredType: 'image/jpeg', usage: { credits: 3 } })
  try {
    const value = await png.run()
    assert.equal(png.saved[0].mediaType, 'image/png')
    assert.equal(Object.hasOwn(value, 'usage'), false, '公开契约不变：不新增 usage 键')
    assert.deepEqual(Object.keys(value), PUBLIC_KEYS)
  } finally { png.dispose() }
})

test('执行钩子：全局开关关闭时拒绝且不解析账号；无可用账号时在读参考图之前拒绝', async () => {
  __resetImageProviders()
  const off = hookHarness({ toolEnabled: () => false })
  try {
    await assert.rejects(off.run(), /图像生成未启用/)
    assert.equal(off.reads.context, 0, '关闭时不解析账号上下文')
    assert.equal(off.hooks.length, 0)
  } finally { off.dispose() }
  // 可用性判据通过之后、执行前复核时账号已不可用（选择后到执行前账号可能被移除）：在读参考图之前拒绝。
  for (const late of [null, { id: '' }]) {
    const none = hookHarness({ context: () => (none.reads.context <= 1 ? { id: 'acct-1' } : late) })
    try {
      await assert.rejects(none.run({ references: ['sha256:' + 'a'.repeat(64)] }), /暂无可用账号/)
      assert.equal(none.hooks.length, 0, '无可用账号时不得调用钩子')
      assert.equal(none.saved.length, 0)
    } finally { none.dispose() }
  }
  // 渠道级开关关闭：条目已登记但不可用，不进入模型枚举、不解析账号。
  const disabled = hookHarness({ enabled: () => false })
  try {
    assert.deepEqual((await listUsableImageProviders()).map(provider => provider.id), [])
    assert.equal(disabled.reads.context, 0)
    await assert.rejects(disabled.run(), /没有可用的图像渠道/)
  } finally { disabled.dispose() }
})

test('执行钩子：抛出的安全文案原样透出并保留 code；非 Error / 空文案 / 超长文案泛化；取消表现为取消', async () => {
  __resetImageProviders()
  const unavailable = hookHarness({ onExecute: () => { const error = new Error('图片已生成，但取回失败；请稍后用原任务查询，不要重复提交。'); error.code = 'IMAGE_UNAVAILABLE'; throw error } })
  try {
    await assert.rejects(unavailable.run(), error => {
      assert.match(error.message, /图片已生成，但取回失败/)
      assert.equal(error.code, 'IMAGE_UNAVAILABLE')
      return true
    })
    assert.equal(unavailable.saved.length, 0, '失败不写附件')
  } finally { unavailable.dispose() }
  for (const [label, thrown, pattern] of [
    ['非 Error 抛出值', () => { throw 'upstream said: token=SECRET' }, /^Fixture Bound 图片生成失败。$/],
    ['空文案', () => { throw new Error('   ') }, /^Fixture Bound 图片生成失败。$/],
    ['超长文案', () => { throw new Error('x'.repeat(501)) }, /^Fixture Bound 图片生成失败。$/],
  ]) {
    const h = hookHarness({ onExecute: thrown })
    try {
      await assert.rejects(h.run(), error => {
        assert.match(error.message, pattern)
        assert.ok(!error.message.includes('SECRET'), `${label}：内部信息不得外泄`)
        return true
      })
    } finally { h.dispose() }
  }
  const controller = new AbortController()
  const cancelled = hookHarness({ onExecute: (_params, _images, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true })
  }) })
  try {
    const pending = cancelled.run({}, { signal: controller.signal })
    controller.abort()
    await assert.rejects(pending, error => error.name === 'AbortError', '取消不得被包装成渠道失败')
  } finally { cancelled.dispose() }
})

test('执行钩子：空字节 / 非图像字节 / 超过 40 MiB 在本地拒绝，不写附件', async () => {
  __resetImageProviders()
  for (const [label, bytes, pattern] of [
    ['空字节', Buffer.alloc(0), /未返回图片数据/],
    ['非图像字节', Buffer.from('<html>not an image</html>'), /无法识别的图片格式/],
    ['超过 40 MiB', Buffer.concat([PNG, Buffer.alloc(40 * 1024 * 1024)]), /超过 40 MiB/],
  ]) {
    const h = hookHarness({ bytes })
    try {
      await assert.rejects(h.run(), pattern)
      assert.equal(h.saved.length, 0, `${label}：不得写入附件`)
    } finally { h.dispose() }
  }
})

test('有 execute 无 request 的声明有效；request 与 execute 都缺被拒；legacy 登记路径不变', () => {
  __resetImageProviders()
  const dispose = registerImageProvider({ id: 'fixture-bound', title: 'Fixture Bound',
    image: { models: ['bound-a'], sizes: ['2K'], ratios: ['1:1'], execute: async () => ({ bytes: PNG }) },
    resolveContext: async () => ({ id: 'acct-1' }), isEnabled: () => true })
  try {
    const [entry] = listImageProviders()
    assert.equal(typeof entry.resolveContext, 'function')
    assert.equal(Object.hasOwn(entry.image, 'request'), false)
  } finally { dispose() }
  assert.throws(() => registerImageProvider({ id: 'fixture-bound', title: 'X', image: { models: ['m'], sizes: ['2K'], ratios: ['1:1'] } }), /声明无效/)
  assert.deepEqual(listImageProviders(), [])
})

test('执行钩子错误防线的第二道闸：含链接 / 签名 / 凭据 / 程序错误 / 上游原文的文案一律泛化，只保留形状安全的 code', async () => {
  __resetImageProviders()
  const leaky = [
    ['签名 URL', '取回失败：https://bucket.cos.ap-beijing.myqcloud.com/a/x.png?q-signature=abc& q-ak=AKID',
      /abc|AKID|myqcloud|q-signature|https/],
    ['裸主机', '无法连接 cdn.example.com，请稍后重试', /cdn\.example\.com/],
    ['无协议的 // 路径与 www', '资源地址 //img.example.net/a.png 或 www.example.org/x', /example/],
    ['查询串里的签名键', '下载被拒（X-Amz-Signature=deadbeef）', /deadbeef|Signature/i],
    ['查询串里的令牌键', '下载被拒 token=ZmFrZQ', /ZmFrZQ|token=/],
    ['Bearer 凭据', '上游拒绝：Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig', /eyJhbGci|Bearer/i],
    ['sk- 形态的 Key', '鉴权失败 sk-abcdefghijklmnopqrstuvwxyz0123', /sk-[a-z0-9]{8,}/],
    ['程序错误原文', 'TypeError: Cannot read properties of undefined (reading \'data\')', /TypeError|Cannot read/],
    ['运行时异常原文', 'fetch failed: connect ECONNREFUSED 10.0.0.8:443', /ECONNREFUSED|10\.0\.0\.8/],
    ['上游响应原文', '{"code":40001,"msg":"insufficient balance"}', /40001|insufficient/],
    ['控制字符', '图片已生成\u0000\u001b[31m 但取回失败', /\u0000|\u001b/],
  ]
  for (const [label, message, secret] of leaky) {
    const h = hookHarness({ onExecute: () => { const error = new Error(message); error.code = 'IMAGE_UNAVAILABLE'; throw error } })
    try {
      await assert.rejects(h.run(), error => {
        assert.equal(error.message, 'Fixture Bound 图片生成失败。', `${label}：整条文案泛化`)
        assert.ok(!secret.test(error.message), `${label}：敏感内容不得外泄`)
        assert.equal(error.code, 'IMAGE_UNAVAILABLE', `${label}：安全的 code 保留（区分「已生成已扣费」不依赖文案）`)
        return true
      })
    } finally { h.dispose() }
  }
  // code 本身也要形状安全：夹带链接 / 空白 / 超长的 code 不保留。
  for (const code of ['https://evil.example/x', 'IMAGE UNAVAILABLE', 'x'.repeat(65), '', 42]) {
    const h = hookHarness({ onExecute: () => { const error = new Error('取回失败'); error.code = code; throw error } })
    try {
      await assert.rejects(h.run(), error => {
        assert.equal(error.message, '取回失败')
        assert.equal(error.code, undefined)
        return true
      })
    } finally { h.dispose() }
  }
  // 非 Error 的抛出值：文案泛化；对象形态里形状安全的 code 仍保留。
  const thrown = hookHarness({ onExecute: () => { throw { code: 'AUTH_CHANGED', message: 'upstream said: token=SECRET' } } })
  try {
    await assert.rejects(thrown.run(), error => {
      assert.equal(error.message, 'Fixture Bound 图片生成失败。')
      assert.equal(error.code, 'AUTH_CHANGED')
      return true
    })
  } finally { thrown.dispose() }
  // 正常的中文安全文案不受影响：档位、比例、模型 id、大写错误码词都不是链接或凭据。
  for (const message of [
    '图片已生成，但取回失败；请不要重复提交，稍后用原任务查询。',
    '尺寸超出上限：2K 档最大 2048x2048，16:9 比例下为 2048x1152，请降低档位（1K）或换比例（1:1）。',
    '模型 hunyuan-image-alpha-edit 不支持文生图，请改用 hunyuan-image-alpha。',
    '账号已停用（AUTH_CHANGED），请重新启用后再试。',
    '图片响应超过 40 MiB。',
  ]) {
    const h = hookHarness({ onExecute: () => { throw new Error(message) } })
    try { await assert.rejects(h.run(), error => error.message === message) }
    finally { h.dispose() }
  }
})
