// 局部非阻塞状态锁：把全局单布尔 busy 拆分为按操作域追踪的 pending 映射。
// 同一 scope 防止重复提交，不同 scope（例如改模型参数与切换自动化开关、或不同账号操作）互不阻塞。
// 路由检测、短信等人机验证等待可以登记 pending 来锁重复提交，但不计入全局 busy。
export function createPendingTracker(onChange) {
  const counts = new Map()
  const blockingCounts = new Map()

  const snapshot = () => Object.fromEntries([...counts.entries()].filter(([, n]) => n > 0).map(([key]) => [key, true]))
  // busy 只反映会禁用整页的阻塞操作；非阻塞 pending 仍出现在 snapshot 中供局部按钮使用。
  const hasAny = () => blockingCounts.size > 0
  const has = scope => (counts.get(scope) ?? 0) > 0

  function enter(scope = 'global', { blocking = true } = {}) {
    counts.set(scope, (counts.get(scope) ?? 0) + 1)
    if (blocking) blockingCounts.set(scope, (blockingCounts.get(scope) ?? 0) + 1)
    onChange?.(snapshot(), hasAny())
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (counts.get(scope) ?? 1) - 1
      if (next <= 0) counts.delete(scope)
      else counts.set(scope, next)
      if (blocking) {
        const nextBlocking = (blockingCounts.get(scope) ?? 1) - 1
        if (nextBlocking <= 0) blockingCounts.delete(scope)
        else blockingCounts.set(scope, nextBlocking)
      }
      onChange?.(snapshot(), hasAny())
    }
  }

  const enterNonBlocking = scope => enter(scope, { blocking: false })

  function clear() {
    counts.clear()
    blockingCounts.clear()
  }

  return { enter, enterNonBlocking, has, hasAny, snapshot, clear }
}
