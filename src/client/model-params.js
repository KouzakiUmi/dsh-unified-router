// 模型参数纯计算：档位、摘要、输出上限与校验。UI 原语只负责渲染和提交。
export const EFFORT_LABELS = Object.freeze({
  none: '不思考', minimal: '极少', light: '轻', low: '低', medium: '中', high: '高', extra_high: '极高', xhigh: '极高', max: '最大',
  on: '开启', off: '关闭',
  level_1: '极少', level_2: '低', level_3: '中', level_4: '高', level_5: '最大',
})

export const OUTPUT_TIERS = Object.freeze([
  { tokens: 65_536, label: '64K', min: 60_000, max: 67_000 },
  { tokens: 131_072, label: '128K', min: 120_000, max: 135_000 },
  { tokens: 262_144, label: '256K', min: 245_000, max: 268_000 },
  { tokens: 393_216, label: '384K', min: 375_000, max: 405_000 },
  { tokens: 524_288, label: '512K', min: 500_000, max: 560_000 },
  { tokens: 1_048_576, label: '1M', min: 950_000, max: 1_100_000 },
])
const EXTRA_DISPLAY_TIERS = Object.freeze([
  { label: '128K', min: 120_000, max: 136_000 },
  { label: '256K', min: 245_000, max: 268_000 },
  { label: '32K', min: 30_000, max: 33_500 },
  { label: '16K', min: 15_000, max: 17_000 },
])

export function formatTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return String(n ?? '')
  for (const tier of [...OUTPUT_TIERS, ...EXTRA_DISPLAY_TIERS]) {
    if (n >= tier.min && n <= tier.max) return tier.label
  }
  if (n >= 950_000) return `${Math.round(n / 1_000_000 * 10) / 10}M`
  if (n >= 1024 && n % 1024 === 0) return `${n / 1024}K`
  if (n >= 1000 && n % 1000 === 0) return `${n / 1000}K`
  if (n >= 10_000) return `${Math.round(n / 1000)}K`
  return Number(n).toLocaleString('en-US')
}

export function formatContextTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return String(n ?? '')
  if (n >= 245_000 && n <= 262_144) return '256K'
  if (n >= 500_000 && n <= 524_288) return '512K'
  if (n >= 950_000 && n <= 1_100_000) return '1M'
  if (n >= 1000 && n % 1000 === 0) return `${n / 1000}K`
  if (n >= 10_000) return `${Math.round(n / 1000)}K`
  return Number(n).toLocaleString('en-US')
}

export function tiersUnder(all, ceiling, allowUnknown = false) {
  if (typeof ceiling !== 'number' || ceiling <= 0) return allowUnknown ? all : []
  const fitting = []
  let matchedCeiling = false
  for (const tier of all) {
    if (ceiling >= tier.min && ceiling <= tier.max) {
      fitting.push({ ...tier, tokens: ceiling })
      matchedCeiling = true
    } else if (tier.tokens <= ceiling) {
      fitting.push(tier)
    }
  }
  if (!matchedCeiling && ceiling > 0 && (!fitting.length || ceiling > fitting[fitting.length - 1].tokens * 1.15)) {
    fitting.push({ tokens: ceiling, label: formatTokens(ceiling), min: ceiling, max: ceiling })
  }
  return fitting.length > 0 ? fitting : [{ tokens: ceiling, label: formatTokens(ceiling), min: ceiling, max: ceiling }]
}

export function matchesTierValue(currentValue, tier) {
  const num = Number(currentValue)
  if (!Number.isFinite(num) || num <= 0) return false
  return num === tier.tokens || (num >= tier.min && num <= tier.max)
}

export function defaultParamSummary(model, outputLabel = '输出') {
  const parts = []
  if (model.contextWindow > 0) parts.push(`上下文 ${formatContextTokens(model.contextWindow)}`)
  if (model.defaultMaxTokens > 0) parts.push(`${outputLabel} ${formatTokens(model.defaultMaxTokens)}`)
  if (model.thinkingAutomatic) parts.push('思考 自动')
  else if (model.efforts.includes(model.defaultEffort)) {
    const label = model.thinkingToggle ? (model.defaultEffort === 'off' ? '关闭' : '开启') : (EFFORT_LABELS[model.defaultEffort] || model.defaultEffort)
    parts.push('思考 ' + label)
  }
  if (model.supportsImage === true) parts.push('支持图片')
  if (model.supportsImage === false) parts.push('仅文本输入')
  return parts.join(' · ')
}

export function baseModelSummary(model, outputLabel) {
  return defaultParamSummary({
    contextWindow: model.defaultContextWindow ?? (model.params.contextWindow == null ? model.contextWindow : null),
    defaultMaxTokens: model.defaultMaxOutputLength ?? (model.params.maxTokens == null ? model.maxOutputLength : null), efforts: model.thinkingLevels,
    defaultEffort: model.defaultEffort, supportsImage: model.defaultVision, thinkingToggle: model.thinkingToggle, thinkingAutomatic: model.thinkingAutomatic,
  }, outputLabel)
}

function modelOutputCeiling(model, providerId) {
  const provider = providerId || model?.provider || ''
  const hardCap = channelOutputHardCap(provider)
  const spec = officialModelSpec(model?.id, provider)
  // 默认预算与当前有效输出都不是目录能力；未声明上限时只采用官方规格或渠道硬顶。
  const declared = modelTokenValue(model?.maxOutput) ? model.maxOutput : null
  const ceiling = hardCap !== null ? Math.min(hardCap, declared || hardCap)
    : declared ?? (modelTokenValue(spec?.maxOutput) ? spec.maxOutput : null)
  return ceiling > 0 ? ceiling : null
}

export function outputTiersForModel(model, providerId) {
  const ceiling = modelOutputCeiling(model, providerId)
  if (!ceiling) return []
  const topTier = OUTPUT_TIERS[4]
  if (ceiling >= topTier.min) {
    return [
      OUTPUT_TIERS[0],
      OUTPUT_TIERS[1],
      OUTPUT_TIERS[2],
      { ...topTier, tokens: Math.min(ceiling, topTier.tokens) },
    ]
  }
  return tiersUnder(OUTPUT_TIERS.slice(0, 4), ceiling, true)
}

export function outputChoices(tiers, fallback) {
  const sameLabel = tiers.some(tier => matchesTierValue(fallback, tier))
  const standard = tiers.map(tier => matchesTierValue(fallback, tier) ? { ...tier, tokens: fallback, restore: true } : tier)
  return sameLabel ? standard : [{ label: fallback > 0 ? `默认（${formatTokens(fallback)}）` : '清除覆盖', tokens: fallback, restore: true }, ...standard]
}

export function outputConflicts(tokens, context) {
  return modelTokenValue(tokens) && modelTokenValue(context) && tokens >= context
}

export function paramSummary(value) {
  if (!value) return ''
  const parts = []
  if (modelTokenValue(value.contextWindow)) parts.push(`上下文 ${formatContextTokens(value.contextWindow)}`)
  if (modelTokenValue(value.maxTokens)) parts.push(`输出 ${formatTokens(value.maxTokens)}`)
  if (value.reasoningEffort) parts.push(`思考 ${EFFORT_LABELS[value.reasoningEffort] || value.reasoningEffort}`)
  if (typeof value.supportsImage === 'boolean') parts.push(value.supportsImage ? '图片开' : '图片关')
  return parts.join(' · ')
}
