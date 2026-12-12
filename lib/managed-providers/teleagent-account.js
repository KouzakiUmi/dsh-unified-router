// 补充查询只读。额度以用户中心为准，不把订阅名称、上限或统计明细当余额。
const agreementTypes = new Set(['safety_compliance', 'privacy_notice', 'internal_specification'])

function plansOf(benefits) {
  if (!Array.isArray(benefits?.currentPlan)) return null
  return benefits.currentPlan.filter(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    const enterprise = item.bizScope != null
      ? String(item.bizScope).toLowerCase() === 'enterprise'
      : /企业|enterprise|\bent[_-]/i.test([item.planName, item.planCode, item.displayName].join(' '))
    return !enterprise || item.isBound === true
  })
}

export function teleAgentAccountDetails(center, { settings, agreements, benefits, overview }, date) {
  const unavailable = []
  const info = {}
  const concurrent = center?.max_concurrent_tasks
  if (concurrent === null || (Number.isSafeInteger(concurrent) && concurrent >= 0)) info.concurrency = concurrent
  const metering = settings?.features?.metering_billing_enabled
  const improvement = settings?.toggles?.experience_improvement_enabled
  if (typeof metering === 'boolean') info.billing = metering ? 'metering' : 'token'
  if (typeof improvement === 'boolean') info.improvement = improvement
  if (info.billing === undefined && info.improvement === undefined) unavailable.push('settings')

  if (Array.isArray(agreements?.items)) {
    const pending = agreements.items.filter(item => agreementTypes.has(item?.agreement_type)
      && item.need_resign === true && item.accepted !== true && item.display_mode !== 'none')
    info.pending = [...new Set(pending.map(item => item.agreement_type))]
  } else unavailable.push('agreements')

  const plans = plansOf(benefits)
  if (!plans) unavailable.push('benefits')
  if (plans?.length && plans.every(p => p.isSuspended === true)) info.suspended = true
  const daily = {}
  for (const key of ['pointsUsed', 'taskCount', 'callCount']) {
    const raw = overview?.[key]
    const value = typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw
    if (Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER &&
      (key === 'pointsUsed' || Number.isInteger(value))) daily[key] = value
  }
  if (Object.keys(daily).length) info.daily = { date, ...daily }
  else unavailable.push('overview')
  const names = (plans ?? []).filter(p => p.isSuspended !== true)
    .map(p => p.displayName || p.planName)
    .filter(name => typeof name === 'string' && name.trim()).map(name => name.trim().slice(0, 80))
  if (unavailable.length) info.unavailable = unavailable
  return { serviceInfo: info, plan: [...new Set(names)].join(' / ').slice(0, 120) }
}
