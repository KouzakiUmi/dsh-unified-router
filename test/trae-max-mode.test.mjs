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

import { readFileSync } from 'node:fs'
import vm from 'node:vm'

function loadClient() {
  let src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  src = src.replace("return { name: 'dsh-unified-router',", "globalThis.__t = { maxModeSegments, MaxModeField, MaxModeControl, readMaxModePill, readContextPill }; return { name: 'dsh-unified-router',")
  const React = { createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState: v => [v, () => {}], useRef: v => ({ current: v }), useEffect() {}, useCallback: f => f, useMemo: f => f(), useSyncExternalStore: (_s, g) => g() }
  const ctx = { window: { __ModuleLoader__: { load: def => def.factory(name => name === 'react' ? React : {}) } }, console }
  ctx.globalThis = ctx
  vm.runInNewContext(src, ctx)
  return ctx.__t
}
const client = loadClient()

test('Max 模式两档：常规与 Max 直接写上下文大小，未设时按全局默认高亮', () => {
  const segs = client.maxModeSegments({ value: undefined, global: true, maxContext: 1_000_000, regularContext: 200_000 })
  assert.equal(JSON.stringify(segs.map(s => [s.label, s.value, s.pressed])), JSON.stringify([['200K', false, false], ['1M', true, true]]))
  assert.match(segs[0].title, /常规档/)
  assert.match(segs[1].title, /1M/)
  const off = client.maxModeSegments({ value: false, global: false })
  assert.equal(JSON.stringify(off.map(s => s.pressed)), '[true,false]')
  assert.equal(off[0].label, '常规')
  assert.equal(off[1].label, 'Max')
})

test('设置页字段点击写入对应值', () => {
  const writes = []
  const tree = client.MaxModeField({ value: true, global: true, maxContext: 1_000_000, regularContext: 200_000, onChange: v => writes.push(v) })
  const buttons = tree.children[1].children
  for (const b of buttons) b.props.onClick()
  assert.deepEqual(writes, [false], '已按下的 Max 不重复写')
})

test('输入栏药丸：只对目录确认有 Max 档的模型读出视图，并带全局值', async () => {
  const replies = {
    'model.list': { ok: true, value: { models: [{ id: 'm', maxModeCapable: true, maxModeContextWindow: 1_000_000, regularContextWindow: 200_000 }, { id: 'plain' }] } },
    'model.params': { ok: true, value: { params: { m: { maxMode: false } } } },
    'automation.status': { ok: true, value: { config: { traeMaxMode: true }, maxModeProviders: ['trae'] } },
  }
  const call = async method => replies[method]
  const view = await client.readMaxModePill(call, 'trae', 'm')
  assert.equal(JSON.stringify(view), JSON.stringify({ value: false, global: true, maxContext: 1_000_000, regularContext: 200_000 }))
  assert.equal(await client.readMaxModePill(call, 'trae', 'plain'), null)
  replies['automation.status'].value.maxModeProviders = []
  assert.equal(await client.readMaxModePill(call, 'trae', 'm'), null, '共用模式不显示')
})


test('去重：Max 能力模型不出上下文档位药丸，普通模型仍保留', async () => {
  const replies = {
    'model.list': { ok: true, value: { models: [
      { id: 'max-model', contextWindow: 1_000_000, contextOptions: [1_000_000], maxModeCapable: true },
      { id: 'plain-model', contextWindow: 256_000, contextOptions: [256_000] },
    ] } },
    'model.params': { ok: true, value: { contextQuickWrite: true, params: {} } },
  }
  const call = async method => replies[method]
  assert.equal(await client.readContextPill(call, 'pack', 'trae', 'max-model'), null, 'Max 模型只保留 Max 模式控件')
  const plain = await client.readContextPill(call, 'pack', 'trae', 'plain-model')
  assert.equal(plain.capacity, 256_000)
  assert.equal(JSON.stringify(plain.exact), '[256000]')
})
