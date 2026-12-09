// Loomy 官方 Workspace 短信登录回归：挑战、人机验证页、状态轮询、Cookie 建立与模型会话。
// 全部使用离线桩，不发送真实短信、不打开浏览器、不读取真实账号。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beginLoomySms, normalizeLoomyPhone, normalizeLoomySmsCode, resolveLoomySmsVerificationUrl } from '../lib/managed-providers/loomy-sms.js'
import { loomySpec, __testing as loomyTesting } from '../lib/managed-providers/loomy.js'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { createDailyCheckin } from '../lib/daily-checkin.js'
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
  const result = await loomySpec.completeSmsLogin({ fetch, phone, messageId: 'message-1', ownerCookie: 'owner-secret', code: '123456' })
  assert.equal(result.uid, 'u-sms')
  assert.equal(result.name, '资料昵称')
  assert.equal(result.credential.auth_mode, 'workspace')
  assert.equal(result.credential.website_session, 'cookie-sms')
  assert.equal(result.credential.access_token, 'sms-model-session')
  assert.deepEqual(JSON.parse(calls[0].init.body), { phone, code: '123456', messageId: 'message-1', channel: '', visitedId: '', deviceId: '' })
  assert.equal(calls[0].init.headers.Cookie, '__Host-loomy_sms_owner=owner-secret')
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
  const requestCookies = []
  const fetch = async (url, init = {}) => {
    const text = String(url)
    requestCookies.push({ url: text, cookie: new Headers(init.headers).get('cookie') })
    if (text.endsWith('/status') || text.endsWith('/api/workspace/auth/sms-code') || text.endsWith('/api/workspace/auth/login')) sentCookies.push(new Headers(init.headers).get('cookie'))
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
  assert.equal(JSON.stringify(begun).includes('owner-secret'), false)
  assert.equal(JSON.stringify([...store.values()]).includes('claim-secret'), false)
  assert.equal(JSON.stringify([...store.values()]).includes('owner-secret'), false)
  assert.ok(sentCookies.length >= 2)
  assert.ok(sentCookies.every(cookie => cookie === '__Host-loomy_sms_owner=owner-secret'), 'status 与 sms-code 必须带挑战 owner Cookie')
  await assert.rejects(() => manager.call('managed.login', { provider: 'loomy', sms: { phone } }), /操作过于频繁/)
  await assert.rejects(() => manager.call('managed.login', { provider: 'loomy', sms: { challengeId: 'wrong', code: '123456' } }), /短信登录会话无效/)
  const done = await manager.call('managed.login', { provider: 'loomy', sms: { challengeId: begun.challengeId, code: '123456' } })
  assert.equal(done.signedIn, true)
  assert.equal(done.source, 'sms')
  assert.ok(sentCookies.length >= 3)
  assert.ok(sentCookies.every(cookie => cookie === '__Host-loomy_sms_owner=owner-secret'), '最终 login 也必须带挑战 owner Cookie')
  for (const suffix of ['/auth/me', '/auth/profile', '/auth/model-session']) {
    const row = requestCookies.find(row => row.url.endsWith(suffix))
    assert.equal(row?.cookie, 'loomy_web_session=cookie-sms', `${suffix} 只带官网会话 Cookie`)
  }
  const index = JSON.parse(store.get('UNIFIED_ROUTER_LOOMY_ACCOUNTS'))
  assert.equal(index[0].source, 'sms')
  const credential = JSON.parse(store.get(index[0].credentialRef))
  assert.equal(credential.auth_mode, 'workspace')
  assert.equal(credential.website_session, 'cookie-sms')
  assert.equal(JSON.stringify(credential).includes('owner-secret'), false)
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
    phone: '13800000000', website_session: 'COOKIE-SECRET', ownerCookie: 'OWNER-COOKIE-SECRET',
  })
  assert.deepEqual(value, {
    provider: 'loomy', id: '', signedIn: false, name: '', uid: '',
    challengeId: 'challenge-public', expiresAt: 123, resendAfter: 456, maskedPhone: '138****0000', source: 'sms',
  })
  assert.doesNotMatch(JSON.stringify(value), /CLAIM-SECRET|PAGE-SECRET|13800000000|COOKIE-SECRET|OWNER-COOKIE-SECRET/)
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

test('短信诊断日志只记录脱敏摘要，能区分验证后发码被拒', async () => {
  const logs = []
  const logger = { info: line => logs.push(['info', line]), warn: line => logs.push(['warn', line]) }
  const fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/sms-challenges')) return new Response(JSON.stringify({ success: true, data: challenge }), {
      headers: { 'set-cookie': '__Host-loomy_sms_owner=owner-secret; Path=/; Secure; HttpOnly' },
    })
    if (text.endsWith('/status')) return Response.json({ success: true, data: { status: 'verified', expiresAt: Date.now() + 180_000 } })
    if (text.endsWith('/sms-code')) return Response.json({ success: false, code: 'CAPTCHA_RESTART_REQUIRED', error: '请重新完成安全验证' }, { status: 409 })
    if (text.endsWith('/cancel')) return Response.json({ success: true, data: {} })
    throw new Error('unexpected')
  }
  await assert.rejects(() => loomySpec.beginSmsLogin({ fetch, phone, signal: new AbortController().signal, logger }), { code: 'CAPTCHA_RESTART_REQUIRED' })
  const line = logs.find(([level]) => level === 'warn')?.[1]
  assert.match(line, /^\[loomy-sms\] /)
  const summary = JSON.parse(line.slice('[loomy-sms] '.length))
  assert.equal(summary.stage, 'send')
  assert.equal(summary.httpStatus, 409)
  assert.equal(summary.businessCode, 'CAPTCHA_RESTART_REQUIRED')
  assert.equal(summary.ownerIssued, true)
  assert.equal(summary.ownerAttached, true)
  assert.equal(summary.sendStarted, true)
  assert.equal(summary.lastStatus, 'verified')
  assert.ok(Number.isSafeInteger(summary.elapsedMs))
  assert.ok(Number.isSafeInteger(summary.totalElapsedMs))
  assert.doesNotMatch(line, /15800000000|13800000000|challenge-1|claim-secret|page-secret|owner-secret|message-1|sms-verification|set-cookie/i)
})


test('验证阶段诊断落盘：记录 login 的 HTTP/业务码且不泄露验证码', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-sms-diag-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const fetch = async url => {
    if (String(url).endsWith('/api/workspace/auth/login')) return Response.json({ success: false, code: 'SMS_CODE_INVALID', error: '验证码错误' }, { status: 400 })
    throw new Error('unexpected')
  }
  await assert.rejects(() => loomySpec.completeSmsLogin({
    fetch, phone, messageId: 'message-secret', ownerCookie: 'owner-secret', code: '123456', stateDir: dir,
  }), { code: 'SMS_CODE_INVALID', status: 400 })
  const line = await readFile(join(dir, 'loomy-sms-diagnostics.log'), 'utf8')
  const summary = JSON.parse(line.slice(line.indexOf('{') ))
  assert.equal(summary.stage, 'login')
  assert.equal(summary.httpStatus, 400)
  assert.equal(summary.businessCode, 'SMS_CODE_INVALID')
  assert.equal(summary.ownerAttached, true)
  assert.doesNotMatch(line, /13800000000|15800000000|message-secret|123456|owner-secret|cookie-secret|token-secret/i)
})

test('浏览器 Cookie 只认精确官网域，手机号归一化后才掩码', () => {
  const cookie = { name: 'loomy_web_session', value: 'cookie-value' }
  assert.equal(loomyTesting.isLoomyWebsiteCookie({ ...cookie, domain: 'loomy.xunfei.cn' }), true)
  assert.equal(loomyTesting.isLoomyWebsiteCookie({ ...cookie, domain: '.loomy.xunfei.cn' }), true)
  for (const domain of [undefined, '', 'evil.example', 'loomy.xunfei.cn.evil.example', 'sub.loomy.xunfei.cn']) {
    assert.equal(loomyTesting.isLoomyWebsiteCookie({ ...cookie, domain }), false, String(domain))
  }
  assert.equal(loomyTesting.maskPhone('138-0000-0000'), '138****0000')
  assert.equal(loomyTesting.maskPhone(phone), '138****0000')
  assert.equal(loomyTesting.maskPhone('not-a-phone'), '')
  assert.equal(loomyTesting.maskPhone('138000000000'), '')
})

test('无图形桌面降级原因保留在安全公开错误中', async () => {
  const { safePublicErrorMessage } = await import('../lib/channel-contract.js')
  loomyTesting.setCookieLogin(async ({ onUnavailable }) => {
    onUnavailable?.('', '当前宿主无图形桌面，无法自动拉起浏览器')
    return null
  })
  try {
    const error = await loomySpec.loginWithBrowser({
      fetch: async () => { throw new Error('不应发请求') }, signal: new AbortController().signal,
    }).then(() => null, value => value)
    assert.match(error.message, /当前宿主无图形桌面/)
    assert.match(error.message, /粘贴 Cookie/)
    assert.equal(safePublicErrorMessage(error.message), error.message)
  } finally {
    loomyTesting.setCookieLogin(null)
  }
})

test('短信诊断 status 使用枚举白名单，未知上游状态不落盘', async () => {
  const logs = []
  const logger = { info: line => logs.push(['info', line]), warn: line => logs.push(['warn', line]) }
  const fetch = async url => {
    const text = String(url)
    if (text.endsWith('/sms-challenges')) return new Response(JSON.stringify({ success: true, data: challenge }), {
      headers: { 'set-cookie': '__Host-loomy_sms_owner=owner-secret; Path=/; Secure; HttpOnly' },
    })
    if (text.endsWith('/status')) return Response.json({ success: true, data: { status: 'upstream-status-secret', expiresAt: Date.now() + 180_000 } })
    if (text.endsWith('/cancel')) return Response.json({ success: true, data: {} })
    throw new Error('unexpected')
  }
  await assert.rejects(() => loomySpec.beginSmsLogin({ fetch, phone, signal: new AbortController().signal, logger }), { code: 'SMS_VERIFICATION_INVALID' })
  const line = logs[0]?.[1]
  assert.match(line, /^\[loomy-sms\] /)
  const summary = JSON.parse(line.slice('[loomy-sms] '.length))
  assert.equal(summary.lastStatus, 'unknown')
  assert.doesNotMatch(line, /upstream-status-secret/)
})

test('临时签到失败：网络/408/5xx/畸形 200 记 pending，只有 429 明确拒单才退避重提', async () => {
  const credential = { auth_mode: 'workspace', access_token: 'model-token', website_session: 'website-cookie', userid: 'u-checkin' }
  const handle = fetch => ({ transportScope: {}, getCredential: async () => credential, fetch })
  assert.deepEqual(await loomySpec.checkin(handle(async () => { throw new TypeError('network failed') }), {}), {
    outcome: 'pending', pendingReason: 'no-response',
  })
  for (const status of [408, 503]) {
    assert.deepEqual(await loomySpec.checkin(handle(async () => Response.json({ success: false }, { status })), {}), {
      outcome: 'pending', pendingReason: 'no-response',
    })
  }
  assert.deepEqual(await loomySpec.checkin(handle(async () => Response.json({ success: true })), {}), {
    outcome: 'pending', pendingReason: 'response-unconfirmed',
  })
  assert.deepEqual(await loomySpec.checkin(handle(async () => Response.json({ success: false }, { status: 429 })), {}), {
    outcome: 'failed', retryable: true, unsubmitted: true,
  })
  assert.deepEqual(await loomySpec.checkin(handle(async () => Response.json({ success: false }, { status: 400 })), {}), {
    outcome: 'pending', pendingReason: 'response-unconfirmed',
  })
  await assert.rejects(() => loomySpec.checkin(handle(async () => Response.json({ success: false }, { status: 401 })), {}), /登录已失效/)
})

test('签到明确拒单写退避票据：自动当日不重试，手动触发可再试', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-checkin-retry-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let now = Date.parse('2026-12-05T01:00:00Z')
  let calls = 0
  const businessDate = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
  const credential = { auth_mode: 'workspace', access_token: 'model-token', website_session: 'website-cookie', userid: 'u-checkin' }
  const handle = {
    transportScope: {},
    getCredential: async () => credential,
    fetch: async () => {
      calls += 1
      if (calls === 1) return Response.json({ success: false }, { status: 429 })
      return Response.json({ success: true, data: { dailyCheckIn: { status: 'claimed', amount: 5, businessDate } } })
    },
  }
  const scheduler = createDailyCheckin({
    dir,
    now: () => now,
    adapters: new Map([['loomy', {
      resetHour: 0,
      balanceEvidence: false,
      list: async () => [{ id: 'loomy-1', name: '测试账号' }],
      claim: async () => {
        const result = await loomySpec.checkin(handle)
        return { kind: result.outcome, pendingReason: result.pendingReason, unsubmitted: result.unsubmitted === true }
      },
    }]]),
  })
  t.after(() => scheduler.dispose())
  const first = await scheduler.claim('loomy', undefined, undefined, true)
  assert.equal(first[0].outcome.kind, 'failed')
  assert.equal(calls, 1)
  now += 16 * 60_000
  const auto = await scheduler.claim('loomy', undefined, undefined, true)
  assert.equal(auto[0].outcome.kind, 'failed')
  assert.equal(calls, 1, '退避到期自动路径也不重试')
  const manual = await scheduler.claim('loomy', undefined, undefined, false)
  assert.equal(manual[0].outcome.kind, 'claimed')
  assert.equal(calls, 2, '手动触发放行一次')
})

test('签到 5xx 保留 pending，不重放，只读 summary 可确认', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-checkin-pending-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let now = Date.parse('2026-12-05T01:00:00Z')
  let claimCalls = 0
  let summaryReads = 0
  const businessDate = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
  const credential = { auth_mode: 'workspace', access_token: 'model-token', website_session: 'website-cookie', userid: 'u-checkin' }
  const handle = {
    transportScope: {},
    getCredential: async () => credential,
    fetch: async url => {
      const text = String(url)
      if (text.endsWith('/api/workspace/points/daily-check-in')) {
        claimCalls += 1
        return Response.json({ success: false }, { status: 503 })
      }
      if (text.endsWith('/api/workspace/auth/points-summary')) {
        summaryReads += 1
        return Response.json({ success: true, data: { dailyCheckIn: { status: 'claimed', amount: 5, businessDate } } })
      }
      throw new Error(`意外请求: ${text}`)
    },
  }
  const scheduler = createDailyCheckin({
    dir,
    now: () => now,
    adapters: new Map([['loomy', {
      resetHour: 0,
      balanceEvidence: false,
      list: async () => [{ id: 'loomy-1', name: '测试账号' }],
      claim: async () => {
        const result = await loomySpec.checkin(handle)
        return { kind: result.outcome, pendingReason: result.pendingReason, unsubmitted: result.unsubmitted === true }
      },
      verify: async () => {
        const result = await loomySpec.checkinStatus(handle)
        return { kind: result.outcome === 'done' ? 'already-claimed' : result.outcome, credit: result.credit }
      },
    }]]),
  })
  t.after(() => scheduler.dispose())
  const first = await scheduler.claim('loomy', undefined, undefined, true)
  assert.equal(first[0].outcome.kind, 'pending')
  assert.equal(first[0].outcome.pendingReason, 'no-response')
  now += 16 * 60_000
  const second = await scheduler.claim('loomy', undefined, undefined, true)
  assert.equal(second[0].outcome.kind, 'pending')
  assert.equal(second[0].repeated, true)
  assert.equal(claimCalls, 1, 'pending 主记录不得重放签到')
  const verified = await scheduler.query('loomy', 'loomy-1')
  assert.equal(verified[0].verified, true)
  assert.equal(verified[0].outcome.kind, 'already-claimed')
  assert.equal(summaryReads, 1)
  assert.equal(claimCalls, 1)
})
