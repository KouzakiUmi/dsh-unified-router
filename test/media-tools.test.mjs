import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerMediaTools, AUDIO_GENERATE_TOOL, AUDIO_TRANSCRIBE_TOOL, VIDEO_GENERATE_TOOL, VIDEO_TASK_STATUS_TOOL, wrapWav, parseSseFrames } from '../lib/media-tools.js'
import { registerMediaProvider, listMediaProviders, __resetMediaProviders } from '../lib/media-registry.js'
import { createMediaIntentStore } from '../lib/media-intent-store.js'
import { createMediaTaskStore } from '../lib/media-task-store.js'
import { createMediaBindings } from '../lib/media-bindings.js'
import { fixtureProvider, mockAttachments, mockTools, defineToolStub, mockExec, mockFetch, jsonResponse, mp4Bytes } from './media-fixtures.mjs'

const videoHandlers = [
  { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
  { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse({ status: 'succeeded', url: 'https://cdn.fixture.example/out.mp4', usage: { durationSeconds: 5 } }) },
  { match: /cdn\.fixture\.example/, respond: () => new Response(mp4Bytes(), { status: 200 }) },
]

async function harness(t, { provider = fixtureProvider(), handlers = videoHandlers } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'media-tools-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const attachments = mockAttachments()
  const tools = mockTools()
  const intentStore = createMediaIntentStore({ dir })
  const taskStore = createMediaTaskStore({ dir })
  const bindings = createMediaBindings({ dir })
  const fetchImpl = mockFetch(handlers)
  registerMediaProvider(provider)
  const warnings = []
  const dispose = registerMediaTools({ tools, defineTool: defineToolStub, attachments, fetchImpl, intentStore, taskStore, bindings,
    lookupEntry: async id => listMediaProviders().find(e => e.id === id), logger: { warn: m => warnings.push(m) }, env: {} })
  t.after(() => { dispose(); __resetMediaProviders() })
  return { tools, attachments, intentStore, taskStore, bindings, fetchImpl, warnings, dir }
}
const lossless = value => assert.deepEqual(value, JSON.parse(JSON.stringify(value)), '输出必须是 canonical lossless JSON')

test('audio_generate：成功生成 done 绑定，token 只入 meta 不进模型文本', async t => {
  const { tools, bindings } = await harness(t, { handlers: [{ match: /\/tts$/, respond: () => jsonResponse({ audio: 'ID3fake' }) }] })
  const def = tools.registered.get(AUDIO_GENERATE_TOOL)
  const value = await def.execute({ text: '你好' }, mockExec())
  lossless(value)
  assert.equal(value.operation, 'generate')
  assert.equal(value.audio.mediaType, 'audio/mpeg')
  assert.ok(value.mediaId)
  const meta = def.output.presentationMeta({}, value)
  assert.match(meta.mediaUrl, /\/api\/unified-router\/media\/file\?sessionId=session-1&mediaId=.*&token=[0-9a-f]{64}/)
  const rendered = def.output.render({}, value)
  assert.ok(!JSON.stringify(rendered).includes(meta.mediaUrl.split('token=')[1]), 'token 不进模型可见文本')
  assert.ok(await bindings.verify({ mediaId: value.mediaId, sessionId: 'session-1', token: meta.mediaUrl.split('token=')[1] }))
})

test('audio_generate：裸 PCM 包装 WAV', async t => {
  const provider = fixtureProvider()
  provider.audio.tts.parseResponse = async () => ({ bytes: Buffer.from([1, 2, 3, 4]), mediaType: 'application/octet-stream' })
  const { tools } = await harness(t, { provider, handlers: [{ match: /\/tts$/, respond: () => jsonResponse({}) }] })
  const value = await tools.registered.get(AUDIO_GENERATE_TOOL).execute({ text: 'hi', format: 'pcm' }, mockExec())
  assert.equal(value.audio.mediaType, 'audio/wav')
  assert.equal(value.audio.bytes, 44 + 4)
})

test('audio_generate：全局闸关闭（无可用渠道）拒绝，不发请求', async t => {
  const { tools, fetchImpl } = await harness(t, { provider: fixtureProvider({ isEnabled: () => false }) })
  await assert.rejects(tools.registered.get(AUDIO_GENERATE_TOOL).execute({ text: 'hi' }, mockExec()), /没有可用的语音渠道/)
  assert.equal(fetchImpl.calls.length, 0)
})

test('audio_transcribe：会话附件 → 文本', async t => {
  const { tools, attachments } = await harness(t, { handlers: [{ match: /\/asr$/, respond: () => jsonResponse({ text: '转写结果' }) }] })
  const ref = await attachments.saveFileStream({ data: (async function* () { yield Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(8)]) })(), name: 'a.wav' })
  const session = { id: 'session-1', deriveMessages: () => [{ role: 'user', content: [{ type: 'file', attachment: ref }] }] }
  const value = await tools.registered.get(AUDIO_TRANSCRIBE_TOOL).execute({ attachment_id: ref.attachmentId }, mockExec({ session }))
  lossless(value)
  assert.equal(value.text, '转写结果')
  assert.equal(value.operation, 'transcribe')
})

test('video_generate：文生视频成功 → done；intent 先落盘、回执先于轮询', async t => {
  const { tools, intentStore, taskStore, fetchImpl } = await harness(t)
  const exec = mockExec()
  const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '一只猫' }, exec)
  lossless(value)
  assert.equal(value.state, 'done')
  assert.equal(value.taskId, value.mediaId)
  assert.ok(value.video.attachmentId)
  const intent = await intentStore.read('fixture', 'session-1', 'root-1')
  assert.equal(intent.remoteTaskId, 'remote-1')
  const task = await taskStore.findById(value.taskId)
  assert.equal(task.state, 'done')
  assert.ok(!JSON.stringify(task).includes('cdn.fixture.example'), '签名 URL 不落任务记录')
  // 幂等键经 header 放置
  const post = fetchImpl.calls.find(c => /\/video$/.test(c.url))
  assert.match(post.init.headers['x-idempotency-key'], /^[0-9a-f-]{36}$/)
})

test('video_generate：同 rootCallId 重入返回同一 mediaId，不第二次 POST', async t => {
  const { tools, fetchImpl } = await harness(t)
  const exec = mockExec()
  const first = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, exec)
  const second = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, exec)
  assert.equal(second.mediaId, first.mediaId)
  assert.equal(second.state, 'done')
  assert.equal(fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length, 1, '创建 POST 只发一次')
})

test('video_generate：结果不明 → submission-unknown，绝不自动重发', async t => {
  const handlers = [
    { match: /api\.fixture\.example\/video$/, respond: () => { throw new Error('connection reset') } },
    ...videoHandlers.slice(1),
  ]
  const { tools, fetchImpl, taskStore } = await harness(t, { handlers })
  const exec = mockExec()
  const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, exec)
  assert.equal(value.state, 'submission-unknown')
  assert.match(value.message, /结果不明/)
  const again = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, exec)
  assert.equal(again.state, 'submission-unknown')
  assert.equal(fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length, 1, '不重发创建 POST')
  assert.equal((await taskStore.findById(value.taskId)).state, 'submission-unknown')
})

test('video_generate：明确 4xx 拒绝 → failed（可重试，非 unknown）', async t => {
  const handlers = [{ match: /api\.fixture\.example\/video$/, respond: () => new Response('bad', { status: 400 }) }, ...videoHandlers.slice(1)]
  const { tools } = await harness(t, { handlers })
  const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.equal(value.state, 'failed')
})

test('video_generate：前台超时返回 pending + taskId，不丢任务', async t => {
  const provider = fixtureProvider()
  provider.video.foregroundMs = 40
  provider.video.pollIntervalMs = 5
  const handlers = [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse({ status: 'running' }) },
  ]
  const { tools, taskStore } = await harness(t, { provider, handlers })
  const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.ok(['pending', 'running'].includes(value.state))
  assert.ok(value.taskId)
  assert.ok(await taskStore.findById(value.taskId))
})

test('video_generate：P1 拒绝参考视频 / 参考音频，不创建任务', async t => {
  const { tools, fetchImpl } = await harness(t)
  await assert.rejects(tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫', reference_videos: ['x'] }, mockExec()), /参考视频/)
  await assert.rejects(tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫', reference_audios: ['x'] }, mockExec()), /参考音频/)
  assert.equal(fetchImpl.calls.length, 0)
})

test('video_task_status：省略列出会话任务；给 taskId 只查询不创建；缺会话身份拒绝', async t => {
  const { tools, fetchImpl } = await harness(t)
  const gen = tools.registered.get(VIDEO_GENERATE_TOOL)
  const status = tools.registered.get(VIDEO_TASK_STATUS_TOOL)
  const created = await gen.execute({ prompt: '猫' }, mockExec())
  const list = await status.execute({}, mockExec())
  assert.ok(list.tasks.some(task => task.taskId === created.taskId))
  const postsBefore = fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length
  const single = await status.execute({ task_id: created.taskId }, mockExec())
  assert.equal(single.state, 'done')
  assert.equal(fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length, postsBefore, 'status 不发创建 POST')
  await assert.rejects(status.execute({}, mockExec({ session: { id: '' } })), /会话身份缺失/)
  await assert.rejects(status.execute({ task_id: created.taskId }, mockExec({ session: { id: 'other', deriveMessages: () => [] } })), /找不到该视频任务/)
})

test('video_task_status：换 Key 作用域不符 → interrupted(auth-changed)', async t => {
  let scope = 'scope-a'
  const provider = fixtureProvider({ resolveContexts: async () => [{ id: scope, key: 'sk' }] })
  provider.video.foregroundMs = 40
  provider.video.pollIntervalMs = 5
  const handlers = [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse({ status: 'running' }) },
  ]
  const { tools } = await harness(t, { provider, handlers })
  const created = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.ok(['pending', 'running'].includes(created.state), '任务在途')
  scope = 'scope-b'
  const value = await tools.registered.get(VIDEO_TASK_STATUS_TOOL).execute({ task_id: created.taskId }, mockExec())
  assert.equal(value.state, 'interrupted')
})

test('工具重名只让对应能力失败，不拖垮其它工具', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-conflict-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const tools = mockTools()
  tools.register(defineToolStub({ name: AUDIO_GENERATE_TOOL, execute: async () => ({}) }))
  registerMediaProvider(fixtureProvider())
  const warnings = []
  const dispose = registerMediaTools({ tools, defineTool: defineToolStub, attachments: mockAttachments(), fetchImpl: mockFetch(videoHandlers),
    intentStore: createMediaIntentStore({ dir }), taskStore: createMediaTaskStore({ dir }), bindings: createMediaBindings({ dir }),
    lookupEntry: async id => listMediaProviders().find(e => e.id === id), logger: { warn: m => warnings.push(m) }, env: {} })
  t.after(() => { dispose(); __resetMediaProviders() })
  assert.ok(tools.registered.has(VIDEO_GENERATE_TOOL))
  assert.ok(tools.registered.has(AUDIO_TRANSCRIBE_TOOL))
  assert.ok(warnings.some(w => w.includes(AUDIO_GENERATE_TOOL)))
})

test('SSE 拆帧与 WAV 头单元', () => {
  const events = parseSseFrames('event: delta\ndata: {"a":1}\n\ndata: {"b":2}\n\n')
  assert.deepEqual(events, [{ event: 'delta', data: '{"a":1}' }, { data: '{"b":2}' }])
  const wav = wrapWav(Buffer.from([1, 2, 3, 4]), 16000)
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF')
  assert.equal(wav.subarray(8, 12).toString(), 'WAVE')
  assert.equal(wav.length, 48)
})

test('video_generate：签名 URL 过期（403）只重查原任务取新 URL，不重新生成', async t => {
  let polls = 0
  const handlers = [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse({ status: 'succeeded', url: polls++ === 0 ? 'https://cdn.fixture.example/expired.mp4' : 'https://cdn.fixture.example/fresh.mp4' }) },
    { match: /expired\.mp4/, respond: () => new Response('gone', { status: 403 }) },
    { match: /fresh\.mp4/, respond: () => new Response(mp4Bytes(), { status: 200 }) },
  ]
  const { tools, fetchImpl } = await harness(t, { handlers })
  const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.equal(value.state, 'done')
  assert.equal(fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length, 1, '创建 POST 不重发')
  assert.ok(polls >= 2, '过期后重查原任务')
})

test('video_generate：上游已成功但无下载地址 → interrupted(download)，不记 failed', async t => {
  const handlers = [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse({ status: 'succeeded', error: { code: 'MissingVideoUrl' } }) },
  ]
  const { tools, taskStore } = await harness(t, { handlers })
  const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.equal(value.state, 'interrupted')
  const task = await taskStore.findById(value.taskId)
  assert.equal(task.phase, 'download')
  assert.equal(task.errorCode, 'MissingVideoUrl')
})

test('video_generate：取消只停本地等待 → interrupted，任务仍可恢复', async t => {
  const provider = fixtureProvider()
  provider.video.foregroundMs = 5000
  provider.video.pollIntervalMs = 5
  const handlers = [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse({ status: 'running' }) },
  ]
  const { tools, taskStore } = await harness(t, { provider, handlers })
  const controller = new AbortController()
  const exec = mockExec({ signal: controller.signal })
  const pending = tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, exec)
  setTimeout(() => controller.abort(), 30)
  const value = await pending
  assert.equal(value.state, 'interrupted')
  assert.ok(await taskStore.findById(value.taskId), '任务保留可恢复')
})

test('audio_generate：格式范围由模型行决定，越界本地拒绝（P1 不含 pcm）', async t => {
  const provider = fixtureProvider()
  provider.audio.tts.models = [{ id: 'tts-1', formats: ['mp3', 'wav', 'opus'], maxCharacters: 1000 }]
  const { tools, fetchImpl } = await harness(t, { provider, handlers: [{ match: /\/tts$/, respond: () => jsonResponse({ audio: 'x' }) }] })
  await assert.rejects(tools.registered.get(AUDIO_GENERATE_TOOL).execute({ text: 'hi', format: 'pcm' }, mockExec()), /不支持 pcm/)
  assert.equal(fetchImpl.calls.length, 0, '越界不创建计费请求')
})

test('audio_generate：args.model 透传冻结行本身（身份校验可用）', async t => {
  const provider = fixtureProvider()
  let seenModel
  provider.audio.tts.request = (args, context) => { seenModel = args.model; return { url: 'https://api.fixture.example/tts', init: { method: 'POST', body: '{}' } } }
  const { tools } = await harness(t, { provider, handlers: [{ match: /\/tts$/, respond: () => jsonResponse({ audio: 'x' }) }] })
  await tools.registered.get(AUDIO_GENERATE_TOOL).execute({ text: 'hi' }, mockExec())
  assert.ok(provider.audio.tts.models.includes(seenModel), '必须是 entry 里那一行对象本身')
})
