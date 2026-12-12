import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import vm from 'node:vm'
import { createPclAuth } from '../lib/managed-providers/pcl-auth.js'

const instant = 1_800_000_000_000
const synthetic = 'offline:synthetic'
const rotated = { access_token: 'offline:next', refresh_token: 'offline:rotated', expires_in: 300 }
const stateOf = credential => credential ? [credential.accessToken, credential.refreshToken, credential.expiresAt] : null

function capture(reply, status) {
  let parameters
  const calls = []
  const times = []
  function authorize(query) {
    parameters = query
    const redirect = new URL(query.get('redirect_uri'))
    assert.equal(redirect.hostname, '127.0.0.1')
    assert.ok(redirect.port)
    assert.match(query.get('state'), /^[a-f0-9]{32}$/)
    const common = Object.fromEntries(query)
    for (const key of ['state', 'code_challenge']) delete common[key]
    common.redirect_uri = redirect.pathname
    calls.push(common)
    redirect.searchParams.set('state', query.get('state'))
    redirect.searchParams.set('code', synthetic)
    return redirect
  }
  function exchange({ format, body }) {
    const data = format === 'form' ? Object.fromEntries(body) : JSON.parse(body)
    if (format === 'form') {
      assert.equal(data.state, parameters.get('state'))
      assert.equal(data.redirect_uri, parameters.get('redirect_uri'))
      assert.equal(createHash('sha256').update(data.code_verifier).digest('base64url'), parameters.get('code_challenge'))
      data.redirect_uri = new URL(data.redirect_uri).pathname
      delete data.state
      delete data.code_verifier
    }
    calls.push({ format, data })
    return { ...reply, status }
  }
  function timeout(ms) { times.push(ms); return new AbortController().signal }
  return { calls, times, authorize, exchange, timeout }
}

async function launch(source, scenario, official) {
  const { reply, status = 200, expiresIn, refresh = true } = scenario
  const login = expiresIn === undefined
  const captureLog = capture(reply, status)
  const { calls, times, authorize, exchange, timeout } = captureLog
  let credential = login ? null : {
    mode: 'offline', accessToken: 'offline:previous', refreshToken: refresh ? synthetic : null,
    expiresAt: instant + expiresIn, modelCacheScope: 'a'.repeat(48),
  }
  const saved = []
  const store = value => { saved.push(stateOf(value)); credential = value; return true }
  let callback
  let closed = false
  let execute
  if (official) {
    class ReferenceErrorState extends Error {
      constructor(code) { super(code); this.code = code }
    }
    const context = {
      URL, URLSearchParams, Z: randomBytes, Re: createHash, Date: { now: () => instant },
      process: { platform: 'win32', env: {} }, console: { log() {} },
      $: 'https://pcl-auth.invalid', W: 'dsh-pcl-offline', pe: 'offline-test', Y: async () => ({}), M: () => ({}),
      F: () => new ReferenceErrorState('auth_expired'), _: ReferenceErrorState, $e: error => error,
      AbortSignal: { timeout, any: signals => AbortSignal.any(signals) },
      setTimeout(_action, ms) { times.push(ms); return 1 }, clearTimeout() {},
      Q: job => job(() => {}, new AbortController().signal), T: async () => credential, Fe: store, Le: store,
      Kt(incoming) {
        callback = incoming
        return {
          once() { return this }, listen(port, host, ready) {
            assert.equal(host, '127.0.0.1')
            assert.equal(port, 0)
            ready()
          },
          address: () => ({ port: 51001 }), close() { closed = true },
        }
      },
      nn(address) {
        const url = new URL(address)
        assert.equal(url.origin + url.pathname, 'https://pcl-auth.invalid/oauth/authorize')
        const redirect = authorize(url.searchParams)
        callback({ url: redirect.pathname + redirect.search }, { end() {} })
      },
      async fetch(url, init) {
        assert.equal(url, 'https://pcl-auth.invalid/oauth/token')
        assert.equal(init.method, 'POST')
        const format = { 'application/json': 'json', 'application/x-www-form-urlencoded': 'form' }[init.headers['content-type']]
        assert.ok(format)
        return Response.json(exchange({ format, body: init.body }), { status })
      },
    }
    const auth = vm.runInNewContext(source + ';({login:ne,access:C})', context,
      { timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } })
    execute = login ? auth.login : auth.access
  } else {
    const auth = createPclAuth({ now: () => instant, authorize: query => authorize(query).href, exchange, timeout })
    const handle = {
      isAccountCurrent: async () => true, getCredential: async () => credential, saveCredential: store,
    }
    execute = login ? async () => store((await auth.login()).credential) : () => auth.access(handle)
  }
  const outcomes = await Promise.allSettled(Array.from({ length: login ? 1 : 5 }, () => execute()))
  if (login && official) assert.equal(closed, true)
  const results = outcomes.map(outcome => {
    if (outcome.status === 'fulfilled') return login ? 'saved' : outcome.value
    const code = outcome.reason.code
    assert.ok(['auth_expired', 'auth_server_rejected', 'auth_invalid_response', 'auth_error'].includes(code), String(outcome.reason))
    return code === 'auth_expired' ? code : 'auth_error'
  })
  return { calls, times, results, saved, final: stateOf(credential) }
}

export async function comparePclAuthorization(bytes) {
  const source = [[7622, 7747], [8220, 10243], [10457, 12601]]
    .map(([start, end]) => bytes.subarray(start, end).toString()).join(';\n')
  const scenarios = [
    { reply: rotated }, { reply: { access_token: synthetic, expires_in: 5 } },
    { reply: rotated, expiresIn: 60_001 }, { reply: rotated, expiresIn: 60_000 },
    { reply: rotated, expiresIn: 0 }, { reply: rotated, expiresIn: 0, refresh: false },
    { reply: { access_token: 'offline:next', expires_in: 10 }, expiresIn: -1 },
  ]
  for (const failure of [
    { status: 401, reply: {} }, { status: 400, reply: { error: 'invalid_grant' } },
    { status: 400, reply: { error: { code: 'invalid_token' } } }, { status: 403, reply: {} },
    { status: 429, reply: {} }, { status: 503, reply: {} }, { reply: { ...rotated, expires_in: 0 } },
    { reply: { ...rotated, expires_in: '300' } }, { reply: { ...rotated, access_token: '' } },
  ]) scenarios.push(failure, { ...failure, expiresIn: 10 })
  for (const scenario of scenarios) {
    const expected = await launch(source, scenario, true)
    const actual = await launch(source, scenario, false)
    assert.deepEqual(actual, expected)
  }
  return scenarios.length
}
