import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { loomySpec, parseLoomyModels, __testing } from '../lib/managed-providers/loomy.js'
import { ledgerModelFamily, modelFamilyOf, pickRouteRecord } from '../lib/managed-providers/loomy-route.js'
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
  assert.equal(ledgerModelFamily(''), undefined)

  const since = 1_800_000_000_000
  // 最新一条带 modelName 的记录就是本次扣费；无 modelName 的签到记录跳过。
  assert.equal(pickRouteRecord([
    { modelName: '', createdAt: since + 3_000 },
    { modelName: 'deepseek-v4-flash-1017', createdAt: since + 2_000 },
  ], since), 'deepseek-v4-flash-1017')
  // 最新记录早于探测开始 → 本次请求没落账，不能拿旧记录当证据。
  assert.equal(pickRouteRecord([{ modelName: 'spark-x2.6-low', createdAt: since - 500 }], since), null)
  // 秒级时间戳（上游另一种形状）归一后同样比较：早于探测开始 → 不算证据。
  assert.equal(pickRouteRecord([{ modelName: 'spark-x2.6-low', createdAt: 1_799_999_000 }], since), null)
  // 归一后不早于探测开始 → 算本次落账。
  assert.equal(pickRouteRecord([{ modelName: 'deepseek-v4-flash-1017', createdAt: 1_800_000_000 }], since), 'deepseek-v4-flash-1017')
  // 时间不可解析时退回按上游顺序取第一条。
  assert.equal(pickRouteRecord([{ modelName: 'glm-5.3-flash' }], since), null)
  assert.equal(pickRouteRecord([], since), null)
})

test('Loomy 后台目录同步选择器，空目录持久化且不会复活历史模型', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-catalog-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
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
  // 台账时间必须落在本次探测之后，否则视为「本次请求没落账」。
  let usage = () => report({ balance: 30, dailyBalance: 70, list: [{ modelName: 'deepseek-v4-flash-1017', createdAt: Date.now() }] })
  const manager = createManagedChannelManager(host, loomySpec, { fetch: async (input, init) => {
    assert.equal(init.redirect, 'error')
    const route = new URL(input).pathname
    calls.push(route)
    if (route.endsWith('/chat/completions')) {
      probes.push({ body: JSON.parse(init.body), headers: init.headers })
      return sse({ model: 'DeepSeek-V4.1-Flash', choices: [] })
    }
    // 业务端点（目录 / 积分）用 token 双头 + 官方 UA。
    assert.equal(init.headers.token, 'fixture-loomy')
    assert.equal(init.headers.Authorization, 'Bearer fixture-loomy')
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
  assert.deepEqual(calls, ['/api/v1/models', '/api/v1/chat/completions', '/api/v1/points/records'])
  // 探测是最小请求：max_tokens=1，且按官方客户端形态带齐防风控头。
  const probe = probes.at(-1)
  // 出站 id 用目录里的原样大小写，不用小写常量。
  assert.equal(probe.body.model, 'DeepSeek-V4.1-Flash')
  assert.equal(probe.body.max_tokens, 1)
  assert.equal(probe.headers.get('loomy-version'), '0.9.39')
  assert.match(probe.headers.get('traceparent'), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  const snapshot = publicResult('managed.snapshot', await invoke('snapshot'))
  assert.equal(snapshot.accounts[0].balance, 100)
  assert.equal(snapshot.accounts[0].routeObservation.status, 'ready')
  const beforeDelayed = probes.length
  let ledgerReads = 0
  usage = () => report({ balance: 30, dailyBalance: 70, list: ++ledgerReads === 1 ? []
    : [{ modelName: 'deepseek-v4-flash-1017', createdAt: Date.now() }] })
  assert.equal(await check(), 'ready')
  assert.equal(ledgerReads, 2)
  assert.equal(probes.length - beforeDelayed, 1, '台账延迟只补查台账，不重复扣点探测')
  assert.doesNotMatch(JSON.stringify(snapshot), /fixture-loomy|spark-x2\.6-low|LOOMY_ACCOUNT_AABBCC/)
  // 台账记的是 spark 族 → 判受限（响应回显谎报模型名，不能作为判据）。
  listing = () => report(models)
  usage = () => report({ balance: 30, dailyBalance: 70, list: [{ modelName: 'spark-x2.6-low', createdAt: Date.now() }] })
  assert.equal(await check(), 'restricted')
  listing = () => report(models.slice(1))
  assert.equal(await check(), 'catalog-missing')
  listing = () => new Response('forbidden', { status: 403 })
  assert.equal(await check(), 'unknown')
  listing = () => Response.json({ code: '020002' })
  usage = () => Response.json({ code: '020002' })
  assert.equal(await check(), 'expired')
  listing = () => report(models)
  usage = () => new Response(null, { status: 429 })
  assert.equal(await check(), 'rate-limited')
  const aborted = AbortSignal.abort()
  await assert.rejects(manager.call('managed.routeCheck', { provider: 'loomy', accountId }, aborted), { name: 'AbortError' })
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
    let ledger = () => report({ availableBalance: 100, list: [{ modelName: 'deepseek-v4-flash-1017', createdAt: now }] })
    const handle = { transportScope: {}, getCredential: async () => ({ session: 'fixture' }),
      fetch: async url => {
        const path = new URL(url).pathname
        calls.push(path)
        if (path.endsWith('/models')) return report(models)
        if (path.endsWith('/points/records')) return ledger()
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
    ledger = () => report({ availableBalance: 100, list: [{ modelName: 'spark-x2.6-low', createdAt: now }] })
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
  assert.equal(__testing.privateEffortFor('minimal'), 'low')
  assert.equal(__testing.privateEffortFor('max'), 'xhigh')

  const h1 = __testing.chatHeaders({ access_token: 'sess' }, 'session-1')
  const h2 = __testing.chatHeaders({ access_token: 'sess' }, 'session-1')
  assert.match(h1.get('traceparent'), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  assert.notEqual(h1.get('traceparent'), h2.get('traceparent'), 'traceparent 每次请求都要新生成')
  assert.equal(h1.get('chatid'), h2.get('chatid'), '同一会话 ChatId 稳定')
  assert.equal(h1.get('msgid'), h1.get('turnid'))
  assert.notEqual(h1.get('msgid'), h2.get('msgid'))
  assert.equal(h1.get('x-session-affinity'), h2.get('x-session-affinity'))
  assert.match(h1.get('x-session-affinity'), /^ses_[A-Za-z0-9]+$/)
  assert.equal(h1.get('authorization'), 'Bearer sess')
  assert.equal(h1.get('token'), 'sess')
  assert.equal(h1.get('user-agent'), 'Loomy|Desktop|Electron|macOS')
  assert.equal(h1.get('loomy-version'), '0.9.39')
  assert.equal(h1.get('x-loomy-request-purpose'), 'chat.message')
  assert.equal(h1.get('invokeorigin'), 'user')
  assert.equal(h1.get('accept'), 'application/json')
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
  assert.equal(seenHeaders.Authorization, 'Bearer good')
  assert.equal(seenHeaders['User-Agent'], 'Loomy|Desktop|Electron|macOS')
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
  t.after(() => rm(dir, { recursive: true, force: true }))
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
