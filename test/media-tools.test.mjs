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

test('P0：换 Key 后同 rootCallId 不第二次 POST，不在新身份下补单', async t => {
  let scope = 'scope-a'
  const provider = fixtureProvider({ resolveContexts: async () => [{ id: scope, key: 'sk' }] })
  const { tools, fetchImpl, taskStore } = await harness(t, { provider })
  const exec = mockExec()
  const first = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, exec)
  assert.equal(first.state, 'done')
  scope = 'scope-b' // 换 Key
  const second = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, exec)
  assert.equal(second.mediaId, first.mediaId)
  assert.equal(second.state, 'done')
  assert.equal(fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length, 1, '换 Key 不重发创建 POST')
  assert.equal(await taskStore.get('fixture', 'scope-b', first.mediaId), null, '不在新身份下建任务')
})

test('P0：任务文件被淘汰后同 rootCallId 从 intent 恢复，不 POST', async t => {
  const { tools, fetchImpl, taskStore, intentStore } = await harness(t)
  const exec = mockExec()
  const first = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, exec)
  assert.equal(first.state, 'done')
  // 模拟终态淘汰：删除任务文件（intent 与绑定仍在）。
  const { rm } = await import('node:fs/promises')
  await rm(taskStore.taskPath('fixture', 'scope-a', first.mediaId))
  const second = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, exec)
  assert.equal(second.mediaId, first.mediaId)
  assert.equal(fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length, 1, '任务缺失不重发创建 POST')
  assert.equal((await intentStore.read('fixture', 'session-1', 'root-1')).remoteTaskId, 'remote-1')
})

test('P0：intent 已有 remoteTaskId 时补回 task pending，不反查不重发', async t => {
  const provider = fixtureProvider()
  let queryCalls = 0
  provider.video.idempotency.queryByIdempotencyKey = key => { queryCalls++; return { url: 'https://api.fixture.example/by-key/' + key, init: {} } }
  const { tools, fetchImpl, taskStore, intentStore } = await harness(t, { provider })
  // 构造崩溃窗口：intent 已落回执，task 仍 submitting 且无 remoteTaskId。
  const { createHash } = await import('node:crypto')
  const promptHash = createHash('sha256').update('猫').digest('hex')
  const { record: intent } = await intentStore.reserve({ provider: 'fixture', sessionId: 'session-1', rootCallId: 'root-1', callId: 'call-1', modality: 'video', model: 'vid-1', promptHash, credentialScope: 'scope-a' })
  await intentStore.markSubmitted('fixture', 'session-1', 'root-1', 'remote-1')
  await taskStore.create({ id: intent.id, provider: 'fixture', credentialScope: 'scope-a', sessionId: 'session-1', rootCallId: 'root-1', model: 'vid-1', promptHash, idempotencyKey: intent.idempotencyKey, state: 'submitting' })
  const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.equal(queryCalls, 0, '有回执绝不反查')
  assert.equal(fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length, 0, '绝不重发创建 POST')
  assert.equal(value.state, 'done')
  assert.equal((await taskStore.findById(intent.id)).remoteTaskId, 'remote-1')
})

test('P0：task create 竞争 created:false 不 POST', async t => {
  const { tools, fetchImpl, taskStore } = await harness(t)
  const originalCreate = taskStore.create.bind(taskStore)
  taskStore.create = async input => { const result = await originalCreate(input); return { record: result.record, created: false } }
  const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.equal(fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length, 0, '竞争失败不 POST')
  assert.equal(value.state, 'submission-unknown')
})

test('P0：同 rootCallId 的 promptHash 不一致本地拒绝', async t => {
  const { tools, fetchImpl } = await harness(t)
  const exec = mockExec()
  await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, exec)
  await assert.rejects(tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '狗' }, exec), /模型或提示词不一致/)
  assert.equal(fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length, 1)
})

test('提交前复核闸门：选择后关闭渠道许可 → failed 释放配额，不 POST', async t => {
  let calls = 0
  const provider = fixtureProvider({ isEnabled: () => { calls += 1; return calls <= 1 } })
  const { tools, fetchImpl, taskStore } = await harness(t, { provider })
  const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.equal(value.state, 'failed', '闸门关闭置 failed 释放活跃配额')
  assert.equal(fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length, 0, '闸门关闭不创建计费 POST')
  assert.equal((await taskStore.findById(value.taskId)).state, 'failed', '不遗留 submitting')
})

test('video_task_status 每次只轮询一次；render 列出安全 taskId/state', async t => {
  const provider = fixtureProvider()
  provider.video.foregroundMs = 40
  provider.video.pollIntervalMs = 5
  const handlers = [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse({ status: 'running' }) },
  ]
  const { tools, fetchImpl } = await harness(t, { provider, handlers })
  const created = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  const before = fetchImpl.calls.filter(c => /\/video\/remote-1/.test(c.url)).length
  const status = tools.registered.get(VIDEO_TASK_STATUS_TOOL)
  const value = await status.execute({ task_id: created.taskId }, mockExec())
  const after = fetchImpl.calls.filter(c => /\/video\/remote-1/.test(c.url)).length
  assert.equal(after - before, 1, 'status 只轮询一次')
  assert.equal(value.state, 'running')
  const rendered = status.output.render({}, { tasks: [{ taskId: 't1', state: 'done' }, { taskId: 't2', state: 'running' }] })
  assert.match(rendered[0].text, /t1：done/)
  assert.match(rendered[0].text, /t2：running/)
})

test('签名 URL 持续过期：退避重查达上限 → interrupted(download-expired)', async t => {
  const provider = fixtureProvider()
  provider.video.foregroundMs = 5000
  provider.video.pollIntervalMs = 1
  const handlers = [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse({ status: 'succeeded', url: 'https://cdn.fixture.example/expired.mp4' }) },
    { match: /expired\.mp4/, respond: () => new Response('gone', { status: 403 }) },
  ]
  const { tools, fetchImpl } = await harness(t, { provider, handlers })
  const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.equal(value.state, 'interrupted')
  const downloads = fetchImpl.calls.filter(c => /expired\.mp4/.test(c.url)).length
  assert.ok(downloads <= 4, `重查次数有上限（实际 ${downloads}）`)
  assert.equal(fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length, 1, '不重新生成')
})

test('done 任务重新查询经原会话补发 mediaUrl（重启后播放恢复）', async t => {
  const { tools } = await harness(t)
  const created = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.equal(created.state, 'done')
  const status = tools.registered.get(VIDEO_TASK_STATUS_TOOL)
  const value = await status.execute({ task_id: created.taskId }, mockExec())
  assert.equal(value.state, 'done')
  const meta = status.output.presentationMeta({}, value)
  assert.match(meta.mediaUrl, /\/api\/unified-router\/media\/file\?sessionId=session-1&mediaId=.*&token=[0-9a-f]{64}/)
})

test('ASR 按模型 formats 白名单校验，越界本地拒绝', async t => {
  const provider = fixtureProvider()
  provider.audio.asr.models = [{ id: 'asr-1', formats: ['wav'], languages: ['auto'] }]
  const { tools, attachments, fetchImpl } = await harness(t, { provider, handlers: [{ match: /\/asr$/, respond: () => jsonResponse({ text: 'x' }) }] })
  const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(16)])
  const ref = await attachments.saveFileStream({ data: (async function* () { yield mp3 })(), name: 'a.mp3' })
  const session = { id: 'session-1', deriveMessages: () => [{ role: 'user', content: [{ type: 'file', attachment: { ...ref, mediaType: 'audio/mpeg' } }] }] }
  await assert.rejects(tools.registered.get(AUDIO_TRANSCRIBE_TOOL).execute({ attachment_id: ref.attachmentId }, mockExec({ session })), /不支持 mp3/)
  assert.equal(fetchImpl.calls.length, 0)
})

test('P0：首渠道 unknown 后关闭，重入固定原渠道不重选第二渠道 POST', async t => {
  let enabled1 = true
  const provider1 = fixtureProvider({ isEnabled: () => enabled1 })
  const provider2 = fixtureProvider({ id: 'fixture2' })
  const handlers = [{ match: /api\.fixture\.example\/video$/, respond: () => { throw new Error('connection reset') } }, ...videoHandlers.slice(1)]
  const dir = await mkdtemp(join(tmpdir(), 'media-call-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const attachments = mockAttachments(); const tools = mockTools()
  const intentStore = createMediaIntentStore({ dir }); const taskStore = createMediaTaskStore({ dir }); const bindings = createMediaBindings({ dir })
  const fetchImpl = mockFetch(handlers)
  registerMediaProvider(provider1); registerMediaProvider(provider2)
  const dispose = registerMediaTools({ tools, defineTool: defineToolStub, attachments, fetchImpl, intentStore, taskStore, bindings,
    lookupEntry: async id => listMediaProviders().find(e => e.id === id), logger: { warn() {} }, env: {} })
  t.after(() => { dispose(); __resetMediaProviders() })
  const exec = mockExec()
  const first = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫', model: 'fixture/vid-1' }, exec)
  assert.equal(first.state, 'submission-unknown')
  enabled1 = false // 关闭首渠道
  const second = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, exec) // 不指定模型重入
  assert.equal(second.state, 'interrupted', '固定原渠道，关闭只返回中断')
  assert.equal(second.provider, 'fixture', '不重选第二渠道')
  assert.equal(fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length, 1, '绝不产生第二 POST')
})

test('ASR 读完输入后关闭许可 → 不发请求', async t => {
  let calls = 0
  const provider = fixtureProvider({ isEnabled: () => { calls += 1; return calls <= 1 } })
  const { tools, attachments, fetchImpl } = await harness(t, { provider, handlers: [{ match: /\/asr$/, respond: () => jsonResponse({ text: 'x' }) }] })
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(8)])
  const ref = await attachments.saveFileStream({ data: (async function* () { yield wav })(), name: 'a.wav' })
  const session = { id: 'session-1', deriveMessages: () => [{ role: 'user', content: [{ type: 'file', attachment: { ...ref, mediaType: 'audio/wav' } }] }] }
  await assert.rejects(tools.registered.get(AUDIO_TRANSCRIBE_TOOL).execute({ attachment_id: ref.attachmentId }, mockExec({ session })), /语音能力未启用/)
  assert.equal(fetchImpl.calls.length, 0, '读完输入后闸门关闭不发请求')
})

test('ASR data URI 默认 64MiB 上限，超限读入前拒绝', async t => {
  const { tools, fetchImpl } = await harness(t, { handlers: [{ match: /\/asr$/, respond: () => jsonResponse({ text: 'x' }) }] })
  const bigRef = { attachmentId: 'sha256:' + 'd'.repeat(64), bytes: 64 * 1024 * 1024 + 1, mediaType: 'audio/wav', name: 'big.wav' }
  const session = { id: 'session-1', deriveMessages: () => [{ role: 'user', content: [{ type: 'file', attachment: bigRef }] }] }
  await assert.rejects(tools.registered.get(AUDIO_TRANSCRIBE_TOOL).execute({ attachment_id: bigRef.attachmentId }, mockExec({ session })), /字节上限/)
  assert.equal(fetchImpl.calls.length, 0)
})

test('恢复 scope 不匹配不改 task，恢复原 Key 后不空 id 轮询', async t => {
  let scope = 'scope-a'
  const provider = fixtureProvider({ resolveContexts: async () => [{ id: scope, key: 'sk' }] })
  provider.video.foregroundMs = 40
  provider.video.pollIntervalMs = 5
  const handlers = [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse({ status: 'running' }) },
  ]
  const { tools, taskStore, fetchImpl } = await harness(t, { provider, handlers })
  const created = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  scope = 'scope-b'
  const mismatch = await tools.registered.get(VIDEO_TASK_STATUS_TOOL).execute({ task_id: created.taskId }, mockExec())
  assert.equal(mismatch.state, 'interrupted')
  assert.equal((await taskStore.findById(created.taskId)).state, 'running', 'scope 不匹配不把 task 改成 interrupted')
  assert.ok(!fetchImpl.calls.some(c => /\/video\/undefined/.test(c.url)), '绝不空 id 轮询')
  scope = 'scope-a'
  const restored = await tools.registered.get(VIDEO_TASK_STATUS_TOOL).execute({ task_id: created.taskId }, mockExec())
  assert.equal(restored.state, 'running', '恢复原 Key 继续查询')
  assert.ok(!fetchImpl.calls.some(c => /\/video\/undefined/.test(c.url)))
})

test('POST 前确定性参数错误（seed:-3）→ 0 POST、task failed、不占活跃槽', async t => {
  const provider = fixtureProvider()
  provider.video.submit = args => { if (args.seed < 0) { const e = new Error('seed invalid'); e.upstreamCode = 'InvalidParameter.Seed'; throw e } return { url: 'https://api.fixture.example/video', init: { method: 'POST', body: '{}' } } }
  const { tools, fetchImpl, taskStore } = await harness(t, { provider })
  const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫', seed: -3 }, mockExec())
  assert.equal(value.state, 'failed')
  assert.equal(fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length, 0, '确定性错误不 POST')
  const task = await taskStore.findById(value.taskId)
  assert.equal(task.state, 'failed', '不遗留 submitting 占活跃槽')
  assert.equal(task.errorCode, 'InvalidParameter.Seed')
})

test('POST 前撤权 / 换 Key → task failed，不遗留 submitting', async t => {
  let calls = 0
  const revoked = fixtureProvider({ isEnabled: () => { calls += 1; return calls <= 1 } })
  const h1 = await harness(t, { provider: revoked })
  const v1 = await h1.tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.equal(v1.state, 'failed')
  assert.equal((await h1.taskStore.findById(v1.taskId)).state, 'failed')
  assert.equal(h1.fetchImpl.calls.filter(c => /\/video$/.test(c.url)).length, 0)
  const keyChanged = fixtureProvider()
  // 选渠道（call 1）返回 scope-a；提交前复核（call 2）已换 Key 返回 scope-b。须在注册冻结前覆盖。
  let rcalls = 0
  keyChanged.resolveContexts = async () => { rcalls += 1; return [{ id: rcalls <= 1 ? 'scope-a' : 'scope-b', key: 'sk' }] }
  const h2 = await harness(t, { provider: keyChanged })
  const v2 = await h2.tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.equal(v2.state, 'failed')
  assert.equal((await h2.taskStore.findById(v2.taskId)).state, 'failed', '换 Key 不遗留 submitting')
})

test('audio_generate 关闸发生在 resolveContexts 期间 → 不发请求', async t => {
  let calls = 0
  const provider = fixtureProvider({ isEnabled: () => { calls += 1; return calls <= 2 } })
  provider.resolveContexts = async () => { await new Promise(r => setTimeout(r, 10)); return [{ id: 'scope-a', key: 'sk' }] }
  const { tools, fetchImpl } = await harness(t, { provider, handlers: [{ match: /\/tts$/, respond: () => jsonResponse({ audio: 'x' }) }] })
  await assert.rejects(tools.registered.get(AUDIO_GENERATE_TOOL).execute({ text: 'hi' }, mockExec()), /语音能力未启用/)
  assert.equal(fetchImpl.calls.length, 0, 'resolveContexts 期间关闸不发请求')
})
