// 渠道网页提供方的共享纯函数：id、错误归一、有界读取与结果裁剪。
// 本模块不认识具体渠道；渠道差异由各自适配器声明。
export const WEB_PROVIDER_PREFIX = 'unified-router-'

class WebProviderError extends Error {
  constructor(message, code, cause) {
    super(message, cause === undefined ? {} : { cause })
    this.name = 'WebError'
    this.code = code
  }
}

export function webProviderId(provider, capability) {
  return `${WEB_PROVIDER_PREFIX}${provider}-${capability}`
}

export function webError(message, code = 'WEB_PROVIDER_ERROR', cause) {
  return new WebProviderError(message, code, cause)
}

export function isWebError(error) {
  return error instanceof WebProviderError || error?.name === 'WebError'
}

export function throwIfWebAborted(signal) {
  if (signal?.aborted !== true) return
  if (signal.reason?.name === 'TimeoutError' || signal.reason?.code === 'ETIMEDOUT') {
    throw webError('网页请求超时。', 'WEB_TIMEOUT', signal.reason)
  }
  throw webError('网页请求已取消。', 'WEB_ABORTED', signal.reason)
}

export function webTimeout(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(Math.max(1, Number(timeoutMs) || 30_000))
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

// Node 22 的 AbortSignal.timeout() 使用 unref 定时器，仅靠它等待的请求会让事件循环提前结束；
// 这里改用 ref'd setTimeout 并在 finally 中立即清理，兼顾 Node 22 兼容与无句柄泄漏。
export async function withWebTimeout(signal, timeoutMs, fn) {
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal.reason)
  let timer = null
  if (signal?.aborted === true) {
    controller.abort(signal.reason)
  } else {
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      controller.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))
    }, Math.max(1, Number(timeoutMs) || 30_000))
  }
  try {
    return await fn(controller.signal)
  } finally {
    if (timer !== null) clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

export function validateWebQuery(request, { minLength = 1, maxLength = 1000 } = {}) {
  const query = typeof request?.query === 'string' ? request.query.trim() : ''
  if (!query) throw webError('搜索词不能为空。', 'WEB_INVALID_INPUT')
  if (minLength > 1 && query.length < minLength) throw webError(`搜索词至少需要 ${minLength} 个字符。`, 'WEB_INVALID_INPUT')
  if (query.length > maxLength) throw webError('搜索词过长。', 'WEB_INVALID_INPUT')
  return query
}

export async function readWebText(response, maxBytes = 2 * 1024 * 1024, signal) {
  let reader
  try {
    const declared = Number(response.headers?.get?.('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) throw webError('网页服务响应超过大小上限。')
    reader = response.body?.getReader?.()
    if (!reader) {
      const text = await response.text()
      if (Buffer.byteLength(text) > maxBytes) throw webError('网页服务响应超过大小上限。')
      return text
    }
    const chunks = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!(value instanceof Uint8Array)) throw webError('网页服务响应格式异常。')
      total += value.byteLength
      if (total > maxBytes) throw webError('网页服务响应超过大小上限。')
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks, total).toString('utf8')
  } catch (error) {
    if (signal?.aborted === true) {
      if (signal.reason?.name === 'TimeoutError' || signal.reason?.code === 'ETIMEDOUT') {
        throw webError('网页服务响应读取超时。', 'WEB_TIMEOUT', error)
      }
      throw webError('网页服务响应读取已取消。', 'WEB_ABORTED', error)
    }
    if (isWebError(error)) throw error
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT') throw error
    throw webError('网页服务响应格式异常。', 'WEB_PROVIDER_ERROR', error)
  } finally {
    if (reader) {
      try { await reader.cancel() } catch {}
      try { reader.releaseLock() } catch {}
    }
  }
}

export async function readWebJson(response, maxBytes = 2 * 1024 * 1024, signal) {
  const text = await readWebText(response, maxBytes, signal)
  try { return JSON.parse(text) } catch (error) {
    throw webError('网页服务响应格式异常。', 'WEB_PROVIDER_ERROR', error)
  }
}

function webHttpError(status, label = '网页', action = '') {
  const prefix = action ? `${label} ${action}` : label
  if (status === 401 || status === 403) {
    return webError(`${prefix} API Key 无效或没有权限。`, 'WEB_AUTH_ERROR')
  }
  if (status === 429) return webError(`${prefix}请求过于频繁，请稍后重试。`, 'WEB_RATE_LIMITED')
  if (status >= 500) return webError(`${prefix}服务暂时不可用。`, 'WEB_UPSTREAM_ERROR')
  return webError(`${prefix}请求被拒绝。`, 'WEB_REQUEST_ERROR')
}

export async function postWebJson({
  endpoint,
  headers,
  body,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30_000,
  maxBytes = 2 * 1024 * 1024,
  signal,
  label = '网页',
  action = '',
}) {
  const prefix = action ? `${label} ${action}` : label
  return withWebTimeout(signal, timeoutMs, async timeout => {
    try {
      throwIfWebAborted(timeout)
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: timeout,
        redirect: 'error',
      })
      if (!response.ok) {
        try { await response.body?.cancel() } catch {}
        throw webHttpError(response.status, label, action)
      }
      return await readWebJson(response, maxBytes, timeout)
    } catch (error) {
      if (isWebError(error)) throw error
      if (signal?.aborted === true) throw webError(`${action || '网页'}请求已取消。`, 'WEB_ABORTED', error)
      if (timeout.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.code === 'ETIMEDOUT') {
        throw webError(`${action || '网页'}请求超时。`, 'WEB_TIMEOUT', error)
      }
      throw webError(`${prefix}服务暂时不可用。`, 'WEB_PROVIDER_ERROR', error)
    }
  })
}

export function normalizeSearchSources(items, maxResults = 5, stats) {
  const limit = Number.isSafeInteger(maxResults) && maxResults > 0 ? Math.min(maxResults, 50) : 5
  const seen = new Set()
  const sources = []
  if (stats) stats.truncated = false
  for (const item of Array.isArray(items) ? items : []) {
    const url = (typeof item?.url === 'string' ? item.url : typeof item?.link === 'string' ? item.link : '').trim()
    if (!url || seen.has(url)) continue
    if (sources.length >= limit) {
      if (stats) stats.truncated = true
      break
    }
    seen.add(url)
    const source = { url }
    const title = typeof item?.title === 'string' ? item.title.trim() : ''
    const snippet = typeof item?.snippet === 'string' ? item.snippet.replace(/\s+/g, ' ').trim() : ''
    const publishedAt = typeof item?.publishedAt === 'string' ? item.publishedAt
      : typeof item?.publishedTime === 'string' ? item.publishedTime : ''
    if (title) source.title = title.slice(0, 300)
    if (snippet) source.snippet = snippet.slice(0, 2000)
    if (publishedAt) source.publishedAt = publishedAt.slice(0, 80)
    sources.push(source)
    if (sources.length >= limit && !stats) break
  }
  return sources
}

export function publicWebDescription(zh, en) {
  return { zh, en }
}
