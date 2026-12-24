/**
 * 自管渠道共享重试策略回归（离线）：
 * 5xx、网络抛错/超时、401/403、402 与明确额度文案都应在未收到响应/未产出时
 * 冷却当前账号并换号；取消、不可重放请求、本地拒绝与最终拒绝不重试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createManagedAdapter } from '../lib/managed-llm.js'

const okSse = () => new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })

async function harness({ spec = {}, respond, accounts = ['a', 'b', 'c'] }) {
  let fetch
  const sends = [], marked = []
  const built = await createManagedAdapter({
    spec: { id: 'fixture-retry', title: '重试夹具', protocol: 'openai-completions', ...spec },
    rows: [{ id: 'm1', name: 'M1', enabled: true, contextWindow: 8000, maxOutputLength: 1000 }],
    providerId: 'fixture-retry',
    selectTransport: async (_m, _r, exclude) => {
      const id = accounts.find(item => !exclude?.has(item))
      if (!id) throw new Error('exhausted')
      return {
        accountId: id,
        markRateLimited(ms, scope) { marked.push([id, ms, scope]) },
        noteSuccess() {},
        async fetch() { sends.push(id); return respond(id, sends.length) },
      }
    },
  }, {
    assemblePiAiAdapter: ({ api }) => ({ adapter: { api } }),
    openAICompletionsApi: () => ({ stream: (_m, _c, opts) => { fetch = opts.fetch; return [] }, streamSimple: () => [] }),
    anthropicMessagesApi: () => ({}),
    openAIResponsesApi: null,
  })
  built.adapter.api.stream({ id: 'm1', api: 'openai-completions' }, {}, {})
  const request = (body = '{"model":"m1","messages":[]}', init = {}) =>
    fetch('https://fixture.invalid/v1/chat/completions', { method: 'POST', body, ...init })
  return { request, sends, marked }
}

test('5xx 冷却当前账号并换号', async () => {
  const f = await harness({ respond: id => id === 'a' ? new Response('err', { status: 503 }) : okSse() })
  const response = await f.request()
  assert.equal(response.status, 200)
  assert.deepEqual(f.sends, ['a', 'b'])
  assert.deepEqual(f.marked, [['a', 60_000, 'account']])
})

test('网络抛错冷却当前账号并换号；全部网络失败后抛出错误', async () => {
  const f = await harness({
    respond: id => { if (id === 'a') throw new TypeError('fetch failed'); return okSse() },
  })
  const response = await f.request()
  assert.equal(response.status, 200)
  assert.deepEqual(f.sends, ['a', 'b'])
  assert.deepEqual(f.marked, [['a', 60_000, 'account']])

  const all = await harness({ accounts: ['a', 'b'], respond: () => { throw new TypeError('fetch failed') } })
  await assert.rejects(all.request(), /fetch failed/)
  assert.deepEqual(all.sends, ['a', 'b'])
  assert.deepEqual(all.marked, [['a', 60_000, 'account'], ['b', 60_000, 'account']])
})

test('401/403 冷却 5 分钟后换号；402 与明确额度文案按额度冷却换号', async () => {
  for (const status of [401, 403]) {
    const f = await harness({ respond: id => id === 'a' ? new Response('denied', { status }) : okSse() })
    const response = await f.request()
    assert.equal(response.status, 200, String(status))
    assert.deepEqual(f.sends, ['a', 'b'], String(status))
    assert.deepEqual(f.marked, [['a', 5 * 60_000, 'account']], String(status))
  }
  const payment = await harness({ respond: id => id === 'a' ? new Response('pay', { status: 402 }) : okSse() })
  assert.equal((await payment.request()).status, 200)
  assert.deepEqual(payment.sends, ['a', 'b'])
  assert.equal(payment.marked.length, 1)
  assert.equal(payment.marked[0][0], 'a')
  assert.equal(payment.marked[0][2], 'account')
  assert.ok(payment.marked[0][1] > 60_000 && payment.marked[0][1] <= 86_400_000, '额度冷却到日界或 Retry-After')

  const textual = await harness({
    respond: id => id === 'a' ? Response.json({ error: { message: '积分不足，请充值后重试' } }, { status: 400 }) : okSse(),
  })
  assert.equal((await textual.request()).status, 200)
  assert.deepEqual(textual.sends, ['a', 'b'])
  assert.equal(textual.marked[0][2], 'account')

  // 普通 400 不是额度拒单：不换号、不冷却。
  const plain = await harness({ respond: () => new Response('{"error":{"message":"参数错误"}}', { status: 400 }) })
  assert.equal((await plain.request()).status, 400)
  assert.deepEqual(plain.sends, ['a'])
  assert.deepEqual(plain.marked, [])
})

test('retryRateLimited:false 只禁止 429 换号，5xx/网络/鉴权仍可换号', async () => {
  const spec = { retryRateLimited: false }
  const limited = await harness({ spec, respond: () => new Response('slow', { status: 429, headers: { 'retry-after': '5' } }) })
  assert.equal((await limited.request()).status, 429)
  assert.deepEqual(limited.sends, ['a'], '禁止 429 换号')
  assert.deepEqual(limited.marked, [['a', 5000, 'account-model']])

  const server = await harness({ spec, respond: id => id === 'a' ? new Response('err', { status: 502 }) : okSse() })
  assert.equal((await server.request()).status, 200)
  assert.deepEqual(server.sends, ['a', 'b'])

  const auth = await harness({ spec, respond: id => id === 'a' ? new Response('denied', { status: 401 }) : okSse() })
  assert.equal((await auth.request()).status, 200)
  assert.deepEqual(auth.sends, ['a', 'b'])

  const network = await harness({ spec, respond: id => { if (id === 'a') throw new TypeError('fetch failed'); return okSse() } })
  assert.equal((await network.request()).status, 200)
  assert.deepEqual(network.sends, ['a', 'b'])
})

test('取消与不可重放请求不因网络错误换号', async () => {
  const aborted = AbortSignal.abort()
  const cancelled = await harness({ respond: () => { throw new TypeError('fetch failed') } })
  await assert.rejects(cancelled.request(undefined, { signal: aborted }), { name: 'AbortError' })
  assert.deepEqual(cancelled.sends, [])

  const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"model":"m1"}')); controller.close() } })
  const streamed = await harness({ respond: () => { throw new TypeError('fetch failed') } })
  await assert.rejects(streamed.request(body), /fetch failed/)
  assert.deepEqual(streamed.sends, ['a'], '不可重放的流式 body 不换号重发')
})
