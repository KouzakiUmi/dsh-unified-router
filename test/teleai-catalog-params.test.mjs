// 天翼 Chat Completions 官方参数回归（2027-01-02 核查）：
// reasoning_effort 不支持，思考开关走 chat_template_kwargs.enable_thinking。
import test from 'node:test'
import assert from 'node:assert/strict'
import { apikeyProvider } from '../lib/apikey-providers.js'

const spec = apikeyProvider('teleai')
const parse = rows => spec.catalog.parse({ data: rows })

test('天翼：官方大写模型 ID 的大小写归一后发布思考开关与视觉能力', () => {
  const rows = parse([
    { id: 'Xing4.1-Preview', protocols: ['openai'] },
    { id: 'Xing4.0-29B-A4B', protocols: ['openai'] },
    { id: 'TeleChat3-438B-A24B', protocols: ['openai'] },
    { id: 'Xing4.0-29B-Intent', protocols: ['openai'] },
    { id: 'Xing-VL2.0', protocols: ['openai'] },
  ])
  assert.equal(rows.length, 5)
  for (const row of rows.slice(0, 4)) {
    assert.deepEqual(row.efforts, ['off', 'high'], row.id)
    assert.equal(row.defaultEffort, 'high', row.id)
    assert.equal(row.reasoning, true, row.id)
  }
  assert.equal(rows[4].attachment, true)
  assert.deepEqual(rows[4].efforts, [])
})

test('天翼：off/high 只发 enable_thinking，绝不发不支持的 reasoning_effort', () => {
  const [row] = parse([{ id: 'Xing4.1-Preview', protocols: ['openai'] }])
  assert.deepEqual(spec.effortBody('off', row), { chat_template_kwargs: { enable_thinking: false } })
  assert.deepEqual(spec.effortBody('high', row), { chat_template_kwargs: { enable_thinking: true } })
  assert.equal(spec.effortBody('low', row), undefined)
  assert.equal(spec.effortBody('medium', row), undefined)
})

test('天翼：缺字段不编造，协议与媒体反例仍被过滤', () => {
  const [unknown] = parse([{ id: 'Future-Chat', protocols: ['openai'] }])
  assert.equal(unknown.context, 0)
  assert.equal(unknown.output, 0)
  assert.equal('attachment' in unknown, false)
  assert.deepEqual(unknown.efforts, [])
  assert.deepEqual(parse([
    { id: 'Xing-Video2.0', protocols: ['video_synthesis'] },
    { id: 'TeleOCR-Parse', protocols: ['openai'] },
    { id: 'No-Protocol' },
  ]), [])
  assert.deepEqual(parse([]), [])
})

test('天翼：旧缓存恢复时重算思考方言与视觉能力', () => {
  const restored = spec.catalog.restore({
    id: 'Xing4.1-Preview', context: 1024000, output: 128000,
    efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'medium', reasoning: true,
  })
  assert.deepEqual(restored.efforts, ['off', 'high'])
  assert.equal(restored.defaultEffort, 'high')
  assert.equal(spec.catalog.restore({ id: 'Xing-VL2.0', efforts: ['off', 'high'] }).attachment, true)
})
