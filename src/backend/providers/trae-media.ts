// TRAE 媒体的**固定账号发送器**（P2-0 离线骨架；能力位保持关闭）。
//
// 为什么不直接用推理的发送路径（研究文档 §4.3 / 审查 P2-2）：推理适配器遇到 401 会在续期后
// **重发**，遇到限流会**换号**。对按张扣费的图片创建请求，这两件事都等于「再买一张」。所以媒体
// 请求单独走这条路径，它保证三件事：
//   1. **固定账号**：一次媒体操作从绑定到结束只用同一个账号、凭据引用与代次租约；
//   2. **出站前续期**：只在请求发出之前、凭据确已过期时，按绑定的账号 / 引用 / 代次静默续期
//      （`pooledCredentials.refreshAccount`），续期之后也不重新选号；
//   3. **出站后不重放**：每个请求最多发送一次，任何状态码（包括 401）都原样交回调用方。
//
// 这里只有 `post`：带鉴权的 GET 在结构上发不出来。对创建路径发 GET 不是取图，而是又一次生成。
//
// 未决项：现有请求头（`traeSOLOHeaders`）能否用于图片端点还没有经过真实探针，探针前能力位保持
// 关闭；在此之前不添加任何现有推理请求之外的头部。
import type { AccountCredentialLease, AccountPool } from '../../../vendor/channel-pack/src/account-pool.js'
import { accountCredentialContextOf, withAccountCredentialContext } from '../../../vendor/channel-pack/src/account-pool.js'
import { TRAE } from '../../../vendor/channel-pack/src/trae-product.js'
import { isTraeExpired, isTraeRefreshable, traeNeedsRelogin, traeSOLOHeaders, type TraeCredential } from '../../../vendor/channel-pack/src/trae.js'
import type { ProviderAccountEntry } from '../../../vendor/channel-pack/src/types.js'
import type { ProviderContext } from './context.js'
import { pooledCredentials } from './pool-credentials.js'

/** 单次应答正文上限：创建与地址解析都只回一小段 JSON。 */
const MAX_RESPONSE_BYTES = 1024 * 1024

export interface TraeMediaReply {
  /** 上游是否以 2xx 应答。 */
  ok: boolean
  status: number
  /** 应答正文（有界读取，超过上限时抛错）。 */
  body: string
}

export interface TraeMediaBinding {
  /** 固定账号的稳定身份（账号池条目 id）。 */
  accountId: string
  /** 发送一次带鉴权的 JSON POST；出站前续期，出站后绝不重发。 */
  post(path: string, body: unknown, signal?: AbortSignal): Promise<TraeMediaReply>
}

export interface TraeMediaSender {
  /**
   * 固定一个可用于图片生成的账号，没有可用账号时返回 null。
   * 指定 `accountId` 时只认这个账号，不换成别的计费身份。
   */
  bind(accountId?: string): Promise<TraeMediaBinding | null>
  /** 关闭后不再接受新的绑定，已绑定的账号也不能再出站。 */
  close(): void
}

type CodedError = Error & { code: string }

function failure(code: string, message: string): CodedError {
  const error = new Error(message) as CodedError
  error.code = code
  return error
}

async function readBody(response: Response, signal?: AbortSignal): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (!(value instanceof Uint8Array)) throw new Error('应答数据流形状异常')
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) throw new Error('应答超过大小上限')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    try { reader.releaseLock() } catch { /* 已释放 */ }
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

/** 该凭据能否用于图片生成：有访问令牌、身份材料不需要重新授权、过期时能静默续期。 */
function mediaUsable(credential: TraeCredential | undefined): credential is TraeCredential {
  if (typeof credential?.access_token !== 'string' || credential.access_token.length === 0) return false
  // 旧身份凭据需要重新授权：跳过它，而不是带着一份注定被拒的身份出站。
  if (traeNeedsRelogin(credential, TRAE.ideVersion)) return false
  return isTraeExpired(credential) ? isTraeRefreshable(credential) : true
}

/**
 * 构造 TRAE 媒体的固定账号发送器。
 *
 * @param context 账号池上下文（只用到池与续期所需的回调）。
 * @param auth 渠道的认证服务，用来按账号续期。
 * @param options.fetchImpl 媒体请求使用的 fetch（测试注入）；缺省为全局 fetch。
 */
export function createTraeMediaSender(
  context: Pick<ProviderContext, 'ctx' | 'pool' | 'accountForRefresh' | 'throwIfAllAccountsRateLimited'>,
  auth: { refreshAccountCredential(ref: string, pool: AccountPool, id: string, expectedGeneration?: number): Promise<unknown> },
  options: { fetchImpl?: typeof fetch } = {},
): TraeMediaSender {
  const { pool } = context
  const fetchImpl = options.fetchImpl ?? fetch
  const credentials = pooledCredentials<TraeCredential>(context, TRAE, auth)
  let closed = false

  /** 按账号条目取一份带租约的凭据；读取期间账号被删除、重建、停用或换引用都视为不可用。 */
  const capture = async (entry: ProviderAccountEntry) => {
    // 先取租约再异步读凭据：同一个 id / 引用的账号可能在读取期间被删除后重建。
    const lease = pool.credentialLeaseForAccount(entry.id, entry.credentialRef)
    if (lease === undefined) return undefined
    const resolved = await pool.resolveCredentialForAccount(entry.id) as TraeCredential | undefined
    const current = pool.findAccount(entry.id)
    if (!mediaUsable(resolved) || current === undefined || !current.enabled
      || current.provider !== TRAE.id || current.credentialRef !== lease.credentialRef
      || !pool.isAccountCredentialLeaseCurrent(lease)) return undefined
    return { lease, credential: withAccountCredentialContext({ ...resolved }, lease) }
  }

  const pin = (initial: { lease: AccountCredentialLease; credential: TraeCredential }): TraeMediaBinding => {
    const { lease } = initial
    let credential = initial.credential
    /** 每次出站前复核：发送器未关闭、账号仍在池里、引用与代次未变、未被停用。 */
    const assertActive = () => {
      if (closed || !pool.isAccountCredentialLeaseCurrent(lease)) {
        throw failure('ACCOUNT_CHANGED', 'TRAE 图片服务已停止或账号已被移除后重新添加，请求没有发送。')
      }
      const entry = pool.findAccount(lease.accountId)
      if (entry === undefined || entry.provider !== TRAE.id || entry.credentialRef !== lease.credentialRef) {
        throw failure('ACCOUNT_CHANGED', 'TRAE 账号已被移除或凭据引用已变化，请求没有发送。')
      }
      if (!entry.enabled) throw failure('ACCOUNT_CHANGED', 'TRAE 账号已停用，请求没有发送。')
    }
    return {
      accountId: lease.accountId,
      async post(path, body, signal) {
        signal?.throwIfAborted()
        assertActive()
        if (isTraeExpired(credential)) {
          let next: unknown
          try {
            next = await credentials.refreshAccount(lease.accountId, lease.credentialRef, lease.generation)
          } catch (error) {
            signal?.throwIfAborted()
            // 续期途中账号被删再重建时会拒绝旧代次写回，这属于账号变化，不是登录失效。
            assertActive()
            throw failure('AUTH', 'TRAE 登录已过期且续期失败，请求没有发送。请重新登录该账号后再试。')
          }
          // 只接受同一账号、同一引用、同一代次的续期结果；绝不借续期换成别的账号。
          const bound = accountCredentialContextOf(next)
          const fresh = next as TraeCredential | undefined
          if (!bound || bound.accountId !== lease.accountId || bound.credentialRef !== lease.credentialRef
            || bound.generation !== lease.generation || typeof fresh?.access_token !== 'string'
            || fresh.access_token.length === 0 || isTraeExpired(fresh)) {
            throw failure('AUTH', 'TRAE 未能确认同一账号的续期结果，请求没有发送。请重新登录该账号后再试。')
          }
          assertActive()
          credential = fresh
        }
        signal?.throwIfAborted()
        // 出站：只发送这一次。
        let response: Response
        try {
          response = await fetchImpl(`${TRAE.agentHost}${path}`, {
            method: 'POST',
            headers: new Headers(traeSOLOHeaders(credential, TRAE, false)),
            body: JSON.stringify(body),
            signal,
            // 跟随重定向等于把同一份请求再发一次；对按张计费的创建请求一律当作失败。
            redirect: 'error',
          })
        } catch (error) {
          signal?.throwIfAborted()
          throw failure('TRANSPORT', 'TRAE 请求没有收到应答，结果不明。')
        }
        let text: string
        try {
          text = await readBody(response, signal)
        } catch (error) {
          signal?.throwIfAborted()
          throw failure('RESPONSE', 'TRAE 应答读取失败，结果不明。')
        }
        return { ok: response.ok, status: response.status, body: text }
      },
    }
  }

  return {
    async bind(accountId) {
      if (closed) return null
      for (const entry of pool.listAccountsByProvider(TRAE.id)) {
        if (!entry.enabled) continue
        // 指定了账号就只认它：别的账号再可用，也不是同一个计费身份。
        if (accountId !== undefined && entry.id !== accountId) continue
        const bound = await capture(entry)
        if (bound !== undefined) return pin(bound)
        if (accountId !== undefined) return null
      }
      return null
    },
    close() { closed = true },
  }
}
