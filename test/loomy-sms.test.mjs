// Loomy 官方 Workspace 短信登录回归：挑战、人机验证页、状态轮询、Cookie 建立与模型会话。
// 全部使用离线桩，不发送真实短信、不打开浏览器、不读取真实账号。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beginLoomySms, normalizeLoomyPhone, normalizeLoomySmsCode, resolveLoomySmsVerificationUrl } from '../lib/managed-providers/loomy-sms.js'
import { loomySpec, __testing as loomyTesting } from '../lib/managed-providers/loomy.js'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { publicResult } from '../lib/web-host.js'

const WORKSPACE = 'https://loomy.xunfei.cn'
const BASE = 'https://loomyad.xunfei.cn/api/v1'
const phone = '13800000000'
const challenge = {
  challengeId: 'challenge-1',
  claimToken: 'claim-secret',
  expiresAt: Date.now() + 180_000,
  verificationUrl: `${WORKSPACE}/api/workspace/auth/sms-verification#challengeId=challenge-1&pageToken=page-secret`,
}

test('官方短信验证页只接受官网路径与匹配的 challengeId/pageToken', () => {
  assert.equal(resolveLoomySmsVerificationUrl(WORKSPACE, challenge),
    `${WORKSPACE}/api/workspace/auth/sms-verification#challengeId=challenge-1&pageToken=page-secret`)
  for (const broken of [
    { ...challenge, verificationUrl: 'https://evil.example/api/workspace/auth/sms-verification#challengeId=challenge-1&pageToken=page-secret' },
    { ...challenge, verificationUrl: `${WORKSPACE}/api/workspace/auth/sms-verification#challengeId=other&pageToken=page-secret` },
    { ...challenge, verificationUrl: `${WORKSPACE}/api/workspace/auth/sms-verification#challengeId=challenge-1&pageToken=claim-secret` },
    { ...challenge, claimToken: '' },
    { ...challenge, expiresAt: 0 },
  ]) assert.throws(() => resolveLoomySmsVerificationUrl(WORKSPACE, broken))
  assert.equal(normalizeLoomyPhone(' 138-0000-0000 '), phone)
  assert.throws(() => normalizeLoomyPhone('12800000000'), /手机号/)
  assert.equal(normalizeLoomySmsCode(' 123 456 '), '123456')
  assert.throws(() => normalizeLoomySmsCode('123'), /6 位/)
})

test('短信发送：先轮询官方人机验证状态，verified 后才请求短信码', async () => {
  const calls = []
  let opened = 0
  const result = await beginLoomySms({
    baseUrl: WORKSPACE,
    phone,
    pollMs: 1,
    openBrowser: async () => { opened += 1 },
    onUrl: url => calls.push({ kind: 'url', url }),
    request: async (path, body) => {
      calls.push({ kind: 'request', path, body })
      if (path.endsWith('/sms-challenges')) return challenge
      if (path.endsWith('/status')) return calls.filter(row => row.path?.endsWith('/status')).length === 1
        ? { status: 'pending', expiresAt: Date.now() + 180_000 }
        : { status: 'verified', expiresAt: Date.now() + 180_000 }
      if (path.endsWith('/sms-code')) return { messageId: 'message-1', expiresIn: 300 }
      throw new Error(`意外请求: ${path}`)
    },
  })
  assert.deepEqual(result, { messageId: 'message-1', expiresIn: 300 })
  assert.equal(opened, 1)
  assert.deepEqual(calls[1], { kind: 'url', url: challenge.verificationUrl })
  assert.deepEqual(calls.find(row => row.path?.endsWith('/sms-challenges')).body, { phone, purpose: 'sms_login' })
  assert.deepEqual(calls.find(row => row.path?.endsWith('/status')).body, { claimToken: 'claim-secret' })
  assert.deepEqual(calls.find(row => row.path?.endsWith('/sms-code')).body, {
    phone, challengeId: 'challenge-1', claimToken: 'claim-secret',
  })
})

test('proot 无 xdg-open：仍回传官方验证链接并继续轮询，不依赖 Chromium/CDP', async () => {
  let loginUrl = ''
  let openerCalls = 0
  let statusReads = 0
  const result = await beginLoomySms({
    baseUrl: WORKSPACE,
    phone,
    pollMs: 1,
    onUrl: url => { loginUrl = url },
    openBrowser: async () => { openerCalls += 1; throw new Error('xdg-open not found') },
    request: async path => {
      if (path.endsWith('/sms-challenges')) return challenge
      if (path.endsWith('/status')) {
        statusReads += 1
        return { status: statusReads === 1 ? 'pending' : 'verified', expiresAt: Date.now() + 180_000 }
      }
      if (path.endsWith('/sms-code')) return { messageId: 'message-proot', expiresIn: 300 }
      throw new Error(`意外请求: ${path}`)
    },
  })
  assert.equal(loginUrl, challenge.verificationUrl)
  assert.equal(openerCalls, 1)
  assert.equal(statusReads, 2)
  assert.deepEqual(result, { messageId: 'message-proot', expiresIn: 300 })
})

test('人机验证失败或取消：不发送短信码，并 best-effort 取消挑战', async () => {
  for (const status of ['failed', 'cancelled', 'expired']) {
    const paths = []
    await assert.rejects(() => beginLoomySms({
      baseUrl: WORKSPACE,
      phone,
      pollMs: 1,
      request: async path => {
        paths.push(path)
        if (path.endsWith('/sms-challenges')) return challenge
        if (path.endsWith('/status')) return { status, expiresAt: Date.now() + 180_000 }
        throw new Error('不应请求短信码')
      },
    }))
    assert.ok(paths.some(path => path.endsWith('/cancel')))
    assert.ok(paths.every(path => !path.endsWith('/sms-code')))
  }
})

test('挑战已建立但验证地址非法：取消挑战，不继续发送短信码', async () => {
  const paths = []
  await assert.rejects(() => beginLoomySms({
    baseUrl: WORKSPACE,
    phone,
    request: async path => {
      paths.push(path)
      if (path.endsWith('/sms-challenges')) return { ...challenge, verificationUrl: 'https://evil.example/verify' }
      if (path.endsWith('/cancel')) return {}
      throw new Error('不应继续流程')
    },
  }))
  assert.ok(paths.some(path => path.endsWith('/cancel')))
  assert.ok(paths.every(path => !path.endsWith('/sms-code')))
})

test('挑战期限非法：同样取消已建立的挑战', async () => {
  const paths = []
  await assert.rejects(() => beginLoomySms({
    baseUrl: WORKSPACE,
    phone,
    request: async path => {
      paths.push(path)
      if (path.endsWith('/sms-challenges')) return { ...challenge, expiresAt: 0 }
      if (path.endsWith('/cancel')) return {}
      throw new Error('不应继续流程')
    },
  }))
  assert.ok(paths.some(path => path.endsWith('/cancel')))
})

test('短信提交：官网 Set-Cookie 建立会话，再换 2.0 模型会话', async () => {
  const calls = []
  const fetch = async (url, init = {}) => {
    const text = String(url)
    calls.push({ url: text, init })
    if (text.endsWith('/api/workspace/auth/login')) {
      return new Response(JSON.stringify({ success: true, data: { userId: 'u-sms', nickname: '短信账号' } }), {
        headers: { 'set-cookie': 'loomy_web_session=cookie-sms; Path=/; HttpOnly' },
      })
    }
    if (text.endsWith('/api/workspace/auth/me')) return Response.json({ success: true, data: { userId: 'u-sms', phone, nickname: '我' } })
    if (text.endsWith('/api/workspace/auth/profile')) return Response.json({ success: true, data: { nickname: '资料昵称' } })
    if (text.endsWith('/api/workspace/auth/model-session')) {
      return Response.json({ success: true, data: { session: 'sms-model-session', baseUrl: BASE, expiresAt: Date.now() + 3_600_000, userId: 'u-sms' } })
    }
    throw new Error(`意外请求: ${text}`)
  }
  const result = await loomySpec.completeSmsLogin({ fetch, phone, messageId: 'message-1', code: '123456' })
  assert.equal(result.uid, 'u-sms')
  assert.equal(result.name, '资料昵称')
  assert.equal(result.credential.auth_mode, 'workspace')
  assert.equal(result.credential.website_session, 'cookie-sms')
  assert.equal(result.credential.access_token, 'sms-model-session')
  assert.deepEqual(JSON.parse(calls[0].init.body), { phone, code: '123456', messageId: 'message-1' })
  assert.equal(calls[0].init.headers.Cookie, undefined)
  assert.equal(calls.find(row => row.url.endsWith('/auth/me')).init.headers.Cookie, 'loomy_web_session=cookie-sms')
})

test('短信账号无昵称时只展示掩码手机号，完整号码仅留凭据', async () => {
  const fetch = async url => {
    const text = String(url)
    if (text.endsWith('/api/workspace/auth/login')) {
      return new Response(JSON.stringify({ success: true, data: { userId: 'u-sms', phone } }), {
        headers: { 'set-cookie': 'loomy_web_session=cookie-sms; Path=/; HttpOnly' },
      })
    }
    if (text.endsWith('/api/workspace/auth/me')) return Response.json({ success: true, data: { userId: 'u-sms', phone } })
    if (text.endsWith('/api/workspace/auth/profile')) return Response.json({ success: true, data: {} })
    if (text.endsWith('/api/workspace/auth/model-session')) {
      return Response.json({ success: true, data: { session: 'sms-model-session', baseUrl: BASE, expiresAt: Date.now() + 3_600_000, userId: 'u-sms' } })
    }
    throw new Error(`意外请求: ${text}`)
  }
  const result = await loomySpec.completeSmsLogin({ fetch, phone, messageId: 'message-1', code: '123456' })
  assert.equal(result.name, '138****0000')
  assert.equal(result.credential.phone, phone)
})

test('短信挑战 owner Cookie：从 Set-Cookie 解析并在后续请求原样带回', () => {
  assert.equal(loomyTesting.smsOwnerCookieFrom(new Headers({ 'set-cookie': '__Host-loomy_sms_owner=owner-secret; Path=/; Secure; HttpOnly' })), 'owner-secret')
  assert.equal(loomyTesting.smsOwnerCookieFrom(new Headers({ 'set-cookie': 'loomy_web_session=other; Path=/' })), '')
})

test('管理器短信两步登录：挑战不落盘，完成后以 sms 来源保存 workspace 凭据', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-sms-manager-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const store = new Map()
  const host = {
    credentials: {
      resolve: async ref => store.has(ref) ? { value: store.get(ref) } : null,
      set: async (ref, value) => { store.set(ref, value) },
      delete: async ref => { store.delete(ref) },
    },
    llm: { registerAdapter() { return () => {} }, emitAdaptersUpdated() {} },
  }
  const sentCookies = []
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/status') || text.endsWith('/api/workspace/auth/sms-code')) sentCookies.push(new Headers(init.headers).get('cookie'))
    if (text.endsWith('/api/workspace/auth/sms-challenges')) return new Response(JSON.stringify({ success: true, data: challenge }), {
      headers: { 'set-cookie': '__Host-loomy_sms_owner=owner-secret; Path=/; Secure; HttpOnly; SameSite=Strict' },
    })
    if (text.endsWith('/status')) return Response.json({ success: true, data: { status: 'verified', expiresAt: Date.now() + 180_000 } })
    if (text.endsWith('/api/workspace/auth/sms-code')) return Response.json({ success: true, data: { messageId: 'message-1', expiresIn: 300 } })
    if (text.endsWith('/api/workspace/auth/login')) {
      return new Response(JSON.stringify({ success: true, data: { userId: 'u-sms', phone, nickname: '短信账号' } }), {
        headers: { 'set-cookie': 'loomy_web_session=cookie-sms; Path=/; HttpOnly' },
      })
    }
    if (text.endsWith('/api/workspace/auth/me')) return Response.json({ success: true, data: { userId: 'u-sms', phone, nickname: '短信账号' } })
    if (text.endsWith('/api/workspace/auth/profile')) return Response.json({ success: true, data: { nickname: '短信账号' } })
    if (text.endsWith('/api/workspace/auth/model-session')) {
      return Response.json({ success: true, data: { session: 'sms-model-session', baseUrl: BASE, expiresAt: Date.now() + 3_600_000, userId: 'u-sms' } })
    }
    if (text.endsWith('/desktop/models')) return Response.json({ data: [{ id: 'chat', protocol: 'openai' }] })
    throw new Error(`意外请求: ${text}`)
  }
  const manager = createManagedChannelManager(host, loomySpec, {
    stateFile: join(dir, 'state.json'), catalogFile: join(dir, 'catalog.json'), modelSettingsFile: join(dir, 'models.json'),
    createAdapter: async ({ rows }) => ({ ids: rows.map(row => row.id) }),
    fetch,
  })
  t.after(() => manager.dispose())
  const begun = await manager.call('managed.login', { provider: 'loomy', sms: { phone } })
  assert.equal(begun.signedIn, false)
  assert.match(begun.challengeId, /^[0-9a-f-]{36}$/)
  assert.equal(begun.maskedPhone, '138****0000')
  assert.equal(JSON.stringify([...store.values()]).includes('claim-secret'), false)
  assert.ok(sentCookies.length >= 2)
  assert.ok(sentCookies.every(cookie => cookie === '__Host-loomy_sms_owner=owner-secret'), 'status 与 sms-code 必须带挑战 owner Cookie')
  await assert.rejects(() => manager.call('managed.login', { provider: 'loomy', sms: { phone } }), /操作过于频繁/)
  await assert.rejects(() => manager.call('managed.login', { provider: 'loomy', sms: { challengeId: 'wrong', code: '123456' } }), /短信登录会话无效/)
  const done = await manager.call('managed.login', { provider: 'loomy', sms: { challengeId: begun.challengeId, code: '123456' } })
  assert.equal(done.signedIn, true)
  assert.equal(done.source, 'sms')
  const index = JSON.parse(store.get('UNIFIED_ROUTER_LOOMY_ACCOUNTS'))
  assert.equal(index[0].source, 'sms')
  const credential = JSON.parse(store.get(index[0].credentialRef))
  assert.equal(credential.auth_mode, 'workspace')
  assert.equal(credential.website_session, 'cookie-sms')
})

test('短信人机验证地址只出现在即时登录状态，不进普通快照', async t => {
  const store = new Map()
  const host = {
    credentials: {
      resolve: async ref => store.has(ref) ? { value: store.get(ref) } : null,
      set: async (ref, value) => { store.set(ref, value) },
    },
    llm: { registerAdapter() { return () => {} }, emitAdaptersUpdated() {} },
  }
  let release
  const gate = new Promise(resolve => { release = resolve })
  let started
  const ready = new Promise(resolve => { started = resolve })
  const spec = {
    ...loomySpec,
    async beginSmsLogin({ onUrl }) {
      onUrl(challenge.verificationUrl)
      started()
      await gate
      return { messageId: 'message-ephemeral', expiresIn: 300 }
    },
  }
  const manager = createManagedChannelManager(host, spec)
  t.after(() => { release(); manager.dispose() })
  const pending = manager.call('managed.login', { provider: 'loomy', sms: { phone } })
  await ready
  assert.equal(manager.getLoginState().loginUrl, challenge.verificationUrl)
  assert.equal((await manager.collectSnapshot()).loginUrl, '')
  release()
  await pending
})

test('短信登录公开投影不泄露 claimToken、pageToken、手机号或 Cookie', () => {
  const value = publicResult('managed.login', {
    provider: 'loomy', signedIn: false, challengeId: 'challenge-public', expiresAt: 123, resendAfter: 456,
    maskedPhone: '138****0000', source: 'sms', claimToken: 'CLAIM-SECRET', pageToken: 'PAGE-SECRET',
    phone: '13800000000', website_session: 'COOKIE-SECRET',
  })
  assert.deepEqual(value, {
    provider: 'loomy', id: '', signedIn: false, name: '', uid: '',
    challengeId: 'challenge-public', expiresAt: 123, resendAfter: 456, maskedPhone: '138****0000', source: 'sms',
  })
  assert.doesNotMatch(JSON.stringify(value), /CLAIM-SECRET|PAGE-SECRET|13800000000|COOKIE-SECRET/)
})

test('验证终态先于 expiresAt：failed + CAPTCHA_RESTART_REQUIRED 保留具体安全错误', async () => {
  await assert.rejects(() => beginLoomySms({
    baseUrl: WORKSPACE, phone, pollMs: 1,
    request: async path => {
      if (path.endsWith('/sms-challenges')) return challenge
      if (path.endsWith('/status')) return { status: 'failed', code: 'CAPTCHA_RESTART_REQUIRED' }
      if (path.endsWith('/cancel')) return {}
      throw new Error('不应发码')
    },
  }), { code: 'CAPTCHA_RESTART_REQUIRED', message: '人机验证未通过，请重新获取验证码' })
})

test('发送网络中断：结果不确定，不自动重放也不断言未发送', async () => {
  await assert.rejects(() => beginLoomySms({
    baseUrl: WORKSPACE, phone, pollMs: 1,
    request: async path => {
      if (path.endsWith('/sms-challenges')) return challenge
      if (path.endsWith('/status')) return { status: 'verified', expiresAt: Date.now() + 180_000 }
      if (path.endsWith('/sms-code')) throw new TypeError('network failed')
      if (path.endsWith('/cancel')) return {}
      throw new Error('unexpected')
    },
  }), { code: 'SMS_SEND_UNCERTAIN', message: '短信发送结果未确认，请稍后查看短信，不要立即重发' })
})

test('发送明确 409：保留业务错误，不误判为结果不确定', async () => {
  await assert.rejects(() => beginLoomySms({
    baseUrl: WORKSPACE, phone, pollMs: 1,
    request: async path => {
      if (path.endsWith('/sms-challenges')) return challenge
      if (path.endsWith('/status')) return { status: 'verified', expiresAt: Date.now() + 180_000 }
      if (path.endsWith('/sms-code')) throw Object.assign(new Error('captcha'), { code: 'CAPTCHA_RESTART_REQUIRED', status: 409 })
      if (path.endsWith('/cancel')) return {}
      throw new Error('unexpected')
    },
  }), { code: 'CAPTCHA_RESTART_REQUIRED', status: 409 })
})

test('短信安全错误公开投影：具体提示不退化成操作失败', async () => {
  const { safePublicErrorMessage } = await import('../lib/channel-contract.js')
  for (const message of ['人机验证失败，请重新获取验证码', '人机验证未通过，请重新获取验证码',
    '短信发送结果未确认，请稍后查看短信，不要立即重发', 'Loomy 官网登录会话无效或已过期']) {
    assert.equal(safePublicErrorMessage(message), message)
  }
})
