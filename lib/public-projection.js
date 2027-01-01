// 公开字段投影（RPC 与快照的唯一出口）。
// 凭据、Token、Cookie、上游原始错误与非公开字段一律在这里按白名单过滤，并经 wireJson 净化。
import { modelTokenValue, normalizePlanParams, PLAN_EFFORTS } from './sensenova-params.js'
import { accountWire, modelWire, modelContextHints, wireJson, wireRate, projectRouteObservation, projectRoutePhase, checkinPendingReason, WORKBUDDY_BUSY_LEVELS, safePublicErrorMessage } from './channel-contract.js'
import { loginUrl, PROVIDERS, PLAN_METHODS, WORKBUDDY_METHODS, APIKEY_PROVIDER_IDS, APIKEY_METHODS, MANAGED_METHODS, AUTOMATION_METHODS } from './rpc.js'
import { projectSenseNovaQuota } from './sensenova-quota.js'
import { WORKBUDDY_MODEL_WRITES } from './workbuddy-models.js'
import { MANAGED_ERROR_CODES, MANAGED_CHECKIN_OUTCOMES, MANAGED_CHECKIN_QUERY_OUTCOMES, MANAGED_TASK_OUTCOMES, publicManagedWindow } from './managed-channel.js'
import { MANAGED_MODEL_WRITES } from './managed-models.js'
import { channelSpec } from './channel-specs.js'
import { projectApiKeyQuota, projectApiKeyRateLimit } from './apikey-quota-projection.js'
import { publicAutomationStatus, publicCheckinStatus } from './settings-providers.js'
import { rateBadgeFromRow } from './rate-badge.js'
import { publicRelayFrame, relayId } from './relay-manager.js'

const finite = value => Number.isFinite(value) ? value : null
const text = (value, max = 160) => typeof value === 'string' ? value.slice(0, max) : ''
// 账号备注与后台同口径按 Unicode 码点限长，避免 emoji 在公开投影处再被截短。
const accountName = (value, max = 80) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : ''

/**
 * 本插件自己的输入校验文案白名单前缀。
 *
 * 这些不是上游错误，而是「你粘贴的内容格式不对」这类可行动提示，透出是安全的
 * （不含凭据、不含上游响应）。真实事故：百炼按量的校验提示被通用 catch 吞成
 * 「操作失败。」，用户反复重填同一个格式错误的 Key，永远存不上。
 *
 * ⚠️ 只按**前缀**匹配我们自己写的常量文案，绝不透传 `error.message` 原文：
 * 上游错误、Node 内部错误、凭据相关异常一律仍走通用文案。
 */
export const safeInputNotice = error => {
  const message = typeof error?.message === 'string' ? error.message.trim() : ''
  if (!message || message.length > 200) return '操作失败。'
  return safePublicErrorMessage(message)
}
// 终界自证：错误码与签到 outcome 在投影层再过一次白名单，不依赖上游自律。
const checkinEvidence = value => ({
  ...(checkinPendingReason(value?.pendingReason) ? { pendingReason: value.pendingReason } : {}),
  ...(value?.creditEvidence === 'balance' || value?.creditEvidence === 'upstream' ? { creditEvidence: value.creditEvidence } : {}),
})
const workbuddyErrorCodes = new Set(['not_configured', 'credential_error', 'auth_expired', 'auth_error', 'upstream_error', 'checkin_error'])
const workbuddyCheckinOutcomes = new Set(['claimed', 'done', 'inactive', 'ineligible', 'failed', 'pending'])
const planMaxTokens = value => Number.isSafeInteger(value) && value > 0 && value <= 10_000_000 ? value : null
const planModelId = id => typeof id === 'string' && id !== '' && id.length <= 256 && id.trim() === id && id !== '__hide_all__' && !['__proto__', 'prototype', 'constructor'].includes(id)
function publicCatalogStatus(value) {
  return {
    ...(['remote', 'cached', 'fallback'].includes(value?.source) ? { source: value.source } : {}),
    ...(['login-required', 'cli-missing', 'timeout', 'cli-failed', 'empty', 'no-model-key', 'partial-model-keys', 'invalid-format'].includes(value?.issue) ? { issue: value.issue } : {}),
  }
}
// 设置页模型列表的倍率/免费标签：与 `lib/rate-badge.js`（会话选择器徽标）同一份
// 规则，只是换成设置页要的 `{ label, tone, multiplier }` 形状。
// 未知（没有 free 证据、也没有有限倍率）→ 不返回 rate，界面不挂标、不谎报免费。
function publicModelRate(row) {
  // 幂等：输入可能已是投影形状（快照文件恢复、写后乐观补丁会二次投影），
  // 此时 `rate` 是 `{ label, tone, multiplier }` 而不是原始数值。
  if (row?.rate && typeof row.rate === 'object') {
    const existing = wireRate(row.rate)
    return existing ? { rate: existing } : {}
  }
  const badge = rateBadgeFromRow(row)
  if (!badge) return {}
  const rate = wireRate({ ...badge, multiplier: row?.rate })
  return rate ? { rate } : {}
}

function publicPlanModel(value) {
  const { compat: _legacyCompat, ...params } = normalizePlanParams(value?.params)
  const declaredOutput = finite(value?.output)
  const projectedOutput = finite(value?.maxOutput)
  // 快照恢复会再次投影：上一轮已写入的 maxOutput 必须优先于有效输出预算，
  // 否则目录 256K 会在重启后缩回默认 128K。未知上限显式写 null，
  // 防止 output:null 或旧快照在二次投影时被默认预算冒充目录能力。
  const maxOutput = [declaredOutput, projectedOutput].find(output => output !== null && output > 0)
    ?? null
  const contextHints = modelContextHints(value?.contextOptionHints)
  const thinkingToggle = value?.thinkingPolicy?.toggle === true || value?.thinkingToggle === true
  const thinkingAutomatic = value?.thinkingPolicy?.automatic === true || value?.thinkingAutomatic === true
  // 旧字段 `maxTokensOverride` 只有商汤那一类来源真的声明它（`describeModel` 逐行给出，
  // 与 `params.maxTokens` 恒同步）。其余渠道（API Key / 自管 / WorkBuddy）的行没有这个字段，
  // **不能补 null**：客户端把它当权威值，会把真实保存的 `params.maxTokens` 抹成空
  // （0.9.63 / 0.9.64 回归：输出上限已保存却显示为空、恢复默认无效）。
  // 「缺席」与「显式清除」必须分开表达：
  //  - 来源声明了真实数字 → 照实投影；
  //  - 来源声明 null（显式清除）且 params 没有真实值 → 保留 null；
  //  - 来源声明 null 但 params 有真实值 → 只可能是旧版投影写进快照的残留，丢掉该键。
  const legacyDeclared = Object.hasOwn(value ?? {}, 'maxTokensOverride')
  const legacyMaxTokens = planMaxTokens(value?.maxTokensOverride)
  const keepLegacy = legacyDeclared && (legacyMaxTokens !== null || !modelTokenValue(params.maxTokens))
  return {
    vision: value?.vision === true, contextWindow: finite(value?.contextWindow),
    maxOutputLength: finite(value?.maxOutputLength),
    maxOutput,
    ...(keepLegacy ? { maxTokensOverride: legacyMaxTokens } : {}),
    thinkingLevels: Array.isArray(value?.thinkingLevels) ? PLAN_EFFORTS.filter(level => value.thinkingLevels.includes(level)) : [],
    ...(Array.isArray(value?.contextOptions) ? { contextOptions: value.contextOptions.filter(modelTokenValue).slice(0, 16) } : {}),
    ...(contextHints ? { contextOptionHints: contextHints } : {}),
    ...(value?.contextUnavailable === true ? { contextUnavailable: true } : {}),
    ...(thinkingToggle ? { thinkingToggle: true } : {}),
    ...(thinkingAutomatic ? { thinkingAutomatic: true } : {}),
    params,
    defaultEffort: text(value?.defaultEffort, 40), defaultVision: typeof value?.defaultVision === 'boolean' ? value.defaultVision : null,
    defaultContextWindow: finite(value?.defaultContextWindow), defaultMaxOutputLength: finite(value?.defaultMaxOutputLength),
  }
}
function publicPlanSnapshot(value) {
  const source = value ?? {}
  const llm = source.llm ?? source
  const ids = Array.isArray(llm.enabledModelIds) ? llm.enabledModelIds.filter(planModelId).slice(0, 512) : []
  return {
    ...(typeof llm.registerProvider === 'boolean' ? { registerProvider: llm.registerProvider } : {}), providerRegistered: llm.providerRegistered === true,
    hasApiKey: llm.hasApiKey === true, catalogAvailable: source.catalogAvailable === true,
    catalogError: source.catalogError === true, pollSeconds: finite(source.pollSeconds), updatedAt: finite(source.updatedAt),
    models: (Array.isArray(llm.models) ? llm.models : []).filter(model => planModelId(model?.id)).slice(0, 512).map(model => ({
      id: model.id, name: text(model.name, 160),
      enabled: typeof model.enabled === 'boolean' ? model.enabled : ids.length === 0 || ids.includes(model.id),
      ...publicPlanModel(model),
    })),
    enabledModelIds: ids,
    quota: projectSenseNovaQuota(source.quota),
  }
}
// 媒体诊断投影（apikey.snapshot 的可选 media 字段）：只放行安全字段。
// 已实现模态、媒体模型 id/name/modality、目录来源/错误、下载主机是否缺失（布尔）。
// 绝不透出 Key/token/签名 URL/主机清单/上游原文。幂等：快照恢复与写后乐观补丁会二次投影。
function publicMediaDiagnostic(value) {
  const m = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return {
    audio: m.audio === true,
    video: m.video === true,
    models: (Array.isArray(m.models) ? m.models : []).filter(row => planModelId(row?.id)).slice(0, 64)
      .map(row => ({
        id: row.id, name: text(row.name, 160) || row.id,
        ...(row.modality === 'audio' || row.modality === 'video' ? { modality: row.modality } : {}),
      })),
    catalogSource: ['remote', 'cached', 'fallback'].includes(m.catalogSource) ? m.catalogSource : 'fallback',
    catalogError: m.catalogError === true,
    ...(m.downloadHostsMissing === true ? { downloadHostsMissing: true } : {}),
  }
}
// API Key 渠道快照：与 plan.snapshot 同形（客户端复用同一套模型编辑器）。
// 内部字段名（hasKey/enabled/registered）与已投影名（hasApiKey/registerProvider/
// providerRegistered）都认——快照文件恢复与写操作乐观补丁会先落到投影形状，
// 再经本函数归一（幂等）。catalogError 只投影成布尔，文案不外泄。
function publicApiKeySnapshot(value) {
  const source = value && typeof value === 'object' ? value : {}
  const balanceValue = source.balance
  const balance = !balanceValue ? null
    : typeof balanceValue !== 'object' || Array.isArray(balanceValue) ? null
      : balanceValue.error === true ? { error: true }
        : {
          // `available` 是上游直读的**可用余额**（真实 0 也是读数）；`used` / `limit` 只在上游
          // 给出可推算的累计额时才有值，缺读数一律 null —— 不把「仅含余额」投影成「已用 0」。
          // 来源没给这个字段时**不写键**：其它渠道的投影形状保持逐字节不变。
          ...(Number.isFinite(balanceValue.available) ? { available: balanceValue.available } : {}),
          used: finite(balanceValue.used), limit: finite(balanceValue.limit),
          unlimited: balanceValue.unlimited === true, unit: balanceValue.unit === 'USD' || balanceValue.unit === 'CNY' ? balanceValue.unit : '',
          updatedAt: finite(balanceValue.updatedAt),
        }
  return {
    provider: APIKEY_PROVIDER_IDS.includes(source.provider) ? source.provider : '',
    hasApiKey: (source.hasApiKey ?? source.hasKey) === true,
    ...(typeof (source.registerProvider ?? source.enabled) === 'boolean' ? { registerProvider: source.registerProvider ?? source.enabled } : {}),
    providerRegistered: (source.providerRegistered ?? source.registered) === true,
    catalogSource: ['remote', 'cached', 'fallback'].includes(source.catalogSource) ? source.catalogSource : 'fallback',
    catalogError: source.catalogError === true || typeof source.catalogError === 'string' && source.catalogError !== '',
    updatedAt: finite(source.updatedAt),
    models: (Array.isArray(source.models) ? source.models : []).filter(model => planModelId(model?.id)).slice(0, 512)
      .map(model => ({
        id: model.id, name: text(model.name, 160), enabled: model.enabled === true,
        ...(model.free === true ? { free: true } : {}),
        ...(model.paidOnly === true ? { paidOnly: true } : {}),
        // 参考倍率只在规格给出时投影（幂等：二次投影时输入已是 `rate` 对象）。
        ...(model.referenceRate != null ? publicModelRate({ referenceRate: model.referenceRate })
          : model.rate && typeof model.rate === 'object' ? publicModelRate(model) : {}),
        ...publicPlanModel({ ...model, thinkingLevels: model.thinkingLevels ?? model.efforts }),
      })),
    balance,
    quota: projectApiKeyQuota(source.quota),
    rateLimit: projectApiKeyRateLimit(source.rateLimit),
    // 媒体诊断（可选）：来源声明了 media 才投影；缺席不写键（旧宿主/共用模式兼容）。
    ...(source.media && typeof source.media === 'object' && !Array.isArray(source.media)
      ? { media: publicMediaDiagnostic(source.media) } : {}),
    // 能力工具与控制台会话：只透出布尔与登录地址，凭据原文不进投影。
    ...(source.toolsSupported === true ? {
      toolsSupported: true, toolsEnabled: source.toolsEnabled === true, toolsRegistered: source.toolsRegistered === true,
    } : {}),
    ...(typeof source.hasConsoleSession === 'boolean' ? { hasConsoleSession: source.hasConsoleSession } : {}),
    ...(typeof source.consoleLoginUrl === 'string' && source.consoleLoginUrl ? { consoleLoginUrl: loginUrl(source.consoleLoginUrl) } : {}),
    // 控制台页面链接：只放行 https，非 https 直接省略字段（不能抛错 —— 投影抛错会让整条 RPC 作废）。
    ...(typeof source.consoleQuotaUrl === 'string' && /^https:\/\//i.test(source.consoleQuotaUrl)
      ? { consoleQuotaUrl: text(source.consoleQuotaUrl, 512) } : {}),
  }
}

// Send an explicit public projection. Upstream account entries contain internal
// credential references; errors may contain upstream response bodies.
/**
 * 公开字段投影（唯一出口）。
 *
 * 内层 `projectPublicResult` 只做逐 method 的白名单挑选；**出门一律过 `wireJson()`**：
 * 宿主 typert 对返回值逐值校验，嵌套的 `undefined`、`NaN`、`±Infinity`、`-0`
 * 任一处都会让整条 RPC 作废（真实事故：某个 `resetsAt: undefined` 让整批返回全量
 * 报错）。投影层已经尽量不写 undefined，这里是最后一道兜底。
 */
export function publicResult(method, value) {
  return wireJson(projectPublicResult(method, value))
}

function projectPublicResult(method, value) {
  // 账号行的公开字段由契约层定义（wire 层缺席不写属性）。
  if (method === 'account.list') return { accounts: (value?.accounts ?? []).map(accountWire) }
  if (method === 'account.create') {
    const accountId = text(value?.accountId, 256)
    if (value?.loginMode === 'relay' && relayId(value.relaySession)) {
      return { accountId, loginMode: 'relay', relaySession: value.relaySession }
    }
    return { accountId, loginMode: 'url', loginUrl: loginUrl(value?.loginUrl) }
  }
  if (method === 'login.poll') return { done: value?.done === true, success: value?.success === true }
  if (PLAN_METHODS.has(method)) {
    if (method === 'plan.snapshot') return publicPlanSnapshot(value)
    if (method === 'plan.consoleLogin' || method === 'plan.loginWithPassword') return { quota: projectSenseNovaQuota(value?.quota) }
    if (method === 'plan.setEnabled') return { enabled: value?.enabled === true, providerRegistered: value?.providerRegistered === true }
    if (method === 'plan.setKey') return { hasApiKey: value?.hasApiKey === true }
    if (method === 'plan.setModelEnabled') return { modelId: text(value?.modelId, 256), enabled: value?.enabled === true }
    if (method === 'plan.setModelParams') return { modelId: text(value?.modelId, 256), ...publicPlanModel(value) }
    if (method === 'plan.resetModels') return { enabledModelIds: (value?.enabledModelIds ?? []).filter(planModelId) }
  }
  // API Key 渠道：投影形状见 docs/APIKEY-CHANNELS.md §RPC 投影。
  // apiKey 永远不出现在返回值里；setModelParams 返回整行（模型字段经 publicPlanModel 过滤）。
  if (APIKEY_METHODS.has(method)) {
    if (method === 'apikey.snapshot') return publicApiKeySnapshot(value)
    if (method === 'apikey.setKey') return { hasApiKey: value?.hasApiKey === true,
      ...(typeof value?.published === 'boolean' ? { published: value.published } : {}) }
    if (method === 'apikey.setEnabled') return { enabled: value?.enabled === true, providerRegistered: value?.providerRegistered === true }
    if (method === 'apikey.setModelEnabled') return { modelId: text(value?.modelId, 256), enabled: value?.enabled === true }
    if (method === 'apikey.setModelParams') return { modelId: text(value?.modelId, 256), ...publicPlanModel({ ...value, thinkingLevels: value?.thinkingLevels ?? value?.efforts }) }
    if (method === 'apikey.resetModels') return { enabledModelIds: (Array.isArray(value?.enabledModelIds) ? value.enabledModelIds : []).filter(planModelId) }
    if (method === 'apikey.setToolsEnabled') return { toolsEnabled: value?.toolsEnabled === true, toolsRegistered: value?.toolsRegistered === true }
    if (method === 'apikey.setConsoleSession' || method === 'apikey.clearConsoleSession') return { hasConsoleSession: value?.hasConsoleSession === true }
    if (method === 'apikey.consoleLogin') return { signedIn: value?.signedIn === true, ...(value?.signedIn === true ? { hasConsoleSession: true } : {}),
      ...(value?.manual === true ? { manual: true } : {}),
      ...(typeof value?.consoleLoginUrl === 'string' && value.consoleLoginUrl ? { consoleLoginUrl: loginUrl(value.consoleLoginUrl) } : {}) }
  }
  if (method === 'provider.status') return { statuses: Object.fromEntries(PROVIDERS.map(p => {
    const s = value?.statuses?.[p.id]
    return [p.id, s ? { ...(typeof s.closed === 'boolean' && p.models !== false ? { closed: s.closed } : {}), accounts: { total: finite(s.accounts?.total), enabled: finite(s.accounts?.enabled) }, models: { total: finite(s.models?.total), disabled: finite(s.models?.disabled) } } : null]
  })) }
  // WorkBuddy：管理器已按白名单投影，这里做终界过滤（凭据、上游原文不外放）。
  if (WORKBUDDY_METHODS.has(method)) {
    const wbWindow = w => w && typeof w === 'object' ? {
      name: text(w.name, 80), used: finite(w.used), amount: finite(w.amount), limit: finite(w.limit), balance: finite(w.balance),
      display: text(w.display, 120), unit: text(w.unit, 40), resetsAt: text(w.resetsAt, 40), span: finite(w.span),
      runsOutAt: text(w.runsOutAt, 40), runsOut: finite(w.runsOut),
      aside: w.aside === true,
      estimate: w.estimate === true,
      models: Array.isArray(w.models) ? w.models.slice(0, 256).map(id => text(id, 256)).filter(Boolean) : [],
      notModels: Array.isArray(w.notModels) ? w.notModels.slice(0, 256).map(id => text(id, 256)).filter(Boolean) : [],
    } : null
    const wbModel = m => m && typeof m === 'object' ? {
      id: text(m.id, 256), name: text(m.name, 160), context: finite(m.context), output: finite(m.output),
      attachment: typeof m.attachment === 'boolean' ? m.attachment : null, reasoning: m.reasoning === true,
      efforts: Array.isArray(m.efforts) ? m.efforts.filter(e => typeof e === 'string').slice(0, 8) : [],
      free: m.free === true, enabled: m.enabled !== false, ...publicPlanModel({ ...m, thinkingLevels: m.efforts }),
      ...publicModelRate(m),
      // 模型负载：只认上游枚举，枚举外不投影（负载是「上游测过」的事实）。
      ...(typeof m.busyLevel === 'string' && WORKBUDDY_BUSY_LEVELS.includes(m.busyLevel) ? { busyLevel: m.busyLevel } : {}),
    } : null
    // 多账号：逐账号白名单投影（id/name/uid 是展示标识，token 类字段一律丢弃）。
    // 没有 id 的行不是账号（也不该占一行的名字），连带丢掉。
    const wbAccount = a => {
      const id = a && typeof a === 'object' ? text(a.id, 64) : ''
      if (!id) return null
      return {
        id, name: accountName(a.name, 80), uid: text(a.uid, 120),
        // 账号开关（缺省启用）：客户端据此渲染开关并显示「已停用」。
        enabled: a.enabled !== false,
        signedIn: a.signedIn === true, plan: text(a.plan, 160),
        signIn: text(a.signIn, 20) === 'renewed' ? 'renewed' : 'kept',
        windows: (Array.isArray(a.windows) ? a.windows : []).slice(0, 16).map(wbWindow).filter(Boolean),
        ...(a.balance && Number.isFinite(a.balance.total) ? { balance: { total: a.balance.total } } : {}),
        updatedAt: finite(a.updatedAt),
        error: typeof a.error === 'string' && workbuddyErrorCodes.has(a.error) ? a.error : '',
        // 免费额度已用尽、已自动转付费：与「读取失败」分开表达。
        ...(a.freeTierExhausted === true ? { freeTierExhausted: true } : {}),
        ...(Number.isSafeInteger(a.cooldownUntil) && a.cooldownUntil > Date.now() ? {
          cooldownUntil: a.cooldownUntil,
          cooldownKind: ['auth', 'server', 'quota', 'rate-limit', 'restricted', 'transport'].includes(a.cooldownKind) ? a.cooldownKind : 'rate-limit',
          cooldownReason: text(a.cooldownReason, 120),
        } : {}),
        ...(a.reloginRequired === true ? { reloginRequired: true } : {}),
        ...(a.restricted === true ? { restricted: true } : {}),
      }
    }
    if (method === 'workbuddy.snapshot') {
      const v = value && typeof value === 'object' ? value : {}
      // loginUrl 校验失败只丢地址，不让整次快照退化成通用失败。
      let safeLoginUrl = ''
      try { safeLoginUrl = typeof v.loginUrl === 'string' && v.loginUrl ? loginUrl(v.loginUrl) : '' } catch {}
      return {
        accounts: (Array.isArray(v.accounts) ? v.accounts : []).slice(0, 16).map(wbAccount).filter(Boolean),
        ...(typeof v.enabled === 'boolean' ? { enabled: v.enabled } : {}),
        ...(v.accountsEmptyConfirmed === true ? { accountsEmptyConfirmed: true } : {}),
        loginUrl: safeLoginUrl,
      }
    }
    if (method === 'workbuddy.login') return { id: text(value?.id, 64), signedIn: value?.signedIn === true, accountId: text(value?.accountId, 160), uid: text(value?.uid, 160) }
    if (method === 'workbuddy.logout') return { signedIn: value?.signedIn === true }
    if (method === 'workbuddy.setAccountEnabled' || method === 'workbuddy.updateAccount') return {
      id: text(value?.id, 64), enabled: value?.enabled === true,
      ...(value?.catalogChanged === true ? { catalogChanged: true } : {}),
      ...(method === 'workbuddy.updateAccount' && typeof value?.name === 'string' ? { name: accountName(value.name, 80) } : {}),
    }
    if (method === 'workbuddy.setEnabled') return { enabled: value?.enabled === true }
    if (method === 'workbuddy.checkin') return { outcome: workbuddyCheckinOutcomes.has(value?.outcome) ? value.outcome : 'failed', credit: finite(value?.credit), streak: finite(value?.streak), ...checkinEvidence(value) }
    if (method === 'workbuddy.models' || WORKBUDDY_MODEL_WRITES.includes(method)) return {
      models: (Array.isArray(value?.models) ? value.models : []).slice(0, 256).map(wbModel).filter(Boolean),
      source: value?.source === 'remote' ? 'remote' : value?.source === 'cached' ? 'cached' : 'fallback',
    }
  }
  if (MANAGED_METHODS.has(method)) {
    const mModel = m => m && typeof m === 'object' ? {
      id: text(m.id, 256), name: text(m.name, 160), context: finite(m.context), output: finite(m.output),
      ...(Number.isSafeInteger(m.maxInputLength) && m.maxInputLength > 0 && m.maxInputLength <= 10_000_000 ? { maxInputLength: m.maxInputLength } : {}),
      attachment: typeof m.attachment === 'boolean' ? m.attachment : null, reasoning: m.reasoning === true,
      efforts: Array.isArray(m.efforts) ? m.efforts.filter(e => typeof e === 'string').slice(0, 8) : [],
      free: m.free === true, enabled: m.enabled !== false, ...publicPlanModel({ ...m, thinkingLevels: m.efforts }),
      ...publicModelRate(m),
    } : null
    const consentFields = row => channelSpec(value?.provider)?.capabilities.dataPolicyConsent && typeof row?.dataPolicyAgreed === 'boolean'
      ? { dataPolicyAgreed: row.dataPolicyAgreed } : {}
    const mAccount = a => {
      const id = a && typeof a === 'object' ? text(a.id, 64) : ''
      if (!id) return null
      const route = projectRouteObservation(a.routeObservation)
      return {
        id, name: accountName(a.name, 80), uid: text(a.uid, 120), enabled: a.enabled !== false, ...consentFields(a),
        source: ['browser', 'sms', 'local', 'credential'].includes(a.source) ? a.source : 'browser',
        signedIn: a.signedIn === true, plan: text(a.plan, 120),
        balance: finite(a.balance), unit: text(a.unit, 24),
        windows: (Array.isArray(a.windows) ? a.windows : []).slice(0, 16).map(publicManagedWindow).filter(Boolean),
        updatedAt: finite(a.updatedAt),
        error: typeof a.error === 'string' && MANAGED_ERROR_CODES.has(a.error) ? a.error : '',
        ...(route ? { routeObservation: route } : {}),
      }
    }
    if (method === 'managed.snapshot') {
      const v = value && typeof value === 'object' ? value : {}
      let safeLoginUrl = ''
      try { safeLoginUrl = typeof v.loginUrl === 'string' && v.loginUrl ? loginUrl(v.loginUrl) : '' } catch {}
      return {
        provider: text(v.provider, 64),
        ...(typeof v.enabled === 'boolean' ? { enabled: v.enabled } : {}),
        registered: v.registered === true,
        authMethods: Array.isArray(v.authMethods) ? v.authMethods.filter(m => ['browser', 'sms', 'local', 'credential'].includes(m)) : ['browser'],
        credentialHint: text(v.credentialHint, 160),
        accounts: (Array.isArray(v.accounts) ? v.accounts : []).slice(0, 16).map(mAccount).filter(Boolean),
        loginUrl: safeLoginUrl,
      }
    }
    if (method === 'managed.login' || method === 'managed.importLocal' || method === 'managed.importCredential') {
      const challengeId = text(value?.challengeId, 64)
      return {
        provider: text(value?.provider, 64),
        id: text(value?.id, 64),
        signedIn: value?.signedIn === true,
        name: accountName(value?.name, 80),
        uid: text(value?.uid, 120),
        ...(typeof value?.accountEnabled === 'boolean' ? { accountEnabled: value.accountEnabled } : {}),
        ...(typeof value?.enabled === 'boolean' ? { enabled: value.enabled } : {}),
        ...(typeof value?.registered === 'boolean' ? { registered: value.registered } : {}),
        ...(challengeId ? {
          challengeId,
          ...(Number.isFinite(value?.expiresAt) ? { expiresAt: value.expiresAt } : {}),
          ...(Number.isFinite(value?.resendAfter) ? { resendAfter: value.resendAfter } : {}),
          ...(typeof value?.maskedPhone === 'string' ? { maskedPhone: text(value.maskedPhone, 20) } : {}),
        } : {}),
        ...(value?.source === 'sms' ? { source: 'sms' } : {}),
      }
    }
    if (method === 'managed.updateAccount') {
      return { provider: text(value?.provider, 64), id: text(value?.id, 64), name: accountName(value?.name, 80), enabled: value?.enabled !== false, ...consentFields(value) }
    }
    if (method === 'managed.logout') return { provider: text(value?.provider, 64), signedIn: value?.signedIn === true }
    if (method === 'managed.setEnabled') return { provider: text(value?.provider, 64), enabled: value?.enabled === true, registered: value?.registered === true }
    if (method === 'managed.routeStatus') {
      const accounts = (Array.isArray(value?.accounts) ? value.accounts : []).slice(0, 16).flatMap(row => {
        const accountId = text(row?.accountId, 64)
        if (!accountId) return []
        const routeObservation = projectRouteObservation(row.routeObservation)
        const phase = projectRoutePhase(row.phase)
        return [{ accountId, ...(routeObservation ? { routeObservation } : {}), ...(phase ? { phase } : {}) }]
      })
      return { accounts }
    }
    if (method === 'managed.routeCheck') {
      const route = projectRouteObservation(value?.routeObservation)
      return { accountId: text(value?.accountId, 64), ...(route ? { routeObservation: route } : {}) }
    }
    if (method === 'managed.relayFrame') return publicRelayFrame(value)
    if (method === 'managed.relayInput') return { ok: value?.ok === true }
    if (method === 'managed.checkin') {
      return { provider: text(value?.provider, 64), outcome: MANAGED_CHECKIN_OUTCOMES.has(value?.outcome) ? value.outcome : 'failed', credit: finite(value?.credit), streak: finite(value?.streak), ...(value?.actionRequired === true ? { actionRequired: true } : {}), ...(value?.rejected === true ? { rejected: true } : {}), ...checkinEvidence(value) }
    }
    if (method === 'managed.claimRewards' || method === 'managed.completeTasks') {
      return {
        provider: text(value?.provider, 64),
        kind: MANAGED_TASK_OUTCOMES.has(value?.kind) ? value.kind : 'failed',
        claimed: finite(value?.claimed), completed: finite(value?.completed), points: finite(value?.points),
      }
    }
    if (method === 'managed.models' || method === 'managed.refreshModels' || MANAGED_MODEL_WRITES.includes(method)) {
      return {
        provider: text(value?.provider, 64),
        models: (Array.isArray(value?.models) ? value.models : []).slice(0, 256).map(mModel).filter(Boolean),
        ...(channelSpec(value?.provider)?.capabilities.dataPolicyConsent && Array.isArray(value.policyBlocked) ? {
          policyBlocked: value.policyBlocked.filter(id => typeof id === 'string' && id.startsWith(value.provider + '-') &&
            /^[0-9a-f]{8}$/.test(id.slice(value.provider.length + 1))).slice(0, 16),
        } : {}),
        source: value?.source === 'remote' ? 'remote' : value?.source === 'cached' ? 'cached' : 'fallback',
      }
    }
  }
  if (AUTOMATION_METHODS.has(method)) {
    if (method === 'automation.status' || method === 'automation.setConfig') return publicAutomationStatus(value)
    if (method === 'automation.run' || method === 'automation.query') {
      const outcomes = value?.mode !== 'checkin' ? MANAGED_TASK_OUTCOMES
        : method === 'automation.query' ? MANAGED_CHECKIN_QUERY_OUTCOMES : MANAGED_CHECKIN_OUTCOMES
      return {
        provider: text(value?.provider, 64),
        mode: ['checkin', 'completeTasks'].includes(value?.mode) ? value.mode : 'claimRewards',
        results: (Array.isArray(value?.results) ? value.results : []).slice(0, 32).map(row => ({
          accountId: text(row?.accountId, 64),
          nickname: accountName(row?.nickname, 80),
          repeated: row?.repeated === true,
          ...(method === 'automation.query' ? { verified: row?.verified === true } : {}),
          ...(method === 'automation.query' && value?.mode === 'checkin' && row?.queryFailed === true ? { queryFailed: true } : {}),
          outcome: {
            kind: outcomes.has(row?.outcome?.kind) ? row.outcome.kind : 'failed',
            ...(value?.mode === 'checkin' ? checkinEvidence(row?.outcome) : {}),
            ...(value?.mode === 'checkin' && Number.isFinite(row?.outcome?.credit) ? { credit: row.outcome.credit } : {}),
            ...(value?.mode === 'checkin' && Number.isFinite(row?.outcome?.streak) ? { streak: row.outcome.streak } : {}),
            ...(finite(row?.outcome?.claimed) !== null ? { claimed: row.outcome.claimed } : {}),
            ...(finite(row?.outcome?.completed) !== null ? { completed: row.outcome.completed } : {}),
            ...(finite(row?.outcome?.points) !== null ? { points: row.outcome.points } : {}),
          },
        })),
      }
    }
  }
  if (method === 'extensions.test') return {
    provider: text(value?.provider, 64),
    capability: value?.capability === 'fetch' ? 'fetch' : 'search',
    ok: value?.ok === true,
    ...(Number.isSafeInteger(value?.count) && value.count >= 0 ? { count: value.count } : {}),
    ...(typeof value?.message === 'string' ? { message: text(value.message, 200) } : {}),
  }
  if (method === 'extensions.testDecision') return {
    provider: text(value?.provider, 64),
    model: text(value?.model, 160),
    ok: value?.ok === true,
    ...(value?.answers && typeof value.answers === 'object' && !Array.isArray(value.answers) ? { answers: value.answers } : {}),
    ...(value?.usage && typeof value.usage === 'object' && !Array.isArray(value.usage) ? { usage: value.usage } : {}),
    ...(Number.isFinite(value?.latencyMs) && value.latencyMs >= 0 ? { latencyMs: value.latencyMs } : {}),
    ...(typeof value?.message === 'string' ? { message: text(value.message, 200) } : {}),
  }
  if (method === 'extensions.setWebProvider') return {
    provider: text(value?.provider, 64),
    capability: value?.capability === 'fetch' ? 'fetch' : 'search',
    ok: value?.ok === true,
  }
  if (method === 'relay.start') return { url: publicRelayFrame(value).url, provider: 'direct', relaySession: relayId(value?.relaySession) }
  if (method === 'relay.frame') return publicRelayFrame(value)
  if (method === 'relay.input' || method === 'relay.cancel') return { ok: value?.ok === true }
  // 模型参数：只放行这三项数值/字符串，其余一律丢弃（不把上游结构透出去）。
  if (method === 'model.params' || method === 'model.setParams') return { provider: text(value?.provider, 64), params: Object.fromEntries(Object.entries(value?.params ?? {})
    .filter(([id, entry]) => typeof id === 'string' && id.length <= 256 && entry && typeof entry === 'object' && !Array.isArray(entry))
    .map(([id, entry]) => [id, {
      ...(finite(entry.contextWindow) !== null ? { contextWindow: entry.contextWindow } : {}),
      // ⚠️ 不再投影 temperature：后端 setModelParams 与客户端 paramsFrom 都不认它，
      // 发出去只会让人误以为已支持（读写都不会生效）。
      ...(finite(entry.maxTokens) !== null ? { maxTokens: entry.maxTokens } : {}),
      ...(typeof entry.reasoningEffort === 'string' && entry.reasoningEffort ? { reasoningEffort: text(entry.reasoningEffort, 40) } : {}),
      ...(typeof entry.supportsImage === 'boolean' ? { supportsImage: entry.supportsImage } : {}),
      ...(typeof entry.maxMode === 'boolean' ? { maxMode: entry.maxMode } : {}),
    }])) }
  if (method === 'model.list') return { ...publicCatalogStatus(value), models: (value?.models ?? []).map(m => modelWire({ ...m, rate: m.rateBadge ?? m.rate })) }
  if (['model.setDisabled', 'model.setAllDisabled', 'model.resetDefaults'].includes(method)) {
    const provider = text(value?.provider, 64)
    const disabled = value?.disabledModels?.[provider]
    return {
      provider,
      disabledModels: disabled && typeof disabled === 'object' && !Array.isArray(disabled)
        ? Object.fromEntries(Object.entries(disabled).filter(([id, flag]) => typeof id === 'string' && id.length <= 256 && typeof flag === 'boolean'))
        : {},
    }
  }
  if (method === 'model.clearDead') return {
    provider: text(value?.provider, 64),
    deadModels: (Array.isArray(value?.deadModels) ? value.deadModels : []).filter(id => typeof id === 'string' && id.length <= 256).slice(0, 512),
  }
  if (method === 'credits.balances') return { accounts: (value?.accounts ?? []).map(a => ({ accountId: a.accountId, nickname: accountName(a.nickname, 80), updatedAt: finite(a.updatedAt),
    balance: a.balance ? { total: finite(a.balance.total), packages: (a.balance.packages ?? []).map(p => ({
      name: text(p.name), remaining: finite(p.remaining), unit: text(p.unit, 20),
      expiresAt: finite(p.deductionEndTime ?? p.expiresAt), active: p.active !== false,
      ...(p.unlimited === true ? { unlimited: true } : {}),
    })) } : null,
    ...(a.error ? { error: '余额读取失败' } : {}),
  })) }
  if (method === 'credits.claimAll') return { results: (value?.results ?? []).map(r => ({ accountId: r.accountId, nickname: accountName(r.nickname, 80), outcome: { kind: r.outcome?.planIneligible === true ? 'ineligible' : ['claimed','already-claimed','inactive','ineligible','failed','pending'].includes(r.outcome?.kind) ? r.outcome.kind : 'failed', actionRequired: r.outcome?.actionRequired === true, credit: finite(r.outcome?.credit), ...checkinEvidence(r.outcome),
    ...(Array.isArray(r.outcome?.grants) ? { grants: r.outcome.grants.filter(g => Number.isFinite(g?.amount) && g.amount > 0 && Number.isFinite(g?.expiresAtMs) && g.expiresAtMs > 0).slice(0, 32).map(g => ({ amount: g.amount, expiresAtMs: g.expiresAtMs })) } : {}) } })) }
  // 目录刷新结果：只回「拉了多少条 + 是不是真拉到了」。
  // source 只认白名单里的两个值，未知值一律按离线兜底（宁可说没拉到，也不谎报远端）。
  if (method === 'model.refresh') return { count: finite(value?.count), source: 'fallback', ...publicCatalogStatus(value) }
  if (method === 'onboarding.claim' || method === 'onboarding.status') return { ...(value?.outcome === 'pending' ? { outcome: 'pending' } : {}), earned: finite(value?.earned), total: finite(value?.total), claimed: (value?.claimed ?? []).map(c => ({ key: text(c.key), title: text(c.title), points: finite(c.points) })), skipped: (value?.skipped ?? []).map(v => text(v)) }
  return null
}
