import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAutomationSettings, publicAutomationConfig } from '../lib/automation-settings.js'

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