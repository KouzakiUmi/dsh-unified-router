import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const kernel = new URL('./kernel.mjs', import.meta.url).href
const hooks = registerHooks({
  resolve(id, context, next) {
    return id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, context)
  },
})
const entry = new URL('../vendor/channel-pack/src/trae-billing.ts', import.meta.url)
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
  platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'],
})
const { fetchTraeAgentTaskBilling } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)
const credential = { access_token: 'fixture-token' }

test('Agent 任务商业记录解析 input/output/cache/credits', async () => {
  const calls = []
  const record = await fetchTraeAgentTaskBilling(credential, 'session-1', {
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init })
      return Response.json({ data: { user_usage_group_by_session: {
        extra_info: { input_token: 100, output_token: 20, cache_read_token: 80 },
        credits_by_source: { model: 0.04, tool: 0.01 },
      } } })
    },
  })
  assert.deepEqual(record, { input: 100, output: 20, cacheRead: 80, credits: 0.05 })
  assert.equal(calls.length, 1)
  assert.match(calls[0].url, /\/api\/v1\/commercial\/get_session_usage$/)
  assert.equal(calls[0].init.headers.authorization, 'Cloud-IDE-JWT fixture-token')
  assert.deepEqual(JSON.parse(calls[0].init.body), { session_id: 'session-1' })
})

test('空记录在等待窗口内补读，4xx 不重试', async () => {
  let calls = 0
  const record = await fetchTraeAgentTaskBilling(credential, 'session-2', {
    waitMs: 500,
    fetchImpl: async () => {
      calls++
      return calls === 1
        ? Response.json({ data: { user_usage_group_by_session: { extra_info: {} } } })
        : Response.json({ data: { user_usage_group_by_session: { extra_info: { input_token: 5, cache_read_token: 4 } } } })
    },
  })
  assert.deepEqual(record, { input: 5, cacheRead: 4 })
  assert.equal(calls, 2)
  let refused = 0
  assert.equal(await fetchTraeAgentTaskBilling(credential, 'session-3', {
    fetchImpl: async () => { refused++; return new Response(null, { status: 400 }) },
  }), null)
  assert.equal(refused, 1)
})

test.after(() => hooks.deregister())
