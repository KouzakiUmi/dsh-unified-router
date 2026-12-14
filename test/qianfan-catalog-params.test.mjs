// 千帆按量目录的两个真实缺陷回归（证据取自 2026-12-02 上游 `/v2/models` 真拉，27 条）：
//   1. `context_length` 是「输入+输出」总预算，直接当上下文窗口会高估一个输出预算；
//      实测 `ctx - max_tokens` 逐条等于原厂窗口（1179648-131072=1048576 等）。
//   2. `type` 词表比「chat」宽：`multimodal` / `image2text` 也是 `/v2/chat/completions`
//      上的对话模型，旧实现只认 `chat`，27 条里只剩 11 条。
import test from 'node:test'
import assert from 'node:assert/strict'
import { apikeyProvider } from '../lib/apikey-providers.js'

const spec = apikeyProvider('qianfan-api')
const row = (id, type, ctx, out, extra = {}) => ({
  id, type, status: 'active', context_length: ctx, max_tokens: out,
  endpoints: ['/v2/chat/completions'], ...extra,
})

test('千帆按量：context_length 减去输出预算才是上下文窗口', () => {
  const parsed = spec.catalog.parse({ data: [
    row('glm-5.3', 'chat', 1179648, 131072),
    row('deepseek-v4-pro', 'chat', 1441792, 393216),
    row('lingdt-3.0-flash', 'chat', 294912, 32768),
    row('ernie-5.5-flash-preview', 'chat', 2097152, 1048576),
    row('qwen3.5-27b', 'image2text', 407552, 65536),
    row('ernie-5.1', 'chat', 248832, 65536),
  ]})
  const byId = Object.fromEntries(parsed.map(model => [model.id, model]))
  assert.equal(byId['glm-5.3'].context, 1048576)
  assert.equal(byId['deepseek-v4-pro'].context, 1048576)
  assert.equal(byId['lingdt-3.0-flash'].context, 262144)
  assert.equal(byId['ernie-5.5-flash-preview'].context, 1048576)
  assert.equal(byId['qwen3.5-27b'].context, 342016)
  assert.equal(byId['ernie-5.1'].context, 183296)
  // 输出上限保持上游原值，不参与减法。
  assert.equal(byId['glm-5.3'].output, 131072)
})

test('千帆按量：multimodal / image2text 也是对话模型，不被丢', () => {
  const parsed = spec.catalog.parse({ data: [
    row('glm-5.3-flash', 'multimodal', 1179648, 131072),
    row('deepseek-v4.1-flash-1017', 'multimodal', 1441792, 393216),
    row('deepseek-v4.1-flash-1214', 'multimodal', 1441792, 393216),
    row('qwen3.5-397b-a17b', 'image2text', 407552, 65536),
  ]})
  assert.deepEqual(parsed.map(model => model.id), [
    'glm-5.3-flash', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214', 'qwen3.5-397b-a17b',
  ])
})

test('千帆按量：embeddings / text2image / video 仍被挡', () => {
  for (const type of ['embeddings', 'text2image', 'video']) {
    const parsed = spec.catalog.parse({ data: [row('fixture-' + type, type, 8192, null)] })
    assert.equal(parsed.length, 0, `type=${type} 不应出现在 chat 目录里`)
  }
})

test('千帆按量：type 缺失按 chat 处理（官方标可选）', () => {
  const parsed = spec.catalog.parse({ data: [{ id: 'no-type', status: 'active', context_length: 1179648, max_tokens: 131072 }] })
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].context, 1048576)
})

test('千帆按量：max_tokens 为 null 时退回 context_length（不编造）', () => {
  const parsed = spec.catalog.parse({ data: [row('null-out', 'chat', 1048576, null)] })
  assert.equal(parsed[0].context, 1048576)
  assert.equal(parsed[0].output, 0)
})
