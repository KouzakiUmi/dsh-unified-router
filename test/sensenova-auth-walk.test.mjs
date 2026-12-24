import test from 'node:test'
import assert from 'node:assert/strict'
import { createAuth, authWalkInternals } from '../vendor/sensenova-token-plan/index.js'

const cfg = createAuth().getConfig()

test('商汤登录跳转只允许平台后缀与当前实例端点', () => {
  for (const url of [
    'https://platform.sensenova.cn/oauth2/auth',
    'https://iam.sensecoreapi.cn/iam/authn/v1/auth/nova/login',
    'https://signin.sensecore.cn/oauth2/token',
    'https://child.sensenova.cn/path',
  ]) assert.equal(authWalkInternals.allowedAuthHost(url, cfg), true, url)
  for (const url of ['https://evil.test/', 'https://sensenova.cn.evil.test/', 'http://platform.sensenova.cn/', 'not a url']) {
    assert.equal(authWalkInternals.allowedAuthHost(url, cfg), false, url)
  }
})

test('商汤 cookie jar 遵守 Domain/Path/过期且不跨主机全量发送', () => {
  const jar = new Map()
  authWalkInternals.collectCookies(new Response(null, { headers: {
    'set-cookie': 'session=abc; Domain=.sensecore.cn; Path=/oauth2; Max-Age=60',
  } }), jar, 'https://signin.sensecore.cn/oauth2/token')
  assert.equal(authWalkInternals.cookieHeader(jar, 'https://signin.sensecore.cn/oauth2/token'), 'session=abc')
  assert.equal(authWalkInternals.cookieHeader(jar, 'https://signin.sensecore.cn/other'), '')
  assert.equal(authWalkInternals.cookieHeader(jar, 'https://platform.sensenova.cn/oauth2/token'), '')
  assert.equal(authWalkInternals.cookieHeader(jar, 'https://evil.test/oauth2/token'), '')
  authWalkInternals.collectCookies(new Response(null, { headers: { 'set-cookie': 'session=gone; Domain=.sensecore.cn; Path=/oauth2; Max-Age=0' } }),
    jar, 'https://signin.sensecore.cn/oauth2/token')
  assert.equal(authWalkInternals.cookieHeader(jar, 'https://signin.sensecore.cn/oauth2/token'), '')
})

test('商汤 followUntil 在跨站跳转前拒绝，不发出请求', async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls++; return new Response(null, { status: 302, headers: { location: 'https://evil.test/?login_challenge=x' } }) }
  try {
    await assert.rejects(authWalkInternals.followUntil('https://platform.sensenova.cn/oauth2/auth', /login_challenge=/, new Map(), cfg), error => {
      assert.match(error.message, /left the SenseNova hosts/)
      assert.doesNotMatch(error.message, /evil\.test|login_challenge/)
      return true
    })
    assert.equal(calls, 1, '只允许首跳，外部 Location 不得被请求')
  } finally { globalThis.fetch = original }
})

test('商汤 token POST 不自动跟随 307/308，避免重放授权码或 refresh token', async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (_url, init) => {
    calls++
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'manual')
    return new Response(null, { status: 307 })
  }
  try {
    await assert.rejects(createAuth().refresh('refresh-fixture'), /redirect replay/)
    assert.equal(calls, 1)
  } finally { globalThis.fetch = original }
})

test('商汤 vendor 拒绝缺少 refresh_token 的 token 响应', async () => {
  await assert.rejects(authWalkInternals.readTokenResponse(Response.json({ access_token: 'short-lived', expires_in: 10800 }), cfg), /refresh_token/)
})
