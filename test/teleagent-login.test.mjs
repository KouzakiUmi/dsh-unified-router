import test from 'node:test'
import assert from 'node:assert/strict'
import { loginTeleAgentWithBrowser, loginTeleAgentWithRelay, rolledSession, exchangeTeleAgentToken, __testing } from '../lib/managed-providers/teleagent-login.js'
import { teleagentSpec, teleAgentAuthMethods } from '../lib/managed-providers/teleagent.js'

const b64url = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const payload = { exp: Math.floor(Date.now() / 1000) + 604799, userId: 'u-fixture', accountId: 'a-fixture', tenant: 't-fixture' }
const TOKEN = `t-fixture:${b64url({ alg: 'HS256' })}.${b64url(payload)}.sig-segment-fixture`
const INSTALL = '11111111-2222-3333-4444-555555555555'
const okReply = () => Response.json({ code: 0, message: 'ok', data: { accessToken: TOKEN, expiresIn: 604799 } })

// 规格会按宿主环境选择浏览器。两个入口都默认拦截，避免切换平台时误启动真实浏览器。
const useFixtureLocal = t => {
  __testing.setLocalReader(async () => ({ installId: INSTALL, deviceId: 'dev-fixture' }))
  __testing.setCookieLogin(() => assert.fail('不应启动桌面浏览器'))
  __testing.setRelayFactory(() => assert.fail('不应启动转接服务'))
  t.after(() => {
    __testing.setLocalReader(null)
    __testing.setCookieLogin(null)
    __testing.setRelayFactory(null)
  })
}

const relayUrl = 'http://127.0.0.1:9999'
const fixtureCookies = () => [{ name: 'operationToken', value: 'session-fixture' }]
const useFixtureBrowsers = t => {
  useFixtureLocal(t)
  __testing.setCookieLogin(async ({ matchCookies }) => matchCookies(fixtureCookies()))
  __testing.setRelayFactory(async () => ({
    url: relayUrl, dispose() {},
    session: { getCookies: async () => fixtureCookies() },
  }))
}

test('TeleAgent 只认站点下发的 operationToken 会话，空值与别名不算', () => {
  assert.equal(__testing.pickSessionCookie([{ name: 'operationToken', value: 'v' }]), 'v')
  assert.equal(__testing.pickSessionCookie([{ name: 'operationToken', value: '' }]), null)
  assert.equal(__testing.pickSessionCookie([{ name: 'operToken', value: 'v' }]), null)
  assert.equal(__testing.pickSessionCookie([{ name: 'user_token', value: 'v' }]), null)
  assert.equal(__testing.pickSessionCookie(null), null)
  assert.equal(__testing.pickSessionCookie([{ name: 'operationToken', value: '' }, { name: 'operationToken', value: 'second' }]), 'second')
})

test('TeleAgent 换 token 用 Cookie 头带会话，解析 data.accessToken 与 expiresIn', async () => {
  const sent = []
  const fetchImpl = async (url, init) => { sent.push({ url, init }); return okReply() }
  const before = Date.now()
  const got = await __testing.exchangeToken(fetchImpl, 'session-fixture', { installId: INSTALL, deviceId: 'dev-fixture' })
  assert.equal(got.token, TOKEN)
  assert.ok(got.expiresAt >= before + 604799 * 1000 - 5000)
  const { url, init } = sent[0]
  assert.match(url, /\/superCowork\/sapi\/cowork\/auth\/token-refresh$/)
  assert.equal(init.method, 'POST')
  assert.equal(init.headers.Cookie, 'operationToken=session-fixture')
  assert.equal(init.headers['X-App-Version'], '3.2.0')
  assert.equal(init.headers['X-SuperAgent-Install-Id'], INSTALL)
  assert.equal(init.headers['X-SuperAgent-Device-Id'], 'dev-fixture')
  assert.ok(['windows', 'macos', 'linux'].includes(init.headers['X-OS-Type']))
  await __testing.exchangeToken(fetchImpl, 's', { installId: INSTALL, deviceId: '' })
  assert.equal(sent[1].init.headers['X-SuperAgent-Device-Id'], undefined)
})

test('TeleAgent 换 token 失败形态一律返回 null，不伪造到期时间', async () => {
  for (const body of [
    { code: 40115, message: 'session not found' },
    { code: 0, data: { accessToken: TOKEN } },
    { code: 0, data: { accessToken: TOKEN, expiresIn: 0 } },
    { code: 0, data: { accessToken: '', expiresIn: 100 } },
    { code: 0, data: null },
  ]) {
    assert.equal(await __testing.exchangeToken(async () => Response.json(body), 's', { installId: INSTALL, deviceId: '' }), null)
  }
  assert.equal(await __testing.exchangeToken(async () => new Response('not json'), 's', { installId: INSTALL, deviceId: '' }), null)
})

test('TeleAgent 网页登录同一份会话只换一次，成功后交出 token 与安装标识', async t => {
  useFixtureLocal(t)
  let exchanges = 0
  __testing.setCookieLogin(async ({ matchCookies }) => {
    // 未登录时的空值不触发换取。
    assert.equal(await matchCookies([{ name: 'operationToken', value: '' }]), null)
    const cookies = [{ name: 'operationToken', value: 'session-fixture' }]
    const first = await matchCookies(cookies)
    assert.ok(first, '首次拿到会话应换出 token')
    // 同一份会话不重复打续期端点。
    assert.equal(await matchCookies(cookies), null)
    return first
  })
  const result = await loginTeleAgentWithBrowser({ fetch: async () => { exchanges++; return okReply() } })
  assert.equal(result.exchanged.token, TOKEN)
  assert.equal(result.installId, INSTALL)
  assert.equal(result.deviceId, 'dev-fixture')
  assert.equal(exchanges, 1)
})

test('TeleAgent 本机没有官方客户端时生成安装标识，不冒充真实设备', async t => {
  useFixtureLocal(t)
  __testing.setLocalReader(async () => null)
  __testing.setCookieLogin(async ({ matchCookies }) => matchCookies([{ name: 'operationToken', value: 'session-fixture' }]))
  const result = await loginTeleAgentWithBrowser({ fetch: async () => okReply() })
  assert.match(result.installId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.notEqual(result.installId, INSTALL)
  assert.equal(result.deviceId, '')
})

test('TeleAgent 网页登录在浏览器不可用时给可操作提示，不静默失败', async t => {
  useFixtureLocal(t)
  __testing.setCookieLogin(async ({ onUnavailable }) => {
    onUnavailable(__testing.LOGIN_URL, '未找到本机 Chrome 或 Edge 浏览器')
    throw new Error('unused')
  })
  await assert.rejects(loginTeleAgentWithBrowser({ fetch: async () => assert.fail('不应请求') }), /当前环境不支持浏览器授权/)
})

const withCookies = rows => new Response('{}', { headers: rows.map(r => ['set-cookie', r]) })

test('TeleAgent 从续期回执取滚动下发的新会话，读 Max-Age 或 Expires', () => {
  const now = 1_700_000_000_000
  const got = rolledSession(withCookies([
    'acw_tc=abc; Path=/',
    'operationToken=rolled-value; Max-Age=2505600; Path=/; Secure',
    'operToken=other; Max-Age=100',
  ]), now)
  assert.equal(got.session, 'rolled-value')
  assert.equal(got.sessionExpiresAt, now + 2505600 * 1000)
  // 同名多条时取第一条有值的；空值不算。
  assert.equal(rolledSession(withCookies(['operationToken=; Path=/', 'operationToken=second; Path=/']), now).session, 'second')
  // 只有 Expires 时按日期解析。
  const byDate = rolledSession(withCookies(['operationToken=v; Expires=Wed, 21 Oct 2026 07:28:00 GMT']), now)
  assert.equal(byDate.sessionExpiresAt, Date.parse('Wed, 21 Oct 2026 07:28:00 GMT'))
  // 没有滚动值时返回 null，不伪造。
  assert.equal(rolledSession(withCookies(['acw_tc=abc', 'operToken=x']), now), null)
  assert.equal(rolledSession(new Response('{}'), now), null)
})

test('TeleAgent 续期回执带新会话就换新的，没带则保留原会话', async () => {
  const rolled = await exchangeTeleAgentToken(async () => new Response(
    JSON.stringify({ code: 0, data: { accessToken: TOKEN, expiresIn: 604799 } }),
    { headers: [['content-type', 'application/json'], ['set-cookie', 'operationToken=rolled-value; Max-Age=2505600']] },
  ), 'old-session', { installId: INSTALL, deviceId: '' })
  assert.equal(rolled.session, 'rolled-value')
  assert.ok(rolled.sessionExpiresAt > Date.now())
  const kept = await exchangeTeleAgentToken(async () => okReply(), 'old-session', { installId: INSTALL, deviceId: '' })
  assert.equal(kept.session, 'old-session')
  assert.equal(kept.sessionExpiresAt, undefined)
})

test('TeleAgent 规格把网页登录回执组装成凭据，身份取自 JWT，网页登录是首选入口', async t => {
  useFixtureBrowsers(t)
  const account = await teleagentSpec.loginWithBrowser({ fetch: async () => okReply() })
  assert.equal(account.uid, 'u-fixture')
  assert.equal(account.credential.tenantId, 't-fixture')
  assert.equal(account.credential.userId, 'u-fixture')
  assert.equal(account.credential.installId, INSTALL)
  assert.ok(account.credential.expiresAt > Date.now())
})

test('TeleAgent 只发布当前宿主能完成的插件授权方式', () => {
  assert.deepEqual(teleAgentAuthMethods('linux', false, false), ['credential'])
  assert.deepEqual(teleAgentAuthMethods('linux', false, true), ['browser', 'credential'])
  assert.deepEqual(teleAgentAuthMethods('linux', true, false), ['browser', 'credential'])
  assert.deepEqual(teleAgentAuthMethods('win32', true, true), ['browser', 'local', 'credential'])
})

test('TeleAgent 转接登录取消后释放服务，不再读取会话', async t => {
  useFixtureLocal(t)
  const controller = new AbortController()
  const seen = []
  let disposed = 0
  __testing.setRelayFactory(async () => ({
    url: relayUrl, dispose() { disposed++ },
    session: { getCookies: async () => assert.fail('取消后不应读取会话') },
  }))
  const result = await loginTeleAgentWithRelay({
    signal: controller.signal,
    onUrl(url) { seen.push(url); controller.abort() },
    fetch: async () => assert.fail('取消后不应请求'),
  })
  assert.equal(result, null)
  assert.deepEqual(seen, [relayUrl])
  assert.equal(disposed, 1)
})

test('转接等待期间取消会释放会话，不等待第二次取消事件', async t => {
  useFixtureBrowsers(t)
  const controller = new AbortController()
  let disposed = 0
  __testing.setRelayFactory(async () => ({
    url: relayUrl, dispose() { disposed++ },
    session: { getCookies: async () => { controller.abort(); return [] } },
  }))
  await assert.rejects(loginTeleAgentWithRelay({
    signal: controller.signal, fetch: async () => assert.fail('取消后不应请求'),
  }), { name: 'AbortError' })
  assert.equal(disposed, 1)
})

test('TeleAgent 网页登录取消不提交迟到的成功回执', async t => {
  useFixtureBrowsers(t)
  const controller = new AbortController()
  await assert.rejects(teleagentSpec.loginWithBrowser({
    signal: controller.signal,
    fetch: async () => { controller.abort(); return okReply() },
  }), { name: 'AbortError' })
})

test('TeleAgent 初始化时取消不再拉起浏览器', async t => {
  useFixtureLocal(t)
  const controller = new AbortController()
  __testing.setLocalReader(async () => { controller.abort(); return null })
  await assert.rejects(teleagentSpec.loginWithBrowser({
    signal: controller.signal, fetch: async () => assert.fail('不应请求'),
  }), { name: 'AbortError' })
})
