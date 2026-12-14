// 账号池与自管登录共用一份画面控制器。短请求登录另有独立的回执轮询，
// 不等截图返回才查登录结果；长请求登录由请求本身报告终态。
export function createLoginRelays({ getState, request, publish, isDisposed }) {
  let active = null
  const available = () => typeof globalThis.crypto?.getRandomValues === 'function'
    && typeof setTimeout === 'function' && typeof clearTimeout === 'function'
  const owns = (provider, session) => !!active && active.provider === provider && active.session === session
  const current = (provider, session) => owns(provider, session) && getState().provider === provider
  const visible = () => typeof document === 'undefined' || !document.hidden

  function begin(provider, { managed = false, onCancel } = {}) {
    if (active || !available()) {
      publish({ notice: active ? '已有转接正在进行，请先取消。' : '此浏览器不支持转接登录。' })
      return null
    }
    const session = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
    const owner = { provider, relaySession: session }
    const controller = new AbortController(), timers = new Set()
    const deadline = Date.now() + 600_000
    const mine = () => owns(provider, session) && !isDisposed()
    function finish() {
      if (!mine()) return false
      active = null
      controller.abort()
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      const state = getState()
      publish({ ...(state.relayOwner?.session === session ? { relayOwner: null } : {}),
        ...(relayFrameFor(state, provider)?.session === session ? { relay: null } : {}) })
      return true
    }
    function cancel(reason = 'user') {
      if (!finish()) return Promise.resolve(false)
      const posted = request('relay.cancel', owner).catch(() => ({ ok: false }))
      onCancel?.(session)
      if (reason !== 'silent' && getState().provider === provider) publish({ notice: reason === 'timeout'
        ? '登录已超时，请重试。' : reason === 'failed' ? '转接连接中断，请重新登录。' : '已取消转接登录。' })
      return posted
    }
    function schedule(fn, delay) {
      if (!mine()) return
      const timer = setTimeout(() => {
        timers.delete(timer)
        if (!mine()) return
        if (Date.now() >= deadline) return cancel('timeout')
        return fn()
      }, delay)
      timers.add(timer)
      timer?.unref?.()
    }
    function repeat(fn, initial, interval, foreground = true) {
      let failures = 0
      const tick = async () => {
        if (!foreground || (current(provider, session) && visible())) {
          try { await fn(controller.signal); failures = 0 }
          catch { if (++failures >= 5 && mine()) return cancel('failed') }
        }
        schedule(tick, interval)
      }
      schedule(tick, initial)
    }
    function watch(check) {
      if (!mine()) return
      let missingFrames = 0
      repeat(async signal => {
        const frame = await request(managed ? 'managed.relayFrame' : 'relay.frame', owner, signal)
        if (!current(provider, session) || !visible()) return
        const image = frame?.image
        // 启动阶段可短暂无帧。浏览器断开时底层也可能只返回空帧，而非抛错。
        if (image) missingFrames = 0
        else if (++missingFrames >= 75) return cancel('failed')
        let url = ''
        try { const page = new URL(frame.url); if (page.protocol === 'https:') url = page.origin } catch {}
        publish({ relay: image ? { provider, session, image, url, width: frame.width, height: frame.height,
          inputCall: [managed ? `${provider}RelayInput` : 'relayInput', session],
          cancelCall: [managed ? `${provider}CancelLogin` : 'relayCancel', session] } : null })
      }, managed ? 800 : 600, 400)
      // 回执只查本地凭据，不抓图。切卡后仍须收终态，否则已经成功的登录会挡住下一次转接。
      if (check) repeat(check, 600, 1500, false)
    }
    function input(event) {
      if (!current(provider, session) || relayFrameFor(getState(), provider)?.session !== session) return Promise.resolve({ ok: false })
      return request(managed ? 'managed.relayInput' : 'relay.input', { ...event, ...owner }, controller.signal).catch(() => ({ ok: false }))
    }
    active = { provider, session, watch, finish, cancel, input }
    if (managed) publish({ relayOwner: { provider, session } })
    schedule(() => cancel('timeout'), 600_000)
    return active
  }
  return {
    begin, available, owns, current,
    input: (provider, session, event) => current(provider, session) ? active.input(event) : Promise.resolve({ ok: false }),
    cancel: (provider, session) => current(provider, session) ? active.cancel() : Promise.resolve(false),
    expire: (provider, session) => owns(provider, session) && active.cancel('timeout'),
    finish: (provider, session) => owns(provider, session) && active.finish(),
    dispose() { if (active) void active.cancel('silent') },
  }
}
