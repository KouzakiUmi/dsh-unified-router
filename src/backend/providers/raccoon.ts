import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { reportLedgerAccount } from '../../../vendor/channel-pack/src/token-ledger.js'
import { RaccoonAuth, type RaccoonRelayLoginFactory } from '../../../vendor/channel-pack/src/raccoon-auth.js'
import { RACCOON, RACCOON_PRO, type RaccoonProduct } from '../../../vendor/channel-pack/src/raccoon-product.js'
import { registerRaccoonLlm } from '../../../vendor/channel-pack/src/raccoon-adapter.js'
import type { RaccoonRemoteModel } from '../../../vendor/channel-pack/src/raccoon-adapter.js'
import { isRaccoonExpired, isRaccoonRefreshable, type RaccoonCredential } from '../../../vendor/channel-pack/src/raccoon.js'
import { accountCredentialContextOf, withAccountCredentialContext, withDefaultCredentialContext, type AccountPool } from '../../../vendor/channel-pack/src/account-pool.js'
import type { ProviderContext } from './context.js'
import { createRaccoonWebProvider } from './raccoon-web.js'

/**
 * 统一模式的目录合并：订阅侧条目去掉 `-p` 后缀并入免费侧目录。
 *
 * - **免费侧条目优先**：免费面是统一模型的默认服务面（选号免费优先），
 *   徽标与思考档位以它为准；订阅侧同 id 的条目不覆盖。
 * - **订阅独有模型**（免费账号目录里没有的）补进差集，id 用去 `-p` 的统一名。
 * - 不在此过滤倍率：`billing_effective_multiplier` 只是展示信息（沿用
 *   「两侧目录只认上游」的既有规则）。
 */
export function mergeUnifiedRaccoonCatalogs(
  freeModels: readonly RaccoonRemoteModel[],
  proModels: readonly RaccoonRemoteModel[],
  previous: readonly RaccoonRemoteModel[] = [],
): RaccoonRemoteModel[] {
  // 空数组是上游未确认本侧（无凭据/暂不可读），不是确认下架。只沿用本侧
  // 最近有证据的行；订阅原始 ID 必须取自该侧目录，绝不从统一 ID 拼接。
  const oldProId = (model: RaccoonRemoteModel) => model.unifiedAvailability?.proId
  const hadFree = previous.some(model => model.unifiedAvailability?.freeExcluded !== undefined
    || oldProId(model) === null)
  const knownFree = freeModels.length > 0 || hadFree
  const knownPro = proModels.length > 0 || previous.some(model => oldProId(model) !== undefined)
  const free = freeModels.length ? freeModels : previous.filter(model => {
    const available = model.unifiedAvailability
    // v1 缓存：只有订阅侧时，缺 freeExcluded 的条目不能证明免费侧也支持。
    return available && available.freeExcluded !== true && (hadFree || available.proId === undefined)
  })
  const paid = proModels.length ? proModels : previous.flatMap(model => {
    const id = oldProId(model)
    return typeof id === 'string' && id ? [{ ...model, id }] : []
  })
  const proById = new Map<string, RaccoonRemoteModel>()
  for (const model of paid) {
    const id = model.id.endsWith('-p') ? model.id.slice(0, -2) : model.id
    if (!proById.has(id)) proById.set(id, model)
  }
  const rows = free.map(model => {
    const pro = proById.get(model.id)
    proById.delete(model.id)
    return { ...model, unifiedAvailability: { freeExcluded: false, ...(pro ? { proId: pro.id } : knownPro ? { proId: null } : {}) } }
  })
  return [...rows, ...[...proById].map(([id, model]) => ({
    ...model, id, unifiedAvailability: { ...(knownFree ? { freeExcluded: true } : {}), proId: model.id },
  }))]
}

export function mountRaccoon(
  { ctx, pool, throwIfAllAccountsRateLimited, readImage, readImageRequest, catalogFile, noteQuotaAccount, lowBalanceAccount, hasSufficientBalance, web }: ProviderContext,
  /** 「统一免费与订阅模型」开关（live getter：切换即时生效，无需重启）。 */
  isUnifiedModels?: () => boolean,
  /** 手机转接登录工厂（宿主注入）；缺席时 relay 回退 loopback。 */
  relayLogin?: RaccoonRelayLoginFactory,
) {
  type RaccoonSide = 'free' | 'pro'
  pool.setInferenceEligibility(RACCOON.id, stored => {
    const credential = stored as unknown as RaccoonCredential
    return !!credential?.access_token && (!isRaccoonExpired(credential) || isRaccoonRefreshable(credential))
  })
  /**
   * 会话关联（`X-RACCOON-Turn-ID` / `X-RACCOON-Title`）的宿主侧来源。
   *
   * 官方 box-agent 的 fallback 规则（`box_agent/acp/__init__.py`）是
   * `turn_id = turn_id or f"{session_id}-turn-{turn_counter + 1}"` ——
   * 由「调用方拥有」的计数拼出来，不是上游分配的 uuid。DSH 的对应物是
   * `turn/start` 事件的 `turn` 号（`@deepseek-ai/dsh-session`：每轮开始
   * 由 agent loop 递增并先于该轮首个模型请求落盘），这里按同一格式从
   * 宿主事实拼出 —— 有真实来源、格式与官方一致，**不是编造**。
   *
   * 标题来自 `ctx.sessionTitle.get(session)` 的落盘快照（含用户改名的
   * 覆盖）；官方桌面端同样把会话标题发给上游（`upstream_title`）。
   *
   * 两条缺席路径都保持「不发」（与官方「只发非空项」一致）：
   * - 宿主没有 `sessions` / `sessionTitle` 服务（离线测试内核、极老宿主）；
   * - 会话还没开始任何 turn / 还没有标题快照。
   */
  const raccoonCorrelation = (() => {
    if (typeof ctx.on !== 'function') return undefined
    /** sessionId → 已观测到的最新 turn 号（`turn/start` 落盘即更新）。 */
    const turns = new Map<string, number>()
    const maxTurns = 512
    const rememberTurn = (sessionId: string, turn: number) => {
      // LRU：长时间运行的宿主不能为所有历史会话永久保留 turn 号。
      turns.delete(sessionId)
      turns.set(sessionId, turn)
      if (turns.size > maxTurns) {
        const oldest = turns.keys().next().value
        if (oldest !== undefined) turns.delete(oldest)
      }
    }
    try {
      ctx.on('session/event', (session: { id: string }, event: { type: string; data?: { turn?: number } }) => {
        if (event.type !== 'turn/start' || typeof event.data?.turn !== 'number') return
        rememberTurn(session.id, event.data.turn)
      })
    } catch {
      return undefined
    }
    return (sessionId: string): { turnId?: string; title?: string } | undefined => {
      const sessions = ctx.get('sessions') as { get?: (id: string) => unknown } | undefined
      const sessionTitle = ctx.get('sessionTitle') as
        { get?: (session: unknown) => { title?: string } | undefined } | undefined
      const turn = turns.get(sessionId)
      if (turn !== undefined) {
        turns.delete(sessionId)
        turns.set(sessionId, turn)
      }
      let title: string | undefined
      try {
        const session = sessions?.get?.(sessionId)
        if (session !== undefined && session !== null) {
          const snapshot = sessionTitle?.get?.(session)
          if (typeof snapshot?.title === 'string' && snapshot.title.length > 0) title = snapshot.title
        }
      } catch {
        // 标题是辅助关联信息：读取失败按缺席处理，绝不让推理失败。
      }
      if (turn === undefined && title === undefined) return undefined
      return {
        ...(turn === undefined ? {} : { turnId: `${sessionId}-turn-${turn}` }),
        ...(title === undefined ? {} : { title }),
      }
    }
  })()
  // ===== Raccoon（商汤小浣熊）：免费版 `raccoon` + 订阅版 `raccoon-pro` =====
  // 第九个产品线，模型层是**两个 provider**（同一上游账号体系的两个模型面），
  // 账号层只有**一个池**（`raccoon`）。
  // 登录分两条：**桌面**走官方 loopback 浏览器授权（上游授权页 + 本机回环收码），
  // **手机**走转接登录（`method:'relay'`：官方授权页装进 proot 内无头 Chrome，画面
  // 镜像到设置页，授权码仍回本机回环接收器 —— 手机系统浏览器不放行 127.0.0.1
  // 回环导航）；旧微信扫码/短信本地页仅保留为显式 fallback；凭据可静默续期。
  //
  // ⚠️ 回环 redirect 必须是 `127.0.0.1`（2026-12-14 上游收紧，localhost 被拒），
  // 详见 `raccoon-loopback-login.ts` 与 `lib/raccoon-relay-login.js`。
  //
  // ⚠️ **不依赖客户端**：宿主 Node 进程收不到 `office-raccoon://auth/callback`
  // 自定义协议，但官方支持 `desktop_callback=loopback`，故默认完全绕开该回调。
  // 凭据存插件自有的 ctx.credentials，不读客户端任何文件。
  //
  // 服务名由 RaccoonAuth 依 product.id 派生（免费版 → ctx.raccoonAuth）；
  // 订阅版显式给 `raccoonProAuth`（`raccoon-proAuth` 带连字符，不便按属性访问）。
  // 不注册斜杠命令：入口在设置页的渠道卡片。
  //
  // ## 两个模型 provider + 一个账号池（2026-11 架构三次修订）
  //
  // **两侧模型池完全独立**：免费面与订阅面各自用**本侧账号的凭据**去上游拉目录
  //（`RaccoonAuth.fetchModelsWithCredential`），上游对该账号返回什么模型就展示
  // 什么模型，**不做任何倍率过滤**。目录的独立性来自「用不同账号拉取」，不是
  // 来自把同一份目录按 `billing_effective_multiplier` 劈成两半（上一版的做法，
  // 会把免费账号看得到的计费模型从目录里删掉）。
  //
  // ⚠️ **账号不再分池**：所有小浣熊账号都在 `raccoon` 池，靠 `plan` 字段
  //（登录后由 `RaccoonAuth.fetchPlan` 探测写入）决定服务哪一面：
  // - 免费侧只取 `plan !== 'pro'`（`free` / `unknown` / 缺省都算免费侧 ——
  //   探测失败时宁可用免费模型，也不能误扣付费额度）；
  // - 订阅侧只取 `plan === 'pro'`。
  //
  // 分池方案（上一版）的病根是「用户选错卡片 → 账号永久错配」，而套餐是会变的；
  // 单池 + 打标让登录与选号解耦：登录一律进同一个池，探测失败只降级不丢账号。
  //
  // 限流/停用过滤仍由 `getAvailableAccount` 负责：plan 只用来**圈定候选**
  // （把另一侧的账号放进 `excludeAccountIds`），选号核心一行不改。
  // 目录侧同样只做「用本侧凭据拉」这一件事：`fetchRemoteModels` 直接返回
  // `auth.fetchModelsWithCredential(credential)` 的完整结果，**不改**
  // `raccoon-adapter.ts` 的协议行为（它仍是上游 vendored 实现）。
  /** 账号属于哪一侧：`'pro'` 之外的取值（含缺省/unknown）一律归免费侧。 */
  const raccoonSideOf = (entry: { plan?: 'free' | 'pro' | 'unknown' }): RaccoonSide =>
    entry.plan === 'pro' ? 'pro' : 'free'
  /** 统一模式是否生效（未注入 getter 时恒为关：保持两侧独立的老行为）。 */
  const unified = () => isUnifiedModels?.() === true
  /** 单池里属于某一侧的账号（保持池内手动顺序）。 */
  const raccoonAccountsOf = (side: RaccoonSide) =>
    pool.listAccountsByProvider(RACCOON.id).filter(entry => raccoonSideOf(entry) === side)
  const adapterAccountsOf = (side: RaccoonSide) =>
    unified() && side === 'free' ? pool.listAccountsByProvider(RACCOON.id) : raccoonAccountsOf(side)
  /**
   * 交给 `getAvailableAccount` 的**排除集合**：对侧账号的 id。
   *
   * 这是「按 plan 筛候选」与「复用池的选号逻辑」两件事的接缝 —— 池的
   * `getAvailableAccount(provider, modelId, excludeAccountIds)` 已经负责
   * 启用过滤、模型限流过滤与手动顺序，故只需把不属于本侧的账号排除掉。
   */
  const raccoonOtherSideIds = (side: RaccoonSide): Set<string> =>
    new Set(raccoonAccountsOf(side === 'free' ? 'pro' : 'free').map(entry => entry.id))
  /** 合并两个 id 集合（统一选号要同时排除「对侧账号」与「已试账号」）。 */
  const unionIds = (a: ReadonlySet<string>, b: ReadonlySet<string>): Set<string> => {
    const out = new Set(a)
    for (const id of b) out.add(id)
    return out
  }
  /**
   * 按套餐投影单池中的账号，供目录门控、凭据反查与排队换号共用。
   * 模型偏好仍按提供方 ID 保存，限流标记按实际账号与出站模型 ID 写入。
   */
  const raccoonSidePool = (side: RaccoonSide): AccountPool => new Proxy(pool, {
    get(target, prop) {
      if (prop === 'hasLoggedInAccount') {
        return async () => {
          for (const entry of adapterAccountsOf(side)) {
            if (await target.resolveCredentialForAccount(entry.id) !== undefined) return true
          }
          return false
        }
      }
      if (prop === 'listAccountsByProvider') return () => adapterAccountsOf(side)
      if (prop === 'findAccountIdByCredential') {
        return async (_provider: string, token: string) => {
          const id = await target.findAccountIdByCredential(RACCOON.id, token)
          return adapterAccountsOf(side).some(entry => entry.id === id) ? id : ''
        }
      }
      if (prop === 'findAccountIdByIdentityField') {
        return async (_provider: string, field: string, identity: string) => {
          const id = await target.findAccountIdByIdentityField(RACCOON.id, field, identity)
          return adapterAccountsOf(side).some(entry => entry.id === id) ? id : ''
        }
      }
      const value = Reflect.get(target, prop)
      // 方法一律绑到真池上：让 `this.cache` 等私有状态照旧落在真实例里。
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
  /**
   * 统一模式选号：**免费侧优先**（沿用「宁可用免费模型也不误扣付费额度」），
   * 仅挑模型目录允许的侧；限流键按该侧真实 id，与出站翻译一致。
   */
  const fallbackRoutes = new Map(mergeUnifiedRaccoonCatalogs(RACCOON.fallbackModels, RACCOON_PRO.fallbackModels)
    .map(model => [model.id, model.unifiedAvailability!]))
  const unifiedRoute = (modelId: string): { free: boolean; proId: string | null } => {
    const available = raccoonAdapter.unifiedAvailability(modelId)
    const fallback = fallbackRoutes.get(modelId)
    // 有远端目录却找不到该行：旧会话也不能把已下架/无证据的型号猜到另一侧。
    if (!available && raccoonAdapter.catalogStatus().source !== 'fallback') return { free: false, proId: null }
    return {
      free: (available?.freeExcluded ?? fallback?.freeExcluded) === false,
      proId: available?.proId === undefined ? fallback?.proId ?? null : available.proId,
    }
  }
  const raccoonPick = async (side: RaccoonSide, modelId: string, exclude: ReadonlySet<string> = new Set()) => {
    const selection = { provider: side === 'free' ? RACCOON.id : RACCOON_PRO.id, modelId }
    const pick = async (accountSide: RaccoonSide, wireModelId: string, excluded = exclude) => {
      const available = await pool.getAvailableAccount(RACCOON.id, wireModelId, unionIds(excluded, raccoonOtherSideIds(accountSide)), selection)
      // 读凭据期间续期/套餐探测可能更新条目，不可拿对侧凭据去发当前路由。
      return available && raccoonSideOf(available.entry) === accountSide ? available : null
    }
    if (side === 'pro' || !unified()) return pick(side, modelId)
    const route = unifiedRoute(modelId)
    if (route.free) {
      const free = await pick('free', modelId)
      if (free) {
        // 仅用户已合并两侧且此型号确有订阅路由时，才允许提前用余额充足的订阅号。
        // 未知余额不证明有余量；没有可用订阅凭据时，仍使用刚刚选到的体验号。
        if (route.proId && hasSufficientBalance && !pool.isFreeInference(RACCOON.id, modelId) && lowBalanceAccount?.(RACCOON.id, free.entry.id)) {
          const skip = new Set(exclude)
          for (const entry of raccoonAccountsOf('pro')) {
            if (!hasSufficientBalance(RACCOON.id, entry.id)) skip.add(entry.id)
          }
          const paid = await pick('pro', route.proId, skip)
          if (paid && unified() && hasSufficientBalance(RACCOON.id, paid.entry.id)) return paid
        }
        return free
      }
    }
    return route.proId === null ? null : pick('pro', route.proId)
  }
  /**
   * 取某一侧的可用凭据（供远端目录使用）。
   *
   * 上游的模型目录是**按账号套餐**下发的（免费账号与订阅账号看到的目录不同），
   * 故必须用本侧账号的凭据去拉；没有本侧账号时返回 `undefined`（调用方返回空
   * 目录，由适配器回退兜底表 —— 绝不借用另一侧的凭据，那会拿到另一侧的目录）。
   */
  const raccoonSideCredential = async (side: RaccoonSide): Promise<{
    credential: RaccoonCredential
    account: { id: string; credentialRef: string }
  } | undefined> => {
    try {
      const available = await pool.getAvailableAccount(RACCOON.id, '', raccoonOtherSideIds(side))
      if (!available || raccoonSideOf(available.entry) !== side) return undefined
      return { credential: available.credential as unknown as RaccoonCredential, account: available.entry }
    } catch {
      return undefined
    }
  }
  const bindRaccoonCredential = <T>(credential: T, account: { id: string; credentialRef: string }): T => {
    const lease = accountCredentialContextOf(credential)
    if (lease === undefined || lease.accountId !== account.id || lease.credentialRef !== account.credentialRef
      || !pool.isAccountCredentialLeaseCurrent(lease)) {
      throw new Error('raccoon: 选中账号已删除或凭据引用已变化')
    }
    return credential
  }
  const mountRaccoon = (
    product: RaccoonProduct,
    auth: RaccoonAuth,
    /** 本适配器服务的那一侧（决定按 plan 圈定候选）。 */
    side: RaccoonSide,
    /** 另一侧（订阅面）的远端目录拉取；统一模式合并目录用。仅免费面注入。 */
    proRemoteFetch?: () => Promise<{ models: RaccoonRemoteModel[]; credential?: RaccoonCredential }>,
  ): ReturnType<typeof registerRaccoonLlm> => {
    let adapter!: ReturnType<typeof registerRaccoonLlm>
    adapter = registerRaccoonLlm(ctx, {
    catalogFile: catalogFile(product.id),
    // 预选之后，余额刚变化时仍保留未分类失败的有界兜底。
    ...(lowBalanceAccount ? { lowBalanceAccount } : {}),
    // 会话关联头注入：免费/订阅两面共用同一宿主会话域（turn 号与标题
    // 都是会话属性，不是账号/套餐属性）。宿主服务缺席时该字段为
    // undefined，适配器回退「不发」。
    ...(raccoonCorrelation === undefined ? {} : { correlation: raccoonCorrelation }),
    ...(side === 'free'
      ? { catalogScope: () => unified() ? 'unified-routing-v1' : '' }
      : { isCatalogHidden: unified }),
    credentialRef: credentialRef(product.defaultCredentialRef),
    resolveCredential: async (modelId?: string) => {
      const available = await raccoonPick(side, modelId ?? '')

      // 联合（历史遗留），与 `RaccoonCredential` 无充分重叠，故经 `unknown` 转换。
      if (available) {
        // Token 账本（第 2 期）：回报「本笔请求解析出的账号」。
        reportLedgerAccount(product.id, available.entry.id)
        if (modelId) noteQuotaAccount?.(product.id, available.entry.id, modelId)
        return bindRaccoonCredential(available.credential as unknown as RaccoonCredential, available.entry)
      }
      if (side === 'free' && unified()) {
        // 合并所有允许的套餐再判断「全部」；限流取每个账号真实的出站键，消息仍用统一 ID。
        const model = modelId ?? ''
        const route = unifiedRoute(model)
        if (!route.free && !route.proId) throw new LlmError('raccoon: 没有此模型的可用套餐目录证据', 'MISSING_CREDENTIAL')
        const candidates = pool.listAccountsByProvider(RACCOON.id).flatMap(entry => {
          const key = raccoonSideOf(entry) === 'pro' ? route.proId : route.free ? model : null
          return key === null ? [] : [{ enabled: entry.enabled, accountRateLimitResetAtMs: entry.accountRateLimitResetAtMs,
            modelRateLimits: { [model]: entry.modelRateLimits?.[key] ?? 0 } }]
        })
        throwIfAllAccountsRateLimited(product, model, candidates)
        if (!route.free) throw new LlmError('raccoon: 此模型没有可用订阅账号', 'MISSING_CREDENTIAL')
      } else {
        throwIfAllAccountsRateLimited(product, modelId, raccoonAccountsOf(side))
      }
      // 池号存在时不得从旧默认 ref 偷跑：即使存在未登录或停用条目，也不能绕过选号策略。
      if (pool.listAccountsByProvider(RACCOON.id).length > 0) {
        throw new LlmError('raccoon: 没有符合当前模型与套餐的可用账号', 'MISSING_CREDENTIAL')
      }
      const resolved = await ctx.credentials.resolve(credentialRef(product.defaultCredentialRef))
      if (!resolved) return undefined
      try {
        const credential = JSON.parse(resolved.value) as RaccoonCredential
        return withDefaultCredentialContext(credential)
      } catch {
        return undefined
      }
    },
    refresh: async (accountId?: string, _reason?: 'auth', expectedGeneration?: number) => {
      // 账号都在 `raccoon` 池，故按池查（不能按 product.id 查，订阅侧查不到）。
      const entry = accountId === undefined ? undefined
        : pool.listAccountsByProvider(RACCOON.id).find(account => account.id === accountId)
      if (accountId !== undefined && entry === undefined) throw new Error(`${product.id}: account no longer exists`)
      if (entry?.enabled === false) throw new Error(`${product.id}: account disabled`)
      if (entry) {
        const lease = pool.credentialLeaseForAccount(entry.id, entry.credentialRef)
        if (lease === undefined || (expectedGeneration !== undefined && lease.generation !== expectedGeneration)) {
          throw new Error(`${product.id}: account lease no longer exists`)
        }
        const refreshed = await auth.refreshAccountCredential(entry.credentialRef, pool, entry.id, lease.generation)
        if (!pool.isAccountCredentialLeaseCurrent(lease) || !pool.findAccount(entry.id)?.enabled) throw new Error(`${product.id}: account unavailable`)
        return withAccountCredentialContext(refreshed, lease)
      }
      if (pool.listAccountsByProvider(RACCOON.id).length > 0) throw new LlmError('raccoon: 不可回退到默认凭据', 'MISSING_CREDENTIAL')
      await auth.refresh()
      const resolved = await ctx.credentials.resolve(credentialRef(product.defaultCredentialRef))
      if (!resolved) throw new Error(`${product.id}: credential no longer exists`)
      return JSON.parse(resolved.value) as RaccoonCredential
    },
    refreshAccount: async (
      accountId: string,
      credentialRefName: string,
      expectedGeneration?: number,
      _reason?: 'auth',
    ) => {
      const entry = pool.listAccountsByProvider(RACCOON.id).find(account => account.id === accountId)
      if (entry === undefined || entry.credentialRef !== credentialRefName) {
        throw new Error(`${product.id}: account no longer exists`)
      }
      if (entry.enabled === false) throw new Error(`${product.id}: account disabled`)
      const lease = pool.credentialLeaseForAccount(accountId, credentialRefName)
      if (lease === undefined || (expectedGeneration !== undefined && lease.generation !== expectedGeneration)) {
        throw new Error(`${product.id}: account lease no longer exists`)
      }
      const next = await auth.refreshAccountCredential(credentialRefName, pool, accountId, lease.generation)
      if (!pool.isAccountCredentialLeaseCurrent(lease) || !pool.findAccount(accountId)?.enabled) throw new Error(`${product.id}: account unavailable`)
      return withAccountCredentialContext(next, lease)
    },
    nextAccount: async (modelId, tried) => {
      const next = await raccoonPick(side, modelId, tried)
      if (!next) return undefined
      reportLedgerAccount(product.id, next.entry.id)
      noteQuotaAccount?.(product.id, next.entry.id, modelId)
      return { accountId: next.entry.id, credential: bindRaccoonCredential(next.credential as unknown as RaccoonCredential, next.entry) }
    },
    // 远端模型目录：用**本侧账号**的凭据拉（`fetchModelsWithCredential` 负责
    // Bearer 头 + visible 过滤 + 含倍率的展示名）。上游给这个账号返回什么模型，
    // 本产品就展示什么模型 —— **不做倍率过滤**：计费倍率只是展示信息，不是归属
    // 判据，按它劈目录会让免费账号看得到的计费模型整条消失。
    // 远端返回空（无本侧账号 / 失败）时，适配器回退到本产品自己的兜底表；
    // 两侧目录的独立性来自「用不同账号拉」，而不是来自过滤。
    fetchRemoteModels: async previous => {
      const selected = await raccoonSideCredential(side)
      const own = selected === undefined ? [] : await auth.fetchModelsWithCredential(selected.credential)
      if (selected !== undefined && own.length > 0) adapter.rememberAccountCatalog(selected.credential, own)
      if (side !== 'free' || !unified() || proRemoteFetch === undefined) return { models: own, complete: own.length > 0 }
      let proModels: RaccoonRemoteModel[] = [], proCredential: RaccoonCredential | undefined
      try {
        const pro = await proRemoteFetch()
        proModels = pro.models
        proCredential = pro.credential
      } catch { /* 本侧目录不可读，不构成下架证据 */ }
      if (proCredential !== undefined && proModels.length > 0) adapter.rememberAccountCatalog(proCredential, proModels)
      if (!own.length && !proModels.length) return { models: [], complete: false }
      return { models: mergeUnifiedRaccoonCatalogs(own, proModels, previous), complete: own.length > 0 && proModels.length > 0 }
    },
    // 图片字节桥接：按模型能力判定（远端 tags 含 vision）。
    readImage: readImage,
    // ⚠️ raccoon 尤其需要请求版本：该网关按**请求体字节**设限
    // （实测 `HTTP_413: request body exceeds 10MB`，两张大截图就占掉大半配额）。
    readImageRequest: readImageRequest,
    // 两侧按套餐读取账号，模型偏好和写入仍由真实账号池管理。
    accountPool: raccoonSidePool(side),
    // 统一模式出站翻译：订阅账号只使用本侧目录或策展表里确认的真实 ID，
    // 免费账号原样。适配器据此构造请求体与限流标记，选号/账本仍记统一 id。
    ...(side === 'free' ? {
      outboundModelId: (modelId: string, accountId: string | undefined): string => {
        if (!unified()) return modelId
        const entry = accountId === undefined ? undefined : pool.findAccount(accountId)
        const route = unifiedRoute(modelId)
        const actual = entry?.plan === 'pro' ? route.proId : route.free ? modelId : null
        if (!actual || (accountId !== undefined && !entry?.enabled)) throw new LlmError('raccoon: 当前账号或模型套餐不可用', 'MISSING_CREDENTIAL')
        return actual
      },
    } : {}),
    product,
  })
    return adapter
  }

  /** 免费版：目录 = 免费账号在上游看到的那一份（不按倍率过滤）。 */
  const raccoon = new RaccoonAuth(ctx, relayLogin ? { relayLogin } : {})
  /** 订阅版：目录 = 订阅账号在上游看到的那一份（同样不按倍率过滤）。 */
  const raccoonPro = new RaccoonAuth(ctx, { product: RACCOON_PRO, serviceName: 'raccoonProAuth', ...relayLogin ? { relayLogin } : {} })
  /** 订阅侧远端目录（统一模式给免费面合并用；独立模式下无人调用）。 */
  const proRemoteFetch = async () => {
    const selected = await raccoonSideCredential('pro')
    if (selected === undefined) return { models: [] }
    const models = await raccoonPro.fetchModelsWithCredential(selected.credential)
    if (models.length > 0) raccoonProAdapter.rememberAccountCatalog(selected.credential, models)
    return { models, credential: selected.credential }
  }
  /** 合并后不显示「体验版」后缀，直接显示 `Raccoon`；未合并时显示 `Raccoon 体验版`。 */
  const raccoonProduct: RaccoonProduct = {
    ...RACCOON,
    get displayName() { return unified() ? 'Raccoon' : RACCOON.displayName },
  }
  const raccoonAdapter: ReturnType<typeof registerRaccoonLlm> = mountRaccoon(raccoonProduct, raccoon, 'free', proRemoteFetch)
  const raccoonProAdapter = mountRaccoon(
    RACCOON_PRO,
    raccoonPro,
    'pro',
  )
  pool.setFreeInferenceCheck(RACCOON.id, id => raccoonAdapter.isFreeInference(id))
  pool.setFreeInferenceCheck(RACCOON_PRO.id, id => raccoonProAdapter.isFreeInference(id))

  const webProviders = web ? [{
    channelId: RACCOON.id,
    capability: 'search' as const,
    provider: createRaccoonWebProvider({
      pool,
      auth: raccoon,
      isEnabled: (provider, capability) => capability === 'search' && web.isEnabled?.(provider, capability) === true,
      ...(web.fetchImpl ? { fetchImpl: web.fetchImpl } : {}),
    }),
  }] : []
  return { auth: raccoon, subscriptionAuth: raccoonPro, adapters: { [RACCOON.id]: raccoonAdapter, [RACCOON_PRO.id]: raccoonProAdapter },
    webProviders, maintain: () => raccoon.refreshAll(pool) }
}
