import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loginQuWork, quWorkAccountRequest, sanitizeQuWorkCredential } from '../lib/managed-providers/quwork-auth.js'
import { quWorkSpec } from '../lib/managed-providers/quwork.js'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { settingsChannelForRoute } from '../lib/channel-specs.js'
import { safePublicErrorMessage } from '../lib/channel-contract.js'

const sms = { phone: '13000000000', code: '098765', agreed: true }
const provider = 'quwork'
const api = 'https://llm.rrzu.com/api/user/'
const chatApi = 'https://platform.quwork.cn/api/user/'
const self = '/api/user/self'
const claim = '/api/user/daily-reward/claim'
const success = data => Response.json({ success: true, data })
const session = id => ({ user: { id, display_name: sms.phone }, token: 'account-fixture-' + id, llm_token: 'model-fixture-' + id })
const temporary = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quwork-offline-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  return dir
}

test('QuWork 登录须本人显式同意，输入错误或取消时无请求，不向页面返回上游原文', async () => {
  let requests = 0
  const fetch = async () => { requests++; return Response.json({ success: false, message: 'raw-failure' }) }
  for (const override of [{ agreed: false }, { agreed: 'true' }, { agreed: undefined }, { phone: 'x' }, { phone: '12000000000' }, { code: '1234x' }]) {
    await assert.rejects(loginQuWork({ ...sms, ...override, fetch }), err => safePublicErrorMessage(err.message) === err.message)
  }
  await assert.rejects(loginQuWork({ ...sms, fetch, signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(requests, 0)
  await assert.rejects(loginQuWork({ ...sms, fetch }), err => !err.message.includes('raw-failure') && /拒绝登录/.test(err.message))
  assert.equal(requests, 1)
  await assert.rejects(loginQuWork({ ...sms, fetch: () => new Response(null, { status: 429 }) }), /过于频繁/)
  for (const llm_token of [undefined, 'bad\nkey', session(1).token]) {
    await assert.rejects(loginQuWork({ ...sms, fetch: () => success({ ...session(1), llm_token }) }),
      err => safePublicErrorMessage(err.message).includes('未签发模型授权'))
  }
  assert.equal(sanitizeQuWorkCredential({ modelKey: 'abc' }), null)
})

test('QuWork Chat 登录拒绝时区分校验、过期、限流与网络失败，不换域重放、不返回原文', async () => {
  for (const [reply, expected] of [
    [() => Response.json({ success: false, message: '验证码错误 ' + sms.code }), /验证码校验失败/],
    [() => Response.json({ success: 0, message: '验证码已过期 ' + sms.phone }), /验证码已过期/],
    [() => Response.json({ message: '验证码校验失败 ' + sms.code }, { status: 400 }), /验证码校验失败/],
    [() => Response.json({ success: true, data: session(1) }, { status: 401 }), /拒绝登录/],
    [() => Response.json({ success: 'false', message: 'private' }), /拒绝登录/],
    [() => Response.json({ success: false, code: 429 }), /过于频繁/],
    [() => new Response(null, { status: 403 }), /拒绝登录/],
    [() => { throw new Error('private') }, /检查网络/],
  ]) {
    const calls = []
    const fetch = url => { calls.push(url); return reply() }
    await assert.rejects(loginQuWork({ ...sms, fetch }), error => {
      assert.match(safePublicErrorMessage(error.message), expected)
      assert.doesNotMatch(error.message, /private|13000000000|098765/)
      return true
    })
    assert.deepEqual(calls, [chatApi + 'client/login'])
  }
})

test('QuWork Chat 独立登录使用同一安装标识，缺少用户 ID 时只用同源账号授权确认身份', async t => {
  const stateDir = await temporary(t)
  const devices = new Set()
  const requests = []
  const fetch = async (url, init) => {
    const headers = new Headers(init.headers)
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    requests.push(url)
    if (url === chatApi + 'self') {
      assert.equal(headers.get('authorization'), 'Bearer account-fixture-1')
      return success({ id: 42, display_name: '测试账号' })
    }
    assert.equal(url, chatApi + 'client/login')
    assert.equal(init.method, 'POST')
    assert.deepEqual([...headers], [['accept', 'application/json'], ['content-type', 'application/json']])
    const { device_identifier, ...body } = JSON.parse(init.body)
    assert.match(device_identifier, /^[a-f0-9]{64}$/)
    devices.add(device_identifier)
    assert.deepEqual(body, {
      phone: sms.phone, verification_code: sms.code, platform: 'qurvis', channelId: 'quwork_chat', device_uuid: '',
    })
    return success({ ...session(1), expire: 2_000_000_000, user: {}, phone: sms.phone })
  }
  for (let i = 0; i < 2; i++) {
    const result = await loginQuWork({ ...sms, stateDir, fetch })
    assert.deepEqual(result, { name: '测试账号', uid: '42',
      credential: { accessToken: 'account-fixture-1', modelKey: 'model-fixture-1', accountService: 'chat', expiresAt: 2_000_000_000_000 } })
  }
  assert.equal(devices.size, 1)
  assert.equal(requests.length, 4)
  assert.deepEqual(await readdir(stateDir), ['quwork-installation.txt'])
  assert.ok(devices.has(await readFile(join(stateDir, 'quwork-installation.txt'), 'utf8')))
})

test('QuWork 接受直接对象与 data 包装，拒绝显式失败和公开字段中回显的敏感值', async () => {
  const payload = { ...session(1), user: { id: 1, nickname: '用户 130 0000 0000' } }
  for (const wire of [payload, { data: payload }, { code: 0, data: payload }, { success: 1, data: payload }, { success: 'true', data: payload }]) {
    const result = await loginQuWork({ ...sms, fetch: () => Response.json(wire) })
    assert.equal(result.uid, '1')
    assert.equal(result.name, 'QuWork 用户 1')
  }
  for (const wire of [{ data: null, ...payload }, { code: 403, data: payload }, { error: 'private', data: payload },
    { success: true, data: { ...payload, success: false } }]) {
    await assert.rejects(loginQuWork({ ...sms, fetch: () => Response.json(wire) }), /短信登录未完成/)
  }
  for (const id of ['u-' + sms.phone, sms.code, 'u-' + payload.token]) {
    await assert.rejects(loginQuWork({ ...sms, fetch: () => success({ ...payload, user: { id }, id }) }), /身份/)
  }
})

function account(fetch, extra = {}) {
  let credential = { accessToken: 'old', modelKey: 'model-only', ...extra }
  return {
    entry: { id: 'quwork-offline', uid: '42' }, transportScope: {}, fetch,
    async getCredential() { return credential },
    async saveCredential(next, expected) {
      assert.deepEqual(expected, credential)
      credential = next
      return true
    },
  }
}

test('QuWork 两个并发读取只续期一次，账号授权轮换不能覆盖模型授权，明确 401 最多补查一次', async () => {
  for (const nearExpiry of [false, true]) {
    const calls = []
    const handle = account(async (url, init) => {
      const auth = new Headers(init.headers).get('authorization')
      calls.push(url)
      assert.equal(init.method, 'GET')
      assert.notEqual(auth, 'Bearer model-only')
      if (url === api + 'refresh') {
        await new Promise(resolve => setImmediate(resolve))
        return success({ token: 'new', expire: 2_000_000_000 })
      }
      assert.equal(url, api + 'self')
      if (auth === 'Bearer old') return new Response(null, { status: 401 })
      assert.equal(auth, 'Bearer new')
      return success({ id: 42 })
    }, nearExpiry ? { expiresAt: Date.now() + 10_000 } : {})
    const results = await Promise.all([quWorkAccountRequest(handle, self), quWorkAccountRequest({ ...handle }, self)])
    assert.deepEqual(results, [{ id: 42 }, { id: 42 }])
    assert.equal(calls.filter(s => s === api + 'refresh').length, 1)
    assert.equal(calls.length, nearExpiry ? 3 : 5)
    assert.deepEqual(await handle.getCredential(), { accessToken: 'new', modelKey: 'model-only', expiresAt: 2_000_000_000_000 })
  }
})

test('QuWork Chat 账号授权续期后仍只用原账号服务，未知来源拒绝发送', async () => {
  const calls = []
  const handle = account(async (url, init) => {
    calls.push([url, init.headers.Authorization])
    if (url.endsWith('/refresh')) return success({ token: 'new', expire: 2_000_000_000 })
    return success({ id: 42 })
  }, { accountService: 'chat', expiresAt: 1 })
  await quWorkAccountRequest(handle, self)
  await quWorkAccountRequest(handle, '/api/user/daily-reward/status')
  assert.equal((await handle.getCredential()).accountService, 'chat')
  assert.deepEqual(calls, [[chatApi + 'refresh', 'Bearer old'], [chatApi + 'self', 'Bearer new'],
    [chatApi + 'daily-reward/status', 'Bearer new']])
  const bad = account(assert.fail, { accountService: 'https://untrusted.invalid' })
  await assert.rejects(quWorkAccountRequest(bad, self), { code: 'auth_expired' })
})

test('QuWork 身份不匹配、过时的续期和非白名单请求被拒绝，签到写入无重放', async () => {
  const calls = []
  const handle = account(async (url, init) => {
    calls.push(url)
    if (url === api + 'self') return success({ id: 43 })
    assert.equal(url, api + 'daily-reward/claim')
    assert.equal(init.method, 'POST')
    assert.equal(init.body, '{}')
    return new Response(null, { status: 401 })
  })
  for (const [path, method] of [[claim, 'GET'], [self, 'POST'], ['https://other.invalid', 'GET']]) {
    await assert.rejects(quWorkAccountRequest(handle, path, { method }))
  }
  assert.deepEqual(calls, [])
  await assert.rejects(quWorkAccountRequest(handle, self), { code: 'auth_expired' })
  await assert.rejects(quWorkAccountRequest(handle, claim, { method: 'POST' }), { code: 'auth_expired' })
  assert.deepEqual(calls, [api + 'self', api + 'daily-reward/claim'])
  const racing = account(url => {
    assert.equal(url, api + 'refresh')
    return success({ token: 'stale' })
  }, { expiresAt: 1 })
  racing.saveCredential = async () => false
  await assert.rejects(quWorkAccountRequest(racing, self), { code: 'auth_expired' })
})

test('QuWork 账号请求保留明确拒绝类型，公开层不回显上游原文', async () => {
  for (const [reply, code] of [
    [() => new Response('private-detail', { status: 403 }), 'request_rejected'],
    [() => Response.json({ success: false, message: 'private-detail' }), 'request_rejected'],
    [() => new Response('private-detail', { status: 429 }), 'rate_limited'],
    [() => new Response('private-detail', { status: 401 }), 'auth_expired'],
  ]) {
    const handle = account(reply)
    await assert.rejects(quWorkAccountRequest(handle, self), error => {
      assert.equal(error.code, code)
      assert.equal(safePublicErrorMessage(error.message), '操作失败。')
      assert.doesNotMatch(error.message, /private-detail/)
      return true
    })
  }
})

test('QuWork 普通 DSH 两账号端到端模拟，显式启用、账号和模型隔离、撤回、同名插件及脱敏', async t => {
  const dir = await temporary(t)
  const storage = new Map()
  const models = new Map([['1', ['one']], ['2', ['two']]])
  const sent = []
  let registered
  const host = {
    get(name) { return this[name] },
    credentials: {
      async resolve(ref) { return storage.has(ref) ? { value: storage.get(ref) } : null },
      async set(ref, value) { storage.set(ref, value) },
      async delete(ref) { storage.delete(ref) },
    },
    llm: {
      registerAdapter(ids, adapter) {
        registered = { ids, adapter }
        return () => { registered = undefined }
      },
    },
  }
  const fetch = async (url, init) => {
    const auth = new Headers(init.headers).get('authorization')
    if (url === chatApi + 'client/login') return success(session(JSON.parse(init.body).phone === sms.phone ? 1 : 2))
    if (url === chatApi + 'self') return success({ id: Number(auth.at(-1)), points_entitlement: { total_points: 27 } })
    if (url === quWorkSpec.baseUrl + '/models') {
      return Response.json({ data: models.get(auth.at(-1)).map(id => ({ id })) })
    }
    if (url.startsWith('https://img1.rrzuji.cn/')) {
      assert.equal(auth, null)
      return Response.json({ enabled: true, providers: [{ id: 'qurwork', api: 'openai-completions', baseURL: quWorkSpec.baseUrl,
        models: ['one', 'two'].map(id => ({ id, enabled: true, contextWindow: 64000, maxTokens: 8000 })) }] })
    }
    if (url === quWorkSpec.baseUrl + '/chat/completions') {
      sent.push([auth, JSON.parse(init.body).model])
      return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
    }
    throw new Error('unexpected URL')
  }
  const manager = createManagedChannelManager(host, quWorkSpec, {
    stateFile: join(dir, 'state.json'), catalogFile: join(dir, 'catalog.json'), modelSettingsFile: join(dir, 'params.json'),
    fetch, createAdapter: async args => ({ adapter: args }),
  })
  t.after(() => manager.dispose())
  const call = (method, data = {}) => manager.call('managed.' + method, { provider, ...data })
  await assert.rejects(call('login', { sms: { ...sms, agreed: false } }), /同意/)
  assert.equal(storage.size, 0)
  const first = await call('login', { sms })
  const second = await call('login', { sms: { ...sms, phone: '13000000001' } })
  assert.equal((await call('login', { sms })).id, first.id)
  assert.equal(first.enabled, false)
  assert.equal(second.registered, false)
  assert.equal(registered, undefined)
  const snap = await manager.collectSnapshot()
  assert.deepEqual(snap.accounts.map(a => a.balance), [27, 27])
  assert.doesNotMatch(JSON.stringify([snap, first, second]), /fixture-|1300000000|098765|credentialRef/)
  assert.doesNotMatch(JSON.stringify([...storage.values()]), /1300000000|098765|device_identifier/)
  assert.equal((await call('setEnabled', { enabled: true })).registered, true)
  assert.deepEqual(registered.ids, ['unified-router-quwork'])
  assert.equal(registered.adapter.providerId, registered.ids[0])
  assert.equal(settingsChannelForRoute(registered.ids[0]), provider)
  assert.equal(settingsChannelForRoute('quwork'), undefined)
  assert.equal(settingsChannelForRoute('qurwork'), undefined)
  assert.deepEqual(registered.adapter.rows.map(row => row.id).sort(), ['one', 'two'])
  const route = await registered.adapter.selectTransport('two')
  assert.equal(route.accountId, second.id)
  const chat = () => route.fetch(quWorkSpec.baseUrl + '/chat/completions',
    { method: 'POST', body: JSON.stringify({ model: 'two', messages: [] }) })
  assert.equal((await chat()).status, 200)
  await call('updateAccount', { accountId: second.id, patch: { enabled: false } })
  await assert.rejects(registered.adapter.selectTransport('two'), /不提供该模型/)
  assert.equal((await chat()).ok, false)
  assert.deepEqual(sent, [['Bearer model-fixture-2', 'two']])
  models.set('1', [])
  assert.deepEqual((await call('refreshModels')).models, [])
  assert.equal(registered, undefined)
  await call('setEnabled', { enabled: false })
  await call('logout', { accountId: first.id })
  assert.deepEqual((await manager.collectSnapshot()).accounts.map(a => a.id), [second.id])
})
