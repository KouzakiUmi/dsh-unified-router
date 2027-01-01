// 通用浏览器打开器与独立临时 Profile CDP Cookie 收割器（零第三方依赖，使用 Node 22+ 原生 WebSocket）。
// 用于网页登录与 OAuth 渠道的多账号隔离登录。
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseLoginUrl } from './login-url.js'

function validateBrowserUrl(url) {
  try {
    return parseLoginUrl(url, { browser: true })
  } catch { return '' }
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
          // 完整版 Chromium（本插件安装）优先：`chrome-headless-shell` 缺少
          // `window.chrome`、plugins 等指纹面，官网人机验证会直接拒。见
          // `isFullChromium` 与 `--headless=new` 的选择。
          '/opt/chromium-full/chrome',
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
const MAX_CDP_JSON_BYTES = 1024 * 1024
const MAX_CDP_MESSAGE_BYTES = 2 * 1024 * 1024
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

function validatedCdpWsUrl(raw, port) {
  if (typeof raw !== 'string' || !raw || raw.length > 4096) return ''
  try {
    const url = new URL(raw)
    if (url.protocol !== 'ws:' || !LOOPBACK_HOSTS.has(url.hostname) || url.port !== String(port)) return ''
    if (url.username || url.password || url.search || url.hash) return ''
    return url.href
  } catch { return '' }
}

async function readCdpJson(response) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('CDP HTTP 响应缺少数据流')
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_CDP_JSON_BYTES) throw new Error('CDP HTTP 响应过大')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  try { return JSON.parse(Buffer.concat(chunks, total).toString('utf8')) }
  catch { throw new Error('CDP HTTP 响应不是有效 JSON') }
}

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
  if (url.protocol !== 'ws:' || !url.port || url.username || url.password || url.search || url.hash) return null
  if (!LOOPBACK_HOSTS.has(url.hostname)) return null
  const hasPath = Boolean(url.pathname && url.pathname !== '/')
  return { wsUrl: hasPath ? validatedCdpWsUrl(url.href, Number(url.port)) : '', host: url.hostname, port: Number(url.port) }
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

async function getCdpPageWsUrl(port, fetchImpl = globalThis.fetch, host = '127.0.0.1') {
  try {
    const listRes = await fetchImpl(`http://${host}:${port}/json/list`, { signal: AbortSignal.timeout(1500), redirect: 'error' })
    if (listRes.ok) {
      const list = await readCdpJson(listRes)
      const page = Array.isArray(list) ? list.find(t => t?.type === 'page' && t.webSocketDebuggerUrl) : null
      return validatedCdpWsUrl(page?.webSocketDebuggerUrl, port)
    }
    await listRes.body?.cancel().catch(() => {})
  } catch {}
  return ''
}

async function getCdpBrowserWsUrl(port, fetchImpl = globalThis.fetch, host = '127.0.0.1') {
  try {
    const verRes = await fetchImpl(`http://${host}:${port}/json/version`, { signal: AbortSignal.timeout(1500), redirect: 'error' })
    if (verRes.ok) {
      const ver = await readCdpJson(verRes)
      return validatedCdpWsUrl(ver?.webSocketDebuggerUrl, port)
    }
    await verRes.body?.cancel().catch(() => {})
  } catch {}
  return ''
}

function cdpCookieCall(wsUrl, urls, browserLevel, timeoutMs = 4000, WebSocketImpl = globalThis.WebSocket) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocketImpl !== 'function') return reject(new Error('当前运行时缺少 WebSocket'))
    let ws
    try { ws = new WebSocketImpl(wsUrl) } catch (err) { return reject(err) }
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
      try { ws.close() } catch {}
      fn(value)
    }
    const send = (id, method, params = {}, sessionId = '') => {
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    }
    const timer = setTimeout(() => finish(reject, new Error('CDP 请求超时')), timeoutMs)
    ws.onopen = () => {
      try {
        if (browserLevel) send(1, 'Target.getTargets')
        else send(1, 'Network.getCookies', { urls })
      } catch (error) { finish(reject, error) }
    }
    ws.onerror = () => finish(reject, new Error('CDP 连接失败'))
    ws.onclose = () => finish(reject, new Error('CDP 连接已关闭'))
    ws.onmessage = event => {
      if (typeof event.data === 'string' && event.data.length > MAX_CDP_MESSAGE_BYTES) {
        finish(reject, new Error('CDP 响应过大'))
        return
      }
      let msg
      try { msg = JSON.parse(String(event.data)) } catch { return }
      if (msg.error) {
        finish(reject, new Error(msg.error.message || 'CDP 错误'))
        return
      }
      if (msg.id === 1) {
        if (!browserLevel) {
          finish(resolve, Array.isArray(msg.result?.cookies) ? msg.result.cookies : [])
          return
        }
        const target = Array.isArray(msg.result?.targetInfos)
          ? msg.result.targetInfos.find(item => item?.type === 'page' && typeof item.targetId === 'string')
          : undefined
        if (!target) { finish(resolve, []); return }
        try { send(2, 'Target.attachToTarget', { targetId: target.targetId, flatten: true }) }
        catch (error) { finish(reject, error) }
      } else if (msg.id === 2) {
        const sessionId = msg.result?.sessionId
        if (typeof sessionId !== 'string' || !sessionId) { finish(resolve, []); return }
        try { send(3, 'Network.getCookies', { urls }, sessionId) }
        catch (error) { finish(reject, error) }
      } else if (msg.id === 3) {
        finish(resolve, Array.isArray(msg.result?.cookies) ? msg.result.cookies : [])
      }
    }
  })
}

async function readBrowserCookies(port, cookieUrls, fetchImpl = globalThis.fetch, knownWsUrl = '', host = '127.0.0.1') {
  // 只按调用方明确给出的 URL 作用域收割；空作用域宁可返回空，也不退化为全量 Cookie。
  if (!Array.isArray(cookieUrls) || !cookieUrls.length || cookieUrls.length > 32) return []
  let urls
  try {
    urls = [...new Set(cookieUrls.map(value => {
      if (typeof value !== 'string' || !value || value.length > 4096) throw new Error('invalid cookie url')
      const url = new URL(value)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('invalid cookie url')
      return url.href
    }))]
  } catch { return [] }
  // 优先发现 page WS；远程只给 browser WS 时必须在同一条连接上 attach 后读取。
  const known = validatedCdpWsUrl(knownWsUrl, port)
  const knownIsPage = !!known && known.includes('/devtools/page/')
  const pageWs = knownIsPage ? known : (!known ? await getCdpPageWsUrl(port, fetchImpl, host) : '')
  if (pageWs) {
    try { return await cdpCookieCall(pageWs, urls, false) } catch { return [] }
  }
  const browserWs = known && !knownIsPage ? known : await getCdpBrowserWsUrl(port, fetchImpl, host)
  if (!browserWs) return []
  try { return await cdpCookieCall(browserWs, urls, true) } catch { return [] }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已取消'))
    const onAbort = () => { clearTimeout(timer); reject(new Error('已取消')) }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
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
      const remote = remoteCdpTarget()
      const cookies = await readBrowserCookies(port, cookieUrls, fetchImpl, remote?.wsUrl, remote?.host || '127.0.0.1')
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
        const res = await fetch(`http://${host}:${port}/json/list`, { signal: AbortSignal.any([browserSignal, AbortSignal.timeout(1000)]), redirect: 'error' })
        if (!res.ok) { await res.body?.cancel().catch(() => {}); return null }
        targets = await readCdpJson(res)
      } catch { return null }
      let page = Array.isArray(targets) && targets.find(t => t?.type === 'page' && t.url === 'about:blank')
      if (!page) {
        // 复用 / 远程浏览器里通常没有 about:blank 页：新建一个（Chrome 要求 PUT）。
        try {
          const created = await fetch(`http://${host}:${port}/json/new?about:blank`, {
            method: 'PUT',
            signal: AbortSignal.any([browserSignal, AbortSignal.timeout(1500)]),
            redirect: 'error',
          })
          if (created.ok) page = await readCdpJson(created)
          else await created.body?.cancel().catch(() => {})
        } catch {}
      }
      const ws = validatedCdpWsUrl(page?.webSocketDebuggerUrl, port)
      if (!ws) return null
      return captureRedirect(ws, safe, callbackOrigin, matchRedirect, browserSignal)
    },
  })
}

export function captureRedirect(wsUrl, url, callbackOrigin, matchRedirect, signal, WebSocketImpl = globalThis.WebSocket) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const ws = new WebSocketImpl(wsUrl)
    let settled = false
    const failure = () => finish(reject, new Error('浏览器授权连接已关闭'))
    function finish(settle, value) {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
      try { ws.close() } catch {}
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
  const deadline = new AbortController()
  const deadlineTimer = setTimeout(() => {
    deadline.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))
  }, Math.max(1, Number(timeoutMs) || 5 * 60_000))
  const browserSignal = AbortSignal.any([lifetime.signal, deadline.signal, ...(signal ? [signal] : [])])

  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    clearTimeout(deadlineTimer)
    try { if (child && !exited) child.kill() } catch {}
    const dir = profileDir
    profileDir = ''
    if (dir) setTimeout(() => removeProfileDir(dir), 400).unref?.()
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
    if (exited && !spawnError || deadline.signal.aborted) return null
    throw error
  } finally {
    cleanup()
  }
}
