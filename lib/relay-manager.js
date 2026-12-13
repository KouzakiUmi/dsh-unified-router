// 全局浏览器转接会话：proot 无头 Chrome ↔ DSH GUI，127.0.0.1 回环。
// 任何渠道（TeleAgent 登录、小浣熊领取）共用同一个会话管理器。
import { createRelaySession } from './browser-relay.js'

let active = null
let activeUrl = ''
let activeController = null

export async function startRelay({ url, signal, fetchImpl = globalThis.fetch, timeoutMs, observeResponses }) {
  if (active && !active.disposed) throw new Error('已有转接正在进行，请先取消')
  const controller = new AbortController()
  activeController = controller
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  active = await createRelaySession({ url, signal: combined, fetchImpl, timeoutMs, observeResponses })
  activeUrl = url
  return { url }
}

export function relayFrame() {
  return active && !active.disposed ? active.getFrame() : Promise.resolve(null)
}

export function relayInput(event) {
  return active && !active.disposed ? active.sendInput(event) : Promise.resolve({ ok: false })
}

export function cancelRelay() {
  activeController?.abort()
  active?.dispose()
  active = null
  activeUrl = ''
  activeController = null
}

/**
 * 接管一个外部创建的转接会话（本机转接服务 `startRelayServer`）：
 * 这样画面既能由系统浏览器全屏打开，也能经 `managed.relayFrame` 镜像到设置页。
 * 同一时刻只允许一个会话；返回解除绑定的函数。
 */
export function attachRelay(session, url = '') {
  if (!session) return () => {}
  const previous = active
  const previousUrl = activeUrl
  active = session
  activeUrl = url
  return () => {
    if (active !== session) return
    active = previous && !previous.disposed ? previous : null
    activeUrl = active ? previousUrl : ''
  }
}

export function relayActive() { return !!active && !active.disposed }
export function relayUrl() { return activeUrl }

export function relayCookies(urls) {
  return active && !active.disposed ? active.getCookies(urls) : Promise.resolve([])
}
