import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApiKeyManager, APIKEY_METHODS, selectConsoleCookies } from '../lib/apikey-channel.js'
import { apikeyProvider } from '../lib/apikey-providers.js'
import { saveCatalogCache } from '../lib/catalog-cache.js'

// 离线桩：凭据服务用 Map 假实现（与 workbuddy.test.mjs 同一套），网络用注入
// 的假 fetch 按 URL 应答，适配器与模型设置全部走 deps 桩。断言从不包含
// Key 原文；KEY_A / KEY_B 是特征串，只用于「绝不泄漏」断言。

const KEY_A = 'sk-test-key-aaaa-SECRET'
const KEY_B = 'sk-test-key-bbbb-SECRET'
const scopeOf = key => createHash('sha256').update(key).digest('hex').slice(0, 12)

test('Step Plan 控制台 Cookie 选择器：平台优先、收全部会话 Cookie、忽略统计 Cookie', async () => {
  const spec = apikeyProvider('stepfun')
  const select = cookies => selectConsoleCookies(cookies, spec.consoleLogin.cookieDomains, spec.consoleLogin)
  // 平台域同名优先于父域；会话 Cookie 不在旧白名单里也要收（以 verify 为准）。
  assert.equal(select([
    { domain: '.platform.stepfun.com', name: 'Oasis-Token', value: 'verified-fixture==' },
    { domain: '.stepfun.com', name: 'Oasis-Token', value: 'parent-fixture' },
    { domain: 'platform.stepfun.com', name: 'platform_session', value: 's1' },
  ]), 'Oasis-Token=verified-fixture==; platform_session=s1')
  // 统计 Cookie 每次访问换值：留着会让「连续两次一致」的复验永远不收口（登录后不关闭）。
  const harvest = stamp => select([
    { domain: 'platform.stepfun.com', name: 'platform_session', value: 's1' },
    { domain: '.stepfun.com', name: 'Hm_lpvt_abcdef', value: String(stamp) },
    { domain: '.stepfun.com', name: '_ga', value: 'GA1.' + stamp },
  ])
  assert.equal(harvest(1), harvest(2))
  assert.equal(harvest(1), 'platform_session=s1')
  assert.equal(select([{ domain: 'evil-stepfun.com', name: 'Oasis-Token', value: 'x' }]), null)
})

test('Step Plan 控制台请求头：与官方前端一致带 appID / 平台，单条任意名 Cookie 不被当成裸 token', async () => {
  const spec = apikeyProvider('stepfun')
  const requests = []
  const fetchJson = async request => { requests.push(request); return {} }
  await spec.consoleLogin.verify('platform_session=s1', fetchJson)
  await spec.consoleLogin.verify('raw-token==', fetchJson)
  await spec.consoleLogin.verify('Oasis-Token=tok%3D; Oasis-Webid=w1', fetchJson)
  for (const { headers } of requests) {
    assert.equal(headers['oasis-appid'], '10300')
    assert.equal(headers['oasis-platform'], 'web')
  }
  assert.equal(requests[0].headers.cookie, 'platform_session=s1')
  assert.equal('oasis-token' in requests[0].headers, false)
  assert.equal(requests[1].headers['oasis-token'], 'raw-token==')
  assert.equal(requests[2].headers['oasis-token'], 'tok=')
  assert.equal(requests[2].headers['oasis-webid'], 'w1')
})

test('Step Plan 快照：套餐额度用推理 Key 读，未配控制台会话时不打控制台', async () => {
  const spec = apikeyProvider('stepfun')
  const service = credentialsFixture()
  const manager = createApiKeyManager(context(service), spec, {
    async fetch(url, init) {
      assert.equal(new URL(url).hostname, 'api.stepfun.com')
      assert.equal(new URL(url).pathname, '/step_plan/v1/usage')
      assert.equal(init.headers.authorization, 'Bearer ' + KEY_A)
      return Response.json({
        plan: { state: 'known', name: 'Token-Pro-季付-官方原价' },
        quota: { credit_buckets: [{ type: 'subscription', total: '8000000000', remaining: '6000000000', used_percent: 25 }] },
      })
    },
  })
  try {
    await manager.call('apikey.setKey', { provider: spec.id, apiKey: KEY_A })
    const snapshot = await manager.call('apikey.snapshot', { provider: spec.id })
    assert.equal(snapshot.hasKey, true)
    assert.equal(snapshot.quota.status, 'ready')
    assert.deepEqual(snapshot.quota.windows.map(row => [row.id, row.used, row.limit, row.remaining]),
      [['monthly-credits', 2000000000, 8000000000, 6000000000]])
    // 控制台会话是可选增强：未配置时 hasConsoleSession=false，额度照常出数。
    assert.equal(snapshot.hasConsoleSession, false)
    assert.equal(snapshot.consoleQuotaUrl, 'https://platform.stepfun.com/step-plan')
    assert.equal(typeof spec.consoleLogin.verify, 'function')
  } finally { manager.dispose() }
})

test('Step Plan 快照：access 过期自动续期并写回控制台凭据', async () => {
  const spec = { ...apikeyProvider('stepfun'), media: undefined }
  const service = credentialsFixture()
  const jwt = exp => Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url') + '.' +
    Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.signature'
  const oldRefresh = jwt(Math.floor(Date.now() / 1000) + 30 * 86400)
  const oldAccess = jwt(Math.floor(Date.now() / 1000) - 60)
  const newAccess = jwt(Math.floor(Date.now() / 1000) + 1800)
  service.values.set(spec.credentialRef, KEY_A)
  service.values.set(spec.consoleCredentialRef, `Oasis-Token=${oldAccess}...${oldRefresh}; Oasis-Webid=device-1`)
  const manager = createApiKeyManager(context(service), spec, {
    async fetch(url) {
      const path = new URL(url).pathname
      if (path === '/passport/proto.api.passport.v1.PassportService/RefreshToken') {
        return Response.json({ accessToken: { raw: newAccess }, refreshToken: { raw: oldRefresh } })
      }
      if (path.endsWith('/QueryStepPlanRateLimit')) return Response.json({ model_pool_rate_limits: [{
        pool_key: 'deepseek', models: ['deepseek-v4.1-flash'], limit: '800000000', used: '100000000', remaining: '700000000',
      }] })
      if (path === '/step_plan/v1/usage') return Response.json({
        plan: { name: 'Token-Pro' }, quota: { credit_buckets: [{ type: 'subscription', total: '8000000000', remaining: '7000000000' }] },
      })
      return Response.json({ data: [{ id: 'deepseek-v4.1-flash', supported_protocols: ['chat'] }] })
    },
  })
  try {
    const snapshot = await manager.collectSnapshot()
    assert.equal(snapshot.quota.caps[0].remaining, 700000000)
    assert.equal('consoleSession' in snapshot.quota, false, '续期令牌不得进入快照返回值')
    assert.equal(service.values.get(spec.consoleCredentialRef), `Oasis-Token=${newAccess}...${oldRefresh}; Oasis-Webid=device-1`)
  } finally { manager.dispose() }
})

for (const id of ['stepfun', 'stepfun-api']) {
  test(`${id}：真实目录携带 revision 并发布；换 Key 后旧目录、凭据和限流隔离`, async t => {
    const spec = apikeyProvider(id), files = await tempPaths(t), llm = llmStub()
    const builds = [], requests = []
    let offline = false
    const manager = createApiKeyManager(context(credentialsFixture(), { llm }), spec, {
      ...files, env: {},
      fetch: async (url, init) => {
        const old = init.headers.authorization === 'Bearer ' + KEY_A
        const path = new URL(url).pathname
        requests.push(path)
        if (path === '/step_plan/v1/usage') return Response.json({ plan: { name: 'Plan' } })
        if (offline) return new Response(null, { status: 503 })
        return Response.json({ data: [{ id: old ? 'step-5' : 'step-3.7-flash', supported_protocols: ['chat'] }] })
      },
      loadLlmAdapter: async () => options => {
        builds.push(options)
        return { providerIds: [id], adapter: { listModels: () => options.rows.map(row => row.id) } }
      },
    })
    t.after(() => manager.dispose())
    const call = (method, payload) => manager.call('apikey.' + method, { provider: id, ...payload })
    await call('setKey', { apiKey: KEY_A })
    assert.equal((await call('setEnabled', { enabled: true })).providerRegistered, true)
    assert.deepEqual(llm.registrations[0].adapter.listModels(), ['step-5'])
    assert.equal(JSON.parse(readFileSync(files.catalogFile, 'utf8')).scope, `${scopeOf(KEY_A)}:${spec.catalogRevision}`)
    const hit = { until: Date.now() + 60_000, reason: 'rpm', estimated: false }
    await builds[0].onRateLimit(hit)
    manager.invalidate(); offline = true
    const cached = await manager.collectSnapshot()
    assert.equal(cached.catalogSource, 'cached')
    assert.equal(cached.registered, true)
    assert.deepEqual(cached.models.map(row => row.id), ['step-5'])
    assert.deepEqual(cached.rateLimit, hit, '目录 revision 不能混入按 Key 生效的限流 scope')
    offline = false
    assert.equal((await call('setKey', { apiKey: KEY_B })).published, true)
    assert.equal(await builds[0].resolveKey(), null)
    await builds[0].onRateLimit({ ...hit, until: hit.until + 2000 })
    assert.deepEqual(llm.registrations.filter(r => !r.released).map(r => r.adapter.listModels()), [['step-3.7-flash']])
    assert.equal((await manager.collectSnapshot()).rateLimit, null)
    assert.deepEqual([...new Set(requests)].sort(),
      id === 'stepfun' ? ['/step_plan/v1/models', '/step_plan/v1/usage']
        : id === 'stepfun-api' ? ['/v1/accounts', '/v1/models'] // 按量卡多读一次余额
          : ['/v1/models'])
  })
}

test('无浏览器环境控制台登录返回官方登录页与手工提示', async t => {
  const spec = apikeyProvider('unisound')
  const { manager } = await makeManager(t, { spec, browserLogin: async options => {
    options.onUnavailable(options.url)
    throw new Error('no browser')
  } })
  try {
    const result = await manager.call('apikey.consoleLogin', { provider: spec.id })
    assert.deepEqual(result, { signedIn: false, manual: true, consoleLoginUrl: spec.consoleLogin.url })
  } finally { manager.dispose() }
})

test('百炼保存控制台凭据：上游拒绝原因透给用户，不再笼统报「会话无效」', async t => {
  const spec = apikeyProvider('bailian')
  const fetch = { fetch: async (url, init = {}) => {
    if (String(url).includes('generateAccessToken')) return Response.json({ cliAccessToken: 'cli-tok' })
    return Response.json({ code: '200', successResponse: true, data: { success: false, errorCode: 'BailianGateway.Team.NotAuthorised', errorMsg: 'not authorised' } })
  } }
  const { manager, creds } = await makeManager(t, { spec, fetch })
  try {
    await assert.rejects(
      manager.call('apikey.setConsoleSession', { provider: 'bailian', cookie: 'LTAI5tDemoKeyId\nDemoSecret1234567890' }),
      error => {
        assert.match(error.message, /NotAuthorised/)
        assert.match(error.message, /AliyunTokenPlanReadOnlyAccess/)
        return true
      },
    )
    assert.equal(creds.values.has('UNIFIED_ROUTER_BAILIAN_CONSOLE'), false, '验证失败不得落盘')
  } finally { manager.dispose() }
})

function credentialsFixture(values = new Map()) {
  const operations = []
  return {
    values, operations,
    async resolve(key) { operations.push(['resolve', key]); return values.has(key) ? { value: values.get(key) } : undefined },
    async set(key, value) { operations.push(['set', key]); values.set(key, value) },
    async unset(key) { operations.push(['unset', key]); values.delete(key) },
  }
}

function context(credentials, extras = {}) {
  const services = {
    credentials,
    logger: { warn() {}, error() {}, info() {} },
    ...extras,
  }
  return { ...services, get(name) { return this[name] } }
}

// llm 桩：registerAdapter 记录每次注册并返回释放函数；adapter 是代理，
// 读取它的 marker 可以验证「之后只替换代理指向的当前适配器」。
function llmStub({ failRegister = false } = {}) {
  return {
    registrations: [],
    emitCount: 0,
    registerAdapter(providerIds, adapter) {
      if (failRegister) throw new Error('registerAdapter failure')
      const record = { providerIds, adapter, released: false }
      this.registrations.push(record)
      return () => { record.released = true }
    },
    emitAdaptersUpdated() { this.emitCount += 1 },
  }
}

// 每次构建的适配器带递增 marker，代理切换后可辨认当前指向哪个实例。
function adapterLoader(counter = { next: 0, calls: 0 }, fail = () => false) {
  return async () => ({ spec, rows, resolveKey, get, providerId }) => {
    counter.calls += 1
    if (fail(counter.calls)) throw new Error('adapter build failure')
    const marker = `adapter-${++counter.next}`
    return { adapter: { marker, rows, providerId, resolveKey }, providerIds: [providerId] }
  }
}

// modelSettings 桩：契约同 apikey-models.js（list/change + 描述行形状）。
function modelSettingsStub() {
  const state = { disabled: new Set(), params: {} }
  const describe = catalog => catalog.map(row => {
    const params = state.params[row.id] ?? {}
    return {
      ...row,
      params,
      enabled: !state.disabled.has(row.id),
      contextWindow: params.contextWindow ?? (row.context > 0 ? row.context : 128_000),
      maxOutputLength: params.maxTokens ?? (row.output > 0 ? row.output : 32_768),
      vision: params.supportsImage ?? row.attachment === true,
      effectiveEffort: params.reasoningEffort ?? row.defaultEffort ?? 'off',
      defaultContextWindow: row.context > 0 ? row.context : 128_000,
      defaultMaxOutputLength: row.output > 0 ? row.output : 32_768,
      defaultVision: row.attachment === true,
      defaultEffort: row.defaultEffort ?? 'off',
    }
  })
  return {
    state,
    async list(catalog) { return describe(catalog) },
    async snapshot() {
      return {
        disabled: Object.fromEntries([...state.disabled].map(id => [id, true])),
        params: JSON.parse(JSON.stringify(state.params)),
      }
    },
    async restore(saved) {
      state.disabled = new Set(Object.entries(saved.disabled).filter(([, disabled]) => disabled === true).map(([id]) => id))
      state.params = JSON.parse(JSON.stringify(saved.params))
    },
    async change(method, payload, getCatalog, signal) {
      signal?.throwIfAborted()
      const catalog = getCatalog()
      if (!catalog.length) throw new Error('请先刷新模型目录')
      if (method === 'apikey.resetModels') {
        state.disabled.clear()
        state.params = {}
        return describe(catalog)
      }
      const model = catalog.find(row => row.id === payload.modelId)
      if (!model) throw new Error('模型已变动，请刷新')
      if (method === 'apikey.setModelEnabled') {
        if (payload.enabled) state.disabled.delete(model.id)
        else state.disabled.add(model.id)
      } else if (method === 'apikey.setModelParams') {
        state.params[model.id] = { ...state.params[model.id], ...(payload.params ?? {}) }
      } else {
        throw new Error('不支持此操作')
      }
      return describe(catalog)
    },
  }
}

test('百炼普通 API 绑定正确工作空间，旧适配器拿不到新工作空间的密钥', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'router-bailian-standard-'))
  const spec = apikeyProvider('bailian-api')
  const service = credentialsFixture(new Map([[apikeyProvider('bailian').credentialRef, KEY_A]]))
  const captures = []
  const manager = createApiKeyManager(context(service, { llm: llmStub() }), spec, {
    stateFile: join(dir, 'state.json'),
    modelSettings: modelSettingsStub(),
    async fetch(url, init) {
      const expected = new URL(url).hostname.startsWith('llm-next.') ? KEY_A : KEY_B
      assert.equal(init.headers.authorization, 'Bearer ' + expected)
      assert.equal(init.redirect, 'error')
      return Response.json({ success: true, output: { models: [{ model: 'qwen-fixture', capabilities: ['TG'] }] } })
    },
    loadLlmAdapter: async () => options => {
      captures.push(options)
      return { adapter: {}, providerIds: [options.providerId] }
    },
  })
  try {
    assert.equal((await manager.call('apikey.snapshot', { provider: spec.id })).hasKey, false)
    await manager.call('apikey.setKey', { provider: spec.id, apiKey: 'llm-first:' + KEY_B })
    assert.equal(captures.length, 0, '配置 Key 不自动启用按量推理')
    await manager.call('apikey.setEnabled', { provider: spec.id, enabled: true })
    assert.equal(captures[0].spec.baseUrl, 'https://llm-first.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')
    assert.equal(await captures[0].resolveKey(), KEY_B)
    await manager.call('apikey.setKey', { provider: spec.id, apiKey: 'llm-next:' + KEY_A })
    assert.equal(await captures[0].resolveKey(), null)
    assert.equal(await captures[1].resolveKey(), KEY_A)
    assert.equal(service.values.get(apikeyProvider('bailian').credentialRef), KEY_A)
  } finally { manager.dispose(); await rm(dir, { recursive: true, force: true }) }
})

const CHAT_ROWS = [
  { id: 'agnes-3.0-flash', name: 'Agnes 3.0 Flash', context: 524_288, output: 65_536, attachment: true, reasoning: true, efforts: ['off', 'low', 'high'], defaultEffort: 'off' },
  { id: 'agnes-2.5-pro', name: 'Agnes 2.5 Pro', context: 1_048_576, output: 65_536, attachment: true, reasoning: true, efforts: ['off', 'medium', 'high'] },
]
const FALLBACK_ROWS = [
  { id: 'fallback-flash', name: 'Fallback Flash', context: 128_000, output: 8_192, attachment: false, reasoning: false, efforts: [] },
]

// routes: url → {json?, status?, throw?} 或函数（按调用序次应答）。
function fetchStub(resolve) {
  const calls = []
  const fetch = async (input, init = {}) => {
    const url = String(input)
    calls.push({ url, headers: init.headers ?? {} })
    const out = resolve(url, calls.length)
    if (out === undefined) return new Response(JSON.stringify({ error: 'unstubbed' }), { status: 404 })
    if (out instanceof Response) return out
    if (out.throw !== undefined) throw out.throw
    return new Response(JSON.stringify(out.json ?? {}), { status: out.status ?? 200 })
  }
  return { calls, fetch }
}

const catalogRoutes = (json, { status = 200 } = {}) =>
  url => url.startsWith('https://api.example.test/v1/models') ? { json, status } : undefined

function specStub(overrides = {}) {
  const { catalog = {}, balance = null, ...rest } = overrides
  return {
    id: 'agnes',
    title: 'Agnes',
    endpoint: 'https://api.example.test',
    chatPath: '/v1/chat/completions',
    baseUrl: 'https://api.example.test/v1',
    credentialRef: 'TEST_AGNES_API_KEY',
    catalog: {
      request: (key, cursor) => ({
        url: 'https://api.example.test/v1/models' + (cursor ? `?after_id=${cursor}` : ''),
        headers: { authorization: `Bearer ${key}` },
      }),
      parse: json => (Array.isArray(json?.data) ? json.data : []).map(item => ({
        id: item.id, name: item.name ?? item.id,
        context: item.context ?? 0, output: item.output ?? 0,
        attachment: item.attachment === true, reasoning: item.reasoning === true,
        efforts: Array.isArray(item.efforts) ? item.efforts : [],
        ...(item.defaultEffort ? { defaultEffort: item.defaultEffort } : {}),
      })),
      ...catalog,
    },
    fallback: FALLBACK_ROWS,
    balance,
    ...rest,
  }
}

async function tempPaths(t) {
  const dir = await mkdtemp(join(tmpdir(), 'apikey-channel-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return {
    stateFile: join(dir, 'state.json'),
    catalogFile: join(dir, 'catalog.json'),
    modelSettingsFile: join(dir, 'models.json'),
  }
}

function makeManager(t, { spec, fetch, llm, credentials, loadLlmAdapter, modelSettings, browserLogin } = {}) {
  const paths = {}
  return (async () => {
    const files = await tempPaths(t)
    Object.assign(paths, files)
    const creds = credentials ?? credentialsFixture()
    const net = fetch ?? fetchStub(() => undefined)
    const builds = { next: 0, calls: 0 }
    const manager = createApiKeyManager(
      context(creds, { llm: llm ?? llmStub() }),
      spec ?? specStub(),
      {
        ...files,
        fetch: net.fetch,
        modelSettings: modelSettings ?? modelSettingsStub(),
        loadLlmAdapter: loadLlmAdapter ?? adapterLoader(builds),
        ...(browserLogin ? { browserLogin } : {}),
      },
    )
    return { manager, creds, net, builds, files, llm: llm ?? null }
  })()
}

test('API Key 目录正文超限：最多读取 cap+1 后取消', async t => {
  const cap = 1024
  const chunks = [new Uint8Array(cap).fill(65), Uint8Array.of(66), Uint8Array.of(67)]
  let delivered = 0, cancelled = false
  const body = new ReadableStream({
    pull(controller) {
      const chunk = chunks.shift()
      if (!chunk) return controller.close()
      delivered += chunk.byteLength
      controller.enqueue(chunk)
    },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 })
  const spec = specStub({ catalog: { request: key => ({
    url: 'https://api.example.test/v1/models', headers: { authorization: `Bearer ${key}` }, maxBytes: cap,
  }) } })
  const creds = credentialsFixture()
  creds.values.set(spec.credentialRef, KEY_A)
  const { manager } = await makeManager(t, {
    spec,
    credentials: creds,
    fetch: { fetch: async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }) },
  })
  t.after(() => manager.dispose())
  const snapshot = await manager.call('apikey.snapshot', { provider: spec.id })
  assert.equal(delivered, cap + 1)
  assert.equal(cancelled, true)
  assert.equal(snapshot.catalogSource, 'fallback')
  assert.equal(snapshot.catalogError, true)
})

test('API Key 错误正文只读 4KiB 并取消剩余响应', async t => {
  const cap = 4096
  const chunks = [new Uint8Array(cap).fill(65), Uint8Array.of(66)]
  let delivered = 0, cancelled = false
  const body = new ReadableStream({
    pull(controller) {
      const chunk = chunks.shift()
      if (!chunk) return controller.close()
      delivered += chunk.byteLength
      controller.enqueue(chunk)
    },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 })
  const spec = specStub()
  const creds = credentialsFixture()
  creds.values.set(spec.credentialRef, KEY_A)
  const { manager } = await makeManager(t, {
    spec,
    credentials: creds,
    fetch: { fetch: async () => new Response(body, { status: 500, headers: { 'content-type': 'application/json' } }) },
  })
  t.after(() => manager.dispose())
  const snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(delivered, cap)
  assert.equal(cancelled, true)
  assert.equal(snapshot.catalogError, true)
})

// ---- 基础：无 Key → fallback，不注册 ---------------------------------------
test('限速快照随当前 Key，换 Key 后忽略旧适配器的迟到事件', async t => {
  const adapters = []
  const hits = []
  const manager = createApiKeyManager(context(credentialsFixture(), { llm: llmStub() }), specStub(), {
    ...await tempPaths(t), env: {}, fetch: fetchStub(() => undefined).fetch,
    modelSettings: modelSettingsStub(), onRateLimit: hit => hits.push(hit),
    loadLlmAdapter: async () => ({ onRateLimit, providerId }) => {
      adapters.push(onRateLimit)
      return { adapter: {}, providerIds: [providerId] }
    },
  })
  t.after(() => manager.dispose())
  const call = (method, payload) => manager.call(`apikey.${method}`, { provider: 'agnes', ...payload })
  await call('setKey', { apiKey: KEY_A })
  await call('setEnabled', { enabled: true })
  const hit = { until: Date.now() + 60_000, reason: 'tpm', estimated: true }
  await adapters[0](hit)
  await adapters[0]({ ...hit, until: hit.until - 1 })
  assert.deepEqual((await call('snapshot')).rateLimit, hit)
  await call('setKey', { apiKey: KEY_B })
  await adapters[0]({ ...hit, until: hit.until + 1000 })
  assert.equal((await call('snapshot')).rateLimit, null)
  assert.deepEqual(hits, [hit])
})

test('重启后首次快照恢复已开启的 API Key 提供方', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture()
  const make = llm => createApiKeyManager(context(creds, { llm }), specStub(), {
    ...files, env: {}, fetch: fetchStub(() => undefined).fetch,
    modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  const payload = { provider: 'agnes' }
  const first = make(llmStub())
  try {
    await first.call('apikey.setKey', { ...payload, apiKey: KEY_A })
    await first.call('apikey.setEnabled', { ...payload, enabled: true })
  } finally { first.dispose() }
  const llm = llmStub()
  const restarted = make(llm)
  t.after(() => restarted.dispose())
  assert.equal((await restarted.collectSnapshot()).registered, true)
  assert.equal((await restarted.collectSnapshot()).registered, true)
  assert.equal(llm.registrations.length, 1)
})

test('无 Key：目录回落 fallback、不注册、余额为 null', async t => {
  const files = await tempPaths(t)
  const llm = llmStub()
  const net = fetchStub(() => undefined)
  const manager = createApiKeyManager(context(credentialsFixture(), { llm }), specStub(), {
    ...files, fetch: net.fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  const snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(snapshot.hasKey, false)
  assert.equal(snapshot.enabled, false)
  assert.equal(snapshot.registered, false)
  assert.equal(snapshot.catalogSource, 'fallback')
  assert.equal(snapshot.catalogError, false)
  assert.deepEqual(snapshot.models.map(row => row.id), ['fallback-flash'])
  assert.equal(snapshot.balance, null)
  assert.equal(llm.registrations.length, 0)
  assert.equal(net.calls.length, 0)
})

// ---- Key：写入凭据、拉远端目录并缓存 ---------------------------------------
test('setKey：写入凭据引用、按 Key 拉远端目录并落缓存', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture()
  const net = fetchStub(catalogRoutes({ data: CHAT_ROWS }))
  const manager = createApiKeyManager(context(creds, { llm: llmStub() }), specStub(), {
    ...files, fetch: net.fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  const result = await manager.call('apikey.setKey', { provider: 'agnes', apiKey: `  ${KEY_A}  ` })
  // 凭据写成功即成功；`published` 区分「已保存」与「已发布」（发布失败不得报成保存失败）。
  assert.deepEqual(result, { hasApiKey: true, published: true })
  // 凭据按引用名保存、保存前 trim。
  assert.equal(creds.values.get('TEST_AGNES_API_KEY'), KEY_A)
  const snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(snapshot.hasKey, true)
  assert.equal(snapshot.catalogSource, 'remote')
  assert.equal(snapshot.catalogError, false)
  assert.deepEqual(snapshot.models.map(row => row.id), CHAT_ROWS.map(row => row.id))
  // 目录请求带 Bearer Key；缓存文件按 Key 的 sha256 前 12 位分 scope。
  assert.equal(net.calls.filter(call => call.url.startsWith('https://api.example.test/v1/models')).length, 1)
  assert.equal(net.calls[0].headers.authorization, `Bearer ${KEY_A}`)
  const cached = JSON.parse(readFileSync(files.catalogFile, 'utf8'))
  assert.equal(cached.scope, scopeOf(KEY_A))
  assert.equal(cached.models.length, 2)
})

test('setKey：非字符串、空白与超长 Key 一律拒绝且不写凭据', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture()
  const manager = createApiKeyManager(context(creds, { llm: llmStub() }), specStub(), {
    ...files, fetch: fetchStub(() => undefined).fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  for (const apiKey of [undefined, '', '   ', 'x'.repeat(4097), 42, 'sk-aaaa bbbb', 'sk-aaaa\nbbbb', 'sk-aaaa　bbbb']) {
    await assert.rejects(() => manager.call('apikey.setKey', { provider: 'agnes', apiKey }), /API Key 无效/)
  }
  assert.equal(creds.values.size, 0)
  // 首尾空白合法（trim 后无内部空白）：正常保存。
  const ok = await manager.call('apikey.setKey', { provider: 'agnes', apiKey: '  sk-valid-key  \n' })
  assert.equal(ok.hasApiKey, true)
  assert.equal(creds.values.get('TEST_AGNES_API_KEY'), 'sk-valid-key')
})

// 真实事故回归：凭据已经落盘、随后的发布环节抛错时，setKey 不得报成「保存失败」。
// 旧实现让 `refreshRouting()` 的异常冒泡，于是凭据写进去了而界面报「操作失败」，
// 用户反复重填也永远失败 —— 现象就是「API Key 无法保存」。
//
// 注意两点（都是真实约束）：
// 1. `loadCatalog()` 自己会吞掉 fetch / `catalog.request` / 解析异常（那是
//    「回落缓存 → 再回落兜底表」的设计）；
// 2. `refreshRouting()` 在渠道**关闭**时直接早返回，压根不会走到适配器工厂。
// 所以必须「先启用、再换一把 Key」，并让适配器工厂抛错，才构造得出
// 「凭据已落盘、发布失败」这条路径（真实场景对应宿主 `emitAdaptersUpdated()`
// 抛错、适配器模块缺失等）。
test('setKey：发布失败不等于保存失败（凭据已落盘则返回 published:false）', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture()
  // 装配开关：启用阶段必须成功（`setEnabled` 失败会回滚并报「未能启用」，
  // 那是另一条路径），启用之后才打开，才落在「换 Key 后的发布」这条路径上。
  let failAdapter = false
  const manager = createApiKeyManager(context(creds, { llm: llmStub() }), specStub(), {
    ...files,
    fetch: fetchStub(catalogRoutes({ data: CHAT_ROWS })).fetch,
    modelSettings: modelSettingsStub(),
    loadLlmAdapter: async () => {
      if (failAdapter) throw new Error('adapter factory exploded')
      return adapterLoader()()
    },
  })
  t.after(() => manager.dispose())
  await manager.call('apikey.setKey', { provider: 'agnes', apiKey: KEY_A })
  await manager.call('apikey.setEnabled', { provider: 'agnes', enabled: true })
  failAdapter = true
  const result = await manager.call('apikey.setKey', { provider: 'agnes', apiKey: KEY_B })
  assert.equal(result.hasApiKey, true)
  assert.equal(result.published, false)
  // 新 Key 确实落盘了：重试不会因为「上次失败」而卡住。
  assert.equal(creds.values.get('TEST_AGNES_API_KEY'), KEY_B)
  const snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(snapshot.hasKey, true)
  assert.equal(snapshot.registered, false, '新套餐发布失败时不可继续发布旧套餐的目录')
})

// ---- 远端失败：回落缓存 → 再回落 fallback ----------------------------------
test('远端失败：有缓存用缓存（catalogError），无缓存用 fallback', async t => {
  const files = await tempPaths(t)
  // 预置该 Key scope 下的缓存目录行。
  await saveCatalogCache(files.catalogFile, CHAT_ROWS.slice(0, 1), scopeOf(KEY_A))
  const creds = credentialsFixture(new Map([['TEST_AGNES_API_KEY', KEY_A]]))
  const net = fetchStub(url => url.startsWith('https://api.example.test/v1/models') ? { status: 503 } : undefined)
  const manager = createApiKeyManager(context(creds, { llm: llmStub() }), specStub(), {
    ...files, fetch: net.fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  const snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(snapshot.catalogSource, 'cached')
  assert.equal(snapshot.catalogError, true)
  assert.deepEqual(snapshot.models.map(row => row.id), [CHAT_ROWS[0].id])

  // 同一渠道但没有缓存文件的另一实例：直接回落 fallback。
  const files2 = await tempPaths(t)
  const manager2 = createApiKeyManager(context(creds, { llm: llmStub() }), specStub(), {
    ...files2, fetch: net.fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager2.dispose())
  const snapshot2 = await manager2.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(snapshot2.catalogSource, 'fallback')
  assert.equal(snapshot2.catalogError, true)
  assert.deepEqual(snapshot2.models.map(row => row.id), ['fallback-flash'])
})

// ---- 分页（云知声式游标） ---------------------------------------------------
test('分页：按 next 游标拉满并合并去重', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture(new Map([['TEST_AGNES_API_KEY', KEY_A]]))
  const pages = {
    'https://api.example.test/v1/models': { json: { data: [CHAT_ROWS[0], CHAT_ROWS[1]], has_more: true, last_id: CHAT_ROWS[1].id } },
    'https://api.example.test/v1/models?after_id=agnes-2.5-pro': { json: { data: [CHAT_ROWS[1], { id: 'agnes-2.5-pro-theta', context: 0, output: 0 }], has_more: false } },
  }
  const net = fetchStub(url => pages[url])
  const spec = specStub({
    catalog: {
      request: (key, cursor) => ({
        url: 'https://api.example.test/v1/models' + (cursor ? `?after_id=${cursor}` : ''),
        headers: { 'x-api-key': key },
      }),
      next: json => json?.has_more ? json.last_id : undefined,
    },
  })
  const manager = createApiKeyManager(context(creds, { llm: llmStub() }), spec, {
    ...files, fetch: net.fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  const snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(snapshot.catalogSource, 'remote')
  assert.equal(net.calls.length, 2)
  // 第二页重复返回的 agnes-2.5-pro 只保留第一次出现。
  assert.deepEqual(snapshot.models.map(row => row.id), ['agnes-3.0-flash', 'agnes-2.5-pro', 'agnes-2.5-pro-theta'])
})

test('分页：游标不断时最多拉 20 页', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture(new Map([['TEST_AGNES_API_KEY', KEY_A]]))
  const net = fetchStub(url => url.startsWith('https://api.example.test/v1/models')
    ? { json: { data: [{ id: `m-${net.calls.length}` }], has_more: true, last_id: `c-${net.calls.length}` } }
    : undefined)
  const spec = specStub({
    catalog: {
      request: (key, cursor) => ({ url: 'https://api.example.test/v1/models' + (cursor ? `?after_id=${cursor}` : ''), headers: {} }),
      next: json => json?.has_more ? json.last_id : undefined,
    },
  })
  const manager = createApiKeyManager(context(creds, { llm: llmStub() }), spec, {
    ...files, fetch: net.fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  const snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(snapshot.catalogSource, 'remote')
  assert.equal(net.calls.length, 20)
  assert.equal(snapshot.models.length, 20)
})

// ---- 目录复用与并发合并 ----------------------------------------------------
test('目录 60 秒内复用、并发请求合并为一个在途请求', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture(new Map([['TEST_AGNES_API_KEY', KEY_A]]))
  let release
  const gate = new Promise(resolve => { release = resolve })
  let started = 0
  const net = { calls: [], fetch: async url => {
    net.calls.push(String(url))
    started += 1
    if (started === 1) await gate // 第一个在途请求挂起，并发者应合并进来
    return new Response(JSON.stringify({ data: CHAT_ROWS }), { status: 200 })
  } }
  const manager = createApiKeyManager(context(creds, { llm: llmStub() }), specStub(), {
    ...files, fetch: net.fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  const pending = Promise.all([
    manager.call('apikey.snapshot', { provider: 'agnes' }),
    manager.call('apikey.snapshot', { provider: 'agnes' }),
  ])
  await new Promise(resolve => setTimeout(resolve, 20))
  release()
  const [a, b] = await pending
  assert.equal(net.calls.length, 1)
  assert.equal(a.catalogSource, 'remote')
  assert.equal(b.catalogSource, 'remote')
  // 60 秒窗口内第三次读不再发请求；invalidate 后才会重新拉。
  await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(net.calls.length, 1)
  manager.invalidate()
  await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(net.calls.length, 2)
})

// ---- 启用开关与适配器注册 ---------------------------------------------------
test('setEnabled：启用触发 registerAdapter，关闭释放注册并持久化开关', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture()
  const llm = llmStub()
  const net = fetchStub(catalogRoutes({ data: CHAT_ROWS }))
  const builds = { next: 0, calls: 0 }
  const manager = createApiKeyManager(context(creds, { llm }), specStub(), {
    ...files, fetch: net.fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(builds),
  })
  t.after(() => manager.dispose())

  // 没 Key 时启用：开关照写，但注册条件不满足 → providerRegistered false。
  const noKey = await manager.call('apikey.setEnabled', { provider: 'agnes', enabled: true })
  assert.deepEqual(noKey, { enabled: true, providerRegistered: false })
  assert.equal(llm.registrations.length, 0)

  await manager.call('apikey.setKey', { provider: 'agnes', apiKey: KEY_A })
  const on = await manager.call('apikey.setEnabled', { provider: 'agnes', enabled: true })
  assert.deepEqual(on, { enabled: true, providerRegistered: true })
  assert.equal(llm.registrations.length, 1)
  assert.deepEqual(llm.registrations[0].providerIds, ['agnes'])
  assert.equal(llm.registrations[0].adapter.marker, 'adapter-1')
  assert.equal(llm.emitCount >= 1, true)

  // 开关持久化到 stateFile（0o600 内容 {enabled, toolsEnabled}），新实例读回。
  assert.deepEqual(JSON.parse(readFileSync(files.stateFile, 'utf8')), { enabled: true, toolsEnabled: false })

  const off = await manager.call('apikey.setEnabled', { provider: 'agnes', enabled: false })
  assert.deepEqual(off, { enabled: false, providerRegistered: false })
  assert.equal(llm.registrations[0].released, true)
  const snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(snapshot.registered, false)
})

test('启用但注册失败：回滚开关并抛错，stateFile 还原为 false', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture(new Map([['TEST_AGNES_API_KEY', KEY_A]]))
  const net = fetchStub(catalogRoutes({ data: CHAT_ROWS }))
  const manager = createApiKeyManager(context(creds, { llm: llmStub({ failRegister: true }) }), specStub(), {
    ...files, fetch: net.fetch, modelSettings: modelSettingsStub(),
    loadLlmAdapter: adapterLoader({ next: 0, calls: 0 }),
  })
  t.after(() => manager.dispose())
  await assert.rejects(
    () => manager.call('apikey.setEnabled', { provider: 'agnes', enabled: true }),
    /模型提供方未能启用/,
  )
  const saved = JSON.parse(readFileSync(files.stateFile, 'utf8'))
  assert.equal(saved.enabled, false)
  const snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(snapshot.enabled, false)
  assert.equal(snapshot.registered, false)
})

// ---- 换 Key：旧 scope 的缓存与内存复用都读不到 ------------------------------
test('换 Key：旧缓存隔离，新 Key 远端失败时回落自身 fallback', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture()
  // 只有 KEY_A 有远端目录与缓存；KEY_B 一律 503。
  await saveCatalogCache(files.catalogFile, CHAT_ROWS.slice(0, 1), scopeOf(KEY_A))
  const net = fetchStub(url => {
    if (!url.startsWith('https://api.example.test/v1/models')) return undefined
    return url.includes('after_id') ? { status: 503 } : { status: 503 }
  })
  const netA = fetchStub(catalogRoutes({ data: CHAT_ROWS }))
  let currentFetch = netA.fetch
  const fetch = (input, init) => currentFetch(input, init)
  const manager = createApiKeyManager(context(creds, { llm: llmStub() }), specStub(), {
    ...files, fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  await manager.call('apikey.setKey', { provider: 'agnes', apiKey: KEY_A })
  let snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(snapshot.catalogSource, 'remote')

  // 换成 KEY_B 后远端 503：读不到 KEY_A scope 的缓存，回落 fallback。
  currentFetch = net.fetch
  await manager.call('apikey.setKey', { provider: 'agnes', apiKey: KEY_B })
  snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(snapshot.catalogSource, 'fallback')
  assert.equal(snapshot.catalogError, true)
  assert.deepEqual(snapshot.models.map(row => row.id), ['fallback-flash'])
})

test('换 Key 后迟到的目录不得串入新套餐的适配器或覆盖磁盘缓存', async t => {
  const llm = llmStub()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let holdOld = false
  const fetch = { async fetch(_url, init) {
    const old = init.headers.authorization === `Bearer ${KEY_A}`
    if (old && holdOld) { entered.resolve(); await release.promise }
    return Response.json({ data: [{ id: old ? 'old-plan-only' : 'new-plan-only' }] })
  } }
  const { manager, files } = await makeManager(t, { llm, fetch })
  t.after(() => manager.dispose())
  const key = apiKey => manager.call('apikey.setKey', { provider: 'agnes', apiKey })
  await key(KEY_A)
  await manager.call('apikey.setEnabled', { provider: 'agnes', enabled: true })
  const oldResolve = llm.registrations[0].adapter.resolveKey
  holdOld = true
  manager.invalidate()
  const pending = manager.collectSnapshot()
  await entered.promise
  try { assert.equal((await key(KEY_B)).published, true) } finally { release.resolve() }
  await assert.rejects(pending, /目录已变化/)
  const active = llm.registrations.filter(entry => !entry.released)
  assert.equal(active.length, 1)
  assert.deepEqual(active[0].adapter.rows.map(row => row.id), ['new-plan-only'])
  assert.equal(JSON.parse(readFileSync(files.catalogFile, 'utf8')).scope, scopeOf(KEY_B))
  assert.equal(await oldResolve(), null, '旧目录构建的适配器不能取得新套餐的 Key')
  assert.deepEqual((await manager.collectSnapshot()).models.map(row => row.id), ['new-plan-only'])
})

// ---- 模型写操作 -------------------------------------------------------------
test('模型开关/参数写后重新发布；resetModels 返回启用 id', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture()
  const llm = llmStub()
  const net = fetchStub(catalogRoutes({ data: CHAT_ROWS }))
  const builds = { next: 0, calls: 0 }
  const settings = modelSettingsStub()
  const manager = createApiKeyManager(context(creds, { llm }), specStub(), {
    ...files, fetch: net.fetch, modelSettings: settings, loadLlmAdapter: adapterLoader(builds),
  })
  t.after(() => manager.dispose())
  await manager.call('apikey.setKey', { provider: 'agnes', apiKey: KEY_A })
  await manager.call('apikey.setEnabled', { provider: 'agnes', enabled: true })
  assert.equal(llm.registrations[0].adapter.marker, 'adapter-1')

  // 关闭一个模型 → 重新发布（同一次注册、换代理指向），返回 {modelId, enabled}。
  const off = await manager.call('apikey.setModelEnabled', { provider: 'agnes', modelId: 'agnes-2.5-pro', enabled: false })
  assert.deepEqual(off, { modelId: 'agnes-2.5-pro', enabled: false })
  assert.equal(llm.registrations.length, 1)
  assert.equal(llm.registrations[0].adapter.marker, 'adapter-2')
  // 适配器收到的是启用的描述行（只剩 flash）。
  const snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  const pro = snapshot.models.find(row => row.id === 'agnes-2.5-pro')
  assert.equal(pro.enabled, false)

  // 写参数 → 返回 {modelId, ...描述字段除 id/name/enabled}，再次重新发布。
  const patched = await manager.call('apikey.setModelParams', {
    provider: 'agnes', modelId: 'agnes-3.0-flash',
    params: { reasoningEffort: 'high', maxTokens: 12_345 },
  })
  assert.equal(patched.modelId, 'agnes-3.0-flash')
  assert.equal(patched.effectiveEffort, 'high')
  assert.equal(patched.maxOutputLength, 12_345)
  assert.equal(Object.hasOwn(patched, 'id'), false)
  assert.equal(Object.hasOwn(patched, 'name'), false)
  assert.equal(Object.hasOwn(patched, 'enabled'), false)
  assert.equal(llm.registrations[0].adapter.marker, 'adapter-3')

  // resetModels → 全部恢复启用，返回启用行 id。
  const reset = await manager.call('apikey.resetModels', { provider: 'agnes' })
  assert.deepEqual(reset, { enabledModelIds: ['agnes-3.0-flash', 'agnes-2.5-pro'] })
  assert.equal(settings.state.disabled.size, 0)
  assert.equal(llm.registrations[0].adapter.marker, 'adapter-4')
})

test('模型写失败（发布异常）：设置回滚到写前状态并抛错', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture()
  const llm = llmStub()
  const net = fetchStub(catalogRoutes({ data: CHAT_ROWS }))
  const builds = { next: 0, calls: 0 }
  const settings = modelSettingsStub()
  // 第 1 次构建成功（注册用），从第 2 次起构建失败。
  const loadLlmAdapter = adapterLoader(builds, calls => calls >= 2)
  const manager = createApiKeyManager(context(creds, { llm }), specStub(), {
    ...files, fetch: net.fetch, modelSettings: settings, loadLlmAdapter,
  })
  t.after(() => manager.dispose())
  await manager.call('apikey.setKey', { provider: 'agnes', apiKey: KEY_A })
  await manager.call('apikey.setEnabled', { provider: 'agnes', enabled: true })
  assert.equal(llm.registrations[0].adapter.marker, 'adapter-1')

  await assert.rejects(
    () => manager.call('apikey.setModelEnabled', { provider: 'agnes', modelId: 'agnes-2.5-pro', enabled: false }),
    /模型设置更新失败/,
  )
  // 逆操作已回放：pro 仍是启用状态。
  assert.equal(settings.state.disabled.has('agnes-2.5-pro'), false)
  const snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(snapshot.models.find(row => row.id === 'agnes-2.5-pro').enabled, true)
})

test('模型参数发布失败：真实存储按完整原始映射回滚（空/非空/新增字段）', async t => {
  const originals = [
    { disabled: {}, params: { 'agnes-3.0-flash': {} } },
    {
      disabled: { 'agnes-2.5-pro': true },
      params: {
        'agnes-3.0-flash': { maxTokens: 4096, contextWindow: 200_000 },
        'not-in-current-catalog': { supportsImage: false },
      },
    },
  ]
  for (const [index, original] of originals.entries()) await t.test(`原始映射 ${index}`, async t => {
    const files = await tempPaths(t)
    await writeFile(files.modelSettingsFile, JSON.stringify(original))
    const creds = credentialsFixture()
    const builds = { next: 0, calls: 0 }
    const manager = createApiKeyManager(context(creds, { llm: llmStub() }), specStub(), {
      ...files,
      fetch: fetchStub(catalogRoutes({ data: CHAT_ROWS })).fetch,
      loadLlmAdapter: adapterLoader(builds, calls => calls >= 2),
    })
    t.after(() => manager.dispose())
    await manager.call('apikey.setKey', { provider: 'agnes', apiKey: KEY_A })
    await manager.call('apikey.setEnabled', { provider: 'agnes', enabled: true })
    await assert.rejects(manager.call('apikey.setModelParams', {
      provider: 'agnes', modelId: 'agnes-3.0-flash',
      params: { maxTokens: 12_345, supportsImage: false, reasoningEffort: 'high' },
    }), /模型设置更新失败/)
    assert.deepEqual(JSON.parse(readFileSync(files.modelSettingsFile, 'utf8')), original)
  })
})

test('控制台会话清除失败可观测，不返回假成功', async t => {
  const spec = specStub({ consoleCredentialRef: 'TEST_AGNES_CONSOLE' })
  const creds = credentialsFixture(new Map([[spec.consoleCredentialRef, 'session=fixture']]))
  const warnings = []
  creds.unset = async () => { throw new Error('fixture unset failure') }
  const manager = createApiKeyManager(context(creds, { logger: { warn: message => warnings.push(message), error() {}, info() {} } }), spec, {
    ...await tempPaths(t), fetch: fetchStub(() => undefined).fetch,
    modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  await assert.rejects(manager.call('apikey.clearConsoleSession', { provider: spec.id }), /控制台会话清除失败/)
  assert.equal(creds.values.get(spec.consoleCredentialRef), 'session=fixture')
  assert.equal(warnings.length, 1, '清理失败必须留下可观测日志')
})

test('控制台会话清除使在途浏览器登录失效，迟到 Cookie 不得写回', async t => {
  const spec = specStub({
    consoleCredentialRef: 'TEST_AGNES_CONSOLE',
    consoleLogin: {
      url: 'https://console.example.test/login', cookieDomains: ['console.example.test'], cookieNames: ['session'],
      verify: async () => true,
    },
  })
  const creds = credentialsFixture()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let loginSignal = null
  const { manager } = await makeManager(t, { spec, credentials: creds, browserLogin: async options => {
    loginSignal = options.signal
    entered.resolve()
    await release.promise
    return 'session=late-fixture'
  } })
  t.after(() => manager.dispose())
  const pending = manager.call('apikey.consoleLogin', { provider: spec.id })
  await entered.promise
  await manager.call('apikey.clearConsoleSession', { provider: spec.id })
  assert.equal(loginSignal.aborted, true)
  assert.deepEqual(await manager.call('apikey.snapshot', { provider: spec.id, localOnly: true }), { consoleLoginUrl: null })
  release.resolve()
  await assert.rejects(pending, error => error?.name === 'AbortError' || /请求已结束/.test(error?.message ?? ''))
  assert.equal(creds.values.has(spec.consoleCredentialRef), false, '清除后迟到登录不得重建会话')
})

for (const method of ['setConsoleSession', 'clearConsoleSession', 'consoleLogin']) {
  test(`云知声 ${method} 的提交使旧控制台额度失效，包括写入开始后才发出的查询`, async t => {
    const spec = apikeyProvider('unisound')
    const oldCookie = 'session=old-fixture', newCookie = 'session=new-fixture'
    const creds = credentialsFixture(new Map([[spec.credentialRef, KEY_A], [spec.consoleCredentialRef, oldCookie]]))
    const readingOld = Promise.withResolvers(), finishOld = Promise.withResolvers()
    const writing = Promise.withResolvers(), finishWrite = Promise.withResolvers()
    const write = method === 'clearConsoleSession' ? 'unset' : 'set', original = creds[write]
    creds[write] = async (...args) => { writing.resolve(); await finishWrite.promise; return original(...args) }
    const manager = createApiKeyManager(context(creds), spec, {
      ...await tempPaths(t), env: {}, browserLogin: async () => newCookie,
      fetch: async (url, init) => {
        const path = new URL(url).pathname
        if (path.endsWith('/models')) return Response.json({ data: [{ id: 'u2' }] })
        if (path === '/manager/account/info') return Response.json({ errorCode: '0', result: {} })
        if (path !== '/manager/u-plan/subscription/current') throw new Error('unexpected request')
        const old = init.headers.cookie === oldCookie
        if (old) { readingOld.resolve(); await finishOld.promise }
        return Response.json({ errorCode: '0', result: { weeklyPointsRemain: old ? 37 : 0 } })
      },
    })
    t.after(() => manager.dispose())
    const action = manager.call('apikey.' + method, { provider: spec.id, ...(method === 'setConsoleSession' ? { cookie: newCookie } : {}) })
    await writing.promise
    const oldRead = manager.collectSnapshot()
    try {
      await readingOld.promise
      finishWrite.resolve(); await action
      const current = await manager.collectSnapshot()
      assert.equal(current.hasConsoleSession, method !== 'clearConsoleSession')
      if (current.hasConsoleSession) assert.equal(current.quota.windows.find(w => w.id === 'weekly-points').remaining, 0)
      else assert.deepEqual(current.quota, { status: 'needs-console' })
      finishOld.resolve()
      await assert.rejects(oldRead, /控制台会话已变化/)
    } finally { finishWrite.resolve(); finishOld.resolve() }
  })
}

// ---- 余额 -------------------------------------------------------------------
test('余额：成功 → 字段加 updatedAt；parse 为 null → balance 为 null', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture(new Map([['TEST_AGNES_API_KEY', KEY_A]]))
  const net = fetchStub(url => {
    if (url.startsWith('https://api.example.test/v1/models')) return { json: { data: CHAT_ROWS } }
    if (url === 'https://api.example.test/billing/subscription') return { json: { hard_limit_usd: 50 } }
    if (url === 'https://api.example.test/billing/usage') return { json: { total_usage: 12.5 } }
    return undefined
  })
  const spec = specStub({
    balance: {
      requests: key => [
        { url: 'https://api.example.test/billing/subscription', headers: { authorization: `Bearer ${key}` } },
        { url: 'https://api.example.test/billing/usage', headers: { authorization: `Bearer ${key}` } },
      ],
      parse: jsons => ({ used: jsons[1].total_usage, limit: jsons[0].hard_limit_usd, unlimited: false, unit: 'usd' }),
    },
  })
  const manager = createApiKeyManager(context(creds, { llm: llmStub() }), spec, {
    ...files, fetch: net.fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  const snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(snapshot.balance.used, 12.5)
  assert.equal(snapshot.balance.limit, 50)
  assert.equal(snapshot.balance.unlimited, false)
  assert.equal(snapshot.balance.unit, 'usd')
  assert.equal(typeof snapshot.balance.updatedAt, 'number')
  assert.equal(snapshot.catalogSource, 'remote')
})

test('余额：任一请求异常 → {error:true}，不影响目录；parse 返回 null → balance 为 null', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture(new Map([['TEST_AGNES_API_KEY', KEY_A]]))
  let balanceStatus = 500
  const net = fetchStub(url => {
    if (url.startsWith('https://api.example.test/v1/models')) return { json: { data: CHAT_ROWS } }
    if (url.startsWith('https://api.example.test/billing')) return { status: balanceStatus }
    return undefined
  })
  const spec = specStub({
    balance: {
      requests: key => [{ url: 'https://api.example.test/billing/subscription', headers: {} }],
      parse: jsons => null,
    },
  })
  const manager = createApiKeyManager(context(creds, { llm: llmStub() }), spec, {
    ...files, fetch: net.fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  // 请求失败：{error:true}，目录仍是 remote。
  let snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.deepEqual(snapshot.balance, { error: true })
  assert.equal(snapshot.catalogSource, 'remote')
  assert.equal(snapshot.catalogError, false)
  // 请求成功但 parse 返回 null。
  balanceStatus = 200
  snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(snapshot.balance, null)
})

// ---- Key 不泄漏 --------------------------------------------------------------
test('Key 不出现在任何返回值与错误文案里', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture(new Map([['TEST_AGNES_API_KEY', KEY_A]]))
  const net = fetchStub(url => {
    if (url.startsWith('https://api.example.test/v1/models')) return { json: { data: CHAT_ROWS } }
    if (url.startsWith('https://api.example.test/billing')) return new Response(`failure mentions ${KEY_A}`, { status: 500 })
    return undefined
  })
  const spec = specStub({
    balance: {
      requests: key => [{ url: 'https://api.example.test/billing/x', headers: {} }],
      parse: () => { throw new Error(`boom ${KEY_A}`) },
    },
  })
  const manager = createApiKeyManager(context(creds, { llm: llmStub() }), spec, {
    ...files, fetch: net.fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  const snapshot = await manager.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal(JSON.stringify(snapshot).includes('sk-test-key'), false)
  assert.equal(JSON.stringify(snapshot).includes('SECRET'), false)
  const results = [
    await manager.call('apikey.setEnabled', { provider: 'agnes', enabled: true }),
    await manager.call('apikey.setEnabled', { provider: 'agnes', enabled: false }),
  ]
  assert.equal(JSON.stringify(results).includes(KEY_A), false)
  for (const call of [
    () => manager.call('apikey.setKey', { provider: 'agnes', apiKey: '  ' }),
    () => manager.call('apikey.snapshot', { provider: 'other' }),
    () => manager.call('apikey.unknown', { provider: 'agnes' }),
  ]) {
    await assert.rejects(call, error => {
      assert.equal(String(error?.message ?? error).includes(KEY_A), false)
      assert.equal(String(error?.message ?? error).includes('SECRET'), false)
      return true
    })
  }
})

// ---- 拒绝路径 ---------------------------------------------------------------
test('provider 不匹配与未知方法被拒绝', async t => {
  const files = await tempPaths(t)
  const manager = createApiKeyManager(context(credentialsFixture(), { llm: llmStub() }), specStub(), {
    ...files, fetch: fetchStub(() => undefined).fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  await assert.rejects(() => manager.call('apikey.snapshot', { provider: 'unisound' }), /不支持此渠道/)
  await assert.rejects(() => manager.call('apikey.setEnabled', { provider: 'other', enabled: true }), /不支持此渠道/)
  await assert.rejects(() => manager.call('apikey.setEnabled', {}), /不支持此渠道/)
  await assert.rejects(() => manager.call('apikey.nope', { provider: 'agnes' }), /不支持此操作/)
  await assert.rejects(() => manager.call('plan.snapshot', { provider: 'agnes' }), /不支持此操作/)
})

test('dispose：幂等，释放注册，之后所有 call 抛「请求已结束」', async t => {
  const files = await tempPaths(t)
  const creds = credentialsFixture()
  const llm = llmStub()
  const net = fetchStub(catalogRoutes({ data: CHAT_ROWS }))
  const manager = createApiKeyManager(context(creds, { llm }), specStub(), {
    ...files, fetch: net.fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  await manager.call('apikey.setKey', { provider: 'agnes', apiKey: KEY_A })
  await manager.call('apikey.setEnabled', { provider: 'agnes', enabled: true })
  assert.equal(llm.registrations.length, 1)
  manager.dispose()
  manager.dispose() // 幂等
  assert.equal(llm.registrations[0].released, true)
  for (const method of APIKEY_METHODS) {
    await assert.rejects(() => manager.call(method, { provider: 'agnes' }), /请求已结束/)
  }
})

test('collectSnapshot 与 call(apikey.snapshot) 等价', async t => {
  const files = await tempPaths(t)
  const manager = createApiKeyManager(context(credentialsFixture(), { llm: llmStub() }), specStub(), {
    ...files, fetch: fetchStub(() => undefined).fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  const [direct, collected] = await Promise.all([
    manager.call('apikey.snapshot', { provider: 'agnes' }),
    manager.collectSnapshot(),
  ])
  assert.deepEqual(collected.models.map(row => row.id), direct.models.map(row => row.id))
  assert.equal(collected.catalogSource, direct.catalogSource)
})

test('已中止的 signal 立即抛错', async t => {
  const files = await tempPaths(t)
  const manager = createApiKeyManager(context(credentialsFixture(), { llm: llmStub() }), specStub(), {
    ...files, fetch: fetchStub(() => undefined).fetch, modelSettings: modelSettingsStub(), loadLlmAdapter: adapterLoader(),
  })
  t.after(() => manager.dispose())
  const aborted = AbortSignal.abort()
  await assert.rejects(() => manager.call('apikey.snapshot', { provider: 'agnes' }, aborted))
  await assert.rejects(() => manager.call('apikey.setEnabled', { provider: 'agnes', enabled: true }, aborted))
})

// ── 控制台会话手机登录：proxy 主路径 / relay 兜底，共用验证与写回链路 ──────────
const bailuVerifyFetch = async url => {
  assert.equal(String(url), 'https://bailucode.com/api/auth')
  return Response.json({ success: true, user: { id: 1 } })
}

test('白鹿 proxy 模式：反代收割走同一验证/写回链路，登录地址经 localOnly 快照透出', async t => {
  const spec = apikeyProvider('bailu')
  const creds = credentialsFixture()
  const entered = Promise.withResolvers()
  let disposedProxy = false
  const manager = createApiKeyManager(context(creds), spec, {
    ...await tempPaths(t), fetch: bailuVerifyFetch,
    consoleProxyLogin: async options => {
      options.onUrl('http://127.0.0.1:39999')
      entered.resolve()
      return { result: Promise.resolve('PHPSESSID=proxy-fixture'), dispose() { disposedProxy = true } }
    },
  })
  t.after(() => manager.dispose())
  const pending = manager.call('apikey.consoleLogin', { provider: 'bailu', method: 'proxy' })
  await entered.promise
  assert.deepEqual(await manager.call('apikey.snapshot', { provider: 'bailu', localOnly: true }),
    { consoleLoginUrl: 'http://127.0.0.1:39999' })
  assert.deepEqual(await pending, { signedIn: true, hasConsoleSession: true })
  assert.equal(creds.values.get(spec.consoleCredentialRef), 'PHPSESSID=proxy-fixture')
  assert.equal(disposedProxy, true, '写回后反代服务必须关闭')
  assert.deepEqual(await manager.call('apikey.snapshot', { provider: 'bailu', localOnly: true }), { consoleLoginUrl: null })
})

test('未声明反代能力的渠道拒绝 proxy 模式', async t => {
  const spec = apikeyProvider('qianfan')
  const manager = createApiKeyManager(context(credentialsFixture()), spec, {
    ...await tempPaths(t), fetch: bailuVerifyFetch,
    consoleProxyLogin: async () => assert.fail('未声明能力不得启动反代'),
  })
  t.after(() => manager.dispose())
  await assert.rejects(manager.call('apikey.consoleLogin', { provider: 'qianfan', method: 'proxy' }), /不支持此操作/)
})

test('云知声 proxy 模式：默认 verifyUrl 判据经反代收割写回', async t => {
  const spec = apikeyProvider('unisound')
  const creds = credentialsFixture()
  const manager = createApiKeyManager(context(creds), spec, {
    ...await tempPaths(t),
    fetch: async url => {
      assert.equal(String(url), 'https://maas.unisound.com/manager/account/info')
      return Response.json({ errorCode: '0', result: { uid: 1 } })
    },
    consoleProxyLogin: async options => {
      options.onUrl('http://127.0.0.1:39998')
      return { result: Promise.resolve('JSESSIONID=unisound-fixture'), dispose() {} }
    },
  })
  t.after(() => manager.dispose())
  assert.deepEqual(await manager.call('apikey.consoleLogin', { provider: 'unisound', method: 'proxy' }),
    { signedIn: true, hasConsoleSession: true })
  assert.equal(creds.values.get(spec.consoleCredentialRef), 'JSESSIONID=unisound-fixture')
})

test('蚂蚁桌面浏览器登录：接受 host/父域会话 Cookie，复验后写回并拒绝 proxy', async t => {
  const spec = apikeyProvider('antmaas')
  const creds = credentialsFixture()
  const expected = 'ALIPAYJSESSIONID=ant-session-fixture; authorization=ant-token-fixture'
  let clock = 1000, verifyCalls = 0
  const manager = createApiKeyManager(context(creds), spec, {
    ...await tempPaths(t), consoleClock: () => clock,
    fetch: async (url, init) => {
      verifyCalls += 1
      assert.equal(String(url), 'https://maas.antdigital.com/api/v1/tenants/me/credit/plan/overview')
      assert.equal(init.headers.cookie, expected)
      return Response.json({ success: true, data: { totalCredit: 100, totalRemainingCredit: 80 } })
    },
    consoleProxyLogin: async () => assert.fail('跨域 SSO 不得启动单源反代'),
    browserLogin: async options => {
      assert.equal(options.url, 'https://maas.antdigital.com/console/token-plan-agent')
      assert.deepEqual(options.cookieUrls, ['https://maas.antdigital.com'])
      const cookies = [
        { domain: 'maas.antdigital.com', name: 'ALIPAYJSESSIONID', value: 'ant-session-fixture' },
        { domain: '.antdigital.com', name: 'authorization', value: 'ant-token-fixture' },
      ]
      assert.equal(await options.matchCookies(cookies), null, '首次验证后必须等待会话稳定')
      clock += 1500
      return options.matchCookies(cookies)
    },
  })
  t.after(() => manager.dispose())
  await assert.rejects(manager.call('apikey.consoleLogin', { provider: 'antmaas', method: 'proxy' }), /不支持此操作/)
  assert.deepEqual(await manager.call('apikey.consoleLogin', { provider: 'antmaas' }),
    { signedIn: true, hasConsoleSession: true })
  assert.equal(creds.values.get(spec.consoleCredentialRef), expected)
  assert.equal(verifyCalls, 2)
})

test('蚂蚁 relay 模式：回环转接地址透出，Cookie 复验后写回并释放会话', async t => {
  const spec = apikeyProvider('antmaas')
  const creds = credentialsFixture()
  const expected = 'ALIPAYJSESSIONID=ant-relay-fixture; authorization=ant-relay-token'
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let clock = 1000, verifyCalls = 0, disposedRelay = false
  const manager = createApiKeyManager(context(creds), spec, {
    ...await tempPaths(t), consoleClock: () => clock,
    fetch: async (url, init) => {
      verifyCalls += 1
      assert.equal(String(url), 'https://maas.antdigital.com/api/v1/tenants/me/credit/plan/overview')
      assert.equal(init.headers.cookie, expected)
      return Response.json({ success: true, data: { totalCredit: 100 } })
    },
    consoleRelayLogin: async options => {
      assert.equal(options.url, 'https://maas.antdigital.com/console/token-plan-agent')
      assert.deepEqual(options.cookieUrls, ['https://maas.antdigital.com'])
      assert.equal(options.title, '蚂蚁数科 Token Plan · 官方登录')
      options.onUrl('http://127.0.0.1:39995')
      const cookies = [
        { domain: 'maas.antdigital.com', name: 'ALIPAYJSESSIONID', value: 'ant-relay-fixture' },
        { domain: '.antdigital.com', name: 'authorization', value: 'ant-relay-token' },
      ]
      return {
        result: (async () => {
          assert.equal(await options.matchCookies(cookies), null)
          entered.resolve(); await release.promise
          clock += 1500
          return options.matchCookies(cookies)
        })(),
        dispose() { disposedRelay = true },
      }
    },
  })
  t.after(() => manager.dispose())
  const pending = manager.call('apikey.consoleLogin', { provider: 'antmaas', method: 'relay' })
  await entered.promise
  assert.deepEqual(await manager.call('apikey.snapshot', { provider: 'antmaas', localOnly: true }),
    { consoleLoginUrl: 'http://127.0.0.1:39995' })
  release.resolve()
  assert.deepEqual(await pending, { signedIn: true, hasConsoleSession: true })
  assert.equal(creds.values.get(spec.consoleCredentialRef), expected)
  assert.equal(verifyCalls, 2)
  assert.equal(disposedRelay, true)
  assert.deepEqual(await manager.call('apikey.snapshot', { provider: 'antmaas', localOnly: true }), { consoleLoginUrl: null })
})

test('白鹿不接转接兜底：relay 模式一律拒绝（cap PoW 过不了合成输入）', async t => {
  const spec = apikeyProvider('bailu')
  const manager = createApiKeyManager(context(credentialsFixture()), spec, {
    ...await tempPaths(t), fetch: bailuVerifyFetch,
  })
  t.after(() => manager.dispose())
  await assert.rejects(manager.call('apikey.consoleLogin', { provider: 'bailu', method: 'relay', relaySession: 'a'.repeat(32) }), /不支持此操作/)
  await assert.rejects(manager.call('apikey.consoleLogin', { provider: 'bailu', method: 'whatever' }), /不支持此操作/)
})

// 0.10.8 用户报障「Step 登录之后不读 Cookie、不关闭」的三个成因一起锁死：
// ① 入口必须是平台页（平台 SSO 回调才写平台会话）；② 账号中心 token 不进候选；
// ③ 统计 Cookie 每轮换值时复验仍能收口、落盘并释放转接会话。
test('Step Plan relay：平台入口、统计 Cookie 换值仍收口，验证后落盘并释放会话', async t => {
  const spec = apikeyProvider('stepfun')
  const creds = credentialsFixture()
  let clock = 1000, round = 0, disposedRelay = false
  const verified = []
  const manager = createApiKeyManager(context(creds), spec, {
    ...await tempPaths(t), consoleClock: () => clock,
    fetch: async (url, init) => {
      assert.equal(String(url), 'https://platform.stepfun.com/api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit')
      assert.equal(init.method, 'POST')
      assert.equal(init.headers['oasis-appid'], '10300')
      verified.push(init.headers.cookie)
      return init.headers.cookie.includes('platform_session=s1')
        ? Response.json({ weekly_usage_left_rate: 0.9 })
        : Response.json({ code: 'unauthenticated', message: 'auth failed: token is illegal' }, { status: 401 })
    },
    consoleRelayLogin: async options => {
      assert.equal(options.url, 'https://platform.stepfun.com/step-plan')
      assert.deepEqual(options.cookieUrls, ['https://platform.stepfun.com/'])
      const harvest = () => {
        round += 1
        return [
          { domain: 'platform.stepfun.com', name: 'platform_session', value: 's1' },
          { domain: '.stepfun.com', name: 'Hm_lpvt_fixture', value: String(round) },
        ]
      }
      return {
        result: (async () => {
          // 登录前：只有统计 Cookie → 验证失败，不落盘。
          assert.equal(await options.matchCookies([{ domain: '.stepfun.com', name: 'Hm_lpvt_fixture', value: '0' }]), null)
          assert.equal(await options.matchCookies(harvest()), null)
          clock += 1500
          return options.matchCookies(harvest())
        })(),
        dispose() { disposedRelay = true },
      }
    },
  })
  t.after(() => manager.dispose())
  assert.deepEqual(await manager.call('apikey.consoleLogin', { provider: 'stepfun', method: 'relay' }),
    { signedIn: true, hasConsoleSession: true })
  assert.equal(creds.values.get(spec.consoleCredentialRef), 'platform_session=s1')
  assert.equal(disposedRelay, true)
  assert.equal(verified.some(cookie => /Hm_lpvt/.test(cookie)), false, '统计 Cookie 不参与验证与落盘')
})

test('蚂蚁快照：官网补充接口失败不影响主目录；成功时图片能力、档位与参考倍率进投影', async t => {
  const { publicResult } = await import('../lib/web-host.js')
  const spec = apikeyProvider('antmaas')
  let supplementUp = false
  const manager = createApiKeyManager(context(credentialsFixture()), spec, {
    ...await tempPaths(t), env: {},
    fetch: async url => {
      const { hostname, pathname } = new URL(url)
      if (hostname === 'maas.antdigital.com' && pathname === '/api/v1/model-service/public/page-list') {
        if (!supplementUp) return new Response('down', { status: 503 })
        return Response.json({ success: true, data: { total: 1, items: [
          { name: 'kimi-k3.1-pro', contextLength: '1000000', tagList: [{ type: 'INPUT_TYPE', key: 'IMAGE' }] },
        ] } })
      }
      if (pathname === '/v1/models') return Response.json({ data: [{ id: 'kimi-k3.1-pro', display_name: 'Kimi-K3.1-Pro', max_input_tokens: 1000000, max_tokens: 1000000 }] })
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
    },
  })
  t.after(() => manager.dispose())
  await manager.call('apikey.setKey', { provider: 'antmaas', apiKey: KEY_A })
  let snapshot = await manager.call('apikey.snapshot', { provider: 'antmaas' })
  assert.equal(snapshot.catalogSource, 'remote', '补充接口 503 时主目录照常')
  assert.deepEqual(snapshot.models.map(row => row.id), ['kimi-k3.1-pro'])
  supplementUp = true
  manager.invalidate()
  snapshot = await manager.collectSnapshot()
  const row = snapshot.models[0]
  assert.equal(row.attachment, true)
  assert.equal(row.defaultVision, true)
  assert.deepEqual(row.efforts, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  const projected = publicResult('apikey.snapshot', { provider: 'antmaas', ...snapshot }).models[0]
  // 参考倍率不带 multiplier：它不是本账号实价，不参与推荐比较。
  assert.deepEqual(projected.rate, { label: '参考 x8.10', tone: 'neutral' })
  assert.deepEqual(projected.thinkingLevels, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  // 二次投影幂等（快照恢复、乐观补丁）。
  assert.deepEqual(publicResult('apikey.snapshot', { provider: 'antmaas', models: [{ ...projected, enabled: true }] }).models[0].rate, projected.rate)
})
