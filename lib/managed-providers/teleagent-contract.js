// 只允许账号页需要的枚举和计数。协议正文、链接、版本、账号设置原文不进入快照。
export function managedServiceFields(provider, value) {
  if (provider !== 'teleagent' || !value || typeof value !== 'object') return {}
  const info = {}
  const { concurrency, billing, improvement, pending, suspended, unavailable } = value
  if (concurrency === null || (Number.isSafeInteger(concurrency) && concurrency >= 0)) info.concurrency = concurrency
  const missing = ['settings', 'agreements', 'benefits', 'overview'].filter(k => Array.isArray(unavailable) && unavailable.includes(k))
  if (missing.length) info.unavailable = missing
  if (!missing.includes('settings')) {
    if (billing === 'metering' || billing === 'token') info.billing = billing
    if (typeof improvement === 'boolean') info.improvement = improvement
  }
  if (!missing.includes('benefits') && suspended === true) info.suspended = true
  const daily = value.daily
  if (!missing.includes('overview') && typeof daily?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(daily.date)) {
    const stats = {}
    for (const key of ['pointsUsed', 'taskCount', 'callCount']) {
      const count = daily[key]
      if (Number.isFinite(count) && count >= 0 && count <= Number.MAX_SAFE_INTEGER &&
        (key === 'pointsUsed' || Number.isInteger(count))) stats[key] = count
    }
    if (Object.keys(stats).length) info.daily = { date: daily.date, ...stats }
  }
  if (!missing.includes('agreements') && Array.isArray(pending)) {
    info.pending = ['privacy_notice', 'internal_specification', 'safety_compliance'].filter(k => pending.includes(k))
  }
  return Object.keys(info).length ? { serviceInfo: info } : {}
}
