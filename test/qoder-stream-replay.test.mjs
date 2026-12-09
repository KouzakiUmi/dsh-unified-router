import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const hooks = registerHooks({ resolve(id, context, next) {
  return id.startsWith('@deepseek-ai/') ? { url: new URL('./kernel.mjs', import.meta.url).href, shortCircuit: true } : next(id, context)
} })
test.after(() => hooks.deregister())
const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL('../vendor/channel-pack/src/qoder-adapter.ts', import.meta.url))],
  bundle: true, write: false, platform: 'node', format: 'esm', external: ['@deepseek-ai/*'] })
const { QoderAdapter } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)

const sse = (...inner) => new Response(inner.map(body => `data: ${JSON.stringify({ body })}\n\n`).join(''))
const text = { choices: [{ delta: { content: '开头' } }] }
const tool = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-test', function: { name: 'fixture', arguments: '{' } }] } }] }

for (const [code, publicCode] of [[110, 'QUOTA_EXCEEDED'], [429, 'RATE_LIMIT']]) {
  for (const [kind, progress] of [['首片前', null], ['正文', text], ['工具参数', tool]]) {
    test(`Qoder ${code} SSE 拒单 · ${kind}`, async () => {
      const sends = [], picks = [], marks = [], delivered = []
      const account = id => ({ id, credentialRef: `TEST_${id}` })
      const credential = id => ({ uid: id, access_token: `test-${id}`,
        [Symbol.for('dsh-unified-router/account-credential-context')]: { accountId: id, credentialRef: `TEST_${id}`, generation: 7 } })
      const adapter = new QoderAdapter({ product: { id: 'qodercn', fallbackModels: [], clientMetadata: {} },
        resolveCredential: async () => credential('A'),
        createEncryptedInfer: async ({ user }) => ({ prepareInfer: () => ({ url: 'https://fixture.invalid', headers: {}, body: user.uid }), dispose() {} }),
        fetchImpl: async (_url, init) => {
          sends.push(init.body)
          return init.body === 'A' ? sse(...(progress ? [progress] : []), { code, message: 'fixture refusal' }) : sse(text, '[DONE]')
        },
        accountPool: { isAccountCredentialLeaseCurrent: () => true, updateModelRateLimit: async (...args) => marks.push(args),
          getAvailableAccount: async (_p, _m, tried) => { picks.push([...tried]); return { entry: account('B'), credential: credential('B') } } },
      })
      const collect = async () => { for await (const chunk of adapter.stream({ model: 'fixture', messages: [] })) delivered.push(chunk) }
      if (!progress) {
        await collect()
        assert.deepEqual(sends, ['A', 'B']); assert.deepEqual(picks, [['A']]); assert.equal(marks.length, 1)
        assert.deepEqual(delivered.filter(c => c.type === 'text-delta').map(c => c.text), ['开头'])
      } else {
        await assert.rejects(collect(), { code: publicCode })
        assert.deepEqual(sends, ['A']); assert.deepEqual(picks, [])
        assert.deepEqual(delivered.map(c => c.type), ['block-start', kind === '正文' ? 'text-delta' : 'tool-call-delta'])
      }
    })
  }
}
