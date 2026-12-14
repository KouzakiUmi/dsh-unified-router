// 上报边界只负责确定「哪张卡、哪些账号、哪一版数据」。摘要计算不依赖宿主或接收端服务。
import { CHANNEL_SPECS, REGISTERED_CHANNEL_SPECS, familyOwnerOf } from './channel-specs.js'
import { familyModeKey, packQuotaAccounts, quotaFamilyMode, quotaProviderEnabled, quotaSnapshotKey, snapshotValue } from './quota-channel-state.js'
import { channelQuotaSummary, reportableAt } from './quota-summary.js'

export const QUOTA_INGEST_PREFIX = 'unified-router'
export const QUOTA_INGEST_LABEL = 'Unified Router'
// 三轮采集没有新数据，接收端先标记缓存；五分钟后接收端自动清理。
export const QUOTA_INGEST_TTL_MS = 3 * 60_000
const sourceFor = spec => `${QUOTA_INGEST_PREFIX}-${spec.id}`
export const quotaIngestSources = () => CHANNEL_SPECS.map(sourceFor)

export function quotaIngestResourceKeys() {
  const keys = new Set()
  for (const spec of REGISTERED_CHANNEL_SPECS) {
    if (!spec.capabilities.quota && spec.kind !== 'pack') continue
    keys.add(quotaSnapshotKey(spec))
    if (spec.kind === 'pack') {
      keys.add('provider.status')
      keys.add(`${familyOwnerOf(spec.id)}/account.list`)
    }
    if (spec.capabilities.unifiedModels) keys.add(familyModeKey)
  }
  return [...keys]
}

// 读取失败、缺少数据或历史缓存不等于清空账号。只撤回明确关闭、停服或已确认空池的卡。
function closedSource(spec, resources) {
  if (spec.registered === false || quotaProviderEnabled(resources, spec, { freshOnly: true }) === false) return true
  if (spec.kind === 'pack') {
    const { owner, family, completeList, rows } = packQuotaAccounts(resources, spec)
    const mode = family ? quotaFamilyMode(resources, owner, { freshOnly: true }) : false
    if (mode && spec.id !== owner) return true
    // 余额接口可能短暂返回空表；与是否真的删光了账号是两件事。
    return completeList && mode !== null && !rows.length
  }
  if (spec.kind !== 'managed' && spec.kind !== 'workbuddy') return false
  const entry = resources[quotaSnapshotKey(spec)], value = snapshotValue(entry)
  if (entry?.stale || !Array.isArray(value?.accounts)) return false
  if (!value.accounts.length) return spec.kind !== 'workbuddy' || value.accountsEmptyConfirmed === true
  return value.accounts.every(row => row?.enabled === false)
}

export function quotaIngestSourcesToRevoke(resources = {}) {
  return CHANNEL_SPECS.filter(spec => {
    try { return closedSource(spec, resources) } catch { return false }
  }).map(sourceFor)
}

function sourcePayload(spec, resources, now) {
  if (!spec.capabilities.quota && spec.kind !== 'pack') return
  if (quotaProviderEnabled(resources, spec) === false) return
  const raw = resources[quotaSnapshotKey(spec)]
  if (!raw || raw.stale || raw.at != null && !reportableAt(raw.at, now)) return
  let entry = { at: raw.at, value: snapshotValue(raw) }
  let unified = false, partial = false
  if (spec.kind === 'pack') {
    const { owner, family, accountEntry, completeList, rows } = packQuotaAccounts(resources, spec)
    unified = family && quotaFamilyMode(resources, owner, { freshOnly: true }) === true
    if (family && (resources[familyModeKey]?.stale || unified && spec.id !== owner)) return
    if (accountEntry && (!completeList || accountEntry.at != null && !reportableAt(accountEntry.at, now))) return
    if (family && !completeList) return // 套餐归属不明时不能把同一份余额推到两侧。
    partial = resources['provider.status']?.stale === true
    if (completeList) {
      const accounts = rows.map(({ account, balance }) => ({ ...balance, accountId: account.id,
        reloginRequired: account.reloginRequired || (account.refreshable === false && account.expiresAt > 0 && account.expiresAt <= now),
        accountRateLimitResetAtMs: account.accountRateLimitResetAtMs }))
      entry = { at: raw.at, value: { accounts } }
    }
  }
  const summary = channelQuotaSummary(spec, entry, now)
  if (!summary) return
  return {
    source: sourceFor(spec), label: unified ? spec.familyTitle : spec.title, state: 'ok',
    coverage: partial || summary.partial ? 'partial' : 'complete', quotas: summary.items,
    ttlMs: QUOTA_INGEST_TTL_MS, receivedAt: summary.at,
  }
}

export function buildQuotaIngestPayloads(resources = {}, { now = Date.now, onInvalid } = {}) {
  const time = now(), payloads = []
  for (const spec of REGISTERED_CHANNEL_SPECS) {
    try {
      const payload = sourcePayload(spec, resources, time)
      if (payload) payloads.push(payload)
    } catch { onInvalid?.(spec.id) }
  }
  return payloads
}
