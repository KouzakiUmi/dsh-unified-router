import test from 'node:test'
import assert from 'node:assert/strict'
import { createMediaSpeechController, buildTtsProvider, buildAsrProvider } from '../lib/media-speech.js'
import { fixtureProvider } from './media-fixtures.mjs'

function mockService() {
  const providers = new Map()
  const withdrawn = []
  return {
    providers, withdrawn,
    register(provider) {
      if (providers.has(provider.info.id)) throw new Error(`already registered: ${provider.info.id}`)
      providers.set(provider.info.id, provider)
      return async () => { providers.delete(provider.info.id); withdrawn.push(provider.info.id) }
    },
  }
}

test('TTS provider 固定 pcm-s16le，voices / maxCharacters 来自规格', () => {
  const entry = fixtureProvider()
  const provider = buildTtsProvider(entry, 'unified-router:fixture')
  assert.equal(provider.info.audio.encoding, 'pcm-s16le')
  assert.equal(provider.info.audio.sampleRate, 32000)
  assert.deepEqual(provider.info.voices, ['v1'])
  assert.equal(provider.info.maxCharacters, 1000)
  assert.equal(buildTtsProvider({ ...entry, speech: { tts: { sampleRate: 32000, voices: [], synthesize: async function* () {} } } }, 'x'), null, '空音色不注册')
})

test('ASR provider languages 含 auto，返回规范形状', async () => {
  const entry = fixtureProvider()
  const provider = buildAsrProvider(entry, 'unified-router:fixture')
  assert.ok(provider.info.languages.includes('auto'))
  const result = await provider.transcribe({ audio: Buffer.from('wav'), language: 'auto' }, new AbortController().signal)
  assert.equal(result.text, 'hello')
  assert.equal(result.audioSeconds, 1)
  assert.equal(typeof result.inferenceSeconds, 'number')
})

test('roster 按开关动态注册 / 注销；服务缺席跳过', async () => {
  let enabled = true
  const entry = fixtureProvider({ isEnabled: () => enabled })
  const tts = mockService()
  const controller = createMediaSpeechController({ listEntries: () => [entry], logger: { warn() {} } })
  await controller.attachTts(tts)
  assert.deepEqual(controller.registeredTtsIds(), ['unified-router:fixture'])
  assert.equal(tts.providers.size, 1)
  enabled = false
  await controller.refresh()
  assert.deepEqual(controller.registeredTtsIds(), [])
  assert.deepEqual(tts.withdrawn, ['unified-router:fixture'], '异步注销')
  // ASR 服务缺席：只跳过对应能力
  await controller.attachAsr(null)
  enabled = true
  await controller.refresh()
  assert.deepEqual(controller.registeredAsrIds(), [])
})

test('provider id 冲突只让对应能力失败，不接管同名 provider', async () => {
  const entry = fixtureProvider()
  const tts = mockService()
  tts.register({ info: { id: 'unified-router:fixture', voices: ['x'], audio: { encoding: 'pcm-s16le', sampleRate: 1 }, maxCharacters: 1 }, synthesize: async function* () {} })
  const warnings = []
  const controller = createMediaSpeechController({ listEntries: () => [entry], logger: { warn: m => warnings.push(m) } })
  await controller.attachTts(tts)
  assert.deepEqual(controller.registeredTtsIds(), [], '冲突不接管')
  assert.equal(tts.providers.size, 1, '原 provider 保留')
  assert.ok(warnings.length >= 1)
})

test('dispose 异步注销并等待收尾', async () => {
  const entry = fixtureProvider()
  const tts = mockService()
  const asr = mockService()
  const controller = createMediaSpeechController({ listEntries: () => [entry], logger: { warn() {} } })
  await controller.attachTts(tts)
  await controller.attachAsr(asr)
  assert.equal(tts.providers.size, 1)
  assert.equal(asr.providers.size, 1)
  await controller.dispose()
  assert.equal(tts.providers.size, 0)
  assert.equal(asr.providers.size, 0)
})

test('synthesize 调用时重新解析上下文（换 Key 不串号）', async () => {
  let scope = 'scope-a'
  const entry = fixtureProvider({ resolveContexts: async () => [{ id: scope, key: 'sk' }] })
  let seenContext
  entry.speech.tts.synthesize = async function* (input, context) { seenContext = context; yield Buffer.from([1]) }
  const provider = buildTtsProvider(entry, 'x')
  const chunks = []
  for await (const chunk of provider.synthesize({ text: 'hi', voice: 'v1' }, new AbortController().signal)) chunks.push(chunk)
  assert.equal(seenContext.id, 'scope-a')
  assert.equal(chunks.length, 1)
})

test('attachTts(null) / attachAsr(null) 注销旧 roster（服务撤走不留悬挂）', async () => {
  const entry = fixtureProvider()
  const tts = mockService()
  const asr = mockService()
  const controller = createMediaSpeechController({ listEntries: () => [entry], logger: { warn() {} } })
  await controller.attachTts(tts)
  await controller.attachAsr(asr)
  assert.equal(tts.providers.size, 1)
  assert.equal(asr.providers.size, 1)
  await controller.attachTts(null)
  assert.equal(tts.providers.size, 0, 'TTS 服务撤走注销旧 provider')
  assert.deepEqual(controller.registeredTtsIds(), [])
  assert.deepEqual(tts.withdrawn, ['unified-router:fixture'])
  await controller.attachAsr(null)
  assert.equal(asr.providers.size, 0, 'ASR 服务撤走注销旧 provider')
  assert.deepEqual(controller.registeredAsrIds(), [])
})

test('关闭许可后已注册 provider 执行时立即拒绝（不只靠 roster）', async () => {
  let enabled = true
  const entry = fixtureProvider({ isEnabled: () => enabled })
  const ttsProvider = buildTtsProvider(entry, 'x')
  const asrProvider = buildAsrProvider(entry, 'x')
  enabled = false // roster 仍注册，但许可已关
  const signal = new AbortController().signal
  await assert.rejects(async () => { for await (const _ of ttsProvider.synthesize({ text: 'hi', voice: 'v1' }, signal)) {} }, /语音能力未启用/)
  await assert.rejects(asrProvider.transcribe({ audio: Buffer.from('wav'), language: 'auto' }, signal), /语音能力未启用/)
})

test('dispose 等待异步注销收尾', async () => {
  const entry = fixtureProvider()
  let withdrawn = false
  const tts = { register(provider) { return async () => { await new Promise(r => setTimeout(r, 20)); withdrawn = true } } }
  const controller = createMediaSpeechController({ listEntries: () => [entry], logger: { warn() {} } })
  await controller.attachTts(tts)
  assert.deepEqual(controller.registeredTtsIds(), ['unified-router:fixture'])
  await controller.dispose()
  assert.equal(withdrawn, true, 'dispose 等待异步注销完成')
  assert.deepEqual(controller.registeredTtsIds(), [])
})

test('同 id 新 entry 替换：manager 重建后旧 provider 注销、音色更新', async () => {
  const entry1 = fixtureProvider()
  const entry2 = fixtureProvider() // 同 id 不同对象（模拟 manager 重建）
  entry2.speech.tts.voices = ['v2-new']
  let current = entry1
  const tts = mockService()
  const controller = createMediaSpeechController({ listEntries: () => [current], logger: { warn() {} } })
  await controller.attachTts(tts)
  const oldProvider = tts.providers.get('unified-router:fixture')
  assert.deepEqual(oldProvider.info.voices, ['v1'])
  current = entry2
  await controller.refresh()
  assert.ok(tts.withdrawn.includes('unified-router:fixture'), '旧 entry 的 provider 被注销')
  const newProvider = tts.providers.get('unified-router:fixture')
  assert.notEqual(newProvider, oldProvider, '重新注册新 provider')
  assert.deepEqual(newProvider.info.voices, ['v2-new'], '音色更新')
})

test('同 id 新 service 替换：旧服务注销、新服务注册', async () => {
  const entry = fixtureProvider()
  const tts1 = mockService()
  const tts2 = mockService()
  const controller = createMediaSpeechController({ listEntries: () => [entry], logger: { warn() {} } })
  await controller.attachTts(tts1)
  assert.equal(tts1.providers.size, 1)
  await controller.attachTts(tts2)
  assert.equal(tts1.providers.size, 0, '旧服务注销')
  assert.equal(tts2.providers.size, 1, '新服务注册')
  assert.deepEqual(tts1.withdrawn, ['unified-router:fixture'])
})

test('相同 entry / service 刷新不重复注册', async () => {
  const entry = fixtureProvider()
  const tts = mockService()
  const controller = createMediaSpeechController({ listEntries: () => [entry], logger: { warn() {} } })
  await controller.attachTts(tts)
  const provider = tts.providers.get('unified-router:fixture')
  await controller.refresh()
  assert.equal(tts.providers.get('unified-router:fixture'), provider, '相同 entry/service 跳过')
  assert.deepEqual(tts.withdrawn, [], '不注销')
})
