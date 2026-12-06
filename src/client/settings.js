const LAST_PROVIDER_KEY = 'eac-unified-router-last-provider'

function rememberedProvider() {
  try {
    const saved = globalThis.localStorage?.getItem(LAST_PROVIDER_KEY) ?? globalThis.sessionStorage?.getItem(LAST_PROVIDER_KEY)
    if (allowed(saved)) return saved
  } catch { /* Storage unavailable. */ }
  return PROVIDERS[0].id
}

function tabKeys(event, index, ids, activate) {
  const last = ids.length - 1
  const next = {
    ArrowLeft: (index + last) % ids.length,
    ArrowRight: (index + 1) % ids.length,
    Home: 0,
    End: last,
  }[event.key]
  // 渠道选择器是自动换行的多列网格：只有左右键时，键盘用户要横穿整行才能到下一行。
  const vertical = event.key === 'ArrowDown' || event.key === 'ArrowUp'
  if (typeof next !== 'number' && !vertical) return
  event.preventDefault()
  const list = event.currentTarget.closest?.('[role="tablist"]') ?? event.currentTarget.parentElement
  const tabs = [...(list?.querySelectorAll?.('[role="tab"]') ?? [])]
  if (vertical) {
    const target = verticalNeighbor(event.currentTarget, tabs, event.key === 'ArrowDown' ? 1 : -1)
    if (!target) return
    target.focus?.()
    const at = tabs.indexOf(target)
    if (at >= 0 && at < ids.length) activate(ids[at])
    return
  }
  tabs[next]?.focus?.()
  activate(ids[next])
}

// 同一行里按列对齐找上下行的邻居：行由 offsetTop 判定，列取当前条目在本行内的序号。
// 布局不可测（离线测试桩没有几何信息）时返回 null，交给调用方什么都不做。
function verticalNeighbor(current, tabs, direction) {
  const top = current?.offsetTop
  if (typeof top !== 'number') return null
  const column = Math.max(0, tabs.filter(tab => tab.offsetTop === top).indexOf(current))
  const others = tabs.filter(tab => direction > 0 ? tab.offsetTop > top : tab.offsetTop < top)
  if (!others.length) return null
  const tops = others.map(tab => tab.offsetTop)
  const nextTop = direction > 0 ? Math.min(...tops) : Math.max(...tops)
  const line = tabs.filter(tab => tab.offsetTop === nextTop)
  return line[Math.min(column, line.length - 1)] ?? null
}

const panelsFor = id => {
  const available = providerById(id)?.panelIds
  return available ? SETTINGS_PANELS.filter(panel => available.includes(panel.id)) : SETTINGS_PANELS
}

function settingsNotice(text, dismiss) {
  return text ? h('div', { className: 'eac-notice', role: 'status', 'aria-live': 'polite' },
    h('p', null, text),
    h('button', { type: 'button', className: 'eac-notice-close', 'aria-label': '关闭提示', onClick: dismiss }, '×')) : null
}

export function Settings({ ctx }) {
  const storeRef = React.useRef(null)
  const [state, setState] = React.useState(() => restoredRouterState(rememberedProvider()))
  const [query, setQuery] = React.useState('')
  const [page, setPage] = React.useState(0)
  const [enabledFirst, setEnabledFirst] = React.useState(true)
  const [selection, setSelection] = React.useState({ provider: state.provider, panel: panelsFor(state.provider)[0].id })
  const [more, setMore] = React.useState({})
  const [accountDisplayOrder, updateAccountDisplayOrder] = React.useState(restoredAccountDisplayOrder)
  const setAccountDisplayOrder = (providerId, ids) => {
    const next = { ...accountDisplayOrder, [providerId]: accountOrderIds(ids) }
    updateAccountDisplayOrder(next)
    storeAccountDisplayOrder(next)
  }
  const [drafts, setDrafts] = React.useState({})
  const [editParams, setEditParams] = React.useState('')
  const [importOpen, setImportOpen] = React.useState('')
  const [smsOpen, setSmsOpen] = React.useState('')
  const [confirmKey, setConfirmKey] = React.useState('')
  const panels = panelsFor(state.provider)
  const panel = selection.provider === state.provider && panels.some(item => item.id === selection.panel) ? selection.panel : panels[0].id
  const setPanel = (tab, open) => {
    setSelection({ provider: state.provider, panel: tab })
    if (open) setMore(previous => ({ ...previous, [`${state.provider}:channel:${open}`]: true }))
  }
  React.useEffect(() => { if (typeof ctx.effect !== 'function') return installStyles() }, [ctx])
  React.useEffect(() => {
    const store = createRouterStore((method, payload, signal) =>
      ctx.connection.rpc.call('/api', 'unified-router', { method, payload }, signal), rememberedProvider())
    storeRef.current = store
    const unsubscribe = store.subscribe(setState)
    void store.load(rememberedProvider())
    void store.readHostSnapshots().then(found => { if (!found) void store.prefetchCards() })
    return () => { unsubscribe(); store.dispose(); if (storeRef.current === store) storeRef.current = null }
  }, [ctx])
  React.useEffect(() => { setQuery(''); setPage(0); setEditParams('') }, [state.provider])
  React.useEffect(() => {
    if (panel === 'models') void storeRef.current?.autoRefreshModels()
  }, [panel, state.provider, state.loading])
  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof globalThis.setInterval !== 'function') return
    let ticks = 0
    const tick = (backgroundOnly = false) => {
      if (document.hidden) return
      const store = storeRef.current
      void store?.refreshLight(backgroundOnly)
      if (!backgroundOnly) void store?.prefetchCards()
    }
    const timer = globalThis.setInterval(() => tick(++ticks % 12 !== 0), 5000)
    const onVisible = () => tick()
    document.addEventListener?.('visibilitychange', onVisible)
    globalThis.addEventListener?.('focus', onVisible)
    return () => {
      globalThis.clearInterval?.(timer)
      document.removeEventListener?.('visibilitychange', onVisible)
      globalThis.removeEventListener?.('focus', onVisible)
    }
  }, [])
  React.useEffect(() => {
    if (panel !== 'accounts' || !providerById(state.provider)?.caps?.routeCheck || typeof document === 'undefined'
      || typeof globalThis.setInterval !== 'function') return
    // Only read ephemeral host state while this tab is visible. No upstream IO.
    const tick = () => { if (!document.hidden) void storeRef.current?.refreshRouteStatus(state.provider) }
    tick()
    const timer = globalThis.setInterval(tick, 1_500)
    document.addEventListener?.('visibilitychange', tick)
    return () => { globalThis.clearInterval(timer); document.removeEventListener?.('visibilitychange', tick) }
  }, [panel, state.provider])
  const invoke = (method, ...args) => storeRef.current?.[method](...args)
  const act = (method, ...args) => {
    if (method === 'toggleParams') return setEditParams(previous => previous === args[0] ? '' : args[0])
    if (method === 'toggleMore') return setMore(previous => ({ ...previous, [args[0]]: !previous[args[0]] }))
    if (method === 'toggleImportForm') return setImportOpen(previous => previous === args[0] ? '' : (args[0] || ''))
    if (method === 'toggleSmsForm') return setSmsOpen(previous => previous === args[0] ? '' : (args[0] || ''))
    if (method === 'askConfirm') { setConfirmKey(args[0] ?? ''); return }
    void invoke(method, ...args)
  }
  // 二次确认的按钮停留在「确认…」状态 4 秒后自动恢复，避免误触残留。
  React.useEffect(() => {
    if (!confirmKey || typeof globalThis.setTimeout !== 'function') return
    const timer = globalThis.setTimeout(() => setConfirmKey(''), 4000)
    return () => { globalThis.clearTimeout?.(timer) }
  }, [confirmKey])
  function selectProvider(id) {
    try { globalThis.localStorage?.setItem(LAST_PROVIDER_KEY, id) } catch { /* Storage unavailable. */ }
    const next = panelsFor(id)
    // 目标渠道有同名分区时留在原分区：跨渠道对比账号时不必每次被弹回「模型」。
    setQuery(''); setPage(0); setEditParams(''); setImportOpen(''); setSmsOpen('')
    setSelection({ provider: id, panel: next.some(item => item.id === selection.panel) ? selection.panel : next[0].id })
    void invoke('load', id)
  }
  const provider = providerById(state.provider)
  const status = provider.statusFrom(state)
  const disabled = state.busy || state.loading
  const isPending = scope => !!(scope ? state.pending?.[scope] : state.busy)
  const toneFor = value => value?.tone ?? (value ? value.closed || value.accounts === 0 ? 'warn' : 'success' : undefined)
  const statusLabel = status?.label ?? (status ? status.closed ? '渠道已关闭'
    : status.accounts === 0 ? (status.totalAccounts > 0 ? '账号已停用' : '待添加账号') : '渠道运行中'
    : state.loading ? '读取中…' : '状态未知')
  const ui = { providerId: provider.id, invoke, act, disabled, isPending, loading: state.loading,
    failed: state.loadFailed || provider.snapshot?.failed(state), importOpen, smsOpen,
    query, setQuery, page, setPage, enabledFirst, setEnabledFirst, more, drafts, setDrafts, editParams, setPanel,
    accountDisplayOrder, setAccountDisplayOrder, confirmKey }
  const providerIds = PROVIDERS.map(item => item.id)
  return h('div', { className: 'eac-settings' },
    h('nav', { className: 'eac-provider-groups', role: 'tablist', 'aria-label': '选择渠道' },
      ...PROVIDER_GROUPS.map(group => h('div', { key: group.id, className: 'eac-provider-group', 'data-group': group.id },
        h('div', { className: 'eac-provider-group-title', 'aria-hidden': true }, group.title),
        h('div', { className: 'eac-providers' },
          ...group.providers.map(item => {
            const index = providerIds.indexOf(item.id)
            const value = item.statusFrom(state)
            const selected = state.provider === item.id
            // 标题可被渠道按状态改写（小浣熊统一模型模式去掉「体验版」后缀）。
            const title = item.titleFor ? item.titleFor(state) : item.title
            const metaText = value ? value.cardMeta ?? (value.closed ? '已关闭' : `${value.totalAccounts ?? value.accounts ?? '—'} 账号 · ${value.models ?? '—'} 模型`) : '待读取'
            return h('button', { key: item.id, id: `eac-provider-${item.id}`, type: 'button', role: 'tab', className: 'eac-provider',
              'aria-selected': selected, tabIndex: selected ? 0 : -1, 'aria-label': `切换到 ${title}`, 'aria-controls': 'eac-provider-workspace',
              // 卡片上的连接状态与数量必须对读屏可见（aria-label 会盖掉可见文字，用 describedby 补上）。
              'aria-describedby': `eac-provider-meta-${item.id}`,
              onClick: () => { if (!selected) selectProvider(item.id) },
              onKeyDown: event => tabKeys(event, index, providerIds, id => { if (id !== state.provider) selectProvider(id) }) },
              h('span', { className: 'eac-provider-name' }, title),
              h('span', { className: 'eac-provider-meta', id: `eac-provider-meta-${item.id}` },
                h('span', { className: 'eac-provider-dot', 'data-tone': toneFor(value), 'aria-hidden': 'true' }),
                metaText))
          }))))),
    GlobalSettingsPanel(state, ui, settingsNotice(state.globalSettingsNotice, () => act('clearGlobalSettingsNotice'))),
    h('div', { className: 'eac-workspace', 'data-panel': panel, role: 'tabpanel', id: 'eac-provider-workspace', 'aria-labelledby': `eac-provider-${state.provider}` },
      h('header', { className: 'eac-header' },
        h('h2', { className: 'eac-title' }, provider.titleFor ? provider.titleFor(state) : provider.title),
        h('div', { className: 'eac-header-actions' },
          h('span', { className: 'eac-status-chip', 'data-tone': toneFor(status) }, statusLabel),
          panel === 'models' ? null : button(
            isPending('channel-refresh:' + provider.id) ? '刷新中…' : '刷新',
            () => act('refreshChannel'), state.busy, { 'aria-label': channelSpec(provider.id)?.capabilities?.quota === false && provider.accountsOf ? '刷新渠道信息' : provider.panelIds ? '刷新渠道与用量' : '刷新账号与额度' }))),
      h('div', { className: 'eac-panels', role: 'tablist', 'aria-label': '设置分区' },
        ...panels.map((item, index) =>
          h('button', { key: item.id, id: `eac-tab-${item.id}`, type: 'button', role: 'tab', className: 'eac-panel-tab',
            'aria-selected': panel === item.id, tabIndex: panel === item.id ? 0 : -1, 'aria-controls': `eac-panel-${item.id}`,
            onKeyDown: event => tabKeys(event, index, panels.map(value => value.id), setPanel),
            onClick: () => setPanel(item.id) }, item.label))),
      h('div', { className: 'eac-panel-body', role: 'tabpanel', id: `eac-panel-${panel}`, 'aria-labelledby': `eac-tab-${panel}` },
        settingsNotice(state.notice, () => act('message', '')),
        renderSettingsPanel(panel, provider, state, ui)))
  )
}

export function apply(ctx) {
  if (typeof ctx.effect === 'function') ctx.effect(installStyles, 'unified-router: styles')
  ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'unified-router', order: 23, label: 'Unified Router', inject: () => ({ ctx }) }, Settings))
  registerContextPill(ctx)
  registerQuotaPill(ctx)
  registerImageToolViews(ctx)
}
