import { projectApiKeyQuota } from '../apikey-quota-projection.js'
import { amount, dataTime, finite, list, number, percentText, text, tightest, timeText, windowDetails } from './readings.js'

const API_PERIOD = { window: '5 小时', weekly: '周', monthly: '月度', pack: '积分包' }
const API_UNIT = { tokens: 'Token', requests: '次', points: '积分', credits: '积分' }
const quotaStatus = { 'needs-console': '未配置控制台会话', expired: '控制台会话已过期', error: '额度读取失败' }
const sampledAt = (sample, entry) => dataTime(sample?.updatedAt) ?? dataTime(entry?.at)
const statusOf = (entry, known) => entry?.stale ? known ? '显示上次结果' : '额度读取失败' : known ? '' : '暂无额度数据'

// 独立 Key 账单：上游直读**可用余额**时以可用金额为主（`used` 是开销，不是余额），
// 与控制台余额及积分窗口分开。上游只给余额时 `used` / `limit` 是 null —— 不填 0，
// 不把「仅含余额」显示成「已用 0 元」。没有 `available` 读数的渠道（如 Agnes）形状不变。
function keyUsage(spec, balance, entry) {
  if (!balance || balance.error || !['USD', 'CNY'].includes(balance.unit)) return null
  const available = finite(balance.available)
  const used = finite(balance.used), limit = finite(balance.limit)
  if (used === null && available === null) return null
  const money = n => (balance.unit === 'USD' ? '$' : '¥') + number(n)
  if (available !== null) {
    // 比例一律是**剩余**比例；`summary` 用金额时面板不挂「剩余额度」副标题。
    const fraction = limit > 0 ? Math.max(0, Math.min(1, available / limit)) : null
    return { at: sampledAt(balance, entry), hasReading: true, configured: true, fraction, summary: money(available),
      details: [['可用余额', money(available)], ...(used === null ? [] : [['已用额度', money(used)]]), ...(limit === null ? [] : [['总额度', money(limit)]])],
      status: statusOf(entry, true) }
  }
  const fraction = limit > 0 ? Math.max(0, 1 - used / limit) : null
  const free = spec.capabilities.freeTier && used === 0 && !limit
  return { at: sampledAt(balance, entry), hasReading: true, configured: true, fraction, summary: free ? '免费用户' : fraction !== null ? percentText(fraction) : `已用 ${money(used)}`,
    details: free ? [] : [['已用额度', money(used)], ...(limit === null ? [] : [['总额度', money(limit)]])], status: statusOf(entry, true) }
}

export function apiChannel(doc, spec, model) {
  const entry = doc?.entries?.[`${spec.id}/apikey.snapshot`], snapshot = entry?.value
  const quota = projectApiKeyQuota(snapshot?.quota)
  const configured = snapshot?.hasApiKey === true || snapshot?.hasConsoleSession === true || quota?.status === 'ready' || quota?.status === 'expired'
  if (quota?.status !== 'ready') {
    const usage = keyUsage(spec, snapshot?.balance, entry)
    if (usage) return usage
    return { configured, status: spec.capabilities.quota === false ? '不支持额度查询' : quotaStatus[quota?.status] ||
      (snapshot?.balance?.error || entry?.stale ? '额度读取失败' : !configured && snapshot?.hasApiKey === false ? '未配置 API Key' : '暂无额度数据') }
  }
  const { windows, balance, plan = '', caps = [] } = quota
  const at = sampledAt(quota, entry)
  const readings = [balance, ...windows.flatMap(w => [w.used, w.limit, w.remaining])].filter(Number.isFinite)
  const free = spec.capabilities.freeTier && readings.length > 0 && readings.every(n => n === 0)
  if (free) return { configured, hasReading: true, at, plan, summary: '免费用户', status: statusOf(entry, true) }
  const preferCredits = spec.capabilities.preferCreditsWindows && windows.some(w => w.id.endsWith('-credits') && w.limit > 0)
  const ratio = w => w.id.endsWith('-percent') ? (w.remaining !== null ? w.remaining : 100 - w.used) / 100 : w.limit > 0 && w.remaining !== null ? Math.min(1, w.remaining / w.limit) : null
  const primary = windows.filter(w => !preferCredits || !w.id.endsWith('-requests'))
  const fraction = balance === null ? tightest(primary.map(ratio)) : null
  const unitFor = kind => kind === 'credits' && spec.capabilities.creditMillions ? 'Credit' : API_UNIT[kind] ?? ''
  const details = windows.flatMap(w => {
    const [period, kind] = w.id.split('-'), label = windows.length > 1 ? API_PERIOD[period] : ''
    const reset = at !== null && w.resetInMs ? at + w.resetInMs : null
    if (kind === 'percent') {
      const prefix = label ? `${label} · ` : ''
      return [...(windows.length > 1 || balance !== null ? [[prefix + '剩余', percentText(ratio(w))]] : []), ...(reset ? [[prefix + '重置', timeText(reset)]] : [])]
    }
    return windowDetails({ remaining: w.remaining, limit: w.limit, amount: w.used, resetsAt: reset }, label, { unit: unitFor(kind) })
  })
  const gifts = list(quota.gifts).filter(g => !model || g.modelId === model)
  for (const gift of gifts) details.push([model ? '模型赠送额度' : `${gift.modelId} · 赠送额度`,
    gift.remaining !== null ? amount(gift.remaining, gift.unit) : `已用 ${amount(gift.used, gift.unit)}`])
  // 模型专属额度池（Step Plan 的 DeepSeek 池等）：跟随模型时只列适用的池；控制台给出
  // 真实已用/剩余时按窗口口径展示并参与摘要（专属池是该模型的实际瓶颈），只有推算上限时只报上限。
  const capFractions = []
  for (const cap of list(caps).filter(c => !model || c.modelId === model)) {
    const unit = spec.capabilities.creditMillions ? 'Credit' : ''
    const label = (cap.label || `${cap.modelId} 月度上限`) + (cap.stale === true ? '（上次读取）' : '')
    const remaining = finite(cap.remaining)
    if (remaining === null && finite(cap.used) === null) {
      details.push([label, `${amount(cap.limit, unit)}${cap.sharePercent ? ` · 月度总额度的 ${cap.sharePercent}%` : ''}`])
      continue
    }
    const capAt = Number.isFinite(cap.observedAt) ? cap.observedAt : at
    const reset = capAt !== null && cap.resetInMs ? capAt + cap.resetInMs : null
    details.push(...windowDetails({ remaining, limit: cap.limit, amount: cap.used, resetsAt: reset }, label, { unit }))
    if (model && remaining !== null && cap.limit > 0) capFractions.push(Math.min(1, remaining / cap.limit))
  }
  const first = primary[0], firstUnit = first ? unitFor(first.id.split('-')[1]) : ''
  const hasReading = balance !== null || windows.length > 0 || gifts.length > 0
  const bounded = capFractions.length ? tightest([fraction, ...capFractions]) : fraction
  const summary = balance !== null ? `¥${number(balance)}` : bounded !== null ? percentText(bounded) :
    first ? first.remaining !== null ? amount(first.remaining, firstUnit) : `已用 ${amount(first.used, firstUnit)}` : gifts.length ? '模型赠送额度' : '—'
  return { configured, hasReading, summary, fraction: bounded, plan, details, at: hasReading ? at : null, status: statusOf(entry, hasReading) }
}

export function planChannel(doc, spec, model) {
  const entry = doc?.entries?.[`${spec.id}/plan.snapshot`], snapshot = entry?.value, quota = snapshot?.quota
  const configured = snapshot?.hasApiKey === true || ['ready', 'expired'].includes(quota?.status)
  if (quota?.status !== 'ready') return { configured, status: quotaStatus[quota?.status] ?? statusOf(entry, false) }
  const matches = list(quota.pools).filter(p => p && (!model || list(p.modelIds).includes(model)))
  const dedicated = model ? matches.filter(p => ['dedicated', 'flash'].includes(text(p.poolType).toLowerCase())) : []
  const pools = dedicated.length ? dedicated : matches, plan = text(quota.plan)
  if (!pools.length) return { configured, plan, status: model ? '当前模型没有匹配的积分池' : statusOf(entry, false) }
  const details = [], fractions = [], grants = [], remaining = []
  for (const pool of pools) {
    const prefix = pools.length > 1 ? [text(pool.name) || '积分池'] : []
    const windows = [[pool.window5h, '5 小时'], [pool.window7d, '7 天']].filter(([w]) => w && finite(w.remaining) !== null)
    for (const [w, period] of windows) {
      const label = [...prefix, ...(windows.length > 1 ? [period] : [])].join(' · ')
      const value = finite(w.remaining), limit = finite(w.limit)
      remaining.push(value)
      if (limit > 0) fractions.push(Math.min(1, value / limit))
      details.push(...windowDetails({ remaining: value, limit, resetsAt: finite(w.resetAt) * 1000 }, label, { unit: '积分' }))
    }
    const grant = finite(pool.grantBalance)
    if (grant !== null) {
      grants.push(grant)
      details.push([[...prefix, '赠送积分'].join(' · '), number(grant)])
      const expiry = timeText(finite(pool.nearestGrantExpiry) * 1000)
      if (grant > 0 && expiry) details.push([[...prefix, '赠送到期'].join(' · '), expiry])
    }
  }
  const fraction = tightest(fractions), hasReading = remaining.length > 0 || grants.length > 0
  const summary = fraction !== null ? percentText(fraction) : remaining.length ? amount(tightest(remaining), '积分') :
    grants.length === 1 ? amount(grants[0], '积分') : grants.length ? `${grants.length} 个积分池` : '—'
  return { configured, hasReading, fraction, summary, details, at: hasReading ? sampledAt(quota, entry) : null,
    plan: plan || (pools.length === 1 ? text(pools[0].name) : ''), status: statusOf(entry, hasReading) }
}
