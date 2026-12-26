import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { build } from 'esbuild'
import { trae } from '../src/client/providers/trae.js'
import { packSettings } from '../src/client/providers/pack.js'
import { createAutomationSettings } from '../lib/automation-settings.js'

const kernel = new URL('./kernel.mjs', import.meta.url).href
const hooks = registerHooks({
  resolve(id, context, next) {
    return id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, context)
  },
})

async function loadModule(path) {
  const entry = new URL(path, import.meta.url)
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
    platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'],
  })
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)
}

const { traeGatewaySignatureHeaders, TRAE_GATEWAY_SIGNATURE_MAX_LENGTH } = await loadModule('../vendor/channel-pack/src/trae-gateway-signature.ts')
const { traeAgentTaskHeaders } = await loadModule('../vendor/channel-pack/src/trae-agent-task.ts')
const { traeSOLOHeaders } = await loadModule('../vendor/channel-pack/src/trae.ts')

const credential = {
  uid: 'fixture-uid', access_token: 'fixture-token', machine_id: 'fixture-machine',
  device_id: '123456789012345', refresh_token: 'fixture-refresh', expires_at: String(Date.now() + 60_000),
}
const product = { appId: '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8', deviceBrand: 'PC', userAgent: 'TraeClient/TTNet', ideVersion: '3.4.38', ideVersionCode: '20261124' }
const enabled = { enabled: true, helios: '  helios-value  ', medusa: ' medusa-value ' }

test('自定义网关头默认关闭，不产生异常字段', () => {
  assert.deepEqual(traeGatewaySignatureHeaders(), {})
  assert.deepEqual(traeGatewaySignatureHeaders({ enabled: false, helios: 'h', medusa: 'm' }), {})
  assert.equal('X-Helios' in traeAgentTaskHeaders(credential, product, null), false)
  assert.equal('X-Medusa' in traeSOLOHeaders(credential, product, true), false)
})

test('用户显式开启后原样发送两个值，仅清理首尾空白', () => {
  assert.deepEqual(traeGatewaySignatureHeaders(enabled), { 'X-Helios': 'helios-value', 'X-Medusa': 'medusa-value' })
  const task = traeAgentTaskHeaders(credential, product, null, enabled)
  assert.equal(task['X-Helios'], 'helios-value')
  assert.equal(task['X-Medusa'], 'medusa-value')
  const chat = traeSOLOHeaders(credential, product, true, enabled)
  assert.equal(chat['X-Helios'], 'helios-value')
  assert.equal(chat['X-Medusa'], 'medusa-value')
})

test('缺项与超长值 fail-closed，插件不会代为生成', () => {
  assert.throws(() => traeGatewaySignatureHeaders({ enabled: true, helios: '', medusa: 'm' }), /X-Helios 或 X-Medusa 为空/)
  assert.throws(() => traeGatewaySignatureHeaders({ enabled: true, helios: 'h', medusa: '' }), /X-Helios 或 X-Medusa 为空/)
  assert.throws(() => traeGatewaySignatureHeaders({ enabled: true, helios: 'h'.repeat(TRAE_GATEWAY_SIGNATURE_MAX_LENGTH + 1), medusa: 'm' }), /过长/)
})

test('自动化配置默认关闭、持久化，并拒绝缺项启用', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'trae-gateway-settings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'automation.json')
  const first = createAutomationSettings({ file })
  assert.deepEqual(first.traeGatewaySignature(), { enabled: false, helios: '', medusa: '' })
  await assert.rejects(first.update({ traeGatewaySignatureEnabled: true }), /请先填写/)
  await first.update({ traeGatewayHelios: 'h', traeGatewayMedusa: 'm' })
  await first.update({ traeGatewaySignatureEnabled: true })
  assert.deepEqual(first.traeGatewaySignature(), { enabled: true, helios: 'h', medusa: 'm' })
  const reopened = createAutomationSettings({ file })
  assert.deepEqual(reopened.traeGatewaySignature(), { enabled: true, helios: 'h', medusa: 'm' })
  await assert.rejects(reopened.update({ traeGatewayHelios: '' }), /请先填写/)
  await reopened.update({ traeGatewaySignatureEnabled: false, traeGatewayHelios: '', traeGatewayMedusa: '' })
  assert.deepEqual(reopened.traeGatewaySignature(), { enabled: false, helios: '', medusa: '' })
})

test('渠道行只在独立模式显示，默认关闭且带风险与配置表单', () => {
  const row = state => packSettings(trae).channel(state).find(item => item.id === 'gateway-signature')
  const base = { statuses: {}, automation: { gatewaySignatureProviders: ['trae'], config: {} } }
  const off = row(base)
  assert.equal(off.enabled, undefined, '未填值时开关不可启用')
  assert.match(off.warning, /风控.*封号/)
  assert.equal(off.form.kind, 'traeGatewaySignature')
  assert.deepEqual(off.form.call, ['setAutomationConfig'])
  const ready = row({ ...base, automation: { ...base.automation, config: { traeGatewayHelios: 'h', traeGatewayMedusa: 'm' } } })
  assert.equal(ready.enabled, false)
  assert.deepEqual(ready.toggle, ['setAutomationConfig', { traeGatewaySignatureEnabled: true }])
  const on = row({ ...base, automation: { ...base.automation, config: { traeGatewaySignatureEnabled: true, traeGatewayHelios: 'h', traeGatewayMedusa: 'm' } } })
  assert.equal(on.enabled, true)
  assert.deepEqual(on.toggle, ['setAutomationConfig', { traeGatewaySignatureEnabled: false }])
  assert.equal(row({ ...base, automation: { ...base.automation, gatewaySignatureProviders: [] } }), undefined)
})

test('自定义网关头表单回填并在保存时提交两个字段', () => {
  let src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  src = src.replace("return { name: 'dsh-unified-router',", "globalThis.__gatewayForm = TraeGatewaySignatureForm; return { name: 'dsh-unified-router',")
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState: value => [value, () => {}], useRef: value => ({ current: value }), useEffect() {},
  }
  const ctx = { window: { __ModuleLoader__: { load: def => def.factory(() => React) } }, console }
  ctx.globalThis = ctx
  vm.runInNewContext(src, ctx)
  const writes = []
  const tree = ctx.__gatewayForm({ value: { helios: 'h', medusa: 'm' }, disabled: false, onSave: value => writes.push(value) })
  const inputs = []
  const walk = node => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'input') inputs.push(node)
    for (const child of node.children || []) walk(child)
  }
  walk(tree)
  assert.deepEqual(inputs.map(input => input.props.type), ['password', 'password'])
  tree.props.onSubmit({ preventDefault() {} })
  assert.equal(JSON.stringify(writes), JSON.stringify([{ traeGatewayHelios: 'h', traeGatewayMedusa: 'm' }]))
})
