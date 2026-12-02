// 纯投影的数字与窗口口径：null 是缺读数，只有上游给出的 0 才是零。
export const finite = value => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}
export const number = value => finite(value) === null ? '—' : Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 2 })
export const list = value => Array.isArray(value) ? value : []
export const text = value => typeof value === 'string' ? value.trim() : ''
export const unitText = value => /^credits?$/i.test(text(value)) ? '积分' : text(value)
export const amount = (value, unit) => [number(value), unit].filter(Boolean).join(' ')
export const tightest = values => {
  const known = values.filter(Number.isFinite)
  return known.length ? Math.min(...known) : null
}
export function percentText(fraction) {
  if (!Number.isFinite(fraction)) return '—'
  if (fraction <= 0) return '0%'
  if (fraction < .001) return '<0.1%'
  const percent = Math.round(Math.min(1, fraction) * 1000) / 10
  return `${fraction < 1 ? Math.min(99.9, percent) : percent}%`
}
export const toneOf = f => f === null ? 'info' : f <= .1 ? 'bad' : f <= .3 ? 'warn' : 'good'
export const dataTime = value => Number.isSafeInteger(value) && value > 0 && value <= Date.now() ? value : null
export function timeText(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : value
  if (!Number.isFinite(ms) || ms <= 0 || ms > 8.64e15) return ''
  return new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}
export function remainingOf(window) {
  const balance = finite(window?.balance) ?? finite(window?.remaining)
  if (balance !== null) return balance
  const limit = finite(window?.limit), used = finite(window?.amount)
  return limit > 0 && used !== null ? Math.max(0, limit - used) : null
}
// WorkBuddy/自管窗口的 used 是已用百分比（amount 才是已用绝对数）。
export function fractionOf(window) {
  const remaining = remainingOf(window), limit = finite(window?.limit), used = finite(window?.used)
  const fraction = remaining !== null && limit > 0 ? remaining / limit : used === null ? null : 1 - used / 100
  return fraction === null ? null : Math.max(0, Math.min(1, fraction))
}
export function windowDetails(window, label = '', { unit = unitText(window.unit), resetLabel = '重置', omitRemaining = false } = {}) {
  const prefix = label ? `${label} · ` : ''
  const suffix = /^[A-Za-z]/.test(unit) ? ` ${unit}` : unit === '次' ? '次数' : unit
  const remaining = remainingOf(window), limit = finite(window.limit), used = finite(window.amount)
  const rows = []
  if (remaining !== null) {
    if (!omitRemaining) rows.push([`${prefix}剩余${suffix}`, number(remaining)])
  } else if (used !== null) rows.push([`${prefix}已用${suffix}`, number(used)])
  else if (finite(window.used) !== null) rows.push([`${prefix}剩余`, percentText(fractionOf(window))])
  if (limit > 0) rows.push([`${prefix}总额${suffix}`, number(limit)])
  for (const [kind, value] of [[resetLabel, window.resetsAt], ['到期', window.expiresAt], ['预计用尽', window.runsOutAt]]) {
    const time = timeText(value)
    if (time && !rows.some(([key, val]) => key === prefix + kind && val === time)) rows.push([prefix + kind, time])
  }
  if (window.estimate === true) rows.push([`${prefix}来源`, '估算'])
  return rows
}
