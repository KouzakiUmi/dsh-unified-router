// 路由检测状态机：独立非阻塞 pending、串行探测、进度发布与写版本保护。
export function createRouteCheckController({
  getState, publish, request, pending,
  lifetime,
  isDisposed, getRevision, getWriteRevision, bumpWriteRevision,
  hasSnapshots, readHostSnapshotsAfterWrite,
}) {
  const routeControllers = new Map()
  let routeStatusRead = null

  async function refreshRouteStatus(provider = getState().provider) {
    const state = getState()
    if (isDisposed() || provider !== state.provider || !providerById(provider)?.caps?.routeCheck || routeStatusRead) return
    const ticket = getRevision()
    // 跨越写操作（手测回写）的在途旧读作废：否则旧宿主的空/旧结论会盖掉新手测。
    const writeTicket = getWriteRevision()
    const task = request('managed.routeStatus', { provider }, lifetime.signal)
    routeStatusRead = task
    try {
      const value = await task
      if (isDisposed() || ticket !== getRevision() || writeTicket !== getWriteRevision() || getState().provider !== provider || !Array.isArray(value?.accounts)) return
      const entries = value.accounts.slice(0, 16).flatMap(row => {
        if (typeof row?.accountId !== 'string' || !row.accountId) return []
        const phase = projectRoutePhase(row.phase)
        const routeObservation = managedRouteFrom(row.routeObservation, provider)
        return [[row.accountId, { phase, routeObservation }]]
      })
      const next = Object.fromEntries(entries)
      if (JSON.stringify(next) !== JSON.stringify(getState().liveRoutes?.[provider])) {
        publish({ liveRoutes: { ...getState().liveRoutes, [provider]: next } })
      }
    } catch { /* Older hosts do not expose live route phase. */ }
    finally { if (routeStatusRead === task) routeStatusRead = null }
  }

  function routeProgress(provider, patch) {
    if (isDisposed()) return
    const current = getState().routeChecks?.[provider] ?? { running: false, total: 0, done: 0, failed: 0, current: null }
    publish({ routeChecks: { ...getState().routeChecks, [provider]: { ...current, ...patch } } })
  }

  function patchManagedRoute(provider, accountId, route, diagnostics) {
    const state = getState()
    const current = state.managed?.[provider]
    if (!current || isDisposed()) return
    const accounts = current.accounts.map(row => row.id === accountId ? { ...row, routeObservation: route } : row)
    const live = { ...state.liveRoutes?.[provider], [accountId]: { routeObservation: route } }
    publish({
      managed: { ...state.managed, [provider]: { ...current, accounts } },
      // 此次结果立即取代先前直播（甚至是空行或在途相位），不必等下一轮轮询。
      ...(diagnostics ? { liveRoutes: { ...state.liveRoutes, [provider]: live } } : {}),
    })
  }

  async function runRouteChecks(provider, accountIds) {
    if (isDisposed() || !providerCaps(provider)?.routeCheck || routeControllers.has(provider)) return false
    const list = Array.isArray(accountIds) ? [...new Set(accountIds.filter(id => typeof id === 'string' && id))] : []
    if (!list.length) return false
    const controller = new AbortController()
    routeControllers.set(provider, controller)
    const release = pending.enterNonBlocking(`route:${provider}`)
    let done = 0, failed = 0, cancelled = false
    const results = []
    const diagnostics = providerCaps(provider)?.routeDiagnostics
    routeProgress(provider, { running: true, total: list.length, done: 0, failed: 0, current: list[0], queued: list.slice(1), startedAt: Date.now() })
    try {
      for (const [index, accountId] of list.entries()) {
        if (controller.signal.aborted || isDisposed()) { cancelled = true; break }
        routeProgress(provider, { current: accountId, queued: list.slice(index + 1) })
        try {
          const value = await request('managed.routeCheck', { provider, accountId }, controller.signal)
          const route = managedRouteFrom(value?.routeObservation, provider)
          if (route) {
            bumpWriteRevision()
            patchManagedRoute(provider, accountId, route, diagnostics)
            results.push(route.status)
          } else failed += 1
        } catch {
          if (controller.signal.aborted) { cancelled = true; break }
          failed += 1
        }
        done += 1
        routeProgress(provider, { done, failed })
      }
    } finally {
      routeControllers.delete(provider)
      release()
      routeProgress(provider, { running: false, current: null, queued: [], done, failed, total: list.length })
      if (!isDisposed() && hasSnapshots()) readHostSnapshotsAfterWrite()
      void refreshRouteStatus(provider)
    }
    if (!isDisposed() && getState().provider === provider) {
      const normal = results.filter(status => status === 'ready').length
      const unknown = results.filter(status => status === 'unknown').length
      const bad = results.length - normal - unknown
      const summary = diagnostics?.summary(results) ?? `${results.length} 个账号已检测，${normal} 个正常${bad ? `，${bad} 个异常` : ''}${unknown ? `，${unknown} 个台账未能核实` : ''}`
      publish({ notice: cancelled ? `已取消，完成 ${done}/${list.length}。`
        : `路由检测完成：${summary}${failed ? `，${failed} 个未完成` : ''}。` })
    }
    return !cancelled && failed === 0
  }

  function cancelRouteChecks(provider) { routeControllers.get(provider)?.abort() }

  function dispose() {
    for (const controller of routeControllers.values()) controller.abort()
    routeControllers.clear()
    routeStatusRead = null
  }

  return { refreshRouteStatus, runRouteChecks, cancelRouteChecks, dispose }
}
