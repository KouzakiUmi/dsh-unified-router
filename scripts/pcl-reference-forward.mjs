import assert from 'node:assert/strict'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { Readable, Transform, Writable } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'
import vm from 'node:vm'
import { createPclSpec } from '../lib/managed-providers/pcl.js'
import { createPclSimulator, pclTestOrigin } from '../lib/managed-providers/pcl-offline.js'

const types = ['openai-completions', 'openai-responses', 'anthropic-messages']
const routes = ['/v1/chat/completions', '/v1/responses', '/v1/messages']
const sample = 'data: {"usage":{"input_tokens":9,"output_tokens":3},"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n'

function endpoint(log, scenario) {
  return async ({ method, path, headers, body, redirect }) => {
    log.calls.push({
      method, path, redirect, contentType: headers.get('content-type'), preserved: headers.get('x-custom'),
      removed: ['host', 'connection', 'content-length', 'x-api-key'].every(name => !headers.has(name)),
      authorizationChanged: !headers.get('authorization')?.includes(log.initial),
      data: await new Response(body).text(),
    })
    if (scenario === 'unreachable') throw new TypeError('unavailable')
    if (scenario === 'sse') return new Response(sample, { headers: {
      'content-type': 'text/event-stream', 'x-phanthy-cost-points': '0.75', 'content-length': String(sample.length),
    } })
    if (scenario === 'json') return Response.json({ usage: { prompt_tokens: 10, completion_tokens: 2 } })
    if (scenario === 'stream-error') return new Response('data: {"type":"error"}\n\n', { headers: { 'content-type': 'text/event-stream' } })
    return Response.json({ error: 'sample' }, { status: scenario, headers: scenario === 429 ? { 'retry-after': '21' } : {} })
  }
}

function inspect(log, status, headers, body) {
  assert.equal(log.calls.length, 1)
  assert.equal(log.events.length, 2)
  assert.ok(log.events[0].id && log.events[0].id === log.events[1].id)
  return {
    status, retryAfter: headers.get('retry-after'), shouldRetry: headers.get('x-should-retry'),
    calls: log.calls, body: status === 200 ? body : null,
    events: log.events.map(({ kind, meta }) => {
      const { model, message_count, tool_count, error_type, cost_points, inputTokens, outputTokens, finish_reason } = meta
      return { kind, model, message_count, tool_count, error_type, cost_points, inputTokens, outputTokens, finish_reason }
    }),
  }
}

function localHeaders(initial) {
  return {
    authorization: 'Bearer ' + initial, 'x-api-key': initial, 'content-type': 'application/json',
    host: 'local.invalid', connection: 'keep-alive', 'content-length': '1', 'x-custom': 'keep',
  }
}

async function fromLauncher(source, scenario, path, raw) {
  let deliver
  class FakeGatewayError extends Error {
    constructor(code, message, status) { super(message); this.code = code; this.status = status }
  }
  const launcher = vm.runInNewContext(source + ';nt', {
    hn: randomBytes, wn: timingSafeEqual, _n: randomUUID, Qe: Transform, tt: Readable, yn: pipeline,
    mn: StringDecoder, Buffer, AbortController, Headers, process: { env: {} }, M: () => ({}),
    _: FakeGatewayError, je: error => ({ code: error.code }),
    fn(handler) {
      deliver = handler
      return {
        once() { return this }, listen(port, host, start) { assert.equal(port, 0); assert.equal(host, '127.0.0.1'); start() },
        address() { return { port: 55555 } }, close(done) { done() }, closeAllConnections() {},
      }
    },
  }, { timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } })
  const log = { calls: [], events: [] }
  const remote = endpoint(log, scenario)
  const proxy = await launcher({
    baseURL: pclTestOrigin, token: async () => 'offline:fake', deviceHeaders: async () => ({}),
    telemetry: {
      emit(event) { log.events.push({ kind: event.event.replace('tengu_api_', ''), id: event.requestID, meta: event.metadata }) },
      headers() { return {} },
    },
    fetch(url, init) {
      const target = new URL(url)
      assert.equal(target.origin, pclTestOrigin)
      return remote({ ...init, path: target.pathname + target.search })
    },
  })
  try {
    log.initial = proxy.secret
    const request = Readable.from([Buffer.from(raw)], { objectMode: false })
    Object.assign(request, { headers: localHeaders(log.initial), url: path, method: 'POST' })
    const output = []
    const response = new Writable({ write(chunk, _encoding, next) { output.push(chunk); next() } })
    response.writeHead = function (status, headers) {
      this.headersSent = true
      this.status = status
      this.headers = new Headers(headers)
      return this
    }
    deliver(request, response)
    await finished(response)
    await new Promise(resolve => setImmediate(resolve))
    return inspect(log, response.status, response.headers, Buffer.concat(output).toString())
  } finally { await proxy.close() }
}

async function fromPlugin(scenario, path, raw, row) {
  const log = { calls: [], events: [], initial: 'offline:input' }
  const spec = createPclSpec({
    ...createPclSimulator(), infer: endpoint(log, scenario),
    observe(event) { log.events.push({ kind: event.type, id: event.requestId, meta: event }) },
  })
  const { credential } = await spec.loginWithBrowser()
  const handle = {
    getCredential: async () => credential, isRouteCurrent: async () => true,
    isAccountCurrent: async () => true, signal: AbortSignal.timeout(3000),
  }
  const transport = spec.createTransport(handle, { modelId: row.id })
  const result = await transport.fetch(pclTestOrigin + path, {
    method: 'POST', body: raw, headers: localHeaders(log.initial),
  }, { row })
  return inspect(log, result.status, result.headers, await result.text())
}

export async function comparePclForwarding(bytes) {
  const source = bytes.subarray(17959, 23552).toString()
  let count = 0
  for (const [index, protocol] of types.entries()) {
    const row = { id: 'offline-demo', protocol }
    const raw = JSON.stringify({ model: row.id, [index === 1 ? 'input' : 'messages']: [{ role: 'user', content: '本地测试' }], tools: [] })
    const path = routes[index] + '?test=local'
    for (const scenario of ['sse', 'json', 'stream-error', 401, 403, 429, 500, 503, 'unreachable']) {
      const expected = await fromLauncher(source, scenario, path, raw)
      const actual = await fromPlugin(scenario, path, raw, row)
      assert.deepEqual(actual, expected)
      count++
    }
  }
  return count
}
