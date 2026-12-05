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
const entry = new URL('../vendor/channel-pack/src/trae-adapter.ts', import.meta.url)
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
  platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'],
})
const { TraeAdapter } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)

const adapter = new TraeAdapter({ fetchImpl: () => assert.fail('此用例不应发起请求') })
const frame = (event, data) => `event:${event}\ndata:${JSON.stringify(data)}\n\n`
const consume = events => Array.fromAsync(adapter.consumeSse(new Response(events), { model: 'fixture', messages: [] }))
const textOf = rows => rows.filter(row => row.type === 'block-end' && row.block.type === 'text')
  .map(row => row.block.text).join('')
const toolBlocks = rows => rows.filter(row => row.type === 'block-end' && row.block.type === 'tool-call')
  .map(row => row.block)
const finishOf = rows => rows.at(-1)?.reason

async function expectCut(events, text) {
  const rows = await consume(events)
  assert.equal(finishOf(rows)?.kind, 'max-tokens')
  assert.equal(textOf(rows), text)
}

test('TRAE 提前 EOF 保留已到达文本并报截断，真实 done 仍正常完成', async () => {
  await expectCut(frame('output', { response: 'partial answer' }), 'partial answer')
  const done = await consume(frame('output', { response: 'complete answer' })
    + frame('done', { finish_reason: 'stop' }))
  assert.equal(finishOf(done)?.kind, 'stop')
  assert.equal(textOf(done), 'complete answer')
})

test('TRAE EOF 尾帧解析：完整 residual done、裸 done 与截断 done 分开判定', async () => {
  const residualDone = await consume(frame('output', { response: 'complete answer' })
    + 'event: done\ndata: {"finish_reason":"stop"}')
  assert.equal(finishOf(residualDone)?.kind, 'stop')
  assert.equal(textOf(residualDone), 'complete answer')

  const bareDone = await consume(frame('output', { response: 'bare done answer' }) + 'event: done\n\n')
  assert.equal(finishOf(bareDone)?.kind, 'stop')

  await expectCut(frame('output', { response: 'cut before done json' })
    + 'event: done\ndata: {"finish_reason":"st', 'cut before done json')
  await expectCut(frame('output', { response: 'cut before bare done' }) + 'event: done', 'cut before bare done')
  await expectCut(frame('output', { response: 'cut before null done' }) + 'event: done\ndata: null', 'cut before null done')

  const metadataNull = await consume(frame('metadata', { conversation_id: 'fixture' }) + 'event: done\ndata: null')
  assert.equal(finishOf(metadataNull)?.kind, 'error')
  assert.equal(finishOf(metadataNull)?.failure?.code, 'EMPTY_RESPONSE')
})

test('TRAE 缺结尾空行的 output 尾帧仍解析，decoder flush 不丢多字节字符', async () => {
  await expectCut(frame('output', { response: 'hello ' }) + 'event: output\ndata: {"response":"tail"}', 'hello tail')

  const bytes = new TextEncoder().encode('event: output\ndata: {"response":"碎片"}')
  const splitAt = bytes.length - 3
  const rows = await Array.fromAsync(adapter.consumeSse(new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, splitAt))
      controller.enqueue(bytes.slice(splitAt))
      controller.close()
    },
  })), { model: 'fixture', messages: [] }))
  assert.equal(textOf(rows), '碎片')
  assert.equal(finishOf(rows)?.kind, 'max-tokens')
})

test('TRAE data:null 在 done/output/error 帧均不抛 TypeError', async () => {
  await expectCut(frame('output', { response: 'before null output' }) + 'event: output\ndata: null', 'before null output')
  const loneNull = await consume('event: output\ndata: null')
  assert.equal(finishOf(loneNull)?.kind, 'error')
  assert.equal(finishOf(loneNull)?.failure?.code, 'EMPTY_RESPONSE')
  const nullError = await consume('event: error\ndata: null')
  assert.equal(finishOf(nullError)?.kind, 'error')
  assert.equal(finishOf(nullError)?.failure?.code, 'EMPTY_RESPONSE')

  const framed = await consume(frame('output', { response: 'before framed null' })
    + frame('output', null) + frame('done', { finish_reason: 'stop' }))
  assert.equal(finishOf(framed)?.kind, 'stop')
  assert.equal(textOf(framed), 'before framed null')
})

test('TRAE tool_calls:[null] 被过滤，同帧有效调用保留', async () => {
  await expectCut(frame('output', { response: 'before null tool' })
    + 'event: output\ndata: {"tool_calls":[null]}', 'before null tool')
  assert.deepEqual(toolBlocks(await consume(frame('output', { response: 'before null tool' })
    + 'event: output\ndata: {"tool_calls":[null]}')), [])

  const valid = { index: 4, id: 'audit_call', function: { name: 'inspect', arguments: '{"query":"雪"}' } }
  const mixed = await consume(frame('output', { response: 'before mixed tools' })
    + 'event: output\ndata: ' + JSON.stringify({ tool_calls: [null, valid] }))
  assert.equal(finishOf(mixed)?.kind, 'max-tokens')
  assert.equal(textOf(mixed), 'before mixed tools')
  assert.deepEqual(toolBlocks(mixed), [], 'EOF 不能发布整批中看似完整的单次调用')
  assert.equal(mixed.some(row => row.blockType === 'tool-call' || row.type === 'tool-call-delta'), false)
  const committed = await consume(frame('output', { tool_calls: [null, valid] }) + frame('done', { finish_reason: 'stop' }))
  assert.deepEqual(toolBlocks(committed).map(({ id, name, arguments: args }) => ({ id, name, arguments: args })), [
    { id: 'audit_call', name: 'inspect', arguments: '{"query":"雪"}' },
  ])

  const framed = await consume(frame('output', { response: 'before framed null tool' })
    + frame('output', { tool_calls: [null] }) + frame('done', { finish_reason: 'stop' }))
  assert.equal(finishOf(framed)?.kind, 'stop')
  assert.deepEqual(toolBlocks(framed), [])
})

test('TRAE residual done 能设置 tool_calls 收尾，metadata-only EOF 仍是空响应', async () => {
  const rows = await consume(frame('output', {
    tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{}' } }],
  }) + 'event: done\ndata: {"finish_reason":"tool_calls"}')
  assert.equal(finishOf(rows)?.kind, 'tool-calls')
  assert.equal(toolBlocks(rows)[0]?.name, 'read')

  const metadata = await consume(frame('metadata', { conversation_id: 'fixture' }))
  assert.equal(finishOf(metadata)?.kind, 'error')
  assert.equal(finishOf(metadata)?.failure?.code, 'EMPTY_RESPONSE')
})

test('TRAE 真空行不使损坏 done 合法，真 done 后同块数据不得污染本轮', async () => {
  const text = frame('output', { response: 'A' })
  for (const invalid of ['null', '[]', 'false', '{', '']) {
    await expectCut(text + `event: done\r\ndata: ${invalid}\r\n\r\n`, 'A')
  }
  const ended = await consume(text + frame('done', {}) + frame('output', { response: 'B' })
    + frame('error', { code: 4008 }))
  assert.equal(textOf(ended), 'A')
  assert.equal(finishOf(ended)?.kind, 'stop')
  await expectCut(text + 'event: output\ndata: {\n\n' + frame('done', {}), 'A')
})

test('TRAE 整批工具完整才提交，允许晚到 id 但拒绝冲突或伪造参数', async () => {
  const call = (index, id, args) => ({ index, id, function: { name: 'inspect', arguments: args } })
  const emit = (...calls) => frame('output', { tool_calls: calls })
  const end = frame('done', { finish_reason: 'tool_calls' })
  const first = call(0, 'first', '{}')
  const noTools = rows => !rows.some(row => row.blockType === 'tool-call' || row.type === 'tool-call-delta' || row.block?.type === 'tool-call')
  for (const events of [emit(first), emit(first) + frame('done', { finish_reason: 'length' }),
    emit(first, call(1, undefined, '{}')) + end, emit(first, call(1, 'second', '{')) + end,
    emit(first, { index: 1, id: 'second', function: { arguments: '{}' } }) + end]) {
    const rows = await consume(events)
    assert.equal(finishOf(rows)?.kind, 'max-tokens')
    assert.ok(noTools(rows))
  }
  for (const corrupt of [emit(first, call(1, 'first', '{}')), emit(first, call(0, 'other', '{}')),
    emit(first, call(1, 'second', 'null')), emit(first, call(1, 'second', [])),
    emit(first, call(1, 'second', '{bad}')), emit()]) {
    const rows = []
    await assert.rejects(async () => {
      for await (const row of adapter.consumeSse(new Response(corrupt + end), { model: 'fixture', messages: [] })) rows.push(row)
    }, { code: 'MALFORMED_RESPONSE' })
    assert.ok(noTools(rows))
  }
  await assert.rejects(consume(emit(first) + frame('done', { finish_reason: 'content_filter' })), { code: 'MALFORMED_RESPONSE' })
  const ok = await consume(emit(call(0, undefined, '{')) + emit({ index: 0, id: 'late', function: { partial_arguments: '}' } }) + frame('done', {}))
  assert.equal(finishOf(ok)?.kind, 'tool-calls')
  assert.equal(toolBlocks(ok)[0].id, 'late')
  assert.equal(toolBlocks(ok)[0].arguments, '{}')
})

test.after(() => hooks.deregister())
