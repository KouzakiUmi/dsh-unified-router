import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { getEventListeners } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createWorkBuddyManager, WORKBUDDY_METHODS, WORKBUDDY_ACCOUNTS_REF,
  WORKBUDDY_ACCOUNT_REF_PREFIX, WORKBUDDY_LEGACY_AUTH_REF, WORKBUDDY_LEGACY_ADOPTED_REF, WORKBUDDY_MAX_ACCOUNTS,
  WORKBUDDY_DESKTOP_VERSION, WORKBUDDY_CLI_VERSION,
} from '../lib/workbuddy.js'
import { WorkBuddyAuthPlugin, _internal } from '../vendor/workbuddy/index.mjs'
import { gunzipSync } from 'node:zlib'
import { publicResult } from '../lib/web-host.js'

test('WorkBuddy Chat：工具回合仅为 Kimi Pro 补空文本，SSE 思考连续且不吞真实工具、用量或终止帧', async () => {
  const plugin = await WorkBuddyAuthPlugin({ client: {} })
  const auth = JSON.parse(authJson('fixture', 'unused'))
  const { fetch } = await plugin.auth.loader(async () => auth)
  const tool = { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }
  const choice = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] })
  const fields = [choice({ reasoning_content: '甲', tool_calls: [] }), choice({ reasoning_content: '乙', tool_calls: [] }),
    choice({ content: '结果', tool_calls: [] }), choice({ tool_calls: [tool] }, 'tool_calls'), { choices: [], usage: { total_tokens: 11 } }]
  const payload = fields.map(frame => 'data: ' + JSON.stringify(frame) + '\r\n\r\n').join('') + 'data: [DONE]\r\n\r\n'
  const sent = []
  await withFetch((call, init) => {
    assert.equal(call.path, '/v2/chat/completions')
    const body = headerOf(init.headers, 'content-encoding') === 'gzip' ? gunzipSync(init.body).toString() : init.body
    sent.push(JSON.parse(body))
    return new Response(payload, { headers: { 'content-type': 'text/event-stream' } })
  }, async () => {
    for (const model of ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3.1-pro-preview', 'kimi-k3', 'kimi-k3.1-profile']) {
      const messages = [{ role: 'user', content: '查找' }, { role: 'assistant', tool_calls: [tool], content: null },
        { role: 'tool', tool_call_id: 'call_1', content: 'ok' }]
      const response = await fetch('https://copilot.tencent.com/v2/chat/completions', { method: 'POST',
        body: JSON.stringify({ model, messages, stream: true, reasoning_effort: 'high' }) })
      const frames = (await response.text()).trimEnd().split('\n\n').map(line => line.slice(6))
      assert.equal(frames.pop(), '[DONE]')
      assert.deepEqual(frames.map(s => JSON.parse(s)), [choice({ reasoning_content: '甲乙' }), choice({ content: '结果' }), fields[3], fields[4]])
    }
  })
  assert.deepEqual(sent.map(b => b.messages.find(m => m.role === 'assistant').content), [' ', ' ', ' ', null, null])
  assert.ok(sent.every(b => b.messages.find(m => m.role === 'tool').tool_call_id === 'call_1'))
})

test('WorkBuddy Chat：慢流在结束前定时刷新，取消仍传到上游', { timeout: 4000 }, async () => {
  let writer, cancelled = false
  const body = new ReadableStream({ start(c) { writer = c }, cancel() { cancelled = true } })
  const response = _internal.unsaid(new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
  const reader = response.body.getReader()
  const push = t => writer.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ delta: { reasoning: t, tool_calls: [] } }] }) + '\n\n'))
  push('先'); push('到')
  const { value } = await reader.read() // 未关闭上游：不能等 DONE 才显示思考。
  assert.deepEqual(JSON.parse(new TextDecoder().decode(value).slice(6)).choices[0].delta, { reasoning: '先到' })
  push('取消')
  await reader.cancel()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cancelled, true)
})

test('WorkBuddy Search：复用签名 transport，但保持搜索 JSON 与专用请求头', async () => {
  const plugin = await WorkBuddyAuthPlugin({ client: {} })
  const auth = JSON.parse(authJson('fixture', 'unused'))
  const { fetch } = await plugin.auth.loader(async () => auth, { replayOn401: false })
  const body = JSON.stringify({ query: 'DeepSeek Harness', type: 'text2text', max_results: 5 })
  await withFetch((call, init) => {
    assert.equal(call.path, '/agenttool/v1/search')
    assert.equal(init.body, body)
    assert.equal(headerOf(init.headers, 'content-encoding'), '')
    assert.equal(headerOf(init.headers, 'accept'), 'application/json')
    assert.equal(headerOf(init.headers, 'content-type'), 'application/json;charset=UTF-8')
    assert.equal(headerOf(init.headers, 'x-agent-intent'), 'craft')
    assert.equal(headerOf(init.headers, 'x-agent-runtime'), 'other')
    return { code: 0, results: [{ title: 'DSH', url: 'https://example.com', snippet: 'Harness' }] }
  }, async () => {
    const response = await fetch('https://copilot.tencent.com/agenttool/v1/search', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).results[0].url, 'https://example.com')
  })
})

test('WorkBuddy Search：超过 maxResults 且存在额外唯一 URL 时返回真实 truncated', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-search-truncated-'))
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: authJson('fixture', 'fixture-refresh') }])
  const manager = createWorkBuddyManager(context(creds), { stateFile: join(dir, 'state.json') }, {
    plugin: (_id, options) => WorkBuddyAuthPlugin(options),
  })
  try {
    await withFetch(() => ({ code: 0, results: [
      { url: 'https://a.example' },
      { url: 'https://a.example', title: 'duplicate' },
      { url: 'https://b.example' },
      { url: 'https://c.example' },
    ] }), async () => {
      const result = await manager.searchWeb('hello', 2)
      assert.equal(result.sources.length, 2)
      assert.deepEqual(result.sources.map(source => source.url), ['https://a.example', 'https://b.example'])
      assert.equal(result.truncated, true)
    })
  } finally {
    manager.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('WorkBuddy Search：真实 transport 发包前复核网页开关与取消', async t => {
  for (const mode of ['gate', 'cancel']) await t.test(mode, { timeout: 4000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-search-dispatch-'))
    const creds = credentialsFixture()
    seed(creds, [{ entry: SEED.a, auth: authJson('fixture', 'fixture-refresh') }])
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const resolve = creds.resolve
    let credentialReads = 0
    creds.resolve = async key => {
      if (key === SEED.a.credentialRef && ++credentialReads === 2) {
        entered.resolve()
        await release.promise
      }
      return resolve(key)
    }
    let enabled = true, searches = 0
    const manager = createWorkBuddyManager(context(creds), { stateFile: join(dir, 'state.json') }, {
      plugin: (_id, options) => WorkBuddyAuthPlugin(options),
    })
    try {
      await withFetch(async call => {
        if (call.path === '/agenttool/v1/search') searches++
        return { code: 0, results: [] }
      }, async () => {
        const controller = new AbortController()
        const request = manager.searchWeb('hello', 5, controller.signal, () => enabled)
        await entered.promise
        if (mode === 'cancel') controller.abort()
        else enabled = false
        release.resolve()
        await assert.rejects(request, error => error.code === (mode === 'cancel' ? 'WEB_ABORTED' : 'WEB_DISABLED'))
        assert.equal(searches, 0, '真实 vendor transport 不得穿过关闭闸门或取消信号')
      })
    } finally {
      release.resolve()
      manager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// 离线桩与 sensenova-manager 测试同一套：凭据服务用 Map 假实现，
// 网络用假 fetch 按 URL（与账号 uid 头）应答。上游 bundle 只发 copilot.tencent.com
// 的请求；断言从不包含凭据原文或上游错误正文。

function context(credentials, extras = {}) {
  const emitted = []
  const services = {
    credentials,
    logger: { warn() {}, error() {}, info() {} },
    emit(type, payload) { emitted.push({ type, payload }) },
    ...extras,
  }
  const ctx = { ...services, get(name) { return this[name] }, emitted }
  return ctx
}

// failSet 用来模拟「某个引用写不进去」（采纳/登录的回滚路径）。
function credentialsFixture({ failSet = () => false } = {}) {
  const values = new Map(), operations = []
  return {
    values, operations,
    async resolve(key) { operations.push(['resolve', key]); return values.has(key) ? { value: values.get(key) } : undefined },
    async set(key, value) {
      operations.push(['set', key])
      if (failSet(key)) throw new Error('credential store failure')
      values.set(key, value)
    },
    async unset(key) { operations.push(['unset', key]); values.delete(key) },
  }
}

// env 是 WorkBuddy 接口的信封：{ code: 0, data }。
const env = data => JSON.stringify({ code: 0, data })

// resolve({method, path, headers}) 返回 Response / 字符串 / 对象；返回 undefined 表示未桩。
// 上游有的请求用普通对象头、有的用 Headers 实例，两种都要能读。
const headerOf = (headers, name) => {
  if (!headers) return ''
  if (typeof headers.get === 'function') return String(headers.get(name) ?? '')
  return String(headers[name] ?? headers[name.toLowerCase()] ?? '')
}

function fetchFixture(resolve, calls = []) {
  return async (input, init = {}) => {
    const { pathname, search } = new URL(String(input))
    const method = init.method ?? 'GET'
    const headers = init.headers ?? {}
    const path = pathname + search
    const call = {
      method, path,
      uid: headerOf(headers, 'X-User-Id'),
      authorization: headerOf(headers, 'Authorization'),
      refresh: headerOf(headers, 'X-Refresh-Token'),
    }
    calls.push(call)
    const out = await resolve(call, init)
    if (out === undefined) return new Response(JSON.stringify({ code: 99999, msg: 'unstubbed' }), { status: 404 })
    if (out instanceof Response) return out
    return new Response(typeof out === 'string' ? out : JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } })
  }
}

async function withFetch(resolve, fn) {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = fetchFixture(resolve, calls)
  try {
    return await fn(calls)
  } finally {
    globalThis.fetch = originalFetch
  }
}

// 额度桩：按 uid 区分账号；summary 给出计划窗口，packages/free 为空，config 给模型。
function usageStub(overrides = {}) {
  return call => {
    if (call.path.startsWith('/billing/meter/get-user-resource-summary')) {
      const custom = overrides.summary?.[call.uid]
      if (custom) return custom
      return env({
        IsPaidUser: true,
        SubscriptionPackageCode: '',
        CreditGroups: [{ Kind: 'plan_base', CycleTotalCapacity: '500', CycleUsedCapacity: '100' }],
        Packages: [],
      })
    }
    if (call.path.startsWith('/billing/meter/get-user-resource-paid-packages')) return env({ Accounts: [], TotalCount: 0 })
    if (call.path.startsWith('/billing/meter/get-user-resource-free-packages')) return env({ Accounts: [], TotalCount: 0 })
    if (call.path.startsWith('/billing/meter/get-enterprise-user-usage')) return env({})
    if (call.path.startsWith('/v3/config')) {
      const custom = overrides.config?.[call.uid]
      if (custom) return custom
      return env({
        models: [{ id: `m-${call.uid || 'none'}`, name: 'M', maxInputTokens: 1000, supportsImages: true, credits: 'x0.00' }],
        agents: [{ name: 'cli', models: [`m-${call.uid || 'none'}`] }],
      })
    }
    return undefined
  }
}

const authJson = (access, refresh, overrides = {}) => JSON.stringify({
  type: 'oauth',
  access,
  refresh,
  expires: Date.now() + 3600_000,
  uid: 'u-1',
  accountId: '测试用户',
  domain: 'copilot.tencent.com',
  ...overrides,
})

const SEED = {
  a: { id: 'workbuddy-aaaaaaaa', credentialRef: `${WORKBUDDY_ACCOUNT_REF_PREFIX}AAAAAA`, name: '账号甲', uid: 'u-1', createdAt: 1 },
  b: { id: 'workbuddy-bbbbbbbb', credentialRef: `${WORKBUDDY_ACCOUNT_REF_PREFIX}BBBBBB`, name: '账号乙', uid: 'u-2', createdAt: 2 },
}

function seed(creds, rows) {
  creds.values.set(WORKBUDDY_ACCOUNTS_REF, JSON.stringify(rows.map(({ entry }) => entry)))
  for (const { entry, auth } of rows) creds.values.set(entry.credentialRef, typeof auth === 'string' ? auth : JSON.stringify(auth))
}

const accountIdPattern = /^workbuddy-[0-9a-f]{8}$/

test('WorkBuddy：实际出站前复核；已发续期可保存，旧尝试不能跨越启停或重登', async t => {
  const provider = 'workbuddy', site = _internal.SITES.workbuddy, target = { provider, accountId: SEED.a.id }
  const invoke = (manager, method, extra = {}) => manager.call('workbuddy.' + method, { ...target, ...extra })
  const cases = [
    ['推理等续期期间停用', 'inference', 'renew', 'disable'],
    ['推理等目录期间先停用再启用', 'inference', 'catalog', 'toggle'],
    ['提供方关再开不能恢复旧推理', 'inference', 'renew', 'provider'],
    ['401 后续期期间重登，不重放旧推理', 'inference', 'retry', 'relogin'],
    ['签到等状态期间停用', 'checkin', 'status', 'disable'],
    ['签到等状态期间先停用再启用', 'checkin', 'status', 'toggle'],
    ['签到等续期期间取消', 'checkin', 'renew', 'abort'],
  ]
  for (const [label, kind, stage, change] of cases) await t.test(label, { timeout: 4000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-dispatch-')), creds = credentialsFixture()
    seed(creds, [{ entry: SEED.a, auth: authJson('fixture-old', 'fixture-refresh') }])
    const entered = Promise.withResolvers(), resume = Promise.withResolvers(), cancel = new AbortController()
    let built, armed = false, posts = 0, claims = 0, renewals = 0
    // 用本地显示目录建适配器，保留真实 vendor loader（其内部 effort 目录须真经 fetch 桩）。
    const manager = createWorkBuddyManager(context(creds, { llm: { registerAdapter() { return () => {} } } }),
      { stateFile: join(dir, 'state.json') }, {
        authorize: async () => ({ url: 'https://example.invalid/login', callback: async () => ({
          type: 'success', access: 'fixture-login', refresh: 'fixture-login-refresh', uid: SEED.a.uid,
        }) }),
        async plugin(_id, options) {
          const plugin = await WorkBuddyAuthPlugin(options)
          return { ...plugin, provider: { models: () => ({ 'wb-model': { name: '测试模型' } }) } }
        },
        loadLlmAdapter: () => ({ createWorkBuddyAdapter(options) {
          built = options; return { adapter: {}, providerIds: [provider] }
        } }),
      })
    try {
      await withFetch(async call => {
        if (call.path.endsWith('/busy')) return env([])
        if (call.refresh) {
          renewals++
          if (armed && (stage === 'renew' || stage === 'retry')) { entered.resolve(); await resume.promise }
          return env({ accessToken: 'fixture-rotated', refreshToken: 'fixture-next', expiresIn: 3600 })
        }
        if (call.path === '/v3/config') {
          if (armed && stage === 'catalog') { entered.resolve(); await resume.promise }
          return env({ models: [], agents: [] })
        }
        if (call.path.endsWith('/checkin-activity-status')) {
          if (stage === 'status') { entered.resolve(); await resume.promise }
          return env({ active: true, today_checked_in: false })
        }
        if (call.path.endsWith('/daily-checkin')) { claims++; return env({ credit: 2 }) }
        if (call.path.endsWith('/chat/completions')) {
          posts++
          if (stage === 'retry' && posts === 1) return new Response(null, { status: 401 })
          return env({})
        }
      }, async () => {
        if (kind === 'inference') await invoke(manager, 'setEnabled', { enabled: true })
        if (stage === 'renew') creds.values.set(SEED.a.credentialRef, authJson('fixture-old', 'fixture-refresh', { expires: 1 }))
        armed = true
        const request = kind === 'inference'
          ? (await built.getFetch())(site.endpoint + '/v2/chat/completions', { method: 'POST', signal: cancel.signal,
            body: JSON.stringify({ model: 'wb-model', messages: [{ role: 'user', content: '离线测试' }], ...(stage !== 'catalog' ? { reasoning_effort: 'high' } : {}) }) })
          : manager.call('workbuddy.checkin', target, cancel.signal)
        // 取消可立即向调用方返回，接住错误，再准许已发出的续期完成安全写回。
        const finished = request.then(() => null, error => error)
        await entered.promise
        if (change === 'abort') cancel.abort()
        else if (change === 'provider') {
          await invoke(manager, 'setEnabled', { enabled: false }); await invoke(manager, 'setEnabled', { enabled: true })
        } else if (change === 'relogin') await invoke(manager, 'login')
        else {
          await invoke(manager, 'setAccountEnabled', { enabled: false })
          if (change === 'toggle') await invoke(manager, 'setAccountEnabled', { enabled: true })
        }
        resume.resolve()
        assert.ok(await finished instanceof Error, '取消、停用或重登不能当作成功')
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(posts, stage === 'retry' ? 1 : 0, '只能计入停用前已经发出的推理')
        assert.equal(claims, 0, '未发的领取不能穿过闸门')
        if (stage === 'renew' || stage === 'retry') {
          assert.equal(renewals, 1)
          assert.equal(JSON.parse(creds.values.get(SEED.a.credentialRef)).refresh, change === 'relogin' ? 'fixture-login-refresh' : 'fixture-next')
        }
      })
    } finally { resume.resolve(); manager.dispose(); await rm(dir, { recursive: true, force: true }) }
  })
})

test('WorkBuddy：写后即重选目录来源；改名与未变开关不拉新目录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-reselect-')), creds = credentialsFixture(), reads = [], builds = []
  const provider = 'workbuddy'
  seed(creds, [SEED.a, SEED.b].map(entry => ({ entry, auth: authJson('fixture', 'fixture', { uid: entry.uid }) })))
  let delegate
  const manager = createWorkBuddyManager(context(creds, { llm: { registerAdapter(_ids, adapter) { delegate = adapter; return () => { delegate = null } } } }),
    { stateFile: join(dir, 'state.json') }, {
      plugin: { provider: { models(_provider, { auth }) { reads.push(auth?.uid); return auth ? { ['only-' + auth.uid]: {} } : {} } },
        auth: { loader: () => ({ fetch: () => Response.json({ data: [] }) }) } },
      loadLlmAdapter: () => ({ createWorkBuddyAdapter({ catalog }) {
        const ids = catalog.map(row => row.id); builds.push(ids); return { adapter: { listModels: () => ids }, providerIds: [provider] }
      } }),
    })
  const act = (method, extra) => manager.call('workbuddy.' + method, { provider, accountId: SEED.a.id, ...extra })
  try {
    await act('setEnabled', { enabled: true })
    assert.deepEqual(delegate.listModels(), ['only-u-1'])
    await act('updateAccount', { patch: { nickname: '新备注', enabled: true } })
    assert.deepEqual(reads, ['u-1']); assert.equal(builds.length, 1)
    await act('setAccountEnabled', { enabled: false })
    assert.deepEqual(delegate.listModels(), ['only-u-2'])
    await act('updateAccount', { patch: { enabled: true } })
    assert.deepEqual(delegate.listModels(), ['only-u-1'])
    await act('logout')
    assert.deepEqual(delegate.listModels(), ['only-u-2'])
    await act('logout', { accountId: SEED.b.id })
    assert.deepEqual(delegate?.listModels() ?? [], [])
  } finally { manager.dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('WorkBuddy：首轮选号或目录仍未返回，停用首选时不等待它，迟到也不能复活旧目录', async t => {
  for (const stage of ['选取凭据', '获取目录']) await t.test(stage, { timeout: 3000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-first-catalog-')), creds = credentialsFixture()
    seed(creds, [SEED.a, SEED.b].map(entry => ({ entry, auth: authJson('fixture', 'fixture', { uid: entry.uid }) })))
    // 模拟重启后已开启但未收集过目录；每个账号只有一个独有模型。
    const file = join(dir, 'state.json'); await writeFile(file, '{"enabled":true}')
    const entered = Promise.withResolvers(), resume = Promise.withResolvers(), published = []
    let intercepted = false
    const pause = async () => { if (!intercepted) { intercepted = true; entered.resolve(); await resume.promise } }
    const resolve = creds.resolve
    creds.resolve = async ref => { if (ref === SEED.a.credentialRef && stage === '选取凭据') await pause(); return resolve(ref) }
    const manager = createWorkBuddyManager(context(creds, { llm: { registerAdapter() { return () => {} } } }), { stateFile: file }, {
      plugin: { provider: { async models(_provider, { auth }) {
        if (auth.uid === SEED.a.uid && stage === '获取目录') await pause()
        return { ['only-' + auth.uid]: {} }
      } }, auth: { loader: () => ({ fetch: () => Response.json({ data: [] }) }) } },
      loadLlmAdapter: () => ({ createWorkBuddyAdapter({ catalog }) {
        published.push(catalog.map(row => row.id)); return { adapter: {}, providerIds: ['workbuddy'] }
      } }),
    })
    try {
      const pending = manager.call('workbuddy.models', { provider: 'workbuddy' })
      await entered.promise
      await manager.call('workbuddy.setAccountEnabled', { provider: 'workbuddy', accountId: SEED.a.id, enabled: false })
      assert.deepEqual(published.at(-1), ['only-u-2'])
      resume.resolve()
      assert.deepEqual((await pending).models.map(row => row.id), ['only-u-2'])
      assert.ok(published.every(ids => !ids.includes('only-u-1')))
    } finally { resume.resolve(); manager.dispose(); await rm(dir, { recursive: true, force: true }) }
  })
})

test('WorkBuddy：索引瞬断保留上次额度与采集时间，只有确认空表可以清除', async () => {
  const { settingsResources } = await import('../lib/settings-providers.js')
  const { createSettingsSnapshots } = await import('../lib/settings-snapshots.js')
  const dir = await mkdtemp(join(tmpdir(), 'wb-uncertain-')), creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: authJson('fixture', 'fixture') }])
  const resolve = creds.resolve; let unavailable = false
  creds.resolve = async ref => {
    if (unavailable && ref === WORKBUDDY_ACCOUNTS_REF) throw new Error('fixture unavailable')
    return resolve(ref)
  }
  const manager = createWorkBuddyManager(context(creds), {}, { plugin: { auth: { usage: () => ({ windows: [{ name: 'Credits', balance: 12, unit: 'credits' }] }) } } })
  const key = 'workbuddy/workbuddy.snapshot'
  const resource = settingsResources((...args) => manager.call(...args), (_, value) => value).get(key)
  const snapshots = createSettingsSnapshots(join(dir, 'snap.json'), new Map([[key, resource]]))
  try {
    await snapshots.refresh([key]); const previous = await snapshots.read(key)
    assert.equal(previous.value.accounts[0].windows[0].balance, 12)
    assert.equal(previous.value.accounts[0].balance.total, 12, '总余额进入公开快照，供签到前后核对')
    unavailable = true
    await snapshots.refreshFresh([key])
    assert.deepEqual(await snapshots.read(key), { ...previous, stale: true })
    unavailable = false; creds.values.set(WORKBUDDY_ACCOUNTS_REF, '[{"id":"damaged"}]')
    await snapshots.refresh([key]); assert.deepEqual(await snapshots.read(key), { ...previous, stale: true })
    creds.values.set(WORKBUDDY_ACCOUNTS_REF, '[]')
    await snapshots.refresh([key]); const confirmed = await snapshots.read(key)
    assert.equal(confirmed.stale, false); assert.equal(confirmed.value.accountsEmptyConfirmed, true)
    assert.deepEqual(confirmed.value.accounts, [])
  } finally { await snapshots.flushed?.(); manager.dispose(); snapshots.dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('WorkBuddy：只有已选择新目录来源的账号写才刷新模型资源', async () => {
  const { updateSettingsSnapshots } = await import('../lib/settings-providers.js')
  const { publicResult } = await import('../lib/web-host.js')
  const id = SEED.a.id, payload = { provider: 'workbuddy', accountId: id }
  for (const method of ['workbuddy.setAccountEnabled', 'workbuddy.updateAccount']) {
    for (const marker of [true, false, undefined, 'true']) {
      const keys = [], saved = publicResult(method, { id, enabled: false, catalogChanged: marker, privateData: 'fixture' })
      await updateSettingsSnapshots({ changed: key => { keys.push(key) } }, method, payload, saved)
      assert.deepEqual(keys, ['workbuddy/workbuddy.snapshot', ...(marker === true ? ['workbuddy/workbuddy.models'] : [])])
      assert.equal(Object.hasOwn(saved, 'catalogChanged'), marker === true)
      assert.equal(Object.hasOwn(saved, 'privateData'), false)
    }
  }
})

test('WorkBuddy：本地出站拒绝的 code/status 不按上游签到回执归类', async () => {
  const auth = JSON.parse(authJson('fixture', 'fixture')), site = _internal.SITES.workbuddy
  for (const at of [1, 2]) {
    let requests = 0
    const error = Object.assign(new Error('fixture closed'), { code: 1001, status: 401 })
    await withFetch(() => env({ active: true, today_checked_in: false }), async calls => {
      await assert.rejects(_internal.checkinOf(site, auth, { dispatchRequest(send) {
        if (++requests === at) throw error
        return send()
      } }), result => result === error)
      assert.equal(calls.length, at - 1)
      assert.ok(!calls.some(call => call.path.endsWith('/daily-checkin')))
    })
  }
})

test('WorkBuddy：只认整句“已签到”文案；通用错误码 10001 和含“已签到”的失败报文不冒充成功', async () => {
  const auth = JSON.parse(authJson('fixture', 'unused')), site = _internal.SITES.workbuddy
  for (const [status, code, msg, outcome] of [
    [400, 10001, '今天已签到，请明天再来', 'done'],
    [400, 10001, '今天已签到', 'done'],
    [400, 10001, 'uid or enterpriseID is empty', 'failed'],
    [500, 500, '今日已签到记录写入失败', 'failed'],
  ]) await withFetch(call => {
    if (call.path.endsWith('/checkin-activity-status')) return env({ active: true, today_checked_in: false })
    if (call.path.endsWith('/daily-checkin')) return new Response(JSON.stringify({ code, msg }), { status })
    return env({})
  }, async () => {
    assert.equal((await _internal.checkinOf(site, auth, { waits: [] })).outcome, outcome, msg)
  })
})

test('WorkBuddy 提供方默认关闭、重启保留开关，且独立保留账号和单模型设置', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbuddy-settings-'))
  const creds = credentialsFixture()
  creds.values.set(WORKBUDDY_ACCOUNTS_REF, JSON.stringify([SEED.a]))
  creds.values.set(SEED.a.credentialRef, JSON.stringify({ type: 'oauth', access: 'FIXTURE_A', uid: 'u-1' }))
  const provider = 'workbuddy'
  const catalog = {
    'glm-5.2': { limit: { context: 100_000, output: 24_000 }, attachment: false },
    'glm-5.3-flash': { limit: { context: 128_000, output: 64_000 }, attachment: true, rate: 0.13, efforts: ['none', 'medium', 'high'], defaultEffort: 'high' },
    'step-5-preview': { limit: { context: 128_000, output: 64_000 }, attachment: true, rate: 0.33 },
  }
  let router, lastBuild, requestCount = 0
  const ctx = context(creds, { llm: { registerAdapter(_ids, adapter) { router = adapter; return () => { router = null } } } })
  const deps = {
    plugin: {
      provider: { models: async () => catalog },
      auth: {
        async usage() { return { windows: [] } },
        async loader(getAuth) {
          return { fetch: async input => {
            // 只计推理出站：负载探针（`POST /v2/chat/busy`）共用同一 transport，
            // 但它不是推理，不该算进「关闭后不得出站」的计数。
            // 无参调用（本用例用它验证「关闭后旧 transport 也不得使用」）照旧计数。
            if (input !== undefined) {
              const url = new URL(input instanceof Request ? input.url : String(input))
              if (url.pathname !== '/v2/chat/completions') return new Response('{"data":[]}', { status: 200 })
            }
            requestCount++
            return (await getAuth()).uid
          } }
        },
      },
    },
    loadLlmAdapter: async () => ({ createWorkBuddyAdapter(options) {
      lastBuild = options
      return { adapter: { listModels: () => options.catalog }, providerIds: [provider] }
    } }),
  }
  const config = { stateFile: join(dir, 'state.json'), modelSettingsFile: join(dir, 'preferences.json'), catalogFile: join(dir, 'catalog.json') }
  let manager = createWorkBuddyManager(ctx, config, deps)
  const call = (method, payload) => manager.call(method, { provider, ...payload })
  try {
    const initial = await call('workbuddy.snapshot')
    assert.equal(initial.enabled, false)
    assert.equal(initial.accounts[0].signedIn, true, '已有账号也不会自动启用提供方')
    const { models } = await call('workbuddy.models')
    assert.equal(models.find(model => model.id === 'glm-5.3-flash').defaultEffort, 'high')
    assert.equal(lastBuild, undefined, '关闭时设置页仍可查看目录，但不注册适配器')
    assert.deepEqual(await call('workbuddy.setEnabled', { enabled: true }), { enabled: true })
    assert.deepEqual(JSON.parse(await readFile(config.stateFile, 'utf8')), { enabled: true })
    assert.deepEqual(router.listModels().map(model => model.id), ['glm-5.3-flash'])
    // 模拟仅能力字段变化，须更新已注册的适配器而不是只更新设置页。
    catalog['glm-5.3-flash'].capabilities = { toolcall: false }
    await call('workbuddy.models')
    assert.equal(router.listModels()[0].supportsToolCall, false)
    const request = await lastBuild.getFetch()
    assert.equal(await request(), 'u-1')
    await call('workbuddy.setModelEnabled', { modelId: 'step-5-preview', enabled: true })
    await call('workbuddy.setModelEnabled', { modelId: 'glm-5.3-flash', enabled: false })
    assert.deepEqual(router.listModels().map(model => model.id), ['step-5-preview'])
    await call('workbuddy.setModelParams', { modelId: 'glm-5.3-flash', params: { reasoningEffort: 'medium', maxTokens: 32_000, supportsImage: false } })
    await call('workbuddy.resetModels')
    assert.deepEqual(router.listModels().map(model => model.id), ['glm-5.3-flash'])
    assert.equal(router.listModels()[0].effectiveEffort, 'medium')
    assert.equal(router.listModels()[0].maxOutputLength, 32_000)
    assert.equal(router.listModels()[0].vision, false)
    manager.dispose()
    deps.plugin.provider.models = async () => { throw new Error('offline fixture') }
    manager = createWorkBuddyManager(ctx, config, deps)
    assert.equal((await call('workbuddy.snapshot')).enabled, true)
    assert.equal((await call('workbuddy.models')).source, 'cached')
    assert.equal(router.listModels().length, 1)
    assert.equal(router.listModels()[0].id, 'glm-5.3-flash')
    assert.equal(router.listModels()[0].effectiveEffort, 'medium')
    assert.equal(router.listModels()[0].supportsToolCall, false, '重启后缓存也保留该账号的明确工具限制')
    const staleFetch = await lastBuild.getFetch()
    await call('workbuddy.setModelEnabled', { modelId: 'step-5-preview', enabled: true })
    await call('workbuddy.setModelEnabled', { modelId: 'glm-5.3-flash', enabled: false })
    const savedAccounts = indexOf(creds)
    assert.deepEqual(await call('workbuddy.setEnabled', { enabled: false }), { enabled: false })
    assert.equal(router, null, '关闭立即注销适配器')
    await assert.rejects(staleFetch(), /模型提供方已关闭/)
    assert.equal(requestCount, 1, '关闭后旧 transport 也不得出站')
    assert.deepEqual(indexOf(creds), savedAccounts)
    assert.deepEqual(JSON.parse(await readFile(config.stateFile, 'utf8')), { enabled: false })
    manager.dispose()
    manager = createWorkBuddyManager(ctx, config, deps)
    assert.equal((await call('workbuddy.snapshot')).enabled, false)
    const restarted = (await call('workbuddy.models')).models
    assert.equal(restarted.find(model => model.id === 'step-5-preview').enabled, true)
    const glm = restarted.find(model => model.id === 'glm-5.3-flash')
    assert.equal(glm.enabled, false)
    assert.equal(glm.effectiveEffort, 'medium')
    assert.equal(glm.maxOutputLength, 32_000)
    assert.equal(glm.vision, false)
    assert.equal(router, null, '读目录不能在重启后复活关闭的提供方')
    await call('workbuddy.setEnabled', { enabled: true })
    assert.deepEqual(router.listModels().map(model => model.id), ['step-5-preview'])
  } finally {
    manager.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('WorkBuddy 无法持久化时不启用，损坏的状态按关闭处理', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbuddy-state-'))
  const invalid = join(dir, 'state.json')
  let manager
  try {
    await writeFile(invalid, '{invalid')
    manager = createWorkBuddyManager(context(credentialsFixture()), { stateFile: invalid })
    assert.equal((await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })).enabled, false)
    manager.dispose()
    manager = createWorkBuddyManager(context(credentialsFixture()), { stateFile: join(invalid, 'child.json') })
    await assert.rejects(manager.call('workbuddy.setEnabled', { provider: 'workbuddy', enabled: 'true' }), /开关无效/)
    await assert.rejects(manager.call('workbuddy.setEnabled', { provider: 'workbuddy', enabled: true }), /保存 WorkBuddy 模型提供方开关失败/)
    assert.equal((await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })).enabled, false)
  } finally {
    manager?.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
const accountRefPattern = new RegExp(`^${WORKBUDDY_ACCOUNT_REF_PREFIX}[0-9A-F]{6}$`)
const indexOf = creds => JSON.parse(creds.values.get(WORKBUDDY_ACCOUNTS_REF))

test('空索引快照返回 accounts:[] 与空登录地址，不发任何请求', async () => {
  const creds = credentialsFixture()
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(usageStub(), async calls => {
      const snapshot = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      assert.deepEqual(snapshot.accounts, [])
      assert.equal(snapshot.accountsEmptyConfirmed, true)
      assert.equal(snapshot.loginUrl, null)
      assert.equal(calls.length, 0, '没有账号不得发出网络请求')
      // 索引缺失但旧引用也没有：不写索引（不制造空数据）。
      assert.equal(creds.operations.some(([op, key]) => op === 'set' && key === WORKBUDDY_ACCOUNTS_REF), false)
    })
  } finally {
    manager.dispose()
  }
})

test('旧单账号采纳为第一个账号：写索引与新引用，然后清除旧引用', async () => {
  const creds = credentialsFixture()
  creds.values.set(WORKBUDDY_LEGACY_AUTH_REF, authJson('ACCESS_SECRET_TOKEN', 'REFRESH_SECRET_TOKEN'))
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(usageStub(), async calls => {
      const snapshot = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      assert.equal(snapshot.accounts.length, 1)
      const [account] = snapshot.accounts
      assert.match(account.id, accountIdPattern)
      assert.equal(account.name, '测试用户', '展示名取旧凭据的 accountId')
      assert.equal(account.uid, 'u-1')
      assert.equal(account.signedIn, true)
      assert.equal(account.error, '')
      assert.ok(account.windows.length > 0)
      // 索引与新引用已落盘，旧引用按项目约定只清除。
      const index = indexOf(creds)
      assert.equal(index.length, 1)
      assert.match(index[0].credentialRef, accountRefPattern)
      assert.equal(index[0].id, account.id)
      assert.equal(index[0].name, '测试用户')
      const stored = JSON.parse(creds.values.get(index[0].credentialRef))
      assert.equal(stored.access, 'ACCESS_SECRET_TOKEN')
      assert.equal(stored.type, 'oauth')
      assert.equal(creds.values.has(WORKBUDDY_LEGACY_AUTH_REF), false, '采纳后必须清除旧引用')
      assert.ok(creds.operations.some(([op, key]) => op === 'unset' && key === WORKBUDDY_LEGACY_AUTH_REF))
      // 再次快照不重复采纳：仍是同一个账号。
      const again = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      assert.deepEqual(again.accounts.map(a => a.id), [account.id])
      assert.equal(indexOf(creds).length, 1)
      // 快照里不得出现凭据原文。
      assert.doesNotMatch(JSON.stringify(snapshot), /ACCESS_SECRET_TOKEN|REFRESH_SECRET_TOKEN/)
      assert.ok(calls.length > 0, '采纳后应真的读了额度')
    })
  } finally {
    manager.dispose()
  }
})

test('旧单账号损坏或采纳写盘失败时按空账号处理，不抛错也不销毁旧凭据', async () => {
  // 旧凭据不是合法 JSON：不采纳、不清除。
  const broken = credentialsFixture()
  broken.values.set(WORKBUDDY_LEGACY_AUTH_REF, '{not-json')
  const first = createWorkBuddyManager(context(broken))
  try {
    const snapshot = await first.call('workbuddy.snapshot', { provider: 'workbuddy' })
    assert.deepEqual(snapshot.accounts, [])
    assert.equal(snapshot.accountsEmptyConfirmed, undefined, '旧账号凭据损坏不等于账号已删除')
    assert.equal(broken.values.has(WORKBUDDY_LEGACY_AUTH_REF), true, '损坏的旧凭据不静默销毁')
  } finally {
    first.dispose()
  }
  // 索引写失败：本次按空账号处理，刚写的新引用回滚，旧引用保留待下次重试。
  const failing = credentialsFixture({ failSet: key => key === WORKBUDDY_ACCOUNTS_REF })
  failing.values.set(WORKBUDDY_LEGACY_AUTH_REF, authJson('ACCESS_SECRET_TOKEN', 'REFRESH_SECRET_TOKEN'))
  const second = createWorkBuddyManager(context(failing))
  try {
    const snapshot = await second.call('workbuddy.snapshot', { provider: 'workbuddy' })
    assert.deepEqual(snapshot.accounts, [])
    assert.equal(snapshot.accountsEmptyConfirmed, undefined, '迁移写入失败不等于账号已删除')
    assert.equal(failing.values.has(WORKBUDDY_LEGACY_AUTH_REF), true)
    const written = failing.operations.filter(([op, key]) => op === 'set' && key.startsWith(WORKBUDDY_ACCOUNT_REF_PREFIX))
    assert.equal(written.length, 1, '应尝试写一次新凭据引用')
    assert.ok(failing.operations.some(([op, key]) => op === 'unset' && key === written[0][1]), '索引失败要回滚新引用')
  } finally {
    second.dispose()
  }
})

test('浏览器登录新增账号：凭据落独立引用、索引追加、返回值不含 token', async () => {
  const creds = credentialsFixture()
  const ctx = context(creds)
  const manager = createWorkBuddyManager(ctx)
  let logins = 0
  try {
    await withFetch(call => {
      if (call.path.startsWith('/v2/plugin/auth/state')) return env({ state: `st-${logins + 1}`, authUrl: 'https://copilot.tencent.com/login?from=plugin' })
      if (call.path.startsWith('/v2/plugin/auth/token')) {
        return env({ accessToken: `ACCESS_${logins + 1}`, refreshToken: `REFRESH_${logins + 1}`, expiresIn: 3600, tokenType: 'Bearer' })
      }
      if (call.path.startsWith('/v2/plugin/login/account')) {
        return env({ uid: `u-${logins + 1}`, nickname: `账号${logins + 1}`, type: 'personal' })
      }
      return usageStub()(call)
    }, async () => {
      const first = await manager.call('workbuddy.login', { provider: 'workbuddy' })
      assert.equal(first.signedIn, true)
      assert.match(first.id, accountIdPattern)
      assert.equal(first.uid, 'u-1')
      assert.doesNotMatch(JSON.stringify(first), /ACCESS_1|REFRESH_1/)
      let index = indexOf(creds)
      assert.equal(index.length, 1)
      assert.equal(index[0].id, first.id)
      assert.match(index[0].credentialRef, accountRefPattern)
      assert.equal(JSON.parse(creds.values.get(index[0].credentialRef)).access, 'ACCESS_1')
      // 登录期间地址经 emit 与快照透出，结束后不残留。
      assert.ok(ctx.emitted.some(e => e.type === 'unified-router.workbuddy.login-url' && e.payload.loginUrl))
      assert.equal((await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })).loginUrl, null)
      // 第二次登录：新增账号，id 与引用都不重复。
      logins = 1
      const second = await manager.call('workbuddy.login', { provider: 'workbuddy' })
      assert.notEqual(second.id, first.id)
      index = indexOf(creds)
      assert.equal(index.length, 2)
      assert.notEqual(index[1].credentialRef, index[0].credentialRef)
      assert.equal(JSON.parse(creds.values.get(index[1].credentialRef)).access, 'ACCESS_2')
    })
  } finally {
    manager.dispose()
  }
})

test('WorkBuddy 浏览器登录 poll 保留总 5 分钟，并限制单次 ask 与连续无回答', async () => {
  const previous = { ..._internal.SIGN_IN }
  assert.deepEqual(previous, { poll: 1000, total: 5 * 60 * 1000, ask: 15000, unanswered: 3 })
  Object.assign(_internal.SIGN_IN, { poll: 1, total: 5 * 60 * 1000, ask: 5, unanswered: 3 })
  let tokenPolls = 0
  try {
    await withFetch((call, init) => {
      if (call.path.startsWith('/v2/plugin/auth/state')) return env({ state: 'state-timeout', authUrl: 'https://copilot.tencent.com/login' })
      if (call.path.startsWith('/v2/plugin/auth/token')) {
        tokenPolls += 1
        return new Promise((_, reject) => {
          const fail = () => reject(init.signal.reason)
          if (init.signal.aborted) fail()
          else init.signal.addEventListener('abort', fail, { once: true })
        })
      }
      return undefined
    }, async () => {
      const flow = await _internal.browserSignIn(_internal.SITES.workbuddy)
      const result = await flow.callback()
      assert.equal(result.type, 'failed')
      assert.match(result.error, /didn't answer 3 times in a row/)
      assert.equal(tokenPolls, 3, '连续三次无回答后必须停止，而不是等满总时限')
    })
  } finally {
    Object.assign(_internal.SIGN_IN, previous)
  }
})

test('WorkBuddy 浏览器登录 poll 收到上游答复会重置连续 unanswered 计数', async () => {
  const previous = { ..._internal.SIGN_IN }
  Object.assign(_internal.SIGN_IN, { poll: 1, total: 5 * 60 * 1000, ask: 5, unanswered: 3 })
  let tokenPolls = 0
  try {
    await withFetch((call, init) => {
      if (call.path.startsWith('/v2/plugin/auth/state')) return env({ state: 'state-reset', authUrl: 'https://copilot.tencent.com/login' })
      if (call.path.startsWith('/v2/plugin/auth/token')) {
        tokenPolls += 1
        if (tokenPolls === 2) return JSON.stringify({ code: 11217, msg: 'not finished yet' })
        if (tokenPolls === 5) return env({ accessToken: 'ACCESS', refreshToken: 'REFRESH', expiresIn: 3600 })
        return new Promise((_, reject) => {
          const fail = () => reject(init.signal.reason)
          if (init.signal.aborted) fail()
          else init.signal.addEventListener('abort', fail, { once: true })
        })
      }
      if (call.path.startsWith('/v2/plugin/login/account')) return env({ uid: 'u-1', nickname: '测试用户', type: 'personal' })
      return undefined
    }, async () => {
      const flow = await _internal.browserSignIn(_internal.SITES.workbuddy)
      const result = await flow.callback()
      assert.equal(result.type, 'success')
      assert.equal(result.access, 'ACCESS')
      assert.equal(tokenPolls, 5, '一次上游答复应清零之前的无回答计数')
    })
  } finally {
    Object.assign(_internal.SIGN_IN, previous)
  }
})

test('WorkBuddy 浏览器登录 poll 的 ask 超时不依赖 fetch 遵守 signal', async () => {
  const previous = { ..._internal.SIGN_IN }
  Object.assign(_internal.SIGN_IN, { poll: 1, total: 5000, ask: 1, unanswered: 1 })
  let tokenPolls = 0
  try {
    await withFetch(call => {
      if (call.path.startsWith('/v2/plugin/auth/state')) return env({ state: 'state-ignore-signal', authUrl: 'https://copilot.tencent.com/login' })
      if (call.path.startsWith('/v2/plugin/auth/token')) {
        tokenPolls += 1
        return new Promise(() => {})
      }
      return undefined
    }, async () => {
      const flow = await _internal.browserSignIn(_internal.SITES.workbuddy)
      const result = await flow.callback()
      assert.equal(result.type, 'failed')
      assert.match(result.error, /didn't answer in time/)
      assert.equal(tokenPolls, 1)
    })
  } finally {
    Object.assign(_internal.SIGN_IN, previous)
  }
})

test('WorkBuddy 登录 state、poll 和企业补查在取消/总时限后均不再前进', async () => {
  const limits = { ..._internal.SIGN_IN }
  try {
    for (const stage of ['state', 'account', 'enterprise']) {
      Object.assign(_internal.SIGN_IN, { total: stage === 'enterprise' ? 30 : 2000, ask: 2000, poll: 1 })
      const ctl = new AbortController(), entered = Promise.withResolvers(), release = Promise.withResolvers()
      const manager = createWorkBuddyManager(context(credentialsFixture()))
      let fetchSignal, finished = false
      try {
        await withFetch(async (call, init) => {
          const kind = call.path.startsWith('/v2/plugin/auth/state') ? 'state' : call.path.startsWith('/v2/plugin/auth/token') ? 'token' :
            call.path.startsWith('/v2/plugin/login/account') ? 'account' : 'enterprise'
          if (kind === stage) { fetchSignal = init.signal; entered.resolve(); await release.promise } // 忽略 abort 的 fetch。
          return env(({ state: { state: 'fixture', authUrl: 'https://example.invalid/login' }, token: { accessToken: 'fixture' },
            account: { uid: 'fixture', type: 'team' }, enterprise: { accounts: [] } })[kind])
        }, async calls => {
          const done = manager.call('workbuddy.login', { provider: 'workbuddy' }, ctl.signal).then(() => false, () => true)
          await entered.promise
          if (stage !== 'enterprise') ctl.abort()
          let guard
          try { finished = await Promise.race([done, new Promise(r => { guard = setTimeout(() => r(false), 500) })]) }
          finally { clearTimeout(guard); release.resolve() }
          await done
          await new Promise(r => setImmediate(r))
          assert.ok(finished && fetchSignal?.aborted, stage + ' 必须及时中止请求')
          assert.equal(calls.length, { state: 1, account: 3, enterprise: 4 }[stage], '迟到的回包不应触发后续步骤')
        })
      } finally { release.resolve(); manager.dispose() }
    }
  } finally { Object.assign(_internal.SIGN_IN, limits) }
})

test('WorkBuddy：企业资料为可选，但其独立超时/取消不能降成成功登录', async () => {
  const lookup = error => _internal.enterpriseOf(_internal.SITES.workbuddy, { access: 'fixture' }, { uid: 'fixture', type: 'team' }, async () => { throw error })
  for (const name of ['TimeoutError', 'AbortError']) {
    const error = new DOMException('fixture', name)
    await assert.rejects(lookup(error), result => result === error)
  }
  assert.deepEqual(await lookup(new Error('fixture unavailable')), { id: '', name: '' })
})

test('重复登录只按可验证 uid+enterpriseId 合并，保留原账号开关与备注', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: { ...SEED.a, name: '自定义备注', enabled: false }, auth: { type: 'oauth', access: 'OLD', uid: 'u-1', accountId: '同名显示名' } }])
  const done = [
    { type: 'success', access: 'PERSONAL', uid: 'u-1', accountId: '同名显示名' },
    { type: 'success', access: 'OTHER_UID', uid: 'u-other', accountId: '同名显示名' },
    { type: 'success', access: 'WORKSPACE_1', uid: 'u-1', enterpriseId: 'workspace-1', accountId: '同名显示名' },
    { type: 'success', access: 'WORKSPACE_1_RELOGIN', uid: 'u-1', enterpriseId: 'workspace-1', accountId: '同名显示名' },
    { type: 'success', access: 'WORKSPACE_2', uid: 'u-1', enterpriseId: 'workspace-2', accountId: '同名显示名' },
  ]
  let index = 0
  const manager = createWorkBuddyManager(context(creds), {}, {
    authorize: async () => ({ url: 'https://copilot.tencent.com/login', method: 'auto', callback: async () => done[index++] }),
  })
  try {
    const ids = []
    for (let i = 0; i < done.length; i += 1) ids.push((await manager.call('workbuddy.login', { provider: 'workbuddy' })).id)
    assert.equal(ids[0], SEED.a.id, '个人账号双方均无 enterpriseId 才可按 uid 合并')
    assert.notEqual(ids[1], ids[0], '相同显示名但 uid 不同不得合并')
    assert.notEqual(ids[2], ids[0], '同 uid 不同工作区不得覆盖个人账号')
    assert.equal(ids[3], ids[2], '同 uid 同 enterpriseId 才合并')
    assert.notEqual(ids[4], ids[2], '同 uid 另一工作区不得合并')
    const rows = indexOf(creds)
    assert.equal(rows.length, 4)
    assert.equal(rows[0].name, '自定义备注')
    assert.equal(rows[0].enabled, false, '重复登录不得偷偷启用停用账号')
    assert.deepEqual(rows.map(row => row.enterpriseId), ['', '', 'workspace-1', 'workspace-2'])
    assert.equal(JSON.parse(creds.values.get(SEED.a.credentialRef)).access, 'PERSONAL')
  } finally { manager.dispose() }
})

test('WorkBuddy 同身份重登递增插件代次，旧插件续期按代次与旧值 CAS 拒绝', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: { type: 'oauth', access: 'OLD', uid: 'u-1', accountId: '账号甲' } }])
  const clients = []
  const manager = createWorkBuddyManager(context(creds), {}, {
    plugin: (accountId, { client }) => {
      clients.push({ accountId, client })
      return { auth: { async usage() { return { windows: [] } } } }
    },
    authorize: async () => ({ url: 'https://copilot.tencent.com/login', method: 'auto', callback: async () => ({ type: 'success', access: 'RELOGIN', uid: 'u-1', accountId: '账号甲' }) }),
  })
  try {
    await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
    const oldClient = clients.find(row => row.accountId === SEED.a.id).client
    creds.values.set(SEED.a.credentialRef, JSON.stringify({ type: 'oauth', access: 'EXTERNAL', uid: 'u-1', accountId: '账号甲' }))
    await oldClient.auth.set({ body: { type: 'oauth', access: 'STALE_CAS', uid: 'u-1' } })
    assert.equal(JSON.parse(creds.values.get(SEED.a.credentialRef)).access, 'EXTERNAL', '旧值 CAS 不匹配不得覆盖')

    await manager.call('workbuddy.login', { provider: 'workbuddy' })
    await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
    const current = clients.filter(row => row.accountId === SEED.a.id)
    assert.equal(current.length, 2, '重登后必须创建新插件实例')
    await oldClient.auth.set({ body: { type: 'oauth', access: 'STALE_GENERATION', uid: 'u-1' } })
    assert.equal(JSON.parse(creds.values.get(SEED.a.credentialRef)).access, 'RELOGIN')
    await current[1].client.auth.set({ body: { type: 'oauth', access: 'FRESH', uid: 'u-1', accountId: '账号甲' } })
    assert.equal(JSON.parse(creds.values.get(SEED.a.credentialRef)).access, 'FRESH')
    await manager.call('workbuddy.setAccountEnabled', { provider: 'workbuddy', accountId: SEED.a.id, enabled: false })
    await current[1].client.auth.set({ body: { type: 'oauth', access: 'ROTATED_WHILE_DISABLED', uid: 'u-1', accountId: '账号甲' } })
    assert.equal(JSON.parse(creds.values.get(SEED.a.credentialRef)).access, 'ROTATED_WHILE_DISABLED', '停用不丢已发出的 rotating token')
  } finally { manager.dispose() }
})

test('WorkBuddy logout 清理失败恢复原索引，重试可完成', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: { type: 'oauth', access: 'A', uid: 'u-1' } }])
  const rawIndex = creds.values.get(WORKBUDDY_ACCOUNTS_REF)
  const originalUnset = creds.unset
  let fail = true
  creds.unset = async key => {
    if (key === SEED.a.credentialRef && fail) throw new Error('fixture unset failure')
    return originalUnset(key)
  }
  const manager = createWorkBuddyManager(context(creds))
  try {
    await assert.rejects(manager.call('workbuddy.logout', { provider: 'workbuddy', accountId: SEED.a.id }), /退出登录失败/)
    assert.equal(creds.values.get(WORKBUDDY_ACCOUNTS_REF), rawIndex)
    assert.equal(creds.values.has(SEED.a.credentialRef), true)
    fail = false
    await manager.call('workbuddy.logout', { provider: 'workbuddy', accountId: SEED.a.id })
    assert.deepEqual(indexOf(creds), [])
    assert.equal(creds.values.has(SEED.a.credentialRef), false)
  } finally { manager.dispose() }
})

test('WorkBuddy legacy 采纳后新号索引写失败，按迁移成功后的基线回滚', async () => {
  const creds = credentialsFixture()
  creds.values.set(WORKBUDDY_LEGACY_AUTH_REF, authJson('LEGACY', 'REFRESH', { uid: 'u-1', accountId: '旧账号' }))
  const originalSet = creds.set
  let indexWrites = 0
  creds.set = async (key, value) => {
    if (key === WORKBUDDY_ACCOUNTS_REF) {
      indexWrites += 1
      if (indexWrites === 2) throw new Error('fixture index write failure')
    }
    return originalSet(key, value)
  }
  const manager = createWorkBuddyManager(context(creds), {}, {
    authorize: async () => ({ url: 'https://copilot.tencent.com/login', method: 'auto', callback: async () => ({ type: 'success', access: 'NEW', uid: 'u-2', accountId: '新账号' }) }),
  })
  try {
    await assert.rejects(manager.call('workbuddy.login', { provider: 'workbuddy' }), /fixture index write failure/)
    const rows = indexOf(creds)
    assert.equal(rows.length, 1, '新号写失败不得抹掉刚采纳的旧账号')
    assert.equal(rows[0].uid, 'u-1')
    assert.equal(creds.values.has(WORKBUDDY_LEGACY_AUTH_REF), false)
    assert.equal(JSON.parse(creds.values.get(WORKBUDDY_LEGACY_ADOPTED_REF)).state, 'committed')
  } finally { manager.dispose() }
})

test('WorkBuddy 迁移后第二次基线读不可读时终止，不把 raw:null 当 absent', async () => {
  const creds = credentialsFixture()
  creds.values.set(WORKBUDDY_LEGACY_AUTH_REF, authJson('LEGACY', 'REFRESH', { uid: 'u-1', accountId: '旧账号' }))
  const originalResolve = creds.resolve
  let indexReads = 0
  creds.resolve = async key => {
    if (key === WORKBUDDY_ACCOUNTS_REF) {
      indexReads += 1
      if (indexReads === 2) throw new Error('fixture baseline read failure')
    }
    return originalResolve(key)
  }
  const manager = createWorkBuddyManager(context(creds), {}, {
    authorize: async () => ({ url: 'https://copilot.tencent.com/login', method: 'auto', callback: async () => ({ type: 'success', access: 'NEW', uid: 'u-2' }) }),
  })
  try {
    await assert.rejects(manager.call('workbuddy.login', { provider: 'workbuddy' }), /账号索引暂不可读/)
    const rows = indexOf(creds)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].uid, 'u-1', '基线不可读不得误删已迁移索引')
    assert.equal(creds.values.has(WORKBUDDY_LEGACY_AUTH_REF), false)
    assert.equal(JSON.parse(creds.values.get(WORKBUDDY_LEGACY_ADOPTED_REF)).state, 'committed')
  } finally { manager.dispose() }
})

test('WorkBuddy 重登读取原凭据不可读时终止，不把失败当 absent 清理', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: { type: 'oauth', access: 'OLD', uid: 'u-1', accountId: '账号甲' } }])
  const rawIndex = creds.values.get(WORKBUDDY_ACCOUNTS_REF)
  const originalResolve = creds.resolve
  let credentialReads = 0
  creds.resolve = async key => {
    if (key === SEED.a.credentialRef) {
      credentialReads += 1
      if (credentialReads === 2) throw new Error('fixture credential read failure')
    }
    return originalResolve(key)
  }
  const manager = createWorkBuddyManager(context(creds), {}, {
    authorize: async () => ({ url: 'https://copilot.tencent.com/login', method: 'auto', callback: async () => ({ type: 'success', access: 'NEW', uid: 'u-1', accountId: '账号甲' }) }),
  })
  try {
    await assert.rejects(manager.call('workbuddy.login', { provider: 'workbuddy' }), /账号凭据暂不可读/)
    assert.equal(creds.values.get(WORKBUDDY_ACCOUNTS_REF), rawIndex)
    assert.equal(JSON.parse(creds.values.get(SEED.a.credentialRef)).access, 'OLD')
  } finally { manager.dispose() }
})

test('WorkBuddy 登录最后异步回读期间取消，补偿区内回滚新增或重登状态', async t => {
  await t.test('新增账号回滚', async () => {
    const creds = credentialsFixture()
    const controller = new AbortController()
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const originalResolve = creds.resolve, originalSet = creds.set
    let armed = false, gate = false
    // 写入索引后才打开最后回读的闸门。
    creds.set = async (key, value) => {
      const result = await originalSet(key, value)
      if (key === WORKBUDDY_ACCOUNTS_REF && !armed) { armed = true; gate = true }
      return result
    }
    creds.resolve = async key => {
      const result = await originalResolve(key)
      if (key === WORKBUDDY_ACCOUNTS_REF && gate) { entered.resolve(); await release.promise }
      return result
    }
    const manager = createWorkBuddyManager(context(creds), {}, {
      authorize: async () => ({ url: 'https://copilot.tencent.com/login', method: 'auto', callback: async () => ({ type: 'success', access: 'NEW', uid: 'u-1' }) }),
    })
    try {
      const pending = manager.call('workbuddy.login', { provider: 'workbuddy' }, controller.signal)
      await entered.promise
      controller.abort()
      release.resolve()
      await assert.rejects(pending, { name: 'AbortError' })
      assert.equal(creds.values.has(WORKBUDDY_ACCOUNTS_REF), false)
      assert.equal([...creds.values.keys()].some(key => key.startsWith(WORKBUDDY_ACCOUNT_REF_PREFIX)), false)
    } finally { release.resolve(); manager.dispose() }
  })

  await t.test('同身份重登回滚', async () => {
    const creds = credentialsFixture()
    seed(creds, [{ entry: { ...SEED.a, name: '原名', enabled: false }, auth: { type: 'oauth', access: 'OLD', uid: 'u-1', accountId: '账号甲' } }])
    const rawIndex = creds.values.get(WORKBUDDY_ACCOUNTS_REF)
    const controller = new AbortController()
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const originalResolve = creds.resolve, originalSet = creds.set
    let gate = false
    creds.set = async (key, value) => {
      const result = await originalSet(key, value)
      if (key === WORKBUDDY_ACCOUNTS_REF) gate = true
      return result
    }
    creds.resolve = async key => {
      const result = await originalResolve(key)
      if (key === WORKBUDDY_ACCOUNTS_REF && gate) { entered.resolve(); await release.promise }
      return result
    }
    const manager = createWorkBuddyManager(context(creds), {}, {
      authorize: async () => ({ url: 'https://copilot.tencent.com/login', method: 'auto', callback: async () => ({ type: 'success', access: 'NEW', uid: 'u-1', accountId: '账号甲' }) }),
    })
    try {
      const pending = manager.call('workbuddy.login', { provider: 'workbuddy' }, controller.signal)
      await entered.promise
      controller.abort()
      release.resolve()
      await assert.rejects(pending, { name: 'AbortError' })
      assert.equal(creds.values.get(WORKBUDDY_ACCOUNTS_REF), rawIndex)
      assert.equal(JSON.parse(creds.values.get(SEED.a.credentialRef)).access, 'OLD')
    } finally { release.resolve(); manager.dispose() }
  })

  await t.test('最后回读期间 logout 中止旧登录并完成删号', async () => {
    const creds = credentialsFixture()
    seed(creds, [{ entry: SEED.a, auth: { type: 'oauth', access: 'OLD', uid: 'u-1', accountId: '账号甲' } }])
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const originalResolve = creds.resolve, originalSet = creds.set
    let gate = false, gated = false
    creds.set = async (key, value) => {
      const result = await originalSet(key, value)
      if (key === WORKBUDDY_ACCOUNTS_REF) gate = true
      return result
    }
    creds.resolve = async key => {
      const result = await originalResolve(key)
      if (key === WORKBUDDY_ACCOUNTS_REF && gate && !gated) {
        gated = true
        entered.resolve()
        await release.promise
      }
      return result
    }
    const manager = createWorkBuddyManager(context(creds), {}, {
      authorize: async () => ({ url: 'https://copilot.tencent.com/login', method: 'auto', callback: async () => ({ type: 'success', access: 'NEW', uid: 'u-1', accountId: '账号甲' }) }),
    })
    try {
      const pending = manager.call('workbuddy.login', { provider: 'workbuddy' })
      const rejected = assert.rejects(pending, { name: 'AbortError' })
      await entered.promise
      const loggingOut = manager.call('workbuddy.logout', { provider: 'workbuddy', accountId: SEED.a.id })
      await new Promise(resolve => setImmediate(resolve))
      release.resolve()
      await rejected
      await loggingOut
      assert.deepEqual(indexOf(creds), [])
      assert.equal(creds.values.has(SEED.a.credentialRef), false)
    } finally { release.resolve(); manager.dispose() }
  })
})

test('WorkBuddy dispose 立即中止等待中的浏览器登录', async () => {
  const creds = credentialsFixture()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let callbackSignal
  const manager = createWorkBuddyManager(context(creds), {}, {
    authorize: async () => ({ url: 'https://copilot.tencent.com/login', method: 'auto', callback: async (_code, { signal } = {}) => {
      callbackSignal = signal
      entered.resolve()
      await release.promise
      return { type: 'success', access: 'NEW', uid: 'u-1' }
    } }),
  })
  const pending = manager.call('workbuddy.login', { provider: 'workbuddy' })
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  try {
    await entered.promise
    manager.dispose()
    await rejected
    assert.equal(callbackSignal?.aborted, true, '管理器应把登录取消信号传给 browser callback')
  } finally { release.resolve(); manager.dispose() }
})

test('WorkBuddy 重登等待期间退出按启动代次失效，之后新登录不受影响', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: { type: 'oauth', access: 'A', uid: 'u-1' } }])
  const entered = [Promise.withResolvers(), Promise.withResolvers()]
  const release = [Promise.withResolvers(), Promise.withResolvers()]
  let index = 0
  const manager = createWorkBuddyManager(context(creds), {}, {
    authorize: async () => {
      const current = index++
      return { url: 'https://copilot.tencent.com/login', method: 'auto', callback: async () => {
        entered[current].resolve()
        await release[current].promise
        return { type: 'success', access: `LOGIN_${current}`, uid: 'u-1', accountId: '账号甲' }
      } }
    },
  })
  try {
    const first = manager.call('workbuddy.login', { provider: 'workbuddy' })
    const firstRejected = assert.rejects(first, { name: 'AbortError' })
    await entered[0].promise
    await manager.call('workbuddy.logout', { provider: 'workbuddy', accountId: SEED.a.id })
    await firstRejected
    release[0].resolve()
    const second = manager.call('workbuddy.login', { provider: 'workbuddy' })
    await entered[1].promise
    release[1].resolve()
    const result = await second
    assert.notEqual(result.id, SEED.a.id)
    assert.deepEqual(indexOf(creds).map(row => row.id), [result.id], '旧登录迟到不得先建号，新登录正常提交')
  } finally { release.forEach(gate => gate.resolve()); manager.dispose() }
})

test('WorkBuddy 备注按码点保存，41 emoji 不被截断或误报', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: { type: 'oauth', access: 'A', uid: 'u-1' } }])
  const manager = createWorkBuddyManager(context(creds))
  try {
    const nickname = '😀'.repeat(41)
    const result = await manager.call('workbuddy.updateAccount', { provider: 'workbuddy', accountId: SEED.a.id, patch: { nickname } })
    assert.equal(result.name, nickname)
    assert.equal(indexOf(creds)[0].name, nickname)
  } finally { manager.dispose() }
})

test('WorkBuddy legacy pending 标记保留行与引用，可续写索引并提交', async () => {
  const creds = credentialsFixture()
  const entry = { ...SEED.a, enterpriseId: '', createdAt: 1 }
  const auth = { type: 'oauth', access: 'LEGACY', uid: 'u-1', accountId: '账号甲' }
  creds.values.set(WORKBUDDY_LEGACY_AUTH_REF, JSON.stringify(auth))
  creds.values.set(entry.credentialRef, JSON.stringify(auth))
  creds.values.set(WORKBUDDY_LEGACY_ADOPTED_REF, JSON.stringify({ version: 2, state: 'pending', entry, at: 1 }))
  const manager = createWorkBuddyManager(context(creds), {}, {
    plugin: { auth: { async usage() { return { windows: [] } } } },
  })
  try {
    const snapshot = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
    assert.deepEqual(snapshot.accounts.map(row => row.id), [entry.id])
    assert.deepEqual(indexOf(creds), [entry])
    assert.equal(JSON.parse(creds.values.get(WORKBUDDY_LEGACY_ADOPTED_REF)).state, 'committed')
    assert.equal(creds.values.has(WORKBUDDY_LEGACY_AUTH_REF), false)
  } finally { manager.dispose() }
})

test('WorkBuddy legacy 残留只按确切身份清，不匹配时退出最后一号也不复活', async t => {
  await t.test('身份精确匹配才清旧 ref', async () => {
    const creds = credentialsFixture()
    seed(creds, [{ entry: { ...SEED.a, enterpriseId: '' }, auth: { type: 'oauth', access: 'A', uid: 'u-1', accountId: '账号甲' } }])
    creds.values.set(WORKBUDDY_LEGACY_AUTH_REF, authJson('LEGACY', 'REFRESH', { uid: 'u-1', accountId: '账号甲' }))
    const manager = createWorkBuddyManager(context(creds), {}, { plugin: { auth: { async usage() { return { windows: [] } } } } })
    try {
      await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      assert.equal(creds.values.has(WORKBUDDY_LEGACY_AUTH_REF), false)
      assert.equal(JSON.parse(creds.values.get(WORKBUDDY_LEGACY_ADOPTED_REF)).state, 'committed')
      await manager.call('workbuddy.logout', { provider: 'workbuddy', accountId: SEED.a.id })
      assert.deepEqual((await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })).accounts, [])
    } finally { manager.dispose() }
  })

  await t.test('同 uid 不同工作区不清旧 ref，只写 retired', async () => {
    const creds = credentialsFixture()
    seed(creds, [{ entry: { ...SEED.a, enterpriseId: 'workspace-1' }, auth: { type: 'oauth', access: 'A', uid: 'u-1', enterpriseId: 'workspace-1' } }])
    creds.values.set(WORKBUDDY_LEGACY_AUTH_REF, authJson('LEGACY', 'REFRESH', { uid: 'u-1', enterpriseId: 'workspace-2' }))
    const manager = createWorkBuddyManager(context(creds), {}, { plugin: { auth: { async usage() { return { windows: [] } } } } })
    try {
      await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      assert.equal(creds.values.has(WORKBUDDY_LEGACY_AUTH_REF), true)
      assert.equal(JSON.parse(creds.values.get(WORKBUDDY_LEGACY_ADOPTED_REF)).state, 'retired')
      await manager.call('workbuddy.logout', { provider: 'workbuddy', accountId: SEED.a.id })
      assert.deepEqual((await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })).accounts, [])
      assert.equal(creds.values.has(WORKBUDDY_LEGACY_AUTH_REF), true)
    } finally { manager.dispose() }
  })
})

test('WorkBuddy 核验身份时读取失败不退休 legacy，也不把重登当成新账号', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: authJson('fixture-old', 'fixture-r0') }])
  const resolve = creds.resolve
  let unavailable = true
  creds.resolve = async ref => {
    if (unavailable && ref === SEED.a.credentialRef) throw new Error('fixture unavailable')
    return resolve(ref)
  }
  const manager = createWorkBuddyManager(context(creds), {}, {
    plugin: { auth: { async usage() { return { windows: [] } } } },
    authorize: async () => ({ url: 'https://example.invalid/login', callback: async () => ({ type: 'success', access: 'fixture-relogin', uid: SEED.a.uid }) }),
  })
  try {
    await assert.rejects(manager.call('workbuddy.login', { provider: 'workbuddy' }), /暂不可读/)
    assert.deepEqual(indexOf(creds).map(e => e.id), [SEED.a.id])
    creds.values.set(WORKBUDDY_LEGACY_AUTH_REF, authJson('fixture-legacy', 'fixture-r1'))
    await manager.call('workbuddy.snapshot')
    assert.equal(creds.values.has(WORKBUDDY_LEGACY_ADOPTED_REF), false)
    unavailable = false
    await manager.call('workbuddy.snapshot')
    assert.equal(JSON.parse(creds.values.get(WORKBUDDY_LEGACY_ADOPTED_REF)).state, 'committed')
  } finally { manager.dispose() }
})

test('WorkBuddy 索引写共用串行队列：并发改名不丢失更新', async () => {
  const creds = credentialsFixture()
  seed(creds, [
    { entry: SEED.a, auth: { type: 'oauth', access: 'A', uid: 'u-1' } },
    { entry: SEED.b, auth: { type: 'oauth', access: 'B', uid: 'u-2' } },
  ])
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const originalSet = creds.set
  let blocked = false
  creds.set = async (key, value) => {
    if (key === WORKBUDDY_ACCOUNTS_REF && !blocked) {
      blocked = true
      entered.resolve()
      await release.promise
    }
    return originalSet(key, value)
  }
  const manager = createWorkBuddyManager(context(creds))
  try {
    const first = manager.call('workbuddy.updateAccount', { provider: 'workbuddy', accountId: SEED.a.id, patch: { nickname: '甲新名' } })
    await entered.promise
    const second = manager.call('workbuddy.updateAccount', { provider: 'workbuddy', accountId: SEED.b.id, patch: { nickname: '乙新名' } })
    release.resolve()
    await Promise.all([first, second])
    assert.deepEqual(indexOf(creds).map(row => row.name), ['甲新名', '乙新名'])
  } finally { release.resolve(); manager.dispose() }
})

test('并发快照共用旧账号采纳队列，只生成一个账号', async () => {
  const creds = credentialsFixture()
  creds.values.set(WORKBUDDY_LEGACY_AUTH_REF, authJson('LEGACY_ACCESS', 'LEGACY_REFRESH'))
  const manager = createWorkBuddyManager(context(creds), {}, {
    plugin: { auth: { async usage() { return { windows: [] } } } },
  })
  try {
    const [first, second] = await Promise.all([
      manager.call('workbuddy.snapshot', { provider: 'workbuddy' }),
      manager.call('workbuddy.snapshot', { provider: 'workbuddy' }),
    ])
    assert.equal(first.accounts.length, 1)
    assert.deepEqual(second.accounts.map(row => row.id), first.accounts.map(row => row.id))
    assert.equal(indexOf(creds).length, 1)
    assert.equal(creds.operations.filter(([op, key]) => op === 'set' && key.startsWith(WORKBUDDY_ACCOUNT_REF_PREFIX)).length, 1)
  } finally { manager.dispose() }
})

test('旧账号已采纳后，旧引用清除失败也不会在删空账号后复活', async () => {
  const creds = credentialsFixture()
  creds.values.set(WORKBUDDY_LEGACY_AUTH_REF, authJson('LEGACY_ACCESS', 'LEGACY_REFRESH'))
  const originalUnset = creds.unset
  creds.unset = async key => {
    if (key === WORKBUDDY_LEGACY_AUTH_REF) throw new Error('fixture unset failure')
    return originalUnset(key)
  }
  const manager = createWorkBuddyManager(context(creds), {}, {
    plugin: { auth: { async usage() { return { windows: [] } } } },
  })
  try {
    const adopted = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
    assert.equal(adopted.accounts.length, 1)
    assert.equal(creds.values.has(WORKBUDDY_LEGACY_AUTH_REF), true, '模拟旧引用清除失败')
    await manager.call('workbuddy.logout', { provider: 'workbuddy', accountId: adopted.accounts[0].id })
    const after = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
    assert.deepEqual(after.accounts, [], '持久迁移墓碑必须阻止二次采纳')
    assert.deepEqual(indexOf(creds), [])
    assert.equal(creds.values.has(WORKBUDDY_LEGACY_AUTH_REF), true, '失败旧引用仍保留，但不能复活账号')
  } finally { manager.dispose() }
})

test('损坏索引下所有管理写操作失败关闭，不覆盖原数据', async () => {
  const creds = credentialsFixture()
  creds.values.set(WORKBUDDY_ACCOUNTS_REF, '{broken-index')
  const manager = createWorkBuddyManager(context(creds), {}, {
    authorize: async () => ({ url: 'https://copilot.tencent.com/login', method: 'auto', callback: async () => ({ type: 'success', access: 'NEW' }) }),
  })
  try {
    await assert.rejects(manager.call('workbuddy.login', { provider: 'workbuddy' }), /账号索引异常/)
    await assert.rejects(manager.call('workbuddy.updateAccount', { provider: 'workbuddy', accountId: SEED.a.id, patch: { nickname: 'x' } }), /账号索引异常/)
    await assert.rejects(manager.call('workbuddy.setAccountEnabled', { provider: 'workbuddy', accountId: SEED.a.id, enabled: false }), /账号索引异常/)
    await assert.rejects(manager.call('workbuddy.logout', { provider: 'workbuddy', accountId: SEED.a.id }), /账号索引异常/)
    assert.equal(creds.values.get(WORKBUDDY_ACCOUNTS_REF), '{broken-index')
  } finally { manager.dispose() }
})

test('停用账号不进入签到名单，手动签到也在提交前拒绝', async () => {
  const creds = credentialsFixture()
  seed(creds, [
    { entry: { ...SEED.a, enabled: false }, auth: { type: 'oauth', access: 'A', uid: 'u-1' } },
    { entry: SEED.b, auth: { type: 'oauth', access: 'B', uid: 'u-2' } },
  ])
  let checkins = 0
  const manager = createWorkBuddyManager(context(creds), {}, {
    plugin: { auth: { async checkin() { checkins += 1; return { outcome: 'claimed' } } } },
  })
  try {
    assert.deepEqual((await manager.listCheckinAccounts()).map(row => row.id), [SEED.b.id])
    await assert.rejects(manager.call('workbuddy.checkin', { provider: 'workbuddy', accountId: SEED.a.id }), /账号已停用/)
    assert.equal(checkins, 0)
    assert.equal((await manager.call('workbuddy.checkin', { provider: 'workbuddy', accountId: SEED.b.id })).outcome, 'claimed')
    assert.equal(checkins, 1)
  } finally { manager.dispose() }
})

test('WorkBuddy 签到在插件工厂与上游调用前后都复核账号启用状态', async t => {
  await t.test('插件工厂等待期间被停用则不提交', async () => {
    const creds = credentialsFixture()
    seed(creds, [{ entry: SEED.a, auth: { type: 'oauth', access: 'A', uid: 'u-1' } }])
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    let checkins = 0
    const manager = createWorkBuddyManager(context(creds), {}, {
      plugin: async () => {
        entered.resolve()
        await release.promise
        return { auth: { async checkin() { checkins += 1; return { outcome: 'claimed' } } } }
      },
    })
    try {
      const pending = manager.call('workbuddy.checkin', { provider: 'workbuddy', accountId: SEED.a.id })
      await entered.promise
      await manager.call('workbuddy.setAccountEnabled', { provider: 'workbuddy', accountId: SEED.a.id, enabled: false })
      release.resolve()
      await assert.rejects(pending, /账号已停用/)
      assert.equal(checkins, 0)
    } finally { release.resolve(); manager.dispose() }
  })

  await t.test('上游调用期间被停用则不接受迟到结果', async () => {
    const creds = credentialsFixture()
    seed(creds, [{ entry: SEED.a, auth: { type: 'oauth', access: 'A', uid: 'u-1' } }])
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const manager = createWorkBuddyManager(context(creds), {}, {
      plugin: { auth: { async checkin() { entered.resolve(); await release.promise; return { outcome: 'claimed' } } } },
    })
    try {
      const pending = manager.call('workbuddy.checkin', { provider: 'workbuddy', accountId: SEED.a.id })
      await entered.promise
      await manager.call('workbuddy.setAccountEnabled', { provider: 'workbuddy', accountId: SEED.a.id, enabled: false })
      release.resolve()
      await assert.rejects(pending, /账号已停用/)
    } finally { release.resolve(); manager.dispose() }
  })
})

test('登录地址非法时整个登录作废，不写凭据也不建账号', async () => {
  const creds = credentialsFixture()
  const manager = createWorkBuddyManager(context(creds), {}, {
    authorize: async () => ({ url: 'javascript:alert(1)', method: 'auto', async callback() { return { type: 'success', access: 'x' } } }),
  })
  try {
    await assert.rejects(manager.call('workbuddy.login', { provider: 'workbuddy' }), /登录地址无效/)
    assert.equal(creds.values.has(WORKBUDDY_ACCOUNTS_REF), false)
    assert.equal(creds.operations.some(([op, key]) => op === 'set' && key.startsWith(WORKBUDDY_ACCOUNT_REF_PREFIX)), false)
  } finally {
    manager.dispose()
  }
})

test('账号上限：已有 8 个账号时登录被拒', async () => {
  const creds = credentialsFixture()
  const rows = Array.from({ length: WORKBUDDY_MAX_ACCOUNTS }, (_, i) => ({
    entry: {
      id: `workbuddy-${String(i).padStart(8, '0')}`,
      credentialRef: `${WORKBUDDY_ACCOUNT_REF_PREFIX}${String(i).padStart(6, 'A')}`,
      name: `账号${i}`, uid: `u-${i}`, createdAt: i,
    },
    auth: { type: 'oauth', access: `ACCESS_${i}`, uid: `u-${i}` },
  }))
  seed(creds, rows)
  const manager = createWorkBuddyManager(context(creds), {}, {
    authorize: async () => ({ url: 'https://copilot.tencent.com/login', method: 'auto', async callback() { return { type: 'success', access: 'NEW' } } }),
  })
  try {
    await assert.rejects(manager.call('workbuddy.login', { provider: 'workbuddy' }), /账号数量已达上限/)
    assert.equal(indexOf(creds).length, WORKBUDDY_MAX_ACCOUNTS)
  } finally {
    manager.dispose()
  }
})

test('双账号快照逐账号聚合：一个账号读失败不影响另一个', async () => {
  const creds = credentialsFixture()
  seed(creds, [
    { entry: SEED.a, auth: { type: 'oauth', access: 'ACCESS_A', refresh: 'REFRESH_A', expires: Date.now() + 3600_000, uid: 'u-1', accountId: '账号甲' } },
    { entry: SEED.b, auth: { type: 'oauth', access: 'ACCESS_B', refresh: 'REFRESH_B', expires: Date.now() + 3600_000, uid: 'u-2', accountId: '账号乙' } },
  ])
  const manager = createWorkBuddyManager(context(creds))
  try {
    const stub = usageStub({ summary: {
      'u-2': JSON.stringify({ code: 10001, msg: 'uid or enterpriseID is empty; INTERNAL_SECRET_BODY' }),
    } })
    await withFetch(stub, async () => {
      const snapshot = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      assert.deepEqual(snapshot.accounts.map(a => a.id), [SEED.a.id, SEED.b.id])
      const [ok, bad] = snapshot.accounts
      assert.equal(ok.name, '账号甲')
      assert.equal(ok.signedIn, true)
      assert.equal(ok.error, '')
      assert.equal(ok.plan, 'Pro')
      assert.ok(ok.windows.some(w => w.name === 'Credits'))
      // 失败账号收成固定码，但仍保留登录事实（上游只是读失败）。
      assert.equal(bad.signedIn, true)
      assert.equal(bad.error, 'auth_error')
      assert.deepEqual(bad.windows, [])
      assert.doesNotMatch(JSON.stringify(snapshot), /ACCESS_A|ACCESS_B|INTERNAL_SECRET_BODY/)
    })
  } finally {
    manager.dispose()
  }
})

test('续期结果只回写给触发续期的那个账号', async () => {
  const creds = credentialsFixture()
  const expired = { expires: Date.now() - 1000 }
  seed(creds, [
    { entry: SEED.a, auth: { type: 'oauth', access: 'OLD_A', refresh: 'REFRESH_A', uid: 'u-1', accountId: '账号甲', ...expired } },
    { entry: SEED.b, auth: { type: 'oauth', access: 'OLD_B', refresh: 'REFRESH_B', uid: 'u-2', accountId: '账号乙', ...expired } },
  ])
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(call => {
      if (call.path.startsWith('/v2/plugin/auth/token/refresh')) {
        // 按刷新令牌区分账号：每个账号只拿到自己的新令牌。
        const suffix = call.refresh === 'REFRESH_A' ? 'A' : 'B'
        return env({ accessToken: `NEW_${suffix}`, refreshToken: `NEWREFRESH_${suffix}`, expiresIn: 3600 })
      }
      return usageStub()(call)
    }, async () => {
      const snapshot = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      assert.equal(snapshot.accounts.length, 2)
      const a = JSON.parse(creds.values.get(SEED.a.credentialRef))
      const b = JSON.parse(creds.values.get(SEED.b.credentialRef))
      assert.equal(a.access, 'NEW_A', '账号甲的续期结果必须写回甲的引用')
      assert.equal(a.refresh, 'NEWREFRESH_A')
      assert.equal(a.uid, 'u-1')
      assert.equal(a.accountId, '账号甲')
      assert.equal(b.access, 'NEW_B', '账号乙的续期结果必须写回乙的引用')
      assert.equal(b.refresh, 'NEWREFRESH_B')
      assert.equal(b.uid, 'u-2')
      assert.doesNotMatch(JSON.stringify(snapshot), /NEW_A|NEW_B|OLD_A|OLD_B/)
    })
  } finally {
    manager.dispose()
  }
})

test('WorkBuddy 续期写盘失败三次后缓存，下次使用优先补写且不重复续期', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: { type: 'oauth', access: 'OLD_A', refresh: 'REFRESH_SAVE_RETRY', uid: 'u-1', accountId: '账号甲', expires: Date.now() - 1000 } }])
  const originalSet = creds.set
  let writes = 0
  creds.set = async (key, value) => {
    if (key === SEED.a.credentialRef && ++writes <= 3) throw new Error('fixture credential write failure')
    return originalSet(key, value)
  }
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(call => {
      if (call.path.startsWith('/v2/plugin/auth/token/refresh')) {
        return env({ accessToken: 'NEW_A', refreshToken: 'NEWREFRESH_A', expiresIn: 3600 })
      }
      return usageStub()(call)
    }, async calls => {
      const first = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      assert.equal(first.accounts[0].signedIn, true, '写盘失败不能把已续期的账号判成登出')
      assert.equal(writes, 3, 'vendor 应对 client.auth.set 重试三次')
      assert.equal(JSON.parse(creds.values.get(SEED.a.credentialRef)).access, 'OLD_A', '三次写盘均失败时保留旧凭据')

      const second = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      assert.equal(second.accounts[0].signedIn, true)
      assert.equal(writes, 4, '下次使用应优先补写未保存的续期')
      assert.equal(JSON.parse(creds.values.get(SEED.a.credentialRef)).access, 'NEW_A')
      assert.equal(JSON.parse(creds.values.get(SEED.a.credentialRef)).refresh, 'NEWREFRESH_A')
      assert.equal(calls.filter(call => call.path.startsWith('/v2/plugin/auth/token/refresh')).length, 1, '补写不能再次花费已轮转的 refresh token')
      assert.deepEqual(calls.filter(call => call.path.startsWith('/billing/meter/get-user-resource-summary')).map(call => call.authorization),
        ['Bearer NEW_A', 'Bearer NEW_A'], '两次使用都应带上已续期的 access token')
      assert.doesNotMatch(JSON.stringify([first, second]), /OLD_A|NEW_A|REFRESH_A|NEWREFRESH_A/)
    })
  } finally {
    manager.dispose()
  }
})

test('WorkBuddy auth.refresh 先消费未保存续期，不再次花费已轮转 token', async t => {
  const site = _internal.SITES.workbuddy
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const old = { type: 'oauth', access: 'OLD', refresh: 'REFRESH', expires: now - 1000, refreshExpiresAt: now + 1000, uid: 'u-1' }
  let sets = 0, refreshes = 0
  const client = { auth: { async set() { sets += 1; throw new Error('fixture save failure') } } }
  const plugin = await WorkBuddyAuthPlugin({ client })
  await withFetch(call => {
    if (call.path.startsWith('/v2/plugin/auth/token/refresh')) {
      refreshes += 1
      return env({ accessToken: 'NEW', refreshToken: 'NEWREFRESH', expiresIn: 3600, refreshExpiresIn: 7200 })
    }
    return undefined
  }, async () => {
    const fresh = await _internal.fresh(site, client, old)
    assert.equal(fresh.access, 'NEW')
    assert.equal(sets, 3)
    // 宿主还没确认写盘，下一次回调仍会给旧值。越过一分钟去重窗口，
    // 只验证未保存的轮换；旧 refresh 的寿命不限制已拿到的新 refresh。
    now += 65_000
    for (let i = 0; i < 2; i++) {
      const patch = await plugin.auth.refresh(old)
      assert.ok(patch.access === 'NEW' && patch.refresh === 'NEWREFRESH')
    }
    assert.equal(refreshes, 1, 'auth.refresh 必须复用未保存续期，不能再次刷新')
  })
})

test('WorkBuddy 待补写跨同 Profile 管理器重建，晚到的旧保存不得覆盖更新轮换', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const creds = credentialsFixture()
  const old = authJson('fixture-old', 'fixture-spent', { expires: 1 })
  seed(creds, [{ entry: SEED.a, auth: old }])
  const dir = await mkdtemp(join(tmpdir(), 'workbuddy-rebind-'))
  const config = { stateFile: join(dir, 'state.json') }
  const originalSet = creds.set
  let fail = true, refreshes = 0, client
  creds.set = async (ref, value) => {
    if (fail && ref === SEED.a.credentialRef) throw new Error('fixture unavailable')
    return originalSet(ref, value)
  }
  const build = () => createWorkBuddyManager(context({ ...creds }), config, { plugin(_id, options) {
    client = options.client
    return WorkBuddyAuthPlugin(options)
  } })
  let manager = build()
  try {
    await withFetch(call => {
      if (call.refresh) return env({ accessToken: 'fixture-new', refreshToken: `fixture-next-${++refreshes}`, expiresIn: 3600 })
      return usageStub()(call)
    }, async () => {
      await manager.call('workbuddy.snapshot')
      assert.equal(creds.values.get(SEED.a.credentialRef) === old, true)
      manager.dispose()
      now += 65_000 // 不靠一分钟的成功续期去重缓存。
      manager = build() // 同一 Profile，宿主注入的服务包装对象也可以变化。
      fail = false
      await manager.call('workbuddy.snapshot')
      const stored = JSON.parse(creds.values.get(SEED.a.credentialRef))
      assert.equal(stored.refresh === 'fixture-next-1', true, '新管理器必须把旧轮换写回')
      assert.equal(refreshes, 1)
      // 相同 client 的写也须比较本次轮换所花费的基线，不能只看可变的最后写入值。
      await client.auth.set({ body: { ...stored, refresh: 'fixture-newest' }, previous: stored })
      await client.auth.set({ body: stored, previous: JSON.parse(old) })
      assert.equal(JSON.parse(creds.values.get(SEED.a.credentialRef)).refresh === 'fixture-newest', true)
    })
  } finally { manager.dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('WorkBuddy 401 再轮换在首次未补写时保存最新结果，不消耗已花费的 token', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: authJson('fixture-old', 'fixture-r0', { expires: 1 }) }])
  const originalSet = creds.set
  let writes = 0, refreshes = 0, queries = 0
  creds.set = async (ref, value) => {
    if (ref === SEED.a.credentialRef && ++writes <= 3) throw new Error('fixture unavailable')
    return originalSet(ref, value)
  }
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(call => {
      if (call.refresh) return env({ accessToken: 'fixture-a' + ++refreshes, refreshToken: 'fixture-r' + refreshes, expiresIn: 3600 })
      if (call.path.endsWith('get-user-resource-summary') && ++queries === 1) return new Response(null, { status: 401 })
      return usageStub()(call)
    }, async calls => {
      for (let i = 0; i < 2; i++) assert.ok(!(await manager.call('workbuddy.snapshot')).accounts[0].error)
      assert.deepEqual(calls.filter(c => c.refresh).map(c => /^fixture-r(\d)$/.exec(c.refresh)?.[1]), ['0', '1'])
      assert.ok(JSON.parse(creds.values.get(SEED.a.credentialRef)).refresh === 'fixture-r2')
    })
  } finally { manager.dispose() }
})

test('WorkBuddy 同一 refresh 字符串不能跨账号复用同一续期结果', async () => {
  const creds = credentialsFixture()
  seed(creds, [SEED.a, SEED.b].map(entry => ({ entry, auth: authJson('fixture-' + entry.uid, 'fixture-collision', { uid: entry.uid, enterpriseId: entry.uid, expires: 1 }) })))
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch((call, init) => {
      if (!call.refresh) return usageStub()(call)
      const who = headerOf(init.headers, 'X-Enterprise-Id')
      return env({ accessToken: 'fixture-a-' + who, refreshToken: 'fixture-next-' + who, expiresIn: 3600 })
    }, async calls => {
      await Promise.all([manager.call('workbuddy.snapshot'), manager.call('workbuddy.snapshot')])
      assert.equal(calls.filter(c => c.refresh).length, 2, '同账号合并，不同账号即使文本相同也隔离')
      assert.ok([SEED.a, SEED.b].every(e => JSON.parse(creds.values.get(e.credentialRef)).refresh === 'fixture-next-' + e.uid))
      assert.ok(calls.filter(c => c.authorization).every(c => c.authorization === 'Bearer fixture-a-' + c.uid))
    })
  } finally { manager.dispose() }
})

test('WorkBuddy 凭据服务瞬断不误报未登录，也不以 null 为回写基线消费旋转凭据', async () => {
  for (const failAt of [1, 2, 3]) {
    const creds = credentialsFixture()
    seed(creds, [{ entry: SEED.a, auth: authJson('fixture-old', 'fixture-transient-' + failAt, { expires: 1 }) }])
    let reads = 0
    const resolve = creds.resolve
    creds.resolve = async key => {
      if (key === SEED.a.credentialRef && ++reads === failAt) throw new Error('fixture unavailable')
      return resolve(key)
    }
    const manager = createWorkBuddyManager(context(creds))
    try {
      await withFetch(call => call.refresh ? env({ accessToken: 'fixture-fresh', refreshToken: 'fixture-restored', expiresIn: 3600 }) : usageStub()(call), async calls => {
        const first = (await manager.call('workbuddy.snapshot')).accounts[0]
        assert.ok(first.signedIn && ['auth_error', 'upstream_error'].includes(first.error), '仅 I/O 失败，应保留索引给出的账号状态')
        assert.equal(calls.length, 0)
        const second = (await manager.call('workbuddy.snapshot')).accounts[0]
        assert.ok(second.signedIn && !second.error)
        assert.ok(JSON.parse(creds.values.get(SEED.a.credentialRef)).refresh === 'fixture-restored')
        assert.equal(calls.filter(c => c.refresh).length, 1)
      })
    } finally { manager.dispose() }
  }
})

test('WorkBuddy 签到提交前凭据读失败不能报已提交待核实', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: authJson('fixture', 'fixture') }])
  const resolve = creds.resolve
  let reads = 0
  creds.resolve = async ref => {
    if (ref === SEED.a.credentialRef && ++reads === 3) throw new Error('fixture unavailable')
    return resolve(ref)
  }
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(() => undefined, async calls => {
      const result = await manager.call('workbuddy.checkin', { provider: 'workbuddy', accountId: SEED.a.id })
      assert.equal(calls.length, 0)
      assert.ok(result.unsubmitted && result.outcome === 'failed' && result.error === 'auth_error')
    })
  } finally { manager.dispose() }
})

test('已删除账号的续期不得复活凭据', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: { type: 'oauth', access: 'OLD_A', refresh: 'REFRESH_A', uid: 'u-1', expires: Date.now() - 1000 } }])
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(call => {
      if (call.path.startsWith('/v2/plugin/auth/token/refresh')) return env({ accessToken: 'NEW_A', refreshToken: 'NEWREFRESH_A', expiresIn: 3600 })
      return usageStub()(call)
    }, async () => {
      // 并发地删掉账号：索引清空后，接下来这条续期回写必须被丢弃。
      const pending = manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      await manager.call('workbuddy.logout', { provider: 'workbuddy', accountId: SEED.a.id })
      await pending
      assert.equal(creds.values.has(SEED.a.credentialRef), false, '已删除账号的凭据不能被续期写回')
      assert.deepEqual(indexOf(creds), [])
    })
  } finally {
    manager.dispose()
  }
})

test('按账号签到：只签指定的那个账号', async () => {
  const creds = credentialsFixture()
  seed(creds, [
    { entry: SEED.a, auth: { type: 'oauth', access: 'ACCESS_A', refresh: 'REFRESH_A', expires: Date.now() + 3600_000, uid: 'u-1', accountId: '账号甲' } },
    { entry: SEED.b, auth: { type: 'oauth', access: 'ACCESS_B', refresh: 'REFRESH_B', expires: Date.now() + 3600_000, uid: 'u-2', accountId: '账号乙' } },
  ])
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(call => {
      if (call.path.startsWith('/v2/billing/meter/checkin-activity-status')) return env({ active: true, today_checked_in: false })
      if (call.path.startsWith('/v2/billing/meter/daily-checkin')) {
        return env({ credit: call.uid === 'u-2' ? 99 : 10, streak_days: call.uid === 'u-2' ? 7 : 3, message: 'UPSTREAM_MESSAGE_NEVER_SHOWN' })
      }
      return usageStub()(call)
    }, async calls => {
      const second = await manager.call('workbuddy.checkin', { provider: 'workbuddy', accountId: SEED.b.id })
      assert.deepEqual(second, { outcome: 'claimed', credit: 99, streak: 7, error: '' })
      const first = await manager.call('workbuddy.checkin', { provider: 'workbuddy', accountId: SEED.a.id })
      assert.deepEqual(first, { outcome: 'claimed', credit: 10, streak: 3, error: '' })
      assert.doesNotMatch(JSON.stringify([first, second]), /ACCESS_A|ACCESS_B|UPSTREAM_MESSAGE_NEVER_SHOWN/)
      // 每个账号各打一次签到接口，没有串号。
      const checkins = calls.filter(c => c.path.startsWith('/v2/billing/meter/daily-checkin'))
      assert.deepEqual(checkins.map(c => c.uid), ['u-2', 'u-1'])
    })
  } finally {
    manager.dispose()
  }
})

test('签到/退出/目录都必须点名已存在的账号', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: { type: 'oauth', access: 'ACCESS_A', refresh: 'REFRESH_A', expires: Date.now() + 3600_000, uid: 'u-1' } }])
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(usageStub(), async () => {
      // 签到与退出必须点名账号（多账号下没有「当前账号」）；目录的 accountId 可选。
      for (const method of ['workbuddy.checkin', 'workbuddy.logout']) {
        await assert.rejects(manager.call(method, { provider: 'workbuddy' }), /账号已变化/, `${method} 缺 accountId 必须拒绝`)
        await assert.rejects(manager.call(method, { provider: 'workbuddy', accountId: 'workbuddy-ffffffff' }), /账号已变化/, `${method} 未知 accountId 必须拒绝`)
      }
      await assert.rejects(manager.call('workbuddy.models', { provider: 'workbuddy', accountId: 'workbuddy-ffffffff' }), /账号已变化/, 'models 指定了未知账号也必须拒绝')
      assert.equal(indexOf(creds).length, 1, '拒绝的操作不得改动索引')
    })
  } finally {
    manager.dispose()
  }
})

test('按账号退出：只删该账号的凭据与索引条目', async () => {
  const creds = credentialsFixture()
  seed(creds, [
    { entry: SEED.a, auth: { type: 'oauth', access: 'ACCESS_A', refresh: 'REFRESH_A', uid: 'u-1' } },
    { entry: SEED.b, auth: { type: 'oauth', access: 'ACCESS_B', refresh: 'REFRESH_B', uid: 'u-2' } },
  ])
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(usageStub(), async () => {
      const result = await manager.call('workbuddy.logout', { provider: 'workbuddy', accountId: SEED.b.id })
      assert.deepEqual(result, { signedIn: false })
      assert.equal(creds.values.has(SEED.b.credentialRef), false)
      assert.equal(creds.values.has(SEED.a.credentialRef), true, '另一个账号的凭据必须留下')
      assert.deepEqual(indexOf(creds).map(row => row.id), [SEED.a.id])
      const snapshot = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      assert.deepEqual(snapshot.accounts.map(a => a.id), [SEED.a.id])
    })
  } finally {
    manager.dispose()
  }
})

test('账号索引损坏时按空账号处理，不抛错也不覆盖原数据', async () => {
  const creds = credentialsFixture()
  creds.values.set(WORKBUDDY_ACCOUNTS_REF, '{not-json')
  const manager = createWorkBuddyManager(context(creds))
  try {
    const snapshot = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
    assert.deepEqual(snapshot.accounts, [])
    assert.equal(creds.values.get(WORKBUDDY_ACCOUNTS_REF), '{not-json', '损坏的索引不被覆盖')
  } finally {
    manager.dispose()
  }
  // 条目形状不合约（id/引用命名不符）时逐条丢弃，只留合法条目。
  const mixed = credentialsFixture()
  mixed.values.set(WORKBUDDY_ACCOUNTS_REF, JSON.stringify([
    { id: 'not-a-workbuddy-id', credentialRef: `${WORKBUDDY_ACCOUNT_REF_PREFIX}ABCDEF` },
    { id: 'workbuddy-cccccccc', credentialRef: 'WRONG_PREFIX' },
    { id: 'workbuddy-aaaaaaaa', credentialRef: `${WORKBUDDY_ACCOUNT_REF_PREFIX}AAAAAA`, name: '账号甲', uid: 'u-1' },
    'garbage',
  ]))
  mixed.values.set(SEED.a.credentialRef, JSON.stringify({ type: 'oauth', access: 'ACCESS_A', refresh: 'REFRESH_A', uid: 'u-1' }))
  const second = createWorkBuddyManager(context(mixed))
  try {
    await withFetch(usageStub(), async () => {
      const snapshot = await second.call('workbuddy.snapshot', { provider: 'workbuddy' })
      assert.deepEqual(snapshot.accounts.map(a => a.id), [SEED.a.id])
    })
  } finally {
    second.dispose()
  }
})

test('模型目录：指定账号优先，否则用第一个已登录账号，未登录回落站点清单', async () => {
  const creds = credentialsFixture()
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(usageStub(), async calls => {
      // 未登录：hook 直接回站点清单（不发请求）。
      const offline = await manager.call('workbuddy.models', { provider: 'workbuddy' })
      assert.ok(offline.models.length >= 3)
      assert.ok(offline.models.every(m => typeof m.id === 'string' && m.id))
      assert.equal(calls.length, 0)
    })
  } finally {
    manager.dispose()
  }
  const seeded = credentialsFixture()
  seed(seeded, [
    { entry: SEED.a, auth: { type: 'oauth', access: 'ACCESS_A', refresh: 'REFRESH_A', expires: Date.now() + 3600_000, uid: 'u-1' } },
    // 乙的凭据损坏：目录仍应取第一个「已登录」的甲。
    { entry: SEED.b, auth: '{broken' },
  ])
  const second = createWorkBuddyManager(context(seeded))
  try {
    await withFetch(call => {
      if (call.path.startsWith('/v3/config')) {
        return env({ models: [{ id: `m-${call.uid}`, name: `模型 ${call.uid}`, credits: 'x0.00', supportsToolCall: false }], agents: [{ name: 'cli', models: [`m-${call.uid}`] }] })
      }
      return usageStub()(call)
    }, async () => {
      const live = await second.call('workbuddy.models', { provider: 'workbuddy' })
      assert.deepEqual(live.models.map(m => m.id), ['m-u-1'])
      assert.equal(live.models[0].free, true)
      assert.equal(live.models[0].supportsToolCall, false, '公开模型字段的显式 false 必须穿过 vendor 和目录投影')
      const explicit = await second.call('workbuddy.models', { provider: 'workbuddy', accountId: SEED.a.id })
      assert.deepEqual(explicit.models.map(m => m.id), ['m-u-1'])
      assert.doesNotMatch(JSON.stringify(live), /ACCESS_A/)
    })
  } finally {
    second.dispose()
  }
})

test('取消：预中止的快照立即拒绝；登录等待中取消后清理登录地址且不留账号', async () => {
  const creds = credentialsFixture()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const manager = createWorkBuddyManager(context(creds), {}, {
    authorize: async () => ({ url: 'https://copilot.tencent.com/login?x=1', method: 'auto', callback: () => gate }),
  })
  try {
    const preAborted = new AbortController()
    preAborted.abort()
    await assert.rejects(manager.call('workbuddy.snapshot', { provider: 'workbuddy' }, preAborted.signal))

    const controller = new AbortController()
    const pending = manager.call('workbuddy.login', { provider: 'workbuddy' }, controller.signal)
    // 等 authorize 完成、登录地址挂上后再取消。
    await new Promise(resolve => setTimeout(resolve, 30))
    const during = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
    assert.equal(during.loginUrl, 'https://copilot.tencent.com/login?x=1')
    controller.abort()
    await assert.rejects(pending)
    const after = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
    assert.equal(after.loginUrl, null, '取消后不得残留登录地址')
    release({ type: 'failed', error: 'test release' })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(creds.values.has(WORKBUDDY_ACCOUNTS_REF), false, '取消的登录不得建账号')
  } finally {
    manager.dispose()
  }
})

test('raceAbort：正常完成和取消都移除监听器，不随分钟采集累积', async () => {
  const controller = new AbortController()
  const manager = createWorkBuddyManager(context(credentialsFixture()))
  try {
    for (let i = 0; i < 20; i++) {
      await manager.call('workbuddy.models', { provider: 'workbuddy' }, controller.signal)
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    }
  } finally {
    manager.dispose()
  }

  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: authJson('ACCESS', 'REFRESH') }])
  let entered, release
  const started = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const cancelled = new AbortController()
  const pendingManager = createWorkBuddyManager(context(creds), {}, {
    plugin: { provider: { models: async () => { entered(); return gate } } },
  })
  try {
    const pending = pendingManager.call('workbuddy.models', { provider: 'workbuddy' }, cancelled.signal)
    await started
    assert.equal(getEventListeners(cancelled.signal, 'abort').length, 1)
    cancelled.abort()
    await assert.rejects(pending)
    assert.equal(getEventListeners(cancelled.signal, 'abort').length, 0)
    release([{ id: 'fixture-model', name: 'Fixture' }])
    await new Promise(resolve => setImmediate(resolve))
  } finally {
    release([{ id: 'fixture-model', name: 'Fixture' }])
    pendingManager.dispose()
  }
})

test('dispose 后所有方法拒绝且不再发请求', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: { type: 'oauth', access: 'ACCESS_A', refresh: 'REFRESH_A', uid: 'u-1' } }])
  const manager = createWorkBuddyManager(context(creds))
  await withFetch(usageStub(), async calls => {
    manager.dispose()
    manager.dispose()
    await assert.rejects(manager.call('workbuddy.snapshot', { provider: 'workbuddy' }), /请求已结束/)
    await assert.rejects(manager.call('workbuddy.checkin', { provider: 'workbuddy', accountId: SEED.a.id }), /请求已结束/)
    assert.equal(calls.length, 0)
  })
})

test('任意输入形状不抛未捕获异常，方法名与 provider 受校验', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: { type: 'oauth', access: 'ACCESS_A', refresh: 'REFRESH_A', uid: 'u-1' } }])
  const manager = createWorkBuddyManager(context(creds))
  try {
    await assert.rejects(manager.call('workbuddy.nope', { provider: 'workbuddy' }), /不支持此操作/)
    await assert.rejects(manager.call('workbuddy.login', { provider: 'other' }), /不支持此渠道/)
    for (const payload of ['a string', 42, null, undefined, ['workbuddy'], { provider: 'x'.repeat(100000) }]) {
      await assert.rejects(manager.call('workbuddy.checkin', payload), /不支持此渠道/)
    }
    // 合法 provider 但带任意嵌套垃圾字段：不抛错，按账号已变化收编。
    await assert.rejects(manager.call('workbuddy.checkin', { provider: 'workbuddy', nested: { deep: { array: [1, { two: 2 }] } } }), /账号已变化/)
    // snapshot 只关心自身，不受 payload 形状影响。
    await withFetch(usageStub(), async calls => {
      const snapshot = await manager.call('workbuddy.snapshot', 'not-an-object')
      const account = snapshot.accounts.find(row => row.id === SEED.a.id)
      assert.ok(account?.windows.some(window => window.name === 'Credits'))
      assert.ok(calls.some(call => call.uid === 'u-1' && call.path.startsWith('/billing/meter/get-user-resource-summary')))
    })
    assert.equal(WORKBUDDY_METHODS.has('workbuddy.snapshot'), true)
  } finally {
    manager.dispose()
  }
})

test('凭据原文永远不出现在任何返回值里（投影白名单兜底）', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: { type: 'oauth', access: 'ACCESS_SECRET_TOKEN', refresh: 'REFRESH_SECRET_TOKEN', uid: 'u-1', accountId: '测试用户' } }])
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(call => {
      if (call.path.startsWith('/billing/meter/get-user-resource-summary')) {
        return env({ IsPaidUser: false, CreditGroups: [], Packages: [], WeirdField: 'ACCESS_SECRET_TOKEN' })
      }
      if (call.path.startsWith('/v2/billing/meter/checkin-activity-status')) return env({ active: false })
      return usageStub()(call)
    }, async () => {
      const snapshot = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      const models = await manager.call('workbuddy.models', { provider: 'workbuddy', accountId: SEED.a.id })
      const checked = await manager.call('workbuddy.checkin', { provider: 'workbuddy', accountId: SEED.a.id })
      const payload = JSON.stringify([snapshot, models, checked])
      assert.doesNotMatch(payload, /ACCESS_SECRET_TOKEN|REFRESH_SECRET_TOKEN/)
      // 账号展示名与 uid 属契约内的账号标识，允许出现在快照里。
      assert.equal(snapshot.accounts[0].name, '账号甲')
      assert.equal(snapshot.accounts[0].uid, 'u-1')
      assert.ok(_internal.configModels)
    })
  } finally {
    manager.dispose()
  }
})

test('WorkBuddy 签到收到上游 5xx 后只提交一次', async () => {
  const creds = credentialsFixture()
  seed(creds, [
    { entry: SEED.a, auth: { type: 'oauth', access: 'ACCESS_A', refresh: 'REFRESH_A', expires: Date.now() + 3600_000, uid: 'u-1', accountId: '账号甲' } },
  ])
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(call => {
      if (call.path.startsWith('/v2/billing/meter/checkin-activity-status')) return env({ active: true, today_checked_in: false })
      if (call.path.startsWith('/v2/billing/meter/daily-checkin')) return new Response('{}', { status: 503 })
      return usageStub()(call)
    }, async calls => {
      const result = await manager.call('workbuddy.checkin', { provider: 'workbuddy', accountId: SEED.a.id })
      assert.equal(result.outcome, 'failed')
      assert.equal(calls.filter(call => call.path.startsWith('/v2/billing/meter/daily-checkin')).length, 1)
    })
  } finally { manager.dispose() }
})

test('账号开关：停用写入索引并反映到快照，凭据保留', async () => {
  const creds = credentialsFixture()
  const id = 'workbuddy-aaaaaaaa', ref = `${WORKBUDDY_ACCOUNT_REF_PREFIX}AAAAAA`
  creds.values.set(WORKBUDDY_ACCOUNTS_REF, JSON.stringify([{ id, credentialRef: ref, name: '主号', uid: 'u-1', createdAt: 1 }]))
  creds.values.set(ref, JSON.stringify({ type: 'oauth', access: 'a1', accountId: 'u-1' }))
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(usageStub(), async () => {
      await manager.call('workbuddy.setAccountEnabled', { provider: 'workbuddy', accountId: id, enabled: false })
      assert.equal(indexOf(creds)[0].enabled, false, '停用必须写进索引')
      assert.ok(creds.values.has(ref), '停用不得删除凭据（重新启用即恢复）')
      const snapshot = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      assert.equal(snapshot.accounts.find(row => row.id === id).enabled, false)
      const enabled = await manager.call('workbuddy.setAccountEnabled', { provider: 'workbuddy', accountId: id, enabled: true })
      assert.deepEqual(enabled, { id, enabled: true }, '索引省略 enabled 字段时仍须返回启用')
      assert.equal(indexOf(creds)[0].enabled, undefined, '启用时不写字段（缺省即启用）')
      await assert.rejects(
        manager.call('workbuddy.setAccountEnabled', { provider: 'workbuddy', accountId: id, enabled: 'yes' }),
        /账号开关无效/,
      )
    })
  } finally { manager.dispose() }
})

test('推理免费档 429：自动切到下一个启用账号，跳过已停用账号', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-failover-'))
  const creds = credentialsFixture()
  const [a, b, c] = [['aaaaaaaa', 'AAAAAA'], ['bbbbbbbb', 'BBBBBB'], ['cccccccc', 'CCCCCC']].map(([hex, ref6]) => ({
    id: `workbuddy-${hex}`, credentialRef: `${WORKBUDDY_ACCOUNT_REF_PREFIX}${ref6}`, uid: `u-${hex}`,
  }))
  creds.values.set(WORKBUDDY_ACCOUNTS_REF, JSON.stringify([
    { ...a, name: '主号', createdAt: 1 },
    { ...b, name: '停用号', createdAt: 2, enabled: false },
    { ...c, name: '备号', createdAt: 3 },
  ]))
  for (const row of [a, b, c]) {
    creds.values.set(row.credentialRef, JSON.stringify({ type: 'oauth', access: `token-${row.uid}`, accountId: row.uid }))
  }
  const hits = []
  let lastBuild
  const provider = 'workbuddy'
  const catalog = [
    { id: 'glm-5.3', name: 'GLM 5.3', enabled: true, free: true, freeTier: true, api: { npm: '@ai-sdk/openai-compatible' }, limit: { context: 128_000, output: 64_000 } },
  ]
  // 动态构造未来 1 小时的 UTC+8 重置时刻，避免硬编码墙钟时间戳过期。
  const resetAtMs = Math.floor((Date.now() + 3_600_000) / 1000) * 1000
  const resetAtCst = new Date(resetAtMs + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ')
  const ctx = context(creds, { llm: { registerAdapter() { return () => {} } } })
  const deps = {
    plugin: {
      provider: { models: async () => catalog },
      auth: {
        // usage hook：额度为空即可，本用例只验证 429 记账追加的那条窗口。
        async usage(getAuth) {
          const auth = await getAuth()
          return { accountId: auth.accountId, windows: [], signIn: 'kept' }
        },
        async loader(getAuth) {
          const auth = await getAuth()
          return {
            fetch: async (input, init) => {
              // 只记推理调用：负载探针（`POST /v2/chat/busy`）走同一 transport，
              // 但它不是推理，不该混进换号顺序的断言里。
              const url = new URL(input instanceof Request ? input.url : String(input))
              if (url.pathname !== '/v2/chat/completions') return new Response('{"data":[]}', { status: 200 })
              hits.push(auth.accountId)
              // 主号额度耗尽：上游回 429；备号正常。
              return auth.accountId === a.uid
                // 上游真实文案：429 会在文案里给出重置时刻（浏览器面板靠它显示「已满」）。
                ? new Response(`429 usage exceeds frequency limit, but don't worry, your usage will reset at ${resetAtCst} UTC+8, alternatively, you can switch to the other models to continue using it.`, { status: 429 })
                : new Response('{"ok":true}', { status: 200 })
            },
          }
        },
      },
    },
    loadLlmAdapter: async () => ({
      createWorkBuddyAdapter(options) {
        lastBuild = options
        return { adapter: { listModels: () => options.catalog }, providerIds: [provider] }
      },
    }),
  }
  const config = { stateFile: join(dir, 'state.json'), modelSettingsFile: join(dir, 'preferences.json'), catalogFile: join(dir, 'catalog.json') }
  const manager = createWorkBuddyManager(ctx, config, deps)
  try {
    await manager.call('workbuddy.setEnabled', { provider, enabled: true })
    await manager.call('workbuddy.models', { provider })
    const fetch = await lastBuild.getFetch('glm-5.3')
    const response = await fetch('https://copilot.tencent.com/v2/chat/completions', { method: 'POST', body: '{"messages":[]}' })
    assert.equal(response.status, 200, '主号 429 后应拿到备号的正常响应')
    assert.deepEqual(hits, [a.uid, c.uid], '先试主号，再跳过停用账号直接用备号')
    // 429 的「重置时刻」必须记下来（换号成功会吞掉 429，所以记账发生在换号之前）。
    const limits = JSON.parse((await import('node:fs')).readFileSync(join(dir, 'workbuddy-limits.json'), 'utf8'))
    assert.equal(limits[a.id].models['glm-5.3'].until, resetAtMs, '应按上游文案记下重置时刻')
    assert.equal(limits[a.id].models['glm-5.3'].kind, 'free-tier')
    assert.equal(limits[c.id], undefined, '成功的账号不记账')
    // 快照要如实多出一条「已满」窗口：credits 窗口无法回答「这个号还能不能继续用」。
    const snapshot = await manager.call('workbuddy.snapshot', { provider })
    const limitedRow = snapshot.accounts.find(row => row.id === a.id)
    assert.equal(limitedRow.freeTierExhausted, true)
    const limitedWindow = limitedRow.windows.find(window => window.name === '免费额度（token 窗口）')
    assert.ok(limitedWindow, '撞过 429 的账号应显示该窗口')
    assert.equal(limitedWindow.balance, 0)
    assert.equal(limitedWindow.estimate, true, '这是基于被拒信号的估算，不是精确 token 统计')
    assert.equal(limitedWindow.resetsAt, new Date(resetAtMs).toISOString())
  } finally {
    manager.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('推理 14018 额度耗尽（非 429）：同样切到下一个启用账号', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-exhausted-'))
  const creds = credentialsFixture()
  const [a, b] = [['aaaaaaaa', 'AAAAAA'], ['bbbbbbbb', 'BBBBBB']].map(([hex, ref6]) => ({
    id: `workbuddy-${hex}`, credentialRef: `${WORKBUDDY_ACCOUNT_REF_PREFIX}${ref6}`, uid: `u-${hex}`,
  }))
  creds.values.set(WORKBUDDY_ACCOUNTS_REF, JSON.stringify([
    { ...a, name: '主号', createdAt: 1 }, { ...b, name: '备号', createdAt: 2 },
  ]))
  for (const row of [a, b]) {
    creds.values.set(row.credentialRef, JSON.stringify({ type: 'oauth', access: `token-${row.uid}`, accountId: row.uid }))
  }
  const hits = []
  let lastBuild
  const provider = 'workbuddy'
  const catalog = [
    { id: 'glm-5.3', name: 'GLM 5.3', enabled: true, api: { npm: '@ai-sdk/openai-compatible' }, limit: { context: 128_000, output: 64_000 } },
  ]
  const ctx = context(creds, { llm: { registerAdapter() { return () => {} } } })
  const deps = {
    plugin: {
      provider: { models: async () => catalog },
      auth: {
        async usage(getAuth) { const auth = await getAuth(); return { accountId: auth.accountId, windows: [], signIn: 'kept' } },
        async loader(getAuth) {
          const auth = await getAuth()
          return {
            fetch: async (input) => {
              const url = new URL(input instanceof Request ? input.url : String(input))
              if (url.pathname !== '/v2/chat/completions') return new Response('{"data":[]}', { status: 200 })
              hits.push(auth.accountId)
              // 主号积分耗尽：上游回 400 + code 14018（不是 429）；备号正常。
              return auth.accountId === a.uid
                ? new Response('{"code":14018,"msg":"Credits exhausted, please purchase a package"}', { status: 400 })
                : new Response('{"ok":true}', { status: 200 })
            },
          }
        },
      },
    },
    loadLlmAdapter: async () => ({
      createWorkBuddyAdapter(options) {
        lastBuild = options
        return { adapter: { listModels: () => options.catalog }, providerIds: [provider] }
      },
    }),
  }
  const config = { stateFile: join(dir, 'state.json'), modelSettingsFile: join(dir, 'preferences.json'), catalogFile: join(dir, 'catalog.json') }
  const manager = createWorkBuddyManager(ctx, config, deps)
  try {
    await manager.call('workbuddy.setEnabled', { provider, enabled: true })
    await manager.call('workbuddy.models', { provider })
    const fetch = await lastBuild.getFetch()
    const response = await fetch('https://copilot.tencent.com/v2/chat/completions', { method: 'POST', body: '{"messages":[]}' })
    assert.equal(response.status, 200, '主号 14018 后应拿到备号的正常响应')
    assert.deepEqual(hits, [a.uid, b.uid])
    const exhaustedRow = (await manager.call('workbuddy.snapshot', { provider })).accounts.find(row => row.id === a.id)
    assert.equal(exhaustedRow.cooldownKind, 'quota')
    assert.equal(exhaustedRow.freeTierExhausted, undefined)
    // 其它 400（如 140185，整码匹配不命中）不得换号：原样返回。
    hits.length = 0
    deps.plugin.auth.loader = async getAuth => {
      const auth = await getAuth()
      return { fetch: async () => { hits.push(auth.accountId); return new Response('{"code":140185,"msg":"other"}', { status: 400 }) } }
    }
    const other = await fetch('https://copilot.tencent.com/v2/chat/completions', { method: 'POST', body: '{"messages":[]}' })
    assert.equal(other.status, 400)
    assert.deepEqual(hits, [a.uid], '非额度错误不换号')
  } finally {
    manager.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

// ── 推理选号：出站前按余额/限流重排（低余额换号） ──────────────────────────

// 三个已启用账号 + 只记推理调用的 transport；`respond` 决定每个账号的应答。
async function inferenceFixture(respond, extraDeps = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wb-order-'))
  const creds = credentialsFixture()
  const accounts = [['aaaaaaaa', 'AAAAAA', '主号'], ['bbbbbbbb', 'BBBBBB', '备号'], ['cccccccc', 'CCCCCC', '末号']]
    .map(([hex, ref6, name], i) => ({ id: `workbuddy-${hex}`, credentialRef: `${WORKBUDDY_ACCOUNT_REF_PREFIX}${ref6}`, uid: `u-${hex}`, name, createdAt: i + 1 }))
  creds.values.set(WORKBUDDY_ACCOUNTS_REF, JSON.stringify(accounts))
  for (const row of accounts) {
    creds.values.set(row.credentialRef, JSON.stringify({ type: 'oauth', access: `token-${row.uid}`, accountId: row.uid }))
  }
  const hits = []
  let lastBuild
  const provider = 'workbuddy'
  const catalog = [
    { id: 'hy4std', name: 'HY4 Std', enabled: true, free: false, freeTier: false, rate: 0.03, api: { npm: '@ai-sdk/openai-compatible' }, limit: { context: 128_000, output: 64_000 } },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', enabled: true, free: true, freeTier: true, rate: 0, api: { npm: '@ai-sdk/openai-compatible' }, limit: { context: 128_000, output: 64_000 } },
  ]
  const deps = {
    plugin: {
      // 上游 hook 返回 `{ id: 条目 }` 映射（不是数组）；条目里的价格事实原样保留。
      provider: { models: async () => Object.fromEntries(catalog.map(({ id, ...rest }) => [id, rest])) },
      auth: {
        async usage(getAuth) { const auth = await getAuth(); return { accountId: auth.accountId, windows: [], signIn: 'kept' } },
        async loader(getAuth) {
          const auth = await getAuth()
          return {
            fetch: async (input, init) => {
              const url = new URL(input instanceof Request ? input.url : String(input))
              // 负载探针（`POST /v2/chat/busy`）不是推理，不进换号顺序的断言。
              if (url.pathname !== '/v2/chat/completions') return new Response('{"data":[]}', { status: 200 })
              hits.push(auth.accountId)
              return respond(auth.accountId, JSON.parse(String(init?.body ?? '{}')).model ?? '')
            },
          }
        },
      },
    },
    loadLlmAdapter: async () => ({
      createWorkBuddyAdapter(options) {
        lastBuild = options
        return { adapter: { listModels: () => options.catalog }, providerIds: [provider] }
      },
    }),
    ...extraDeps,
  }
  const config = { stateFile: join(dir, 'state.json'), modelSettingsFile: join(dir, 'preferences.json'), catalogFile: join(dir, 'catalog.json') }
  const manager = createWorkBuddyManager(context(creds, { llm: { registerAdapter() { return () => {} } } }), config, deps)
  await manager.call('workbuddy.setEnabled', { provider, enabled: true })
  await manager.call('workbuddy.models', { provider })
  const limits = async () => JSON.parse((await import('node:fs')).readFileSync(join(dir, 'workbuddy-limits.json'), 'utf8'))
  const send = async (modelId) => {
    const fetch = await lastBuild.getFetch(modelId)
    return fetch('https://copilot.tencent.com/v2/chat/completions', { method: 'POST', body: JSON.stringify({ model: modelId, messages: [] }) })
  }
  return { dir, accounts, hits, manager, catalog, limits, send, deps, getFetch: id => lastBuild.getFetch(id), stop: async () => { manager.dispose(); await rm(dir, { recursive: true, force: true }) } }
}

test('WorkBuddy 不克隆重放 Request 自带的一次性流，保留限流响应', async () => {
  const f = await inferenceFixture(() => new Response('limited', { status: 429 }))
  try {
    const send = await f.getFetch('hy4std')
    const result = await send(new Request('https://copilot.tencent.com/v2/chat/completions', { method: 'POST', body: '{}' }))
    assert.equal(await result.text(), 'limited')
    assert.deepEqual(f.hits, [f.accounts[0].uid])
  } finally { await f.stop() }
})

test('WorkBuddy 签到预检异常记 failed，只有 daily-checkin 出站后无响应才 pending', async () => {
  for (const submitted of [false, true]) {
    const creds = credentialsFixture()
    seed(creds, [{ entry: SEED.a, auth: authJson('fixture', 'refresh') }])
    const manager = createWorkBuddyManager(context(creds), {}, { plugin: { auth: {
      async checkin(_getAuth, { onSubmit }) {
        if (submitted) onSubmit()
        throw new TypeError('fixture status/network failure')
      },
    } } })
    try {
      const result = await manager.call('workbuddy.checkin', { provider: 'workbuddy', accountId: SEED.a.id })
      assert.equal(result.outcome, submitted ? 'pending' : 'failed')
      assert.equal(result.unsubmitted, submitted ? undefined : true)
    } finally { manager.dispose() }
  }
})

test('WorkBuddy 公开签到状态保留 pending，不降级 failed', async () => {
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: authJson('fixture', 'refresh') }])
  const manager = createWorkBuddyManager(context(creds), {}, { plugin: { auth: {
    async checkin() { return { outcome: 'pending' } },
  } } })
  try {
    const result = await manager.verifyCheckin(SEED.a.id)
    assert.equal(result.kind, 'pending')
  } finally { manager.dispose() }
})

test('WorkBuddy 429/401/5xx 只记冷却；渠道级 403 不换号，11140 长期限制', async t => {
  for (const sample of [
    { name: '付费模型 429', status: 429, body: '429 rate limit', kind: 'rate-limit' },
    { name: '401', status: 401, body: 'unauthorized', kind: 'auth' },
    { name: '5xx', status: 503, body: 'unavailable', kind: 'server' },
    { name: '11140', status: 403, body: '{"code":11140,"msg":"account has been restricted due to unusual activity"}', kind: 'restricted' },
  ]) await t.test(sample.name, async () => {
    const f = await inferenceFixture(uid => uid === f.accounts[0].uid
      ? new Response(sample.body, { status: sample.status }) : new Response('{"ok":true}', { status: 200 }))
    try {
      assert.equal((await f.send('hy4std')).status, 200)
      const snapshot = await f.manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      const row = publicResult('workbuddy.snapshot', snapshot).accounts.find(account => account.id === f.accounts[0].id)
      assert.equal(row.freeTierExhausted, undefined)
      assert.equal(row.cooldownKind, sample.kind)
      assert.equal(row.windows.some(window => window.name === '免费额度（token 窗口）'), false)
      if (sample.kind === 'restricted') {
        assert.equal(row.restricted, true)
        assert.equal(row.reloginRequired, true)
        assert.ok(row.cooldownUntil > Date.now() + 23 * 60 * 60_000)
      }
      f.hits.length = 0
      await f.send('deepseek-v4.1-flash')
      if (sample.kind === 'rate-limit') assert.equal(f.hits[0], f.accounts[0].uid, '模型级 429 不避让其它模型')
      else assert.equal(f.hits.includes(f.accounts[0].uid), false, '账号级冷却避让所有模型')
    } finally { await f.stop() }
  })

  const refused = await inferenceFixture(() => new Response('Illegal API invocation from an unapproved channel', { status: 403 }))
  try {
    assert.equal((await refused.send('hy4std')).status, 403)
    assert.deepEqual(refused.hits, [refused.accounts[0].uid], '渠道级拒绝不能靠换号重试')
  } finally { await refused.stop() }
})

test('WorkBuddy 同名模型把裸名给所有变体的公共前缀，不按首次出现', async () => {
  await withFetch(() => env({
    agents: [{ name: 'cli', models: ['deepseek-v4.1-flash-sg', 'deepseek-v4.1-flash'] }],
    models: [
      { id: 'deepseek-v4.1-flash-sg', name: 'Deepseek-V4.1-Flash' },
      { id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash' },
    ],
  }), async () => {
    const rows = await _internal.liveModels(_internal.SITES.workbuddy, { access: 'fixture', uid: 'u-1' })
    assert.equal(rows.find(row => row.id === 'deepseek-v4.1-flash').name, 'Deepseek-V4.1-Flash')
    assert.equal(rows.find(row => row.id === 'deepseek-v4.1-flash-sg').name, 'Deepseek-V4.1-Flash (SG)')
  })
})

test('WorkBuddy refresh 缺 expiry 时取新 JWT exp，解析不到则清除旧值', () => {
  const jwt = claims => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`
  const exp = Math.floor(Date.now() / 1000) + 3600
  assert.equal(_internal.merge({ refreshExpiresAt: 1 }, { accessToken: 'a', refreshToken: jwt({ exp }) }).refreshExpiresAt, exp * 1000)
  assert.equal(Object.hasOwn(_internal.merge({ refreshExpiresAt: 1 }, { accessToken: 'a', refreshToken: 'not-a-jwt' }), 'refreshExpiresAt'), false)
})

test('WorkBuddy 被拒 refresh token 只花费一次，后续直接要求重新登录', async () => {
  const plugin = await WorkBuddyAuthPlugin({ client: {} })
  const auth = { type: 'oauth', access: 'fixture', refresh: 'rejected-refresh', expires: Date.now() - 1000, uid: 'u-1' }
  await withFetch(() => new Response(JSON.stringify({ code: 12153, msg: 'refresh token revoked' }), { status: 401 }), async calls => {
    await assert.rejects(plugin.auth.refresh(auth), { signIn: 'expired' })
    await assert.rejects(plugin.auth.refresh(auth), { signIn: 'expired' })
    assert.equal(calls.filter(call => call.path.endsWith('/v2/plugin/auth/token/refresh')).length, 1)
  })
})

test('WorkBuddy 11166 下线模型只缓存内存并返回 model_not_found', async () => {
  const f = await inferenceFixture(() => new Response('{"code":11166,"msg":"model [hy4std] is offline since 2026-12-01 (replacement: next-model)"}', { status: 400 }))
  try {
    const response = await f.send('hy4std')
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'model_not_found')
    assert.deepEqual(f.hits, [f.accounts[0].uid], '模型下线不是账号故障，不换号')
    const disk = await readFile(join(f.dir, 'catalog.json'), 'utf8')
    assert.match(disk, /hy4std/, '上游目录缓存仍可保留原行')
    assert.doesNotMatch(disk, /offlineModels|11166/, '下线状态不落盘')
    const listed = await f.manager.call('workbuddy.models', { provider: 'workbuddy' })
    assert.equal(listed.models.some(model => model.id === 'hy4std'), false)
    assert.equal(listed.models.some(model => model.id === 'deepseek-v4.1-flash'), true)
    const refreshedDisk = await readFile(join(f.dir, 'catalog.json'), 'utf8')
    assert.match(refreshedDisk, /hy4std/)
    assert.doesNotMatch(refreshedDisk, /offlineModels|11166/)
  } finally { await f.stop() }
})

test('推理选号：出站前把已筛候选交给排序方重排，并传入真实模型与 balanceForModel', async () => {
  const calls = []
  const fixture = await inferenceFixture(() => new Response('{"ok":true}', { status: 200 }), {
    quotaAccountOrder(provider, ids, ctx) {
      calls.push({ provider, ids: [...ids], modelId: ctx.modelId, model: ctx.model, balanceForModel: ctx.balanceForModel })
      // 排序方故意返回：未知 id、重复 id、漏掉的 id —— 宿主必须只取候选内的排列。
      return ['workbuddy-zzzzzzzz', fixture.accounts[2].id, fixture.accounts[0].id, fixture.accounts[2].id]
    },
  })
  try {
    const { balanceForModel } = await import('../lib/workbuddy-balance.js')
    const response = await fixture.send('hy4std')
    assert.equal(response.status, 200)
    assert.equal(calls.length, 1, '排序在出站前调用一次')
    assert.equal(calls[0].provider, 'workbuddy')
    assert.deepEqual(calls[0].ids, fixture.accounts.map(row => row.id), '只收到已筛候选（首选账号置前）')
    assert.equal(calls[0].modelId, 'hy4std', '传入的是本次出站的真实模型')
    assert.equal(calls[0].model?.id, 'hy4std')
    assert.equal(calls[0].model?.rate, 0.03, '传的是目录行（含价格事实），不是裸 id')
    assert.equal(calls[0].balanceForModel, balanceForModel)
    // 实际出站顺序按排序结果（末号 → 主号），未知 id 被忽略，漏掉的备号仍在末尾。
    assert.deepEqual(fixture.hits, [fixture.accounts[2].uid])
    // 免费模型的请求同样带上该模型自己的目录行。
    await fixture.send('deepseek-v4.1-flash')
    assert.equal(calls[1].modelId, 'deepseek-v4.1-flash')
    assert.equal(calls[1].model?.freeTier, true)
  } finally { await fixture.stop() }
})

test('实际积分预选：收费模型首发备号；免费模型和关闭开关直接沿用主号', async () => {
  const { createBalanceRouting } = await import('../lib/low-balance.js')
  let enabled = true
  const at = Date.now(), snapshot = { at, value: { accounts: [] } }
  const { quotaAccountOrder } = createBalanceRouting({ read: key => key === 'workbuddy/workbuddy.snapshot' ? snapshot : null, enabled: () => enabled })
  const f = await inferenceFixture(() => new Response('ok'), { quotaAccountOrder })
  try {
    snapshot.value.accounts = f.accounts.map(({ id }, i) => ({ id, signedIn: true, updatedAt: at,
      windows: [{ name: 'Credits', unit: 'credits', amount: i === 1 ? 10 : 90, limit: 100 }] }))
    await f.send('hy4std')
    await f.send('deepseek-v4.1-flash')
    enabled = false
    await f.send('hy4std')
    assert.deepEqual(f.hits, [f.accounts[1].uid, f.accounts[0].uid, f.accounts[0].uid])
  } finally { await f.stop() }
})

test('同模型撞过 429 的账号排后；其它模型不受影响（不猜跨模型）', async () => {
  const resetAtMs = Math.floor((Date.now() + 3_600_000) / 1000) * 1000
  const resetAtCst = new Date(resetAtMs + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ')
  const [a, b, c] = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'].map(hex => `u-${hex}`)
  const fixture = await inferenceFixture((uid, model) => uid === a && model === 'hy4std'
    // 中国站的真实文案：中文重置时刻 + 「也可以切换其他模型继续使用」。
    ? new Response(`429 WorkBuddy: 您的使用量已超出频率限制，将在 ${resetAtCst} UTC+8 重置，您也可以切换其他模型继续使用。`, { status: 429 })
    : new Response('{"ok":true}', { status: 200 }))
  try {
    const first = await fixture.send('hy4std')
    assert.equal(first.status, 200)
    assert.deepEqual(fixture.hits, [a, b], '首次请求：主号 429 后换备号')
    assert.deepEqual(await fixture.limits(), { 'workbuddy-aaaaaaaa': { models: { 'hy4std': { until: resetAtMs, kind: 'rate-limit', reason: '请求限流', resetKnown: true } } } }, '按 (账号, 模型, 原因) 记账')

    // 同模型再次请求：主号排后，直接用备号，不再先撞一次墙。
    fixture.hits.length = 0
    assert.equal((await fixture.send('hy4std')).status, 200)
    assert.deepEqual(fixture.hits, [b])

    // 其它模型不受影响：主号仍然排第一，并且这次成功也不解除同模型的记账。
    fixture.hits.length = 0
    assert.equal((await fixture.send('deepseek-v4.1-flash')).status, 200)
    assert.deepEqual(fixture.hits, [a], '不同模型不得被同一记账避让')
    assert.deepEqual(await fixture.limits(), { 'workbuddy-aaaaaaaa': { models: { 'hy4std': { until: resetAtMs, kind: 'rate-limit', reason: '请求限流', resetKnown: true } } } })

    // 付费模型 429 只显示通用冷却，不冒充免费 token 窗口。
    const snapshot = await fixture.manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
    const row = snapshot.accounts.find(row => row.id === 'workbuddy-aaaaaaaa')
    assert.equal(row.cooldownKind, 'rate-limit')
    assert.equal(row.freeTierExhausted, undefined)
    assert.equal(row.windows.some(window => window.name === '免费额度（token 窗口）'), false)
    // 全部账号都撞墙时仍按顺序试完（排序不新增重发）。
    fixture.hits.length = 0
    fixture.deps.plugin.auth.loader = async getAuth => {
      const auth = await getAuth()
      return { fetch: async () => { fixture.hits.push(auth.accountId); return new Response('429', { status: 429 }) } }
    }
    const all = await fixture.send('hy4std')
    assert.equal(all.status, 429)
    assert.deepEqual(fixture.hits, [b, c, a], '冷却账号排最后，仍在候选内')
  } finally { await fixture.stop() }
})

test('凭据缺失的账号不挡住可用原号；全部候选都不可用才抛错', async () => {
  const fixture = await inferenceFixture(() => new Response('{"ok":true}', { status: 200 }))
  try {
    const [a, b] = fixture.accounts
    fixture.deps.plugin.auth.loader = async getAuth => {
      const auth = await getAuth()
      // 主号凭据失效：上游 loader 给不出 transport（宿主抛「请重新登录」）。
      if (auth.accountId === a.uid) return {}
      return { fetch: async () => { fixture.hits.push(auth.accountId); return new Response('{"ok":true}', { status: 200 }) } }
    }
    const response = await fixture.send('hy4std')
    assert.equal(response.status, 200, '坏号不得让整个请求失败')
    assert.deepEqual(fixture.hits, [b.uid], '跳过凭据缺失的主号，直接用备号')

    // 全部候选都不可用：抛第一个账号级错误（与单账号时的行为一致）。
    fixture.deps.plugin.auth.loader = async () => ({})
    await assert.rejects(fixture.send('hy4std'), /请重新登录 WorkBuddy/)
    // 网络错误在未收到响应且可重放时换号重试；全部账号都网络失败才抛出错误。
    fixture.deps.plugin.auth.loader = async getAuth => {
      const auth = await getAuth()
      return { fetch: async () => {
        fixture.hits.push(auth.accountId)
        if (auth.accountId === a.uid) throw new TypeError('fetch failed')
        return new Response('{"ok":true}', { status: 200 })
      } }
    }
    fixture.hits.length = 0
    const recovered = await fixture.send('hy4std')
    assert.equal(recovered.status, 200, '网络错误后应换到备号')
    assert.deepEqual(fixture.hits, [a.uid, b.uid])
    fixture.deps.plugin.auth.loader = async getAuth => {
      const auth = await getAuth()
      return { fetch: async () => { fixture.hits.push(auth.accountId); throw new TypeError('fetch failed') } }
    }
    fixture.hits.length = 0
    await assert.rejects(fixture.send('hy4std'), /fetch failed/)
    assert.equal(fixture.hits.length, 3, '全部账号网络失败后才抛出')
  } finally { await fixture.stop() }
})

test('WorkBuddy 重登快照乐观补丁按 id upsert，不追加双行或覆盖停用/备注', async () => {
  const { updateSettingsSnapshots } = await import('../lib/settings-providers.js')
  let current = { accounts: [{ id: 'workbuddy-aaaaaaaa', name: '自定义备注', uid: 'u-1', enabled: false, signedIn: false, windows: [{ name: '旧窗口' }] }] }
  const snapshots = { changed(_key, patch) {
    if (typeof patch === 'function') current = patch(current)
    return Promise.resolve(true)
  } }
  await updateSettingsSnapshots(snapshots, 'workbuddy.login', { provider: 'workbuddy' }, {
    id: 'workbuddy-aaaaaaaa', signedIn: true, accountId: '上游显示名', uid: 'u-1',
  })
  assert.equal(current.accounts.length, 1)
  assert.equal(current.accounts[0].name, '自定义备注')
  assert.equal(current.accounts[0].enabled, false)
  assert.equal(current.accounts[0].signedIn, true)
  assert.deepEqual(current.accounts[0].windows, [{ name: '旧窗口' }])
})

test('账号设置：改名与参与选号开关一次写入，写后必须让 workbuddy.snapshot 失效', async () => {
  const creds = credentialsFixture()
  const id = 'workbuddy-bbbbbbbb', ref = `${WORKBUDDY_ACCOUNT_REF_PREFIX}BBBBBB`
  creds.values.set(WORKBUDDY_ACCOUNTS_REF, JSON.stringify([{ id, credentialRef: ref, name: '旧名', uid: 'u-2', createdAt: 1 }]))
  creds.values.set(ref, JSON.stringify({ type: 'oauth', access: 'b1', accountId: 'u-2' }))
  const manager = createWorkBuddyManager(context(creds))
  try {
    await withFetch(usageStub(), async () => {
      const saved = await manager.call('workbuddy.updateAccount', { provider: 'workbuddy', accountId: id, patch: { nickname: '新名', enabled: false } })
      assert.equal(saved.name, '新名')
      assert.equal(saved.enabled, false)
      assert.equal(indexOf(creds)[0].name, '新名', '备注必须落进索引')
      assert.equal(indexOf(creds)[0].enabled, false, '开关必须落进索引')
      assert.ok(creds.values.has(ref), '改名与停用都不得删除凭据')
      const snapshot = await manager.call('workbuddy.snapshot', { provider: 'workbuddy' })
      assert.equal(snapshot.accounts.find(row => row.id === id).name, '新名')
      await assert.rejects(manager.call('workbuddy.updateAccount', { provider: 'workbuddy', accountId: id, patch: { nickname: '  ' } }), /账号名称无效/)
      await assert.rejects(manager.call('workbuddy.updateAccount', { provider: 'workbuddy', accountId: id, patch: { enabled: 'yes' } }), /账号开关无效/)
    })
  } finally { manager.dispose() }

  // 写后失效：少了这条，客户端写后重读会拿到宿主旧快照（表现是开关回弹）。
  const { updateSettingsSnapshots } = await import('../lib/settings-providers.js')
  const changed = []
  const snapshots = { changed: (key, patch) => { changed.push({ key, patch }); return Promise.resolve(true) } }
  for (const method of ['workbuddy.setAccountEnabled', 'workbuddy.updateAccount']) {
    changed.length = 0
    await updateSettingsSnapshots(snapshots, method, { provider: 'workbuddy', accountId: id }, { id, enabled: false, name: '新名' })
    assert.deepEqual(changed.map(entry => entry.key), ['workbuddy/workbuddy.snapshot'], `${method} 必须让 workbuddy.snapshot 失效`)
    const next = changed[0].patch({ accounts: [{ id, name: '旧名', enabled: true }] })
    assert.equal(next.accounts[0].enabled, false, '乐观补丁要立刻反映开关')
    assert.equal(next.accounts[0].name, '新名', '乐观补丁要立刻反映备注')
  }
})

test('WorkBuddy：目录明确不支持工具时，在适配器消费输入前拒绝；支持或未声明则保留工具历史', async t => {
  const peers = new URL('./rate-badge-peers.mjs', import.meta.url).href
  const external = new Set(['@earendil-works/pi-ai', '@earendil-works/pi-ai/api/openai-completions.lazy',
    '@earendil-works/pi-ai/api/anthropic-messages.lazy', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-llm-pi-ai'])
  const hooks = registerHooks({ resolve: (id, ctx, next) => external.has(id) ? { url: peers, shortCircuit: true } : next(id, ctx) })
  let createWorkBuddyAdapter
  try { ({ createWorkBuddyAdapter } = await import('../lib/workbuddy-llm.js')) } finally { hooks.deregister() }
  const { PiAiAdapter } = await import(peers)
  let started = 0, upstreamFailure
  t.mock.method(PiAiAdapter.prototype, 'stream', async function* (options) {
    started++
    if (upstreamFailure) throw upstreamFailure
    yield { options }
  })
  const provider = 'workbuddy', site = _internal.SITES.workbuddy
  // 按公开契约构造四种声明，不以某个实测账号/型号的能力为前提。
  const records = [true, false, undefined, 'false'].map((flag, i) => ({ id: `fixture-${i}`, name: 'Fixture', supportsToolCall: flag }))
  const catalog = records.map(({ id, name, supportsToolCall }) => {
    const { capabilities } = _internal.modelOf(site, { id: provider }, { id, name, supportsToolCall })
    if (typeof supportsToolCall === 'boolean') assert.equal(capabilities.toolcall, supportsToolCall)
    else assert.equal(Object.hasOwn(capabilities, 'toolcall'), false, '缺省或无效的字段不是工具能力证据')
    return { id, name, enabled: true, supportsToolCall: capabilities.toolcall }
  })
  const { adapter } = createWorkBuddyAdapter({ catalog, providerId: provider, endpoint: 'https://example.invalid' })
  const schema = { name: 'lookup', description: '查找', parameters: { type: 'object' } }
  const messages = [{ role: 'user', content: [{ type: 'text', text: '继续' }] }]
  const requests = [
    { messages, tools: [schema] },
    { messages: [{ role: 'assistant', content: [{ type: 'tool-call', id: 'one', name: 'lookup', arguments: '{}' }] }] },
    { messages: [{ role: 'tool', content: [{ type: 'text', text: '结果' }], toolCallId: 'one' }] },
    { messages: [{ role: 'developer', content: [{ type: 'tool-addition', toolName: 'lookup' }] }] },
    { messages: [{ role: 'developer', content: [{ type: 'tool-removal', toolName: 'lookup' }] }] },
    { messages, toolHistory: { tools: [schema], updates: [] } },
    { messages, toolHistory: { tools: [], updates: [{ messageId: 'two', additions: [schema] }] } },
    { messages, toolHistory: { tools: [], updates: [{ messageId: 'removed', additions: [] }] } },
  ]
  for (const model of catalog.map(r => r.id)) {
    const prepared = await adapter.prepareCall(provider, model)
    for (const route of [adapter, prepared]) {
      for (const patch of [...requests, { messages, tools: [] }]) {
        const options = { provider, model, ...patch }, previous = started
        const result = Array.fromAsync(route.stream(options))
        if (model === 'fixture-1' && requests.includes(patch)) {
          await assert.rejects(result, error => error.code === 'UNSUPPORTED_CONTENT'
            && error.failure?.code === error.code && error.failure.message === error.message)
          assert.equal(started, previous, '不得尝试发送、删工具重试或改用其他模型')
        } else {
          assert.deepEqual((await result)[0].options, options)
          assert.equal(started, previous + 1)
        }
      }
    }
  }
  // 模型允许本次输入时，流中的宿主错误不能被重建，尤其不能丢掉图片卸载提示。
  upstreamFailure = Object.assign(new Error('fixture'), { failure: { code: 'IMAGE_OFFLOAD_REQUIRED', offloadImages: 3 } })
  for (const route of [adapter, await adapter.prepareCall(provider, 'fixture-1')]) {
    await assert.rejects(Array.fromAsync(route.stream({ provider, model: 'fixture-1', messages })), error => error === upstreamFailure)
  }
})

test('WorkBuddy Claude Messages 描述符强制 adaptive thinking，确保 effort 进入 output_config', async () => {
  const peers = new URL('./rate-badge-peers.mjs', import.meta.url).href
  const external = new Set(['@earendil-works/pi-ai', '@earendil-works/pi-ai/api/openai-completions.lazy',
    '@earendil-works/pi-ai/api/anthropic-messages.lazy', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-llm-pi-ai'])
  const hooks = registerHooks({ resolve: (id, ctx, next) => external.has(id) ? { url: peers, shortCircuit: true } : next(id, ctx) })
  let workBuddyModelDescriptor
  try { ({ workBuddyModelDescriptor } = await import('../lib/workbuddy-llm.js')) } finally { hooks.deregister() }
  const catalog = [
    { id: 'claude-fixture', name: 'Claude', enabled: true, api: { npm: '@ai-sdk/anthropic' }, efforts: ['low', 'high'], effectiveEffort: 'high' },
    { id: 'chat-fixture', name: 'Chat', enabled: true, api: { npm: '@ai-sdk/openai-compatible' }, efforts: ['low', 'high'], effectiveEffort: 'high' },
  ]
  const models = catalog.map(row => workBuddyModelDescriptor(row, 'workbuddy', 'https://example.invalid'))
  assert.equal(models.find(model => model.id === 'claude-fixture').compat.forceAdaptiveThinking, true)
  assert.equal(models.find(model => model.id === 'chat-fixture').compat.forceAdaptiveThinking, undefined)
})

test('WorkBuddy 负载按本次目录和账号刷新，失败/漏报不沿用，恢复后重新显示', { timeout: 5000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbuddy-busy-'))
  const creds = credentialsFixture()
  seed(creds, [SEED.a, SEED.b].map(entry => ({ entry, auth: { type: 'oauth', access: 'fixture', uid: entry.uid } })))
  const provider = 'workbuddy'
  const catalog = {
    'glm-5.3-flash': { limit: { context: 128_000, output: 64_000 }, attachment: true, rate: 0.13 },
    'kimi-k3.1-pro': { limit: { context: 1_000_000, output: 32_000 }, attachment: true, rate: 0.5 },
  }
  const catalogB = { 'glm-5.3-flash': catalog['glm-5.3-flash'], 'fixture-b': { name: 'B' } }
  const busyCalls = [], builds = []
  const seenA = Promise.withResolvers(), releaseA = Promise.withResolvers()
  let pauseA = false
  let levels = [{ model: 'glm-5.3-flash', busy_level: 'congested' }, { model: 'kimi-k3.1-pro', busy_level: 'idle' }]
  let catalogOffline = false
  const ctx = context(creds, { llm: { registerAdapter() { return () => {} } } })
  const deps = {
    loadLlmAdapter: async () => ({ createWorkBuddyAdapter({ catalog }) { builds.push(catalog); return { adapter: {}, providerIds: [provider] } } }),
    plugin: {
      provider: { models: async (_, { auth }) => { if (catalogOffline) throw Error('offline'); return auth.uid === SEED.a.uid ? catalog : catalogB } },
      auth: {
        async loader(getAuth) {
          const { uid } = await getAuth()
          return { fetch: async (input, init) => {
            assert.equal(new URL(input).pathname, '/v2/chat/busy')
            busyCalls.push([uid, JSON.parse(init.body).models])
            const reply = levels ? Response.json({ data: levels }) : new Response(null, { status: 503 })
            if (uid === SEED.a.uid && pauseA) { seenA.resolve(); await releaseA.promise }
            return reply
          } }
        },
      },
    },
  }
  const config = { stateFile: join(dir, 'state.json'), modelSettingsFile: join(dir, 'preferences.json'), catalogFile: join(dir, 'catalog.json') }
  const manager = createWorkBuddyManager(ctx, config, deps)
  const models = () => manager.call('workbuddy.models', { provider })
  const ids = Object.keys(catalog), idsB = Object.keys(catalogB)
  try {
    const [listed, same] = await Promise.all([models(), models()])
    assert.deepEqual(listed, same)
    assert.deepEqual(listed.models.map(r => r.busyLevel), ['congested', 'idle'])
    assert.deepEqual(busyCalls, [['u-1', ids]], '同一次目录读只问一次')
    await manager.call('workbuddy.setEnabled', { provider, enabled: true })
    levels = [{ model: ids[0], busy_level: 'normal' }]
    const partial = await models()
    assert.deepEqual(partial.models.map(r => r.busyLevel), ['normal', undefined])
    assert.equal(builds.length, 1, '繁忙变化只改设置页，不重注册适配器')
    assert.ok(builds[0].every(r => !Object.hasOwn(r, 'busyLevel')))

    levels = [{ model: ids[0], busy_level: 'unavailable' }]
    pauseA = true
    const pendingA = models()
    await seenA.promise
    await manager.call('workbuddy.setAccountEnabled', { provider, accountId: SEED.a.id, enabled: false })
    levels = null
    const failed = await models() // 甲仍在读取负载，乙已能独立完成，并发布不同的目录。
    releaseA.resolve()
    const slowA = await pendingA
    assert.deepEqual(slowA.models.map(r => r.id), ids, '较慢的甲不会取用后发布的乙目录')
    assert.equal(slowA.models[0].busyLevel, 'unavailable')
    assert.equal(slowA.models[0].enabled, true, '负载的 unavailable 不停用模型')
    assert.deepEqual(failed.models.map(r => r.id), idsB)
    assert.equal(failed.source, 'remote')
    assert.ok(failed.models.every(r => !Object.hasOwn(r, 'busyLevel')), '不借用甲的或上次观测的负载')
    levels = [{ model: idsB[1], busy_level: 'busy' }]
    catalogOffline = true
    const recovered = await models()
    assert.equal(recovered.source, 'cached')
    assert.deepEqual(recovered.models.map(r => r.busyLevel), [undefined, 'busy'])
    assert.deepEqual(busyCalls, [['u-1', ids], ['u-1', ids], ['u-1', ids], ['u-2', idsB], ['u-2', idsB]], '按实际展示的目录取数，缓存不是兜底模型表')
    assert.doesNotMatch(await readFile(config.catalogFile, 'utf8'), /busyLevel/)
  } finally { releaseA.resolve(); manager.dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('WorkBuddy 换号时重新选号：按当前余额快照重排剩余候选', async () => {
  const calls = []
  const f = await inferenceFixture(uid => uid === f.accounts[0].uid
    ? new Response('err', { status: 500 })
    : new Response('{"ok":true}', { status: 200 }), {
    quotaAccountOrder(provider, ids) {
      calls.push([...ids])
      return calls.length === 1
        ? [f.accounts[0].id, f.accounts[1].id, f.accounts[2].id]
        : [f.accounts[2].id, f.accounts[1].id]
    },
  })
  try {
    const response = await f.send('hy4std')
    assert.equal(response.status, 200)
    assert.deepEqual(f.hits, [f.accounts[0].uid, f.accounts[2].uid])
    assert.equal(calls.length, 2, '每次换号都重新调用排序方')
    assert.deepEqual(calls[1], [f.accounts[1].id, f.accounts[2].id], '已试账号不再进入候选')
  } finally { await f.stop() }
})

test('WorkBuddy 版本头使用官方稳定归档 5.13.2 与随包 CLI 2.185.0', async () => {
  assert.equal(WORKBUDDY_DESKTOP_VERSION, '5.13.2')
  assert.equal(WORKBUDDY_CLI_VERSION, '2.185.0')
  assert.equal(_internal.SITES.workbuddy.app, '5.13.2')
  assert.equal(_internal.SITES.workbuddy.cli, '2.185.0')
  const dir = await mkdtemp(join(tmpdir(), 'workbuddy-identity-'))
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: authJson('fixture', 'fixture-refresh') }])
  const seen = []
  const manager = createWorkBuddyManager(context(creds), {
    stateFile: join(dir, 'state.json'), modelSettingsFile: join(dir, 'preferences.json'), catalogFile: join(dir, 'catalog.json'),
  }, { plugin: (_id, options) => WorkBuddyAuthPlugin(options) })
  try {
    await withFetch((call, init) => {
      if (call.path === '/v3/config') {
        seen.push({
          userAgent: headerOf(init.headers, 'User-Agent'),
          ideVersion: headerOf(init.headers, 'X-IDE-Version'),
          product: headerOf(init.headers, 'X-Product'),
        })
        return env({ models: [{ id: 'm1', name: 'M1', maxInputTokens: 1000 }], agents: [{ name: 'cli', models: ['m1'] }] })
      }
      if (call.path.endsWith('/busy')) return env([])
      return undefined
    }, async () => {
      await manager.call('workbuddy.models', { provider: 'workbuddy' })
    })
    assert.deepEqual(seen[0], {
      userAgent: 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0',
      ideVersion: '5.13.2',
      product: 'SaaS',
    })
  } finally {
    manager.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('WorkBuddy 目录：远端失败或明确空目录保留旧缓存；无缓存才回退内置表', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbuddy-catalog-edge-'))
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: authJson('fixture', 'fixture-refresh') }])
  let mode = 'remote'
  const plugin = { provider: { models: async () => {
    if (mode === 'throw') throw new Error('offline')
    if (mode === 'empty') return {}
    return { 'm-a': { name: 'Model A', limit: { context: 2048, output: 512 } } }
  } } }
  const make = (suffix = '') => createWorkBuddyManager(context(creds), {
    stateFile: join(dir, `state${suffix}.json`), modelSettingsFile: join(dir, `prefs${suffix}.json`),
    catalogFile: join(dir, `catalog${suffix}.json`),
  }, { plugin })
  let manager = make()
  try {
    assert.equal((await manager.call('workbuddy.models', { provider: 'workbuddy' })).source, 'remote')
    assert.deepEqual((await manager.call('workbuddy.models', { provider: 'workbuddy' })).models.map(row => row.id), ['m-a'])
    await manager.call('workbuddy.models', { provider: 'workbuddy' })
    manager.dispose()
    for (const next of ['throw', 'empty']) {
      mode = next
      manager = make()
      const result = await manager.call('workbuddy.models', { provider: 'workbuddy' })
      assert.equal(result.source, 'cached', `${next} 时保留旧目录`)
      assert.deepEqual(result.models.map(row => row.id), ['m-a'])
      manager.dispose()
    }
    mode = 'remote'
    const freshDir = await mkdtemp(join(tmpdir(), 'workbuddy-catalog-fresh-'))
    try {
      mode = 'empty'
      const fresh = createWorkBuddyManager(context(creds), {
        stateFile: join(freshDir, 'state.json'), modelSettingsFile: join(freshDir, 'prefs.json'), catalogFile: join(freshDir, 'catalog.json'),
      }, { plugin })
      const fallback = await fresh.call('workbuddy.models', { provider: 'workbuddy' })
      assert.equal(fallback.source, 'fallback')
      assert.ok(fallback.models.length > 0, JSON.stringify(fallback.models.map(row => row.id)))
      assert.equal(await readFile(join(freshDir, 'catalog.json')).catch(() => null), null, '空目录或兜底表不写目录缓存')
      fresh.dispose()
    } finally { await rm(freshDir, { recursive: true, force: true }) }
  } finally {
    manager.dispose?.()
    await rm(dir, { recursive: true, force: true })
  }
})
