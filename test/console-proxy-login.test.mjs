// 回环反代控制台登录器：上游用注入的假 fetch 应答，代理本体是真回环 HTTP 服务。
// 断言只覆盖转发/重写/收割/取消语义，Cookie 特征串不进任何日志断言。
import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { startConsoleProxyLogin } from '../lib/console-proxy-login.js'

const ORIGIN = 'https://portal.example.test'
const HOST = 'portal.example.test'

function upstreamFixture() {
  const requests = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url))
    requests.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {} })
    assert.equal(parsed.origin, ORIGIN, '反代只允许打官方 origin')
    if (parsed.pathname === '/auth/login') {
      return new Response(
        `<html><body><a href="${ORIGIN}/dash">go</a><script>var u="${ORIGIN.replace(/\//g, '\\/')}";var v="//${HOST}/x";</script></body></html>`,
        { headers: { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'PHPSESSID=pre-fixture; Path=/; Secure; HttpOnly; SameSite=Lax',
          'x-frame-options': 'SAMEORIGIN', 'content-security-policy': "frame-ancestors 'self'" } },
      )
    }
    if (parsed.pathname === '/auth/api/login.php') {
      return new Response(JSON.stringify({ success: true }), {
        headers: {
          'content-type': 'application/json',
          'set-cookie': 'PHPSESSID=verified-fixture; Path=/; Secure; HttpOnly; SameSite=Lax, session=abc-fixture; Path=/; Secure',
        },
      })
    }
    if (parsed.pathname === '/dash') {
      return new Response('moved', { status: 302, headers: { 'content-type': 'text/plain', location: ORIGIN + '/auth/' } })
    }
    return new Response('gone', { status: 404, headers: { 'content-type': 'text/plain' } })
  }
  return { requests, fetchImpl }
}

// node:http 客户端：fetch 不允许改 Host，Host 校验用例必须走原始请求。
function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

test('反代收割：地址回写、Set-Cookie 去 Secure/Domain、Host 校验、收割后落成功页', async t => {
  const { requests, fetchImpl } = upstreamFixture()
  let matchCalls = 0
  const proxy = await startConsoleProxyLogin({
    url: ORIGIN + '/auth/login',
    matchCookies: async cookies => {
      matchCalls++
      if (!cookies.some(cookie => cookie.name === 'session')) return null
      // 模拟延迟复验：第二次收割才接受（换发会话 ID 防护）。
      return matchCalls >= 2 ? cookies.map(cookie => `${cookie.name}=${cookie.value}`).sort().join('; ') : null
    },
    fetchImpl, timeoutMs: 8000, pollIntervalMs: 40,
  })
  t.after(() => proxy.dispose())
  const port = proxy.port
  const loopback = `http://127.0.0.1:${port}`

  const page = await call(port, '/auth/login')
  assert.equal(page.status, 200)
  assert.ok(page.body.includes(`${loopback}/dash`), '绝对地址必须落回回环')
  assert.ok(page.body.includes(loopback.replace(/\//g, '\\/')), 'JSON 转义形态也要回写')
  assert.ok(page.body.includes(`//127.0.0.1:${port}/x`), '协议相对形态也要回写')
  assert.ok(!page.body.includes(ORIGIN), '正文不得残留官方 origin')
  const pageCookie = page.headers['set-cookie'][0]
  assert.match(pageCookie, /PHPSESSID=pre-fixture/)
  // 内嵌设置岛同站 iframe 需要去掉拒嵌头（回环 + 单会话 + 超时自毁约束下）。
  assert.equal(page.headers['x-frame-options'], undefined)
  assert.equal(page.headers['content-security-policy'], undefined)
  assert.ok(!/Secure/i.test(pageCookie), '回环是 http，Secure 会让浏览器拒存')
  assert.ok(!/Domain=/i.test(pageCookie), 'Domain 去掉落 host-only')
  assert.match(pageCookie, /SameSite=Lax/)

  const login = await call(port, '/auth/api/login.php', {
    method: 'POST', headers: { cookie: 'PHPSESSID=pre-fixture', 'content-type': 'application/json', referer: `${loopback}/auth/login`, origin: loopback },
    body: '{"mode":"password"}',
  })
  assert.equal(login.status, 200)
  const upstreamLogin = requests.find(entry => entry.url.endsWith('/auth/api/login.php'))
  assert.equal(upstreamLogin.headers.cookie, 'PHPSESSID=pre-fixture', '浏览器 Cookie 原样转发上游')
  assert.equal(upstreamLogin.headers.referer, ORIGIN + '/auth/login', 'referer 回写官方 origin 过 CSRF')
  assert.equal(upstreamLogin.headers.origin, ORIGIN)
  assert.equal(upstreamLogin.headers.host, HOST)
  assert.ok(login.headers['set-cookie'].every(value => !/Secure/i.test(value)))

  const harvested = await proxy.result
  assert.equal(harvested, 'PHPSESSID=verified-fixture; session=abc-fixture')

  const after = await call(port, '/dash')
  assert.equal(after.status, 200)
  assert.match(after.body, /登录完成/, '收割后导航落成功页，不再打上游')
  assert.ok(!requests.some(entry => entry.url.endsWith('/dash')), '收割后不再转发上游')

  const spoof = await call(port, '/', { headers: { host: 'evil.test' } })
  assert.equal(spoof.status, 403)
})

test('反代重定向 Location 回写回环，登录后的跳转不出代理', async t => {
  const { fetchImpl } = upstreamFixture()
  const proxy = await startConsoleProxyLogin({
    url: ORIGIN + '/auth/login', matchCookies: async () => null, fetchImpl, timeoutMs: 8000,
  })
  t.after(() => proxy.dispose())
  const res = await call(proxy.port, '/dash')
  assert.equal(res.status, 302)
  assert.equal(res.headers.location, `http://127.0.0.1:${proxy.port}/auth/`)
})

test('超时未收割 resolve null；取消 reject 且服务关闭', async t => {
  const { fetchImpl } = upstreamFixture()
  const timed = await startConsoleProxyLogin({ url: ORIGIN + '/auth/login', matchCookies: async () => null, fetchImpl, timeoutMs: 120 })
  assert.equal(await timed.result, null)
  timed.dispose()

  const controller = new AbortController()
  const aborted = await startConsoleProxyLogin({ url: ORIGIN + '/auth/login', matchCookies: async () => null, fetchImpl, signal: controller.signal, timeoutMs: 8000 })
  const port = aborted.port
  controller.abort()
  await assert.rejects(aborted.result)
  await assert.rejects(call(port, '/'), error => error.code === 'ECONNREFUSED')
})

test('过期 Set-Cookie 从 jar 删除，不作为会话候选', async t => {
  const fetchImpl = async () => new Response('ok', {
    headers: { 'content-type': 'text/plain', 'set-cookie': 'session=stale-fixture; Path=/; Max-Age=0' },
  })
  let seen = null
  const proxy = await startConsoleProxyLogin({
    url: ORIGIN + '/auth/login',
    matchCookies: async cookies => { seen = cookies; return null },
    fetchImpl, timeoutMs: 150, pollIntervalMs: 30,
  })
  t.after(() => proxy.dispose())
  await call(proxy.port, '/auth/login')
  assert.equal(await proxy.result, null)
  assert.ok(!seen?.some(cookie => cookie.name === 'session'), 'Max-Age=0 的 Cookie 不得进候选')
})
