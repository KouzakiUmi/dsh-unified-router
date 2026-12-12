// 渠道 wire 契约 —— 账号行与模型行的**唯一字段事实源**。
//
// 方向：
//   原始数据（vendor 适配器 / 各管理器）
//     └─ `accountWire` / `modelWire`  ← 宿主产出的**公开 wire 形状**（白名单字段、缺席不写属性）
//          └─ `accountView` / `modelView` ← 客户端收编的**视图形状**（固定字段、给 UI 的缺省值）
//
// 为什么要有这一层：过去同一份字段在宿主 `publicResult()` 里投影一遍、在客户端
// `core.js` 里再收编一遍，改一个字段要同时改两处（漏一处就是「宿主发了、界面读不到」
// 或「界面显示、宿主没授权」）。现在字段名、上限、白名单只在这里定义。
//
// 纪律（与 subusage 的 wire 口径一致）：
// - **wire 层字段缺席就不写属性**：`undefined` / `NaN` / `-0` 会让宿主 typert 逐值校验
//   整条作废，所以一律条件展开，不写 `x: undefined`。
// - **view 层给缺省值**：界面需要确定的形状（`''` / `null` / `[]`），由本层补齐。
// - 本文件是**纯函数模块**（无 Node 依赖），宿主直接 import，客户端由 `scripts/build.mjs`
//   拼接进 `lib/client.js`。
// - 平台/渠道差异只以**数据字段**表达（`plan` / `rate` / `stale`…），不得在这里写
//   `if (provider === 'xxx')`。

const MAX_TEXT = 160

/** 宿主与客户端共用的安全输入错误前缀；上游原文永不透出。 */
export const SAFE_PUBLIC_ERROR_PREFIXES = Object.freeze([
  '请输入百炼 API Key', 'API Key 无效', '渠道状态存储不可用', '模型提供方未能启用',
  '能力工具未能启用', '能力工具未能关闭', '请先配置 API Key', '控制台凭据无效',
  '控制台会话无效或已过期', '模型设置更新失败', '请先刷新模型目录', '模型已变动，请刷新',
  '模型开关无效', '模型参数无效', '上下文窗口超出模型限制', '请求已结束',
  '请输入正确的手机号', '请输入 6 位短信验证码', '请重新获取验证码', '短信登录会话无效',
  '短信验证码已过期', '发送验证码失败', '短信登录未完成', '人机验证已过期',
  '人机验证未通过', '人机验证失败', '人机验证暂不可用', '短信发送结果未确认',
  '操作过于频繁', '已有登录正在进行',
  '该渠道不支持短信登录', 'Loomy 官网登录未完成', 'Loomy 官网登录身份验证失败',
  'TeleAgent 网页登录未完成', 'TeleAgent 登录未完成',
  'Loomy 官网登录会话无效或已过期',
  'Loomy 官网请求未完成', 'Loomy 官网请求过于频繁', 'Loomy 领取每日积分需要安全验证',
  'Loomy 登录已失效',
])

export function safePublicErrorMessage(value, fallback = '操作失败。') {
  const message = typeof value === 'string' ? value.trim() : ''
  if (!message || message.length > 200) return fallback
  return SAFE_PUBLIC_ERROR_PREFIXES.some(prefix => message.startsWith(prefix)) ? message : fallback
}

/**
 * 模型负载枚举（上游 `POST /v2/chat/busy` 的 `busy_level`）。
 *
 * 只认这六个值：负载是「上游测过」的事实，枚举外的字符串一律不投影，
 * 免得把上游改版后的新值原样漏到界面上。
 */
export const WORKBUDDY_BUSY_LEVELS = Object.freeze(['idle', 'normal', 'busy', 'congested', 'unavailable', 'unknown'])

/** 文本归一：非字符串 → 空串；超长截断。 */
const wireText = (value, max = MAX_TEXT) => typeof value === 'string' ? value.slice(0, max) : ''
/** 数字归一：非有限数 → `null`。 */
const wireFinite = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null
/** 套餐档位白名单（Raccoon 家族按它分流；缺省不是错误）。 */
const WIRE_PLANS = ['free', 'pro', 'unknown']

/** 仅在登录期间，向用户展示需在同一官方站点手动输入的公开 user_code；不接收 OAuth device_code。 */
export function publicLoginUserCode(origin, loginUrl, value) {
  if (!origin || typeof loginUrl !== 'string' || typeof value !== 'string' || !value || value.length > 128 || /[^A-Za-z0-9_-]/u.test(value)) return ''
  try {
    const url = new URL(loginUrl)
    return url.protocol === 'https:' && url.origin === origin && !url.username && !url.password && !url.hash ? value : ''
  } catch { return '' }
}

export function checkinPendingReason(value) {
  return value === 'response-unconfirmed' || value === 'no-response' ? value : undefined
}

// 登录回执中的 enabled 是渠道开关，不是账号开关。更新同一账号要保留位置、
// 额度和用户的停用选择，不能短暂将其复活。新账号没有额度样本或采集时间。
export function managedLoginAccounts(accounts, result, source) {
  const rows = Array.isArray(accounts) ? accounts : []
  if (!result?.signedIn || !result.id) return rows
  const prior = rows.find(row => row.id === result.id)
  const next = {
    ...(prior ?? { plan: '', balance: null, unit: '', windows: [], updatedAt: null }),
    id: result.id, name: result.name || prior?.name || result.id, uid: result.uid || prior?.uid || '',
    enabled: typeof result.accountEnabled === 'boolean' ? result.accountEnabled : prior?.enabled !== false,
    source, signedIn: true, error: '',
  }
  return prior ? rows.map(row => row.id === result.id ? next : row) : [...rows, next]
}

// 自管窗口只扩充枚举和有界模型 ID，不透传上游对象或任意元数据。
const METER_CREDIT_KINDS = ['total', 'free', 'purchased', 'checkin']
export function managedWindowScope(row) {
  const models = ids => [...new Set(ids.slice(0, 256).filter(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/u.test(id)))]
  return {
    ...(['primary', 'reference'].includes(row?.quotaRole) ? { quotaRole: row.quotaRole } : {}),
    ...(['5h', '7d'].includes(row?.period) ? { period: row.period } : {}),
    ...(METER_CREDIT_KINDS.includes(row?.creditKind) ? { creditKind: row.creditKind } : {}),
    ...(row?.unlimited === true ? { unlimited: true } : {}),
    ...(Array.isArray(row?.models) ? { models: models(row.models) } : {}),
    ...(Array.isArray(row?.notModels) ? { notModels: models(row.notModels) } : {}),
  }
}

// 两款已发布型号的国内套餐矩阵。即使通用行携带了 5 小时读数，M4 和 Scale 也不使用它。
const MINI_QUOTA_FLASH = 'MiniMax-M3.1-Flash', MINI_QUOTA_M4 = 'MiniMax-M4'
const MINI_PLAN_RULES = [
  { period: '5h', name: '5 小时额度', label: '5 小时', models: [MINI_QUOTA_FLASH] },
  { period: '7d', name: '每周额度', label: '周', models: [MINI_QUOTA_FLASH, MINI_QUOTA_M4] },
]
export function miniMaxPlanPeriods(plan) {
  if (typeof plan !== 'string' || !/^M Plan(?: |$)/i.test(plan)) return []
  const rules = /^M Plan (?:Build|Go|Explore)$/i.test(plan) ? MINI_PLAN_RULES : MINI_PLAN_RULES.slice(1)
  return rules.map(p => ({ ...p, models: [...p.models] }))
}

const miniAmount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value || 0 : null
const miniPercent = value => miniAmount(value) !== null && value <= 100 ? value : null
const miniDate = value => typeof value === 'string' && value.length <= 48 && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null
function miniRemainingText(n) {
  if (n === 0 || n === 100) return `${n}%`
  if (n < 0.1) return '<0.1%'
  return `${Math.min(99.9, Math.round(n * 10) / 10)}%`
}

/** MiniMax 新旧快照的唯一主辅投影；不查账号、不查目录。旧余额只作账号辅助读数。
 * 旧格式化文案经过舍入且零项会被省略，不能从它推断精确的分项、签到来源或购买为 0。 */
export function miniMaxQuotaView(account, modelId = '', now = Date.now()) {
  const rows = Array.isArray(account?.windows) ? account.windows.slice(0, 16).filter(w => w && typeof w === 'object') : []
  const plan = typeof account?.plan === 'string' ? account.plan.trim() : ''
  const noPlan = plan === '未订阅套餐'
  const unknownModel = !!modelId && ![MINI_QUOTA_FLASH, MINI_QUOTA_M4].includes(modelId)
  const legacy = w => !w.quotaRole && !w.period && !w.creditKind
  const matches = (w, p) => w.unit === '%' && (w.quotaRole === 'primary' ? w.period === p.period : legacy(w) && w.name === p.name)
  const periods = miniMaxPlanPeriods(plan)
  // 历史快照即使缺了套餐名也不能把已知周窗丢掉。未识别档位不猜五小时适用性。
  const hasEvidence = periods.length > 0 || rows.some(w => MINI_PLAN_RULES.some(p => matches(w, p)))
  const hasPlan = noPlan ? false : hasEvidence ? true : null
  const expected = hasPlan && !unknownModel ? (periods.length ? periods : miniMaxPlanPeriods('M Plan')) : []
  const expiresAt = noPlan ? null : miniDate(rows.find(w => w.name === '套餐到期')?.expiresAt)
  const windows = expected.flatMap(p => {
    const w = rows.find(row => matches(row, p))
    // 结构化作用域只能收窄套餐矩阵，不能把本来不适用的模型添进去。
    let models = p.models
    if (w?.quotaRole === 'primary' && Array.isArray(w.models)) models = models.filter(id => w.models.includes(id))
    if (Array.isArray(w?.notModels)) models = models.filter(id => !w.notModels.includes(id))
    if (!models.length || modelId && !models.includes(modelId)) return []
    const resetsAt = miniDate(w?.resetsAt)
    // 只知道上一周期的读数，不知道重置后的使用量；过界时不能宣称仍是 0%、100% 或不限量。
    const expired = (resetsAt && Date.parse(resetsAt) <= now) || (expiresAt && Date.parse(expiresAt) <= now)
    const unlimited = !expired && (w?.unlimited === true || !!w && legacy(w) && w.display === '不限量')
    const used = miniPercent(w?.used)
    const remaining = expired || unlimited ? null : miniPercent(w?.balance) ?? (used === null ? null : 100 - used)
    return [{ ...p, models, remaining, unlimited, display: unlimited ? '不限量' : remaining !== null ? miniRemainingText(remaining) : '未读到',
      ...(resetsAt ? { resetsAt } : {}) }]
  })
  const credits = Object.fromEntries(METER_CREDIT_KINDS.map(kind => {
    const w = rows.find(row => row.quotaRole === 'reference' && row.unit === '积分' && row.creditKind === kind)
    if (kind === 'checkin' && ((modelId && modelId !== MINI_QUOTA_FLASH)
      || (Array.isArray(w?.models) && !w.models.includes(MINI_QUOTA_FLASH))
      || (Array.isArray(w?.notModels) && w.notModels.includes(MINI_QUOTA_FLASH)))) return [kind, null]
    return [kind, miniAmount(w?.balance)]
  }))
  // 新形状缺项即未知，绝不让旧标量盖过新快照。
  if (!rows.some(w => !legacy(w))) credits.total = miniAmount(rows.find(w => w.name === '积分' && w.unit === '积分')?.balance)
    ?? (!account?.unit || account.unit === '积分' ? miniAmount(account?.balance) : null)
  const partial = windows.some(w => w.remaining === null && !w.unlimited)
  const state = noPlan ? 'no-plan' : windows.some(w => w.remaining !== null) ? 'metered'
    : windows.length && windows.every(w => w.unlimited) ? 'unlimited' : 'unknown'
  const summary = windows.some(w => w.remaining !== null || w.unlimited) ? windows.map(w => `${w.label} ${w.display}`).join(' · ')
    : noPlan ? '未订阅套餐' : unknownModel ? '模型适用范围未核实' : hasPlan ? '套餐额度未读到' : '额度待更新'
  return { windows, credits, state, partial, summary, hasPlan, ...(expiresAt ? { expiresAt } : {}) }
}

// 每项都是本账号的观察，汇总与来源不相加，也不反推缺席的分项。
export function miniMaxCreditDetails({ total, free, purchased, checkin }) {
  return [
    [total, '积分合计', '适用范围未核实'],
    [free, '赠送积分', '来源及适用范围未核实'],
    [purchased, '已购积分', '账号积分包'],
    [checkin, '签到赠分', 'M3.1-Flash 可用'],
  ].filter(([value]) => miniAmount(value) !== null).map(([value, label, note]) => ({ value, label, note }))
}

// 探测、持久化与设置页共用同一组身份，保留目录原 ID 的大小写；不按模型族猜测。
export const LOOMY_ROUTE_PROBE_IDS = Object.freeze(['deepseek-v4.1-flash-1017', 'deepseek-v4-flash-1017'])
export const LOOMY_ROUTE_TTL_MS = 24 * 60 * 60_000
export function isLoomyRouteProbeModel(value) {
  return typeof value === 'string' && LOOMY_ROUTE_PROBE_IDS.includes(value.toLowerCase())
}

export function isLoomyReportedModel(value) {
  return value === 'Spark' || value === 'X2.6' || value === 'Spark-X2.6-low' || isLoomyNonTargetReport(value)
}

export function isLoomyNonTargetReport(value) {
  return value === 'DeepSeek' || value === 'GPT' || value === 'Claude' || value === 'Other'
}

// 台账可返回带空格的型号。词法要求具体型号，不把仅族名/占位符/任意自由文本写入快照。
const LOOMY_LEDGER_BRAND = /^(deepseek|spark|glm|qwen|mimo|kimi|minimax|step|doubao|hy4|hunyuan|claude|gpt|gemini|llama|mistral|grok)/i
const LOOMY_VERSION_PART = /^(?:[vrxmko]?\d{1,8}[a-z]?|\d{1,3}b)$/i
const LOOMY_SKU_PART = /^(?:flash|lite|low|std|pro|max|ultra|turbo|plus|mini|nano|fast|base|high|medium|small|large|preview|latest|thinking|reasoning|chat|instruct|sonnet|opus|haiku|coder|reasoner|highspeed|seed)$/i
const LOOMY_NAMED_SKU = /^(?:spark[._ -](?:lite|pro|max|ultra)|deepseek[._ -](?:chat|reasoner|coder)|qwen[._ -](?:plus|max|flash|turbo)|hy4[._ -]?(?:flash|std))$/i

export function loomyLedgerModelName(value) {
  if (typeof value !== 'string' || value.length > 160 || /[\x00-\x1f\x7f\u2028\u2029]/.test(value)) return undefined
  const name = value.normalize('NFKC').trim().replace(/[‐‑–—]/g, '-').replace(/ +/g, ' ')
  if (name.length > 160 || !/^[a-z0-9]+(?:[._ -][a-z0-9]+)*$/i.test(name)) return undefined
  if (LOOMY_NAMED_SKU.test(name)) return name
  const brand = LOOMY_LEDGER_BRAND.exec(name)?.[0]
  if (!brand) return undefined
  const rest = name.slice(brand.length)
  if (!/^(?:[._ -]|[vrxmko]?\d)/i.test(rest)) return undefined
  const parts = rest.replace(/^[._ -]/, '').split(/[._ -]/)
  return parts.some(part => LOOMY_VERSION_PART.test(part)) && parts.every(part => LOOMY_VERSION_PART.test(part) || LOOMY_SKU_PART.test(part)) ? name : undefined
}

/** 调用方先由 loomyLedgerModelName 取得规范化的台账名；只放宽分隔符，不模糊匹配 SKU。 */
export function isLoomyLowRouteModel(name) {
  return typeof name === 'string' && /^spark[._ -]?x2[._ -]6[._ -]low$/i.test(name)
}

/** 输入先过 projectRouteObservation。历史假绿 / 失败被误记成受限 / 来源不匹配都不是新版的有效结论。 */
export function acceptsLoomyRouteObservation(route) {
  if (!route) return false
  if (route.status !== 'ready' && route.status !== 'restricted') return true
  if (!isLoomyRouteProbeModel(route.requestedModel)) return false
  if (route.status === 'ready') return (route.reason === 'ledger-model' && !!route.servedModel && !isLoomyLowRouteModel(route.servedModel))
    || (route.reason === 'self-report-non-target' && isLoomyNonTargetReport(route.reportedModel))
  return (route.reason === 'ledger-reroute' && isLoomyLowRouteModel(route.servedModel))
    || (route.reason === 'self-report-spark' && isLoomyReportedModel(route.reportedModel) && !isLoomyNonTargetReport(route.reportedModel))
}

/** 快照与直播共用同一绝对期限；旧避让独立过期，不能取消仍有效的本次诊断。 */
export function currentLoomyRouteObservation(route, now = Date.now()) {
  if (!route || route.checkedAt + LOOMY_ROUTE_TTL_MS <= now) return undefined
  const until = route.avoidanceUntil
  if (until > now && until <= route.checkedAt + LOOMY_ROUTE_TTL_MS) return route
  if (route.reason === 'previous-detection') return undefined
  if (until === undefined) return route
  const { avoidanceUntil, ...current } = route
  return current
}

export function projectRoutePhase(value) {
  return ['preflight', 'response', 'ledger'].includes(value) ? value : undefined
}

export function projectRouteObservation(value) {
  if (!['ready', 'catalog-missing', 'restricted', 'forbidden', 'exhausted', 'expired', 'missing-credential', 'unknown', 'rate-limited'].includes(value?.status)
    || !Number.isSafeInteger(value?.checkedAt) || value.checkedAt <= 0) return undefined
  const selfReport = value.reason === 'self-report-spark' || value.reason === 'self-report-non-target'
  const hasReport = isLoomyReportedModel(value.reportedModel) && (isLoomyNonTargetReport(value.reportedModel)
    ? value.reason === 'self-report-non-target' && value.status === 'ready'
    : value.reason === 'self-report-spark' && value.status === 'restricted')
  const served = !selfReport && (isLoomyRouteProbeModel(value.requestedModel) ? loomyLedgerModelName(value.servedModel)
    : typeof value.servedModel === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/u.test(value.servedModel) && value.servedModel)
  return {
    status: value.status,
    checkedAt: value.checkedAt,
    ...(isLoomyRouteProbeModel(value.requestedModel) ? { requestedModel: value.requestedModel } : {}),
    ...(served ? { servedModel: served } : {}),
    ...(hasReport ? { reportedModel: value.reportedModel } : {}),
    ...(typeof value.reason === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(value.reason) ? { reason: value.reason } : {}),
    ...(Number.isSafeInteger(value.avoidanceUntil) && value.avoidanceUntil > 0 ? { avoidanceUntil: value.avoidanceUntil } : {}),
  }
}

/**
 * 账号行 wire 投影（宿主用）。
 *
 * 字段：
 * - `id` / `provider`：身份。
 * - `nickname`：显示名（≤80）。
 * - `enabled`：是否参与选号（缺省 true）。
 * - `expiresAt`：凭据到期毫秒数；`null` 表示未知（**保留属性**，客户端据此区分「未知」与「无过期」）。
 * - `refreshable`：是否有续期端点。
 * - `plan`：套餐档位（白名单枚举，脏值不参与展示与分流）。
 * - `planLabel`：订阅类型文案（TRAE `Free`/`Pro`/…、WorkBuddy `Free plan` 等）。
 *   仅展示用，不参与 Raccoon 家族按套餐分流的 `plan` 枚举。
 * - `modelRateLimits`：模型 → 解禁时刻（只保留有限正数）。
 */
export function accountWire(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const plan = source.plan
  const planLabel = wireText(source.planLabel, 40)
  return {
    id: wireText(source.id, 256),
    provider: wireText(source.provider, 64),
    nickname: wireText(source.nickname, 80),
    enabled: source.enabled !== false,
    expiresAt: wireFinite(source.expiresAt),
    refreshable: source.refreshable === true,
    // 旧身份凭据：续期可能被拒，只能靠重新授权修复（渠道自己给判据）。
    ...(source.reloginRequired === true ? { reloginRequired: true } : {}),
    ...(WIRE_PLANS.includes(plan) ? { plan: wireText(plan, 20) } : {}),
    ...(planLabel ? { planLabel } : {}),
    ...(Number.isSafeInteger(source.accountRateLimitResetAtMs) && source.accountRateLimitResetAtMs > 0
      ? { accountRateLimitResetAtMs: source.accountRateLimitResetAtMs } : {}),
    modelRateLimits: Object.fromEntries(Object.entries(source.modelRateLimits ?? {})
      .filter(([, at]) => Number.isFinite(at) && at > 0)),
  }
}

/**
 * 账号行视图收编（客户端用）。
 *
 * 与 wire 的差别只在**给 UI 的缺省值**：昵称空值补「未命名账号」、套餐空串、
 * 已过期的限流标记不再带出（不显示「受限」）。
 */
export function accountView(wire, provider) {
  const source = wire && typeof wire === 'object' ? wire : {}
  return {
    id: wireText(source.id, 256),
    provider: wireText(provider, 64) || wireText(source.provider, 64),
    nickname: wireText(source.nickname, 80) || '未命名账号',
    enabled: source.enabled !== false,
    expiresAt: wireFinite(source.expiresAt),
    reloginRequired: source.reloginRequired === true,
    plan: WIRE_PLANS.includes(source.plan) ? source.plan : '',
    planLabel: wireText(source.planLabel, 40),
    ...(Number.isSafeInteger(source.accountRateLimitResetAtMs) && source.accountRateLimitResetAtMs > Date.now()
      ? { accountRateLimitResetAtMs: source.accountRateLimitResetAtMs } : {}),
    modelRateLimits: Object.fromEntries(Object.entries(source.modelRateLimits ?? {})
      .filter(([, at]) => Number.isFinite(at) && at > Date.now())),
  }
}

/**
 * 模型行 wire 投影（宿主用）。
 *
 * ⚠️ 能力字段（`contextWindow` / `maxTokens` / `efforts` / `supportsImage`）**缺席即未知**：
 * 界面据此不给对应控件，不猜模型有什么能力。`stale` / `subscriptionOnly` 同理。
 */
function modelContextOptions(value, defaultValue) {
  if (!Array.isArray(value)) return null
  const sizes = [...new Set(value.filter(n => Number.isSafeInteger(n) && n > 0 && n <= 10_000_000))]
    .sort((a, b) => a - b).slice(0, 16)
  return sizes.includes(defaultValue) ? sizes : []
}

export function modelWire(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const contextWindow = wireFinite(source.contextWindow)
  // 输出上限在两类来源里字段名不同：账号池 / 适配器给 `maxTokens`，
  // 自管与 API Key 渠道的 `modelTokenBudget()` 给 `maxOutputLength`。
  // 旧实现只认前者，于是走 `modelWire` 的自管 / API Key 行**静默丢掉输出上限**
  // ——不报错、不掉数据，只是设置页看不到这一项，最难发现。
  const maxTokens = wireFinite(source.maxTokens) ?? wireFinite(source.maxOutputLength)
  const defaultMaxTokens = wireFinite(source.defaultMaxTokens)
  // ⚠️ 倍率必须先算成值再决定要不要展开：写成
  // `...(source.rate ? { rate: wireRate(source.rate) } : {})` 会在「形状像倍率但
  // 文案不合法」时给出 `{ rate: undefined }` —— 字段存在但值为 undefined，正是
  // 本层要杜绝的那种 wire 违规（宿主 typert 逐值校验会整条作废）。
  const rate = source.rate && typeof source.rate === 'object' ? wireRate(source.rate) : undefined
  // TRAE「Max 模式」能力：只在目录确认该模型有 Max 档时出现（缺席 = 不支持）。
  const maxModeContext = wireFinite(source.maxModeContextWindow)
  const regularContext = wireFinite(source.regularContextWindow)
  return {
    id: wireText(source.id, 256),
    name: wireText(source.name),
    disabled: source.disabled === true,
    dead: source.dead === true,
    isFree: source.isFree === true,
    ...(source.subscriptionOnly === true ? { subscriptionOnly: true } : {}),
    ...(contextWindow !== null && contextWindow > 0 ? { contextWindow } : {}),
    ...(Array.isArray(source.contextOptions) ? { contextOptions: modelContextOptions(source.contextOptions, contextWindow) } : {}),
    ...(maxTokens !== null && maxTokens > 0 ? { maxTokens } : {}),
    ...(defaultMaxTokens !== null && defaultMaxTokens > 0 ? { defaultMaxTokens } : {}),
    ...(Array.isArray(source.efforts) ? { efforts: source.efforts.filter(x => typeof x === 'string').slice(0, 8) } : {}),
    ...(typeof source.defaultEffort === 'string' && source.defaultEffort ? { defaultEffort: wireText(source.defaultEffort, 20) } : {}),
    ...(typeof source.supportsImage === 'boolean' ? { supportsImage: source.supportsImage } : {}),
    ...(rate ? { rate } : {}),
    ...(typeof source.busyLevel === 'string' && WORKBUDDY_BUSY_LEVELS.includes(source.busyLevel) ? { busyLevel: source.busyLevel } : {}),
    ...(source.stale === true ? { stale: true } : {}),
    ...(typeof source.staleReason === 'string' && source.staleReason ? { staleReason: wireText(source.staleReason, 240) } : {}),
    ...(source.maxModeCapable === true && maxModeContext !== null && maxModeContext > 0 ? {
      maxModeCapable: true, maxModeContextWindow: maxModeContext,
      ...(regularContext !== null && regularContext > 0 ? { regularContextWindow: regularContext } : {}),
    } : {}),
  }
}

/**
 * 倍率徽标 wire 投影。
 *
 * 只认「免费」、单倍率或多档倍率区间；区间不携带可比较的单一 multiplier。
 */
export function wireRate(value) {
  const label = value?.label ?? value?.text?.zh
  if (typeof label !== 'string' || label.length > 24) return undefined
  const scalar = /^(?:参考 )?x\d+(?:\.\d+)?$/.test(label)
  const range = /^x(\d+(?:\.\d+)?)–x(\d+(?:\.\d+)?)$/.exec(label)
  if (label !== '免费' && !scalar && !(range && Number(range[1]) < Number(range[2]))) return undefined
  if (!['neutral', 'info', 'success', 'warning'].includes(value?.tone)) return undefined
  const multiplier = wireFinite(value?.multiplier)
  return {
    label,
    tone: value.tone,
    ...(!range && multiplier !== null && multiplier > 0 ? { multiplier } : {}),
  }
}

/**
 * 模型行视图收编（客户端用）。
 *
 * `key` 是「模型在界面状态里的唯一键」（`provider:modelId`）：家族卡两侧 id 可能撞，
 * 启停、参数覆盖、React key、编辑位置都靠它精确定位到某一个 provider 的某一个模型。
 */
export function modelView(wire, provider) {
  const source = wire && typeof wire === 'object' ? wire : {}
  const owner = wireText(provider, 64) || wireText(source.provider, 64)
  const id = wireText(source.id, 256)
  return {
    id,
    provider: owner,
    key: `${owner}:${id}`,
    name: wireText(source.name) || id,
    disabled: source.disabled === true,
    dead: source.dead === true,
    isFree: source.isFree === true,
    subscriptionOnly: source.subscriptionOnly === true,
    contextWindow: wireFinite(source.contextWindow),
    ...(Array.isArray(source.contextOptions) ? { contextOptions: modelContextOptions(source.contextOptions, wireFinite(source.contextWindow)) } : {}),
    maxTokens: wireFinite(source.maxTokens) ?? wireFinite(source.maxOutputLength),
    defaultMaxTokens: wireFinite(source.defaultMaxTokens),
    efforts: Array.isArray(source.efforts) ? source.efforts.filter(x => typeof x === 'string').slice(0, 8) : [],
    defaultEffort: typeof source.defaultEffort === 'string' ? source.defaultEffort : '',
    supportsImage: typeof source.supportsImage === 'boolean' ? source.supportsImage : null,
    stale: source.stale === true,
    staleReason: wireText(source.staleReason, 240),
    rate: viewRate(source.rate),
    busyLevel: WORKBUDDY_BUSY_LEVELS.includes(source.busyLevel) ? source.busyLevel : '',
    maxModeCapable: source.maxModeCapable === true && wireFinite(source.maxModeContextWindow) > 0,
    maxModeContextWindow: wireFinite(source.maxModeContextWindow),
    regularContextWindow: wireFinite(source.regularContextWindow),
  }
}

/** 倍率徽标视图收编（幂等：wire 形状再进一次也不变形）。 */
export function viewRate(value) {
  return wireRate(value) ?? null
}

/**
 * 深度净化：去掉 `undefined` / `NaN` / `±Infinity` / `-0` 与非普通对象。
 *
 * 宿主 typert 对返回值逐值校验，任一违规整条作废（subusage 踩过：`resetsAt: undefined`
 * 让工具全量报错）。契约层产出的 wire 已保证不写 `undefined`，这个函数是出口兜底。
 */
export function wireJson(value) {
  if (value === null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : undefined
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    const out = []
    for (const item of value) {
      const clean = wireJson(item)
      if (clean !== undefined) out.push(clean)
    }
    return out
  }
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      const clean = wireJson(item)
      if (clean !== undefined) out[key] = clean
    }
    return out
  }
  return undefined
}
