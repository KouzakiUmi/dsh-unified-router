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
    maxOutput: number(source.maxOutput),
    ...(legacyDeclared ? { maxTokensOverride: legacyMaxTokens } : {}),
    thinkingLevels: Array.isArray(source.thinkingLevels) ? PLAN_EFFORTS.filter(level => source.thinkingLevels.includes(level)) : [],
    ...(Array.isArray(source.contextOptions) ? { contextOptions: source.contextOptions.filter(modelTokenValue).slice(0, 16) } : {}),
    ...(modelContextHints(source.contextOptionHints) ? { contextOptionHints: modelContextHints(source.contextOptionHints) } : {}),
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

export function modelDisplayName(model) {
  return readableModelName(text(model?.id, 256), text(model?.name, 160)) || '未命名模型'
}
export function filterModels(models, query) {
  const needle = String(query || '').trim().toLowerCase()
  return models.filter(m => !needle || `${m.id} ${m.name} ${modelDisplayName(m)}`.toLowerCase().includes(needle))
}
