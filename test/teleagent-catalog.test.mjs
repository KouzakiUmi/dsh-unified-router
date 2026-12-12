import test from 'node:test'
import assert from 'node:assert/strict'
import { teleAgentCatalog, TELEAGENT_FALLBACK_MODELS } from '../lib/managed-providers/teleagent-data.js'

const grouped = groups => ({ schemaVersion: 1, version: 'fixture', lang: 'zh', groups })
const sample = {
  modelID: 'chat-pro', displayName: '智能', limits: { context: 600000, input: 560000, output: 12345 },
  behavior: { toolStream: true }, creditMultiplier: '0.75',
}

test('TeleAgent 远端声明优先于固定表，预设只覆盖预置组的上下文和输入长度', () => {
  const catalog = grouped([
    { kind: 'preset', models: [sample] },
    { category: 'frontier', models: [{ ...sample, modelID: 'xing4.1-preview' }] },
  ])
  const [usual] = teleAgentCatalog(catalog, { presetContextLength: 123456 })
  assert.deepEqual([usual.contextWindow, usual.maxInputLength, usual.maxOutputLength], [600000, 560000, 12345])
  assert.equal(usual.toolStream, true)
  assert.equal(usual.rate, 0.75)
  const [preset, frontier] = teleAgentCatalog(catalog, { presetContextLength: 1000000 })
  assert.deepEqual([preset.contextWindow, preset.maxInputLength, preset.maxOutputLength], [1000000, 1000000, 12345])
  assert.deepEqual([frontier.contextWindow, frontier.maxInputLength, frontier.maxOutputLength], [600000, 560000, 12345])
  assert.equal(frontier.contextOptions, undefined)
  assert.equal(TELEAGENT_FALLBACK_MODELS.find(row => row.id === frontier.id).maxInputLength, 896000)
})

test('TeleAgent 兼容扁平目录、旧字段及工具选项优先级，只投影已知公开字段', () => {
  const rows = teleAgentCatalog({ language: 'zh-CN', models: [
    { category: 'preset', id: 'chat-pro', order: 2, options: { tool_stream: false } },
    { category: 'frontier', model: 'fixture-vision', order: 1, display_name: '图片模型',
      context_limit: { context: 100000, output: 8192, input: 90000 }, points_multiplier: ' 0 ',
      capabilities: { input: { text: true, image: true } }, options: { tool_stream: false },
      behavior: { toolStream: true, unknown: 'private' }, headers: { private: 'private' }, url: 'private' },
    { category: 'preset', modelID: 'fixture-default' },
  ] })
  assert.deepEqual(rows.map(row => row.id), ['fixture-vision', 'chat-pro', 'fixture-default'])
  assert.deepEqual(rows[0], {
    id: 'fixture-vision', name: '图片模型', contextWindow: 100000, maxOutputLength: 8192, maxInputLength: 90000,
    rate: 0, attachment: true, toolStream: true, protocol: 'openai-completions',
  })
  assert.equal(rows[1].toolStream, undefined)
  assert.equal(rows[2].toolStream, true)
  assert.equal(rows[2].contextWindow, 400000)
  assert.equal(rows[2].maxOutputLength, 65536)
})

test('TeleAgent 组和模型按序排列，同名保留首个有效条目，不发布私有模型和坏行', () => {
  const rows = teleAgentCatalog(grouped([
    { order: 3, category: 'preset', models: [{ ...sample, displayName: '重复' }] },
    null, { category: 'unknown', models: [{ ...sample, modelID: 'unexpected' }] },
    { category: 'frontier', order: 1, models: [
      null, { ...sample, limits: { context: -1 } },
      ...['constructor', '__proto__', 'bad:path', 'Bad', 'a'.repeat(65), 'chat-lite', 'chat-nano',
        'tele-safety-answer'].map(modelID => ({ ...sample, modelID })),
      { ...sample, order: 3, behavior: { toolStream: 'true' } },
      { order: 1, modelID: 'qwen4-max', limits: { output: 12345 } },
    ] },
  ]))
  assert.deepEqual(rows.map(row => row.id), ['qwen4-max', 'chat-pro'])
  assert.equal(rows[0].contextWindow, 200000)
  assert.equal(rows[0].maxOutputLength, 12345)
  assert.equal(rows[1].name, '智能')
  assert.equal(rows[1].toolStream, undefined)
  assert.equal(rows[1].contextOptions, undefined)
})

test('TeleAgent 明确空目录可撤回模型，未知版本、损坏或全部无效时保留缓存', () => {
  assert.deepEqual(teleAgentCatalog(grouped([])), [])
  assert.deepEqual(teleAgentCatalog(grouped([{ category: 'preset', models: [] }])), [])
  assert.deepEqual(teleAgentCatalog({ version: 'fixture', models: [] }), [])
  for (const bad of [
    null, {}, { groups: [] }, { models: [] }, { ...grouped([]), version: ' ' },
    { ...grouped([]), schemaVersion: 2 }, grouped([{}]), grouped([{ category: 'preset', models: null }]),
    { version: 'fixture', models: [{ model: 'unknown' }] },
    grouped([{ category: 'preset', models: [{ modelID: 'chat-lite' }] }]),
    grouped([{ category: 'frontier', models: [{ ...sample, limits: { context: 20, input: 21, output: 5 } }] }]),
    grouped([{ category: 'frontier', models: [{ ...sample, limits: { output: 0 } }] }]),
  ]) assert.equal(teleAgentCatalog(bad), null)
})
