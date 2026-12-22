import { amount, dataTime, finite, fractionOf, list, percentText, remainingOf, text, tightest, toneOf, unitText, windowDetails } from './readings.js'
import { accountQuotaPools, selectedCreditWindows } from '../channel-contract.js'

// 各账号先投影自己的适用额度，再汇总；绝不取首个账号的窗口冒充整个账号池。
// value 是绝对余额，fraction 是窗口余量（两者都可为 0），unknown 不参与相加。
export function accountPool(rows, entry, { empty = '尚无账号', configured = rows.length > 0, status = '', noReading = '' } = {}) {
  const sums = rows.filter(row => row.value !== null)
  const known = rows.filter(row => row.value !== null || row.fraction !== null || row.windowReading)
  const units = new Set(sums.map(row => row.unit))
  const sum = sums.length && units.size === 1 ? sums.reduce((n, row) => n + row.value, 0) : null
  const fraction = rows.length === 1 ? rows[0].fraction : null
  const reading = row => row.value !== null ? amount(row.value, row.unit) : row.fraction !== null ? percentText(row.fraction) : row.windowReading || '—'
  const summary = sum !== null ? amount(sum, sums[0].unit) : rows.length === 1 ? reading(rows[0]) : known.length ? `${rows.length} 个账号` : '—'
  const notes = []
  const partial = known.length < rows.length || (sum !== null && sums.length < rows.length) || sums.some(row => row.partial)
  if (!rows.length) notes.push(empty)
  else if (!known.length && !status) notes.push(noReading || (rows.some(row => row.failed) || entry?.stale ? '额度读取失败' : '额度待更新'))
  if (status) notes.push(status)
  if (known.length && partial) notes.push(sum !== null ? '仅合计已读额度' : '部分账号暂无读数')
  if (known.some(row => row.failed) || (known.length && entry?.stale)) notes.push('显示上次结果')
  if (known.length && rows.some(row => row.failed) && rows.some(row => !row.failed)) notes.push('部分账号读取失败')
  const first = rows.length === 1 ? rows[0] : null
  // 失败行的余额来自上次成功值；缺那次的时间时，绝不能回填本轮写盘时间。
  const times = known.map(row => dataTime(row.at) ?? (row.failed ? null : dataTime(entry?.at)))
  return { summary, configured, hasReading: known.length > 0, fraction, status: notes.join(' · '),
    at: times.includes(null) ? null : tightest(times), plan: first?.plan ?? '',
    accounts: rows.map(row => ({ title: row.title, subtitle: row.plan, trailing: reading(row), tone: toneOf(row.fraction) })),
    details: first && known.length ? first.details.length ? first.details : [['账号', first.title]] : [],
  }
}

export const accountTitle = account => text(account.nickname) || text(account.name) || text(account.uid) || text(account.id) || '账号'

// 对齐 workbuddyAccountCredits：Total 已含基础及额外额度，但不含独立的 Prepaid。
// 找主读数前先做模型筛选；仅有比例的 credit 窗口不能算出积分数。
function buddyCredits(windows) {
  const credits = windows.filter(w => unitText(w.unit) === '积分')
  const known = credits.filter(w => remainingOf(w) !== null)
  const selected = selectedCreditWindows(known)
  const partial = selectedCreditWindows(credits).some(w => remainingOf(w) === null)
  return { value: selected.length ? selected.reduce((n, w) => n + remainingOf(w), 0) : null, partial,
    fraction: tightest((known.some(w => !w.aside) ? known.filter(w => !w.aside) : known).map(fractionOf)) }
}

// 不能主动查额度时也保留已有窗口。没有分母的读数不要换算为比例，已用/上限也不是余额。
function standaloneReading(windows) {
  for (const w of windows) {
    const unit = unitText(w.unit), remaining = remainingOf(w)
    if (remaining !== null) return `剩余 ${amount(remaining, unit)}`
    if (finite(w.amount) !== null) return `已用 ${amount(w.amount, unit)}`
    if (finite(w.limit) !== null) return `上限 ${amount(w.limit, unit)}`
  }
  return ''
}

export function windowAccounts(doc, spec, model) {
  const { id, kind } = spec
  const noQuotaQuery = spec.capabilities?.quota === false
  const entry = doc?.entries?.[`${id}/${kind}.snapshot`], raw = list(entry?.value?.accounts).filter(a => text(a?.id))
  const isBuddy = kind === 'workbuddy'
  const catalog = doc?.entries?.[`${id}/managed.models`]
  const policy = spec.capabilities.quotaPriority
  const gate = policy?.byModel && !!model
  const free = gate ? list(catalog?.value?.models).find(m => m?.id === model)?.free : null
  const active = raw.filter(a => a.enabled !== false && a.signedIn === true)
  if (active.length && gate && typeof free !== 'boolean') {
    const rows = active.map(account => {
      const details = accountQuotaPools(account, policy.daily, policy.total).flatMap(w =>
        windowDetails(w, w.name, { resetLabel: '周期结束' }))
      return { title: accountTitle(account), plan: text(account.plan), value: null, fraction: null,
        windowReading: details.length ? '账号额度' : '', at: account.updatedAt, failed: !!account.error, details }
    })
    const result = accountPool(rows, entry)
    if (rows.length > 1) result.details = rows.flatMap(r => r.details.map(([k, v]) => [`${r.title} · ${k}`, v]))
    return { ...result, hasReference: result.hasReading, hasReading: false }
  }
  const rows = active.map(account => {
    const windows = list(account.windows).filter(w => w && (!model ||
      (!list(w.models).length || w.models.includes(model)) && !list(w.notModels).includes(model)))
      .filter(w => !gate || (w.name === policy.daily) === free)
    const credits = isBuddy ? buddyCredits(windows) : null
    const value = isBuddy ? credits.value : free === true ? null : finite(account.balance)
    const primary = windows.filter(w => !w.aside && (!gate || free || w.name === policy.total))
    const fraction = isBuddy && value !== null ? credits.fraction : value !== null ? null : tightest(primary.map(fractionOf))
    const unit = unitText(account.unit) || '积分'
    const details = windows.slice(0, 16).flatMap(w => windowDetails(w, windows.length > 1 ? text(w.name) || '额度' : '', {
      unit: unitText(w.unit), resetLabel: gate ? '周期结束' : '重置',
      omitRemaining: windows.length === 1 && value !== null && remainingOf(w) === value,
    }))
    const windowReading = noQuotaQuery && value === null && fraction === null ? standaloneReading(windows) : ''
    return { title: accountTitle(account), plan: text(account.planLabel) || text(account.plan), at: account.updatedAt,
      value, fraction, unit, windowReading, partial: credits?.partial === true,
      failed: Boolean(account.error), details }
  })
  const empty = raw.some(a => a.enabled !== false && a.error) || entry?.stale ? '额度读取失败'
    : raw.length ? '暂无可用账号' : !Array.isArray(entry?.value?.accounts) || isBuddy && !entry.value.accountsEmptyConfirmed ? '尚无账号快照' : '尚无账号'
  const status = active.length && free === true ? '免费 Token 日额度' : ''
  const result = accountPool(rows, { ...entry, stale: entry?.stale || (gate && catalog?.stale) }, {
    empty, configured: raw.length > 0, status, noReading: noQuotaQuery ? '不提供额度查询' : '',
  })
  if (active.length && raw.some(a => a.enabled !== false && !a.signedIn && a.error)) result.status = [result.status, '部分账号未登录'].filter(Boolean).join(' · ')
  return result
}
