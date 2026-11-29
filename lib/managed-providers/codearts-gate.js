// CodeArts 按账号的推理并发闸。
// 网关对同一账号最多放行 3 条进行中的会话（第 4 条回 `TM.00001041` 并发会话数已达上限），
// 跨账号相互独立。本闸在出站前先把本账号的在途流压到 3 条以内，超出的请求在本地排队，
// 而不是把第 4 条直接发给上游再被拒。排队可被请求 signal 取消、有界（队列长度上限），
// 许可只在流真实结束（完成 / 取消 / 异常）时释放。
//
// 许可最长持有兜底：超时**不直接放行仍存活的流**（那会突破三条上限并遗留心跳），
// 而是经 `onExpire` 通知调用方真正 abort 原请求 / 流，再由同一条释放路径回收许可与心跳。
// 调用方未提供 onExpire 时不设超时，许可仅由 release 回收。
//
// 作用域与 codearts-session.js 一致：以 `handle.transportScope ?? handle` 为 WeakMap 键，
// 同一管理器下同一账号的多次请求共享一个闸；不同账号、不同管理器互不影响。
const scopes = new WeakMap()

export const CODEARTS_MAX_INFLIGHT = 3
// 排队上限：超出即拒绝（不无限堆积等待者），由上层换号或稍后再试。
const MAX_WAITERS = 8
// 许可最长持有：到期触发 onExpire（abort），而非直接释放。
const PERMIT_MAX_HOLD_MS = 15 * 60_000

function abortError(signal) {
  return signal?.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError')
}

function scopeGates(scope) {
  let gates = scopes.get(scope)
  if (!gates) scopes.set(scope, gates = new Map())
  return gates
}

// 只读观测：当前在途数与排队数（供回归与诊断；不暴露凭据）。
export function codeArtsStreamGateStats(scope, account) {
  const gate = scopes.get(scope)?.get(String(account ?? 'default'))
  return { active: gate?.active ?? 0, waiting: gate?.waiters.length ?? 0 }
}

// 取得一个并发许可，resolve 出幂等的 release。signal 取消时排队中的请求立即退出；
// 队列已满时直接拒绝。许可由调用方在流结束（完成 / 取消 / 异常）时释放。
// options.onExpire：持有到期回调（调用方据此 abort 原请求 / 流，再经同一路径 release）。
// options.holdMs：到期时长，缺省 PERMIT_MAX_HOLD_MS（供回归注入短超时）。
export function acquireCodeArtsStream(scope, account, signal, { onExpire, holdMs = PERMIT_MAX_HOLD_MS } = {}) {
  if (signal?.aborted) return Promise.reject(abortError(signal))
  const gates = scopeGates(scope)
  const key = String(account ?? 'default')
  let gate = gates.get(key)
  if (!gate) gates.set(key, gate = { active: 0, waiters: [] })
  const grant = () => {
    gate.active += 1
    let held = true
    let timer
    const release = () => {
      if (!held) return
      held = false
      if (timer) clearTimeout(timer)
      gate.active -= 1
      while (gate.active < CODEARTS_MAX_INFLIGHT && gate.waiters.length > 0) gate.waiters.shift().admit()
      // 回收空闸，避免账号键无限堆积。
      if (gate.active === 0 && gate.waiters.length === 0) gates.delete(key)
    }
    if (onExpire) {
      timer = setTimeout(() => { if (held) onExpire() }, holdMs)
      timer.unref?.()
    }
    return release
  }
  if (gate.active < CODEARTS_MAX_INFLIGHT) return Promise.resolve(grant())
  if (gate.waiters.length >= MAX_WAITERS) {
    return Promise.reject(new Error('CodeArts 并发排队已满，请稍后再试'))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const i = gate.waiters.indexOf(waiter)
      if (i >= 0) gate.waiters.splice(i, 1)
      reject(abortError(signal))
    }
    const waiter = {
      admit() {
        signal?.removeEventListener('abort', onAbort)
        resolve(grant())
      },
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    gate.waiters.push(waiter)
  })
}