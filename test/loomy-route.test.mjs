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
