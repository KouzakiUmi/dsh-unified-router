// 小浣熊统一模型模式的标题回归：合并后不显示「体验版」类型后缀。
//
// 用户报障：合并后卡片标题仍是「Raccoon 体验版」，额度药丸标题同样带后缀。
// 合并的语义是「一个模型面」，标题里留套餐后缀会让人以为只服务免费账号。
//
// 规则：渠道可用 `caps.unifiedTitle` 声明统一模式标题，provider 暴露
// `titleFor(state)`；设置页卡片/页头与额度药丸都走它。
import test from 'node:test'
import assert from 'node:assert/strict'
import { raccoonSettings } from '../src/client/providers/raccoon.js'
import { packSettings } from '../src/client/providers/pack.js'
import { channelSpec, unifiedModelsMode } from '../lib/channel-specs.js'

// pack.js 在客户端包里与 channel-specs.js 同一作用域；单独导入时由这里提供。
globalThis.channelSpec = channelSpec
globalThis.unifiedModelsMode = unifiedModelsMode
const spec = channelSpec('raccoon')
const raccoon = raccoonSettings(spec)
const provider = packSettings(raccoon)
const unifiedState = {
  automation: {
    unifiedModelProviders: ['raccoon'],
    config: { raccoonUnifiedModels: true },
  },
}
const splitState = {
  automation: {
    unifiedModelProviders: [],
    config: { raccoonUnifiedModels: false },
  },
}

const legacyUnifiedState = { automation: { config: { raccoonUnifiedModels: true } } }

test('统一模型模式：卡片标题去掉「体验版」后缀', () => {
  assert.equal(provider.titleFor(unifiedState), 'Raccoon')
  assert.notEqual(provider.titleFor(unifiedState), spec.title, '不得沿用带套餐后缀的规格标题')
})

test('独立模式：标题回落到 provider 原标题', () => {
  assert.equal(provider.titleFor(splitState), raccoon.title)
  assert.equal(provider.family, spec.family, '无需复制模型面清单')
  const groupTitles = state => provider.models({ ...state, models: [], accounts: [], modelSource: {} }).groups.map(group => group.title)
  assert.deepEqual(groupTitles(splitState), ['体验模型', '订阅模型'])
  assert.deepEqual(groupTitles(unifiedState), ['统一模型'])
})

test('旧快照缺少可用名单时仍按共享统一判据合并，并保留开关', () => {
  assert.equal(provider.titleFor(legacyUnifiedState), 'Raccoon')
  assert.deepEqual(provider.models({ ...legacyUnifiedState, models: [], accounts: [], modelSource: {} }).groups.map(group => group.title), ['统一模型'])
  const row = provider.channel({ ...legacyUnifiedState, statuses: {} }).find(item => item.id === 'unified-models')
  assert.equal(row.enabled, true)
  assert.deepEqual(row.toggle, ['setAutomationConfig', { raccoonUnifiedModels: false }])
})

test('caps.unifiedTitle 只在统一模式生效，不改写规格表', () => {
  assert.equal(raccoon.caps.unifiedTitle, 'Raccoon')
  assert.equal(spec.title, 'Raccoon 体验版', '规格表标题不受影响（额度药丸等表面仍按规格取）')
})

test('没有声明 unifiedTitle 的渠道：titleFor 回落原标题', () => {
  const plain = packSettings({ id: 'qodercn', title: 'Qoder 中国版' })
  assert.equal(plain.titleFor(unifiedState), 'Qoder 中国版')
})
