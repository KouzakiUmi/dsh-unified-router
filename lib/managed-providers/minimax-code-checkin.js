// 每日签到：官方 `mcode` 0.8.2 `/checkin` 的 HTTP 等价实现（chunk-NKM4MNXZ 的 `r6t` / `s6t`）。
// 先读 `GET /minimax-cloud/api/v1/signin/status` 面板，今日已领直接返回；有可领日才
// `POST /minimax-cloud/api/v1/signin/claim`。只认官方回执；提交后结果不明记「待确认」，不重放。
import { MiniMaxAuthError, miniMaxBusinessRequest } from './minimax-code-auth.js'

const STATUS_PATH = '/minimax-cloud/api/v1/signin/status'
const CLAIM_PATH = '/minimax-cloud/api/v1/signin/claim'
// 官方枚举：日状态 1 Upcoming / 2 Claimable / 3 Claimed / 4 Disabled；领取结果 1 Claimed / 2 AlreadyClaimed。
const DAY = Object.freeze({ upcoming: 1, claimable: 2, claimed: 3, disabled: 4 })
const CLAIM = Object.freeze({ claimed: 1, already: 2 })
const SCENES = new Set([0, 1, 2, 3, 4])
const finite = value => typeof value === 'number' && Number.isFinite(value)

/** 官方 `bh`：七日面板校验；不合法即抛出。 */
export function signinPanel(value) {
  const days = value?.days, seen = new Set()
  let claimable = 0, today = 0
  const valid = Array.isArray(days) && days.length === 7 && days.every(day => {
    const no = day?.day_no
    if (!Number.isInteger(no) || no < 1 || no > 7 || seen.has(no) || !finite(day.points) || day.points < 0 ||
        (day.bonus_points !== undefined && (!finite(day.bonus_points) || day.bonus_points < 0)) ||
        typeof day.is_today !== 'boolean' || !Object.values(DAY).includes(day.status)) return false
    seen.add(no)
    if (day.status === DAY.claimable) claimable += 1
    if (day.is_today) today += 1
    return true
  })
  if (!value || typeof value !== 'object' || !SCENES.has(value.scene) || !valid || claimable > 1 || today > 1) throw new Error('签到面板无效')
  return value
}

/** 官方 `yv`：截至今天的连续签到天数。 */
function streakOf(days) {
  const sorted = [...days].sort((a, b) => a.day_no - b.day_no)
  const index = sorted.findIndex(day => day.is_today)
  if (index < 0) return 0
  let cursor = sorted[index].status === DAY.claimed ? index : sorted[index].status === DAY.claimable ? index - 1 : -1
  let streak = 0
  for (; cursor >= 0 && sorted[cursor]?.status === DAY.claimed; cursor -= 1) streak += 1
  return streak
}

function claimResult(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('签到回执无效')
  if (value.claim_result !== undefined && !Object.values(CLAIM).includes(value.claim_result)) {
    throw Object.assign(new Error('签到回执无效'), { code: 'MINIMAX_BUSINESS' })
  }
  if (!Object.values(CLAIM).includes(value.claim_result) || !Number.isInteger(value.day_no) || value.day_no < 1 || value.day_no > 7 ||
      !finite(value.points) || value.points < 0) throw new Error('签到回执无效')
  // claim_id、expire_at_ms、panel 都是附加信息；最小回执已经足够证明领取结果。
  return { claim_result: value.claim_result, day_no: value.day_no, points: value.points }
}

export async function minimaxCodeCheckin(handle, { signal } = {}) {
  if (!handle?.entry?.id || handle.entry.enabled === false || !await handle.isAccountCurrent?.()) return { outcome: 'failed', unsubmitted: true }
  let panel
  try {
    panel = signinPanel(await miniMaxBusinessRequest(handle, { path: STATUS_PATH, signal }))
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof MiniMaxAuthError) throw error
    return { outcome: 'failed', unsubmitted: true }
  }
  if (panel.days.some(day => day.is_today && day.status === DAY.claimed)) return { outcome: 'already-claimed', streak: streakOf(panel.days) }
  if (!panel.days.some(day => day.status === DAY.claimable)) return { outcome: 'inactive' }
  if (!await handle.isAccountCurrent()) return { outcome: 'failed', unsubmitted: true }
  let result
  try {
    result = claimResult(await miniMaxBusinessRequest(handle, { path: CLAIM_PATH, method: 'POST', body: '{}', signal }))
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof MiniMaxAuthError) throw error
    if (error?.code === 'MINIMAX_BUSINESS' || (Number.isFinite(error?.status) && error.status >= 400 && error.status < 500 && error.status !== 408)) {
      return { outcome: 'failed' }
    }
    return { outcome: 'pending', pendingReason: 'response-unconfirmed' }
  }
  const streak = streakOf(panel.days.map(day => day.day_no === result.day_no
    ? { ...day, status: Object.values(CLAIM).includes(result.claim_result) ? DAY.claimed : day.status }
    : day))
  const after = await minimaxCodeCheckinStatus(handle, { signal }).catch(() => null)
  if (result.claim_result === CLAIM.already) {
    return { outcome: 'already-claimed', ...(after?.outcome === 'done' && after.credit > 0 ? { credit: after.credit } : {}), streak }
  }
  if (after?.outcome !== 'done') return { outcome: 'pending', pendingReason: 'response-unconfirmed' }
  return { outcome: 'claimed', credit: after.credit > 0 ? after.credit : result.points, streak }
}

/** 只读核实：读面板，不发领取请求。 */
export async function minimaxCodeCheckinStatus(handle, { signal } = {}) {
  try {
    const panel = signinPanel(await miniMaxBusinessRequest(handle, { path: STATUS_PATH, signal }))
    if (panel.days.some(day => day.is_today && day.status === DAY.claimed)) {
    const today = panel.days.find(day => day.is_today)
      // 官方面板的 points 已是当日总额；bonus_points 不能再相加，否则会重复计数。
      return { outcome: 'done', credit: today.points, streak: streakOf(panel.days) }
    }
    return panel.days.some(day => day.status === DAY.claimable) ? { outcome: 'not-claimed' } : { outcome: 'inactive' }
  } catch {
    signal?.throwIfAborted()
    return { outcome: 'failed' }
  }
}

export const __testing = { STATUS_PATH, CLAIM_PATH, DAY, CLAIM, streakOf, claimResult }
