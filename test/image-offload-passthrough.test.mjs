// IMAGE_OFFLOAD_REQUIRED 透传回归。
//
// 背景（真实事故，dsh-volcengine-provider 0.2.25 已修）：宿主 pi-ai 适配器在请求
// 图片超预算时抛 `LlmError.fromFailure({ code: 'IMAGE_OFFLOAD_REQUIRED', message,
// offloadImages: N })`。宿主的 `@deepseek-ai/dsh-compaction-image-offload` 只认
// `failure.offloadImages`；任何一层「重建错误对象」都会丢掉 `failure`，于是不会卸载
// 图片，本轮直接以该错误结束。
//
// 本仓库的对应风险点是流包装层（`makeStreamWrapper` 等）。这里锁死两件事：
// ① 包装层必须**原样重抛同一个错误对象**（不重建、不挑字段）；
// ② 源码里不得出现 `new LlmError(` 这类重建写法（本仓库不该持有该构造函数）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { AsyncLocalStorage } from 'node:async_hooks'
import { makeStreamWrapper } from '../lib/apikey-llm.js'

const root = fileURLToPath(new URL('..', import.meta.url))

// 带 failure 的真实契约桩：字段形状与 @deepseek-ai/dsh-llm 的 LlmError.failure 一致。
function offloadFailure(offloadImages, extra = {}) {
  const failure = { message: 'x', code: 'IMAGE_OFFLOAD_REQUIRED', offloadImages, ...extra }
  return Object.assign(new Error('x'), { name: 'LlmError', failure })
}

async function* sourceThrowing(error) {
  yield { type: 'start' }
  throw error
}

test('makeStreamWrapper 原样透传带 failure 的错误（offloadImages 不丢）', async () => {
  const requestContext = new AsyncLocalStorage()
  const wrap = makeStreamWrapper(requestContext)
  const failure = offloadFailure(10, { status: 429, requestId: 'req-fixture' })
  const options = { model: { id: 'fixture' } }

  const run = async () => {
    for await (const _ of wrap(sourceThrowing(failure), options)) { /* drain */ }
  }
  await assert.rejects(run, error => {
    // 同一个对象，不是重建的副本。
    assert.equal(error, failure)
    assert.equal(error.failure.code, 'IMAGE_OFFLOAD_REQUIRED')
    assert.equal(error.failure.offloadImages, 10)
    assert.equal(error.failure.status, 429)
    assert.equal(error.failure.requestId, 'req-fixture')
    return true
  })
})

test('包装层不得重建错误：源码里没有 new LlmError(', async () => {
  const files = [
    'lib/apikey-llm.js', 'lib/workbuddy-llm.js', 'lib/managed-llm.js',
    'lib/cot-loop-guard/stream.js', 'lib/quota-call-account.js',
    'vendor/sensenova-token-plan/llm-adapter-core.js',
  ]
  for (const rel of files) {
    const source = readFileSync(new URL(rel, `file://${root}`), 'utf8')
    assert.doesNotMatch(source, /new\s+LlmError\s*\(/, `${rel} 不得重建 LlmError（会丢 failure.offloadImages）`)
  }
})

test('429 重判层保留 failure 的其余字段（只改 code）', async () => {
  // reclassifyFinish 的形状：`{ ...failure, code: RATE_LIMIT }`。
  // 这里锁死「展开而非替换」的写法，防止有人改成只写 `{ code }`。
  const source = readFileSync(new URL('vendor/sensenova-token-plan/llm-adapter-core.js', `file://${root}`), 'utf8')
  assert.match(source, /\.\.\.failure,\s*\n\s*code:\s*CODE\.RATE_LIMIT/, '重判必须展开原 failure，只覆盖 code')
  assert.doesNotMatch(source, /failure:\s*\{\s*\n\s*code:\s*CODE\.RATE_LIMIT\s*\n\s*\}/, '不得只写 code 丢掉其余字段')
})

test('图片预算声明保留宿主默认的 maxRequestImages（不擅自调高）', async () => {
  const source = readFileSync(new URL('vendor/sensenova-token-plan/llm-adapter-core.js', `file://${root}`), 'utf8')
  // imageBudgets() 只声明总量/分摊/单图上限；maxRequestImages 沿用宿主默认 50。
  assert.match(source, /maxRequestImageBytes:\s*20971520/)
  assert.match(source, /requestImageBudgetCount:\s*20/)
  assert.doesNotMatch(source, /maxRequestImages\s*:/, '在确认上游限制前不得自行声明 maxRequestImages')
})