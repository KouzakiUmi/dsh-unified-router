// 千问办公个人版的目录与积分数据边界。无网络、凭据或注册副作用。
import { modelTokenValue, PLAN_EFFORTS } from '../sensenova-params.js'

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
  return { efforts, ...(defaultEffort ? { defaultEffort } : {}) }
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
    name: label(row.display_name, row.key),
    context: tokens(row.max_input_tokens),
    output: tokens(row.max_output_tokens),
    rate,
    ...(typeof row.is_vl === 'boolean' ? { attachment: row.is_vl } : {}),
    ...(row.is_reasoning === true ? { reasoning: true } : {}),
    ...parseEfforts(row),
  }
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

export function parseQwenWorkPersonalUsage(accountContext, wallets) {
  const account = readData(accountContext)
  if (!record(account?.plan) || account.plan.user_type !== 'personal' ||
    account.user?.is_biz === true || account.user?.isBiz === true) return null
  const balance = nonnegative(account.quota?.remaining)
  const wallet = readData(wallets)
  const windows = walletNames.flatMap(([field, name]) => {
    const remaining = nonnegative(wallet?.[field]?.total_balance)
    return remaining === null ? [] : [{ name, balance: remaining, unit: '积分' }]
  })
  return { plan: label(account.plan.name), balance, unit: '积分', windows }
}
