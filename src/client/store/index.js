// Pure state controller: the view never retains raw credentials or upstream errors.
// 模块化拆分：pending.js（局部非阻塞锁）+ cache.js（首屏轻量缓存）+ sync.js（Host 快照游标同步）+ 本门面。
const LOAD_RETRY_DELAYS_MS = Object.freeze([300, 800, 1800])

export function createRouterStore(call, provider = PROVIDERS[0].id) {
  if (!allowed(provider)) provider = PROVIDERS[0].id
  const persisted = readChannelCache(cacheStorage())
  const cache = createClientCache(persisted)
  const snapshotProviders = PROVIDERS.filter(item => item.snapshot)
  /**
   * 走**宿主持久化中间层**读取的方法（客户端不直接打上游）。
   *
   * 账号池渠道的 `provider.status` / `account.list` / `model.list` / `model.params`
   * 与额度一样都由宿主每分钟采集进 `settings.json`。过去它们不走快照，打开设置页
   * 就要实时打一遍上游；现在优先读快照，**只有宿主还没采集过**（`snapshot.at === null`）
   * 时才回落到一次实时读取，并随即请宿主补采，下一次打开即零上游请求。
   *
   * 显式刷新（`live: true`）与写后重读仍然走实时路径。
   */
  const snapshotReads = new Set([
    'credits.balances',
    'provider.status', 'account.list', 'model.list', 'model.params',
    ...snapshotProviders.flatMap(item => item.snapshot.methods),
  ])
  /** 本次读取的结果是否由快照提供（决定要不要推进「最新读取时刻」水位）。 */
  const snapshotServed = new WeakSet()
  const sharedFields = ['statuses', 'checkin', 'automation', 'globalSettingsNotice', ...snapshotProviders.flatMap(item => item.snapshot.keep ?? [])]
  let state = restoredRouterState(provider, persisted)
  let disposed = false, readController = null, balanceController = null,
    planController = null, planPollTimer = null, planPollGeneration = 0, planRevision = 0,
    planVisibilityHandler = null,
    revision = 0, balanceRevision = 0, confirmation = 0
  const listeners = new Set(), writes = new Set(), logins = new Map(), loginUrlTimers = new Set()
  const autoRefreshed = new Set()
  const lifetime = new AbortController()
  let writeRevision = 0
  const newestAccountRead = new Map()
  const newestModelListRead = new Map()
  const newestModelParamsRead = new Map()
  const newestStatusReadRef = { current: 0 }

  const loginProviderOf = id => isRaccoonFamily(id) ? RACCOON_FAMILY[0] : id
  const sharedCards = () => Object.fromEntries(sharedFields.map(field => [field, state[field]]))
  const publish = patch => {
    if (disposed) return
    state = { ...state, ...patch }
    for (const listener of listeners) listener(state)
  }

  const pending = createPendingTracker((map, any) => {
    publish({ pending: map, busy: any })
  })

  const request = async (method, payload, signal) => {
    if (disposed || signal?.aborted) throw new Error('请求已结束')
    const managedMethod = providerById(payload?.provider)?.rpcMethods?.has(method)
    if (!METHODS.has(method) && !managedMethod) throw new Error('不支持此操作')
    if (method === 'provider.status') {
      if (!Array.isArray(payload?.providers) || payload.providers.some(p => !packAllowed(p))) throw new Error('不支持此渠道')
    } else if (PLAN_METHODS.has(method)) {
      if (payload?.provider !== PLAN_PROVIDER_ID) throw new Error('不支持此渠道')
      if (method === 'plan.setEnabled' && typeof payload.enabled !== 'boolean') throw new Error('渠道开关无效')
      if (method === 'plan.setKey' && typeof payload.apiKey !== 'string') throw new Error('API Key 无效')
    } else if (method === 'apikey.setKey' && typeof payload?.apiKey !== 'string') {
      throw new Error('API Key 无效')
    } else if (AUTOMATION_METHODS.has(method)) {
      if (payload?.provider !== undefined && !allowed(payload.provider) && !packAllowed(payload.provider)) throw new Error('不支持此渠道')
    } else if (method.startsWith('relay.')) {
      // 全局转接画面/输入/取消：会话由宿主管理，payload 不带渠道（relay.start 带 url）。
    } else if (!managedMethod && (method === 'settings.refresh' ? (payload?.provider !== 'all' && !allowed(payload?.provider))
      : method !== 'settings.snapshot' && !packAllowed(payload?.provider))) throw new Error('不支持此渠道')
    let result
    const live = payload?.live === true
    const cleanPayload = live ? (() => { const { live: _drop, ...rest } = payload; return rest })() : payload
    const cached = snapshotReads.has(method) && !cleanPayload.localOnly && !live
    try {
      result = await call(method, cached ? { ...cleanPayload, snapshot: true } : cleanPayload, signal)
      if (cached && result?.ok === true && result.value?.snapshot?.at === null) {
        // 宿主还没采集过这份资源（全新安装 / 刚加渠道 / 快照被删）：回落到一次实时读取，
        // 保证界面不空转；随后请宿主补采，下次打开就由快照直接供给。
        result = await call(method, cleanPayload, signal)
        requestSnapshotCollect(method, cleanPayload)
      }
    } catch { throw new Error('主机请求未完成') }
    if (signal?.aborted || disposed) throw new Error('请求已结束')
    if (result?.ok !== true) throw new Error(safePublicErrorMessage(result?.error?.message, '主机未能完成此操作'))
    if (cached && result.value?.snapshot) {
      sync.markSnapshotProtocol()
      if (result.value.snapshot.at !== null) snapshotServed.add(result.value)
    }
    return result.value
  }

  /**
   * 请宿主补采某渠道的快照（不阻塞读取、不带取消信号）。
   *
   * 失败一律吞掉：它只是让「下一次打开」更快，绝不能反噬本次已经拿到的数据。
   *
   * ⚠️ **按渠道去重**：首屏一次 `load()` 会对同一渠道连问 `account.list` /
   * `model.list` / `model.params`，各自都发现「快照为空」——不去重就会对宿主发
   * 三次 `settings.refresh`，把一次采集变成三次上游请求。`provider.status` 不单独
   * 触发：任何按渠道的 refresh 都会顺带刷新 `provider.status`，它自己再发一次就是
   * 重复。去重表按会话保留：宿主本身还有 60 秒定时采集兜底，不需要反复重试。
   */
  const collectRequested = new Set()
  function requestSnapshotCollect(method, payload) {
    if (disposed) return
    if (method === 'provider.status') return
    const provider = payload?.provider
    if (typeof provider !== 'string' || !provider) return
    if (collectRequested.has(provider)) return
    collectRequested.add(provider)
    void call('settings.refresh', { provider }, new AbortController().signal).catch(() => {})
  }

  const sync = createHostSync({
    snapshotProviders,
    getState: () => state,
    isDisposed: () => disposed,
    request,
    publish,
    cache,
    getWriteRevision: () => writeRevision,
    getReadRevision: () => revision,
    newestStatusReadRef,
    newestAccountRead,
    newestModelListRead,
    newestModelParamsRead,
  })

  const loginFor = target => {
    const login = logins.get(target)
    if (login && Date.now() - login.createdAt < 10 * 60_000) return login
    logins.delete(target)
    return null
  }

  function planVisible() {
    return typeof document === 'undefined' || document.visibilityState === undefined || document.visibilityState === 'visible'
  }
  function planPollSeconds() {
    const value = state.plan?.pollSeconds
    return Math.min(300, Math.max(30, typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 60))
  }
  function stopPlanPolling() {
    planPollGeneration++
    if (planPollTimer !== null && typeof clearTimeout === 'function') clearTimeout(planPollTimer)
    planPollTimer = null
    planController?.abort()
    planController = null
    if (planVisibilityHandler && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') document.removeEventListener('visibilitychange', planVisibilityHandler)
    planVisibilityHandler = null
  }
  function schedulePlanPoll(generation = planPollGeneration) {
    if (disposed || generation !== planPollGeneration || state.provider !== PLAN_PROVIDER_ID || !planVisible() || typeof setTimeout !== 'function') return
    if (planPollTimer !== null && typeof clearTimeout === 'function') clearTimeout(planPollTimer)
    planPollTimer = setTimeout(async () => {
      planPollTimer = null
      if (disposed || generation !== planPollGeneration || state.provider !== PLAN_PROVIDER_ID || !planVisible()) return
      await refreshPlan(PLAN_PROVIDER_ID)
      schedulePlanPoll(generation)
    }, planPollSeconds() * 1000)
  }
  async function refreshPlan(target = state.provider) {
    if (disposed || target !== PLAN_PROVIDER_ID || state.provider !== PLAN_PROVIDER_ID || state.busy || state.loading || !planVisible()) return false
    planController?.abort()
    const controller = new AbortController(), ticket = ++planRevision
    planController = controller
    try {
      const value = await request('plan.snapshot', { provider: PLAN_PROVIDER_ID }, controller.signal)
      if (disposed || controller.signal.aborted || ticket !== planRevision || state.provider !== PLAN_PROVIDER_ID) return false
      const merged = mergePlanSnapshot(value, state.plan)
      publish({ plan: merged.plan, planStale: merged.stale, planError: false, ...(state.planError ? { notice: '' } : {}) })
      return true
    } catch {
      if (!disposed && !controller.signal.aborted && ticket === planRevision && state.provider === PLAN_PROVIDER_ID) {
        publish({ planStale: true, planError: true, notice: '模型目录更新失败。' })
      }
      return false
    } finally {
      if (planController === controller) planController = null
    }
  }
  function startPlanPolling({ refresh = false } = {}) {
    if (sync.hasSnapshots()) { stopPlanPolling(); return }
    if (state.provider !== PLAN_PROVIDER_ID) return
    if (!planVisibilityHandler && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      planVisibilityHandler = () => {
        if (state.provider !== PLAN_PROVIDER_ID) return
        if (planVisible()) { void refreshPlan(PLAN_PROVIDER_ID); schedulePlanPoll(planPollGeneration) }
        else {
          if (planPollTimer !== null && typeof clearTimeout === 'function') clearTimeout(planPollTimer)
          planPollTimer = null
          planController?.abort()
          if (state.loading && readController) {
            readController.abort(); readController = null
            publish({ loading: false, notice: state.plan ? '' : '返回页面时将自动读取商汤状态。' })
          }
        }
      }
      document.addEventListener('visibilitychange', planVisibilityHandler)
    }
    if (!planVisible()) return
    const generation = planPollGeneration
    if (refresh) void refreshPlan(PLAN_PROVIDER_ID)
    schedulePlanPoll(generation)
  }

  async function loadPlan(target = PLAN_PROVIDER_ID, force = false) {
    if (disposed || target !== PLAN_PROVIDER_ID) return false
    stopPlanPolling()
    readController?.abort()
    const controller = new AbortController(), current = ++revision
    readController = controller
    const busy = state.busy
    const pendingMap = state.pending
    publish({ ...initial(target), ...sharedCards(), busy, pending: pendingMap, loading: !state.plan,
      notice: busy ? state.notice : '' })
    startPlanPolling()
    if (!planVisible()) {
      publish({ loading: false, notice: '返回页面时将自动读取商汤状态。' })
      return false
    }
    // 普通切渠道且商汤状态已就绪时直接走增量游标；写操作后 force=true 必须强制拉取最新值。
    if (!force && sync.hasSnapshots() && state.plan) {
      publish({ loading: false })
      void sync.readHostSnapshots()
      return true
    }
    try {
      const value = await request('plan.snapshot', { provider: PLAN_PROVIDER_ID }, controller.signal)
      if (disposed || current !== revision || controller.signal.aborted) return false
      if (value?.snapshot?.at === null) {
        if (value.snapshot.stale) publish({ loading: false, planStale: true, planError: true })
        startPlanPolling()
        return true
      }
      const merged = mergePlanSnapshot(value, state.plan)
      publish({ plan: merged.plan, planStale: merged.stale, planError: false, loading: false, notice: '' })
      startPlanPolling()
      cache.persistCards(state)
      return true
    } catch {
      if (!disposed && current === revision && !controller.signal.aborted) {
        publish({ loading: false, planStale: true, planError: true,
          notice: '商汤 Token Plan 暂时无法读取，请检查网络或配置后重试。' })
        startPlanPolling()
      }
      return false
    }
  }

  async function loadManaged(target, force = false) {
    const spec = providerById(target)?.snapshot
    if (disposed || !spec) return false
    stopPlanPolling()
    readController?.abort()
    const controller = new AbortController(), current = ++revision
    readController = controller
    const busy = state.busy
    const pendingMap = state.pending
    publish({ ...initial(target), ...sharedCards(), busy, pending: pendingMap, loading: !spec.ready(state),
      notice: busy ? state.notice : '' })
    if (!force && sync.hasSnapshots() && spec.ready(state)) {
      publish({ loading: false })
      void sync.readHostSnapshots()
      return true
    }
    // 已有数据时写操作可与此读并发。只有本卡片已提交更新，才丢弃写前整卡；
    // 别的渠道写入或登录失败，不应挡住正常读取。
    const writeTicket = writeRevision, startingEntry = spec.entryOf?.(state)
    const superseded = () => writeTicket !== writeRevision && startingEntry !== spec.entryOf?.(state)
    try {
      const values = await Promise.all(spec.methods.map(method => request(method, { provider: target, ...(force ? { live: true } : {}) }, controller.signal)))
      if (disposed || current !== revision || controller.signal.aborted) return false
      if (superseded()) { publish({ loading: false }); return false }
      const main = values[0]?.snapshot
      if (main?.at === null) {
        if (main.stale) publish({ loading: false, ...spec.readFailed?.(state) })
        return true
      }
      publish({ ...spec.fromRead(values, state), loading: false, notice: '' })
      cache.persistCards(state)
      return true
    } catch {
      if (!disposed && current === revision && !controller.signal.aborted) {
        publish(superseded() ? { loading: false } : { loading: false, ...spec.readFailed?.(state), notice: '读取失败。' })
      }
      return false
    }
  }

  async function readChannel(target, controller, selection, { live = false } = {}) {
    const sides = modelProvidersOf(target)
    const started = Date.now()
    const readPayload = payload => live ? { ...payload, live: true } : payload
    try {
      const results = await Promise.all([
        request('provider.status', readPayload({ providers: PACK_PROVIDERS.map(p => p.id) }), controller.signal),
        request('account.list', readPayload({ provider: target }), controller.signal),
        ...sides.map(side => request('model.list', readPayload({ provider: side }), controller.signal)),
        ...sides.map(side => request('model.params', readPayload({ provider: side }), controller.signal)),
      ])
      if (disposed || controller.signal.aborted) return false
      const [statuses, accounts] = results
      const modelValues = results.slice(2, 2 + sides.length)
      const paramValues = results.slice(2 + sides.length)
      const rows = accountsFrom(accounts, target)
      // 水位记的是「手上这份数据有多新」，不是「这次读取发生的时刻」。
      // 快照供给的读取要记快照自己的 `at`：否则水位被推到 now，宿主下一次采集
      // （at 只比快照新一点、但早于 now）会被判为陈旧而丢掉，界面白白停滞一轮。
      const freshnessOf = value => snapshotServed.has(value) ? (value?.snapshot?.at ?? 0) : started
      newestAccountRead.set(target, Math.max(newestAccountRead.get(target) ?? 0, freshnessOf(accounts)))
      sides.forEach((side, index) => {
        newestModelListRead.set(side, Math.max(newestModelListRead.get(side) ?? 0, freshnessOf(modelValues[index])))
      })
      sides.forEach((side, index) => {
        newestModelParamsRead.set(side, Math.max(newestModelParamsRead.get(side) ?? 0, freshnessOf(paramValues[index])))
      })
      newestStatusReadRef.current = Math.max(newestStatusReadRef.current, freshnessOf(statuses))
      publish({
        accounts: rows,
        models: sides.flatMap((side, index) => modelsFrom(modelValues[index], side)),
        modelSource: { ...state.modelSource, ...Object.fromEntries(sides.flatMap((side, index) =>
          CACHE_MODEL_SOURCES.has(modelValues[index]?.source) ? [[side, modelValues[index].source]] : [])) },
        // 只有声明 `catalogIssue` 的渠道（目录真拉可能带回 issue）才透出这条提示。
        ...(providerCaps(target)?.catalogIssue ? { qoderCatalogIssue: modelValues[0]?.issue ?? '' } : {}),
        statuses: statusFrom(statuses),
        params: Object.assign({}, ...sides.map((side, index) => paramsFrom(paramValues[index], side))),
        selected: rows.some(a => a.id === selection) ? selection : '', loading: false, loadFailed: false,
        notice: '',
      })
      cache.rememberChannel(target, state)
      cache.persistCards(state)
      return rows
    } catch {
      return undefined
    }
  }

  async function load(target = state.provider, autoBalance = true, force = false, { live = false } = {}) {
    if (disposed || !allowed(target)) return false
    if (!sync.hasSnapshots()) sync.resetCursor()
    if (target === PLAN_PROVIDER_ID) return loadPlan(target, force)
    if (providerById(target)?.snapshot) return loadManaged(target, force)
    stopPlanPolling()
    readController?.abort()
    const controller = new AbortController(), current = ++revision
    readController = controller
    const same = target === state.provider
    const cachedEntry = cache.get(target)
    const unloaded = !state.accounts.length && !state.models.length && !state.balances.length
    const cached = !same || unloaded ? cachedEntry : null
    const selected = cached ? (cached.selected || '') : same ? state.selected : ''
    const busy = state.busy
    const pendingMap = state.pending
    const keep = same && !cached ? {
      accounts: state.accounts, models: state.models, params: state.params,
      balances: state.balances, modelSource: state.modelSource,
    } : cached ? {
      accounts: cached.accounts, models: cached.models, balances: cached.balances,
      params: cached.params, modelSource: cached.modelSource,
    } : {}
    publish({
      ...initial(target), ...sharedCards(), ...keep, busy, pending: pendingMap, selected, login: loginFor(target), loading: true,
      notice: busy ? state.notice : cached || cachedEntry ? '' : initial(target).notice,
    })
    if (!same) { balanceController?.abort(); balanceController = null }
    let rows = await readChannel(target, controller, selected, { live })
    const contradictory = () => {
      if (rows === undefined || !Array.isArray(rows) || rows.length > 0) return false
      const status = state.statuses?.[target]
      const enabled = status?.accounts && typeof status.accounts === 'object' ? status.accounts.enabled : status?.accounts
      return typeof enabled === 'number' && enabled > 0
    }
    const canRetry = (rows === undefined || contradictory()) && state.models.length === 0
    for (let attempt = 0; canRetry && (rows === undefined || contradictory()) && attempt < LOAD_RETRY_DELAYS_MS.length; attempt++) {
      await new Promise(resolve => { const timer = setTimeout(resolve, LOAD_RETRY_DELAYS_MS[attempt]); loginUrlTimers.add(timer) })
      if (disposed || current !== revision || controller.signal.aborted) return false
      rows = await readChannel(target, controller, selected, { live })
    }
    if (rows === undefined || contradictory()) {
      if (!disposed && current === revision && !controller.signal.aborted) {
        publish({ loading: false, loadFailed: true, notice: '读取失败，点「刷新渠道」重试。' })
      }
      return false
    }
    if (rows === false) return false
    if (autoBalance && rows.length > 0 && !disposed) void refreshLatestBalances(target)
    return true
  }

  function catalogNotice(sides, sources) {
    if (!Object.keys(sources).length) return '模型目录刷新未完成，可稍后点「刷新目录」重试。'
    if (sides.every(side => sources[side] === 'cached')) return '本次刷新失败，显示上次成功拉取的目录。'
    if (sides.some(side => sources[side] === 'cached')) return '部分模型面显示上次成功拉取的目录。'
    const fallback = sides.filter(side => sources[side] === 'fallback').length
    if (fallback === 0) return '模型目录已从上游刷新。'
    return fallback === sides.length
      ? '未拉取到上游目录，显示离线兜底。'
      : '部分模型面未拉取到上游目录，显示离线兜底。'
  }

  async function refreshCatalog(target, options = {}) {
    const silent = options.silent === true
    const channel = state.provider
    const scope = `models:${channel}`
    if (disposed || state.loading || pending.has(scope)) return false
    const sides = typeof target === 'string' && modelProvidersOf(channel).includes(target) ? [target] : modelProvidersOf(channel)
    if (!sides.length) return false
    const controller = new AbortController()
    writes.add(controller)
    const release = silent ? () => {} : pending.enter(scope)
    if (!silent) publish({ notice: '正在向上游拉取模型目录…' })
    try {
      // 每个面要先刷新成功，再实时读回目录；旧列表的 source 不能证明本轮刷新成功。
      const results = await Promise.allSettled(sides.map(async side => {
        const refreshed = await request('model.refresh', { provider: side }, controller.signal)
        const list = await request('model.list', { provider: side, live: true }, controller.signal)
        return { side, source: CACHE_MODEL_SOURCES.has(refreshed?.source) ? refreshed.source : list?.source,
          issue: refreshed?.issue, rows: modelsFrom(list, side) }
      }))
      if (disposed || controller.signal.aborted || state.provider !== channel) return false
      const completed = results.filter(result => result.status === 'fulfilled').map(result => result.value)
      if (!completed.length) {
        if (!silent) publish({ notice: catalogNotice(sides, {}) })
        return false
      }
      const sources = Object.fromEntries(completed.filter(row => CACHE_MODEL_SOURCES.has(row.source)).map(row => [row.side, row.source]))
      const refreshed = new Map(completed.map(row => [row.side, row.rows]))
      const refreshedAt = Date.now()
      for (const side of refreshed.keys()) newestModelListRead.set(side, refreshedAt)
      const complete = completed.length === sides.length
      publish({
        models: modelProvidersOf(channel).flatMap(side => refreshed.has(side)
          ? refreshed.get(side) : state.models.filter(model => model.provider === side)),
        ...(Object.keys(sources).length ? { modelSource: { ...state.modelSource, ...sources } } : {}),
        ...(silent ? {} : { notice: !complete ? '部分模型面刷新未完成，可点「刷新目录」重试。'
          : providerCaps(channel)?.cliCatalog && sources[channel] ? '' : catalogNotice(sides, sources) }),
        ...(providerCaps(channel)?.catalogIssue && refreshed.has(channel) && !(silent && sources[channel] === 'cached')
          ? { qoderCatalogIssue: completed.find(row => row.side === channel)?.issue ?? '' } : {}),
      })
      cache.rememberChannel(channel, state)
      return complete
    } catch {
      if (!silent && !disposed && !controller.signal.aborted && state.provider === channel) {
        publish({ notice: '模型目录刷新未完成，可稍后点「刷新目录」重试。' })
      }
      return false
    } finally {
      writes.delete(controller)
      release()
    }
  }

  function autoRefreshCatalog() {
    if (disposed || state.loading) return Promise.resolve(false)
    const channel = state.provider
    if (!packAllowed(channel)) return Promise.resolve(false)
    const sides = modelProvidersOf(channel)
    if (!sides.length || autoRefreshed.has(channel)) return Promise.resolve(false)
    if (sides.every(side => state.modelSource[side] === 'remote')) return Promise.resolve(false)
    autoRefreshed.add(channel)
    return refreshCatalog(undefined, { silent: true })
  }

  async function refreshBalances(target, controller, ticket = balanceRevision) {
    try {
      const value = await request('credits.balances', { provider: target }, controller.signal)
      if (value?.snapshot?.at === null) return
      if (disposed || controller.signal.aborted || target !== state.provider) return
      if (ticket !== balanceRevision) return
      publish({ balances: balancesFrom(value).map(balance => ({ ...balance, stale: balance.stale || value?.snapshot?.stale === true })) })
      cache.rememberChannel(target, state)
    } catch {
      if (!disposed && !controller.signal.aborted && target === state.provider && ticket === balanceRevision) {
        publish({ notice: '余额更新失败。' })
      }
    }
  }

  async function refreshLight(backgroundOnly = false) {
    if (disposed || state.busy) return false
    if (sync.hasSnapshots()) return sync.readHostSnapshots()
    if (backgroundOnly || state.loading) return false
    const target = state.provider
    if (target === PLAN_PROVIDER_ID || target === WORKBUDDY_ID || providerById(target)?.snapshot) return false
    const controller = new AbortController()
    // 写前取到的状态不得迟到覆盖写结果（例如读取期间刚切了提供方开关）。
    const writeAtStart = writeRevision
    sync.setLightController(controller)
    try {
      const statuses = await request('provider.status', { providers: PACK_PROVIDERS.map(p => p.id) }, controller.signal)
      if (!disposed && !controller.signal.aborted && writeRevision === writeAtStart) { publish({ statuses: statusFrom(statuses) }); cache.persistCards(state) }
    } catch { /* 静默：下一轮再试 */ }
    finally { sync.clearLightController(controller) }
    if (state.accounts.length > 0 && state.provider === target) void refreshLatestBalances(target)
    return true
  }

  async function refreshSettings(targetProvider = state.provider) {
    if (!sync.hasSnapshots()) return load()
    const target = targetProvider || state.provider
    if (state.loadFailed && target === state.provider) void load(target)
    try {
      await request('settings.refresh', { provider: target }, lifetime.signal)
      // 宿主后台采集，客户端等不到结果：文案必须说明「已请求、稍后自动到」，不能假装刷新完成。
      if (!disposed && (target === 'all' || state.provider === target)) publish({ notice: '已请求宿主更新目录，稍后自动刷新。' })
      return true
    } catch {
      if (!disposed && (target === 'all' || state.provider === target)) publish({ notice: '更新请求失败。' })
      return false
    }
  }

  async function refreshProviderModels(targetProvider = state.provider) {
    if (disposed) return false
    if (!sync.hasSnapshots()) return load(targetProvider, false, true)
    const target = targetProvider || state.provider
    const scope = `models:${target}`
    if (pending.has(scope)) return false
    const release = pending.enter(scope)
    const stillSelected = () => !disposed && state.provider === target
    try {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(75_000)])
      await request('settings.refresh', { provider: target, wait: true }, signal)
      if (stillSelected() && await sync.readRefreshedChannel(scope)) {
        publish({ notice: '模型目录已更新。' })
        return true
      }
    } catch { /* 保留上次目录 */ }
    finally { release() }
    if (stillSelected()) publish({ notice: '模型目录刷新失败，显示上次结果。' })
    return false
  }

  async function refreshChannel() {
    if (disposed) return false
    // Older hosts without the settings snapshot protocol still support a normal reload.
    if (!sync.hasSnapshots()) return load()
    const target = state.provider
    const selection = revision
    const scope = 'channel-refresh:' + target
    if (pending.has(scope)) return false
    const release = pending.enter(scope)
    const stillSelected = () => !disposed && state.provider === target && selection === revision
    let notice = '渠道刷新失败，显示上次结果。'
    let ok = false
    try {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(75_000)])
      const result = await request('settings.refresh', { provider: target, full: true, wait: true }, signal)
      if (stillSelected() && await sync.readRefreshedChannel(scope)) {
        ok = Number.isSafeInteger(result?.updated) && result.updated > 0 && result?.failed === 0
        notice = ok ? '渠道信息已更新。' : result?.updated > 0 ? '部分渠道信息未能更新，已显示可用结果。' : notice
      }
    } catch { /* Keep the last useful data. */ }
    finally { release() }
    if (stillSelected()) publish({ notice })
    return ok
  }

  /**
   * 账号页「刷新额度」：请求宿主**同步等待**重新采集当前渠道的额度/账号资源，
   * 完成后立即重读宿主快照更新界面。
   *
   * 使用独立的 pending 域，采集与重读期间只锁住本渠道的额度刷新按钮。
   */
  async function refreshQuota(targetProvider = state.provider) {
    const target = loginProviderOf(targetProvider || state.provider)
    const scope = `refresh:${target}`
    if (disposed || pending.has(scope) || state.loading || !target) return false
    const release = pending.enter(scope)
    const routed = providerById(target)
    if (routed?.caps?.routeCheck === true) {
      const progress = patch => publish({ quotaRefresh: { ...state.quotaRefresh, [target]: patch } })
      progress({ running: true })
      const writeAtStart = writeRevision
      try {
        const timeout = AbortSignal.timeout(45_000)
        const value = await request('managed.snapshot', { provider: target, live: true }, AbortSignal.any([lifetime.signal, timeout]))
        if (!Array.isArray(value?.accounts)) throw new Error('missing accounts')
        // 采集期间账号可能已重登、停用或删除；旧整卡回包不能覆盖这些更新。
        if (writeRevision !== writeAtStart) {
          progress({ running: false, error: true })
          return false
        }
        const accounts = value.accounts.map(managedAccountFrom).filter(Boolean)
        const active = accounts.filter(account => account.enabled)
        const ok = active.filter(account => account.signedIn && !account.error && (account.balance !== null || account.windows.length > 0)).length
        const failed = active.length - ok
        writeRevision++
        publish(routed.snapshot.fromRead([value, undefined], state))
        // 官网已领回执由宿主在本次额度响应前确认；只读本地签到快照，不再次领奖或查询上游。
        // 强制重读等待任何已有游标读取结束，不能用一个检查额度之前就发出的旧快照交差。
        if (routed.caps.quotaRefreshCheckin) await sync.readRefreshedQuota('daily', 'checkin.status', scope)
        progress({ running: false, total: active.length, ok, failed })
        cache.persistCards(state)
        return failed === 0
      } catch {
        if (!disposed) {
          const previous = state.managed?.[target]
          if (previous) publish({ managed: { ...state.managed, [target]: { ...previous, stale: true, usageStale: true } } })
          progress({ running: false, error: true })
        }
        return false
      } finally { release() }
    }
    const selection = revision
    let notice = '额度刷新失败，请重试。'
    let refreshed = false
    try {
      await request('settings.refresh', { provider: target, wait: true }, lifetime.signal)
      const resource = providerById(target)?.snapshot?.methods[0] ?? 'credits.balances'
      const entry = await sync.readRefreshedQuota(target, resource, scope)
      if (entry?.stale && entry.value) notice = '额度刷新失败，显示上次结果。'
      else if (Number.isFinite(entry?.at) && !entry.stale && Array.isArray(entry.value?.accounts)) {
        const accounts = entry.value.accounts
        const failed = accounts.filter(account => account.error).length
        if (failed === 0 && routed?.snapshot?.accountsKnown?.(entry.value) !== false) {
          notice = '额度已更新。'
          refreshed = true
        } else if (failed < accounts.length) notice = '部分账号额度读取失败。'
      }
    } catch { /* 保留失败提示。 */ }
    finally { release() }
    if (!disposed && state.provider === target && selection === revision) publish({ notice })
    return refreshed
  }

  function refreshLatestBalances(target) {
    balanceController?.abort()
    const controller = new AbortController()
    balanceController = controller
    return refreshBalances(target, controller, ++balanceRevision)
  }

  /**
   * 账号路由检测只对已注册且声明 `routeCheck` 的渠道开放。
   *
   * 这里**不走 `mutate`**：单次检测要跑「目录 → 最小探测 → 台账核对」三步、可能十几秒，
   * 走 `mutate` 会把 `busy` 拉起来让整个设置页禁用，看起来就是「卡住」。改为：
   * - 独立非阻塞 pending 域 `route:<provider>`，只锁检测相关按钮，不计入全局 busy；
   * - 逐个账号串行（探测会消耗该账号少量积分，不能并发轰炸上游）；
   * - 每完成一个账号就发布一次进度，界面显示「2/5」与当前账号名。
   */
  const routeControllers = new Map()
  let routeStatusRead = null

  async function refreshRouteStatus(provider = state.provider) {
    if (disposed || provider !== state.provider || !providerById(provider)?.caps?.routeCheck || routeStatusRead) return
    const ticket = revision
    // 跨越写操作（手测回写）的在途旧读作废：否则旧宿主的空/旧结论会盖掉新手测。
    const writeTicket = writeRevision
    const task = request('managed.routeStatus', { provider }, lifetime.signal)
    routeStatusRead = task
    try {
      const value = await task
      if (disposed || ticket !== revision || writeTicket !== writeRevision || state.provider !== provider || !Array.isArray(value?.accounts)) return
      const entries = value.accounts.slice(0, 16).flatMap(row => {
        if (typeof row?.accountId !== 'string' || !row.accountId) return []
        const phase = projectRoutePhase(row.phase)
        const routeObservation = managedRouteFrom(row.routeObservation, provider)
        return [[row.accountId, { phase, routeObservation }]]
      })
      const next = Object.fromEntries(entries)
      if (JSON.stringify(next) !== JSON.stringify(state.liveRoutes?.[provider])) {
        publish({ liveRoutes: { ...state.liveRoutes, [provider]: next } })
      }
    } catch { /* Older hosts do not expose live route phase. */ }
    finally { if (routeStatusRead === task) routeStatusRead = null }
  }

  function routeProgress(provider, patch) {
    if (disposed) return
    const current = state.routeChecks?.[provider] ?? { running: false, total: 0, done: 0, failed: 0, current: null }
    publish({ routeChecks: { ...state.routeChecks, [provider]: { ...current, ...patch } } })
  }

  function patchManagedRoute(provider, accountId, route, diagnostics) {
    const current = state.managed?.[provider]
    if (!current || disposed) return
    const accounts = current.accounts.map(row => row.id === accountId ? { ...row, routeObservation: route } : row)
    const live = { ...state.liveRoutes?.[provider], [accountId]: { routeObservation: route } }
    publish({
      managed: { ...state.managed, [provider]: { ...current, accounts } },
      // 此次结果立即取代先前直播（甚至是空行或在途相位），不必等下一轮轮询。
      ...(diagnostics ? { liveRoutes: { ...state.liveRoutes, [provider]: live } } : {}),
    })
  }

  async function runRouteChecks(provider, accountIds) {
    if (disposed || !providerCaps(provider)?.routeCheck || routeControllers.has(provider)) return false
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
        if (controller.signal.aborted || disposed) { cancelled = true; break }
        routeProgress(provider, { current: accountId, queued: list.slice(index + 1) })
        try {
          const value = await request('managed.routeCheck', { provider, accountId }, controller.signal)
          const route = managedRouteFrom(value?.routeObservation, provider)
          if (route) {
            writeRevision++
            patchManagedRoute(provider, accountId, route, diagnostics)
            results.push(route.status)
          }
          else failed += 1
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
      if (!disposed && sync.hasSnapshots()) sync.readHostSnapshotsAfterWrite()
      void refreshRouteStatus(provider)
    }
    if (!disposed && state.provider === provider) {
      const normal = results.filter(status => status === 'ready').length
      const unknown = results.filter(status => status === 'unknown').length
      const bad = results.length - normal - unknown
      const summary = diagnostics?.summary(results) ?? `${results.length} 个账号已检测，${normal} 个正常${bad ? `，${bad} 个异常` : ''}${unknown ? `，${unknown} 个台账未能核实` : ''}`
      publish({ notice: cancelled ? `已取消，完成 ${done}/${list.length}。`
        : `路由检测完成：${summary}${failed ? `，${failed} 个未完成` : ''}。` })
    }
    return !cancelled && failed === 0
  }

  /** 取消某个渠道正在进行的路由检测（界面上的「停止检测」）。 */
  function cancelRouteChecks(provider) { routeControllers.get(provider)?.abort() }

  function scopeOf(method, payload, channel) {
    if (AUTOMATION_METHODS.has(method)) return 'automation'
    if (method.includes('Model') || method.startsWith('model.')) return `models:${payload?.provider || channel}`
    if (method.includes('login') || method.includes('Login') || method === 'account.create' || method === 'login.poll') return `login:${channel}`
    if (payload?.accountId) return `account:${payload.accountId}`
    if (method.endsWith('setEnabled') || method.endsWith('setKey')) return `channel:${payload?.provider || channel}`
    return `channel:${channel}`
  }

  async function mutate(method, payload = {}, options = {}) {
    const channel = state.provider
    const scope = options.scope || scopeOf(method, payload, channel)
    // 同 scope 防重入；整页 loading 时不插队；不同 scope 可非阻塞并发（非独占）。
    if (disposed || state.loading || pending.has(scope)) return options.blocking === false ? null : false
    const known = !!payload.accountId && (state.accounts.some(a => a.id === payload.accountId)
      || !!providerById(state.provider)?.managedAccount?.(state, payload.accountId))
    if (payload.accountId && !['account.create', 'login.poll'].includes(method) && !known) {
      publish({ notice: '账号已变化，请刷新后重试。' }); return false
    }
    const account = typeof payload.accountId === 'string'
      ? state.accounts.find(entry => entry.id === payload.accountId) : undefined
    const targetProvider = typeof payload.provider === 'string' ? payload.provider
      : account?.provider || state.provider
    writeRevision++
    const controller = options.controller ?? new AbortController()
    writes.add(controller)
    // 长轮询登录（如 Loomy 短信人机验证）不能在等待用户操作时锁住整页：
    // 请求仍在后台进行，但不进入全局 busy；验证页、取消与其它设置保持可点。
    const release = options.blocking === false ? pending.enterNonBlocking(scope) : pending.enter(scope)
    publish({ notice: options.progress || '正在应用，请稍候…' })
    try {
      const result = await request(method, { provider: targetProvider, ...payload }, controller.signal)
      // 其他操作域可能在本次写入等待期间发起快照读取；提交前取到的值不能迟到覆盖写结果。
      writeRevision++
      try { await options.result?.(result, targetProvider) }
      catch (error) {
        if (!disposed && state.provider === channel) publish({ notice: typeof error?.message === 'string' && error.message ? error.message : '操作未完成，请刷新确认状态后重试。' })
        return false
      }
      if (!disposed && state.provider === channel) {
        let reloaded = null
        if (options.refresh !== false) reloaded = await load(channel, false, true)
        if (!disposed && state.provider === channel) {
          const done = typeof options.message === 'function' ? options.message(result) : options.message || '已应用。'
          publish({ notice: reloaded === false ? `${done}列表更新失败，显示上次结果。` : done })
        }
      }
      return options.returnResult === true ? result : true
    } catch (error) {
      if (!disposed && state.provider === channel) publish({ notice: controller.signal.aborted
        ? '请求已取消。' : safePublicErrorMessage(error?.message, options.failure || '操作失败。') })
      return controller.signal.aborted && options.blocking === false ? null : false
    } finally {
      writes.delete(controller)
      release()
      // 登录写已完成实时重载；立刻再读宿主快照可能拿到采集前的旧账号列表，
      // 把刚添加的账号覆盖掉。登录域只信任本次 live 重载。
      if (!disposed && sync.hasSnapshots() && !scope.startsWith('login:')) sync.readHostSnapshotsAfterWrite()
    }
  }

  async function planMutate(method, payload, options = {}) {
    const scope = options.scope || (method.includes('Model') ? `models:${PLAN_PROVIDER_ID}` : `channel:${PLAN_PROVIDER_ID}`)
    if (disposed || pending.has(scope) || state.loading || state.provider !== PLAN_PROVIDER_ID) return false
    const controller = options.controller ?? new AbortController()
    planRevision++
    writeRevision++
    planController?.abort()
    planController = null
    writes.add(controller)
    const release = pending.enter(scope)
    publish({ notice: options.progress || '正在应用商汤设置…' })
    try {
      const result = await request(method, { provider: PLAN_PROVIDER_ID, ...payload }, controller.signal)
      writeRevision++ // 与 mutate 一样，丢弃保存期间取到的旧快照。
      if (disposed || state.provider !== PLAN_PROVIDER_ID) return true
      if (options.result) {
        options.result(result)
        cache.persistCards(state)
        publish({ notice: typeof options.message === 'function' ? options.message(result) : options.message || '商汤设置已保存。' })
      } else {
        const refreshed = await loadPlan(PLAN_PROVIDER_ID, true)
        if (!disposed && state.provider === PLAN_PROVIDER_ID) publish({ notice: refreshed ? options.message || '商汤设置已保存。' : '设置已保存，但模型目录读取未完成。' })
      }
      return true
    } catch {
      if (!disposed && state.provider === PLAN_PROVIDER_ID) publish({ notice: controller.signal.aborted ? '请求已取消。' : options.failure || '商汤设置保存失败。' })
      return false
    } finally {
      writes.delete(controller)
      release()
      if (!disposed && sync.hasSnapshots()) sync.readHostSnapshotsAfterWrite()
    }
  }

  const store = {
    getSnapshot: () => state,
    subscribe(listener) { listeners.add(listener); listener(state); return () => listeners.delete(listener) },
    isPending: scope => pending.has(scope),
    load,
    readHostSnapshots: () => sync.readHostSnapshots(),
    refreshSettings,
    refreshProviderModels,
    refreshChannel,
    refreshQuota,
    refreshLight,
    prefetchCards: () => sync.prefetchCards(),
    refreshModels(target) { return refreshCatalog(target) },
    autoRefreshModels() { return autoRefreshCatalog() },
    runRouteChecks,
    cancelRouteChecks,
    refreshRouteStatus,
    ...Object.assign({}, ...PROVIDERS.map(item => item.createActions?.({
      getState: () => state, isDisposed: () => disposed, hasSnapshots: () => sync.hasSnapshots(),
      request, publish, mutate, planMutate, loadManaged, loginUrlTimers, writes,
      runRouteChecks, cancelRouteChecks,
      persistCards: () => cache.persistCards(state),
      rememberChannel: target => cache.rememberChannel(target, state),
    }))),
    message(notice) { publish({ notice }) },
    clearGlobalSettingsNotice() { publish({ globalSettingsNotice: '' }) },
    async setAutomationConfig(patch, { globalNotice = false } = {}) {
      if (disposed || pending.has('automation')) return false
      const noticeKey = globalNotice ? 'globalSettingsNotice' : 'notice'
      const controller = new AbortController()
      writes.add(controller)
      const release = pending.enter('automation')
      writeRevision++
      if (globalNotice) publish({ globalSettingsNotice: '' })
      try {
        const value = await request('automation.setConfig', patch, controller.signal)
        if (!disposed) {
          // 保存期间开始的读取也可能带着写入前的快照。
          writeRevision++
          const next = automationFrom(value)
          publish({ ...(next ? { automation: next } : {}), [noticeKey]: globalNotice ? '全局设置已保存。' : '自动化设置已保存。' })
        }
        return true
      } catch {
        if (!disposed) publish({ [noticeKey]: globalNotice ? '全局设置保存失败，请重试。' : '自动化设置保存失败。' })
        return false
      } finally {
        writes.delete(controller)
        release()
        // 释放锁之后再重读（持锁时 busy 为真，读回来会被当作写期间的旧读丢弃）。
        if (!disposed && sync.hasSnapshots()) sync.readHostSnapshotsAfterWrite()
      }
    },
    queryAutomationTask(targetProvider, mode, accountId) {
      return store.runAutomationTask(targetProvider, mode, accountId, true)
    },
    async runAutomationTask(targetProvider, mode = 'claimRewards', accountId, querying = false) {
      const target = targetProvider || state.provider
      const scope = taskScope(target, mode)
      if (disposed || pending.has(scope)) return false
      const controller = new AbortController()
      writes.add(controller)
      const release = pending.enter(scope)
      writeRevision++
      publish({ notice: querying ? '正在查询状态…' : mode === 'completeTasks' ? '正在执行任务…' : '正在领取奖励…' })
      try {
        const value = await request(querying ? 'automation.query' : 'automation.run', { provider: target, mode, ...(accountId ? { accountId } : {}) }, controller.signal)
        // 与 mutate / setAutomationConfig 同口径：执行期间发起的快照读取可能带着执行前的状态，
        // 成功后再递增一次写版本，让那些旧读作废。
        writeRevision++
        if (!disposed && state.provider === target) publish({ notice: taskMessage(value, mode, querying) })
        return true
      } catch {
        if (!disposed && state.provider === target) publish({ notice: querying ? '状态查询未完成。' : mode === 'completeTasks' ? '任务执行未完成。' : '奖励领取未完成。' })
        return false
      } finally {
        writes.delete(controller)
        release()
        // 重读必须在释放锁之后：持锁期间 state.busy 为真，读回来会被判成「写操作期间的旧读」丢弃。
        if (!disposed && sync.hasSnapshots()) sync.readHostSnapshotsAfterWrite()
      }
    },
    select(accountId) {
      if (state.accounts.some(a => a.id === accountId)) publish({ selected: accountId, pendingDelete: null })
    },
    save(accountId, nickname, enabled) {
      if (typeof nickname !== 'string' || !nickname.trim() || [...nickname.trim()].length > 80 || typeof enabled !== 'boolean') {
        publish({ notice: '请填写 1–80 个字的账号备注。' }); return Promise.resolve(false)
      }
      return mutate('account.update', { accountId, patch: { nickname: nickname.trim(), enabled } }, { message: '账号设置已保存。' })
    },
    accountAction(method, accountId) {
      if (!['account.refresh', 'account.reset', 'account.retest'].includes(method)) return Promise.resolve(false)
      const message = { 'account.refresh': '账号凭据已刷新。', 'account.reset': '限流标记已重置。', 'account.retest': '限流已重测。' }[method]
      return mutate(method, { accountId }, { message })
    },
    prioritize(accountId) {
      const account = state.accounts.find(a => a.id === accountId)
      if (!account) return Promise.resolve(false)
      return mutate('account.reorder', { provider: account.provider || state.provider,
        orderedIds: [accountId, ...state.accounts.filter(a => a.id !== accountId).map(a => a.id)] }, { message: '已设为优先账号。' })
    },
    requestDelete(accountId) {
      const account = state.accounts.find(a => a.id === accountId)
      const managed = providerById(state.provider)?.managedAccount?.(state, accountId)
      if (account || managed) publish({ pendingDelete: { accountId, nickname: account?.nickname ?? managed.name,
        provider: account?.provider || state.provider, nonce: ++confirmation } })
    },
    cancelDelete() { publish({ pendingDelete: null }) },
    confirmDelete(target) {
      const pendingDel = state.pendingDelete
      if (!pendingDel || !target || target.nonce !== pendingDel.nonce || target.accountId !== pendingDel.accountId || target.provider !== pendingDel.provider || target.provider !== state.provider) {
        publish({ notice: '删除确认已失效，请重新选择账号。' }); return Promise.resolve(false)
      }
      publish({ pendingDelete: null })
      const removeAction = providerById(target.provider)?.removeAction
      if (removeAction) return store[removeAction](target.accountId)
      return mutate('account.delete', { accountId: target.accountId }, { message: '账号已移除。' })
    },
    setEnabled(enabled, target) {
      const targetProvider = typeof target === 'string' && target ? target : state.provider
      return mutate('provider.setEnabled', { provider: targetProvider, enabled: enabled === true },
        { message: enabled === true ? '模型提供方已启用。' : '模型提供方已关闭。' })
    },
    toggleModel(key) {
      const model = state.models.find(m => m.key === key)
      if (!model) return Promise.resolve(false)
      return mutate(model.dead ? 'model.clearDead' : 'model.setDisabled',
        model.dead ? { provider: model.provider, modelId: model.id }
          : { provider: model.provider, modelId: model.id, disabled: !model.disabled },
        { message: model.dead ? '模型已恢复。' : '模型开关已保存。' })
    },
    setModels(disabled, target) {
      const targetProvider = typeof target === 'string' && target ? target : state.provider
      return mutate('model.setAllDisabled', { provider: targetProvider, disabled: disabled === true },
        { message: disabled === true ? '已禁用全部模型。' : '已启用全部模型。' })
    },
    resetModels(target) {
      const targetProvider = typeof target === 'string' && target ? target : state.provider
      return mutate('model.resetDefaults', { provider: targetProvider }, { message: '已恢复推荐模型。' })
    },
    setModelParams(key, patch, field) {
      const model = state.models.find(m => m.key === key)
      if (!model) return Promise.resolve(false)
      const channel = state.provider
      return mutate('model.setParams', { provider: model.provider, modelId: model.id, params: patch, ...(field ? { field } : {}) }, {
        refresh: false, message: '模型参数已保存。',
        result(value) {
          if (state.provider === channel) publish({ params: replaceProviderParams(state.params, value, model.provider) })
          if (state.provider === channel) cache.rememberChannel(channel, state)
        },
      })
    },
    balances() {
      if (sync.hasSnapshots()) return refreshSettings()
      balanceController?.abort()
      balanceController = null
      const ticket = ++balanceRevision
      return mutate('credits.balances', {}, { refresh: false, progress: '正在查询余额…', message: '余额已更新。',
        result(value, target) {
          if (state.provider !== target || ticket !== balanceRevision) return
          publish({ balances: balancesFrom(value) })
          cache.rememberChannel(target, state)
        },
      })
    },
    claim() {
      if (providerById(state.provider)?.caps?.dailyReward === false) return Promise.resolve(false)
      const target = state.provider
      return mutate('credits.claimAll', {}, { refresh: false, progress: '正在领取每日额度…', message: value => claimMessage(value, target),
        async result(_value, targetProvider) { if (state.provider === targetProvider) await refreshLatestBalances(targetProvider) } })
    },
    onboarding(accountId) {
      const target = typeof accountId === 'string' && accountId !== '' ? accountId : state.selected
      if (!target || !providerById(state.provider)?.caps?.onboarding) { publish({ notice: '请选择账号。' }); return Promise.resolve(false) }
      if (!state.accounts.some(a => a.id === target)) { publish({ notice: '账号已变化，请刷新后重试。' }); return Promise.resolve(false) }
      return store.runAutomationTask(state.provider, 'claimRewards', target)
    },
    startLogin() {
      const channel = state.provider
      const existing = loginFor(channel)
      if (existing) { publish({ login: existing, notice: '已有登录等待中，请继续完成。' }); return Promise.resolve(false) }
      const loginProvider = loginProviderOf(channel)
      return mutate('account.create', { provider: loginProvider }, { refresh: false, progress: '正在准备登录…', message: '登录地址已准备好，请点打开登录页面完成授权。',
        result(value) {
          if (typeof value?.accountId !== 'string') throw new Error('登录未准备好')
          const login = { accountId: value.accountId, url: safeLoginUrl(value.loginUrl), createdAt: Date.now() }
          logins.set(channel, login)
          if (state.provider === channel) publish({ login })
        },
      })
    },
    pollLogin() {
      const channel = state.provider
      const login = loginFor(channel)
      if (!login) { publish({ login: null, notice: '登录等待已结束，请重新添加账号。' }); return Promise.resolve(false) }
      let refreshed = null
      return mutate('login.poll', { provider: loginProviderOf(channel), accountId: login.accountId }, { refresh: false, progress: '正在检查登录…',
        message: value => !value?.done ? '尚未完成，请在登录页继续授权后再检查。'
          : !value.success ? '登录失败，请重新添加账号。'
            : refreshed === false ? '登录成功，但账号列表读取失败，请点「刷新」重试。'
              : '登录成功，账号列表已刷新。',
        async result(value) {
          if (!value?.done) return
          logins.delete(channel)
          if (state.provider !== channel) return
          publish({ login: null })
          // 登录写已成功，但宿主快照可能还没采集到新账号；仅这次重读取实时路径，
          // 首屏与普通写后读取仍继续优先宿主持久化快照。
          if (value.success) refreshed = await load(channel, false, true, { live: true })
        },
      })
    },
    forgetLogin() { logins.delete(state.provider); publish({ login: null, notice: '已结束等待；已打开的授权流程可能仍在进行。' }) },
    dispose() {
      if (disposed) return
      lifetime.abort()
      if (state.login?.provider) state = { ...state, login: null }
      disposed = true; revision++
      readController?.abort()
      balanceController?.abort(); balanceController = null
      sync.abort()
      stopPlanPolling()
      if (typeof clearTimeout === 'function') for (const id of loginUrlTimers) clearTimeout(id)
      loginUrlTimers.clear()
      for (const controller of writes) controller.abort()
      for (const controller of routeControllers.values()) controller.abort()
      routeControllers.clear()
      writes.clear(); listeners.clear(); logins.clear(); autoRefreshed.clear()
      pending.clear()
      cache.clear()
    },
  }
  return store
}
