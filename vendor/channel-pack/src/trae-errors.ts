/** TRAE HTTP 与流内错误共用的拒单证据；自由文本绝不参与选号或向外透出。 */
export type TraeErrorKind = 'none' | 'hard-plan' | 'soft-rate' | 'session-dead' | 'quota-exceeded' | 'not-found' | 'server' | 'client' | 'restricted'
export interface TraeFailure {
  kind: TraeErrorKind
  status: number
  /** 仅保留下面可公开的已知业务码。 */
  code?: number
  accountScoped: boolean
  /**
   * 需要用户重新登录才能恢复。
   *
   * 判定依据是凭据/身份类业务码与 401：重新登录会重新签发凭据并生成新的
   * 15 位设备号，是这类失败的修复动作，换号或重发都没有意义。
   */
  reloginRequired: boolean
}
const RATES = new Set([3004, 4017, 429])
// 桌面扩展把 4011 命名为 ABNORMAL_ACCOUNT_LIMIT，与 4007 的请求频控分开。
const ACCOUNT_RESTRICTED = new Set([4011])
/**
 * 需要重新登录的码（命名取自桌面扩展枚举）：
 * 1001 INVALID_TOKEN / 1002 AUTH_FAIL / 1003 PASSWORD_CHANGED /
 * 4010 ABNORMAL_ACCOUNT_LOGOUT / 4011 ABNORMAL_ACCOUNT_LIMIT。
 */
const RELOGIN_CODES = new Set([1001, 1002, 1003, 4010, 4011])
const KNOWN = new Set([1005, 4001, 4008, ...RATES, ...ACCOUNT_RESTRICTED, ...RELOGIN_CODES])
function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function traeFailure(status: number, body: unknown): TraeFailure {
  let parsed = body
  if (typeof body === 'string') {
    try { parsed = JSON.parse(body) } catch { parsed = undefined }
  }
  const root = object(parsed)
  const error = object(root?.error)
  const raw = error?.code ?? root?.code
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{3,4}$/.test(raw) ? Number(raw) : undefined
  const code = n !== undefined && KNOWN.has(n) ? n : undefined
  const scopes = [root?.scope, root?.limit_scope, root?.rate_limit_scope, error?.scope, error?.limit_scope, error?.rate_limit_scope]
    .filter(value => value !== undefined)
  // 明确的跨账号/未知范围优先于额度；同一产品全局的模型限流也不是独立账号配额。
  const scoped = scopes.length > 0 && scopes.every(value => value === 'account' || value === 'user' || value === 'account_model')
  const restricted = [root?.type, error?.type, root?.reason, error?.reason].some(value =>
    value === 'risk_control' || value === 'account_restricted' || value === 'access_denied' || value === 'forbidden')
  const kind: TraeErrorKind = status === 401 ? 'session-dead'
    // 网关/服务端失败优先判定：5xx 响应体里可能带着上一次请求的业务码
    //（上游把 4011 透传进 502 错误体即属此类），不能因此改判成账号受限、
    // 更不能据此提示用户重新授权——那类失败重试就好。
    : status >= 500 ? 'server'
    : status === 403 || restricted || (code !== undefined && ACCOUNT_RESTRICTED.has(code)) ? 'restricted'
    : status === 404 ? 'not-found'
    : code === 1005 ? 'hard-plan'
    : code === 4008 ? 'quota-exceeded'
    : status === 429 || (code !== undefined && RATES.has(code)) ? 'soft-rate'
    : status >= 400 || raw !== undefined ? 'client' : 'none'
  // 5xx 即便夹带凭据类业务码也只算服务端失败，不进重新授权。
  const reloginRequired = kind === 'session-dead'
    || (status < 500 && code !== undefined && RELOGIN_CODES.has(code))
  return { status, kind, ...(code === undefined ? {} : { code }), reloginRequired,
    accountScoped: scoped || (!scopes.length && (kind === 'hard-plan' || kind === 'quota-exceeded')) }
}

/** 只认明示队列，不从 message、tool arguments 等自由文本重建排队状态。 */
export function traeQueueReceipt(value: unknown): Record<string, unknown> | undefined {
  const row = object(value)
  if (!row || row.error !== undefined || row.reason !== undefined
    || (row.code !== undefined && row.code !== 'queued' && row.code !== 'model_queued')
    || (row.type !== undefined && row.type !== 'queued' && row.type !== 'model_queued')) return undefined
  if (row.isQueued !== true && row.type !== 'queued' && row.type !== 'model_queued'
    && row.code !== 'queued' && row.code !== 'model_queued') return undefined
  // 仅把等待时间提交给队列工具，绝不让 queueType/modelKey 等任意内容进入异常。
  return { isQueued: true, retryAfterMs: row.retryAfterMs, retry_after_ms: row.retry_after_ms, retryAfterSeconds: row.retryAfterSeconds }
}

export function classifyTraeError(status: number, body: string): TraeErrorKind {
  return traeFailure(status, body).kind
}

/**
 * `access_rejected` 消息里网关附带的分类子码：`U001` = 上下文长度闸门（与凭据/权限无关，
 * dsh-providers-hub #303 2026-12-26 实测该端点约 128k token 上限），`U002` = 缺
 * `X-Helios` / `X-Medusa` 网关签名头（见 `trae-gateway-signature.ts`，#301 实测）。
 * 两者都是 `code 4011` 下的网关形状拒绝，不是账号受限或需要重新登录；未命中已知子码
 * 返回 undefined，不冒充这两类，调用方保留原有的 4011 分类。
 */
export function traeAccessRejectedSubcode(body: unknown): 'U001' | 'U002' | undefined {
  let parsed = body
  if (typeof body === 'string') {
    try { parsed = JSON.parse(body) } catch { /* 非 JSON，原始文本仍可能含方括号子码 */ }
  }
  const root = object(parsed)
  const error = object(root?.error)
  const message = [root?.message, error?.message, typeof body === 'string' ? body : undefined]
    .find((value): value is string => typeof value === 'string')
  const match = message ? /access_rejected\s*\[(u\d{3})\]/i.exec(message) : null
  const code = match ? match[1].toUpperCase() : undefined
  return code === 'U001' || code === 'U002' ? code : undefined
}

/**
 * 未知范围的频控、鉴权、风控、网络/服务端失败不通过换身份重发。
 *
 * 需要重新登录的失败一律不换号：换号或重发都不解决凭据/身份问题，
 * 只有重新登录才会重新签发凭据与设备号（同 `reloginRequired` 一并守住
 * 「HTTP 429 但业务码是 INVALID_TOKEN」这类状态码与业务码矛盾的组合）。
 */
export function shouldRotateTraeAccount(failure: TraeFailure): boolean {
  // 5xx、权限/受限、普通 429 与需重新授权的账号都先换下一个候选；
  // 共享范围的额度/套餐拒绝仍不换号（不能把全站额度耗尽当成单账号问题）。
  if (failure.kind === 'server' || failure.kind === 'soft-rate') return true
  if (failure.reloginRequired) return true
  return failure.accountScoped && ['hard-plan', 'quota-exceeded'].includes(failure.kind)
}

export function isTraeTerminalError(kind: TraeErrorKind): boolean { return kind === 'session-dead' }
