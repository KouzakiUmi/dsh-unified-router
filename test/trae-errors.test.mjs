import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { classifyTraeError, shouldRotateTraeAccount, traeAccessRejectedSubcode, traeFailure } from '../vendor/channel-pack/src/trae-errors.ts'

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
function fixture(replies, { registered = false, pinned = 'present', lowBalanceAccount, threshold = true } = {}) {
  const users = [], rates = [], chosen = [], sends = []
  const credential = (id, generation = 3) => ({ uid: id, access_token: `fixture-${id}`, machine_id: 'fixture', device_id: 'fixture',
    [Symbol.for('dsh-unified-router/account-credential-context')]: { accountId: id, credentialRef: `fixture-${id}`, generation } })
  const options = { resolveCredential: async () => credential('a'), lowBalanceAccount,
    refreshAccount: async id => { assert.equal(id, 'a'); return credential(id) },
    accountPool: { updateModelRateLimit: async (...args) => rates.push(args), isAccountCredentialLeaseCurrent: () => true,
      noteInferenceFailure: async () => threshold,
      isProviderEnabled: () => true, listAccountsByProvider: () => ['a', 'b'].map(id => ({ id, enabled: true })),
      async getAvailableAccount(_provider, _model, excluded) {
        chosen.push([...excluded])
        if (!excluded.has('a') && pinned !== 'removed') return { entry: { id: 'a' }, credential: credential('a', pinned === 'rebuilt' ? 4 : 3) }
        return excluded.has('b') ? null : { entry: { id: 'b' }, credential: credential('b') }
      } },
    fetchImpl: async (_url, init) => {
      users.push(init.headers.get('X-Uid'))
      // 保留真实出站头（Headers 迭代键名为小写，用实例上的 get() 读）。
      sends.push(init.headers)
      assert.ok(replies.length > 0, '不应再发起一次请求')
      return replies.shift()()
    } }
  const adapter = registered ? registerTraeLlm({ llm: { registerAdapter() {} } }, options) : new TraeAdapter(options)
  return { run: () => Array.fromAsync(adapter.stream(request)), users, rates, chosen, sends }
}
function safeRejection(code) {
  return err => {
    assert.equal(err.code, code)
    assert.doesNotMatch(`${err.message} ${JSON.stringify(err)}`, /private-fixture-detail|Bearer|原始响应/)
    return true
  }
}

test('TRAE 限流与瞬时失败可换号；共享范围额度与权限/风控拒绝不换号', () => {
  assert.equal(classifyTraeError(200, JSON.stringify({ code: 4008, message: '4011 quota' })), 'quota-exceeded')
  for (const n of [3004, 4017]) {
    assert.equal(classifyTraeError(500, JSON.stringify({ trace: `123${n}45` })), 'server')
    assert.equal(classifyTraeError(400, JSON.stringify({ trace: n, message: `code=${n}` })), 'client')
    assert.equal(traeFailure(200, { code: n }).kind, 'soft-rate')
    assert.equal(shouldRotateTraeAccount(traeFailure(200, { code: n })), true, '普通 429 换号')
    assert.equal(shouldRotateTraeAccount(traeFailure(200, { error: { code: String(n), scope: 'account_model' } })), true)
    for (const [status, expected] of [[401, true], [403, false], [404, false], [503, true]]) {
      assert.equal(shouldRotateTraeAccount(traeFailure(status, { code: n, scope: 'account' })), expected, `${status} ${n}`)
    }
  }
  assert.equal(traeFailure(200, { code: 4011, scope: 'account' }).kind, 'restricted')
  assert.equal(shouldRotateTraeAccount(traeFailure(200, { code: 4011, scope: 'account_model' })), true, '需重新授权的受限账号换号')
  assert.equal(shouldRotateTraeAccount(traeFailure(429, { scope: 'model' })), true, '普通 429 换号')
})

test('TRAE 凭据/身份类错误码标记需要重新登录，额度与频控不标记', () => {
  // 桌面枚举：1001 INVALID_TOKEN / 1002 AUTH_FAIL / 1003 PASSWORD_CHANGED /
  // 4010 ABNORMAL_ACCOUNT_LOGOUT / 4011 ABNORMAL_ACCOUNT_LIMIT。
  for (const code of [1001, 1002, 1003, 4010, 4011]) {
    const failure = traeFailure(200, { code })
    assert.equal(failure.code, code, `code ${code} 须保留`)
    assert.equal(failure.reloginRequired, true, `code ${code} 须提示重新登录`)
    // 失效/受限账号换到其它候选，当前账号冷却后再由用户重新授权。
    assert.equal(shouldRotateTraeAccount(failure), true)
  }
  // HTTP 401 同样属于需要重新登录；服务端错误、额度、频控不是。
  assert.equal(traeFailure(401, {}).reloginRequired, true)
  for (const [status, body] of [[500, {}], [200, { code: 4008 }], [200, { code: 3004 }], [200, { code: 4001 }]]) {
    assert.equal(traeFailure(status, body).reloginRequired, false, `${status} ${JSON.stringify(body)}`)
  }
})

test('TRAE 状态码与业务码矛盾时按「需要重新登录」处理：换号并写冷却', async () => {
  // HTTP 429 携带凭据类业务码时，429 会先把 kind 判成 soft-rate；
  // 但 reloginRequired 仍优先决定换号语义。
  for (const code of [1001, 1002, 1003, 4010]) {
    const failure = traeFailure(429, { code, scope: 'account' })
    assert.equal(failure.reloginRequired, true, `code ${code}`)
    assert.equal(shouldRotateTraeAccount(failure), true, `code ${code} 换号`)

    const reply = () => Response.json({ code, scope: 'account' }, { status: 429, headers: { 'Retry-After': '1' } })
    const t = fixture([reply, ok])
    assert.equal((await t.run()).at(-1).reason.kind, 'stop')
    assert.deepEqual(t.users, ['a', 'b'], '换号重发')
    assert.equal(t.rates.length, 1, '冷却当前账号')
  }
})

test('TRAE 网关/服务端失败不因响应体夹带凭据类业务码而改判为账号受限', () => {
  // 上游可能把上一次的业务码透传进 5xx 错误体（502 + 4011 是典型形态）。
  // 这类失败按服务端错误处理：可重试，不提示重新授权，也不写成风控。
  for (const status of [500, 502, 503, 504]) {
    for (const code of [1001, 1002, 1003, 4010, 4011]) {
      const failure = traeFailure(status, { code, scope: 'account' })
      assert.equal(failure.kind, 'server', `${status} + ${code} 须判 server`)
      assert.equal(failure.reloginRequired, false, `${status} + ${code} 不得要求重新授权`)
    }
  }
  // 非 5xx 的同类码仍然按凭据/身份问题处理。
  assert.equal(traeFailure(200, { code: 4011 }).kind, 'restricted')
  assert.equal(traeFailure(200, { code: 4011 }).reloginRequired, true)
  assert.equal(traeFailure(403, { code: 4011 }).reloginRequired, true)
  assert.equal(traeFailure(401, {}).reloginRequired, true)
})

test('TRAE 真实出站头里的设备号是 15 位数字，machine_id 原样保留', async () => {
  // 只断言 helper 的返回值不够：调用点漏改时 helper 照样正确。
  // fixture 的凭据存的是非 15 位占位值，adapter 必须派生成 15 位再发出去。
  const t = fixture([ok])
  await t.run()
  assert.equal(t.sends.length, 1)
  const sent = t.sends[0]
  assert.match(sent.get('X-Device-Id') ?? '', /^\d{15}$/, '出站设备号必须是 15 位纯数字')
  assert.notEqual(sent.get('X-Device-Id'), 'fixture', '存档不是 15 位时必须派生，不能原样发出')
  assert.equal(sent.get('X-Machine-Id'), 'fixture', 'machine_id 仍是原样透传，不做派生')
  assert.equal(sent.get('X-Ide-Version-Code'), '20261217')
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
    assert.deepEqual(picks, mode === '第二次401' ? [['a'], ['a', 'b']] : [['a']], mode)
    const reasons = mode === '过期后401' ? [undefined, 'auth'] : [mode === '401' || mode === '第二次401' ? 'auth' : undefined]
    assert.deepEqual(renewals.map(([id, ref, generation, reason]) => [id, ref, generation, reason]), reasons.map(r => ['b', 'REF_b', 2, r]), mode)
  }
})

test('TRAE 风控、权限和任意上游/传输信息不透传，不从错误文案推断重放', async () => {
  // 仍不换号的分类：权限/风控拒绝、已产出后的额度错误。
  for (const [reply, type] of [
    [() => Response.json({ code: 4017, scope: 'account', message: marker }, { status: 403 }), 'PERMISSION_DENIED'],
    [() => Response.json({ code: 4017, type: 'risk_control', scope: 'account', message: marker }, { status: 429 }), 'PERMISSION_DENIED'],
    [() => new Response(frame('output', { response: 'text' }) + frame('error', { code: 1005, message: marker })), 'QUOTA_EXCEEDED'],
  ]) {
    const t = fixture([reply]); await assert.rejects(t.run(), safeRejection(type))
    assert.deepEqual(t.users, ['a']); assert.deepEqual(t.chosen, []); assert.deepEqual(t.rates, [])
  }
  // 可换号的瞬时失败：换到备号成功，且任何输出都不含上游原文。
  const retryCases = [
    () => Response.json({ code: 4017, message: marker }, { status: 429 }),
    () => Response.json({ trace: '100530044017', message: `${marker} plan quota` }, { status: 502 }),
    () => new Response(frame('error', { code: 4017, scope: 'global', message: marker })),
    () => new Response(frame('error', { code: 4017 })),
    () => { throw new Error(marker) },
    () => new Response(new ReadableStream({ start(c) { c.error(new Error(marker)) } })),
  ]
  for (const [index, reply] of retryCases.entries()) {
    const t = fixture([reply, ok], { registered: true })
    let out
    try { out = await t.run() } catch (error) { assert.fail(`case ${index}: ${error?.code ?? error?.name}`) }
    assert.equal(out.at(-1).reason.kind, 'stop', `case ${index}`)
    assert.deepEqual(t.users, ['a', 'b'], `case ${index}`)
    assert.doesNotMatch(JSON.stringify(out), /private-fixture-detail/)
  }
  const t = fixture([() => new Response(marker, { status: 401 }), () => new Response(marker, { status: 401 }), ok], { registered: true })
  const out = await t.run()
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.deepEqual(t.users, ['a', 'a', 'b'], '刷新一次后换号')
  assert.equal(t.rates.length, 1)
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

test('TRAE 429 明示排队留在原账号，普通/风控 429 换号', async () => {
  const queue = () => Response.json({ type: 'model_queued', retryAfterMs: 1 }, { status: 429 })
  const queued = fixture([queue, ok], { registered: true })
  assert.equal((await queued.run()).at(-1).reason.kind, 'stop')
  assert.deepEqual(queued.users, ['a', 'a'])
  assert.deepEqual(queued.rates, [])
  const plain = fixture([() => Response.json({}, { status: 429, headers: { 'Retry-After': '1' } }), ok], { registered: true })
  assert.equal((await plain.run()).at(-1).reason.kind, 'stop')
  assert.deepEqual(plain.users, ['a', 'b'])
  assert.equal(plain.rates.length, 1)
  const risk = fixture([() => Response.json({ isQueued: true, error: { type: 'risk_control' } }, { status: 429, headers: { 'Retry-After': '1' } })], { registered: true })
  await assert.rejects(risk.run(), safeRejection('PERMISSION_DENIED'))
  assert.deepEqual(risk.users, ['a'])
  assert.deepEqual(risk.rates, [])
})

test('TRAE 已分类拒绝按分类换号；已产出或畸形响应不进入低余额或五次失败兜底', async () => {
  // 可换号：普通 429、需重登的受限账号。
  for (const low of [false, true]) for (const reply of [
    () => Response.json({}, { status: 429 }),
    () => Response.json({ code: 4011 }, { status: 429 }),
  ]) {
    let checked = 0
    const t = fixture([reply, ok], { registered: true, lowBalanceAccount: () => { checked++; return low } })
    assert.equal((await t.run()).at(-1).reason.kind, 'stop')
    assert.deepEqual(t.users, ['a', 'b'])
    assert.equal(t.rates.length, 1)
    assert.equal(checked, 0)
  }
  // 不换号：风控拒绝、流内客户端错误、已产出后的错误、畸形工具参数。
  for (const low of [false, true]) for (const [reply, code] of [
    [() => Response.json({ type: 'risk_control' }, { status: 403 }), 'PERMISSION_DENIED'],
    [() => new Response(frame('error', { code: 4001 })), 'SERVER'],
    [() => new Response(frame('token_usage', { prompt_tokens: 2 }) + frame('error', { code: 4017 })), 'TRAE_STREAM_INTERRUPTED'],
    [() => new Response(frame('output', { tool_calls: [{ index: -1, function: { partial_arguments: '{' } }] })), 'MALFORMED_RESPONSE'],
  ]) {
    let checked = 0
    const t = fixture([reply, ok], { registered: true, lowBalanceAccount: () => { checked++; return low } })
    await assert.rejects(t.run(), safeRejection(code))
    assert.deepEqual(t.users, ['a']); assert.deepEqual(t.rates, []); assert.equal(checked, 0)
  }
})

test('TRAE 首块前未分类传输失败立即换号并冷却', async () => {
  for (const low of [false, true]) {
    const t = fixture([() => { throw new Error(marker) }, ok], {
      registered: true, threshold: false, lowBalanceAccount: (_provider, id) => low && id === 'a',
    })
    assert.equal((await t.run()).at(-1).reason.kind, 'stop')
    assert.deepEqual(t.users, ['a', 'b'])
    assert.equal(t.rates.length, 1)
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

test('traeAccessRejectedSubcode 只认 access_rejected 方括号子码，大小写不敏感，未知值不冒充', () => {
  assert.equal(traeAccessRejectedSubcode({ code: 4011, message: 'access_rejected [U001]' }), 'U001')
  assert.equal(traeAccessRejectedSubcode({ code: 4011, message: 'access_rejected [u002]' }), 'U002')
  assert.equal(traeAccessRejectedSubcode(JSON.stringify({ error: { message: 'access_rejected [U001]' } })), 'U001')
  assert.equal(traeAccessRejectedSubcode('access_rejected [U001]'), 'U001')
  assert.equal(traeAccessRejectedSubcode({ code: 4011, message: 'access_rejected [U099]' }), undefined, '未知子码不得归并到已知两类')
  assert.equal(traeAccessRejectedSubcode({ code: 4011, message: 'ABNORMAL_ACCOUNT_LIMIT' }), undefined)
  assert.equal(traeAccessRejectedSubcode(undefined), undefined)
})
