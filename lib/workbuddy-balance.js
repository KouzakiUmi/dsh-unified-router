// WorkBuddy 的 used 是百分比，amount 才是已用积分；合成的 429 窗口没有余额证据。
import { LOW_BALANCE_MAX_AGE_MS, usableQuotaRow } from './quota-evidence.js'
import { selectedCreditWindows } from './channel-contract.js'

function remaining(window, now) {
  if (window.estimate || window.resetsAt && !(Date.parse(window.resetsAt) > now)) return null
  if (window.balance != null) return Number.isFinite(window.balance) && window.balance >= 0 ? window.balance : null
  if (!Number.isFinite(window.amount) || window.amount < 0 || !Number.isFinite(window.limit) || window.limit <= 0) return null
  return Math.max(0, window.limit - window.amount)
}

export function balanceForModel(row, model, now = Date.now()) {
  // free:false 可以是投影的缺省值；只有正倍率且没有免费档才能用积分比较。
  if (!model?.id || model.free || model.freeTier || !Number.isFinite(model.rate) || model.rate <= 0) return null
  if (!usableQuotaRow(row, now, LOW_BALANCE_MAX_AGE_MS) || row.signedIn !== true || !Array.isArray(row.windows)) return null
  const { value, partial } = buddyCreditReading(row.windows, now, model.id)
  // 不能拿不完整的余额或显示时四舍五入后的金额决定该发给谁。
  return partial ? null : value
}

// 选号和渠道概览使用同一组主窗口。概览可以标注「部分」，不能把漏读的预付包当成零。
export function buddyCreditReading(windows, now, modelId = '') {
  const credits = windows.filter(w => typeof w?.unit === 'string' && /^(?:credits?|积分)$/i.test(w.unit.trim())
    && (!modelId || !Array.isArray(w.models) || !w.models.length || w.models.includes(modelId))
    && !(modelId && Array.isArray(w.notModels) && w.notModels.includes(modelId)))
  const selected = selectedCreditWindows(credits)
  const amounts = selected.map(w => remaining(w, now))
  const known = amounts.filter(Number.isFinite)
  // 只有一个独立主窗且上游只给了比例时，可报比例，不可拿它参与积分排序。
  const primary = selected.length === 1 ? selected[0] : null
  const used = primary && !primary.estimate && !primary.aside && primary.amount == null && primary.balance == null
    && (!primary.resetsAt || Date.parse(primary.resetsAt) > now) && Number.isFinite(primary.used)
    && primary.used >= 0 && primary.used <= 100 ? primary.used : null
  return { value: known.length ? known.reduce((sum, n) => sum + n, 0) : null, used,
    partial: known.length !== amounts.length && used === null }
}
