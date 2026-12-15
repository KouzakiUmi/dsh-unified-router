import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAutomationSettings, publicAutomationConfig } from '../lib/automation-settings.js'
import { publicAutomationStatus, liveMediaProviders } from '../lib/settings-providers.js'
import { mediaProvidersOf, mediaChannelIdOf } from '../lib/channel-specs.js'

//  fixture 渠道媒体能力声明（生产读 channel-specs.capabilities.media；测试注入）。
const mediaCaps = { 'fixture-audio': { audio: true }, 'fixture-video': { video: true }, 'fixture-av': { audio: true, video: true }, 'fixture-none': {} }
const mediaCapabilityOf = id => mediaCaps[id]
const allowed = Object.keys(mediaCaps)
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'automation-media-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'automation.json')
}
const make = (file, extra = {}) => createAutomationSettings({ file, allowedProviders: allowed, mediaCapabilityOf, ...extra })

test('音频 / 视频默认关闭，缺省渠道未授权', async t => {
  const file = await temp(t)
  const s = make(file)
  assert.equal(s.snapshot().audioTools, false)
  assert.equal(s.snapshot().videoGeneration, false)
  assert.equal(s.isAudioToolsEnabled('fixture-audio'), false)
  assert.equal(s.isVideoGenerationEnabled('fixture-video'), false)
  assert.equal(s.isAudioToolsEnabled(), false, '无渠道参数一律关闭')
})

test('全局硬闸：全局关闭时渠道显式 true 也不能绕过', async t => {
  const file = await temp(t)
  const s = make(file)
  await s.update({ provider: 'fixture-av', audioTools: true, videoGeneration: true })
  assert.equal(s.isAudioToolsEnabled('fixture-av'), false, '全局 audioTools 默认关')
  assert.equal(s.isVideoGenerationEnabled('fixture-av'), false)
  await s.update({ audioTools: true, videoGeneration: true })
  assert.equal(s.isAudioToolsEnabled('fixture-av'), true)
  assert.equal(s.isVideoGenerationEnabled('fixture-av'), true)
  await s.update({ audioTools: false, videoGeneration: false })
  assert.equal(s.isAudioToolsEnabled('fixture-av'), false, '渠道 true 不能绕过全局 false')
  assert.equal(s.isVideoGenerationEnabled('fixture-av'), false)
})

test('全局开启但渠道缺省 / null / false 一律未授权', async t => {
  const file = await temp(t)
  const s = make(file)
  await s.update({ audioTools: true, videoGeneration: true })
  assert.equal(s.isAudioToolsEnabled('fixture-audio'), false, '渠道缺省视为未授权')
  await s.update({ provider: 'fixture-audio', audioTools: true })
  assert.equal(s.isAudioToolsEnabled('fixture-audio'), true)
  await s.update({ provider: 'fixture-audio', audioTools: null })
  assert.equal(s.isAudioToolsEnabled('fixture-audio'), false, 'null 清除覆盖回到未授权')
  await s.update({ provider: 'fixture-audio', audioTools: false })
  assert.equal(s.isAudioToolsEnabled('fixture-audio'), false)
})

test('媒体许可只能写给声明了对应模态的渠道', async t => {
  const file = await temp(t)
  const s = make(file)
  await assert.rejects(s.update({ provider: 'fixture-none', audioTools: true }), /该渠道不支持此媒体能力/)
  await assert.rejects(s.update({ provider: 'fixture-audio', videoGeneration: true }), /该渠道不支持此媒体能力/)
  await assert.rejects(s.update({ provider: 'fixture-video', audioTools: true }), /该渠道不支持此媒体能力/)
  await s.update({ provider: 'fixture-av', audioTools: true, videoGeneration: true })
  assert.equal(s.snapshot().providers['fixture-av'].audioTools, true)
})

test('imageGeneration 保持全局专属，provider patch 仍拒绝', async t => {
  const file = await temp(t)
  const s = make(file)
  await assert.rejects(s.update({ provider: 'fixture-av', imageGeneration: true }), /自动化设置无效/)
  await s.update({ imageGeneration: true })
  assert.equal(s.isImageGenerationEnabled(), true)
})

test('读取失败 / 错型 fail-closed：付费媒体全关', async t => {
  const file = await temp(t)
  for (const raw of ['{"audioTools":"true","autoCheckin":true}', '{"videoGeneration":1,"autoCheckin":true}',
    '{"autoCheckin":true,"providers":{"fixture-av":{"audioTools":"yes"}}}', '{"audioTools":true,"PRIVATE']) {
    await writeFile(file, raw)
    const s = make(file, { defaults: { audioTools: true, videoGeneration: true } })
    assert.equal(s.snapshot().readError, true)
    assert.equal(s.isAudioToolsEnabled('fixture-av'), false)
    assert.equal(s.isVideoGenerationEnabled('fixture-av'), false)
    assert.equal(s.snapshot().audioTools, false)
    assert.equal(s.snapshot().videoGeneration, false)
  }
})

test('旧 automation.json 缺新字段按 false 补齐，不改文件版本', async t => {
  const file = await temp(t)
  await writeFile(file, JSON.stringify({ version: 1, autoCheckin: false, imageGeneration: true }))
  const s = make(file)
  assert.equal(s.snapshot().audioTools, false)
  assert.equal(s.snapshot().videoGeneration, false)
  assert.equal(s.snapshot().imageGeneration, true)
  assert.ok(!Object.hasOwn(s.snapshot(), 'readError'))
  await s.update({ audioTools: true })
  const restored = await s.update({ provider: 'fixture-av', audioTools: true })
  assert.equal(restored.audioTools, true)
  assert.equal(createAutomationSettings({ file, allowedProviders: allowed, mediaCapabilityOf }).isAudioToolsEnabled('fixture-av'), true)
})

test('公开投影透出新字段与渠道覆盖，readError 时强制关闭', async t => {
  const file = await temp(t)
  const s = make(file)
  await s.update({ audioTools: true, videoGeneration: true })
  await s.update({ provider: 'fixture-av', audioTools: true })
  const projected = publicAutomationConfig(s.snapshot(), allowed)
  assert.equal(projected.audioTools, true)
  assert.equal(projected.videoGeneration, true)
  assert.equal(projected.providers['fixture-av'].audioTools, true)
  const failed = publicAutomationConfig({ readError: true, audioTools: true, videoGeneration: true })
  assert.equal(failed.audioTools, false)
  assert.equal(failed.videoGeneration, false)
})

// ---- 有效媒体 provider 名单（P2-0）：语义 = 已注册（mounted），按模态，共用模式下 pack 为空 ----

const EMPTY_PROVIDERS = { image: [], audio: [], video: [] }

test('公开投影 mediaProviders：规格能力位 ∩ 来源数组（规格表顺序），逐 id 校验，缺席按空', () => {
  for (const source of [undefined, null, 'agnes', { image: 'agnes' }, { image: [], audio: 7, video: { a: 1 } }]) {
    assert.deepEqual(publicAutomationStatus({ config: {}, mediaProviders: source }).mediaProviders, EMPTY_PROVIDERS, `来源 ${JSON.stringify(source) ?? String(source)}`)
  }
  const projected = publicAutomationStatus({ config: {}, mediaProviders: {
    // 公开来源里只认规格渠道 id：legacy 商汤图像在注册表里登记为 `sensenova`，由 live 计算归一成
    // `sensenova-token-plan`（见下一条用例）；未归一的别名不直接入选。
    image: ['bailian', 'agnes', 'sensenova', 'sensenova-token-plan', 'not-a-channel', 42],
    audio: ['bailian', 'stepfun', 'unisound', 'agnes'],
    video: ['bailian', 'agnes', 'unisound', 'trae', 'workbuddy'],
  } }).mediaProviders
  assert.deepEqual(projected, { image: ['sensenova-token-plan', 'agnes', 'bailian'], audio: ['unisound', 'bailian', 'stepfun'], video: ['agnes', 'bailian'] })
  assert.deepEqual(mediaProvidersOf({ image: ['agnes', 'agnes', 'bailian'] }, 'image'), ['agnes', 'bailian'], '重复 id 去重')
  assert.deepEqual(mediaProvidersOf({}, 'image', () => ({ image: true })), [], '来源为空时注入能力来源也不会凭空产生渠道')
})

test('live 名单：已注册 ∩ 规格能力位；共用模式 pack 为空、其它渠道照常入选；独立模式 pack 才可能入选', () => {
  const caps = { trae: { image: true }, agnes: { image: true, video: true }, bailian: { audio: true } }
  const registries = { backend: 'shared', image: ['trae', 'agnes', 'fixture-none'], audio: ['bailian', 'trae'], video: ['trae', 'agnes'] }
  assert.deepEqual(liveMediaProviders(registries), { image: ['agnes'], audio: ['bailian'], video: ['agnes'] }, '默认读规格表：pack 渠道未声明媒体能力位')
  assert.deepEqual(liveMediaProviders(registries, id => caps[id]), { image: ['agnes'], audio: ['bailian'], video: ['agnes'] },
    '共用模式：pack 渠道即使声明了能力位也不进名单')
  assert.deepEqual(liveMediaProviders({ ...registries, backend: 'standalone' }, id => caps[id]),
    { image: ['trae', 'agnes'], audio: ['bailian'], video: ['agnes'] }, '独立模式：pack 渠道按注册表实际条目入选')
  assert.deepEqual(liveMediaProviders({ backend: 'standalone' }), EMPTY_PROVIDERS, '注册表为空 → 名单为空')
  assert.deepEqual(liveMediaProviders(undefined), EMPTY_PROVIDERS)
  assert.deepEqual(liveMediaProviders({ backend: 'standalone', image: 'agnes', audio: null, video: 7 }), EMPTY_PROVIDERS, '非数组按空')
})

test('legacy 图像渠道以别名登记：注册表条目 id 归一成规格渠道 id 后进入名单，条目 id 本身不变', () => {
  // 统一生图工具的 `provider/model` 与结果里的 provider 用的是注册表条目 id（公开契约，不改名）。
  assert.equal(mediaChannelIdOf('sensenova'), 'sensenova-token-plan')
  assert.equal(mediaChannelIdOf('agnes'), 'agnes', '已是渠道 id 的原样返回')
  assert.equal(mediaChannelIdOf('not-a-channel'), 'not-a-channel', '不认识的 id 原样返回（后续仍要过能力位过滤）')
  for (const bad of [undefined, null, '', 7]) assert.equal(mediaChannelIdOf(bad), bad)
  assert.deepEqual(liveMediaProviders({ backend: 'shared', image: ['agnes', 'sensenova', 'bailian'] }),
    { image: ['sensenova-token-plan', 'agnes', 'bailian'], audio: [], video: [] }, '名单里是规格渠道 id，按规格表顺序')
  // 声明了图像能力位的渠道只有这三个：别的渠道即使被登记进图像注册表也不进名单。
  assert.deepEqual(liveMediaProviders({ backend: 'shared', image: ['trae', 'workbuddy', 'unisound'] }), EMPTY_PROVIDERS)
})
