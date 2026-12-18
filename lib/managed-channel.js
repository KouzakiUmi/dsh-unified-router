// 通用自管多账号渠道管理器；账号和签到不依赖模型传输。
//
// 职责：
// - 账号索引与独立凭据存储（UNIFIED_ROUTER_<UPPER>_ACCOUNTS + UNIFIED_ROUTER_<UPPER>_ACCOUNT_<6HEX>）
// - 三类接入方式：浏览器登录（managed.login）、导入本机桌面端登录态（managed.importLocal）、粘贴凭据（managed.importCredential）
// - 逐账号额度/窗口采集、软失败容错、凭据续期严格回写本账号引用（删号不复活）
// - 实时模型目录拉取、磁盘缓存（catalog-cache.js）、兜底表与模型设置持久化（managed-models.js）
//   声明 catalogUnion 的渠道逐账号拉取取并集（managed-catalog/），选号按模型可用性过滤
// - 多账号轮询选号与推理适配器发布（managed-llm.js）
// - 每日签到（checkin）、奖励领取（claimRewards）与显式任务执行（completeTasks）
//
// 安全边界：凭据原文与上游响应正文绝不进入返回值、快照或错误文案。
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { createManagedModelSettings, MANAGED_MODEL_WRITES } from './managed-models.js'
import { createManagedAdapter, ManagedPoolCooldown } from './managed-llm.js'
import { readCatalogCache, saveCatalogCache } from './catalog-cache.js'
import { accountCatalogFileFor, mergeAccountCatalogs, readAccountCatalogs, saveAccountCatalogs } from './managed-catalog/index.js'
import { readableModelName } from './model-catalog.js'
import { PLAN_EFFORTS } from './sensenova-params.js'
import { normalizeRateRange } from './rate-badge.js'
import { projectRouteObservation, publicLoginUserCode, managedWindowScope } from './channel-contract.js'
import { channelSpec } from './channel-specs.js'

// 兜底：连续「未识别」失败达到阈值即强制冷却并换号（与账号池 AccountPool 同口径）。
// 覆盖「额度耗尽但上游文案未被分类识别」的缺口：失败按账号×模型累计，到阈值即换号。
const FALLBACK_FAILURE_THRESHOLD = 5
const FALLBACK_COOLDOWN_MS = 5 * 60_000

export const MANAGED_METHODS = Object.freeze(new Set([
  'managed.snapshot',
  'managed.models',
  'managed.refreshModels',
  'managed.login',
  'managed.importLocal',
  'managed.importCredential',
  'managed.updateAccount',
  'managed.logout',
  'managed.setEnabled',
  'managed.checkin',
  'managed.claimRewards',
  'managed.completeTasks',
  'managed.routeCheck',
  'managed.routeStatus',
  ...MANAGED_MODEL_WRITES,
]))

export const MANAGED_WRITE_METHODS = Object.freeze(new Set([
  // snapshot / models 可能触发凭据续期、目录落盘缓存或适配器注册，按写操作同源 + 主机授权门禁（与 workbuddy.snapshot 一致）。
  'managed.snapshot',
  'managed.models',
  'managed.login',
  'managed.importLocal',
  'managed.importCredential',
  'managed.updateAccount',
  'managed.logout',
  'managed.setEnabled',
  'managed.checkin',
  'managed.claimRewards',
  'managed.completeTasks',
  'managed.refreshModels',
  'managed.routeCheck',
  ...MANAGED_MODEL_WRITES,
]))

export const MANAGED_MAX_ACCOUNTS = 8
export const MANAGED_ERROR_CODES = Object.freeze(new Set([
  // `no_web_session`：账号能正常推理，但没有网页会话凭据，因此**读不到积分**。
  // 与 `credential_error` / `auth_expired` 不同：这不是故障，是能力边界，
  // 界面据此说明原因，而不是让数值位长期停在「额度待更新」。
  'not_configured', 'credential_error', 'auth_expired', 'auth_error', 'upstream_error', 'checkin_error', 'task_error', 'import_error', 'unsupported', 'no_web_session',
]))
export const MANAGED_CHECKIN_OUTCOMES = Object.freeze(new Set(['claimed', 'already-claimed', 'done', 'inactive', 'ineligible', 'failed', 'pending']))
export const MANAGED_CHECKIN_QUERY_OUTCOMES = Object.freeze(new Set([...MANAGED_CHECKIN_OUTCOMES, 'settling', 'not-claimed']))
export const MANAGED_TASK_OUTCOMES = Object.freeze(new Set(['claimed', 'completed', 'done', 'empty', 'unsupported', 'failed', 'pending']))

// 同一渠道的多个 manager 实例（热重载/测试交接）必须共享账号索引与凭据写队列，
// 否则旧实例可在验证 commitId 后、unset 前被新实例插入，删掉新凭据。
const managedStateWriteQueues = new Map()
const managedCredentialWriteQueues = new WeakMap()
function sharedManagedWriteQueue(stateFile, credentialsService, accountsRef) {
  if (stateFile) {
    const key = resolve(stateFile)
    let queue = managedStateWriteQueues.get(key)
    if (!queue) {
      queue = { tail: Promise.resolve() }
      managedStateWriteQueues.set(key, queue)
    }
    return queue
  }
  if (credentialsService && (typeof credentialsService === 'object' || typeof credentialsService === 'function')) {
    let refs = managedCredentialWriteQueues.get(credentialsService)
    if (!refs) {
      refs = new Map()
      managedCredentialWriteQueues.set(credentialsService, refs)
    }
    let queue = refs.get(accountsRef)
    if (!queue) {
      queue = { tail: Promise.resolve() }
      refs.set(accountsRef, queue)
    }
    return queue
  }
  return { tail: Promise.resolve() }
}

const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null
// 展示字段按 Unicode 码点限长；UTF-16 slice 会把 emoji 截成半字符，并让写后回读不一致。
const text = (value, max = 160) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : ''
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {}

function serviceOf(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined) return value
    }
  } catch {}
  try { return ctx?.[name] } catch { return undefined }
}

function assertLoginUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('登录地址无效')
  let url
  try { url = new URL(value) } catch { throw new Error('登录地址无效') }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) throw new Error('登录地址无效')
  return url.href
}

export function publicManagedWindow(source) {
  const row = object(source)
  const name = text(row.name, 80)
  if (!name) return null
  return {
    name,
    used: finite(row.used),
    amount: finite(row.amount),
    limit: finite(row.limit),
    balance: finite(row.balance),
    display: text(row.display, 120),
    unit: text(row.unit, 40),
    resetsAt: text(row.resetsAt, 48),
    expiresAt: text(row.expiresAt, 48),
    span: finite(row.span),
    runsOutAt: text(row.runsOutAt, 48),
    runsOut: finite(row.runsOut),
    ...managedWindowScope(row),
  }
}

export function publicManagedModel(source) {
  const row = object(source)
  const id = text(row.id, 256)
  if (!id || id.trim() !== id || ['__proto__', 'prototype', 'constructor'].includes(id)) return null
  const rawEfforts = Array.isArray(row.efforts) ? row.efforts.filter(e => typeof e === 'string').slice(0, 16) : []
  const mappedEfforts = rawEfforts.map(e => e === 'none' ? 'off' : e)
  const efforts = PLAN_EFFORTS.filter(level => mappedEfforts.includes(level))
  const declaredEffort = row.defaultEffort === 'none' ? 'off' : row.defaultEffort
  const rateRange = normalizeRateRange(row.rateRange)
  const contextOptions = Array.isArray(row.contextOptions) ? [...new Set(row.contextOptions
    .filter(value => Number.isSafeInteger(value) && value > 1 && value <= 10_000_000))].slice(0, 16) : []
  const policy = row.thinkingPolicy
  const thinkingPolicy = policy?.toggle === true && efforts.includes('off') && efforts.includes('medium')
    ? { toggle: true }
    : ['low', 'high'].every(level => efforts.includes(level) && PLAN_EFFORTS.includes(policy?.controls?.[level]) && policy.controls[level] !== 'off')
      ? { controls: { low: policy.controls.low, high: policy.controls.high }, automatic: policy.automatic === true }
      : undefined
  return {
    id,
    name: readableModelName(id, text(row.name, 160)),
    context: finite(row.context) ?? finite(row.contextWindow),
    ...(contextOptions.length ? { contextOptions } : {}),
    output: finite(row.output) ?? finite(row.maxOutputLength),
    ...(Number.isSafeInteger(row.maxInputLength) && row.maxInputLength > 0 && row.maxInputLength <= 10_000_000 ? { maxInputLength: row.maxInputLength } : {}),
    ...(row.toolStream === true ? { toolStream: true } : {}),
    attachment: typeof row.attachment === 'boolean' ? row.attachment : typeof row.vision === 'boolean' ? row.vision : null,
    reasoning: row.reasoning === true || efforts.length > 0,
    efforts,
    ...(thinkingPolicy ? { thinkingPolicy } : {}),
    ...(efforts.includes(declaredEffort) ? { defaultEffort: declaredEffort } : {}),
    // 目录声明「默认 = 服务端决定」（如 MiniMax 的 `default_effort: default`）：未选档位时不发 effort。
    ...(row.serverDefaultEffort === true && efforts.length ? { serverDefaultEffort: true } : {}),
    free: row.free === true || (row.free !== false && row.rate === 0),
    rate: finite(row.rate),
    rateWas: finite(row.rateWas),
    ...(rateRange ? { rateRange } : {}),
    rateLabel: text(row.rateLabel, 24),
    rateTone: ['neutral', 'info', 'success', 'warning'].includes(row.rateTone) ? row.rateTone : '',
    protocol: ['openai-completions', 'openai-responses', 'anthropic-messages'].includes(row.protocol) ? row.protocol : '',
    api: row.api && typeof row.api === 'object' ? {
      npm: text(row.api.npm, 120),
      url: text(row.api.url, 512),
      protocol: text(row.api.protocol, 40),
    } : null,
    // 严格白名单过滤内部路由元信息，防止上游任意字段透传进磁盘缓存。
    meta: row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta) ? Object.fromEntries([
      ...(typeof row.meta.maasType === 'string' && row.meta.maasType ? [['maasType', text(row.meta.maasType, 32)]] : []),
      ...(typeof row.meta.modelItemKey === 'string' && row.meta.modelItemKey ? [['modelItemKey', text(row.meta.modelItemKey, 160)]] : []),
      ...(typeof row.meta.itemId === 'string' || typeof row.meta.itemId === 'number' ? [['itemId', text(String(row.meta.itemId), 64)]] : []),
      ...(typeof row.meta.memoryProfile === 'string' && row.meta.memoryProfile ? [['memoryProfile', text(row.meta.memoryProfile, 64)]] : []),
      ...(row.meta.offEffortWire === 'none' ? [['offEffortWire', 'none']] : []),
      ...(row.meta.quworkDeepseek === true ? [['quworkDeepseek', true]] : []),
    ]) : undefined,
  }
}

export function createManagedChannelManager(ctx, spec, deps = {}) {
  const id = spec.id
  const providerId = channelSpec(id)?.providerId ?? id
  const capabilities = channelSpec(id)?.capabilities
  const hasModels = capabilities?.models !== false
  const upperId = id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  const accountsRef = `UNIFIED_ROUTER_${upperId}_ACCOUNTS`
  const accountRefPrefix = `UNIFIED_ROUTER_${upperId}_ACCOUNT_`
  const accountIdPattern = new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[0-9a-f]{8}$`)
  const accountRefPattern = new RegExp(`^${accountRefPrefix}[0-9A-F]{6}$`)

  const credentials = () => serviceOf(ctx, 'credentials') ?? null
  const logger = serviceOf(ctx, 'logger') ?? ctx?.logger
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const stateFile = deps.stateFile
  const stateDir = stateFile ? dirname(stateFile) : undefined
  const catalogFile = deps.catalogFile
  const modelSettingsFile = deps.modelSettingsFile
  const catalogScope = spec.catalogCacheRevision ? `${id}:${spec.catalogCacheRevision}` : id
  const catalogCacheOptions = { allowEmpty: spec.acceptEmptyCatalog === true }
  // 有的渠道连只读钱包/目录查询也是账号级业务访问；停用账号仍可本地管理与恢复。
  const pauseDisabledAccounts = spec.pauseDisabledAccounts === true
  // Channels may cap the pool below the framework default. The exploration
  // channel sets 1 so the operator has to test their own single account.
  const maxAccounts = Number.isInteger(spec.maxAccounts) && spec.maxAccounts > 0
    ? Math.min(MANAGED_MAX_ACCOUNTS, spec.maxAccounts) : MANAGED_MAX_ACCOUNTS
  const readCachedCatalog = () => readCatalogCache(catalogFile, catalogScope, catalogCacheOptions)
    ?? (spec.restoreLegacyCatalog && readCatalogCache(catalogFile, id)?.map(spec.restoreLegacyCatalog))
  // 并集目录渠道（spec.catalogUnion）：逐账号拉取、按账号取并集，选号按模型可用性过滤。
  // 未声明的渠道保持「第一份成功目录」策略，行为不变。
  const unionCatalogs = hasModels && spec.catalogUnion === true
  const sourcedCatalog = unionCatalogs && typeof spec.fetchAccountCatalog === 'function'
  const accountCatalogFile = unionCatalogs ? accountCatalogFileFor(catalogFile) : null
  const transportScope = {}
  const transportLifetime = new AbortController()
  // 任务可跨多个工具回合与适配器重建，生命周期归渠道管理器所有。
  const taskScope = spec.createTaskScope?.(ctx)
  const adapterFactory = deps.createAdapter ?? createManagedAdapter
  const modelSettings = hasModels ? createManagedModelSettings(modelSettingsFile, id, {
    defaultMaxOutput: deps.defaultMaxOutput, contextOnly: capabilities?.modelParams === 'context-only',
    enforceCatalogLimits: spec.enforceCatalogLimits === true,
    preserveDeclaredEffort: spec.preserveDeclaredEffort === true, isKnownModelWindow: spec.isKnownModelWindow,
  }) : null

  let disposed = false
  let activeLoginUrl = ''
  let activeLoginUserCode = ''
  let activeLogin = null
  let activeSmsLogin = null
  let lastSmsSentAt = 0
  // logout / dispose 使尚未提交的登录失效；已提交的新账号也会按 generation 补偿清理。
  let loginGeneration = 0
  // 每次 upsert 的所有权代次：旧登录的补偿删除不能误删后续并发登录写入的新凭据。
  let ownershipSequence = 0
  const accountOwnership = new Map()
  // 完全停用再启用是新一轮业务授权；旧 handle 的探测、续查和领取回执不能因此重新生效。
  const accountAccessEpoch = new Map()
  const clearLoginChallenge = () => { activeLoginUrl = ''; activeLoginUserCode = '' }
  const loginState = () => ({ loginUrl: activeLoginUrl, ...(activeLoginUserCode ? { loginUserCode: activeLoginUserCode } : {}) })
  let registration = null
  let registered = false
  let regGeneration = 0
  // 并集渠道的逐账号目录证据（accountId -> 公开模型行）。
  // 侧车可读（Map，可为空）= 权威证据：启动须按最新索引对齐（bootReady），选号按它过滤；
  // null = 从未取得证据（升级前无侧车 / 侧车损坏）→ 仅旧渠道缓存的兼容路径。
  const accountCatalogRows = new Map()
  // 只记录账号集合变更；普通的重复/强制 refresh 不改变它。已描述的旧模型列表
  // 即使正处在异步写参数中，也不能在撤权后作为一次「新」注册发布。
  let catalogAccountsEpoch = 0
  const bootEvidence = unionCatalogs && accountCatalogFile
    ? readAccountCatalogs(accountCatalogFile, catalogScope, { accountIdPattern, maxAccounts: MANAGED_MAX_ACCOUNTS })
    : null
  if (bootEvidence) {
    for (const [accountId, rows] of bootEvidence) accountCatalogRows.set(accountId, rows.map(publicManagedModel).filter(Boolean))
  }
  // 有侧车，或已观察到账号集合变更，意味着目录须有启用账号的归属证据（可以为空）。
  let hasAccountEvidence = bootEvidence !== null
  // 启动即预热磁盘中间态缓存：重启后首屏秒出上次目录，不等上游慢响应或回退兜底。
  // 有侧车时这只是初值，bootReady 会按「侧车 + 索引」权威重算（见下）。
  const bootCached = hasModels ? readCachedCatalog() : null
  let catalogRows = Array.isArray(bootCached) && bootCached.length ? bootCached.map(publicManagedModel).filter(Boolean) : []
  let policyBlocked = []
  const catalogNotices = () => capabilities?.dataPolicyConsent ? { policyBlocked: [...policyBlocked] } : {}
  let catalogSource = Array.isArray(bootCached) ? 'cached' : 'fallback'
  let catalogAt = 0
  let catalogJob = null
  let catalogGeneration = 0
  let catalogWrites = Promise.resolve()
  // 空键 = 整个渠道，账号键 = 整个账号，账号:模型 = 该账号单模型。旧渠道只写最后一种。
  const rateLimitedUntil = new Map()
  // 兜底：账号×模型的连续未识别失败计数（仅内存；成功或触发冷却即清零）。
  const consecutiveFailures = new Map()
  const cooldownUntil = (accountId, modelId) => Math.max(rateLimitedUntil.get('') ?? 0,
    rateLimitedUntil.get(accountId) ?? 0, rateLimitedUntil.get(`${accountId}:${modelId}`) ?? 0)
  const scopedRateLimits = typeof spec.rateLimitScope === 'function'
  // 侧车可能滞后于索引（禁用/删号后写盘中断），渠道级缓存也可能是旧并集：
  // 启动按最新索引剪掉已删账号、只用启用账号的证据重算显示并集，禁用/删除账号的模型不复活。
  // ⚠️ 索引读取失败/损坏 ≠ 全删：保留启动缓存，不剪枝、不覆盖（否则一次存储抖动就清空目录）。
  const bootReady = unionCatalogs ? (async () => {
    let index
    try { index = await readIndex() } catch { return }
    if (disposed || index.corrupted) return
    if (bootEvidence === null) {
      // 只有旧渠道缓存且尚无停用行时保留升级兼容。存在已停用账号就无法证明
      // 旧并集属于其余账号，等启用者取得自己的证据后再发布，不能先注册旧并集。
      if (!index.entries.some(entry => entry.enabled === false)) return
      hasAccountEvidence = true
    }
    for (const accountId of [...accountCatalogRows.keys()]) {
      if (!index.entries.some(entry => entry.id === accountId)) accountCatalogRows.delete(accountId)
    }
    const enabledIds = index.entries.filter(entry => entry.enabled !== false).map(entry => entry.id)
    catalogRows = mergeAccountCatalogs(enabledIds, accountCatalogRows)
    catalogSource = 'cached'
    catalogAt = 0
  })().catch(() => {}) : Promise.resolve()

  // 模型提供方默认关闭；显式选择独立于账号与模型偏好。
  //
  // ⚠️ 「文件存在但没有 enabled 键」= 0.8.6 之前写下的状态文件：那时默认是**启用**，
  // 缺键按关闭会让升级用户的渠道全部消失（真实事故）。文件不存在才是新装 → 关闭。
  function readChannelState() {
    if (!stateFile) return { enabled: false, explicit: false }
    let raw
    try {
      raw = readFileSync(stateFile, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        console.warn(`[managed:${id}] 状态文件不可读，本次按关闭处理: ${String(error?.code ?? error)}`)
      }
      return { enabled: false, explicit: false }
    }
    let saved
    try { saved = JSON.parse(raw) } catch {
      console.warn(`[managed:${id}] 状态文件损坏，本次按关闭处理`)
      return { enabled: false, explicit: false }
    }
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      console.warn(`[managed:${id}] 状态文件类型无效，本次按关闭处理`)
      return { enabled: false, explicit: false }
    }
    if (Object.hasOwn(saved, 'enabled')) {
      if (typeof saved.enabled !== 'boolean') {
        console.warn(`[managed:${id}] 状态文件 enabled 类型无效，本次按关闭处理`)
        return { enabled: false, explicit: false }
      }
      return { enabled: saved.enabled, explicit: true }
    }
    return { enabled: true, explicit: false }
  }
  const savedChannelState = hasModels ? readChannelState() : { enabled: false, explicit: false }
  let channelState = capabilities?.requireExplicitModelEnable && !savedChannelState.explicit
    ? { enabled: false, explicit: false } : savedChannelState

  async function writeChannelState(nextEnabled) {
    if (!stateFile) { channelState = { enabled: nextEnabled === true, explicit: true }; return }
    const temporary = stateFile + '.' + randomUUID() + '.tmp'
    try {
      await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 })
      await writeFile(temporary, JSON.stringify({ enabled: nextEnabled === true }), { mode: 0o600 })
      await rename(temporary, stateFile)
    } finally { await unlink(temporary).catch(() => {}) }
    channelState = { enabled: nextEnabled === true, explicit: true }
  }

  // 同 stateFile（或无 stateFile 时同凭据服务 + accountsRef）跨实例共享串行写队列。
  const writeQueue = sharedManagedWriteQueue(stateFile, credentials(), accountsRef)
  const serialized = task => {
    const run = writeQueue.tail.then(task, task)
    writeQueue.tail = run.then(() => {}, () => {})
    return run
  }

  // 凭据服务读写封装
  async function resolveRaw(ref, strict = false) {
    const service = credentials()
    if (!service || typeof service.resolve !== 'function') {
      if (strict) throw new Error('账号存储暂不可读')
      return null
    }
    try {
      const raw = (await service.resolve(ref))?.value
      return typeof raw === 'string' && raw ? raw : null
    } catch {
      if (strict) throw new Error('账号存储暂不可读')
      return null
    }
  }

  async function writeRaw(ref, value) {
    const service = credentials()
    if (!service || typeof service.set !== 'function') throw new Error('凭据服务不可用')
    await service.set(ref, value)
  }

  async function deleteRaw(ref) {
    const service = credentials()
    // DSH 当前凭据服务提供 unset；delete 仅用于兼容旧服务。不要用 set(ref, '')
    // 兜底：那会留下空串或直接抛错，却被旧实现吞掉，形成“已退出但密钥仍在”。
    if (service && typeof service.unset === 'function') {
      await service.unset(ref)
      return
    }
    if (service && typeof service.delete === 'function') {
      await service.delete(ref)
      return
    }
    throw new Error('凭据服务不可用')
  }

  // 本插件的同意选择仅由账号设置写入。凭据、登录响应、续期和上游偏好不能代为勾选。
  const consentFields = row => capabilities?.dataPolicyConsent ? { dataPolicyAgreed: row.dataPolicyAgreed === true } : {}

  function sanitizeEntry(raw) {
    const row = object(raw)
    const entryId = typeof row.id === 'string' && accountIdPattern.test(row.id) ? row.id : ''
    const credentialRef = typeof row.credentialRef === 'string' && accountRefPattern.test(row.credentialRef) ? row.credentialRef : ''
    if (!entryId || !credentialRef) return null
    return {
      id: entryId,
      credentialRef,
      ...consentFields(row),
      name: text(row.name, 80) || entryId,
      uid: text(row.uid, 120),
      // 老索引条目缺 deviceId 时按渠道+账号 id 确定性派生，避免每次读取漂移。
      deviceId: typeof row.deviceId === 'string' && /^[0-9a-f]{32}$/.test(row.deviceId)
        ? row.deviceId
        : createHash('sha256').update(`managed-device|${id}|${entryId}`).digest('hex').slice(0, 32),
      // 待补偿行即使来自损坏/旧索引也不能被启用；只有完成清理或新提交接管才能离开该状态。
      enabled: row.cleanupPending === true ? false : row.enabled !== false,
      // 每次登录提交的唯一所有权标记：补偿删除与凭据写回都必须匹配它，
      // 不能只依赖进程内 Map（热重载后旧实例看不见新实例的接管）。
      ...(typeof row.commitId === 'string' && /^[0-9a-f-]{36}$/.test(row.commitId) ? { commitId: row.commitId } : {}),
      // 取消登录的补偿清理失败后保留禁用行，后续实例可继续重试，绝不恢复启用。
      ...(row.cleanupPending === true ? { cleanupPending: true } : {}),
      source: ['browser', 'sms', 'local', 'credential'].includes(row.source) ? row.source : 'browser',
      createdAt: finite(row.createdAt) ?? Date.now(),
    }
  }

  async function readIndex({ requireComplete = false } = {}) {
    const raw = await resolveRaw(accountsRef, true)
    if (!raw) return { entries: [], corrupted: false, raw: null }
    try {
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return { entries: [], corrupted: true, raw }
      const entries = parsed.slice(0, maxAccounts).map(sanitizeEntry).filter(Boolean)
      // 展示容忍坏行；释放外部资源必须能核对每一行，不能用截断/不完整的索引证明无人使用。
      return { entries, raw, corrupted: requireComplete && (entries.length !== parsed.length ||
        new Set(entries.map(row => row.id)).size !== entries.length || new Set(entries.map(row => row.credentialRef)).size !== entries.length) }
    } catch {
      return { entries: [], corrupted: true, raw }
    }
  }

  async function writeIndex(entries) {
    await writeRaw(accountsRef, JSON.stringify(entries.slice(0, maxAccounts)))
  }

  function generateAccountId(existing) {
    for (let i = 0; i < 32; i += 1) {
      const candidate = `${id}-${randomBytes(4).toString('hex')}`
      if (!existing.some(entry => entry.id === candidate)) return candidate
    }
    throw new Error('账号标识生成失败')
  }

  function generateCredentialRef(existing) {
    for (let i = 0; i < 32; i += 1) {
      const candidate = `${accountRefPrefix}${randomBytes(3).toString('hex').toUpperCase()}`
      if (!existing.some(entry => entry.credentialRef === candidate)) return candidate
    }
    throw new Error('凭据引用生成失败')
  }

  function sanitizeCredential(value) {
    if (typeof spec.sanitizeCredential === 'function') return spec.sanitizeCredential(value)
    const row = object(value)
    if (!Object.keys(row).length) return null
    return row
  }

  async function readAccountCredential(entry) {
    const raw = await resolveRaw(entry.credentialRef)
    if (!raw) return null
    try {
      return sanitizeCredential(JSON.parse(raw))
    } catch { return null }
  }

  // 只有外部资源型凭据（如官方 CLI 的独享 profile）需要回收。必须在写队列内，
  // 且能确认没有索引项仍引用它；存储读写结果不明时宁可保留，也不能删掉活账号。
  async function releaseUnusedCredential(credential) {
    if (!credential || !spec.releaseCredential || !spec.credentialResourceKey) return
    try {
      const clean = sanitizeCredential(credential)
      const key = clean && spec.credentialResourceKey(clean)
      if (!key) return
      const { entries, corrupted } = await readIndex({ requireComplete: true })
      if (corrupted) return
      for (const entry of entries) {
        const raw = await resolveRaw(entry.credentialRef, true)
        if (!raw) return
        const current = sanitizeCredential(JSON.parse(raw))
        if (!current || spec.credentialResourceKey(current) === key) return
      }
      await spec.releaseCredential(clean, { stateDir })
    } catch { logger?.warn?.(`[managed:${id}] 暂未能回收未使用的账号资源`) }
  }

  function matchesExpected(current, expected) {
    if (!expected) return true
    if (!current) return false
    // expected 是 CAS 条件而非待写整份对象：身份字段单独合并后，不应使旧令牌轮换失效。
    return Object.entries(object(expected)).every(([key, value]) => JSON.stringify(current[key]) === JSON.stringify(value))
  }

  async function saveAccountCredential(entryId, credentialRef, nextCredential, expected, expectedOwnership, expectedCommitId) {
    const clean = sanitizeCredential(nextCredential)
    if (!clean) return false
    return serialized(async () => {
      if (disposed || (accountOwnership.get(entryId) ?? 0) !== expectedOwnership) return false
      const { entries, corrupted } = await readIndex()
      if (corrupted) return false
      const target = entries.find(entry => entry.id === entryId)
      // 已发出的 rotating token 必须能写回：停用只阻止业务写，不阻止凭据轮换。
      // 但账号行、凭据引用或 upsert 所有权（含跨实例持久标记）变化后仍必须拒绝旧 handle。
      if (!target || target.credentialRef !== credentialRef || (target.commitId ?? '') !== expectedCommitId) return false
      if (!matchesExpected(await readAccountCredential(target), expected)) return false
      await writeRaw(target.credentialRef, JSON.stringify(clean))
      return true
    })
  }

  // 身份等单字段补全只在最新凭据上合并，不能拿请求开始时的整份旧对象覆盖已轮换令牌。
  async function patchAccountCredential(entryId, credentialRef, patch, expected, expectedOwnership, expectedCommitId) {
    return serialized(async () => {
      if (disposed || (accountOwnership.get(entryId) ?? 0) !== expectedOwnership) return null
      const { entries, corrupted } = await readIndex()
      if (corrupted) return null
      const target = entries.find(entry => entry.id === entryId)
      if (!target || target.credentialRef !== credentialRef || (target.commitId ?? '') !== expectedCommitId) return null
      const current = await readAccountCredential(target)
      if (!matchesExpected(current, expected)) return null
      const clean = sanitizeCredential({ ...current, ...object(patch) })
      if (!clean) return null
      await writeRaw(target.credentialRef, JSON.stringify(clean))
      return clean
    })
  }

  async function upsertAccount({ credential, name, uid, source, signal, guard }) {
    const clean = sanitizeCredential(credential)
    if (!clean) throw new Error('凭据格式无效')
    return serialized(async () => {
      signal?.throwIfAborted()
      guard?.()
      if (disposed) throw new Error('请求已结束')
      const { entries, corrupted } = await readIndex({ requireComplete: Boolean(spec.releaseCredential) })
      if (corrupted) throw new Error('账号索引异常，请先检查存储')
      const cleanUid = text(uid, 120)
      const existing = cleanUid ? entries.find(entry => entry.uid === cleanUid) : null
      if (existing) {
        if (existing.cleanupPending) throw new Error('账号正在清理，请稍后重试')
        const previous = (spec.mergeCredential || spec.releaseCredential) ? await readAccountCredential(existing) : null
        const next = spec.mergeCredential
          ? sanitizeCredential(spec.mergeCredential(previous, clean))
          : clean
        if (!next) throw new Error('凭据格式无效')
        await writeRaw(existing.credentialRef, JSON.stringify(next))
        const commitId = randomUUID()
        const updated = {
          ...existing,
          name: text(name, 80) || existing.name,
          source: ['browser', 'sms', 'local', 'credential'].includes(source) ? source : existing.source,
          commitId,
        }
        await writeIndex(entries.map(entry => entry.id === existing.id ? updated : entry))
        await releaseUnusedCredential(previous)
        const ownership = ++ownershipSequence
        accountOwnership.set(existing.id, ownership)
        return { entry: updated, created: false, ownership, commitId }
      }
      if (entries.length >= maxAccounts) throw new Error(`最多支持 ${maxAccounts} 个账号`)
      const entry = {
        id: generateAccountId(entries),
        credentialRef: generateCredentialRef(entries),
        name: text(name, 80) || cleanUid || `${spec.title} 账号 ${entries.length + 1}`,
        uid: cleanUid,
        deviceId: randomBytes(16).toString('hex'),
        ...consentFields({}),
        enabled: true,
        commitId: randomUUID(),
        source: ['browser', 'sms', 'local', 'credential'].includes(source) ? source : 'browser',
        createdAt: Date.now(),
      }
      await writeRaw(entry.credentialRef, JSON.stringify(clean))
      try {
        await writeIndex([...entries, entry])
      } catch (error) {
        // 索引是账号存在性的唯一来源；写索引失败时不能留下可被误采纳的孤儿凭据。
        try { await deleteRaw(entry.credentialRef) } catch (cleanupError) {
          logger?.warn?.(`[managed:${id}] 登录失败后暂未能清理未引用的账号凭据`)
        }
        throw error
      }
      const ownership = ++ownershipSequence
      accountOwnership.set(entry.id, ownership)
      return { entry, created: true, ownership, commitId: entry.commitId }
    })
  }

  function makeAccountHandle(entry, operation = 'read', beforeFetch) {
    const ownership = accountOwnership.get(entry.id) ?? 0
    const accessEpoch = accountAccessEpoch.get(entry.id) ?? 0
    const commitId = entry.commitId ?? ''
    const sameAccount = row => {
      if (row.id !== entry.id || row.credentialRef !== entry.credentialRef || (row.commitId ?? '') !== commitId) return false
      // 勾选变化后，禁止旧请求带着先前的选择出站，包含续期后的重试。
      if (row.dataPolicyAgreed !== entry.dataPolicyAgreed) throw new Error(`${spec.title}：数据使用偏好已更改，请重新发起请求`)
      return true
    }
    const isAccountPresent = async () => {
      if (disposed || (accountOwnership.get(entry.id) ?? 0) !== ownership) return false
      const { entries, corrupted } = await readIndex()
      if (corrupted) return false
      return !disposed && entries.some(sameAccount)
    }
    const isAccountCurrent = async () => {
      if (disposed || (accountOwnership.get(entry.id) ?? 0) !== ownership) return false
      const { entries, corrupted } = await readIndex()
      if (corrupted) return false
      return !disposed && (!pauseDisabledAccounts || (accountAccessEpoch.get(entry.id) ?? 0) === accessEpoch) &&
        entries.some(row => sameAccount(row) && row.enabled !== false)
    }
    return {
      entry,
      operation,
      stateDir,
      ...(spec.runtimeExe ? { runtimeExe: spec.runtimeExe } : {}),
      async fetch(input, init) {
        // 只看操作性质，不用 HTTP 动词猜（有的渠道只读钱包也要 POST）。声明完全
        // 停用的账号，读操作还须在每一次真正出站前复核，防止在途续期/补查越过开关。
        const current = operation === 'write' || pauseDisabledAccounts ? await isAccountCurrent() : await isAccountPresent()
        if (!current) throw new Error(`${spec.title}：账号已停用或已移除`)
        beforeFetch?.()
        return fetchImpl(input, init)
      },
      transportScope,
      taskScope,
      signal: transportLifetime.signal,
      isAccountPresent,
      isAccountCurrent,
      async isRouteCurrent() {
        return channelState.enabled && await isAccountCurrent() && channelState.enabled
      },
      getCredential: () => readAccountCredential(entry),
      saveCredential: (next, expected) => saveAccountCredential(entry.id, entry.credentialRef, next, expected, ownership, commitId),
      saveCredentialPatch: (patch, expected) => patchAccountCredential(entry.id, entry.credentialRef, patch, expected, ownership, commitId),
    }
  }

  // ---- 模型目录与适配器发布 ----
  function fallbackCatalog() {
    return (Array.isArray(spec.fallbackModels) ? spec.fallbackModels : []).map(publicManagedModel).filter(Boolean)
  }

  const CATALOG_TTL_MS = 10 * 60_000
  const currentCatalog = () => ({ rows: catalogSource !== 'fallback' || catalogRows.length ? catalogRows : fallbackCatalog(), source: catalogSource })

  async function loadCatalog({ force = false, signal, publish = false } = {}) {
    if (!hasModels) return { rows: [], source: 'fallback' }
    // ⚠️ TTL / 在途检查与 generation 自增必须保持同步：refreshModels 在调用后立刻
    // 同步捕获 ticket，若在其前插入 await 会拿到旧 generation，破坏并发刷新与写后注册。
    // bootReady 的对齐放进作业内部（call/collectSnapshot 已先行 await）。
    if (!force && (catalogSource === 'remote' || sourcedCatalog) && Date.now() - catalogAt < CATALOG_TTL_MS) {
      return currentCatalog()
    }
    if (!force && catalogJob) {
      // 有中间态磁盘缓存时不等在途远端，立刻返回缓存让界面秒显。
      if (catalogRows.length) return currentCatalog()
      return catalogJob
    }
    const generation = ++catalogGeneration
    const job = (async () => {
      await bootReady
      // 公开产品目录与账号授权是两回事：即使池里有旧账号/失效凭据，也只匿名请求一次。
      const index = spec.publicCatalog === true ? { entries: [] } : await readIndex()
      if (unionCatalogs && index.corrupted) return currentCatalog()
      const eligible = index.entries
      const enabledEntries = eligible.filter(entry => entry.enabled !== false)
      let remote = null
      let nextSource = 'remote'
      const blocked = []
      if (unionCatalogs && typeof spec.fetchModels === 'function') {
        // 并集模式：逐个启用账号拉取，不再「第一份成功即停」。单账号失败保留其
        // 上次目录（证据滞后但选号有故障切换兜底）；成功返回空目录是权威结果
        //（acceptEmptyCatalog），该账号不再贡献模型。结果先收进本地 map，
        // 应用前复核 generation，删号/禁用触发的重建不会让旧作业复活已移除账号。
        const fetched = new Map()
        for (const entry of enabledEntries) {
          signal?.throwIfAborted()
          if (disposed || generation !== catalogGeneration) return currentCatalog()
          const cred = await readAccountCredential(entry)
          if (!cred) continue
          try {
            const handle = makeAccountHandle(entry)
            const result = sourcedCatalog
              ? await spec.fetchAccountCatalog(handle, { signal, hasPrevious: accountCatalogRows.has(entry.id) })
              : { rows: await spec.fetchModels(handle, { signal }), source: 'remote' }
            if (result?.source !== 'remote') nextSource = 'cached'
            const raw = result?.rows
            if (!Array.isArray(raw)) continue
            const parsed = raw.map(publicManagedModel).filter(Boolean)
            if (!parsed.length && spec.acceptEmptyCatalog !== true) continue
            fetched.set(entry.id, parsed)
          } catch { if (sourcedCatalog) nextSource = 'cached' }
        }
        signal?.throwIfAborted()
        if (disposed || generation !== catalogGeneration) return currentCatalog()
        if (fetched.size || (sourcedCatalog && enabledEntries.length)) {
          hasAccountEvidence = true
          for (const [accountId, rows] of fetched) accountCatalogRows.set(accountId, rows)
          for (const accountId of [...accountCatalogRows.keys()]) {
            if (!eligible.some(entry => entry.id === accountId)) accountCatalogRows.delete(accountId)
          }
          remote = mergeAccountCatalogs(enabledEntries.map(entry => entry.id), accountCatalogRows)
          // 不把离线表写进账号证据。若已有明确空目录，也不得用兜底表复活。
          if (sourcedCatalog && !enabledEntries.some(entry => accountCatalogRows.has(entry.id))) {
            nextSource = 'fallback'
            remote = fallbackCatalog()
          }
        }
      } else if (typeof spec.fetchModels === 'function') {
        const candidates = enabledEntries.length ? enabledEntries : eligible
        for (const entry of candidates) {
          signal?.throwIfAborted()
          const cred = await readAccountCredential(entry)
          if (!cred) continue
          try {
            const raw = await spec.fetchModels(makeAccountHandle(entry), { signal })
            const parsed = (Array.isArray(raw) ? raw : []).map(publicManagedModel).filter(Boolean)
            if (parsed.length) { remote = parsed; break }
            if (spec.acceptEmptyCatalog === true && Array.isArray(raw)) remote = []
          } catch (error) {
            // 不回传上游错误。即使另一个账号成功，也保留当前账号明确的拒绝原因。
            if (capabilities?.dataPolicyConsent && error?.code === 'data_policy_required') blocked.push(entry.id)
          }
        }
        if (!remote && !candidates.length && spec.publicCatalog === true) {
          try {
            const raw = await spec.fetchModels({ entry: null, fetch: fetchImpl, getCredential: async () => null, saveCredential: async () => false }, { signal })
            const parsed = (Array.isArray(raw) ? raw : []).map(publicManagedModel).filter(Boolean)
            if (parsed.length || (Array.isArray(raw) && spec.acceptEmptyCatalog === true)) remote = parsed
          } catch {}
        }
      }
      signal?.throwIfAborted()
      if (disposed || generation !== catalogGeneration) return currentCatalog()
      policyBlocked = blocked
      if (remote !== null) {
        const changed = JSON.stringify(currentCatalog().rows) !== JSON.stringify(remote)
        catalogRows = remote
        catalogSource = nextSource
        catalogAt = Date.now()
        // 保持磁盘写入顺序；较新目录永远最后落盘。逐账号证据先写、并集后写：
        // 中途崩溃时重启可用逐账号证据按索引重建并集（见 bootReady）。
        const accountSnapshot = unionCatalogs ? new Map(accountCatalogRows) : null
        catalogWrites = catalogWrites.then(async () => {
          if (accountSnapshot) await saveAccountCatalogs(accountCatalogFile, catalogScope, accountSnapshot)
          await saveCatalogCache(catalogFile, nextSource === 'fallback' ? [] : remote, catalogScope, catalogCacheOptions)
        }).catch(() => {})
        await catalogWrites
        if (publish && (changed || !registered) && channelState.enabled && !signal?.aborted && generation === catalogGeneration) {
          const models = await modelSettings.list(remote)
          if (!signal?.aborted) await syncRegistration(models, generation).catch(() => {})
        }
      } else if (catalogSource !== 'fallback') {
        catalogSource = 'cached'
      } else if (!catalogRows.length) {
        catalogRows = fallbackCatalog()
        catalogSource = 'fallback'
      }
      return currentCatalog()
    })().finally(() => { if (catalogJob === job) catalogJob = null })
    catalogJob = job
    // 非强制刷新且已有磁盘中间态缓存：立即返回缓存，远端拉取在后台静默完成并自动更新适配器。
    if (!force && catalogRows.length && catalogSource === 'cached') {
      void job.then(async res => {
        if (!publish && !disposed && generation === catalogGeneration && res.source === 'remote') {
          const models = await modelSettings.list(res.rows)
          await syncRegistration(models, generation).catch(() => {})
        }
      }).catch(() => {})
      return currentCatalog()
    }
    return job
  }

  // 账号集合变化（删号 / 启停）后，用逐账号证据本地重建并集：不打上游、
  // 立即收缩或恢复模型列表。同时让在途目录作业失效（其账号快照已过期）。
  // 严格收缩：并集只来自**启用账号**的证据 —— 某模型的全部支持者被禁用/删除后，
  // 该模型必须立即从并集消失，不残留旧并集；无证据的启用账号不贡献模型。
  // 即使是首次采集（无侧车），账号集合也已变更；不能将旧并集或晚到的首批
  // 响应归给剩下的账号。无归属证据则显示空目录，之后只凭仍启用账号的新证据恢复。
  // 只在索引写入成功后，用同一写队列里的完整索引重建；不把一次存储错误当成空账号。
  async function rebuildUnionFromAccounts(entries) {
    if (!unionCatalogs) return
    catalogGeneration += 1
    catalogAccountsEpoch += 1
    regGeneration += 1
    catalogJob = null // 新采集不能等待/采纳已撤权的旧作业。
    if (disposed) return
    hasAccountEvidence = true
    for (const accountId of [...accountCatalogRows.keys()]) {
      if (!entries.some(entry => entry.id === accountId)) accountCatalogRows.delete(accountId)
    }
    const enabledIds = entries.filter(entry => entry.enabled !== false).map(entry => entry.id)
    catalogAt = 0
    catalogRows = mergeAccountCatalogs(enabledIds, accountCatalogRows)
    catalogSource = 'cached'
    const accountSnapshot = new Map(accountCatalogRows)
    const rows = catalogRows
    catalogWrites = catalogWrites.then(async () => {
      await saveAccountCatalogs(accountCatalogFile, catalogScope, accountSnapshot)
      await saveCatalogCache(catalogFile, rows, catalogScope, catalogCacheOptions)
    }).catch(() => {})
    await catalogWrites
  }

  function releaseRegistration() {
    if (registration) {
      try { registration() } catch {}
      registration = null
    }
    registered = false
  }

  async function selectTransport(modelId, request, excludeIds = new Set(), model) {
    if (!channelState.enabled || disposed) throw new Error(`${spec.title}：模型提供方已关闭`)
    const { entries } = await readIndex()
    const enabledEntries = entries.filter(entry => entry.enabled !== false && entry.cleanupPending !== true && !excludeIds.has(entry.id))
    if (!enabledEntries.length) throw new Error(`${spec.title}：尚未添加可用账号`)
    // 并集渠道：先按「该账号目录里有没有这个模型」过滤，再进限流过滤与智能选号排序。
    // 有逐账号证据时，只允许「已知提供该模型」的账号服务：未知账号与已知缺失账号
    // 绝不抢在已知支持者之前；全部已知缺失即拒绝（零出站），不给固定旧模型或
    // 全空目录任何出站机会。仅「从未取得任何证据」（仅旧缓存 / 升级 / 侧车损坏）
    // 才兼容回退全量候选，由故障切换兜底 —— 该回退不能越过已知限制。
    let candidates = enabledEntries
    // 同名模型也可能分别走普通、教育或其他权益渠道。不能借另一账号的渠道，
    // 也不能在换号时把已选权益模型静默切到普通计费。
    const routeKey = spec.catalogRouteKey?.(model)
    const matchesCatalog = entry => {
      const rows = sourcedCatalog && catalogSource === 'fallback' ? fallbackCatalog() : accountCatalogRows.get(entry.id)
      return rows?.some(row => row.id === modelId && (routeKey === undefined || spec.catalogRouteKey(row, model) === routeKey))
    }
    if (unionCatalogs && (hasAccountEvidence || routeKey)) {
      // 证据已建立或因启停/移除失去归属后，空结果也是权威的；不可让旧适配器、
      // 固定的旧模型或 429 换号在剩余候选全无该模型证据时回到无侧车兼容模式。
      candidates = enabledEntries.filter(matchesCatalog)
      if (!candidates.length) throw new Error(`${spec.title}：当前可选账号均不提供该模型，请刷新目录`)
    }
    const now = Date.now()
    const healthy = candidates.filter(entry => cooldownUntil(entry.id, modelId) <= now)
    // 作用域已声明的渠道禁止回选冷却号；本地等待取所有可用候选中最早的恢复时间。
    if (!healthy.length && scopedRateLimits) {
      throw new ManagedPoolCooldown(spec.title, Math.min(...candidates.map(entry => cooldownUntil(entry.id, modelId))) - now)
    }
    if (!healthy.length && spec.retryRateLimited === false) throw new Error(`${spec.title}：当前可用账号仍在限流中`)
    const pool = healthy.length ? healthy : candidates
    if (typeof spec.createTransport !== 'function') {
      throw new Error(`${spec.title}：推理传输层未实现`)
    }
    const baseOrder = pool.map(entry => entry.id)
    const order = healthy.length && deps.quotaAccountOrder ? deps.quotaAccountOrder(id, baseOrder, { modelId, model }) : baseOrder
    const accounts = new Map(pool.map(entry => [entry.id, entry]))
    // 「自动避开有问题路由」：渠道声明 `blockedRoute` 且开关打开时，已知受限的账号
    // 在选号阶段就被跳过（403 是出站才发生的，那时账号已被选中、请求已经浪费）。
    const avoidBlocked = typeof spec.blockedRoute === 'function' && deps.avoidRestrictedRoute?.(id) === true
    let lastError = null
    let blockedCount = 0
    // 按候选顺序逐账号故障切换：凭据缺失或初始化失败时自动尝试下一个账号。
    for (const accountId of order) {
      const picked = accounts.get(accountId)
      if (!picked) continue
      const handle = makeAccountHandle(picked)
      if (avoidBlocked) {
        const blocked = await spec.blockedRoute(handle).catch(() => undefined)
        if (blocked) { blockedCount += 1; continue }
      }
      const cred = await handle.getCredential()
      if (!cred) {
        lastError = new Error(`${spec.title}：账号凭据缺失，请重新登录`)
        continue
      }
      const isRouteCurrent = !spec.lockModelSelection ? handle.isRouteCurrent : async () => {
        if (!await handle.isRouteCurrent() || !model) return false
        // 排队/子进程启动期间可能撤回模型、切换到低用量档，不能授权旧 descriptor 出站。
        const rows = await modelSettings.list(currentCatalog().rows)
        return channelState.enabled && !disposed && rows.some(row => row.enabled && !row.contextUnavailable && row.id === modelId && row.contextWindow === model.contextWindow)
      }
      try {
        // 选号后还可能异步签名、排队或重签重试；只在 selectTransport 或
        // baseTransport.fetch 入口检查都过早。仅对推理 handle 的实际出站复核账号，
        // 不改变关闭提供方时目录、额度等管理操作仍然可用的语义。
        // 受托 SDK 可能自行发送请求。对其提供与 handle.fetch 相同的目录复核。
        const catalogCurrent = () => !unionCatalogs || (!sourcedCatalog && routeKey === undefined) ||
          (!hasAccountEvidence && !routeKey) || matchesCatalog(picked)
        const baseTransport = await spec.createTransport({
          ...handle,
          isRouteCurrent: async () => await isRouteCurrent() && catalogCurrent(),
          async fetch(input, init) {
            if (!await isRouteCurrent()) {
              if (disposed || !channelState.enabled) throw new Error(`${spec.title}：模型提供方已关闭`)
              throw new Error(`${spec.title}：账号已停用或已移除`)
            }
            if (!catalogCurrent()) {
              throw new Error(`${spec.title}：模型权益已变更，请刷新目录`)
            }
            // 签名/读请求体/换票期间，同池的另一请求可能刚标记了限流。已提交的请求不能撤回，
            // 但尚未出站的必须在最后一刻再看作用域，不能借早先已选到这个号绕过冷却。
            if (scopedRateLimits) {
              const left = cooldownUntil(picked.id, modelId) - Date.now()
              if (left > 0) throw new ManagedPoolCooldown(spec.title, left)
            }
            init?.signal?.throwIfAborted()
            return fetchImpl(input, init)
          },
        }, { modelId, request })
        deps.noteQuotaAccount?.(id, picked.id, modelId)
        return {
          accountId: picked.id,
          markRateLimited(ms = 60_000, scope = 'account-model') {
            const key = scope === 'provider' ? '' : scope === 'account' ? picked.id : `${picked.id}:${modelId}`
            // 并发的短窗口不能缩短已经收到的长窗口。
            rateLimitedUntil.set(key, Math.max(rateLimitedUntil.get(key) ?? 0, Date.now() + Math.max(5_000, ms)))
          },
          // 兜底：未识别失败按账号×模型累计，连续到阈值即冷却该号并强制换号。
          // 仅当池内还有其它启用账号时才触发（单账号保持原行为，避免「无号可用」）。
          noteFailure() {
            const key = `${picked.id}:${modelId}`
            const n = (consecutiveFailures.get(key) ?? 0) + 1
            if (n < FALLBACK_FAILURE_THRESHOLD) { consecutiveFailures.set(key, n); return false }
            consecutiveFailures.delete(key)
            if (!entries.some(e => e.enabled !== false && e.cleanupPending !== true && e.id !== picked.id)) return false
            rateLimitedUntil.set(key, Math.max(rateLimitedUntil.get(key) ?? 0, Date.now() + FALLBACK_COOLDOWN_MS))
            return true
          },
          noteSuccess() { consecutiveFailures.delete(`${picked.id}:${modelId}`) },
          ...baseTransport,
          fetch(input, options, context) {
            if (!channelState.enabled || disposed) throw new Error(`${spec.title}：模型提供方已关闭`)
            return baseTransport.fetch(input, options, context)
          },
        }
      } catch (err) {
        lastError = err
      }
    }
    throw lastError ?? new Error(blockedCount
      ? `${spec.title}：全部账号的路由检测未通过，已按设置避开`
      : `${spec.title}：当前没有可用于推理的账号`)
  }

  async function syncRegistration(describedRows, catalogTicket) {
    // 目录是展示事实，不是传输实现。没有模型能力或没有真实传输都不能挂载适配器。
    if (!hasModels || typeof spec.createTransport !== 'function') return false
    const current = () => !disposed && (catalogTicket === undefined || catalogTicket === catalogGeneration)
    if (!current()) return false
    const ticket = ++regGeneration
    const llm = serviceOf(ctx, 'llm')
    if (!llm || typeof llm.registerAdapter !== 'function') return false
    const { entries } = await readIndex()
    if (!current() || ticket !== regGeneration) return false
    if (!channelState.enabled || !entries.some(entry => entry.enabled !== false && entry.cleanupPending !== true)) {
      if (!registered) return false
      releaseRegistration()
      llm.emitAdaptersUpdated?.()
      return false
    }
    const rows = (describedRows ?? await modelSettings.list((await loadCatalog()).rows)).filter(row => !row.contextUnavailable)
    if (!current() || ticket !== regGeneration) return false
    if (!rows.some(row => row.enabled)) {
      releaseRegistration()
      llm.emitAdaptersUpdated?.()
      return false
    }
    const byModelId = new Map(rows.map(row => [row.id, row]))
    const built = await adapterFactory({
      spec,
      rows,
      selectTransport: (modelId, request, excluded) => selectTransport(modelId, request, excluded, byModelId.get(modelId)),
      get: name => serviceOf(ctx, name),
      providerId,
      // 低余额换号判据（宿主注入，只读已采集快照）：出错时余额 < 50 即换号。
      lowBalanceAccount: deps.lowBalanceAccount,
    })
    // 异步边界后复核：防止 await 期间发生 logout / setEnabled(false) / dispose 复活注册。
    const latest = await readIndex()
    const stillValid = current() && ticket === regGeneration && channelState.enabled
      && latest.entries.some(entry => entry.enabled !== false && entry.cleanupPending !== true)
    if (!stillValid) {
      built?.adapter?.dispose?.()
      return false
    }
    releaseRegistration()
    const providerIds = Array.isArray(built?.providerIds) && built.providerIds.length ? built.providerIds : [providerId]
    const adapterObj = built?.adapter ?? built
    const disposer = llm.registerAdapter(providerIds, adapterObj)
    registration = typeof disposer === 'function' ? disposer : () => disposer?.dispose?.()
    registered = true
    llm.emitAdaptersUpdated?.()
    return true
  }

  // 取消补偿失败的行以禁用态持久保留；新实例读到后可继续完成清理。
  async function retryPendingCompensations() {
    const { entries, corrupted } = await readIndex()
    if (corrupted) return
    for (const entry of entries.filter(row => row.cleanupPending === true)) {
      await removeAccountRecord(entry.id, {
        release: false, missingOk: true, compensate: true, expectedCommitId: entry.commitId ?? '',
      }).catch(() => {})
    }
  }

  async function collectSnapshot(signal) {
    if (disposed) throw new Error('请求已结束')
    signal?.throwIfAborted()
    await bootReady
    await retryPendingCompensations()
    const { entries, corrupted } = await readIndex()
    if (corrupted) throw new Error('账号存储暂不可读')
    const accounts = await Promise.all(entries.map(async entry => {
      signal?.throwIfAborted()
      const handle = makeAccountHandle(entry)
      const consent = consentFields(entry)
      const cred = await handle.getCredential()
      if (!cred) {
        return {
          id: entry.id, name: entry.name, uid: entry.uid, enabled: entry.enabled !== false, ...consent,
          source: entry.source, signedIn: false, plan: '', balance: null, windows: [],
          updatedAt: null, error: 'credential_error',
        }
      }
      if (typeof spec.fetchUsage !== 'function' || (pauseDisabledAccounts && entry.enabled === false)) {
        return {
          id: entry.id, name: entry.name, uid: entry.uid, enabled: entry.enabled !== false, ...consent,
          source: entry.source, signedIn: true, plan: '', balance: null, windows: [],
          updatedAt: null, error: '',
        }
      }
      try {
        const usage = await spec.fetchUsage(handle, { signal })
        // 钱包可以附带明确的官网签到回执。只从本次上游读取采纳，不从 RPC 载荷或快照恢复；
        // 回执不是余额。等待期间若重登/移除账号则丢弃，账号写锁只保护本地记账，不锁上游。
        if (!usage?.error && usage?.signedIn !== false && usage?.checkinReceipt && deps.onCheckinReceipt) {
          await serialized(async () => {
            const current = pauseDisabledAccounts ? await handle.isAccountCurrent() : await handle.isAccountPresent()
            if (current && !signal?.aborted) await deps.onCheckinReceipt(entry.id, usage.checkinReceipt)
          }).catch(() => logger?.warn?.('[unified-router] 官网签到回执同步失败，已保留额度读数'))
        }
        const windows = (Array.isArray(usage?.windows) ? usage.windows : []).slice(0, 16).map(publicManagedWindow).filter(Boolean)
        const error = typeof usage?.error === 'string' && MANAGED_ERROR_CODES.has(usage.error) ? usage.error : ''
        const routeObservation = (spec.projectRouteObservation ?? projectRouteObservation)(usage?.routeObservation)
        return {
          id: entry.id,
          name: text(usage?.name, 80) || entry.name,
          uid: text(usage?.uid, 120) || entry.uid,
          enabled: entry.enabled !== false,
          ...consent,
          ...spec.managedServiceFields?.(id, usage?.serviceInfo),
          source: entry.source,
          signedIn: usage?.signedIn !== false,
          plan: text(usage?.plan, 120),
          balance: finite(usage?.balance),
          unit: text(usage?.unit, 24),
          windows,
          updatedAt: usage?.updatedAt === null || error === 'upstream_error' ? null : finite(usage?.updatedAt) ?? Date.now(),
          error,
          ...(routeObservation ? { routeObservation } : {}),
        }
      } catch {
        return {
          id: entry.id, name: entry.name, uid: entry.uid, enabled: entry.enabled !== false, ...consent,
          source: entry.source, signedIn: true, plan: '', balance: null, windows: [],
          updatedAt: null, error: 'upstream_error',
        }
      }
    }))
    // 顺手同步一次模型适配器注册（仅首次或状态变化时生效）
    if (accounts.some(account => account.signedIn && account.enabled) && channelState.enabled && !registered) {
      await syncRegistration().catch(() => {})
    }
    return {
      provider: id,
      enabled: channelState.enabled,
      registered,
      authMethods: Array.isArray(spec.authMethods) ? spec.authMethods : ['browser'],
      credentialHint: text(spec.credentialHint, 160),
      accounts,
      // 设备授权链接本身也可能携带公开用户码。仅即时登录轮询能取完整链接，不让普通快照带出。
      loginUrl: capabilities?.loginUserCodeOrigin || capabilities?.loginUrlEphemeral ? '' : activeLoginUrl,
    }
  }

  async function requireAccount(accountId, { enabled = true } = {}) {
    const { entries, corrupted } = await readIndex()
    if (corrupted) throw new Error('账号索引异常')
    const target = entries.find(entry => entry.id === accountId)
    if (!target) throw new Error('账号已变化，请刷新后重试')
    if (enabled && target.enabled === false) throw new Error('账号已停用')
    return target
  }

  // 普通 logout 先删索引、再清凭据；失败恢复原索引，用户可重试。
  // 取消登录的补偿相反：先把提交标记匹配的账号隔离为禁用待清理，再删凭据、最后删行。
  // 这样一次 unset 失败不会把取消的新号恢复成 enabled，后续实例也可凭持久标记重试。
  async function removeAccountRecord(accountId, { release = true, missingOk = false, signal, expectedOwnership, expectedCommitId, beforeRemove, compensate = false } = {}) {
    return serialized(async () => {
      signal?.throwIfAborted()
      if (expectedOwnership !== undefined && (accountOwnership.get(accountId) ?? 0) !== expectedOwnership) return null
      const { entries, corrupted, raw } = await readIndex({ requireComplete: Boolean(spec.releaseCredential) })
      if (corrupted) throw new Error('账号索引异常')
      const target = entries.find(entry => entry.id === accountId)
      if (!target) {
        accountOwnership.delete(accountId)
        if (missingOk) return null
        throw new Error('账号已变化，请刷新后重试')
      }
      if (expectedCommitId !== undefined && (target.commitId ?? '') !== expectedCommitId) return null
      // 只有目标存在后才允许 logout 中止当前登录，避免无效 id 中断另一段登录。
      beforeRemove?.()
      const removed = spec.releaseCredential ? await readAccountCredential(target) : null
      if (compensate) {
        const readCommittedTarget = async () => {
          const latest = await readIndex({ requireComplete: Boolean(spec.releaseCredential) })
          if (latest.corrupted) throw new Error('账号索引异常')
          const row = latest.entries.find(entry => entry.id === accountId)
          if (!row || row.credentialRef !== target.credentialRef ||
              expectedCommitId !== undefined && (row.commitId ?? '') !== expectedCommitId) return null
          return latest
        }
        if (!target.cleanupPending || target.enabled !== false) {
          const isolatedEntries = entries.map(entry => entry.id === accountId
            ? { ...entry, enabled: false, cleanupPending: true }
            : entry)
          await writeIndex(isolatedEntries)
          await rebuildUnionFromAccounts(isolatedEntries)
        }
        // 隔离写完后在共享队列内再次核对持久提交标记，然后才允许 unset。
        const isolated = await readCommittedTarget()
        if (!isolated) return null
        try {
          await deleteRaw(target.credentialRef)
        } catch {
          logger?.warn?.(`[managed:${id}] 已取消账号的凭据清理失败，账号保持停用，可重试`)
          throw new Error('退出登录失败，请重试')
        }
        // unset 后删行前再核对一次，防止任何外部写入在此期间接管同一账号。
        const afterUnset = await readCommittedTarget()
        if (!afterUnset) return null
        const remaining = afterUnset.entries.filter(entry => entry.id !== accountId)
        await writeIndex(remaining)
        await rebuildUnionFromAccounts(remaining)
      } else {
        const remaining = entries.filter(entry => entry.id !== accountId)
        await writeIndex(remaining)
        // 索引是授权边界。不能等清凭据或远端首轮采集完成，才使旧目录的代次作废。
        await rebuildUnionFromAccounts(remaining)
        try {
          await deleteRaw(target.credentialRef)
        } catch {
          let restored = false
          try { await writeRaw(accountsRef, raw); restored = true } catch {}
          logger?.warn?.(`[managed:${id}] 账号凭据清理失败${restored ? '，已恢复账号索引，可重试' : '，索引恢复也失败，请检查存储'}`)
          throw new Error('退出登录失败，请重试')
        }
      }
      accountOwnership.delete(accountId)
      accountAccessEpoch.delete(accountId)
      if (release) await releaseUnusedCredential(removed)
      const latest = await readIndex()
      if (latest.corrupted || latest.entries.some(entry => entry.id === accountId || entry.credentialRef === target.credentialRef)) {
        throw new Error('账号已变化，请刷新后重试')
      }
      return target
    })
  }

  async function commitLogin(result, source, signal, generation) {
    signal?.throwIfAborted()
    if (generation !== loginGeneration) throw new Error('请求已结束')
    const { entry, created, ownership, commitId } = await upsertAccount({
      credential: result.credential,
      name: result.name,
      uid: result.uid,
      source,
      signal,
      guard: () => {
        signal?.throwIfAborted()
        if (generation !== loginGeneration) throw new Error('请求已结束')
      },
    })
    const discardIfStale = async () => {
      if (!signal?.aborted && generation === loginGeneration) return false
      if (created) {
        await removeAccountRecord(entry.id, {
          release: false, missingOk: true, compensate: true, expectedOwnership: ownership, expectedCommitId: commitId,
        }).catch(() => {
          logger?.warn?.(`[managed:${id}] 已取消登录提交的账号暂未能清理，请检查存储`)
        })
        // 只有本次提交确已移除或隔离时才重建/重注册；若新实例已接管（标记变化），
        // 旧实例不能把新号重新注册，也不能把它卷进自己的补偿清理。
        const latest = await readIndex().catch(() => null)
        const current = latest?.entries.find(row => row.id === entry.id)
        if (latest && !latest.corrupted && (!current || current.commitId === commitId && current.enabled === false)) {
          await syncRegistration().catch(() => false)
        }
      }
      signal?.throwIfAborted()
      throw new Error('请求已结束')
    }
    await discardIfStale()
    await loadCatalog({ force: true, signal }).catch(() => {})
    await discardIfStale()
    const isReg = await syncRegistration().catch(() => false)
    await discardIfStale()
    return { provider: id, id: entry.id, signedIn: true, name: entry.name, uid: entry.uid, enabled: channelState.enabled, registered: isReg, source,
      ...(entry.enabled === false ? { accountEnabled: false } : {}) }
  }

  async function call(method, payload = {}, signal) {
    if (disposed) throw new Error('请求已结束')
    signal?.throwIfAborted()
    if (payload.provider !== id) throw new Error('不支持此渠道')
    await bootReady
    if (!hasModels && (method === 'managed.models' || method === 'managed.refreshModels' ||
        method === 'managed.setEnabled' || MANAGED_MODEL_WRITES.includes(method))) throw new Error('该渠道不提供模型路由')

    if (method === 'managed.snapshot') {
      if (payload.localOnly === true) return { provider: id, ...loginState() }
      return collectSnapshot(signal)
    }

    if (method === 'managed.routeStatus') {
      if (typeof spec.routeStatus !== 'function') return { accounts: [] }
      const { entries, corrupted } = await readIndex()
      if (corrupted) throw new Error('账号存储暂不可读')
      const accounts = await Promise.all(entries.filter(entry => !pauseDisabledAccounts || entry.enabled !== false).map(async entry => ({
        accountId: entry.id,
        ...await spec.routeStatus(makeAccountHandle(entry)),
      })))
      signal?.throwIfAborted()
      return { accounts }
    }

    if (method === 'managed.relayFrame') {
      if (typeof spec.relayFrame !== 'function') throw new Error('该渠道不支持浏览器转接')
      const frame = await spec.relayFrame({ signal })
      return frame ?? { image: '', url: '', width: 0, height: 0 }
    }

    if (method === 'managed.relayInput') {
      if (typeof spec.relayInput !== 'function') throw new Error('该渠道不支持浏览器转接')
      return await spec.relayInput(payload)
    }

    if (method === 'managed.routeCheck') {
      if (typeof spec.checkRoute !== 'function') throw new Error('该渠道不支持路由检测')
      const entry = await requireAccount(text(payload.accountId, 64))
      // `force`：这是用户在设置页显式点的检测，必须重新取证（不返回暂缓期的缓存结论）。
      const route = (spec.projectRouteObservation ?? projectRouteObservation)(await spec.checkRoute(makeAccountHandle(entry, 'write'), { signal, force: true }))
      signal?.throwIfAborted()
      await requireAccount(entry.id)
      return { accountId: entry.id, ...(route ? { routeObservation: route } : {}) }
    }

    if (method === 'managed.models' || method === 'managed.refreshModels') {
      const force = method === 'managed.refreshModels'
      const loading = loadCatalog({ force, signal, publish: !force })
      const ticket = catalogGeneration
      const initial = await loading
      signal?.throwIfAborted()
      if (!force) return { provider: id, models: await modelSettings.list(initial.rows), source: initial.source, ...catalogNotices() }
      // 已被取代的显式读取跟随最新作业，旧请求不再发布目录或适配器。
      for (;;) {
        if (ticket !== catalogGeneration && catalogJob) await catalogJob
        signal?.throwIfAborted()
        const current = catalogGeneration
        const { rows, source } = currentCatalog()
        const models = await modelSettings.list(rows)
        if (ticket === current) await syncRegistration(models, ticket).catch(() => {})
        signal?.throwIfAborted()
        if (current === catalogGeneration && (ticket === current || !catalogJob)) return { provider: id, models, source, ...catalogNotices() }
      }
    }

    if (MANAGED_MODEL_WRITES.includes(method)) {
      const accountsEpoch = catalogAccountsEpoch
      const models = await modelSettings.change(method, payload, () => currentCatalog().rows, signal)
      if (accountsEpoch !== catalogAccountsEpoch) return { provider: id, models: await modelSettings.list(currentCatalog().rows), source: catalogSource, ...catalogNotices() }
      await syncRegistration(models).catch(() => {})
      return { provider: id, models, source: catalogSource, ...catalogNotices() }
    }

    if (method === 'managed.setEnabled') {
      if (typeof payload.enabled !== 'boolean') throw new Error('渠道开关无效')
      await serialized(() => { signal?.throwIfAborted(); return writeChannelState(payload.enabled) })
      const isReg = await syncRegistration().catch(() => false)
      return { provider: id, enabled: channelState.enabled, registered: isReg }
    }

    if (method === 'managed.login') {
      if (payload.sms !== undefined) {
        const submitOnly = typeof spec.loginWithSmsCode === 'function'
        if (!submitOnly && (typeof spec.beginSmsLogin !== 'function' || typeof spec.completeSmsLogin !== 'function')) throw new Error('该渠道不支持短信登录')
        if (activeLogin) throw new Error('已有登录正在进行')
        const sms = object(payload.sms)
        const controller = new AbortController()
        activeLogin = controller
        const generation = loginGeneration
        const loginSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
        loginSignal.addEventListener('abort', clearLoginChallenge, { once: true })
        try {
          // 验证码由用户在官网申请。此分支没有发送、轮询或重试步骤。
          if (submitOnly) {
            const result = await spec.loginWithSmsCode({
              fetch: fetchImpl, stateDir, signal: loginSignal,
              phone: sms.phone, code: sms.code, agreed: sms.agreed,
            })
            loginSignal.throwIfAborted()
            if (!result?.credential) throw new Error('短信登录未完成，请重试')
            return await commitLogin(result, 'sms', loginSignal, generation)
          }
          if (sms.phone !== undefined) {
            if (Date.now() < lastSmsSentAt + 60_000) throw new Error('操作过于频繁，请稍后重试')
            const phone = text(sms.phone, 32)
            activeSmsLogin = null
            let sent
            try {
              sent = await spec.beginSmsLogin({
                fetch: fetchImpl,
                stateDir,
                phone,
                signal: loginSignal,
                logger,
                onUrl(url) {
                  if (disposed || loginSignal.aborted || activeLogin !== controller) return
                  activeLoginUrl = assertLoginUrl(url)
                },
              })
            } catch (error) {
              // 发送结果不确定时保留手动冷却，避免用户立即重发造成重复短信。
              if (error?.code === 'SMS_SEND_UNCERTAIN') lastSmsSentAt = Date.now()
              throw error
            }
            loginSignal.throwIfAborted()
            if (typeof sent?.messageId !== 'string' || !sent.messageId || sent.messageId.length > 256) throw new Error('发送验证码失败，请重试')
            const challengeId = randomUUID()
            const expiresIn = Number.isFinite(sent.expiresIn) && sent.expiresIn > 0 ? Math.min(300, Math.floor(sent.expiresIn)) : 300
            const ownerCookie = typeof sent.ownerCookie === 'string' && /^[!-~]{1,1024}$/.test(sent.ownerCookie) ? sent.ownerCookie : ''
            activeSmsLogin = { challengeId, phone, messageId: sent.messageId, ownerCookie, expiresAt: Date.now() + expiresIn * 1000 }
            lastSmsSentAt = Date.now()
            return {
              provider: id,
              signedIn: false,
              challengeId,
              expiresAt: activeSmsLogin.expiresAt,
              resendAfter: Date.now() + 60_000,
              maskedPhone: /^1\d{2}\*{4}\d{4}$/.test(phone) ? phone : `${phone.slice(0, 3)}****${phone.slice(-4)}`,
            }
          }
          const challengeId = text(sms.challengeId, 64)
          const code = text(sms.code, 16)
          const challenge = activeSmsLogin
          if (!challenge || challenge.challengeId !== challengeId) throw new Error('短信登录会话无效，请重新获取验证码')
          if (challenge.expiresAt <= Date.now()) {
            activeSmsLogin = null
            throw new Error('短信验证码已过期，请重新获取')
          }
          const result = await spec.completeSmsLogin({
            fetch: fetchImpl,
            stateDir,
            phone: challenge.phone,
            messageId: challenge.messageId,
            ownerCookie: challenge.ownerCookie,
            code,
            signal: loginSignal,
            logger,
          })
          loginSignal.throwIfAborted()
          if (!result?.credential) throw new Error('短信登录未完成，请重试')
          const committed = await commitLogin(result, 'sms', loginSignal, generation)
          activeSmsLogin = null
          return committed
        } finally {
          loginSignal.removeEventListener('abort', clearLoginChallenge)
          if (activeLogin === controller) {
            clearLoginChallenge()
            activeLogin = null
            if (loginSignal.aborted) activeSmsLogin = null
          }
        }
      }
      if (typeof spec.loginWithBrowser !== 'function') throw new Error('该渠道不支持浏览器登录')
      if (activeLogin) throw new Error('已有登录正在进行')
      const controller = new AbortController()
      activeLogin = controller
      const generation = loginGeneration
      const loginSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
      loginSignal.addEventListener('abort', clearLoginChallenge, { once: true })
      let result
      try {
        result = await spec.loginWithBrowser({
          fetch: fetchImpl,
          stateDir,
          signal: loginSignal,
          onUrl(url, userCode) {
            if (disposed || loginSignal.aborted || activeLogin !== controller) return
            activeLoginUrl = assertLoginUrl(url)
            activeLoginUserCode = publicLoginUserCode(capabilities?.loginUserCodeOrigin, activeLoginUrl, userCode)
          },
        })
        loginSignal.throwIfAborted()
        if (!result?.credential) return { provider: id, signedIn: false }
        const committed = await commitLogin(result, 'browser', loginSignal, generation)
        result = null // 此时账号已接管资源，之后的刷新失败不回收。
        return committed
      } finally {
        loginSignal.removeEventListener('abort', clearLoginChallenge)
        if (activeLogin === controller) {
          clearLoginChallenge()
          activeLogin = null
        }
        if (result?.credential && spec.releaseCredential) {
          await serialized(() => releaseUnusedCredential(result.credential))
        }
      }
    }

    if (method === 'managed.importLocal') {
      if (typeof spec.importLocal !== 'function') throw new Error('该渠道不支持导入本机桌面端登录态')
      const generation = loginGeneration
      const result = await spec.importLocal({ fetch: fetchImpl, signal })
      if (!result?.credential) throw new Error('未检测到本机已登录账号')
      const { source: _source, ...committed } = await commitLogin(result, 'local', signal, generation)
      return committed
    }

    if (method === 'managed.importCredential') {
      if (typeof spec.parseCredential !== 'function') throw new Error('该渠道不支持手动粘贴凭据')
      const raw = typeof payload.credential === 'string' ? payload.credential.trim() : ''
      if (!raw || raw.length > 32_768) throw new Error('凭据内容无效')
      const generation = loginGeneration
      const result = await spec.parseCredential(raw, { fetch: fetchImpl, signal, resolveRef: resolveRaw })
      if (!result?.credential) throw new Error('凭据验证失败')
      const { source: _source, ...committed } = await commitLogin(result, 'credential', signal, generation)
      return committed
    }

    if (method === 'managed.updateAccount') {
      const accountId = text(payload.accountId, 64)
      const patch = object(payload.patch)
      if (!accountId) throw new Error('账号无效')
      if (patch.nickname !== undefined && (typeof patch.nickname !== 'string' || !patch.nickname.trim() || [...patch.nickname.trim()].length > 80)) {
        throw new Error('账号名称无效')
      }
      if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') throw new Error('账号开关无效')
      if (patch.dataPolicyAgreed !== undefined && (!capabilities?.dataPolicyConsent || typeof patch.dataPolicyAgreed !== 'boolean')) {
        throw new Error('数据使用政策选项无效')
      }
      const updated = await serialized(async () => {
        const { entries, corrupted } = await readIndex()
        if (corrupted) throw new Error('账号索引异常')
        const target = entries.find(entry => entry.id === accountId)
        if (!target) throw new Error('账号已变化，请刷新后重试')
        if (target.cleanupPending && patch.enabled === true) throw new Error('账号正在清理，请稍后重试')
        const next = {
          ...target,
          ...(patch.nickname !== undefined ? { name: patch.nickname.trim() } : {}),
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.dataPolicyAgreed !== undefined ? consentFields(patch) : {}),
        }
        const nextEntries = entries.map(entry => entry.id === accountId ? next : entry)
        await writeIndex(nextEntries)
        if (next.enabled !== target.enabled) {
          if (pauseDisabledAccounts) accountAccessEpoch.set(accountId, (accountAccessEpoch.get(accountId) ?? 0) + 1)
          await rebuildUnionFromAccounts(nextEntries)
        }
        return next
      })
      const current = await requireAccount(accountId, { enabled: false })
      if (current.credentialRef !== updated.credentialRef
        || patch.nickname !== undefined && current.name !== updated.name
        || patch.enabled !== undefined && current.enabled !== updated.enabled
        || patch.dataPolicyAgreed !== undefined && current.dataPolicyAgreed !== updated.dataPolicyAgreed) {
        throw new Error('账号已变化，请刷新后重试')
      }
      if (patch.enabled !== undefined || patch.nickname !== undefined) await syncRegistration().catch(() => {})
      return { provider: id, id: updated.id, name: updated.name, enabled: updated.enabled, ...consentFields(current) }
    }

    if (method === 'managed.logout') {
      const accountId = text(payload.accountId, 64)
      if (!accountId) throw new Error('账号无效')
      // removeAccountRecord 先核对目标存在，再同步作废在途登录；无效 id 不会中断登录。
      await removeAccountRecord(accountId, {
        beforeRemove: () => {
          loginGeneration += 1
          const loggingIn = activeLogin
          activeLogin = null
          loggingIn?.abort()
          activeSmsLogin = null
          clearLoginChallenge()
        },
      })
      await syncRegistration().catch(() => {})
      return { provider: id, signedIn: false }
    }

    if (method === 'managed.checkin' || method === 'managed.checkinStatus') {
      const fn = method === 'managed.checkin' ? spec.checkin : spec.checkinStatus
      if (typeof fn !== 'function') throw new Error('该渠道不支持此签到操作')
      const accountId = text(payload.accountId, 64)
      const write = method === 'managed.checkin'
      const enabled = write || pauseDisabledAccounts
      // 调度器可绑定预留的业务日；这里只转发日期形状，是否仍为今天由渠道在提交前判断。
      // 不用非法输入回退到今天，否则失真预留可能变成另一天的写操作。
      const businessDate = payload.businessDate === undefined ? spec.checkinBusinessDate?.() : payload.businessDate
      if (businessDate !== undefined && !(typeof businessDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(businessDate))) throw new Error('业务日期无效')
      const target = await requireAccount(accountId, { enabled })
      const handle = makeAccountHandle(target, write ? 'write' : 'read', businessDate && spec.checkinBusinessDate ? () => {
        // handle 的账号复核也要等凭据服务：即使渠道在调用 fetch 前已经验日，
        // 仍可能在这段 await 中跨日。最后一刻挡住旧预留，不把它提交到新周期。
        if (spec.checkinBusinessDate() !== businessDate) throw new Error('签到周期已变化')
      } : undefined)
      const result = await fn(handle, { signal, ...(businessDate ? { businessDate } : {}) })
      signal?.throwIfAborted()
      // 不只复查 id：上游调用期间可能已经停用、删号或由另一次登录接管。
      if (!(enabled ? await handle.isAccountCurrent() : await handle.isAccountPresent())) throw new Error('账号已停用或已变化')
      const outcomes = method === 'managed.checkinStatus' ? MANAGED_CHECKIN_QUERY_OUTCOMES : MANAGED_CHECKIN_OUTCOMES
      const outcome = outcomes.has(result?.outcome) ? result.outcome : 'failed'
      return {
        provider: id,
        outcome,
        ...(typeof result?.businessDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(result.businessDate) ? { businessDate: result.businessDate } : {}),
        credit: finite(result?.credit),
        streak: finite(result?.streak),
        unsubmitted: result?.unsubmitted === true,
        ...(result?.actionRequired === true ? { actionRequired: true } : {}),
        ...(result?.rejected === true ? { rejected: true } : {}),
        ...(['response-unconfirmed', 'no-response'].includes(result?.pendingReason) ? { pendingReason: result.pendingReason } : {}),
      }
    }

    if (method === 'managed.claimRewards' || method === 'managed.completeTasks' || method === 'managed.rewardStatus') {
      const fn = method === 'managed.claimRewards' ? spec.claimRewards : method === 'managed.rewardStatus' ? spec.rewardStatus : spec.completeTasks
      if (typeof fn !== 'function') throw new Error('该渠道不支持此任务操作')
      const accountId = text(payload.accountId, 64)
      const write = method !== 'managed.rewardStatus'
      const enabled = write || pauseDisabledAccounts
      const target = await requireAccount(accountId, { enabled })
      const handle = makeAccountHandle(target, write ? 'write' : 'read')
      const result = await fn(handle, { signal })
      signal?.throwIfAborted()
      // 同 ID 可以在等待时被新登录接管，不能把旧凭据的领取或核实回执记给它。
      if (!(enabled ? await handle.isAccountCurrent() : await handle.isAccountPresent())) throw new Error('账号已停用或已变化')
      const kind = MANAGED_TASK_OUTCOMES.has(result?.kind) ? result.kind : 'failed'
      return {
        provider: id,
        kind,
        claimed: finite(result?.claimed),
        completed: finite(result?.completed),
        points: finite(result?.points),
        retryable: result?.retryable === true,
      }
    }

    throw new Error('不支持此操作')
  }

  return {
    id,
    spec,
    call,
    collectSnapshot,
    getLoginState: loginState,
    async listAccounts(signal) {
      signal?.throwIfAborted()
      const { entries } = await readIndex()
      signal?.throwIfAborted()
      return entries.filter(entry => entry.enabled !== false).map(entry => ({ id: entry.id, name: entry.name }))
    },
    async invalidate() {
      catalogAt = 0
    },
    dispose() {
      if (disposed) return
      disposed = true
      transportLifetime.abort()
      taskScope?.dispose()
      regGeneration += 1
      loginGeneration += 1
      clearLoginChallenge()
      activeSmsLogin = null
      lastSmsSentAt = 0
      activeLogin?.abort()
      releaseRegistration()
    },
  }
}
