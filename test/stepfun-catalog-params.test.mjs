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
  assert.equal(flash.defaultEffort, undefined, '上游未声明默认档时不猜 medium')
})

test('StepFun：Step 3.5 Flash 与 2603 只发布官方 low/high，不猜默认档', () => {
  for (const id of ['step-3.5-flash', 'step-3.5-flash-2603']) {
    for (const spec of [apikeyProvider('stepfun'), apikeyProvider('stepfun-api')]) {
      const [row] = spec.catalog.parse({ data: [{ id, model_type: '大语言模型', supported_protocols: ['chat'] }] })
      assert.deepEqual(row.efforts, ['low', 'high'], id)
      assert.equal(row.defaultEffort, undefined, id)
      assert.deepEqual(spec.effortBody('low', row), { reasoning_effort: 'low' })
      assert.deepEqual(spec.effortBody('high', row), { reasoning_effort: 'high' })
      assert.equal(spec.effortBody('medium', row), undefined, id)
    }
  }
})

test('StepFun：Step 5 兜底输出上限按官方 64K，不再沿用旧 128K', () => {
  const row = apikeyProvider('stepfun').fallback.find(item => item.id === 'step-5')
  assert.equal(row.output, 64_000)
  assert.deepEqual(row.efforts, ['low', 'medium', 'high', 'xhigh', 'max'])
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

test('Step Plan 兜底不再发布已停服的 step-5-preview；按量仍保留它的真实规格', () => {
  const plan = apikeyProvider('stepfun')
  assert.equal(plan.fallback.some(row => row.id === 'step-5-preview'), false)
  // 停服公告只针对 Step Plan：按量 API 的 preview 照常可用，策展规格仍补缺字段。
  const [preview] = parse([{ id: 'step-5-preview', model_type: '大语言模型', supported_protocols: ['chat'] }])
  assert.equal(preview.context, 1024000)
  assert.equal(preview.output, 64000)
})

test('StepFun 按量：DeepSeek 关思考发 none、默认 high；项目额度上限 429 不当限流', async () => {
  const { detectApiKeyRateLimit } = await import('../lib/apikey-quota.js')
  const spec = apikeyProvider('stepfun-api')
  // 上游档位表只列 low/high/max 时，策展表补回 off，默认按官方 high。
  const [deepseek] = parse([{ id: 'deepseek-v4.1-flash', model_type: '大语言模型', supported_protocols: ['chat'],
    reasoning_effort_support_list: ['low', 'high', 'max'] }])
  assert.deepEqual(deepseek.efforts, ['off', 'low', 'high', 'max'])
  assert.equal(deepseek.defaultEffort, 'high')
  assert.deepEqual(spec.effortBody('off', deepseek), { reasoning_effort: 'none' })
  assert.deepEqual(spec.effortBody('max', deepseek), { reasoning_effort: 'max' })
  assert.equal(spec.catalog.restore({ id: 'step-router-v1' }), null)
  const reply = code => new Response(JSON.stringify({ error: { code, message: 'limit' } }), { status: 429, headers: { 'content-type': 'application/json' } })
  assert.equal(await detectApiKeyRateLimit(spec, reply('project_credit_limit_exceeded'), 1000), null)
  assert.equal((await detectApiKeyRateLimit(spec, reply('rate_limit_exceeded'), 1000)).reason, 'rpm')
})

test('StepFun 按量：无 model_type 的搜索类条目仍被挡', () => {
  for (const id of ['dr-search-api', 'search-image']) {
    assert.equal(parse([{ id }]).length, 0, `${id} 不应进入 chat 目录`)
  }
})

test('StepFun 按量：上游没给规格字段时回落策展表（不记 0）', () => {
  const [flash] = parse([{ id: 'step-3.5-flash', model_type: '大语言模型', supported_protocols: ['chat'] }])
  assert.equal(flash.context, 262144)
  assert.deepEqual(flash.efforts, ['low', 'high'])
})

test('StepFun 按量：router 始终不发布', () => {
  assert.equal(parse([{ id: 'step-router-v1', model_type: '大语言模型', max_input_tokens: 262144, supported_protocols: ['chat'] }]).length, 0)
})

test('Step Plan：DeepSeek V4.1 Flash 支持 none/low/high/max，默认 high，输出沿用上游 64K', () => {
  const plan = apikeyProvider('stepfun')
  const raw = {
    id: 'deepseek-v4.1-flash', model_type: '大语言模型', max_input_tokens: 1024000,
    max_output_tokens: 64000, enable_vision_input: true, enable_reason: true,
    supported_protocols: ['chat', 'messages', 'responses'],
  }
  const [row] = plan.catalog.parse({ data: [raw] })
  assert.equal(row.name, 'DeepSeek V4.1 Flash')
  assert.equal(row.context, 1024000)
  // 文档标称模型最高 384K，但按工程考虑不把最大值当默认上限，沿用上游 64K。
  assert.equal(row.output, 64000)
  assert.equal(row.attachment, true)
  assert.equal(row.reasoning, true)
  assert.deepEqual(row.efforts, ['off', 'low', 'high', 'max'])
  assert.equal(row.defaultEffort, 'high')
  assert.deepEqual(plan.effortBody('off', row), { reasoning_effort: 'none' })
  assert.deepEqual(plan.effortBody('high', row), { reasoning_effort: 'high' })
  assert.deepEqual(plan.effortBody('max', row), { reasoning_effort: 'max' })
  // 上游将来下发不含 none 的档位表时，策展表的关闭档仍保留。
  const [withList] = plan.catalog.parse({ data: [{ ...raw, reasoning_effort_support_list: ['low', 'high', 'max'] }] })
  assert.deepEqual(withList.efforts, ['off', 'low', 'high', 'max'])
  // 兜底表同样包含新模型。
  const fallback = plan.fallback.find(item => item.id === 'deepseek-v4.1-flash')
  assert.equal(fallback.output, 64000)
  assert.deepEqual(fallback.efforts, ['off', 'low', 'high', 'max'])
})
