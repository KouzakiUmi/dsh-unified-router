/**
 * TRAE 离线兜底目录（2026-12-16 全通道重采）+ 纯兜底适配器行为回归。
 *
 * ## 为什么需要它
 *
 * 旧兜底表只有 2026-11-18 单 `solo_agent` 通道的 20 条精选，且不表达通道与 Max：
 * - `solo_coder` / `chat_v3` / `builder_v3` / `git_ai` 等通道模型在纯离线时
 *   被 `channelFor` 发往默认 `solo_work_lite`，上游回流 `4001 param is invalid`；
 * - 策展表没有 Max 字段，纯离线（无远端/缓存目录）时 `maxModeSupportFor` 恒为
 *   undefined，1M 上下文与逐条输出上限全部失效。
 *
 * 本表已按本机 2026-12-16 23:58 的 `trae-catalog.json`（39 个可调用模型、七个
 * 通道）重采，并保留 1 个当时已下架的历史 id（`Doubao-Seed-Evolving`）。
 *
 * 本文件**不读**本机快照路径（CI / 其他机器不存在），只锁生成结果的契约：
 * 数量、唯一性、通道白名单、窗口/Max/输出字段，以及适配器在「无 catalogFile、
 * 无 fetchRemoteModels」的纯兜底实例上的实际行为。
 *
 * 红线：在线/缓存目录里出现过某模型（remoteMeta 有该 id）时，Max 只信远端，
 * 即使远端判 false/缺字段也**绝不**回退策展 Max（避免给上游未标记模型伪造
 * `strategy=max`）。该分支在本文件末尾单独锁死。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import {
  TRAE,
  TRAE_CHANNELS,
  TRAE_SUBSCRIPTION_ONLY_MODELS,
} from '../vendor/channel-pack/src/trae-product.ts'

// 与 trae-stream-regression.test.mjs 同一套现场 bundle：把 vendor TS 连同
// 相对路径的 lib/catalog-cache.js 打成 ESM，@deepseek-ai/* 重定向到测试 kernel。
const kernel = new URL('./kernel.mjs', import.meta.url).href
registerHooks({
  resolve(id, context, next) {
    return id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, context)
  },
})
const entry = new URL('../vendor/channel-pack/src/trae-adapter.ts', import.meta.url)
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
  platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'],
})
const { TraeAdapter } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)

// 显式打开 Max 总开关，隔离运行环境里可能存在的 DSH_TRAE_MAX_MODE=0。
function offlineAdapter() {
  return new TraeAdapter({ product: { ...TRAE, maxMode: true } })
}

const byId = id => TRAE.fallbackModels.find(model => model.id === id)

test('兜底表结构：40 条、id 唯一、通道合法、窗口/Max 字段自洽', () => {
  const models = TRAE.fallbackModels
  // 39（2026-12-16 远端可调用目录）+ 1（历史保留 Doubao-Seed-Evolving）。
  assert.equal(models.length, 40)

  const ids = models.map(model => model.id)
  assert.equal(new Set(ids).size, ids.length, '兜底模型 id 不得重复')

  for (const model of models) {
    assert.equal(typeof model.id, 'string')
    assert.ok(model.id.length > 0)
    assert.equal(typeof model.name, 'string')
    assert.ok(model.name.length > 0, `${model.id} 缺展示名`)
    assert.ok(Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0,
      `${model.id} contextWindow 必须是正整数`)
    // 2026-12-16 重采后每条（含历史保留条目）都必须带白名单通道。
    assert.ok(typeof model.channel === 'string' && TRAE_CHANNELS.includes(model.channel),
      `${model.id} 的 channel ${String(model.channel)} 不在 TRAE_CHANNELS 白名单`)

    if (model.maxMode === true) {
      assert.ok(Number.isSafeInteger(model.maxContextWindow) && model.maxContextWindow > model.contextWindow,
        `${model.id} 标了 maxMode 就必须有严格大于常规窗口的 maxContextWindow`)
      assert.ok(Number.isSafeInteger(model.maxModeOutputTokens) && model.maxModeOutputTokens > 0,
        `${model.id} 标了 maxMode 就必须有正整数 maxModeOutputTokens`)
    } else {
      // 没标 Max 的条目不得夹带 maxContextWindow（判定函数也不会给它开档）。
      assert.equal(model.maxContextWindow, undefined, `${model.id} 不应声明 maxContextWindow`)
      assert.equal(model.maxModeOutputTokens, undefined, `${model.id} 不应声明 maxModeOutputTokens`)
    }
  }
})

test('兜底表同步 2026-12-17 版本码 20261217 快照：六通道分组计数与关键模型字段', () => {
  const countChannel = channel => TRAE.fallbackModels.filter(m => m.channel === channel).length
  // solo_agent 远端 23 条 + 历史保留的 Evolving = 24。
  assert.equal(countChannel('solo_agent'), 24)
  // 2026-12-17：minimax-m2.7 / qwen-3.6-plus 由 builder_v3 改落 solo_coder（更大档、同倍率）。
  assert.equal(countChannel('solo_coder'), 11)
  assert.equal(countChannel('builder_v3'), 1)
  // 2026-12-17 版本码升级：原 chat_v3 的 2.2-turbo / 1214 在新目录里落 solo_agent。
  assert.equal(countChannel('chat_v3'), 0)
  assert.equal(countChannel('git_ai'), 2)
  assert.equal(countChannel('code_reviewer'), 1)
  assert.equal(countChannel('code_review_summary'), 1)

  const flash1214 = byId('deepseek-v4.1-flash-1214')
  assert.ok(flash1214)
  assert.equal(flash1214.channel, 'solo_agent')
  assert.equal(flash1214.contextWindow, 350_000)
  assert.equal(flash1214.maxMode, true)
  assert.equal(flash1214.maxContextWindow, 1_064_000)
  assert.equal(flash1214.maxModeOutputTokens, 128_000)
  assert.equal(flash1214.maxOutputTokens, undefined)
  assert.equal(flash1214.multimodal, true)

  for (const id of ['glm-5.4', 'minimax-m4', 'minimax-m4-highspeed']) {
    const model = byId(id)
    assert.ok(model, `缺少 ${id}`)
    assert.equal(model.channel, 'solo_agent')
    assert.equal(model.contextWindow, 350_000)
    assert.equal(model.maxContextWindow, 1_064_000)
    assert.equal(model.maxModeOutputTokens, 128_000)
  }

  // mimo 两型的 Max 窗口比主力少 18496（1064000-18496=1045504），不是整数 1M。
  assert.equal(byId('mimo-v2.6-pro').maxContextWindow, 1_045_504)
  assert.equal(byId('mimo-v2.6-flash').maxContextWindow, 1_045_504)

  // 有 max_mode 标记但 max 窗口等于 dev / 缺 max 窗口的 10 个模型不得开离线 Max。
  for (const id of [
    'Doubao-Seed-2.0-Code', 'glm-5.1', 'glm-5v-turbo', 'glm-5',
    'DeepSeek-V4-Flash', 'DeepSeek-V4-Pro', 'kimi-k2.5', 'kimi-k2.6',
    'qwen-3.5', 'deepseek-V3.1',
  ]) {
    assert.equal(byId(id).maxContextWindow, undefined, `${id} 不应有离线 Max 窗口`)
  }

  // 2026-12-17 通道优先级调整：两模型取 solo_coder 的 200K，常规输出走产品级 32000。
  assert.equal(byId('minimax-m2.7').channel, 'solo_coder')
  assert.equal(byId('minimax-m2.7').contextWindow, 200_000)
  assert.equal(byId('minimax-m2.7').maxOutputTokens, undefined)
  assert.equal(byId('minimax-m2.7').multimodal, false)
  assert.equal(byId('qwen-3.6-plus').channel, 'solo_coder')
  assert.equal(byId('qwen-3.6-plus').contextWindow, 200_000)
  assert.equal(byId('qwen-3.6-plus').multimodal, true)
  // max_mode 标记虽真，但 max==dev / 缺 max，不得开离线 Max。
  assert.equal(byId('minimax-m2.7').maxContextWindow, undefined)
  assert.equal(byId('qwen-3.6-plus').maxContextWindow, undefined)
  // 非 Max 的小窗口通道模型：常规输出上限逐条落表。
  assert.equal(byId('deepseek-V3').channel, 'git_ai')
  assert.equal(byId('deepseek-V3').maxOutputTokens, 4_096)
  assert.equal(byId('glm-4.7').channel, 'code_review_summary')
  assert.equal(byId('glm-4.7').maxOutputTokens, 16_000)

  // 旧表把 Doubao-Seed-2.1-Pro 误记为 solo_agent / 256K；今晚快照是 builder_v3 / 116K。
  const pro = byId('Doubao-Seed-2.1-Pro')
  assert.equal(pro.channel, 'builder_v3')
  assert.equal(pro.contextWindow, 116_000)

  // doubao-seed-2.2-turbo 在 solo_agent、256K，但没有更大的 Max 窗口。
  const turbo22 = byId('doubao-seed-2.2-turbo')
  assert.equal(turbo22.channel, 'solo_agent')
  assert.equal(turbo22.contextWindow, 256_000)
  assert.equal(turbo22.maxContextWindow, undefined)

  // TRAE 渠道以上游结构化字段为权威：glm-5.3 今晚仍 multimodal=false，
  // 不得因其他渠道（如 Raccoon）的视觉证据在这里翻成 true。
  assert.equal(byId('glm-5.3').multimodal, false)

  // 订阅限定集合的 4 个 id 都在表内且冗余挂标；集合本身仍是唯一权威。
  assert.equal(TRAE_SUBSCRIPTION_ONLY_MODELS.size, 4)
  for (const id of TRAE_SUBSCRIPTION_ONLY_MODELS) {
    assert.equal(byId(id)?.subscriptionOnly, true, `${id} 兜底条目应冗余挂订阅标`)
  }

  // 已下架的历史 id 仍保留、可离线展示，且不被误标订阅/Max。
  const evolving = byId('Doubao-Seed-Evolving')
  assert.ok(evolving)
  assert.equal(evolving.channel, 'solo_agent')
  assert.equal(evolving.subscriptionOnly, undefined)
  assert.equal(evolving.maxContextWindow, undefined)
})

test('纯兜底适配器：目录行数、Max 判定、通道选择与输出预算', () => {
  const adapter = offlineAdapter()

  // 无 catalogFile / fetchRemoteModels：remoteModels 保持 undefined，走静态兜底。
  const rows = adapter.listAllModels()
  assert.equal(rows.length, TRAE.fallbackModels.length)
  assert.ok(rows.some(row => row.id === 'Doubao-Seed-Evolving'))

  // Max 支持：真 Max 模型给窗口值。
  assert.equal(adapter.maxModeSupportFor('glm-5.4'), 1_064_000)
  assert.equal(adapter.maxModeSupportFor('deepseek-v4.1-flash-1214'), 1_064_000)
  assert.equal(adapter.maxModeSupportFor('mimo-v2.6-pro'), 1_045_504)
  // 无更大窗口 / 无 max 标记的模型不开 Max。
  assert.equal(adapter.maxModeSupportFor('doubao-seed-2.2-turbo'), undefined)
  assert.equal(adapter.maxModeSupportFor('minimax-m2.7'), undefined)
  assert.equal(adapter.maxModeSupportFor('glm-5'), undefined)
  assert.equal(adapter.maxModeSupportFor('qwen-3.5'), undefined)
  assert.equal(adapter.maxModeSupportFor('不存在的模型-id'), undefined)

  // 通道：用兜底条目自带 channel，未知 id 回退产品默认 solo_work_lite。
  assert.equal(adapter.channelFor('deepseek-v4.1-flash-1214'), 'solo_agent')
  assert.equal(adapter.channelFor('minimax-m2.7'), 'solo_coder')
  assert.equal(adapter.channelFor('qwen-3.6-plus'), 'solo_coder')
  assert.equal(adapter.channelFor('deepseek-V3'), 'git_ai')
  assert.equal(adapter.channelFor('deepseek-V3.1'), 'code_reviewer')
  assert.equal(adapter.channelFor('glm-4.7'), 'code_review_summary')
  assert.equal(adapter.channelFor('glm-5.4'), 'solo_agent')
  assert.equal(adapter.channelFor('完全未知的模型'), TRAE.function)
  assert.equal(TRAE.function, 'solo_work_lite')

  // 输出上限：Max 模型默认跟随全局开关 → 取 __max 的 128000（不被 64K clamp 改）；
  // 常规模型取逐条 maxOutputTokens；未逐条声明的主流模型回退产品级 32000。
  assert.equal(adapter.maxOutputTokensFor('glm-5.4'), 128_000)
  assert.equal(adapter.maxOutputTokensFor('deepseek-v4.1-flash-1214'), 128_000)
  assert.equal(adapter.maxOutputTokensFor('mimo-v2.6-pro'), 128_000)
  assert.equal(adapter.maxOutputTokensFor('doubao-seed-2.2-turbo'), 32_000)
  assert.equal(adapter.maxOutputTokensFor('minimax-m2.7'), 32_000)
  assert.equal(adapter.maxOutputTokensFor('qwen-3.6-plus'), 32_000)
  assert.equal(adapter.maxOutputTokensFor('deepseek-V3'), 4_096)
  assert.equal(adapter.maxOutputTokensFor('glm-4.7'), 16_000)

  // listAllModels 行投影：Max 行带能力三元组，非 Max 行不带 maxModeCapable。
  const glmRow = rows.find(row => row.id === 'glm-5.4')
  assert.equal(glmRow.maxModeCapable, true)
  assert.equal(glmRow.maxModeContextWindow, 1_064_000)
  assert.equal(glmRow.regularContextWindow, 350_000)
  assert.equal(glmRow.contextWindow, 1_064_000) // Max 默认开 → 本次生效 Max 档
  assert.equal(glmRow.maxTokens, 128_000)
  assert.equal(glmRow.supportsImage, true)
  assert.equal(glmRow.subscriptionOnly, true)

  const turboRow = rows.find(row => row.id === 'doubao-seed-2.2-turbo')
  assert.equal('maxModeCapable' in turboRow, false)
  assert.equal(turboRow.contextWindow, 256_000)
  assert.equal(turboRow.maxTokens, 32_000)
  assert.equal(turboRow.supportsImage, true)
})

test('红线：remoteMeta 见过该模型时 Max 只信远端，不回退策展 Max/输出', () => {
  const adapter = offlineAdapter()
  // 模拟在线/缓存目录里有 glm-5.4，但这一版远端明确不给 Max（或字段缺失）。
  // TS private 经 esbuild 转译后是普通实例字段，测试可直接构造（同 backend.test）。
  adapter.remoteMeta = new Map([
    ['glm-5.4', { id: 'glm-5.4', name: 'GLM-5.4', contextWindow: 200_000, maxMode: false }],
  ])

  assert.equal(adapter.maxModeSupportFor('glm-5.4'), undefined,
    '远端 meta 存在且未标 Max 时，不得借兜底表的 maxMode/maxContextWindow')
  assert.equal(adapter.maxModeContextFor('glm-5.4'), undefined)
  // Max 不生效 → 走常规输出；meta 也没给 maxOutputTokens，策展条目本身无常规
  // maxOutputTokens（主流 32000 省略）→ 产品级 32000，而不是策展 __max 的 128000。
  assert.equal(adapter.maxOutputTokensFor('glm-5.4'), 32_000)
})

test('红线：remoteMeta 存在但缺常规输出上限时，常规输出也不借兜底表', () => {
  const adapter = offlineAdapter()
  // glm-4.7 的兜底条目带常规 maxOutputTokens 16000；在线 meta 缺 maxOutputTokens
  // （且未标 Max）时只能落产品级 32000，不得借 16000。
  adapter.remoteMeta = new Map([
    ['glm-4.7', { id: 'glm-4.7', name: 'GLM-4.7', contextWindow: 116_000, maxMode: false }],
  ])
  assert.equal(adapter.maxOutputTokensFor('glm-4.7'), 32_000,
    'meta 存在且未给常规输出上限 → 产品级 32000，不得回退兜底表的 16000')
  // 纯兜底（remoteMeta 缺席）且 Max 默认开启 → 仍取兜底条目的 __max 输出 128000。
  assert.equal(offlineAdapter().maxOutputTokensFor('deepseek-v4.1-flash-1214'), 128_000,
    '纯兜底且 Max 默认开启 → 取 __max 的 128000')
})

test('目录行一律透传 channel（含回退的默认通道），不省略', () => {
  const rows = offlineAdapter().listAllModels()
  assert.equal(rows.length, 40)
  for (const row of rows) {
    assert.equal(typeof row.channel, 'string', `${row.id} 缺 channel`)
    assert.ok(TRAE_CHANNELS.includes(row.channel), `${row.id} 的 channel 不在白名单`)
  }
  assert.equal(rows.find(row => row.id === 'glm-5.4').channel, 'solo_agent')
  assert.equal(rows.find(row => row.id === 'deepseek-v4.1-flash-1214').channel, 'solo_agent')
  // 未知 id 也回退默认通道并透传（不省略成通配）。
  assert.equal(offlineAdapter().channelFor('完全未知的模型'), TRAE.function)
})
