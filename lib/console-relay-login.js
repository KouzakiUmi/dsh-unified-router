// 跨域控制台 SSO 的本机转接登录：官方页面在无头 Chromium 中渲染，
// 设置页 / 系统浏览器只收到回环画面。二维码令牌和完整跳转 URL 不进入 RPC。
import { startRelayPage } from './relay-page.js'
import { RELAY_USER_AGENT } from './browser-relay.js'

const DEFAULT_VIEWPORT = Object.freeze({ width: 1024, height: 800, mobile: false })

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error('已取消'))
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error('已取消')) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 返回 `{url,result,dispose}`：result 只在共享 matchCookies 验证并延迟复验后
 * 给出 Cookie；超时返回 null，取消 reject。二维码内容由官方页面自行刷新和轮询。
 */
export async function startConsoleRelayLogin({
  url, cookieUrls, matchCookies, signal, timeoutMs = 10 * 60_000, pollIntervalMs = 750,
  probeIntervalMs = 3000,
  onUrl, fetchImpl = globalThis.fetch, title = '官方登录', relays, relayFactory,
}) {
  const target = new URL(url)
  if (target.protocol !== 'https:') throw new Error('登录地址无效')
  const controller = new AbortController()
  const callerSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  let relay = null, lease = null, disposed = false, timedOut = false
  const deadline = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  deadline.unref?.()
  const useManager = Boolean(relays && typeof relays.reserve === 'function' && !relayFactory)
  const launchRelay = relayFactory ?? startRelayPage
  let sessionSignal = callerSignal
  const onSessionAbort = () => { try { lease ? lease.close() : relay?.dispose() } catch {} }
  const dispose = () => {
    if (disposed) return
    disposed = true
    clearTimeout(deadline)
    sessionSignal.removeEventListener('abort', onSessionAbort)
    controller.abort()
    onSessionAbort()
  }
  try {
    if (useManager) {
      lease = relays.reserve({ provider: 'console', signal: callerSignal, timeoutMs })
      sessionSignal = lease.signal
      relay = await lease.open(openSignal => launchRelay({
        url: target.href, signal: openSignal, fetchImpl, timeoutMs,
        viewport: { ...DEFAULT_VIEWPORT },
        userAgent: RELAY_USER_AGENT, hideAutomation: true, title,
      }))
    } else {
      relay = await launchRelay({
        url: target.href, signal: sessionSignal, fetchImpl, timeoutMs,
        // 官方二维码栏在窄屏会隐藏；默认完整适配，用户可自主放大并拖动画面。
        viewport: { ...DEFAULT_VIEWPORT },
        userAgent: RELAY_USER_AGENT, hideAutomation: true, title,
      })
    }
    sessionSignal.throwIfAborted()
    sessionSignal.addEventListener('abort', onSessionAbort, { once: true })
    onUrl?.(relay.url)
  } catch (error) { dispose(); throw error }

  // 存活探测会触发一次截图，按时间间隔进行，不随 Cookie 轮询加倍。
  let lastProbe = Date.now()
  const result = (async () => {
    while (true) {
      try {
        sessionSignal.throwIfAborted()
        if (relay.session.closed === true) throw new Error('转接连接中断')
        const urls = Array.isArray(cookieUrls) && cookieUrls.length ? cookieUrls : [target.origin]
        const cookies = await relay.session.getCookies(urls)
        sessionSignal.throwIfAborted()
        if (relay.session.closed === true) throw new Error('转接连接中断')
        const matched = await matchCookies(cookies)
        if (matched) return matched
        // 用户切去支付宝时转接页可能不再拉帧，这里定期探测页面存活，
        // 渲染进程崩溃时也能及时失败，不必等 10 分钟超时。
        if (Date.now() - lastProbe >= probeIntervalMs) {
          lastProbe = Date.now()
          await relay.session.getFrame?.()
          if (relay.session.closed === true) throw new Error('转接连接中断')
        }
        await sleep(pollIntervalMs, sessionSignal)
      } catch (error) {
        if (timedOut) return null
        throw error
      }
    }
  })()
  result.catch(() => {})
  return { url: relay.url, result, dispose }
}
