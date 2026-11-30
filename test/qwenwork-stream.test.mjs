import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeQwenWorkStream } from '../lib/managed-providers/qwenwork-stream.js'

const encoder = new TextEncoder()
const event = body => `data: ${typeof body === 'string' ? body : JSON.stringify(body)}\r\n\r\n`
const frame = (body, statusCodeValue = 200) => event({ statusCodeValue, headers: { internal: 'fixture-private' },
  body: typeof body === 'string' ? body : JSON.stringify(body) })
const sse = body => new Response(body, { headers: { 'content-type': 'text/event-stream', 'x-internal': 'fixture-private' } })
const chunk = (delta, finish_reason = null) => ({ id: 'fixture', choices: [{ index: 0, delta, finish_reason }] })
const dataOf = text => text.trim().split('\n\n').map(line => line.slice(6)).map(value => value === '[DONE]' ? value : JSON.parse(value))

test('千问办公流解封保留分片文字、思考、原生工具、用量与结束帧', async () => {
  const packets = [chunk({ reasoning_content: '思考' }), chunk({ content: '你好' }),
    chunk({ tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }),
    chunk({}, 'tool_calls'), { choices: [], usage: { prompt_tokens: 11, completion_tokens: 2 } }]
  const bytes = encoder.encode(packets.map(item => frame(item)).join('') + frame('[DONE]'))
  const result = normalizeQwenWorkStream(sse(ReadableStream.from([...bytes].map(byte => Uint8Array.of(byte)))))
  assert.deepEqual(dataOf(await result.text()), [packets[0], packets[1], chunk(packets[2].choices[0].delta, 'tool_calls'), packets[4], '[DONE]'])
  assert.equal(result.headers.get('x-internal'), null)
})

test('工具按 index 收集；累计快照去重，不合并不同工具或动作', async () => {
  const tool = (index, args, id) => ({ index, ...(id ? { id, type: 'function' } : {}),
    function: { ...(id ? { name: 'lookup' } : {}), arguments: args } })
  const source = async (frames) => dataOf(await normalizeQwenWorkStream(sse(
    frames.map(delta => frame(chunk(delta))).join('') + frame(chunk({}, 'tool_calls')) + frame('[DONE]'),
  )).text())
  const result = await source([
    { tool_calls: [tool(0, '{"q":', 'call_a'), tool(1, '{"k":', 'call_b')] },
    { tool_calls: [tool(1, '2}'), tool(0, '{"q":1}')] },
    { tool_calls: [tool(0, '{"q":1}')] },
  ])
  assert.deepEqual(result[0].choices[0].delta.tool_calls.map(call => [call.id, JSON.parse(call.function.arguments)]),
    [['call_a', { q: 1 }], ['call_b', { k: 2 }]])
  for (const pair of [
    [tool(0, '{"q":1}', 'call_a'), tool(0, '{"q":2}')],
    [tool(0, '{"q":1}{"q":2}', 'call_a')],
    [tool(0, '{}', 'call_a'), tool(1, '{}', 'call_a')],
  ]) {
    const rejected = await source(pair.map(call => ({ tool_calls: [call] })))
    assert.equal(rejected.length, 1)
    assert.match(rejected[0].error.message, /工具未执行/)
  }
})

test('上游复用工具 index 时按 ID 分开，完整前序之后允许无 ID 续传', async () => {
  const tool = (index, args, id, name) => ({ index, ...(id ? { id, type: 'function' } : {}),
    function: { ...(name ? { name } : {}), arguments: args } })
  const source = async (frames) => dataOf(await normalizeQwenWorkStream(sse(
    frames.map(tool_calls => frame(chunk({ tool_calls }))).join('') + frame(chunk({}, 'tool_calls')) + frame('[DONE]'),
  )).text())
  const callsOf = result => result[0].choices[0].delta.tool_calls
    .map(call => [call.index, call.id, call.function.name, JSON.parse(call.function.arguments)])

  assert.deepEqual(callsOf(await source([
    [tool(0, '{"a":', 'call_a', 'lookupA')],
    [tool(0, '1}')],
    [tool(0, '', 'call_b', 'lookupB'), tool(1, '{}', 'call_c', 'lookupC')],
    [tool(0, '{"b":')],
    [tool(0, '2}')],
  ])), [[0, 'call_a', 'lookupA', { a: 1 }], [1, 'call_b', 'lookupB', { b: 2 }], [2, 'call_c', 'lookupC', {}]])

  assert.deepEqual(callsOf(await source([
    [tool(0, '{"a":', 'call_a', 'lookupA'), tool(0, '{"b":', 'call_b', 'lookupB')],
    [tool(0, '1}', 'call_a'), tool(0, '2}', 'call_b')],
  ])), [[0, 'call_a', 'lookupA', { a: 1 }], [1, 'call_b', 'lookupB', { b: 2 }]])

  for (const frames of [
    [[tool(0, '{"a":', 'call_a', 'lookupA'), tool(0, '{"b":', 'call_b', 'lookupB')], [tool(0, '2}')]],
    [[tool(0, '{}', 'call_a', 'lookupA'), tool(0, '', 'call_b', 'lookupB')], [tool(0, '{}')]],
    [[tool(0, '{}', 'call_a', 'lookupA'), tool(0, '{}{}', 'call_b', 'lookupB')]],
    [[tool(0, '{}', 'call_a', 'lookupA'), tool(0, '{}', 'call_a', 'lookupB')]],
  ]) {
    const result = await source(frames)
    assert.equal(result.length, 1)
    assert.match(result[0].error.message, /工具未执行/)
  }
})

test('千问办公流拒绝错误信封与损坏载荷且不泄露原文', async () => {
  for (const body of [frame({ message: 'fixture-private' }, 503), frame({ code: '403', message: 'fixture-private' }),
    frame('fixture-private'), 'event: error\n' + event('fixture-private'), frame('[DONE]')]) {
    const out = await normalizeQwenWorkStream(sse(body)).text()
    assert.equal(typeof dataOf(out)[0]?.error?.message, 'string')
    assert.doesNotMatch(out, /fixture-private|\[DONE\]/)
  }
  assert.equal(normalizeQwenWorkStream(Response.json({})), null)
})

test('千问办公流断在正文后不会被标成成功，收到终止原因后保留用量', async () => {
  const partial = chunk({ content: '正文' })
  const broken = dataOf(await normalizeQwenWorkStream(sse(frame(partial))).text())
  assert.deepEqual(broken, [partial, { error: { message: '千问办公回复提前中断' } }])
  const last = chunk({}, 'stop')
  assert.deepEqual(dataOf(await normalizeQwenWorkStream(sse(frame(partial) + frame(last))).text()), [partial, last])
})

test('千问办公流取消会释放上游读取器', async () => {
  let cancelled = false
  const upstream = new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(frame(chunk({ content: '正文' })))) },
    cancel() { cancelled = true },
  })
  const controller = new AbortController()
  const reader = normalizeQwenWorkStream(sse(upstream), { signal: controller.signal }).body.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /正文/)
  const pending = reader.read()
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(cancelled, true)
  assert.equal(upstream.locked, false)
})
