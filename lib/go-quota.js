// Unified Router → DSH Go 原生额度面板的纯数据投影。
// 只读 settings.json 的公开快照，不读取凭据、不发起上游请求。
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
const TITLES = {
  raccoon: 'Raccoon', 'raccoon-pro': 'Raccoon 订阅', qodercn: 'Qoder 中国版', trae: 'TRAE',
  workbuddy: 'WorkBuddy', astudio: 'AStudio', codearts: 'CodeArts', loomy: 'Loomy', qwenwork: '千问办公',
  'sensenova-token-plan': '商汤 Token Plan', agnes: 'Agnes', unisound: '云知声', qianfan: '千帆 Token Plan',
  bailian: '阿里云百炼', stepfun: 'Step Plan',
}
const PACK_IDS = ['raccoon', 'qodercn', 'trae']
const API_IDS = ['agnes', 'unisound', 'qianfan', 'bailian', 'stepfun']
const MANAGED_IDS = ['astudio', 'codearts', 'loomy', 'qwenwork']
const ALL_IDS = [...PACK_IDS, 'raccoon-pro', 'workbuddy', ...MANAGED_IDS, 'sensenova-token-plan', ...API_IDS]

const finite = value => {
  if (typeof value === 'string' && value.trim() === '') return null
  const number = Number(value)
  return typeof value === 'number' || typeof value === 'string' ? Number.isFinite(number) ? number : null : null
}
const round = value => Math.round(value * 100) / 100
const number = value => finite(value) === null ? '—' : round(finite(value)).toLocaleString('zh-CN')
const unitText = value => /^credits?$/i.test(String(value || '').trim()) ? '积分' : String(value || '').trim()
const amount = (value, unit = '') => `${number(value)}${unit ? ` ${unit}` : ''}`
const percentText = fraction => {
  if (!Number.isFinite(fraction)) return '—'
  if (fraction <= 0) return '0%'
  if (fraction < .001) return '<0.1%'
  const percent = Math.round(Math.min(1, fraction) * 1000) / 10
  return `${fraction < 1 ? Math.min(99.9, percent) : percent}%`
}
const toneOf = fraction => !Number.isFinite(fraction) ? 'info' : fraction <= .1 ? 'bad' : fraction <= .3 ? 'warn' : 'good'
const timeText = value => {
  const ms = typeof value === 'string' ? Date.parse(value) : value
  if (!Number.isFinite(ms) || ms <= 0) return ''
  return new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}
const valueOf = (doc, key) => doc?.entries?.[key]?.value ?? null
const atOf = (doc, key) => finite(doc?.entries?.[key]?.at)
const staleOf = (doc, key) => doc?.entries?.[key]?.stale === true
const planOf = account => account?.planLabel || account?.plan || ''

function remainingOf(window) {
  const balance = finite(window?.balance)
  if (balance !== null) return Math.max(0, balance)
  const remaining = finite(window?.remaining)
  if (remaining !== null) return Math.max(0, remaining)
  const limit = finite(window?.limit), used = finite(window?.amount)
  return limit !== null && used !== null ? Math.max(0, limit - used) : null
}
function fractionOf(window) {
  const remaining = remainingOf(window), limit = finite(window?.limit)
  if (remaining !== null && limit > 0) return Math.max(0, Math.min(1, remaining / limit))
  const used = finite(window?.used)
  return used === null ? null : Math.max(0, Math.min(1, 1 - used / 100))
}
function quotaUnitSuffix(unit) {
  if (!unit) return ''
  return /^[A-Za-z]/.test(unit) ? ` ${unit}` : unit === '次' ? '次数' : unit
}
function windowDetailRows(window, label = window?.name || '额度', unitOverride) {
  const remaining = remainingOf(window), limit = finite(window?.limit), used = finite(window?.amount)
  const unit = unitOverride ?? unitText(window?.unit)
  const prefix = label ? `${label} · ` : ''
  const suffix = quotaUnitSuffix(unit)
  const rows = []
  if (remaining !== null) rows.push([`${prefix}剩余${suffix}`, number(remaining)])
  else if (used !== null) rows.push([`${prefix}已用${suffix}`, number(used)])
  if (limit !== null && limit > 0) rows.push([`${prefix}总额${suffix}`, number(limit)])
  const reset = timeText(window?.resetsAt || window?.expiresAt || window?.runsOutAt)
  if (reset) rows.push([`${prefix}${window?.runsOutAt && !window?.resetsAt ? '预计用尽' : '重置'}`, reset])
  if (window?.estimate) rows.push([`${prefix}来源`, '估算'])
  if (!rows.length && window?.display) rows.push([label || '额度', window.display])
  return rows
}
function emptyChannel(id, status = '暂无额度数据') {
  return { id, title: TITLES[id] || id, summary: '—', tone: 'info', percent: 0, progressLabel: '剩余额度', details: [['状态', status]], accounts: [], at: null, status }
}
function finishChannel(channel, doc, key) {
  const stale = staleOf(doc, key)
  const at = atOf(doc, key)
  return { ...channel, at, status: `${stale ? '显示上次结果 · ' : ''}${channel.status}`.replace(/ · $/, '') }
}

function packChannel(doc, id) {
  const keyId = id === 'raccoon-pro' ? 'raccoon' : id
  const accountKey = `${keyId}/account.list`, balanceKey = `${keyId}/credits.balances`
  const source = valueOf(doc, accountKey)?.accounts ?? []
  const balances = valueOf(doc, balanceKey)?.accounts ?? []
  const byName = new Map(balances.map(row => [row?.nickname || row?.name, row]))
  const rows = source.map(account => {
    const balance = balances.find(row => row?.accountId && row.accountId === account.id) ?? byName.get(account.nickname) ?? {}
    return { ...account, amount: finite(balance?.total ?? balance?.balance?.total), packages: balance?.packages ?? balance?.balance?.packages ?? [], updatedAt: finite(balance?.updatedAt) }
  }).filter(account => account.enabled !== false && (id !== 'raccoon-pro' || account.plan === 'pro'))
  const known = rows.filter(row => row.amount !== null)
  if (!rows.length) return emptyChannel(id, '尚无账号')
  if (!known.length) return emptyChannel(id, '额度待更新')
  const total = round(known.reduce((sum, row) => sum + row.amount, 0))
  const details = []
  if (rows.length === 1) {
    const grouped = new Map()
    for (const pkg of rows[0].packages) {
      if (pkg?.active === false) continue
      const label = pkg?.name || '额度包'
      grouped.set(label, (grouped.get(label) ?? 0) + (finite(pkg?.remaining) ?? 0))
    }
    details.push(...[...grouped].slice(0, 6).map(([label, value]) => [label, number(value)]))
    if (!details.length) details.push(['账号', rows[0].nickname || rows[0].name || rows[0].id])
  }
  return finishChannel({
    id, title: TITLES[id], summary: amount(total, '积分'), tone: 'info', percent: 0, progressLabel: '积分余额',
    details, status: '',
    accounts: rows.slice(0, 8).map(row => ({ title: row.nickname || row.name || row.id, subtitle: planOf(row), trailing: row.amount === null ? '—' : amount(row.amount, '积分'), tone: 'info' })),
  }, doc, balanceKey)
}

function workbuddyChannel(doc) {
  const key = 'workbuddy/workbuddy.snapshot'
  const rows = (valueOf(doc, key)?.accounts ?? []).filter(row => row?.signedIn && row.enabled !== false)
  if (!rows.length) return emptyChannel('workbuddy', '尚无账号')
  const projected = rows.map(account => {
    const windows = Array.isArray(account.windows) ? account.windows : []
    const credits = windows.filter(window => /^credits?$/i.test(String(window?.unit || '').trim()))
    const total = credits.find(window => /^total credits$/i.test(window?.name || ''))
    const selected = total ? [total] : credits.filter(window => window?.aside !== true)
    const value = selected.length ? round(selected.reduce((sum, window) => sum + (remainingOf(window) ?? 0), 0)) : null
    const fractions = selected.map(fractionOf).filter(Number.isFinite)
    return { account, windows, value, fraction: fractions.length ? Math.min(...fractions) : null }
  })
  const known = projected.filter(row => row.value !== null)
  if (!known.length) {
    const fractions = projected.flatMap(row => row.windows.filter(window => window?.aside !== true).map(fractionOf)).filter(Number.isFinite)
    const fraction = fractions.length ? Math.min(...fractions) : null
    const windows = projected[0]?.windows.filter(window => window?.aside !== true).slice(0, 6) ?? []
    const details = windows.flatMap(window => windowDetailRows(window, windows.length > 1 ? window.name : ''))
    return finishChannel({ id: 'workbuddy', title: TITLES.workbuddy, summary: Number.isFinite(fraction) ? percentText(fraction) : '—', tone: toneOf(fraction), percent: (fraction ?? 0) * 100, progressLabel: '最紧窗口剩余', details, accounts: [], status: '' }, doc, key)
  }
  const total = round(known.reduce((sum, row) => sum + row.value, 0))
  const fractions = known.map(row => row.fraction).filter(Number.isFinite)
  const fraction = fractions.length ? Math.min(...fractions) : null
  const primary = projected.find(row => row.value !== null)
  const windows = primary?.windows.filter(window => /^credits?$/i.test(String(window?.unit || '').trim())).slice(0, 6) ?? []
  const details = projected.length === 1
    ? windows.flatMap(window => windowDetailRows(window, windows.length > 1 ? window.name : ''))
    : []
  if (projected.length === 1 && windows.length === 1 && round(remainingOf(windows[0]) ?? -1) === total) {
    const duplicate = details.findIndex(([label]) => label.includes('剩余'))
    if (duplicate >= 0) details.splice(duplicate, 1)
  }
  if (projected.length === 1 && !details.length) details.push(['账号', primary?.account.name || primary?.account.uid || primary?.account.id])
  return finishChannel({
    id: 'workbuddy', title: TITLES.workbuddy, summary: amount(total, '积分'), tone: toneOf(fraction), percent: (fraction ?? 0) * 100, progressLabel: '总积分剩余比例',
    details, status: '',
    accounts: projected.slice(0, 8).map(row => ({ title: row.account.name || row.account.uid || row.account.id, subtitle: planOf(row.account), trailing: row.value === null ? '—' : amount(row.value, '积分'), tone: toneOf(row.fraction) })),
  }, doc, key)
}

function managedChannel(doc, id, model) {
  const key = `${id}/managed.snapshot`
  const rows = (valueOf(doc, key)?.accounts ?? []).filter(row => row?.signedIn && row.enabled !== false)
  if (!rows.length) return emptyChannel(id, '尚无账号')
  const catalog = valueOf(doc, `${id}/managed.models`)?.models ?? []
  const modelInfo = catalog.find(row => row?.id === model)
  const gated = id === 'codearts' && typeof modelInfo?.free === 'boolean'
  const projected = rows.map(account => {
    let windows = Array.isArray(account.windows) ? account.windows : []
    if (gated) windows = windows.filter(window => (window?.name === '免费日额度') === modelInfo.free)
    const fractions = windows.map(fractionOf).filter(Number.isFinite)
    return { account, windows, amount: finite(account.balance), fraction: fractions.length ? Math.min(...fractions) : null }
  })
  const freeMode = gated && modelInfo.free
  const known = freeMode ? [] : projected.filter(row => row.amount !== null)
  const total = known.length ? round(known.reduce((sum, row) => sum + row.amount, 0)) : null
  const fractions = (freeMode ? projected : known).map(row => row.fraction).filter(Number.isFinite)
  const fraction = fractions.length ? Math.min(...fractions) : null
  const summary = total !== null ? amount(total, unitText(projected.find(row => row.amount !== null)?.account.unit) || '积分') : Number.isFinite(fraction) ? percentText(fraction) : '—'
  const primary = (freeMode ? projected : known)[0] ?? projected[0]
  const windows = primary?.windows.slice(0, 6) ?? []
  const details = projected.length === 1
    ? windows.flatMap(window => windowDetailRows(window, windows.length > 1 ? window.name : ''))
    : []
  if (projected.length === 1 && total !== null && windows.length === 1 && round(remainingOf(windows[0]) ?? -1) === total) {
    const duplicate = details.findIndex(([label]) => label.includes('剩余'))
    if (duplicate >= 0) details.splice(duplicate, 1)
  }
  if (projected.length === 1 && !details.length) details.push(['账号', primary?.account.name || primary?.account.uid || primary?.account.id])
  return finishChannel({
    id, title: TITLES[id], summary, tone: toneOf(fraction), percent: (fraction ?? 0) * 100, progressLabel: total !== null ? '总积分剩余比例' : '最紧窗口剩余', details,
    status: freeMode ? '免费 Token 日额度' : '',
    accounts: projected.slice(0, 8).map(row => ({ title: row.account.name || row.account.uid || row.account.id, subtitle: planOf(row.account), trailing: freeMode ? (Number.isFinite(row.fraction) ? percentText(row.fraction) : '—') : row.amount === null ? '—' : amount(row.amount, unitText(row.account.unit) || '积分'), tone: toneOf(row.fraction) })),
  }, doc, key)
}

function apiChannel(doc, id) {
  const key = `${id}/apikey.snapshot`
  const quota = valueOf(doc, key)?.quota
  if (!quota || quota.status !== 'ready') return emptyChannel(id, quota?.status === 'expired' ? '控制台会话已过期' : quota?.status === 'needs-console' ? '未配置控制台会话' : '暂无额度数据')
  const windows = Array.isArray(quota.windows) ? quota.windows : []
  const labels = { 'weekly-points': '周积分', 'window-points': '5 小时积分', 'monthly-credits': '月度 Credit', 'monthly-tokens': '月度 Token', 'window-credits': '5 小时 Credit', 'pack-credits': '积分包 Credit', 'window-percent': '5 小时额度', 'weekly-percent': '周额度', 'monthly-percent': '月度额度', 'pack-percent': '积分包额度', 'weekly-requests': '每周请求数', 'window-requests': '5 小时请求数' }
  const shortLabels = { 'weekly-points': '周', 'window-points': '5 小时', 'monthly-credits': '月度', 'monthly-tokens': '月度', 'window-credits': '5 小时', 'pack-credits': '积分包', 'window-percent': '5 小时', 'weekly-percent': '周', 'monthly-percent': '月度', 'pack-percent': '积分包', 'weekly-requests': '周', 'window-requests': '5 小时' }
  const fractions = windows.map(window => finite(window?.remaining) !== null && finite(window?.limit) > 0 ? finite(window.remaining) / finite(window.limit) : null).filter(Number.isFinite)
  const fraction = fractions.length ? Math.min(...fractions) : null
  const balance = finite(quota.balance)
  const summary = balance !== null ? `¥${number(balance)}` : Number.isFinite(fraction) ? percentText(fraction) : '—'
  const details = []
  for (const window of windows.slice(0, 8)) {
    const label = labels[window.id] || window.id
    const prefix = windows.length > 1 ? `${shortLabels[window.id] || label} · ` : ''
    const remaining = finite(window.remaining), limit = finite(window.limit), used = finite(window.used)
    const unit = window.id?.includes('tokens') ? 'Token' : window.id?.includes('requests') ? '次' : window.id?.includes('credits') ? (id === 'stepfun' ? 'Credit' : '积分') : '积分'
    const suffix = quotaUnitSuffix(unit)
    if (window.id?.endsWith('-percent')) {
      if (windows.length > 1) details.push([`${prefix}剩余`, remaining !== null ? percentText(remaining / 100) : `已用 ${number(used)}%`])
    } else {
      if (remaining !== null) details.push([`${prefix}剩余${suffix}`, number(remaining)])
      else if (used !== null) details.push([`${prefix}已用${suffix}`, number(used)])
      if (limit !== null && limit > 0) details.push([`${prefix}总额${suffix}`, number(limit)])
    }
    const sampledAt = atOf(doc, key), resetInMs = finite(window.resetInMs)
    const resetAt = sampledAt !== null && resetInMs > 0 ? sampledAt + resetInMs : null
    if (resetAt !== null) details.push([`${prefix}重置`, timeText(resetAt)])
  }
  if (!details.length) {
    if (windows.length === 1) details.push(['窗口', labels[windows[0].id] || windows[0].id])
    else if (balance !== null) details.push(['余额来源', '控制台'])
    else details.push(['套餐', quota.plan || '—'])
  }
  return finishChannel({ id, title: TITLES[id], summary, tone: toneOf(fraction), percent: (fraction ?? 0) * 100, progressLabel: '最紧窗口剩余', details: details.length ? details : [['套餐', quota.plan || '—']], accounts: [], status: '', plan: quota.plan || '' }, doc, key)
}

function planChannel(doc, model) {
  const id = 'sensenova-token-plan', key = `${id}/plan.snapshot`
  const quota = valueOf(doc, key)?.quota
  if (!quota || quota.status !== 'ready') return emptyChannel(id, quota?.status === 'expired' ? '登录已失效' : '未登录控制台')
  const pools = Array.isArray(quota.pools) ? quota.pools : []
  const matches = pools.filter(pool => Array.isArray(pool?.modelIds) && pool.modelIds.includes(model))
  const dedicated = matches.filter(pool => ['dedicated', 'flash'].includes(String(pool?.poolType || '').toLowerCase()))
  const chosen = dedicated[0] ?? matches[0] ?? pools[0]
  if (!chosen) return emptyChannel(id, '当前模型没有匹配的积分池')
  const windowList = [[chosen.window5h, '5 小时'], [chosen.window7d, '7 天']].filter(([window]) => window)
  const windows = windowList.flatMap(([window, label]) => windowDetailRows({ ...window, unit: '积分', resetsAt: finite(window.resetAt) ? finite(window.resetAt) * 1000 : '' }, windowList.length > 1 ? label : '', '积分'))
  const grant = finite(chosen.grantBalance)
  if (grant !== null) windows.push(windowList.length ? ['赠送积分', number(grant)] : ['额度来源', '赠送积分'])
  const fractions = windowList.map(([window]) => fractionOf(window)).filter(Number.isFinite)
  const fraction = fractions.length ? Math.min(...fractions) : null
  const summary = Number.isFinite(fraction) ? percentText(fraction) : grant !== null ? amount(grant, '积分') : '—'
  return finishChannel({ id, title: TITLES[id], summary, tone: toneOf(fraction), percent: (fraction ?? 0) * 100, progressLabel: '最紧窗口剩余', details: windows, accounts: [], status: '', plan: quota.plan || chosen.name || '' }, doc, key)
}

function channelFor(doc, id, model) {
  if (PACK_IDS.includes(id) || id === 'raccoon-pro') return packChannel(doc, id)
  if (id === 'workbuddy') return workbuddyChannel(doc)
  if (MANAGED_IDS.includes(id)) return managedChannel(doc, id, model)
  if (API_IDS.includes(id)) return apiChannel(doc, id)
  if (id === 'sensenova-token-plan') return planChannel(doc, model)
  return emptyChannel(id)
}

export function buildQuotaData(doc, selection = {}, now = Date.now()) {
  const provider = typeof selection?.provider === 'string' ? selection.provider : ''
  const model = typeof selection?.model === 'string' ? selection.model : ''
  const current = ALL_IDS.includes(provider) ? channelFor(doc, provider, model) : null
  if (current) {
    const accountRows = current.accounts.length > 1
      ? current.accounts.map(account => [account.title, account.trailing]) : []
    const details = [...current.details, ...accountRows].slice(0, 24)
    return { ...current, details, plan: current.plan || '', providerLabel: current.title,
      updated: current.at ? `更新于 ${timeText(current.at)}` : '尚未读取',
      summaryText: [current.title, current.summary, current.plan || '', ...details.map(([label, value]) => `${label}：${value}`)].filter(Boolean).join('\n') }
  }
  const channels = ALL_IDS.map(id => channelFor(doc, id, model)).filter(channel => channel.summary !== '—' || channel.status !== '暂无额度数据')
  const fractions = channels.map(channel => channel.percent / 100).filter(value => value > 0)
  const fraction = fractions.length ? Math.min(...fractions) : null
  const details = channels.slice(0, 24).map(channel => [channel.title, channel.summary])
  return {
    id: 'all', title: 'Unified Router', providerLabel: '全部渠道', summary: channels.length ? `${channels.length} 个渠道` : '—', tone: 'info', percent: (fraction ?? 0) * 100,
    progressLabel: '最紧渠道剩余', details, accounts: channels.slice(0, 8).map(channel => ({ title: channel.title, subtitle: channel.status, trailing: channel.summary, tone: channel.tone })),
    at: null, plan: '', status: provider ? '当前模型不是 Unified Router 渠道，显示全部额度。' : '当前会话未选择模型，显示全部额度。',
    updated: now ? `读取于 ${timeText(now)}` : '尚未读取', summaryText: details.map(([label, value]) => `${label}：${value}`).join('\n'),
  }
}

export function goQuotaView() {
  return {
    type: 'stack', title: 'Unified Router 额度', children: [
      { type: 'metric', label: { $: 'data.providerLabel' }, value: { $: 'data.summary' }, caption: { $: 'data.plan' }, tone: { $: 'data.tone' } },
      { type: 'text', text: { $: 'data.status' }, tone: 'muted' },
      { type: 'keyValue', items: { $: 'data.details' } },
      { type: 'text', text: { $: 'data.updated' }, tone: 'muted' },
      { type: 'actions', items: [
        { label: '重新读取', action: 'refresh', icon: 'refresh', style: 'primary' },
        { label: '复制摘要', action: 'copy', icon: 'copy' },
      ] },
    ],
  }
}

const adapter = globalThis[Symbol.for('dsh.go.direct')]
const hostPath = path => adapter && typeof adapter.toHost === 'function' ? adapter.toHost(path) : path
const home = process.env.DSH_HOME || join(homedir(), '.dsh')
const profile = process.env.DSH_PROFILE || 'web'
const snapshotFiles = [
  process.env.UNIFIED_ROUTER_SNAPSHOT_FILE,
  join(home, 'state', profile, 'dsh-unified-router', 'settings.json'),
  join(home, 'state', 'web', 'dsh-unified-router', 'settings.json'),
  join(home, 'state', 'dsh-unified-router', 'settings.json'),
].filter(Boolean).map(hostPath)

async function readSnapshot() {
  let lastError
  for (const file of snapshotFiles) {
    try {
      const doc = JSON.parse(await readFile(file, 'utf8'))
      if (doc?.version === 1 && doc.entries && typeof doc.entries === 'object') return doc
    } catch (error) { lastError = error }
  }
  throw lastError || new Error('额度快照不存在')
}

/** 从官方会话事件还原当前模型：pending 的 model/selection 优先于已落地的 request/header。 */
export function modelSelectionFromEvents(events) {
  if (!Array.isArray(events)) return null
  const same = (a, b) => a === b || (a && b && a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort)
  const pick = value => {
    const provider = typeof value?.provider === 'string' ? value.provider : ''
    const model = typeof value?.model === 'string' ? value.model : ''
    if (!provider || !model) return null
    return { provider, model, ...(typeof value.reasoningEffort === 'string' && value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
  }
  let lastUsed = null, pending = null
  for (const event of events) {
    if (event?.type === 'model/selection') {
      const selected = pick(event.data)
      if (selected && !same(selected, pending)) pending = selected
      continue
    }
    if (event?.type !== 'request/header') continue
    const selected = pick(event.data?.header?.config)
    if (!selected) continue
    lastUsed = same(selected, lastUsed) ? lastUsed : selected
    if (same(pending, selected)) pending = null
  }
  return pending ?? lastUsed
}

/** 注册 DSH Go 原生额度面板；没有 dshGo 桥接时不影响 Web 与推理。 */
export function registerGoQuota(ctx) {
  if (typeof ctx?.inject !== 'function') return
  ctx.inject(['dshGo'], scope => {
    if (!scope?.dshGo) return
    let cache = null, error = '', pending = null, disposed = false
    const listeners = new Set()
    const sessionsOf = () => ctx.get?.('sessions', false) ?? null
    const selectionFor = target => {
      try {
        const session = typeof target?.sessionId === 'string' ? sessionsOf()?.get?.(target.sessionId) : null
        const selected = session?.snapshotEvents ? modelSelectionFromEvents(session.snapshotEvents()) : null
        if (selected) return selected
      } catch { /* 会话投影不可用时回退 Agent 当前选择 */ }
      try {
        const agent = ctx.get?.('agents', false)?.get?.(target?.sessionId)
        const current = agent?.model?.current?.()
        return current && typeof current.provider === 'string' && typeof current.model === 'string' ? current : {}
      } catch { return {} }
    }
    const dataFor = target => {
      const data = buildQuotaData(cache, selectionFor(target))
      if (!cache) data.status = error ? `读取失败：${error}` : '正在读取额度快照。'
      return data
    }
    const publish = () => {
      for (const listener of listeners) {
        try { listener.emit(dataFor(listener.scope)) } catch { /* 单个订阅失败不影响其它面板 */ }
      }
    }
    const offSession = ctx.on?.('session/event', (session, event) => {
      if (event?.type !== 'model/selection' && event?.type !== 'request/header') return
      for (const listener of listeners) {
        if (listener.scope?.sessionId !== session?.id) continue
        try { listener.emit(dataFor(listener.scope)) } catch { /* 单个订阅失败不影响其它面板 */ }
      }
    })
    const read = () => {
      if (disposed) return Promise.resolve()
      if (pending) return pending
      pending = readSnapshot().then(doc => {
        if (!disposed) { cache = doc; error = '' }
      }, cause => {
        if (!disposed) error = cause?.code === 'ENOENT' ? '尚未生成额度快照' : '额度快照读取失败'
      }).finally(() => {
        pending = null
        if (!disposed) publish()
      })
      publish()
      return pending
    }
    const watch = (target, emit) => {
      if (disposed) return () => {}
      const listener = { scope: target, emit }
      listeners.add(listener)
      emit(dataFor(target))
      void read()
      return () => listeners.delete(listener)
    }

    scope.dshGo.panel('quota', {
      view: goQuotaView,
      data: (target, emit) => watch(target, emit),
      actions: {
        refresh: () => { void read(); return { toast: '正在重新读取额度' } },
        copy: (target, event) => {
          const data = dataFor(target)
          return { copy: data.summaryText, toast: String(event?.locale || '').startsWith('en') ? 'Quota copied' : '额度摘要已复制' }
        },
      },
    })
    scope.effect(() => () => { disposed = true; offSession?.(); listeners.clear() }, 'unified-router: Go quota')
  })
}
