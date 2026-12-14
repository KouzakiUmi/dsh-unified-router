import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAutomationSettings } from '../lib/automation-settings.js'
import { createAutoTasks } from '../lib/auto-tasks.js'
import { createDailyCheckin } from '../lib/daily-checkin.js'
import { publicResult } from '../lib/web-host.js'

const submits = ['autoCheckin', 'autoClaimRewards', 'autoCompleteTasks']
const defaults = Object.fromEntries(submits.map(field => [field, true]))
const enabled = (settings, provider) => [settings.isAutoCheckinEnabled(provider),
  settings.isAutoClaimRewardsEnabled(provider), settings.isAutoCompleteTasksEnabled(provider)]
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'router-auto-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, file: join(dir, 'automation.json') }
}

test('初装 ENOENT 保留启动默认、不发告警或写盘；旧版配置仍读取、迁移', async t => {
  const { dir, file } = await temp(t)
  const install = createAutomationSettings({ file })
  assert.deepEqual(enabled(install, 'codearts'), [true, true, false])
  assert.deepEqual(enabled(createAutomationSettings({ file, defaults }), 'codearts'), [true, true, true])
  assert.ok(!Object.hasOwn(install.snapshot(), 'readError'))
  assert.deepEqual(await readdir(dir), [])
  await writeFile(file, JSON.stringify({ autoCheckin: false, preferExpiringQuota: true, providers: { codearts: { autoClaimRewards: null } } }))
  const legacy = createAutomationSettings({ file })
  assert.equal(legacy.routingMode(), 'expiring')
  assert.deepEqual(enabled(legacy, 'codearts'), [false, true, false])
  assert.ok(!Object.hasOwn(legacy.snapshot(), 'readError'))
})

test('破损或错型配置：拒绝按启动默认值提交，公开提示不带原文，任意写不覆盖原件', async t => {
  const { file } = await temp(t)
  for (const raw of ['{"autoCheckin": false, "PRIVATE', 'null', '42', '[]', '{}', '{"unrelated":"PRIVATE"}',
    '{"version":2,"autoCheckin":true}', '{"autoCheckin":"false"}', '{"providers":[]}', '{"lowBalanceRotation":"false"}',
    '{"autoCheckin":true,"providers":{"codearts":null}}', '{"quotaIngest":"false"}',
    '{"autoCheckin":true,"providers":{"codearts":{"autoClaimRewards":"false"}}}']) {
    await writeFile(file, raw)
    const state = createAutomationSettings({ file, defaults })
    assert.deepEqual(enabled(state, 'codearts'), [false, false, false])
    const projected = publicResult('automation.status', { config: state.snapshot() }).config
    assert.equal(projected.readError, true)
    assert.equal(projected.lowBalanceRotation, false)
    assert.equal(state.isLowBalanceRotationEnabled(), false)
    assert.equal(createAutomationSettings({ file, defaults: { quotaIngest: true } }).isQuotaIngestEnabled(), false)
    assert.deepEqual(submits.map(field => projected[field]), [false, false, false])
    assert.doesNotMatch(JSON.stringify(projected), /PRIVATE|router-auto-recovery/)
    for (const patch of [{ autoCheckin: true }, { quotaIngest: true }, { provider: 'codearts', autoClaimRewards: true }]) {
      await assert.rejects(state.update(patch), { message: '自动化配置读取失败，请恢复原配置后重试保存。' })
    }
    assert.deepEqual(enabled(state, 'codearts'), [false, false, false])
    assert.equal(await readFile(file, 'utf8'), raw)
  }
})

test('暂不可读时两个调度器不列账号也不提交；仅在显式成功写入后恢复并保留原配置', async t => {
  const { dir, file } = await temp(t)
  await mkdir(file) // 即使以 root 运行也会触发真实读取错误 (EISDIR)，不依赖 chmod。
  const changes = []
  const state = createAutomationSettings({ file, defaults, onChange: next => changes.push(next) })
  const calls = []
  const adapter = {
    list() { calls.push('list'); return [{ id: 'fixture', name: '测试' }] },
    claim() { calls.push('claim'); return { kind: 'claimed' } },
    claimRewards() { calls.push('rewards'); return { kind: 'claimed' } },
    completeTasks() { calls.push('tasks'); return { kind: 'completed' } },
  }
  const adapters = new Map([['codearts', adapter]])
  const checkin = createDailyCheckin({ adapters, dir: join(dir, 'checkin'), isEnabled: state.isAutoCheckinEnabled })
  const tasks = createAutoTasks({ adapters, dir: join(dir, 'tasks'), isEnabled: (id, mode) => mode === 'completeTasks'
    ? state.isAutoCompleteTasksEnabled(id) : state.isAutoClaimRewardsEnabled(id) })
  t.after(() => { checkin.dispose(); tasks.dispose() })
  await Promise.all([checkin.tick(), tasks.tick()])
  assert.deepEqual(calls, [])
  assert.equal(state.snapshot().readError, true)
  await assert.rejects(state.update({ autoCompleteTasks: true }), /自动化配置读取失败/)
  await rm(file, { recursive: true })
  await assert.rejects(state.update({ quotaIngest: true }), /自动化配置读取失败/, '故障后的 ENOENT 不是初装')
  assert.deepEqual(await readdir(dir), [])
  await writeFile(file, JSON.stringify({ version: 1, autoCheckin: true, autoClaimRewards: false,
    autoCompleteTasks: false, routingMode: 'sticky', providers: { codearts: { autoCheckin: false } } }))
  assert.deepEqual(enabled(state, 'loomy'), [false, false, false], '修复文件本身不引发进程内自动提交')
  await assert.rejects(state.update({ routingMode: 'invalid' }), /选号模式无效/)
  assert.deepEqual(enabled(state, 'loomy'), [false, false, false], '无效保存不能恢复调度')
  assert.deepEqual(changes, [])
  const restored = await state.update({ imageGeneration: true })
  assert.equal(restored.routingMode, 'sticky')
  assert.ok(!Object.hasOwn(restored, 'readError'))
  assert.deepEqual(changes, [restored])
  assert.deepEqual(enabled(state, 'loomy'), [true, false, false])
  assert.deepEqual(enabled(state, 'codearts'), [false, false, false])
  assert.deepEqual(createAutomationSettings({ file }).snapshot(), restored)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).readError, undefined)
  assert.deepEqual(calls, [])
})
