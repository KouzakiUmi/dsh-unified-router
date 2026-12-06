import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loomySpec } from '../lib/managed-providers/loomy.js'
import { modelFamilyOf, modelWasRerouted, servedModelFromTurn } from '../lib/managed-providers/loomy-route.js'
import { projectRouteObservation } from '../lib/channel-contract.js'

const credential = {
  access_token: 'token-secret',
  website_session: 'cookie-secret',
  userid: 'u-route',
  auth_mode: 'workspace',
  expires_at: String(Date.now() + 3_600_000),
}

function routeHarness(fetch, stateDir, overrides = {}) {
  const current = { ...credential, ...overrides }
  return {
    entry: { id: 'loomy-route', uid: 'u-route' },
    stateDir,
    transportScope: {},
    signal: new AbortController().signal,
    getCredential: async () => current,
    saveCredential: async () => {},
    fetch,
  }
}

const probeCatalog = { data: [{ id: 'DeepSeek-V4.1-Flash', protocol: 'openai' }] }

test('Loomy 2.0 路由判据只比较模型族，不把响应回显当证据', () => {
  assert.equal(modelFamilyOf('DeepSeek-V4.1-Flash'), 'deepseek')
  assert.equal(modelFamilyOf('spark-x2.6-low'), 'spark')
  assert.equal(modelWasRerouted('DeepSeek-V4.1-Flash', 'spark-x2.6-low'), true)
  assert.equal(modelWasRerouted('DeepSeek-V4.1-Flash', 'deepseek-v4-flash-1017'), false)
  assert.deepEqual(servedModelFromTurn({ found: true, modelName: ' spark-x2.6-low ' }), 'spark-x2.6-low')
  assert.equal(servedModelFromTurn({ found: false, modelName: 'spark-x2.6-low' }), undefined)
  assert.deepEqual(projectRouteObservation({ status: 'restricted', checkedAt: 123, servedModel: 'spark-x2.6-low', reason: 'ledger-reroute' }), {
    status: 'restricted', checkedAt: 123, servedModel: 'spark-x2.6-low', reason: 'ledger-reroute',
  })
})

test('Loomy 2.0 路由检测：by-turn 显示降级时标记受限并供自动避开', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-route-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
    if (text.endsWith('/chat/completions')) {
      assert.equal(JSON.parse(init.body).model, 'DeepSeek-V4.1-Flash')
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer token-secret')
      return Response.json({ model: 'DeepSeek-V4.1-Flash', choices: [{ message: { role: 'assistant', content: 'ok' } }] })
    }
    if (text.includes('/api/workspace/points/by-turn')) {
      assert.equal(new Headers(init.headers).get('cookie'), 'loomy_web_session=cookie-secret')
      return Response.json({ success: true, data: { found: true, modelName: 'spark-x2.6-low', points_consumed: 1, ledger_count: 1 } })
    }
    throw new Error(`意外请求: ${text}`)
  }
  const handle = routeHarness(fetch, dir)
  const observation = await loomySpec.checkRoute(handle, { force: true })
  assert.equal(observation.status, 'restricted')
  assert.equal(observation.servedModel, 'spark-x2.6-low')
  assert.equal((await loomySpec.blockedRoute(handle))?.status, 'restricted')
  assert.equal((await loomySpec.routeStatus(handle)).routeObservation.status, 'restricted')
  const saved = await readFile(join(dir, 'loomy-route-state.json'), 'utf8')
  assert.doesNotMatch(saved, /token-secret|cookie-secret/)
  assert.match(saved, /spark-x2\.6-low/)
})

test('Loomy 2.0 路由检测：by-turn 与请求同族时标记正常', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-route-ready-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const fetch = async url => {
    const text = String(url)
    if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
    if (text.endsWith('/chat/completions')) return Response.json({ model: 'DeepSeek-V4.1-Flash', choices: [] })
    if (text.includes('/api/workspace/points/by-turn')) return Response.json({ success: true, data: { found: true, modelName: 'deepseek-v4-flash-1017' } })
    throw new Error(`意外请求: ${text}`)
  }
  const handle = routeHarness(fetch, dir)
  const observation = await loomySpec.checkRoute(handle, { force: true })
  assert.equal(observation.status, 'ready')
  assert.equal(observation.servedModel, 'deepseek-v4-flash-1017')
  assert.equal(await loomySpec.blockedRoute(handle), undefined)
})

test('可续期的短会话到期不参与路由避让，expired 诊断也不跳过账号', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-route-renew-'))
  const diagnosticDir = await mkdtemp(join(tmpdir(), 'loomy-route-expired-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  t.after(() => rm(diagnosticDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const renewable = routeHarness(async () => { throw new Error('不应发请求') }, dir, {
    expires_at: String(Date.now() - 1_000),
  })
  assert.equal(await loomySpec.blockedRoute(renewable), undefined)

  await writeFile(join(diagnosticDir, 'loomy-route-state.json'), JSON.stringify({
    version: 1,
    accounts: { 'loomy-route': { status: 'expired', checkedAt: Date.now() } },
    byUserId: {},
  }))
  const diagnosed = routeHarness(async () => { throw new Error('不应发请求') }, diagnosticDir)
  assert.equal((await loomySpec.routeStatus(diagnosed)).routeObservation.status, 'expired')
  assert.equal(await loomySpec.blockedRoute(diagnosed), undefined)
})

test('路由探测 401：先强制换票，再用新会话重试一次探测', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-route-401-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let current = { ...credential, access_token: 'stale-token' }
  let exchanges = 0
  let probes = 0
  let saved = null
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
    if (text.endsWith('/api/workspace/auth/model-session')) {
      exchanges += 1
      return Response.json({ success: true, data: {
        session: 'refreshed-token', baseUrl: loomySpec.baseUrl, expiresAt: Date.now() + 3_600_000, userId: 'u-route',
      } })
    }
    if (text.endsWith('/chat/completions')) {
      probes += 1
      if (probes === 1) return Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 })
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer refreshed-token')
      return Response.json({ choices: [] })
    }
    if (text.includes('/api/workspace/points/by-turn')) {
      return Response.json({ success: true, data: { found: true, modelName: 'deepseek-v4-flash-1017' } })
    }
    throw new Error(`意外请求: ${text}`)
  }
  const handle = {
    ...routeHarness(fetch, dir),
    getCredential: async () => current,
    saveCredential: async next => { saved = next; current = next; return true },
  }
  const observation = await loomySpec.checkRoute(handle, { force: true })
  assert.equal(observation.status, 'ready')
  assert.equal(exchanges, 1)
  assert.equal(probes, 2)
  assert.equal(saved.access_token, 'refreshed-token')
  assert.equal(current.access_token, 'refreshed-token')
})

test('Core 探测成功后，台账 401/403 只记 unknown 且不换 Core bearer', async t => {
  for (const [status, reason] of [[401, 'ledger-cookie-invalid'], [403, 'ledger-forbidden']]) {
    const dir = await mkdtemp(join(tmpdir(), `loomy-route-ledger-${status}-`))
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
    let exchanges = 0
    let probes = 0
    const fetch = async url => {
      const text = String(url)
      if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
      if (text.endsWith('/chat/completions')) { probes += 1; return Response.json({ choices: [] }) }
      if (text.includes('/api/workspace/points/by-turn')) return Response.json({ success: false }, { status })
      if (text.endsWith('/api/workspace/auth/model-session')) { exchanges += 1; throw new Error('台账错误不应换 Core bearer') }
      throw new Error(`意外请求: ${text}`)
    }
    const handle = routeHarness(fetch, dir)
    const observation = await loomySpec.checkRoute(handle, { force: true })
    assert.equal(observation.status, 'unknown')
    assert.equal(observation.reason, reason)
    assert.equal(await loomySpec.blockedRoute(handle), undefined)
    assert.equal(exchanges, 0)
    assert.equal(probes, 1)
  }
})

test('探测 401 已换票后，台账 401 仍按 Cookie 异常处理，不再次换票', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-route-ledger-after-refresh-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let current = { ...credential, access_token: 'stale-token' }
  let exchanges = 0
  let probes = 0
  let ledgerReads = 0
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
    if (text.endsWith('/api/workspace/auth/model-session')) {
      exchanges += 1
      return Response.json({ success: true, data: {
        session: 'refreshed-token', baseUrl: loomySpec.baseUrl, expiresAt: Date.now() + 3_600_000, userId: 'u-route',
      } })
    }
    if (text.endsWith('/chat/completions')) {
      probes += 1
      if (probes === 1) return Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 })
      return Response.json({ choices: [] })
    }
    if (text.includes('/api/workspace/points/by-turn')) {
      ledgerReads += 1
      assert.equal(new Headers(init.headers).get('cookie'), 'loomy_web_session=cookie-secret')
      return Response.json({ success: false }, { status: 401 })
    }
    throw new Error(`意外请求: ${text}`)
  }
  const handle = {
    ...routeHarness(fetch, dir),
    getCredential: async () => current,
    saveCredential: async next => { current = next; return true },
  }
  const observation = await loomySpec.checkRoute(handle, { force: true })
  assert.equal(observation.status, 'unknown')
  assert.equal(observation.reason, 'ledger-cookie-invalid')
  assert.equal(exchanges, 1, '只有探测 401 触发换票')
  assert.equal(probes, 2)
  assert.equal(ledgerReads, 1, '台账 401 不重读，也不重放探测')
  assert.equal(await loomySpec.blockedRoute(handle), undefined)
})

test('路由探测从账号目录选模型，不硬编码目录外模型', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-route-catalog-pick-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/desktop/models')) return Response.json({ data: [{ id: 'spark-x2.6', protocol: 'openai' }] })
    if (text.endsWith('/chat/completions')) {
      assert.equal(JSON.parse(init.body).model, 'spark-x2.6')
      return Response.json({ choices: [] })
    }
    if (text.includes('/api/workspace/points/by-turn')) {
      return Response.json({ success: true, data: { found: true, modelName: 'spark-x2.6-low' } })
    }
    throw new Error(`意外请求: ${text}`)
  }
  const observation = await loomySpec.checkRoute(routeHarness(fetch, dir), { force: true })
  assert.equal(observation.status, 'ready')
  assert.equal(observation.servedModel, 'spark-x2.6-low')
})

test('账号目录为空返回 catalog-missing，目录读取失败返回 unknown', async t => {
  const missingDir = await mkdtemp(join(tmpdir(), 'loomy-route-catalog-missing-'))
  const failedDir = await mkdtemp(join(tmpdir(), 'loomy-route-catalog-failed-'))
  t.after(() => rm(missingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  t.after(() => rm(failedDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let probes = 0
  const missingHandle = routeHarness(async url => {
    if (String(url).endsWith('/desktop/models')) return Response.json({ data: [] })
    if (String(url).endsWith('/chat/completions')) probes += 1
    throw new Error('目录为空时不应发探测')
  }, missingDir)
  const missing = await loomySpec.checkRoute(missingHandle, { force: true })
  assert.equal(missing.status, 'catalog-missing')
  assert.equal((await loomySpec.routeStatus(missingHandle)).routeObservation.status, 'catalog-missing')
  assert.equal(probes, 0)

  const failedHandle = routeHarness(async url => {
    if (String(url).endsWith('/desktop/models')) return Response.json({ success: false }, { status: 503 })
    throw new Error('目录不可读时不应发探测')
  }, failedDir)
  const failed = await loomySpec.checkRoute(failedHandle, { force: true })
  assert.equal(failed.status, 'unknown')
  assert.equal(failed.reason, 'catalog-unavailable')
})

test('受限结论超过 TTL 后，UI 快照与自动避让都不再使用旧结论', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-route-ttl-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  await writeFile(join(dir, 'loomy-route-state.json'), JSON.stringify({
    version: 1,
    accounts: { 'loomy-route': { status: 'restricted', checkedAt: Date.now() - 25 * 3_600_000, servedModel: 'spark-x2.6-low' } },
    byUserId: {},
  }))
  const handle = routeHarness(async url => {
    if (String(url).endsWith('/api/workspace/auth/points-summary')) {
      return Response.json({ success: true, data: { permanent: 100, daily: 5 } })
    }
    throw new Error(`意外请求: ${url}`)
  }, dir)
  assert.equal(await loomySpec.blockedRoute(handle), undefined)
  assert.equal((await loomySpec.routeStatus(handle)).routeObservation, undefined)
  assert.equal((await loomySpec.fetchUsage(handle, {})).routeObservation, undefined)
})

test('路由检测 phase 按 accountId 隔离，不同账号可并行检测', { timeout: 5_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-route-phase-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let releaseA, releaseB, markA, markB
  const gateA = new Promise(resolve => { releaseA = resolve })
  const gateB = new Promise(resolve => { releaseB = resolve })
  const startedA = new Promise(resolve => { markA = resolve })
  const startedB = new Promise(resolve => { markB = resolve })
  t.after(() => { releaseA(); releaseB() })
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
    if (text.endsWith('/chat/completions')) {
      const auth = new Headers(init.headers).get('authorization')
      if (auth === 'Bearer token-a') { markA(); await gateA }
      if (auth === 'Bearer token-b') { markB(); await gateB }
      return Response.json({ choices: [] })
    }
    if (text.includes('/api/workspace/points/by-turn')) {
      return Response.json({ success: true, data: { found: true, modelName: 'deepseek-v4-flash-1017' } })
    }
    throw new Error(`意外请求: ${text}`)
  }
  const base = routeHarness(fetch, dir)
  const handleA = { ...base, entry: { id: 'loomy-a', uid: 'u-a' }, getCredential: async () => ({ ...credential, access_token: 'token-a', userid: 'u-a' }) }
  const handleB = { ...base, entry: { id: 'loomy-b', uid: 'u-b' }, getCredential: async () => ({ ...credential, access_token: 'token-b', userid: 'u-b' }) }
  const handleC = { ...base, entry: { id: 'loomy-c', uid: 'u-c' }, getCredential: async () => ({ ...credential, access_token: 'token-c', userid: 'u-c' }) }
  const runA = loomySpec.checkRoute(handleA, { force: true })
  const runB = loomySpec.checkRoute(handleB, { force: true })
  await Promise.all([startedA, startedB])
  assert.equal((await loomySpec.routeStatus(handleA)).phase, 'response')
  assert.equal((await loomySpec.routeStatus(handleB)).phase, 'response')
  assert.equal((await loomySpec.routeStatus(handleC)).phase, undefined)
  releaseA(); releaseB()
  assert.equal((await runA).status, 'ready')
  assert.equal((await runB).status, 'ready')
})

test('推理错误映射：403 不换票，401 换票，额度与限流分开', async () => {
  const cases = [
    { name: 'restricted', reply: () => Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 }), status: 403, message: /限制/, exchanges: 0 },
    { name: 'expired', reply: () => Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 }), status: 401, message: /重试/, exchanges: 1 },
    { name: 'expired-refresh-failed', reply: () => Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 }), status: 401, message: /重新登录/, exchanges: 1, exchangeStatus: 401 },
    { name: 'exhausted', reply: () => Response.json({ error: { code: 'PAYMENT_REQUIRED' } }, { status: 402 }), status: 429, message: /积分不足/, exchanges: 0, scope: 'account' },
    { name: 'rate-limited', reply: () => Response.json({ error: { code: 'RATE_LIMITED' } }, { status: 429 }), status: 429, message: /频繁/, exchanges: 0 },
    { name: 'quota-message', reply: () => Response.json({ error: { code: '0', message: '积分余额不足' } }), status: 429, message: /积分不足/, exchanges: 0, scope: 'account' },
  ]
  for (const item of cases) {
    let exchanges = 0
    let probes = 0
    let current = { ...credential }
    const handle = {
      transportScope: {},
      getCredential: async () => current,
      saveCredential: async next => { current = next; return true },
      fetch: async url => {
        const text = String(url)
        if (text.endsWith('/chat/completions')) { probes += 1; return item.reply() }
        if (text.endsWith('/api/workspace/auth/model-session')) {
          exchanges += 1
          if (item.exchangeStatus) return Response.json({ success: false }, { status: item.exchangeStatus })
          return Response.json({ success: true, data: {
            session: 'refreshed-token', baseUrl: loomySpec.baseUrl, expiresAt: Date.now() + 3_600_000, userId: 'u-route',
          } })
        }
        throw new Error(`意外请求: ${text}`)
      },
    }
    const transport = await loomySpec.createTransport(handle, { modelId: 'DeepSeek-V4.1-Flash' })
    const response = await transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{}' }, {
      model: { id: 'DeepSeek-V4.1-Flash', api: 'openai-completions' }, row: { protocol: 'openai-completions' }, request: {},
    })
    assert.equal(response.status, item.status, item.name)
    const body = await response.json()
    assert.match(body.error.message, item.message, item.name)
    if (item.name === 'expired') assert.doesNotMatch(body.error.message, /重新登录/)
    assert.equal(exchanges, item.exchanges, item.name)
    assert.equal(probes, 1, `${item.name} 不重放模型写请求`)
    if (item.scope) {
      assert.equal(loomySpec.rateLimitScope(response), item.scope, `${item.name} 额度耗尽必须账号级换号`)
      const retry = Number(response.headers.get('retry-after'))
      assert.ok(retry > 0 && retry <= 86_400, `${item.name} 冷却到每日重置，不超过一天`)
    }
  }
})

test('额度读取错误映射：401 会话失效，403 权限错误，临时故障保留 upstream_error', async () => {
  for (const [status, expected] of [[401, 'auth_expired'], [403, 'auth_error'], [429, 'upstream_error'], [503, 'upstream_error']]) {
    const handle = routeHarness(async () => Response.json({ success: false }, { status }), undefined)
    const usage = await loomySpec.fetchUsage(handle, {})
    assert.equal(usage.error, expected, String(status))
    assert.equal(usage.balance, null)
  }
})

// ── 延迟台账补判（2026-12-07）──────────────────────────────────────────────
// 实测背景：受限账号晚高峰 TTFT 可超 60s（探测 30s 预算必超时），但请求仍会执行、
// 台账最终一致（数小时后 found:true / spark-x2.6-low）。补判用同一个 turnId 只读复查，
// 绝不重放探测；手测自己写的 unknown 不得否决自己的补判（同代允许 pending→终态）。

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return false
}

/** 永不主动解决的出站桩：按 signal 拒绝，复刻真实预算超时语义。
 * AbortSignal.timeout 的定时器**不保持事件循环活跃**（Node 22 CI 实证：
 * 等待期间无其它 ref'd 句柄时进程直接退出，整组用例 cancelledByParent）。
 * 加一个 ref'd 看守_interval_，abort 即清除——等待期间进程不退出，结束后不留句柄。 */
function hangingUntilAbort(init) {
  return new Promise((resolve, reject) => {
    const keepAlive = setInterval(() => {}, 1000)
    const settle = () => { clearInterval(keepAlive); reject(init.signal.reason) }
    if (init.signal?.aborted) return settle()
    init.signal?.addEventListener('abort', settle, { once: true })
  })
}

function abortableGate(signal, gate) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    gate.then(resolve)
  })
}

test('探测本地预算超时：判 unknown/probe-timeout 并种补判，台账迟到落账判受限，不重放探测', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-defer-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let probes = 0, ledgerReads = 0, releaseLedger
  const ledgerGate = new Promise(resolve => { releaseLedger = resolve })
  t.after(() => releaseLedger())
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
    if (text.endsWith('/chat/completions')) { probes += 1; return hangingUntilAbort(init) }
    if (text.includes('/api/workspace/points/by-turn')) {
      ledgerReads += 1
      if (ledgerReads === 1) return Response.json({ success: true, data: { found: false, ledger_count: 0 } })
      await abortableGate(init.signal, ledgerGate)
      return Response.json({ success: true, data: { found: true, modelName: 'spark-x2.6-low', points_consumed: 1, ledger_count: 1 } })
    }
    throw new Error(`意外请求: ${text}`)
  }
  const handle = { ...routeHarness(fetch, dir), routeProbeTimeoutMs: 15, routeDeferredDelaysMs: [0, 5] }
  const observation = await loomySpec.checkRoute(handle, { force: true })
  assert.equal(observation.status, 'unknown')
  assert.equal(observation.reason, 'probe-timeout')
  assert.equal(probes, 1)
  assert.equal((await loomySpec.routeStatus(handle)).phase, 'ledger-pending')
  releaseLedger()
  assert.ok(await waitFor(async () => (await loomySpec.routeStatus(handle)).routeObservation?.status === 'restricted'), '补判应落受限')
  const final = (await loomySpec.routeStatus(handle)).routeObservation
  assert.equal(final.servedModel, 'spark-x2.6-low')
  assert.equal(final.reason, 'ledger-reroute')
  assert.equal((await loomySpec.blockedRoute(handle))?.status, 'restricted')
  assert.ok(await waitFor(async () => (await loomySpec.routeStatus(handle)).phase === undefined), '终态后清 pending')
  assert.equal(probes, 1, '绝不重放推理探测')
  assert.equal(ledgerReads, 2, '每个绝对偏移只一次 GET')
})

test('补判同族且有鉴别力：请求 DeepSeek 回执 DeepSeek 判 ready 并解除避让', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-defer-ready-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
    if (text.endsWith('/chat/completions')) return hangingUntilAbort(init)
    if (text.includes('/api/workspace/points/by-turn')) return Response.json({ success: true, data: { found: true, modelName: 'deepseek-v4-flash-1017' } })
    throw new Error(`意外请求: ${text}`)
  }
  const handle = { ...routeHarness(fetch, dir), routeProbeTimeoutMs: 15, routeDeferredDelaysMs: [0] }
  await loomySpec.checkRoute(handle, { force: true })
  assert.ok(await waitFor(async () => (await loomySpec.routeStatus(handle)).routeObservation?.status === 'ready'))
  assert.equal(await loomySpec.blockedRoute(handle), undefined)
})

test('补判无鉴别力：已有受限结论时 spark 请求的 spark 回执不清旧限制', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-defer-nondiscrim-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const checkedAt = Date.now()
  await writeFile(join(dir, 'loomy-route-state.json'), JSON.stringify({
    version: 1,
    accounts: { 'loomy-route': { status: 'restricted', checkedAt, servedModel: 'spark-x2.6-low' } },
    byUserId: {},
  }))
  let ledgerReads = 0
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/desktop/models')) return Response.json({ data: [{ id: 'spark-x2.6', protocol: 'openai' }] })
    if (text.endsWith('/chat/completions')) return hangingUntilAbort(init)
    if (text.includes('/api/workspace/points/by-turn')) {
      ledgerReads += 1
      return Response.json({ success: true, data: { found: true, modelName: 'spark-x2.6-low' } })
    }
    throw new Error(`意外请求: ${text}`)
  }
  const handle = { ...routeHarness(fetch, dir), routeProbeTimeoutMs: 15, routeDeferredDelaysMs: [0, 5] }
  const observation = await loomySpec.checkRoute(handle, { force: true })
  assert.equal(observation.status, 'restricted', 'unknown 不能抹掉仍有效的受限结论')
  assert.ok(await waitFor(async () => (await loomySpec.routeStatus(handle)).phase === undefined))
  const final = (await loomySpec.routeStatus(handle)).routeObservation
  assert.equal(final.status, 'restricted')
  assert.equal(final.checkedAt, checkedAt, '无鉴别力回执不得刷新/清除旧结论')
  assert.equal(ledgerReads, 1, '判据不成立即停，不空转窗口')
  assert.equal((await loomySpec.blockedRoute(handle))?.status, 'restricted')
})

test('TTL 保持：补判在途时刚过期的受限结论继续避让（绝对上限不续租），过期很久的不复活', async t => {
  const TTL = 24 * 3_600_000
  for (const [label, age, heldAtStart] of [['刚过期5分钟', TTL + 300_000, true], ['过期2小时', TTL + 2 * 3_600_000, false]]) {
    const dir = await mkdtemp(join(tmpdir(), 'loomy-hold-'))
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
    await writeFile(join(dir, 'loomy-route-state.json'), JSON.stringify({
      version: 1,
      accounts: { 'loomy-route': { status: 'restricted', checkedAt: Date.now() - age, servedModel: 'spark-x2.6-low' } },
      byUserId: {},
    }))
    let releaseLedger
    const ledgerGate = new Promise(resolve => { releaseLedger = resolve })
    t.after(() => releaseLedger())
    const fetch = async (url, init = {}) => {
      const text = String(url)
      if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
      if (text.endsWith('/chat/completions')) return hangingUntilAbort(init)
      if (text.includes('/api/workspace/points/by-turn')) {
        await abortableGate(init.signal, ledgerGate)
        return Response.json({ success: true, data: { found: true, modelName: 'deepseek-v4-flash-1017' } })
      }
      throw new Error(`意外请求: ${text}`)
    }
    const handle = { ...routeHarness(fetch, dir), routeProbeTimeoutMs: 15, routeDeferredDelaysMs: [0] }
    const observation = await loomySpec.checkRoute(handle, { force: true })
    assert.equal((await loomySpec.routeStatus(handle)).phase, 'ledger-pending', label)
    if (heldAtStart) {
      assert.equal(observation.status, 'restricted', `${label}: hold 保留旧受限`)
      assert.equal((await loomySpec.blockedRoute(handle))?.status, 'restricted', label)
    } else {
      assert.equal(observation.status, 'unknown', `${label}: 超过绝对上限不复活`)
      assert.equal(await loomySpec.blockedRoute(handle), undefined, label)
    }
    releaseLedger()
    assert.ok(await waitFor(async () => (await loomySpec.routeStatus(handle)).routeObservation?.status === 'ready'), label)
    assert.equal(await loomySpec.blockedRoute(handle), undefined, `${label}: 鉴别力回执解除避让`)
  }
})

test('手测取代后台补判：代次递增后，旧任务的迟到回执不得覆盖新结论', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-epoch-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let releaseLedger
  const ledgerGate = new Promise(resolve => { releaseLedger = resolve })
  t.after(() => releaseLedger())
  const turnReads = new Map()
  let transportTurnId = null
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
    if (text.endsWith('/chat/completions')) {
      const body = JSON.parse(init.body ?? '{}')
      if (body.max_tokens === 1) return Response.json({ choices: [] }) // 手测探针：快速成功
      transportTurnId = new Headers(init.headers).get('TurnId')
      return hangingUntilAbort(init) // 真实推理：挂到预算超时
    }
    if (text.includes('/api/workspace/points/by-turn')) {
      const turnId = new URL(text).searchParams.get('turnId')
      turnReads.set(turnId, (turnReads.get(turnId) ?? 0) + 1)
      if (turnId === transportTurnId) {
        await abortableGate(init.signal, ledgerGate) // 旧任务的第一次 GET 卡在闸门
        return Response.json({ success: true, data: { found: true, modelName: 'spark-x2.6-low' } })
      }
      return Response.json({ success: true, data: { found: true, modelName: 'deepseek-v4-flash-1017' } })
    }
    throw new Error(`意外请求: ${text}`)
  }
  const handle = { ...routeHarness(fetch, dir), routeTimeoutMs: 15, routeProbeTimeoutMs: 1000, routeDeferredDelaysMs: [0, 20] }
  const transport = await loomySpec.createTransport(handle, { modelId: 'DeepSeek-V4.1-Flash' })
  await assert.rejects(transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{}' }, {
    model: { id: 'DeepSeek-V4.1-Flash', api: 'openai-completions' }, row: { protocol: 'openai-completions' }, request: {},
  }), error => error?.name === 'TimeoutError')
  assert.equal((await loomySpec.routeStatus(handle)).phase, 'ledger-pending')
  assert.ok(await waitFor(async () => turnReads.has(transportTurnId)), '旧任务的第一次 GET 已发出')
  const observation = await loomySpec.checkRoute(handle, { force: true })
  assert.equal(observation.status, 'ready', '手测快速成功')
  releaseLedger()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal((await loomySpec.routeStatus(handle)).routeObservation.status, 'ready', '旧任务迟到回执不得覆盖')
  assert.equal((await loomySpec.routeStatus(handle)).phase, undefined)
  assert.equal([...turnReads.values()].reduce((a, b) => a + b, 0), 2, '旧任务被取消后不再追加 GET')
})

test('补判终止条件：401/403/402/429 停且不换票，5xx/未落账不判、窗口耗尽清 pending', async t => {
  for (const status of [401, 403, 402, 429]) {
    const dir = await mkdtemp(join(tmpdir(), `loomy-defer-stop-${status}-`))
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
    let ledgerReads = 0, exchanges = 0
    const fetch = async (url, init = {}) => {
      const text = String(url)
      if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
      if (text.endsWith('/chat/completions')) return hangingUntilAbort(init)
      if (text.endsWith('/api/workspace/auth/model-session')) { exchanges += 1; throw new Error('补判不得换票') }
      if (text.includes('/api/workspace/points/by-turn')) { ledgerReads += 1; return Response.json({ success: false }, { status }) }
      throw new Error(`意外请求: ${text}`)
    }
    const handle = { ...routeHarness(fetch, dir), routeProbeTimeoutMs: 15, routeDeferredDelaysMs: [0, 5] }
    await loomySpec.checkRoute(handle, { force: true })
    assert.ok(await waitFor(async () => (await loomySpec.routeStatus(handle)).phase === undefined), String(status))
    assert.equal(ledgerReads, 1, `${status} 一次即停`)
    assert.equal(exchanges, 0, `${status} 不换票`)
    assert.equal((await loomySpec.routeStatus(handle)).routeObservation.status, 'unknown')
  }
  for (const [label, reply] of [['5xx', () => Response.json({ success: false }, { status: 503 })], ['未落账', () => Response.json({ success: true, data: { found: false } })]]) {
    const dir = await mkdtemp(join(tmpdir(), 'loomy-defer-exhaust-'))
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
    let ledgerReads = 0
    const fetch = async (url, init = {}) => {
      const text = String(url)
      if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
      if (text.endsWith('/chat/completions')) return hangingUntilAbort(init)
      if (text.includes('/api/workspace/points/by-turn')) { ledgerReads += 1; return reply() }
      throw new Error(`意外请求: ${text}`)
    }
    const handle = { ...routeHarness(fetch, dir), routeProbeTimeoutMs: 15, routeDeferredDelaysMs: [0, 0] }
    await loomySpec.checkRoute(handle, { force: true })
    assert.ok(await waitFor(async () => (await loomySpec.routeStatus(handle)).phase === undefined), label)
    assert.equal(ledgerReads, 2, `${label}: 每偏移一次，耗尽即止`)
    assert.equal((await loomySpec.routeStatus(handle)).routeObservation.status, 'unknown', `${label}: 无证据不判`)
  }
})

test('推理传输超时挂钩：本地预算先赢才种补判；外部取消/SSE 已回包/auto 不种', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-transport-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let ledgerReads = 0
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/chat/completions')) return hangingUntilAbort(init)
    if (text.includes('/api/workspace/points/by-turn')) {
      ledgerReads += 1
      return Response.json({ success: true, data: { found: true, modelName: 'spark-x2.6-low' } })
    }
    throw new Error(`意外请求: ${text}`)
  }
  const context = { model: { id: 'DeepSeek-V4.1-Flash', api: 'openai-completions' }, row: { protocol: 'openai-completions' }, request: {} }
  const handle = { ...routeHarness(fetch, dir), routeTimeoutMs: 15, routeDeferredDelaysMs: [0] }
  const transport = await loomySpec.createTransport(handle, { modelId: 'DeepSeek-V4.1-Flash' })
  // 1) 本地预算先赢：保留原错并种补判 → 台账异族 → restricted。
  await assert.rejects(transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{}' }, context),
    error => error?.name === 'TimeoutError')
  assert.ok(await waitFor(async () => (await loomySpec.routeStatus(handle)).routeObservation?.status === 'restricted'))
  assert.equal((await loomySpec.blockedRoute(handle))?.status, 'restricted')
  // 2) 外部取消先赢：不种补判，原错保留。
  const before = ledgerReads
  const external = new AbortController()
  const timer = setTimeout(() => external.abort(), 5)
  t.after(() => clearTimeout(timer))
  await assert.rejects(transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{}', signal: external.signal }, context),
    error => error?.name === 'AbortError')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(ledgerReads, before, '外部取消不种补判')
  // 3) auto 无鉴别力：超时也不种。
  await assert.rejects(transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{"model":"auto"}' }, context),
    error => error?.name === 'TimeoutError')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(ledgerReads, before, 'auto 不种补判')
  // 4) 出站模型对齐 payload.model：spark 请求 + spark 回执 + 无旧受限 → ready（若误用 descriptor 会判 restricted）。
  const dir2 = await mkdtemp(join(tmpdir(), 'loomy-transport-model-'))
  t.after(() => rm(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const handle2 = { ...routeHarness(fetch, dir2), routeTimeoutMs: 15, routeDeferredDelaysMs: [0] }
  const transport2 = await loomySpec.createTransport(handle2, { modelId: 'DeepSeek-V4.1-Flash' })
  await assert.rejects(transport2.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{"model":"spark-x2.6"}' }, context),
    error => error?.name === 'TimeoutError')
  assert.ok(await waitFor(async () => (await loomySpec.routeStatus(handle2)).routeObservation?.status === 'ready'))
  assert.equal((await loomySpec.routeStatus(handle2)).routeObservation.servedModel, 'spark-x2.6-low')
})

test('SSE 响应头已返回即成功出站：流中途停滞不种补判（明确边界）', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-sse-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let ledgerReads = 0
  const stream = new ReadableStream({ start() {} })
  t.after(() => stream.cancel().catch(() => {}))
  const fetch = async url => {
    const text = String(url)
    if (text.endsWith('/chat/completions')) return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    if (text.includes('/api/workspace/points/by-turn')) { ledgerReads += 1; throw new Error('SSE 已回包不应补判') }
    throw new Error(`意外请求: ${text}`)
  }
  const handle = { ...routeHarness(fetch, dir), routeTimeoutMs: 15, routeDeferredDelaysMs: [0] }
  const transport = await loomySpec.createTransport(handle, { modelId: 'DeepSeek-V4.1-Flash' })
  const response = await transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{}' }, {
    model: { id: 'DeepSeek-V4.1-Flash', api: 'openai-completions' }, row: { protocol: 'openai-completions' }, request: {},
  })
  assert.equal(response.status, 200)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal((await loomySpec.routeStatus(handle)).phase, undefined)
  assert.equal(ledgerReads, 0)
})

test('补判清理：渠道 dispose 中止任务；账号移除/重登后旧任务不查不写', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-cleanup-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let releaseLedger
  const ledgerGate = new Promise(resolve => { releaseLedger = resolve })
  t.after(() => releaseLedger())
  let ledgerReads = 0
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
    if (text.endsWith('/chat/completions')) return hangingUntilAbort(init)
    if (text.includes('/api/workspace/points/by-turn')) {
      ledgerReads += 1
      await abortableGate(init.signal, ledgerGate)
      return Response.json({ success: true, data: { found: true, modelName: 'spark-x2.6-low' } })
    }
    throw new Error(`意外请求: ${text}`)
  }
  const lifetime = new AbortController()
  const handle = { ...routeHarness(fetch, dir), signal: lifetime.signal, routeProbeTimeoutMs: 15, routeDeferredDelaysMs: [0] }
  await loomySpec.checkRoute(handle, { force: true })
  assert.equal((await loomySpec.routeStatus(handle)).phase, 'ledger-pending')
  lifetime.abort()
  assert.ok(await waitFor(async () => (await loomySpec.routeStatus(handle)).phase === undefined), 'dispose 清 pending')
  releaseLedger()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal((await loomySpec.routeStatus(handle)).routeObservation.status, 'unknown', '中止后不得落结论')
  // 账号移除 + 重登（Cookie 变化）：查询前守卫即停，不查不写。
  const dir2 = await mkdtemp(join(tmpdir(), 'loomy-relogin-'))
  t.after(() => rm(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let present = true
  let current = { ...credential }
  const fetch2 = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/chat/completions')) return hangingUntilAbort(init)
    if (text.includes('/api/workspace/points/by-turn')) { ledgerReads += 1; return Response.json({ success: true, data: { found: true, modelName: 'spark-x2.6-low' } }) }
    throw new Error(`意外请求: ${text}`)
  }
  const handle2 = {
    ...routeHarness(fetch2, dir2), routeTimeoutMs: 15, routeDeferredDelaysMs: [30],
    getCredential: async () => current,
    isAccountPresent: async () => present,
  }
  const transport = await loomySpec.createTransport(handle2, { modelId: 'DeepSeek-V4.1-Flash' })
  await assert.rejects(transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{}' }, {
    model: { id: 'DeepSeek-V4.1-Flash', api: 'openai-completions' }, row: { protocol: 'openai-completions' }, request: {},
  }), error => error?.name === 'TimeoutError')
  const readsBefore = ledgerReads
  present = false
  current = { ...current, website_session: 'cookie-relogin' }
  assert.ok(await waitFor(async () => (await loomySpec.routeStatus(handle2)).phase === undefined))
  assert.equal(ledgerReads, readsBefore, '账号移除后不查')
  assert.equal((await loomySpec.routeStatus(handle2)).routeObservation, undefined, '重登不写旧证据，也不清既有结论')
})

test('缓存命中不动 pending；后台超时合并只换 turn 不续租；手测在跑时后台不种', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-merge-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const turnReads = []
  let ledgerReply = () => Response.json({ success: true, data: { found: false } })
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
    if (text.endsWith('/chat/completions')) return hangingUntilAbort(init)
    if (text.includes('/api/workspace/points/by-turn')) {
      const turnId = new URL(text).searchParams.get('turnId')
      turnReads.push(turnId)
      return ledgerReply()
    }
    throw new Error(`意外请求: ${text}`)
  }
  const context = { model: { id: 'DeepSeek-V4.1-Flash', api: 'openai-completions' }, row: { protocol: 'openai-completions' }, request: {} }
  const handle = { ...routeHarness(fetch, dir), routeTimeoutMs: 15, routeProbeTimeoutMs: 60, routeDeferredDelaysMs: [0, 40] }
  const transport = await loomySpec.createTransport(handle, { modelId: 'DeepSeek-V4.1-Flash' })
  await assert.rejects(transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{}' }, context), () => true)
  await waitFor(async () => turnReads.length === 1)
  // 第二次出站超时：合并进同一任务（换 turn，不刷新窗口，不立即追加 GET）。
  await assert.rejects(transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{}' }, context), () => true)
  assert.equal(turnReads.length, 1, '合并不立即追加 GET')
  ledgerReply = () => Response.json({ success: true, data: { found: true, modelName: 'spark-x2.6-low' } })
  assert.ok(await waitFor(async () => (await loomySpec.routeStatus(handle)).routeObservation?.status === 'restricted'))
  assert.equal(turnReads.length, 2)
  assert.notEqual(turnReads[0], turnReads[1], '合并后复查的是新 turn')
  // 缓存命中（非 force、35 分钟内已有结论）：不取消在途 pending。
  ledgerReply = () => Response.json({ success: true, data: { found: false } })
  await assert.rejects(transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{}' }, context), () => true)
  assert.equal((await loomySpec.routeStatus(handle)).phase, 'ledger-pending')
  const cached = await loomySpec.checkRoute(handle, {})
  assert.equal(cached.status, 'restricted', '35 分钟内缓存命中')
  assert.equal((await loomySpec.routeStatus(handle)).phase, 'ledger-pending', '缓存命中不动 pending')
  // 手测在跑时，后台超时不种任务。
  const dir2 = await mkdtemp(join(tmpdir(), 'loomy-manual-priority-'))
  t.after(() => rm(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let manualReads = 0
  const fetch2 = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/desktop/models')) return Response.json(probeCatalog)
    if (text.endsWith('/chat/completions')) return hangingUntilAbort(init)
    if (text.includes('/api/workspace/points/by-turn')) { manualReads += 1; return Response.json({ success: true, data: { found: false } }) }
    throw new Error(`意外请求: ${text}`)
  }
  const handle2 = { ...routeHarness(fetch2, dir2), routeTimeoutMs: 15, routeProbeTimeoutMs: 80, routeDeferredDelaysMs: [0, 30] }
  const checking = loomySpec.checkRoute(handle2, { force: true })
  assert.ok(await waitFor(async () => (await loomySpec.routeStatus(handle2)).phase === 'response'))
  const transport2 = await loomySpec.createTransport(handle2, { modelId: 'DeepSeek-V4.1-Flash' })
  await assert.rejects(transport2.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{}' }, context), () => true)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(manualReads, 0, '手测在跑，后台不种')
  await checking
  assert.equal((await loomySpec.routeStatus(handle2)).phase, 'ledger-pending', '手测超时后自己种')
})

test('重启只恢复磁盘结论与正常 TTL：新进程无假 pending', async t => {
  const dir1 = await mkdtemp(join(tmpdir(), 'loomy-restart-a-'))
  const dir2 = await mkdtemp(join(tmpdir(), 'loomy-restart-b-'))
  t.after(() => rm(dir1, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  t.after(() => rm(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  await writeFile(join(dir1, 'loomy-route-state.json'), JSON.stringify({
    version: 1,
    accounts: { 'loomy-route': { status: 'unknown', checkedAt: Date.now(), reason: 'probe-timeout' } },
    byUserId: {},
  }))
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/chat/completions')) return hangingUntilAbort(init)
    if (text.includes('/api/workspace/points/by-turn')) return Response.json({ success: true, data: { found: false } })
    throw new Error(`意外请求: ${text}`)
  }
  const lifetime = new AbortController()
  t.after(() => lifetime.abort())
  const handle = { ...routeHarness(fetch, dir1), signal: lifetime.signal, routeTimeoutMs: 15, routeDeferredDelaysMs: [50] }
  const transport = await loomySpec.createTransport(handle, { modelId: 'DeepSeek-V4.1-Flash' })
  await assert.rejects(transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{}' }, {
    model: { id: 'DeepSeek-V4.1-Flash', api: 'openai-completions' }, row: { protocol: 'openai-completions' }, request: {},
  }), () => true)
  assert.equal((await loomySpec.routeStatus(handle)).phase, 'ledger-pending')
  // 「重启」：同磁盘内容、新 stateDir 键 → 全新内存 store。
  await writeFile(join(dir2, 'loomy-route-state.json'), await readFile(join(dir1, 'loomy-route-state.json'), 'utf8'))
  const restarted = routeHarness(async () => { throw new Error('重启后不应发请求') }, dir2)
  assert.equal((await loomySpec.routeStatus(restarted)).phase, undefined, '无假 pending')
  assert.equal((await loomySpec.routeStatus(restarted)).routeObservation.status, 'unknown')
  assert.equal(await loomySpec.blockedRoute(restarted), undefined)
})
