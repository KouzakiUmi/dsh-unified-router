import assert from 'node:assert/strict'
import test from 'node:test'
import { pclAccount, pclWallet, pclWindow, readPclAccountPart } from '../lib/managed-providers/pcl-account.js'
import { pclSdk, pclCatalog, pclManagedRows } from '../lib/managed-providers/pcl-catalog.js'
import { observePclStream, pclRequestStats, pclResponseStats } from '../lib/managed-providers/pcl-stream.js'
import { preparePclPayload } from '../lib/managed-providers/pcl-wire.js'

test('PCL 目录按原始 ID 去重，默认回退、分组优先级与大小写不改变调用 ID', () => {
  assert.throws(() => pclCatalog({ models: [null, { id: ' ' }] }), /没有有效模型/)
  const data = pclCatalog({
    default_model: 'missing',
    models: [{ id: 'GPT-Claude', name: 'old' }, { id: 'other' }, { id: 'GPT-Claude', label: 'new' }],
  })
  assert.equal(data.defaultModel, 'GPT-Claude')
  assert.deepEqual(data.models.map(model => model.name), ['new', 'other'])
  for (const key of ['GPT-Claude', 'cLaUdE', 'phana-ab', 'Phanthy-PRO', 'phanthy-ultra']) {
    assert.equal(pclSdk(key), '@ai-sdk/anthropic')
  }
  for (const key of ['gPt-demo', 'PHANO-test']) assert.equal(pclSdk(key), '@ai-sdk/openai')
  for (const key of ['demo-gpt', 'demo-phana', 'phanthy-ultra-2']) assert.equal(pclSdk(key), '@ai-sdk/openai-compatible')
})

test('PCL 缺窗口不补 128K，无法确认的 OpenAI 协议不回落 Chat，非文本附件不冒充图片', () => {
  const data = pclCatalog({ models: [
    { id: 'unknown' },
    { id: 'gpt-demo', limits: { context_window: 20_000, max_input_tokens: 1024 }, modalities: { input: ['pdf', 'other'] } },
    { id: 'chat', limits: { context_window: 0, max_output_tokens: 4096 }, context_window: 100_000, modalities: { input: ['file'] } },
    { id: 'anthropic-claude', context_window: 80_000, max_output_tokens: -1 },
    { id: ' blank ', context_window: 4096 },
  ] })
  assert.equal(data.models[0].limit, undefined)
  assert.deepEqual(data.models[1].limit, { context: 20_000, output: 20_000, input: 1024 })
  assert.deepEqual(data.models[2].modalities.input, ['text'])
  assert.deepEqual(data.models[3].modalities.input, ['text', 'image'])
  assert.deepEqual(pclManagedRows(data).map(model => model.id), ['chat', 'anthropic-claude'])
  assert.deepEqual(pclManagedRows(data, 'openai-responses').map(row => [row.protocol, row.attachment, row.output]), [
    ['openai-responses', false, 20_000], ['openai-completions', false, 4096], ['anthropic-messages', true, 32_000],
  ])
})

test('PCL 钱包完整来源才汇总；冻结额、套餐与环境窗口不重复相加', async () => {
  assert.equal(pclWallet({ wallet: { availableBySource: { plan: 0 }, availablePoints: 99 } }).available, 0)
  assert.equal(pclWallet({ wallet: { availableBySource: { plan: 5, partial: '3' } } }), null)
  assert.deepEqual(pclWallet({ wallet: { available_by_source: { other: null }, available_points: 0, reserved_points: 4 } }),
    { available: 0, complete: false, sources: null, reserved: 4 })
  assert.equal(pclWindow({ limit: 0, used: 3 }).remaining, 0)
  const parts = []
  const account = await pclAccount(async (part, options) => {
    parts.push([part, options.timeoutMs])
    if (part === 'profile') throw Object.assign(new Error('DO_NOT_SHOW'), { status: 403 })
    if (part === 'balance') return { wallet: { availableBySource: { subscription: 10, grant: 2 }, reservedPoints: 5 } }
    return { current_plan: { total: 20, remaining: 15, window_kind: 'daily' }, credits: { total: 500 },
      environment_quotas: { non_cloud: { used: 6, total: 10 }, cloud_desktop: { total: 100, remaining: 50 } } }
  }, undefined, () => 123)
  assert.deepEqual(parts, [['balance', 12_000], ['profile', 12_000], ['usage', 12_000]])
  assert.equal(account.balance, 12)
  assert.equal(account.updatedAt, 123)
  assert.deepEqual(account.windows.map(row => [row.name, row.balance, row.amount, row.used]),
    [['套餐当日', 15, 5, 25], ['云桌面', 50, 50, 50], ['非云桌面', 4, 6, 60]])
  assert.equal(account.signedIn, true)
  assert.equal(account.errors.profile.status, 403)
  assert.doesNotMatch(JSON.stringify(account), /DO_NOT_SHOW/)
})

test('PCL 账号读取仅瞬态错误用第二次预算；主动取消立即停止，不当超时重试', async () => {
  for (const status of [400, 401, 403, 408, 429, 500, 503]) {
    const budgets = []
    await assert.rejects(readPclAccountPart(async (_part, options) => {
      budgets.push(options.timeoutMs)
      throw Object.assign(new Error('simulated'), { status })
    }, 'balance'), { status })
    assert.deepEqual(budgets, status >= 500 || status === 408 ? [12_000, 8000] : [12_000])
  }
  const abort = new AbortController()
  let count = 0
  await assert.rejects(readPclAccountPart(async () => {
    count++
    abort.abort()
    abort.signal.throwIfAborted()
  }, 'usage', abort.signal), { name: 'AbortError' })
  assert.equal(count, 1)
})

test('PCL 序列化只转换已核对字段；保留图片、并行工具、参数和调用 ID', () => {
  const original = { model: 'chat', messages: [
    { role: 'user', content: [{ type: 'text', text: 'text' }] },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call-1' }, { id: 'call-2' }] },
    { role: 'user', content: [{ type: 'text', text: 'text' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' } }] },
  ] }
  const result = preparePclPayload(original, { id: 'chat', protocol: 'openai-completions' })
  assert.equal(result.messages[0].content, 'text')
  assert.equal(result.messages[1].content, '')
  assert.deepEqual(result.messages[1].tool_calls, original.messages[1].tool_calls)
  assert.deepEqual(result.messages[2], original.messages[2])
  assert.equal(original.messages[1].content, null)
  const request = { model: 'phano-demo', store: false, input: [
    { role: 'system', content: 'system' }, { type: 'function_call', status: 'completed', call_id: 'call-1', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call-1', output: '1' },
  ], tools: [{ type: 'function', name: 'tool' }] }
  const response = preparePclPayload(request, { id: request.model, protocol: 'openai-responses' })
  assert.equal(response.input[0].role, 'developer')
  assert.equal(response.input[1].status, undefined)
  assert.equal(response.input[1].call_id, response.input[2].call_id)
  assert.equal(response.tools[0].strict, false)
  assert.deepEqual(response.include, ['reasoning.encrypted_content'])
  assert.equal(request.input[0].role, 'system')
  assert.throws(() => preparePclPayload(request, { id: 'other' }), /模型不匹配/)
})

test('PCL Responses 历史对话去掉 Pi 生成的消息标识，保留真实引用、标注和阶段', () => {
  const model = { id: 'phano-offline', protocol: 'openai-responses' }
  const message = { role: 'assistant', type: 'message', status: 'completed',
    content: [{ type: 'output_text', text: 'test', annotations: [] }] }
  const input = [
    { ...message, id: 'msg_pi_1' }, { ...message, id: 'msg_pi_4_2' },
    { ...message, id: 'msg_original' }, { ...message, id: 'msg_pi_7', phase: 'commentary' },
    { ...message, content: [{ ...message.content[0], annotations: [{ type: 'url_citation' }] }] },
  ]
  const result = preparePclPayload({ model: model.id, input }, model).input
  const text = { role: 'assistant', content: [{ type: 'output_text', text: 'test' }] }
  assert.deepEqual(result, [text, text, { ...text, id: 'msg_original' }, input[3], input[4]])
  assert.equal(input[0].id, 'msg_pi_1')
})

test('PCL 观测器保留原始 SSE 字节与分块中文，累计计数取最大值，流内错误不记成功', async () => {
  const payload = 'data: {"message":{"usage":{"input_tokens":8,"cache_read_input_tokens":4}}}\r\n\r\n' +
    'data: {"usage":{"output_tokens":5},"delta":{"stop_reason":"结束"}}\n' +
    'data: {"usage":{"output_tokens":2}}\n' + 'data: {"type":"response.failed"}'
  const bytes = Buffer.from(payload)
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const value of bytes) controller.enqueue(Uint8Array.of(value))
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream', 'x-phanthy-cost-points': '0.25', 'content-encoding': 'gzip' } })
  const events = []
  const observed = observePclStream(response, undefined, data => events.push(data))
  assert.equal(observed.headers.get('content-encoding'), null)
  assert.equal(await observed.text(), payload)
  assert.deepEqual(events, [{ status: 200, cost_points: 0.25, response_bytes: bytes.length, inputTokens: 8,
    outputTokens: 5, cachedInputTokens: 4, finish_reason: '结束', error_type: 'provider_error' }])
})

test('PCL 观测只收摘要，不截断大请求或把缺失费用虚构为零', async () => {
  const bytes = Buffer.from('{"model":"offline","input":[{"text":"private"}],"tools":[{}]}')
  assert.deepEqual(pclRequestStats(bytes), { model: 'offline', message_count: 1, tool_count: 1 })
  assert.deepEqual(pclRequestStats(Buffer.concat([bytes, Buffer.alloc(262_144)])), {})
  const stats = pclResponseStats('text/event-stream')
  stats.push(Buffer.from('data: ' + 'x'.repeat(262_145)))
  stats.push(Buffer.from('data: {"usage":{"output_tokens":7}}\ndata: {"usage":{"input_tokens":0}}\n'))
  const report = stats.finish()
  assert.equal(report.outputTokens, undefined)
  assert.equal(report.inputTokens, 0)
  let summary
  const original = Response.json({ usage: { total_tokens: 3 }, text: 'private' })
  await observePclStream(original, undefined, value => { summary = value }).text()
  assert.equal(summary.totalTokens, 3)
  assert.equal('cost_points' in summary, false)
  assert.doesNotMatch(JSON.stringify(summary), /private/)
})

test('PCL 取消与真实流错误区分，只收尾一次并取消源流', async () => {
  const abort = new AbortController()
  let cancelled = 0
  const events = []
  const result = observePclStream(new Response(new ReadableStream({
    cancel() { cancelled++ },
  })), abort.signal, summary => events.push(summary))
  const reading = result.text()
  abort.abort()
  await assert.rejects(reading, { name: 'AbortError' })
  assert.equal(cancelled, 1)
  const broken = observePclStream(new Response(new ReadableStream({
    pull(controller) { controller.error(new Error('private-upstream-error')) },
  })), undefined, summary => events.push(summary))
  await assert.rejects(broken.text(), /中断，本次未重试/)
  assert.deepEqual(events.map(summary => summary.error_type), ['cancelled', 'stream_error'])
})
