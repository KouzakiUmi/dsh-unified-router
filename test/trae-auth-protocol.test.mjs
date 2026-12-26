import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, verify } from 'node:crypto'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { TRAE } from '../vendor/channel-pack/src/trae-product.ts'
import {
  buildTraeDeviceInfo,
  generateTraeDeviceKeyPair,
  generateTraePkce,
  traeDeviceProofCanonical,
} from '../vendor/channel-pack/src/trae-device.ts'

const kernel = new URL('./kernel.mjs', import.meta.url).href
// 只替换被测 bundle 的 node:http。跑真实接收器的完整事件路径，但不创建 socket/服务。
const httpStub = 'data:text/javascript,' + encodeURIComponent(`
  export const servers = []
  export function createServer() {
    const handlers = new Map()
    const server = {
      on(event, fn) { handlers.set(event, fn); return this },
      once(event, fn) { return this.on(event, fn) },
      removeListener(event) { handlers.delete(event) },
      listen(port, host, ok) { if (host !== '127.0.0.1') throw Error('not loopback'); this.port = port || 32345; ok() },
      address() { return { port: this.port } },
      close(done) { this.closed = true; done?.() },
      take(req, res) { handlers.get('request')(req, res) },
    }
    servers.push(server)
    return server
  }
`)
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === 'node:http' && context.parentURL?.startsWith('data:')) return { url: httpStub, shortCircuit: true }
    return id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, context)
  },
})
const { servers } = await import(httpStub)

async function load(relative) {
  const entry = new URL(`../vendor/channel-pack/src/${relative}`, import.meta.url)
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
    platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'],
  })
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)
}

const { TraeAuth } = await load('trae-auth.ts')
const { buildTraeLoginURL, exchangeTraeCallback, parseTraeCallbackDetailed, startTraeLoginFlow } = await load('trae-oauth.ts')

const tokenResponse = (token = 'new-access', refreshToken = 'new-refresh') => new Response(JSON.stringify({
  Result: { Token: token, RefreshToken: refreshToken, TokenExpireAt: Date.now() + 3_600_000 },
}), { status: 200, headers: { 'Content-Type': 'application/json' } })

function fixtureCredential(extra = {}) {
  return {
    access_token: 'old-access',
    refresh_token: 'old-refresh',
    uid: 'fixture-user',
    machine_id: 'fixture-machine',
    device_id: '1234567890123456',
    expires_at: String(Date.now() + 3_600_000),
    ...extra,
  }
}

function authFixture(credential, fetcher) {
  const lease = { accountId: 'account-a', credentialRef: 'TRAE_ACCOUNT_A', generation: 7 }
  const writes = []
  const metadata = []
  const ctx = {
    credentials: { resolve: async () => ({ value: JSON.stringify(credential) }) },
    logger: { warn() {} },
    provide() {},
  }
  const pool = {
    credentialLeaseForAccount(accountId, credentialRef) {
      assert.equal(accountId, 'account-a')
      assert.equal(credentialRef, 'TRAE_ACCOUNT_A')
      return lease
    },
    async writeAccountCredential(writtenLease, value) {
      assert.equal(writtenLease, lease)
      credential = JSON.parse(value) // 下一轮真实从这一笔写回重新 resolve。
      writes.push({ lease: writtenLease, value })
      return true
    },
    async updateAccountCredentialMetadata(writtenLease, patch) {
      assert.equal(writtenLease, lease)
      metadata.push({ lease: writtenLease, patch })
      return true
    },
  }
  return { auth: new TraeAuth(ctx, { fetcher, product: TRAE }), pool, lease, writes, metadata }
}

function deviceFixture() {
  const device = generateTraeDeviceKeyPair()
  const deviceInfo = buildTraeDeviceInfo({
    machineId: 'fixture-machine',
    deviceId: '1234567890123456',
    publicKeyPem: device.publicKeyPem,
    clientVersion: TRAE.ideVersion,
    osVersion: 'fixture-os-version',
    deviceName: 'fixture-device',
  })
  return { device, deviceInfo }
}

test('TRAE 新 ExchangeToken 优先，DeviceProof 可由 P-256 公钥验证且写回原租约', async () => {
  const { device, deviceInfo } = deviceFixture()
  const credential = fixtureCredential({
    device_private_key: device.privateKeyPem,
    device_public_key: device.publicKeyPem,
    device_info: deviceInfo,
    exchange_mode: 'device',
  })
  const calls = []
  const fixture = authFixture(credential, async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return tokenResponse()
  })

  const refreshed = await fixture.auth.refreshAccountCredential('TRAE_ACCOUNT_A', fixture.pool, 'account-a', 7)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${TRAE.ugHost}/trae/api/v3/oauth/ExchangeToken`)
  assert.equal(calls[0].init.headers['x-cloudide-token'], '')
  assert.deepEqual(calls[0].body.DeviceInfo, deviceInfo)
  assert.equal(calls[0].body.RefreshToken, 'old-refresh')
  assert.equal(calls[0].body.IDEVersion, TRAE.ideVersion)
  assert.equal(calls[0].body.DeviceProof.Signature.length > 0, true)
  assert.match(calls[0].body.DeviceProof.Nonce, /^[0-9a-f]{32}$/)
  const canonical = traeDeviceProofCanonical(
    'POST', '/trae/api/v3/oauth/ExchangeToken', TRAE.clientId,
    'old-refresh', calls[0].body.DeviceProof.Timestamp, calls[0].body.DeviceProof.Nonce,
  )
  assert.equal(verify('sha256', Buffer.from(canonical), device.publicKeyPem,
    Buffer.from(calls[0].body.DeviceProof.Signature, 'base64')), true)

  assert.equal(refreshed.access_token, 'new-access')
  assert.equal(refreshed.device_private_key, device.privateKeyPem)
  assert.equal(fixture.writes.length, 1)
  assert.equal(fixture.writes[0].lease, fixture.lease)
  assert.equal(fixture.writes[0].lease.generation, 7)
  assert.equal(JSON.parse(fixture.writes[0].value).device_private_key, device.privateKeyPem)
  assert.equal(fixture.metadata.length, 1)
  assert.equal(fixture.metadata[0].lease, fixture.lease)
  assert.equal(JSON.stringify(fixture.metadata).includes(device.privateKeyPem), false, '公开元数据不得含私钥')
})

const exchangeUrls = {
  device: `${TRAE.ugHost}/trae/api/v3/oauth/ExchangeToken`,
  legacy: `${TRAE.oauthHost}/cloudide/api/v3/trae/oauth/ExchangeToken`,
}
const rotate = fixture => fixture.auth.refreshAccountCredential('TRAE_ACCOUNT_A', fixture.pool, 'account-a', 7)
const errorResponse = (status, code) => Response.json({ ResponseMetadata: { Error: { Code: code, Message: 'fixture-private-marker' } } }, { status })
function deviceFields() {
  const { device, deviceInfo } = deviceFixture()
  return { device_private_key: device.privateKeyPem, device_public_key: device.publicKeyPem, device_info: deviceInfo }
}

for (const [first, second] of [['device', 'legacy'], ['legacy', 'device']]) {
  test(`TRAE ${first} → ${second}：新票随端点单笔落盘，再次续期只发给上次成功端点`, async () => {
    const origins = { device: TRAE.ugHost, legacy: TRAE.oauthHost }
    const calls = []
    const fixture = authFixture(fixtureCredential({ ...deviceFields(), exchange_mode: first, api_host: origins[first] }), async (url, init) => {
      const body = JSON.parse(init.body)
      assert.equal(init.redirect, 'error')
      calls.push({ url, token: body.RefreshToken })
      if (url === exchangeUrls.legacy) {
        assert.equal(body.ClientSecret, '-')
        assert.equal(body.UserID, '')
        assert.equal('DeviceProof' in body, false)
      } else {
        assert.equal('DeviceProof' in body, true)
      }
      if (calls.length === 1) return first === 'device' ? new Response(null, { status: 404 }) : errorResponse(400, '20101')
      return tokenResponse(`access-${calls.length}`, `rotation-${calls.length}`)
    })
    await rotate(fixture)
    await rotate(fixture)
    assert.deepEqual(calls, [
      { url: exchangeUrls[first], token: 'old-refresh' }, { url: exchangeUrls[second], token: 'old-refresh' },
      { url: exchangeUrls[second], token: 'rotation-2' },
    ])
    assert.deepEqual(fixture.writes.map(({ value }) => {
      const c = JSON.parse(value)
      return [c.exchange_mode, c.api_host, c.access_token, c.refresh_token]
    }), [2, 3].map(n => [second, origins[second], `access-${n}`, `rotation-${n}`]))
  })
}

test('TRAE 无模式的旧凭据兼容已知官方 origin，非法 host 不携票出站', async () => {
  for (const [stored, expected] of [[undefined, TRAE.oauthHost], [TRAE.ugHost + '/', TRAE.ugHost], [TRAE.oauthHost + ':443', TRAE.oauthHost]]) {
    const fixture = authFixture(fixtureCredential({ api_host: stored }), async (url, init) => {
      assert.equal(url, `${expected}/cloudide/api/v3/trae/oauth/ExchangeToken`)
      assert.equal(init.redirect, 'error')
      return tokenResponse()
    })
    const rotated = await rotate(fixture)
    assert.equal(rotated.exchange_mode, 'legacy')
    assert.equal(rotated.api_host, expected)
  }
  for (const api_host of ['http://api.trae.cn', 'https://api.trae.cn:444', 'https://fixture.invalid',
    TRAE.consoleHost, TRAE.agentHost, TRAE.oauthHost + '/wrong', TRAE.ugHost + '?x=', 'https://fixture:private@api.trae.cn']) {
    let requests = 0
    const fixture = authFixture(fixtureCredential({ api_host }), async () => { requests++; return tokenResponse() })
    await assert.rejects(rotate(fixture), /认证地址/)
    assert.equal(requests, 0)
    assert.equal(fixture.writes.length, 0)
  }
})

test('TRAE 设备证明失败不静默回退，网络失败也不重放', async () => {
  const { device, deviceInfo } = deviceFixture()
  let calls = 0
  const fixture = authFixture(fixtureCredential({
    device_private_key: device.privateKeyPem,
    device_public_key: device.publicKeyPem,
    device_info: deviceInfo,
    exchange_mode: 'device',
  }), async () => {
    calls += 1
    return new Response(JSON.stringify({
      ResponseMetadata: { Error: { Code: 20405, Message: 'Device proof required' } },
    }), { status: 400, headers: { 'Content-Type': 'application/json' } })
  })
  await assert.rejects(
    fixture.auth.refreshAccountCredential('TRAE_ACCOUNT_A', fixture.pool, 'account-a', 7),
    error => error?.name === 'RefreshTokenExpiredError',
  )
  assert.equal(calls, 1)

  calls = 0
  const network = authFixture(fixtureCredential({
    device_private_key: device.privateKeyPem,
    device_public_key: device.publicKeyPem,
    device_info: deviceInfo,
    exchange_mode: 'device',
  }), async () => {
    calls += 1
    throw new Error('socket hang up')
  })
  await assert.rejects(
    network.auth.refreshAccountCredential('TRAE_ACCOUNT_A', network.pool, 'account-a', 7),
    /TRAE 续期网络失败/,
  )
  assert.equal(calls, 1)

  calls = 0
  const ambiguous = authFixture(fixtureCredential({
    device_private_key: device.privateKeyPem,
    device_public_key: device.publicKeyPem,
    device_info: deviceInfo,
    exchange_mode: 'device',
  }), async () => {
    calls += 1
    return new Response(JSON.stringify({ Result: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  await assert.rejects(
    ambiguous.auth.refreshAccountCredential('TRAE_ACCOUNT_A', ambiguous.pool, 'account-a', 7),
    error => error?.name === 'TraeExchangeError',
  )
  assert.equal(calls, 1, '2xx JSON 缺 token 时不得自动重放')

  for (const status of [200, 502]) {
    calls = 0
    const nonJson = authFixture(fixtureCredential({
      device_private_key: device.privateKeyPem,
      device_public_key: device.publicKeyPem,
      device_info: deviceInfo,
      exchange_mode: 'device',
    }), async () => {
      calls += 1
      return new Response('<html>gateway uncertainty</html>', { status })
    })
    await assert.rejects(
      nonJson.auth.refreshAccountCredential('TRAE_ACCOUNT_A', nonJson.pool, 'account-a', 7),
      error => error?.name === 'TraeExchangeError',
    )
    assert.equal(calls, 1, `非 JSON HTTP ${status} 不得自动回退重放`)
  }
})

test('TRAE PKCE S256 登录 URL、AuthCode 换码与设备密钥持久化', async () => {
  const pkce = generateTraePkce()
  assert.equal(pkce.codeVerifier.length, 64)
  assert.doesNotMatch(pkce.codeChallenge, /[+/=]/)
  assert.equal(pkce.codeChallenge, createHash('sha256').update(pkce.codeVerifier).digest('base64url'))
  const login = new URL(buildTraeLoginURL(TRAE, 'machine', 'device', 'http://127.0.0.1:18080/authorize', pkce.codeChallenge))
  assert.equal(login.searchParams.get('code_challenge'), pkce.codeChallenge)
  assert.equal(login.searchParams.get('code_challenge_method'), 'S256')

  const callback = parseTraeCallbackDetailed('/authorize?authCodeInfo='
    + encodeURIComponent(JSON.stringify({ AuthCode: 'fixture-auth-code' })))
  assert.equal(callback.ok, true)
  assert.equal(callback.info.authCode, 'fixture-auth-code')

  const { device, deviceInfo } = deviceFixture()
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    if (calls.length === 1) return tokenResponse('pkce-access')
    return new Response(JSON.stringify({ Result: {
      UserID: 'fixture-user', ScreenName: 'fixture-name', EnterpriseID: 'fixture-tenant',
    } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const credential = await exchangeTraeCallback(
    callback.info,
    { machineId: 'fixture-machine', deviceId: '1234567890123456', device, deviceInfo },
    TRAE,
    fetcher,
    1_700_000_000_000,
    pkce,
  )
  assert.equal(calls[0].url, `${TRAE.ugHost}/trae/api/v3/oauth/ExchangeToken`)
  assert.equal(calls[0].body.AuthCode, 'fixture-auth-code')
  assert.equal(calls[0].body.CodeVerifier, pkce.codeVerifier)
  assert.deepEqual(calls[0].body.DeviceInfo, deviceInfo)
  assert.equal('DeviceProof' in calls[0].body, false)
  assert.equal(calls[0].init.headers['x-cloudide-token'], '')
  assert.equal(calls[1].url, `${TRAE.ugHost}/cloudide/api/v3/trae/GetUserInfo`)
  assert.equal(credential.access_token, 'pkce-access')
  assert.equal(credential.refresh_token, 'new-refresh')
  assert.equal(credential.device_private_key, device.privateKeyPem)
  assert.equal(credential.device_public_key, device.publicKeyPem)
  assert.deepEqual(credential.device_info, deviceInfo)
  assert.equal(credential.exchange_mode, 'device')
  assert.equal(credential.api_host, TRAE.ugHost)
  assert.equal(calls.every(c => c.init.redirect === 'error'), true)
})

test('TRAE 旧 refreshToken 回调仍走 legacy，不伪造设备密钥', async () => {
  const callback = parseTraeCallbackDetailed('/authorize?refreshToken=fixture-refresh&login_trace_id=1234567890123456&authCodeInfo=%7B%7D')
  assert.equal(callback.ok, true)
  const calls = []
  const credential = await exchangeTraeCallback(
    callback.info,
    { machineId: 'fixture-machine', deviceId: '1234567890123456' },
    TRAE,
    async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) })
      if (calls.length === 1) return tokenResponse('legacy-callback-access')
      return new Response(JSON.stringify({ Result: { UserID: 'fixture-user', ScreenName: 'fixture' } }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    },
  )
  assert.equal(calls[0].url, `${TRAE.oauthHost}/cloudide/api/v3/trae/oauth/ExchangeToken`)
  assert.equal(calls[0].body.RefreshToken, 'fixture-refresh')
  assert.equal('DeviceProof' in calls[0].body, false)
  assert.equal(credential.exchange_mode, 'legacy')
  assert.equal(credential.api_host, TRAE.oauthHost)
  assert.equal(credential.device_private_key, undefined)
  assert.equal(credential.device_public_key, undefined)
})

test('TRAE 429/5xx 等瞬时状态优先于业务码，两个方向均不重放、不写票或终结账号', async () => {
  const fields = deviceFields()
  for (const exchange_mode of ['device', 'legacy']) {
    for (const status of [408, 425, 429, 500, 503]) {
      for (const code of [10101, 20101, 20403, 20405]) {
        let calls = 0
        const fixture = authFixture(fixtureCredential({ ...fields, exchange_mode }), async () => { calls++; return errorResponse(status, code) })
        await assert.rejects(rotate(fixture), error => error?.name === 'TraeExchangeError' && error.kind === 'temporary')
        assert.equal(calls, 1)
        assert.equal(fixture.writes.length + fixture.metadata.length, 0)
      }
    }
    for (const response of [errorResponse(403, 10101), errorResponse(307, 20101), Response.json({ Result: {} })]) {
      let calls = 0
      const fixture = authFixture(fixtureCredential({ ...fields, exchange_mode }), async () => { calls++; return response })
      await assert.rejects(rotate(fixture), error => error?.name === 'TraeExchangeError' && error.kind === 'unconfirmed')
      assert.equal(calls, 1)
    }
  }
})

test('TRAE 显式 device 缺材料或损坏签名时在本机失败，不发任何旧契约请求', async () => {
  const fields = deviceFields()
  for (const incomplete of [{ device_private_key: '' }, { device_public_key: '' }, { device_info: null },
    { device_info: {} }, { device_info: { ...fields.device_info, DevicePublicKey: 'other' } }, { device_private_key: 'invalid' }]) {
    let calls = 0
    const fixture = authFixture(fixtureCredential({ ...fields, ...incomplete, exchange_mode: 'device' }), async () => { calls++; return tokenResponse() })
    await assert.rejects(rotate(fixture), /设备.*重新授权/)
    assert.equal(calls, 0)
    assert.equal(fixture.writes.length, 0)
  }
  const info = buildTraeDeviceInfo({ machineId: 'machine', deviceId: 'device', publicKeyPem: 'public', clientVersion: TRAE.ideVersion })
  assert.equal(info.DeviceName, 'Unified Router')
  assert.equal(info.PlatformCode, 'IDE_PC')
  assert.equal(info.OSInfo, process.platform === 'win32' ? 'Windows' : process.platform)
  assert.equal(info.MachineID, 'machine')
  assert.equal(info.DeviceID, 'device')
})

test('TRAE 认证错误仅含有限分类，传输异常及响应体错误不附带原文或 cause', async () => {
  const privateMarker = 'fixture-private-marker'
  const transport = () => { throw new Error(privateMarker, { cause: new Error(privateMarker) }) }
  for (const [produce, expected] of [
    [() => Response.json({ code: 87654, Message: privateMarker }, { status: 400 }), 'TraeExchangeError'],
    [transport, 'TraeExchangeTransportError'],
    [() => ({ status: 404, ok: false, text: transport }), 'TraeExchangeTransportError'],
  ]) {
    let calls = 0
    const session = { machineId: 'machine', deviceId: 'device', ...deviceFixture() }
    const { info } = parseTraeCallbackDetailed('/authorize?code=fixture')
    const error = await exchangeTraeCallback(info, session, TRAE, async () => { calls++; return produce() }, 0, generateTraePkce()).catch(e => e)
    assert.equal(error.name, expected)
    assert.equal(calls, 1)
    assert.equal('cause' in error || 'body' in error || 'text' in error || 'response' in error, false)
    assert.equal(JSON.stringify(error).includes(privateMarker) || error.message.includes(privateMarker) || (error.stack ?? '').includes(privateMarker), false)
    assert.equal(error.code, undefined, '未知业务码不能成为可枚举的任意上游值')
  }
})

const userResponse = () => Response.json({ Result: { UserID: 'confirmed-user', ScreenName: 'confirmed-name' } })
const authPath = (fields = {}) => '/authorize?' + new URLSearchParams(fields)
// 注入 server 的 request 事件，完整覆盖生产处理器、fetch 桩与 result/close，零网络。
function callbackRequest(server, url, patch = {}) {
  let status
  return new Promise(resolve => server.take({
    method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: `127.0.0.1:${server.port}` }, ...patch,
  }, { writeHead(value) { status = value }, end() { resolve(status) } }))
}

test('TRAE 回调入口校验 GET、匹配主机端口路径与 trace；PKCE 只用本次 verifier 且并发只交换一次', async () => {
  const gate = Promise.withResolvers()
  const calls = []
  const flow = await startTraeLoginFlow({ product: TRAE, callbackPort: 0, fetcher: async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), redirect: init.redirect })
    if (url === exchangeUrls.device) { await gate.promise; return tokenResponse() }
    return userResponse()
  } })
  const server = servers.at(-1)
  try {
    const login = new URL(flow.loginUrl)
    const host = `127.0.0.1:${server.port}`
    assert.equal(login.searchParams.get('auth_callback_url'), `http://${host}/authorize`)
    for (const [path, patch, status] of [
      [authPath({ code: 'fixture' }), { method: 'POST' }, 403],
      ['/authorize-other?code=fixture', {}, 404],
      [authPath({ code: 'fixture' }), { headers: { host: '127.0.0.1:1' } }, 403],
      [authPath({ code: 'fixture' }), { headers: { host: `other.invalid:${server.port}` } }, 403],
      [authPath({ code: 'fixture' }), { headers: { host, origin: 'https://other.invalid' } }, 403],
      [authPath({ code: 'fixture', login_trace_id: 'different' }), {}, 403],
      [authPath({ refreshToken: 'fixture' }), { headers: { host, origin: TRAE.consoleHost, referer: TRAE.consoleHost } }, 403],
      [authPath({ refreshToken: 'fixture', login_trace_id: 'different' }), {}, 403],
      ['/authorize?login_trace_id=a&login_trace_id=b&refreshToken=fixture', {}, 400],
      [authPath({ authCodeInfo: JSON.stringify({ unrelated: true }) }), {}, 400],
    ]) assert.equal(await callbackRequest(server, path, patch), status)
    assert.equal(calls.length, 0)
    const valid = authPath({ code: 'fixture-code', code_verifier: 'not-the-session-verifier', userInfo: JSON.stringify({ UserID: 'untrusted' }) })
    const first = callbackRequest(server, valid)
    assert.equal(await callbackRequest(server, valid), 409)
    gate.resolve()
    assert.equal(await first, 200)
    const result = JSON.parse((await flow.result).access)
    assert.equal(result.uid, 'confirmed-user')
    assert.equal(result.exchange_mode, 'device')
    assert.equal(result.api_host, TRAE.ugHost)
    assert.deepEqual(calls.map(c => c.url), [exchangeUrls.device, `${TRAE.ugHost}/cloudide/api/v3/trae/GetUserInfo`])
    assert.equal(createHash('sha256').update(calls[0].body.CodeVerifier).digest('base64url'), login.searchParams.get('code_challenge'))
    assert.equal(calls.every(c => c.redirect === 'error'), true)
  } finally { gate.resolve(); await flow.close() }
})

test('TRAE 旧 access-only 回调须绑定 trace 并由官方验证，旧票不采纳未注册的设备密钥', async () => {
  for (const confirmed of [false, true]) {
    let calls = 0
    const fixture = authFixture(fixtureCredential(), async (url, init) => {
      calls++
      assert.equal(url, `${TRAE.oauthHost}/cloudide/api/v3/trae/GetUserInfo`)
      assert.equal(init.redirect, 'error')
      return confirmed ? userResponse() : new Response(null, { status: 401 })
    })
    const flow = await fixture.auth.startLogin({ callbackPort: 0, accountId: 'account-a', refName: 'TRAE_ACCOUNT_A', pool: fixture.pool })
    const server = servers.at(-1)
    const fields = { userJwt: JSON.stringify({ Token: 'fixture-access' }), userInfo: JSON.stringify({ UserID: 'untrusted' }) }
    try {
      assert.equal(await callbackRequest(server, authPath(fields)), 403)
      assert.equal(calls, 0)
      fields.login_trace_id = new URL(flow.loginUrl).searchParams.get('login_trace_id')
      const response = await callbackRequest(server, authPath(fields))
      if (!confirmed) {
        assert.equal(response, 502)
        await assert.rejects(flow.result, /确认账号身份/)
        assert.equal(fixture.writes.length + fixture.metadata.length, 0)
      } else {
        assert.equal(response, 200)
        const credential = JSON.parse((await flow.result).access)
        assert.equal(credential.uid, 'confirmed-user')
        assert.equal(credential.refresh_token, '')
        assert.equal(credential.api_host, TRAE.oauthHost)
        assert.equal(credential.device_private_key, undefined)
        assert.equal(fixture.writes.length, 1)
      }
      assert.equal(calls, 1)
    } finally { await flow.close() }
  }
})

test('TRAE 两种登录入口均在发起时固定租约，包括未显式传 generation 的池内登录', async () => {
  const target = { accountId: 'account-a', refName: 'TRAE_ACCOUNT_A', callbackPort: 0 }
  let fetches = 0
  const fetcher = async url => { fetches++; return url === exchangeUrls.device ? tokenResponse() : userResponse() }
  for (const entry of ['startLogin', 'login']) {
    const fixture = authFixture(fixtureCredential(), fetcher)
    const invoke = opts => fixture.auth[entry]({ ...target, pool: fixture.pool, ...opts })
    const before = servers.length
    await assert.rejects(invoke({ expectedGeneration: 1 }), /拒绝写回/)
    assert.equal(servers.length, before)
    const supersede = async () => {
      fixture.pool.credentialLeaseForAccount = () => ({ ...fixture.lease, generation: 8 })
      await callbackRequest(servers.at(-1), authPath({ code: 'fixture-code' }))
    }
    if (entry === 'startLogin') {
      const started = await invoke({ expectedGeneration: fixture.lease.generation })
      await supersede()
      await assert.rejects(started.result, /拒绝写回/)
      await started.close()
    } else {
      await assert.rejects(invoke({ onLoginUrl: supersede }), /拒绝写回/)
    }
    assert.equal(fixture.writes.length + fixture.metadata.length, 0)
  }
  assert.equal(fetches, 4)
})

test('TRAE 缺完整旋转票、不一致的结果或畸形 token 均未确认，不回写旧票配新路由', async () => {
  const fields = deviceFields()
  const cases = [{ Token: 'new-access' }, { Token: 'new-access', RefreshToken: 12 },
    { Token: 12, RefreshToken: 'rotation' }, { Token: ' \t', RefreshToken: 'rotation' }, { RefreshToken: 'rotation' }]
    .map(Result => ({ Result }))
  cases.push({ Result: { Token: 'new-access', RefreshToken: 'rotation' }, ResponseMetadata: { Error: { Code: 765432 } } })
  for (const body of cases) {
    let calls = 0
    const fixture = authFixture(fixtureCredential({ ...fields, exchange_mode: 'device' }), async () => {
      calls++
      return Response.json(body)
    })
    await assert.rejects(rotate(fixture), error => error?.name === 'TraeExchangeError' && error.kind === 'unconfirmed')
    assert.equal(calls, 1)
    assert.equal(fixture.writes.length + fixture.metadata.length, 0)
  }
})

test('TRAE 登录与聊天头使用稳定版客户端号，设备类型跟随宿主，指纹只透传已保存值', async () => {
  const login = new URL(buildTraeLoginURL(TRAE, 'saved-machine', 'saved-device', 'http://127.0.0.1:18080/authorize'))
  assert.equal(login.searchParams.get('client_id'), 'ono9krqynydwx5')
  assert.equal(login.searchParams.get('auth_from'), 'trae')
  assert.equal(login.searchParams.get('login_channel'), 'native_ide')
  assert.equal(login.searchParams.get('plugin_version'), '2.3.115364')
  assert.equal(login.searchParams.get('x_app_version'), '3.4.32')
  assert.equal(login.searchParams.get('x_app_type'), 'stable')
  assert.equal(login.searchParams.get('loginScope'), 'toc')
  assert.equal(login.searchParams.get('channel_name'), 'common')
  assert.equal(login.searchParams.get('machine_id'), 'saved-machine')
  assert.equal(login.searchParams.get('device_id'), 'saved-device')
  assert.equal(login.searchParams.get('x_device_brand'), 'PC')
  const expectedType = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform
  assert.equal(login.searchParams.get('x_device_type'), expectedType)
  assert.notEqual(login.searchParams.get('x_os_version'), 'macOS 15.7.4')
  assert.equal(login.searchParams.get('client_id') === 'en1oxy7wnw8j9n', false)
  assert.equal(login.searchParams.get('x_app_version') === '0.1.69', false)

  const { traeSOLOHeaders } = await load('trae.ts')
  const headers = traeSOLOHeaders(fixtureCredential({ machine_id: 'saved-machine', device_id: '123456789012345' }), TRAE, false)
  assert.equal(headers['User-Agent'], 'Trae CN/3.4.32')
  assert.equal(headers['X-App-Version'], '3.4.32')
  assert.equal(headers['X-Ide-Version'], '3.4.32')
  assert.equal(headers['X-Ide-Version-Code'], '20261217')
  assert.equal(headers['X-App-Version-Code'], '20261217')
  assert.equal(headers['X-Ide-Version-Type'], 'stable')
  assert.equal(headers['X-Device-Type'], expectedType)
  assert.equal(headers['X-Device-Brand'], 'PC')
  assert.equal(headers['X-Machine-Id'], 'saved-machine')
  // 出站设备号必须是官方形态（15 位数字）；存下来是什么就发什么。
  assert.equal(headers['X-Device-Id'], '123456789012345')
  assert.notEqual(headers['X-OS-Version'], 'macOS 15.7.4')
})

test('TRAE 出站设备号是 15 位数字：存档原样、旧 hex 与缺失按账号派生、每账号互异', async () => {
  const mod = await load('trae.ts')
  const { traeSOLOHeaders, traeWireDeviceId, traePayStatusDeviceId, traeCheckinHeaders, generateDeviceId } = mod

  // 新登录：生成的设备号是 15 位数字且首位非零（官方客户端形态）。
  for (let i = 0; i < 20; i++) {
    const id = generateDeviceId()
    assert.match(id, /^\d{15}$/)
    assert.notEqual(id[0], '0')
  }

  // 存档已是 15 位数字：原样使用，多次请求恒等（设备身份不随请求漂移）。
  const stored = fixtureCredential({ machine_id: 'a'.repeat(32), device_id: '123456789012345', uid: 'uid-fixture' })
  for (let i = 0; i < 8; i++) {
    assert.equal(traeSOLOHeaders(stored, TRAE, true)['X-Device-Id'], '123456789012345')
  }

  // 旧账号存档是 32 hex：按账号派生 15 位（32 hex 形态会被上游判 4011），且稳定。
  const legacy = fixtureCredential({ machine_id: 'a'.repeat(32), device_id: 'b'.repeat(32), uid: 'uid-fixture' })
  const derived = traeWireDeviceId(legacy)
  assert.match(derived, /^\d{15}$/)
  assert.notEqual(derived, legacy.device_id)
  assert.equal(traeSOLOHeaders(legacy, TRAE, true)['X-Device-Id'], derived)

  // 同一账号在推理 / 签到 / 付费状态三处必须同源，否则服务端看到设备漂移。
  assert.equal(traePayStatusDeviceId(legacy), derived)
  const checkinHeaders = traeCheckinHeaders(legacy, TRAE)
  assert.equal(checkinHeaders['X-Device-Id'], derived)
  assert.match(checkinHeaders['X-Market-User-Id'], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  // 与社区实现同一派生口径：sha256("sess:<uid>" + 大端计数器)，同账号跨工具一致。
  assert.equal(checkinHeaders['Vscode-Sessionid'],
    createHash('sha256').update(`sess:${legacy.uid}`).update(Buffer.alloc(4)).digest('hex'))
  assert.equal(checkinHeaders['X-Lscbd-Aid'], '787976')
  assert.equal(checkinHeaders['Package-Type'], 'stable_cn')
  assert.ok(checkinHeaders['X-Request-Id'])
  assert.equal(traeCheckinHeaders(legacy, TRAE)['X-Market-User-Id'], checkinHeaders['X-Market-User-Id'])

  // 不同账号互不相同：同一设备号被多账号共用会互相干扰签到与风控。
  const other = fixtureCredential({ machine_id: 'a'.repeat(32), device_id: '', uid: 'uid-other' })
  assert.notEqual(traeWireDeviceId(other), derived)

  // 设备号缺失也要发出合规形态（不发会让上游按异常客户端处理）。
  assert.match(traeSOLOHeaders(fixtureCredential({ machine_id: '', device_id: '' }), TRAE, true)['X-Device-Id'], /^\d{15}$/)
  // machine_id 仍然是「有才发」，不做派生。
  assert.equal('X-Machine-Id' in traeSOLOHeaders(fixtureCredential({ machine_id: '', device_id: '' }), TRAE, true), false)

  // 轮换派生函数与签到设备代次机制仍保持移除状态（含环境变量后门）。
  assert.equal('deriveRotatingMachineId' in mod, false)
  assert.equal('deriveCheckinDeviceId' in mod, false)
  assert.equal('traeUgHeaders' in mod, false)
})

test('TRAE CN IDE 四个积分接口按主进程区分签到与付费请求，包装函数保留产品版本', async () => {
  const api = await load('trae-credits.ts')
  const credential = fixtureCredential({ uid: 'credits-version-fixture', device_id: '123456789012345' })
  const product = { ...TRAE, ideVersion: 'fixture-version' }
  const sent = []
  const capture = async (url, init) => {
    sent.push({ path: new URL(url).pathname.split('/').at(-1), headers: new Headers(init.headers), body: JSON.parse(init.body) })
    return Response.json({ code: 9074 })
  }
  const original = globalThis.fetch
  try {
    globalThis.fetch = capture
    await api.makeTraeCheckinStatusHandler(product)(credential)
    await api.makeTraeClaimHandler(product)(credential)
    await api.makeTraeBalanceHandler(product)(credential)
    await api.fetchTraePayStatus(credential, product, capture, { force: true })
    await api.fetchTraeCheckinStatus(credential, { ...product, ideVersion: undefined }, capture)
  } finally { globalThis.fetch = original }
  // 2026-12-13：claim 非零回执（9074）后新增一次只读 status 回查账号级 checked_in，
  // 已签报 already-claimed 不冒充本次发放；回查仍用签到头（UG 头 + 设备号）。
  assert.deepEqual(sent.map(r => r.path), ['status', 'claim', 'status', 'ide_user_ent_usage', 'ide_user_pay_status', 'status'])
  for (const { headers } of sent) {
    assert.ok(headers.has('authorization'))
    assert.ok(![...headers.values()].includes('undefined'))
  }
  assert.deepEqual(sent.map(r => r.headers.has('app-version')), [true, true, true, false, false, false])
  assert.deepEqual(sent.map(r => r.headers.has('x-market-user-id')), [true, true, true, false, false, true])
  assert.deepEqual(sent.map(r => r.headers.get('x-app-version')), ['fixture-version', 'fixture-version', 'fixture-version', null, null, null])
  assert.deepEqual(sent.map(r => r.headers.has('x-device-id')), [true, true, true, false, false, true])
  assert.deepEqual(sent.map(r => r.body), [{ req_source: 1 }, { req_source: 1 }, { req_source: 1 },
    { require_usage: true, req_source: 1 }, { trae_client: 'IDE', device_id: credential.device_id }, { req_source: 1 }])
})

test('TRAE 旧身份凭据判定：只认设备材料版本差异，32 hex device_id 不算需要重授权', async () => {
  const { traeNeedsRelogin } = await load('trae.ts')
  const current = '3.4.32'
  const info = version => ({ ClientVersion: version })

  // 旧 SOLO 票记录 0.1.69：续期按旧身份签名，需要重新授权。
  assert.equal(traeNeedsRelogin({ device_info: info('0.1.69'), device_private_key: 'key' }, current), true)
  // 当前身份 + 完整设备材料：正常，不打扰用户。
  assert.equal(traeNeedsRelogin({ device_info: info(current), device_private_key: 'key' }, current), false)
  // 当前身份但缺私钥：签不出 DeviceProof，只能重新授权。
  assert.equal(traeNeedsRelogin({ device_info: info(current), device_private_key: '' }, current), true)
  // 有私钥却没有 DeviceInfo：续期会退回 legacy 契约，与当前身份不一致 —— 也算旧票。
  assert.equal(traeNeedsRelogin({ device_private_key: 'key' }, current), true)
  // device_info 不完整（无 ClientVersion）且有私钥：同样退回 legacy —— 算旧票。
  assert.equal(traeNeedsRelogin({ device_info: {}, device_private_key: 'key' }, current), true)
  // 完全没有设备材料（纯 legacy 票）：不做判断，不编造结论。
  assert.equal(traeNeedsRelogin({}, current), false)
  assert.equal(traeNeedsRelogin({ device_info: {} }, current), false)

  // 关键回归：device_id 是旧 32 hex **不**算需要重新授权 —— 出站会派生 15 位，
  // 推理与签到照常；判定只看设备材料记录的客户端版本，不看 device_id 形态。
  assert.equal(traeNeedsRelogin({ device_id: 'b'.repeat(32), device_info: info(current), device_private_key: 'key' }, current), false)
})

test('TRAE 签到预检容错与非零回执回查：enable 缺席不压 null，已签不冒充本次发放', async () => {
  const api = await load('trae-credits.ts')
  const credential = fixtureCredential({ uid: 'checkin-recheck-fixture', device_id: '123456789012345' })

  // ① 灰度/旧响应缺 enable：checked_in 仍是布尔 → 预检可用（active 按进行中），
  //    不再压成 null → targeted 模式 failed+unsubmitted 一发 claim 都不发。
  const noEnable = await api.fetchTraeCheckinStatus(credential, TRAE, async () =>
    Response.json({ code: 0, checked_in: false, credits: 100, streak_days: 3 }))
  assert.ok(noEnable, '缺 enable 不得压成 null')
  assert.equal(noEnable.active, true)
  assert.equal(noEnable.todayCheckedIn, false)
  // 显式 enable:false 才判活动关闭。
  const disabled = await api.fetchTraeCheckinStatus(credential, TRAE, async () =>
    Response.json({ code: 0, enable: false, checked_in: false }))
  assert.equal(disabled.active, false)
  // checked_in 非布尔仍是坏信封 → null（保守）。
  assert.equal(await api.fetchTraeCheckinStatus(credential, TRAE, async () =>
    Response.json({ code: 0, checked_in: 'yes' })), null)

  // ② claim 非零回执但账号级 checked_in=true：只读回查后报 already-claimed，
  //    不冒充本次发放、不重放 claim（社区 dsh-router-traework 同判据）。
  let claims = 0, statuses = 0
  const rechecked = await api.claimTraeDailyCheckin(credential, TRAE, async (url) => {
    const path = new URL(url).pathname
    if (path.endsWith('/claim')) { claims++; return Response.json({ code: 9074 }) }
    statuses++
    return Response.json({ code: 0, enable: true, checked_in: true, credits: 100 })
  })
  assert.equal(rechecked.kind, 'already-claimed')
  assert.equal(claims, 1, 'claim 只发一次')
  assert.equal(statuses, 1, '非零回执后只读回查一次')

  // ③ 回查仍未签：按分类报 failed（9074 → BusinessError），不重放。
  let claims2 = 0
  const stillFailed = await api.claimTraeDailyCheckin(credential, TRAE, async (url) => {
    const path = new URL(url).pathname
    if (path.endsWith('/claim')) { claims2++; return Response.json({ code: 9074 }) }
    return Response.json({ code: 0, enable: true, checked_in: false })
  })
  assert.equal(stillFailed.kind, 'failed')
  assert.equal(stillFailed.code, 9074)
  assert.equal(claims2, 1)
})

test.after(() => hooks.deregister())
