// 目录与个人积分的解析。只消费已授权账号的上游数据，不生成未核实的条目。
//
// 目录形状实测（docs/TELEAGENT-LOGIN-FLOW.md §5）：`{schemaVersion, version, lang, groups}`，
// 组别字段是 **`category`**（`preset` / `frontier`），不是 `kind`。
// preset 组的上下文由用户设定的 `presetContextLength` 覆盖（官方同口径）。
const number = value => {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) value = Number(value)
  return Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null
}
const limit = n => Number.isSafeInteger(n) && n > 0 && n <= 10_000_000 ? n : null
const name = value => typeof value === 'string' ? value.trim().slice(0, 80) : ''
const validId = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(id) &&
  !['constructor', 'prototype'].includes(id)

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
  { id: 'xing4.1-preview', name: 'Xing4.1-Preview', contextWindow: 1024000, maxOutputLength: 128000, attachment: true },
  { id: 'qwen4-max', name: 'Qwen4-Max', contextWindow: 200000, maxOutputLength: 65536, attachment: true, rate: 2.1 },
  { id: 'kimi-k3.1-pro-a', name: 'Kimi K3.1 Pro', contextWindow: 200000, maxOutputLength: 65536, attachment: true, rate: 4.3 },
].map(row => Object.freeze({ ...row, protocol: 'openai-completions' })))

/**
 * 解析账号目录。`catalog` 是上游 `state.catalog`（或同形对象）。
 * 结构不符返回 null（调用方据此回落缓存或兜底表），不返回半份目录。
 */
export function teleAgentCatalog(catalog, { presetContextLength } = {}) {
  const groups = catalog?.groups
  if (!Array.isArray(groups) || !groups.length) return null
  const fallbackById = new Map(TELEAGENT_FALLBACK_MODELS.map(row => [row.id, row]))
  const rows = new Map()
  for (const group of groups) {
    if (!Array.isArray(group?.models)) return null
    const preset = group.category === 'preset'
    for (const model of group.models) {
      const id = model?.modelID
      if (!validId(id)) return null
      if (rows.has(id)) continue
      const input = model.capabilities?.input
      const rate = number(model.creditMultiplier)
      const declared = limit(model.limits?.context)
      // 优先级：presetContextLength > 固定表 > 上游声明。
      const chosen = preset && limit(presetContextLength)
      const fixed = fallbackById.get(id)
      const context = (chosen && TELEAGENT_PRESET_CONTEXT_TIERS.includes(chosen) ? chosen : 0)
        || fixed?.contextWindow || declared
      const output = fixed?.maxOutputLength ?? limit(model.limits?.output)
      if (!context || !output) return null
      rows.set(id, {
        id, name: name(model.displayName) || id,
        contextWindow: context, maxOutputLength: output,
        attachment: Array.isArray(input) ? input.includes('image')
          : typeof input?.image === 'boolean' ? input.image : false,
        ...(rate !== null ? { rate } : {}),
        ...(preset ? { contextOptions: [...TELEAGENT_PRESET_CONTEXT_TIERS] } : {}),
        protocol: 'openai-completions',
      })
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
