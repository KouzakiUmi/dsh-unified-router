// 仅从 settings.json 的公开快照投影。家族子面读取归属账号池，不单独找凭据或发请求。
import { channelSpec, familyOwnerOf } from '../channel-specs.js'
import { accountPool, accountTitle, windowAccounts } from './accounts.js'
import { apiChannel, planChannel } from './console.js'
import { finite, list, number, text, toneOf } from './readings.js'
export { timeText } from './readings.js'

export function isUnifiedRaccoon(doc) {
  const automation = doc?.entries?.['automation/automation.status']?.value
  return automation?.config?.raccoonUnifiedModels === true &&
    (!Array.isArray(automation.unifiedModelProviders) || automation.unifiedModelProviders.includes('raccoon'))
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
  const owner = familyOwnerOf(spec.id), family = channelSpec(owner)?.capabilities.unifiedModels === true
  const unified = family && spec.id === owner && isUnifiedRaccoon(doc)
  const accountEntry = doc?.entries?.[`${owner}/account.list`], balanceEntry = doc?.entries?.[`${owner}/credits.balances`]
  const source = list(accountEntry?.value?.accounts).filter(a => text(a?.id) && (!a.provider || a.provider === owner))
  const balances = list(balanceEntry?.value?.accounts).filter(row => row && typeof row === 'object')
  const side = source.filter(a => !family || unified || (a.plan === 'pro') === (spec.id !== owner))
  // 只有旧余额行缺 id，且两边昵称（含停用/对侧）都唯一时，才允许用昵称对齐。
  const nickname = row => text(row.nickname) || text(row.name)
  const balanceId = row => row.accountId ?? row.id
  const rows = side.filter(a => a.enabled !== false).map(a => {
    let bal = balances.find(b => balanceId(b) === a.id)
    if (!bal && nickname(a) && source.filter(other => nickname(other) === nickname(a)).length === 1) {
      const matches = balances.filter(b => nickname(b) === nickname(a))
      if (matches.length === 1 && !balanceId(matches[0])) bal = matches[0]
    }
    return { title: accountTitle(a), plan: text(a.planLabel) || (family ? a.plan === 'pro' ? '订阅' : a.plan === 'free' ? '体验版' : '套餐未知' : ''),
      value: finite(bal?.balance?.total ?? bal?.total), unit: '积分', fraction: null, failed: Boolean(bal?.error || bal?.stale),
      at: bal?.updatedAt, details: packageDetails(bal?.balance?.packages ?? bal?.packages) }
  })
  const empty = accountEntry?.stale ? '账号读取失败' : side.length ? '暂无启用账号' : Array.isArray(accountEntry?.value?.accounts) ? '尚无账号' : '尚无账号快照'
  return { ...accountPool(rows, { ...balanceEntry, stale: balanceEntry?.stale || accountEntry?.stale }, { empty, configured: side.length > 0 }),
    ...(unified ? { title: 'Raccoon' } : {}) }
}

export function channelFor(doc, id, model = '') {
  const spec = channelSpec(id)
  let result = {}
  if (spec && spec.registered !== false) {
    switch (spec.kind) {
      case 'pack': result = packChannel(doc, spec); break
      case 'managed': case 'workbuddy': result = windowAccounts(doc, spec, model); break
      case 'apikey': result = apiChannel(doc, spec, model); break
      case 'plan': result = planChannel(doc, spec, model); break
    }
  }
  const { fraction = null, ...fields } = result
  return { id, title: spec?.title || id, summary: '—', tone: toneOf(fraction), percent: fraction === null ? null : fraction * 100,
    progressLabel: '剩余额度', details: [], accounts: [], plan: '', at: null, status: '暂无额度数据', configured: false, hasReading: false, ...fields }
}
