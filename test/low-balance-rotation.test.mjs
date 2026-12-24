/**
 * 低余额换号回归（用户要求 2026-12-13，全部离线）：
 * 先验实际首发，再单独验证额度在途变化时仍允许的未分类失败兜底。
 *
 * 覆盖：判据本身（阈值/新鲜度/未知余额）、自管渠道 HTTP 失败与千问办公流内
 * 未分类错误、账号池 queue-rotation 兜底分支。余额未知 / 读数过期 / 余额充足
 * 时保持既有行为（不额外换号）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createBalanceRouting, createLowBalanceCheck, balanceOf, LOW_BALANCE_THRESHOLD } from '../lib/low-balance.js'
import { createQuotaAccountOrder } from '../lib/quota-priority.js'
import { publicResult } from '../lib/web-host.js'
import { settingsResources } from '../lib/settings-providers.js'
import { codeartsSpec } from '../lib/managed-providers/codearts.js'
import { minimaxCodeSpec } from '../lib/managed-providers/minimax-code.js'
import { createQuotaCallAccounts } from '../lib/quota-call-account.js'
import { createManagedAdapter } from '../lib/managed-llm.js'
import { qwenworkSpec } from '../lib/managed-providers/qwenwork.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const kernel = path.join(root, 'test/kernel.mjs')
const bundled = await build({
  stdin: {
    contents: `
      export { AccountPool, FALLBACK_COOLDOWN_MS } from './vendor/channel-pack/src/account-pool.ts'
      export { withQueueAccountRotation } from './vendor/channel-pack/src/queue-rotation.ts'
      export { mountRaccoon } from './src/backend/providers/raccoon.ts'
      export { LlmError } from '@deepseek-ai/dsh-llm'
    `,
    resolveDir: root, sourcefile: 'low-balance-entry.ts', loader: 'ts',
  },
  alias: {
    '@deepseek-ai/cordis': kernel,
    '@deepseek-ai/dsh-credentials': kernel,
    '@deepseek-ai/dsh-llm': kernel,
    '@deepseek-ai/schemastery': kernel,
  },
  bundle: true, platform: 'node', format: 'esm', write: false,
})
const { AccountPool, FALLBACK_COOLDOWN_MS, withQueueAccountRotation, mountRaccoon, LlmError } =
  await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)

// ── 判据本身 ────────────────────────────────────────────────────────────────

test('低余额判据：阈值 50，只认新鲜快照；未知余额/过期/stale 都不是证据', () => {
  const now = 1_700_000_000_000
  const snapshots = new Map()
  const check = createLowBalanceCheck({ read: key => snapshots.get(key) ?? null, clock: () => now })
  const put = (key, accounts, at = now, stale = false) => snapshots.set(key, { value: { accounts: accounts.map(a => ({ updatedAt: now, ...a })) }, at, stale })

  // 自管渠道：balance 是数字。
  put('qwenwork/managed.snapshot', [{ id: 'a', balance: 49.9 }, { id: 'b', balance: 50 }, { id: 'c', balance: null }])
  assert.equal(check('qwenwork', 'a'), true)
  assert.equal(check('qwenwork', 'b'), false, '恰好 50 不算低余额')
  assert.equal(check('qwenwork', 'c'), false, '余额未知不是低余额证据')
  assert.equal(check('qwenwork', 'missing'), false)
  assert.equal(check('other', 'a'), false, '无快照不猜测')

  // 账号池渠道：balance 是 { total } 对象；credits.balances 优先。
  put('raccoon/credits.balances', [{ accountId: 'a', balance: { total: 12 } }])
  assert.equal(check('raccoon', 'a'), true)
  assert.equal(check('raccoon-pro', 'a'), true, '家族子面复用主卡片的账号余额快照')
  put('raccoon/credits.balances', [{ accountId: 'a', balance: { total: 300 } }])
  assert.equal(check('raccoon', 'a'), false)

  // stale / 过期 / 未来时间戳都不作为依据。
  put('qwenwork/managed.snapshot', [{ id: 'a', balance: 0 }], now, true)
  assert.equal(check('qwenwork', 'a'), false, 'stale 快照不采信')
  put('qwenwork/managed.snapshot', [{ id: 'a', balance: 0 }], now - 11 * 60_000)
  assert.equal(check('qwenwork', 'a'), false, '超过 10 分钟的读数不采信')
  put('qwenwork/managed.snapshot', [{ id: 'a', balance: 0 }], now + 60_000)
  assert.equal(check('qwenwork', 'a'), false, '未来时间戳不采信')

  assert.equal(LOW_BALANCE_THRESHOLD, 50)
  assert.equal(balanceOf({ accounts: [{ id: 'x', balance: 0 }] }, 'x'), 0)
  assert.equal(balanceOf({ accounts: [{ id: 'x', balance: -3 }] }, 'x'), null, '负数不是有效读数')
  // WorkBuddy 行没有统一余额标量：保持未知。
  assert.equal(balanceOf({ accounts: [{ id: 'x', windows: [{ balance: 1 }] }] }, 'x'), null)
})

test('失败合并后旧余额仅供展示；资源刷新不能使旧行变成换号或签到证据', () => {
  const resources = settingsResources(() => {}, publicResult)
  for (const [provider, method] of [['trae', 'credits.balances'], ['qwenwork', 'managed.snapshot']]) {
    const key = `${provider}/${method}`, resource = resources.get(key)
    const account = (id, balance, updatedAt, error) => method === 'credits.balances'
      ? { accountId: id, balance: balance === null ? null : { total: balance }, updatedAt, error }
      : { id, signedIn: true, balance, unit: '积分', updatedAt, error }
    const now = Date.now(), old = now - 7_200_000
    const previous = { at: old, value: resource.restore({ provider, accounts: [account('A', 12, old)] }) }
    const restored = resource.merge(previous.value, null)
    assert.equal(restored.value.accounts[0].updatedAt, old, '已知采样时间不能改为本次合并时刻')
    const merged = resource.merge(resource.restore({ provider, accounts: [account('A', null, null, 'upstream_error'), account('B', 80, now)] }), previous)
    const routing = createBalanceRouting({ read: k => k === key ? merged : null })
    assert.ok(merged.at >= now)
    assert.equal(balanceOf(merged.value, 'A'), 12)
    assert.equal(routing.lowBalanceAccount(provider, 'A'), false)
    assert.equal(routing.readBalance(provider, 'A'), null)
    assert.equal(routing.readBalance(provider, 'B'), 80)
    assert.deepEqual(routing.quotaAccountOrder(provider, ['A', 'B']), ['A', 'B'])
    for (const patch of [{ updatedAt: now, error: 'upstream_error' }, { updatedAt: old }, { updatedAt: null },
      { updatedAt: now + 1e5 }, { updatedAt: now, stale: true }, { updatedAt: now, enabled: false }, { updatedAt: now, signedIn: false }]) {
      merged.value.accounts[0] = { ...account('A', 12, now), ...patch }
      assert.equal(routing.lowBalanceAccount(provider, 'A'), false, JSON.stringify(patch))
    }
  }
})

test('首发排序：手动与粘滞均避低，稳定保留候选；单号及关闭不查余额', () => {
  let enabled = true, reads = 0, mode = 'manual'
  const now = Date.now(), ids = ['low', 'unknown', 'full', 'zero', 'enough']
  const snapshot = { at: now, value: { accounts: ids.map((id, i) => ({ id, balance: [49.99, null, 90, 0, 50][i], updatedAt: now })) } }
  const read = () => { reads++; return snapshot }
  const { quotaAccountOrder: order, lowBalanceAccount } = createBalanceRouting({
    read, enabled: () => enabled, order: createQuotaAccountOrder({ read, mode: () => mode, lastAccount: () => 'zero' }),
  })
  const rank = candidates => order('quwork', candidates, { modelId: 'm' })
  assert.deepEqual(rank(['low']), ['low'])
  assert.equal(reads, 0)
  assert.deepEqual(rank(ids), ['full', 'enough', 'unknown', 'low', 'zero'])
  assert.equal(reads, 1)
  assert.deepEqual(rank(['low', 'unknown']), ['unknown', 'low'])
  const other = snapshot.value.accounts[1]
  for (const error of ['auth_expired', 'credential_error', 'not_configured']) {
    other.error = error
    assert.deepEqual(rank(['low', 'unknown']), ['low', 'unknown'], error)
  }
  other.error = 'upstream_error'
  assert.deepEqual(rank(['low', 'unknown']), ['unknown', 'low'], '钱包暂不可读不等于凭据失效')
  delete other.error
  assert.deepEqual(rank(['low', 'zero']), ['low', 'zero'])
  assert.deepEqual(rank(['unknown', 'full']), ['unknown', 'full'])
  mode = 'sticky'
  assert.deepEqual(rank(ids), ['full', 'enough', 'unknown', 'zero', 'low'])
  enabled = false
  const before = reads
  assert.deepEqual(rank(ids), ['zero', 'low', 'unknown', 'full', 'enough'])
  assert.equal(lowBalanceAccount('quwork', 'zero'), false)
  assert.equal(reads, before)
})

test('按真实模型窗口预选：免费和教育不看普通积分；套餐 1% 不是 1 积分，仅适用窗口明确见底才避让', () => {
  const now = Date.now(), ids = ['A', 'B']
  const accounts = ids.map((id, i) => ({ id, signedIn: true, updatedAt: now, balance: i ? 90 : 1,
    windows: [{ name: '免费日额度', unit: 'Tokens', balance: i ? 0 : 20 }] }))
  const { quotaAccountOrder } = createBalanceRouting({ read: () => ({ at: now, value: { accounts } }) })
  const rank = (spec, model) => quotaAccountOrder(spec.id, ids, { model, balanceForModel: spec.balanceForModel, quotaStateForModel: spec.quotaStateForModel })
  assert.deepEqual(rank(codeartsSpec, { free: false }), ['B', 'A'])
  assert.deepEqual(rank(codeartsSpec, { free: true, meta: { maasType: 'education' } }), ids)
  assert.deepEqual(rank(codeartsSpec, { free: true, meta: { maasType: 'benefit' } }), ids)
  accounts[0].windows[0].balance = 0; accounts[1].windows[0].balance = 23
  assert.deepEqual(rank(codeartsSpec, { free: true, meta: { maasType: 'benefit' } }), ['B', 'A'])
  for (const [i, account] of accounts.entries()) {
    account.plan = 'M Plan Build'
    account.windows = [{ name: '5 小时额度', unit: '%', balance: i ? 12 : 0 }, { name: '每周额度', unit: '%', balance: i ? 90 : 1 }]
  }
  assert.deepEqual(rank(minimaxCodeSpec, { id: 'MiniMax-M4' }), ids)
  assert.deepEqual(rank(minimaxCodeSpec, { id: 'MiniMax-M3.1-Flash' }), ['B', 'A'])
  accounts[0].windows[0].resetsAt = new Date(now - 1).toISOString()
  assert.deepEqual(rank(minimaxCodeSpec, { id: 'MiniMax-M3.1-Flash' }), ids)
})

// ── 自管渠道：HTTP 未识别失败 ───────────────────────────────────────────────

const peers = () => {
  let capturedFetch = null
  return {
    getFetch: () => capturedFetch,
    assemblePiAiAdapter: ({ api }) => ({ providerIds: ['fixture'], adapter: { api } }),
    openAICompletionsApi: () => ({
      stream: (_m, _c, opts) => { capturedFetch = opts.fetch; return [] },
      streamSimple: (_m, _c, opts) => { capturedFetch = opts.fetch; return [] },
    }),
    anthropicMessagesApi: () => ({}),
    openAIResponsesApi: null,
  }
}

test('自管渠道：余额 < 50 时首次 400 即冷却换号；余额充足仍走 5 次兜底', async () => {
  const rows = [{ id: 'm1', name: 'M1', enabled: true, contextWindow: 8000, maxOutputLength: 1000 }]
  const spec = { id: 'fixture-lb', title: '低余额夹具', protocol: 'openai-completions' }
  const make = lowBalance => {
    const sends = []
    const marked = []
    const counts = new Map()
    const transports = ['a', 'b'].map(id => ({
      accountId: id,
      markRateLimited(ms, scope) { marked.push([id, ms, scope]) },
      noteFailure() {
        const n = (counts.get(id) ?? 0) + 1
        if (n < 5) { counts.set(id, n); return false }
        counts.delete(id); return true
      },
      noteSuccess() { counts.delete(id) },
      async fetch() {
        sends.push(id)
        return id === 'a'
          ? new Response('{"error":{"message":"fixture 未识别拒单"}}', { status: 400, headers: { 'content-type': 'application/json' } })
          : new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    }))
    return { sends, marked, transports }
  }
  const run = async (fixture, lowBalanceAccount) => {
    const p = peers()
    const built = await createManagedAdapter({
      spec, rows, providerId: spec.id, lowBalanceAccount,
      selectTransport: async (_m, _r, exclude) => {
        const pick = fixture.transports.find(t => !exclude?.has(t.accountId))
        if (!pick) throw new Error('exhausted')
        return pick
      },
    }, p)
    built.adapter.api.stream({ id: 'm1', api: 'openai-completions' }, {}, {})
    return p.getFetch()('https://fixture.invalid/v1/chat/completions', {
      method: 'POST', body: JSON.stringify({ model: 'm1', messages: [] }),
    })
  }

  // 余额 12：首次失败立即换号，A 记 5 分钟账号级冷却。
  const low = make()
  const res = await run(low, (provider, accountId) => provider === 'fixture-lb' && accountId === 'a')
  assert.equal(res.status, 200)
  assert.deepEqual(low.sends, ['a', 'b'])
  assert.deepEqual(low.marked, [['a', 5 * 60_000, 'account']])

  // 判据缺席（余额未知）：保持既有行为，首次失败原样返回。
  const unknown = make()
  const kept = await run(unknown, undefined)
  assert.equal(kept.status, 400)
  assert.deepEqual(unknown.sends, ['a'])
  assert.deepEqual(unknown.marked, [])
})

// ── 千问办公：流内未分类错误 + 低余额 ───────────────────────────────────────

const chunk = (delta, finish_reason = null) => JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason }] })
const envelope = body => JSON.stringify({ statusCodeValue: 200, body })
const sse = body => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
const CREDENTIAL = Object.freeze({
  deviceToken: 'device-token', refreshToken: 'refresh-token', uid: 'uid-1', name: '测试用户',
  machineId: '11111111-2222-3333-4444-555555555555',
})

test('千问办公：流式请求错误 + 余额 < 50 → 立即换号重试；余额充足保持原错误', async () => {
  const rows = [{ id: 'flash', name: '标准', enabled: true, contextWindow: 200_000, maxOutputLength: 8192, efforts: [] }]
  // A：非额度、非政策的流内拒绝（宿主侧的「流式传输错误」形态）。
  const refusalSse = () => sse(
    `data: ${envelope(chunk({ role: 'assistant' }))}\n\n`
    + `data: ${envelope(chunk({}))}\n\n`
    + `data: ${envelope(JSON.stringify({ code: '999', message: 'internal' }))}\n\n`,
  )
  const okSse = () => sse(
    `data: ${envelope(chunk({ content: '来自B' }))}\n\n`
    + `data: ${envelope(chunk({}, 'stop'))}\n\n`
    + 'data: [DONE]\n\n',
  )
  const makeTransport = async (id, factory, marked) => {
    const handle = {
      entry: { id },
      fetch: async () => factory(),
      getCredential: async () => CREDENTIAL,
      saveCredential: async () => true,
    }
    const base = await qwenworkSpec.createTransport(handle)
    return {
      accountId: id,
      markRateLimited(ms, scope) { marked.push([id, ms, scope]) },
      noteSuccess() {},
      fetch: base.fetch,
    }
  }
  const run = async lowBalanceAccount => {
    const marked = []
    const triedOrder = []
    const trA = await makeTransport('acc-A', () => { triedOrder.push('A'); return refusalSse() }, marked)
    const trB = await makeTransport('acc-B', () => { triedOrder.push('B'); return okSse() }, marked)
    const p = peers()
    const built = await createManagedAdapter({
      spec: qwenworkSpec, rows, lowBalanceAccount,
      selectTransport: async (_m, _r, exclude) => {
        const pick = [trA, trB].find(t => !exclude?.has(t.accountId))
        if (!pick) throw new Error('exhausted')
        return pick
      },
    }, p)
    built.adapter.api.stream({ id: 'flash', api: 'openai-completions' }, {}, {})
    const res = await p.getFetch()('https://gateway.qwenwork.cn/v1/chat/completions', {
      method: 'POST', body: JSON.stringify({ model: 'flash', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    })
    return { text: await res.text(), marked, triedOrder }
  }

  const low = await run((provider, accountId) => provider === 'qwenwork' && accountId === 'acc-A')
  assert.match(low.text, /来自B/)
  assert.doesNotMatch(low.text, /流式请求错误/)
  assert.deepEqual(low.triedOrder, ['A', 'B'])
  assert.deepEqual(low.marked, [['acc-A', 5 * 60_000, 'account']])

  const rich = await run(() => false)
  assert.match(rich.text, /流式请求错误/)
  assert.deepEqual(rich.triedOrder, ['A'])
  assert.deepEqual(rich.marked, [])
})

// ── 账号池：queue-rotation 兜底分支 ─────────────────────────────────────────

function authContext(values = new Map()) {
  return {
    provide() {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    credentials: {
      resolve: async ref => values.get(ref),
      set: async (ref, value) => { values.set(ref, { value }) },
      unset: async ref => { values.delete(ref) },
      describe: async () => ({ configured: false }),
    },
  }
}

function fixturePool(order) {
  let state
  const values = new Map()
  const scope = { get: () => state, replace: async next => { state = structuredClone(next) } }
  const ctx = authContext(values)
  ctx.get = name => name === 'settings' ? { register: () => scope } : undefined
  return { ctx, pool: new AccountPool(ctx, order), values }
}

test('queue-rotation：余额 < 50 时首次未识别失败即冷却换号，不等 5 次', async () => {
  const cred = JSON.stringify({ access_token: 'a', refresh_token: 'r' })
  const { ctx: ctx2, pool: pool2 } = fixturePool()
  await pool2.addAccount({ id: 'acct-a', credentialRef: 'REF_A', nickname: 'a', provider: 'raccoon', enabled: true, createdAt: 1 })
  await pool2.addAccount({ id: 'acct-b', credentialRef: 'REF_B', nickname: 'b', provider: 'raccoon', enabled: true, createdAt: 2 })
  await ctx2.credentials.set('REF_A', cred)
  await ctx2.credentials.set('REF_B', cred)
  const seen = []
  const adapter = withQueueAccountRotation('raccoon', {
    accountPool: pool2,
    lowBalanceAccount: (provider, accountId) => provider === 'raccoon' && accountId === 'acct-a',
    resolveCredential: async () => (await pool2.getAvailableAccount('raccoon', 'm1')).credential,
    currentAccountId: () => seen.at(-1),
  }, options => ({
    async *stream() {
      const credential = await options.resolveCredential('m1')
      const id = options.currentAccountId()
      seen.push(id)
      if (id === 'acct-a') throw new LlmError('fixture 未识别失败', 'SERVER')
      yield `ok:${credential.access_token}`
    },
  }))
  const out = []
  for await (const value of adapter.stream({ model: 'm1' })) out.push(value)
  assert.deepEqual(seen, ['acct-a', 'acct-b'], '低余额首次失败即换号')
  assert.deepEqual(out, ['ok:a'])
  // A 已按兜底窗口冷却：下一笔独立请求直接选 B。
  assert.equal((await pool2.getAvailableAccount('raccoon', 'm1')).entry.id, 'acct-b')
  const limited = pool2.listAccountsByProvider('raccoon').find(a => a.id === 'acct-a')
  assert.ok((limited.modelRateLimits?.m1 ?? 0) > Date.now(), 'A 写入冷却标记')
  assert.ok((limited.modelRateLimits?.m1 ?? 0) <= Date.now() + FALLBACK_COOLDOWN_MS + 1000)
})

// 真实装配的家族双面 + 单池 + 统一目录 + 排队包装；只替换上游与宿主服务。
// 池内故意交错套餐，直接按真池顺序换号会挑到不符合策略的另一侧。
async function raccoonFixture({ low = [], unified = false, preselect = false, overlap = false, rate } = {}) {
  const snapshot = { at: Date.now(), value: { accounts: [] } }
  const routing = createBalanceRouting({ read: key => key === 'raccoon/credits.balances' ? snapshot : null, enabled: () => fixture.enabled })
  const { ctx, pool, values } = fixturePool(preselect ? routing.quotaAccountOrder : undefined)
  ctx.llm = { registerAdapter() {} }
  const calls = createQuotaCallAccounts(new Set(['raccoon', 'raccoon-pro']))
  const accounts = ['pro-a', 'free-a', 'pro-b', 'free-b']
  for (const [index, id] of accounts.entries()) {
    const credentialRef = `REF_${index}`
    await ctx.credentials.set(credentialRef, JSON.stringify({ access_token: id }))
    await pool.addAccount({ id, credentialRef, nickname: id, provider: 'raccoon', enabled: true,
      plan: id.startsWith('pro-') ? 'pro' : 'free', createdAt: index + 1 })
    snapshot.value.accounts.push({ accountId: id, updatedAt: snapshot.at, balance: { total: low.includes(id) ? 12 : 500 } })
  }
  const seen = []
  const fixture = { pool, calls, seen, unified, snapshot, values, enabled: true, reject: () => new Response('', { status: 503 }) }
  const original = globalThis.fetch
  // 适配器在构造时捕获 fetch；目录另用两侧不同的远端结果，绝不访问真实上游。
  globalThis.fetch = async (_url, init) => {
    const id = init.headers.Authorization.slice('Bearer '.length)
    seen.push([id, JSON.parse(init.body).model])
    if (id.endsWith('-a')) {
      const failure = await fixture.reject()
      if (failure) return failure
    }
    return sse(`data: ${chunk({ content: 'ok' })}\n\ndata: [DONE]\n\n`)
  }
  let mounted
  try {
    mounted = mountRaccoon({ ctx, pool, catalogFile: () => undefined, noteQuotaAccount: calls.note,
      lowBalanceAccount: routing.lowBalanceAccount, hasSufficientBalance: preselect ? routing.hasSufficientBalance : undefined,
    }, () => fixture.unified)
  } finally { globalThis.fetch = original }
  mounted.auth.fetchModelsWithCredential = async () => [{ id: 'sn-free', name: 'Free', effectiveMultiplier: rate }]
  mounted.subscriptionAuth.fetchModelsWithCredential = async () => [{ id: 'sn-paid-p', name: 'Paid' }, ...(overlap ? [{ id: 'sn-free-p', name: 'Also paid' }] : [])]
  fixture.run = async (provider, model) => {
    const input = { sessionId: 'test', provider, model, messages: [] }
    const call = await mounted.adapters[provider].prepareCall(provider, model)
    return Array.fromAsync(calls.track(input, () => call.stream(input)))
  }
  return fixture
}

test('真实首发只送合格备号：没有低号试错、不写冷却；切换开关即时生效', async () => {
  const f = await raccoonFixture({ low: ['free-a', 'pro-a'], preselect: true })
  await f.run('raccoon', 'sn-free')
  await f.run('raccoon-pro', 'sn-paid-p')
  assert.deepEqual(f.seen, [['free-b', 'sn-free'], ['pro-b', 'sn-paid-p']])
  assert.equal(f.pool.findAccount('free-a').modelRateLimits, undefined)
  assert.equal(f.calls.lastFor('raccoon', 'sn-free'), 'free-b')
  f.enabled = false
  // 低余额层关闭后 5xx 仍立即冷却当前账号并换到备号。
  await f.run('raccoon', 'sn-free')
  assert.equal(f.seen.at(-1)[0], 'free-b')
  // 新请求：高余额备号凭据已过期且不可续，首发回到仍可用的原号。
  const g = await raccoonFixture({ preselect: true })
  g.reject = () => null
  g.values.set('REF_3', { value: JSON.stringify({ access_token: 'free-b', expires_at: '1' }) })
  await g.run('raccoon', 'sn-free')
  assert.equal(g.seen.at(-1)[0], 'free-a', '高余额备号已过期且不可续，首发回到仍可用的原号')
})


test('仅统一目录中两面都可用且订阅号余额确实充足时才提前跨面，按真实出站键检查冷却', async () => {
  const f = await raccoonFixture({ low: ['free-a', 'free-b'], preselect: true, unified: true, overlap: true })
  f.reject = () => null
  await f.pool.updateModelRateLimit('pro-a', 'sn-free-p', Date.now() + 60_000)
  await f.run('raccoon', 'sn-free')
  assert.deepEqual(f.seen, [['pro-b', 'sn-free-p']])
  f.snapshot.value.accounts.find(a => a.accountId === 'pro-b').balance = null
  await f.run('raccoon', 'sn-free')
  assert.deepEqual(f.seen.at(-1), ['free-a', 'sn-free'])
})

test('统一模式下体验侧明确零倍率：不因积分少绕到订阅号，5xx 也不立即跨面换号', async () => {
  const f = await raccoonFixture({ low: ['free-a'], preselect: true, unified: true, overlap: true, rate: 0 })
  await assert.rejects(f.run('raccoon', 'sn-free'), { code: 'SERVER' })
  assert.deepEqual(f.seen, [['free-a', 'sn-free']])
  assert.equal(f.pool.findAccount('free-a').modelRateLimits, undefined)
})


test('独立订阅面：低余额首次失败按主卡片快照换到下一个订阅号', async () => {
  const { run, seen, pool, calls } = await raccoonFixture({ low: ['pro-a'] })
  await run('raccoon-pro', 'sn-paid-p')
  assert.deepEqual(seen, [['pro-a', 'sn-paid-p'], ['pro-b', 'sn-paid-p']])
  assert.ok(pool.findAccount('pro-a').modelRateLimits['sn-paid-p'] > Date.now())
  assert.equal(calls.lastFor('raccoon-pro', 'sn-paid-p'), 'pro-b')
})

test('独立订阅面：余额充足，5xx 首次冷却换号并切到下一个订阅号', async () => {
  const { run, seen, pool } = await raccoonFixture()
  await run('raccoon-pro', 'sn-paid-p')
  assert.deepEqual(seen.map(([id]) => id), ['pro-a', 'pro-b'])
  assert.ok(pool.findAccount('pro-a').modelRateLimits['sn-paid-p'] > Date.now())
})


test('独立免费面：低余额跳过排在前面的订阅号，不把免费备号排除后误报 QUEUE', async () => {
  const { run, seen } = await raccoonFixture({ low: ['free-a'] })
  await run('raccoon', 'sn-free')
  assert.deepEqual(seen, [['free-a', 'sn-free'], ['free-b', 'sn-free']])
})

test('统一模式：订阅独有模型低余额只换订阅号，限流写入、重试复核都按出站 ID', async () => {
  const { run, seen, pool, calls } = await raccoonFixture({ unified: true, low: ['pro-a'] })
  await pool.updateModelRateLimit('pro-b', 'sn-paid', Date.now() + 60_000) // 历史错误键不能挡住实际型号
  await run('raccoon', 'sn-paid')
  assert.deepEqual(seen, [['pro-a', 'sn-paid-p'], ['pro-b', 'sn-paid-p']])
  assert.ok(pool.findAccount('pro-a').modelRateLimits['sn-paid-p'] > Date.now())
  assert.equal(pool.findAccount('pro-a').modelRateLimits['sn-paid'], undefined)
  assert.equal(calls.lastFor('raccoon', 'sn-paid'), 'pro-b')
  assert.equal(calls.lastFor('raccoon', 'sn-paid-p'), null)
})

test('统一模式：另有免费号、订阅备号实际型号受限，第五次失败也不冷却唯一可用号', async () => {
  const { run, seen, pool } = await raccoonFixture({ unified: true })
  await pool.updateModelRateLimit('pro-b', 'sn-paid-p', Date.now() + 60_000)
  for (let i = 0; i < 5; i++) await assert.rejects(run('raccoon', 'sn-paid'), { code: 'SERVER' })
  assert.equal(pool.findAccount('pro-a').modelRateLimits, undefined)
  assert.deepEqual(seen.map(([id]) => id), Array(5).fill('pro-a'))
})

test('统一模式：5xx 冷却与换号按实际出站 ID（含 -p）记录', async () => {
  const f = await raccoonFixture({ unified: true })
  await f.run('raccoon', 'sn-paid')
  assert.deepEqual(f.seen, [['pro-a', 'sn-paid-p'], ['pro-b', 'sn-paid-p']])
  assert.ok(f.pool.findAccount('pro-a').modelRateLimits['sn-paid-p'] > Date.now())
  assert.equal(f.pool.findAccount('pro-a').modelRateLimits['sn-paid'], undefined)
})


test('Raccoon 风控与权限拒绝不换号；普通 429 与额度耗尽冷却换号', async () => {
  for (const [status, code, expected] of [[429, 200109, 'PERMISSION_DENIED'], [403, 403, 'PERMISSION_DENIED']]) {
    const f = await raccoonFixture({ low: ['free-a'] })
    f.reject = () => Response.json({ error: { code } }, { status })
    await assert.rejects(f.run('raccoon', 'sn-free'), { code: expected })
    assert.deepEqual(f.seen, [['free-a', 'sn-free']])
    assert.equal(f.pool.findAccount('free-a').modelRateLimits, undefined)
  }
  for (const [status, code] of [[429, 429], [402, 402]]) {
    const f = await raccoonFixture({ low: ['free-a'] })
    f.reject = () => Response.json({ error: { code } }, { status })
    await f.run('raccoon', 'sn-free')
    assert.deepEqual(f.seen, [['free-a', 'sn-free'], ['free-b', 'sn-free']])
    assert.ok(f.pool.findAccount('free-a').modelRateLimits['sn-free'] > Date.now())
  }
})


test('Raccoon 低余额排队只能续原租约，原号不可用时停止，不换到备号', async () => {
  const f = await raccoonFixture({ low: ['free-a'] })
  f.reject = async () => {
    await f.pool.updateAccount('free-a', { enabled: false })
    return Response.json({ isQueued: true, retryAfterMs: 1 }, { status: 503 })
  }
  await assert.rejects(f.run('raccoon', 'sn-free'), { code: 'QUEUE' })
  assert.deepEqual(f.seen, [['free-a', 'sn-free']])
  assert.equal(f.pool.findAccount('free-a').modelRateLimits, undefined)
})

test('Raccoon 低余额不得重放有输出证据的拒单，即使尚未向宿主交付首块', async () => {
  const f = await raccoonFixture({ low: ['pro-a'] })
  f.reject = () => Response.json({ usage: { completion_tokens: 1 }, error: { code: 'unknown' } }, { status: 503 })
  await assert.rejects(f.run('raccoon-pro', 'sn-paid-p'), { code: 'SERVER' })
  assert.deepEqual(f.seen, [['pro-a', 'sn-paid-p']])
  assert.equal(f.pool.findAccount('pro-a').modelRateLimits, undefined)
})

test('窗口型额度参与失败兜底：适用窗口耗尽即低，ready 不按总积分误判', () => {
  const now = Date.now()
  const codeartsAccounts = [
    { id: 'A', signedIn: true, updatedAt: now, balance: 1, windows: [{ name: '免费日额度', unit: 'Tokens', balance: 0 }] },
    { id: 'B', signedIn: true, updatedAt: now, balance: 90, windows: [{ name: '免费日额度', unit: 'Tokens', balance: 23 }] },
  ]
  const codearts = createBalanceRouting({ read: () => ({ at: now, value: { accounts: codeartsAccounts } }) })
  const lowCodeArts = id => codearts.lowBalanceAccount('codearts', id, {
    model: { free: true, meta: { maasType: 'benefit' } },
    balanceForModel: codeartsSpec.balanceForModel, quotaStateForModel: codeartsSpec.quotaStateForModel,
  })
  assert.equal(lowCodeArts('A'), true, '免费日 Token 窗口为 0 即低')
  assert.equal(lowCodeArts('B'), false, '窗口仍有余量时不按普通积分误判')

  const minimaxAccounts = [
    { id: 'M1', signedIn: true, updatedAt: now, plan: 'M Plan Build', balance: null,
      windows: [{ name: '5 小时额度', unit: '%', balance: 0 }, { name: '每周额度', unit: '%', balance: 90 }] },
    { id: 'M2', signedIn: true, updatedAt: now, plan: 'M Plan Build', balance: null,
      windows: [{ name: '5 小时额度', unit: '%', balance: 30 }, { name: '每周额度', unit: '%', balance: 90 }] },
  ]
  const minimax = createBalanceRouting({ read: () => ({ at: now, value: { accounts: minimaxAccounts } }) })
  const lowMiniMax = (id, model) => minimax.lowBalanceAccount('minimax-code', id, {
    model, balanceForModel: minimaxCodeSpec.balanceForModel, quotaStateForModel: minimaxCodeSpec.quotaStateForModel,
  })
  assert.equal(lowMiniMax('M1', { id: 'MiniMax-M3.1-Flash' }), true, '适用套餐窗口为 0 即低')
  assert.equal(lowMiniMax('M2', { id: 'MiniMax-M3.1-Flash' }), false, '窗口 ready 时总积分未知不判低')
})
