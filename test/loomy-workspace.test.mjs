// Loomy 2.0（workspace）链路的离线回归：官网 Cookie 换票、续期、Core 身份头、
// OpenAI / Anthropic 双协议、每日积分领取、额度投影与浏览器登录匹配。
// 全部用桩，不联网、不启动浏览器、不读真实账号。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loomySpec, __testing } from '../lib/managed-providers/loomy.js'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { createManagedAdapter } from '../lib/managed-llm.js'
import { publicResult } from '../lib/web-host.js'
import { publicCheckinStatus } from '../lib/settings-providers.js'
import { createDailyCheckin } from '../lib/daily-checkin.js'

const BASE = 'https://loomyad.xunfei.cn/api/v1'
const WORKSPACE = 'https://loomy.xunfei.cn'
const modelSession = Object.freeze({
  session: 'model-session-1', baseUrl: BASE, expiresAt: Date.now() + 3_600_000,
  userId: 'u-1', deviceId: 'desktop-abc',
})
const catalog = { data: [
  { id: 'DeepSeek-V4.1-Flash', protocol: 'openai' },
  { id: 'msgs-model', protocol: 'anthropic' },
] }

function workspaceFetch(seen = []) {
  return async (url, init = {}) => {
    const text = String(url)
    seen.push({ url: text, headers: init.headers, body: init.body })
    if (text.endsWith('/api/workspace/auth/model-session')) return Response.json({ success: true, data: modelSession })
    if (text.endsWith('/api/workspace/auth/me')) return Response.json({ success: true, data: { userId: 'u-1', nickname: '昵称', phone: '138****' } })
    if (text.endsWith('/api/workspace/auth/points-summary')) {
      return Response.json({ success: true, data: {
        permanent: 1000, daily: 200, dailyCheckIn: { status: 'available', amount: 5, businessDate: '2026-12-04', resetsAt: '2026-12-05T00:00:00.000Z' },
      } })
    }
    if (text.endsWith('/desktop/models')) return Response.json(catalog)
    throw new Error(`意外的请求: ${text}`)
  }
}

test('官网 Cookie 换模型会话：头与 2.0 桌面端一致，不发明文 token', async () => {
  const seen = []
  const data = await __testing.exchangeModelSession(workspaceFetch(seen), 'cookie-1')
  assert.equal(data.session, modelSession.session)
  assert.equal(seen[0].url, `${WORKSPACE}/api/workspace/auth/model-session`)
  assert.equal(seen[0].headers.Cookie, 'loomy_web_session=cookie-1')
  assert.equal(seen[0].headers['X-Loomy-Client'], 'loomy-desktop/2.0.0')
  assert.equal(seen[0].headers.Origin, WORKSPACE)
  assert.equal(seen[0].headers.token, undefined)
  assert.equal(seen[0].headers.Authorization, undefined)
})

test('换票响应校验：地址/会话/到期时间/账号缺一不可', async () => {
  const bad = async payload => Response.json({ success: true, data: payload })
  for (const broken of [
    { ...modelSession, baseUrl: 'https://evil.example/v1' },
    { ...modelSession, session: '' },
    { ...modelSession, expiresAt: Date.now() - 1 },
    { ...modelSession, userId: '' },
  ]) await assert.rejects(() => __testing.exchangeModelSession(bad(broken), 'cookie-1'))
})

test('模型会话出站头：2.0 身份头齐全，旧版指纹头一律不发', () => {
  const headers = __testing.workspaceChatHeaders(
    { auth_mode: 'workspace', access_token: 'ms-1', device_id: 'desktop-abc' },
    { protocol: 'openai-completions', turnId: 'turn-known', chatId: 'session-known' },
  )
  assert.equal(headers.get('authorization'), 'Bearer ms-1')
  assert.equal(headers.get('x-loomy-client'), 'loomy-desktop/2.0.0')
  assert.equal(headers.get('x-loomy-kernel'), 'pi/1.4.0')
  assert.equal(headers.get('x-loomy-device-id'), 'desktop-abc')
  assert.equal(headers.get('x-loomy-request-purpose'), null)
  assert.equal(headers.get('turnid'), 'turn-known')
  assert.match(headers.get('msgid'), /^msg-[\da-f-]{36}$/)
  assert.equal(headers.get('chatid'), 'session-known')
  assert.match(headers.get('traceparent'), /^00-[\da-f]{32}-[\da-f]{16}-01$/)
  assert.equal(headers.get('user-agent'), null)
  // 2.0 客户端里不存在这些 1.x 头；发出去反而与官方形态不一致。
  assert.equal(headers.get('loomy-version'), null)
  assert.equal(headers.get('token'), null)
  assert.equal(headers.get('x-session-affinity'), null)
  assert.equal(headers.get('invokeorigin'), null)
  assert.equal(headers.get('anthropic-version'), null)

  const anthropic = __testing.workspaceChatHeaders({ auth_mode: 'workspace', access_token: 'ms-1' }, { protocol: 'anthropic-messages' })
  assert.equal(anthropic.get('anthropic-version'), '2023-06-01')
})

test('2.0 请求体：透传内核 body，只补思考档与 auto 提示', () => {
  const body = __testing.buildWorkspaceChatBody({
    model: 'DeepSeek-V4.1-Flash', messages: [{ role: 'user', content: 'hi' }],
    max_completion_tokens: 100, tools: [{ type: 'function', function: { name: 'x' } }], tool_choice: 'auto',
  }, { protocol: 'openai-completions', effort: 'max' })
  assert.equal(body.stream, undefined)
  assert.equal(body.stream_options, undefined)
  assert.equal(body.max_completion_tokens, 100)
  assert.equal(body.max_tokens, undefined)
  assert.equal(body.reasoning_effort, 'xhigh')
  assert.equal(body.tools.length, 1)
  assert.equal(body.tool_choice, 'auto')

  const anthropic = __testing.buildWorkspaceChatBody({ model: 'msgs-model', messages: [], max_tokens: 10 }, { protocol: 'anthropic-messages' })
  assert.equal(anthropic.stream, undefined)
  assert.equal(anthropic.stream_options, undefined)

  const auto = __testing.buildWorkspaceChatBody({
    model: 'auto',
    messages: [
      { role: 'user', content: '第一句' },
      { role: 'assistant', content: [{ type: 'text', text: '回答' }] },
      { role: 'user', content: [{ type: 'text', text: '第二句' }] },
    ],
  }, { protocol: 'openai-completions' })
  assert.deepEqual(auto.loomy_auto, { user_text: '第二句', prev_user_text: '第一句', attachments: [] })
})

test('推理出站：workspace 凭据走 Bearer + 2.0 头；Anthropic 走 /messages', async () => {
  const requests = []
  const credential = { auth_mode: 'workspace', access_token: 'ms-1', website_session: 'cookie-1', userid: 'u-1', expires_at: String(Date.now() + 3_600_000), device_id: 'desktop-abc' }
  const handle = {
    transportScope: {},
    getCredential: async () => credential,
    fetch: async (url, init) => {
      requests.push({ url: String(url), init })
      return new Response('data: {"choices":[{"index":0,"delta":{}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    },
  }
  const transport = await loomySpec.createTransport(handle, { modelId: 'DeepSeek-V4.1-Flash' })
  const openaiContext = { model: { id: 'DeepSeek-V4.1-Flash', api: 'openai-completions' }, row: { protocol: 'openai-completions' }, request: {} }
  await transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'DeepSeek-V4.1-Flash', messages: [] }) }, openaiContext)
  assert.equal(requests[0].url, `${BASE}/chat/completions`)
  assert.equal(requests[0].init.headers.get('x-loomy-client'), 'loomy-desktop/2.0.0')
  assert.equal(requests[0].init.headers.get('loomy-version'), null)

  const anthropicContext = { model: { id: 'msgs-model', api: 'anthropic-messages' }, row: { protocol: 'anthropic-messages' }, request: {} }
  const raw = await transport.fetch('http://localhost/v1/messages', { method: 'POST', body: JSON.stringify({ model: 'msgs-model', messages: [] }) }, anthropicContext)
  assert.equal(requests[1].url, `${BASE}/messages`)
  assert.equal(requests[1].init.headers.get('anthropic-version'), '2023-06-01')
  // Messages 事件流原样交给 pi 解析。
  assert.match(raw.headers.get('content-type'), /event-stream/)
})

test('Loomy HTTP 200 业务限流码映射为 429；未声明作用域时不判作账号限流', async () => {
  const handle = {
    transportScope: {},
    getCredential: async () => ({ auth_mode: 'workspace', access_token: 'ms-1', website_session: 'cookie-1', userid: 'u-1', expires_at: String(Date.now() + 3_600_000) }),
    fetch: async () => Response.json({ code: 'RATE_LIMITED', message: 'too many requests' }, { status: 200 }),
  }
  const transport = await loomySpec.createTransport(handle, { modelId: 'DeepSeek-V4.1-Flash' })
  const response = await transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{}' }, { model: { api: 'openai-completions' }, row: { protocol: 'openai-completions' }, request: {} })
  assert.equal(response.status, 429)
  assert.equal(loomySpec.rateLimitScope(response), 'provider')
})

test('Loomy 明示账号限流才自动换号，并把上游 Retry-After 用于账号冷却', async () => {
  const credential = { auth_mode: 'workspace', access_token: 'ms-A', website_session: 'cookie-A', userid: 'u-A', expires_at: String(Date.now() + 3_600_000), device_id: 'desktop-A' }
  const seen = []
  const marked = []
  let capturedFetch = null
  const peers = {
    assemblePiAiAdapter: ({ api }) => ({ providerIds: ['loomy'], adapter: { api } }),
    openAICompletionsApi: () => ({
      stream: (_model, _ctx, options) => { capturedFetch = options.fetch; return [] },
      streamSimple: (_model, _ctx, options) => { capturedFetch = options.fetch; return [] },
    }),
    anthropicMessagesApi: () => ({}),
    openAIResponsesApi: null,
  }
  const row = { id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek-V4.1-Flash', enabled: true, protocol: 'openai-completions', contextWindow: 128_000, maxOutputLength: 8192, efforts: [] }
  const { adapter } = await createManagedAdapter({
    spec: loomySpec,
    rows: [row],
    selectTransport: async (_modelId, _request, excluded) => {
      const accountId = ['A', 'B', 'C', 'D'].find(id => !excluded.has(id))
      if (!accountId) throw new Error('no more accounts')
      const handle = {
        transportScope: {},
        getCredential: async () => ({ ...credential, access_token: `ms-${accountId}`, website_session: `cookie-${accountId}`, userid: `u-${accountId}`, device_id: `desktop-${accountId}` }),
        fetch: async (url, init) => {
          seen.push({ accountId, url: String(url), init })
          if (accountId !== 'D') return Response.json({ error: { code: 'RATE_LIMITED', scope: 'account' } }, { status: 429, headers: { 'retry-after': '120' } })
          return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
        },
      }
      const transport = await loomySpec.createTransport(handle, { modelId: row.id })
      return { accountId, markRateLimited(ms) { marked.push([accountId, ms]) }, fetch: transport.fetch }
    },
  }, peers)
  adapter.api.stream({ id: row.id, api: 'openai-completions' }, {}, {})
  const response = await capturedFetch('http://localhost/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: row.id, messages: [] }) })
  assert.deepEqual(seen.map(item => item.accountId), ['A', 'B', 'C', 'D'])
  assert.deepEqual(marked, [['A', 120_000], ['B', 120_000], ['C', 120_000]])
  assert.equal(response.status, 200)
})

test('非 2.0 登录态：推理前就被拒绝，不发任何请求', async () => {
  let called = 0
  const handle = {
    transportScope: {},
    getCredential: async () => ({ access_token: 'legacy-hex' }),
    fetch: async () => { called += 1; return Response.json({}) },
  }
  const transport = await loomySpec.createTransport(handle, { modelId: 'DeepSeek-V4.1-Flash' })
  const response = await transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: '{}' },
    { model: { id: 'DeepSeek-V4.1-Flash', api: 'openai-completions' }, row: { protocol: 'openai-completions' }, request: {} })
  assert.equal(response.status, 401)
  assert.match((await response.json()).error.message, /旧版登录态/)
  assert.equal(called, 0)
})

test('粘贴凭据：官网 Cookie JSON 与裸 Cookie 值都走换票，失效直接报错', async () => {
  const seen = []
  const result = await loomySpec.parseCredential(JSON.stringify({ website_session: 'cookie-1', nickname: '昵称' }), { fetch: workspaceFetch(seen) })
  assert.equal(result.credential.auth_mode, 'workspace')
  assert.equal(result.credential.website_session, 'cookie-1')
  assert.equal(result.credential.access_token, modelSession.session)
  assert.equal(result.credential.nickname, '昵称')
  assert.equal(result.credential.device_id, modelSession.deviceId)
  assert.ok(seen.some(entry => entry.url.endsWith('/desktop/models')))
  const listed = seen.find(entry => entry.url.endsWith('/desktop/models'))
  assert.equal(listed.headers.Authorization, `Bearer ${modelSession.session}`)
  assert.equal(listed.headers['X-Loomy-Client'], 'loomy-desktop/2.0.0')

  const bare = await loomySpec.parseCredential('cookie-xyz', { fetch: workspaceFetch() })
  assert.equal(bare.credential.website_session, 'cookie-xyz')

  await assert.rejects(() => loomySpec.parseCredential('stale-cookie', {
    fetch: async () => Response.json({ success: false, code: 'UNAUTHENTICATED' }, { status: 401 }),
  }), /登录会话无效或已过期/)
})

test('浏览器登录：只采纳官网域下的 Cookie，空值继续等待', async () => {
  const attempts = []
  __testing.setCookieLogin(async ({ matchCookies, onUrl }) => {
    onUrl?.(`${WORKSPACE}/login`)
    attempts.push(await matchCookies([{ name: 'loomy_web_session', value: '', domain: 'loomy.xunfei.cn' }]))
    attempts.push(await matchCookies([{ name: 'loomy_web_session', value: 'decoy', domain: 'evil.example' }]))
    return matchCookies([{ name: 'loomy_web_session', value: 'cookie-2', domain: 'loomy.xunfei.cn' }])
  })
  try {
    const result = await loomySpec.loginWithBrowser({ fetch: workspaceFetch(), signal: new AbortController().signal })
    assert.equal(attempts[0], null)
    assert.equal(attempts[1], null, '别的域下的同名 Cookie 不能被采纳')
    assert.equal(result.credential.access_token, modelSession.session)
    assert.equal(result.credential.website_session, 'cookie-2')
    assert.equal(result.name, '昵称')
  } finally {
    __testing.setCookieLogin(null)
  }
})

test('没有本机浏览器时明确报错，引导改用粘贴 Cookie', async () => {
  __testing.setCookieLogin(async ({ onUnavailable }) => {
    onUnavailable?.('', '当前宿主无图形桌面，无法自动拉起浏览器')
    return null
  })
  try {
    await assert.rejects(() => loomySpec.loginWithBrowser({ fetch: workspaceFetch(), signal: new AbortController().signal }),
      /粘贴 Cookie/)
  } finally {
    __testing.setCookieLogin(null)
  }
})

test('workspace 凭据经管理器注册后同时发布 OpenAI 与 Anthropic 模型', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-ws-manager-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const secrets = new Map()
  let registered = []
  const host = {
    credentials: {
      resolve: async ref => secrets.has(ref) ? { value: secrets.get(ref) } : null,
      set: async (ref, value) => { secrets.set(ref, value) },
    },
    llm: { registerAdapter(_ids, adapter) { registered = adapter.ids; return () => { registered = [] } } },
  }
  const manager = createManagedChannelManager(host, loomySpec, {
    catalogFile: join(dir, 'catalog.json'), stateFile: join(dir, 'state.json'), modelSettingsFile: join(dir, 'models.json'),
    createAdapter: async ({ rows }) => ({ ids: rows.map(row => row.id) }),
    fetch: workspaceFetch(),
  })
  t.after(() => manager.dispose())
  const call = (method, payload) => manager.call(`managed.${method}`, { provider: 'loomy', ...payload })
  const imported = await call('importCredential', { credential: JSON.stringify({ website_session: 'cookie-1' }) })
  assert.equal(imported.signedIn, true)
  await call('setEnabled', { enabled: true })
  assert.deepEqual([...registered].sort(), ['DeepSeek-V4.1-Flash', 'msgs-model'])
})

test('模型会话到期：用官网 Cookie 自动再换并回写凭据；账号变了要拒', async () => {
  let sessions = 0
  let saved = null
  const credential = {
    auth_mode: 'workspace', access_token: 'old-session', userid: 'u-1', website_session: 'cookie-1',
    expires_at: String(Date.now() - 1_000),
  }
  const handle = {
    transportScope: {},
    getCredential: async () => credential,
    saveCredential: async (next, previous) => {
      assert.equal(previous, credential)
      saved = next
      return true
    },
    fetch: async url => {
      const text = String(url)
      if (text.endsWith('/model-session')) {
        sessions += 1
        return Response.json({ success: true, data: { ...modelSession, expiresAt: Date.now() + 3_600_000 } })
      }
      if (text.endsWith('/desktop/models')) return Response.json(catalog)
      throw new Error(`意外的请求: ${text}`)
    },
  }
  const rows = await loomySpec.fetchModels(handle, {})
  assert.equal(sessions, 1, '到期只换一次票')
  assert.equal(saved.access_token, modelSession.session)
  assert.equal(saved.website_session, 'cookie-1', '官网登录态保留，供下次续期')
  assert.deepEqual(rows.map(row => row.id), ['DeepSeek-V4.1-Flash', 'msgs-model'])

  const stranger = {
    transportScope: {},
    getCredential: async () => ({ ...credential, expires_at: String(Date.now() - 1_000) }),
    fetch: async url => String(url).endsWith('/model-session')
      ? Response.json({ success: true, data: { ...modelSession, userId: 'u-2' } })
      : Response.json(catalog),
  }
  await assert.rejects(() => loomySpec.fetchModels(stranger, {}), /账号已变化/)
})

test('Core 目录 401：按官方流程换票后重读一次，不把网站登录当失效', async () => {
  let reads = 0, exchanges = 0, saved = null
  const credential = { auth_mode: 'workspace', access_token: 'old', website_session: 'cookie-1', userid: 'u-1', expires_at: String(Date.now() + 3_600_000) }
  const handle = {
    transportScope: {},
    getCredential: async () => credential,
    saveCredential: async next => { saved = next; return true },
    fetch: async url => {
      const text = String(url)
      if (text.endsWith('/model-session')) {
        exchanges += 1
        return Response.json({ success: true, data: { ...modelSession, expiresAt: Date.now() + 3_600_000 } })
      }
      if (text.endsWith('/desktop/models')) {
        reads += 1
        return reads === 1 ? Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 }) : Response.json(catalog)
      }
      throw new Error(`意外的请求: ${text}`)
    },
  }
  assert.deepEqual((await loomySpec.fetchModels(handle, {})).map(row => row.id), ['DeepSeek-V4.1-Flash', 'msgs-model'])
  assert.equal(reads, 2)
  assert.equal(exchanges, 1)
  assert.equal(saved.access_token, modelSession.session)
})

test('额度：认官网 summary 的 permanent/daily，也认 Core 流水形状', async () => {
  // 官网真实形状（2026-12-04 实测）：{permanent, daily, dailyCheckIn}，没有 available*。
  assert.deepEqual(__testing.wallet({ data: { permanent: 1000, daily: 200 } }), {
    balance: 1200,
    windows: [
      { name: '官网签到剩余', balance: 200, unit: '积分' },
      { name: '永久积分', balance: 1000, unit: '积分' },
    ],
  })
  // 有每日上限时补进度窗口。
  const limited = __testing.wallet({ data: { permanent: 1000, daily: 200, dailyLimit: 500 } })
  assert.equal(limited.windows[0].limit, 500)
  assert.equal(limited.windows[0].amount, 300)
  // Core 积分流水的旧字段同样能投影（余额读数是同一来源）。
  assert.equal(__testing.wallet({ data: { data: { balance: 40, dailyBalance: 10 } } }).balance, 50)

  const handle = credential => ({
    transportScope: {}, getCredential: async () => credential, fetch: workspaceFetch(),
  })
  const usage = await loomySpec.fetchUsage(handle({ auth_mode: 'workspace', access_token: 'ms-1', website_session: 'cookie-1' }), {})
  assert.equal(usage.balance, 1200)
  assert.equal(usage.windows.length, 2)
  // 没有官网 Cookie（旧账号）：如实报「需重新登录」，不给假额度。
  const legacy = await loomySpec.fetchUsage(handle({ access_token: 'x'.repeat(32) }), {})
  assert.equal(legacy.error, 'auth_expired')
  assert.equal(legacy.balance, null)
})

test('每日积分主动领取：只认 claimed 回执；安全验证要报错', async () => {
  const businessDate = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
  const credential = {
    auth_mode: 'workspace', access_token: 'ms-1', userid: 'u-1', website_session: 'cookie-1',
    expires_at: String(Date.now() + 3_600_000),
  }
  const seen = []
  const claimFetch = async (url, init = {}) => {
    const text = String(url)
    seen.push({ url: text, headers: init?.headers })
    if (text.endsWith('/api/workspace/points/daily-check-in')) {
      return Response.json({ success: true, data: { dailyCheckIn: {
        status: 'claimed', amount: 5, businessDate, resetsAt: '2026-12-05T00:00:00.000Z',
      } } })
    }
    throw new Error(`意外的请求: ${text}`)
  }
  const handle = { transportScope: {}, getCredential: async () => credential, fetch: claimFetch }
  assert.deepEqual(await loomySpec.checkin(handle, {}), { outcome: 'claimed', businessDate, credit: 5 })
  assert.equal(seen[0].url, `${WORKSPACE}/api/workspace/points/daily-check-in`)
  assert.equal(seen[0].headers.Cookie, 'loomy_web_session=cookie-1')
  assert.equal(seen[0].headers.Authorization, undefined)

  // 上游要求安全验证：不假装成功，把“需官网处理”结构化透出。
  assert.deepEqual(await loomySpec.checkin({
    transportScope: {}, getCredential: async () => credential,
    fetch: async () => Response.json({ success: false, code: 'FREE_REWARD_VERIFICATION_REQUIRED' }),
  }, {}), { outcome: 'failed', actionRequired: true, unsubmitted: true })

  // 上游明确拒绝该账号领取（账号级风控）：终态失败 + rejected，与「需人机验证」区分；
  // 不带 unsubmitted —— 被明确拒绝的账号当天不重试。
  assert.deepEqual(await loomySpec.checkin({
    transportScope: {}, getCredential: async () => credential,
    fetch: async () => Response.json({ success: false, code: 'FREE_REWARD_REJECTED' }, { status: 403 }),
  }, {}), { outcome: 'failed', rejected: true })

  // 回执形状不对：保留「待确认」，不把不可确认的响应当成已领取。
  const pending = await loomySpec.checkin({
    transportScope: {}, getCredential: async () => credential,
    fetch: async () => Response.json({ success: true, data: {} }),
  }, {})
  assert.equal(pending.outcome, 'pending')
})

test('签到状态：官网 summary 的 dailyCheckIn 决定已领取或未领取', async () => {
  const businessDate = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
  const summary = state => async url => {
    const text = String(url)
    if (text.endsWith('/api/workspace/auth/points-summary')) {
      return Response.json({ success: true, data: { permanent: 100, daily: 5, dailyCheckIn: {
        status: state, amount: 5, businessDate, resetsAt: '2026-12-05T00:00:00.000Z',
      } } })
    }
    throw new Error(`意外的请求: ${text}`)
  }
  const credential = { auth_mode: 'workspace', access_token: 'ms-1', website_session: 'cookie-1' }
  const handle = state => ({ transportScope: {}, getCredential: async () => credential, fetch: summary(state) })
  assert.deepEqual(await loomySpec.checkinStatus(handle('claimed'), {}), { outcome: 'done', businessDate, credit: 5 })
  assert.deepEqual(await loomySpec.checkinStatus(handle('available'), {}), { outcome: 'not-claimed' })
  assert.deepEqual(await loomySpec.checkinStatus(handle('inactive'), {}), { outcome: 'ineligible' })

  // 没有官网会话就读不到状态：如实「未核实」，不猜已领取。
  let called = 0
  const bare = await loomySpec.checkinStatus({
    transportScope: {}, getCredential: async () => ({ auth_mode: 'workspace', access_token: 'ms-2', website_session: null }),
    fetch: async () => { called += 1; return Response.json({}) },
  }, {})
  assert.equal(bare.outcome, 'pending')
  assert.equal(called, 0)
})

test('领取与核实遇错日、缺日、未知状态或未知错误均未核实，只有同日明确可领才说未领', async () => {
  const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
  const account = { auth_mode: 'workspace', website_session: 'fixture' }
  for (const businessDate of ['2000-01-01', 'bad', undefined, today]) {
    for (const status of ['claimed', 'available', 'inactive', 'new-state']) {
      const dailyCheckIn = { status, businessDate, amount: 50 }
      const handle = { getCredential: async () => account, fetch: async () => Response.json({ success: true, data: { dailyCheckIn } }) }
      const post = await loomySpec.checkin(handle), get = await loomySpec.checkinStatus(handle)
      if (today !== businessDate || status === 'new-state') {
        assert.deepEqual([post.outcome, get.outcome], ['pending', 'pending'], `${businessDate}/${status}`)
        assert.equal(post.unsubmitted, undefined); assert.equal(get.credit, undefined)
      } else if (status === 'available') assert.deepEqual([post.outcome, get.outcome], ['pending', 'not-claimed'])
    }
  }
  for (const fetch of [async () => Response.json({ success: false, code: 'UNKNOWN' }, { status: 400 }),
    async () => Response.json({ success: false }), async () => { throw new Error('fixture') }]) {
    const handle = { getCredential: async () => account, fetch }
    assert.equal((await loomySpec.checkin(handle)).outcome, 'pending')
    assert.equal((await loomySpec.checkinStatus(handle)).outcome, 'pending')
  }
})

test('UTC+8 日界：旧预留不发次日 POST；提交回执只归请求日，隔夜只读回执保留官网自己的日期', async t => {
  const before = Date.parse('2026-12-08T23:59:59+08:00'), after = before + 2000
  const oldDay = '2026-12-08', newDay = '2026-12-09'
  const sent = []; let now = before
  t.mock.method(Date, 'now', () => now)
  const handle = { getCredential: async () => ({ auth_mode: 'workspace', website_session: 'fixture' }),
    async fetch(_url, init) {
      sent.push([init.method, init.body]); now = after
      return Response.json({ success: true, data: { dailyCheckIn: { status: 'claimed', businessDate: newDay, amount: 5 } } })
    } }
  assert.equal((await loomySpec.checkin(handle, { businessDate: oldDay })).outcome, 'pending')
  assert.equal((await loomySpec.checkin(handle, { businessDate: oldDay })).outcome, 'pending')
  now = before
  assert.deepEqual(await loomySpec.checkinStatus(handle, { businessDate: oldDay }), { outcome: 'done', businessDate: newDay, credit: 5 })
  assert.deepEqual(sent, [['POST', JSON.stringify({ businessDate: oldDay })], ['GET', undefined]])
})

test('离线投影显式注入归档 ID 时保留签到验证原因', () => {
  const projected = publicResult('managed.checkin', { provider: 'loomy', outcome: 'failed', actionRequired: true })
  assert.equal(projected.actionRequired, true)
  const businessDate = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
  const status = publicCheckinStatus({ enabled: true, providers: { loomy: {
    date: businessDate, resetHour: 0, accounts: [{ accountId: 'loomy-1', kind: 'failed', actionRequired: true, retryable: true }],
  } } }, ['loomy'])
  assert.equal(status.providers.loomy.accounts[0].actionRequired, true)
  // 上游拒绝（账号风控）同样结构化透出，供账号行显示专门文案。
  const rejected = publicResult('managed.checkin', { provider: 'loomy', outcome: 'failed', rejected: true })
  assert.equal(rejected.rejected, true)
  const rejectedStatus = publicCheckinStatus({ enabled: true, providers: { loomy: {
    date: businessDate, resetHour: 0, accounts: [{ accountId: 'loomy-2', kind: 'failed', rejected: true, retryable: false }],
  } } }, ['loomy'])
  assert.equal(rejectedStatus.providers.loomy.accounts[0].rejected, true)
})

test('真实签到账本保留 actionRequired，默认投影不复活归档记录', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-checkin-action-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const checkin = createDailyCheckin({
    dir,
    now: () => Date.parse('2026-12-04T06:00:00Z'),
    adapters: new Map([['loomy', {
      resetHour: 0,
      list: async () => [{ id: 'loomy-1', name: '测试账号' }],
      claim: async () => ({ kind: 'failed', actionRequired: true, unsubmitted: true }),
    }]]),
  })
  t.after(() => checkin.dispose())
  await checkin.claim('loomy', 'loomy-1')
  const raw = await checkin.status()
  assert.equal(publicCheckinStatus(raw).providers.loomy, undefined, '生产投影拒绝归档账号')
  const status = publicCheckinStatus(raw, ['loomy'])
  assert.equal(status.providers.loomy.accounts[0].actionRequired, true)
  assert.equal(status.providers.loomy.accounts[0].retryable, true)
})
