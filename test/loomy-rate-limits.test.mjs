// 不连上游、不读本机凭据：真实 manager + Loomy transport，替换 fetch/凭据服务及 pi-ai 的装配端。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createManagedAdapter } from '../lib/managed-llm.js'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { loomySpec } from '../lib/managed-providers/loomy.js'

const chat = 'DeepSeek-V4.1-Flash', messages = 'msgs-model'
const limit = (scope, seconds = '120', status = 429, code = 'RATE_LIMITED', headers = {}) => Response.json(
  { error: { code, ...(scope ? { scope } : {}), message: 'private-fixture' } },
  { status, headers: { 'retry-after': seconds, ...headers } })
const sse = () => new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })

async function pool(t, respond, { total = 2, disabled = [], lacksChat = [], exchange } = {}) {
  const stored = new Map(), ids = [], sends = [], exchanges = [], sessions = new Map()
  for (let i = 0; i < total; i++) {
    const uid = `u-${i}`, credentialRef = 'UNIFIED_ROUTER_LOOMY_ACCOUNT_' + String(i).padStart(6, '0')
    ids.push({ id: 'loomy-' + String(i).padStart(8, '0'), uid, enabled: !disabled.includes(i), credentialRef })
    const credential = { auth_mode: 'workspace', access_token: 'fixture-' + i, userid: uid, website_session: 'session-' + i,
      expires_at: String(Date.now() + 3_600_000) }
    stored.set(credentialRef, JSON.stringify(credential)); sessions.set('Bearer ' + credential.access_token, i)
  }
  stored.set('UNIFIED_ROUTER_LOOMY_ACCOUNTS', JSON.stringify(ids))
  let adapter
  const peers = {
    assemblePiAiAdapter: parts => ({ adapter: parts }),
    openAICompletionsApi: () => ({ stream: (_m, _c, opts) => opts }),
    anthropicMessagesApi: () => ({ streamSimple: (_m, _c, opts) => opts }),
  }
  const manager = createManagedChannelManager({
    credentials: { async resolve(key) { return { value: stored.get(key) } }, async set(key, value) { stored.set(key, value) } },
    llm: { registerAdapter(_ids, a) { adapter = a; return () => {} } },
  }, loomySpec, {
    // 目录证据由真实 manager 收集，不借用调用方或机器上的账号记录。
    fetch: async (url, init) => {
      const path = new URL(url).pathname, i = sessions.get(new Headers(init.headers).get('authorization'))
      if (path.endsWith('/desktop/models')) return Response.json({ data: [
        ...(!lacksChat.includes(i) ? [{ id: chat, protocol: 'openai' }] : []), { id: messages, protocol: 'anthropic' },
      ] })
      if (path.endsWith('/model-session')) {
        exchanges.push(path)
        if (!exchange) throw new Error('unexpected model session')
        return exchange()
      }
      if (!Number.isInteger(i) || !['/api/v1/chat/completions', '/api/v1/messages'].includes(path)) throw new Error('unexpected route')
      const body = JSON.parse(init.body); sends.push({ i, model: body.model })
      return respond(i, body, init.signal)
    },
    createAdapter: params => createManagedAdapter(params, peers),
  })
  t.after(() => manager.dispose())
  const enabled = await manager.call('managed.setEnabled', { provider: 'loomy', enabled: true })
  assert.equal(enabled.registered, true)
  function options(id) {
    const model = adapter.models.find(row => row.id === id)
    assert.ok(model)
    return adapter.api[id === chat ? 'stream' : 'streamSimple'](model, {}, { maxRetries: 99 })
  }
  for (const id of [chat, messages]) assert.equal(options(id).maxRetries, 0, 'SDK 不自动重发')
  assert.equal(adapter.retryPolicy?.maxRetries, 0, '宿主不在另一层重试整轮')
  return { sends, exchanges, expire(i) {
    const ref = ids[i].credentialRef
    stored.set(ref, JSON.stringify({ ...JSON.parse(stored.get(ref)), expires_at: String(Date.now() - 1000) }))
  }, request(id = chat, init = {}) {
    return options(id).fetch('https://fixture.invalid/v1', { method: 'POST', body: JSON.stringify({ model: id, messages: [] }), ...init })
  }, fetch: options(chat).fetch }
}

test('轮换只在本池有目录授权的启用账号之间；跳过停用、不提供目标模型的账号', async t => {
  const p = await pool(t, i => i === 0 ? limit('account', '120', 200) : sse(), { total: 4, disabled: [1], lacksChat: [2] })
  assert.equal((await p.request()).status, 200)
  assert.deepEqual(p.sends.map(s => s.i), [0, 3])
  assert.equal((await p.request(messages)).status, 200)
  assert.equal(p.sends.at(-1).i, 2, 'account 范围会避开此号的其它模型')
})

test('八号全部限流时保留末次安全响应；冷却内连续请求零出站，到最早截止只启用恢复的号', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const p = await pool(t, i => limit('account-model', i === 2 ? '10' : '30'), { total: 8 })
  const last = await p.request()
  assert.equal(last.status, 429); assert.match((await last.json()).error.message, /频繁/)
  assert.deepEqual(p.sends.map(row => row.i), [0, 1, 2, 3, 4, 5, 6, 7])
  const held = await p.request()
  assert.equal(held.status, 429); assert.equal(held.headers.get('retry-after'), '10'); assert.equal(p.sends.length, 8)
  now += 10_000
  assert.equal((await p.request()).status, 429)
  assert.deepEqual(p.sends.slice(8).map(s => s.i), [2])
  assert.equal((await p.request(messages)).status, 429)
  assert.deepEqual(p.sends.slice(9).map(s => s.i), [0, 1, 2, 3, 4, 5, 6, 7], 'account-model 只冷却请求的模型')
})

test('通用/共享/矛盾/安全验证 429 不换号；不同模型的新请求也服从该渠道冷却', async t => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  for (const make of [() => limit(null), () => limit('ip'), () => limit('workspace'), () => limit('global', '120', 200),
    () => limit('account', '120', 429, 'CAPTCHA_REQUIRED'), () => limit('account', '120', 429, 'RATE_LIMIT', { 'x-ratelimit-scope': 'ip' }),
    () => new Response(null, { status: 429, headers: { 'retry-after': new Date(Math.floor(now / 1000) * 1000 + 120_000).toUTCString() } })]) {
    const p = await pool(t, make)
    const response = await p.request()
    assert.equal(response.status, 429)
    assert.ok(Number(response.headers.get('retry-after')) > 119)
    assert.doesNotMatch(await response.text(), /private-fixture/)
    assert.equal((await p.request(messages)).status, 429)
    assert.deepEqual(p.sends.map(s => s.i), [0])
  }
})

test('HTTP 200/429 明示账号限流但同时带风控、共享原因或执行证据：保留等待时间，只发一次', async t => {
  const local = { code: 'RATE_LIMITED', scope: 'account' }
  for (const status of [200, 429]) {
    for (const envelope of [
      { error: { ...local, type: 'risk_control' } }, { ...local, risk_control: true },
      { error: { ...local, reason: 'workspace_rate_limit' } }, { ...local, data: { scope: 'ip' } },
      { error: local, choices: [] }, { ...local, content: [{ type: 'text', text: 'private-fixture' }] },
      { error: { ...local, usage: { total_tokens: 0 } } }, { ...local, data: { usage: { input_tokens: 3 } } },
    ]) {
      const p = await pool(t, () => Response.json(envelope, { status, headers: { 'retry-after': '20' } }))
      const response = await p.request()
      assert.equal(response.status, 429); assert.equal(response.headers.get('retry-after'), '20')
      assert.doesNotMatch(await response.text(), /private-fixture|workspace_rate_limit|risk_control/)
      assert.deepEqual(p.sends.map(s => s.i), [0])
    }
  }
})

test('Core 和 Workspace 换票的 403 提示按官网处理，不建议换账号', async t => {
  const restricted = () => new Response(null, { status: 403 })
  for (const renew of [false, true]) {
    const p = await pool(t, restricted, { exchange: restricted })
    if (renew) p.expire(0)
    const response = await p.request()
    assert.equal(response.status, 403)
    const result = await response.text()
    assert.match(result, /限制.*官网/); assert.doesNotMatch(result, /更换账号|换号/)
    assert.equal(p.sends.length, renew ? 0 : 1); assert.equal(p.exchanges.length, renew ? 1 : 0)
  }
})

test('仅明确拒单可重放；伪装业务码的 503、200 SSE、网络中断及一次性输入不换号', async t => {
  let shape = 'server'
  const p = await pool(t, () => shape === 'server' ? limit('account', '120', 503) : shape === 'stream' ? sse()
    : shape === 'network' ? Promise.reject(new Error('network fixture')) : limit('account-model'))
  assert.equal((await p.request()).status, 502)
  shape = 'stream'; assert.equal((await p.request()).status, 200)
  shape = 'network'; await assert.rejects(p.request(), /network fixture/)
  shape = 'limit'
  const streamBody = () => new Response(JSON.stringify({ model: chat, messages: [] })).body
  const direct = await p.request(chat, { body: streamBody() })
  assert.equal(direct.status, 429)
  const input = new Request('https://fixture.invalid/request', { method: 'POST', body: streamBody(), duplex: 'half' })
  assert.equal((await p.fetch(input)).status, 429)
  assert.deepEqual(p.sends, [0, 0, 0, 0, 1].map(i => ({ i, model: chat })), '一次性输入没降级成空请求')
})

test('已到兜底阈值也不重放本次 5xx 或含执行结果的非 SSE，包括夹带积分不足的响应', async t => {
  for (const make of [() => limit('account', '120', 503),
    () => Response.json({ choices: [{ message: { role: 'assistant', content: '私有输出' } }], usage: { total_tokens: 1 } }),
    () => Response.json({ message: '积分不足', usage: { total_tokens: 0 } }),
    () => Response.json({ error: { code: 'PAYMENT_REQUIRED' }, content: [{ type: 'tool_use' }] }, { status: 402 }),
    () => Response.json({ error: { message: '积分不足', data: { tool_calls: [] } } }),
  ]) {
    const p = await pool(t, i => i === 0 ? make() : sse())
    for (let n = 1; n <= 5; n++) {
      const response = await p.request()
      assert.equal(response.status, 502)
      assert.doesNotMatch(await response.text(), /私有输出|PAYMENT_REQUIRED|tool_use/)
      assert.deepEqual(p.sends.map(s => s.i), Array(n).fill(0), '第五次也只发一次，不换号补发')
    }
    assert.equal((await p.request()).status, 200)
    assert.deepEqual(p.sends.map(s => s.i), [0, 0, 0, 0, 0, 1], '冷却仅影响下一独立请求')
  }
})

test('明确的纯额度拒单仍可换号，不把它和已含执行结果的非 SSE 混为一谈', async t => {
  for (const make of [() => new Response(null, { status: 402 }),
    () => Response.json({ error: { code: 'PAYMENT_REQUIRED' } }, { status: 402 }),
    () => Response.json({ error: { code: '0', message: '积分余额不足' } })]) {
    const p = await pool(t, i => i === 0 ? make() : sse())
    assert.equal((await p.request()).status, 200)
    assert.deepEqual(p.sends.map(s => s.i), [0, 1])
  }
  const shared = await pool(t, () => Response.json({ error: { code: '0', message: '积分不足', scope: 'workspace' } }, { headers: { 'retry-after': '60' } }))
  assert.equal((await shared.request()).status, 429)
  assert.equal((await shared.request(messages)).status, 429)
  assert.deepEqual(shared.sends.map(s => s.i), [0], '明示共享原因不能被积分文字提升为账号自己的拒单')
})

test('401 后换票 429 不重放模型，也不绕过 Workspace 限流；只交出合法等待值', async t => {
  for (const [value, expected] of [['60', '60'], ['0', '0'], ['not-a-time', null]]) {
    const p = await pool(t, () => new Response(null, { status: 401 }), { exchange: () => limit('account', value, 200) })
    const result = await p.request()
    assert.equal(result.status, 429); assert.equal(result.headers.get('retry-after'), expected)
    assert.equal((await p.request()).status, 429)
    assert.deepEqual(p.sends.map(s => s.i), [0]); assert.equal(p.exchanges.length, 1)
    assert.doesNotMatch(await result.text(), /private-fixture|not-a-time/)
  }
})

test('出站前到期换票的 429 保留等待值，不提交模型请求也不尝试其它账号', async t => {
  const p = await pool(t, () => { throw new Error('应在换票层停止') }, { exchange: () => limit('account', '45') })
  p.expire(0)
  const result = await p.request()
  assert.equal(result.status, 429); assert.equal(result.headers.get('retry-after'), '45')
  assert.equal((await p.request(messages)).status, 429)
  assert.equal(p.sends.length, 0); assert.equal(p.exchanges.length, 1)
})

test('已选中账号但尚在读上传流时，其它请求收到的共享冷却仍能阻止实际出站', async t => {
  let started, resume
  const reading = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { resume = resolve })
  const p = await pool(t, () => limit('global', '60'))
  const slow = p.request(chat, { body: new ReadableStream({ async pull(controller) {
    started(); await gate
    controller.enqueue(new TextEncoder().encode(JSON.stringify({ model: chat }))); controller.close()
  } }, { highWaterMark: 0 }) })
  await reading
  const limited = await p.request()
  resume()
  assert.equal(limited.status, 429); assert.equal((await slow).status, 429)
  assert.equal(p.sends.length, 1)
})

test('取消发生在返回拒单前，不换账号也不发下一次请求；畸形输入不出站', async t => {
  const controller = new AbortController()
  const p = await pool(t, () => { controller.abort(); return limit('account') })
  assert.equal((await p.request(chat, { body: '{' })).status, 400)
  assert.equal(p.sends.length, 0)
  await assert.rejects(p.request(chat, { signal: controller.signal }), { name: 'AbortError' })
  assert.equal(p.sends.length, 1)
})
