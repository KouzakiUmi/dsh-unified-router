// 本地浏览器转接：proot 内无头 Chrome ↔ DSH GUI，全程 127.0.0.1 回环。
// 插件只转发画面与用户输入，不自动解题、不记录键入内容、不伪造轨迹。
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findChromiumBrowser, isConfinedRuntime } from './browser-login.js'

const MAX_WS_BYTES = 4 * 1024 * 1024

// 转接会话共用的常规 Chrome UA：本机只有 chrome-headless-shell 时自报
// HeadlessChrome 会被官网风控直接拒。只改写客户端标识，不添加授权或设备证明字段。
export const RELAY_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/**
 * 是否为完整版 Chrome / Chromium（而非 `chrome-headless-shell` / `headless_shell`）。
 * 完整版需要显式 `--headless=new`，且提供了 shell 缺失的指纹面
 * （`window.chrome`、plugins、真实 UA 结构），官网人机验证依赖这些。
 */
export function isFullChromium(browserPath) {
  const base = String(browserPath || '').split('/').pop()?.toLowerCase() ?? ''
  if (!base) return false
  return !/headless/.test(base)
}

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
      const res = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.any([signal, AbortSignal.timeout(1200)]), redirect: 'error' })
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
  // 可选的响应观察口：只把「响应已完成」的 URL/requestId 与取回正文的能力交给
  // 调用方（QuWork 登录收割 client/login 回执）。不启用时零开销、行为不变。
  observeResponses,
  // 本机只有 chrome-headless-shell 时，UA 会带 `HeadlessChrome`，官方站点
  // 的风控会直接拒绝。这里只改写客户端标识，不添加任何授权或设备证明字段。
  userAgent,
  // 无头环境特有的自动化标记（`navigator.webdriver`）。真实浏览器里它是
  // undefined；去掉它属于「删除官方客户端不发送的内容」，与改写 UA 同一口径。
  hideAutomation = false,
  // 追加浏览器启动参数与子进程环境（如本机 GPU 渲染：ANGLE→Vulkan→turnip）。
  // 只在调用方显式声明时生效；缺省行为逐字不变。
  extraArgs = [],
  extraEnv = {},
  // 持久化浏览器配置目录：给了就**不删**，登录态（Cookie / localStorage）跨会话
  // 保留 —— 官网要求本人登录一次的流程，第二次进画面不必再登（领取转接用）。
  // 缺省仍用一次性临时目录并清理，行为与既有一致。
  profileDir: persistentProfileDir,
}) {
  const browserPath = findChromiumBrowser()
  signal?.throwIfAborted()
  if (!browserPath) throw new Error('未找到本机浏览器，无法启动转接')
  const port = await new Promise((resolve, reject) => {
    const srv = createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) })
  })
  const reuseProfile = typeof persistentProfileDir === 'string' && persistentProfileDir.length > 0
  const profileDir = reuseProfile ? persistentProfileDir : await mkdtemp(join(tmpdir(), 'dsh-relay-'))
  if (reuseProfile) await mkdir(profileDir, { recursive: true, mode: 0o700 })
  // 完整版 Chrome 要显式 `--headless=new` 才会无头运行；`chrome-headless-shell`
  // 本身无头，再传会被拒。判断按文件名（`chrome` / `chromium`）而不是路径前缀。
  const fullChromium = isFullChromium(browserPath)
  const headlessFlag = fullChromium ? ['--headless=new'] : []
  // 完整版 Chrome 在这里**必须**关沙箱：本机 proot 没有可用的 unprivileged user
  // namespace，不放 `--no-sandbox` 会 FATAL 退出（实测 zygote_host「No usable sandbox」）。
  // ⚠️ 取舍与边界：`isConfinedRuntime()` 在本机会返回 false（没有 PROOT_TMPDIR /
  // container 标记），所以对完整版是**无条件**关沙箱。此时插件自身的边界只有两条——
  // ① 会话全程 127.0.0.1 回环转发，不对外监听；② 目标 URL 必须 https（`relay.start`
  // 只校验协议，**没有域名白名单**），页面由用户本人在画面里操作。换到有用户命名
  // 空间的桌面环境时，`chrome-headless-shell` 仍按 `isConfinedRuntime()` 判断、保留沙箱。
  const confined = isConfinedRuntime() || fullChromium
    ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] : []
  const child = spawn(browserPath, [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    ...headlessFlag,
    ...confined,
    ...(Array.isArray(extraArgs) ? extraArgs.filter(arg => typeof arg === 'string' && arg) : []),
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
  ], { stdio: 'ignore', env: { ...process.env, ...extraEnv } })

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
    // 持久化配置目录保留：里面是官网自己的登录态，删了下次又得重新登录。
    if (!reuseProfile) setTimeout(() => rm(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 }).catch(() => {}), 400).unref?.()
  }
  sessionSignal.addEventListener('abort', cleanup, { once: true })

  try {
    sessionSignal.throwIfAborted()
    const wsUrl = await discoverPageWs(port, fetchImpl, sessionSignal)
    sessionSignal.throwIfAborted()
    if (exited) throw new Error('浏览器启动后立即退出')
    const ws = new WebSocket(wsUrl)
    await new Promise((resolve, reject) => {
      const stop = () => finish(new Error('浏览器连接已结束'))
      const timer = setTimeout(() => finish(new Error('CDP WebSocket 连接超时')), 5000)
      function finish(error) {
        clearTimeout(timer)
        sessionSignal.removeEventListener('abort', stop)
        if (!error) return resolve()
        ws.onopen = ws.onerror = null
        try { ws.close() } catch {}
        reject(error)
      }
      sessionSignal.addEventListener('abort', stop, { once: true })
      ws.onopen = () => finish()
      ws.onerror = () => finish(new Error('CDP WebSocket 连接失败'))
    })
    conn = new CdpConnection(ws)
    if (sessionSignal.aborted) { conn.close(); sessionSignal.throwIfAborted() }
    await conn.send('Page.enable')
    let needsReload = false
    if (typeof userAgent === 'string' && userAgent) {
      // 同时覆盖网络头与 navigator.userAgent，两处不一致反而更容易被识别。
      // `platform` 一并给：只改 UA 不改 platform 时，`navigator.platform` 与
      // Client Hints 仍报真实系统，官网风控按这组不一致直接拒。
      const platform = /Windows/i.test(userAgent) ? 'Win32' : /Mac OS X/i.test(userAgent) ? 'MacIntel' : ''
      await conn.send('Network.setUserAgentOverride', { userAgent }).catch(() => {})
      await conn.send('Emulation.setUserAgentOverride', { userAgent, ...(platform ? { platform } : {}) }).catch(() => {})
      needsReload = true
    }
    if (hideAutomation) {
      // 必须在导航前注入，已有的页面要重载一次才生效。
      await conn.send('Page.addScriptToEvaluateOnNewDocument', {
        source: "Object.defineProperty(Navigator.prototype,'webdriver',{get:()=>undefined,configurable:true});",
      }).catch(() => {})
      needsReload = true
    }
    // 观察口先于重载与导航开启，避免错过页面加载后立即发出的登录请求。
    const watching = typeof observeResponses === 'function'
    if (watching) {
      await conn.send('Network.enable')
      ws.addEventListener('message', event => {
        if (disposed || typeof event.data !== 'string' || event.data.length > MAX_WS_BYTES) return
        let msg
        try { msg = JSON.parse(event.data) } catch { return }
        if (msg.method !== 'Network.responseReceived') return
        const response = msg.params?.response
        const requestId = msg.params?.requestId
        if (typeof requestId !== 'string' || typeof response?.url !== 'string') return
        try {
          observeResponses({
            url: response.url,
            status: response.status,
            async body() {
              if (disposed || conn.closed) return ''
              try {
                const result = await conn.send('Network.getResponseBody', { requestId }, 4000)
                if (typeof result?.body !== 'string') return ''
                return result.base64Encoded ? Buffer.from(result.body, 'base64').toString('utf8') : result.body
              } catch { return '' }
            },
          })
        } catch { /* 观察方异常不影响画面转发 */ }
      })
    }
    if (needsReload) {
      await conn.send('Page.reload', { ignoreCache: false }).catch(() => {})
      await sleep(1200, sessionSignal)
    }
    await conn.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile !== false,
    })
    // 页面可能已由启动参数加载；确认当前 URL
    const nav = await conn.send('Page.getNavigationHistory').catch(() => null)
    const currentUrl = nav?.entries?.[nav.currentIndex]?.url ?? ''
    if (!currentUrl || currentUrl === 'about:blank') {
      await conn.send('Page.navigate', { url })
      await sleep(1500, sessionSignal)
    }

    // 渲染进程单独崩溃（如手机 OOM）时浏览器主进程仍在、CDP 连接也不断，
    // 但截图请求会持续失败。连续失败达到阈值即判定页面已死，避免继续展示旧帧。
    const PAGE_DEAD_AFTER = 5
    let frameFailures = 0
    const getFrame = async () => {
      if (disposed || conn.closed) return null
      try {
        const shot = await conn.send('Page.captureScreenshot', { format: 'jpeg', quality: 55 }, 6000)
        if (typeof shot?.data !== 'string' || !shot.data) throw new Error('空帧')
        frameFailures = 0
        const loc = await conn.send('Runtime.evaluate', { expression: 'location.origin', returnByValue: true }, 3000).catch(() => null)
        return {
          image: `data:image/jpeg;base64,${shot.data}`,
          url: typeof loc?.result?.value === 'string' ? loc.result.value : '',
          width: viewport.width,
          height: viewport.height,
        }
      } catch { frameFailures++; return null }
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

    return {
      getFrame, sendInput, getCookies, dispose: cleanup,
      // 浏览器崩溃 / 系统回收 / 渲染进程连续不可截图与正常 dispose 都是终态；
      // 调用方不得继续展示旧帧或轮询。
      get closed() { return disposed || exited || conn?.closed === true || frameFailures >= PAGE_DEAD_AFTER },
      // 只读求值：用于核验会话状态（如登录页是否已完成）。不写入页面、不绕过交互。
      async evaluate(expression) {
        if (disposed || conn.closed) return null
        try {
          const result = await conn.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, 4000)
          return result?.result?.value ?? null
        } catch { return null }
      },
      get disposed() { return disposed },
    }
  } catch (err) {
    cleanup()
    throw err
  }
}
