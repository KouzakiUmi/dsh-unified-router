import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { createPclAuth, sanitizePclCredential } from '../lib/managed-providers/pcl-auth.js'
import { createPclSimulator } from '../lib/managed-providers/pcl-offline.js'

function account(initial) {
  let stored = initial
  return {
    isAccountCurrent: async () => Boolean(stored),
    getCredential: async () => stored,
    async saveCredential(next, expected) {
      if (!stored || stored.accessToken !== expected.accessToken || stored.modelCacheScope !== expected.modelCacheScope) return false
      stored = next
      return true
    },
    replace(value) { stored = value },
  }
}

test('PCL 离线授权：每轮独立回调与 PKCE，首次表单换票不附加查询', async () => {
  const simulator = createPclSimulator()
  const seen = new Set()
  const budgets = []
  let params
  const auth = createPclAuth({
    now: () => 1234,
    timeout(ms) { budgets.push(ms); return new AbortController().signal },
    authorize(request, signal) {
      params = request
      const callback = new URL(request.get('redirect_uri'))
      assert.equal(callback.hostname, '127.0.0.1')
      assert.equal(callback.pathname, '/oauth/callback')
      assert.ok(callback.port)
      assert.equal(request.get('response_type'), 'code')
      assert.equal(request.get('code_challenge_method'), 'S256')
      assert.equal(request.get('client_id'), 'dsh-pcl-offline')
      assert.equal(request.has('code_verifier'), false)
      for (const key of ['state', 'code_challenge']) {
        const value = request.get(key)
        assert.ok(value && !seen.has(value))
        seen.add(value)
      }
      return simulator.authorize(request, signal)
    },
    exchange(args) {
      assert.equal(args.format, 'form')
      assert.equal(args.body.get('grant_type'), 'authorization_code')
      const challenge = createHash('sha256').update(args.body.get('code_verifier')).digest('base64url')
      assert.equal(challenge, params.get('code_challenge'))
      for (const key of ['state', 'redirect_uri', 'client_id']) assert.equal(args.body.get(key), params.get(key))
      return simulator.exchange(args)
    },
  })
  const first = await auth.login()
  const second = await auth.login()
  assert.notEqual(first.credential.modelCacheScope, second.credential.modelCacheScope)
  assert.equal(first.credential.expiresAt, 3_601_234)
  assert.deepEqual(budgets, [120_000, 15_000, 120_000, 15_000])
})

test('PCL 错误回调、超时和取消均不换票；拒绝引入真实凭据', async () => {
  let exchanges = 0
  const exchange = async () => { exchanges++ }
  for (const invalid of ['wrong-state', 'blank-code', 'path', 'origin', 'invalid', 'error']) {
    const auth = createPclAuth({
      exchange,
      authorize(params) {
        const callback = new URL(params.get('redirect_uri'))
        callback.searchParams.set('state', invalid === 'wrong-state' ? 'wrong' : params.get('state'))
        callback.searchParams.set('code', invalid === 'blank-code' ? '' : 'offline')
        if (invalid === 'path') callback.pathname = '/'
        if (invalid === 'origin') callback.hostname = 'other.invalid'
        if (invalid === 'error') callback.searchParams.set('error', 'denied')
        return invalid === 'invalid' ? 'invalid-url' : callback.href
      },
    })
    await assert.rejects(auth.login(), { code: 'auth_error' })
  }
  const pending = new AbortController()
  const auth = createPclAuth({ exchange, authorize: () => new Promise(() => {}) })
  const transaction = auth.login({ signal: pending.signal })
  pending.abort()
  await assert.rejects(transaction, { name: 'AbortError' })
  await assert.rejects(createPclAuth({
    exchange, authorize: () => assert.fail('超时后不进入授权'),
    timeout: () => AbortSignal.abort(new DOMException('timeout', 'TimeoutError')),
  }).login(), { name: 'TimeoutError' })
  assert.equal(exchanges, 0)
  const { credential } = await createPclAuth(createPclSimulator()).login()
  assert.equal(sanitizePclCredential({ ...credential, accessToken: 'not-an-offline-token' }), null)
  assert.equal(sanitizePclCredential({ ...credential, refreshToken: 'unexpected' }), null)
  assert.equal(sanitizePclCredential({ ...credential, mode: 'imported' }), null)
  assert.equal(sanitizePclCredential({ ...credential, expiresAt: Infinity }), null)
})

test('PCL 60,001 ms 不续，60,000 ms 并发只续一次；刷新令牌按回执轮换', async () => {
  let instant = 123
  let renewals = 0
  const simulator = createPclSimulator()
  const auth = createPclAuth({
    ...simulator, now: () => instant,
    exchange(args) {
      if (args.format === 'form') return simulator.exchange(args)
      assert.equal(args.format, 'json')
      renewals++
      const data = JSON.parse(args.body)
      assert.equal(data.grant_type, 'refresh_token')
      assert.equal(data.client_id, 'dsh-pcl-offline')
      if (renewals === 2) assert.equal(data.refresh_token, 'offline:rotation')
      return { access_token: 'offline:new-' + renewals, expires_in: 120,
        ...(renewals === 1 ? { refresh_token: 'offline:rotation' } : {}) }
    },
  })
  const { credential } = await auth.login()
  const handle = account(credential)
  instant = credential.expiresAt - 60_001
  assert.equal(await auth.access(handle), credential.accessToken)
  assert.equal(renewals, 0)
  instant++
  const results = await Promise.all(Array.from({ length: 24 }, () => auth.access(handle)))
  assert.equal(new Set(results).size, 1)
  assert.equal(renewals, 1)
  instant += 60_000
  await auth.access(handle)
  const saved = await handle.getCredential()
  assert.equal(renewals, 2)
  assert.equal(saved.refreshToken, 'offline:rotation')
  assert.equal(saved.expiresAt, instant + 120_000)
  assert.equal(saved.modelCacheScope, credential.modelCacheScope)
})

test('PCL 单个调用取消不取消共用续期，晚到回包不能覆盖重登或复活删除的绑定', async () => {
  for (const action of ['abort', 'login', 'logout']) {
    const entered = Promise.withResolvers()
    const gate = Promise.withResolvers()
    const simulator = createPclSimulator()
    const auth = createPclAuth({
      ...simulator,
      async exchange(args) {
        if (args.format === 'json') { entered.resolve(); await gate.promise }
        return simulator.exchange(args)
      },
    })
    const { credential } = await auth.login()
    const handle = account({ ...credential, expiresAt: Date.now() })
    const controller = new AbortController()
    const first = auth.access(handle, controller.signal)
    await entered.promise
    if (action === 'abort') {
      const second = auth.access(handle)
      controller.abort()
      await assert.rejects(first, { name: 'AbortError' })
      gate.resolve()
      assert.notEqual(await second, credential.accessToken)
    } else {
      const replacement = action === 'login' ? (await auth.login()).credential : null
      handle.replace(replacement)
      gate.resolve()
      await assert.rejects(first, { code: 'auth_expired' })
      assert.equal(await handle.getCredential(), replacement)
    }
  }
})

test('PCL 无刷新令牌允许首次授权；进入窗口后必须重登', async () => {
  let instant = 1
  const auth = createPclAuth({
    ...createPclSimulator(), now: () => instant,
    exchange({ format }) {
      assert.equal(format, 'form')
      return { access_token: 'offline:first', expires_in: 61 }
    },
  })
  const handle = account((await auth.login()).credential)
  assert.equal(await auth.access(handle), 'offline:first')
  instant += 1000
  await assert.rejects(auth.access(handle), { code: 'auth_expired' })
})

test('PCL 续期区分令牌失效、权限拒绝和坏回执，失败不写回', async () => {
  const { credential } = await createPclAuth(createPclSimulator()).login()
  const original = { ...credential, expiresAt: Date.now() }
  const handle = account(original)
  for (const [reply, code] of [
    [{ status: 401 }, 'auth_expired'], [{ error: 'invalid_grant' }, 'auth_expired'],
    [{ error: { code: 'invalid_token' } }, 'auth_expired'], [{ status: 403 }, 'auth_error'],
    [{ access_token: 'offline:empty', expires_in: 0 }, 'auth_error'], [{ access_token: '', expires_in: 100 }, 'auth_error'],
    [{ access_token: 'offline:empty', expires_in: '3600' }, 'auth_error'], [null, 'auth_error'],
  ]) {
    const auth = createPclAuth({ exchange: () => reply })
    await assert.rejects(auth.access(handle), { code })
    assert.equal(await handle.getCredential(), original)
  }
})
