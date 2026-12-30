// Host 快照同步器：Client 只通过增量游标消费 Host 快照，与 Host 后台定时采集彻底解耦。
export function createHostSync({
  snapshotProviders, getState, isDisposed, request, publish, cache,
  getWriteRevision, getReadRevision, newestStatusReadRef, newestAccountRead, newestModelListRead, newestModelParamsRead,
}) {
  let snapshotProtocol = false
  let hostCursor = null
  let lightController = null
  let hostRead = null
  let cardController = null

  function hasSnapshots() {
    return snapshotProtocol
  }

  function markSnapshotProtocol() {
    snapshotProtocol = true
  }

  function resetCursor() {
    hostCursor = null
  }

  // 在途读取期间又有人要读（如写后重读）：那条在途读取可能早于刚才的写入，答不出写后的
  // 状态。记下来，等它结束后补一次真正的新读——否则「操作成功但界面还是旧状态」要等下一轮
  // 轮询才恢复，而用户以为没生效。
  let staleWhileReading = false

  function flushStale() {
    if (!staleWhileReading || lightController || isDisposed()) return
    staleWhileReading = false
    void readHostSnapshots()
  }

  function readHostSnapshots(quotaRefresh) {
    // 轮询 / 可见性补读：在途就直接跳过（下一轮会再来），不排队。
    if (lightController || isDisposed()) return Promise.resolve(false)
    const read = readSnapshots(quotaRefresh).finally(() => {
      if (hostRead === read) hostRead = null
      flushStale()
    })
    hostRead = read
    return read
  }

  // 写操作完成后的重读：在途读取可能早于这次写入，答不出写后的状态。必须补一次真正的新读，
  // 否则「操作成功但界面还是旧状态」要等下一轮轮询才恢复，而用户以为没生效。
  function readHostSnapshotsAfterWrite() {
    if (isDisposed()) return
    if (lightController) { staleWhileReading = true; return }
    void readHostSnapshots()
  }

  // 强制重读（刷新额度 / 刷新渠道）：等已在途的读取全部结束（含等待期间新发起的轮询），
  // 再排一次真正的新读。两个强制重读若同时等同一个旧轮询，醒来后只有一方能开始，另一方
  // 会因为 lightController 非空直接被判失败——用户看到「刷新失败」，其实什么都没失败。
  async function forcedRead(quotaRefresh) {
    while (hostRead) await hostRead.catch(() => {})
    return readHostSnapshots(quotaRefresh)
  }

  const readRefreshedQuota = (provider, method, scope) => forcedRead({ key: `${provider}/${method}`, scope })
  const readRefreshedChannel = scope => forcedRead({ scope })

  async function readSnapshots(quotaRefresh) {
    const controller = new AbortController()
    const mutation = getWriteRevision(), selection = getReadRevision()
    lightController = controller
    try {
      const result = await request('settings.snapshot', { cursor: quotaRefresh ? null : hostCursor }, controller.signal)
      const state = getState()
      // 显式刷新只由写版本/选择版本判定真实冲突；非阻塞 pending（路由检测、短信等待）
      // 不应让已经完成的采集在回读时被误判为失败。
      const busy = quotaRefresh ? false : state.busy
      if (isDisposed() || mutation !== getWriteRevision() || selection !== getReadRevision() || busy) return false
      if (typeof result?.cursor !== 'string') return false
      snapshotProtocol = true
      hostCursor = result.cursor
      const snapshots = result.entries
      const patch = {}
      // 游标未变时 entries 为 null，但这次读取本身已成功；有旧配置就应清除上次传输失败，
      // 否则扩展页会一直显示「显示上次结果」，只能等宿主下一次采集推进 revision。
      if (state.automationFailed && state.automation?.config) patch.automationFailed = false
      if (!snapshots) {
        if (Object.keys(patch).length) publish(patch)
        return quotaRefresh ? null : true
      }
      const get = (method, provider = state.provider) => snapshots?.[method === 'provider.status' ? method : `${provider}/${method}`]
      const status = get('provider.status')
      const accounts = get('account.list')
      const credits = get('credits.balances')
      const checkin = get('checkin.status', 'daily')
      const automation = get('automation.status', 'automation')
      if (checkin?.value) patch.checkin = checkin.value
      if (automation?.value) { patch.automation = automationFrom(automation.value); patch.automationFailed = false }
      if (status?.value && status.at >= newestStatusReadRef.current) patch.statuses = statusFrom(status.value)
      if (accounts?.value && accounts.at >= (newestAccountRead.get(state.provider) ?? 0) && (!state.loading || !state.accounts.length)) {
        patch.accounts = accountsFrom(accounts.value, state.provider)
      }
      if (packAllowed(state.provider)) {
        const sides = modelProvidersOf(state.provider)
        const paramEntries = sides.map(side => [side, get('model.params', side)])
          .filter(([side, entry]) => entry?.value && entry.at >= (newestModelParamsRead?.get(side) ?? 0))
        if (paramEntries.length) {
          patch.params = paramEntries.reduce((params, [side, entry]) => replaceProviderParams(params, entry.value, side), state.params)
        }
        const sideEntries = sides.map(side => [side, get('model.list', side)])
        const freshSides = sideEntries.filter(([side, entry]) => entry?.value && entry.at >= (newestModelListRead?.get(side) ?? 0))
        if (freshSides.length && (!state.loading || !state.models.length)) {
          const bySide = new Map(freshSides.map(([side, entry]) => [side, modelsFrom(entry.value, side)]))
          patch.models = sides.flatMap(side => bySide.has(side) ? bySide.get(side) : state.models.filter(m => m.provider === side))
          const sourceUpdates = Object.fromEntries(freshSides.flatMap(([side, entry]) =>
            CACHE_MODEL_SOURCES.has(entry.value?.source) ? [[side, entry.value.source]] : []))
          if (Object.keys(sourceUpdates).length) patch.modelSource = { ...state.modelSource, ...sourceUpdates }
          const issueSide = freshSides.find(([side]) => providerCaps(side)?.catalogIssue)
          if (issueSide) patch.qoderCatalogIssue = issueSide[1].value?.issue ?? ''
        }
      }
      if (credits?.value) patch.balances = balancesFrom(credits.value).map(balance => ({ ...balance, stale: credits.stale || balance.stale }))
      else if (credits?.stale) patch.balances = state.balances.map(balance => ({ ...balance, stale: true }))
      for (const provider of snapshotProviders) {
        Object.assign(patch, provider.snapshot.apply(method => get(method, provider.id), { ...state, ...patch }))
      }
      if (Object.keys(patch).length) {
        publish(patch)
        const next = getState()
        if (packAllowed(next.provider) && (accounts || credits || patch.params || patch.models || patch.modelSource)) cache.rememberChannel(next.provider, next)
        else cache.persistCards(next)
      }
      return quotaRefresh?.key ? snapshots[quotaRefresh.key] ?? null : true
    } catch {
      // 读取失败要让界面能区分「还在读」与「读不到」：否则全局设置永远停在「等待数据」。
      if (!isDisposed()) publish({ automationFailed: true })
      return false
    } finally {
      if (lightController === controller) lightController = null
    }
  }

  // 兼容未提供统一 settings.snapshot 的旧宿主或离线测试桩。
  async function prefetchCards() {
    if (isDisposed() || snapshotProtocol) return false
    const controller = new AbortController()
    const mutation = getWriteRevision()
    cardController?.abort()
    cardController = controller
    const state = getState()
    const missing = snapshotProviders.filter(provider => !provider.snapshot.ready(state))
    await Promise.all(missing.map(async ({ id, snapshot }) => {
      try {
        const values = await Promise.all(snapshot.methods.map(method => request(method, { provider: id }, controller.signal)))
        if (isDisposed() || controller.signal.aborted || mutation !== getWriteRevision() || values[0]?.snapshot?.at === null) return
        publish(snapshot.fromRead(values, getState()))
        cache.persistCards(getState())
      } catch { /* 下次切入时重试 */ }
    }))
    return missing.length > 0
  }

  function abort() {
    lightController?.abort()
    lightController = null
    cardController?.abort()
    cardController = null
  }

  return {
    hasSnapshots,
    markSnapshotProtocol,
    resetCursor,
    readHostSnapshots,
    readHostSnapshotsForced: () => forcedRead(),
    readHostSnapshotsAfterWrite,
    readRefreshedQuota,
    readRefreshedChannel,
    prefetchCards,
    abort,
    isReadingLight: () => !!lightController,
    setLightController(controller) { lightController?.abort(); lightController = controller },
    clearLightController(controller) { if (lightController === controller) { lightController = null; flushStale() } },
  }
}
