// 核心 API Key 渠道（Agnes / 云知声 / 千帆 / 百炼）目录、思考档位、图片能力与工具规格的
// 时效性回归。证据均为 2027-01-02 抓取的公开官方文档，不含任何真实 Key / 登录 / 生图请求：
// - Agnes：https://www.agnes-ai.cn/zh-Hans/docs/agnes-31-flash(.md)、agnes-31-pro(.md)、
//   agnes-30-flash(.md)、agnes-30-pro(.md)、agnes-25-pro(.md)、pricing(.md)（3.1 页 lastModified 2026-12-31；
//   agnes-25-flash 308 重定向到 agnes-30-flash；agnes-25-pro-alpha 页标「已废弃」）
// - 云知声：https://maas.unisound.com/docs/api/text/openai-compatible（2027-01-02 复核 reasoning_effort 表与
//   thinking 开关说明）、https://maas.unisound.com/model-hub（51 个模型页的能力声明）
// - 千帆：https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6（2027-01-02 抓取 Token Plan 个人版支持模型表）、
//   /doc/qianfan/s/rmh4stp0j（模型列表，更新时间 2026-12-30）、/doc/qianfan-docs/s/Wm95lyynv
//   （深度思考，更新时间 2026-12-14）、/doc/qianfan/s/6mh4stoyf（模型默认参数）
// - 百炼：https://help.aliyun.com/zh/model-studio/token-plan-personal-overview（2027-01-02 抓取）、
//   docs.bailian.console.aliyun.com 的模型页 qwen4-35b-a3b / deepseek-v4-1-flash / qwen-image-3-5 /
//   token-plan-image-generation / token-plan-decision-model（/compatible-mode/v1/systemone）
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apikeyProvider } from '../lib/apikey-providers.js'
import { createApiKeyManager } from '../lib/apikey-channel.js'
import { saveCatalogCache } from '../lib/catalog-cache.js'
import { BAILIAN_IMAGE_SPEC } from '../lib/media-providers/image-specs.js'

const AGNES_FAMILY_EFFORTS = ['off', 'low', 'medium', 'high']

test('Agnes：3.1 Flash / 3.1 Pro 官方规格、逐模型思考档位与免费/付费标记', () => {
  const agnes = apikeyProvider('agnes')
  const rows = agnes.catalog.parse({ data: [
    { id: 'agnes-3.1-flash', supported_endpoint_types: ['chat'] },
    { id: 'agnes-3.1-pro' },
    { id: 'agnes-3.0-flash' },
    { id: 'agnes-9.9-new' },
  ] })
  const [flash, pro, old, unknown] = rows
  // 官方 3.1 Flash 页：上下文 1M（1,048,576）、最大输出 65,536、输入文本/图像/视频画面、
  // Reasoning Effort none/low/high/xhigh、天使用户体验价 ¥0。
  assert.equal(flash.context, 1_048_576)
  assert.equal(flash.output, 65_536)
  assert.equal(flash.attachment, true)
  assert.deepEqual(flash.efforts, ['off', 'low', 'high', 'xhigh'])
  assert.equal(flash.defaultEffort, 'off')
  assert.equal(flash.free, true)
  assert.equal(flash.paidOnly, undefined)
  // 官方 3.1 Pro 页：上下文 1M（1,000,000）、输出 65,536、Reasoning Effort low/medium/xhigh、
  // 不提供 free 体验价（paidOnly）；官方未给默认档，不写死默认值。
  assert.equal(pro.context, 1_000_000)
  assert.equal(pro.output, 65_536)
  assert.equal(pro.attachment, true)
  assert.deepEqual(pro.efforts, ['low', 'medium', 'xhigh'])
  assert.equal(pro.defaultEffort, undefined)
  assert.equal(pro.paidOnly, true)
  assert.equal(pro.free, undefined)
  // 旧一代模型沿用实测档位；表外新 id 不编造规格。
  assert.deepEqual(old.efforts, AGNES_FAMILY_EFFORTS)
  assert.equal(old.defaultEffort, 'off')
  assert.equal(unknown.context, 0)
  assert.equal(unknown.output, 0)
  assert.equal(unknown.attachment, false)
  assert.deepEqual(unknown.efforts, AGNES_FAMILY_EFFORTS)
  // effortBody 只发行里声明的档位：3.1 的 xhigh 能出站，3.1 Pro 没有 off，旧模型没有 xhigh。
  assert.deepEqual(agnes.effortBody('xhigh', flash), { reasoning_effort: 'xhigh' })
  assert.equal(agnes.effortBody('medium', flash), undefined, '3.1 Flash 官方档位不含 medium')
  assert.deepEqual(agnes.effortBody('off', flash), { reasoning_effort: 'none' })
  assert.deepEqual(agnes.effortBody('medium', pro), { reasoning_effort: 'medium' })
  assert.equal(agnes.effortBody('off', pro), undefined, '3.1 Pro 官方档位不含 none')
  assert.equal(agnes.effortBody('xhigh', old), undefined)
  // 反例：thinking:{type:'disabled'} 实测关不掉思考，任何模型都不要用它。
  for (const row of [flash, pro, old]) {
    assert.equal(JSON.stringify(agnes.effortBody('off', row) ?? {}).includes('thinking'), false)
  }
  // 空目录 / 坏形状仍返回空行，不抛错。
  assert.deepEqual(agnes.catalog.parse({ data: [] }), [])
  assert.deepEqual(agnes.catalog.parse({ data: 'x' }), [])
  assert.equal(agnes.catalog.parse({ data: [{ id: 'agnes-3.1-pro' }] })[0].defaultEffort, undefined)
})

test('Agnes fallback：只留当前官方文档仍在的文本模型，废弃/重定向 id 不再兜底', () => {
  const agnes = apikeyProvider('agnes')
  const ids = agnes.fallback.map(row => row.id)
  assert.deepEqual(ids, [
    'agnes-3.1-flash', 'agnes-3.1-pro', 'agnes-3.0-flash', 'agnes-3.0-pro',
    'agnes-2.5-pro', 'agnes-2.5-pro-beta', 'agnes-2.5-pro-theta',
  ])
  // agnes-2.5-flash 文档 308 重定向到 agnes-3.0-flash；agnes-2.5-pro-alpha 官方页标「已废弃」。
  assert.equal(ids.includes('agnes-2.5-flash'), false)
  assert.equal(ids.includes('agnes-2.5-pro-alpha'), false)
  // 兜底行与目录解析结果逐字段一致，避免两条路径分叉。
  const parsed = Object.fromEntries(
    agnes.catalog.parse({ data: agnes.fallback.map(row => ({ id: row.id })) }).map(row => [row.id, row]),
  )
  assert.deepEqual(Object.fromEntries(agnes.fallback.map(row => [row.id, row])), parsed)
  const byId = Object.fromEntries(agnes.fallback.map(row => [row.id, row]))
  assert.equal(byId['agnes-3.1-flash'].free, true)
  assert.equal(byId['agnes-3.1-pro'].paidOnly, true)
  assert.equal(byId['agnes-2.5-pro-theta'].context, 0)
  assert.equal(byId['agnes-2.5-pro'].output, 65_536)
  assert.equal(byId['agnes-3.0-pro'].output, 262_144)
})

test('云知声：模型广场新增的图像输入能力，缺字段仍记 0，反例不放开', () => {
  const unisound = apikeyProvider('unisound')
  const parseOne = id => unisound.catalog.parse({ data: [{ id }] })[0]
  // 2027-01-02 官方模型广场：各模型详情页「图像」能力标签 / 文字声明图像输入。
  for (const id of [
    'qwen4-max', 'qwen3.8-omni-flash', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'glm-5.4',
    'hy4', 'hy4-flash', 'minimax-m4', 'minimax-m3.1-flash', 'mimo-v2.6-pro-ultraspeed',
    'deepseek-v4.1-flash-1214', 'MiniMax-M3',
  ]) assert.equal(parseOne(id).attachment, true, `${id} 应支持图片输入`)
  // 反例：官方模型页/pi-ai 口径为纯文本，不得因「看起来像多模态」放开。
  for (const id of [
    'glm-5.3', 'glm-5.2', 'glm-5.1', 'glm-5', 'glm-5.3-flashx',
    'deepseek-v4-pro', 'deepseek-v4-pro-0813', 'deepseek-v4-flash-0731',
    'qwen3.7-max', 'hy3', 'hy4-preview', 'minimax-m2.5', 'MiniMax-M2.5',
  ]) assert.equal(parseOne(id).attachment, false, `${id} 应保持纯文本`)
  // 缺字段：context_window / max_output 缺失或非法一律记 0，不编造。
  const bare = parseOne('hy4')
  assert.equal(bare.context, 0)
  assert.equal(bare.output, 0)
  assert.equal(parseOne('qwen4-max').context, 0)
  // 旧缓存里的 attachment 按当前声明修正；缓存中的未知模型不放开图片。
  assert.equal(unisound.catalog.restore({ id: 'hy4', attachment: false }).attachment, true)
  assert.equal(unisound.catalog.restore({ id: 'glm-5.3', attachment: true }).attachment, false)
  assert.equal(unisound.catalog.restore({ id: 'glm-5.4', attachment: false }).attachment, true)
  assert.equal(unisound.catalog.restore({ id: 'future-model', attachment: true }).attachment, false)
})

test('云知声：hy4 / hy4-flash 发布的档位与私有关闭值 no_think 出站，u2-radimed 冲突维持不猜', () => {
  const unisound = apikeyProvider('unisound')
  const rows = unisound.catalog.parse({ data: [
    { id: 'hy4' }, { id: 'hy4-flash' }, { id: 'hy4-preview' }, { id: 'u2-radimed' }, { id: 'unknown-model' },
  ] })
  const byId = Object.fromEntries(rows.map(row => [row.id, row]))
  for (const id of ['hy4', 'hy4-flash']) {
    assert.deepEqual(byId[id].efforts, ['off', 'high'], id)
    assert.equal(byId[id].defaultEffort, 'high', id)
    assert.equal(byId[id].reasoning, true, id)
    assert.deepEqual(unisound.effortBody('off', byId[id]), { reasoning_effort: 'no_think' }, `${id} 关闭值是官方私有字面量 no_think`)
    assert.deepEqual(unisound.effortBody('high', byId[id]), { reasoning_effort: 'high' }, id)
    assert.equal(unisound.effortBody('low', byId[id]), undefined, `${id} 只支持 high`)
  }
  // 其他模型仍用 off → none。
  assert.deepEqual(unisound.effortBody('off', byId['hy4-preview']), { reasoning_effort: 'none' })
  // 官方同一页冲突：reasoning_effort 表列 u2-radimed none/low/medium/high，但 thinking 段写
  // 「默认关闭思考，不支持开启」。无实测证据前维持不发布档位。
  assert.deepEqual(byId['u2-radimed'].efforts, [])
  assert.equal(unisound.effortBody('off', byId['u2-radimed']), undefined)
  assert.deepEqual(byId['unknown-model'].efforts, [])
})

test('千帆 Token Plan：兜底表对齐官方当前模型表，DeepSeek V4 Pro 0813 输出上限更正', () => {
  const qianfan = apikeyProvider('qianfan')
  assert.deepEqual(qianfan.fallback.map(row => row.id), [
    'ernie-5.5-flash-preview', 'ernie-light-dt-1.0', 'deepseek-v4.1-flash-1017',
    'deepseek-v4-pro-0813', 'glm-5.3', 'glm-5.3-flash', 'qianfan-code-latest',
  ])
  const byId = Object.fromEntries(qianfan.fallback.map(row => [row.id, row]))
  // 官方 Token Plan 个人版页（2027-01-02）不再列的旧条目必须退出兜底。
  for (const stale of ['deepseek-v4.1-flash', 'deepseek-v4-pro', 'deepseek-v4-flash-0731', 'glm-5.2', 'glm-5.1']) {
    assert.equal(stale in byId, false, `${stale} 不在当前 Token Plan 官方支持表`)
  }
  // 官方模型列表（更新时间 2026-12-30）：deepseek-v4-pro-0813 1M / 393,216（旧表 131,072 过时）。
  assert.equal(byId['deepseek-v4-pro-0813'].context, 1_000_000)
  assert.equal(byId['deepseek-v4-pro-0813'].output, 393_216)
  assert.equal(byId['deepseek-v4-pro-0813'].attachment, false)
  assert.deepEqual(byId['deepseek-v4-pro-0813'].efforts, ['off', 'high', 'max'])
  assert.equal(byId['deepseek-v4.1-flash-1017'].output, 393_216)
  assert.equal(byId['deepseek-v4.1-flash-1017'].attachment, true)
  assert.equal(byId['ernie-5.5-flash-preview'].output, 1_000_000)
  assert.equal(byId['ernie-5.5-flash-preview'].defaultOutput, 65_536)
  assert.equal(byId['glm-5.3-flash'].attachment, true)
  assert.equal(byId['glm-5.3'].attachment, false)
  assert.equal(byId['glm-5.3'].output, 131_072)
  // 思考方言：DeepSeek 带 reasoning_effort；GLM-5.3 仅开启。
  assert.deepEqual(qianfan.effortBody('off', byId['deepseek-v4-pro-0813']), { thinking: { type: 'disabled' } })
  assert.deepEqual(qianfan.effortBody('max', byId['deepseek-v4-pro-0813']), { thinking: { type: 'enabled' }, reasoning_effort: 'max' })
  assert.deepEqual(qianfan.effortBody('high', byId['glm-5.3']), { thinking: { type: 'enabled' } })
  assert.equal(qianfan.effortBody('off', byId['glm-5.3']), undefined)
  // 目录仍过滤专用 OCR 模型与坏行；空表由 shared 层按 fallbackOnEmpty 回落兜底。
  assert.equal(qianfan.catalog.fallbackOnEmpty, true)
  assert.deepEqual(qianfan.catalog.parse({ data: [{ id: 'unlimited-ocr-2' }, {}, { id: '' }] }), [])
  assert.deepEqual(qianfan.catalog.parse({ data: [] }), [])
  assert.deepEqual(qianfan.catalog.parse(null), [])
})

test('千帆按量：思考支持清单更新（DeepSeek off/high/max、GLM-5 开关、1214 条目、旧 0731 移除）', () => {
  const spec = apikeyProvider('qianfan-api')
  const row = id => ({ id, type: 'chat', status: 'active', context_length: 1_441_792, max_tokens: 393_216, endpoints: ['/v2/chat/completions'] })
  const ids = [
    'deepseek-v4-pro', 'deepseek-v4-pro-0813', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017',
    'deepseek-v4.1-flash-1214', 'glm-5', 'glm-5.2', 'glm-5.1', 'glm-5.3', 'glm-5.3-flash',
    'deepseek-v4-flash-0731', 'ernie-5.5-flash-preview', 'brand-new-model',
  ]
  const rows = spec.catalog.parse({ data: ids.map(row) })
  const byId = Object.fromEntries(rows.map(entry => [entry.id, entry]))
  for (const id of ['deepseek-v4-pro', 'deepseek-v4-pro-0813', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214']) {
    assert.deepEqual(byId[id].efforts, ['off', 'high', 'max'], `${id} 支持 thinking 启停 + reasoning_effort high/max`)
  }
  for (const id of ['glm-5', 'glm-5.2', 'glm-5.1']) assert.deepEqual(byId[id].efforts, ['off', 'high'], id)
  for (const id of ['glm-5.3', 'glm-5.3-flash']) assert.deepEqual(byId[id].efforts, ['high'], `${id} 仅支持开启`)
  // 官方《深度思考》支持清单（2026-12-14）已不含 deepseek-v4-flash-0731，表外不猜。
  assert.deepEqual(byId['deepseek-v4-flash-0731'].efforts, [])
  // ERNIE-5.5-Flash-Preview 的逐模型取值范围仍是 low/medium/high（默认参数页同口径）。
  assert.deepEqual(byId['ernie-5.5-flash-preview'].efforts, ['off', 'low', 'medium', 'high'])
  assert.deepEqual(byId['brand-new-model'].efforts, [])
  // 单参数方言：off 关思考；high 显式开启；low 只对声明 low 的模型（ERNIE Flash）出站。
  assert.deepEqual(spec.effortBody('off', byId['deepseek-v4.1-flash-1214']), { thinking: { type: 'disabled' } })
  assert.deepEqual(spec.effortBody('high', byId['deepseek-v4.1-flash-1214']), { thinking: { type: 'enabled' } })
  assert.deepEqual(spec.effortBody('max', byId['deepseek-v4.1-flash-1214']), { reasoning_effort: 'max' })
  assert.equal(spec.effortBody('low', byId['deepseek-v4.1-flash-1214']), undefined)
  assert.deepEqual(spec.effortBody('low', byId['ernie-5.5-flash-preview']), { reasoning_effort: 'low' })
  assert.deepEqual(spec.effortBody('off', byId['ernie-5.5-flash-preview']), { thinking: { type: 'disabled' } })
  assert.deepEqual(spec.effortBody('off', byId['glm-5']), { thinking: { type: 'disabled' } })
  assert.equal(spec.effortBody('off', byId['glm-5.3']), undefined)
})

test('百炼 Token Plan：白名单新增 qwen4-35b-a3b / DeepSeek 1214 / qwen-image-3.5，旧预览决策模型移出', () => {
  const bailian = apikeyProvider('bailian')
  const parsed = bailian.catalog.parse({ data: [
    { id: 'qwen4-max' }, { id: 'qwen4-35b-a3b' }, { id: 'deepseek-v4.1-flash-1214' },
    { id: 'glm-5.3' }, { id: 'qwen-image-3.5' }, { id: 'qwen-image-3.0-pro' },
    { id: 'decision-model' }, { id: 'decision-model-preview' }, { id: 'unknown-new' },
  ] })
  assert.deepEqual(parsed.map(entry => entry.id), ['qwen4-max', 'qwen4-35b-a3b', 'deepseek-v4.1-flash-1214', 'glm-5.3'])
  const byId = Object.fromEntries(parsed.map(entry => [entry.id, entry]))
  // 官方模型页 qwen4-35b-a3b：1,000,000 上下文；非思考最大输出 128K、思考最大输出 256K；
  // 输入文本/图像/视频；reasoning_effort 与 qwen4-max 同表。
  assert.equal(byId['qwen4-35b-a3b'].context, 1_000_000)
  assert.equal(byId['qwen4-35b-a3b'].output, 262_144)
  assert.equal(byId['qwen4-35b-a3b'].attachment, true)
  assert.deepEqual(byId['qwen4-35b-a3b'].efforts, ['off', 'low', 'high', 'xhigh'])
  assert.equal(byId['qwen4-35b-a3b'].defaultEffort, 'high')
  // 官方模型页 deepseek-v4.1-flash：上下文 1,000,000、输出 393,216；1214 为当前快照。
  assert.equal(byId['deepseek-v4.1-flash-1214'].context, 1_000_000)
  assert.equal(byId['deepseek-v4.1-flash-1214'].output, 393_216)
  assert.equal(byId['deepseek-v4.1-flash-1214'].attachment, true)
  assert.deepEqual(byId['deepseek-v4.1-flash-1214'].efforts, ['off', 'low', 'high', 'max'])
  assert.equal(byId['deepseek-v4.1-flash-1214'].name, 'DeepSeek V4.1 Flash 1214')
  // 图片/视频/语音/决策模型不进聊天目录；旧缓存行恢复时同样按当前白名单过滤。
  for (const id of ['qwen-image-3.5', 'qwen-image-3.0-pro', 'decision-model', 'decision-model-preview', 'unknown-new']) {
    assert.equal(bailian.catalog.restore({ id, name: id }), null, `${id} 不应进入聊天目录`)
  }
  assert.deepEqual(bailian.catalog.restore({ id: 'qwen4-35b-a3b', name: 'Qwen4 35B A3B' }),
    { id: 'qwen4-35b-a3b', name: 'Qwen4 35B A3B' })
  // 关思考时 qwen4-35b-a3b 与 qwen4-max 一样夹到非思考上限 128K；思考档不夹。
  const q35 = byId['qwen4-35b-a3b']
  assert.deepEqual(bailian.requestBody({ model: 'qwen4-35b-a3b', max_tokens: 262144 }, q35, 'off'),
    { model: 'qwen4-35b-a3b', max_tokens: 131072 })
  assert.deepEqual(bailian.requestBody({ model: 'qwen4-35b-a3b', max_tokens: 262144 }, q35, 'high'),
    { model: 'qwen4-35b-a3b', max_tokens: 262144 })
  // 思考方言：defaultEffort high 声明；low/medium/high/xhigh 中实际独立档位 low/high/xhigh。
  assert.deepEqual(bailian.effortBody('off', q35), { enable_thinking: false })
  assert.deepEqual(bailian.effortBody('low', q35), { enable_thinking: true, reasoning_effort: 'low' })
  assert.deepEqual(bailian.effortBody('high', q35), { enable_thinking: true, reasoning_effort: 'high' })
  assert.deepEqual(bailian.effortBody('xhigh', q35), { enable_thinking: true, reasoning_effort: 'xhigh' })
  assert.equal(bailian.effortBody('medium', q35), undefined, 'medium 映射 high，不发布')
  // 目录缺字段 / 坏形状不抛错；fallback 含新模型。
  assert.deepEqual(bailian.catalog.parse({ data: [{ id: 'qwen4-35b-a3b' }] }).length, 1)
  assert.deepEqual(bailian.catalog.parse({ data: [] }), [])
  assert.deepEqual(bailian.catalog.parse({ data: 'x' }), [])
  assert.ok(bailian.fallback.some(entry => entry.id === 'qwen4-35b-a3b'))
  assert.ok(bailian.fallback.some(entry => entry.id === 'deepseek-v4.1-flash-1214'))
  assert.equal(bailian.fallback.some(entry => entry.id === 'qwen-image-3.5'), false)
})

test('百炼按量：新增模型继承 Token Plan 的官方思考档位，表外模型不猜', () => {
  const bailianApi = apikeyProvider('bailian-api')
  const [q35, ds1214, unknown] = bailianApi.catalog.parse({ success: true, output: { models: [
    { model: 'qwen4-35b-a3b', name: 'Qwen4 35B A3B', capabilities: ['TG'],
      inference_metadata: { request_modality: ['Text', 'Image', 'Video'] },
      model_info: { context_window: 1_000_000, max_output_tokens: 262_144 } },
    { model: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash 1214', capabilities: ['TG'],
      inference_metadata: { request_modality: ['Text', 'Image'] },
      model_info: { context_window: 1_000_000, max_output_tokens: 393_216 } },
    { model: 'brand-new', capabilities: ['TG'] },
  ] } })
  assert.equal(q35.attachment, true)
  assert.equal(q35.context, 1_000_000)
  assert.equal(q35.output, 262_144)
  assert.deepEqual(q35.efforts, ['off', 'low', 'high', 'xhigh'])
  assert.equal(q35.defaultEffort, 'high')
  assert.deepEqual(ds1214.efforts, ['off', 'low', 'high', 'max'])
  assert.deepEqual(ds1214.attachment, true)
  assert.deepEqual(unknown.efforts, [])
  // request_modality 缺席时不写 attachment 键（不把「上游没说」写成 false）。
  const [bare] = bailianApi.catalog.parse({ success: true, output: { models: [
    { model: 'qwen4-35b-a3b', capabilities: ['TG'] },
  ] } })
  assert.equal('attachment' in bare, false)
  assert.equal(bare.context, 0)
  assert.equal(bare.output, 0)
})

test('百炼图像工具：登记 qwen-image-3.5（DashScope b64_json），wan2.7 图像因只有 URL 暂不登记', () => {
  // 官方 Token Plan「接入图像生成模型」文档（2027-01-02）列出同一端点支持
  // qwen-image-3.0-pro、qwen-image-3.5、qwen-image-2.0-pro/2.0（团队版专属）、
  // wan2.7-image、wan2.7-image-pro。千问图像 API 参考的 DashScope 协议支持
  // parameters.response_format='b64_json'（1K/2K 计费，1–10 张参考图）；
  // 万相 2.7 图像 API 参数表没有 response_format，只返回图片 URL，legacy 工具
  // 只解析 Base64 响应，故暂不登记（保留在 BAILIAN_MODEL_TYPES 为 image 过滤）。
  assert.deepEqual(BAILIAN_IMAGE_SPEC.models, ['qwen-image-3.0-pro', 'qwen-image-3.5'])
  assert.deepEqual(BAILIAN_IMAGE_SPEC.sizes, ['1K', '2K'])
  const spec = BAILIAN_IMAGE_SPEC
  const url = 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation'
  const t2i = spec.request({ model: 'qwen-image-3.5', prompt: '画一只猫', size: '1K', ratio: '1:1' }, [])
  assert.equal(t2i.url, url)
  assert.equal(t2i.body.model, 'qwen-image-3.5')
  assert.deepEqual(t2i.body.input.messages[0].content, [{ text: '画一只猫' }])
  assert.equal(t2i.body.parameters.response_format, 'b64_json')
  assert.equal(t2i.body.parameters.n, 1)
  assert.equal(t2i.body.parameters.size, '1024*1024')
  // 图生图：参考图 {image} 必须排在 {text} 之前（实测 + 官方 content 顺序）。
  const i2i = spec.request({ model: 'qwen-image-3.5', prompt: '换成夜景', size: '2K', ratio: '16:9' },
    ['data:image/png;base64,AAAA'])
  assert.deepEqual(i2i.body.input.messages[0].content, [
    { image: 'data:image/png;base64,AAAA' }, { text: '换成夜景' },
  ])
  assert.equal(i2i.body.parameters.size, '2048*1152')
  // 反例：颜色/视频模型不在图像模型清单；万相 2.7 图像仅列入聊天白名单的 image 过滤类型。
  const bailian = apikeyProvider('bailian')
  assert.equal(BAILIAN_IMAGE_SPEC.models.includes('wan2.7-image'), false)
  assert.equal(BAILIAN_IMAGE_SPEC.models.includes('wan2.7-image-pro'), false)
  assert.equal(bailian.catalog.parse({ data: [{ id: 'wan2.7-image' }, { id: 'qwen-image-3.5' }] }).length, 0)
})

/* ---------------------- 目录缓存：空目录 / 失败保留旧值 ---------------------- */

function managerFixture(t, provider, { fetch, cacheRows } = {}) {
  const key = 'sk-test-fixture-key'
  const dirPromise = mkdtemp(join(tmpdir(), 'apikey-freshness-'))
  return (async () => {
    const dir = await dirPromise
    t.after(() => rm(dir, { recursive: true, force: true }))
    const catalogFile = join(dir, 'catalog.json')
    if (cacheRows) {
      const scope = createHash('sha256').update(key).digest('hex').slice(0, 12)
      await saveCatalogCache(catalogFile, cacheRows, scope)
    }
    const values = new Map([[apikeyProvider(provider).credentialRef, key]])
    const credentials = {
      async resolve(ref) { return values.has(ref) ? { value: values.get(ref) } : undefined },
      async set(ref, value) { values.set(ref, value) },
      async unset(ref) { values.delete(ref) },
    }
    const ctx = { credentials, logger: { warn() {}, error() {}, info() {} }, get(name) { return this[name] } }
    const modelSettings = {
      async list(catalog) {
        return catalog.map(row => ({
          ...row, params: {}, enabled: true,
          contextWindow: row.context, maxOutputLength: row.output, vision: row.attachment,
          effectiveEffort: row.defaultEffort, defaultContextWindow: row.context,
          defaultMaxOutputLength: row.output, defaultVision: row.attachment, defaultEffort: row.defaultEffort,
        }))
      },
      async snapshot() { return { disabled: {}, params: {} } },
      async restore() {},
      async change() { throw new Error('not used') },
    }
    const manager = createApiKeyManager(ctx, apikeyProvider(provider), {
      catalogFile, stateFile: join(dir, 'state.json'), modelSettingsFile: join(dir, 'models.json'),
      fetch, modelSettings,
    })
    t.after(() => manager.dispose())
    return manager
  })()
}

test('目录：空目录回落兜底表且不算报错；远端失败保留旧缓存，读缓存再按当前规则过滤', async t => {
  // 1) 远端 200 空表 + 无缓存：qianfan 声明 fallbackOnEmpty，回落当前官方兜底模型表。
  const emptyManager = await managerFixture(t, 'qianfan', {
    fetch: async () => Response.json({ data: [] }),
  })
  const emptySnap = await emptyManager.call('apikey.snapshot', { provider: 'qianfan' })
  assert.equal(emptySnap.catalogSource, 'fallback')
  assert.equal(emptySnap.catalogError, false)
  assert.deepEqual(emptySnap.models.map(row => row.id), apikeyProvider('qianfan').fallback.map(row => row.id))

  // 2) 远端 503 + 有缓存：保留旧目录（catalogSource='cached'，catalogError=true），
  //    不被空表或报错清掉。
  const oldRows = [{ id: 'glm-5.3', name: 'GLM 5.3', context: 1_000_000, output: 131_072, attachment: false, reasoning: true, efforts: ['high'], defaultEffort: 'high' }]
  const cachedManager = await managerFixture(t, 'qianfan', {
    fetch: async () => new Response('upstream down', { status: 503 }),
    cacheRows: oldRows,
  })
  const cachedSnap = await cachedManager.call('apikey.snapshot', { provider: 'qianfan' })
  assert.equal(cachedSnap.catalogSource, 'cached')
  assert.equal(cachedSnap.catalogError, true)
  assert.deepEqual(cachedSnap.models.map(row => row.id), ['glm-5.3'])

  // 3) 百炼旧缓存里被移出聊天白名单的行（图片模型）在恢复时被过滤，新白名单模型保留。
  const bailianCache = [
    { id: 'qwen4-35b-a3b', name: 'Qwen4 35B A3B', context: 1_000_000, output: 262_144, attachment: true, reasoning: true, efforts: ['off', 'low', 'high', 'xhigh'], defaultEffort: 'high' },
    { id: 'qwen-image-3.5', name: 'qwen-image-3.5', context: 0, output: 0, attachment: false, reasoning: false, efforts: [] },
    { id: 'happywan', name: 'happywan', context: 0, output: 0, attachment: false, reasoning: false, efforts: [] },
  ]
  const bailianManager = await managerFixture(t, 'bailian', {
    fetch: async () => new Response('upstream down', { status: 503 }),
    cacheRows: bailianCache,
  })
  const bailianSnap = await bailianManager.call('apikey.snapshot', { provider: 'bailian' })
  assert.equal(bailianSnap.catalogSource, 'cached')
  assert.equal(bailianSnap.catalogError, true)
  assert.deepEqual(bailianSnap.models.map(row => row.id), ['qwen4-35b-a3b'])
})
