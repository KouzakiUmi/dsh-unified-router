// 仅合成账号和临时账本；只认可现有官网钱包 GET 的显式回执，夹具没有可提交领取的端点。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dayOf, hashId } from '../lib/automation-journal.js'
import { createDailyCheckin } from '../lib/daily-checkin.js'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { loomySpec } from '../lib/managed-providers/loomy.js'
import { apply } from '../lib/web-host.js'

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-receipt-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  return dir
}

test('官网已领取回执：没有主记录也可确认；旧失败、退避及 pending 原样保留但不再提交', async t => {
  const dir = await temp(t)
  const now = Date.parse('2026-12-09T05:00:00+08:00'), date = dayOf(now)
  const folder = join(dir, 'loomy', date)
  await mkdir(folder, { recursive: true })
  const seeds = [
    ['first', null],
    ['verify', { kind: 'failed', actionRequired: true }, '.retry'],
    ['denied', { kind: 'failed', rejected: true }],
    ['pending', { kind: 'pending', pendingReason: 'no-response' }],
  ]
  const accounts = seeds.map(([id]) => ({ id, name: id }))
  let claims = 0, reads = 0
  const adapter = { list: async () => accounts, balanceEvidence: false,
    async claim() { claims++; return { kind: 'failed' } }, async verify() { reads++; return { kind: 'failed' } } }
  const options = { dir, adapters: new Map([['loomy', adapter]]), now: () => now, readBalance: () => { reads++; return 9999 } }
  const service = createDailyCheckin(options)
  t.after(() => service.dispose())
  for (const [id, old, suffix = ''] of seeds) {
    const base = join(folder, hashId(id))
    const raw = JSON.stringify({ id, outcome: old, ...(suffix ? { retryAt: now + 3_600_000 } : {}) })
    if (old) await writeFile(base + suffix, raw)
    const receipt = { status: 'claimed', businessDate: date, credit: 5000, id: 'irrelevant', detail: 'not-for-snapshot' }
    for (const wrong of [{ ...receipt, businessDate: '2026-12-08' }, { ...receipt, status: 'available' }, { amount: 5000 }]) {
      assert.equal(await service.observeReceipt('loomy', id, wrong), false)
    }
    const concurrent = await Promise.all([service.observeReceipt('loomy', id, receipt), service.observeReceipt('loomy', id, receipt)])
    assert.equal(concurrent.filter(Boolean).length, 1, '并发采集只发布一次')
    if (old) assert.equal(await readFile(base + suffix, 'utf8'), raw)
    else await assert.rejects(readFile(base), { code: 'ENOENT' })
    assert.deepEqual(JSON.parse(await readFile(base + '.confirmed', 'utf8')), { id, outcome: { kind: 'already-claimed', credit: 5000, creditEvidence: 'upstream' } })
  }
  // 重启后的首次自动选号/手动签到也只读确认票据，不读上游核实，不再次发放。
  const restarted = createDailyCheckin(options)
  t.after(() => restarted.dispose())
  await restarted.tick()
  await restarted.claim('loomy')
  for (const row of (await restarted.status()).providers.loomy.accounts) {
    assert.deepEqual(row, { accountId: row.accountId, kind: 'already-claimed', credit: 5000, creditEvidence: 'upstream', retryable: false })
  }
  assert.equal((await restarted.status()).providers.loomy.accounts.length, seeds.length)
  assert.deepEqual([claims, reads], [0, 0])
})

function syntheticAccounts(provider = 'loomy') {
  const ids = [`${provider}-0000000a`, `${provider}-0000000b`]
  const prefix = 'UNIFIED_ROUTER_' + provider.toUpperCase().replaceAll('-', '_')
  const entries = ids.map((id, i) => ({ id, uid: `test-${i}`, name: `账号 ${i}`, credentialRef: `${prefix}_ACCOUNT_00000${i}` }))
  const index = prefix + '_ACCOUNTS'
  const values = new Map([[index, JSON.stringify(entries)], ...entries.map((row, i) => [row.credentialRef,
    JSON.stringify({ userid: row.uid, access_token: 'fixture-model', website_session: `fixture-${i}` })])])
  return { ids, entries, setEntries: rows => values.set(index, JSON.stringify(rows)),
    credentials: { resolve: async ref => values.has(ref) ? { value: values.get(ref) } : null,
      set: async (ref, value) => { values.set(ref, value) }, unset: async ref => { values.delete(ref) } } }
}

test('Loomy 实时刷新额度：每账号一个既有 summary GET，返回前本机签到快照已同步，available 或仅余额上涨不算', async t => {
  // 仅在内存宿主的已注册专用签到槽注入归档规格与模拟请求，不开放生产 Loomy RPC。
  const provider = 'minimax-code'
  const dir = await temp(t), fixture = syntheticAccounts(provider), today = dayOf(Date.now())
  const { ids } = fixture
  const folder = join(dir, 'daily-checkin', provider, today)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, hashId(ids[1])), JSON.stringify({ id: ids[1], outcome: { kind: 'failed', rejected: true } }))
  const calls = [], cleanups = []
  let availableReceived = false, route
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname, method = init.method ?? 'GET'
    calls.push([method, path]); assert.deepEqual([method, path], ['GET', '/api/workspace/auth/points-summary'])
    const second = new Headers(init.headers).get('cookie') === 'loomy_web_session=fixture-1'
    return Response.json({ success: true, data: { permanent: 123, daily: second ? 4990 : 50,
      dailyCheckIn: { status: second && !availableReceived ? 'available' : 'claimed', businessDate: today, amount: 5000 } } })
  }
  const host = { credentials: fixture.credentials, llm: {}, get: key => host[key],
    inject(services, fn) { if (services.includes('connection')) fn(this) }, effect(fn) { cleanups.push(fn()) },
    connection: { createPeer: () => ({ dispose() {} }), createSharedFetchHandler: () => ({}),
      fetch: { register(def) { route = def; return () => {} } } } }
  apply(host, { backend: 'shared' }, { autoCollect: false, providerSwitchMigration: false, snapshotFile: join(dir, 'settings.json'),
    managedProviderIds: [provider], managedProviders: { [provider]: { ...loomySpec, id: provider } },
    createManagedManager: (host, spec, deps) => createManagedChannelManager(host, spec, { ...deps, fetch }) })
  t.after(() => { for (const stop of cleanups.reverse()) stop?.() })
  async function call(method, payload) {
    const response = await route.fetch(new Request('http://dsh.internal/api/unified-router', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', method: 'unified-router', rpcId: 'fixture', payload: { method, payload } }) }))
    const { result } = await response.json(); assert.equal(result.ok, true); return result.value
  }
  const readStatus = async () => (await call('settings.snapshot', { provider: 'daily', resource: 'checkin.status' })).value.providers[provider].accounts
  const wallet = await call('managed.snapshot', { provider, live: true, checkinReceipt: { status: 'claimed', businessDate: today } })
  assert.deepEqual(wallet.accounts.map(a => a.balance), [173, 5113])
  assert.doesNotMatch(JSON.stringify(wallet), /checkinReceipt|fixture-model/)
  const shared = await call('settings.snapshot', { provider, resource: 'managed.snapshot' })
  assert.deepEqual(shared.value.accounts, wallet.accounts, '额度药丸与设置页必须看到同一次钱包结果')
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).entries[`${provider}/managed.snapshot`], shared,
    '原生 Go 读盘：成功应答前，同一份钱包必须已持久化')
  const first = await readStatus()
  assert.deepEqual(first.find(r => r.accountId === ids[0]), { accountId: ids[0], kind: 'already-claimed', credit: 5000, creditEvidence: 'upstream', retryable: false })
  assert.deepEqual(first.find(r => r.accountId === ids[1]), { accountId: ids[1], kind: 'failed', rejected: true, retryable: false })
  assert.equal((await call('managed.checkin', { provider, accountId: ids[0] })).outcome, 'done')
  assert.equal((await call('managed.checkin', { provider, accountId: ids[1] })).rejected, true)
  assert.equal(calls.length, 2, '状态读取与两次按钮动作均未发上游请求')
  availableReceived = true
  await call('managed.snapshot', { provider, live: true })
  assert.deepEqual((await readStatus()).find(r => r.accountId === ids[1]), { accountId: ids[1], kind: 'already-claimed', credit: 5000, creditEvidence: 'upstream', retryable: false })
  assert.equal(calls.length, 4)
  await call('managed.logout', { provider, accountId: ids[0] })
  assert.deepEqual((await readStatus()).map(row => row.accountId), [ids[1]], '删除一行只清该本地账号的公开记录')
  await assert.rejects(readFile(join(folder, hashId(ids[0]) + '.confirmed')), { code: 'ENOENT' })
  assert.equal(calls.length, 4, '清理签到账本不得发领取或查询上游的请求')
})

test('过期回执、限流响应、账号重登前已发出的旧读取都不能确认签到', async t => {
  const fixture = syntheticAccounts(), dir = await temp(t)
  fixture.setEntries([fixture.entries[0]])
  let day = dayOf(Date.now() - 86_400_000), httpStatus = 200
  let wait = Promise.resolve(), started
  const receipts = [], calls = []
  const manager = createManagedChannelManager({ credentials: fixture.credentials }, loomySpec, {
    stateFile: join(dir, 'state.json'), onCheckinReceipt: (id, r) => receipts.push([id, r]),
    fetch: async (url, { method }) => {
      calls.push([method, new URL(url).pathname]); started?.(); await wait
      return Response.json({ success: true, data: { daily: 5000, permanent: 123,
        dailyCheckIn: { status: 'claimed', businessDate: day, amount: 5000 } } }, { status: httpStatus })
    },
  })
  t.after(() => manager.dispose())
  await manager.collectSnapshot(); day = dayOf(Date.now()); httpStatus = 429
  await manager.collectSnapshot(); httpStatus = 200
  let release
  wait = new Promise(r => { release = r })
  const begin = new Promise(r => { started = r })
  const job = manager.collectSnapshot()
  await begin
  fixture.setEntries([{ ...fixture.entries[0], commitId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }])
  release(); await job
  assert.deepEqual(receipts, [])
  await manager.collectSnapshot()
  assert.deepEqual(receipts, [[fixture.ids[0], { status: 'claimed', businessDate: day, credit: 5000 }]])
  assert.deepEqual(calls, Array(4).fill(['GET', '/api/workspace/auth/points-summary']))
})
