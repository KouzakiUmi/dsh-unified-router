// 额度窗口、积分包汇总与跨渠道额度展示纯函数。
// 集中放置供设置页与输入栏额度药丸共用，避免 store/quota.js 依赖 providers/* 私有实现。

export function windowRemainingAmount(window) {
  if (!window) return null
  if (typeof window.balance === 'number' && Number.isFinite(window.balance)) return window.balance
  if (typeof window.amount === 'number' && Number.isFinite(window.amount) && window.limit > 0) {
    return Math.max(0, Math.round((window.limit - window.amount) * 10000) / 10000)
  }
  return null
}
export function windowRemainingNote(window, unitText = window?.unit || '') {
  const remaining = windowRemainingAmount(window)
  if (remaining === null) return false
  return `剩余 ${displayNumber(remaining)}${window.limit > 0 ? ` / ${displayNumber(window.limit)}` : ''}${unitText ? ` ${unitText}` : ''}`
}
export const displayCreditUnit = unit => /^credits?$/i.test(String(unit || '').trim()) ? '积分' : String(unit || '').trim()
export function quotaPercent(fraction) {
  return `${fraction > 0 && fraction < 0.01 ? '<1' : Math.floor(fraction * 100 + 1e-9)}%`
}
export function quotaPercentText(fraction) {
  if (!Number.isFinite(fraction)) return ''
  if (fraction <= 0) return '0%'
  if (fraction < 0.001) return '<0.1%'
  const percent = Math.round(Math.min(1, fraction) * 1000) / 10
  return `${displayNumber(fraction < 1 ? Math.min(99.9, percent) : percent)}%`
}
export function quotaValue(value, unit) {
  return `${displayNumber(value)}${unit ? ` ${unit}` : ''}`
}
/**
 * 百分比窗口：上游只给 0..100 的比例（`unit` 是 `%`），`limit: 100` 是**刻度不是额度**。
 * 把 `100 / 100 %` 当成「100 额度 / 上限 100」渲染出来是纯噪音（它恒等于「剩余 100%」）。
 */
export function isPercentWindow(window) {
  return String(window?.unit ?? '').trim() === '%'
}
/**
 * 说明性窗口：既没有剩余也没有上限、只有上游给的一句文本（典型是「套餐到期 2027-01-01」）。
 * 它**不是额度**：不当主指标、不画余量条、文本原样呈现（不能套「已用 …」）。
 */
export function isNoteWindow(window) {
  if (!window || isPercentWindow(window)) return false
  if (windowRemainingAmount(window) !== null) return false
  for (const key of ['limit', 'used', 'amount']) {
    if (typeof window[key] === 'number' && Number.isFinite(window[key])) return false
  }
  return typeof window.display === 'string' && window.display.trim() !== ''
}
/**
 * 纯余额窗口：既没有上限也没有已用，剩余恰好等于账号余额 —— 它只是把余额行又说了一遍
 * （余额行已经在账号行上给出同一个数），不单独成条。
 */
export function isBalanceEchoWindow(window, balance) {
  if (!window || typeof balance !== 'number' || !Number.isFinite(balance)) return false
  if (typeof window.limit === 'number' && Number.isFinite(window.limit) && window.limit > 0) return false
  if (Number.isFinite(window.used) || Number.isFinite(window.amount)) return false
  return windowRemainingAmount(window) === balance
}
export function quotaWindow(window, caps = {}, showStandalone = false) {
  const style = caps.quotaWindow ?? caps
  const { limit, used, unit } = window
  const unitText = (style.creditUnit ? displayCreditUnit(unit) : unit) || (style.noFraction ? '积分' : '')
  const remaining = windowRemainingAmount(window)
  const percent = isPercentWindow(window)
  const note = isNoteWindow(window)
  const fraction = style.noFraction || note ? null : (remainingFraction(remaining, limit) ?? (used === null ? null : Math.min(1, Math.max(0, 1 - used / 100))))
  const expiry = window.expiresAt || (style.noFraction ? window.resetsAt : '') || window.runsOutAt
  // 已用完的额度不再带「到期 / 预计用尽」：剩余为 0 时到期时刻没有意义。
  // 周期重置时间（resetsAt）仍照常显示，它说明下一次额度何时恢复。
  const exhausted = remaining === 0 || (percent && fraction === 0)
  // 说明性窗口的文本里已经写了日期时不再重复一遍「到期 …」。
  const noteDated = note && /\d{4}-\d{2}-\d{2}/.test(window.display)
  const resetKind = style.resetKind ?? 'reset'
  const number = value => typeof value === 'number' && Number.isFinite(value) ? displayNumber(Math.round(value * 100) / 100) : displayNumber(value)
  let value
  if (note) {
    value = window.display
  } else if (percent) {
    // 比例窗口只说比例：上游 `display`（如「剩余 100%」）优先，否则按比例现算。
    value = window.display || (Number.isFinite(fraction) ? `剩余 ${quotaPercentText(fraction)}` : '')
  } else if (remaining !== null) {
    value = `${number(remaining)}${limit > 0 ? ` / ${number(limit)}${unitText ? ` ${unitText}` : ''}` : unitText ? ` ${unitText}` : ''}`
    if (!style.noFraction && Number.isFinite(fraction) && limit > 0) value += ` · ${quotaPercentText(fraction)}`
  } else if (Number.isFinite(fraction)) {
    value = quotaPercentText(fraction)
  } else if (style.noFraction && window.display) {
    value = window.display
  } else if (showStandalone && !window.display && Number.isFinite(window.amount)) {
    value = `已用 ${quotaValue(window.amount, unitText)}`
  } else if (showStandalone && !window.display && Number.isFinite(limit)) {
    value = `上限 ${quotaValue(limit, unitText)}`
  } else {
    // 上游 `display` 是它的原话（可能已经是「0 / 500」这种完整读数），不替它加「已用」。
    value = window.display || ''
  }
  return {
    label: window.name, fraction, primary: !style.noFraction && !window.aside && !note, meter: !style.noFraction && Number.isFinite(fraction),
    value,
    note: window.estimate ? '估算' : '',
    reset: resetKind === 'reset' ? window.resetsAt : '',
    cycleEnd: resetKind === 'cycleEnd' ? window.resetsAt : '', expires: noteDated || exhausted ? '' : expiry,
    expiringAmount: expiry === window.runsOutAt && window.runsOut > 0 ? quotaValue(window.runsOut, unitText) : '',
  }
}
export function quotaWindowItem(window, caps = {}, showStandalone = false) {
  const detail = quotaWindow(window, caps, showStandalone)
  const style = caps.quotaWindow ?? caps
  const unitText = (style.creditUnit ? displayCreditUnit(window.unit) : window.unit) || (style.noFraction ? '积分' : '')
  // 已用完的额度不再显示「到期 / 预计用尽」：剩余为 0 时到期时刻没有意义。
  // 周期重置时间（resetsAt）仍照常显示，它说明下一次额度何时恢复。
  const exhausted = windowRemainingAmount(window) === 0 || (isPercentWindow(window) && detail.fraction === 0)
  const notes = [
    window.estimate ? '估算' : '',
    Number.isFinite(window.amount) && !(showStandalone && detail.value.startsWith('已用 ')) ? `已用 ${displayNumber(Math.round(window.amount * 100) / 100)}${unitText ? ` ${unitText}` : ''}` : '',
    detail.reset ? `重置 ${displayTime(detail.reset)}` : '',
    detail.cycleEnd ? `周期结束 ${displayTime(detail.cycleEnd)}` : '',
    detail.expires && !exhausted ? `${(caps.quotaWindow ?? caps)?.expiryKind === 'runsOut' ? '预计用尽' : '到期'} ${displayTime(detail.expires)}${detail.expiringAmount ? ` · ${detail.expiringAmount}` : ''}` : '',
  ].filter(Boolean)
  return { label: detail.label, fraction: detail.fraction, value: detail.value, notes }
}

export function displayCreditPackages(packages) {
  const grouped = new Map()
  const ordered = []
  for (const pkg of Array.isArray(packages) ? packages : []) {
    if (!pkg) continue
    const rawName = pkg.name || ''
    const key = `${rawName}\0${pkg.active !== false ? '1' : '0'}\0${pkg.unit || ''}\0${pkg.unlimited === true ? '1' : '0'}`
    let entry = grouped.get(key)
    if (!entry) {
      entry = { base: pkg, count: 0, knownRemaining: false, remaining: 0, expiresAt: null, unlimited: pkg.unlimited === true }
      grouped.set(key, entry)
      ordered.push(entry)
    }
    entry.count += 1
    entry.unlimited ||= pkg.unlimited === true
    if (typeof pkg.remaining === 'number' && Number.isFinite(pkg.remaining)) {
      entry.knownRemaining = true
      entry.remaining += pkg.remaining
    }
    if (typeof pkg.expiresAt === 'number' && Number.isFinite(pkg.expiresAt) && pkg.expiresAt > 0) {
      entry.expiresAt = entry.expiresAt === null ? pkg.expiresAt : Math.min(entry.expiresAt, pkg.expiresAt)
    }
  }
  return ordered.map(({ base, count, knownRemaining, remaining, expiresAt, unlimited }) => {
    const total = knownRemaining ? Math.round(remaining * 100) / 100 : null
    // 已用完的包不显示到期时间；剩余未知（null）不当作零。
    const exhausted = total !== null && total <= 0
    return count === 1 ? { ...base, ...(unlimited ? { unlimited: true, remaining: null } : {}), exhausted: unlimited ? false : exhausted } : {
      ...base,
      ...(unlimited ? { unlimited: true } : {}),
      name: `${base.name || '额度包'}（${count} 笔）`,
      remaining: unlimited ? null : total,
      expiresAt,
      exhausted: unlimited ? false : exhausted,
    }
  })
}

export const percentMetric = fraction => typeof fraction === 'number' && Number.isFinite(fraction)
  ? { value: quotaPercentText(fraction), fraction }
  : undefined

/**
 * 「免费额度面」渠道的空额度识别。
 *
 * 有的渠道给免费用户一个额度恒为 0 的账户面（Agnes）：这既不是读取失败，也不能
 * 当成「没额度」显示 —— 界面要说「免费用户（额度读取为 0）」，否则用户会以为出了问题。
 *
 * 判据只看数据形状，**与渠道名无关**。是否启用由渠道视图的能力声明 `freeTier` 决定
 * （见 `providers/apikey.js` 的 `apiKeyChannel`），共享层不写 `id === 'agnes'`。
 */
export function isFreeTierIdle(quota, balance) {
  if (quota?.status === 'ready') {
    const bal = typeof quota.balance === 'number' && Number.isFinite(quota.balance) ? quota.balance : 0
    const windows = Array.isArray(quota.windows) ? quota.windows : []
    const hasPositive = windows.some(w =>
      (typeof w?.remaining === 'number' && w.remaining > 0) ||
      (typeof w?.limit === 'number' && w.limit > 0) ||
      (typeof w?.used === 'number' && w.used > 0))
    const hasZero = quota.balance === 0 || windows.some(w => w?.remaining === 0 || w?.limit === 0 || w?.used === 0)
    return bal <= 0 && !hasPositive && hasZero
  }
  if (balance && typeof balance === 'object' && !balance.error) {
    return balance.used === 0 && (balance.limit === null || balance.limit <= 0)
  }
  return false
}

export function isPermanentCreditPackage(pkg, providerId) {
  if (!pkg || pkg.active === false) return false
  const expires = pkg.expiresAt ?? pkg.expires
  if (typeof expires === 'number' && Number.isFinite(expires) && expires > 0) return false
  if (typeof expires === 'string' && expires.trim() && Number.isFinite(Date.parse(expires))) return false
  const name = String(pkg.name || pkg.label || '').trim()
  if (/每日|赠送|活动|签到|会员|套餐|月度|周|日额度|体验|福利|新手|邀请|资源包|daily|gift|trial|member|monthly|weekly/i.test(name)) return false
  if (/永久|充值|购买|预付|星火|基础积分|按需积分|加购|permanent|prepaid|top[\s-]?up|buy/i.test(name)) return true
  // 哪些包名在本渠道算「永久积分」：由渠道声明（如 Raccoon 家族的「奖励积分」）。
  const permanentNames = providerCaps(providerId)?.permanentPackageNames
  if (Array.isArray(permanentNames) && permanentNames.includes(name)) return true
  return false
}

export function workbuddyAccountCredits(windows) {
  const list = Array.isArray(windows) ? windows : []
  const creditWindows = list.filter(win => win && /^credits?$/i.test(String(win.unit || '').trim()) && windowRemainingAmount(win) !== null)
  if (!creditWindows.length) return null
  const totalWin = creditWindows.find(win => /^(?:Total credits|总 Credits)$/i.test(win.name))
  const creditsWin = creditWindows.find(win => /^Credits$/i.test(win.name))
  const extraWin = creditWindows.find(win => /^Extra credits$/i.test(win.name))
  const prepaidWin = creditWindows.find(win => /^Prepaid credits$/i.test(win.name))
  const selected = selectedCreditWindows(creditWindows)
  if (!selected.length) return null
  const amount = Math.round(selected.reduce((sum, win) => sum + windowRemainingAmount(win), 0) * 100) / 100
  const rawUnit = selected.find(win => win.unit)?.unit || creditWindows.find(win => win.unit)?.unit || 'credits'
  const unit = displayCreditUnit(rawUnit) || '积分'
  const nonAsideFracs = creditWindows.filter(win => !win.aside && win.limit > 0)
    .map(win => Math.min(1, Math.max(0, windowRemainingAmount(win) / win.limit)))
  const allFracs = nonAsideFracs.length ? nonAsideFracs : creditWindows.filter(win => win.limit > 0)
    .map(win => Math.min(1, Math.max(0, windowRemainingAmount(win) / win.limit)))
  const fraction = allFracs.length ? Math.min(...allFracs) : null
  const subWindows = prepaidWin
    ? (totalWin && creditsWin && extraWin ? [creditsWin, extraWin, prepaidWin]
      : [totalWin ?? creditsWin, extraWin && !totalWin ? extraWin : null, prepaidWin].filter((w, i, arr) => w && arr.indexOf(w) === i))
    : []
  const packages = subWindows.length > 1
    ? subWindows.map(win => ({
      name: win.name,
      remaining: windowRemainingAmount(win),
      unit,
      expiresAt: win.expiresAt || win.runsOutAt || (win === prepaidWin ? '' : win.resetsAt) || '',
      active: true,
    }))
    : []
  return { amount, unit, fraction, packages, selected }
}

export function summarizePoolCredits(rows, providerId) {
  const validRows = Array.isArray(rows) ? rows : []
  const totalsOnly = providerCaps(providerId)?.quotaAccount?.windowDetailsOnly === true
  let total = 0, knownCount = 0, temporary = 0, permanent = 0, packageCount = 0
  let unit = '积分'
  for (const row of validRows) {
    if (row?.unit) unit = row.unit
    const rowAmount = typeof row?.amount === 'number' && Number.isFinite(row.amount) ? row.amount : null
    if (rowAmount !== null) {
      total += rowAmount
      knownCount += 1
    }
    // 窗口存在重叠时不能用窗口之和拆分总额，也不能由差额推算永久积分。
    if (totalsOnly) continue
    const pkgs = Array.isArray(row?.packages) ? row.packages : []
    let rowPkgSum = 0, rowHasPkg = false
    for (const pkg of pkgs) {
      if (!pkg || pkg.active === false) continue
      const rem = typeof pkg.remaining === 'number' && Number.isFinite(pkg.remaining)
        ? pkg.remaining
        : (typeof pkg.balance === 'number' && Number.isFinite(pkg.balance) ? pkg.balance : null)
      if (rem === null || rem < 0) continue
      rowHasPkg = true
      packageCount += 1
      rowPkgSum += rem
      if (isPermanentCreditPackage(pkg, providerId)) permanent += rem
      else temporary += rem
    }
    if (!rowHasPkg && rowAmount !== null && rowAmount > 0) {
      temporary += rowAmount
    } else if (rowHasPkg && rowAmount !== null && rowAmount > rowPkgSum + 1e-6) {
      permanent += (rowAmount - rowPkgSum)
    }
  }
  const known = knownCount > 0
  const hasPackages = packageCount > 0
  const fmt = value => `${displayNumber(Math.round(value * 100) / 100)}`
  const totalText = `${fmt(total)}${unit ? ` ${unit}` : ''}`
  const splitText = `临时 ${fmt(temporary)} · 永久 ${fmt(permanent)}`
  return {
    known,
    count: validRows.length,
    unit,
    total: Math.round(total * 100) / 100,
    temporary: Math.round(temporary * 100) / 100,
    permanent: Math.round(permanent * 100) / 100,
    hasPackages,
    splitText,
    summary: !known ? '' : hasPackages ? `${totalText}（${splitText}）` : totalText,
  }
}

function apikeyMoney(value, unit) {
  return typeof value === 'number' && Number.isFinite(value)
    ? `${unit === 'CNY' ? '¥' : '$'}${value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : '—'
}

function apiQuotaMillions(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return displayNumber(value)
  const millions = Math.round(value / 1e6 * 100) / 100
  return `${millions === 0 && value > 0 ? '<0.01' : displayNumber(millions)}M`
}

function apiQuotaValueText(row, prefix = true, capabilities = {}) {
  const percent = row.id?.endsWith('-percent')
  if (percent) {
    if (row.remaining !== null) return `${prefix ? '剩余 ' : ''}${displayNumber(row.remaining)}%`
    return `已用 ${displayNumber(row.used)}%`
  }
  const format = capabilities.creditDetail ? displayNumber : capabilities.creditMillions ? apiQuotaMillions : displayNumber
  const value = `${row.remaining === null ? `已用 ${format(row.used)}` : `${prefix ? '剩余 ' : ''}${format(row.remaining)}`}${row.limit === null ? '' : ` / ${format(row.limit)}`}`
  const fraction = remainingFraction(row.remaining, row.limit)
  return capabilities.creditMillions && fraction !== null ? `${value} · ${quotaPercentText(fraction)}` : value
}

function apiQuotaResetHint(row, at, now = Date.now()) {
  if (!Number.isFinite(at) || at <= 0 || at > now || !row.resetInMs) return ''
  const minutes = Math.ceil((row.resetInMs - (now - at)) / 60000)
  if (minutes <= 0) return ''
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes / 60) % 24
  const coarse = row.id === 'weekly-points' || row.id === 'weekly-percent' || row.id?.startsWith('monthly-')
    || row.id?.endsWith('-monthly')
  if (coarse && minutes <= 60) return '约 1 小时内重置'
  if (minutes === 1) return '约 1 分钟内重置'
  const duration = [days && `${days} 天`, hours && `${hours} 小时`, !coarse && minutes % 60 && `${minutes % 60} 分钟`].filter(Boolean).join(' ')
  return duration ? `约 ${duration}后重置` : ''
}

const senseNovaQuotaStatus = {
  'needs-console': '未登录', expired: '登录已失效', error: '额度读取失败',
}

function senseNovaQuotaPools(quota, model) {
  if (quota?.status !== 'ready' || !Array.isArray(quota.pools)) return []
  if (!model) return quota.pools
  const matches = quota.pools.filter(pool => Array.isArray(pool?.modelIds) && pool.modelIds.includes(model))
  const hasCredit = pool => {
    const windows = [pool?.window5h, pool?.window7d].filter(Boolean)
    const unknown = windows.some(row => !Number.isFinite(row.remaining))
    const positive = windows.some(row => Number.isFinite(row.remaining) && row.remaining > 0)
    const drained = windows.some(row => Number.isFinite(row.limit) && row.limit > 0 && row.remaining === 0)
    const grantActive = Number.isFinite(pool?.grantBalance) && pool.grantBalance > 0 &&
      (!Number.isFinite(pool?.nearestGrantExpiry) || pool.nearestGrantExpiry * 1000 > Date.now())
    return !drained && (unknown || positive || grantActive)
  }
  const rank = pool => (hasCredit(pool) ? 0 : 1) * 2 + (['dedicated', 'flash'].includes(String(pool.poolType ?? '').toLowerCase()) ? 0 : 1)
  // 专属池优先，但耗尽后必须让仍有余额的通用池成为摘要；两者都保留展示。
  return [...matches].sort((a, b) => rank(a) - rank(b))
}

function senseNovaQuotaDetails(pool) {
  const windows = [[pool.window5h, '5 小时积分'], [pool.window7d, '7 天积分']].flatMap(([row, label]) => !row ? [] : [{
    label, fraction: remainingFraction(row.remaining, row.limit),
    value: row.limit > 0 ? `${displayNumber(row.remaining)} / ${displayNumber(row.limit)} 积分` : `${displayNumber(row.remaining)} 积分`,
    reset: row.resetAt ? row.resetAt * 1000 : null,
  }])
  // 赠送积分为 0 时不占一行：既没有余额也没有到期时间，它只是「没有赠送额度」这句废话。
  if (Number.isFinite(pool.grantBalance) && pool.grantBalance > 0) {
    const expired = Number.isFinite(pool.nearestGrantExpiry) && pool.nearestGrantExpiry * 1000 <= Date.now()
    windows.push({ label: '赠送积分', value: expired ? '已失效' : `${displayNumber(pool.grantBalance)} 积分`,
      expires: !expired && pool.nearestGrantExpiry ? pool.nearestGrantExpiry * 1000 : null,
      expiringAmount: !expired && pool.nearestGrantExpiringBalance > 0 ? `${displayNumber(pool.nearestGrantExpiringBalance)} 积分` : '' })
  }
  return windows
}
