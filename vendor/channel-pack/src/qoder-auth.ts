/**
 * Qoder 认证服务。
 *
 * 与 LobsterAI 侧的实质差异只有两处：
 *
 * 1. **没有客户端版本号**。LobsterAI 的 exchange/续期/签到都要带 `version`，
 *    Qoder 不需要，故本服务没有 `resolveClientVersion`。
 * 2. **续期载荷是 `{refresh_token, machine_id}`**，`machine_id` 必须随凭据
 *    持久化并原样回传（见 `qoderRefreshBody`）。
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import {
  QODER_REQUEST_TIMEOUT_MS,
  QODER_REFRESH_PATH,
  applyQoderRefresh,
  isQoderExpired,
  isQoderRefreshable,
  parseQoderTokenPayload,
  qoderCredentialExpiresAtMs,
  qoderRefreshBody,
  type QoderCredential,
} from './qoder.js'
import { QODER, type QoderProduct } from './qoder-product.js'
import {
  runQoderLoginFlow,
  startQoderLoginFlow,
  type QoderLoginFlowOptions,
  type QoderLoginFlowResult,
} from './qoder-oauth.js'
import { RefreshScheduler } from './refresh.js'
import { AccountPool, type AccountCredentialLease } from './account-pool.js'
import {
  shouldRefreshNow,
  syncAccountExpiry,
  type ExpiryAccessors,
} from './expiry-sync.js'

/**
 * Qoder 凭据 → 账号池有效期所需的提取器（`refreshAll` 与按需续期共用一份）。
 *
 * `QoderAuth` 一个类服务两个产品（`qoder` / `qodercn`），故调用处的 tag 取
 * `this.product.id`，日志里能区分是哪个面板。
 */
const QODER_EXPIRY_ACCESSORS: ExpiryAccessors<QoderCredential> = {
  expiresAtOf: qoderCredentialExpiresAtMs,
  refreshableOf: isQoderRefreshable,
  identityOf: (credential) => credential.access_token ?? '',
}

/**
 * Qoder 的默认凭据 ref。
 *
 * 等价于 `QODER.defaultCredentialRef`，保留此导出仅为兼容既有导入方；
 * 新代码请用 `QODER.defaultCredentialRef`。
 */
export const QODER_CREDENTIAL_REF = 'QODER_ACCESS_TOKEN'

/**
 * 续期被后端判定为终态（refresh_token 失效）时抛出的错误。
 *
 * 与其它 provider 的同名类**刻意是各自独立的类**：
 * `src/refresh.ts:21-25` 的 `isRefreshTokenExpired` 用 `error.name` 而非
 * `instanceof` 作判据，正是因为这些类跨模块 identity 不同。
 * 故这里也必须保证 `name` 恰为 `RefreshTokenExpiredError`。
 */
export class RefreshTokenExpiredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RefreshTokenExpiredError'
  }
}

type QoderLoginTarget = { refName?: string; accountId?: string; pool?: AccountPool; expectedGeneration?: number }

// 同一账号的按需续期必须只有一份在飞；键含产品，避免国际版与中国版串票。
const refreshFlights = new Map<string, Promise<unknown>>()

/** 登录结果只能写给发起流程时的那一代占位账号。 */
function bindQoderLoginTarget(target: QoderLoginTarget, defaultRef: string): QoderLoginTarget {
  if (target.accountId === undefined && target.pool === undefined) return target
  const lease = target.accountId === undefined ? undefined
    : target.pool?.credentialLeaseForAccount(target.accountId, target.refName ?? defaultRef)
  if (lease === undefined || (target.expectedGeneration !== undefined && lease.generation !== target.expectedGeneration)) {
    throw new Error('登录占位账号已删除或凭据引用已变化，拒绝写回')
  }
  return { ...target, expectedGeneration: lease.generation }
}

/** 一次成功登录的结果。 */
export interface QoderLoginResult {
  /** 已存储的凭据 JSON 字符串。 */
  access: string
  /** 凭据过期的毫秒时间戳（无法解析时为 0）。 */
  expires: number
  /** 凭据值存储所用的凭据引用。 */
  ref: CredentialRef
  /** 打开的登录 URL。 */
  loginUrl: string
  /** 凭据是否携带 refresh_token。 */
  refreshable: boolean
}

/** 用于配置界面的只读登录状态。 */
export interface QoderLoginStatus {
  configured: boolean
  source?: string
  expiresAt?: number
  /** 存储的凭据是否可通过刷新令牌静默续期。 */
  refreshable: boolean
  /** 最近一次刷新失败的原因（如有）。 */
  refreshError?: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * Qoder 的认证服务实例。
     */
    qoderAuth: QoderAuth
    /**
     * Qoder **中国版**的认证服务实例。
     */
    qoderCnAuth: QoderAuth
  }
}

/** 从存储值解析凭据 JSON；解析失败返回 undefined。 */
function parseCredential(value: string): QoderCredential | undefined {
  try {
    const parsed = JSON.parse(value) as QoderCredential
    return typeof parsed === 'object' && parsed !== null && typeof parsed.access_token === 'string'
      ? parsed
      : undefined
  } catch {
    return undefined
  }
}

/** `QoderAuth` 的构造选项。 */
export interface QoderAuthOptions {
  /** 注入的 fetch（测试用）。 */
  fetcher?: typeof fetch
  /** 产品配置；默认 {@link QODER}。 */
  product?: QoderProduct
  /** 服务名覆盖（默认由产品 id 派生为 `qoderAuth`）。 */
  serviceName?: string
}

/**
 * Qoder 认证服务：PKCE 设备码登录 + refresh_token 静默续期。
 */
export class QoderAuth extends Service {
  /** 本实例所属的产品配置。 */
  readonly product: QoderProduct

  /** 本实例默认读写的凭据 ref 名称（`QODER_ACCESS_TOKEN`）。 */
  readonly credentialRefName: string

  private readonly scheduler = new RefreshScheduler(
    () => this.refresh(),
    (error) => {
      if (error instanceof RefreshTokenExpiredError) {
        // 失效：停止重试，并向 status() 暴露 refreshable: false 与重新登录提示。
        this.markRefreshTokenInvalid()
        return
      }
      this.lastRefreshError = '续期未完成，请稍后重试'
    },
  )
  /** refresh_token 已被后端判定失效；登录/刷新成功时重置。 */
  private refreshTokenInvalid = false
  private lastRefreshError: string | undefined
  /** 登录会话是否仍处于活跃状态；logout()/stop() 置 false，防止在途刷新回写已登出凭据。 */
  private active = true

  constructor(ctx: Context, private readonly options: QoderAuthOptions = {}) {
    const product = options.product ?? QODER
    super(ctx, options.serviceName ?? `${product.id}Auth`)
    this.product = product
    this.credentialRefName = this.product.defaultCredentialRef
  }

  /** 注入的 fetch（测试用）；默认为全局 fetch。 */
  private get fetchImpl(): typeof fetch {
    return this.options.fetcher ?? fetch
  }

  /** 标记 refresh_token 已失效：停止重试，并向 status() 暴露 refreshable: false。 */
  private markRefreshTokenInvalid(): void {
    this.refreshTokenInvalid = true
    this.lastRefreshError = 'refresh_token 已失效，请重新登录'
  }

  /**
   * 运行完整登录流程并持久化凭据。
   *
   * `accountId` + `pool` 同时提供时，登录成功后自动把账号登记进账号池
   * （Channel Pack 的「+ 新建账号」路径）。
   */
  async login(
    flowOptions: QoderLoginTarget & Partial<QoderLoginFlowOptions> = {},
  ): Promise<QoderLoginResult> {
    const target = bindQoderLoginTarget(flowOptions, this.credentialRefName)
    this.active = true
    const flow = await runQoderLoginFlow({
      product: this.product,
      ...this.options.fetcher === undefined ? {} : { fetcher: this.options.fetcher },
      ...flowOptions,
    })
    return this.persistLogin(flow, target)
  }

  /**
   * **两步式登录**：立即返回登录 URL，由调用方先打开窗口。
   *
   * 调用方拿到 `loginUrl` 后应当**立即** `window.open`，再 await `result`。
   */
  async startLogin(
    flowOptions: QoderLoginTarget & Partial<QoderLoginFlowOptions> = {},
  ): Promise<{ loginUrl: string; result: Promise<QoderLoginResult>; close: () => Promise<void> }> {
    const target = bindQoderLoginTarget(flowOptions, this.credentialRefName)
    this.active = true
    const started = await startQoderLoginFlow({
      product: this.product,
      ...this.options.fetcher === undefined ? {} : { fetcher: this.options.fetcher },
      ...flowOptions,
    })
    const result = started.result.then((flow) => this.persistLogin(flow, target))
    // 与 startQoderLoginFlow 同理：结果可能早于调用方 await 而落定，
    // 先挂空处理器避免「未处理的拒绝」告警（错误仍会传给真正的消费者）。
    result.catch(() => {})
    return { loginUrl: started.loginUrl, result, close: started.close }
  }

  /**
   * 持久化一次登录结果：写凭据、重置失效状态、武装续期、按需登记账号池。
   *
   * 抽成独立方法供 {@link login} 与 {@link startLogin} 共用 ——
   * 两条路径的差别只在「何时返回 loginUrl」，落库逻辑必须完全一致。
   */
  private async persistLogin(
    flow: QoderLoginFlowResult,
    flowOptions: QoderLoginTarget = {},
  ): Promise<QoderLoginResult> {
    const refName = flowOptions.refName ?? this.credentialRefName
    const ref = credentialRef(refName)
    const credential = parseCredential(flow.access)
    if (flowOptions.accountId !== undefined && flowOptions.pool !== undefined) {
      const lease = flowOptions.pool.credentialLeaseForAccount(flowOptions.accountId, refName)
      if (lease === undefined || (flowOptions.expectedGeneration !== undefined && lease.generation !== flowOptions.expectedGeneration)) {
        throw new Error('登录占位账号已删除或凭据引用已变化，拒绝写回')
      }
      const written = await flowOptions.pool.writeAccountCredential(lease, flow.access)
      if (!written) throw new Error('登录占位账号已删除或凭据引用已变化，拒绝写回')
      const updated = await flowOptions.pool.updateAccountCredentialMetadata(lease, {
        nickname: credential?.nickname !== undefined && credential.nickname.length > 0
          ? credential.nickname
          : flowOptions.accountId,
        expiresAt: credential ? qoderCredentialExpiresAtMs(credential) : undefined,
        refreshable: credential !== undefined && isQoderRefreshable(credential),
      }, flow.access)
      if (!updated) throw new Error('登录占位账号已删除或凭据引用已变化，拒绝回填')
    } else {
      await this.ctx.credentials.set(ref, flow.access)
    }
    this.refreshTokenInvalid = false
    this.lastRefreshError = undefined
    if (flowOptions.accountId === undefined || flowOptions.pool === undefined) this.scheduleRefresh()
    return {
      access: flow.access,
      expires: flow.expires,
      ref,
      loginUrl: flow.loginUrl,
      refreshable: flow.refreshable,
    }
  }

  /** 报告凭据是否已配置、过期时间、是否可刷新以及最近刷新错误。 */
  async status(): Promise<QoderLoginStatus> {
    const ref = credentialRef(this.credentialRefName)
    const info = await this.ctx.credentials.describe(ref)
    if (!info.configured) return { configured: false, refreshable: false }
    let expiresAt: number | undefined
    let refreshable = false
    const resolved = await this.ctx.credentials.resolve(ref)
    if (resolved) {
      const credential = parseCredential(resolved.value)
      if (credential) {
        expiresAt = qoderCredentialExpiresAtMs(credential)
        refreshable = isQoderRefreshable(credential) && !this.refreshTokenInvalid
      }
    }
    return {
      configured: true,
      source: info.source,
      expiresAt,
      refreshable,
      ...this.lastRefreshError === undefined ? {} : { refreshError: this.lastRefreshError },
    }
  }

  /**
   * 静默续期：`refresh_token` + `machine_id` 换取新令牌。
   *
   * 终态判定：
   * - HTTP 401/403、或响应缺 token → 抛 {@link RefreshTokenExpiredError}，
   *   让调度器停止续期；
   * - 其余错误（网络抖动、5xx、429）→ 抛普通 Error，走调度器的可重试路径。
   */
  async refresh(): Promise<void> {
    return this.singleFlight(this.credentialRefName, undefined, () => this.refreshLocked())
  }

  private async singleFlight<T>(refName: string, accountId: string | undefined, work: () => Promise<T>): Promise<T> {
    const key = `${this.product.id}:${accountId ?? ''}:${refName}`
    const pending = refreshFlights.get(key)
    if (pending !== undefined) return pending as Promise<T>
    const request = work().finally(() => { if (refreshFlights.get(key) === request) refreshFlights.delete(key) })
    refreshFlights.set(key, request)
    return request
  }

  private async refreshLocked(): Promise<void> {
    const ref = credentialRef(this.credentialRefName)
    const resolved = await this.ctx.credentials.resolve(ref)
    if (!resolved) throw new Error('未配置凭据，请先登录')
    const credential = parseCredential(resolved.value)
    if (!credential) throw new Error('凭据解析失败')
    if (!isQoderRefreshable(credential)) {
      throw new RefreshTokenExpiredError('无 refresh_token，请重新登录')
    }
    try {
      const refreshed = await this.refreshCredential(credential)
      // 登出竞态保护：在途刷新期间已 logout()/stop() 时，跳过凭据回写与调度武装，
      // 避免已登出的凭据被在途刷新复活。
      if (!this.active) return
      await this.ctx.credentials.set(ref, JSON.stringify(refreshed))
      this.refreshTokenInvalid = false
      this.lastRefreshError = undefined
      this.scheduleRefresh()
    } catch (error) {
      if (error instanceof RefreshTokenExpiredError) this.markRefreshTokenInvalid()
      throw error
    }
  }

  /**
   * 按凭据 ref 续期**指定账号**的凭据。
   *
   * 同样**不触碰** `refreshTokenInvalid` / `lastRefreshError` / 调度器：
   * 那些状态属于单凭据路径，被多账号操作污染会让 UI 显示错误的失效提示。
   *
   * ⚠️ **必须回写账号池的 `expiresAt`**（issue !IKIRTT 的真实缺陷）：
   * UI 账号卡片的「有效期」读的正是池里的值，而不是凭据里 access_token 的真实
   * 过期时间。早期这里只 `credentials.set`，于是调用 `account.refresh` 后凭据确实续好了、
   * 界面却**一直显示「已过期」**，且没有任何自救手段（「重测」按钮的 refresh
   * 是刻意的 no-op）。
   *
   * @param pool 账号池；提供时会把新 `expiresAt` / `refreshable` 写回。
   * @param accountId 账号 id。**调用方已知时请显式传入** ——
   *   否则只能按凭据内容反查（代价高，且反查会跳过已停用账号）。
   */
  async refreshAccountCredential(
    refName: string,
    pool?: AccountPool,
    accountId?: string,
    expectedGeneration?: number,
  ): Promise<QoderCredential> {
    return this.singleFlight(refName, accountId, () => this.refreshAccountCredentialLocked(refName, pool, accountId, expectedGeneration))
  }

  private async refreshAccountCredentialLocked(
    refName: string,
    pool?: AccountPool,
    accountId?: string,
    expectedGeneration?: number,
  ): Promise<QoderCredential> {
    const ref = credentialRef(refName)
    const canGuard = pool !== undefined && accountId !== undefined
      && typeof pool.credentialLeaseForAccount === 'function'
      && typeof pool.writeAccountCredential === 'function'
    const lease = canGuard ? pool!.credentialLeaseForAccount(accountId!, refName) : undefined
    if (canGuard && (lease === undefined
      || (expectedGeneration !== undefined && lease.generation !== expectedGeneration))) {
      throw new Error('账号已删除或凭据引用已变化，放弃续期写回')
    }
    const resolved = await this.ctx.credentials.resolve(ref)
    if (!resolved) throw new Error('凭据未配置')
    const credential = parseCredential(resolved.value)
    if (!credential) throw new Error('凭据解析失败')
    if (!isQoderRefreshable(credential)) {
      throw new RefreshTokenExpiredError('无 refresh_token，请重新登录')
    }
    let refreshed: QoderCredential
    try {
      refreshed = await this.refreshCredential(credential)
    } catch (error) {
      if (error instanceof RefreshTokenExpiredError) {
        // 另一个请求可能已用同一 refresh_token 换到新票并保存。锁内重读，
        // 采纳同账号更新后的有效票，而不是把整账号误标为需要重新授权。
        const latestResolved = await this.ctx.credentials.resolve(ref)
        const latest = latestResolved ? parseCredential(latestResolved.value) : undefined
        if (latest !== undefined && !isQoderExpired(latest)
          && (latest.refresh_token !== credential.refresh_token || latest.access_token !== credential.access_token)) {
          this.ctx.logger?.warn?.(`[${this.product.id}] 账号 ${accountId ?? refName} 的旧凭据续期被拒绝，已采纳其他请求保存的新票`)
          await syncAccountExpiry({ pool, provider: this.product.id, credential: latest,
            accessors: QODER_EXPIRY_ACCESSORS, accountId, tag: `[${this.product.id}]`,
            warn: message => this.ctx.logger?.warn?.(message) })
          return latest
        }
      }
      throw error
    }
    if (lease !== undefined && pool !== undefined) {
      const written = await pool.writeAccountCredential(lease, JSON.stringify(refreshed), resolved.value)
      if (!written) throw new Error('账号已删除或凭据引用已变化，放弃续期写回')
    } else {
      await this.ctx.credentials.set(ref, JSON.stringify(refreshed))
    }
    if (lease !== undefined && pool !== undefined) {
      const expiresAt = QODER_EXPIRY_ACCESSORS.expiresAtOf(refreshed)
      const refreshable = QODER_EXPIRY_ACCESSORS.refreshableOf?.(refreshed)
      if (expiresAt !== undefined || refreshable !== undefined) {
        await pool.updateAccountCredentialMetadata(lease, {
          ...(expiresAt === undefined ? {} : { expiresAt }),
          ...(refreshable === undefined ? {} : { refreshable }),
        }, JSON.stringify(refreshed))
      }
    } else {
      await syncAccountExpiry({
        pool,
        provider: this.product.id,
        credential: refreshed,
        accessors: QODER_EXPIRY_ACCESSORS,
        accountId,
        tag: `[${this.product.id}]`,
        warn: (message) => this.ctx.logger?.warn?.(message),
      })
    }
    return refreshed
  }

  /**
   * 对一份凭据执行一次续期并返回新凭据（不触碰存储）。
   *
   * 抽出来供 `refresh()` 与 `refreshAll()` 共用，避免两处各写一遍
   * 「发请求 → 判终态 → 合并字段」的逻辑而逐渐分叉。
   */
  private async refreshCredential(credential: QoderCredential): Promise<QoderCredential> {
    let response: Response
    try {
      response = await this.fetchImpl(`${this.product.openApiBase}${QODER_REFRESH_PATH}`, {
        method: 'POST', redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': `${this.product.userAgentPrefix}/1.0.0`,
        },
        body: JSON.stringify(qoderRefreshBody(credential)),
        signal: AbortSignal.timeout(QODER_REQUEST_TIMEOUT_MS),
      })
    } catch {
      throw new Error('Qoder 续期未收到有效应答')
    }

    if (response.status === 401 || response.status === 403) {
      throw new RefreshTokenExpiredError(`Qoder 续期被拒绝（HTTP ${response.status}），请重新登录`)
    }

    let parsed: unknown
    try {
      parsed = await response.json()
    } catch {
      throw new Error(`Qoder 续期响应不是 JSON（HTTP ${response.status}）`)
    }

    if (!response.ok) {
      // 非 401/403 的失败（5xx、429…）属可重试，交给调度器。
      throw new Error(`Qoder 续期未完成（HTTP ${response.status}）`)
    }

    const payload = parseQoderTokenPayload(parsed)
    if (payload.accessToken.length === 0) {
      // 无有效票据不是认证失效证据；保留当前凭据和可刷新状态。
      throw new Error('Qoder 续期结果未确认')
    }
    return applyQoderRefresh(credential, payload)
  }

  /**
   * 批量续期本产品的所有账号。
   *
   * ⚠️ **lead-time 过滤**（issue !IKIRTT）：早先这里是**无条件全量续期** ——
   * 定时器每 30 分钟就把每个账号的 refresh_token 轮换一次，与「凭据还剩多久」
   * 无关。现复用单凭据时代 `REFRESH_LEAD_MS` 的语义：**距过期不足 1 小时才刷**。
   * 跳过的账号仍会做一次**有效期对账**（见 `refreshAccountWithReconcile`），
   * 因为「不刷」与「不回写池值」正是 UI 假过期的两个来源，必须分开处理。
   */
  async refreshAll(pool: AccountPool): Promise<void> {
    const accounts = await pool.listAccounts(this.product.id)
    for (const entry of accounts) {
      if (!entry.refreshable) continue
      let lease: AccountCredentialLease | undefined
      let observed: string | undefined
      try {
        lease = pool.credentialLeaseForAccount(entry.id, entry.credentialRef)
        if (lease === undefined) continue
        const ref = credentialRef(entry.credentialRef)
        const resolved = await this.ctx.credentials.resolve(ref)
        observed = resolved?.value
        if (!resolved) {
          await pool.updateAccountCredentialMetadata(lease, { refreshable: false }, null)
          continue
        }
        const credential = parseCredential(resolved.value)
        if (!credential || !isQoderRefreshable(credential)) {
          await pool.updateAccountCredentialMetadata(lease, { refreshable: false }, resolved.value)
          continue
        }
        const expiresAt = qoderCredentialExpiresAtMs(credential)
        if (!shouldRefreshNow(expiresAt)) {
          await pool.updateAccountCredentialMetadata(lease, {
            ...(expiresAt === undefined ? {} : { expiresAt }),
            refreshable: true,
          }, resolved.value)
          continue
        }
        await this.refreshAccountCredential(entry.credentialRef, pool, entry.id, lease.generation)
      } catch (error) {
        if (error instanceof RefreshTokenExpiredError) {
          if (lease !== undefined && observed !== undefined) {
            try { await pool.updateAccountCredentialMetadata(lease, { refreshable: false }, observed) } catch { /* 静默 */ }
          }
          this.ctx.logger?.warn?.(
            `[${this.product.id}] 账号 ${entry.id} 的旧凭据续期被拒绝`,
          )
        } else {
          this.ctx.logger?.warn?.(
            `[${this.product.id}] 账号 ${entry.id} 续期失败（将按调度器策略重试）`,
          )
        }
      }
    }
  }

  /** 移除已存储的凭据并停止任何待处理的刷新。 */
  async logout(): Promise<void> {
    // 先置 inactive，再清凭据：在途刷新完成后不得回写/重新武装调度。
    this.active = false
    this.scheduler.stop()
    await this.ctx.credentials.unset(credentialRef(this.credentialRefName))
  }

  /** 停止刷新调度（不清理凭据）。 */
  stop(): void {
    this.active = false
    this.scheduler.stop()
  }

  /** 启动时若已有可刷新凭据则安排续期（由 apply 调用）。 */
  scheduleRefresh(): void {
    void this.ctx.credentials.resolve(credentialRef(this.credentialRefName)).then((resolved) => {
      if (!resolved) return
      const credential = parseCredential(resolved.value)
      if (!credential || !isQoderRefreshable(credential)) return
      const expiresAt = qoderCredentialExpiresAtMs(credential)
      if (expiresAt !== undefined) this.scheduler.arm(expiresAt)
    })
  }

  /** 从存储重载凭据，返回是否已过期（供 UI 判断是否需要提示重新登录）。 */
  async checkExpired(): Promise<boolean> {
    const resolved = await this.ctx.credentials.resolve(credentialRef(this.credentialRefName))
    if (!resolved) return true
    const credential = parseCredential(resolved.value)
    return credential === undefined ? true : isQoderExpired(credential)
  }

  /**
   * 解析本实例默认凭据 ref 下的凭据；不可用时返回 undefined。
   *
   * 供 e2e 探针与 `account-probe` 使用。
   */
  async resolveStoredCredential(): Promise<QoderCredential | undefined> {
    const resolved = await this.ctx.credentials.resolve(credentialRef(this.credentialRefName))
    if (!resolved) return undefined
    return parseCredential(resolved.value)
  }
}
