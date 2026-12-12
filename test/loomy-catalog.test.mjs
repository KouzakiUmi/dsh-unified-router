import test from 'node:test'
import assert from 'node:assert/strict'
import { channelSpec, isRegisteredChannel } from '../lib/channel-specs.js'
import { publicManagedModel } from '../lib/managed-channel.js'
import { toManagedModelDescriptor } from '../lib/managed-llm.js'
import { loomySpec, parseLoomyModels } from '../lib/managed-providers/loomy.js'

test('Loomy 2.0：带文本输出的行不要求 type，倍率、窗口与 Messages 协议来自结构化字段', () => {
  const [row] = parseLoomyModels({ data: [{ id: 'Demo-Vision', name: '示例 (x9)', protocol: 'anthropic_messages',
    display_multiplier: 0.25, contextWindow: 64_000, outputTokenLimit: 4096,
    capabilities: { input_modalities: ['text', 'image'], output_modalities: ['text'] } }] })
  assert.deepEqual(row, { id: 'Demo-Vision', name: '示例', protocol: 'anthropic-messages',
    rate: 0.25, context: 64_000, output: 4096, attachment: true, reasoning: false, efforts: [], defaultEffort: undefined })
  const pub = publicManagedModel(row)
  assert.equal(pub.protocol, 'anthropic-messages')
  assert.equal(pub.rate, 0.25)
})

test('Loomy 目录：输出模态优先于名称和旧 type；拒绝不可识别的协议，不把图片输入当作生图', () => {
  const rows = parseLoomyModels([
    { id: 'image-aware', protocol: 'openai_chat', modalities: { input: ['image'], output: ['text'] } },
    { id: 'image-only', type: 'chat', capabilities: { output_modalities: ['image'] } },
    { id: 'empty', type: 'chat', modalities: { output: [] } },
    { id: 'unknown', type: 'chat', protocol: 'future' }, { id: 'ambiguous' },
    { id: 'video-only', type: 'video', protocol: 'openai' },
    { id: 'protocol-only', protocol: 'openai' },
    { id: 'legacy', type: 'chat', name: '旧模型（x2.0）', context_length: '128000' },
  ])
  assert.deepEqual(rows.map(r => r.id), ['image-aware', 'protocol-only', 'legacy'])
  assert.equal(rows[0].attachment, true)
  assert.equal(rows[0].protocol, 'openai-completions')
  assert.equal(rows[2].rate, 2)
  assert.equal(rows[2].context, 128000)
})

test('Loomy 目录：倍率不等于免费；缺失价格、过大输出和未声明的思考档不猜', () => {
  const rows = parseLoomyModels([
    { id: 'zero', type: 'chat', display_multiplier: 0 },
    { id: 'not-free', protocol: 'openai', display_multiplier: 0, is_free: false },
    { id: 'free', protocol: 'openai', is_free: true },
    { id: 'invalid', protocol: 'anthropic', name: '示例（x9）', display_multiplier: -1, context_window: 1000, max_tokens: 2000 },
  ])
  assert.deepEqual(rows.map(r => publicManagedModel(r).free), [false, false, true, false])
  assert.equal(rows[0].rate, 0)
  assert.equal(rows[2].rate, null)
  assert.equal(rows[3].rate, null)
  assert.equal(rows[3].output, undefined)
  assert.deepEqual(rows[3].efforts, [])
})

test('Loomy：2.0 会话按目录解析 OpenAI 与 Anthropic 模型，渠道仍未注册', async () => {
  let reads = 0
  const handle = {
    transportScope: {},
    getCredential: async () => ({ auth_mode: 'workspace', access_token: 'fixture', website_session: 'cookie' }),
    fetch: async () => { reads++; return Response.json({ data: [
      { id: 'chat', protocol: 'openai_chat' }, { id: 'msgs', protocol: 'anthropic' }, { id: 'other', type: 'chat', protocol: 'other' },
    ] }) },
  }
  assert.deepEqual((await loomySpec.fetchModels(handle, {})).map(r => r.id), ['chat', 'msgs'])
  assert.equal(reads, 1)
  assert.equal(isRegisteredChannel('loomy'), false)
  assert.equal(channelSpec('loomy').card, false)
})

test('Loomy 兜底与 2026-12-08 四账号目录并集一致', () => {
  const rows = loomySpec.fallbackModels
  assert.deepEqual(rows.map(row => row.id), [
    'spark-x2.6', 'deepseek-v4.1-flash-1017', 'DeepSeek-V4.1-Flash',
    'Hy4-Flash', 'GLM-5.3-Flash', 'qwen3.8-flash', 'auto',
  ])
  for (const row of rows.filter(row => row.id !== 'auto')) {
    assert.deepEqual(row.efforts, ['off', 'low', 'medium', 'high', 'xhigh'])
    assert.equal(row.defaultEffort, 'low')
  }
  assert.equal(rows.find(row => row.id === 'spark-x2.6').attachment, false)
  assert.equal(rows.find(row => row.id === 'Hy4-Flash').attachment, true)
  assert.equal(rows.find(row => row.id === 'deepseek-v4.1-flash-1017').output, 384_000)
  assert.equal(rows.find(row => row.id === 'qwen3.8-flash').rate, 1)
})

test('Loomy 思考档：DSH off 出站映射官方 none，并由 pi-ai 发送 reasoning_effort', () => {
  const descriptor = toManagedModelDescriptor({ id: 'chat', efforts: ['off', 'high'], context: 128_000 }, 'loomy', loomySpec)
  assert.equal(descriptor.thinkingLevelMap.off, 'none')
  assert.equal(descriptor.thinkingLevelMap.high, 'high')
  assert.equal(descriptor.compat.supportsReasoningEffort, true)
  assert.equal(descriptor.compat.thinkingFormat, 'openai')
})

test('Loomy 目录：auto 等缺失容量沿用官方最保守目录窗口', () => {
  const rows = parseLoomyModels({ data: [
    { id: 'auto', protocol: 'openai' },
    { id: 'large', protocol: 'openai', context_length: 128_000, max_output_tokens: 8_000 },
    { id: 'small', protocol: 'openai', context_length: 64_000, max_output_tokens: 4_000 },
  ] })
  assert.equal(rows[0].context, 64_000)
  assert.equal(rows[0].output, 4_000)
})

test('Loomy 目录：已有窗口的模型不补输出，回填组合不得输出大于上下文', () => {
  const rows = parseLoomyModels({ data: [
    { id: 'auto', protocol: 'openai' },
    { id: 'large', protocol: 'openai', context_length: 100_000, max_output_tokens: 13_000 },
    { id: 'small', protocol: 'openai', context_length: 5_000 },
  ] })
  assert.equal(rows[0].context, 5_000)
  assert.equal(rows[0].output, undefined)
  assert.equal(rows[1].output, 13_000)
  assert.equal(rows[2].context, 5_000)
  assert.equal(rows[2].output, undefined)
})
