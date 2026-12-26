// TRAE 只保留账号签到：模型提供方与模型读写一律拒绝，账号与签到照常放行。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guardedRpc } from '../lib/rpc.js'
import { channelSpec } from '../lib/channel-specs.js'
import { createAutomationSettings } from '../lib/automation-settings.js'

test('TRAE 宿主门禁：模型方法与提供方开关不转发，账号与签到照常', async () => {
  assert.equal(channelSpec('trae').capabilities.models, false)
  const sent = []
  const rpc = guardedRpc(async method => { sent.push(method); return { ok: true, value: { accounts: [] } } })
  for (const method of ['provider.setEnabled', 'model.list', 'model.params', 'model.refresh', 'model.setDisabled',
    'model.setParams', 'model.setAllDisabled', 'model.resetDefaults', 'model.clearDead', 'account.retest']) {
    await assert.rejects(rpc(method, { provider: 'trae', enabled: true }), /只支持账号签到/, method)
  }
  assert.deepEqual(sent, [])
  for (const method of ['account.list', 'account.create', 'credits.status', 'credits.claimAll', 'credits.balances']) {
    await rpc(method, { provider: 'trae' })
  }
  assert.deepEqual(sent, ['account.list', 'account.create', 'credits.status', 'credits.claimAll', 'credits.balances'])
})

test('只含已移除 TRAE 设置项的旧配置不算损坏，写回时丢掉旧键', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'trae-removed-settings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'automation.json')
  await writeFile(file, JSON.stringify({ traeMaxMode: false, traeGatewaySignatureEnabled: true }))
  const settings = createAutomationSettings({ file, allowedProviders: ['trae'] })
  assert.equal(settings.isAutoCheckinEnabled('trae'), true, '旧配置不得让自动签到暂停')
  await assert.rejects(settings.update({ traeGatewaySignatureEnabled: true }), /自动化设置无效/)
  await settings.update({ quotaIngest: true })
  assert.doesNotMatch(await readFile(file, 'utf8'), /trae(MaxMode|Gateway)/)
})
