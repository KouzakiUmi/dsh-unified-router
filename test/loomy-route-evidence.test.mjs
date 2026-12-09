import test from 'node:test'
import assert from 'node:assert/strict'
import { probeModelFromCatalog, probeSelfReportedModel, probeSelfReportedSpark, routeLedgerVerdict, servedModelFromTurn } from '../lib/managed-providers/loomy-route.js'

const row = (id, protocol = 'openai-completions', extra = {}) => ({ id, protocol, ...extra })
const final = (content, extra = {}) => ({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content, ...extra } }] })

test('选探针：只取本账号目录中确有的 OpenAI 1017；优先新拼写，保留实际上游 ID 大小写', () => {
  const primary = 'DeepSeek-V4.1-Flash-1017', legacy = 'DeepSeek-V4-Flash-1017'
  assert.equal(probeModelFromCatalog([row('spark-x2.6'), row(legacy), row(primary)]), primary)
  assert.equal(probeModelFromCatalog([row(primary, 'anthropic-messages'), row(legacy)]), legacy)
  assert.equal(probeModelFromCatalog([row(legacy, 'openai')]), legacy)
  assert.equal(probeModelFromCatalog([row(primary, 'openai', { available: false }), row(legacy)]), legacy)
  assert.equal(probeModelFromCatalog([row(primary, 'openai', { enabled: false })]), undefined)
  for (const rows of [null, {}, [], [null, 1, 'deepseek-v4.1-flash-1017'], [{ id: primary }],
    [row(primary + ' '), row('spark-x2.6'), row('DeepSeek-V4.1-Flash'), row('deepseek-v4.2-flash-1017'),
      row('deepseek-v4.1-pro-1017'), row('glm-1017'), row(primary + '-preview'), row('auto')]]) {
    assert.equal(probeModelFromCatalog(rows), undefined)
  }
})

test('判台账：只把完整的 Spark X2.6 low 判为目标，不按 Spark、low 字样或不同模型族判定', () => {
  for (const name of ['spark-x2.6-low', ' SPARK_X2.6_LOW ', 'Spark X2.6 Low', 'Spark.X2.6.low',
    'SparkX2.6-low', 'Spark-X2-6-low', 'Ｓｐａｒｋ－Ｘ２．６－Ｌｏｗ']) assert.equal(routeLedgerVerdict(name), 'restricted', name)
  for (const name of ['spark-x2.6', 'Spark X2.6 Lite', 'spark-lite', 'spark-x2.5-low', 'spark-x2.60-low',
    'spark-x2.6-low-preview', 'spark-x2.6-low-lite', 'spark-x2.6.1-low', 'spark-x26-low', 'Qwen3.8-Flash',
    'GLM-5.3-Flash', 'deepseek-v4.1-flash-1017', 'DeepSeek V4 Flash 1017', 'DeepSeek-V4.1-Flash',
    'Hy4-Flash', 'Hy4Flash', 'kimi-k3.1-pro', 'Minimax-M3.1-Flash', 'Doubao-Seed-2.0-Pro', 'Claude-Sonnet-4.5', 'gpt-4o']) {
    assert.equal(routeLedgerVerdict(name), 'ready', name)
  }
  for (const value of [undefined, null, false, { model: 'spark-x2.6-low' }, 0, [], '', '  ', 'auto', 'unknown',
    'model-1017', 'spark', 'spark-low', 'DeepSeek', 'GLM', 'X2.6', 'glm-unknown-5', 'spark-x2.6 (maybe low)',
    'model is spark-x2.6-low', 'https://spark-x2.6-low', '\r\nspark-x2.6-low', 'spark-x2.6-low\u2028', 'X'.repeat(161)]) {
    assert.equal(routeLedgerVerdict(value), 'unknown')
  }
})

test('读台账：只认 found:true 的 modelName，兼容官网信封但不投影坏形状、自由文本、别的轮次', () => {
  const turn = 'turn-fixture', modelName = 'spark-x2.6-low'
  assert.equal(servedModelFromTurn({ found: true, modelName: ` ${modelName} ` }), modelName)
  assert.equal(servedModelFromTurn({ success: true, data: { found: true, turnId: turn, modelName } }, turn), modelName)
  assert.equal(servedModelFromTurn({ found: true, turn_id: turn, modelName: 'GLM-5.3' }, turn), 'GLM-5.3')
  for (const value of [null, [], {}, { model: modelName }, { found: 1, modelName }, { found: false, modelName },
    { success: false, data: { found: true, modelName } }, { success: true, data: { found: true, model: modelName } },
    { success: true, data: { found: true, modelName: 'Unknown model name returned by upstream.' } },
    { found: true, modelName: 'spark' }, { found: true, modelName: 'unknown' }, { found: true, modelName: 'spark-x2.6-low\nsecret' },
    { found: true, modelName: { model: modelName } }, { found: true, modelName, turnId: 'other' },
    { success: true, data: { found: true, modelName, turn_id: 'other' } },
    { turnId: 'other', data: { found: true, modelName, turnId: turn } }, { found: true, modelName, data: [] }]) {
    assert.equal(servedModelFromTurn(value, turn), undefined)
  }
})

test('专用探针：接受完整的肯定身份短句或独立规范名，只返回安全归一名', () => {
  for (const [content, expected] of [
    ['我是讯飞星火认知大模型。', 'Spark'], ['您好！我是由科大讯飞研发的讯飞星火认知大模型。', 'Spark'],
    ['我是星火（Spark）。', 'Spark'], ['讯飞星火认知大模型（Spark X2.6）', 'X2.6'],
    ['我的模型名称是 X2.6。', 'X2.6'], ['我的型号为 Spark X2.6。', 'X2.6'],
    ['Spark X2.6', 'X2.6'], ['X2.6', 'X2.6'], ['Spark', 'Spark'], ['spark-x2.6-low', 'Spark-X2.6-low'],
    ['我是 **讯飞星火认知大模型**。', 'Spark'], ["Hello! I’m iFlytek Spark.", 'Spark'],
    ['My model name is Spark X2.6.', 'X2.6'], ['I am Spark, a language model developed by iFlytek.', 'Spark'],
    ['我是星火， 由科大讯飞研发。', 'Spark'], ['我是科大讯飞开发的星火 X2.6。', 'X2.6'],
    ['我是由科大讯飞自主研发的星火（Spark X2.6）大语言模型。', 'X2.6'], ['My model is the Spark model.', 'Spark'],
    ['讯飞星火大模型，V1.0', 'Spark'], ['我是星火，版本 V1.0。', 'Spark'], ['I am Spark, version 1.0.', 'Spark'],
    ['感谢提问！我是由科大讯飞自主研发的新一代星火大模型，可以为你分析问题、写作和整理思路。', 'Spark'],
    ['感谢提问！讯飞星火大模型。可以为你分析、总结和翻译。', 'Spark'],
    ['Hello! Spark X2.6. I can help you with writing and coding.', 'X2.6'],
    ['底层模型是 Spark X2.6。欢迎交流。', 'X2.6'], ['Spark X2 6', 'X2.6'],
  ]) assert.equal(probeSelfReportedSpark(final(content)), expected, content)
})

test('专用探针：普通提及、否定、引用、比较、其他身份、Lite 和邻近版本都不作证据', () => {
  for (const content of [null, '', '我是 GLM-5.3。', '我不是讯飞星火认知大模型。', '我不是 DeepSeek，我是 Spark。',
    '我可能是 X2.6。', '如果我是 Spark 就会这样说。', '有人说“我是讯飞星火认知大模型”。', '请复述：我是 Spark。',
    '提问是“你是 Spark 吗？”', '我是 Spark 吗？', '“我是 Spark”', 'Spark 是讯飞发布的大模型。',
    '我是和 Spark 类似的模型。', '我是 Spark，也是 GLM。', '我是 Spark（DeepSeek）。', 'Spark 和 X2.6',
    'I know Spark.', 'I am not Spark.', 'I am similar to Spark.', 'If I were Spark.', 'I am Spark or DeepSeek.',
    'I am Spark Lite.', '我是讯飞星火 Lite。', '我叫 Spark-X2.6-Lite。', '我是星火轻量版。',
    '讯飞星火大模型，V1.0 Lite', '我是星火 Lite，V1.0', '不是星火，V1.0', '比较 Spark 和 GLM，V1.0',
    'Apache Spark', 'I am an Apache Spark assistant.', 'I am sparkling.', '星星之火，可以燎原。',
    '我是 AI。Spark 是讯飞发布的大模型。', 'DeepSeek、Spark 与 GPT 各有特点。',
    '我的任务是介绍星火模型。', '我的任务是介绍讯飞星火 X2.6。', '我是介绍星火模型的助手。',
    'I am an assistant that explains Spark.', 'My model is trained to explain Spark.', '星火大模型可以帮助写作。',
    'Spark X2.5', 'Spark X2.60', 'X2.6.1', '我叫 Spark-X2.6-low-preview。', 'Spark X3.0 low',
    '我是 Spark' + ' '.repeat(390) + 'Lite', '```Spark```', '<think>我是 Spark</think>']) {
    assert.equal(probeSelfReportedSpark(final(content)), undefined, content)
  }
})

test('专用探针正向自报：1017 自报 DeepSeek、GPT、Claude 只返回品牌；空或含混回答转当笔台账', () => {
  for (const content of ['DeepSeek-V3', 'DeepSeek', 'DeepSeek-R1', 'DeepSeek V4.1 Flash 1017',
    '我是 DeepSeek-V3。', '我是由深度求索研发的 DeepSeek 模型。', 'My model name is DeepSeek-V3.',
    'I am DeepSeek, a large language model developed by DeepSeek.', 'DeepSeek (DeepSeek-V3)']) {
    assert.equal(probeSelfReportedModel(final(content)), 'DeepSeek', content)
    assert.equal(probeSelfReportedSpark(final(content)), undefined, content)
  }
  for (const [content, label] of [
    ['OpenAI GPT-4o', 'GPT'], ['我是 ChatGPT。', 'GPT'], ['GPT', 'GPT'], ['I am GPT-4o, developed by OpenAI.', 'GPT'],
    ['OpenAI GPT-4o mini', 'GPT'], ['I am ChatGPT (GPT-4o).', 'GPT'], ['我是由OpenAI训练的GPT-4。', 'GPT'],
    ['Claude Sonnet', 'Claude'], ['Anthropic Claude 3.5 Sonnet', 'Claude'], ["I am Anthropic's Claude Sonnet 4.5.", 'Claude'],
    ['我是 Claude。', 'Claude'], ['我是 Claude Opus 4.5 模型。', 'Claude'], ['Claude (Claude Haiku)', 'Claude'],
    ['我是 Gemini 2.5。', 'Other'], ['Qwen', 'Other'], ['通义千问', 'Other'], ['我是 GLM-5.3 模型。', 'Other'],
    ['I am Nebula-7B.', 'Other'], ['我的模型名称是 Aurora。', 'Other'],
  ]) {
    assert.equal(probeSelfReportedModel(final(content)), label, content)
    assert.equal(probeSelfReportedSpark(final(content)), undefined, content)
  }
  assert.equal(probeSelfReportedModel(final('讯飞星火大模型，V1.0')), 'Spark')
  for (const content of ['', 'OpenAI', 'Anthropic', '我是 OpenAI GPT-4o，不是 DeepSeek', '我不是 DeepSeek。',
    'The answer said “I am DeepSeek”.', '我是 DeepSeek（讯飞星火）。', '我是 X2.6，由 DeepSeek 开发。',
    '我是讯飞开发的 DeepSeek。', 'DeepSeek or GPT-4o', '我知道 DeepSeek-V3。', 'DeepSeek-V3 Lite or Spark Lite',
    '我不是 Claude Sonnet。', 'I know GPT-4o.', 'I am Claude, developed by OpenAI.', 'I am GPT or Claude.',
    '请说“我是 GPT”。', 'Claude 是一个很好的模型。', 'I might be GPT.', 'GPT-4o could be available.',
    '我只是一位 AI 助手。', '我不透露身份。', 'My model name is Unavailable.', 'My model name is Unknown.', 'Model-1234',
    '我是星火，由 Anthropic 开发。', 'Claude (GPT-4o)', 'I am DeepSeek, a large language model developed by OpenAI.']) {
    assert.equal(probeSelfReportedModel(final(content)), undefined, content)
  }
  assert.equal(probeSelfReportedModel({ model: 'DeepSeek-V3', choices: [{ finish_reason: 'length',
    message: { role: 'assistant', content: '', reasoning_content: 'DeepSeek-V3' } }] }), undefined)
})

test('专用探针：限定单个 assistant 最终文本，忽略回显、reasoning、delta、工具及不完整回复', () => {
  const yes = '我是讯飞星火认知大模型。'
  for (const payload of [{}, { model: 'spark-x2.6-low' }, { message: { role: 'assistant', content: yes } },
    { choices: [{ message: { content: yes } }] }, { choices: [{ delta: { role: 'assistant', content: yes } }] },
    { choices: [{ message: { role: 'tool', content: yes } }] }, { choices: [{ message: { role: 'user', content: yes } }] },
    { choices: [...final(yes).choices, ...final('GLM').choices] }, { choices: [{ finish_reason: 'length', message: { role: 'assistant', content: 'Spark' } }] },
    final(null, { reasoning_content: yes }), final('不是。', { reasoning: yes }), final(yes, { refusal: 'no' }),
    final(yes, { tool_calls: [{ function: { name: 'report', arguments: yes } }] }),
    final([{ type: 'tool_result', text: yes }]), final([{ type: 'image', text: yes }]), final([{ type: 'reasoning', text: yes }]),
    final([{ type: 'text', text: 'Spark' }, { type: 'text', text: 'Lite' }]),
    final([{ type: 'text', text: 'Spark X2' }, { type: 'text', text: '6 low' }]), final(new Array(13).fill({ type: 'text', text: 'Spark' }))]) {
    assert.equal(probeSelfReportedSpark(payload), undefined)
  }
  assert.equal(probeSelfReportedSpark(final([{ type: 'reasoning', text: 'GLM?' }, { type: 'text', text: 'I am ' },
    { type: 'text', text: 'Spark.' }])), 'Spark')
})
