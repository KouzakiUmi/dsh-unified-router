import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { modelContextHints, modelContextOptions, modelView, modelWire } from '../lib/channel-contract.js'
import { publicResult } from '../lib/web-host.js'
import { validatePlanParams } from '../lib/sensenova-params.js'

const modelTokenValue = value => Number.isSafeInteger(value) && value > 0 && value <= 10_000_000

function clientFunctions(files, globals) {
  const context = { modelTokenValue, modelContextOptions, ...globals }
  const source = files.map(file => readFileSync(new URL(`../src/client/${file}`, import.meta.url), 'utf8')).join('\n')
    .replace(/^export /gm, '')
  vm.runInNewContext(source + '\nglobalThis.api = { outputTiersForModel: typeof outputTiersForModel === "function" ? outputTiersForModel : undefined,'
    + ' contextWindowTiers: typeof contextWindowTiers === "function" ? contextWindowTiers : undefined,'
    + ' ContextSegments: typeof ContextSegments === "function" ? ContextSegments : undefined,'
    + ' formatTokens: typeof formatTokens === "function" ? formatTokens : undefined,'
    + ' formatContextTokens: typeof formatContextTokens === "function" ? formatContextTokens : undefined,'
    + ' defaultParamSummary: typeof defaultParamSummary === "function" ? defaultParamSummary : undefined,'
    + ' ModelParams: typeof ModelParams === "function" ? ModelParams : undefined }', context)
  return context.api
}

test('公开模型行区分目录输出上限、默认预算与当前有效输出', () => {
  const wire = modelWire({ id: 'm', contextWindow: 1_000_000, maxTokens: 131_072, maxOutput: 262_144, defaultMaxTokens: 65_536 })
  assert.equal(wire.maxTokens, 131_072)
  assert.equal(wire.maxOutput, 262_144)
  assert.equal(modelView(wire, 'p').maxOutput, 262_144)

  const managed = publicResult('managed.models', { provider: 'quwork', models: [{
    id: 'm', context: 1_000_000, output: 262_144, maxOutputLength: 131_072,
    defaultMaxOutputLength: 65_536, params: {},
  }] }).models[0]
  assert.equal(managed.maxOutput, 262_144)
  assert.equal(managed.maxOutputLength, 131_072)
  assert.equal(managed.defaultMaxOutputLength, 65_536)

  const apikey = publicResult('apikey.snapshot', { provider: 'agnes', models: [{
    id: 'm', context: 1_000_000, output: 262_144, maxOutputLength: 131_072,
    defaultMaxOutputLength: 65_536, params: {},
  }] }).models[0]
  assert.equal(apikey.maxOutput, 262_144)
  const restored = publicResult('apikey.snapshot', { provider: 'agnes', models: [apikey] }).models[0]
  assert.equal(restored.maxOutput, 262_144, '快照二次投影不得把目录上限缩回默认预算')
  for (const row of [
    { id: 'unknown', context: 262_144, output: null, maxOutputLength: 32_768, defaultMaxOutputLength: 32_768, params: {} },
    { id: 'legacy', context: 262_144, maxOutputLength: 32_768, defaultMaxOutputLength: 32_768, params: {} },
  ]) {
    const first = publicResult('apikey.snapshot', { provider: 'stepfun', models: [row] }).models[0]
    const second = publicResult('apikey.snapshot', { provider: 'stepfun', models: [first] }).models[0]
    assert.equal(first.maxOutput, null)
    assert.equal(second.maxOutput, null, '未知目录上限不得在快照恢复后变成默认预算')
  }
})

test('输出快捷档使用目录上限，256K 能力不会被默认预算裁掉', () => {
  const { outputTiersForModel } = clientFunctions(['model-params.js'], {
    channelOutputHardCap: () => null,
    officialModelSpec: () => undefined,
  })
  const tiers = outputTiersForModel({ id: 'm', maxOutput: 262_144, maxOutputLength: 131_072, defaultMaxOutputLength: 131_072 }, 'p')
  assert.deepEqual(Array.from(tiers, tier => tier.label), ['64K', '128K', '256K'])
  assert.equal(tiers.at(-1).tokens, 262_144)

  const { outputTiersForModel: unknownOutput } = clientFunctions(['model-params.js'], {
    channelOutputHardCap: () => null,
    officialModelSpec: () => undefined,
  })
  assert.deepEqual(Array.from(unknownOutput({ id: 'unknown', maxOutputLength: 32_768, defaultMaxOutputLength: 32_768 }, 'p')), [],
    '目录未声明输出时，默认预算不能被当作客户端硬上限')
})

test('通用上下文档位显示 512K，并兼容旧 500K 覆盖值', () => {
  const { contextWindowTiers } = clientFunctions(['context-controls.js'], {})
  for (const capacity of [512_000, 524_288, 500_000]) {
    assert.deepEqual(Array.from(contextWindowTiers(capacity), tier => tier.label), ['256K', '512K'], String(capacity))
  }
  assert.deepEqual(Array.from(contextWindowTiers(400_000), tier => tier.label), ['256K', '默认'])
})

test('精确上下文档位渲染上游高用量提示，未知提示码不外显', () => {
  const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) })
  const { ContextSegments } = clientFunctions(['model-params.js', 'context-controls.js'], {
    h,
    channelOutputHardCap: () => null,
    officialModelSpec: () => undefined,
  })
  const tree = ContextSegments({
    capacity: 400_000, exact: [400_000, 1_000_000], override: 1_000_000,
    hints: { '1000000': 'higher_usage' }, explicit: true,
  })
  assert.ok(JSON.stringify(tree).includes('1M · 用量较高'))
  const unknown = ContextSegments({
    capacity: 400_000, exact: [400_000, 1_000_000], override: 1_000_000,
    hints: { '1000000': 'untrusted-text' }, explicit: true,
  })
  assert.equal(JSON.stringify(unknown).includes('untrusted-text'), false)
  assert.deepEqual(modelContextHints({ '1000000': 'higher_usage', bad: 'higher_usage', '2000000': 'other' }), { '1000000': 'higher_usage' })
  const styles = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')
  assert.match(styles, /\.eac-context-pill \.eac-action-note\{display:none\}[\s\S]*?\.eac-context-pill \.eac-context-usage-hint\{display:inline/,
    '输入栏不能隐藏高用量提示')
})

test('上下文摘要使用上下文档位，不把 400K 误写成输出档 384K', () => {
  const { defaultParamSummary, formatContextTokens } = clientFunctions(['model-params.js'], {})
  assert.equal(formatContextTokens(400_000), '400K')
  assert.equal(formatContextTokens(512_000), '512K')
  assert.equal(formatContextTokens(524_288), '512K')
  assert.match(defaultParamSummary({ contextWindow: 400_000, efforts: [] }), /上下文 400K/)
})

test('统一参数编辑器同时显示 1M 提示和目录输出档，并只提交变更字段', async () => {
  const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) })
  const React = { useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}] }
  const { ModelParams } = clientFunctions(['model-params.js', 'context-controls.js', 'ui.js'], {
    h, React, providerCaps: () => undefined,
    channelOutputHardCap: () => null, officialModelSpec: () => undefined,
  })
  const writes = []
  const tree = ModelParams({
    providerId: 'minimax-code', allowedFields: ['contextWindow', 'maxTokens', 'reasoningEffort'],
    model: { id: 'm', defaultContextWindow: 400_000, contextOptions: [400_000, 1_000_000],
      contextOptionHints: { '1000000': 'higher_usage' }, maxOutput: 131_072, maxOutputLength: 65_536,
      defaultMaxOutputLength: 65_536, supportsImage: true },
    value: { contextWindow: 1_000_000 }, onSave: async (...args) => {
      const patch = JSON.parse(JSON.stringify(args[0]))
      validatePlanParams(patch)
      writes.push([patch, args[1]])
    },
  })
  const text = JSON.stringify(tree)
  assert.match(text, /1M · 用量较高/)
  assert.match(text, /输出上限/)
  assert.match(text, /128K/)
  assert.doesNotMatch(text, /图片输入/)
  const find = (node, label) => !node || typeof node !== 'object' ? null
    : node.type === 'button' && node.children.includes(label) ? node : (node.children || []).map(child => find(child, label)).find(Boolean)
  await find(tree, '128K').props.onClick()
  await find(tree, '1M').props.onClick()
  await find(tree, '400K').props.onClick()
  await find(tree, '恢复默认').props.onClick()
  assert.deepEqual(writes, [
    [{ maxTokens: 131_072 }, 'maxTokens'],
    [{ contextWindow: 400_000 }, 'contextWindow'],
    [{ contextWindow: null }, undefined],
  ])
})

test('精确上下文档位撤回后仍可重选默认，清除输出与思考发显式 null', async () => {
  const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) })
  const React = { useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}] }
  const { ModelParams } = clientFunctions(['model-params.js', 'context-controls.js', 'ui.js'], {
    h, React, providerCaps: () => undefined,
    channelOutputHardCap: () => null, officialModelSpec: () => undefined,
  })
  const writes = []
  const tree = ModelParams({
    providerId: 'minimax-code', allowedFields: ['contextWindow', 'maxTokens', 'reasoningEffort'],
    model: { id: 'm', defaultContextWindow: 400_000, contextOptions: [400_000], contextUnavailable: true,
      maxOutput: 131_072, maxOutputLength: 65_536, defaultMaxOutputLength: 65_536,
      efforts: ['medium', 'high'], defaultEffort: 'medium' },
    value: { contextWindow: 1_000_000, maxTokens: 65_536, reasoningEffort: 'high' },
    onSave: async patch => { writes.push(JSON.parse(JSON.stringify(patch))) },
  })
  const find = (node, label) => !node || typeof node !== 'object' ? null
    : node.type === 'button' && node.children.includes(label) ? node : (node.children || []).map(child => find(child, label)).find(Boolean)
  const defaultTier = find(tree, '400K')
  assert.equal(defaultTier.props['aria-disabled'], undefined)
  await defaultTier.props.onClick()
  await find(tree, '清除覆盖').props.onClick()
  await find(tree, '中').props.onClick()
  assert.deepEqual(writes, [{ contextWindow: 400_000 }, { maxTokens: null }, { reasoningEffort: null }])
})

test('Pack 精确上下文档位仍用单字段清除与整体重置，不写死当前容量', async () => {
  const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) })
  const React = { useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}] }
  const { ModelParams } = clientFunctions(['model-params.js', 'context-controls.js', 'ui.js'], {
    h, React, providerCaps: () => undefined,
    channelOutputHardCap: () => null, officialModelSpec: () => undefined,
  })
  const writes = []
  const tree = ModelParams({
    providerId: 'qodercn',
    model: { id: 'm', contextWindow: 400_000, contextOptions: [400_000, 1_000_000], maxOutput: 131_072 },
    value: { contextWindow: 1_000_000, maxTokens: 65_536 }, onSave: async patch => { writes.push(patch) },
  })
  const find = (node, label) => !node || typeof node !== 'object' ? null
    : node.type === 'button' && node.children.includes(label) ? node : (node.children || []).map(child => find(child, label)).find(Boolean)
  await find(tree, '400K').props.onClick()
  await find(tree, '恢复默认').props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [{ maxTokens: 65_536 }, {}])
})

test('Pack 自定义输出保存携带完整覆盖，不丢掉上下文', async () => {
  const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) })
  const states = []
  let cursor = 0
  const React = { useState(initial) {
    const index = cursor++
    if (!states[index]) states[index] = typeof initial === 'function' ? initial() : initial
    return [states[index], value => { states[index] = value }]
  } }
  const { ModelParams } = clientFunctions(['model-params.js', 'context-controls.js', 'ui.js'], {
    h, React, providerCaps: () => undefined,
    channelOutputHardCap: () => null, officialModelSpec: () => undefined,
  })
  const writes = []
  const props = {
    providerId: 'qodercn',
    model: { id: 'm', contextWindow: 1_000_000, maxOutput: 131_072 },
    value: { contextWindow: 1_000_000, maxTokens: 65_536 },
    onSave: async patch => { writes.push(JSON.parse(JSON.stringify(patch))) },
  }
  const render = () => { cursor = 0; return ModelParams(props) }
  const find = (node, label) => !node || typeof node !== 'object' ? null
    : node.props?.['aria-label'] === label ? node : (node.children || []).map(child => find(child, label)).find(Boolean)
  find(render(), '自定义输出上限').props.onChange({ target: { value: '100000' } })
  await find(render(), '自定义输出上限').props.onBlur()
  assert.deepEqual(writes, [{ contextWindow: 1_000_000, maxTokens: 100_000 }])
})
