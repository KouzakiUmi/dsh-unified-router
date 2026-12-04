// 浏览器登录的受限运行时（proot / 容器）适配：
// 远程 CDP 复用已运行浏览器、受限运行时自动加 --no-sandbox。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { isConfinedRuntime, remoteCdpTarget, BROWSER_CDP_ENV, launchIsolatedBrowserCookieLogin } from '../lib/browser-login.js'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function encodeFrame(text) {
  const payload = Buffer.from(text)
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
  if (payload.length < 65_536) {
    const header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(payload.length, 2)
    return Buffer.concat([header, payload])
  }
  const header = Buffer.alloc(10)
  header[0] = 0x81
  header[1] = 127
  header.writeBigUInt64BE(BigInt(payload.length), 2)
  return Buffer.concat([header, payload])
}

// 极简 CDP 服务端：只回 Network.getCookies，并记录调用以验证作用域。
async function startFakeCdp({ wsUrl } = {}) {
  const messages = []
  let connectionCount = 0
  const server = createServer((req, res) => {
    // 无路径的 ws 配置靠 /json/version 自动发现 DevTools 地址（Chrome 根路径不升级）。
    if (req.url?.split('?')[0] === '/json/version') {
      const port = server.address()?.port ?? 0
      const advertised = typeof wsUrl === 'function' ? wsUrl(port) : wsUrl ?? `ws://127.0.0.1:${port}/devtools/browser/fake`
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ webSocketDebuggerUrl: advertised }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  // WebSocket 升级走 'upgrade' 事件，不是 request 回调。
  server.on('upgrade', (req, socket) => {
    const connectionId = ++connectionCount
    let attachedSessionId = ''
    const key = req.headers['sec-websocket-key']
    if (!key) { socket.destroy(); return }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n'))
    let buffer = Buffer.alloc(0)
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        if (buffer.length < 2) return
        const opcode = buffer[0] & 0x0f
        const masked = (buffer[1] & 0x80) !== 0
        let length = buffer[1] & 0x7f
        let offset = 2
        if (length === 126) {
          if (buffer.length < 4) return
          length = buffer.readUInt16BE(2)
          offset = 4
        } else if (length === 127) {
          if (buffer.length < 10) return
          length = Number(buffer.readBigUInt64BE(2))
          offset = 10
        }
        let maskKey = null
        if (masked) {
          if (buffer.length < offset + 4) return
          maskKey = buffer.subarray(offset, offset + 4)
          offset += 4
        }
        if (buffer.length < offset + length) return
        let payload = buffer.subarray(offset, offset + length)
        if (maskKey) payload = Buffer.from(payload.map((byte, index) => byte ^ maskKey[index % 4]))
        buffer = buffer.subarray(offset + length)
        if (opcode === 0x8) { socket.end(); return }
        if (opcode !== 0x1) continue
        let message
        try { message = JSON.parse(payload.toString('utf8')) } catch { continue }
        messages.push({ ...message, connectionId })
        let result = {}
        if (message.method === 'Target.getTargets') result = { targetInfos: [{ targetId: 'page-1', type: 'page' }] }
        else if (message.method === 'Target.attachToTarget') {
          attachedSessionId = `session-${connectionId}`
          result = { sessionId: attachedSessionId }
        } else if (message.method === 'Network.getCookies'
          && message.sessionId === attachedSessionId
          && Array.isArray(message.params?.urls) && message.params.urls.length === 1
          && message.params.urls[0] === 'https://example.com/') {
          result = { cookies: [{ name: 'sid', value: 'session-value', domain: 'example.com' }] }
        }
        socket.write(encodeFrame(JSON.stringify({ id: message.id, result })))
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return { port, messages, get connections() { return connectionCount }, close: () => new Promise(resolve => server.close(resolve)) }
}

test('remoteCdpTarget：只接受回环地址上的 ws:// 调试端点', () => {
  assert.equal(remoteCdpTarget({}), null)
  assert.equal(remoteCdpTarget({ [BROWSER_CDP_ENV]: '   ' }), null)
  assert.deepEqual(remoteCdpTarget({ [BROWSER_CDP_ENV]: 'ws://127.0.0.1:9222/devtools/browser/abc' }),
    { wsUrl: 'ws://127.0.0.1:9222/devtools/browser/abc', host: '127.0.0.1', port: 9222 })
  // 不带路径时不能硬塞根路径（Chrome 只认 /devtools/browser/<id>），交给 HTTP 发现。
  assert.deepEqual(remoteCdpTarget({ [BROWSER_CDP_ENV]: 'ws://127.0.0.1:9222' }),
    { wsUrl: '', host: '127.0.0.1', port: 9222 })
  assert.deepEqual(remoteCdpTarget({ [BROWSER_CDP_ENV]: 'ws://localhost:9222/' }),
    { wsUrl: '', host: 'localhost', port: 9222 })
  assert.equal(remoteCdpTarget({ [BROWSER_CDP_ENV]: 'http://127.0.0.1:9222' }), null, '必须是 ws')
  assert.equal(remoteCdpTarget({ [BROWSER_CDP_ENV]: 'ws://127.0.0.1' }), null, '必须带端口')
  assert.equal(remoteCdpTarget({ [BROWSER_CDP_ENV]: 'ws://10.0.0.5:9222' }), null, '拒绝远端主机（调试端口会暴露 Cookie）')
  assert.equal(remoteCdpTarget({ [BROWSER_CDP_ENV]: 'ws://example.com:9222' }), null)
  assert.equal(remoteCdpTarget({ [BROWSER_CDP_ENV]: 'ws://user:pass@127.0.0.1:9222/devtools/browser/a' }), null)
  assert.equal(remoteCdpTarget({ [BROWSER_CDP_ENV]: 'ws://127.0.0.1:9222/devtools/browser/a?token=x' }), null)
})

test('isConfinedRuntime：proot / 容器标记命中', () => {
  assert.equal(isConfinedRuntime({}), false)
  assert.equal(isConfinedRuntime({ PROOT_TMPDIR: '/data/data/com.termux/files/usr/tmp' }), true)
  assert.equal(isConfinedRuntime({ container: 'podman' }), true)
})

test('无图形桌面时回传官方登录页，调用方可改走系统浏览器 + 手工粘贴', async () => {
  const keys = ['DISPLAY', 'WAYLAND_DISPLAY', BROWSER_CDP_ENV]
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  let unavailable
  try {
    // DISPLAY 只适用于 Linux；不要在 Windows/macOS 测试机真的打开浏览器。
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
    for (const key of keys) delete process.env[key]
    await assert.rejects(launchIsolatedBrowserCookieLogin({
      url: 'https://maas.unisound.com/login',
      matchCookies: () => null,
      onUnavailable(url, reason) { unavailable = { url, reason } },
      timeoutMs: 1000,
    }), /无图形桌面/)
    assert.equal(unavailable.url, 'https://maas.unisound.com/login')
    assert.match(unavailable.reason, /粘贴凭据/)
  } finally {
    Object.defineProperty(process, 'platform', platform)
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
})

test('远程 CDP：无图形桌面也能收割 Cookie', async () => {
  const cdp = await startFakeCdp()
  const previous = process.env[BROWSER_CDP_ENV]
  process.env[BROWSER_CDP_ENV] = `ws://127.0.0.1:${cdp.port}/devtools/browser/fake`
  try {
    const value = await launchIsolatedBrowserCookieLogin({
      url: 'https://example.com/login',
      cookieUrls: ['https://example.com'],
      matchCookies: cookies => cookies.find(cookie => cookie.name === 'sid')?.value ?? null,
      pollIntervalMs: 40,
      timeoutMs: 4000,
    })
    assert.equal(value, 'session-value', '远程浏览器里的 Cookie 必须能被收割')
    assert.deepEqual(cdp.messages.map(message => message.method), ['Target.getTargets', 'Target.attachToTarget', 'Network.getCookies'])
    assert.equal(cdp.connections, 1, 'browser WS 必须只连接一次')
    assert.ok(cdp.messages.every(message => message.connectionId === 1), 'attach 与读取必须复用同一连接')
    assert.deepEqual(cdp.messages[0].params, {})
    assert.deepEqual(cdp.messages[1].params, { targetId: 'page-1', flatten: true })
    assert.equal(cdp.messages[2].sessionId, 'session-1')
    assert.deepEqual(cdp.messages[2].params, { urls: ['https://example.com/'] })
  } finally {
    if (previous === undefined) delete process.env[BROWSER_CDP_ENV]
    else process.env[BROWSER_CDP_ENV] = previous
    await cdp.close()
  }
})

test('远程 CDP：无路径配置时 HTTP 自动发现且禁止重定向', async () => {
  const cdp = await startFakeCdp()
  const previous = process.env[BROWSER_CDP_ENV]
  const probes = []
  process.env[BROWSER_CDP_ENV] = `ws://127.0.0.1:${cdp.port}`
  try {
    const value = await launchIsolatedBrowserCookieLogin({
      url: 'https://example.com/login',
      cookieUrls: ['https://example.com'],
      fetchImpl: (url, init) => { probes.push({ url: String(url), redirect: init?.redirect }); return globalThis.fetch(url, init) },
      matchCookies: cookies => cookies.find(cookie => cookie.name === 'sid')?.value ?? null,
      pollIntervalMs: 40,
      timeoutMs: 4000,
    })
    assert.equal(value, 'session-value', '无路径配置必须能经 /json/version 发现并收割')
    assert.ok(probes.length > 0)
    assert.ok(probes.every(probe => probe.redirect === 'error'), 'CDP HTTP 探测必须禁止重定向')
  } finally {
    if (previous === undefined) delete process.env[BROWSER_CDP_ENV]
    else process.env[BROWSER_CDP_ENV] = previous
    await cdp.close()
  }
})

test('远程 CDP：空 urls 不发全量 Cookie 请求', async () => {
  const cdp = await startFakeCdp()
  const previous = process.env[BROWSER_CDP_ENV]
  process.env[BROWSER_CDP_ENV] = `ws://127.0.0.1:${cdp.port}/devtools/browser/fake`
  try {
    const value = await launchIsolatedBrowserCookieLogin({
      url: 'https://example.com/login',
      cookieUrls: [],
      matchCookies: () => 'must-not-match',
      pollIntervalMs: 20,
      timeoutMs: 120,
    })
    assert.equal(value, null)
    assert.equal(cdp.messages.length, 0)
  } finally {
    if (previous === undefined) delete process.env[BROWSER_CDP_ENV]
    else process.env[BROWSER_CDP_ENV] = previous
    await cdp.close()
  }
})

test('远程 CDP：发现的 WS 必须是回环同端口，否则不连接', async () => {
  const previous = process.env[BROWSER_CDP_ENV]
  try {
    for (const wsUrl of [
      port => `ws://127.0.0.1:${port + 1}/devtools/browser/fake`,
      port => `ws://evil.example:${port}/devtools/browser/fake`,
    ]) {
      const cdp = await startFakeCdp({ wsUrl })
      process.env[BROWSER_CDP_ENV] = `ws://127.0.0.1:${cdp.port}`
      try {
        const value = await launchIsolatedBrowserCookieLogin({
          url: 'https://example.com/login',
          cookieUrls: ['https://example.com'],
          matchCookies: () => 'must-not-match',
          pollIntervalMs: 20,
          timeoutMs: 120,
        })
        assert.equal(value, null)
        assert.equal(cdp.messages.length, 0, '非法 WS 地址不得升级连接')
      } finally { await cdp.close() }
    }
  } finally {
    if (previous === undefined) delete process.env[BROWSER_CDP_ENV]
    else process.env[BROWSER_CDP_ENV] = previous
  }
})
