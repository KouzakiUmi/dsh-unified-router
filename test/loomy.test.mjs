import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { loomySpec, parseLoomyModels, __testing } from '../lib/managed-providers/loomy.js'
import {
  ledgerModelFamily, modelFamilyOf, pickRouteRecord, ledgerSinceFloor, servedModelFromTurn, pointsConsumedOf,
} from '../lib/managed-providers/loomy-route.js'
import { publicResult } from '../lib/web-host.js'

const report = data => Response.json({ code: '000000', data })
const models = [
  { id: 'DeepSeek-V4.1-Flash', type: 'chat', name: 'DeepSeek Flash（x2.00）', context_length: 1048576,
    capabilities: { input_modalities: ['text', 'image'] }, reasoning_efforts: ['none', 'low', 'high', 'xhigh'] },
  { id: 'spark-x2.6', type: 'chat', name: 'Spark' },
  { id: 'image-test', type: 'image' },
]
const sse = (...items) => new Response(items.map(item => `data: ${typeof item === 'string' ? item : JSON.stringify(item)}\n\n`).join(''),
  { headers: { 'content-type': 'text/event-stream' } })

test('Loomy 目录只取聊天行，ID 大小写不改，倍率与档位按上游形状解析', () => {
  const rows = parseLoomyModels({ data: models })
  assert.deepEqual(rows.map(row => row.id), ['DeepSeek-V4.1-Flash', 'spark-x2.6'])
  assert.deepEqual(rows[0], { id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek Flash', context: 1048576,
    rate: 2, attachment: true, reasoning: false, efforts: ['off', 'low', 'high', 'xhigh'], defaultEffort: 'high' })
  assert.equal(rows[1].rate, null)
  const [withDefault] = parseLoomyModels([{ ...models[0], reasoning_efforts: ['low', 'medium', 'high'], default_reasoning_effort: 'medium' }])
  assert.equal(withDefault.defaultEffort, 'medium')
})

test('Loomy 目录过滤视频与生图模型（type 缺失时按词表识别）', () => {
  const rows = parseLoomyModels({ data: [
    ...models,
    { id: 'doubao-seedance-1-0-pro', type: 'chat', name: 'Seedance 1.0 Pro' },
    { id: 'seedance-1-lite', name: 'Seedance 1.0 Lite' },
    { id: 'doubao-seedream-5-lite', type: 'image', name: 'Doubao seedream 5 lite' },
    { id: 'wan2-video', type: 'chat', name: 'Wan 2 视频' },
  ] })
  assert.deepEqual(rows.map(row => row.id), ['DeepSeek-V4.1-Flash', 'spark-x2.6'])
})

test('Loomy 路由判定只认台账模型族，响应回显与旧记录都不作证据', () => {
  assert.equal(modelFamilyOf('deepseek-v4-flash-1017'), 'deepseek')
  assert.equal(modelFamilyOf('spark-x2.6-low'), 'spark')
  assert.equal(modelFamilyOf('auto'), undefined)
  assert.equal(ledgerModelFamily('spark-x2.6-low'), 'spark')
  assert.equal(ledgerModelFamily('Hy4-Flash'), 'hy4')
  assert.equal(ledgerModelFamily('hy4flash'), 'hy4')
  assert.equal(ledgerModelFamily(''), undefined)

  const since = 1_800_000_000_000
  // 最新一条带 modelName 的记录就是本次扣费；无 modelName 的签到记录跳过。
  assert.equal(pickRouteRecord([
    { modelName: '', createdAt: since + 3_000 },
    { modelName: 'deepseek-v4-flash-1017', createdAt: since + 2_000 },
  ], since), 'deepseek-v4-flash-1017')
  // 最新记录早于探测开始 → 本次请求没落账，不能拿旧记录当证据。
  assert.equal(pickRouteRecord([{ modelName: 'spark-x2.6-low', createdAt: Math.floor(since / 1000) - 60 }], since), null)
  // 秒级时间戳归一后比较：早于探测开始（同一秒内也不算，留了 1s 容差）→ 不算证据。
  assert.equal(pickRouteRecord([{ modelName: 'spark-x2.6-low', createdAt: Math.floor(since / 1000) - 5 }], since), null)
  // 归一后不早于探测开始 → 算本次落账。
  assert.equal(pickRouteRecord([{ modelName: 'deepseek-v4-flash-1017', createdAt: 1_800_000_000 }], since), 'deepseek-v4-flash-1017')
  // 时间不可解析时退回按上游顺序取第一条。
  assert.equal(pickRouteRecord([{ modelName: 'glm-5.3-flash' }], since), null)
  assert.equal(pickRouteRecord([], since), null)
  const unrelated = { modelName: 'spark-x2.6-low', createdAt: since + 3_000 }
  const tied = { modelName: 'Hy4-Flash', createdAt: since / 1000, turnId: 'msg-fixture' }
  assert.equal(pickRouteRecord([unrelated, tied], since, 'msg-fixture'), 'Hy4-Flash')
  assert.equal(pickRouteRecord([unrelated], since, 'msg-fixture'), null)
  assert.equal(pickRouteRecord([tied], 'invalid', 'msg-fixture'), null)
})

test('Loomy 台账时间：毫秒 since 与秒级 createdAt 的比较不能把刚落账判成未落账', () => {
  // 回归：线上实测 `createdAt` 是 epoch 秒（如 1795885490），而探测侧拿到的是毫秒。
  // 直接 `at >= since` 会让归一后的秒级整点**永远小于**毫秒尾数 → 检测恒为 unknown。
  const sinceMs = 1_795_987_400_651
  assert.equal(ledgerSinceFloor(sinceMs), Math.floor(sinceMs / 1000) * 1000 - 1000)
  // 同一秒内落账：必须被认成「本次」。
  assert.equal(pickRouteRecord([
    { modelName: 'spark-x2.6-low', createdAt: Math.floor(sinceMs / 1000) },
  ], sinceMs), 'spark-x2.6-low')
  // 明显更早的旧记录：仍然不算证据。
  assert.equal(pickRouteRecord([
    { modelName: 'deepseek-v4-flash-1017', createdAt: Math.floor(sinceMs / 1000) - 3600 },
  ], sinceMs), null)
})

test('Loomy by-turn 回执解析：只认 found:true 且 modelName 非空', () => {
  assert.equal(servedModelFromTurn({ data: { found: true, modelName: 'spark-x2.6-low' } }), 'spark-x2.6-low')
  assert.equal(servedModelFromTurn({ data: { found: false, modelName: 'x' } }), undefined)
  assert.equal(servedModelFromTurn({ data: { found: true, modelName: '   ' } }), undefined)
  assert.equal(servedModelFromTurn({ code: '100001' }), undefined)
  assert.equal(servedModelFromTurn(null), undefined)
  assert.equal(pointsConsumedOf({ data: { points_consumed: 1 } }), 1)
  assert.equal(pointsConsumedOf({ data: { points_consumed: 0 } }), 0)
  assert.equal(pointsConsumedOf({}), undefined)
})

test('Loomy 后台目录同步选择器，空目录持久化且不会复活历史模型', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-catalog-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const secrets = new Map()
  let catalog = () => report(models)
  let registered = []
  const host = { credentials: {
    resolve: async ref => secrets.has(ref) ? { value: secrets.get(ref) } : null,
    set: async (ref, value) => { secrets.set(ref, value) },
  }, llm: { registerAdapter(_ids, adapter) { registered = adapter.ids; return () => { registered = [] } } } }
  const create = () => createManagedChannelManager(host, loomySpec, {
    catalogFile: join(dir, 'catalog.json'), stateFile: join(dir, 'state.json'),
    modelSettingsFile: join(dir, 'models.json'),
    createAdapter: async ({ rows }) => ({ ids: rows.map(row => row.id) }),
    fetch: async () => catalog(),
  })
  let manager = create()
  t.after(() => manager.dispose())
  const call = (method, payload) => manager.call(`managed.${method}`, { provider: 'loomy', ...payload })
  await call('importCredential', { credential: 'fixture-session' })
  await call('setEnabled', { enabled: true })
  assert.ok(registered.includes(models[0].id))
  catalog = () => report(models.slice(1))
  await manager.invalidate()
  assert.deepEqual((await call('models')).models.map(row => row.id), ['spark-x2.6'])
  assert.deepEqual(registered, ['spark-x2.6'])
  catalog = () => report([])
  await manager.invalidate()
  assert.deepEqual(await call('models'), { provider: 'loomy', models: [], source: 'remote' })
  assert.deepEqual(registered, [])
  manager.dispose()
  catalog = () => new Response(null, { status: 503 })
  manager = create()
  assert.deepEqual(await call('models'), { provider: 'loomy', models: [], source: 'cached' })
  assert.deepEqual(registered, [])
  catalog = () => report(models)
  await call('refreshModels')
  assert.ok(registered.includes(models[0].id))
})

test('Loomy 账号显式导入旧引用，提供方默认关闭，检测路由发最小探测并按台账模型族判定', async t => {
  const secrets = new Map([['LOOMY_ACCOUNT_AABBCC', '{"access_token":"fixture-loomy"}']])
  const host = { credentials: {
    resolve: async ref => secrets.has(ref) ? { value: secrets.get(ref) } : null,
    set: async (ref, value) => secrets.set(ref, value),
  }, llm: { registerAdapter() { assert.fail('关闭时不应注册') } } }
  const calls = []
  const probes = []
  let listing = () => report(models)
  // 权威判据：`by-turn` 按本次探测的 turnId 回捞实际服务模型。
  let served = () => 'deepseek-v4-flash-1017'
  // 让 by-turn 直接返回一个异常响应（模拟限流 / 会话失效）。
  let bypass = null
  let probeAt = 0
  // 台账兜底（by-turn 无结论时才读）。
  let usage = () => report({ balance: 30, dailyBalance: 70, list: [] })
  // 零积分会话探针（`/user/identity`）。
  let identity = () => report({ isInternal: false, currentTeamId: '', teams: [] })
  const manager = createManagedChannelManager(host, loomySpec, { fetch: async (input, init) => {
    assert.equal(init.redirect, 'error')
    const url = new URL(input)
    const route = url.pathname
    calls.push(url.pathname + url.search)
    if (route.endsWith('/chat/completions')) {
      probeAt = Date.now()
      probes.push({ body: JSON.parse(init.body), headers: init.headers })
      return sse({ model: 'DeepSeek-V4.1-Flash', choices: [] })
    }
    // 零积分会话探针：客户端口径同样只发 token。
    if (route.endsWith('/user/identity')) return identity()
    // 业务端点按客户端口径：只发 token，不发 Authorization / UA。
    assert.equal(init.headers.token, 'fixture-loomy')
    assert.equal(init.headers.Authorization, undefined)
    assert.equal(init.headers['User-Agent'], undefined)
    if (route.endsWith('/points/by-turn')) {
      if (bypass) return bypass()
      assert.ok(url.searchParams.get('turnId'), 'by-turn 必须带本次探测的 turnId')
      return report({ found: true, modelName: served(), points_consumed: 1 })
    }
    return route.endsWith('/models') ? listing() : usage()
  } })
  t.after(() => manager.dispose())
  const invoke = (method, payload) => manager.call(`managed.${method}`, { provider: 'loomy', ...payload })
  assert.equal((await invoke('snapshot')).enabled, false)
  await assert.rejects(invoke('importCredential', { credential: 'ref:OTHER_CHANNEL_KEY' }))
  assert.equal(calls.length, 0)
  const { id: accountId, registered } = await invoke('importCredential', { credential: 'ref:LOOMY_ACCOUNT_AABBCC' })
  assert.equal(registered, false)
  assert.ok(secrets.has('LOOMY_ACCOUNT_AABBCC'), '旧引用保持原样')
  calls.length = 0
  const check = async () => (await invoke('routeCheck', { accountId })).routeObservation.status
  assert.equal(await check(), 'ready')
  // 目录 → 零积分会话探针 → 最小探测 → by-turn（不再赌 `points/records` 的副本新鲜度）。
  const probeTurn = probes.at(-1).headers.get('turnid')
  assert.equal(probes.at(-1).headers.get('msgid'), probeTurn)
  assert.deepEqual(calls, ['/api/v1/models', '/api/v1/user/identity', '/api/v1/chat/completions',
    `/api/v1/points/by-turn?turnId=${probeTurn}`])
  // 探测是最小请求：max_tokens=1，且按官方客户端形态带齐防风控头。
  const probe = probes.at(-1)
  // 出站 id 用目录里的原样大小写，不用小写常量。
  assert.equal(probe.body.model, 'DeepSeek-V4.1-Flash')
  assert.equal(probe.body.max_tokens, 1)
  assert.equal(probe.headers.get('loomy-version'), '0.9.39')
  assert.match(probe.headers.get('traceparent'), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  assert.equal(probe.headers.get('x-session-affinity'), null, 'chat 不发 X-Session-Affinity')
  const snapshot = publicResult('managed.snapshot', await invoke('snapshot'))
  assert.equal(snapshot.accounts[0].balance, 100)
  assert.equal(snapshot.accounts[0].routeObservation.status, 'ready')
  const beforeDelayed = probes.length
  // by-turn 立刻给出结论时，不再补查台账、也不重复扣点探测。
  // （额度读取自己会打 `points/records?pageSize=1`，所以只统计本轮检测新增的调用。）
  const callsBeforeCheck = calls.length
  assert.equal(await check(), 'ready')
  assert.equal(calls.slice(callsBeforeCheck).filter(path => path.startsWith('/api/v1/points/records')).length, 0,
    'by-turn 命中时不该再读台账副本')
  assert.equal(probes.length - beforeDelayed, 1, 'by-turn 命中时不重复扣点探测')
  assert.doesNotMatch(JSON.stringify(snapshot), /fixture-loomy|spark-x2\.6-low|LOOMY_ACCOUNT_AABBCC/)
  // 会话探针报失效 → 直接定论，**不花积分**发最小探测。
  {
    const before = probes.length
    identity = () => Response.json({ code: '100002', desc: '登录已失效' })
    assert.equal(await check(), 'expired')
    assert.equal(probes.length, before, '会话已失效时不得再发付费探测')
    identity = () => report({ isInternal: false, currentTeamId: '', teams: [] })
  }
  // 实际服务是 spark 族 → 判受限（响应回显谎报请求的模型名，不能作为判据）。
  listing = () => report(models)
  served = () => 'spark-x2.6-low'
  assert.equal(await check(), 'restricted')
  served = () => 'Hy4-Flash'
  assert.equal(await check(), 'restricted')
  served = () => 'deepseek-v4-flash-1017'
  listing = () => report(models.slice(1))
  assert.equal(await check(), 'catalog-missing')
  listing = () => new Response('forbidden', { status: 403 })
  assert.equal(await check(), 'unknown')
  listing = () => Response.json({ code: '020002' })
  usage = () => Response.json({ code: '020002' })
  assert.equal(await check(), 'expired')
  listing = () => report(models)
  usage = () => report({ balance: 30, dailyBalance: 70, list: [] })
  // by-turn 自己 429 → 判限流（此时不落到台账兜底）。
  served = null
  bypass = () => new Response(null, { status: 429 })
  assert.equal(await check(), 'rate-limited')
  // 台账副本缺 ID 时不能拿同一时间的其他调用做路由结论。
  bypass = () => new Response(null, { status: 404 })
  usage = () => report({ list: [{ modelName: 'Hy4-Flash', createdAt: Math.floor(probeAt / 1000) }] })
  assert.equal(await check(), 'unknown')
  usage = () => report({ list: [{ modelName: 'Hy4-Flash', createdAt: Math.floor(probeAt / 1000),
    turnId: probes.at(-1).headers.get('turnid') }] })
  assert.equal(await check(), 'restricted')
  const callsBeforeRateLimit = probes.length
  identity = () => new Response(null, { status: 429 })
  assert.equal(await check(), 'rate-limited')
  assert.equal(probes.length, callsBeforeRateLimit, '会话检查明确限流不能发送探测')
  served = () => 'deepseek-v4-flash-1017'
  bypass = null
  const aborted = AbortSignal.abort()
  await assert.rejects(manager.call('managed.routeCheck', { provider: 'loomy', accountId }, aborted), { name: 'AbortError' })
})

test('Loomy normal chat finishes without waiting for ledger; examines its own turn and never sends a probe', async () => {
  const url = loomySpec.baseUrl + '/chat/completions'
  const calls = []
  let releaseChat, releaseLedger, sentTurn
  const chatGate = new Promise(resolve => { releaseChat = resolve })
  const ledgerGate = new Promise(resolve => { releaseLedger = resolve })
  const chatSignal = new AbortController()
  const credential = { session: 'fixture-passive' }
  const handle = { transportScope: {}, getCredential: async () => credential,
    fetch: async (input, init) => {
      const parsed = new URL(input)
      calls.push([parsed.pathname, init.method ?? 'GET'])
      if (parsed.pathname.endsWith('/chat/completions')) {
        sentTurn = init.headers.get('turnid')
        assert.equal(init.headers.get('msgid'), sentTurn)
        await chatGate
        return sse({ model: 'DeepSeek-V4.1-Flash', choices: [{ delta: { content: 'reply' }, finish_reason: 'stop' }] }, '[DONE]')
      }
      assert.ok(parsed.pathname.endsWith('/points/by-turn'))
      assert.equal(parsed.searchParams.get('turnId'), sentTurn)
      await ledgerGate
      return report({ found: true, modelName: 'Hy4-Flash' })
    } }
  const transport = await loomySpec.createTransport(handle, { modelId: 'DeepSeek-V4.1-Flash' })
  const reply = transport.fetch(url, { method: 'POST', signal: chatSignal.signal })
  assert.equal((await loomySpec.routeStatus(handle)).phase, 'response')
  releaseChat()
  try {
    assert.match(await (await reply).text(), /reply/)
    assert.equal((await loomySpec.routeStatus(handle)).phase, 'ledger')
    chatSignal.abort() // The user request has ended; the read-only job must finish.
  } finally { releaseLedger() }
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.map(([path, method]) => [path.split('/').at(-1), method]), [['completions', 'POST'], ['by-turn', 'GET']])
  assert.equal((await loomySpec.routeStatus(handle)).routeObservation.status, 'restricted')
  assert.equal((await loomySpec.blockedRoute(handle)).status, 'restricted')
  assert.equal((await loomySpec.routeStatus(handle)).phase, undefined)
})

test('Loomy passive lookup timeout/unavailable stays unknown, not a route block', async () => {
  const url = loomySpec.baseUrl + '/chat/completions'
  let chats = 0, reads = 0
  const handle = { transportScope: {}, getCredential: async () => ({ session: 'fixture' }), fetch: async (input) => {
    if (String(input) === url) { chats++; return sse({ choices: [{ delta: { content: 'reply' }, finish_reason: 'stop' }] }, '[DONE]') }
    reads++
    return new Response(null, { status: 401 })
  } }
  const transport = await loomySpec.createTransport(handle, { modelId: 'DeepSeek-V4.1-Flash' })
  assert.match(await (await transport.fetch(url)).text(), /reply/)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await loomySpec.routeStatus(handle)).phase, undefined)
  assert.equal((await loomySpec.routeStatus(handle)).routeObservation.status, 'unknown')
  assert.equal(await loomySpec.blockedRoute(handle), undefined)
  await (await transport.fetch(url)).text()
  assert.equal(chats, 2)
  assert.equal(reads, 1, 'the account cooldown suppresses a second read, not the chat')
})

test('Loomy never attributes an auto, truncated or failed chat; route progress has a strict wire projection', async () => {
  const url = loomySpec.baseUrl + '/chat/completions'
  const sample = [
    ['auto', sse({ choices: [{ finish_reason: 'stop' }] }, '[DONE]')],
    ['DeepSeek-V4.1-Flash', sse({ choices: [{ delta: { content: 'cut' } }] })],
    ['DeepSeek-V4.1-Flash', sse({ code: 'something_else' }, '[DONE]')],
  ]
  for (const [modelId, response] of sample) {
    const handle = { transportScope: {}, getCredential: async () => ({ session: 'fixture' }), fetch: async input => {
      assert.equal(String(input), url)
      return response
    } }
    const transport = await loomySpec.createTransport(handle, { modelId })
    await (await transport.fetch(url)).text()
    assert.equal((await loomySpec.routeStatus(handle)).phase, undefined)
  }
  assert.deepEqual(publicResult('managed.routeStatus', { accounts: [
    { accountId: 'loomy-a', phase: 'ledger', turnId: 'private' },
    { accountId: 'loomy-b', phase: 'invalid', routeObservation: { status: 'ready', checkedAt: 1, upstream: 'private' } },
  ] }), { accounts: [
    { accountId: 'loomy-a', phase: 'ledger' },
    { accountId: 'loomy-b', routeObservation: { status: 'ready', checkedAt: 1 } },
  ] })
})

test('Loomy 流只拦截已知模型族不符，后续暂缓同一凭据且不再出站', async () => {
  const base = `${loomySpec.baseUrl}/chat/completions`
  let outbound = 0
  const handle = { transportScope: {}, getCredential: async () => ({ session: 'fixture-loomy' }),
    fetch: async (url, init) => {
      outbound++
      assert.equal(String(url), base)
      assert.equal(init.headers.get('authorization'), 'Bearer fixture-loomy')
      assert.equal(init.headers.get('content-type'), 'application/json')
      assert.equal(init.redirect, 'error')
      return sse({ model: 'DeepSeek-V4.1-Flash', choices: [] }, 'spark-x2.6-low',
        { choices: [{ delta: { content: '不能进入结果' } }] }, '[DONE]')
    } }
  const transport = await loomySpec.createTransport(handle, { modelId: 'DeepSeek-V4.1-Flash' })
  const response = await transport.fetch(base, { method: 'POST', body: '{}' })
  const result = await response.text()
  assert.match(result, /不同模型族/)
  assert.doesNotMatch(result, /不能进入结果|fixture-loomy|spark-x2.6-low/)
  assert.equal((await transport.fetch(base, { method: 'POST' })).status, 403)
  assert.equal(outbound, 1)
  const automatic = await loomySpec.createTransport({ ...handle, transportScope: {} }, { modelId: 'auto' })
  assert.match(await (await automatic.fetch(base)).text(), /不能进入结果/)
  assert.equal(loomySpec.retryRateLimited, true)
})

test('Loomy 暂缓期间不发探测，期满后检测才发一次最小探测并按台账判定', async () => {
  let now = 1_800_000_000_000
  const original = Date.now
  Date.now = () => now
  try {
    const base = `${loomySpec.baseUrl}/chat/completions`
    const calls = []
    let modelName = 'deepseek-v4-flash-1017'
    let probe
    const handle = { transportScope: {}, getCredential: async () => ({ session: 'fixture' }),
      fetch: async (url, init) => {
        const path = new URL(url).pathname
        calls.push(path)
        if (path.endsWith('/models')) return report(models)
        if (path.endsWith('/points/by-turn')) return new Response(null, { status: 404 })
        if (path.endsWith('/points/records')) return report({ availableBalance: 100, list: [{ modelName, ...probe }] })
        if (path.endsWith('/chat/completions')) {
          probe = { turnId: init.headers.get('turnid'), createdAt: Math.floor(now / 1000) }
          now += 25_000 // upstream first event after the charge's recorded start time
        }
        return sse({ model: 'Spark-X2.6', choices: [] })
      } }
    const transport = await loomySpec.createTransport(handle, { modelId: 'DeepSeek-V4.1-Flash' })
    await (await transport.fetch(base)).text()
    now += 24 * 60 * 60_000
    assert.equal((await loomySpec.checkRoute(handle, {})).status, 'restricted')
    assert.equal((await transport.fetch(base)).status, 403)
    assert.equal(calls.filter(path => path.endsWith('/chat/completions')).length, 1, '暂缓期间不发探测')
    now += 2 * 24 * 60 * 60_000
    assert.equal((await loomySpec.checkRoute(handle, {})).status, 'ready')
    assert.equal(calls.filter(path => path.endsWith('/chat/completions')).length, 2, '期满后才发最小探测')
    // 台账记的是 spark 族 → 判受限，即使响应回显请求的模型名。
    modelName = 'spark-x2.6-low'
    assert.equal((await loomySpec.checkRoute(handle, {})).status, 'restricted')
  } finally { Date.now = original }
})

test('Loomy 推理请求按官方客户端形态构建（防风控）', () => {
  const body = __testing.buildChatBody({ model: 'spark-x2.6', messages: [{ role: 'user', content: '你好' }],
    max_tokens: 1000, reasoning_effort: 'xhigh', temperature: 0.5, tools: [{ type: 'function', function: { name: 'f' } }] })
  assert.equal(body.$comment, '双写约束：下方 prompt 字面必须与 src/data/builtin-souls.js 的 BUILTIN_SOULS[id=loomy].prompt 完全一致。本文件是 bootstrap fallback，运行时以 BUILTIN_SOULS 注入为准；任何修改需两处同步。')
  assert.equal(body.stream, true)
  assert.deepEqual(body.stream_options, { include_usage: true })
  assert.equal(body.max_tokens, 1000)
  assert.equal(body.reasoning_effort, 'xhigh')
  assert.equal(body.tool_choice, 'auto')
  assert.equal(body.temperature, 0.5)

  const off = __testing.buildChatBody({ reasoning_effort: 'off' })
  assert.equal(off.reasoning_effort, 'none')
  assert.equal(off.max_tokens, 32_768)
  const explicit = __testing.buildChatBody({ tool_choice: 'none', tools: [{ type: 'function' }], reasoning_effort: 'low' }, 'high')
  assert.equal(Object.hasOwn(explicit, 'tools'), false)
  assert.equal(Object.hasOwn(explicit, 'tool_choice'), false)
  assert.equal(explicit.reasoning_effort, 'high')
  assert.equal(__testing.privateEffortFor('minimal'), 'low')
  assert.equal(__testing.privateEffortFor('max'), 'xhigh')

  const h1 = __testing.chatHeaders({ access_token: 'sess' })
  const h2 = __testing.chatHeaders({ access_token: 'sess' })
  assert.match(h1.get('traceparent'), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  assert.notEqual(h1.get('traceparent'), h2.get('traceparent'), 'traceparent 每次请求都要新生成')
  // 客户端每轮 requestContext 都新铸 ChatId（`chat-<uuid>`），不是按账号固定的值。
  assert.notEqual(h1.get('chatid'), h2.get('chatid'), 'ChatId 每请求新建')
  assert.match(h1.get('chatid'), /^chat-[0-9a-f-]{36}$/)
  assert.equal(h1.get('msgid'), h1.get('turnid'))
  assert.notEqual(h1.get('msgid'), h2.get('msgid'))
  // 客户端 chat 链路不发 X-Session-Affinity（那个头属于账号网关）。
  assert.equal(h1.get('x-session-affinity'), null)
  assert.equal(h1.get('authorization'), 'Bearer sess')
  assert.equal(h1.get('token'), 'sess')
  // chat 的 UA 是内嵌 opencode(Bun) 运行时那一串，不是账号网关的 Electron UA。
  assert.equal(h1.get('user-agent'), 'opencode/1.14.22 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.13')
  assert.equal(h1.get('loomy-version'), '0.9.39')
  assert.equal(h1.get('x-loomy-request-purpose'), 'chat.message')
  assert.equal(h1.get('invokeorigin'), 'user')
  assert.equal(h1.get('accept'), 'application/json')

  // 路由检测要拿 TurnId 回查 by-turn，允许调用方指定。
  const pinned = __testing.chatHeaders({ access_token: 'sess' }, { turnId: 'turn-known' })
  assert.equal(pinned.get('turnid'), 'turn-known')
})

test('Loomy 微信扫码登录：本地页面轮询拿到 code 后返回 14 天凭据', async () => {
  const jpeg = new Uint8Array(256)
  jpeg[0] = 0xff; jpeg[1] = 0xd8; jpeg[2] = 0xff
  let opened = ''
  let loginUrl = ''
  __testing.setOpenLoginBrowser(url => { opened = url })
  try {
    const fetchImpl = async (url) => {
      const text = String(url)
      if (text.startsWith('https://open.weixin.qq.com/connect/qrconnect')) {
        return new Response('<img src="/connect/qrcode/TESTUUID123456">')
      }
      if (text.startsWith('https://open.weixin.qq.com/connect/qrcode/')) {
        return new Response(jpeg, { headers: { 'content-type': 'image/jpeg' } })
      }
      if (text.startsWith('https://long.open.weixin.qq.com/')) {
        return new Response("wx_errcode=405; wx_code='wx-code-1'")
      }
      if (text.includes('/login/thirdAccount/bind/auth')) {
        return Response.json({ code: '000000', data: { rcode: 'rcode-1', bind: 1, nickname: '微信用户' } })
      }
      if (text.includes('/login/thirdAccount/bind/skip')) {
        return Response.json({ code: '000000', data: { session: 'session-abc', userid: '123456789012345678' } })
      }
      throw new Error(`意外的请求: ${text}`)
    }
    const pending = loomySpec.loginWithBrowser({ fetch: fetchImpl, signal: new AbortController().signal, onUrl: url => { loginUrl = url } })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(opened, loginUrl)
    assert.match(loginUrl, /^http:\/\/127\.0\.0\.1:\d+\/wechat\/qr$/)
    const page = await fetch(loginUrl)
    assert.match(await page.text(), /微信扫码/)
    const poll = await (await fetch(new URL('/wechat/poll', loginUrl))).json()
    assert.equal(poll.status, 'done')
    const result = await pending
    assert.equal(result.uid, '123456789012345678')
    assert.equal(result.name, '微信用户')
    assert.equal(result.credential.access_token, 'session-abc')
    assert.equal(result.credential.userid, '123456789012345678')
    assert.ok(Number(result.credential.expires_at) > Date.now() + 13 * 24 * 3_600_000)
  } finally {
    __testing.setOpenLoginBrowser(() => {})
  }
})

test('Loomy 本地登录页支持手机验证码直接登录', async () => {
  const jpeg = new Uint8Array(256)
  jpeg[0] = 0xff; jpeg[1] = 0xd8; jpeg[2] = 0xff
  let loginUrl = ''
  __testing.setOpenLoginBrowser(() => {})
  try {
    const fetchImpl = async (url) => {
      const text = String(url)
      if (text.startsWith('https://open.weixin.qq.com/connect/qrconnect')) {
        return new Response('<img src="/connect/qrcode/TESTUUID123456">')
      }
      if (text.startsWith('https://open.weixin.qq.com/connect/qrcode/')) {
        return new Response(jpeg, { headers: { 'content-type': 'image/jpeg' } })
      }
      if (text.startsWith('https://long.open.weixin.qq.com/')) {
        return new Response('wx_errcode=408')
      }
      if (text.includes('/login/phone/sendMsgCode')) {
        return Response.json({ code: '000000', data: { msgid: 'sms-1' } })
      }
      if (text.includes('/login/phone/checkCode')) {
        return Response.json({ code: '000000', data: { session: 'session-sms', userid: '87654321' } })
      }
      throw new Error(`意外的请求: ${text}`)
    }
    const pending = loomySpec.loginWithBrowser({ fetch: fetchImpl, signal: new AbortController().signal, onUrl: url => { loginUrl = url } })
    await new Promise(resolve => setImmediate(resolve))
    await fetch(loginUrl)
    const post = (payload) => fetch(new URL('/wechat/complete', loginUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(response => response.json())
    assert.equal((await post({ action: 'send_login_sms', phone: '13800138000' })).ok, true)
    const verified = await post({ action: 'verify_login_sms', phone: '13800138000', code: '123456' })
    assert.equal(verified.done, true)
    const result = await pending
    assert.equal(result.credential.access_token, 'session-sms')
    assert.equal(result.credential.userid, '87654321')
    assert.equal(result.credential.phone, '13800138000')
  } finally {
    __testing.setOpenLoginBrowser(() => {})
  }
})

test('Loomy 粘贴凭据需通过上游校验，失效凭据被拒绝', async () => {
  let seenHeaders
  const invalid = await loomySpec.parseCredential('{"access_token":"bad"}', {
    fetch: async () => Response.json({ code: '100002', desc: '缺少 token' }),
  })
  assert.equal(invalid, null)

  const valid = await loomySpec.parseCredential('{"access_token":"good","userid":"u1","nickname":"测试"}', {
    fetch: async (url, init) => {
      seenHeaders = init.headers
      return report(models)
    },
  })
  assert.equal(valid.uid, 'u1')
  assert.equal(valid.name, '测试')
  assert.equal(seenHeaders.token, 'good')
  // 目录请求按客户端 `authMode: 'token'`：只发 token，不发 Authorization / UA。
  assert.equal(seenHeaders.Authorization, undefined)
  assert.equal(seenHeaders['User-Agent'], undefined)
  assert.equal(seenHeaders.Accept, 'application/json')
})

test('Loomy 会话过期后不再请求上游并标记需重新登录', async () => {
  let calls = 0
  const expired = { access_token: 'old', userid: 'u1', expires_at: String(Date.now() - 1_000) }
  const usage = await loomySpec.fetchUsage({
    entry: { id: 'loomy-aaaaaaaa' }, transportScope: {},
    fetch: async () => { calls += 1; throw new Error('不应请求上游') },
    getCredential: async () => expired,
  }, {})
  assert.deepEqual(usage, { signedIn: false, error: 'auth_expired' })
  assert.equal((await loomySpec.fetchModels({
    entry: { id: 'loomy-aaaaaaaa' }, transportScope: {},
    fetch: async () => { calls += 1; throw new Error('不应请求上游') },
    getCredential: async () => expired,
  }, {})), null)
  const transport = await loomySpec.createTransport({
    entry: { id: 'loomy-aaaaaaaa' }, transportScope: {},
    fetch: async () => { calls += 1; throw new Error('不应请求上游') },
    getCredential: async () => expired,
  }, { modelId: 'DeepSeek-V4.1-Flash' })
  const resp = await transport.fetch(`${loomySpec.baseUrl}/chat/completions`, { method: 'POST', body: '{}' })
  assert.equal(resp.status, 401)
  assert.equal(calls, 0)

  // 标准 HTTP 401（无业务码）也应判为会话过期。
  const usage401 = await loomySpec.fetchUsage({
    entry: { id: 'loomy-bbbbbbbb' }, transportScope: {},
    fetch: async () => new Response('unauthorized', { status: 401 }),
    getCredential: async () => ({ access_token: 'tok-401', userid: 'u2' }),
  }, {})
  assert.equal(usage401.signedIn, false)
  assert.equal(usage401.error, 'auth_expired')
})

test('Loomy 选号前的路由闸：受限账号按开关跳过，关闭后仍参与（403 由出站兜底）', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-route-guard-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const secrets = new Map([
    ['LOOMY_ACCOUNT_AAA1', '{"access_token":"fixture-a"}'],
    ['LOOMY_ACCOUNT_BBB2', '{"access_token":"fixture-b"}'],
  ])
  const host = {
    credentials: {
      resolve: async ref => secrets.has(ref) ? { value: secrets.get(ref) } : null,
      set: async (ref, value) => secrets.set(ref, value),
    },
    llm: { registerAdapter: () => () => {}, emitAdaptersUpdated() {} },
  }
  // 台账把 b 账号判成 spark 族（上游改路由），a 账号正常。
  const served = []
  let avoid = true
  let capturedSelect = null
  // 业务端点给的是普通对象头、推理给的是 Headers 实例，两种都要能取到 token。
  const tokenOf = headers => (typeof headers?.get === 'function' ? headers.get('token') : headers?.token)
  const fakeFetch = async (input, init) => {
    const route = new URL(input).pathname
    const token = tokenOf(init?.headers)
    if (route.endsWith('/models')) return report(models)
    if (route.endsWith('/chat/completions')) {
      served.push(token)
      return sse({ model: 'DeepSeek-V4.1-Flash', choices: [] })
    }
    const modelName = token === 'fixture-b' ? 'spark-x2.6-low' : 'deepseek-v4-flash-1017'
    if (route.endsWith('/points/by-turn')) return report({ found: true, modelName })
    return report({ availableBalance: 100, list: [{ modelName, createdAt: Date.now() }] })
  }
  const manager = createManagedChannelManager(host, loomySpec, {
    stateFile: join(dir, 'state.json'),
    catalogFile: join(dir, 'catalog.json'),
    modelSettingsFile: join(dir, 'models.json'),
    avoidRestrictedRoute: () => avoid,
    createAdapter: async ({ providerId, selectTransport }) => {
      capturedSelect = selectTransport
      return { providerIds: [providerId], adapter: { id: providerId } }
    },
    fetch: fakeFetch,
  })
  t.after(() => manager.dispose())
  const invoke = (method, payload) => manager.call(`managed.${method}`, { provider: 'loomy', ...payload })
  const a = await invoke('importCredential', { credential: 'ref:LOOMY_ACCOUNT_AAA1' })
  const b = await invoke('importCredential', { credential: 'ref:LOOMY_ACCOUNT_BBB2' })
  await invoke('setEnabled', { enabled: true })

  // 先给 b 留下「受限」观察（台账记的是 spark 族）。
  assert.equal((await invoke('routeCheck', { accountId: b.id })).routeObservation.status, 'restricted')

  // 路由闸本身：同一凭据的 transportScope 复用（与 makeAccountHandle 一致）才看得到暂缓标记。
  const scope = {}
  const handleFor = token => ({ transportScope: scope, getCredential: async () => ({ access_token: token }), fetch: fakeFetch })
  assert.equal((await loomySpec.checkRoute(handleFor('fixture-b'), {})).status, 'restricted')
  assert.equal((await loomySpec.blockedRoute(handleFor('fixture-b')))?.status, 'restricted')
  assert.equal(await loomySpec.blockedRoute(handleFor('fixture-a')), undefined)

  // 开关打开：受限账号被跳过，请求落在 a 上。
  const first = await capturedSelect('DeepSeek-V4.1-Flash', {})
  assert.equal(first.accountId, a.id)
  const okResponse = await first.fetch(`${loomySpec.baseUrl}/chat/completions`, { method: 'POST', body: '{}' })
  assert.equal(okResponse.status, 200)
  assert.equal(served.at(-1), 'fixture-a')

  // 开关关闭：受限账号重新参与选号（这里移除 a，让 b 成为唯一候选），
  // 出站时由 createTransport 的 403 兜底 —— 不静默成功，也不假装已避开。
  avoid = false
  await invoke('logout', { accountId: a.id })
  const second = await capturedSelect('DeepSeek-V4.1-Flash', {})
  assert.equal(second.accountId, b.id)
  const blocked = await second.fetch(`${loomySpec.baseUrl}/chat/completions`, { method: 'POST', body: '{}' })
  assert.equal(blocked.status, 403)
  assert.equal(served.at(-1), 'fixture-a', '受限账号没有真的出站')
})

test('Loomy 手动重测（force）重新取证：暂缓期内不重复探测，通过后清掉标记回到自动选号', async () => {
  const scope = {}
  let ledger = 'spark-x2.6-low'
  const handle = {
    transportScope: scope,
    getCredential: async () => ({ access_token: 'fixture-loomy' }),
    fetch: async input => {
      const path = new URL(input).pathname
      if (path.endsWith('/models')) return report(models)
      if (path.endsWith('/chat/completions')) return sse({ model: 'DeepSeek-V4.1-Flash', choices: [] })
      if (path.endsWith('/points/by-turn')) return report({ found: true, modelName: ledger })
      return report({ availableBalance: 10, list: [{ modelName: ledger, createdAt: Date.now() }] })
    },
  }
  assert.equal((await loomySpec.checkRoute(handle, {})).status, 'restricted')
  assert.equal((await loomySpec.blockedRoute(handle))?.status, 'restricted')
  // 暂缓期内（非 force）直接回缓存结论，不再发最小探测。
  assert.equal((await loomySpec.checkRoute(handle, {})).status, 'restricted')
  // 设置页的「重测异常」带 force：重新取证；台账恢复正常即清掉暂缓标记。
  ledger = 'deepseek-v4-flash-1017'
  assert.equal((await loomySpec.checkRoute(handle, { force: true })).status, 'ready')
  assert.equal(await loomySpec.blockedRoute(handle), undefined, '重测通过必须回到自动选号')
})

test('Loomy 未配置凭据与会话过期分别报告，均不请求上游', async () => {
  const missing = { getCredential: async () => null, fetch: async () => assert.fail('不应出站') }
  assert.equal((await loomySpec.checkRoute(missing, {})).status, 'missing-credential')
  assert.equal(await loomySpec.blockedRoute(missing), undefined)
  assert.equal(publicResult('managed.routeCheck', {
    accountId: 'loomy-aaaaaaaa', routeObservation: await loomySpec.checkRoute(missing, {}),
  }).routeObservation.status, 'missing-credential')
})

// —— 目录并集与模型可用性选号（spec.catalogUnion；真实 transport 路径 + 离线 mock） ——

const headerToken = headers => (typeof headers?.get === 'function' ? headers.get('token') : headers?.token)

function unionHost() {
  const secrets = new Map()
  const registered = []
  return {
    secrets,
    registered,
    credentials: {
      resolve: async ref => secrets.has(ref) ? { value: secrets.get(ref) } : null,
      set: async (ref, value) => { secrets.set(ref, value) },
      delete: async ref => { secrets.delete(ref) },
    },
    llm: {
      registerAdapter(providerIds, adapter) {
        const entry = { providerIds, adapter }
        registered.push(entry)
        return () => { const i = registered.indexOf(entry); if (i >= 0) registered.splice(i, 1) }
      },
      emitAdaptersUpdated() {},
    },
  }
}

const CATALOG_A = [
  { id: 'DeepSeek-V4.1-Flash', type: 'chat', name: 'DeepSeek Flash（x2.00）', context_length: 1048576 },
  { id: 'spark-x2.6', type: 'chat', name: 'Spark（x2.50）' },
]
const CATALOG_B = [
  { id: 'spark-x2.6', type: 'chat', name: 'Spark（x9.90）' },
  { id: 'GLM-5.3-Flash', type: 'chat', name: 'GLM Flash' },
  { id: 'mimo-v2.5', type: 'chat', name: 'MiMo' },
]
const UNION_IDS = ['DeepSeek-V4.1-Flash', 'spark-x2.6', 'GLM-5.3-Flash', 'mimo-v2.5']
const A_ONLY_IDS = ['DeepSeek-V4.1-Flash', 'spark-x2.6']

// 目录端点按 token 返回各账号的模型集合；down(token) 模拟该账号目录端点故障。
// 推理端点始终可用 —— 目录拉不到不等于不能推理（安全回退的前提）。
function unionFetch({ catalogs, modelCalls = [], served = [], down = () => false }) {
  return async (input, init) => {
    const route = new URL(input).pathname
    const token = headerToken(init?.headers)
    if (route.endsWith('/models')) {
      modelCalls.push(token)
      if (down(token)) return new Response(null, { status: 503 })
      return report(catalogs[token] ?? [])
    }
    if (route.endsWith('/chat/completions')) {
      const body = JSON.parse(init.body)
      served.push({ token, model: body.model })
      return sse({ model: body.model, choices: [] })
    }
    return report({ availableBalance: 100, list: [] })
  }
}

function unionManager(host, dir, fetch, { quotaAccountOrder, onSelect } = {}) {
  return createManagedChannelManager(host, loomySpec, {
    stateFile: join(dir, 'state.json'),
    catalogFile: join(dir, 'catalog.json'),
    modelSettingsFile: join(dir, 'models.json'),
    ...(quotaAccountOrder ? { quotaAccountOrder } : {}),
    createAdapter: async ({ providerId, selectTransport, rows }) => {
      onSelect?.(selectTransport)
      return { providerIds: [providerId], adapter: { id: providerId, ids: rows.map(row => row.id) } }
    },
    fetch,
  })
}

test('Loomy 目录按账号取并集；选号先按模型可用性过滤再智能排序', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-union-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const host = unionHost()
  const catalogs = { 'fixture-a': CATALOG_A, 'fixture-b': CATALOG_B }
  const modelCalls = []
  const served = []
  let select = null
  let preferred = null
  const orderSeen = []
  const manager = unionManager(host, dir, unionFetch({ catalogs, modelCalls, served }), {
    quotaAccountOrder: (_provider, ids, context) => {
      orderSeen.push({ ids: [...ids], modelId: context?.modelId })
      return preferred && ids.includes(preferred) ? [preferred, ...ids.filter(x => x !== preferred)] : ids
    },
    onSelect: fn => { select = fn },
  })
  t.after(() => manager.dispose())
  const invoke = (method, payload) => manager.call(`managed.${method}`, { provider: 'loomy', ...payload })
  const a = await invoke('importCredential', { credential: '{"access_token":"fixture-a","userid":"ua"}' })
  const b = await invoke('importCredential', { credential: '{"access_token":"fixture-b","userid":"ub"}' })
  await invoke('setEnabled', { enabled: true })

  const listed = await invoke('models')
  assert.deepEqual(listed.models.map(row => row.id), UNION_IDS)
  assert.equal(listed.source, 'remote')
  assert.equal(listed.models.find(row => row.id === 'spark-x2.6').rate, 2.5, '共享 id 保留第一个账号的行（倍率以先提供者为准）')
  assert.ok(modelCalls.includes('fixture-a') && modelCalls.includes('fixture-b'), '并集必须拉取两个账号，不是第一份成功即停')
  assert.deepEqual(host.registered.at(-1).adapter.ids, UNION_IDS)

  // 智能排序偏好 a：只有 b 才有的模型仍落在 b —— 过滤先于排序，排序回调只看到 b。
  preferred = a.id
  orderSeen.length = 0
  const onlyB = await select('GLM-5.3-Flash', {})
  assert.equal(onlyB.accountId, b.id)
  assert.deepEqual(orderSeen.at(-1), { ids: [b.id], modelId: 'GLM-5.3-Flash' })
  const resB = await onlyB.fetch(`${loomySpec.baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'GLM-5.3-Flash', messages: [{ role: 'user', content: 'hi' }] }) })
  assert.equal(resB.status, 200)
  assert.deepEqual(served.at(-1), { token: 'fixture-b', model: 'GLM-5.3-Flash' })

  // 两侧都有的模型：过滤后两者都进排序，偏好 a 生效，真实出站落在 a。
  const shared = await select('spark-x2.6', {})
  assert.equal(shared.accountId, a.id)
  assert.deepEqual(orderSeen.at(-1).ids, [a.id, b.id])
  const resA = await shared.fetch(`${loomySpec.baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'spark-x2.6', messages: [] }) })
  assert.equal(resA.status, 200)
  assert.deepEqual(served.at(-1), { token: 'fixture-a', model: 'spark-x2.6' })

  // excludeIds 仍在可用性过滤之前生效。
  assert.equal((await select('spark-x2.6', {}, new Set([a.id]))).accountId, b.id)

  // 固定旧模型（任何账号目录都没有）：必须拒绝、零出站，不能发给已知缺失的账号。
  const servedBefore = served.length
  await assert.rejects(select('retired-model-x', {}), /均不提供该模型/)
  assert.equal(served.length, servedBefore, '已知缺失必须零出站')

  // 两份磁盘缓存都不得含凭据；逐账号证据按账号 id 存放。
  const cacheText = await readFile(join(dir, 'catalog.json'), 'utf8')
  const accountsText = await readFile(join(dir, 'catalog-accounts.json'), 'utf8')
  assert.doesNotMatch(cacheText + accountsText, /fixture-a|fixture-b/)
  assert.deepEqual(Object.keys(JSON.parse(accountsText).accounts).sort(), [a.id, b.id].sort())
})

test('Loomy 单账号目录失败保留其上次目录；全部失败回退缓存，可用性选号仍可用', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-union-fail-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const host = unionHost()
  const catalogs = { 'fixture-a': CATALOG_A, 'fixture-b': CATALOG_B }
  const downTokens = new Set()
  const served = []
  let select = null
  const manager = unionManager(host, dir, unionFetch({ catalogs, served, down: token => downTokens.has(token) }), { onSelect: fn => { select = fn } })
  t.after(() => manager.dispose())
  const invoke = (method, payload) => manager.call(`managed.${method}`, { provider: 'loomy', ...payload })
  const a = await invoke('importCredential', { credential: '{"access_token":"fixture-a","userid":"ua"}' })
  const b = await invoke('importCredential', { credential: '{"access_token":"fixture-b","userid":"ub"}' })
  await invoke('setEnabled', { enabled: true })
  assert.deepEqual((await invoke('models')).models.map(row => row.id), UNION_IDS)

  // a 的目录端点失败：它的独有模型不从并集消失，推理仍能落在它上面。
  downTokens.add('fixture-a')
  await manager.invalidate()
  const partial = await invoke('models')
  assert.deepEqual(partial.models.map(row => row.id), UNION_IDS)
  assert.equal(partial.source, 'remote', 'b 成功，本轮仍是远端并集')
  const pickA = await select('DeepSeek-V4.1-Flash', {})
  assert.equal(pickA.accountId, a.id)
  assert.equal((await pickA.fetch(`${loomySpec.baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'DeepSeek-V4.1-Flash', messages: [] }) })).status, 200)
  assert.equal(served.at(-1).token, 'fixture-a')

  // 全部失败：回退缓存并集，可用性证据仍驱动选号。
  downTokens.add('fixture-b')
  await manager.invalidate()
  const cached = await invoke('models')
  assert.deepEqual(cached.models.map(row => row.id), UNION_IDS)
  assert.equal(cached.source, 'cached')
  assert.equal((await select('GLM-5.3-Flash', {})).accountId, b.id)
})

test('Loomy 禁用/删号本地收缩并集，重新启用凭证据恢复，不依赖上游', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-union-shrink-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const host = unionHost()
  const catalogs = { 'fixture-a': CATALOG_A, 'fixture-b': CATALOG_B }
  const downTokens = new Set()
  const served = []
  let select = null
  const manager = unionManager(host, dir, unionFetch({ catalogs, served, down: token => downTokens.has(token) }), { onSelect: fn => { select = fn } })
  t.after(() => manager.dispose())
  const invoke = (method, payload) => manager.call(`managed.${method}`, { provider: 'loomy', ...payload })
  const a = await invoke('importCredential', { credential: '{"access_token":"fixture-a","userid":"ua"}' })
  const b = await invoke('importCredential', { credential: '{"access_token":"fixture-b","userid":"ub"}' })
  await invoke('setEnabled', { enabled: true })
  await invoke('refreshModels')
  assert.deepEqual((await invoke('models')).models.map(row => row.id), UNION_IDS)

  // 禁用 b：上游仍在下发 b 的目录，但并集立即收缩 —— 证明收缩是本地重建而非重新拉取。
  await invoke('updateAccount', { accountId: b.id, patch: { enabled: false } })
  assert.deepEqual((await invoke('models')).models.map(row => row.id), A_ONLY_IDS)
  await invoke('refreshModels')
  assert.deepEqual(host.registered.at(-1).adapter.ids, A_ONLY_IDS)
  // b 独有模型的全部支持者已被禁用：固定旧会话的请求必须被拒绝、零出站，
  // 不能发给已知缺失的 a（旧实现的「回退剩余候选」会浪费一次必然失败的请求）。
  const servedBefore = served.length
  await assert.rejects(select('GLM-5.3-Flash', {}), /均不提供该模型/)
  assert.equal(served.length, servedBefore, '全已知缺失必须零出站')

  // 目录端点全部不可用时重新启用 b：并集仍凭逐账号证据恢复。
  downTokens.add('fixture-a')
  downTokens.add('fixture-b')
  await invoke('updateAccount', { accountId: b.id, patch: { enabled: true } })
  const restored = await invoke('models')
  assert.deepEqual(restored.models.map(row => row.id), UNION_IDS)
  assert.equal(restored.source, 'cached')

  // 删掉 b：并集收缩，逐账号缓存同步移除 b（在途旧作业不得复活它）。
  await invoke('logout', { accountId: b.id })
  assert.deepEqual((await invoke('models')).models.map(row => row.id), A_ONLY_IDS)
  const saved = JSON.parse(await readFile(join(dir, 'catalog-accounts.json'), 'utf8'))
  assert.deepEqual(Object.keys(saved.accounts), [a.id])

  // 删掉最后一个支持者 a：并集同步收缩为空，不残留旧并集，适配器卸载。
  await invoke('logout', { accountId: a.id })
  assert.deepEqual((await invoke('models')).models, [])
  assert.equal(host.registered.length, 0)
  const savedEmpty = JSON.parse(await readFile(join(dir, 'catalog-accounts.json'), 'utf8'))
  assert.deepEqual(Object.keys(savedEmpty.accounts), [])
})

test('Loomy 重启后按磁盘逐账号证据做可用性选号；证据损坏安全回退', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-union-restart-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const host = unionHost()
  const catalogs = { 'fixture-a': CATALOG_A, 'fixture-b': CATALOG_B }
  let offline = false
  const served = []
  const fetch = unionFetch({ catalogs, served, down: () => offline })
  let select = null
  const deps = { onSelect: fn => { select = fn } }
  let manager = unionManager(host, dir, fetch, deps)
  t.after(() => manager.dispose())
  const invoke = (method, payload) => manager.call(`managed.${method}`, { provider: 'loomy', ...payload })
  const a = await invoke('importCredential', { credential: '{"access_token":"fixture-a","userid":"ua"}' })
  const b = await invoke('importCredential', { credential: '{"access_token":"fixture-b","userid":"ub"}' })
  await invoke('setEnabled', { enabled: true })
  assert.deepEqual((await invoke('models')).models.map(row => row.id), UNION_IDS)
  manager.dispose()

  // 重启后目录端点不可用：目录与可用性都来自磁盘，推理不被阻塞。
  offline = true
  manager = unionManager(host, dir, fetch, deps)
  const invoke2 = (method, payload) => manager.call(`managed.${method}`, { provider: 'loomy', ...payload })
  await invoke2('snapshot')
  const listed = await invoke2('models')
  assert.deepEqual(listed.models.map(row => row.id), UNION_IDS)
  assert.equal(listed.source, 'cached')
  const pick = await select('GLM-5.3-Flash', {})
  assert.equal(pick.accountId, b.id, '可用性证据读自磁盘，不等上游')
  assert.equal((await pick.fetch(`${loomySpec.baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'GLM-5.3-Flash', messages: [] }) })).status, 200)
  assert.equal(served.at(-1).token, 'fixture-b')
  manager.dispose()

  // 逐账号证据损坏：可用性未知 → 不做排除，回退全量候选，推理不硬拒。
  await writeFile(join(dir, 'catalog-accounts.json'), '{corrupted')
  manager = unionManager(host, dir, fetch, deps)
  const invoke3 = (method, payload) => manager.call(`managed.${method}`, { provider: 'loomy', ...payload })
  await invoke3('snapshot')
  assert.deepEqual((await invoke3('models')).models.map(row => row.id), UNION_IDS, '渠道级并集缓存仍提供目录')
  const fallbackPick = await select('GLM-5.3-Flash', {})
  assert.equal(fallbackPick.accountId, a.id)
  assert.equal((await fallbackPick.fetch(`${loomySpec.baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'GLM-5.3-Flash', messages: [] }) })).status, 200)
})

test('Loomy 空目录是权威证据：该账号不贡献模型且被可用性排除，全空回退候选', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-union-empty-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const host = unionHost()
  const catalogs = { 'fixture-a': [], 'fixture-b': CATALOG_B }
  const served = []
  let select = null
  const manager = unionManager(host, dir, unionFetch({ catalogs, served }), { onSelect: fn => { select = fn } })
  t.after(() => manager.dispose())
  const invoke = (method, payload) => manager.call(`managed.${method}`, { provider: 'loomy', ...payload })
  const a = await invoke('importCredential', { credential: '{"access_token":"fixture-a","userid":"ua"}' })
  const b = await invoke('importCredential', { credential: '{"access_token":"fixture-b","userid":"ub"}' })
  await invoke('setEnabled', { enabled: true })
  const listed = await invoke('models')
  assert.deepEqual(listed.models.map(row => row.id), ['spark-x2.6', 'GLM-5.3-Flash', 'mimo-v2.5'])
  assert.equal(listed.source, 'remote')
  // a 在索引顺序上靠前但目录已知为空：共有模型仍落在 b。
  assert.equal((await select('spark-x2.6', {})).accountId, b.id)

  // 两个账号都成功返回空目录：并集为空且按远端持久化；选号必须拒绝、零出站，
  // 不能因为「账号都还在」就把请求发出去（旧实现的全量回退会出站）。
  catalogs['fixture-b'] = []
  await manager.invalidate()
  const empty = await invoke('models')
  assert.deepEqual(empty.models, [])
  assert.equal(empty.source, 'remote')
  const servedBefore = served.length
  await assert.rejects(select('spark-x2.6', {}), /均不提供该模型/)
  assert.equal(served.length, servedBefore, '全空目录必须零出站')
})

test('未声明 catalogUnion 的渠道保持第一份成功目录与不过滤选号', async t => {
  const host = unionHost()
  const seen = []
  let select = null
  const spec = {
    id: 'demo', title: 'Demo', protocol: 'openai-completions', baseUrl: 'https://demo.invalid/v1',
    sanitizeCredential: raw => raw?.tok ? { tok: String(raw.tok) } : null,
    parseCredential: async raw => ({ credential: { tok: raw }, uid: raw, name: raw }),
    async fetchModels(handle) {
      const cred = await handle.getCredential()
      seen.push(cred.tok)
      return [{ id: cred.tok === 'first' ? 'm-first' : 'm-second', name: 'M' }]
    },
    async createTransport() { return { fetch: async () => new Response('ok', { status: 200 }) } },
  }
  const manager = createManagedChannelManager(host, spec, {
    createAdapter: async ({ providerId, selectTransport }) => {
      select = selectTransport
      return { providerIds: [providerId], adapter: { id: providerId } }
    },
  })
  t.after(() => manager.dispose())
  const invoke = (method, payload) => manager.call(`managed.${method}`, { provider: 'demo', ...payload })
  const first = await invoke('importCredential', { credential: 'first' })
  await invoke('importCredential', { credential: 'second' })
  await invoke('setEnabled', { enabled: true })
  assert.ok(seen.length >= 1 && seen.every(token => token === 'first'), '第一份成功即停，不拉第二个账号')
  assert.deepEqual((await invoke('models')).models.map(row => row.id), ['m-first'])
  // 不做可用性过滤：只有第二个账号才有的模型仍按顺序选第一个账号。
  assert.equal((await select('m-second', {})).accountId, first.id)
})

test('Loomy 混合证据：已知支持者绝对优先，未知账号不抢先，全已知缺失拒绝（即使存在未知账号）', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-union-mixed-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const host = unionHost()
  const catalogs = { 'fixture-a': CATALOG_A, 'fixture-b': CATALOG_B }
  const served = []
  let select = null
  let preferred = null
  const orderSeen = []
  const deps = {
    quotaAccountOrder: (_p, ids, ctx) => {
      orderSeen.push({ ids: [...ids], modelId: ctx?.modelId })
      return preferred && ids.includes(preferred) ? [preferred, ...ids.filter(x => x !== preferred)] : ids
    },
    onSelect: fn => { select = fn },
  }
  let manager = unionManager(host, dir, unionFetch({ catalogs, served }), deps)
  const invoke = (m, p) => manager.call(`managed.${m}`, { provider: 'loomy', ...p })
  const a = await invoke('importCredential', { credential: '{"access_token":"fixture-a","userid":"ua"}' })
  const b = await invoke('importCredential', { credential: '{"access_token":"fixture-b","userid":"ub"}' })
  await invoke('setEnabled', { enabled: true })
  assert.deepEqual((await invoke('models')).models.map(r => r.id), UNION_IDS)
  manager.dispose()

  // 模拟 b 的证据丢失：侧车移除 b，且 b 的目录端点不可用（无法重新取证）。
  const sidecarPath = join(dir, 'catalog-accounts.json')
  const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8'))
  delete sidecar.accounts[b.id]
  await writeFile(sidecarPath, JSON.stringify(sidecar))
  manager = unionManager(host, dir, unionFetch({ catalogs, served, down: token => token === 'fixture-b' }), deps)
  t.after(() => manager.dispose())
  const invoke2 = (m, p) => manager.call(`managed.${m}`, { provider: 'loomy', ...p })
  await invoke2('snapshot')
  // b 无证据 → 不贡献模型；并集 = a 的目录。
  assert.deepEqual((await invoke2('models')).models.map(r => r.id), A_ONLY_IDS)

  // 智能排序偏好 b：但 b 未知、a 是已知支持者 → spark 只能落 a，排序回调只看到 a。
  preferred = b.id
  orderSeen.length = 0
  const pick = await select('spark-x2.6', {})
  assert.equal(pick.accountId, a.id, '未知账号不得抢在已知支持者之前')
  assert.deepEqual(orderSeen.at(-1).ids, [a.id])
  assert.equal((await pick.fetch(`${loomySpec.baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'spark-x2.6', messages: [] }) })).status, 200)
  assert.equal(served.at(-1).token, 'fixture-a')

  // b 独有模型：无已知支持者（a 已知缺失），即使 b 未知且可能有 → 拒绝、零出站。
  const servedBefore = served.length
  // 429 轮换已排除唯一已知支持者时，也不能把未知账号当成无证据的旧安装。
  await assert.rejects(select('spark-x2.6', {}, new Set([a.id])), /均不提供该模型/)
  await assert.rejects(select('GLM-5.3-Flash', {}), /均不提供该模型/)
  assert.equal(served.length, servedBefore, '已知限制不得被未知账号越过')
})

test('Loomy 索引读取异常不当作全删：重启保留缓存目录与侧车，不清空', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-union-badindex-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const host = unionHost()
  const catalogs = { 'fixture-a': CATALOG_A, 'fixture-b': CATALOG_B }
  let select = null
  const deps = { onSelect: fn => { select = fn } }
  let manager = unionManager(host, dir, unionFetch({ catalogs }), deps)
  const invoke = (m, p) => manager.call(`managed.${m}`, { provider: 'loomy', ...p })
  await invoke('importCredential', { credential: '{"access_token":"fixture-a","userid":"ua"}' })
  await invoke('importCredential', { credential: '{"access_token":"fixture-b","userid":"ub"}' })
  await invoke('setEnabled', { enabled: true })
  assert.deepEqual((await invoke('models')).models.map(r => r.id), UNION_IDS)
  manager.dispose()

  // 损坏账号索引：这是存储异常，不是「账号全被删」。
  host.secrets.set('UNIFIED_ROUTER_LOOMY_ACCOUNTS', '{corrupted-index')
  manager = unionManager(host, dir, unionFetch({ catalogs }), deps)
  t.after(() => manager.dispose())
  const invoke2 = (m, p) => manager.call(`managed.${m}`, { provider: 'loomy', ...p })
  const listed = await invoke2('models')
  assert.deepEqual(listed.models.map(r => r.id), UNION_IDS, '索引异常不得清空缓存目录')
  assert.equal(listed.source, 'cached')
  // 侧车也不得被覆盖成空。
  const sidecar = JSON.parse(await readFile(join(dir, 'catalog-accounts.json'), 'utf8'))
  assert.equal(Object.keys(sidecar.accounts).length, 2)
})

test('Loomy 仅侧车/写盘中断不复活禁用账号：旧并集缓存不得盖过索引对齐', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-union-stale-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const host = unionHost()
  const catalogs = { 'fixture-a': CATALOG_A, 'fixture-b': CATALOG_B }
  let select = null
  const deps = { onSelect: fn => { select = fn } }
  let manager = unionManager(host, dir, unionFetch({ catalogs }), deps)
  const invoke = (m, p) => manager.call(`managed.${m}`, { provider: 'loomy', ...p })
  const a = await invoke('importCredential', { credential: '{"access_token":"fixture-a","userid":"ua"}' })
  const b = await invoke('importCredential', { credential: '{"access_token":"fixture-b","userid":"ub"}' })
  await invoke('setEnabled', { enabled: true })
  await invoke('refreshModels')
  const fullCacheText = await readFile(join(dir, 'catalog.json'), 'utf8')
  assert.deepEqual((await invoke('models')).models.map(r => r.id), UNION_IDS)
  // 禁用 b：侧车与渠道缓存都收缩到 A_ONLY。
  await invoke('updateAccount', { accountId: b.id, patch: { enabled: false } })
  assert.deepEqual((await invoke('models')).models.map(r => r.id), A_ONLY_IDS)
  manager.dispose()

  // 写盘中断：渠道缓存回滚成旧并集（含 b 的模型），侧车保持已收缩。
  await writeFile(join(dir, 'catalog.json'), fullCacheText)
  manager = unionManager(host, dir, unionFetch({ catalogs }), deps)
  const invoke2 = (m, p) => manager.call(`managed.${m}`, { provider: 'loomy', ...p })
  assert.deepEqual((await invoke2('models')).models.map(r => r.id), A_ONLY_IDS, '旧并集缓存不得复活禁用账号')
  manager.dispose()

  // 仅侧车（渠道缓存缺失）：仍按索引对齐，不复活。
  await rm(join(dir, 'catalog.json'), { force: true })
  manager = unionManager(host, dir, unionFetch({ catalogs }), deps)
  t.after(() => manager.dispose())
  const invoke3 = (m, p) => manager.call(`managed.${m}`, { provider: 'loomy', ...p })
  assert.deepEqual((await invoke3('models')).models.map(r => r.id), A_ONLY_IDS, '仅侧车也按索引对齐')
})

test('Loomy 侧车残留已删账号：重启按索引剪枝，不复活已删账号的模型', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-union-residue-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const host = unionHost()
  const catalogs = { 'fixture-a': CATALOG_A, 'fixture-b': CATALOG_B }
  let select = null
  const deps = { onSelect: fn => { select = fn } }
  let manager = unionManager(host, dir, unionFetch({ catalogs }), deps)
  const invoke = (m, p) => manager.call(`managed.${m}`, { provider: 'loomy', ...p })
  const a = await invoke('importCredential', { credential: '{"access_token":"fixture-a","userid":"ua"}' })
  const b = await invoke('importCredential', { credential: '{"access_token":"fixture-b","userid":"ub"}' })
  await invoke('setEnabled', { enabled: true })
  await invoke('refreshModels')
  const sidecarPath = join(dir, 'catalog-accounts.json')
  const bEntry = JSON.parse(await readFile(sidecarPath, 'utf8')).accounts[b.id]
  await invoke('logout', { accountId: b.id })
  assert.deepEqual((await invoke('models')).models.map(r => r.id), A_ONLY_IDS)
  manager.dispose()

  // 写盘中断：侧车仍残留已删除的 b。
  const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8'))
  sidecar.accounts[b.id] = bEntry
  await writeFile(sidecarPath, JSON.stringify(sidecar))
  manager = unionManager(host, dir, unionFetch({ catalogs }), deps)
  t.after(() => manager.dispose())
  const invoke2 = (m, p) => manager.call(`managed.${m}`, { provider: 'loomy', ...p })
  await invoke2('snapshot')
  assert.deepEqual((await invoke2('models')).models.map(r => r.id), A_ONLY_IDS, '已删账号不得从侧车复活')
  // 可用性也不考虑已删的 b：b 独有模型无已知支持者 → 拒绝。
  await assert.rejects(select('GLM-5.3-Flash', {}), /均不提供该模型/)
})

test('Loomy 从未取得证据（仅旧缓存/升级）：兼容回退全量候选，不做可用性拒绝', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-union-compat-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const host = unionHost()
  const catalogs = { 'fixture-a': CATALOG_A, 'fixture-b': CATALOG_B }
  const served = []
  let select = null
  const deps = { onSelect: fn => { select = fn } }
  let manager = unionManager(host, dir, unionFetch({ catalogs, served }), deps)
  const invoke = (m, p) => manager.call(`managed.${m}`, { provider: 'loomy', ...p })
  const a = await invoke('importCredential', { credential: '{"access_token":"fixture-a","userid":"ua"}' })
  await invoke('importCredential', { credential: '{"access_token":"fixture-b","userid":"ub"}' })
  await invoke('setEnabled', { enabled: true })
  assert.deepEqual((await invoke('models')).models.map(r => r.id), UNION_IDS)
  manager.dispose()

  // 移除侧车 + 目录端点不可用：模拟升级前仅旧渠道缓存、从未取得逐账号证据。
  await rm(join(dir, 'catalog-accounts.json'), { force: true })
  manager = unionManager(host, dir, unionFetch({ catalogs, served, down: () => true }), deps)
  t.after(() => manager.dispose())
  const invoke2 = (m, p) => manager.call(`managed.${m}`, { provider: 'loomy', ...p })
  await invoke2('snapshot')
  assert.deepEqual((await invoke2('models')).models.map(r => r.id), UNION_IDS)
  // 无证据 → 兼容回退：连缓存里没有的模型也照常尝试（不拒绝），落在首个候选。
  const pick = await select('never-cached-model', {})
  assert.equal(pick.accountId, a.id)
  assert.equal((await pick.fetch(`${loomySpec.baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'never-cached-model', messages: [] }) })).status, 200)
  assert.equal(served.at(-1).token, 'fixture-a')
})
