// 已采集快照的渠道开关与账号归属。凭据、余额、账号数量及适配器发布结果都不是提供方开关。
import { channelSpec, familyOwnerOf } from './channel-specs.js'

export const snapshotValue = entry => entry && Object.hasOwn(entry, 'value') ? entry.value : entry
const registered = spec => !!spec && spec.registered !== false
const list = value => Array.isArray(value) ? value : []
const text = value => typeof value === 'string' ? value.trim() : ''
export const familyModeKey = 'automation/automation.status'

export function quotaSnapshotKey(spec) {
  return spec.kind === 'pack' ? `${familyOwnerOf(spec.id)}/credits.balances` : `${spec.id}/${spec.kind}.snapshot`
}

// true / false / null = 已开 / 已关 / 未知。撤回旧卡须有本次成功的开关写入，或非陈旧状态采集；
// 仅有过期读数不足以撤卡，反过来钱包暂不可读也不能抹掉已经确认的关闭操作。
export function quotaProviderEnabled(entries, spec, { freshOnly = false } = {}) {
  const pack = spec.kind === 'pack'
  const entry = entries?.[pack ? 'provider.status' : quotaSnapshotKey(spec)]
  const confirmed = entry?.confirmedSwitches?.[spec.id]
  if (typeof confirmed === 'boolean') return confirmed
  if (freshOnly && entry?.stale === true) return null
  const value = snapshotValue(entry)
  const flag = pack ? value?.statuses?.[spec.id]?.closed
    : spec.kind === 'apikey' || spec.kind === 'plan' ? value?.registerProvider : value?.enabled
  return typeof flag === 'boolean' ? (pack ? !flag : flag) : null
}

export function quotaChannelVisible(entries, id, spec = channelSpec(id)) {
  return registered(spec) && quotaProviderEnabled(entries, spec) !== false
}

export function quotaFamilyMode(entries, owner, { freshOnly = false } = {}) {
  const entry = entries?.[familyModeKey]
  if (freshOnly && entry?.stale === true) return null
  const automation = snapshotValue(entry)
  const flag = automation?.config?.raccoonUnifiedModels
  if (Array.isArray(automation?.unifiedModelProviders) && !automation.unifiedModelProviders.includes(owner)) return false
  return typeof flag === 'boolean' ? flag : null
}

// 家族各模型面独立启停，但只有 owner 有账号列表与余额。按 ID 连接，旧版无 ID 行只接受双侧唯一昵称。
export function packQuotaAccounts(entries, spec) {
  const owner = familyOwnerOf(spec.id), family = channelSpec(owner)?.capabilities.unifiedModels === true
  const unified = family && spec.id === owner && quotaFamilyMode(entries, owner) === true
  const accountEntry = entries?.[`${owner}/account.list`], balanceEntry = entries?.[quotaSnapshotKey(spec)]
  const accounts = snapshotValue(accountEntry)?.accounts, balances = list(snapshotValue(balanceEntry)?.accounts).filter(b => b && typeof b === 'object')
  const source = list(accounts).filter(a => text(a?.id) && (!a.provider || a.provider === owner))
  const side = source.filter(a => !family || unified || (a.plan === 'pro') === (spec.id !== owner))
  const nickname = row => text(row.nickname) || text(row.name)
  const balanceId = row => row.accountId ?? row.id
  const rows = side.filter(a => a.enabled !== false).map(account => {
    let balance = balances.find(b => balanceId(b) === account.id)
    if (!balance && nickname(account) && source.filter(a => nickname(a) === nickname(account)).length === 1) {
      const matches = balances.filter(b => nickname(b) === nickname(account))
      if (matches.length === 1 && !balanceId(matches[0])) balance = matches[0]
    }
    return { account, balance }
  })
  return { owner, family, unified, accountEntry, balanceEntry, side, rows,
    completeList: Array.isArray(accounts) && accounts.length === source.length && accountEntry?.stale !== true }
}
