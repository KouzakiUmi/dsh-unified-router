import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

const { traeGatewaySignatureHeaders } = await loadModule('../vendor/channel-pack/src/trae-gateway-signature.ts')
const { traeAgentTaskHeaders } = await loadModule('../vendor/channel-pack/src/trae-agent-task.ts')
const { traeSOLOHeaders } = await loadModule('../vendor/channel-pack/src/trae.ts')

const credential = {
  uid: 'fixture-uid', access_token: 'fixture-token', machine_id: 'fixture-machine',
  device_id: '123456789012345', refresh_token: 'fixture-refresh', expires_at: String(Date.now() + 60_000),
}
const product = { appId: '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8', deviceBrand: 'PC', userAgent: 'TraeClient/TTNet', ideVersion: '3.4.38', ideVersionCode: '20261124' }
const trace = '0123456789abcdef0123456789abcdef'
const span = '0123456789abcdef'

test('默认关闭：不产生 X-Helios / X-Medusa', () => {
  assert.deepEqual(traeGatewaySignatureHeaders(undefined, trace, span), {})
  assert.deepEqual(traeGatewaySignatureHeaders({ enabled: false }, trace, span), {})
  const task = traeAgentTaskHeaders(credential, product, null)
  assert.equal('X-Helios' in task, false)
  assert.equal('X-Medusa' in task, false)
  const solo = traeSOLOHeaders(credential, product, true)
  assert.equal('X-Helios' in solo, false)
  assert.equal('X-Medusa' in solo, false)
})

test('开启后按 dsh-providers-hub 实现生成与 trace 同源的两个头', () => {
  assert.deepEqual(traeGatewaySignatureHeaders({ enabled: true }, trace, span), {
    'X-Helios': `1:${trace}:${span}`,
    'X-Medusa': `m${trace.slice(0, 16)}`,
  })
  const sealed = { pin: '0001020304050607', at: '1700000000' }
  for (const body of [null, sealed]) {
    const headers = traeAgentTaskHeaders(credential, product, body, { enabled: true })
    const traceId = headers['X-Custom-Trace-Id']
    const traceSpan = headers.Traceparent.split('-')[2]
    assert.match(traceId, /^[0-9a-f]{32}$/)
    assert.match(traceSpan, /^[0-9a-f]{16}$/)
    assert.equal(headers.Traceparent, `00-${traceId}-${traceSpan}-01`)
    assert.equal(headers['X-Helios'], `1:${traceId}:${traceSpan}`)
    assert.equal(headers['X-Medusa'], `m${traceId.slice(0, 16)}`)
    assert.equal(headers['X-Medusa'].length, 17)
  }
  const first = traeAgentTaskHeaders(credential, product, null, { enabled: true })
  const second = traeAgentTaskHeaders(credential, product, null, { enabled: true })
  assert.notEqual(first['X-Custom-Trace-Id'], second['X-Custom-Trace-Id'])
  assert.notEqual(first['X-Helios'], second['X-Helios'])
  // 对齐 dsh-providers-hub：普通 SOLO 对话头不带这两个字段，只在 Agent 任务请求里生成。
  const solo = traeSOLOHeaders(credential, product, true, { enabled: true })
  assert.equal('X-Helios' in solo, false)
  assert.equal('X-Medusa' in solo, false)
})

test('自动化配置：开关默认关闭、可直接启用并持久化', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'trae-gateway-settings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'automation.json')
  const first = createAutomationSettings({ file })
  assert.deepEqual(first.traeGatewaySignature(), { enabled: false })
  const snap = first.snapshot()
  assert.equal('traeGatewayHelios' in snap, false)
  assert.equal('traeGatewayMedusa' in snap, false)
  await first.update({ traeGatewaySignatureEnabled: true })
  assert.deepEqual(first.traeGatewaySignature(), { enabled: true })
  const reopened = createAutomationSettings({ file })
  assert.deepEqual(reopened.traeGatewaySignature(), { enabled: true })
  await reopened.update({ traeGatewaySignatureEnabled: false })
  assert.deepEqual(createAutomationSettings({ file }).traeGatewaySignature(), { enabled: false })
})

test('旧版手动字段升级后沿用开关状态，不再暴露也不再写入', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'trae-gateway-legacy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'automation.json')
  await writeFile(file, JSON.stringify({
    version: 1, autoCheckin: true, traeGatewaySignatureEnabled: true,
    traeGatewayHelios: 'old-helios', traeGatewayMedusa: 'old-medusa',
  }))
  const settings = createAutomationSettings({ file })
  assert.deepEqual(settings.traeGatewaySignature(), { enabled: true })
  const snap = settings.snapshot()
  assert.equal('traeGatewayHelios' in snap, false)
  assert.equal('traeGatewayMedusa' in snap, false)
  await settings.update({ traeGatewaySignatureEnabled: false })
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.equal('traeGatewayHelios' in saved, false)
  assert.equal('traeGatewayMedusa' in saved, false)
  assert.equal(saved.traeGatewaySignatureEnabled, false)
  await assert.rejects(settings.update({ traeGatewayHelios: 'x' }), /自动化设置无效/)
})

test('渠道行只在独立模式显示，默认关闭，注明 dsh-providers-hub 实现与后果自负', () => {
  const row = state => packSettings(trae).channel(state).find(item => item.id === 'gateway-signature')
  const base = { statuses: {}, automation: { gatewaySignatureProviders: ['trae'], config: {} } }
  const off = row(base)
  assert.match(off.name, /dsh-providers-hub/)
  assert.match(off.warning, /dsh-providers-hub/)
  assert.match(off.warning, /风控.*封号/)
  assert.match(off.warning, /后果自负/)
  assert.equal(off.enabled, false)
  assert.equal('form' in off, false)
  assert.deepEqual(off.toggle, ['setAutomationConfig', { traeGatewaySignatureEnabled: true }])
  const on = row({ ...base, automation: { ...base.automation, config: { traeGatewaySignatureEnabled: true } } })
  assert.equal(on.enabled, true)
  assert.deepEqual(on.toggle, ['setAutomationConfig', { traeGatewaySignatureEnabled: false }])
  assert.equal(row({ ...base, automation: { ...base.automation, gatewaySignatureProviders: [] } }), undefined)
})
