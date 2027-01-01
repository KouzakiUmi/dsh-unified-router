import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { minimaxCodeSpec as spec } from '../lib/managed-providers/minimax-code.js'
import {
  __testing as auth, freshMiniMaxCredential, miniMaxBusinessRequest, miniMaxUid, refreshMiniMaxCredential, sanitizeMiniMaxCredential, signedRequest,
} from '../lib/managed-providers/minimax-code-auth.js'
import { __testing as transportTesting, createMiniMaxTransport, miniMaxQuotaRefusals, turnHeaders } from '../lib/managed-providers/minimax-code-transport.js'
import { minimaxCodeCheckin, minimaxCodeCheckinStatus } from '../lib/managed-providers/minimax-code-checkin.js'

// 不触达真实网络：所有请求由夹具 fetch 应答。
const md5 = value => createHash('md5').update(value).digest('hex')
const jwt = claims => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`
const access = jwt({ sub: 'fixture-sub', scope: 'agent.default' })
const credential = (extra = {}) => ({ version: 2, region: 'cn', accessToken: access, refreshToken: 'refresh-1',
  expiresAtMs: Date.now() + 3_600_000, loginEpoch: '11111111-2222-4333-8444-555555555555', subject: 'fixture-sub', ...extra })
const form = init => Object.fromEntries(new URLSearchParams(init.body))

function handle(fetchImpl, initial = credential()) {
  let stored = initial
  const saved = []
  return {
    entry: { id: 'minimax-code-12345678', enabled: true }, fetch: fetchImpl, signal: new AbortController().signal,
    isAccountCurrent: async () => true, getCredential: async () => stored,
    saveCredential: async next => { stored = next; saved.push(next); return true },
    saveCredentialPatch: async (patch, expected) => {
      if (expected && (stored.accessToken !== expected.accessToken || stored.refreshToken !== expected.refreshToken || stored.loginEpoch !== expected.loginEpoch)) return null
      stored = { ...stored, ...patch }
      saved.push(stored)
      return stored
    },
    saved, get stored() { return stored },
  }
}

test('设备码登录对齐官方参数：PKCE S256、mcode-public、轮询 pending → 令牌，授权页带官方 surface 参数', async () => {
  const calls = [], opened = [], notified = []
  const fetchImpl = async (url, init) => {
    const href = String(url)
    calls.push([href, init])
    if (href === auth.DEVICE_ENDPOINT) return Response.json({ device_code: 'dev-1', user_code: 'ABCD-EFGH', verification_uri: 'https://account.minimax.cn/device', expires_in: 600, interval: 0.001 })
    if (href === auth.TOKEN_ENDPOINT) {
      const tokenCalls = calls.filter(([u]) => u === auth.TOKEN_ENDPOINT).length
      return tokenCalls === 1 ? Response.json({ error: 'authorization_pending' }, { status: 400 })
        : Response.json({ access_token: access, refresh_token: 'refresh-1', token_type: 'Bearer', expires_in: 3600 })
    }
    if (href.startsWith('https://agent.minimaxi.com/v1/api/user/info?')) return Response.json({ data: { userInfo: { realUserID: '9001' } }, statusInfo: { code: 0 } })
    throw new Error('unexpected ' + href)
  }
  const result = await spec.loginWithBrowser({ fetch: fetchImpl, onUrl: (...a) => notified.push(a), openBrowser: url => opened.push(url) })
  const start = form(calls[0][1])
  assert.deepEqual(Object.keys(start).sort(), ['audience', 'client_id', 'code_challenge', 'code_challenge_method', 'scope'])
  assert.deepEqual([start.client_id, start.scope, start.audience, start.code_challenge_method], ['mcode-public', 'agent.default', 'agent-backend', 'S256'])
  const poll = form(calls[2][1])
  assert.equal(poll.grant_type, 'urn:ietf:params:oauth:grant-type:device_code')
  assert.equal(poll.device_code, 'dev-1')
  assert.equal(createHash('sha256').update(poll.code_verifier, 'ascii').digest('base64url'), start.code_challenge)
  const page = 'https://account.minimax.cn/device?client_surface=tui&download_source=mcode-internal'
  assert.deepEqual(opened, [page]); assert.deepEqual(notified, [[page, 'ABCD-EFGH']])
  assert.equal(result.credential.realUserID, '9001')
  assert.equal(result.uid, miniMaxUid(result.credential)); assert.match(result.uid, /^mc-[0-9a-f]{32}$/)
  assert.doesNotMatch(JSON.stringify({ uid: result.uid, name: result.name }), /refresh|fixture-sub|eyJ/)
})

test('拒绝授权与非官方授权页都不算登录成功', async () => {
  const denied = async url => String(url) === auth.DEVICE_ENDPOINT
    ? Response.json({ device_code: 'd', user_code: 'C', verification_uri: 'https://account.minimax.cn/device', expires_in: 60, interval: 0.001 })
    : Response.json({ error: 'access_denied' }, { status: 400 })
  await assert.rejects(spec.loginWithBrowser({ fetch: denied, openBrowser() {} }), /拒绝/)
  const foreign = async () => Response.json({ device_code: 'd', user_code: 'C', verification_uri: 'https://evil.invalid/device', expires_in: 60 })
  await assert.rejects(spec.loginWithBrowser({ fetch: foreign, openBrowser: () => assert.fail('不得打开') }), /登录失败/)
})

test('凭据白名单：只收 v2 国内 OAuth 记录；临近过期按 refresh_token 续期、并发只续一次并写回', async () => {
  assert.equal(sanitizeMiniMaxCredential({ ...credential(), region: 'en' }), null)
  assert.equal(sanitizeMiniMaxCredential({ version: 1, profileId: 'a'.repeat(32) }), null, '旧版 CLI 目录绑定需重新登录')
  assert.deepEqual(Object.keys(sanitizeMiniMaxCredential({ ...credential(), extra: 'x' })).sort(),
    ['accessToken', 'expiresAtMs', 'loginEpoch', 'refreshToken', 'region', 'subject', 'version'])
  let refreshes = 0
  const h = handle(async (url, init) => {
    assert.equal(String(url), auth.TOKEN_ENDPOINT)
    const body = form(init)
    assert.deepEqual([body.grant_type, body.refresh_token, body.client_id], ['refresh_token', 'refresh-1', 'mcode-public'])
    refreshes += 1
    return Response.json({ access_token: jwt({ scope: 'agent.default' }), token_type: 'bearer', expires_in: 3600 })
  }, credential({ expiresAtMs: Date.now() + 1000 }))
  const [a, b] = await Promise.all([freshMiniMaxCredential(h), freshMiniMaxCredential(h)])
  assert.equal(refreshes, 1); assert.equal(a, b)
  assert.equal(a.refreshToken, 'refresh-1', '响应缺 refresh_token 时沿用旧值')
  assert.equal(a.subject, 'fixture-sub', '续期不丢账号标识')
  assert.equal(h.saved.length, 1)
  const expired = handle(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }), credential({ expiresAtMs: 0 }))
  await assert.rejects(freshMiniMaxCredential(expired), { code: 'MINIMAX_AUTH' })
})

test('MiniMax 轮换保存失败时在内存保留新令牌，下次补存且不重发旧 refresh token', async () => {
  const rotated = jwt({ scope: 'agent.default', n: 2 })
  let refreshes = 0
  const h = handle(async () => Response.json({ access_token: rotated, token_type: 'Bearer', expires_in: 3600 }),
    credential({ expiresAtMs: 0 }))
  const savePatch = h.saveCredentialPatch
  h.saveCredentialPatch = async () => null
  assert.equal((await freshMiniMaxCredential(h)).accessToken, rotated)
  assert.equal(h.stored.accessToken, access, '保存失败时磁盘仍旧值')
  assert.equal((await freshMiniMaxCredential(h)).accessToken, rotated, '下次仍使用内存新令牌')
  assert.equal(refreshes, 0)
  h.saveCredentialPatch = async (patch, expected) => {
    assert.equal(expected.refreshToken, 'refresh-1')
    return savePatch(patch, expected)
  }
  const fetchImpl = h.fetch
  h.fetch = async (...args) => { refreshes++; return fetchImpl(...args) }
  assert.equal((await freshMiniMaxCredential(h)).accessToken, rotated)
  assert.equal(refreshes, 0, '已消费的 refresh token 绝不重发')
  assert.equal(h.stored.accessToken, rotated, '下次使用补存成功')
})

test('MiniMax 令牌响应：token_type/scope 缺席继承请求，access/refresh/expires 必填', () => {
  const plainAccess = jwt({ sub: 'fixture-sub' })
  const next = auth.tokenResult({ access_token: plainAccess, refresh_token: 'r', expires_in: 60 })
  assert.equal(next.accessToken, plainAccess)
  assert.equal(auth.tokenResult({ access_token: plainAccess, refresh_token: 'r', expires_in: 60, scope: 'agent.default' }).refreshToken, 'r')
  for (const body of [
    { refresh_token: 'r', expires_in: 60 },
    { access_token: access, expires_in: 60 },
    { access_token: access, refresh_token: 'r' },
    { access_token: access, refresh_token: 'r', expires_in: 60, token_type: 'mac' },
    { access_token: access, refresh_token: 'r', expires_in: 60, scope: 'other' },
  ]) assert.throws(() => auth.tokenResult(body), { code: 'MINIMAX_AUTH' })
})

test('MiniMax 设备码轮询对临时失败指数退避并复用 device code/verifier，终态错误不重试', async () => {
  const forms = []
  let polls = 0
  const fetchImpl = async (url, init) => {
    if (String(url) === auth.DEVICE_ENDPOINT) return Response.json({ device_code: 'dev-retry', user_code: 'RETRY',
      verification_uri: 'https://account.minimax.cn/device', expires_in: 600, interval: 0.001 })
    if (String(url) === auth.TOKEN_ENDPOINT) {
      forms.push(form(init))
      if (++polls === 1) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' })
      return Response.json({ access_token: access, refresh_token: 'r', token_type: 'Bearer', expires_in: 3600 })
    }
    if (String(url).startsWith('https://agent.minimaxi.com/v1/api/user/info?')) return Response.json({ data: { userInfo: { realUserID: '1' } } })
    throw new Error('unexpected')
  }
  await spec.loginWithBrowser({ fetch: fetchImpl })
  assert.equal(forms.length, 2)
  assert.deepEqual(forms[0], forms[1])
  assert.equal(forms[0].device_code, 'dev-retry')
  assert.ok(forms[0].code_verifier)
  for (const status of [408, 429, 500, 503]) assert.equal(auth.transientDeviceError({ status }), true)
  assert.equal(auth.transientDeviceError({ status: 400, code: 'invalid_json_response' }), true)
  for (const code of ['invalid_grant', 'access_denied', 'expired_token', 'invalid_client']) {
    assert.equal(auth.transientDeviceError({ status: 400, code }), false)
  }
  let deniedPolls = 0
  await assert.rejects(spec.loginWithBrowser({ fetch: async url => {
    if (String(url) === auth.DEVICE_ENDPOINT) return Response.json({ device_code: 'd', user_code: 'D', verification_uri: 'https://account.minimax.cn/device', expires_in: 60, interval: 0.001 })
    deniedPolls++
    return Response.json({ error: 'invalid_grant' }, { status: 400 })
  } }), /登录失败/)
  assert.equal(deniedPolls, 1)
})

test('MiniMax 鉴权失败仅 invalid_grant + 400 算签出，临时续期与业务 403 保留凭据', async () => {
  const expired = handle(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }), credential({ expiresAtMs: 0 }))
  await assert.rejects(freshMiniMaxCredential(expired), { code: 'MINIMAX_AUTH' })
  for (const [error, status] of [['invalid_grant', 503], ['invalid_client', 400], ['temporarily_unavailable', 429]]) {
    const temporary = handle(async () => Response.json({ error }, { status }), credential({ expiresAtMs: 0 }))
    await assert.rejects(refreshMiniMaxCredential(temporary.fetch, temporary.stored), error => error.code !== 'MINIMAX_AUTH')
    assert.equal(temporary.stored.refreshToken, 'refresh-1')
  }
  const forbidden = handle(async () => new Response('private', { status: 403 }), credential({ realUserID: '42' }))
  await assert.rejects(miniMaxBusinessRequest(forbidden, { path: '/fixture/business' }), error => error.code !== 'MINIMAX_AUTH')
  assert.equal(forbidden.stored.refreshToken, 'refresh-1')
})

test('MiniMax 身份补全晚于轮换只合并字段，不回滚旧令牌', async () => {
  const identityEntered = Promise.withResolvers(), releaseIdentity = Promise.withResolvers()
  const rotated = jwt({ scope: 'agent.default', n: 2 }), sent = []
  const h = handle(async (url, init) => {
    const u = new URL(url)
    if (u.pathname === '/v1/api/user/info') {
      identityEntered.resolve(); await releaseIdentity.promise
      return Response.json({ data: { userInfo: { realUserID: '77' } } })
    }
    if (String(url) === auth.TOKEN_ENDPOINT) return Response.json({ access_token: rotated, token_type: 'Bearer', expires_in: 3600 })
    sent.push(new Headers(init.headers).get('authorization'))
    return Response.json({ data: { ok: true } })
  }, credential({ expiresAtMs: Date.now() + 3_600_000 }))
  try {
    const pending = miniMaxBusinessRequest(h, { path: '/fixture/business' })
    await identityEntered.promise
    await freshMiniMaxCredential(h, { force: true })
    assert.equal(h.stored.accessToken, rotated)
    releaseIdentity.resolve()
    assert.deepEqual(await pending, { ok: true })
    assert.equal(h.stored.accessToken, rotated, '迟到的身份补全不得覆盖已轮换令牌')
    assert.equal(h.stored.realUserID, '77')
    assert.deepEqual(sent, [`Bearer ${rotated}`])
  } finally { releaseIdentity.resolve() }
})

test('MiniMax 401 续轮换保留已补全身份，身份保存失败也不阻断本次只读业务', async () => {
  const rotated = jwt({ scope: 'agent.default', n: 2 })
  let businessCalls = 0
  const h = handle(async url => {
    const u = new URL(url)
    if (u.pathname === '/v1/api/user/info') return Response.json({ data: { userInfo: { realUserID: '77' } } })
    if (String(url) === auth.TOKEN_ENDPOINT) return Response.json({ access_token: rotated, token_type: 'Bearer', expires_in: 3600 })
    businessCalls += 1
    return businessCalls === 1 ? new Response('{}', { status: 401 }) : Response.json({ data: { ok: true } })
  }, credential({ expiresAtMs: Date.now() + 3_600_000 }))
  assert.deepEqual(await miniMaxBusinessRequest(h, { path: '/fixture/business' }), { ok: true })
  assert.equal(h.stored.accessToken, rotated)
  assert.equal(h.stored.realUserID, '77', '轮换不能丢掉先补全的身份')

  const unsaved = handle(async url => new URL(url).pathname === '/v1/api/user/info'
    ? Response.json({ data: { userInfo: { realUserID: '88' } } })
    : Response.json({ data: { ok: true } }), credential({ expiresAtMs: Date.now() + 3_600_000 }))
  unsaved.saveCredentialPatch = async () => null
  assert.deepEqual(await miniMaxBusinessRequest(unsaved, { path: '/fixture/business' }), { ok: true })
  assert.equal(unsaved.stored.accessToken, access)
  assert.equal(unsaved.stored.realUserID, undefined, '身份保存失败不能写回旧整份凭据')
})

test('业务签名与官方 sYe 一致', () => {
  const now = 1_700_000_000_123
  const { url, init } = signedRequest({ path: '/minimax-cloud/api/v1/signin/claim', method: 'POST', accessToken: 't', realUserID: '42', body: '{}', now })
  assert.equal(url.origin, 'https://agent.minimaxi.com')
  for (const [k, v] of [['device_platform', 'web'], ['biz_id', '3'], ['app_id', '3001'], ['version_code', '22201'], ['is_desktop', '1'],
    ['desktop_version', '0.8.8'], ['unix', String(now)], ['user_id', '42'], ['client', 'mcode'], ['browser_name', 'mcode'], ['lang', 'zh']]) {
    assert.equal(url.searchParams.get(k), v, k)
  }
  assert.ok(url.searchParams.get('timezone_id'))
  const ts = Math.floor(now / 1000)
  assert.equal(init.headers['x-signature'], md5(`${ts}${auth.SIGN_SALT}{}`))
  assert.equal(init.headers.yy, md5(`${encodeURIComponent(url.pathname + url.search)}_{}${md5(String(now))}ooui`))
  assert.equal(init.headers['User-Agent'], 'MiniMaxCode'); assert.equal(init.headers.Authorization, 'Bearer t')
})

test('推理出站对齐官方托管路由：Bearer + sk-xxx、Mavis 会话/轮次头，删掉强制思考模型的 thinking；401 续期重放一次', async () => {
  const sent = []
  let first = true
  const h = handle(async (url, init) => {
    if (String(url) === auth.TOKEN_ENDPOINT) return Response.json({ access_token: jwt({ scope: 'agent.default', n: 2 }), token_type: 'Bearer', expires_in: 3600 })
    sent.push([String(url), init])
    if (first) { first = false; return new Response('{}', { status: 401 }) }
    return new Response('data: {}\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const transport = createMiniMaxTransport(h, { modelId: 'MiniMax-M4' })
  const body = { model: 'MiniMax-M4', stream: true, max_tokens: 8, thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
    messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'r', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] }] }
  const response = await transport.fetch(transportTesting.ENDPOINT, { method: 'POST', headers: { 'x-api-key': 'minimax-code', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(body) },
    { request: { sessionId: 'session-1' }, row: { id: 'MiniMax-M4' } })
  assert.equal(response.status, 200)
  assert.equal(sent.length, 2)
  const [url, init] = sent[1], headers = new Headers(init.headers)
  assert.equal(url, 'https://agent.minimax.cn/mavis/api/v1/llm/v1/messages')
  assert.equal(headers.get('x-api-key'), 'sk-xxx')
  assert.notEqual(headers.get('authorization'), new Headers(sent[0][1].headers).get('authorization'), '重放使用续期后的令牌')
  assert.equal(headers.get('user-agent'), 'MiniMaxAgent')
  assert.equal(headers.get('x-mavis-session-id'), 'session-1')
  assert.equal(headers.get('x-mavis-agent-id'), 'main')
  assert.equal(headers.get('x-mavis-turn-phase'), 'iteration')
  assert.equal(headers.get('accept-encoding'), 'identity', 'SSE 不得被 gzip 缓冲')
  assert.equal(headers.get('anthropic-version'), '2023-06-01')
  const outgoing = JSON.parse(init.body)
  assert.equal(outgoing.thinking, undefined); assert.deepEqual(outgoing.output_config, { effort: 'high' }, '只保留用户选定的思考深度'); assert.equal(outgoing.max_tokens, 8)
  assert.deepEqual(transportTesting.managedBody({ thinking: { type: 'disabled' }, output_config: { effort: 'high', format: {} } }), {}, '关闭思考或未选档位不发 effort')
  assert.deepEqual(transportTesting.managedBody({ output_config: { effort: 'default' } }), {})
  // 同一用户轮次的首调与工具续调共用轮次 ID。
  const initial = turnHeaders({ messages: body.messages.slice(0, 1) }, { sessionId: 'session-1' })
  assert.equal(initial.phase, 'initial'); assert.equal(initial.turnId, headers.get('x-mavis-turn-id'))
  assert.equal((await transport.fetch(transportTesting.ENDPOINT, { method: 'POST', body: JSON.stringify({ ...body, model: 'MiniMax-M3' }) })).status, 400, '不得改用其他型号')
})

test('推理地址校验容忍 pi-ai 的 ?beta=true，出站仍是裸官方端点；其它 query/path 拒绝', async () => {
  const sent = []
  const h = handle(async (url, init) => {
    if (String(url) === auth.TOKEN_ENDPOINT) return Response.json({ access_token: jwt({ scope: 'agent.default', n: 2 }), token_type: 'Bearer', expires_in: 3600 })
    sent.push(String(url))
    return new Response('data: {}\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const transport = createMiniMaxTransport(h, { modelId: 'MiniMax-M4' })
  const body = JSON.stringify({ model: 'MiniMax-M4', messages: [{ role: 'user', content: 'hi' }] })
  // pi-ai 实际发出的形状（Anthropic SDK beta 端点恒带 ?beta=true，即使无 beta 特性）。
  const ok = await transport.fetch(`${transportTesting.ENDPOINT}?beta=true`, { method: 'POST', body }, {})
  assert.equal(ok.status, 200)
  assert.deepEqual(sent, ['https://agent.minimax.cn/mavis/api/v1/llm/v1/messages'], 'SDK 的附加 query 不转发上游')
  // Request 对象形态同样容忍。
  const okReq = await transport.fetch(new Request(`${transportTesting.ENDPOINT}?beta=true`, { method: 'POST', body }), {}, {})
  assert.equal(okReq.status, 200)
  // 其它 query、path、host 仍然拒绝（不放宽成任意地址）。
  for (const bad of [
    `${transportTesting.ENDPOINT}?beta=false`,
    `${transportTesting.ENDPOINT}?foo=1`,
    'https://agent.minimax.cn/mavis/api/v1/llm/v1/messages/count_tokens',
    'https://evil.example.com/mavis/api/v1/llm/v1/messages',
    'not-a-url',
  ]) {
    assert.equal((await transport.fetch(bad, { method: 'POST', body }, {})).status, 400, bad)
  }
})

test('推理 403/5xx 不透传上游正文', async () => {
  const transport = createMiniMaxTransport(handle(async () => new Response('secret-upstream-detail', { status: 503 })), { modelId: 'MiniMax-M4' })
  const response = await transport.fetch(transportTesting.ENDPOINT, { method: 'POST', body: JSON.stringify({ model: 'MiniMax-M4', messages: [] }) })
  assert.equal(response.status, 502)
  assert.doesNotMatch(await response.text(), /secret-upstream-detail/)
})

test('MiniMax 强制续期临时失败返回暂时错误，不伪装成签出', async () => {
  const h = handle(async () => new Response('private', { status: 503 }), credential({ expiresAtMs: 0 }))
  const transport = createMiniMaxTransport(h, { modelId: 'MiniMax-M4' })
  const response = await transport.fetch(transportTesting.ENDPOINT, { method: 'POST', body: JSON.stringify({ model: 'MiniMax-M4', messages: [] }) })
  assert.equal(response.status, 401)
  assert.match(await response.text(), /续期暂时失败/)
  assert.equal(h.stored.refreshToken, 'refresh-1')
})

test('额度耗尽拒单转账号级 429 换号；频率限制 429 原样透传（对齐 magpie minimax）', async () => {
  const body = JSON.stringify({ model: 'MiniMax-M4', messages: [] })
  const mk = upstream => createMiniMaxTransport(handle(async (url) => {
    if (String(url) === auth.TOKEN_ENDPOINT) return Response.json({ access_token: jwt({ scope: 'agent.default', n: 2 }), token_type: 'Bearer', expires_in: 3600 })
    return upstream()
  }), { modelId: 'MiniMax-M4' })
  const ask = t => t.fetch(transportTesting.ENDPOINT, { method: 'POST', body }, {})

  // ① 402 + 额度文案 → 429 + retry-after（无上游时长时到 UTC+8 次日 0 点），账号级。
  const quota = await ask(mk(() => new Response(JSON.stringify({ base_resp: { status_code: 1004, status_msg: 'insufficient balance' } }), { status: 402 })))
  assert.equal(quota.status, 429)
  assert.equal(spec.rateLimitScope(quota), 'account')
  assert.ok(miniMaxQuotaRefusals.has(quota))
  const retry = Number(quota.headers.get('retry-after'))
  const dayEnd = (Date.now() + 8 * 3_600_000) % 86_400_000
  assert.ok(retry > 0 && retry <= 86_400, '冷却不超过一天')
  assert.doesNotMatch(await quota.text(), /insufficient balance/, '不透传上游原文')

  // ② 403 + 中文额度文案同样转账号级；上游给了 Retry-After 就用它。
  const quota403 = await ask(mk(() => new Response('{"error":{"message":"当前账号积分不足"}}', { status: 403, headers: { 'retry-after': '120' } })))
  assert.equal(quota403.status, 429)
  assert.equal(spec.rateLimitScope(quota403), 'account')
  assert.equal(Number(quota403.headers.get('retry-after')), 120)

  // ③ 429 + 额度文案 → 账号级（magpie 同口径）。
  const quota429 = await ask(mk(() => new Response('{"error":{"message":"credits exhausted"}}', { status: 429 })))
  assert.equal(quota429.status, 429)
  assert.equal(spec.rateLimitScope(quota429), 'account')

  // ④ 模型级 1008 在额度文案前识别：只冷却当前账号×模型，绝不按账号额度耗尽处理。
  for (const [status, payload] of [
    [402, { base_resp: { status_code: 1008, status_msg: 'insufficient balance' } }],
    [403, { error: { message: 'insufficient balance (1008)' } }],
    [429, 'insufficient balance (1008)'],
  ]) {
    const unpaid = await ask(mk(() => typeof payload === 'string' ? new Response(payload, { status }) : Response.json(payload, { status })))
    assert.equal(unpaid.status, 429)
    assert.equal(spec.rateLimitScope(unpaid), 'account-model')
    assert.equal(miniMaxQuotaRefusals.has(unpaid), false)
    assert.match((await unpaid.json()).error.message, /其他模型不受影响/)
  }

  // ⑤ 无额度信号的 429 是频率限制：保留状态码与 Retry-After，正文固定、当前账号×模型。
  const rate = await ask(mk(() => new Response('{"error":{"message":"rate limit, slow down"}}', { status: 429, headers: { 'retry-after': '30' } })))
  assert.equal(rate.status, 429)
  assert.equal(spec.rateLimitScope(rate), 'provider')
  assert.equal(rate.headers.get('retry-after'), '30')
  assert.doesNotMatch(await rate.text(), /slow down/, '频控响应不暴露上游原文')

  // ⑥ 403 无额度文案仍是权限错误（不转账号级）。
  const denied = await ask(mk(() => new Response('{"error":{"message":"model not allowed"}}', { status: 403 })))
  assert.equal(denied.status, 403)
  assert.equal(spec.rateLimitScope(denied), 'provider')
  for (const message of ['权限不足', '上下文达到上限', 'failed to query credit balance', '积分即将用完']) {
    const other = await ask(mk(() => Response.json({ error: { message } }, { status: 429 })))
    assert.equal(spec.rateLimitScope(other), 'provider', message)
    assert.doesNotMatch(await other.text(), new RegExp(message))
  }
})

test('MiniMax 套餐窗口归零但当前模型仍有适用积分时 ready，仅适用积分为 0/未知才 empty', () => {
  const account = { plan: 'M Plan Go', windows: [
    { name: '5 小时额度', period: '5h', quotaRole: 'primary', unit: '%', balance: 0, limit: 100 },
    { name: '每周额度', period: '7d', quotaRole: 'primary', unit: '%', balance: 0, limit: 100 },
    { name: '赠送积分', creditKind: 'free', quotaRole: 'reference', unit: '积分', balance: 10, models: ['MiniMax-M3.1-Flash'] },
    { name: '已购积分', creditKind: 'purchased', quotaRole: 'reference', unit: '积分', balance: 0, models: ['MiniMax-M3.1-Flash', 'MiniMax-M4', 'DeepSeek-Flash'] },
  ] }
  assert.equal(spec.quotaStateForModel(account, { id: 'MiniMax-M3.1-Flash' }), 'ready')
  assert.equal(spec.quotaStateForModel(account, { id: 'MiniMax-M4' }), 'empty')
  assert.equal(spec.quotaStateForModel(account, { id: 'DeepSeek-Flash' }), 'empty')
  account.windows[2].balance = 0
  account.windows[3].balance = 5
  assert.equal(spec.quotaStateForModel(account, { id: 'MiniMax-M3.1-Flash' }), 'ready')
  assert.equal(spec.quotaStateForModel(account, { id: 'DeepSeek-Flash' }), 'ready')
  account.windows[3].balance = undefined
  assert.equal(spec.quotaStateForModel(account, { id: 'DeepSeek-Flash' }), 'empty', '未知积分不能当可用')
})

const panel = (todayStatus, extra = {}) => ({ scene: 2, days: Array.from({ length: 7 }, (_, i) => ({
  day_no: i + 1, points: 10 * (i + 1), is_today: i === 2, status: i < 2 ? 3 : i === 2 ? todayStatus : 1,
})), ...extra })

test('签到：先读面板，可领才提交；只认官方回执', async () => {
  const paths = []
  let statusReads = 0
  const fetchImpl = async (url, init) => {
    const u = new URL(url)
    paths.push([init.method, u.pathname])
    if (u.pathname.endsWith('/signin/status')) return Response.json({ base_resp: { status_code: 0 }, data: panel(++statusReads === 1 ? 2 : 3) })
    if (u.pathname.endsWith('/signin/claim')) return Response.json({ base_resp: { status_code: 0 }, data: { claim_id: 'c1', claim_result: 1, day_no: 3, points: 30, expire_at_ms: 1, panel: panel(3) } })
    throw new Error('unexpected')
  }
  const h = handle(fetchImpl, credential({ realUserID: '42' }))
  assert.deepEqual(await minimaxCodeCheckin(h), { outcome: 'claimed', credit: 30, streak: 3 })
  assert.deepEqual(paths, [['GET', '/minimax-cloud/api/v1/signin/status'], ['POST', '/minimax-cloud/api/v1/signin/claim'], ['GET', '/minimax-cloud/api/v1/signin/status']])
  const done = handle(async () => Response.json({ data: panel(3) }), credential({ realUserID: '42' }))
  assert.deepEqual(await minimaxCodeCheckin(done), { outcome: 'already-claimed', streak: 3 })
  assert.deepEqual(await minimaxCodeCheckinStatus(done), { outcome: 'done', credit: 30, streak: 3 })
  const ambiguous = handle(async url => new URL(url).pathname.endsWith('/status') ? Response.json({ data: panel(2) }) : new Response('x', { status: 500 }), credential({ realUserID: '42' }))
  assert.deepEqual(await minimaxCodeCheckin(ambiguous), { outcome: 'pending', pendingReason: 'response-unconfirmed' })
  const unreadable = handle(async () => Response.json({ data: { days: [] } }), credential({ realUserID: '42' }))
  assert.deepEqual(await minimaxCodeCheckin(unreadable), { outcome: 'failed', unsubmitted: true })
})

test('MiniMax 签到最小回执即成功；明确 4xx/业务拒绝记 failed，5xx 仍 pending', async () => {
  let reads = 0
  const minimal = handle(async url => new URL(url).pathname.endsWith('/status')
    ? Response.json({ data: panel(++reads === 1 ? 2 : 3) })
    : Response.json({ data: { claim_result: 1, points: 30, day_no: 3 } }), credential({ realUserID: '42' }))
  assert.deepEqual(await minimaxCodeCheckin(minimal), { outcome: 'claimed', credit: 30, streak: 3 })
  reads = 0
  const already = handle(async url => new URL(url).pathname.endsWith('/status')
    ? Response.json({ data: panel(++reads === 1 ? 2 : 3) })
    : Response.json({ data: { claim_result: 2, points: 30, day_no: 3 } }), credential({ realUserID: '42' }))
  assert.deepEqual(await minimaxCodeCheckin(already), { outcome: 'already-claimed', credit: 30, streak: 3 })
  for (const [reply, outcome] of [
    [() => new Response('private', { status: 403 }), 'failed'],
    [() => Response.json({ base_resp: { status_code: 40001, status_msg: 'private' } }), 'failed'],
    [() => Response.json({ data: { claim_result: 9, points: 30, day_no: 3 } }), 'failed'],
    [() => new Response('private', { status: 503 }), 'pending'],
  ]) {
    const h = handle(async url => new URL(url).pathname.endsWith('/status') ? Response.json({ data: panel(2) }) : reply(), credential({ realUserID: '42' }))
    assert.equal((await minimaxCodeCheckin(h)).outcome, outcome)
  }
})

test('MiniMax 领取回执成功但面板仍可领时记 pending，不重复提交', async () => {
  const h = handle(async url => new URL(url).pathname.endsWith('/status')
    ? Response.json({ data: panel(2) })
    : Response.json({ data: { claim_result: 1, points: 30, day_no: 3 } }), credential({ realUserID: '42' }))
  assert.deepEqual(await minimaxCodeCheckin(h), { outcome: 'pending', pendingReason: 'response-unconfirmed' })
})

test('MiniMax 面板 points 已是当日总额，不再叠加 bonus_points', async () => {
  const today = panel(3)
  today.days[2].points = 1000
  today.days[2].bonus_points = 600
  const h = handle(async () => Response.json({ data: today }), credential({ realUserID: '42' }))
  assert.deepEqual(await minimaxCodeCheckinStatus(h), { outcome: 'done', credit: 1000, streak: 3 })
})

test('签到缺 realUserID 时先读官方账号信息并写回凭据', async () => {
  const h = handle(async url => {
    const u = new URL(url)
    if (u.pathname === '/v1/api/user/info') {
      assert.equal(u.searchParams.get('device_platform'), 'mcode'); return Response.json({ data: { user_info: { real_user_id: '77' } } })
    }
    assert.equal(u.searchParams.get('user_id'), '77')
    return Response.json({ data: panel(3) })
  })
  assert.equal((await minimaxCodeCheckin(h)).outcome, 'already-claimed')
  assert.equal(h.stored.realUserID, '77')
})

test('规格：原生 OAuth 与 Anthropic 网关，不再依赖本机 CLI', () => {
  assert.deepEqual(spec.authMethods, ['browser'])
  assert.equal(spec.protocol, 'anthropic-messages')
  assert.equal(spec.baseUrl, 'https://agent.minimax.cn/mavis/api/v1/llm')
  assert.equal(spec.setupNotice, undefined); assert.equal(spec.releaseCredential, undefined)
  assert.equal(typeof spec.checkinStatus, 'function')
  assert.equal(spec.retryRateLimited, true); assert.equal(spec.retryModelCall, false); assert.equal(typeof spec.fetchUsage, 'function')
  // 额度耗尽拒单（传输层内部标记）→ 账号级；频率限制 429 → provider 级。
  assert.equal(spec.rateLimitScope({ status: 429, headers: new Headers({ 'retry-after': '60' }) }), 'provider', '上游自带 Retry-After 的频控不是账号耗尽')
})

import { fetchMiniMaxUsage, membershipOf, planWindows } from '../lib/managed-providers/minimax-code-usage.js'
import { miniMaxQuotaView } from '../lib/channel-contract.js'

test('额度：个人工作区 + 会员合并 + 套餐窗口，按官方字段读取', async () => {
  const calls = []
  const reset = Date.parse('2026-12-04T15:00:00Z'), week = Date.parse('2026-12-08T00:00:00Z'), expires = Date.parse('2027-01-01T00:00:00Z')
  const h = handle(async (url, init) => {
    const u = new URL(url)
    calls.push([init.method, u.origin + u.pathname, init.body, new Headers(init.headers).get('x-group-id')])
    if (u.pathname === '/matrix/api/v1/user/get_user_extra_info') {
      assert.equal(u.origin, 'https://agent.minimax.cn')
      assert.equal(u.searchParams.get('client'), 'desktop'); assert.equal(u.searchParams.get('region'), 'cn'); assert.equal(u.searchParams.get('user_id'), '42')
      return Response.json({ statusInfo: { code: 0 }, data: { workspaces: [
        { workspace_type: 1, workspace_id: 'team' },
        // 实测：工作区行的 opcredit_balance 为 0，真实余额在详情的 op_credit_summary。
        { workspace_type: 0, workspace_id: 77, has_token_plan: true, op_group_id: 9001, opcredit_balance: 0 },
      ] } })
    }
    if (u.pathname === '/matrix/api/v1/commerce/get_membership_info') {
      assert.deepEqual(JSON.parse(init.body), { workspace_id: 77 })
      return Response.json({ base_resp: { status_code: 0 }, token_plan_tier: 'Build', token_plan_expires_at: expires, opcredit_balance: 0,
        op_credit_summary: { total_remaining_amount: '1234.5', free_remaining_amount: '1200', purchased_remaining_amount: '34.5' } })
    }
    if (u.pathname === '/v1/api/openplatform/coding_plan/remains') {
      assert.equal(u.origin, 'https://www.minimaxi.com'); assert.equal(u.searchParams.get('business'), 'Agent')
      return Response.json({ base_resp: { status_code: 0 }, model_remains: [
        { model_name: 'video', current_interval_total_count: 5 },
        { model_name: 'general', current_interval_remaining_percent: 62, end_time: reset, current_weekly_total_count: 200, current_weekly_usage_count: 50, weekly_end_time: week },
      ] })
    }
    throw new Error('unexpected ' + url)
  }, credential({ realUserID: '42' }))
  const usage = await fetchMiniMaxUsage(h)
  assert.equal(usage.plan, 'M Plan Build')
  assert.equal(usage.balance, null, '账号辅助积分不进入通用余额字段')
  assert.deepEqual(miniMaxQuotaView(usage).credits, { total: 1234.5, free: 1200, purchased: 34.5, checkin: null }, '详情摘要优先，赠送未必来自签到')
  assert.deepEqual(usage.windows.map(w => w.name), ['5 小时额度', '每周额度', '积分合计', '赠送积分', '已购积分', '套餐到期'])
  assert.deepEqual(usage.windows.filter(w => w.creditKind).map(w => w.models),
    [[], ['MiniMax-M3.1-Flash'], ['MiniMax-M3.1-Flash', 'MiniMax-M4', 'DeepSeek-Flash']])
  assert.deepEqual(miniMaxQuotaView(usage, 'DeepSeek-Flash').credits, { total: null, free: null, purchased: 34.5, checkin: null })
  assert.deepEqual([usage.windows[0].used, usage.windows[0].resetsAt], [38, new Date(reset).toISOString()])
  assert.deepEqual([usage.windows[1].used, usage.windows[1].balance], [75, 25])
  assert.equal(miniMaxQuotaView(usage, 'MiniMax-M4', reset - 1).summary, '周 25%')
  assert.equal(miniMaxQuotaView(usage).expiresAt, new Date(expires).toISOString())
  assert.equal(calls.find(c => c[1].endsWith('/remains'))[3], '9001')
  assert.doesNotMatch(JSON.stringify(usage), /refresh|eyJ/)
})

test('额度：未订阅只给积分不查窗口；读不到工作区如实报错，不当成 0', async () => {
  let remains = 0
  const free = handle(async url => {
    const u = new URL(url)
    if (u.pathname.endsWith('/remains')) { remains += 1; return Response.json({}) }
    if (u.pathname.endsWith('get_user_extra_info')) return Response.json({ data: { workspaces: [{ workspace_type: 0, workspace_id: 'w', has_token_plan: false, opcredit_balance: 300 }] } })
    return Response.json({ data: {} })
  }, credential({ realUserID: '42' }))
  const usage = await fetchMiniMaxUsage(free)
  assert.deepEqual([usage.plan, usage.balance, remains], ['未订阅套餐', null, 0])
  assert.deepEqual(miniMaxQuotaView(usage).credits, { total: 300, free: null, purchased: null, checkin: null })
  const broken = handle(async () => new Response('x', { status: 500 }), credential({ realUserID: '42' }))
  assert.deepEqual(await fetchMiniMaxUsage(broken), { signedIn: true, error: 'upstream_error', balance: null, windows: [] })
  const expired = handle(async () => Response.json({ statusInfo: { code: 1000048 } }), credential({ realUserID: '42' }))
  assert.equal((await fetchMiniMaxUsage(expired)).error, 'auth_expired')
  assert.equal(membershipOf({ has_token_plan: true }).credits, undefined)
  assert.equal(planWindows({ model_remains: [{ model_name: 'general', current_interval_status: 3 }] }).fiveHour.unlimited, true)
})

test('额度：积分总额按 credit/details 汇总，带 page_size；截断或形状不认时沿用会员摘要', async () => {
  const later = Date.now() + 86_400_000
  const read = async details => {
    let asked
    const usage = await fetchMiniMaxUsage(handle(async url => {
      const { pathname, searchParams } = new URL(url)
      if (pathname.endsWith('get_user_extra_info')) return Response.json({ data: { workspaces: [{ workspace_type: 0, workspace_id: 'w', has_token_plan: false }] } })
      if (pathname.endsWith('get_membership_info')) return Response.json({ op_credit_summary: { total_remaining_amount: 9999 } })
      if (pathname.endsWith('/credit/details')) { asked = searchParams; return Response.json(details) }
      throw new Error('unexpected ' + url)
    }, credential({ realUserID: '42' })))
    assert.equal(asked.get('page_size'), '100', '分页参数不能被签名查询串覆盖')
    assert.equal(asked.get('client'), 'mcode')
    assert.equal(usage.balance, null)
    return miniMaxQuotaView(usage).credits.total
  }
  const rows = [
    { remaining_amount: '800.00', expire_at_ms: later },
    { remaining_amount: '381.43', expire_at_ms: later },
    { remaining_amount: '500.00', expire_at_ms: Date.now() - 1000 },
  ]
  assert.equal(await read({ total_count: 3, base_resp: { status_code: 0 }, details: rows }), 1181.43)
  assert.equal(await read({ total_count: 101, base_resp: { status_code: 0 }, details: rows }), 9999)
  assert.equal(await read({ base_resp: { status_code: 0 } }), 9999)
  assert.equal(await read({ base_resp: { status_code: 40001 }, details: rows }), 9999)
})

test('额度：Scale 忽略通用五小时行；分项零、没有总额、缺窗和不限量在采集层不互相覆盖', async () => {
  const sample = async (tier, summary, row) => fetchMiniMaxUsage(handle(async url => {
    const path = new URL(url).pathname
    if (path.endsWith('get_user_extra_info')) return Response.json({ data: { workspaces: [{ workspace_type: 0,
      workspace_id: 7, has_token_plan: true, token_plan_tier: tier, op_group_id: 'fixture' }] } })
    if (path.endsWith('get_membership_info')) return Response.json({ op_credit_summary: summary })
    return Response.json({ model_remains: [{ model_name: 'general', ...row }] })
  }, credential({ realUserID: '42' })))
  const scale = await sample('Scale', { free_remaining_amount: 400, purchased_remaining_amount: '0' },
    { current_interval_remaining_percent: 0, current_weekly_status: 3, current_weekly_remaining_percent: 0 })
  assert.equal(scale.windows.some(w => w.period === '5h'), false)
  assert.equal(miniMaxQuotaView(scale).summary, '周 不限量')
  assert.deepEqual(miniMaxQuotaView(scale).credits, { total: null, free: 400, purchased: 0, checkin: null })
  const partial = await sample('Go', {}, { current_interval_remaining_percent: 99.999 })
  assert.equal(miniMaxQuotaView(partial).summary, '5 小时 99.9% · 周 未读到')
  assert.equal(miniMaxQuotaView(partial, 'MiniMax-M4').summary, '套餐额度未读到')
  assert.equal(partial.windows.find(w => w.period === '7d').balance, undefined)
  const tiny = await sample('Explore', {}, { current_weekly_total_count: 10000, current_weekly_usage_count: 1 })
  assert.equal(miniMaxQuotaView(tiny, 'MiniMax-M4').summary, '周 <0.1%')
})

import { createManagedModelSettings } from '../lib/managed-models.js'
import { mkdtemp as mkdtempNative, rm as rmNative } from 'node:fs/promises'
import { tmpdir as tmpdirNative } from 'node:os'
import { join as joinNative } from 'node:path'

test('思考深度：目录档位可写、未声明档位与其它参数仍拒绝，「默认」不填默认档', async t => {
  const dir = await mkdtempNative(joinNative(tmpdirNative(), 'mm-effort-'))
  t.after(() => rmNative(dir, { recursive: true, force: true }))
  const settings = createManagedModelSettings(joinNative(dir, 'p.json'), 'minimax-code', { contextOnly: true, enforceCatalogLimits: true })
  const catalog = [{ id: 'MiniMax-M4', context: 400_000, contextOptions: [400_000, 1_000_000], output: 128_000,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'], reasoning: true, serverDefaultEffort: true }]
  const [initial] = await settings.list(catalog)
  assert.equal(initial.defaultEffort, undefined, '服务端默认：不替用户选档')
  assert.equal(initial.effectiveEffort, undefined)
  const set = params => settings.change('managed.setModelParams', { modelId: 'MiniMax-M4', params }, () => catalog)
  const [after] = await set({ reasoningEffort: 'xhigh' })
  assert.deepEqual(after.params, { reasoningEffort: 'xhigh' }); assert.equal(after.effectiveEffort, 'xhigh')
  await assert.rejects(set({ reasoningEffort: 'off' }), /模型参数无效/)
  const [output] = await set({ maxTokens: 65_536 })
  assert.equal(output.params.maxTokens, 65_536)
  assert.equal(output.maxOutputLength, 65_536)
  await assert.rejects(set({ maxTokens: 131_072 }), /输出上限超出渠道限制/)
  await assert.rejects(set({ supportsImage: true }), /上下文档位、输出上限与思考深度/)
  await assert.rejects(set({ compat: {} }), /上下文档位、输出上限与思考深度/)
  const [cleared] = await set({ reasoningEffort: null })
  assert.equal(cleared.params.reasoningEffort, undefined)
})

test('DeepSeek-Flash 与 M4 同形出站：托管路由删 thinking、effort 进 output_config，不改用其他型号', async () => {
  const sent = []
  const h = handle(async (url, init) => {
    sent.push([String(url), init])
    return new Response('data: {}\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const transport = createMiniMaxTransport(h, { modelId: 'DeepSeek-Flash' })
  const body = { model: 'DeepSeek-Flash', stream: true, max_tokens: 8, thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
    messages: [{ role: 'user', content: 'hi' }] }
  const response = await transport.fetch(transportTesting.ENDPOINT, { method: 'POST', body: JSON.stringify(body) },
    { request: { sessionId: 'session-ds' }, row: { id: 'DeepSeek-Flash' } })
  assert.equal(response.status, 200)
  const [url, init] = sent[0]
  assert.equal(url, 'https://agent.minimax.cn/mavis/api/v1/llm/v1/messages')
  const outgoing = JSON.parse(init.body)
  assert.equal(outgoing.model, 'DeepSeek-Flash')
  assert.equal(outgoing.thinking, undefined)
  assert.deepEqual(outgoing.output_config, { effort: 'high' })
  assert.equal((await transport.fetch(transportTesting.ENDPOINT, { method: 'POST', body: JSON.stringify({ ...body, model: 'MiniMax-M4' }) })).status, 400, '不得改用其他型号')
})

test('手机无系统浏览器可执行时：不注入 openBrowser 也不报错，登录链接仍经 onUrl 回传', async () => {
  const notified = []
  const fetchImpl = async url => {
    const href = String(url)
    if (href.includes('/oauth2/device/code')) return Response.json({
      device_code: 'dev-2', user_code: 'XY-ZW', verification_uri_complete: 'https://account.minimax.cn/device?user_code=XY-ZW',
      verification_uri: 'https://account.minimax.cn/device', expires_in: 600, interval: 0.001,
    })
    if (href.includes('/oauth2/token')) {
      if (pollCount < 1) { pollCount += 1; return Response.json({ error: 'authorization_pending' }, { status: 400 }) }
      return Response.json({ access_token: 'at-2', refresh_token: 'rt-2', token_type: 'Bearer', expires_in: 3600,
        scope: 'agent.default', subject: 'sub-2', account_id: 'acct-2' })
    }
    throw new Error('unexpected ' + href)
  }
  let pollCount = 0
  // 不传 openBrowser：模拟手机上 xdg-open 缺失；设备码轮询不依赖它，登录应照常完成。
  const result = await spec.loginWithBrowser({ fetch: fetchImpl, onUrl: (...a) => notified.push(a) })
  assert.match(notified[0][0], /^https:\/\/account\.minimax\.cn/)
  assert.equal(result.credential.accessToken, 'at-2')
})
