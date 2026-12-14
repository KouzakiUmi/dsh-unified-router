// 仅从 settings.json 的公开快照投影。家族子面读取归属账号池，不单独找凭据或发请求。
import { channelSpec } from '../channel-specs.js'
import { familyModeKey, packQuotaAccounts, quotaChannelVisible, quotaFamilyMode } from '../quota-channel-state.js'
import { accountPool, accountTitle, windowAccounts } from './accounts.js'
import { apiChannel, planChannel } from './console.js'
import { planWindowAccounts } from './plan-accounts.js'
import { finite, list, number, text, toneOf } from './readings.js'
export { timeText } from './readings.js'

export function isUnifiedRaccoon(doc) {
  return quotaFamilyMode(doc?.entries, 'raccoon') === true
}

function packageDetails(packages) {
  const grouped = new Map()
  for (const pkg of list(packages)) {
    if (!pkg || pkg.active === false) continue
    const name = text(pkg.name) || '额度包', remaining = finite(pkg.remaining)
    if (remaining !== null) grouped.set(name, (grouped.get(name) ?? 0) + remaining)
    else if (!grouped.has(name)) grouped.set(name, null)
  }
  return [...grouped].slice(0, 8).map(([label, value]) => [label, number(value)])
}

function packChannel(doc, spec) {
  const { family, unified, accountEntry, balanceEntry, side, rows: accounts } = packQuotaAccounts(doc?.entries, spec)
  const rows = accounts.map(({ account: a, balance: bal }) => {
    return { title: accountTitle(a), plan: text(a.planLabel) || (family ? a.plan === 'pro' ? '订阅' : a.plan === 'free' ? '体验版' : '套餐未知' : ''),
      value: finite(bal?.balance?.total ?? bal?.total), unit: '积分', fraction: null, failed: Boolean(bal?.error || bal?.stale),
      at: bal?.updatedAt, details: packageDetails(bal?.balance?.packages ?? bal?.packages) }
  })
  const empty = accountEntry?.stale ? '账号读取失败' : side.length ? '暂无启用账号' : Array.isArray(accountEntry?.value?.accounts) ? '尚无账号' : '尚无账号快照'
  const stale = balanceEntry?.stale || accountEntry?.stale || doc?.entries?.['provider.status']?.stale || (family && doc?.entries?.[familyModeKey]?.stale)
  return { ...accountPool(rows, { ...balanceEntry, stale }, { empty, configured: side.length > 0 }),
    ...(unified ? { title: spec.familyTitle } : {}) }
}

export function channelFor(doc, id, model = '') {
  const spec = channelSpec(id)
  let result = {}
  if (quotaChannelVisible(doc?.entries, id, spec)) {
    switch (spec.kind) {
      case 'pack': result = packChannel(doc, spec); break
      case 'managed': case 'workbuddy': result = spec.capabilities.quotaPolicy === 'plan-windows'
        ? planWindowAccounts(doc, spec, model) : windowAccounts(doc, spec, model); break
      case 'apikey': result = apiChannel(doc, spec, model); break
      case 'plan': result = planChannel(doc, spec, model); break
    }
  }
  const { fraction = null, ...fields } = result
  return { id, title: spec?.title || id, summary: '—', tone: toneOf(fraction), percent: fraction === null ? null : fraction * 100,
    progressLabel: '剩余额度', details: [], accounts: [], plan: '', at: null, status: '暂无额度数据', configured: false, hasReading: false, ...fields }
}
