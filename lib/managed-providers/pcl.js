import { randomUUID } from 'node:crypto'
import { arch, platform, release } from 'node:os'
import { parseRetryAfterMs } from '../retry-after.js'
import { createPclAuth, sanitizePclCredential } from './pcl-auth.js'
import { pclAccount } from './pcl-account.js'
import { pclCatalog, pclManagedRows } from './pcl-catalog.js'
import { createPclSimulator, pclTestOrigin } from './pcl-offline.js'
import { observePclStream, pclRequestStats } from './pcl-stream.js'
import { preparePclPayload } from './pcl-wire.js'

const routes = new Map([
  ['openai-completions', '/v1/chat/completions'],
  ['openai-responses', '/v1/responses'],
  ['anthropic-messages', '/v1/messages'],
])
const localDevice = () => ({ platform: platform(), arch: arch(), release: release() })
const denied = () => new Error('PCL：账号、模型或授权已变更，请重新选择')

function safeError(status, retryAfter) {
  const message = ({
    401: '授权已失效', 403: '访问被拒绝', 429: '请求已限流',
  })[status] ?? '模型请求失败'
  return Response.json({ error: { message: 'PCL：' + message + '，本次未重试' } }, {
    status: status >= 400 && status <= 599 ? status : 502,
    headers: {
      'x-should-retry': 'false',
      ...(parseRetryAfterMs(retryAfter) !== undefined ? { 'retry-after': retryAfter } : {}),
    },
  })
}

export function createPclSpec(services = createPclSimulator()) {
  const auth = createPclAuth(services)
  const readings = new WeakMap()
  const emit = event => {
    try { Promise.resolve(services.observe?.(event)).catch(() => {}) } catch {}
  }

  async function read(handle, part, { signal, timeoutMs = 15_000 } = {}) {
    const token = await auth.access(handle, signal)
    const lifetime = AbortSignal.any([signal, handle.signal, AbortSignal.timeout(timeoutMs)].filter(Boolean))
    if (!await handle.isAccountCurrent()) throw denied()
    lifetime.throwIfAborted()
    const result = await services.read(part, { token, signal: lifetime, timeoutMs, device: localDevice() })
    lifetime.throwIfAborted()
    if (!await handle.isAccountCurrent()) throw denied()
    return result
  }

  async function fetchModels(handle, { signal } = {}) {
    const catalog = pclCatalog(await read(handle, 'models', { signal }))
    return pclManagedRows(catalog, 'openai-responses')
  }

  async function fetchUsage(handle, { signal, explicit } = {}) {
    const saved = readings.get(handle.transportScope)
    if (!explicit) return saved?.commitId === handle.entry.commitId ? saved.usage : { updatedAt: null }
    await auth.access(handle, signal)
    const usage = await pclAccount((part, options) => read(handle, part, options), signal, services.now)
    if (!await handle.isAccountCurrent()) throw denied()
    readings.set(handle.transportScope, { commitId: handle.entry.commitId, usage })
    return usage
  }

  function createTransport(handle, { modelId }) {
    return {
      async fetch(input, init, { row } = {}) {
        const request = new Request(input, { ...init, redirect: 'manual', duplex: 'half' })
        const endpoint = new URL(request.url)
        const signal = AbortSignal.any([request.signal, handle.signal].filter(Boolean))
        signal.throwIfAborted()
        if (endpoint.origin !== pclTestOrigin || request.method !== 'POST' || row?.id !== modelId ||
          routes.get(row.protocol) !== endpoint.pathname || !await handle.isRouteCurrent()) throw denied()
        const bytes = new Uint8Array(await request.arrayBuffer())
        const summary = pclRequestStats(bytes, modelId)
        const token = await auth.access(handle, signal)
        const headers = new Headers(request.headers)
        for (const key of ['host', 'authorization', 'x-api-key', 'connection', 'content-length']) headers.delete(key)
        if (!await handle.isRouteCurrent()) throw denied()
        signal.throwIfAborted()
        const requestId = randomUUID()
        emit({ type: 'query', requestId, ...summary })
        const finish = stats => emit({ type: stats.error_type ? 'error' : 'success', requestId, ...stats })
        let response
        try {
          response = await services.infer({
            model: modelId, protocol: row.protocol, method: request.method,
            path: row.protocol === 'anthropic-messages' && endpoint.search === '?beta=true'
              ? endpoint.pathname : endpoint.pathname + endpoint.search,
            body: bytes, headers, token, signal, redirect: request.redirect, device: localDevice(),
          })
        } catch {
          finish({ status: 502, error_type: signal.aborted ? 'cancelled' : 'gateway_network_error', retryable: false })
          signal.throwIfAborted()
          return safeError(502)
        }
        if (signal.aborted || !response.ok) {
          await response.body?.cancel().catch(() => {})
          const errorType = ({ 401: 'upstream_auth_rejected', 403: 'upstream_access_denied' })[response.status] ?? 'http_error'
          finish({ status: response.status, error_type: signal.aborted ? 'cancelled' : errorType, retryable: false })
          signal.throwIfAborted()
          return safeError(response.status, [401, 403].includes(response.status) ? null : response.headers.get('retry-after'))
        }
        return observePclStream(response, signal, finish)
      },
    }
  }

  return Object.freeze({
    id: 'phanthy-pcl-test', title: 'PCL 离线测试', authMethods: ['browser'],
    maxAccounts: 1, pauseDisabledAccounts: true, lockModelSelection: true, catalogOutputCap: 32_000,
    fallbackModels: [], catalogCacheRevision: 'pcl-0.4.4-offline', baseUrl: pclTestOrigin + '/v1',
    baseUrlFor: (_row, protocol) => protocol === 'anthropic-messages' ? pclTestOrigin : pclTestOrigin + '/v1',
    compat: { supportsStore: false, supportsUsageInStreaming: false },
    preparePayload: preparePclPayload,
    retryRateLimited: false, retryModelCall: false, rateLimitScope: () => 'provider',
    sanitizeCredential: sanitizePclCredential, loginWithBrowser: auth.login, fetchUsage, fetchModels, createTransport,
  })
}

export const pclTestSpec = createPclSpec()
