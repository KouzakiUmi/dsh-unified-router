/**
 * 选号兜底机制回归（全部离线，不请求真实上游）。
 *
 * 用户报障：「额度用尽没有切换账号，发生很多次」。根因是上游拒单文案未被
 * 限流/额度分类识别时，既不写冷却标记也不换号，重试反复撞同一个坏号。
 * 兜底：账号×模型连续 **未识别** 失败到第 5 次冷却。通用无作用域渠道可重发，
 * 显式作用域渠道只影响下一笔独立请求（Loomy 的真实传输见其限流专项）。
 *
 * 覆盖：AccountPool 计数/冷却/单号保护/成功清零（池层，raccoon/trae/qoder 共用），
 * 以及 managed-llm 的非 429 失败换号集成（自管渠道）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createManagedAdapter } from '../lib/managed-llm.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const kernel = path.join(root, 'test/kernel.mjs')
const bundled = await build({
  stdin: {
    contents: `
      export { AccountPool, FALLBACK_FAILURE_THRESHOLD, FALLBACK_COOLDOWN_MS, FALLBACK_EXCLUDED_CODES }
        from './vendor/channel-pack/src/account-pool.ts'
      export { QoderAdapter } from './vendor/channel-pack/src/qoder-adapter.ts'
    `,
    resolveDir: root, sourcefile: 'quota-fallback-entry.ts', loader: 'ts',
  },
  alias: {
    '@deepseek-ai/cordis': kernel,
    '@deepseek-ai/dsh-credentials': kernel,
    '@deepseek-ai/dsh-llm': kernel,
    '@deepseek-ai/schemastery': kernel,
  },
  bundle: true, platform: 'node', format: 'esm', write: false,
})
const { AccountPool, QoderAdapter, FALLBACK_FAILURE_THRESHOLD, FALLBACK_COOLDOWN_MS, FALLBACK_EXCLUDED_CODES } =
  await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)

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

const cred = () => JSON.stringify({ access_token: 'a', refresh_token: 'r' })
const entry = (id, ref, createdAt) => ({ id, credentialRef: ref, nickname: id, provider: 'raccoon', enabled: true, createdAt })

async function twoAccounts() {
  const { ctx, pool } = fixturePool()
  await pool.addAccount(entry('acct-a', 'REF_A', 1))
  await pool.addAccount(entry('acct-b', 'REF_B', 2))
  await ctx.credentials.set('REF_A', cred())
  await ctx.credentials.set('REF_B', cred())
  return { ctx, pool }
}

async function qoderFixture(low = false) {
  const { ctx, pool } = fixturePool()
  const provider = 'qodercn', model = 'fixture', sends = []
  for (const id of ['A', 'B']) {
    await ctx.credentials.set(`REF_${id}`, JSON.stringify({ uid: id, access_token: 'fixture' }))
    await pool.addAccount({ ...entry(id, `REF_${id}`, id === 'A' ? 1 : 2), provider })
  }
  let status
  const adapter = new QoderAdapter({ product: { id: provider, fallbackModels: [], clientMetadata: {} }, accountPool: pool,
    resolveCredential: async () => (await pool.getAvailableAccount(provider, model)).credential,
    refreshAccount: async id => pool.resolveCredentialForAccount(id), lowBalanceAccount: (_provider, id) => low && id === 'A',
    createEncryptedInfer: async ({ user }) => ({ prepareInfer: () => ({ url: 'https://fixture.invalid', headers: {}, body: user.uid }), dispose() {} }),
    fetchImpl: async (_url, init) => {
      sends.push(init.body)
      if (init.body === 'A' && status !== 200) return new Response('', { status })
      return new Response('data: {"body":{"choices":[{"delta":{"content":"ok"}}]}}\n\ndata: {"body":"[DONE]"}\n\n')
    },
  })
  return { pool, sends, run(code) { status = code; return Array.fromAsync(adapter.stream({ model, messages: [] })) } }
}

test('Qoder 真池：四次失败后成功清零，再连续五次才切换，备号成功也按实际账号结算', async () => {
  const { pool, sends, run } = await qoderFixture()
  const successes = [], success = pool.noteInferenceSuccess.bind(pool)
  pool.noteInferenceSuccess = (...args) => { successes.push(args); success(...args) }
  for (let i = 0; i < 4; i++) await assert.rejects(run(500), { code: 'SERVER' })
  await run(200)
  for (let i = 0; i < 4; i++) await assert.rejects(run(500), { code: 'SERVER' })
  assert.equal(pool.findAccount('A').modelRateLimits, undefined)
  await run(500)
  assert.deepEqual(sends, [...Array(10).fill('A'), 'B'])
  assert.deepEqual(successes, [['A', 'fixture'], ['B', 'fixture']])
  assert.ok(pool.findAccount('A').modelRateLimits.fixture > Date.now())
})

test('Qoder 真池：低余额立即切换未分类错误，认证失败只续本账号', async () => {
  for (const code of [401, 403, 500]) {
    const { pool, sends, run } = await qoderFixture(true)
    if (code === 500) await run(code)
    else await assert.rejects(run(code), { code: 'AUTH' })
    assert.deepEqual(sends, ['A', code === 500 ? 'B' : 'A'])
    assert.equal((pool.findAccount('A').modelRateLimits?.fixture ?? 0) > Date.now(), code === 500)
  }
})

test('兜底：未识别失败连续到第 5 次冷却该号并强制换号', async () => {
  const { pool } = await twoAccounts()
  assert.equal(FALLBACK_FAILURE_THRESHOLD, 5)
  // 阈值前：不冷却，选号仍按手动顺序取 A。
  for (let i = 0; i < FALLBACK_FAILURE_THRESHOLD - 1; i++) {
    assert.equal(await pool.noteInferenceFailure('raccoon', 'acct-a', 'm1'), false)
  }
  assert.equal((await pool.getAvailableAccount('raccoon', 'm1')).entry.id, 'acct-a')
  // 第 5 次：触发兜底冷却，选号跳过 A 取 B。
  assert.equal(await pool.noteInferenceFailure('raccoon', 'acct-a', 'm1'), true)
  assert.equal((await pool.getAvailableAccount('raccoon', 'm1')).entry.id, 'acct-b')
  const mark = pool.findAccount('acct-a').modelRateLimits.m1
  assert.ok(mark > Date.now() && mark <= Date.now() + FALLBACK_COOLDOWN_MS)
  // 冷却只作用于该模型，A 的其它模型仍可用。
  assert.equal((await pool.getAvailableAccount('raccoon', 'm2')).entry.id, 'acct-a')
})

test('兜底：单账号池不冷却（避免「无号可用」比重试更糟）', async () => {
  const { ctx, pool } = fixturePool()
  await pool.addAccount(entry('acct-a', 'REF_A', 1))
  await ctx.credentials.set('REF_A', cred())
  for (let i = 0; i < FALLBACK_FAILURE_THRESHOLD + 3; i++) {
    assert.equal(await pool.noteInferenceFailure('raccoon', 'acct-a', 'm1'), false)
  }
  assert.equal(pool.findAccount('acct-a').modelRateLimits, undefined)
  assert.ok(await pool.getAvailableAccount('raccoon', 'm1'))
})

test('兜底：成功清零连续计数，需重新累计到阈值才触发', async () => {
  const { pool } = await twoAccounts()
  for (let i = 0; i < FALLBACK_FAILURE_THRESHOLD - 1; i++) await pool.noteInferenceFailure('raccoon', 'acct-a', 'm1')
  pool.noteInferenceSuccess('acct-a', 'm1')
  for (let i = 0; i < FALLBACK_FAILURE_THRESHOLD - 1; i++) {
    assert.equal(await pool.noteInferenceFailure('raccoon', 'acct-a', 'm1'), false)
  }
  assert.equal((await pool.getAvailableAccount('raccoon', 'm1')).entry.id, 'acct-a')
  assert.equal(await pool.noteInferenceFailure('raccoon', 'acct-a', 'm1'), true)
})

test('兜底：停用账号不算「其它可用账号」，仍触发单号保护', async () => {
  const { ctx, pool } = fixturePool()
  await pool.addAccount(entry('acct-a', 'REF_A', 1))
  await pool.addAccount({ ...entry('acct-b', 'REF_B', 2), enabled: false })
  await ctx.credentials.set('REF_A', cred())
  for (let i = 0; i < FALLBACK_FAILURE_THRESHOLD + 1; i++) {
    assert.equal(await pool.noteInferenceFailure('raccoon', 'acct-a', 'm1'), false)
  }
  assert.equal(pool.findAccount('acct-a').modelRateLimits, undefined)
})

test('兜底排除码：专属路径错误不参与计数，未识别码参与', () => {
  for (const code of ['RATE_LIMIT', 'QUOTA_EXCEEDED', 'AUTH', 'PERMISSION_DENIED', 'MISSING_CREDENTIAL', 'QUEUE', 'UNSUPPORTED_CONTENT']) {
    assert.ok(FALLBACK_EXCLUDED_CODES.has(code), `${code} 应被排除`)
  }
  for (const code of ['SERVER', 'TRANSPORT', 'CLIENT', 'UNKNOWN']) {
    assert.equal(FALLBACK_EXCLUDED_CODES.has(code), false, `${code} 应参与兜底`)
  }
})

// ── 自管渠道：managed-llm 非 429 失败换号集成 ──────────────────────────────────
// selectTransport 替身模拟 managed-channel 的冷却/计数行为，验证 fetch 循环在
// 未识别失败（400/502 等）到阈值时强制换号，而不是把坏号一直留在队首。
test('未声明作用域的自管渠道保留通用兜底：非 429 失败连续到第 5 次强制换号', async () => {
  const counts = new Map()
  const cooled = new Set()
  const sends = []
  const makeTransport = (accountId, status) => ({
    accountId,
    markRateLimited() {},
    noteFailure() {
      const n = (counts.get(accountId) ?? 0) + 1
      if (n < 5) { counts.set(accountId, n); return false }
      counts.delete(accountId); cooled.add(accountId); return true
    },
    noteSuccess() { counts.delete(accountId) },
    async fetch() {
      sends.push(accountId)
      return status === 200
        ? new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
        : new Response(JSON.stringify({ error: { message: 'fixture 未识别拒单' } }), { status, headers: { 'content-type': 'application/json' } })
    },
  })
  const transports = { a: makeTransport('a', 400), b: makeTransport('b', 200) }
  const selectTransport = async (_modelId, _request, exclude) => {
    for (const id of ['a', 'b']) {
      if (exclude.has(id) || cooled.has(id)) continue
      return transports[id]
    }
    throw new Error('no account')
  }
  const peers = {
    assemblePiAiAdapter: parts => ({ adapter: parts }),
    openAICompletionsApi: () => ({ stream: (_m, _c, opts) => opts }),
    anthropicMessagesApi: () => ({ streamSimple: (_m, _c, opts) => opts }),
  }
  const spec = { id: 'fixture-fb', title: '兜底夹具', protocol: 'openai-completions' }
  const rows = [{ id: 'm1', name: 'M1', enabled: true, contextWindow: 8000, maxOutputLength: 1000 }]
  const built = await createManagedAdapter({ spec, rows, selectTransport, get: () => undefined, providerId: spec.id }, peers)
  const model = built.adapter.models.find(row => row.id === 'm1')
  const opts = built.adapter.api.stream(model, {}, {})
  const input = 'https://fixture.invalid/v1/chat/completions'
  const init = { method: 'POST', body: JSON.stringify({ model: 'm1', messages: [] }), headers: { 'content-type': 'application/json' } }

  // 前 4 次：A 失败（400），计数 1–4，原样返回拒单（不换号）。
  for (let i = 0; i < 4; i++) {
    const res = await opts.fetch(input, init)
    assert.equal(res.status, 400)
  }
  // 第 5 次：A 计数到阈值被冷却 → 强制切到 B → 成功。
  const res = await opts.fetch(input, init)
  assert.equal(res.status, 200)
  assert.deepEqual(sends, ['a', 'a', 'a', 'a', 'a', 'b'])
})
