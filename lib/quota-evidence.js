// 总快照的新时间不能替一条查询失败、沿用旧余额的账号背书。
export const LOW_BALANCE_MAX_AGE_MS = 10 * 60_000
// 三个使用方共享时间戳校验，各自传入允许的最大毫秒龄，不互相延长有效期。
export const live = (at, now, maxAge) => Number.isSafeInteger(at) && at > 0 && at <= now && now - at <= maxAge
export const dayInChina = time => Math.floor((time + 8 * 3_600_000) / 86_400_000)
// 每日额度的自然日失效时刻（UTC+8 次日 0 点）。上游不逐包/逐窗下发到期时间时，
// 按已确认的每日重置口径推导；与 dayInChina 的换日边界同口径。
export const nextChinaMidnight = now => (dayInChina(now) + 1) * 86_400_000 - 8 * 3_600_000

export const quotaRowActive = row => !!row && !row.error && !row.stale && row.enabled !== false && row.signedIn !== false && !row.reloginRequired

// 免费日窗按 UTC+8 重置；支持尚无 period 标识的旧版公开快照。
export function dailyTokenBalance(row, at, now) {
  if (dayInChina(at) !== dayInChina(now) || !Array.isArray(row.windows)) return null
  const daily = row.windows.find(w => w && !w.estimate && !w.aside && /^tokens?$/i.test(w.unit)
    && (w.period === 'day' && w.quotaRole === 'primary' || !w.period && w.name === '免费日额度'))
  if (daily?.resetsAt && !(Date.parse(daily.resetsAt) > now)) return null
  return Number.isFinite(daily?.balance) && daily.balance >= 0 ? daily.balance : null
}

export function recentQuotaAccounts(snapshot, now, maxAge) {
  if (snapshot?.stale || !live(snapshot?.at, now, maxAge) || !Array.isArray(snapshot.value?.accounts)) return []
  return snapshot.value.accounts
}

export function usableQuotaRow(row, now, maxAge) {
  return quotaRowActive(row) && live(row.updatedAt, now, maxAge)
}

export function freshQuotaRows(snapshot, now, maxAge) {
  return recentQuotaAccounts(snapshot, now, maxAge).filter(row => usableQuotaRow(row, now, maxAge))
}
