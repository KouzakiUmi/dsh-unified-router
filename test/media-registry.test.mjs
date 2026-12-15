import test from 'node:test'
import assert from 'node:assert/strict'
import { registerMediaProvider, listMediaProviders, listUsableMediaProviders, pickMediaProvider, mediaModelsOf, __resetMediaProviders } from '../lib/media-registry.js'
import { fixtureProvider } from './media-fixtures.mjs'

test.afterEach(() => __resetMediaProviders())

test('注册 / 注销与模态过滤', () => {
  const dispose = registerMediaProvider(fixtureProvider())
  assert.equal(listMediaProviders().length, 1)
  assert.equal(listMediaProviders('audio').length, 1)
  assert.equal(listMediaProviders('video').length, 1)
  dispose()
  assert.equal(listMediaProviders().length, 0)
  dispose() // 幂等
})

test('非法声明 fail-closed', () => {
  assert.throws(() => registerMediaProvider({}), /媒体提供方声明无效/)
  assert.throws(() => registerMediaProvider({ id: 'x', modalities: {}, resolveContexts: async () => [], isEnabled: () => true }), /媒体提供方声明无效/)
  assert.throws(() => registerMediaProvider({ id: 'x', modalities: { audio: true }, isEnabled: () => true }), /媒体提供方声明无效/)
})

test('可用过滤：开关关闭 / 无上下文 / 无模型的渠道不进入候选', async () => {
  registerMediaProvider(fixtureProvider())
  registerMediaProvider(fixtureProvider({ id: 'off', isEnabled: () => false }))
  registerMediaProvider(fixtureProvider({ id: 'noctx', resolveContexts: async () => [] }))
  registerMediaProvider(fixtureProvider({ id: 'nomodel', audio: { tts: { models: [] } }, video: { models: [] } }))
  const usable = await listUsableMediaProviders('audio', { operation: 'tts' })
  assert.deepEqual(usable.map(u => u.entry.id), ['fixture'])
})

test('上下文必须带稳定身份（keyScope / accountId）', async () => {
  registerMediaProvider(fixtureProvider({ id: 'noid', resolveContexts: async () => [{ key: 'sk' }] }))
  assert.equal((await listUsableMediaProviders('video')).length, 0)
})

test('pickMediaProvider 按 provider/model 选择，显式空串不静默降级', async () => {
  registerMediaProvider(fixtureProvider())
  const usable = await listUsableMediaProviders('video')
  assert.equal(pickMediaProvider(usable, undefined).model.id, 'vid-1')
  assert.equal(pickMediaProvider(usable, 'fixture/vid-1').entry.id, 'fixture')
  assert.equal(pickMediaProvider(usable, ''), null)
  assert.equal(pickMediaProvider(usable, 'fixture/nope'), null)
  assert.equal(pickMediaProvider(usable, 'other/vid-1'), null)
})

test('predicate 过滤模式兼容；mediaModelsOf 分 tts/asr/video', async () => {
  const entry = fixtureProvider()
  registerMediaProvider(entry)
  const usable = await listUsableMediaProviders('video')
  assert.equal(pickMediaProvider(usable, undefined, (e, m) => m.modes.includes('reference-to-video')), null)
  assert.ok(pickMediaProvider(usable, undefined, (e, m) => m.modes.includes('text-to-video')))
  assert.equal(mediaModelsOf(entry, 'audio', 'tts')[0].id, 'tts-1')
  assert.equal(mediaModelsOf(entry, 'audio', 'asr')[0].id, 'asr-1')
  assert.equal(mediaModelsOf(entry, 'video')[0].id, 'vid-1')
})

test('候选按规格表顺序而非异步注册顺序（agnes 在 bailian 前）', async () => {
  // 故意反序注册：bailian 先于 agnes；可用列表仍按 CHANNEL_SPECS 顺序（agnes 在前）。
  registerMediaProvider(fixtureProvider({ id: 'bailian' }))
  registerMediaProvider(fixtureProvider({ id: 'agnes' }))
  const usable = await listUsableMediaProviders('video')
  assert.deepEqual(usable.map(u => u.entry.id), ['agnes', 'bailian'])
  assert.equal(pickMediaProvider(usable, undefined).entry.id, 'agnes', '默认候选取规格序首个')
})
