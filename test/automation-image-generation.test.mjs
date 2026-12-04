import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAutomationSettings, publicAutomationConfig } from '../lib/automation-settings.js'

test('图像生成开关公开投影保留真实状态并支持关闭后重启恢复', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'automation-image-generation-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'automation.json')
  const settings = createAutomationSettings({ file, allowedProviders: ['loomy'] })

  assert.equal(settings.snapshot().imageGeneration, false)
  assert.equal(publicAutomationConfig(settings.snapshot()).imageGeneration, false)

  const enabled = await settings.update({ imageGeneration: true })
  assert.equal(enabled.imageGeneration, true)
  assert.equal(settings.isImageGenerationEnabled(), true)
  assert.equal(publicAutomationConfig(enabled).imageGeneration, true)
  assert.equal(createAutomationSettings({ file }).snapshot().imageGeneration, true)

  const disabled = await settings.update({ imageGeneration: false })
  assert.equal(disabled.imageGeneration, false)
  assert.equal(settings.isImageGenerationEnabled(), false)
  assert.equal(publicAutomationConfig(disabled).imageGeneration, false)
  assert.equal(createAutomationSettings({ file }).snapshot().imageGeneration, false)
})

test('图像生成是全局开关，不能写成渠道覆盖', async () => {
  const settings = createAutomationSettings({ allowedProviders: ['loomy'] })
  await assert.rejects(settings.update({ provider: 'loomy', imageGeneration: true }), /自动化设置无效/)
})
