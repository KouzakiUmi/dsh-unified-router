/** TRAE Agent 任务的商业计费记录：只读会话用量，用于补齐 SSE 缺失的缓存计数。 */
import type { TraeCredential } from './trae.js'
import { TRAE_AGENT_TASK_BILLING_HOST } from './trae-agent-task.js'

const BILLING_PATH = '/api/v1/commercial/get_session_usage'
const BILLING_TIMEOUT_MS = 1_500
const BILLING_WAIT_MS = 3_000
const BILLING_SETTLE_MS = [150, 300, 550, 800, 900] as const
const BILLING_CREDIT_FIELDS = [
  'credits_float', 'creditsFloat', 'credits_consumed', 'consumed_credits',
  'credit_cost', 'credits_cost', 'amount_float', 'amountFloat',
] as const

export interface TraeAgentTaskBilling {
  input?: number
  output?: number
  cacheRead?: number
  credits?: number
}

function numberOrNull(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null
  const parsed = typeof value === 'string' ? Number(value.trim()) : Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function signalWithTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(50, timeoutMs))
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function readOnce(
  credential: Pick<TraeCredential, 'access_token'>,
  sessionId: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<TraeAgentTaskBilling | null | false> {
  try {
    const response = await fetchImpl(`${TRAE_AGENT_TASK_BILLING_HOST}${BILLING_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Cloud-IDE-JWT ${credential.access_token}`,
      },
      body: JSON.stringify({ session_id: sessionId }),
      redirect: 'error',
      signal: signalWithTimeout(signal, timeoutMs),
    })
    if (!response.ok) return response.status >= 500 || response.status === 429 ? null : false
    const payload = objectOf(await response.json())
    if (!payload) return false
    const data = objectOf(payload.data) ?? payload
    if (String(data.code ?? payload.code ?? 0) !== '0') return false
    const bill = objectOf(data.user_usage_group_by_session)
      ?? objectOf(data.userUsageGroupBySession)
      ?? data
    const info = objectOf(bill.extra_info) ?? objectOf(bill.extraInfo) ?? {}
    const bySource = objectOf(bill.credits_by_source) ?? objectOf(bill.creditsBySource)
    const sourceValues = bySource ? Object.values(bySource).map(numberOrNull).filter((value): value is number => value !== null) : []
    const credits = sourceValues.length > 0
      ? sourceValues.reduce((sum, value) => sum + value, 0)
      : BILLING_CREDIT_FIELDS.map(field => numberOrNull(bill[field])).find((value): value is number => value !== null) ?? null
    const cacheRead = numberOrNull(info.cache_read_token ?? info.cacheReadToken)
    const input = numberOrNull(info.input_token ?? info.inputToken)
    const output = numberOrNull(info.output_token ?? info.outputToken)
    if ((credits ?? 0) <= 0 && (input ?? 0) <= 0 && (output ?? 0) <= 0 && (cacheRead ?? 0) <= 0) return null
    return {
      ...(input === null ? {} : { input }),
      ...(output === null ? {} : { output }),
      ...(cacheRead === null ? {} : { cacheRead }),
      ...(credits === null ? {} : { credits }),
    }
  } catch {
    return signal?.aborted ? false : null
  }
}

/** Agent 任务使用独立 session_id；记录出现后即可返回，无需跨会话基线。 */
export async function fetchTraeAgentTaskBilling(
  credential: Pick<TraeCredential, 'access_token'>,
  sessionId: string,
  options: {
    fetchImpl?: typeof fetch
    signal?: AbortSignal
    waitMs?: number
  } = {},
): Promise<TraeAgentTaskBilling | null> {
  if (!sessionId) return null
  const fetchImpl = options.fetchImpl ?? fetch
  const waitMs = options.waitMs ?? BILLING_WAIT_MS
  const deadline = Date.now() + waitMs
  for (let attempt = 0; ; attempt++) {
    const record = await readOnce(credential, sessionId, fetchImpl, options.signal, deadline - Date.now())
    if (record === false) return null
    if (record !== null) return record
    const left = deadline - Date.now() - 250
    if (left <= 0 || options.signal?.aborted) return null
    await new Promise(resolve => setTimeout(resolve, Math.min(left, BILLING_SETTLE_MS[Math.min(attempt, BILLING_SETTLE_MS.length - 1)]!)))
  }
}
