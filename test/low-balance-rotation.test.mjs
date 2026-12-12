/**
 * 低余额换号回归（用户要求 2026-12-13，全部离线）：
 * 推理出错时，若该账号**已知余额 < 50**（宿主已采集快照），默认立即冷却该账号
 * 并切换下一个账号重试，不再等「连续 5 次未识别失败」的兜底阈值。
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
import { createLowBalanceCheck, balanceOf, LOW_BALANCE_THRESHOLD } from '../lib/low-balance.js'
import { createManagedAdapter } from '../lib/managed-llm.js'
import { qwenworkSpec } from '../lib/managed-providers/qwenwork.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const kernel = path.join(root, 'test/kernel.mjs')
const bundled = await build({
  stdin: {
    contents: `
      export { AccountPool, FALLBACK_COOLDOWN_MS } from './vendor/channel-pack/src/account-pool.ts'
      export { withQueueAccountRotation } from './vendor/channel-pack/src/queue-rotation.ts'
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
const { AccountPool, FALLBACK_COOLDOWN_MS, withQueueAccountRotation, LlmError } =
  await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)

// ── 判据本身 ────────────────────────────────────────────────────────────────

test('低余额判据：阈值 50，只认新鲜快照；未知余额/过期/stale 都不是证据', () => {
  const now = 1_700_000_000_000
  const snapshots = new Map()
  const check = createLowBalanceCheck({ read: key => snapshots.get(key) ?? null, clock: () => now })
  const put = (key, accounts, at = now, stale = false) => snapshots.set(key, { value: { accounts }, at, stale })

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
  const refusalSse = () => sse(`data: ${envelope(JSON.stringify({ code: '999', message: 'internal' }))}\n\n`)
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

function fixturePool() {
  let state
  const values = new Map()
  const scope = { get: () => state, replace: async next => { state = structuredClone(next) } }
  const ctx = authContext(values)
  ctx.get = name => name === 'settings' ? { register: () => scope } : undefined
  return { ctx, pool: new AccountPool(ctx), values }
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