// 扩展功能区：集中管理 UR 自身的网页/媒体工具、自动化默认值、路由策略与数据推送。
// 账号、凭据、模型目录与渠道级自动化仍归渠道 Tab；本区不复制这些编辑器。
const EXTENSION_TABS = [
  { id: 'tools', label: '工具' },
  { id: 'automation', label: '自动化' },
  { id: 'routing', label: '路由' },
  { id: 'data', label: '数据' },
]
const EXTENSION_TAB_KEY = 'eac-unified-router-extensions-tab-v1'
const DEFAULT_DECISION_STATE = '用户反馈：套餐升级后发票金额不正确，请尽快核查。'
const DEFAULT_DECISION_QUESTIONS = '{"route":{"type":"choice","instructions":"这个请求应交给哪个团队？","criteria":{"billing":"账单与费用","technical":"技术支持"}},"urgent":{"type":"noul","instructions":"用户是否要求尽快处理？"}}'

function restoredExtensionTab() {
  try {
    const saved = globalThis.localStorage?.getItem(EXTENSION_TAB_KEY)
    if (EXTENSION_TABS.some(tab => tab.id === saved)) return saved
  } catch { /* Storage unavailable. */ }
  return EXTENSION_TABS[0].id
}

function storeExtensionTab(id) {
  try { globalThis.localStorage?.setItem(EXTENSION_TAB_KEY, id) } catch { /* In-memory fallback. */ }
}

function extensionTabKeys(event, index, activate) {
  const last = EXTENSION_TABS.length - 1
  const next = { ArrowLeft: (index + last) % EXTENSION_TABS.length, ArrowRight: (index + 1) % EXTENSION_TABS.length,
    Home: 0, End: last }[event.key]
  if (typeof next !== 'number') return
  event.preventDefault()
  activate(EXTENSION_TABS[next].id)
  globalThis.document?.getElementById?.(`eac-extension-tab-${EXTENSION_TABS[next].id}`)?.focus?.()
}

function extensionEmptyState(state, ui) {
  return EmptyState({
    loading: !state.automationFailed,
    failed: state.automationFailed,
    onRetry: () => ui.act('retryHostSnapshots'),
    disabled: ui.disabled,
    emptyText: '暂无可用配置。',
    loadingText: '正在读取扩展设置…',
  })
}

function formatDecisionUsage(usage) {
  if (!usage || typeof usage !== 'object') return ''
  const parts = []
  if (Number.isFinite(usage.input_tokens)) parts.push(`输入 ${displayNumber(usage.input_tokens)}`)
  if (Number.isFinite(usage.output_tokens)) parts.push(`输出 ${displayNumber(usage.output_tokens)}`)
  return parts.length ? `Token：${parts.join(' · ')}` : ''
}

function WebProviderTest({ entry, enabled, scope, result, ui }) {
  const [value, setValue] = React.useState('')
  const isFetch = entry.capability === 'fetch'
  const busy = ui.isPending(scope)
  const unavailable = !enabled || !entry.registered
  const locked = ui.disabled || busy || unavailable
  const submit = () => {
    if (!value.trim() || locked) return
    void ui.invoke('testWebProvider', entry.provider, entry.capability, isFetch ? { url: value.trim() } : { query: value.trim() })
  }
  const blockedNote = !enabled
    ? '该渠道网页能力未开启，请先在上方开启后再测试。'
    : !entry.registered ? '该渠道未配置可用的 API Key 或已登录账号，暂时不能测试。' : ''
  return h('form', { className: 'eac-stack-form', onSubmit: event => { event.preventDefault(); submit() } },
    h('label', { className: 'eac-field' },
      h('span', null, isFetch ? '测试网址' : '测试搜索词'),
      h('input', { className: 'eac-input', type: 'text', value, disabled: locked,
        placeholder: isFetch ? 'https://example.com' : '输入搜索词',
        onChange: event => setValue(event.target.value) })),
    h('div', { className: 'eac-form-actions' },
      primary(busy ? '正在测试…' : '测试', undefined, locked || !value.trim(), { type: 'submit' })),
    blockedNote ? h('span', { className: 'eac-action-note' }, blockedNote) : null,
    result ? h('div', { className: 'eac-test-result', 'data-tone': result.ok ? 'success' : 'error', role: result.ok ? 'status' : 'alert' },
      h('div', { className: 'eac-test-head' },
        h('strong', null, result.ok ? (isFetch ? '抓取成功' : '搜索成功') : '测试失败'),
        result.ok && Number.isSafeInteger(result.count)
          ? h('span', { className: 'eac-test-meta' }, isFetch ? `${displayNumber(result.count)} 字符` : `${displayNumber(result.count)} 条结果`) : null),
      h('p', { className: 'eac-muted' }, result.message)) : null)
}

function DecisionProviderTest({ entry, scope, result, ui }) {
  const [state, setState] = React.useState(DEFAULT_DECISION_STATE)
  const [questions, setQuestions] = React.useState(DEFAULT_DECISION_QUESTIONS)
  const [error, setError] = React.useState('')
  const busy = ui.isPending(scope)
  const locked = ui.disabled || busy || !entry.available
  const dirty = state !== DEFAULT_DECISION_STATE || questions !== DEFAULT_DECISION_QUESTIONS
  const submit = () => {
    if (locked || !state.trim()) return
    try {
      const parsed = JSON.parse(questions)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid')
      setError('')
      void ui.invoke('testDecisionProvider', entry.provider, { state: state.trim(), questions: parsed })
    } catch { setError('questions 必须是有效 JSON 对象。') }
  }
  const usageText = result?.ok ? formatDecisionUsage(result.usage) : ''
  const meta = result?.ok
    ? [Number.isFinite(result.latencyMs) ? `${Math.round(result.latencyMs)} ms` : '', usageText].filter(Boolean).join(' · ')
    : ''
  return h('form', { className: 'eac-stack-form', onSubmit: event => { event.preventDefault(); submit() } },
    h('p', { className: 'eac-params-note' }, `当前测试模型：${entry.model || '默认模型'}`),
    h('label', { className: 'eac-field' },
      h('span', null, '测试状态'),
      h('input', { className: 'eac-input', type: 'text', value: state, disabled: locked, onChange: event => setState(event.target.value) })),
    h('label', { className: 'eac-field' },
      h('span', null, '测试问题 JSON'),
      h('textarea', { className: 'eac-input eac-textarea', rows: 5, value: questions, disabled: locked,
        'aria-invalid': error ? 'true' : undefined,
        onChange: event => { setError(''); setQuestions(event.target.value) } })),
    error ? h('p', { className: 'eac-model-reason', role: 'alert' }, error) : null,
    h('div', { className: 'eac-form-actions' },
      primary(busy ? '正在测试…' : '测试', undefined, locked || !state.trim(), { type: 'submit' }),
      button('恢复示例', () => { setState(DEFAULT_DECISION_STATE); setQuestions(DEFAULT_DECISION_QUESTIONS); setError('') }, busy || !dirty)),
    !entry.enabled ? h('span', { className: 'eac-action-note' }, '该渠道结构化决策未开启。') : null,
    entry.enabled && !entry.hasKey ? h('span', { className: 'eac-action-note' }, '该渠道未配置可用的决策 API Key。') : null,
    result ? h('div', { className: 'eac-test-result', 'data-tone': result.ok ? 'success' : 'error', role: result.ok ? 'status' : 'alert' },
      h('div', { className: 'eac-test-head' },
        h('strong', null, result.ok ? `${result.provider || entry.provider}/${result.model || entry.model || '默认模型'}` : '测试失败'),
        meta ? h('span', { className: 'eac-test-meta' }, meta) : null),
      result.ok && result.answers
        ? h('pre', { className: 'eac-test-output' }, JSON.stringify(result.answers, null, 2))
        : h('p', { className: 'eac-muted' }, result.message)) : null)
}

function WebProvidersPanel(state, ui) {
  const entries = state.automation?.webProviders ?? []
  if (!entries.length) return h('div', { className: 'eac-empty' }, '尚未登记渠道网页提供方。')
  const config = state.automation?.config
  return ListBox({ children: entries.map(entry => {
    const field = entry.capability === 'fetch' ? 'webFetch' : 'webSearch'
    const title = providerById(entry.provider)?.title ?? entry.provider
    const row = channelAutomationRow({ id: entry.provider }, config, {
      id: `web-${entry.provider}-${entry.capability}`,
      name: `${title} · ${entry.capability === 'fetch' ? '网页获取' : '网页搜索'}`,
      field,
      actions: [],
    })
    const override = config?.providers?.[entry.provider]?.[field]
    const effectiveOn = typeof override === 'boolean' ? override : config?.[field] === true
    const key = `extensions:web:${entry.provider}:${entry.capability}`
    const result = state.extensionTests?.[`web:${entry.provider}:${entry.capability}`]
    const locked = ui.disabled || ui.loading || ui.isPending('automation')
    const meta = [
      row.meta ? h('span', { key: 'state' }, row.meta) : null,
      entry.id ? h('code', { key: 'id', className: 'eac-inline-id' }, entry.id) : null,
    ].filter(Boolean)
    return Row({
      key,
      name: row.name,
      meta: meta.length ? meta : undefined,
      tags: renderTags([entry.registered ? ['已注册', 'success'] : effectiveOn ? ['未配置', 'warn'] : ['未开启']]),
      controls: renderOptionTiers(row, ui, locked || row.disabled === true),
      moreLabel: '测试',
      expanded: ui.more[key] === true,
      onToggle: () => ui.act('toggleMore', key),
      detail: [h(WebProviderTest, { key: 'test', entry, enabled: effectiveOn, scope: key, result, ui })],
    })
  }) })
}

function DecisionProvidersPanel(state, ui) {
  const entries = state.automation?.decisionProviders ?? []
  if (!entries.length) return h('div', { className: 'eac-empty' }, '尚未登记结构化决策渠道。')
  const config = state.automation?.config
  return ListBox({ children: entries.map(entry => {
    const row = channelAutomationRow({ id: entry.provider }, config, {
      id: `decision-${entry.provider}`,
      name: entry.title || entry.provider,
      field: 'decision',
      actions: [],
    })
    const key = `extensions:decision:${entry.provider}`
    const result = state.extensionTests?.[`decision:${entry.provider}`]
    const locked = ui.disabled || ui.loading || ui.isPending('automation')
    const models = entry.models.includes(entry.model) ? entry.models : [entry.model, ...entry.models].filter(Boolean)
    const configuredModel = config?.providers?.[entry.provider]?.decisionModel
    const stateTag = entry.available ? ['可用', 'success'] : entry.enabled ? ['缺 Key', 'warn'] : ['未开启']
    const tags = configuredModel ? [stateTag, ['自定义模型', 'info']] : [stateTag]
    return Row({
      key,
      name: row.name,
      meta: row.meta,
      tags: renderTags(tags),
      controls: [
        ...renderOptionTiers(row, ui, locked || row.disabled === true),
        h('select', {
          key: 'model', className: 'eac-input eac-select', value: entry.model, disabled: locked || row.disabled === true,
          'aria-label': `${row.name} 决策模型`,
          onChange: event => ui.invoke('setAutomationConfig', {
            provider: entry.provider, decisionModel: event.target.value === '' ? null : event.target.value,
          }),
        },
          h('option', { key: 'default', value: '' }, '恢复默认'),
          ...models.map(model => h('option', { key: model, value: model }, model))),
      ],
      moreLabel: '测试',
      expanded: ui.more[key] === true,
      onToggle: () => ui.act('toggleMore', key),
      detail: [h(DecisionProviderTest, { key: 'test', entry, scope: key, result, ui })],
    })
  }) })
}

function WebProviderSelectRow({ capability, state, ui }) {
  const options = state.automation?.webProviderOptions?.[capability] ?? []
  const selected = state.automation?.webSelection?.[capability] ?? ''
  if (!options.length && !selected) return null
  const current = options.find(option => option.id === selected)
  const known = selected && !current
    ? (state.automation?.webProviders ?? []).find(entry => entry.id === selected && entry.capability === capability)
    : null
  const fallback = selected && !current
    ? known
      ? { id: selected, title: `${known.title || selected}（已停用或未配置）`, disabled: true }
      : { id: selected, title: `${selected}（未加载）` }
    : null
  const shown = fallback ? [...options, fallback] : options
  const title = capability === 'search' ? '网页搜索提供方' : '网页获取提供方'
  return Row({
    key: `extensions:web-select:${capability}`,
    name: title,
    meta: current?.title ?? (selected ? (known ? '当前已选提供方已停用或未配置' : '提供方未加载') : '自动选择'),
    controls: [h('select', {
      key: 'select', className: 'eac-input eac-select', value: selected, disabled: ui.disabled || ui.isPending(`extensions:web-select:${capability}`),
      'aria-label': title,
      onChange: event => ui.invoke('setWebProvider', capability, event.target.value),
    }, h('option', { key: '', value: '' }, '自动选择'), ...shown.map(option => h('option', {
      key: option.id, value: option.id, ...(option.disabled ? { disabled: true } : {}),
    }, option.title || option.id)))],
  })
}

function lockExtensionRows(rows, readError) {
  return readError === true ? rows.map(row => ({ ...row, disabled: true })) : rows
}

function ExtensionToolsPanel(state, ui) {
  const groups = buildGlobalSettingGroups(state)
  const readError = state.automation?.config?.readError === true
  const webEntries = state.automation?.webProviders ?? []
  const registeredWebCount = webEntries.filter(entry => entry.registered).length
  const decisionEntries = state.automation?.decisionProviders ?? []
  const readyDecisionCount = decisionEntries.filter(entry => entry.available).length
  const selectRows = [
    WebProviderSelectRow({ capability: 'search', state, ui }),
    WebProviderSelectRow({ capability: 'fetch', state, ui }),
  ].filter(Boolean)
  return [
    Section({
      key: 'tools',
      id: 'eac-extension-tools',
      title: '工具默认值',
      summary: '全局默认开关；渠道可单独覆盖或按能力授权',
      children: groups.tools.length
        ? renderSettingRows(lockExtensionRows(groups.tools, readError), ui, 'extensions:tools', 'automation')
        : extensionEmptyState(state, ui),
    }),
    selectRows.length ? Section({
      key: 'web-selection',
      id: 'eac-extension-web-selection',
      title: '默认网页提供方',
      summary: '与 DSH 官方网页设置共用同一配置',
      children: ListBox({ children: selectRows }),
    }) : null,
    Section({
      key: 'web-providers',
      id: 'eac-extension-web-providers',
      title: '渠道网页提供方',
      summary: webEntries.length ? `已注册 ${registeredWebCount} / ${webEntries.length} 项` : '暂无已登记提供方',
      children: WebProvidersPanel(state, ui),
    }),
    decisionEntries.length ? Section({
      key: 'decision-providers',
      id: 'eac-extension-decision',
      title: '结构化决策渠道',
      summary: `可用 ${readyDecisionCount} / ${decisionEntries.length} 个渠道 · 显式测试才出网`,
      children: DecisionProvidersPanel(state, ui),
    }) : null,
  ].filter(Boolean)
}

function ExtensionAutomationPanel(state, ui) {
  const groups = buildGlobalSettingGroups(state)
  const readError = state.automation?.config?.readError === true
  return [
    Section({
      key: 'automation',
      id: 'eac-extension-automation',
      title: '自动化默认值',
      summary: '适用于支持该功能且未单独设置的渠道',
      children: groups.defaults.length
        ? renderSettingRows(lockExtensionRows(groups.defaults, readError), ui, 'extensions:automation', 'automation')
        : extensionEmptyState(state, ui),
    }),
    groups.guardRows.length ? Section({
      key: 'cot',
      id: 'eac-extension-cot',
      title: '思考循环保护',
      children: renderSettingRows(lockExtensionRows(groups.guardRows, readError), ui, 'extensions:cot', 'automation'),
    }) : null,
  ].filter(Boolean)
}

function ExtensionRoutingPanel(state, ui) {
  const groups = buildGlobalSettingGroups(state)
  const readError = state.automation?.config?.readError === true
  return [
    Section({
      key: 'routing',
      id: 'eac-extension-routing',
      title: '选号策略',
      summary: '只重排已过滤候选，不新增账号',
      children: groups.routing.length
        ? renderSettingRows(lockExtensionRows(groups.routing, readError), ui, 'extensions:routing', 'automation')
        : extensionEmptyState(state, ui),
    }),
  ]
}

function ExtensionDataPanel(state, ui) {
  const groups = buildGlobalSettingGroups(state)
  const readError = state.automation?.config?.readError === true
  return [
    Section({
      key: 'data',
      id: 'eac-extension-data',
      title: '数据与同步',
      summary: '只读公开快照',
      children: groups.data.length
        ? renderSettingRows(lockExtensionRows(groups.data, readError), ui, 'extensions:data', 'automation')
        : extensionEmptyState(state, ui),
    }),
  ]
}

export function ExtensionsSettings({ state, ui, tab, setTab, onBack }) {
  const config = state.automation?.config
  const panelUi = { ...ui, loading: false, disabled: state.busy || config?.readError === true }
  const panel = tab === 'automation' ? ExtensionAutomationPanel(state, panelUi)
    : tab === 'routing' ? ExtensionRoutingPanel(state, panelUi)
      : tab === 'data' ? ExtensionDataPanel(state, panelUi) : ExtensionToolsPanel(state, panelUi)
  const toolRows = buildGlobalSettingGroups(state).tools
  const enabledCount = toolRows.filter(row => row.enabled === true).length
  const statusChip = state.automationFailed
    ? config ? { label: '显示上次结果', tone: 'warn' } : { label: '读取失败', tone: 'error' }
    : !config ? { label: '读取中…', tone: undefined }
      : config.readError ? { label: '配置读取失败', tone: 'error' }
        : { label: `已启用 ${enabledCount} / ${toolRows.length} 项工具`, tone: enabledCount > 0 ? 'success' : undefined }
  return h('div', { className: 'eac-extensions' },
    h('div', { className: 'eac-workspace', 'data-panel': tab },
      h('div', { className: 'eac-workspace-head' },
        h('header', { className: 'eac-header' },
          h('h2', { className: 'eac-title' }, '扩展功能'),
          h('div', { className: 'eac-header-actions' },
            h('span', { className: 'eac-status-chip', 'data-tone': statusChip.tone }, statusChip.label),
            state.automationFailed && config
              ? button('重试', () => ui.act('retryHostSnapshots'), state.busy, { 'aria-label': '重试读取扩展设置' })
              : null,
            button('返回渠道', onBack, false, { 'aria-label': '返回渠道' }))),
        h('div', { className: 'eac-panels', role: 'tablist', 'aria-label': '扩展功能分区' },
          ...EXTENSION_TABS.map((item, index) => h('button', {
            key: item.id, id: `eac-extension-tab-${item.id}`, type: 'button', role: 'tab', className: 'eac-panel-tab',
            'aria-selected': tab === item.id, tabIndex: tab === item.id ? 0 : -1, 'aria-controls': `eac-extension-panel-${item.id}`,
            onKeyDown: event => extensionTabKeys(event, index, setTab), onClick: () => setTab(item.id),
          }, item.label))),
        NoticeBar({ text: state.globalSettingsNotice || state.notice, onDismiss: () => { ui.act('message', ''); ui.act('clearGlobalSettingsNotice') } })),
      ...EXTENSION_TABS.map(item => h('div', {
        key: item.id, className: 'eac-panel-body', role: 'tabpanel', id: `eac-extension-panel-${item.id}`,
        'aria-labelledby': `eac-extension-tab-${item.id}`, hidden: tab !== item.id,
      }, item.id === tab
        ? [config?.readError ? h('p', { className: 'eac-model-reason', role: 'alert' }, '自动化配置读取失败，扩展写操作已暂停。请恢复配置后重试。') : null, ...panel]
        : null))))
}
