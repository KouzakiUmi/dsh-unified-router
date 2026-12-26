import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { createSettingsSnapshots } from '../lib/settings-snapshots.js'
import { publicResult } from '../lib/web-host.js'
import { managedLoginAccounts } from '../lib/channel-contract.js'
import { publicAutomationStatus, updateSettingsSnapshots } from '../lib/settings-providers.js'
import { quotaIngestSourcesToRevoke } from '../lib/quota-ingest.js'

test('关闭已确认但采集暂不可用：可以立即撤卡；冷启动开启只有开关不等于账号空表', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-switch-confirmed-')), file = join(dir, 'settings.json')
  const key = 'codearts/managed.snapshot', packKey = 'provider.status'
  const resources = new Map([[key, 'managed.snapshot'], [packKey, packKey]].map(([k, method]) => [k, {
    restore: value => publicResult(method, value), async collect() { throw new Error('offline') },
  }]))
  let snapshots = createSettingsSnapshots(file, resources)
  t.after(async () => { snapshots.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  await updateSettingsSnapshots(snapshots, 'managed.setEnabled', { provider: 'codearts', enabled: true }, { enabled: true })
  await snapshots.refresh([key]); assert.equal((await snapshots.read(key)).stale, true)
  assert.ok(!quotaIngestSourcesToRevoke((await snapshots.readAll()).entries).includes('unified-router-codearts'))
  await updateSettingsSnapshots(snapshots, 'managed.setEnabled', { provider: 'codearts', enabled: false }, { enabled: false })
  await updateSettingsSnapshots(snapshots, 'provider.setEnabled', { provider: 'qodercn', enabled: false }, {})
  await snapshots.refresh([key, packKey]); assert.ok(await snapshots.flushed())
  snapshots.dispose(); snapshots = createSettingsSnapshots(file, resources)
  const entries = (await snapshots.readAll()).entries
  assert.equal(entries[key].stale, true); assert.equal(entries[packKey].value.statuses.qodercn.closed, true)
  assert.ok(['unified-router-codearts', 'unified-router-qodercn'].every(id => quotaIngestSourcesToRevoke(entries).includes(id)))
  // 没有明确写操作的旧缓存不能冒充同一份确认。
  const saved = JSON.parse(await readFile(file, 'utf8')); delete saved.entries[key].confirmedSwitches
  await writeFile(file, JSON.stringify(saved)); snapshots.dispose(); snapshots = createSettingsSnapshots(file, resources)
  assert.ok(!quotaIngestSourcesToRevoke((await snapshots.readAll()).entries).includes('unified-router-codearts'))
})

test('历史快照缺启停字段不伪造已关闭或已启用；真实 false 仍保留', () => {
  for (const [method, field] of [['plan.snapshot', 'registerProvider'], ['apikey.snapshot', 'registerProvider'],
    ['workbuddy.snapshot', 'enabled'], ['managed.snapshot', 'enabled']]) {
    assert.equal(Object.hasOwn(publicResult(method, {}), field), false, method)
    assert.equal(publicResult(method, { [field]: false })[field], false, method)
    assert.equal(publicResult(method, { [field]: true })[field], true, method)
  }
  assert.equal(publicResult('apikey.snapshot', { enabled: false }).registerProvider, false)
  const status = closed => publicResult('provider.status', { statuses: { qodercn: closed } }).statuses.qodercn
  assert.equal(Object.hasOwn(status({}), 'closed'), false)
  assert.equal(status({ closed: true }).closed, true)
})

test('显式额度与在途采集合并；移除账号打断旧读，返回与真实磁盘都不能再出现旧余额', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-shared-wallet-')), file = join(dir, 'settings.json')
  let call = 0, release, start
  const gate = new Promise(resolve => { release = resolve }), started = new Promise(resolve => { start = resolve })
  const key = 'codearts/managed.snapshot'
  const snapshots = createSettingsSnapshots(file, new Map([[key, {
    restore: value => value,
    async collect() {
      call++
      if (call === 2) { start(); await gate }
      return { accounts: call <= 2 ? [{ id: 'old', balance: call }] : [{ id: 'new', balance: 50 }] }
    },
  }]]))
  t.after(async () => { release(); snapshots.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  await snapshots.collectPersisted(key)
  const routine = snapshots.refresh([key])
  await started
  const explicit = snapshots.collectPersisted(key)
  await snapshots.changed(key, () => ({ accounts: [] }))
  release(); await routine
  const result = await explicit
  assert.equal(call, 3, '首读 + 已作废的在途读 + 一次代次更新，显式请求不重复打上游')
  assert.deepEqual(result.value.accounts, [{ id: 'new', balance: 50 }])
  assert.deepEqual((await snapshots.read(key)), result)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).entries[key], result)
})

test('同 ID 重登仍保留禁用、顺序、采样时间与已有额度；一次性作用域没有在宿主投影中丢失', () => {
  const old = { id: 'a', name: 'A', enabled: false, windows: [{ balance: 10 }], updatedAt: 10 }, second = { id: 'b' }
  const result = { id: 'a', uid: 'fixture', name: 'A', signedIn: true, enabled: true }
  assert.deepEqual(managedLoginAccounts([old, second], result, 'browser'), [{ ...old, uid: 'fixture', signedIn: true, source: 'browser', error: '' }, second])
  const fresh = managedLoginAccounts([], { ...result, accountEnabled: false }, 'credential')
  assert.equal(fresh[0].enabled, false); assert.equal(fresh[0].updatedAt, null)
  assert.equal(publicAutomationStatus({ tasks: { raccoon: { doneScope: 'account' } } }).tasks.raccoon.doneScope, 'account')
})

test('一位显式刷新者取消只退出自己的等待，不终止另一位读取者的共享采集', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'router-wallet-waiter-'))
  let finish, started; const wait = new Promise(resolve => { finish = resolve }), began = new Promise(resolve => { started = resolve })
  let reads = 0
  const snapshots = createSettingsSnapshots(join(dir, 'settings.json'), new Map([['wallet', { restore: x => x,
    async collect(signal) { reads++; started(); await wait; signal.throwIfAborted(); return { balance: 10 } },
  }]]))
  t.after(async () => { finish(); snapshots.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  const controller = new AbortController(), cancelled = snapshots.collectPersisted('wallet', controller.signal)
  await began
  const keep = snapshots.collectPersisted('wallet'); controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  finish(); assert.deepEqual((await keep).value, { balance: 10 }); assert.equal(reads, 1)
})

test('自动化配置读取失败在真实客户端明确显示暂停，正常恢复后不再显示', () => {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8').replace("return { name: 'dsh-unified-router',", "return { automationFrom, GlobalSettingsPanel, name: 'dsh-unified-router',")
  let mod
  const react = { createElement(type, props, ...children) { return { type, props, children } } }
  vm.runInNewContext(src, { window: { __ModuleLoader__: { load(s) { mod = s.factory(() => react) } } } })
  const view = value => JSON.stringify(mod.GlobalSettingsPanel({ automation: mod.automationFrom({ config: value }) }, { isPending: () => false, more: {}, act() {} }, null))
  assert.match(view({ readError: true, autoCheckin: false, autoClaimRewards: false }), /自动化配置读取失败，自动签到、领奖和任务已暂停/)
  assert.doesNotMatch(view({}), /自动化配置读取失败/)
})
