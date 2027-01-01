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
async function setup(t, { spec = makeSpec(), fetchImpl, registered = [], isMediaEnabled = () => true, loadMediaModule } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'media-apikey-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const credentials = credentialsFixture()
  const registerParams = []
  const manager = createApiKeyManager(ctxOf(credentials), spec, {
    stateFile: join(dir, 'state.json'), catalogFile: join(dir, 'catalog.json'), mediaCatalogFile: join(dir, 'media-catalog.json'),
    modelSettingsFile: join(dir, 'models.json'),
    fetch: fetchImpl ?? (async () => new Response(JSON.stringify(RAW), { status: 200, headers: { 'content-type': 'application/json' } })),
    modelSettings: { list: async rows => rows.map(r => ({ ...r, enabled: true })), snapshot: async () => ({}), change: async () => [] },
    loadMediaModule: loadMediaModule ?? (async () => ({ registerMediaProvider: params => { registerParams.push(params); const { resolveContexts, isEnabled } = params; return { id: spec.id, title: spec.title, modalities: { video: true, audio: true }, resolveContexts, isEnabled, video: { models: [{ id: 'video-1' }] }, audio: { tts: { models: [{ id: 'tts-1' }] } } } } })),
    registerMediaProvider: entry => { registered.push(entry); return () => { const i = registered.indexOf(entry); if (i >= 0) registered.splice(i, 1) } },
    isMediaEnabled,
  })
  t.after(() => manager.dispose())
  return { manager, credentials, registered, registerParams, dir }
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

test('媒体注册注入 readMediaCatalog / outputDir / attachments / fetchImpl', async t => {
  const { manager, credentials, registerParams } = await setup(t)
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk')
  await manager.collectSnapshot()
  assert.equal(registerParams.length, 1)
  const params = registerParams[0]
  assert.equal(typeof params.readMediaCatalog, 'function')
  assert.equal(typeof params.resolveContexts, 'function')
  assert.equal(typeof params.isEnabled, 'function')
  assert.ok(params.outputDir, '提供 outputDir')
  assert.equal(typeof params.fetchImpl, 'function')
  const catalog = await params.readMediaCatalog()
  assert.deepEqual(catalog.models.map(m => m.id), ['video-1', 'tts-1'])
})

test('空目录 / 部分解析失败不用 fallback 覆盖成功媒体缓存', async t => {
  let parseImpl = json => (json?.data ?? []).filter(r => r.kind === 'media').map(r => ({ id: r.id, modality: r.modality, name: r.name }))
  const spec = makeSpec()
  spec.media.parseCatalog = json => parseImpl(json)
  const { manager, credentials } = await setup(t, { spec })
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk')
  const first = await manager.readMediaCatalog()
  assert.equal(first.source, 'remote')
  assert.deepEqual(first.models.map(m => m.id), ['video-1', 'tts-1'])
  // 媒体解析改为抛错（部分失败）；聊天解析仍正常。
  parseImpl = () => { throw new Error('media parse boom') }
  manager.invalidate()
  const second = await manager.readMediaCatalog()
  assert.equal(second.source, 'cached', '回落成功缓存而非 fallback')
  assert.deepEqual(second.models.map(m => m.id), ['video-1', 'tts-1'])
  assert.equal(second.error, true)
  const snapshot = await manager.collectSnapshot()
  assert.deepEqual(snapshot.models.map(m => m.id), ['chat-1'], '聊天目录不受影响')
})

test('远端空表可写入并读回缓存（空表替换旧 fallback）', async t => {
  let parseImpl = json => (json?.data ?? []).filter(r => r.kind === 'media').map(r => ({ id: r.id, modality: r.modality, name: r.name }))
  const spec = makeSpec()
  spec.media.parseCatalog = json => parseImpl(json)
  const { manager, credentials } = await setup(t, { spec })
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk')
  parseImpl = () => [] // 远端成功但媒体空表
  const first = await manager.readMediaCatalog()
  assert.equal(first.source, 'remote')
  assert.deepEqual(first.models, [])
  parseImpl = () => { throw new Error('boom') }
  manager.invalidate()
  const second = await manager.readMediaCatalog()
  assert.equal(second.source, 'cached', '空缓存有效，回落空表而非 fallback')
  assert.deepEqual(second.models, [], '空表替换旧 fallback')
})

test('换 Key / 目录变化重建 entry：Key A happywan → Key B 空表后 registered 不保留 happywan', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-rebuild-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const credentials = credentialsFixture()
  const registered = []; const released = []
  const spec = makeSpec()
  spec.media.parseCatalog = json => json.media ?? []
  const fetchImpl = async (url, init) => {
    const key = init.headers.authorization.replace('Bearer ', '')
    const media = key === 'sk-A' ? [{ id: 'happywan', modality: 'video', name: 'happywan' }] : []
    return new Response(JSON.stringify({ data: [{ id: 'chat-1', kind: 'chat', name: 'Chat' }], media }), { status: 200 })
  }
  const manager = createApiKeyManager(ctxOf(credentials), spec, {
    stateFile: join(dir, 'state.json'), catalogFile: join(dir, 'catalog.json'), mediaCatalogFile: join(dir, 'media-catalog.json'), modelSettingsFile: join(dir, 'models.json'),
    fetch: fetchImpl, modelSettings: { list: async rows => rows.map(r => ({ ...r, enabled: true })), snapshot: async () => ({}), change: async () => [] },
    loadMediaModule: async () => ({ registerMediaProvider: async params => { const catalog = await params.readMediaCatalog(); return { id: spec.id, title: spec.title, modalities: { video: true }, resolveContexts: params.resolveContexts, isEnabled: params.isEnabled, video: { models: catalog.models.map(m => ({ id: m.id })) } } } }),
    registerMediaProvider: entry => { registered.push(entry); return () => { released.push(entry) } },
    isMediaEnabled: () => true,
  })
  t.after(() => manager.dispose())
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk-A')
  await manager.collectSnapshot()
  assert.deepEqual(registered.at(-1).video.models.map(m => m.id), ['happywan'])
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk-B')
  await manager.call('apikey.setKey', { provider: 'fixture-key', apiKey: 'sk-B' })
  await manager.collectSnapshot()
  assert.ok(released.length >= 1, '换 Key 注销旧 entry')
  assert.deepEqual(registered.at(-1).video.models.map(m => m.id), [], '重建后不保留 happywan')
})

test('collectSnapshot 只拉一次上游（data:[] / 仅 happywan 均不双拉）', async t => {
  for (const media of [[], [{ id: 'happywan', modality: 'video', name: 'happywan' }]]) {
    const dir = await mkdtemp(join(tmpdir(), 'media-once-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const credentials = credentialsFixture()
    const spec = makeSpec()
    spec.media.parseCatalog = json => json.media ?? []
    let fetches = 0
    const fetchImpl = async () => { fetches++; return new Response(JSON.stringify({ data: [{ id: 'chat-1', kind: 'chat', name: 'Chat' }], media }), { status: 200 }) }
    const manager = createApiKeyManager(ctxOf(credentials), spec, {
      stateFile: join(dir, 'state.json'), catalogFile: join(dir, 'catalog.json'), mediaCatalogFile: join(dir, 'media-catalog.json'), modelSettingsFile: join(dir, 'models.json'),
      fetch: fetchImpl, modelSettings: { list: async rows => rows.map(r => ({ ...r, enabled: true })), snapshot: async () => ({}), change: async () => [] },
      loadMediaModule: async () => ({ registerMediaProvider: async params => { await params.readMediaCatalog(); return { id: spec.id, title: spec.title, modalities: { video: true }, resolveContexts: params.resolveContexts, isEnabled: params.isEnabled, video: { models: [] } } } }),
      registerMediaProvider: () => () => {}, isMediaEnabled: () => true,
    })
    t.after(() => manager.dispose())
    credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk')
    await manager.collectSnapshot()
    assert.equal(fetches, 1, `media=${JSON.stringify(media)} 只拉一次`)
  }
})

test('旧 Key 迟到响应不覆盖新 Key 目录', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-late-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const credentials = credentialsFixture()
  const spec = makeSpec()
  spec.media.parseCatalog = json => json.media ?? []
  let releaseA
  const fetchImpl = async (url, init) => {
    const key = init.headers.authorization.replace('Bearer ', '')
    if (key === 'sk-A') { await new Promise(r => { releaseA = r }); return new Response(JSON.stringify({ data: [{ id: 'chat-A', kind: 'chat', name: 'A' }], media: [{ id: 'happywan', modality: 'video', name: 'happywan' }] }), { status: 200 }) }
    return new Response(JSON.stringify({ data: [{ id: 'chat-B', kind: 'chat', name: 'B' }], media: [] }), { status: 200 })
  }
  const manager = createApiKeyManager(ctxOf(credentials), spec, {
    stateFile: join(dir, 'state.json'), catalogFile: join(dir, 'catalog.json'), mediaCatalogFile: join(dir, 'media-catalog.json'), modelSettingsFile: join(dir, 'models.json'),
    fetch: fetchImpl, modelSettings: { list: async rows => rows.map(r => ({ ...r, enabled: true })), snapshot: async () => ({}), change: async () => [] },
    loadMediaModule: async () => ({ registerMediaProvider: async () => ({ id: spec.id, title: spec.title, modalities: { video: true }, resolveContexts: async () => [], isEnabled: () => true, video: { models: [] } }) }),
    registerMediaProvider: () => () => {}, isMediaEnabled: () => true,
  })
  t.after(() => manager.dispose())
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk-A')
  const pA = manager.readMediaCatalog() // 启动 A 的远端拉取（挂起）
  await new Promise(r => setTimeout(r, 10))
  manager.invalidate() // 模拟换 Key / 刷新使代次失效
  releaseA?.() // 释放迟到的 A 响应
  await pA.catch(() => {}) // 迟到 A 响应被代次校验丢弃
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk-B')
  const final = await manager.readMediaCatalog()
  assert.deepEqual(final.models, [], '迟到 A 响应不被写入，目录为 B 的空表')
})

test('setToolsEnabled 无条件触发 onMediaChanged（不依赖签名命中）', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-tools-notify-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const credentials = credentialsFixture()
  const spec = makeSpec()
  spec.tools = { module: './tools.js', register: 'registerTools' }
  let notified = 0
  const services = { credentials, logger: { warn() {}, error() {}, info() {} }, llm: {}, tools: { register: () => () => {} } }
  const ctx = { ...services, get(name) { return this[name] } }
  const manager = createApiKeyManager(ctx, spec, {
    stateFile: join(dir, 'state.json'), catalogFile: join(dir, 'catalog.json'), mediaCatalogFile: join(dir, 'media-catalog.json'), modelSettingsFile: join(dir, 'models.json'),
    fetch: async () => new Response(JSON.stringify(RAW), { status: 200 }),
    modelSettings: { list: async rows => rows.map(r => ({ ...r, enabled: true })), snapshot: async () => ({}), change: async () => [] },
    loadToolsModule: async () => ({ registerTools: async () => () => {} }),
    loadToolsRuntime: async () => ({ defineTool: x => x }),
    loadMediaModule: async () => ({ registerMediaProvider: async () => ({ id: spec.id, title: spec.title, modalities: { video: true }, resolveContexts: async () => [], isEnabled: () => true, video: { models: [] } }) }),
    registerMediaProvider: () => () => {}, isMediaEnabled: () => true,
    onMediaChanged: () => { notified++ },
  })
  t.after(() => manager.dispose())
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk')
  await manager.collectSnapshot()
  const baseline = notified
  assert.ok(baseline >= 1)
  await manager.call('apikey.setToolsEnabled', { provider: 'fixture-key', enabled: true })
  assert.ok(notified > baseline, '启用工具无条件通知')
  const after = notified
  await manager.call('apikey.setToolsEnabled', { provider: 'fixture-key', enabled: false })
  assert.ok(notified > after, '关闭工具无条件通知')
})

test('失败轮 refreshMedia 消费快照不双拉', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-fail-once-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const credentials = credentialsFixture()
  const spec = makeSpec()
  let fetches = 0
  const manager = createApiKeyManager(ctxOf(credentials), spec, {
    stateFile: join(dir, 'state.json'), catalogFile: join(dir, 'catalog.json'), mediaCatalogFile: join(dir, 'media-catalog.json'), modelSettingsFile: join(dir, 'models.json'),
    fetch: async () => { fetches++; throw new Error('upstream down') },
    modelSettings: { list: async rows => rows.map(r => ({ ...r, enabled: true })), snapshot: async () => ({}), change: async () => [] },
    loadMediaModule: async () => ({ registerMediaProvider: async () => ({ id: spec.id, title: spec.title, modalities: { video: true }, resolveContexts: async () => [], isEnabled: () => true, video: { models: [] } }) }),
    registerMediaProvider: () => () => {}, isMediaEnabled: () => true,
  })
  t.after(() => manager.dispose())
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk')
  await manager.collectSnapshot()
  assert.equal(fetches, 1, '首次 fetch 抛错，refreshMedia 消费快照不再拉')
})

test('快照媒体诊断：模态/模型/目录来源；视频下载主机缺失为布尔，不透出主机与 Key', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-diag-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const credentials = credentialsFixture()
  const spec = makeSpec()
  const entryOf = hosts => ({ id: spec.id, title: spec.title, modalities: { video: true, audio: true },
    resolveContexts: async () => [{ id: 'scope', key: 'sk' }], isEnabled: () => true,
    video: { models: [{ id: 'video-1' }], download: { allowedHosts: hosts } }, audio: { tts: { models: [{ id: 'tts-1' }] } } })
  const makeManager = (hosts, env) => createApiKeyManager(ctxOf(credentials), spec, {
    stateFile: join(dir, 'state.json'), catalogFile: join(dir, 'catalog.json'), mediaCatalogFile: join(dir, 'media-catalog.json'), modelSettingsFile: join(dir, 'models.json'),
    fetch: async () => new Response(JSON.stringify(RAW), { status: 200 }),
    modelSettings: { list: async rows => rows.map(r => ({ ...r, enabled: true })), snapshot: async () => ({}), change: async () => [] },
    loadMediaModule: async () => ({ registerMediaProvider: async () => entryOf(hosts) }),
    registerMediaProvider: () => () => {}, isMediaEnabled: () => true, env,
  })
  // 无 Key：诊断仍在（兜底目录行给出模态与模型），但下载白名单无法核对 → 不写 downloadHostsMissing。
  const noKeyManager = makeManager([], {})
  t.after(() => noKeyManager.dispose())
  const noKey = await noKeyManager.collectSnapshot()
  assert.equal(noKey.media.video, true)
  assert.equal(noKey.media.catalogSource, 'fallback')
  assert.ok(noKey.media.models.some(m => m.id === 'video-fallback' && m.modality === 'video'))
  assert.equal(Object.hasOwn(noKey.media, 'downloadHostsMissing'), false, '无 entry 不谎报缺失')
  // 有 Key + 空白名单 + 空 env → 缺失；目录来源 remote，媒体模型带 modality。
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk')
  const missingManager = makeManager([], {})
  t.after(() => missingManager.dispose())
  const missing = await missingManager.collectSnapshot()
  assert.equal(missing.media.downloadHostsMissing, true)
  assert.equal(missing.media.catalogSource, 'remote')
  assert.ok(missing.media.models.some(m => m.id === 'video-1' && m.modality === 'video'))
  assert.doesNotMatch(JSON.stringify(missing.media), /\bsk\b|allowedHosts|NEVER_DISPLAY/)
  // env 追加可信主机 → 不再缺失（与执行器同一 resolveAllowedHosts 口径）。
  const envManager = makeManager([], { UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS: 'cdn.example' })
  t.after(() => envManager.dispose())
  const withEnv = await envManager.collectSnapshot()
  assert.equal(Object.hasOwn(withEnv.media, 'downloadHostsMissing'), false, 'env 配置后不缺失')
  // 规格白名单非空 → 不缺失。
  const hostsManager = makeManager(['cdn.example'], {})
  t.after(() => hostsManager.dispose())
  const withHosts = await hostsManager.collectSnapshot()
  assert.equal(Object.hasOwn(withHosts.media, 'downloadHostsMissing'), false)
})

test('快照媒体诊断：空目录与空 fallback 时从 entry 补齐 u2-tts/u2-asr', async t => {
  const spec = makeSpec({ fallback: [], parseCatalog: () => [] })
  const entry = {
    id: spec.id, title: spec.title, modalities: { audio: true },
    resolveContexts: async () => [{ id: 'scope', key: 'sk' }], isEnabled: () => true,
    audio: {
      tts: { models: [{ id: 'u2-tts', name: 'U2 TTS' }] },
      asr: { models: [{ id: 'u2-asr', name: 'U2 ASR' }] },
    },
  }
  const { manager, credentials } = await setup(t, {
    spec,
    loadMediaModule: async () => ({ registerMediaProvider: async () => entry }),
  })
  credentials.values.set('UNIFIED_ROUTER_FIXTURE_API_KEY', 'sk')
  const snapshot = await manager.collectSnapshot()
  assert.deepEqual(snapshot.media.models, [
    { id: 'u2-tts', name: 'U2 TTS', modality: 'audio' },
    { id: 'u2-asr', name: 'U2 ASR', modality: 'audio' },
  ])
  assert.equal(snapshot.media.audio, true)
  assert.equal(snapshot.media.catalogSource, 'remote')
})

test('无 media 规格的渠道快照不写 media 键（旧渠道兼容）', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-nokey-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const credentials = credentialsFixture()
  const spec = makeSpec()
  delete spec.media
  const manager = createApiKeyManager(ctxOf(credentials), spec, {
    stateFile: join(dir, 'state.json'), catalogFile: join(dir, 'catalog.json'), modelSettingsFile: join(dir, 'models.json'),
    fetch: async () => new Response(JSON.stringify(RAW), { status: 200 }),
    modelSettings: { list: async rows => rows.map(r => ({ ...r, enabled: true })), snapshot: async () => ({}), change: async () => [] },
  })
  t.after(() => manager.dispose())
  const snapshot = await manager.collectSnapshot()
  assert.equal(Object.hasOwn(snapshot, 'media'), false)
})
