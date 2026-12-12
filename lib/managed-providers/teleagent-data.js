// 目录与个人积分的解析。只消费已授权账号的上游数据，不生成未核实的条目。
//
// 目录形状实测（docs/TELEAGENT-LOGIN-FLOW.md §5）：`{schemaVersion, version, lang, groups}`，
// 缓存的组别字段是 category，远端同时兼容 kind 和旧版扁平 models。
// preset 组的上下文由用户设定的 `presetContextLength` 覆盖（官方同口径）。
const number = value => {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) value = Number(value)
  return Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null
}
const limit = n => Number.isSafeInteger(n) && n > 0 && n <= 10_000_000 ? n : null
const name = value => typeof value === 'string' ? value.trim().slice(0, 80) : ''
// 官方渲染端保留的三个内部模型不属于用户目录，云端同名也不能用于选号。
const reservedIds = new Set(['constructor', 'prototype', 'chat-lite', 'chat-nano', 'tele-safety-answer'])
const validId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) && !reservedIds.has(id)

// 预置模型的可选上下文档位（官方客户端「模型设置 → 预置模型 → 上下文长度」实测五档）。
// 尝鲜模型不给档位：它们各自声明固定上下文，官方也不在该组提供这个下拉。
export const TELEAGENT_PRESET_CONTEXT_TIERS = Object.freeze([200000, 400000, 600000, 800000, 1000000])

// 兜底表只服务「拉不到上游」，条目是 2026-12-12 本机真拉结果，不额外编造。
// 图片支持：2026-12-12 用户确认官方客户端全部模型可传图（真拉快照当时只标记了
// Qwen4-Max / Kimi K3.1 Pro），兜底表统一 attachment: true；真拉目录仍按上游
// `capabilities.input.image` 为准。
export const TELEAGENT_FALLBACK_MODELS = Object.freeze([
  { id: 'chat-pro', name: '智能', contextWindow: 400000, maxOutputLength: 65536, attachment: true, rate: 0.6, contextOptions: TELEAGENT_PRESET_CONTEXT_TIERS },
  { id: 'chat-flagship', name: '旗舰', contextWindow: 400000, maxOutputLength: 65536, attachment: true, rate: 1.0, contextOptions: TELEAGENT_PRESET_CONTEXT_TIERS },
  { id: 'chat-flash', name: '极速', contextWindow: 400000, maxOutputLength: 65536, attachment: true, rate: 0.2, contextOptions: TELEAGENT_PRESET_CONTEXT_TIERS },
  { id: 'xing4.1-preview', name: 'Xing4.1-Preview', contextWindow: 1024000, maxInputLength: 896000, maxOutputLength: 128000, attachment: true },
  { id: 'qwen4-max', name: 'Qwen4-Max', contextWindow: 200000, maxOutputLength: 65536, attachment: true, rate: 2.1 },
  { id: 'kimi-k3.1-pro-a', name: 'Kimi K3.1 Pro', contextWindow: 200000, maxOutputLength: 65536, attachment: true, rate: 4.3 },
].map(row => Object.freeze({ ...row, protocol: 'openai-completions' })))

const fallbackById = new Map(TELEAGENT_FALLBACK_MODELS.map(row => [row.id, row]))
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const firstText = (...values) => values.find(value => typeof value === 'string' && value.trim())
const categoryOf = item => firstText(item?.category, item?.kind)
const validCategory = category => category === 'preset' || category === 'frontier'
const ordered = items => items.map((item, i) => ({ item, order: limit(item?.order) ?? i + 1 }))
  .sort((a, b) => a.order - b.order).map(({ item }) => item)

// 3.2.0 的 rte / ete 按两类模型分组，以组内最小序号决定组序。
function flatGroups(models) {
  const groups = new Map()
  for (const model of ordered(models)) {
    const category = categoryOf(model)
    if (!validCategory(category)) continue
    if (!groups.has(category)) groups.set(category, { category, models: [] })
    groups.get(category).models.push(model)
  }
  return [...groups.values()]
}

function catalogModel(model, preset, flat, presetContextLength) {
  const id = flat ? firstText(model?.model, model?.modelID, model?.id) : model?.modelID
  if (!validId(id)) return null
  const known = fallbackById.get(id)
  const limits = flat && !preset ? model.context_limit ?? model.limits : model.limits
  if (limits != null && !record(limits)) return null
  // 缺省值才补齐。不能把明确非法的限制改成一个更大的窗口。
  for (const field of ['context', 'output', 'input']) {
    if (limits?.[field] != null && !limit(limits[field])) return null
  }
  const chosen = preset && TELEAGENT_PRESET_CONTEXT_TIERS.includes(presetContextLength) ? presetContextLength : null
  const context = chosen ?? limits?.context ?? known?.contextWindow ?? (flat ? (preset ? 400000 : 200000) : null)
  const output = limits?.output ?? known?.maxOutputLength ?? (flat ? 65536 : null)
  const inputLimit = chosen ?? limits?.input ?? (limits?.context == null ? known?.maxInputLength : null)
  if (!context || !output || output > context || inputLimit > context) return null
  const input = model.capabilities?.input
  const label = flat ? firstText(model.display_name, model.displayName, model.name) : model.displayName
  const multiplier = model.creditMultiplier ?? model.points_multiplier
  const rate = number(typeof multiplier === 'string' ? multiplier.trim() : multiplier)
  // 扁平目录默认开启工具增量，behavior 优先于 options。分组目录仅采纳明确声明。
  const toolStream = flat
    ? [model.behavior?.toolStream, model.behavior?.tool_stream, model.options?.toolStream, model.options?.tool_stream]
      .find(value => typeof value === 'boolean') ?? true
    : model.behavior?.toolStream === true
  return {
    id, name: name(label) || known?.name || id,
    contextWindow: context, maxOutputLength: output,
    ...(inputLimit != null ? { maxInputLength: inputLimit } : {}),
    attachment: Array.isArray(input) ? input.includes('image') : input?.image === true,
    ...(toolStream ? { toolStream: true } : {}),
    ...(rate !== null ? { rate } : {}),
    ...(preset ? { contextOptions: [...TELEAGENT_PRESET_CONTEXT_TIERS] } : {}),
    protocol: 'openai-completions',
  }
}

// 结构不符或全为无效项时返回 null，避免清空上次可用目录。明确空目录才返回 []。
export function teleAgentCatalog(catalog, { presetContextLength } = {}) {
  if (!record(catalog) || (catalog.schemaVersion !== undefined && catalog.schemaVersion !== 1)) return null
  if (catalog.version !== undefined && !firstText(catalog.version)) return null
  if (catalog.lang !== undefined && typeof catalog.lang !== 'string') return null
  const flat = Array.isArray(catalog.models)
  if (!flat && !Array.isArray(catalog.groups)) return null
  const groups = flat ? flatGroups(catalog.models) : ordered(catalog.groups)
  if (catalog.version && (flat ? !catalog.models.length : catalog.schemaVersion === 1 &&
    groups.every(group => validCategory(categoryOf(group)) && Array.isArray(group.models) && !group.models.length))) return []
  const rows = new Map()
  for (const group of groups) {
    const category = categoryOf(group)
    if (!validCategory(category) || !Array.isArray(group.models)) continue
    for (const model of flat ? group.models : ordered(group.models)) {
      const row = catalogModel(model, category === 'preset', flat, presetContextLength)
      if (row && !rows.has(row.id)) rows.set(row.id, row)
    }
  }
  return rows.size ? [...rows.values()] : null
}

export function teleAgentQuota(data) {
  const balance = number(data?.current_points_balance)
  if (balance === null) return { error: 'upstream_error' }
  const windows = []
  for (const item of Array.isArray(data.activities) ? data.activities : []) {
    const remaining = number(item?.remaining_activity_points)
    const total = number(item?.total_activity_points)
    if (!name(item?.name) || remaining === null) continue
    windows.push({
      name: name(item.name), balance: remaining, unit: '积分',
      ...(total !== null && total >= remaining ? { limit: total } : {}),
    })
    if (windows.length === 16) break
  }
  // 总额由服务端给出。活动列表可能不完整，不累加分池、不反推本次扣分。
  return { plan: name(data.plan_display_name), balance, unit: '积分', windows }
}
