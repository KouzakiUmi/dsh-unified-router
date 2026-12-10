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