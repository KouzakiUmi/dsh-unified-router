import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { StoredTokenCredential } from './credential-expiry.js'
import { createChannelPackStore, sanitizeAccounts, sanitizeDisabledModels } from './channel-pack-store.js'
import type { ChannelPackStore, ChannelPackState, ModelDisableMap, ModelParamMap, ModelParamOverride } from './channel-pack-store.js'
import type {
  ProviderAccountEntry,
  ProviderAccountStatus,
} from './types.js'

// 兼容既有的导入路径：命名空间名与黑名单类型原本定义在本模块。
export { CHANNEL_PACK_NS } from './channel-pack-store.js'
export type { ModelDisableMap } from './channel-pack-store.js'

/**
 * 一次凭据写回所绑定的账号代次租约。
 *
 * `generation` 不落盘：它只存在于当前进程，用来区分「同一个 id/ref 被删除后
 * 又重新添加」的新账号。旧请求即使拿着相同的 id/ref，也不能把已删除账号的
 * secret 写回来。
 */
export interface AccountCredentialLease {
  accountId: string
  credentialRef: string
  generation: number
}

/** 附在凭据对象上的非枚举请求级账号上下文（不会进入 JSON/上游请求）。 */
export const ACCOUNT_CREDENTIAL_CONTEXT = Symbol.for('dsh-unified-router/account-credential-context')

/** 明确标记来自默认单凭据 ref 的回退值，区别于失效的池号凭据。 */
export const DEFAULT_CREDENTIAL_CONTEXT = Symbol.for('dsh-unified-router/default-credential-context')

export function withDefaultCredentialContext<T extends object>(credential: T): T {
  Object.defineProperty(credential, DEFAULT_CREDENTIAL_CONTEXT, {
    value: true,
    enumerable: false,
    configurable: true,
  })
  return credential
}

export function isDefaultCredentialContext(credential: unknown): boolean {
  return typeof credential === 'object' && credential !== null
    && (credential as { [DEFAULT_CREDENTIAL_CONTEXT]?: unknown })[DEFAULT_CREDENTIAL_CONTEXT] === true
}

export function withAccountCredentialContext<T extends object>(
  credential: T,
  lease: AccountCredentialLease,
): T {
  Object.defineProperty(credential, ACCOUNT_CREDENTIAL_CONTEXT, {
    value: lease,
    enumerable: false,
    configurable: true,
  })
  return credential
}

export function accountCredentialContextOf(credential: unknown): AccountCredentialLease | undefined {
  if (typeof credential !== 'object' || credential === null) return undefined
  const lease = (credential as { [ACCOUNT_CREDENTIAL_CONTEXT]?: unknown })[ACCOUNT_CREDENTIAL_CONTEXT]
  if (typeof lease !== 'object' || lease === null) return undefined
  const value = lease as Partial<AccountCredentialLease>
  if (typeof value.accountId !== 'string' || typeof value.credentialRef !== 'string'
    || typeof value.generation !== 'number') return undefined
  return { accountId: value.accountId, credentialRef: value.credentialRef, generation: value.generation }
}

export interface QuotaAccountOrderContext {
  modelId: string
  provider?: string
  freeInference?: boolean
}

export type QuotaAccountOrder = (provider: string, ids: string[], context: QuotaAccountOrderContext) => readonly string[]

type InferenceEligibility = (credential: StoredTokenCredential, modelId: string) => boolean

declare module '@deepseek-ai/cordis' {
  interface Context {
    accountPool: AccountPool
  }
}

/**
 * 空黑名单的共享只读实例。
 *
 * 适配器的 `listModels` 每次都会被模型目录调用，绝大多数 provider/时刻都
 * 没有黑名单；共享同一个冻结集合可以避免每次调用都分配一个新 Set。
 */
const EMPTY_MODEL_SET: ReadonlySet<string> = new Set<string>()

/** 清洗单模型参数覆盖；空补丁返回 undefined（删除该模型条目）。 */
function sanitizeModelParamOverride(patch: ModelParamOverride | undefined): ModelParamOverride | undefined {
  if (patch === undefined) return undefined
  const clean: ModelParamOverride = {}
  if (Number.isFinite(patch.contextWindow) && (patch.contextWindow as number) > 0) clean.contextWindow = Math.floor(patch.contextWindow as number)
  if (Number.isFinite(patch.maxTokens) && (patch.maxTokens as number) > 0) clean.maxTokens = Math.floor(patch.maxTokens as number)
  if (typeof patch.reasoningEffort === 'string' && patch.reasoningEffort !== '') clean.reasoningEffort = patch.reasoningEffort
  if (typeof patch.supportsImage === 'boolean') clean.supportsImage = patch.supportsImage
  if (typeof patch.maxMode === 'boolean') clean.maxMode = patch.maxMode
  return Object.keys(clean).length > 0 ? clean : undefined
}

/** 目标模型可用必须同时满足全号与该模型两道冷却。空模型名仍然允许读目录。 */
type RateLimitState = Pick<ProviderAccountEntry, 'accountRateLimitResetAtMs' | 'modelRateLimits'>
function inferenceResetAt(account: RateLimitState, modelId: string): number {
  if (!modelId) return 0
  const whole = account.accountRateLimitResetAtMs
  const model = account.modelRateLimits?.[modelId]
  return Math.max(Number.isFinite(whole) ? whole! : 0, Number.isFinite(model) ? model! : 0)
}

/**
 * 判定「某 provider 的启用账号是否**全部**因目标模型处于限流期」。
 *
 * ## 为什么需要它
 *
 * 选号按 `modelRateLimits[modelId]` 过滤候选（见本类的 `getAvailableAccount`）。当一个 provider 只有**一个**
 * 启用账号、而它恰好被标记了该模型的限流时，候选集变成空集，调用链一路
 * 返回 `undefined`，最终由适配器抛出「no usable credential; log in from the
 * Channel Pack panel first」—— 而**凭据其实是好的、账号也是启用的**，用户被指去
 * 重新登录，方向完全错。
 *
 * 本函数把这种情形**证明**出来：返回非 `undefined` 即表示「这批账号全都因
 * 该模型受限」，调用方据此报带解禁时刻的明确错误。
 *
 * ⚠️ **判据必须窄**，两条边界都不能松：
 * - 空 `modelId`（未知目标模型）直接返回 `undefined` —— 与选号侧约定一致
 *   （空 modelId 不做限流过滤），否则会把「未登录」误报成「限流」。
 *   这条**不是**冗余守卫：`updateModelRateLimit` 不校验 modelId，理论上可能
 *   落下一个 `modelRateLimits['']` 脏键，没有它就会被当成真实限流上报；
 * - 只要**任一**账号没有该模型的未过期标记，整体即不成立 —— 那种情况下
 *   候选本就非空，轮不到本函数说话。
 *
 * ℹ️ 空 `accounts` 无需单独早退：循环不执行 → `earliest` 保持 `undefined`
 * → 末尾守卫返回 `undefined`。（曾写过一条 `accounts.length === 0` 早退，
 * 反向验证证明它**不可区分**、纯冗余，故删除。）
 *
 * @param accounts - 该 provider 的**启用**账号（调用方负责按 `enabled` 过滤）。
 * @param modelId - 目标模型 id；空串表示不判定。
 * @param now - 当前时刻（毫秒），供测试注入。
 * @returns 最早的解禁时刻与账号数；不满足条件时为 `undefined`。
 */
export function allAccountsRateLimitedForModel(
  accounts: readonly RateLimitState[],
  modelId: string,
  now: number = Date.now(),
): { resetAtMs: number; accountCount: number } | undefined {
  if (modelId.length === 0) return undefined
  let earliest: number | undefined
  for (const account of accounts) {
    const resetAt = inferenceResetAt(account, modelId)
    // 与选号侧同一判据：缺标记 / 0 / 已过期都算「不受限」→ 整体不成立。
    if (!(resetAt > now)) return undefined
    earliest = earliest === undefined ? resetAt : Math.min(earliest, resetAt)
  }
  return earliest === undefined ? undefined : { resetAtMs: earliest, accountCount: accounts.length }
}

/** 兜底：连续「未识别」失败达到该次数即强制冷却并换号（用户要求第 5 次仍失败就切换）。 */
export const FALLBACK_FAILURE_THRESHOLD = 5
/** 兜底冷却窗口：未识别失败可能是瞬时故障，取适中窗口，到期自动恢复、不永久封号。 */
export const FALLBACK_COOLDOWN_MS = 5 * 60_000
/**
 * 不参与兜底计数的错误码：它们已有专属处理路径（限流/额度标记换号、认证续期、
 * 风控冷却、排队等待），或换号无意义（内容不支持、凭据缺失）。只有
 * SERVER / TRANSPORT / CLIENT / UNKNOWN 等「未识别」失败才累计兜底计数。
 */
export const FALLBACK_EXCLUDED_CODES: ReadonlySet<string> = new Set([
  'RATE_LIMIT', 'QUOTA_EXCEEDED', 'AUTH', 'PERMISSION_DENIED',
  'MISSING_CREDENTIAL', 'QUEUE', 'UNSUPPORTED_CONTENT',
  'TRAE_STREAM_INTERRUPTED', // 已见模型进度（可能是消费器暂存的工具分片），禁止兜底重放。
])

/**
 * AccountPool —— 多账号管理核心
 *
 * 职责：
 * - 账号列表 CRUD（索引走 {@link ChannelPackStore}，凭据存于 ctx.credentials，
 *   两者各自独立）
 * - 获取指定 provider + 模型的下一个可用账号
 *   算法：enabled=true 且模型不在重置期内 → 取第一个
 * - 更新模型重置时间（收到限流错误后调用）
 *
 * 持久化后端按 DSH 版本能力探测（见 `src/channel-pack-store.ts`）：0.1.7 起
 * `ctx.settings` 不再允许插件注册 namespace，故改用插件自有状态文档；
 * 两者都不可用时退化为内存态，保证不抛错。
 */
export class AccountPool {
  /** 持久化后端；两个后端都不可用时是仅内存实现。 */
  private readonly store: ChannelPackStore
  /**
   * 账号列表的**权威进程内副本**。
   *
   * 不直接把后端的读取结果当读源：后端的落盘快照在写入后未必立即反映到
   * 下一次读取，而本类的每次写入都是「读 → 改 → 整体写回」。
   * 若以滞后快照为读源，并发/连续的 updateModelRateLimit 会互相覆盖
   * （典型表现：多个账号触发限流后，落盘文档里一条 modelRateLimits
   * 都没有）。因此首次载入后，这份副本即为唯一读源。
   */
  private cache: ProviderAccountEntry[] = []
  /**
   * 模型启停覆盖的**权威进程内副本**（与 {@link cache} 同理）：
   * `true` 用户关闭，`false` 用户显式打开，缺键跟随模型 stale 默认值。
   */
  private modelCache: ModelDisableMap = {}
  private providerEnabledCache: Record<string, boolean> = {}
  /**
   * 载入的状态文档是**升级前写下的**（没有 `providerEnabled` 键）。
   *
   * 那个开关是 0.8.6 才有的：老文档缺键如果按「关闭」处理，升级用户的账号池
   * 渠道会**全部消失**（真实事故）。于是缺键时按升级前语义视为启用，并把这份
   * 「老文档」标记跟着文档落盘（见 `channel-pack-store.ts` 的
   * `providerEnabledLegacy`），采纳过的渠道写进覆盖表、其余继续按老语义。
   *
   * ⚠️ 全新安装没有文档 ⇒ `legacy=false` ⇒ 缺键仍然是**关闭**（0.8.6 的设计）。
   */
  private providerEnabledLegacy = false
  /**
   * 模型生成参数表的进程内权威副本。
   *
   * ⚠️ 与黑名单**分开描述**：黑名单是「是否出现在选择器」，本表是「调用时用什么
   * 参数」，两者互不影响，清空其一不应影响另一。
   */
  private paramCache: ModelParamMap = {}
  /**
   * 「本机 OpenAI 网关」开关的进程内副本。
   *
   * 缺键语义是**启用**（与 `channel-pack-store.ts` 的 `sanitizeGatewayEnabled`
   * 同一方向）：老用户升级后网关行为与升级前完全一致，不会被静默关掉。
   *
   * 丢失本键的唯一后果是回到默认启用，用户再关一次即可。
   */
  private gatewayEnabledCache = true
  /**
   * 供应商自定义显示顺序（「供应商开关」弹窗拖拽排序）的进程内副本。
   *
   * ⚠️ 与 {@link gatewayEnabledCache} 同级、**不需要**独立文档：丢失本键的
   * 唯一后果是顺序回到声明顺序，用户重新拖一次即可（纯展示偏好，可逆）。
   * 数组语义见 `channel-pack-store.ts` 的 `ChannelPackState.providerOrder`。
   */
  private providerOrderCache: string[] = []
  /** 是否已完成首次载入。 */
  private loaded = false
  /**
   * 状态文档与凭据写回的**共同串行链**（见 {@link enqueueExclusive}）。
   *
   * ⚠ 它必须存在：内层重新读一次快照只能保证「读→改」这半原子，而
   * `store.save()` 本身是异步的，两个写者的 `save` 可以乱序完成。
   */
  private storeChain: Promise<void> = Promise.resolve()
  /** 账号代次：删除后重新添加同一 id/ref 时，旧在途写回仍必须失效。 */
  private nextAccountGeneration = 1
  private readonly accountGenerations = new Map<string, number>()
  /** 已删除账号的墓碑；删除落盘前阻止任何续期写回重建 secret。 */
  private readonly accountTombstones = new Set<string>()
  /** 兜底：账号×模型的连续未识别失败计数（仅内存；成功或触发冷却即清零）。 */
  private readonly inferenceFailures = new Map<string, number>()
  private readonly inferenceChecks = new Map<string, InferenceEligibility>()
  private readonly freeInferenceChecks = new Map<string, (model: string) => boolean>()
  /** dispose 后不再接受新写方；已排队操作 drain 完即结束。 */
  private closed = false
  private closePromise: Promise<void> | undefined
  constructor(private readonly ctx: Context, private readonly quotaAccountOrder?: QuotaAccountOrder,
    private readonly noteQuotaAccount?: (provider: string, accountId: string, model?: string) => void) {
    this.store = createChannelPackStore(ctx)
    if (this.store.kind === 'memory') {
      this.ctx.logger?.warn?.('[channel-pack] 无可用持久化后端，账号列表与模型黑名单仅存在于内存中')
    }
  }

  /** 只检查已经读出的凭据与本地证据。空模型是目录/维护，不做推理资格过滤。 */
  setInferenceEligibility(provider: string, check: InferenceEligibility): void {
    this.inferenceChecks.set(provider, check)
  }

  canInfer(provider: string, credential: StoredTokenCredential, modelId: string): boolean {
    return !modelId || this.inferenceChecks.get(provider)?.(credential, modelId) !== false
  }

  // 免费价只影响余额是否相关，不授予账号模型权益。每次读取当前目录，促销到期后不能沿用。
  setFreeInferenceCheck(provider: string, check: (model: string) => boolean): void {
    this.freeInferenceChecks.set(provider, check)
  }

  isFreeInference(provider: string, modelId: string): boolean {
    return !!modelId && this.freeInferenceChecks.get(provider)?.(modelId) === true
  }

  /** 首次访问时从后端载入账号列表、黑名单与锁定表。 */
  private ensureLoaded(): void {
    if (this.loaded) return
    this.loaded = true
    const state = this.store.load()
    if (state !== undefined) {
      this.cache = state.accounts
      // 缺少模型覆盖时保持空表：普通模型默认打开，stale 模型默认关闭。
      this.modelCache = state.disabledModels
      this.providerEnabledCache = state.providerEnabled ?? {}
      this.providerEnabledLegacy = state.providerEnabledLegacy === true
      // 参数表同属「后来才加入的字段」：老文档没有它就保持空表，
      // 等价于「全部模型跟随默认」，不会让整次载入失败。
      this.paramCache = state.modelParams ?? {}
      // 网关开关同理：老文档没有该键 → 保持默认启用。
      this.gatewayEnabledCache = state.gatewayEnabled !== false
      // 供应商顺序同理：老文档没有该键 → 空数组（未自定义）。
      this.providerOrderCache = state.providerOrder ?? []
      this.resetAccountGenerations(this.cache)
    }
  }

  private resetAccountGenerations(accounts: readonly ProviderAccountEntry[]): void {
    this.accountGenerations.clear()
    for (const entry of accounts) this.accountGenerations.set(entry.id, this.nextAccountGeneration++)
  }

  /** 读取账号列表（进程内权威副本）。 */
  private readAccounts(): ProviderAccountEntry[] {
    this.ensureLoaded()
    return this.cache
  }

  /**
   * 所有账号索引变更与凭据写回共用的串行队列。
   *
   * 状态变更必须在 `store.save()` 成功后才提交内存；失败时调用方看到的是
   * 前一快照。凭据写回也走同一条队列，因此删除账号的「墓碑 → unset →
   * 索引落盘」不会与在途续期写回交错。
   */
  private enqueueExclusive<T>(operation: () => T | Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('AccountPool 已关闭，拒绝旧实例写回'))
    const next = this.storeChain.then(operation)
    this.storeChain = next.then(() => {}, () => {})
    return next
  }

  /** 关闭旧实例并等待已排队的写入完成；后续写方立即失败。 */
  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise
    this.closed = true
    this.closePromise = this.storeChain.then(() => {})
    return this.closePromise
  }

  /** 深拷贝到独立快照，避免 mutator 在持久化成功前污染内存。 */
  private snapshotState(): ChannelPackState {
    const disabledModels: ModelDisableMap = {}
    for (const [provider, models] of Object.entries(this.modelCache)) {
      disabledModels[provider] = { ...models }
    }
    const modelParams: ModelParamMap = {}
    for (const [provider, models] of Object.entries(this.paramCache)) {
      modelParams[provider] = {}
      for (const [modelId, params] of Object.entries(models)) {
        modelParams[provider][modelId] = { ...params }
      }
    }
    return {
      accounts: this.cache.map(entry => ({
        ...entry,
        ...(entry.modelRateLimits === undefined ? {} : { modelRateLimits: { ...entry.modelRateLimits } }),
      })),
      disabledModels,
      modelParams,
      providerEnabled: { ...this.providerEnabledCache },
      providerEnabledLegacy: this.providerEnabledLegacy,
      gatewayEnabled: this.gatewayEnabledCache,
      providerOrder: [...this.providerOrderCache],
    }
  }

  private commitState(state: ChannelPackState): void {
    this.cache = state.accounts
    this.modelCache = state.disabledModels
    this.paramCache = state.modelParams ?? {}
    this.providerEnabledCache = state.providerEnabled ?? {}
    this.providerEnabledLegacy = state.providerEnabledLegacy === true
    this.gatewayEnabledCache = state.gatewayEnabled !== false
    this.providerOrderCache = state.providerOrder ?? []
    this.loaded = true
  }

  /**
   * 串行执行一次状态变更：成功落盘后才提交内存，失败保持前一快照。
   * 返回 `undefined` 表示无需写入。
   */
  private changeState<T>(
    change: (state: ChannelPackState) => { state: ChannelPackState; result: T } | undefined
      | Promise<{ state: ChannelPackState; result: T } | undefined>,
    afterCommit?: (state: ChannelPackState) => void,
  ): Promise<T> {
    return this.enqueueExclusive(async () => {
      this.ensureLoaded()
      const previous = this.snapshotState()
      const outcome = await change(previous)
      if (outcome === undefined) return undefined as T
      if (outcome.state === previous) return outcome.result
      if (this.store.kind !== 'memory') await this.store.save(outcome.state)
      this.commitState(outcome.state)
      afterCommit?.(outcome.state)
      return outcome.result
    })
  }

  /** 为一次凭据写回取当前账号代次租约；账号不存在或 ref 已变时返回 undefined。 */
  credentialLeaseForAccount(accountId: string, refName?: string): AccountCredentialLease | undefined {
    this.ensureLoaded()
    const entry = this.cache.find(account => account.id === accountId)
    if (entry === undefined || (refName !== undefined && entry.credentialRef !== refName)) return undefined
    let generation = this.accountGenerations.get(accountId)
    if (generation === undefined) {
      generation = this.nextAccountGeneration++
      this.accountGenerations.set(accountId, generation)
    }
    return { accountId, credentialRef: entry.credentialRef, generation }
  }

  /** 复核租约仍对应当前池内账号；删除、换 ref、旧代次均为 false。 */
  isAccountCredentialLeaseCurrent(lease: AccountCredentialLease): boolean {
    this.ensureLoaded()
    if (this.accountTombstones.has(lease.accountId)) return false
    const entry = this.cache.find(account => account.id === lease.accountId)
    return entry !== undefined
      && entry.credentialRef === lease.credentialRef
      && (this.accountGenerations.get(lease.accountId) ?? 0) === lease.generation
  }

  /**
   * 仅在账号仍存在、ref 未变、代次未变且不在墓碑中时写回凭据。
   * 与删除账号共用串行队列，旧续期响应不能重建已删除 secret。
   */
  async writeAccountCredential(lease: AccountCredentialLease, value: string, expectedValue?: string | null, signal?: AbortSignal): Promise<boolean> {
    return this.enqueueExclusive(async () => {
      this.ensureLoaded()
      if (this.accountTombstones.has(lease.accountId)) return false
      const entry = this.cache.find(account => account.id === lease.accountId)
      if (entry === undefined || entry.credentialRef !== lease.credentialRef) return false
      if ((this.accountGenerations.get(lease.accountId) ?? 0) !== lease.generation) return false
      const ref = credentialRef(lease.credentialRef)
      if (expectedValue !== undefined && ((await this.ctx.credentials.resolve(ref))?.value ?? null) !== expectedValue) return false
      signal?.throwIfAborted()
      await this.ctx.credentials.set(ref, value)
      return true
    })
  }

  /** 租约仍有效时原子回写账号元数据；删除/换 ref/旧代次一律返回 false。 */
  async updateAccountCredentialMetadata(
    lease: AccountCredentialLease,
    patch: Partial<Pick<ProviderAccountEntry,
      'nickname' | 'enabled' | 'expiresAt' | 'refreshable' | 'plan' | 'planLabel' | 'pendingLogin'>>,
    expectedValue?: string | null,
  ): Promise<boolean> {
    return this.changeState(async state => {
      if (this.accountTombstones.has(lease.accountId)) return { state, result: false }
      const index = state.accounts.findIndex(account => account.id === lease.accountId)
      const entry = index < 0 ? undefined : state.accounts[index]
      if (entry === undefined || entry.credentialRef !== lease.credentialRef
        || (this.accountGenerations.get(lease.accountId) ?? 0) !== lease.generation) {
        return { state, result: false }
      }
      if (expectedValue !== undefined) {
        const resolved = await this.ctx.credentials.resolve(credentialRef(lease.credentialRef))
        if ((resolved?.value ?? null) !== expectedValue) return { state, result: false }
      }
      const clean: Partial<ProviderAccountEntry> = {}
      for (const [key, value] of Object.entries(patch)) {
        if (value !== undefined) (clean as Record<string, unknown>)[key] = value
      }
      const keys = Object.keys(clean) as (keyof typeof clean)[]
      if (keys.length === 0 || keys.every(key => entry[key] === clean[key])) return { state, result: true }
      const accounts = [...state.accounts]
      accounts[index] = { ...entry, ...clean }
      return { state: { ...state, accounts }, result: true }
    })
  }

  /**
   * 该渠道的「模型提供方」是否启用。
   *
   * 判据顺序：① 覆盖表里有键就认它；② 老文档（升级前）缺键 → 启用并顺手采纳；
   * ③ 其余缺键 → 关闭（0.8.6 起的新装语义）。
   */
  isProviderEnabled(provider: string): boolean {
    this.ensureLoaded()
    if (Object.hasOwn(this.providerEnabledCache, provider)) return this.providerEnabledCache[provider] === true
    if (!this.providerEnabledLegacy) return false
    // 采纳是幂等的：写进覆盖表后走上面的分支，不重复落盘。
    void this.changeState(state => {
      if (Object.hasOwn(state.providerEnabled ?? {}, provider)) return undefined
      return { state: { ...state, providerEnabled: { ...state.providerEnabled, [provider]: true } }, result: undefined }
    }).catch(() => {})
    return true
  }

  async setProviderEnabled(provider: string, enabled: boolean): Promise<void> {
    this.ensureLoaded()
    await this.changeState(state => {
      if ((state.providerEnabled ?? {})[provider] === enabled) return undefined
      return {
        state: { ...state, providerEnabled: { ...state.providerEnabled, [provider]: enabled } },
        result: undefined,
      }
    })
  }

  /** 在串行队列内基于最新快照修改账号列表。 */
  private updateAccounts<T>(
    change: (accounts: ProviderAccountEntry[]) => { accounts: ProviderAccountEntry[]; result: T } | undefined,
    afterCommit?: (state: ChannelPackState) => void,
  ): Promise<T> {
    return this.changeState(state => {
      const outcome = change(state.accounts)
      if (outcome === undefined) return undefined
      return outcome.accounts === state.accounts
        ? { state, result: outcome.result }
        : { state: { ...state, accounts: outcome.accounts }, result: outcome.result }
    }, afterCommit)
  }

  /**
   * 读取某 provider 的模型黑名单（被关闭的模型 id 集合）。
   *
   * 适配器只调用这一个方法，因此进程内副本就是它们的读源：设置页改开关
   * 后，下一次 `listModels` 立即生效，无需重启或重新注册适配器。
   */
  disabledModelsFor(provider: string): ReadonlySet<string> {
    this.ensureLoaded()
    const perProvider = this.modelCache[provider]
    if (perProvider === undefined) return EMPTY_MODEL_SET
    const disabled = Object.keys(perProvider).filter((id) => perProvider[id] === true)
    return disabled.length > 0 ? new Set(disabled) : EMPTY_MODEL_SET
  }

  /**
   * 列出某 provider 的模型启停覆盖，供适配器筛选与设置页渲染。
   * `true` 用户关闭，`false` 用户显式打开，缺键跟随模型的 stale 默认值。
   */
  listDisabledModels(provider: string): Record<string, boolean> {
    this.ensureLoaded()
    return { ...(this.modelCache[provider] ?? {}) }
  }

  /**
   * 读取某 provider 的模型参数表（供设置页渲染）。
   *
   * 返回空对象表示「全部模型都跟随默认」—— 与「用户逐项清空」同义，
   * 调用方不需要区分。
   */
  listModelParams(provider: string): Record<string, ModelParamOverride> {
    this.ensureLoaded()
    return { ...(this.paramCache[provider] ?? {}) }
  }

  /**
   * 取单个模型的参数覆盖；无覆盖时返回 `undefined`。
   *
   * 推理关键路径上的调用点：**绝不抛错**，任何异常都退化成「跟随默认」，
   * 不能让一次读取失败把整个模型调用带崩。
   */
  modelParamsFor(provider: string, modelId: string): ModelParamOverride | undefined {
    try {
      this.ensureLoaded()
      return this.paramCache[provider]?.[modelId]
    } catch {
      return undefined
    }
  }

  /**
   * 写入单个模型的参数覆盖。
   *
   * 传 `undefined` 或全空的补丁即**删除该模型的条目**（回到跟随默认）——
   * 参数表缺省补丁会删键，但模型启停覆盖的显式 `false` 必须保留，
   * 两者的缺键语义不同。
   *
   * ⚠️ 只接受有限数值：`NaN`/`Infinity` 会被静默丢弃而不是落盘，
   * 否则一次输入框空值的写入会让该模型从此调不动。
   */
  async setModelParams(provider: string, modelId: string, patch: ModelParamOverride | undefined): Promise<void> {
    await this.updateModelParamsAtomic(provider, modelId, () => ({ next: patch, result: undefined }))
  }

  /**
   * 原子读取/校验/合并模型参数：回调在 changeState 队列内执行，读到的是
   * 最新覆盖值；返回 error 时不落盘，否则 next 是完整合并后的行。
   */
  async updateModelParamsAtomic<T>(
    provider: string,
    modelId: string,
    update: (current: ModelParamOverride | undefined) =>
      | { next: ModelParamOverride | undefined; result: T }
      | { error: string; result: T },
  ): Promise<T> {
    return this.changeState(state => {
      const current = state.modelParams?.[provider]?.[modelId]
      const outcome = update(current)
      if ('error' in outcome) return { state, result: outcome.result }
      const nextMap: ModelParamMap = { ...(state.modelParams ?? {}) }
      const perProvider = { ...(nextMap[provider] ?? {}) }
      const clean = sanitizeModelParamOverride(outcome.next)
      if (clean === undefined) delete perProvider[modelId]
      else perProvider[modelId] = clean
      if (Object.keys(perProvider).length === 0) delete nextMap[provider]
      else nextMap[provider] = perProvider
      return { state: { ...state, modelParams: nextMap }, result: outcome.result }
    })
  }

  /**
   * 「本机 OpenAI 网关」当前是否启用。
   *
   * 缺键语义为**启用**（老用户升级后行为不变），见
   * {@link gatewayEnabledCache}。
   */
  gatewayEnabled(): boolean {
    this.ensureLoaded()
    return this.gatewayEnabledCache
  }

  /**
   * 打开/关闭本机 OpenAI 网关并落盘。
   *
   * ⚠️ 这里**只改状态**，不负责启停 HTTP server —— 真正的启停由
   * `src/openai-gateway/runtime.ts` 在调用方做完持久化后接手。两者分开是为了
   * 让「存开关」与「跑进程」各自可单测，且启停失败不会把已写入的开关回滚成
   * 看似没生效的样子。
   */
  async setGatewayEnabled(enabled: boolean): Promise<void> {
    this.ensureLoaded()
    await this.changeState(state => {
      if ((state.gatewayEnabled !== false) === enabled) return undefined
      return { state: { ...state, gatewayEnabled: enabled }, result: undefined }
    })
  }

  /**
   * 读取供应商自定义显示顺序（进程内权威副本）。
   *
   * 空数组 = 用户尚未自定义（或老文档没有该键），展示侧按声明顺序渲染。
   */
  providerOrder(): string[] {
    this.ensureLoaded()
    return this.providerOrderCache
  }

  /**
   * 写入供应商自定义显示顺序并落盘。
   *
   * ⚠️ 入参**原样保存**、不在池里做 provider 合法性过滤：合法集合随插件版本
   * 变化，在此过滤会让「新版本加入 provider → 被旧版本代码重写文档」场景下
   * 的顺序无法保留。脏值防护由两层承担：RPC 层校验 `string[]`，
   * store 层 `sanitizeProviderOrder` 去重/剔除非字符串。
   */
  async setProviderOrder(order: string[]): Promise<void> {
    this.ensureLoaded()
    const next = Array.isArray(order) ? [...order] : []
    await this.changeState(state => {
      const current = state.providerOrder ?? []
      if (current.length === next.length && current.every((id, index) => id === next[index])) return undefined
      return { state: { ...state, providerOrder: next }, result: undefined }
    })
  }

  /**
   * 设置单个模型的用户覆盖：`true` 关闭、`false` 显式打开。
   * 缺键才跟随模型的 stale 默认值，故打开时不能删除键。
   */
  async setModelDisabled(provider: string, modelId: string, disabled: boolean): Promise<void> {
    this.ensureLoaded()
    await this.updateModels(current => {
      if (current[provider]?.[modelId] === disabled) return undefined
      const next: ModelDisableMap = { ...current }
      next[provider] = { ...(next[provider] ?? {}), [modelId]: disabled }
      return next
    })
  }

  /** 批量关闭指定模型：逐项写入 `true`，保留其它模型的用户覆盖。 */
  async setModelsDisabled(provider: string, modelIds: readonly string[]): Promise<void> {
    if (modelIds.length === 0) return
    this.ensureLoaded()
    await this.updateModels(current => {
      const next: ModelDisableMap = { ...current }
      const perProvider = { ...(next[provider] ?? {}) }
      let changed = false
      for (const id of modelIds) {
        if (perProvider[id] !== true) {
          perProvider[id] = true
          changed = true
        }
      }
      if (!changed) return undefined
      next[provider] = perProvider
      return next
    })
  }

  /**
   * 按分组显式打开指定模型：包括原本没有覆盖键的 stale 模型。
   * 与 {@link clearDisabledModels} 的「恢复推荐」不同，这里只改传入的 id，
   * 并且必须写入 `false`，否则 stale 模型仍会因缺键而默认关闭。
   */
  async clearModelsDisabled(provider: string, modelIds: readonly string[]): Promise<void> {
    if (modelIds.length === 0) return
    this.ensureLoaded()
    await this.updateModels(current => {
      const perProvider = { ...(current[provider] ?? {}) }
      let changed = false
      for (const id of modelIds) {
        if (perProvider[id] !== false) {
          perProvider[id] = false
          changed = true
        }
      }
      if (!changed) return undefined
      const next: ModelDisableMap = { ...current, [provider]: perProvider }
      return next
    })
  }

  /**
   * 批量启用/停用某 provider 的**全部**账号（Channel Pack 左侧供应商一键开关）。
   *
   * ## 为什么需要批量方法
   *
   * 供应商级开关的语义是「关闭该供应商」= 关掉它的全部模型（黑名单）+
   * 停用它的全部账号。前者复用 {@link setModelsDisabled}，后者没有现成路径 ——
   * 逐账号调 {@link updateAccount} 会写 N 次完整文档（且每次都可能与其它
   * provider 的改动互相覆盖），故这里一次落盘。
   *
   * ## 与「账号级开关」的区别（勿混）
   *
   * 账号级开关（账号卡片上的「停用/启用」）只动**单个**账号，且带
   * 「是否连带关闭该 provider 模型」的询问（见前端 `toggleAccount`）。
   * 本方法只动 `enabled`，**不碰模型黑名单**、不做任何询问 ——
   * 模型那侧由调用方（`provider.setEnabled` 端点）按固定顺序显式处理。
   *
   * ## 语义要点
   *
   * - **只改本 provider 的账号**：账号存在一个全局数组里（各 provider 混排），
   *   与 {@link reorderAccounts} 的隔离约定一致，绝不波及其它 provider。
   * - **幂等且无变更不落盘**：全部已是目标状态时直接返回 0，不产生无意义的
   *   文档重写（与 {@link setModelsDisabled} 的「空列表不落盘」同精神）。
   * - ⚠️ **返回「实际变更数」而非「命中数」**：调用方用它给用户提示
   *   （如「已停用 2 个账号」）。若返回命中数，全部本就停用时也会报「已停用 2 个」，
   *   用户会以为发生了他没预料到的改动。
   *
   * @param provider - provider id（`this.product.id`，不要写死字面量）
   * @param enabled - 目标状态：true 启用 / false 停用
   * @returns 实际被改变的账号数
   */
  async setAccountsEnabled(provider: string, enabled: boolean): Promise<number> {
    // ⚠️ 必须先确保已载入：本类只在**读**方法里调 `ensureLoaded()`，若首次访问
    // 就是写操作，`this.cache` 还是初始空数组 —— 这里虽然会按 provider 过滤后
    // 才写，但账号列表是**整体替换**，未载入时写回等于把磁盘上其它
    // provider 的账号全部抹掉（与 setModelsDisabled 的教训同型，后果更严重）。
    this.ensureLoaded()
    const changed = await this.updateAccounts(accounts => {
      let count = 0
      const next = accounts.map((entry) => {
        if (entry.provider !== provider) return entry
        // 只把「显式 boolean」与目标比较：老文档里 enabled 可能缺失，
        // 缺失语义等同启用（与适配器 `enabled !== false` 的判定保持一致）。
        const current = entry.enabled !== false
        if (current === enabled) return entry
        count++
        return { ...entry, enabled }
      })
      return count === 0 ? { accounts, result: 0 } : { accounts: next, result: count }
    })
    if (changed > 0) {
      this.ctx.logger?.info?.(
        `[channel-pack] 已${enabled ? '启用' : '停用'} ${provider} 的 ${changed} 个账号`,
      )
    }
    return changed
  }

  /**
   * 清空该 provider 的所有用户覆盖，恢复本地推荐默认值。
   * 不按当前目录筛选键：已下线模型的历史覆盖也一并清理。
   * 清空后普通模型默认打开，stale 模型默认关闭；分组显式打开请用
   * {@link clearModelsDisabled} 写入 `false`，不能用本方法代替。
   */
  async clearDisabledModels(provider: string, olderIds: Iterable<string> = []): Promise<void> {
    // 同 setModelsDisabled：写路径必须自己保证已载入，否则「本就为空」的判据
    // 会建立在未载入的空表上（磁盘上有黑名单却被判成无事可做）。
    this.ensureLoaded()
    const defaults = Object.fromEntries([...olderIds].map(id => [id, true]))
    await this.updateModels(current => {
      if (current[provider] === undefined && Object.keys(defaults).length === 0) return undefined
      const next: ModelDisableMap = { ...current }
      delete next[provider]
      if (Object.keys(defaults).length) next[provider] = defaults
      return next
    })
  }

  /**
   * 剔除**当前目录里不存在**的黑名单条目，返回被剔除的 id。
   *
   * 用途：`disabledModels` 是历史累积状态 —— 模型下架后它的开关记录仍留在
   * state.json 里，日积月累会变成一堆指向幽灵 id 的键（用户报障「Loomy 里还有
   * 不存在的 qwen3.8-max」就是这么来的）。
   *
   * ⚠️ **只在目录来源可信（远端真拉成功）时调用**：离线兜底目录只是一份精选表，
   * 用它当作「上游全量」会把用户对表外模型（真实存在但没进兜底表）的偏好删掉。
   *
   * @param keep 当前权威目录里的全部模型 id。
   */
  async pruneDisabledModels(provider: string, keep: ReadonlySet<string>): Promise<string[]> {
    this.ensureLoaded()
    return this.changeState(state => {
      const perProvider = state.disabledModels[provider]
      if (perProvider === undefined) return { state, result: [] as string[] }
      const stale = Object.keys(perProvider).filter((id) => !keep.has(id))
      if (stale.length === 0) return { state, result: [] as string[] }
      const next: ModelDisableMap = { ...state.disabledModels }
      const kept: Record<string, boolean> = {}
      for (const [id, disabled] of Object.entries(perProvider)) {
        if (keep.has(id)) kept[id] = disabled
      }
      if (Object.keys(kept).length === 0) delete next[provider]
      else next[provider] = kept
      return { state: { ...state, disabledModels: next }, result: stale }
    })
  }

  /** 在串行队列内基于最新快照修改模型黑名单。 */
  private updateModels(
    change: (disabledModels: ModelDisableMap) => ModelDisableMap | undefined,
  ): Promise<void> {
    return this.changeState(state => {
      const disabledModels = change(state.disabledModels)
      return disabledModels === undefined
        ? undefined
        : disabledModels === state.disabledModels
          ? { state, result: undefined }
          : { state: { ...state, disabledModels }, result: undefined }
    })
  }

  /** 列出某个 provider 的所有账号（含状态信息） */
  async listAccounts(provider: string): Promise<ProviderAccountStatus[]> {
    const filtered = this.listAccountsByProvider(provider)
    const results: ProviderAccountStatus[] = []
    for (const entry of filtered) {
      const status: ProviderAccountStatus = { ...entry }
      try {
        const info = await this.ctx.credentials.describe(credentialRef(entry.credentialRef))
        status.source = info.source
      } catch {
        // 凭据可能已被外部删除
      }
      results.push(status)
    }
    return results
  }

  /** 列出所有 provider 的账号 */
  async listAllAccounts(): Promise<ProviderAccountEntry[]> {
    return this.readAccounts()
  }

  /**
   * 添加新账号（登录成功后调用）。
   *
   * ⚠️ 条目**原样**入池，除 `addAccount` 之外的字段不做白名单化：`plan`
   * （Raccoon 套餐档位）这类「后加的展示/分流字段」由登录成功后的探测写入，
   * 若在这里筛字段就会在下一个版本被静默丢掉。
   */
  async addAccount(entry: ProviderAccountEntry): Promise<void> {
    this.ensureLoaded()
    await this.updateAccounts(
      accounts => ({ accounts: [...accounts, entry], result: undefined }),
      () => {
        this.accountTombstones.delete(entry.id)
        this.accountGenerations.set(entry.id, this.nextAccountGeneration++)
      },
    )
  }

  /**
   * 更新账号部分字段。
   *
   * `plan` 与 `nickname`/`enabled` 同级可写：它是**Raccoon 套餐探测**的回填
   * （见 `channel-pack-rpc.ts` 的 raccoon 登录后台任务与
   * `src/backend.ts` 的 `mountRaccoon`）。其余字段（`provider`/`credentialRef`/
   * `id`）刻意不可写 —— 改它们等于把账号搬到另一个池或换掉凭据，必须走
   * 删除 + 新增，否则会留下指向不存在凭据的幽灵条目。
   */
  async updateAccount(
    id: string,
    patch: Partial<Pick<ProviderAccountEntry, 'nickname' | 'enabled' | 'expiresAt' | 'refreshable' | 'plan'>>,
  ): Promise<void> {
    this.ensureLoaded()
    await this.updateAccounts(accounts => {
      const idx = accounts.findIndex(a => a.id === id)
      if (idx === -1) throw new Error(`Account ${id} not found`)
      const next = [...accounts]
      next[idx] = { ...next[idx], ...patch }
      return { accounts: next, result: undefined }
    })
  }

  /**
   * 原子更新账号：回调在 changeState 队列内基于最新条目执行，可读取旧值、
   * 合并字段、做联合校验并返回结果；落盘成功后才对调用方可见。
   */
  async updateAccountAtomic<T>(
    id: string,
    update: (current: ProviderAccountEntry | undefined) => {
      patch: Partial<Pick<ProviderAccountEntry,
        'nickname' | 'enabled' | 'expiresAt' | 'refreshable' | 'plan' | 'planLabel'>>
      result: T
    } | undefined,
  ): Promise<T> {
    return this.changeState(state => {
      const index = state.accounts.findIndex(account => account.id === id)
      const current = index < 0 ? undefined : state.accounts[index]
      const outcome = update(current)
      if (outcome === undefined) return { state, result: undefined as T }
      if (current === undefined) throw new Error(`Account ${id} not found`)
      const accounts = [...state.accounts]
      accounts[index] = { ...current, ...outcome.patch }
      return { state: { ...state, accounts }, result: outcome.result }
    })
  }

  /** 删除账号（同时清理凭据）；索引落盘失败时补偿已删除的凭据。 */
  async removeAccount(id: string, expectedLease?: AccountCredentialLease): Promise<void> {
    this.ensureLoaded()
    await this.enqueueExclusive(async () => {
      if (expectedLease !== undefined && (expectedLease.accountId !== id || !this.isAccountCredentialLeaseCurrent(expectedLease))) return
      const previous = this.snapshotState()
      const entry = previous.accounts.find(account => account.id === id)
      if (entry === undefined) return
      const ref = credentialRef(entry.credentialRef)
      let previousValue: string | undefined
      let resolveFailed = false
      try {
        previousValue = (await this.ctx.credentials.resolve(ref))?.value
      } catch {
        // 无法确认原凭据状态时不能静默留下 secret；删除会失败并由调用方观测。
        resolveFailed = true
      }

      // 自动清理只移除仍为空的旧登录占位；若已成功写入 secret（或读取失败），保留账号。
      if (expectedLease !== undefined && (resolveFailed || previousValue !== undefined)) return

      // 墓碑必须在 unset 前建立：与凭据写回共用队列，旧续期响应即使排在后
      // 面也会在这里被拒绝，不能把 secret 重新写回来。
      this.accountTombstones.add(id)
      try {
        try {
          await this.ctx.credentials.unset(ref)
        } catch (error) {
          // 原凭据存在（或状态未知）却删除失败时，必须中止索引删除，避免
          // 留下指向仍存在 secret 的幽灵条目。原本就没有凭据才可继续。
          if (previousValue !== undefined || resolveFailed) throw error
        }
        const next: ChannelPackState = {
          ...previous,
          accounts: previous.accounts.filter(account => account.id !== id),
        }
        if (this.store.kind !== 'memory') await this.store.save(next)
        this.commitState(next)
      } catch (error) {
        this.accountTombstones.delete(id)
        if (previousValue !== undefined) {
          try {
            await this.ctx.credentials.set(ref, previousValue)
          } catch {
            this.ctx.logger?.warn?.(
              `[channel-pack] 删除账号 ${id} 的索引失败，未能恢复原凭据`,
            )
          }
        }
        throw error
      }
    })
  }

  /**
   * 重排某 provider 下账号的顺序（Channel Pack 拖拽排序）。
   *
   * ## 为什么顺序有实际意义
   *
   * 账号列表的数组顺序就是 {@link getAvailableAccount} 的**候选优先级**：
   * 自动选号、限流后的换号重试都按这个顺序取「第一个可用账号」。
   * 因此拖拽不是 UI 装饰，它直接决定实际用哪个账号发请求。
   *
   * ## 只动本 provider 的槽位
   *
   * 账号存在**一个全局数组**里（各 provider 混排，靠 `provider` 字段区分），
   * 而设置页是按 provider 分组渲染的。因此这里取「该 provider 账号原本占用的
   * 那些下标」，把新顺序填回这些下标 —— 其他 provider 的账号**位置不变**。
   *
   * ## 校验：必须是同一集合的一个排列
   *
   * `orderedIds` 必须恰好包含该 provider 的**全部**账号 id（顺序可变、集合不可变）。
   * 不满足就抛错而不是「尽力而为」：
   * - 少了某个 id（前端列表过期，期间账号被别处新增）→ 若静默忽略，那个账号
   *   会莫名其妙掉到末尾，用户看到的是"顺序自己变了"；
   * - 多了未知 id → 说明前端状态与服务端不一致。
   * 两种情况都让用户刷新重试，比悄悄改数据安全。
   *
   * @param provider - provider id
   * @param orderedIds - 该 provider 全部账号 id 的目标顺序
   */
  async reorderAccounts(provider: string, orderedIds: readonly string[]): Promise<void> {
    this.ensureLoaded()
    await this.updateAccounts(accounts => {
      const indices: number[] = []
      const currentIds: string[] = []
      accounts.forEach((entry, index) => {
        if (entry.provider === provider && entry.pendingLogin !== true) {
          indices.push(index)
          currentIds.push(entry.id)
        }
      })

      // 集合一致性校验（顺序无关）。
      const expected = new Set(currentIds)
      const got = new Set(orderedIds)
      const sameSet = orderedIds.length === currentIds.length
        && got.size === orderedIds.length
        && orderedIds.every(id => expected.has(id))
      if (!sameSet) {
        throw new Error(
          `账号列表已变化，请刷新后重试（期望 ${currentIds.length} 个账号，收到 ${orderedIds.length} 个）`,
        )
      }

      const next = [...accounts]
      // 按新顺序回填到该 provider 原本占用的下标上。
      indices.forEach((accountIndex, position) => {
        const id = orderedIds[position]
        const source = accounts.find(a => a.id === id)
        // 上面的集合校验已保证 source 必定存在；这里的判断只为类型收窄。
        if (source !== undefined) next[accountIndex] = source
      })
      return { accounts: next, result: undefined }
    })
    this.ctx.logger?.info?.(`[channel-pack] 已重排 ${provider} 账号顺序: ${orderedIds.join(', ')}`)
  }

  /**
   * 按凭据内容反查账号 id（供适配器记录"当前用的是哪个账号"）。
   */
  async findAccountIdByCredential(provider: string, identity: string): Promise<string> {
    if (identity.length === 0) return ''

    const identifierKey = 'access_token'
    for (const entry of this.listAccountsByProvider(provider)) {
      if (!entry.enabled) continue
      const resolved = await this.resolveCredentialByRef(entry.credentialRef)
      if (resolved === undefined) continue
      if (resolved[identifierKey] === identity) return entry.id
    }
    return ''
  }

  /** 解析某个 credentialRef 下的凭据 JSON；不可用时返回 undefined。 */
  private async resolveCredentialByRef(refName: string): Promise<Record<string, unknown> | undefined> {
    try {
      const resolved = await this.ctx.credentials.resolve(credentialRef(refName))
      if (!resolved) return undefined
      const parsed = JSON.parse(resolved.value) as unknown
      return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 按凭据里的**任意身份字段**查找同 provider 的已有账号。
   *
   * ## 与 {@link findAccountIdByCredential} 的区别
   *
   * ## 为什么必须容忍「字段缺失」
   *
   * 早期登录的凭据里可能**没有**该字段（例如 zcode 的 `user_id` 是
   * 2026-10-02 才补上的）。此时**跳过该条目**（视为「无法判断」），
   * 而不是把它当成「不匹配」或直接报错 —— 前者会漏判，
   * 后者会让老用户根本添加不了账号。
   *
   * @param provider - provider id（如 `zcode`）。
   * @param field - 凭据里用作身份判据的字段名（如 `user_id`）。
   * @param identity - 要比对的值（空串直接返回 `''`，调用方据空串放弃去重）。
   * @returns 匹配到的账号 id；无匹配返回空串。
   */
  async findAccountIdByIdentityField(
    provider: string,
    field: string,
    identity: string,
  ): Promise<string> {
    if (identity.length === 0) return ''
    for (const entry of this.listAccountsByProvider(provider)) {
      const resolved = await this.resolveCredentialByRef(entry.credentialRef)
      if (resolved === undefined) continue
      const value = resolved[field]
      // ⚠ 缺失该字段 ⇒ 无法判断，**跳过**（不是「不匹配」）。
      if (typeof value !== 'string' || value.length === 0) continue
      if (value === identity) return entry.id
    }
    return ''
  }

  /** 按 id 查找账号条目（含已停用账号）。 */
  findAccount(id: string): ProviderAccountEntry | undefined {
    return this.readAccounts().find(a => a.id === id)
  }

  /** 列出某 provider 的全部账号（含已停用），供「重测所有 / 重置所有」使用。 */
  listAccountsByProvider(provider: string): ProviderAccountEntry[] {
    return this.readAccounts().filter(a => a.provider === provider && a.pendingLogin !== true)
  }

  /**
   * 该 provider 是否**至少有一个已登录（凭据可用）的账号**。
   *
   * 供适配器的 `listModels` 做门控：没有已登录账号时返回空目录，让 DSH 的
   * `buildModelCatalog` 把整个 provider 分组隐藏（它显式
   * `.filter(group => group.models.length > 0)`），从而显著减少模型选择
   * 列表里用不上的条目（用户需求：「没有已登录账号就不显示该供应商的所有
   * 模型」）。
   *
   * ## 为什么判据是「凭据可解析」而不是「有条目」
   *
   * 1. **`logout()` 只清凭据、保留账号条目**（删除条目是另一条路径
   *    `removeAccount`）。若只看「有没有条目」，用户登出后模型仍会显示，
   *    门控形同虚设。
   * 2. **不看 `enabled`**：停用只应影响「自动选号」，与「是否已登录」无关。
   *    这与续期调度器「只按 `refreshable` 过滤、不看 `enabled`」是同一条
   *    既有约定（停用账号同样参与积分领取），故这里保持一致。
   *
   * ⚠️ **这是异步的**：需要逐个解析凭据。但只解析到**第一个可用账号**即返回
   * （短路），多账号场景下通常第一次就命中。
   *
   * ⚠️ **本方法只用于「目录展示」的门控**，绝不能用于路由判定 ——
   * DSH 约定 `listModels` 结果仅供参考，隐藏目录不等于拒绝请求
   * （被隐藏的模型仍可 `resolveModel` / 正常收发）。
   */
  async hasLoggedInAccount(provider: string): Promise<boolean> {
    for (const entry of this.listAccountsByProvider(provider)) {
      const credential = await this.resolveCredentialByRef(entry.credentialRef)
      if (credential !== undefined) return true
    }
    return false
  }

  /**
   * 按账号 id 解析凭据（**不检查 enabled**）。
   *
   * 限流重测必须能对已停用账号发请求（用户明确要求"停用的账号也能发送"），
   * 因此这里刻意与 {@link getAvailableAccount} 的过滤条件区分开：自动选择
   * 只认启用账号，而按 id 的显式探测认全部账号。
   * @returns 凭据对象；账号不存在或凭据不可用时返回 undefined。
   */
  async resolveCredentialForAccount(
    id: string,
  ): Promise<StoredTokenCredential | undefined> {
    const entry = this.findAccount(id)
    if (entry === undefined) return undefined
    const parsed = await this.resolveCredentialByRef(entry.credentialRef)
    if (parsed === undefined) return undefined
    return parsed as unknown as StoredTokenCredential
  }

  /**
   * 清除限流标记。
   *
   * @param accountId - 目标账号。
   * @param modelIds - 要清除的模型；省略时清除该账号的**全部**标记。
   * @returns 实际清除的标记数。
   */
  async clearModelRateLimits(accountId: string, modelIds?: readonly string[]): Promise<number> {
    this.ensureLoaded()
    const outcome = await this.updateAccounts(accounts => {
      const idx = accounts.findIndex(a => a.id === accountId)
      if (idx === -1) return { accounts, result: { removed: 0, targets: [] as string[] } }
      const entry = accounts[idx]
      const current = entry.modelRateLimits ?? {}
      const clearAccount = modelIds === undefined && entry.accountRateLimitResetAtMs !== undefined
      const limits = { ...current }
      let removed = clearAccount ? 1 : 0
      const targets = modelIds ?? Object.keys(limits)
      for (const modelId of targets) {
        if (Object.prototype.hasOwnProperty.call(limits, modelId)) {
          delete limits[modelId]
          removed++
        }
      }
      if (removed === 0) return { accounts, result: { removed: 0, targets: [] as string[] } }

      const next = [...accounts]
      const updated = { ...entry }
      if (clearAccount) delete updated.accountRateLimitResetAtMs
      // 清空后删除字段本身，避免 settings 里留下空对象噪音。
      if (Object.keys(limits).length === 0) delete updated.modelRateLimits
      else updated.modelRateLimits = limits
      next[idx] = updated
      return { accounts: next, result: { removed, targets: [...targets] } }
    })
    if (outcome.removed > 0) {
      this.ctx.logger?.info?.(
        `[channel-pack] 已清除限流标记: 账号 ${accountId} 模型 ${outcome.targets.join(', ')}（共 ${outcome.removed} 条）`,
      )
    }
    return outcome.removed
  }

  /**
   * 获取指定 provider + 模型的下一个可用账号。
   *
   * `modelId` 为空串时**不做限流过滤**——调用方（provider 的
   * resolveCredential 入口）此时还不知道要发哪个模型，只能退化为
   * "任取一个启用账号"。但 `enabled` 过滤在任何情况下都生效：
   * 停用账号绝不参与自动选择，空 modelId 也不例外。
   *
   * @param provider - provider id（`this.product.id`，不要写死字面量）
   * @param modelId - 目标模型；空串表示不按模型过滤
   * @param excludeAccountIds - 需要跳过的账号 id。
   *
   * **为什么需要 `excludeAccountIds`**：调用方在「请求级轮换」时会逐个换号
   * 重试，必须能拿到**下一个**账号而不是每次都拿回同一个。
   * 本池使用手动顺序或宿主注入的额度顺序，当失败类别**不写限流标记**时
   * （如 5xx / 请求错误 —— 它们不是限流，不该留徽章），
   * 刚失败的账号仍是排序第一，调用方若不排除它就会原地打转、
   * 换号形同虚设。Go 侧对应的是 `PickExcluding(tried)`（`pool.go:131`）。
   *
   * 在池这一层排除（而非让调用方自己跳过）是必要的：调用方只能拿到
   * 「池认为最优的一个」，无法枚举候选自己去重。
   */
  async getAvailableAccount(
    provider: string,
    modelId: string,
    excludeAccountIds?: ReadonlySet<string>,
    selectionContext?: QuotaAccountOrderContext,
  ): Promise<{ entry: ProviderAccountEntry; credential: StoredTokenCredential } | null> {
    const candidates = this.listAccountsByProvider(provider)
      .filter(a => a.enabled)
      .filter(a => excludeAccountIds === undefined || !excludeAccountIds.has(a.id))
      .filter(a => inferenceResetAt(a, modelId) <= Date.now())
    if (candidates.length === 0) return null
    // 手动顺序是基线。只有独立宿主明确开启额度优先时，才重排已过滤的候选。
    if (modelId && this.quotaAccountOrder && candidates.length > 1) {
      // 共用账号池的模型面可按会话模型查粘滞记录，限流仍按上游模型 ID 过滤。
      const context = selectionContext ?? { modelId }
      const free = this.isFreeInference(context.provider ?? provider, context.modelId)
      const order = this.quotaAccountOrder(provider, candidates.map(entry => entry.id), free ? { ...context, freeInference: true } : context)
      const positions = new Map(order.map((id, index) => [id, index]))
      candidates.sort((a, b) => (positions.get(a.id) ?? order.length) - (positions.get(b.id) ?? order.length))
    }
    //
    // 逐个尝试解析凭据，跳过占位/损坏条目（并记录原因，避免静默失败）
    const failures: string[] = []
    for (const entry of candidates) {
      // 先捕获代次租约；凭据读取是异步的，期间账号可能被删除/停用/重建。
      const lease = this.credentialLeaseForAccount(entry.id, entry.credentialRef)
      if (lease === undefined) {
        failures.push(`${entry.id}: 账号租约已失效`)
        continue
      }
      let resolved
      try {
        resolved = await this.ctx.credentials.resolve(credentialRef(entry.credentialRef))
      } catch {
        failures.push(`${entry.id}: 读取凭据失败`)
        continue
      }
      if (!resolved) {
        failures.push(`${entry.id}: 凭据未配置`)
        continue
      }
      try {
        const credential = JSON.parse(resolved.value) as StoredTokenCredential
        const current = this.findAccount(entry.id)
        const limited = current !== undefined && inferenceResetAt(current, modelId) > Date.now()
        if (current === undefined || !current.enabled || limited || !this.isAccountCredentialLeaseCurrent(lease)) {
          failures.push(`${entry.id}: 读取凭据期间账号状态已变化`)
          continue
        }
        if (!this.canInfer(provider, credential, modelId)) continue
        withAccountCredentialContext(credential, lease)
        if (failures.length > 0) {
          this.ctx.logger?.warn?.(
            `[channel-pack] ${failures.length} 个 ${provider} 账号不可用，已跳过：${failures.join('; ')}`,
          )
        }
        if (modelId) this.noteQuotaAccount?.(provider, current.id, modelId)
        return { entry: current, credential }
      } catch {
        failures.push(`${entry.id}: 凭据 JSON 损坏`)
        continue
      }
    }
    if (failures.length > 0) {
      this.ctx.logger?.warn?.(
        `[channel-pack] 没有可用的 ${provider} 账号：${failures.join('; ')}`,
      )
    }
    return null
  }

  /**
   * 更新某账号某模型的重置时间。
   *
   * 关键：基于**读取到的最新账号列表**做局部合并，再把整个列表写回。
   * settings scope 的 get() 返回的是服务内部快照，可能滞后于磁盘；
   * 但 replace() 是整体替换，因此这里每次都在最新快照上合并，
   * 避免"写 A 的限流 → 读旧快照 → 写 B 的限流"把 A 的记录抹掉。
   *
   * ⚠️ **只接受比现值更大的解禁时刻**（与
   * {@link updateAccountRateLimit} 同一约定）：
   *
   * 各 provider 的限流解析都有「解析不出时长 → 退回一个兜底值」的末端，而那个兜底
   * 通常是**短**的（cline 是 1 小时，而真实等待可能是 19 小时 39 分）。于是同一个
   * (账号, 模型) 上先写入的**真值**会被后写入的**兜底**覆盖 ——
   * cline「倒计时结束了还是失败，显示又 60 分钟」正是这样无限循环的。
   *
   * 并发场景最容易踩：同一 provider 的两个请求，一个拿到可解析的报文（写 19h39m），
   * 另一个拿到被 CDN 包成 HTML 的 429（写 1h），**后写的赢**。
   *
   * ⇒ 这里取「更长者」。真值被丢掉的风险不用担心：所有调用方写入的都是**未来**
   * 时刻，而过期的标记由 {@link sweepExpiredRateLimits} 清理。
   */
  async updateModelRateLimit(accountId: string, modelId: string, resetAtMs: number, expectedGeneration?: number): Promise<void> {
    this.ensureLoaded()
    if (!Number.isFinite(resetAtMs)) {
      this.ctx.logger?.warn?.(
        `[channel-pack] updateModelRateLimit: 账号 ${accountId} 模型 ${modelId} 收到非有限的解禁时刻 `
        + `${String(resetAtMs)}，已忽略（否则该模型会被永久限流）`,
      )
      return
    }
    const changed = await this.updateAccounts(accounts => {
      const idx = accounts.findIndex(a => a.id === accountId)
      if (idx === -1) {
        this.ctx.logger?.warn?.(
          `[channel-pack] updateModelRateLimit: 账号 ${accountId} 不在账号列表中（已知: ${accounts.map(a => a.id).join(', ') || '空'}）`,
        )
        return { accounts, result: false }
      }
      if (expectedGeneration !== undefined
        && (this.accountTombstones.has(accountId)
          || (this.accountGenerations.get(accountId) ?? 0) !== expectedGeneration)) {
        return { accounts, result: false }
      }
      const current = accounts[idx]!.modelRateLimits?.[modelId]
      // ⚠️ 判据用 `>=`：相等时无需写盘（省一次 IO），语义上也无差别。
      // 现值非有限（旧数据损坏）时**允许**被新值修掉 —— 那正是写它的机会。
      if (Number.isFinite(current) && current! >= resetAtMs) {
        this.ctx.logger?.info?.(
          `[channel-pack] updateModelRateLimit: 账号 ${accountId} 模型 ${modelId} 已有更长的限流标记 `
          + `(${new Date(current!).toISOString()} ≥ ${new Date(resetAtMs).toISOString()})，本次不覆盖`,
        )
        return { accounts, result: false }
      }
      const next = [...accounts]
      const entry = { ...next[idx]! }
      entry.modelRateLimits = { ...entry.modelRateLimits, [modelId]: resetAtMs }
      next[idx] = entry
      return { accounts: next, result: true }
    })
    if (changed) {
      this.ctx.logger?.info?.(
        `[channel-pack] 已记录限流: 账号 ${accountId} 模型 ${modelId} 重置于 ${new Date(resetAtMs).toISOString()}`,
      )
    }
  }

  /** 全号冷却属于这份确切租约，而非目录快照；更新一次即对所有模型生效。 */
  async updateAccountRateLimit(lease: AccountCredentialLease, resetAtMs: number): Promise<void> {
    if (!Number.isSafeInteger(resetAtMs) || resetAtMs <= 0) return
    await this.updateAccounts(accounts => {
      if (!this.isAccountCredentialLeaseCurrent(lease)) return undefined
      const idx = accounts.findIndex(entry => entry.id === lease.accountId)
      const entry = accounts[idx]
      if (entry === undefined || (entry.accountRateLimitResetAtMs ?? 0) >= resetAtMs) return undefined
      const next = [...accounts]
      next[idx] = { ...entry, accountRateLimitResetAtMs: resetAtMs }
      return { accounts: next, result: undefined }
    })
  }

  /** 清零某账号×模型的兜底失败计数（推理成功时调用）。 */
  noteInferenceSuccess(accountId: string, modelId: string): void {
    if (accountId && modelId) this.inferenceFailures.delete(`${accountId}\0${modelId}`)
  }

  /**
   * 兜底机制：账号×模型连续 **未识别** 失败达到 {@link FALLBACK_FAILURE_THRESHOLD} 次时，
   * 写入 {@link FALLBACK_COOLDOWN_MS} 冷却，让后续选号强制跳过该账号。
   *
   * 覆盖「额度已耗尽、但上游文案未被分类识别」的缺口：无论重试来自 SDK、宿主还是
   * 用户重发，失败都按账号累计，到阈值即换号，不再反复撞同一个不可用的号。
   *
   * ⚠️ 仅当池内还有 **其它启用账号** 时才触发：单账号保持原行为（冷却会造成
   * 「无号可用」，比重试更糟）。调用方负责只对未识别错误调用（见
   * {@link FALLBACK_EXCLUDED_CODES}）；限流/额度/认证等已有专属路径，不走这里。
   * 共享池的启用账号未必能服务当前模型面；可注入 acquireAlternative，在达到阈值后
   * 按渠道策略先选好备号，成功才冷却旧租约。不注入时保留单提供方的同步判据。
   *
   * @returns 是否触发了兜底冷却（调用方据此强制换号）。
   */
  async noteInferenceFailure(
    provider: string, accountId: string, modelId: string,
    policy?: { acquireAlternative: () => Promise<boolean>; expectedGeneration?: number },
  ): Promise<boolean> {
    if (!accountId || !modelId) return false
    const key = `${accountId}\0${modelId}`
    const next = (this.inferenceFailures.get(key) ?? 0) + 1
    if (next < FALLBACK_FAILURE_THRESHOLD) {
      this.inferenceFailures.set(key, next)
      return false
    }
    this.inferenceFailures.delete(key)
    const hasAlternative = policy ? await policy.acquireAlternative()
      : this.listAccountsByProvider(provider).some(a => a.enabled && a.id !== accountId)
    if (!hasAlternative) return false
    await this.updateModelRateLimit(accountId, modelId, Date.now() + FALLBACK_COOLDOWN_MS, policy?.expectedGeneration)
    this.ctx.logger?.warn?.(
      `[channel-pack] 兜底：账号 ${accountId} 模型 ${modelId} 连续 ${FALLBACK_FAILURE_THRESHOLD} 次未识别失败，`
      + `冷却 ${FALLBACK_COOLDOWN_MS / 60_000} 分钟并强制换号`,
    )
    return true
  }

  /** 清理已过期的重置时间记录 */
  async sweepExpiredRateLimits(): Promise<void> {
    this.ensureLoaded()
    await this.updateAccounts(accounts => {
      let changed = false
      const now = Date.now()
      const next = accounts.map(entry => {
        const copy = { ...entry }
        if (copy.accountRateLimitResetAtMs !== undefined && now >= copy.accountRateLimitResetAtMs) {
          delete copy.accountRateLimitResetAtMs
          changed = true
        }
        if (entry.modelRateLimits) {
          const limits = { ...entry.modelRateLimits }
          for (const [modelId, reset] of Object.entries(limits)) {
            if (reset > 0 && now >= reset) { delete limits[modelId]; changed = true }
          }
          copy.modelRateLimits = limits
        }
        return copy
      })
      return changed ? { accounts: next, result: undefined } : { accounts, result: undefined }
    })
  }

  /**
   * 读取当前完整状态快照（账号列表 + 模型黑名单）。
   *
   * 供备份导出使用：返回的副本与进程内权威副本解耦，调用方修改返回值
   * 不会污染池的运行时状态。`disabledModels` 是嵌套结构，必须深拷贝
   * （浅拷贝会让内层 provider 表仍共享引用）。
   */
  getStateSnapshot(): ChannelPackState {
    this.ensureLoaded()
    const disabledModels: ModelDisableMap = {}
    for (const [provider, models] of Object.entries(this.modelCache)) {
      disabledModels[provider] = { ...models }
    }
    return {
      accounts: [...this.cache],
      disabledModels,
    }
  }

  /**
   * 整体替换账号列表与模型黑名单（备份导入用）。
   *
   * 与 {@link changeState} 的约定一致：整体写入时
   * 必须同时携带账号与黑名单，否则会把另一份数据抹掉。这里一次落盘完成
   * 两件事，避免中间态。
   *
   * ⚠️ 导入数据来自用户提供的备份文件（可能被手工编辑），因此先经
   * `sanitizeAccounts` / `sanitizeDisabledModels` 归一化：只保留可用的
   * 账号条目及显式布尔的模型启停覆盖（`true` 关闭、`false` 打开），
   * 坏条目直接丢弃，而不是写进池里反复触发选号失败。
   */
  async replaceAll(
    accounts: readonly ProviderAccountEntry[],
    disabledModels: ModelDisableMap,
  ): Promise<void> {
    this.ensureLoaded()
    const nextAccounts = sanitizeAccounts(accounts)
    const nextDisabledModels = sanitizeDisabledModels(disabledModels)
    await this.changeState(state => ({
      state: { ...state, accounts: nextAccounts, disabledModels: nextDisabledModels },
      result: undefined,
    }), () => {
      this.resetAccountGenerations(nextAccounts)
      for (const entry of nextAccounts) this.accountTombstones.delete(entry.id)
    })
  }
}

/**
 * `listModels` 的门控：**该 provider 是否应在模型目录中展示**。
 *
 * ## 需求来源
 *
 * 「如果某供应商没有已登录的账号，就不显示该供应商的所有模型 —— 这样对大多数
 * 用户来说模型选择选项卡臃肿的问题能改善很多。」
 *
 * ## 为什么可行：DSH 原生支持「空目录即隐藏」
 *
 * `dsh-api-session-controller` 的 `buildModelCatalog` 显式做了
 * `.filter(group => group.models.length > 0)`（注释：*"successful non-empty
 * provider groups"*）。因此适配器返回 `[]` 就能让整个 provider 分组从模型
 * 选择器中消失 —— **无需任何前端改动**。
 *
 * ⚠️ **必须返回空数组，不能抛错**：`buildModelCatalog` 的 `catch` 会把抛错
 * 归入 `failures`，界面上会多出一条 provider 报错，比「不显示」更糟。
 *
 * ⚠️ **不影响路由**：`catalog.routableProviders` 由 `listProviders()` 单独
 * 生成（不经过该 filter），且 DSH 明确约定 *"Catalog membership is advisory
 * and never changes routing"* —— 隐藏目录不等于拒绝请求，已持久化的模型
 * 仍能 `resolveModel` / 正常收发。
 *
 * ## 判定语义
 *
 * @param accountPool - 适配器的账号池（可能为 undefined）。
 * @param provider - provider id。
 */
export async function providerCatalogVisible(
  accountPool: AccountPool | undefined,
  provider: string,
): Promise<boolean> {
  if (!resolveHideWithoutAccountFlag(process.env.DSH_HIDE_MODELS_WITHOUT_ACCOUNT)) return true
  if (accountPool === undefined) return true
  // 能力检测：单测替身通常只 mock 了 disabledModelsFor 等少量方法。
  if (typeof accountPool.hasLoggedInAccount !== 'function') return true
  try {
    return await accountPool.hasLoggedInAccount(provider)
  } catch {
    // 读凭据异常（存储损坏等）时保守展示：宁可多显示，也不要让用户
    // 因为一次读取抖动而「所有模型都不见了」且无从排查。
    return true
  }
}

/**
 * 解析 `DSH_HIDE_MODELS_WITHOUT_ACCOUNT`；**默认开启**。
 *
 * 只有显式假值（`0` / `false` / `no` / `off`）才关闭。与 `isTruthyFlag`
 * 的「默认关」语义相反，故单列一个函数，**不要混用**。
 */
function resolveHideWithoutAccountFlag(raw: string | undefined): boolean {
  if (raw === undefined) return true
  const value = raw.trim().toLowerCase()
  return !(value === '0' || value === 'false' || value === 'no' || value === 'off')
}
