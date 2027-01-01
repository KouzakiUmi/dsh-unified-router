import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

import { publicWebUrl, publicHttpsUrl } from '../lib/media-input.js'
import { publicHttpsUrl as sharedPublicHttpsUrl } from '../lib/media-providers/shared.js'
import { createMediaBindings, sanitizeBinding } from '../lib/media-bindings.js'
import { registerMediaFileRoute, MEDIA_FILE_PATH } from '../lib/media-file-route.js'
import { createAutomationSettings, publicAutomationConfig } from '../lib/automation-settings.js'
import { apply as applyWebHost } from '../lib/web-host.js'
import { createBalanceRouting } from '../lib/low-balance.js'
import { buildQuotaIngestPayloads } from '../lib/quota-ingest.js'
import { createDailyCheckin } from '../lib/daily-checkin.js'
import { dayOf, hashId, reserveRecord } from '../lib/automation-journal.js'
import { guardChunk } from '../lib/cot-loop-guard/stream.js'
import { createReasoningWatch } from '../lib/cot-loop-guard/watch.js'
import { createSettingsSnapshots } from '../lib/settings-snapshots.js'
import { registerGoQuota } from '../lib/go-quota.js'
import { registerMediaTools, VIDEO_GENERATE_TOOL, VIDEO_TASK_STATUS_TOOL } from '../lib/media-tools.js'
import { registerMediaProvider, listMediaProviders, __resetMediaProviders } from '../lib/media-registry.js'
import { createMediaIntentStore } from '../lib/media-intent-store.js'
import { createMediaTaskStore } from '../lib/media-task-store.js'
import { createExtensionsHost } from '../lib/extensions-host.js'
import { startConsoleProxyLogin } from '../lib/console-proxy-login.js'
import { loginQuWorkWithRelay, __testing as quworkRelayTesting } from '../lib/managed-providers/quwork-login.js'
import { isProfileSegment, profileSegment } from '../lib/profile-paths.js'
import { readLimitedBytes, writeJsonAtomic, writeJsonAtomicSync } from '../lib/host-io.js'
import { createManagedModelSettings } from '../lib/managed-models.js'
import { createWorkBuddyModelSettings } from '../lib/workbuddy-models.js'
import { modelContextOptions } from '../lib/channel-contract.js'
import { fixtureProvider, mockAttachments, mockTools, defineToolStub, mockExec, mockFetch, jsonResponse, mp4Bytes } from './media-fixtures.mjs'

const clientSource = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const stylesSource = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')

function reactHarness() {
  const hooks = []; let cursor = 0; const scheduled = []
  return {
    hooks, begin() { cursor = 0 }, flush() { for (const run of scheduled.splice(0)) run() },
    dispose() { for (const hook of hooks) hook?.cleanup?.() },
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
      const index = cursor++
      if (!hooks[index]) hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
      return [hooks[index].value, value => { hooks[index].value = typeof value === 'function' ? value(hooks[index].value) : value }]
    },
    useRef(initial) { const index = cursor++; if (!hooks[index]) hooks[index] = { current: initial }; return hooks[index] },
    useEffect(run, deps) {
      const index = cursor++, old = hooks[index]
      if (!old || deps.some((value, i) => value !== old.deps[i])) scheduled.push(() => { old?.cleanup?.(); hooks[index] = { deps, cleanup: run() } })
    },
  }
}

function treeNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) treeNodes(child, out); return out }
  out.push(node)
  for (const child of node.children ?? []) treeNodes(child, out)
  return out
}

function loadClient(react = reactHarness()) {
  let module
  const slots = new Map()
  const context = {
    URL, AbortController, AbortSignal, crypto: globalThis.crypto, setTimeout, clearTimeout, setImmediate, navigator: {},
    window: { __ModuleLoader__: { load(spec) { module = spec.factory(() => react) } } },
  }
  const exposed = clientSource.replace(
    "return { name: 'dsh-unified-router',",
    'globalThis.__NoticeBar = NoticeBar; globalThis.__ConsoleCookieForm = ConsoleCookieForm; globalThis.__CredentialImportForm = CredentialImportForm; globalThis.__providerById = providerById; return { name: \'dsh-unified-router\',',
  )
  vm.runInNewContext(exposed, context, { filename: 'client.js' })
  const ctx = {
    slots: {
      inject(_name, fn) {
        const out = fn()
        if (out && typeof out[Symbol.iterator] === 'function') for (const _item of out) {}
      },
      register(spec, component) { slots.set(`${spec.name}:${spec.key ?? spec.id}`, { spec, component }) },
    },
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
  }
  module.apply(ctx)
  return {
    module, react, slots, ctx,
    NoticeBar: context.__NoticeBar,
    ConsoleCookieForm: context.__ConsoleCookieForm,
    CredentialImportForm: context.__CredentialImportForm,
    providerById: context.__providerById,
  }
}

test('IPv6 SSRF 过滤：拒绝 hex IPv4-mapped / fe80::/10 / 组播 / NAT64，并共享同一实现', () => {
  assert.equal(sharedPublicHttpsUrl, publicHttpsUrl)
  const blocked = [
    'https://[::ffff:127.0.0.1]/',
    'https://[::ffff:169.254.169.254]/latest/meta-data/',
    'https://[::ffff:10.0.0.1]/',
    'https://[::ffff:0.0.0.1]/',
    'https://[fe81::1]/',
    'https://[ff02::1]/',
    'https://[64:ff9b::127.0.0.1]/',
  ]
  for (const url of blocked) {
    assert.equal(publicHttpsUrl(url), '', `publicHttpsUrl 必须拒绝 ${url}`)
    assert.equal(publicWebUrl(url), '', `publicWebUrl 必须拒绝 ${url}`)
  }
  assert.equal(publicWebUrl('http://[::ffff:127.0.0.1]/'), '')
  assert.equal(publicHttpsUrl('https://example.com/audio.mp3'), 'https://example.com/audio.mp3')
  assert.equal(publicHttpsUrl('https://[2606:2800:220:1:248:1893:25c8:1946]/a.mp3'), 'https://[2606:2800:220:1:248:1893:25c8:1946]/a.mp3')
})

test('媒体绑定与文件路由：拒绝非 audio/video MIME，路由降级为 attachment 下载', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ur-mime-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const attachments = mockAttachments()
  const ref = await attachments.saveFileStream({ data: (async function* () { yield Buffer.from('<svg/>') })(), name: 'x.svg' })
  const bindings = createMediaBindings({ dir })
  await assert.rejects(() => bindings.create({ sessionId: 's1', modality: 'audio', mediaType: 'text/html', attachment: ref }), /媒体类型无效/)
  await assert.rejects(() => bindings.create({ sessionId: 's1', modality: 'video', mediaType: 'image/svg+xml', attachment: ref }), /媒体类型无效/)
  assert.equal(sanitizeBinding({
    version: 1, mediaId: '11111111-1111-1111-1111-111111111111', sessionId: 's1',
    modality: 'video', state: 'done', mediaType: 'text/html', tokenHashes: ['a'.repeat(64)], attachment: ref, createdAt: 1,
  }), null)

  let route
  const badBinding = { state: 'done', mediaType: 'text/html', attachment: ref }
  registerMediaFileRoute({
    connection: { fetch: { register(r) { route = r; return () => {} } } },
    bindings: { verify: async () => badBinding },
    attachments,
    sessions: { get: () => ({ id: 's1', deriveMessages: () => [{ role: 'tool', content: [{ type: 'file', attachment: ref }] }] }) },
  })
  const res = await route.fetch(new Request(`http://dsh.internal${MEDIA_FILE_PATH}?sessionId=s1&mediaId=11111111-1111-1111-1111-111111111111&token=${'a'.repeat(64)}`))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'application/octet-stream')
  assert.match(res.headers.get('content-disposition'), /^attachment;/)
})

test('automation-settings：配置文件损坏时 imageGeneration fail-closed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ur-auto-corrupt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'automation.json')
  await writeFile(file, '{not-json')
  const settings = createAutomationSettings({ file, defaults: { imageGeneration: true } })
  assert.equal(settings.snapshot().readError, true)
  assert.equal(settings.isImageGenerationEnabled(), false)
  assert.equal(publicAutomationConfig({ readError: true, imageGeneration: true }).imageGeneration, false)
})

test('profile-paths 与 host-io：路径安全校验、原子写、有界流式读及模型设置回滚', async t => {
  assert.equal(isProfileSegment('../evil'), false)
  assert.equal(isProfileSegment('.hidden'), false)
  assert.equal(isProfileSegment('main-1_test'), true)
  assert.equal(profileSegment({ get: name => name === 'profileContext' ? { name: 'dev-1' } : undefined }), 'dev-1')
  assert.equal(profileSegment({ get: name => name === 'profileContext' ? { name: '../bad' } : undefined }), null)

  const dir = await mkdtemp(join(tmpdir(), 'ur-host-io-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const asyncFile = join(dir, 'sub', 'a.json')
  const syncFile = join(dir, 'sub', 'b.json')
  await writeJsonAtomic(asyncFile, { ok: 1 })
  writeJsonAtomicSync(syncFile, { ok: 2 })
  assert.deepEqual(JSON.parse(await readFile(asyncFile, 'utf8')), { ok: 1 })
  assert.deepEqual(JSON.parse(await readFile(syncFile, 'utf8')), { ok: 2 })

  const truncated = await readLimitedBytes(new Response('abcdefghij'), 4, undefined, { truncate: true })
  assert.equal(truncated.toString('utf8'), 'abcd')
  await assert.rejects(() => readLimitedBytes(new Response('abcdefghij'), 4), /超过 4 字节/)

  const managedModels = createManagedModelSettings(join(dir, 'm.json'), 'qwenwork')
  const catalog = [{ id: 'm1', name: 'M1', context: 128_000, output: 8192, efforts: ['low', 'high'], attachment: false }]
  const before = await managedModels.snapshot()
  await managedModels.change('managed.setModelEnabled', { modelId: 'm1', enabled: false }, () => catalog)
  assert.equal((await managedModels.list(catalog))[0].enabled, false)
  await managedModels.restore(before)
  assert.equal((await managedModels.list(catalog))[0].enabled, true)

  const wbModels = createWorkBuddyModelSettings(join(dir, 'wb.json'))
  const wbBefore = await wbModels.snapshot()
  await wbModels.change('workbuddy.setModelEnabled', { modelId: 'm1', enabled: false }, () => catalog)
  assert.equal((await wbModels.list(catalog))[0].enabled, false)
  await wbModels.restore(wbBefore)
  assert.equal((await wbModels.list(catalog))[0].enabled, true)

  assert.deepEqual(modelContextOptions([200_000, 100_000, 100_000], 100_000), [100_000, 200_000])
})

test('web-host：sticky 选号覆盖 workbuddy/qwenwork/quwork；独立模式冲突立即 markReady 不挂死 15s', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ur-sticky-host-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const routes = new Map(); const cleanup = []; const streamHooks = []; const notes = new Map(); const orders = new Map()
  const connection = {
    createPeer: () => ({ dispose() {} }),
    createSharedFetchHandler: () => ({ async fetch(req) { const b = await req.json(); return Response.json({ type: 'server-response', rpcId: b.rpcId, result: { ok: false } }) } }),
    fetch: { register(r) { routes.set(r.path, r); return () => routes.delete(r.path) } },
  }
  const ctx = {
    connection, credentials: {}, llm: {}, accountPool: {},
    get: key => ctx[key], inject(_d, fn) { fn(ctx) }, effect(fn) { cleanup.push(fn()) },
    on(name, fn) { if (name === 'llm/stream') streamHooks.push(fn); return () => {} },
  }
  applyWebHost(ctx, { backend: 'standalone' }, {
    autoCollect: false, providerSwitchMigration: false, snapshotFile: join(dir, 'settings.json'),
    createManagedManager(_host, spec, deps) {
      notes.set(spec.id, deps.noteQuotaAccount)
      orders.set(spec.id, deps.quotaAccountOrder)
      return { call: async () => ({ accounts: [] }), collectSnapshot: async () => ({ accounts: [] }), dispose() {} }
    },
  })
  t.after(() => { for (const stop of cleanup.reverse()) stop?.() })
  const call = (method, payload) => routes.get('/api/unified-router').fetch(new Request('http://dsh.internal/api/unified-router', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'unified-router', payload: { method, payload } }),
  })).then(r => r.json())

  // 独立模式发现原插件 accountPool 时应立即 markReady()，不得等待 15s 超时。
  const started = Date.now()
  const packRes = await call('account.list', { provider: 'raccoon' })
  assert.equal(packRes.result.ok, false)
  assert.ok(Date.now() - started < 2000, `冲突路径不应挂死：耗时 ${Date.now() - started}ms`)

  await call('managed.snapshot', { provider: 'qwenwork' })
  await call('managed.snapshot', { provider: 'quwork' })
  await call('automation.setConfig', { routingMode: 'sticky' })
  for (const [id, routeProvider] of [['qwenwork', 'qwenwork'], ['quwork', 'unified-router-quwork']]) {
    const stream = streamHooks[0]({ provider: routeProvider, model: 'm1', sessionId: 's1' }, async function* () { notes.get(id)(id, 'acct-2', 'm1'); yield 1 })
    await stream.next(); await stream.return()
    assert.deepEqual(orders.get(id)(id, ['acct-1', 'acct-2'], { modelId: 'm1' }), ['acct-2', 'acct-1'], `${id} 必须支持 sticky`)
  }
})

test('low-balance：无低余额账号时仍降权 auth_expired/credential_error 账号', () => {
  const now = Date.now()
  const snapshot = {
    at: now,
    value: { accounts: [
      { id: 'bad', error: 'auth_expired', updatedAt: now },
      { id: 'ok1', balance: 200, updatedAt: now },
      { id: 'ok2', balance: 150, updatedAt: now },
    ] },
  }
  const { quotaAccountOrder } = createBalanceRouting({ read: () => snapshot, clock: () => now })
  assert.deepEqual(quotaAccountOrder('qwenwork', ['bad', 'ok1', 'ok2']), ['ok1', 'ok2', 'bad'])
})

test('quota-summary：WorkBuddy 同 uid 不同 id（个人+企业）分别计入汇总', () => {
  const now = Date.now()
  const payloads = buildQuotaIngestPayloads({
    'workbuddy/workbuddy.snapshot': {
      at: now, stale: false,
      value: { accounts: [
        { id: 'wb-personal', uid: 'same-uid', signedIn: true, enabled: true, updatedAt: now, windows: [{ name: 'Total credits', amount: 100, limit: 1000, unit: 'credits' }] },
        { id: 'wb-enterprise', uid: 'same-uid', signedIn: true, enabled: true, updatedAt: now, windows: [{ name: 'Total credits', amount: 250, limit: 1000, unit: 'credits' }] },
      ] },
    },
  }, { now: () => now })
  const wb = payloads.find(row => row.source === 'unified-router-workbuddy')
  assert.ok(wb)
  assert.equal(wb.quotas[0].amount.value, 1650)
})

test('daily-checkin：前日崩溃 inFlight 不阻断次日经 verify 确认 not-claimed 后的手动重签，且保留 pendingReason', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ur-checkin-inflight-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const day2 = Date.parse('2026-12-20T04:00:00Z')
  const yesterday = dayOf(day2 - 24 * 3600_000, 0)
  const today = dayOf(day2, 0)
  const hash = hashId('a1')
  await mkdir(join(dir, 'codearts', yesterday), { recursive: true })
  await reserveRecord(join(dir, 'codearts', yesterday, hash), { id: 'a1', outcome: { kind: 'pending' }, attemptId: 'old', inFlight: true })
  await mkdir(join(dir, 'codearts', today), { recursive: true })
  await reserveRecord(join(dir, 'codearts', today, hash), { id: 'a1', outcome: { kind: 'pending', pendingReason: 'no-response' }, attemptId: 'cur' })

  let verifyOutcome = { kind: 'pending' }
  let claims = 0
  const checkin = createDailyCheckin({
    dir, now: () => day2,
    adapters: new Map([['codearts', {
      resetHour: 0, balanceEvidence: false,
      list: async () => [{ id: 'a1', name: 'A1' }],
      verify: async () => verifyOutcome,
      claim: async () => { claims++; return { kind: 'claimed', credit: 20 } },
    }]]),
  })
  try {
    const kept = await checkin.claim('codearts', 'a1')
    assert.equal(claims, 0)
    assert.equal(kept[0].outcome.pendingReason, 'no-response', '未核实时保留原有 pendingReason')

    verifyOutcome = { kind: 'not-claimed' }
    const retried = await checkin.claim('codearts', 'a1')
    assert.equal(claims, 1)
    assert.equal(retried[0].outcome.kind, 'claimed')
  } finally { checkin.dispose() }
})

test('cot-loop-guard：空 text-delta 不解除监控；无 block-start 的 reasoning-delta 不冲突 index 0', () => {
  const opts = { windowChars: 400, holdRepeatChars: 30, cutRepeatChars: 120, minCycleRepeats: 3, minPoolUnits: 16, maxPoolKinds: 8, poolShare: 0.5 }
  const watch = createReasoningWatch(opts)
  const open = new Map()
  const seed = 'repeat-clause-123;'
  guardChunk(watch, open, { type: 'reasoning-delta', index: 1, text: seed.repeat(2) })
  const emptyText = guardChunk(watch, open, { type: 'text-delta', index: 0, text: '' })
  assert.equal(emptyText.chunks.length, 1)
  const held = guardChunk(watch, open, { type: 'reasoning-delta', index: 1, text: seed })
  assert.equal(held.events[0]?.type, 'hold')
  guardChunk(watch, open, { type: 'block-start', index: 0, blockType: 'text' })
  const answer = guardChunk(watch, open, { type: 'text-delta', index: 0, text: 'ok' })
  assert.equal(answer.chunks[0].type, 'reasoning-delta')
  assert.equal(answer.chunks[0].index, 1, '补发 reasoning 片段应保留原 index 1，不覆写文本块 0')

  // 首个 reasoning-delta 无 block-start 且直接进入 HOLDING 时也不得冲突 index 0。
  const watch2 = createReasoningWatch({ ...opts, minPoolUnits: 2, poolShare: 0.5 })
  const open2 = new Map()
  const firstHold = guardChunk(watch2, open2, { type: 'reasoning-delta', index: 1, text: seed.repeat(3) })
  assert.equal(firstHold.events[0]?.type, 'hold')
  guardChunk(watch2, open2, { type: 'block-start', index: 0, blockType: 'text' })
  const flushed = guardChunk(watch2, open2, { type: 'text-delta', index: 0, text: 'done' })
  assert.equal(flushed.chunks[0].type, 'reasoning-delta')
  assert.equal(flushed.chunks[0].index, 1)
})

test('settings-snapshots：冷启动无关资源失败不污染 flushed()', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ur-snap-flush-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const resources = new Map([
    ['ok/res', { collect: async () => ({ v: 1 }), restore: v => v }],
    ['fail/res', { collect: async () => { throw new Error('boom') }, restore: v => v }],
  ])
  const snapshots = createSettingsSnapshots(join(dir, 'settings.json'), resources, { interval: 60_000 })
  t.after(() => snapshots.dispose())
  await snapshots.refresh(['ok/res'])
  await snapshots.refresh(['fail/res'])
  assert.equal(await snapshots.flushed(), true)
})

test('go-quota：重读期间关闭面板会置 changedWhileHidden，重开不闪现旧快照', async () => {
  let resolveRead
  let loads = 0
  let onReady
  let panel
  const ctx = {
    inject(_d, fn) { fn({ dshGo: { panel(_id, def) { panel = def } }, effect: () => {} }) },
    get: () => undefined,
    on: () => () => {},
  }
  registerGoQuota(ctx, {
    snapshotFile: '/tmp/nonexistent-go-quota.json',
    onPublisherReady: fn => { onReady = fn },
    load: () => ++loads === 1
      ? Promise.resolve({ version: 1, entries: { 'stepfun/apikey.snapshot': { at: 1000, stale: false, value: { quota: { status: 'ready', windows: [{ id: 'monthly-percent', remaining: 80, limit: 100 }] } } } } })
      : new Promise(resolve => { resolveRead = resolve }),
  })
  const firstEvents = []
  const off1 = panel.data({ id: 't1' }, d => firstEvents.push(d))
  await new Promise(setImmediate)
  assert.match(firstEvents.at(-1).summary, /1 个渠道/)
  // 启动挂起的 load #2，在其在途期间触发 onPublisherReady 置 reread=true，然后关闭面板。
  void onReady()
  await new Promise(setImmediate)
  assert.equal(loads, 2)
  void onReady()
  off1()
  resolveRead({ version: 1, entries: { 'stepfun/apikey.snapshot': { at: 1000, stale: false, value: { quota: { status: 'ready', windows: [{ id: 'monthly-percent', remaining: 80, limit: 100 }] } } } } })
  await new Promise(setImmediate)
  const reopenEvents = []
  const off2 = panel.data({ id: 't1' }, d => reopenEvents.push(d))
  assert.equal(reopenEvents[0].summary, '—', '重开首帧不得闪现过期缓存')
  off2()
})

test('media-tools：video_generate 自动选号跳过无白名单渠道；list 模式补齐 mediaUrl；statusBudgetMs 生效', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ur-media-audit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const noHost = fixtureProvider({ id: 'no-host' })
  noHost.video.download.allowedHosts = []
  const withHost = fixtureProvider({ id: 'with-host' })
  registerMediaProvider(noHost)
  registerMediaProvider(withHost)
  const tools = mockTools()
  const fetchImpl = mockFetch([
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'r1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/r1/, respond: () => jsonResponse({ status: 'succeeded', url: 'https://cdn.fixture.example/out.mp4' }) },
    { match: /cdn\.fixture\.example/, respond: () => new Response(mp4Bytes(), { status: 200 }) },
  ])
  const dispose = registerMediaTools({
    tools, defineTool: defineToolStub, attachments: mockAttachments(), fetchImpl,
    intentStore: createMediaIntentStore({ dir }), taskStore: createMediaTaskStore({ dir }), bindings: createMediaBindings({ dir }),
    lookupEntry: async id => listMediaProviders().find(e => e.id === id), env: {}, statusBudgetMs: 240_000,
  })
  t.after(() => { dispose(); __resetMediaProviders() })
  const statusDef = tools.registered.get(VIDEO_TASK_STATUS_TOOL)
  assert.equal(statusDef.timeoutMs, 240_000)
  const created = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '海浪' }, mockExec())
  assert.equal(created.provider, 'with-host')
  const listVal = await statusDef.execute({}, mockExec())
  const meta = statusDef.output.presentationMeta({}, listVal)
  assert.match(meta.tasks[0].mediaUrl, /^\/api\/unified-router\/media\/file\?sessionId=session-1&mediaId=/)
})

test('extensions-host：空搜索词与空网址返回可见校验错误', async () => {
  const host = createExtensionsHost({
    ctx: { inject(_d, fn) { fn({ web: { registerSearchProvider: () => () => {}, registerFetchProvider: () => () => {} } }) } },
    host: { get: () => undefined },
    workbuddy: { hasReadyWebAccount: () => false, searchWeb: async () => ({ sources: [] }) },
    automationSettings: {
      isWebSearchEnabled: () => true, isWebFetchEnabled: () => true,
      isDecisionEnabled: () => false, decisionModelFor: () => '',
    },
    readCredential: async () => '',
    publicResult: (_m, v) => v,
  })
  const searchErr = await host.handleRpc('extensions.test', { provider: 'workbuddy', capability: 'search', query: '   ' })
  assert.equal(searchErr.ok, false)
  assert.equal(searchErr.message, '搜索词不能为空。')
})

test('console-proxy-login：向浏览器转发 Max-Age=0 的清除 Cookie', async t => {
  const fetchImpl = async () => new Response('ok', {
    headers: { 'content-type': 'text/plain', 'set-cookie': 'session=; Path=/; Max-Age=0; Secure' },
  })
  const proxy = await startConsoleProxyLogin({ url: 'https://portal.example.test/auth', matchCookies: async () => null, fetchImpl, timeoutMs: 2000 })
  t.after(() => proxy.dispose())
  const res = await new Promise((resolve, reject) => {
    httpRequest({ host: '127.0.0.1', port: proxy.port, path: '/auth' }, r => { r.resume(); r.on('end', () => resolve(r)) }).on('error', reject).end()
  })
  assert.ok(res.headers['set-cookie']?.some(c => /^session=;\s*Path=\/;\s*Max-Age=0/.test(c)))
})

test('quwork-login：浏览器会话关闭时立即退出，不挂死 10 分钟', async () => {
  quworkRelayTesting.setBrowserFinder(() => '/usr/bin/chromium')
  quworkRelayTesting.setRelayFactory(async () => ({ url: 'http://127.0.0.1:1234', session: { closed: true } }))
  try {
    await assert.rejects(() => loginQuWorkWithRelay({}), /登录窗口已关闭/)
  } finally {
    quworkRelayTesting.setBrowserFinder(null)
    quworkRelayTesting.setRelayFactory(null)
  }
})

test('客户端 UX：提示互斥、错误语义、键盘可达、多行凭据、WorkBuddy 查询状态与媒体/图片视图回归', async () => {
  const { module, react, slots, ctx, NoticeBar, ConsoleCookieForm, CredentialImportForm, providerById } = loadClient()

  // 1. store.message() 清除残留 globalSettingsNotice
  const store = module.createRouterStore(async (method) => method === 'automation.setConfig' ? { ok: true, value: { config: {} } } : { ok: true, value: {} })
  await store.setAutomationConfig({ webFetch: true }, { globalNotice: true })
  assert.equal(store.getSnapshot().globalSettingsNotice, '全局设置已保存。')
  store.message('操作失败，请重试。')
  assert.equal(store.getSnapshot().globalSettingsNotice, '')
  store.dispose()

  // 2. NoticeBar 错误文案使用 alert + error tone
  const errNotice = NoticeBar({ text: '操作失败，请重试。', onDismiss: () => {} })
  assert.equal(errNotice.props.role, 'alert')
  assert.equal(errNotice.props['data-tone'], 'error')
  const okNotice = NoticeBar({ text: '已保存。', onDismiss: () => {} })
  assert.equal(okNotice.props.role, 'status')
  assert.equal(okNotice.props['data-tone'], undefined)

  // 3. ConsoleCookieForm & CredentialImportForm 使用 textarea 并保留换行
  for (const Form of [ConsoleCookieForm, CredentialImportForm]) {
    react.begin()
    const tree = Form({ disabled: false, onSave: async () => false })
    react.flush()
    const nodes = treeNodes(tree)
    const ta = nodes.find(n => n.type === 'textarea')
    assert.ok(ta, `${Form.name} 应渲染 textarea`)
    assert.match(ta.props.className, /eac-secret-textarea/)
    assert.ok(nodes.some(n => n.type === 'button' && (n.children || []).includes('显示内容')))
  }

  // 4. WorkBuddy pending 签到包含行内「查询状态」
  const wb = providerById('workbuddy')
  const wbToday = dayOf(Date.now(), 0)
  const wbAccounts = wb.accounts({
    workbuddy: { accounts: [{ id: 'wb1', name: '甲', enabled: true, signedIn: true, windows: [] }], ready: true },
    checkin: { providers: { workbuddy: { date: wbToday, resetHour: 0, accounts: [{ accountId: 'wb1', kind: 'pending', retryable: false }] } } },
  })
  assert.ok(wbAccounts.rows[0].quick.some(a => a?.label === '查询状态'))

  // 5. Settings 非当前分组首卡 tabIndex === 0（独立 reactHarness 避免与表单 hook 槽串位）
  const settingsClient = loadClient()
  const Settings = settingsClient.slots.get('settings.section:unified-router').component
  settingsClient.react.begin()
  const settingsTree = Settings({ ctx: settingsClient.ctx })
  settingsClient.react.flush()
  const apiTabs = treeNodes(settingsTree).filter(n => n.type === 'div' && n.props.id === 'eac-provider-group-api-list')
    .flatMap(list => treeNodes(list).filter(n => n.props.role === 'tab'))
  assert.ok(apiTabs.length > 0)
  assert.equal(apiTabs[0].props.tabIndex, 0, '非当前分组首卡必须可被 Tab 聚焦')
  settingsClient.react.dispose()

  // 6. MediaToolView：音频运行中不提示视频异步；空任务列表有文案；播放器带 onError 与隐藏兜底；多图动作进 figcaption
  const audioEntry = slots.get('tool.call.toolview:audio_generate')
  const audioProps = audioEntry.spec.inject()
  const audioPending = audioEntry.component({ ...audioProps, phase: 'start', toolName: 'audio_generate', block: { args: { text: '你好' } } })
  assert.equal(treeNodes(audioPending).some(n => (n.children || []).some(c => typeof c === 'string' && c.includes('视频为异步任务'))), false)
  const statusEntry = slots.get('tool.call.toolview:video_task_status')
  const emptyList = statusEntry.component({ ...statusEntry.spec.inject(), phase: 'result', toolName: 'video_task_status', sessionId: 's1', block: { kind: 'tool-result', meta: { tasks: [] } } })
  assert.ok(treeNodes(emptyList).some(n => (n.children || []).includes('当前会话没有视频任务。')))
  const doneAudio = audioEntry.component({
    ...audioProps, phase: 'result', toolName: 'audio_generate', sessionId: 's1',
    block: { kind: 'tool-result', meta: { state: 'done', mediaId: 'm1', mediaType: 'audio/mpeg', mediaUrl: '/api/unified-router/media/file?sessionId=s1&mediaId=m1&token=t1', attachment: { attachmentId: 'a1', bytes: 100 } } },
  })
  const audioEl = treeNodes(doneAudio).find(n => n.type === 'audio')
  assert.equal(typeof audioEl.props.onError, 'function')
  assert.ok(treeNodes(doneAudio).some(n => n.props['data-media-fallback'] === 'true' && n.props.hidden === true))

  const imgEntry = slots.get('tool.call.toolview:image_generate')
  const multiImg = imgEntry.component({
    ...imgEntry.spec.inject(), phase: 'result', toolName: 'image_generate', sessionId: 's1',
    block: { kind: 'tool-result', content: [
      { type: 'image', attachment: { attachmentId: 'i1', bytes: 100, width: 64, height: 64, mediaType: 'image/png' } },
      { type: 'image', attachment: { attachmentId: 'i2', bytes: 100, width: 64, height: 64, mediaType: 'image/png' } },
    ] },
  })
  assert.equal(treeNodes(multiImg).filter(n => n.type?.name === 'ImageToolPreview').filter(n => n.props.caption?.type === 'figcaption').length, 2)

  // 7. styles.js 令牌与作用域回归
  assert.match(stylesSource, /--eac-accent-text:#1d4ed8/)
  assert.match(stylesSource, /--eac-accent-text:#60a5fa/)
  assert.match(stylesSource, /\.eac-params \.eac-group-title\{/)
  assert.match(stylesSource, /inset-inline-end:0/)
  assert.match(stylesSource, /\.eac-context-pill \.eac-action-note\{display:none\}/)
  react.dispose()
})
