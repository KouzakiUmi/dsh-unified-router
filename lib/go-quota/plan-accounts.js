// 已声明套餐主窗的自管账号。不把各号的百分比相加，也不让参考钱包顶替当前模型的读数。
import { miniMaxQuotaView, miniMaxScopeLabel } from '../channel-contract.js'
import { accountTitle } from './accounts.js'
import { amount, dataTime, list, text, tightest, timeText, toneOf } from './readings.js'

export function planWindowAccounts(doc, spec, model) {
  const entry = doc?.entries?.[`${spec.id}/${spec.kind}.snapshot`]
  const source = list(entry?.value?.accounts).filter(a => text(a?.id))
  const rows = source.filter(a => a.enabled !== false && a.signedIn === true).map(account => {
    const { windows, credits, creditDetails, summary, expiresAt } = miniMaxQuotaView(account, model)
    const details = []
    for (const w of windows) {
      const label = model ? w.label : `${w.label} · ${miniMaxScopeLabel(w.models)}`
      details.push([label, w.display])
      if (w.resetsAt) details.push([`${w.label} · 重置`, timeText(w.resetsAt)])
    }
    const auxiliary = creditDetails.map(({ value, label, note }) => [note ? `${label} · ${note}` : label, amount(value, '积分')])
    details.push(...auxiliary)
    if (expiresAt) details.push(['套餐到期', timeText(expiresAt)])
    const known = windows.some(w => w.remaining !== null || w.unlimited)
    const remaining = tightest(windows.map(w => w.remaining))
    const auxiliarySummary = credits.total !== null ? `账号积分 ${amount(credits.total, '积分')}` : auxiliary.map(pair => pair.join(' ')).join(' · ')
    return { title: accountTitle(account), plan: text(account.plan), summary, details, known, auxiliary: auxiliarySummary,
      fraction: remaining === null ? null : remaining / 100, at: dataTime(account.updatedAt) ?? (account.error ? null : dataTime(entry.at)), failed: !!account.error }
  })
  const first = rows.length === 1 ? rows[0] : null, known = rows.filter(row => row.known)
  const withData = rows.filter(row => row.known || row.auxiliary)
  const notes = []
  if (!rows.length) notes.push(entry?.stale || source.some(a => a.enabled !== false && a.error) ? '额度读取失败' : source.length ? '暂无可用账号'
    : Array.isArray(entry?.value?.accounts) ? '尚无账号' : '尚无账号快照')
  if (rows.length && !withData.length && (entry?.stale || rows.some(row => row.failed))) notes.push('额度读取失败')
  if (withData.length && (entry?.stale || withData.some(row => row.failed))) notes.push('显示上次结果')
  if (rows.some(row => row.failed) && rows.some(row => !row.failed)) notes.push('部分账号读取失败')
  if (!first && known.length && known.length < rows.length) notes.push('部分账号未读到套餐额度')
  // 多账号各自保留套餐窗/参考金额；无模型的总览也能看出每个窗口适用的模型。
  const details = first ? first.details : rows.flatMap(row => row.details.map(([label, value]) => [`${row.title} · ${label}`, value]))
  const referenceSummary = !model && !known.length && withData.length
    ? first ? first.auxiliary : `${withData.length} 个账号有积分读数` : ''
  return { configured: source.length > 0, hasReading: known.length > 0, hasReference: withData.some(row => row.auxiliary), referenceSummary,
    summary: first?.summary ?? (rows.length ? `${rows.length} 个账号` : '—'), fraction: first?.fraction ?? null,
    plan: first?.plan ?? '', status: notes.join(' · '), at: withData.every(row => row.at !== null) ? tightest(withData.map(row => row.at)) : null,
    accounts: rows.map(row => ({ title: row.title, subtitle: row.plan, trailing: row.summary, tone: toneOf(row.fraction) })), details }
}
