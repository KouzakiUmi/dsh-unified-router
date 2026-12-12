import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { managedProvider } from '../lib/managed-providers/index.js'
import { teleagentSpec } from '../lib/managed-providers/teleagent.js'
import { teleAgentCatalog, teleAgentQuota, TELEAGENT_FALLBACK_MODELS } from '../lib/managed-providers/teleagent-data.js'
import { teleAgentResponse } from '../lib/managed-providers/teleagent-stream.js'
import { teleAgentSignedHeaders, teleAgentSigningKey } from '../lib/managed-providers/teleagent-sign.js'
import { createTeleAgentTransport, TELEAGENT_API_BASE } from '../lib/managed-providers/teleagent-transport.js'

const b64url = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const FUTURE = Math.floor(Date.now() / 1000) + 7 * 86400
const payload = { exp: FUTURE, userId: 'u-fixture', accountId: 'a-fixture', tenant: 't-fixture' }
const TOKEN = `t-fixture:${b64url({ alg: 'HS256' })}.${b64url(payload)}.sig-segment-fixture`
const INSTALL = '11111111-2222-3333-4444-555555555555'
const CRED = { token: TOKEN, installId: INSTALL, deviceId: 'dev-fixture', tenantId: 't-fixture', userId: 'u-fixture', expiresAt: FUTURE * 1000 }

const catalog = () => ({
  schemaVersion: 1, version: 'v-fixture', lang: 'zh',
  groups: [
    { key: 'preset', category: 'preset', models: [
      { modelID: 'chat-pro', displayName: '智能', limits: { context: 400000, output: 65536 }, creditMultiplier: '0.6', capabilities: { input: { image: false } } },
      { modelID: 'chat-flash', displayName: '极速', limits: { context: 400000, output: 65536 }, creditMultiplier: '0.2', capabilities: { input: { image: false } } },
    ] },
    { key: 'frontier', category: 'frontier', models: [
      { modelID: 'chat-pro', displayName: '重复条目' },
      { modelID: 'qwen4-max', displayName: 'Qwen4-Max', limits: { context: 200000, output: 65536 }, creditMultiplier: '2.1', capabilities: { input: { image: true } }, secret: 'NEVER_DISPLAY' },
    ] },
  ],
})
const quota = { plan_display_name: '测试套餐', current_points_balance: '12.45', activities: [
  { name: '活动', remaining_activity_points: '2.45', total_activity_points: 5 },
  { name: '订阅', remaining_activity_points: '10.00', total_activity_points: 10 },
] }
const usage = n => ({ prompt_tokens: 4, completion_tokens: n, total_tokens: n + 4, prompt_cache_hit_tokens: 2,
  completion_tokens_details: { reasoning_tokens: 1 }, hidden: 'NEVER_DISPLAY' })
const first = { id: 'completion', choices: [{ delta: { reasoning_content: '思考' } }], usage: usage(1) }
const last = { id: 'completion', choices: [{ delta: { content: '正文' }, finish_reason: 'stop' }], usage: usage(3) }
const sse = (...rows) => {
  const raw = rows.map(row => 'data: ' + (typeof row === 'string' ? row : JSON.stringify(row)) + '\r\n\r\n').join('')
  const bytes = new TextEncoder().encode(raw)
  const i = bytes.indexOf(230)
  const cut = i >= 0 ? i + 1 : 1
  return new Response(ReadableStream.from([bytes.slice(0, cut), bytes.slice(cut)]), { headers: { 'content-type': 'text/event-stream' } })
}

// ── 签名 ────────────────────────────────────────────────────────────────────
test('TeleAgent 签名是两轮链式 HMAC，第二轮 key 用第一轮 hex 文本', () => {
  const ts = '1700000000', nonce = 'nonce-fixture', body = '{"model":"chat-pro"}'
  const uri = '/superCowork/sapi/api/v1/chat/completions'
  const headers = teleAgentSignedHeaders({ token: TOKEN, installId: INSTALL, deviceId: 'dev-fixture', method: 'POST', uri, body, timestamp: ts, nonce })
  // 独立按算法重算，不复用被测模块的中间量。
  const key = TOKEN.split(':')[1].split('.')[2]
  const h1 = createHmac('sha256', key).update(['superagent-auth-v1', TOKEN, INSTALL, ts, nonce].join('/')).digest('hex')
  const bodyHash = createHash('sha256').update(body).digest('hex')
  const expected = createHmac('sha256', h1).update(['superagent-auth-v1', 'POST', uri, ts, nonce, '3.2.0', bodyHash].join('\n')).digest('hex')
  assert.equal(headers['X-SuperAgent-Signature'], expected)
  assert.equal(headers['X-SuperAgent-Signature'].length, 64)
  // 第二轮若误用 JWT 段作 key，结果必须不同（锁死链式结构）。
  const wrong = createHmac('sha256', key).update(['superagent-auth-v1', 'POST', uri, ts, nonce, '3.2.0', bodyHash].join('\n')).digest('hex')
  assert.notEqual(headers['X-SuperAgent-Signature'], wrong)
})

test('TeleAgent 八个头齐备，X-App-Version 不带 SuperAgent 前缀，installId 缺失不生成半套头', () => {
  const headers = teleAgentSignedHeaders({ token: TOKEN, installId: INSTALL, deviceId: 'dev-fixture', method: 'POST', uri: '/x', body: '' })
  assert.deepEqual(Object.keys(headers).sort(), [
    'X-App-Version', 'X-SuperAgent-Device-Id', 'X-SuperAgent-Install-Id', 'X-SuperAgent-Nonce',
    'X-SuperAgent-Sign-Version', 'X-SuperAgent-Signature', 'X-SuperAgent-Timestamp', 'X-Token',
  ])
  assert.equal(headers['X-Token'], TOKEN)
  assert.equal(headers['X-SuperAgent-Sign-Version'], 'v1')
  assert.equal(headers['X-App-Version'], '3.2.0')
  assert.match(headers['X-SuperAgent-Timestamp'], /^\d{10}$/)
  // deviceId 可空；installId 强制。
  const noDevice = teleAgentSignedHeaders({ token: TOKEN, installId: INSTALL, method: 'POST', uri: '/x', body: '' })
  assert.equal(noDevice['X-SuperAgent-Device-Id'], undefined)
  assert.equal(teleAgentSignedHeaders({ token: TOKEN, installId: '', method: 'POST', uri: '/x', body: '' }), null)
  assert.equal(teleAgentSignedHeaders({ token: 'not-a-jwt', installId: INSTALL, method: 'POST', uri: '/x', body: '' }), null)
  assert.equal(teleAgentSigningKey(TOKEN), 'sig-segment-fixture')
})

// ── 目录与额度 ──────────────────────────────────────────────────────────────
test('TeleAgent 目录按 category 分组，preset 用预设上下文覆盖，同名去重且不外泄上游私有字段', () => {
  const rows = teleAgentCatalog(catalog(), { presetContextLength: 1000000 })
  assert.deepEqual(rows.map(r => [r.id, r.contextWindow]), [['chat-pro', 1000000], ['chat-flash', 1000000], ['qwen4-max', 200000]])
  assert.equal(rows[0].rate, 0.6)
  assert.equal(rows[2].attachment, true)
  assert.equal(rows[2].rate, 2.1)
  assert.doesNotMatch(JSON.stringify(rows), /NEVER_DISPLAY|重复条目/)
  // 预置组给官方那五档可选上下文；尝鲜组不给档位。
  assert.deepEqual(rows[0].contextOptions, [200000, 400000, 600000, 800000, 1000000])
  assert.equal(rows[2].contextOptions, undefined)
  // 未给预设长度时用模型自身声明，但档位仍在。
  assert.equal(teleAgentCatalog(catalog())[0].contextWindow, 400000)
  assert.deepEqual(teleAgentCatalog(catalog())[0].contextOptions, [200000, 400000, 600000, 800000, 1000000])
  // 设定值不在官方档位内时回落模型声明，不编造档位。
  assert.equal(teleAgentCatalog(catalog(), { presetContextLength: 123456 })[0].contextWindow, 400000)
  // 兜底表的预置条目同样带档位。
  assert.deepEqual(TELEAGENT_FALLBACK_MODELS[0].contextOptions, [200000, 400000, 600000, 800000, 1000000])
  assert.equal(TELEAGENT_FALLBACK_MODELS[3].contextOptions, undefined)
  assert.equal(teleAgentCatalog({ groups: [] }), null)
  assert.equal(teleAgentCatalog({ groups: [{}] }), null)
  assert.equal(teleAgentCatalog({ groups: [{ category: 'preset', models: [{ modelID: '../bad', limits: { context: 1, output: 1 } }] }] }), null)
  // 兜底表是最近一次真拉结果，条目与实测一致。
  assert.deepEqual(TELEAGENT_FALLBACK_MODELS.map(r => r.id), ['chat-pro', 'chat-flagship', 'chat-flash', 'xing4.1-preview', 'qwen4-max', 'kimi-k3.1-pro-a'])
})

test('TeleAgent 总余额和分池不重复计入，真实零保留，缺总额不以分项推算', () => {
  assert.equal(teleAgentQuota(quota).balance, 12.45)
  assert.deepEqual(teleAgentQuota(quota).windows.map(x => x.balance), [2.45, 10])
  assert.equal(teleAgentQuota({ ...quota, current_points_balance: 0 }).balance, 0)
  assert.equal(teleAgentQuota({ activities: quota.activities }).error, 'upstream_error')
})

// ── 流式 ────────────────────────────────────────────────────────────────────
test('TeleAgent 分片 SSE 只发一份累计用量，保留正文、思考和终止标记', async () => {
  const stream = await teleAgentResponse(sse(first, last, '[DONE]'))
  const events = (await stream.text()).trim().split('\n\n')
  assert.equal(events.pop(), 'data: [DONE]')
  const chunks = events.map(line => JSON.parse(line.slice(6)))
  assert.equal(chunks[0].choices[0].delta.reasoning_content, '思考')
  assert.equal(chunks[1].choices[0].delta.content, '正文')
  assert.equal(chunks.filter(c => c.usage).length, 1)
  assert.equal(chunks.at(-1).usage.total_tokens, 7)
  assert.equal(chunks.at(-1).usage.prompt_tokens_details.cached_tokens, 2)
})

test('TeleAgent 断流与错误不补写完成标记，会话失效判重新登录', async () => {
  for (const response of [sse(first), sse(first, '[DONE]'), sse(last, '{'), sse({ error: { message: 'NEVER_DISPLAY' } })]) {
    const raw = await (await teleAgentResponse(response)).text()
    assert.match(raw, /error/)
    assert.doesNotMatch(raw, /NEVER_DISPLAY|\[DONE\]|"usage"/)
  }
  const expired = await teleAgentResponse(Response.json({ code: 40115, message: 'NEVER_DISPLAY' }))
  assert.equal(expired.status, 401)
  assert.match(await expired.text(), /重新登录/)
})

// ── 传输 ────────────────────────────────────────────────────────────────────
const transportHandle = (respond, cred = CRED) => {
  const sent = []
  return { sent, signal: undefined, getCredential: async () => cred,
    async fetch(url, init) { sent.push({ url, init }); return respond() } }
}
const chatUrl = `${TELEAGENT_API_BASE}/chat/completions`
const chatBody = (over = {}) => JSON.stringify({ model: 'chat-pro', messages: [], stream: true, ...over })

test('TeleAgent 出站带齐签名头、删掉 SDK 附加鉴权头，签名覆盖实际发送的正文', async () => {
  const handle = transportHandle(() => sse(first, last, '[DONE]'))
  const route = createTeleAgentTransport(handle, { modelId: 'chat-pro' })
  const body = chatBody()
  const res = await route.fetch(chatUrl, { method: 'POST', body, headers: { authorization: 'Bearer NEVER_DISPLAY', 'x-api-key': 'k', 'content-length': '9' } })
  assert.equal(res.status, 200)
  const { url, init } = handle.sent[0]
  assert.equal(url, chatUrl)
  assert.equal(init.body, body)
  const h = init.headers
  assert.equal(h.get('x-token'), TOKEN)
  assert.equal(h.get('x-superagent-install-id'), INSTALL)
  assert.equal(h.get('x-app-version'), '3.2.0')
  assert.equal(h.get('authorization'), null)
  assert.equal(h.get('x-api-key'), null)
  assert.equal(h.get('content-length'), null)
  const key = teleAgentSigningKey(TOKEN)
  const ts = h.get('x-superagent-timestamp'), nonce = h.get('x-superagent-nonce')
  const h1 = createHmac('sha256', key).update(['superagent-auth-v1', TOKEN, INSTALL, ts, nonce].join('/')).digest('hex')
  const expect = createHmac('sha256', h1).update(['superagent-auth-v1', 'POST', '/superCowork/sapi/api/v1/chat/completions',
    ts, nonce, '3.2.0', createHash('sha256').update(body).digest('hex')].join('\n')).digest('hex')
  assert.equal(h.get('x-superagent-signature'), expect)
})

test('TeleAgent 传输拒绝越界地址、错模型与非流式请求，且不出站', async () => {
  for (const [url, init] of [
    ['https://evil.example.com/superCowork/sapi/api/v1/chat/completions', { method: 'POST', body: chatBody() }],
    [`${TELEAGENT_API_BASE}/other`, { method: 'POST', body: chatBody() }],
    [chatUrl, { method: 'POST', body: chatBody({ model: 'other' }) }],
    [chatUrl, { method: 'POST', body: chatBody({ stream: false }) }],
    [chatUrl, { method: 'GET', body: chatBody() }],
  ]) {
    const handle = transportHandle(() => assert.fail('不应出站'))
    const res = await createTeleAgentTransport(handle, { modelId: 'chat-pro' }).fetch(url, init)
    assert.equal(res.status, 400)
    assert.equal(handle.sent.length, 0)
  }
})

test('TeleAgent 错误分类：会话失效 401、高频 429、验签材料 400，均不透传上游原文', async () => {
  const cases = [[40115, 401, /重新登录/], [40108, 401, /重新登录/], [40105, 429, /频繁/], [40101, 400, /时钟|材料/]]
  for (const [code, status, message] of cases) {
    const handle = transportHandle(() => Response.json({ code, message: 'NEVER_DISPLAY' }, { status: 400 }))
    const res = await createTeleAgentTransport(handle, { modelId: 'chat-pro' }).fetch(chatUrl, { method: 'POST', body: chatBody() })
    assert.equal(res.status, status)
    const text = await res.text()
    assert.match(text, message)
    assert.doesNotMatch(text, /NEVER_DISPLAY/)
  }
  // 凭据过期直接判重新登录，不出站。
  const stale = transportHandle(() => assert.fail('不应出站'), { ...CRED, expiresAt: Date.now() - 1 })
  assert.equal((await createTeleAgentTransport(stale, { modelId: 'chat-pro' }).fetch(chatUrl, { method: 'POST', body: chatBody() })).status, 401)
})

// ── 凭据与规格 ──────────────────────────────────────────────────────────────
test('TeleAgent 凭据净化解 JWT 身份与到期，缺 installId 或身份即拒', () => {
  const clean = teleagentSpec.sanitizeCredential({ token: TOKEN, installId: INSTALL, deviceId: 'dev-fixture' })
  assert.equal(clean.tenantId, 't-fixture')
  assert.equal(clean.userId, 'u-fixture')
  assert.equal(clean.expiresAt, FUTURE * 1000)
  assert.equal(teleagentSpec.sanitizeCredential({ token: TOKEN }), null)
  assert.equal(teleagentSpec.sanitizeCredential({ token: 'garbage', installId: INSTALL }), null)
  assert.equal(teleagentSpec.sanitizeCredential(null), null)
  // 无冒号前缀时 tenant 回落 JWT payload。
  const bare = `${b64url({ alg: 'HS256' })}.${b64url(payload)}.sig-segment-fixture`
  assert.equal(teleagentSpec.sanitizeCredential({ token: bare, installId: INSTALL }).tenantId, 't-fixture')
})

test('TeleAgent 粘贴凭据就地校验：明确鉴权失败才拒，网络故障不阻断保存', async () => {
  const ok = await teleagentSpec.parseCredential(JSON.stringify({ token: TOKEN, installId: INSTALL }), {
    fetch: async () => new Response('{}', { status: 200 }),
  })
  assert.equal(ok.uid, 'u-fixture')
  await assert.rejects(teleagentSpec.parseCredential(JSON.stringify({ token: TOKEN, installId: INSTALL }), {
    fetch: async () => new Response('{}', { status: 401 }),
  }), /上游拒绝/)
  const offline = await teleagentSpec.parseCredential(JSON.stringify({ token: TOKEN, installId: INSTALL }), {
    fetch: async () => { throw new Error('network down') },
  })
  assert.equal(offline.credential.userId, 'u-fixture')
  await assert.rejects(teleagentSpec.parseCredential('not json', {}), /JSON/)
})

test('TeleAgent 额度只读 userCenter，目录缓存缺席时回落兜底表', async () => {
  const calls = []
  const handle = { entry: { uid: 'u-fixture' }, isAccountCurrent: async () => true, getCredential: async () => CRED,
    async fetch(url, init) { calls.push({ url, token: init.headers['X-Token'] }); return Response.json({ data: quota }) } }
  const usageView = await teleagentSpec.fetchUsage(handle, {})
  assert.equal(usageView.balance, 12.45)
  assert.equal(usageView.plan, '测试套餐')
  assert.match(calls[0].url, /companyStore\/userCenter$/)
  assert.equal(calls[0].token, TOKEN)
  const rows = await teleagentSpec.fetchModels(handle, {})
  assert.deepEqual(rows.map(r => r.id), TELEAGENT_FALLBACK_MODELS.map(r => r.id))
  // 凭据过期：额度报 auth_expired，目录返回空而不是兜底表。
  const stale = { ...handle, getCredential: async () => ({ ...CRED, expiresAt: Date.now() - 1 }) }
  assert.equal((await teleagentSpec.fetchUsage(stale, {})).error, 'auth_expired')
  assert.deepEqual(await teleagentSpec.fetchModels(stale, {}), [])
})

// ── 自动续期 ────────────────────────────────────────────────────────────────
const renewReply = () => new Response(
  JSON.stringify({ code: 0, data: { accessToken: TOKEN, expiresIn: 604799 } }),
  { headers: [['content-type', 'application/json'], ['set-cookie', 'operationToken=rolled-value; Max-Age=2505600']] },
)
const renewHandle = (cred, onRefresh) => {
  let saved = null
  return {
    entry: { id: 'acc-fixture' },
    isAccountCurrent: async () => true,
    getCredential: async () => saved ?? cred,
    saveCredential: async (next, prior) => { assert.equal(prior.token, cred.token); saved = next; return true },
    get saved() { return saved },
    fetch: async url => {
      if (/token-refresh/.test(String(url))) { onRefresh(); return renewReply() }
      return Response.json({ data: quota })
    },
  }
}

test('TeleAgent token 临期时用网页会话续期，滚动会话存回凭据，并发共享一次', async () => {
  let calls = 0
  const near = { ...CRED, expiresAt: Date.now() + 3_600_000, session: 'session-fixture', sessionExpiresAt: Date.now() + 29 * 86400_000 }
  const handle = renewHandle(near, () => { calls++ })
  const [a, b] = await Promise.all([teleagentSpec.fetchUsage(handle, {}), teleagentSpec.fetchUsage(handle, {})])
  assert.equal(a.balance, 12.45)
  assert.equal(b.balance, 12.45)
  assert.equal(calls, 1, '并发只续一次')
  assert.equal(handle.saved.session, 'rolled-value')
  assert.ok(handle.saved.sessionExpiresAt > Date.now())
  assert.ok(handle.saved.expiresAt > Date.now() + 6 * 86400_000)
})

test('TeleAgent token 充裕时不续期；无会话时照用有效 token，过期则判重新登录', async () => {
  let calls = 0
  // 充裕：不触发续期。
  const fresh = renewHandle({ ...CRED, session: 'session-fixture' }, () => { calls++ })
  assert.equal((await teleagentSpec.fetchUsage(fresh, {})).balance, 12.45)
  assert.equal(calls, 0)
  // 临期但没有会话（本机导入 / 粘贴凭据）：token 还有效就照用，不编造续期。
  const noSession = renewHandle({ ...CRED, expiresAt: Date.now() + 3_600_000 }, () => { calls++ })
  assert.equal((await teleagentSpec.fetchUsage(noSession, {})).balance, 12.45)
  assert.equal(calls, 0)
  // 已过期且无会话：判重新登录。
  const dead = renewHandle({ ...CRED, expiresAt: Date.now() - 1 }, () => { calls++ })
  assert.equal((await teleagentSpec.fetchUsage(dead, {})).error, 'auth_expired')
  assert.equal(calls, 0)
  // 会话也过期：同样判重新登录，不拿过期会话去打端点。
  const bothDead = renewHandle({ ...CRED, expiresAt: Date.now() - 1, session: 's', sessionExpiresAt: Date.now() - 1 }, () => { calls++ })
  assert.equal((await teleagentSpec.fetchUsage(bothDead, {})).error, 'auth_expired')
  assert.equal(calls, 0)
})

test('TeleAgent 续期回执身份不符或会话被拒时不覆盖本地凭据', async () => {
  const near = { ...CRED, expiresAt: Date.now() + 3_600_000, session: 'session-fixture' }
  // 会话被拒（40115）：不保存，报重新登录。
  let saved = null
  const rejected = {
    entry: { id: 'acc-reject' }, isAccountCurrent: async () => true,
    getCredential: async () => near,
    saveCredential: async next => { saved = next; return true },
    fetch: async url => /token-refresh/.test(String(url))
      ? Response.json({ code: 40115, message: 'session not found' })
      : Response.json({ data: quota }),
  }
  assert.equal((await teleagentSpec.fetchUsage(rejected, {})).error, 'auth_expired')
  assert.equal(saved, null)
  // 续期回执换成别的账号：拒绝覆盖。
  const otherPayload = { exp: Math.floor(Date.now() / 1000) + 604799, userId: 'someone-else', tenant: 't-fixture' }
  const otherToken = `t-fixture:${b64url({ alg: 'HS256' })}.${b64url(otherPayload)}.sig-segment-fixture`
  let saved2 = null
  const crossed = {
    entry: { id: 'acc-cross' }, isAccountCurrent: async () => true,
    getCredential: async () => near,
    saveCredential: async next => { saved2 = next; return true },
    fetch: async url => /token-refresh/.test(String(url))
      ? Response.json({ code: 0, data: { accessToken: otherToken, expiresIn: 604799 } })
      : Response.json({ data: quota }),
  }
  assert.equal((await teleagentSpec.fetchUsage(crossed, {})).error, 'auth_expired')
  assert.equal(saved2, null)
})

// ── 真实管理器装配 ──────────────────────────────────────────────────────────
test('TeleAgent 接入真实管理器：粘贴登录、显式启停、选路与流式调用', async t => {
  assert.equal(managedProvider('teleagent'), teleagentSpec)
  const dir = await mkdtemp(join(tmpdir(), 'teleagent-spec-'))
  const storage = new Map()
  let adapter, sends = 0
  const host = {
    get(key) { return this[key] },
    credentials: {
      async resolve(ref) { return storage.has(ref) ? { value: storage.get(ref) } : null },
      async set(ref, value) { storage.set(ref, value) },
      async delete(ref) { storage.delete(ref) },
    },
    llm: { registerAdapter(_ids, x) { adapter = x; return () => { adapter = null } } },
  }
  const manager = createManagedChannelManager(host, teleagentSpec, {
    stateFile: join(dir, 'state.json'),
    createAdapter: async ({ selectTransport }) => ({ adapter: { selectTransport } }),
    fetch: async (url, init) => {
      if (/userCenter/.test(String(url))) return Response.json({ data: quota })
      sends++
      assert.equal(init.headers.get('x-superagent-install-id'), INSTALL)
      return sse(first, last, '[DONE]')
    },
  })
  t.after(async () => { manager.dispose(); await rm(dir, { recursive: true, force: true }) })
  const call = (method, args = {}) => manager.call('managed.' + method, { provider: 'teleagent', ...args })
  const account = await call('importCredential', { credential: JSON.stringify({ token: TOKEN, installId: INSTALL, deviceId: 'dev-fixture' }) })
  assert.equal(account.registered, false)
  assert.equal((await manager.collectSnapshot()).accounts[0].balance, 12.45)
  assert.equal((await call('setEnabled', { enabled: true })).registered, true)
  const route = await adapter.selectTransport('chat-pro', {})
  const res = await route.fetch(chatUrl, { method: 'POST', body: chatBody() })
  assert.match(await res.text(), /正文/)
  assert.equal(sends, 1)
  await call('setEnabled', { enabled: false })
  assert.equal(adapter, null)
})
