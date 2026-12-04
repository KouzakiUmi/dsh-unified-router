// 额度读取：对照官方 `mcode` 0.8.2 的账号面板（`/status`、`/usage`）。
//
// 1. 工作区：`POST /matrix/api/v1/user/get_user_extra_info`，取 `workspace_type === 0` 的个人工作区
//    （带会员摘要：`has_token_plan` / `op_group_id` / `token_plan_tier` / `token_plan_expires_at`
//    / `op_credit_summary.total_remaining_amount`）；
// 2. 会员：`POST /matrix/api/v1/commerce/get_membership_info {workspace_id}`，与上一步合并；
// 3. 套餐窗口：有 Token Plan 时 `GET https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains`
//    （`business=Agent`、`X-Group-Id`），取 `model_remains` 中 `general` 行的 5 小时与周窗口。
//
// 只读，不改账号；任一步失败时如实返回已读到的部分，不把未读到的值当成 0。
import { freshMiniMaxCredential, miniMaxBusinessRequest } from './minimax-code-auth.js'

const EXTRA_INFO_PATH = '/matrix/api/v1/user/get_user_extra_info'
const MEMBERSHIP_PATH = '/matrix/api/v1/commerce/get_membership_info'
const REMAINS_URL = 'https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains'
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const str = (...values) => {
  for (const value of values) if (typeof value === 'string' && value.trim()) return value.trim()
  return undefined
}
const num = value => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const numeric = value => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value)
  return undefined
}

/** 官方 `Nzn` / `Gn`：会员摘要。 */
export function membershipOf(source) {
  const top = record(source) ?? {}
  const data = record(top.data) ?? {}
  const pick = key => top[key] ?? data[key]
  const credit = record(top.op_credit_summary) ?? record(data.op_credit_summary)
  const expires = num(pick('token_plan_expires_at'))
  const rawGroup = pick('op_group_id')
  const groupId = typeof rawGroup === 'number' && Number.isFinite(rawGroup) ? String(rawGroup) : str(rawGroup)
  return {
    ...(typeof pick('has_token_plan') === 'boolean' ? { hasTokenPlan: pick('has_token_plan') } : {}),
    ...(groupId ? { groupId } : {}),
    ...(str(pick('token_plan_tier')) ? { tier: str(pick('token_plan_tier')) } : {}),
    ...(expires !== undefined && expires > 0 ? { expiresAtMs: expires } : {}),
    // 官方 `Gn`：`op_credit_summary.total_remaining_amount` 优先，缺席才退回 `opcredit_balance`。
    // 实测个人工作区行的 `opcredit_balance` 为 0 而详情摘要里是真实余额，两者不可混用。
    ...(numeric(credit?.total_remaining_amount) !== undefined ? {
      credits: numeric(credit.total_remaining_amount), creditsFromSummary: true,
      ...(numeric(credit.free_remaining_amount) !== undefined ? { freeCredits: numeric(credit.free_remaining_amount) } : {}),
      ...(numeric(credit.purchased_remaining_amount) !== undefined ? { purchasedCredits: numeric(credit.purchased_remaining_amount) } : {}),
    } : numeric(pick('opcredit_balance')) !== undefined ? { credits: numeric(pick('opcredit_balance')) } : {}),
  }
}

/** 官方 `obi`：个人工作区（`workspace_type === 0`）。 */
export function personalWorkspace(source) {
  const top = record(source) ?? {}
  const data = record(top.data) ?? top
  for (const raw of Array.isArray(data.workspaces) ? data.workspaces : []) {
    const workspace = record(raw)
    if (!workspace || workspace.workspace_type !== 0) continue
    const id = workspace.workspace_id
    if ((typeof id === 'string' && id.trim()) || (typeof id === 'number' && Number.isFinite(id) && id >= 0)) {
      return { id, membership: membershipOf(workspace) }
    }
  }
  return undefined
}

/** 官方 `lh`：两处会员信息合并，任一处明确有套餐即算有；其余字段工作区优先。 */
function mergeMembership(workspace, detail) {
  const has = [workspace.hasTokenPlan, detail.hasTokenPlan]
  const merged = { ...detail, ...workspace }
  delete merged.hasTokenPlan
  if (has.includes(true)) merged.hasTokenPlan = true
  else if (has.includes(false)) merged.hasTokenPlan = false
  // 积分以摘要（`op_credit_summary`）为准：哪一处给了摘要就用哪一处，不让余额字段的 0 覆盖它。
  const credited = [detail, workspace].find(item => item.creditsFromSummary) ?? (workspace.credits !== undefined ? workspace : detail)
  for (const key of ['credits', 'creditsFromSummary', 'freeCredits', 'purchasedCredits']) {
    delete merged[key]
    if (credited[key] !== undefined) merged[key] = credited[key]
  }
  return merged
}

/** 官方 `sbi` / `Gi`：一个窗口的剩余百分比与重置时刻。 */
function windowOf(row, kind) {
  const prefix = kind === 'interval' ? 'current_interval' : 'current_weekly'
  const unlimited = num(row[`${prefix}_status`]) === 3
  const end = num(row[kind === 'interval' ? 'end_time' : 'weekly_end_time'])
  const remainsMs = num(row[kind === 'interval' ? 'remains_time' : 'weekly_remains_time'])
  const resetAt = end !== undefined && end > 0 ? end : remainsMs !== undefined && remainsMs >= 0 ? Date.now() + remainsMs : undefined
  let remaining = num(row[`${prefix}_remaining_percent`])
  if (remaining === undefined) {
    const total = num(row[`${prefix}_total_count`]), usage = num(row[`${prefix}_usage_count`])
    // 官方以 usage_count / total_count 作「剩余」比例（该字段即剩余次数）。
    if (total !== undefined && total > 0 && usage !== undefined) remaining = usage / total * 100
  }
  if (!unlimited && (remaining === undefined || remaining < 0 || remaining > 100)) return undefined
  return { unlimited, ...(unlimited ? {} : { remaining: Math.round(remaining) }), ...(resetAt !== undefined ? { resetAt } : {}) }
}

/** 官方 `abi`：取 `general` 行（缺席时取第一条非视频行）的 5 小时与周窗口。 */
export function planWindows(source) {
  const top = record(source) ?? {}
  const data = record(top.data) ?? top
  const rows = (Array.isArray(data.model_remains) ? data.model_remains : []).map(record).filter(Boolean)
  const row = rows.find(item => str(item.model_name)?.toLowerCase() === 'general')
    ?? rows.find(item => !/video/iu.test(str(item.model_name) ?? ''))
  if (!row) return undefined
  const fiveHour = windowOf(row, 'interval'), weekly = windowOf(row, 'weekly')
  return fiveHour || weekly ? { fiveHour, weekly } : undefined
}

function publicWindow(name, window) {
  if (!window) return null
  return {
    name, unit: '%',
    ...(window.unlimited ? { display: '不限量' } : { used: 100 - window.remaining, balance: window.remaining, limit: 100, display: `剩余 ${window.remaining}%` }),
    ...(window.resetAt ? { resetsAt: new Date(window.resetAt).toISOString() } : {}),
  }
}

async function readRemains(handle, groupId, signal) {
  const credential = await freshMiniMaxCredential(handle, { signal })
  const url = new URL(REMAINS_URL)
  url.searchParams.set('business', 'Agent')
  url.searchParams.set('device_platform', 'desktop')
  const response = await handle.fetch(url, {
    method: 'GET', redirect: 'error',
    headers: { Accept: 'application/json', Authorization: `Bearer ${credential.accessToken}`, 'X-Group-Id': groupId },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
  })
  if (!response.ok) return undefined
  const body = await response.json().catch(() => null)
  const status = record(body)?.base_resp?.status_code ?? record(body)?.statusInfo?.code
  if (!record(body) || (status !== undefined && status !== 0)) return undefined
  return planWindows(body)
}

export async function fetchMiniMaxUsage(handle, { signal } = {}) {
  let membership
  try {
    const extra = await miniMaxBusinessRequest(handle, { path: EXTRA_INFO_PATH, method: 'POST', body: '{}', signal, style: 'matrix', requireData: false })
    const workspace = personalWorkspace(extra)
    membership = workspace?.membership ?? {}
    if (workspace) {
      const detail = await miniMaxBusinessRequest(handle, {
        path: MEMBERSHIP_PATH, method: 'POST', body: JSON.stringify({ workspace_id: workspace.id }), signal, style: 'matrix', requireData: false,
      }).catch(() => null)
      if (detail) membership = mergeMembership(membership, membershipOf(detail))
    }
  } catch (error) {
    signal?.throwIfAborted()
    return { signedIn: true, error: error?.code === 'MINIMAX_AUTH' ? 'auth_expired' : 'upstream_error', balance: null, windows: [] }
  }
  const plan = membership.hasTokenPlan === false ? '未订阅套餐' : membership.tier ? `M Plan ${membership.tier}` : membership.hasTokenPlan ? 'M Plan' : ''
  const windows = []
  if (membership.credits !== undefined) {
    const parts = [
      membership.freeCredits !== undefined ? `赠送 ${membership.freeCredits.toLocaleString('zh-CN')}` : '',
      membership.purchasedCredits ? `购买 ${membership.purchasedCredits.toLocaleString('zh-CN')}` : '',
    ].filter(Boolean)
    windows.push({ name: '积分', balance: membership.credits, unit: '积分', ...(parts.length ? { display: parts.join(' · ') } : {}) })
  }
  if (membership.hasTokenPlan === true && membership.groupId) {
    const remains = await readRemains(handle, membership.groupId, signal).catch(() => undefined)
    signal?.throwIfAborted()
    for (const item of [publicWindow('5 小时额度', remains?.fiveHour), publicWindow('每周额度', remains?.weekly)]) if (item) windows.push(item)
  }
  if (membership.expiresAtMs) windows.push({ name: '套餐到期', display: new Date(membership.expiresAtMs).toISOString().slice(0, 10), expiresAt: new Date(membership.expiresAtMs).toISOString() })
  return {
    signedIn: true, plan,
    balance: membership.credits ?? null,
    unit: '积分',
    windows,
  }
}

export const __testing = { EXTRA_INFO_PATH, MEMBERSHIP_PATH, REMAINS_URL, windowOf }
