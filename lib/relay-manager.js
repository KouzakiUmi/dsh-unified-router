// 一次宿主挂载一个管理器。先占位，再启动；不建立可在关闭后复活的会话栈。
import { randomUUID } from 'node:crypto'
import { createRelaySession } from './browser-relay.js'

export const relayId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{16,96}$/.test(value) ? value : ''

export function publicRelayFrame(frame) {
  let url = ''
  try {
    const page = new URL(frame?.url)
    if (page.protocol === 'https:') url = page.origin
  } catch {}
  const image = typeof frame?.image === 'string' && frame.image.startsWith('data:image/') && frame.image.length <= 600_000 ? frame.image : ''
  return { image, url, width: Number.isFinite(frame?.width) ? frame.width : 0, height: Number.isFinite(frame?.height) ? frame.height : 0 }
}

export function createRelayManager() {
  let active = null, disposed = false
  const owns = owner => !!active && active.provider === owner?.provider && active.relaySession === owner?.relaySession
  function reserve({ provider, relaySession = randomUUID(), signal, timeoutMs = 600_000 }) {
    signal?.throwIfAborted()
    if (disposed || !provider || !relayId(relaySession)) throw new Error('请求已结束')
    if (active) throw new Error('已有转接正在进行，请先取消')
    const controller = new AbortController()
    const lease = { provider, relaySession, signal: controller.signal, close, attach, open }
    active = lease
    const timer = setTimeout(close, timeoutMs)
    timer.unref?.()
    signal?.addEventListener('abort', close, { once: true })
    function close() {
      if (active !== lease) return
      active = null
      clearTimeout(timer)
      signal?.removeEventListener('abort', close)
      controller.abort()
      try { lease.resource?.dispose?.() } catch {}
    }
    function attach(resource) {
      // 启动阶段就可能取消；迟到的浏览器不得抢占下一轮的画面。
      if (active !== lease || lease.resource) {
        resource?.dispose?.()
        throw new Error('请求已结束')
      }
      lease.resource = resource
      lease.session = resource.session ?? resource
    }
    // 启动器不一定立即响应 abort。先释放等待者；若资源稍后抵达，attach 仍负责关掉它。
    async function open(launch) {
      const { signal } = lease
      signal.throwIfAborted()
      let stop
      const cancelled = new Promise((_, reject) => {
        stop = () => reject(new Error('请求已结束'))
        signal.addEventListener('abort', stop, { once: true })
      })
      try {
        const starting = launch(signal).then(resource => { attach(resource); return resource })
        const resource = await Promise.race([starting, cancelled])
        signal.throwIfAborted()
        return resource
      } finally { signal.removeEventListener('abort', stop) }
    }
    return lease
  }
  async function frame(owner) {
    if (!owns(owner)) return null
    const lease = active
    const value = await lease.session?.getFrame?.()
    return active === lease && !lease.session?.disposed && value ? publicRelayFrame(value) : null
  }
  async function input(owner, event) {
    if (!owns(owner) || !active.session || active.session.disposed) return { ok: false }
    const lease = active
    const result = await lease.session.sendInput(event)
    return { ok: active === lease && result?.ok === true }
  }
  function cancel(owner) {
    if (!owns(owner)) return false
    active.close()
    return true
  }
  return { reserve, frame, input, cancel, owns, dispose() { disposed = true; active?.close() } }
}

// 通用转接与登录共用并发限制，但不能用通用端点冒充登录渠道。
export async function startRelay(manager, { url, signal, fetchImpl = globalThis.fetch, timeoutMs, observeResponses }) {
  const lease = manager.reserve({ provider: 'direct', signal, timeoutMs })
  try {
    await lease.open(signal => createRelaySession({ url, signal, fetchImpl, timeoutMs, observeResponses }))
    return { url: new URL(url).origin, provider: lease.provider, relaySession: lease.relaySession }
  } catch (error) { lease.close(); throw error }
}

// 旧转接服务器只保留自己的私有句柄，不得读取宿主的登录管理器。
const legacy = createRelayManager()
let active = null
export function relayFrame() { return legacy.frame(active) }
export function relayInput(event) { return legacy.input(active, event) }
export function cancelRelay() { legacy.cancel(active) }
export function attachRelay(session) {
  const lease = legacy.reserve({ provider: 'legacy' })
  active = lease
  lease.attach(session)
  return () => { lease.close(); if (active === lease) active = null }
}
