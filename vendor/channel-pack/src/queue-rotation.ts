import { AsyncLocalStorage } from 'node:async_hooks'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { AccountPool } from './account-pool.js'
import { ModelQueuedError, QUEUE_MAX_ATTEMPTS, QUEUE_MAX_DELAY_MS } from './model-queue.js'
import { reportLedgerAccount } from './token-ledger.js'
import { accountCredentialContextOf, isDefaultCredentialContext, withAccountCredentialContext, FALLBACK_EXCLUDED_CODES, FALLBACK_COOLDOWN_MS } from './account-pool.js'

interface QueueOptions {
  accountPool?: AccountPool
  /** false: 排队只允许持原租约等待，不能借其他账号的配额重发。 */
  rotateQueuedAccounts?: boolean
  /**
   * 低余额换号判据（宿主注入，只读已采集快照）：出错时该账号已知余额 < 50
   * 即立即冷却换号，不等「连续 5 次未识别失败」的兜底阈值。
   */
  lowBalanceAccount?: (provider: string, accountId: string) => boolean
  /** 共享模型面可将会话型号翻译为账号实际出站型号；冷却和连续失败按后者记。 */
  outboundModelId?: (model: string, accountId: string | undefined) => string
  resolveCredential?: (model?: string) => Promise<unknown>
  refresh?: (accountId?: string, reason?: 'auth', expectedGeneration?: number) => Promise<unknown>
  refreshAccount?: (
    accountId: string,
    credentialRef: string,
    expectedGeneration?: number,
    reason?: 'auth',
  ) => Promise<unknown>
  currentAccountId?: () => string | undefined
  /** 提供后，排队、低余额与连续失败都只能走该策略；返回空不再回退到真池。 */
  nextAccount?: (model: string, tried: ReadonlySet<string>) => Promise<{ accountId: string; credential: unknown } | undefined>
}

type Account = NonNullable<Awaited<ReturnType<AccountPool['getAvailableAccount']>>>
interface QueueRequest {
  owner: QueueOptions
  provider: string
  model: string
  tried: Set<string>
  credentialRefreshes: Set<string | undefined>
  authRefreshes: Set<string | undefined>
  outputPossible?: boolean
  account?: Account & { wireModel: string }
}

const requests = new AsyncLocalStorage<QueueRequest>()

/** 适配器在首块交付前已发现生成证据（如 usage 或缓冲分片），外层也必须禁止重放。 */
export function notePossibleInferenceOutput(): void {
  const request = requests.getStore()
  if (request) request.outputPossible = true
}

/** 单请求内兜底强制换号的上限，防止在所有坏号之间无限循环。 */
const FALLBACK_MAX_ROTATIONS = 3
/** 瞬时失败（5xx / 网络 / 超时）冷却当前账号的短窗口。 */
const TRANSIENT_COOLDOWN_MS = 60_000
const TRANSIENT_CODES = new Set(['SERVER', 'TRANSPORT', 'TIMEOUT'])

/** 已有重放决策的错误只由适配器处理；余额与累计次数均不能推翻决定或续加预算。 */
export function allowsInferenceFallback(error: unknown): boolean {
  return error instanceof LlmError && !('replayAllowed' in error) && !FALLBACK_EXCLUDED_CODES.has(error.code)
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const finish = () => { signal?.removeEventListener('abort', abort); resolve() }
    const timer = setTimeout(finish, ms)
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(signal?.reason) }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/** 凭据覆盖只活在本次迭代的异步上下文，绝不改适配器的共享默认账号。 */
export function withQueueAccountRotation<O extends QueueOptions, A extends object>(
  provider: string,
  options: O,
  create: (options: O) => A,
  timing: { now?: () => number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> } = {},
): A {
  const now = timing.now ?? Date.now
  const sleep = timing.sleep ?? wait
  const pool = options.accountPool
  const active = () => {
    const request = requests.getStore()
    return request?.owner === options ? request : undefined
  }
  const remember = (request: QueueRequest, account: Account) => {
    const lease = accountCredentialContextOf(account.credential)
    if (lease === undefined || lease.accountId !== account.entry.id || pool === undefined || !pool.isAccountCredentialLeaseCurrent(lease)) {
      throw new LlmError(`${provider}: 选中账号缺少有效租约或已删除`, 'MISSING_CREDENTIAL')
    }
    withAccountCredentialContext(account.credential as object, lease)
    request.account = { ...account, wireModel: request.model }
    request.tried.add(account.entry.id)
    reportLedgerAccount(provider, account.entry.id)
  }
  const scoped: QueueOptions = { ...options }
  if (pool !== undefined) {
    if (options.outboundModelId !== undefined) {
      scoped.outboundModelId = (model, accountId) => {
        const wireModel = options.outboundModelId!(model, accountId)
        const request = active()
        // 记录适配器构造请求时实际用的 ID，不在回执到达时用可能已切换的目录重新推断。
        if (request?.account && request.model === model && request.account.entry.id === accountId) {
          request.account.wireModel = wireModel
        }
        return wireModel
      }
    }
    scoped.accountPool = new Proxy(pool, {
      get(target, prop) {
        if (prop === 'getAvailableAccount') {
          return async (id: string, model: string, excluded?: ReadonlySet<string>) => {
            const request = active()
            const relevant = request !== undefined && id === provider && model === request.model
            const skipped = relevant ? new Set([...request.tried, ...excluded ?? []]) : excluded
            const account = await target.getAvailableAccount(id, model, skipped)
            if (account !== null && relevant) remember(request, account)
            return account
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    if (options.nextAccount !== undefined) {
      scoped.nextAccount = async (model, tried) => {
        const request = active()
        const relevant = request !== undefined && model === request.model
        const next = await options.nextAccount!(model, relevant ? new Set([...tried, ...request.tried]) : tried)
        if (next !== undefined && relevant) {
          if (request.tried.has(next.accountId) || tried.has(next.accountId)) return undefined
          const entry = pool.listAccountsByProvider(provider).find(account => account.id === next.accountId && account.enabled)
          if (!entry) return undefined
          remember(request, { entry, credential: next.credential as Account['credential'] })
        }
        return next
      }
    }
    if (options.resolveCredential !== undefined) {
      scoped.resolveCredential = async model => {
        const request = active()
        if (request?.account !== undefined) {
          const pinned = options.rotateQueuedAccounts === false ? accountCredentialContextOf(request.account.credential) : undefined
          const assertPinned = (credential: unknown) => {
            if (options.rotateQueuedAccounts !== false) return
            const next = accountCredentialContextOf(credential)
            if (!pinned || !next || next.accountId !== pinned.accountId || next.credentialRef !== pinned.credentialRef || next.generation !== pinned.generation) {
              throw new LlmError(`${provider}: 排队账号已移除或重新建立，停止重试`, 'QUEUE')
            }
          }
          const others = new Set(pool.listAccountsByProvider(provider).filter(account => account.id !== request.account!.entry.id).map(account => account.id))
          if (options.nextAccount !== undefined) {
            // 复用原选号策略验证当前账号；不能用 scoped.nextAccount，它会排除当前已试账号。
            const next = await options.nextAccount(request.model, others)
              ?? (options.rotateQueuedAccounts === false ? undefined : await options.nextAccount(request.model, request.tried))
            if (next === undefined) {
              throw new LlmError(`${provider}: 当前账号不可用或无法确认余额，且没有符合渠道策略的备用账号`, 'QUEUE')
            }
            const wireModel = options.outboundModelId?.(request.model, next.accountId) ?? request.model
            const entry = pool.listAccountsByProvider(provider).find(account => account.id === next.accountId && account.enabled
              && !((account.modelRateLimits?.[wireModel] ?? 0) > Date.now()))
            if (entry === undefined) throw new LlmError(`${provider}: 当前请求的账号已移除、停用或受限`, 'QUEUE')
            assertPinned(next.credential)
            remember(request, { entry, credential: next.credential as Account['credential'] })
            return next.credential
          }
          const next = await pool.getAvailableAccount(provider, request.model, others)
            ?? (options.rotateQueuedAccounts === false ? null : await pool.getAvailableAccount(provider, request.model, request.tried))
          if (next === null) throw new LlmError(`${provider}: 当前账号不可用，无法继续排队`, 'QUEUE')
          assertPinned(next.credential)
          remember(request, next)
          return next.credential
        }
        const credential = await options.resolveCredential!(model)
        if (request !== undefined && credential !== null && typeof credential === 'object') {
          const lease = accountCredentialContextOf(credential)
          if (lease === undefined) {
            // 真正的默认单凭据 ref 没有账号池租约，按既有兼容路径放行；
            // 池号路径若失去租约则必须失败，不能静默退回默认账号。
            if (isDefaultCredentialContext(credential)) return credential
            throw new LlmError(`${provider}: 凭据缺少有效账号租约或账号已停用`, 'MISSING_CREDENTIAL')
          }
          const entry = pool.listAccountsByProvider(provider).find(account => account.id === lease.accountId && account.enabled)
          if (entry === undefined || !pool.isAccountCredentialLeaseCurrent(lease)) {
            throw new LlmError(`${provider}: 凭据缺少有效账号租约或账号已停用`, 'MISSING_CREDENTIAL')
          }
          remember(request, { entry, credential: credential as Account['credential'] })
        }
        return credential
      }
    }
    if (options.currentAccountId !== undefined) {
      scoped.currentAccountId = () => active()?.account?.entry.id ?? options.currentAccountId!()
    }
  }
  const runRefresh = <T>(
    accountId: string | undefined,
    reason: 'auth' | undefined,
    expectedGeneration: number | undefined,
    invoke: (id: string | undefined, generation: number | undefined) => Promise<T>,
  ): Promise<T> => {
    const request = active()
    const id = accountId ?? request?.account?.entry.id
    if (request !== undefined) {
      // 初始凭据刷新和服务端认证续期各保留一次，预算跨排队重启并按账号隔离。
      // refresh 与 refreshAccount 必须共用预算，否则显式租约入口会绕过限制。
      const budget = reason === 'auth' ? request.authRefreshes : request.credentialRefreshes
      if (budget.has(id)) throw new LlmError(`${provider}: 当前账号已尝试${reason === 'auth' ? '认证续期' : '凭据刷新'}，停止重复刷新`, 'AUTH')
      budget.add(id)
    }
    return invoke(id, expectedGeneration)
  }
  if (options.refresh !== undefined) {
    scoped.refresh = (accountId, reason, expectedGeneration) =>
      runRefresh(accountId, reason, expectedGeneration, (id, generation) => options.refresh!(id, reason, generation))
  }
  if (options.refreshAccount !== undefined) {
    scoped.refreshAccount = (accountId, credentialRef, expectedGeneration, reason) =>
      runRefresh(accountId, reason, expectedGeneration, () => options.refreshAccount!(accountId, credentialRef, expectedGeneration, reason))
  }
  const adapter = create(scoped as O)

  const rotate = async (request: QueueRequest): Promise<boolean> => {
    if (scoped.nextAccount) {
      const next = await requests.run(request, () => scoped.nextAccount!(request.model, request.tried))
      return next !== undefined
    }
    if (!pool) return false
    const next = await pool.getAvailableAccount(provider, request.model, request.tried)
    if (!next) return false
    remember(request, next)
    return true
  }

  const fallback = async (request: QueueRequest, error: unknown, signal?: AbortSignal): Promise<boolean> => {
    const account = request.account
    if (!pool || !account || !allowsInferenceFallback(error)) return false
    const { entry, wireModel } = account
    const expectedGeneration = accountCredentialContextOf(account.credential)?.generation
    const acquireAlternative = async () => {
      const selected = await rotate(request)
      signal?.throwIfAborted()
      return selected
    }
    if (!pool.isFreeInference?.(provider, request.model) && options.lowBalanceAccount?.(provider, entry.id) === true) {
      if (!await acquireAlternative()) return false
      // 全低时仍可以在请求内尝试下一个号，但不要依次锁死整个池。
      if (!options.lowBalanceAccount(provider, request.account!.entry.id)) {
        await pool.updateModelRateLimit(entry.id, wireModel, Date.now() + FALLBACK_COOLDOWN_MS, expectedGeneration)
      }
      return true
    }
    // 5xx / 网络 / 超时：尚未产出且有备号时立即冷却当前账号并换号，不等连续 5 次。
    if (error instanceof LlmError && TRANSIENT_CODES.has(error.code) && !pool.isFreeInference?.(provider, request.model)) {
      if (!await acquireAlternative()) return false
      const low = !pool.isFreeInference?.(provider, request.model) && options.lowBalanceAccount?.(provider, entry.id) === true
      if (!low) {
        await pool.updateModelRateLimit(entry.id, wireModel, Date.now() + TRANSIENT_COOLDOWN_MS, expectedGeneration)
      }
      return true
    }
    if (typeof pool.noteInferenceFailure !== 'function') return false
    // 账号所属池、会话提供方和余额快照的归属可以不同。达到阈值时才按策略选备号；
    // 成功后 request 已经指向备号，冷却仍写入上面捕获的旧账号与真实出站型号。
    const cooled = await pool.noteInferenceFailure(entry.provider ?? provider, entry.id, wireModel, {
      acquireAlternative, expectedGeneration,
    })
    // 只支持旧签名的外部池只负责冷却，仍需在此执行选号。
    return cooled && (request.account !== account || acquireAlternative())
  }

  const stream = async function* (input: unknown, open: () => AsyncIterable<unknown>): AsyncIterable<unknown> {
    const { model, signal } = input as { model: string; signal?: AbortSignal }
    const request: QueueRequest = { owner: options, provider, model, tried: new Set(), credentialRefreshes: new Set(), authRefreshes: new Set() }
    const deadline = now() + 30 * 60_000
    let attempts = 0, queued = 0, fallbackRotations = 0, since: number | undefined
    for (;;) {
      signal?.throwIfAborted()
      if (now() >= deadline) throw new LlmError(`${provider}: 排队等待超时`, 'QUEUE')
      const iterator = open()[Symbol.asyncIterator]()
      try {
        for (;;) {
          const step = await requests.run(request, () => iterator.next())
          if (step.done) {
            // 成功送达即清零该账号的兜底失败计数（未识别失败是「连续」的）。
            // 能力检测：测试替身与共用模式的外部池可能没有该方法。
            if (pool !== undefined && request.account !== undefined && typeof pool.noteInferenceSuccess === 'function') {
              pool.noteInferenceSuccess(request.account.entry.id, request.account.wireModel)
            }
            return
          }
          request.outputPossible = true
          yield step.value
        }
      } catch (error) {
        if (request.outputPossible) throw error
        if (!(error instanceof ModelQueuedError)) {
          if (!signal?.aborted && fallbackRotations < FALLBACK_MAX_ROTATIONS && await fallback(request, error, signal)) {
            fallbackRotations += 1
            continue
          }
          throw error
        }
        // 绑定策略下必须知道原账号，不能因等待期间出现新的池号而悄悄更换身份。
        if (options.rotateQueuedAccounts === false && !request.account) throw error
        signal?.throwIfAborted()
        if (++attempts > QUEUE_MAX_ATTEMPTS || now() >= deadline) {
          throw new LlmError(`${provider}: 排队重试次数或等待时间已用尽`, 'QUEUE')
        }
        queued += 1
        since ??= now()
        if (options.rotateQueuedAccounts !== false && (queued >= 3 || now() - since >= 20_000)) {
          queued = 0
          since = now()
          if (await rotate(request)) continue
        }
        await sleep(Math.min(Math.max(100, error.retryAfterMs ?? 1_000), QUEUE_MAX_DELAY_MS, deadline - now()), signal)
      } finally {
        await requests.run(request, () => iterator.return?.())
      }
    }
  }

  return new Proxy(adapter, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (prop === 'stream' && typeof value === 'function') {
        return (input: unknown) => stream(input, () => value.call(target, input))
      }
      if (prop === 'prepareCall' && typeof value === 'function') {
        return async (...args: unknown[]) => {
          const call = await value.apply(target, args)
          return { ...call, stream: (input: unknown) => stream(input, () => call.stream(input)) }
        }
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
