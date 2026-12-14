// 小浣熊手机转接登录离线回归：不拉真实浏览器、不打上游。
//
// 背景：上游授权页只认 `http://127.0.0.1:<port>/auth/callback` 回环 redirect，而手机
// 系统浏览器不放行 127.0.0.1 回环导航。转接方案里导航的是 proot 内无头 Chrome（能直达
// 回环），故本模块 = 官方 loopback 收码机器 + 转接无头浏览器承载授权页。
// 这里锁死接线纪律：授权页 URL 必须是回环流程给的那一份、转接地址不出本机、
// 收尾必须关掉两边、单会话、取消可联动、以及「不得静态 import backend.js」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { startRaccoonRelayLogin, __testing } from '../lib/raccoon-relay-login.js'
import { createRelayManager } from '../lib/relay-manager.js'
import { quWorkRelayFrame, quWorkRelayInput } from '../lib/managed-providers/quwork-login.js'
import { channelSpec } from '../lib/channel-specs.js'

/** 假回环流程：记录入参，结果由测试控制落定。 */
function fakeLoopback() {
  const calls = []
  let settle
  const result = new Promise((resolve, reject) => { settle = { resolve, reject } })
  result.catch(() => {})
  const flow = {
    calls,
    loginUrl: 'https://xiaohuanxiong.com/authorize?login_source=desktop&desktop_callback=loopback&redirect=http%3A%2F%2F127.0.0.1%3A43210%2Fauth%2Fcallback&state=' + 'a'.repeat(64),
    result,
    settle,
    closed: 0,
    async close() { flow.closed++ ; settle.reject(new Error('raccoon: 登录流程已关闭')) },
  }
  const startLoopback = async options => { calls.push(options); return flow }
  return { flow, startLoopback }
}

/** 假转接页：记录入参，dispose 计数。 */
function fakeRelay() {
  const calls = []
  let disposed = 0
  const open = async options => { calls.push(options); return { url: 'http://127.0.0.1:9999', port: 9999, dispose() { disposed++ } } }
  return { calls, open, disposedCount: () => disposed }
}

test('转接登录：授权页交给转接无头浏览器，地址不出本机，结果落定即两边收尾', async () => {
  const { flow, startLoopback } = fakeLoopback()
  const relay = fakeRelay()
  __testing.setBrowserFinder(() => '/usr/bin/chrome-headless-shell')
  __testing.setRelayFactory(relay.open)
  const started = await startRaccoonRelayLogin({ product: { id: 'raccoon' }, accountId: 'raccoon-1', startLoopback })
  // 回环收码器拿到产品与超时；转接页加载的正是回环流程给出的官方授权页。
  assert.equal(flow.calls.length, 1)
  assert.equal(flow.calls[0].product.id, 'raccoon')
  assert.equal(relay.calls.length, 1)
  assert.equal(relay.calls[0].url, flow.loginUrl)
  assert.equal(relay.calls[0].hideAutomation, true)
  assert.equal(relay.calls[0].userAgent, __testing.BROWSER_UA)
  // 只给会话编号，不返回回环端口、授权地址或查询参数。
  assert.equal(started.loginUrl, '')
  assert.ok(started.relaySession)
  assert.equal(started.port, undefined)
  // 不拉系统浏览器：授权页由转接无头浏览器加载。
  assert.equal(flow.calls[0].openBrowser, undefined)
  // 结果落定 → 转接页与回环服务器都收尾。
  flow.settle.resolve({ access_token: 'token' })
  assert.equal((await started.result).access_token, 'token')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(relay.disposedCount(), 1)
  assert.equal(flow.closed, 1)
  __testing.setRelayFactory(null)
  __testing.setBrowserFinder(null)
})

test('转接登录：转接页启动失败必须关掉回环服务器，不留监听', async () => {
  const { flow, startLoopback } = fakeLoopback()
  __testing.setBrowserFinder(() => '/usr/bin/chrome-headless-shell')
  __testing.setRelayFactory(async () => { throw new Error('浏览器启动超时') })
  await assert.rejects(startRaccoonRelayLogin({ product: { id: 'raccoon' }, startLoopback }), /浏览器启动超时/)
  assert.equal(flow.closed, 1)
  __testing.setRelayFactory(null)
  __testing.setBrowserFinder(null)
})

test('转接登录：并发明确拒绝，按渠道与代次取消后才能启动下一次', async t => {
  const relays = createRelayManager()
  t.after(() => { relays.dispose(); __testing.setRelayFactory(null); __testing.setBrowserFinder(null) })
  const first = fakeLoopback()
  const second = fakeLoopback()
  const relay = fakeRelay()
  __testing.setBrowserFinder(() => '/usr/bin/chrome-headless-shell')
  __testing.setRelayFactory(relay.open)
  const start = f => startRaccoonRelayLogin({ relays, product: { id: 'raccoon' }, startLoopback: f.startLoopback })
  const a = await start(first)
  const owner = { provider: 'raccoon', relaySession: a.relaySession }
  await assert.rejects(start(second), /已有转接/)
  assert.equal(second.flow.calls.length, 0)
  assert.equal(relays.cancel({ ...owner, provider: 'quwork' }), false)
  assert.equal(first.flow.closed, 0)
  assert.equal(relays.cancel(owner), true)
  await assert.rejects(a.result, /登录流程已关闭/)
  assert.equal(relay.disposedCount(), 1)
  const b = await start(second)
  assert.equal(relays.cancel(owner), false, '过期取消不能关闭新会话')
  assert.equal(second.flow.closed, 0)
  await b.close()
  await assert.rejects(b.result, /登录流程已关闭/)
  assert.equal(second.flow.closed, 1)
  assert.equal(relay.disposedCount(), 2)
})

test('转接登录：缺接收器失败，无浏览器时返回普通授权链接而不接管画面', async () => {
  const { startLoopback } = fakeLoopback()
  await assert.rejects(startRaccoonRelayLogin({ product: { id: 'raccoon' } }), /转接登录未就绪/)
  __testing.setBrowserFinder(() => null)
  const plain = await startRaccoonRelayLogin({ product: { id: 'raccoon' }, startLoopback })
  assert.equal(plain.relaySession, undefined)
  assert.match(plain.loginUrl, /^https:\/\/xiaohuanxiong\.com\/authorize/)
  await plain.close()
  __testing.setBrowserFinder(null)
})

test('转接登录：规格表声明能力位；模块不得静态依赖 backend.js（宿主包会拖垮 web-host 加载）', async () => {
  assert.equal(channelSpec('raccoon').capabilities.relayLogin, true)
  const source = await readFile(new URL('../lib/raccoon-relay-login.js', import.meta.url), 'utf8')
  const imports = [...source.matchAll(/^import\s[^'"\n]*from\s+['"]([^'"]+)['"]/gmu)].map(match => match[1])
  assert.ok(!imports.includes('./backend.js'), '不得静态 import ./backend.js')
  // 只依赖自足的转接基础设施。
  assert.deepEqual(imports.sort(), ['./browser-login.js', './browser-relay.js', './relay-manager.js'])
})

test('启动期间已占位，取消后迟到的旧浏览器只能关闭自己', async t => {
  const relays = createRelayManager(), host = { provider: 'raccoon', relaySession: 'a'.repeat(32) }
  t.after(() => { relays.dispose(); __testing.setRelayFactory(null); __testing.setBrowserFinder(null) })
  let resume, disposed = 0
  const { flow, startLoopback } = fakeLoopback()
  __testing.setBrowserFinder(() => '/fake')
  __testing.setRelayFactory(() => new Promise(resolve => { resume = () => resolve({ dispose() { disposed++ } }) }))
  const first = startRaccoonRelayLogin({ relays, product: { id: host.provider }, relaySession: host.relaySession, startLoopback })
  await new Promise(r => setImmediate(r))
  assert.throws(() => relays.reserve({ provider: 'quwork' }), /已有转接/)
  assert.equal(relays.cancel(host), true)
  assert.equal(flow.closed, 1)
  const newer = relays.reserve({ provider: 'quwork' })
  resume()
  await assert.rejects(first, /请求已结束/)
  assert.equal(disposed, 1)
  assert.ok(relays.owns(newer))
})

test('画面、输入双向隔离，跨渠道、跨宿主和迟到帧都不能借用当前会话', async t => {
  const relays = createRelayManager(), other = createRelayManager(), events = []
  t.after(() => { relays.dispose(); other.dispose() })
  const a = relays.reserve({ provider: 'raccoon' })
  let complete
  const frame = { image: 'data:image/jpeg;base64,QUJD', url: 'https://example.test/login?state=private#code', width: 390, height: 844 }
  const session = { getFrame: async () => frame, sendInput: async e => { events.push(e.type); return { ok: true } } }
  a.attach(session)
  const q = { relays, relaySession: a.relaySession }
  assert.equal(await quWorkRelayFrame(q), null)
  assert.deepEqual(await quWorkRelayInput({ type: 'key' }, q), { ok: false })
  assert.equal(await other.frame(a), null)
  assert.equal((await relays.frame(a)).url, 'https://example.test')
  session.getFrame = () => new Promise(resolve => { complete = resolve })
  const inFlight = relays.frame(a)
  a.close()
  const b = relays.reserve({ provider: 'quwork' })
  b.attach({ session: { ...session, getFrame: async () => frame } })
  complete(frame)
  assert.equal(await inFlight, null)
  assert.equal(await relays.frame(a), null)
  assert.deepEqual(await relays.input(a, { type: 'insertText' }), { ok: false })
  assert.equal(await quWorkRelayFrame(q), null)
  assert.ok((await quWorkRelayFrame({ relays, relaySession: b.relaySession })).image)
  assert.equal((await quWorkRelayInput({ type: 'click' }, { relays, relaySession: b.relaySession })).ok, true)
  assert.deepEqual(events, ['click'])
})
