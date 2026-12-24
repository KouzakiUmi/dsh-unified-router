import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const kernel = new URL('./kernel.mjs', import.meta.url).href
registerHooks({
  resolve(id, context, next) {
    return id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, context)
  },
})
const entry = new URL('../vendor/channel-pack/src/trae.ts', import.meta.url)
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
  platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'],
})
const { parseTraeBatchModelList } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)

/** 构造一条 batch 端点条目；缺省字段按「正常可见的对话模型」补齐。 */
const entryOf = (name, { dev, max, maxMode, effort, channel } = {}) => {
  const item = {
    config_name: name,
    config_switch: true,
    usage: 'chat_completion',
    display_config: { display_name: name },
  }
  const cwt = {}
  if (dev !== undefined) cwt.dev = dev
  if (max !== undefined) cwt.max = max
  if (Object.keys(cwt).length > 0) item.context_window_tokens = cwt
  if (maxMode !== undefined) item.display_config.max_mode = maxMode
  if (effort !== undefined) item.reasoning_effort_config = effort
  return { function: channel, config_info_list: [item] }
}

const one = (body, id) => parseTraeBatchModelList({ function_configs: body }).find(m => m.id === id)

test('TRAE 目录合并：上下文更完整的条目不被末尾空条目覆盖', () => {
  // 真实上游的排布：solo_agent 给 {dev,max} + max_mode:true，
  // solo_work_lite 只给 {dev} + max_mode:false，且后者排在响应更后面。
  const models = [
    entryOf('Doubao-Seed-Evolving', { dev: 256000, max: 1000000, maxMode: true, channel: 'solo_agent' }),
    entryOf('Doubao-Seed-Evolving', { dev: 256000, maxMode: false, channel: 'solo_work_lite' }),
  ]
  const merged = one(models, 'Doubao-Seed-Evolving')
  assert.equal(merged.function, 'solo_agent', '须保留声明更完整的通道')
  assert.equal(merged.maxContextWindow, 1000000, 'Max 窗口不能被空条目抹掉')
  assert.equal(merged.maxMode, true, 'Max 能力位不能被 false 覆盖')
  assert.equal(merged.contextWindow, 256000)

  // 反向顺序（空条目先出现）结果相同：择优与响应顺序无关。
  const reversed = one([...models].reverse(), 'Doubao-Seed-Evolving')
  assert.equal(reversed.function, 'solo_agent')
  assert.equal(reversed.maxContextWindow, 1000000)
})

test('TRAE 目录合并：推理档位优先于上下文完整度', () => {
  // 有档位但无上下文字段的条目仍胜出：档位必须与 function 同源，
  // 不能为了让上下文好看就换成另一条（那样档位会按 support_thinking:false 处理）。
  const models = [
    entryOf('mimo-v2.6-pro', { maxMode: true, channel: 'solo_work_lite' }),
    entryOf('mimo-v2.6-pro', {
      dev: 200000, max: 981504, maxMode: true, channel: 'solo_agent',
      effort: { support_thinking: true, options: ['light', 'high'], default_level: 'high' },
    }),
  ]
  const merged = one(models, 'mimo-v2.6-pro')
  assert.equal(merged.function, 'solo_agent')
  assert.deepEqual(merged.reasoningConfig.options, ['light', 'high'])
  assert.equal(merged.maxContextWindow, 981504)
})

test('TRAE 目录合并：同等完整度按通道优先级，不按响应顺序', () => {
  const models = [
    entryOf('glm-5.3', { dev: 200000, max: 1000000, maxMode: true, channel: 'solo_work_lite' }),
    entryOf('glm-5.3', { dev: 200000, max: 1000000, maxMode: true, channel: 'solo_agent' }),
  ]
  const merged = one(models, 'glm-5.3')
  assert.equal(merged.function, 'solo_agent', '白名单内优先级更靠前的通道胜出')
})

test('TRAE 目录合并：无上下文的条目让位给有上下文的条目', () => {
  const models = [
    entryOf('Doubao-Seed-Evolving', { channel: 'solo_agent', maxMode: true }),
    entryOf('Doubao-Seed-Evolving', { dev: 256000, max: 1000000, maxMode: true, channel: 'solo_work_lite' }),
  ]
  const merged = one(models, 'Doubao-Seed-Evolving')
  assert.equal(merged.contextWindow, 256000, '上下文声明更全的一方胜出')
  assert.equal(merged.function, 'solo_work_lite')
})

test('TRAE 目录合并：solo_coder 优先于 builder_v3（2026-12-17 调整）', () => {
  // 真实上游（2026-12-17 真拉）：minimax-m2.7 / qwen-3.6-plus 同时在两个可调用
  // 通道，倍率相同；solo_coder 声明 200K/32K，builder_v3 只有 116K/16K。
  // 两侧都无推理档位、完整度相同 → 按白名单顺序取 solo_coder 的更大档。
  const models = [
    entryOf('minimax-m2.7', { dev: 116000, channel: 'builder_v3' }),
    entryOf('minimax-m2.7', { dev: 200000, max: 200000, maxMode: true, channel: 'solo_coder' }),
  ]
  const merged = one(models, 'minimax-m2.7')
  assert.equal(merged.function, 'solo_coder')
  assert.equal(merged.contextWindow, 200000)
  // max==dev：Max 能力位保留，但适配器不会据此开 Max 档（max 须严格大于 dev）。
  assert.equal(merged.maxMode, true)
  assert.equal(merged.maxContextWindow, 200000)
  // 反向顺序（builder_v3 先出现）结果相同：择优与响应顺序无关。
  const reversed = one([...models].reverse(), 'minimax-m2.7')
  assert.equal(reversed.function, 'solo_coder')
  assert.equal(reversed.contextWindow, 200000)
})

test('TRAE 目录合并：明确 Max 档严格优先于只有 dev 的条目', () => {
  const max = entryOf('Doubao-Seed-Code', { dev: 256000, max: 1000000, maxMode: true, channel: 'solo_agent' })
  const dev = entryOf('Doubao-Seed-Code', { dev: 512000, maxMode: false, channel: 'solo_work_lite' })
  for (const models of [[dev, max], [max, dev]]) {
    const merged = one(models, 'Doubao-Seed-Code')
    assert.equal(merged.function, 'solo_agent')
    assert.equal(merged.maxContextWindow, 1000000)
    assert.equal(merged.maxMode, true)
  }
})

test('TRAE 目录合并：Max 能力位优先于 dev，Max 数值优先于仅能力位', () => {
  const flag = entryOf('m', { maxMode: true, channel: 'solo_agent' })
  const dev = entryOf('m', { dev: 512000, maxMode: false, channel: 'solo_work_lite' })
  assert.equal(one([dev, flag], 'm').function, 'solo_agent')
  const numeric = entryOf('m', { dev: 256000, max: 1000000, maxMode: true, channel: 'solo_work_lite' })
  const merged = one([numeric, flag], 'm')
  assert.equal(merged.function, 'solo_work_lite')
  assert.equal(merged.maxContextWindow, 1000000)
})
