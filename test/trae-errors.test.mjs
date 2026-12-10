import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { classifyTraeError, shouldRotateTraeAccount, traeFailure } from '../vendor/channel-pack/src/trae-errors.ts'

const kernel = new URL('./kernel.mjs', import.meta.url).href
const hooks = registerHooks({ resolve(id, context, next) {
  return id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, context)
} })
const entry = new URL('../vendor/channel-pack/src/trae-adapter.ts', import.meta.url)
const { outputFiles } = await build({ entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
  platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'] })
const { TraeAdapter, registerTraeLlm } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)
const frame = (event, data) => `event:${event}\ndata:${JSON.stringify(data)}\n\n`
const ok = () => new Response(frame('output', { response: 'ok' }) + frame('done', {}))
const request = { model: 'fixture', messages: [] }
const marker = 'private-fixture-detail'
function fixture(replies, { registered = false, pinned = 'present' } = {}) {
  const users = [], rates = [], chosen = []
  const credential = (id, generation = 3) => ({ uid: id, access_token: `fixture-${id}`, machine_id: 'fixture', device_id: 'fixture',
    [Symbol.for('dsh-unified-router/account-credential-context')]: { accountId: id, credentialRef: `fixture-${id}`, generation } })
  const options = { resolveCredential: async () => credential('a'),
    refreshAccount: async id => { assert.equal(id, 'a'); return credential(id) },
    accountPool: { updateModelRateLimit: async (...args) => rates.push(args), isAccountCredentialLeaseCurrent: () => true,
      noteInferenceFailure: async () => true, // 模拟已到五次失败兜底阈值
      isProviderEnabled: () => true, listAccountsByProvider: () => ['a', 'b'].map(id => ({ id, enabled: true })),
      async getAvailableAccount(_provider, _model, excluded) {
        chosen.push([...excluded])
        if (!excluded.has('a') && pinned !== 'removed') return { entry: { id: 'a' }, credential: credential('a', pinned === 'rebuilt' ? 4 : 3) }
        return excluded.has('b') ? null : { entry: { id: 'b' }, credential: credential('b') }
      } },
    fetchImpl: async (_url, init) => {
      users.push(init.headers.get('X-Uid'))
      assert.ok(replies.length > 0, '不应再发起一次请求')
      return replies.shift()()
    } }
  const adapter = registered ? registerTraeLlm({ llm: { registerAdapter() {} } }, options) : new TraeAdapter(options)
  return { run: () => Array.fromAsync(adapter.stream(request)), users, rates, chosen }
}
function safeRejection(code) {
  return err => {
    assert.equal(err.code, code)
    assert.doesNotMatch(`${err.message} ${JSON.stringify(err)}`, /private-fixture-detail|Bearer|原始响应/)
    return true
  }
}

test('TRAE 限流只认结构化业务码；鉴权、全局/不明频控和网关失败不换号', () => {
  assert.equal(classifyTraeError(200, JSON.stringify({ code: 4008, message: '4011 quota' })), 'quota-exceeded')
  for (const n of [3004, 4017]) {
    assert.equal(classifyTraeError(500, JSON.stringify({ trace: `123${n}45` })), 'server')
    assert.equal(classifyTraeError(400, JSON.stringify({ trace: n, message: `code=${n}` })), 'client')
    assert.equal(traeFailure(200, { code: n }).kind, 'soft-rate')
    assert.equal(shouldRotateTraeAccount(traeFailure(200, { code: n })), false)
    assert.equal(shouldRotateTraeAccount(traeFailure(200, { error: { code: String(n), scope: 'account_model' } })), true)
    for (const status of [401, 403, 404, 503]) assert.equal(shouldRotateTraeAccount(traeFailure(status, { code: n, scope: 'account' })), false)
  }
  assert.equal(traeFailure(200, { code: 4011, scope: 'account' }).kind, 'restricted')
  assert.equal(shouldRotateTraeAccount(traeFailure(200, { code: 4011, scope: 'account_model' })), false)
  assert.equal(shouldRotateTraeAccount(traeFailure(429, { scope: 'model' })), false)
})

test('TRAE 凭据/身份类错误码标记需要重新登录，额度与频控不标记', () => {
  // 桌面枚举：1001 INVALID_TOKEN / 1002 AUTH_FAIL / 1003 PASSWORD_CHANGED /
  // 4010 ABNORMAL_ACCOUNT_LOGOUT / 4011 ABNORMAL_ACCOUNT_LIMIT。
  for (const code of [1001, 1002, 1003, 4010, 4011]) {
    const failure = traeFailure(200, { code })
    assert.equal(failure.code, code, `code ${code} 须保留`)
    assert.equal(failure.reloginRequired, true, `code ${code} 须提示重新登录`)
    // 重新登录前重发没有意义，也不占用其它账号。
    assert.equal(shouldRotateTraeAccount(failure), false)
  }
  // HTTP 401 同样属于需要重新登录；服务端错误、额度、频控不是。
  assert.equal(traeFailure(401, {}).reloginRequired, true)
  for (const [status, body] of [[500, {}], [200, { code: 4008 }], [200, { code: 3004 }], [200, { code: 4001 }]]) {
    assert.equal(traeFailure(status, body).reloginRequired, false, `${status} ${JSON.stringify(body)}`)
  }
})

test('TRAE 仅在首次模型进度前依账号级拒单换号，HTTP/SSE 使用同一决策', async () => {
  for (const code of [3004, 4017, 4008]) for (const format of ['sse', 'http']) {
    const failure = { code, scope: 'account', message: marker }
    const t = fixture([() => format === 'sse' ? new Response(frame('metadata', {}) + frame('error', failure))
      : Response.json(failure, { status: 429 }), ok])
    assert.equal((await t.run()).at(-1).reason.kind, 'stop')
    assert.deepEqual(t.users, ['a', 'b'])
    assert.deepEqual(t.chosen, [['a']])
    assert.equal(t.rates.length, 1)
  }
  for (const progress of [frame('output', { reasoning_content: 'thinking' }), frame('output', { response: 'text' }),
    frame('output', { tool_calls: [{ index: 0, function: { partial_arguments: '{' } }] }), frame('token_usage', { prompt_tokens: 2 })]) {
    const t = fixture([() => new Response(progress + frame('error', { code: 4017, scope: 'account', message: marker }))], { registered: true })
    await assert.rejects(t.run(), safeRejection('TRAE_STREAM_INTERRUPTED'))
    assert.deepEqual(t.users, ['a']); assert.deepEqual(t.chosen, []); assert.deepEqual(t.rates, [])
  }
})

test('TRAE 每个选中账号均可先续过期票、再对 401 按本租约有限续期', async () => {
  for (const mode of ['过期', '401', '过期后401', '第二次401', '错号', '换代', '错引用', '续期中失效']) {
    const sends = [], renewals = [], picks = []
    const bind = (id, token, expired, overrides = {}) => ({ uid: id, access_token: token, machine_id: 'fixture', device_id: 'fixture',
      expires_at: String(Date.now() + (expired ? -60_000 : 300_000)),
      [Symbol.for('dsh-unified-router/account-credential-context')]: { accountId: id, credentialRef: `REF_${id}`, generation: id === 'a' ? 1 : 2, ...overrides } })
    let current = true
    const adapter = registerTraeLlm({ llm: { registerAdapter() {} } }, {
      resolveCredential: async () => bind('a', 'old-a', false),
      refresh: () => assert.fail('不能重新选号、刷新默认凭据'),
      refreshAccount: async (...args) => {
        renewals.push(args)
        if (mode === '续期中失效') current = false
        return bind(mode === '错号' ? 'c' : 'b', args[3] === 'auth' ? 'renewed-b' : 'fresh-b', false,
          mode === '换代' ? { generation: 3 } : mode === '错引用' ? { credentialRef: 'OTHER' } : {})
      },
      accountPool: {
        isProviderEnabled: () => true, listAccountsByProvider: () => ['a', 'b', 'c'].map(id => ({ id, enabled: true })),
        isAccountCredentialLeaseCurrent: () => current, updateModelRateLimit: async () => {},
        getAvailableAccount: async (_p, _m, excluded) => {
          picks.push([...excluded]); return { entry: { id: 'b', credentialRef: 'REF_b' }, credential: bind('b', 'old-b', mode !== '401' && mode !== '第二次401') }
        },
      },
      fetchImpl: async (_url, init) => {
        const token = init.headers.get('X-Cloudide-Token'); sends.push(token)
        if (token === 'old-a') return Response.json({ code: 4008 }, { status: 429 })
        if (token === 'old-b' || (token === 'fresh-b' && mode === '过期后401') || mode === '第二次401') return new Response('', { status: 401 })
        return ok()
      },
    })
    const run = () => Array.fromAsync(adapter.stream(request))
    if (['第二次401', '错号', '换代', '错引用', '续期中失效'].includes(mode)) await assert.rejects(run())
    else assert.equal((await run()).at(-1).reason.kind, 'stop')
    const expected = { '过期': ['fresh-b'], '401': ['old-b', 'renewed-b'], '过期后401': ['fresh-b', 'renewed-b'], '第二次401': ['old-b', 'renewed-b'] }
    assert.deepEqual(sends, ['old-a', ...(expected[mode] ?? [])], mode)
    assert.deepEqual(picks, [['a']], mode)
    const reasons = mode === '过期后401' ? [undefined, 'auth'] : [mode === '401' || mode === '第二次401' ? 'auth' : undefined]
    assert.deepEqual(renewals.map(([id, ref, generation, reason]) => [id, ref, generation, reason]), reasons.map(r => ['b', 'REF_b', 2, r]), mode)
  }
})

test('TRAE 风控、权限和任意上游/传输信息不透传，不从错误文案推断重放', async () => {
  for (const [reply, type] of [
    [() => Response.json({ code: 4017, scope: 'account', message: marker }, { status: 403 }), 'PERMISSION_DENIED'],
    [() => Response.json({ code: 4017, type: 'risk_control', scope: 'account', message: marker }, { status: 429 }), 'PERMISSION_DENIED'],
    [() => Response.json({ code: 4017, message: marker }, { status: 429 }), 'RATE_LIMIT'],
    [() => Response.json({ trace: '100530044017', message: `${marker} plan quota` }, { status: 502 }), 'SERVER'],
    [() => new Response(frame('error', { code: 4001, message: marker })), 'SERVER'],
    [() => new Response(frame('error', { code: 4017, scope: 'global', message: marker })), 'RATE_LIMIT'],
    [() => new Response(frame('error', { code: 4017 })), 'RATE_LIMIT'],
    [() => new Response(frame('output', { response: 'text' }) + frame('error', { code: 1005, message: marker })), 'QUOTA_EXCEEDED'],
    [() => { throw new Error(marker) }, 'TRANSPORT'],
    [() => new Response(new ReadableStream({ start(c) { c.error(new Error(marker)) } })), 'TRANSPORT'],
  ]) {
    const t = fixture([reply]); await assert.rejects(t.run(), safeRejection(type))
    assert.deepEqual(t.users, ['a']); assert.deepEqual(t.chosen, []); assert.deepEqual(t.rates, [])
  }
  const t = fixture([() => new Response(marker, { status: 401 }), () => new Response(marker, { status: 401 })])
  await assert.rejects(t.run(), safeRejection('AUTH'))
  assert.deepEqual(t.users, ['a', 'a']); assert.deepEqual(t.chosen, [])
})

test('TRAE 明确排队只等原租约：三次后仍不换号，消失或重建即停', async () => {
  const queued = () => Response.json({ isQueued: true, retryAfterMs: 1, queueType: marker, modelKey: marker }, { status: 403 })
  const good = fixture([queued, queued, queued, ok], { registered: true })
  assert.equal((await good.run()).at(-1).reason.kind, 'stop')
  assert.deepEqual(good.users, ['a', 'a', 'a', 'a'])
  for (const pinned of ['removed', 'rebuilt']) {
    const t = fixture([queued], { registered: true, pinned })
    await assert.rejects(t.run(), safeRejection('QUEUE'))
    assert.deepEqual(t.users, ['a'])
    assert.deepEqual(t.chosen, [['b']], '只寻找原账号，不再兜底其他身份')
  }
  const partial = fixture([() => new Response(frame('output', { tool_calls: [{ index: 1, function: { partial_arguments: '{' } }] })
    + frame('error', { isQueued: true, retryAfterMs: 1 }))], { registered: true })
  await assert.rejects(partial.run(), safeRejection('TRAE_STREAM_INTERRUPTED'))
  assert.deepEqual(partial.users, ['a'])
})

test('TRAE 429 明示排队留在原账号，普通 429 不重发', async () => {
  const queue = () => Response.json({ type: 'model_queued', retryAfterMs: 1 }, { status: 429 })
  const queued = fixture([queue, ok], { registered: true })
  assert.equal((await queued.run()).at(-1).reason.kind, 'stop')
  assert.deepEqual(queued.users, ['a', 'a'])
  assert.deepEqual(queued.rates, [])
  for (const body of [{}, { isQueued: true, error: { type: 'risk_control' } }]) {
    const rejected = fixture([() => Response.json(body, { status: 429, headers: { 'Retry-After': '1' } })], { registered: true })
    await assert.rejects(rejected.run(), safeRejection(body.error ? 'PERMISSION_DENIED' : 'RATE_LIMIT'))
    assert.deepEqual(rejected.users, ['a'])
    assert.deepEqual(rejected.rates, [])
  }
})

test('TRAE 明确账号级频控优先采用 Retry-After，保留零秒并限制最大冷却', async () => {
  for (const [header, delay, format] of [['120', 120_000, 'http'], ['0', 0, 'json'], ['999999', 86_400_000, 'sse'], ['invalid', 60_000, 'http']]) {
    const body = { code: 4017, scope: 'account' }
    const headers = { 'Retry-After': header }
    const response = () => format === 'http' ? Response.json(body, { status: 429, headers })
      : format === 'json' ? Response.json(body, { headers }) : new Response(frame('error', body), { headers })
    const start = Date.now()
    const t = fixture([response, ok])
    assert.equal((await t.run()).at(-1).reason.kind, 'stop')
    assert.deepEqual(t.users, ['a', 'b'])
    assert.equal(t.rates.length, 1)
    const [account, model, until, generation] = t.rates[0]
    assert.deepEqual([account, model, generation], ['a', 'fixture', 3])
    assert.ok(until >= start + delay && until <= Date.now() + delay, `Retry-After: ${header}`)
  }
})

test('TRAE JSON 与 SSE 排队分支不把错误描述当结构化队列，风控优先', async () => {
  const message = JSON.stringify({ isQueued: true, queueType: marker })
  for (const reply of [() => Response.json({ code: 4017, type: 'risk_control', isQueued: true, message }),
    () => Response.json({ scope: 'account', code: 4017, type: 'risk_control', isQueued: true, message }, { status: 403 }),
    () => new Response(frame('error', { type: 'risk_control', message }))]) {
    const t = fixture([reply], { registered: true }); await assert.rejects(t.run(), safeRejection('PERMISSION_DENIED'))
    assert.deepEqual(t.users, ['a']); assert.deepEqual(t.chosen, [])
  }
  for (const receipt of [() => Response.json({ isQueued: true, retryAfterMs: 1, queueType: marker }),
    () => new Response(frame('error', { isQueued: true, retryAfterMs: 1, queueType: marker }))]) {
    const t = fixture([receipt]); await assert.rejects(t.run(), safeRejection('QUEUE'))
  }
})

test.after(() => hooks.deregister())
