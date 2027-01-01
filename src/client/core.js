// 共享常量、输入校验与 wire 归一化：把主机投影后的数据收编成视图状态。
// 视图绝不保留原始凭据或上游错误（accountsFrom/modelsFrom 等只收编白名单字段）。
// 渠道注册表在 providers/index.js；本模块不定义渠道清单，全部按注册表推导。
// （拼接机制下跨模块按名引用，注册表晚于本模块定义没关系——只在运行时取用。）

export const MODEL_PAGE_SIZE = 15
// 方法集**全部由 `lib/channel-specs.js` 派生**（与宿主同一份规格表）：
// 过去这里手写了六张表与宿主并行维护，漏改任一处的表现是「按钮点了报不支持此操作」。
// 客户端白名单比宿主窄一档 —— `HOST_INTERNAL_METHODS`（签到 / 奖励的只读核实端点）
// 只给宿主调度用，见规格表里的同名常量。
const CLIENT_METHODS = clientMethodSets()
/** 单 Key 订阅渠道（商汤 Token Plan）。 */
export const PLAN_METHODS = CLIENT_METHODS.plan
/** 自管单渠道（WorkBuddy）。 */
export const WORKBUDDY_METHODS = CLIENT_METHODS.workbuddy
/** API Key 渠道（Agnes、云知声）共用；渠道 id 在 `payload.provider` 里带。 */
export const APIKEY_METHODS = CLIENT_METHODS.apikey
/** 自管多账号渠道（AStudio / CodeArts）共用。 */
export const MANAGED_METHODS = CLIENT_METHODS.managed
/** 自动化调度（与渠道无关的全局方法）。 */
export const AUTOMATION_METHODS = CLIENT_METHODS.automation
/** 扩展功能动作（网页提供方选择、网页与决策显式测试）。 */
export const EXTENSIONS_METHODS = CLIENT_METHODS.extensions
/** 客户端可发起的全部方法（渠道池主路径 + 全局 + 单 Key 订阅）。 */
export const METHODS = CLIENT_METHODS.all
/** 统一前端 RPC 传输适配器：所有设置页与输入栏消费端共用同一通信封装。 */
export function createRouterTransport(ctx) {
  return (method, payload, signal) => ctx.connection.rpc.call('/api', 'unified-router', { method, payload }, signal)
}
export const WORKBUDDY_ID = 'workbuddy'
export const allowed = id => PROVIDERS.some(p => p.id === id)
export const packAllowed = id => PACK_PROVIDERS.some(p => p.id === id)
export const text = (value, max = 160) => typeof value === 'string' ? value.slice(0, max) : ''
export const textPoints = (value, max = 160) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : ''
export const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null
/**
 * 转接画面按「渠道 + 登录代次」归属。
 *
 * 帧由发起登录的渠道写进 `state.relay`（带 `provider` 与 `session`），**只有归属本卡的帧**
 * 才交给界面：切到别的卡立即隐藏（不做跨卡展示），切回仍在；没有转接能力的卡一律拿不到画面。
 * 旧实现只判「有没有画面」，QuWork 的登录画面会留在 CodeArts / 小浣熊卡上，
 * 取消按钮还会指向当前卡的不存在动作。
 */
export function relayFrameFor(state, id) {
  const relay = state?.relay
  if (!relay || typeof relay !== 'object' || Array.isArray(relay)) return null
  return typeof relay.provider === 'string' && relay.provider === id ? relay : null
}
// 移动端判定：声明了手机登录路径的渠道（小浣熊转接、API Key 控制台反代/转接）
// 据此选择登录形态；桌面保持原有独立浏览器 / loopback 行为。
export function isMobileClient() {
  return typeof navigator !== 'undefined'
    && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '')
}
export const initial = provider => ({ provider, accounts: [], models: [], balances: [], statuses: {}, selected: '', loadFailed: false,
  checkin: null,
  automation: null,
  globalSettingsNotice: '',
  extensionTests: {},
  login: null, pendingDelete: null, params: {}, plan: null, planStale: false, planError: false,
  // WorkBuddy 是自管多账号快照：accounts 逐账号、models 全局、loginUrl 属登录窗口。
    workbuddy: { accounts: [], models: [], loginUrl: '' }, workbuddyReady: false, workbuddyStale: false, workbuddyResourceStale: false, workbuddyError: false, workbuddyLoginUrl: null,
  // API Key 渠道快照按渠道 id 存放：{ [id]: 快照 + ready / stale / error }。
  apikeys: {},
  // 自管多账号渠道快照按渠道 id 存放：{ [id]: 快照 + ready / stale / error / loginUrl }。
  managed: {},
  // 模型目录来源（按模型 provider）：'remote' = 真拉到上游目录，'fallback' = 离线兜底，
  // 缺省 = 未知（还没刷过）。设置页据此显示来源标识并决定是否自动补拉一次。
  modelSource: {},
  // 局部非阻塞进行中标记：{ [scope]: true }；busy 为是否有在途写操作的兼容汇总。
  pending: {},
  loading: false, busy: false, notice: '正在读取渠道状态…' })

export function safeLoginUrl(value, expectedOrigin) {
  return parseLoginUrl(value, { expectedOrigin, message: '登录地址不可用' })
}
// 账号行的字段与缺省值由契约层定义（`lib/channel-contract.js` 的 `accountView`）：
// 宿主投影与客户端收编共用同一份白名单，改字段只改契约。
export function accountsFrom(value, provider) {
  return (Array.isArray(value?.accounts) ? value.accounts : [])
    .filter(a => a && a.provider === provider && typeof a.id === 'string')
    .map(a => accountView(a, provider))
}
/**
 * 模型在界面状态里的**唯一键**：`provider:modelId`。
 *
 * 家族卡（Raccoon）的模型来自两个 provider，而两边的模型 id 原则上互斥、
 * 但「同一 id 在免费侧 0× / 订阅侧 >0×」这种事并不受我们控制。用组合键可以
 * 保证：模型启停、参数覆盖、React key、编辑位置都精确落到**那一个** provider
 * 的那一个模型上，不会串到另一侧。
 */
export const modelKey = (provider, id) => `${text(provider, 64)}:${text(id, 256)}`
/**
 * 模型目录收编。`provider` 必传：同一份状态里可能同时存在两个 provider 的模型
 * （家族卡），每条都带上自己的 provider 与组合键。
 */
export function modelsFrom(value, provider) {
  const owner = text(value?.provider, 64) || text(provider, 64)
  // 模型行的能力字段、倍率徽标与 `key` 组合键都由契约层定义（`modelView`）：
  // wire 层缺席即未知，界面据此不给对应控件（不猜模型有什么能力）。
  return (Array.isArray(value?.models) ? value.models : [])
    .filter(m => m && typeof m.id === 'string')
    .map(m => modelView({ ...m, provider: owner }, owner))
}
/**
 * 模型参数覆盖收编。键是 {@link modelKey}（`provider:modelId`），与
 * `state.models[].key` 一一对应 —— 参数编辑、摘要、分派都靠它。
 */
export function paramsFrom(value, provider) {
  const source = value?.params
  if (!source || typeof source !== 'object') return {}
  const owner = text(value?.provider, 64) || text(provider, 64)
  return Object.fromEntries(Object.entries(source).filter(([id, entry]) => typeof id === 'string' && entry && typeof entry === 'object')
    .map(([id, entry]) => [modelKey(owner, id), {
      ...(number(entry.contextWindow) !== null ? { contextWindow: entry.contextWindow } : {}),
      ...(number(entry.maxTokens) !== null ? { maxTokens: entry.maxTokens } : {}),
      ...(typeof entry.reasoningEffort === 'string' && entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
      ...(typeof entry.supportsImage === 'boolean' ? { supportsImage: entry.supportsImage } : {}),
      ...(typeof entry.maxMode === 'boolean' ? { maxMode: entry.maxMode } : {}),
    }]))
}
export function replaceProviderParams(params, value, provider) {
  return {
    ...Object.fromEntries(Object.entries(params).filter(([key]) => !key.startsWith(`${provider}:`))),
    ...paramsFrom(value, provider),
  }
}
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
export function balancesFrom(value) {
  return (Array.isArray(value?.accounts) ? value.accounts : []).filter(a => a && typeof a.accountId === 'string').map(a => ({
    accountId: a.accountId, nickname: textPoints(a.nickname, 80) || '未命名账号', total: number(a.balance?.total),
    updatedAt: number(a.updatedAt), stale: Boolean(a.error),
    packages: (Array.isArray(a.balance?.packages) ? a.balance.packages : []).slice(0, 40).map(p => {
      const rawUnit = text(p.unit, 20)
      return {
        name: text(p.name, 80), remaining: number(p.remaining),
        unit: displayCreditUnit(rawUnit),
        expiresAt: number(p.expiresAt), active: p.active !== false,
        ...(p.unlimited === true ? { unlimited: true } : {}),
      }
    }),
  }))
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
// 渠道运行状态按注册表逐渠道收编（channel-pack 渠道才有；商汤由 plan 快照推导）。
export function statusFrom(value) {
  return Object.fromEntries(PACK_PROVIDERS.map(({ id }) => {
    const status = value?.statuses?.[id]
    return [id, status ? { closed: status.closed === true,
      accounts: number(status.accounts?.enabled ?? status.accounts),
      totalAccounts: number(status.accounts?.total ?? status.totalAccounts ?? status.accounts?.enabled ?? status.accounts),
      models: number(status.models?.total ?? status.models) } : null]
  }))
}
export const planNumber = number
export function planModelFields(value) {
  const source = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const params = normalizePlanParams(source.params)
  // 旧字段 `maxTokensOverride`（商汤）：**只在来源真的声明它时**才解释，缺席 ≠ 显式清除。
  //  - 声明了真实数字 → 它是该来源的权威值，覆盖 params；
  //  - 声明 null → 只表示「已清除」，但仅当 params 自己没有真实值时才清除。
  // 真实缺陷（0.9.63 / 0.9.64）：宿主给未声明该字段的行补了 `maxTokensOverride: null`，
  // 客户端按「键存在」就用它覆盖，把真实保存的 `params.maxTokens` 抹成空 —— 编辑器显示为空、
  // 「恢复默认」算出无差异而不保存。显式清空仍按旧字段走（商汤的 params 与旧字段恒同步）。
  const legacyDeclared = Object.hasOwn(source, 'maxTokensOverride')
  const legacyMaxTokens = number(source.maxTokensOverride)
  if (legacyDeclared && (legacyMaxTokens !== null || params.maxTokens == null)) params.maxTokens = legacyMaxTokens
  return {
    vision: source.vision === true, contextWindow: number(source.contextWindow),
    maxOutputLength: number(source.maxOutputLength),
    ...(legacyDeclared ? { maxTokensOverride: legacyMaxTokens } : {}),
    thinkingLevels: Array.isArray(source.thinkingLevels) ? PLAN_EFFORTS.filter(level => source.thinkingLevels.includes(level)) : [],
    ...(Array.isArray(source.contextOptions) ? { contextOptions: source.contextOptions.filter(modelTokenValue).slice(0, 16) } : {}),
    ...(source.contextUnavailable === true ? { contextUnavailable: true } : {}),
    thinkingToggle: source.thinkingToggle === true,
    thinkingAutomatic: source.thinkingAutomatic === true,
    params,
    defaultEffort: text(source.defaultEffort, 40), defaultVision: typeof source.defaultVision === 'boolean' ? source.defaultVision : null,
    defaultContextWindow: number(source.defaultContextWindow), defaultMaxOutputLength: number(source.defaultMaxOutputLength),
  }
}

export function planSnapshotFrom(value) {
  const source = value ?? {}
  const rows = Array.isArray(source.models) ? source.models : []
  return {
    hasApiKey: source.hasApiKey === true, registerProvider: source.registerProvider === true,
    providerRegistered: source.providerRegistered === true, catalogAvailable: source.catalogAvailable === true,
    catalogError: source.catalogError === true, pollSeconds: number(source.pollSeconds), updatedAt: number(source.updatedAt),
    quota: source.quota ?? null,
    models: rows.filter(model => typeof model?.id === 'string' && model.id.length <= 256 && model.id).slice(0, 512)
      .map(model => ({ id: model.id, name: text(model.name), enabled: model.enabled !== false, ...planModelFields(model) })),
  }
}

export function mergePlanSnapshot(value) {
  const plan = planSnapshotFrom(value)
  return { plan, stale: value?.snapshot?.stale === true || plan.catalogError }
}

// API Key 渠道快照：模型字段与商汤同形（planModelFields），另带目录来源与可选的用量。
// 用量只收 { error } 或 { available?, used, limit, unlimited, unit }；单位只认 USD / CNY。
// `available` 是上游直读的可用余额（真实 0 也是读数）；`used` / `limit` 缺读数时是 null，
// 界面不得把「只有可用余额」显示成「已用 0」。
export function apikeyBalanceFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (value.error === true) return { error: true }
  if (value.unit !== 'USD' && value.unit !== 'CNY') return null
  const available = number(value.available)
  return { ...(available !== null ? { available } : {}), used: number(value.used), limit: number(value.limit), unlimited: value.unlimited === true,
    unit: value.unit, updatedAt: number(value.updatedAt) }
}
// 媒体诊断收编：只认安全字段（模态、模型 id/name/modality、目录来源/错误、下载主机缺失布尔）。
// 与宿主 publicMediaDiagnostic 同形；Key/token/签名 URL/主机清单/上游原文一律不进状态。
export function apikeyMediaFrom(value) {
  const m = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return {
    audio: m.audio === true,
    video: m.video === true,
    models: (Array.isArray(m.models) ? m.models : []).filter(row => typeof row?.id === 'string' && row.id && row.id.length <= 256).slice(0, 64)
      .map(row => ({
        id: row.id, name: text(row.name, 160) || row.id,
        ...(row.modality === 'audio' || row.modality === 'video' ? { modality: row.modality } : {}),
      })),
    catalogSource: ['remote', 'cached', 'fallback'].includes(m.catalogSource) ? m.catalogSource : 'fallback',
    catalogError: m.catalogError === true,
    ...(m.downloadHostsMissing === true ? { downloadHostsMissing: true } : {}),
  }
}
export function apikeySnapshotFrom(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const rows = Array.isArray(source.models) ? source.models : []
  return {
    hasApiKey: source.hasApiKey === true, registerProvider: source.registerProvider === true,
    providerRegistered: source.providerRegistered === true,
    catalogSource: ['remote', 'cached', 'fallback'].includes(source.catalogSource) ? source.catalogSource : 'fallback',
    catalogError: source.catalogError === true, updatedAt: number(source.updatedAt),
    models: rows.filter(model => typeof model?.id === 'string' && model.id.length <= 256 && model.id).slice(0, 512)
      .map(model => ({
        id: model.id, name: text(model.name), enabled: model.enabled !== false,
        ...(model.free === true ? { free: true } : {}),
        ...(model.paidOnly === true ? { paidOnly: true } : {}),
        ...(viewRate(model.rate) ? { rate: viewRate(model.rate) } : {}),
        ...planModelFields(model),
      })),
    balance: apikeyBalanceFrom(source.balance),
    quota: projectApiKeyQuota(source.quota),
    rateLimit: projectApiKeyRateLimit(source.rateLimit),
    // 媒体诊断（可选）：宿主声明了 media 才收编；缺席不写键（旧宿主/共用模式兼容，不报错）。
    ...(source.media && typeof source.media === 'object' && !Array.isArray(source.media) ? { media: apikeyMediaFrom(source.media) } : {}),
    toolsSupported: source.toolsSupported === true,
    toolsEnabled: source.toolsEnabled === true,
    toolsRegistered: source.toolsRegistered === true,
    // 控制台会话能力按渠道声明：宿主只对配了 consoleCredentialRef 的渠道透出
    // hasConsoleSession，这里保留「字段是否存在」语义，避免给 Agnes 也渲染控制台行。
    ...(typeof source.hasConsoleSession === 'boolean' ? { hasConsoleSession: source.hasConsoleSession } : {}),
    consoleLoginUrl: typeof source.consoleLoginUrl === 'string' ? source.consoleLoginUrl : '',
    // 控制台页面地址（规格里的 `consoleQuota.consoleUrl`）：宿主已校验 https，客户端原样透出，
    // 「打开控制台」与额度行的跳转都读它。漏收编会让这两处恒为 undefined（死入口）。
    consoleQuotaUrl: typeof source.consoleQuotaUrl === 'string' && /^https:\/\//i.test(source.consoleQuotaUrl)
      ? source.consoleQuotaUrl : '',
  }
}
// 重进设置页时恢复的渠道快照：按注册表里的渠道 id 逐个重建，未知 id 丢弃。
export function apikeySnapshotsFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([id, entry]) => allowed(id) && providerById(id)?.rpcMethods === APIKEY_METHODS
    && entry && typeof entry === 'object' && !Array.isArray(entry))
    .map(([id, entry]) => [id, apikeySnapshotFrom({ ...entry, consoleLoginUrl: '' })]))
}

// WorkBuddy 用量快照：白名单字段收编（窗口、套餐、登录地址），凭据与上游
// 响应体不进快照。字段形状与 lib/workbuddy.js 的 publicWindow/publicModel 对齐：
// resetsAt 是 ISO 字符串；模型是 {id, name, 能力字段}。
export const WORKBUDDY_ERROR_CODES = new Set(['not_configured', 'credential_error', 'auth_expired', 'auth_error', 'upstream_error', 'checkin_error'])
export function workbuddyWindowFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const window = {
    name: text(value.name, 80), used: number(value.used), amount: number(value.amount),
    limit: number(value.limit), balance: number(value.balance), display: text(value.display, 120),
    unit: text(value.unit, 40), resetsAt: text(value.resetsAt, 40), span: number(value.span),
    expiresAt: text(value.expiresAt, 48), aside: value.aside === true,
    // 缺席表示沿用渠道规则；显式空白名单表示不匹配任何模型。
    ...managedWindowScope(value),
    runsOutAt: text(value.runsOutAt, 40), runsOut: number(value.runsOut),
    estimate: value.estimate === true,
  }
  return window.name ? window : null
}
export function workbuddyModelsFrom(value) {
  return (Array.isArray(value) ? value : []).filter(m => m && typeof m === 'object' && typeof m.id === 'string' && m.id)
    .map(m => ({ id: text(m.id, 256), name: text(m.name, 160) || text(m.id, 256),
      context: number(m.context), output: number(m.output),
      ...(Number.isSafeInteger(m.maxInputLength) && m.maxInputLength > 0 ? { maxInputLength: m.maxInputLength } : {}),
      attachment: typeof m.attachment === 'boolean' ? m.attachment : null, reasoning: m.reasoning === true,
      efforts: Array.isArray(m.efforts) ? m.efforts.filter(e => typeof e === 'string').slice(0, 8) : [],
      free: m.free === true, enabled: m.enabled !== false, rate: viewRate(m.rate),
      ...(m.busyLevel !== 'unknown' && WORKBUDDY_BUSY_LEVELS.includes(m.busyLevel) ? { busyLevel: m.busyLevel } : {}),
      ...planModelFields({ ...m, thinkingLevels: m.efforts }) }))
}
// 单账号快照收编：id 缺失或非对象直接丢弃（脏行不进界面）；窗口逐条白名单归一。
export function workbuddyAccountFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const id = text(value.id, 64)
  if (!id) return null
  const rawError = text(value.error, 40)
  return {
    id, name: textPoints(value.name, 80) || id, uid: text(value.uid, 120),
    // 账号开关（缺省启用）：与宿主投影、索引三处同一判据。
    enabled: value.enabled !== false,
    signedIn: value.signedIn === true, plan: text(value.plan, 160),
    signIn: text(value.signIn, 20) === 'renewed' ? 'renewed' : 'kept',
    freeTierExhausted: value.freeTierExhausted === true,
    ...(Number.isSafeInteger(value.cooldownUntil) && value.cooldownUntil > Date.now() ? {
      cooldownUntil: value.cooldownUntil,
      cooldownKind: text(value.cooldownKind, 40),
      cooldownReason: text(value.cooldownReason, 120),
    } : {}),
    reloginRequired: value.reloginRequired === true,
    restricted: value.restricted === true,
    windows: Array.isArray(value.windows) ? value.windows.slice(0, 16).map(workbuddyWindowFrom).filter(Boolean) : [],
    updatedAt: number(value.updatedAt),
    error: WORKBUDDY_ERROR_CODES.has(rawError) ? rawError : '',
    ...(value.stale === true ? { stale: true } : {}),
  }
}
// 多账号快照：{accounts:[...], models:[全局目录], loginUrl}。软失败（上游/鉴权临时
// 错误）且该账号已有读数时按 id 保留上次窗口，身份字段用本次的，整体标 stale。
export function workbuddySnapshotFrom(value, previous) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const accounts = (Array.isArray(source.accounts) ? source.accounts : []).slice(0, 8)
    .map(workbuddyAccountFrom).filter(Boolean)
  // 模型目录是全局的：本次没带（如只补读快照）就沿用上次。
  const models = Array.isArray(source.models) ? workbuddyModelsFrom(source.models) : (previous?.models ?? [])
  let stale = false
  const merged = accounts.map(account => {
    const softFailed = account.error === 'upstream_error' || account.error === 'auth_error'
    const old = (previous?.accounts ?? []).find(row => row.id === account.id)
    if (softFailed && old?.signedIn && account.signedIn && old.windows.length) {
      stale = true
      const retained = old.windows.filter(window => !window.estimate || !window.resetsAt || Date.parse(window.resetsAt) > Date.now())
      return { ...account, stale: true, plan: account.plan || old.plan, windows: retained.length ? retained : account.windows,
        updatedAt: retained.length ? old.updatedAt : account.updatedAt }
    }
    return account
  })
  const modelSource = ['remote', 'cached', 'fallback'].includes(source.modelSource) ? source.modelSource : previous?.modelSource
  const enabled = typeof source.enabled === 'boolean' ? source.enabled : previous?.enabled === true
  return { workbuddy: { accounts: merged, models, modelSource, enabled, loginUrl: text(source.loginUrl, 4096) }, stale }
}

// 自管多账号渠道快照收编（与 WorkBuddy 同构，额外支持 balance / source / authMethods / enabled / registered）。
export const MANAGED_ERROR_CODES = new Set(['not_configured', 'credential_error', 'auth_expired', 'auth_error', 'upstream_error', 'checkin_error', 'task_error', 'import_error', 'unsupported', 'no_web_session'])
// 浏览器缓存、宿主快照、直播与写回走同一检查：旧探测口径的结论不能在另一条路径复活。
function managedRouteFrom(value, provider) {
  const diagnostic = providerCaps(provider)?.routeDiagnostics
  const route = (diagnostic?.project ?? projectRouteObservation)(value)
  return route && diagnostic?.current ? diagnostic.current(route) : route
}

export function managedAccountFrom(value, provider) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const id = text(value.id, 64)
  if (!id) return null
  const rawError = text(value.error, 40)
  const route = managedRouteFrom(value.routeObservation, provider)
  return {
    id, name: textPoints(value.name, 80) || id, uid: text(value.uid, 120),
    enabled: value.enabled !== false,
    ...(channelSpec(provider)?.capabilities.dataPolicyConsent ? { dataPolicyAgreed: value.dataPolicyAgreed === true } : {}),
    ...providerCaps(provider)?.managedServiceFields?.(provider, value.serviceInfo),
    source: ['browser', 'sms', 'local', 'credential'].includes(value.source) ? value.source : 'browser',
    signedIn: value.signedIn === true, plan: text(value.plan, 120),
    balance: number(value.balance), unit: text(value.unit, 24),
    windows: Array.isArray(value.windows) ? value.windows.slice(0, 16).map(workbuddyWindowFrom).filter(Boolean) : [],
    updatedAt: number(value.updatedAt),
    error: MANAGED_ERROR_CODES.has(rawError) ? rawError : '',
    ...(value.stale === true ? { stale: true } : {}),
    ...(route ? { routeObservation: route } : {}),
  }
}
export function managedSnapshotFrom(value, previous, provider = value?.provider) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const accounts = (Array.isArray(source.accounts) ? source.accounts : []).slice(0, 8)
    .map(raw => managedAccountFrom(raw, provider)).filter(Boolean)
  const models = Array.isArray(source.models) ? workbuddyModelsFrom(source.models) : (previous?.models ?? [])
  let stale = false
  const merged = accounts.map(account => {
    const softFailed = account.error === 'upstream_error' || account.error === 'auth_error'
    const old = (previous?.accounts ?? []).find(row => row.id === account.id)
    const previousRoute = managedRouteFrom(old?.routeObservation, provider)
    if (account.signedIn && previousRoute && previousRoute.checkedAt >= (account.routeObservation?.checkedAt ?? 0)) {
      account = { ...account, routeObservation: previousRoute }
    }
    if (softFailed && old?.signedIn && account.signedIn && (old.windows.length || old.balance !== null)) {
      stale = true
      return {
        ...account, stale: true,
        plan: account.plan || old.plan,
        windows: old.windows.length ? old.windows : account.windows,
        balance: old.balance !== null ? old.balance : account.balance,
        unit: old.unit || account.unit,
        updatedAt: old.updatedAt,
      }
    }
    return account
  })
  const modelSource = ['remote', 'cached', 'fallback'].includes(source.modelSource) ? source.modelSource : previous?.modelSource
  return {
    managed: {
      enabled: typeof source.enabled === 'boolean' ? source.enabled : previous?.enabled === true,
      registered: typeof source.registered === 'boolean' ? source.registered : (previous?.registered === true),
      authMethods: Array.isArray(source.authMethods) ? source.authMethods.filter(m => ['browser', 'sms', 'local', 'credential'].includes(m)) : (previous?.authMethods ?? ['browser']),
      credentialHint: text(source.credentialHint, 160) || (previous?.credentialHint ?? ''),
      accounts: merged,
      models,
      modelSource,
      ...(channelSpec(provider)?.capabilities.dataPolicyConsent ? {
        policyBlocked: Array.isArray(source.policyBlocked) ? source.policyBlocked.slice(0, 16) : previous?.policyBlocked ?? [],
      } : {}),
      loginUrl: text(source.loginUrl, 4096),
    },
    stale,
  }
}
export function managedSnapshotsFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value)
    .filter(([id, entry]) => allowed(id) && providerById(id)?.rpcMethods === MANAGED_METHODS && entry && typeof entry === 'object' && !Array.isArray(entry))
    .map(([id, entry]) => [id, managedSnapshotFrom({ ...entry, loginUrl: '' }, undefined, id).managed]))
}

// 自动化配置与任务状态收编
export function automationFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const cfg = value.config && typeof value.config === 'object' ? value.config : {}
  const providers = {}
  if (cfg.providers && typeof cfg.providers === 'object' && !Array.isArray(cfg.providers)) {
    for (const [id, entry] of Object.entries(cfg.providers)) {
      if (!entry || typeof entry !== 'object') continue
      const clean = {}
      if (typeof entry.autoCheckin === 'boolean') clean.autoCheckin = entry.autoCheckin
      if (typeof entry.autoClaimRewards === 'boolean') clean.autoClaimRewards = entry.autoClaimRewards
      if (typeof entry.autoCompleteTasks === 'boolean') clean.autoCompleteTasks = entry.autoCompleteTasks
      if (typeof entry.cotLoopGuard === 'boolean') clean.cotLoopGuard = entry.cotLoopGuard
      if (typeof entry.avoidRestrictedRoutes === 'boolean') clean.avoidRestrictedRoutes = entry.avoidRestrictedRoutes
      // 付费媒体分渠道许可：缺省未授权（不是跟随全局），只有显式布尔才收编。
      if (typeof entry.audioTools === 'boolean') clean.audioTools = entry.audioTools
      if (typeof entry.videoGeneration === 'boolean') clean.videoGeneration = entry.videoGeneration
      if (typeof entry.webSearch === 'boolean') clean.webSearch = entry.webSearch
      if (typeof entry.webFetch === 'boolean') clean.webFetch = entry.webFetch
      if (typeof entry.decision === 'boolean') clean.decision = entry.decision
      if (typeof entry.decisionModel === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(entry.decisionModel)) clean.decisionModel = entry.decisionModel
      // 分渠道默认输出上限：只在上游缺输出规格时生效。
      if (Number.isSafeInteger(entry.defaultMaxOutput) && entry.defaultMaxOutput > 0) clean.defaultMaxOutput = entry.defaultMaxOutput
      if (Object.keys(clean).length) providers[id] = clean
    }
  }
  const tasks = {}
  if (value.tasks && typeof value.tasks === 'object' && !Array.isArray(value.tasks)) {
    for (const [id, entry] of Object.entries(value.tasks)) {
      if (!entry || typeof entry !== 'object') continue
      tasks[id] = {
        date: text(entry.date, 16),
        ...(entry.doneScope === 'account' || entry.doneScope === 'cycle' ? { doneScope: entry.doneScope } : {}),
        capabilities: {
          claimRewards: entry.capabilities?.claimRewards === true,
          completeTasks: entry.capabilities?.completeTasks === true,
        },
        claimRewards: Array.isArray(entry.claimRewards) ? entry.claimRewards : [],
        completeTasks: Array.isArray(entry.completeTasks) ? entry.completeTasks : [],
      }
    }
  }
  return {
    config: {
      ...(cfg.readError === true ? { readError: true } : {}),
      autoCheckin: cfg.autoCheckin !== false,
      autoClaimRewards: cfg.autoClaimRewards !== false,
      autoCompleteTasks: cfg.autoCompleteTasks === true,
      cotLoopGuard: cfg.cotLoopGuard !== false,
      avoidRestrictedRoutes: cfg.avoidRestrictedRoutes !== false,
      cotLoopGuardOptions: normalizeCotLoopGuardOptions(cfg.cotLoopGuardOptions),
      preferExpiringQuota: cfg.preferExpiringQuota === true,
      lowBalanceRotation: cfg.readError !== true && cfg.lowBalanceRotation !== false,
      raccoonUnifiedModels: cfg.raccoonUnifiedModels === true,
      quotaIngest: cfg.quotaIngest === true,
      imageGeneration: cfg.imageGeneration === true,
      // 付费媒体全局硬闸：默认关；读取失败 / 字段错型一律按关（fail-closed，
      // 与 lowBalanceRotation 同口径，宿主投影之外的第二道防线）。
      audioTools: cfg.readError !== true && cfg.audioTools === true,
      videoGeneration: cfg.readError !== true && cfg.videoGeneration === true,
      webSearch: cfg.readError !== true && cfg.webSearch === true,
      webFetch: cfg.readError !== true && cfg.webFetch === true,
      decision: cfg.readError !== true && cfg.decision === true,
      routingMode: ['manual', 'free', 'expiring', 'sticky'].includes(cfg.routingMode) ? cfg.routingMode
        : cfg.preferExpiringQuota === true ? 'expiring' : 'manual',
      providers,
    },
    tasks,
    quotaProviders: (Array.isArray(value.quotaProviders) ? value.quotaProviders : []).filter(id => typeof id === 'string' && providerById(id)),
    unifiedModelProviders: (Array.isArray(value.unifiedModelProviders) ? value.unifiedModelProviders : []).filter(id => typeof id === 'string' && providerById(id)),
    // 有效媒体 provider 名单（宿主 = 已注册 ∩ 规格能力位，按模态）。只做存在性收编：
    // 不认识的 id 丢弃；来源缺席（旧宿主 / 旧快照）按空 —— 媒体是付费面，宁可隐藏开关。
    mediaProviders: mediaProvidersFrom(value.mediaProviders),
    webProviders: webProvidersWire(value.webProviders, provider => !!providerById(provider)),
    decisionProviders: decisionProvidersWire(value.decisionProviders, provider => !!providerById(provider)),
    webProviderOptions: webProviderOptionsWire(value.webProviderOptions),
    webSelection: webSelectionWire(value.webSelection),
  }
}

/** 名单 → 客户端状态：三个模态各收编一次，输出固定含三个数组（不写 undefined 键）。 */
function mediaProvidersFrom(source) {
  const of = modality => (Array.isArray(source?.[modality]) ? source[modality] : [])
    .filter(id => typeof id === 'string' && providerById(id))
  return { image: of('image'), audio: of('audio'), video: of('video') }
}

/**
 * 某渠道某模态的媒体 provider 是否在宿主的**有效名单**里（即已注册 / 已挂载）。
 *
 * 静态 `caps.media` 只说明「本插件已实现该模态」，不等于后端此刻真的挂载了它（共用模式、
 * 懒加载未完成、账号移除后注销都会让 provider 不在名单里）。账号绑定媒体渠道据此决定媒体
 * 许可行是否出现；名单缺席一律按「未挂载」（fail-closed）。
 */
export function mediaProviderMounted(state, id, modality) {
  const listed = state?.automation?.mediaProviders?.[modality]
  return Array.isArray(listed) && listed.includes(id)
}
export function automationEffective(state, providerId, field) {
  const cfg = state.automation?.config
  if (!cfg) return undefined
  const override = cfg.providers?.[providerId]?.[field]
  if (typeof override === 'boolean') return override
  return cfg[field] === true
}
export const checkinEnabled = (state, id) => state.checkin?.providers?.[id]?.enabled
  ?? (state.checkin?.providers?.[id] ? state.checkin.enabled : undefined)
export const taskScope = (provider, mode) => `tasks:${provider}:${mode}`

const AUTOMATION_OUTCOME_LABELS = {
  done: '已完成', 'already-claimed': '已签到', inactive: '活动未开启', ineligible: '暂不符合条件',
  empty: '暂无可领', failed: '失败', pending: '待确认', settling: '待结算', 'not-claimed': '可领未领', unsupported: '暂无记录',
}

export function taskMessage(value, mode, querying = false, { provider = value?.provider, accountId } = {}) {
  const records = Array.isArray(value?.results) ? value.results : []
  if (!records.length) return '没有可操作的账号。'
  const rewardMessage = mode === 'claimRewards' && providerCaps(provider)?.rewardMessage
  if (rewardMessage) return rewardMessage(records, { querying, accountId })
  const counts = new Map()
  for (const record of records) {
    const kind = record.outcome?.kind
    const failed = querying && mode === 'checkin' && record.queryFailed === true
    const done = kind === 'claimed' || kind === 'already-claimed'
    const evidence = mode === 'checkin' && ['pending', 'claimed'].includes(kind)
      ? checkinEvidenceLabel(record.outcome?.pendingReason, kind) : null
    const label = failed && !done ? '状态读取失败'
      : evidence ?? (kind === 'claimed' || kind === 'completed' ? record.repeated ? '已完成' : '成功'
        : Object.hasOwn(AUTOMATION_OUTCOME_LABELS, kind) ? AUTOMATION_OUTCOME_LABELS[kind] : '待确认')
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const topic = mode === 'checkin' ? '签到' : mode === 'completeTasks' ? '任务' : '奖励'
  const local = querying && records.every(record => record.verified !== true && record.queryFailed !== true) ? '（本地记录）' : ''
  return `${topic}${querying ? '状态' : mode === 'completeTasks' ? '执行' : '领取'}${local}：${Array.from(counts, ([label, count]) => `${count} 个${label}`).join('，')}。`
}
const TASK_LABELS = {
  claimed: '奖励已领', completed: '任务已完成', done: '已完成',
  empty: '暂无可领', failed: '任务失败', pending: '待确认', unsupported: '暂不支持',
}
export function taskEntry(state, providerId, mode, accountId) {
  const row = state.automation?.tasks?.[providerId]?.[mode]?.find(item => item.accountId === accountId)
  if (!row) return null
  const label = Object.hasOwn(TASK_LABELS, row.kind) ? TASK_LABELS[row.kind] : null
  if (!label) return null
  const ok = row.kind === 'claimed' || row.kind === 'completed' || row.kind === 'done'
  // 「额度增长即确认」时把本次到账量写进标签，文案主体不变。
  const points = Number.isFinite(row.points) && row.points > 0 ? row.points : null
  const text = points === null ? label : `${label} +${points}`
  // 宿主只在「有退避票据（明确未提交）」时才会真正再提交：主记录一律不删（见 auto-tasks.js
  // 的 runOnce），所以除票据外的一切已入账状态——含 empty / unsupported——手动点下去都不会
  // 打上游。按钮必须如实锁住，否则用户点得动却什么都不会发生。
  const once = state.automation?.tasks?.[providerId]?.doneScope === 'account'
  return {
    // 一次性事项（账号级账本）完成后**不再挂标签**：那是一次性的成就记录，
    // 不是持续状态。旧实现把它永久留在每一行上（「已完成 +3000」），把账号行
    // 占满且 +3000 是累计额度、不是本次到账，越看越像还没领（2026-12-13 用户报障）。
    // 失败 / 待确认等未完成状态照旧显示，用户才知道要处理。
    tag: once && ok ? null : [text, ok ? 'success' : row.kind === 'empty' ? undefined : 'warn'],
    row, kind: row.kind, done: ok, once,
    locked: ok || row.retryable !== true,
  }
}

/**
 * 签到动作的三态：**已完成**（按钮不再出现，状态已在标签里）/ **今天不能重试**（留着并写明原因）/
 * 可点。已完成仍给按钮只会留下一个永远点不动的灰按钮；不能重试却不写原因就是死路。
 */
export function checkinActionState(entry) {
  if (!entry) return { hidden: false, disabled: false, reason: undefined, label: '签到' }
  if (entry.kind === 'claimed' || entry.kind === 'already-claimed') return { hidden: true }
  // 今天已有确定失败、或可核实的 pending 且宿主允许重试：按钮直接叫「重试签到」，不必让用户猜灰不灰。
  // 被上游拒绝、或宿主今天不收重试时保持「签到」并写明原因——按钮名不能许诺做不到的事。
  const failed = ['failed', 'inactive', 'ineligible'].includes(entry.kind)
  if (entry.rejected) return { hidden: false, disabled: true, rejected: true, label: '签到', reason: '上游拒绝领取：重试无益，等下一个周期。' }
  if (!entry.locked) return { hidden: false, disabled: false, reason: undefined, label: failed || entry.kind === 'pending' ? '重试签到' : '签到' }
  return { hidden: false, disabled: true, label: '签到', reason: entry.kind === 'pending'
    ? '今日提交结果未确认：用「查询状态」核实，不会重复提交。'
    : '今天已有记录且不能重试，等下一个周期。' }
}

/** 奖励 / 任务动作的三态，语义同 `checkinActionState`；原因按账本作用域给。 */
export function taskActionState(entry) {
  if (!entry) return { hidden: false, disabled: false, reason: undefined }
  if (entry.done) return { hidden: true }
  if (!entry.locked) return { hidden: false, disabled: false, reason: undefined }
  if (entry.kind === 'pending') return { hidden: false, disabled: true, reason: '已提交，结果未确认：用「查询状态」核实，不会重复提交。' }
  return { hidden: false, disabled: true, reason: entry.once
    ? '一次性事项已处理过，不会重复提交。'
    : '今天已有记录，等下一个周期再试。' }
}
/**
 * 读渠道视图的能力声明（`providers/*.js` 里每个渠道自己声明的 `caps`）。
 *
 * 共享层一律通过它读渠道差异，**不写 `id === '某个渠道'`**：加渠道时只改声明，
 * 不改渲染代码。`registeredById` 覆盖全部已注册渠道（含不作为卡片渲染的家族成员）。
 */
export function providerCaps(id) {
  return registeredById(id)?.caps ?? null
}

/**
 * 渠道规格里的媒体能力声明（`capabilities.media`，纯数据）透传给 `provider.caps.media`。
 *
 * 只收对象形态；规格未声明时返回 null（调用方不写该键）。共享层一律按
 * `caps.media?.audio === true` 读取，不认识渠道名。静态声明只说明本插件已实现
 * 该模态；pack 渠道还要等 P2 的有效 provider 名单贯通后才显示媒体开关。
 */
export function mediaCapsOf(id) {
  const media = channelSpec(id)?.capabilities?.media
  return media && typeof media === 'object' && !Array.isArray(media) ? media : null
}

export function claimMessage(value, provider) {
  const results = Array.isArray(value?.results) ? value.results : []
  if (!results.length) return '没有可领取的账号。'
  const count = kind => results.filter(r => r.outcome?.kind === kind).length
  let result = `领取结果：${count('claimed')} 个成功，${count('already-claimed')} 个已领，${count('inactive')} 个暂不可领，${count('ineligible')} 个不符合条件，${count('failed')} 个失败。`
  for (const reason of ['no-response', 'response-unconfirmed', undefined]) {
    const pending = results.filter(r => r.outcome?.kind === 'pending' && checkinPendingReason(r.outcome?.pendingReason) === reason).length
    if (pending) result += `${pending} 个${checkinEvidenceLabel(reason, 'pending')}。`
  }
  const creditUnconfirmed = results.filter(r => r.outcome?.kind === 'claimed' && r.outcome?.pendingReason === 'response-unconfirmed').length
  if (creditUnconfirmed) result += `其中 ${creditUnconfirmed} 个积分未确认。`
  // 需要用户去官方客户端开通时给的具体入口：渠道自行声明，缺省是通用说法。
  if (results.some(r => r.outcome?.actionRequired)) {
    result += providerCaps(provider)?.claimActionHint ?? '每日额度开通入口：官方客户端。'
  }
  return result
}
export function checkinEvidenceLabel(reason, kind) {
  if (reason === 'no-response') return '签到未收到结果'
  if (reason === 'response-unconfirmed') return kind === 'claimed' ? '已签到 · 积分未确认' : '已收到回包 · 积分未确认'
  return kind === 'pending' ? '签到结果未核实' : null
}

const CHECKIN_LABELS = {
  claimed: '已签到', 'already-claimed': '已签到', inactive: '签到活动未开启',
  ineligible: '签到条件未满足', failed: '签到失败', pending: '签到待确认',
}
export function checkinEntry(state, provider, accountId) {
  const current = state.checkin?.providers?.[provider]
  if (!current) return null
  const date = new Date(Date.now() + (8 - current.resetHour) * 3_600_000).toISOString().slice(0, 10)
  if (current.date !== date) return null
  const account = current.accounts?.find(account => account.accountId === accountId)
  const kind = account?.kind
  // 渠道可以覆盖通用签到文案（如 CodeArts 的签到入口在活动页，「未参会」与
  // 「查不到记录」是两件事）。覆盖优先，缺省回落到通用表。
  const overrides = providerCaps(provider)?.checkinLabels ?? {}
  const label = checkinEvidenceLabel(account?.pendingReason, kind)
    ?? (Object.hasOwn(overrides, kind) ? overrides[kind] : null)
    ?? (Object.hasOwn(CHECKIN_LABELS, kind) ? CHECKIN_LABELS[kind] : null)
  const actionRequired = account?.actionRequired === true
  const rejected = account?.rejected === true
  const finalLabel = rejected ? '无权限领取' : actionRequired ? '需到官网领取' : label
  if (!finalLabel) return null
  // 只有前后余额净增量才能用「+N」；上游奖励额只说明活动给了多少，不能冒充余额增量。
  const pendingReason = checkinPendingReason(account?.pendingReason)
  const credit = !pendingReason && Number.isFinite(account.credit) && account.credit > 0 ? account.credit : null
  const text = credit === null ? finalLabel
    : account.creditEvidence === 'balance' ? `${finalLabel} +${credit}` : `${finalLabel} · 奖励${credit}`
  return {
    tag: [text, kind === 'claimed' || kind === 'already-claimed' ? 'success' : 'warn'],
    locked: account.retryable !== true,
    // 动作侧要区分「已完成」（按钮不该再出现）与「今天不能重试」（按钮留着但说明原因），
    // 只看 `locked` 分不开这两种，所以把原始结论一并给出。
    kind,
    retryable: account.retryable === true,
    actionRequired,
    rejected,
  }
}
export function modelDisplayName(model) {
  return readableModelName(text(model?.id, 256), text(model?.name, 160)) || '未命名模型'
}
export function filterModels(models, query) {
  const needle = String(query || '').trim().toLowerCase()
  return models.filter(m => !needle || `${m.id} ${m.name} ${modelDisplayName(m)}`.toLowerCase().includes(needle))
}

// ===== 渠道级缓存（sessionStorage）=====
//
// 解决的就是用户报的这句：「每次点进去都『没有信息，正在拉取』」。
// 切回**已经读过的**渠道时先用上次的数据把界面填上，后台照常静默刷新；
// 重进设置页（宿主重挂载）也恢复上次结果。
//
// 缓存里只放**公开投影后**的渠道自有字段（accountsFrom / modelsFrom /
// balancesFrom / paramsFrom 的产物）——凭据与上游原始错误从来不在这些形状里，
// 所以读回来的条目也不需要额外脱敏，只需按白名单重新收编一次（防手改/脏数据）。
export const CACHE_STORAGE_KEY = 'eac-unified-router-cache-v1'
// 目录来源只有主机回报的两个结论；其它值一律不收。
const CACHE_MODEL_SOURCES = new Set(['remote', 'cached', 'fallback'])
/**
 * 把持久化条目收编成可信的渠道自有数据。`provider` 是条目所属渠道（卡片 id）。
 *
 * 非对象 → null（调用方直接丢弃）。逐字段白名单：
 * - accounts：`accountsFrom` 已按 `a.provider === provider` 过滤并收编；
 * - models：缓存里的模型是**已归一形状**（带 provider/key），不能整体喂
 *   `modelsFrom`——那样会把家族卡两侧都归到宿主 provider。这里先过滤脏行，
 *   按 `m.provider` 分组，只保留本渠道的模型面，每侧各自 `modelsFrom`；
 * - balances：缓存形状 {accountId, nickname, total, packages}，适配回 wire 形状后
 *   复用 `balancesFrom`；
 * - params：只保留键命中收编后模型的条目，值按 paramsFrom 的字段口径挑；
 * - modelSource / selected / at：白名单取值，非法值退回缺省。
 */
export function sanitizeCacheEntry(entry, provider) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const accounts = accountsFrom({ accounts: Array.isArray(entry.accounts) ? entry.accounts : [] }, provider)
  // 模型按 provider 分组：家族卡（raccoon）两侧各一份目录，键是 `provider:modelId`。
  const sides = modelProvidersOf(provider)
  const grouped = new Map(sides.map(side => [side, []]))
  for (const row of Array.isArray(entry.models) ? entry.models : []) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    if (typeof row.id !== 'string' || !row.id || typeof row.provider !== 'string') continue
    // 组合键必须与 id/provider 自洽，否则这一行不知道自己属于哪一侧。
    if (row.key !== modelKey(row.provider, row.id)) continue
    grouped.get(row.provider)?.push(row)
  }
  const models = sides.flatMap(side => modelsFrom({ models: grouped.get(side) }, side))
  const balances = balancesFrom({ accounts: (Array.isArray(entry.balances) ? entry.balances : [])
    .filter(b => b && typeof b === 'object' && !Array.isArray(b) && typeof b.accountId === 'string')
    .map(b => ({ accountId: b.accountId, nickname: b.nickname, updatedAt: b.updatedAt, error: b.stale === true,
      balance: { total: b.total, packages: b.packages } })) })
  const knownKeys = new Set(models.map(model => model.key))
  const rawParams = entry.params && typeof entry.params === 'object' && !Array.isArray(entry.params) ? entry.params : {}
  const params = Object.fromEntries(Object.entries(rawParams)
    .filter(([key, value]) => knownKeys.has(key) && value && typeof value === 'object' && !Array.isArray(value))
    .map(([key, value]) => [key, {
      ...(number(value.contextWindow) !== null ? { contextWindow: value.contextWindow } : {}),
      ...(number(value.maxTokens) !== null ? { maxTokens: value.maxTokens } : {}),
      ...(typeof value.reasoningEffort === 'string' && value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}),
      ...(typeof value.supportsImage === 'boolean' ? { supportsImage: value.supportsImage } : {}),
      ...(typeof value.maxMode === 'boolean' ? { maxMode: value.maxMode } : {}),
    }]))
  const rawSource = entry.modelSource && typeof entry.modelSource === 'object' ? entry.modelSource : {}
  const modelSource = Object.fromEntries(sides
    .filter(side => CACHE_MODEL_SOURCES.has(rawSource[side]))
    .map(side => [side, rawSource[side]]))
  const selected = typeof entry.selected === 'string' && accounts.some(a => a.id === entry.selected) ? entry.selected : ''
  return { accounts, models, balances, params, modelSource, selected, at: number(entry.at) ?? 0 }
}
/**
 * 读持久化缓存。storage 无效 / 读或解析失败 → null（调用方按「没有缓存」处理）。
 *
 * 只收 channel-pack 渠道，且排除商汤、WorkBuddy：它们的数据在 plan / workbuddy
 * 快照里（已由 sharedCards 跨渠道保留），不属于本案的渠道自有缓存。
 */
export function readChannelCache(storage) {
  if (!storage || typeof storage.getItem !== 'function') return null
  let raw
  try { raw = storage.getItem(CACHE_STORAGE_KEY) } catch { return null }
  if (typeof raw !== 'string' || !raw) return null
  let parsed
  try { parsed = JSON.parse(raw) } catch { return null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const source = parsed.channels && typeof parsed.channels === 'object' && !Array.isArray(parsed.channels) ? parsed.channels : {}
  // 卡片快照（商汤 / WorkBuddy）：只有它们能让那两张渠道 tab 在**点进去之前**也有数字。
  const cards = sanitizeCardSnapshots(parsed)
  const channels = {}
  for (const [provider, entry] of Object.entries(source)) {
    if (!packAllowed(provider) || provider === PLAN_PROVIDER_ID || provider === WORKBUDDY_ID) continue
    const clean = sanitizeCacheEntry(entry, provider)
    if (clean) channels[provider] = clean
  }
  return { channels, statuses: statusFrom({ statuses: parsed.statuses }),
    plan: cards.plan ?? null, workbuddy: cards.workbuddy ?? null,
    // 读回的快照是上次的结果：标记 ready 让首屏直接显示，随后由实时读取覆盖。
    apikeys: Object.fromEntries(Object.entries(cards.apikeys).map(([id, entry]) => [id, { ...entry, ready: true, stale: false, error: false }])),
    managed: Object.fromEntries(Object.entries(cards.managed).map(([id, entry]) => [id, { ...entry, ready: true, stale: false, error: false, loginUrl: '' }])) }
}
/**
 * 写持久化缓存。存储不可用（隐私模式、配额满、宿主无 sessionStorage）时静默忽略：
 * 缓存只是体验优化，写失败不该影响任何一次读取。
 */
/**
 * 卡片快照的**白名单收编**（商汤 plan / WorkBuddy / API Key / 自管多账号渠道）。
 *
 * 快照里没有任何凭据（登录令牌在凭据服务里），读回时逐字段重建。
 */
export function sanitizeCardSnapshots(parsed) {
  const plan = parsed?.plan && planSnapshotFrom(parsed.plan)
  const cachedModels = Array.isArray(parsed?.workbuddy?.models)
    ? parsed.workbuddy.models.map(model => {
      if (!model || typeof model !== 'object' || Array.isArray(model)) return model
      const { busyLevel: _busyLevel, ...row } = model
      return row
    }) : undefined
  const workbuddy = parsed?.workbuddy && workbuddySnapshotFrom({
    accounts: parsed.workbuddy.accounts, models: cachedModels, enabled: parsed.workbuddy.enabled,
  }).workbuddy
  return { plan, workbuddy, apikeys: apikeySnapshotsFrom(parsed?.apikeys), managed: managedSnapshotsFrom(parsed?.managed) }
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

export function writeChannelCache(storage, channels, statuses, cards = {}) {
  if (!storage || typeof storage.setItem !== 'function') return
  try {
    storage.setItem(CACHE_STORAGE_KEY, JSON.stringify({
      v: 2, channels: channels || {}, statuses: statuses || {},
      // 卡片快照：只存展示所需的计数字段（见 sanitizeCardSnapshots）。
      ...sanitizeCardSnapshots(cards),
      at: Date.now(),
    }))
  } catch { /* 缓存写失败不提示用户：下次进页面照常读一次。 */ }
}
