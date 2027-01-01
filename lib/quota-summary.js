// Subusage 是渠道速览，不是设置页的另一份账号清单。这里只处理公开读数；
// 不转发账号标识、上游文本、消费清单、赠送分项或模型列表。
import { miniMaxQuotaView } from './channel-contract.js'
import { dailyTokenBalance, live, quotaRowActive } from './quota-evidence.js'
import { buddyCreditReading } from './workbuddy-balance.js'

// 接收端在五分钟整拒收；与推理预选的十分钟证据窗口是两个独立约束。
export const REPORT_RETENTION_MS = 5 * 60_000
export const reportableAt = (at, now) => live(at, now, REPORT_RETENTION_MS - 1)
const list = value => Array.isArray(value) ? value : []
const number = n => Number.isFinite(n) && n >= 0 ? n : null
const percent = n => number(n) !== null && n <= 100 ? n : null
const periods = { window: ['5h', '5 小时'], weekly: ['week', '周'], monthly: ['month', '月'], pack: ['period', '积分包'] }

// 展示层允许沿用失败行的上次读数。上报不能借其它账号的新时间戳刷新旧行。
function availableRows(rows, at, now, summary, byAccountId = false) {
  const seen = new Set(), valid = []
  for (const row of rows) {
    if (row?.enabled === false) continue
    const id = byAccountId ? (row?.id || row?.accountId || row?.uid) : (row?.uid || row?.accountId || row?.id)
    const sampled = row?.updatedAt ?? at
    if (!id || !quotaRowActive(row) || !reportableAt(sampled, now)
      || row.accountRateLimitResetAtMs > now) { summary.partial = true; continue }
    if (seen.has(id)) continue
    seen.add(id)
    valid.push({ row, at: sampled })
  }
  return valid
}

function balance(id, value, unit, label = '可用') {
  const unitKind = unit === '积分' ? 'credit' : unit === 'Token' ? 'token' : ['CNY', 'USD'].includes(unit) ? 'cash' : 'quota'
  return { id, type: 'amount', label, role: 'balance', amount: { value, ...(unit ? { unit } : {}), unitKind } }
}

// percent 一律为已用。只有原始值确实见底才可报 100%，不可因舍入造出限流。
function windowOf(id, period, label, used, reset) {
  const exhausted = used >= 100
  return { id, type: 'window', period, label, percent: exhausted ? 100 : Math.min(99.9, Math.round(used * 10) / 10),
    ...(exhausted ? { status: 'rate-limited' } : {}),
    ...(exhausted && Number.isFinite(reset) && reset <= 8.64e15 ? { resetsAt: new Date(reset).toISOString() } : {}) }
}

function ratio(remaining, limit, used) {
  if (!(number(limit) > 0)) return null
  const left = number(remaining)
  if (left !== null) return left <= limit ? 100 * (1 - left / limit) : null
  return number(used) !== null ? Math.min(100, 100 * (used / limit)) : null
}

function sumReadings(summary, samples, id, unit, label) {
  if (!samples.length) return
  const value = samples.reduce((total, sample) => total + sample.value, 0)
  if (!Number.isFinite(value)) { summary.partial = true; return }
  summary.add(balance(id, value, unit, label ?? (samples.length > 1 ? '可用合计' : '可用')), Math.min(...samples.map(s => s.at)))
}

function accountSummary(summary, spec, rows, now) {
  const credits = [], tokens = [], windows = []
  for (const { row, at } of rows) {
    let value
    if (spec.kind === 'workbuddy') {
      const reading = buddyCreditReading(list(row.windows), now)
      value = reading.value
      if (reading.partial) summary.partial = true
      // 只有比例没有绝对数的套餐，不能把百分比当作积分。
      if (value === null && reading.used !== null) { windows.push({ used: reading.used, at }); continue }
    } else if (spec.kind === 'pack') value = number(row.balance?.total ?? row.total)
    else {
      value = !row.unit || /^(积分|credits?)$/i.test(row.unit) ? number(row.balance) : null
      // 只有当前周期、独立于普通积分的免费日用量可并列展示。钱包分项绝不能再加一次。
      const daily = dailyTokenBalance(row, at, now)
      if (daily !== null) {
        tokens.push({ value: daily, at })
        if (value === null) continue
      }
    }
    if (value === null) summary.partial = true
    else credits.push({ value, at })
  }
  sumReadings(summary, credits, 'balance', '积分')
  sumReadings(summary, tokens, 'daily', 'Token', '今日免费')
  if (windows.length && !credits.length) {
    const best = windows.reduce((a, b) => a.used <= b.used ? a : b)
    summary.add(windowOf('credits', 'period', windows.length > 1 ? '单号最高' : '积分', best.used), best.at)
  } else if (windows.length) summary.partial = true
}

// 百分比不可跨账号相加。多账号时按同一账号内的适用窗口先取瓶颈，再比较账号；
// 不能把甲的五小时和乙的周窗拼成一个实际上不存在的可用档位。
function planAccountSummary(summary, rows, now) {
  const weekly = [], flash = []
  let hasShort = false
  for (const { row, at } of rows) {
    const view = miniMaxQuotaView(row, '', now)
    if (view.partial || view.state === 'unknown') summary.partial = true
    const week = view.windows.find(w => w.period === '7d')
    const five = view.windows.find(w => w.period === '5h')
    const read = w => w?.unlimited ? Infinity : w?.remaining ?? null
    if (five) hasShort = true
    if (read(week) !== null) weekly.push({ value: read(week), at, reset: Date.parse(week.resetsAt) })
    if (rows.length === 1) {
      if (read(five) !== null) flash.push({ value: read(five), at, reset: Date.parse(five.resetsAt) })
    } else if (read(week) !== null && (!five || read(five) !== null)) {
      flash.push({ value: Math.min(read(week), five ? read(five) : Infinity), at })
    }
  }
  function report(options, period, label) {
    if (!options.length) return
    const best = options.reduce((a, b) => a.value >= b.value ? a : b)
    const item = best.value === Infinity ? { type: 'status', id: period, value: `${label}不限量` }
      : windowOf(period, period, label, 100 - best.value, rows.length === 1 ? best.reset : undefined)
    summary.add(item, best.at)
  }
  if (hasShort) report(flash, rows.length === 1 ? '5h' : 'period', rows.length === 1 ? 'M3.1 5 小时' : 'M3.1 单号最高')
  report(weekly, '7d', rows.length === 1 ? '周' : '周单号最高')
}

function apiSummary(summary, snapshot, at, now, { consoleCurrency, preferCreditsWindows }) {
  const quota = snapshot.quota, key = snapshot.balance
  const sampled = quota?.updatedAt ?? at
  if (quota?.status === 'ready' && reportableAt(sampled, now)) {
    const windows = list(quota.windows).filter(w => typeof w?.id === 'string' && !w.estimate)
    const hasCredits = preferCreditsWindows && windows.some(w => w.id.endsWith('-credits') && w.limit > 0)
    let primary = null, pack = null, remaining = null
    for (const w of windows) {
      const [kind, unit] = w.id.split('-')
      if (!Object.hasOwn(periods, kind) || unit === 'requests' && hasCredits) continue
      const [period, label] = periods[kind]
      const reset = Number.isSafeInteger(w.resetInMs) && w.resetInMs > 0 ? sampled + w.resetInMs : null
      if (reset && reset <= now) { summary.partial = true; continue }
      const used = unit === 'percent' ? (percent(w.remaining) !== null ? 100 - w.remaining : percent(w.used)) : ratio(w.remaining, w.limit, w.used)
      if (kind === 'pack') {
        if (used !== null) pack = windowOf(kind, period, label, used, reset)
        else if (unit === 'credits' && number(w.remaining) !== null) pack = balance(kind, w.remaining, '积分', label)
      } else if (used === null && w.limit == null && number(w.remaining) !== null) {
        // 没有总量时，真实余量仍有意义，尤其不能让未知上限的零剩余被其它窗口覆盖。
        const unitLabel = { tokens: 'Token', points: '积分', credits: '积分', requests: '次' }[unit]
        if (unitLabel && (!remaining || w.remaining === 0)) remaining = balance(kind, w.remaining, unitLabel, `${label}可用`)
      } else if (used !== null && (!primary || primary.used < used)) {
        // 同一套餐各周期取剩余比例最低的一窗，名称保留周期，避免三次重复同一套餐。
        primary = { used, item: windowOf(kind, period, label, used, reset) }
      }
    }
    const zeroRemaining = remaining?.amount.value === 0
    if (remaining && (!primary || zeroRemaining)) summary.add(remaining, sampled)
    else if (primary) summary.add(primary.item, sampled)
    if (pack && (!primary && !remaining || primary?.used >= 100 || zeroRemaining)) summary.add(pack, sampled)
    if (summary.items.length) return
    if (number(quota.balance) !== null) {
      // 只用渠道对控制台原始金额的币种约定，绝不借用独立 Key 的币种。
      summary.add(balance('balance', quota.balance, consoleCurrency), sampled)
      return
    }
  } else if (quota && quota.status !== 'needs-console') summary.partial = true
  if (!key || key.error || key.unlimited) return
  const left = number(key.available) ?? (number(key.limit) > 0 && number(key.used) !== null ? Math.max(0, key.limit - key.used) : null)
  if (left !== null) summary.add(balance('balance', left, ['CNY', 'USD'].includes(key.unit) ? key.unit : ''), key.updatedAt ?? at)
}

function poolSummary(summary, snapshot, at, now) {
  const quota = snapshot.quota
  if (quota?.status !== 'ready') return
  const pools = list(quota.pools)
  for (const [i, pool] of pools.entries()) {
    let tightest = null
    for (const [key, period, name] of [['window5h', '5h', '5 小时'], ['window7d', '7d', '周']]) {
      const w = pool?.[key]
      if (!w) continue
      const used = ratio(w.remaining, w.limit)
      const reset = number(w.resetAt) > 0 ? w.resetAt * 1000 : null
      if (used === null || reset && reset <= now) { summary.partial = true; continue }
      if (!tightest || tightest.used < used) tightest = { period, name, used, reset }
    }
    if (!tightest) continue
    const { period, name, used, reset } = tightest
    const title = /^(?:通用|专用|闪电)(?:积分)?池$/.test(pool.name) ? pool.name : `池 ${i + 1}`
    const item = windowOf(`pool-${i}`, period, name, used, reset)
    if (pools.length > 1) Object.assign(item, { pool: `pool-${i}`, poolLabel: title, poolScope: 'independent' })
    summary.add(item, quota.updatedAt ?? snapshot.updatedAt ?? at)
  }
}

/** 返回真正要显示的主读数和它们的采样水位。金额不跨单位，套餐不跨账号求和。 */
export function channelQuotaSummary(spec, entry, now) {
  const snapshot = entry?.value
  if (!snapshot || entry.stale) return null
  const summary = {
    items: [], at: now, partial: false,
    add(item, at) {
      if (!reportableAt(at, now) || this.items.length >= 3) { this.partial = true; return }
      this.at = Math.min(this.at, at)
      this.items.push(item)
    },
  }
  if (spec.kind === 'apikey') apiSummary(summary, snapshot, entry.at, now, spec.capabilities)
  else if (spec.kind === 'plan') poolSummary(summary, snapshot, entry.at, now)
  else {
    const rows = availableRows(list(snapshot.accounts), entry.at, now, summary, spec.kind === 'workbuddy')
    if (spec.capabilities.quotaPolicy === 'plan-windows') planAccountSummary(summary, rows, now)
    else accountSummary(summary, spec, rows, now)
  }
  return summary.items.length ? summary : null
}
