// 与账号的 max_concurrent_tasks 对齐。仅计本宿主的任务，不把同一任务的工具回合算成新任务。
const DEFAULT_LIMIT = 3

async function waitForRefresh(work, signal) {
  signal.throwIfAborted()
  let abort
  const stopped = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try { await Promise.race([work, stopped]) }
  finally { signal.removeEventListener('abort', abort) }
}

export function createTeleAgentTaskScope(ctx) {
  const accounts = new Map()
  let agents, fiber
  function finish(sessionId) {
    if (!sessionId) return
    for (const { tasks } of accounts.values()) tasks.delete(sessionId)
  }
  // 无 agents 服务的宿主按流收尾。只有能收到结束事件时才跨工具回合保留名额。
  if (typeof ctx?.inject === 'function') {
    fiber = ctx.inject(['agents'], scope => {
      if (!scope?.on || !scope.agents?.get) return
      scope.on('agent/status', ({ agent, status }) => {
        if (status === 'idle') finish(agent?.session?.id)
      }, { global: true })
      scope.on('agent/disposed', ({ agent }) => finish(agent?.session?.id), { global: true })
      scope.on('session/event', (session, event) => {
        if (event?.type === 'turn/end') finish(session?.id)
      }, { global: true })
      agents = scope.agents
      scope.on('dispose', () => {
        agents = undefined
        for (const { tasks } of accounts.values()) {
          for (const [id, task] of tasks) if (!task.streams) tasks.delete(id)
        }
      })
    })
  }
  function account(id) {
    if (!accounts.has(id)) accounts.set(id, { limit: DEFAULT_LIMIT, tasks: new Map() })
    return accounts.get(id)
  }
  return {
    update(id, limit) {
      if (limit === null || (Number.isSafeInteger(limit) && limit >= 0)) account(id).limit = limit
    },
    async acquire(handle, request, refresh, signal) {
      const state = account(handle.entry.id)
      const { tasks } = state
      signal.throwIfAborted()
      const id = request?.sessionId
      const session = id && agents?.get(id)?.status === 'running' ? id : Symbol()
      if (!tasks.has(session)) {
        // 只合并同一登录版本的在途查询。已取消的调用不取消其他等待者的额度读取。
        if (!state.pending || state.commit !== handle.entry.commitId) {
          state.commit = handle.entry.commitId
          const work = refresh().finally(() => { if (state.pending === work) state.pending = null })
          state.pending = work
        }
        await waitForRefresh(state.pending, signal)
      }
      signal.throwIfAborted()
      // 复核与占位之间无 await，多个等待者醒来时不会超发。
      const { limit } = state
      let task = tasks.get(session)
      if (!task) {
        if (limit !== null && tasks.size >= limit) return { limit }
        task = { streams: 0 }
        tasks.set(session, task)
      }
      task.streams++
      let closed = false
      function release(complete = false) {
        if (closed) return
        closed = true
        signal.removeEventListener('abort', abort)
        if (--task.streams || tasks.get(session) !== task) return
        if (complete && session === id && agents?.get(id)?.status === 'running') return
        tasks.delete(session)
      }
      const abort = () => release()
      signal.addEventListener('abort', abort, { once: true })
      return { release }
    },
    dispose() {
      agents = undefined
      accounts.clear()
      if (typeof fiber === 'function') fiber()
      else fiber?.dispose?.()
    },
  }
}
