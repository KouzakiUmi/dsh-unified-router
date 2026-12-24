import assert from 'node:assert/strict'
import { quWorkSpec } from '../lib/managed-providers/quwork.js'
import test from 'node:test'
import { createManagedAdapter, ManagedPoolCooldown } from '../lib/managed-llm.js'
import { createQuWorkTransport } from '../lib/managed-providers/quwork-transport.js'

const endpoint = 'https://llm.quwork.cn/v1/chat/completions'
const modelId = 'fixture-model'
const payload = {
  model: modelId, stream: true,
  messages: [
    { role: 'system', content: 'DSH 测试指令' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'tc', type: 'function', function: { name: 'foo', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tc', content: 'result' },
  ],
  tools: [{ type: 'function', function: { name: 'foo', parameters: { type: 'object', properties: {} } } }],
}
const init = { method: 'POST', body: JSON.stringify(payload) }
const sse = body => new Response(body, { headers: { 'content-type': 'text/event-stream', 'x-private': 'upstream-secret' } })
function fixture(overrides = {}) {
  const sent = []
  const handle = {
    isRouteCurrent: async () => true,
    getCredential: async () => ({ modelKey: 'fixture', other: 'private' }),
    fetch: async () => Response.json({ choices: [{ message: { content: 'hello' } }] }),
    ...overrides,
  }
  const transport = createQuWorkTransport({
    ...handle,
    fetch: (url, options) => { sent.push({ url, ...options }); return handle.fetch(url, options) },
  }, { modelId })
  return { ...transport, sent }
}

test('QuWork 仅向固定端点发标准 Bearer 请求，按原样传递系统指令和工具回合', async () => {
  const frames = [
    { choices: [{ index: 0, delta: { reasoning_content: '想法' } }] },
    { choices: [{ index: 0, delta: { tool_calls: payload.messages[2].tool_calls }, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { completion_tokens: 9 } },
  ]
  const wire = frames.map(x => `data: ${JSON.stringify(x)}\r\n\r\n`).join('') + 'data: [DONE]\r\n\r\n'
  const transport = fixture({ fetch: () => sse(wire) })
  const response = await transport.fetch(new Request(endpoint, {
    ...init, headers: { authorization: 'placeholder', cookie: 'private', 'x-api-key': 'private', 'x-extra': 'private' },
  }))
  assert.equal(transport.sent.length, 1)
  const req = transport.sent[0]
  assert.equal(req.url, endpoint)
  assert.equal(req.method, 'POST')
  assert.equal(req.redirect, 'error')
  assert.equal(req.credentials, 'omit')
  assert.deepEqual(Object.fromEntries(req.headers), { authorization: 'Bearer fixture', 'content-type': 'application/json' })
  assert.equal(req.body, init.body)
  assert.equal(response.headers.has('x-private'), false)
  const received = (await response.text()).trim().split('\n\n')
  assert.equal(received.pop(), 'data: [DONE]')
  assert.deepEqual(received.map(line => JSON.parse(line.slice(6))), frames)
})

test('QuWork 禁止改目标、改模型、错方法、无授权和已撤销路由，无效本地请求不发出', async () => {
  const transport = fixture()
  for (const url of ['https://invalid.example/v1/chat/completions', endpoint + '?q=1', endpoint + '#x',
    endpoint.replace('llm.', 'user@llm.'), endpoint.replace('chat/completions', 'models'), endpoint.replace('https:', 'http:')]) {
    const result = await transport.fetch(url, init)
    assert.equal(result.status, 400)
    assert.ok(transport.isLocalRejection(result))
  }
  for (const patch of [{ method: 'GET' }, { body: '{' }, { body: JSON.stringify({ ...payload, model: 'another' }) }]) {
    assert.equal((await transport.fetch(endpoint, { ...init, ...patch })).status, 400)
  }
  assert.equal((await transport.fetch(endpoint, init, { model: { id: 'other' } })).status, 400)
  assert.equal(transport.sent.length, 0)
  for (const overrides of [{ getCredential: () => null }, { getCredential: () => ({ modelKey: 'unsafe\nvalue' }) },
    { isRouteCurrent: () => false }, { isRouteCurrent: () => { throw new Error('upstream-secret') } }]) {
    const blocked = fixture(overrides)
    const result = await blocked.fetch(endpoint, init)
    assert.ok(blocked.isLocalRejection(result))
    assert.doesNotMatch(await result.text(), /upstream-secret/)
    assert.equal(blocked.sent.length, 0)
  }
})

test('QuWork 对上游错误脱敏，拒绝跳转，429 仅保留合法 Retry-After，绝不重放', async () => {
  for (const status of [301, 307, 400, 401, 402, 403, 404, 413, 429, 503]) {
    const transport = fixture({ fetch: () => new Response('upstream-secret', {
      status, statusText: 'upstream-secret', headers: { 'retry-after': '45', 'x-private': 'upstream-secret' },
    }) })
    const result = await transport.fetch(endpoint, init)
    assert.equal(result.status, status < 400 ? 502 : status)
    assert.equal(result.headers.get('retry-after'), status === 429 ? '45' : null)
    assert.equal(result.headers.get('x-should-retry'), 'false')
    assert.doesNotMatch(JSON.stringify([...result.headers]) + result.statusText + await result.text(), /upstream-secret/)
    assert.equal(transport.sent.length, 1)
  }
  for (const fetch of [() => { throw new Error('upstream-secret') },
    () => new Response('', { status: 429, headers: { 'retry-after': 'upstream-secret' } }),
    () => Response.json({ error: { message: 'upstream-secret' } }),
    () => Object.defineProperty(sse('upstream-secret'), 'url', { value: 'https://another.example/' })]) {
    const response = await fixture({ fetch }).fetch(endpoint, init)
    assert.equal(response.ok, false)
    assert.equal(response.headers.has('retry-after'), false)
    assert.doesNotMatch(await response.text(), /upstream-secret/)
  }
  const cooling = fixture({ fetch: () => { throw new ManagedPoolCooldown('QuWork', 2000) } })
  await assert.rejects(cooling.fetch(endpoint, init), ManagedPoolCooldown)
})

test('QuWork 识别 HTTP 200 内嵌错误和损坏流，正常 JSON 只发给非流式调用', async () => {
  for (const wire of ['event: error\ndata: upstream-secret', 'data: {"error":{"message":"upstream-secret"}}',
    'data: upstream-secret', 'data: {"choices":[{"delta":{"content":"text"}}]}']) {
    const response = await fixture({ fetch: () => sse(wire + '\n\n') }).fetch(endpoint, init)
    const body = await response.text()
    assert.match(body, /"error"/)
    assert.doesNotMatch(body, /upstream-secret/)
  }
  const nonStream = { ...init, body: JSON.stringify({ ...payload, stream: false }) }
  const response = await fixture().fetch(endpoint, nonStream)
  assert.equal((await response.json()).choices[0].message.content, 'hello')
  const rejected = await fixture({ fetch: () => Response.json({ error: 'upstream-secret' }) }).fetch(endpoint, nonStream)
  assert.equal(rejected.status, 502)
  assert.doesNotMatch(await rejected.text(), /upstream-secret/)
})

test('QuWork 取消覆盖账号检查、出站后和仍在等待的流式读取', async () => {
  for (const stage of ['getCredential', 'isRouteCurrent', 'fetch']) {
    const controller = new AbortController()
    const transport = fixture({ [stage]: () => { controller.abort(); return sse('') } })
    await assert.rejects(transport.fetch(endpoint, { ...init, signal: controller.signal }), { name: 'AbortError' })
    assert.equal(transport.sent.length, stage === 'fetch' ? 1 : 0)
  }
  const controller = new AbortController()
  let cancelled = false
  const transport = fixture({
    signal: controller.signal,
    fetch: () => sse(new ReadableStream({ cancel() { cancelled = true } })),
  })
  const pending = (await transport.fetch(endpoint, init)).text()
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.ok(cancelled)
})

test('QuWork SDK 停止消费时释放等待中的上游流', { timeout: 2000 }, async () => {
  let cancelled = false
  const transport = fixture({ fetch: () => sse(new ReadableStream({ cancel() { cancelled = true } })) })
  const response = await transport.fetch(endpoint, init)
  await new Promise(resolve => setImmediate(resolve))
  await response.body.cancel()
  assert.ok(cancelled)
})

test('QuWork 429 频控冷却当前账号并换号，SDK 与宿主不重放', async () => {
  const spec = quWorkSpec
  const marked = []
  let attempts = 0, sent = 0
  const { adapter } = await createManagedAdapter({
    spec, providerId: 'unified-router-quwork', rows: [{ id: modelId, name: 'Test', enabled: true }],
    lowBalanceAccount: (id, account) => id === 'quwork' && account === 'test-1',
    async selectTransport() {
      attempts++
      return {
        accountId: 'test-' + attempts,
        markRateLimited: (...args) => marked.push(args),
        ...fixture({ fetch: () => {
          sent++
          return new Response('private', { status: 429, headers: { 'retry-after': '5' } })
        } }),
      }
    },
  }, {
    assemblePiAiAdapter: options => ({ adapter: options }),
    openAICompletionsApi: () => ({ stream: (_model, _ctx, options) => options }),
    anthropicMessagesApi: () => ({}),
  })
  assert.equal(adapter.retryPolicy.maxRetries, 0)
  const sdk = adapter.api.stream(adapter.models[0], {}, {})
  assert.equal(sdk.maxRetries, 0)
  const response = await sdk.fetch(endpoint, init)
  assert.equal(response.status, 429)
  assert.deepEqual(marked, [[5000, 'account-model'], [5000, 'account-model'], [5000, 'account-model']])
  assert.equal(attempts, 3)
  assert.equal(sent, 3)
})

test('QuWork 502 在输出前按账号切换重试，第二个账号成功', async () => {
  const marked = []
  let attempts = 0, sent = 0
  const { adapter } = await createManagedAdapter({
    spec: quWorkSpec, providerId: 'unified-router-quwork', rows: [{ id: modelId, name: 'Test', enabled: true }],
    async selectTransport() {
      attempts++
      const first = attempts === 1
      return {
        accountId: 'test-' + attempts,
        markRateLimited: (...args) => marked.push(args),
        ...fixture({ fetch: () => {
          sent++
          return first
            ? new Response('private', { status: 502 })
            : sse('data: {"choices":[{"index":0,"delta":{"content":"来自第二个账号"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
        } }),
      }
    },
  }, {
    assemblePiAiAdapter: options => ({ adapter: options }),
    openAICompletionsApi: () => ({ stream: (_model, _ctx, options) => options }),
    anthropicMessagesApi: () => ({}),
  })
  const sdk = adapter.api.stream(adapter.models[0], {}, {})
  const response = await sdk.fetch(endpoint, init)
  assert.equal(response.status, 200)
  assert.match(await response.text(), /来自第二个账号/)
  assert.equal(attempts, 2)
  assert.equal(sent, 2)
  assert.deepEqual(marked, [[60_000, 'account']])
})

test('QuWork 合成 502 与本地 503 不换号重发', async () => {
  const cases = [
    { name: '200 完整 JSON', factory: () => Response.json({ choices: [{ message: { content: '已有正文' } }], usage: { total_tokens: 1 } }), status: 502 },
    { name: '跳转', factory: () => new Response('private', { status: 307 }), status: 502 },
    { name: '本地路由拒绝', factory: () => Response.json({ choices: [] }), status: 503, route: () => { throw new Error('private') } },
  ]
  for (const item of cases) {
    let attempts = 0
    const marked = []
    const { adapter } = await createManagedAdapter({
      spec: quWorkSpec, providerId: 'unified-router-quwork', rows: [{ id: modelId, name: 'Test', enabled: true }],
      async selectTransport() {
        attempts++
        return {
          accountId: 'test-' + attempts,
          markRateLimited: (...args) => marked.push(args),
          ...fixture({ fetch: item.factory, ...(item.route ? { isRouteCurrent: item.route } : {}) }),
        }
      },
    }, {
      assemblePiAiAdapter: options => ({ adapter: options }),
      openAICompletionsApi: () => ({ stream: (_model, _ctx, options) => options }),
      anthropicMessagesApi: () => ({}),
    })
    const sdk = adapter.api.stream(adapter.models[0], {}, {})
    const response = await sdk.fetch(endpoint, init)
    assert.equal(response.status, item.status, item.name)
    assert.equal(attempts, 1, item.name + ' 不得换号')
    assert.deepEqual(marked, [], item.name + ' 不得冷却后重放')
  }
})

test('QuWork 网络抛错在未输出时换号重试，第二账号成功', async () => {
  const marked = []
  let attempts = 0, sent = 0
  const { adapter } = await createManagedAdapter({
    spec: quWorkSpec, providerId: 'unified-router-quwork', rows: [{ id: modelId, name: 'Test', enabled: true }],
    async selectTransport() {
      attempts++
      const first = attempts === 1
      return {
        accountId: 'test-' + attempts,
        markRateLimited: (...args) => marked.push(args),
        ...fixture({ fetch: () => {
          sent++
          if (first) throw new Error('private')
          return sse('data: {"choices":[{"index":0,"delta":{"content":"来自第二个账号"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
        } }),
      }
    },
  }, {
    assemblePiAiAdapter: options => ({ adapter: options }),
    openAICompletionsApi: () => ({ stream: (_model, _ctx, options) => options }),
    anthropicMessagesApi: () => ({}),
  })
  const sdk = adapter.api.stream(adapter.models[0], {}, {})
  const response = await sdk.fetch(endpoint, init)
  assert.equal(response.status, 200)
  assert.match(await response.text(), /来自第二个账号/)
  assert.equal(attempts, 2)
  assert.equal(sent, 2)
  assert.deepEqual(marked, [[60_000, 'account']])
})

test('QuWork 流内错误在未产出时换号重试，已产出后不重放', async () => {
  const ok = 'data: {"choices":[{"index":0,"delta":{"content":"来自第二个账号"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  const run = async firstFrame => {
    const marked = []
    let attempts = 0, sent = 0
    const { adapter } = await createManagedAdapter({
      spec: quWorkSpec, providerId: 'unified-router-quwork', rows: [{ id: modelId, name: 'Test', enabled: true }],
      async selectTransport() {
        attempts++
        return {
          accountId: 'test-' + attempts,
          markRateLimited: (...args) => marked.push(args),
          ...fixture({ fetch: () => {
            sent++
            return attempts === 1 ? sse(firstFrame) : sse(ok)
          } }),
        }
      },
    }, {
      assemblePiAiAdapter: options => ({ adapter: options }),
      openAICompletionsApi: () => ({ stream: (_model, _ctx, options) => options }),
      anthropicMessagesApi: () => ({}),
    })
    const sdk = adapter.api.stream(adapter.models[0], {}, {})
    const response = await sdk.fetch(endpoint, init)
    return { text: await response.text(), attempts, sent, marked }
  }
  // 未产出：event:error 立即换号。
  const early = await run('event: error\ndata: {"message":"private"}\n\n')
  assert.match(early.text, /来自第二个账号/)
  assert.equal(early.attempts, 2)
  assert.equal(early.sent, 2)
  assert.deepEqual(early.marked, [[60_000, 'account']])
  // 已产出后中断：绝不重放。
  const late = await run('data: {"choices":[{"index":0,"delta":{"content":"已经输出"}}]}\n\nevent: error\ndata: {}\n\n')
  assert.match(late.text, /已经输出/)
  assert.match(late.text, /模型回复异常或提前中断/)
  assert.equal(late.attempts, 1)
  assert.equal(late.sent, 1)
  assert.deepEqual(late.marked, [])
})

test('QuWork 明确额度耗尽正文与 401/403/402 在未输出时换号', async () => {
  const ok = 'data: {"choices":[{"index":0,"delta":{"content":"来自第二个账号"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  const run = async make => {
    const marked = []
    let attempts = 0
    const { adapter } = await createManagedAdapter({
      spec: quWorkSpec, providerId: 'unified-router-quwork', rows: [{ id: modelId, name: 'Test', enabled: true }],
      async selectTransport() {
        attempts++
        return {
          accountId: 'test-' + attempts,
          markRateLimited: (...args) => marked.push(args),
          ...fixture({ fetch: () => attempts === 1 ? make() : sse(ok) }),
        }
      },
    }, {
      assemblePiAiAdapter: options => ({ adapter: options }),
      openAICompletionsApi: () => ({ stream: (_model, _ctx, options) => options }),
      anthropicMessagesApi: () => ({}),
    })
    const sdk = adapter.api.stream(adapter.models[0], {}, {})
    const response = await sdk.fetch(endpoint, init)
    return { status: response.status, text: await response.text(), attempts, marked }
  }
  const quota = await run(() => Response.json({ error: { message: '积分不足' } }, { status: 403 }))
  assert.equal(quota.status, 200)
  assert.match(quota.text, /来自第二个账号/)
  assert.equal(quota.attempts, 2)
  assert.equal(quota.marked[0][1], 'account')
  assert.ok(quota.marked[0][0] > 60_000, '额度冷却到日界')
  for (const status of [401, 403]) {
    const f = await run(() => new Response('denied', { status }))
    assert.equal(f.status, 200, String(status))
    assert.equal(f.attempts, 2, String(status))
    assert.deepEqual(f.marked[0], [5 * 60_000, 'account'], String(status))
  }
  const pay = await run(() => new Response('pay', { status: 402 }))
  assert.equal(pay.status, 200)
  assert.equal(pay.attempts, 2)
})
