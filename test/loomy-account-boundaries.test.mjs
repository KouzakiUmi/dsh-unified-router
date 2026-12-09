// 使用预种入内存的合成账号索引；所有上游请求都交接口桩，目录文件仅在测试临时目录。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accountCatalogFileFor } from '../lib/managed-catalog/index.js'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { loomySpec } from '../lib/managed-providers/loomy.js'

const provider = 'loomy', indexRef = 'UNIFIED_ROUTER_LOOMY_ACCOUNTS'
const entries = [0, 1].map(i => ({ id: `loomy-0000000${i}`, uid: `u${i}`, name: `测试 ${i}`,
  credentialRef: `UNIFIED_ROUTER_LOOMY_ACCOUNT_00000${i}`, enabled: true }))
const today = () => new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
const summary = () => Response.json({ success: true, data: { daily: 1, permanent: 2,
  dailyCheckIn: { status: 'claimed', amount: 5, businessDate: today() } } })
const catalog = model => Response.json({ data: [{ id: model, protocol: 'openai' }] })
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }

function fixture(fetch, { rows = entries, beforeResolve, spec = loomySpec, ...deps } = {}) {
  const values = new Map([[indexRef, JSON.stringify(rows)]])
  for (const row of rows) values.set(row.credentialRef, JSON.stringify({ userid: row.uid, access_token: `token-${row.uid}`, website_session: `cookie-${row.uid}` }))
  const seen = [], receipts = [], published = []; let adapter
  const host = { credentials: { resolve: async ref => { beforeResolve?.(ref); return { value: values.get(ref) } },
    set: async (ref, value) => { values.set(ref, value) }, unset: async ref => { values.delete(ref) } },
    llm: { registerAdapter(_ids, next) { adapter = next; published.push(next.rows.map(row => row.id)); return () => { adapter = undefined } } } }
  const manager = createManagedChannelManager(host, spec, {
    createAdapter: async args => ({ adapter: args }), onCheckinReceipt: (id, result) => receipts.push([id, result]),
    fetch: async (url, init = {}) => {
      const auth = new Headers(init.headers)
      const uid = /^Bearer token-(u\d)$/.exec(auth.get('authorization'))?.[1] ?? /^loomy_web_session=cookie-(u\d)$/.exec(auth.get('cookie'))?.[1]
      const path = new URL(url).pathname
      assert.ok(uid, '所有业务请求都必须归属于夹具的明确账号')
      seen.push([uid, path]); return fetch(uid, path, init)
    }, ...deps,
  })
  return { seen, receipts, published, values, manager, adapter: () => adapter,
    call: (method, payload = {}) => manager.call(`managed.${method}`, { provider, ...payload }) }
}

test('停用账号保留可恢复行，周期/显式刷新和精确目标操作均不为它发请求；只关模型不关签到', async t => {
  const f = fixture((_uid, path) => path.endsWith('/desktop/models') ? catalog('fixture-model') : summary(),
    { rows: [{ ...entries[0], enabled: false }, entries[1]] })
  t.after(() => f.manager.dispose())
  const accountId = entries[0].id
  for (const snapshot of [await f.manager.collectSnapshot(), await f.call('snapshot', { live: true })]) {
    assert.equal(snapshot.enabled, false)
    const row = snapshot.accounts.find(row => row.id === accountId)
    assert.deepEqual([row.enabled, row.signedIn, row.error, row.balance, row.windows, row.updatedAt], [false, true, '', null, [], null])
    assert.equal(snapshot.accounts[1].balance, 3)
  }
  assert.deepEqual(await f.manager.listAccounts(), [{ id: entries[1].id, name: entries[1].name }])
  assert.deepEqual((await f.call('routeStatus')).accounts.map(a => a.accountId), [entries[1].id])
  for (const method of ['routeCheck', 'checkin', 'checkinStatus']) await assert.rejects(f.call(method, { accountId }), /停用/)
  assert.deepEqual((await f.call('refreshModels')).models.map(row => row.id), ['fixture-model'])
  assert.equal((await f.call('checkin', { accountId: entries[1].id })).businessDate, today())
  assert.ok(f.seen.length > 0 && f.seen.every(([uid]) => uid === entries[1].uid))
  assert.ok(f.receipts.every(([id]) => id === entries[1].id))
  await f.call('updateAccount', { accountId, patch: { enabled: true } })
  assert.equal((await f.call('checkinStatus', { accountId })).businessDate, today())
  assert.equal(f.seen.at(-1)[0], entries[0].uid)
})

test('在途钱包回执遇停用再启用仍丢弃；停用后的钱包读取不出站', async t => {
  const entered = deferred(), finish = deferred()
  const f = fixture(async () => { entered.resolve(); await finish.promise; return summary() }, { rows: [entries[0]] })
  t.after(() => f.manager.dispose())
  const accountId = entries[0].id, job = f.manager.collectSnapshot()
  await entered.promise
  await f.call('updateAccount', { accountId, patch: { enabled: false } })
  const paused = await f.manager.collectSnapshot()
  assert.equal(paused.accounts[0].enabled, false)
  await f.call('updateAccount', { accountId, patch: { enabled: true } })
  finish.resolve(); await job
  assert.deepEqual(f.receipts, []); assert.equal(f.seen.length, 1)
  await f.manager.collectSnapshot()
  assert.equal(f.receipts.length, 1); assert.equal(f.seen.length, 2)
})

test('账号出站复核期间跨日，旧签到即使已走到 fetch 也不会发给上游', async t => {
  const before = Date.parse('2026-12-08T23:59:59+08:00'), after = before + 2000
  let now = before, flipOnAccountCheck = false
  t.mock.method(Date, 'now', () => now)
  const f = fixture(summary, { rows: [entries[0]], beforeResolve(ref) {
    if (ref === entries[0].credentialRef) flipOnAccountCheck = true
    if (ref === indexRef && flipOnAccountCheck) now = after
  } })
  t.after(() => f.manager.dispose())
  assert.equal((await f.call('checkin', { accountId: entries[0].id, businessDate: today() })).outcome, 'pending')
  assert.deepEqual(f.seen, [])
})

test('共用任务回执的提交与只读核实，都不能交给同 ID 重登后的新代次', async t => {
  for (const method of ['claimRewards', 'completeTasks', 'rewardStatus']) {
    const entered = deferred(), finish = deferred()
    // 仅为测试装配虚构回执，不给 Loomy 声明实际上游没有的任务能力。
    const f = fixture(async () => assert.fail('不可出站'), { rows: [entries[0]], spec: { ...loomySpec,
      pauseDisabledAccounts: false, async [method]() { entered.resolve(); await finish.promise; return { kind: 'done' } },
    } })
    t.after(() => f.manager.dispose())
    const pending = f.call(method, { accountId: entries[0].id }); await entered.promise
    f.values.set(indexRef, JSON.stringify([{ ...entries[0], commitId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }]))
    finish.resolve(); await assert.rejects(pending, /已变化/)
    assert.equal((await f.call(method, { accountId: entries[0].id })).kind, 'done', '重新请求的是新代次')
  }
})

test('停用账号经明确登录刷新凭据后不重新启用；提供方开关不能冒充账号自己的开关', async t => {
  const f = fixture((uid, path) => path.endsWith('/model-session') ? Response.json({ success: true, data: {
    baseUrl: loomySpec.baseUrl, session: `token-${uid}`, userId: uid, expiresAt: Date.now() + 3_600_000,
  } }) : catalog('fixture'), { rows: [{ ...entries[0], enabled: false }] })
  t.after(() => f.manager.dispose())
  assert.equal((await f.call('setEnabled', { enabled: true })).registered, false)
  const result = await f.call('importCredential', { credential: 'cookie-u0' })
  assert.deepEqual([result.id, result.enabled, result.accountEnabled, result.registered], [entries[0].id, true, false, false])
  assert.equal((await f.manager.collectSnapshot()).accounts[0].enabled, false)
  assert.deepEqual(f.seen.map(([, path]) => path), ['/api/workspace/auth/model-session', '/api/v1/desktop/models'], '仅有用户这次明确登录的验证，管理器没有追加其账号的业务采集')
})

test('首次并集读取遇停用/删除：过期首轮不能更新内存、缓存、侧车或注册；重启不复活旧目录', async t => {
  for (const action of ['disable', 'logout']) {
    const dir = await mkdtemp(join(tmpdir(), 'loomy-first-union-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const stateFile = join(dir, 'state.json'), catalogFile = join(dir, 'catalog.json')
    await writeFile(stateFile, JSON.stringify({ enabled: true }))
    // 只有无法确定账号归属的旧并集，还没有采集过逐账号侧车。
    await writeFile(catalogFile, JSON.stringify({ version: 1, scope: provider, models: [{ id: 'legacy', name: 'Legacy' }] }))
    const entered = deferred(), finish = deferred()
    const f = fixture(async uid => {
      if (uid === entries[0].uid) { entered.resolve(); await finish.promise; return catalog('withdrawn') }
      return catalog('still-enabled')
    }, { stateFile, catalogFile })
    t.after(() => f.manager.dispose())
    const stale = f.call('refreshModels'); await entered.promise
    if (action === 'logout') await f.call('logout', { accountId: entries[0].id })
    else await f.call('updateAccount', { accountId: entries[0].id, patch: { enabled: false } })
    assert.deepEqual(f.adapter().rows.map(row => row.id), ['still-enabled'], '停用/删除完成不需等待失效的旧请求')
    finish.resolve()
    assert.deepEqual((await stale).models.map(row => row.id), ['still-enabled'])
    const disk = JSON.parse(await readFile(catalogFile, 'utf8')), sidecar = JSON.parse(await readFile(accountCatalogFileFor(catalogFile), 'utf8'))
    assert.deepEqual(disk.models.map(row => row.id), ['still-enabled'])
    assert.deepEqual(Object.keys(sidecar.accounts), [entries[1].id])
    assert.ok(f.published.every(ids => ids.length === 1 && ids[0] === 'still-enabled'))
    await assert.rejects(f.adapter().selectTransport('withdrawn', {}), /不提供该模型/)
    f.manager.dispose()
    const next = fixture(() => Response.json({}, { status: 503 }), { stateFile, catalogFile, rows: JSON.parse(f.values.get(indexRef)) })
    t.after(() => next.manager.dispose())
    assert.deepEqual((await next.call('refreshModels')).models.map(row => row.id), ['still-enabled'])
    assert.deepEqual(next.adapter().rows.map(row => row.id), ['still-enabled'])
    assert.ok(next.seen.every(([uid]) => uid === entries[1].uid))
  }
})

test('首次并集已进入异步适配器装配时撤权，旧适配器不能挂到仍启用的另一个账号', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-first-adapter-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'state.json'), catalogFile = join(dir, 'catalog.json')
  await writeFile(stateFile, JSON.stringify({ enabled: true }))
  const entered = deferred(), finish = deferred(); let obsoleteDisposed = false
  const f = fixture(uid => catalog(uid === entries[0].uid ? 'withdrawn' : 'survivor'), {
    stateFile, catalogFile, async createAdapter(args) {
      if (!args.rows.some(row => row.id === 'withdrawn')) return { adapter: args }
      entered.resolve(); await finish.promise
      return { adapter: { ...args, dispose() { obsoleteDisposed = true } } }
    },
  })
  t.after(() => f.manager.dispose())
  const stale = f.call('refreshModels'); await entered.promise
  await f.call('updateAccount', { accountId: entries[0].id, patch: { enabled: false } })
  finish.resolve(); await stale
  assert.ok(obsoleteDisposed)
  assert.deepEqual(f.published, [['survivor']])
  assert.deepEqual((await f.call('models')).models.map(row => row.id), ['survivor'])
})
