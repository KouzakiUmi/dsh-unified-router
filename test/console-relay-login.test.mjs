import test from 'node:test'
import assert from 'node:assert/strict'
import { startConsoleRelayLogin } from '../lib/console-relay-login.js'

const URL = 'https://maas.antdigital.com/console/token-plan-agent'
const COOKIES = [{ name: 'session', value: 'fixture', domain: 'maas.antdigital.com' }]

function relayFixture(captured, disposed) {
  return async options => {
    captured.options = options
    return {
      url: 'http://127.0.0.1:39996',
      session: { closed: false, async getCookies(urls) { captured.cookieUrls.push(urls); return COOKIES } },
      dispose() { disposed.count++ },
    }
  }
}

test('控制台转接：桌面视口完整出码，只经共享匹配器返回已复验 Cookie', async () => {
  const captured = { options: null, cookieUrls: [] }, disposed = { count: 0 }, urls = []
  let matches = 0
  const login = await startConsoleRelayLogin({
    url: URL, cookieUrls: ['https://maas.antdigital.com'], onUrl: url => urls.push(url),
    matchCookies: async cookies => {
      assert.deepEqual(cookies, COOKIES)
      return ++matches >= 2 ? 'session=verified-fixture' : null
    },
    relayFactory: relayFixture(captured, disposed), pollIntervalMs: 1,
  })
  assert.equal(await login.result, 'session=verified-fixture')
  assert.deepEqual(urls, ['http://127.0.0.1:39996'])
  assert.deepEqual(captured.options.viewport, { width: 1024, height: 800, mobile: false })
  assert.equal(captured.options.displayScale, undefined)
  assert.equal(captured.options.hideAutomation, true)
  assert.match(captured.options.userAgent, /Windows/)
  assert.equal(captured.options.url, URL)
  assert.equal(captured.cookieUrls.length, 2)
  login.dispose()
  assert.equal(disposed.count, 1)
})

test('控制台转接：超时返回 null，取消 reject，两种收尾都释放浏览器', async () => {
  const timedCapture = { options: null, cookieUrls: [] }, timedDispose = { count: 0 }
  const timed = await startConsoleRelayLogin({
    url: URL, matchCookies: async () => null, relayFactory: relayFixture(timedCapture, timedDispose),
    timeoutMs: 15, pollIntervalMs: 1,
  })
  assert.equal(await timed.result, null)
  assert.equal(timedDispose.count, 1)
  timed.dispose()

  const cancelCapture = { options: null, cookieUrls: [] }, cancelDispose = { count: 0 }
  const controller = new AbortController()
  const pending = await startConsoleRelayLogin({
    url: URL, signal: controller.signal, matchCookies: async () => null,
    relayFactory: relayFixture(cancelCapture, cancelDispose), pollIntervalMs: 50,
  })
  controller.abort()
  await assert.rejects(pending.result)
  assert.equal(cancelDispose.count, 1)
  pending.dispose()
})

test('控制台转接：浏览器断开立即失败，不继续轮询旧二维码', async () => {
  let matches = 0, disposed = 0
  const login = await startConsoleRelayLogin({
    url: URL, matchCookies: async () => { matches++; return null },
    relayFactory: async () => ({
      url: 'http://127.0.0.1:39994',
      session: { closed: true, getCookies: async () => [] },
      dispose() { disposed++ },
    }),
  })
  await assert.rejects(login.result, /转接连接中断/)
  assert.equal(matches, 0)
  login.dispose()
  assert.equal(disposed, 1)
})

test('控制台转接：渲染进程崩溃（主进程仍在）时经存活探测失败，不等超时', async () => {
  let frames = 0
  const session = {
    get closed() { return frames >= 5 },
    getCookies: async () => [],
    async getFrame() { frames++; return null },
  }
  const login = await startConsoleRelayLogin({
    url: URL, matchCookies: async () => null, pollIntervalMs: 1, probeIntervalMs: 0, timeoutMs: 5000,
    relayFactory: async () => ({ url: 'http://127.0.0.1:39993', session, dispose() {} }),
  })
  await assert.rejects(login.result, /转接连接中断/)
  assert.ok(frames >= 5)
  login.dispose()
})
