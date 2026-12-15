import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apikeyProvider } from '../lib/apikey-providers.js'
import { createApiKeyManager } from '../lib/apikey-channel.js'
import { createUnisoundSpeechProvider, registerUnisoundTools, unisoundToolSpecs } from '../lib/unisound-tools.js'
import { createMediaProvider as bailianMedia, BAILIAN_ASR_MODELS, BAILIAN_MEDIA_ROWS, BAILIAN_RESULT_HOSTS, BAILIAN_TTS_MODELS, BAILIAN_VIDEO_MODELS } from '../lib/media-providers/bailian.js'
import { createMediaProvider as agnesMedia, AGNES_MEDIA_ROWS, AGNES_VIDEO_MODELS } from '../lib/media-providers/agnes.js'
import { createMediaProvider as stepfunMedia, STEP_ASR_MODELS, STEP_MEDIA_ROWS, STEP_TTS_MODELS } from '../lib/media-providers/stepfun.js'
import { createMediaProvider as unisoundMedia } from '../lib/media-providers/unisound.js'
import { audioInputOf, mediaHttpsUrl, publicHttpsUrl, redactText, resolveMediaModels, safeCode, sniffAudioFormat, urlAudioFormat } from '../lib/media-providers/shared.js'
import { __resetMediaProviders, listMediaProviders, listUsableMediaProviders, pickMediaProvider, registerMediaProvider } from '../lib/media-registry.js'
import { createMediaBindings } from '../lib/media-bindings.js'
import { createMediaIntentStore } from '../lib/media-intent-store.js'
import { createMediaTaskStore } from '../lib/media-task-store.js'
import { createMediaSpeechController } from '../lib/media-speech.js'
import { AUDIO_GENERATE_TOOL, AUDIO_TRANSCRIBE_TOOL, VIDEO_GENERATE_TOOL, registerMediaTools } from '../lib/media-tools.js'
import { mockAttachments, mockExec, mockFetch, mockSession, mockTools, jsonResponse } from './media-fixtures.mjs'

// 渠道媒体规格（设计 §6.2）：目录分流、请求构造、状态与响应解析、下载白名单、宿主语音 provider，
// 以及经共享执行器的离线串联。全部用官方文档给出的请求 / 响应形状做离线夹具，不访问网络、不调用付费接口。
// 运行时模块（注册表 / 执行器 / 语音控制器）静态导入：缺模块必须直接报错，不允许跳过。

const KEY = 'sk-sp-SECRET-0123456789'
const LIB = pathToFileURL(resolve('lib/apikey-providers.js'))
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WAVEfmt ')])
const MP3 = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00])
const OPUS = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('OpusHead'), Buffer.alloc(8)])
const OGG = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.alloc(20)])
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypM4A '), Buffer.alloc(12)])
const AAC = Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x00, 0x00, 0x00, 0x00])
const FLAC = Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(8)])
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('ftypisom'), Buffer.alloc(8)])

const deps = (enabled = true, { video = true } = {}) => ({
  resolveContexts: async () => (enabled ? [{ id: 'key-scope', key: KEY }] : []),
  isEnabled: modality => enabled && (modality !== 'video' || video),
})
const catalog = (source, models) => async () => ({ models, source, error: false })
const rowsOf = (mount, ...ids) => mount.filter(row => ids.includes(row.id))
const build = async (factory, options = {}, injected = deps()) => factory({ ...injected, ...options })
const bailian = (options) => build(bailianMedia, options)
const agnes = (options) => build(agnesMedia, options)
const stepfun = (options) => build(stepfunMedia, options)
const row = (models, id) => models.find(model => model.id === id)
const bodyOf = request => JSON.parse(request.init.body)
const lossless = value => assert.deepEqual(value, JSON.parse(JSON.stringify(value)), '输出必须是 lossless JSON（不得有 undefined 值的键）')
const idsOf = models => models.map(model => model.id)
// 静态 import 的模块缺席时上面的 import 就会失败；这里再断言一次关键导出存在。
for (const [name, module] of Object.entries({ 'media-registry': { listMediaProviders, pickMediaProvider, registerMediaProvider }, 'media-bindings': { createMediaBindings }, 'media-speech': { createMediaSpeechController }, 'media-tools': { registerMediaTools } })) {
  for (const [exported, value] of Object.entries(module)) assert.equal(typeof value, 'function', `${name}.${exported} 缺失：运行时模块未就绪`)
}
async function tempDir(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media-providers-')))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

// 云知声假上游：覆盖语音合成与语音转写两条链路，记录每一次请求（含请求体）供断言。
function unisoundFetch({ tts = Buffer.from([1, 2, 3]), voices, asrText = '你好 世界', asrDuration = 12, download, onRequest } = {}) {
  const requests = []
  const impl = async (url, init = {}) => {
    const u = String(url)
    requests.push({ url: u, method: init.method ?? 'GET', headers: init.headers, body: init.body })
    // 每个请求发出后的回调：用来模拟「请求在途时闸被关闭」。
    onRequest?.(u, init)
    const json = value => Response.json(value)
    if (u.endsWith('/v1/audio/voices/query')) {
      return voices ? voices() : json({ base_resp: { status_code: 0 }, system_voice: [{ voice_id: 'sys-1', name: '系统音色' }], voice_cloning: [{ voice_id: 'clone-1' }] })
    }
    if (u.endsWith('/v1/files/upload')) return json({ base_resp: { status_code: 0 }, file_id: 42 })
    if (u.endsWith('/v1/audio/asr/tasks') && init.method === 'POST') return json({ base_resp: { status_code: 0 }, task_id: 't-asr' })
    if (u.includes('/v1/audio/asr/tasks/')) return json({ base_resp: { status_code: 0 }, status: 'success', duration: asrDuration, results: [{ text: asrText }] })
    if (u.endsWith('/v1/audio/speech/tasks') && init.method === 'POST') return json({ base_resp: { status_code: 0 }, task_id: 'tts-1', usage_characters: 4 })
    if (u.includes('/v1/audio/speech/tasks?')) return json({ base_resp: { status_code: 0 }, status: 'success', file_id: 77 })
    if (u.includes('/v1/files/retrieve_content')) return download ? download() : new Response(tts)
    return json({ base_resp: { status_code: 0 } })
  }
  return { impl, requests }
}
const postsTo = (wf, pattern) => wf.requests.filter(r => pattern.test(r.url) && r.method === 'POST')

/* ------------------------------ 挂载与目录分流 ------------------------------ */

test('挂载：四个渠道规格声明 media；模块可按 spec.media 加载并返回 §6.2 的 entry', async () => {
  const expected = {
    agnes: { modalities: { video: true }, rows: AGNES_MEDIA_ROWS },
    bailian: { modalities: { audio: true, video: true }, rows: BAILIAN_MEDIA_ROWS },
    stepfun: { modalities: { audio: true }, rows: STEP_MEDIA_ROWS },
  }
  for (const [id, want] of Object.entries(expected)) {
    const spec = apikeyProvider(id)
    assert.equal(typeof spec.media.parseCatalog, 'function', `${id} 缺 media.parseCatalog`)
    assert.deepEqual(spec.media.fallback, want.rows, `${id} 的兜底行与规格模块是同一份`)
    // 与管理器同一条路径：从 lib/apikey-providers.js 的位置解析模块，再取 register 同名导出。
    const module = await import(new URL(spec.media.module, LIB).href)
    const injected = deps()
    const entry = await module[spec.media.register](injected)
    assert.equal(entry.id, id)
    assert.equal(entry.title, spec.title)
    assert.deepEqual({ ...entry.modalities }, want.modalities)
    assert.equal(entry.resolveContexts, injected.resolveContexts)
    assert.equal(Object.isFrozen(entry), true)
    // 缺注入即拒绝，不生成没有鉴权来源的付费候选。
    await assert.rejects(() => module[spec.media.register]({}), /声明无效/)
  }
  // 云知声的音频仍走旧六工具：媒体挂载只提供宿主语音（speech），没有目录可分流。
  const unisound = apikeyProvider('unisound')
  assert.deepEqual({ ...unisound.media }, { module: './media-providers/unisound.js', register: 'createMediaProvider' })
  const speechModule = await import(new URL(unisound.media.module, LIB).href)
  const speechEntry = await speechModule[unisound.media.register]({ ...deps(), isToolsEnabled: () => true, outputDir: tmpdir(), fetchImpl: unisoundFetch().impl })
  assert.deepEqual({ ...speechEntry.modalities }, { audio: true })
  assert.equal(speechEntry.audio, undefined)
  assert.equal(speechEntry.video, undefined)
  assert.equal(typeof speechEntry.speech?.tts?.synthesize, 'function')
  assert.equal(typeof speechEntry.speech?.asr?.transcribe, 'function')
  // 千帆没有媒体权益证据：不声明 media 挂载。
  assert.equal(apikeyProvider('qianfan').media, undefined)
})

test('目录分流：同一次 /models 响应里只挑出本规格已实现的媒体行，聊天行与未实现模型不产出', () => {
  const bailianRows = apikeyProvider('bailian').media.parseCatalog({ data: [
    { id: 'qwen4-max' }, { id: 'wan3.0-video' }, { id: 'happyhorse-1.1-i2v' }, { id: 'qwen-audio-3.0-tts-plus' },
    { id: 'wan2.7-image' }, { id: 'happywan' }, { id: 'happywan' }, { id: 'qwen-audio-3.0-asr-flash' }, { id: 'qwen-audio-3.0-realtime-plus' }, { id: 'unknown' },
  ] })
  assert.deepEqual(bailianRows.map(row => [row.id, row.modality, row.operation]), [
    ['wan3.0-video', 'video', undefined], ['qwen-audio-3.0-tts-plus', 'audio', 'tts'], ['happywan', 'video', undefined], ['qwen-audio-3.0-asr-flash', 'audio', 'asr'],
  ])
  assert.deepEqual(apikeyProvider('bailian').media.parseCatalog(null), [])
  assert.deepEqual(apikeyProvider('bailian').media.parseCatalog({ data: 'x' }), [])

  assert.deepEqual(apikeyProvider('agnes').media.parseCatalog({ data: [{ id: 'agnes-3.0-flash' }, { id: 'agnes-video-2.5' }, { id: 'agnes-video-2.5-flash' }, { id: 'agnes-image-2.5-flash' }] })
    .map(row => [row.id, row.modality]), [['agnes-video-2.5', 'video']])

  // StepFun 的权威判据是 model_type：类型对不上（或不是已实现的语音模型）就不产出。
  assert.deepEqual(apikeyProvider('stepfun').media.parseCatalog({ data: [
    { id: 'stepaudio-2.5-tts', model_type: '语音合成' }, { id: 'stepaudio-2.5-asr', model_type: '语音识别' }, { id: 'stepaudio-2.5-realtime', model_type: '实时语音' },
    { id: 'stepaudio-2.5-tts', model_type: '大语言模型' }, { id: 'stepaudio-3-asr-max', model_type: '语音识别' }, { id: 'step-3.7-flash', model_type: '大语言模型' },
  ] }).map(row => [row.id, row.modality, row.operation]), [['stepaudio-2.5-tts', 'audio', 'tts'], ['stepaudio-2.5-asr', 'audio', 'asr']])
  // 兜底行与模型表同源：模型表里的每个 id 都有兜底行，不多不少。
  assert.deepEqual(BAILIAN_MEDIA_ROWS.map(row => row.id), [...BAILIAN_VIDEO_MODELS, ...BAILIAN_TTS_MODELS, ...BAILIAN_ASR_MODELS].map(model => model.id))
  assert.deepEqual(AGNES_MEDIA_ROWS.map(row => row.id), idsOf(AGNES_VIDEO_MODELS))
  assert.deepEqual(STEP_MEDIA_ROWS.map(row => row.id), [...STEP_TTS_MODELS, ...STEP_ASR_MODELS].map(model => model.id))
})

test('目录来源裁定：远端 / 缓存只提供目录里有的已核实模型，fallback 才用静态清单', async () => {
  const remote = await bailian({ readMediaCatalog: catalog('remote', rowsOf(BAILIAN_MEDIA_ROWS, 'happywan', 'qwen-audio-3.0-tts-plus')) })
  assert.deepEqual(idsOf(remote.video.models), ['happywan'])
  assert.deepEqual(idsOf(remote.audio.tts.models), ['qwen-audio-3.0-tts-plus'])
  // 目录里没有语音识别模型：本次就没有可用的识别模型，不回落到静态清单。
  assert.deepEqual(remote.audio.asr.models, [])
  // 目录里有的行仍是规格里那份带参数的模型行。
  assert.equal(remote.video.models[0], BAILIAN_VIDEO_MODELS[2])
  assert.ok(Array.isArray(remote.video.models[0].durations))

  const cached = await bailian({ readMediaCatalog: catalog('cached', rowsOf(BAILIAN_MEDIA_ROWS, 'happyhorse-1.1-t2v')) })
  assert.deepEqual(idsOf(cached.video.models), ['happyhorse-1.1-t2v'])
  assert.deepEqual(cached.audio.tts.models, [])
  assert.deepEqual(cached.audio.asr.models, [])

  // 来源是 fallback（远端失败且无缓存）：才使用已核实的静态清单。
  const fallback = await bailian({ readMediaCatalog: catalog('fallback', []) })
  assert.deepEqual(idsOf(fallback.video.models), idsOf(BAILIAN_VIDEO_MODELS))
  assert.deepEqual(idsOf(fallback.audio.tts.models), ['qwen-audio-3.0-tts-plus'])
  assert.deepEqual(idsOf(fallback.audio.asr.models), ['qwen-audio-3.0-asr-flash'])
  // 管理器未提供目录接口、或目录读取抛错：与 fallback 同处理。
  for (const options of [{}, { readMediaCatalog: async () => { throw new Error('catalog boom') } }]) {
    const entry = await bailian(options)
    assert.deepEqual(idsOf(entry.video.models), idsOf(BAILIAN_VIDEO_MODELS))
    assert.deepEqual(idsOf(entry.audio.asr.models), ['qwen-audio-3.0-asr-flash'])
  }
  // 远端目录一个媒体行都没有：所有模态都没有可用模型。
  const empty = await bailian({ readMediaCatalog: catalog('remote', []) })
  assert.deepEqual(empty.video.models, [])
  assert.deepEqual(empty.audio.tts.models, [])
  assert.deepEqual(empty.audio.asr.models, [])
  // 模型被目录裁掉后，请求构造也不认这一行（不能绕过目录直接构造请求）。
  assert.throws(() => empty.video.submit({ model: BAILIAN_VIDEO_MODELS[2], prompt: 'x' }), /模型无效/)
  assert.throws(() => remote.audio.asr.request({ model: BAILIAN_ASR_MODELS[0] }, undefined, { data: WAV.toString('base64') }), /模型无效/)

  assert.deepEqual((await agnes({ readMediaCatalog: catalog('remote', []) })).video.models, [], '目录里没有视频模型时不提供视频')
  assert.deepEqual(idsOf((await agnes({ readMediaCatalog: catalog('fallback', []) })).video.models), ['agnes-video-2.5'])
  const stepRemote = await stepfun({ readMediaCatalog: catalog('remote', rowsOf(STEP_MEDIA_ROWS, 'stepaudio-2.5-tts')) })
  assert.deepEqual(idsOf(stepRemote.audio.tts.models), ['stepaudio-2.5-tts'])
  assert.deepEqual(stepRemote.audio.asr.models, [])
  assert.deepEqual(idsOf((await stepfun()).audio.asr.models), ['stepaudio-2.5-asr'])
})

test('manager：百炼同一次 /models 响应分流媒体行，entry 按远端目录裁定模型，不为媒体再发请求', async t => {
  const dir = await tempDir(t)
  const registered = []
  let fetches = 0
  const spec = apikeyProvider('bailian')
  const credentials = {
    values: new Map([[spec.credentialRef, 'sk-sp-manager']]),
    async resolve(key) { return this.values.has(key) ? { value: this.values.get(key) } : undefined },
    async set(key, value) { this.values.set(key, value) },
    async unset(key) { this.values.delete(key) },
  }
  const manager = createApiKeyManager({ credentials, logger: { warn() {}, error() {}, info() {} }, llm: {}, get(name) { return this[name] } }, spec, {
    stateFile: join(dir, 'state.json'), catalogFile: join(dir, 'catalog.json'), mediaCatalogFile: join(dir, 'media-catalog.json'), modelSettingsFile: join(dir, 'models.json'),
    fetch: async () => { fetches++; return new Response(JSON.stringify({ data: [{ id: 'qwen4-max' }, { id: 'happywan' }, { id: 'qwen-audio-3.0-tts-plus' }, { id: 'happyhorse-1.1-i2v' }] })) },
    modelSettings: { list: async rows => rows, snapshot: async () => ({}), change: async () => [] },
    registerMediaProvider: entry => { registered.push(entry); return () => {} },
    isMediaEnabled: () => true,
  })
  t.after(() => manager.dispose())
  await manager.collectSnapshot()
  assert.equal(fetches, 1, '聊天目录与媒体目录共用同一次响应')
  const media = await manager.readMediaCatalog()
  assert.equal(media.source, 'remote')
  assert.deepEqual(media.models.map(row => [row.id, row.modality, row.operation]), [['happywan', 'video', undefined], ['qwen-audio-3.0-tts-plus', 'audio', 'tts']])
  assert.equal(registered.length, 1)
  assert.equal(registered[0].id, 'bailian')
  // 管理器把同一个 readMediaCatalog 交给规格：entry 据此裁定模型（目录里没有的不提供）。
  const module = await import(new URL(spec.media.module, LIB).href)
  const entry = await module.createMediaProvider({
    resolveContexts: async () => { const context = await manager.resolveMediaContext(); return context ? [context] : [] },
    isEnabled: () => true,
    readMediaCatalog: manager.readMediaCatalog,
  })
  assert.deepEqual(idsOf(entry.video.models), ['happywan'])
  assert.deepEqual(idsOf(entry.audio.tts.models), ['qwen-audio-3.0-tts-plus'])
  assert.deepEqual(entry.audio.asr.models, [])
})

/* -------------------------------- 百炼视频 -------------------------------- */

test('百炼视频：三个模型的提交请求体（异步头、缺省档位、显式参数），请求不含凭据', async () => {
  const { video } = await bailian()
  assert.deepEqual(idsOf(video.models), ['happyhorse-1.1-t2v', 'wan3.0-video', 'happywan'])
  for (const model of video.models) assert.deepEqual([...model.modes], ['text-to-video'], 'P1 只开放文生视频')

  const defaults = video.submit({ model: row(video.models, 'happyhorse-1.1-t2v'), prompt: '  一只猫在阳台晒太阳 ' })
  assert.equal(defaults.url, 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis')
  assert.equal(defaults.init.method, 'POST')
  // 提交必须带异步头（官方要求），否则接口按同步调用处理。
  assert.equal(defaults.init.headers['x-dashscope-async'], 'enable')
  assert.equal(defaults.init.headers['content-type'], 'application/json')
  assert.equal(defaults.init.headers.authorization, undefined, 'Key 由执行器统一加，规格不拼凭据')
  assert.deepEqual(bodyOf(defaults), {
    model: 'happyhorse-1.1-t2v',
    input: { prompt: '一只猫在阳台晒太阳' },
    // 缺省落在 Token Plan 官方接入文档的默认档（720P / 16:9 / 5 秒），不是 API 默认的 1080P。
    parameters: { resolution: '720P', ratio: '16:9', duration: 5 },
  })

  const wan = video.submit({
    model: row(video.models, 'wan3.0-video'), prompt: '城市夜景', resolution: '1080P', ratio: '9:16', duration: 12, audio: false, seed: 7,
  })
  assert.deepEqual(bodyOf(wan), {
    model: 'wan3.0-video', input: { prompt: '城市夜景' },
    parameters: { resolution: '1080P', ratio: '9:16', duration: 12, audio: false, seed: 7 },
  })

  const happywan = video.submit({ model: row(video.models, 'happywan'), prompt: '清晨的南瓜地' })
  // HappyWan：宽高比默认 adaptive，文生视频的 reference_task_type 必须为 auto；audio 缺省不发送（用上游默认）。
  assert.deepEqual(bodyOf(happywan), {
    model: 'happywan', input: { prompt: '清晨的南瓜地' },
    parameters: { resolution: '720P', ratio: 'adaptive', duration: 5, reference_task_type: 'auto' },
  })
  assert.equal(bodyOf(video.submit({ model: row(video.models, 'happywan'), prompt: '清晨的南瓜地', audio: true })).parameters.audio, true)

  // 非法档位在本地拒绝，不会凑出另一个计费档位的请求。
  const horse = row(video.models, 'happyhorse-1.1-t2v')
  for (const bad of [{ resolution: '4K' }, { ratio: 'auto' }, { duration: 99 }, { duration: 2.5 }, { seed: -5 }, { seed: '7' }, { prompt: '' }, { prompt: 'x'.repeat(8001) }]) {
    assert.throws(() => video.submit({ model: horse, prompt: '描述', ...bad }), undefined, JSON.stringify(bad))
  }
  assert.throws(() => video.submit({ model: { id: 'wan3.0-video' }, prompt: '描述' }), /模型无效/, '模型行必须是规格登记的那一份')
  assert.equal(video.idempotency, null, 'DashScope 异步接口官方未提供幂等键')
  assert.ok(Number.isSafeInteger(video.pollIntervalMs) && video.pollIntervalMs >= 1000, '轮询间隔由规格声明且不少于 1 秒')
  for (const request of [defaults, wan, happywan]) assert.doesNotMatch(JSON.stringify(request), /SECRET/)
})

test('百炼视频：轮询地址、提交回执与任务状态解析（失败文案脱敏）', async () => {
  const { video } = await bailian()
  const poll = video.poll('0385dc79-5ff8-4d82-bcb6-abc')
  assert.equal(poll.url, 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/tasks/0385dc79-5ff8-4d82-bcb6-abc')
  assert.equal(poll.init.method, 'GET')
  assert.equal(poll.init.headers.authorization, undefined)
  for (const bad of ['../../x', 'a?b=1', 'a/b', '', 42]) assert.throws(() => video.poll(bad), /任务 ID/)

  assert.deepEqual(video.parseSubmission({ output: { task_status: 'PENDING', task_id: 'a1' }, request_id: 'r' }), { remoteTaskId: 'a1', status: 'pending' })
  assert.deepEqual(video.parseSubmission({ output: { task_status: 'RUNNING', task_id: 'a2' } }), { remoteTaskId: 'a2', status: 'running' })
  // 2xx 却是错误体：只带错误码与脱敏文案，不回显正文。
  assert.throws(() => video.parseSubmission({ code: 'InvalidParameter', message: `bad key sk-sp-SECRET-0123456789 Bearer abcdef123456 ${'x'.repeat(400)}` }), error => {
    assert.match(error.message, /视频任务提交失败（InvalidParameter）/)
    assert.doesNotMatch(error.message, /SECRET|abcdef123456/)
    assert.ok(error.message.length < 260)
    return true
  })
  assert.throws(() => video.parseSubmission({ output: { task_status: 'PENDING' } }), /未返回任务 ID/)
  assert.throws(() => video.parseSubmission(null), /未返回任务 ID/)
  assert.throws(() => video.parseSubmission({ output: { task_id: '../escape', task_status: 'PENDING' } }), /任务 ID/)

  const signed = 'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/xxx/video.mp4?Expires=1&OSSAccessKeyId=LTAI5secret&Signature=abc%3D'
  const done = video.parseTask({
    output: { task_id: '17ed', task_status: 'SUCCEEDED', video_url: signed },
    usage: { served_model: 'wan3.0-video', video_count: 1, duration: 5, SR: 480, output_video_duration: 5, input_video_duration: 0, fps: 30, ratio: '16:9' },
  })
  // 官方示例是 http:// 结果地址：同一签名主机升为 HTTPS，签名参数原样保留。
  assert.deepEqual(done, {
    status: 'succeeded',
    downloadUrl: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/xxx/video.mp4?Expires=1&OSSAccessKeyId=LTAI5secret&Signature=abc%3D',
    usage: { durationSeconds: 5 },
  })
  assert.deepEqual(video.parseTask({ output: { task_id: 'a', task_status: 'PENDING' } }), { status: 'pending' })
  assert.deepEqual(video.parseTask({ output: { task_id: 'a', task_status: 'RUNNING' } }), { status: 'running' })
  assert.deepEqual(video.parseTask({ output: { task_id: 'a', task_status: 'CANCELED' } }), { status: 'canceled' })
  // UNKNOWN = task_id 超过 24 小时或不存在；按非终态处理，继续有界查询而不是把已计费任务判成失效。
  assert.deepEqual(video.parseTask({ output: { task_id: 'a', task_status: 'UNKNOWN' } }), { status: 'unknown' })
  assert.deepEqual(video.parseTask({ output: { task_id: 'a', task_status: 'SOMETHING_NEW' } }), { status: 'unknown' })
  assert.deepEqual(video.parseTask({ output: {} }), { status: 'unknown' })

  const failed = video.parseTask({
    output: { task_id: 'eff', task_status: 'FAILED', code: 'InvalidParameter', message: 'Do not pass reference_xx and first_frame/last_frame token=abcdef123456 at the same time.' },
  })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error.code, 'InvalidParameter')
  assert.doesNotMatch(failed.error.message, /abcdef123456/)
  assert.equal(failed.downloadUrl, undefined)
  assert.deepEqual(video.parseTask({ output: { task_status: 'FAILED', message: 'x'.repeat(500) } }).error, {
    code: 'VideoGenerationFailed', message: 'x'.repeat(199) + '…',
  })
  // 已成功却拿不到可用地址：保留 succeeded（上游已计费），交给执行器按下载中断处理。
  assert.deepEqual(video.parseTask({ output: { task_status: 'SUCCEEDED', video_url: 'javascript:alert(1)' } }), {
    status: 'succeeded', error: { code: 'MissingVideoUrl', message: '上游未返回有效的视频地址。' },
  })
  assert.equal(video.parseTask({ output: { task_status: 'SUCCEEDED', video_url: signed }, usage: { output_video_duration: '5' } }).usage, undefined)
})

test('百炼视频：下载白名单是精确主机名，地址解析只放行 HTTPS 结果地址', async () => {
  const { video } = await bailian()
  assert.deepEqual([...video.download.allowedHosts], [
    'dashscope-result-bj.oss-cn-beijing.aliyuncs.com',
    'dashscope-result-bj.oss-accelerate.aliyuncs.com',
    'dashscope-result-sh.oss-accelerate.aliyuncs.com',
    'dashscope-result.oss-cn-beijing.aliyuncs.com',
  ])
  assert.deepEqual([...BAILIAN_RESULT_HOSTS], [...video.download.allowedHosts])
  assert.equal(video.download.validate, 'mp4')
  assert.ok(Number.isSafeInteger(video.download.maxBytes) && video.download.maxBytes > 1024 * 1024, '下载字节上限必须是有界正整数')
  assert.equal(video.resolveDownloadUrl('http://dashscope-result-bj.oss-accelerate.aliyuncs.com/a.mp4?Expires=1'), 'https://dashscope-result-bj.oss-accelerate.aliyuncs.com/a.mp4?Expires=1')
  for (const bad of ['https://user:pw@dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.mp4', 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com:8443/a.mp4', 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.mp4#x', 'ftp://x/a.mp4', 'not a url', '']) {
    assert.equal(video.resolveDownloadUrl(bad), '', bad)
  }
})

/* -------------------------------- Agnes 视频 -------------------------------- */

test('Agnes 视频：创建请求体、以 video_id 作任务号、状态解析', async () => {
  const { video } = await agnes()
  assert.deepEqual(idsOf(video.models), ['agnes-video-2.5'])
  assert.deepEqual([...video.models[0].modes], ['text-to-video'])
  const model = video.models[0]

  const defaults = video.submit({ model, prompt: '雨后的未来城市街道' })
  assert.equal(defaults.url, 'https://api.agnes-ai.cn/v1/videos')
  assert.equal(defaults.init.headers.authorization, undefined)
  assert.deepEqual(bodyOf(defaults), {
    model: 'agnes-video-2.5', prompt: '雨后的未来城市街道', mode: 'text',
    seconds: '5', size: '720P', aspect_ratio: '16:9',   // 官方要求 seconds 是字符串
  })
  assert.deepEqual(bodyOf(video.submit({ model, prompt: '森林里的猫乐队', duration: 12, resolution: '2K', ratio: '9:16', seed: 1101 })), {
    model: 'agnes-video-2.5', prompt: '森林里的猫乐队', mode: 'text', seconds: '12', size: '2K', aspect_ratio: '9:16', seed: 1101,
  })
  // 文生视频没有 audio 开关；显式传入也不得进入请求体。
  assert.equal('audio' in bodyOf(video.submit({ model, prompt: '描述', audio: true })), false)
  for (const bad of [{ duration: 3 }, { duration: 13 }, { duration: '5' }, { resolution: '4K' }, { resolution: '1280x720' }, { ratio: 'auto' }, { ratio: '2:3' }, { seed: -1 }, { prompt: '' }]) {
    assert.throws(() => video.submit({ model, prompt: '描述', ...bad }), undefined, JSON.stringify(bad))
  }
  assert.equal(video.idempotency, null)
  assert.equal(video.pollIntervalMs, 2000, '官方建议每隔 1–2 秒查询一次')

  const created = { id: 'task_1', task_id: 'task_1', video_id: 'video_9', object: 'video', model: 'agnes-video-2.5', status: 'queued', progress: 0, created_at: 1786900000, seconds: '5', size: '720P' }
  // 查询用的是 video_id；id / task_id 只是任务标识。
  assert.deepEqual(video.parseSubmission(created), { remoteTaskId: 'video_9', status: 'pending' })
  assert.throws(() => video.parseSubmission({ ...created, video_id: undefined }), /video_id/, '没有 video_id 时不得拿 id / task_id 顶替')
  assert.throws(() => video.parseSubmission({ ...created, video_id: 'video 9?x=1' }), /视频 ID/)

  const poll = video.poll('video_9')
  assert.equal(poll.url, 'https://api.agnes-ai.cn/agnesapi?video_id=video_9&model_name=agnes-video-2.5')
  assert.equal(poll.init.method, 'GET')
  assert.equal(poll.init.headers.authorization, undefined)

  const completed = { completed_at: 1790062857, created_at: 1790062812, error: null, expires_at: null, id: 'task_1', internal_progress: 0, internal_status: 'pending', object: 'video', progress: 100, quality: 'standard', remixed_from_video_id: null, seconds: '4', size: '720P', started_at: 1790062812, status: 'completed', url: 'https://example.com/generated/video.mp4' }
  assert.deepEqual(video.parseTask(completed), { status: 'succeeded', downloadUrl: 'https://example.com/generated/video.mp4' })
  assert.deepEqual(video.parseTask({ ...completed, status: 'queued', url: undefined }), { status: 'pending' })
  assert.deepEqual(video.parseTask({ ...completed, status: 'in_progress', url: undefined }), { status: 'running' })
  assert.deepEqual(video.parseTask({ ...completed, status: 'paused', url: undefined }), { status: 'unknown' })
  assert.deepEqual(video.parseTask({ ...completed, status: 'completed', expires_at: 1790100000 }), {
    status: 'succeeded', downloadUrl: 'https://example.com/generated/video.mp4', expiresAt: 1790100000000,
  })
  // internal_status 是内部字段，不用于判定完成。
  assert.equal(video.parseTask({ ...completed, status: 'completed', internal_status: 'failed' }).status, 'succeeded')
  const failed = video.parseTask({ id: 'task_1', video_id: 'video_9', task_id: 'task_1', object: 'video', model: 'agnes-video-2.5', status: 'failed', progress: 100, metadata: null, error: { message: 'Invalid reference media' } })
  assert.deepEqual(failed, { status: 'failed', error: { code: 'VideoGenerationFailed', message: 'Invalid reference media' } })
  const leaking = video.parseTask({ status: 'failed', error: { code: 'ContentBlocked', message: 'key=sk-sp-SECRET-0123456789 rejected' } })
  assert.deepEqual(leaking.error, { code: 'ContentBlocked', message: 'key=[redacted] rejected' })
  assert.deepEqual(video.parseTask({ status: 'failed', error: 'plain string' }).error, { code: 'VideoGenerationFailed', message: '上游未说明失败原因' })
  assert.deepEqual(video.parseTask({ ...completed, url: 'http://example.com/v.mp4' }), {
    status: 'succeeded', error: { code: 'MissingVideoUrl', message: '上游未返回有效的视频地址。' },
  })
  assert.deepEqual(video.parseTask(null), { status: 'unknown' })

  // 官方未披露真实结果主机：默认白名单为空（fail-closed），规格外主机由执行器经环境变量追加。
  assert.deepEqual([...video.download.allowedHosts], [])
  assert.equal(video.download.validate, 'mp4')
})

/* -------------------------------- 百炼语音 -------------------------------- */

test('百炼语音合成：请求体（缺省与显式参数）、音频 URL 响应解析与下载校验', async () => {
  const { tts } = (await bailian()).audio
  assert.equal(tts.responseType, 'json')
  const model = tts.models[0]
  assert.equal(model.id, 'qwen-audio-3.0-tts-plus')

  const defaults = tts.request({ model, text: ' 你好，欢迎使用百炼。 ' })
  assert.equal(defaults.url, 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer')
  assert.equal(defaults.init.headers.authorization, undefined)
  assert.deepEqual(bodyOf(defaults), {
    model: 'qwen-audio-3.0-tts-plus', input: { text: '你好，欢迎使用百炼。', voice: 'longanlingxin', format: 'mp3', sample_rate: 22050 },
  })
  assert.deepEqual(bodyOf(tts.request({
    model, text: '你好', voice: 'longanlufeng', format: 'wav', sample_rate: 24000, volume: 80, speed: 1.5, pitch: 0.8, language: 'zh-CN', emotion: '语气温柔',
  })).input, {
    text: '你好', voice: 'longanlufeng', format: 'wav', sample_rate: 24000,
    volume: 80, rate: 1.5, pitch: 0.8, language_hints: ['zh'], instruction: '语气温柔',
  })
  assert.equal('language_hints' in bodyOf(tts.request({ model, text: '你好', language: 'xx-YY' })).input, false, '不认识的语言不发送')
  for (const bad of [
    { text: '' }, { text: '   ' }, { text: 'x'.repeat(model.maxCharacters + 1) }, { voice: 'a b' }, { voice: '../x' },
    { format: 'pcm' }, { format: 'flac' }, { format: 'MP3' }, { sample_rate: 44100, format: 'opus' }, { sample_rate: 11025 },
    { speed: 3 }, { speed: 0 }, { volume: 500 }, { volume: -1 }, { pitch: 'x' }, { pitch: true },
  ]) {
    assert.throws(() => tts.request({ model, text: '你好', ...bad }), undefined, JSON.stringify(bad))
  }
  assert.throws(() => tts.request({ model: { ...model }, text: '你好' }), /模型无效/)

  const url = 'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/1d/ab/20251218/d2033070/audio.wav?Expires=1766113409&OSSAccessKeyId=LTAI5secret&Signature=NOrq%3D'
  const parsed = tts.parseResponse({ output: { text: null, finish_reason: 'stop', audio: { data: '', url, id: 'audio_5c63', expires_at: 1766113409 } }, usage: { input_tokens: 0, output_tokens: 15, characters: 11 } })
  assert.deepEqual(parsed, {
    url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/1d/ab/20251218/d2033070/audio.wav?Expires=1766113409&OSSAccessKeyId=LTAI5secret&Signature=NOrq%3D',
    mediaType: 'audio/wav', expiresAt: 1766113409000, usage: { characters: 11 },
  })
  assert.equal(tts.parseResponse({ output: { audio: { url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.mp3' } } }).mediaType, 'audio/mpeg')
  assert.deepEqual(tts.parseResponse({ output: { audio: { url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.bin' } } }), {
    url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.bin',
  })
  assert.throws(() => tts.parseResponse({ code: 'InvalidParameter', message: 'voice not supported for model sk-sp-SECRET-0123456789' }), error => {
    assert.match(error.message, /语音合成失败（InvalidParameter）/)
    assert.doesNotMatch(error.message, /SECRET/)
    return true
  })
  for (const bad of [null, {}, { output: {} }, { output: { audio: {} } }, { output: { audio: { url: 'javascript:alert(1)' } } }]) {
    assert.throws(() => tts.parseResponse(bad), /语音合成失败/)
  }

  assert.deepEqual([...tts.download.allowedHosts], [...BAILIAN_RESULT_HOSTS])
  assert.equal(tts.download.validate(WAV), 'audio/wav')
  assert.equal(tts.download.validate(MP3), 'audio/mpeg')
  assert.equal(tts.download.validate(Buffer.from('<html>oops')), null, '下载内容不是音频时校验失败')
  assert.ok(tts.download.maxBytes > 1024 * 1024)
})

const dataUri = (bytes, mime = 'application/octet-stream') => `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`

test('百炼语音识别：公网 URL 直接提交；音频数据按文件头定格式并过白名单；Data URI 上限 64 MiB', async () => {
  const { asr } = (await bailian()).audio
  assert.equal(asr.responseType, 'json')
  const model = asr.models[0]
  assert.equal(model.maxSeconds, 300)
  assert.deepEqual([...model.formats], ['aac', 'amr', 'flac', 'm4a', 'mp3', 'ogg', 'opus', 'wav', 'webm'])

  const request = asr.request({ model, language: 'zh' }, { id: 'key-scope', key: KEY }, {
    data: dataUri(WAV, 'audio/wav'), format: 'wav', mediaType: 'audio/wav', sampleRate: 16000, bytes: WAV.length,
  })
  assert.equal(request.url, 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation')
  assert.equal(request.init.headers['x-dashscope-sse'], undefined, '不发 SSE 头：一次返回最终结果')
  assert.equal(request.init.headers.authorization, undefined)
  assert.deepEqual(bodyOf(request), {
    model: 'qwen-audio-3.0-asr-flash',
    input: { messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${WAV.toString('base64')}` } }] }] },
    parameters: { format: 'wav', sample_rate: '16000', language_hints: ['zh'] },
  })
  // 裸 Base64 + 仅给 MIME 也能归一；采样率缺省不发送。
  const bare = bodyOf(asr.request({ model, language: 'en-US' }, undefined, { data: WAV.toString('base64'), mediaType: 'audio/x-wav' }))
  assert.equal(bare.parameters.format, 'wav')
  assert.equal('sample_rate' in bare.parameters, false)
  assert.deepEqual(bare.parameters.language_hints, ['en'])
  assert.match(bare.input.messages[0].content[0].input_audio.data, /^data:audio\/wav;base64,UklGR/)

  // 公网 URL：原样交给上游抓取，格式取自地址扩展名，不经本插件下载。
  const byUrl = bodyOf(asr.request({ model }, undefined, { url: 'https://cdn.example.com/a/meeting.MP3?sig=1' }))
  assert.equal(byUrl.input.messages[0].content[0].input_audio.data, 'https://cdn.example.com/a/meeting.MP3?sig=1')
  assert.deepEqual(byUrl.parameters, { format: 'mp3' })
  assert.equal(bodyOf(asr.request({ model }, undefined, { url: 'https://cdn.example.com/a/clip.m4a' })).parameters.format, 'm4a')
  for (const bad of ['https://cdn.example.com/a/clip.bin', 'https://cdn.example.com/audio']) {
    assert.throws(() => asr.request({ model }, undefined, { url: bad }), /无法从地址识别音频格式/, bad)
  }
  for (const bad of ['http://cdn.example.com/a.wav', 'https://127.0.0.1/a.wav', 'https://localhost/a.wav', 'https://10.0.0.1/a.wav', 'https://192.168.1.2/a.wav', 'https://user:pw@cdn.example.com/a.wav', 'https://cdn.example.com:8443/a.wav', 'https://cdn.example.com/a.wav#x', 'file:///tmp/a.wav']) {
    assert.throws(() => asr.request({ model }, undefined, { url: bad }), /公网 HTTPS/, bad)
  }

  // 格式以文件头为准：执行器按 MIME 把 m4a / flac / opus 都推断成 wav，照发会得到错误结果。
  const sniffed = (bytes, declared = 'wav', mediaType = 'audio/wav') => bodyOf(asr.request({ model }, undefined, { data: dataUri(bytes, mediaType), format: declared, mediaType }))
  const audioOf = body => body.input.messages[0].content[0].input_audio.data
  assert.equal(sniffed(M4A).parameters.format, 'm4a')
  assert.match(audioOf(sniffed(M4A)), /^data:audio\/mp4;base64,/)
  assert.equal(sniffed(FLAC).parameters.format, 'flac')
  assert.match(audioOf(sniffed(FLAC)), /^data:audio\/flac;base64,/)
  assert.equal(sniffed(OPUS).parameters.format, 'opus')
  assert.equal(sniffed(OGG).parameters.format, 'ogg')
  assert.equal(sniffed(AAC).parameters.format, 'aac')
  assert.match(audioOf(sniffed(AAC)), /^data:audio\/aac;base64,/)
  assert.equal(sniffed(MP3).parameters.format, 'mp3')
  assert.match(audioOf(sniffed(MP3)), /^data:audio\/mpeg;base64,/)
  assert.equal(sniffed(WAV).parameters.format, 'wav')

  // 本地拒绝：缺失 / 错误形态的输入、不在白名单的格式、无法识别的内容、字节数不符、超过 64 MiB。
  for (const bad of [undefined, {}, { data: 'not base64 !!' }, { data: dataUri(Buffer.from('<svg')), format: 'xyz' }, { data: dataUri(Buffer.from('<svg')) }, { data: MP3.toString('base64'), format: 'mp3', bytes: 3 }]) {
    assert.throws(() => asr.request({ model }, undefined, bad), undefined, JSON.stringify(bad))
  }
  const oversized = 'A'.repeat(Math.ceil(64 * 1024 * 1024 / 3) * 4 + 8)
  assert.throws(() => asr.request({ model }, undefined, { data: oversized, format: 'wav' }), /过大/)
  assert.throws(() => asr.request({ model: { ...model } }, undefined, { data: dataUri(WAV, 'audio/wav'), format: 'wav' }), /模型无效/)

  const final = { request_id: 'c1', output: { text: '请把漆园项目的报告发给罗科。', sentence: { sentence_id: 1, begin_time: 120, end_time: 6228, text: '请把漆园项目的报告发给罗科。', channel_id: 0, sentence_end: true, words: [{ text: '请把', begin_time: 120, end_time: 420 }] } }, usage: { duration: 6 } }
  const parsed = asr.parseResponse(final)
  assert.equal(parsed.text, '请把漆园项目的报告发给罗科。')
  assert.equal(parsed.durationSeconds, 6)
  assert.equal(JSON.parse(parsed.details).words[0].text, '请把')
  assert.deepEqual(asr.parseResponse({ output: { text: '你好', sentence: { sentence_id: 1, text: '你好' } }, usage: { duration: 0 } }), { text: '你好', durationSeconds: 0 })
  assert.deepEqual(asr.parseResponse({ output: { text: '' } }), { text: '' })
  assert.throws(() => asr.parseResponse({ code: 'Throttling.RateQuota', message: 'sk-sp-SECRET-0123456789' }), error => {
    assert.match(error.message, /语音识别失败（Throttling\.RateQuota）/)
    assert.doesNotMatch(error.message, /SECRET/)
    return true
  })
  assert.throws(() => asr.parseResponse({ output: { sentence: {} } }), /语音识别失败/)
  assert.throws(() => asr.parseResponse(null), /语音识别失败/)
})

/* -------------------------------- Step 语音 -------------------------------- */

test('Step Plan 语音合成：二进制请求体与二进制响应解析', async () => {
  const { tts } = (await stepfun()).audio
  assert.equal(tts.responseType, 'binary')
  const model = tts.models[0]
  assert.equal(model.id, 'stepaudio-2.5-tts')
  assert.equal(model.maxCharacters, 1000)
  assert.equal(model.voices.length, 66)
  assert.equal(new Set(model.voices).size, 66)
  assert.ok(model.voices.includes(model.defaultVoice))

  const defaults = tts.request({ model, text: ' 今天天气不错 ' })
  assert.equal(defaults.url, 'https://api.stepfun.com/step_plan/v1/audio/speech')
  assert.equal(defaults.init.method, 'POST')
  assert.equal(defaults.init.headers['content-type'], 'application/json')
  assert.equal(defaults.init.headers.authorization, undefined)
  assert.deepEqual(bodyOf(defaults), {
    model: 'stepaudio-2.5-tts', input: '今天天气不错', voice: 'cixingnansheng', response_format: 'mp3', sample_rate: 24000,
  })
  const explicit = bodyOf(tts.request({ model, text: '你好', voice: 'linjiajiejie', format: 'wav', sample_rate: 16000, speed: 1.5, volume: 0.8, emotion: '语气温柔，语速偏慢' }))
  assert.deepEqual(explicit, {
    model: 'stepaudio-2.5-tts', input: '你好', voice: 'linjiajiejie', response_format: 'wav', sample_rate: 16000, speed: 1.5, volume: 0.8, instruction: '语气温柔，语速偏慢',
  })
  // stepaudio-2.5-tts 不支持 voice_label 与音调：情感只走 instruction，音调在本地拒绝。
  assert.equal('voice_label' in explicit, false)
  for (const bad of [
    { text: '' }, { text: 'x'.repeat(1001) }, { voice: 'bad voice' }, { format: 'pcm' }, { format: 'flac' }, { sample_rate: 44100 },
    { speed: 2.5 }, { volume: 0 }, { volume: 3 }, { pitch: 1.2 },
  ]) {
    assert.throws(() => tts.request({ model, text: '你好', ...bad }), undefined, JSON.stringify(bad))
  }
  assert.equal(bodyOf(tts.request({ model, text: '你好', emotion: 'x'.repeat(300) })).instruction.length, 200)
  assert.throws(() => tts.request({ model: { ...model }, text: '你好' }), /模型无效/)

  assert.deepEqual(tts.parseResponse({ bytes: WAV, mediaType: 'application/octet-stream' }), { bytes: WAV, mediaType: 'audio/wav' })
  assert.equal(tts.parseResponse({ bytes: MP3, mediaType: 'audio/mpeg' }).mediaType, 'audio/mpeg')
  assert.equal(tts.parseResponse({ bytes: OPUS }).mediaType, 'audio/opus')
  assert.equal(tts.parseResponse({ bytes: OGG }).mediaType, 'audio/ogg')
  // 2xx 却回 JSON 错误体：按错误处理并脱敏，不把错误体当音频保存。
  const errorBody = Buffer.from(JSON.stringify({ error: { message: 'invalid voice, key=sk-SECRET-0123456789', code: 'invalid_request_error' }, message: 'bad request' }))
  assert.throws(() => tts.parseResponse({ bytes: errorBody }), error => {
    assert.match(error.message, /语音合成失败/)
    assert.doesNotMatch(error.message, /SECRET/)
    return true
  })
  for (const bad of [null, {}, { bytes: new Uint8Array(0) }, { bytes: Buffer.from('<html>') }, { bytes: Buffer.from('{"not":"json') }]) {
    assert.throws(() => tts.parseResponse(bad), /语音合成失败/, JSON.stringify(bad))
  }
})

test('Step Plan 语音识别：SSE 请求体（Base64）与事件流解析；不支持 URL 直接提交', async () => {
  const { asr } = (await stepfun()).audio
  assert.equal(asr.responseType, 'sse')
  const model = asr.models[0]
  const inputs = { data: dataUri(MP3, 'audio/mpeg'), format: 'mp3', mediaType: 'audio/mpeg', bytes: MP3.length }

  const request = asr.request({ model, language: 'ZH', hotwords: ['魔搭', '魔搭', '', 'x'.repeat(40)], word_info: true }, undefined, inputs)
  assert.equal(request.url, 'https://api.stepfun.com/step_plan/v1/audio/asr/sse')
  assert.equal(request.init.headers.accept, 'text/event-stream')
  assert.equal(request.init.headers['content-type'], 'application/json')
  assert.equal(request.init.headers.authorization, undefined)
  assert.deepEqual(bodyOf(request), {
    audio: {
      data: MP3.toString('base64'),
      input: {
        transcription: { model: 'stepaudio-2.5-asr', language: 'zh', hotwords: ['魔搭', 'x'.repeat(32)], enable_timestamp: true },
        format: { type: 'mp3' },
      },
    },
  })
  // 缺省不带 language / hotwords / 时间戳。
  assert.deepEqual(bodyOf(asr.request({ model }, undefined, inputs)).audio.input.transcription, { model: 'stepaudio-2.5-asr' })
  // 本模型只接受 Base64 音频：只给公网 URL 的输入在本地拒绝。
  assert.throws(() => asr.request({ model }, undefined, { url: 'https://cdn.example.com/a.wav' }), /不支持 URL 直接提交/)
  // 格式以文件头为准。
  // Opus 封在 Ogg 容器里：上游的 format.type 是容器格式，按 ogg 提交。
  assert.deepEqual(bodyOf(asr.request({ model }, undefined, { data: dataUri(OPUS, 'audio/ogg'), format: 'opus' })).audio.input.format, { type: 'ogg' })
  assert.deepEqual(bodyOf(asr.request({ model }, undefined, { data: dataUri(M4A, 'audio/mp4') })).audio.input.format, { type: 'm4a' })
  // pcm 没有文件头：采样率必须由调用方提供。
  const pcmBytes = Buffer.alloc(64)
  assert.throws(() => asr.request({ model }, undefined, { data: pcmBytes.toString('base64'), format: 'pcm' }), /采样率/)
  assert.deepEqual(bodyOf(asr.request({ model }, undefined, { data: WAV.toString('base64'), format: 'pcm' })).audio.input.format, { type: 'wav' }, 'WAV 文件按容器提交，不当成裸 PCM')
  assert.deepEqual(bodyOf(asr.request({ model }, undefined, { data: pcmBytes.toString('base64'), format: 'pcm', sampleRate: 16000, channels: 2 })).audio.input.format, {
    type: 'pcm', codec: 'pcm_s16le', rate: 16000, bits: 16, channel: 2,
  })
  assert.throws(() => asr.request({ model }, undefined, { data: pcmBytes.toString('base64'), format: 'pcm', sampleRate: 16000, channels: 0 }), /声道/)
  assert.throws(() => asr.request({ model, language: 'chinese' }, undefined, inputs), /语言/)
  assert.throws(() => asr.request({ model }, undefined, { data: dataUri(FLAC, 'audio/flac') }), /格式无效/, 'flac 不在本模型支持的容器格式内')
  assert.equal(bodyOf(asr.request({ model }, undefined, { ...inputs, format: 'amr' })).audio.input.format.type, 'mp3', '声明的格式与文件头不符时以文件头为准')
  assert.throws(() => asr.request({ model: { ...model } }, undefined, inputs), /模型无效/)

  const event = (data, name) => ({ ...(name ? { event: name } : {}), data: JSON.stringify(data) })
  const delta = { type: 'transcript.text.delta', meta: { session_id: 'sse_1', timestamp: 1 }, delta: '识别的', item_id: 'item_xxx', content_index: 0, start_time: 0, end_time: 500 }
  const done = { type: 'transcript.text.done', meta: { session_id: 'sse_1', timestamp: 2 }, text: '识别的完整文字内容', usage: { type: 'realtime_asr', input_tokens: 1000, total_tokens: 1050 } }
  assert.deepEqual(asr.parseResponse({ events: [event(delta), event(delta), event(done), { data: '[DONE]' }] }), {
    text: '识别的完整文字内容', details: JSON.stringify([{ text: '识别的', start_time: 0, end_time: 500 }, { text: '识别的', start_time: 0, end_time: 500 }]),
  })
  assert.deepEqual(asr.parseResponse({ events: [event(done)] }), { text: '识别的完整文字内容' })
  // 事件类型缺失时回落到 SSE 的 event: 行；坏帧跳过。
  assert.deepEqual(asr.parseResponse({ events: [{ event: 'transcript.text.done', data: JSON.stringify({ text: '回落' }) }] }), { text: '回落' })
  assert.deepEqual(asr.parseResponse({ events: [{ data: 'not json' }, event(done)] }), { text: '识别的完整文字内容' })
  // 错误事件脱敏后抛出。
  assert.throws(() => asr.parseResponse({ events: [event({ type: 'error', message: 'audio decode failed, key=sk-SECRET-0123456789' })] }), error => {
    assert.match(error.message, /语音识别失败：audio decode failed/)
    assert.doesNotMatch(error.message, /SECRET/)
    return true
  })
  // 没收到 done 就结束：不完整的结果不返回半截文本。
  assert.throws(() => asr.parseResponse({ events: [event(delta)] }), /不完整/)
  for (const empty of [null, { events: [] }, { events: [{ data: '[DONE]' }] }, { events: [{ data: 'not json' }] }]) {
    assert.throws(() => asr.parseResponse(empty), /未返回识别结果/)
  }
})

/* ------------------------------ 选模型与注册表 ------------------------------ */

async function usableOf(t, entries) {
  __resetMediaProviders()
  t.after(__resetMediaProviders)
  for (const entry of entries) registerMediaProvider(entry)
  // 把每个渠道全部模态与操作的模型并成一张表：一张表里都找不到的 id，在按模态筛选的真实候选里同样找不到。
  return entries.map(entry => ({
    entry, contexts: [{ id: 'key-scope', key: KEY }],
    models: [...(entry.audio?.tts?.models ?? []), ...(entry.audio?.asr?.models ?? []), ...(entry.video?.models ?? [])],
  }))
}

test('显式模型不存在时直接报错：不会静默换成另一个计费模型', async t => {
  const usable = await usableOf(t, [await bailian(), await agnes(), await stepfun()])
  const pick = requested => pickMediaProvider(usable, requested)
  // 省略参数 → 第一个可用模型；显式指定 → 精确命中。
  assert.equal(pick(undefined).model.id, 'qwen-audio-3.0-tts-plus')
  assert.equal(pick('agnes/agnes-video-2.5').entry.id, 'agnes')
  assert.equal(pick('bailian/happywan').model.id, 'happywan')
  assert.equal(pick('stepfun/stepaudio-2.5-asr').model.id, 'stepaudio-2.5-asr')
  assert.equal(pick('bailian/qwen-audio-3.0-asr-flash').context.key, KEY)
  // 未登记（含 P1 未开放的图生 / 参考模型）、拼错、空串、别的渠道的模型：一律 null，由执行器直接报错。
  for (const missing of [
    'bailian/happyhorse-1.1-i2v', 'bailian/happyhorse-1.1-r2v', 'bailian/wan9-video', 'bailian/', 'bailian', '', '   ',
    'agnes/agnes-video-2.5-flash', 'agnes/agnes-image-2.5-flash', 'stepfun/stepaudio-3-asr-max', 'stepfun/step-tts-mini',
    'agnes/wan3.0-video', 'stepfun/agnes-video-2.5', 'unisound/qwen-audio-3.0-tts-plus',
  ]) {
    assert.equal(pick(missing), null, missing)
  }
  // 目录里没有的模型同样选不到（不因为规格里有静态清单就可选）。
  const gated = await usableOf(t, [await bailian({ readMediaCatalog: catalog('remote', rowsOf(BAILIAN_MEDIA_ROWS, 'happywan')) })])
  assert.equal(pickMediaProvider(gated, 'bailian/wan3.0-video'), null)
  assert.equal(pickMediaProvider(gated, 'bailian/happywan').model.id, 'happywan')
})

test('注册表集成：三个渠道的 entry 可登记并按模态与操作筛选；云知声只进宿主语音，不进通用音频候选', async t => {
  const dir = await tempDir(t)
  const speech = await unisoundMedia({ ...deps(), isToolsEnabled: () => true, outputDir: dir, fetchImpl: unisoundFetch().impl })
  const usable = async (modality, operation) => (await listUsableMediaProviders(modality, { operation })).map(item => [item.entry.id, ...idsOf(item.models)])
  await usableOf(t, [await bailian(), await agnes(), await stepfun(), speech])
  assert.deepEqual(listMediaProviders('video').map(entry => entry.id), ['bailian', 'agnes'])
  assert.deepEqual(listMediaProviders('audio').map(entry => entry.id).sort(), ['bailian', 'stepfun', 'unisound'])
  assert.deepEqual(await usable('video'), [['agnes', 'agnes-video-2.5'], ['bailian', 'happyhorse-1.1-t2v', 'wan3.0-video', 'happywan']])
  assert.deepEqual(await usable('audio', 'tts'), [['bailian', 'qwen-audio-3.0-tts-plus'], ['stepfun', 'stepaudio-2.5-tts']])
  assert.deepEqual(await usable('audio', 'asr'), [['bailian', 'qwen-audio-3.0-asr-flash'], ['stepfun', 'stepaudio-2.5-asr']])
  // 模态关闭（全局硬闸 / 渠道未许可）或取不到鉴权上下文：都不进入付费候选。
  await usableOf(t, [await bailian(deps(true, { video: false })), await agnes(deps(true, { video: false })), await stepfun(deps(false)), speech])
  assert.deepEqual(await usable('video'), [])
  assert.deepEqual((await usable('audio', 'asr')).map(item => item[0]), ['bailian'], '取不到鉴权上下文的渠道不进入候选')
})

test('媒体模型只放媒体规格，不进聊天目录与兜底表', () => {
  const mediaIds = ['wan3.0-video', 'happyhorse-1.1-t2v', 'happyhorse-1.1-i2v', 'happyhorse-1.1-r2v', 'happywan', 'qwen-audio-3.0-tts-plus',
    'qwen-audio-3.0-asr-flash', 'qwen-audio-3.0-realtime-plus', 'agnes-video-2.5', 'stepaudio-2.5-tts', 'stepaudio-2.5-asr', 'stepaudio-2.5-realtime']
  // 各渠道的目录端点只回自己的模型；夹具按上游真实形状给行（百炼只回 id，StepFun 回 model_type）。
  const chatIds = {
    bailian: idsOf(apikeyProvider('bailian').catalog.parse({ data: [
      ...['wan3.0-video', 'happyhorse-1.1-t2v', 'happyhorse-1.1-i2v', 'happyhorse-1.1-r2v', 'happywan', 'qwen-audio-3.0-tts-plus', 'qwen-audio-3.0-asr-flash', 'qwen-audio-3.0-realtime-plus'].map(id => ({ id })),
      { id: 'qwen4-max' },
    ] })),
    agnes: idsOf(apikeyProvider('agnes').catalog.parse({ data: [{ id: 'agnes-video-2.5' }, { id: 'agnes-image-2.5-flash' }, { id: 'agnes-3.0-flash' }] })),
    stepfun: idsOf(apikeyProvider('stepfun').catalog.parse({ data: [
      { id: 'stepaudio-2.5-tts', model_type: '语音合成' }, { id: 'stepaudio-2.5-asr', model_type: '语音识别' }, { id: 'stepaudio-2.5-realtime', model_type: '实时语音' },
      { id: 'step-3.7-flash', model_type: '大语言模型' },
    ] })),
  }
  assert.deepEqual(chatIds, { bailian: ['qwen4-max'], agnes: ['agnes-3.0-flash'], stepfun: ['step-3.7-flash'] })
  // 读磁盘缓存时同样过滤（旧缓存可能仍有被过滤的 id）。
  for (const id of ['wan3.0-video', 'happyhorse-1.1-t2v', 'happywan', 'qwen-audio-3.0-tts-plus']) {
    assert.equal(apikeyProvider('bailian').catalog.restore({ id, name: id }), null, id)
  }
  // 上游偶发缺 model_type 时，StepFun 的词元兜底也要挡住三个语音模型。
  assert.deepEqual(apikeyProvider('stepfun').catalog.parse({ data: [{ id: 'stepaudio-2.5-realtime' }, { id: 'stepaudio-2.5-tts' }, { id: 'stepaudio-2.5-asr' }] }), [])
  for (const id of ['agnes', 'bailian', 'stepfun']) {
    assert.equal(apikeyProvider(id).fallback.some(row => mediaIds.includes(row.id)), false, `${id} 兜底表不得含媒体模型`)
  }
  // 媒体规格里的模型与聊天目录互不重叠。
  const chat = new Set(Object.values(chatIds).flat())
  for (const model of [...BAILIAN_VIDEO_MODELS, ...BAILIAN_TTS_MODELS, ...BAILIAN_ASR_MODELS, ...AGNES_VIDEO_MODELS, ...STEP_TTS_MODELS, ...STEP_ASR_MODELS]) {
    assert.equal(chat.has(model.id), false)
  }
})

test('共用工具：错误脱敏、地址校验、音频格式嗅探与目录裁定', () => {
  assert.equal(redactText('ok'), 'ok')
  assert.equal(redactText(42), '')
  assert.equal(redactText('a\u0000b\nc'), 'a b c')
  assert.equal(redactText('x'.repeat(300)).length, 200)
  assert.equal(redactText('Signature=abc123&OSSAccessKeyId=LTAI5secret'), '[redacted]&[redacted]')
  assert.equal(safeCode('InvalidParameter'), 'InvalidParameter')
  assert.equal(safeCode('a b'), 'UpstreamError')
  assert.equal(safeCode('<script>'.repeat(20)), 'UpstreamError')
  assert.equal(mediaHttpsUrl('https://example.com/a.mp4'), 'https://example.com/a.mp4')
  assert.equal(mediaHttpsUrl('http://example.com/a.mp4'), '')
  assert.equal(mediaHttpsUrl('https://example.com:443/a.mp4'), 'https://example.com/a.mp4')
  // 公网地址：只挡明显的非公网字面量，不做 DNS 解析。
  assert.equal(publicHttpsUrl('https://cdn.example.com/a.wav?sig=1'), 'https://cdn.example.com/a.wav?sig=1')
  for (const bad of ['http://cdn.example.com/a.wav', 'https://localhost/a.wav', 'https://127.0.0.1/a.wav', 'https://[::1]/a.wav', 'https://169.254.1.1/a.wav', 'https://172.16.0.1/a.wav', 'https://user:pw@cdn.example.com/a.wav', 'https://cdn.example.com:444/a.wav', 'https://cdn.example.com/a.wav#f', 'not a url', '']) {
    assert.equal(publicHttpsUrl(bad), '', bad)
  }
  assert.equal(publicHttpsUrl('https://8.8.8.8/a.wav'), 'https://8.8.8.8/a.wav')
  assert.equal(sniffAudioFormat(WAV), 'wav')
  assert.equal(sniffAudioFormat(MP3), 'mp3')
  assert.equal(sniffAudioFormat(Buffer.from('ID3' + '\0'.repeat(20))), 'mp3')
  assert.equal(sniffAudioFormat(OPUS), 'opus')
  assert.equal(sniffAudioFormat(OGG), 'ogg')
  assert.equal(sniffAudioFormat(FLAC), 'flac')
  assert.equal(sniffAudioFormat(M4A), 'm4a')
  assert.equal(sniffAudioFormat(AAC), 'aac')
  assert.equal(sniffAudioFormat(Buffer.alloc(64)), '', '裸采样没有文件头')
  assert.equal(urlAudioFormat('https://x.example/a/b.M4A?q=1'), 'm4a')
  assert.equal(urlAudioFormat('https://x.example/a/b.wav'), 'wav')
  assert.equal(urlAudioFormat('https://x.example/a'), '')
  // 输入归一：字节数、MIME、文件头互相印证。
  assert.deepEqual(audioInputOf({ data: WAV.toString('base64'), mediaType: 'audio/x-wav', bytes: WAV.length }), { base64: WAV.toString('base64'), format: 'wav', mediaType: 'audio/wav' })
  assert.equal(audioInputOf({ data: `data:;base64,${WAV.toString('base64')}`, name: 'clip.WAV' }).format, 'wav')
  assert.equal(audioInputOf({ data: new Uint8Array(WAV), format: 'opus' }).format, 'wav', '文件头优先于声明')
  assert.throws(() => audioInputOf({ data: 'data:audio/wav;base64,UklG', bytes: 9 }), /字节数/)
  assert.deepEqual(
    { remote: idsOf(resolveMediaModels({ catalog: { source: 'remote', models: [{ id: 'b', modality: 'video' }, { id: 'c', modality: 'audio' }] }, verified: [{ id: 'a' }, { id: 'b' }], modality: 'video' })), none: idsOf(resolveMediaModels({ verified: [{ id: 'a' }], modality: 'video' })) },
    { remote: ['b'], none: ['a'] },
  )
})

/* ------------------------- 云知声 TTS 产物附件化 ------------------------- */

const UNISOUND_KEY = 'sk-unisound-SECRET-42'
const MEDIA_ID = '11111111-2222-4333-8444-555555555555'
const TOKEN = 'f'.repeat(64)

function attachmentsFixture({ fail = false, onChunk, name = true } = {}) {
  const saved = []
  return {
    saved,
    async saveFileStream({ data, name: fileName, signal }) {
      const chunks = []
      for await (const chunk of data) { chunks.push(Buffer.from(chunk)); onChunk?.() }
      const bytes = Buffer.concat(chunks)
      saved.push({ name: fileName, bytes })
      if (signal?.aborted) { const error = new Error('aborted'); error.name = 'AbortError'; throw error }
      if (fail) throw new Error('save failed')
      // 宿主保存后可能不回显文件名（无名附件）：规格不得把 undefined 写进结果。
      return { attachmentId: `sha256:${'c'.repeat(64)}`, ...(name ? { name: fileName } : {}), bytes: bytes.length }
    },
  }
}

function bindingFixture({ token = TOKEN, fail = false } = {}) {
  const calls = []
  const createMediaBinding = async input => {
    calls.push(input)
    if (fail) throw new Error('binding failed')
    return { mediaId: MEDIA_ID, token, record: {} }
  }
  return { calls, createMediaBinding }
}

// defineTool 替身：保留 output 投影（render / presentationMeta），参数校验从简。
const defineTool = options => ({ name: options.name, description: options.description, parameters: options.parameters, output: options.output, execute: options.execute })
const toolsStub = () => {
  const registered = []
  return { registered, register(definition) { const record = { definition, released: false }; registered.push(record); return () => { record.released = true } } }
}

async function synthesizeFixture({ tts = Buffer.from([1, 2, 3]), args = {}, exec = {}, attachments = attachmentsFixture(), binding = bindingFixture(), injectBinding = true } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'unisound-media-')))
  const wf = unisoundFetch({ tts })
  const tools = toolsStub()
  let dispose = () => {}
  try {
    dispose = await registerUnisoundTools({
      tools, resolveKey: async () => UNISOUND_KEY, fetchImpl: wf.impl, outputDir: dir, attachments, defineTool,
      ...(injectBinding ? binding : {}),
    })
    const definition = tools.registered.find(record => record.definition.name === 'unisound_synthesize').definition
    const value = await definition.execute({ text: '你好', voice_id: 'sys-1', ...args }, { signal: undefined, ...exec })
    // 产物信息在清理前读取：tmpdir 可能是符号链接，落盘路径以 realpath 为准。
    const file = value.file ? {
      bytes: await readFile(value.file).catch(() => null),
      mode: await stat(value.file).then(info => info.mode & 0o777).catch(() => null),
    } : null
    return { value, definition, requests: wf.requests, attachments, binding, dir, tools, file }
  } finally {
    dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

test('云知声 TTS：同一份合成产物存为附件并创建媒体绑定，不重复合成；旧字段与工具契约保留', async () => {
  const tts = Buffer.from([1, 2, 3, 4])
  const run = await synthesizeFixture({ tts, exec: { agent: { session: { id: 'sess-1' } } } })
  // 上游只被调用一次合成、一次下载：绑定复用本地已落盘的产物。
  assert.equal(postsTo(run, /\/v1\/audio\/speech\/tasks$/).length, 1)
  assert.equal(run.requests.filter(r => r.url.includes('/v1/files/retrieve_content')).length, 1)
  assert.equal(run.attachments.saved.length, 1)
  assert.deepEqual(run.attachments.saved[0].bytes, tts, '入库字节与落盘产物一致')
  assert.match(run.attachments.saved[0].name, /^unisound-tts-[0-9a-f-]{36}\.mp3$/)
  assert.deepEqual(run.binding.calls, [{
    sessionId: 'sess-1', modality: 'audio', mediaType: 'audio/mpeg',
    attachment: { attachmentId: `sha256:${'c'.repeat(64)}`, bytes: 4, mediaType: 'audio/mpeg', name: run.attachments.saved[0].name },
  }])
  // 旧字段原样；新字段只追加。
  assert.deepEqual(Object.keys(run.value).sort(), [
    'attachment_bytes', 'attachment_id', 'attachment_name', 'bytes', 'file', 'media_id', 'media_type', 'model', 'status', 'task_id', 'usage_characters', 'voice_id',
  ])
  assert.equal(run.value.task_id, 'tts-1')
  assert.equal(run.value.status, 'success')
  assert.equal(run.value.voice_id, 'sys-1')
  assert.equal(run.value.model, 'u2-tts')
  assert.equal(run.value.usage_characters, 4)
  assert.equal(run.value.bytes, 4)
  assert.equal(run.value.media_id, MEDIA_ID)
  assert.equal(run.value.media_type, 'audio/mpeg')
  assert.equal(run.value.attachment_id, `sha256:${'c'.repeat(64)}`)
  assert.equal(run.value.attachment_bytes, 4)
  assert.deepEqual(run.file.bytes, tts, '落盘产物不变')
  assert.equal(run.file.mode, 0o600)
  lossless(run.value)

  // 模型可见内容：旧 JSON 文本 + 文件内容块；capability token 不在其中。
  const content = run.definition.output.render({}, run.value)
  assert.equal(content[0].type, 'text')
  assert.equal(JSON.parse(content[0].text).media_id, MEDIA_ID)
  assert.doesNotMatch(content[0].text, new RegExp(TOKEN))
  assert.deepEqual(content[1], { type: 'file', attachment: { attachmentId: `sha256:${'c'.repeat(64)}`, name: run.attachments.saved[0].name, bytes: 4 } })
  assert.doesNotMatch(JSON.stringify([run.value, content]), /SECRET/, 'Key 不进结果')
  // 客户端投影与 audio_generate 的媒体卡同形；token 只在这里出现。
  const meta = run.definition.output.presentationMeta({}, run.value)
  lossless(meta)
  assert.deepEqual(meta, {
    provider: 'unisound', model: 'u2-tts', state: 'done', mediaId: MEDIA_ID, mediaType: 'audio/mpeg', usage: { characters: 4 },
    attachment: { attachmentId: `sha256:${'c'.repeat(64)}`, name: run.attachments.saved[0].name, bytes: 4, mediaType: 'audio/mpeg' },
    mediaUrl: `/api/unified-router/media/file?sessionId=sess-1&mediaId=${MEDIA_ID}&token=${TOKEN}`,
  })
  // 其余五个工具仍是纯文本输出，没有媒体投影。
  const others = run.tools.registered.filter(record => record.definition.name !== 'unisound_synthesize')
  assert.equal(others.length, 5)
  for (const record of others) {
    assert.equal(record.definition.output.presentationMeta, undefined)
    assert.deepEqual(Object.keys(record.definition.output).sort(), ['render', 'schema'])
  }
  assert.equal(run.definition.output.schema.additionalProperties, true)
  assert.deepEqual(unisoundToolSpecs().map(spec => spec.name), ['unisound_transcribe', 'unisound_list_voices', 'unisound_synthesize', 'unisound_clone_voice', 'unisound_parse_document', 'unisound_extract_image'])
  assert.ok(run.tools.registered.every(record => record.released), '注销函数释放全部工具')
})

test('云知声 TTS：pcm 产物入库前包 WAV 头，落盘的原始采样不变', async () => {
  const pcm = Buffer.alloc(3200)
  const run = await synthesizeFixture({ tts: pcm, args: { format: 'pcm', sample_rate: 16000 }, exec: { agent: { session: { id: 'sess-2' } } } })
  assert.equal(run.value.media_type, 'audio/wav')
  assert.equal(run.value.attachment_bytes, 3244)
  assert.equal(run.value.bytes, 3200, '旧字段仍描述落盘的原始产物')
  assert.deepEqual(run.file.bytes, pcm)
  assert.match(run.attachments.saved[0].name, /\.wav$/)
  const stored = run.attachments.saved[0].bytes
  assert.equal(stored.toString('ascii', 0, 4), 'RIFF')
  assert.equal(stored.toString('ascii', 8, 12), 'WAVE')
  assert.equal(stored.readUInt32LE(24), 16000)
  assert.equal(stored.readUInt32LE(40), 3200)
  assert.deepEqual(stored.subarray(44), pcm)
  assert.equal(run.binding.calls[0].mediaType, 'audio/wav')
  lossless(run.value)
})

test('云知声 TTS：没有绑定注入、没有会话、入库或绑定失败、调用方取消时都保持旧行为；无媒体时投影是空对象', async () => {
  const session = { agent: { session: { id: 'sess-3' } } }
  // 未注入绑定函数（旧宿主 / 模块缺席）：不建附件，结果与旧版完全相同。
  const legacy = await synthesizeFixture({ injectBinding: false, exec: session })
  assert.deepEqual(Object.keys(legacy.value).sort(), ['bytes', 'file', 'model', 'status', 'task_id', 'usage_characters', 'voice_id'])
  lossless(legacy.value)
  assert.equal(legacy.attachments.saved.length, 0)
  // 宿主把投影按 lossless JSON 校验：没有媒体时给空对象，不能是 undefined。
  assert.deepEqual(legacy.definition.output.presentationMeta({}, legacy.value), {})
  assert.deepEqual(JSON.parse(JSON.stringify(legacy.definition.output.presentationMeta({}, legacy.value))), {})
  assert.deepEqual(legacy.definition.output.render({}, legacy.value).map(block => block.type), ['text'])
  // 没有会话身份：无处绑定，不建附件。
  const noSession = await synthesizeFixture({ exec: {} })
  assert.equal('media_id' in noSession.value, false)
  assert.equal(noSession.attachments.saved.length, 0)
  assert.equal(noSession.binding.calls.length, 0)
  // 入库失败 / 绑定失败：合成已成功且已计费，调用仍返回成功，只是没有媒体字段。
  const saveFailed = await synthesizeFixture({ attachments: attachmentsFixture({ fail: true }), exec: session })
  assert.equal('media_id' in saveFailed.value, false)
  assert.equal(saveFailed.value.task_id, 'tts-1')
  assert.equal(saveFailed.binding.calls.length, 0)
  const bindingFailed = await synthesizeFixture({ binding: bindingFixture({ fail: true }), exec: session })
  assert.equal('media_id' in bindingFailed.value, false)
  assert.deepEqual(bindingFailed.file.bytes, Buffer.from([1, 2, 3]), '绑定失败不影响已落盘的产物')
  // 宿主不回显附件名：结果里不出现值为 undefined 的键。
  const unnamed = await synthesizeFixture({ attachments: attachmentsFixture({ name: false }), exec: session })
  assert.equal('attachment_name' in unnamed.value, false)
  lossless(unnamed.value)
  lossless(unnamed.definition.output.render({}, unnamed.value))
  lossless(unnamed.definition.output.presentationMeta({}, unnamed.value))
  // 绑定已存在时 token 为 null：仍返回 media_id，但客户端投影里没有播放地址。
  const reused = await synthesizeFixture({ binding: bindingFixture({ token: null }), exec: session })
  assert.equal(reused.value.media_id, MEDIA_ID)
  assert.equal('mediaUrl' in reused.definition.output.presentationMeta({}, reused.value), false)
  // 调用方在入库阶段取消：不追加附件，也不把已成功的合成报成失败。
  const controller = new AbortController()
  const canceled = await synthesizeFixture({ attachments: attachmentsFixture({ onChunk: () => controller.abort() }), exec: { ...session, signal: controller.signal } })
  assert.equal('media_id' in canceled.value, false)
  assert.equal(canceled.value.task_id, 'tts-1')
  assert.equal(canceled.binding.calls.length, 0)
})

test('云知声 TTS：只给 mediaBindingsDir 时经 media-bindings.js 创建真实绑定，记录只存 token 的 hash', async t => {
  const root = await tempDir(t)
  const stateDir = join(root, 'state')
  const attachments = attachmentsFixture()
  const wf = unisoundFetch({ tts: Buffer.from([9, 8, 7]) })
  const tools = toolsStub()
  const dispose = await registerUnisoundTools({
    tools, resolveKey: async () => UNISOUND_KEY, fetchImpl: wf.impl, outputDir: join(stateDir, 'unisound-tools-output'), attachments, defineTool,
    mediaBindingsDir: stateDir,
  })
  t.after(dispose)
  const definition = tools.registered.find(record => record.definition.name === 'unisound_synthesize').definition
  const value = await definition.execute({ text: '你好', voice_id: 'sys-1' }, { signal: undefined, agent: { session: { id: 'sess-4' } } })
  assert.match(value.media_id, /^[0-9a-f-]{36}$/)
  const meta = definition.output.presentationMeta({}, value)
  assert.equal(meta.mediaId, value.media_id)
  const record = await createMediaBindings({ dir: stateDir }).read(value.media_id)
  assert.equal(record.sessionId, 'sess-4')
  assert.equal(record.mediaType, 'audio/mpeg')
  const token = new URL(meta.mediaUrl, 'https://local').searchParams.get('token')
  const tokenHash = (await import('node:crypto')).createHash('sha256').update(token).digest('hex')
  assert.ok(record.tokenHashes.includes(tokenHash))
  const stored = await readFile(join(stateDir, 'media-bindings', `${value.media_id}.json`), 'utf8')
  assert.equal(stored.includes(token), false, 'token 原文不落盘')
  assert.equal(stored.includes(UNISOUND_KEY), false, 'Key 不落盘')
})

/* ------------------------- 云知声宿主语音 provider ------------------------- */

function mockSpeechService() {
  const providers = new Map()
  return {
    providers,
    register(provider) {
      if (providers.has(provider.info.id)) throw new Error(`already registered: ${provider.info.id}`)
      providers.set(provider.info.id, provider)
      return async () => { providers.delete(provider.info.id) }
    },
  }
}

async function speechEntry(t, { fetchOptions = {}, dir, now, ...overrides } = {}) {
  const state = { toolsEnabled: true, mediaEnabled: true, ...overrides }
  const wf = unisoundFetch(fetchOptions)
  const outputDir = dir ?? await tempDir(t)
  const entry = await createUnisoundSpeechProvider({
    resolveContexts: async () => [{ id: 'key-scope', key: UNISOUND_KEY }],
    isEnabled: () => state.mediaEnabled,
    ...(state.toolsEnabled === undefined ? {} : { isToolsEnabled: () => state.toolsEnabled }),
    fetchImpl: wf.impl,
    outputDir,
    ...(now ? { now } : {}),
  })
  return { entry, wf, state, outputDir }
}

test('云知声 speech provider：注册时经现有 listVoices 查音色；开关 = 语音能力许可 且 旧工具开关', async t => {
  const { entry, wf, state } = await speechEntry(t)
  assert.equal(entry.id, 'unisound')
  assert.equal(entry.title, '云知声')
  assert.deepEqual({ ...entry.modalities }, { audio: true })
  assert.equal(entry.audio, undefined, '没有通用 audio 分支：音频仍由旧六工具调用')
  assert.equal(entry.video, undefined)
  assert.equal(Object.isFrozen(entry), true)
  // 音色表来自上游音色查询（系统音色在前、克隆音色在后），只在注册时查一次。
  assert.deepEqual([...entry.speech.tts.voices], ['sys-1', 'clone-1'])
  assert.equal(wf.requests.filter(r => r.url.endsWith('/v1/audio/voices/query')).length, 1)
  assert.equal(postsTo(wf, /\/v1\/audio\/speech\/tasks$/).length, 0, '查询音色不触发合成')
  assert.equal(entry.speech.tts.sampleRate, 32000)
  assert.equal(entry.speech.tts.maxCharacters, 20_000, '取克隆音色的上限（两种音色都可能被选中）')
  const asrLanguages = unisoundToolSpecs().find(spec => spec.name === 'unisound_transcribe').parameters.language.enum
  assert.deepEqual([...entry.speech.asr.languages], [...asrLanguages])
  assert.ok(!entry.speech.asr.languages.includes('auto'), 'auto 由运行时语音控制器统一补入')
  // 开关是两重的：旧工具开关 与 语音能力许可 缺一不可。
  assert.equal(entry.isEnabled('audio'), true)
  state.toolsEnabled = false
  assert.equal(entry.isEnabled('audio'), false, '旧工具关闭时宿主语音不可用')
  state.toolsEnabled = true
  state.mediaEnabled = false
  assert.equal(entry.isEnabled('audio'), false, '语音能力未许可时宿主语音不可用')
  state.mediaEnabled = true
  assert.equal(entry.isEnabled('audio'), true)
  // 管理器未注入旧工具开关：拿不到开关状态就不启用。
  const unmanaged = await speechEntry(t, { toolsEnabled: undefined })
  assert.equal(unmanaged.entry.isEnabled('audio'), false)
  await assert.rejects(() => createUnisoundSpeechProvider({}), /声明无效/)
})

test('云知声 speech provider：经运行时语音控制器注册为宿主 TTS / ASR；旧工具关闭时退出 roster；音色查询失败只影响 TTS', async t => {
  const { entry, state } = await speechEntry(t)
  const tts = mockSpeechService()
  const asr = mockSpeechService()
  const controller = createMediaSpeechController({ listEntries: () => [entry], logger: { warn() {} } })
  t.after(() => controller.dispose())
  await controller.attachTts(tts)
  await controller.attachAsr(asr)
  assert.deepEqual(controller.registeredTtsIds(), ['unified-router:unisound'])
  assert.deepEqual(controller.registeredAsrIds(), ['unified-router:unisound'])
  assert.deepEqual(tts.providers.get('unified-router:unisound').info, {
    id: 'unified-router:unisound', name: '云知声', location: 'cloud',
    audio: { encoding: 'pcm-s16le', sampleRate: 32000 }, maxCharacters: 20_000, voices: ['sys-1', 'clone-1'],
  })
  const asrInfo = asr.providers.get('unified-router:unisound').info
  assert.equal(asrInfo.id, 'unified-router:unisound')
  assert.ok(asrInfo.languages.includes('auto') && asrInfo.languages.includes('zh-CN'))
  // 旧工具关闭：两类 provider 都注销；重新打开后再注册。
  state.toolsEnabled = false
  await controller.refresh()
  assert.deepEqual(controller.registeredTtsIds(), [])
  assert.deepEqual(controller.registeredAsrIds(), [])
  assert.equal(tts.providers.size, 0)
  state.toolsEnabled = true
  await controller.refresh()
  assert.deepEqual(controller.registeredTtsIds(), ['unified-router:unisound'])
  // 音色查询失败：宿主要求非空音色表，TTS 本次不注册；语音输入不依赖音色，照常注册。
  const degraded = await speechEntry(t, { fetchOptions: { voices: () => new Response('upstream down', { status: 500 }) } })
  assert.deepEqual([...degraded.entry.speech.tts.voices], [])
  const degradedTts = mockSpeechService()
  const degradedAsr = mockSpeechService()
  const degradedController = createMediaSpeechController({ listEntries: () => [degraded.entry], logger: { warn() {} } })
  t.after(() => degradedController.dispose())
  await degradedController.attachTts(degradedTts)
  await degradedController.attachAsr(degradedAsr)
  assert.deepEqual(degradedController.registeredTtsIds(), [])
  assert.deepEqual(degradedController.registeredAsrIds(), ['unified-router:unisound'])
})

test('云知声 speech provider：闸关闭时不发音色请求；查询失败后恢复授权可重新查询并注册', async t => {
  const voiceCalls = wf => wf.requests.filter(r => r.url.endsWith('/v1/audio/voices/query')).length
  const voicesOk = () => jsonResponse({ base_resp: { status_code: 0 }, system_voice: [{ voice_id: 'sys-1' }], voice_cloning: [{ voice_id: 'clone-1' }] })
  // 语音能力未许可 / 旧工具关闭：注册与后续的鉴权解析都不触碰上游。
  for (const gate of [{ mediaEnabled: false }, { toolsEnabled: false }]) {
    const { entry, wf } = await speechEntry(t, gate)
    assert.equal(entry.isEnabled('audio'), false)
    assert.deepEqual([...entry.speech.tts.voices], [])
    assert.equal(wf.requests.length, 0, '闸关闭时不发任何请求')
    await entry.resolveContexts()
    assert.equal(wf.requests.length, 0, '闸关闭时鉴权解析也不发请求')
  }

  // 首次查询失败：空表不会被永久缓存。
  let mode = 'fail'
  const clock = { t: 1_000_000 }
  const { entry, wf, state } = await speechEntry(t, {
    now: () => clock.t,
    fetchOptions: { voices: () => (mode === 'fail' ? new Response('upstream down', { status: 500 }) : voicesOk()) },
  })
  assert.equal(voiceCalls(wf), 1, '授权有效时注册查询一次')
  assert.deepEqual([...entry.speech.tts.voices], [])
  const tts = mockSpeechService()
  const controller = createMediaSpeechController({ listEntries: () => [entry], logger: { warn() {} } })
  t.after(() => controller.dispose())
  await controller.attachTts(tts)
  assert.deepEqual(controller.registeredTtsIds(), [], '没有音色表时不注册朗读')
  // 退避期内即使上游已恢复也不重复请求。
  mode = 'ok'
  await controller.refresh()
  assert.equal(voiceCalls(wf), 1, '失败后的退避期内不重试')
  assert.deepEqual(controller.registeredTtsIds(), [])
  // 退避期过后：宿主 roster 刷新 → 鉴权解析 → 重新查询 → 注册成功。
  clock.t += 15_000
  await controller.refresh()
  assert.equal(voiceCalls(wf), 2)
  assert.deepEqual(controller.registeredTtsIds(), ['unified-router:unisound'])
  assert.deepEqual([...tts.providers.get('unified-router:unisound').info.voices], ['sys-1', 'clone-1'])
  // 已有音色表：后续刷新不再请求；闸关闭后鉴权解析也不请求，缓存的音色表保留。
  await controller.refresh()
  assert.equal(voiceCalls(wf), 2, '查询成功后沿用缓存')
  state.toolsEnabled = false
  await entry.resolveContexts()
  assert.equal(voiceCalls(wf), 2, '旧工具关闭后不再发请求')
  assert.deepEqual([...entry.speech.tts.voices], ['sys-1', 'clone-1'])
  state.toolsEnabled = true

  // 上游回空表同样视为未就绪：退避后重试；并发的鉴权解析只发一次请求。
  let emptyMode = 'empty'
  const slow = { second: null }
  slow.second = await speechEntry(t, {
    now: () => clock.t,
    fetchOptions: {
      voices: async () => {
        if (emptyMode === 'empty') return jsonResponse({ base_resp: { status_code: 0 }, system_voice: [], voice_cloning: [] })
        await new Promise(resolve => setTimeout(resolve, 20))
        return voicesOk()
      },
    },
  })
  assert.equal(voiceCalls(slow.second.wf), 1)
  assert.deepEqual([...slow.second.entry.speech.tts.voices], [])
  clock.t += 15_000
  emptyMode = 'ok'
  const contexts = await Promise.all([slow.second.entry.resolveContexts(), slow.second.entry.resolveContexts(), slow.second.entry.resolveContexts()])
  assert.ok(contexts.every(list => list.length === 1 && list[0].key === UNISOUND_KEY), '鉴权解析照常返回上下文')
  assert.equal(voiceCalls(slow.second.wf), 2, '并发重试合并为一次请求')
  assert.deepEqual([...slow.second.entry.speech.tts.voices], ['sys-1', 'clone-1'])
  assert.deepEqual(Object.isFrozen(slow.second.entry.speech.tts.voices), true)
})

test('云知声宿主语音的出站闸竞态：鉴权解析、音色查询、上传或轮询期间关闸，都不再创建计费任务或继续出站', async t => {
  let armed = null // 'contexts' | 'voices' | 'upload' | 'poll'：在哪一步把旧工具开关关掉
  const state = { toolsEnabled: true }
  const outputDir = await tempDir(t)
  const wf = unisoundFetch({
    onRequest: url => {
      if (armed === 'voices' && url.endsWith('/v1/audio/voices/query')) state.toolsEnabled = false
      if (armed === 'upload' && url.endsWith('/v1/files/upload')) state.toolsEnabled = false
      if (armed === 'poll' && url.includes('/v1/audio/speech/tasks?')) state.toolsEnabled = false
    },
  })
  const entry = await createUnisoundSpeechProvider({
    resolveContexts: async () => {
      if (armed === 'contexts') state.toolsEnabled = false
      return [{ id: 'key-scope', key: UNISOUND_KEY }]
    },
    isEnabled: () => true,
    isToolsEnabled: () => state.toolsEnabled,
    fetchImpl: wf.impl,
    outputDir,
  })
  const tts = mockSpeechService()
  const asr = mockSpeechService()
  const controller = createMediaSpeechController({ listEntries: () => [entry], logger: { warn() {} } })
  t.after(() => controller.dispose())
  await controller.attachTts(tts)
  await controller.attachAsr(asr)
  const ttsProvider = tts.providers.get('unified-router:unisound')
  const asrProvider = asr.providers.get('unified-router:unisound')
  const signal = () => new AbortController().signal
  const speak = async () => { for await (const chunk of ttsProvider.synthesize({ text: '你好', voice: 'sys-1' }, signal())) void chunk }
  const speechPosts = () => postsTo(wf, /\/v1\/audio\/speech\/tasks$/).length
  const asrPosts = () => postsTo(wf, /\/v1\/audio\/asr\/tasks$/).length
  const downloads = () => wf.requests.filter(r => r.url.includes('/v1/files/retrieve_content')).length
  assert.equal(speechPosts() + asrPosts(), 0, '注册阶段不创建任何任务')

  // 鉴权解析期间关闸：client 都不创建，零出站。
  armed = 'contexts'
  let before = wf.requests.length
  await assert.rejects(speak, /未启用/)
  await assert.rejects(() => asrProvider.transcribe({ audio: WAV, language: 'auto' }, signal()), /未启用/)
  assert.equal(wf.requests.length, before, '关闸后一个请求都不发')
  state.toolsEnabled = true

  // 音色查询期间关闸：查询之后不再创建合成任务，预留的产物回滚。
  armed = 'voices'
  before = wf.requests.length
  await assert.rejects(speak, /未启用/)
  assert.equal(wf.requests.length, before + 1, '只发出了音色查询')
  assert.equal(speechPosts(), 0, '不创建计费任务')
  assert.equal(downloads(), 0)
  assert.deepEqual(await readdir(outputDir), [], '预留的输出已回滚')
  state.toolsEnabled = true

  // 上传期间关闸：上传之后不再创建转写任务，临时 WAV 清理。
  armed = 'upload'
  before = wf.requests.length
  await assert.rejects(() => asrProvider.transcribe({ audio: WAV, language: 'auto' }, signal()), /未启用/)
  assert.equal(wf.requests.length, before + 1, '只发出了上传')
  assert.equal(asrPosts(), 0, '不创建计费任务')
  assert.deepEqual(await readdir(outputDir), [], '临时 WAV 已清理')
  state.toolsEnabled = true

  // 任务已创建后关闸（轮询期间）：不再继续出站，预留的产物回滚。
  armed = 'poll'
  await assert.rejects(speak, /未启用/)
  assert.equal(speechPosts(), 1, '关闸前已创建的任务只有这一个')
  assert.equal(downloads(), 0, '关闸后不再下载')
  assert.deepEqual(await readdir(outputDir), [], '预留的输出已回滚')
  state.toolsEnabled = true

  // 对照：不关闸时同一流程完整走通。
  armed = null
  const chunks = []
  for await (const chunk of ttsProvider.synthesize({ text: '你好', voice: 'sys-1' }, signal())) chunks.push(Buffer.from(chunk))
  assert.deepEqual(Buffer.concat(chunks), Buffer.from([1, 2, 3]))
  assert.equal(speechPosts(), 2)
  assert.equal((await asrProvider.transcribe({ audio: WAV, language: 'auto' }, signal())).text, '你好 世界')
  assert.equal(asrPosts(), 1)
})

test('云知声宿主语音的凭据竞态：解析、音色查询、上传或轮询期间换 Key 都不创建任务；之后的调用改用新 Key', async t => {
  const OLD = 'sk-unisound-OLD-0001'
  const NEXT = 'sk-unisound-NEXT-0002'
  // 与管理器的 keyScope 同口径：作用域 id 由 Key 派生，换 Key 即换作用域。
  const scopeOf = key => createHash('sha256').update(key).digest('hex').slice(0, 12)
  const creds = { key: OLD, scope: null }
  let armed = null // 'contexts' | 'voices' | 'upload' | 'poll'：在哪一步换 Key
  const outputDir = await tempDir(t)
  const wf = unisoundFetch({
    onRequest: url => {
      if (armed === 'voices' && url.endsWith('/v1/audio/voices/query')) creds.key = NEXT
      if (armed === 'upload' && url.endsWith('/v1/files/upload')) creds.key = NEXT
      if (armed === 'poll' && url.includes('/v1/audio/speech/tasks?')) creds.key = NEXT
    },
  })
  const entry = await createUnisoundSpeechProvider({
    resolveContexts: async () => {
      const context = { id: creds.scope ?? scopeOf(creds.key), key: creds.key }
      // 鉴权解析期间换 Key：返回的仍是旧 Key 的上下文，但返回时凭据已经变了。
      if (armed === 'contexts') creds.key = NEXT
      return [context]
    },
    isEnabled: () => true,
    isToolsEnabled: () => true,
    fetchImpl: wf.impl,
    outputDir,
  })
  const tts = mockSpeechService()
  const asr = mockSpeechService()
  const controller = createMediaSpeechController({ listEntries: () => [entry], logger: { warn() {} } })
  t.after(() => controller.dispose())
  await controller.attachTts(tts)
  await controller.attachAsr(asr)
  const ttsProvider = tts.providers.get('unified-router:unisound')
  const asrProvider = asr.providers.get('unified-router:unisound')
  const signal = () => new AbortController().signal
  const speak = async () => { for await (const chunk of ttsProvider.synthesize({ text: '你好', voice: 'sys-1' }, signal())) void chunk }
  const speechPosts = () => postsTo(wf, /\/v1\/audio\/speech\/tasks$/)
  const asrPosts = () => postsTo(wf, /\/v1\/audio\/asr\/tasks$/)
  const downloads = () => wf.requests.filter(r => r.url.includes('/v1/files/retrieve_content')).length

  // 鉴权解析期间换 Key：拿旧上下文去创建 client 时即被拒绝，零出站。
  armed = 'contexts'
  let before = wf.requests.length
  await assert.rejects(speak, /凭据已变化/)
  creds.key = OLD // 上一步已把 Key 换掉：还原后单独验证转写路径
  await assert.rejects(() => asrProvider.transcribe({ audio: WAV, language: 'auto' }, signal()), /凭据已变化/)
  assert.equal(wf.requests.length, before, '作用域不符时一个请求都不发')
  creds.key = OLD

  // 音色查询期间换 Key：查询之后不再创建合成任务，预留的产物回滚。
  armed = 'voices'
  before = wf.requests.length
  await assert.rejects(speak, /凭据已变化/)
  assert.equal(wf.requests.length, before + 1, '只发出了音色查询')
  assert.equal(wf.requests.at(-1).headers.authorization, `Bearer ${OLD}`, '换 Key 之前发出的请求仍带旧 Key')
  assert.equal(speechPosts().length, 0, '不创建计费任务')
  assert.deepEqual(await readdir(outputDir), [])
  creds.key = OLD

  // 上传期间换 Key：上传之后不再创建转写任务，临时 WAV 清理。
  armed = 'upload'
  before = wf.requests.length
  await assert.rejects(() => asrProvider.transcribe({ audio: WAV, language: 'auto' }, signal()), /凭据已变化/)
  assert.equal(wf.requests.length, before + 1, '只发出了上传')
  assert.equal(asrPosts().length, 0, '不创建计费任务')
  assert.deepEqual(await readdir(outputDir), [], '临时 WAV 已清理')
  creds.key = OLD

  // 任务已创建后换 Key（轮询期间）：不再用旧 Key 继续出站，预留的产物回滚。
  armed = 'poll'
  await assert.rejects(speak, /凭据已变化/)
  assert.equal(speechPosts().length, 1, '换 Key 前已创建的任务只有这一个')
  assert.equal(downloads(), 0, '换 Key 后不再下载')
  assert.deepEqual(await readdir(outputDir), [], '预留的输出已回滚')

  // 作用域不一致（拿到的上下文不是当前这一份）：即使 Key 相同也拒绝。
  armed = null
  before = wf.requests.length
  await assert.rejects(async () => {
    for await (const chunk of entry.speech.tts.synthesize({ text: '你好', voice: 'sys-1' }, { id: 'stale-scope', key: NEXT }, signal())) void chunk
  }, /凭据已变化/)
  await assert.rejects(() => entry.speech.asr.transcribe({ audio: WAV, language: 'auto' }, { id: 'stale-scope', key: NEXT }, signal()), /凭据已变化/)
  assert.equal(wf.requests.length, before)

  // 换 Key 之后的下一次调用：按新凭据完整走通，请求带新 Key。
  const chunks = []
  for await (const chunk of ttsProvider.synthesize({ text: '你好', voice: 'sys-1' }, signal())) chunks.push(Buffer.from(chunk))
  assert.deepEqual(Buffer.concat(chunks), Buffer.from([1, 2, 3]))
  assert.equal(speechPosts().length, 2)
  assert.equal(speechPosts().at(-1).headers.authorization, `Bearer ${NEXT}`)
  assert.equal((await asrProvider.transcribe({ audio: WAV, language: 'auto' }, signal())).text, '你好 世界')
  assert.equal(asrPosts().at(-1).headers.authorization, `Bearer ${NEXT}`)
  assert.equal(wf.requests.slice(before).some(r => r.headers?.authorization === `Bearer ${OLD}`), false, '换 Key 后没有任何请求再带旧 Key')
})

test('云知声宿主语音：最后一次凭据解析期间关闸时零出站；真正发出请求前另有一道同步复核', async t => {
  const state = { toolsEnabled: true }
  let resolves = 0
  let checks = 0
  let armed = null // { kind: 'resolve' | 'fetch-window', at }: 第 at 次凭据解析 / 授权检查返回后关闸
  const outputDir = await tempDir(t)
  const wf = unisoundFetch()
  const fetchLog = []
  const entry = await createUnisoundSpeechProvider({
    resolveContexts: async () => {
      const context = { id: 'key-scope', key: UNISOUND_KEY }
      resolves += 1
      if (armed?.kind === 'resolve' && resolves === armed.at) state.toolsEnabled = false
      return [context]
    },
    isEnabled: () => true,
    isToolsEnabled: () => {
      const open = state.toolsEnabled
      checks += 1
      // 这次检查仍然回答「开」，但之后闸已关闭：用来命中「检查通过之后、真正 fetch 之前」的窗口。
      if (armed?.kind === 'fetch-window' && checks === armed.at) state.toolsEnabled = false
      return open
    },
    fetchImpl: async (url, init) => {
      // 不变量：真正出站时闸必须是开的。
      assert.equal(state.toolsEnabled, true, '闸关闭时不得发出请求')
      fetchLog.push({ resolves, checks })
      return wf.impl(url, init)
    },
    outputDir,
  })
  const tts = mockSpeechService()
  const asr = mockSpeechService()
  const controller = createMediaSpeechController({ listEntries: () => [entry], logger: { warn() {} } })
  t.after(() => controller.dispose())
  await controller.attachTts(tts)
  await controller.attachAsr(asr)
  const signal = () => new AbortController().signal
  const speak = async () => { for await (const chunk of tts.providers.get('unified-router:unisound').synthesize({ text: '你好', voice: 'sys-1' }, signal())) void chunk }
  const hear = () => asr.providers.get('unified-router:unisound').transcribe({ audio: WAV, language: 'auto' }, signal())
  // 先做一次不关闸的调用，量出「首个请求发出前」最后一次凭据解析、以及 fetch 之前那次授权检查的位置。
  const measure = async action => {
    const mark = { resolves, checks }
    fetchLog.length = 0
    await action()
    assert.ok(fetchLog.length >= 1, '对照调用应有出站请求')
    return { lastResolve: fetchLog[0].resolves - mark.resolves, beforeFetch: fetchLog[0].checks - mark.checks - 1 }
  }
  const run = async (label, action, kind, at) => {
    const start = wf.requests.length
    armed = { kind, at }
    await assert.rejects(action, /未启用/, label)
    assert.equal(wf.requests.length, start, `${label}：零出站`)
    assert.deepEqual(await readdir(outputDir), [], `${label}：不留下产物`)
    armed = null
    state.toolsEnabled = true
  }
  for (const [label, action] of [['朗读', speak], ['转写', hear]]) {
    const positions = await measure(action)
    assert.ok(positions.lastResolve >= 1 && positions.beforeFetch >= 1, `${label}：首个请求前确有解析与检查`)
    await run(`${label}：最后一次凭据解析期间关闸`, action, 'resolve', resolves + positions.lastResolve)
    await run(`${label}：检查通过之后、真正发出请求之前关闸`, action, 'fetch-window', checks + positions.beforeFetch)
  }
  // 关闸只影响那一次调用：之后的调用照常完成。
  await speak()
  assert.equal(postsTo(wf, /\/v1\/audio\/speech\/tasks$/).length, 2, '只有对照调用与最后的调用各创建一次任务，被拒的调用不创建')
})

test('宿主朗读：复用现有合成流程以 pcm 输出，流式读出后清理临时文件，只合成一次', async t => {
  const pcm = Buffer.alloc(200_000, 7)
  const { entry, wf, outputDir } = await speechEntry(t, { fetchOptions: { tts: pcm } })
  const tts = mockSpeechService()
  const controller = createMediaSpeechController({ listEntries: () => [entry], logger: { warn() {} } })
  t.after(() => controller.dispose())
  await controller.attachTts(tts)
  const provider = tts.providers.get('unified-router:unisound')
  const controller2 = new AbortController()
  const chunks = []
  for await (const chunk of provider.synthesize({ text: '你好', voice: 'sys-1' }, controller2.signal)) chunks.push(Buffer.from(chunk))
  assert.deepEqual(Buffer.concat(chunks), pcm, '读出的就是同一次合成落盘的采样')
  assert.ok(chunks.length >= 2, '按块流式读取，不整份一次给出')
  assert.equal(postsTo(wf, /\/v1\/audio\/speech\/tasks$/).length, 1, '只合成一次')
  const create = postsTo(wf, /\/v1\/audio\/speech\/tasks$/)[0]
  assert.equal(create.headers.authorization, `Bearer ${UNISOUND_KEY}`)
  assert.deepEqual(JSON.parse(create.body), {
    model: 'u2-tts', text: '你好',
    voice_setting: { voice_id: 'sys-1', speed: 50, volume: 50, pitch: 50, bright: 50, language: 'zh' },
    audio_setting: { audio_sample_rate: 32000, format: 'pcm', channel: 1 },
  })
  assert.deepEqual(await readdir(outputDir), [], '临时产物在流结束后删除')

  // 调用方中途取消：流终止，临时文件同样被清理。
  let pulls = 0
  const aborted = await speechEntry(t, { dir: outputDir, fetchOptions: {
    tts: pcm,
    download: () => new Response(new ReadableStream({
      pull(stream) {
        pulls += 1
        // 约 12 MB：落盘产物足够大，流式读取会分成多块，中途取消才会发生在读取过程中。
        if (pulls <= 200) stream.enqueue(new Uint8Array(65536))
        else stream.close()
      },
    })),
  } })
  const abortTts = mockSpeechService()
  const abortController = createMediaSpeechController({ listEntries: () => [aborted.entry], logger: { warn() {} } })
  t.after(() => abortController.dispose())
  await abortController.attachTts(abortTts)
  const aborting = new AbortController()
  await assert.rejects(async () => {
    for await (const chunk of abortTts.providers.get('unified-router:unisound').synthesize({ text: '你好', voice: 'sys-1' }, aborting.signal)) {
      aborting.abort()
    }
  }, { name: 'AbortError' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(await readdir(outputDir), [], '取消后不留下临时文件')
})

test('宿主语音输入：WAV 写入临时文件后复用现有转写流程，返回 text / audioSeconds / inferenceSeconds 并清理', async t => {
  const { entry, wf, outputDir } = await speechEntry(t)
  const asr = mockSpeechService()
  const controller = createMediaSpeechController({ listEntries: () => [entry], logger: { warn() {} } })
  t.after(() => controller.dispose())
  await controller.attachAsr(asr)
  const provider = asr.providers.get('unified-router:unisound')
  const result = await provider.transcribe({ audio: WAV, language: 'auto' }, new AbortController().signal)
  assert.deepEqual(result, { text: '你好 世界', audioSeconds: 12, inferenceSeconds: result.inferenceSeconds })
  assert.ok(result.inferenceSeconds >= 0)
  // 上传的是临时目录里的 WAV；创建任务时不指定语言（自动识别）。
  const upload = wf.requests.find(r => r.url.endsWith('/v1/files/upload'))
  assert.equal(upload.headers.authorization, `Bearer ${UNISOUND_KEY}`)
  const create = postsTo(wf, /\/v1\/audio\/asr\/tasks$/)[0]
  assert.deepEqual(JSON.parse(create.body), {
    model: 'u2-asr', format: 'wav', sample_rate: 16000, enable_auto_lang: true, enable_itn: true,
    channel: 1, enable_speaker: false, word_info: false, file_id: 42,
  })
  assert.deepEqual(await readdir(outputDir), [], '临时 WAV 在转写结束后删除')
  // 语言提示：上游语言代码原样发送；短码只在能唯一对应时采用；不支持的本地拒绝。
  assert.equal(JSON.parse(postsTo(wf, /\/v1\/audio\/asr\/tasks$/).at(-1).body).language, undefined)
  await provider.transcribe({ audio: WAV, language: 'zh-CN' }, new AbortController().signal)
  assert.equal(JSON.parse(postsTo(wf, /\/v1\/audio\/asr\/tasks$/).at(-1).body).language, 'zh-CN')
  await provider.transcribe({ audio: WAV, language: 'en' }, new AbortController().signal)
  assert.equal(JSON.parse(postsTo(wf, /\/v1\/audio\/asr\/tasks$/).at(-1).body).language, 'en-US')
  const before = wf.requests.length
  await assert.rejects(() => provider.transcribe({ audio: WAV, language: 'xx' }, new AbortController().signal), /不支持的识别语言/)
  await assert.rejects(() => provider.transcribe({ audio: new Uint8Array(0), language: 'auto' }, new AbortController().signal), /没有可识别的音频/)
  await assert.rejects(() => provider.transcribe({ audio: new Uint8Array(64 * 1024 * 1024 + 1), language: 'auto' }, new AbortController().signal), /超过大小上限/)
  // 不是 WAV 的字节在现有转写流程的文件头校验处被拒，不产生上传。
  await assert.rejects(() => provider.transcribe({ audio: Buffer.from('<svg/>'), language: 'auto' }, new AbortController().signal), /格式不符/)
  assert.equal(wf.requests.length, before, '本地拒绝不访问上游')
  assert.deepEqual(await readdir(outputDir), [])
})

/* --------------------- 经共享执行器的离线串联（真实 provider） --------------------- */

const sseResponse = events => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
const authedAs = key => call => {
  assert.equal(call.init.headers.authorization, `Bearer ${key}`, '鉴权头由执行器统一加')
  assert.equal(call.init.redirect, 'error')
}
const anonymous = call => {
  assert.equal(call.init.headers.authorization, undefined, '结果下载不带凭据')
  assert.equal(call.init.redirect, 'error')
  assert.equal(call.init.credentials, 'omit')
}

// 用运行时的真实执行器 + 真实注册表跑渠道 entry；fetch 按 URL 路由到官方响应形状的夹具。
async function chain(t, { entries, handlers, env = {} }) {
  const dir = await tempDir(t)
  __resetMediaProviders()
  t.after(__resetMediaProviders)
  for (const entry of entries) registerMediaProvider(entry)
  const attachments = mockAttachments()
  const tools = mockTools()
  const fetchImpl = mockFetch(handlers)
  const taskStore = createMediaTaskStore({ dir })
  const dispose = registerMediaTools({
    tools, defineTool: definition => definition, attachments, fetchImpl,
    intentStore: createMediaIntentStore({ dir }), taskStore, bindings: createMediaBindings({ dir }),
    lookupEntry: async id => listMediaProviders().find(entry => entry.id === id),
    logger: { warn() {} }, env,
  })
  t.after(dispose)
  return { tools, attachments, fetchImpl, taskStore }
}

test('串联：Step TTS 二进制、百炼 TTS 经 URL 无凭据下载、Step ASR 的 SSE、百炼 ASR 的 JSON；显式模型不存在直接报错', async t => {
  const wavUrl = 'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a/b.wav?Expires=1&Signature=x'
  const { tools, attachments, fetchImpl } = await chain(t, {
    entries: [await bailian(), await stepfun()],
    handlers: [
      { match: 'https://api.stepfun.com/step_plan/v1/audio/speech', respond: () => new Response(MP3, { headers: { 'content-type': 'audio/mpeg' } }) },
      { match: 'https://api.stepfun.com/step_plan/v1/audio/asr/sse', respond: () => sseResponse([{ type: 'transcript.text.delta', delta: '你好' }, { type: 'transcript.text.done', text: '你好 世界' }]) },
      { match: /SpeechSynthesizer$/, respond: () => jsonResponse({ output: { audio: { url: wavUrl, expires_at: 1900000000 } }, usage: { characters: 2 } }) },
      { match: /dashscope-result-bj\.oss-cn-beijing\.aliyuncs\.com\/a\/b\.wav/, respond: () => new Response(WAV, { headers: { 'content-type': 'audio/wav' } }) },
      { match: /multimodal-generation\/generation$/, respond: () => jsonResponse({ output: { text: '识别文本', sentence: { words: [{ text: '识别' }] } }, usage: { duration: 6 } }) },
    ],
  })
  const generate = tools.registered.get(AUDIO_GENERATE_TOOL)
  const transcribe = tools.registered.get(AUDIO_TRANSCRIBE_TOOL)

  // Step TTS：二进制响应 → 会话附件 + done 绑定；token 只进 presentationMeta。
  let value = await generate.execute({ text: '今天天气不错', model: 'stepfun/stepaudio-2.5-tts', emotion: '温柔' }, mockExec())
  lossless(value)
  assert.equal(value.provider, 'stepfun')
  assert.equal(value.model, 'stepaudio-2.5-tts')
  assert.equal(value.audio.mediaType, 'audio/mpeg')
  assert.equal('usage' in value, false, '二进制响应没有用量字段：不写 usage 键')
  authedAs(KEY)(fetchImpl.calls.at(-1))
  assert.deepEqual(JSON.parse(fetchImpl.calls.at(-1).init.body), { model: 'stepaudio-2.5-tts', input: '今天天气不错', voice: 'cixingnansheng', response_format: 'mp3', sample_rate: 24000, instruction: '温柔' })
  const ttsMeta = generate.output.presentationMeta({}, value)
  assert.match(ttsMeta.mediaUrl, /\/api\/unified-router\/media\/file\?sessionId=session-1&mediaId=.*&token=[0-9a-f]{64}$/)
  assert.equal(JSON.stringify(generate.output.render({}, value)).includes(ttsMeta.mediaUrl.split('token=')[1]), false, 'token 不进模型可见文本')
  assert.deepEqual(attachments.files.get(value.audio.attachmentId), MP3)

  // 百炼 TTS：JSON 给出音频地址 → 无凭据下载官方结果主机上的文件。
  value = await generate.execute({ text: '你好', model: 'bailian/qwen-audio-3.0-tts-plus', format: 'wav' }, mockExec())
  lossless(value)
  assert.equal(value.provider, 'bailian')
  assert.equal(value.audio.mediaType, 'audio/wav')
  assert.deepEqual(value.usage, { characters: 2 })
  authedAs(KEY)(fetchImpl.calls.at(-2))
  anonymous(fetchImpl.calls.at(-1))
  assert.equal(fetchImpl.calls.at(-1).url.startsWith('https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/'), true, 'http 结果地址升为 HTTPS')

  // Step ASR：会话附件 → Base64 → SSE 事件流。
  const fileId = 'sha256:' + 'a'.repeat(64)
  attachments.files.set(fileId, WAV)
  const exec = mockExec({ session: mockSession('session-1', [{ role: 'user', content: [{ type: 'file', attachment: { attachmentId: fileId, bytes: WAV.length, name: 'clip.wav', mediaType: 'audio/wav' } }] }]) })
  value = await transcribe.execute({ attachment_id: fileId, model: 'stepfun/stepaudio-2.5-asr', language: 'zh' }, exec)
  lossless(value)
  assert.deepEqual(value, { provider: 'stepfun', model: 'stepaudio-2.5-asr', operation: 'transcribe', text: '你好 世界' })
  authedAs(KEY)(fetchImpl.calls.at(-1))
  assert.equal(fetchImpl.calls.at(-1).init.headers.accept, 'text/event-stream')
  assert.deepEqual(JSON.parse(fetchImpl.calls.at(-1).init.body), { audio: { data: WAV.toString('base64'), input: { transcription: { model: 'stepaudio-2.5-asr', language: 'zh' }, format: { type: 'wav' } } } })

  // 百炼 ASR：Data URI → JSON。
  value = await transcribe.execute({ attachment_id: fileId, model: 'bailian/qwen-audio-3.0-asr-flash' }, exec)
  lossless(value)
  assert.equal(value.text, '识别文本')
  assert.equal(value.durationSeconds, 6)
  assert.ok(value.details)

  // 显式模型不存在：不静默换成别的计费模型。
  const callsBefore = fetchImpl.calls.length
  await assert.rejects(() => generate.execute({ text: 'x', model: 'bailian/qwen-audio-3.0-asr-flash' }, mockExec()), /模型无效/)
  await assert.rejects(() => transcribe.execute({ attachment_id: fileId, model: 'stepfun/stepaudio-3-asr-max' }, exec), /模型无效/)
  await assert.rejects(() => transcribe.execute({ attachment_id: fileId, model: 'agnes/agnes-video-2.5' }, exec), /模型无效/)
  assert.equal(fetchImpl.calls.length, callsBefore, '选模型失败不发请求')
})

test('串联：Agnes 默认空白名单在提交前拒绝；追加可信主机后完成', async t => {
  const handlers = [
    { match: 'https://api.agnes-ai.cn/v1/videos', respond: () => jsonResponse({ id: 'task_1', task_id: 'task_1', video_id: 'video_9', status: 'queued' }) },
    { match: /agnesapi\?video_id=video_9/, respond: () => jsonResponse({ status: 'completed', url: 'https://cdn.agnes.example/v.mp4' }) },
    { match: 'https://cdn.agnes.example/v.mp4', respond: () => new Response(MP4, { headers: { 'content-type': 'video/mp4' } }) },
  ]
  const blocked = await chain(t, { entries: [await agnes()], handlers })
  await assert.rejects(() => blocked.tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '雨后的城市', model: 'agnes/agnes-video-2.5' }, mockExec({ rootCallId: 'root-a', callId: 'call-a' })), /受信任的下载主机/)
  assert.equal(blocked.fetchImpl.calls.length, 0, '未配置下载主机时不创建计费任务')

  // 用户经环境变量追加可信主机后：同一流程走通，下载不带凭据。
  const allowed = await chain(t, { entries: [await agnes()], handlers, env: { UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS: 'cdn.agnes.example' } })
  const value = await allowed.tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '雨后的城市', model: 'agnes/agnes-video-2.5' }, mockExec({ rootCallId: 'root-b', callId: 'call-b' }))
  lossless(value)
  assert.equal(value.state, 'done')
  assert.equal(value.video.mediaType, 'video/mp4')
  anonymous(allowed.fetchImpl.calls.at(-1))
  assert.equal(allowed.fetchImpl.calls.filter(call => call.url === 'https://api.agnes-ai.cn/v1/videos').length, 1, '创建 POST 只发一次')
})

test('串联：百炼视频远端 FAILED → 本地 failed 且创建请求不重发；取不到鉴权上下文的渠道不进入候选', async t => {
  const { tools, fetchImpl } = await chain(t, {
    entries: [await bailian()],
    handlers: [
      { match: /video-generation\/video-synthesis$/, respond: () => jsonResponse({ output: { task_status: 'PENDING', task_id: 'task-abc' }, request_id: 'r' }) },
      { match: /\/api\/v1\/tasks\/task-abc$/, respond: () => jsonResponse({ output: { task_id: 'task-abc', task_status: 'FAILED', code: 'DataInspectionFailed', message: 'OutputVideoDataInspectionFailed' } }) },
    ],
  })
  const value = await tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: '城市夜景', model: 'bailian/wan3.0-video', duration: 8 }, mockExec({ rootCallId: 'root-c', callId: 'call-c' }))
  lossless(value)
  assert.equal(value.state, 'failed')
  assert.equal(fetchImpl.calls.filter(call => /video-synthesis$/.test(call.url)).length, 1, '创建请求只发一次')
  const create = fetchImpl.calls.find(call => /video-synthesis$/.test(call.url))
  authedAs(KEY)(create)
  assert.equal(create.init.headers['x-dashscope-async'], 'enable')
  assert.deepEqual(JSON.parse(create.init.body), { model: 'wan3.0-video', input: { prompt: '城市夜景' }, parameters: { resolution: '720P', ratio: 'adaptive', duration: 8 } })
  assert.equal(fetchImpl.calls.at(-1).url, 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/tasks/task-abc')

  const gated = await chain(t, { entries: [await bailian(deps(false))], handlers: [] })
  await assert.rejects(() => gated.tools.registered.get(VIDEO_GENERATE_TOOL).execute({ prompt: 'x' }, mockExec({ rootCallId: 'root-d', callId: 'call-d' })), /没有可用|API Key/)
  assert.equal(gated.fetchImpl.calls.length, 0)
})
