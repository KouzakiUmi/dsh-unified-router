import { modelTokenValue, normalizePlanParams, PLAN_EFFORTS } from "./sensenova-params.js"
import { accountWire, modelWire, wireJson, wireRate, projectRouteObservation, projectRoutePhase, checkinPendingReason, WORKBUDDY_BUSY_LEVELS, publicLoginUserCode, safePublicErrorMessage } from './channel-contract.js'
import { guardedRpc, sharedTransport, loginUrl, PROVIDERS, PLAN_PROVIDER_ID, PLAN_METHODS, WORKBUDDY_METHODS, WORKBUDDY_PROVIDER_ID, APIKEY_PROVIDER_IDS, APIKEY_METHODS, MANAGED_PROVIDER_IDS, MANAGED_METHODS, AUTOMATION_METHODS, ALL_PROVIDER_IDS } from './rpc.js'
import { createSenseNovaManager } from './sensenova.js'
import { projectSenseNovaQuota } from './sensenova-quota.js'
import { createWorkBuddyManager } from './workbuddy.js'
import { WORKBUDDY_MODEL_WRITES } from './workbuddy-models.js'
import { MANAGED_ERROR_CODES, MANAGED_CHECKIN_OUTCOMES, MANAGED_CHECKIN_QUERY_OUTCOMES, MANAGED_TASK_OUTCOMES, createManagedChannelManager, publicManagedWindow } from './managed-channel.js'
import { MANAGED_MODEL_WRITES } from './managed-models.js'
import { loadManagedProvider } from './managed-providers/load.js'
import { createAutomationSettings } from './automation-settings.js'
import { migrateProviderSwitches } from './provider-switch-migration.js'
import { createQuotaAccountOrder, quotaPriorityProviders } from './quota-priority.js'
import { createBalanceRouting } from './low-balance.js'
import { createQuotaCallAccounts } from './quota-call-account.js'
import { createAutoTasks } from './auto-tasks.js'
import { installCotLoopGuard } from './cot-loop-guard/index.js'
import { createSettingsSnapshots } from './settings-snapshots.js'
import { CHANNEL_SPECS, GLOBAL_METHODS, MEDIA_PROVIDER_MODALITIES, REGISTERED_CHANNEL_SPECS, RETIRED_CHANNEL_IDS, catalogsChangedBy, channelSpec, clientMethodSets, familyOwnerOf, providersWithCapability, settingsChannelForRoute, writeMethodsOf } from './channel-specs.js'
import { pruneRetiredChannels } from './retired-channels.js'
import { projectApiKeyQuota, projectApiKeyRateLimit } from './apikey-quota-projection.js'
import { dirname, join } from 'node:path'
import { createDailyCheckin } from './daily-checkin.js'
import { createQuotaReporter } from './quota-reporter.js'
import { quotaSnapshotKey } from './quota-channel-state.js'
import { liveMediaProviders, publicAutomationStatus, publicCheckinStatus, settingsCheckinAdapters, settingsTaskAdapters, settingsResources, settingsResourceKey, settingsSnapshotFile, updateSettingsSnapshots } from './settings-providers.js'
import { rateBadgeFromRow } from './rate-badge.js'
import { registerGoQuota } from './go-quota.js'
import { startRelay, createRelayManager, publicRelayFrame, relayId } from './relay-manager.js'
import { startRaccoonRelayLogin } from './raccoon-relay-login.js'
import { registerMediaProvider, listMediaProviders } from './media-registry.js'
import { listImageProviders, registerImageProvider } from './image-registry.js'
import { createMediaIntentStore } from './media-intent-store.js'
import { createMediaTaskStore } from './media-task-store.js'
import { createMediaBindings } from './media-bindings.js'
import { createMediaSpeechController } from './media-speech.js'
import { registerMediaFileRoute } from './media-file-route.js'
import { createExtensionsHost } from './extensions-host.js'
export const name = 'dsh-unified-router'
const finite = value => Number.isFinite(value) ? value : null
const text = (value, max = 160) => typeof value === 'string' ? value.slice(0, max) : ''
// 账号备注与后台同口径按 Unicode 码点限长，避免 emoji 在公开投影处再被截短。
const accountName = (value, max = 80) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : ''
// 公开入口与内部 guardedRpc 不共用权限：后者还服务宿主调度器。quota.account 是独立的会话只读接口。
const publicMethods = new Set(['quota.account', ...Object.values(clientMethodSets()).flatMap(set => [...set])])
const protectedMethods = new Set([
  ...CHANNEL_SPECS.filter(spec => spec.registered !== false).flatMap(writeMethodsOf),
  ...GLOBAL_METHODS.filter(method => method !== 'settings.snapshot' && method !== 'automation.status'),
  // 保留既有读权限：这些直接读取可能续期 / 注册 / 更新目录；调用账号则是会话私有信息。
  'plan.snapshot', 'workbuddy.snapshot', 'managed.snapshot', 'managed.models', 'quota.account',
  'managed.relayFrame', 'managed.relayInput',
])
const needsRequestProtection = (method, payload) => protectedMethods.has(method)
  || (method === 'apikey.snapshot' && payload?.snapshot !== true)
  // WorkBuddy 的实时目录会经 vendor hook 续期并写回凭据；只有宿主快照读取免门禁。
  || (method === 'workbuddy.models' && payload?.snapshot !== true)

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
const safeInputNotice = error => {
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
function sameOriginRequest(request) {
  const origin = request.headers.get('origin')
  if (!origin) return true
  if (origin === 'null') return false
  try {
    const host = request.headers.get('host') || new URL(request.url).host
    return new URL(origin).host === host
  } catch { return false }
}
function publicPlanModel(value) {
  const { compat: _legacyCompat, ...params } = normalizePlanParams(value?.params)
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
    ...(keepLegacy ? { maxTokensOverride: legacyMaxTokens } : {}),
    thinkingLevels: Array.isArray(value?.thinkingLevels) ? PLAN_EFFORTS.filter(level => value.thinkingLevels.includes(level)) : [],
    ...(Array.isArray(value?.contextOptions) ? { contextOptions: value.contextOptions.filter(modelTokenValue).slice(0, 16) } : {}),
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

export function apply(ctx, config = {}, testDeps = {}) {
  let rereadGoQuota = null
  registerGoQuota(ctx, { snapshotFile: testDeps.snapshotFile, onPublisherReady: read => { rereadGoQuota = read } })
  // 读图工具（`image_read`）：**用依赖注入声明 tools / attachments**，由 Cordis 在
  // 服务就绪时回调。⛔ 不要用 `ctx.get('tools')` 之类的被动取法 —— `ctx.inject`
  // 只把列出的服务注进回调参数，手动 get 会一直拿到 undefined，工具静默注册不上
  //（本实现曾因此「只做了一半」）。codex-connect 的 view_image 用的是同一模式。
  if (typeof ctx?.inject === 'function') {
    try {
      // ⚠️ 返回值必须被持有：Cordis 的 inject 返回 fiber，不保存就会被回收，
      // 回调可能根本不执行（本实现第二次踩到）。
      // 全局图像开关在 apply 后半段才创建（const，TDZ）：这里用可变引用，
      // 工具执行时再读，避免注册期取值。
      let imageSettingsRef = null
      ctx.__unifiedRouterImageSettingsRef = { get: () => imageSettingsRef, set: value => { imageSettingsRef = value } }
      ctx.__unifiedRouterImageReadFiber = ctx.inject(['tools', 'attachments'], toolCtx => {
        let release
        let releaseGenerate
        let disposed = false
        void (async () => {
          try {
            const [{ registerImageReadTool, registerUnifiedImageTool }, { defineTool }] = await Promise.all([
              import('./image-tools.js'),
              testDeps.loadToolsRuntime?.() ?? import('@deepseek-ai/dsh-tools'),
            ])
            if (disposed || typeof toolCtx?.tools?.register !== 'function' || !toolCtx?.attachments) return
            release = registerImageReadTool({
              tools: toolCtx.tools, attachments: toolCtx.attachments, defineTool,
              limits: toolCtx.attachments.imageLimits,
              isEnabled: () => imageSettingsRef?.isImageGenerationEnabled?.() === true,
            })
            // 统一的生图工具：所有会生图的渠道共用这一个（模型按启用状态动态枚举）。
            releaseGenerate = registerUnifiedImageTool({
              tools: toolCtx.tools, attachments: toolCtx.attachments, defineTool,
              isEnabled: () => imageSettingsRef?.isImageGenerationEnabled?.() === true,
            })
          } catch (error) {
            // 写文件诊断：主进程的 console 不进 ~/.dsh/logs，只能自己落盘。
            const dir = process.env.TEMP ?? process.env.TMP ?? '/tmp'
            void import('node:fs/promises')
              .then(fs => fs.appendFile(`${dir}/unified-router-image-read.log`,
                `${new Date().toISOString()} image_read 注册失败:
${String(error?.stack ?? error)}

`))
              .catch(() => {})
          }
        })()
        return () => { disposed = true; release?.(); releaseGenerate?.() }
      })
    } catch { /* 不支持 inject 的精简宿主直接跳过 */ }
  }
  ctx.inject(['connection', 'credentials', 'llm'], host => {
    let channelRpc = null
    const relays = createRelayManager()
    let loginScope
    let active = true
    // ⚠️ **后端就绪要等，不要直接抛**（真实缺陷，用户报障「每次点开设置都是未识别/无账号，
    // 必须手动刷新」）：独立后端是 `import('./backend.js')` + `mountBackend()` 异步挂载的，
    // 设置页往往比它先挂载完成。旧实现在 channelRpc 还是 null 时**立刻抛
    // 「渠道后端未就绪」**，于是首屏那批 RPC 全失败 —— 界面显示空账号/未知状态，
    // 等用户去点刷新时后端早就 ready 了，看起来就像「必须手动刷新」。
    // 现在把它变成一个「就绪信号」：请求先 await，最多等 BACKEND_READY_TIMEOUT_MS。
    let markReady = () => {}
    const ready = new Promise(resolve => { markReady = resolve })
    const BACKEND_READY_TIMEOUT_MS = 15_000
    const plan = createSenseNovaManager(host, config.sensenova ?? {}, testDeps.sensenova)
    const snapshotFile = testDeps.snapshotFile ?? settingsSnapshotFile(host)
    const quotaCalls = createQuotaCallAccounts(new Set([
      'workbuddy', ...MANAGED_PROVIDER_IDS, ...(config.backend === 'standalone' ? PROVIDERS.map(row => row.id) : []),
    ]))
    // 分渠道默认输出上限：只在上游缺输出规格时生效（设置页「默认输出上限」）。
    // 箭头函数体延迟求值，调用方（各渠道管理器）在请求期才读，届时 automationSettings 已初始化。
    const defaultMaxOutputFor = id => automationSettings.defaultMaxOutputFor(id)
    // 会话使用推理路由，选号与额度查询使用设置渠道。外部同名路由不参与本插件的记账。
    const offQuotaStream = host.on?.('llm/stream', (options, next) => {
      const provider = settingsChannelForRoute(options?.provider)
      return provider ? quotaCalls.track({ ...options, provider }, next) : next()
    }, { global: true })
    host.effect(() => () => { offQuotaStream?.(); quotaCalls.clear() })
    const workbuddy = createWorkBuddyManager(host, { ...config.workbuddy,
      stateFile: join(dirname(snapshotFile), 'workbuddy-state.json'),
      modelSettingsFile: join(dirname(snapshotFile), 'workbuddy-models.json'),
      catalogFile: join(dirname(snapshotFile), 'workbuddy-catalog.json'),
      defaultMaxOutput: defaultMaxOutputFor,
    }, {
      noteQuotaAccount: quotaCalls.note, quotaAccountOrder: (...args) => quotaAccountOrder(...args),
      // 账号绑定媒体（P2-0 骨架）：实例级登记 / 释放回调与模态闸门，与 API Key 渠道同形。
      // 闸门经 mediaEnabled 统一校验：WorkBuddy 未声明 capabilities.media，即使磁盘上的旧 / 迁移配置
      // 预置了分渠道许可，闸门也恒关 —— 不读凭据、不拉目录、不发请求。
      // 图像没有分渠道许可字段，打开图像位之前同样保持关闭。
      registerMediaProvider: entry => registerMediaProvider(entry),
      registerImageProvider: entry => registerImageProvider(entry),
      isMediaEnabled: modality => modality === 'video' && mediaEnabled(WORKBUDDY_PROVIDER_ID, 'video'),
      // 登记 / 释放后让自动化快照失效，有效媒体名单才反映已挂载状态（统一入口；名单与快照在本函数
      // 稍后创建，须用箭头函数延迟求值：这里直接写函数名会在装配期触发 TDZ）。
      onMediaChanged: () => mediaProvidersChanged(),
    })
    const readCredential = async ref => {
      const service = host.get?.('credentials')
      if (!service || typeof service.resolve !== 'function') return null
      try {
        const raw = (await service.resolve(ref))?.value
        return typeof raw === 'string' && raw.trim() ? raw.trim() : null
      } catch { return null }
    }
    // API Key 与自管渠道的实现延迟加载。测试可以注入函数或按 id 索引的规格。
    const apikeyResolveSpec = providers => {
      if (typeof providers === 'function') return providers
      if (providers && typeof providers === 'object') {
        return id => typeof providers.apikeyProvider === 'function' ? providers.apikeyProvider(id) : (providers.APIKEY_PROVIDERS ?? providers)[id]
      }
      return () => undefined
    }
    const injectedSpecs = apikeyResolveSpec(testDeps.apiKeyProviders)
    let snapshots
    const quotaProviders = quotaPriorityProviders(config.backend === 'standalone')
    const order = createQuotaAccountOrder({
      read: key => snapshots?.peek(key),
      // 智能选号模式（manual / free / expiring / sticky）：不在名单内的渠道恒为 manual。
      mode: provider => quotaProviders.includes(provider) ? automationSettings.routingMode() : 'manual',
      // 粘滞记录来自 llm/stream 全局 track 的 note（最近前台实际服务账号）。
      lastAccount: (provider, modelId) => quotaCalls.lastFor(provider, modelId),
    })
    // 独立于智能选号模式：即使按手动顺序，也在第一次发送前避开已知低余额账号。
    const { quotaAccountOrder, lowBalanceAccount, hasSufficientBalance, readBalance } = createBalanceRouting({
      order, read: key => snapshots?.peek(key), enabled: () => automationSettings.isLowBalanceRotationEnabled(),
    })
    const unifiedModelProviders = config.backend === 'standalone' ? providersWithCapability('unifiedModels') : []
    // pack 后端里**规格声明了媒体能力位**的渠道（能力驱动，不按渠道名分支）。这样的渠道当前为空
    //（探针前能力位保持关闭），因此下方的 pack 媒体闸门恒为 false：条目可以注册，但不可用、不读凭据。
    const mediaCapabilityOf = typeof testDeps.mediaCapabilityOf === 'function' ? testDeps.mediaCapabilityOf : undefined
    const mediaPackProviders = () => REGISTERED_CHANNEL_SPECS
      .filter(spec => spec.kind === 'pack' && MEDIA_PROVIDER_MODALITIES.some(modality => (mediaCapabilityOf ? mediaCapabilityOf(spec.id) : spec.capabilities.media)?.[modality] === true))
      .map(spec => spec.id)
    const createLazyApiKeyManager = id => {
      let manager = null
      let loading = null
      let disposed = false
      const load = () => {
        if (manager) return Promise.resolve(manager)
        if (disposed) throw new Error('请求已结束')
        if (loading) return loading
        loading = (async () => {
          const spec = injectedSpecs(id) ?? await import('./apikey-providers.js').then(m => m.apikeyProvider?.(id) ?? m.APIKEY_PROVIDERS?.[id], () => undefined)
          if (!spec) throw new Error('不支持此渠道')
          const factory = testDeps.createApiKeyManager ?? await import('./apikey-channel.js').then(m => m.createApiKeyManager, () => undefined)
          if (typeof factory !== 'function') throw new Error('API Key 渠道模块未就绪')
          const created = await factory(host, spec, {
            stateFile: join(dirname(snapshotFile), `${id}-state.json`),
            catalogFile: join(dirname(snapshotFile), `${id}-catalog.json`),
            modelSettingsFile: join(dirname(snapshotFile), `${id}-models.json`),
            mediaCatalogFile: join(dirname(snapshotFile), `${id}-media-catalog.json`),
            defaultMaxOutput: defaultMaxOutputFor,
            onRateLimit: hit => snapshots?.changed(settingsResourceKey('apikey.snapshot', id), previous => ({ ...previous, rateLimit: hit })),
            // 实例级媒体注册 / 释放回调与模态闸门（全局硬闸 × 渠道显式许可）。
            registerMediaProvider: entry => registerMediaProvider(entry),
            isMediaEnabled: modality => mediaEnabled(id, modality),
            // 媒体绑定注入 legacy 工具（云知声 TTS 产物附件化）；绑定存储在本实例装配处创建。
            createMediaBinding: input => mediaBindings.create(input),
            mediaBindingsDir: mediaStateDir,
            // 媒体 provider 注册 / 释放 / 换 Key 重建后：刷新宿主语音 roster，并让 automation 快照
            // 失效（有效媒体名单 = 已注册，是动态的，下一轮采集会重新读注册表）。
            onMediaChanged: () => { mediaProvidersChanged(); void mediaSpeech.refresh().catch(() => {}) },
          })
          if (disposed) { created?.dispose?.(); throw new Error('请求已结束') }
          manager = created
          return created
        })().catch(error => { loading = null; throw error })
        return loading
      }
      return {
        call: (method, payload, signal) => load().then(loaded => loaded.call(method, payload, signal)),
        // 内部快照不带 provider：投影需要它，这里按本包装器的白名单 id 注入，
        // RPC 路由与设置快照采集两条路径都拿到同一形状。
        collectSnapshot: signal => load().then(loaded => loaded.collectSnapshot(signal)).then(snapshot => ({ ...snapshot, provider: id })),
        async invalidate() {
          const loaded = loading ? await loading.catch(() => null) : manager
          await loaded?.invalidate?.()
        },
        dispose() {
          if (disposed) return
          disposed = true
          // 未完成的工厂由 load() 在交接时释放；这里仅拥有已交接的实例。
          manager?.dispose?.()
          manager = null
        },
      }
    }
    // 每渠道一个懒包装器；方法 + payload.provider 两层路由，未知渠道在
    // guardedRpc 已先拒，这里是兜底（规格表缺失时同样报「不支持此渠道」）。
    const apikeyManagers = new Map(APIKEY_PROVIDER_IDS.map(id => [id, createLazyApiKeyManager(id)]))
    const apikeyRouter = {
      get(provider) {
        return apikeyManagers.get(provider) ?? { call: () => { throw new Error('不支持此渠道') } }
      },
      async invalidate() { await Promise.all([...apikeyManagers.values()].map(entry => entry.invalidate())) },
      dispose() { for (const entry of apikeyManagers.values()) entry.dispose() },
    }
    // 快照必须经 collectSnapshot 收集（契约 §管理器）；写方法走 manager.call。
    const apikeyManagerShim = {
      call: (method, payload, signal) => method === 'apikey.snapshot' && payload?.localOnly !== true
        ? apikeyRouter.get(payload?.provider).collectSnapshot(signal)
        : apikeyRouter.get(payload?.provider).call(method, payload, signal),
    }
    // 自管多账号渠道懒装配：按 MANAGED_PROVIDER_IDS（或测试注入）统一管理。
    const injectedManagedSpecs = apikeyResolveSpec(testDeps.managedProviders)
    const managedIds = Array.isArray(testDeps.managedProviderIds)
      ? MANAGED_PROVIDER_IDS.filter(id => testDeps.managedProviderIds.includes(id)) : MANAGED_PROVIDER_IDS
    const createLazyManagedManager = id => {
      let manager = null
      let loading = null
      let disposed = false
      let cachedSpec = injectedManagedSpecs(id)
      const load = () => {
        if (manager) return Promise.resolve(manager)
        if (disposed) throw new Error('请求已结束')
        if (loading) return loading
        loading = (async () => {
          const spec = cachedSpec ?? await loadManagedProvider(id)
          if (!spec) throw new Error('不支持此渠道')
          if (disposed) throw new Error('请求已结束')
          cachedSpec = spec
          const factory = testDeps.createManagedManager ?? createManagedChannelManager
          const created = await factory(host, spec, {
            relays,
            stateFile: join(dirname(snapshotFile), `${id}-state.json`),
            catalogFile: join(dirname(snapshotFile), `${id}-catalog.json`),
            modelSettingsFile: join(dirname(snapshotFile), `${id}-models.json`),
            quotaAccountOrder,
            defaultMaxOutput: defaultMaxOutputFor,
            noteQuotaAccount: quotaCalls.note,
            lowBalanceAccount,
            async onCheckinReceipt(accountId, receipt) {
              if (!active || !await checkin.observeReceipt(id, accountId, receipt)) return
              // 并行采集的旧签到快照可能已读过旧账本。强制失效并等它用新票据重读；
              // 这里只读本机签到状态，绝不重新采集钱包或调用上游核实接口。
              await snapshots.changed(checkinKey)
              await snapshots.refresh([checkinKey])
            },
            // 「自动避开有问题路由」：渠道声明 blockedRoute 时按此开关跳过受限账号。
            avoidRestrictedRoute: managedId => automationSettings.isAvoidRestrictedRoutesEnabled(managedId),
          })
          if (disposed) { created?.dispose?.(); throw new Error('请求已结束') }
          manager = created
          return created
        })().catch(error => { loading = null; throw error })
        return loading
      }
      // 调度器在首次装配前建立；名单只决定是否挂入口，实际提交还须管理器有对应实现。
      const checkinSupported = method => cachedSpec ? typeof cachedSpec[method] === 'function' : channelSpec(id)?.claim === true
      return {
        id,
        get supportsCheckin() { return checkinSupported('checkin') },
        get supportsCheckinStatus() { return checkinSupported('checkinStatus') },
        get checkinResetHour() { return cachedSpec?.checkinResetHour ?? 0 },
        get checkinRequiresBusinessDate() { return cachedSpec?.checkinRequiresBusinessDate === true },
        get supportsClaimRewards() { return typeof cachedSpec?.claimRewards === 'function' },
        get supportsRewardStatus() { return typeof cachedSpec?.rewardStatus === 'function' },
        get supportsCompleteTasks() { return typeof cachedSpec?.completeTasks === 'function' },
        get taskResetHour() { return cachedSpec?.taskResetHour ?? 0 },
        get taskDoneScope() { return cachedSpec?.taskDoneScope },
        call: (method, payload, signal) => load().then(loaded => loaded.call(method, payload, signal)),
        collectSnapshot: signal => load().then(loaded => loaded.collectSnapshot(signal)),
        listAccounts: signal => load().then(loaded => loaded.listAccounts(signal)),
        getLoginState: session => manager?.getLoginState?.(session) ?? {},
        async invalidate() {
          const loaded = loading ? await loading.catch(() => null) : manager
          await loaded?.invalidate?.()
        },
        dispose() {
          if (disposed) return
          disposed = true
          // 未完成的工厂由 load() 在交接时释放；这里仅拥有已交接的实例。
          manager?.dispose?.()
          manager = null
        },
      }
    }
    const managedManagers = new Map(managedIds.map(id => [id, createLazyManagedManager(id)]))
    // 一次性迁移（不阻塞启动）：0.8.6 新增的「模型提供方」开关对老安装缺键，
    // 按关闭处理会让升级用户的渠道全部消失。这里把「有账号且从未显式设置过」的
    // 渠道恢复成启用，并落一个标记只跑一次（新装没有账号，不会被误开）。
    if (testDeps.providerSwitchMigration !== false) void migrateProviderSwitches({
      markerFile: join(dirname(snapshotFile), 'provider-switch-migration.json'),
      candidates: [
        ...managedIds.filter(id => {
          const caps = channelSpec(id)?.capabilities
          // 此前仅为签到绑定的账号不等于用户同意将对话交给它推理或消费积分。
          return caps?.models !== false && !caps?.requireExplicitModelEnable
        }).map(id => ({
          id,
          stateFile: join(dirname(snapshotFile), `${id}-state.json`),
          hasAccounts: async () => {
            const entry = managedManagers.get(id)
            if (typeof entry?.listAccounts !== 'function') return false
            const rows = await entry.listAccounts()
            return Array.isArray(rows) && rows.length > 0
          },
          enable: () => managedManagers.get(id).call('managed.setEnabled', { provider: id, enabled: true }),
        })),
        {
          id: 'workbuddy',
          stateFile: join(dirname(snapshotFile), 'workbuddy-state.json'),
          hasAccounts: async () => {
            if (typeof workbuddy.listCheckinAccounts !== 'function') return false
            const rows = await workbuddy.listCheckinAccounts(undefined, { strict: true })
            return Array.isArray(rows) && rows.length > 0
          },
          enable: () => workbuddy.call('workbuddy.setEnabled', { provider: 'workbuddy', enabled: true }),
        },
      ],
      log: message => host.logger?.warn?.(message),
    }).catch(() => {})

    const managedRouter = {
      get(provider) {
        return managedManagers.get(provider) ?? { call: () => { throw new Error('不支持此渠道') } }
      },
      async invalidate(provider) {
        if (provider) await managedManagers.get(provider)?.invalidate?.()
        else await Promise.all([...managedManagers.values()].map(entry => entry.invalidate()))
      },
      dispose() { for (const entry of managedManagers.values()) entry.dispose() },
    }
    const managedManagerShim = {
      call: (method, payload, signal) => method === 'managed.snapshot' && payload?.localOnly !== true
        ? managedRouter.get(payload?.provider).collectSnapshot(signal)
        : managedRouter.get(payload?.provider).call(method, payload, signal),
    }
    let automationService = null
    const automationShim = {
      call: (method, payload, signal) => {
        if (!automationService) throw new Error('自动化服务未就绪')
        return automationService.call(method, payload, signal)
      },
    }
    const managers = new Map([
      ...[...PLAN_METHODS].map(method => [method, plan]),
      ...[...WORKBUDDY_METHODS].map(method => [method, workbuddy]),
      ...[...APIKEY_METHODS].map(method => [method, apikeyManagerShim]),
      ...[...MANAGED_METHODS].map(method => [method, managedManagerShim]),
      ...[...AUTOMATION_METHODS].map(method => [method, automationShim]),
    ])
    const dispatch = async (method, payload, signal) => {
      const manager = managers.get(method)
      let result
      if (manager) result = { ok: true, value: await manager.call(method, payload, signal) }
      else {
        if (!channelRpc) {
          let timeout
          try {
            await Promise.race([ready, new Promise(resolve => { timeout = setTimeout(resolve, BACKEND_READY_TIMEOUT_MS); timeout.unref?.() })])
          } finally { clearTimeout(timeout) }
        }
        signal?.throwIfAborted()
        if (!channelRpc) throw new Error('渠道后端未就绪')
        result = await channelRpc(method, payload, signal)
      }
      // 仅在底层实际删除成功后清理；不依赖 publicResult 的缺省 signedIn:false，
      // 不按 UID/昵称越权匹配。即使请求方此刻离开，已提交的本地清理也要收尾。
      const removed = method === 'account.delete' ||
        ((method === 'managed.logout' || method === 'workbuddy.logout') && result?.value?.signedIn === false)
      if (removed && result?.ok === true && typeof payload.accountId === 'string' && payload.accountId) {
        await Promise.all([checkin.forgetAccount(payload.provider, payload.accountId), autoTasks.forgetAccount(payload.provider, payload.accountId)])
        await Promise.all([snapshots.changed(checkinKey), snapshots.changed(automationKey)])
        await snapshots.refresh([checkinKey, automationKey])
      }
      return result
    }
    const rpc = guardedRpc(dispatch)
    const checkinKey = settingsResourceKey('checkin.status', 'daily')
    const automationKey = settingsResourceKey('automation.status', 'automation')
    const automationSettings = createAutomationSettings({
      file: testDeps.automationFile ?? join(dirname(snapshotFile), 'automation.json'),
      defaults: {
        autoCheckin: config.autoCheckin !== false,
        autoClaimRewards: config.autoClaimRewards !== false,
        autoCompleteTasks: config.autoCompleteTasks === true,
        cotLoopGuard: config.cotLoopGuard?.enabled !== false,
        cotLoopGuardOptions: config.cotLoopGuard,
        lowBalanceRotation: config.lowBalanceRotation !== false,
        quotaIngest: config.quotaIngest === true,
        imageGeneration: config.imageGeneration === true,
      },
      allowedProviders: () => [...ALL_PROVIDER_IDS, ...managedIds],
      familyOwner: familyOwnerOf,
      // 在串行配置写入内同步快照，避免写 RPC 返回后读到旧配置；任务状态继续后台采集。
      // 名单类字段（额度选号 / 统一模型 / 有效媒体）一律注入当前 live 值。
      onChange: async next => {
        const decisionProviders = await extensions.mountedDecisionProviders()
        await snapshots.changed(automationKey, previous => ({
          ...previous, config: next, quotaProviders, unifiedModelProviders, mediaProviders: mountedMediaProviders(),
          webProviders: extensions.mountedWebProviders(), decisionProviders,
        }), { create: true })
      },
    })
    // 按模态的有效媒体 provider 名单（已注册 ∩ 规格能力位；共用模式下 pack 渠道为空）。
    // 每次采集现读注册表：懒加载管理器、账号增删、开关切换都会改变注册表。
    const mountedMediaProviders = () => liveMediaProviders({
      backend: config.backend,
      image: listImageProviders().map(provider => provider.id),
      audio: listMediaProviders('audio').map(entry => entry.id),
      video: listMediaProviders('video').map(entry => entry.id),
    }, mediaCapabilityOf)
    // 媒体注册表变化后的统一入口：只让 automation 快照失效，由采集器重新读注册表。
    // `snapshots` 在此之前尚未创建（懒加载管理器的回调在请求期才会触发，届时已就绪）。
    const mediaProvidersChanged = () => { void snapshots?.changed(automationKey)?.catch?.(() => {}) }
    // 媒体闸门（本插件自装配的媒体渠道与独立后端共用）：**规格能力位** × 全局硬闸 × 渠道显式许可。
    //
    // 能力位必须在这里显式检查，不能只问 automationSettings：设置的**读取**路径不校验能力位
    //（只有写入校验），旧版本 / 迁移 / 手工编辑的 automation.json 可能预置「全局与分渠道许可
    // 都为 true」。未完成真实探针的渠道不声明 capabilities.media —— 此时无论配置怎么写，闸门
    // 一律关闭：不读账号凭据、不拉媒体目录、不进候选、不提交（fail-closed）。
    const mediaEnabled = (channelId, modality) => {
      if ((mediaCapabilityOf ? mediaCapabilityOf(channelId) : channelSpec(channelId)?.capabilities?.media)?.[modality] !== true) return false
      if (modality === 'image') return automationSettings.isImageGenerationEnabled() === true
      return modality === 'audio' ? automationSettings.isAudioToolsEnabled(channelId) === true
        : modality === 'video' ? automationSettings.isVideoGenerationEnabled(channelId) === true : false
    }
    // pack 媒体闸门（注入给独立后端的 mount*）：闸门按渠道存取，而注入对象不带渠道身份，所以只在
    //「恰好一个 pack 渠道声明了媒体能力位」时才能回答；出现第二个时需要把渠道 id 加进注入签名，
    // 在那之前一律按未启用处理（不猜）。
    const backendMediaEnabled = (modality, channelId) => {
      const declared = mediaPackProviders()
      const id = typeof channelId === 'string' && channelId ? channelId : declared.length === 1 ? declared[0] : ''
      return id ? mediaEnabled(id, modality) : false
    }
    // 全局图像开关：注册期在 TDZ 里，工具执行时经可变引用读。
    ctx.__unifiedRouterImageSettingsRef?.set?.(automationSettings)
    const extensions = createExtensionsHost({
      ctx,
      host,
      workbuddy,
      automationSettings,
      readCredential,
      testDeps,
      onChanged: () => snapshots?.refreshFresh([automationKey], { restart: true }),
      publicResult,
      workbuddyProviderId: WORKBUDDY_PROVIDER_ID,
    })
    // ---- 媒体运行时装配（音频 / 视频工具、文件路由、宿主语音） ----------------
    // 任务 / 意图 / 绑定目录独立于账号、模型、签到与额度文件；卸载只释放注册，不删附件。
    const mediaStateDir = dirname(snapshotFile)
    const mediaIntents = createMediaIntentStore({ dir: mediaStateDir })
    const mediaTasks = createMediaTaskStore({ dir: mediaStateDir })
    const mediaBindings = createMediaBindings({ dir: mediaStateDir })
    const mediaSpeech = createMediaSpeechController({ listEntries: () => listMediaProviders('audio'), logger: host.logger })
    const mediaLookupEntry = async id => listMediaProviders().find(entry => entry.id === id) ?? null
    let releaseMediaTools = null
    let mediaToolsFiber = null
    if (typeof ctx.inject === 'function') {
      try {
        mediaToolsFiber = ctx.inject(['tools', 'attachments'], toolCtx => {
          // disposed 标志 fiber 局部：热重载重挂时新 fiber 不受旧标志影响，可恢复注册。
          let disposed = false
          let release
          void (async () => {
            try {
              const [{ registerMediaTools }, toolsModule] = await Promise.all([
                import('./media-tools.js'),
                testDeps.loadToolsRuntime?.() ?? import('@deepseek-ai/dsh-tools'),
              ])
              if (disposed || typeof toolCtx?.tools?.register !== 'function' || typeof toolCtx?.attachments?.saveFileStream !== 'function') return
              release = registerMediaTools({
                tools: toolCtx.tools, defineTool: toolsModule.defineTool, attachments: toolCtx.attachments,
                intentStore: mediaIntents, taskStore: mediaTasks, bindings: mediaBindings,
                lookupEntry: mediaLookupEntry, logger: host.logger,
              })
              if (disposed) release?.()
              else releaseMediaTools = release
            } catch {
              host.logger?.warn?.('[unified-router] 媒体工具注册失败。')
            }
          })()
          return () => { disposed = true; release?.(); releaseMediaTools = null }
        })
      } catch { /* 不支持 inject 的精简宿主跳过 */ }
    }
    // 媒体文件路由：Host 鉴权 + sessionId + mediaId + capability token；GET / Range。
    // 注入附件服务（流式读取）、sessions（在线会话）与 sessionController（冷历史只读核实）。
    // 附件服务缺席时不注册（精简宿主 / 离线测试）；缺会话核实能力时路由 fail-closed。
    let releaseMediaRoute = null
    let mediaRouteFiber = null
    if (typeof ctx.inject === 'function') {
      try {
        mediaRouteFiber = ctx.inject(['attachments', 'sessions', 'sessionController'], svc => {
          if (typeof svc?.attachments?.readFileStream !== 'function') return
          try {
            const history = svc.sessionController?.historyController ?? svc.sessionController
            releaseMediaRoute = registerMediaFileRoute({ connection: host.connection, bindings: mediaBindings, attachments: svc.attachments, sessions: svc.sessions, history, logger: host.logger })
          } catch {
            host.logger?.warn?.('[unified-router] 媒体文件路由注册失败。')
          }
          return () => { releaseMediaRoute?.(); releaseMediaRoute = null }
        })
      } catch {
        host.logger?.warn?.('[unified-router] 媒体文件路由注入失败。')
      }
    }
    // 宿主语音：TTS / ASR 两个独立 fiber，任一服务缺席只跳过对应能力。
    let mediaTtsFiber = null
    let mediaAsrFiber = null
    if (typeof ctx.inject === 'function') {
      try { mediaTtsFiber = ctx.inject(['textToSpeech'], svc => { void mediaSpeech.attachTts(svc?.textToSpeech ?? null); return async () => { await mediaSpeech.attachTts(null) } }) } catch {}
      try { mediaAsrFiber = ctx.inject(['speechToText'], svc => { void mediaSpeech.attachAsr(svc?.speechToText ?? null); return async () => { await mediaSpeech.attachAsr(null) } }) } catch {}
    }
    // 凭据更新刷新语音 roster（配置先持久化再 onChange；刷新失败只记诊断）。
    const offMediaCredentialRefresh = host.on?.('credentials/record-updated', () => { void mediaSpeech.refresh().catch(() => {}) })
    const offMediaReferenceRefresh = host.on?.('credentials/reference-updated', () => { void mediaSpeech.refresh().catch(() => {}) })
    const cotLoopGuard = installCotLoopGuard(host, {
      watch: () => automationSettings.cotLoopGuardOptions(),
      maxResumes: () => automationSettings.cotLoopGuardOptions().maxResumes,
      // 事件广播默认关闭：支持通过全局设置或初始配置 `cotLoopGuard.emitEvents: true` 动态开启。
      emitEvents: () => automationSettings.cotLoopGuardOptions().emitEvents === true,
      isEnabled: provider => automationSettings.isCotLoopGuardEnabled(settingsChannelForRoute(provider)),
      createMessage: testDeps.createUserMessage,
    })
    // 签到适配器表是唯一的分派依据：每个适配器声明自己的公开 claimMethod、
    // 返回形态 claimShape 与记账 writeMethod，host 不再按渠道名分支。
    const checkinAdapters = settingsCheckinAdapters({ standalone: config.backend === 'standalone', rpc, workbuddy, managed: managedManagers })
    const refreshCheckinBalance = async provider => {
      const spec = channelSpec(provider)
      if (spec) await snapshots.refreshFresh([quotaSnapshotKey(spec)], { restart: true })
    }
    const checkin = createDailyCheckin({
      dir: join(dirname(snapshotFile), 'daily-checkin'),
      adapters: checkinAdapters,
      isEnabled: provider => automationSettings.isAutoCheckinEnabled(provider),
      logger: host.logger,
      readBalance,
      refreshBalance: refreshCheckinBalance,
      async onChange(provider, outcome) {
        await snapshots.changed(checkinKey)
        if (outcome.kind === 'claimed') {
          const writeMethod = checkinAdapters.get(provider)?.writeMethod ?? 'credits.claimAll'
          await updateSettingsSnapshots(snapshots, writeMethod, { provider }, null)
        }
      },
    })
    const autoTasks = createAutoTasks({
      dir: join(dirname(snapshotFile), 'auto-tasks'),
      adapters: settingsTaskAdapters({ standalone: config.backend === 'standalone', rpc, managed: managedManagers }),
      isEnabled: (provider, mode) => mode === 'completeTasks'
        ? automationSettings.isAutoCompleteTasksEnabled(provider)
        : automationSettings.isAutoClaimRewardsEnabled(provider),
      logger: host.logger,
      readBalance,
      async onChange(provider, mode, outcome) {
        await snapshots.changed(automationKey)
        if (outcome.kind === 'claimed' || outcome.kind === 'completed') {
          const writeMethod = managedManagers.has(provider)
            ? (mode === 'completeTasks' ? 'managed.completeTasks' : 'managed.claimRewards')
            : 'onboarding.claim'
          await updateSettingsSnapshots(snapshots, writeMethod, { provider }, null)
        }
      },
    })
    const buildAutomationStatus = async () => {
      const tasks = await autoTasks.status()
      const web = await extensions.webProviderOptions()
      return {
        config: automationSettings.snapshot(),
        tasks: tasks.providers,
        quotaProviders,
        unifiedModelProviders,
        mediaProviders: mountedMediaProviders(),
        webProviders: extensions.mountedWebProviders(),
        decisionProviders: await extensions.mountedDecisionProviders(),
        ...web,
      }
    }
    automationService = {
      async call(method, payload, signal) {
        if (method === 'automation.status') return buildAutomationStatus()
        if (method === 'automation.setConfig') {
          await automationSettings.update(payload)
          if (payload?.webSearch !== undefined || payload?.webFetch !== undefined) {
            // dsh-tool-web 的工具就绪缓存只在提供方/凭据/路由变化时重算；扩展开关切换后主动唤醒。
            try { ctx.emit?.('web/providers-changed') } catch {}
          }
          // 媒体闸门变化后刷新宿主语音 roster（失败只记诊断，不把已保存设置报成失败）。
          void mediaSpeech.refresh().catch(() => {})
          if (typeof payload?.quotaIngest === 'boolean') void quotaReporter.configure()
          // 统一模型开关切换后：立即重拉两侧目录并广播（免费面合并目录、
          // 订阅面整体隐藏都要让宿主与设置页立刻看到，不等下一轮采集）。
          const refreshProviders = catalogsChangedBy(payload)
          if (refreshProviders.length) {
            for (const provider of refreshProviders) {
              try {
                await rpc('model.refresh', { provider, broadcast: true })
                await snapshots.changed(settingsResourceKey('model.list', provider))
              } catch {}
            }
          }
          if (testDeps.autoCollect !== false) {
            if (payload.autoCheckin === true) void checkin.tick()
            if (payload.autoClaimRewards === true || payload.autoCompleteTasks === true) void autoTasks.tick()
          }
          return buildAutomationStatus()
        }
        if (method === 'automation.run' || method === 'automation.query') {
          const { mode, provider, accountId } = payload
          if (accountId !== undefined && (typeof accountId !== 'string' || !accountId || accountId.length > 256)) throw new Error('账号无效')
          if (method === 'automation.query' && mode === 'checkin') {
            const results = await checkin.query(provider, accountId, signal)
            if (testDeps.autoCollect !== false) await snapshots.changed(checkinKey)
            return { provider, mode, results }
          }
          if (method === 'automation.run' && mode === 'checkin') {
            const results = await checkin.claim(provider, accountId, signal)
            if (testDeps.autoCollect !== false) await snapshots.changed(checkinKey)
            return { provider, mode, results }
          }
          if (!['claimRewards', 'completeTasks'].includes(mode)) throw new Error('任务类型无效')
          const results = method === 'automation.query' ? await autoTasks.query(provider, mode, accountId, signal)
            : await autoTasks.run(provider, mode, accountId, signal, false)
          if (method === 'automation.query' && testDeps.autoCollect !== false) await snapshots.changed(automationKey)
          return { provider, mode, results }
        }
        throw new Error('不支持此操作')
      },
    }
    const resources = settingsResources((method, payload, signal) =>
      method === 'plan.snapshot' ? plan.collectSnapshot(signal) : rpc(method, payload, signal), publicResult, {
      managedIds,
      async beforeFresh(method, provider, signal) {
        // Invalidate inside the fresh collector, not while an older job can repopulate the cache.
        if (method === 'plan.snapshot') plan.invalidateCatalog()
        else if (method === 'apikey.snapshot') await apikeyRouter.get(provider).invalidate()
        else if (method === 'model.list') await rpc('model.refresh', { provider }, signal)
      },
    })
    resources.set(checkinKey, {
      collect: async () => publicCheckinStatus(await checkin.status(), managedIds),
      restore: value => publicCheckinStatus(value, managedIds),
    })
    resources.set(automationKey, {
      collect: async () => publicAutomationStatus(await buildAutomationStatus()),
      // 缓存可能早于最后一次配置落盘，不能让旧快照把已关闭的开关显示为开启。
      // 名单同理：必须重新注入当前 live 值 —— 旧缓存可能早于本次装配，不能让旧快照把已挂载的
      // 媒体显示成未挂载（或反之）。
      restore: value => publicAutomationStatus({ ...value, config: automationSettings.snapshot(),
        quotaProviders, unifiedModelProviders, mediaProviders: mountedMediaProviders(),
        webProviders: extensions.mountedWebProviders(),
        decisionProviders: extensions.restoreDecisionProviders(value?.decisionProviders) }),
    })
    const quotaReporter = createQuotaReporter({
      enabled: automationSettings.isQuotaIngestEnabled, service: () => ctx.get?.('subUsage'),
      // 合并模式取已落盘的实时设置，不等任务状态采集或被旧缓存覆盖。
      // 这个特例只供额度推送读 config / unifiedModelProviders；**有效媒体名单不参与额度推送**。
      peek: key => key === automationKey ? { value: { config: automationSettings.snapshot(), unifiedModelProviders } } : snapshots.peek(key),
      logger: host.logger,
    })
    snapshots = createSettingsSnapshots(snapshotFile, resources, { logger: host.logger, onPublish: quotaReporter.changed })
    const offWebProvidersChanged = host.on?.('web/providers-changed', () => {
      if (active) void snapshots.changed(automationKey)
    })
    quotaReporter.start()
    let catalogBootTimer = null
    let catalogIntervalTimer = null
    const runBackgroundCatalogRefresh = async () => {
      if (!active) return
      // 后台自动刷新账号池与自管渠道远端目录并同步快照。
      const packCatalogProviders = PROVIDERS.filter(p => p.models !== false).map(p => p.id)
      for (const provider of packCatalogProviders) {
        if (!active) return
        try {
          await rpc('model.refresh', { provider })
          await snapshots.changed(settingsResourceKey('model.list', provider))
        } catch {}
      }
      for (const id of managedIds) {
        if (!active) return
        try {
          await managedRouter.get(id).call('managed.refreshModels', { provider: id })
          await snapshots.changed(settingsResourceKey('managed.models', id))
        } catch {}
      }
    }
    if (testDeps.autoCollect !== false) {
      void snapshots.refresh(resources.keys())
      checkin.start()
      autoTasks.start()
      // 启动 8 秒后静默后台刷新一次全渠道远端目录，之后每 30 分钟自动更新（中间态由磁盘缓存与 settings.json 秒出）。
      catalogBootTimer = setTimeout(() => {
        catalogBootTimer = null
        void runBackgroundCatalogRefresh()
        catalogIntervalTimer = setInterval(() => { void runBackgroundCatalogRefresh() }, 30 * 60_000)
        catalogIntervalTimer.unref?.()
      }, 8_000)
      catalogBootTimer.unref?.()
    }
    host.effect(() => async () => {
      active = false
      clearTimeout(catalogBootTimer); clearInterval(catalogIntervalTimer)
      relays.dispose()
      quotaReporter.dispose(); markReady(); channelRpc = null; cotLoopGuard.dispose()
      checkin.dispose(); autoTasks.dispose(); snapshots.dispose(); plan.dispose(); workbuddy.dispose(); apikeyRouter.dispose(); managedRouter.dispose()
      // 媒体运行时卸载：释放工具 / 路由 / 语音注册；不删已保存附件与媒体绑定。
      offMediaCredentialRefresh?.(); offMediaReferenceRefresh?.()
      offWebProvidersChanged?.()
      releaseMediaTools?.(); releaseMediaRoute?.()
      // 语音 fiber 清理可 await；mediaSpeech.dispose 等待异步注销与在途调用收尾。
      await mediaToolsFiber?.dispose?.(); await mediaTtsFiber?.dispose?.(); await mediaAsrFiber?.dispose?.()
      await extensions.dispose()
      await mediaSpeech.dispose()
    })
    if (config.backend === 'standalone') {
      if (host.get('accountPool')) {
        host.logger?.warn?.('[unified-router] 原插件账号池正在运行，请先选择共用模式。')
      } else void (testDeps.loadBackend?.() ?? import('./backend.js')).then(async ({ mountBackend, startRaccoonLoopbackLogin }) => {
        if (!active) return
        // pack 渠道的媒体注入（可选具名字段，缺席时各 mount* 行为不变）。注册表入口必须是**宿主
        // 模块实例**的那一份：backend.js 是 bundle 产物，在它内部 import 注册表会得到独立副本，
        // 条目注册不到 image_generate 与有效名单读取的那张表。
        const imageTools = await (testDeps.loadImageTools?.() ?? import('./image-tools.js')).catch(() => null)
        // 动态加载期间插件可能已被卸载：迟到的后端不得再挂载（否则会在停服后注册适配器与工具）。
        if (!active) return
        const pool = mountBackend(host, raw => { if (active) { channelRpc = raw; markReady() } },
          { qoderCatalogFile: join(dirname(snapshotFile), 'qoder-cn-catalog.json'), catalogDir: dirname(snapshotFile), quotaAccountOrder,
             routingMode: automationSettings.routingMode, isRaccoonUnifiedModels: automationSettings.isRaccoonUnifiedModels,
              noteQuotaAccount: quotaCalls.note, lowBalanceAccount, hasSufficientBalance,
              media: imageTools ? { registerImageProvider: imageTools.registerImageProvider, isMediaEnabled: backendMediaEnabled } : undefined,
              web: extensions.packWebOptions(),
             // 转接登录的 loopback 收码器随 backend 动态载入后注入（raccoon-relay-login
             // 不能静态 import backend.js：那份产物依赖宿主包，会拖垮 web-host 加载）。
             raccoonRelayLogin: options => startRaccoonRelayLogin({ ...options, relays, startLoopback: startRaccoonLoopbackLogin }),
             onLoginScope: scope => { loginScope = scope },
             // 终态由写入方通知，不能指望用户在取消、离开或超时后再轮询一次。
             onLoginSettled(provider, accountId, success) {
               if (!active || testDeps.autoCollect === false) return
              void updateSettingsSnapshots(snapshots, 'login.poll', { provider, accountId }, { done: true, success })
                ?.catch(() => {})
            } })
        // 挂载过程可能已注册（或释放）pack 媒体 provider：让有效名单立即重新采集。
        mediaProvidersChanged()
        // 退役渠道的磁盘清扫（幂等、绝不阻塞启动、绝不抛错）：只在独立模式做 ——
        // 共用模式下 `channel-pack` 状态归原插件，删它的账号等于破坏别人的数据。
        void pruneRetiredChannels({
          pool, retiredIds: RETIRED_CHANNEL_IDS, stateDir: dirname(snapshotFile), logger: host.logger,
        }).then(result => {
          if (result.accounts > 0) {
            host.logger?.info?.(`[unified-router] 已清理退役渠道（${result.providers.join('、')}）的 ${result.accounts} 个账号`)
          }
          if (active) void snapshots?.refresh?.([...resources.keys()])?.catch?.(() => {})
        }).catch(() => {})
      }).catch((error) => {
        host.logger?.warn?.(`[unified-router] 独立后端启动失败：${error instanceof Error ? error.message : String(error)}`)
        markReady()
      })
    } else {
      try { channelRpc = sharedTransport(host.connection, host); markReady() }
      catch {
        host.logger?.warn?.('[unified-router] 当前主机不支持共用渠道后端。')
        markReady()
      }
    }
    const reply = (rpcId, result) => Response.json({ type: 'server-response', rpcId, result: result?.ok === false
      ? { ...result, error: { ...result.error, details: {} } } : result }, { headers: { 'cache-control': 'no-store' } })
    host.effect(() => host.connection.fetch.register({
      path: '/api/unified-router', methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        if (request.method !== 'POST') return new Response('method not allowed', { status: 405 })
        if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return new Response('expected application/json', { status: 415 })
        let message
        try {
          // 先按 content-length 预判：超大请求直接拒，不把整份 body 读进内存。
          const declared = Number(request.headers.get('content-length'))
          if (Number.isFinite(declared) && declared > 65536) return new Response('request too large', { status: 413 })
          const body = await request.text()
          if (Buffer.byteLength(body) > 65536) return new Response('request too large', { status: 413 })
          message = JSON.parse(body)
        }
        catch { return new Response('invalid JSON', { status: 400 }) }
        const rpcId = typeof message?.rpcId === 'string' ? message.rpcId.slice(0, 256) : 'invalid-request'
        const call = message?.payload
        if (message?.type !== 'client-request' || message.method !== 'unified-router' || typeof message.rpcId !== 'string' || message.rpcId.length > 256 || typeof call?.method !== 'string' || !call.payload || typeof call.payload !== 'object' || Array.isArray(call.payload)) return reply(rpcId, { ok: false, error: { code: 'unified-router/bad-request', message: '请求无效。' } })
        if (!publicMethods.has(call.method)) return reply(rpcId, { ok: false, error: { code: 'unified-router/bad-request', message: '不支持此操作。' } })
        if (needsRequestProtection(call.method, call.payload)) {
          if (!sameOriginRequest(request)) return reply(rpcId, { ok: false, error: { code: 'unified-router/forbidden', message: '请求来源无效。' } })
          if (typeof host.connection.requestRejection === 'function') {
            let rejection = 403
            try { rejection = host.connection.requestRejection(request) } catch {}
            if (rejection !== undefined) return reply(rpcId, { ok: false, error: { code: 'unified-router/forbidden', message: '请求未通过主机授权。' } })
          }
        }
         if (!active) return reply(rpcId, { ok: false, error: { code: 'unified-router/not-ready', message: '渠道后端未就绪，请检查后端模式和原插件状态。' } })
        try {
          const { method, payload } = call
          request.signal.throwIfAborted()
           if (method === 'quota.account') return reply(rpcId, { ok: true, value: quotaCalls.read(payload) })
          const extensionResult = await extensions.handleRpc(method, payload, request.signal)
          if (extensionResult !== undefined) return reply(rpcId, { ok: true, value: extensionResult })
          if (method === 'relay.start') {
            const url = typeof payload.url === 'string' ? payload.url : ''
            if (!url.startsWith('https://')) throw new Error('转接地址无效')
            return reply(rpcId, { ok: true, value: publicResult(method, await startRelay(relays, { url, signal: request.signal })) })
          }
          if (method === 'relay.frame' || method === 'relay.input' || method === 'relay.cancel') {
            const spec = channelSpec(payload.provider)
            const direct = payload.provider === 'direct'
            const managedCancel = method === 'relay.cancel' && spec?.kind === 'managed' && spec.capabilities.relayLogin
            const pack = spec?.kind === 'pack' && channelSpec(familyOwnerOf(payload.provider))?.capabilities.relayLogin
            if (!relayId(payload.relaySession) || (!direct && !managedCancel && !pack)) throw new Error('请求已结束')
            const value = method === 'relay.frame' ? await relays.frame(payload)
              : method === 'relay.input' ? await relays.input(payload, payload)
                : { ok: direct || managedCancel ? relays.cancel(payload) : await loginScope?.cancel(payload) }
            return reply(rpcId, { ok: true, value: publicResult(method, value) })
          }
          if (method === 'settings.snapshot') {
            if (payload.resource === undefined) return reply(rpcId, { ok: true, value: await snapshots.readAll(payload.cursor) })
            const key = settingsResourceKey(payload.resource, payload.provider)
            if (!resources.has(key)) throw new Error('不支持此资源')
            const cursor = payload.cursor === undefined ? undefined : (typeof payload.cursor === 'string' ? payload.cursor : null)
            return reply(rpcId, { ok: true, value: await snapshots.read(key, cursor) })
          }
          if (method === 'settings.refresh') {
            const provider = payload.provider
            // `wait: true` 供账号页「刷新额度」使用：等本轮采集完成后才返回，
            // 客户端随即重读快照，让用户看到刷新后的数值而不是「已请求更新」。
            const wait = payload.wait === true
            if (payload.full === true) {
              // Header refresh only: wait for this channel's current accounts, subscription/quota and models.
              // The Raccoon card owns both model sides but just one account pool.
              if (typeof provider !== 'string' || provider === 'all') throw new Error('不支持此渠道')
              const family = CHANNEL_SPECS.find(spec => spec.id === provider)?.family?.map(side => side.id) ?? [provider]
              const ownKeys = [...resources.keys()].filter(key => family.some(id => key.startsWith(id + '/')))
              if (!ownKeys.length) throw new Error('不支持此渠道')
              const refreshKeys = [...ownKeys, 'provider.status', checkinKey, automationKey]
              await snapshots.refreshFresh(refreshKeys)
              request.signal.throwIfAborted()
              const usage = ownKeys.map(key => snapshots.peek(key)?.value)
              const hasActive = usage.some(value => value?.accounts?.some(account => account.enabled !== false && account.signedIn !== false))
              let updated = 0, failed = 0
              for (const key of refreshKeys) {
                const entry = snapshots.peek(key)
                const value = entry?.value
                const incomplete = !value || entry.stale || value.catalogError === true
                  || value.balance?.error === true || ['error', 'expired'].includes(value.quota?.status)
                  || value.accounts?.some(account => account.enabled !== false && account.error)
                  || (hasActive && ['model.list', 'managed.models', 'workbuddy.models'].includes(key.split('/')[1])
                    && ['cached', 'fallback'].includes(value.source))
                if (incomplete) failed++
                else updated++
              }
              return reply(rpcId, { ok: true, value: { updated, failed } })
            }
            if (provider === 'all') {
              const job = snapshots.refresh(resources.keys())
              if (wait) await job
              return reply(rpcId, { ok: true, value: null })
            }
            if (typeof provider !== 'string') throw new Error('不支持此渠道')
            const keys = [...resources.keys()].filter(key => key.startsWith(provider + '/'))
            if (!keys.length) throw new Error('不支持此渠道')
            let job = null
            if (provider === PLAN_PROVIDER_ID) {
              plan.invalidateCatalog()
              await snapshots.changed(settingsResourceKey('plan.snapshot', provider))
            } else if (APIKEY_PROVIDER_IDS.includes(provider)) {
              await apikeyRouter.get(provider).invalidate()
              await snapshots.changed(settingsResourceKey('apikey.snapshot', provider))
            } else if (managedManagers.has(provider)) {
              await managedRouter.invalidate(provider)
            }
            if (channelSpec(provider)?.capabilities?.accountPlanRefresh === true && wait && config.backend === 'standalone') {
              job = rpc('account.list', { provider, refreshPlan: true, forcePlanRefresh: true }, request.signal)
                .catch(() => {}).then(() => snapshots.changed(settingsResourceKey('account.list', provider)))
                .then(() => snapshots.refresh(['provider.status', checkinKey, automationKey, ...keys]))
            } else {
              job = snapshots.refresh(['provider.status', checkinKey, automationKey, ...keys])
            }
            if (wait) await job
            return reply(rpcId, { ok: true, value: null })
          }
          if (method === 'workbuddy.snapshot' && payload.localOnly === true) {
            if (payload.provider !== 'workbuddy') throw new Error('不支持此渠道')
            return reply(rpcId, { ok: true, value: publicResult(method, { loginUrl: workbuddy.getLoginUrl() }) })
          }
          if (method === 'managed.snapshot' && payload.localOnly === true) {
            if (!managedManagers.has(payload.provider)) throw new Error('不支持此渠道')
            const { loginUrl, loginUserCode } = managedRouter.get(payload.provider).getLoginState(payload.relaySession)
            const value = publicResult(method, { provider: payload.provider, loginUrl })
            const code = publicLoginUserCode(channelSpec(payload.provider)?.capabilities.loginUserCodeOrigin, value.loginUrl, loginUserCode)
            // 唯一输出手输码的入口：已授权的即时登录轮询；通用投影（含缓存恢复）不含此字段。
            return reply(rpcId, { ok: true, value: code ? { ...value, loginUserCode: code } : value })
          }
          if (payload.snapshot === true) {
            const key = settingsResourceKey(method, payload.provider)
            if (!resources.has(key)) throw new Error('不支持此资源')
            const entry = await snapshots.read(key)
            return reply(rpcId, { ok: true, value: {
              ...entry?.value,
              ...(method === 'model.params' && config.backend === 'standalone' && entry?.value ? { contextQuickWrite: true } : {}),
              snapshot: { at: entry?.at ?? null, stale: entry?.stale === true },
            } })
          }
          if (method === 'managed.snapshot' && payload.live === true) {
            if (!managedManagers.has(payload.provider)) throw new Error('不支持此渠道')
            const entry = await snapshots.collectPersisted(settingsResourceKey(method, payload.provider), request.signal)
            await rereadGoQuota?.()
            return reply(rpcId, { ok: true, value: { ...entry.value, snapshot: { at: entry.at, stale: false } } })
          }
          // 签到分派只查适配器表：claimMethod 决定入口，claimShape 决定入参校验
          // 与返回形态；未声明 claimMethod 的渠道（如 raccoon）落回通用 RPC。
          const checkinAdapter = checkinAdapters.get(payload.provider)
          if (checkinAdapter?.claimMethod === method) {
            if (checkinAdapter.claimShape === 'results') {
              const records = await checkin.claim(payload.provider, undefined, request.signal)
              const results = records.map(({ accountId, nickname, outcome, repeated }) => ({
                accountId, nickname, outcome: repeated && outcome.kind === 'claimed' ? { kind: 'already-claimed' } : outcome,
              }))
              return reply(rpcId, { ok: true, value: publicResult(method, { results }) })
            }
            if (typeof payload.accountId !== 'string' || !payload.accountId) throw new Error('账号无效')
            const [record] = await checkin.claim(payload.provider, payload.accountId, request.signal)
            const { kind, credit, streak, pendingReason, actionRequired, rejected } = record.outcome
            const outcome = kind === 'already-claimed' || record.repeated && kind === 'claimed' ? 'done' : kind
            return reply(rpcId, { ok: true, value: publicResult(method, { provider: payload.provider, outcome, credit, streak, pendingReason, actionRequired, rejected }) })
          }
          if (method === 'managed.claimRewards' || method === 'managed.completeTasks') {
            if (typeof payload.accountId !== 'string' || !payload.accountId) throw new Error('账号无效')
            const mode = method === 'managed.claimRewards' ? 'claimRewards' : 'completeTasks'
            const [record] = await autoTasks.run(payload.provider, mode, payload.accountId, request.signal, false)
            const outcome = record.repeated && ['claimed', 'completed'].includes(record.outcome.kind)
              ? { kind: 'done' } : record.outcome
            return reply(rpcId, { ok: true, value: publicResult(method, { provider: payload.provider, ...outcome }) })
          }
          if (method === 'onboarding.claim' && config.backend === 'standalone') throw new Error('请刷新页面后从任务入口操作')
          // 共用模式的外部 channel-pack 可能把 contextOnly 当整份替换，不能转发。
          if (method === 'model.setParams' && payload.contextOnly === true && config.backend !== 'standalone') {
            throw new Error('当前后端不支持上下文快捷调整')
          }
          // 共用池不具备本实例的转接管理器，不把会话标识和转接请求发给旧插件。
          const sharedLogin = method === 'account.create' && config.backend !== 'standalone'
          const requestPayload = sharedLogin
            ? Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'relaySession' && (key !== 'method' || payload.method !== 'relay')))
            : method === 'model.setParams' && config.backend !== 'standalone'
              ? Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'field')) : payload
          const raw = await rpc(method, requestPayload, request.signal)
          const value = publicResult(method, sharedLogin ? { accountId: raw?.accountId, loginUrl: raw?.loginUrl } : raw)
          if (method === 'model.params' && config.backend === 'standalone') value.contextQuickWrite = true
          if (testDeps.autoCollect !== false) {
            // 本地转接渠道由任务终态统一刷新。创建仅预留，不发布，也不重复采集。
            const handledByLogin = loginScope && (method === 'account.create' || method === 'login.poll')
              && channelSpec(familyOwnerOf(payload.provider))?.capabilities.relayLogin
            if (!handledByLogin) await updateSettingsSnapshots(snapshots, method, payload, value)
            if (method === 'apikey.setKey' && extensions.handlesCredentialProvider(payload.provider)) {
              await snapshots.refreshFresh([automationKey], { restart: true })
            }
            if (method.endsWith('.setEnabled') || method === 'apikey.setConsoleSession' || method === 'apikey.clearConsoleSession' ||
                (method === 'apikey.consoleLogin' && value?.signedIn)) {
              if (await snapshots.flushed()) await rereadGoQuota?.()
              // 已关闭的来源无需在接收端再停留一个轮询周期。若旧上报在途，等它
              // 完成后按最新快照补报，避免它迟到覆盖本次撤回。不向渠道请求额度。
              if (method.endsWith('.setEnabled')) void quotaReporter.request()
            }
          }
          return reply(rpcId, { ok: true, value })
        } catch (error) {
          // 取消优先；其余错误默认压成通用文案（上游原文与凭据一律不外放）。
          // 例外：**本插件自己的输入校验文案**可以透出 —— 它不是上游错误，
          // 而是「你粘贴的格式不对」这类可行动提示。真实事故：百炼按量要求
          // 「工作空间 ID:API Key」形态，校验失败抛出该提示，却被这里吞成
          // 「操作失败。」，用户反复重填同一个格式错误的值，永远保存不上。
          const message = request.signal.aborted ? '请求已取消。' : safeInputNotice(error)
          return reply(rpcId, { ok: false, error: { code: request.signal.aborted ? 'unified-router/aborted' : 'unified-router/operation-failed', message } })
        }
      },
    }))
  })
}
