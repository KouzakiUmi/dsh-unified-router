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

/**
 * 「取消只停本地等待」的确定性触发：等创建请求已受理、前台已进入轮询之后再取消。
 * 不用定时器猜时序 —— 取消若早于提交回执，执行器会（正确地）把结果判成 submission-unknown。
 */
function abortOnFirstPoll() {
  const controller = new AbortController()
  const polled = Promise.withResolvers()
  return {
    signal: controller.signal,
    poll: () => { polled.resolve(); return jsonResponse({ status: 'running' }) },
    async abort() { await polled.promise; controller.abort() },
  }
}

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
  const cancel = abortOnFirstPoll()
  const handlers = [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: cancel.poll },
  ]
  const { tools, taskStore } = await harness(t, { provider, handlers })
  const exec = mockExec({ signal: cancel.signal })
  const pending = tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, exec)
  await cancel.abort()
  const value = await pending
  assert.equal(value.state, 'interrupted')
  assert.equal(value.phase, 'poll', '取消发生在轮询阶段')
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

test('ASR 格式白名单由 provider 校验，共享层不预过滤', async t => {
  const provider = fixtureProvider()
  provider.audio.asr.models = [{ id: 'asr-1', formats: ['wav'], languages: ['auto'] }]
  provider.audio.asr.request = () => { throw new Error('模型 asr-1 不支持 mp3 格式。') }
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

// ---- 账号绑定发送器（context.fetch）：订阅渠道的音频 / 视频经固定账号出站，执行器不注入凭据 ----

/** 记录发送器收到的请求，再转给按 URL 路由的替身。 */
function accountSender(handlers) {
  const routed = mockFetch(handlers)
  const sent = []
  const fetch = async (url, init) => { sent.push({ url, init }); return routed(url, init) }
  return { fetch, sent, routed }
}
const sentMethods = sent => sent.map(call => `${call.init.method} ${new URL(call.url).pathname}`)

test('context.fetch：视频提交与轮询都经账号发送器；执行器不注入凭据并强制非凭据默认；结果下载不带账号身份', async t => {
  const sender = accountSender(videoHandlers)
  const provider = fixtureProvider({ resolveContexts: async () => [{ id: 'acct-1', fetch: sender.fetch }] })
  const { tools, fetchImpl, taskStore } = await harness(t, { provider })
  const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.equal(value.state, 'done')
  assert.deepEqual(sentMethods(sender.sent), ['POST /video', 'GET /video/remote-1'], '提交与每次轮询都走账号发送器')
  for (const { init } of sender.sent) {
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    assert.ok(init.signal instanceof AbortSignal, '调用方 signal 透传给发送器')
    assert.equal(init.headers.authorization, undefined, '账号身份由发送器内部绑定，执行器不拼 Bearer')
    assert.equal(init.headers.cookie, undefined)
  }
  // 幂等键仍由执行器按 idempotency 声明放置（与鉴权方式无关）。
  assert.match(sender.sent[0].init.headers['x-idempotency-key'], /^[0-9a-f-]{36}$/)
  assert.equal(sender.sent[0].init.body, JSON.stringify({ prompt: '猫', model: 'vid-1' }), '请求体原样交给发送器')
  // 结果下载必须无凭据：走执行器的下载 fetch，不经账号发送器。
  assert.deepEqual(fetchImpl.calls.map(call => new URL(call.url).hostname), ['cdn.fixture.example'])
  assert.equal(fetchImpl.calls[0].init.headers.authorization, undefined)
  const stored = await taskStore.findById(value.taskId)
  assert.equal(stored.credentialScope, 'acct-1', '任务记录按账号作用域落盘')
  assert.ok(!JSON.stringify(stored).includes('fetch'), '发送器不落盘')
})

test('context.fetch：规格声明的 POST + body 轮询原样交给发送器（不被改写成 GET，也不追加幂等键）', async t => {
  const sender = accountSender([videoHandlers[0],
    { match: /api\.fixture\.example\/video\/poll/, respond: () => jsonResponse({ status: 'succeeded', url: 'https://cdn.fixture.example/out.mp4' }) },
    videoHandlers[2]])
  const provider = fixtureProvider({ resolveContexts: async () => [{ id: 'acct-1', fetch: sender.fetch }] })
  provider.video.poll = (remoteTaskId, context) => ({ url: 'https://api.fixture.example/video/poll', init: { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-account': context.id }, body: JSON.stringify({ task_id: remoteTaskId }) } })
  const { tools } = await harness(t, { provider })
  const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.equal(value.state, 'done')
  const poll = sender.sent.find(call => call.url.endsWith('/video/poll'))
  assert.ok(poll, '轮询经发送器')
  assert.equal(poll.init.method, 'POST')
  assert.equal(poll.init.body, JSON.stringify({ task_id: 'remote-1' }))
  assert.equal(poll.init.headers['x-account'], 'acct-1', '规格可读取上下文构造自己的头')
  assert.equal(poll.init.headers['x-idempotency-key'], undefined, '幂等键只放在创建请求上')
})

test('context.fetch：video_task_status 恢复仍用账号发送器；账号移除后 interrupted(auth-changed) 且不再出站', async t => {
  const sender = accountSender([
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse({ status: 'running' }) },
  ])
  let accounts = [{ id: 'acct-1', fetch: sender.fetch }]
  const provider = fixtureProvider({ resolveContexts: async () => accounts })
  provider.video.foregroundMs = 40
  provider.video.pollIntervalMs = 5
  const { tools } = await harness(t, { provider })
  const created = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.ok(['pending', 'running'].includes(created.state), '任务在途')
  assert.deepEqual(sentMethods(sender.sent).slice(0, 2), ['POST /video', 'GET /video/remote-1'], '创建请求与前台轮询都经发送器')
  assert.ok(sentMethods(sender.sent).every((method, index) => index === 0 ? method === 'POST /video' : method === 'GET /video/remote-1'))
  const before = sender.sent.length
  const status = tools.registered.get(VIDEO_TASK_STATUS_TOOL)
  assert.equal((await status.execute({ task_id: created.taskId }, mockExec())).state, 'running')
  assert.equal(sender.sent.length, before + 1, '恢复查询同样经账号发送器')
  accounts = [] // 账号被删除 / 停用
  const value = await status.execute({ task_id: created.taskId }, mockExec())
  assert.equal(value.state, 'interrupted')
  assert.equal(value.phase, 'auth-changed')
  assert.equal(sender.sent.length, before + 1, '凭据作用域不可用时绝不用别的身份出站')
  assert.equal(status.output.presentationMeta({}, value).phase, 'auth-changed')
})

test('context.fetch：创建请求出站后 401 → failed（明确拒绝）不重发；网络错误 → submission-unknown 不重发', async t => {
  for (const [respond, expected] of [
    [() => new Response('unauthorized', { status: 401 }), 'failed'],
    [() => { throw new Error('connection reset') }, 'submission-unknown'],
  ]) {
    const sender = accountSender([{ match: /api\.fixture\.example\/video$/, respond }])
    const provider = fixtureProvider({ resolveContexts: async () => [{ id: 'acct-1', fetch: sender.fetch }] })
    const { tools } = await harness(t, { provider })
    const exec = mockExec()
    const first = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, exec)
    assert.equal(first.state, expected)
    const second = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, exec)
    assert.equal(second.state, expected)
    assert.equal(sender.sent.length, 1, '创建请求出站后结果不明或被拒，都不自动重发')
  }
})

test('context.fetch：音频合成经账号发送器，执行器不拼 Bearer；语音闸门关闭时发送器零出站', async t => {
  const sender = accountSender([{ match: /\/tts$/, respond: () => jsonResponse({ audio: 'ID3fake' }) }])
  let enabled = true
  const provider = fixtureProvider({ resolveContexts: async () => [{ id: 'acct-1', fetch: sender.fetch }], isEnabled: () => enabled })
  const { tools, fetchImpl } = await harness(t, { provider })
  const value = await tools.registered.get(AUDIO_GENERATE_TOOL).execute({ text: '你好' }, mockExec())
  assert.equal(value.operation, 'generate')
  assert.deepEqual(sentMethods(sender.sent), ['POST /tts'])
  assert.equal(sender.sent[0].init.headers.authorization, undefined)
  assert.equal(sender.sent[0].init.redirect, 'error')
  assert.equal(sender.sent[0].init.credentials, 'omit')
  assert.equal(fetchImpl.calls.length, 0)
  enabled = false
  await assert.rejects(tools.registered.get(AUDIO_GENERATE_TOOL).execute({ text: '你好' }, mockExec()), /没有可用的语音渠道/)
  assert.equal(sender.sent.length, 1, '闸门关闭后发送器不再出站')
})

test('context.key 分支不变：仍由执行器加 Bearer，非凭据默认保留', async t => {
  const { tools, fetchImpl } = await harness(t)
  await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  const post = fetchImpl.calls.find(c => /\/video$/.test(c.url))
  assert.equal(post.init.headers.authorization, 'Bearer sk-test')
  assert.equal(post.init.redirect, 'error')
  assert.equal(post.init.credentials, 'omit')
})

// ---- 中断阶段与错误码透出（界面据此给出结构化的中断提示） ----

test('video_generate 输出与 presentationMeta 透出 phase（仅 interrupted）与 errorCode；输出 schema 已登记', async t => {
  const handlers = [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse({ status: 'succeeded', error: { code: 'MissingVideoUrl' } }) },
  ]
  const { tools } = await harness(t, { handlers })
  const generate = tools.registered.get(VIDEO_GENERATE_TOOL)
  const value = await generate.execute({ prompt: '猫' }, mockExec())
  assert.equal(value.state, 'interrupted')
  assert.equal(value.phase, 'download')
  assert.equal(value.errorCode, 'MissingVideoUrl')
  lossless(value)
  const meta = generate.output.presentationMeta({}, value)
  assert.equal(meta.phase, 'download')
  assert.equal(meta.errorCode, 'MissingVideoUrl')
  // additionalProperties:false 下不登记可选字段会让整条结果作废。
  const { properties } = generate.output.schema
  assert.deepEqual(properties.phase.enum, ['poll', 'download', 'auth-changed'])
  assert.equal(properties.phase.required, undefined)
  assert.equal(properties.errorCode.type, 'string')
  assert.equal(properties.errorCode.required, undefined)
  const listed = await tools.registered.get(VIDEO_TASK_STATUS_TOOL).execute({}, mockExec())
  assert.equal(listed.tasks[0].phase, 'download')
  assert.equal(listed.tasks[0].errorCode, 'MissingVideoUrl')
  // 终态任务经 video_task_status 查询同样带阶段与错误码。
  const single = await tools.registered.get(VIDEO_TASK_STATUS_TOOL).execute({ task_id: value.taskId }, mockExec())
  assert.equal(single.phase, 'download')
  assert.equal(single.errorCode, 'MissingVideoUrl')
})

test('恢复后不透出残留的中断阶段；终态拒绝仍带 errorCode 且不带 phase', async t => {
  const provider = fixtureProvider()
  provider.video.foregroundMs = 40
  provider.video.pollIntervalMs = 5
  let rejectCreates = false
  const { tools, taskStore } = await harness(t, { provider, handlers: [
    { match: /api\.fixture\.example\/video$/, respond: () => (rejectCreates ? new Response('bad', { status: 400 }) : jsonResponse({ task_id: 'remote-1', status: 'pending' })) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse({ status: 'running' }) },
  ] })
  const status = tools.registered.get(VIDEO_TASK_STATUS_TOOL)
  const created = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  const task = await taskStore.findById(created.taskId)
  // 曾被中断的记录：phase 残留在任务文件里，随后恢复为 running。
  await taskStore.update(task.provider, task.credentialScope, task.id, { state: 'interrupted', phase: 'poll' }, { expectedRevision: task.revision })
  const resumed = await status.execute({ task_id: created.taskId }, mockExec())
  assert.equal(resumed.state, 'running')
  assert.equal(Object.hasOwn(resumed, 'phase'), false, '恢复成 running 后不透出旧的中断阶段')
  assert.equal(Object.hasOwn(status.output.presentationMeta({}, resumed), 'phase'), false)

  // 终态拒绝：failed 不是中断，不带 phase，但保留确定性的错误码。
  rejectCreates = true
  const failed = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '狗' }, mockExec({ rootCallId: 'root-2' }))
  assert.equal(failed.state, 'failed')
  assert.equal(failed.errorCode, 'rejected')
  assert.equal(Object.hasOwn(failed, 'phase'), false)
  assert.equal(failed.taskId !== created.taskId, true)
})

test('输出投影自带防线：词表外的阶段与超长错误码不透出（记录被绕过存储写入时也不让整条结果作废）', async t => {
  const provider = fixtureProvider()
  provider.video.foregroundMs = 40
  provider.video.pollIntervalMs = 5
  const { tools, taskStore } = await harness(t, { provider, handlers: [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    // 429 = 退避：查询原样返回当前记录，不做状态推进。
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => new Response('slow down', { status: 429 }) },
  ] })
  const status = tools.registered.get(VIDEO_TASK_STATUS_TOOL)
  const created = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  const realFindById = taskStore.findById.bind(taskStore)
  taskStore.findById = async id => ({ ...await realFindById(id), state: 'interrupted', phase: 'not-a-phase', errorCode: 'x'.repeat(200) })
  const odd = await status.execute({ task_id: created.taskId }, mockExec())
  assert.equal(odd.state, 'interrupted', '退避时原样返回当前记录')
  assert.equal(Object.hasOwn(odd, 'phase'), false, '词表外的阶段不透出')
  assert.equal(Object.hasOwn(odd, 'errorCode'), false, '超长错误码不透出')
  const meta = status.output.presentationMeta({}, odd)
  assert.equal(Object.hasOwn(meta, 'phase'), false)
  assert.equal(Object.hasOwn(meta, 'errorCode'), false)
  lossless(odd)
})

test('取消 → interrupted(poll) 不带错误码；轮询网络错误 → interrupted(poll, poll-network)', async t => {
  const provider = fixtureProvider()
  provider.video.foregroundMs = 5000
  provider.video.pollIntervalMs = 5
  const cancel = abortOnFirstPoll()
  const { tools } = await harness(t, { provider, handlers: [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: cancel.poll },
  ] })
  const pending = tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec({ signal: cancel.signal }))
  await cancel.abort()
  const cancelled = await pending
  assert.equal(cancelled.state, 'interrupted')
  assert.equal(cancelled.phase, 'poll')
  assert.equal(Object.hasOwn(cancelled, 'errorCode'), false)
  assert.match(cancelled.message, /video_task_status/)

  const broken = fixtureProvider()
  broken.video.foregroundMs = 5000
  broken.video.pollIntervalMs = 5
  const h2 = await harness(t, { provider: broken, handlers: [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => { throw new Error('socket hang up') } },
  ] })
  const value = await h2.tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.equal(value.state, 'interrupted')
  assert.equal(value.phase, 'poll')
  assert.equal(value.errorCode, 'poll-network')
})

test('usage 在首次回执时落盘：之后的查询不再带 usage 也不丢失', async t => {
  let polls = 0
  const provider = fixtureProvider()
  provider.video.foregroundMs = 40
  provider.video.pollIntervalMs = 5
  const { tools, taskStore } = await harness(t, { provider, handlers: [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse(polls++ === 0 ? { status: 'running', usage: { credits: 12 } } : { status: 'running' }) },
  ] })
  const created = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.deepEqual(created.usage, { credits: 12 })
  const later = await tools.registered.get(VIDEO_TASK_STATUS_TOOL).execute({ task_id: created.taskId }, mockExec())
  assert.deepEqual(later.usage, { credits: 12 }, '重复查询不带 usage 时保留已落盘的回执')
  assert.deepEqual((await taskStore.findById(created.taskId)).usage, { credits: 12 })
})

test('下载中断后重查：completed 回执不再带 usage 时，已落盘的 usage 不被 downloading 补丁抹掉', async t => {
  const provider = fixtureProvider()
  provider.video.foregroundMs = 5000
  provider.video.pollIntervalMs = 1
  const downloads = []
  const handlers = [
    { match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) },
    // 只有第一次查到 completed 时带 usage（上游的实测行为）。
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse(downloads.length === 0
      ? { status: 'succeeded', url: 'https://cdn.fixture.example/out.mp4', usage: { credits: 12, durationSeconds: 5 } }
      : { status: 'succeeded', url: 'https://cdn.fixture.example/out.mp4' }) },
    { match: /cdn\.fixture\.example/, respond: () => {
      // 前台阶段的每次下载都过期（重查达上限 → 下载中断）；恢复后的下载才成功。
      downloads.push(1)
      return downloads.length <= 4 ? new Response('gone', { status: 410 }) : new Response(mp4Bytes(), { status: 200 })
    } },
  ]
  const { tools, taskStore } = await harness(t, { provider, handlers })
  const created = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
  assert.equal(created.state, 'interrupted', '首次下载持续失败 → 下载中断')
  assert.equal(created.phase, 'download')
  assert.equal(created.errorCode, 'download-expired', '中断时透出错误码')
  assert.deepEqual(created.usage, { credits: 12, durationSeconds: 5 }, '首次 completed 的回执已落盘')
  const redownloaded = downloads.length
  const status = tools.registered.get(VIDEO_TASK_STATUS_TOOL)
  const resumed = await status.execute({ task_id: created.taskId }, mockExec())
  assert.ok(downloads.length > redownloaded, '经 video_task_status 恢复下载')
  assert.equal(resumed.state, 'done')
  assert.deepEqual(resumed.usage, { credits: 12, durationSeconds: 5 }, '不带 usage 的重复回执不抹掉已落盘的回执')
  assert.deepEqual((await taskStore.findById(created.taskId)).usage, { credits: 12, durationSeconds: 5 })
  assert.deepEqual(resumed.video.durationSeconds, 5)
  // 任务记录按合并语义更新：恢复成 done 后旧的 errorCode 仍留在文件里，但不得跟着成功结果出门。
  assert.equal((await taskStore.findById(created.taskId)).errorCode, 'download-expired')
  assert.equal(Object.hasOwn(resumed, 'errorCode'), false, 'done 不透出历史错误码')
  assert.equal(Object.hasOwn(status.output.presentationMeta({}, resumed), 'errorCode'), false)
  assert.equal(Object.hasOwn(resumed, 'phase'), false)
})

test('发送器在出站前拒绝（notSent）→ failed（未提交，可重试），不记成结果不明', async t => {
  for (const [thrown, expectedCode] of [
    [() => { const error = new Error('账号已停用'); error.notSent = true; error.code = 'auth-changed'; throw error }, 'auth-changed'],
    [() => { const error = new Error('账号已删除'); error.notSent = true; throw error }, 'auth-changed'],
  ]) {
    const sender = accountSender([{ match: /api\.fixture\.example\/video$/, respond: () => jsonResponse({ task_id: 'remote-1', status: 'pending' }) }])
    // 出站前拒绝：发送器根本不把请求转给网络替身。
    const rejectBeforeSend = async () => thrown()
    const provider = fixtureProvider({ resolveContexts: async () => [{ id: 'acct-1', fetch: rejectBeforeSend }] })
    const { tools, taskStore, intentStore } = await harness(t, { provider })
    const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
    assert.equal(value.state, 'failed', '未出站 = 未提交，不得记成 submission-unknown')
    assert.equal(value.errorCode, expectedCode)
    assert.equal(Object.hasOwn(value, 'phase'), false)
    assert.ok(!JSON.stringify(value).includes('结果不明'), '不得提示「可能已扣费、不要重发」')
    assert.equal((await taskStore.findById(value.taskId)).state, 'failed', '不遗留 submitting 占活跃槽')
    assert.equal((await intentStore.read('fixture', 'session-1', 'root-1')).state, 'failed')
    assert.equal(sender.sent.length, 0)
  }
})

test('鉴权方式二选一：上下文同时带 key 与账号发送器时只走发送器，不注入 Bearer', async t => {
  const sender = accountSender(videoHandlers)
  const provider = fixtureProvider({ resolveContexts: async () => [{ id: 'acct-1', key: 'sk-must-not-leak', fetch: sender.fetch }] })
  const { tools } = await harness(t, { provider })
 const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec())
 assert.equal(value.state, 'done')
 assert.ok(sender.sent.length >= 2, '提交与轮询都经发送器')
 for (const { init } of sender.sent) {
   assert.equal(init.headers.authorization, undefined, '发送器分支不拼 Bearer（Key 不得混进账号请求）')
   assert.ok(!JSON.stringify(init).includes('sk-must-not-leak'), 'Key 不进入发送器收到的请求')
 }
 // 只有 key、没有发送器：仍由执行器加 Bearer（legacy 行为不变）。
 const keyOnly = fixtureProvider()
 const h2 = await harness(t, { provider: keyOnly })
 await h2.tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '猫' }, mockExec({ rootCallId: 'root-9' }))
 const post = h2.fetchImpl.calls.find(c => /\/video$/.test(c.url))
 assert.equal(post.init.headers.authorization, 'Bearer sk-test')})

test('任务列表与单任务查询共用同一规则：中断 / 失败带阶段与错误码，恢复后的任务不带历史值', async t => {
  let rejectCreates = false
  const provider = fixtureProvider()
  provider.video.foregroundMs = 40
  provider.video.pollIntervalMs = 5
  const { tools, taskStore } = await harness(t, { provider, handlers: [
    { match: /api\.fixture\.example\/video$/, respond: () => (rejectCreates ? new Response('bad', { status: 400 }) : jsonResponse({ task_id: 'remote-1', status: 'pending' })) },
    { match: /api\.fixture\.example\/video\/remote-1/, respond: () => jsonResponse({ status: 'running' }) },
  ] })
  const generate = tools.registered.get(VIDEO_GENERATE_TOOL)
  const status = tools.registered.get(VIDEO_TASK_STATUS_TOOL)
  const listed = async taskId => (await status.execute({}, mockExec())).tasks.find(row => row.taskId === taskId)
  const first = await generate.execute({ prompt: '猫' }, mockExec())
  const task = await taskStore.findById(first.taskId)
  await taskStore.update(task.provider, task.credentialScope, task.id, { state: 'interrupted', phase: 'download', errorCode: 'download-expired' },
    { expectedRevision: task.revision })
  // 中断：列表与单任务查询都带阶段与错误码。
  const interrupted = await listed(first.taskId)
  assert.equal(interrupted.state, 'interrupted')
  assert.equal(interrupted.phase, 'download')
  assert.equal(interrupted.errorCode, 'download-expired')
  // 单任务查询对「下载中断」会直接恢复下载：推进后同样不再带历史值。
  const single = await status.execute({ task_id: first.taskId }, mockExec())
  assert.equal(single.state, 'running', '恢复查询推进了任务')
  // 恢复成 running：记录里旧的 errorCode / phase 仍在，列表与单任务查询都不再带。
  assert.equal((await taskStore.findById(first.taskId)).errorCode, 'download-expired')
  const resumed = await listed(first.taskId)
  assert.equal(resumed.state, 'running')
  assert.equal(Object.hasOwn(resumed, 'phase'), false, '列表不带历史中断阶段')
  assert.equal(Object.hasOwn(resumed, 'errorCode'), false, '列表不带历史错误码')
  assert.equal(Object.hasOwn(await status.execute({ task_id: first.taskId }, mockExec()), 'errorCode'), false)
  // 失败任务：列表带错误码、不带阶段（failed 不是中断）。
  rejectCreates = true
  const failed = await generate.execute({ prompt: '狗' }, mockExec({ rootCallId: 'root-2' }))
  assert.equal(failed.state, 'failed')
  const failedRow = await listed(failed.taskId)
  assert.equal(failedRow.state, 'failed')
  assert.equal(failedRow.errorCode, 'rejected')
  assert.equal(Object.hasOwn(failedRow, 'phase'), false)
  // 列表投影自带防线：绕过存储写入的词表外阶段与超长错误码不透出（避免整条结果作废）。
  const realList = taskStore.listAllSession.bind(taskStore)
  const stored = (await realList('session-1', 20)).find(row => row.id === first.taskId)
  taskStore.listAllSession = async () => [{ ...stored, state: 'interrupted', phase: 'not-a-phase', errorCode: 'x'.repeat(200) }]
  const odd = await listed(first.taskId)
  assert.equal(Object.hasOwn(odd, 'phase'), false)
  assert.equal(Object.hasOwn(odd, 'errorCode'), false)
  lossless(odd)
})
