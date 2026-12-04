// TRAE「上下文扩展」（官方 Max 模式）开关的设置页回归。
//
// 开关只在宿主声明 `maxModeProviders`（独立模式）时出现；默认开启，切换写全局 `traeMaxMode`。
import test from 'node:test'
import assert from 'node:assert/strict'
import { trae } from '../src/client/providers/trae.js'
import { qodercn } from '../src/client/providers/qodercn.js'
import { packSettings } from '../src/client/providers/pack.js'

const base = { statuses: {}, automation: { maxModeProviders: ['trae'], config: {} } }
const row = (provider, state) => packSettings(provider).channel(state).find(item => item.id === 'max-mode')

test('独立模式显示「上下文扩展」开关，缺省为开启，切换写 traeMaxMode', () => {
  const on = row(trae, base)
  assert.equal(on.name, '上下文扩展')
  assert.equal(on.enabled, true)
  assert.deepEqual(on.toggle, ['setAutomationConfig', { traeMaxMode: false }])
  const off = row(trae, { ...base, automation: { ...base.automation, config: { traeMaxMode: false } } })
  assert.equal(off.enabled, false)
  assert.deepEqual(off.toggle, ['setAutomationConfig', { traeMaxMode: true }])
})

test('共用模式或其它账号池渠道不显示该开关', () => {
  assert.equal(row(trae, { ...base, automation: { ...base.automation, maxModeProviders: [] } }), undefined)
  assert.equal(row(qodercn, base), undefined)
})
