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

export function registerContextPill(ctx) {
  if (typeof ctx.inject !== 'function') return
  const call = (method, payload, signal) => ctx.connection.rpc.call('/api', 'unified-router', { method, payload }, signal)
  ctx.inject(['modelDirectories'], scope => {
    scope.effect(() => scope.slots.inject('conversation.input.right', () => scope.slots.register({
      name: 'conversation.input.right', id: 'unified-router-context-tier', order: 8,
      inject: sessionId => ({ directory: scope.modelDirectories.directoryFor(sessionId).store, call, sessionId }),
    }, ContextTierPill)), 'unified-router: context tier pill')
  })
}
