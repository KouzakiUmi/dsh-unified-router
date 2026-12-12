import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { Socket } from 'node:net'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { createManagedAdapter } from '../lib/managed-llm.js'
import { createPclSpec } from '../lib/managed-providers/pcl.js'
import { createPclSimulator, pclTestOrigin } from '../lib/managed-providers/pcl-offline.js'

const [, , dshRoot, sdkRoot] = process.argv
if (!dshRoot || !sdkRoot) throw new Error('请提供 DSH 与 OpenCode SDK 所在目录（各自含 node_modules）')
const parentURL = pathToFileURL(resolve(dshRoot, 'package.json')).href
const loadSdk = createRequire(resolve(sdkRoot, 'package.json'))
const version = (root, name) => JSON.parse(readFileSync(resolve(root, 'node_modules', name, 'package.json'), 'utf8')).version
const packages = {
  '@ai-sdk/openai': ['createOpenAI', '2.0.89'],
  '@ai-sdk/openai-compatible': ['createOpenAICompatible', '1.0.32'],
  '@ai-sdk/anthropic': ['createAnthropic', '2.0.65'],
}
let blocked = 0
const block = () => {
  blocked++
  throw new Error('只允许内存传输')
}
globalThis.fetch = block
Socket.prototype.connect = block
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/') || specifier.startsWith('@earendil-works/')) {
      return next(specifier, { ...context, parentURL })
    }
    return next(specifier, context)
  },
})
for (const [name, [, expected]] of Object.entries(packages)) assert.equal(version(sdkRoot, name), expected, name)
console.log('DSH LLM', version(dshRoot, '@deepseek-ai/dsh-llm-pi-ai'), 'pi-ai', version(dshRoot, '@earendil-works/pi-ai'))

const tool = {
  name: 'format_number', description: 'Format',
  parameters: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'], additionalProperties: false },
}
const user = { role: 'user', content: [{ type: 'text', text: '测试 / test' }] }
const reply = '离线历史消息'
const followUp = '继续。'
const numbers = [1, 2]
const referenceCache = { providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } }
const captured = []
const simulator = createPclSimulator()
let failure
const spec = createPclSpec({
  ...simulator,
  infer(packet) {
    captured.push({ path: packet.path, method: packet.method, body: JSON.parse(new TextDecoder().decode(packet.body)) })
    if (failure === 'connection') throw new TypeError('DO_NOT_SHOW')
    if (failure === 'broken-stream') {
      return new Response(new ReadableStream({
        pull(controller) { controller.error(new Error('DO_NOT_SHOW')) },
      }), { headers: { 'content-type': 'text/event-stream' } })
    }
    if (failure) return Response.json({ error: { message: 'DO_NOT_SHOW' } }, { status: failure })
    return simulator.infer(packet)
  },
})
const values = new Map()
let adapter
let adapterError
const openManager = () => createManagedChannelManager({
  credentials: {
    resolve: ref => ({ value: values.get(ref) }),
    set: (ref, value) => values.set(ref, value),
    unset: ref => values.delete(ref),
  },
  llm: { registerAdapter(_ids, instance) { adapter = instance; return () => { adapter = null } } },
}, spec, {
  fetch: block,
  async createAdapter(config) {
    try { return await createManagedAdapter(config) } catch (error) { adapterError = error; throw error }
  },
})
let manager = openManager()
const call = (method, payload = {}) => manager.call('managed.' + method, { provider: spec.id, ...payload })

async function reference(row, scenario) {
  const name = row.api.npm
  const cache = name === '@ai-sdk/anthropic' ? referenceCache : {}
  const parallel = scenario === 'parallel'
  const history = scenario === 'history'
  const hasTools = scenario === 'tools' || parallel
  const output = []
  const sdk = loadSdk(name)[packages[name][0]]({
    name: 'offline', baseURL: pclTestOrigin + '/v1', apiKey: 'offline',
    async fetch(url, init) {
      const target = new URL(url)
      assert.equal(target.origin, pclTestOrigin)
      output.push({ path: target.pathname + target.search, method: init.method, body: JSON.parse(init.body) })
      return simulator.infer({ protocol: row.protocol, model: row.id, token: 'offline:sdk', signal: AbortSignal.timeout(5000) })
    },
  })
  const prompt = []
  if (scenario !== 'plain') prompt.push({ role: 'system', content: 'sum', ...cache })
  prompt.push({ role: 'user', content: [{ ...user.content[0], ...(!parallel && !history ? cache : {}) }] })
  if (history) {
    prompt.push({ role: 'assistant', content: [{ type: 'text', text: reply, ...cache }] })
    prompt.push({ role: 'user', content: [{ type: 'text', text: followUp, ...cache }] })
  }
  if (parallel) {
    prompt.push({ role: 'assistant', content: numbers.map(value => ({
      type: 'tool-call', toolName: tool.name, toolCallId: 'call_' + value, input: { value }, ...(value === 2 ? cache : {}),
    })) })
    prompt.push({ role: 'tool', content: numbers.map(value => ({
      type: 'tool-result', toolName: tool.name, toolCallId: 'call_' + value,
      output: { type: 'text', value: 'result ' + value }, ...(value === 2 ? cache : {}),
    })) })
  }
  const result = await sdk.languageModel(row.id).doStream({
    prompt, maxOutputTokens: scenario === 'default-budget' ? Math.min(row.output, 32_000) : 512,
    ...(hasTools ? { tools: [{ type: 'function', name: tool.name, description: tool.description, inputSchema: tool.parameters }] } : {}),
    providerOptions: name === '@ai-sdk/openai' ? { openai: { store: false } } : {},
  })
  const events = []
  for await (const event of result.stream) {
    if (event.type === 'error') throw event.error
    events.push(event)
  }
  assert.equal(events.at(-1)?.finishReason, 'stop')
  assert.equal(output.length, 1)
  return { ...output[0], reply: events.filter(event => event.type === 'text-delta').map(event => event.delta).join('') }
}

async function fromDsh(row, scenario) {
  const prepared = await adapter.prepareCall(spec.id, row.id)
  const messages = [structuredClone(user)]
  if (scenario === 'history') {
    messages.push({ role: 'assistant', source: { provider: spec.id, model: row.id }, content: [{ type: 'text', text: reply }] })
    messages.push({ role: 'user', content: [{ type: 'text', text: followUp }] })
  }
  if (scenario === 'parallel') {
    messages.push({
      role: 'assistant', source: { provider: spec.id, model: row.id },
      content: numbers.map(value => ({ type: 'tool-call', name: tool.name, id: 'call_' + value, arguments: JSON.stringify({ value }) })),
    })
    for (const value of numbers) messages.push({ role: 'tool', toolCallId: 'call_' + value, content: [{ type: 'text', text: 'result ' + value }] })
  }
  const events = []
  for await (const event of prepared.stream({
    provider: spec.id, model: row.id, messages, signal: AbortSignal.timeout(5000),
    ...(scenario === 'default-budget' ? {} : { maxTokens: 512 }),
    ...(scenario !== 'plain' ? { system: 'sum' } : {}),
    ...(scenario === 'tools' || scenario === 'parallel' ? { tools: [tool] } : {}),
  })) events.push(event)
  assert.ok(events.some(event => event.type === 'text-delta' && event.text.includes('离线测试')), row.id + ' 缺少文本事件')
  assert.equal(events.at(-1)?.reason?.kind, 'stop')
  assert.equal(captured.length, 1)
  return { ...captured.pop(), reply: events.filter(event => event.type === 'text-delta').map(event => event.text).join('') }
}

async function enable() {
  await call('login')
  const activation = await call('setEnabled', { enabled: true })
  if (adapterError) throw adapterError
  assert.ok(activation.registered)
}

async function verifyFailure(row, scenario) {
  failure = scenario
  const prepared = await adapter.prepareCall(spec.id, row.id)
  const events = []
  for await (const event of prepared.stream({
    provider: spec.id, model: row.id, messages: [structuredClone(user)], maxTokens: 512,
    signal: AbortSignal.timeout(5000),
  })) events.push(event)
  assert.equal(events.at(-1)?.reason?.kind, 'error', row.protocol + ' ' + scenario)
  assert.doesNotMatch(JSON.stringify(events), /DO_NOT_SHOW|offline:|timeout/i)
  assert.equal(events.some(event => event.type === 'text-delta'), false)
  assert.equal(captured.length, 1, row.protocol + ' ' + scenario + ' 必须只发一次')
  captured.length = 0
  failure = null
}

try {
  await enable()
  const catalog = await call('models')
  assert.equal(catalog.models.length, 3)
  for (const row of catalog.models) {
    for (const scenario of ['plain', 'tools', 'parallel', 'history', 'default-budget']) {
      const expected = await reference(row, scenario)
      const received = await fromDsh(row, scenario)
      assert.deepEqual(received, expected)
      console.log('一致', row.protocol, scenario, received.method, received.path)
    }
  }
  console.log('15 组方法、路径、查询、JSON 结构及流式文本和正常结束原因匹配。未比较身份、请求头或服务端行为。')
  const problems = [401, 403, 500, 503, 'connection', 'broken-stream', 429]
  for (const row of catalog.models) {
    manager.dispose()
    manager = openManager()
    await enable()
    for (const scenario of problems) await verifyFailure(row, scenario)
    console.log(row.protocol, problems.length, '种异常均只调用一次')
  }
  assert.equal(blocked, 0)
} finally { manager.dispose() }
