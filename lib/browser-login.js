// 通用浏览器打开器与独立临时 Profile CDP Cookie 收割器（零第三方依赖，使用 Node 22+ 原生 WebSocket）。
// 用于网页登录与 OAuth 渠道的多账号隔离登录。
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function validateBrowserUrl(url) {
  if (typeof url !== 'string' || !url || url.length > 4096 || /["\r\n]/.test(url)) return ''
  try {
    const parsed = new URL(url)
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) return ''
    return parsed.href
  } catch {
    return ''
  }
}

export function findChromiumBrowser(platform = process.platform, env = process.env) {
  const explicit = env.UNIFIED_ROUTER_BROWSER || env.CHROME_PATH || env.EDGE_PATH
  if (explicit && existsSync(explicit)) return explicit
  const home = env.HOME || env.USERPROFILE || ''
  const candidates = platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
        join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      ]
    : platform === 'win32'
      ? [
          join(env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(env['PROGRAMFILES(X86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          join(env['PROGRAMFILES(X86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/snap/bin/chromium',
          '/usr/bin/microsoft-edge',
          '/usr/bin/brave-browser',
          ...(String(env.PATH || '').split(':').filter(Boolean).flatMap(dir => [
            join(dir, 'google-chrome'),
            join(dir, 'google-chrome-stable'),
            join(dir, 'chromium'),
            join(dir, 'chromium-browser'),
            join(dir, 'microsoft-edge'),
          ])),
        ]
  return candidates.find(candidate => candidate && existsSync(candidate)) || ''
}

// 受限运行时（proot / 容器）里 Chromium 的沙箱初始化会失败并立即退出：
// proot 没有 user namespace，容器里 /dev/shm 常常只有 64MB。这里只做**启动参数**适配，
// 不改变任何登录语义。
export function isConfinedRuntime(env = process.env) {
  if (env.PROOT_TMPDIR || env.PROOT_NO_SECCOMP) return true
  // `container` 是通用词，只在明确值上判定 —— 否则任何注入该变量的宿主
  // （部分 CI、包装脚本）都会让装着用户凭据的浏览器跑在无沙箱下。
  const container = typeof env.container === 'string' ? env.container.trim().toLowerCase() : ''
  if (CONTAINER_MARKERS.has(container.split(/[,\s]+/)[0])) return true
  try {
    if (existsSync('/.dockerenv') || existsSync('/run/.containerenv')) return true
  } catch {}
  return false
}

const CONTAINER_MARKERS = new Set(['docker', 'podman', 'lxc', 'libpod', 'systemd-nspawn', 'kubepods', 'containerd', 'cri-o', 'garden'])

export const BROWSER_CDP_ENV = 'UNIFIED_ROUTER_CDP_URL'

/**
 * 本进程能否自动拉起/连接一个浏览器做自动收割。
 *
 * 手机 proot 等无图形桌面环境：没有 DISPLAY/WAYLAND、没有本机 Chrome、也没配
 * `UNIFIED_ROUTER_CDP_URL`，此时 spawn 浏览器必然失败。调用方应回落到「客户端可点击
 * 登录链接 + 手动粘贴凭据/Cookie」，而不是直接报错（dsh-go 原生能用 `<a>` 拉起系统浏览器）。
 */
export function hasAutomaticBrowser(env = process.env, platform = process.platform) {
  if (remoteCdpTarget(env)) return true
  if (platform === 'win32' || platform === 'darwin') return true
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return false
  return Boolean(findChromiumBrowser(platform, env))
}


/**
 * 解析「连接已运行浏览器」的配置：`ws://127.0.0.1:<port>/…`。
 * 只接受回环地址 —— 远程调试端口会把 Cookie 暴露给同网段，不允许指向远端主机。
  *
  * ⚠️ 不带路径（`ws://127.0.0.1:<port>`）时 `wsUrl` 返回空串：Chrome 的 DevTools
  * WebSocket 只认 `/devtools/browser/<id>`，根路径不会升级成功。此时由调用方回退到
  * `getCdpWsUrl(port)` 走 `/json/version` 自动发现，而不是把空地址硬塞给 WebSocket。
 */
export function remoteCdpTarget(env = process.env) {
  const raw = typeof env[BROWSER_CDP_ENV] === 'string' ? env[BROWSER_CDP_ENV].trim() : ''
  if (!raw) return null
  let url
  try { url = new URL(raw) } catch { return null }
  if (url.protocol !== 'ws:' || !url.port) return null
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null
  const hasPath = Boolean(url.pathname && url.pathname !== '/')
  return { wsUrl: hasPath ? url.href : '', host: url.hostname, port: Number(url.port) }
}

export function openSystemBrowser(url) {
  const safe = validateBrowserUrl(url)
  if (!safe) return false
  try {
    if (process.platform === 'win32') {
      // 直接交给 Windows Shell，避免 cmd 改写 OAuth URL 的百分号与查询串。
      const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', safe], {
        detached: true,
        stdio: 'ignore',
      })
      child.on('error', () => {})
      child.unref()
      return true
    }
    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open'
    const child = spawn(cmd, [safe], { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

function removeProfileDir(profileDir) {
  if (!profileDir) return
  void rm(profileDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 }).catch(() => {})
}

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function getCdpWsUrl(port, fetchImpl = globalThis.fetch) {
  try {
    const verRes = await fetchImpl(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })
    if (verRes.ok) {
      const ver = await verRes.json()
      if (typeof ver?.webSocketDebuggerUrl === 'string' && ver.webSocketDebuggerUrl) {
        return ver.webSocketDebuggerUrl
      }
    }
  } catch {}
  try {
    const listRes = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })
    if (listRes.ok) {
      const list = await listRes.json()
      const page = Array.isArray(list) ? list.find(t => t?.type === 'page' && t.webSocketDebuggerUrl) : null
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl
    }
  } catch {}
  return ''
}

function cdpCall(wsUrl, method, params = {}, timeoutMs = 4000, WebSocketImpl = globalThis.WebSocket) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocketImpl !== 'function') return reject(new Error('当前运行时缺少 WebSocket'))
    let ws
    try { ws = new WebSocketImpl(wsUrl) } catch (err) { return reject(err) }
    let settled = false
    const finish = (fn, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { ws.close() } catch {}
      fn(val)
    }
    const timer = setTimeout(() => finish(reject, new Error('CDP 请求超时')), timeoutMs)
    ws.onopen = () => {
      try { ws.send(JSON.stringify({ id: 1, method, params })) } catch (err) { finish(reject, err) }
    }
    ws.onerror = () => finish(reject, new Error('CDP 连接失败'))
    ws.onmessage = event => {
      let msg
      try { msg = JSON.parse(String(event.data)) } catch { return }
      if (msg.id !== 1) return
      if (msg.error) finish(reject, new Error(msg.error.message || 'CDP 错误'))
      else finish(resolve, msg.result)
    }
  })
}

async function readBrowserCookies(port, cookieUrls, fetchImpl = globalThis.fetch, knownWsUrl = '') {
  // 远程 CDP 已知 ws 地址时直接连，省掉一次 HTTP 探测（对端可能禁用了 /json 目录）。
  const wsUrl = knownWsUrl || await getCdpWsUrl(port, fetchImpl)
  if (!wsUrl) return []
  try {
    const res = await cdpCall(wsUrl, 'Storage.getCookies', {})
    if (Array.isArray(res?.cookies)) return res.cookies
  } catch {}
  try {
    const res = await cdpCall(wsUrl, 'Network.getCookies', cookieUrls?.length ? { urls: cookieUrls } : {})
    if (Array.isArray(res?.cookies)) return res.cookies
  } catch {}
  return []
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已取消'))
    const onAbort = () => { clearTimeout(timer); reject(new Error('已取消')) }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 启动独立临时 Profile 的本机 Chrome/Edge 打开官方登录页，轮询 CDP Cookie 直到 matchCookies 返回非空结果。
 */
export async function launchIsolatedBrowserCookieLogin({
  url,
  cookieUrls = [],
  matchCookies,
  onUrl,
  onUnavailable,
  signal,
  fetchImpl = globalThis.fetch,
  timeoutMs = 5 * 60_000,
  pollIntervalMs = 1500,
}) {
  return launchIsolatedBrowser({ url, onUrl, onUnavailable, signal, timeoutMs, pollIntervalMs, startupUrl: url,
    async inspect(port) {
      const cookies = await readBrowserCookies(port, cookieUrls, fetchImpl, remoteCdpTarget()?.wsUrl)
      return cookies.length ? matchCookies(cookies) : null
    },
  })
}

export function launchIsolatedBrowserRedirectLogin({ url, callbackOrigin, matchRedirect, signal, timeoutMs }) {
  return launchIsolatedBrowser({ url, signal, timeoutMs, startupUrl: 'about:blank', pollIntervalMs: 250,
    async inspect(port, safe, browserSignal) {
      // 与 remoteCdpTarget 放行的主机保持一致（`localhost` / `[::1]` 也要能探测）。
      const host = remoteCdpTarget()?.host || '127.0.0.1'
      let targets
      try {
        const res = await fetch(`http://${host}:${port}/json/list`, { signal: AbortSignal.any([browserSignal, AbortSignal.timeout(1000)]) })
        if (!res.ok) return null
        targets = await res.json()
      } catch { return null }
      let page = Array.isArray(targets) && targets.find(t => t?.type === 'page' && t.url === 'about:blank')
      if (!page) {
        // 复用 / 远程浏览器里通常没有 about:blank 页：新建一个（Chrome 要求 PUT）。
        try {
          const created = await fetch(`http://${host}:${port}/json/new?about:blank`, {
            method: 'PUT',
            signal: AbortSignal.any([browserSignal, AbortSignal.timeout(1500)]),
          })
          if (created.ok) page = await created.json()
        } catch {}
      }
      const ws = page?.webSocketDebuggerUrl && new URL(page.webSocketDebuggerUrl)
      if (!ws || ws.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(ws.hostname) || ws.port !== String(port)) return null
      return captureRedirect(ws, safe, callbackOrigin, matchRedirect, browserSignal)
    },
  })
}

export function captureRedirect(wsUrl, url, callbackOrigin, matchRedirect, signal, WebSocketImpl = globalThis.WebSocket) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const ws = new WebSocketImpl(wsUrl)
    const failure = () => finish(reject, new Error('浏览器授权连接已关闭'))
    function finish(settle, value) {
      signal.removeEventListener('abort', abort)
      ws.onclose = ws.onerror = null
      ws.close()
      settle(value)
    }
    const abort = () => finish(reject, signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    let seq = 0
    let matched
    let stopId
    const send = (method, params) => {
      ws.send(JSON.stringify({ id: ++seq, method, params }))
      return seq
    }
    ws.onerror = ws.onclose = failure
    ws.onopen = () => send('Fetch.enable', { patterns: [{ urlPattern: `${callbackOrigin}/*`, resourceType: 'Document' }] })
    ws.onmessage = event => {
      try {
        const data = JSON.parse(String(event.data))
        if (data.id === 1) {
          if (data.error) return failure()
          send('Page.navigate', { url })
        } else if (stopId !== undefined && data.id === stopId) {
          if (data.error) return failure()
          finish(resolve, matched)
        } else if (data.id === 2 && stopId === undefined && (data.error || data.result?.errorText)) {
          failure()
        } else if (data.method === 'Fetch.requestPaused') {
          const { requestId, request } = data.params
          const match = stopId === undefined && matchRedirect(request.url)
          if (match) {
            matched = match
            stopId = send('Fetch.failRequest', { requestId, errorReason: 'Aborted' })
          } else send('Fetch.continueRequest', { requestId })
        }
      } catch { failure() }
    }
  })
}

async function launchIsolatedBrowser({ url, startupUrl, onUrl, onUnavailable, signal, timeoutMs = 5 * 60_000, pollIntervalMs, inspect }) {
  const safe = validateBrowserUrl(url)
  if (!safe) throw new Error('登录地址无效')
  const unavailable = reason => {
    onUnavailable?.(safe, reason)
    throw new Error(reason)
  }
  // 远程 CDP：连接一个已在别处运行的浏览器（`ssh -L <port>:127.0.0.1:<port>` + 无图形桌面 / proot）。
  // 不启动本地进程、不建临时 Profile，也不接管对端浏览器的生命周期。
  const remote = remoteCdpTarget()
  if (!remote && process.platform !== 'win32' && process.platform !== 'darwin' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return unavailable(`当前宿主无图形桌面，无法自动拉起浏览器：请设置 ${BROWSER_CDP_ENV}=ws://127.0.0.1:<port> 连接已运行的 Chrome，或改用「导入本机登录」/ 粘贴凭据与 Cookie`)
  }
  const browserPath = remote ? '' : findChromiumBrowser()
  if (!remote && !browserPath) {
    return unavailable(`未找到本机 Chrome 或 Edge 浏览器：请设置 ${BROWSER_CDP_ENV}=ws://127.0.0.1:<port> 连接已运行的浏览器，或改用「导入本机登录」/ 粘贴凭据与 Cookie`)
  }
  const port = remote ? remote.port : await getFreeLoopbackPort()
  let profileDir = ''
  let child = null
  let exited = false
  let spawnError = null
  let cleaned = false
  const lifetime = new AbortController()
  const deadline = AbortSignal.timeout(timeoutMs)
  const browserSignal = AbortSignal.any([lifetime.signal, deadline, ...(signal ? [signal] : [])])

  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    try { if (child && !exited) child.kill() } catch {}
    const dir = profileDir
    profileDir = ''
    setTimeout(() => removeProfileDir(dir), 400).unref?.()
  }
  try {
    browserSignal.throwIfAborted()
    onUrl?.(safe)
    if (remote) {
      // 远程模式：只轮询对端 CDP。对端浏览器由用户/隧道管理，插件不得 kill 它。
      while (!browserSignal.aborted) {
        await sleep(pollIntervalMs, browserSignal)
        const matched = await inspect(port, safe, browserSignal)
        if (matched) return matched
      }
      return null
    }
    profileDir = await mkdtemp(join(tmpdir(), 'dsh-browser-login-'))
    browserSignal.throwIfAborted()
    // proot / 容器里没有 user namespace，Chromium 沙箱起不来会立即退出（表现为「闪退」）；
    // /dev/shm 常常只有 64MB，改用 /tmp 兜底。
    const confinedArgs = isConfinedRuntime()
      ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
      : []
    child = spawn(browserPath, [
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      ...confinedArgs,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-default-apps',
      '--disable-background-mode',
      '--new-window',
      startupUrl === url ? safe : startupUrl,
    ], { stdio: 'ignore' })
    child.on('error', err => {
      spawnError = err
      exited = true
    })
    child.once('exit', () => { exited = true; lifetime.abort() })

    while (!browserSignal.aborted) {
      if (spawnError) throw new Error('启动浏览器失败，请改用「导入本机登录」或「粘贴凭据」')
      if (exited) return null
      await sleep(pollIntervalMs, browserSignal)
      if (spawnError) throw new Error('启动浏览器失败，请改用「导入本机登录」或「粘贴凭据」')
      if (exited) return null
      const matched = await inspect(port, safe, browserSignal)
      if (matched) return matched
    }
    return null
  } catch (error) {
    signal?.throwIfAborted()
    if (exited && !spawnError || deadline.aborted) return null
    throw error
  } finally {
    cleanup()
  }
}
