// 隔离 DSH 的消息/工具回放。签名模块在构建时排除；不读取凭据、启动 CLI 或访问上游。
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { existsSync } = require('node:fs')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { compileFunction } = require('node:vm')
const { build } = require('esbuild')

const root = resolve(__dirname, '../..')
const installed = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const { Context } = installed('@deepseek-ai/cordis')
const { LlmRuntime, BlockAssembler, createSystemMessage, createToolResultMessage } = installed('@deepseek-ai/dsh-llm')
const forbidden = () => { throw new Error('回放不允许真实传输、签名或续期') }

async function workspaceAdapter() {
  const output = await build({
    stdin: { contents: "export { registerQoderLlm } from './vendor/channel-pack/src/qoder-adapter.ts'; export { QODER_CN } from './vendor/channel-pack/src/qoder-product.ts'", resolveDir: root },
    bundle: true, write: false, platform: 'node', format: 'cjs', external: ['@deepseek-ai/*'],
    plugins: [{ name: 'exclude-signer', setup(b) {
      b.onResolve({ filter: /^\.\/qoder-wasm\.js$/ }, () => ({ path: 'no-signer', namespace: 'replay' }))
      b.onLoad({ filter: /.*/, namespace: 'replay' }, () => ({ contents: 'export const QoderEncryptedInfer = { create() { throw Error("signer is not part of replay") } }' }))
    } }],
  })
  const mod = { exports: {} }
  compileFunction(output.outputFiles[0].text, ['module', 'exports', 'require'])(mod, mod.exports, installed)
  return mod.exports
}

const tool = { name: 'read_fixture', description: 'Return one in-memory test value', parameters: { type: 'object', properties: {} } }
const route = { provider: 'qodercn', model: 'qfmodel' }, callId = 'call-fixture', system = 'You are DeepSeek, an interactive agent.'
const text = value => [{ type: 'text', text: value }]
const framed = (delta, finish_reason) => new Response('data: ' + JSON.stringify({ body: JSON.stringify({
  choices: [{ index: 0, delta, finish_reason }],
}) }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })

async function readTurn(llm, messages, signal) {
  const call = await llm.prepareCall(route, signal), out = new BlockAssembler(), finishes = []
  for await (const chunk of call.stream({ ...call.config, messages, tools: [tool], signal })) {
    assert.equal(finishes.length, 0, '终帧之后不得再有输出'); out.push(chunk)
    if (chunk.type === 'finish') finishes.push(chunk.reason.kind)
  }
  assert.equal(finishes.length, 1, '不能以空流或默认 stop 当作成功')
  return out
}

async function main() {
  const { QODER_CN, registerQoderLlm } = await workspaceAdapter()
  const stateDir = join(tmpdir(), 'qodercn-replay-' + randomUUID())
  process.env.DSH_CHANNEL_PACK_STATE_DIR = stateDir
  globalThis.fetch = forbidden
  const ctx = new Context(), pending = Promise.withResolvers(), cancelled = Promise.withResolvers()
  const token = randomUUID(), fixtureUrl = 'https://offline.invalid/fixture'
  let prepared, n = 0
  try {
    await ctx.plugin(LlmRuntime)
    registerQoderLlm(ctx, { product: QODER_CN, refresh: forbidden, runQoderCli: forbidden,
      resolveCredential: async () => ({ uid: 'fixture', access_token: 'fixture', machine_id: 'fixture' }),
      createEncryptedInfer: async () => ({ dispose() {}, prepareInfer(input) {
        prepared = input
        return { url: fixtureUrl, headers: {}, body: '' }
      } }),
      async fetchImpl(url) {
        assert.equal(url, fixtureUrl); assert.equal(prepared.modelKey, route.model)
        assert.deepEqual(prepared.history.filter(m => m.role === 'system').map(m => m.content), [system])
        assert.ok(prepared.systemText === undefined || prepared.systemText === system)
        assert.deepEqual(prepared.tools.map(t => t.function), [tool])
        if (++n === 1) return framed({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: tool.name, arguments: '{}' } }] }, 'tool_calls')
        if (n === 2) {
          const a = prepared.history.find(m => m.role === 'assistant'), t = prepared.history.find(m => m.role === 'tool')
          assert.equal(a.tool_calls[0].id, t.tool_call_id); assert.equal(t.content, token)
          return framed({ content: t.content }, 'stop')
        }
        assert.equal(n, 3)
        return new Response(new ReadableStream({ pull() { pending.resolve() }, cancel() { cancelled.resolve() } }))
      },
    })
    const messages = [createSystemMessage(system), { role: 'user', content: text('Read the test fixture.') }]
    const first = await readTurn(ctx.llm, messages); assert.equal(first.finish.kind, 'tool-calls')
    const [invocation] = first.blocks(); assert.deepEqual([invocation.type, invocation.id, invocation.name, invocation.arguments], ['tool-call', callId, tool.name, '{}'])
    const result = createToolResultMessage({ callId: invocation.id, content: text(token), isError: false })
    const second = await readTurn(ctx.llm, [...messages, first.message(route), result]); assert.equal(second.finish.kind, 'stop')
    assert.deepEqual(second.blocks(), text(token))
    const ctl = new AbortController(), third = readTurn(ctx.llm, messages, ctl.signal)
    await pending.promise; await new Promise(resolve => setImmediate(resolve)); ctl.abort()
    assert.equal((await third).finish.kind, 'aborted'); await cancelled.promise
    assert.equal(n, 3); assert.equal(existsSync(stateDir), false)
    console.log(JSON.stringify({ dshLlm: installed('@deepseek-ai/dsh-llm/package.json').version,
      source: 'memory-fixtures', upstreamRequests: 0, sameToolCall: true, systemUnchanged: true, finishes: ['tool-calls', 'stop', 'aborted'] }))
  } finally { await ctx.fiber.dispose() }
}

const watchdog = setTimeout(() => { console.error('本地回放未在时限内结束'); process.exit(1) }, 6000)
main().catch(err => { console.error(err); process.exitCode = 1 }).finally(() => clearTimeout(watchdog))
