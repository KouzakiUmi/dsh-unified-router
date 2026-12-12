import { createHash, randomBytes, randomInt } from 'node:crypto'

const pendingRenewals = new Map()
const testClient = 'dsh-pcl-offline'
const testScope = 'offline-test'
const opaque = value => typeof value === 'string' && /^offline:[a-z0-9-]{1,128}$/i.test(value)
const failure = code => Object.assign(new Error(code === 'auth_expired'
  ? 'PCL：离线授权已失效，请重新载入测试账号' : 'PCL：授权事务未完成'), { code })

export function sanitizePclCredential(raw) {
  if (raw?.mode !== 'offline' || !opaque(raw.accessToken) || !Number.isFinite(raw.expiresAt) || raw.expiresAt <= 0 ||
    typeof raw.modelCacheScope !== 'string' || !/^[a-f0-9]{48}$/.test(raw.modelCacheScope) ||
    (raw.refreshToken != null && !opaque(raw.refreshToken))) return null
  return {
    mode: 'offline', modelCacheScope: raw.modelCacheScope, accessToken: raw.accessToken,
    expiresAt: raw.expiresAt, refreshToken: raw.refreshToken ?? null,
  }
}

function waitFor(operation, signal) {
  if (!signal) return operation
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(operation).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
  })
}

export function createPclAuth({ authorize, exchange, now = Date.now, timeout = AbortSignal.timeout }) {
  async function issue(payload, previous, signal) {
    const lifetime = AbortSignal.any([signal, timeout(15_000)].filter(Boolean))
    lifetime.throwIfAborted()
    const first = !previous
    const reply = await waitFor(exchange({
      format: first ? 'form' : 'json',
      body: first ? new URLSearchParams(payload) : JSON.stringify(payload),
      signal: lifetime,
    }), lifetime)
    const code = reply?.error?.code ?? reply?.error
    if (reply?.status === 401 || code === 'invalid_grant' || code === 'invalid_token') throw failure('auth_expired')
    if (code || reply?.status >= 400 || !Number.isFinite(reply?.expires_in) || reply.expires_in <= 0) throw failure('auth_error')
    const credential = sanitizePclCredential({
      mode: 'offline',
      modelCacheScope: previous?.modelCacheScope ?? randomBytes(24).toString('hex'),
      accessToken: reply.access_token,
      refreshToken: reply.refresh_token || previous?.refreshToken || null,
      expiresAt: now() + reply.expires_in * 1000,
    })
    if (!credential) throw failure('auth_error')
    return credential
  }

  async function login({ signal } = {}) {
    const verifier = randomBytes(32).toString('base64url')
    const state = randomBytes(16).toString('hex')
    const redirect = new URL('http://127.0.0.1:' + randomInt(49152, 65536) + '/oauth/callback')
    const lifetime = AbortSignal.any([signal, timeout(120_000)].filter(Boolean))
    lifetime.throwIfAborted()
    const request = new URLSearchParams({
      code: 'true', client_id: testClient, response_type: 'code', redirect_uri: redirect.href,
      scope: testScope, code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256', state,
    })
    const result = await waitFor(authorize(request, lifetime), lifetime)
    const callback = URL.parse(result)
    if (!callback || callback.origin !== redirect.origin || callback.pathname !== redirect.pathname ||
      callback.username || callback.password || callback.searchParams.get('state') !== state ||
      !callback.searchParams.get('code') || callback.searchParams.has('error')) throw failure('auth_error')
    const credential = await issue({
      grant_type: 'authorization_code', code: callback.searchParams.get('code'),
      redirect_uri: redirect.href, client_id: testClient, code_verifier: verifier, state,
    }, null, signal)
    return { credential, name: 'PCL 离线测试账号', uid: 'pcl-offline' }
  }

  async function access(handle, signal) {
    signal?.throwIfAborted()
    if (!await handle.isAccountCurrent()) throw failure('auth_expired')
    const stored = sanitizePclCredential(await handle.getCredential())
    signal?.throwIfAborted()
    if (!stored) throw failure('auth_expired')
    if (stored.expiresAt > now() + 60_000) return stored.accessToken
    const key = stored.modelCacheScope
    let pending = pendingRenewals.get(key)
    if (!pending) {
      pending = (async () => {
        const current = sanitizePclCredential(await handle.getCredential())
        if (current?.modelCacheScope !== key || !await handle.isAccountCurrent()) throw failure('auth_expired')
        if (current.expiresAt > now() + 60_000) return current.accessToken
        if (!current.refreshToken) throw failure('auth_expired')
        const next = await issue({
          grant_type: 'refresh_token', refresh_token: current.refreshToken,
          client_id: testClient, scope: testScope,
        }, current, handle.signal)
        if (!await handle.saveCredential(next, current)) throw failure('auth_expired')
        return next.accessToken
      })().finally(() => pendingRenewals.delete(key))
      pendingRenewals.set(key, pending)
    }
    const token = await waitFor(pending, signal)
    if (!await handle.isAccountCurrent()) throw failure('auth_expired')
    return token
  }

  return { login, access }
}
