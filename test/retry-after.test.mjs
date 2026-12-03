import test from 'node:test'
import assert from 'node:assert/strict'
import { createManagedAdapter } from '../lib/managed-llm.js'
import { detectApiKeyRateLimit } from '../lib/apikey-quota.js'

const now = Date.UTC(2026, 1, 1, 1)
const samples = [
  [new Date(now + 300_000).toUTCString(), 300_000], ['Sunday, 01-Feb-26 01:05:00 GMT', 300_000],
  ['Sun Feb  1 01:05:00 2026', 300_000], ['120', 120_000], ['0.25', 250],
  ['0', 0], [new Date(now - 300_000).toUTCString(), 0], [null, undefined], ['', undefined],
  ['-1', undefined], ['not a date', undefined], ['9'.repeat(400), undefined],
]

// 注入宿主协议和唯一传输：只观察一次 429，验证的是冷却标记，不发送/重试请求。
test('自管原生适配器尊重 Retry-After 的日期、零和秒数，只有无效/缺失才估算', async t => {
  t.mock.method(Date, 'now', () => now)
  let response, marked
  const { adapter } = await createManagedAdapter({ spec: { id: 'fixture', title: 'Fixture', retryRateLimited: false },
    rows: [{ id: 'm', enabled: true }], selectTransport: () => ({ accountId: 'fixture',
      fetch: () => response, markRateLimited(ms) { marked = ms } }) }, {
    assemblePiAiAdapter: ({ api, models }) => ({ adapter: { api, model: models[0] } }),
    openAICompletionsApi: () => ({ stream: (_m, _ctx, opts) => opts.fetch() }), anthropicMessagesApi: () => ({}),
  })
  for (const [header, expected] of samples) {
    response = new Response(null, { status: 429, headers: header === null ? {} : { 'Retry-After': header } })
    marked = undefined
    assert.equal(await adapter.api.stream(adapter.model, {}, {}), response)
    assert.equal(marked, expected ?? 60_000, `Retry-After: ${header}`)
  }
})

test('API Key 的限流倒计时区分上游已指定时间和本地估算', async () => {
  for (const [header, expected] of samples) {
    const response = new Response(null, { status: 429, headers: header === null ? {} : { 'Retry-After': header } })
    assert.deepEqual(await detectApiKeyRateLimit({ rateLimit: {} }, response, now), {
      reason: 'unknown', until: now + (expected ?? 60_000), estimated: expected === undefined,
    }, `Retry-After: ${header}`)
  }
})
