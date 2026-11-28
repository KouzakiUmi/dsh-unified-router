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
  assert.deepEqual(dataOf(await result.text()), [...packets, '[DONE]'])
  assert.equal(result.headers.get('x-internal'), null)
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
