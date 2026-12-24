/**
 * Raccoon 确认缺口回归（全部离线，不请求真实上游）。
 *
 * 覆盖：轮转 refresh_token single-flight、Retry-After 封顶、账号风控终态、
 * SSE 嵌套/全号限流、income 账单分页、促销时间窗与默认 loopback 登录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const kernel = path.join(root, 'test/kernel.mjs')
const bundled = await build({
  stdin: {
    contents: `
      export { RaccoonAuth } from './vendor/channel-pack/src/raccoon-auth.ts'
      export { RaccoonAdapter, resolveClientOsVersion } from './vendor/channel-pack/src/raccoon-adapter.ts'
      export { RACCOON, RACCOON_PRO } from './vendor/channel-pack/src/raccoon-product.ts'
      export {
        classifyRaccoonErrorData, classifyRaccoonUpstreamError,
        applyRaccoonBillingDiscounts, raccoonDiscountIsLive,
        RACCOON_MAX_RETRY_AFTER_MS, RACCOON_RISK_COOLDOWN_MS,
      } from './vendor/channel-pack/src/raccoon.ts'
      export { consumeOpenAiSse } from './vendor/channel-pack/src/openai-compat.ts'
      export { AccountPool, allAccountsRateLimitedForModel, withAccountCredentialContext } from './vendor/channel-pack/src/account-pool.ts'
      export { exchangeRaccoonAuthorizationCode, refreshRaccoonCredential } from './vendor/channel-pack/src/raccoon-oauth.ts'
    `,
    resolveDir: root,
    sourcefile: 'raccoon-confirmation-entry.ts',
    loader: 'ts',
  },
  alias: {
    '@deepseek-ai/cordis': kernel,
    '@deepseek-ai/dsh-credentials': kernel,
    '@deepseek-ai/dsh-llm': kernel,
    '@deepseek-ai/schemastery': kernel,
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
})
const {
  RaccoonAuth,
  RaccoonAdapter,
  resolveClientOsVersion,
  RACCOON,
  RACCOON_PRO,
  classifyRaccoonErrorData,
  classifyRaccoonUpstreamError,
  applyRaccoonBillingDiscounts,
  raccoonDiscountIsLive,
  RACCOON_MAX_RETRY_AFTER_MS,
  RACCOON_RISK_COOLDOWN_MS,
  consumeOpenAiSse,
  AccountPool,
  allAccountsRateLimitedForModel,
  withAccountCredentialContext,
  exchangeRaccoonAuthorizationCode,
  refreshRaccoonCredential,
} = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)

const json = (payload, status = 200, headers = {}) => new Response(JSON.stringify(payload), {
  status,
  headers: { 'content-type': 'application/json', ...headers },
})
const sse = frame => new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
  status: 200,
  headers: { 'content-type': 'text/event-stream' },
})
const credential = (access = 'access-fixture', refresh = 'refresh-fixture') => ({ access_token: access, refresh_token: refresh })
const lease = { accountId: 'account-a', credentialRef: 'RACCOON_ACCOUNT_A', generation: 7 }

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

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

test('refreshAccountCredential 按账号/ref/generation 跨请求 single-flight', async () => {
  const values = new Map([['RACCOON_ACCOUNT_A', { value: JSON.stringify(credential()) }]])
  const ctx = authContext(values)
  let release
  const gate = new Promise(resolve => { release = resolve })
  let fetchCalls = 0
  let writes = 0
  const pool = {
    credentialLeaseForAccount: () => lease,
    writeAccountCredential: async (_lease, value) => {
      writes++
      values.set('RACCOON_ACCOUNT_A', { value })
      return true
    },
    updateAccountCredentialMetadata: async () => {},
  }
  const auth = new RaccoonAuth(ctx, {
    fetcher: async () => {
      fetchCalls++
      await gate
      return json({ code: 0, data: { access_token: 'access-new', refresh_token: 'refresh-new' } })
    },
  })
  // 另一个 Auth 实例也必须加入同一次轮转，不能各自拿旧 refresh_token 发请求。
  const other = new RaccoonAuth(ctx, { fetcher: async () => assert.fail('第二个 Auth 不应重复访问上游') })
  const pending = [
    auth.refreshAccountCredential('RACCOON_ACCOUNT_A', pool, 'account-a', 7),
    other.refreshAccountCredential('RACCOON_ACCOUNT_A', pool, 'account-a', 7),
    auth.refreshAccountCredential('RACCOON_ACCOUNT_A', pool, 'account-a', 7),
  ]
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetchCalls, 1)
  release()
  const results = await Promise.all(pending)
  assert.ok(results.every(item => item.access_token === 'access-new' && item.refresh_token === 'refresh-new'))
  assert.equal(writes, 1)
  assert.equal(JSON.parse(values.get('RACCOON_ACCOUNT_A').value).refresh_token, 'refresh-new')

  // 旧代次不能加入新代次的 in-flight，也不能覆盖新凭据。
  await assert.rejects(
    auth.refreshAccountCredential('RACCOON_ACCOUNT_A', pool, 'account-a', 6),
    /放弃续期写回/,
  )
  assert.equal(fetchCalls, 1)
})

// settings 桩只存在内存；本测试不读取或写入宿主文件和凭据。
function fixturePool() {
  let state
  const values = new Map()
  const scope = { get: () => state, replace: async next => { state = structuredClone(next) } }
  const ctx = authContext(values)
  ctx.get = name => name === 'settings' ? { register: () => scope } : undefined
  const pool = new AccountPool(ctx)
  const entry = { id: lease.accountId, credentialRef: lease.credentialRef, nickname: 'fixture', provider: 'raccoon', enabled: true, createdAt: 1 }
  return { ctx, pool, values, entry }
}

test('真池冷却对目录中新模型有效，模型级冷却只看出站键，旧代次不能污染重建账号', async () => {
  const { ctx, pool, values, entry } = fixturePool()
  await pool.addAccount(entry); await ctx.credentials.set(entry.credentialRef, JSON.stringify(credential()))
  const first = pool.credentialLeaseForAccount(entry.id, entry.credentialRef)
  const reset = Date.now() + 60_000
  await pool.updateAccountRateLimit(first, reset); await pool.updateAccountRateLimit(first, reset - 1)
  assert.equal(await pool.getAvailableAccount('raccoon', 'future-model-p'), null)
  assert.deepEqual(allAccountsRateLimitedForModel([pool.findAccount(entry.id)], 'future-model-p'), { resetAtMs: reset, accountCount: 1 })
  assert.equal(new AccountPool(ctx).findAccount(entry.id).accountRateLimitResetAtMs, reset)
  assert.equal(await pool.clearModelRateLimits(entry.id, ['future-model-p']), 0)
  assert.equal(await pool.clearModelRateLimits(entry.id), 1)
  await pool.updateModelRateLimit(entry.id, 'paid-original', reset + 1000, first.generation)
  assert.ok(await pool.getAvailableAccount('raccoon', 'future-model-p')); assert.equal(await pool.getAvailableAccount('raccoon', 'paid-original'), null)
  await pool.updateAccountRateLimit(first, reset)
  assert.equal(allAccountsRateLimitedForModel([pool.findAccount(entry.id)], 'paid-original').resetAtMs, reset + 1000)
  // 带租约的失败登录清理仅能删无凭据的原占位；手动删除按原契约。
  assert.equal(await pool.updateAccountCredentialMetadata(first, { nickname: 'stale' }, null), false)
  assert.equal(await pool.updateAccountCredentialMetadata(first, { nickname: 'stale' }, 'old-value'), false)
  assert.equal(await pool.updateAccountCredentialMetadata(first, { nickname: 'current' }, values.get(entry.credentialRef).value), true)
  assert.equal(pool.findAccount(entry.id).nickname, 'current')
  await pool.removeAccount(entry.id, first); assert.ok(pool.findAccount(entry.id)); assert.ok(values.has(entry.credentialRef))
  await pool.removeAccount(entry.id); await pool.addAccount(entry)
  await pool.updateAccountRateLimit(first, reset); await pool.removeAccount(entry.id, first)
  assert.ok(pool.findAccount(entry.id)); assert.equal(pool.findAccount(entry.id).accountRateLimitResetAtMs, undefined)
  const second = pool.credentialLeaseForAccount(entry.id, entry.credentialRef)
  let rewardRequests = 0
  const auth = new RaccoonAuth(ctx, { fetcher: async () => { rewardRequests++; return json({ code: 0, data: { granted: true } }) } })
  const enriched = { ...credential(), nickname: 'fixture', user_id: 'u', phone: 'fixture' }
  await assert.rejects(auth.persistLogin(enriched, { pool, accountId: entry.id, refName: entry.credentialRef, expectedGeneration: first.generation }), /拒绝写回/)
  assert.equal(values.size, 0)
  await auth.persistLogin(enriched, { pool, accountId: entry.id, refName: entry.credentialRef, expectedGeneration: second.generation })
  assert.equal(values.size, 1); assert.equal(rewardRequests, 0)
  await assert.rejects(auth.persistLogin({ ...enriched, access_token: 'late-login' }, { pool, accountId: entry.id, refName: entry.credentialRef, expectedGeneration: second.generation }), /拒绝写回/)
  assert.equal(JSON.parse(values.get(entry.credentialRef).value).access_token, enriched.access_token)
  await pool.updateAccountRateLimit(second, Date.now() - 1); await pool.sweepExpiredRateLimits()
  assert.equal(pool.findAccount(entry.id).accountRateLimitResetAtMs, undefined)
})

test('两池 id/ref/代次相同的并发续期不能共享请求或结果', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const calls = [], writes = []
  const pending = ['one', 'two'].map(id => {
    const auth = new RaccoonAuth(authContext(new Map([[lease.credentialRef, { value: JSON.stringify(credential(id, `old-${id}`)) }]])), {
      fetcher: async (_url, init) => {
        assert.equal(JSON.parse(init.body).refresh_token, `old-${id}`)
        calls.push(id); await gate
        return json({ code: 0, data: { access_token: `new-${id}` } })
      },
    })
    const pool = { credentialLeaseForAccount: () => lease, updateAccountCredentialMetadata: async () => {},
      writeAccountCredential: async (_lease, value) => { writes.push(JSON.parse(value).access_token); return true } }
    return auth.refreshAccountCredential(lease.credentialRef, pool, lease.accountId, lease.generation)
  })
  await new Promise(resolve => setImmediate(resolve)); release()
  assert.deepEqual((await Promise.all(pending)).map(row => row.access_token), ['new-one', 'new-two'])
  assert.equal(calls.length, 2); assert.equal(writes.length, 2)
})

test('OAuth 错误不会带上游原文；提交登录/续期材料禁止重定向', async () => {
  for (const reply of ['business', 'network', 'redirect']) {
    for (const call of [f => exchangeRaccoonAuthorizationCode(RACCOON, 'login-fixture', f), f => refreshRaccoonCredential(RACCOON, credential(), f)]) {
      await assert.rejects(call(async (_url, init) => {
        assert.equal(init.redirect, 'error')
        if (reply === 'network') throw new Error('echo-private-fixture')
        if (reply === 'redirect') return json({ code: 0, data: { access_token: 'not-accepted' } }, 307)
        return json({ code: '50012', message: 'echo-private-fixture', details: 'echo-private-fixture' })
      }), e => !String(e).includes('echo-private-fixture') && !e.cause && /raccoon/.test(e.message))
    }
  }
})

test('错误分类：200108/200109 账号风控优先于 429，模型/全号限流与额度分开', () => {
  const risk108 = classifyRaccoonUpstreamError(429, JSON.stringify({
    error: { code: 200108, message: '系统检测到当前账号存在异常调用，模型调用功能已暂时受限。' },
    type: 'rate_limit_error',
  }))
  assert.equal(risk108.kind, 'account-risk')
  assert.equal(risk108.scope, 'account')

  const risk109 = classifyRaccoonErrorData({ error: { code: '200109', message: '账号存在异常调用' } }, 429)
  assert.equal(risk109.kind, 'account-risk')

  const modelLimit = classifyRaccoonErrorData({ error: { code: 'user_model_rate_limited', message: '您的模型请求频率超限，请稍后重试' } }, 429)
  assert.equal(modelLimit.kind, 'rate-limit')
  assert.equal(modelLimit.scope, 'model')
  assert.equal(classifyRaccoonErrorData({ error: { code: 429, scope: 'user_model' } }).scope, 'model')
  assert.equal(classifyRaccoonErrorData({ error: { code: 429, scope: 'account' } }).scope, 'account')
  assert.equal(classifyRaccoonErrorData({ error: { code: 429, scope: 'model' } }).scope, 'unknown')

  const accountLimit = classifyRaccoonErrorData({ error: { code: 'account_rate_limited', message: '当前账号请求频率超限' } }, 429)
  assert.equal(accountLimit.kind, 'rate-limit')
  assert.equal(accountLimit.scope, 'account')

  const accountModel = classifyRaccoonErrorData({ error: { code: 'account_model_rate_limited', message: '当前账号该模型请求频率超限' } }, 429)
  assert.equal(accountModel.kind, 'rate-limit')
  assert.equal(accountModel.scope, 'model')

  const quota = classifyRaccoonUpstreamError(429, JSON.stringify({ error: { code: 200402, message: '积分不足' } }))
  assert.equal(quota.kind, 'quota')
  const explicitRateOn403 = classifyRaccoonUpstreamError(403, JSON.stringify({ error: { code: 'user_model_rate_limited', message: '模型请求频率超限' } }))
  assert.equal(explicitRateOn403.kind, 'forbidden')
})

test('HTTP 429 使用 Retry-After 并封顶 24 小时；账号风控不续期不换号', async () => {
  const before = Date.now()
  const adapter = new RaccoonAdapter({
    credentialRef: 'RACCOON_ACCESS_TOKEN',
    resolveCredential: async () => credential(),
    refresh: async () => assert.fail('限流不应触发续期'),
    fetchImpl: async () => json({ error: { code: 'user_model_rate_limited', message: '模型请求频率超限' } }, 429, {
      'Retry-After': '999999999',
    }),
  })
  await assert.rejects(
    collect(adapter.stream({ model: 'sn-glm-5-3', messages: [{ role: 'user', content: 'hi' }] })),
    error => {
      assert.equal(error.code, 'RATE_LIMIT')
      assert.ok(error.rateLimitResetAtMs >= before + RACCOON_MAX_RETRY_AFTER_MS)
      assert.ok(error.rateLimitResetAtMs <= Date.now() + RACCOON_MAX_RETRY_AFTER_MS)
      return true
    },
  )

  const risk = new RaccoonAdapter({
    credentialRef: 'RACCOON_ACCESS_TOKEN',
    resolveCredential: async () => credential(),
    refresh: async () => assert.fail('账号风控不应触发续期'),
    nextAccount: async () => assert.fail('账号风控不应换号'),
    fetchImpl: async () => json({ error: { code: 200109, message: '账号存在异常调用' } }, 429, { 'Retry-After': '1' }),
  })
  await assert.rejects(
    collect(risk.stream({ model: 'sn-glm-5-3', messages: [{ role: 'user', content: 'hi' }] })),
    error => {
      assert.equal(error.code, 'PERMISSION_DENIED')
      assert.equal('rateLimitResetAtMs' in error, false)
      return true
    },
  )
})

test('账号风控明确码落 3 小时全号冷却；仅文案命中不标记，无租约不标记', async () => {
  const request = { model: 'sn-glm-5-3', messages: [{ role: 'user', content: 'hi' }] }
  // ① HTTP 拒单带明确码 200109 → 恰好一次账号级冷却标记（约 3 小时后）。
  const httpMarks = []
  const httpAdapter = new RaccoonAdapter({
    credentialRef: lease.credentialRef,
    resolveCredential: async () => withAccountCredentialContext(credential(), lease),
    refresh: async () => assert.fail('账号风控不应触发续期'),
    nextAccount: async () => assert.fail('账号风控不应换号'),
    accountPool: { updateAccountRateLimit: async (...args) => { httpMarks.push(args) } },
    fetchImpl: async () => json({ error: { code: 200109, message: '检测到异常调用或非官方客户端访问' } }, 429),
  })
  await assert.rejects(collect(httpAdapter.stream(request)), { code: 'PERMISSION_DENIED' })
  assert.equal(httpMarks.length, 1, '风控只落一次账号级冷却')
  assert.deepEqual(httpMarks[0][0], lease)
  const cooldown = httpMarks[0][1] - Date.now()
  assert.ok(cooldown > RACCOON_RISK_COOLDOWN_MS - 60_000 && cooldown <= RACCOON_RISK_COOLDOWN_MS, '冷却约 3 小时')

  // ② SSE 错误帧同一判据（异步标记，等一拍再断言）。
  const sseMarks = []
  const sseAdapter = new RaccoonAdapter({
    credentialRef: lease.credentialRef,
    resolveCredential: async () => withAccountCredentialContext(credential(), lease),
    refresh: async () => assert.fail('账号风控不应触发续期'),
    accountPool: { updateAccountRateLimit: async (...args) => { sseMarks.push(args) } },
    fetchImpl: async () => sse({ error: { code: '200109' } }),
  })
  await assert.rejects(collect(sseAdapter.stream(request)), { code: 'PERMISSION_DENIED' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(sseMarks.length, 1)
  assert.deepEqual(sseMarks[0][0], lease)

  // ③ 只有文案命中（无明确码）→ 分类仍是 account-risk，但不落冷却（防误伤）。
  const textMarks = []
  const textAdapter = new RaccoonAdapter({
    credentialRef: lease.credentialRef,
    resolveCredential: async () => withAccountCredentialContext(credential(), lease),
    refresh: async () => assert.fail('不应续期'),
    accountPool: { updateAccountRateLimit: async (...args) => { textMarks.push(args) } },
    fetchImpl: async () => json({ error: { message: '账号存在异常调用' } }, 429),
  })
  await assert.rejects(collect(textAdapter.stream(request)), { code: 'PERMISSION_DENIED' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(textMarks.length, 0, '文案兜底命中不得落全号冷却')

  // ④ 无租约（单凭据回退）→ 不标记也不炸。
  const bareAdapter = new RaccoonAdapter({
    credentialRef: 'RACCOON_ACCESS_TOKEN',
    resolveCredential: async () => credential(),
    refresh: async () => assert.fail('不应续期'),
    accountPool: { updateAccountRateLimit: async () => assert.fail('无租约不得标记') },
    fetchImpl: async () => json({ error: { code: 200109 } }, 429),
  })
  await assert.rejects(collect(bareAdapter.stream(request)), { code: 'PERMISSION_DENIED' })
})

test('SSE 嵌套 user_model_rate_limited 只标记模型；全号限流只标记租约账号', async () => {
  const marked = []
  const bound = withAccountCredentialContext(credential(), lease)
  const adapter = new RaccoonAdapter({
    credentialRef: 'RACCOON_ACCOUNT_A',
    resolveCredential: async () => bound,
    refresh: async () => assert.fail('限流不应触发续期'),
    accountPool: { updateAccountRateLimit: async (...args) => { marked.push(args) } },
    fetchImpl: async () => sse({ error: { code: 'account_rate_limited', message: '当前账号请求频率超限' } }),
  })
  await assert.rejects(
    collect(adapter.stream({ model: 'sn-glm-5-3', messages: [{ role: 'user', content: 'hi' }] })),
    { code: 'RATE_LIMIT' },
  )
  assert.equal(marked.length, 1, '全号只落一次账号级状态，不枚举目录')
  assert.deepEqual(marked[0][0], lease)
  assert.ok(marked[0][1] > Date.now())

  const modelMarked = []
  const modelAdapter = new RaccoonAdapter({
    credentialRef: 'RACCOON_ACCOUNT_A',
    resolveCredential: async () => withAccountCredentialContext(credential(), lease),
    refresh: async () => {},
    accountPool: { updateModelRateLimit: async (...args) => { modelMarked.push(args) } },
    fetchImpl: async () => sse({ error: { code: 'user_model_rate_limited', message: '您的模型请求频率超限' } }),
  })
  await assert.rejects(
    collect(modelAdapter.stream({ model: 'sn-glm-5-3', messages: [{ role: 'user', content: 'hi' }] })),
    { code: 'RATE_LIMIT' },
  )
  assert.deepEqual(modelMarked.map(args => args[1]), ['sn-glm-5-3'])
})

test('账号限流/401 换号：续期一次后仍 401 或刷新失败则冷却换号', async () => {
  const model = 'sn-glm-5-3', b = { ...lease, accountId: 'b', credentialRef: 'ref-b' }
  // 限流：冷却当前账号并换到备号。
  {
    const sent = [], marks = []
    const adapter = new RaccoonAdapter({ credentialRef: lease.credentialRef,
      resolveCredential: async () => withAccountCredentialContext(credential('fixture-a'), lease),
      nextAccount: async (_model, tried) => { assert.deepEqual([...tried], [lease.accountId]); return { accountId: b.accountId, credential: withAccountCredentialContext(credential('fixture-b'), b) } },
      refresh: async () => assert.fail('不回退默认凭据'),
      refreshAccount: async () => assert.fail('限流不刷新'),
      accountPool: { updateAccountRateLimit: async (l) => marks.push(l), updateModelRateLimit: async () => {} },
      fetchImpl: async (_url, init) => { sent.push(init.headers.Authorization); return sent.length === 1 ? json({ error: { code: 'user_rate_limited' } }, 429) : sse({ choices: [{ delta: { content: 'ok' } }] }) },
    })
    await collect(adapter.stream({ model, messages: [] }))
    assert.deepEqual(marks, [lease])
    assert.deepEqual(sent, ['Bearer fixture-a', 'Bearer fixture-b'])
  }
  // 401：刷新一次后仍 401 → 冷却并换到备号。
  {
    const sent = [], refreshed = [], marks = []
    const adapter = new RaccoonAdapter({ credentialRef: lease.credentialRef,
      resolveCredential: async () => withAccountCredentialContext(credential('fixture-a'), lease),
      nextAccount: async (_model, tried) => { assert.deepEqual([...tried], [lease.accountId]); return { accountId: b.accountId, credential: withAccountCredentialContext(credential('fixture-b'), b) } },
      refresh: async () => assert.fail('不回退默认凭据'),
      refreshAccount: async (...args) => { refreshed.push(args); return withAccountCredentialContext(credential('fixture-renewed'), lease) },
      accountPool: { updateAccountRateLimit: async () => {}, updateModelRateLimit: async (...args) => { marks.push(args) } },
      fetchImpl: async (_url, init) => {
        sent.push(init.headers.Authorization)
        if (sent.length <= 2) return json({ error: { code: 401 } }, 401)
        return sse({ choices: [{ delta: { content: 'ok' } }] })
      },
    })
    await collect(adapter.stream({ model, messages: [] }))
    assert.deepEqual(refreshed, [[lease.accountId, lease.credentialRef, lease.generation, 'auth']])
    assert.deepEqual(sent, ['Bearer fixture-a', 'Bearer fixture-renewed', 'Bearer fixture-b'])
    assert.equal(marks.length, 1)
    assert.equal(marks[0][0], lease.accountId)
  }
  // 刷新返回错号：不重放当前账号，直接换号。
  {
    const sent = [], switched = []
    const adapter = new RaccoonAdapter({ credentialRef: lease.credentialRef,
      resolveCredential: async () => withAccountCredentialContext(credential('fixture-a'), lease),
      nextAccount: async (_model, tried) => { switched.push([...tried]); return { accountId: b.accountId, credential: withAccountCredentialContext(credential('fixture-b'), b) } },
      refresh: async () => assert.fail('不回退默认凭据'),
      refreshAccount: async () => withAccountCredentialContext(credential('fixture-renewed'), b),
      accountPool: { updateAccountRateLimit: async () => {}, updateModelRateLimit: async () => {} },
      fetchImpl: async (_url, init) => { sent.push(init.headers.Authorization); return sent.length === 1 ? json({ error: { code: 401 } }, 401) : sse({ choices: [{ delta: { content: 'ok' } }] }) },
    })
    await collect(adapter.stream({ model, messages: [] }))
    assert.deepEqual(sent, ['Bearer fixture-a', 'Bearer fixture-b'])
    assert.deepEqual(switched, [[lease.accountId]])
  }
})


test('三种载体同一错误具有相同的脱敏结果，未知和共享范围不标记/换号', async () => {
  const request = { model: 'sn-glm-5-3', messages: [] }
  for (const [payload, status, code] of [
    // 明确风控码（200108/200109）例外：不换号不重试，但**落一次账号级
    // 冷却**（RACCOON_RISK_COOLDOWN_MS，专项用例在上方），marked 期望 1。
    [{ error: { code: 200108, isQueued: true } }, 429, 'PERMISSION_DENIED', 1],
    [{ choices: [], error: { code: '200109' } }, 403, 'PERMISSION_DENIED', 1],
    [{ error: { code: '402' } }, 402, 'QUOTA_EXCEEDED', 0],
    [{ error: { code: 402 } }, 402, 'QUOTA_EXCEEDED', 0],
    [{ error: { code: 402, details: '积分不足' } }, 402, 'QUOTA_EXCEEDED', 0],
    [{ error: { code: '402', scope: 'team', details: '当前账号积分不足' } }, 402, 'QUOTA_EXCEEDED', 0],
    [{ error: { code: 429 } }, 429, 'RATE_LIMIT', 0],
    [{ error: { code: 'ip_rate_limited' } }, 429, 'RATE_LIMIT', 0],
    [{ error: { code: 'account_rate_limited', details: 'global rate limit' } }, 429, 'RATE_LIMIT', 0],
    [{ error: { code: 'user_model_rate_limited', scope: 'global' } }, 429, 'RATE_LIMIT', 0],
    [{ error: { code: 'user_model_rate_limited', scope: 'unknown' } }, 429, 'RATE_LIMIT', 0],
    [{ error: { code: 'user_model_rate_limited', isQueued: true } }, 429, 'RATE_LIMIT', 0],
    [{ error: { code: 'account_rate_limited', scope: 'IP' } }, 429, 'RATE_LIMIT', 0],
    [{ error: { code: 'account_rate_limited', isQueued: true } }, 429, 'RATE_LIMIT', 0],
    [{ usage: { completion_tokens: 1 }, error: { code: 'user_model_rate_limited' } }, 429, 'RATE_LIMIT', 0],
    [{ choices: [{ delta: { content: 'fixture' } }], error: { code: 'user_model_rate_limited' } }, 429, 'RATE_LIMIT', 0],
    [{ output: [{ text: 'fixture' }], error: { code: 'user_model_rate_limited' } }, 429, 'RATE_LIMIT', 0],
    [{ error: { code: 'unknown' } }, 503, 'SERVER', 0],
  ]) {
    const risk = payload.error.code === 200108 || payload.error.code === '200109'
    const produced = payload.usage != null || Array.isArray(payload.choices) || Array.isArray(payload.output)
    const expectedMarks = risk ? 1 : produced || status >= 500 ? 0 : 1
    const expectedSwitched = risk || produced || status >= 500 ? 0 : 1
    payload.error.message = 'echo-private-marker'
    for (const reply of [() => json(payload, status), () => json(payload), () => sse(payload)]) {
      let sends = 0, switched = 0, marked = 0
      const adapter = new RaccoonAdapter({ credentialRef: lease.credentialRef, resolveCredential: async () => withAccountCredentialContext(credential(), lease),
        refresh: async () => assert.fail(), nextAccount: async () => { switched++ }, accountPool: { updateAccountRateLimit: async () => { marked++ }, updateModelRateLimit: async () => { marked++ } },
        fetchImpl: async () => { sends++; return reply() } })
      await assert.rejects(collect(adapter.stream(request)), e => e.code === code && !e.cause && !e.message.includes('echo-private-marker'))
      // SSE 载体的冷却标记是异步触发的，等一拍再断言。
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(sends, 1)
      assert.equal(switched, expectedSwitched, JSON.stringify(payload)); assert.equal(marked, expectedMarks, JSON.stringify(payload))
    }
  }
})

test('resolveClientOsVersion：显式值优先；宿主 OS 与声明平台不一致时省略', async () => {
  const os = await import('node:os')
  // 显式值（测试 / 固定形态）永远优先，不受门控影响。
  assert.equal(resolveClientOsVersion('10.0.22631', 'desktop-windows-x64'), '10.0.22631')
  // 平台不一致 → undefined（调用方省略该头，不发真实内核串冒充另一 OS）。
  const hostOs = os.platform() === 'win32' ? 'windows' : os.platform() === 'darwin' ? 'mac' : 'linux'
  const foreign = hostOs === 'windows' ? 'desktop-linux-x64' : 'desktop-windows-x64'
  assert.equal(resolveClientOsVersion(undefined, foreign), undefined)
  // 平台一致 → 现算 os.release()（与官方 getSystemVersion() 同源）。
  assert.equal(resolveClientOsVersion(undefined, `desktop-${hostOs}-x64`), os.release())
  // 没有声明平台信息 → 维持旧行为（现算）。
  assert.equal(resolveClientOsVersion(undefined, undefined), os.release())
})

test('HTTP 403 优先于普通可重试/排队；403 带明确额度码换号；畸形帧后不执行', async () => {
  // 403 + 限流码：权限拒绝，不换号。
  {
    const never = async () => assert.fail('不能续期、标记或换号')
    let sends = 0
    const adapter = new RaccoonAdapter({ credentialRef: lease.credentialRef, resolveCredential: async () => withAccountCredentialContext(credential(), lease),
      refresh: never, nextAccount: never, accountPool: { updateModelRateLimit: never, updateAccountRateLimit: never },
      fetchImpl: async () => { sends++; return json({ error: { code: 'account_rate_limited', isQueued: true } }, 403) } })
    await assert.rejects(collect(adapter.stream({ model: 'sn-glm-5-3', messages: [] })), { code: 'PERMISSION_DENIED' })
    assert.equal(sends, 1)
  }
  // 403 + 明确额度码：额度耗尽，冷却并换号（无备号时抛出原错误）。
  {
    let switched = 0, marked = 0
    const adapter = new RaccoonAdapter({ credentialRef: lease.credentialRef, resolveCredential: async () => withAccountCredentialContext(credential(), lease),
      refresh: async () => assert.fail('额度失败不刷新'), nextAccount: async () => { switched++ },
      accountPool: { updateModelRateLimit: async () => { marked++ }, updateAccountRateLimit: async () => {} },
      fetchImpl: async () => json({ error: { code: 200402, message: '余额不足' } }, 403) })
    await assert.rejects(collect(adapter.stream({ model: 'sn-glm-5-3', messages: [] })), { code: 'QUOTA_EXCEEDED' })
    assert.equal(switched, 1)
    assert.equal(marked, 1)
  }
  // 畸形帧之后的账号限流不再执行。
  {
    const never = async () => assert.fail('不能续期、标记或换号')
    let sends = 0
    const adapter = new RaccoonAdapter({ credentialRef: lease.credentialRef, resolveCredential: async () => withAccountCredentialContext(credential(), lease),
      refresh: never, nextAccount: never, accountPool: { updateModelRateLimit: never, updateAccountRateLimit: never },
      fetchImpl: async () => { sends++; return new Response('data: {invalid}\n\ndata: {"error":{"code":"account_rate_limited"}}\n\n') } })
    await assert.rejects(collect(adapter.stream({ model: 'sn-glm-5-3', messages: [] })), { code: 'SERVER' })
    assert.equal(sends, 1)
  }
})


test('成功元信息或正文出现错误关键词不分流；产出流内容后不重放', async () => {
  const request = { model: 'sn-glm-5-3', messages: [] }
  for (const code of [undefined, 'user_model_rate_limited', 401]) {
    let sent = 0, switched = 0, refreshed = 0
    const rows = [{ code: 0, message: 'ok' }, { choices: [{ delta: { content: '讨论 200108 和 user_model_rate_limited' } }] }]
    if (code !== undefined) rows.push({ error: { code } })
    const adapter = new RaccoonAdapter({ credentialRef: lease.credentialRef, resolveCredential: async () => withAccountCredentialContext(credential(), lease),
      refresh: async () => { refreshed++ }, nextAccount: async () => { switched++ }, accountPool: { updateModelRateLimit: async () => {} },
      fetchImpl: async () => { sent++; return new Response(rows.map(r => `data: ${JSON.stringify(r)}\n\n`).join('') + 'data: [DONE]\n\n') } })
    const captured = []
    const consume = async () => { for await (const item of adapter.stream(request)) captured.push(item) }
    if (code === undefined) await consume(); else await assert.rejects(consume(), { code: code === 401 ? 'AUTH' : 'RATE_LIMIT' })
    assert.ok(captured.some(chunk => chunk.type === 'text-delta'))
    assert.equal(sent, 1); assert.equal(switched, 0); assert.equal(refreshed, 0)
  }
})

test('SSE 账号风控终态不被共享消费器降级成 SERVER', async () => {
  const adapter = new RaccoonAdapter({
    credentialRef: 'RACCOON_ACCESS_TOKEN',
    resolveCredential: async () => credential(),
    refresh: async () => {},
    fetchImpl: async () => sse({ error: { code: 200108, message: '账号存在异常调用，模型调用功能已暂时受限' } }),
  })
  await assert.rejects(
    collect(adapter.stream({ model: 'sn-glm-5-3', messages: [{ role: 'user', content: 'hi' }] })),
    { code: 'PERMISSION_DENIED' },
  )
})

test('openai-compat 新钩子默认缺省：Qoder 等渠道的嵌套错误仍走原 SERVER 分支', async () => {
  const frame = { error: { code: 'user_model_rate_limited', message: '模型请求频率超限' } }
  const legacy = consumeOpenAiSse(sse(frame), {}, {
    label: 'qoder', firstTokenTimeoutMs: 1000, chunkTimeoutMs: 1000,
  })
  await assert.rejects(collect(legacy), { code: 'SERVER' })

  const adapter = new RaccoonAdapter({
    credentialRef: 'RACCOON_ACCESS_TOKEN', resolveCredential: async () => credential(), refresh: async () => {}, fetchImpl: async () => sse(frame),
  })
  await assert.rejects(collect(adapter.stream({ model: 'sn-glm-5-3', messages: [] })), { code: 'RATE_LIMIT' })
})

test('billing_discounts 按北京时间动态重算，过期促销回到原价', () => {
  const now = Date.parse('2026-12-05T12:00:00+08:00')
  const model = {
    id: 'fixture',
    effectiveMultiplier: 0,
    baseMultiplier: 0.5,
    status: 'limited_free',
    statusNote: '限免到11月30日',
    billingDiscounts: [{ name: '限免到11月30日', multiplier: 0, endAt: '2026-11-30' }],
  }
  assert.deepEqual(applyRaccoonBillingDiscounts(model, now), {
    ...model,
    effectiveMultiplier: 0.5,
    status: 'normal',
    statusNote: '',
  })
  assert.equal(applyRaccoonBillingDiscounts(model, Date.parse('2026-11-15T12:00:00+08:00')).status, 'limited_free')

  const noBase = applyRaccoonBillingDiscounts({
    id: 'unknown-base',
    effectiveMultiplier: 0,
    status: 'limited_free',
    billingDiscounts: [{ name: '未知原价促销', multiplier: 0, endAt: '2026-12-31' }],
  }, now)
  assert.equal('effectiveMultiplier' in noBase, false)
  assert.equal('status' in noBase, false)
  assert.equal(noBase.statusNote, '未知原价促销')
})

test('每日促销窗口跨午夜按 UTC+8 计算，不依赖宿主本地时区', () => {
  const discount = { name: '夜间折扣', multiplier: 0.5, dailyStart: '22:00', dailyEnd: '06:00' }
  assert.equal(raccoonDiscountIsLive(discount, Date.parse('2026-12-05T16:00:00Z')), true, '北京时间 12 月 6 日 00:00')
  assert.equal(raccoonDiscountIsLive(discount, Date.parse('2026-12-05T04:00:00Z')), false, '北京时间 12 月 5 日 12:00')
})

test('过期兜底促销不再显示免费/折扣徽标', t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-05T12:00:00+08:00'))
  for (const product of [RACCOON, RACCOON_PRO]) {
    const adapter = new RaccoonAdapter({
      credentialRef: product.defaultCredentialRef,
      resolveCredential: async () => undefined,
      refresh: async () => {},
      product,
    })
    const models = adapter.listAllModels()
    const suffix = product.id === 'raccoon-pro' ? '-p' : ''
    const flash = models.find(model => model.id === `sn-sensenova-6-8-flash${suffix}`)
    assert.equal(flash.rateBadge.text.zh, 'x0.50')
    assert.equal(flash.rateBadge.tone, 'neutral')
    const qwen = models.find(model => model.id === `sn-qwen4-max${suffix}`)
    assert.equal(qwen.rateBadge.text.zh, 'x0.75')
    assert.equal(qwen.rateBadge.tone, 'neutral')
  }
})
