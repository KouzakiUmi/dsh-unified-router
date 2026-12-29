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
export const apiQuotaAmount = value => {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed || !/^\d+(?:\.\d+)?$/.test(trimmed)) return null
    value = Number(trimmed)
  }
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}
export const apiQuotaClampedAmount = value => {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^-\d+(?:\.\d+)?$/.test(trimmed)) return 0
  } else if (typeof value === 'number' && Number.isFinite(value) && value < 0) {
    return 0
  }
  return apiQuotaAmount(value)
}
export function apiQuotaWindow(id, used, limit, remaining, resetInMs) {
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
export function apiQuotaGift(modelId, used, limit, remaining, unit) {
  if (typeof modelId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(modelId)) return null
  used = apiQuotaAmount(used); limit = apiQuotaAmount(limit); remaining = apiQuotaAmount(remaining)
  if (remaining === null && used !== null && limit !== null) remaining = Math.max(0, limit - used)
  if (used === null && remaining === null) return null
  const rawUnit = typeof unit === 'string' ? unit.trim() : ''
  const normalizedUnit = GIFT_UNITS[rawUnit] ?? GIFT_UNITS[rawUnit.toUpperCase()] ?? ''
  return { modelId, used, limit, remaining, unit: normalizedUnit }
}

export function apiQuotaPlan(value) {
  const label = typeof value === 'string' ? value.trim() : ''
  // 套餐名常含连字符/下划线（StepFun 的 `Token-Pro-季付-官方原价`）：旧字符类不含
  // `-`，整条套餐名会被静默丢掉，界面只剩窗口不显示套餐。
  return /^[\p{L}\p{N}][\p{L}\p{N} +·._-]{0,79}$/u.test(label) ? label : ''
}

export const API_QUOTA_WINDOW_IDS = Object.freeze([
  'weekly-points', 'window-points', 'monthly-credits', 'window-credits', 'pack-credits',
  'monthly-tokens', 'window-percent', 'weekly-percent', 'monthly-percent', 'pack-percent',
  'weekly-requests', 'window-requests',
])

export const API_QUOTA_LABELS = Object.freeze({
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
export function apiQuotaCap(row) {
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

export function projectApiKeyQuota(value) {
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

export function projectApiKeyRateLimit(value) {
  if (!Number.isSafeInteger(value?.until) || value.until <= 0) return null
  return { until: value.until, reason: ['rpm', 'tpm'].includes(value.reason) ? value.reason : 'unknown', estimated: value.estimated === true }
}
