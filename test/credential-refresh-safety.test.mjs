import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createBalanceRouting } from '../lib/low-balance.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const kernel = new URL('./kernel.mjs', import.meta.url).href
const hooks = registerHooks({
  resolve(id, context, next) {
    return id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, context)
  },
})

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { AccountPool, withAccountCredentialContext, withDefaultCredentialContext, accountCredentialContextOf } from './vendor/channel-pack/src/account-pool.ts'
      export { sanitizeModelParams } from './vendor/channel-pack/src/channel-pack-store.ts'
      export { TraeAuth } from './vendor/channel-pack/src/trae-auth.ts'
      export { QoderAuth } from './vendor/channel-pack/src/qoder-auth.ts'
      export { RaccoonAuth } from './vendor/channel-pack/src/raccoon-auth.ts'
      export { TraeAdapter, registerTraeLlm } from './vendor/channel-pack/src/trae-adapter.ts'
      export { RaccoonAdapter } from './vendor/channel-pack/src/raccoon-adapter.ts'
      export { withQueueAccountRotation } from './vendor/channel-pack/src/queue-rotation.ts'
      export { TRAE } from './vendor/channel-pack/src/trae-product.ts'
      export { claimTraeDailyCheckin, fetchTraePayStatus, clearTraePayStatusCache } from './vendor/channel-pack/src/trae-credits.ts'
      export { mountTrae } from './src/backend/providers/trae.ts'
      export { mountQoderCN } from './src/backend/providers/qodercn.ts'
      export { pooledCredentials } from './src/backend/providers/pool-credentials.ts'
      export { recordThroughStream } from './vendor/channel-pack/src/llm-register-compat.ts'
      export {
        reportLedgerAccount, peekLedgerAccount, resetLedgerAccountsForTests,
        resetTokenLedgerForTests, readTokenLedger,
      } from './vendor/channel-pack/src/token-ledger.ts'
    `,
    resolveDir: root,
    sourcefile: 'credential-refresh-safety-entry.ts',
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['@deepseek-ai/*'],
})

const {
  AccountPool,
  withAccountCredentialContext,
  withDefaultCredentialContext,
  sanitizeModelParams,
  TraeAuth,
  QoderAuth,
  RaccoonAuth,
  TraeAdapter,
  registerTraeLlm,
  claimTraeDailyCheckin,
  fetchTraePayStatus, clearTraePayStatusCache, mountTrae, mountQoderCN,
  RaccoonAdapter,
  withQueueAccountRotation,
  TRAE,
  pooledCredentials,
  recordThroughStream,
  reportLedgerAccount,
  resetLedgerAccountsForTests,
  resetTokenLedgerForTests,
  readTokenLedger,
} = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function entry(id, credentialRef, provider = 'trae', extra = {}) {
  return {
    id,
    provider,
    credentialRef,
    nickname: id,
    enabled: true,
    createdAt: 1,
    refreshable: true,
    ...extra,
  }
}

function traeCredential(token) {
  return {
    access_token: token,
    refresh_token: `${token}-refresh`,
    expires_at: String(Date.now() + 3_600_000),
    uid: `${token}-uid`,
    machine_id: `${token}-machine`,
    device_id: `${token}-device`,
  }
}

function qoderCredential(token) {
  return {
    security_oauth_token: token,
    access_token: token,
    refresh_token: `${token}-refresh`,
    expire_time: Date.now() + 3_600_000,
    machine_id: `${token}-machine`,
  }
}

function raccoonCredential(token, extra = {}) {
  return {
    access_token: token,
    refresh_token: `${token}-refresh`,
    ...extra,
  }
}

function credentialStore(initial = {}) {
  const values = new Map(Object.entries(initial))
  const writes = []
  const unsets = []
  return {
    values,
    writes,
    unsets,
    async resolve(ref) {
      const value = values.get(ref)
      return value === undefined ? undefined : { value }
    },
    async describe() { return { source: 'fixture' } },
    async set(ref, value) { writes.push([ref, value]); values.set(ref, value) },
    async unset(ref) { unsets.push(ref); values.delete(ref) },
  }
}

function settingsStore(initial) {
  let state = structuredClone(initial)
  let hook = async () => {}
  const scope = {
    get: () => structuredClone(state),
    replace: async next => { await hook(next); state = structuredClone(next) },
  }
  return {
    service: { register: () => scope },
    setHook(next) { hook = next },
    saved: () => structuredClone(state),
  }
}

function context(credentials, settings) {
  const services = { credentials, ...(settings === undefined ? {} : { settings }) }
  const logger = { info() {}, warn() {}, error() {}, debug() {} }
  return {
    ...services,
    logger,
    get: key => services[key],
    provide(key, value) { services[key] = value },
  }
}

function providerContext(pool, ctx, extra = {}) {
  return {
    ctx,
    pool,
    accountForRefresh: async (provider, id) => {
      if (id === undefined) return pool.getAvailableAccount(provider, '')
      const account = pool.findAccount(id)
      if (account === undefined) throw new Error(`${provider}: 当前请求的账号已移除`)
      return { entry: account }
    },
    throwIfAllAccountsRateLimited() {},
    catalogFile: () => undefined,
    readImage: async () => undefined,
    readImageRequest: async () => undefined,
    ...extra,
  }
}

function sseResponse() {
  const events = 'event:output\ndata:{"response":"ok"}\n\n'
    + 'event:done\ndata:{"finish_reason":"stop"}\n\n'
  return new Response(events, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function openAiSseResponse() {
  const events = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\n'
    + 'data: [DONE]\n\n'
  return new Response(events, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

async function consume(adapter, model = 'fixture-model') {
  const chunks = []
  for await (const chunk of adapter.stream({ provider: 'trae', model, messages: [] })) chunks.push(chunk)
  return chunks
}

function mountedPool(provider, records, low = []) {
  const accounts = Object.keys(records).map(id => entry(id, `REF_${id}`, provider))
  const settings = settingsStore({ accounts, disabledModels: {}, providerEnabled: { [provider]: true } })
  const credentials = credentialStore(Object.fromEntries(accounts.map(a => [a.credentialRef, JSON.stringify(records[a.id])])))
  const ctx = context(credentials, settings.service)
  ctx.llm = { registerAdapter() {} }; ctx.effect = fn => fn()
  const seen = [], orders = [], selected = []
  const at = Date.now(), snapshot = { at, value: { accounts: accounts.map(({ id }) =>
    ({ accountId: id, updatedAt: at, balance: { total: low.includes(id) ? 1 : 50 } })) } }
  const routing = createBalanceRouting({ read: key => key === `${provider}/credits.balances` ? snapshot : null })
  const pool = new AccountPool(ctx, (provider, ids, context) => {
    orders.push([context.modelId, ids])
    return routing.quotaAccountOrder(provider, ids, context)
  }, (_p, id) => selected.push(id))
  const mount = provider === 'trae' ? mountTrae : mountQoderCN
  const mounted = mount(providerContext(pool, ctx, { lowBalanceAccount: routing.lowBalanceAccount }))
  const adapter = mounted.adapters[provider]
  if (provider === 'trae') mounted.auth.fetchModels = async () => []
  else adapter.options.createEncryptedInfer = async ({ user }) => ({
    prepareInfer: () => ({ url: 'https://fixture.invalid', headers: {}, body: user.uid }), dispose() {},
  })
  const fixture = { pool, seen, orders, selected, credentials, adapter,
    run: (model, signal) => Array.fromAsync(adapter.stream({ model, provider, messages: [], signal })) }
  adapter.fetchImpl = async (_url, init) => {
    seen.push(provider === 'trae' ? init.headers.get('X-Uid') : init.body)
    if (fixture.fail) {
      if (provider === 'trae') throw new Error('offline fixture')
      return new Response('', { status: 500 })
    }
    return provider === 'trae' ? sseResponse() : new Response('data: {"body":{"choices":[{"delta":{"content":"ok"}}]}}\n\ndata: {"body":"[DONE]"}\n\n')
  }
  return fixture
}

test('TRAE 真挂载：优先级不能覆盖旧票、过期或确切的订阅门槛；未确认身份仍放行', async () => {
  clearTraePayStatusCache()
  const records = {
    old: { ...traeCredential('old'), device_info: { ClientVersion: 'legacy' } },
    expired: { ...traeCredential('expired'), expires_at: '1', refresh_token: '' },
    free: traeCredential('free'), unknown: traeCredential('unknown'),
  }
  const f = mountedPool('trae', records, ['unknown'])
  try {
    await fetchTraePayStatus(records.free, TRAE, async () => Response.json({ user_pay_identity_str: 'Free' }))
    await f.run('glm-5.4'); await f.run('other')
    assert.deepEqual(f.seen, ['unknown-uid', 'free-uid'])
    assert.deepEqual(f.selected, ['unknown', 'free'])
    assert.equal(f.orders[0][0], 'glm-5.4')
    assert.equal((await f.pool.getAvailableAccount('trae', '')).entry.id, 'old')
    assert.equal(await f.pool.getAvailableAccount('trae', 'glm-5.4', new Set(['unknown'])), null)
    await f.pool.updateAccount('unknown', { enabled: false })
    f.credentials.values.set(TRAE.defaultCredentialRef, JSON.stringify(traeCredential('default')))
    await assert.rejects(f.run('glm-5.4'), { code: 'MISSING_CREDENTIAL' })
    assert.equal(f.seen.length, 2)
    await fetchTraePayStatus(records.free, TRAE, async () => new Response('', { status: 500 }), { force: true })
    await f.run('glm-5.4')
    assert.equal(f.seen.at(-1), 'free-uid', '失败读数不作为免费证据')
  } finally { clearTraePayStatusCache() }
})

test('Qoder 真挂载：发送前跳过无效高余额号；有续期材料的过期号仍可被选中', async () => {
  const expired = { ...qoderCredential('old'), uid: 'old', expire_time: 1 }
  const f = mountedPool('qodercn', {
    good: { uid: 'good', access_token: 'fixture' }, missing: qoderCredential('missing'),
    old: { ...expired, refresh_token: '' }, invalid: { ...expired, refresh_token_expire_time: 1 },
  }, ['good'])
  await f.run('fixture')
  assert.deepEqual(f.seen, ['good']); assert.deepEqual(f.selected, ['good'])
  assert.equal(f.orders[0][0], 'fixture')
  assert.equal(await f.pool.getAvailableAccount('qodercn', 'fixture', new Set(['good'])), null)
  f.credentials.values.set('REF_old', JSON.stringify(expired))
  assert.equal((await f.pool.getAvailableAccount('qodercn', 'fixture')).entry.id, 'old')
  assert.deepEqual(f.credentials.writes, [])
})

for (const provider of ['qodercn', 'trae']) {
  test(`${provider} 含价目录只对扣积分的模型提前换号，明确零倍率不换`, async () => {
    const good = id => provider === 'trae' ? traeCredential(id) : { ...qoderCredential(id), uid: id }
    const f = mountedPool(provider, { a: good('a'), b: good('b') }, ['a'])
    if (provider === 'trae') f.adapter.remoteMeta.set('free', { creditsRate: 0 })
    else f.adapter.cliCatalog = [{ id: 'free', name: 'Free', priceFactor: 0 }, { id: 'paid', name: 'Paid', priceFactor: 1 }]
    await f.run('paid')
    await f.run('free')
    f.fail = true
    await assert.rejects(f.run('free'), { code: provider === 'trae' ? 'TRANSPORT' : 'SERVER' })
    assert.deepEqual(f.seen.map(uid => uid.replace(/-uid$/, '')), ['b', 'a', 'a'])
  })

  test(`${provider} 无合格备用号不锁死唯一可用号，全低只轮换不连锁冷却`, async () => {
    for (const low of [[], ['a'], ['a', 'b']]) {
      const good = id => provider === 'trae' ? traeCredential(id) : { ...qoderCredential(id), uid: id }
      const f = mountedPool(provider, { a: good('a'), b: low.length === 2 ? good('b') : {} }, low)
      f.fail = true
      for (let i = 0; i < (low.length ? 1 : 5); i++) await assert.rejects(f.run('fixture'), { code: provider === 'trae' ? 'TRANSPORT' : 'SERVER' })
      assert.equal(f.pool.findAccount('a').modelRateLimits, undefined)
      assert.equal(f.pool.findAccount('b').modelRateLimits, undefined)
      const sent = provider === 'trae' ? f.seen.map(uid => uid.replace(/-uid$/, '')) : f.seen
      assert.deepEqual(sent, low.length === 2 ? ['a', 'b'] : Array(low.length ? 1 : 5).fill('a'))
    }
  })

  test(`${provider} 选号中取消不会触发首发`, async () => {
    const f = mountedPool(provider, { a: { ...traeCredential('a'), uid: 'a' } })
    const controller = new AbortController(), resolve = f.credentials.resolve.bind(f.credentials)
    f.credentials.resolve = async ref => { controller.abort(); return resolve(ref) }
    await assert.rejects(f.run('fixture', controller.signal), { name: 'AbortError' })
    assert.deepEqual(f.seen, [])
  })
}

test('AccountPool 持久化成功后才提交内存，失败保留前一快照', async () => {
  const settings = settingsStore({ accounts: [entry('a', 'TRAE_ACCOUNT_A')], disabledModels: {} })
  const gate = deferred()
  const called = deferred()
  settings.setHook(async () => { called.resolve(); await gate.promise })
  const pool = new AccountPool(context(credentialStore(), settings.service))

  const pending = pool.updateAccount('a', { nickname: 'new-name' })
  await called.promise
  assert.equal(pool.findAccount('a')?.nickname, 'a', '落盘完成前不能提交新昵称')
  gate.resolve()
  await pending
  assert.equal(pool.findAccount('a')?.nickname, 'new-name')

  settings.setHook(async () => { throw new Error('fixture save failure') })
  await assert.rejects(pool.updateAccount('a', { nickname: 'must-rollback' }), /fixture save failure/)
  assert.equal(pool.findAccount('a')?.nickname, 'new-name')
  assert.equal(settings.saved().accounts[0].nickname, 'new-name')
})

test('AccountPool 删除索引失败时补偿凭据并保留账号', async () => {
  const settings = settingsStore({ accounts: [entry('a', 'TRAE_ACCOUNT_A')], disabledModels: {} })
  settings.setHook(async () => { throw new Error('fixture save failure') })
  const original = JSON.stringify(traeCredential('a'))
  const credentials = credentialStore({ TRAE_ACCOUNT_A: original })
  const pool = new AccountPool(context(credentials, settings.service))

  await assert.rejects(pool.removeAccount('a'), /fixture save failure/)
  assert.equal(pool.findAccount('a')?.id, 'a')
  assert.equal(credentials.values.get('TRAE_ACCOUNT_A'), original)
})

test('AccountPool 原凭据存在但 unset 失败时中止删除，不留下幽灵索引', async () => {
  const settings = settingsStore({ accounts: [entry('a', 'TRAE_ACCOUNT_A')], disabledModels: {} })
  const original = JSON.stringify(traeCredential('a'))
  const credentials = credentialStore({ TRAE_ACCOUNT_A: original })
  credentials.unset = async () => { throw new Error('fixture unset failure') }
  const pool = new AccountPool(context(credentials, settings.service))

  await assert.rejects(pool.removeAccount('a'), /fixture unset failure/)
  assert.equal(pool.findAccount('a')?.id, 'a')
  assert.equal(credentials.values.get('TRAE_ACCOUNT_A'), original)
})

test('AccountPool 删除墓碑与凭据写回共用串行队列，旧写回不能重建 secret', async () => {
  const settings = settingsStore({ accounts: [entry('a', 'TRAE_ACCOUNT_A')], disabledModels: {} })
  const credentials = credentialStore({ TRAE_ACCOUNT_A: JSON.stringify(traeCredential('a')) })
  const pool = new AccountPool(context(credentials, settings.service))
  const account = entry('a', 'TRAE_ACCOUNT_A')
  const oldLease = pool.credentialLeaseForAccount('a', 'TRAE_ACCOUNT_A')
  assert.ok(oldLease)

  const gate = deferred()
  const called = deferred()
  settings.setHook(async () => { called.resolve(); await gate.promise })
  const removing = pool.removeAccount('a')
  await called.promise
  assert.equal(credentials.values.has('TRAE_ACCOUNT_A'), false)
  const oldWrite = pool.writeAccountCredential(oldLease, JSON.stringify(traeCredential('resurrected')))
  gate.resolve()
  await removing
  assert.equal(await oldWrite, false)
  assert.equal(credentials.values.has('TRAE_ACCOUNT_A'), false)

  settings.setHook(async () => {})
  await pool.addAccount(account)
  const newLease = pool.credentialLeaseForAccount('a', 'TRAE_ACCOUNT_A')
  assert.ok(newLease)
  assert.notEqual(newLease.generation, oldLease.generation)
  assert.equal(await pool.writeAccountCredential(oldLease, JSON.stringify(traeCredential('stale'))), false)
  assert.equal(credentials.values.has('TRAE_ACCOUNT_A'), false)
  assert.equal(await pool.writeAccountCredential(newLease, JSON.stringify(traeCredential('fresh'))), true)
  assert.equal(JSON.parse(credentials.values.get('TRAE_ACCOUNT_A')).access_token, 'fresh')
})

test('getAvailableAccount 读凭据期间删号不返回旧凭据', async () => {
  const settings = settingsStore({ accounts: [entry('a', 'TRAE_ACCOUNT_A')], disabledModels: {} })
  const credentials = credentialStore({ TRAE_ACCOUNT_A: JSON.stringify(traeCredential('a')) })
  const pool = new AccountPool(context(credentials, settings.service))
  const originalResolve = credentials.resolve.bind(credentials)
  const gate = deferred(), called = deferred()
  let first = true
  credentials.resolve = async ref => {
    const value = await originalResolve(ref)
    if (first) {
      first = false
      called.resolve()
      await gate.promise
    }
    return value
  }
  const picking = pool.getAvailableAccount('trae', '')
  await called.promise
  await pool.removeAccount('a')
  gate.resolve()
  assert.equal(await picking, null)
  assert.equal(credentials.values.has('TRAE_ACCOUNT_A'), false)
})

test('sanitizeModelParams 重启恢复 maxMode 的 true/false/缺席', async () => {
  assert.deepEqual(sanitizeModelParams({ trae: { m: { maxMode: true } } }), { trae: { m: { maxMode: true } } })
  assert.deepEqual(sanitizeModelParams({ trae: { m: { maxMode: false } } }), { trae: { m: { maxMode: false } } })
  assert.deepEqual(sanitizeModelParams({ trae: { m: {} } }), {})

  const settings = settingsStore({ accounts: [], disabledModels: {} })
  const ctx = context(credentialStore(), settings.service)
  const pool = new AccountPool(ctx)
  await pool.setModelParams('trae', 'm', { maxMode: true })
  assert.deepEqual(new AccountPool(ctx).modelParamsFor('trae', 'm'), { maxMode: true })
  await pool.setModelParams('trae', 'm', { maxMode: false })
  assert.deepEqual(new AccountPool(ctx).modelParamsFor('trae', 'm'), { maxMode: false })
  await pool.setModelParams('trae', 'm', undefined)
  assert.equal(new AccountPool(ctx).modelParamsFor('trae', 'm'), undefined)
})

test('TRAE 续期在账号删除后放弃旧写回，不重建 secret', { timeout: 15_000 }, async () => {
  const settings = settingsStore({
    accounts: [entry('a', 'TRAE_ACCOUNT_A'), entry('b', 'TRAE_ACCOUNT_B')],
    disabledModels: {},
  })
  const credentials = credentialStore({
    TRAE_ACCOUNT_A: JSON.stringify(traeCredential('a')),
    TRAE_ACCOUNT_B: JSON.stringify(traeCredential('b')),
  })
  const ctx = context(credentials, settings.service)
  const pool = new AccountPool(ctx)
  const called = deferred()
  const response = deferred()
  const auth = new TraeAuth(ctx, { fetcher: () => { called.resolve(); return response.promise } })
  assert.equal(auth.ctx, ctx)

  const refreshing = auth.refreshAccountCredential('TRAE_ACCOUNT_A', pool, 'a')
  await called.promise
  await pool.removeAccount('a')
  response.resolve(new Response(JSON.stringify({
    Result: { Token: 'a-new', RefreshToken: 'a-new-refresh', TokenExpireDuration: 3600 },
  }), { status: 200, headers: { 'content-type': 'application/json' } }))
  await assert.rejects(refreshing, /放弃续期写回/)
  assert.equal(credentials.values.has('TRAE_ACCOUNT_A'), false)
  assert.equal(JSON.parse(credentials.values.get('TRAE_ACCOUNT_B')).access_token, 'b')
})

test('TRAE refreshAll 的旧写回同样不能重建已删除 secret', async () => {
  const settings = settingsStore({ accounts: [entry('a', 'TRAE_ACCOUNT_A')], disabledModels: {} })
  const expired = { ...traeCredential('a'), expires_at: String(Date.now() - 1_000) }
  const credentials = credentialStore({ TRAE_ACCOUNT_A: JSON.stringify(expired) })
  const ctx = context(credentials, settings.service)
  const pool = new AccountPool(ctx)
  const called = deferred()
  const response = deferred()
  const auth = new TraeAuth(ctx, { fetcher: () => { called.resolve(); return response.promise } })

  const maintaining = auth.refreshAll(pool)
  await called.promise
  await pool.removeAccount('a')
  response.resolve(new Response(JSON.stringify({
    Result: { Token: 'a-new', RefreshToken: 'a-new-refresh', TokenExpireDuration: 3600 },
  }), { status: 200, headers: { 'content-type': 'application/json' } }))
  await maintaining
  assert.equal(credentials.values.has('TRAE_ACCOUNT_A'), false)
})

test('TRAE 同代迟到的续期成功或拒绝都不能覆盖新凭据及其元数据', async () => {
  for (const rejected of [false, true]) {
    const ref = 'TRAE_ACCOUNT_A'
    const original = JSON.stringify({ ...traeCredential('old'), expires_at: String(Date.now() - 1_000) })
    const next = JSON.stringify(traeCredential('new'))
    const credentials = credentialStore({ [ref]: original })
    const ctx = context(credentials, settingsStore({ accounts: [entry('a', ref)], disabledModels: {} }).service)
    const pool = new AccountPool(ctx), called = deferred(), response = deferred()
    const auth = new TraeAuth(ctx, { fetcher: () => { called.resolve(); return response.promise } })
    const work = rejected ? auth.refreshAll(pool) : auth.refreshAccountCredential(ref, pool, 'a')
    await called.promise
    const lease = pool.credentialLeaseForAccount('a', ref)
    assert.equal(await pool.writeAccountCredential(lease, next, original), true)
    response.resolve(rejected ? Response.json({}, { status: 401 }) : Response.json({ Result: { Token: 'late', RefreshToken: 'late-refresh' } }))
    if (rejected) await work
    else await assert.rejects(work, /放弃续期写回/)
    assert.equal(credentials.values.get(ref), next)
    assert.equal(pool.findAccount('a').refreshable, true)
  }
})

test('TRAE 续期绑定原账号/ref，停用与重排后仍写回原账号', async () => {
  const settings = settingsStore({
    accounts: [entry('a', 'TRAE_ACCOUNT_A'), entry('b', 'TRAE_ACCOUNT_B')],
    disabledModels: {},
  })
  const credentials = credentialStore({
    TRAE_ACCOUNT_A: JSON.stringify(traeCredential('a')),
    TRAE_ACCOUNT_B: JSON.stringify(traeCredential('b')),
  })
  const ctx = context(credentials, settings.service)
  const pool = new AccountPool(ctx)
  const called = deferred()
  const response = deferred()
  const auth = new TraeAuth(ctx, { fetcher: () => { called.resolve(); return response.promise } })
  assert.equal(auth.ctx, ctx)

  const refreshing = auth.refreshAccountCredential('TRAE_ACCOUNT_A', pool, 'a')
  await called.promise
  await pool.updateAccount('a', { enabled: false })
  await pool.reorderAccounts('trae', ['b', 'a'])
  response.resolve(new Response(JSON.stringify({
    Result: { Token: 'a-new', RefreshToken: 'a-new-refresh', TokenExpireDuration: 3600 },
  }), { status: 200, headers: { 'content-type': 'application/json' } }))
  await refreshing
  assert.equal(JSON.parse(credentials.values.get('TRAE_ACCOUNT_A')).access_token, 'a-new')
  assert.equal(JSON.parse(credentials.values.get('TRAE_ACCOUNT_B')).access_token, 'b')
})

test('Qoder 续期同样受账号删除墓碑保护', async () => {
  const settings = settingsStore({
    accounts: [entry('a', 'QODER_ACCOUNT_A', 'qoder')],
    disabledModels: {},
  })
  const credentials = credentialStore({ QODER_ACCOUNT_A: JSON.stringify(qoderCredential('a')) })
  const ctx = context(credentials, settings.service)
  const pool = new AccountPool(ctx)
  const called = deferred()
  const response = deferred()
  const auth = new QoderAuth(ctx, { fetcher: () => { called.resolve(); return response.promise } })

  const refreshing = auth.refreshAccountCredential('QODER_ACCOUNT_A', pool, 'a')
  await called.promise
  await pool.removeAccount('a')
  response.resolve(new Response(JSON.stringify({
    device_token: 'a-new', refresh_token: 'a-new-refresh', expires_at: Date.now() + 3_600_000,
  }), { status: 200, headers: { 'content-type': 'application/json' } }))
  await assert.rejects(refreshing, /放弃续期写回/)
  assert.equal(credentials.values.has('QODER_ACCOUNT_A'), false)
})

test('Qoder 迟到的同代续期不能覆盖先落盘的新票；响应原文不进错误', async () => {
  const ref = 'QODER_ACCOUNT_A', next = JSON.stringify(qoderCredential('new'))
  const credentials = credentialStore({ [ref]: JSON.stringify(qoderCredential('old')) })
  const ctx = context(credentials, settingsStore({ accounts: [entry('a', ref, 'qoder')], disabledModels: {} }).service)
  const pool = new AccountPool(ctx), called = deferred(), response = deferred()
  const auth = new QoderAuth(ctx, { fetcher: (_url, init) => { assert.equal(init.redirect, 'error'); called.resolve(); return response.promise } })
  const late = auth.refreshAccountCredential(ref, pool, 'a')
  await called.promise
  const lease = pool.credentialLeaseForAccount('a', ref)
  await pool.writeAccountCredential(lease, next)
  response.resolve(Response.json({ device_token: 'late', refresh_token: 'late-refresh' }))
  await assert.rejects(late, /放弃续期写回/)
  assert.equal(credentials.values.get(ref), next)
  for (const make of [() => { throw new Error('offline-private') }, () => Response.json({ message: 'offline-private' }, { status: 503 }), () => Response.json({ message: 'offline-private' })]) {
    const failed = new QoderAuth(ctx, { fetcher: make })
    await assert.rejects(failed.refreshAccountCredential(ref, pool, 'a'), error => error.name !== 'RefreshTokenExpiredError' && !String(error).includes('offline-private'))
    assert.equal(credentials.values.get(ref), next)
  }
})

test('Qoder 批量续期收到针对旧票的拒绝时，不停用同代新票，也不记录响应原文', async () => {
  const ref = 'QODER_ACCOUNT_A'
  const original = JSON.stringify({ ...qoderCredential('old'), expire_time: Date.now() - 1000 })
  const credentials = credentialStore({ [ref]: original })
  const ctx = context(credentials, settingsStore({ accounts: [entry('a', ref, 'qoder')], disabledModels: {} }).service)
  const logs = [], called = deferred(), response = deferred(), pool = new AccountPool(ctx)
  ctx.logger.warn = text => logs.push(text)
  const auth = new QoderAuth(ctx, { fetcher: () => { called.resolve(); return response.promise } })
  const batch = auth.refreshAll(pool)
  await called.promise
  const lease = pool.credentialLeaseForAccount('a', ref)
  const next = JSON.stringify(qoderCredential('new'))
  assert.equal(await pool.writeAccountCredential(lease, next, original), true)
  response.resolve(Response.json({ message: 'private-upstream-detail' }, { status: 401 }))
  await batch
  assert.equal(credentials.values.get(ref), next)
  assert.equal(pool.findAccount('a').refreshable, true)
  assert.ok(logs.length && logs.every(line => !line.includes('private-upstream-detail')))
})

test('TRAE 401 续期显式绑定请求账号/ref，重排后仍写回原账号', async () => {
  const settings = settingsStore({
    accounts: [entry('a', 'TRAE_ACCOUNT_A'), entry('b', 'TRAE_ACCOUNT_B')],
    disabledModels: {},
  })
  const credentials = credentialStore({
    TRAE_ACCOUNT_A: JSON.stringify(traeCredential('a')),
    TRAE_ACCOUNT_B: JSON.stringify(traeCredential('b')),
  })
  const ctx = context(credentials, settings.service)
  const pool = new AccountPool(ctx)
  const refreshCalls = []
  const auth = {
    refresh: async () => assert.fail('不应回退默认凭据续期'),
    refreshAccountCredential: async (ref, _pool, id, generation) => {
      refreshCalls.push([ref, id, generation])
      return withAccountCredentialContext(traeCredential('a-new'), { accountId: id, credentialRef: ref, generation })
    },
  }
  let fetchCalls = 0
  const adapter = new TraeAdapter({
    ...pooledCredentials(providerContext(pool, ctx), TRAE, auth),
    credentialRef: 'TRAE_ACCESS_TOKEN',
    accountPool: pool,
    product: TRAE,
    fetchImpl: async (_url, init) => {
      fetchCalls++
      if (fetchCalls === 1) {
        await pool.reorderAccounts('trae', ['b', 'a'])
        return new Response('auth fixture', { status: 401 })
      }
      assert.equal(init.headers.get('X-Cloudide-Token'), 'a-new')
      return sseResponse()
    },
  })

  await consume(adapter)
  assert.equal(fetchCalls, 2)
  assert.equal(refreshCalls.length, 1)
  assert.deepEqual(refreshCalls[0].slice(0, 2), ['TRAE_ACCOUNT_A', 'a'])
  assert.equal(JSON.parse(credentials.values.get('TRAE_ACCOUNT_B')).access_token, 'b')
})

test('TRAE 401 前账号被停用时失败，不切到默认账号', async () => {
  const settings = settingsStore({
    accounts: [entry('a', 'TRAE_ACCOUNT_A'), entry('b', 'TRAE_ACCOUNT_B')],
    disabledModels: {},
  })
  const credentials = credentialStore({
    TRAE_ACCOUNT_A: JSON.stringify(traeCredential('a')),
    TRAE_ACCOUNT_B: JSON.stringify(traeCredential('b')),
  })
  const ctx = context(credentials, settings.service)
  const pool = new AccountPool(ctx)
  let refreshCalls = 0
  let fetchCalls = 0
  const auth = {
    refresh: async () => assert.fail('不应回退默认凭据续期'),
    refreshAccountCredential: async () => { refreshCalls++; return traeCredential('a-new') },
  }
  const adapter = new TraeAdapter({
    ...pooledCredentials(providerContext(pool, ctx), TRAE, auth),
    credentialRef: 'TRAE_ACCESS_TOKEN',
    accountPool: pool,
    product: TRAE,
    fetchImpl: async () => {
      fetchCalls++
      await pool.updateAccount('a', { enabled: false })
      return new Response('auth fixture', { status: 401 })
    },
  })

  await assert.rejects(consume(adapter), /已停用/)
  assert.equal(fetchCalls, 1)
  assert.equal(refreshCalls, 0)
  assert.equal(JSON.parse(credentials.values.get('TRAE_ACCOUNT_B')).access_token, 'b')
})

test('TRAE 401 前账号被删除时失败，不切到默认账号', async () => {
  const settings = settingsStore({
    accounts: [entry('a', 'TRAE_ACCOUNT_A'), entry('b', 'TRAE_ACCOUNT_B')],
    disabledModels: {},
  })
  const credentials = credentialStore({
    TRAE_ACCOUNT_A: JSON.stringify(traeCredential('a')),
    TRAE_ACCOUNT_B: JSON.stringify(traeCredential('b')),
  })
  const ctx = context(credentials, settings.service)
  const pool = new AccountPool(ctx)
  let refreshCalls = 0
  let fetchCalls = 0
  const auth = {
    refresh: async () => assert.fail('不应回退默认凭据续期'),
    refreshAccountCredential: async () => { refreshCalls++; return traeCredential('a-new') },
  }
  const adapter = new TraeAdapter({
    ...pooledCredentials(providerContext(pool, ctx), TRAE, auth),
    credentialRef: 'TRAE_ACCESS_TOKEN',
    accountPool: pool,
    product: TRAE,
    fetchImpl: async () => {
      fetchCalls++
      await pool.removeAccount('a')
      return new Response('auth fixture', { status: 401 })
    },
  })

  await assert.rejects(consume(adapter), /账号已移除或凭据引用已变化/)
  assert.equal(fetchCalls, 1)
  assert.equal(refreshCalls, 0)
  assert.equal(JSON.parse(credentials.values.get('TRAE_ACCOUNT_B')).access_token, 'b')
})

test('AccountPool updateAccountAtomic 并发更新不同字段不丢失', async () => {
  const settings = settingsStore({ accounts: [entry('a', 'TRAE_ACCOUNT_A')], disabledModels: {} })
  const gate = deferred()
  const called = deferred()
  settings.setHook(async () => { called.resolve(); await gate.promise })
  const pool = new AccountPool(context(credentialStore(), settings.service))

  const nickname = pool.updateAccountAtomic('a', current => ({
    patch: { nickname: `${current?.nickname ?? 'a'}-renamed` }, result: 'nickname',
  }))
  const enabled = pool.updateAccountAtomic('a', () => ({ patch: { enabled: false }, result: 'enabled' }))
  await called.promise
  assert.equal(pool.findAccount('a')?.nickname, 'a')
  gate.resolve()
  assert.deepEqual(await Promise.all([nickname, enabled]), ['nickname', 'enabled'])
  assert.equal(pool.findAccount('a')?.nickname, 'a-renamed')
  assert.equal(pool.findAccount('a')?.enabled, false)
})

test('AccountPool close 等待在途写入并拒绝旧实例后续写回', async () => {
  const settings = settingsStore({ accounts: [entry('a', 'TRAE_ACCOUNT_A')], disabledModels: {} })
  const gate = deferred()
  const called = deferred()
  settings.setHook(async () => { called.resolve(); await gate.promise })
  const pool = new AccountPool(context(credentialStore(), settings.service))

  const pending = pool.updateAccount('a', { nickname: 'draining' })
  await called.promise
  let closed = false
  const closing = pool.close().then(() => { closed = true })
  await Promise.resolve()
  assert.equal(closed, false)
  await assert.rejects(pool.updateAccount('a', { nickname: 'late' }), /已关闭/)
  gate.resolve()
  await pending
  await closing
  assert.equal(pool.findAccount('a')?.nickname, 'draining')
})

test('Raccoon 登录写回使用租约，删号后不重建 secret', async () => {
  const settings = settingsStore({
    accounts: [entry('a', 'RACCOON_ACCOUNT_A', 'raccoon')], disabledModels: {},
  })
  const credentials = credentialStore()
  const ctx = context(credentials, settings.service)
  const pool = new AccountPool(ctx)
  const called = deferred()
  const response = deferred()
  const auth = new RaccoonAuth(ctx, { fetcher: () => { called.resolve(); return response.promise } })

  const persisting = auth.persistLogin(raccoonCredential('a'), {
    refName: 'RACCOON_ACCOUNT_A', accountId: 'a', pool,
  })
  await called.promise
  await pool.removeAccount('a')
  response.resolve(new Response(JSON.stringify({ code: 0, data: { id: 'u', name: 'n', phone: 'p' } }), {
    status: 200, headers: { 'content-type': 'application/json' },
  }))
  await assert.rejects(persisting, /拒绝写回/)
  assert.equal(credentials.values.has('RACCOON_ACCOUNT_A'), false)
})

test('Raccoon 同 id/ref 重建后旧租约续期被拒绝', async () => {
  const account = entry('a', 'RACCOON_ACCOUNT_A', 'raccoon')
  const settings = settingsStore({ accounts: [account], disabledModels: {} })
  const credentials = credentialStore({ RACCOON_ACCOUNT_A: JSON.stringify(raccoonCredential('a')) })
  const ctx = context(credentials, settings.service)
  const pool = new AccountPool(ctx)
  const oldLease = pool.credentialLeaseForAccount('a', 'RACCOON_ACCOUNT_A')
  assert.ok(oldLease)
  await pool.removeAccount('a')
  await pool.addAccount(account)
  await credentials.set('RACCOON_ACCOUNT_A', JSON.stringify(raccoonCredential('a-new')))
  const auth = new RaccoonAuth(ctx, { fetcher: () => assert.fail('旧租约不得访问上游') })
  await assert.rejects(
    auth.refreshAccountCredential('RACCOON_ACCOUNT_A', pool, 'a', oldLease.generation),
    /放弃续期写回/,
  )
  assert.equal(JSON.parse(credentials.values.get('RACCOON_ACCOUNT_A')).access_token, 'a-new')
})

test('Qoder/Trae 登录占位不存在时拒绝写回，不 direct set', async () => {
  const settings = settingsStore({ accounts: [], disabledModels: {} })
  const credentials = credentialStore()
  const ctx = context(credentials, settings.service)
  const pool = new AccountPool(ctx)
  const qoder = new QoderAuth(ctx)
  const trae = new TraeAuth(ctx)

  await assert.rejects(qoder.persistLogin({
    access: JSON.stringify(qoderCredential('q')), expires: 0, loginUrl: '', refreshable: true,
  }, { refName: 'QODER_ACCOUNT_MISSING', accountId: 'missing', pool }), /拒绝写回/)
  await assert.rejects(trae.persistLogin({
    access: JSON.stringify(traeCredential('t')), expires: 0, loginUrl: '', refreshable: true,
  }, { refName: 'TRAE_ACCOUNT_MISSING', accountId: 'missing', pool }), /拒绝写回/)
  assert.equal(credentials.values.size, 0)
})

test('TRAE 签到写请求只提交一次，结果不明留待核实，业务拒单不外泄原文', async () => {
  const marker = 'offline-private-detail'
  const cases = [
    [() => { throw new Error(marker) }, 'pending', 'no-response'],
    [() => new Response(marker, { status: 503 }), 'pending', 'response-unconfirmed'],
    [() => new Response(marker), 'pending', 'response-unconfirmed'],
    [() => Response.json({ message: marker }), 'pending', 'response-unconfirmed'],
    [() => Response.json({ code: 9074, message: marker }), 'failed', undefined],
    [() => new Response(marker, { status: 429 }), 'failed', undefined],
  ]
  for (const [respond, kind, reason] of cases) {
    let claims = 0
    const result = await claimTraeDailyCheckin(traeCredential('local'), TRAE, async (_url, init) => {
      assert.equal(init.redirect, 'error')
      // 2026-12-13：非零业务码（9074）后新增一次**只读** status 回查账号级
      // checked_in（不重放 claim）。回查给未签的干净回执，保持本用例的失败分类。
      if (new URL(_url).pathname.endsWith('/claim')) { claims++; return respond() }
      return Response.json({ code: 0, enable: true, checked_in: false })
    })
    assert.equal(claims, 1, 'claim 写请求只提交一次')
    assert.equal(result.kind, kind)
    assert.equal(result.pendingReason, reason)
    assert.ok(!JSON.stringify(result).includes(marker))
  }
})

test('Qoder 池内授权开始前核对代次，旧结束回调不能写入重建账号', async () => {
  const a = entry('a', 'QODER_ACCOUNT_A', 'qodercn')
  const settings = settingsStore({ accounts: [a], disabledModels: {} })
  const credentials = credentialStore()
  const ctx = context(credentials, settings.service), pool = new AccountPool(ctx)
  const old = pool.credentialLeaseForAccount(a.id, a.credentialRef)
  await pool.removeAccount(a.id)
  await pool.addAccount(a)
  const target = { refName: a.credentialRef, accountId: a.id, pool, expectedGeneration: old.generation }
  let requests = 0
  const auth = new QoderAuth(ctx, { fetcher: () => { requests++; throw new Error('offline') } })
  await assert.rejects(auth.startLogin(target), /拒绝写回/)
  await assert.rejects(auth.login(target), /拒绝写回/)
  await assert.rejects(auth.persistLogin({ access: '{}', expires: 0, loginUrl: '', refreshable: true }, target), /拒绝写回/)
  assert.equal(requests, 0)
  assert.equal(credentials.values.size, 0)
})

test('pooledCredentials 已选中池号但租约缺失时终止，不返回裸凭据', async () => {
  const settings = settingsStore({
    accounts: [entry('a', 'TRAE_ACCOUNT_A')], disabledModels: {}, providerEnabled: { trae: true },
  })
  const credentials = credentialStore({ TRAE_ACCOUNT_A: JSON.stringify(traeCredential('a')) })
  const ctx = context(credentials, settings.service)
  const pool = new AccountPool(ctx)
  const account = pool.findAccount('a')
  pool.getAvailableAccount = async () => ({
    entry: account,
    credential: JSON.parse(credentials.values.get('TRAE_ACCOUNT_A')),
  })
  const auth = { refresh: async () => {}, refreshAccountCredential: async () => traeCredential('a') }
  const pooled = pooledCredentials(providerContext(pool, ctx), TRAE, auth)

  await assert.rejects(pooled.resolveCredential('fixture'), /租约已失效/)
})

test('Raccoon 使用凭据租约识别请求账号，停用后不反查切号', async () => {
  const settings = settingsStore({
    accounts: [entry('a', 'RACCOON_ACCOUNT_A', 'raccoon'), entry('b', 'RACCOON_ACCOUNT_B', 'raccoon')],
    disabledModels: {}, providerEnabled: { raccoon: true },
  })
  const credentials = credentialStore({
    RACCOON_ACCOUNT_A: JSON.stringify(raccoonCredential('a')),
    RACCOON_ACCOUNT_B: JSON.stringify(raccoonCredential('b')),
  })
  const ctx = context(credentials, settings.service)
  const pool = new AccountPool(ctx)
  const lease = pool.credentialLeaseForAccount('a', 'RACCOON_ACCOUNT_A')
  const bound = withAccountCredentialContext(raccoonCredential('a'), lease)
  await pool.updateAccount('a', { enabled: false })
  pool.findAccountIdByCredential = async () => assert.fail('不应按 token 反查请求账号')
  const refreshCalls = []
  let fetchCalls = 0
  const adapter = new RaccoonAdapter({
    credentialRef: 'RACCOON_ACCESS_TOKEN',
    resolveCredential: async () => bound,
    refresh: async () => assert.fail('不应走通用 refresh'),
    refreshAccount: async (...args) => {
      refreshCalls.push(args)
      return withAccountCredentialContext(raccoonCredential('a-new'), lease)
    },
    accountPool: pool,
    fetchImpl: async (_url, init) => {
      fetchCalls++
      if (fetchCalls === 1) return new Response('auth fixture', { status: 401 })
      assert.equal(init.headers.Authorization, 'Bearer a-new')
      return openAiSseResponse()
    },
  })

  for await (const _ of adapter.stream({ provider: 'raccoon', model: 'fixture', messages: [] })) {}
  assert.equal(fetchCalls, 2)
  assert.deepEqual(refreshCalls[0].slice(0, 3), ['a', 'RACCOON_ACCOUNT_A', lease.generation])
  assert.equal(JSON.parse(credentials.values.get('RACCOON_ACCOUNT_B')).access_token, 'b')
})

test('registerTraeLlm 的 refresh 与 refreshAccount 共用按账号刷新预算', async () => {
  const settings = settingsStore({
    accounts: [entry('a', 'TRAE_ACCOUNT_A'), entry('b', 'TRAE_ACCOUNT_B')],
    disabledModels: {}, providerEnabled: { trae: true },
  })
  const credentials = credentialStore({
    TRAE_ACCOUNT_A: JSON.stringify(traeCredential('a')),
    TRAE_ACCOUNT_B: JSON.stringify(traeCredential('b')),
  })
  const ctx = context(credentials, settings.service)
  ctx.llm = { registerAdapter() {} }
  const pool = new AccountPool(ctx)
  let refreshCalls = 0
  let fetchCalls = 0
  const auth = {
    refresh: async () => assert.fail('不应走通用 refresh'),
    refreshAccountCredential: async ref => {
      refreshCalls++
      const next = traeCredential('a-new')
      await credentials.set(ref, JSON.stringify(next))
      return next
    },
  }
  const adapter = registerTraeLlm(ctx, {
    ...pooledCredentials(providerContext(pool, ctx), TRAE, auth),
    credentialRef: 'TRAE_ACCESS_TOKEN',
    accountPool: pool,
    product: TRAE,
    fetchImpl: async () => {
      fetchCalls++
      if (fetchCalls === 1) return new Response('auth fixture', { status: 401 })
      if (fetchCalls === 2) {
        return new Response(JSON.stringify({ isQueued: true, retryAfterMs: 1 }), {
          status: 403, headers: { 'content-type': 'application/json' },
        })
      }
      if (fetchCalls === 3) return new Response('auth fixture', { status: 401 })
      return sseResponse()
    },
  })

  await assert.rejects(consume(adapter), /停止重复刷新/)
  assert.equal(refreshCalls, 1)
  assert.equal(fetchCalls, 3)
})

test('queue-rotation 放行显式默认单凭据，拒绝裸池号凭据', async () => {
  const settings = settingsStore({ accounts: [], disabledModels: {} })
  const pool = new AccountPool(context(credentialStore(), settings.service))
  const make = credential => withQueueAccountRotation('trae', {
    accountPool: pool,
    resolveCredential: async () => credential,
  }, options => ({
    async *stream() { yield await options.resolveCredential('fixture') },
  }))
  const allowed = make(withDefaultCredentialContext(traeCredential('default')))
  const seen = []
  for await (const credential of allowed.stream({ model: 'fixture' })) seen.push(credential)
  assert.equal(seen[0].access_token, 'default')
  const denied = make(traeCredential('bare'))
  await assert.rejects(async () => {
    for await (const _ of denied.stream({ model: 'fixture' })) {}
  }, /缺少有效账号租约/)
})

test('Token 账本并发 A/B 流按流级账号上下文归属', async () => {
  resetLedgerAccountsForTests()
  resetTokenLedgerForTests()
  const gateA = deferred()
  const gateB = deferred()
  const reportedA = deferred()
  const reportedB = deferred()
  const streamFor = (accountId, model, gate, reported) => (async function* () {
    reportLedgerAccount('trae', accountId)
    reported.resolve()
    await gate.promise
    yield { type: 'usage', usage: { inputTokens: accountId === 'a' ? 1 : 2, outputTokens: 3 } }
  })()
  const run = (accountId, model, gate, reported) => recordThroughStream(
    () => streamFor(accountId, model, gate, reported),
    { channel: 'direct', provider: 'trae', model, startedAt: Date.now() },
  )
  const consumeLedger = async iterable => { for await (const _ of iterable) {} }

  const runningA = consumeLedger(run('a', 'model-a', gateA, reportedA))
  const runningB = consumeLedger(run('b', 'model-b', gateB, reportedB))
  await Promise.all([reportedA.promise, reportedB.promise])
  gateB.resolve()
  await runningB
  gateA.resolve()
  await runningA

  const entries = readTokenLedger().entries
  assert.equal(entries.find(row => row.model === 'model-a')?.accountId, 'a')
  assert.equal(entries.find(row => row.model === 'model-b')?.accountId, 'b')
})
