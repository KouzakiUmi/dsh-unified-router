// WorkBuddy 账号绑定媒体（P2-0 离线骨架）的回归：vendor 禁重放、管理器窄接口、媒体目录分流、
// 图像 execute 钩子与视频 entry。全部离线：网络用假 fetch 按 URL 应答，凭据用 Map 假实现；
// 断言从不包含凭据原文或上游错误正文，不发起任何付费调用。
//
// 能力位保持关闭：生产装配里 isEnabled 恒为 false（见 lib/web-host.js），这里的用例只在
// 显式注入「闸门打开」的测试回调时才走通媒体链路，用来钉住打开之后必须成立的纪律。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { apply } from '../lib/web-host.js'
import { channelSpec } from '../lib/channel-specs.js'
import {
  createWorkBuddyManager, WORKBUDDY_ACCOUNTS_REF, WORKBUDDY_ACCOUNT_REF_PREFIX, WORKBUDDY_MEDIA_CATALOG_TTL_MS,
} from '../lib/workbuddy.js'
import { WorkBuddyAuthPlugin } from '../vendor/workbuddy/index.mjs'
import { registerImageProvider, listImageProviders, listUsableImageProviders, __resetImageProviders } from '../lib/image-registry.js'
import { registerUnifiedImageTool } from '../lib/image-tools.js'
import { registerMediaProvider, listMediaProviders, listUsableMediaProviders, __resetMediaProviders } from '../lib/media-registry.js'
import { registerMediaTools, VIDEO_GENERATE_TOOL, VIDEO_TASK_STATUS_TOOL } from '../lib/media-tools.js'
import { createMediaIntentStore } from '../lib/media-intent-store.js'
import { createMediaTaskStore } from '../lib/media-task-store.js'
import { createMediaBindings } from '../lib/media-bindings.js'
import * as protocol from '../lib/media-providers/workbuddy.js'
import { mockAttachments, mockTools, defineToolStub, mockExec, mp4Bytes } from './media-fixtures.mjs'

/* ------------------------------- 离线桩（与 workbuddy.test.mjs 同一套） ------------------------------- */

function context(credentials, extras = {}) {
  const ctx = { credentials, logger: { warn() {}, error() {}, info() {} }, emit() {}, ...extras }
  ctx.get = name => ctx[name]
  return ctx
}

function credentialsFixture() {
  const values = new Map(), operations = []
  return {
    values, operations,
    async resolve(key) { operations.push(['resolve', key]); return values.has(key) ? { value: values.get(key) } : undefined },
    async set(key, value) { operations.push(['set', key]); values.set(key, value) },
    async unset(key) { operations.push(['unset', key]); values.delete(key) },
  }
}

const env = data => JSON.stringify({ code: 0, data })
const headerOf = (headers, name) => {
  if (!headers) return ''
  if (typeof headers.get === 'function') return String(headers.get(name) ?? '')
  return String(headers[name] ?? headers[name.toLowerCase()] ?? '')
}

// calls 记录 { method, path, uid, authorization, refresh, headers, credentials }；path 含查询串。
function fetchFixture(resolve, calls = []) {
  return async (input, init = {}) => {
    const { pathname, search } = new URL(String(input))
    const headers = init.headers ?? {}
    const call = {
      method: init.method ?? 'GET', path: pathname + search,
      uid: headerOf(headers, 'X-User-Id'), authorization: headerOf(headers, 'Authorization'), refresh: headerOf(headers, 'X-Refresh-Token'),
      headers, credentials: init.credentials, init,
    }
    calls.push(call)
    const out = await resolve(call, init)
    if (out === undefined) return new Response(JSON.stringify({ code: 99999, msg: 'unstubbed' }), { status: 404 })
    if (out instanceof Response) return out
    return new Response(typeof out === 'string' ? out : JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } })
  }
}

async function withFetch(resolve, fn) {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = fetchFixture(resolve, calls)
  try { return await fn(calls) } finally { globalThis.fetch = originalFetch }
}

const authJson = (access, refresh, overrides = {}) => JSON.stringify({
  type: 'oauth', access, refresh, expires: Date.now() + 3600_000, uid: 'u-1', accountId: '测试用户', domain: 'copilot.tencent.com', ...overrides,
})

const SEED = {
  a: { id: 'workbuddy-aaaaaaaa', credentialRef: `${WORKBUDDY_ACCOUNT_REF_PREFIX}AAAAAA`, name: '账号甲', uid: 'u-1', createdAt: 1 },
  b: { id: 'workbuddy-bbbbbbbb', credentialRef: `${WORKBUDDY_ACCOUNT_REF_PREFIX}BBBBBB`, name: '账号乙', uid: 'u-2', createdAt: 2 },
}
const target = { provider: 'workbuddy', accountId: SEED.a.id }
const invoke = (manager, method, extra = {}) => manager.call('workbuddy.' + method, { ...target, ...extra })

function seed(creds, rows) {
  creds.values.set(WORKBUDDY_ACCOUNTS_REF, JSON.stringify(rows.map(({ entry }) => entry)))
  for (const { entry, auth } of rows) creds.values.set(entry.credentialRef, typeof auth === 'string' ? auth : JSON.stringify(auth))
}

/* ------------------------------- 上游应答 ------------------------------- */

const IMAGE_HOST = 'ai-corpus-backup-1258344699.cos.ap-beijing.myqcloud.com'
const COS_URL = `https://${IMAGE_HOST}/aigc-processed/20261216/x.png?q-sign-algorithm=sha1&q-ak=AKIDexample&q-sign-time=1%3B2&q-key-time=1%3B2&q-header-list=&q-url-param-list=&q-signature=abc`
// 视频产物主机没有实测记录：测试里的可信 host 只经环境变量显式追加，不进规格白名单。
const VIDEO_HOST = 'cdn.workbuddy.example'
const VIDEO_URL = `https://${VIDEO_HOST}/v/abc.mp4?q-signature=abc`
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from([0, 0, 0, 13]), Buffer.from('IHDR'), Buffer.alloc(13, 7), Buffer.alloc(64, 1)])
const PNG_B64 = PNG.toString('base64')

// /v3/config：聊天模型只有 cli 名单里的 hy4flash；媒体行带标签，kling 另带 videoGeneration，minimax 没有（部分账号如此）。
function configEnv(uid = 'u-1') {
  return JSON.stringify({ code: 0, data: {
    models: [
      { id: 'hy4flash', name: 'Hy4 flash', maxInputTokens: 960000, maxOutputTokens: 64000, credits: 'x0.03' },
      { id: 'hunyuan-image-alpha', name: 'Hunyuan Image Alpha', tags: ['text-to-image'] },
      { id: 'hunyuan-image-alpha-edit', name: 'Hunyuan Image Alpha Edit', tags: ['image-to-image'] },
      { id: 'kling-video-v3', name: 'Kling Video V3', tags: ['text-to-video', 'image-to-video'],
        videoGeneration: { resolutions: ['720P', '1080P'], defaultResolution: '720P', defaultSeconds: 5, minSeconds: 4, maxSeconds: 15 } },
      { id: 'minimax-video-h3', name: 'MiniMax Video H3', tags: ['text-to-video', 'image-to-video'] },
      { id: 'some-embedding-model', name: 'Embedding', tags: ['embedding'] },
    ],
    agents: [{ name: 'cli', models: ['hy4flash'] }],
  } })
}

const imageEnvUrl = credit => JSON.stringify({ code: 0, msg: 'ok', requestId: 'req-1', data: { created: 1, data: [{ url: COS_URL }], usage: { credit } } })
const imageEnvB64 = () => JSON.stringify({ code: 0, data: { created: 1, data: [{ b64_json: PNG_B64 }], usage: { credit: 2.16 } } })
const completed = (withUsage = true) => JSON.stringify({
  code: 0,
  data: { status: 'completed', ...(withUsage ? { credit: 71.43 } : {}), videos: [{ url: VIDEO_URL }] },
})

// 一份可按需覆盖的上游：默认走通「提交 → 完成 → 下载」。
function upstream(overrides = {}) {
  const state = { configGets: 0, imagePosts: 0, editPosts: 0, videoPosts: 0, polls: 0, videoDownloads: 0 }
  const resolve = async (call, init) => {
    if (call.path === '/v3/config') { state.configGets++; return configEnv(call.uid) }
    if (call.path === '/v2/chat/busy') return env([])
    if (call.refresh) return env({ accessToken: 'fixture-rotated', refreshToken: 'fixture-next', expiresIn: 3600 })
    if (call.path === '/v2/images/generations') { state.imagePosts++; return overrides.image?.(call, init) ?? imageEnvUrl(5.71) }
    if (call.path === '/v2/images/edits') { state.editPosts++; return overrides.edit?.(call, init) ?? imageEnvUrl(6.11) }
    if (call.path === '/v2/videos/generations') { state.videoPosts++; return overrides.submit?.(call, init) ?? env({ id: 'task-abc123' }) }
    if (call.path === '/v2/videos/tasks') { state.polls++; return overrides.poll?.(call, init, state.polls) ?? completed(state.polls === 1) }
    if (call.path.startsWith('/aigc-processed/')) return overrides.download?.(call, init) ?? new Response(PNG)
    if (call.path.startsWith('/v/')) { state.videoDownloads++; return overrides.videoDownload?.(call, init, state.videoDownloads) ?? new Response(mp4Bytes()) }
    return undefined
  }
  return { resolve, state }
}

/* ------------------------------- 装配辅助 ------------------------------- */

async function tempDir(t, prefix = 'wb-media-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

// 带媒体回调的管理器：闸门由测试显式打开 / 关闭，登记进真实注册表（用例结束即清空）。
async function mediaManager(t, { enabled = () => true, accounts = [{ entry: SEED.a, auth: authJson('fixture-a', 'fixture-a-refresh') }], config = {} } = {}) {
  const dir = await tempDir(t)
  const creds = credentialsFixture()
  seed(creds, accounts)
  const changed = []
  const manager = createWorkBuddyManager(context(creds, { llm: { registerAdapter() { return () => {} } } }), {
    stateFile: join(dir, 'state.json'), modelSettingsFile: join(dir, 'models.json'), catalogFile: join(dir, 'catalog.json'),
    mediaPollIntervalMs: 5, ...config,
  }, {
    registerMediaProvider: entry => registerMediaProvider(entry),
    registerImageProvider: entry => registerImageProvider(entry),
    isMediaEnabled: enabled,
    onMediaChanged: () => { changed.push(Date.now()) },
  })
  t.after(() => { manager.dispose(); __resetMediaProviders(); __resetImageProviders() })
  await manager.mediaReady()
  return { manager, creds, changed, dir }
}

const mediaEntry = () => listMediaProviders().find(entry => entry.id === 'workbuddy')
const imageEntry = () => listImageProviders().find(entry => entry.id === 'workbuddy')
const posts = (calls, path) => calls.filter(call => call.method === 'POST' && call.path === path)

// 视频工具执行器（共享层）：目录各用例独立，环境里的可信 host 由用例显式给出。
async function videoHarness(t, dir) {
  const tools = mockTools()
  const attachments = mockAttachments()
  const intentStore = createMediaIntentStore({ dir })
  const taskStore = createMediaTaskStore({ dir })
  const bindings = createMediaBindings({ dir })
  // 产物下载经执行器的 fetchImpl（无凭据），这里同样落到打桩的 globalThis.fetch。
  const dispose = registerMediaTools({ tools, defineTool: defineToolStub, attachments, fetchImpl: (...args) => globalThis.fetch(...args),
    intentStore, taskStore, bindings, lookupEntry: async id => listMediaProviders().find(entry => entry.id === id) ?? null,
    logger: { warn() {} }, env: { UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS: VIDEO_HOST } })
  t.after(dispose)
  return { tools, attachments, intentStore, taskStore, bindings }
}

/* =============================== vendor loader =============================== */

const LOADER_AUTH = JSON.parse(authJson('fixture-a', 'fixture-a-refresh'))
const VIDEO_SUBMIT_URL = 'https://copilot.tencent.com/v2/videos/generations'
const VIDEO_SUBMIT_INIT = { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ prompt: '一只猫', model: 'kling-video-v3', seconds: 5, watermark: true }) }

test('vendor loader：缺省行为不变 —— 聊天 401 后续期并重发一次', async () => {
  const plugin = await WorkBuddyAuthPlugin({ client: {} })
  const { fetch } = await plugin.auth.loader(async () => LOADER_AUTH)
  await withFetch(call => {
    if (call.refresh) return env({ accessToken: 'fixture-rotated', refreshToken: 'fixture-next', expiresIn: 3600 })
    if (call.path === '/v2/chat/completions') return call.authorization === 'Bearer fixture-rotated' ? env({}) : new Response(null, { status: 401 })
  }, async calls => {
    const response = await fetch('https://copilot.tencent.com/v2/chat/completions', {
      method: 'POST', body: JSON.stringify({ model: 'hy4flash', messages: [{ role: 'user', content: '离线测试' }], reasoning_effort: 'high' }) })
    assert.equal(response.status, 200)
    assert.equal(calls.filter(call => call.path === '/v2/chat/completions').length, 2, '401 后重发一次')
    assert.equal(calls.filter(call => call.refresh).length, 1)
  })
})

test('vendor loader：replayOn401:false —— 401 按上游答复返回，不续期、不重发', async () => {
  const plugin = await WorkBuddyAuthPlugin({ client: {} })
  const { fetch } = await plugin.auth.loader(async () => LOADER_AUTH, { replayOn401: false })
  await withFetch(call => {
    if (call.path === '/v2/videos/generations') return new Response(JSON.stringify({ code: 40100, msg: 'unauthorized' }), { status: 401 })
  }, async calls => {
    const response = await fetch(VIDEO_SUBMIT_URL, VIDEO_SUBMIT_INIT)
    assert.equal(response.status, 401)
    assert.equal(posts(calls, '/v2/videos/generations').length, 1, '创建请求只出站一次')
    assert.equal(calls.filter(call => call.refresh).length, 0, '出站后不再续期')
    assert.equal(calls.length, 1, '除此之外没有任何出站')
  })
})

test('vendor loader：replayOn401:false —— 创建请求出站后的任何首答都不重发', async () => {
  const plugin = await WorkBuddyAuthPlugin({ client: {} })
  const answers = [
    ['401', () => new Response(null, { status: 401 })],
    ['400 含 unapproved channel', () => new Response('Illegal API invocation from an unapproved channel', { status: 400 })],
    ['400 含工具结果收尾拒绝', () => new Response('{"code":11153,"msg":"the conversation must end with a user message"}', { status: 400 })],
    ['429', () => new Response(null, { status: 429 })],
    ['500', () => new Response(null, { status: 500 })],
    ['网络错误', () => { throw new TypeError('fetch failed') }],
  ]
  for (const [label, answer] of answers) {
    const { fetch } = await plugin.auth.loader(async () => LOADER_AUTH, { replayOn401: false })
    await withFetch(call => { if (call.path === '/v2/videos/generations') return answer() }, async calls => {
      await fetch(VIDEO_SUBMIT_URL, VIDEO_SUBMIT_INIT).catch(error => error)
      assert.equal(posts(calls, '/v2/videos/generations').length, 1, `${label}：创建请求只出站一次`)
      assert.equal(calls.length, 1, `${label}：没有其它出站`)
    })
  }
})

test('vendor loader：replayOn401:false 同时跳过聊天拒绝后的改写重发，缺省仍会改写重发', async () => {
  const plugin = await WorkBuddyAuthPlugin({ client: {} })
  const refused = () => new Response('Illegal API invocation from an unapproved channel', { status: 400 })
  const init = { method: 'POST', body: JSON.stringify({ model: 'hy4flash', messages: [
    { role: 'system', content: 'You are an agent built on Acme Harness.' }, { role: 'user', content: '离线测试' }] }) }
  const url = 'https://copilot.tencent.com/v2/chat/completions'
  for (const [label, options, expected] of [['缺省', {}, 3], ['禁重放', { replayOn401: false }, 1]]) {
    const { fetch } = await plugin.auth.loader(async () => LOADER_AUTH, options)
    await withFetch(call => { if (call.path === '/v2/chat/completions') return refused() }, async calls => {
      const response = await fetch(url, init)
      assert.equal(response.status, 400)
      // 缺省：加逗号重发、系统提示词下移重发各一次；禁重放：首次答复原样返回。
      assert.equal(posts(calls, '/v2/chat/completions').length, expected, label)
    })
  }
  // Messages 路由上的签名块丢弃重发同理。
  const messages = { method: 'POST', body: JSON.stringify({ model: 'claude-test', max_tokens: 64, messages: [
    { role: 'assistant', content: [{ type: 'thinking', thinking: '…', signature: 'other-vendor' }, { type: 'text', text: '' }] },
    { role: 'user', content: [{ type: 'text', text: '离线测试' }] }] }) }
  const messagesUrl = 'https://copilot.tencent.com/v1/messages'
  for (const [label, options, expected] of [['缺省', {}, 2], ['禁重放', { replayOn401: false }, 1]]) {
    const { fetch } = await plugin.auth.loader(async () => LOADER_AUTH, options)
    await withFetch(call => { if (call.path === '/v1/messages') return new Response('{"error":{"internal_code":"11159","message":"Invalid `signature` in `thinking` block"}}', { status: 400 }) },
      async calls => {
        const response = await fetch(messagesUrl, messages)
        assert.equal(response.status, 400)
        assert.equal(posts(calls, '/v1/messages').length, expected, label)
      })
  }
})

test('vendor loader：开启「仅免费模型」时媒体模型在本地被拒且零出站，文案说明如何处理', async () => {
  // 本插件的装配不传 magpie，这个开关在 UR 里不可能打开；用例钉住的是 vendor 层的语义：
  // 一旦打开，付费的媒体请求不会发出去，也不会被静默吞掉。
  const plugin = await WorkBuddyAuthPlugin({ client: {}, magpie: { option: () => true } })
  const { fetch } = await plugin.auth.loader(async () => LOADER_AUTH, { replayOn401: false })
  await withFetch(call => { if (call.path === '/v3/config') return configEnv(call.uid) }, async calls => {
    const response = await fetch('https://copilot.tencent.com/v2/images/generations', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'hunyuan-image-alpha', prompt: '一只猫', size: '1024x1024', n: 1 }) })
    assert.equal(response.status, 404)
    const body = await response.json()
    assert.match(body.error.message, /"Free models only" is on/)
    assert.match(body.error.message, /Turn the switch off/)
    assert.equal(calls.filter(call => call.path.startsWith('/v2/images/')).length, 0, '媒体创建请求没有出站')
  })
})

const BILLING_401 = call => (call.path.startsWith('/billing/') ? new Response(null, { status: 401 }) : undefined)
const OVER_EDGE = 'x'.repeat(3 * 1024 * 1024) // 超过 vendor 前端门限（EDGE_READS = 2 MiB）

test('vendor loader：大正文失联 —— 禁重放不探账单、不把账单的 401 当成这次请求的 401；缺省（聊天）仍会探账单', async () => {
  const plugin = await WorkBuddyAuthPlugin({ client: {} })
  const answers = call => {
    if (call.path === '/v2/videos/generations' || call.path === '/v2/chat/busy') throw new TypeError('fetch failed')
    return BILLING_401(call)
  }
  const { fetch } = await plugin.auth.loader(async () => LOADER_AUTH, { replayOn401: false })
  await withFetch(answers, async calls => {
    await assert.rejects(fetch(VIDEO_SUBMIT_URL, { ...VIDEO_SUBMIT_INIT,
      body: JSON.stringify({ prompt: OVER_EDGE, model: 'kling-video-v3', seconds: 5, watermark: true }) }), error => error instanceof TypeError && error.status === undefined)
    assert.equal(posts(calls, '/v2/videos/generations').length, 1, '不重发')
    assert.equal(calls.filter(call => call.path.startsWith('/billing/')).length, 0, '不去账单接口探问')
    assert.equal(calls.length, 1)
  })
  // 缺省行为的既有语义不变：聊天的大正文失联后会问一次账单，并以账单的 401 作答。
  const { fetch: chat } = await plugin.auth.loader(async () => LOADER_AUTH)
  await withFetch(answers, async calls => {
    const response = await chat('https://copilot.tencent.com/v2/chat/busy', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ models: [OVER_EDGE] }) })
    assert.equal(response.status, 401)
    assert.equal(calls.filter(call => call.path.startsWith('/billing/')).length, 1)
    assert.equal(posts(calls, '/v2/chat/busy').length, 1)
  })
})

test('vendor loader：replayOn401:false 原样返回上游答复 —— 不读错误正文、不做聊天答复的后处理', async () => {
  const plugin = await WorkBuddyAuthPlugin({ client: {} })
  const { fetch } = await plugin.auth.loader(async () => LOADER_AUTH, { replayOn401: false })
  // 一旦有人去读这份错误正文，读取就会失败：fetch 仍能带着 400 返回，说明正文没有被读。
  const unread = () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('the body must not be read')) } }),
    { status: 400, headers: { 'content-type': 'application/json' } })
  await withFetch(call => (call.path === '/v2/videos/generations' ? unread() : undefined), async calls => {
    const response = await fetch(VIDEO_SUBMIT_URL, VIDEO_SUBMIT_INIT)
    assert.equal(response.status, 400)
    assert.equal(response.headers.get('X-Magpie-Sign-In'), null, '不做聊天答复的包装')
    await response.body.cancel().catch(() => {})
    assert.equal(calls.length, 1)
  })
})

/* =============================== 管理器窄接口 =============================== */

test('listMediaAccounts：已启用且凭据可解析的账号按索引顺序，不读损坏凭据之外的内容、不发请求', async t => {
  const { manager, creds } = await mediaManager(t, { accounts: [
    { entry: SEED.a, auth: authJson('fixture-a', 'fixture-a-refresh') },
    { entry: { ...SEED.b, enabled: false }, auth: authJson('fixture-b', 'fixture-b-refresh', { uid: 'u-2' }) },
  ] })
  // 第三个账号：凭据损坏。
  const broken = { id: 'workbuddy-cccccccc', credentialRef: `${WORKBUDDY_ACCOUNT_REF_PREFIX}CCCCCC`, name: '账号丙', uid: 'u-3', createdAt: 3 }
  const rows = JSON.parse(creds.values.get(WORKBUDDY_ACCOUNTS_REF))
  creds.values.set(WORKBUDDY_ACCOUNTS_REF, JSON.stringify([...rows, broken]))
  creds.values.set(broken.credentialRef, '{not json')
  await withFetch(() => undefined, async calls => {
    assert.deepEqual(await manager.listMediaAccounts(), [{ id: SEED.a.id, name: '账号甲' }])
    assert.equal(calls.length, 0, '列出媒体账号不发任何请求')
  })
  // 账号索引不可读时如实报错，不假装没有账号。
  creds.resolve = async () => { throw new Error('credential store down') }
  await assert.rejects(manager.listMediaAccounts(), /账号索引暂不可读/)
})

test('fetchForMediaAccount：401 不重发、不续期；429 原样返回且不换号', async t => {
  const { manager } = await mediaManager(t, { accounts: [
    { entry: SEED.a, auth: authJson('fixture-a', 'fixture-a-refresh') },
    { entry: SEED.b, auth: authJson('fixture-b', 'fixture-b-refresh', { uid: 'u-2' }) },
  ] })
  const send = await manager.fetchForMediaAccount(SEED.a.id)
  await withFetch(call => {
    if (call.refresh) return env({ accessToken: 'fixture-rotated', refreshToken: 'fixture-next', expiresIn: 3600 })
    if (call.path === '/v2/videos/generations') return new Response(null, { status: call.uid === 'u-1' ? 429 : 200 })
  }, async calls => {
    const response = await send(VIDEO_SUBMIT_URL, VIDEO_SUBMIT_INIT)
    assert.equal(response.status, 429, '限流答复原样返回')
    assert.equal(posts(calls, '/v2/videos/generations').length, 1, '不重发')
    assert.equal(posts(calls, '/v2/videos/generations')[0].uid, 'u-1', '仍由原账号发出')
    assert.equal(calls.filter(call => call.uid === 'u-2').length, 0, '没有换到第二个账号')
    assert.equal(calls.filter(call => call.refresh).length, 0)
    assert.equal(calls.length, 1)
  })
  await withFetch(call => {
    if (call.path === '/v2/videos/generations') return new Response(null, { status: 401 })
  }, async calls => {
    const response = await send(VIDEO_SUBMIT_URL, VIDEO_SUBMIT_INIT)
    assert.equal(response.status, 401)
    assert.equal(posts(calls, '/v2/videos/generations').length, 1, '401 不重发')
    assert.equal(calls.filter(call => call.refresh).length, 0, '401 不触发续期')
  })
})

test('fetchForMediaAccount：账号停用 / 删除 / 代次变化后在出站前拒绝；未出站的拒绝带 notSent', async t => {
  const { manager } = await mediaManager(t)
  await withFetch(upstream().resolve, async calls => {
    const send = await manager.fetchForMediaAccount(SEED.a.id)
    await assert.rejects(manager.fetchForMediaAccount('workbuddy-00000000'), error => error.notSent === true && error.code === 'auth-changed')
    await invoke(manager, 'setAccountEnabled', { enabled: false })
    await assert.rejects(send(VIDEO_SUBMIT_URL, VIDEO_SUBMIT_INIT), error => error.notSent === true && error.code === 'auth-changed' && !/fixture-a/.test(error.message))
    await assert.rejects(manager.fetchForMediaAccount(SEED.a.id), /账号已停用/)
    assert.equal(calls.length, 0, '停用后没有任何出站')
    // 先停再开不能放行停用之前创建的发送器（代次已变）；重新解析的发送器可用。
    await invoke(manager, 'setAccountEnabled', { enabled: true })
    await assert.rejects(send(VIDEO_SUBMIT_URL, VIDEO_SUBMIT_INIT), error => error.notSent === true)
    const fresh = await manager.fetchForMediaAccount(SEED.a.id)
    assert.equal((await fresh(VIDEO_SUBMIT_URL, VIDEO_SUBMIT_INIT)).status, 200)
    // 删除（退出登录）后同样拒绝。
    await invoke(manager, 'logout')
    await assert.rejects(fresh(VIDEO_SUBMIT_URL, VIDEO_SUBMIT_INIT), error => error.notSent === true && error.code === 'auth-changed')
    await assert.rejects(manager.fetchForMediaAccount(SEED.a.id), error => error.notSent === true)
    assert.equal(posts(calls, '/v2/videos/generations').length, 1, '全程只有停用前那一次出站')
  })
})

test('fetchForMediaAccount：到期续期只发生在出站之前，回写只落到本账号', async t => {
  const { manager, creds } = await mediaManager(t, { accounts: [
    { entry: SEED.a, auth: JSON.parse(authJson('fixture-old', 'fixture-a-refresh', { expires: Date.now() + 1000 })) },
    { entry: SEED.b, auth: authJson('fixture-b', 'fixture-b-refresh', { uid: 'u-2' }) },
  ] })
  await withFetch(upstream().resolve, async calls => {
    const send = await manager.fetchForMediaAccount(SEED.a.id)
    assert.equal((await send(VIDEO_SUBMIT_URL, VIDEO_SUBMIT_INIT)).status, 200)
    assert.equal(posts(calls, '/v2/videos/generations').length, 1)
    assert.equal(calls.indexOf(calls.find(call => call.refresh)) < calls.indexOf(calls.find(call => call.path === '/v2/videos/generations')), true, '续期在创建请求出站之前')
    assert.equal(JSON.parse(creds.values.get(SEED.a.credentialRef)).access, 'fixture-rotated', '续期结果回写本账号')
    assert.equal(JSON.parse(creds.values.get(SEED.b.credentialRef)).access, 'fixture-b', '不写到别的账号')
  })
})

test('fetchForMediaAccount：大正文失联时网络错误原样交出 —— 不探账单、不换号、不重发', async t => {
  const { manager } = await mediaManager(t, { accounts: [
    { entry: SEED.a, auth: authJson('fixture-a', 'fixture-a-refresh') },
    { entry: SEED.b, auth: authJson('fixture-b', 'fixture-b-refresh', { uid: 'u-2' }) },
  ] })
  await withFetch(call => {
    if (call.path === '/v2/videos/generations') throw new TypeError('fetch failed')
    return BILLING_401(call)
  }, async calls => {
    const send = await manager.fetchForMediaAccount(SEED.a.id)
    await assert.rejects(send(VIDEO_SUBMIT_URL, { ...VIDEO_SUBMIT_INIT,
      body: JSON.stringify({ prompt: OVER_EDGE, model: 'kling-video-v3', seconds: 5, watermark: true }) }),
    error => error instanceof TypeError && error.notSent !== true && error.status === undefined)
    assert.equal(posts(calls, '/v2/videos/generations').length, 1, '不重发')
    assert.equal(calls.filter(call => call.path.startsWith('/billing/')).length, 0, '不探账单：这次请求可能已被受理，不能被账单的 401 改写成「被拒」')
    assert.equal(calls.filter(call => call.uid === 'u-2').length, 0, '不换号')
  })
})

test('媒体目录分流：按账号另读一次 /v3/config，带标签与 videoGeneration；聊天目录不受影响', async t => {
  const { manager } = await mediaManager(t)
  await withFetch(upstream().resolve, async calls => {
    const chat = await manager.call('workbuddy.models', { provider: 'workbuddy' })
    assert.deepEqual(chat.models.map(row => row.id), ['hy4flash'], '媒体行不进聊天目录')
    const configGets = calls.filter(call => call.path === '/v3/config').length
    const catalog = await manager.fetchMediaCatalog(SEED.a.id)
    assert.equal(calls.filter(call => call.path === '/v3/config').length, configGets + 1, '媒体目录另发一次只读 GET')
    assert.equal(calls.at(-1).method, 'GET')
    assert.deepEqual(catalog.models.map(row => row.id), ['hunyuan-image-alpha', 'hunyuan-image-alpha-edit', 'kling-video-v3', 'minimax-video-h3'])
    assert.deepEqual(catalog.models.find(row => row.id === 'kling-video-v3').videoGeneration,
      { resolutions: ['720P', '1080P'], defaultResolution: '720P', defaultSeconds: 5, minSeconds: 4, maxSeconds: 15 })
    assert.equal(catalog.models.find(row => row.id === 'minimax-video-h3').videoGeneration, undefined, '没给配置就不编造')
    // TTL 内直接用缓存；force 才重读。
    assert.equal(await manager.fetchMediaCatalog(SEED.a.id), catalog)
    assert.equal(calls.filter(call => call.path === '/v3/config').length, configGets + 1)
    await manager.fetchMediaCatalog(SEED.a.id, { force: true })
    assert.equal(calls.filter(call => call.path === '/v3/config').length, configGets + 2)
    // 媒体读取没有改动聊天目录的任何状态。
    assert.deepEqual(await manager.call('workbuddy.models', { provider: 'workbuddy' }), chat)
  })
})

test('媒体目录：读取失败只回落该账号自己的旧缓存，没有缓存就如实失败；退出登录后作废', async t => {
  const { manager } = await mediaManager(t, { accounts: [
    { entry: SEED.a, auth: authJson('fixture-a', 'fixture-a-refresh') },
    { entry: SEED.b, auth: authJson('fixture-b', 'fixture-b-refresh', { uid: 'u-2' }) },
  ] })
  let config = () => configEnv('u-1')
  await withFetch(call => { if (call.path === '/v3/config') return config() }, async () => {
    const first = await manager.fetchMediaCatalog(SEED.a.id)
    // 过期后重读失败：回落旧缓存，不借用别的账号，也不静默当成「没有媒体模型」。
    config = () => new Response('down', { status: 503 })
    assert.equal(await manager.fetchMediaCatalog(SEED.a.id, { force: true }), first)
    await assert.rejects(manager.fetchMediaCatalog(SEED.b.id), /媒体目录读取失败/)
    // 形状异常同理：不把畸形响应当成空目录去覆盖旧缓存。
    config = () => JSON.stringify({ code: 0, data: { models: 'not-an-array' } })
    assert.equal(await manager.fetchMediaCatalog(SEED.a.id, { force: true }), first)
    await invoke(manager, 'logout')
    await assert.rejects(manager.fetchMediaCatalog(SEED.a.id), error => error.notSent === true)
  })
})

test('媒体目录：退出 / 重登后在途的旧读取迟到，既不写回缓存也不交给调用方', async t => {
  const { manager, creds } = await mediaManager(t)
  let release = null, stall = false
  await withFetch(call => {
    if (call.path !== '/v3/config') return undefined
    if (!stall || call.uid !== 'u-1') return configEnv(call.uid)
    // 这一次读取挂在半路，答复迟到的将是「旧登录态」的目录。
    return new Promise(resolve => { release = () => resolve(JSON.stringify({ code: 0, data: { models: [{ id: 'stale-image', name: 'Stale', tags: ['text-to-image'] }] } })) })
  }, async () => {
    await manager.fetchMediaCatalog(SEED.a.id)
    stall = true
    const pending = manager.fetchMediaCatalog(SEED.a.id, { force: true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(typeof release, 'function')
    await invoke(manager, 'logout')
    // 同一账号重新登录：索引与凭据写回（新登录态）。
    seed(creds, [{ entry: SEED.a, auth: authJson('fixture-new', 'fixture-new-refresh') }])
    release()
    await assert.rejects(pending, /账号已变化/)
    stall = false
    const fresh = await manager.fetchMediaCatalog(SEED.a.id)
    assert.equal(fresh.models.some(row => row.id === 'stale-image'), false, '迟到的旧目录没有写回')
    assert.equal(fresh.models.some(row => row.id === 'hunyuan-image-alpha'), true, '重新读到的是新登录态的目录')
  })
})

test('闸门关闭时不可用：不读账号凭据、不发请求；打开后才解析账号与目录', async t => {
  let open = false
  const { manager, creds } = await mediaManager(t, { enabled: modality => open && (modality === 'image' || modality === 'video') })
  await withFetch(upstream().resolve, async calls => {
    assert.ok(mediaEntry() && imageEntry(), '登记本身不依赖闸门')
    const before = creds.operations.length
    assert.deepEqual(await listUsableMediaProviders('video'), [])
    assert.deepEqual(await listUsableImageProviders(), [])
    assert.equal(creds.operations.length, before, '闸门关闭时不读凭据')
    assert.equal(calls.length, 0, '闸门关闭时不发请求（包括媒体目录）')
    open = true
    const usable = await listUsableMediaProviders('video')
    assert.equal(usable.length, 1)
    assert.deepEqual(usable[0].models.map(row => row.id), ['kling-video-v3', 'minimax-video-h3'])
    assert.equal(usable[0].contexts[0].id, SEED.a.id)
    assert.equal((await listUsableImageProviders())[0].id, 'workbuddy')
    assert.equal(calls.filter(call => call.path === '/v3/config').length, 1, '图像与视频共用该账号的目录缓存（TTL 内不重复读取）')
  })
})

test('管理器 dispose 注销媒体条目且只通知一次；未注入回调时什么都不登记', async t => {
  const dir = await tempDir(t)
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: authJson('fixture-a', 'fixture-a-refresh') }])
  const plain = createWorkBuddyManager(context(creds), { stateFile: join(dir, 'state.json') }, {})
  await plain.mediaReady()
  assert.equal(listMediaProviders().some(entry => entry.id === 'workbuddy'), false)
  assert.equal(listImageProviders().some(entry => entry.id === 'workbuddy'), false)
  plain.dispose()
  await withFetch(() => undefined, async calls => {
    const { manager, changed } = await mediaManager(t)
    assert.equal(changed.length, 1, '登记完成后通知一次')
    manager.dispose()
    assert.equal(listMediaProviders().some(entry => entry.id === 'workbuddy'), false)
    assert.equal(listImageProviders().some(entry => entry.id === 'workbuddy'), false)
    assert.equal(changed.length, 2, '注销后再通知一次')
    manager.dispose()
    assert.equal(changed.length, 2, '重复 dispose 幂等')
    assert.equal(calls.length, 0)
  })
})

/* =============================== 规格：纯函数 =============================== */

test('目录解析：只留带已知媒体标签的模型，畸形信封抛错', () => {
  assert.equal(WORKBUDDY_MEDIA_CATALOG_TTL_MS, 5 * 60_000)
  const rows = protocol.parseMediaCatalog(JSON.parse(configEnv()))
  assert.deepEqual(rows.map(row => [row.id, [...row.tags]]), [
    ['hunyuan-image-alpha', ['text-to-image']], ['hunyuan-image-alpha-edit', ['image-to-image']],
    ['kling-video-v3', ['text-to-video', 'image-to-video']], ['minimax-video-h3', ['text-to-video', 'image-to-video']],
  ])
  assert.ok(Object.isFrozen(rows) && Object.isFrozen(rows[0]))
  assert.throws(() => protocol.parseMediaCatalog({ code: 14401, msg: 'route config not found', data: { models: [] } }), /媒体目录形状异常/)
  assert.throws(() => protocol.parseMediaCatalog({ code: 0, data: {} }), /媒体目录形状异常/)
  assert.throws(() => protocol.parseMediaCatalog(null), /媒体目录形状异常/)
  // videoGeneration 只搬已知字段，未知结构不进缓存。
  const [row] = protocol.parseMediaCatalog({ code: 0, data: { models: [{ id: 'v', tags: ['text-to-video'], videoGeneration: { minSeconds: 4, maxSeconds: 'x', nested: { a: 1 } } }] } })
  assert.deepEqual(row.videoGeneration, { minSeconds: 4 })
})

test('图像尺寸：档位 + 比例换算，上限按选中模型算，越界本地拒绝', () => {
  assert.deepEqual(protocol.imageSizeOf('2K', '16:9', 'hunyuan-image-alpha'), { width: 2048, height: 1152, size: '2048x1152' })
  assert.equal(protocol.imageSizeOf('2K', '9:16', 'hunyuan-image-alpha').size, '1152x2048')
  assert.equal(protocol.imageSizeOf('2K', '1:1', 'hunyuan-image-alpha').size, '2048x2048')
  assert.equal(protocol.imageSizeOf('1K', '3:4', 'hunyuan-image-alpha-edit').size, '768x1024')
  assert.throws(() => protocol.imageSizeOf('2K', '1:1', 'some-unmeasured-model'), error => error.code === 'unsupported-size' && /some-unmeasured-model/.test(error.message))
  assert.throws(() => protocol.imageSizeOf('4K', '1:1', 'hunyuan-image-alpha'), /无效/)
})

test('图像请求与响应：hunyuan 只加 n、gemini 不加、其它加 b64_json；改图带 image 数组；响应兼容 url / b64 与非 0 的 code', () => {
  const base = { endpoint: 'https://copilot.tencent.com', prompt: '一只猫', size: '1024x1024' }
  const hunyuan = protocol.buildImageRequest({ ...base, model: 'hunyuan-image-alpha', images: [] })
  assert.equal(hunyuan.url, 'https://copilot.tencent.com/v2/images/generations')
  assert.deepEqual(JSON.parse(hunyuan.init.body), { model: 'hunyuan-image-alpha', prompt: '一只猫', size: '1024x1024', n: 1 })
  assert.deepEqual(JSON.parse(protocol.buildImageRequest({ ...base, model: 'gemini-image' }).init.body), { model: 'gemini-image', prompt: '一只猫', size: '1024x1024' })
  assert.deepEqual(JSON.parse(protocol.buildImageRequest({ ...base, model: 'hy-image-3.5' }).init.body),
    { model: 'hy-image-3.5', prompt: '一只猫', size: '1024x1024', response_format: 'b64_json' })
  const edit = protocol.buildImageRequest({ ...base, model: 'hunyuan-image-alpha-edit', images: ['data:image/png;base64,AAAA'] })
  assert.equal(edit.url, 'https://copilot.tencent.com/v2/images/edits')
  assert.deepEqual(JSON.parse(edit.init.body), { model: 'hunyuan-image-alpha-edit', prompt: '一只猫', size: '1024x1024', n: 1, image: ['data:image/png;base64,AAAA'] })
  assert.deepEqual(protocol.parseImageResponse(JSON.parse(imageEnvUrl(5.71))), { url: COS_URL, usage: { credits: 5.71 } })
  assert.deepEqual(protocol.parseImageResponse(JSON.parse(imageEnvB64())), { b64: PNG_B64, usage: { credits: 2.16 } })
  assert.deepEqual(protocol.parseImageResponse({ code: 0, data: { data: [{ b64_json: `data:image/png;base64,${PNG_B64}` }] } }), { b64: PNG_B64 })
})

test('图像响应：HTTP 200 但 code 非 0 按失败处理；空结果与非法 url 报错', () => {
  // 失败文案只带白名单错误码，不复制上游正文。
  assert.throws(() => protocol.parseImageResponse({ code: 14402, msg: 'The requested output image size is not supported. SECRET' }),
    error => error.code === 'upstream-rejected' && /14402/.test(error.message) && !/not supported/.test(error.message) && !/SECRET/.test(error.message))
  assert.throws(() => protocol.parseImageResponse({ code: '0', data: { data: [] } }), error => error.code === 'empty-result')
  // 上游文案里的凭据形态不外泄。
  assert.throws(() => protocol.parseImageResponse({ code: 1, msg: 'token=abcdefghijklmnopqrst refresh', data: {} }), error => !/abcdefghijklmnopqrst/.test(error.message))
})

/* =============================== 规格：视频请求 =============================== */

// 不经网络的规格测试：账号、目录与发送器都是替身。
function specDumps(rows, accounts = ['workbuddy-aaaaaaaa']) {
  const sent = []
  const deps = {
    id: 'workbuddy', title: 'WorkBuddy', endpoint: 'https://copilot.tencent.com', isEnabled: modality => modality === 'video',
    listMediaAccounts: async () => accounts.map(id => ({ id, name: id })),
    fetchForMediaAccount: async id => async (url, init) => { sent.push({ id, url, init }); return new Response('{}') },
    fetchMediaCatalog: async () => ({ models: rows.map(row => ({ name: row.id, ...row })) }),
  }
  return { deps, sent }
}
const videoDeps = (accounts = ['workbuddy-aaaaaaaa']) => specDumps([
  { id: 'kling-video-v3', tags: ['text-to-video', 'image-to-video'], videoGeneration: { resolutions: ['720P', '1080P'], defaultResolution: '720P', defaultSeconds: 5, minSeconds: 4, maxSeconds: 15 } },
  { id: 'minimax-video-h3', tags: ['text-to-video', 'image-to-video'] },
], accounts)

test('视频 entry：首个带视频模型的账号决定清单并作为 contexts[0]；其余账号只用于恢复', async () => {
  const { deps } = videoDeps(['workbuddy-aaaaaaaa', 'workbuddy-bbbbbbbb', 'workbuddy-cccccccc'])
  let reads = 0
  // 只有账号乙的目录读得到：它成为首选，甲、丙仍列入上下文供恢复旧任务。
  let catalog = id => (id !== 'workbuddy-bbbbbbbb' ? Promise.reject(new Error('目录读不到'))
    : { models: [{ id: 'kling-video-v3', name: 'Kling', tags: ['text-to-video'] }] })
  deps.fetchMediaCatalog = async id => { reads++; return catalog(id) }
  const entry = protocol.createMediaProvider(deps)
  assert.deepEqual(entry.video.models, [], '解析之前没有模型')
  const contexts = await entry.resolveContexts()
  assert.deepEqual(contexts.map(context => context.id), ['workbuddy-bbbbbbbb', 'workbuddy-aaaaaaaa', 'workbuddy-cccccccc'])
  assert.ok(Array.isArray(contexts[0].catalog) && !contexts[1].catalog)
  assert.deepEqual(entry.video.models.map(row => row.id), ['kling-video-v3'])
  assert.equal(reads, 2, '找到首选账号后不再读其它账号的目录')
  assert.equal(entry.isEnabled('video'), true)
  assert.equal(entry.isEnabled('audio'), false)
  // 一个带视频模型的账号都没有：清单为空。
  catalog = () => ({ models: [] })
  assert.deepEqual((await entry.resolveContexts()).map(context => context.id), ['workbuddy-aaaaaaaa', 'workbuddy-bbbbbbbb', 'workbuddy-cccccccc'], '账号仍可用于恢复旧任务')
  assert.deepEqual(entry.video.models, [], '但没有可发起新任务的模型')
})

test('视频 submit：请求体照官方 CLI（watermark 固定 true）；文生带 aspect_ratio，图生带 image_url 且不带比例', async () => {
  const { deps } = videoDeps()
  const entry = protocol.createMediaProvider(deps)
  const [context] = await entry.resolveContexts()
  const model = id => entry.video.models.find(row => row.id === id)
  const bodyOf = (args, inputs = { mode: 'text-to-video' }) => JSON.parse(entry.video.submit({ model: model('kling-video-v3'), ...args }, context, inputs).init.body)
  assert.deepEqual(bodyOf({ prompt: ' 一只猫 ', duration: 5 }), {
    prompt: '一只猫', model: 'kling-video-v3', seconds: 5, watermark: true,
    extra_parameters: { resolution: '720P', enable_audio: true },
  })
  assert.deepEqual(bodyOf({ prompt: '猫', ratio: '9:16', resolution: '1080p', audio: false }), {
    prompt: '猫', model: 'kling-video-v3', seconds: 5, watermark: true, aspect_ratio: '9:16',
    extra_parameters: { resolution: '1080P', enable_audio: false },
  })
  const dataUri = 'data:image/png;base64,AAAA'
  assert.deepEqual(bodyOf({ prompt: '猫', duration: 4 }, { mode: 'image-to-video', images: [dataUri, dataUri] }), {
    prompt: '猫', model: 'kling-video-v3', seconds: 4, watermark: true, image_url: dataUri, last_image_url: dataUri,
    extra_parameters: { resolution: '720P', enable_audio: true },
  })
  // 目录没有 videoGeneration 的模型：时长 / 分辨率原样透传，不盲拒。
  const loose = JSON.parse(entry.video.submit({ model: model('minimax-video-h3'), prompt: '猫', duration: 30, resolution: '4k' }, context, { mode: 'text-to-video' }).init.body)
  assert.equal(loose.seconds, 30)
  assert.equal(loose.extra_parameters.resolution, '4k')
  assert.deepEqual(entry.video.models.map(row => row.durations[0]), [4, undefined])
  // 越界 / 不支持的参数在本地拒绝，不出站。
  const rejects = (args, inputs, pattern) => assert.throws(() => entry.video.submit({ model: model('kling-video-v3'), ...args }, context, inputs), pattern)
  rejects({ prompt: '猫', duration: 16 }, { mode: 'text-to-video' }, /4 到 15 秒/)
  rejects({ prompt: '猫', duration: 4.5 }, { mode: 'text-to-video' }, /4 到 15 秒/)
  rejects({ prompt: '猫', resolution: '4K' }, { mode: 'text-to-video' }, /不支持分辨率 4K/)
  rejects({ prompt: '猫', seed: 7 }, { mode: 'text-to-video' }, /随机种子/)
  rejects({ prompt: '猫', ratio: '16:9' }, { mode: 'image-to-video', images: [dataUri] }, /由输入图决定/)
  rejects({ prompt: '猫' }, { mode: 'image-to-video' }, /需要首帧图片/)
  rejects({ prompt: '猫', ratio: '4:3' }, { mode: 'text-to-video' }, /宽高比无效/)
  rejects({ prompt: 'x'.repeat(2501) }, { mode: 'text-to-video' }, /2500/)
  // 出站账号的目录里没有这个模型：不提交。
  assert.throws(() => entry.video.submit({ model: { id: 'gone-model' }, prompt: '猫' }, context, { mode: 'text-to-video' }), /没有视频模型「gone-model」/)
  // 轮询是 POST /v2/videos/tasks，体里只有 task_id。
  assert.deepEqual(entry.video.poll('task-abc123'), { url: 'https://copilot.tencent.com/v2/videos/tasks',
    init: { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ task_id: 'task-abc123' }) } })
  assert.deepEqual(entry.video.download.allowedHosts, [], '视频产物主机没有实测记录，白名单留空')
})

test('视频回执解析：任务号、completed 取地址与 credit、failed 终态、空 videos 当未完成、非 0 的 code 报错', () => {
  assert.deepEqual(protocol.parseVideoSubmission({ code: 0, data: { id: 'task-1' } }), { remoteTaskId: 'task-1', status: 'pending' })
  assert.throws(() => protocol.parseVideoSubmission({ code: 0, data: {} }), /未返回任务 ID/)
  assert.throws(() => protocol.parseVideoSubmission({ code: 14407, msg: 'unsupported video duration: 1 seconds, supported range: 4-15 seconds' }),
    error => error.code === 'upstream-rejected' && /14407/.test(error.message))
  assert.deepEqual(protocol.parseVideoTask(JSON.parse(completed(true))), { status: 'succeeded', usage: { credits: 71.43 }, downloadUrl: VIDEO_URL })
  assert.deepEqual(protocol.parseVideoTask(JSON.parse(completed(false))), { status: 'succeeded', downloadUrl: VIDEO_URL }, '重复查询没有 usage')
  assert.deepEqual(protocol.parseVideoTask({ code: 0, data: { status: 'completed', credit: 3.5, videos: [] } }), { status: 'running', usage: { credits: 3.5 } })
  assert.deepEqual(protocol.parseVideoTask({ code: 0, data: { status: 'running' } }), { status: 'running' })
  assert.deepEqual(protocol.parseVideoTask({ code: 0, data: { status: 'queued' } }), { status: 'unknown' })
  assert.deepEqual(protocol.parseVideoTask({ code: 0, data: { status: 'failed', error: { code: 500, message: 'internal' } } }), { status: 'failed', error: { code: '500', message: '上游报告视频任务失败。' } })
  assert.throws(() => protocol.parseVideoTask({ code: 14405, msg: 'task not found' }), /视频任务查询失败/)
  // 非 HTTPS 或带用户信息的产物地址不采用。
  assert.deepEqual(protocol.parseVideoTask({ code: 0, data: { status: 'completed', videos: [{ url: 'http://cdn.workbuddy.example/a.mp4' }] } }), { status: 'running' })
})

test('视频回执的错误只带白名单错误码：上游文案不进错误、任务记录或输出', () => {
  const SECRET = 'SECRET token=abcdefghijklmnopqrst'
  for (const parse of [
    () => protocol.parseVideoSubmission({ code: 14407, msg: `unsupported duration ${SECRET}` }),
    () => protocol.parseVideoTask({ code: 14405, msg: SECRET }),
  ]) {
    assert.throws(parse, error => !error.message.includes('SECRET') && !error.message.includes('abcdefghijklmnopqrst')
      && /^[\u4e00-\u9fff（）、；，。 A-Za-z0-9]+$/.test(error.message))
  }
  // 提交回执无法认定：提示任务可能已创建并扣费、先查询再决定，不立即重新提交；轮询只是查询，不产生新的扣费。
  assert.throws(() => protocol.parseVideoSubmission({ code: 14407, msg: 'unsupported duration' }),
    error => /可能已创建并扣费，请先查询任务状态，不要立即重新提交。$/.test(error.message))
  assert.throws(() => protocol.parseVideoSubmission({ code: 0, data: {} }),
    error => error.code === 'empty-result' && /可能已创建并扣费，请先查询任务状态，不要立即重新提交。$/.test(error.message))
  assert.throws(() => protocol.parseVideoTask({ code: 14405, msg: 'task not found' }), error => !/扣费/.test(error.message))
  assert.deepEqual(protocol.parseVideoTask({ code: 0, data: { status: 'failed', error: { code: 7, message: SECRET } } }),
    { status: 'failed', error: { code: '7', message: '上游报告视频任务失败。' } })
})

/* =============================== 图像：经共享执行器 =============================== */

async function imageHarness(t, enabled = () => true, accounts = [{ entry: SEED.a, auth: authJson('fixture-a', 'fixture-a-refresh') }]) {
  const state = await mediaManager(t, { enabled, accounts })
  const attachments = mockAttachments()
  const tools = mockTools()
  const dispose = registerUnifiedImageTool({ tools, defineTool: defineToolStub, attachments, isEnabled: () => true })
  t.after(dispose)
  return { ...state, attachments, tool: tools.registered.get('image_generate') }
}

const saved = process.env.UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS
test('图像 URL 形状：经账号发送器出站一次，COS 下载无凭据，产物存为对话附件', async t => {
  const { tool, attachments } = await imageHarness(t)
  await withFetch(upstream().resolve, async calls => {
    const value = await tool.execute({ prompt: '一只水彩橘猫', model: 'workbuddy/hunyuan-image-alpha', size: '2K', ratio: '16:9' }, mockExec())
    assert.equal(value.provider, 'workbuddy')
    assert.equal(value.model, 'hunyuan-image-alpha')
    assert.equal(value.operation, 'generate')
    assert.ok(value.image.attachmentId && value.image.mediaType === 'image/png')
    assert.equal(Object.hasOwn(value, 'usage'), false, '公开输出形状不变：usage 回执暂不投影')
    assert.equal(attachments.files.get(value.image.attachmentId).subarray(0, 8).equals(PNG.subarray(0, 8)), true)
    const post = posts(calls, '/v2/images/generations')
    assert.equal(post.length, 1, '创建请求只出站一次')
    assert.equal(post[0].uid, 'u-1')
    assert.equal(post[0].authorization, 'Bearer fixture-a')
    assert.deepEqual(JSON.parse(post[0].init.body), { model: 'hunyuan-image-alpha', prompt: '一只水彩橘猫', size: '2048x1152', n: 1 })
    assert.equal(post[0].init.redirect, 'error')
    assert.equal(post[0].init.credentials, 'omit')
    // 下载：精确 host 白名单内的 COS 地址，无凭据、无账号头、禁止重定向。
    const download = calls.find(call => call.path.startsWith('/aigc-processed/'))
    assert.ok(download)
    assert.equal(download.method, 'GET')
    assert.equal(download.authorization, '')
    assert.equal(download.uid, '')
    assert.deepEqual({ ...download.headers }, {})
    assert.equal(download.credentials, 'omit')
    assert.equal(download.init.redirect, 'error')
  })
})

test('图像 b64 形状：不下载，直接解码保存；缺省模型取目录第一个', async t => {
  const { tool } = await imageHarness(t)
  const remote = upstream({ image: () => imageEnvB64() })
  await withFetch(remote.resolve, async calls => {
    const value = await tool.execute({ prompt: '一只猫', size: '1K' }, mockExec())
    assert.equal(value.model, 'hunyuan-image-alpha')
    assert.equal(remote.state.imagePosts, 1)
    assert.equal(calls.length, 2, '只有目录 GET 与创建 POST，没有下载')
  })
})

test('图像下载白名单：产物主机不在精确白名单内时拒绝下载，且不重新生成', async t => {
  delete process.env.UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS
  t.after(() => { if (saved === undefined) delete process.env.UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS; else process.env.UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS = saved })
  const { tool } = await imageHarness(t)
  for (const host of ['ai-corpus-backup-1258344699.cos.ap-singapore.myqcloud.com', 'ai-corpus-backup-1258344699.cos.ap-beijing.myqcloud.com.evil.example', 'evil.example']) {
    const remote = upstream({ image: () => JSON.stringify({ code: 0, data: { data: [{ url: `https://${host}/x.png?q-signature=abc` }], usage: { credit: 5.71 } } }) })
    await withFetch(remote.resolve, async calls => {
      await assert.rejects(tool.execute({ prompt: '一只猫' }, mockExec()), error => error.code === 'download-refused'
        && /已生成（已扣 5\.71 积分）/ .test(error.message) && /受信任的主机白名单/.test(error.message) && /不会自动重新生成/.test(error.message)
        && !/q-signature/.test(error.message))
      assert.equal(remote.state.imagePosts, 1, '每次调用只提交一次')
      assert.equal(calls.filter(call => call.path.startsWith('/x.png')).length, 0, `${host}：没有向未受信任的主机发起下载`)
    })
  }
})

test('图像改图：带参考图走 edits 并带 image 数组；文生模型改图在本地拒绝，不出站', async t => {
  const { tool, attachments } = await imageHarness(t)
  const ref = await attachments.saveImage({ data: PNG, mediaType: 'image/png', name: 'ref.png' })
  const session = { id: 'session-1', deriveMessages: () => [{ role: 'user', content: [{ type: 'image', attachment: ref }] }] }
  const remote = upstream()
  await withFetch(remote.resolve, async calls => {
    const value = await tool.execute({ prompt: '加一颗星', model: 'workbuddy/hunyuan-image-alpha-edit', references: [ref.attachmentId] }, mockExec({ session }))
    assert.equal(value.operation, 'edit')
    assert.equal(value.model, 'hunyuan-image-alpha-edit')
    const post = posts(calls, '/v2/images/edits')
    assert.equal(post.length, 1)
    assert.equal(JSON.parse(post[0].init.body).image.length, 1)
    assert.match(JSON.parse(post[0].init.body).image[0], /^data:image\/png;base64,/)
    await assert.rejects(tool.execute({ prompt: '加一颗星', model: 'workbuddy/hunyuan-image-alpha', references: [ref.attachmentId] }, mockExec({ session })),
      error => error.code === 'mode-mismatch' && /不支持改图/.test(error.message) && /hunyuan-image-alpha-edit/.test(error.message))
    assert.equal(remote.state.imagePosts, 0, '不匹配的模型没有发上去')
    await assert.rejects(tool.execute({ prompt: '加一颗星', model: 'workbuddy/hunyuan-image-alpha-edit' }, mockExec({ session })),
      error => error.code === 'mode-mismatch' && /只支持改图/.test(error.message))
    assert.equal(remote.state.editPosts, 1)
  })
})

test('图像：401 不重发不续期；出站后断网按「结果不明」报告；闸门关闭时拒绝且不读凭据', async t => {
  let open = true
  const { tool, creds } = await imageHarness(t, modality => open && modality === 'image')
  const withConfig = answer => call => {
    if (call.path === '/v3/config') return configEnv(call.uid)
    if (call.path === '/v2/images/generations') return answer()
    return undefined
  }
  await withFetch(withConfig(() => new Response(null, { status: 401 })), async calls => {
    await assert.rejects(tool.execute({ prompt: '一只猫' }, mockExec()), error => error.code === 'auth' && /重新登录/.test(error.message) && !/fixture-a/.test(error.message))
    assert.equal(posts(calls, '/v2/images/generations').length, 1, '401 不重发')
    assert.equal(calls.filter(call => call.refresh).length, 0, '401 不续期')
  })
  await withFetch(withConfig(() => { throw new TypeError('fetch failed') }), async calls => {
    await assert.rejects(tool.execute({ prompt: '一只猫' }, mockExec()), error => error.code === 'outcome-unknown' && /可能已扣费；请勿立即重试/.test(error.message))
    assert.equal(posts(calls, '/v2/images/generations').length, 1)
  })
  const before = creds.operations.length
  open = false
  await withFetch(upstream().resolve, async calls => {
    await assert.rejects(tool.execute({ prompt: '一只猫' }, mockExec()), /没有可用的图像渠道/)
    assert.equal(creds.operations.length, before, '闸门关闭时不读凭据')
    assert.equal(calls.length, 0)
  })
})

test('图像：按索引顺序取第一个确有图像模型的账号', async t => {
  const { tool } = await imageHarness(t, () => true, [
    { entry: SEED.a, auth: authJson('fixture-a', 'fixture-a-refresh') },
    { entry: SEED.b, auth: authJson('fixture-b', 'fixture-b-refresh', { uid: 'u-2' }) },
  ])
  // 第一个账号的目录里只有视频模型。
  const configOf = uid => (uid === 'u-1'
    ? JSON.stringify({ code: 0, data: { models: [{ id: 'kling-video-v3', name: 'Kling', tags: ['text-to-video'] }], agents: [] } })
    : configEnv(uid))
  const remote = upstream()
  await withFetch(call => (call.path === '/v3/config' ? configOf(call.uid) : remote.resolve(call)), async calls => {
    const value = await tool.execute({ prompt: '一只猫' }, mockExec())
    assert.equal(value.provider, 'workbuddy')
    assert.equal(posts(calls, '/v2/images/generations')[0].uid, 'u-2', '由第二个账号发出')
    assert.equal(calls.filter(call => call.uid === 'u-1' && call.method === 'POST').length, 0)
  })
})

test('图像大正文失联：不探账单、不把账单的 401 当成创建请求的 401，按结果不明报告且不重发', async t => {
  const { tool, attachments } = await imageHarness(t)
  const ref = await attachments.saveImage({ data: Buffer.concat([PNG, randomBytes(3 * 1024 * 1024)]), mediaType: 'image/png', name: 'big.png' })
  const session = { id: 'session-1', deriveMessages: () => [{ role: 'user', content: [{ type: 'image', attachment: ref }] }] }
  const remote = upstream({ edit: () => { throw new TypeError('fetch failed') } })
  await withFetch(call => BILLING_401(call) ?? remote.resolve(call), async calls => {
    await assert.rejects(tool.execute({ prompt: '加一颗星', model: 'workbuddy/hunyuan-image-alpha-edit', references: [ref.attachmentId] }, mockExec({ session })),
      error => error.code === 'outcome-unknown' && /可能已扣费；请勿立即重试/.test(error.message))
    const post = posts(calls, '/v2/images/edits')
    assert.equal(post.length, 1, '创建请求只出站一次')
    assert.ok(post[0].init.body.length > 2 * 1024 * 1024, '请求体超过前端门限（2 MiB）')
    assert.equal(calls.filter(call => call.path.startsWith('/billing/')).length, 0, '没有去账单接口探问')
  })
})

test('图像错误脱敏：响应流错误、坏体、非图片内容、上游文案、下载失败与网络错误都只给固定文案', async t => {
  const { tool } = await imageHarness(t)
  const SECRET = 'SECRET-q-signature=abc123'
  const streamError = () => new Response(new ReadableStream({ start(controller) { controller.error(new Error(`terminated: ${COS_URL}${SECRET}`)) } }), { status: 200 })
  const settled = (error, code, pattern) => error.code === code && pattern.test(error.message)
    && !error.message.includes(SECRET) && !/q-signature|aigc-processed|copilot\.tencent/.test(error.message)
  const created = [
    ['2xx 响应流报错', streamError(), 'response-unreadable', /可能已生成并扣费/],
    ['2xx 非 JSON 正文', new Response(`<html>${SECRET}</html>`, { status: 200 }), 'empty-result', /JSON/],
    ['返回的不是图片', new Response(JSON.stringify({ code: 0, data: { data: [{ b64_json: Buffer.from(`<html>${SECRET}</html>`).toString('base64') }] } }), { status: 200 }), 'invalid-image', /可能已生成并扣费/],
    ['上游错误文案', new Response(JSON.stringify({ code: 14402, msg: `size not supported ${SECRET}` }), { status: 200 }), 'upstream-rejected', /14402/],
    ['下载流报错', 'download:stream', 'download-failed', /已生成（已扣 5\.71 积分）/],
    ['下载内容不是图片', 'download:html', 'download-failed', /已生成（已扣 5\.71 积分）/],
  ]
  for (const [label, answer, code, pattern] of created) {
    const overrides = typeof answer === 'string'
      ? { download: answer === 'download:stream' ? streamError : () => new Response(`<html>${SECRET}</html>`) }
      : { image: () => answer }
    const remote = upstream(overrides)
    await withFetch(remote.resolve, async calls => {
      await assert.rejects(tool.execute({ prompt: '一只猫' }, mockExec()), error => settled(error, code, pattern), label)
      assert.equal(remote.state.imagePosts, 1, `${label}：没有重新生成`)
    })
  }
  // 出站后断网：错误对象里的请求地址不外传。
  const remote = upstream({ image: () => { throw new TypeError(`fetch failed: ${COS_URL}${SECRET}`) } })
  await withFetch(remote.resolve, async () => {
    await assert.rejects(tool.execute({ prompt: '一只猫' }, mockExec()), error => settled(error, 'outcome-unknown', /结果不明/))
  })
})

test('图像失败文案：上游答复之后的失败统一提示可能已扣费、不要立即重试；未出站与 4xx 拒绝不加', async t => {
  const { tool, attachments } = await imageHarness(t)
  const ref = await attachments.saveImage({ data: PNG, mediaType: 'image/png', name: 'ref.png' })
  const session = { id: 'session-1', deriveMessages: () => [{ role: 'user', content: [{ type: 'image', attachment: ref }] }] }
  // 超限：响应流不断给出 8 MiB 的数据块，超过 64 MiB 的响应上限。
  const oversized = () => new Response(new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(8 * 1024 * 1024)) } }), { status: 200 })
  const caution = /。图片可能已生成并扣费，请勿立即重试。$/
  const afterAnswer = [
    ['空体', () => new Response(null, { status: 200 }), 'empty-result'],
    ['坏 JSON', () => new Response('<html></html>', { status: 200 }), 'empty-result'],
    ['超限', oversized, 'response-too-large'],
    ['业务错误码', () => new Response(JSON.stringify({ code: 14402, msg: 'size not supported' }), { status: 200 }), 'upstream-rejected'],
    ['空结果', () => new Response(JSON.stringify({ code: 0, data: { data: [] } }), { status: 200 }), 'empty-result'],
    ['响应流报错', () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('reset')) } }), { status: 200 }), 'response-unreadable'],
    ['产物地址无效', () => new Response(JSON.stringify({ code: 0, data: { data: [{ url: 'http://example.invalid/x.png' }] } }), { status: 200 }), 'invalid-url'],
  ]
  for (const [label, answer, code] of afterAnswer) {
    const remote = upstream({ image: answer })
    await withFetch(remote.resolve, async () => {
      await assert.rejects(tool.execute({ prompt: '一只猫' }, mockExec()), error => error.code === code && caution.test(error.message), label)
    })
  }
  const remote = upstream({ image: () => { throw new TypeError('fetch failed') } })
  let status = 500
  await withFetch(call => {
    if (call.path === '/v2/images/generations' && status) return new Response(null, { status })
    return remote.resolve(call)
  }, async () => {
    // 出站后结果不明（断网 / 5xx）：可能已扣费，不要立即重试。
    for (const [label, code] of [['断网', 'outcome-unknown'], ['5xx', 'upstream']]) {
      status = code === 'upstream' ? 503 : 0
      await assert.rejects(tool.execute({ prompt: '一只猫' }, mockExec()), error => error.code === code
        && /可能已扣费；请勿立即重试。$/.test(error.message), label)
    }
    // 上游明确的 4xx 拒绝（未受理、未扣费）与本地未出站的错误：不提示可能已扣费。
    for (const [label, code, reply] of [['404', 'no-route', 404], ['429', 'rate-limit', 429], ['401', 'auth', 401]]) {
      status = reply
      await assert.rejects(tool.execute({ prompt: '一只猫' }, mockExec()), error => error.code === code
        && !/可能已扣费|请勿立即重试/.test(error.message), label)
    }
    status = 0
    await assert.rejects(tool.execute({ prompt: '加一颗星', model: 'workbuddy/hunyuan-image-alpha-edit' }, mockExec({ session })),
      error => error.code === 'mode-mismatch' && !/扣费|重试/.test(error.message), '改图模型缺少参考图：请求没有发出')
    await assert.rejects(tool.execute({ prompt: '加一颗星', model: 'workbuddy/hunyuan-image-alpha', references: [ref.attachmentId] }, mockExec({ session })),
      error => error.code === 'mode-mismatch' && !/扣费|重试/.test(error.message), '文生模型去改图：请求没有发出')
  })
})

/* =============================== 视频：经共享执行器 =============================== */

test('视频：提交 → 轮询 → 下载全程只用绑定账号的发送器；usage.credit 随结果返回', async t => {
  const { dir } = await mediaManager(t)
  const { tools, taskStore } = await videoHarness(t, dir)
  const remote = upstream()
  await withFetch(remote.resolve, async calls => {
    const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '一只猫在窗台晒太阳', model: 'workbuddy/kling-video-v3', duration: 5 }, mockExec())
    assert.equal(value.state, 'done')
    assert.equal(value.provider, 'workbuddy')
    assert.deepEqual(value.usage, { credits: 71.43 })
    assert.ok(value.video.attachmentId)
    assert.equal(JSON.stringify(value).includes(VIDEO_HOST), false, '签名地址不进输出')
    const submit = posts(calls, '/v2/videos/generations')
    assert.equal(submit.length, 1)
    assert.equal(submit[0].uid, 'u-1')
    assert.deepEqual(JSON.parse(submit[0].init.body), { prompt: '一只猫在窗台晒太阳', model: 'kling-video-v3', seconds: 5, watermark: true,
      extra_parameters: { resolution: '720P', enable_audio: true } })
    const poll = posts(calls, '/v2/videos/tasks')
    assert.equal(poll.length, 1)
    assert.equal(poll[0].uid, 'u-1', '轮询仍由绑定的账号发出')
    assert.deepEqual(JSON.parse(poll[0].init.body), { task_id: 'task-abc123' })
    const download = calls.find(call => call.path.startsWith('/v/'))
    assert.equal(download.method, 'GET')
    assert.equal(download.authorization, '', '下载不带任何凭据')
    assert.equal(download.credentials, 'omit')
    assert.equal((await taskStore.findById(value.taskId)).usage.credits, 71.43)
  })
})

test('视频 unknown 不重提：创建请求结果不明后，重入与查询都不会再发创建请求', async t => {
  const { dir } = await mediaManager(t)
  const { tools, taskStore } = await videoHarness(t, dir)
  const remote = upstream({ submit: () => { throw new TypeError('fetch failed') } })
  await withFetch(remote.resolve, async calls => {
    const exec = mockExec()
    const first = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '一只猫', model: 'workbuddy/minimax-video-h3' }, exec)
    assert.equal(first.state, 'submission-unknown')
    assert.match(first.message, /不会|停止/)
    assert.equal(first.errorCode, undefined)
    const again = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '一只猫', model: 'workbuddy/minimax-video-h3' }, exec)
    assert.equal(again.state, 'submission-unknown')
    assert.equal(again.taskId, first.taskId)
    const status = await tools.registered.get(VIDEO_TASK_STATUS_TOOL).execute({ task_id: first.taskId }, mockExec())
    assert.equal(status.state, 'submission-unknown')
    assert.equal(remote.state.videoPosts, 1, '创建 POST 只发过一次')
    assert.equal(remote.state.polls, 0, '没有任务号就不轮询')
    assert.equal((await taskStore.findById(first.taskId)).state, 'submission-unknown')
    assert.equal(calls.filter(call => call.refresh).length, 0)
  })
})

test('视频大正文失联：保持结果不明，不重发、不换号、不探账单', async t => {
  const { dir } = await mediaManager(t, { accounts: [
    { entry: SEED.a, auth: authJson('fixture-a', 'fixture-a-refresh') },
    { entry: SEED.b, auth: authJson('fixture-b', 'fixture-b-refresh', { uid: 'u-2' }) },
  ] })
  const { tools, attachments } = await videoHarness(t, dir)
  const ref = await attachments.saveImage({ data: Buffer.concat([PNG, randomBytes(3 * 1024 * 1024)]), mediaType: 'image/png', name: 'big.png' })
  const session = { id: 'session-1', deriveMessages: () => [{ role: 'user', content: [{ type: 'image', attachment: ref }] }] }
  const remote = upstream({ submit: () => { throw new TypeError('fetch failed') } })
  await withFetch(call => BILLING_401(call) ?? remote.resolve(call), async calls => {
    const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '一只猫', image: ref.attachmentId }, mockExec({ session }))
    assert.equal(value.state, 'submission-unknown', '失联不等于被拒：账单接口的 401 不能把这次提交改写成 failed')
    const submit = posts(calls, '/v2/videos/generations')
    assert.equal(submit.length, 1, '创建请求只出站一次')
    assert.ok(submit[0].init.body.length > 2 * 1024 * 1024, '请求体超过前端门限（2 MiB）')
    assert.equal(submit[0].uid, 'u-1', '仍由原账号发出')
    assert.equal(calls.filter(call => call.path.startsWith('/billing/')).length, 0, '没有去账单接口探问')
    assert.equal(calls.filter(call => call.uid === 'u-2').length, 0, '不换号')
  })
})

test('视频：提交被上游 4xx 退回按「未提交」记 failed（可改参重试），不记成结果不明', async t => {
  const { dir } = await mediaManager(t)
  const { tools } = await videoHarness(t, dir)
  const remote = upstream({ submit: () => new Response(JSON.stringify({ code: 14407, msg: 'unsupported video duration: 16 seconds, supported range: 4-15 seconds' }), { status: 400 }) })
  await withFetch(remote.resolve, async () => {
    const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '一只猫', model: 'workbuddy/kling-video-v3' }, mockExec({ rootCallId: 'root-a' }))
    assert.equal(value.state, 'failed')
    assert.equal(value.errorCode, 'rejected')
    assert.equal(JSON.stringify(value).includes('14407'), false, '上游原文不透出')
    // 换一次调用（新的 rootCallId）可以重新提交：这是明确的「未创建任务」。
    await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '一只猫', model: 'workbuddy/kling-video-v3' }, mockExec({ rootCallId: 'root-b' }))
    assert.equal(remote.state.videoPosts, 2)
  })
})

test('视频：账号在出站前被停用 → 发送器拒绝且未出站（notSent）；执行器不再把它当作可用上下文', async t => {
  const { manager, dir } = await mediaManager(t)
  const { tools } = await videoHarness(t, dir)
  await withFetch(upstream().resolve, async calls => {
    const [context] = await mediaEntry().resolveContexts()
    await invoke(manager, 'setAccountEnabled', { enabled: false })
    await assert.rejects(context.fetch('https://copilot.tencent.com/v2/videos/generations', VIDEO_SUBMIT_INIT),
      error => error.notSent === true && error.code === 'auth-changed' && !/fixture-a/.test(error.message))
    assert.equal(calls.length, 1, '只有解析目录那一次 GET，创建请求没有出站')
    // 执行器层面：停用的账号不再是可用上下文，新任务在本地拒绝，不会提交。
    await assert.rejects(tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '一只猫' }, mockExec()), /没有可用的视频渠道/)
    assert.equal(posts(calls, '/v2/videos/generations').length, 0)
  })
})

test('视频：首次 completed 的 usage 在下载中断、重查无 usage 之后仍保留', async t => {
  const { dir } = await mediaManager(t)
  const { tools, taskStore } = await videoHarness(t, dir)
  // 签名地址先过期（403）三次，重查后才可下载；重查的回执没有 credit。
  const remote = upstream({
    poll: (_call, _init, n) => completed(n === 1),
    videoDownload: (_call, _init, n) => new Response(mp4Bytes(), { status: n <= 4 ? 403 : 200 }),
  })
  await withFetch(remote.resolve, async () => {
    const first = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '一只猫' }, mockExec())
    assert.equal(first.state, 'interrupted')
    assert.equal(first.phase, 'download')
    assert.equal((await taskStore.findById(first.taskId)).usage.credits, 71.43, '首次 completed 的 usage 已落盘')
    const status = await tools.registered.get(VIDEO_TASK_STATUS_TOOL).execute({ task_id: first.taskId }, mockExec())
    assert.equal(status.state, 'done')
    assert.deepEqual(status.usage, { credits: 71.43 }, '重复查询没有 usage，也不丢')
    assert.equal(remote.state.videoPosts, 1)
    assert.equal(remote.state.videoDownloads, 5, '只重查原任务并重新下载，没有重新生成')
  })
})

test('视频：产物主机未登记 → 创建计费任务之前本地拒绝；任务失败与未完成的回执如实映射', async t => {
  const { dir } = await mediaManager(t)
  const tools = mockTools()
  const env = {}
  const dispose = registerMediaTools({ tools, defineTool: defineToolStub, attachments: mockAttachments(), fetchImpl: (...args) => globalThis.fetch(...args),
    intentStore: createMediaIntentStore({ dir }), taskStore: createMediaTaskStore({ dir }), bindings: createMediaBindings({ dir }),
    lookupEntry: async id => listMediaProviders().find(entry => entry.id === id) ?? null, logger: { warn() {} }, env })
  t.after(dispose)
  const remote = upstream()
  await withFetch(remote.resolve, async () => {
    await assert.rejects(tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '一只猫' }, mockExec()), /未声明受信任的下载主机/)
    assert.equal(remote.state.videoPosts, 0, '没有提交任何创建请求')
  })
  // 用户显式配置可信主机后才允许创建（规格白名单仍为空）。
  env.UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS = VIDEO_HOST
  await withFetch(remote.resolve, async () => {
    const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '一只猫' }, mockExec())
    assert.equal(value.state, 'done')
  })
})

/* =============================== 共用 / 独立模式边界 =============================== */

// WorkBuddy 由本插件自管，两种后端模式的装配一致：媒体条目都登记、都因闸门关闭而不可用，
// 分渠道许可因未声明能力位而写不进去（不新增 RPC、不改快照形状）。
async function hostFixture(t, backend, { automation, tools } = {}) {
  const dir = await tempDir(t, 'wb-media-host-')
  const routes = new Map(), cleanup = []
  const creds = credentialsFixture()
  seed(creds, [{ entry: SEED.a, auth: authJson('fixture-a', 'fixture-a-refresh') }])
  const ctx = {
    profileContext: { home: dir }, logger: { warn() {}, info() {}, error() {}, debug() {} },
    credentials: { resolve: async ref => { creds.operations.push(['resolve', ref]); return creds.values.has(ref) ? { value: creds.values.get(ref) } : undefined },
      describe: async () => ({}), set: async (ref, value) => { creds.values.set(ref, value) }, unset: async ref => { creds.values.delete(ref) } },
    llm: { registerAdapter() { return () => {} } },
    connection: {
      createPeer() { return { dispose() {} } },
      createSharedFetchHandler() { return { async fetch() { return Response.json({}) } } },
      fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    },
    get: key => ctx[key], provide(key, value) { ctx[key] = value }, emit() {}, on() { return () => {} },
    effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanup.push(stop) },
    inject(deps, fn) { if (deps.every(key => ctx[key])) fn(ctx) },
  }
  // 预置磁盘上的 automation.json（模拟旧版本 / 迁移 / 手工编辑留下的配置，不经写入校验）。
  if (automation) await writeFile(join(dir, 'automation.json'), JSON.stringify(automation))
  // 注入工具与附件服务替身后，宿主会像生产一样注册统一的图像 / 视频工具。
  if (tools) { ctx.tools = tools; ctx.attachments = mockAttachments() }
  __resetMediaProviders(); __resetImageProviders()
  apply(ctx, { backend }, { providerSwitchMigration: false, autoCollect: false, snapshotFile: join(dir, 'settings.json'), managedProviderIds: [],
    ...(tools ? { loadToolsRuntime: async () => ({ defineTool: defineToolStub }) } : {}) })
  t.after(() => { for (const stop of cleanup.reverse()) stop?.(); __resetMediaProviders(); __resetImageProviders() })
  const call = async (method, data) => {
    const reply = await routes.get('/api/unified-router').fetch(new Request('http://dsh.internal/api/unified-router', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method: 'unified-router', payload: { method, payload: data } }),
    }))
    return (await reply.json()).result
  }
  return { call, creds }
}

for (const backend of ['shared', 'standalone']) {
  test(`宿主装配（${backend === 'shared' ? '共用' : '独立'}模式）：WorkBuddy 媒体条目已登记但闸门恒关，不读凭据、不发请求`, async t => {
    const { call, creds } = await hostFixture(t, backend)
    // 等媒体登记（动态 import）落定。
    for (let i = 0; i < 200 && !(mediaEntry() && imageEntry()); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(mediaEntry() && imageEntry(), '两种模式都登记 WorkBuddy 的图像与视频条目')
    assert.equal(mediaEntry().modalities.video, true)
    assert.equal(mediaEntry().modalities.audio, false)
    const before = creds.operations.filter(op => op[1] === SEED.a.credentialRef).length
    await withFetch(() => undefined, async calls => {
      assert.deepEqual(await listUsableMediaProviders('video'), [])
      assert.deepEqual(await listUsableImageProviders(), [])
      assert.equal(calls.length, 0, '闸门关闭时不发任何请求')
      assert.equal(creds.operations.filter(op => op[1] === SEED.a.credentialRef).length, before, '闸门关闭时媒体链路不读账号凭据')
    })
    // 能力位未声明：分渠道的媒体许可写不进去（全局开关也默认关），两道闸都 fail-closed。
    // RPC 的失败文案按设计收编为通用提示，这里只断言写入被拒绝。
    const granted = await call('automation.setConfig', { provider: 'workbuddy', videoGeneration: true })
    assert.equal(granted.ok, false)
    assert.equal(granted.error?.code, 'unified-router/operation-failed')
    assert.equal(channelSpec('workbuddy').capabilities.media, undefined, '能力位保持关闭')
  })
}

for (const backend of ['shared', 'standalone']) {
  test(`宿主装配（${backend === 'shared' ? '共用' : '独立'}模式）：磁盘上预置旧 / 迁移配置（图像与视频的全局、分渠道许可均为 true）时，规格未声明能力位 → 闸门仍恒关`, async t => {
    const tools = mockTools()
    // 设置的读取路径不校验能力位（只有写入校验）：旧版本 / 迁移 / 手工编辑可能留下这样的配置。
    const { creds } = await hostFixture(t, backend, {
      automation: { version: 1, imageGeneration: true, videoGeneration: true, providers: { workbuddy: { videoGeneration: true } } },
      tools,
    })
    // 等媒体登记与工具注册（动态 import）落定，再让启动期的常规读取（账号索引、聊天目录）停下。
    const settled = () => mediaEntry() && imageEntry() && tools.registered.has(VIDEO_GENERATE_TOOL) && tools.registered.has('image_generate')
    for (let i = 0; i < 300 && !settled(); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(settled(), 'WorkBuddy 媒体条目已登记，宿主已注册统一的图像 / 视频工具')
    await new Promise(resolve => setTimeout(resolve, 50))
    // 上游替身照常可答（媒体目录、创建、轮询一应俱全）：闸门若被旧配置打开，下面就会出现请求与候选。
    const up = upstream()
    await withFetch(up.resolve, async calls => {
      const credentialReads = () => creds.operations.filter(op => op[0] === 'resolve' && op[1] === SEED.a.credentialRef).length
      const before = credentialReads()
      assert.deepEqual(await listUsableMediaProviders('video'), [], '无视频候选')
      assert.deepEqual(await listUsableImageProviders(), [], '图像没有分渠道许可字段：全局图像开关开着也不可用')
      await assert.rejects(tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec()), /没有可用的视频渠道/)
      await assert.rejects(tools.registered.get('image_generate').execute({ prompt: '猫' }, mockExec()), /没有可用的图像渠道/)
      assert.equal(credentialReads(), before, '媒体链路不读账号凭据')
      assert.equal(calls.length, 0, '不发任何请求（含 /v3/config 媒体目录与创建请求）')
      assert.equal(up.state.configGets + up.state.videoPosts, 0)
    })
  })
}
