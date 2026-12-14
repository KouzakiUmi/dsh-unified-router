// 真实 WorkBuddy 适配器的出站接线：本次请求的**真实模型**必须交给 `getFetch`，
// 否则选号（低余额排后、同模型 429 避让）只能按目录来源账号或上一次请求的模型猜。
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

const peers = new URL('./workbuddy-fetch-peers.mjs', import.meta.url).href
const external = new Set(['@earendil-works/pi-ai', '@earendil-works/pi-ai/api/openai-completions.lazy',
  '@earendil-works/pi-ai/api/anthropic-messages.lazy', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-llm-pi-ai'])

test('适配器把本次出站的真实模型交给 getFetch，并按该账号的 transport 发请求', async () => {
  const hooks = registerHooks({ resolve: (id, _ctx, next) => external.has(id) ? { url: peers, shortCircuit: true } : next(id, _ctx) })
  let createWorkBuddyAdapter
  try { ({ createWorkBuddyAdapter } = await import('../lib/workbuddy-llm.js')) } finally { hooks.deregister() }
  const asked = []
  const sent = []
  const { adapter } = createWorkBuddyAdapter({
    providerId: 'workbuddy', endpoint: 'https://example.invalid', sessionHeader: 'X-Session-Id',
    catalog: [
      { id: 'hy4std', name: 'HY4 Std', enabled: true },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', enabled: true },
    ],
    getFetch: async modelId => {
      asked.push(modelId)
      return async (input, init) => {
        sent.push({ url: String(input), body: JSON.parse(String(init.body)), session: init.headers.get('X-Session-Id') })
        return new Response('{"ok":true}', { status: 200 })
      }
    },
  })
  for (const model of ['hy4std', 'deepseek-v4.1-flash']) {
    const chunks = await Array.fromAsync(adapter.stream({
      provider: 'workbuddy', model, sessionId: `s-${model}`, messages: [{ role: 'user', content: '你好' }],
    }))
    assert.deepEqual(chunks.map(chunk => chunk.status), [200])
  }
  assert.deepEqual(asked, ['hy4std', 'deepseek-v4.1-flash'], '每次出站都带本次的真实模型，不是目录来源或上一次请求的模型')
  assert.deepEqual(sent.map(row => row.body.model), ['hy4std', 'deepseek-v4.1-flash'])
  assert.deepEqual(sent.map(row => row.session), ['s-hy4std', 's-deepseek-v4.1-flash'])
  // 会话头由请求上下文提供，模型与账号选号互不干扰。
  assert.match(sent[0].url, /^https:\/\/example\.invalid\/v2\/chat\/completions$/)
})
