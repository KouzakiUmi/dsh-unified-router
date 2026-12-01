// 统一生图工具（`image_generate`）回归：
// 三个渠道（Agnes / 百炼 / 商汤）不再各注册一个工具，而是共用一个；
// 模型清单按「已启用且能取到 Key」的渠道现算，全局开关关闭时直接拒绝。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  registerTools, registerBailianTools, registerSenseNovaTools,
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
