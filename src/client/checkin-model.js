// 签到与自动任务的状态投影、动作三态与结果文案。

export const checkinEnabled = (state, id) => state.checkin?.providers?.[id]?.enabled
  ?? (state.checkin?.providers?.[id] ? state.checkin.enabled : undefined)
export const taskScope = (provider, mode) => `tasks:${provider}:${mode}`

const AUTOMATION_OUTCOME_LABELS = {
  done: '已完成', 'already-claimed': '已签到', inactive: '活动未开启', ineligible: '暂不符合条件',
  empty: '暂无可领', failed: '失败', pending: '待确认', settling: '待结算', 'not-claimed': '可领未领', unsupported: '暂无记录',
}

export function taskMessage(value, mode, querying = false, { provider = value?.provider, accountId } = {}) {
  const records = Array.isArray(value?.results) ? value.results : []
  if (!records.length) return '没有可操作的账号。'
  const rewardMessage = mode === 'claimRewards' && providerCaps(provider)?.rewardMessage
  if (rewardMessage) return rewardMessage(records, { querying, accountId })
  const counts = new Map()
  for (const record of records) {
    const kind = record.outcome?.kind
    const failed = querying && mode === 'checkin' && record.queryFailed === true
    const done = kind === 'claimed' || kind === 'already-claimed'
    const evidence = mode === 'checkin' && ['pending', 'claimed'].includes(kind)
      ? checkinEvidenceLabel(record.outcome?.pendingReason, kind) : null
    const label = failed && !done ? '状态读取失败'
      : evidence ?? (kind === 'claimed' || kind === 'completed' ? record.repeated ? '已完成' : '成功'
        : Object.hasOwn(AUTOMATION_OUTCOME_LABELS, kind) ? AUTOMATION_OUTCOME_LABELS[kind] : '待确认')
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const topic = mode === 'checkin' ? '签到' : mode === 'completeTasks' ? '任务' : '奖励'
  const local = querying && records.every(record => record.verified !== true && record.queryFailed !== true) ? '（本地记录）' : ''
  return `${topic}${querying ? '状态' : mode === 'completeTasks' ? '执行' : '领取'}${local}：${Array.from(counts, ([label, count]) => `${count} 个${label}`).join('，')}。`
}
const TASK_LABELS = {
  claimed: '奖励已领', completed: '任务已完成', done: '已完成',
  empty: '暂无可领', failed: '任务失败', pending: '待确认', unsupported: '暂不支持',
}
export function taskEntry(state, providerId, mode, accountId) {
  const row = state.automation?.tasks?.[providerId]?.[mode]?.find(item => item.accountId === accountId)
  if (!row) return null
  const label = Object.hasOwn(TASK_LABELS, row.kind) ? TASK_LABELS[row.kind] : null
  if (!label) return null
  const ok = row.kind === 'claimed' || row.kind === 'completed' || row.kind === 'done'
  // 「额度增长即确认」时把本次到账量写进标签，文案主体不变。
  const points = Number.isFinite(row.points) && row.points > 0 ? row.points : null
  const text = points === null ? label : `${label} +${points}`
  // 宿主只在「有退避票据（明确未提交）」时才会真正再提交：主记录一律不删（见 auto-tasks.js
  // 的 runOnce），所以除票据外的一切已入账状态——含 empty / unsupported——手动点下去都不会
  // 打上游。按钮必须如实锁住，否则用户点得动却什么都不会发生。
  const once = state.automation?.tasks?.[providerId]?.doneScope === 'account'
  return {
    // 一次性事项（账号级账本）完成后**不再挂标签**：那是一次性的成就记录，
    // 不是持续状态。旧实现把它永久留在每一行上（「已完成 +3000」），把账号行
    // 占满且 +3000 是累计额度、不是本次到账，越看越像还没领（2026-12-13 用户报障）。
    // 失败 / 待确认等未完成状态照旧显示，用户才知道要处理。
    tag: once && ok ? null : [text, ok ? 'success' : row.kind === 'empty' ? undefined : 'warn'],
    row, kind: row.kind, done: ok, once,
    locked: ok || row.retryable !== true,
  }
}

/**
 * 签到动作的三态：**已完成**（按钮不再出现，状态已在标签里）/ **今天不能重试**（留着并写明原因）/
 * 可点。已完成仍给按钮只会留下一个永远点不动的灰按钮；不能重试却不写原因就是死路。
 */
export function checkinActionState(entry) {
  if (!entry) return { hidden: false, disabled: false, reason: undefined, label: '签到' }
  if (entry.kind === 'claimed' || entry.kind === 'already-claimed') return { hidden: true }
  // 今天已有确定失败、或可核实的 pending 且宿主允许重试：按钮直接叫「重试签到」，不必让用户猜灰不灰。
  // 被上游拒绝、或宿主今天不收重试时保持「签到」并写明原因——按钮名不能许诺做不到的事。
  const failed = ['failed', 'inactive', 'ineligible'].includes(entry.kind)
  if (entry.rejected) return { hidden: false, disabled: true, rejected: true, label: '签到', reason: '上游拒绝领取：重试无益，等下一个周期。' }
  if (!entry.locked) return { hidden: false, disabled: false, reason: undefined, label: failed || entry.kind === 'pending' ? '重试签到' : '签到' }
  return { hidden: false, disabled: true, label: '签到', reason: entry.kind === 'pending'
    ? '今日提交结果未确认：用「查询状态」核实，不会重复提交。'
    : '今天已有记录且不能重试，等下一个周期。' }
}

/** 奖励 / 任务动作的三态，语义同 `checkinActionState`；原因按账本作用域给。 */
export function taskActionState(entry) {
  if (!entry) return { hidden: false, disabled: false, reason: undefined }
  if (entry.done) return { hidden: true }
  if (!entry.locked) return { hidden: false, disabled: false, reason: undefined }
  if (entry.kind === 'pending') return { hidden: false, disabled: true, reason: '已提交，结果未确认：用「查询状态」核实，不会重复提交。' }
  return { hidden: false, disabled: true, reason: entry.once
    ? '一次性事项已处理过，不会重复提交。'
    : '今天已有记录，等下一个周期再试。' }
}
export function claimMessage(value, provider) {
  const results = Array.isArray(value?.results) ? value.results : []
  if (!results.length) return '没有可领取的账号。'
  const count = kind => results.filter(r => r.outcome?.kind === kind).length
  let result = `领取结果：${count('claimed')} 个成功，${count('already-claimed')} 个已领，${count('inactive')} 个暂不可领，${count('ineligible')} 个不符合条件，${count('failed')} 个失败。`
  for (const reason of ['no-response', 'response-unconfirmed', undefined]) {
    const pending = results.filter(r => r.outcome?.kind === 'pending' && checkinPendingReason(r.outcome?.pendingReason) === reason).length
    if (pending) result += `${pending} 个${checkinEvidenceLabel(reason, 'pending')}。`
  }
  const creditUnconfirmed = results.filter(r => r.outcome?.kind === 'claimed' && r.outcome?.pendingReason === 'response-unconfirmed').length
  if (creditUnconfirmed) result += `其中 ${creditUnconfirmed} 个积分未确认。`
  // 需要用户去官方客户端开通时给的具体入口：渠道自行声明，缺省是通用说法。
  if (results.some(r => r.outcome?.actionRequired)) {
    result += providerCaps(provider)?.claimActionHint ?? '每日额度开通入口：官方客户端。'
  }
  return result
}
export function checkinEvidenceLabel(reason, kind) {
  if (reason === 'no-response') return '签到未收到结果'
  if (reason === 'response-unconfirmed') return kind === 'claimed' ? '已签到 · 积分未确认' : '已收到回包 · 积分未确认'
  return kind === 'pending' ? '签到结果未核实' : null
}

const CHECKIN_LABELS = {
  claimed: '已签到', 'already-claimed': '已签到', inactive: '签到活动未开启',
  ineligible: '签到条件未满足', failed: '签到失败', pending: '签到待确认',
}
export function checkinEntry(state, provider, accountId) {
  const current = state.checkin?.providers?.[provider]
  if (!current) return null
  const date = new Date(Date.now() + (8 - current.resetHour) * 3_600_000).toISOString().slice(0, 10)
  if (current.date !== date) return null
  const account = current.accounts?.find(account => account.accountId === accountId)
  const kind = account?.kind
  // 渠道可以覆盖通用签到文案（如 CodeArts 的签到入口在活动页，「未参会」与
  // 「查不到记录」是两件事）。覆盖优先，缺省回落到通用表。
  const overrides = providerCaps(provider)?.checkinLabels ?? {}
  const label = checkinEvidenceLabel(account?.pendingReason, kind)
    ?? (Object.hasOwn(overrides, kind) ? overrides[kind] : null)
    ?? (Object.hasOwn(CHECKIN_LABELS, kind) ? CHECKIN_LABELS[kind] : null)
  const actionRequired = account?.actionRequired === true
  const rejected = account?.rejected === true
  const finalLabel = rejected ? '无权限领取' : actionRequired ? '需到官网领取' : label
  if (!finalLabel) return null
  // 只有前后余额净增量才能用「+N」；上游奖励额只说明活动给了多少，不能冒充余额增量。
  const pendingReason = checkinPendingReason(account?.pendingReason)
  const credit = !pendingReason && Number.isFinite(account.credit) && account.credit > 0 ? account.credit : null
  const text = credit === null ? finalLabel
    : account.creditEvidence === 'balance' ? `${finalLabel} +${credit}` : `${finalLabel} · 奖励${credit}`
  return {
    tag: [text, kind === 'claimed' || kind === 'already-claimed' ? 'success' : 'warn'],
    locked: account.retryable !== true,
    // 动作侧要区分「已完成」（按钮不该再出现）与「今天不能重试」（按钮留着但说明原因），
    // 只看 `locked` 分不开这两种，所以把原始结论一并给出。
    kind,
    retryable: account.retryable === true,
    actionRequired,
    rejected,
  }
}
