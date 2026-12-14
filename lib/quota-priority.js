// Requests read already-projected quota snapshots. Ranking never fetches quota,
// rewrites account preference, or adds candidates to the existing account pool.
//
// 智能选号模式（routingMode，全局单选）：
// - 'manual'   手动顺序（默认）：候选保持池内手动顺序，直接原样返回。
// - 'free'     免费额度优先：只按「今日刷新的每日额度 → 免费赠送」排序，
//              计费额度临期与否不参与（先花不扣钱的）。
// - 'expiring' 临期额度优先（原 preferExpiringQuota）：每日 → 免费赠送 →
//              7 天内到期的计费额度，同档先到期先用。
// - 'sticky'   缓存优先（粘滞）：同一模型沿用最近实际服务的前台账号
//              （lastAccount 记录来自 llm/stream 的 note），无记录回手动顺序。
import { REGISTERED_CHANNEL_SPECS, channelSpec } from './channel-specs.js'
import { quotaSnapshotKey } from './quota-channel-state.js'
import { dayInChina, freshQuotaRows } from './quota-evidence.js'

const MAX_AGE = 3 * 60_000
const SOON = 7 * 24 * 60 * 60_000
// 优先级从高到低。名称和适用范围由各渠道规格给出，不再另列全渠道礼包名称表。
const DAILY = 3
const FREE = 2
const EXPIRING = 1
export const quotaPriorityProviders = standalone => REGISTERED_CHANNEL_SPECS
  .filter(spec => spec.capabilities.quotaPriority && (standalone || spec.kind !== 'pack')).map(spec => spec.id)

const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0
const deadline = value => typeof value === 'number' ? value : typeof value === 'string' && value ? Date.parse(value) : NaN

function score({ name, amount, at, end }, now, policy, mode) {
  if (!positive(amount)) return null
  const until = deadline(end)
  if (positive(until) && until <= now) return null
  if (policy.daily && policy.daily === name) return dayInChina(at) === dayInChina(now) ? [DAILY, until || Infinity] : null
  if (policy.gifts?.includes(name)) return [FREE, until || Infinity]
  // 免费额度优先不把「计费额度临期」当加分项：先花不扣钱的，计费额度保持手动顺序。
  if (mode === 'free') return null
  return positive(until) && until - now <= SOON ? [EXPIRING, until] : null
}

const compare = (a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)

function scoresFor(spec, snapshot, now, model, mode) {
  const scores = new Map()
  const pack = spec.kind === 'pack', policy = spec.capabilities.quotaPriority
  for (const row of freshQuotaRows(snapshot, now, MAX_AGE)) {
    const candidates = pack ? (Array.isArray(row.balance?.packages) ? row.balance.packages : [])
      .filter(pkg => pkg?.active === true)
      .map(pkg => score({ name: pkg.name, amount: pkg.remaining, at: row.updatedAt, end: pkg.expiresAt }, now, policy, mode))
      : managedScores(policy, row, now, model, mode)
    const best = candidates.filter(Boolean).sort(compare)[0]
    if (best) scores.set(pack ? row.accountId : row.id, best)
  }
  return scores
}

function managedScores(policy, row, now, model, mode) {
  if (row.enabled === false || row.signedIn !== true || !Array.isArray(row.windows)) return []
  const daily = model?.free === true || model?.meta?.maasType === 'benefit'
  if (policy.byModel && model?.meta?.maasType === 'education') return []
  return row.windows.flatMap(window => {
    if (!window?.name || window.name !== policy.daily && !policy.gifts?.includes(window.name)) return []
    if (policy.byModel && (window.name === policy.daily) !== daily) return []
    // 套餐重置不是赠送包扣减截止时间。
    return [score({ name: window.name, amount: window.balance, at: row.updatedAt, end: window.expiresAt }, now, policy, mode)]
  })
}

/**
 * 选号重排器：只重排调用方已过滤的候选，绝不新增候选或改写账号偏好。
 *
 * 池路径带会话 modelId 和可选的会话 provider 以查粘滞记录。
 * 自管渠道另带 model 对象以区分 CodeArts 的免费与付费窗口。
 */
export function createQuotaAccountOrder({ read, mode, lastAccount, clock = Date.now }) {
  return (provider, ids, context) => {
    const spec = channelSpec(provider)
    if (!spec || spec.registered === false) return ids
    const current = typeof mode === 'function' ? mode(provider) : 'manual'
    if (current === 'manual' || !Array.isArray(ids) || ids.length < 2) return ids
    if (current === 'sticky') {
      const modelId = typeof context?.modelId === 'string' ? context.modelId : ''
      const last = modelId && typeof lastAccount === 'function' ? lastAccount(context.provider ?? provider, modelId) : null
      // 记录的账号仍在本轮候选里才置顶；已停用/受限/被排除时自然回退手动顺序。
      return last && ids.includes(last) ? [last, ...ids.filter(id => id !== last)] : ids
    }
    if (!spec.capabilities.quotaPriority) return ids
    const scores = scoresFor(spec, read(quotaSnapshotKey(spec)), clock(), context?.model, current)
    const fallback = [0, Infinity]
    return scores.size ? [...ids].sort((a, b) => compare(scores.get(a) ?? fallback, scores.get(b) ?? fallback)) : ids
  }
}
