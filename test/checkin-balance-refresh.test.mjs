// 签到后的余额复核必须读到提交之后采集的快照。合成账号与合成渠道规格，不请求任何上游。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { createSettingsSnapshots } from '../lib/settings-snapshots.js'
import { apply } from '../lib/web-host.js'

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'checkin-refresh-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  return dir
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('宿主签到：等实时余额采集完成后再复核净增量', async t => {
  const provider = 'codearts', accountId = 'codearts-0000000a'
  const dir = await temp(t), cleanups = []
  const values = new Map([
    ['UNIFIED_ROUTER_CODEARTS_ACCOUNTS', JSON.stringify([{ id: accountId, uid: 'u', name: 'A', credentialRef: 'UNIFIED_ROUTER_CODEARTS_ACCOUNT_00000A' }])],
    ['UNIFIED_ROUTER_CODEARTS_ACCOUNT_00000A', JSON.stringify({ access: 'fixture' })],
  ])
  const credentials = { resolve: async ref => values.has(ref) ? { value: values.get(ref) } : null,
    set: async (ref, value) => { values.set(ref, value) }, unset: async ref => { values.delete(ref) } }
  let balance = 1000, route
  const spec = {
    id: provider, title: 'fixture', prefix: 'UNIFIED_ROUTER_CODEARTS',
    checkin: async () => { balance += 100; return { outcome: 'claimed', credit: 100 } },
    fetchUsage: async () => {
      const seen = balance
      await sleep(30)
      return { signedIn: true, plan: '', balance: seen, windows: [], updatedAt: Date.now() }
    },
  }
  const host = { credentials, llm: {}, get: key => host[key],
    inject(services, fn) { if (services.includes('connection')) fn(this) }, effect(fn) { cleanups.push(fn()) },
    connection: { createPeer: () => ({ dispose() {} }), createSharedFetchHandler: () => ({}),
      fetch: { register(def) { route = def; return () => {} } } } }
  apply(host, { backend: 'shared' }, { autoCollect: false, providerSwitchMigration: false, snapshotFile: join(dir, 'settings.json'),
    managedProviderIds: [provider], managedProviders: { [provider]: spec },
    createManagedManager: (host, spec, deps) => createManagedChannelManager(host, spec, deps) })
  t.after(() => { for (const stop of cleanups.reverse()) stop?.() })
  async function call(method, payload) {
    const response = await route.fetch(new Request('http://dsh.internal/api/unified-router', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', method: 'unified-router', rpcId: 'fixture', payload: { method, payload } }) }))
    const { result } = await response.json(); assert.equal(result.ok, true, JSON.stringify(result)); return result.value
  }
  await call('managed.snapshot', { provider, live: true })
  await call('managed.checkin', { provider, accountId })
  // 签到状态由宿主快照异步采集，等它发布。
  let row
  for (let i = 0; i < 100 && !row; i++) {
    const status = await call('settings.snapshot', { provider: 'daily', resource: 'checkin.status' })
    row = status?.value?.providers?.[provider]?.accounts?.[0]
    if (!row) await sleep(10)
  }
  assert.deepEqual([row.kind, row.credit, row.creditEvidence, row.pendingReason], ['claimed', 100, 'balance', undefined])
})

test('refreshFresh restart：提交前发起的在途实时采集不能充当提交后的读数', async t => {
  const dir = await temp(t)
  let upstream = 1
  const releases = []
  const snapshots = createSettingsSnapshots(join(dir, 'snap.json'), new Map([['k', {
    restore: value => value,
    collect: async () => { const seen = upstream; await new Promise(resolve => releases.push(resolve)); return { seen } },
  }]]))
  t.after(() => snapshots.dispose())
  const until = async count => { while (releases.length < count) await sleep(1) }
  const first = snapshots.refreshFresh(['k'])
  await until(1)
  upstream = 2
  const second = snapshots.refreshFresh(['k'], { restart: true })
  releases[0]()
  await until(2)
  releases[1]()
  await Promise.all([first, second])
  assert.equal(snapshots.peek('k').value.seen, 2)
})
