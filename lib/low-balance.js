// 低余额换号判据（用户要求 2026-12-13）：推理出错时，若该账号**已知余额不足 50**，
// 默认立即冷却该账号并切换下一个账号重试，不再等「连续 5 次未识别失败」的兜底阈值。
//
// 纪律（与 quota-priority 同口径）：
// - 只读宿主**已采集**的公开快照（credits.balances / managed.snapshot / workbuddy.snapshot），
//   绝不为了判定余额发上游请求；
// - 快照缺失、标记 stale、读数过期或余额未知（null）都**不是**低余额证据；
// - WorkBuddy 没有可比口径的总余额（窗口混着试用积分 / Token / 百分比，还有 429
//   合成的 0 余额），不在此判定；它的额度耗尽由既有 429 / 14018 换号路径处理。
import { familyOwnerOf } from './channel-specs.js'
import { settingsResourceKey } from './settings-providers.js'

/** 余额低于该值即视为「不足以继续服务」（各渠道余额单位都是积分/credits）。 */
export const LOW_BALANCE_THRESHOLD = 50
/** 余额读数超过该时长不再作为换号依据（快照按分钟采集，10 分钟足够宽）。 */
export const LOW_BALANCE_MAX_AGE_MS = 10 * 60_000

const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null

/** 从一份公开快照投影里取该账号的总余额；取不到返回 null（≠ 余额为零）。 */
export function balanceOf(value, accountId) {
  const accounts = Array.isArray(value?.accounts) ? value.accounts : []
  const row = accounts.find(item => item?.accountId === accountId)
    ?? accounts.find(item => item?.id === accountId)
  if (!row) return null
  // 账号池渠道：`balance` 是 `{ total, packages }` 对象。
  const total = finite(row.balance?.total)
  if (total !== null && total >= 0) return total
  // 自管渠道：`balance` 是数字。
  const numeric = finite(row.balance)
  if (numeric !== null && numeric >= 0) return numeric
  return null
}

/**
 * 判定器工厂：`read(key)` 读宿主持久化快照（`snapshots.peek` 形状：
 * `{ value, at, stale }`），`clock` 可注入（测试）。
 * 返回 `(provider, accountId) => boolean`：true 表示「已知余额 < 50」。
 */
export function createLowBalanceCheck({ read, clock = Date.now, threshold = LOW_BALANCE_THRESHOLD, maxAgeMs = LOW_BALANCE_MAX_AGE_MS }) {
  return (provider, accountId) => {
    if (typeof read !== 'function' || !provider || !accountId) return false
    const now = clock()
    // 家族只有主卡片采集账号余额，模型子面没有独立的 credits.balances。
    const owner = familyOwnerOf(provider)
    for (const method of ['credits.balances', 'managed.snapshot']) {
      let snapshot
      try { snapshot = read(settingsResourceKey(method, owner)) } catch { continue }
      if (!snapshot?.value || snapshot.stale) continue
      const at = finite(snapshot.at)
      if (at === null || at <= 0 || at > now || now - at > maxAgeMs) continue
      const balance = balanceOf(snapshot.value, accountId)
      if (balance !== null) return balance < threshold
    }
    return false
  }
}
