// QuWork 的账户总额和各积分池可能重叠。只读 self，既不相加，也不从调用记录倒推。
import { dayOf } from '../automation-journal.js'
import { quWorkAccountRequest } from './quwork-auth.js'

const record = v => v && typeof v === 'object' && !Array.isArray(v) ? v : undefined
function amount(value) {
  const n = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : value
  return Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER ? n : undefined
}

function timestamp(value) {
  const n = amount(value)
  if (n !== undefined) return n < 1e12 ? n * 1000 : n
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN
}

function usageError(error) {
  const expired = error?.code === 'auth_expired'
  return { signedIn: !expired, error: expired ? 'auth_expired' : 'upstream_error', balance: null, windows: [] }
}

export async function fetchQuWorkUsage(handle, { signal } = {}) {
  signal?.throwIfAborted()
  let self
  try {
    self = await quWorkAccountRequest(handle, '/api/user/self', { signal })
  } catch (error) {
    signal?.throwIfAborted()
    return usageError(error)
  }
  signal?.throwIfAborted()
  const wallet = record(self?.points_entitlement ?? self?.pointsEntitlement)
  if (!wallet) return usageError()
  const balance = amount(wallet.total_points ?? wallet.totalPoints) ?? null
  const windows = []
  for (const [name, value] of [
    ['永久积分', wallet.permanent_points ?? wallet.permanentPoints],
    ['限时积分', wallet.limited_points ?? wallet.limitedPoints],
  ]) {
    const points = amount(value)
    if (points !== undefined) windows.push({ name, unit: '积分', balance: points })
  }
  const sub = record(wallet.active_subscription ?? wallet.activeSubscription)
  const label = sub?.plan_name ?? sub?.planName
  const plan = typeof label === 'string' && /^[\p{L}\p{N} ()（）+_.-]{1,48}$/u.test(label) ? label.trim() : ''
  if (sub) {
    const total = amount(sub.total_points ?? sub.totalPoints)
    const used = amount(sub.used_points ?? sub.usedPoints)
    const left = amount(sub.remaining_points ?? sub.remainingPoints)
      ?? (total !== undefined && used !== undefined && used <= total ? total - used : undefined)
    const expires = timestamp(sub.expires_at ?? sub.expiresAt)
    if (left !== undefined) windows.push({
      name: '订阅积分', unit: '积分', balance: left,
      ...(total !== undefined && total >= left ? { limit: total } : {}),
      ...(expires > 0 && expires <= 8.64e15 ? { expiresAt: new Date(expires).toISOString() } : {}),
    })
  }
  if (balance === null && !windows.length) return usageError()
  return { signedIn: true, plan, balance, unit: '积分', windows }
}

function reward(data) {
  const credit = amount(data.points)
  const streak = amount(data.consecutive_days)
  return {
    ...(credit !== undefined ? { credit } : {}),
    ...(Number.isInteger(streak) ? { streak } : {}),
  }
}

function resetAt(value) {
  const n = amount(value)
  if (n === undefined || n <= 0) return undefined
  return n < 1e12 ? n * 1000 : n
}

// 参考 quwork-auth 0.1.0 的 daily-reward 字段。不可领不等于已领，微信确认必须由用户操作。
async function readStatus(handle, signal) {
  signal?.throwIfAborted()
  let data
  try {
    data = await quWorkAccountRequest(handle, '/api/user/daily-reward/status', { signal })
  } catch {
    signal?.throwIfAborted()
    return { outcome: 'failed' }
  }
  signal?.throwIfAborted()
  if (!record(data) || [data.claimed, data.can_claim, data.wechat_required]
    .some(flag => flag !== undefined && typeof flag !== 'boolean')) return { outcome: 'failed' }
  const refreshAt = resetAt(data.next_refresh_at)
  if (data.claimed === true) {
    if (data.can_claim === true) return { outcome: 'failed' }
    return { outcome: 'done', ...reward(data), ...(refreshAt !== undefined ? { resetAt: refreshAt } : {}) }
  }
  if (data.wechat_required === true) return { outcome: 'ineligible', actionRequired: true }
  if (data.can_claim === false) return { outcome: 'inactive' }
  if (data.can_claim !== true) return { outcome: 'failed' }
  return { outcome: 'not-claimed', ...(refreshAt !== undefined ? { resetAt: refreshAt } : {}) }
}

export async function quWorkCheckinStatus(handle, { signal, businessDate = dayOf(Date.now()) } = {}) {
  if (businessDate !== dayOf(Date.now())) return { outcome: 'failed' }
  const { outcome, credit, streak, actionRequired } = await readStatus(handle, signal)
  return businessDate === dayOf(Date.now())
    ? { outcome, ...(credit !== undefined ? { credit } : {}), ...(streak !== undefined ? { streak } : {}),
      ...(actionRequired === true ? { actionRequired: true } : {}) }
    : { outcome: 'failed' }
}

export async function quWorkCheckin(handle, { signal, businessDate = dayOf(Date.now()) } = {}) {
  const skipped = { outcome: 'failed', unsubmitted: true }
  signal?.throwIfAborted()
  if (businessDate !== dayOf(Date.now())) return skipped
  if (handle?.entry?.enabled === false || !await handle?.isAccountCurrent?.()) return skipped
  const status = await readStatus(handle, signal)
  if (businessDate !== dayOf(Date.now())) return skipped
  if (status.outcome === 'done') {
    const { resetAt: _resetAt, ...shown } = status
    return { ...shown, outcome: 'already-claimed' }
  }
  if (status.outcome !== 'not-claimed') return { ...status, unsubmitted: true }
  if (!await handle.isAccountCurrent() || businessDate !== dayOf(Date.now())) return skipped
  signal?.throwIfAborted()
  let result
  try {
    result = await quWorkAccountRequest(handle, '/api/user/daily-reward/claim', { signal, method: 'POST' })
  } catch (error) {
    signal?.throwIfAborted()
    if (error?.code === 'request_rejected') return { outcome: 'rejected' }
    if (error?.code === 'auth_expired' || error?.code === 'rate_limited') return { outcome: 'failed' }
    return { outcome: 'pending', pendingReason: 'no-response' }
  }
  signal?.throwIfAborted()
  // POST 之后只认 granted，并再次回读状态变成 claimed 才算到账；上游两次都给了重置时刻时还要求同一周期。
  if (result?.granted !== true || businessDate !== dayOf(Date.now())) {
    return { outcome: 'pending', pendingReason: 'response-unconfirmed' }
  }
  const after = await readStatus(handle, signal).catch(() => null)
  const rolledOver = status.resetAt !== undefined && after?.resetAt !== undefined && after.resetAt !== status.resetAt
  if (after?.outcome !== 'done' || rolledOver) {
    return { outcome: 'pending', pendingReason: 'response-unconfirmed' }
  }
  const claimed = reward(result)
  const credit = claimed.credit ?? after.credit ?? 0
  const streak = claimed.streak ?? after.streak
  return { outcome: 'claimed', credit, ...(streak !== undefined ? { streak } : {}) }
}
