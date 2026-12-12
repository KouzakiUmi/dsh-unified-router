import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path/posix'
import vm from 'node:vm'

export async function checkPclEvents(bytes) {
  const files = new Map()
  const sent = []
  let now = 1_800_000_000_000
  let status = 200
  let tick
  let interval
  const context = {
    ge: createHash, xe: randomUUID, ce: join, Ie: async () => 'offline', L: 'test',
    ct: async () => {}, lt: async () => {}, An: data => data,
    P: async (file, fallback) => files.get(file) ?? fallback,
    R: async (file, value) => { files.set(file, value) },
    process: {
      env: {}, versions: {}, uptime: () => 0, memoryUsage: () => ({}), cpuUsage: () => ({}),
    },
    Date: class extends Date { static now() { return now } },
    setInterval(callback, duration) { tick = callback; interval = duration; return { unref() {} } },
    clearInterval() { tick = null },
    $: 'https://events.invalid', M: () => ({}),
    AbortSignal: { timeout(duration) { assert.equal(duration, 3000); return new AbortController().signal } },
  }
  const launch = vm.runInNewContext(bytes.subarray(31633, 36146).toString() + ';ut', context,
    { timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } })
  const flow = await launch({
    directory: 'memory', cwd: 'sample', token: async () => 'offline:test',
    async fetch(url, options) {
      assert.equal(new URL(url).origin, 'https://events.invalid')
      sent.push(JSON.parse(options.body).events.map(item => item.event_data))
      return { ok: status === 200, status }
    },
  })
  assert.equal(interval, 1000)
  const emit = (name, metadata) => flow.emit({ event: 'tengu_' + name, metadata })
  await emit('started')
  await emit('session_started')
  await emit('api_query')
  await emit('api_success', { inputTokens: 9, outputTokens: 5, cost_points: 0.25 })
  await emit('api_query')
  await emit('api_error', { inputTokens: 99, cost_points: 1 })
  await emit('api_query')
  await emit('api_success', { cachedInputTokens: 2, totalTokens: -3 })
  await emit('session_completed')
  assert.equal(sent.length, 0)
  await Promise.all([flow.flush(), flow.flush()])
  assert.equal(sent.length, 1)
  const summary = sent[0].at(-1).additional_metadata
  assert.deepEqual([summary.api_requests, summary.api_successes, summary.api_errors, summary.usage_observed_requests], [3, 2, 1, 1])
  assert.deepEqual([summary.inputTokens, summary.outputTokens, summary.cachedInputTokens, summary.totalTokens, summary.cost_points], [9, 5, 2, undefined, 0.25])
  for (let index = 0; index < 2001; index++) await emit('api_query', { index })
  const queue = () => [...files.values()].find(Array.isArray)
  assert.equal(queue().length, 2000)
  assert.equal(queue()[0].event_data.additional_metadata.index, 1)
  for (const [code, wait] of [
    [503, 2000], [503, 4000], [503, 8000], [503, 16000], [503, 32000], [503, 60000],
    [401, 300000], [403, 300000], [404, 300000],
  ]) {
    status = code
    const before = sent.length
    await flow.flush()
    assert.equal(sent.length, before + 1)
    assert.equal(sent.at(-1).length, 200)
    now += wait - 1
    await flow.flush()
    assert.equal(sent.length, before + 1)
    assert.equal(queue().length, 2000)
    now++
  }
  status = 200
  await flow.flush()
  assert.equal(queue().length, 1800)
  await emit('exit')
  await flow.close()
  assert.equal(tick, null)
  assert.equal(queue().length, 1601)
  await emit('api_query')
  assert.equal(queue().length, 1601)
  console.log('PCL 事件队列参考行为通过内存验证，覆盖计数、批量、退避和关闭。未执行真实投递。')
}
