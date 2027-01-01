// 扩展 API Key 渠道目录 freshness 回归：空目录、失败保留旧值、缺字段与媒体反例。
// 全部网络响应由内存桩提供，不使用真实 Key、不登录、不发推理请求。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApiKeyManager } from '../lib/apikey-channel.js'
import { apikeyProvider } from '../lib/apikey-providers.js'

const KEY = 'sk-offline-fixture'
const cases = [
  { id: 'stepfun', model: { id: 'step-5', model_type: '大语言模型', supported_protocols: ['chat'] }, empty: 'fallback' },
  { id: 'antmaas', model: { id: 'ling-3.2-flash', display_name: 'Ling-3.2-flash' }, empty: 'remote' },
  { id: 'teleai', model: { id: 'Xing4.1-Preview', protocols: ['openai'] }, empty: 'remote' },
]

function credentials() {
  const values = new Map()
  return {
    values,
    async resolve(key) { return values.has(key) ? { value: values.get(key) } : undefined },
    async set(key, value) { values.set(key, value) },
    async unset(key) { values.delete(key) },
  }
}

function context(service) {
  return {
    credentials: service,
    logger: { warn() {}, error() {}, info() {} },
    get(name) { return this[name] },
  }
}

const modelSettings = {
  async list(rows) { return rows.map(row => ({ ...row, enabled: true })) },
}

async function managerFor(t, id, respond) {
  const dir = await mkdtemp(join(tmpdir(), 'apikey-extended-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const base = apikeyProvider(id)
  const spec = { ...base, media: undefined, keyQuota: undefined, consoleQuota: undefined, balance: null }
  const manager = createApiKeyManager(context(credentials()), spec, {
    stateFile: join(dir, 'state.json'),
    catalogFile: join(dir, 'catalog.json'),
    modelSettingsFile: join(dir, 'models.json'),
    modelSettings,
    fetch: respond,
  })
  t.after(() => manager.dispose())
  await manager.call('apikey.setKey', { provider: id, apiKey: KEY })
  return manager
}

function catalogResponse(url, row, empty) {
  const parsed = new URL(url)
  if (parsed.hostname === 'maas.antdigital.com' && parsed.pathname.includes('/model-service/public/page-list')) {
    return Response.json({ success: true, data: { total: 0, items: [] } })
  }
  return Response.json({ data: empty ? [] : [row] })
}

for (const item of cases) {
  test(`${item.id}：远端失败保留上次成功目录，不把失败当空目录`, async t => {
    let offline = false
    const manager = await managerFor(t, item.id, async url => {
      if (offline) return new Response(null, { status: 503 })
      return catalogResponse(url, item.model, false)
    })
    const first = await manager.collectSnapshot()
    assert.equal(first.catalogSource, 'remote')
    assert.deepEqual(first.models.map(row => row.id), [item.model.id])
    offline = true
    manager.invalidate()
    const second = await manager.collectSnapshot()
    assert.equal(second.catalogSource, 'cached')
    assert.equal(second.catalogError, true)
    assert.deepEqual(second.models.map(row => row.id), [item.model.id])
  })

  test(`${item.id}：明确空目录按规格回落或清空，且不标读取失败`, async t => {
    const manager = await managerFor(t, item.id, async url => catalogResponse(url, item.model, true))
    const snapshot = await manager.collectSnapshot()
    assert.equal(snapshot.catalogSource, item.empty)
    assert.equal(snapshot.catalogError, false)
    if (item.id === 'stepfun') assert.ok(snapshot.models.some(row => row.id === 'step-5'))
    else assert.deepEqual(snapshot.models, [])
  })
}
