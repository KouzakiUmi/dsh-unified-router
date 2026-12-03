import { amount, dataTime, finite, fractionOf, list, percentText, remainingOf, text, tightest, toneOf, unitText, windowDetails } from './readings.js'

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
  const find = re => known.find(w => re.test(w.name))
  const total = find(/^(?:Total credits|总 Credits)$/i), base = find(/^Credits$/i), prepaid = find(/^Prepaid credits$/i)
  let selected
  if (total) selected = [total, prepaid].filter(Boolean)
  else if (base) selected = known.filter(w => w === base || w === prepaid || !w.aside)
  else selected = known.some(w => !w.aside) ? known.filter(w => !w.aside) : known
  const partial = credits.some(w => remainingOf(w) === null && (/^Prepaid credits$/i.test(w.name) || !total && !w.aside))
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
  const isBuddy = kind === 'workbuddy', asPackages = id === 'astudio'
  const catalog = doc?.entries?.[`${id}/managed.models`]
  const gate = id === 'codearts' && !!model
  const free = gate ? list(catalog?.value?.models).find(m => m?.id === model)?.free : null
  const unknown = gate && typeof free !== 'boolean'
  const active = raw.filter(a => a.enabled !== false && a.signedIn === true)
  const rows = active.map(account => {
    const windows = unknown ? [] : list(account.windows).filter(w => w && (!model ||
      (!list(w.models).length || w.models.includes(model)) && !list(w.notModels).includes(model)))
      .filter(w => !gate || (w.name === '免费日额度') === free)
    const credits = isBuddy ? buddyCredits(windows) : null
    const balances = asPackages ? windows.map(remainingOf).filter(Number.isFinite) : []
    const value = isBuddy ? credits.value : unknown || free === true ? null : finite(account.balance) ??
      (balances.length ? balances.reduce((a, b) => a + b, 0) : null)
    const primary = windows.filter(w => !w.aside && (!gate || free || w.name === '总积分包'))
    const fraction = isBuddy && value !== null ? credits.fraction : asPackages || value !== null ? null : tightest(primary.map(fractionOf))
    const unit = unitText(account.unit) || '积分'
    const details = windows.slice(0, 16).flatMap(w => windowDetails(w, windows.length > 1 ? text(w.name) || '额度' : '', {
      unit: unitText(w.unit) || (asPackages ? '积分' : ''), resetLabel: asPackages ? '到期' : gate ? '周期结束' : '重置',
      omitRemaining: windows.length === 1 && value !== null && remainingOf(w) === value,
    }))
    const windowReading = noQuotaQuery && value === null && fraction === null ? standaloneReading(windows) : ''
    return { title: accountTitle(account), plan: text(account.planLabel) || text(account.plan), at: account.updatedAt,
      value, fraction, unit, windowReading, partial: credits?.partial || asPackages && finite(account.balance) === null && balances.length < windows.length,
      failed: Boolean(account.error), details }
  })
  const empty = raw.some(a => a.enabled !== false && a.error) || entry?.stale ? '额度读取失败'
    : raw.length ? '暂无可用账号' : !Array.isArray(entry?.value?.accounts) || isBuddy && !entry.value.accountsEmptyConfirmed ? '尚无账号快照' : '尚无账号'
  const status = active.length && unknown ? '当前模型的免费或付费属性未知' : active.length && free === true ? '免费 Token 日额度' : ''
  const result = accountPool(rows, { ...entry, stale: entry?.stale || (gate && catalog?.stale) }, {
    empty, configured: raw.length > 0, status, noReading: noQuotaQuery ? '不提供额度查询' : '',
  })
  if (active.length && raw.some(a => a.enabled !== false && !a.signedIn && a.error)) result.status = [result.status, '部分账号未登录'].filter(Boolean).join(' · ')
  return result
}
