const LAST_PROVIDER_KEY = 'eac-unified-router-last-provider'
const GROUP_COLLAPSE_KEY = 'eac-unified-router-collapsed-groups-v1'
const SETTINGS_VIEW_TABS = [
  { id: 'channels', label: '渠道' },
  { id: 'extensions', label: '扩展功能' },
]
const SETTINGS_VIEW_KEY = 'eac-unified-router-settings-view-v1'

function restoredSettingsView() {
  try {
    const saved = globalThis.localStorage?.getItem(SETTINGS_VIEW_KEY)
    if (SETTINGS_VIEW_TABS.some(tab => tab.id === saved)) return saved
  } catch { /* Storage unavailable. */ }
  return SETTINGS_VIEW_TABS[0].id
}

function storeSettingsView(id) {
  try { globalThis.localStorage?.setItem(SETTINGS_VIEW_KEY, id) } catch { /* In-memory fallback. */ }
}

function rememberedProvider() {
  try {
    const saved = globalThis.localStorage?.getItem(LAST_PROVIDER_KEY) ?? globalThis.sessionStorage?.getItem(LAST_PROVIDER_KEY)
    if (allowed(saved)) return saved
  } catch { /* Storage unavailable. */ }
  return PROVIDERS[0].id
}

// 提供商分组（Agent / API）的折叠偏好独立于上次渠道：只存「组 id → 是否折叠」。
function restoredCollapsedGroups() {
  try {
    const parsed = JSON.parse(globalThis.localStorage?.getItem(GROUP_COLLAPSE_KEY) || '{}')
    if (!parsed || typeof parsed !== 'object') return {}
    return Object.fromEntries(Object.entries(parsed).filter(([, value]) => value === true || value === false))
  } catch { return {} }
}

function storeCollapsedGroups(groups) {
  try { globalThis.localStorage?.setItem(GROUP_COLLAPSE_KEY, JSON.stringify(groups)) } catch { /* 无存储时仅本次内存生效。 */ }
}

// 默认收起「非当前渠道所在」的组：手机窄屏 19 张卡全铺开要占近十行，收起另一组后
// 首屏只保留当前组。存储里出现过的组键覆盖对应默认；缺键（含首次使用）走默认，
// 因此 state 始终含全部组键，首次写回即为完整的 {agent,api}。
function initialCollapsedGroups(currentId) {
  const defaults = Object.fromEntries(PROVIDER_GROUPS.map(group =>
    [group.id, !group.providers.some(item => item.id === currentId)]))
  return { ...defaults, ...restoredCollapsedGroups() }
}

const groupIdOfProvider = id =>
  PROVIDER_GROUPS.find(group => group.providers.some(item => item.id === id))?.id ?? null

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
  const list = event.currentTarget.closest?.('[role="tablist"]') ?? event.currentTarget.parentElement
  const tabs = [...(list?.querySelectorAll?.('[role="tab"]') ?? [])]
  if (vertical) {
    const target = verticalNeighbor(event.currentTarget, tabs, event.key === 'ArrowDown' ? 1 : -1)
    if (!target) return
    event.preventDefault()
    target.focus?.()
    const at = tabs.indexOf(target)
    if (at >= 0 && at < ids.length) activate(ids[at])
    return
  }
  if (!tabs[next]) return
  event.preventDefault()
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

export function Settings({ ctx }) {
  const storeRef = React.useRef(null)
  const [state, setState] = React.useState(() => restoredRouterState(rememberedProvider()))
  const [view, setViewState] = React.useState(restoredSettingsView)
  const [extensionTab, setExtensionTabState] = React.useState(restoredExtensionTab)
  const [query, setQuery] = React.useState('')
  const [page, setPage] = React.useState(0)
  const [enabledFirst, setEnabledFirst] = React.useState(true)
  const [selection, setSelection] = React.useState({ provider: state.provider, panel: panelsFor(state.provider)[0].id })
  const [more, setMore] = React.useState({})
  const [accountDisplayOrder, updateAccountDisplayOrder] = React.useState(restoredAccountDisplayOrder)
  const accountDisplayOrderRef = React.useRef(accountDisplayOrder)
  accountDisplayOrderRef.current = accountDisplayOrder
  // 分组折叠偏好（Agent / API）。首屏默认只展开当前渠道所在组，其余组收起；
  // 一旦用户手动折叠 / 展开，选择就持久化并完全覆盖默认。
  const [collapsedGroups, setCollapsedGroupsState] = React.useState(() => initialCollapsedGroups(state.provider))
  const setAccountDisplayOrder = (providerId, ids) => {
    const next = { ...accountDisplayOrderRef.current, [providerId]: accountOrderIds(ids) }
    accountDisplayOrderRef.current = next
    updateAccountDisplayOrder(next)
    storeAccountDisplayOrder(next)
  }
  const isGroupCollapsed = groupId => {
    const override = collapsedGroups[groupId]
    return typeof override === 'boolean' ? override : groupId !== groupIdOfProvider(state.provider)
  }
  const setGroupCollapsed = (groupId, collapsed) => {
    const next = { ...collapsedGroups, [groupId]: collapsed }
    setCollapsedGroupsState(next)
    storeCollapsedGroups(next)
  }
  const toggleGroup = groupId => setGroupCollapsed(groupId, !isGroupCollapsed(groupId))
  const [editParams, setEditParams] = React.useState('')
  const [importOpen, setImportOpen] = React.useState('')
  const [smsOpen, setSmsOpen] = React.useState('')
  const [confirmKey, setConfirmKey] = React.useState('')
  // 账号「调整顺序」模式：开启后每行直接给出置顶 / 上移 / 下移，不必逐行展开。
  const [reorder, setReorder] = React.useState(false)
  const panels = panelsFor(state.provider)
  const panel = selection.provider === state.provider && panels.some(item => item.id === selection.panel) ? selection.panel : panels[0].id
  const setView = id => {
    if (!SETTINGS_VIEW_TABS.some(tab => tab.id === id)) return
    setViewState(id)
    storeSettingsView(id)
  }
  const showChannels = () => {
    setView('channels')
    globalThis.document?.getElementById?.('eac-settings-tab-channels')?.focus?.()
  }
  const setExtensionTab = id => {
    if (!EXTENSION_TABS.some(tab => tab.id === id)) return
    setExtensionTabState(id)
    storeExtensionTab(id)
  }
  const setPanel = (tab, open) => {
    setSelection({ provider: state.provider, panel: tab })
    if (open) setMore(previous => ({ ...previous, [`${state.provider}:channel:${open}`]: true }))
  }
  React.useEffect(() => { if (typeof ctx.effect !== 'function') return installStyles() }, [ctx])
  React.useEffect(() => {
    const store = createRouterStore(createRouterTransport(ctx), rememberedProvider())
    storeRef.current = store
    const unsubscribe = store.subscribe(setState)
    void store.load(rememberedProvider())
    void store.readHostSnapshots().then(found => { if (!found) void store.prefetchCards() })
    return () => { unsubscribe(); store.dispose(); if (storeRef.current === store) storeRef.current = null }
  }, [ctx])
  React.useEffect(() => { setQuery(''); setPage(0); setEditParams('') }, [state.provider])
  React.useEffect(() => {
    if (view === 'channels' && panel === 'models') void storeRef.current?.autoRefreshModels()
  }, [view, panel, state.provider, state.loading])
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
    if (view !== 'channels' || panel !== 'accounts' || !providerById(state.provider)?.caps?.routeCheck || typeof document === 'undefined'
      || typeof globalThis.setInterval !== 'function') return
    // Only read ephemeral host state while this tab is visible. No upstream IO.
    const tick = () => { if (!document.hidden) void storeRef.current?.refreshRouteStatus(state.provider) }
    tick()
    const timer = globalThis.setInterval(tick, 1_500)
    document.addEventListener?.('visibilitychange', tick)
    return () => { globalThis.clearInterval(timer); document.removeEventListener?.('visibilitychange', tick) }
  }, [view, panel, state.provider])
  const invoke = (method, ...args) => {
    const result = storeRef.current?.[method](...args)
    if (method === 'prioritize' && args[0] && result && typeof result.then === 'function') {
      const targetProvider = state.provider
      void result.then(ok => {
        if (ok === false) return
        const existing = accountDisplayOrderRef.current[targetProvider]
        if (Array.isArray(existing) && existing.length > 0) {
          setAccountDisplayOrder(targetProvider, [args[0], ...existing.filter(id => id !== args[0])])
        }
      })
    }
    return result
  }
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
  // 选中渠道后把工作区带回视野：渠道网格在窄屏是 9 行卡片，选完还要手动长滚才能看到内容。
  // 工作区已经在视野里（吸顶页头贴着顶部，或用户本来就在下面）时不动，避免点选时被拽走。
  function revealWorkspace() {
    if (typeof document === 'undefined' || typeof globalThis.setTimeout !== 'function') return
    globalThis.setTimeout(() => {
      const head = document.querySelector?.('.eac-workspace-head')
      if (!head?.scrollIntoView) return
      const top = head.getBoundingClientRect?.().top
      const height = globalThis.innerHeight || 0
      // 顶部在视口下半屏之外（还在网格里）才滚；吸顶时 top≈0，不动。
      if (typeof top === 'number' && height > 0 && top > height * 0.6) head.scrollIntoView({ block: 'start' })
    }, 0)
  }
  // 页头「切换渠道」：把渠道网格滚回视野并聚焦当前卡片（吸顶页头在任何位置都够得着）。
  function revealProviders() {
    // 当前卡片可能随所在组一起被手动收起：先展开它，否则 getElementById 拿到的是
    // hidden 节点，focus() 不会把它带进视野。
    ensureProviderGroupExpanded(state.provider)
    if (typeof document === 'undefined') return
    const grid = document.querySelector?.('.eac-provider-groups')
    grid?.scrollIntoView?.({ block: 'start' })
    // 状态更新后的重渲染在本事件之后；等一帧再聚焦，真实 DOM 里 hidden 已移除。
    const focusCard = () => document.getElementById?.(`eac-provider-${state.provider}`)?.focus?.({ preventScroll: true })
    if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(focusCard)
    else globalThis.setTimeout?.(focusCard, 0)
  }
  // 选中某渠道（卡片点击 / 方向键穿越）时，若其所在组处于折叠态就自动展开：
  // hidden 容器里的卡片不可点也不该被键盘穿越，自动展开保证选择动作始终可达。
  function ensureProviderGroupExpanded(id) {
    const groupId = groupIdOfProvider(id)
    if (groupId && isGroupCollapsed(groupId)) setGroupCollapsed(groupId, false)
  }
  function selectProvider(id) {
    ensureProviderGroupExpanded(id)
    try { globalThis.localStorage?.setItem(LAST_PROVIDER_KEY, id) } catch { /* Storage unavailable. */ }
    const next = panelsFor(id)
    // 目标渠道有同名分区时留在原分区：跨渠道对比账号时不必每次被弹回「模型」。
    setQuery(''); setPage(0); setEditParams(''); setImportOpen(''); setSmsOpen('')
    setReorder(false); setConfirmKey('')
    setSelection({ provider: id, panel: next.some(item => item.id === selection.panel) ? selection.panel : next[0].id })
    void invoke('load', id)
    revealWorkspace()
  }
  const provider = providerById(state.provider)
  const status = provider.statusFrom(state)
  const disabled = state.busy || state.loading
  const isPending = scope => !!(scope ? state.pending?.[scope] : state.busy)
  const toneFor = value => value?.tone ?? (value ? value.error ? 'error' : value.closed || value.accounts === 0 ? 'warn' : 'success' : undefined)
  const statusLabel = status?.label ?? (status ? status.closed ? '渠道已关闭'
    : status.accounts === 0 ? (status.totalAccounts > 0 ? '账号已停用' : '待添加账号') : '渠道运行中'
    : state.loading ? '读取中…' : '状态未知')
  const ui = { providerId: provider.id, invoke, act, disabled, isPending, loading: state.loading,
    failed: state.loadFailed || provider.snapshot?.failed(state), importOpen, smsOpen,
    query, setQuery, page, setPage, enabledFirst, setEnabledFirst, more, editParams, setPanel,
    accountDisplayOrder, setAccountDisplayOrder, confirmKey, reorder, setReorder }
  return h('div', { className: 'eac-settings' },
    h('div', { className: 'eac-settings-nav' },
      h('div', { className: 'eac-panels', role: 'tablist', 'aria-label': 'Unified Router 设置' },
        ...SETTINGS_VIEW_TABS.map((item, index) =>
          h('button', { key: item.id, id: `eac-settings-tab-${item.id}`, type: 'button', role: 'tab', className: 'eac-panel-tab',
            'aria-selected': view === item.id, tabIndex: view === item.id ? 0 : -1, 'aria-controls': `eac-settings-view-${item.id}`,
            onKeyDown: event => tabKeys(event, index, SETTINGS_VIEW_TABS.map(value => value.id), setView),
            onClick: () => setView(item.id) }, item.label)))),
    h('div', { className: 'eac-settings-view', id: 'eac-settings-view-channels', role: 'tabpanel', 'aria-labelledby': 'eac-settings-tab-channels',
      hidden: view !== 'channels' },
      view === 'channels'
        ? h(React.Fragment, null,
          h('nav', { className: 'eac-provider-groups', 'aria-label': '选择渠道' },
          ...PROVIDER_GROUPS.map(group => {
            const collapsed = isGroupCollapsed(group.id)
            const listId = `eac-provider-group-${group.id}-list`
            const groupHasActive = group.providers.some(item => item.id === state.provider)
            return h('div', { key: group.id, className: 'eac-provider-group', 'data-group': group.id },
              h('button', {
                type: 'button', className: 'eac-provider-group-title eac-provider-group-toggle',
                'aria-expanded': !collapsed, 'aria-controls': listId,
                onClick: () => toggleGroup(group.id),
              },
                h('span', { className: 'eac-provider-group-name' }, group.title),
                // 计数不标 aria-hidden：按钮可访问名即「Agent 8」，与可见文本一致（WCAG 2.5.3）。
                h('span', { className: 'eac-provider-group-count' }, String(group.providers.length)),
                groupHasActive
                  ? h('span', { className: 'eac-provider-group-current', title: '当前渠道所在分组', 'aria-hidden': 'true' })
                  : null,
                h('span', { className: 'eac-provider-group-chevron', 'aria-hidden': 'true' })),
              h('div', { id: listId, className: 'eac-providers', role: 'tablist', 'aria-label': `${group.title} 渠道`,
                hidden: collapsed ? true : undefined },
                ...group.providers.map(item => {
                  // 键盘漫游只在本组内循环：折叠后另一组的 tab 不在可见 tab 序列里。
                  const groupIndex = group.providers.findIndex(candidate => candidate.id === item.id)
                  const groupIds = group.providers.map(candidate => candidate.id)
                  const value = item.statusFrom(state)
                  const selected = state.provider === item.id
                  // 标题可被渠道按状态改写（小浣熊统一模型模式去掉「体验版」后缀）。
                  const title = item.titleFor ? item.titleFor(state) : item.title
                  const metaText = value ? value.cardMeta ?? (value.closed ? '已关闭' : `${value.totalAccounts ?? value.accounts ?? '—'} 账号 · ${value.models ?? '—'} 模型`) : '待读取'
                  return h('button', { key: item.id, id: `eac-provider-${item.id}`, type: 'button', role: 'tab', className: 'eac-provider',
                    'aria-selected': selected, tabIndex: selected || (!groupHasActive && groupIndex === 0) ? 0 : -1, 'aria-label': `切换到 ${title}`, 'aria-controls': 'eac-provider-workspace',
                    // 卡片上的连接状态与数量必须对读屏可见（aria-label 会盖掉可见文字，用 describedby 补上）。
                    'aria-describedby': `eac-provider-meta-${item.id}`,
                    onClick: () => { if (!selected) selectProvider(item.id) },
                    onKeyDown: event => tabKeys(event, groupIndex, groupIds, id => { if (id !== state.provider) selectProvider(id) }) },
                    h('span', { className: 'eac-provider-name' }, title),
                    h('span', { className: 'eac-provider-meta', id: `eac-provider-meta-${item.id}` },
                      h('span', { className: 'eac-provider-dot', 'data-tone': toneFor(value), 'aria-hidden': 'true' }),
                      metaText))
                })))
          })),
        h('div', { className: 'eac-workspace', 'data-panel': panel, role: 'tabpanel', id: 'eac-provider-workspace', 'aria-labelledby': `eac-provider-${state.provider}` },
          // 页头 + 分区 tab + 操作提示一起吸顶：滚到列表深处也能换分区、看提示、切渠道。
          h('div', { className: 'eac-workspace-head' },
            h('header', { className: 'eac-header' },
              h('h2', { className: 'eac-title' }, provider.titleFor ? provider.titleFor(state) : provider.title),
              h('div', { className: 'eac-header-actions' },
                h('span', { className: 'eac-status-chip', 'data-tone': toneFor(status) }, statusLabel),
                button('切换渠道', revealProviders, false, { 'aria-label': '切换渠道' }),
                // 页头只负责「重新采集渠道信息」；额度与目录的刷新留在各自分区，同一屏不出现两个同名按钮。
                panel === 'models' ? null : button(
                  isPending('channel-refresh:' + provider.id) ? '刷新中…' : '刷新渠道',
                  () => act('refreshChannel'), disabled, { 'aria-label': isPending('channel-refresh:' + provider.id) ? '正在刷新渠道'
                    : channelSpec(provider.id)?.capabilities?.quota === false && provider.accountsOf ? '刷新渠道信息' : provider.panelIds ? '刷新渠道与用量' : '刷新渠道与账号' }))),
            h('div', { className: 'eac-panels', role: 'tablist', 'aria-label': '设置分区' },
              ...panels.map((item, index) =>
                h('button', { key: item.id, id: `eac-tab-${item.id}`, type: 'button', role: 'tab', className: 'eac-panel-tab',
                  'aria-selected': panel === item.id, tabIndex: panel === item.id ? 0 : -1, 'aria-controls': `eac-panel-${item.id}`,
                  onKeyDown: event => tabKeys(event, index, panels.map(value => value.id), setPanel),
                  onClick: () => setPanel(item.id) }, item.label))),
            NoticeBar({ text: state.globalSettingsNotice || state.notice, onDismiss: () => { act('message', ''); act('clearGlobalSettingsNotice') } })),
          ...panels.map(item => h('div', {
            key: item.id, className: 'eac-panel-body', role: 'tabpanel', id: `eac-panel-${item.id}`,
            'aria-labelledby': `eac-tab-${item.id}`, hidden: panel !== item.id,
          }, item.id === panel ? renderSettingsPanel(item.id, provider, state, ui) : null))))
        : null),
    h('div', { className: 'eac-settings-view', id: 'eac-settings-view-extensions', role: 'tabpanel', 'aria-labelledby': 'eac-settings-tab-extensions',
      hidden: view !== 'extensions' },
      view === 'extensions'
        ? ExtensionsSettings({ state, ui, tab: extensionTab, setTab: setExtensionTab, onBack: showChannels })
        : null))
}

export function apply(ctx) {
  if (typeof ctx.effect === 'function') ctx.effect(installStyles, 'unified-router: styles')
  ctx.slots.inject('settings.section', () => {
    ctx.slots.register({ name: 'settings.section', id: 'unified-router', order: 23, label: 'Unified Router', inject: () => ({ ctx }) }, Settings)
  })
  registerContextPill(ctx)
  registerQuotaPill(ctx)
  registerImageToolViews(ctx)
  registerMediaToolViews(ctx)
}
