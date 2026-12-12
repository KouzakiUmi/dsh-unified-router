import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Transform } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import vm from 'node:vm'
import { pclCatalog } from '../lib/managed-providers/pcl-catalog.js'
import { pclReadError, pclWallet, pclWindow, readPclAccountPart } from '../lib/managed-providers/pcl-account.js'
import { pclRequestStats, pclResponseStats } from '../lib/managed-providers/pcl-stream.js'
import { comparePclAuthorization } from './pcl-reference-auth.mjs'
import { comparePclForwarding } from './pcl-reference-forward.mjs'
import { checkPclEvents } from './pcl-reference-events.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = value => JSON.parse(JSON.stringify(value))
const archive = process.argv[2]
if (!archive) throw new Error('请提供本地 phanthy-code-launcher-0.4.4.tgz 的路径。此命令不下载文件。')
const file = resolve(archive)
assert.equal(sha(readFileSync(file)), '5773541ceff882d942971e3de499671ed6a57f3b268915fe0d894c7a114c97b4', 'PCL 发行包不匹配')
const bytes = execFileSync('tar', ['-xOf', file, 'package/dist/cli.js'], { windowsHide: true })
assert.equal(sha(bytes), '678143f7f32fb09089382a93835f311bb50e92353e02e32a28aa4ad4a2a4b501', 'PCL 脚本不匹配')
const ranges = [[100, 450], [991, 1206], [13660, 16246], [17959, 19702], [23889, 25173], [25732, 26330], [36576, 36910]]
const extracted = ranges.map(([start, end]) => bytes.subarray(start, end).toString()).join(';\n')
const reference = vm.runInNewContext(extracted + ';({ mt, We, se, kn, it, he, Ze, et })',
  { Qe: Transform, mn: StringDecoder, Buffer }, { contextCodeGeneration: { strings: false, wasm: false }, timeout: 1000 })
const counts = {
  auth: await comparePclAuthorization(bytes), forwarding: await comparePclForwarding(bytes),
  catalog: 0, wallet: 0, windows: 0, accountReads: 0, request: 0, response: 0,
}

function checkCatalog(raw) {
  const normalized = reference.mt(raw)
  const configured = reference.We('opencode', normalized.default_model, 'https://pcl.invalid', 'offline', {}, normalized)
  const actual = JSON.parse(configured.env.OPENCODE_CONFIG_CONTENT)
  const expected = pclCatalog(raw)
  assert.equal(actual.model.split('/').slice(1).join('/'), expected.defaultModel)
  assert.deepEqual(expected.models.map(row => row.id), Array.from(normalized.models, row => row.id))
  for (const { id, npm, ...config } of expected.models) {
    const group = Object.values(actual.provider).find(value => Object.hasOwn(value.models, id))
    assert.equal(group?.npm, npm)
    assert.deepEqual(group.models[id], config)
    assert.deepEqual(group.options, { baseURL: 'https://pcl.invalid/v1', apiKey: 'offline' })
  }
  counts.catalog++
}

const ids = ['claude-test', 'PhAnA-x', 'phanthy-pro', 'phanthy-ultra', 'phanthy-pro-2', 'PhanO-A', 'GPT-test',
  'test-gpt', 'vendor/claude', 'gpt-claude', 'demo', ' with spaces ', '42']
const modalities = [undefined, [], ['bad'], ['image'], ['text', 'image', 'video', 'pdf', 'audio', 'unknown'], ['image', 'text', 'image']]
const windows = [undefined, 0, -4, 9.9, '20000', 8192, 32_000, 200_000, Number.MAX_SAFE_INTEGER + 1]
for (const id of ids) for (const input of modalities) for (const context of windows) {
  checkCatalog({ default_model: id, models: [
    { id, name: 'first' }, null, { id: '   ' }, { id: 'base', label: 'Alt' },
    { id, label: 'updated', limits: { context_window: context, max_output_tokens: context, max_input_tokens: context }, modalities: { input } },
  ] })
  checkCatalog({ default_model: 'absent', models: [
    { id, name: 'preferred', label: 'other', limits: { context_window: -1, max_output_tokens: 0 },
      context_window: context, max_output_tokens: 4096, modalities: { input } },
  ] })
}
for (const raw of [null, {}, { models: [null, { id: '' }] }]) {
  assert.throws(() => reference.mt(raw))
  assert.throws(() => pclCatalog(raw))
  counts.catalog++
}

for (const sources of [null, {}, [], { plan: 0 }, { plan: 5, other: 2 }, { plan: 3, other: null }, { unknown: '9' }]) {
  for (const amount of [undefined, 0, 1.5, '1.5']) {
    for (const wallet of [
      { availableBySource: sources, availablePoints: amount, reservedPoints: 2 },
      { available_by_source: sources, available_points: amount, reserved_points: 0 },
    ]) {
      assert.deepEqual(json(pclWallet({ wallet })), json(reference.kn({ wallet })))
      counts.wallet++
    }
  }
}
for (const total of [undefined, 0, 1.5, 10]) for (const used of [undefined, 0, 4, 20]) for (const remaining of [undefined, 0, 7]) {
  for (const raw of [{ total, used, remaining }, { limit_credits: total, used_credits: used, remaining_credits: remaining, window_kind: 'monthly', resets_at: 'later' }]) {
    assert.deepEqual(json(pclWindow(raw)), json(reference.se(raw)))
    counts.windows++
  }
}
for (const problem of [{}, { name: 'TypeError' }, { name: 'TimeoutError' }, { code: 'ENOTFOUND' },
  { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }, ...[400, 401, 403, 408, 429, 500, 503].map(status => ({ status }))]) {
  assert.deepEqual(pclReadError(problem), json(reference.it(problem)))
  const budgets = async fn => {
    const attempts = []
    await fn(async (part, { timeoutMs }) => { attempts.push([part, timeoutMs]); throw problem }, 'balance').catch(() => {})
    return attempts
  }
  assert.deepEqual(await budgets(readPclAccountPart), await budgets(reference.he))
  counts.accountReads++
}

async function observed(transform, chunks) {
  const received = []
  transform.on('data', chunk => received.push(chunk))
  await new Promise((complete, reject) => {
    transform.once('error', reject).once('end', complete)
    for (const chunk of chunks) transform.write(chunk)
    transform.end()
  })
  assert.deepEqual(Buffer.concat(received), Buffer.concat(chunks))
}

for (const raw of ['', 'not-json', '{}', '{"model":"demo","messages":[{}],"tools":[]}', '{"input":[1,2]}',
  '{"input":"test"}', '{"model":"oversized","input":"' + 'x'.repeat(262_144) + '"}']) {
  const input = Buffer.from(raw)
  let expected = {}
  await observed(reference.Ze(value => { expected = json(value) }), [input])
  assert.deepEqual(pclRequestStats(input), expected)
  counts.request++
}
for (const [contentType, body] of [
  ['application/json', '{"usage":{"prompt_tokens":3,"completion_tokens":5,"total_tokens":8},"choices":[{"finish_reason":"stop"}]}'],
  ['application/json', '{"response":{"status":"completed","usage":{"output_tokens_details":{"reasoning_tokens":6}}}}'],
  ['text/event-stream', 'data: {"message":{"usage":{"input_tokens":8,"cache_read_input_tokens":3}}}\n\ndata: {"delta":{"stop_reason":"结束"},"usage":{"output_tokens":5}}\ndata: {"usage":{"output_tokens":3}}\n\ndata: [DONE]\n'],
  ['text/event-stream', 'data: {"usage":{"prompt_tokens_details":{"cached_tokens":9},"cache_creation_input_tokens":2}}\r\n\r\ndata: {"type":"response.failed"}'],
  ['text/event-stream', 'data: {malformed}\n: keep-alive\ndata: {"error":true}\n\n'],
  ['text/event-stream', 'data: ' + 'x'.repeat(262_145) + '\ndata: {"usage":{"input_tokens":1}}\n'],
]) {
  const payload = Buffer.from(body)
  for (const size of [payload.length, 47, ...(payload.length < 4096 ? [1, 3] : [])]) {
    const chunks = []
    for (let offset = 0; offset < payload.length; offset += size) chunks.push(payload.subarray(offset, offset + size))
    let expected
    await observed(reference.et(contentType, value => { expected = json(value) }), chunks)
    const observer = pclResponseStats(contentType)
    for (const chunk of chunks) observer.push(chunk)
    assert.deepEqual(observer.finish(), expected)
    counts.response++
  }
}
await checkPclEvents(bytes)
console.log('PCL 0.4.4 · 固定发行包离线差分通过', counts, '合计', Object.values(counts).reduce((sum, value) => sum + value, 0))
