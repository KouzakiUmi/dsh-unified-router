import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeQwenWorkStream } from '../lib/managed-providers/qwenwork-stream.js'

const encoder = new TextEncoder()
const event = body => `data: ${typeof body === 'string' ? body : JSON.stringify(body)}\r\n\r\n`
const frame = (body, statusCodeValue = 200) => event({ statusCodeValue, headers: { internal: 'fixture-private' },
  body: typeof body === 'string' ? body : JSON.stringify(body) })
const sse = body => new Response(body, { headers: { 'content-type': 'text/event-stream', 'x-internal': 'fixture-private' } })
const chunk = (delta, finish_reason = null) => ({ id: 'fixture', choices: [{ index: 0, delta, finish_reason }] })
const dataOf = text => text.trim().split(/\r?\n\r?\n/).map(line => line.replace(/^data: /, '')).map(value => value === '[DONE]' ? value : JSON.parse(value))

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

test('下游取消不等迟到额度拒单，不触发换号', async () => {
  const tick = () => new Promise(resolve => setImmediate(resolve))
  let upstreamController, cancelled = false, reports = 0
  const upstream = new ReadableStream({
    start(controller) {
      upstreamController = controller
      controller.enqueue(encoder.encode(frame(chunk({ role: 'assistant' }))))
    },
    cancel() { cancelled = true },
  })
  const normalized = normalizeQwenWorkStream(sse(upstream), {
    onQuotaRefusal: () => { reports += 1; return null },
  })
  const reader = normalized.body.getReader()
  const pending = reader.read()
  await tick()
  await reader.cancel()
  await pending.catch(() => {})
  try { upstreamController.enqueue(encoder.encode(frame({ message: '积分不足' }))) } catch {}
  await tick()
  assert.equal(cancelled, true)
  assert.equal(reports, 0, '取消后迟到的拒单不得再触发换号')
})

test('从未读取即取消也会释放原上游流', async () => {
  const tick = () => new Promise(resolve => setImmediate(resolve))
  let cancelled = false
  const upstream = new ReadableStream({ cancel() { cancelled = true } })
  const normalized = normalizeQwenWorkStream(sse(upstream))
  await normalized.body.cancel()
  await tick()
  assert.equal(cancelled, true)
})

test('换号后取消外层流会释放备号上游', async () => {
  const tick = () => new Promise(resolve => setImmediate(resolve))
  let cancelled = false
  const replacement = new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(frame(chunk({ role: 'assistant' })))) },
    cancel() { cancelled = true },
  })
  const normalized = normalizeQwenWorkStream(sse(frame({ message: '积分不足' })), {
    onQuotaRefusal: () => sse(replacement),
  })
  const reader = normalized.body.getReader()
  const first = await reader.read()
  assert.ok(first.value)
  await reader.cancel()
  await tick()
  assert.equal(cancelled, true)
  assert.equal(replacement.locked, false)
})

// 真实事故回归：点数不够时上游以 HTTP 200 的流内拒绝事件收尾（可能不带额度码），
// 旧实现一律判成「流式请求错误」，账号不冷却也不换号，坏号一直报错。
test('千问办公流内额度拒单：识别为账号级事实，未投递时可换号续读新流', async () => {
  const okBody = frame(chunk({ content: '新账号回复' })) + frame(chunk({}, 'stop')) + 'data: [DONE]\n\n'
  for (const refusal of [
    frame({ code: '110', message: 'quota' }, 402),
    frame({ message: '积分不足，请充值' }),
    event({ statusCodeValue: 403, body: JSON.stringify({ message: '点数已用尽' }) }),
    'event: error\n' + event({ error: { message: 'insufficient credits' } }),
    'event: error\n' + event('额度不足'),
  ]) {
    let reports = 0
    const out = dataOf(await normalizeQwenWorkStream(sse(refusal), {
      onQuotaRefusal: () => { reports += 1; return sse(okBody) },
    }).text())
    assert.equal(reports, 1, '额度拒单必须报告给传输层')
    assert.equal(out.some(packet => packet?.error), false, '换号成功后不得留下错误帧')
    assert.match(JSON.stringify(out), /新账号回复/)
    assert.equal(out.at(-1), '[DONE]')
  }

  // 不换号（回调缺席 / 返回 null）：按额度拒单收尾，不再是笼统的「流式请求错误」。
  for (const options of [{}, { onQuotaRefusal: () => null }]) {
    const out = dataOf(await normalizeQwenWorkStream(sse(frame({ message: '积分不足' })), options).text())
    assert.equal(out.length, 1)
    assert.match(out[0].error.message, /积分不足或额度受限/)
  }

  // 已投递正文后拒单：绝不重放（不能把已开始的流换成另一个账号续写）。
  let reports = 0
  const out = dataOf(await normalizeQwenWorkStream(sse(
    frame(chunk({ content: '已输出' })) + frame({ message: '积分不足' }),
  ), { onQuotaRefusal: () => { reports += 1; return sse(okBody) } }).text())
  assert.equal(reports, 0)
  assert.match(JSON.stringify(out), /已输出/)
  assert.match(out.at(-1).error.message, /积分不足或额度受限/)

  // 非额度拒绝不换号、不冷却；正文里出现「积分不足」字样不是拒单证据。
  let called = 0
  const plain = dataOf(await normalizeQwenWorkStream(sse(frame({ code: '999', message: 'fixture-private' }, 503)), {
    onQuotaRefusal: () => { called += 1; return null },
  }).text())
  assert.equal(called, 0)
  assert.match(plain[0].error.message, /流式请求错误/)
  const chat = dataOf(await normalizeQwenWorkStream(sse(
    frame(chunk({ content: '积分不足时请充值' })) + frame(chunk({}, 'stop')) + frame('[DONE]'),
  ), { onQuotaRefusal: () => { called += 1; return null } }).text())
  assert.equal(called, 0)
  assert.match(JSON.stringify(chat), /积分不足时请充值/)
})

test('千问办公额度拒单前的空元数据帧不阻止换号', async () => {
  const metadata = frame(chunk({ role: 'assistant' })) + frame(chunk({})) + frame({ choices: [] })
  const refusal = frame({ message: '积分不足，请充值' })
  const okBody = frame(chunk({ content: '新账号回复' })) + frame(chunk({}, 'stop')) + 'data: [DONE]\n\n'
  let reports = 0
  const out = dataOf(await normalizeQwenWorkStream(sse(metadata + refusal), {
    onQuotaRefusal: () => { reports += 1; return sse(okBody) },
  }).text())
  assert.equal(reports, 1, '元数据帧不是实际输出，额度拒单仍应换号')
  assert.equal(out.some(packet => packet?.error), false)
  assert.match(JSON.stringify(out), /新账号回复/)
})

test('千问办公未分类错误前的空元数据帧仍可请求低余额换号', async () => {
  const metadata = frame(chunk({ role: 'assistant' })) + frame({ choices: [] })
  const refusal = frame({ code: '999', message: 'internal' }, 503)
  const okBody = frame(chunk({ content: '低余额账号已切换' })) + frame(chunk({}, 'stop')) + 'data: [DONE]\n\n'
  let reports = 0
  const out = dataOf(await normalizeQwenWorkStream(sse(metadata + refusal), {
    onStreamError: () => { reports += 1; return sse(okBody) },
  }).text())
  assert.equal(reports, 1, '元数据帧不是实际输出，未分类错误仍可走低余额换号')
  assert.equal(out.some(packet => packet?.error), false)
  assert.match(JSON.stringify(out), /低余额账号已切换/)
})

test('实际输出后的尾部元数据在 EOF 前仍完整透传', async () => {
  const tail = frame({ choices: [] })
  const out = dataOf(await normalizeQwenWorkStream(sse(
    frame(chunk({ content: '正文' })) + frame(chunk({}, 'stop')) + tail,
  )).text())
  assert.equal(out.length, 3)
  assert.equal(out[0].choices[0].delta.content, '正文')
  assert.equal(out[1].choices[0].finish_reason, 'stop')
  assert.deepEqual(out[2], { choices: [] })
})

test('空元数据缓冲有上限，退化透传后不无限积累', async () => {
  const metadata = frame({ choices: [] }).repeat(70)
  let reports = 0
  const out = dataOf(await normalizeQwenWorkStream(sse(metadata + frame({ message: '积分不足' })), {
    onQuotaRefusal: () => { reports += 1; return null },
  }).text())
  assert.equal(reports, 0, '缓冲超限并已透传元数据后，不再重放')
  assert.equal(out.length, 71)
  assert.match(out.at(-1).error.message, /积分不足或额度受限/)
})

test('备号返回非 SSE 拒绝时不透传裸 JSON，退回合法 SSE 错误帧', async () => {
  const refusal = frame({ message: '积分不足' })
  const out = dataOf(await normalizeQwenWorkStream(sse(refusal), {
    onQuotaRefusal: () => Response.json({ error: { message: '备号额度不足' } }, { status: 429 }),
  }).text())
  assert.equal(out.length, 1)
  assert.match(out[0].error.message, /积分不足或额度受限/)
})

// 真实事故回归：上游以 `stop`/`length`/`function_call` 收尾但工具参数完整时，
// 旧实现只认 `finish_reason === 'tool_calls'`，把整轮判成「损坏的工具参数」
// （宿主侧显示为 PI_AI_ERROR）。pi-ai 的 `mapStopReason` 本身把
// `tool_calls` 与 `function_call` 都映射成 `toolUse`，这里沿用同一词表，
// 并在产出工具时把收尾原因归一成 `tool_calls`。
test('千问办公流：工具参数完整时按收尾原因宽容处理，并归一成 tool_calls', async () => {
  const tool = (index, args, id, name) => ({ index, ...(id ? { id, type: 'function' } : {}),
    function: { ...(name ? { name } : {}), arguments: args } })
  const run = async frames => dataOf(await normalizeQwenWorkStream(sse(
    frames.join('') + frame('[DONE]'),
  )).text())

  for (const reason of ['stop', 'length', 'function_call', 'tool_calls']) {
    const out = await run([frame(chunk({ tool_calls: [tool(0, '{"a":1}', 'call_a', 'lookup')] }, reason))])
    assert.equal(out.some(packet => packet?.error), false, `finish_reason=${reason} 不应报错`)
    assert.deepEqual(out[0].choices[0].delta.tool_calls.map(call => [call.id, JSON.parse(call.function.arguments)]),
      [['call_a', { a: 1 }]], `finish_reason=${reason} 应保留工具`)
    assert.equal(out[0].choices[0].finish_reason, 'tool_calls', '产出工具后收尾原因要归一')
  }

  // 分片参数 + stop 收尾：同样保留（旧实现会拒）。
  const split = await run([
    frame(chunk({ tool_calls: [tool(0, '{"a":', 'call_a', 'lookup')] })),
    frame(chunk({ tool_calls: [tool(0, '1}')] }, 'stop')),
  ])
  assert.equal(split.some(packet => packet?.error), false)
  assert.deepEqual(split[0].choices[0].delta.tool_calls.map(call => JSON.parse(call.function.arguments)), [{ a: 1 }])

  // 明确以工具调用收尾但参数残缺/缺 id：仍然必须拒（不能把坏调用放出去）。
  for (const frames of [
    [frame(chunk({ tool_calls: [tool(0, '{"a":', 'call_a', 'lookup')] }, 'tool_calls'))],
    [frame(chunk({ tool_calls: [tool(0, '{"a":1}')] }, 'tool_calls'))],
    [frame(chunk({ tool_calls: [tool(0, '{"a":1}', 'call_a')] }, 'function_call'))],
  ]) {
    const out = await run(frames)
    assert.equal(out.length, 1)
    assert.match(out[0].error.message, /工具未执行/)
  }
})
