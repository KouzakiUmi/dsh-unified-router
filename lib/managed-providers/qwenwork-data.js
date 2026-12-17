// 千问办公个人版的目录与积分数据边界。无网络、凭据或注册副作用。
import { modelTokenValue, PLAN_EFFORTS } from '../sensenova-params.js'
import { nextChinaMidnight } from '../quota-evidence.js'

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
const tokens = value => modelTokenValue(value) ? value : null
const label = (value, fallback = '') => typeof value === 'string' ? value.trim().slice(0, 120) || fallback : fallback

function readData(payload) {
  if (!record(payload)) return null
  if (Object.hasOwn(payload, 'code') && !['ok', '200', 200].includes(payload.code)) return null
  return Object.hasOwn(payload, 'data') ? (record(payload.data) ? payload.data : null) : payload
}

function parseEfforts(row) {
  const policy = row.thinkingPolicy ?? row.thinking_policy
  const levels = policy?.levels
  if (record(levels)) {
    // 桌面目录的每个 level（含 auto）都带自己的 wire effort；auto 不是「省略 effort」，
    // 而是一个有声明值的档位（2026-12-08 活体探针：各 wire 档在旧推理入口均被接受，
    // 省略 effort 时上游自行兜底≈auto，但那不是声明）。把全部声明值发布为可选档位，
    // 默认 = default_level 的声明值；只发布 low/high 会丢掉 auto 对应的中档（用户报障）。
    const wire = {}
    for (const [level, spec] of Object.entries(levels)) {
      const raw = record(spec) ? spec.effort : undefined
      const value = raw === 'minimal' ? 'low' : raw
      if (PLAN_EFFORTS.includes(value)) wire[level] = value
    }
    const efforts = PLAN_EFFORTS.filter(level => Object.values(wire).includes(level))
    const declaredDefault = policy.default_level ?? policy.defaultLevel
    const defaultEffort = Object.hasOwn(wire, declaredDefault) ? wire[declaredDefault] : undefined
    // A desktop policy with no adjustable levels is not a legacy toggle.
    return { efforts, ...(defaultEffort ? { defaultEffort } : {}) }
  }
  const thinking = row.thinking_config
  const declared = thinking?.enabled?.efforts
  const defaultNames = []
  const efforts = PLAN_EFFORTS.filter(level => {
    if (level === 'off' && record(thinking)) return record(thinking.disabled)
    if (record(declared)) {
      if (!Object.hasOwn(declared, level) || !record(declared[level])) return false
      if (declared[level].is_default === true) defaultNames.push(level)
      return true
    }
    return !record(thinking) && Array.isArray(row.reasoning_efforts) && row.reasoning_efforts.includes(level)
  })
  const defaultEffort = defaultNames.length === 1 ? defaultNames[0] : null
  if (!efforts.length && !record(thinking) && row.is_reasoning === true) {
    return { efforts: ['off', 'medium'], defaultEffort: 'medium', thinkingPolicy: { toggle: true } }
  }
  return { efforts, ...(defaultEffort ? { defaultEffort } : {}) }
}

function parseContext(row) {
  const config = row.contextConfig ?? row.context_config
  const source = config?.availableContextWindows ?? config?.available_context_windows ?? config?.options ?? config?.values ?? config
  const entries = Array.isArray(source) ? source : record(source) ? Object.values(source) : []
  const available = row.availableContextWindows ?? row.available_context_windows
  const values = [...entries, ...(Array.isArray(available) ? available : [])]
  const cap = tokens(row.maxInputTokens ?? row.max_input_tokens)
  const marked = entries.find(entry => entry?.isDefault === true || entry?.is_default === true)
  const preferred = tokens(row.defaultContextWindow ?? row.default_context_window) ??
    tokens(marked?.token_count ?? marked?.tokenCount)
  const options = [...new Set(values.map(value => tokens(value?.tokenCount ?? value?.token_count ?? value))
    .filter(value => value !== null && (cap === null || value <= cap)))].sort((a, b) => a - b)
  // A ceiling only validates the offered settings; it is not itself a
  // selectable profile. Some catalogs declare only a window list.
  const context = preferred !== null && (cap === null || preferred <= cap) ? preferred : options.at(-1) ?? cap
  return { context, ...(options.length && context ? { contextOptions: [...new Set([...options, context])].sort((a, b) => a - b) } : {}) }
}

function usableKey(value) {
  return typeof value === 'string' && /^[\w.-]{1,128}$/.test(value) &&
    !['auto', 'default', '__proto__', 'prototype', 'constructor', '__hide_all__'].includes(value)
}

function parseModel(row) {
  const advertisedRate = nonnegative(row.price_factor)
  const promotion = row.promotion ?? row.prommotion
  const beforePromotion = nonnegative(promotion?.before_promotion_price_factor)
  const rate = advertisedRate === 0 && promotion?.active === true && beforePromotion > 0 ? null : advertisedRate
  return {
    id: row.key,
    name: label(row.display_name ?? row.displayName, row.key),
    ...parseContext(row),
    output: tokens(row.max_output_tokens ?? row.maxOutputTokens),
    rate,
    ...(typeof (row.is_vl ?? row.isVl) === 'boolean' ? { attachment: row.is_vl ?? row.isVl } : {}),
    ...((row.is_reasoning ?? row.isReasoning) === true ? { reasoning: true } : {}),
    ...parseEfforts(row),
  }
}

export function enrichQwenWorkCatalog(legacy, payload) {
  const source = readData(payload)
  if ((source?.schema_version ?? source?.schemaVersion) !== 2 || !Array.isArray(source.catalog)) return legacy
  const rows = new Map(source.catalog.filter(row => record(row) && usableKey(row.key) && row.enable !== false).map(row => [row.key, row]))
  return legacy.map(row => {
    const desktop = rows.get(row.id)
    if (!desktop) return row
    const data = parseModel(desktop)
    const hasPolicy = record(desktop.thinking_policy ?? desktop.thinkingPolicy)
    const next = { ...row }
    if (hasPolicy) {
      delete next.defaultEffort
      delete next.thinkingPolicy
      const { efforts, defaultEffort, thinkingPolicy } = data
      Object.assign(next, { efforts, ...(defaultEffort ? { defaultEffort } : {}), ...(thinkingPolicy ? { thinkingPolicy } : {}) })
    }
    if (data.contextOptions && data.contextOptions.every(value => row.context == null || value <= row.context)) {
      next.contextOptions = data.contextOptions
      next.context = data.context
    }
    return next
  })
}

export function parseQwenWorkCatalog(payload) {
  const source = readData(payload)
  if (!Array.isArray(source?.qwork)) return null
  const models = new Map()
  let recognized = source.qwork.length === 0
  for (const row of source.qwork.slice(0, 256)) {
    if (!record(row) || typeof row.key !== 'string') continue
    if (['auto', 'default'].includes(row.key)) { recognized = true; continue }
    if (!usableKey(row.key)) continue
    recognized = true
    if (row.enable === false || models.has(row.key)) continue
    models.set(row.key, parseModel(row))
  }
  return recognized ? [...models.values()] : null
}

const walletNames = [
  ['daily_credits', '每日积分'],
  ['monthly_credits', '月度积分'],
  ['longterm_credits', '长期积分'],
]

// 只认本次账号上下文中的个人套餐；历史昵称、积分或没有商务标志都不是身份证据。
export function parseQwenWorkPersonalUsage(accountContext) {
  const account = readData(accountContext)
  const user = account?.user, plan = account?.plan
  if (!record(plan) || plan.user_type !== 'personal' || !record(user)) return null
  if (Object.hasOwn(plan, 'userType') && plan.userType !== 'personal') return null
  if (['is_biz', 'isBiz'].some(key => Object.hasOwn(user, key) && user[key] !== false)) return null
  const ids = ['id', 'user_id', 'userId'].filter(key => Object.hasOwn(user, key)).map(key => user[key])
  const uid = ids[0]
  if (typeof uid !== 'string' || !uid.trim() || ids.some(id => id !== uid)) return null
  return { plan: label(plan.name), balance: nonnegative(account.quota?.remaining), unit: '积分' }
}

export function parseQwenWorkWallets(wallets) {
  const wallet = readData(wallets)
  // 日钱包按 UTC+8 自然日重置（上游不下发到期时间，按重置口径推导）；
  // 月度/长期钱包没有已确认的失效时刻，不推导。
  const dailyEnd = new Date(nextChinaMidnight(Date.now())).toISOString()
  return walletNames.flatMap(([field, name]) => {
    const remaining = nonnegative(wallet?.[field]?.total_balance)
    if (remaining === null) return []
    return [{ name, balance: remaining, unit: '积分', ...(field === 'daily_credits' ? { expiresAt: dailyEnd } : {}) }]
  })
}
