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
import { miniMaxCreditWindow, miniMaxPlanPeriods } from '../channel-contract.js'

const EXTRA_INFO_PATH = '/matrix/api/v1/user/get_user_extra_info'
const MEMBERSHIP_PATH = '/matrix/api/v1/commerce/get_membership_info'
// 默认只回最近 20 个积分包；上限取 100（dsh-providers-hub #141 / #162 实测 1000 会回 400）。
const CREDIT_DETAILS_PATH = '/minimax-cloud/api/v1/credit/details?page_size=100'
const REMAINS_URL = 'https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains'
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const str = (...values) => {
  for (const value of values) if (typeof value === 'string' && value.trim()) return value.trim()
  return undefined
}
const num = value => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const numeric = value => {
  const n = typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : num(value)
  return Number.isFinite(n) && n >= 0 ? n || 0 : undefined
}
const timestamp = value => Number.isFinite(value) && value > 0 && value <= 8.64e15 ? value : undefined

/** 官方 `Nzn` / `Gn`：会员摘要。 */
export function membershipOf(source) {
  const top = record(source) ?? {}
  const data = record(top.data) ?? {}
  const pick = key => top[key] ?? data[key]
  const credit = record(top.op_credit_summary) ?? record(data.op_credit_summary)
  const expires = timestamp(pick('token_plan_expires_at'))
  const total = numeric(credit?.total_remaining_amount), free = numeric(credit?.free_remaining_amount), purchased = numeric(credit?.purchased_remaining_amount)
  const rawGroup = pick('op_group_id')
  const groupId = typeof rawGroup === 'number' && Number.isFinite(rawGroup) ? String(rawGroup) : str(rawGroup)
  return {
    ...(typeof pick('has_token_plan') === 'boolean' ? { hasTokenPlan: pick('has_token_plan') } : {}),
    ...(groupId ? { groupId } : {}),
    ...(str(pick('token_plan_tier')) ? { tier: str(pick('token_plan_tier')) } : {}),
    ...(expires !== undefined && expires > 0 ? { expiresAtMs: expires } : {}),
    // 官方 `Gn`：`op_credit_summary.total_remaining_amount` 优先，缺席才退回 `opcredit_balance`。
    // 实测个人工作区行的 `opcredit_balance` 为 0 而详情摘要里是真实余额，两者不可混用。
    ...(total !== undefined ? { credits: total, creditsFromSummary: true }
      : numeric(pick('opcredit_balance')) !== undefined ? { credits: numeric(pick('opcredit_balance')) } : {}),
    ...(free !== undefined ? { freeCredits: free } : {}),
    ...(purchased !== undefined ? { purchasedCredits: purchased } : {}),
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
  for (const key of ['credits', 'creditsFromSummary']) {
    delete merged[key]
    if (credited[key] !== undefined) merged[key] = credited[key]
  }
  for (const key of ['freeCredits', 'purchasedCredits']) {
    if (detail[key] !== undefined) merged[key] = detail[key]
  }
  return merged
}

/** 官方 `sbi` / `Gi`：一个窗口的剩余百分比与重置时刻。 */
function windowOf(row, kind) {
  const prefix = kind === 'interval' ? 'current_interval' : 'current_weekly'
  const unlimited = num(row[`${prefix}_status`]) === 3
  const end = timestamp(row[kind === 'interval' ? 'end_time' : 'weekly_end_time'])
  const remainsMs = num(row[kind === 'interval' ? 'remains_time' : 'weekly_remains_time'])
  const resetAt = end ?? (remainsMs !== undefined && remainsMs >= 0 ? timestamp(Date.now() + remainsMs) : undefined)
  let remaining = num(row[`${prefix}_remaining_percent`])
  if (remaining === undefined) {
    const total = num(row[`${prefix}_total_count`]), usage = num(row[`${prefix}_usage_count`])
    // 官方以 usage_count / total_count 作「剩余」比例（该字段即剩余次数）。
    if (total !== undefined && total > 0 && usage !== undefined) remaining = usage / total * 100
  }
  if (!unlimited && (remaining === undefined || remaining < 0 || remaining > 100)) return undefined
  return { unlimited, ...(unlimited ? {} : { remaining }), ...(resetAt !== undefined ? { resetAt } : {}) }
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

/** `credit/details` 平铺响应：余额是各未过期包 `remaining_amount` 之和，`total_count` 是包数。 */
function creditDetailsTotal(source, now = Date.now()) {
  const top = record(source) ?? {}
  // 形状不认或列表仍被截断时返回 undefined，沿用会员摘要里的总额。
  if (!Array.isArray(top.details) || numeric(top.total_count) > top.details.length) return undefined
  let total = 0
  for (const raw of top.details) {
    const row = record(raw)
    const remaining = numeric(row?.remaining_amount)
    if (remaining === undefined) return undefined
    const expiresAt = timestamp(row.expire_at_ms)
    if (expiresAt === undefined || expiresAt > now) total += remaining
  }
  return Math.round(total * 100) / 100
}

function publicWindow({ period, name, models }, window) {
  return {
    name, period, models, quotaRole: 'primary', unit: '%',
    ...(!window ? {} : window.unlimited ? { unlimited: true, display: '不限量' } : { used: 100 - window.remaining, balance: window.remaining, limit: 100 }),
    ...(window?.resetAt ? { resetsAt: new Date(window.resetAt).toISOString() } : {}),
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
    if (!workspace) return { signedIn: true, error: 'upstream_error', balance: null, windows: [] }
    membership = workspace.membership
    const detail = await miniMaxBusinessRequest(handle, {
      path: MEMBERSHIP_PATH, method: 'POST', body: JSON.stringify({ workspace_id: workspace.id }), signal, style: 'matrix', requireData: false,
    }).catch(() => null)
    signal?.throwIfAborted()
    if (detail) membership = mergeMembership(membership, membershipOf(detail))
  } catch (error) {
    signal?.throwIfAborted()
    return { signedIn: true, error: error?.code === 'MINIMAX_AUTH' ? 'auth_expired' : 'upstream_error', balance: null, windows: [] }
  }
  const plan = membership.hasTokenPlan === false ? '未订阅套餐' : membership.tier ? `M Plan ${membership.tier}` : membership.hasTokenPlan ? 'M Plan' : ''
  let remains
  if (membership.hasTokenPlan === true && membership.groupId) {
    remains = await readRemains(handle, membership.groupId, signal).catch(() => undefined)
    signal?.throwIfAborted()
  }
  let detailsTotal
  try {
    detailsTotal = creditDetailsTotal(await miniMaxBusinessRequest(handle, { path: CREDIT_DETAILS_PATH, signal, requireData: false }))
  } catch { /* 明细读取失败时沿用会员摘要 */ }
  signal?.throwIfAborted()
  const windows = miniMaxPlanPeriods(plan).map(p => publicWindow(p, p.period === '5h' ? remains?.fiveHour : remains?.weekly))
  // free_remaining_amount 是所有赠送积分，不是签到专账。已购与赠送保持各自证据，缺项不相减倒推。
  for (const [creditKind, amount] of [
    ['total', detailsTotal ?? membership.credits], ['free', membership.freeCredits], ['purchased', membership.purchasedCredits],
  ]) {
    if (amount !== undefined) windows.push(miniMaxCreditWindow(creditKind, amount))
  }
  if (plan && plan !== '未订阅套餐' && membership.expiresAtMs) windows.push({ name: '套餐到期', quotaRole: 'reference', expiresAt: new Date(membership.expiresAtMs).toISOString() })
  return {
    signedIn: true, plan,
    balance: null, // 无独立的模型主余额，不能使旧消费者退回账号总积分。
    windows,
  }
}

export const __testing = { EXTRA_INFO_PATH, MEMBERSHIP_PATH, CREDIT_DETAILS_PATH, REMAINS_URL, windowOf }
