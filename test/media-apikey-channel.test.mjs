import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApiKeyManager } from '../lib/apikey-channel.js'

// 虚构渠道：聊天行与媒体行在**同一次**原始响应里分流；共享管理器不认识渠道名。
const RAW = { data: [
  { id: 'chat-1', kind: 'chat', name: 'Chat 1' },
  { id: 'video-1', kind: 'media', modality: 'video', name: 'Video 1' },
  { id: 'tts-1', kind: 'media', modality: 'audio', name: 'TTS 1' },
] }
function makeSpec(mediaOverrides = {}) {
  return {
    id: 'fixture-key', title: 'Fixture', credentialRef: 'UNIFIED_ROUTER_FIXTURE_API_KEY',
    endpoint: 'https://api.fixture.example', baseUrl: 'https://api.fixture.example/v1',
    catalog: {
      request: key => ({ url: 'https://api.fixture.example/v1/models', headers: { authorization: 'Bearer ' + key } }),
      parse: json => (json?.data ?? []).filter(r => r.kind === 'chat').map(r => ({ id: r.id, name: r.name, context: 8192, output: 1024, attachment: false, reasoning: false, efforts: [] })),
    },
    media: {
      module: './media-providers/fixture.js', register: 'registerMediaProvider',
      parseCatalog: json => (json?.data ?? []).filter(r => r.kind === 'media').map(r => ({ id: r.id, modality: r.modality, name: r.name })),
      fallback: [{ id: 'video-fallback', modality: 'video', name: 'Video Fallback' }],
      ...mediaOverrides,
    },
    fallback: [{ id: 'chat-fallback', name: 'Chat Fallback', context: 8192, output: 1024, attachment: false, reasoning: false, efforts: [] }],
    effortBody: () => undefined, balance: null,
  }
}
function credentialsFixture(values = new Map()) {
  return { values, async resolve(k) { return values.has(k) ? { value: values.get(k) } : undefined }, async set(k, v) { values.set(k, v) }, async unset(k) { values.delete(k) } }
}
function ctxOf(credentials) {
  const services = { credentials, logger: { warn() {}, error() {}, info() {} }, llm: {} }
  return { ...services, get(name) { return this[name] } }
}
async function setup(t, { spec = makeSpec(), fetchImpl, registered = [], isMediaEnabled = () => true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'media-apikey-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const credentials = credentialsFixture()
  const manager = createApiKeyManager(ctxOf(credentials), spec, {
    stateFile: join(dir, 'state.json'), catalogFile: join(dir, 'catalog.json'), mediaCatalogFile: join(dir, 'media-catalog.json'),
    modelSettingsFile: join(dir, 'models.json'),
    fetch: fetchImpl ?? (async () => new Response(JSON.stringify(RAW), { status: 200, headers: { 'content-type': 'application/json' } })),
    modelSettings: { list: async rows => rows.map(r => ({ ...r, enabled: true })), snapshot: async () => ({}), change: async () => [] },
    loadMediaModule: async () => ({ registerMediaProvider: ({ resolveContexts, isEnabled }) => ({ id: spec.id, title: spec.title, modalities: { video: true, audio: true }, resolveContexts, isEnabled, video: { models: [{ id: 'video-1' }] }, audio: { tts: { models: [{ id: 'tts-1' }] } } }) }),
    registerMediaProvider: entry => { registered.push(entry); return () => { const i = registered.indexOf(entry); if (i >= 0) registered.splice(i, 1) } },
    isMediaEnabled,
  })
  t.after(() => manager.dispose())
  return { manager, credentials, registered, dir }
}

test('resolveMediaContext 用 keyScope 身份；换 Key 不串号；无 Key 返回 null', async t => {
  const { manager, credentials } = await setup(t)
  assert.equal(await manager.resolveMediaContext(), null)
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk-first')
  const first = await manager.resolveMediaContext()
  assert.equal(first.key, 'sk-first')
  assert.match(first.id, /^[0-9a-f]{12}$/)
  assert.ok(!first.id.includes('sk-first'), '身份是非秘密 hash')
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk-second')
  const second = await manager.resolveMediaContext()
  assert.notEqual(second.id, first.id, '换 Key 作用域改变')
})

test('readMediaCatalog 与聊天目录同一次响应分流；媒体行不进聊天 models', async t => {
  let fetches = 0
  const fetchImpl = async () => { fetches++; return new Response(JSON.stringify(RAW), { status: 200 }) }
  const { manager, credentials } = await setup(t, { fetchImpl })
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk')
  const media = await manager.readMediaCatalog()
  assert.deepEqual(media.models.map(m => m.id), ['video-1', 'tts-1'])
  assert.equal(media.source, 'remote')
  const snapshot = await manager.collectSnapshot()
  assert.deepEqual(snapshot.models.map(m => m.id), ['chat-1'], '媒体行不进聊天目录')
  assert.equal(fetches, 1, '不为媒体再发一轮上游请求')
})

test('媒体解析失败只回落媒体缓存 / fallback，不拖累聊天目录', async t => {
  const spec = makeSpec({ parseCatalog: () => { throw new Error('media parse boom') } })
  const { manager, credentials } = await setup(t, { spec })
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk')
  const media = await manager.readMediaCatalog()
  assert.equal(media.error, true)
  assert.deepEqual(media.models.map(m => m.id), ['video-fallback'])
  const snapshot = await manager.collectSnapshot()
  assert.deepEqual(snapshot.models.map(m => m.id), ['chat-1'], '聊天目录不受媒体解析失败影响')
  assert.equal(snapshot.catalogError, false)
})

test('实例级媒体注册：注入 resolveContexts / isEnabled；无 Key 不注册', async t => {
  const registered = []
  const { manager, credentials } = await setup(t, { registered, isMediaEnabled: m => m === 'video' })
  assert.equal(registered.length, 0, '无 Key 不注册')
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk')
  await manager.collectSnapshot()
  assert.equal(registered.length, 1)
  const entry = registered[0]
  assert.equal(entry.id, 'fixture-key')
  assert.equal(entry.isEnabled('video'), true)
  assert.equal(entry.isEnabled('audio'), false, 'isEnabled 由装配层闸门注入')
  const contexts = await entry.resolveContexts()
  assert.equal(contexts[0].key, 'sk')
  assert.match(contexts[0].id, /^[0-9a-f]{12}$/)
})