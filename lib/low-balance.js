// 首发和未分类失败共用同一即时开关、同一份账号证据。只重排，不能借余额授予模型权益。
import { channelSpec, LOW_BALANCE_THRESHOLD } from './channel-specs.js'
import { quotaSnapshotKey } from './quota-channel-state.js'
import { LOW_BALANCE_MAX_AGE_MS, recentQuotaAccounts, usableQuotaRow } from './quota-evidence.js'

export { LOW_BALANCE_THRESHOLD, LOW_BALANCE_MAX_AGE_MS }

const amount = value => Number.isFinite(value) && value >= 0 ? value : null
const rowId = row => row?.accountId ?? row?.id

function points(row) {
  if (row?.unit && !/^(积分|credits?)$/i.test(row.unit)) return null
  return amount(row?.balance?.total) ?? amount(row?.balance)
}

/** 从一份公开快照投影里取该账号的总余额；取不到返回 null（≠ 余额为零）。 */
export function balanceOf(value, accountId) {
  const accounts = Array.isArray(value?.accounts) ? value.accounts : []
  return points(accounts.find(item => rowId(item) === accountId))
}

export function createBalanceRouting({ read, clock = Date.now, enabled = () => true, order,
  threshold = LOW_BALANCE_THRESHOLD, maxAgeMs = LOW_BALANCE_MAX_AGE_MS }) {
  const rowsFor = (provider, now) => {
    const spec = channelSpec(provider)
    if (!spec || spec.registered === false || typeof read !== 'function') return []
    try { return recentQuotaAccounts(read(quotaSnapshotKey(spec)), now, maxAgeMs) } catch { return [] }
  }
  const usable = (provider, id, now) => rowsFor(provider, now).find(row => rowId(row) === id && usableQuotaRow(row, now, maxAgeMs))
  // 签到只读核实不受选号开关控制，也不用模型窗口代替账号余额。
  const readBalance = (provider, id) => points(usable(provider, id, clock()))
  const balance = (row, context, now) => {
    if (row.unit && !/^(积分|credits?)$/i.test(row.unit)) return null
    if (context?.balanceForModel) return amount(context.balanceForModel(row, context.model, now))
    return points(row)
  }
  const lowBalanceAccount = (provider, id, context) => {
    if (!id || !enabled()) return false
    const now = clock(), row = usable(provider, id, now)
    if (!row) return false
    // 窗口型额度（MiniMax 套餐窗口 / CodeArts 免费日 Token）明确见底即低；
    // 明确可用（ready）时不按总积分阈值误判。其余仍按适用余额与阈值。
    const state = context?.quotaStateForModel?.(row, context.model, now)
    if (state === 'empty') return true
    if (state === 'ready') return false
    const value = row ? balance(row, context, now) : null
    return value !== null && value < threshold
  }
  const hasSufficientBalance = (provider, id) => enabled() && (readBalance(provider, id) ?? -1) >= threshold
  const quotaAccountOrder = (provider, ids, context) => {
    if (!Array.isArray(ids) || ids.length < 2) return ids
    const preferred = order ? order(provider, ids, context) : ids
    if (!enabled() || context?.freeInference) return preferred
    const now = clock(), rows = new Map(rowsFor(provider, now).map(row => [rowId(row), row]))
    const ready = [], unknown = [], low = [], unavailable = []
    for (const id of preferred) {
      const row = rows.get(id)
      if (!usableQuotaRow(row, now, maxAgeMs)) {
        // 凭据拒绝和暂时读不到额度不是一回事。仅降序，不替代出站前对最新凭据的检查。
        const rejected = !row?.stale && (['auth_expired', 'credential_error', 'not_configured'].includes(row?.error)
          || row?.signedIn === false && !row.error)
        if (rejected) unavailable.push(id)
        else unknown.push(id)
        continue
      }
      const state = context?.quotaStateForModel?.(row, context.model, now)
      if (state === 'empty') { low.push(id); continue }
      if (state === 'ready') { ready.push(id); continue }
      const value = balance(row, context, now)
      if (value === null) unknown.push(id)
      else if (value < threshold) low.push(id)
      else ready.push(id)
    }
    // 没有低余额证据就不干预手动/粘滞顺序。真有低号时，先选有充足证据的号，
    // 再试读数未知的号。保留所有低号作最后备选，凭据解析失败也能回退。
    if (low.length && low.length < preferred.length) return [...ready, ...unknown, ...low, ...unavailable]
    if (unavailable.length && unavailable.length < preferred.length) {
      const bad = new Set(unavailable)
      return [...preferred.filter(id => !bad.has(id)), ...unavailable]
    }
    return preferred
  }
  return { quotaAccountOrder, lowBalanceAccount, hasSufficientBalance, readBalance }
}

export function createLowBalanceCheck(options) {
  return createBalanceRouting(options).lowBalanceAccount
}
