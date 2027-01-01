// Unified Router 设置页。通过 DSH 设置插槽显示，也可由 dsh-go 的 Web 设置岛承载。
// React useEffect cleanup follows react.dev/learn/synchronizing-with-effects.
// 本文件由 scripts/build.mjs 从 src/client/*.js 拼接生成，不要直接编辑。
window.__ModuleLoader__.load({
  id: 'dsh-unified-router',
  factory: require => {
    const React = require('react')
    const h = React.createElement
// ── src/client/../../lib/sensenova-params.js ──
const PLAN_COMPAT_FIELDS = Object.freeze({
  maxTokensField: ['max_tokens', 'max_completion_tokens'],
  supportsStore: null,
  supportsDeveloperRole: null,
  supportsUsageInStreaming: null,
  supportsReasoningEffort: null,
  requiresToolResultName: null,
  requiresAssistantAfterToolResult: null,
  requiresThinkingAsText: null,
  requiresReasoningContentOnAssistantMessages: null,
  supportsStrictMode: null,
  thinkingFormat: ['openai', 'deepseek', 'qwen', 'qwen-chat-template', 'zai'],
})

const PLAN_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const modelTokenValue = value => Number.isSafeInteger(value) && value > 0 && value <= 10_000_000

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validators = {
  maxTokens: modelTokenValue,
  contextWindow: modelTokenValue,
  supportsImage: value => typeof value === 'boolean',
  reasoningEffort: value => PLAN_EFFORTS.includes(value),
}

function compatValue(field, value) {
  if (!Object.hasOwn(PLAN_COMPAT_FIELDS, field)) return false
  const choices = PLAN_COMPAT_FIELDS[field]
  return choices ? choices.includes(value) : typeof value === 'boolean'
}

function normalizePlanParams(source) {
  if (!object(source)) return {}
  const result = Object.fromEntries(Object.entries(validators).flatMap(([field, valid]) =>
    Object.hasOwn(source, field) && (source[field] === null || valid(source[field])) ? [[field, source[field]]] : []))
  if (source.compat === null) result.compat = null
  else if (object(source.compat)) result.compat = Object.fromEntries(Object.entries(source.compat).filter(([field, value]) => compatValue(field, value)))
  return result
}

function validatePlanParams(source) {
  const params = normalizePlanParams(source)
  if (!object(source) || !Object.keys(source).length || Object.keys(source).length !== Object.keys(params).length ||
      object(source.compat) && Object.keys(params.compat).length !== Object.keys(source.compat).length) {
    throw new Error('模型参数无效')
  }
  return params
}

function normalizePlanParamMap(source) {
  return Object.fromEntries(Object.entries(source ?? {}).flatMap(([id, params]) =>
    id && id.length <= 256 && id.trim() === id && !['__hide_all__', '__proto__', 'constructor', 'prototype'].includes(id)
      && object(params) ? [[id, normalizePlanParams(params)]] : []))
}

// 自管目录、宿主预算和推理描述符共用这两个值。旧覆盖不重写原文件，但不能挤掉整个输入窗口。
function modelTokenBudget(params, defaults, hardCap = null) {
  const contextWindow = params.contextWindow > 1 ? params.contextWindow : Math.max(2, defaults.defaultContextWindow)
  const maxOutputLength = Math.min(params.maxTokens ?? defaults.defaultMaxOutputLength, hardCap ?? Infinity, contextWindow - 1)
  return { contextWindow, maxOutputLength }
}

function validateModelBudgetPatch(previous, patch, defaults, hardCap = null) {
  if (patch.maxTokens == null && patch.contextWindow == null) return
  const next = { ...previous, ...patch }
  const context = next.contextWindow ?? defaults.defaultContextWindow
  const output = Math.min(next.maxTokens ?? defaults.defaultMaxOutputLength, hardCap ?? Infinity)
  if (patch.maxTokens != null && hardCap !== null && patch.maxTokens > hardCap) throw new Error('输出上限超出渠道限制')
  if (context <= 1 || output >= context) throw new Error('输出上限须小于上下文窗口')
}

function applyPlanDescriptor(descriptor, params) {
  if (!params) return descriptor
  return {
    ...descriptor,
    ...(params.contextWindow != null ? { contextWindow: params.contextWindow } : {}),
    ...(params.supportsImage != null ? { input: params.supportsImage ? ['text', 'image'] : ['text'] } : {}),
    ...(params.compat ? { compat: { ...descriptor.compat, ...params.compat } } : {}),
  }
}

// ── src/client/../../lib/model-catalog.js ──
const modelBrands = {
  claude: 'Claude', deepseek: 'DeepSeek', doubao: 'Doubao', ernie: 'ERNIE', gemini: 'Gemini', glm: 'GLM',
  gpt: 'GPT', grok: 'Grok', hy: 'Hy', kimi: 'Kimi', llama: 'Llama', mimo: 'MiMo', minimax: 'MiniMax', qwen: 'Qwen',
  sensenova: 'SenseNova', spark: 'Spark', codebuddy: 'CodeBuddy', workbuddy: 'WorkBuddy',
  api: 'API', vl: 'VL', vllm: 'vLLM',
}

const modelAliases = new Map([
  ['qmodel_38max', 'Qwen 3.8 Max'], ['qmodel_latest', 'Qwen 4 Max'],
  ['qfmodel', 'Qwen 3.8 Flash'], ['dmodel', 'DeepSeek V4 Pro'], ['dfmodel', 'DeepSeek Flash'],
  ['gmodel', 'GLM 5.3'], ['gfmodel', 'GLM 5.3 Flash'], ['kmodel_latest', 'Kimi K3.1 Pro'],
  ['kmodel', 'Kimi K2.8 Preview'], ['mmodel', 'MiniMax M3.1 Flash'],
  ['hy4std', 'Hy4'], ['hy4flash', 'Hy4 Flash'], ['hy4flash-free', 'Hy4 Flash'],
  ['xopglm52', 'GLM 5.2'], ['xopglm51', 'GLM 5.1'],
  ['xopdsv4flash0731in', 'DeepSeek V4 Flash'], ['xdeepseek-flash-in', 'DeepSeek V4.1 Flash'],
  ['xopdeepseekv4pro0813', 'DeepSeek V4 Pro'], ['xopdeepseekv4pro', 'DeepSeek V4 Pro'],
])
const gluedBrands = /^(qwen|glm|gpt|llama|grok|gemini)(?=\d)/i

function readableModelName(id, name) {
  const source = (typeof name === 'string' && name.trim()) || (typeof id === 'string' && id.trim()) || ''
  const alias = modelAliases.get(source.toLowerCase())
  if (alias) return alias
  const repeatedId = source.endsWith(')') ? source.lastIndexOf(' (') : -1
  const label = repeatedId >= 0 && source.slice(repeatedId + 2, -1).toLowerCase() === id?.toLowerCase()
    ? source.slice(0, repeatedId) : source
  return label.split(/\s+/).map(part => {
    let slug = part
    // Provider-qualified IDs and Raccoon's subscription suffix only affect routing.
    if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(slug)) slug = slug.slice(slug.indexOf('/') + 1)
    slug = slug.replace(/^sn-(sensenova|qwen|glm|kimi|deepseek)(.*?)(?:-p)?$/i, '$1$2')
    if (/^[a-z0-9.]+(?:[-_][a-z0-9.]+)+$/i.test(slug) || gluedBrands.test(slug)) {
      return slug.replace(/(?<=\d)[-_](?=\d{1,2}(?:[-_]|$))/g, '.')
        .replace(gluedBrands, '$1 ')
        .split(/[-_ ]+/)
        .map(word => Object.hasOwn(modelBrands, word.toLowerCase()) ? modelBrands[word.toLowerCase()] : word[0].toUpperCase() + word.slice(1))
        .join(' ')
    }
    return Object.hasOwn(modelBrands, slug.toLowerCase()) ? modelBrands[slug.toLowerCase()] : slug
  }).join(' ')
}

// 默认输出预算的档位（按上下文级别，不按精确比例）：32K / 64K / 128K / 256K。
// 每级两个值：`ceiling` 是允许的最高档（不超过窗口 1/4，≥250K 档只在 1M 级出现），
// `budget` 是**默认**给的值（约 1/8 窗口的档位）—— 默认不取最大值，留出输入空间给压缩。
// 1M 级下限取 960K：960K 与 1M 属同一级别，不拆成两档。
const OUTPUT_TIER_TOKENS = Object.freeze([16_384, 32_768, 65_536, 131_072, 262_144])
const CONTEXT_OUTPUT_TIERS = Object.freeze([
  // 1M 级（含 960K）：上限 256K 档，默认 128K 档
  { from: 960_000, ceiling: OUTPUT_TIER_TOKENS[4], budget: OUTPUT_TIER_TOKENS[3] },
  { from: 512_000, ceiling: OUTPUT_TIER_TOKENS[3], budget: OUTPUT_TIER_TOKENS[2] },
  { from: 256_000, ceiling: OUTPUT_TIER_TOKENS[2], budget: OUTPUT_TIER_TOKENS[1] },
  { from: 128_000, ceiling: OUTPUT_TIER_TOKENS[1], budget: OUTPUT_TIER_TOKENS[0] },
])
// 128K 以下的小窗口：默认取 1/8，最高 8K 档。
const SMALL_CONTEXT_BUDGET = 8_192

/**
 * 输出预算的级别上限（用户显式配置时也不得超过）：不超过上下文窗口的四分之一。
 *
 * 档位化（而非精确除法）表达「级别」语义：128K → 32K、256K → 64K、512K → 128K，
 * 1M 级（960K 及更大）→ 256K（≥250K 档只在这一级）。上下文未知时返回 Infinity。
 */
function defaultOutputCeiling(context) {
  if (!Number.isSafeInteger(context) || context <= 0) return Infinity
  for (const tier of CONTEXT_OUTPUT_TIERS) if (context >= tier.from) return tier.ceiling
  // 128K 以下的窗口没有更低的档位：按 1/4 直接给，避免小窗口被输出占满。
  return Math.max(1, Math.floor(context / 4))
}

/**
 * 默认输出预算的合理值：同级别约为窗口 1/8 的档位。
 *
 * 默认不取上限，是因为输出预算会直接占住输入窗口（`contextWindow - 输出 - 压缩保留量`），
 * 默认值越大，可压缩空间越小、自动压缩越容易被触发。
 */
function defaultOutputBudget(context) {
  if (!Number.isSafeInteger(context) || context <= 0) return Infinity
  for (const tier of CONTEXT_OUTPUT_TIERS) if (context >= tier.from) return tier.budget
  return Math.min(SMALL_CONTEXT_BUDGET, Math.max(1, Math.floor(context / 8)))
}

function defaultModelOutputTokens(output, context) {
  const budget = defaultOutputBudget(context)
  const declared = Number.isSafeInteger(output) && output > 0 ? output : null
  if (declared !== null) return Math.min(declared, budget)
  // 上游没声明输出：按窗口级别给合理档；窗口未知时才落通用 32K。
  return Number.isSafeInteger(context) && context > 0 ? budget : OUTPUT_TIER_TOKENS[1]
}

/**
 * 渠道默认输出上限（设置页「默认输出上限」）的生效值。
 *
 * **只在上游没给输出规格时使用**：调用方必须先判断 `model.output`/`spec.maxOutput`
 * 是否为正数，只有都拿不到时才用这里。返回 `null` 表示本渠道没配置，调用方
 * 继续走 {@link defaultModelOutputTokens} 的通用推导。
 *
 * 结果永远不超过上下文窗口，也不超过该窗口级别的默认输出档
 * （见 {@link defaultOutputCeiling}：不超过窗口的 1/4，≥250K 档只在 1M 级启用）。
 */
function channelOutputBudget(configured, context) {
  if (!Number.isSafeInteger(configured) || configured <= 0) return null
  return Number.isSafeInteger(context) && context > 0 ? Math.min(configured, defaultOutputCeiling(context)) : configured
}

// 思考档位强度序（数值越大越强），只服务「挑默认档」这一件事。
// 序值与 `vendor/channel-pack/src/reasoning-ladder.ts` 的 `REASONING_EFFORT_RANK`
// 一致（那份负责网关翻译与出站映射，是强度语义的唯一权威）；这里额外登记
// 各家私有别名（`light` / `extra_high` / `level_N` / `on`），因为远端目录
// 直接下发这些名字，挑默认档时必须能认出它们的强度。
const THINKING_EFFORT_RANK = Object.freeze({
  off: 0, none: 0,
  minimal: 1, level_1: 1,
  light: 2,
  low: 3, level_2: 3,
  medium: 4, level_3: 4,
  high: 5, on: 5, level_4: 5,
  extra_high: 6,
  xhigh: 7, level_5: 7,
  max: 8,
  ultra: 9,
})

// 私有档位 id → DSH 规范档位名（与 reasoning-ladder 的 CANONICAL_EFFORT_ALIAS 同值）。
const THINKING_EFFORT_CANONICAL = Object.freeze({
  light: 'low', extra_high: 'xhigh', none: 'off', on: 'high',
  level_1: 'minimal', level_2: 'low', level_3: 'medium', level_4: 'high', level_5: 'xhigh',
})

// 「有效默认」的下限：medium。低于它的档位（off/minimal/low/light）不作为默认，
// 除非该模型**只**提供这些档位（能力受限时尊重能力，不编造更强的档）。
const EFFECTIVE_THINKING_RANK = 4
// 声明值不可用时的偏好序：先 preferred，再 medium → high → 更强档。
const STRONGER_THINKING_EFFORTS = Object.freeze(['medium', 'high', 'xhigh', 'max'])

function thinkingEffortRank(effort) {
  return Object.hasOwn(THINKING_EFFORT_RANK, effort) ? THINKING_EFFORT_RANK[effort] : undefined
}

function thinkingEffortCanonical(effort) {
  return Object.hasOwn(THINKING_EFFORT_CANONICAL, effort) ? THINKING_EFFORT_CANONICAL[effort] : effort
}

/**
 * 挑一个模型的**默认思考档**。
 *
 * 规则（顺序即优先级）：
 * 1. 声明值（上游 `default_reasoning_effort` / 兜底表值）可用且
 *    **不弱于 medium** → 原样保留（「有效中/高默认优先」；未登记强度的上游
 *    私有默认值同样保留 —— 认不出强度就不替它改）；
 * 2. 否则先试 `preferred`，再按 medium → high → xhigh → max 找该模型**真实
 *    支持**的更强档（不编造档位：返回的 id 一定在 `efforts` 里）；
 * 3. 没有规范档位可对（上游新造的名字）→ 取强度最高的已登记档；
 * 4. 只剩关闭档或完全认不出 → 有声明值就留着，否则第一项（尊重能力）。
 *
 * 为什么不允许默认落到 off/low/minimal：有渠道远端把 `low` 声明成默认、
 * Agnes 上游默认不思考、Raccoon 托管档位缺省时旧实现取最低思考档 —— 用户
 * 看到的现象都是「档位设置无效、模型不思考 / 想得太浅」。默认档必须落在
 * 中/高档，把「关掉思考」留给用户显式选择。
 * @param {readonly string[]} efforts - 该模型可选的档位 id（私有名或规范名）。
 * @param {string | undefined} declared - 上游/兜底/设置的声明默认档。
 * @param {string} [preferred] - 声明值不可用时优先尝试的档位（缺省 medium）。
 * @returns {string | undefined} 受支持的非空档位；没有可用档位时省略。
 */
function defaultModelEffort(efforts, declared, preferred = 'medium') {
  const list = Array.isArray(efforts) ? efforts.filter(e => typeof e === 'string' && e !== '' && e.trim() === e) : []
  if (list.length === 0) return undefined
  const declaredRank = thinkingEffortRank(declared)
  if (declared !== undefined && list.includes(declared)
      && (declaredRank === undefined || declaredRank >= EFFECTIVE_THINKING_RANK)) {
    return declared
  }
  for (const candidate of [preferred, ...STRONGER_THINKING_EFFORTS]) {
    const hit = list.find(effort => thinkingEffortCanonical(effort) === candidate)
    if (hit !== undefined) return hit
  }
  let strongest
  for (const effort of list) {
    const rank = thinkingEffortRank(effort)
    if (rank === undefined || rank === 0) continue
    if (strongest === undefined || rank > strongest.rank) strongest = { effort, rank }
  }
  if (strongest !== undefined) return strongest.effort
  if (declared !== undefined && list.includes(declared)) return declared
  return list[0]
}

// 目录可能在用户保存后变更。已失效的本地偏好不参与请求；显式保存的 off 仍然生效。
function effectiveModelEffort(efforts, saved, fallback) {
  return Array.isArray(efforts) && typeof saved === 'string' && saved !== '' && saved.trim() === saved && efforts.includes(saved)
    ? saved : fallback
}

function modelIdentity(value) {
  return value.toLowerCase()
    .replace(/^sn-(.*?)(?:-p)?$/, '$1')
    .replace(/^person-/, '')
    .replace(/-selected$/, '')
    .replace(/[._]+/g, '-')
    .replace(/-ga-(?=\d{4,8}$)/, '-')
    .replace(/^qwen(?=\d)/, 'qwen-')
    .replace(/^openpangu(?=\d)/, 'openpangu-')
    .replace(/^doubao-seed(?=-)/, 'seed')
}

// Only routing IDs can identify a model. Identical display names may be separate
// deployments, aliases or account tiers. Keep ambiguous aliases provider-scoped.
const catalogIdentities = {
  qodercn: {
    qmodel_38max: 'qwen-3-8-max', qfmodel: 'qwen-3-8-flash', qmodel_latest: 'qwen-4-max',
    dmodel: 'deepseek-v4-pro', dfmodel: 'deepseek-flash',
    gmodel: 'glm-5-3', gfmodel: 'glm-5-3-flash', gmodel_latest: 'glm-5-4', kmodel_latest: 'kimi-k3-1-pro',
    kmodel: 'kimi-k2-8-preview', mmodel: 'minimax-m3-1-flash',
  },
  trae: { 'deepseek-v4-pro-official': 'deepseek-v4-pro-0813' },
  workbuddy: { 'deepseek-v4-pro': 'deepseek-v4-pro-0813', 'kimi-k3-1': 'kimi-k3' },
  'sensenova-token-plan': { 'deepseek-flash': 'deepseek-v4-1-flash-1017' },
  // 蚂蚁数科：`deepseek-flash` 是未带日期的 V4.1 Flash 别名（显示名 DeepSeek-V4.1-Flash），
  // 与其它渠道同一口径；带日期的 1017 / 1214 由版本比较判新旧。
  antmaas: { 'deepseek-flash': 'deepseek-v4-1-flash-1017' },
  astudio: {
    xopglm52: 'glm-5-2',
    xopglm51: 'glm-5-1',
    // 上游 2026-11-30 起以 `zhipu/` 前缀发布 5.3 系列；不归一的话 `modelIdentity`
    // 认不出品牌前缀，「旧版」标记会漏掉 GLM-5.2 → 5.3 这一跳。
    'zhipu/glm-5.3': 'glm-5-3',
    'zhipu/glm-5.3-flash': 'glm-5-3-flash',
    xopdsv4flash0731in: 'deepseek-v4-flash-0731',
    xopdeepseekv4pro0813: 'deepseek-v4-pro-0813',
    xopdeepseekv4pro: 'deepseek-v4-pro-0813',
    'xdeepseek-flash-in': 'deepseek-v4-1-flash-1017',
  },
}

function catalogIdentity(id, provider) {
  const aliases = Object.hasOwn(catalogIdentities, provider) ? catalogIdentities[provider] : {}
  const lower = id.toLowerCase()
  if (Object.hasOwn(aliases, lower)) return aliases[lower]
  // Loomy 的日期快照省略了 `.1`，但命名规则明确属于 V4.1；按规则归一，
  // 不枚举具体日期，后续新版快照也自动走同一套版本比较。
  if (provider === 'loomy') {
    const dated = /^deepseek-v4-flash-(\d{4})$/.exec(lower)
    if (dated) return `deepseek-v4-1-flash-${dated[1]}`
  }
  return modelIdentity(id)
}

function stripReleaseSuffix(value) {
  return value.replace(/-(?:\d{4}|\d{6}|\d{8})$/, '')
}

function modelGeneration(value) {
  const match = /^(sensenova|deepseek|qwen|glm|kimi|minimax|mimo|claude|gemini|gpt|spark|seed|step|openpangu|agnes|lingsante|ling|llama|grok|gemma)[-_]?((?:opus|sonnet|haiku)[-_])?([kmvx]?)(\d+)(?:[.-](\d{1,2})(?!\d))?(?:[.-](\d{1,2})(?!\d))?(.*)$/i.exec(value)
  if (!match) return null
  const [, brand, series = '', prefix, major, minor, patch, tail] = match
  const release = /-(\d{4}|\d{6}|\d{8})$/.exec(tail)?.[1]
  const preview = /(?:^|-)preview(?:-|$)/.test(tail)
  const variant = tail.replace(/-(?:\d{4}|\d{6}|\d{8})$/, '').replace(/-preview$/, '')
  return { group: [brand.toLowerCase(), series.toLowerCase(), prefix.toLowerCase(), variant].join('/'),
    version: Number(major) * 10000 + Number(minor ?? 0) * 100 + Number(patch ?? 0),
    preview, release }
}

// Catalog-confirmed replacements where the new generation's name gained a tier.
// Global rules apply to every provider; `providerNamedSuccessors` entries only
// apply to that provider (the evidence is catalog-specific: e.g. TRAE's remote
// catalog still lists superseded ids like `qwen-3.5` alongside their successors).
const namedSuccessors = new Map([
  ['kimi-k2-7-code', 'kimi-k3-1-pro'],
  ['kimi-k2-8-preview', 'kimi-k3-1-pro'],
  ['kimi-k3', 'kimi-k3-1-pro'],
  ['minimax-m3', 'minimax-m3-1-flash'],
  ['deepseek-v4-flash', 'deepseek-v4-1-flash-1017'],
  ['deepseek-v4-1-flash', 'deepseek-v4-1-flash-1017'],
  ['qwen-3-7-plus', 'qwen-3-8-max'],
  ['agnes-2-5-pro-alpha', 'agnes-3-0-pro'],
  ['agnes-2-5-pro-beta', 'agnes-3-0-pro'],
  ['agnes-2-5-pro-theta', 'agnes-3-0-pro'],
  ['glm-5-2-sft-harmony', 'glm-5-3'],
])
const providerNamedSuccessors = {
  trae: new Map([
    ['deepseek-v3-1', 'deepseek-v4-1-flash'],
    ['seed-code', 'seed-2-1-turbo'],
    ['seed-2-0-code', 'seed-2-1-turbo'],
    ['doubao-2-0-mini', 'seed-2-1-turbo'],
    ['glm-5v-turbo', 'glm-5-3-flash'],
    ['qwen-3-5', 'qwen-4-max'],
    ['qwen-3-6-plus', 'qwen-3-8-max'],
    ['minimax-m2-7', 'minimax-m3-1-flash'],
    ['kimi-k2-6', 'kimi-k3-1-pro'],
  ]),
}

// 全平台已明确过时的老一代型号：即使单个渠道目录里没有同族新代，只要目录里还存在
// 其他现代推荐模型，也默认移出推荐（仍保留在目录中供手动启用，且绝不清空整个渠道）。
const obsoleteIdentities = new Set([
  'deepseek-v3', 'deepseek-v3-1', 'deepseek-v4-flash', 'deepseek-v4-pro',
  'glm-4-7', 'glm-5', 'glm-5-1', 'glm-5-2', 'glm-5-3', 'glm-5v-turbo', 'glm-5-2-sft-harmony',
  'kimi-k2-5', 'kimi-k2-6', 'kimi-k2-7-code', 'kimi-k2-8-preview', 'kimi-k3',
  'qwen-3-5', 'qwen-3-5-27b', 'qwen-3-6-plus', 'qwen-3-7-plus', 'qwen-3-8-flash',
  'qwen-coder-turbo', 'qwen-3-coder-plus', 'qwen-3-coder-flash', 'qwen-3-vl-plus',
  'minimax-m2-7', 'minimax-m3',
  'doubao-2-0-mini', 'seed-code', 'seed-2-0-code',
  'agnes-2-5-flash', 'agnes-2-5-pro', 'agnes-2-5-pro-alpha', 'agnes-2-5-pro-beta', 'agnes-2-5-pro-theta',
  // 蚂蚁数科 Ling 3.0 的两个领域变体：同代 Ling 3.2 已发布，旧代只标「旧版」不指特定后继。
  'ling-3-0-flash-fin', 'ling-3-0-flash-sante',
])

// 先比较真实版本，再比较预览状态与发布日期；无日期的基础型号天然早于
// 同代日期快照。命名后继只能在这个比较判为更新时补位，不能反向标旧版。
function isNewerGeneration(candidate, item) {
  if (!candidate || !item) return true
  if (!item.preview && candidate.preview) return false
  if (candidate.version !== item.version) return candidate.version > item.version
  if (Boolean(candidate.preview) !== Boolean(item.preview)) return !candidate.preview
  return Number(candidate.release ?? 0) > Number(item.release ?? 0)
}

function isNewerNamedSuccessor(item, targetName) {
  const target = modelGeneration(targetName)
  return !target || isNewerGeneration(target, item)
}

// `channel`（目录行可选字段，目前由 TRAE 的七功能通道声明）是自动换代的作用域：
// 同一模型名/版本号在不同通道是不同的部署（TRAE 的 solo_agent 与 chat_v3 各有一套），
// 不能让一个通道的新版本把另一个通道的现役模型判成旧版。人工策展的精确命名目标
// （如 `deepseek-v3-1 → deepseek-v4-1-flash`）仍允许跨通道命中；目标缺失时的
// 「同代最新快照」模糊回退只在同一通道内进行，避免漂移到别的通道的日期快照。
const scopeKey = (scope, name) => `${scope ?? ''}\u0000${name}`

function namedTargetId(targetName, groups, byName, byBase, scope) {
  const target = modelGeneration(targetName)
  // 无 channel 的目录（所有其它渠道）完全保留原算法优先级：先按代际找最新
  // 非 stale 候选，再退回精确/去后缀名命中，行为与引入 scope 前一致。
  if (scope === undefined) {
    if (!target) return byName.get(targetName)
    const candidates = (groups.get(target.group) ?? [])
      // 纯无 channel 目录（其它渠道）行为与原实现一致；混合目录里无通道行不
      // 跨入带通道的行（带通道的精确目标仍可由下面的 byName 命中）。
      .filter(item => item.scope === undefined && !item.stale && (!target.preview || item.preview))
      .sort((a, b) => b.version - a.version || Number(a.preview) - Number(b.preview)
        || (b.release ?? '').localeCompare(a.release ?? ''))
    return candidates[0]?.id ?? byName.get(targetName)
  }
  // 带 channel 的目录：人工策展的精确目标 id 优先（允许跨通道，如 code_reviewer
  // 的 V3.1 → solo_agent 的 v4.1-flash）；目标缺失时只在同一通道内找同代快照。
  const exact = byName.get(targetName)
  if (exact !== undefined) return exact
  if (target) {
    const targetBase = stripReleaseSuffix(targetName)
    const candidates = (groups.get(target.group) ?? [])
      // 模糊回退只接受**同代同族**（去日期后缀同名且版本号一致）：否则同 group 的
      // 旧代（如 V2 Flash）会因名字排序被当成 V3.1 的替代品。
      .filter(item => item.scope === scope && item.version === target.version
        && item.baseName === targetBase && !item.stale && (!target.preview || item.preview))
      .sort((a, b) => b.version - a.version || Number(a.preview) - Number(b.preview)
        || (b.release ?? '').localeCompare(a.release ?? ''))
    if (candidates[0] !== undefined) return candidates[0].id
  }
  return byBase.get(scopeKey(scope, targetName))
}

function modelSuccessors(models, provider) {
  const groups = new Map()
  const byName = new Map()
  const byBase = new Map()
  for (const model of models) {
    if (model.dead) continue
    const name = catalogIdentity(model.id, provider)
    const baseName = stripReleaseSuffix(name)
    const generation = modelGeneration(name)
    const scope = typeof model.channel === 'string' && model.channel.length > 0 ? model.channel : undefined
    if (!model.stale) {
      byName.set(name, model.id)
      const key = scopeKey(scope, baseName)
      if (!byBase.has(key)) byBase.set(key, model.id)
    }
    if (!generation) continue
    const group = groups.get(generation.group) ?? []
    group.push({ ...generation, id: model.id, name, baseName, stale: model.stale === true, scope })
    groups.set(generation.group, group)
  }
  const named = new Map(namedSuccessors)
  const scoped = Object.hasOwn(providerNamedSuccessors, provider) ? providerNamedSuccessors[provider] : undefined
  if (scoped) for (const [from, to] of scoped) named.set(from, to)
  const result = new Map()
  for (const group of groups.values()) {
    const sorted = group.sort((a, b) => b.version - a.version || Number(a.preview) - Number(b.preview)
      || (b.release ?? '').localeCompare(a.release ?? ''))
    for (const item of sorted) {
      const newer = sorted.find(candidate => candidate.scope === item.scope
        && !candidate.stale && (item.preview || !candidate.preview)
        && (candidate.version > item.version || candidate.version === item.version
          && (item.preview && !candidate.preview || candidate.release?.length === item.release?.length
            && candidate.release > item.release)))
      const namedTarget = named.get(item.name) ?? named.get(item.baseName)
      const namedReplacement = namedTarget && namedTarget !== item.name
        && isNewerNamedSuccessor(item, namedTarget)
        ? namedTargetId(namedTarget, groups, byName, byBase, item.scope) : undefined
      const replacement = newer?.id ?? namedReplacement
      if (replacement && replacement !== item.id) result.set(item.id, replacement)
    }
  }
  // Ungrouped ids (no version digits, e.g. `seed-code`) never enter a generation
  // group, so the named-successor pass above can never see them. Run the same
  // named lookup for every catalog entry not already marked older; a grouped
  // entry left unmarked simply gets the identical second lookup the group pass
  // would have produced, so nothing new can be excluded by it.
  for (const model of models) {
    if (model.dead || result.has(model.id)) continue
    const name = catalogIdentity(model.id, provider)
    const baseName = stripReleaseSuffix(name)
    const scope = typeof model.channel === 'string' && model.channel.length > 0 ? model.channel : undefined
    const namedTarget = named.get(name) ?? named.get(baseName)
    const replacement = namedTarget && namedTarget !== name
      && isNewerNamedSuccessor(modelGeneration(name), namedTarget)
      ? namedTargetId(namedTarget, groups, byName, byBase, scope) : undefined
    if (replacement && replacement !== model.id) result.set(model.id, replacement)
  }
  return result
}

// Comparable coding alternatives, backed by the dated evidence in MODEL-CURATION.md.
// These are directional comparisons for default selection, not a global model ranking.
const codingAlternatives = new Map([
  ['deepseek-v4-pro-0813', ['deepseek-v4-1-flash-1017', 'deepseek-v4-1-flash']],
  ['deepseek-v4-pro', ['deepseek-v4-1-flash-1017', 'deepseek-v4-1-flash', 'deepseek-flash']],
  ['glm-5-3', ['qwen-4-max', 'deepseek-v4-1-flash-1017', 'deepseek-v4-1-flash', 'glm-5-3-flash', 'mimo-v2-6-pro']],
  ['glm-5-3-flashx', ['glm-5-3-flash']],
  ['step-5-preview', ['deepseek-v4-1-flash-1017', 'glm-5-3', 'glm-5-3-flash', 'mimo-v2-6-pro']],
  ['kimi-k3-1-pro-highspeed', ['kimi-k3-1-pro']],
  ['mimo-v2-5', ['deepseek-v4-1-flash-1017', 'glm-5-3-flash']],
])

function modelMultiplier(model) {
  const label = model.rate?.label ?? model.rateBadge?.text?.zh
  if (label === '免费') return 0
  const rate = typeof model.rate === 'number' ? model.rate : model.rate?.multiplier
  if (rate >= 0 && Number.isFinite(rate)) return rate
  const multiplier = /^(?:参考 )?x(\d+(?:\.\d+)?)$/.exec(label ?? '')
  if (multiplier) return Number(multiplier[1])
  if (model.free === true || model.isFree === true) return 0
}

// The browser and all reset handlers use the same catalog and reasons. Compare
// only within a provider and against alternatives that survive the age filter.
function modelRecommendationExclusions(models, provider) {
  const older = modelSuccessors(models, provider)
  const exclusions = new Map()
  const candidates = []
  const aliveModels = models.filter(model => !model.dead)
  const obsolete = identity => obsoleteIdentities.has(identity)
    || (provider === 'qodercn' && /^qwen-3-8(?:-|$)/.test(identity))
  const hasModernSurvivor = aliveModels.some(model => {
    if (older.has(model.id) || model.stale) return false
    const identity = catalogIdentity(model.id, provider)
    const baseIdentity = stripReleaseSuffix(identity)
    return !obsolete(identity) && !obsolete(baseIdentity)
  })
  for (const model of aliveModels) {
    const identity = catalogIdentity(model.id, provider)
    const baseIdentity = stripReleaseSuffix(identity)
    if (older.has(model.id) || model.stale) {
      exclusions.set(model.id, { kind: 'older', alternative: older.get(model.id) })
      continue
    }
    if (hasModernSurvivor && (obsolete(identity) || obsolete(baseIdentity))) {
      exclusions.set(model.id, { kind: 'older', alternative: undefined })
      continue
    }
    const rate = modelMultiplier(model)
    const declaredContext = Object.hasOwn(model, 'context') ? model.context : model.defaultContextWindow ?? model.contextWindow
    // 目录未下发上下文窗口时，使用官方规格参与性价比比较。
    const context = declaredContext > 0 ? declaredContext : (officialModelSpec(model.id, provider)?.context ?? 0)
    if (rate !== undefined) candidates.push({
      id: model.id, identity, baseIdentity, rate, context,
      image: Object.hasOwn(model, 'attachment') ? model.attachment : model.defaultVision ?? model.supportsImage,
    })
  }
  const contextTier = value => (value >= 1_000_000 ? 1_000_000 : value)
  candidates.sort((a, b) => a.rate - b.rate)
  for (const item of candidates) {
    if (item.rate === 0) continue
    const alternatives = codingAlternatives.get(item.identity) ?? codingAlternatives.get(item.baseIdentity)
    if (!alternatives) continue
    const better = candidates.find(other => (alternatives.includes(other.identity) || alternatives.includes(other.baseIdentity))
      && !exclusions.has(other.id) && other.rate <= item.rate * 2 / 3
      && contextTier(other.context) >= contextTier(item.context > 0 ? item.context : 1_000_000)
      && (item.image === false || other.image === true || item.image == null && other.image == null))
    if (better) exclusions.set(item.id, { kind: 'value', alternative: better.id })
  }
  return exclusions
}

// 官方模型口径规格表（单一真相源，证据见 docs/MODEL-SPECS.md）：
// 仅登记官方/一手资料明确公布的 context 与 maxOutput；未知型号不编造。
const OFFICIAL_MODEL_SPECS = Object.freeze({
  'kimi-k3-1-pro': { context: 1_048_576, maxOutput: 1_048_576 },
  'kimi-k3-1-pro-highspeed': { context: 1_048_576, maxOutput: 1_048_576 },
  'kimi-k3': { context: 1_048_576, maxOutput: 1_048_576 },
  'kimi-k2-8-preview': { context: 1_048_576, maxOutput: 1_048_576 },
  'kimi-k2-7-code': { context: 262_144, maxOutput: 262_144 },
  'deepseek-v4-1-flash': { context: 1_048_576, maxOutput: 393_216 },
  'deepseek-v4-1-flash-1017': { context: 1_048_576, maxOutput: 393_216 },
  'deepseek-v4-1-flash-economy': { context: 1_048_576, maxOutput: 393_216 },
  'deepseek-v4-pro': { context: 1_048_576, maxOutput: 393_216 },
  'deepseek-v4-pro-0813': { context: 1_048_576, maxOutput: 393_216 },
  'deepseek-v4-flash': { context: 1_048_576, maxOutput: 393_216 },
  'glm-5-4': { context: 1_000_000, maxOutput: 131_072 },
  'glm-5-3': { context: 1_048_576, maxOutput: 131_072 },
  'glm-5-3-flash': { context: 1_048_576, maxOutput: 131_072 },
  'glm-5-3-flashx': { context: 1_048_576, maxOutput: 131_072 },
  'glm-5-2': { context: 1_048_576, maxOutput: 131_072 },
  'glm-5-1': { context: 202_745, maxOutput: 131_072 },
  'qwen-4-max': { context: 1_000_000, maxOutput: 262_144 },
  'qwen-4-max-preview': { context: 1_000_000, maxOutput: 262_144 },
  'qwen-3-8-max': { context: 1_000_000, maxOutput: 131_072 },
  'qwen-3-8-flash': { context: 1_000_000, maxOutput: 131_072 },
  'qwen-3-7-plus': { context: 1_000_000, maxOutput: 131_072 },
  'qwen-3-6-flash': { context: 1_000_000, maxOutput: 65_536 },
  'ernie-5-5-flash-preview': { context: 1_000_000, maxOutput: 1_000_000 },
  'ernie-light-dt-1-0': { context: 1_000_000, maxOutput: 131_072 },
  'seed-2-1-pro': { context: 1_048_576, maxOutput: 262_144 },
  'seed-2-1-turbo': { context: 256_000, maxOutput: 262_144 },
  'seed-2-1-lite': { context: 1_048_576, maxOutput: 262_144 },
  'seed-evolving': { context: 1_048_576, maxOutput: 262_144 },
  'seed-code': { context: 256_000, maxOutput: 131_072 },
  'seed-2-0-code': { context: 262_144, maxOutput: 131_072 },
  'doubao-2-0-mini': { context: 262_144, maxOutput: 131_072 },
  'minimax-m3-1-flash': { context: 1_000_000, maxOutput: 524_288 },
  'minimax-m3': { context: 1_000_000, maxOutput: 131_072 },
  // MiniMax-M4：上下文取 MiniMax Code 国内正式目录 limit.context_window_options 的最大档；
  // 输出取该目录 limit.output（2026-12 落盘目录 128,000）。QuWork 等转售渠道自己的
  // 目录值仍优先（enforceCatalogLimits），本条只作上游缺字段时的兜底。
  'minimax-m4': { context: 1_000_000, maxOutput: 128_000 },
  'mimo-v2-6-pro': { context: 1_000_000, maxOutput: 131_072 },
  'mimo-v2-6-flash': { context: 1_000_000, maxOutput: 131_072 },
  'spark-x2-6': { context: 1_048_576, maxOutput: 131_072 },
  'spark-x2-6-4b': { context: 1_048_576, maxOutput: 131_072 },
  'sensenova-6-8-flash': { context: 1_048_576, maxOutput: 131_072 },
  'sensenova-6-8-flash-lite': { context: 1_048_576, maxOutput: 65_536 },
  hy4std: { context: 1_024_000, maxOutput: 65_536 },
  hy4flash: { context: 1_024_000, maxOutput: 65_536 },
  'hy4flash-free': { context: 1_024_000, maxOutput: 65_536 },
  'step-5-preview': { context: 1_048_576, maxOutput: 65_536 },
  'step-3-7-flash': { context: 262_144 },
  'step-3-5-flash': { context: 262_144 },
  'openpangu-2-0-pro': { context: 524_288, maxOutput: 131_072 },
  'openpangu-2-0-flash': { context: 524_288, maxOutput: 131_072 },
  'openpangu-2-1-pro': { context: 524_288, maxOutput: 393_216 },
  'agnes-2-5-flash': { context: 524_288, maxOutput: 65_536 },
  'agnes-3-0-flash': { context: 524_288, maxOutput: 65_536 },
  'agnes-3-0-pro': { context: 1_048_576, maxOutput: 262_144 },
  'agnes-2-5-pro': { context: 1_048_576, maxOutput: 65_536 },
  'agnes-2-5-pro-alpha': { context: 1_048_576, maxOutput: 65_536 },
  'agnes-2-5-pro-beta': { context: 1_048_576, maxOutput: 65_536 },
  'u2-flash': { context: 1_048_576, maxOutput: 262_144 },
  // 云知声：以**上游目录真值**为准（2026-11-23 用真实 Key 拉
  // `/anthropic/v1/models` 核对，优先于第三方转述的 163K/65K）。
  // u2 = 160,000 / 64,000；u2-med = 262,144，上游 `max_output` 为 `null`
  //（不公开），故只登记 context，输出预算走通用推导，不编造官方值。
  u2: { context: 160_000, maxOutput: 64_000 },
  'u2-med': { context: 262_144 },
})

// 经实测确认的渠道协议硬上限（CodeArts v2 网关 RANGE_VALIDATOR 0..65536；超限必拒 400）。
const CHANNEL_OUTPUT_HARD_CAPS = Object.freeze({
  codearts: 65_536,
})

const SPEC_ALIAS_PREFIXES = Object.freeze([
  [/^xopglm52$/, 'glm-5-2'],
  [/^glm-5-2-zx$/, 'glm-5-2'],
  [/^xopdeepseekv4pro\d*$/, 'deepseek-v4-pro'],
  [/^xopdsv4flash\d*in$/, 'deepseek-v4-flash'],
  [/^xdeepseek-flash-in$/, 'deepseek-v4-1-flash'],
  [/^seed-lite-7b$/, 'seed-2-1-lite'],
  [/^deepseek-flash$/, 'deepseek-v4-1-flash'],
  [/^deepseek-v4-pro-official$/, 'deepseek-v4-pro'],
  [/^deepseek-v4-pro-ga-\d+$/, 'deepseek-v4-pro'],
  [/^kimi-k3-1$/, 'kimi-k3-1-pro'],
  [/^doubao-2-1-lite$/, 'seed-2-1-lite'],
  [/^doubao-2-1-pro$/, 'seed-2-1-pro'],
  [/^doubao-2-1-turbo$/, 'seed-2-1-turbo'],
])

function canonicalSpecKey(id, provider) {
  if (typeof id !== 'string' || !id) return ''
  let key = catalogIdentity(id, provider)
    .replace(/^person-/, '')
    .replace(/^qwen(?=\d)/, 'qwen-')
    .replace(/-selected$/, '')
    .replace(/-official$/, '')
    .replace(/-ga-\d{4,8}$/, '')
    .replace(/-\d{6,8}$/, '')
    .replace(/-0731$/, '')
  for (const [pattern, target] of SPEC_ALIAS_PREFIXES) {
    if (pattern.test(key)) { key = target; break }
  }
  if (Object.hasOwn(OFFICIAL_MODEL_SPECS, key)) return key
  const strippedDate = key.replace(/-\d{4}$/, '')
  if (Object.hasOwn(OFFICIAL_MODEL_SPECS, strippedDate)) return strippedDate
  return ''
}

function officialModelSpec(id, provider) {
  const key = canonicalSpecKey(id, provider)
  return key ? OFFICIAL_MODEL_SPECS[key] : null
}

function channelOutputHardCap(provider) {
  return typeof provider === 'string' && Object.hasOwn(CHANNEL_OUTPUT_HARD_CAPS, provider)
    ? CHANNEL_OUTPUT_HARD_CAPS[provider]
    : null
}

// ── src/client/../../lib/channel-contract.js ──
// 渠道 wire 契约 —— 账号行与模型行的**唯一字段事实源**。
//
// 方向：
//   原始数据（vendor 适配器 / 各管理器）
//     └─ `accountWire` / `modelWire`  ← 宿主产出的**公开 wire 形状**（白名单字段、缺席不写属性）
//          └─ `accountView` / `modelView` ← 客户端收编的**视图形状**（固定字段、给 UI 的缺省值）
//
// 为什么要有这一层：过去同一份字段在宿主 `publicResult()` 里投影一遍、在客户端
// `core.js` 里再收编一遍，改一个字段要同时改两处（漏一处就是「宿主发了、界面读不到」
// 或「界面显示、宿主没授权」）。现在字段名、上限、白名单只在这里定义。
//
// 纪律（与 subusage 的 wire 口径一致）：
// - **wire 层字段缺席就不写属性**：`undefined` / `NaN` / `-0` 会让宿主 typert 逐值校验
//   整条作废，所以一律条件展开，不写 `x: undefined`。
// - **view 层给缺省值**：界面需要确定的形状（`''` / `null` / `[]`），由本层补齐。
// - 本文件是**纯函数模块**（无 Node 依赖），宿主直接 import，客户端由 `scripts/build.mjs`
//   拼接进 `lib/client.js`。
// - 平台/渠道差异只以**数据字段**表达（`plan` / `rate` / `stale`…），不得在这里写
//   `if (provider === 'xxx')`。

const MAX_TEXT = 160

/** 宿主与客户端共用的安全输入错误前缀；上游原文永不透出。 */
const SAFE_PUBLIC_ERROR_PREFIXES = Object.freeze([
  '请输入百炼 API Key', 'API Key 无效', '渠道状态存储不可用', '模型提供方未能启用',
  '能力工具未能启用', '能力工具未能关闭', '请先配置 API Key', '控制台凭据无效',
  '控制台会话无效或已过期', '模型设置更新失败', '请先刷新模型目录', '模型已变动，请刷新',
  '模型开关无效', '模型参数无效', '上下文窗口超出模型限制', '输出上限超出渠道限制', '请求已结束',
  '请输入正确的手机号', '请输入 6 位短信验证码', '请重新获取验证码', '短信登录会话无效',
  '短信验证码已过期', '发送验证码失败', '短信登录未完成', '人机验证已过期',
  '人机验证未通过', '人机验证失败', '人机验证暂不可用', '短信发送结果未确认',
  '操作过于频繁', '已有登录正在进行',
  '该渠道不支持短信登录', 'Loomy 官网登录未完成', 'Loomy 官网登录身份验证失败',
  'Loomy 官网登录会话无效或已过期',
  'Loomy 官网请求未完成', 'Loomy 官网请求过于频繁', 'Loomy 领取每日积分需要安全验证',
  'Loomy 登录已失效',
  '未找到本机浏览器', '已有转接正在进行', '登录未完成：QuWork 未签发模型授权',
  '该渠道网页提供方未注册。', '该渠道网页能力未开启。', '该渠道网页能力未开启或未配置有效凭据，无法选择。',
  '不支持的决策渠道。', '宿主网页设置服务不可用。', '网页提供方未加载。',
])

function safePublicErrorMessage(value, fallback = '操作失败。') {
  const message = typeof value === 'string' ? value.trim() : ''
  if (!message || message.length > 200) return fallback
  if (message === '无法启动账号授权，请检查登录环境后重新添加账号。') return message
  return SAFE_PUBLIC_ERROR_PREFIXES.some(prefix => message.startsWith(prefix)) ? message : fallback
}

/**
 * 模型负载枚举（上游 `POST /v2/chat/busy` 的 `busy_level`）。
 *
 * 只认这六个值：负载是「上游测过」的事实，枚举外的字符串一律不投影，
 * 免得把上游改版后的新值原样漏到界面上。
 */
const WORKBUDDY_BUSY_LEVELS = Object.freeze(['idle', 'normal', 'busy', 'congested', 'unavailable', 'unknown'])

/** 文本归一：非字符串 → 空串；超长截断。 */
const wireText = (value, max = MAX_TEXT) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : ''
/** 数字归一：非有限数 → `null`。 */
const wireFinite = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null
/** 套餐档位白名单（Raccoon 家族按它分流；缺省不是错误）。 */
const WIRE_PLANS = ['free', 'pro', 'unknown']

/** 仅在登录期间，向用户展示需在同一官方站点手动输入的公开 user_code；不接收 OAuth device_code。 */
function publicLoginUserCode(origin, loginUrl, value) {
  if (!origin || typeof loginUrl !== 'string' || typeof value !== 'string' || !value || value.length > 128 || /[^A-Za-z0-9_-]/u.test(value)) return ''
  try {
    const url = new URL(loginUrl)
    return url.protocol === 'https:' && url.origin === origin && !url.username && !url.password && !url.hash ? value : ''
  } catch { return '' }
}

function checkinPendingReason(value) {
  return value === 'response-unconfirmed' || value === 'no-response' ? value : undefined
}

// 登录回执中的 enabled 是渠道开关，不是账号开关。更新同一账号要保留位置、
// 额度和用户的停用选择，不能短暂将其复活。新账号没有额度样本或采集时间。
function managedLoginAccounts(accounts, result, source) {
  const rows = Array.isArray(accounts) ? accounts : []
  if (!result?.signedIn || !result.id) return rows
  const prior = rows.find(row => row.id === result.id)
  const sameIdentity = !prior?.uid || !result.uid || prior.uid === result.uid
  const next = {
    ...(prior && sameIdentity ? prior : { plan: '', balance: null, unit: '', windows: [], updatedAt: null }),
    id: result.id, name: result.name || prior?.name || result.id, uid: result.uid || prior?.uid || '',
    enabled: typeof result.accountEnabled === 'boolean' ? result.accountEnabled : prior?.enabled !== false,
    source, signedIn: true, error: sameIdentity ? prior?.error || '' : '',
  }
  return prior ? rows.map(row => row.id === result.id ? next : row) : [...rows, next]
}

// WorkBuddy：总积分含基础和额外额度，预付包独立。选窗共用，是否容忍缺读数由使用方决定。
function selectedCreditWindows(credits) {
  const total = credits.find(w => /^(?:Total credits|总 Credits)$/i.test(w.name))
  const prepaid = credits.find(w => /^Prepaid credits$/i.test(w.name))
  if (total) return prepaid ? [total, prepaid] : [total]
  return credits.filter(w => !w.aside || w === prepaid || /^Credits$/i.test(w.name))
}

// 目录没有命中时仍可分别查看账号的两种余额，不能把其中一种当作当前模型的主额度。
function accountQuotaPools(account, daily, total, now = Date.now()) {
  const rows = Array.isArray(account?.windows) ? account.windows : []
  const pools = []
  for (const name of [daily, total]) {
    const row = rows.find(w => w?.name === name)
    if (row && (Date.parse(row.expiresAt) <= now || Date.parse(row.resetsAt) <= now)) continue
    const balance = row?.balance ?? (name === total ? account?.balance : null)
    if (![balance, row?.amount, row?.used].some(v => Number.isFinite(v) && v >= 0)) continue
    pools.push({ ...row, name, balance, unit: row?.unit || (name === daily ? 'Token' : '积分') })
  }
  return pools
}

// 自管窗口只扩充枚举和有界模型 ID，不透传上游对象或任意元数据。
const METER_CREDIT_KINDS = ['total', 'free', 'purchased', 'checkin']
function managedWindowScope(row) {
  const models = ids => [...new Set(ids.slice(0, 256).filter(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/u.test(id)))]
  return {
    ...(['primary', 'reference'].includes(row?.quotaRole) ? { quotaRole: row.quotaRole } : {}),
    ...(['5h', '7d', 'day'].includes(row?.period) ? { period: row.period } : {}),
    ...(METER_CREDIT_KINDS.includes(row?.creditKind) ? { creditKind: row.creditKind } : {}),
    ...(row?.unlimited === true ? { unlimited: true } : {}),
    ...(Array.isArray(row?.models) ? { models: models(row.models) } : {}),
    ...(Array.isArray(row?.notModels) ? { notModels: models(row.notModels) } : {}),
  }
}

// 已发布型号的国内套餐矩阵（官方 usage-rules.md / intro，2026-12-13 复核）：
// Go / Explore / Build 中 M4 与 DeepSeek V4.1 Flash 仅消耗周额度；Scale 所有模型仅周额度。
// 即使通用行携带了 5 小时读数，这些「仅周」型号也不使用它。
const MINI_QUOTA_FLASH = 'MiniMax-M3.1-Flash', MINI_QUOTA_M4 = 'MiniMax-M4', MINI_QUOTA_DEEPSEEK = 'DeepSeek-Flash'
const MINI_WEEKLY_ONLY = [MINI_QUOTA_M4, MINI_QUOTA_DEEPSEEK]
const MINI_MODELS = [MINI_QUOTA_FLASH, ...MINI_WEEKLY_ONLY]
const MINI_PLAN_RULES = [
  { period: '5h', name: '5 小时额度', label: '5 小时', models: [MINI_QUOTA_FLASH] },
  { period: '7d', name: '每周额度', label: '周', models: MINI_MODELS },
]
// 国内官网 free_credit_excluded_models 与签到排除表一致（2026-12-23）。
// 合计包含不同用途的积分，只属于账号；签到是赠送的子项。
const MINI_CREDITS = {
  total: { label: '积分合计', models: [] },
  free: { label: '赠送积分', models: [MINI_QUOTA_FLASH] },
  purchased: { label: '已购积分', models: MINI_MODELS },
  checkin: { label: '签到赠分', models: [MINI_QUOTA_FLASH] },
}
function miniMaxCreditWindow(creditKind, balance) {
  const { label, models } = MINI_CREDITS[creditKind]
  return { name: label, creditKind, quotaRole: 'reference', unit: '积分', balance, models: [...models] }
}
function miniScope(ids, row) {
  return ids.filter(id => (!Array.isArray(row?.models) || row.models.includes(id))
    && (!Array.isArray(row?.notModels) || !row.notModels.includes(id)))
}
function miniMaxScopeLabel(models) {
  return models.length === MINI_MODELS.length ? '全模型' : models.map(id => id.replace(/^MiniMax-/, '')).join(' / ')
}
function miniMaxPlanPeriods(plan) {
  if (typeof plan !== 'string' || !/^M Plan(?: |$)/i.test(plan)) return []
  const rules = /^M Plan (?:Build|Go|Explore)$/i.test(plan) ? MINI_PLAN_RULES : MINI_PLAN_RULES.slice(1)
  return rules.map(p => ({ ...p, models: [...p.models] }))
}

const miniAmount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value || 0 : null
const miniPercent = value => miniAmount(value) !== null && value <= 100 ? value : null
const miniDate = value => typeof value === 'string' && value.length <= 48 && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null
function miniRemainingText(n) {
  if (n === 0 || n === 100) return `${n}%`
  if (n < 0.1) return '<0.1%'
  return `${Math.min(99.9, Math.round(n * 10) / 10)}%`
}

/** MiniMax 新旧快照的唯一主辅投影；不查账号、不查目录。旧余额只作账号辅助读数。
 * 旧格式化文案经过舍入且零项会被省略，不能从它推断精确的分项、签到来源或购买为 0。 */
function miniMaxQuotaView(account, modelId = '', now = Date.now()) {
  const rows = Array.isArray(account?.windows) ? account.windows.slice(0, 16).filter(w => w && typeof w === 'object') : []
  const plan = typeof account?.plan === 'string' ? account.plan.trim() : ''
  const noPlan = plan === '未订阅套餐'
  const unknownModel = !!modelId && !MINI_MODELS.includes(modelId)
  const legacy = w => !w.quotaRole && !w.period && !w.creditKind
  const matches = (w, p) => w.unit === '%' && (w.quotaRole === 'primary' ? w.period === p.period : legacy(w) && w.name === p.name)
  const periods = miniMaxPlanPeriods(plan)
  // 历史快照即使缺了套餐名也不能把已知周窗丢掉。未识别档位不猜五小时适用性。
  const hasEvidence = periods.length > 0 || rows.some(w => MINI_PLAN_RULES.some(p => matches(w, p)))
  const hasPlan = noPlan ? false : hasEvidence ? true : null
  const expected = hasPlan && !unknownModel ? (periods.length ? periods : miniMaxPlanPeriods('M Plan')) : []
  const expiresAt = noPlan ? null : miniDate(rows.find(w => w.name === '套餐到期')?.expiresAt)
  const windows = expected.flatMap(p => {
    const w = rows.find(row => matches(row, p))
    // 结构化作用域只能收窄套餐矩阵，不能把本来不适用的模型添进去。
    const models = miniScope(p.models, w)
    if (!models.length || modelId && !models.includes(modelId)) return []
    const resetsAt = miniDate(w?.resetsAt)
    // 只知道上一周期的读数，不知道重置后的使用量；过界时不能宣称仍是 0%、100% 或不限量。
    const expired = (resetsAt && Date.parse(resetsAt) <= now) || (expiresAt && Date.parse(expiresAt) <= now)
    const unlimited = !expired && (w?.unlimited === true || !!w && legacy(w) && w.display === '不限量')
    const used = miniPercent(w?.used)
    const remaining = expired || unlimited ? null : miniPercent(w?.balance) ?? (used === null ? null : 100 - used)
    return [{ ...p, models, remaining, unlimited, display: unlimited ? '不限量' : remaining !== null ? miniRemainingText(remaining) : '未读到',
      ...(resetsAt ? { resetsAt } : {}) }]
  })
  const credits = {}, creditDetails = []
  const legacyWallet = !modelId && rows.every(legacy)
  for (const kind of METER_CREDIT_KINDS) {
    const rule = MINI_CREDITS[kind]
    const w = rows.find(row => row.quotaRole === 'reference' && row.unit === '积分' && row.creditKind === kind)
    const models = miniScope(rule.models, w)
    const applicable = modelId ? models.includes(modelId) : kind === 'total' || models.length > 0
    let value = applicable ? miniAmount(w?.balance) : null
    if (kind === 'total' && legacyWallet) value = miniAmount(rows.find(row => row.name === '积分' && row.unit === '积分')?.balance)
      ?? (!account?.unit || account.unit === '积分' ? miniAmount(account?.balance) : null)
    credits[kind] = value
    if (value !== null) creditDetails.push({ value, label: rule.label, note: modelId ? '' : miniMaxScopeLabel(models) })
  }
  const partial = windows.some(w => w.remaining === null && !w.unlimited)
  const state = noPlan ? 'no-plan' : windows.some(w => w.remaining !== null) ? 'metered'
    : windows.length && windows.every(w => w.unlimited) ? 'unlimited' : 'unknown'
  const summary = windows.some(w => w.remaining !== null || w.unlimited) ? windows.map(w => `${w.label} ${w.display}`).join(' · ')
    : unknownModel ? '未收录此模型' : noPlan ? '未订阅套餐' : hasPlan ? '套餐额度未读到' : '额度待更新'
  return { windows, credits, creditDetails, state, partial, summary, hasPlan, ...(expiresAt ? { expiresAt } : {}) }
}

// 共用视图仅需要状态和时间。渠道特有的模型、明细与证据由各自的投影器处理。
function projectRouteObservation(value) {
  if (!['ready', 'catalog-missing', 'restricted', 'forbidden', 'exhausted', 'expired', 'missing-credential', 'unknown', 'rate-limited'].includes(value?.status)
    || !Number.isSafeInteger(value?.checkedAt) || value.checkedAt <= 0) return undefined
  return { status: value.status, checkedAt: value.checkedAt }
}

function projectRoutePhase(value) {
  return ['preflight', 'response', 'ledger'].includes(value) ? value : undefined
}

/**
 * 账号行 wire 投影（宿主用）。
 *
 * 字段：
 * - `id` / `provider`：身份。
 * - `nickname`：显示名（≤80）。
 * - `enabled`：是否参与选号（缺省 true）。
 * - `expiresAt`：凭据到期毫秒数；`null` 表示未知（**保留属性**，客户端据此区分「未知」与「无过期」）。
 * - `refreshable`：是否有续期端点。
 * - `plan`：套餐档位（白名单枚举，脏值不参与展示与分流）。
 * - `planLabel`：订阅类型文案（TRAE `Free`/`Pro`/…、WorkBuddy `Free plan` 等）。
 *   仅展示用，不参与 Raccoon 家族按套餐分流的 `plan` 枚举。
 * - `modelRateLimits`：模型 → 解禁时刻（只保留有限正数）。
 */
function accountWire(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const plan = source.plan
  const planLabel = wireText(source.planLabel, 40)
  return {
    id: wireText(source.id, 256),
    provider: wireText(source.provider, 64),
    nickname: wireText(source.nickname, 80),
    enabled: source.enabled !== false,
    expiresAt: wireFinite(source.expiresAt),
    refreshable: source.refreshable === true,
    // 旧身份凭据：续期可能被拒，只能靠重新授权修复（渠道自己给判据）。
    ...(source.reloginRequired === true ? { reloginRequired: true } : {}),
    ...(WIRE_PLANS.includes(plan) ? { plan: wireText(plan, 20) } : {}),
    ...(planLabel ? { planLabel } : {}),
    ...(Number.isSafeInteger(source.accountRateLimitResetAtMs) && source.accountRateLimitResetAtMs > 0
      ? { accountRateLimitResetAtMs: source.accountRateLimitResetAtMs } : {}),
    modelRateLimits: Object.fromEntries(Object.entries(source.modelRateLimits ?? {})
      .filter(([, at]) => Number.isFinite(at) && at > 0)),
  }
}

/**
 * 账号行视图收编（客户端用）。
 *
 * 与 wire 的差别只在**给 UI 的缺省值**：昵称空值补「未命名账号」、套餐空串、
 * 已过期的限流标记不再带出（不显示「受限」）。
 */
function accountView(wire, provider) {
  const source = wire && typeof wire === 'object' ? wire : {}
  return {
    id: wireText(source.id, 256),
    provider: wireText(provider, 64) || wireText(source.provider, 64),
    nickname: wireText(source.nickname, 80) || '未命名账号',
    enabled: source.enabled !== false,
    expiresAt: wireFinite(source.expiresAt),
    reloginRequired: source.reloginRequired === true,
    plan: WIRE_PLANS.includes(source.plan) ? source.plan : '',
    planLabel: wireText(source.planLabel, 40),
    ...(Number.isSafeInteger(source.accountRateLimitResetAtMs) && source.accountRateLimitResetAtMs > Date.now()
      ? { accountRateLimitResetAtMs: source.accountRateLimitResetAtMs } : {}),
    modelRateLimits: Object.fromEntries(Object.entries(source.modelRateLimits ?? {})
      .filter(([, at]) => Number.isFinite(at) && at > Date.now())),
  }
}

/**
 * 模型行 wire 投影（宿主用）。
 *
 * ⚠️ 能力字段（`contextWindow` / `maxTokens` / `efforts` / `supportsImage`）**缺席即未知**：
 * 界面据此不给对应控件，不猜模型有什么能力。`stale` / `subscriptionOnly` 同理。
 */
function modelContextOptions(value, defaultValue) {
  if (!Array.isArray(value)) return null
  const sizes = [...new Set(value.filter(n => Number.isSafeInteger(n) && n > 0 && n <= 10_000_000))]
    .sort((a, b) => a - b).slice(0, 16)
  return sizes.includes(defaultValue) ? sizes : []
}

function modelContextHints(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const hints = Object.entries(value).flatMap(([key, code]) => {
    const tokens = Number(key)
    return Number.isSafeInteger(tokens) && tokens > 0 && tokens <= 10_000_000 && String(tokens) === key && code === 'higher_usage'
      ? [[key, code]] : []
  })
  return hints.length ? Object.fromEntries(hints) : null
}

function modelWire(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const contextWindow = wireFinite(source.contextWindow)
  // 输出上限在两类来源里字段名不同：账号池 / 适配器给 `maxTokens`，
  // 自管与 API Key 渠道的 `modelTokenBudget()` 给 `maxOutputLength`。
  // 旧实现只认前者，于是走 `modelWire` 的自管 / API Key 行**静默丢掉输出上限**
  // ——不报错、不掉数据，只是设置页看不到这一项，最难发现。
  const maxTokens = wireFinite(source.maxTokens) ?? wireFinite(source.maxOutputLength)
  const maxOutput = wireFinite(source.maxOutput) ?? wireFinite(source.output) ?? maxTokens
  const defaultMaxTokens = wireFinite(source.defaultMaxTokens)
  const contextHints = modelContextHints(source.contextOptionHints)
  // ⚠️ 倍率必须先算成值再决定要不要展开：写成
  // `...(source.rate ? { rate: wireRate(source.rate) } : {})` 会在「形状像倍率但
  // 文案不合法」时给出 `{ rate: undefined }` —— 字段存在但值为 undefined，正是
  // 本层要杜绝的那种 wire 违规（宿主 typert 逐值校验会整条作废）。
  const rate = source.rate && typeof source.rate === 'object' ? wireRate(source.rate) : undefined
  // TRAE「Max 模式」能力：只在目录确认该模型有 Max 档时出现（缺席 = 不支持）。
  const maxModeContext = wireFinite(source.maxModeContextWindow)
  const regularContext = wireFinite(source.regularContextWindow)
  return {
    id: wireText(source.id, 256),
    name: wireText(source.name),
    disabled: source.disabled === true,
    dead: source.dead === true,
    isFree: source.isFree === true,
    ...(source.subscriptionOnly === true ? { subscriptionOnly: true } : {}),
    ...(contextWindow !== null && contextWindow > 0 ? { contextWindow } : {}),
    ...(Array.isArray(source.contextOptions) ? { contextOptions: modelContextOptions(source.contextOptions, contextWindow) } : {}),
    ...(contextHints ? { contextOptionHints: contextHints } : {}),
    ...(maxTokens !== null && maxTokens > 0 ? { maxTokens } : {}),
    ...(maxOutput !== null && maxOutput > 0 ? { maxOutput } : {}),
    ...(defaultMaxTokens !== null && defaultMaxTokens > 0 ? { defaultMaxTokens } : {}),
    ...(Array.isArray(source.efforts) ? { efforts: source.efforts.filter(x => typeof x === 'string').slice(0, 8) } : {}),
    ...(typeof source.defaultEffort === 'string' && source.defaultEffort ? { defaultEffort: wireText(source.defaultEffort, 20) } : {}),
    ...(typeof source.supportsImage === 'boolean' ? { supportsImage: source.supportsImage } : {}),
    ...(rate ? { rate } : {}),
    ...(typeof source.busyLevel === 'string' && WORKBUDDY_BUSY_LEVELS.includes(source.busyLevel) ? { busyLevel: source.busyLevel } : {}),
    ...(source.stale === true ? { stale: true } : {}),
    ...(typeof source.staleReason === 'string' && source.staleReason ? { staleReason: wireText(source.staleReason, 240) } : {}),
    ...(source.maxModeCapable === true && maxModeContext !== null && maxModeContext > 0 ? {
      maxModeCapable: true, maxModeContextWindow: maxModeContext,
      ...(regularContext !== null && regularContext > 0 ? { regularContextWindow: regularContext } : {}),
    } : {}),
    // 功能通道（TRAE 七通道）：只在适配器明确声明时写出；设置页前后端用同一字段
    // 计算推荐排除，缺省 = 无通道维度。
    ...(typeof source.channel === 'string' && source.channel ? { channel: wireText(source.channel, 40) } : {}),
  }
}

// 产品明确标注的积分提示仅用于展示。折扣标签并不提供该账号的实际扣费倍率。
const PRODUCT_RATE_NOTICES = Object.freeze({
  '积分消耗高': 'neutral', '旗舰特惠': 'info', '7折特惠': 'success', '9折特惠': 'success',
  // QuWork 产品配置 v17 新增的展示标签；只传官方文案，不据此推算账号倍率。
  '最新·7折': 'success', '轻任务首选': 'info', '限时特惠': 'info', '限时6折': 'info',
})

/** 只认明确列出的积分提示、「免费」、单倍率或多档倍率区间。仅单倍率可用于比较。 */
function wireRate(value) {
  const label = value?.label ?? value?.text?.zh
  if (typeof label !== 'string' || label.length > 24) return undefined
  if (Object.hasOwn(PRODUCT_RATE_NOTICES, label)) return { label, tone: PRODUCT_RATE_NOTICES[label] }
  const scalar = /^(?:参考 )?x\d+(?:\.\d+)?$/.test(label)
  const range = /^(?:参考 )?x(\d+(?:\.\d+)?)–x(\d+(?:\.\d+)?)$/.exec(label)
  if (label !== '免费' && !scalar && !(range && Number(range[1]) < Number(range[2]))) return undefined
  if (!['neutral', 'info', 'success', 'warning'].includes(value?.tone)) return undefined
  const multiplier = wireFinite(value?.multiplier)
  return {
    label,
    tone: value.tone,
    ...(!range && multiplier !== null && multiplier > 0 ? { multiplier } : {}),
  }
}

/**
 * 模型行视图收编（客户端用）。
 *
 * `key` 是「模型在界面状态里的唯一键」（`provider:modelId`）：家族卡两侧 id 可能撞，
 * 启停、参数覆盖、React key、编辑位置都靠它精确定位到某一个 provider 的某一个模型。
 */
function modelView(wire, provider) {
  const source = wire && typeof wire === 'object' ? wire : {}
  const owner = wireText(provider, 64) || wireText(source.provider, 64)
  const id = wireText(source.id, 256)
  const maxOutput = Object.hasOwn(source, 'maxOutput') ? wireFinite(source.maxOutput)
    : wireFinite(source.output) ?? wireFinite(source.maxTokens) ?? wireFinite(source.maxOutputLength)
  return {
    id,
    provider: owner,
    key: `${owner}:${id}`,
    name: wireText(source.name) || id,
    disabled: source.disabled === true,
    dead: source.dead === true,
    isFree: source.isFree === true,
    subscriptionOnly: source.subscriptionOnly === true,
    contextWindow: wireFinite(source.contextWindow),
    ...(Array.isArray(source.contextOptions) ? { contextOptions: modelContextOptions(source.contextOptions, wireFinite(source.contextWindow)) } : {}),
    ...(modelContextHints(source.contextOptionHints) ? { contextOptionHints: modelContextHints(source.contextOptionHints) } : {}),
    maxTokens: wireFinite(source.maxTokens) ?? wireFinite(source.maxOutputLength),
    maxOutput,
    defaultMaxTokens: wireFinite(source.defaultMaxTokens),
    efforts: Array.isArray(source.efforts) ? source.efforts.filter(x => typeof x === 'string').slice(0, 8) : [],
    defaultEffort: typeof source.defaultEffort === 'string' ? source.defaultEffort : '',
    supportsImage: typeof source.supportsImage === 'boolean' ? source.supportsImage : null,
    stale: source.stale === true,
    staleReason: wireText(source.staleReason, 240),
    rate: viewRate(source.rate),
    busyLevel: WORKBUDDY_BUSY_LEVELS.includes(source.busyLevel) ? source.busyLevel : '',
    maxModeCapable: source.maxModeCapable === true && wireFinite(source.maxModeContextWindow) > 0,
    maxModeContextWindow: wireFinite(source.maxModeContextWindow),
    regularContextWindow: wireFinite(source.regularContextWindow),
    channel: typeof source.channel === 'string' ? source.channel : '',
  }
}

/** 倍率徽标视图收编（幂等：wire 形状再进一次也不变形）。 */
function viewRate(value) {
  return wireRate(value) ?? null
}

const DECISION_MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/

/** 宿主与客户端共用的网页提供方下拉选项投影。 */
function webProviderOptionsWire(source) {
  const clean = capability => (Array.isArray(source?.[capability]) ? source[capability] : []).flatMap(row => {
    const id = wireText(row?.id, 160)
    if (!id) return []
    const title = typeof row.title === 'string' ? wireText(row.title, 160)
      : typeof row.title?.zh === 'string' ? wireText(row.title.zh, 160)
        : typeof row.title?.en === 'string' ? wireText(row.title.en, 160) : ''
    return [{ id, title: title || id }]
  })
  return { search: clean('search'), fetch: clean('fetch') }
}

/** 宿主与客户端共用的渠道网页提供方列表投影；`allow` 由调用方校验渠道与能力位。 */
function webProvidersWire(source, allow = () => true) {
  return (Array.isArray(source) ? source : []).flatMap(row => {
    const provider = typeof row?.provider === 'string' ? wireText(row.provider, 64) : ''
    const capability = row?.capability === 'search' || row?.capability === 'fetch' ? row.capability : ''
    if (!provider || !capability || !allow(provider, capability)) return []
    return [{
      provider,
      capability,
      id: wireText(row.id, 160),
      title: wireText(row.title, 160),
      registered: row.registered === true,
    }]
  })
}

/** 宿主与客户端共用的结构化决策渠道状态投影；不携带凭据、端点或上游错误。 */
function decisionProvidersWire(source, allow = () => true) {
  return (Array.isArray(source) ? source : []).flatMap(row => {
    const provider = typeof row?.provider === 'string' ? wireText(row.provider, 64) : ''
    if (!provider || !allow(provider)) return []
    const models = Array.isArray(row.models)
      ? row.models.filter(id => typeof id === 'string' && DECISION_MODEL_ID_PATTERN.test(id)).slice(0, 16)
      : []
    const model = typeof row.model === 'string' && models.includes(row.model) ? row.model : models[0] ?? ''
    return [{
      provider,
      title: wireText(row.title, 160) || provider,
      models,
      model,
      enabled: row.enabled === true,
      hasKey: row.hasKey === true,
      available: row.available === true,
    }]
  })
}

/** 宿主与客户端共用的默认网页提供方选择投影。 */
function webSelectionWire(source) {
  return {
    search: wireText(source?.search, 160),
    fetch: wireText(source?.fetch, 160),
  }
}

/**
 * 深度净化：去掉 `undefined` / `NaN` / `±Infinity` / `-0` 与非普通对象。
 *
 * 宿主 typert 对返回值逐值校验，任一违规整条作废（subusage 踩过：`resetsAt: undefined`
 * 让工具全量报错）。契约层产出的 wire 已保证不写 `undefined`，这个函数是出口兜底。
 */
function wireJson(value) {
  if (value === null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : undefined
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    const out = []
    for (const item of value) {
      const clean = wireJson(item)
      if (clean !== undefined) out.push(clean)
    }
    return out
  }
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      const clean = wireJson(item)
      if (clean !== undefined) out[key] = clean
    }
    return out
  }
  return undefined
}

// ── src/client/../../lib/channel-specs.js ──
// 渠道规格表 —— **渠道清单的唯一事实源**。
//
// 为什么是「纯数据模块」：宿主（lib/rpc.js、lib/settings-providers.js、lib/web-host.js）
// 与客户端（构建期拼接进 lib/client.js）必须消费同一份清单。任何 Node API 都会让客户端
// 拼不进去，因此本文件只允许字面量、`Object.freeze` 与纯函数。
//
// 接入纪律（见 docs/CHANNEL-ARCHITECTURE.md）：
// - 新增渠道 = 这里加一条 + `channels/<id>.js` 实现 + 客户端 `providers/<id>.js` 视图。
// - 移除渠道 = 删上面那三处；**中心分派文件不需要改**。
// - 方法集合按 `kind` 归类：同一类别内第二个渠道不复制方法名，也不新增位置形参。
//
// 能力位（`capabilities`）是**声明**，不是分支依据：共享层只读声明，不得写
// `provider === '<某个渠道>'`。单渠道专属能力放 `methods.extra`，并在该渠道实现里处理。

/** 渠道接入范式。决定共用哪一套实现、哪一组 RPC 方法。 */
const CHANNEL_KINDS = Object.freeze(['pack', 'managed', 'apikey', 'plan', 'workbuddy'])
const AGENT_KINDS = Object.freeze(['pack', 'managed', 'workbuddy'])
// 积分阈值由设置页与运行期共享，不用于百分比、货币和 Token 窗口。
const LOW_BALANCE_THRESHOLD = 50
// 全局风险提示：所有 Agent 渠道的「模型提供方」开关共用这一条，**不按渠道分级、不新增提示位**。
// 文案须点明「极有可能」+ 封号/风控（AStudio、Loomy 这类模拟官方客户端的渠道风险最高），
// 并统一结尾「使用后果自负」；渲染为警示红（`styles.js` 的 `.eac-provider-risk`）。
const AGENT_ACCOUNT_WARNING = '通过第三方客户端调用，极有可能触发平台风控、限制调用或封号，使用后果自负。'

/**
 * 每类渠道共用的 RPC 方法集。
 *
 * ⚠️ 这里只放**类别级**方法。单渠道专属的端点写在规格的
 * `methods.extra` 里，否则同类别新增渠道会被迫声明自己不需要的端点。
 */
const KIND_METHODS = Object.freeze({
  /** 账号池渠道（vendor channel-pack）：多账号轮换 + 目录 + 额度 + 签到 + 新手奖励。 */
  pack: Object.freeze({
    read: Object.freeze([
      'provider.status', 'account.list', 'model.list', 'model.params',
      'credits.balances', 'credits.status', 'onboarding.status',
    ]),
    write: Object.freeze([
      'provider.setEnabled', 'account.create', 'account.update', 'account.delete',
      'account.reorder', 'account.refresh', 'account.retest', 'account.reset', 'login.poll',
      'model.refresh', 'model.setDisabled', 'model.clearDead', 'model.setAllDisabled',
      'model.resetDefaults', 'model.setParams', 'credits.claimAll', 'onboarding.claim',
    ]),
  }),
  /** 自管多账号渠道（本插件 multi-account 框架）。 */
  managed: Object.freeze({
    read: Object.freeze(['managed.snapshot', 'managed.models', 'managed.routeStatus', 'managed.relayFrame', 'managed.relayInput']),
    write: Object.freeze([
      'managed.refreshModels', 'managed.login', 'managed.importLocal', 'managed.importCredential',
      'managed.updateAccount', 'managed.logout', 'managed.setEnabled',
      'managed.checkin', 'managed.claimRewards', 'managed.completeTasks',
      'managed.setModelEnabled', 'managed.setModelParams', 'managed.resetModels', 'managed.routeCheck',
    ]),
  }),
  /** API Key 渠道（单 Key + 目录 + 额度 + 可选的工具/控制台会话）。 */
  apikey: Object.freeze({
    read: Object.freeze(['apikey.snapshot']),
    write: Object.freeze([
      'apikey.setKey', 'apikey.setEnabled', 'apikey.setModelEnabled', 'apikey.setModelParams',
      'apikey.resetModels', 'apikey.setToolsEnabled', 'apikey.setConsoleSession',
      'apikey.consoleLogin', 'apikey.clearConsoleSession',
    ]),
  }),
  /** 单 Key 订阅渠道（商汤 Token Plan 控制器）。 */
  plan: Object.freeze({
    read: Object.freeze(['plan.snapshot']),
    write: Object.freeze([
      'plan.setKey', 'plan.setEnabled', 'plan.setModelEnabled', 'plan.setModelParams',
      'plan.resetModels', 'plan.consoleLogin', 'plan.loginWithPassword',
    ]),
  }),
  /** 自管单渠道路由（WorkBuddy）。 */
  workbuddy: Object.freeze({
    read: Object.freeze(['workbuddy.snapshot', 'workbuddy.models']),
    write: Object.freeze([
      'workbuddy.login', 'workbuddy.logout', 'workbuddy.checkin', 'workbuddy.setAccountEnabled',
      'workbuddy.updateAccount',
      'workbuddy.setEnabled',
      'workbuddy.setModelEnabled', 'workbuddy.setModelParams', 'workbuddy.resetModels',
    ]),
  }),
})

/** 与渠道无关的全局方法（设置快照、自动化调度）。 */
const GLOBAL_METHODS = Object.freeze([
  'settings.snapshot', 'settings.refresh',
  'automation.status', 'automation.setConfig', 'automation.run', 'automation.query',
  'extensions.test',
  'extensions.testDecision',
  'extensions.setWebProvider',
  'relay.start', 'relay.frame', 'relay.input', 'relay.cancel',
])

/**
 * 每类渠道的快照资源与参数读写入口（单一事实源，供宿主与客户端共用）。
 */
const KIND_RESOURCES = Object.freeze({
  pack: Object.freeze({
    quota: 'credits.balances',
    quotaResources: Object.freeze(['account.list', 'credits.balances']),
    catalog: 'model.list',
    params: 'model.params',
    setParams: 'model.setParams',
  }),
  plan: Object.freeze({
    quota: 'plan.snapshot',
    quotaResources: Object.freeze(['plan.snapshot']),
    catalog: 'plan.snapshot',
    setParams: 'plan.setModelParams',
  }),
  workbuddy: Object.freeze({
    quota: 'workbuddy.snapshot',
    quotaResources: Object.freeze(['workbuddy.snapshot']),
    catalog: 'workbuddy.models',
    setParams: 'workbuddy.setModelParams',
  }),
  apikey: Object.freeze({
    quota: 'apikey.snapshot',
    quotaResources: Object.freeze(['apikey.snapshot']),
    catalog: 'apikey.snapshot',
    setParams: 'apikey.setModelParams',
  }),
  managed: Object.freeze({
    quota: 'managed.snapshot',
    quotaResources: Object.freeze(['managed.snapshot']),
    catalog: 'managed.models',
    setParams: 'managed.setModelParams',
  }),
})

/**
 * 渠道规格。
 *
 * 字段：
 * - `id` / `title`：provider id 与状态行标题。
 * - `kind`：接入范式，决定共用实现与方法集（见 {@link KIND_METHODS}）。
 * - `card`：是否作为设置页渠道卡片（`false` = 只作为某张卡片的模型面存在）。
 * - `registered`：实现是否已注册（`false` = 停用：RPC 白名单、快照、签到与客户端卡片都不装配）。
 * - `claim`：是否参与签到/领取调度（同一账号池只允许一个代表 id）。
 * - `accountPool`：是否拥有独立账号池（`false` = 复用家族账号池）。
 * - `family`：同一张卡片下的多个模型面（Raccoon 族）。
 * - `capabilities`：能力声明，供界面与自动化读取。
 * - `mediaRegistryIds`：该渠道在媒体注册表里使用的**别名**条目 id（缺省即渠道 id）。统一生图工具的
 *   `provider/model` 与结果里的 `provider` 是公开契约，条目 id 不随渠道 id 改名；有效媒体名单
 *   计算时把这些别名归一成渠道 id（见 {@link mediaChannelIdOf}）。
 * - `methods.extra`：该渠道专属的额外方法。
 */
const CHANNEL_SPECS = Object.freeze([
  // Raccoon 家族：同一上游账号体系拆成免费版 / 订阅版两个 provider（两侧各自用本侧
  // 账号凭据拉上游目录，不做倍率过滤；账号只有一个池）。每日积分领取已整体移除
  //（2026-12-13，改在官方 App 领取），因此两侧都不再注册签到能力位、也不参与调度。
  Object.freeze({
    id: 'raccoon',
    title: 'Raccoon 体验版',
    kind: 'pack',
    card: true,
    // 每日积分领取已整体移除（2026-12-13）：不再参与签到调度，也不注册签到能力位。
    claim: false,
    accountPool: true,
    // vendor `registerChannelPackRpc` 里承接 Raccoon 家族 auth 的形参位（见 lib/pack-slots.js）。
    packSlot: 'raccoon',
    familyTitle: 'Raccoon',
    family: Object.freeze([
      Object.freeze({ id: 'raccoon', title: '体验模型' }),
      Object.freeze({ id: 'raccoon-pro', title: '订阅模型' }),
    ]),
    capabilities: Object.freeze({
      accounts: true, models: true, quota: true, planTag: true, unifiedModels: true,
      catalogSwitch: 'raccoonUnifiedModels',
      accountPlanRefresh: true,
      // 赠送包名必须用余额解析的真实 wire 名「奖励积分」（raccoon-credits makePackage）；
      // 「注册礼包」只是概念名，写进策略永不命中（2026-12-17 修复的真实失配）。
      quotaPriority: Object.freeze({ daily: '每日积分', gifts: Object.freeze(['奖励积分']) }),
      onboarding: 'claim',
      web: Object.freeze({ search: true }),
      // 手机转接登录：系统浏览器不放行 127.0.0.1 回环导航，移动端经转接无头浏览器
      // 承载官方授权页（画面镜像到设置页），授权码仍回本机回环接收器。
      relayLogin: true,
    }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'raccoon-pro',
    title: 'Raccoon 订阅版',
    kind: 'pack',
    card: false,
    claim: false,
    accountPool: false,
    capabilities: Object.freeze({ accounts: false, models: true, quota: false }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'qodercn',
    title: 'Qoder 中国版',
    kind: 'pack',
    card: true,
    claim: true,
    accountPool: true,
    packSlot: 'qoderCn',
    // 签到只认 campaign 回执（CLAIMED / replayed）：其他活动、充值或会员发放同样会抬高总余额，
    // 不能当签到成功的证据（2026-12-24 审计，对照社区 native-checkin.test.mjs:66-75）。
    capabilities: Object.freeze({ accounts: true, models: true, quota: true, checkin: 'credits', checkinBalanceEvidence: false, onboarding: false,
      web: Object.freeze({ search: true, fetch: true }),
      checkinResetHour: 10, checkinStatus: true, quotaPriority: Object.freeze({}) }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'trae',
    title: 'TRAE',
    kind: 'pack',
    card: true,
    claim: true,
    accountPool: true,
    packSlot: 'trae',
    // 只保留账号与签到：上游收紧了风控和验证步骤，模型提供方暂时不注册（见更新记录 0.10.20）。
    capabilities: Object.freeze({ accounts: true, models: false, quota: true, checkin: 'credits', checkinBalanceEvidence: false, onboarding: false,
      checkinStatus: true }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'sensenova-token-plan',
    title: '商汤 Token Plan',
    kind: 'plan',
    card: true,
    claim: false,
    accountPool: false,
    // `media.image`：经统一生图工具（image_generate）提供图像生成 / 编辑（legacy 条目）。
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, tools: true, media: Object.freeze({ image: true }) }),
    // 统一生图工具自始就用 `sensenova` 作为该渠道的 provider id（`provider/model` 与结果里的
    // provider 都是它，属公开契约）；有效媒体名单里按渠道 id `sensenova-token-plan` 出现。
    mediaRegistryIds: Object.freeze(['sensenova']),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'workbuddy',
    title: 'WorkBuddy',
    kind: 'workbuddy',
    card: true,
    claim: true,
    accountPool: false,
    capabilities: Object.freeze({ accounts: true, models: true, quota: true, checkin: 'dedicated', web: Object.freeze({ search: true }) }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'agnes',
    title: 'Agnes',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    // `keyBilling`：规格带 `balance` 配方（推理 Key 直读账户用量），与控制台额度、
    // 免费档都无关 —— 展示端据此显示 Key 账单，不把它绑在「有免费档」上。
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, tools: true, decision: true, keyBilling: true, consoleCurrency: 'CNY',
      freeTier: true, preferCreditsWindows: true, media: Object.freeze({ image: true, video: true }) }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'unisound',
    title: '云知声',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    // 控制台会话手机反代（2026-12-15 开）：同源 JSESSIONID 符合反代判据；
    // 登录页挂腾讯 TCaptcha 第三方验证码，票据是否验调用域待真机实测，过不了即撤。
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, tools: true, consoleSession: true,
      consoleProxyLogin: true, media: Object.freeze({ audio: true }) }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'qianfan',
    title: '千帆 Token Plan',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, consoleSession: true, enforceCatalogLimits: true,
      web: Object.freeze({ search: true, fetch: true }) }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'bailian',
    title: '阿里云百炼',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    // `tools`：规格注册图像生成与编辑工具（`registerBailianTools`）。
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, consoleSession: true, tools: true, decision: true,
      media: Object.freeze({ image: true, audio: true, video: true }) }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'stepfun',
    title: 'Step Plan',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    // 套餐总额度用**推理 Key** 直读（规格的 `keyQuota`）；控制台会话是**可选增强**：
    // DeepSeek 专属池的真实已用/剩余只在控制台 RPC 下发且拒绝 API Key。
    // 登录在 account.stepfun.com（跨子域 SSO）：桌面独立浏览器收割，手机走本机
    // 转接画面（consoleRelayLogin，与蚂蚁数科同模式），不接单源反代；仍可粘贴。
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, creditMillions: true,
      consoleSession: true, consoleRelayLogin: true, showAllQuotaPools: true,
      web: Object.freeze({ search: true, fetch: true }), media: Object.freeze({ audio: true }) }),
    methods: Object.freeze({}),
  }),
  // 蚂蚁数科 Token Plan（订阅套餐）：推理走 `maas-api.antdigital.com/v1`；额度读控制台
  // 会话（Cookie），规格的 `consoleQuota` 拉 `tenants/me/credit/plan/overview|packages`。
  // 注意：控制台计量单位是 Credit，官方文档里的 Prompt 次数窗口没有公开接口。
  // 支付宝云 SSO 跨域：手机走本机转接画面，不使用单源反代。
  Object.freeze({
    id: 'antmaas',
    title: '蚂蚁数科 Token Plan',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, consoleSession: true, decision: true,
      consoleRelayLogin: true }),
    methods: Object.freeze({}),
  }),
  ...[
    // 第三项是**能力覆盖**：`quota` / `keyBilling` 只在规格真有对应配方时声明
    // （StepFun 按量有 `balance` 配方：官方 `/v1/accounts` 用 Key 直读）。
    ['stepfun-api', 'StepFun API · 按量', { quota: true, keyBilling: true, web: { search: true } }],
    ['qianfan-api', '千帆 API · 按量', { web: { search: true, fetch: true } }],
    ['bailian-api', '百炼 API · 按量'],
  ].map(([id, title, extra = {}]) => Object.freeze({
    id, title, kind: 'apikey', card: true, claim: false, accountPool: false,
    capabilities: Object.freeze({ accounts: false, models: true, quota: false, ...extra }),
    methods: Object.freeze({}),
  })),
  // 白鹿 OpenAPI：独立平台的 OpenAI 兼容接口（bailucode.com/openapi/v1），
  // 单 Key、目录逐模型下发上下文/输出/输入模态/思考档位；额度走门户会话（无 per-key 额度接口）。
  // 推理走 chat/completions（Messages 端点拒绝思考字段），思考经 reasoning_effort。
  Object.freeze({
    id: 'bailu', providerId: 'unified-router-bailu',
    title: '白鹿 OpenAPI',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    // 额度走门户会话 Cookie（规格的 `consoleQuota` + `consoleCredentialRef`）：
    // 缺会话是「未配置」，不是「不支持额度查询」。
    // 控制台会话登录：手机主路径走回环反代收割 Set-Cookie（consoleProxyLogin），
    // 桌面仍走独立浏览器收割。**不接转接兜底**：白鹿 cap 是 PoW 人机验证，
    // 转接的合成输入 / proot 环境过不了（2026-12-15 真机实测），留入口是死路。
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, consoleSession: true,
      consoleProxyLogin: true }),
    methods: Object.freeze({}),
  }),
  // 天翼 AI 开放平台：OpenAI 兼容按量渠道，目录逐模型给 `protocols`。
  Object.freeze({
    id: 'teleai', providerId: 'unified-router-teleai',
    title: '天翼 AI',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    capabilities: Object.freeze({ accounts: false, models: true, quota: false }),
    methods: Object.freeze({}),
  }),
  // AStudio 已确认封号情况严重，停止支持：仅停用注册，不加入退役清扫表。
  // Loomy、TeleAgent 同样停用。仅保留历史标识，旧配置不能重新装配渠道。
  Object.freeze({
    id: 'astudio',
    title: 'AStudio',
    kind: 'managed',
    registered: false,
    card: false,
    claim: false,
    accountPool: false,
    capabilities: Object.freeze({ accounts: true, models: true, quota: true, checkin: 'credits', onboarding: false }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'codearts',
    title: 'CodeArts',
    kind: 'managed',
    card: true,
    claim: true,
    accountPool: false,
    capabilities: Object.freeze({ accounts: true, models: true, quota: true, checkin: 'credits', onboarding: false,
      quotaPriority: Object.freeze({ daily: '免费日额度', total: '总积分包', gifts: Object.freeze(['赠送积分包']), byModel: true }) }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'loomy', title: 'Loomy', kind: 'managed', registered: false, card: false, claim: false, accountPool: false,
    // 历史数据仍遵守临时链接不落盘、余额增长不作为签到证据的约束。
    capabilities: Object.freeze({ loginUrlEphemeral: true, checkinBalanceEvidence: false }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'qwenwork', title: '千问办公', kind: 'managed', card: true, claim: false, accountPool: false,
    capabilities: Object.freeze({ accounts: true, models: true, quota: true, dataPolicyConsent: true }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'minimax-code', title: 'MiniMax Code', kind: 'managed', card: true, claim: true, accountPool: false,
    capabilities: Object.freeze({ accounts: true, models: true, quota: true, checkin: 'dedicated', checkinBalanceEvidence: false,
      quotaPolicy: 'plan-windows', loginUserCodeOrigin: 'https://account.minimax.cn', requireExplicitModelEnable: true, modelParams: 'context-only' }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'quwork', providerId: 'unified-router-quwork', title: 'QuWork', kind: 'managed', card: true, claim: true, accountPool: false,
    capabilities: Object.freeze({ accounts: true, models: true, quota: true, checkin: 'dedicated',
      checkinBalanceEvidence: false, requireExplicitModelEnable: true,
      // 转接登录：系统浏览器打开本机转接页全屏操作（canvas 绘制，触摸不被图片手势吞掉），
      // 设置页同时可镜像同一会话。
      relayLogin: true, loginUrlEphemeral: true }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'teleagent', title: 'TeleAgent', kind: 'managed', registered: false, card: false, claim: false, accountPool: false,
    capabilities: Object.freeze({ loginUrlEphemeral: true }),
    methods: Object.freeze({}),
  }),
])

/** 运行时只装配已注册渠道。保留规格不等于开放渠道，未知 id 也不放行。 */
const REGISTERED_CHANNEL_SPECS = Object.freeze(CHANNEL_SPECS.filter(spec => spec.registered !== false))
const isRegisteredChannel = id => REGISTERED_CHANNEL_SPECS.some(spec => spec.id === id)

const providersWithCapability = key => REGISTERED_CHANNEL_SPECS.filter(spec => spec.capabilities[key] === true).map(spec => spec.id)

/** 媒体 provider 名单的模态（图像 / 音频 / 视频）。 */
const MEDIA_PROVIDER_MODALITIES = Object.freeze(['image', 'audio', 'video'])

/**
 * 按模态收窄**有效媒体 provider 名单**：只保留规格声明了该模态能力位
 * （`capabilities.media.<modality> === true`）、且出现在来源数组里的渠道 id。
 *
 * 与 `unifiedModelProviders` / `maxModeProviders` 的投影同口径：按规格表顺序输出、
 * 逐 id 校验字符串、去重。来源缺席或不是数组一律按**空**处理（旧宿主 / 旧快照兼容）——
 * 媒体是付费面，名单缺席时界面宁可隐藏开关（fail-closed）。
 *
 * @param {{ image?: string[], audio?: string[], video?: string[] }|null|undefined} source 宿主给出的名单
 * @param {'image'|'audio'|'video'} modality
 * @param {(id: string) => ({ image?: boolean, audio?: boolean, video?: boolean })|null|undefined} [mediaCapabilityOf]
 *   能力来源（缺省读规格表；宿主与测试可注入）
 */
function mediaProvidersOf(source, modality, mediaCapabilityOf) {
  const listed = Array.isArray(source?.[modality]) ? source[modality] : []
  const present = new Set(listed.filter(id => typeof id === 'string' && id))
  return REGISTERED_CHANNEL_SPECS
    .filter(spec => (mediaCapabilityOf ? mediaCapabilityOf(spec.id) : spec.capabilities.media)?.[modality] === true)
    .map(spec => spec.id)
    .filter(id => present.has(id))
}

/**
 * 媒体注册表里的条目 id → 规格渠道 id。
 *
 * 渠道以别名登记媒体 provider 时（规格的 `mediaRegistryIds`）归一成渠道 id；本身已是渠道 id、
 * 或不认识的 id 原样返回（后续仍要过规格能力位过滤）。纯数据驱动，不按渠道名分支。
 *
 * @param {string} registryId
 * @returns {string}
 */
function mediaChannelIdOf(registryId) {
  if (typeof registryId !== 'string' || !registryId) return registryId
  if (REGISTERED_CHANNEL_SPECS.some(spec => spec.id === registryId)) return registryId
  return REGISTERED_CHANNEL_SPECS.find(spec => (spec.mediaRegistryIds ?? []).includes(registryId))?.id ?? registryId
}

function catalogsChangedBy(patch) {
  return REGISTERED_CHANNEL_SPECS.flatMap(({ id, family, capabilities: { catalogSwitch } }) =>
    catalogSwitch && typeof patch?.[catalogSwitch] === 'boolean' ? family?.map(side => side.id) ?? [id] : [])
}

/** 按 id 取规格；未知渠道返回 `null`（调用方自行拒绝，不猜）。 */
function channelSpec(id) {
  return CHANNEL_SPECS.find(spec => spec.id === id) ?? null
}

// 会话选择器给出的是推理路由；同名外部路由不应读取本插件的卡片设置。
function settingsChannelForRoute(id) {
  return REGISTERED_CHANNEL_SPECS.find(spec => (spec.providerId ?? spec.id) === id)?.id
}

/** 家族子面（如 `raccoon-pro`）归属的主卡片渠道 id；非家族子面原样返回。 */
function familyOwnerOf(id) {
  if (typeof id !== 'string' || !id) return id
  const owner = CHANNEL_SPECS.find(spec => Array.isArray(spec.family) && spec.family.some(side => side.id === id))
  return owner ? owner.id : id
}

/**
 * 小浣熊「统一免费与订阅模型」是否生效 —— 宿主与客户端**共用**这一条判据。
 *
 * 成立需要两件事同时为真：用户开关开着，且**宿主声明本家族可用**该开关
 * （`unifiedModelProviders`）。共用模式下宿主返回空数组，此时即使磁盘上留着
 * 旧开关（`raccoonUnifiedModels: true`）也不得按统一口径合并账号与积分 ——
 * 展示范围错误会把订阅积分混进免费面。
 *
 * - 允许名单**缺席**（旧快照 / 旧宿主）不拦，按开关走（保留旧快照兼容）；
 * - 开关缺席返回 `null`（未知），调用方不得当成开或关。
 *
 * @param automation `automation.status` 快照值（`{ config, unifiedModelProviders }`）
 * @param owner 家族主渠道 id
 */
function unifiedModelsMode(automation, owner) {
  const allowed = automation?.unifiedModelProviders
  if (Array.isArray(allowed) && !allowed.includes(owner)) return false
  const flag = automation?.config?.[channelSpec(owner)?.capabilities.catalogSwitch]
  return typeof flag === 'boolean' ? flag : null
}

/** 某类别共用的读方法 + 写方法（未知类别返回空表，不抛错）。 */
function methodsOfKind(kind) {
  return KIND_METHODS[kind] ?? { read: [], write: [] }
}

/** 某渠道的全部读方法（类别级 + 渠道专属）。 */
function readMethodsOf(spec) {
  const base = methodsOfKind(spec?.kind).read
  return [...base, ...(spec?.methods?.extra ?? [])]
}

/** 某渠道的全部可写方法。 */
function writeMethodsOf(spec) {
  const base = methodsOfKind(spec?.kind).write
  return [...base, ...(spec?.methods?.write ?? [])]
}

/** 全部渠道方法（读 + 写 + 渠道专属 + 全局）。宿主与客户端各建一份 Set 比对。 */
function allChannelMethods() {
  const methods = new Set(GLOBAL_METHODS)
  for (const spec of REGISTERED_CHANNEL_SPECS) {
    for (const method of readMethodsOf(spec)) methods.add(method)
    for (const method of writeMethodsOf(spec)) methods.add(method)
  }
  return methods
}

/**
 * **只在宿主内部使用**的渠道方法：客户端从不调用，因此不在它的白名单里。
 *
 * - `credits.status` / `onboarding.status`：签到与奖励调度的**只读核实端点**，
 *   由 `settings-providers.js` 的 checkin / task 适配器独占（回答「这个号今天
 *   签过没 / 领过没」），界面没有任何入口需要直连；
 * 小浣熊的每日积分领取**已整体移除**（2026-12-13 用户决定）：上游强制人机
 * 验证，插件内无法可靠通过，改由用户在官方 App 自行领取。相关端点与账本
 * 适配器一并撤掉，不再出现在宿主白名单里。
 *
 * 客户端白名单比宿主窄这一档，是「界面只能调它真的需要的方法」这条安全属性的
 * 基础 —— 不要为了「一张表更短」而把它们放给客户端。
 */
const HOST_INTERNAL_METHODS = Object.freeze(['credits.status', 'onboarding.status'])

/**
 * 客户端可调用的方法集（按类别派生，**不再由 `core.js` 手写第二份**）。
 *
 * 为什么要有它：`src/client/core.js` 过去手写了 `PLAN_METHODS` /
 * `WORKBUDDY_METHODS` / `APIKEY_METHODS` / `MANAGED_METHODS` /
 * `AUTOMATION_METHODS` / `METHODS` 六张表，与宿主这份并行维护。加一个渠道或
 * 改一个端点名，漏改客户端那张表的后果是「按钮点了报『不支持此操作』」，
 * 而漏改宿主那张表的后果是「界面能点但后端拒绝」—— 同一处事实被抄成两份。
 *
 * 返回的是**新 Set**（调用方各自持有；本函数每次调用都重建，不共享可变状态）。
 */
function clientMethodSets() {
  const omit = new Set(HOST_INTERNAL_METHODS)
  const kindSet = kind => new Set(
    [...methodsOfKind(kind).read, ...methodsOfKind(kind).write].filter(method => !omit.has(method)),
  )
  const pack = kindSet('pack')
  const plan = kindSet('plan')
  return {
    plan,
    workbuddy: kindSet('workbuddy'),
    apikey: kindSet('apikey'),
    managed: kindSet('managed'),
    automation: new Set(GLOBAL_METHODS.filter(method => method.startsWith('automation.'))),
    extensions: new Set(GLOBAL_METHODS.filter(method => method.startsWith('extensions.'))),
    /** 渠道池主路径 + 全局方法 + 单 Key 订阅：与历史手写表逐项一致（回归锁死）。 */
    all: new Set([...pack, ...GLOBAL_METHODS, ...plan]),
  }
}

/**
 * **已退役的渠道**：实现与规格都已删除，但用户磁盘上可能还留着它们的账号、
 * 黑名单、目录缓存与账本目录。
 *
 * 宿主在独立模式下启动时会把这张表交给 `lib/retired-channels.js` 清理一次
 *（幂等）。加到这里而不是零散写在清扫逻辑里，是为了「移除一个渠道」仍然只有
 * 一处需要记得改 —— 删规格的同时往这里追加一行即可。
 *
 * ⚠️ 共用模式不清理：那时 `channel-pack` 状态由**原插件**拥有，它可能仍然支持
 * 这些渠道，删它的账号等于破坏别人的数据。
 */
const RETIRED_CHANNEL_IDS = Object.freeze([])


/**
 * **写后失效规则**：某个写方法成功后，宿主应当重新采集哪些资源。
 *
 * 为什么做成数据表：过去这张清单是一串 `if (method.startsWith('account.'))` 分支，
 * 新增一个写方法时忘记同步的后果是「界面显示的还是旧状态，用户以为没生效」——
 * 不报错、不掉数据，只是静默不刷新，最难被发现。做成表以后，新增写方法必须显式
 * 登记，`test/channel-method-parity.test.mjs` 会核对「每个写方法都有归属」。
 *
 * 只声明**通用**规则（账号池的账号 / 模型 / 额度）。各类别的乐观补丁（把结果直接
 * 打在投影形状上）仍由 `lib/settings-providers.js` 的类别分支负责 —— 那是业务逻辑，
 * 不适合塞进数据表。
 *
 * 字段：
 * - `id`：规则名（诊断与用例用）。
 * - `methods`：触发该规则的方法。
 * - `resources`：需要重新采集的资源键（`provider` 取自 `payload.provider`）。
 * - `whenDone`：只在登录终态刷新（失败也会移除占位），等待中不采集。
 */
const INVALIDATE_RULES = Object.freeze([
  Object.freeze({ id: 'channel-toggle', methods: Object.freeze(['provider.setEnabled']), resources: Object.freeze(['provider.status']) }),
  Object.freeze({ id: 'model-params', methods: Object.freeze(['model.setParams']), resources: Object.freeze(['model.params']) }),
  Object.freeze({
    id: 'model-catalog',
    methods: Object.freeze(['model.refresh', 'model.setDisabled', 'model.clearDead', 'model.setAllDisabled', 'model.resetDefaults']),
    resources: Object.freeze(['provider.status', 'model.list']),
  }),
  Object.freeze({
    id: 'account-change',
    methods: Object.freeze(['account.create', 'account.update', 'account.delete', 'account.reorder', 'account.refresh', 'account.retest', 'account.reset']),
    resources: Object.freeze(['provider.status', 'account.list', 'credits.balances']),
  }),
  Object.freeze({
    id: 'login-settled',
    methods: Object.freeze(['login.poll']),
    resources: Object.freeze(['provider.status', 'account.list', 'credits.balances']),
    whenDone: true,
  }),
  // 领取会改积分余额：`onboarding.claim` 是一次性登录奖励，与每日领取共用规则。
  Object.freeze({
    id: 'credits-change',
    methods: Object.freeze(['credits.claimAll', 'onboarding.claim']),
    resources: Object.freeze(['credits.balances']),
  }),
])

/** 某方法命中的失效规则；没有规则返回 `null`（调用方不得猜要刷新什么）。 */
function invalidationRule(method) {
  return INVALIDATE_RULES.find(rule => rule.methods.includes(method)) ?? null
}

// ── src/client/../../lib/apikey-quota-projection.js ──
const GIFT_UNITS = Object.freeze({
  TOKEN: 'Token',
  HOUR: '小时',
  HOURS: '小时',
  DURATION: '小时',
  CHAR: '字',
  CHARS: '字',
  CHARACTER: '字',
  CREDIT: '积分',
  CREDITS: '积分',
  小时: '小时',
  字: '字',
  积分: '积分',
})

// 上游控制台接口（如云知声 U Plan 的 weeklyPointsTotal/Remain/Used）常把数值
// 序列化为十进制字符串；统一接受非负有限数字及纯非负十进制数字字符串。
const apiQuotaAmount = value => {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed || !/^\d+(?:\.\d+)?$/.test(trimmed)) return null
    value = Number(trimmed)
  }
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}
const apiQuotaClampedAmount = value => {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^-\d+(?:\.\d+)?$/.test(trimmed)) return 0
  } else if (typeof value === 'number' && Number.isFinite(value) && value < 0) {
    return 0
  }
  return apiQuotaAmount(value)
}
function apiQuotaWindow(id, used, limit, remaining, resetInMs) {
  used = apiQuotaAmount(used); limit = apiQuotaAmount(limit); remaining = apiQuotaAmount(remaining)
  const percent = typeof id === 'string' && id.endsWith('-percent')
  const cap = percent ? 100 : limit
  const clamp = value => value === null ? null : cap !== null && cap >= 0 ? Math.min(cap, value) : value
  used = clamp(used); remaining = clamp(remaining)
  if (remaining === null && used !== null && limit !== null) remaining = Math.max(0, limit - used)
  if (used === null && remaining !== null && limit !== null) used = Math.max(0, limit - remaining)
  if (used !== null && remaining !== null && cap !== null) used = Math.max(0, Math.round((cap - remaining) * 10000) / 10000)
  // 月度套餐周期最长可达 31 天（含跨月/时差余量，取 40 天上限）。
  const hint = Number.isSafeInteger(resetInMs) && resetInMs > 0 && resetInMs <= 40 * 86400000 ? { resetInMs } : {}
  return used === null && remaining === null ? null : { id, used, limit, remaining, ...hint }
}
function apiQuotaGift(modelId, used, limit, remaining, unit) {
  if (typeof modelId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(modelId)) return null
  used = apiQuotaAmount(used); limit = apiQuotaAmount(limit); remaining = apiQuotaAmount(remaining)
  if (remaining === null && used !== null && limit !== null) remaining = Math.max(0, limit - used)
  if (used === null && remaining === null) return null
  const rawUnit = typeof unit === 'string' ? unit.trim() : ''
  const normalizedUnit = GIFT_UNITS[rawUnit] ?? GIFT_UNITS[rawUnit.toUpperCase()] ?? ''
  return { modelId, used, limit, remaining, unit: normalizedUnit }
}

function apiQuotaPlan(value) {
  const label = typeof value === 'string' ? value.trim() : ''
  // 套餐名常含连字符/下划线（StepFun 的 `Token-Pro-季付-官方原价`）：旧字符类不含
  // `-`，整条套餐名会被静默丢掉，界面只剩窗口不显示套餐。
  return /^[\p{L}\p{N}][\p{L}\p{N} +·._-]{0,79}$/u.test(label) ? label : ''
}

const API_QUOTA_WINDOW_IDS = Object.freeze([
  'weekly-points', 'window-points', 'monthly-credits', 'window-credits', 'pack-credits',
  'monthly-tokens', 'window-percent', 'weekly-percent', 'monthly-percent', 'pack-percent',
  'weekly-requests', 'window-requests',
])

const API_QUOTA_LABELS = Object.freeze({
  'weekly-points': '周积分', 'window-points': '5 小时积分', 'monthly-credits': '月度 Credits',
  'monthly-tokens': '月度 Token', 'window-credits': '5 小时 Credits', 'pack-credits': '积分包 Credits',
  'window-percent': '5 小时额度', 'weekly-percent': '周额度', 'monthly-percent': '月度额度', 'pack-percent': '积分包额度',
  'weekly-requests': '每周请求数', 'window-requests': '5 小时请求数',
})

/**
 * 模型级额度上限（如 Step Plan 的 DeepSeek 10%）。
 * 只有上限时是「推算的封顶」；控制台真池（`model_pool_rate_limits`）给出
 * `used` / `remaining` / `resetInMs` 时一并保留 —— 缺席不写键，不编造 0。
 */
function apiQuotaCap(row) {
  if (!row || typeof row !== 'object') return null
  const id = typeof row.id === 'string' && /^[a-z0-9-]{1,32}$/.test(row.id) ? row.id : ''
  const modelId = typeof row.modelId === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(row.modelId) ? row.modelId : ''
  const label = typeof row.label === 'string' ? row.label.trim().slice(0, 40) : ''
  const limit = apiQuotaAmount(row.limit)
  const sharePercent = apiQuotaAmount(row.sharePercent)
  if (!id || !modelId || limit === null || limit <= 0) return null
  let used = apiQuotaClampedAmount(row.used)
  let remaining = apiQuotaClampedAmount(row.remaining)
  if (used !== null) used = Math.min(limit, used)
  if (remaining !== null) remaining = Math.min(limit, remaining)
  if (remaining === null && used !== null) remaining = Math.max(0, limit - used)
  if (used === null && remaining !== null) used = Math.max(0, limit - remaining)
  // 月度池重置最长 31 天（与窗口同口径取 40 天上限）。
  const resetInMs = Number.isSafeInteger(row.resetInMs) && row.resetInMs > 0 && row.resetInMs <= 40 * 86400000 ? row.resetInMs : undefined
  return {
    id, modelId, ...(label ? { label } : {}), limit,
    ...(sharePercent !== null ? { sharePercent } : {}),
    ...(used !== null ? { used } : {}),
    ...(remaining !== null ? { remaining } : {}),
    ...(resetInMs !== undefined ? { resetInMs } : {}),
    ...(row.stale === true ? { stale: true } : {}),
    ...(row.stale === true && apiQuotaAmount(row.observedAt) !== null ? { observedAt: apiQuotaAmount(row.observedAt) } : {}),
  }
}

function projectApiKeyQuota(value) {
  if (!value || typeof value !== 'object') return null
  if (['needs-console', 'unavailable', 'expired', 'error'].includes(value.status)) return { status: value.status }
  if (value.status !== 'ready') return null
  const windows = (Array.isArray(value.windows) ? value.windows : [])
    .filter(row => API_QUOTA_WINDOW_IDS.includes(row?.id))
    .map(row => {
      const window = apiQuotaWindow(row.id, row.used, row.limit, row.remaining, row.resetInMs)
      return window && row.estimate === true ? { ...window, estimate: true } : window
    }).filter(Boolean).slice(0, 8)
  const gifts = (Array.isArray(value.gifts) ? value.gifts : [])
    .map(row => apiQuotaGift(row?.modelId, row?.used, row?.limit, row?.remaining, row?.unit)).filter(Boolean).slice(0, 16)
  const caps = (Array.isArray(value.caps) ? value.caps : []).map(apiQuotaCap).filter(Boolean).slice(0, 8)
  const plan = apiQuotaPlan(value.plan)
  return {
    status: 'ready',
    ...(plan ? { plan } : {}),
    windows,
    ...(caps.length ? { caps } : {}),
    ...(gifts.length ? { gifts } : {}),
    balance: apiQuotaAmount(value.balance),
    updatedAt: apiQuotaAmount(value.updatedAt),
  }
}

function projectApiKeyRateLimit(value) {
  if (!Number.isSafeInteger(value?.until) || value.until <= 0) return null
  return { until: value.until, reason: ['rpm', 'tpm'].includes(value.reason) ? value.reason : 'unknown', estimated: value.estimated === true }
}

// ── src/client/../../lib/cot-loop-guard/options.js ──
// 思维链死循环保护的参数默认值、范围边界与校验（宿主与客户端共用，零外部依赖）。

const COT_LOOP_GUARD_DEFAULTS = Object.freeze({
  maxResumes: 2,
  emitEvents: false,
  windowChars: 2400,
  holdRepeatChars: 180,
  cutRepeatChars: 720,
  minCycleRepeats: 3,
  minPoolUnits: 16,
  maxPoolKinds: 8,
  poolShare: 0.72,
})

const COT_LOOP_GUARD_BOUNDS = Object.freeze({
  maxResumes: Object.freeze({ min: 0, max: 10, integer: true }),
  windowChars: Object.freeze({ min: 400, max: 20_000, integer: true }),
  holdRepeatChars: Object.freeze({ min: 40, max: 10_000, integer: true }),
  cutRepeatChars: Object.freeze({ min: 40, max: 20_000, integer: true }),
  minCycleRepeats: Object.freeze({ min: 2, max: 20, integer: true }),
  minPoolUnits: Object.freeze({ min: 4, max: 200, integer: true }),
  maxPoolKinds: Object.freeze({ min: 1, max: 64, integer: true }),
  poolShare: Object.freeze({ min: 0.1, max: 1, integer: false }),
})

const COT_LOOP_GUARD_NUMBER_KEYS = Object.freeze(Object.keys(COT_LOOP_GUARD_BOUNDS))
const COT_LOOP_GUARD_KEYS = Object.freeze([...COT_LOOP_GUARD_NUMBER_KEYS, 'emitEvents'])

function clampCotGuardNumber(key, value, fallback) {
  const rule = COT_LOOP_GUARD_BOUNDS[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const normalized = rule.integer ? Math.floor(value) : Math.round(value * 1000) / 1000
  if (normalized < rule.min || normalized > rule.max) return fallback
  return normalized
}

/** 宽容归一（用于读盘/快照投影/启动默认）：非法字段回退 fallback，并保证暂存 <= 切断 <= 窗口。 */
function normalizeCotLoopGuardOptions(raw, fallback = COT_LOOP_GUARD_DEFAULTS) {
  const base = fallback && typeof fallback === 'object' ? fallback : COT_LOOP_GUARD_DEFAULTS
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {
    maxResumes: clampCotGuardNumber('maxResumes', source.maxResumes, clampCotGuardNumber('maxResumes', base.maxResumes, COT_LOOP_GUARD_DEFAULTS.maxResumes)),
    emitEvents: typeof source.emitEvents === 'boolean' ? source.emitEvents : base.emitEvents === true,
    windowChars: clampCotGuardNumber('windowChars', source.windowChars, clampCotGuardNumber('windowChars', base.windowChars, COT_LOOP_GUARD_DEFAULTS.windowChars)),
    holdRepeatChars: clampCotGuardNumber('holdRepeatChars', source.holdRepeatChars, clampCotGuardNumber('holdRepeatChars', base.holdRepeatChars, COT_LOOP_GUARD_DEFAULTS.holdRepeatChars)),
    cutRepeatChars: clampCotGuardNumber('cutRepeatChars', source.cutRepeatChars, clampCotGuardNumber('cutRepeatChars', base.cutRepeatChars, COT_LOOP_GUARD_DEFAULTS.cutRepeatChars)),
    minCycleRepeats: clampCotGuardNumber('minCycleRepeats', source.minCycleRepeats, clampCotGuardNumber('minCycleRepeats', base.minCycleRepeats, COT_LOOP_GUARD_DEFAULTS.minCycleRepeats)),
    minPoolUnits: clampCotGuardNumber('minPoolUnits', source.minPoolUnits, clampCotGuardNumber('minPoolUnits', base.minPoolUnits, COT_LOOP_GUARD_DEFAULTS.minPoolUnits)),
    maxPoolKinds: clampCotGuardNumber('maxPoolKinds', source.maxPoolKinds, clampCotGuardNumber('maxPoolKinds', base.maxPoolKinds, COT_LOOP_GUARD_DEFAULTS.maxPoolKinds)),
    poolShare: clampCotGuardNumber('poolShare', source.poolShare, clampCotGuardNumber('poolShare', base.poolShare, COT_LOOP_GUARD_DEFAULTS.poolShare)),
  }
  if (out.holdRepeatChars > out.windowChars) out.holdRepeatChars = out.windowChars
  if (out.cutRepeatChars < out.holdRepeatChars) out.cutRepeatChars = out.holdRepeatChars
  if (out.cutRepeatChars > out.windowChars) out.cutRepeatChars = out.windowChars
  return out
}

/** 严格校验写补丁（用于 RPC 与设置表单）：拒绝越界、非法类型及冲突阈值。 */
function validateCotLoopGuardPatch(patch, current = COT_LOOP_GUARD_DEFAULTS) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: '思考循环保护参数无效' }
  }
  const keys = Object.keys(patch).filter(key => patch[key] !== undefined)
  if (!keys.length) return { ok: false, error: '思考循环保护参数无效' }
  const next = normalizeCotLoopGuardOptions(current)
  for (const key of keys) {
    if (!COT_LOOP_GUARD_KEYS.includes(key)) return { ok: false, error: '思考循环保护参数无效' }
    const value = patch[key]
    if (key === 'emitEvents') {
      if (typeof value !== 'boolean') return { ok: false, error: '监控事件广播开关无效' }
      next.emitEvents = value
      continue
    }
    const rule = COT_LOOP_GUARD_BOUNDS[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, error: '思考循环保护数值无效' }
    }
    if (rule.integer && !Number.isSafeInteger(value)) {
      return { ok: false, error: '思考循环保护参数须为整数' }
    }
    if (value < rule.min || value > rule.max) {
      return { ok: false, error: '思考循环保护参数超出有效范围' }
    }
    next[key] = rule.integer ? value : Math.round(value * 1000) / 1000
  }
  if (next.holdRepeatChars > next.cutRepeatChars) {
    return { ok: false, error: '暂存阈值不能大于切断阈值' }
  }
  if (next.cutRepeatChars > next.windowChars) {
    return { ok: false, error: '切断阈值不能大于检测窗口' }
  }
  return { ok: true, value: next }
}

// ── src/client/../../lib/login-url.js ──
// 登录地址校验的唯一纯函数实现：宿主与客户端共用同一套回环/HTTPS/用户信息规则。
// 调用方保留自己的错误文案；浏览器打开器额外拒绝引号与换行。
function parseLoginUrl(value, { expectedOrigin, browser = false, message = '登录地址无效' } = {}) {
  const invalid = () => { throw new Error(message) }
  if (typeof value !== 'string' || !value || value.length > 4096 || browser && /["\r\n]/.test(value)) invalid()
  let url
  try { url = new URL(value) } catch { invalid() }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) invalid()
  if (expectedOrigin && (url.origin !== expectedOrigin || url.hash)) invalid()
  return url.href
}

// ── src/client/format.js ──
// 通用展示格式化与比例计算工具（先于 core.js 加载，避免反向引用 ui.js）。
function displayNumber(value) {
  if (typeof value === 'string') return value
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('zh-CN') : '—'
}
function displayTime(value) {
  const date = new Date(value)
  if (!value || !Number.isFinite(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}
function remainingFraction(remaining, limit) {
  return typeof remaining === 'number' && limit > 0 ? Math.max(0, Math.min(1, remaining / limit)) : null
}

// ── src/client/core.js ──
// 共享常量、输入校验与 wire 归一化：把主机投影后的数据收编成视图状态。
// 视图绝不保留原始凭据或上游错误（accountsFrom/modelsFrom 等只收编白名单字段）。
// 渠道注册表在 providers/index.js；本模块不定义渠道清单，全部按注册表推导。
// （拼接机制下跨模块按名引用，注册表晚于本模块定义没关系——只在运行时取用。）

const MODEL_PAGE_SIZE = 15
// 方法集**全部由 `lib/channel-specs.js` 派生**（与宿主同一份规格表）：
// 过去这里手写了六张表与宿主并行维护，漏改任一处的表现是「按钮点了报不支持此操作」。
// 客户端白名单比宿主窄一档 —— `HOST_INTERNAL_METHODS`（签到 / 奖励的只读核实端点）
// 只给宿主调度用，见规格表里的同名常量。
const CLIENT_METHODS = clientMethodSets()
/** 单 Key 订阅渠道（商汤 Token Plan）。 */
const PLAN_METHODS = CLIENT_METHODS.plan
/** 自管单渠道（WorkBuddy）。 */
const WORKBUDDY_METHODS = CLIENT_METHODS.workbuddy
/** API Key 渠道（Agnes、云知声）共用；渠道 id 在 `payload.provider` 里带。 */
const APIKEY_METHODS = CLIENT_METHODS.apikey
/** 自管多账号渠道（AStudio / CodeArts）共用。 */
const MANAGED_METHODS = CLIENT_METHODS.managed
/** 自动化调度（与渠道无关的全局方法）。 */
const AUTOMATION_METHODS = CLIENT_METHODS.automation
/** 扩展功能动作（网页提供方选择、网页与决策显式测试）。 */
const EXTENSIONS_METHODS = CLIENT_METHODS.extensions
/** 客户端可发起的全部方法（渠道池主路径 + 全局 + 单 Key 订阅）。 */
const METHODS = CLIENT_METHODS.all
/** 统一前端 RPC 传输适配器：所有设置页与输入栏消费端共用同一通信封装。 */
function createRouterTransport(ctx) {
  return (method, payload, signal) => ctx.connection.rpc.call('/api', 'unified-router', { method, payload }, signal)
}
const WORKBUDDY_ID = 'workbuddy'
const allowed = id => PROVIDERS.some(p => p.id === id)
const packAllowed = id => PACK_PROVIDERS.some(p => p.id === id)
const text = (value, max = 160) => typeof value === 'string' ? value.slice(0, max) : ''
const textPoints = (value, max = 160) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : ''
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null
/**
 * 转接画面按「渠道 + 登录代次」归属。
 *
 * 帧由发起登录的渠道写进 `state.relay`（带 `provider` 与 `session`），**只有归属本卡的帧**
 * 才交给界面：切到别的卡立即隐藏（不做跨卡展示），切回仍在；没有转接能力的卡一律拿不到画面。
 * 旧实现只判「有没有画面」，QuWork 的登录画面会留在 CodeArts / 小浣熊卡上，
 * 取消按钮还会指向当前卡的不存在动作。
 */
function relayFrameFor(state, id) {
  const relay = state?.relay
  if (!relay || typeof relay !== 'object' || Array.isArray(relay)) return null
  return typeof relay.provider === 'string' && relay.provider === id ? relay : null
}
// 移动端判定：声明了手机登录路径的渠道（小浣熊转接、API Key 控制台反代/转接）
// 据此选择登录形态；桌面保持原有独立浏览器 / loopback 行为。
function isMobileClient() {
  return typeof navigator !== 'undefined'
    && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '')
}
const initial = provider => ({ provider, accounts: [], models: [], balances: [], statuses: {}, selected: '', loadFailed: false,
  checkin: null,
  automation: null,
  globalSettingsNotice: '',
  extensionTests: {},
  login: null, pendingDelete: null, params: {}, plan: null, planStale: false, planError: false,
  // WorkBuddy 是自管多账号快照：accounts 逐账号、models 全局、loginUrl 属登录窗口。
    workbuddy: { accounts: [], models: [], loginUrl: '' }, workbuddyReady: false, workbuddyStale: false, workbuddyResourceStale: false, workbuddyError: false, workbuddyLoginUrl: null,
  // API Key 渠道快照按渠道 id 存放：{ [id]: 快照 + ready / stale / error }。
  apikeys: {},
  // 自管多账号渠道快照按渠道 id 存放：{ [id]: 快照 + ready / stale / error / loginUrl }。
  managed: {},
  // 模型目录来源（按模型 provider）：'remote' = 真拉到上游目录，'fallback' = 离线兜底，
  // 缺省 = 未知（还没刷过）。设置页据此显示来源标识并决定是否自动补拉一次。
  modelSource: {},
  // 局部非阻塞进行中标记：{ [scope]: true }；busy 为是否有在途写操作的兼容汇总。
  pending: {},
  loading: false, busy: false, notice: '正在读取渠道状态…' })

function safeLoginUrl(value, expectedOrigin) {
  return parseLoginUrl(value, { expectedOrigin, message: '登录地址不可用' })
}
// 账号行的字段与缺省值由契约层定义（`lib/channel-contract.js` 的 `accountView`）：
// 宿主投影与客户端收编共用同一份白名单，改字段只改契约。
function accountsFrom(value, provider) {
  return (Array.isArray(value?.accounts) ? value.accounts : [])
    .filter(a => a && a.provider === provider && typeof a.id === 'string')
    .map(a => accountView(a, provider))
}
/**
 * 模型在界面状态里的**唯一键**：`provider:modelId`。
 *
 * 家族卡（Raccoon）的模型来自两个 provider，而两边的模型 id 原则上互斥、
 * 但「同一 id 在免费侧 0× / 订阅侧 >0×」这种事并不受我们控制。用组合键可以
 * 保证：模型启停、参数覆盖、React key、编辑位置都精确落到**那一个** provider
 * 的那一个模型上，不会串到另一侧。
 */
const modelKey = (provider, id) => `${text(provider, 64)}:${text(id, 256)}`
/**
 * 模型目录收编。`provider` 必传：同一份状态里可能同时存在两个 provider 的模型
 * （家族卡），每条都带上自己的 provider 与组合键。
 */
function modelsFrom(value, provider) {
  const owner = text(value?.provider, 64) || text(provider, 64)
  // 模型行的能力字段、倍率徽标与 `key` 组合键都由契约层定义（`modelView`）：
  // wire 层缺席即未知，界面据此不给对应控件（不猜模型有什么能力）。
  return (Array.isArray(value?.models) ? value.models : [])
    .filter(m => m && typeof m.id === 'string')
    .map(m => modelView({ ...m, provider: owner }, owner))
}
/**
 * 模型参数覆盖收编。键是 {@link modelKey}（`provider:modelId`），与
 * `state.models[].key` 一一对应 —— 参数编辑、摘要、分派都靠它。
 */
function paramsFrom(value, provider) {
  const source = value?.params
  if (!source || typeof source !== 'object') return {}
  const owner = text(value?.provider, 64) || text(provider, 64)
  return Object.fromEntries(Object.entries(source).filter(([id, entry]) => typeof id === 'string' && entry && typeof entry === 'object')
    .map(([id, entry]) => [modelKey(owner, id), {
      ...(number(entry.contextWindow) !== null ? { contextWindow: entry.contextWindow } : {}),
      ...(number(entry.maxTokens) !== null ? { maxTokens: entry.maxTokens } : {}),
      ...(typeof entry.reasoningEffort === 'string' && entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
      ...(typeof entry.supportsImage === 'boolean' ? { supportsImage: entry.supportsImage } : {}),
      ...(typeof entry.maxMode === 'boolean' ? { maxMode: entry.maxMode } : {}),
    }]))
}
function replaceProviderParams(params, value, provider) {
  return {
    ...Object.fromEntries(Object.entries(params).filter(([key]) => !key.startsWith(`${provider}:`))),
    ...paramsFrom(value, provider),
  }
}
function balancesFrom(value) {
  return (Array.isArray(value?.accounts) ? value.accounts : []).filter(a => a && typeof a.accountId === 'string').map(a => ({
    accountId: a.accountId, nickname: textPoints(a.nickname, 80) || '未命名账号', total: number(a.balance?.total),
    updatedAt: number(a.updatedAt), stale: Boolean(a.error),
    packages: (Array.isArray(a.balance?.packages) ? a.balance.packages : []).slice(0, 40).map(p => {
      const rawUnit = text(p.unit, 20)
      return {
        name: text(p.name, 80), remaining: number(p.remaining),
        unit: displayCreditUnit(rawUnit),
        expiresAt: number(p.expiresAt), active: p.active !== false,
        ...(p.unlimited === true ? { unlimited: true } : {}),
      }
    }),
  }))
}
// 渠道运行状态按注册表逐渠道收编（channel-pack 渠道才有；商汤由 plan 快照推导）。
function statusFrom(value) {
  return Object.fromEntries(PACK_PROVIDERS.map(({ id }) => {
    const status = value?.statuses?.[id]
    return [id, status ? { closed: status.closed === true,
      accounts: number(status.accounts?.enabled ?? status.accounts),
      totalAccounts: number(status.accounts?.total ?? status.totalAccounts ?? status.accounts?.enabled ?? status.accounts),
      models: number(status.models?.total ?? status.models) } : null]
  }))
}
const planNumber = number
function planModelFields(value) {
  const source = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const params = normalizePlanParams(source.params)
  // 旧字段 `maxTokensOverride`（商汤）：**只在来源真的声明它时**才解释，缺席 ≠ 显式清除。
  //  - 声明了真实数字 → 它是该来源的权威值，覆盖 params；
  //  - 声明 null → 只表示「已清除」，但仅当 params 自己没有真实值时才清除。
  // 真实缺陷（0.9.63 / 0.9.64）：宿主给未声明该字段的行补了 `maxTokensOverride: null`，
  // 客户端按「键存在」就用它覆盖，把真实保存的 `params.maxTokens` 抹成空 —— 编辑器显示为空、
  // 「恢复默认」算出无差异而不保存。显式清空仍按旧字段走（商汤的 params 与旧字段恒同步）。
  const legacyDeclared = Object.hasOwn(source, 'maxTokensOverride')
  const legacyMaxTokens = number(source.maxTokensOverride)
  if (legacyDeclared && (legacyMaxTokens !== null || params.maxTokens == null)) params.maxTokens = legacyMaxTokens
  return {
    vision: source.vision === true, contextWindow: number(source.contextWindow),
    maxOutputLength: number(source.maxOutputLength),
    maxOutput: number(source.maxOutput),
    ...(legacyDeclared ? { maxTokensOverride: legacyMaxTokens } : {}),
    thinkingLevels: Array.isArray(source.thinkingLevels) ? PLAN_EFFORTS.filter(level => source.thinkingLevels.includes(level)) : [],
    ...(Array.isArray(source.contextOptions) ? { contextOptions: source.contextOptions.filter(modelTokenValue).slice(0, 16) } : {}),
    ...(modelContextHints(source.contextOptionHints) ? { contextOptionHints: modelContextHints(source.contextOptionHints) } : {}),
    ...(source.contextUnavailable === true ? { contextUnavailable: true } : {}),
    thinkingToggle: source.thinkingToggle === true,
    thinkingAutomatic: source.thinkingAutomatic === true,
    params,
    defaultEffort: text(source.defaultEffort, 40), defaultVision: typeof source.defaultVision === 'boolean' ? source.defaultVision : null,
    defaultContextWindow: number(source.defaultContextWindow), defaultMaxOutputLength: number(source.defaultMaxOutputLength),
  }
}

function planSnapshotFrom(value) {
  const source = value ?? {}
  const rows = Array.isArray(source.models) ? source.models : []
  return {
    hasApiKey: source.hasApiKey === true, registerProvider: source.registerProvider === true,
    providerRegistered: source.providerRegistered === true, catalogAvailable: source.catalogAvailable === true,
    catalogError: source.catalogError === true, pollSeconds: number(source.pollSeconds), updatedAt: number(source.updatedAt),
    quota: source.quota ?? null,
    models: rows.filter(model => typeof model?.id === 'string' && model.id.length <= 256 && model.id).slice(0, 512)
      .map(model => ({ id: model.id, name: text(model.name), enabled: model.enabled !== false, ...planModelFields(model) })),
  }
}

function mergePlanSnapshot(value) {
  const plan = planSnapshotFrom(value)
  return { plan, stale: value?.snapshot?.stale === true || plan.catalogError }
}

// API Key 渠道快照：模型字段与商汤同形（planModelFields），另带目录来源与可选的用量。
// 用量只收 { error } 或 { available?, used, limit, unlimited, unit }；单位只认 USD / CNY。
// `available` 是上游直读的可用余额（真实 0 也是读数）；`used` / `limit` 缺读数时是 null，
// 界面不得把「只有可用余额」显示成「已用 0」。
function apikeyBalanceFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (value.error === true) return { error: true }
  if (value.unit !== 'USD' && value.unit !== 'CNY') return null
  const available = number(value.available)
  return { ...(available !== null ? { available } : {}), used: number(value.used), limit: number(value.limit), unlimited: value.unlimited === true,
    unit: value.unit, updatedAt: number(value.updatedAt) }
}
// 媒体诊断收编：只认安全字段（模态、模型 id/name/modality、目录来源/错误、下载主机缺失布尔）。
// 与宿主 publicMediaDiagnostic 同形；Key/token/签名 URL/主机清单/上游原文一律不进状态。
function apikeyMediaFrom(value) {
  const m = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return {
    audio: m.audio === true,
    video: m.video === true,
    models: (Array.isArray(m.models) ? m.models : []).filter(row => typeof row?.id === 'string' && row.id && row.id.length <= 256).slice(0, 64)
      .map(row => ({
        id: row.id, name: text(row.name, 160) || row.id,
        ...(row.modality === 'audio' || row.modality === 'video' ? { modality: row.modality } : {}),
      })),
    catalogSource: ['remote', 'cached', 'fallback'].includes(m.catalogSource) ? m.catalogSource : 'fallback',
    catalogError: m.catalogError === true,
    ...(m.downloadHostsMissing === true ? { downloadHostsMissing: true } : {}),
  }
}
function apikeySnapshotFrom(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const rows = Array.isArray(source.models) ? source.models : []
  return {
    hasApiKey: source.hasApiKey === true, registerProvider: source.registerProvider === true,
    providerRegistered: source.providerRegistered === true,
    catalogSource: ['remote', 'cached', 'fallback'].includes(source.catalogSource) ? source.catalogSource : 'fallback',
    catalogError: source.catalogError === true, updatedAt: number(source.updatedAt),
    models: rows.filter(model => typeof model?.id === 'string' && model.id.length <= 256 && model.id).slice(0, 512)
      .map(model => ({
        id: model.id, name: text(model.name), enabled: model.enabled !== false,
        ...(model.free === true ? { free: true } : {}),
        ...(model.paidOnly === true ? { paidOnly: true } : {}),
        ...(viewRate(model.rate) ? { rate: viewRate(model.rate) } : {}),
        ...planModelFields(model),
      })),
    balance: apikeyBalanceFrom(source.balance),
    quota: projectApiKeyQuota(source.quota),
    rateLimit: projectApiKeyRateLimit(source.rateLimit),
    // 媒体诊断（可选）：宿主声明了 media 才收编；缺席不写键（旧宿主/共用模式兼容，不报错）。
    ...(source.media && typeof source.media === 'object' && !Array.isArray(source.media) ? { media: apikeyMediaFrom(source.media) } : {}),
    toolsSupported: source.toolsSupported === true,
    toolsEnabled: source.toolsEnabled === true,
    toolsRegistered: source.toolsRegistered === true,
    // 控制台会话能力按渠道声明：宿主只对配了 consoleCredentialRef 的渠道透出
    // hasConsoleSession，这里保留「字段是否存在」语义，避免给 Agnes 也渲染控制台行。
    ...(typeof source.hasConsoleSession === 'boolean' ? { hasConsoleSession: source.hasConsoleSession } : {}),
    consoleLoginUrl: typeof source.consoleLoginUrl === 'string' ? source.consoleLoginUrl : '',
    // 控制台页面地址（规格里的 `consoleQuota.consoleUrl`）：宿主已校验 https，客户端原样透出，
    // 「打开控制台」与额度行的跳转都读它。漏收编会让这两处恒为 undefined（死入口）。
    consoleQuotaUrl: typeof source.consoleQuotaUrl === 'string' && /^https:\/\//i.test(source.consoleQuotaUrl)
      ? source.consoleQuotaUrl : '',
  }
}
// 重进设置页时恢复的渠道快照：按注册表里的渠道 id 逐个重建，未知 id 丢弃。
function apikeySnapshotsFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([id, entry]) => allowed(id) && providerById(id)?.rpcMethods === APIKEY_METHODS
    && entry && typeof entry === 'object' && !Array.isArray(entry))
    .map(([id, entry]) => [id, apikeySnapshotFrom({ ...entry, consoleLoginUrl: '' })]))
}

// WorkBuddy 用量快照：白名单字段收编（窗口、套餐、登录地址），凭据与上游
// 响应体不进快照。字段形状与 lib/workbuddy.js 的 publicWindow/publicModel 对齐：
// resetsAt 是 ISO 字符串；模型是 {id, name, 能力字段}。
const WORKBUDDY_ERROR_CODES = new Set(['not_configured', 'credential_error', 'auth_expired', 'auth_error', 'upstream_error', 'checkin_error'])
function workbuddyWindowFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const window = {
    name: text(value.name, 80), used: number(value.used), amount: number(value.amount),
    limit: number(value.limit), balance: number(value.balance), display: text(value.display, 120),
    unit: text(value.unit, 40), resetsAt: text(value.resetsAt, 40), span: number(value.span),
    expiresAt: text(value.expiresAt, 48), aside: value.aside === true,
    // 缺席表示沿用渠道规则；显式空白名单表示不匹配任何模型。
    ...managedWindowScope(value),
    runsOutAt: text(value.runsOutAt, 40), runsOut: number(value.runsOut),
    estimate: value.estimate === true,
  }
  return window.name ? window : null
}
function workbuddyModelsFrom(value) {
  return (Array.isArray(value) ? value : []).filter(m => m && typeof m === 'object' && typeof m.id === 'string' && m.id)
    .map(m => ({ id: text(m.id, 256), name: text(m.name, 160) || text(m.id, 256),
      context: number(m.context), output: number(m.output),
      ...(Number.isSafeInteger(m.maxInputLength) && m.maxInputLength > 0 ? { maxInputLength: m.maxInputLength } : {}),
      attachment: typeof m.attachment === 'boolean' ? m.attachment : null, reasoning: m.reasoning === true,
      efforts: Array.isArray(m.efforts) ? m.efforts.filter(e => typeof e === 'string').slice(0, 8) : [],
      free: m.free === true, enabled: m.enabled !== false, rate: viewRate(m.rate),
      ...(m.busyLevel !== 'unknown' && WORKBUDDY_BUSY_LEVELS.includes(m.busyLevel) ? { busyLevel: m.busyLevel } : {}),
      ...planModelFields({ ...m, thinkingLevels: m.efforts }) }))
}
// 单账号快照收编：id 缺失或非对象直接丢弃（脏行不进界面）；窗口逐条白名单归一。
function workbuddyAccountFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const id = text(value.id, 64)
  if (!id) return null
  const rawError = text(value.error, 40)
  return {
    id, name: textPoints(value.name, 80) || id, uid: text(value.uid, 120),
    // 账号开关（缺省启用）：与宿主投影、索引三处同一判据。
    enabled: value.enabled !== false,
    signedIn: value.signedIn === true, plan: text(value.plan, 160),
    signIn: text(value.signIn, 20) === 'renewed' ? 'renewed' : 'kept',
    freeTierExhausted: value.freeTierExhausted === true,
    ...(Number.isSafeInteger(value.cooldownUntil) && value.cooldownUntil > Date.now() ? {
      cooldownUntil: value.cooldownUntil,
      cooldownKind: text(value.cooldownKind, 40),
      cooldownReason: text(value.cooldownReason, 120),
    } : {}),
    reloginRequired: value.reloginRequired === true,
    restricted: value.restricted === true,
    windows: Array.isArray(value.windows) ? value.windows.slice(0, 16).map(workbuddyWindowFrom).filter(Boolean) : [],
    updatedAt: number(value.updatedAt),
    error: WORKBUDDY_ERROR_CODES.has(rawError) ? rawError : '',
    ...(value.stale === true ? { stale: true } : {}),
  }
}
// 多账号快照：{accounts:[...], models:[全局目录], loginUrl}。软失败（上游/鉴权临时
// 错误）且该账号已有读数时按 id 保留上次窗口，身份字段用本次的，整体标 stale。
function workbuddySnapshotFrom(value, previous) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const accounts = (Array.isArray(source.accounts) ? source.accounts : []).slice(0, 8)
    .map(workbuddyAccountFrom).filter(Boolean)
  // 模型目录是全局的：本次没带（如只补读快照）就沿用上次。
  const models = Array.isArray(source.models) ? workbuddyModelsFrom(source.models) : (previous?.models ?? [])
  let stale = false
  const merged = accounts.map(account => {
    const softFailed = account.error === 'upstream_error' || account.error === 'auth_error'
    const old = (previous?.accounts ?? []).find(row => row.id === account.id)
    if (softFailed && old?.signedIn && account.signedIn && old.windows.length) {
      stale = true
      const retained = old.windows.filter(window => !window.estimate || !window.resetsAt || Date.parse(window.resetsAt) > Date.now())
      return { ...account, stale: true, plan: account.plan || old.plan, windows: retained.length ? retained : account.windows,
        updatedAt: retained.length ? old.updatedAt : account.updatedAt }
    }
    return account
  })
  const modelSource = ['remote', 'cached', 'fallback'].includes(source.modelSource) ? source.modelSource : previous?.modelSource
  const enabled = typeof source.enabled === 'boolean' ? source.enabled : previous?.enabled === true
  return { workbuddy: { accounts: merged, models, modelSource, enabled, loginUrl: text(source.loginUrl, 4096) }, stale }
}

// 自管多账号渠道快照收编（与 WorkBuddy 同构，额外支持 balance / source / authMethods / enabled / registered）。
const MANAGED_ERROR_CODES = new Set(['not_configured', 'credential_error', 'auth_expired', 'auth_error', 'upstream_error', 'checkin_error', 'task_error', 'import_error', 'unsupported', 'no_web_session'])
// 浏览器缓存、宿主快照、直播与写回走同一检查：旧探测口径的结论不能在另一条路径复活。
function managedRouteFrom(value, provider) {
  const diagnostic = providerCaps(provider)?.routeDiagnostics
  const route = (diagnostic?.project ?? projectRouteObservation)(value)
  return route && diagnostic?.current ? diagnostic.current(route) : route
}

function managedAccountFrom(value, provider) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const id = text(value.id, 64)
  if (!id) return null
  const rawError = text(value.error, 40)
  const route = managedRouteFrom(value.routeObservation, provider)
  return {
    id, name: textPoints(value.name, 80) || id, uid: text(value.uid, 120),
    enabled: value.enabled !== false,
    ...(channelSpec(provider)?.capabilities.dataPolicyConsent ? { dataPolicyAgreed: value.dataPolicyAgreed === true } : {}),
    ...providerCaps(provider)?.managedServiceFields?.(provider, value.serviceInfo),
    source: ['browser', 'sms', 'local', 'credential'].includes(value.source) ? value.source : 'browser',
    signedIn: value.signedIn === true, plan: text(value.plan, 120),
    balance: number(value.balance), unit: text(value.unit, 24),
    windows: Array.isArray(value.windows) ? value.windows.slice(0, 16).map(workbuddyWindowFrom).filter(Boolean) : [],
    updatedAt: number(value.updatedAt),
    error: MANAGED_ERROR_CODES.has(rawError) ? rawError : '',
    ...(value.stale === true ? { stale: true } : {}),
    ...(route ? { routeObservation: route } : {}),
  }
}
function managedSnapshotFrom(value, previous, provider = value?.provider) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const accounts = (Array.isArray(source.accounts) ? source.accounts : []).slice(0, 8)
    .map(raw => managedAccountFrom(raw, provider)).filter(Boolean)
  const models = Array.isArray(source.models) ? workbuddyModelsFrom(source.models) : (previous?.models ?? [])
  let stale = false
  const merged = accounts.map(account => {
    const softFailed = account.error === 'upstream_error' || account.error === 'auth_error'
    const old = (previous?.accounts ?? []).find(row => row.id === account.id)
    const previousRoute = managedRouteFrom(old?.routeObservation, provider)
    if (account.signedIn && previousRoute && previousRoute.checkedAt >= (account.routeObservation?.checkedAt ?? 0)) {
      account = { ...account, routeObservation: previousRoute }
    }
    if (softFailed && old?.signedIn && account.signedIn && (old.windows.length || old.balance !== null)) {
      stale = true
      return {
        ...account, stale: true,
        plan: account.plan || old.plan,
        windows: old.windows.length ? old.windows : account.windows,
        balance: old.balance !== null ? old.balance : account.balance,
        unit: old.unit || account.unit,
        updatedAt: old.updatedAt,
      }
    }
    return account
  })
  const modelSource = ['remote', 'cached', 'fallback'].includes(source.modelSource) ? source.modelSource : previous?.modelSource
  return {
    managed: {
      enabled: typeof source.enabled === 'boolean' ? source.enabled : previous?.enabled === true,
      registered: typeof source.registered === 'boolean' ? source.registered : (previous?.registered === true),
      authMethods: Array.isArray(source.authMethods) ? source.authMethods.filter(m => ['browser', 'sms', 'local', 'credential'].includes(m)) : (previous?.authMethods ?? ['browser']),
      credentialHint: text(source.credentialHint, 160) || (previous?.credentialHint ?? ''),
      accounts: merged,
      models,
      modelSource,
      ...(channelSpec(provider)?.capabilities.dataPolicyConsent ? {
        policyBlocked: Array.isArray(source.policyBlocked) ? source.policyBlocked.slice(0, 16) : previous?.policyBlocked ?? [],
      } : {}),
      loginUrl: text(source.loginUrl, 4096),
    },
    stale,
  }
}
function managedSnapshotsFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value)
    .filter(([id, entry]) => allowed(id) && providerById(id)?.rpcMethods === MANAGED_METHODS && entry && typeof entry === 'object' && !Array.isArray(entry))
    .map(([id, entry]) => [id, managedSnapshotFrom({ ...entry, loginUrl: '' }, undefined, id).managed]))
}

// 自动化配置与任务状态收编
function automationFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const cfg = value.config && typeof value.config === 'object' ? value.config : {}
  const providers = {}
  if (cfg.providers && typeof cfg.providers === 'object' && !Array.isArray(cfg.providers)) {
    for (const [id, entry] of Object.entries(cfg.providers)) {
      if (!entry || typeof entry !== 'object') continue
      const clean = {}
      if (typeof entry.autoCheckin === 'boolean') clean.autoCheckin = entry.autoCheckin
      if (typeof entry.autoClaimRewards === 'boolean') clean.autoClaimRewards = entry.autoClaimRewards
      if (typeof entry.autoCompleteTasks === 'boolean') clean.autoCompleteTasks = entry.autoCompleteTasks
      if (typeof entry.cotLoopGuard === 'boolean') clean.cotLoopGuard = entry.cotLoopGuard
      if (typeof entry.avoidRestrictedRoutes === 'boolean') clean.avoidRestrictedRoutes = entry.avoidRestrictedRoutes
      // 付费媒体分渠道许可：缺省未授权（不是跟随全局），只有显式布尔才收编。
      if (typeof entry.audioTools === 'boolean') clean.audioTools = entry.audioTools
      if (typeof entry.videoGeneration === 'boolean') clean.videoGeneration = entry.videoGeneration
      if (typeof entry.webSearch === 'boolean') clean.webSearch = entry.webSearch
      if (typeof entry.webFetch === 'boolean') clean.webFetch = entry.webFetch
      if (typeof entry.decision === 'boolean') clean.decision = entry.decision
      if (typeof entry.decisionModel === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(entry.decisionModel)) clean.decisionModel = entry.decisionModel
      // 分渠道默认输出上限：只在上游缺输出规格时生效。
      if (Number.isSafeInteger(entry.defaultMaxOutput) && entry.defaultMaxOutput > 0) clean.defaultMaxOutput = entry.defaultMaxOutput
      if (Object.keys(clean).length) providers[id] = clean
    }
  }
  const tasks = {}
  if (value.tasks && typeof value.tasks === 'object' && !Array.isArray(value.tasks)) {
    for (const [id, entry] of Object.entries(value.tasks)) {
      if (!entry || typeof entry !== 'object') continue
      tasks[id] = {
        date: text(entry.date, 16),
        ...(entry.doneScope === 'account' || entry.doneScope === 'cycle' ? { doneScope: entry.doneScope } : {}),
        capabilities: {
          claimRewards: entry.capabilities?.claimRewards === true,
          completeTasks: entry.capabilities?.completeTasks === true,
        },
        claimRewards: Array.isArray(entry.claimRewards) ? entry.claimRewards : [],
        completeTasks: Array.isArray(entry.completeTasks) ? entry.completeTasks : [],
      }
    }
  }
  return {
    config: {
      ...(cfg.readError === true ? { readError: true } : {}),
      autoCheckin: cfg.autoCheckin !== false,
      autoClaimRewards: cfg.autoClaimRewards !== false,
      autoCompleteTasks: cfg.autoCompleteTasks === true,
      cotLoopGuard: cfg.cotLoopGuard !== false,
      avoidRestrictedRoutes: cfg.avoidRestrictedRoutes !== false,
      cotLoopGuardOptions: normalizeCotLoopGuardOptions(cfg.cotLoopGuardOptions),
      preferExpiringQuota: cfg.preferExpiringQuota === true,
      lowBalanceRotation: cfg.readError !== true && cfg.lowBalanceRotation !== false,
      raccoonUnifiedModels: cfg.raccoonUnifiedModels === true,
      quotaIngest: cfg.quotaIngest === true,
      imageGeneration: cfg.imageGeneration === true,
      // 付费媒体全局硬闸：默认关；读取失败 / 字段错型一律按关（fail-closed，
      // 与 lowBalanceRotation 同口径，宿主投影之外的第二道防线）。
      audioTools: cfg.readError !== true && cfg.audioTools === true,
      videoGeneration: cfg.readError !== true && cfg.videoGeneration === true,
      webSearch: cfg.readError !== true && cfg.webSearch === true,
      webFetch: cfg.readError !== true && cfg.webFetch === true,
      decision: cfg.readError !== true && cfg.decision === true,
      routingMode: ['manual', 'free', 'expiring', 'sticky'].includes(cfg.routingMode) ? cfg.routingMode
        : cfg.preferExpiringQuota === true ? 'expiring' : 'manual',
      providers,
    },
    tasks,
    quotaProviders: (Array.isArray(value.quotaProviders) ? value.quotaProviders : []).filter(id => typeof id === 'string' && providerById(id)),
    unifiedModelProviders: (Array.isArray(value.unifiedModelProviders) ? value.unifiedModelProviders : []).filter(id => typeof id === 'string' && providerById(id)),
    // 有效媒体 provider 名单（宿主 = 已注册 ∩ 规格能力位，按模态）。只做存在性收编：
    // 不认识的 id 丢弃；来源缺席（旧宿主 / 旧快照）按空 —— 媒体是付费面，宁可隐藏开关。
    mediaProviders: mediaProvidersFrom(value.mediaProviders),
    webProviders: webProvidersWire(value.webProviders, provider => !!providerById(provider)),
    decisionProviders: decisionProvidersWire(value.decisionProviders, provider => !!providerById(provider)),
    webProviderOptions: webProviderOptionsWire(value.webProviderOptions),
    webSelection: webSelectionWire(value.webSelection),
  }
}

/** 名单 → 客户端状态：三个模态各收编一次，输出固定含三个数组（不写 undefined 键）。 */
function mediaProvidersFrom(source) {
  const of = modality => (Array.isArray(source?.[modality]) ? source[modality] : [])
    .filter(id => typeof id === 'string' && providerById(id))
  return { image: of('image'), audio: of('audio'), video: of('video') }
}

/**
 * 某渠道某模态的媒体 provider 是否在宿主的**有效名单**里（即已注册 / 已挂载）。
 *
 * 静态 `caps.media` 只说明「本插件已实现该模态」，不等于后端此刻真的挂载了它（共用模式、
 * 懒加载未完成、账号移除后注销都会让 provider 不在名单里）。账号绑定媒体渠道据此决定媒体
 * 许可行是否出现；名单缺席一律按「未挂载」（fail-closed）。
 */
function mediaProviderMounted(state, id, modality) {
  const listed = state?.automation?.mediaProviders?.[modality]
  return Array.isArray(listed) && listed.includes(id)
}
function automationEffective(state, providerId, field) {
  const cfg = state.automation?.config
  if (!cfg) return undefined
  const override = cfg.providers?.[providerId]?.[field]
  if (typeof override === 'boolean') return override
  return cfg[field] === true
}
/**
 * 读渠道视图的能力声明（`providers/*.js` 里每个渠道自己声明的 `caps`）。
 *
 * 共享层一律通过它读渠道差异，**不写 `id === '某个渠道'`**：加渠道时只改声明，
 * 不改渲染代码。`registeredById` 覆盖全部已注册渠道（含不作为卡片渲染的家族成员）。
 */
function providerCaps(id) {
  return registeredById(id)?.caps ?? null
}

/**
 * 渠道规格里的媒体能力声明（`capabilities.media`，纯数据）透传给 `provider.caps.media`。
 *
 * 只收对象形态；规格未声明时返回 null（调用方不写该键）。共享层一律按
 * `caps.media?.audio === true` 读取，不认识渠道名。静态声明只说明本插件已实现
 * 该模态；pack 渠道还要等 P2 的有效 provider 名单贯通后才显示媒体开关。
 */
function mediaCapsOf(id) {
  const media = channelSpec(id)?.capabilities?.media
  return media && typeof media === 'object' && !Array.isArray(media) ? media : null
}

function modelDisplayName(model) {
  return readableModelName(text(model?.id, 256), text(model?.name, 160)) || '未命名模型'
}
function filterModels(models, query) {
  const needle = String(query || '').trim().toLowerCase()
  return models.filter(m => !needle || `${m.id} ${m.name} ${modelDisplayName(m)}`.toLowerCase().includes(needle))
}

// ── src/client/quota-model.js ──
// 额度窗口、积分包汇总与跨渠道额度展示纯函数。
// 集中放置供设置页与输入栏额度药丸共用，避免 store/quota.js 依赖 providers/* 私有实现。

function windowRemainingAmount(window) {
  if (!window) return null
  if (typeof window.balance === 'number' && Number.isFinite(window.balance)) return window.balance
  if (typeof window.amount === 'number' && Number.isFinite(window.amount) && window.limit > 0) {
    return Math.max(0, Math.round((window.limit - window.amount) * 10000) / 10000)
  }
  return null
}
function windowRemainingNote(window, unitText = window?.unit || '') {
  const remaining = windowRemainingAmount(window)
  if (remaining === null) return false
  return `剩余 ${displayNumber(remaining)}${window.limit > 0 ? ` / ${displayNumber(window.limit)}` : ''}${unitText ? ` ${unitText}` : ''}`
}
const displayCreditUnit = unit => /^credits?$/i.test(String(unit || '').trim()) ? '积分' : String(unit || '').trim()
function quotaPercent(fraction) {
  return `${fraction > 0 && fraction < 0.01 ? '<1' : Math.floor(fraction * 100 + 1e-9)}%`
}
function quotaPercentText(fraction) {
  if (!Number.isFinite(fraction)) return ''
  if (fraction <= 0) return '0%'
  if (fraction < 0.001) return '<0.1%'
  const percent = Math.round(Math.min(1, fraction) * 1000) / 10
  return `${displayNumber(fraction < 1 ? Math.min(99.9, percent) : percent)}%`
}
function quotaValue(value, unit) {
  return `${displayNumber(value)}${unit ? ` ${unit}` : ''}`
}
/**
 * 百分比窗口：上游只给 0..100 的比例（`unit` 是 `%`），`limit: 100` 是**刻度不是额度**。
 * 把 `100 / 100 %` 当成「100 额度 / 上限 100」渲染出来是纯噪音（它恒等于「剩余 100%」）。
 */
function isPercentWindow(window) {
  return String(window?.unit ?? '').trim() === '%'
}
/**
 * 说明性窗口：既没有剩余也没有上限、只有上游给的一句文本（典型是「套餐到期 2027-01-01」）。
 * 它**不是额度**：不当主指标、不画余量条、文本原样呈现（不能套「已用 …」）。
 */
function isNoteWindow(window) {
  if (!window || isPercentWindow(window)) return false
  if (windowRemainingAmount(window) !== null) return false
  for (const key of ['limit', 'used', 'amount']) {
    if (typeof window[key] === 'number' && Number.isFinite(window[key])) return false
  }
  return typeof window.display === 'string' && window.display.trim() !== ''
}
/**
 * 纯余额窗口：既没有上限也没有已用，剩余恰好等于账号余额 —— 它只是把余额行又说了一遍
 * （余额行已经在账号行上给出同一个数），不单独成条。
 */
function isBalanceEchoWindow(window, balance) {
  if (!window || typeof balance !== 'number' || !Number.isFinite(balance)) return false
  if (typeof window.limit === 'number' && Number.isFinite(window.limit) && window.limit > 0) return false
  if (Number.isFinite(window.used) || Number.isFinite(window.amount)) return false
  return windowRemainingAmount(window) === balance
}
function quotaWindow(window, caps = {}, showStandalone = false) {
  const style = caps.quotaWindow ?? caps
  const { limit, used, unit } = window
  const unitText = (style.creditUnit ? displayCreditUnit(unit) : unit) || (style.noFraction ? '积分' : '')
  const remaining = windowRemainingAmount(window)
  const percent = isPercentWindow(window)
  const note = isNoteWindow(window)
  const fraction = style.noFraction || note ? null : (remainingFraction(remaining, limit) ?? (used === null ? null : Math.min(1, Math.max(0, 1 - used / 100))))
  const expiry = window.expiresAt || (style.noFraction ? window.resetsAt : '') || window.runsOutAt
  // 已用完的额度不再带「到期 / 预计用尽」：剩余为 0 时到期时刻没有意义。
  // 周期重置时间（resetsAt）仍照常显示，它说明下一次额度何时恢复。
  const exhausted = remaining === 0 || (percent && fraction === 0)
  // 说明性窗口的文本里已经写了日期时不再重复一遍「到期 …」。
  const noteDated = note && /\d{4}-\d{2}-\d{2}/.test(window.display)
  const resetKind = style.resetKind ?? 'reset'
  const number = value => typeof value === 'number' && Number.isFinite(value) ? displayNumber(Math.round(value * 100) / 100) : displayNumber(value)
  let value
  if (note) {
    value = window.display
  } else if (percent) {
    // 比例窗口只说比例：上游 `display`（如「剩余 100%」）优先，否则按比例现算。
    value = window.display || (Number.isFinite(fraction) ? `剩余 ${quotaPercentText(fraction)}` : '')
  } else if (remaining !== null) {
    value = `${number(remaining)}${limit > 0 ? ` / ${number(limit)}${unitText ? ` ${unitText}` : ''}` : unitText ? ` ${unitText}` : ''}`
    if (!style.noFraction && Number.isFinite(fraction) && limit > 0) value += ` · ${quotaPercentText(fraction)}`
  } else if (Number.isFinite(fraction)) {
    value = quotaPercentText(fraction)
  } else if (style.noFraction && window.display) {
    value = window.display
  } else if (showStandalone && !window.display && Number.isFinite(window.amount)) {
    value = `已用 ${quotaValue(window.amount, unitText)}`
  } else if (showStandalone && !window.display && Number.isFinite(limit)) {
    value = `上限 ${quotaValue(limit, unitText)}`
  } else {
    // 上游 `display` 是它的原话（可能已经是「0 / 500」这种完整读数），不替它加「已用」。
    value = window.display || ''
  }
  return {
    label: window.name, fraction, primary: !style.noFraction && !window.aside && !note, meter: !style.noFraction && Number.isFinite(fraction),
    value,
    note: window.estimate ? '估算' : '',
    reset: resetKind === 'reset' ? window.resetsAt : '',
    cycleEnd: resetKind === 'cycleEnd' ? window.resetsAt : '', expires: noteDated || exhausted ? '' : expiry,
    expiringAmount: expiry === window.runsOutAt && window.runsOut > 0 ? quotaValue(window.runsOut, unitText) : '',
  }
}
function quotaWindowItem(window, caps = {}, showStandalone = false) {
  const detail = quotaWindow(window, caps, showStandalone)
  const style = caps.quotaWindow ?? caps
  const unitText = (style.creditUnit ? displayCreditUnit(window.unit) : window.unit) || (style.noFraction ? '积分' : '')
  // 已用完的额度不再显示「到期 / 预计用尽」：剩余为 0 时到期时刻没有意义。
  // 周期重置时间（resetsAt）仍照常显示，它说明下一次额度何时恢复。
  const exhausted = windowRemainingAmount(window) === 0 || (isPercentWindow(window) && detail.fraction === 0)
  const notes = [
    window.estimate ? '估算' : '',
    Number.isFinite(window.amount) && !(showStandalone && detail.value.startsWith('已用 ')) ? `已用 ${displayNumber(Math.round(window.amount * 100) / 100)}${unitText ? ` ${unitText}` : ''}` : '',
    detail.reset ? `重置 ${displayTime(detail.reset)}` : '',
    detail.cycleEnd ? `周期结束 ${displayTime(detail.cycleEnd)}` : '',
    detail.expires && !exhausted ? `${(caps.quotaWindow ?? caps)?.expiryKind === 'runsOut' ? '预计用尽' : '到期'} ${displayTime(detail.expires)}${detail.expiringAmount ? ` · ${detail.expiringAmount}` : ''}` : '',
  ].filter(Boolean)
  return { label: detail.label, fraction: detail.fraction, value: detail.value, notes }
}

function displayCreditPackages(packages) {
  const grouped = new Map()
  const ordered = []
  for (const pkg of Array.isArray(packages) ? packages : []) {
    if (!pkg) continue
    const rawName = pkg.name || ''
    const key = `${rawName}\0${pkg.active !== false ? '1' : '0'}\0${pkg.unit || ''}\0${pkg.unlimited === true ? '1' : '0'}`
    let entry = grouped.get(key)
    if (!entry) {
      entry = { base: pkg, count: 0, knownRemaining: false, remaining: 0, expiresAt: null, unlimited: pkg.unlimited === true }
      grouped.set(key, entry)
      ordered.push(entry)
    }
    entry.count += 1
    entry.unlimited ||= pkg.unlimited === true
    if (typeof pkg.remaining === 'number' && Number.isFinite(pkg.remaining)) {
      entry.knownRemaining = true
      entry.remaining += pkg.remaining
    }
    if (typeof pkg.expiresAt === 'number' && Number.isFinite(pkg.expiresAt) && pkg.expiresAt > 0) {
      entry.expiresAt = entry.expiresAt === null ? pkg.expiresAt : Math.min(entry.expiresAt, pkg.expiresAt)
    }
  }
  return ordered.map(({ base, count, knownRemaining, remaining, expiresAt, unlimited }) => {
    const total = knownRemaining ? Math.round(remaining * 100) / 100 : null
    // 已用完的包不显示到期时间；剩余未知（null）不当作零。
    const exhausted = total !== null && total <= 0
    return count === 1 ? { ...base, ...(unlimited ? { unlimited: true, remaining: null } : {}), exhausted: unlimited ? false : exhausted } : {
      ...base,
      ...(unlimited ? { unlimited: true } : {}),
      name: `${base.name || '额度包'}（${count} 笔）`,
      remaining: unlimited ? null : total,
      expiresAt,
      exhausted: unlimited ? false : exhausted,
    }
  })
}

const percentMetric = fraction => typeof fraction === 'number' && Number.isFinite(fraction)
  ? { value: quotaPercentText(fraction), fraction }
  : undefined

/**
 * 「免费额度面」渠道的空额度识别。
 *
 * 有的渠道给免费用户一个额度恒为 0 的账户面（Agnes）：这既不是读取失败，也不能
 * 当成「没额度」显示 —— 界面要说「免费用户（额度读取为 0）」，否则用户会以为出了问题。
 *
 * 判据只看数据形状，**与渠道名无关**。是否启用由渠道视图的能力声明 `freeTier` 决定
 * （见 `providers/apikey.js` 的 `apiKeyChannel`），共享层不写 `id === 'agnes'`。
 */
function isFreeTierIdle(quota, balance) {
  if (quota?.status === 'ready') {
    const bal = typeof quota.balance === 'number' && Number.isFinite(quota.balance) ? quota.balance : 0
    const windows = Array.isArray(quota.windows) ? quota.windows : []
    const hasPositive = windows.some(w =>
      (typeof w?.remaining === 'number' && w.remaining > 0) ||
      (typeof w?.limit === 'number' && w.limit > 0) ||
      (typeof w?.used === 'number' && w.used > 0))
    const hasZero = quota.balance === 0 || windows.some(w => w?.remaining === 0 || w?.limit === 0 || w?.used === 0)
    return bal <= 0 && !hasPositive && hasZero
  }
  if (balance && typeof balance === 'object' && !balance.error) {
    return balance.used === 0 && (balance.limit === null || balance.limit <= 0)
  }
  return false
}

function isPermanentCreditPackage(pkg, providerId) {
  if (!pkg || pkg.active === false) return false
  const expires = pkg.expiresAt ?? pkg.expires
  if (typeof expires === 'number' && Number.isFinite(expires) && expires > 0) return false
  if (typeof expires === 'string' && expires.trim() && Number.isFinite(Date.parse(expires))) return false
  const name = String(pkg.name || pkg.label || '').trim()
  if (/每日|赠送|活动|签到|会员|套餐|月度|周|日额度|体验|福利|新手|邀请|资源包|daily|gift|trial|member|monthly|weekly/i.test(name)) return false
  if (/永久|充值|购买|预付|星火|基础积分|按需积分|加购|permanent|prepaid|top[\s-]?up|buy/i.test(name)) return true
  // 哪些包名在本渠道算「永久积分」：由渠道声明（如 Raccoon 家族的「奖励积分」）。
  const permanentNames = providerCaps(providerId)?.permanentPackageNames
  if (Array.isArray(permanentNames) && permanentNames.includes(name)) return true
  return false
}

function workbuddyAccountCredits(windows) {
  const list = Array.isArray(windows) ? windows : []
  const creditWindows = list.filter(win => win && /^credits?$/i.test(String(win.unit || '').trim()) && windowRemainingAmount(win) !== null)
  if (!creditWindows.length) return null
  const totalWin = creditWindows.find(win => /^(?:Total credits|总 Credits)$/i.test(win.name))
  const creditsWin = creditWindows.find(win => /^Credits$/i.test(win.name))
  const extraWin = creditWindows.find(win => /^Extra credits$/i.test(win.name))
  const prepaidWin = creditWindows.find(win => /^Prepaid credits$/i.test(win.name))
  const selected = selectedCreditWindows(creditWindows)
  if (!selected.length) return null
  const amount = Math.round(selected.reduce((sum, win) => sum + windowRemainingAmount(win), 0) * 100) / 100
  const rawUnit = selected.find(win => win.unit)?.unit || creditWindows.find(win => win.unit)?.unit || 'credits'
  const unit = displayCreditUnit(rawUnit) || '积分'
  const nonAsideFracs = creditWindows.filter(win => !win.aside && win.limit > 0)
    .map(win => Math.min(1, Math.max(0, windowRemainingAmount(win) / win.limit)))
  const allFracs = nonAsideFracs.length ? nonAsideFracs : creditWindows.filter(win => win.limit > 0)
    .map(win => Math.min(1, Math.max(0, windowRemainingAmount(win) / win.limit)))
  const fraction = allFracs.length ? Math.min(...allFracs) : null
  const subWindows = prepaidWin
    ? (totalWin && creditsWin && extraWin ? [creditsWin, extraWin, prepaidWin]
      : [totalWin ?? creditsWin, extraWin && !totalWin ? extraWin : null, prepaidWin].filter((w, i, arr) => w && arr.indexOf(w) === i))
    : []
  const packages = subWindows.length > 1
    ? subWindows.map(win => ({
      name: win.name,
      remaining: windowRemainingAmount(win),
      unit,
      expiresAt: win.expiresAt || win.runsOutAt || (win === prepaidWin ? '' : win.resetsAt) || '',
      active: true,
    }))
    : []
  return { amount, unit, fraction, packages, selected }
}

function summarizePoolCredits(rows, providerId) {
  const validRows = Array.isArray(rows) ? rows : []
  const totalsOnly = providerCaps(providerId)?.quotaAccount?.windowDetailsOnly === true
  let total = 0, knownCount = 0, temporary = 0, permanent = 0, packageCount = 0
  let unit = '积分'
  for (const row of validRows) {
    if (row?.unit) unit = row.unit
    const rowAmount = typeof row?.amount === 'number' && Number.isFinite(row.amount) ? row.amount : null
    if (rowAmount !== null) {
      total += rowAmount
      knownCount += 1
    }
    // 窗口存在重叠时不能用窗口之和拆分总额，也不能由差额推算永久积分。
    if (totalsOnly) continue
    const pkgs = Array.isArray(row?.packages) ? row.packages : []
    let rowPkgSum = 0, rowHasPkg = false
    for (const pkg of pkgs) {
      if (!pkg || pkg.active === false) continue
      const rem = typeof pkg.remaining === 'number' && Number.isFinite(pkg.remaining)
        ? pkg.remaining
        : (typeof pkg.balance === 'number' && Number.isFinite(pkg.balance) ? pkg.balance : null)
      if (rem === null || rem < 0) continue
      rowHasPkg = true
      packageCount += 1
      rowPkgSum += rem
      if (isPermanentCreditPackage(pkg, providerId)) permanent += rem
      else temporary += rem
    }
    if (!rowHasPkg && rowAmount !== null && rowAmount > 0) {
      temporary += rowAmount
    } else if (rowHasPkg && rowAmount !== null && rowAmount > rowPkgSum + 1e-6) {
      permanent += (rowAmount - rowPkgSum)
    }
  }
  const known = knownCount > 0
  const hasPackages = packageCount > 0
  const fmt = value => `${displayNumber(Math.round(value * 100) / 100)}`
  const totalText = `${fmt(total)}${unit ? ` ${unit}` : ''}`
  const splitText = `临时 ${fmt(temporary)} · 永久 ${fmt(permanent)}`
  return {
    known,
    count: validRows.length,
    unit,
    total: Math.round(total * 100) / 100,
    temporary: Math.round(temporary * 100) / 100,
    permanent: Math.round(permanent * 100) / 100,
    hasPackages,
    splitText,
    summary: !known ? '' : hasPackages ? `${totalText}（${splitText}）` : totalText,
  }
}

function apikeyMoney(value, unit) {
  return typeof value === 'number' && Number.isFinite(value)
    ? `${unit === 'CNY' ? '¥' : '$'}${value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : '—'
}

function apiQuotaMillions(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return displayNumber(value)
  const millions = Math.round(value / 1e6 * 100) / 100
  return `${millions === 0 && value > 0 ? '<0.01' : displayNumber(millions)}M`
}

function apiQuotaValueText(row, prefix = true, capabilities = {}) {
  const percent = row.id?.endsWith('-percent')
  if (percent) {
    if (row.remaining !== null) return `${prefix ? '剩余 ' : ''}${displayNumber(row.remaining)}%`
    return `已用 ${displayNumber(row.used)}%`
  }
  const format = capabilities.creditDetail ? displayNumber : capabilities.creditMillions ? apiQuotaMillions : displayNumber
  const value = `${row.remaining === null ? `已用 ${format(row.used)}` : `${prefix ? '剩余 ' : ''}${format(row.remaining)}`}${row.limit === null ? '' : ` / ${format(row.limit)}`}`
  const fraction = remainingFraction(row.remaining, row.limit)
  return capabilities.creditMillions && fraction !== null ? `${value} · ${quotaPercentText(fraction)}` : value
}

function apiQuotaResetHint(row, at, now = Date.now()) {
  if (!Number.isFinite(at) || at <= 0 || at > now || !row.resetInMs) return ''
  const minutes = Math.ceil((row.resetInMs - (now - at)) / 60000)
  if (minutes <= 0) return ''
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes / 60) % 24
  const coarse = row.id === 'weekly-points' || row.id === 'weekly-percent' || row.id?.startsWith('monthly-')
    || row.id?.endsWith('-monthly')
  if (coarse && minutes <= 60) return '约 1 小时内重置'
  if (minutes === 1) return '约 1 分钟内重置'
  const duration = [days && `${days} 天`, hours && `${hours} 小时`, !coarse && minutes % 60 && `${minutes % 60} 分钟`].filter(Boolean).join(' ')
  return duration ? `约 ${duration}后重置` : ''
}

const senseNovaQuotaStatus = {
  'needs-console': '未登录', expired: '登录已失效', error: '额度读取失败',
}

function senseNovaQuotaPools(quota, model) {
  if (quota?.status !== 'ready' || !Array.isArray(quota.pools)) return []
  if (!model) return quota.pools
  const matches = quota.pools.filter(pool => Array.isArray(pool?.modelIds) && pool.modelIds.includes(model))
  const hasCredit = pool => {
    const windows = [pool?.window5h, pool?.window7d].filter(Boolean)
    const unknown = windows.some(row => !Number.isFinite(row.remaining))
    const positive = windows.some(row => Number.isFinite(row.remaining) && row.remaining > 0)
    const drained = windows.some(row => Number.isFinite(row.limit) && row.limit > 0 && row.remaining === 0)
    const grantActive = Number.isFinite(pool?.grantBalance) && pool.grantBalance > 0 &&
      (!Number.isFinite(pool?.nearestGrantExpiry) || pool.nearestGrantExpiry * 1000 > Date.now())
    return !drained && (unknown || positive || grantActive)
  }
  const rank = pool => (hasCredit(pool) ? 0 : 1) * 2 + (['dedicated', 'flash'].includes(String(pool.poolType ?? '').toLowerCase()) ? 0 : 1)
  // 专属池优先，但耗尽后必须让仍有余额的通用池成为摘要；两者都保留展示。
  return [...matches].sort((a, b) => rank(a) - rank(b))
}

function senseNovaQuotaDetails(pool) {
  const windows = [[pool.window5h, '5 小时积分'], [pool.window7d, '7 天积分']].flatMap(([row, label]) => !row ? [] : [{
    label, fraction: remainingFraction(row.remaining, row.limit),
    value: row.limit > 0 ? `${displayNumber(row.remaining)} / ${displayNumber(row.limit)} 积分` : `${displayNumber(row.remaining)} 积分`,
    reset: row.resetAt ? row.resetAt * 1000 : null,
  }])
  // 赠送积分为 0 时不占一行：既没有余额也没有到期时间，它只是「没有赠送额度」这句废话。
  if (Number.isFinite(pool.grantBalance) && pool.grantBalance > 0) {
    const expired = Number.isFinite(pool.nearestGrantExpiry) && pool.nearestGrantExpiry * 1000 <= Date.now()
    windows.push({ label: '赠送积分', value: expired ? '已失效' : `${displayNumber(pool.grantBalance)} 积分`,
      expires: !expired && pool.nearestGrantExpiry ? pool.nearestGrantExpiry * 1000 : null,
      expiringAmount: !expired && pool.nearestGrantExpiringBalance > 0 ? `${displayNumber(pool.nearestGrantExpiringBalance)} 积分` : '' })
  }
  return windows
}

// ── src/client/checkin-model.js ──
// 签到与自动任务的状态投影、动作三态与结果文案。

const checkinEnabled = (state, id) => state.checkin?.providers?.[id]?.enabled
  ?? (state.checkin?.providers?.[id] ? state.checkin.enabled : undefined)
const taskScope = (provider, mode) => `tasks:${provider}:${mode}`

const AUTOMATION_OUTCOME_LABELS = {
  done: '已完成', 'already-claimed': '已签到', inactive: '活动未开启', ineligible: '暂不符合条件',
  empty: '暂无可领', failed: '失败', pending: '待确认', settling: '待结算', 'not-claimed': '可领未领', unsupported: '暂无记录',
}

function taskMessage(value, mode, querying = false, { provider = value?.provider, accountId } = {}) {
  const records = Array.isArray(value?.results) ? value.results : []
  if (!records.length) return '没有可操作的账号。'
  const rewardMessage = mode === 'claimRewards' && providerCaps(provider)?.rewardMessage
  if (rewardMessage) return rewardMessage(records, { querying, accountId })
  const counts = new Map()
  for (const record of records) {
    const kind = record.outcome?.kind
    const failed = querying && mode === 'checkin' && record.queryFailed === true
    const done = kind === 'claimed' || kind === 'already-claimed'
    const evidence = mode === 'checkin' && ['pending', 'claimed'].includes(kind)
      ? checkinEvidenceLabel(record.outcome?.pendingReason, kind) : null
    const label = failed && !done ? '状态读取失败'
      : evidence ?? (kind === 'claimed' || kind === 'completed' ? record.repeated ? '已完成' : '成功'
        : Object.hasOwn(AUTOMATION_OUTCOME_LABELS, kind) ? AUTOMATION_OUTCOME_LABELS[kind] : '待确认')
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const topic = mode === 'checkin' ? '签到' : mode === 'completeTasks' ? '任务' : '奖励'
  const local = querying && records.every(record => record.verified !== true && record.queryFailed !== true) ? '（本地记录）' : ''
  return `${topic}${querying ? '状态' : mode === 'completeTasks' ? '执行' : '领取'}${local}：${Array.from(counts, ([label, count]) => `${count} 个${label}`).join('，')}。`
}
const TASK_LABELS = {
  claimed: '奖励已领', completed: '任务已完成', done: '已完成',
  empty: '暂无可领', failed: '任务失败', pending: '待确认', unsupported: '暂不支持',
}
function taskEntry(state, providerId, mode, accountId) {
  const row = state.automation?.tasks?.[providerId]?.[mode]?.find(item => item.accountId === accountId)
  if (!row) return null
  const label = Object.hasOwn(TASK_LABELS, row.kind) ? TASK_LABELS[row.kind] : null
  if (!label) return null
  const ok = row.kind === 'claimed' || row.kind === 'completed' || row.kind === 'done'
  // 「额度增长即确认」时把本次到账量写进标签，文案主体不变。
  const points = Number.isFinite(row.points) && row.points > 0 ? row.points : null
  const text = points === null ? label : `${label} +${points}`
  // 宿主只在「有退避票据（明确未提交）」时才会真正再提交：主记录一律不删（见 auto-tasks.js
  // 的 runOnce），所以除票据外的一切已入账状态——含 empty / unsupported——手动点下去都不会
  // 打上游。按钮必须如实锁住，否则用户点得动却什么都不会发生。
  const once = state.automation?.tasks?.[providerId]?.doneScope === 'account'
  return {
    // 一次性事项（账号级账本）完成后**不再挂标签**：那是一次性的成就记录，
    // 不是持续状态。旧实现把它永久留在每一行上（「已完成 +3000」），把账号行
    // 占满且 +3000 是累计额度、不是本次到账，越看越像还没领（2026-12-13 用户报障）。
    // 失败 / 待确认等未完成状态照旧显示，用户才知道要处理。
    tag: once && ok ? null : [text, ok ? 'success' : row.kind === 'empty' ? undefined : 'warn'],
    row, kind: row.kind, done: ok, once,
    locked: ok || row.retryable !== true,
  }
}

/**
 * 签到动作的三态：**已完成**（按钮不再出现，状态已在标签里）/ **今天不能重试**（留着并写明原因）/
 * 可点。已完成仍给按钮只会留下一个永远点不动的灰按钮；不能重试却不写原因就是死路。
 */
function checkinActionState(entry) {
  if (!entry) return { hidden: false, disabled: false, reason: undefined, label: '签到' }
  if (entry.kind === 'claimed' || entry.kind === 'already-claimed') return { hidden: true }
  // 今天已有确定失败、或可核实的 pending 且宿主允许重试：按钮直接叫「重试签到」，不必让用户猜灰不灰。
  // 被上游拒绝、或宿主今天不收重试时保持「签到」并写明原因——按钮名不能许诺做不到的事。
  const failed = ['failed', 'inactive', 'ineligible'].includes(entry.kind)
  if (entry.rejected) return { hidden: false, disabled: true, rejected: true, label: '签到', reason: '上游拒绝领取：重试无益，等下一个周期。' }
  if (!entry.locked) return { hidden: false, disabled: false, reason: undefined, label: failed || entry.kind === 'pending' ? '重试签到' : '签到' }
  return { hidden: false, disabled: true, label: '签到', reason: entry.kind === 'pending'
    ? '今日提交结果未确认：用「查询状态」核实，不会重复提交。'
    : '今天已有记录且不能重试，等下一个周期。' }
}

/** 奖励 / 任务动作的三态，语义同 `checkinActionState`；原因按账本作用域给。 */
function taskActionState(entry) {
  if (!entry) return { hidden: false, disabled: false, reason: undefined }
  if (entry.done) return { hidden: true }
  if (!entry.locked) return { hidden: false, disabled: false, reason: undefined }
  if (entry.kind === 'pending') return { hidden: false, disabled: true, reason: '已提交，结果未确认：用「查询状态」核实，不会重复提交。' }
  return { hidden: false, disabled: true, reason: entry.once
    ? '一次性事项已处理过，不会重复提交。'
    : '今天已有记录，等下一个周期再试。' }
}
function claimMessage(value, provider) {
  const results = Array.isArray(value?.results) ? value.results : []
  if (!results.length) return '没有可领取的账号。'
  const count = kind => results.filter(r => r.outcome?.kind === kind).length
  let result = `领取结果：${count('claimed')} 个成功，${count('already-claimed')} 个已领，${count('inactive')} 个暂不可领，${count('ineligible')} 个不符合条件，${count('failed')} 个失败。`
  for (const reason of ['no-response', 'response-unconfirmed', undefined]) {
    const pending = results.filter(r => r.outcome?.kind === 'pending' && checkinPendingReason(r.outcome?.pendingReason) === reason).length
    if (pending) result += `${pending} 个${checkinEvidenceLabel(reason, 'pending')}。`
  }
  const creditUnconfirmed = results.filter(r => r.outcome?.kind === 'claimed' && r.outcome?.pendingReason === 'response-unconfirmed').length
  if (creditUnconfirmed) result += `其中 ${creditUnconfirmed} 个积分未确认。`
  // 需要用户去官方客户端开通时给的具体入口：渠道自行声明，缺省是通用说法。
  if (results.some(r => r.outcome?.actionRequired)) {
    result += providerCaps(provider)?.claimActionHint ?? '每日额度开通入口：官方客户端。'
  }
  return result
}
function checkinEvidenceLabel(reason, kind) {
  if (reason === 'no-response') return '签到未收到结果'
  if (reason === 'response-unconfirmed') return kind === 'claimed' ? '已签到 · 积分未确认' : '已收到回包 · 积分未确认'
  return kind === 'pending' ? '签到结果未核实' : null
}

const CHECKIN_LABELS = {
  claimed: '已签到', 'already-claimed': '已签到', inactive: '签到活动未开启',
  ineligible: '签到条件未满足', failed: '签到失败', pending: '签到待确认',
}
function checkinEntry(state, provider, accountId) {
  const current = state.checkin?.providers?.[provider]
  if (!current) return null
  const date = new Date(Date.now() + (8 - current.resetHour) * 3_600_000).toISOString().slice(0, 10)
  if (current.date !== date) return null
  const account = current.accounts?.find(account => account.accountId === accountId)
  const kind = account?.kind
  // 渠道可以覆盖通用签到文案（如 CodeArts 的签到入口在活动页，「未参会」与
  // 「查不到记录」是两件事）。覆盖优先，缺省回落到通用表。
  const overrides = providerCaps(provider)?.checkinLabels ?? {}
  const label = checkinEvidenceLabel(account?.pendingReason, kind)
    ?? (Object.hasOwn(overrides, kind) ? overrides[kind] : null)
    ?? (Object.hasOwn(CHECKIN_LABELS, kind) ? CHECKIN_LABELS[kind] : null)
  const actionRequired = account?.actionRequired === true
  const rejected = account?.rejected === true
  const finalLabel = rejected ? '无权限领取' : actionRequired ? '需到官网领取' : label
  if (!finalLabel) return null
  // 只有前后余额净增量才能用「+N」；上游奖励额只说明活动给了多少，不能冒充余额增量。
  const pendingReason = checkinPendingReason(account?.pendingReason)
  const credit = !pendingReason && Number.isFinite(account.credit) && account.credit > 0 ? account.credit : null
  const text = credit === null ? finalLabel
    : account.creditEvidence === 'balance' ? `${finalLabel} +${credit}` : `${finalLabel} · 奖励${credit}`
  return {
    tag: [text, kind === 'claimed' || kind === 'already-claimed' ? 'success' : 'warn'],
    locked: account.retryable !== true,
    // 动作侧要区分「已完成」（按钮不该再出现）与「今天不能重试」（按钮留着但说明原因），
    // 只看 `locked` 分不开这两种，所以把原始结论一并给出。
    kind,
    retryable: account.retryable === true,
    actionRequired,
    rejected,
  }
}

// ── src/client/store/pending.js ──
// 局部非阻塞状态锁：把全局单布尔 busy 拆分为按操作域追踪的 pending 映射。
// 同一 scope 防止重复提交，不同 scope（例如改模型参数与切换自动化开关、或不同账号操作）互不阻塞。
// 路由检测、短信等人机验证等待可以登记 pending 来锁重复提交，但不计入全局 busy。
function createPendingTracker(onChange) {
  const counts = new Map()
  const blockingCounts = new Map()

  const snapshot = () => Object.fromEntries([...counts.entries()].filter(([, n]) => n > 0).map(([key]) => [key, true]))
  // busy 只反映会禁用整页的阻塞操作；非阻塞 pending 仍出现在 snapshot 中供局部按钮使用。
  const hasAny = () => blockingCounts.size > 0
  const has = scope => (counts.get(scope) ?? 0) > 0

  function enter(scope = 'global', { blocking = true } = {}) {
    counts.set(scope, (counts.get(scope) ?? 0) + 1)
    if (blocking) blockingCounts.set(scope, (blockingCounts.get(scope) ?? 0) + 1)
    onChange?.(snapshot(), hasAny())
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (counts.get(scope) ?? 1) - 1
      if (next <= 0) counts.delete(scope)
      else counts.set(scope, next)
      if (blocking) {
        const nextBlocking = (blockingCounts.get(scope) ?? 1) - 1
        if (nextBlocking <= 0) blockingCounts.delete(scope)
        else blockingCounts.set(scope, nextBlocking)
      }
      onChange?.(snapshot(), hasAny())
    }
  }

  const enterNonBlocking = scope => enter(scope, { blocking: false })

  function clear() {
    counts.clear()
    blockingCounts.clear()
  }

  return { enter, enterNonBlocking, has, hasAny, snapshot, clear }
}

// ── src/client/store/cache.js ──
// 客户端轻量首屏恢复缓存：只用于冷启动秒开展示公开快照字段，权威数据与持久化仍在 Host 侧。

// ===== 渠道级缓存（sessionStorage）=====
//
// 解决的就是用户报的这句：「每次点进去都『没有信息，正在拉取』」。
// 切回**已经读过的**渠道时先用上次的数据把界面填上，后台照常静默刷新；
// 重进设置页（宿主重挂载）也恢复上次结果。
//
// 缓存里只放**公开投影后**的渠道自有字段（accountsFrom / modelsFrom /
// balancesFrom / paramsFrom 的产物）——凭据与上游原始错误从来不在这些形状里，
// 所以读回来的条目也不需要额外脱敏，只需按白名单重新收编一次（防手改/脏数据）。
const CACHE_STORAGE_KEY = 'eac-unified-router-cache-v1'
// 目录来源只有主机回报的两个结论；其它值一律不收。
const CACHE_MODEL_SOURCES = new Set(['remote', 'cached', 'fallback'])
/**
 * 把持久化条目收编成可信的渠道自有数据。`provider` 是条目所属渠道（卡片 id）。
 *
 * 非对象 → null（调用方直接丢弃）。逐字段白名单：
 * - accounts：`accountsFrom` 已按 `a.provider === provider` 过滤并收编；
 * - models：缓存里的模型是**已归一形状**（带 provider/key），不能整体喂
 *   `modelsFrom`——那样会把家族卡两侧都归到宿主 provider。这里先过滤脏行，
 *   按 `m.provider` 分组，只保留本渠道的模型面，每侧各自 `modelsFrom`；
 * - balances：缓存形状 {accountId, nickname, total, packages}，适配回 wire 形状后
 *   复用 `balancesFrom`；
 * - params：只保留键命中收编后模型的条目，值按 paramsFrom 的字段口径挑；
 * - modelSource / selected / at：白名单取值，非法值退回缺省。
 */
function sanitizeCacheEntry(entry, provider) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const accounts = accountsFrom({ accounts: Array.isArray(entry.accounts) ? entry.accounts : [] }, provider)
  // 模型按 provider 分组：家族卡（raccoon）两侧各一份目录，键是 `provider:modelId`。
  const sides = modelProvidersOf(provider)
  const grouped = new Map(sides.map(side => [side, []]))
  for (const row of Array.isArray(entry.models) ? entry.models : []) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    if (typeof row.id !== 'string' || !row.id || typeof row.provider !== 'string') continue
    // 组合键必须与 id/provider 自洽，否则这一行不知道自己属于哪一侧。
    if (row.key !== modelKey(row.provider, row.id)) continue
    grouped.get(row.provider)?.push(row)
  }
  const models = sides.flatMap(side => modelsFrom({ models: grouped.get(side) }, side))
  const balances = balancesFrom({ accounts: (Array.isArray(entry.balances) ? entry.balances : [])
    .filter(b => b && typeof b === 'object' && !Array.isArray(b) && typeof b.accountId === 'string')
    .map(b => ({ accountId: b.accountId, nickname: b.nickname, updatedAt: b.updatedAt, error: b.stale === true,
      balance: { total: b.total, packages: b.packages } })) })
  const knownKeys = new Set(models.map(model => model.key))
  const rawParams = entry.params && typeof entry.params === 'object' && !Array.isArray(entry.params) ? entry.params : {}
  const params = Object.fromEntries(Object.entries(rawParams)
    .filter(([key, value]) => knownKeys.has(key) && value && typeof value === 'object' && !Array.isArray(value))
    .map(([key, value]) => [key, {
      ...(number(value.contextWindow) !== null ? { contextWindow: value.contextWindow } : {}),
      ...(number(value.maxTokens) !== null ? { maxTokens: value.maxTokens } : {}),
      ...(typeof value.reasoningEffort === 'string' && value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}),
      ...(typeof value.supportsImage === 'boolean' ? { supportsImage: value.supportsImage } : {}),
      ...(typeof value.maxMode === 'boolean' ? { maxMode: value.maxMode } : {}),
    }]))
  const rawSource = entry.modelSource && typeof entry.modelSource === 'object' ? entry.modelSource : {}
  const modelSource = Object.fromEntries(sides
    .filter(side => CACHE_MODEL_SOURCES.has(rawSource[side]))
    .map(side => [side, rawSource[side]]))
  const selected = typeof entry.selected === 'string' && accounts.some(a => a.id === entry.selected) ? entry.selected : ''
  return { accounts, models, balances, params, modelSource, selected, at: number(entry.at) ?? 0 }
}
/**
 * 读持久化缓存。storage 无效 / 读或解析失败 → null（调用方按「没有缓存」处理）。
 *
 * 只收 channel-pack 渠道，且排除商汤、WorkBuddy：它们的数据在 plan / workbuddy
 * 快照里（已由 sharedCards 跨渠道保留），不属于本案的渠道自有缓存。
 */
function readChannelCache(storage) {
  if (!storage || typeof storage.getItem !== 'function') return null
  let raw
  try { raw = storage.getItem(CACHE_STORAGE_KEY) } catch { return null }
  if (typeof raw !== 'string' || !raw) return null
  let parsed
  try { parsed = JSON.parse(raw) } catch { return null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const source = parsed.channels && typeof parsed.channels === 'object' && !Array.isArray(parsed.channels) ? parsed.channels : {}
  // 卡片快照（商汤 / WorkBuddy）：只有它们能让那两张渠道 tab 在**点进去之前**也有数字。
  const cards = sanitizeCardSnapshots(parsed)
  const channels = {}
  for (const [provider, entry] of Object.entries(source)) {
    if (!packAllowed(provider) || provider === PLAN_PROVIDER_ID || provider === WORKBUDDY_ID) continue
    const clean = sanitizeCacheEntry(entry, provider)
    if (clean) channels[provider] = clean
  }
  return { channels, statuses: statusFrom({ statuses: parsed.statuses }),
    plan: cards.plan ?? null, workbuddy: cards.workbuddy ?? null,
    // 读回的快照是上次的结果：标记 ready 让首屏直接显示，随后由实时读取覆盖。
    apikeys: Object.fromEntries(Object.entries(cards.apikeys).map(([id, entry]) => [id, { ...entry, ready: true, stale: false, error: false }])),
    managed: Object.fromEntries(Object.entries(cards.managed).map(([id, entry]) => [id, { ...entry, ready: true, stale: false, error: false, loginUrl: '' }])) }
}
/**
 * 写持久化缓存。存储不可用（隐私模式、配额满、宿主无 sessionStorage）时静默忽略：
 * 缓存只是体验优化，写失败不该影响任何一次读取。
 */
/**
 * 卡片快照的**白名单收编**（商汤 plan / WorkBuddy / API Key / 自管多账号渠道）。
 *
 * 快照里没有任何凭据（登录令牌在凭据服务里），读回时逐字段重建。
 */
function sanitizeCardSnapshots(parsed) {
  const plan = parsed?.plan && planSnapshotFrom(parsed.plan)
  const cachedModels = Array.isArray(parsed?.workbuddy?.models)
    ? parsed.workbuddy.models.map(model => {
      if (!model || typeof model !== 'object' || Array.isArray(model)) return model
      const { busyLevel: _busyLevel, ...row } = model
      return row
    }) : undefined
  const workbuddy = parsed?.workbuddy && workbuddySnapshotFrom({
    accounts: parsed.workbuddy.accounts, models: cachedModels, enabled: parsed.workbuddy.enabled,
  }).workbuddy
  return { plan, workbuddy, apikeys: apikeySnapshotsFrom(parsed?.apikeys), managed: managedSnapshotsFrom(parsed?.managed) }
}

function writeChannelCache(storage, channels, statuses, cards = {}) {
  if (!storage || typeof storage.setItem !== 'function') return
  try {
    storage.setItem(CACHE_STORAGE_KEY, JSON.stringify({
      v: 2, channels: channels || {}, statuses: statuses || {},
      // 卡片快照：只存展示所需的计数字段（见 sanitizeCardSnapshots）。
      ...sanitizeCardSnapshots(cards),
      at: Date.now(),
    }))
  } catch { /* 缓存写失败不提示用户：下次进页面照常读一次。 */ }
}

function cacheStorage() {
  try { if (globalThis.localStorage) return globalThis.localStorage } catch { /* Storage unavailable. */ }
  try { if (globalThis.sessionStorage) return globalThis.sessionStorage } catch { /* Storage unavailable. */ }
  return null
}

function restoredRouterState(provider, cache = readChannelCache(cacheStorage())) {
  const channel = cache?.channels[provider]
  const hasManaged = providerById(provider)?.rpcMethods === MANAGED_METHODS && !!cache?.managed?.[provider]
  return {
    ...initial(provider), ...channel, notice: '',
    loading: !channel && (packAllowed(provider) || !(provider === PLAN_PROVIDER_ID ? cache?.plan
      : provider === WORKBUDDY_ID ? cache?.workbuddy : hasManaged ? cache?.managed?.[provider] : cache?.apikeys?.[provider])),
    statuses: cache?.statuses ?? {},
    ...(cache?.apikeys ? { apikeys: cache.apikeys } : {}),
    ...(cache?.managed ? { managed: cache.managed } : {}),
    ...(cache?.plan ? { plan: cache.plan, planStale: !!cache.plan.catalogError } : {}),
    ...(cache?.workbuddy ? { workbuddy: cache.workbuddy, workbuddyReady: true } : {}),
  }
}

function createClientCache(persisted) {
  const channelCache = new Map(Object.entries(persisted?.channels ?? {}))

  function persistCards(state) {
    writeChannelCache(cacheStorage(), Object.fromEntries(channelCache), state.statuses, {
      plan: state.plan,
      workbuddy: state.workbuddyReady ? state.workbuddy : null,
      apikeys: Object.fromEntries(Object.entries(state.apikeys ?? {}).filter(([, entry]) => entry?.ready === true)),
      managed: Object.fromEntries(Object.entries(state.managed ?? {}).filter(([, entry]) => entry?.ready === true)),
    })
  }

  function rememberChannel(provider, state) {
    if (!packAllowed(provider) || provider === PLAN_PROVIDER_ID || provider === WORKBUDDY_ID) return
    channelCache.set(provider, {
      accounts: state.accounts, models: state.models, balances: state.balances,
      params: state.params, modelSource: state.modelSource, selected: state.selected,
      at: Date.now(),
    })
    persistCards(state)
  }

  return {
    get: provider => channelCache.get(provider) ?? null,
    clear: () => channelCache.clear(),
    rememberChannel,
    persistCards,
  }
}

// ── src/client/store/sync.js ──
// Host 快照同步器：Client 只通过增量游标消费 Host 快照，与 Host 后台定时采集彻底解耦。
function createHostSync({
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

// ── src/client/store/extensions.js ──
// 扩展功能共享动作：由统一设置页的 createRouterStore 提供状态与快照轮询。

function validateExtensionsRpc(method, payload) {
  if (AUTOMATION_METHODS.has(method)) {
    if (payload?.provider !== undefined && !allowed(payload.provider) && !packAllowed(payload.provider)) throw new Error('不支持此渠道')
    return true
  }
  if (EXTENSIONS_METHODS.has(method)) {
    if (method === 'extensions.setWebProvider') {
      if (!['search', 'fetch'].includes(payload?.capability) || typeof payload?.providerId !== 'string') throw new Error('网页提供方无效')
    } else if (method === 'extensions.testDecision') {
      if (typeof payload?.provider !== 'string' || payload.state === undefined || !payload.questions || typeof payload.questions !== 'object' || Array.isArray(payload.questions)) {
        throw new Error('决策测试参数无效')
      }
    } else if (!allowed(payload?.provider) && !packAllowed(payload?.provider)) throw new Error('不支持此渠道')
    return true
  }
  return false
}

function createExtensionsActions({ request, pending, getState, publish, writes, isDisposed, bumpWriteRevision, afterWrite }) {
  return {
    async setAutomationConfig(patch, { globalNotice = false } = {}) {
      if (isDisposed() || pending.has('automation')) return false
      const noticeKey = globalNotice ? 'globalSettingsNotice' : 'notice'
      const controller = new AbortController()
      writes.add(controller)
      const release = pending.enter('automation')
      bumpWriteRevision()
      if (globalNotice) publish({ globalSettingsNotice: '', notice: '' })
      try {
        const value = await request('automation.setConfig', patch, controller.signal)
        if (!isDisposed()) {
          // 保存期间开始的读取也可能带着写入前的快照。
          bumpWriteRevision()
          const next = automationFrom(value)
          publish({
            ...(next ? { automation: next, automationFailed: false } : {}),
            [noticeKey]: globalNotice ? '全局设置已保存。' : '自动化设置已保存。',
            ...(globalNotice ? { notice: '' } : { globalSettingsNotice: '' }),
          })
        }
        return true
      } catch {
        if (!isDisposed()) publish({
          [noticeKey]: globalNotice ? '全局设置保存失败，请重试。' : '自动化设置保存失败。',
          ...(globalNotice ? { notice: '' } : { globalSettingsNotice: '' }),
        })
        return false
      } finally {
        writes.delete(controller)
        release()
        // 释放锁之后再重读（持锁时 busy 为真，读回来会被当作写期间的旧读丢弃）。
        if (!isDisposed()) afterWrite()
      }
    },
    async testWebProvider(provider, capability, input = {}) {
      const scope = `extensions:web:${provider}:${capability}`
      const resultKey = `web:${provider}:${capability}`
      if (isDisposed() || pending.has(scope)) return false
      const controller = new AbortController()
      writes.add(controller)
      const release = pending.enterNonBlocking(scope)
      const isFetch = capability === 'fetch'
      publish({ notice: isFetch ? '正在测试网页抓取…' : '正在测试网页搜索…', globalSettingsNotice: '' })
      try {
        const value = await request('extensions.test', { provider, capability, ...input }, controller.signal)
        const ok = value?.ok === true
        const count = Number.isSafeInteger(value?.count) && value.count >= 0 ? value.count : 0
        const message = ok
          ? (isFetch ? `网页抓取测试成功，获取 ${displayNumber(count)} 字符。` : `网页搜索测试成功，返回 ${displayNumber(count)} 条结果。`)
          : (value?.message || '网页能力测试失败。')
        if (!isDisposed()) {
          publish({
            notice: message,
            globalSettingsNotice: '',
            extensionTests: { ...getState().extensionTests, [resultKey]: { ok, capability, count: ok ? count : undefined, message, at: Date.now() } },
          })
        }
        return ok
      } catch {
        const message = '网页能力测试失败，请稍后重试。'
        if (!isDisposed()) {
          publish({
            notice: message,
            globalSettingsNotice: '',
            extensionTests: { ...getState().extensionTests, [resultKey]: { ok: false, capability, message, at: Date.now() } },
          })
        }
        return false
      } finally {
        writes.delete(controller)
        release()
      }
    },
    async testDecisionProvider(provider, input = {}) {
      const scope = `extensions:decision:${provider}`
      const resultKey = `decision:${provider}`
      if (isDisposed() || pending.has(scope)) return false
      const controller = new AbortController()
      writes.add(controller)
      const release = pending.enterNonBlocking(scope)
      publish({ notice: '正在测试结构化决策…', globalSettingsNotice: '' })
      try {
        const value = await request('extensions.testDecision', { provider, ...input }, controller.signal)
        const ok = value?.ok === true
        const target = `${value?.provider ?? provider}/${value?.model ?? '默认模型'}`
        const message = ok
          ? `结构化决策测试成功：${target}。`
          : (value?.message || '结构化决策测试失败。')
        if (!isDisposed()) {
          publish({
            notice: message,
            globalSettingsNotice: '',
            extensionTests: {
              ...getState().extensionTests,
              [resultKey]: {
                ok,
                provider: value?.provider ?? provider,
                model: value?.model,
                answers: value?.answers,
                usage: value?.usage,
                latencyMs: value?.latencyMs,
                message,
                at: Date.now(),
              },
            },
          })
        }
        return ok
      } catch {
        const message = '结构化决策测试失败，请稍后重试。'
        if (!isDisposed()) {
          publish({
            notice: message,
            globalSettingsNotice: '',
            extensionTests: { ...getState().extensionTests, [resultKey]: { ok: false, provider, message, at: Date.now() } },
          })
        }
        return false
      } finally {
        writes.delete(controller)
        release()
      }
    },
    async setWebProvider(capability, providerId) {
      const scope = `extensions:web-select:${capability}`
      if (isDisposed() || pending.has(scope)) return false
      const controller = new AbortController()
      writes.add(controller)
      const release = pending.enter(scope)
      bumpWriteRevision()
      publish({ notice: '正在保存网页提供方…', globalSettingsNotice: '' })
      try {
        const value = await request('extensions.setWebProvider', { capability, providerId }, controller.signal)
        if (!isDisposed()) {
          bumpWriteRevision()
          publish({ notice: value?.ok === true ? '网页提供方已保存。' : '网页提供方保存失败。', globalSettingsNotice: '' })
        }
        return value?.ok === true
      } catch {
        if (!isDisposed()) publish({ notice: '网页提供方保存失败，请稍后重试。', globalSettingsNotice: '' })
        return false
      } finally {
        writes.delete(controller)
        release()
        if (!isDisposed()) afterWrite()
      }
    },
  }
}

// ── src/client/store/route-checks.js ──
// 路由检测状态机：独立非阻塞 pending、串行探测、进度发布与写版本保护。
function createRouteCheckController({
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

// ── src/client/store/login-relay.js ──
// 账号池与自管登录共用一份画面控制器。短请求登录另有独立的回执轮询，
// 不等截图返回才查登录结果；长请求登录由请求本身报告终态。
function createLoginRelays({ getState, request, publish, isDisposed }) {
  let active = null
  const available = () => typeof globalThis.crypto?.getRandomValues === 'function'
    && typeof setTimeout === 'function' && typeof clearTimeout === 'function'
  const owns = (provider, session) => !!active && active.provider === provider && active.session === session
  const current = (provider, session) => owns(provider, session) && getState().provider === provider
  const visible = () => typeof document === 'undefined' || !document.hidden

  function begin(provider, { managed = false, onCancel } = {}) {
    if (active || !available()) {
      publish({ notice: active ? '已有转接正在进行，请先取消。' : '此浏览器不支持转接登录。' })
      return null
    }
    const session = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
    const owner = { provider, relaySession: session }
    const controller = new AbortController(), timers = new Set()
    const deadline = Date.now() + 600_000
    const mine = () => owns(provider, session) && !isDisposed()
    function finish() {
      if (!mine()) return false
      active = null
      controller.abort()
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      const state = getState()
      publish({ ...(state.relayOwner?.session === session ? { relayOwner: null } : {}),
        ...(relayFrameFor(state, provider)?.session === session ? { relay: null } : {}) })
      return true
    }
    function cancel(reason = 'user') {
      if (!finish()) return Promise.resolve(false)
      const posted = request('relay.cancel', owner).catch(() => ({ ok: false }))
      onCancel?.(session)
      if (reason !== 'silent' && getState().provider === provider) publish({ notice: reason === 'timeout'
        ? '登录已超时，请重试。' : reason === 'failed' ? '转接连接中断，请重新登录。' : '已取消转接登录。' })
      return posted
    }
    function schedule(fn, delay) {
      if (!mine()) return
      const timer = setTimeout(() => {
        timers.delete(timer)
        if (!mine()) return
        if (Date.now() >= deadline) return cancel('timeout')
        return fn()
      }, delay)
      timers.add(timer)
      timer?.unref?.()
    }
    function repeat(fn, initial, interval, foreground = true) {
      let failures = 0
      const tick = async () => {
        if (!foreground || (current(provider, session) && visible())) {
          try { await fn(controller.signal); failures = 0 }
          catch { if (++failures >= 5 && mine()) return cancel('failed') }
        }
        schedule(tick, interval)
      }
      schedule(tick, initial)
    }
    function watch(check) {
      if (!mine()) return
      let missingFrames = 0
      repeat(async signal => {
        const frame = await request(managed ? 'managed.relayFrame' : 'relay.frame', owner, signal)
        if (!current(provider, session) || !visible()) return
        const image = frame?.image
        // 启动阶段可短暂无帧。浏览器断开时底层也可能只返回空帧，而非抛错。
        if (image) missingFrames = 0
        else if (++missingFrames >= 75) return cancel('failed')
        let url = ''
        try { const page = new URL(frame.url); if (page.protocol === 'https:') url = page.origin } catch {}
        publish({ relay: image ? { provider, session, image, url, width: frame.width, height: frame.height,
          inputCall: [managed ? `${provider}RelayInput` : 'relayInput', session],
          cancelCall: [managed ? `${provider}CancelLogin` : 'relayCancel', session] } : null })
      }, managed ? 800 : 600, 400)
      // 回执只查本地凭据，不抓图。切卡后仍须收终态，否则已经成功的登录会挡住下一次转接。
      if (check) repeat(check, 600, 1500, false)
    }
    function input(event) {
      if (!current(provider, session) || relayFrameFor(getState(), provider)?.session !== session) return Promise.resolve({ ok: false })
      return request(managed ? 'managed.relayInput' : 'relay.input', { ...event, ...owner }, controller.signal).catch(() => ({ ok: false }))
    }
    active = { provider, session, watch, finish, cancel, input }
    if (managed) publish({ relayOwner: { provider, session } })
    schedule(() => cancel('timeout'), 600_000)
    return active
  }
  return {
    begin, available, owns, current,
    input: (provider, session, event) => current(provider, session) ? active.input(event) : Promise.resolve({ ok: false }),
    cancel: (provider, session) => current(provider, session) ? active.cancel() : Promise.resolve(false),
    expire: (provider, session) => owns(provider, session) && active.cancel('timeout'),
    finish: (provider, session) => owns(provider, session) && active.finish(),
    dispose() { if (active) void active.cancel('silent') },
  }
}

// ── src/client/store/index.js ──
// Pure state controller: the view never retains raw credentials or upstream errors.
// 模块化拆分：pending.js（局部非阻塞锁）+ cache.js（首屏轻量缓存）+ sync.js（Host 快照游标同步）+ 本门面。
const LOAD_RETRY_DELAYS_MS = Object.freeze([300, 800, 1800])

function createRouterStore(call, provider = PROVIDERS[0].id) {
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

  const sharedCards = () => Object.fromEntries(sharedFields.map(field => [field, state[field]]))
  const publish = patch => {
    if (disposed) return
    const next = { ...patch }
    if (typeof next.notice === 'string' && next.notice !== '' && next.globalSettingsNotice === undefined) next.globalSettingsNotice = ''
    if (typeof next.globalSettingsNotice === 'string' && next.globalSettingsNotice !== '' && next.notice === undefined) next.notice = ''
    state = { ...state, ...next }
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
    } else if (validateExtensionsRpc(method, payload)) {
      // 自动化与扩展方法校验已收敛至 store/extensions.js，由统一设置页共用。
    } else if (method.startsWith('relay.')) {
      if (method !== 'relay.start' && (!payload?.provider || !payload?.relaySession)) throw new Error('请求已结束')
    } else if (method === 'managed.relayFrame' || method === 'managed.relayInput') {
      // 转接画面与输入只属于**当前卡**：切走后残留的回调（迟到的轮询、旧面板的事件）不得再向宿主发请求。
      if (payload?.provider !== state.provider) throw new Error('转接画面已不属于当前渠道')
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

  const routeChecks = createRouteCheckController({
    getState: () => state,
    publish,
    request,
    pending,
    lifetime,
    isDisposed: () => disposed,
    getRevision: () => revision,
    getWriteRevision: () => writeRevision,
    bumpWriteRevision: () => { writeRevision++ },
    hasSnapshots: () => sync.hasSnapshots(),
    readHostSnapshotsAfterWrite: () => sync.readHostSnapshotsAfterWrite(),
  })
  const { refreshRouteStatus, runRouteChecks, cancelRouteChecks } = routeChecks

  const relays = createLoginRelays({ getState: () => state, isDisposed: () => disposed, request, publish })
  const loginFor = target => {
    const login = logins.get(target)
    if (login && Date.now() - login.createdAt < 10 * 60_000) return login
    if (login?.relay) void relays.expire(target, login.session)
    logins.delete(target)
    return null
  }

  // 自动和手动检查共用同一个在途请求及终态。登录成功后的首次读取绕过旧快照。
  const checking = new WeakMap()
  function checkLogin(channel, login, signal, manual = false) {
    if (checking.has(login)) return checking.get(login)
    const check = (async () => {
      const value = await request('login.poll', { provider: familyOwnerOf(channel), accountId: login.accountId }, signal)
      if (logins.get(channel) !== login || disposed) return false
      if (!value?.done) {
        if (manual && state.provider === channel) publish({ notice: '尚未完成，请继续授权。' })
        return true
      }
      if (login.relay) relays.finish(channel, login.session)
      logins.delete(channel)
      writeRevision++
      if (state.provider !== channel) return true
      publish({ login: null })
      const read = value.success && load(channel, false, true, { live: true })
      const ticket = revision
      const refreshed = await read
      if (!disposed && ticket === revision && state.provider === channel && !logins.has(channel)) publish({
        notice: !value.success ? '登录失败，请重新添加账号。'
          : refreshed ? '登录成功，账号列表已刷新。' : '登录成功，但账号列表读取失败，请刷新重试。',
      })
      return true
    })().finally(() => checking.delete(login))
    checking.set(login, check)
    return check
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
      await new Promise(resolve => {
        const timer = setTimeout(() => { loginUrlTimers.delete(timer); resolve() }, LOAD_RETRY_DELAYS_MS[attempt])
        loginUrlTimers.add(timer)
      })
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
    const target = familyOwnerOf(targetProvider || state.provider)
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

  function scopeOf(method, payload, channel) {
    if (AUTOMATION_METHODS.has(method)) return 'automation'
    if (EXTENSIONS_METHODS.has(method)) return 'extensions'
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
      if (!disposed && state.provider === channel && !(options.relay && controller.signal.aborted)) publish({ notice: controller.signal.aborted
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
    retryHostSnapshots: () => sync.readHostSnapshotsForced(),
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
      request, publish, mutate, planMutate, loadManaged, loginUrlTimers, writes, relays,
      runRouteChecks, cancelRouteChecks,
      persistCards: () => cache.persistCards(state),
      rememberChannel: target => cache.rememberChannel(target, state),
    }))),
    message(notice) { publish({ notice }) },
    clearGlobalSettingsNotice() { publish({ globalSettingsNotice: '' }) },
    ...createExtensionsActions({
      request,
      pending,
      getState: () => state,
      publish,
      writes,
      isDisposed: () => disposed,
      bumpWriteRevision: () => { writeRevision++ },
      afterWrite: () => { if (sync.hasSnapshots()) sync.readHostSnapshotsAfterWrite() },
    }),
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
      const payload = { provider: target, mode, ...(accountId ? { accountId } : {}) }
      publish({ notice: querying ? '正在查询状态…' : mode === 'completeTasks' ? '正在执行任务…' : `正在领取${providerCaps(target)?.rewardName ?? '奖励'}…` })
      try {
        const value = await request(querying ? 'automation.query' : 'automation.run', payload, controller.signal)
        // 与 mutate / setAutomationConfig 同口径：执行期间发起的快照读取可能带着执行前的状态，
        // 成功后再递增一次写版本，让那些旧读作废。
        writeRevision++
        if (!disposed && state.provider === target) publish({ notice: taskMessage(value, mode, querying, payload) })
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
    async startLogin() {
      const channel = state.provider
      const existing = loginFor(channel)
      if (existing) { publish({ login: existing, notice: '已有登录等待中，请继续完成。' }); return false }
      if (disposed || state.loading || pending.has(`login:${channel}`)) return false
      const loginProvider = familyOwnerOf(channel)
      const mobile = providerById(channel)?.caps?.relayLogin === true && isMobileClient()
      const controller = new AbortController()
      const clear = session => {
        if (!session || logins.get(channel)?.session !== session) return
        logins.delete(channel)
        if (state.provider === channel) publish({ login: null })
      }
      const attempt = mobile && relays.available()
      const relay = attempt ? relays.begin(channel, { onCancel(session) { controller.abort(); clear(session) } }) : null
      if (attempt && !relay) return false
      if (relay) {
        const waiting = { relay: true, session: relay.session, createdAt: Date.now() }
        logins.set(channel, waiting); publish({ login: waiting })
      }
      const ok = await mutate('account.create', { provider: loginProvider, ...(relay ? { method: 'relay', relaySession: relay.session } : {}) }, {
        controller, relay: !!relay, blocking: !relay, refresh: false, progress: '正在准备登录…',
        message: value => value.loginMode === 'relay' ? '请在下方画面完成授权。'
          : mobile ? '转接不可用，请在运行宿主的设备上用浏览器完成授权。' : '登录地址已准备好，请点打开登录页面完成授权。',
        result(value) {
          if (!value?.accountId || typeof value.accountId !== 'string' || controller.signal.aborted) throw new Error('登录未准备好')
          const confirmed = value.loginMode === 'relay'
          if (confirmed && (!relay || value.relaySession !== relay.session || !relays.owns(channel, relay.session))) throw new Error('转接登录未就绪，请重试。')
          if (!confirmed) relay?.finish()
          const login = { accountId: value.accountId, createdAt: Date.now(), ...(confirmed
            ? { relay: true, session: relay.session } : { url: safeLoginUrl(value.loginUrl) }) }
          logins.set(channel, login)
          if (state.provider === channel) publish({ login })
          if (confirmed) relay.watch(signal => checkLogin(channel, login, signal))
        },
      })
      if (!ok && relay) { relay.cancel('silent'); clear(relay.session) }
      return !!ok
    },
    relayInput(session, event) { return relays.input(state.provider, session, event) },
    relayCancel(session) { return relays.cancel(state.provider, session) },
    pollLogin(accountId) {
      const channel = state.provider
      const login = loginFor(channel)
      if (accountId && login?.accountId !== accountId) return Promise.resolve(false)
      if (!login) { publish({ login: null, notice: '登录等待已结束，请重新添加账号。' }); return Promise.resolve(false) }
      if (!login.accountId || pending.has(`login:${channel}`)) return Promise.resolve(false)
      const release = pending.enter(`login:${channel}`)
      publish({ notice: '正在检查登录…' })
      return checkLogin(channel, login, lifetime.signal, true).catch(() => {
        if (state.provider === channel && logins.get(channel) === login) publish({ notice: '检查失败，请重试。' })
        return false
      }).finally(release)
    },
    forgetLogin(accountId) {
      const channel = state.provider
      const login = logins.get(channel)
      if (!login || (accountId && accountId !== login.accountId)) return
      if (login.relay) return relays.cancel(channel, login.session)
      logins.delete(channel); publish({ login: null, notice: '已结束等待；已打开的授权流程可能仍在进行。' })
    },
    dispose() {
      if (disposed) return
      relays.dispose()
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
      routeChecks.dispose()
      writes.clear(); listeners.clear(); logins.clear(); autoRefreshed.clear()
      pending.clear()
      cache.clear()
    },
  }
  return store
}

// ── src/client/styles.js ──
// 设置页样式：所有颜色都先走宿主语义变量（--dsw-*）；
// 本地亮色/暗色只承担无宿主变量时的回退（系统色彩媒体查询 + 显式
// light/dark、data-theme、data-color-scheme 选择器）。
//
// 排版约定（改这里之前先读）：
// 1. 颜色 / 间距 / 圆角 / 字阶**只用本文件的变量**，业务分支里不写魔法值；
// 2. 间距走 4/8 网格（--eac-s1…--eac-s6），字号只用 --eac-fs-*；
// 3. 强调色只有一个（--eac-accent），状态色只表达真实语义，不做装饰底色；
// 4. 重复条目用**列表**（.eac-row-item / .eac-model 的紧凑形态），不叠卡片；
// 5. 动效只碰 opacity / transform / 颜色，并响应对 reduced-motion 的关闭。
const CLIENT_STYLES = `
:where(.eac-settings,.eac-context-pill,.eac-quota-pill,.eac-quota-popover,.eac-image-result,.eac-media-result){
  --eac-surface:var(--dsw-alias-bg-layer-1,#fff);--eac-subtle:color-mix(in srgb,currentColor 4%,transparent);
  --eac-hover:color-mix(in srgb,currentColor 7%,transparent);--eac-text:var(--dsw-alias-label-primary,CanvasText);
  --eac-muted:color-mix(in srgb,currentColor 66%,transparent);--eac-faint:color-mix(in srgb,currentColor 60%,transparent);
  --eac-border:color-mix(in srgb,currentColor 20%,transparent);--eac-divider:color-mix(in srgb,currentColor 12%,transparent);
  --eac-accent:#3b82f6;--eac-accent-strong:#2563eb;--eac-accent-text:#1d4ed8;--eac-on-accent:#fff;
  /* 基础块特异度为 0：暗色媒体查询与显式 dark/light 选择器都能覆盖它。原先写在 .eac-settings 上，
     暗色主题下原生控件（滚动条 / 输入框 / select）的 color-scheme 仍是 light。 */
  color-scheme:light;
  --eac-success:#22c55e;--eac-warn:#eab308;--eac-danger:#ef4444;--eac-shadow:0 1px 2px rgba(16,24,40,.04);
  --eac-s1:4px;--eac-s2:8px;--eac-s3:12px;--eac-s4:16px;--eac-s5:24px;--eac-s6:32px;
  --eac-r-sm:8px;--eac-r:12px;--eac-r-lg:14px;
  --eac-r-pill:999px;--eac-segment-gap:1px;--eac-segment-pad:2px;--eac-segment-inline:7px;--eac-fs-segment:11px;
  --eac-segment-border:rgba(128,128,128,.3);--eac-segment-selected:color-mix(in srgb,#3b82f6 16%,transparent);
  --eac-context-tip-gap:6px;--eac-context-tip-width:260px;--eac-context-tip-layer:50;
  --eac-quota-width:340px;--eac-quota-height:520px;--eac-quota-min-height:26px;
  --eac-quota-shadow:0 12px 32px rgba(0,0,0,.28);
  --eac-fs-xs:11px;--eac-fs-sm:12px;--eac-fs:13px;--eac-fs-lg:15px;--eac-fs-xl:20px;
  --eac-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
}
.eac-settings{
  position:relative;display:flex;flex-direction:column;gap:var(--eac-s4);width:100%;max-width:1040px;margin:0 auto;padding:var(--eac-s2) var(--eac-s2) var(--eac-s6);
  min-width:0;box-sizing:border-box;container-type:inline-size;container-name:eac;color:var(--eac-text);font-size:var(--eac-fs);line-height:1.55;
}
.eac-settings *{box-sizing:border-box}
.eac-settings button,.eac-settings input,.eac-settings select,.eac-settings textarea{font:inherit}
.eac-settings button{touch-action:manipulation}
.eac-settings :focus-visible{outline:2px solid var(--eac-accent);outline-offset:2px}
.eac-settings input::placeholder{color:var(--eac-faint);opacity:1}
.eac-settings h2,.eac-settings h3,.eac-settings p{margin:0}
.eac-settings-nav{display:flex;min-width:0;padding:var(--eac-s2) var(--eac-s4);border:1px solid var(--eac-border);border-radius:var(--eac-r);background:var(--eac-surface)}
.eac-settings-nav .eac-panel-tab[aria-selected=true]{border-bottom-color:transparent;background:color-mix(in srgb,var(--eac-accent) 10%,transparent);color:var(--eac-text);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--eac-accent) 35%,transparent)}
.eac-settings-view{display:flex;flex-direction:column;gap:var(--eac-s4);min-width:0}
.eac-settings-view[hidden],.eac-panel-body[hidden]{display:none}

/* ---------- 页头 ---------- */
/* 页头 + 分区 tab + 操作提示一起吸顶：滚到列表深处也能换分区、看提示、切渠道。
   页头自身是一张与列表卡片同形的白底卡片（边框 + 圆角）：灰底工作区里其他白框都有边框圆角，
   裸白矩形会显得突兀（2026-12-08 用户截图反馈）。
   ⚠️ 底色必须用不透明的 --eac-surface：工作区自身的 --eac-subtle 只是 4% 色调（近乎透明），
   拿它当吸顶底色会让账号行、额度明细整片从页头后面透出来（2026-12-07 实机截图：标题、按钮、
   分区 tab 全压在展开区内容上）。 */
.eac-workspace-head{position:sticky;top:0;z-index:4;display:flex;flex-direction:column;min-width:0;padding:var(--eac-s2) var(--eac-s4);border:1px solid var(--eac-border);border-radius:var(--eac-r);background:var(--eac-surface)}
.eac-header{display:flex;align-items:center;justify-content:space-between;gap:var(--eac-s3);min-width:0;padding:var(--eac-s2) 0 var(--eac-s3);flex-wrap:wrap}
.eac-title{margin:0;font-size:var(--eac-fs-xl);font-weight:690;line-height:1.25;letter-spacing:-.02em}
.eac-header-actions{display:flex;align-items:center;gap:var(--eac-s2);flex:none}

/* ---------- 按钮 ---------- */
.eac-button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:30px;padding:5px 11px;border:1px solid var(--eac-border);border-radius:var(--eac-r-sm);background:var(--eac-surface);color:var(--eac-text);cursor:pointer;font-size:var(--eac-fs-sm);font-weight:560;line-height:1.4;text-decoration:none;white-space:nowrap;transition:background .14s ease,border-color .14s ease,color .14s ease}
.eac-button:hover:not(:disabled){border-color:color-mix(in srgb,var(--eac-accent) 40%,var(--eac-border));background:var(--eac-subtle)}
.eac-button:active:not(:disabled){transform:translateY(.5px)}
.eac-button:disabled{opacity:.45;cursor:not-allowed}
/* 主按钮用更深的强调色：白字在 #3b82f6 上只有 3.7:1，达不到 4.5:1。 */
.eac-button.is-primary{border-color:var(--eac-accent-strong);background:var(--eac-accent-strong);color:var(--eac-on-accent);font-weight:500}
.eac-button.is-primary:hover:not(:disabled){background:var(--eac-accent-strong);filter:brightness(1.06);border-color:var(--eac-accent-strong)}
.eac-button.is-danger{border-color:transparent;background:transparent;color:var(--eac-danger);box-shadow:none}
.eac-button.is-danger:hover:not(:disabled){border-color:color-mix(in srgb,var(--eac-danger) 40%,var(--eac-border));background:color-mix(in srgb,var(--eac-danger) 8%,var(--eac-surface))}
/* 行内快捷动作（签到 / 查询状态 / 领登录奖励）：描边 + 淡强调底，和「管理」文字按钮拉开层级，
   又不至于每行一个实心主按钮。 */
.eac-button.is-quick{border-color:color-mix(in srgb,var(--eac-accent) 45%,var(--eac-border));background:color-mix(in srgb,var(--eac-accent) 10%,var(--eac-surface));font-weight:620}
.eac-button.is-quick:hover:not(:disabled){border-color:var(--eac-accent);background:color-mix(in srgb,var(--eac-accent) 16%,var(--eac-surface))}
/* 禁用原因必须看得见（触屏没有悬停，禁用按钮也点不动）：紧贴按钮印一行小字，不靠 title。 */
.eac-action{display:inline-flex;flex-direction:column;align-items:flex-start;gap:3px;min-width:0}
.eac-action-note{max-width:24em;color:var(--eac-muted);font-size:var(--eac-fs-xs);line-height:1.4;overflow-wrap:anywhere}
.eac-button.is-quiet{border-color:transparent;background:transparent;color:var(--eac-muted)}
.eac-button.is-quiet:hover:not(:disabled){border-color:var(--eac-border);background:var(--eac-surface);color:var(--eac-text)}
.eac-link{padding:0;border:0;background:none;color:var(--eac-muted);cursor:pointer;font-size:var(--eac-fs-sm);font-weight:560;text-decoration:none;transition:color .14s ease}
.eac-link:hover:not(:disabled){color:var(--eac-accent)}
.eac-link:disabled{opacity:.45;cursor:not-allowed}
.eac-link.is-danger:hover:not(:disabled){color:var(--eac-danger)}

/* ---------- 渠道 tab ---------- */
/* 渠道选择器：**小卡片网格**（自动换行），不用横向滚动条 —— 滚动条挡住了半个渠道，
   而且藏起来的渠道要用户去猜（用户报障「最上面是左右拖动的滚动条，很难看」）。 */
.eac-provider-groups{display:flex;flex-direction:column;gap:var(--eac-s2)}
.eac-provider-group{display:flex;flex-direction:column;gap:var(--eac-s1)}
.eac-provider-group-title{display:flex;align-items:center;gap:var(--eac-s2);width:100%;min-height:32px;margin:0;padding:4px var(--eac-s2);border:0;border-radius:var(--eac-r-sm);background:none;color:var(--eac-muted);font-size:var(--eac-fs-xs);font-weight:620;letter-spacing:.04em;text-align:left;cursor:pointer}
.eac-provider-group-toggle:hover{background:var(--eac-hover);color:var(--eac-text)}
.eac-provider-group-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.eac-provider-group-count{flex:none;min-width:18px;padding:0 5px;border-radius:var(--eac-r-pill);background:var(--eac-subtle);color:var(--eac-muted);font-size:var(--eac-fs-xs);font-weight:620;font-variant-numeric:tabular-nums;text-align:center}
.eac-provider-group-current{flex:none;width:6px;height:6px;border-radius:50%;background:var(--eac-success)}
/* 纯 CSS 箭头（右边+下边的 L 形旋转）：展开朝下，折叠朝右；过渡受全局 reduced-motion 规则约束。 */
.eac-provider-group-chevron{flex:none;width:7px;height:7px;margin-left:auto;border-right:1.5px solid var(--eac-faint);border-bottom:1.5px solid var(--eac-faint);transform:rotate(45deg);transition:transform .16s ease}
.eac-provider-group-toggle[aria-expanded=false] .eac-provider-group-chevron{transform:rotate(-45deg)}
.eac-providers{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--eac-s1);padding:0 0 var(--eac-s1)}
/* 作者样式 .eac-providers{display:grid} 会压过 UA 的 [hidden]{display:none}，必须显式隐藏折叠组。 */
.eac-providers[hidden]{display:none}
@container eac (min-width:471px){.eac-provider-group[data-group=agent] .eac-providers{grid-template-columns:repeat(4,minmax(0,1fr))}}
.eac-provider{display:flex;flex-direction:column;align-items:flex-start;gap:2px;min-width:0;min-height:46px;padding:6px var(--eac-s3);border:1px solid var(--eac-border);border-radius:var(--eac-r);background:var(--eac-surface);color:var(--eac-text);cursor:pointer;text-align:left;transition:background .14s ease,color .14s ease,border-color .14s ease}
.eac-provider:hover{background:var(--eac-subtle);color:var(--eac-text)}
.eac-provider[aria-selected=true]{border-color:color-mix(in srgb,var(--eac-accent) 55%,var(--eac-border));background:color-mix(in srgb,var(--eac-accent) 9%,var(--eac-surface));color:var(--eac-text);box-shadow:0 0 0 1px color-mix(in srgb,var(--eac-accent) 18%,transparent)}
.eac-provider[aria-selected=true] .eac-provider-name{color:var(--eac-accent-text)}
.eac-provider-name{max-width:100%;font-size:var(--eac-fs-sm);font-weight:620;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.eac-provider-meta{max-width:100%;display:flex;align-items:center;gap:5px;color:var(--eac-muted);font-size:var(--eac-fs-xs);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.eac-provider-dot{width:5px;height:5px;flex:none;border-radius:50%;background:var(--eac-faint)}
.eac-provider-dot[data-tone=success]{background:var(--eac-success)}
.eac-provider-dot[data-tone=warn]{background:var(--eac-warn)}
.eac-provider-dot[data-tone=error]{background:var(--eac-danger)}
.eac-provider-dot[data-tone=muted]{background:var(--eac-faint)}

/* ---------- 全局设置与工作区 ---------- */
.eac-global-settings{min-width:0;border:1px solid var(--eac-divider);border-radius:var(--eac-r);background:var(--eac-subtle)}
.eac-global-summary{padding:var(--eac-s2) var(--eac-s4);border-radius:var(--eac-r);font-size:var(--eac-fs);font-weight:620;cursor:pointer}
.eac-global-summary:hover{background:var(--eac-hover)}
.eac-global-body{display:flex;flex-direction:column;gap:var(--eac-s3);min-width:0;padding:var(--eac-s1) var(--eac-s4) var(--eac-s4)}
.eac-global-body .eac-row-name{white-space:normal;overflow-wrap:anywhere}
.eac-workspace{display:flex;flex-direction:column;min-width:0;padding:var(--eac-s3) var(--eac-s4) var(--eac-s5);border:1px solid var(--eac-divider);border-radius:var(--eac-r);background:var(--eac-subtle)}
/* tab 底线不再单独画：页头卡片的下边框就是边界，再画一条会双线。 */
.eac-panels{display:flex;align-items:center;flex-wrap:wrap;gap:2px;min-height:36px}
.eac-panel-tab{align-self:stretch;display:inline-flex;align-items:center;gap:6px;margin:0;padding:6px 12px;border:0;border-bottom:2px solid transparent;border-radius:8px 8px 0 0;background:transparent;color:inherit;opacity:.68;cursor:pointer;font-size:var(--eac-fs);font-weight:500;white-space:nowrap;transition:opacity .14s ease,border-color .14s ease,background .14s ease}
.eac-panel-tab:hover{opacity:.95;background:var(--eac-subtle)}
.eac-panel-tab[aria-selected=true]{opacity:1;border-bottom-color:var(--eac-accent);font-weight:600}
.eac-panel-body{display:flex;flex-direction:column;gap:14px;padding:var(--eac-s4) 0 0;min-width:0}

/* ---------- 分区骨架 ---------- */
.eac-section{display:flex;flex-direction:column;gap:8px;min-width:0}
.eac-section+.eac-section{padding-top:var(--eac-s2)}
.eac-section-head{display:flex;align-items:center;justify-content:space-between;gap:var(--eac-s3);min-width:0;min-height:24px}
.eac-section-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.eac-section-title{margin:0;font-size:12px;font-weight:600;line-height:1.4;letter-spacing:.01em;opacity:.72}
.eac-section-actions{display:flex;align-items:center;gap:var(--eac-s2);flex:none;flex-wrap:wrap;justify-content:flex-end}
.eac-summary{display:flex;align-items:center;gap:var(--eac-s2);flex-wrap:wrap;color:var(--eac-muted);font-size:var(--eac-fs-sm);font-variant-numeric:tabular-nums;min-width:0}
.eac-summary strong{color:var(--eac-text);font-weight:640}
.eac-muted{margin:0;color:var(--eac-muted);font-size:var(--eac-fs-sm);line-height:1.5;overflow-wrap:anywhere}
.eac-group{display:flex;flex-direction:column;gap:var(--eac-s2);min-width:0}
.eac-group-head{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--eac-s3);flex-wrap:wrap}
.eac-group-title{display:flex;align-items:center;gap:var(--eac-s2);margin:0;color:var(--eac-text);font-size:var(--eac-fs-sm);font-weight:640;letter-spacing:.01em}
.eac-group-actions{display:flex;align-items:center;gap:var(--eac-s2);flex-wrap:wrap}

/* ---------- 标签 ---------- */
.eac-tag{display:inline-flex;align-items:center;max-width:100%;padding:1px 6px;border:1px solid var(--eac-divider);border-radius:999px;background:var(--eac-subtle);color:var(--eac-muted);font-size:var(--eac-fs-xs);font-weight:570;line-height:1.6;white-space:normal;overflow-wrap:anywhere}
/* 状态色与正文按 55% 混合：65% 时 success / warn 在亮色底上低于 4.5:1。 */
.eac-tag[data-tone=success]{border-color:color-mix(in srgb,var(--eac-success) 30%,var(--eac-divider));background:color-mix(in srgb,var(--eac-success) 10%,var(--eac-surface));color:color-mix(in srgb,var(--eac-success) 55%,var(--eac-text))}
.eac-tag[data-tone=warn]{border-color:color-mix(in srgb,var(--eac-warn) 32%,var(--eac-divider));background:color-mix(in srgb,var(--eac-warn) 10%,var(--eac-surface));color:color-mix(in srgb,var(--eac-warn) 55%,var(--eac-text))}
.eac-tag[data-tone=error]{border-color:color-mix(in srgb,var(--eac-danger) 32%,var(--eac-divider));background:color-mix(in srgb,var(--eac-danger) 10%,var(--eac-surface));color:color-mix(in srgb,var(--eac-danger) 55%,var(--eac-text))}
.eac-tag[data-tone=info]{border-color:color-mix(in srgb,var(--eac-accent) 28%,var(--eac-divider));background:color-mix(in srgb,var(--eac-accent) 8%,var(--eac-surface));color:color-mix(in srgb,var(--eac-accent) 55%,var(--eac-text))}
.eac-status-chip{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border:1px solid var(--eac-divider);border-radius:999px;background:var(--eac-subtle);color:var(--eac-muted);font-size:var(--eac-fs-xs);font-weight:580;line-height:1.6;white-space:nowrap}
.eac-status-chip::before{content:"";width:5px;height:5px;flex:none;border-radius:50%;background:currentColor}
.eac-status-chip[data-tone=success]{color:color-mix(in srgb,var(--eac-success) 55%,var(--eac-text));border-color:color-mix(in srgb,var(--eac-success) 28%,var(--eac-divider))}
.eac-status-chip[data-tone=warn]{color:color-mix(in srgb,var(--eac-warn) 55%,var(--eac-text));border-color:color-mix(in srgb,var(--eac-warn) 30%,var(--eac-divider))}
.eac-status-chip[data-tone=error]{color:color-mix(in srgb,var(--eac-danger) 55%,var(--eac-text));border-color:color-mix(in srgb,var(--eac-danger) 30%,var(--eac-divider))}

/* ---------- 提示条 ---------- */
.eac-notice{display:flex;align-items:center;gap:var(--eac-s2);padding:var(--eac-s2) var(--eac-s3);border:1px solid color-mix(in srgb,var(--eac-accent) 28%,transparent);border-radius:10px;background:color-mix(in srgb,var(--eac-accent) 10%,transparent);color:var(--eac-text);font-size:var(--eac-fs-sm);overflow-wrap:anywhere}
.eac-notice[data-tone=error]{border-color:color-mix(in srgb,var(--eac-danger) 36%,transparent);background:color-mix(in srgb,var(--eac-danger) 10%,var(--eac-surface));color:color-mix(in srgb,var(--eac-danger) 70%,var(--eac-text))}
.eac-notice p{margin:0;min-width:0;flex:1}
/* 关闭按钮的可点区域不小于 24×24（原来 14×14，触屏上点不中）。 */
.eac-notice-close{display:inline-flex;align-items:center;justify-content:center;min-width:24px;min-height:24px;padding:0;border:0;background:none;color:var(--eac-muted);cursor:pointer;font-size:14px;line-height:1;flex:none}
.eac-notice-close:hover{color:var(--eac-text)}
/* 分区顶部的操作反馈吸顶：改完参数往下滚也看得见「已保存 / 失败」。底色必须不透明，否则会透出下面内容。 */
.eac-workspace-head > .eac-notice{margin-top:var(--eac-s2);background:color-mix(in srgb,var(--eac-accent) 10%,var(--eac-surface))}
.eac-callout{display:flex;align-items:center;justify-content:space-between;gap:var(--eac-s3);flex-wrap:wrap;padding:var(--eac-s3);border:1px solid color-mix(in srgb,var(--eac-accent) 28%,transparent);border-radius:12px;background:color-mix(in srgb,var(--eac-accent) 8%,transparent)}
.eac-callout-copy{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1 1 220px}
.eac-callout-title{margin:0;font-size:var(--eac-fs);font-weight:620}
.eac-callout-url{margin:0;color:var(--eac-faint);font-family:var(--eac-mono);font-size:var(--eac-fs-xs);line-height:1.5;overflow-wrap:anywhere}
.eac-callout-actions{display:flex;align-items:center;gap:var(--eac-s2);flex-wrap:wrap}
/* 只用于表单/设置行的错误文案：与危险色混合保证对比度，不再按开关列缩进。 */
.eac-model-reason{margin:0;color:color-mix(in srgb,var(--eac-danger) 72%,var(--eac-text));font-size:var(--eac-fs-sm);line-height:1.5;overflow-wrap:anywhere}
.eac-empty{margin:0;padding:var(--eac-s5) var(--eac-s4);border:1px dashed var(--eac-border);border-radius:var(--eac-r);color:var(--eac-muted);text-align:center;font-size:var(--eac-fs-sm)}

/* ---------- 账号列表 ---------- */
.eac-list-box{display:flex;flex-direction:column;border:1px solid var(--eac-border);border-radius:var(--eac-r);background:var(--eac-surface);overflow:hidden}
.eac-row-item{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,auto) auto auto;grid-template-areas:"main metric switch more";align-items:center;gap:var(--eac-s2) var(--eac-s3);padding:var(--eac-s3) var(--eac-s4);border-top:1px solid var(--eac-divider);transition:background .14s ease}
.eac-row-item > .eac-row-main{grid-area:main}.eac-row-item > .eac-switch{grid-area:switch}.eac-row-controls{grid-area:more;display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:var(--eac-s2)}
.eac-row-metric{grid-area:metric;min-width:0;display:grid;gap:var(--eac-s1)}
.eac-remaining{display:block;appearance:none;width:100%;height:var(--eac-s1);border:0;border-radius:999px;background:var(--eac-divider);color:var(--eac-accent);overflow:hidden}
.eac-remaining[data-low=true]{color:var(--eac-warn)}
.eac-remaining::-webkit-progress-bar{background:var(--eac-divider)}
.eac-remaining::-webkit-progress-value{background:currentColor}
.eac-remaining::-moz-progress-bar{background:currentColor}
.eac-usage-list{display:grid;gap:var(--eac-s1)}
.eac-usage-detail{min-width:0;padding:var(--eac-s2) var(--eac-s3);border:1px solid var(--eac-divider);border-radius:var(--eac-r-sm);background:var(--eac-surface)}
.eac-usage-detail .eac-remaining{margin-top:var(--eac-s2)}
.eac-row-item:first-child{border-top:0}
.eac-row-item:hover{background:var(--eac-subtle)}
.eac-row-item[data-off=true] .eac-row-copy{opacity:.72}
.eac-row-main{display:flex;align-items:center;gap:var(--eac-s3);min-width:0}
.eac-avatar{display:grid;place-items:center;flex:none;width:26px;height:26px;border-radius:50%;background:var(--eac-subtle);border:1px solid var(--eac-divider);color:var(--eac-muted);font-size:var(--eac-fs-xs);font-weight:700}
.eac-row-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.eac-row-head{display:flex;align-items:center;flex-wrap:wrap;gap:var(--eac-s1) var(--eac-s2);min-width:0}
.eac-row-name{font-size:var(--eac-fs);font-weight:620;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.eac-row-meta{display:flex;align-items:center;flex-wrap:wrap;gap:var(--eac-s1) var(--eac-s2);color:var(--eac-faint);font-size:var(--eac-fs-xs);line-height:1.45;overflow-wrap:anywhere}
.eac-provider-risk{display:inline-block;max-width:100%;color:color-mix(in srgb,var(--eac-danger) 80%,var(--eac-text));background:color-mix(in srgb,var(--eac-danger) 10%,transparent);border:1px solid color-mix(in srgb,var(--eac-danger) 36%,transparent);border-left:3px solid var(--eac-danger);border-radius:var(--eac-r-sm);padding:var(--eac-s1) var(--eac-s2);font-weight:600;line-height:1.5;overflow-wrap:anywhere}
.eac-row-credit{display:flex;justify-content:flex-end;align-items:baseline;gap:var(--eac-s1);color:var(--eac-text);font-size:var(--eac-fs-lg);font-weight:640;font-variant-numeric:tabular-nums;line-height:1.2;flex-wrap:wrap}
.eac-row-credit small{color:var(--eac-faint);font-size:var(--eac-fs-xs);font-weight:500}
.eac-row-credit.is-unknown{color:var(--eac-faint);font-size:var(--eac-fs-sm);font-weight:500}
.eac-row-more{grid-column:1/-1;display:flex;flex-direction:column;gap:var(--eac-s3);padding:10px 0 2px 12px;border-top:1px dashed var(--eac-divider);border-left:2px solid color-mix(in srgb,var(--eac-accent) 55%,transparent);margin-top:var(--eac-s2)}
.eac-row-links{display:flex;align-items:center;gap:var(--eac-s4);flex-wrap:wrap}
/* 危险动作独占最后一行：与维护动作、排序隔开，不再同权重混排。 */
.eac-row-danger{display:flex;align-items:center;gap:var(--eac-s3);flex-wrap:wrap;padding-top:var(--eac-s2);border-top:1px dashed var(--eac-divider)}
.eac-route-check{display:flex;flex-direction:column;gap:var(--eac-s1);padding:var(--eac-s2) var(--eac-s3);border:1px solid var(--eac-border);border-radius:var(--eac-r-sm);background:var(--eac-surface);font-size:var(--eac-fs-sm);color:var(--eac-muted)}
.eac-route-check-copy{display:flex;align-items:center;gap:var(--eac-s2);flex-wrap:wrap;font-variant-numeric:tabular-nums}
.eac-route-check-actions{display:flex;align-items:center;gap:var(--eac-s2);flex-wrap:wrap;margin-left:auto}
.eac-route-check-bar{width:100%;height:4px;accent-color:var(--eac-accent)}
.eac-more{padding:4px 8px;border:1px solid transparent;border-radius:var(--eac-r-sm);background:transparent;color:var(--eac-muted);cursor:pointer;font-size:var(--eac-fs-sm);font-weight:560;transition:background .14s ease,color .14s ease,border-color .14s ease}
.eac-more:hover{border-color:var(--eac-border);background:var(--eac-surface);color:var(--eac-text)}
.eac-more[aria-expanded=true]{border-color:var(--eac-border);background:var(--eac-surface);color:var(--eac-text)}
.eac-danger-panel{display:flex;align-items:center;justify-content:space-between;gap:var(--eac-s3);flex-wrap:wrap;padding:var(--eac-s2) var(--eac-s3);border:1px solid color-mix(in srgb,var(--eac-danger) 32%,var(--eac-border));border-radius:var(--eac-r-sm);background:color-mix(in srgb,var(--eac-danger) 6%,var(--eac-surface));font-size:var(--eac-fs-sm)}
.eac-danger-panel p{margin:0;min-width:0;flex:1 1 200px}
.eac-danger-actions{display:flex;align-items:center;gap:var(--eac-s2);flex:none}

/* ---------- 开关 ---------- */
.eac-switch{position:relative;flex:none;width:36px;height:20px;padding:0;border:0;border-radius:999px;background:var(--eac-border);cursor:pointer;transition:background .15s ease}
.eac-switch::before{content:"";position:absolute;inset:-3px 0}
.eac-switch[aria-checked=true]{background:var(--eac-accent)}
.eac-switch:disabled{opacity:.42;cursor:not-allowed}
.eac-switch-knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .15s ease}
.eac-switch[aria-checked=true] .eac-switch-knob{transform:translateX(16px)}

/* ---------- 模型 ---------- */
.eac-model-list{display:flex;flex-direction:column;border:1px solid var(--eac-border);border-radius:var(--eac-r);background:var(--eac-surface);overflow:hidden}
.eac-model{display:flex;flex-direction:column;gap:var(--eac-s2);min-width:0;padding:var(--eac-s2) var(--eac-s3);border-top:1px solid var(--eac-divider);transition:background .14s ease}
.eac-model:first-child{border-top:0}
.eac-model:hover{background:var(--eac-subtle)}
.eac-model[data-disabled=true] .eac-model-name{color:var(--eac-muted)}
.eac-model-head{display:grid;grid-template-columns:auto minmax(0,1fr) minmax(0,max-content) auto;grid-template-areas:"switch copy defaults aside";align-items:center;gap:var(--eac-s3);min-width:0}
.eac-model-head>.eac-switch{grid-area:switch}.eac-model-copy{grid-area:copy}.eac-model-defaults{grid-area:defaults}.eac-model-aside{grid-area:aside}
.eac-model-copy{display:flex;flex-direction:column;align-items:flex-start;gap:var(--eac-s1);min-width:0}
.eac-model-name{font-size:var(--eac-fs);font-weight:620;line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;max-width:100%}
.eac-model-id{color:var(--eac-faint);font-family:var(--eac-mono);font-size:var(--eac-fs-xs);line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:none;max-width:32em}
.eac-model-defaults{margin:0;color:var(--eac-muted);font-size:var(--eac-fs-xs);line-height:1.5;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:right}
.eac-model-aside{display:flex;align-items:center;gap:var(--eac-s2);flex:none}
.eac-model-tags{display:flex;align-items:center;gap:var(--eac-s1);flex-wrap:wrap;min-width:0}
.eac-pagination{display:flex;align-items:center;justify-content:center;gap:var(--eac-s3);color:var(--eac-muted);font-size:var(--eac-fs-xs);font-variant-numeric:tabular-nums}

/* ---------- 表单 ---------- */
.eac-input{width:100%;min-height:30px;padding:5px 9px;border:1px solid var(--eac-border);border-radius:var(--eac-r-sm);background:var(--eac-surface);color:var(--eac-text);color-scheme:inherit;font-size:var(--eac-fs-sm);outline:none;transition:border-color .14s ease}
.eac-settings select option{color:CanvasText;background:Canvas}
.eac-input:hover:not(:disabled){border-color:color-mix(in srgb,var(--eac-accent) 30%,var(--eac-border))}
.eac-input:focus{border-color:var(--eac-accent)}
.eac-input:disabled{opacity:.5;cursor:not-allowed}
.eac-account-form{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:end;gap:var(--eac-s3)}
.eac-website-sms{grid-template-columns:repeat(2,minmax(0,1fr))}
.eac-website-sms > :not(.eac-field){grid-column:1/-1}
.eac-website-sms .eac-checkbox input{flex-shrink:0}
.eac-website-sms .eac-checkbox a{color:var(--eac-accent)}
.eac-field{display:flex;flex-direction:column;gap:var(--eac-s1);color:var(--eac-muted);font-size:var(--eac-fs-xs);min-width:0}
.eac-checkbox{display:flex;align-items:center;gap:var(--eac-s2);color:var(--eac-muted);font-size:var(--eac-fs-sm);cursor:pointer;user-select:none}
.eac-checkbox input{width:14px;height:14px;accent-color:var(--eac-accent);cursor:pointer}
.eac-form-actions{display:flex;align-items:center;gap:var(--eac-s2);grid-column:1/-1;flex-wrap:wrap}

/* ---------- 参数编辑器 ---------- */
.eac-params{display:flex;flex-direction:column;gap:var(--eac-s3);padding:var(--eac-s3);border:1px solid var(--eac-divider);border-radius:var(--eac-r-sm);background:var(--eac-subtle)}
.eac-param-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:var(--eac-s3)}
.eac-model-tools{display:flex;align-items:center;flex-wrap:wrap;gap:var(--eac-s2) var(--eac-s3)}
.eac-model-tools .eac-model-search{flex:1 1 12rem;min-width:0}
.eac-param-group{display:flex;flex-direction:column;gap:var(--eac-s1);min-width:0}
.eac-param-group+.eac-param-group{padding-top:var(--eac-s3);border-top:1px solid var(--eac-divider)}
.eac-params .eac-group-title{margin:0;color:var(--eac-muted);font-size:var(--eac-fs-sm);font-weight:620;letter-spacing:.01em}
.eac-tier-row{display:flex;gap:var(--eac-s1);flex-wrap:wrap}
.eac-tier{flex:1 1 auto;min-width:58px;min-height:28px;padding:4px 8px;border:1px solid var(--eac-border);border-radius:var(--eac-r-sm);background:var(--eac-surface);color:var(--eac-muted);cursor:pointer;font-size:var(--eac-fs-xs);font-weight:560;line-height:1.4;transition:background .14s ease,color .14s ease,border-color .14s ease}
.eac-tier:hover:not(:disabled){border-color:var(--eac-accent);color:var(--eac-text)}
.eac-tier[aria-pressed=true]{border-color:var(--eac-accent);background:color-mix(in srgb,var(--eac-accent) 10%,var(--eac-surface));color:var(--eac-accent-text);font-weight:620}
.eac-tier:disabled{opacity:.45;cursor:not-allowed}
.eac-params-note{margin:0;color:var(--eac-faint);font-size:var(--eac-fs-xs);line-height:1.5}

/* ---------- OpenDesign CoRouter 上下文分段：设置页与输入栏变体 ---------- */
.eac-params .eac-context-tiers{flex-wrap:wrap;max-width:100%}
.eac-context-control{display:flex;align-items:center;flex-wrap:wrap;gap:var(--eac-s2);min-width:0;color:var(--eac-text);font-size:var(--eac-fs-sm)}
.eac-context-tiers{display:inline-flex;align-items:center;gap:0;min-width:0;padding:var(--eac-s1);border:1px solid var(--eac-border);border-radius:var(--eac-s2)}
.eac-context-control .eac-context-segment{display:inline-flex;align-items:center;justify-content:center;min-height:var(--eac-s6);min-width:0;padding:var(--eac-s1) var(--eac-s2);margin:0;border:1px solid transparent;border-radius:var(--eac-s1);background:transparent;color:var(--eac-muted);font:inherit;font-variant-numeric:tabular-nums;white-space:nowrap;cursor:pointer}
.eac-context-control .eac-context-segment:hover:not(:disabled){background:var(--eac-subtle);color:var(--eac-text)}
.eac-context-control .eac-context-segment[aria-pressed=true]{border-color:var(--eac-accent);background:var(--eac-subtle);color:var(--eac-text);font-weight:700}
.eac-context-segment:disabled{opacity:.55;cursor:not-allowed}
.eac-context-control :focus-visible{outline:2px solid var(--eac-accent);outline-offset:var(--eac-s1)}
.eac-context-caption,.eac-context-note{color:var(--eac-muted);font-size:inherit}
.eac-context-pill{position:relative;display:inline-flex;align-items:center;flex:none;max-inline-size:100%;color:inherit;font:inherit}
.eac-context-pill .eac-context-control{display:inline-flex;flex:none;flex-wrap:nowrap;gap:var(--eac-segment-pad);max-inline-size:100%;color:inherit;font-size:var(--eac-fs-segment)}
.eac-context-pill .eac-context-tiers{gap:var(--eac-segment-gap);min-height:26px;box-sizing:border-box;padding:var(--eac-segment-pad);border-color:var(--eac-segment-border);border-radius:var(--eac-r-pill);background:transparent}
.eac-context-pill .eac-context-segment{min-height:20px;padding:0 var(--eac-segment-inline);border:1px solid transparent;border-radius:var(--eac-r-pill);font-weight:500;color:inherit;opacity:.7;background:transparent}
.eac-context-pill .eac-context-segment[aria-pressed=true]{border:1px solid color-mix(in srgb,var(--eac-accent) 45%,transparent);background:var(--eac-segment-selected);color:var(--eac-accent-text);font-weight:600;opacity:1;cursor:default}
.eac-context-pill .eac-context-segment:hover:not(:disabled){background:color-mix(in srgb,currentColor 7%,transparent);color:inherit;opacity:1}
.eac-context-pill .eac-context-segment[aria-pressed=true]:hover:not(:disabled){background:var(--eac-segment-selected);color:var(--eac-accent-text)}
.eac-context-pill[data-disabled=true] .eac-context-control{opacity:.55}
.eac-context-pill .eac-context-segment:disabled{cursor:default;opacity:.45}
.eac-context-pill[data-disabled=true] .eac-context-segment:disabled{opacity:.68}
.eac-context-pill[data-disabled=true] .eac-context-segment[aria-pressed=true]:disabled{opacity:1}
.eac-context-pill :focus-visible{outline:2px solid var(--eac-accent);outline-offset:var(--eac-segment-pad)}
.eac-context-pill .eac-context-caption,.eac-context-pill .eac-action-note{display:none}
.eac-context-pill .eac-context-usage-hint{display:inline;color:var(--eac-muted);white-space:nowrap}
.eac-context-pill .eac-context-note{white-space:nowrap}
.eac-context-feedback{position:absolute;width:1px;height:1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;pointer-events:none}
.eac-context-pill[data-error=true] .eac-context-tiers{border-color:var(--eac-danger)}
.eac-context-pill[data-error=true]:is(:hover,:focus-within)::after{content:attr(data-error-message);position:absolute;inset-inline-end:0;inset-block-end:calc(100% + var(--eac-context-tip-gap));z-index:var(--eac-context-tip-layer);width:max-content;max-width:min(var(--eac-context-tip-width),calc(100vw - var(--eac-s5)));box-sizing:border-box;padding:var(--eac-s2);border:1px solid var(--eac-danger);border-radius:var(--eac-r-sm);background:var(--eac-surface);color:var(--eac-text);font:var(--eac-fs-xs)/1.5 system-ui,sans-serif;white-space:normal;overflow-wrap:anywhere;pointer-events:none}
.eac-context-retry{min-height:0;padding:var(--eac-segment-pad) var(--eac-segment-inline);border:1px solid var(--eac-segment-border);border-radius:var(--eac-r-pill);background:transparent;color:inherit;font:inherit;font-size:var(--eac-fs-segment);cursor:pointer}
@media(forced-colors:active){.eac-workspace-head{border-color:CanvasText}.eac-context-control .eac-context-tiers{border-color:ButtonText}.eac-context-control .eac-context-segment[aria-pressed=true]{border-color:Highlight;background:Highlight;color:HighlightText;forced-color-adjust:none}.eac-context-control .eac-context-segment:disabled{color:GrayText;opacity:1}}

/* ---------- 卡片组（渠道设置 / 额度池） ---------- */
.eac-plan-window-head{display:flex;align-items:baseline;justify-content:space-between;gap:var(--eac-s2);color:var(--eac-muted);font-size:var(--eac-fs-xs);flex-wrap:wrap}
.eac-plan-window-head strong{color:var(--eac-text);font-size:var(--eac-fs-sm);font-weight:640;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.eac-plan-window-meta{display:flex;justify-content:space-between;gap:var(--eac-s2);margin-top:var(--eac-s1);color:var(--eac-faint);font-size:var(--eac-fs-xs);line-height:1.5;flex-wrap:wrap}

.eac-quota-pill{display:inline-flex;min-width:0;font-variant-numeric:tabular-nums;--eac-quota-fill:transparent;--eac-quota-border:var(--eac-segment-border)}
.eac-quota-pill[data-tone=warn]{--eac-quota-fill:rgba(234,179,8,.10);--eac-quota-border:rgba(234,179,8,.45)}
.eac-quota-pill[data-tone=danger]{--eac-quota-fill:rgba(239,68,68,.10);--eac-quota-border:rgba(239,68,68,.45)}
.eac-quota-trigger{display:inline-flex;align-items:center;gap:var(--eac-s2);min-height:var(--eac-quota-min-height);max-width:min(46vw,240px);padding:4px 11px 4px 9px;box-sizing:border-box;border:1px solid var(--eac-quota-border);border-radius:var(--eac-r-pill);background:var(--eac-quota-fill);color:inherit;font-family:inherit;font-weight:600;font-size:var(--eac-fs-sm);line-height:1.2;white-space:nowrap;cursor:pointer;touch-action:manipulation}
.eac-quota-trigger:hover,.eac-quota-trigger[aria-expanded=true]{background:color-mix(in srgb,currentColor 7%,transparent)}
.eac-quota-trigger:active{background:color-mix(in srgb,currentColor 11%,transparent)}
.eac-quota-trigger[data-stale=true]{border-style:dashed}
.eac-quota-trigger-text{overflow:hidden;text-overflow:ellipsis}
.eac-quota-mini{display:inline-flex;flex-direction:column;justify-content:center;gap:3px;width:34px;flex:none}
.eac-quota-mini[data-count="3"]{gap:2px}
.eac-quota-bar{display:block;height:6px;border-radius:99px;background:rgba(128,128,128,.22);overflow:hidden}
.eac-quota-mini[data-count="2"] .eac-quota-bar{height:5px}
.eac-quota-mini[data-count="3"] .eac-quota-bar{height:4px}
.eac-quota-bar-fill{display:block;height:100%;border-radius:99px;background:var(--eac-muted)}
.eac-quota-bar[data-tone=success] .eac-quota-bar-fill{background:var(--eac-success)}
.eac-quota-bar[data-tone=warn] .eac-quota-bar-fill{background:var(--eac-warn)}
.eac-quota-bar[data-tone=danger] .eac-quota-bar-fill{background:var(--eac-danger)}
.eac-quota-track{display:block;appearance:none;width:100%;height:8px;border:0;border-radius:99px;overflow:hidden;background:rgba(128,128,128,.22);accent-color:var(--eac-quota-tone)}
.eac-quota-track::-webkit-progress-bar{background:rgba(128,128,128,.22)}
.eac-quota-track::-webkit-progress-value{background:var(--eac-quota-tone);border-radius:99px}
.eac-quota-pill :focus-visible{outline:2px solid var(--eac-accent);outline-offset:2px}
.eac-quota-popover{box-sizing:border-box;position:fixed;inset:auto var(--eac-s2) var(--eac-s5) auto;margin:0;width:min(var(--eac-quota-width),calc(100vw - 24px));max-height:min(70vh,calc(100vh - 72px));overflow:auto;overscroll-behavior:contain;padding:14px;border:1px solid rgba(128,128,128,.28);border-radius:14px;background:var(--dsh-surface,var(--dsw-alias-bg-layer-1,Canvas));color:var(--dsh-text,var(--dsw-alias-label-primary,CanvasText));box-shadow:var(--eac-quota-shadow);font:12px/1.5 sans-serif}
@supports(position-area:top span-left){.eac-quota-popover{inset:auto;position-area:top span-left;justify-self:end;margin:var(--eac-s2);position-try-fallbacks:flip-inline,flip-block,flip-block flip-inline}}
.eac-quota-popover header{display:flex;justify-content:space-between;align-items:center;gap:var(--eac-s2);overflow-wrap:anywhere}
.eac-quota-header{position:sticky;top:-14px;z-index:2;margin:-14px -14px 8px;padding:14px 14px 8px;background:var(--dsh-surface,var(--dsw-alias-bg-layer-1,Canvas));border-bottom:1px solid var(--eac-divider);font-size:13px}
.eac-quota-plan{flex:none;padding:1px 8px;border-radius:99px;background:rgba(128,128,128,.15);font-size:11px;font-weight:600}
.eac-quota-row-plan{margin-left:6px}
.eac-quota-status{margin:var(--eac-s2) 0 0;padding:var(--eac-s2) 10px;border-radius:var(--eac-r-sm);background:color-mix(in srgb,var(--eac-warn) 10%,transparent);border:1px solid color-mix(in srgb,var(--eac-warn) 28%,transparent);font-size:var(--eac-fs-xs);color:var(--eac-text)}
.eac-quota-track{grid-column:1/-1;margin:var(--eac-s1) 0}
.eac-quota-account{margin-top:var(--eac-s3)}
.eac-quota-account header{margin-bottom:var(--eac-s1)}
.eac-quota-group{padding:10px 12px;background:rgba(128,128,128,.07);border-radius:10px}
.eac-quota-group + .eac-quota-group{margin-top:var(--eac-s2)}
.eac-quota-detail{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,max-content);column-gap:var(--eac-s2);overflow-wrap:anywhere}
.eac-quota-detail + .eac-quota-detail{margin-top:var(--eac-s1)}
.eac-quota-detail>span{opacity:.7;font-weight:500}
.eac-quota-detail>:nth-child(2){text-align:right}
.eac-quota-detail small{grid-column:1/-1;opacity:.62;font-size:11px}
.eac-quota-footer{display:flex;align-items:center;justify-content:space-between;gap:var(--eac-s2);margin-top:var(--eac-s3);font-size:11px}
.eac-quota-footer>span{opacity:.78}
.eac-quota-footer .eac-button{border:none;border-radius:var(--eac-r-sm);padding:var(--eac-s1) var(--eac-s3);min-height:26px;background:color-mix(in srgb,var(--eac-accent) 14%,transparent);color:var(--eac-accent-text);font-size:var(--eac-fs-sm);font-weight:500}
.eac-quota-others{margin-top:var(--eac-s3);padding-top:var(--eac-s2);border-top:1px solid var(--eac-divider)}
.eac-quota-others summary{padding-block:var(--eac-s1);cursor:pointer;opacity:.75;font-weight:600}
.eac-quota-others summary:hover{opacity:1}
html[data-dsh-go-island][data-dsh-go-island-form="panel"] .eac-quota-popover{position:static;inset:auto;width:100%;max-height:none;overflow:visible;margin-top:8px;box-shadow:none;background:transparent;border-color:rgba(128,128,128,.2)}
:is(.eac-quota-popover,.eac-quota-account-row)[data-tone=neutral]{--eac-quota-tone:var(--eac-muted)}
:is(.eac-quota-popover,.eac-quota-account-row,.eac-quota-track)[data-tone=success]{--eac-quota-tone:var(--eac-success)}
:is(.eac-quota-popover,.eac-quota-account-row,.eac-quota-track)[data-tone=warn]{--eac-quota-tone:var(--eac-warn)}
:is(.eac-quota-popover,.eac-quota-account-row,.eac-quota-track)[data-tone=danger]{--eac-quota-tone:var(--eac-danger)}
.eac-quota-account-list{display:grid;gap:var(--eac-s1);margin-top:var(--eac-s2)}
.eac-quota-account-row{display:flex;align-items:center;justify-content:space-between;gap:var(--eac-s2);min-width:0;width:100%;padding:6px 10px;border:1px solid var(--eac-divider);border-radius:var(--eac-r-sm);background:var(--eac-subtle);color:inherit;font:inherit;text-align:left;cursor:pointer}
.eac-quota-account-row:hover{background:var(--eac-hover)}
.eac-quota-account-row[aria-pressed=true]{border-color:color-mix(in srgb,var(--eac-accent) 55%,transparent);background:color-mix(in srgb,var(--eac-accent) 12%,transparent)}
.eac-quota-account-row>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.eac-quota-account-row>strong{flex:none;max-width:50%;color:var(--eac-quota-tone);text-align:right;overflow-wrap:anywhere}

/* ---------- 本机登录转接与控制台框架 ---------- */
.eac-relay-panel{display:flex;flex-direction:column;gap:var(--eac-s2);min-width:0}
.eac-relay-url{font-family:var(--eac-mono);font-size:var(--eac-fs-xs)}
.eac-relay-frame{display:block;width:100%;max-width:420px;height:auto;touch-action:none;cursor:pointer;border-radius:var(--eac-r-sm);border:1px solid var(--eac-border);-webkit-touch-callout:none;user-select:none}
.eac-relay-frame.is-wide{max-width:100%}
.eac-relay-input{display:flex;flex-wrap:wrap;gap:var(--eac-s2);margin-top:var(--eac-s2)}
.eac-relay-text{flex:1 1 180px;min-width:0}
.eac-relay-help{margin-top:var(--eac-s1);font-size:var(--eac-fs-xs)}
.eac-console-frame{width:100%;height:62vh;border:0;background:var(--eac-surface);border-radius:var(--eac-r-sm)}

/* ---------- 扩展功能表单与测试结果 ---------- */
.eac-select{width:auto;max-width:100%;min-width:0}
.eac-textarea{min-height:96px;resize:vertical;font-family:var(--eac-mono);line-height:1.5}
.eac-secret-textarea{-webkit-text-security:disc}
.eac-stack-form{display:flex;flex-direction:column;gap:var(--eac-s2);min-width:0}
.eac-inline-id{font-family:var(--eac-mono);font-size:var(--eac-fs-xs);color:var(--eac-faint);overflow-wrap:anywhere}
.eac-test-result{display:flex;flex-direction:column;gap:var(--eac-s1);min-width:0;padding:var(--eac-s2) var(--eac-s3);border:1px solid var(--eac-border);border-radius:var(--eac-r-sm);background:var(--eac-surface);font-size:var(--eac-fs-xs)}
.eac-test-result[data-tone=success]{border-color:color-mix(in srgb,var(--eac-success) 32%,var(--eac-border));background:color-mix(in srgb,var(--eac-success) 6%,var(--eac-surface))}
.eac-test-result[data-tone=error]{border-color:color-mix(in srgb,var(--eac-danger) 32%,var(--eac-border));background:color-mix(in srgb,var(--eac-danger) 6%,var(--eac-surface))}
.eac-test-head{display:flex;align-items:center;justify-content:space-between;gap:var(--eac-s2);flex-wrap:wrap}
.eac-test-head strong{font-size:var(--eac-fs-sm);font-weight:620;overflow-wrap:anywhere}
.eac-test-meta{color:var(--eac-muted);font-variant-numeric:tabular-nums}
.eac-test-output{margin:0;padding:var(--eac-s2);border:1px solid var(--eac-divider);border-radius:var(--eac-r-sm);background:var(--eac-subtle);color:var(--eac-text);font-family:var(--eac-mono);font-size:var(--eac-fs-xs);line-height:1.5;max-height:220px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}

/* 会话图片结果 */
.eac-image-result{--eac-image-width:640px;--eac-image-cell:240px;--eac-image-view-width:1120px;--eac-image-backdrop:var(--dsw-alias-backdrop,rgb(0 0 0/.66));display:grid;gap:var(--eac-s2);min-width:0;max-width:var(--eac-image-width);color:var(--eac-text);font-size:var(--eac-fs-sm);overflow-wrap:anywhere}
.eac-image-result :focus-visible{outline:2px solid var(--eac-accent);outline-offset:2px}
.eac-image-result p{margin:0;white-space:pre-wrap}
.eac-image-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:var(--eac-s2)}
.eac-image-title{font-size:var(--eac-fs-lg);font-weight:600}
.eac-image-status{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border:1px solid var(--eac-border);border-radius:20px;background:var(--eac-subtle);font-size:var(--eac-fs-xs);font-weight:560}
.eac-image-status[data-tone=busy]{color:color-mix(in srgb,var(--eac-accent) 65%,var(--eac-text))}
.eac-image-status[data-tone=success]{color:color-mix(in srgb,var(--eac-success) 65%,var(--eac-text))}
.eac-image-status[data-tone=error]{color:color-mix(in srgb,var(--eac-danger) 65%,var(--eac-text))}
.eac-image-spec{color:var(--eac-muted);font-size:var(--eac-fs-sm);font-variant-numeric:tabular-nums}
.eac-image-pending,.eac-image-error,.eac-image-done{display:grid;gap:var(--eac-s2);min-width:0}
.eac-image-actions{display:flex;align-items:center;flex-wrap:wrap;gap:var(--eac-s2)}
.eac-image-muted{color:var(--eac-muted);font-size:var(--eac-fs-sm)}
.eac-image-progress{width:100%;height:4px;accent-color:var(--eac-accent)}
.eac-image-primary{background:var(--eac-accent-strong);border-color:var(--eac-accent-strong);color:var(--eac-on-accent)}
.eac-image-gallery{display:grid;gap:var(--eac-s3);grid-template-columns:repeat(auto-fit,minmax(min(100%,var(--eac-image-cell)),1fr));min-width:0}
.eac-image-figure{display:grid;gap:var(--eac-s2);margin:0;min-width:0}
.eac-image-thumb,.eac-image-placeholder{display:grid;place-items:center;width:100%;aspect-ratio:4/3;max-height:var(--eac-image-cell);border:1px solid var(--eac-border);border-radius:var(--eac-r);background:var(--eac-subtle);color:inherit;box-sizing:border-box}
.eac-image-thumb{padding:0;overflow:hidden;cursor:zoom-in}
.eac-image-thumb:hover,.eac-image-thumb:active{border-color:var(--eac-accent)}
.eac-image-thumb img{display:block;width:100%;height:100%;object-fit:contain;min-height:0}
.eac-image-placeholder{align-content:center;gap:var(--eac-s2);padding:var(--eac-s2);text-align:center}
.eac-image-details{border-top:1px solid var(--eac-divider);padding-top:var(--eac-s2)}
.eac-image-details>summary{cursor:pointer;user-select:none;color:var(--eac-muted);font-size:var(--eac-fs-sm)}
.eac-image-details-body{display:grid;gap:var(--eac-s3);padding-top:var(--eac-s2)}
.eac-image-section{display:grid;gap:var(--eac-s1);min-width:0}
.eac-image-section>strong{font-size:var(--eac-fs);font-weight:600}
.eac-image-prompt{box-sizing:border-box;width:100%;max-height:160px;margin:0;overflow-y:auto;padding:10px 12px;border:1px solid var(--eac-border);border-radius:var(--eac-r-sm);background:var(--eac-subtle);color:var(--eac-muted);font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:var(--eac-fs-sm);line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}
.eac-image-info{display:grid;gap:2px;color:var(--eac-muted);font-size:var(--eac-fs-sm);overflow-wrap:anywhere}
.eac-image-handle{font-family:var(--dsw-font-mono,ui-monospace,Menlo,Consolas,monospace);font-size:var(--eac-fs-xs);color:var(--eac-faint)}
.eac-image-dialog-bar{display:flex;align-items:center;flex-wrap:wrap;gap:var(--eac-s2);min-width:0;color:var(--eac-muted);font-variant-numeric:tabular-nums}
.eac-image-zoom{display:inline-flex;align-items:center;gap:var(--eac-s1)}
.eac-image-zoom .eac-button{min-height:26px;padding:2px 8px}
.eac-image-dialog-size{margin-inline-end:auto;color:var(--eac-muted)}
.eac-image-dialog{box-sizing:border-box;width:min(calc(100vw - var(--eac-s4)),var(--eac-image-view-width));max-width:none;max-height:calc(100dvh - var(--eac-s4));border:1px solid var(--eac-border);border-radius:var(--eac-r);padding:0;background:var(--eac-surface);color:var(--eac-text);overflow:hidden}
.eac-image-dialog::backdrop{background:var(--eac-image-backdrop)}
.eac-image-dialog-content{display:grid;gap:var(--eac-s2);padding:var(--eac-s2)}
.eac-image-viewport{width:100%;height:min(78dvh,760px);overflow:auto;overscroll-behavior:contain;background:var(--eac-subtle);border-radius:var(--eac-r-sm)}
.eac-image-viewport img{display:block;width:100%;height:100%;object-fit:contain;user-select:none;pointer-events:none}

/* 会话媒体结果（语音 / 视频）：与图片卡同一套令牌；播放器不自动播放。
   卡片渲染在会话流里（没有 eac 容器祖先），窄屏适配用视口媒体查询。 */
.eac-media-result{--eac-media-width:640px;display:grid;gap:var(--eac-s2);min-width:0;max-width:var(--eac-media-width);color:var(--eac-text);font-size:var(--eac-fs-sm);overflow-wrap:anywhere}
.eac-media-result :focus-visible{outline:2px solid var(--eac-accent);outline-offset:2px}
.eac-media-result p{margin:0;white-space:pre-wrap}
.eac-media-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:var(--eac-s2)}
.eac-media-title{font-size:var(--eac-fs-lg);font-weight:600}
.eac-media-status{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border:1px solid var(--eac-border);border-radius:20px;background:var(--eac-subtle);font-size:var(--eac-fs-xs);font-weight:560}
.eac-media-status[data-tone=busy]{color:color-mix(in srgb,var(--eac-accent) 65%,var(--eac-text))}
.eac-media-status[data-tone=success]{color:color-mix(in srgb,var(--eac-success) 65%,var(--eac-text))}
.eac-media-status[data-tone=error]{color:color-mix(in srgb,var(--eac-danger) 65%,var(--eac-text))}
.eac-media-status[data-tone=warn]{color:color-mix(in srgb,var(--eac-warn) 65%,var(--eac-text))}
.eac-media-spec{color:var(--eac-muted);font-size:var(--eac-fs-sm);font-variant-numeric:tabular-nums}
.eac-media-pending,.eac-media-error,.eac-media-done,.eac-media-waiting{display:grid;gap:var(--eac-s2);min-width:0}
.eac-media-actions{display:flex;align-items:center;flex-wrap:wrap;gap:var(--eac-s2)}
.eac-media-muted{color:var(--eac-muted);font-size:var(--eac-fs-sm)}
.eac-media-progress{width:100%;height:4px;accent-color:var(--eac-accent)}
.eac-media-warning{padding:var(--eac-s2) var(--eac-s3);border:1px solid color-mix(in srgb,var(--eac-warn) 36%,var(--eac-border));border-left:3px solid var(--eac-warn);border-radius:var(--eac-r-sm);background:color-mix(in srgb,var(--eac-warn) 8%,var(--eac-surface));color:color-mix(in srgb,var(--eac-warn) 55%,var(--eac-text));font-size:var(--eac-fs-sm);line-height:1.5}
.eac-media-audio{width:100%;min-width:0}
.eac-media-video{display:block;width:100%;max-height:min(60vh,420px);border:1px solid var(--eac-border);border-radius:var(--eac-r);background:var(--eac-subtle)}
.eac-media-prompt{box-sizing:border-box;width:100%;max-height:160px;margin:0;overflow-y:auto;padding:10px 12px;border:1px solid var(--eac-border);border-radius:var(--eac-r-sm);background:var(--eac-subtle);color:var(--eac-muted);font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:var(--eac-fs-sm);line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}
.eac-media-details{border-top:1px solid var(--eac-divider);padding-top:var(--eac-s2)}
.eac-media-details>summary{cursor:pointer;user-select:none;color:var(--eac-muted);font-size:var(--eac-fs-sm)}
.eac-media-details-body{display:grid;gap:var(--eac-s3);padding-top:var(--eac-s2)}
.eac-media-section{display:grid;gap:var(--eac-s1);min-width:0}
.eac-media-section>strong{font-size:var(--eac-fs);font-weight:600}
.eac-media-handle{font-family:var(--dsw-font-mono,ui-monospace,Menlo,Consolas,monospace);font-size:var(--eac-fs-xs);color:var(--eac-faint);overflow-wrap:anywhere}
.eac-media-tasklist{display:grid;gap:var(--eac-s2);min-width:0}
.eac-media-task{display:grid;gap:var(--eac-s2);min-width:0;padding:var(--eac-s2) var(--eac-s3);border:1px solid var(--eac-divider);border-radius:var(--eac-r-sm);background:var(--eac-surface)}
@media (max-width:640px){
  .eac-media-result{max-width:100%}
  .eac-media-video{max-height:50vh}
  .eac-media-actions .eac-button{flex:1 1 auto}
}
@media(forced-colors:active){
  .eac-media-video,.eac-media-task,.eac-media-warning,.eac-media-prompt,.eac-test-result,.eac-test-output{border-color:CanvasText}
  .eac-media-status{border-color:CanvasText;color:CanvasText}
  .eac-media-warning{border-left-color:CanvasText}
  .eac-media-result :focus-visible{outline-color:Highlight}
}

@media(prefers-color-scheme:dark){
  :where(.eac-settings,.eac-context-pill,.eac-quota-pill,.eac-quota-popover,.eac-image-result,.eac-media-result){color-scheme:dark;--eac-surface:var(--dsw-alias-bg-layer-1,#191b20);--eac-subtle:color-mix(in srgb,currentColor 4%,transparent);--eac-hover:color-mix(in srgb,currentColor 7%,transparent);--eac-text:var(--dsw-alias-label-primary,#f2f4f7);--eac-muted:color-mix(in srgb,currentColor 66%,transparent);--eac-faint:color-mix(in srgb,currentColor 60%,transparent);--eac-border:color-mix(in srgb,currentColor 20%,transparent);--eac-divider:color-mix(in srgb,currentColor 12%,transparent);--eac-accent:#3b82f6;--eac-accent-strong:#2563eb;--eac-accent-text:#60a5fa;--eac-on-accent:#fff;--eac-success:#22c55e;--eac-warn:#eab308;--eac-danger:#ef4444;--eac-shadow:0 1px 2px rgba(0,0,0,.18)}
}
  :where(body[data-ds-dark-theme],.dark,[data-theme=dark],[data-color-scheme=dark]) :is(.eac-settings,.eac-context-pill,.eac-quota-pill,.eac-quota-popover,.eac-image-result,.eac-media-result),:is(.eac-settings,.eac-context-pill,.eac-quota-pill,.eac-quota-popover,.eac-image-result,.eac-media-result):where(.dark,[data-theme=dark],[data-color-scheme=dark]){color-scheme:dark;--eac-surface:var(--dsw-alias-bg-layer-1,#191b20);--eac-subtle:color-mix(in srgb,currentColor 4%,transparent);--eac-hover:color-mix(in srgb,currentColor 7%,transparent);--eac-text:var(--dsw-alias-label-primary,#f2f4f7);--eac-muted:color-mix(in srgb,currentColor 66%,transparent);--eac-faint:color-mix(in srgb,currentColor 60%,transparent);--eac-border:color-mix(in srgb,currentColor 20%,transparent);--eac-divider:color-mix(in srgb,currentColor 12%,transparent);--eac-accent:#3b82f6;--eac-accent-strong:#2563eb;--eac-accent-text:#60a5fa;--eac-on-accent:#fff;--eac-success:#22c55e;--eac-warn:#eab308;--eac-danger:#ef4444;--eac-shadow:0 1px 2px rgba(0,0,0,.18)}
  :where(.light,[data-theme=light],[data-color-scheme=light]) :is(.eac-settings,.eac-context-pill,.eac-quota-pill,.eac-quota-popover,.eac-image-result,.eac-media-result),:is(.eac-settings,.eac-context-pill,.eac-quota-pill,.eac-quota-popover,.eac-image-result,.eac-media-result):where(.light,[data-theme=light],[data-color-scheme=light]){color-scheme:light;--eac-surface:var(--dsw-alias-bg-layer-1,#fff);--eac-subtle:color-mix(in srgb,currentColor 4%,transparent);--eac-hover:color-mix(in srgb,currentColor 7%,transparent);--eac-text:var(--dsw-alias-label-primary,#182230);--eac-muted:color-mix(in srgb,currentColor 66%,transparent);--eac-faint:color-mix(in srgb,currentColor 60%,transparent);--eac-border:color-mix(in srgb,currentColor 20%,transparent);--eac-divider:color-mix(in srgb,currentColor 12%,transparent);--eac-accent:#3b82f6;--eac-accent-strong:#2563eb;--eac-accent-text:#1d4ed8;--eac-on-accent:#fff;--eac-success:#22c55e;--eac-warn:#eab308;--eac-danger:#ef4444;--eac-shadow:0 1px 2px rgba(16,24,40,.04)}
@container eac (max-width:720px){
  .eac-row-item:has(.eac-row-controls .eac-tier-row){grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"main switch" "more more"}
  .eac-row-item:has(.eac-row-controls .eac-tier-row)>.eac-row-controls{justify-content:flex-start}
  .eac-row-item:has(.eac-row-controls .eac-tier-row) .eac-tier-row{width:100%}
  .eac-row-item:has(.eac-row-controls .eac-select){grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"main switch" "more more"}
  .eac-row-item:has(.eac-row-controls .eac-select)>.eac-row-controls{justify-content:flex-start}
}
@container eac (max-width:640px){
  /* 吸顶页头在窄屏只占一行 + 分区 tab：标题过长省略，按钮收紧，不换行。 */
  .eac-workspace-head{padding:var(--eac-s2) var(--eac-s3)}
  .eac-settings-nav{padding:var(--eac-s2) var(--eac-s3)}
  .eac-header{padding:0 0 var(--eac-s2);gap:var(--eac-s2);flex-wrap:nowrap;align-items:center}
  .eac-title{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .eac-header-actions{flex:none;flex-wrap:nowrap;gap:var(--eac-s1)}
  .eac-header-actions .eac-button{min-height:28px;padding:3px 9px}
  .eac-global-summary,.eac-global-body{padding-inline:var(--eac-s3)}
  .eac-workspace{padding:var(--eac-s2) var(--eac-s3) var(--eac-s4)}
  .eac-panels{gap:var(--eac-s4)}.eac-panel-body{padding:var(--eac-s3) 0 0}
  .eac-section-head{flex-direction:column}.eac-section-actions{justify-content:flex-start}.eac-group-actions{justify-content:flex-start}
  .eac-workspace[data-panel=models] .eac-section-head{flex-direction:row;align-items:center;flex-wrap:wrap;gap:var(--eac-s2)}
  .eac-workspace[data-panel=models] .eac-section-actions{max-width:100%}
  .eac-row-item{grid-template-columns:minmax(0,1fr) auto auto;grid-template-areas:"main switch more" "metric metric metric";gap:var(--eac-s2);padding:var(--eac-s3)}
  .eac-row-item:has(.eac-row-controls :is(.eac-button,.eac-tier-row)){grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"main switch" "more more"}
  .eac-row-item:has(.eac-row-controls :is(.eac-button,.eac-tier-row))>.eac-row-controls{justify-content:flex-start}
  .eac-row-item:has(.eac-row-controls :is(.eac-button,.eac-tier-row))>.eac-row-metric{grid-area:auto;grid-column:1/-1}
  .eac-workspace[data-panel=advanced] .eac-row-name,.eac-extensions .eac-row-name{white-space:normal;overflow-wrap:anywhere}
  .eac-row-credit{justify-content:flex-start}
  .eac-row-item>.eac-row-more{grid-area:auto;grid-column:1/-1;margin-top:0}
  .eac-account-form{grid-template-columns:1fr}.eac-form-actions{grid-column:1}
  .eac-model-head{grid-template-columns:auto minmax(0,1fr) auto;grid-template-areas:"switch copy aside" "defaults defaults defaults";row-gap:var(--eac-s1)}
  .eac-model-defaults{text-align:left;white-space:normal}
  /* ⚠️ **绝不隐藏模型 id**：小浣熊免费/订阅两侧的展示名完全相同（订阅侧 id 多一个
     「-p」后缀），藏了 id 就看不出这一行到底是哪一侧的哪个模型（用户报障）。窄屏只把
     id 从「与名字同一行」改成「名字下面一行」。
     ⚠️ 这里是模板字面量内部：注释里**不能出现反引号**，否则字符串提前闭合、后面的
     片段被当成 JS 执行（踩过一次：ReferenceError: p is not defined）。 */
  .eac-model-copy{flex-direction:column;align-items:flex-start;gap:0}
  .eac-model-id{max-width:100%;flex:0 0 auto;white-space:normal;overflow-wrap:anywhere}
}
/* 极窄（宿主设置面板常见宽度 ~380px）：渠道 tab 由「横向滚动」改「两列网格」。
   横向滚动会把一半渠道藏起来（用户报障「点开是这样」= 只能看到 3 个渠道），
   两列网格仍然是紧凑成排的按钮，但一屏能看全，不用猜右边还有没有东西。 */
@container eac (max-width:470px){
  .eac-providers{grid-template-columns:repeat(2,minmax(0,1fr));padding-bottom:0}
  .eac-provider{padding:var(--eac-s2) var(--eac-s3)}
  .eac-provider-name{font-size:var(--eac-fs-sm)}
  .eac-provider-meta{font-size:var(--eac-fs-xs)}
  .eac-title{font-size:var(--eac-fs-lg)}
  /* 极窄屏：状态灯让位给两个按钮（卡片上的状态点仍在），保证吸顶页头只占一行。 */
  .eac-header-actions .eac-status-chip{display:none}
  .eac-extensions .eac-header-actions .eac-status-chip{display:inline-flex}
  .eac-select{width:100%}
}
@container eac (max-width:420px){
  .eac-model-head{grid-template-areas:"switch copy edit" "defaults defaults defaults" "tags tags tags"}
  .eac-model-aside{display:contents}
  .eac-model-aside>.eac-button{grid-area:edit}
  .eac-model-aside>.eac-model-tags{grid-area:tags}
  .eac-model-tags:empty{display:none}
}
@container eac (max-width:390px){.eac-title{font-size:15px}.eac-panels{gap:var(--eac-s3)}.eac-panel-tab{font-size:var(--eac-fs-sm)}}
/* 触屏：可点区域放大到 36px 以上，输入框 16px（iOS 聚焦时不再自动放大整页）。 */
@media (pointer:coarse){
  .eac-settings .eac-button,.eac-settings .eac-more,.eac-settings .eac-tier,.eac-settings .eac-notice-close,.eac-settings .eac-select,.eac-settings .eac-provider-group-toggle{min-height:36px}
  .eac-settings .eac-switch{width:44px;height:24px}
  .eac-settings .eac-switch-knob{width:20px;height:20px}
  .eac-settings .eac-switch[aria-checked=true] .eac-switch-knob{transform:translateX(20px)}
  .eac-settings .eac-input,.eac-settings select{font-size:16px}
  .eac-context-pill .eac-context-segment{min-height:28px}
  .eac-quota-trigger{min-height:32px}
  .eac-image-zoom .eac-button{min-height:36px}
}
@media(prefers-reduced-motion:reduce){:where(.eac-settings,.eac-context-pill,.eac-quota-pill,.eac-quota-popover,.eac-image-result,.eac-media-result) *{scroll-behavior:auto!important;transition:none!important;animation:none!important}}
`

function installStyles() {
  if (typeof document === 'undefined' || !document.head || !document.createElement) return () => {}
  const element = document.createElement('style')
  element.dataset.eacRouter = ''
  element.textContent = CLIENT_STYLES
  document.head.append(element)
  let active = true
  return () => { if (!active) return; active = false; element.remove() }
}

// ── src/client/model-params.js ──
// 模型参数纯计算：档位、摘要、输出上限与校验。UI 原语只负责渲染和提交。
const EFFORT_LABELS = Object.freeze({
  none: '不思考', minimal: '极少', light: '轻', low: '低', medium: '中', high: '高', extra_high: '极高', xhigh: '极高', max: '最大',
  on: '开启', off: '关闭',
  level_1: '极少', level_2: '低', level_3: '中', level_4: '高', level_5: '最大',
})

const OUTPUT_TIERS = Object.freeze([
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

function formatTokens(n) {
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

function formatContextTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return String(n ?? '')
  if (n >= 245_000 && n <= 262_144) return '256K'
  if (n >= 500_000 && n <= 524_288) return '512K'
  if (n >= 950_000 && n <= 1_100_000) return '1M'
  if (n >= 1000 && n % 1000 === 0) return `${n / 1000}K`
  if (n >= 10_000) return `${Math.round(n / 1000)}K`
  return Number(n).toLocaleString('en-US')
}

function tiersUnder(all, ceiling, allowUnknown = false) {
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

function matchesTierValue(currentValue, tier) {
  const num = Number(currentValue)
  if (!Number.isFinite(num) || num <= 0) return false
  return num === tier.tokens || (num >= tier.min && num <= tier.max)
}

function defaultParamSummary(model, outputLabel = '输出') {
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

function baseModelSummary(model, outputLabel) {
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

function outputTiersForModel(model, providerId) {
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

function outputChoices(tiers, fallback) {
  const sameLabel = tiers.some(tier => matchesTierValue(fallback, tier))
  const standard = tiers.map(tier => matchesTierValue(fallback, tier) ? { ...tier, tokens: fallback, restore: true } : tier)
  return sameLabel ? standard : [{ label: fallback > 0 ? `默认（${formatTokens(fallback)}）` : '清除覆盖', tokens: fallback, restore: true }, ...standard]
}

function outputConflicts(tokens, context) {
  return modelTokenValue(tokens) && modelTokenValue(context) && tokens >= context
}

function paramSummary(value) {
  if (!value) return ''
  const parts = []
  if (modelTokenValue(value.contextWindow)) parts.push(`上下文 ${formatContextTokens(value.contextWindow)}`)
  if (modelTokenValue(value.maxTokens)) parts.push(`输出 ${formatTokens(value.maxTokens)}`)
  if (value.reasoningEffort) parts.push(`思考 ${EFFORT_LABELS[value.reasoningEffort] || value.reasoningEffort}`)
  if (typeof value.supportsImage === 'boolean') parts.push(value.supportsImage ? '图片开' : '图片关')
  return parts.join(' · ')
}

// ── src/client/context-controls.js ──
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

// ── src/client/ui.js ──
// UI 原语与表单组件。
// 原语（button/primary/danger/tag/avatarText）是普通函数调用而不是组件元素，
// 测试按 props 断言；表单（AccountForm/ModelParams 等）是 React 组件，自带 Hook。

const button = (label, onClick, disabled, props = {}) => h('button', {
  ...props, type: props.type || 'button', onClick, disabled,
  className: `eac-button${props.className ? ` ${props.className}` : ''}`,
}, label)
const primary = (label, onClick, disabled, props = {}) => button(label, onClick, disabled, { ...props, className: `is-primary${props.className ? ` ${props.className}` : ''}` })
const danger = (label, onClick, disabled, props = {}) => button(label, onClick, disabled, { ...props, className: `is-danger${props.className ? ` ${props.className}` : ''}` })
const avatarText = name => { const first = Array.from(name || '?')[0] || '?'; return first.toUpperCase() }
const tag = (label, tone, title) => h('span', { key: label, className: 'eac-tag', 'data-tone': tone === 'warning' ? 'warn' : tone || undefined, title }, label)
/**
 * 单个模型的可调参数。档位与校验由 model-params.js 计算，本组件只负责交互与提交。
 */

function outputButtons({ choices, value, context, disabled, onChange }) {
  return choices.map(tier => {
    const conflict = outputConflicts(tier.tokens, context)
    return h('button', {
      key: tier.label, type: 'button', className: 'eac-tier', disabled: disabled || conflict,
      'aria-pressed': tier.restore && value == null || matchesTierValue(value, tier),
      title: conflict ? '输出上限须小于上下文窗口' : tier.restore ? '恢复默认输出上限' : undefined,
      onClick: () => { if (!disabled && !conflict) onChange(tier.restore ? null : tier.tokens) },
    }, tier.label)
  })
}

function ModelParamsEditor({
  ariaLabel,
  contextProps,
  outputProps,
  capabilityControls,
  pending,
  error,
  saved,
  resetAction,
  emptyMessage,
}) {
  return h('div', { className: 'eac-params', ...(ariaLabel ? { 'aria-label': ariaLabel } : {}) },
    contextProps ? ContextWindowField(contextProps) : null,
    outputProps ? h('div', { className: 'eac-param-group' },
      h('p', { className: 'eac-group-title' }, '输出上限'),
      h('div', { className: 'eac-tier-row', role: 'group', 'aria-label': '输出上限' },
        ...outputButtons(outputProps.buttons)),
      outputProps.conflictNote ? h('p', { className: 'eac-action-note', role: 'status' }, outputProps.conflictNote) : null,
      h('input', {
        className: 'eac-input', type: 'number', inputMode: 'numeric', min: 1, max: outputProps.max,
        step: 1, disabled: outputProps.disabled, 'aria-label': '自定义输出上限',
        value: outputProps.value, placeholder: '自定义 Token 数',
        onChange: event => outputProps.onChangeDraft(event.target.value),
        onBlur: () => { void outputProps.onCommit() },
        onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); void outputProps.onCommit() } },
      })) : null,
    capabilityControls,
    pending ? h('p', { className: 'eac-params-note', role: 'status' }, '正在保存…') : null,
    error ? h('p', { className: 'eac-model-reason', role: 'alert' }, error) : null,
    saved && !pending && !error ? h('p', { className: 'eac-params-note', role: 'status' }, '已保存。') : null,
    resetAction ? h('div', { className: 'eac-form-actions' },
      button('恢复默认', resetAction.onClick, resetAction.disabled)) : null,
    emptyMessage ? h('p', { className: 'eac-muted' }, emptyMessage) : null)
}

function ModelParams({ value, model, providerId, disabled, onSave, allowedFields }) {
  const current = value || {}
  const allows = field => !Array.isArray(allowedFields) || allowedFields.includes(field)
  const explicitClears = Array.isArray(allowedFields)
  const contextWindow = model.defaultContextWindow ?? model.contextWindow ?? model.context
  const contextView = explicitClears ? declaredContextView({ ...model, params: current }) : null
  const contextOverride = contextView ? contextView.override
    : model.contextOptions && !model.contextOptions.includes(current.contextWindow) ? null : current.contextWindow
  const outputTiers = outputTiersForModel(model, providerId)
  const efforts = Array.isArray(model.efforts) ? model.efforts : []
  // 即点即存，保存成功或失败都留在当前编辑器，便于连续调整或重试。
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState('')
  const [saved, setSaved] = React.useState(false)
  const [outputDraft, setOutputDraft] = React.useState(null)
  const locked = disabled || pending
  const save = async (values, field) => {
    if (locked) return false
    setPending(true); setError(''); setSaved(false)
    // 共用 pack 后端会剥去 field 并按整行替换；自定义数值与档位点击都必须保留其它覆盖。
    const ok = await onSave(!explicitClears && field ? { ...current, ...values } : values, field)
    setPending(false)
    if (ok === false) setError('保存失败，可重试。'); else { setSaved(true); if (field === undefined) setOutputDraft(null) }
    return ok !== false
  }
  const set = (key, value) => {
    if (current[key] !== value && !(current[key] === undefined && value === null)) {
      // 共用 pack 后端会剥去 field 并按整行替换；只有 managed 的单字段补丁路径发 patch。
      void save(explicitClears ? { [key]: value } : { ...current, [key]: value ?? undefined }, key)
    }
  }
  const vision = typeof model.supportsImage === 'boolean' ? model.supportsImage : null
  const outputCeiling = modelOutputCeiling(model, providerId)
  const outputContext = contextView?.unavailable ? contextWindow : contextOverride ?? contextWindow
  const outputConflictNote = modelTokenValue(outputContext)
    && outputChoices(outputTiers, model.defaultMaxTokens).some(tier => outputConflicts(tier.tokens, outputContext))
    ? `当前上下文 ${formatTokens(outputContext)}，输出上限须小于上下文窗口。` : ''
  const commitOutput = async () => {
    if (outputDraft === null) return
    const raw = outputDraft.trim()
    if (raw === '') {
      if (current.maxTokens != null && await save({ maxTokens: null }, 'maxTokens')) setOutputDraft(null)
      else if (current.maxTokens == null) setOutputDraft(null)
      return
    }
    const tokens = Number(raw)
    if (!modelTokenValue(tokens)) { setError('请输入 1 至 10,000,000 的整数。'); return }
    if (outputCeiling && tokens > outputCeiling) { setError(`输出上限最多 ${formatTokens(outputCeiling)}。`); return }
    if (outputConflicts(tokens, outputContext)) { setError('输出上限须小于上下文窗口。'); return }
    if (await save({ maxTokens: tokens }, 'maxTokens')) setOutputDraft(null)
  }
  const hasContext = modelTokenValue(contextWindow) || modelTokenValue(current.contextWindow)
  const hasOutput = outputTiers.length || current.maxTokens !== undefined
  const hasOverrides = current.contextWindow !== undefined || current.maxTokens !== undefined
    || current.reasoningEffort !== undefined || current.supportsImage !== undefined || current.maxMode !== undefined
  const reset = () => {
    if (!explicitClears) { void save({}); return }
    const patch = Object.fromEntries(['contextWindow', 'maxTokens', 'reasoningEffort', 'supportsImage', 'maxMode']
      .filter(field => current[field] !== undefined && allows(field)).map(field => [field, null]))
    if (Object.keys(patch).length) void save(patch)
  }
  return ModelParamsEditor({
    contextProps: hasContext && allows('contextWindow') ? {
      capacity: contextWindow, exact: model.contextOptions,
      override: contextOverride,
      explicit: contextView?.explicit, unavailable: contextView?.unavailable,
      reserve: current.maxTokens ?? model.defaultMaxTokens,
      hints: model.contextOptionHints,
      tiers: providerCaps(providerId)?.contextTiers,
      disabled: locked, onChange: value => set('contextWindow', value),
    } : null,
    outputProps: hasOutput && allows('maxTokens') ? {
      buttons: { choices: outputChoices(outputTiers, model.defaultMaxTokens), value: current.maxTokens,
        context: outputContext, disabled: locked, onChange: value => set('maxTokens', value) },
      conflictNote: outputConflictNote,
      max: outputCeiling ?? 10_000_000,
      disabled: locked,
      value: outputDraft ?? (current.maxTokens ?? ''),
      onChangeDraft: setOutputDraft,
      onCommit: commitOutput,
    } : null,
    capabilityControls: [
      efforts.length && allows('reasoningEffort') ? h('div', { key: 'effort', className: 'eac-param-group' },
        h('p', { className: 'eac-group-title' }, '思考深度'),
        h('div', { className: 'eac-tier-row', role: 'group', 'aria-label': '思考深度' },
          !efforts.includes(model.defaultEffort) ? h('button', {
            type: 'button', className: 'eac-tier', disabled: locked, 'aria-pressed': current.reasoningEffort === undefined,
            onClick: () => set('reasoningEffort', null),
          }, '清除覆盖') : null,
          ...efforts.map(level => h('button', {
            type: 'button', key: level, className: 'eac-tier', disabled: locked,
            'aria-pressed': (current.reasoningEffort ?? model.defaultEffort) === level,
            title: level === model.defaultEffort ? '恢复默认思考深度' : undefined,
            onClick: () => set('reasoningEffort', level === model.defaultEffort ? null : level),
          }, EFFORT_LABELS[level] || level)))) : null,
      vision !== null && allows('supportsImage') ? h('div', { key: 'vision', className: 'eac-param-group' },
        h('p', { className: 'eac-group-title' }, '图片输入'),
        h('div', { className: 'eac-tier-row', role: 'group', 'aria-label': '图片输入' },
          ...[true, false].map(enabled => h('button', {
            key: String(enabled), type: 'button', className: 'eac-tier', disabled: locked,
            'aria-pressed': (current.supportsImage ?? vision) === enabled,
            title: enabled === vision ? '恢复默认图片输入' : undefined,
            onClick: () => set('supportsImage', enabled === vision ? null : enabled),
          }, enabled ? '开' : '关')))) : null,
    ],
    pending, error, saved,
    resetAction: hasOverrides ? { disabled: locked, onClick: reset } : null,
    emptyMessage: !hasContext && !hasOutput && !efforts.length && vision === null ? '该模型未上报可调能力' : '',
  })
}
function AccountForm({ account, disabled, save, enabledLabel = '参与自动选号' }) {
  const [nickname, setNickname] = React.useState(account.nickname)
  const [enabled, setEnabled] = React.useState(account.enabled)
  // 行内开关只改变 enabled；不能因此重置尚未保存的备注草稿。
  React.useEffect(() => { setNickname(account.nickname) }, [account.id, account.nickname])
  React.useEffect(() => { setEnabled(account.enabled) }, [account.id, account.enabled])
  return h('form', { className: 'eac-account-form', onSubmit: event => { event.preventDefault(); void save(account.id, nickname, enabled) } },
    h('label', { className: 'eac-field' },
      h('span', null, '账号备注'),
      h('input', { className: 'eac-input', type: 'text', value: nickname, required: true, disabled, placeholder: '例如：主力账号',
        // HTML maxLength 按 UTF-16 码元计数，会把一个 emoji 算成两个；这里按码点截到 80。
        onChange: e => setNickname(Array.from(e.target.value).slice(0, 80).join('')) })),
    h('label', { className: 'eac-checkbox' },
      h('input', { type: 'checkbox', checked: enabled, disabled, onChange: e => setEnabled(e.target.checked) }),
      enabledLabel),
    h('div', { className: 'eac-form-actions' }, primary('保存账号', undefined, disabled, { type: 'submit' })))
}
function PlanKeyForm({ disabled, guide, onSave }) {
  const [apiKey, setApiKey] = React.useState('')
  return h('form', { className: 'eac-account-form', onSubmit: async event => {
    event.preventDefault()
    const saved = await onSave(apiKey)
    if (saved) setApiKey('')
  } },
    h('label', { className: 'eac-field' }, h('span', null, 'API Key'), h('input', { className: 'eac-input', type: 'password', autoComplete: 'off', required: true, disabled, value: apiKey, onChange: e => setApiKey(e.target.value) })),
    guide ? h('p', { className: 'eac-params-note' }, guide) : null,
    h('div', { className: 'eac-form-actions' }, primary('保存 API Key', undefined, disabled, { type: 'submit' })))
}
// 控制台账号密码登录表单（免浏览器）：密码仅本次提交，不落盘；宿主换 refresh token 自动续期。
function PlanPasswordForm({ disabled, guide, onSave }) {
  const [username, setUsername] = React.useState('')
  const [password, setPassword] = React.useState('')
  return h('form', { className: 'eac-account-form', onSubmit: async event => {
    event.preventDefault()
    const saved = await onSave(username, password)
    if (saved) setPassword('')
  } },
    h('label', { className: 'eac-field' }, h('span', null, '控制台账号'), h('input', { className: 'eac-input', type: 'text', autoComplete: 'username', required: true, disabled, placeholder: '手机号 / 邮箱', value: username, onChange: e => setUsername(e.target.value) })),
    h('label', { className: 'eac-field' }, h('span', null, '控制台密码'), h('input', { className: 'eac-input', type: 'password', autoComplete: 'current-password', required: true, disabled, value: password, onChange: e => setPassword(e.target.value) })),
    h('p', { className: 'eac-params-note' }, guide || '密码仅用于本次登录、绝不保存；登录后令牌自动续期。账号若需短信/扫码验证码，请改用浏览器登录。'),
    h('div', { className: 'eac-form-actions' }, primary('账号密码登录', undefined, disabled, { type: 'submit' })))
}
// 控制台会话粘贴表单：展示渠道专属字段引导，接受 Cookie / 请求头 / cURL / JSON / 阿里云 AccessKey。
function ConsoleCookieForm({ disabled, hint, guide, onSave }) {
  const [cookie, setCookie] = React.useState('')
  const [revealed, setRevealed] = React.useState(false)
  return h('form', { className: 'eac-account-form', onSubmit: async event => {
    event.preventDefault()
    const saved = await onSave(cookie)
    if (saved) setCookie('')
  } },
    h('label', { className: 'eac-field' },
      h('span', null, '控制台凭据 / Cookie'),
      h('textarea', {
        className: revealed ? 'eac-input eac-textarea' : 'eac-input eac-textarea eac-secret-textarea',
        rows: 3, autoComplete: 'off', spellCheck: false, required: true, disabled,
        placeholder: hint || '粘贴控制台 Cookie、请求头或 cURL',
        value: cookie, onChange: e => setCookie(e.target.value),
      }),
      guide ? h('p', { className: 'eac-params-note' }, guide) : null,
      h('p', { className: 'eac-params-note' }, '浏览器登录会使用宿主可用的登录方式；也可直接粘贴控制台凭据。')),
    h('div', { className: 'eac-form-actions' },
      primary('保存会话', undefined, disabled, { type: 'submit' }),
      button(revealed ? '隐藏内容' : '显示内容', () => setRevealed(v => !v), disabled, { 'aria-pressed': revealed })))
}
function CredentialImportForm({ disabled, hint, onSave, onCancel }) {
  const [credential, setCredential] = React.useState('')
  const [revealed, setRevealed] = React.useState(false)
  return h('form', { className: 'eac-account-form', onSubmit: async event => {
    event.preventDefault()
    const saved = await onSave(credential)
    if (saved) setCredential('')
  } },
    h('label', { className: 'eac-field' },
      h('span', null, '凭据内容'),
      h('textarea', {
        className: revealed ? 'eac-input eac-textarea' : 'eac-input eac-textarea eac-secret-textarea',
        rows: 3, autoComplete: 'off', spellCheck: false, required: true, disabled,
        placeholder: hint || '粘贴 Token、Cookie 或 JSON 凭据', value: credential,
        onChange: e => setCredential(e.target.value),
      })),
    h('div', { className: 'eac-form-actions' },
      primary('导入凭据', undefined, disabled, { type: 'submit' }),
      button(revealed ? '隐藏内容' : '显示内容', () => setRevealed(v => !v), disabled, { 'aria-pressed': revealed }),
      onCancel ? button('取消', onCancel, disabled) : null))
}
// 官网负责发码，插件只按用户明确确认的手机号和本次验证码提交一次。
// 两个输入框不绑定状态，组件卸载即丢弃；登录同意也仅限本次。
function websiteSmsError({ phone, code, agreed }) {
  if (agreed !== true) return '请先阅读并勾选登录授权。'
  if (typeof phone !== 'string' || !/^1[3-9]\d{9}$/.test(phone)) return '请输入正确的 11 位手机号。'
  if (typeof code !== 'string' || !/^\d{4,8}$/.test(code)) return '请输入 4 至 8 位数字短信验证码。'
  return ''
}

function WebsiteSmsLoginForm({ website, autoCheckin, disabled, onSave, onCancel }) {
  const phone = React.useRef(null)
  const code = React.useRef(null)
  const pending = React.useRef(false)
  const [agreed, setAgreed] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const locked = busy || disabled
  const clear = () => {
    if (phone.current) phone.current.value = ''
    if (code.current) code.current.value = ''
    setAgreed(false)
    setError('')
  }
  const submit = async event => {
    event.preventDefault()
    if (locked || pending.current) return
    const input = { phone: phone.current.value.trim(), code: code.current.value.trim(), agreed }
    const issue = websiteSmsError(input)
    if (issue) return setError(issue)
    pending.current = true
    setBusy(true)
    setError('')
    try {
      const result = await onSave(input)
      if (result?.signedIn === true) clear()
      else if (code.current) code.current.value = ''
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const link = (href, label, className) => h('a', { href, className, target: '_blank', rel: 'noopener noreferrer' }, label)
  return h('form', { className: 'eac-account-form eac-website-sms', autoComplete: 'off', onSubmit: submit },
    h('p', { className: 'eac-muted' }, website.notice),
    autoCheckin !== false && h('p', { className: 'eac-muted' }, autoCheckin === true
      ? '自动签到已开启，登录后将按设置领取每日积分。可在「渠道」中关闭。'
      : '登录后可能按已有设置自动签到。请在「渠道」中核对。'),
    h('div', { className: 'eac-form-actions' }, link(website.url, website.label, 'eac-button'),
      h('span', { className: 'eac-params-note' }, website.hint)),
    h('label', { className: 'eac-field' }, h('span', null, '手机号'),
      h('input', { className: 'eac-input', ref: phone, type: 'tel', inputMode: 'tel', autoComplete: 'off',
        placeholder: '11 位手机号', required: true, disabled: locked })),
    h('label', { className: 'eac-field' }, h('span', null, '短信验证码'),
      h('input', { className: 'eac-input', ref: code, type: 'password', inputMode: 'numeric', autoComplete: 'off',
        placeholder: '4 至 8 位数字', required: true, disabled: locked })),
    h('label', { className: 'eac-checkbox' },
      h('input', { type: 'checkbox', required: true, disabled: locked, checked: agreed, onChange: event => setAgreed(event.target.checked) }),
      h('span', null, '我已阅读并同意', link(website.terms, '用户协议'), '和', link(website.privacy, '隐私政策'),
        '，授权 UR 提交本次登录并保存登录状态。')),
    error ? h('p', { className: 'eac-model-reason', role: 'alert' }, error) : null,
    h('div', { className: 'eac-form-actions' },
      primary(busy ? '验证中…' : '验证并登录', undefined, locked || !agreed, { type: 'submit' }),
      button('取消', () => { clear(); onCancel() }, false)))
}
function SmsLoginForm({ disabled, onSave, onCancel }) {
  const [phone, setPhone] = React.useState('')
  const [code, setCode] = React.useState('')
  const [challenge, setChallenge] = React.useState(null)
  const [error, setError] = React.useState('')
  const [phase, setPhase] = React.useState('')
  const phaseRef = React.useRef('')
  const [now, setNow] = React.useState(Date.now())
  React.useEffect(() => {
    if (!challenge || typeof setInterval !== 'function') return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => { if (typeof clearInterval === 'function') clearInterval(timer) }
  }, [challenge])
  const submit = async (nextPhase, action, failure) => {
    if (phaseRef.current || disabled) return null
    phaseRef.current = nextPhase
    setPhase(nextPhase)
    setError('')
    try {
      const result = await action()
      if (result === false) setError(failure)
      return result
    } finally {
      phaseRef.current = ''
      setPhase('')
    }
  }
  const send = async event => {
    event.preventDefault()
    if (phaseRef.current || disabled) return
    const normalized = phone.replace(/\D/g, '').slice(0, 11)
    if (!/^1[3-9]\d{9}$/.test(normalized)) return setError('请输入正确的手机号')
    return submit('send', async () => {
      const result = await onSave({ phone: normalized })
      if (result?.challengeId) {
        setChallenge(result)
        setCode('')
        setNow(Date.now())
      }
      return result
    }, '验证码发送失败，请稍后重试。')
  }
  const verify = async event => {
    event.preventDefault()
    if (phaseRef.current || disabled) return
    const normalized = code.replace(/\D/g, '').slice(0, 6)
    if (!/^\d{6}$/.test(normalized)) return setError('请输入 6 位短信验证码')
    return submit('verify', () => onSave({ challengeId: challenge.challengeId, code: normalized }), '验证失败，可重试；验证码过期请重新获取。')
  }
  const reset = () => { setChallenge(null); setCode(''); setError(''); setNow(Date.now()) }
  const resendReady = !challenge || now >= (challenge.resendAfter ?? 0)
  const busy = disabled || phase !== ''
  const phaseNote = phase === 'send' ? '正在等待短信发送，请完成登录页验证。'
    : phase === 'verify' ? '正在验证短信验证码…' : '点击「打开登录页」完成官方人机验证后，等待验证码发送。'
  const submitLabel = phase === 'send' ? '等待验证码…' : phase === 'verify' ? '验证中…' : challenge ? '验证并登录' : '获取验证码'
  return h('form', { className: 'eac-account-form', onSubmit: challenge ? verify : send },
    challenge ? h('label', { className: 'eac-field' },
      h('span', null, '短信验证码'),
      h('input', {
        className: 'eac-input', type: 'text', inputMode: 'numeric', autoComplete: 'one-time-code',
        required: true, disabled: busy, maxLength: 6, value: code, placeholder: '6 位验证码',
        onChange: event => setCode(event.target.value.replace(/\D/g, '').slice(0, 6)),
      }),
      h('p', { className: 'eac-params-note' }, challenge.maskedPhone ? `验证码已发送至 ${challenge.maskedPhone}。` : '验证码已发送。'))
      : h('label', { className: 'eac-field' },
        h('span', null, '手机号'),
        h('input', {
          className: 'eac-input', type: 'tel', inputMode: 'tel', autoComplete: 'tel',
          required: true, disabled: busy, maxLength: 11, value: phone, placeholder: '11 位手机号',
          onChange: event => setPhone(event.target.value.replace(/\D/g, '').slice(0, 11)),
        })),
    h('p', { className: 'eac-params-note' }, phaseNote),
    error ? h('p', { className: 'eac-model-reason', role: 'alert' }, error) : null,
    h('div', { className: 'eac-form-actions' },
      primary(submitLabel, undefined, busy, { type: 'submit' }),
      challenge ? button('重新获取', reset, busy || !resendReady) : null,
      onCancel ? button('取消', onCancel, false) : null))
}
function PlanModelParams({ model, providerId, disabled, value, onSave }) {
  const [error, setError] = React.useState('')
  const [saved, setSaved] = React.useState(false)
  const [pending, setPending] = React.useState(false)
  const [outputDraft, setOutputDraft] = React.useState(null)
  const current = value ?? model.params ?? {}
  const locked = disabled || pending
  const contextCeiling = model.defaultContextWindow ?? model.contextWindow
  const effortLabels = model.thinkingToggle ? { off: '关闭', medium: '开启' } : EFFORT_LABELS
  const outputDefault = model.defaultMaxOutputLength ?? model.maxOutputLength
  const outputTiers = outputTiersForModel(model, providerId)
  const outputCeiling = modelOutputCeiling(model, providerId)
  const context = current.contextWindow == null ? contextCeiling : Number(current.contextWindow)
  const outputConflictNote = modelTokenValue(context)
    && outputChoices(outputTiers, outputDefault).some(tier => outputConflicts(tier.tokens, context))
    ? `当前上下文 ${formatTokens(context)}，输出上限须小于上下文窗口。` : ''
  const save = async patch => {
    if (locked) return false
    const next = { ...current, ...patch }
    const params = Object.fromEntries(['maxTokens', 'contextWindow', 'supportsImage', 'reasoningEffort']
      .filter(field => (next[field] ?? undefined) !== (model.params?.[field] ?? undefined))
      .map(field => [field, next[field] ?? null]))
    for (const field of ['maxTokens', 'contextWindow'].filter(field => Object.hasOwn(params, field))) {
      params[field] = params[field] == null || params[field] === '' ? null : Number(params[field])
      if (params[field] !== null && !modelTokenValue(params[field])) {
        setError('请输入 1 至 10,000,000 的整数。')
        return false
      }
    }
    if (params.maxTokens != null && outputCeiling && params.maxTokens > outputCeiling) {
      setError(`输出上限最多 ${formatTokens(outputCeiling)}。`)
      return false
    }
    if ((Object.hasOwn(params, 'maxTokens') || Object.hasOwn(params, 'contextWindow')) &&
      outputConflicts(next.maxTokens == null || next.maxTokens === '' ? outputDefault : Number(next.maxTokens), next.contextWindow == null ? contextCeiling : Number(next.contextWindow))) {
      setError('输出上限须小于上下文窗口。')
      return false
    }
    const editingOutput = Object.hasOwn(patch, 'maxTokens')
    if (!Object.keys(params).length) {
      if (editingOutput) { setOutputDraft(null); setError('') }
      return true
    }
    setPending(true); setError(''); setSaved(false)
    try {
      if (await onSave(params) !== false) {
        if (editingOutput) setOutputDraft(null)
        setSaved(true)
        return true
      }
    } catch { /* 保存失败时保留输入，允许用户重试。 */ }
    finally { setPending(false) }
    setError('保存失败，可重试。')
    return false
  }
  const choose = (label, field, selected, values, labels, fallback, fallbackLabel) => h('label', { className: 'eac-field', key: label },
    h('span', null, label), h('select', { className: 'eac-input', value: selected ?? fallback ?? '', disabled: locked,
      onChange: event => { const next = event.target.value === fallback ? '' : event.target.value; void save({ [field]: field === 'reasoningEffort' ? next || null : next === '' ? null : next === 'true' }) } },
    fallback ? null : h('option', { value: '' }, fallbackLabel),
    ...values.map(option => h('option', { key: option, value: option }, labels?.[option] ?? option))))
  const commitOutput = async () => {
    if (outputDraft === null) return
    const raw = outputDraft.trim()
    const patch = { maxTokens: raw === '' ? null : Number(raw) }
    await save(patch)
  }
  const hasContext = modelTokenValue(contextCeiling) || modelTokenValue(Number(current.contextWindow))
  const hasOutput = outputTiers.length || current.maxTokens != null
  return ModelParamsEditor({
    ariaLabel: modelDisplayName(model) + ' 的模型设置',
    contextProps: hasContext ? {
      capacity: contextCeiling, exact: model.contextOptions, override: Number(current.contextWindow),
      reserve: Number(current.maxTokens || outputDefault), disabled: locked,
      hints: model.contextOptionHints,
      onChange: next => void save({ contextWindow: next }),
    } : null,
    outputProps: hasOutput ? {
      buttons: { choices: outputChoices(outputTiers, outputDefault), value: current.maxTokens || null,
        context, disabled: locked, onChange: next => void save({ maxTokens: next }) },
      conflictNote: outputConflictNote,
      max: outputCeiling ?? 10_000_000,
      disabled: locked,
      value: outputDraft ?? current.maxTokens ?? '',
      onChangeDraft: setOutputDraft,
      onCommit: commitOutput,
    } : null,
    capabilityControls: h('div', { className: 'eac-param-grid' },
      (model.efforts?.length || model.thinkingLevels?.length) ? choose('默认思考档位', 'reasoningEffort', current.reasoningEffort, model.efforts ?? model.thinkingLevels,
        effortLabels,
        (model.efforts ?? model.thinkingLevels)?.includes(model.defaultEffort) ? model.defaultEffort : null, model.thinkingAutomatic ? '自动（跟随上游）' : '清除覆盖') : null,
      choose('图片输入', 'supportsImage', current.supportsImage == null ? undefined : String(current.supportsImage), ['true', 'false'],
        { true: '开启', false: '关闭' },
        model.defaultVision === null ? null : String(model.defaultVision), '自动')),
    pending, error, saved,
    resetAction: { disabled: locked, onClick: () => void save({ maxTokens: null, contextWindow: null, supportsImage: null, reasoningEffort: null }) },
  })
}

const COT_GUARD_FIELDS = Object.freeze([
  { key: 'maxResumes', label: '自动续跑上限', step: 1 },
  { key: 'windowChars', label: '检测窗口（字符）', step: 100 },
  { key: 'holdRepeatChars', label: '暂存阈值（字符）', step: 20 },
  { key: 'cutRepeatChars', label: '切断阈值（字符）', step: 20 },
  { key: 'minCycleRepeats', label: '周期最少重复次', step: 1 },
  { key: 'minPoolUnits', label: '子句池最少句数', step: 1 },
  { key: 'maxPoolKinds', label: '子句池最大句型数', step: 1 },
  { key: 'poolShare', label: '子句池重复占比', step: 0.01 },
])

function CotLoopGuardForm({ value, disabled, onSave }) {
  const current = normalizeCotLoopGuardOptions(value)
  const [draft, setDraft] = React.useState(() => Object.fromEntries(COT_GUARD_FIELDS.map(f => [f.key, String(current[f.key])])))
  const [error, setError] = React.useState('')
  const signature = COT_GUARD_FIELDS.map(f => current[f.key]).join(',')
  React.useEffect(() => {
    setDraft(Object.fromEntries(COT_GUARD_FIELDS.map(f => [f.key, String(current[f.key])])))
    setError('')
  }, [signature])
  const submit = async event => {
    event.preventDefault()
    const patch = {}
    for (const field of COT_GUARD_FIELDS) {
      const raw = String(draft[field.key] ?? '').trim()
      if (!raw) { setError(`请填写${field.label}。`); return }
      const parsed = Number(raw)
      if (!Number.isFinite(parsed)) { setError(`${field.label}须为有效数字。`); return }
      patch[field.key] = parsed
    }
    const check = validateCotLoopGuardPatch(patch, current)
    if (!check.ok) { setError(`${check.error}。`); return }
    setError('')
    const ok = await onSave({ cotLoopGuardOptions: patch }, { globalNotice: true })
    if (!ok) setError('保存失败，请重试。')
  }
  const reset = async () => {
    setError('')
    const ok = await onSave({ cotLoopGuardOptions: null }, { globalNotice: true })
    if (!ok) setError('恢复默认失败，请重试。')
  }
  return h('form', { className: 'eac-params', onSubmit: submit, noValidate: true, 'aria-label': '思考循环保护检测参数' },
    h('div', { className: 'eac-param-grid' },
      ...COT_GUARD_FIELDS.map(field => {
        const rule = COT_LOOP_GUARD_BOUNDS[field.key]
        return h('label', { className: 'eac-field', key: field.key },
          h('span', null, field.label),
          h('input', {
            className: 'eac-input', type: 'number', inputMode: rule.integer ? 'numeric' : 'decimal',
            min: rule.min, max: rule.max, step: field.step, disabled,
            value: draft[field.key] ?? '',
            onChange: event => { setError(''); setDraft(prev => ({ ...prev, [field.key]: event.target.value })) },
          }))
      })),
    error ? h('p', { className: 'eac-model-reason', role: 'alert' }, error) : null,
    h('div', { className: 'eac-form-actions' },
      primary('保存参数', undefined, disabled, { type: 'submit' }),
      button('恢复默认', () => void reset(), disabled)))
}

// ── src/client/kit/cooldown.js ──
// 通用限流倒计时：provider 只声明数据，计时与渲染留在 kit。
function Cooldown({ limit }) {
  const secondsLeft = () => Math.max(0, Math.ceil((limit.until - Date.now()) / 1000))
  const [seconds, setSeconds] = React.useState(secondsLeft)
  React.useEffect(() => {
    const initial = secondsLeft()
    setSeconds(initial)
    if (!initial) return
    const timer = setInterval(() => {
      const next = secondsLeft()
      setSeconds(next)
      if (!next) clearInterval(timer)
    }, 1000)
    return () => clearInterval(timer)
  }, [limit.until])
  if (!seconds) return '可重试'
  const label = limit.reason === 'rpm' ? '请求频率受限（RPM）' : limit.reason === 'tpm' ? 'Token 速率受限（TPM）' : '请求限速'
  return h('span', { role: 'timer' }, `${label} · ${limit.estimated ? '预计' : '剩余'} ${seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ` : ''}${seconds % 60} 秒`)
}

// ── src/client/kit/index.js ──
// 设计系统原语（kit）：**唯一允许拼 JSX 的地方**。
//
// 为什么单独一层（见 docs/ARCHITECTURE-REVIEW.md §3）：之前每个渠道模块自己拼
// `<section class="eac-section">` + 标题 + 操作按钮 + 列表，于是每接一个渠道就多一套
// 交互（"想到什么堆什么"）。现在把「分区骨架」「列表行」「开关/徽标/空态」这些
// **不可变的形状**收在这里，provider 模块只提供数据与动作。
//
// 纪律：
// 1. 组件不接受任意 className 覆写（要改样式改 styles.js 的令牌/规则）；
// 2. 交互位置固定：主 CTA 在分区标题右侧，破坏性动作弱化为文字按钮；
// 3. 一切列表条目都走 Row，不允许 provider 自己造第二种行形状。

/** 分区骨架：标题 + 一行指标 + 右侧动作 + 内容。 */
const Section = ({ id, title, summary, actions, children }) => h('section', {
  className: 'eac-section',
  ...(id ? { 'aria-labelledby': id } : {}),
},
  h('div', { className: 'eac-section-head' },
    h('div', { className: 'eac-section-copy' },
      h('h3', { ...(id ? { id } : {}), className: 'eac-section-title' }, title),
      summary === undefined || summary === null ? null : h('p', { className: 'eac-summary' }, summary)),
    actions === undefined || actions === null ? null
      : h('div', { className: 'eac-section-actions' }, actions)),
  children)

/** 吸顶操作提示条：统一设置页中渠道与扩展功能区的反馈外观与关闭按钮。 */
const NoticeBar = ({ text, onDismiss }) => {
  if (!text) return null
  const isError = typeof text === 'string' && /(?:失败|无效|错误|未通过|拒绝|无法|暂停|未完成|不支持|超时)/.test(text)
  return h('div', {
    className: 'eac-notice',
    'data-tone': isError ? 'error' : undefined,
    role: isError ? 'alert' : 'status',
    'aria-live': isError ? 'assertive' : 'polite',
  },
  h('p', null, text),
  h('button', { type: 'button', className: 'eac-notice-close', 'aria-label': '关闭提示', onClick: onDismiss }, '×'))
}

/** 列表容器：条目之间只有分隔线，不叠卡片。 */
const ListBox = ({ children }) => h('div', { className: 'eac-list-box' }, children)

/** 开关（role=switch，键盘可用）。 */
const Switch = ({ checked, disabled, label, describedBy, onChange }) => h('button', {
  type: 'button', className: 'eac-switch', role: 'switch', disabled,
  'aria-checked': checked, 'aria-label': label, 'aria-describedby': describedBy, onClick: onChange,
}, h('span', { className: 'eac-switch-knob', 'aria-hidden': 'true' }))

/**
 * 列表行：**所有渠道的账号/用量/条目都用它**。
 *
 * 形状固定为「主体（头像 + 名称 + 徽标 + 副行） | 指标 | 开关 | 展开」，
 * 展开区（`detail`）承载明细与维护动作，默认收起 —— 不再把所有信息平铺。
 */
const Row = ({ key, avatar, name, tags, meta, metric, switchControl, controls, moreLabel, expanded, onToggle, detail, tone }) => {
  const detailId = `eac-row-detail-${encodeURIComponent(key ?? name)}`
  return h('div', { key, className: 'eac-row-item', 'data-off': tone === 'off' ? 'true' : undefined },
    h('div', { className: 'eac-row-main' },
      avatar === undefined ? null : h('span', { className: 'eac-avatar', 'aria-hidden': 'true' }, avatar),
      h('div', { className: 'eac-row-copy' },
        h('span', { className: 'eac-row-head' },
          h('span', { className: 'eac-row-name', title: name }, name),
          tags),
        meta === undefined ? null : h('span', { className: 'eac-row-meta' }, meta))),
    metric === undefined ? null : metric,
    switchControl === undefined ? null : switchControl,
    // 动作与展开按钮同处 more 列：并排放进一个容器，避免两个 grid 项叠在同一格。
    (controls?.length || moreLabel !== undefined) ? h('div', { className: 'eac-row-controls' },
      ...(controls?.length ? controls : []),
      moreLabel === undefined ? null
        : h('button', {
          // 可访问名必须包含可见文字（WCAG 2.5.3）：「管理」而不是「更多操作」。
          type: 'button', className: 'eac-more', 'aria-expanded': expanded, 'aria-label': `${expanded ? '收起' : moreLabel} ${name}`, 'aria-controls': detailId,
          onClick: onToggle,
        }, expanded ? '收起' : moreLabel)) : null,
    expanded && detail ? h('div', { className: 'eac-row-more', id: detailId }, detail) : null)
}

/** 空态：三态区分（读取中 / 失败+重试 / 确实没有）。 */
const EmptyState = ({ loading, failed, onRetry, disabled, emptyText, loadingText }) => {
  if (loading) return h('p', { className: 'eac-empty' }, loadingText ?? '正在读取…')
  if (failed) {
    return h('div', { className: 'eac-empty' },
      h('span', null, '读取失败。'),
      button('重试', onRetry, disabled))
  }
  return h('p', { className: 'eac-empty' }, emptyText)
}

/** 指标块（余额/用量数字）：数字比标签大，等宽数字。 */
const remainingBar = (fraction, label) => typeof fraction === 'number'
  ? h('progress', { className: 'eac-remaining', 'data-low': fraction <= 0.1 || undefined, max: 1, value: fraction,
    'aria-label': `${label}的剩余额度` })
  : null

const Metric = ({ value, unit, fraction, label }) =>
  h('div', { className: 'eac-row-metric' },
    h('span', { className: `eac-row-credit${typeof value === 'string' ? ' is-unknown' : ''}` },
      displayNumber(value), unit === undefined ? null : h('small', null, unit)),
    remainingBar(fraction, label))

// ── src/client/kit/relay-panel.js ──
// 浏览器转接画面：官方页留在本机无头浏览器，设置页只镜像画面并转发明确输入。
// 状态按「渠道 + 登录代次」隔离；旧帧的异步图片加载不能覆盖新帧。
const RELAY_FRAME_TOKEN = Symbol('unified-router-relay-frame')
let relayDrag = null
let relaySuppressClick = null

function RelayPanel({ frame, ui, providerId }) {
  if (!frame?.image && !frame?.url) return null
  if (frame.provider && providerId && frame.provider !== providerId) return null
  const owner = frame.provider ?? providerId
  const session = frame.session ?? null
  const sameRelay = record => !!record && record.owner === owner && record.session === session
  const send = event => {
    if (frame.inputCall) ui.act(...frame.inputCall, event)
  }
  const coords = e => {
    const rect = e.currentTarget.getBoundingClientRect()
    return { x: (e.clientX - rect.left) / rect.width * (frame.width || 390), y: (e.clientY - rect.top) / rect.height * (frame.height || 844) }
  }
  const primaryPointer = e => typeof e.button !== 'number' || e.button === 0
  const onDown = e => {
    if (!primaryPointer(e)) return
    e.currentTarget.setPointerCapture?.(e.pointerId)
    const { x, y } = coords(e)
    relayDrag = { owner, session, pointerId: e.pointerId }
    relaySuppressClick = null
    send({ type: 'mousePressed', x, y })
  }
  const onMove = e => {
    if (!sameRelay(relayDrag) || relayDrag.pointerId !== e.pointerId) return
    const { x, y } = coords(e)
    send({ type: 'mouseMoved', x, y })
  }
  const onUp = e => {
    if (!sameRelay(relayDrag) || relayDrag.pointerId !== e.pointerId) return
    const { x, y } = coords(e)
    relaySuppressClick = { owner, session }
    relayDrag = null
    send({ type: 'mouseReleased', x, y })
  }
  const onClick = e => {
    if (!primaryPointer(e)) return
    if (sameRelay(relaySuppressClick)) { relaySuppressClick = null; return }
    const { x, y } = coords(e)
    send({ type: 'click', x, y })
  }
  let inputRef = null
  const sendText = () => {
    const value = inputRef?.value?.trim()
    if (!value) return
    send({ type: 'insertText', text: value })
    if (inputRef) inputRef.value = ''
  }
  // canvas 避免 Android WebView 接管 img 的图片手势；代次标记防止旧 Image.onload 晚到。
  const canvasRef = el => {
    if (!el || !frame?.image || typeof Image !== 'function') return
    const token = {}
    el[RELAY_FRAME_TOKEN] = token
    const ctx = el.getContext?.('2d')
    if (!ctx) return
    const img = new Image()
    img.onload = () => {
      if (el[RELAY_FRAME_TOKEN] !== token) return
      try { ctx.drawImage(img, 0, 0, el.width, el.height) } catch { /* 帧已过期 */ }
    }
    img.src = frame.image
  }
  const clearPointer = e => {
    if (sameRelay(relayDrag) && relayDrag.pointerId === e.pointerId) relayDrag = null
  }
  return h('div', { className: 'eac-relay-panel', key: `relay:${owner}:${session}` },
    h('p', { className: 'eac-muted eac-relay-url' }, frame.url || '官方登录页'),
    h('canvas', {
      ref: canvasRef, width: frame.width || 390, height: frame.height || 844,
      className: `eac-relay-frame${(frame.width || 390) > 600 ? ' is-wide' : ''}`,
      role: 'img', 'aria-label': '官方登录页画面；页面按钮与滑块使用指针操作，文字可用下方输入框发送',
      onPointerDown: onDown, onPointerMove: onMove, onPointerUp: onUp, onClick,
      onPointerCancel: clearPointer, onLostPointerCapture: clearPointer,
    }),
    h('div', { className: 'eac-relay-input' },
      h('input', {
        type: 'text', placeholder: '点击页面输入框后，在此输入文字',
        ref: el => { inputRef = el },
        className: 'eac-input eac-relay-text', 'aria-label': '输入到官方登录页的文字', autoComplete: 'off', spellCheck: false,
        onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); sendText() } },
      }),
      button('发送', sendText, false, { key: 'relay-send' }),
      button(frame.cancelLabel || '取消登录', () => {
        if (ui.providerId && owner && ui.providerId !== owner) return
        if (frame.cancelCall) ui.act(...frame.cancelCall)
      }, false, { key: 'relay-cancel' }),
    ),
    h('p', { className: 'eac-muted eac-relay-help' }, '画面来自本机无头浏览器，输入直接转发到官方页面。滑块请直接在画面上拖动。'))
}

// ── src/client/panels-core.js ──
const SETTINGS_PANELS = [
  { id: 'models', label: '模型' },
  { id: 'accounts', label: '账号与额度' },
  { id: 'advanced', label: '渠道' },
]

function renderTags(tags = []) {
  return tags.filter(Boolean).map(([label, tone, title]) => tag(label, tone, title))
}

function renderActions(actions = [], ui, scope) {
  const locked = scope ? (ui.loading || ui.isPending(scope)) : ui.disabled
  return actions.filter(Boolean).flatMap(({ label, call, panel, open, href, primary: main, danger: destructive, disabled, accessible, scope: actionScope, confirm, confirmLabel, title, quick }) => {
    // 回环 http 也要能点：控制台反代登录的地址是 http://127.0.0.1:<port>，
    // 只认 https 会让「打开登录页」落成无 call 的死按钮（2026-12-15 手机实测）。
    // 与宿主 loginUrl / 客户端 safeLoginUrl 同口径：仅回环主机放行 http。
    if (href && (/^https:\/\//.test(href) || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(href))) {
      return [h('a', { key: label, href, target: '_blank', rel: 'noopener noreferrer', className: 'eac-button' }, label)]
    }
    // 不可撤销的批量动作：第一次点击只把按钮换成确认文案，第二次才执行；4 秒不点自动恢复。
    const armed = !!confirm && ui.confirmKey === confirm
    const run = armed ? () => { ui.act('askConfirm', ''); ui.act(...call) }
      : confirm ? () => ui.act('askConfirm', confirm)
        : panel ? () => ui.setPanel(panel, open) : () => ui.act(...call)
    const makeButton = main ? primary : destructive ? danger : button
    const element = makeButton(armed ? (confirmLabel ?? `确认${label}`) : label, run, locked || disabled || (actionScope && ui.isPending(actionScope)),
      { key: label, 'aria-label': accessible, title, className: quick ? 'is-quick' : undefined })
    // 禁用原因必须**看得见**：`title` 只有鼠标悬停才出现，触屏上禁用按钮既点不动也读不到原因，
    // 等于把用户留在死路上。只在动作自身声明不可用时印出来；进行中（加载 / pending）不印——
    // 那不是「不能用」，是「正在做」。
    if (!disabled || !title) return [element]
    return [h('span', { key: label, className: 'eac-action' }, element, h('span', { className: 'eac-action-note' }, title))]
  })
}

const SETTINGS_FORMS = { account: AccountForm, key: PlanKeyForm, password: PlanPasswordForm, console: ConsoleCookieForm, cotLoopGuard: CotLoopGuardForm }
function renderForm(form, ui, key, scope) {
  if (!form) return null
  const save = (...args) => ui.invoke(...form.call, ...args)
  const formScope = scope || `channel:${ui.providerId}`
  return h(SETTINGS_FORMS[form.kind], {
    key, account: form.account, enabledLabel: form.enabledLabel, value: form.value, hint: form.hint, guide: form.guide,
    disabled: form.disabled === true || ui.loading || ui.isPending(formScope), save, onSave: save,
  })
}

/** 单选分段控件：复用参数编辑器的 .eac-tier 外观与 aria-pressed。 */
function renderOptionTiers({ options, value, name }, ui, disabled) {
  // 返回数组：Row 的 controls 按数组展开（单个元素没有 length 会被丢掉）。
  // 逐项 disabled/title 为附加能力：整行 disabled 之外，单个选项也可禁用（如媒体「允许」
  // 在下载主机缺失时禁用，但「未授权/禁止」仍可点以撤权）。既有调用方不声明 option.disabled，行为不变。
  return [h('div', { className: 'eac-tier-row', role: 'group', 'aria-label': name },
    options.map(option => h('button', {
      key: String(option.value), type: 'button', className: 'eac-tier',
      'aria-pressed': option.value === value, disabled: disabled || option.disabled === true,
      ...(option.title ? { title: option.title } : {}),
      onClick: () => { if (option.value !== value) ui.act(...option.call) },
    }, option.label)))]
}

function renderQuotaGroup(group) {
  return h('div', { className: 'eac-group', key: group.title },
    h('p', { className: 'eac-group-title' }, group.title),
    h('div', { className: 'eac-usage-list' }, ...group.items.map((item, index) => h('div', { className: 'eac-usage-detail', key: index },
      h('div', { className: 'eac-plan-window-head' },
        h('span', null, item.label),
        h('strong', null, displayNumber(item.value), item.unit ? ` ${item.unit}` : null)),
      remainingBar(item.fraction, item.label),
      item.notes?.some(Boolean) ? h('div', { className: 'eac-plan-window-meta' },
        ...item.notes.filter(Boolean).map(note => h('span', { key: note }, note))) : null))))
}

function renderConfirmation(confirmation, ui) {
  if (!confirmation) return null
  return h('div', { className: 'eac-danger-panel', role: 'alert', 'aria-label': `确认${confirmation.confirmLabel || '移除账号'}` },
    h('p', null, confirmation.label),
    h('div', { className: 'eac-danger-actions' },
      danger(confirmation.confirmLabel || '移除', () => ui.act(...confirmation.call), ui.disabled),
      button('取消', () => ui.act(...confirmation.cancel), ui.disabled)))
}

function renderLogin(login, ui) {
  if (!login) return null
  // 首帧未到或暂时断帧时也必须可取消；画面出现后只保留面板自己的取消按钮。
  if (login.relay) return login.waiting ? h('div', { className: 'eac-callout' },
    h('span', { className: 'eac-muted', role: 'status' }, '正在连接登录画面…'),
    button('取消登录', () => ui.act(...login.cancel))) : null
  return h('div', { className: 'eac-callout' },
    h('div', { className: 'eac-callout-copy' },
      h('p', { className: 'eac-callout-title' }, '账号授权'),
      login.userCode ? h('p', { className: 'eac-muted', role: 'status' }, '在刚打开的官方页面输入：', h('code', null, login.userCode)) : null,
      login.url.startsWith('http://') ? h('p', { className: 'eac-muted' }, '本机浏览器') : null,
      login.canCheck ? h('p', { className: 'eac-callout-url' }, login.url) : null),
    h('div', { className: 'eac-callout-actions' },
      h('a', { href: login.url, target: '_blank', rel: 'noopener noreferrer', className: 'eac-button is-primary' }, '打开登录页'),
      login.cancel ? button('取消授权', () => ui.act(...login.cancel)) : null,
      login.canCopy || login.canCheck ? button('复制链接', async () => {
        try {
          await globalThis.navigator.clipboard.writeText(login.url)
          ui.act('message', '登录链接已复制。')
        } catch { ui.act('message', '复制失败。') }
      }, ui.disabled) : null,
      login.canCheck ? button('检查登录', () => ui.act('pollLogin', login.accountId), ui.disabled) : null,
      login.canCheck ? button('取消', () => ui.act('forgetLogin', login.accountId), ui.disabled) : null))
}

// Display preferences are deliberately separate from account priority and quota routing.
const ACCOUNT_DISPLAY_ORDER_KEY = 'eac-unified-router-account-display-order'
const accountOrderIds = value => Array.isArray(value)
  ? [...new Set(value.filter(id => typeof id === 'string' && id.length > 0 && id.length <= 128))].slice(0, 128) : []

function restoredAccountDisplayOrder() {
  try {
    const orders = JSON.parse(globalThis.localStorage?.getItem(ACCOUNT_DISPLAY_ORDER_KEY) || '{}')
    return Object.fromEntries(PROVIDERS.flatMap(({ id }) => {
      const order = accountOrderIds(orders?.[id])
      return order.length ? [[id, order]] : []
    }))
  } catch { return {} }
}

function storeAccountDisplayOrder(orders) {
  try { globalThis.localStorage?.setItem(ACCOUNT_DISPLAY_ORDER_KEY, JSON.stringify(orders)) } catch { /* In-memory still works. */ }
}

function orderAccountRows(rows, order) {
  if (!order?.length) return rows
  const byId = new Map(rows.map(row => [row.id, row]))
  const known = order.flatMap(id => byId.has(id) ? [byId.get(id)] : [])
  const ranked = new Set(order)
  return [...known, ...rows.filter(row => !ranked.has(row.id))]
}

function AccountsPanel(view, ui) {
  const rows = orderAccountRows(view.rows, ui.accountDisplayOrder?.[ui.providerId])
  const summary = []
  // 账号数与渠道卡片、额度药丸同口径：优先报「启用 / 总数」，三者对不上时
  // 用户会以为额度算错了（总数含停用账号，可计算的额度只来自启用账号）。
  const activeCount = rows.filter(row => row.enabled !== false).length
  const accountCount = !rows.length ? '' : activeCount === rows.length ? `${rows.length} 个账号`
    : `启用 ${activeCount} / ${rows.length} 个账号`
  const counts = [accountCount, view.poolSummary || ''].filter(Boolean).join(' · ')
  if (counts) summary.push(counts)
  if (typeof view.autoCheckin === 'boolean') {
    summary.push(tag(view.autoCheckin ? '自动签到已开启' : '自动签到已关闭'))
  }
  const route = view.routeCheck
  const routeRunning = route?.running === true
  if (routeRunning) summary.push(tag(`检测 ${route.done}/${route.total}`))
  else if (route && route.problemCount) summary.push(tag(route.problemSummary || `${route.problemCount} 个账号路由异常`, 'warn'))
  const showImport = view.importForm && ui.importOpen === ui.providerId
  const showSms = view.smsForm && ui.smsOpen === ui.providerId
  const refreshScope = `refresh:${ui.providerId}`
  const quota = view.quotaRefresh
  const quotaNotice = !quota ? null : h('p', { className: 'eac-muted', role: 'status', 'aria-live': 'polite' },
    quota.running ? '正在读取账号额度，完成前显示上次读数。'
      : quota.error ? '额度刷新未完成，保留上次读数。请稍后重试。'
      : !quota.total ? '没有启用的账号可刷新。'
      : `额度刷新完成：${quota.ok}/${quota.total} 个账号已更新${quota.failed ? `，${quota.failed} 个未更新，请查看账号状态` : ''}。`)
  // 路由检测的批量入口与进度收在账号列表上方的工具条里（不挤分区标题的按钮行：
  // Loomy 的标题已经有浏览器登录 / 粘贴凭据 / 指引 / 刷新额度四个）。
  // live region 只包进度文字：把按钮一起放进去，读屏会把「检测全部」当状态播报。
  const routeBar = !route ? null : h('div', { className: 'eac-route-check' },
    h('div', { className: 'eac-route-check-copy' },
      h('span', { role: 'status', 'aria-live': 'polite' }, routeRunning ? `正在检测 ${Math.min(route.done + 1, route.total)}/${route.total}`
        : route.done ? `${route.checkedLabel || '已检测'} ${route.done}/${route.total}` : '路由检测'),
      h('span', { className: 'eac-muted' }, routeRunning ? '每个账号依次发最小探测，可能消耗积分。' : '仅手动检测会发最小探测，可能消耗积分。'),
      route.failed ? h('span', null, `${route.failed} 个未完成`) : null,
      h('div', { className: 'eac-route-check-actions' },
        routeRunning
          ? button('停止检测', () => ui.act(`${ui.providerId}RouteCheckCancel`), false, { key: 'routeStop', 'aria-label': '停止路由检测' })
          : button('检测全部', () => ui.act(`${ui.providerId}RouteCheckAll`), !route.checkable.length, { key: 'routeAll', 'aria-label': '检测全部账号的路由', title: route.checkable.length ? undefined : '没有可检测的启用账号。' }),
        !routeRunning && route.problemCount ? button(route.problemAction || `重测异常 ${route.problemCount}`, () => ui.act(`${ui.providerId}RouteCheckProblems`), false, {
          key: 'routeProblems', 'aria-label': route.problemAction || `重新检测 ${route.problemCount} 个有问题账号的路由`,
        }) : null)),
    routeRunning ? h('progress', { className: 'eac-route-check-bar', max: Math.max(1, route.total), value: route.done,
      'aria-label': '路由检测进度' }) : null)
  const canReorder = rows.length > 1 && rows.length <= 128
  const reorderHint = ui.reorder && canReorder
    ? h('p', { className: 'eac-muted', role: 'status' }, '调整显示顺序只改变这里的排列，不影响自动选号。') : null
  return Section({
    title: '账号与额度',
    summary: summary.length ? summary : null,
    actions: [
      ...renderActions(view.actions, ui, `login:${ui.providerId}`),
      // 只有可主动查询额度的渠道显示刷新入口；渠道信息（连接、目录来源等）的刷新留在页头。
      view.canRefreshQuota !== false && button(ui.isPending(refreshScope) ? '正在刷新额度…' : '刷新额度', () => ui.act('refreshQuota'), ui.loading || ui.isPending(refreshScope), {
        key: 'refreshBalances',
        'aria-label': '刷新额度',
      }),
      // 多账号才给排序入口：开启后每行直接给出置顶 / 上移 / 下移，不必逐行展开。
      canReorder && button(ui.reorder ? '完成排序' : '调整顺序', () => ui.setReorder(!ui.reorder), ui.loading, {
        key: 'reorder', 'aria-pressed': ui.reorder, 'aria-label': ui.reorder ? '完成排序' : '调整顺序',
      }),
    ],
    children: [
      view.notice ? h('p', { className: 'eac-muted' }, view.notice) : null,
      renderLogin(view.login, ui),
      view.relay ? RelayPanel({ frame: view.relay, ui, providerId: ui.providerId }) : null,
      routeBar,
      quotaNotice,
      reorderHint,
      showImport ? h('div', { className: 'eac-callout' },
        h(CredentialImportForm, {
          key: `import:${ui.providerId}`,
          hint: view.importForm.hint,
          disabled: ui.loading || ui.isPending(`login:${ui.providerId}`),
          onSave: async raw => {
            const ok = await ui.invoke(...view.importForm.call, raw)
            if (ok) ui.act('toggleImportForm', '')
            return ok
          },
          onCancel: () => ui.act('toggleImportForm', ''),
        })) : null,
      showSms ? h('div', { className: 'eac-callout' },
        h(view.smsForm.website ? WebsiteSmsLoginForm : SmsLoginForm, {
          key: `sms:${ui.providerId}`,
          website: view.smsForm.website,
          autoCheckin: view.autoCheckin,
          disabled: ui.loading || ui.isPending(`login:${ui.providerId}`),
          onSave: async input => {
            const result = await ui.invoke(...view.smsForm.call, input)
            if (result?.signedIn === true) ui.act('toggleSmsForm', '')
            return result
          },
          onCancel: () => {
            if (view.smsForm.cancel) ui.act(...view.smsForm.cancel)
            ui.act('toggleSmsForm', '')
          },
        })) : null,
      rows.length ? ListBox({ children: rows.map((row, index) => {
        const key = `${ui.providerId}:account:${row.id}`
        const accountScope = `account:${row.id}`
        const rowDisabled = ui.loading || ui.isPending(accountScope)
        const sortable = canReorder
        const moveTo = target => {
          if (target < 0 || target >= rows.length || target === index) return
          const order = rows.map(item => item.id)
          const [moved] = order.splice(index, 1)
          order.splice(target, 0, moved)
          ui.setAccountDisplayOrder(ui.providerId, order)
        }
        const move = offset => moveTo(index + offset)
        const manageable = !!(sortable || row.groups?.length || row.form || row.consent || row.actions?.length)
        // 动作分层（由渠道声明，共享层只按声明渲染）：
        //   行内快捷 = 这一刻最该点的那一步（签到 / 查询状态 / 领新手任务）；
        //   展开区   = 维护动作；危险动作独占最后一行并弱化，和排序、上移下移不再同权重混排。
        const maintenance = (row.actions ?? []).filter(action => action && !action.danger)
        const destructive = (row.actions ?? []).filter(action => action?.danger)
        const orderButton = (label, target, disabled) => button(label, () => moveTo(target), rowDisabled || disabled,
          { key: label, 'aria-label': `${label}第 ${index + 1} 个账号：${row.name}`, title: '仅调整显示顺序' })
        const reorderControls = !ui.reorder || !sortable ? []
          : [orderButton('置顶', 0, index === 0), orderButton('上移', index - 1, index === 0), orderButton('下移', index + 1, index === rows.length - 1)]
        // 同日只占 HH:mm；跨日保留上海本地日期，23 小时前的探测不会被误认成刚刷新的额度。
        const todayPrefix = row.updatedLabel ? displayTime(Date.now()).replace(/\d{2}:\d{2}$/, '') : ''
        const stamp = value => {
          const full = displayTime(value)
          return todayPrefix && full.startsWith(todayPrefix) ? full.slice(todayPrefix.length) : full
        }
        const updated = row.updatedAt ? `${row.updatedLabel || '更新于'} ${stamp(row.updatedAt)}` : undefined
        // 次要时间仍用 row-meta；读者用来判断结果的证据单独用主题前景，避免叠加两层低对比色。
        const checked = row.checkedAt ? `检测于 ${stamp(row.checkedAt)}` : undefined
        const note = (row.note || checked) && h('span', { key: 'note', className: 'eac-muted', style: { color: 'var(--eac-text)' } }, [checked, row.note].filter(Boolean).join(' · '))
        return Row({
          key, name: row.name, avatar: avatarText(row.name), tags: renderTags(row.tags),
          meta: updated && note ? [updated, note] : note || updated,
          metric: row.metric ? Metric({ ...row.metric, label: row.name }) : undefined,
          tone: row.enabled === false ? 'off' : undefined,
          switchControl: row.toggle ? Switch({ checked: row.enabled, disabled: rowDisabled,
            label: `${row.enabledLabel || '参与自动选号'} ${row.name}`, onChange: () => ui.act(...row.toggle) }) : undefined,
          controls: [...renderActions(row.quick, ui, accountScope), ...reorderControls],
          moreLabel: manageable ? '管理' : undefined, expanded: ui.more[key] === true,
          onToggle: () => ui.act('toggleMore', key),
          detail: [
            ...(row.groups ?? []).map(renderQuotaGroup),
            row.consent ? h('label', { className: 'eac-checkbox', key: 'account-consent' },
              h('input', { type: 'checkbox', checked: row.consent.checked, disabled: rowDisabled,
                onChange: e => ui.act(...row.consent.call, e.target.checked) }),
              row.consent.label) : null,
            row.form ? h('div', { key: 'form' }, renderForm({ ...row.form, enabledLabel: row.enabledLabel }, ui, `${ui.providerId}:${row.id}`, accountScope)) : null,
            maintenance.length ? h('div', { className: 'eac-row-links', key: 'actions' }, ...renderActions(maintenance, ui, accountScope)) : null,
            sortable ? h('div', { className: 'eac-row-links', key: 'account-order', role: 'group', 'aria-label': '账号显示顺序' },
              button('上移', () => move(-1), rowDisabled || index === 0,
                { 'aria-label': `上移第 ${index + 1} 个账号：${row.name}`, title: '仅调整显示顺序' }),
              button('下移', () => move(1), rowDisabled || index === rows.length - 1,
                { 'aria-label': `下移第 ${index + 1} 个账号：${row.name}`, title: '仅调整显示顺序' })) : null,
            destructive.length ? h('div', { className: 'eac-row-danger', key: 'danger' }, ...renderActions(destructive, ui, accountScope)) : null,
            row.confirmation ? h('div', { key: 'confirm' }, renderConfirmation(row.confirmation, ui)) : null,
          ],
        })
      }) }) : EmptyState({ loading: !view.ready && !view.failed, failed: view.failed,
        onRetry: () => ui.act('refreshSettings'), emptyText: view.emptyText || '还没有账号。', loadingText: '正在读取账号…' }),
    ],
  })
}

function renderModelEditor(model, ui, modelDisabled) {
  const { editor, key } = model
  const onSave = (...args) => ui.invoke(...editor.call, ...args)
  if (editor.kind === 'context-only') return h('div', { className: 'eac-params', key },
    editor.context ? ContextWindowField({ ...editor.context, disabled: modelDisabled,
      onChange: contextWindow => onSave({ contextWindow }) }) : null,
    editor.efforts?.length ? h('div', { className: 'eac-param-group' },
      h('p', { className: 'eac-group-title' }, '思考深度'),
      h('div', { className: 'eac-tier-row', role: 'group', 'aria-label': '思考深度' },
        h('button', { type: 'button', className: 'eac-tier', disabled: modelDisabled, 'aria-pressed': !editor.effort,
          title: '不指定档位，由服务端按模型默认', onClick: () => { if (editor.effort) onSave({ reasoningEffort: null }) } }, '默认'),
        ...editor.efforts.map(level => h('button', {
          key: level, type: 'button', className: 'eac-tier', disabled: modelDisabled, 'aria-pressed': editor.effort === level,
          onClick: () => { if (editor.effort !== level) onSave({ reasoningEffort: level }) },
        }, EFFORT_LABELS[level] || level)))) : null)
  const providerId = model.provider || ui.providerId
  if (editor.kind === 'tiers') return h(ModelParams, { key, model, providerId, value: editor.value, disabled: modelDisabled, onSave,
    ...(Array.isArray(editor.allowedFields) ? { allowedFields: editor.allowedFields } : {}) })
  return h(PlanModelParams, { key, model, providerId, disabled: modelDisabled, value: model.params, onSave })
}

function ModelRow(model, ui, modelDisabled) {
  const name = modelDisplayName(model)
  const custom = paramSummary(model.editor?.value ?? model.params)
  const editing = ui.editParams === model.key
  const editorId = 'eac-params-' + encodeURIComponent(model.key)
  return h('article', { className: 'eac-model', key: model.key, 'data-disabled': model.enabled === false ? 'true' : undefined },
    h('div', { className: 'eac-model-head' },
      model.toggle ? Switch({ checked: model.enabled, disabled: modelDisabled, label: `${model.dead ? '恢复' : '启用'}模型 ${name}`,
        onChange: () => ui.act(...model.toggle) }) : null,
      h('div', { className: 'eac-model-copy' },
        h('div', { className: 'eac-model-name', title: name }, name),
        h('div', { className: 'eac-model-id', title: model.id }, model.id)),
      model.defaults ? h('p', { className: 'eac-model-defaults', title: model.defaults }, model.defaults) : null,
      h('div', { className: 'eac-model-aside' },
         h('span', { className: 'eac-model-tags' }, ...renderTags(model.tags), custom ? tag(`自定义 ${custom}`, 'info') : null),
        model.editor ? button(editing ? '收起' : '参数', () => ui.act('toggleParams', model.key), modelDisabled,
          { className: 'is-quiet', 'aria-label': `${name} 的参数`, 'aria-expanded': editing, 'aria-controls': editorId }) : null)),
    editing ? h('div', { id: editorId }, renderModelEditor(model, ui, modelDisabled)) : null)
}

function catalogSourceTag(source) {
  if (source === 'remote') return tag('远端目录', 'success')
  if (source === 'fallback') return tag('内置目录', 'warn')
  if (source === 'cached') return tag('上次目录', 'warn')
  if (source === 'unknown') return tag('来源未知')
  return null
}

function emptyModelList(group, ui) {
  const missing = !group?.rows.length
  return EmptyState({
    loading: missing && ui.loading, failed: missing && ui.failed,
    onRetry: () => ui.act(...(group?.retry ?? ['refreshSettings'])),
    emptyText: ui.query.trim() ? '没有匹配的模型。' : group?.emptyText ?? '暂无模型。', loadingText: '正在读取模型…',
  })
}

function ModelsPanel({ groups }, ui) {
  const all = groups.flatMap(group => group.rows)
  const found = filterModels(all, ui.query)
  if (ui.enabledFirst !== false) found.sort((a, b) => Number(b.enabled === true) - Number(a.enabled === true))
  const grouped = groups.length > 1
  const pageCount = grouped ? 1 : Math.max(1, Math.ceil(found.length / MODEL_PAGE_SIZE))
  const page = Math.min(ui.page, pageCount - 1)
  const shown = grouped ? found : found.slice(page * MODEL_PAGE_SIZE, (page + 1) * MODEL_PAGE_SIZE)
  const activeCount = all.filter(model => model.enabled).length
  const primaryGroup = groups[0]
  const modelScope = `models:${ui.providerId}`
  const modelDisabled = ui.loading || ui.isPending(modelScope)
  // 分组渠道搜不到时只在最上面说一次「没有匹配的模型。」，不在每个分组里重复一遍。
  const groupedNoMatch = grouped && ui.query.trim() !== '' && !found.length
  return Section({
    title: '模型目录',
    summary: [
      all.some(model => model.toggle) ? `${activeCount} / ${all.length} 已启用` : `${all.length} 个模型`,
      !grouped ? catalogSourceTag(primaryGroup?.source) : null,
    ],
    actions: grouped ? null : renderActions(primaryGroup?.actions, ui, modelScope),
    children: [
      h('div', { className: 'eac-model-tools' },
        h('input', { className: 'eac-input eac-model-search', type: 'search', value: ui.query, 'aria-label': '搜索全部模型',
          placeholder: '搜索模型名称或 ID', onChange: event => { ui.setQuery(event.target.value); ui.setPage(0) } }),
        all.some(model => model.toggle) ? h('label', { className: 'eac-checkbox' },
          h('input', { type: 'checkbox', checked: ui.enabledFirst !== false,
            onChange: event => { ui.setEnabledFirst(event.target.checked); ui.setPage(0) } }),
          '启用的模型放在前面') : null),
      ...groups.map(group => {
        const rows = shown.filter(model => group.rows.includes(model))
        const exclusions = modelRecommendationExclusions(group.rows, group.id)
        const byId = new Map(group.rows.map(model => [model.id, model]))
        const groupScope = `models:${group.id}`
        const groupDisabled = ui.loading || ui.isPending(groupScope) || ui.isPending(modelScope)
        return h('div', { className: 'eac-group', key: group.id, 'data-model-provider': grouped ? group.id : undefined },
          grouped ? h('div', { className: 'eac-group-head' },
            h('p', { className: 'eac-group-title' }, `${group.title} · ${group.rows.length}`, catalogSourceTag(group.source)),
            h('div', { className: 'eac-group-actions' }, ...renderActions(group.actions, ui, groupScope))) : null,
          group.hint ? h('div', null, ...renderActions([group.hint], ui, groupScope)) : null,
          group.notice ? h('p', { className: 'eac-muted', role: 'status' }, group.notice) : null,
          rows.length ? h('div', { className: 'eac-model-list' }, ...rows.map(model => {
            const reason = exclusions.get(model.id)
            const alternative = byId.get(reason?.alternative)
            const tag = reason?.kind === 'older' ? ['旧版', 'warn',
              alternative ? `同目录已有 ${modelDisplayName(alternative)}。` : (model.staleReason || '已由新一代模型替代。')]
              : reason?.kind === 'value' ? ['性价比偏低', 'warn',
                `${modelDisplayName(alternative)} 的渠道倍率更低，可用于同类任务。`] : null
            return ModelRow({ ...model, tags: [...(model.tags ?? []), tag] }, ui, groupDisabled)
          }))
             : grouped && !groupedNoMatch ? emptyModelList(group, ui) : null)
      }),
      !grouped && !found.length ? emptyModelList(primaryGroup, ui) : null,
      groupedNoMatch ? emptyModelList(primaryGroup, ui) : null,
      pageCount > 1 ? h('div', { className: 'eac-pagination', role: 'group', 'aria-label': '模型分页' },
        button('上一页', () => ui.setPage(page - 1), page === 0),
        h('span', null, `${page + 1} / ${pageCount}`), button('下一页', () => ui.setPage(page + 1), page + 1 >= pageCount)) : null,
    ],
  })
}

const CHANNEL_AUTOMATION_MODES = [
  { value: null, label: '跟随全局' },
  { value: true, label: '单独开启' },
  { value: false, label: '单独关闭' },
]

function channelAutomationRow(provider, config, { id, name, field, actions }) {
  const override = config?.providers?.[provider.id]?.[field]
  const value = config ? override ?? null : undefined
  return {
    id, name, value, actions, scope: 'automation', disabled: !config,
    meta: !config ? '正在读取设置…' : value === null ? `当前按全局${config[field] ? '开启' : '关闭'}` : undefined,
    options: CHANNEL_AUTOMATION_MODES.map(option => ({
      ...option, call: ['setAutomationConfig', { provider: provider.id, [field]: option.value }],
    })),
  }
}

// 付费媒体（语音 / 视频）的渠道许可是三档，不是「跟随全局」：
// 缺省**未授权** —— 保存 Key、启用聊天提供方、加载目录都不会自动授权；
// 「允许」仍受全局硬闸控制（全局关闭时渠道允许也不新建任务）；
// 「禁止」显式拒绝。关闭只阻止新建，已提交任务的查询与下载继续可用。
const MEDIA_AUTOMATION_MODES = [
  { value: null, label: '未授权' },
  { value: true, label: '允许' },
  { value: false, label: '禁止' },
]

function mediaAutomationRow(provider, config, { id, name, field }, media) {
  const override = config?.providers?.[provider.id]?.[field]
  const value = config ? (typeof override === 'boolean' ? override : null) : undefined
  const globalOn = config?.[field] === true
  // 视频下载可信主机缺失时，创建会被白名单直接拒绝：「允许」是一个按了也不生效的死开关，
  // 只禁用「允许」这一档；「未授权/禁止」保持可点，既有 true 许可仍能撤权（Astra P2）。
  // 整行不禁用，meta + warn 标写出可见原因与配置指引（设计 §1.3：禁用必须写出原因）。
  const hostsMissing = field === 'videoGeneration' && media?.downloadHostsMissing === true
  const meta = !config ? '正在读取设置…'
    : hostsMissing ? '下载主机未配置，暂无法生成视频；可改为「禁止/未授权」撤权。设置环境变量 UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS 为受信任的结果主机（逗号分隔）并重启后方可允许。'
      : value === true ? (globalOn ? '已允许；全局硬闸开启，可新建任务' : '已允许，但全局硬闸未开启，暂不生效')
        : value === false ? '已禁止新建任务；已提交任务的查询与下载不受影响'
          : '未授权：默认不新建任务；「允许」仍受全局硬闸控制'
  return {
    id, name, value, scope: 'automation', disabled: !config, meta,
    ...(hostsMissing ? { tags: [['下载主机未配置', 'warn']] } : {}),
    options: MEDIA_AUTOMATION_MODES.map(option => ({
      ...option,
      // 只禁「允许」（value===true）；其余档可点，保证撤权路径畅通。
      ...(hostsMissing && option.value === true ? { disabled: true, title: '下载主机未配置，允许后仍会被拒绝创建' } : {}),
      call: ['setAutomationConfig', { provider: provider.id, [field]: option.value }],
    })),
  }
}

function automationRowsFor(provider, state) {
  const id = provider.id
  // `autoCheckin` 是显式覆盖位：签到（automation 任务）与「一键领取每日额度」
  // （`credits.claimAll`，由 `dailyReward` 控制）是不同端点，不能共用一个标志。
  // 例：Raccoon 有签到（靠只读 `setting_info` 触发），但没有 claimAll 入口。
  // 宿主签到快照里有没有这个渠道，是「调度器真的管它」的一手证据：共用模式下账号池签到仍由
  // 原插件执行、本插件的调度器没有适配器，这时再渲染开关就是一个永远不生效的死开关。
  // 宿主完全不给签到快照（旧宿主 / 离线）才退回静态能力表。
  const staticCheckin = provider.caps?.autoCheckin === true
    || (provider.caps?.autoCheckin !== false && (provider.pack
      ? provider.caps?.dailyReward !== false
      : provider.caps?.dailyReward === true))
  const supportsCheckin = state.checkin ? state.checkin.providers?.[id] !== undefined : staticCheckin
  const capabilities = state.automation?.tasks?.[id]?.capabilities
  const supportsRewards = capabilities?.claimRewards ?? (provider.caps?.onboarding === true && provider.caps?.completeTasks !== true || provider.caps?.claimRewards === true)
  const supportsTasks = capabilities?.completeTasks ?? (provider.caps?.completeTasks === true)
  const config = state.automation?.config
  // 账号列表的位置由渠道自己说（`managed.js` / `workbuddy.js` 各提供 `accountsOf`）。
  const accounts = provider.pack ? state.accounts : (provider.accountsOf?.(state) ?? [])
  const eligible = accounts.some(account => account.enabled !== false && (provider.pack || account.signedIn))
  const query = mode => ({ label: '查询状态', call: ['queryAutomationTask', id, mode], disabled: !eligible, title: eligible ? undefined : '没有已启用的可用账号。', scope: taskScope(id, mode) })
  const scope = 'automation'
  const rows = []
  // 默认输出上限（分渠道）：只在上游没给输出规格时生效（目录 max_output 缺失/为 null
  // 的模型，如云知声 u2-med）。上游有真实规格就用上游值，这里只补缺。
  // 只有自带模型设置文件的三类渠道会消费这个值（API Key、自管、WorkBuddy）；
  // 账号池与商汤套餐渠道走各自兜底表、不读它，故不给它们渲染这一行 ——
  // 否则会出现「能保存但不生效」。
  // 只有带独立模型设置文件的渠道才消费这个值（声明在各自 `caps`）。
  const supportsDefaultMaxOutput = provider.caps?.defaultMaxOutput === true
  const configuredOutput = state.automation?.config?.providers?.[id]?.defaultMaxOutput
  const outputChosen = Number.isSafeInteger(configuredOutput) && configuredOutput > 0
  if (supportsDefaultMaxOutput) rows.push({ id: 'default-max-output', name: '默认输出上限', scope,
    meta: outputChosen ? `上游未给输出规格时用 ${formatTokens(configuredOutput)}` : '上游未给输出规格时按上下文推导',
    value: outputChosen ? configuredOutput : 0,
    options: [
      { value: 0, label: '默认' },
      { value: 64_000, label: '64K' },
      { value: 128_000, label: '128K' },
      { value: 256_000, label: '256K' },
    ].map(option => ({ ...option, call: ['setAutomationConfig', { provider: id, defaultMaxOutput: option.value || null }] })) })
  const add = (id, name, field, actions) => rows.push(channelAutomationRow(provider, config, { id, name, field, actions }))
  const run = (mode, label) => ({ label, call: ['runAutomationTask', id, mode], disabled: !eligible, title: eligible ? undefined : '没有已启用的可用账号。', scope: taskScope(id, mode) })
  if (channelSpec(id)?.capabilities?.models !== false) add('cot-loop-guard', '思考循环保护', 'cotLoopGuard')
  // 自动避开有问题路由：只有声明 `routeCheck` 的渠道（当前是 Loomy）有这行，
  // 否则会出现「能关但选号根本不看路由」的空开关。
  if (provider.caps?.routeCheck === true) add('avoid-restricted-routes', '自动避开有问题路由', 'avoidRestrictedRoutes')
  if (supportsCheckin) add('auto-checkin', '自动每日签到', 'autoCheckin', [query('checkin')])
  if (supportsRewards) add('auto-claim-rewards', `自动领取${provider.caps?.rewardName ?? '奖励'}`, 'autoClaimRewards', [run('claimRewards', '立即领取'), query('claimRewards')])
  if (supportsTasks) add('auto-complete-tasks', '自动完成任务', 'autoCompleteTasks', [run('completeTasks', '立即执行'), query('completeTasks')])
  // 媒体许可行（能力驱动）：只有声明 caps.media 对应模态的渠道才显示。
  // 账号绑定媒体渠道（`caps.mediaMountedGate`）还要求宿主的有效名单确认该模态的 provider
  // **已挂载**（`automation.mediaProviders`，共用模式下 pack 渠道恒空）：静态能力位只说明
  // 「已实现」，共用模式或注销后开关按了也不生效，不能留这样的死开关。名单缺席按未挂载。
  // 媒体诊断（下载主机是否缺失）来自宿主快照，按渠道 id 读，不按渠道名分支。
  const mediaDiag = state.apikeys?.[id]?.media
  const mediaRowShown = modality => provider.caps?.media?.[modality] === true
    && (provider.caps?.mediaMountedGate !== true || mediaProviderMounted(state, id, modality))
  if (mediaRowShown('audio')) rows.push(mediaAutomationRow(provider, config, { id: 'audio-tools', name: '语音能力', field: 'audioTools' }, mediaDiag))
  if (mediaRowShown('video')) rows.push(mediaAutomationRow(provider, config, { id: 'video-generation', name: '视频生成', field: 'videoGeneration' }, mediaDiag))
  return rows
}

function renderSettingRows(list, ui, keyPrefix, defaultScope) {
  return ListBox({
    children: list.map(row => {
      const key = `${keyPrefix}:${row.id}`
      const scope = row.scope || defaultScope
      const rowDisabled = ui.loading || ui.isPending(scope) || row.disabled === true
      const expandable = !!(row.form || row.groups?.length)
      const warningId = row.warning ? `eac-switch-warning-${encodeURIComponent(key)}` : undefined
      return Row({
        key, name: row.name, meta: row.warning ? h('span', { id: warningId, className: 'eac-provider-risk' }, row.warning)
          : row.meta?.kind === 'cooldown' ? h(Cooldown, { key: row.meta.limit.until, limit: row.meta.limit }) : row.meta, tags: renderTags(row.tags),
        metric: row.metric ? Metric({ ...row.metric, label: row.name }) : undefined,
        switchControl: row.toggle ? Switch({ checked: row.enabled ?? false, disabled: rowDisabled || row.enabled === undefined,
          label: row.toggleLabel || row.name, describedBy: warningId, onChange: () => ui.act(...row.toggle) }) : undefined,
        controls: [
          ...(row.options ? renderOptionTiers(row, ui, rowDisabled || row.disabled === true) : []),
          ...(row.href ? [h('a', { className: 'eac-button', href: row.href, target: '_blank', rel: 'noopener noreferrer' }, '打开控制台')] : []),
          ...renderActions(row.actions, ui, scope),
        ],
        moreLabel: expandable ? (row.moreLabel || '配置') : undefined, expanded: ui.more[key] === true,
        onToggle: () => ui.act('toggleMore', key),
        detail: expandable ? [
          ...(row.groups ?? []).map(renderQuotaGroup),
          row.form ? h('div', { key: 'form' }, renderForm(row.disabled === true ? { ...row.form, disabled: true } : row.form, ui, key, scope)) : null,
        ] : undefined,
      })
    }),
  })
}

function ChannelPanel(rows, ui, provider, state) {
  const autoRows = provider ? automationRowsFor(provider, state) : []
  if (AGENT_KINDS.includes(channelSpec(provider?.id)?.kind)) {
    rows = rows.map(row => row.providerSwitch ? { ...row, warning: AGENT_ACCOUNT_WARNING } : row)
  }
  const renderRows = list => renderSettingRows(list, ui, `${ui.providerId}:channel`, `channel:${ui.providerId}`)
  // 控制台反代 / 转接页用同站 iframe 内嵌：不能同标签导航，否则会销毁设置页 JS、
  // 中止维持登录的长请求；_blank 在 WebView 又可能被静默丢弃。
  const consoleFrameUrl = (provider?.caps?.consoleProxyLogin === true || provider?.caps?.consoleRelayLogin === true)
    && state.pending?.[`console-login:${provider.id}`] === true
    ? state.apikeys?.[provider.id]?.consoleLoginUrl : ''
  const consoleFrame = typeof consoleFrameUrl === 'string' && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(consoleFrameUrl)
    ? h('iframe', { key: 'console-login', src: consoleFrameUrl, title: '官方登录页（本机登录会话）',
      className: 'eac-console-frame' })
    : null
  return Section({
    title: '渠道设置',
    children: [
      consoleFrame,
      rows.length ? h('div', { className: 'eac-group', key: 'channel' },
        autoRows.length ? h('p', { className: 'eac-group-title' }, '渠道连接与配置') : null,
        renderRows(rows)) : null,
      autoRows.length ? h('div', { className: 'eac-group', key: 'automation' },
        h('p', { className: 'eac-group-title' }, '自动化与策略'),
        renderRows(autoRows)) : null,
    ].filter(Boolean),
  })
}

function renderSettingsPanel(panel, provider, state, ui) {
  if (panel === 'accounts') return AccountsPanel(provider.accounts(state), ui)
  if (panel === 'models') return ModelsPanel(provider.models(state), ui)
  return ChannelPanel(provider.channel(state), ui, provider, state)
}

// ── src/client/global-settings.js ──
const GLOBAL_AUTOMATION_OPTIONS = [
  ['autoCheckin', '自动每日签到'],
  ['autoClaimRewards', '自动领取奖励'],
  ['autoCompleteTasks', '自动完成任务'],
  ['avoidRestrictedRoutes', '自动避开有问题路由'],
  ['cotLoopGuard', '思考循环保护'],
]

const COT_RESUME_TIERS = [
  { value: 0, label: '不续跑' },
  { value: 1, label: '1 次' },
  { value: 2, label: '2 次' },
  { value: 3, label: '3 次' },
  { value: 5, label: '5 次' },
]

function buildGlobalSettingGroups(state) {
  const { config, quotaProviders } = state.automation ?? {}
  if (!config) return { tools: [], defaults: [], guardRows: [], routing: [], data: [] }
  const save = patch => ['setAutomationConfig', patch, { globalNotice: true }]
  // 媒体与扩展硬闸按能力显隐：没有任何 provider 声明对应能力时不渲染死开关。
  const hasAudioMedia = PROVIDERS.some(p => p.caps?.media?.audio === true)
  const hasVideoMedia = PROVIDERS.some(p => p.caps?.media?.video === true)
  const hasWebSearch = (state.automation?.webProviders ?? []).some(entry => entry.capability === 'search')
  const hasWebFetch = (state.automation?.webProviders ?? []).some(entry => entry.capability === 'fetch')
  const hasDecision = (state.automation?.decisionProviders ?? []).length > 0
  const tools = [
    ...(hasWebSearch ? [{
      id: 'web-search', name: '网页搜索',
      meta: '全局默认开关；可在下方按渠道单独覆盖。',
      enabled: config.webSearch, toggle: save({ webSearch: !config.webSearch }),
    }] : []),
    ...(hasWebFetch ? [{
      id: 'web-fetch', name: '网页获取',
      meta: '全局默认开关；可在下方按渠道单独覆盖。',
      enabled: config.webFetch, toggle: save({ webFetch: !config.webFetch }),
    }] : []),
    ...(hasDecision ? [{
      id: 'decision', name: '结构化决策',
      meta: '统一 decision 工具；全局默认，可在下方按渠道覆盖。',
      enabled: config.decision, toggle: save({ decision: !config.decision }),
    }] : []),
    {
      // 全局图像开关：所有会生图的渠道共用一个 `image_generate` 工具，
      // 单渠道的「渠道模型开关」仍各自保留（需两者同时成立）。
      id: 'image-generation', name: '图像生成',
      meta: '统一一个生图工具，按已启用渠道的模型清单出图。',
      enabled: config.imageGeneration, toggle: save({ imageGeneration: !config.imageGeneration }),
    },
    // 语音 / 视频是付费模态：全局硬闸 + 渠道显式许可双闸，渠道开启不能绕过全局关闭。
    ...(hasAudioMedia ? [{
      id: 'audio-tools', name: '语音能力',
      meta: '语音合成 / 转写工具；开启后仍需在对应渠道单独授权。',
      enabled: config.audioTools, toggle: save({ audioTools: !config.audioTools }),
    }] : []),
    ...(hasVideoMedia ? [{
      id: 'video-generation', name: '视频生成',
      meta: '异步任务，可能消耗较多额度；停止等待不等于取消上游计费。',
      enabled: config.videoGeneration, toggle: save({ videoGeneration: !config.videoGeneration }),
    }] : []),
  ]
  const defaults = GLOBAL_AUTOMATION_OPTIONS
    .filter(([field]) => field !== 'avoidRestrictedRoutes' || PROVIDERS.some(p => p.caps?.routeCheck))
    .map(([field, name]) => ({
      id: field, name, enabled: config[field], toggle: save({ [field]: !config[field] }),
    }))
  const guardOpts = normalizeCotLoopGuardOptions(config.cotLoopGuardOptions)
  const resumeTiers = COT_RESUME_TIERS.some(option => option.value === guardOpts.maxResumes)
    ? COT_RESUME_TIERS
    : [...COT_RESUME_TIERS, { value: guardOpts.maxResumes, label: `${guardOpts.maxResumes} 次` }]
  const guardRows = [
    {
      id: 'cot-loop-guard-resumes',
      name: '自动续跑上限',
      meta: guardOpts.maxResumes === 0 ? '仅切断重复思考，不自动续跑' : `切断后最多自动续跑 ${guardOpts.maxResumes} 次`,
      value: guardOpts.maxResumes,
      options: resumeTiers.map(option => ({
        ...option,
        call: save({ cotLoopGuardOptions: { maxResumes: option.value } }),
      })),
    },
    {
      id: 'cot-loop-guard-events',
      name: '监控事件广播',
      meta: '对外广播元数据事件供监控插件订阅。',
      enabled: guardOpts.emitEvents === true,
      toggle: save({ cotLoopGuardOptions: { emitEvents: !guardOpts.emitEvents } }),
    },
    {
      id: 'cot-loop-guard-watch',
      name: '检测阈值',
      meta: `窗口 ${displayNumber(guardOpts.windowChars)} · 暂存 ${displayNumber(guardOpts.holdRepeatChars)} · 切断 ${displayNumber(guardOpts.cutRepeatChars)} · 占比 ${Math.round(guardOpts.poolShare * 100)}%`,
      moreLabel: '配置',
      form: { kind: 'cotLoopGuard', value: guardOpts, call: ['setAutomationConfig'] },
    },
  ]
  const routing = [
    ...(quotaProviders?.length ? [{
      id: 'routing-mode', name: '智能选号模式', value: config.routingMode,
      meta: { manual: '按账号列表顺序', free: '先用每日与赠送额度',
        expiring: '每日 → 赠送 → 7 天内到期', sticky: '优先沿用最近服务此模型的账号' }[config.routingMode],
      options: [
        { value: 'manual', label: '手动' }, { value: 'free', label: '免费优先' },
        { value: 'expiring', label: '临期优先' }, { value: 'sticky', label: '缓存优先' },
      ].map(option => ({ ...option, call: save({ routingMode: option.value }) })),
    }] : []),
    {
      id: 'low-balance-rotation', name: '低余额自动换号',
      meta: `发送前优先避开不足 ${LOW_BALANCE_THRESHOLD} 积分或当前模型额度已用尽的账号。没有可用备号时仍用原号。`,
      enabled: config.lowBalanceRotation, toggle: save({ lowBalanceRotation: !config.lowBalanceRotation }),
    },
  ]
  const data = [{
    id: 'quota-ingest', name: '向 subusage 推送额度',
    meta: '仅推送渠道可用额度摘要，不含账号名和账单明细。关闭后撤回摘要。',
    enabled: config.quotaIngest, toggle: save({ quotaIngest: !config.quotaIngest }),
  }]
  return { tools, defaults, guardRows, routing, data }
}

function GlobalSettingsPanel(state, ui, notice) {
  const config = state.automation?.config
  const scope = 'automation'
  const groups = buildGlobalSettingGroups(state)
  const rows = [...groups.data, ...groups.tools, ...groups.routing]
  // 全局区依赖全局快照，不受当前渠道的加载状态影响。
  const globalUi = { ...ui, loading: false }
  const settingsList = list => renderSettingRows(list, globalUi, 'global', scope)
  return h('details', { className: 'eac-global-settings', 'data-section': 'global-settings' },
    h('summary', { className: 'eac-global-summary' }, '全局设置'),
    h('div', { className: 'eac-global-body', 'aria-busy': ui.isPending(scope) },
      notice,
      config?.readError && h('p', { className: 'eac-summary', role: 'alert' }, '自动化配置读取失败，自动签到、领奖和任务已暂停，低余额自动换号已关闭。恢复配置后重试保存。'),
      config ? settingsList(rows) : h('div', { className: 'eac-empty' },
        h('span', { role: 'status' }, state.automationFailed ? '全局设置读取失败。' : '正在读取全局设置…'),
        state.automationFailed ? button('重新读取', () => ui.act('readHostSnapshots'), false, { 'aria-label': '重新读取全局设置' }) : null),
      config ? h('section', { className: 'eac-group', 'aria-labelledby': 'eac-automation-defaults' },
        h('h3', { id: 'eac-automation-defaults', className: 'eac-group-title' }, '自动化默认值'),
        h('p', { className: 'eac-summary' }, '适用于支持该功能且未单独设置的渠道。'),
        settingsList(groups.defaults)) : null,
      groups.guardRows.length ? h('section', { className: 'eac-group', 'aria-labelledby': 'eac-cot-loop-guard-settings' },
        h('h3', { id: 'eac-cot-loop-guard-settings', className: 'eac-group-title' }, '思考循环保护'),
        settingsList(groups.guardRows)) : null))
}

// ── src/client/extensions.js ──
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

function ExtensionsSettings({ state, ui, tab, setTab, onBack }) {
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

// ── src/client/providers/pack.js ──
// Channel-pack settings use the same view contract as managed accounts.
// Optional actions, forms, quota details and model groups are plain data.
// 媒体能力（caps.media）随 ...provider 原样透传，但 P1 不声明任何 pack 媒体位：
// 静态声明无法证明共用后端已挂载媒体 provider。P2 开放时必须在**原始 provider**
// 声明中加 media，并由 automation.status 的按模态有效名单驱动开关显隐。
function packSettings(provider) {
  const { id, caps = {}, family } = provider
  const sides = family ?? [{ id }]
  // 只保留账号与签到的渠道：没有模型分区、提供方开关和推理限流操作。
  const hasModels = channelSpec(id)?.capabilities.models !== false
  const rewardLabel = `领${caps.rewardName ?? '新手任务'}`
  // 统一免费与订阅模型（仅小浣熊家族卡）：自动化状态声明本卡可用该开关，
  // 且用户已打开。开着时模型分区只显示一个「统一模型」组（合并目录由后端
  // 免费面适配器提供），订阅模型面整组隐藏。
  const catalogSwitch = channelSpec(id)?.capabilities.catalogSwitch
  const unifiedModelsAvailable = state => caps.unifiedModels === true
    && (!Array.isArray(state.automation?.unifiedModelProviders) || state.automation.unifiedModelProviders.includes(id))
  const unifiedModelsOn = state => unifiedModelsAvailable(state) && unifiedModelsMode(state.automation, id) === true
  return {
    ...provider,
    ...(hasModels ? {} : { panelIds: ['accounts', 'advanced'] }),
    // 卡片标题：统一模型模式下**不带套餐类型后缀**（「Raccoon 体验版」→「Raccoon」）。
    // 合并后是一个模型面，标题里还留着「体验版」会让人以为只服务免费账号。
    titleFor: state => unifiedModelsOn(state) && caps.unifiedTitle
      ? caps.unifiedTitle : provider.title,
    statusFrom(state) {
      if (!hasModels) {
        const current = state.statuses[id]
        if (!current) return null
        const { accounts, totalAccounts } = current
        return { accounts, totalAccounts, label: accounts > 0 ? '仅账号签到' : totalAccounts > 0 ? '账号已停用' : '待添加账号',
          cardMeta: `${totalAccounts ?? accounts ?? '—'} 账号 · 签到`, tone: accounts > 0 ? 'success' : 'warn' }
      }
      const parts = sides.map(side => state.statuses[side.id]).filter(Boolean)
      if (parts.length === 0) return null
      return {
        closed: parts.every(side => side.closed),
        accounts: state.statuses[id]?.accounts ?? null,
        totalAccounts: state.statuses[id]?.totalAccounts ?? null,
        models: parts.some(side => side.models !== null)
          ? parts.reduce((sum, side) => sum + (side.models ?? 0), 0) : null,
      }
    },
    accounts(state) {
      const balances = new Map(state.balances.map(balance => [balance.accountId, balance]))
      const routingMode = state.automation?.config?.routingMode ?? 'manual'
      const login = state.login
      const hasEnabledAccounts = state.accounts.some(account => account.enabled !== false)
      const hasClaimableAccounts = state.accounts.some(account => account.enabled !== false
        && !checkinEntry(state, id, account.id)?.locked)
      const relayFrame = caps.relayLogin && login?.relay ? relayFrameFor(state, id) : null
      const frame = relayFrame?.session === login?.session ? relayFrame : null
      const pool = summarizePoolCredits(
        state.accounts.filter(account => account.enabled !== false).map(account => {
          const bal = balances.get(account.id)
          return { amount: bal?.total ?? null, unit: '积分', packages: bal?.packages ?? [] }
        }),
        id,
      )
      return {
        ready: !state.loading || state.accounts.length > 0,
        failed: state.loadFailed,
        relay: frame,
        ...(caps.unavailableNotice ? { notice: caps.unavailableNotice } : {}),
        poolSummary: pool.known ? `总计 ${pool.summary}` : '',
        autoCheckin: checkinEnabled(state, id),
        actions: [
          caps.dailyReward !== false && { label: '全部领取', call: ['claim'],
            disabled: !hasClaimableAccounts,
            title: !hasEnabledAccounts ? '没有启用的账号。' : hasClaimableAccounts ? undefined : '今日动作均已处理，请查看账号状态。',
            scope: `channel:${state.provider}` },
          !login?.relay && { label: '添加账号', call: ['startLogin'], primary: true },
        ],
        login: login?.relay ? { relay: true, waiting: !frame, cancel: ['relayCancel', login.session] }
          : login && { url: login.url, canCheck: true, accountId: login.accountId },
        rows: state.accounts.map(account => {
          const { id: accountId, nickname, enabled, plan, planLabel, reloginRequired } = account
          const limited = Object.values(account.modelRateLimits).filter(expires => expires > Date.now()).length
          const balance = balances.get(accountId)
          const onboarding = caps.onboarding ? taskEntry(state, id, 'claimRewards', accountId) : null
          // 不参与签到调度的渠道（`autoCheckin: false`，如 Raccoon：每日积分改在官方
          // App 领取）不读签到账本：账本里可能还有历史记录，读出来会挂过期标签和一
          // 个点了报错的「查询状态」。
          const checkin = caps.autoCheckin === false ? null : checkinEntry(state, id, accountId)
          const taskAction = taskActionState(onboarding)
          const checkinAction = checkinActionState(checkin)
          const shownPackages = displayCreditPackages(balance?.packages)
          const groups = [
            ...(shownPackages.length ? [{ title: '额度包', items: shownPackages.map(pkg => ({
              label: pkg.name || '额度包', value: pkg.unlimited ? '无限' : pkg.remaining, unit: pkg.unit || undefined,
              // 已失效或已用完的包不再显示到期时间。
              notes: [!pkg.active && '已失效', pkg.exhausted && '已用完',
                pkg.active && !pkg.exhausted && pkg.expiresAt > 0 && `到期 ${displayTime(pkg.expiresAt)}`],
            })) }] : []),
          ]
          return {
            id: accountId, name: nickname, enabled,
            toggle: ['save', accountId, nickname, !enabled],
            tags: [
              // 订阅类型文案（如 Qoder 的套餐名）优先展示；
              // Raccoon 家族没有 planLabel，继续走 plan 枚举映射。
              planLabel && [planLabel, 'info'],
              // 统一模型开关打开后不再区分体验/订阅：合并的意义就是「一个模型面」，
              // 再挂套餐标签会让人以为还要按套餐挑账号。关闭时照旧按套餐标注。
              !planLabel && caps.accountPlan && !unifiedModelsOn(state)
                && (plan === 'pro' ? ['订阅', 'info'] : plan === 'free' ? ['体验版', 'success'] : ['套餐未知', 'warn']),
              !enabled && ['已停用'],
              // 旧客户端身份签发的凭据：续期可能被上游拒绝，只有重新授权能修。
              // 与「凭据过期」分开标——过期可静默续期，这个不能。
              reloginRequired && ['需重新授权', 'warn'],
              account.expiresAt > 0 && account.expiresAt <= Date.now() && ['凭据过期', 'warn'],
              account.accountRateLimitResetAtMs > Date.now() ? ['账号限流', 'warn'] : limited > 0 && [`受限 ${limited}`, 'warn'],
              balance?.stale && [balance.total === null ? '读取失败' : '上次余额', 'warn'],
              checkin?.tag,
              onboarding?.tag,
            ],
            // 没有读数（失败）就是「—」+「读取失败」；「额度待更新」只给还没有读数的账号。
            metric: { value: balance?.total ?? (balance?.stale ? '—' : '额度待更新'), unit: balance?.total != null ? '积分' : undefined },
            updatedAt: balance?.updatedAt,
            groups,
            form: { kind: 'account', account, call: ['save'] },
            // 行内快捷：登录奖励（一次性，领完即消失）与签到失败 / 待确认时的只读核实入口。
            // 不参与签到的渠道（`autoCheckin: false`）不渲染签到相关入口。
            quick: [
              // 宿主明确声明不支持时（共用模式）不渲染：这条走 `automation.run`，点下去只会报「不支持」。
              caps.onboarding && state.automation?.tasks?.[id]?.capabilities?.claimRewards !== false && !taskAction.hidden
                && { label: rewardLabel, accessible: `为 ${nickname} ${rewardLabel}`, call: ['onboarding', accountId], quick: true,
                  scope: taskScope(id, 'claimRewards'),
                  disabled: !enabled || taskAction.disabled, title: taskAction.reason },
              checkin && !checkinAction.hidden && !checkin.rejected && { label: '查询状态', accessible: `查询 ${nickname} 的签到状态`, quick: true,
                call: ['queryAutomationTask', id, 'checkin', accountId], scope: taskScope(id, 'checkin') },
            ],
            actions: [
              ...(hasModels ? [
              // 非「手动」选号模式下池内顺序会被额度重排覆盖：按钮必须禁用并说明，否则点了没效果。
              { label: '优先使用', call: ['prioritize', accountId], accessible: `优先使用 ${nickname}`,
                disabled: routingMode !== 'manual',
                title: routingMode !== 'manual' ? '智能选号模式按额度自动排序，此处设置不生效。可在「扩展功能 → 路由 → 智能选号模式」改回手动。' : undefined },
              ] : []),
              { label: '刷新凭据', accessible: `刷新 ${nickname} 的凭据`, call: ['accountAction', 'account.refresh', accountId] },
              ...(hasModels ? [
                { label: '重置限流', accessible: `重置 ${nickname} 的限流标记`, call: ['accountAction', 'account.reset', accountId] },
                { label: '重测限流', accessible: `重测 ${nickname} 的限流`, call: ['accountAction', 'account.retest', accountId] },
              ] : []),
              { label: '移除账号', accessible: `移除 ${nickname}`, call: ['requestDelete', accountId], danger: true },
            ],
            confirmation: state.pendingDelete?.accountId === accountId ? {
              label: `移除「${nickname}」？凭据与签到记录将一并清除。`,
              call: ['confirmDelete', state.pendingDelete], cancel: ['cancelDelete'],
            } : null,
          }
        }),
      }
    },
    models(state) {
      const shown = unifiedModelsOn(state) ? [{ id: sides[0].id, title: '统一模型' }] : sides
      return { groups: shown.map(side => {
        const rows = state.models.filter(model => model.provider === side.id).map(model => ({
          ...model,
          enabled: !model.disabled && !model.dead,
          toggle: ['toggleModel', model.key],
          defaults: defaultParamSummary(model),
          tags: [
            model.dead && ['已失效', 'error'],
            // 订阅限定与倍率/免费是独立维度：会员门槛先标，再标当前消耗倍率。
            model.subscriptionOnly && ['订阅限定', 'info'],
            model.rate ? [model.rate.label, model.rate.tone === 'warning' ? 'warn' : model.rate.tone]
              : model.isFree && ['免费', 'success'],
          ],
          editor: { kind: 'tiers', call: ['setModelParams', model.key], value: state.params[model.key] },
        }))
        return {
          id: side.id, title: side.title, rows, source: state.modelSource[side.id] ?? 'unknown',
          retry: ['refreshModels', side.id],
          // 没有可用账号时目录只是兜底表：从模型分区直达账号分区（§1.2）。
          hint: state.accounts.some(account => account.enabled !== false) ? undefined : { label: '添加账号', panel: 'accounts' },
          notice: caps.modelNotice ?? (caps.catalogIssue && Object.hasOwn(caps.catalogIssue, state.qoderCatalogIssue)
            ? caps.catalogIssue[state.qoderCatalogIssue] : undefined),
          actions: [
            { label: '刷新目录', call: ['refreshModels', side.id] },
            { label: '恢复推荐', call: ['resetModels', side.id], disabled: rows.length === 0, title: rows.length === 0 ? '当前分组没有可恢复的模型。' : undefined },
            // 一次误点就丢掉整组模型选择且不可撤销：必须二次点击确认。
            { label: '全部禁用', call: ['setModels', true, side.id], disabled: rows.length === 0, title: rows.length === 0 ? '当前分组没有可禁用的模型。' : undefined, danger: true,
              confirm: `bulk-disable:${side.id}`, confirmLabel: `确认禁用全部 ${rows.length} 个` },
          ],
        }
      }) }
    },
    channel(state) {
      if (!hasModels) return []
      return [
        ...(unifiedModelsOn(state) ? [{
          id: sides[0].id, name: '模型提供方',
          providerSwitch: true,
          enabled: state.statuses[sides[0].id] ? !state.statuses[sides[0].id].closed : undefined,
          toggle: ['setEnabled', state.statuses[sides[0].id]?.closed === true, sides[0].id],
        }] : sides.map(side => ({
          id: side.id, name: side.title ? `${side.title}提供方` : '模型提供方',
          providerSwitch: true,
          enabled: state.statuses[side.id] ? !state.statuses[side.id].closed : undefined,
          toggle: ['setEnabled', state.statuses[side.id]?.closed === true, side.id],
        }))),
        ...(caps.unifiedModels && catalogSwitch && unifiedModelsAvailable(state) ? [{
          id: 'unified-models', name: '统一体验与订阅模型',
          // 合并后是一个模型面：说明按「谁有额度用谁」讲，不再强调体验/订阅的先后，
          // 否则用户会以为还要按套餐挑账号。
          meta: '合并为一个模型面 · 额度用尽自动切换账号',
          enabled: unifiedModelsOn(state),
          toggle: ['setAutomationConfig', { [catalogSwitch]: !unifiedModelsOn(state) }],
          toggleLabel: '统一体验与订阅模型',
        }] : []),
      ]
    },
  }
}

// ── src/client/providers/managed.js ──
// 通用自管多账号渠道前端视图与动作工厂（供 AStudio、CodeArts 共用）。
// 新增同类渠道只需提供 5 行声明（id / title / authMethods / capabilities），不再手写 UI 或状态流。
const EMPTY_MANAGED = Object.freeze({
  enabled: false, registered: false, authMethods: [], credentialHint: '',
  accounts: [], models: [], modelSource: undefined, loginUrl: '',
})

const SOURCE_LABELS = { local: '本机导入', credential: '凭据导入', browser: '浏览器登录', sms: '短信登录' }

function contextOnlyModelRow(model, id) {
  const context = declaredContextView(model)
  const labels = context ? contextWindowTiers(context.capacity, undefined, context.exact) : []
  const selected = labels.find(tier => tier.tokens === context?.capacity)
  const hasOutput = outputTiersForModel(model, id).length > 0
  // 目录声明的思考深度（如 MiniMax 的 effort_options）；未选 = 服务端默认。
  const efforts = Array.isArray(model.thinkingLevels) ? model.thinkingLevels : []
  const effort = efforts.includes(model.params?.reasoningEffort) ? model.params.reasoningEffort : ''
  const defaultEffort = efforts.includes(model.defaultEffort) ? model.defaultEffort : ''
  return {
    ...model,
    id: model.id, name: model.name, key: modelKey(id, model.id), enabled: model.enabled,
    toggle: [`${id}SetModelEnabled`, model.id, !model.enabled],
    defaults: context?.unavailable ? '原上下文档位已撤回，请重选'
      : [selected ? `上下文 ${selected.label}` : '', efforts.length ? `思考 ${defaultEffort ? EFFORT_LABELS[defaultEffort] || defaultEffort : '默认'}` : ''].filter(Boolean).join(' · '),
    editor: context || efforts.length || hasOutput ? { kind: 'tiers', call: [`${id}SetModelParams`, model.id], value: model.params,
      allowedFields: ['contextWindow', 'maxTokens', 'reasoningEffort'] } : undefined,
  }
}

// 「有问题路由」的判定集合：只有这些状态算需要重测。`unknown`（路由待核实）不算 ——
// 刚登录、还没检测过的账号也是 unknown，算进来会让新账号一出现就挂 warn。
// problemCount 与「重测异常」必须用同一份集合，否则按钮数量与列表对不上。
const ROUTE_PHASE_LABELS = Object.freeze({
  preflight: '核对目录与会话…',
  response: '等待上游响应…',
  ledger: '等待入账…',
})

const ROUTE_STATUS_LABELS = Object.freeze({
  ready: ['路由正常 · 台账已核对', 'info'],
  'catalog-missing': ['目录缺少探测模型', 'warn'],
  restricted: ['上游改路由或限制调用', 'warn'],
  forbidden: ['请求被拒', 'warn'],
  exhausted: ['积分已用尽', 'warn'],
  'rate-limited': ['上游限流', 'warn'],
  expired: ['会话已过期', 'warn'],
  'missing-credential': ['未配置登录凭据', 'warn'],
  unknown: ['路由未核实', 'info'],
})

function currentAccountRoute(state, id, account) {
  const live = state.liveRoutes?.[id]?.[account.id]
  const snapshot = managedRouteFrom(account.routeObservation, id)
  // 直播空行权威。按次报告的诊断连 unknown 也是新结论，不可拿旧受限代替；
  // 未声明该语义的自管渠道沿用原有的 unknown 合并规则。
  if (live) {
    const liveObservation = managedRouteFrom(live.routeObservation, id)
    if (liveObservation && snapshot && snapshot.checkedAt > liveObservation.checkedAt &&
      (providerCaps(id)?.routeDiagnostics || snapshot.status !== 'unknown')) return snapshot
    return liveObservation
  }
  return snapshot
}

const PROBLEM_ROUTE_STATUSES = new Set(['restricted', 'forbidden', 'expired', 'exhausted', 'rate-limited', 'catalog-missing'])

function needsRouteRecheck(state, id, account) {
  const route = currentAccountRoute(state, id, account)
  return PROBLEM_ROUTE_STATUSES.has(route?.status) || providerCaps(id)?.routeDiagnostics?.needsRecheck?.(route) === true
}

/** 路由检测视图：可检测账号、批量进度与「有问题」账号数（共享层只读，不写渠道名）。 */
function routeCheckView(state, id, current) {
  const run = state.routeChecks?.[id] ?? null
  const checkable = current.accounts.filter(account => account.signedIn && account.enabled !== false && !account.error)
  const problems = checkable.filter(account => needsRouteRecheck(state, id, account))
  const running = run?.running === true
  return {
    running,
    total: run?.total ?? checkable.length,
    done: run?.done ?? 0,
    failed: run?.failed ?? 0,
    current: running ? run?.current ?? null : null,
    checkable: checkable.map(account => account.id),
    problemCount: problems.length,
    ...(providerCaps(id)?.routeDiagnostics ? { problemSummary: `${problems.length} 个账号待重测`,
      problemAction: `重测待查账号 ${problems.length}`, checkedLabel: '已检查' } : {}),
    // 正在检测的账号：行内显示「检测中…」，避免界面看起来卡住。
    checking: running && run?.current ? run.current : null,
  }
}

function managedConnectionStatus(current) {
  const accounts = current.accounts ?? []
  const active = accounts.filter(account => account.enabled !== false)
  const connected = active.filter(account => account.signedIn).length
  return { connected, label: connected ? `已连接 ${connected} 个` : !accounts.length ? '待添加账号'
    : !active.length ? '账号已停用' : '账号需重新登录' }
}

/**
 * 构造自管渠道的客户端视图。
 *
 * `card`：是否在渠道选择器里显示卡片（默认显示）。置 `false` 用于**停用渠道**——
 * `providers/index.js` 的 `PROVIDERS` 会按 `card !== false` 过滤，于是该渠道的
 * 卡片、模型分组与轮询都不再出现。⚠️ 这个字段必须在这里**显式解构**，否则会被
 * 静默丢弃（早期 `astudio` 传了 `card: false` 却没生效，就是这个原因）。
 */
function managedChannel({
  id, title = channelSpec(id)?.title ?? id, card = true, authMethods = ['browser'], credentialHint = '',
  checkin = false, claimRewards = false, completeTasks = false, accountLinks = [], accountNotice = '', accountSetup = '',
  // 渠道专属的界面能力声明（额度窗口/账号行的渲染差异）。合并进生成好的 caps，
  // 共享渲染层只读声明，不写 `=== 'codearts'` 这类分支。
  extraCaps = {},
}) {
  const entry = state => state.managed?.[id]
  const withEntry = (state, next) => ({ managed: { ...state.managed, [id]: next } })
  const capabilities = channelSpec(id)?.capabilities
  const hasModels = capabilities?.models !== false
  const contextOnly = capabilities?.modelParams === 'context-only'
  const canRefreshQuota = capabilities?.quota !== false
  const ephemeralLoginUrl = capabilities?.loginUserCodeOrigin || capabilities?.loginUrlEphemeral

  const provider = {
    id,
    title,
    ...(!hasModels ? { panelIds: ['accounts', 'advanced'] } : {}),
    ...card === false ? { card: false } : {},
    rpcMethods: MANAGED_METHODS,
    caps: {
      dailyReward: checkin,
      claimRewards,
      completeTasks,
      authMethods,
      // 有独立的模型设置文件（`managed-models.json`）→ 消费「默认输出上限」设置。
      defaultMaxOutput: hasModels && !contextOnly,
      // 媒体能力从渠道规格透传（与 API Key 渠道同形）：共享层只读 caps.media。
      ...(mediaCapsOf(id) ? { media: mediaCapsOf(id) } : {}),
      ...extraCaps,
    },
    /** 该渠道的账号列表在 state 的哪个位置，由渠道自己说（共享层不猜结构）。 */
    accountsOf: state => state.managed?.[id]?.accounts ?? [],
    createActions: context => createManagedActions(provider, context),
    managedAccount: (state, accountId) => (entry(state)?.accounts ?? []).find(account => account.id === accountId),
    removeAction: `${id}Logout`,
    snapshot: {
      methods: hasModels ? ['managed.snapshot', 'managed.models'] : ['managed.snapshot'],
      keep: ['managed'],
      ready: state => entry(state)?.ready === true,
      failed: state => entry(state)?.error === true,
      readFailed: state => withEntry(state, { ...(entry(state) ?? EMPTY_MANAGED), ready: entry(state)?.ready === true, stale: true, error: true }),
      fromRead([snapshot, models], state) {
        const previous = entry(state) ?? EMPTY_MANAGED
        const { managed, stale } = managedSnapshotFrom({ ...snapshot, models: models?.models, modelSource: models?.source, policyBlocked: models?.policyBlocked }, previous, id)
        const usageAt = Number.isFinite(snapshot?.snapshot?.at) ? snapshot.snapshot.at : Date.now()
        const modelsAt = models ? (Number.isFinite(models?.snapshot?.at) ? models.snapshot.at : Date.now()) : (previous.modelsAt ?? 0)
        return withEntry(state, { ...managed, loginUrl: ephemeralLoginUrl ? '' : previous.loginUrl || managed.loginUrl, ready: true, stale: stale || snapshot?.snapshot?.stale === true, usageStale: snapshot?.snapshot?.stale === true, error: false, usageAt, modelsAt })
      },
      apply(get, state) {
        const usage = get('managed.snapshot')
        const models = hasModels ? get('managed.models') : null
        if (!usage && !models?.value) return {}
        const previous = entry(state) ?? EMPTY_MANAGED
        const usageAt = previous.usageAt ?? 0
        const modelsAt = previous.modelsAt ?? 0
        const freshUsage = usage && (!usageAt || !Number.isFinite(usage.at) || usage.at >= usageAt) ? usage : null
        const freshModels = models?.value && (!modelsAt || !Number.isFinite(models.at) || models.at >= modelsAt) ? models : null
        if (!freshUsage && !freshModels) return {}
        const { managed } = managedSnapshotFrom({
          ...(freshUsage?.value ?? previous),
          accounts: freshUsage?.value?.accounts ?? previous.accounts,
          models: freshModels?.value?.models,
          modelSource: freshModels?.value?.source,
          policyBlocked: freshModels?.value?.policyBlocked,
          loginUrl: ephemeralLoginUrl ? '' : previous.loginUrl,
        }, previous, id)
        return {
          ...withEntry(state, {
            ...managed,
            stale: freshUsage ? freshUsage.stale === true : previous.stale === true,
            usageStale: freshUsage ? freshUsage.stale === true : previous.usageStale === true,
            error: freshUsage ? (freshUsage.stale === true && !freshUsage.value) : previous.error === true,
            ready: !!freshUsage?.value || previous.ready === true,
            usageAt: freshUsage ? freshUsage.at : usageAt,
            modelsAt: freshModels ? freshModels.at : modelsAt,
          }),
          ...(freshUsage && state.provider === id ? { loading: false } : {}),
        }
      },
    },
    statusFrom(state) {
      const current = entry(state)
      if (!current?.ready && !(current?.accounts?.length)) return null
      const accounts = current.accounts ?? []
      const { connected: signedIn, label: connectionLabel } = managedConnectionStatus(current)
      if (!hasModels) return {
        accounts: signedIn, totalAccounts: accounts.length, label: connectionLabel,
        cardMeta: `${accounts.length} 账号${checkin ? ' · 签到' : ''}`, tone: signedIn ? 'success' : 'warn',
      }
      const closed = current.enabled === false
      const label = closed ? '渠道已关闭' : signedIn ? (current.registered ? '渠道运行中' : '已连接 · 待注册') : connectionLabel
      return {
        closed,
        accounts: signedIn,
        totalAccounts: accounts.length,
        models: (current.models ?? []).length,
        label,
        tone: !closed && current.registered && signedIn && !accounts.some(account => account.error && account.error !== 'upstream_error') ? 'success' : 'warn',
      }
    },
    accounts(state) {
      const current = entry(state) ?? EMPTY_MANAGED
      const windowsAsCredits = extraCaps.quotaAccount?.windowsAsCredits === true
      const summaryEchoWindows = new Set(extraCaps.quotaAccount?.summaryEchoWindows ?? [])
      // 宿主快照可以收窄当前登录方式，不能添加此渠道不支持的导入入口。
      const methods = current.authMethods?.length ? authMethods.filter(method => current.authMethods.includes(method)) : authMethods
      // 浏览器转接渠道：短信只是备用入口，画面面板不能被短信表单声明压掉。
      const relayCapable = capabilities?.relayLogin === true
      const relayOwner = relayCapable && state.relayOwner?.provider === id ? state.relayOwner : null
      // 画面只认**归属本卡**的帧：切走立即隐藏，切回仍在；没有转接能力的卡不接收画面。
      const relayFrame = relayCapable ? relayFrameFor(state, id) : null
      // 设备授权的链接和公开手输码属于这一次登录，不来自账号/卡片快照。
      // 长轮询登录（Loomy 短信人机验证）使用非阻塞 pending：只锁重复提交，
      // 不锁整页；因此这里按登录状态本身判断，不能再用 pending 作为链接/取消按钮的显示条件。
      const deviceLogin = state.login?.provider === id ? state.login : null
      // 同时声明短信表单与一次性登录页的渠道（QuWork 转接页）两者都要能显示：
      // 短信表单压掉链接的前提是「该渠道只有短信一条路」。
      const loginUrl = extraCaps.websiteSms && !ephemeralLoginUrl ? '' : ephemeralLoginUrl ? deviceLogin?.url : current.loginUrl
      // 非临时 URL（CodeArts / 千问办公）只写 entry.loginUrl，按本渠道登录 pending
      // 也能暴露取消；动作层只终止当前渠道的 activeLogin controller。
      const loginCancellable = deviceLogin || state.pending?.[`login:${id}`] === true
      const detailsOnly = extraCaps.quotaAccount?.windowDetailsOnly === true
      // 套餐百分比不能与辅助积分相加，也不能算成临时/永久积分包。
      const pool = extraCaps.accountQuotaView ? null : summarizePoolCredits(
        current.accounts
          .filter(account => account.enabled !== false && account.signedIn && (windowsAsCredits || account.balance !== null))
          .map(account => ({
            amount: account.balance,
            unit: account.unit || '积分',
            packages: windowsAsCredits
              ? account.windows
              : account.windows.filter(w => !summaryEchoWindows.has(w.name)),
          })),
        id,
      )
      return {
        ready: current.ready === true || current.accounts.length > 0,
        failed: current.error === true,
        canRefreshQuota,
        notice: accountNotice,
        emptyText: accountSetup,
        relay: relayFrame?.image ? relayFrame : null,
        poolSummary: pool?.known ? `总计 ${pool.summary}` : '',
        autoCheckin: checkin ? automationEffective(state, id, 'autoCheckin') : undefined,
        // 路由检测（只有声明 `routeCheck` 的渠道会用到）：批量入口 + 实时进度。
        routeCheck: extraCaps.routeCheck ? routeCheckView(state, id, current) : undefined,
        quotaRefresh: extraCaps.routeCheck ? state.quotaRefresh?.[id] : undefined,
        login: loginUrl ? { url: loginUrl, userCode: deviceLogin?.userCode, canCopy: true,
          cancel: !relayFrame && loginCancellable ? [`${id}CancelLogin`, ...(deviceLogin?.session ? [deviceLogin.session] : [])] : null }
          : relayOwner && !relayFrame ? { relay: true, waiting: true, cancel: [`${id}CancelLogin`, relayOwner.session] } : null,
        importForm: methods.includes('credential') ? {
          hint: current.credentialHint || credentialHint,
          call: [`${id}ImportCredential`],
        } : null,
        smsForm: methods.includes('sms') ? {
          call: [`${id}SmsLogin`], cancel: [`${id}CancelSmsLogin`], website: extraCaps.websiteSms,
        } : null,
        actions: [
          methods.includes('local') && { label: '导入本机登录', call: [`${id}ImportLocal`], primary: !methods.includes('browser') },
          methods.includes('browser') && { label: '浏览器登录', call: [`${id}Login`], primary: true },
          methods.includes('sms') && { label: '短信登录', call: ['toggleSmsForm', id], primary: !methods.includes('browser') },
          methods.includes('credential') && { label: '粘贴凭据', call: ['toggleImportForm', id] },
          ...accountLinks,
        ],
        rows: current.accounts.map(account => {
          const name = account.name || account.uid || account.id
          // 纯余额窗口（无上限、剩余恰等于账号余额）只是把余额行又说一遍，不单独成条。
          const scoped = extraCaps.accountQuotaView?.(account)
          const shownWindows = scoped ? [] : detailsOnly ? account.windows : account.windows.filter(window => !isBalanceEchoWindow(window, account.balance))
          const windows = scoped?.details ?? shownWindows.map(window => quotaWindow(window, extraCaps.quotaWindow, !canRefreshQuota))
          const remaining = windows.map(window => window.fraction).filter(Number.isFinite)
          const lowest = !detailsOnly && remaining.length ? Math.min(...remaining) : null
          const confirmation = state.pendingDelete?.accountId === account.id && state.pendingDelete.provider === id
          const ck = checkin ? checkinEntry(state, id, account.id) : null
          const rw = claimRewards ? taskEntry(state, id, 'claimRewards', account.id) : null
          const tw = completeTasks ? taskEntry(state, id, 'completeTasks', account.id) : null
          // 已完成的动作按钮不再出现（状态已在标签里）；今天不能重试的按钮留着并写明原因。
          const checkinAction = checkinActionState(ck)
          const rewardAction = taskActionState(rw)
          const taskAction = taskActionState(tw)
          const routeRun = extraCaps.routeCheck && state.routeChecks?.[id]?.running ? state.routeChecks[id] : null
          const routeChecking = routeRun?.current === account.id
          const routeQueued = routeRun?.queued?.includes(account.id) === true
          const phase = extraCaps.routeCheck && account.enabled !== false && state.liveRoutes?.[id]?.[account.id]?.phase
          const phaseLabel = ROUTE_PHASE_LABELS[phase]
          const routeObservation = currentAccountRoute(state, id, account)
          const diagnostic = routeObservation && extraCaps.routeDiagnostics?.view(routeObservation, state, id)
          const routeTag = diagnostic?.tag ?? (routeObservation && ROUTE_STATUS_LABELS[routeObservation.status])
          const routeNote = diagnostic ? diagnostic.note : routeObservation?.servedModel && `实际服务 ${routeObservation.servedModel}`
          // 标签只留结论。来源和请求型号来自同一次观察，检测中不拿上轮副行充当本轮证据。
          const showRoute = !phaseLabel && !routeChecking && !routeQueued
          const quotaState = extraCaps.routeCheck ? state.quotaRefresh?.[id] : undefined
          const quotaRefreshing = quotaState?.running && account.enabled !== false
          // 不可主动查询不等于余额为零。已有快照读数优先，空态也不承诺稍后更新。
          const windowValue = windows.find(window => window.value)?.value
          const noQuotaReading = !canRefreshQuota && account.balance === null && !windowValue
          const metric = scoped ? { value: scoped.summary, ...(lowest !== null ? { fraction: lowest } : {}) } : account.balance !== null
            ? { value: account.balance, unit: account.unit || '积分' }
            : percentMetric(lowest)
              ?? { value: canRefreshQuota ? (account.error ? '—' : '额度待更新') : (windowValue || '不提供额度查询') }
          return {
            id: account.id,
            name,
            enabled: account.enabled !== false,
              enabledLabel: !hasModels ? '启用账号' : undefined,
              toggle: [`${id}UpdateAccount`, account.id, name, account.enabled === false],
              updatedAt: account.updatedAt,
              updatedLabel: extraCaps.accountUpdatedLabel,
              ...(showRoute && diagnostic ? { checkedAt: routeObservation.checkedAt } : {}),
              note: current.policyBlocked?.includes(account.id)
                ? (account.dataPolicyAgreed ? '上次目录请求被拒，已勾选同意。刷新后仍失败可核对官方授权' : '目录请求被拒，服务端要求同意数据使用政策')
                : ck?.actionRequired && extraCaps.checkinActionNote ? extraCaps.checkinActionNote
                : showRoute && routeTag ? routeNote : undefined,
            tags: [
               account.plan && [account.plan, 'info'],
               account.source && SOURCE_LABELS[account.source] && [SOURCE_LABELS[account.source]],
              account.enabled === false && ['已停用'],
               !account.signedIn && ['凭据失效', 'warn'],
              // `no_web_session` 不是故障：账号能推理，只是没有网页会话因而读不到积分。
              // 按 info 呈现原因，不要挂 warn（那会让用户以为账号坏了）。
              account.error === 'no_web_session' && ['仅推理 Token · 不读积分', 'info'],
                !noQuotaReading && account.error && account.error !== 'no_web_session' && [(account.windows.length || account.balance !== null) ? '上次额度' : '读取失败', 'warn'],
                !noQuotaReading && !account.error && (current.usageStale || account.stale === true) && [(account.windows.length || account.balance !== null) ? '上次额度' : '读取失败', 'warn'],
              ck?.tag,
              rw?.tag,
              quotaRefreshing && ['正在读取额度…', 'info'],
              (phaseLabel || routeChecking) && !routeQueued && [phaseLabel ?? '核对目录与会话…', 'info'],
              routeQueued && ['等待检测', 'info'],
              ...(showRoute ? extraCaps.accountTags?.({ ...account, routeObservation }) ?? (routeTag ? [routeTag] : []) : []),
            ],
             metric,
            groups: [...(scoped ? ['套餐额度', '账号辅助信息'].map((title, index) => ({ title,
              items: scoped.details.filter(d => (d.primary === false) === (index === 1)).map(d => ({ ...d,
                notes: [d.note, d.reset && `重置 ${displayTime(d.reset)}`].filter(Boolean) })),
            })).filter(g => g.items.length) : shownWindows.length ? [{
              title: windowsAsCredits ? '额度包' : '额度窗口',
              items: shownWindows.map(window => quotaWindowItem(window, extraCaps.quotaWindow, !canRefreshQuota)),
            }] : []), ...(extraCaps.accountGroups?.(account) ?? [])],
            consent: capabilities?.dataPolicyConsent ? {
              label: `我同意${title}的数据使用政策`,
              checked: account.dataPolicyAgreed === true,
              call: [`${id}SetDataPolicy`, account.id],
            } : undefined,
            form: { kind: 'account', account: { id: account.id, nickname: name, enabled: account.enabled !== false }, call: [`${id}UpdateAccount`] },
            // 行内快捷：只放「这一刻最该点的一步」。已签到不再出现；结果未确认时换成只读核实
            // （核实不会重放提交），不让用户对着一个灰按钮猜原因。
            quick: [
              checkin && account.signedIn && account.enabled !== false && !checkinAction.hidden && {
                label: checkinAction.label, accessible: `为 ${name} ${checkinAction.label}`, call: [`${id}Checkin`, account.id],
                disabled: checkinAction.disabled, title: checkinAction.reason, quick: true,
              },
              checkin && account.signedIn && account.enabled !== false && checkinAction.disabled && !checkinAction.rejected && {
                label: '查询状态', accessible: `查询 ${name} 的签到状态`, quick: true,
                call: ['queryAutomationTask', id, 'checkin', account.id], scope: taskScope(id, 'checkin'),
              },
            ],
            actions: [
              ...(current.policyBlocked?.includes(account.id) ? [{
                label: '刷新目录', call: [`${id}RefreshModels`], scope: `models:${id}`,
              }] : []),
               extraCaps.routeCheck && account.signedIn && account.enabled !== false && {
                 label: routeChecking ? '检测中…' : routeQueued ? '等待检测' : '检测路由',
                 call: [`${id}RouteCheck`, account.id],
                 disabled: routeRun !== null,
                 title: routeRun !== null ? '正在检测其它账号，轮到这一行时自动开始。' : undefined,
               },
              // 上游要求人机验证（actionRequired）且渠道声明了官网领取地址：给出打开浏览器的入口。
               // 能力驱动、不按渠道名分支；有官网回执的渠道可在刷新额度时只读确认，不再领取。
              checkin && ck?.actionRequired && extraCaps.checkinHelpUrl && account.signedIn && account.enabled !== false && {
                label: '去官网领取', href: extraCaps.checkinHelpUrl, accessible: `到官网为 ${name} 完成人机验证并领取每日积分`,
              },
               claimRewards && account.signedIn && account.enabled !== false && !rewardAction.hidden && {
                 label: '领奖励', accessible: `为 ${name} 领取奖励`, call: [`${id}ClaimRewards`, account.id],
                 disabled: rewardAction.disabled, title: rewardAction.reason,
               },
               completeTasks && account.signedIn && account.enabled !== false && !taskAction.hidden && {
                 label: '执行任务', accessible: `为 ${name} 执行任务`, call: [`${id}CompleteTasks`, account.id],
                 disabled: taskAction.disabled, title: taskAction.reason,
               },
              { label: '移除账号', accessible: `移除 ${name}`, call: ['requestDelete', account.id], danger: true },
            ],
            confirmation: confirmation ? {
              label: `移除「${name}」？凭据与签到记录将一并清除。`,
              confirmLabel: '移除',
              call: ['confirmDelete', state.pendingDelete],
              cancel: ['cancelDelete'],
            } : null,
          }
        }),
      }
    },
    models(state) {
      const current = entry(state) ?? EMPTY_MANAGED
      const models = current.models ?? []
      const blocked = current.accounts.filter(account => current.policyBlocked?.includes(account.id))
      const emptyText = !models.length && current.ready && extraCaps.emptyCatalog?.(current)
      return {
        groups: [{
          id,
          source: emptyText && current.modelSource === 'fallback' ? undefined : current.modelSource,
          ...(emptyText ? { emptyText } : {}),
          notice: blocked.length
            ? `${title}要求确认数据使用政策，以下账号上次获取目录被拒。${blocked.map(a => a.name || a.id).join('、')}`
            : extraCaps.modelNotice,
          hint: blocked.length ? { label: '管理账号', panel: 'accounts' } : accountSetup && current.ready && !current.error && !current.stale && !current.accounts.length
            ? { label: '添加账号', panel: 'accounts' } : undefined,
          retry: [`${id}RefreshModels`],
          actions: [
            { label: '刷新目录', call: [`${id}RefreshModels`] },
            { label: '恢复推荐', call: [`${id}ResetModels`], disabled: !models.length, title: models.length ? undefined : '当前没有可恢复的模型。' },
          ],
          rows: models.map(model => contextOnly ? contextOnlyModelRow(model, id) : ({
            ...model,
            key: modelKey(id, model.id),
            toggle: [`${id}SetModelEnabled`, model.id, !model.enabled],
            defaults: model.maxInputLength && model.maxInputLength < model.contextWindow
              ? [baseModelSummary(model), `输入上限 ${formatTokens(model.maxInputLength)}`].filter(Boolean).join(' · ')
              // 「目录输出」按能力声明显示（CodeArts 网关硬上限、QuWork 默认预算收口都会
              // 让目录允许值高于默认值），不按渠道名分支。
              : extraCaps.catalogOutputHint ? [baseModelSummary(model),
              model.output > 0 && model.output !== model.defaultMaxOutputLength ? `目录输出 ${formatTokens(model.output)}` : ''].filter(Boolean).join(' · ')
              : baseModelSummary(model),
            tags: [model.rate ? [model.rate.label, model.rate.tone] : model.free && ['免费', 'success']],
            editor: { kind: 'numeric', call: [`${id}SetModelParams`, model.id] },
          })),
        }],
      }
    },
    channel(state) {
      const current = entry(state) ?? EMPTY_MANAGED
      const { connected, label } = managedConnectionStatus(current)
      return [
        ...(hasModels ? [{
          id: 'models', name: '模型提供方',
          providerSwitch: true,
          enabled: current.ready || entry(state) ? current.enabled === true : undefined,
          toggle: [`${id}SetEnabled`, current.enabled !== true],
           tags: [current.enabled !== false && current.accounts.some(a => a.signedIn && a.enabled !== false) && !current.registered && ['待注册', 'warn']],
        }] : []),
        {
          id: 'accounts', name: '账号连接',
          tags: [[current.ready || current.accounts.length ? label : '待读取', connected ? 'success' : undefined]],
          actions: [{ label: '管理账号', panel: 'accounts' }],
        },
      ]
    },
  }
  return provider
}

function createManagedActions(provider, { getState, isDisposed, hasSnapshots, request, publish, mutate, loadManaged, loginUrlTimers, writes, relays, persistCards, runRouteChecks, cancelRouteChecks }) {
  const { id, title } = provider
  const capabilities = channelSpec(id)?.capabilities
  const deviceOrigin = capabilities?.loginUserCodeOrigin
  const ephemeralLoginUrl = deviceOrigin || capabilities?.loginUrlEphemeral
  let activeLogin = null
  let activeLoginFlow = ''
  let activeRelay = null
  const clearDeviceLogin = () => { if (getState().login?.provider === id) publish({ login: null }) }
  const entry = state => state.managed?.[id] ?? EMPTY_MANAGED
  const patchEntry = update => {
    const state = getState()
    const current = state.managed?.[id] ?? EMPTY_MANAGED
    publish({ managed: { ...state.managed, [id]: update(current) } })
    persistCards?.()
  }
  const refreshCatalogOnly = async () => {
    try {
      const value = await request('managed.models', { provider: id })
      if (!Array.isArray(value?.models)) return false
      patchEntry(cur => ({
        ...cur,
        models: workbuddyModelsFrom(value.models),
        modelSource: ['remote', 'cached', 'fallback'].includes(value.source) ? value.source : cur.modelSource,
        ...(capabilities?.dataPolicyConsent ? { policyBlocked: Array.isArray(value.policyBlocked) ? value.policyBlocked.slice(0, 16) : [] } : {}),
      }))
      return true
    } catch {
      return false
    }
  }
  const saveModels = (method, payload, message) => mutate(method, { provider: id, ...payload }, {
    refresh: false,
    scope: `models:${id}`,
    message,
    result(value) {
      if (Array.isArray(value?.models)) {
        patchEntry(cur => ({
          ...cur, models: workbuddyModelsFrom(value.models), modelSource: value.source || cur.modelSource,
          ...(capabilities?.dataPolicyConsent && Array.isArray(value.policyBlocked) ? { policyBlocked: value.policyBlocked } : {}),
        }))
      }
    },
  })
  const applyLoginResult = (value, source) => {
    if (value?.signedIn === true && value.id) {
      patchEntry(cur => ({
        ...cur,
        ready: true,
        enabled: typeof value.enabled === 'boolean' ? value.enabled : cur.enabled,
        registered: typeof value.registered === 'boolean' ? value.registered : cur.registered,
        accounts: managedLoginAccounts(cur.accounts, value, value.source === 'sms' ? 'sms' : source),
      }))
    }
  }
  const runLogin = (payload, options) => {
    if (activeLogin) return Promise.resolve(null)
    const controller = new AbortController()
    const relay = options.relay ? relays.begin(id, { managed: true, onCancel: () => controller.abort() }) : null
    if (options.relay && !relay) return Promise.resolve(null)
    activeRelay = relay
    activeLogin = controller
    activeLoginFlow = options.flow === 'sms' ? 'sms' : 'browser'
    writes.add(controller)
    if (ephemeralLoginUrl) controller.signal.addEventListener('abort', clearDeviceLogin, { once: true })
    const loginOptions = { scope: `login:${id}`, controller, ...options }
    const owner = { provider: id, ...(relay ? { relaySession: relay.session } : {}) }
    const login = mutate('managed.login', { ...owner, ...payload }, loginOptions)
    const polling = options.pollUrl !== false
    let timer = null
    const fetchUrl = async () => {
      if (!polling || controller.signal.aborted || getState().provider !== id || (relay && typeof document !== 'undefined' && document.hidden)) return
      try {
        const value = await request('managed.snapshot', { ...owner, ...(ephemeralLoginUrl || hasSnapshots() ? { localOnly: true } : {}) }, controller.signal)
        if (!polling || controller.signal.aborted || isDisposed() || getState().provider !== id) return
        if (relay && !relays.current(id, relay.session)) return
        const loginUrl = safeLoginUrl(value?.loginUrl, deviceOrigin)
        if (ephemeralLoginUrl) {
          const userCode = publicLoginUserCode(deviceOrigin, loginUrl, value?.loginUserCode)
          publish({ login: { provider: id, url: loginUrl, userCode, ...(relay ? { session: relay.session } : {}) } })
        } else patchEntry(cur => ({ ...cur, loginUrl }))
      } catch { if (ephemeralLoginUrl && activeLogin === controller) clearDeviceLogin() }
    }
    const schedule = (delay = 1000) => {
      if (!polling || controller.signal.aborted || isDisposed() || typeof setTimeout !== 'function' || typeof clearTimeout !== 'function') return
      timer = setTimeout(async () => {
        loginUrlTimers.delete(timer)
        timer = null
        await fetchUrl()
        schedule(1000)
      }, delay)
      loginUrlTimers.add(timer)
    }
    if (polling) schedule(250)
    relay?.watch()
    return login.finally(() => {
      if (activeLogin === controller) {
        activeLogin = null
        activeLoginFlow = ''
        activeRelay = null
      }
      relay?.finish()
      controller.abort()
      writes.delete(controller)
      if (timer !== null) { clearTimeout(timer); loginUrlTimers.delete(timer) }
      if (ephemeralLoginUrl) clearDeviceLogin()
      else if (!isDisposed()) patchEntry(cur => ({ ...cur, loginUrl: '' }))
    })
  }
  return {
    [`${id}SetModelEnabled`](modelId, enabled) {
      return saveModels('managed.setModelEnabled', { modelId, enabled }, '模型开关已保存。')
    },
    [`${id}SetModelParams`](modelId, params) {
      return saveModels('managed.setModelParams', { modelId, params }, '模型参数已保存。')
    },
    [`${id}ResetModels`]() {
      return saveModels('managed.resetModels', {}, '已恢复推荐模型。')
    },
    [`${id}RefreshModels`]() {
      return saveModels('managed.refreshModels', {}, value =>
        value?.policyBlocked?.length ? '有账号的目录请求被拒，请检查数据使用政策选项。'
          : provider.caps.emptyCatalog && !value?.models?.length ? provider.caps.emptyCatalog(entry(getState()))
          : value?.source === 'cached' ? '目录未完全更新，显示上次结果。'
          : value?.source === 'fallback' ? '未取得账号目录，显示内置目录。' : '模型目录已刷新。')
    },
    [`${id}SetEnabled`](enabled) {
      return mutate('managed.setEnabled', { provider: id, enabled: enabled === true }, {
        refresh: false,
        scope: `channel:${id}`,
        progress: enabled ? `正在启用 ${title}…` : `正在关闭 ${title}…`,
        message: enabled ? `${title} 模型提供方已启用。` : `${title} 模型提供方已关闭。`,
        async result(value) {
          patchEntry(cur => ({ ...cur, enabled: value?.enabled !== false, registered: value?.registered === true }))
          await refreshCatalogOnly()
        },
      })
    },
    [`${id}CancelLogin`](session) {
      if (activeRelay || session !== undefined) return relays.cancel(id, session ?? activeRelay?.session)
      activeLogin?.abort()
    },
    [`${id}RelayInput`](session, event) {
      return relays.input(id, session, event)
    },
    // 短信表单可能只是空着打开；取消不能误终止同渠道正在进行的浏览器授权。
    [`${id}CancelSmsLogin`]() { if (activeLoginFlow === 'sms') activeLogin?.abort() },
    [`${id}Login`]() {
      const relay = capabilities?.relayLogin === true
      // 转接登录由用户在浏览里完成，界面不能整体锁死，也不能等登录结束才刷新——
      // 否则「打开登录页」按钮永远不会出现。
      return runLogin({}, {
        flow: 'browser',
        ...(relay ? { blocking: false, pollUrl: true, relay: true } : {}),
        progress: relay ? `正在启动 ${title} 登录转接…` : `正在打开 ${title} 浏览器登录…`,
        message: value => value?.signedIn === true ? `已添加 ${title} 账号。` : provider.caps.loginFailure || `${title} 登录未完成，请重试。`,
        failure: provider.caps.loginFailure,
        result: value => applyLoginResult(value, 'browser'),
      })
    },
    [`${id}SmsLogin`](input) {
      const sms = input && typeof input === 'object' ? input : {}
      const website = provider.caps.websiteSms
      const issue = website && websiteSmsError(sms)
      if (issue) {
        publish({ notice: issue })
        return Promise.resolve(false)
      }
      const complete = !!website || typeof sms.code === 'string'
      const payload = website
        ? { sms: { phone: sms.phone, code: sms.code, agreed: sms.agreed } }
        : complete
          ? { sms: { challengeId: text(sms.challengeId, 64), code: text(sms.code, 16) } }
          : { sms: { phone: text(sms.phone, 32) } }
      return runLogin(payload, {
        flow: 'sms',
        returnResult: true,
        pollUrl: !complete,
        // 获取验证码需要等待用户在浏览器完成人机验证，后台轮询即可；使用非阻塞
        // pending 只锁重复提交，不锁整页，「打开登录页」和「取消」保持可点。
        // 提交验证码是短请求，仍按普通阻塞处理。
        ...(!complete ? { blocking: false } : {}),
        progress: complete ? `正在验证 ${title} 短信验证码…` : `正在获取 ${title} 短信验证码…`,
        message: value => value?.signedIn === true ? `已添加 ${title} 账号。`
          : !website && value?.challengeId ? '验证码已发送，请查收短信。'
            : provider.caps.loginFailure || `${title} 登录未完成，请重试。`,
        failure: provider.caps.loginFailure,
        result: value => applyLoginResult(value, 'sms'),
      })
    },
    [`${id}ImportLocal`]() {
      return mutate('managed.importLocal', { provider: id }, {
        scope: `login:${id}`,
        progress: `正在读取本机 ${title} 登录态…`,
        message: value => value?.signedIn ? `已导入本机 ${title} 账号。` : `未检测到本机 ${title} 登录态。`,
        result: value => applyLoginResult(value, 'local'),
      })
    },
    [`${id}ImportCredential`](credential) {
      if (typeof credential !== 'string' || !credential.trim()) {
        publish({ notice: '请输入凭据内容。' })
        return Promise.resolve(false)
      }
      return mutate('managed.importCredential', { provider: id, credential: credential.trim() }, {
        scope: `login:${id}`,
        progress: `正在验证 ${title} 凭据…`,
        message: `已导入 ${title} 账号。`,
        result: value => applyLoginResult(value, 'credential'),
      })
    },
    [`${id}SetDataPolicy`](accountId, dataPolicyAgreed) {
      if (!capabilities?.dataPolicyConsent || typeof dataPolicyAgreed !== 'boolean') return Promise.resolve(false)
      return mutate('managed.updateAccount', { provider: id, accountId, patch: { dataPolicyAgreed } }, {
        refresh: false,
        scope: `account:${accountId}`,
        message: dataPolicyAgreed ? '已同意此账号的数据使用政策。' : '已取消同意，后续请求不再声明同意。',
        failure: '数据使用偏好保存失败，请刷新核对后重试。',
        async result(value) {
          if (value?.id !== accountId || value.dataPolicyAgreed !== dataPolicyAgreed) throw new Error('未确认数据使用偏好')
          patchEntry(cur => ({
            ...cur, accounts: cur.accounts.map(a => a.id === accountId ? { ...a, dataPolicyAgreed } : a),
          }))
          await refreshCatalogOnly()
        },
      })
    },
    [`${id}UpdateAccount`](accountId, nickname, enabled) {
      if (typeof nickname !== 'string' || !nickname.trim() || [...nickname.trim()].length > 80) {
        publish({ notice: '请填写 1–80 个字的账号备注。' })
        return Promise.resolve(false)
      }
      const current = entry(getState()).accounts.find(account => account.id === accountId)
      const enabledChanged = current !== undefined && current.enabled !== (enabled !== false)
      return mutate('managed.updateAccount', { provider: id, accountId, patch: { nickname: nickname.trim(), enabled: enabled !== false } }, {
        refresh: false,
        scope: `account:${accountId}`,
        message: '账号设置已保存。',
        async result(value) {
          patchEntry(cur => ({
            ...cur,
            accounts: cur.accounts.map(a => a.id === accountId ? { ...a, name: value?.name ?? nickname.trim(), enabled: typeof value?.enabled === 'boolean' ? value.enabled : enabled !== false } : a),
          }))
          if (enabledChanged) await refreshCatalogOnly()
        },
      })
    },
    [`${id}Logout`](accountId) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      return mutate('managed.logout', { provider: id, accountId }, {
        scope: `account:${accountId}`,
        message: `已移除该 ${title} 账号。`,
      })
    },
    [`${id}RouteCheck`](accountId) {
      return runRouteChecks(id, [accountId])
    },
    // 一键检测全部可检测账号（串行，逐个发布进度）。
    [`${id}RouteCheckAll`]() {
      const run = getState().routeChecks?.[id]
      if (run?.running) { publish({ notice: '检测正在进行。' }); return Promise.resolve(false) }
      const ids = (entry(getState())?.accounts ?? [])
        .filter(account => account.signedIn && account.enabled !== false && !account.error).map(account => account.id)
      if (!ids.length) { publish({ notice: '没有可检测的账号。' }); return Promise.resolve(false) }
      return runRouteChecks(id, ids)
    },
    // 只重测已标明值得再查的账号，和批量工具条显示的数量使用同一谓词。
    [`${id}RouteCheckProblems`]() {
      const run = getState().routeChecks?.[id]
      if (run?.running) { publish({ notice: '检测正在进行。' }); return Promise.resolve(false) }
      const ids = (entry(getState())?.accounts ?? [])
        .filter(account => account.signedIn && account.enabled !== false && !account.error
          && needsRouteRecheck(getState(), id, account))
        .map(account => account.id)
      if (!ids.length) { publish({ notice: '没有需要重测的账号。' }); return Promise.resolve(false) }
      return runRouteChecks(id, ids)
    },
    [`${id}RouteCheckCancel`]() { cancelRouteChecks(id) },
    [`${id}Checkin`](accountId) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      return mutate('managed.checkin', { provider: id, accountId }, {
        refresh: false,
        scope: `account:${accountId}`,
        progress: '正在签到领取当日积分…',
        message: value => {
          const outcome = text(value?.outcome, 40)
          const evidence = checkinEvidenceLabel(value?.pendingReason, outcome)
          if (evidence) return `${evidence}。`
          if (value?.actionRequired === true) return provider.caps?.checkinVerificationNotice ?? '每日积分需要到官网完成安全验证后领取。'
          if (value?.rejected === true) return '该账号无权限领取每日积分（账号风控或活动已结束），无需重试。'
          if (outcome === 'claimed') return `签到成功${typeof value?.credit === 'number' ? `，领取 ${value.credit} 积分` : ''}。`
          if (outcome === 'done' || outcome === 'already-claimed') return '今日已签到。'
            if (outcome === 'inactive') return provider.caps?.checkinLabels?.inactive ?? '今日签到活动未开启。'
          if (outcome === 'ineligible') return '当前账号暂不支持签到。'
          if (outcome === 'pending') return '签到待确认。'
          return '签到未完成。'
        },
        async result() { if (getState().provider === id) await loadManaged(id) },
      })
    },
    [`${id}ClaimRewards`](accountId) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      return mutate('managed.claimRewards', { provider: id, accountId }, {
        refresh: false,
        scope: `account:${accountId}`,
        progress: '正在领取可领奖励…',
        message: value => {
          if (value?.kind === 'claimed') return `领取成功${typeof value?.points === 'number' ? `，获得 ${value.points} 积分` : ''}。`
          if (value?.kind === 'done' || value?.kind === 'empty') return '当前无可领奖励。'
          return '奖励领取未完成。'
        },
        async result() { if (getState().provider === id) await loadManaged(id) },
      })
    },
    [`${id}CompleteTasks`](accountId) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      return mutate('managed.completeTasks', { provider: id, accountId }, {
        refresh: false,
        scope: `account:${accountId}`,
        progress: '正在执行平台任务…',
        message: value => {
          if (value?.kind === 'completed') return `已完成 ${value?.completed ?? 1} 项任务。`
          if (value?.kind === 'done' || value?.kind === 'empty') return '今日任务均已完成。'
          return '任务执行未完成。'
        },
        async result() { if (getState().provider === id) await loadManaged(id) },
      })
    },
  }
}

// ── src/client/providers/raccoon.js ──
// 同一笔登录奖励的 points 也会随历史账单返回，不能当成本次新增。
// done 包括点领取时上游告知已领；以前的 claimed 也可能由本地记录重放。
function raccoonRewardMessage(records, { querying, accountId }) {
  const title = '桌面端登录奖励'
  const limit = '每个账号限领一次'
  const single = accountId && records.length === 1
  const counts = new Map()
  for (const { outcome, repeated, verified } of records) {
    const kind = outcome?.kind
    const received = kind === 'claimed' || kind === 'done' || kind === 'already-claimed'
    let label = Object.hasOwn(AUTOMATION_OUTCOME_LABELS, kind) ? AUTOMATION_OUTCOME_LABELS[kind] : '待确认'
    if (querying) {
      if (received) label = '已领取'
      if (verified !== true) label += '（本地记录）'
    } else if (received && (kind !== 'claimed' || repeated === true)) {
      if (single) return `${title}已领过，本次未新增积分。${limit}。`
      label = '此前已领'
    } else if (kind === 'claimed' && repeated === false && outcome.claimed !== 0) {
      if (single) return `本次已领取${title}。${limit}。`
      label = '本次领取'
    }
    if (single) return `${title}：${label}。`
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const summary = Array.from(counts, ([label, count]) => `${count} 个账号${label}`).join('，')
  if (querying) return `${title}状态：${summary}。`
  const allPrior = counts.get('此前已领') === records.length
  return `${title}（${limit}）：${summary}${allPrior ? '，本次未新增积分' : ''}。`
}

// 由客户端注册入口注入共享规格，不在声明模块求值时依赖拼接作用域。
const raccoonSettings = ({ id, familyTitle, family, capabilities }) => ({
  id,
  title: familyTitle,
  pack: true,
  family,
  // 每日积分领取**不在插件内提供**（2026-12-13 用户决定）：上游把阿里云滑块与
  // 领取写死在同一个前端回调里，插件内无论直接调用还是转接画面都无法稳定通过，
  // 由用户在官方 App / 网页里自己领。因此：
  // - `dailyReward: false`：没有「一键领取每日额度」（登录奖励走 `onboarding.claim`）；
  // - `autoCheckin: false`：不参与自动签到调度（不写账本、不重放）。
  // `familySide` 声明本 provider 代表家族的哪一侧（账号按 plan 分流用）。
  caps: {
    accountPlan: true, onboarding: true, rewardName: '一次性登录奖励', rewardMessage: raccoonRewardMessage,
    unifiedModels: capabilities.unifiedModels, dailyReward: false, autoCheckin: false,
    // 手机转接登录（能力来自规格表）：移动端 startLogin 据此走 relay 并镜像画面。
    relayLogin: capabilities.relayLogin === true,
    // 统一模型模式下的卡片标题（去掉「体验版」后缀）。
    unifiedTitle: familyTitle,
    familySide: 'free',
    quotaExtraResources: ['automation.status'],
    // 官方积分规则（2027-01-02）：加油包/充值积分永久有效；奖励积分自到账起 1 年内有效
    // （不是永久）。这里只声明确实永久的真实包名，避免把奖励积分算进「永久额度」。
    permanentPackageNames: ['充值积分'],
  },
})

// ── src/client/providers/raccoon-pro.js ──
// Raccoon 订阅版（`raccoon-pro`）provider 模块：**不是一张卡片**（`card: false`）。
//
// 它只作为 Raccoon 家族卡的**订阅模型面**存在：provider.status 轮询、模型目录、
// 模型启停与参数写入仍走这个 provider id（主机侧独立适配器），而账号池共用
// 家族卡那一张（`raccoon`，按账号套餐自动分流）。
//
// 因此模型数、状态、账号行都由家族卡的合并渲染负责；本模块只保留身份与能力声明，
// 避免「模型层拆分」被误解成「UI 也要拆成两张卡」。
const raccoonPro = {
  id: 'raccoon-pro',
  title: 'Raccoon 订阅版',
  pack: true,
  // 不作为渠道卡片渲染（登录、账号池、模型分区都归家族卡）。
  card: false,
  caps: {
    onboarding: true,
    permanentLock: false,
    // 家族里本侧代表订阅面：账号按 plan 取 `pro`。与 `raccoon` 的 `free` 对称。
    familySide: 'pro',
    // 与免费面同口径：官方规则里永久有效的是加油包/充值积分；奖励积分只有 1 年。
    permanentPackageNames: ['充值积分'],
  },
}

// ── src/client/providers/qodercn.js ──
// Qoder 中国版 provider 模块：走 channel-pack 通用账号池面板。
// 无渠道专有能力（每日额度领取走上游活动，暂不在此暴露）。
const qodercn = {
  id: 'qodercn',
  title: 'Qoder 中国版',
  pack: true,
  caps: {
    cliCatalog: true,
    // 仅提供显示名称；实际可选档位由模型各自的 contextOptions 决定。
    contextTiers: [
      { label: '200K', tokens: 200_000, nativeMax: 262_144 },
      { label: '400K', tokens: 400_000, nativeMax: 524_288 },
      { label: '1M', tokens: 1_000_000, nativeMax: 1_048_576 },
    ],
    // 宿主只透出有限的诊断码，不用 CLI stderr 作界面文案。
    catalogIssue: Object.freeze({
      'login-required': 'Qoder CLI 未登录，请先在终端完成 Qoder 登录。',
      'cli-missing': '找不到 Qoder 中国版 CLI。安装后可刷新目录。',
      timeout: 'Qoder CLI 读取超时，可稍后重试。',
      'cli-failed': 'Qoder CLI 读取失败，可稍后重试。',
      empty: 'Qoder CLI 本次返回空目录，可稍后重试。',
      'no-model-key': '本次目录没有可确认的模型 ID。',
      'partial-model-keys': '部分模型 ID 未确认；原有模型开关已保留。',
      'invalid-format': '未识别 Qoder CLI 目录格式，未覆盖原有目录。',
      'partial-free-view': '当前仅获取到免费模型视图，已保留完整目录缓存。',
    }),
    // 每日额度要在官方客户端里开通：领取结果里带 actionRequired 时给这句话。
    claimActionHint: '每日额度开通入口：Qoder 中国版官方客户端。',
    // 服务端明确「体验版不参与活动」（ineligible 且非 actionRequired）时的文案：
    // 这是资格结论，不引导去登录激活（2026-11-19 起官方规则）。
    checkinLabels: Object.freeze({
      ineligible: '体验版不参与每日积分活动',
    }),
  },
}

// ── src/client/providers/trae.js ──
// TRAE（字节 TRAE IDE，中国版）provider 模块：走 channel-pack 通用账号池面板。
// 只保留账号登录、每日签到领取（credits.claimAll）与余额查询，没有模型分区。
const trae = {
  id: 'trae',
  title: 'TRAE',
  pack: true,
  caps: {
    unavailableNotice: 'TRAE 模型调用暂时不可用：上游收紧了风控和验证步骤，本插件无法在合法的情况下同步官方客户端的实现。本渠道目前只支持账号签到。',
  },
}

// ── src/client/providers/sensenova.js ──

const sensenova = {
  id: 'sensenova-token-plan',
  title: '商汤 Token Plan',
  panelIds: ['models', 'advanced'],
  createActions: createSenseNovaActions,
  snapshot: {
    methods: ['plan.snapshot'],
    keep: ['plan', 'planStale', 'planError'],
    ready: state => !!state.plan,
    failed: state => state.planError || state.plan?.catalogError,
    fromRead([value], state) {
      const { plan, stale } = mergePlanSnapshot(value, state.plan)
      return { plan, planStale: stale, planError: false }
    },
    apply(get, state) {
      const entry = get('plan.snapshot')
      if (!entry) return {}
      const selected = state.provider === sensenova.id
      if (!entry.value) return {
        planStale: entry.stale, planError: entry.stale,
        ...(selected && entry.stale ? { loading: false } : {}),
      }
      return { plan: planSnapshotFrom(entry.value), planStale: entry.stale || entry.value.catalogError === true, planError: false,
        ...(selected ? { loading: false } : {}) }
    },
  },
  statusFrom({ plan }) {
    if (!plan) return null
    if (!plan.hasApiKey) return {
      closed: !plan.registerProvider, accounts: 0, cardMeta: `待配置 Key · ${plan.models.length} 模型`, models: plan.models.length,
      label: '待配置 Key', tone: 'warn',
    }
    return {
      closed: !plan.registerProvider, accounts: 1, models: plan.models.length,
      // 关闭态必须落在卡片文字上：只靠圆点颜色，色觉障碍与读屏都读不到「已关闭」。
      cardMeta: !plan.registerProvider ? `已关闭 · ${plan.models.length} 模型` : `Key 已配置 · ${plan.models.length} 模型`,
      label: !plan.registerProvider ? '渠道已关闭' : plan.providerRegistered ? '渠道运行中' : '待注册',
      tone: plan.providerRegistered ? 'success' : 'warn',
    }
  },
  models({ plan }) {
    return { groups: [{
      id: 'sensenova-token-plan',
      source: plan?.catalogAvailable ? 'remote' : plan?.catalogError && plan.models.length ? 'cached' : undefined,
      hint: !plan?.hasApiKey && plan ? { label: '配置 API Key', panel: 'advanced', open: 'key' } : undefined,
      actions: plan?.hasApiKey ? [
        { label: '刷新目录', call: ['refreshProviderModels', sensenova.id] },
        { label: '恢复推荐', call: ['planResetModels'], disabled: !plan.models.length, title: plan.models.length ? undefined : '当前没有可恢复的模型。' },
      ] : [],
      rows: (plan?.models ?? []).map(model => ({
        ...model, key: modelKey('sensenova-token-plan', model.id),
        toggle: ['planSetModelEnabled', model.id, !model.enabled],
         defaults: baseModelSummary(model),
        editor: { kind: 'numeric', call: ['planSetModelParams', model.id] },
      })),
    }] }
  },
  channel({ plan, pending }) {
    const signingIn = pending?.['console-login:sensenova-token-plan'] === true
    const pools = senseNovaQuotaPools(plan?.quota)
    const quotaRows = pools.flatMap((pool, index) => senseNovaQuotaDetails(pool).map((detail, detailIndex) => ({
      id: `pool-${index}-${detailIndex}`,
      name: pools.length === 1 ? detail.label : `${pool.name || '积分池'} · ${detail.label}`,
      meta: [
        Number.isFinite(detail.fraction) ? `${detail.value} · ${quotaPercentText(detail.fraction)}` : detail.value,
        displayTime(detail.reset) !== '—' ? `重置 ${displayTime(detail.reset)}` : '',
        displayTime(detail.expires) !== '—' ? `到期 ${displayTime(detail.expires)}${detail.expiringAmount ? ` · ${detail.expiringAmount}` : ''}` : '',
      ].filter(Boolean).join(' · '),
      metric: percentMetric(detail.fraction),
    })))
    return [
      { id: 'models', name: '模型提供方', enabled: plan?.hasApiKey ? plan.registerProvider : undefined, toggle: ['planSetEnabled', !plan?.registerProvider],
        // 开关被禁用时必须给出原因：与 API Key 渠道同位置的口径一致。
        tags: [plan && !plan.hasApiKey && ['先配置 API Key', 'warn'],
          plan?.registerProvider && !plan.providerRegistered && ['待注册', 'warn']] },
      { id: 'key', name: '模型 API Key', tags: [[plan?.hasApiKey ? '已配置' : '待配置', plan?.hasApiKey ? 'success' : undefined]],
        form: { kind: 'key', call: ['planSetKey'] } },
      { id: 'console-quota', name: '控制台额度', scope: 'console-actions:sensenova-token-plan',
        meta: signingIn ? '等待浏览器授权' : plan?.quota?.status === 'ready' ? `${pools.length} 个积分池${plan?.quota?.plan ? ` · ${plan.quota.plan}` : ''}` : senseNovaQuotaStatus[plan?.quota?.status],
        actions: signingIn ? [{ label: '取消登录', call: ['planCancelConsoleLogin'] }] : [
          { label: plan?.quota?.status === 'ready' ? '重新登录' : '浏览器登录', call: ['planConsoleLogin'], primary: plan?.quota?.status !== 'ready' },
          { label: '打开控制台', href: 'https://platform.sensenova.cn/' },
        ] },
      { id: 'console-password', name: '账号密码登录（免浏览器）', scope: 'console-actions:sensenova-token-plan',
        meta: '手机/无桌面推荐：填控制台账号密码，令牌自动续期',
        form: { kind: 'password', call: ['planLoginWithPassword'], disabled: signingIn } },
      ...quotaRows,
    ]
  },
}

function createSenseNovaActions({ getState, publish, planMutate }) {
  let consoleLogin
  return {
    planConsoleLogin() {
      if (consoleLogin) return Promise.resolve(false)
      const controller = new AbortController()
      consoleLogin = controller
      return planMutate('plan.consoleLogin', {}, {
        controller, scope: 'console-login:sensenova-token-plan',
        progress: '正在等待商汤控制台浏览器授权…', failure: '商汤控制台登录失败。',
        message: value => value?.quota?.status === 'ready' ? '商汤控制台已连接。' : '登录成功，额度暂未读取。',
        result(value) {
          const plan = getState().plan
          if (plan) publish({ plan: { ...plan, quota: value.quota ?? null } })
        },
      }).finally(() => { consoleLogin = null })
    },
    planCancelConsoleLogin() { consoleLogin?.abort() },
    planLoginWithPassword(username, password) {
      if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password.trim()) {
        publish({ notice: '请输入商汤控制台账号和密码。' }); return Promise.resolve(false)
      }
      return planMutate('plan.loginWithPassword', { username: username.trim(), password }, {
        scope: 'console-login:sensenova-token-plan',
        progress: '正在用账号密码登录商汤控制台…', failure: '商汤控制台登录失败。',
        message: value => value?.quota?.status === 'ready' ? '商汤控制台已连接，令牌将自动续期。' : '登录成功，额度暂未读取。',
        result(value) {
          const plan = getState().plan
          if (plan) publish({ plan: { ...plan, quota: value.quota ?? null } })
        },
      })
    },
    planResetModels() {
      return planMutate('plan.resetModels', {}, { message: '已恢复推荐模型。', result(value) {
        const plan = getState().plan
        const enabled = new Set(value?.enabledModelIds)
        if (plan) publish({ plan: { ...plan, models: plan.models.map(model => ({ ...model, enabled: enabled.has(model.id) })) } })
      } })
    },
    planSetKey(apiKey) {
      if (typeof apiKey !== 'string' || !apiKey.trim()) { publish({ notice: '请输入商汤 API Key。' }); return Promise.resolve(false) }
      return planMutate('plan.setKey', { apiKey }, { progress: '正在保存商汤 API Key…', message: '商汤 API Key 已保存。' })
        .then(async saved => {
          // 填 Key 就是要用这个渠道：与 API Key 渠道一致，仍关闭时顺手启用并说明。
          if (saved && getState().provider === sensenova.id && getState().plan?.hasApiKey && getState().plan?.registerProvider === false) {
            await planMutate('plan.setEnabled', { enabled: true }, { progress: '正在启用商汤模型提供方…', message: '商汤 API Key 已保存，模型提供方已启用。' })
          }
          return saved
        })
    },
    planSetEnabled(enabled) {
      return planMutate('plan.setEnabled', { enabled: enabled === true }, { progress: enabled ? '正在启用商汤模型提供方…' : '正在关闭商汤模型提供方…', message: enabled ? '商汤模型提供方已启用。' : '商汤模型提供方已关闭。' })
    },
    planSetModelEnabled(modelId, enabled) {
      if (typeof modelId !== 'string' || typeof enabled !== 'boolean' || !getState().plan?.models.some(m => m.id === modelId)) return Promise.resolve(false)
      return planMutate('plan.setModelEnabled', { modelId, enabled }, { message: '模型显示设置已保存。', result(value) {
        if (!getState().plan || value?.modelId !== modelId || typeof value?.enabled !== 'boolean') throw new Error('invalid model response')
        publish({ plan: { ...getState().plan, models: getState().plan.models.map(m => m.id === modelId ? { ...m, enabled: value.enabled } : m) } })
      } })
    },
    planSetModelParams(modelId, params) {
      if (typeof modelId !== 'string' || !getState().plan?.models.some(model => model.id === modelId)) return Promise.resolve(false)
      try { params = validatePlanParams(typeof params === 'object' && params !== null ? params : { maxTokens: params }) }
      catch { publish({ notice: '模型参数无效。' }); return Promise.resolve(false) }
      return planMutate('plan.setModelParams', { modelId, params }, { message: '模型参数已保存。', result(value) {
        const plan = getState().plan
        if (!plan || value?.modelId !== modelId) throw new Error('invalid model response')
        publish({ plan: { ...plan, models: plan.models.map(model =>
          model.id === modelId ? { ...model, ...planModelFields({ ...model, ...value }) } : model) } })
      } })
    },
  }
}

// ── src/client/providers/workbuddy.js ──
// 模型负载（上游 `POST /v2/chat/busy` 的 `busy_level`）→ 徽标文案与色调。
// 与 dsh-connect-workbuddy 的 `busy-icon.tsx` 同词表：绿→黄→橙→红→灰。
// `unknown` 不挂徽标：上游答了但读不懂，给不出可行动的信息。
const BUDDY_BUSY_TAGS = Object.freeze({
  idle: ['空闲', 'success'],
  normal: ['正常', 'info'],
  busy: ['轻微拥堵', 'warn'],
  congested: ['极度拥堵', 'warn'],
  unavailable: ['不可用', 'warn'],
})

function workbuddyPoolSummary(accounts) {
  const pool = summarizePoolCredits(
    (accounts ?? []).filter(account => account?.signedIn && account.enabled !== false)
      .map(account => workbuddyAccountCredits(account.windows) ?? { amount: null, unit: '积分' }),
    workbuddy.id,
  )
  return pool.known ? `总计 ${pool.summary}` : ''
}

// 一次正常的额度读取必须给出账号行，或者明确核实了索引与迁移记录均无账号。
// 未确认的空表（含旧宿主缓存）也不能盖掉浏览器已有的行。
function workbuddyAccountsKnown(value) {
  return Array.isArray(value?.accounts) && (value.accounts.length > 0 || value.accountsEmptyConfirmed === true)
}

const workbuddy = {
  id: 'workbuddy',
  title: 'WorkBuddy',
  caps: {
    // WorkBuddy 的签到走 `workbuddy.checkin`，共享层只读能力声明。
    autoCheckin: true,
    // 它的积分单位需要归一（上游给 credits / 点数等原始文本）。
    quotaWindow: { creditUnit: true, expiryKind: 'runsOut' },
    quotaAccount: { summaryMode: 'amount', poolMode: 'sumAmounts' },
    // 有独立的模型设置文件（`workbuddy-models.json`）→ 消费「默认输出上限」设置。
    defaultMaxOutput: true,
    // 媒体许可行的显示闸门：本渠道的媒体 provider 按账号动态注册 / 释放（账号移除即注销）。
    // 声明后，语音 / 视频许可行还要求 automation.status 的有效媒体名单（mediaProviders）
    // 确认对应模态已挂载才出现；名单缺席按未挂载（fail-closed，不留按了不生效的开关）。
    mediaMountedGate: true,
    // 媒体能力位（caps.media，如 { image: true, video: true }）**探针通过后才声明**：
    // 未完成真实探针前保持关闭，宿主的有效名单同样以规格能力位为准。
  },
  /** 账号列表挂在 state.workbuddy（单数）上，不是 `state.managed[id]` 映射。 */
  accountsOf: state => state.workbuddy?.accounts ?? [],
  rpcMethods: WORKBUDDY_METHODS,
  createActions: createWorkBuddyActions,
  managedAccount: (state, id) => state.workbuddy.accounts.find(account => account.id === id),
  removeAction: 'workbuddyLogout',
  snapshot: {
    methods: ['workbuddy.snapshot', 'workbuddy.models'],
    keep: ['workbuddy', 'workbuddyReady', 'workbuddyStale', 'workbuddyResourceStale', 'workbuddyError'],
    ready: state => state.workbuddyReady,
    failed: state => state.workbuddyError,
    accountsKnown: workbuddyAccountsKnown,
    readFailed: () => ({ workbuddyStale: true, workbuddyResourceStale: true, workbuddyError: true }),
    fromRead([snapshot, models], state) {
      const known = workbuddyAccountsKnown(snapshot)
      const { workbuddy, stale } = workbuddySnapshotFrom({ ...snapshot, accounts: known ? snapshot.accounts : state.workbuddy.accounts,
        models: models?.models, modelSource: models?.source }, state.workbuddy)
      return { workbuddy, workbuddyReady: known || state.workbuddyReady || typeof snapshot?.enabled === 'boolean',
        workbuddyStale: !known || stale || snapshot?.snapshot?.stale === true,
        workbuddyResourceStale: !known || snapshot?.snapshot?.stale === true, workbuddyError: !known }
    },
    apply(get, state) {
      const usage = get('workbuddy.snapshot')
      const models = get('workbuddy.models')
      if (!usage && !models?.value) return {}
      const known = workbuddyAccountsKnown(usage?.value)
      const projected = workbuddySnapshotFrom({
        enabled: usage?.value?.enabled,
        accounts: known ? usage.value.accounts : state.workbuddy.accounts,
        models: models?.value?.models,
        modelSource: models?.value?.source,
      }, state.workbuddy)
      return {
        workbuddy: projected.workbuddy,
        // 模型目录可以独立更新；用量缺席时不能把上次的 stale/error 清掉。
        workbuddyStale: usage ? !known || projected.stale || usage.stale === true : state.workbuddyStale,
        workbuddyResourceStale: usage ? !known || usage.stale === true : state.workbuddyResourceStale,
        workbuddyError: usage ? !known : state.workbuddyError,
        workbuddyReady: known || state.workbuddyReady || typeof usage?.value?.enabled === 'boolean',
        ...(usage && state.provider === workbuddy.id ? { loading: false } : {}),
      }
    },
  },
  statusFrom(state) {
    const { accounts, models, enabled } = state.workbuddy
    if (!state.workbuddyReady && !accounts.length) return null
    const signedIn = accounts.filter(account => account.signedIn && account.enabled !== false).length
    const closed = enabled !== true
    return {
      closed, accounts: signedIn, models: models.length,
      totalAccounts: accounts.length,
      cardMeta: signedIn === accounts.length ? `${accounts.length} 账号` : `启用 ${signedIn} / ${accounts.length} 账号`,
      label: closed ? '渠道已关闭' : signedIn ? 'WorkBuddy 已连接' : '待连接',
      tone: !closed && signedIn && !accounts.some(account => account.error) ? 'success' : 'warn',
    }
  },
  accounts(state) {
    return {
      ready: state.workbuddyReady || state.workbuddy.accounts.length > 0, failed: state.workbuddyError,
      poolSummary: workbuddyPoolSummary(state.workbuddy.accounts),
      autoCheckin: checkinEnabled(state, workbuddy.id),
      login: state.workbuddyLoginUrl || state.workbuddy.loginUrl
        ? { url: state.workbuddyLoginUrl || state.workbuddy.loginUrl, cancel: state.pending?.[`login:${workbuddy.id}`] ? ['workbuddyCancelLogin'] : null } : null,
      actions: [{ label: '添加账号', call: ['workbuddyLogin'], primary: true }],
      rows: state.workbuddy.accounts.map(account => {
        const name = account.name || account.uid || account.id
        const remaining = account.windows.filter(window => !window.aside)
          .map(window => quotaWindow(window, workbuddy.caps.quotaWindow).fraction).filter(value => value !== null)
        const lowest = remaining.length ? Math.min(...remaining) : null
        const credits = workbuddyAccountCredits(account.windows)
        const confirmation = state.pendingDelete?.accountId === account.id && state.pendingDelete.provider === 'workbuddy'
        const checkin = checkinEntry(state, workbuddy.id, account.id)
        const checkinAction = checkinActionState(checkin)
        return {
          id: account.id, name, updatedAt: account.updatedAt,
          // 账号开关：停用账号不参与选号与 429 轮换。
          enabled: account.enabled !== false,
          toggle: ['workbuddySetAccountEnabled', account.id, account.enabled === false],
          tags: [
            account.plan && [account.plan, 'info'],
            account.enabled === false && ['已停用'],
            !account.signedIn && ['待登录', 'warn'],
            account.restricted && ['账号受限', 'warn'],
            account.reloginRequired && !account.restricted && ['需重新登录', 'warn'],
            account.cooldownUntil > Date.now() && [`冷却中 · ${account.cooldownReason || '请稍后重试'}`, 'warn'],
            // 免费额度用尽：已自动转付费，不是「不可用」。与「读取失败」分开表达。
            account.freeTierExhausted && ['免费额度已用尽 · 已转付费', 'info'],
            // 「读取失败」与数值位的「—」是同一件事：没有读数。不要在同一行里
            // 一边写「额度读取失败」一边把数值位写成「额度待更新」（自相矛盾）。
            (account.error || account.stale === true || state.workbuddyResourceStale || state.workbuddyError) && [account.windows.length ? '上次额度' : '读取失败', 'warn'],
            checkin?.tag,
          ],
          metric: credits
            ? { value: credits.amount, unit: credits.unit, ...(credits.fraction !== null ? { fraction: credits.fraction } : {}) }
            : (percentMetric(lowest) ?? { value: account.error || account.stale === true || state.workbuddyResourceStale || state.workbuddyError ? '—' : '额度待更新' }),
          // 参考窗口（`aside`）是 Total 的组成部分，不单独成条；非参考窗口照旧全列。
          groups: account.windows.length ? [{ title: '额度窗口', items: (credits?.selected?.length
            ? account.windows.filter(window => credits.selected.includes(window) || window.aside !== true) : account.windows)
            .map(window => quotaWindowItem(window, workbuddy.caps.quotaWindow)) }] : [],
          quick: [
            account.signedIn && !checkinAction.hidden && {
              label: checkinAction.label, accessible: `为 ${name} ${checkinAction.label}`, call: ['workbuddyCheckin', account.id], quick: true,
              disabled: checkinAction.disabled || account.enabled === false,
              title: account.enabled === false ? '账号已停用：先打开开关再签到。' : checkinAction.reason,
            },
            account.signedIn && checkin && checkinAction.disabled && !checkinAction.rejected && {
              label: '查询状态', accessible: `查询 ${name} 的签到状态`,
              call: ['queryAutomationTask', workbuddy.id, 'checkin', account.id], quick: true,
              scope: taskScope(workbuddy.id, 'checkin'),
            },
          ],
          actions: [
            { label: '退出登录', accessible: `退出 ${name}`, call: ['requestDelete', account.id], danger: true },
          ],
          form: { kind: 'account', account: { id: account.id, nickname: name, enabled: account.enabled !== false }, call: ['workbuddyUpdateAccount'] },
          confirmation: confirmation ? { label: `退出「${name}」？账号凭据将从本机移除。`, confirmLabel: '退出登录',
            call: ['confirmDelete', state.pendingDelete], cancel: ['cancelDelete'] } : null,
        }
      }),
    }
  },
  models(state) {
    const { models, modelSource } = state.workbuddy
    return { groups: [{
      id: 'workbuddy',
      source: modelSource,
      // 没有可用账号时目录只是兜底表：从模型分区直达账号分区（§1.2）。
      hint: state.workbuddy.accounts.some(account => account.signedIn && account.enabled !== false)
        ? undefined : { label: '添加账号', panel: 'accounts' },
      actions: [
        { label: '刷新目录', call: ['refreshProviderModels', workbuddy.id] },
        { label: '恢复推荐', call: ['workbuddyResetModels'], disabled: !models.length, title: models.length ? undefined : '当前没有可恢复的模型。' },
      ],
      rows: models.map(model => ({
        ...model, key: modelKey('workbuddy', model.id),
        toggle: ['workbuddySetModelEnabled', model.id, !model.enabled],
        defaults: baseModelSummary(model),
        // 免费档是**这一行此刻的价格**，不是并列的第二个模型：免费额度用尽后
        // 自动按付费价继续，并在账号行提示（见 accounts() 的 freeTierExhausted）。
        tags: [
          model.rate ? [model.rate.label, model.rate.tone]
            : model.free ? ['免费额度', 'success', '免费额度用尽后自动按付费价继续，并会提醒。'] : undefined,
          // 模型负载：只读探针的实时值，不落盘。`unknown` 与缺席都不挂。
          BUDDY_BUSY_TAGS[model.busyLevel],
        ],
        editor: { kind: 'numeric', call: ['workbuddySetModelParams', model.id] },
      })),
    }] }
  },
  channel(state) {
    const { enabled, accounts } = state.workbuddy
    const connected = accounts.some(account => account.signedIn && account.enabled !== false)
    return [
      { id: 'models', name: '模型提供方', providerSwitch: true,
        enabled: state.workbuddyReady ? enabled === true : undefined,
        toggle: ['workbuddySetEnabled', enabled !== true] },
      { id: 'login', name: '浏览器授权', tags: [[connected ? '已连接' : '待连接', connected ? 'success' : undefined]],
        actions: [{ label: '管理账号', panel: 'accounts' }] },
    ]
  },
}

function createWorkBuddyActions({ getState, isDisposed, hasSnapshots, request, publish, mutate, loadManaged, loginUrlTimers, persistCards }) {
  let activeLogin = null
  const saveModels = (method, payload, message) => mutate(method, payload, { refresh: false, message, result(value) {
    const state = getState()
    if (state.provider === workbuddy.id && Array.isArray(value?.models)) {
      publish({ workbuddy: { ...state.workbuddy, models: workbuddyModelsFrom(value.models), modelSource: value.source || state.workbuddy.modelSource } })
    }
  } })
  return {
    workbuddySetEnabled(enabled) {
      if (typeof enabled !== 'boolean') return Promise.resolve(false)
      return mutate('workbuddy.setEnabled', { provider: workbuddy.id, enabled }, {
        refresh: false,
        progress: enabled ? '正在启用 WorkBuddy…' : '正在关闭 WorkBuddy…',
        message: enabled ? 'WorkBuddy 模型提供方已启用。' : 'WorkBuddy 模型提供方已关闭。',
        result(value) {
          if (isDisposed() || typeof value?.enabled !== 'boolean') return
          publish({ workbuddy: { ...getState().workbuddy, enabled: value.enabled } })
          persistCards?.()
        },
      })
    },
    workbuddySetModelEnabled(modelId, enabled) {
      return saveModels('workbuddy.setModelEnabled', { modelId, enabled }, '模型开关已保存。')
    },
    workbuddySetModelParams(modelId, params) {
      return saveModels('workbuddy.setModelParams', { modelId, params }, '模型参数已保存。')
    },
    workbuddyResetModels() {
      return saveModels('workbuddy.resetModels', {}, '已恢复推荐模型。')
    },
    // WorkBuddy 动作：登录是长操作（主机轮询浏览器授权，最长约 5 分钟），
    // 复用 mutate 链路——busy 期间按钮禁用，完成后 load 自动重读快照。
    // 登录地址由主机的阻塞 login 生成、经快照 loginUrl 字段透出：登录 pending
    // 期间每 2 秒补读一次快照直到结算（authorize 首跳可能超过数秒，只补读
    // 固定两次会永远错过地址）；定时器统一登记，dispose 时清理。
    workbuddyCancelLogin() { activeLogin?.abort() },
    workbuddyLogin() {
      if (activeLogin || getState().loading) return Promise.resolve(false)
      const controller = new AbortController()
      activeLogin = controller
      const options = { blocking: false, progress: '正在准备 WorkBuddy 登录…',
        controller, message: value => value?.signedIn === true ? '已添加 WorkBuddy 账号。' : 'WorkBuddy 登录未完成，请重试。' }
      const login = mutate('workbuddy.login', {}, options)
      let polling = true, timer = null
      const fetchUrl = async () => {
        if (!polling || getState().provider !== workbuddy.id) return
        try {
          const value = await request('workbuddy.snapshot', { provider: workbuddy.id, ...(hasSnapshots() ? { localOnly: true } : {}) }, controller.signal)
          if (polling && value?.loginUrl && !isDisposed() && getState().provider === workbuddy.id) publish({ workbuddyLoginUrl: value.loginUrl })
        } catch { /* 地址读取失败不影响登录本身；下一轮补读或面板回退兜底。 */ }
      }
      const schedule = () => {
        if (!polling || isDisposed() || typeof setTimeout !== 'function' || typeof clearTimeout !== 'function') return
        timer = setTimeout(async () => {
          loginUrlTimers.delete(timer)
          timer = null
          await fetchUrl()
          schedule()
        }, 2000)
        loginUrlTimers.add(timer)
      }
      schedule()
      // 登录结束（成功/失败/取消）后停止补读并清掉地址，避免旧地址复活。
      return login.finally(() => {
        polling = false
        controller.abort()
        activeLogin = null
        if (timer !== null) { clearTimeout(timer); loginUrlTimers.delete(timer) }
        if (!isDisposed() && getState().provider === workbuddy.id) publish({ workbuddyLoginUrl: null })
      })
    },
    // 退出/签到都按账号 id 操作：WorkBuddy 是自管多账号，没有「当前账号」概念。
    workbuddyLogout(accountId) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      return mutate('workbuddy.logout', { accountId }, { message: '已退出该 WorkBuddy 账号。' })
    },
    /**
     * 账号开关：停用后该账号不参与选号与 429 轮换（凭据保留，重新启用即可用）。
     * WorkBuddy 每个账号的 DS-V4.1-Flash 额度用尽后上游回 429，此开关用于
     * 主动把耗尽的账号摘出轮换池。
     */
    workbuddySetAccountEnabled(accountId, enabled) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      if (typeof enabled !== 'boolean') return Promise.resolve(false)
      return mutate('workbuddy.setAccountEnabled', { accountId, enabled }, {
        message: enabled ? '已启用该 WorkBuddy 账号。' : '已停用该 WorkBuddy 账号（不再参与选号）。',
      })
    },
    /**
     * 账号设置（备注 + 参与自动选号）：与账号池 / 自管渠道的账号表单同一形状，
     * 让「管理」展开区在 WorkBuddy 也能改备注，而不是只有行内开关。
     */
    workbuddyUpdateAccount(accountId, nickname, enabled) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      if (typeof nickname !== 'string' || !nickname.trim() || [...nickname.trim()].length > 80) {
        publish({ notice: '请填写 1–80 个字的账号备注。' })
        return Promise.resolve(false)
      }
      return mutate('workbuddy.updateAccount', { accountId, patch: { nickname: nickname.trim(), enabled: enabled !== false } }, {
        refresh: false,
        scope: `account:${accountId}`,
        message: '账号设置已保存。',
        result(value) {
          publish({ workbuddy: { ...getState().workbuddy, accounts: getState().workbuddy.accounts.map(row => row.id === accountId
            ? { ...row, name: value?.name ?? nickname.trim(), enabled: value?.enabled !== false }
            : row) } })
        },
      })
    },
    workbuddyCheckin(accountId) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      return mutate('workbuddy.checkin', { accountId }, { refresh: false, progress: '正在签到领取当日积分…',
        // 签到摘要按主机契约 {outcome, credit, streak} 生成；outcome 枚举与
        // lib/workbuddy.js 的 CHECKIN_OUTCOMES 一致（claimed/done/inactive/
        // ineligible/failed），未知值不谎报成功。完成后重读快照刷新状态。
        message: value => {
          const outcome = text(value?.outcome, 40)
          const evidence = checkinEvidenceLabel(value?.pendingReason, outcome)
          if (evidence) return `${evidence}。`
          if (outcome === 'claimed') return `签到成功${typeof value?.credit === 'number' ? `，领取 ${value.credit} 积分` : ''}${typeof value?.streak === 'number' ? `，已连续 ${value.streak} 天` : ''}。`
          if (outcome === 'done') return '今日已签到。'
          if (outcome === 'inactive') return '今日签到活动未开启，暂无可领取积分。'
          if (outcome === 'ineligible') return '当前登录方式不支持签到。'
          if (outcome === 'failed') return '签到未完成。'
          if (outcome === 'pending') return '签到待确认。'
          return '签到结果未知，请刷新用量确认。'
        },
        async result(_value, provider) { if (getState().provider === provider) await loadManaged(workbuddy.id) } })
    },
  }
}

// ── src/client/providers/apikey.js ──
// API Key 渠道（Agnes、云知声）共用的设置页视图。
// 一个渠道 = 一份宿主快照（apikey.snapshot）：Key 状态、提供方开关、模型目录与可选用量。
// 视图分区：「模型」（目录、开关、参数）与「渠道」（提供方开关、API Key、用量）。
const EMPTY_APIKEY = Object.freeze({ hasApiKey: false, registerProvider: false, providerRegistered: false,
  catalogSource: 'fallback', catalogError: false, updatedAt: null, models: [], balance: null })


function apiQuotaRows(quota, consoleUrl, capabilities, balance, hasConsoleSession) {
  if (capabilities.freeTier && isFreeTierIdle(quota, balance)) {
    return [{
      id: 'console-quota', name: '账户额度', href: consoleUrl,
      meta: '免费用户（额度读取为 0）',
      tags: [['免费用户', 'info']],
    }]
  }
  if (!quota) return []
  // 有免费额度面的渠道只要有 API Key 余额，「未配置控制台会话」就不是需要提示的事。
  if (quota.status === 'needs-console' && capabilities.freeTier && balance && !balance.error) return []
  if (quota.status !== 'ready') return [{ id: 'console-quota', name: '控制台额度', href: consoleUrl,
    // 没有控制台会话入口的渠道（规格只给环境变量）不能写「未配置控制台会话」——界面上无处可配。
    meta: { 'needs-console': hasConsoleSession ? '未配置控制台会话' : '额度需在控制台查看',
      unavailable: '暂无额度数据', expired: '控制台会话已过期', error: '读取失败' }[quota.status] }]
  return [
    ...(quota.plan ? [{ id: 'console-plan', name: '当前套餐', href: consoleUrl, tags: [[quota.plan, 'info']] }] : []),
    ...quota.windows.map(row => ({ id: row.id, name: API_QUOTA_LABELS[row.id],
      meta: [apiQuotaValueText(row, true, capabilities), apiQuotaResetHint(row, quota.updatedAt)].filter(Boolean).join(' · '),
      metric: percentMetric(remainingFraction(row.remaining, row.limit)) })),
    ...(Array.isArray(quota.caps) ? quota.caps.map(cap => {
      const fmt = value => capabilities.creditMillions ? apiQuotaMillions(value) : displayNumber(value)
      // 控制台真池带 used/remaining 时展示「剩余 / 上限」与进度；只有上限时维持原样。
      const hasUsage = cap.remaining != null || cap.used != null
      const remaining = cap.remaining != null ? cap.remaining : cap.used != null ? Math.max(0, cap.limit - cap.used) : null
      const meta = hasUsage
        ? [`剩余 ${fmt(remaining)} / 上限 ${fmt(cap.limit)} Credits`, apiQuotaResetHint(cap, cap.observedAt ?? quota.updatedAt), cap.stale === true ? '显示上次读取' : ''].filter(Boolean).join(' · ')
        : `上限 ${fmt(cap.limit)} Credits${cap.sharePercent ? ` · 月度总额度的 ${cap.sharePercent}%` : ''}`
      return {
        id: `cap-${cap.id}`, name: cap.label || `${cap.modelId} 月度上限`,
        meta,
        ...(hasUsage ? { metric: percentMetric(remainingFraction(remaining, cap.limit)) } : {}),
        tags: [[hasUsage ? '专属池' : '上限', 'info']],
      }
    }) : []),
    ...(Array.isArray(quota.gifts) ? quota.gifts.map(row => ({ id: `gift-${row.modelId}`, name: `${row.modelId} 赠送额度`,
      meta: `${row.remaining === null ? `已用 ${displayNumber(row.used)}` : `剩余 ${displayNumber(row.remaining)}`}${row.limit === null ? '' : ` / ${displayNumber(row.limit)}`}${row.unit ? ` ${row.unit}` : ''}`,
      metric: percentMetric(remainingFraction(row.remaining, row.limit)) })) : []),
    ...(quota.balance === null ? [] : [{ id: 'console-balance', name: '控制台余额', meta: apikeyMoney(quota.balance, 'CNY') }]),
  ]
}

// 媒体诊断展示行（数据驱动，读宿主快照的 media 投影，不认识渠道名）：
// 列出已实现的媒体模型与目录来源；视频下载主机缺失的警告与配置指引在媒体许可行
// （panels-core 的 mediaAutomationRow）就地呈现，这里不重复，只补「可用模型」事实。
function apiKeyMediaRows(current) {
  const media = current?.media
  if (!media) return []
  const names = { audio: [], video: [] }
  for (const model of media.models ?? []) {
    if (model.modality === 'audio' || model.modality === 'video') names[model.modality].push(model.name || model.id)
  }
  const parts = []
  if (media.audio) parts.push(`语音：${names.audio.length ? names.audio.join('、') : '暂无可用模型'}`)
  if (media.video) parts.push(`视频：${names.video.length ? names.video.join('、') : '暂无可用模型'}`)
  if (!parts.length) return []
  return [{
    id: 'media-models', name: '媒体模型',
    meta: parts.join(' · '),
    tags: [
      media.catalogError && ['目录读取失败', 'warn'],
      media.catalogSource === 'fallback' && ['内置清单', 'info'],
      media.catalogSource === 'cached' && ['缓存目录', 'info'],
    ],
  }]
}

/**
 * 生成一个 API Key 渠道的设置页视图。
 *
 * `freeTier` / `preferCreditsWindows` 是**渠道能力声明**，让共享渲染层不必写
 * `id === 'agnes'`：
 * - `freeTier`：该渠道有「免费额度面」（额度恒为 0 是正常态，有 API Key 余额时
 *   余额优先显示），界面据此说「免费用户」而不是「读取失败」。
 * - `preferCreditsWindows`：该渠道同时下发 credits 与 requests 两类窗口时，
 *   以 credits 为主口径，requests 窗口不占主位。
 */
function apiKeyChannel({
  id, title = channelSpec(id)?.title ?? id, host,
  toolsLabel = '多模态能力工具',
  toolsMeta = '语音转写 · 语音合成 · 声音克隆 · 文档解析 · 信息抽取',
  toolsNeedGlobalImage = false,
  consoleMeta = '用于读取控制台额度',
  consoleFormHint = '',
  consoleFormGuide = '',
  // 手机转接登录的按钮与等待文案（能力驱动，默认通用）：转接画面里是官方登录页，
  // 登录方式（短信 / 扫码 / 密码）由官方页决定，共享层不假设具体方式。
  consoleRelayLabel = '官方页登录',
  consoleRelayMeta = '在画面中完成官方登录（短信 / 扫码等方式由官方页提供），验证后自动保存。',
  freeTier = channelSpec(id)?.capabilities.freeTier === true,
  preferCreditsWindows = channelSpec(id)?.capabilities.preferCreditsWindows === true,
  creditMillions = channelSpec(id)?.capabilities.creditMillions === true,
  showAllQuotaPools = channelSpec(id)?.capabilities.showAllQuotaPools === true,
  // 控制台会话的手机登录路径（能力声明，共享层不认识渠道名）：
  // proxy = 回环反代官方页收割 Set-Cookie（系统浏览器本人登录）。
  // relay = 跨域 SSO 留在本机浏览器，回环页只显示官方画面。
  consoleProxyLogin = channelSpec(id)?.capabilities.consoleProxyLogin === true,
  consoleRelayLogin = channelSpec(id)?.capabilities.consoleRelayLogin === true,
  metered = false,
  keyGuide,
}) {
  const entry = state => state.apikeys?.[id]
  // 能力声明打包一次：共享渲染层只看这些布尔，不认识渠道名。
  const capabilities = Object.freeze({ freeTier, preferCreditsWindows, creditMillions, showAllQuotaPools, consoleProxyLogin, consoleRelayLogin })
  const withEntry = (state, next) => ({ apikeys: { ...state.apikeys, [id]: next } })
  const provider = {
    id, title,
    // 能力声明统一走 `caps`：共享层（core.js 的 providerCaps / 额度药丸）只读
    // 声明，不必知道具体渠道名。与账号池与自管渠道的形状保持一致。
    caps: {
      freeTier, preferCreditsWindows, creditMillions, showAllQuotaPools,
      consoleProxyLogin, consoleRelayLogin,
      ...(channelSpec(id)?.capabilities.decision === true ? { decision: true } : {}),
      // 有独立的模型设置文件（`<id>-models.json`）→ 消费「默认输出上限」设置。
      defaultMaxOutput: true,
      // 媒体能力从渠道规格透传（纯数据）：共享层只读 caps.media 的布尔位。
      // 规格未声明时不写该键；保存 Key / 启用提供方都不会自动授权付费媒体。
      ...(mediaCapsOf(id) ? { media: mediaCapsOf(id) } : {}),
    },
    panelIds: ['models', 'advanced'],
    rpcMethods: APIKEY_METHODS,
    createActions: context => createApiKeyActions(provider, context),
    snapshot: {
      methods: ['apikey.snapshot'],
      keep: ['apikeys'],
      entryOf: entry,
      ready: state => entry(state)?.ready === true,
      failed: state => entry(state)?.error === true,
      readFailed: state => withEntry(state, { ...(entry(state) ?? EMPTY_APIKEY), ready: entry(state)?.ready === true, stale: true, error: true }),
      fromRead([value], state) {
        const snapshot = apikeySnapshotFrom(value)
        return withEntry(state, { ...snapshot, ready: true, stale: value?.snapshot?.stale === true || snapshot.catalogError, error: false })
      },
      apply(get, state) {
        const found = get('apikey.snapshot')
        if (!found) return {}
        const selected = state.provider === id
        if (!found.value) {
          return { ...withEntry(state, { ...(entry(state) ?? EMPTY_APIKEY), ready: entry(state)?.ready === true, stale: found.stale === true, error: found.stale === true }),
            ...(selected && found.stale ? { loading: false } : {}) }
        }
        const snapshot = apikeySnapshotFrom(found.value)
        return { ...withEntry(state, { ...snapshot, ready: true, stale: found.stale === true || snapshot.catalogError, error: false }),
          ...(selected ? { loading: false } : {}) }
      },
    },
    statusFrom(state) {
      const current = entry(state)
      if (!current?.ready) return null
      const label = !current.hasApiKey ? '待配置 Key' : !current.registerProvider ? '渠道已关闭'
        : current.providerRegistered ? '渠道运行中' : '待注册'
      return {
        closed: !current.registerProvider, accounts: current.hasApiKey ? 1 : 0,
        // 关闭态必须落在卡片文字上：只靠圆点颜色，色觉障碍与读屏都读不到「已关闭」。
        cardMeta: current.hasApiKey && !current.registerProvider ? `已关闭 · ${current.models.length} 模型`
          : `${current.hasApiKey ? 'Key 已配置' : '待配置 Key'} · ${current.models.length} 模型`,
        models: current.models.length, label,
        tone: current.hasApiKey && current.providerRegistered ? 'success' : 'warn',
      }
    },
    models(state) {
      const current = entry(state)
      return { groups: [{
        id,
        source: current?.catalogSource === 'remote' ? 'remote' : current?.catalogSource === 'cached' ? 'cached'
          : current?.hasApiKey && current.catalogSource === 'fallback' ? 'fallback' : undefined,
        hint: current && !current.hasApiKey ? { label: '配置 API Key', panel: 'advanced', open: 'key' } : undefined,
        actions: current?.hasApiKey ? [
          { label: '刷新目录', call: ['refreshProviderModels', id] },
          { label: '恢复推荐', call: [id + 'ResetModels'], disabled: !current.models.length, title: current.models.length ? undefined : '当前没有可恢复的模型。' },
        ] : [],
        rows: (current?.models ?? []).map(model => ({
          ...model, key: modelKey(id, model.id),
          toggle: [id + 'SetModelEnabled', model.id, !model.enabled],
           defaults: baseModelSummary(model),
          tags: [
            model.free && ['免费', 'success'],
            model.paidOnly && ['需付费', 'info', '仅付费余额或 Agent Plan 订阅可用，免费账号不可调用。'],
            !model.free && model.rate && [model.rate.label, model.rate.tone === 'warning' ? 'warn' : model.rate.tone],
          ],
          editor: { kind: 'numeric', call: [id + 'SetModelParams', model.id] },
        })),
      }] }
    },
    channel(state) {
      const current = entry(state)
      const usage = current?.balance
      const signingIn = state.pending?.[`console-login:${id}`] === true
      const mobileRelay = consoleRelayLogin && isMobileClient()
      return [
        { id: 'models', name: '模型提供方',
          enabled: current?.hasApiKey ? current.registerProvider : undefined,
          toggle: [id + 'SetEnabled', !current?.registerProvider],
          tags: [current && !current.hasApiKey && ['先配置 API Key', 'warn'],
            current?.registerProvider && current.hasApiKey && !current.providerRegistered && ['待注册', 'warn']] },
        { id: 'key', name: metered ? '普通 API Key' : 'API Key', meta: metered ? `${host} · 按量计费，不使用套餐额度` : host,
          tags: [[current?.hasApiKey ? '已配置' : '待配置', current?.hasApiKey ? 'success' : undefined]],
          form: { kind: 'key', call: [id + 'SetKey'], guide: keyGuide } },
        // 多模态能力工具（语音转写/合成/克隆、文档解析/抽取）：独立开关，
        // 与模型提供方互不影响；需要 Key 才能注册。
        ...(current?.toolsSupported ? [{
          id: 'tools', name: toolsLabel,
          meta: toolsMeta,
          enabled: current.hasApiKey ? current.toolsEnabled : undefined,
          toggle: [id + 'SetToolsEnabled', !current?.toolsEnabled],
          tags: [current && !current.hasApiKey && ['先配置 API Key', 'warn'],
            current?.toolsEnabled && !current.toolsRegistered && ['待注册', 'warn'],
            // 统一生图工具还要全局「图像生成」开着才注册：渠道侧注册成功也白搭，必须就地说明。
            current?.toolsEnabled && toolsNeedGlobalImage && state.automation?.config?.imageGeneration !== true
              && ['全局图像生成未开启', 'warn']],
        }] : []),
        // 媒体诊断（可选）：已实现的媒体模型与目录来源。字段缺席时不渲染（旧宿主兼容）。
        ...apiKeyMediaRows(current),
        // 控制台会话：额度读取的凭据。桌面端支持浏览器自动收割；手机或无头环境可直接打开控制台并粘贴 Cookie / cURL / AK:SK。
        ...(current && 'hasConsoleSession' in current ? [{
          id: 'console', name: '控制台会话',
          meta: signingIn ? mobileRelay ? consoleRelayMeta
            : '正在等待浏览器登录并验证额度。请停留在登录页面，验证完成后会自动保存。' : consoleMeta,
          tags: [[current.hasConsoleSession ? '已配置' : '待配置', current.hasConsoleSession ? 'success' : undefined]],
          actions: signingIn ? [
            { label: '取消登录', call: [id + 'CancelConsoleLogin'] },
            ...(current.consoleLoginUrl ? [{ label: '打开登录页', href: current.consoleLoginUrl }] : []),
            ...(current.consoleLoginUrl ? [{ label: '复制登录地址', call: [id + 'CopyConsoleLoginUrl'] }] : []),
          ] : [
            { label: current.hasConsoleSession ? '重新登录' : mobileRelay ? consoleRelayLabel : '浏览器登录', call: [id + 'ConsoleLogin'], primary: !current.hasConsoleSession },
            ...(current.consoleQuotaUrl ? [{ label: '打开控制台', href: current.consoleQuotaUrl }] : []),
            ...(current.hasConsoleSession ? [{ label: '清除会话', call: [id + 'ClearConsole'], danger: true, confirm: `clear-console:${id}` }] : []),
          ],
          form: { kind: 'console', call: [id + 'SetConsole'], disabled: signingIn, hint: consoleFormHint, guide: consoleFormGuide },
        }] : []),
        ...(current?.rateLimit?.until > Date.now() ? [{ id: 'rate-limit', name: '限速提醒',
          meta: { kind: 'cooldown', limit: current.rateLimit } }] : []),
        ...apiQuotaRows(current?.quota, current?.consoleQuotaUrl, capabilities, usage, !!current && 'hasConsoleSession' in current),
        ...(usage && current?.quota?.status !== 'ready' && !(capabilities.freeTier && isFreeTierIdle(current?.quota, usage)) ? [keyBillingRow(usage)] : []),
      ]
    },
  }
  return provider
}

/**
 * Key 直读账单行。
 *
 * 上游给了**可用余额**（`available`）时以可用金额为主，「已用 / 总额」只在真的推算得出来时留作明细；
 * 上游只给余额时 `used` 是 null —— 不填 0，不把「仅含余额」显示成「已用 0 元」。
 * 没有 `available` 读数的渠道（如 Agnes）保持原有「账户用量」形状不变。
 */
function keyBillingRow(usage) {
  if (usage.error) return { id: 'usage', name: '账户用量', tags: [['读取失败', 'warn']] }
  const available = Number.isFinite(usage.available) ? usage.available : null
  const used = Number.isFinite(usage.used) ? usage.used : null
  const limit = Number.isFinite(usage.limit) ? usage.limit : null
  const tags = [usage.unlimited && ['无限额度', 'info']]
  if (available === null) {
    return {
      id: 'usage', name: '账户用量',
      meta: `已用 ${apikeyMoney(used, usage.unit)}${limit !== null ? ` / ${apikeyMoney(limit, usage.unit)}` : ''}`,
      metric: limit !== null && limit > 0 && used !== null ? percentMetric(remainingFraction(Math.max(0, limit - used), limit)) : undefined,
      tags,
    }
  }
  // 比例一律是**剩余**比例：行名与文案按「可用 / 剩余」写，不再把剩余百分比挂在「已用」旁边。
  const fraction = limit !== null && limit > 0 ? remainingFraction(available, limit) : null
  return {
    id: 'usage', name: '账户余额',
    meta: [`可用 ${apikeyMoney(available, usage.unit)}`,
      fraction !== null ? `剩余 ${quotaPercentText(fraction)}` : '',
      used !== null ? `已用 ${apikeyMoney(used, usage.unit)}` : '',
      limit !== null ? `总额 ${apikeyMoney(limit, usage.unit)}` : ''].filter(Boolean).join(' · '),
    metric: fraction !== null ? percentMetric(fraction) : undefined,
    tags,
  }
}

function createApiKeyActions(provider, { getState, publish, mutate, request, persistCards }) {
  const id = provider.id, title = provider.title
  const consoleLoginControllers = new Map()
  const applyConsoleSession = value => {
    const state = getState(), current = state.apikeys?.[id]
    if (!current || typeof value?.hasConsoleSession !== 'boolean') return
    publish({ apikeys: { ...state.apikeys, [id]: { ...current, hasConsoleSession: value.hasConsoleSession, consoleLoginUrl: '', quota: null } } })
    persistCards?.() // 未采回新额度前重新打开设置页，也不能恢复旧账号的读数。
  }
  const patchModels = update => {
    const state = getState(), current = state.apikeys?.[id]
    if (state.provider !== id || !current) return
    publish({ apikeys: { ...state.apikeys, [id]: { ...current, models: update(current.models) } } })
  }
  const knownModel = modelId => typeof modelId === 'string' && getState().apikeys?.[id]?.models.some(model => model.id === modelId)
  const saveModel = (method, payload, message, result) => mutate(method, payload, { refresh: false, message, result })
  return {
    async [id + 'SetKey'](apiKey) {
      if (typeof apiKey !== 'string' || !apiKey.trim()) { publish({ notice: `请输入 ${title} API Key。` }); return false }
      // 与宿主同口径：trim 后仍含空白（粘贴夹带的空格/换行/全角空格）的 Key 必然鉴权失败，
      // 本地先拒并给出可操作提示，不发请求也不存坏 Key。
      if (/\s/.test(apiKey.trim())) { publish({ notice: `${title} API Key 含空格或换行，请检查粘贴内容后重试。` }); return false }
      const saved = await mutate('apikey.setKey', { apiKey }, { progress: `正在保存 ${title} API Key…`,
        message: result => result?.published === false && getState().apikeys?.[id]?.registerProvider
          ? `${title} API Key 已保存，模型提供方未能刷新。` : `${title} API Key 已保存。` })
      // 保存 Key 就是要用这个渠道：提供方仍是关闭状态时顺手启用。
      if (saved && getState().provider === id && getState().apikeys?.[id]?.registerProvider === false) {
        await mutate('apikey.setEnabled', { enabled: true }, { progress: `正在启用 ${title} 模型提供方…`, message: `${title} API Key 已保存，模型提供方已启用。` })
      }
      return saved
    },
    [id + 'SetEnabled'](enabled) {
      return mutate('apikey.setEnabled', { enabled: enabled === true }, {
        progress: enabled ? `正在启用 ${title} 模型提供方…` : `正在关闭 ${title} 模型提供方…`,
        message: enabled ? `${title} 模型提供方已启用。` : `${title} 模型提供方已关闭。` })
    },
    [id + 'SetModelEnabled'](modelId, enabled) {
      if (!knownModel(modelId) || typeof enabled !== 'boolean') return Promise.resolve(false)
      return saveModel('apikey.setModelEnabled', { modelId, enabled }, '模型显示设置已保存。', value => {
        if (value?.modelId !== modelId || typeof value?.enabled !== 'boolean') throw new Error('invalid model response')
        patchModels(models => models.map(model => model.id === modelId ? { ...model, enabled: value.enabled } : model))
      })
    },
    [id + 'SetModelParams'](modelId, params) {
      if (!knownModel(modelId)) return Promise.resolve(false)
      try { params = validatePlanParams(typeof params === 'object' && params !== null ? params : { maxTokens: params }) }
      catch { publish({ notice: '模型参数无效。' }); return Promise.resolve(false) }
      return saveModel('apikey.setModelParams', { modelId, params }, '模型参数已保存。', value => {
        if (value?.modelId !== modelId) throw new Error('invalid model response')
        patchModels(models => models.map(model => model.id === modelId ? { ...model, ...planModelFields({ ...model, ...value }) } : model))
      })
    },
    [id + 'ResetModels']() {
      return saveModel('apikey.resetModels', {}, '已恢复推荐模型。', value => {
        const enabled = new Set(value?.enabledModelIds)
        patchModels(models => models.map(model => ({ ...model, enabled: enabled.has(model.id) })))
      })
    },
    [id + 'SetToolsEnabled'](enabled) {
      return mutate('apikey.setToolsEnabled', { enabled: enabled === true }, {
        progress: enabled ? `正在启用 ${title} 能力工具…` : `正在关闭 ${title} 能力工具…`,
        message: enabled ? `${title} 能力工具已启用，对话中可直接调用。` : `${title} 能力工具已关闭。` })
    },
    [id + 'SetConsole'](cookie) {
      if (typeof cookie !== 'string' || !cookie.trim()) { publish({ notice: '请粘贴控制台 Cookie。' }); return Promise.resolve(false) }
      return mutate('apikey.setConsoleSession', { cookie }, { progress: '正在验证控制台会话…', message: `${title} 控制台会话已保存。`, result: applyConsoleSession })
    },
    [id + 'ClearConsole']() {
      return mutate('apikey.clearConsoleSession', {}, { progress: '正在清除控制台会话…', message: `${title} 控制台会话已清除。`, result: applyConsoleSession })
    },
    [id + 'ConsoleLogin']() {
      if (consoleLoginControllers.has(id)) return false
      const controller = new AbortController()
      consoleLoginControllers.set(id, controller)
      // 手机按能力选择：跨域 SSO 走转接画面；同源控制台走反代收割 Set-Cookie；
      // 桌面保持独立临时 Profile 浏览器收割。
      const relay = isMobileClient() && provider.caps.consoleRelayLogin === true
      const proxy = !relay && isMobileClient() && provider.caps.consoleProxyLogin === true
      const options = {
        scope: `console-login:${id}`, controller, refresh: false,
        blocking: false,
        progress: `正在打开 ${title} 控制台登录…`,
        message: value => value?.signedIn === true ? `${title} 控制台会话已保存，额度将自动读取。`
          : value?.manual === true ? `${title} 当前环境无法自动打开浏览器，请打开登录页后粘贴 Cookie。`
          : `${title} 登录未完成，请重试。`,
        result(value) {
          if (value?.signedIn === true) {
            applyConsoleSession(value)
          } else if (value?.manual === true && typeof value.consoleLoginUrl === 'string') {
            const state = getState(), current = state.apikeys?.[id]
            if (current) publish({ apikeys: { ...state.apikeys, [id]: { ...current, consoleLoginUrl: value.consoleLoginUrl } } })
          }
        },
      }
      const login = mutate('apikey.consoleLogin', relay ? { method: 'relay' } : proxy ? { method: 'proxy' } : {}, options)
      // 轮询快照拿登录地址（宿主 onUrl 写入），显示在控制台会话行；登录结束即停。
      // 与 managed 登录同款守卫：测试 VM 无 setTimeout 时跳过轮询（登录本身不受影响）。
      let polling = true
      let pollTimer = null
      const stopPolling = () => {
        polling = false
        if (pollTimer !== null) {
          globalThis.clearTimeout?.(pollTimer)
          pollTimer = null
        }
      }
      controller.signal.addEventListener?.('abort', stopPolling, { once: true })
      const poll = async () => {
        pollTimer = null
        if (!polling || getState().provider !== id) return
        try {
          const value = await request('apikey.snapshot', { provider: id, localOnly: true }, controller.signal)
          const url = typeof value?.consoleLoginUrl === 'string' ? value.consoleLoginUrl : ''
          if (polling && url && getState().provider === id) {
            const state = getState(), current = state.apikeys?.[id]
            if (current) publish({ apikeys: { ...state.apikeys, [id]: { ...current, consoleLoginUrl: url } } })
          }
        } catch {}
        if (polling && typeof setTimeout === 'function') pollTimer = setTimeout(poll, 1000)
      }
      if (typeof setTimeout === 'function') pollTimer = setTimeout(poll, 800)
      return login.finally(() => {
        stopPolling()
        controller.signal.removeEventListener?.('abort', stopPolling)
        if (consoleLoginControllers.get(id) === controller) consoleLoginControllers.delete(id)
      })
    },
    [id + 'CancelConsoleLogin']() {
      const controller = consoleLoginControllers.get(id)
      if (!controller || controller.signal.aborted) return false
      controller.abort()
      return true
    },
    // WebView 拦截/剪贴板受限时的可见兜底：复制回环登录地址到系统浏览器粘贴。
    async [id + 'CopyConsoleLoginUrl']() {
      const url = getState().apikeys?.[id]?.consoleLoginUrl
      if (!url) { publish({ notice: '登录地址尚未就绪，请稍后重试。' }); return false }
      try {
        await navigator.clipboard.writeText(url)
        publish({ notice: '登录地址已复制，请在系统浏览器地址栏粘贴打开。' })
        return true
      } catch {
        publish({ notice: '复制失败，请长按「打开登录页」复制链接。' })
        return false
      }
    },
  }
}

// ── src/client/providers/agnes.js ──
// Agnes 设置页视图。额度能力从 channel-specs 的同一份声明取得。
//
// freeTier：Agnes 给免费用户一个额度恒为 0 的账户面 —— 界面要说「免费用户
//   （额度读取为 0）」，而不是把 0 当成「读取失败」或「没有额度」；有 API Key
//   余额时优先显示余额，不去提示「未配置控制台会话」。
// preferCreditsWindows：该站同时下发 credits 与 requests 两类窗口，
//   credits 是主口径，requests 窗口不占主位。
const agnes = apiKeyChannel({
  id: 'agnes',
  host: 'api.agnes-ai.cn',
  toolsLabel: '图像生成与编辑',
  toolsMeta: '需同时开启「扩展功能 → 工具 → 图像生成」',
  toolsNeedGlobalImage: true,
})

// ── src/client/providers/unisound.js ──
const unisound = apiKeyChannel({
  id: 'unisound',
  host: 'maas-api.unisound.com',
  // 只读 U Plan 订阅接口（5 小时 / 每周积分与赠送额度）；按量余额走另一接口，
  // 当前入口不读取（官方文档：云知声只保留 U Plan 入口，不读取按量额度）。
  consoleMeta: '用于读取控制台额度（U Plan 积分与赠送额度）',
  consoleFormHint: '粘贴 maas.unisound.com 的 Cookie（含 JSESSIONID）或 cURL',
  consoleFormGuide: '登录 maas.unisound.com 后，复制任意 /manager/ 请求的 Cookie 头或整段 cURL（需含 JSESSIONID）粘贴。',
})

// ── src/client/providers/qianfan.js ──
const qianfan = apiKeyChannel({
  id: 'qianfan',
  host: 'qianfan.baidubce.com',
  consoleMeta: '用于读取千帆 Token Plan 个人版月度额度',
  consoleFormHint: '粘贴 console.bce.baidu.com 的 Cookie（含 BDUSS）或 cURL',
  consoleFormGuide: '登录千帆控制台后，复制 tokenPlanPersonal/resource 请求的 Cookie 头或整段 cURL（需含 BDUSS）粘贴。',
})

// ── src/client/providers/bailian.js ──
const bailian = apiKeyChannel({
  id: 'bailian',
  host: 'token-plan.cn-beijing.maas.aliyuncs.com',
  toolsLabel: '图像生成与编辑',
  toolsMeta: '需同时开启「扩展功能 → 工具 → 图像生成」',
  toolsNeedGlobalImage: true,
  consoleMeta: '用于读取百炼 Token Plan 个人版周期额度（支持阿里云 AK/SK 或 Cookie）',
  consoleFormHint: '粘贴 AccessKeyId:AccessKeySecret（或 AK 换行 SK），或百炼控制台 Cookie / cURL',
  consoleFormGuide: '手机/无桌面推荐粘贴阿里云 AccessKeyId:AccessKeySecret（网站复制的 AK 换行 SK 也支持），也可粘贴百炼控制台 Cookie 或 cURL。RAM 子账号需主账号授权，保存失败时会提示缺哪项权限。',
})

// ── src/client/providers/stepfun.js ──
const stepfun = apiKeyChannel({
  id: 'stepfun',
  host: 'api.stepfun.com',
  consoleMeta: '可选：补读 DeepSeek 专属额度池的已用 / 剩余（套餐总额度用 Key 直读，无需会话）',
  consoleFormHint: '粘贴 platform.stepfun.com 的 Oasis-Token、Cookie 或 cURL',
  consoleFormGuide: '登录 platform.stepfun.com/step-plan 后，复制请求头中的 Oasis-Token 值，或整段 Cookie / cURL 粘贴。',
})

// ── src/client/providers/antmaas.js ──
const antmaas = apiKeyChannel({
  id: 'antmaas',
  host: 'maas.antdigital.com',
  // 官方 FAQ 明确了最容易踩的坑：通用 `sk-xxxxx` Key 会被上游识别为按量付费请求，
  // 抵扣不了套餐额度还会照常出账单。所以这里必须提示用 Token Plan 页面的套餐专属 Key。
  keyGuide: '请粘贴控制台「管理 → Token Plan」页面获取的套餐专属 Key。不要填通用 sk- 开头的按量 Key：那会被上游按按量计费，套餐额度不抵扣且照常出账单。',
  consoleMeta: '用于读取控制台 Token Plan 的 Credit 余额、各套餐用量与到期时间',
  // 蚂蚁的官方登录是支付宝扫码：保留专属按钮与等待文案（共享层默认是通用措辞）。
  consoleRelayLabel: '扫码登录',
  consoleRelayMeta: '用支付宝扫描画面中的官方二维码完成登录，二维码太小可点「放大」，验证后自动保存。',
  consoleFormHint: '粘贴 maas.antdigital.com 控制台的 Cookie 或 cURL',
  consoleFormGuide: '登录 maas.antdigital.com 控制台后，复制任意控制台请求的 Cookie（需含 ALIPAYJSESSIONID 与 authorization），或整段 cURL 粘贴。',
})

// ── src/client/providers/bailu.js ──
const bailu = apiKeyChannel({
  id: 'bailu',
  host: 'bailucode.com/openapi/v1',
  metered: true,
  keyGuide: '登录 bailucode.com/api_platform 创建 API Key（sk- 开头），整串粘贴到此处。',
})

// ── src/client/providers/teleai.js ──
const teleai = apiKeyChannel({
  id: 'teleai',
  host: 'api-maas.teleai.com.cn/v1',
  metered: true,
  keyGuide: '登录 www.teleai.com.cn 开放平台创建 API Key（sk- 开头），整串粘贴到此处。',
})

// ── src/client/providers/codearts.js ──
const codeartsWindows = channelSpec('codearts').capabilities.quotaPriority
const codearts = managedChannel({
  id: 'codearts',
  authMethods: ['local', 'browser', 'credential'],
  credentialHint: '粘贴 JSON 凭据（含 accessKey、secretKey、securityToken）',
  checkin: true,
  extraCaps: {
    // 目录允许的输出高于默认调用预算（v2 网关 64K 硬上限）时，模型行标出「目录输出」。
    catalogOutputHint: true,
    // 签到查不到当日记录时，用「未查到今日签到记录」而不是通用的「活动未开启」
    //（CodeArts 的签到入口在活动页，未参加活动与查不到记录是两件事）。
    checkinLabels: { inactive: '未查到今日签到记录' },
    // 额度药丸要读模型目录：CodeArts 的窗口按「免费日额度 / 总积分包」分流，
    // 得先知道当前模型是免费还是付费，才能挑对窗口。
    quotaExtraResources: ['managed.models'],
    // 窗口的重置时刻在 CodeArts 语义上是「周期结束」，不是通用的「重置」。
    quotaWindow: { resetKind: 'cycleEnd' },
    // 目录确定模型归属后只显示匹配的池，否则分列账号两池。
    quotaAccount: {
      gateWindowsByModelFree: codeartsWindows.byModel, summaryMode: 'modelAmount', poolMode: 'sumAmounts',
      freeWindowName: codeartsWindows.daily, paidPrimaryWindowName: codeartsWindows.total,
      summaryEchoWindows: [codeartsWindows.total, codeartsWindows.daily],
    },
  },
})

// ── src/client/providers/qwenwork.js ──
// 千问办公（QwenWork）个人版自管多账号渠道视图。
// 登录走浏览器设备码授权；无签到、无任务。日钱包余额不等于登录赠分权益。
const qwenwork = managedChannel({
  id: 'qwenwork',
  authMethods: ['browser', 'credential'],
  credentialHint: '粘贴含 device_token / refresh_token 的 JSON 凭据（或直接粘贴 device token）',
  extraCaps: {
    quotaAccount: { summaryMode: 'amount', poolMode: 'sumAmounts', windowDetailsOnly: true },
    permanentPackageNames: ['长期积分'],
  },
})

// ── src/client/providers/minimax-code.js ──
// 国内 MiniMax Code 模型与账号。鉴权与模型调用对齐官方 mcode，由插件直接完成；不接受开放平台按量 Key。
function miniMaxAccountQuota(account, model = '') {
  const view = miniMaxQuotaView(account, model)
  // 没选模型时并列窗口并注明作用域；切换模型后不列无关窗口。辅助积分只在详情出现。
  const details = view.windows.map(w => ({ label: w.name, value: w.display, fraction: w.remaining === null ? null : w.remaining / 100,
    primary: true, reset: w.resetsAt || '', note: model ? '' : w.models.join(' / ') }))
  for (const { value, label, note } of view.creditDetails) {
    details.push({ label, value: quotaValue(value, '积分'), note, fraction: null, primary: false })
  }
  if (view.expiresAt) details.push({ label: '套餐到期', value: displayTime(view.expiresAt), primary: false, fraction: null })
  return { summary: view.summary, details }
}

const minimaxCode = managedChannel({
  id: 'minimax-code',
  authMethods: ['browser'],
  checkin: true,
  accountNotice: '模型提供方默认关闭；每日签到与模型设置相互独立。',
  accountSetup: '还没有账号。点「浏览器登录」，在官方页面注册或登录国内账号并确认授权。',
  extraCaps: {
    accountQuotaView: miniMaxAccountQuota,
    modelNotice: '赠送积分仅限 M3.1-Flash，已购积分适用全部模型。Go / Explore / Build：M3.1-Flash 用 5 小时及每周额度，M4 与 DeepSeek-Flash 仅每周；Scale 仅每周。',
    loginFailure: '登录未完成。请点「浏览器登录」，在官方页面重新授权。',
  },
  accountLinks: [
    { label: '打开官方 Agent', href: 'https://agent.minimax.cn/' },
    { label: '签到与积分说明', href: 'https://code.minimax.cn/docs/code/account/usage' },
    { label: '套餐用量规则', href: 'https://platform.minimax.cn/docs/m-plan/usage-rules.md' },
  ],
})

// ── src/client/providers/quwork.js ──
// 只展示当前账号可用且产品配置仍启用的模型。这个渠道没有内置兜底目录。
function quWorkEmptyCatalog({ accounts, modelSource }) {
  if (!accounts.length) return '添加 QuWork 账号后可读取模型目录。'
  const active = accounts.filter(account => account.enabled !== false)
  if (!active.length) return '所有账号已停用。启用账号后刷新目录。'
  if (!active.some(account => account.signedIn)) return '账号授权已失效。重新登录后刷新目录。'
  return modelSource === 'remote' ? '当前账号没有可用的 QuWork 模型。' : '未能读取 QuWork 模型目录，请重试。'
}

const quwork = managedChannel({
  id: 'quwork',
  authMethods: ['browser', 'sms'],
  checkin: true,
  accountSetup: '还没有 QuWork 账号。推荐「浏览器登录」：插件在 QuWork Chat 登录页起一个本机转接页，用系统浏览器全屏打开后完成滑块与登录，成功后自动接管账号。',
  extraCaps: {
    // 默认输出预算按上下文收口（如 DeepSeek 目录 384K、默认 128K），行内标出目录允许值。
    catalogOutputHint: true,
    loginFailure: '登录未完成。请在打开的 QuWork Chat 转接页里完成滑块与登录；人机验证持续失败时，可改用「短信登录」（同样从 Chat 登录页取码）。',
    // 限时、永久和订阅积分可能重叠。只有账户总积分可在账号间相加。
    quotaAccount: { summaryMode: 'amount', poolMode: 'sumAmounts', windowDetailsOnly: true },
    emptyCatalog: quWorkEmptyCatalog,
    websiteSms: {
      notice: '非官方接入，仅限本人获授权账号。UR 向 QuWork Chat（platform.quwork.cn）提交手机号、验证码和安装标识。未注册的手机号可能自动创建账号。',
      url: 'https://quwork.cn/chat/login',
      label: '打开 QuWork Chat 登录页',
      hint: '完成人机验证并获取登录短信。验证码只在 UR 提交一次，官网首页的短信可能无法使用。',
      terms: 'https://quwork.cn/terms',
      privacy: 'https://quwork.cn/privacy',
    },
    checkinActionNote: '请先前往 QuWork 官网完成微信确认。',
    checkinVerificationNotice: '领取每日积分需要微信确认。请前往 QuWork 官网完成确认后领取。',
    checkinHelpUrl: 'https://quwork.cn/',
  },
})

// ── src/client/providers/index.js ──
const raccoon = raccoonSettings(channelSpec('raccoon'))
// 按类型排布：Agent（账号池 + 自管多账号）在前，API（单 Key / Token Plan）在后。
const registeredProviders = [
  raccoon, raccoonPro, qodercn, trae, workbuddy, codearts, qwenwork, minimaxCode, quwork,
  sensenova, agnes, unisound, qianfan, bailian, stepfun, antmaas,
  ...[
    ['stepfun-api', 'api.stepfun.com/v1'], ['qianfan-api', 'qianfan.baidubce.com/v2'],
    ['bailian-api', '百炼北京工作空间'],
  ].map(([id, host]) => apiKeyChannel({
    id, host, metered: true,
    keyGuide: id === 'bailian-api' ? '请粘贴「北京工作空间 ID:普通 API Key」，例如 llm-…:sk-…，用于同时访问模型目录和推理。' : undefined,
  })),
  bailu,
  teleai,
].filter(provider => isRegisteredChannel(provider.id))
const PROVIDERS = Object.freeze(registeredProviders.filter(provider => channelSpec(provider.id).card !== false)
  .map(provider => provider.pack ? packSettings(provider) : provider))
const PROVIDER_GROUPS = Object.freeze([
  { id: 'agent', title: 'Agent', providers: Object.freeze(PROVIDERS.filter(p => AGENT_KINDS.includes(channelSpec(p.id)?.kind))) },
  { id: 'api', title: 'API', providers: Object.freeze(PROVIDERS.filter(p => !AGENT_KINDS.includes(channelSpec(p.id)?.kind))) },
].filter(group => group.providers.length > 0))
const PACK_PROVIDERS = Object.freeze(registeredProviders.filter(provider => provider.pack))
const PLAN_PROVIDER_ID = sensenova.id
const RACCOON_FAMILY = Object.freeze(raccoon.family.map(side => side.id))
const isRaccoonFamily = id => RACCOON_FAMILY.includes(id)
const providerById = id => PROVIDERS.find(provider => provider.id === id) ?? null
/**
 * 按 id 查**全部已注册**渠道（含 `card: false` 的、不作为卡片渲染的那些）。
 *
 * `providerById` 只查带卡片的 `PROVIDERS`，所以 `raccoon-pro` 这类家族成员查不到；
 * 需要读它的标题或能力声明时用本函数。注意返回的是渠道原始声明（未经 `packSettings`
 * 包装），只适合读身份与 `caps`。
 */
const registeredById = id => registeredProviders.find(provider => provider.id === id) ?? null
const modelProvidersOf = id => channelSpec(id)?.capabilities.models === false ? []
  : providerById(id)?.family?.map(side => side.id) ?? [id]

// ── src/client/context-pill.js ──
// 设置页和输入栏共用档位逻辑，外观与键盘交互沿用 OpenDesign CoRouter。
// CoRouter / KXY 的来源与原 MIT 许可见 lib/third-party-licenses/README.md。
// 会话快捷档位只读宿主快照，只写上下文，不覆盖同模型其它参数。
function pillKindFor(provider) {
  const spec = channelSpec(provider)
  if (!spec || spec.registered === false || spec.capabilities?.models === false) return null
  return KIND_RESOURCES[spec.kind] ? spec.kind : null
}

async function readContextPill(call, kind, provider, modelId, signal) {
  const resource = KIND_RESOURCES[kind]
  const readParams = async () => {
    if (!resource.params) return null
    const cached = await call(resource.params, { provider, snapshot: true }, signal)
    if (cached?.ok === true && cached.value?.snapshot?.at === null) {
      return call(resource.params, { provider }, signal)
    }
    return cached
  }
  const [catalog, params] = await Promise.all([
    call(resource.catalog, { provider, snapshot: true }, signal),
    readParams(),
  ])
  if (catalog?.ok !== true || (resource.params && params?.ok !== true)) throw new Error('模型参数读取失败')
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
  return { capacity, exact: options2.length ? options2 : null, tiers: exact === null ? undefined : providerCaps(provider)?.contextTiers,
    hints: row.contextOptionHints, reserve: modelTokenValue(reserve) ? reserve : null, override }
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
      const result = await call(KIND_RESOURCES[kind].setParams, {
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

function registerContextPill(ctx) {
  if (typeof ctx.inject !== 'function') return
  const call = createRouterTransport(ctx)
  ctx.inject(['modelDirectories'], scope => {
    scope.effect(() => scope.slots.inject('conversation.input.right', () => scope.slots.register({
      name: 'conversation.input.right', id: 'unified-router-context-tier', order: 8,
      inject: sessionId => ({ directory: scope.modelDirectories.directoryFor(sessionId).store, call, sessionId }),
    }, ContextTierPill)), 'unified-router: context tier pill')
  })
}

// ── src/client/store/quota.js ──
const quotaRoute = id => {
  const pool = familyOwnerOf(id)
  const provider = providerById(pool)
  if (!provider) return null
  // 额度形态直接用规格表的 `kind`，不再按渠道名推断。`type` 沿用界面既有词汇：
  // `apikey` → `api`、`workbuddy` → `buddy`，其余同名（资源表沿用这些键）。
  const kind = channelSpec(id)?.kind ?? channelSpec(pool)?.kind ?? 'managed'
  const type = kind === 'apikey' ? 'api' : kind === 'workbuddy' ? 'buddy' : kind
  // 家族成员（`raccoon-pro`）不在 `PROVIDERS` 里（没有卡片），标题要从全部注册渠道取。
  // `unifiedTitle`：统一模型模式下的标题（去掉「体验版」这类套餐后缀）。
  return { provider: pool, type, title: registeredById(id)?.title ?? provider.title,
    unifiedTitle: provider.caps?.unifiedTitle ?? '' }
}

const quotaResources = {
  pack: KIND_RESOURCES.pack.quotaResources,
  api: KIND_RESOURCES.apikey.quotaResources,
  buddy: KIND_RESOURCES.workbuddy.quotaResources,
  managed: KIND_RESOURCES.managed.quotaResources,
  plan: KIND_RESOURCES.plan.quotaResources,
}
function quotaResourceNames(provider, type) {
  const extra = providerCaps(provider)?.quotaExtraResources
  return [...new Set([...quotaResources[type], ...(Array.isArray(extra) ? extra : [])])]
}

// One poller per visible provider pool, shared by any mounted composer. The
// single-resource snapshot reads use the host cache and do not start collectors.
function createQuotaSnapshotStore(call, visible = globalThis.document, focus = globalThis.window) {
  const pools = new Map()
  return route => {
    if (pools.has(route.provider)) return pools.get(route.provider)
    let state = { loading: true, refreshing: false, failed: false, entries: {} }, running, timer, queuedRefresh = false
    const cursors = new Map()
    const listeners = new Set()
    const publish = patch => { state = { ...state, ...patch }; for (const notify of listeners) notify() }
    const read = (manual = false) => {
      if (!listeners.size || visible?.hidden || visible?.visibilityState === 'hidden') return
      if (running) { if (manual) queuedRefresh = true; return }
      const controller = new AbortController()
      running = controller
      if (manual) publish({ refreshing: true })
      const timeout = setTimeout(() => controller.abort(), 8_000)
      // 小浣熊家族额外读自动化配置（统一模型开关决定药丸显示全部账号还是按套餐分侧）。
      // automation.status 是全局资源（键为 `automation/automation.status`），
      // 请求的 provider 必须是 'automation'，不能跟渠道走。
      // 额外资源由渠道声明（如 CodeArts 要读模型目录挑免费/付费窗口、Raccoon 要读
      // 统一模型开关）。缺省就只读本形态的基础资源。
      const requested = quotaResourceNames(route.provider, route.type)
      void Promise.all(requested.map(async resource => {
        const provider = resource === 'automation.status' ? 'automation' : route.provider
        const reply = await call('settings.snapshot', {
          resource,
          provider,
          cursor: manual ? null : (cursors.get(resource) ?? null),
        }, controller.signal)
        if (reply?.ok !== true) throw new Error('读取失败')
        const raw = reply.value
        if (raw && typeof raw === 'object' && typeof raw.cursor === 'string' && Object.hasOwn(raw, 'entry')) {
          if (raw.entry === null) return { resource, cursor: raw.cursor, entry: state.entries[resource] ?? null }
          return { resource, cursor: raw.cursor, entry: raw.entry && typeof raw.entry === 'object' ? raw.entry : null }
        }
        return { resource, cursor: null, entry: raw && typeof raw === 'object' ? raw : null }
      })).then(items => {
        if (running === controller && !controller.signal.aborted) {
          for (const item of items) if (item.cursor !== null) cursors.set(item.resource, item.cursor)
          publish({ loading: false, failed: false, entries: Object.fromEntries(items.map(item => [item.resource, item.entry])) })
        }
      }, () => {
        if (running === controller) publish({ loading: false, failed: true })
      }).finally(() => {
        clearTimeout(timeout)
        if (running === controller) {
          running = null
          if (state.refreshing || controller.signal.aborted) publish({ refreshing: false,
            ...(controller.signal.aborted ? { loading: false, failed: true } : {}) })
        }
        if (queuedRefresh && !controller.signal.aborted) {
          queuedRefresh = false
          void read(true)
        }
      })
    }
    const refresh = () => read()
    const store = {
      getSnapshot: () => state,
      refresh: () => read(true),
      subscribe(notify) {
        listeners.add(notify)
        if (listeners.size === 1) {
          visible?.addEventListener?.('visibilitychange', refresh)
          focus?.addEventListener?.('focus', refresh)
          timer = setInterval(refresh, 5_000)
          refresh()
        }
        return () => {
          listeners.delete(notify)
          if (listeners.size) return
          visible?.removeEventListener?.('visibilitychange', refresh)
          focus?.removeEventListener?.('focus', refresh)
          clearInterval(timer)
          const controller = running
          running = null
          controller?.abort()
          if (state.refreshing) publish({ refreshing: false })
        }
      },
    }
    pools.set(route.provider, store)
    return store
  }
}

/**
 * 额度窗口的统一渲染入口已移到 core.js：设置页账号详情与输入栏药丸共用
 * 同一套 remaining / limit / unit / fraction / reset 规则。
 */

function quotaShortWindowLabel(label) {
  const tail = String(label || '').split(' · ').at(-1).trim()
  if (/^(?:周积分|周额度|每周额度|每周请求数|本周)$/.test(tail)) return '周'
  if (/^7\s*天积分$/.test(tail)) return '7 天'
  if (/^5\s*小时(?:积分|\s*Credits|请求数|额度)?$/i.test(tail)) return '5 小时'
  if (/^(?:月度\s*Credits|月度\s*Token|月度额度|月额度|本月)$/i.test(tail)) return '月度'
  return tail.replace(/(?:积分|额度|请求数|\s*Credits|\s*Token)$/i, '').trim() || tail
}

function quotaAccountSummary(row) {
  const primaryMetrics = (row?.details ?? []).filter(item => item.primary !== false && Number.isFinite(item.fraction))
  const amountMode = row?.summaryMode === 'amount' && Number.isFinite(row?.amount)
  const tight = amountMode ? (Number.isFinite(row?.toneFraction) ? row.toneFraction : null)
    : primaryMetrics.length ? Math.min(...primaryMetrics.map(item => item.fraction)) : null
  const amount = Number.isFinite(row?.amount)
    ? row.money ? apikeyMoney(row.amount, 'CNY') : quotaValue(row.amount, row.unit)
    : ''
  const summary = row?.scopedSummary || (amountMode && amount ? amount : tight !== null ? quotaPercent(tight) : amount || row?.windowReading || row?.empty || row?.plan || '')
  const metrics = amountMode
    ? Number.isFinite(row?.toneFraction) ? [{ label: row?.amountLabel ?? '积分', fraction: row.toneFraction }] : []
    : primaryMetrics.slice(0, 3).map(item => item.fractionLabel ? { ...item, label: item.fractionLabel } : item)
  const windowSummary = primaryMetrics.length > 1
    ? primaryMetrics.map(item => `${quotaShortWindowLabel(item.label)} ${quotaPercent(item.fraction)}`).join(' · ')
    : ''
  const tone = tight ?? (Number.isFinite(row?.toneFraction) ? row.toneFraction : null)
  return { tight, tone, summary, windowSummary, metrics }
}

function quotaPillData(id, type, snapshot, selection, viewedId, model) {
  const owner = familyOwnerOf(id)
  // 旧版数组只在这里兼容。新快照用资源名，增加或重排额外资源不改变消费语义。
  const entries = Array.isArray(snapshot.entries)
    ? Object.fromEntries(quotaResourceNames(owner, type).map((name, i) => [name, snapshot.entries[i]])) : snapshot.entries
  const first = entries[quotaResources[type][0]], second = entries['credits.balances']
  let rows = [], empty = ''
  // 渠道能力声明读一次，后面所有渠道差异都从这里取。
  const caps = providerCaps(id)
  // 家族成员代表哪一侧（`free` / `pro`）：账号按 plan 分流用。
  const familySide = caps?.familySide ?? null
  // 统一模型模式下小浣熊药丸展示全部账号（服务账号可能是任意套餐）；
  // 订阅面（raccoon-pro）只服务旧会话，保持按套餐过滤。判据与宿主共用
  // `unifiedModelsMode`（宿主允许 + 用户开启）：共用模式（允许名单为空）下旧开关
  // 残留不得把订阅积分混进免费面。
  const unified = caps?.unifiedModels === true && unifiedModelsMode(entries['automation.status']?.value, owner) === true
  if (type === 'pack') {
    const balances = new Map(balancesFrom(second?.value).map(row => [row.accountId, row]))
    rows = accountsFrom(first?.value, owner)
      .filter(account => account.enabled && (!familySide || unified || (account.plan === 'pro') === (familySide === 'pro')))
      .map(account => {
        const bal = balances.get(account.id)
        const packages = bal?.packages ?? []
        const shownPackages = displayCreditPackages(packages)
        return { id: account.id, label: account.nickname, at: bal?.updatedAt, stale: bal?.stale,
          // 订阅类型文案优先（TRAE 的 Free/Pro/…）；Raccoon 家族回落到 plan 枚举映射。
          plan: unified ? '' : (account.planLabel || (account.plan === 'free' ? '体验版' : account.plan === 'pro' ? '订阅' : '')),
          amount: bal?.total ?? null, unit: '积分', summaryMode: 'amount', packages, details: shownPackages.map(pkg => ({
            label: pkg.name || '额度包', value: pkg.unlimited ? '无限' : pkg.remaining === null ? '' : quotaValue(pkg.remaining, pkg.unit),
            // 已失效或已用完的包不显示到期时间。
            expires: pkg.active === false || pkg.exhausted ? null : pkg.expiresAt,
            note: pkg.active === false ? '已失效' : pkg.exhausted ? '已用完' : '',
          })) }
      })
  } else if (type === 'plan') {
    const quota = first?.value?.quota
    const pools = senseNovaQuotaPools(quota, model)
    const details = pools.flatMap((pool, poolIndex) => senseNovaQuotaDetails(pool).map(detail => pools.length === 1 ? detail : {
      ...detail, label: `${pool.name || '积分池'} · ${detail.label}`, ...(poolIndex > 0 ? { primary: false } : {}),
    }))
    if (details.length) rows = [{ id, label: pools.length === 1 ? pools[0].name || '积分池' : '积分池', plan: quota.plan,
      at: quota.updatedAt, amount: null, details }]
    else empty = senseNovaQuotaStatus[quota?.status] || (quota?.status === 'ready' && !pools.length ? '当前模型没有匹配的积分池' : '')
  } else if (type === 'api') {
    const quota = projectApiKeyQuota(first?.value?.quota)
    const balance = apikeyBalanceFrom(first?.value?.balance)
    // Key 账单是该渠道**声明**的能力（规格带 `balance` 配方），与「有免费档」无关：
    // 按量渠道没有控制台额度时，Key 直读的账单与读取失败都要如实显示。
    const keyBilling = channelSpec(id)?.capabilities?.keyBilling === true
    if (caps?.freeTier && isFreeTierIdle(quota, balance)) {
      rows = [{
        id, label: '账户状态', plan: '免费用户', amount: null,
        at: quota?.updatedAt ?? balance?.updatedAt ?? first?.value?.updatedAt ?? null,
        details: [{ label: '账户类型', value: '免费用户', note: '额度读取为 0', fraction: null, primary: false, meter: false }],
      }]
    } else if (quota?.status === 'ready') {
      const quotaGifts = caps?.showAllQuotaPools ? quota.gifts ?? [] : (quota.gifts ?? []).filter(row => row.modelId === model)
      const quotaCaps = caps?.showAllQuotaPools ? quota.caps ?? [] : (quota.caps ?? []).filter(cap => cap.modelId === model)
      rows = [{ id, label: '账户额度', plan: quota.plan, amount: quota.balance, money: true, summaryMode: quota.balance !== null ? 'amount' : 'tightestPercent', at: quota.updatedAt,
        details: [
          ...quota.windows.map(row => ({ label: API_QUOTA_LABELS[row.id], fraction: remainingFraction(row.remaining, row.limit),
              note: apiQuotaResetHint(row, quota.updatedAt),
              primary: !caps?.preferCreditsWindows || !row.id.endsWith('-requests') || !quota.windows.some(item => item.id.endsWith('-credits') && item.limit > 0),
              value: apiQuotaValueText(row, false, caps?.creditMillions ? { ...caps, creditDetail: true } : caps) })),
          ...quotaGifts.map(row => ({ label: '模型赠送额度', primary: false,
            value: row.remaining === null ? `已用 ${quotaValue(row.used, row.unit)}` : quotaValue(row.remaining, row.unit) })),
          // 默认只列当前模型的专属池；声明 showAllQuotaPools 的渠道（Step Plan）
          // 把全部池平铺，真实余量统一参与摘要，只有推算上限时作为非主行展示。
          ...quotaCaps.map(cap => {
            const measured = cap.remaining != null || cap.used != null
            const row = { remaining: cap.remaining ?? null, used: cap.used ?? null, limit: cap.limit }
            return measured
              ? { label: cap.label || '模型专属额度', fraction: remainingFraction(row.remaining, row.limit), primary: true,
                note: [apiQuotaResetHint(cap, cap.observedAt ?? quota.updatedAt), cap.stale === true ? '显示上次读取' : ''].filter(Boolean).join(' · '),
                value: apiQuotaValueText(row, false, caps?.creditMillions ? { ...caps, creditDetail: true } : caps) }
              : { label: cap.label || '模型月度上限', primary: false, meter: false, fraction: null,
                value: `上限 ${displayNumber(cap.limit)}${cap.sharePercent ? ` · 月度总额度的 ${cap.sharePercent}%` : ''}` }
          }),
        ] }]
    } else if (keyBilling && balance && !balance.error) {
      const available = Number.isFinite(balance.available) ? balance.available : null
      const used = Number.isFinite(balance.used) ? balance.used : null
      const limit = Number.isFinite(balance.limit) ? balance.limit : null
      if (available !== null) {
        // 上游直读了**可用余额**：以可用金额为主，「已用 / 总额」只在真的推算得出来时留作明细。
        // 上游只给余额时 `used` 是 null —— 不填 0、不把余额读成「已用 0 元」。
        const fraction = limit !== null && limit > 0 ? remainingFraction(available, limit) : null
        rows = [{
          id, label: '账户余额', plan: balance.unlimited ? '无限额度' : '', amount: available, money: balance.unit === 'CNY',
          amountLabel: '可用余额', summaryMode: 'amount', toneFraction: fraction,
          at: balance.updatedAt ?? first?.value?.updatedAt ?? null,
          details: [
            // 带比例的明细必须叫「剩余」：旧实现把剩余比例挂在「已用额度」上，药丸提示与读屏标签都反了。
            ...(fraction !== null ? [{ label: '剩余额度', fraction, primary: true, meter: true,
              value: `${apikeyMoney(available, balance.unit)}${limit !== null ? ` / ${apikeyMoney(limit, balance.unit)}` : ''}` }] : []),
            ...(used !== null ? [{ label: '已用额度', primary: false, meter: false, fraction: null, value: apikeyMoney(used, balance.unit) }] : []),
            ...(limit !== null && fraction === null ? [{ label: '总额度', primary: false, meter: false, fraction: null, value: apikeyMoney(limit, balance.unit) }] : []),
          ],
        }]
      } else {
        const fraction = limit !== null && limit > 0 && used !== null
          ? remainingFraction(Math.max(0, limit - used), limit) : null
        rows = [{
          id, label: '账户用量', plan: balance.unlimited ? '无限额度' : '', amount: null,
          at: balance.updatedAt ?? first?.value?.updatedAt ?? null,
          details: [{
            label: '已用额度', fractionLabel: '剩余额度', fraction, primary: fraction !== null, meter: fraction !== null,
            value: `${apikeyMoney(used, balance.unit)}${limit !== null ? ` / ${apikeyMoney(limit, balance.unit)}` : ''}`,
          }],
        }]
      }
    } else if (keyBilling && balance?.error === true) empty = '读取失败'
    else empty = { 'needs-console': '未配置控制台会话', expired: '控制台会话已过期', error: '读取失败' }[quota?.status] ?? ''
  } else {
    const project = type === 'buddy' ? workbuddyAccountFrom : managedAccountFrom
    const noQuotaQuery = channelSpec(id)?.capabilities?.quota === false
    const raw = Array.isArray(first?.value?.accounts) ? first.value.accounts : []
    const catalog = entries['managed.models']?.value?.models
    // 没有模型计费分类时仅展示账号各池详情，避免将付费余额归给免费模型。
    const accountStyle = caps?.quotaAccount ?? {}
    const gateByModel = accountStyle.gateWindowsByModelFree === true
    const freeWindowName = accountStyle.freeWindowName
    const gatedModel = gateByModel && Array.isArray(catalog) ? catalog.find(row => row?.id === model) : null
    const modelUnknown = gateByModel && model && typeof gatedModel?.free !== 'boolean'
    rows = raw.slice(0, 8).map(row => project(row, id)).filter(account => account?.signedIn && account.enabled !== false).map(account => {
      const scoped = caps?.accountQuotaView?.(account, model)
      if (scoped) return { id: account.id, label: account.name, plan: account.plan, at: account.updatedAt, stale: Boolean(account.error),
        amount: null, scopedSummary: scoped.summary, details: scoped.details }
      if (modelUnknown) {
        const details = accountQuotaPools(account, freeWindowName, accountStyle.paidPrimaryWindowName)
          .map(w => ({ ...quotaWindow(w, caps), primary: false }))
        return { id: account.id, label: account.name, plan: account.plan, at: account.updatedAt, stale: !!account.error,
          amount: null, scopedSummary: details.length ? '账号额度' : '', details }
      }
      const windows = account.windows.filter(window => !model || (!window.models?.length || window.models.includes(model)) && !window.notModels?.includes(model))
        .filter(window => !gatedModel || !freeWindowName || (window.name === freeWindowName) === (gatedModel.free === true))
      const wbCredits = type === 'buddy' ? workbuddyAccountCredits(windows) : null
      // WorkBuddy 的 Credits / Extra credits 是 Total credits 的**组成部分**（Total = 两者之和），
      // 三条并列只会把同一个数说三遍：参考窗口（`aside`）不再单独成条，详情只留 `workbuddyAccountCredits`
      // 选中的那几条 + 非参考窗口（比例窗口等仍然是独立额度）。
      const shownWindows = (wbCredits?.selected?.length
        ? windows.filter(window => wbCredits.selected.includes(window) || window.aside !== true)
        : windows).filter(window => accountStyle.windowDetailsOnly || !isBalanceEchoWindow(window, account.balance))
      const details = shownWindows.map(window => quotaWindow(window, caps, noQuotaQuery))
      // `windowsAsCredits`：窗口本身就是积分包（没有独立的 packages 数组），
      // 因此不占详情主位、金额按窗口求和、packages 直接用窗口列表。
      const windowsAsCredits = accountStyle.windowsAsCredits === true
      if (windowsAsCredits || wbCredits || accountStyle.windowDetailsOnly) for (const detail of details) detail.primary = false
      if (gatedModel && !gatedModel.free && accountStyle.paidPrimaryWindowName) {
        for (const detail of details) detail.primary = detail.label === accountStyle.paidPrimaryWindowName
      }
      const pkgBalances = windows.map(windowRemainingAmount).filter(value => Number.isFinite(value))
      const derivedAmount = wbCredits?.amount ?? account.balance ?? (windowsAsCredits && pkgBalances.length ? pkgBalances.reduce((a, b) => a + b, 0) : null)
      const summaryMode = accountStyle.summaryMode === 'modelAmount'
        ? (gatedModel?.free === false ? 'amount' : 'tightestPercent')
        : accountStyle.summaryMode ?? 'tightestPercent'
      const amount = gatedModel?.free ? null : derivedAmount
      const windowReading = noQuotaQuery ? details.find(item => item.value)?.value || '' : ''
      return { id: account.id, label: account.name, plan: account.planLabel || account.plan,
        amount, summaryMode, windowReading, empty: noQuotaQuery && amount === null && !windowReading ? '不提供额度查询' : '',
        toneFraction: wbCredits?.fraction ?? null,
        packages: windowsAsCredits ? windows : (wbCredits?.packages ?? []),
        unit: wbCredits?.unit || account.unit || '积分', at: account.updatedAt, stale: Boolean(account.error), details }
    })
    if (noQuotaQuery && rows.length && rows.every(row => row.empty)) empty = '不提供额度查询'
  }
  const serving = type !== 'api' && selection?.accountId ? rows.find(row => row.id === selection.accountId) ?? null : null
  const primary = serving ?? (rows.length === 1 ? rows[0] : null)
  const viewed = rows.find(row => row.id === viewedId) ?? serving ?? rows[0] ?? null
  const accountMetrics = new Map(rows.map(row => [row, quotaAccountSummary(row)]))
  const isCreditPool = type === 'pack' || caps?.quotaAccount?.poolMode === 'sumAmounts'
    || caps?.quotaAccount?.windowsAsCredits === true
    || (type === 'buddy' && rows.some(row => Number.isFinite(row.amount)))
  const pool = isCreditPool ? summarizePoolCredits(rows, id) : null
  const showPoolTrigger = !serving && pool?.known && (rows.length > 1 || (type === 'pack' && pool.hasPackages))
  const showPoolPopover = !serving && pool?.known && (rows.length > 1 || (isCreditPool && pool.hasPackages))
  const pill = showPoolTrigger
    ? { summary: quotaValue(pool.total, pool.unit), windowSummary: '', tight: null, tone: null, metrics: [] }
    : (accountMetrics.get(primary) ?? { summary: rows.length > 1 ? empty || `${rows.length} 个账号` : '', windowSummary: '', tight: null, tone: null, metrics: [] })
  const staleSource = snapshot.failed || Object.values(entries).some(entry => entry?.stale)
  const staleOf = row => !!(staleSource || (row ? row.stale : rows.some(item => item.stale)))
  const viewedAt = Number.isFinite(viewed?.at) && viewed.at > 0 && viewed.at <= Date.now() ? viewed.at : null
  const poolRows = rows.filter(row => Number.isFinite(row.amount))
  const now = Date.now()
  const poolTimes = poolRows.map(row => row.at)
  const poolAt = poolTimes.length && poolTimes.every(value => Number.isFinite(value) && value > 0 && value <= now)
    ? Math.min(...poolTimes) : null
  const at = showPoolTrigger ? poolAt : viewedAt
  return { rows, serving, viewed, pool, showPool: showPoolPopover, accountMetrics, ...pill, at,
    stale: staleOf(primary), detailStale: staleOf(viewed),
    // 统一模型模式下标题去掉套餐后缀（与设置页卡片同一口径）。
    title: unified && caps?.unifiedTitle ? caps.unifiedTitle : '',
    empty: empty || (snapshot.loading ? '读取中…' : staleSource ? '读取失败' : '暂无额度数据') }
}

// ── src/client/quota-pill.js ──
function QuotaDetail({ detail }) {
  const metric = detail.fractionLabel ?? detail.label
  return h('div', { className: 'eac-quota-detail' },
    h('span', null, detail.label), h('strong', null, detail.value || '—'),
    detail.meter !== false && Number.isFinite(detail.fraction)
      // 比例一律是**剩余**比例：标签里已经写了「剩余」的不要再叠成「剩余…剩余比例」。
      ? quotaMeter(/剩余/.test(metric) ? `${metric}比例` : `${metric}剩余比例`, detail.fraction, 'eac-quota-track', quotaTone(detail.fraction)) : null,
    detail.note ? h('small', null, detail.note) : null,
    [[detail.reset, '重置'], [detail.expires, '到期'], [detail.cycleEnd, '周期结束']].map(([when, text]) =>
      displayTime(when) !== '—' ? h('small', { key: text }, `${text} ${displayTime(when)}${text === '到期' && detail.expiringAmount ? ` · ${detail.expiringAmount}` : ''}`) : null))
}

const quotaMeter = (label, value, className, tone) => h('progress', { max: 1, value, className, 'aria-label': label, 'data-tone': tone })
const quotaTone = fraction => fraction === null ? 'neutral' : fraction === 0 ? 'danger' : fraction <= .2 ? 'warn' : 'success'
const quotaAmountText = row => row.money ? apikeyMoney(row.amount, 'CNY') : quotaValue(row.amount, row.unit)

// 收起态迷你余量条（与 dsh-subusage 药丸同款）：一个窗口一根，
// 各按该窗口自身档位着色；根数越多条越细。窗口名与枚举进悬浮提示。
function quotaMiniBars(metrics) {
  return h('span', { className: 'eac-quota-mini', 'data-count': String(metrics.length), 'aria-hidden': true },
    metrics.map((metric, i) => {
      const value = Math.max(0, Math.min(1, metric.fraction))
      return h('span', { key: i, className: 'eac-quota-bar', 'data-tone': quotaTone(metric.fraction) },
        h('span', { className: 'eac-quota-bar-fill', style: { width: `${Math.round(value * 1000) / 10}%`, minWidth: value > 0 ? 3 : 0 } }))
    }))
}

function QuotaAccount({ row, titled, badge, stale }) {
  const planBadge = badge || row.plan
  return h('section', { className: 'eac-quota-account' },
    titled ? h('header', null, h('strong', null, row.label), planBadge ? h('span', { className: 'eac-quota-plan' }, planBadge) : null) : null,
    h('div', { className: 'eac-quota-group', 'aria-label': '额度明细' },
      row.amount !== null ? QuotaDetail({ detail: { label: row.amountLabel ?? (row.money ? '控制台余额' : '剩余额度'), value: quotaAmountText(row) } }) : null,
      row.details.map((detail, i) => h(QuotaDetail, { key: i, detail })),
      row.empty || row.amount === null && !row.details.length ? h('span', { className: 'eac-quota-status' }, row.empty || (stale ? '额度读取失败' : '暂无适用额度数据')) : null))
}

function QuotaAccountList({ rows, accountMetrics, activeId, viewedId, onView }) {
  return h('div', { className: 'eac-quota-account-list', role: 'group', 'aria-label': '账号明细' },
    rows.map(row => {
      const { summary, windowSummary, tight, tone } = accountMetrics.get(row)
      const pressed = activeId === row.id
      return h('button', { key: row.id, type: 'button', className: 'eac-quota-account-row', 'aria-pressed': pressed,
        'data-tone': row.stale ? 'neutral' : quotaTone(tone ?? tight), title: [row.label, windowSummary].filter(Boolean).join(' · '),
        onClick: () => onView(row.id === viewedId ? '' : row.id) },
        // 账号身份信息（名称 + 订阅类型）必须可见：它解释「哪些账号能调用订阅限定模型」。
        h('span', null, row.label,
          row.plan ? h('span', { className: 'eac-quota-plan eac-quota-row-plan' }, row.plan) : null),
        h('strong', null, summary || '暂无额度'))
    }))
}

function QuotaPill({ provider, route, store, sessionId, model, call }) {
  const snapshot = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const panelId = `eac-quota-${React.useId()}`
  const [open, setOpen] = React.useState(false)
  const [selection, setSelection] = React.useState(null)
  const [viewedId, setViewedId] = React.useState('')
  const [refreshVersion, refreshRoute] = React.useState(0)
  const readAccountRef = React.useRef(null)
  React.useEffect(() => {
    if (!sessionId || !model || !call || route.type === 'api' || route.type === 'plan' || channelSpec(provider)?.capabilities?.models === false) {
      readAccountRef.current = null
      return
    }
    let running = null, alive = true
    const read = async () => {
      if (!alive || running || globalThis.document?.hidden) return
      const controller = new AbortController()
      const deadline = setTimeout(() => controller.abort(), 8_000)
      running = controller
      try {
        const reply = await call('quota.account', { provider, model, sessionId }, controller.signal)
        if (alive) setSelection(!controller.signal.aborted && reply?.ok === true && typeof reply.value?.accountId === 'string' ? reply.value : null)
      } catch { if (alive) setSelection(null) }
      finally { clearTimeout(deadline); running = null }
    }
    readAccountRef.current = read
    const timer = setInterval(read, 5_000)
    globalThis.document?.addEventListener?.('visibilitychange', read)
    void read()
    return () => { alive = false; readAccountRef.current = null; clearInterval(timer); running?.abort(); globalThis.document?.removeEventListener?.('visibilitychange', read) }
  }, [sessionId, provider, model, call, route.type, refreshVersion])
  React.useEffect(() => {
    if (open) void readAccountRef.current?.()
  }, [open])
  const { rows, serving, viewed, pool, showPool, accountMetrics, summary, windowSummary, tight, tone: pillTone, metrics, at, stale, detailStale, empty, title } = quotaPillData(provider, route.type, snapshot, selection, viewedId, model)
  // 标题可被渠道按状态改写（小浣熊统一模型模式去掉「体验版」后缀）。
  const routeTitle = title || route.title
  const tone = quotaTone(pillTone ?? tight)
  const detailMetric = accountMetrics.get(viewed)
  const detailTone = quotaTone(detailMetric?.tone ?? detailMetric?.tight ?? null)
  const headline = viewed && !viewed.empty && detailStale && (viewed.amount !== null || viewed.details.length) ? '显示上次结果' : ''
  const label = summary || '额度'
  const tip = [routeTitle, label, serving?.label,
    metrics.length === 1 ? metrics[0]?.label : windowSummary,
    showPool && pool?.hasPackages ? pool.splitText : '',
    stale && summary && !viewed?.empty ? '额度数据有更新延迟' : ''].filter(Boolean).join(' · ')
  const other = serving ? rows.filter(row => row !== serving) : rows
  const activeId = viewed?.id ?? ''
  const list = rows.length > 1 ? QuotaAccountList({ rows: other, accountMetrics, activeId, viewedId, onView: setViewedId }) : null
  const viewedBadge = !serving && viewed
    ? [viewedId && viewedId !== rows[0]?.id ? '查看中' : rows.length > 1 ? '默认查看' : '', viewed.plan].filter(Boolean).join(' · ')
    : viewed?.plan
  return h('span', { className: 'eac-quota-pill', 'data-tone': tone },
    h('button', { className: 'eac-quota-trigger', type: 'button', popoverTarget: panelId,
      'aria-label': tip, 'aria-expanded': open, 'aria-haspopup': 'dialog', 'aria-controls': panelId,
       'data-stale': !!summary && stale && !viewed?.empty, title: tip },
    metrics.length ? quotaMiniBars(metrics) : null,
    h('span', { className: 'eac-quota-trigger-text' }, label)),
    h('div', { className: 'eac-quota-popover', id: panelId, popover: 'auto', role: 'dialog', 'aria-label': `${routeTitle}额度详情`, 'data-tone': detailTone,
      onToggle: event => {
        const next = event.nativeEvent?.newState === 'open' || event.currentTarget.matches(':popover-open')
        setOpen(next)
        if (!next) setViewedId('')
      } },
      h('header', { className: 'eac-quota-header' },
        h('strong', null, routeTitle), viewed?.plan && viewed === serving ? h('span', { className: 'eac-quota-plan' }, viewed.plan) : null),
      serving ? QuotaDetail({ detail: {
        label: selection?.live === true ? '当前调用账号' : '最近调用账号', value: serving.label,
      } }) : null,
      showPool ? h('section', { className: 'eac-quota-account' },
        h('header', null, h('strong', null, '账号池总积分'), rows.length > 1 ? h('span', { className: 'eac-quota-plan' }, `${rows.length} 个账号`) : null),
        h('div', { className: 'eac-quota-group', 'aria-label': '账号池总积分明细' },
          QuotaDetail({ detail: { label: '总积分', value: quotaValue(pool.total, pool.unit) } }),
          pool.hasPackages ? QuotaDetail({ detail: { label: '临时额度', value: quotaValue(pool.temporary, pool.unit) } }) : null,
          pool.hasPackages ? QuotaDetail({ detail: { label: '永久额度', value: quotaValue(pool.permanent, pool.unit) } }) : null)) : null,
      headline ? h('p', { className: 'eac-quota-status', 'data-stale': detailStale || !viewed, role: 'status' }, headline) : null,
       viewed ? h(QuotaAccount, { row: viewed, titled: viewed !== serving && route.type !== 'api', badge: viewedBadge, stale: detailStale })
        : !rows.length ? h('p', { className: 'eac-quota-status', role: 'status' }, empty) : null,
      serving && list ? h('details', { className: 'eac-quota-others', key: serving.id },
        h('summary', null, `其他账号 · ${other.length}`), list) : list,
      h('footer', { className: 'eac-quota-footer' },
        h('span', null, at ? `更新于 ${displayTime(at)}` : ''),
        h('button', { type: 'button', className: 'eac-button', onClick: () => { store.refresh(); refreshRoute(v => v + 1) }, disabled: snapshot.loading || snapshot.refreshing },
           snapshot.refreshing ? '读取中…' : snapshot.failed ? '重试' : '重新读取'))))
}

function QuotaPillEntry({ directory, storeFor, sessionId, call }) {
  const subscribe = React.useCallback(notify => directory.subscribe(notify), [directory])
  const read = React.useCallback(() => directory.getSnapshot(), [directory])
  const state = React.useSyncExternalStore(subscribe, read, read)
  const provider = settingsChannelForRoute(state?.current?.provider)
  const model = state?.current?.model
  const route = model ? quotaRoute(provider) : null
  return route ? h(QuotaPill, { key: `${sessionId}:${provider}:${model}`, sessionId, model, call, provider, route, store: storeFor(route) }) : null
}

function registerQuotaPill(ctx) {
  if (typeof ctx.inject !== 'function') return
  const call = createRouterTransport(ctx)
  const storeFor = createQuotaSnapshotStore(call)
  ctx.inject(['modelDirectories'], scope => {
    scope.effect(() => scope.slots.inject('conversation.input.right', () => scope.slots.register({
      name: 'conversation.input.right', id: 'unified-router-quota', order: 1001,
      inject: sessionId => ({ directory: scope.modelDirectories.directoryFor(sessionId).store, storeFor, sessionId, call }),
    }, QuotaPillEntry)), 'unified-router: quota pill')
  })
}

// ── src/client/image-tool-view.js ──
// 会话图片工具卡片。keyed 槽按工具名分派（不是按当前模型/渠道）。
// 媒体交互片段改编并适配了 dsh-grok-kit / dsh-codex-connect 的实现。
// 原出处、Apache-2.0 许可及 NOTICE 见 lib/third-party-licenses/README.md。
// 统一外框（标题 + 状态徽标 + 规格行），三态正文（进行中 / 失败 / 结果），
// 结果媒体优先（有界画廊 + 缩放灯箱 + 下载/复制/再生成），长文本折进详情。
// 图片 URL 一律走 owner 传入的宿主 loadImage（Gateway 授权、会话级缓存），
// 本视图不自行 fetch 附件地址、也不 revoke 共享 object URL。
//
// ⚠️ ImageToolView 本体**不持有 Hook**：交互状态都封装在子组件里（以元素形式
// 渲染）。离线 React 桩按调用顺序共享 Hook 槽，顶层若用 Hook 会污染随后单独
// 渲染的 ImageToolPreview。静态内容（状态徽标/规格/画廊/错误文本/详情）由本体
// 直接渲染，交互按钮各自独立。
const IMAGE_TOOL_SLOT = 'tool.call.toolview'
const IMAGE_TOOLS = {
  // 统一生图工具（lib/image-tools.js 的 IMAGE_GENERATE_TOOL_NAME）：宿主只注册这一个
  // 生图工具，键表漏了它会让结果卡落回通用卡（2026-12-08 全 UI 审计发现）。
  // 旧三渠道工具名保留：历史会话的工具块仍叫旧名，卡片不能退化成通用卡。
  image_generate: { title: '生成图片', kind: 'generate' },
  agnes_image_generate: { title: 'Agnes 图片', kind: 'generate' },
  sensenova_image_generate: { title: '商汤 Token Plan 图片', kind: 'generate' },
  bailian_image_generate: { title: '阿里云百炼图片', kind: 'generate' },
  image_read: { title: '读取图片', kind: 'read' },
}
const IMAGE_TOOL_EXTENSIONS = new Map([
  ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['image/gif', 'gif'],
])
const IMAGE_MIN_ZOOM = 1
const IMAGE_MAX_ZOOM = 4
const IMAGE_ZOOM_STEP = 0.5

function imageToolMeasure(value) { return Number.isSafeInteger(value) && value > 0 }

function imageToolRefs(content) {
  const refs = new Map()
  if (!Array.isArray(content)) return []
  for (const part of content) {
    const ref = part?.type === 'image' ? part.attachment : undefined
    if (typeof ref?.attachmentId !== 'string' || !ref.attachmentId || !IMAGE_TOOL_EXTENSIONS.has(ref.mediaType)) continue
    if (![ref.bytes, ref.width, ref.height].every(imageToolMeasure) || refs.has(ref.attachmentId)) continue
    refs.set(ref.attachmentId, ref)
  }
  return [...refs.values()]
}

function imageToolFilename(ref) {
  const extension = IMAGE_TOOL_EXTENSIONS.get(ref.mediaType)
  const name = typeof ref.name === 'string' ? ref.name.split(/[/\\]/).at(-1).trim() : ''
  const stem = name.replace(/\.[a-z0-9]+$/i, '') || '图片'
  return `${stem}.${extension}`
}

function imageToolFormat(mediaType) {
  return mediaType === 'image/jpeg' ? 'JPEG' : String(mediaType).slice(6).toUpperCase()
}

function imageToolBytes(bytes) {
  if (!imageToolMeasure(bytes)) return ''
  if (bytes < 1e3) return `${bytes} B`
  if (bytes < 1e6) return `${(bytes / 1e3).toFixed(bytes < 1e4 ? 1 : 0)} KB`
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`
}

function imageToolSpec(ref) {
  return `${ref.width}×${ref.height} · ${imageToolFormat(ref.mediaType)} · ${imageToolBytes(ref.bytes)}`
}

// 调用参数：优先用宿主惰性读取器 block.args（preparing/start/result 三态通用），
// 回退到 argsRaw / call.argsRaw 的 JSON。读取器缺席或字段缺失时返回空值，不抛错。
function imageToolArgs(block) {
  const args = block?.args
  const readText = key => {
    if (args && typeof args.text === 'function') {
      const value = args.text(key)
      if (typeof value === 'string') return value
    }
    return undefined
  }
  let parsed
  const raw = typeof block?.argsRaw === 'string' ? block.argsRaw
    : typeof block?.call?.argsRaw === 'string' ? block.call.argsRaw : ''
  if (raw) { try { parsed = JSON.parse(raw) } catch { parsed = undefined } }
  const prompt = readText('prompt') ?? (typeof parsed?.prompt === 'string' ? parsed.prompt : '')
  let references = args && typeof args.value === 'function' ? args.value('references') : undefined
  if (!Array.isArray(references)) references = Array.isArray(parsed?.references) ? parsed.references : []
  references = references.filter(id => typeof id === 'string' && id)
  return { prompt: prompt.trim(), references }
}

function imageToolText(content) {
  if (!Array.isArray(content)) return ''
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text.trim()).filter(Boolean).join('\n')
}

// 再生成/重试的跟随提示词：把原提示词与参考图句柄交回模型，由模型再次调用工具。
function imageToolFollowUp(toolName, args) {
  const head = args.references.length ? '按这些参考图再编辑一张图片' : '再生成一张图片'
  const refs = args.references.length ? `\n参考图句柄：${args.references.join('、')}` : ''
  return `${head}，使用 ${toolName}，提示词：\n${args.prompt}${refs}`
}

function imageToolDownload(src, name) {
  return h('a', { className: 'eac-button', href: src, download: name }, '下载图片')
}

function imageToolTriggerDownload(src, name) {
  const anchor = document.createElement('a')
  anchor.href = src
  anchor.download = name
  anchor.rel = 'noopener'
  document.body.append(anchor)
  try { anchor.click() } finally { anchor.remove() }
}

// 会话动作按钮（停止等待 / 重试 / 再生成）。sessions 与 sessionId 齐备才渲染；
// 自带 pending/failed 反馈。取消走 session.cancel，跟随走 session.prompt(…, 'queue')。
function ImageToolSessionButton({ sessionId, sessions, mode, content, label, busyLabel, primary }) {
  const [state, setState] = React.useState('idle')
  const alive = React.useRef(true)
  React.useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const enabled = typeof sessionId === 'string' && sessionId !== '' && sessions && typeof sessions.binding === 'function'
  if (!enabled) return null
  const onClick = () => {
    if (state === 'pending') return
    const session = sessions.binding(sessionId)?.session
    if (!session) { setState('failed'); return }
    setState('pending')
    Promise.resolve()
      .then(() => mode === 'cancel' ? session.cancel() : session.prompt([{ type: 'text', text: content }], 'queue'))
      .then(result => { if (alive.current) setState(result?.ok === true ? 'idle' : 'failed') })
      .catch(() => { if (alive.current) setState('failed') })
  }
  return h('button', {
    type: 'button', className: primary ? 'eac-button eac-image-primary' : 'eac-button',
    disabled: state === 'pending', 'aria-busy': state === 'pending', onClick,
  }, state === 'pending' ? busyLabel : state === 'failed' ? '操作失败' : label)
}

// 操作行下载：src 尚未加载，点击时经宿主 loadImage 取 URL 再触发浏览器下载。
function ImageToolDownloadButton({ attachment, loadImage }) {
  const [state, setState] = React.useState('idle')
  const alive = React.useRef(true)
  React.useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const download = () => {
    if (state === 'pending') return
    setState('pending')
    Promise.resolve().then(() => loadImage(attachment))
      .then(src => { imageToolTriggerDownload(src, imageToolFilename(attachment)); if (alive.current) setState('idle') })
      .catch(() => { if (alive.current) setState('failed') })
  }
  const label = state === 'pending' ? '下载中…' : state === 'failed' ? '下载失败' : '下载图片'
  return h('button', { type: 'button', className: 'eac-button', disabled: state === 'pending', 'aria-busy': state === 'pending', onClick: download }, label)
}

function ImageToolCopyImage({ attachment, loadImage }) {
  const [state, setState] = React.useState('idle')
  const alive = React.useRef(true)
  React.useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  React.useEffect(() => {
    if (state === 'idle') return
    const timer = setTimeout(() => { if (alive.current) setState('idle') }, 2000)
    return () => clearTimeout(timer)
  }, [state])
  const copy = () => {
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') { setState('failed'); return }
    setState('pending')
    Promise.resolve().then(() => loadImage(attachment))
      .then(src => fetch(src)).then(response => response.blob())
      .then(blob => navigator.clipboard.write([new ClipboardItem({ [blob.type || attachment.mediaType]: blob })]))
      .then(() => { if (alive.current) setState('copied') })
      .catch(() => { if (alive.current) setState('failed') })
  }
  const label = state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : state === 'pending' ? '复制中…' : '复制图片'
  return h('button', { type: 'button', className: 'eac-button', disabled: state === 'pending', 'aria-busy': state === 'pending', onClick: copy }, label)
}

function ImageToolCopyPrompt({ prompt }) {
  const [state, setState] = React.useState('idle')
  const alive = React.useRef(true)
  React.useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  React.useEffect(() => {
    if (state === 'idle') return
    const timer = setTimeout(() => { if (alive.current) setState('idle') }, 2000)
    return () => clearTimeout(timer)
  }, [state])
  const copy = () => {
    if (!navigator.clipboard?.writeText) { setState('failed'); return }
    setState('pending')
    Promise.resolve().then(() => navigator.clipboard.writeText(prompt))
      .then(() => { if (alive.current) setState('copied') })
      .catch(() => { if (alive.current) setState('failed') })
  }
  const label = state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : '复制提示词'
  return h('button', { type: 'button', className: 'eac-button', onClick: copy }, label)
}

// 单张图片：缩略图 + 原生 <dialog> 灯箱（缩放 / 平移 / 下载 / 关闭）。
function ImageToolPreview({ attachment, loadImage, caption }) {
  const [attempt, setAttempt] = React.useState(0)
  const [state, setState] = React.useState(null)
  const [zoom, setZoom] = React.useState(IMAGE_MIN_ZOOM)
  const [dragging, setDragging] = React.useState(false)
  const dialog = React.useRef(null)
  const viewport = React.useRef(null)
  const drag = React.useRef(null)
  const id = attachment.attachmentId
  React.useEffect(() => {
    let active = true
    Promise.resolve().then(() => loadImage(attachment)).then(src => {
      if (typeof src !== 'string' || (!src.startsWith('blob:') && !/^data:image\/(png|jpeg|webp|gif);base64,/i.test(src))) {
        throw new Error('Invalid session image URL')
      }
      if (active) setState({ id, loadImage, attempt, src })
    }).catch(() => { if (active) setState({ id, loadImage, attempt, failed: true }) })
    return () => { active = false }
  }, [id, loadImage, attempt])
  React.useEffect(() => {
    if (zoom === IMAGE_MIN_ZOOM && viewport.current) { viewport.current.scrollLeft = 0; viewport.current.scrollTop = 0 }
  }, [zoom])

  const current = state?.id === id && state.loadImage === loadImage && state.attempt === attempt ? state : null
  const { src, failed } = current ?? {}
  const name = imageToolFilename(attachment)
  const size = `${attachment.width} × ${attachment.height} px`
  const original = attachment.originalDimensions
  const hasOriginalSize = imageToolMeasure(original?.width) && imageToolMeasure(original?.height)
    && (original.width !== attachment.width || original.height !== attachment.height)
  const openLightbox = () => { if (dialog.current && !dialog.current.open) dialog.current.showModal() }
  const closeLightbox = () => { if (dialog.current?.open) dialog.current.close() }
  const zoomBy = delta => setZoom(value => Math.min(IMAGE_MAX_ZOOM, Math.max(IMAGE_MIN_ZOOM, value + delta)))

  const beginDrag = event => {
    if (zoom === IMAGE_MIN_ZOOM || event.button !== 0 || !viewport.current) return
    drag.current = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY,
      scrollLeft: viewport.current.scrollLeft, scrollTop: viewport.current.scrollTop }
    viewport.current.setPointerCapture?.(event.pointerId)
    setDragging(true)
  }
  const moveDrag = event => {
    const start = drag.current
    if (!start || start.pointerId !== event.pointerId || !viewport.current) return
    viewport.current.scrollLeft = start.scrollLeft - (event.clientX - start.clientX)
    viewport.current.scrollTop = start.scrollTop - (event.clientY - start.clientY)
    event.preventDefault()
  }
  const endDrag = event => {
    if (drag.current?.pointerId !== event.pointerId) return
    drag.current = null
    if (viewport.current?.hasPointerCapture?.(event.pointerId)) viewport.current.releasePointerCapture(event.pointerId)
    setDragging(false)
  }

  const preview = failed
    ? h('div', { className: 'eac-image-placeholder' }, h('span', { role: 'status' }, '图片加载失败'),
      h('button', { type: 'button', className: 'eac-button', onClick: () => setAttempt(value => value + 1) }, '重试'))
    : src
      ? h('button', { type: 'button', className: 'eac-image-thumb', 'aria-label': `查看大图：${name}`, 'aria-haspopup': 'dialog', onClick: openLightbox },
        h('img', { src, alt: name, decoding: 'async', onError: () => setState({ id, loadImage, attempt, failed: true }) }))
      : h('div', { className: 'eac-image-placeholder', role: 'status' }, '正在加载图片…')

  const lightbox = src ? h('dialog', {
    className: 'eac-image-dialog', ref: dialog, 'aria-label': `图片预览：${name}`,
    onClick: event => { if (event.target === event.currentTarget) closeLightbox() },
    onClose: () => { setZoom(IMAGE_MIN_ZOOM); setDragging(false) },
  },
  h('div', { className: 'eac-image-dialog-content' },
    h('div', { className: 'eac-image-dialog-bar' },
      h('div', { className: 'eac-image-zoom' },
        h('button', { type: 'button', className: 'eac-button', 'aria-label': '缩小', disabled: zoom === IMAGE_MIN_ZOOM, onClick: () => zoomBy(-IMAGE_ZOOM_STEP) }, '−'),
        h('span', null, `${Math.round(zoom * 100)}%`),
        h('button', { type: 'button', className: 'eac-button', 'aria-label': '放大', disabled: zoom === IMAGE_MAX_ZOOM, onClick: () => zoomBy(IMAGE_ZOOM_STEP) }, '+'),
        h('button', { type: 'button', className: 'eac-button', disabled: zoom === IMAGE_MIN_ZOOM, onClick: () => setZoom(IMAGE_MIN_ZOOM) }, '重置')),
      h('span', { className: 'eac-image-dialog-size' }, hasOriginalSize ? `${size}（原尺寸 ${original.width} × ${original.height} px）` : size),
      imageToolDownload(src, name),
      h('button', { type: 'button', className: 'eac-button', onClick: closeLightbox }, '关闭')),
    h('div', {
      className: 'eac-image-viewport', ref: viewport, tabIndex: 0,
      style: {
        cursor: zoom === IMAGE_MIN_ZOOM ? 'zoom-in' : dragging ? 'grabbing' : 'grab',
        touchAction: zoom === IMAGE_MIN_ZOOM ? 'pan-x pan-y pinch-zoom' : 'none',
      },
      onPointerDown: beginDrag, onPointerMove: moveDrag, onPointerUp: endDrag, onPointerCancel: endDrag,
      onClick: () => { if (zoom === IMAGE_MIN_ZOOM) zoomBy(IMAGE_ZOOM_STEP) },
    },
    h('div', { style: { width: `${zoom * 100}%`, height: `${zoom * 100}%` } },
      h('img', { src, alt: name, draggable: false }))))) : null

  return h('figure', { className: 'eac-image-figure' }, preview, caption ?? null, lightbox)
}

function ImageToolDetails({ args, images, resultText }) {
  const hasPrompt = args.prompt !== ''
  const hasInfo = images.length > 0
  const hasText = resultText !== ''
  if (!hasPrompt && !hasInfo && !hasText) return null
  return h('details', { className: 'eac-image-details' },
    h('summary', null, '详细信息'),
    h('div', { className: 'eac-image-details-body' },
      hasPrompt ? h('section', { className: 'eac-image-section' },
        h('strong', null, '提示词'), h('pre', { className: 'eac-image-prompt' }, args.prompt)) : null,
      hasInfo ? h('section', { className: 'eac-image-section' },
        h('strong', null, '图片信息'),
        images.map(ref => h('div', { key: ref.attachmentId, className: 'eac-image-info' },
          h('span', null, `${imageToolFilename(ref)} · ${imageToolSpec(ref)}`),
          h('span', { className: 'eac-image-handle' }, ref.attachmentId)))) : null,
      hasText ? h('section', { className: 'eac-image-section' },
        h('strong', null, '结果文本'), h('pre', { className: 'eac-image-prompt' }, resultText)) : null))
}

function ImageToolView(props) {
  const owner = props.owner ?? props
  const { phase, block, loadImage, toolName, sessionId } = owner
  const sessions = props.sessions
  const title = props.imageToolTitle
  const kind = props.imageToolKind ?? 'generate'
  const settled = phase === 'result' || (phase === undefined && block?.kind === 'tool-result')
  const failed = settled && (block?.isError === true || block?.meta?.state === 'failed')
  const images = settled && !failed ? imageToolRefs(block?.content) : []
  const args = imageToolArgs(block)
  const resultText = settled ? imageToolText(block?.content) : ''
  const isGenerate = kind === 'generate'
  const status = !settled
    ? { label: isGenerate ? '生成中…' : '读取中…', tone: 'busy' }
    : failed ? { label: '失败', tone: 'error' } : { label: '已完成', tone: 'success' }
  const specLine = images.map(imageToolSpec).join('  ·  ')
  const sessionProps = { sessionId, sessions }
  const followUp = imageToolFollowUp(toolName, args)

  let body
  if (!settled) {
    body = h('div', { className: 'eac-image-pending' },
      args.prompt ? h('pre', { className: 'eac-image-prompt' }, args.prompt)
        : h('span', { className: 'eac-image-muted', role: 'status' }, '正在接收参数…'),
      h('progress', { className: 'eac-image-progress', 'aria-label': status.label }),
      phase === 'start' ? h(ImageToolSessionButton, { ...sessionProps, mode: 'cancel', label: '停止等待', busyLabel: '停止中…' }) : null)
  } else if (failed) {
    body = h('div', { className: 'eac-image-error' },
      h('p', { role: 'alert' }, resultText || '图片工具调用失败。'),
      isGenerate && args.prompt && block?.meta?.retryable === true
        ? h(ImageToolSessionButton, { ...sessionProps, mode: 'prompt', content: followUp, label: '重试', busyLabel: '发送中…' }) : null)
  } else if (images.length > 0) {
    const multiple = images.length > 1
    body = h('div', { className: 'eac-image-done' },
      h('div', { className: 'eac-image-gallery' }, images.map((ref, index) =>
        h(ImageToolPreview, {
          key: ref.attachmentId, attachment: ref, loadImage,
          caption: multiple ? h('figcaption', { className: 'eac-image-actions', 'aria-label': `第 ${index + 1} 张图片操作` },
            h(ImageToolDownloadButton, { key: `dl:${ref.attachmentId}`, attachment: ref, loadImage }),
            h(ImageToolCopyImage, { key: `copy:${ref.attachmentId}`, attachment: ref, loadImage })) : null,
        }))),
      h('div', { className: 'eac-image-actions' },
        ...(!multiple ? images.flatMap(ref => [
          h(ImageToolDownloadButton, { key: `dl:${ref.attachmentId}`, attachment: ref, loadImage }),
          h(ImageToolCopyImage, { key: `copy:${ref.attachmentId}`, attachment: ref, loadImage }),
        ]) : []),
        args.prompt ? h(ImageToolCopyPrompt, { prompt: args.prompt }) : null,
        isGenerate && args.prompt ? h(ImageToolSessionButton, { ...sessionProps, mode: 'prompt', content: followUp, label: '再生成一张', busyLabel: '发送中…', primary: true }) : null),
      ImageToolDetails({ args, images, resultText }))
  } else {
    body = h('p', { role: 'status' }, resultText || '没有可预览的图片。')
  }

  return h('section', { className: 'eac-image-result', 'aria-label': title },
    h('header', { className: 'eac-image-head' },
      h('strong', { className: 'eac-image-title' }, title),
      h('span', { className: 'eac-image-status', 'data-tone': status.tone, role: 'status' }, status.label)),
    specLine ? h('div', { className: 'eac-image-spec' }, specLine) : null,
    body)
}

function registerImageToolViews(ctx) {
  const register = (scope, sessions) => {
    scope.slots.inject(IMAGE_TOOL_SLOT, function* () {
      for (const [key, meta] of Object.entries(IMAGE_TOOLS)) {
        yield scope.slots.register({
          name: IMAGE_TOOL_SLOT, key,
          inject: () => ({ imageToolTitle: meta.title, imageToolKind: meta.kind, sessions }),
        }, ImageToolView)
      }
    })
  }
  // 会话动作依赖 sessions 服务；经子 fiber 注入，注册随其卸载。无 inject 的
  // 测试上下文直接挂载（sessions 缺席时卡片自动隐藏停止/再生成动作）。
  if (typeof ctx.inject === 'function') ctx.inject(['sessions'], scope => register(scope, scope.sessions))
  else register(ctx, undefined)
}

// ── src/client/media-tool-view.js ──
// 会话媒体工具卡片（语音 / 视频）。keyed 槽按工具名分派（不是按当前模型/渠道）。
// 卡片骨架改编自本仓库 image-tool-view.js；其媒体交互片段的原始出处、Apache-2.0
// 许可及 NOTICE 见 lib/third-party-licenses/README.md。
//
// ⚠️ MediaToolView 本体**不持有 Hook**：交互状态封装在具名子组件里（以元素形式
// 渲染），静态内容（状态徽标 / 规格 / 播放器 / 详情）由普通函数直接求值。离线
// React 桩按调用顺序共享 Hook 槽，顶层用 Hook 会污染随后单独渲染的子组件。
//
// 动作纪律（P1）：
// - 媒体 URL 只认 presentationMeta.mediaUrl 的**同源能力路由**（Host 鉴权 +
//   session 绑定 + capability token），绝不播放上游签名 URL 或任意地址。
// - 音频 / 视频都不自动播放（controls + preload="metadata"，无 autoPlay）。
// - pending / interrupted / submission-unknown 只复制任务号与查询指引，
//   不自动发送创建提示，也不把 session.cancel 冒充单工具取消。
// - submission-unknown 不显示重试；failed 只有宿主明确「未提交」（retryable）
//   时才给重试入口。
const MEDIA_TOOL_SLOT = 'tool.call.toolview'
const MEDIA_TOOLS = {
  audio_generate: { title: '生成语音', kind: 'audio' },
  audio_transcribe: { title: '语音转写', kind: 'transcribe' },
  video_generate: { title: '生成视频', kind: 'video' },
  video_task_status: { title: '视频任务状态', kind: 'video-status' },
  // 旧云知声合成工具：历史会话的工具块仍叫这个名字，复用同一张音频卡
  //（新产物带同源 mediaUrl 时可播放；旧记录无 meta 则降级为文本）。
  unisound_synthesize: { title: '云知声语音合成', kind: 'audio' },
}
// 同源媒体文件路由（lib/media-file-route.js）：只接受带 sessionId / mediaId /
// capability token 的相对地址；任何绝对 URL、协议相对地址或夹带字符都拒绝。
const MEDIA_FILE_ROUTE = '/api/unified-router/media/file?'
const MEDIA_STATES = {
  submitting: { label: '提交中…', tone: 'busy' },
  pending: { label: '等待上游完成', tone: 'busy' },
  running: { label: '生成中…', tone: 'busy' },
  downloading: { label: '下载中…', tone: 'busy' },
  done: { label: '已完成', tone: 'success' },
  failed: { label: '失败', tone: 'error' },
  canceled: { label: '已取消', tone: 'warn' },
  'task-expired': { label: '任务已过期', tone: 'warn' },
  interrupted: { label: '已中断', tone: 'warn' },
  'submission-unknown': { label: '提交结果未知', tone: 'warn' },
}
// 这些状态只提供「复制任务号 / 复制查询指引」，不提供重试或取消。
// running / downloading 同样是远端在途：停止本地等待不等于取消上游计费。
const MEDIA_WAITING_STATES = new Set(['submitting', 'pending', 'running', 'downloading', 'interrupted', 'submission-unknown'])
const MEDIA_INTERRUPT_PHASES = { poll: '轮询中断', download: '下载中断', 'auth-changed': '凭据已变化' }
const MEDIA_EXTENSIONS = new Map([
  ['audio/mpeg', 'mp3'], ['audio/mp3', 'mp3'], ['audio/wav', 'wav'], ['audio/x-wav', 'wav'],
  ['audio/opus', 'opus'], ['audio/ogg', 'ogg'], ['video/mp4', 'mp4'], ['video/webm', 'webm'],
])

function mediaText(content) {
  if (!Array.isArray(content)) return ''
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text.trim()).filter(Boolean).join('\n')
}

// presentationMeta **只信 block.meta**。嵌套调用不持久化 meta 时，回退解析结果
// 文本里的 canonical JSON，但仅用于显示（状态 / 任务号 / 文本）；capability token、
// mediaUrl、附件引用与 retryable 绝不从文本恢复——文本是模型可见面，不是授权面。
const MEDIA_TEXT_FALLBACK_KEYS = ['state', 'taskId', 'mediaId', 'phase', 'message', 'text', 'provider', 'model', 'tasks']
function mediaMeta(block) {
  const meta = block?.meta
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) return meta
  const raw = mediaText(block?.content)
  if (!raw.startsWith('{') || !raw.endsWith('}')) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const display = {}
    for (const key of MEDIA_TEXT_FALLBACK_KEYS) if (Object.hasOwn(parsed, key)) display[key] = parsed[key]
    // 列表项同样只保留显示字段：文本里的 capability / mediaUrl / 附件 / retryable 不采用。
    if (Array.isArray(display.tasks)) display.tasks = display.tasks.map(mediaDisplayTask)
    return display
  } catch { return {} }
}

function mediaDisplayTask(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return {}
  const display = {}
  for (const key of MEDIA_TEXT_FALLBACK_KEYS) if (Object.hasOwn(item, key)) display[key] = item[key]
  return display
}

function mediaStateOf(meta, failed) {
  if (failed) return 'failed'
  const state = typeof meta?.state === 'string' ? meta.state : ''
  return Object.hasOwn(MEDIA_STATES, state) ? state : 'done'
}

// 同源能力路由校验：缺参、夹带空白/引号/井号、绝对或协议相对地址一律拒绝。
// 会话与媒体绑定：query 里的 sessionId / mediaId 必须分别与 owner.sessionId、
// meta.mediaId 完全一致；任一不符（含 owner 缺席 sessionId、meta 缺席 mediaId）
// 一律拒绝播放——capability token 只授原会话原媒体的只读能力。
function mediaUrl(value, sessionId, mediaId) {
  if (typeof value !== 'string' || value.length > 2048 || !value.startsWith(MEDIA_FILE_ROUTE)) return ''
  if (/[\s"'<>\\]/.test(value) || value.includes('#')) return ''
  const session = value.match(/[?&]sessionId=([^&]+)/)
  const media = value.match(/[?&]mediaId=([^&]+)/)
  if (!session || !media || !/[?&]token=[^&]+/.test(value)) return ''
  if (typeof sessionId !== 'string' || sessionId === '') return ''
  if (typeof mediaId !== 'string' || mediaId === '') return ''
  // 宿主按原样写参数；若做了百分号编码，解码后仍须完全一致。
  if (!mediaParamEquals(session[1], sessionId) || !mediaParamEquals(media[1], mediaId)) return ''
  return value
}

function mediaParamEquals(raw, expected) {
  if (raw === expected) return true
  try { return decodeURIComponent(raw) === expected } catch { return false }
}

function mediaAttachment(meta) {
  const ref = meta?.attachment ?? meta?.audio ?? meta?.video
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return null
  if (typeof ref.attachmentId !== 'string' || !ref.attachmentId) return null
  if (!Number.isSafeInteger(ref.bytes) || ref.bytes <= 0) return null
  return { attachmentId: ref.attachmentId, name: typeof ref.name === 'string' ? ref.name : '', bytes: ref.bytes }
}

function mediaBytes(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return ''
  if (bytes < 1e3) return `${bytes} B`
  if (bytes < 1e6) return `${(bytes / 1e3).toFixed(bytes < 1e4 ? 1 : 0)} KB`
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`
}

function mediaFilename(attachment, mediaType, kind) {
  const name = typeof attachment?.name === 'string' ? attachment.name.split(/[/\\]/).at(-1).trim() : ''
  if (name && /\.[a-z0-9]+$/i.test(name)) return name
  const extension = MEDIA_EXTENSIONS.get(mediaType) || (kind === 'audio' ? 'mp3' : 'mp4')
  return `${name || (kind === 'audio' ? '语音' : '视频')}.${extension}`
}

function mediaSpecLine(meta, attachment, kind) {
  const parts = []
  const provider = text(meta?.provider, 64)
  const model = text(meta?.model, 160)
  if (provider && model) parts.push(`${provider}/${model}`)
  else if (model) parts.push(model)
  const mediaType = text(meta?.mediaType, 64)
  if (mediaType) parts.push(mediaType)
  if (attachment) parts.push(mediaBytes(attachment.bytes))
  const facts = meta?.video ?? meta?.audio ?? {}
  const width = Number.isSafeInteger(meta?.width) ? meta.width : Number.isSafeInteger(facts.width) ? facts.width : 0
  const height = Number.isSafeInteger(meta?.height) ? meta.height : Number.isSafeInteger(facts.height) ? facts.height : 0
  if (width > 0 && height > 0) parts.push(`${width}×${height}`)
  const seconds = Number.isFinite(meta?.durationSeconds) ? meta.durationSeconds
    : Number.isFinite(facts.durationSeconds) ? facts.durationSeconds
      : Number.isFinite(facts.durationMs) ? facts.durationMs / 1000 : null
  if (seconds !== null && seconds > 0) parts.push(`时长 ${Math.round(seconds * 10) / 10} 秒`)
  const credits = meta?.usage?.credits
  if (Number.isFinite(credits) && credits > 0) parts.push(`消耗 ${credits} 积分`)
  return parts.filter(Boolean).join(' · ')
}

// 调用参数：优先宿主惰性读取器 block.args（三态通用），回退 argsRaw JSON。
function mediaArgs(block) {
  const args = block?.args
  const readText = key => {
    if (args && typeof args.text === 'function') {
      const value = args.text(key)
      if (typeof value === 'string') return value
    }
    return undefined
  }
  let parsed
  const raw = typeof block?.argsRaw === 'string' ? block.argsRaw
    : typeof block?.call?.argsRaw === 'string' ? block.call.argsRaw : ''
  if (raw) { try { parsed = JSON.parse(raw) } catch { parsed = undefined } }
  const pick = key => readText(key) ?? (typeof parsed?.[key] === 'string' ? parsed[key] : '')
  return { prompt: pick('prompt').trim(), text: pick('text').trim(), taskId: pick('task_id').trim() }
}

// 查询指引：只查询既有任务，不是创建提示；用户粘贴后由模型调 video_task_status。
function mediaQueryText(taskId) {
  return `请用 video_task_status 查询视频任务 ${taskId} 的状态与结果。`
}

// 重试跟随提示词：仅在宿主明确「未提交」时使用，把原参数交回模型再次调用。
function mediaFollowUp(toolName, args, kind) {
  if (kind === 'audio') return `再合成一段语音，使用 ${toolName}，文本：\n${args.text}`
  return `再生成一个视频，使用 ${toolName}，提示词：\n${args.prompt}`
}

// 复制按钮（具名子组件，自带 pending/copied/failed 反馈）。
function MediaToolCopyButton({ value, label }) {
  const [state, setState] = React.useState('idle')
  const alive = React.useRef(true)
  React.useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  React.useEffect(() => {
    if (state === 'idle') return
    const timer = setTimeout(() => { if (alive.current) setState('idle') }, 2000)
    return () => clearTimeout(timer)
  }, [state])
  const copy = () => {
    if (!navigator.clipboard?.writeText) { setState('failed'); return }
    setState('pending')
    Promise.resolve().then(() => navigator.clipboard.writeText(value))
      .then(() => { if (alive.current) setState('copied') })
      .catch(() => { if (alive.current) setState('failed') })
  }
  const caption = state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : state === 'pending' ? '复制中…' : label
  return h('button', { type: 'button', className: 'eac-button', onClick: copy }, caption)
}

// 重试按钮（具名子组件）：经 sessions.binding(sessionId).session.prompt(…, 'queue')
// 发送跟随提示。sessions / sessionId 缺席时隐藏。绝不提供 session.cancel。
function MediaToolRetryButton({ sessionId, sessions, content, label, busyLabel }) {
  const [state, setState] = React.useState('idle')
  const alive = React.useRef(true)
  React.useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const enabled = typeof sessionId === 'string' && sessionId !== '' && sessions && typeof sessions.binding === 'function'
  if (!enabled) return null
  const onClick = () => {
    if (state === 'pending') return
    const session = sessions.binding(sessionId)?.session
    if (!session) { setState('failed'); return }
    setState('pending')
    Promise.resolve().then(() => session.prompt([{ type: 'text', text: content }], 'queue'))
      .then(result => { if (alive.current) setState(result?.ok === true ? 'idle' : 'failed') })
      .catch(() => { if (alive.current) setState('failed') })
  }
  return h('button', {
    type: 'button', className: 'eac-button',
    disabled: state === 'pending', 'aria-busy': state === 'pending', onClick,
  }, state === 'pending' ? busyLabel : state === 'failed' ? '操作失败' : label)
}

// 播放器（静态，普通函数直接求值）：不自动播放，URL 已通过同源能力路由校验。
function MediaToolPlayer({ url, kind, name }) {
  const onError = event => {
    const target = event?.currentTarget
    if (target) target.hidden = true
    const fallback = target?.nextElementSibling
    if (fallback?.dataset?.mediaFallback === 'true') fallback.hidden = false
  }
  const media = kind === 'audio'
    ? h('audio', { className: 'eac-media-audio', src: url, controls: true, preload: 'metadata', 'aria-label': name, onError })
    : h('video', { className: 'eac-media-video', src: url, controls: true, playsInline: true, preload: 'metadata', 'aria-label': name, onError })
  const fallback = h('p', { className: 'eac-media-muted', role: 'status', hidden: true, 'data-media-fallback': 'true' },
    '媒体播放失败（可能已过期或会话已重置）。')
  return h(React.Fragment, null, media, fallback)
}

// 详情折叠（静态，普通函数直接求值）。
function MediaToolDetails({ args, taskId, resultText, transcript }) {
  const source = args.prompt || args.text
  const hasText = resultText !== '' && resultText !== transcript
  if (!source && !taskId && !hasText && !transcript) return null
  return h('details', { className: 'eac-media-details' },
    h('summary', null, '详细信息'),
    h('div', { className: 'eac-media-details-body' },
      source ? h('section', { className: 'eac-media-section' },
        h('strong', null, args.prompt ? '提示词' : '文本'), h('pre', { className: 'eac-media-prompt' }, source)) : null,
      transcript ? h('section', { className: 'eac-media-section' },
        h('strong', null, '转写文本'), h('pre', { className: 'eac-media-prompt' }, transcript)) : null,
      taskId ? h('section', { className: 'eac-media-section' },
        h('strong', null, '任务号'), h('span', { className: 'eac-media-handle' }, taskId)) : null,
      hasText ? h('section', { className: 'eac-media-section' },
        h('strong', null, '结果文本'), h('pre', { className: 'eac-media-prompt' }, resultText)) : null))
}

// 等待 / 中断 / 提交未知：只给复制任务号与查询指引，不给重试或取消。
function mediaWaitingBody({ state, meta, taskId, resultText }) {
  const phase = MEDIA_INTERRUPT_PHASES[meta?.phase] ?? ''
  const warning = state === 'submission-unknown' || state === 'submitting'
    ? '创建请求可能已出站但未收到回执：请先用任务号查询，不要重复创建；重复创建可能再次计费。'
    : state === 'interrupted'
      ? `等待已中断${phase ? `（${phase}）` : ''}，任务可能仍在远端进行。复制下方查询指引，随时查看进度与结果。`
      : '任务仍在远端进行；停止等待不等于取消上游计费。'
  return h('div', { className: 'eac-media-waiting' },
    h('p', { className: 'eac-media-warning', role: state === 'submission-unknown' ? 'alert' : 'status' }, warning),
    meta?.phase === 'auth-changed' ? h('p', { className: 'eac-media-muted' }, '凭据已变化：请确认当前 Key / 账号后再查询原任务。') : null,
    resultText ? h('p', { className: 'eac-media-muted' }, resultText) : null,
    taskId ? h('div', { className: 'eac-media-actions' },
      h(MediaToolCopyButton, { key: 'copy-id', value: taskId, label: '复制任务号' }),
      h(MediaToolCopyButton, { key: 'copy-query', value: mediaQueryText(taskId), label: '复制查询指引' })) : null)
}

// 完成态：播放器（有同源 URL 才渲染）+ 下载 + 复制原文 + 详情。
function mediaDoneBody({ kind, meta, url, attachment, args, resultText, taskId }) {
  const filename = mediaFilename(attachment, text(meta?.mediaType, 64), kind)
  const source = args.prompt || args.text
  return h('div', { className: 'eac-media-done' },
    url ? MediaToolPlayer({ url, kind, name: filename })
      : h('p', { role: 'status' }, resultText || '媒体暂不可播放。'),
    h('div', { className: 'eac-media-actions' },
      url ? h('a', { className: 'eac-button', href: url, download: filename }, kind === 'audio' ? '下载音频' : '下载视频') : null,
      source ? h(MediaToolCopyButton, { value: source, label: kind === 'audio' ? '复制文本' : '复制提示词' }) : null),
    MediaToolDetails({ args, taskId, resultText }))
}

function mediaErrorBody({ kind, meta, args, resultText, toolName, sessionId, sessions }) {
  const message = resultText || text(meta?.message, 300) || '媒体工具调用失败。'
  // 只有宿主明确「未提交」（retryable: true）才允许重试；结果不明一律不给。
  const canRetry = (kind === 'video' || kind === 'audio') && meta?.retryable === true
    && (kind === 'audio' ? args.text !== '' : args.prompt !== '')
  return h('div', { className: 'eac-media-error' },
    h('p', { role: 'alert' }, message),
    canRetry ? h(MediaToolRetryButton, { sessionId, sessions, content: mediaFollowUp(toolName, args, kind), label: '重试', busyLabel: '发送中…' }) : null)
}

function MediaToolView(props) {
  const owner = props.owner ?? props
  const { phase, block, toolName, sessionId } = owner
  const sessions = props.sessions
  const title = props.mediaToolTitle
  const kind = props.mediaToolKind ?? 'video'
  const settled = phase === 'result' || (phase === undefined && block?.kind === 'tool-result')
  const failed = settled && block?.isError === true
  const meta = settled ? mediaMeta(block) : {}
  const args = mediaArgs(block)
  const resultText = settled ? mediaText(block?.content) : ''
  const state = settled ? mediaStateOf(meta, failed) : ''
  const status = !settled
    ? { label: kind === 'transcribe' ? '转写中…' : kind === 'audio' ? '合成中…' : '生成中…', tone: 'busy' }
    : MEDIA_STATES[state] ?? MEDIA_STATES.done
  const taskId = text(meta.taskId, 64) || text(meta.mediaId, 64)
  // 播放绑定以 meta.mediaId 为准（设计：taskId 与 mediaId 同值）；缺席时不播放。
  const mediaId = text(meta.mediaId, 64) || text(meta.taskId, 64)
  const attachment = mediaAttachment(meta)
  const url = state === 'done' ? mediaUrl(meta.mediaUrl, sessionId, mediaId) : ''
  const specLine = settled ? mediaSpecLine(meta, attachment, kind) : ''

  let body
  if (!settled) {
    const source = args.prompt || args.text
    body = h('div', { className: 'eac-media-pending' },
      source ? h('pre', { className: 'eac-media-prompt' }, source)
        : h('span', { className: 'eac-media-muted', role: 'status' }, '正在接收参数…'),
      h('progress', { className: 'eac-media-progress', 'aria-label': status.label }),
      // P1 不提供单工具取消：session.cancel 取消的是整个会话，不能冒充单任务取消。
      kind === 'video'
        ? h('p', { className: 'eac-media-muted' }, '视频为异步任务；提交后可在结果中复制任务号查询进度。')
        : null)
  } else if (kind === 'transcribe') {
    const transcript = text(meta.text, 20000) || resultText
    body = failed
      ? mediaErrorBody({ kind, meta, args, resultText, toolName, sessionId, sessions })
      : h('div', { className: 'eac-media-done' },
        transcript ? h('pre', { className: 'eac-media-prompt' }, transcript) : h('p', { role: 'status' }, '没有转写文本。'),
        transcript ? h('div', { className: 'eac-media-actions' },
          h(MediaToolCopyButton, { value: transcript, label: '复制转写文本' })) : null,
        MediaToolDetails({ args, taskId, resultText, transcript }))
  } else if (kind === 'video-status' && Array.isArray(meta.tasks)) {
    // 任务列表：逐条渲染状态与复制入口；done 且带同源 URL 的任务可播放。
    body = meta.tasks.length === 0
      ? h('p', { className: 'eac-media-muted', role: 'status' }, '当前会话没有视频任务。')
      : h('div', { className: 'eac-media-tasklist' }, meta.tasks.slice(0, 20).map((task, index) => {
      const item = task && typeof task === 'object' && !Array.isArray(task) ? task : {}
      const itemState = mediaStateOf(item, false)
      const itemId = text(item.taskId, 64) || text(item.mediaId, 64)
      const itemMediaId = text(item.mediaId, 64) || text(item.taskId, 64)
      const itemUrl = itemState === 'done' ? mediaUrl(item.mediaUrl, sessionId, itemMediaId) : ''
      const itemStatus = MEDIA_STATES[itemState] ?? MEDIA_STATES.done
      return h('div', { className: 'eac-media-task', key: itemId || index },
        h('div', { className: 'eac-media-head' },
          h('span', { className: 'eac-media-status', 'data-tone': itemStatus.tone, role: 'status' }, itemStatus.label),
          itemId ? h('span', { className: 'eac-media-handle' }, itemId) : null),
        MEDIA_WAITING_STATES.has(itemState)
          ? mediaWaitingBody({ state: itemState, meta: item, taskId: itemId, resultText: '' })
          : itemState === 'done'
            ? mediaDoneBody({ kind: 'video', meta: item, url: itemUrl, attachment: mediaAttachment(item), args: { prompt: '', text: '' }, resultText: text(item.message, 300), taskId: itemId })
            : h('p', { className: 'eac-media-muted' }, text(item.message, 300) || itemStatus.label))
    }))
  } else if (state === 'failed') {
    body = mediaErrorBody({ kind, meta, args, resultText, toolName, sessionId, sessions })
  } else if (MEDIA_WAITING_STATES.has(state)) {
    body = mediaWaitingBody({ state, meta, taskId, resultText })
  } else if (state === 'done') {
    body = mediaDoneBody({ kind, meta, url, attachment, args, resultText, taskId })
  } else {
    // canceled / task-expired 是远程终态：如实呈现，不给重试。
    body = h('div', { className: 'eac-media-error' },
      h('p', { role: 'status' }, resultText || text(meta.message, 300) || status.label))
  }

  return h('section', { className: 'eac-media-result', 'aria-label': title },
    h('header', { className: 'eac-media-head' },
      h('strong', { className: 'eac-media-title' }, title),
      h('span', { className: 'eac-media-status', 'data-tone': status.tone, role: 'status' }, status.label)),
    specLine ? h('div', { className: 'eac-media-spec' }, specLine) : null,
    body)
}

// 稳定的 sessions 引用座：基础卡注册一次（键不重复），sessions 服务后到时只更新
// 引用，inject() 每次渲染读当前值。服务缺席时返回 null，重试按钮自动隐藏，
// 复制任务号 / 查询指引等基础动作不受影响。
function createMediaSessionsFacade(initial) {
  let current = initial && typeof initial.binding === 'function' ? initial : null
  return {
    get: () => current,
    set(service) { current = service && typeof service.binding === 'function' ? service : null },
  }
}

function registerMediaToolViews(ctx) {
  const facade = createMediaSessionsFacade(null)
  // 基础卡无条件注册一次：不依赖 sessions 服务是否缺席。单个 key 注册冲突
  //（如同名 toolview 已被其它插件占用）只跳过该 key，不中断整个 generator。
  ctx.slots.inject(MEDIA_TOOL_SLOT, function* () {
    for (const [key, meta] of Object.entries(MEDIA_TOOLS)) {
      let dispose
      try {
        dispose = ctx.slots.register({
          name: MEDIA_TOOL_SLOT, key,
          inject: () => ({ mediaToolTitle: meta.title, mediaToolKind: meta.kind, sessions: facade.get() }),
        }, MediaToolView)
      } catch { continue }
      yield dispose
    }
  })
  // sessions 服务存在时更新引用（重试入口随之可用）；缺席 / 注入失败只保留基础卡。
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['sessions'], scope => {
        facade.set(scope.sessions)
        return () => facade.set(null)
      })
    } catch { /* 服务缺席：基础卡已注册，重试按钮隐藏 */ }
  }
}

// ── src/client/settings.js ──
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

function Settings({ ctx }) {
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

function apply(ctx) {
  if (typeof ctx.effect === 'function') ctx.effect(installStyles, 'unified-router: styles')
  ctx.slots.inject('settings.section', () => {
    ctx.slots.register({ name: 'settings.section', id: 'unified-router', order: 23, label: 'Unified Router', inject: () => ({ ctx }) }, Settings)
  })
  registerContextPill(ctx)
  registerQuotaPill(ctx)
  registerImageToolViews(ctx)
  registerMediaToolViews(ctx)
}
  return { name: 'dsh-unified-router', inject: ['slots', 'connection'], apply, createRouterStore, safeLoginUrl, filterModels, claimMessage, checkinEntry }
  },
})
