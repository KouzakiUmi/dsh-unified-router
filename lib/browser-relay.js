// 本地浏览器转接：proot 内无头 Chrome ↔ DSH GUI，全程 127.0.0.1 回环。
// 插件只转发画面与用户输入，不自动解题、不记录键入内容、不伪造轨迹。
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findChromiumBrowser, isConfinedRuntime } from './browser-login.js'

const MAX_WS_BYTES = 4 * 1024 * 1024

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('已取消'))
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    timer.unref?.()
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error('已取消')) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 持久 CDP 连接：请求/响应按 id 配对，事件忽略。 */
class CdpConnection {
  #ws; #seq = 0; #pending = new Map(); #closed = false
  constructor(ws) {
    this.#ws = ws
    ws.onmessage = event => {
      if (typeof event.data !== 'string' || event.data.length > MAX_WS_BYTES) return
      let msg; try { msg = JSON.parse(event.data) } catch { return }
      const entry = this.#pending.get(msg.id)
      if (!entry) return
      this.#pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) entry.reject(new Error(msg.error.message || 'CDP 错误'))
      else entry.resolve(msg.result ?? {})
    }
    ws.onclose = ws.onerror = () => this.#failAll(new Error('浏览器连接已断开'))
  }
  #failAll(err) {
    if (this.#closed) return
    this.#closed = true
    for (const [, entry] of this.#pending) { clearTimeout(entry.timer); entry.reject(err) }
    this.#pending.clear()
  }
  send(method, params = {}, timeoutMs = 8000) {
    if (this.#closed) return Promise.reject(new Error('浏览器连接已断开'))
    const id = ++this.#seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error('CDP 超时')) }, timeoutMs)
      this.#pending.set(id, { resolve, reject, timer })
      try { this.#ws.send(JSON.stringify({ id, method, params })) }
      catch (err) { clearTimeout(timer); this.#pending.delete(id); reject(err) }
    })
  }
  close() { this.#failAll(new Error('已关闭')); try { this.#ws.close() } catch {} }
  get closed() { return this.#closed }
}

async function discoverPageWs(port, fetchImpl, signal) {
  for (let i = 0; i < 40; i++) {
    signal?.throwIfAborted()
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1200), redirect: 'error' })
      if (res.ok) {
        const list = await res.json()
        const page = Array.isArray(list) ? list.find(t => t?.type === 'page' && t.webSocketDebuggerUrl) : null
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl
      } else await res.body?.cancel().catch(() => {})
    } catch {}
    await sleep(300, signal)
  }
  throw new Error('浏览器启动超时')
}

/**
 * 创建转接会话。返回 { getFrame, sendInput, getCookies, dispose }。
 * 调用方负责在登录完成或取消后 dispose。
 */
export async function createRelaySession({
  url,
  viewport = { width: 390, height: 844 },
  signal,
  fetchImpl = globalThis.fetch,
  timeoutMs = 5 * 60_000,
}) {
  const browserPath = findChromiumBrowser()
  if (!browserPath) throw new Error('未找到本机浏览器，无法启动转接')
  const port = await new Promise((resolve, reject) => {
    const srv = createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) })
  })
  const profileDir = await mkdtemp(join(tmpdir(), 'dsh-relay-'))
  const confined = isConfinedRuntime() ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] : []
  const child = spawn(browserPath, [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    ...confined,
    `--window-size=${viewport.width},${viewport.height}`,
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-default-apps',
    '--disable-background-mode',
    '--disable-extensions',
    url,
  ], { stdio: 'ignore' })

  let exited = false
  child.on('error', () => { exited = true })
  child.once('exit', () => { exited = true })

  const lifetime = new AbortController()
  const deadline = AbortSignal.timeout(timeoutMs)
  const sessionSignal = AbortSignal.any([lifetime.signal, deadline, ...(signal ? [signal] : [])])
  let conn = null
  let disposed = false

  const cleanup = () => {
    if (disposed) return
    disposed = true
    conn?.close()
    try { if (!exited) child.kill() } catch {}
    setTimeout(() => rm(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 }).catch(() => {}), 400).unref?.()
  }
  sessionSignal.addEventListener('abort', cleanup, { once: true })

  try {
    const wsUrl = await discoverPageWs(port, fetchImpl, sessionSignal)
    if (exited) throw new Error('浏览器启动后立即退出')
    const ws = new WebSocket(wsUrl)
    await new Promise((resolve, reject) => {
      ws.onopen = resolve
      ws.onerror = () => reject(new Error('CDP WebSocket 连接失败'))
      setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 5000)
    })
    conn = new CdpConnection(ws)
    await conn.send('Page.enable')
    await conn.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: true,
    })
    // 页面可能已由启动参数加载；确认当前 URL
    const nav = await conn.send('Page.getNavigationHistory').catch(() => null)
    const currentUrl = nav?.entries?.[nav.currentIndex]?.url ?? ''
    if (!currentUrl || currentUrl === 'about:blank') {
      await conn.send('Page.navigate', { url })
      await sleep(1500, sessionSignal)
    }

    const getFrame = async () => {
      if (disposed || conn.closed) return null
      try {
        const shot = await conn.send('Page.captureScreenshot', { format: 'jpeg', quality: 55 }, 6000)
        const loc = await conn.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, 3000).catch(() => null)
        return {
          image: `data:image/jpeg;base64,${shot.data}`,
          url: typeof loc?.result?.value === 'string' ? loc.result.value : url,
          width: viewport.width,
          height: viewport.height,
        }
      } catch { return null }
    }

    const sendInput = async (event) => {
      if (disposed || conn.closed) return { ok: false }
      const { type, x, y, text, key, button } = event ?? {}
      try {
        // mobile 视口下用触摸事件，桌面视口用鼠标事件
        const touch = viewport.mobile !== false
        if (type === 'click' || type === 'mousePressed' || type === 'mouseReleased' || type === 'mouseMoved') {
          const px = Math.round(x ?? 0), py = Math.round(y ?? 0)
          if (touch) {
            if (type === 'click') {
              await conn.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: px, y: py, id: 1 }] })
              await conn.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
            } else {
              const t = type === 'mousePressed' ? 'touchStart' : type === 'mouseReleased' ? 'touchEnd' : 'touchMove'
              await conn.send('Input.dispatchTouchEvent', { type: t, touchPoints: t === 'touchEnd' ? [] : [{ x: px, y: py, id: 1 }] })
            }
          } else {
            if (type === 'click') {
              await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1 })
              await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 1 })
            } else {
              await conn.send('Input.dispatchMouseEvent', { type, x: px, y: py, button: button ?? 'left', clickCount: type === 'mouseMoved' ? 0 : 1 })
            }
          }
        } else if (type === 'insertText' && typeof text === 'string') {
          await conn.send('Input.insertText', { text })
        } else if (type === 'key' && typeof key === 'string') {
          await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', key })
          await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key })
        } else if (type === 'scroll') {
          await conn.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: Math.round(x ?? 0), y: Math.round(y ?? 0), deltaX: 0, deltaY: event.deltaY ?? -300 })
        }
        return { ok: true }
      } catch { return { ok: false } }
    }

    const getCookies = async (urls) => {
      if (disposed || conn.closed) return []
      try {
        const result = await conn.send('Network.getCookies', { urls }, 4000)
        return Array.isArray(result.cookies) ? result.cookies : []
      } catch { return [] }
    }

    return { getFrame, sendInput, getCookies, dispose: cleanup, get disposed() { return disposed } }
  } catch (err) {
    cleanup()
    throw err
  }
}