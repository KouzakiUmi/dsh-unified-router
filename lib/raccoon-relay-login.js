// 手机在设置页操作本机浏览器，回调仍由独立后端的官方 loopback 接收器处理。
// 不静态导入 backend.js（它依赖宿主包），也不为内嵌画面另开 HTTP 镜像端口。
import { createRelaySession } from './browser-relay.js'
import { findChromiumBrowser } from './browser-login.js'
import { createRelayManager } from './relay-manager.js'

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const standalone = createRelayManager()
let openRelay = createRelaySession
let findBrowser = findChromiumBrowser

export async function startRaccoonRelayLogin({ product, fetcher, signal, timeoutMs = 10 * 60_000,
  relaySession, startLoopback, relays = standalone } = {}) {
  if (typeof startLoopback !== 'function') throw new Error('转接登录未就绪，请稍后重试。')
  signal?.throwIfAborted()
  const options = { product, timeoutMs, ...(fetcher === undefined ? {} : { fetcher }) }
  if (!findBrowser()) return startLoopback({ ...options, signal })
  const lease = relays.reserve({ provider: product.id, relaySession, signal, timeoutMs })
  let flow, closing
  const closeFlow = () => closing ??= flow?.close().catch(() => {}) ?? Promise.resolve()
  const close = () => { lease.close(); return closeFlow() }
  try {
    flow = await startLoopback({ ...options, signal: lease.signal })
    lease.signal.throwIfAborted()
    lease.signal.addEventListener('abort', closeFlow, { once: true })
    await lease.open(signal => openRelay({ url: flow.loginUrl, signal,
      userAgent: BROWSER_UA, hideAutomation: true, timeoutMs }))
    const result = flow.result.finally(close)
    result.catch(() => {})
    return { loginUrl: '', relaySession: lease.relaySession, result, close }
  } catch (error) {
    await close()
    throw error
  }
}

export const __testing = {
  BROWSER_UA,
  setRelayFactory(fn) { openRelay = fn ?? createRelaySession },
  setBrowserFinder(fn) { findBrowser = fn ?? findChromiumBrowser },
}
