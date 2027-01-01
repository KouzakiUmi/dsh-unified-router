// 设置页和输入栏共用上下文档位；本模块只依赖前面的契约与模型参数纯函数。
const CONTEXT_WINDOWS = Object.freeze([
  { label: '256K', tokens: 256_000, min: 245_000, max: 268_000, nativeMax: 262_144 },
  { label: '512K', tokens: 512_000, min: 500_000, max: 560_000, nativeMax: 524_288 },
  { label: '1M', tokens: 1_000_000, min: 950_000, max: 1_100_000, nativeMax: 1_048_576 },
])

function matchesContextTier(value, tier) {
  return modelTokenValue(value) && (value === tier.tokens || Number.isFinite(tier.min) && value >= tier.min && value <= tier.max)
}

function contextWindowTiers(capacity, declared, exact) {
  if (Array.isArray(exact) && modelTokenValue(capacity)) {
    const sizes = exact.includes(capacity) ? exact : [capacity]
    return sizes.map(tokens => ({
      label: declared?.find(tier => tier.tokens === tokens)?.label
        ?? (tokens % 1_000_000 === 0 ? `${tokens / 1_000_000}M` : tokens % 1_000 === 0 ? `${tokens / 1_000}K` : tokens.toLocaleString('zh-CN')),
      tokens, restore: tokens === capacity,
    }))
  }
  const known = modelTokenValue(capacity)
  const table = Array.isArray(declared) && declared.length > 0
    ? declared.slice().sort((a, b) => a.tokens - b.tokens)
    : CONTEXT_WINDOWS
  const native = known && table.find(tier => capacity === tier.tokens
    || (capacity >= (tier.min ?? tier.tokens) && capacity <= (tier.nativeMax ?? tier.tokens)))
  return [
    ...table.slice(0, -1).filter(tier => known && capacity > (tier.nativeMax ?? tier.tokens)),
    { label: native?.label ?? '默认', tokens: known ? capacity : null, restore: true },
  ]
}

function moveContextFocus(event) {
  const buttons = Array.from(event.currentTarget.querySelectorAll('button[data-tier]:not(:disabled)'))
  const index = buttons.indexOf(event.target)
  if (index < 0) return
  const last = buttons.length - 1
  const next = { ArrowRight: (index + 1) % buttons.length, ArrowDown: (index + 1) % buttons.length,
    ArrowLeft: (index + last) % buttons.length, ArrowUp: (index + last) % buttons.length, Home: 0, End: last }[event.key]
  if (typeof next !== 'number') return
  event.preventDefault()
  buttons[next].focus()
}

const CONTEXT_HINT_LABELS = Object.freeze({ higher_usage: '用量较高' })

function ContextSegments({ capacity, override, reserve, disabled, busy, tiers: declared, exact, explicit = false, unavailable, hints, onChange }) {
  const tiers = contextWindowTiers(capacity, declared, exact)
  const custom = isCustomContext(override, tiers)
  const selectedTier = tiers.find(tier => tier.restore ? !modelTokenValue(override) || matchesContextTier(override, tier) : matchesContextTier(override, tier))
  const hint = selectedTier ? CONTEXT_HINT_LABELS[hints?.[String(selectedTier.tokens)]] : undefined
  const limitNote = modelTokenValue(reserve) && tiers.some(tier => modelTokenValue(tier.tokens) && tier.tokens <= reserve)
    ? `输出预留 ${formatTokens(reserve)}，部分档位需要更大的窗口` : undefined
  const segments = tiers.map(({ label, tokens, restore, min, max }) => {
    const selected = restore ? !modelTokenValue(override) || matchesContextTier(override, { tokens, min, max }) : matchesContextTier(override, { tokens, min, max })
    const conflict = modelTokenValue(reserve) && modelTokenValue(tokens) && tokens <= reserve
    const description = restore ? (label === '默认' ? '默认上下文' : `默认上下文 ${label}`) : `上下文 ${label}`
    const writable = !selected || !explicit && restore && modelTokenValue(override)
    return h('button', {
      key: label, type: 'button', className: 'eac-context-segment', 'aria-pressed': selected, 'data-tier': label,
      'aria-label': description, disabled: disabled || busy || conflict, 'aria-disabled': !writable || undefined,
      tabIndex: tiers.length === 1 && !writable ? -1 : undefined,
      title: conflict ? `输出预留 ${formatTokens(reserve)}，需要更大窗口`
        : tokens ? `${description} · ${tokens.toLocaleString('zh-CN')} tokens（输入与输出合计）` : description,
      onClick: event => { if (!disabled && !busy && !conflict && writable) onChange(!explicit && restore ? null : tokens, event) },
    }, label)
  })
  return h('span', { className: 'eac-context-control' },
    h('span', { className: 'eac-context-caption' }, '上下文'),
    custom ? h('span', { className: 'eac-context-note', title: `${override.toLocaleString('zh-CN')} tokens` }, unavailable ? '原档位不可用，请重选' : `自定义 ${formatTokens(override)}`) : null,
    h('span', { className: 'eac-context-tiers', role: 'group', 'aria-label': '上下文窗口',
      'aria-busy': busy || undefined, 'aria-description': limitNote, title: limitNote, onKeyDown: moveContextFocus }, ...segments),
    hint ? h('span', { className: 'eac-action-note eac-context-usage-hint', role: 'status' }, `${selectedTier.label} · ${hint}`) : null,
    limitNote ? h('span', { className: 'eac-action-note', role: 'status' }, limitNote) : null)
}

function isCustomContext(override, tiers) {
  return modelTokenValue(override) && !tiers.some(tier => matchesContextTier(override, tier))
}

function declaredContextView(model) {
  const capacity = model.defaultContextWindow ?? model.contextWindow ?? model.context
  const exact = modelContextOptions(model.contextOptions, capacity)
  if (!exact?.length && !Array.isArray(model.contextOptions)) return null
  const options = exact?.length ? exact : model.contextOptions.filter(n => Number.isSafeInteger(n) && n > 0 && n <= 10_000_000).sort((a, b) => a - b)
  if (!options.length) return null
  const saved = model.params?.contextWindow
  const unavailable = model.contextUnavailable === true && modelTokenValue(saved) && !options.includes(saved)
  return { capacity, exact: options, explicit: true, unavailable, hints: model.contextOptionHints,
    override: unavailable || options.includes(saved) ? saved : null }
}

function ContextWindowField(props) {
  return h('div', { className: 'eac-param-group' }, ContextSegments(props))
}
