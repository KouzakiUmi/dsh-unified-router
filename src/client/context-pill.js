// 设置页和输入栏共用档位逻辑，外观与键盘交互沿用 OpenDesign CoRouter。
// CoRouter / KXY 的来源与原 MIT 许可见 lib/third-party-licenses/README.md。
// 会话快捷档位只读宿主快照，只写上下文，不覆盖同模型其它参数。
const CONTEXT_RPC = Object.freeze({
  pack: ['model.list', 'model.setParams'],
  plan: ['plan.snapshot', 'plan.setModelParams'],
  workbuddy: ['workbuddy.models', 'workbuddy.setModelParams'],
  apikey: ['apikey.snapshot', 'apikey.setModelParams'],
  managed: ['managed.models', 'managed.setModelParams'],
})

function pillKindFor(provider) {
  if (channelSpec(provider)?.capabilities?.models === false) return null
  if (packAllowed(provider)) return 'pack'
  if (provider === PLAN_PROVIDER_ID) return 'plan'
  if (provider === WORKBUDDY_ID) return 'workbuddy'
  const methods = providerById(provider)?.snapshot?.methods
  if (methods?.includes('apikey.snapshot')) return 'apikey'
  if (methods?.includes('managed.snapshot')) return 'managed'
  return null
}

async function readContextPill(call, kind, provider, modelId, signal) {
  const [resource] = CONTEXT_RPC[kind]
  const [catalog, params] = await Promise.all([
    call(resource, { provider, snapshot: true }, signal),
    kind === 'pack' ? call('model.params', { provider }, signal) : null,
  ])
  if (catalog?.ok !== true || (kind === 'pack' && params?.ok !== true)) throw new Error('模型参数读取失败')
  if (kind === 'pack' && params.value?.contextQuickWrite !== true) return null
  const rows = catalog.value?.models
  if (!Array.isArray(rows)) throw new Error('模型目录待读取')
  const row = rows.find(entry => entry?.id === modelId)
  if (!row) return null
  // TRAE 支持 Max 的模型：上下文大小由 Max 模式开关唯一决定（常规档 / Max 档），
  // 不再渲染上下文档位药丸，避免和 Max 模式药丸重复。
  if (row.maxModeCapable === true) return null
  if (channelSpec(provider)?.capabilities?.modelParams === 'context-only') return declaredContextView(row)
  const options = (kind === 'pack' ? params.value?.params?.[modelId] : row.params) ?? {}
  const declared = kind === 'pack' ? row.contextWindow : row.defaultContextWindow ?? row.contextWindow
  const capacity = modelTokenValue(declared) ? declared : null
  const reserve = options.maxTokens ?? row.defaultMaxOutputLength ?? row.defaultMaxTokens ?? row.maxOutputLength
  const exact = modelContextOptions(row.contextOptions, capacity)
  // defaultValue 不在可选档位中时仍显示可选档位（上游默认上下文可能随版本漂移），
  // 让用户能重选；没有 contextOptions 才返回 null。
  const options2 = exact?.length ? exact : (Array.isArray(row.contextOptions) ? row.contextOptions.filter(n => Number.isSafeInteger(n) && n > 0 && n <= 10_000_000).sort((a, b) => a - b) : [])
  const override = modelTokenValue(options.contextWindow) && (options2.length === 0 || options2.includes(options.contextWindow))
    ? options.contextWindow : null
  return { capacity, exact: options2.length ? options2 : null, tiers: exact === null ? undefined : providerCaps(provider)?.contextTiers, reserve: modelTokenValue(reserve) ? reserve : null, override }
}

function ContextTierControl({ call, kind, provider, modelId, selecting, directoryModels }) {
  const [view, setView] = React.useState(null)
  const [attempt, setAttempt] = React.useState(0)
  const [readError, setReadError] = React.useState(false)
  const [feedback, setFeedback] = React.useState(null)
  const [pending, setPending] = React.useState(undefined)
  const busy = pending !== undefined
  const writer = React.useRef(null)
  const section = React.useRef(null)
  const restoreFocus = React.useRef(null)
  React.useEffect(() => () => writer.current?.abort(), [])
  React.useEffect(() => {
    if (busy || selecting || !restoreFocus.current) return
    const target = restoreFocus.current
    restoreFocus.current = null
    const root = section.current
    const doc = root?.ownerDocument
    if (doc && (doc.activeElement === doc.body || root.contains(doc.activeElement))) target.focus()
  }, [busy, selecting])
  React.useEffect(() => {
    const operation = new AbortController()
    void readContextPill(call, kind, provider, modelId, operation.signal).then(next => {
      if (!operation.signal.aborted && !writer.current) { setView(next); setReadError(false) }
    }, () => { if (!operation.signal.aborted && !writer.current) setReadError(true) })
    return () => operation.abort()
  }, [call, kind, provider, modelId, attempt, directoryModels])

  const retry = () => { setReadError(false); setAttempt(n => n + 1) }

  const retryButton = readError ? h('button', { type: 'button', className: 'eac-context-retry', onClick: retry }, '重试读取模型信息') : null
  if (!view) return retryButton ? h('span', { className: 'eac-context-pill' }, retryButton) : null
  if (!view.capacity && view.override === null) return null
  const select = async (tokens, event) => {
    if (writer.current || busy || selecting || view.override === tokens) return
    const target = event?.currentTarget
    if (target && target.ownerDocument?.activeElement === target) restoreFocus.current = target
    const operation = new AbortController()
    writer.current = operation
    const { signal } = operation
    setPending(tokens)
    setFeedback(null)
    try {
      const result = await call(CONTEXT_RPC[kind][1], {
        provider, modelId, params: { contextWindow: tokens },
        ...(kind === 'pack' ? { contextOnly: true } : {}),
      }, signal)
      if (signal.aborted) return
      if (result?.ok !== true) throw new Error('模型参数保存失败')
      setView({ ...view, override: tokens, unavailable: false })
      setFeedback({ text: '上下文设置已保存' })
    } catch {
      if (!signal.aborted) setFeedback({ error: true, text: '保存失败 · 可重试' })
    } finally {
      writer.current = null
      if (!signal.aborted) setPending(undefined)
    }
  }
  const error = feedback?.error === true
  const shown = busy ? pending : view.override
  const custom = isCustomContext(shown, contextWindowTiers(view.capacity, view.tiers, view.exact))
  return h('span', { className: 'eac-context-pill', ref: section, 'data-disabled': busy || selecting,
    'data-error': error, 'data-error-message': error ? feedback.text : undefined,
    title: error ? feedback.text : custom ? `自定义 ${shown.toLocaleString('zh-CN')} tokens` : '此模型的上下文设置在会话间共享' },
    ContextSegments({ ...view, override: shown, busy, disabled: selecting, onChange: select }), retryButton,
    busy || feedback ? h('span', { className: 'eac-context-feedback', role: error ? 'alert' : 'status' },
      busy ? '正在保存上下文设置…' : feedback.text) : null)
}

function ContextTierPill({ directory, call, sessionId }) {
  const subscribe = React.useCallback(listener => directory.subscribe(listener), [directory])
  const getSnapshot = React.useCallback(() => directory.getSnapshot(), [directory])
  const state = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const provider = settingsChannelForRoute(state?.current?.provider)
  const modelId = state?.current?.model
  const kind = pillKindFor(provider)
  if (!kind || typeof modelId !== 'string' || !modelId) return null
  return h(ContextTierControl, {
    key: JSON.stringify([sessionId, provider, modelId]), call, kind, provider, modelId,
    selecting: state.status === 'selecting' || state.pending != null, directoryModels: state.groups,
  })
}

// ── 上下文药丸（TRAE 上下文扩展）：常规 / Max 两档，与其他渠道的档位药丸一致 ─────
// 只在当前模型由账号池渠道提供、且目录确认有 Max 档时出现；写 `maxMode` 单字段。
// 「跟随全局」不单列按钮：缺省选中由全局开关决定的生效档，点选写显式值。
async function readMaxModePill(call, provider, modelId, signal) {
  const [catalog, params, automation] = await Promise.all([
    call('model.list', { provider, snapshot: true }, signal),
    call('model.params', { provider }, signal),
    call('automation.status', {}, signal).catch(() => null),
  ])
  if (catalog?.ok !== true || params?.ok !== true) throw new Error('模型参数读取失败')
  const row = (catalog.value?.models ?? []).find(entry => entry?.id === modelId)
  if (row?.maxModeCapable !== true || !modelTokenValue(row.maxModeContextWindow)) return null
  if (automation?.ok === true && Array.isArray(automation.value?.maxModeProviders) && !automation.value.maxModeProviders.includes(provider)) return null
  const value = params.value?.params?.[modelId]?.maxMode
  return {
    value: typeof value === 'boolean' ? value : undefined,
    global: automation?.value?.config?.traeMaxMode !== false,
    maxContext: row.maxModeContextWindow, regularContext: row.regularContextWindow,
  }
}

function MaxModeControl({ call, provider, modelId, selecting, directoryModels }) {
  const [view, setView] = React.useState(null)
  const [pending, setPending] = React.useState(undefined)
  const [feedback, setFeedback] = React.useState(null)
  const writer = React.useRef(null)
  React.useEffect(() => () => writer.current?.abort(), [])
  React.useEffect(() => {
    const operation = new AbortController()
    void readMaxModePill(call, provider, modelId, operation.signal).then(next => {
      if (!operation.signal.aborted && !writer.current) setView(next)
    }, () => { if (!operation.signal.aborted && !writer.current) setView(null) })
    return () => operation.abort()
  }, [call, provider, modelId, directoryModels])
  if (!view) return null
  const busy = pending !== undefined
  const select = async next => {
    if (writer.current || busy || selecting) return
    const operation = new AbortController()
    writer.current = operation
    setPending(next)
    setFeedback(null)
    try {
      const result = await call('model.setParams', { provider, modelId, field: 'maxMode', params: { maxMode: next } }, operation.signal)
      if (operation.signal.aborted) return
      if (result?.ok !== true) throw new Error('模型参数保存失败')
      setView({ ...view, value: typeof next === 'boolean' ? next : undefined })
      setFeedback({ text: '上下文设置已保存' })
    } catch {
      if (!operation.signal.aborted) setFeedback({ error: true, text: '保存失败 · 可重试' })
    } finally {
      writer.current = null
      if (!operation.signal.aborted) setPending(undefined)
    }
  }
  const shown = busy ? (typeof pending === 'boolean' ? pending : undefined) : view.value
  const error = feedback?.error === true
  const segments = maxModeSegments({ ...view, value: shown }).map(item => h('button', {
    key: item.key, type: 'button', className: 'eac-context-segment', 'aria-pressed': item.pressed, 'data-tier': item.key,
    'aria-label': `Max 模式 ${item.title}`, title: item.title, disabled: busy || selecting,
    onClick: () => { if (!item.pressed) void select(item.value) },
  }, item.label))
  return h('span', { className: 'eac-context-pill', 'data-disabled': busy || selecting, 'data-error': error,
    'data-error-message': error ? feedback.text : undefined, title: error ? feedback.text : '此模型的上下文设置在会话间共享' },
    h('span', { className: 'eac-context-control' },
      h('span', { className: 'eac-context-caption' }, '上下文'),
      h('span', { className: 'eac-context-tiers', role: 'group', 'aria-label': '上下文窗口', onKeyDown: moveContextFocus }, ...segments)),
    busy || feedback ? h('span', { className: 'eac-context-feedback', role: error ? 'alert' : 'status' },
      busy ? '正在保存上下文设置…' : feedback.text) : null)
}

function MaxModePill({ directory, call, sessionId }) {
  const subscribe = React.useCallback(listener => directory.subscribe(listener), [directory])
  const getSnapshot = React.useCallback(() => directory.getSnapshot(), [directory])
  const state = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const provider = state?.current?.provider
  const modelId = state?.current?.model
  if (!provider || !providerCaps(provider)?.maxMode || pillKindFor(provider) !== 'pack' || typeof modelId !== 'string' || !modelId) return null
  return h(MaxModeControl, {
    key: JSON.stringify([sessionId, provider, modelId]), call, provider, modelId,
    selecting: state.status === 'selecting' || state.pending != null, directoryModels: state.groups,
  })
}

export function registerContextPill(ctx) {
  if (typeof ctx.inject !== 'function') return
  const call = (method, payload, signal) => ctx.connection.rpc.call('/api', 'unified-router', { method, payload }, signal)
  ctx.inject(['modelDirectories'], scope => {
    scope.effect(() => scope.slots.inject('conversation.input.right', () => scope.slots.register({
      name: 'conversation.input.right', id: 'unified-router-context-tier', order: 8,
      inject: sessionId => ({ directory: scope.modelDirectories.directoryFor(sessionId).store, call, sessionId }),
    }, ContextTierPill)), 'unified-router: context tier pill')
    scope.effect(() => scope.slots.inject('conversation.input.right', () => scope.slots.register({
      name: 'conversation.input.right', id: 'unified-router-max-mode', order: 9,
      inject: sessionId => ({ directory: scope.modelDirectories.directoryFor(sessionId).store, call, sessionId }),
    }, MaxModePill)), 'unified-router: max mode pill')
  })
}
