import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join, dirname, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { runMiniMaxModel, streamMiniMaxTurn } from '../lib/managed-providers/minimax-code-runtime.js'

const flash = 'MiniMax-M3.1-Flash', m4 = 'MiniMax-M4', base = 'https://agent.minimaxi.com/mavis/api/v1/llm'
const SECRET = 'private-error-body-and-account-data'
const usage = { input: 13, output: 5, cacheRead: 3, cacheWrite: 1 }
const message = (model, content, stopReason) => ({ role: 'assistant', model, content, stopReason, usage: { ...usage, cost: SECRET }, private: SECRET })
const finish = (id, content = [], reason = 'stop') => ({ type: 'done', reason, message: message(id, content, reason) })
const conversation = () => ({ systemPrompt: 'Only answer the question.', messages: [
  { role: 'user', content: 'Find one item.', timestamp: 1 },
  { role: 'assistant', content: [{ type: 'toolCall', id: 'earlier', name: 'find', arguments: { n: 1 } }],
    model: flash, api: 'openai-completions', provider: 'dsh', timestamp: 2, stopReason: 'toolUse', usage },
  { role: 'toolResult', toolCallId: 'earlier', toolName: 'find', isError: false, content: [{ type: 'text', text: 'one' }], timestamp: 3 },
], tools: [{ name: 'find', description: 'Look in the DSH session.', parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] } }] })

function fixture({ modelId = flash, window = 512_000, sdk, resolve, source = 'token_plan', account, rows } = {}) {
  const events = [], counts = { authorize: 0, send: 0, resolve: 0, quota: 0 }
  const signal = new AbortController(), context = conversation()
  const input = { modelId, contextWindow: window, maxTokens: 200, context, signal: signal.signal,
    async authorize() { counts.authorize++; return true }, async onEvent(e) { events.push(e) } }
  const row = { providerId: 'minimax', modelId, providerKind: 'minimax-managed', enabled: true, maxOutputTokens: 128_000,
    contextWindowOptions: [modelId === m4 ? 400_000 : 512_000, 1_000_000] }
  const runtime = { adapter: { async listModels() { return rows?.(row) ?? [row] }, async getMiniMaxModelSource() { return source },
    async getAccountStatus(session, options) { assert.equal(session, undefined); assert.deepEqual(options, { includeMembership: false, requireManagedAuth: true });
      return { managedTokenPresent: true, modelSource: 'token-plan', authMode: 'managed-login', ...account } },
    getBalance() { counts.quota++; throw Error('unreachable') } },
    host: { apiHost: { modelResolver: { async resolveModel({ agentConfig, sessionId, turnId }) {
      counts.resolve++; assert.ok(sessionId && turnId && sessionId !== turnId)
      assert.deepEqual(agentConfig, { system_prompt: '', model: { provider: 'minimax', model_id: modelId, context_window: window }, tools: [], skills: [] })
      const native = { model: { id: modelId, provider: 'minimax', api: 'anthropic-messages', baseUrl: base, contextWindow: window, maxTokens: 128_000 },
        route: 'managed_token_plan', managedProvider: true, fetch() { throw Error('must not call HTTP ourselves') },
        async *streamFn(model, ctx, options) { counts.send++; assert.equal(ctx, context); assert.equal(model, native.model); assert.equal(native, options)
          assert.equal(options.signal instanceof AbortSignal, true); assert.equal(options.maxTokens, input.maxTokens); assert.equal(options.maxRetries, 0)
          if (sdk) yield* sdk({ model, ctx, options }); else { witness(options, modelId); yield finish(modelId) } },
      }
      // The bridge must never read/copy/serialize any private request options; the SDK owns them.
      for (const k of ['headers', 'apiKey', 'fileApiGatewayAuth']) Object.defineProperty(native, k, { enumerable: true, get() { throw Error(SECRET) } })
      resolve?.(native); return native
    } } } } }
  return { input, runtime, signal, events, counts, run: () => streamMiniMaxTurn(runtime, input) }
}

function witness(opts, id, incoming = id) {
  assert.equal(opts.onPayload({ model: id, irrelevant: SECRET }), undefined)
  opts.onProviderStreamEvent({ type: 'message_start', message: { model: incoming, private: SECRET } })
}
const code = suffix => ({ code: `MINIMAX_RUNTIME_${suffix}` })

test('only the four exact managed models/windows reach one SDK call, never an agent or quota lookup', async () => {
  for (const [modelId, window] of [[flash, 512_000], [flash, 1_000_000], [m4, 400_000], [m4, 1_000_000]]) {
    const f = fixture({ modelId, window }); await f.run()
    assert.deepEqual(f.counts, { authorize: 1, send: 1, resolve: 1, quota: 0 }); assert.deepEqual(f.events, [{ type: 'done', reason: 'stop', usage }])
  }
  for (const [modelId, window] of [['MiniMax-M3', 512_000], [flash, 524_288], [m4, 512_000], [m4, '1000000']]) {
    const f = fixture({ modelId, window }); await assert.rejects(f.run, code('MODEL')); assert.equal(f.counts.resolve + f.counts.send, 0)
  }
})

test('authenticate and verify exact current catalog, destination and resolved route before authorizing', async () => {
  for (const opts of [{ source: 'minimax_api_key' }, { account: { managedTokenPresent: false } }, { account: { authMode: 'api-key' } }]) {
    const f = fixture(opts); await assert.rejects(f.run, code('AUTH')); assert.equal(f.counts.resolve + f.counts.authorize + f.counts.send, 0)
  }
  for (const rows of [() => [], m => [m, m], m => [{ ...m, enabled: false }], m => [{ ...m, contextWindowOptions: [1_000_000] }],
    m => [{ ...m, providerKind: 'minimax-api-key' }], m => [{ ...m, maxOutputTokens: 1 }]]) {
    const f = fixture({ rows }); await assert.rejects(f.run, code('MODEL')); assert.equal(f.counts.authorize + f.counts.send, 0)
  }
  for (const resolve of [r => { r.route = 'token_plan' }, r => { r.managedProvider = false }, r => { r.model.id = m4 },
    r => { r.model.contextWindow = 1_000_000 }, r => { r.model.provider = 'different' }, r => { r.model.maxTokens = 20 },
    r => { r.model.baseUrl += '?redirect=168' }, r => { r.model.baseUrl = 'https://agent.minimaxi.com.evil.example/mavis/api/v1/llm' },
    r => { r.model.api = 'openai-completions' }, r => { delete r.fetch }, r => { delete r.streamFn }]) {
    const f = fixture({ resolve }); await assert.rejects(f.run, code('MODEL')); assert.equal(f.counts.authorize + f.counts.send, 0)
  }
})

test('await exactly one explicit approval and honor revocation/abort before invoking the SDK', async () => {
  for (const choice of [true, false, undefined, 'abort']) {
    const f = fixture(), ready = Promise.withResolvers(), go = Promise.withResolvers()
    f.input.authorize = async () => { f.counts.authorize++; ready.resolve(); return go.promise }
    const result = f.run(); await ready.promise; assert.equal(f.counts.send, 0); assert.equal(f.counts.authorize, 1)
    if (choice === 'abort') f.signal.abort(Error(SECRET))
    go.resolve(choice === 'abort' || choice)
    if (choice === true) { await result; assert.equal(f.counts.send, 1) }
    else { await assert.rejects(result, err => !err.message.includes(SECRET)); assert.equal(f.counts.send, 0); assert.deepEqual(f.events, []) }
  }
})

test('SDK selection must match on the outgoing payload and upstream message_start before any delta', async () => {
  for (const prove of [() => {}, opts => opts.onPayload({ model: m4 }), opts => opts.onPayload({ model: flash }),
    opts => opts.onProviderStreamEvent({ type: 'message_start', message: { model: flash } }), opts => witness(opts, flash, m4),
    opts => { witness(opts, flash); opts.onProviderStreamEvent({ type: 'message_start', message: { model: m4 } }) }]) {
    const f = fixture({ async *sdk({ options }) { prove(options); yield { type: 'text_delta', delta: 'must not escape' }; yield finish(flash) } })
    await assert.rejects(f.run, code('MODEL')); assert.deepEqual(f.events, [])
  }
})

test('only final declared calls and four public numbers cross; result/error/partial/opaque headers stay private', async () => {
  const f = fixture({ async *sdk({ options, ctx }) {
    witness(options, flash); assert.deepEqual(ctx, conversation())
    const partial = { private: SECRET }; yield { type: 'start', partial }
    yield { type: 'thinking_delta', delta: '想', partial }; yield { type: 'text_delta', delta: '答', partial }
    yield { type: 'toolcall_delta', contentIndex: 2, delta: '{"n":', partial }; yield { type: 'toolcall_delta', contentIndex: 2, delta: '2}', partial }
    const call = { type: 'toolCall', id: 'a', name: 'find', arguments: { n: 2 }, private: SECRET }
    yield { type: 'toolcall_end', contentIndex: 2, toolCall: call, partial }
    yield finish(flash, [{ type: 'thinking', thinking: '想', thinkingSignature: SECRET }, { type: 'text', text: '答' }, call], 'toolUse')
  } })
  await f.run(); assert.deepEqual(f.events, [{ type: 'thinking', delta: '想' }, { type: 'text', delta: '答' },
    { type: 'tool', id: 'a', name: 'find', arguments: { n: 2 } }, { type: 'done', reason: 'toolUse', usage }]); assert.equal(f.counts.send, 1)
})

test('withhold tools and done on undeclared/malformed/duplicate calls, interrupted stream or model substitution', async () => {
  const call = { type: 'toolCall', id: 'a', name: 'find', arguments: { n: 1 } }, complete = finish(flash, [call], 'toolUse')
  for (const frames of [[], [{ type: 'error', error: { message: SECRET } }], [{ type: 'raw', partial: SECRET }],
    [finish(m4, [call], 'toolUse')], [finish(flash, [{ ...call, name: 'bash' }], 'toolUse')], [finish(flash, [call, call], 'toolUse')],
    [finish(flash, [], 'toolUse')], [finish(flash, [{ ...call, arguments: [] }], 'toolUse')],
    [{ type: 'toolcall_delta', contentIndex: 0, delta: '{"n":1' }, complete], [{ type: 'toolcall_delta', contentIndex: 0, delta: '{"n":2}' }, complete],
    [complete, { type: 'error', error: { message: SECRET } }], [complete, complete]]) {
    const f = fixture({ async *sdk({ options }) { witness(options, flash); yield* frames } })
    await assert.rejects(f.run, err => !err.message.includes(SECRET)); assert.deepEqual(f.events, []); assert.equal(f.counts.send, 1)
  }
})

test('never classify error text as a status; actual SDK HTTP 401/429 are fixed reasons', async () => {
  for (const [status, result] of [[401, 'AUTH'], [429, 'LIMIT'], [500, 'FAILED'], ['401', 'FAILED']]) {
    const f = fixture({ async *sdk({ options }) { options.onProviderError({ message: `401 invalid token ${SECRET}`, status });
      yield { type: 'error', reason: 'error', error: { errorMessage: `quota exhausted ${SECRET}` } } } })
    await assert.rejects(f.run, e => e.code === `MINIMAX_RUNTIME_${result}` && !e.message.includes(SECRET)); assert.deepEqual(f.events, [])
  }
  const f = fixture({ async *sdk() { throw Error(`auth 401: ${SECRET}`) } }); await assert.rejects(f.run, code('FAILED'))
})

test('backpressure is awaited and SDK callbacks or images cannot be injected by the request', async () => {
  const ready = Promise.withResolvers(), release = Promise.withResolvers()
  let continued = false
  const f = fixture({ async *sdk({ options }) { witness(options, flash); yield { type: 'text_delta', delta: 'a' }; continued = true; yield finish(flash) } })
  f.input.onEvent = async e => { if (e.type === 'text') { ready.resolve(); await release.promise } }
  const result = f.run(); await ready.promise; assert.equal(continued, false); release.resolve(); await result; assert.equal(continued, true)
  for (const patch of [c => { c.onPayload = () => {} }, c => { c.tools[0].execute = () => {} }, c => { c.messages[0].content = [{ type: 'image', data: '' }] }]) {
    const g = fixture(); patch(g.input.context); await assert.rejects(g.run, code('FAILED')); assert.equal(g.counts.resolve + g.counts.send, 0)
  }
})

test('forged npm installation rejected by tree digest without loading its lifecycle or touching the profile', async () => {
  const tmp = tmpdir(), root = await mkdtemp(join(tmp, 'router-mcode-tampered-')), dir = join(root, '@minimax-ai', 'code')
  const envKeys = ['TMPDIR', 'MINIMAX_DATA_DIR', 'MAVIS_DATA_DIR', 'MAVIS_REGION'], env = envKeys.map(k => process.env[k])
  try {
    await mkdir(dir, { recursive: true }); const cliEntry = join(dir, 'cli.js')
    await writeFile(cliEntry, `throw Error('${SECRET}')`); await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@minimax-ai/code', version: '0.8.2' }))
    for (let i = 0; i < 649; i++) await writeFile(join(dir, `${i}.js`), '')
    Object.assign(process.env, { TMPDIR: root, MAVIS_DATA_DIR: root, MINIMAX_DATA_DIR: root, MAVIS_REGION: 'cn' })
    const f = fixture(); await assert.rejects(runMiniMaxModel({ ...f.input, cliEntry, dataDir: root, workspaceDir: root }), code('SETUP'))
    assert.equal(f.counts.authorize, 0); assert.deepEqual(f.events, [])
  } finally {
    envKeys.forEach((k, i) => { if (env[i] === undefined) delete process.env[k]; else process.env[k] = env[i] })
    assert.equal(dirname(root), tmp); assert.ok(basename(root).startsWith('router-mcode-tampered-')); await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})
