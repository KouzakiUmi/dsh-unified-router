// StepFun API · 按量目录的回归（字段取自 2026-12-02 上游 /v1/models 真拉，39 条）。
//
// 两个真实缺陷：
//   1. 旧实现用**词元黑名单**（audio/tts/asr/gui/1x…）近似判定 chat 模型，
//      既误伤也漏判：`step-gui` 是 `大语言模型` + `supported_protocols:["chat",…]`
//      却被 `gui` 词元挡掉；`step-1o-turbo-vision` 是 `大语言模型` + `["chat"]`。
//      上游的权威判据是 `model_type` 与 `supported_protocols`。
//   2. 旧实现完全忽略上游规格字段（`max_input_tokens` / `max_output_tokens` /
//      `enable_reason` / `reasoning_effort_support_list` / `enable_vision_input`），
//      只用本地策展表，于是表外模型 ctx/out 记 0。
import test from 'node:test'
import assert from 'node:assert/strict'
import { apikeyProvider } from '../lib/apikey-providers.js'

const spec = apikeyProvider('stepfun-api')
const parse = rows => spec.catalog.parse({ data: rows })

test('StepFun 按量：model_type / supported_protocols 是权威判据', () => {
  const parsed = parse([
    { id: 'step-gui', model_type: '大语言模型', max_input_tokens: 262144, enable_vision_input: true, enable_reason: true, supported_protocols: ['chat', 'messages', 'responses'] },
    { id: 'step-1o-turbo-vision', model_type: '大语言模型', max_input_tokens: 32000, enable_vision_input: true, enable_reason: false, supported_protocols: ['chat'] },
    { id: 'step-tts-mini', model_type: '语音合成' },
    { id: 'step-asr', model_type: '语音识别' },
    { id: 'step-1o-audio', model_type: '实时语音' },
  ])
  assert.deepEqual(parsed.map(row => row.id), ['step-gui', 'step-1o-turbo-vision'])
})

test('StepFun 按量：上游规格字段优先于本地策展表', () => {
  const [vision, preview] = parse([
    { id: 'step-1o-turbo-vision', model_type: '大语言模型', max_input_tokens: 32000, enable_vision_input: true, enable_reason: false, supported_protocols: ['chat'] },
    { id: 'step-5-preview', model_type: '大语言模型', max_input_tokens: 1024000, max_output_tokens: 64000, enable_vision_input: true, enable_reason: true, supported_protocols: ['chat', 'messages', 'responses'], reasoning_effort_support_list: ['low', 'medium', 'high'] },
  ])
  // 表外模型：上游给了 ctx 就不再记 0。
  assert.equal(vision.context, 32000)
  assert.equal(vision.attachment, true)
  assert.deepEqual(vision.efforts, [], 'enable_reason:false 不开思考')
  // 上游输出上限覆盖策展表。
  assert.equal(preview.context, 1024000)
  assert.equal(preview.output, 64000)
  assert.deepEqual(preview.efforts, ['low', 'medium', 'high'])
})

test('StepFun 按量：reasoning_effort_support_list 决定档位', () => {
  const [flash] = parse([
    { id: 'step-3.5-flash', model_type: '大语言模型', max_input_tokens: 262144, enable_reason: true, supported_protocols: ['chat', 'messages'], reasoning_effort_support_list: ['low', 'medium', 'high'] },
  ])
  assert.deepEqual(flash.efforts, ['low', 'medium', 'high'])
  assert.equal(flash.defaultEffort, 'medium')
})

test('StepFun 按量：完整发布上游 xhigh/max，并无档位表时保留会思考能力', () => {
  const [step5, gui] = parse([
    { id: 'step-5', model_type: '大语言模型', max_input_tokens: 1024000, max_output_tokens: 64000, enable_reason: true, supported_protocols: ['chat'], reasoning_effort_support_list: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'step-gui', model_type: '大语言模型', enable_reason: true, supported_protocols: ['chat'] },
  ])
  assert.deepEqual(step5.efforts, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(step5.reasoning, true)
  assert.deepEqual(gui.efforts, [])
  assert.equal(gui.reasoning, true)
})

test('Step Plan 兜底沿用已采样的 step-5-preview 真实规格', () => {
  const plan = apikeyProvider('stepfun')
  const preview = plan.fallback.find(row => row.id === 'step-5-preview')
  assert.equal(preview.context, 1024000)
  assert.equal(preview.output, 64000)
})

test('StepFun 按量：无 model_type 的搜索类条目仍被挡', () => {
  for (const id of ['dr-search-api', 'search-image']) {
    assert.equal(parse([{ id }]).length, 0, `${id} 不应进入 chat 目录`)
  }
})

test('StepFun 按量：上游没给规格字段时回落策展表（不记 0）', () => {
  const [flash] = parse([{ id: 'step-3.5-flash', model_type: '大语言模型', supported_protocols: ['chat'] }])
  assert.equal(flash.context, 262144)
  assert.deepEqual(flash.efforts, ['low', 'medium', 'high'])
})

test('StepFun 按量：router 始终不发布', () => {
  assert.equal(parse([{ id: 'step-router-v1', model_type: '大语言模型', max_input_tokens: 262144, supported_protocols: ['chat'] }]).length, 0)
})