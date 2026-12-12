const finite = (...values) => values.find(value => Number.isFinite(value))

export function pclWallet(reply) {
  const wallet = reply?.wallet
  const sources = wallet?.availableBySource ?? wallet?.available_by_source
  const entries = sources && typeof sources === 'object' && !Array.isArray(sources) ? Object.entries(sources) : []
  const complete = entries.length > 0 && entries.every(([, value]) => Number.isFinite(value))
  const available = complete ? entries.reduce((total, [, value]) => total + value, 0)
    : finite(wallet?.availablePoints, wallet?.available_points)
  if (available === undefined) return null
  return {
    available, complete, sources: complete ? Object.fromEntries(entries) : null,
    reserved: finite(wallet.reservedPoints, wallet.reserved_points),
  }
}

export function pclWindow(source) {
  if (!source || typeof source !== 'object') return null
  const total = finite(source.total_credits, source.limit_credits, source.total, source.limit)
  let used = finite(source.used_credits, source.used)
  let remaining = finite(source.remaining_credits, source.remaining)
  if (total !== undefined && used !== undefined) remaining ??= Math.max(0, total - used)
  if (total !== undefined && remaining !== undefined) used ??= Math.max(0, total - remaining)
  const utilization = finite(source.utilization, total > 0 && used !== undefined ? used / total * 100 : undefined)
  if ([total, used, remaining, utilization].every(value => value === undefined)) return null
  return {
    total, used, remaining, utilization,
    resetsAt: typeof source.resets_at === 'string' ? source.resets_at : null,
    windowKind: source.window_kind,
  }
}

export function pclReadError(error) {
  const code = error?.cause?.code ?? error?.code
  if (['TimeoutError', 'AbortError'].includes(error?.name) || ['UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT'].includes(code)) return { kind: 'timeout' }
  if (error?.status === 401 || code === 'auth_expired') return { kind: 'auth', status: 401 }
  if (Number.isInteger(error?.status)) return { kind: 'http', status: error.status }
  if (error?.name === 'TypeError' || ['ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'ECONNREFUSED'].includes(code)) return { kind: 'network' }
  return { kind: 'unknown' }
}

export async function readPclAccountPart(read, part, signal) {
  signal?.throwIfAborted()
  try {
    return await read(part, { timeoutMs: 12_000, signal })
  } catch (error) {
    signal?.throwIfAborted()
    const { kind, status } = pclReadError(error)
    if (kind !== 'network' && kind !== 'timeout' && status !== 408 && !(status >= 500)) throw error
    return read(part, { timeoutMs: 8_000, signal })
  }
}

function windowsFor(usage) {
  const summary = [usage?.current_plan, usage?.token_plan, usage?.plan_credits, usage?.credits,
    { total_credits: usage?.total_credits, used_credits: usage?.used_credits, remaining_credits: usage?.remaining_credits }]
    .map(pclWindow).find(Boolean)
  return [
    ['套餐', summary],
    ['云桌面', pclWindow(usage?.environment_quotas?.cloud_desktop)],
    ['非云桌面', pclWindow(usage?.environment_quotas?.non_cloud)],
  ].flatMap(([name, window]) => {
    if (!window) return []
    const suffix = ({ daily: '当日', monthly: '当月' })[window.windowKind]
    return [{
      name: name + (typeof suffix === 'string' ? suffix : ''), amount: window.used ?? null, limit: window.total ?? null,
      used: window.utilization ?? null,
      balance: window.remaining ?? null, resetsAt: window.resetsAt, unit: '积分',
      ...(window.remaining == null && window.utilization != null ? { display: '已用 ' + window.utilization + '%' } : {}),
    }]
  })
}

export async function pclAccount(read, signal, now = Date.now) {
  const parts = ['balance', 'profile', 'usage']
  const results = await Promise.allSettled(parts.map(part => readPclAccountPart(read, part, signal)))
  signal?.throwIfAborted()
  const errors = Object.fromEntries(results.flatMap((result, index) =>
    result.status === 'rejected' ? [[parts[index], pclReadError(result.reason)]] : []))
  const [wallet, profile, usage] = results.map(result => result.value)
  const balance = pclWallet(wallet)
  const windows = windowsFor(usage)
  const expired = Object.values(errors).some(error => error.kind === 'auth')
  const measured = Boolean(balance || windows.length)
  return {
    name: typeof profile?.account?.display_name === 'string' ? profile.account.display_name : '',
    signedIn: !expired, balance: balance?.available ?? null, unit: '积分', windows, errors,
    updatedAt: measured ? now() : null,
    error: expired ? 'auth_expired' : !measured && Object.keys(errors).length ? 'upstream_error' : '',
  }
}
