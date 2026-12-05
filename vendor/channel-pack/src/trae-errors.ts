/** TRAE HTTP 与流内错误共用的拒单证据；自由文本绝不参与选号或向外透出。 */
export type TraeErrorKind = 'none' | 'hard-plan' | 'soft-rate' | 'session-dead' | 'quota-exceeded' | 'not-found' | 'server' | 'client' | 'restricted'
export interface TraeFailure {
  kind: TraeErrorKind
  status: number
  /** 仅保留下面可公开的已知业务码。 */
  code?: number
  accountScoped: boolean
}
const RATES = new Set([3004, 4011, 4017, 429])
const KNOWN = new Set([1005, 4001, 4008, ...RATES])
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
    : status === 403 || restricted ? 'restricted'
    : status >= 500 ? 'server'
    : status === 404 ? 'not-found'
    : code === 1005 ? 'hard-plan'
    : code === 4008 ? 'quota-exceeded'
    : status === 429 || (code !== undefined && RATES.has(code)) ? 'soft-rate'
    : status >= 400 || raw !== undefined ? 'client' : 'none'
  return { status, kind, ...(code === undefined ? {} : { code }),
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

/** 未知范围的频控、鉴权、风控、网络/服务端失败不通过换身份重发。 */
export function shouldRotateTraeAccount(failure: TraeFailure): boolean {
  return failure.accountScoped && ['hard-plan', 'quota-exceeded', 'soft-rate'].includes(failure.kind)
}

export function isTraeTerminalError(kind: TraeErrorKind): boolean { return kind === 'session-dead' }
