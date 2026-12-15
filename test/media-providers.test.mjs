import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { apikeyProvider } from '../lib/apikey-providers.js'
import { registerUnisoundTools } from '../lib/unisound-tools.js'
import { createMediaProvider as bailianMedia, BAILIAN_ASR_MODELS, BAILIAN_RESULT_HOSTS, BAILIAN_TTS_MODELS, BAILIAN_VIDEO_MODELS } from '../lib/media-providers/bailian.js'
import { createMediaProvider as agnesMedia, AGNES_VIDEO_MODELS } from '../lib/media-providers/agnes.js'
import { createMediaProvider as stepfunMedia, STEP_ASR_MODELS, STEP_TTS_MODELS } from '../lib/media-providers/stepfun.js'
import { audioInputOf, mediaHttpsUrl, redactText, safeCode } from '../lib/media-providers/shared.js'

// 渠道媒体规格（设计 §6.2）：请求构造、状态解析、响应解析与下载白名单。
// 全部用官方文档给出的请求 / 响应形状做离线夹具，不访问网络、不调用付费接口。

const KEY = 'sk-sp-SECRET-0123456789'
const LIB = pathToFileURL(resolve('lib/apikey-providers.js'))
const deps = (enabled = true, { video = true } = {}) => ({
  resolveContexts: async () => (enabled ? [{ id: 'key-scope', key: KEY }] : []),
  isEnabled: modality => enabled && (modality !== 'video' || video),
})
const row = (models, id) => models.find(model => model.id === id)
const bodyOf = request => JSON.parse(request.init.body)

const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WAVEfmt ')])
const MP3 = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00])
const OPUS = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(12), Buffer.from('OpusHead')])

function bailian() { return bailianMedia(deps()) }
function agnes() { return agnesMedia(deps()) }
function stepfun() { return stepfunMedia(deps()) }

test('挂载：Agnes / 百炼 / Step Plan 规格声明 media，模块可按 spec.media 加载并返回 §6.2 的 entry', async () => {
  const expected = {
    agnes: { factory: agnesMedia, modalities: { video: true } },
    bailian: { factory: bailianMedia, modalities: { audio: true, video: true } },
    stepfun: { factory: stepfunMedia, modalities: { audio: true } },
  }
  for (const [id, want] of Object.entries(expected)) {
    const spec = apikeyProvider(id)
    assert.equal(typeof spec.media?.module, 'string', `${id} 缺 media.module`)
    assert.equal(typeof spec.media?.register, 'string', `${id} 缺 media.register`)
    // 与管理器同一条路径：从 lib/apikey-providers.js 的位置解析模块，再取 register 同名导出。
    const module = await import(new URL(spec.media.module, LIB).href)
    const injected = deps()
    const entry = module[spec.media.register](injected)
    assert.equal(entry.id, id)
    assert.deepEqual({ ...entry.modalities }, want.modalities)
    assert.equal(entry.resolveContexts, injected.resolveContexts)
    assert.equal(entry.isEnabled, injected.isEnabled)
    assert.equal(entry.title, spec.title)
    // 与直接构造的结果同形（规格模块只有这一份 entry 定义）。
    assert.deepEqual(Object.keys(entry).sort(), Object.keys(want.factory(injected)).sort())
    assert.equal(Object.isFrozen(entry), true)
    // 缺注入即拒绝，不生成没有鉴权来源的付费候选。
    assert.throws(() => module[spec.media.register]({}), /声明无效/)
  }
  // 云知声的音频走旧六工具 + 媒体绑定，千帆没有媒体权益证据：都不声明 media 挂载。
  assert.equal(apikeyProvider('unisound').media, undefined)
  assert.equal(apikeyProvider('qianfan').media, undefined)
})

test('百炼视频：三个模型的提交请求体（异步头、缺省档位、显式参数），请求不含凭据', () => {
  const { video } = bailian()
  assert.deepEqual(BAILIAN_VIDEO_MODELS.map(model => model.id), ['happyhorse-1.1-t2v', 'wan3.0-video', 'happywan'])
  for (const model of BAILIAN_VIDEO_MODELS) assert.deepEqual([...model.modes], ['text-to-video'], 'P1 只开放文生视频')

  const defaults = video.submit({ model: row(BAILIAN_VIDEO_MODELS, 'happyhorse-1.1-t2v'), prompt: '  一只猫在阳台晒太阳 ' })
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
    model: row(BAILIAN_VIDEO_MODELS, 'wan3.0-video'), prompt: '城市夜景', resolution: '1080P', ratio: '9:16', duration: 12, audio: false, seed: 7,
  })
  assert.deepEqual(bodyOf(wan), {
    model: 'wan3.0-video', input: { prompt: '城市夜景' },
    parameters: { resolution: '1080P', ratio: '9:16', duration: 12, audio: false, seed: 7 },
  })

  const happywan = video.submit({ model: row(BAILIAN_VIDEO_MODELS, 'happywan'), prompt: '清晨的南瓜地' })
  // HappyWan：宽高比默认 adaptive，文生视频的 reference_task_type 必须为 auto；audio 缺省不发送（用上游默认）。
  assert.deepEqual(bodyOf(happywan), {
    model: 'happywan', input: { prompt: '清晨的南瓜地' },
    parameters: { resolution: '720P', ratio: 'adaptive', duration: 5, reference_task_type: 'auto' },
  })
  const happywanAudio = video.submit({ model: row(BAILIAN_VIDEO_MODELS, 'happywan'), prompt: '清晨的南瓜地', audio: true })
  assert.equal(bodyOf(happywanAudio).parameters.audio, true)

  // 非法档位在本地拒绝，不会凑出另一个计费档位的请求。
  const horse = row(BAILIAN_VIDEO_MODELS, 'happyhorse-1.1-t2v')
  for (const bad of [{ resolution: '4K' }, { ratio: 'auto' }, { duration: 99 }, { duration: 2.5 }, { seed: -5 }, { seed: '7' }, { prompt: '' }, { prompt: 'x'.repeat(8001) }]) {
    assert.throws(() => video.submit({ model: horse, prompt: '描述', ...bad }), undefined, JSON.stringify(bad))
  }
  assert.throws(() => video.submit({ model: { id: 'wan3.0-video' }, prompt: '描述' }), /模型无效/, '模型行必须是规格登记的那一份')
  assert.equal(video.idempotency, null, 'DashScope 异步接口官方未提供幂等键')
  assert.ok(Number.isSafeInteger(video.pollIntervalMs) && video.pollIntervalMs >= 1000, '轮询间隔由规格声明且不少于 1 秒')
  for (const request of [defaults, wan, happywan]) assert.doesNotMatch(JSON.stringify(request), /SECRET/)
})

test('百炼视频：轮询地址、提交回执与任务状态解析（失败文案脱敏）', () => {
  const { video } = bailian()
  const poll = video.poll('0385dc79-5ff8-4d82-bcb6-abc')
  assert.equal(poll.url, 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/tasks/0385dc79-5ff8-4d82-bcb6-abc')
  assert.equal(poll.init.method, 'GET')
  // 任务号进路径：拒绝路径穿越与查询注入。
  for (const bad of ['../../x', 'a?b=1', 'a/b', '', 42]) assert.throws(() => video.poll(bad), /任务 ID/)

  assert.deepEqual(video.parseSubmission({ output: { task_status: 'PENDING', task_id: 'a1' }, request_id: 'r' }), { remoteTaskId: 'a1', status: 'pending' })
  assert.deepEqual(video.parseSubmission({ output: { task_status: 'RUNNING', task_id: 'a2' } }), { remoteTaskId: 'a2', status: 'running' })
  assert.deepEqual(video.parseSubmission({ output: { task_status: 'FAILED', task_id: 'a3', code: 'DataInspectionFailed', message: 'OutputVideoDataInspectionFailed' } }), {
    remoteTaskId: 'a3', status: 'failed',
  })
  // 2xx 却是错误体：只带错误码与脱敏文案，不回显正文。
  assert.throws(() => video.parseSubmission({ code: 'InvalidParameter', message: `bad key sk-sp-SECRET-0123456789 Bearer abcdef123456 ${'x'.repeat(400)}` }), error => {
    assert.match(error.message, /InvalidParameter/)
    assert.match(error.message, /视频任务提交失败/)
    assert.doesNotMatch(error.message, /SECRET|abcdef123456/)
    assert.ok(error.message.length < 260)
    return true
  })
  assert.throws(() => video.parseSubmission({ output: { task_status: 'PENDING' } }), /未返回/)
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
  // 失败回执没有 code 时给出固定错误码，不编造上游码。
  assert.deepEqual(video.parseTask({ output: { task_status: 'FAILED', message: 'x'.repeat(500) } }).error, {
    code: 'VideoGenerationFailed', message: 'x'.repeat(199) + '…',
  })
  // 已成功却拿不到可用地址：保留 succeeded（上游已计费），交给执行器按下载中断处理。
  assert.deepEqual(video.parseTask({ output: { task_status: 'SUCCEEDED', video_url: 'javascript:alert(1)' } }), {
    status: 'succeeded', error: { code: 'MissingVideoUrl', message: '上游未返回有效的视频地址。' },
  })
  // 用量只投影有限数值。
  assert.equal(video.parseTask({ output: { task_status: 'SUCCEEDED', video_url: signed }, usage: { output_video_duration: '5' } }).usage, undefined)
})

test('百炼视频：下载白名单是精确主机名，地址解析只放行 HTTPS 结果地址', () => {
  const { video } = bailian()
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
  // 带用户信息 / fragment / 非默认端口的地址一律判无效。
  for (const bad of ['https://user:pw@dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.mp4', 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com:8443/a.mp4', 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.mp4#x', 'ftp://x/a.mp4', 'not a url', '']) {
    assert.equal(video.resolveDownloadUrl(bad), '', bad)
  }
})

test('Agnes 视频：创建请求体、以 video_id 作任务号、状态解析', () => {
  const { video } = agnes()
  assert.deepEqual(AGNES_VIDEO_MODELS.map(model => model.id), ['agnes-video-2.5'])
  assert.deepEqual([...AGNES_VIDEO_MODELS[0].modes], ['text-to-video'])

  const defaults = video.submit({ model: AGNES_VIDEO_MODELS[0], prompt: '雨后的未来城市街道' })
  assert.equal(defaults.url, 'https://api.agnes-ai.cn/v1/videos')
  assert.equal(defaults.init.headers.authorization, undefined)
  assert.deepEqual(bodyOf(defaults), {
    model: 'agnes-video-2.5', prompt: '雨后的未来城市街道', mode: 'text',
    seconds: '5', size: '720P', aspect_ratio: '16:9',   // 官方要求 seconds 是字符串
  })
  assert.deepEqual(bodyOf(video.submit({ model: AGNES_VIDEO_MODELS[0], prompt: '森林里的猫乐队', duration: 12, resolution: '2K', ratio: '9:16', seed: 1101 })), {
    model: 'agnes-video-2.5', prompt: '森林里的猫乐队', mode: 'text', seconds: '12', size: '2K', aspect_ratio: '9:16', seed: 1101,
  })
  // 文生视频没有 audio 开关；显式传入也不得进入请求体。
  assert.equal('audio' in bodyOf(video.submit({ model: AGNES_VIDEO_MODELS[0], prompt: '描述', audio: true })), false)
  for (const bad of [{ duration: 3 }, { duration: 13 }, { duration: '5' }, { resolution: '4K' }, { resolution: '1280x720' }, { ratio: 'auto' }, { ratio: '2:3' }, { seed: -1 }, { prompt: '' }]) {
    assert.throws(() => video.submit({ model: AGNES_VIDEO_MODELS[0], prompt: '描述', ...bad }), undefined, JSON.stringify(bad))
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
  // 只有 completed 且地址有效才给 downloadUrl；否则保留 succeeded 并标注缺失。
  assert.deepEqual(video.parseTask({ ...completed, url: 'http://example.com/v.mp4' }), {
    status: 'succeeded', error: { code: 'MissingVideoUrl', message: '上游未返回有效的视频地址。' },
  })
  assert.deepEqual(video.parseTask(null), { status: 'unknown' })

  // 官方未披露真实结果主机：默认白名单为空（fail-closed），规格外主机由执行器经环境变量追加。
  assert.deepEqual([...video.download.allowedHosts], [])
  assert.equal(video.download.validate, 'mp4')
})

test('百炼语音合成：请求体（缺省与显式参数）、音频 URL 响应解析与下载校验', () => {
  const { tts } = bailian().audio
  assert.equal(tts.responseType, 'json')
  assert.deepEqual(BAILIAN_TTS_MODELS.map(model => model.id), ['qwen-audio-3.0-tts-plus'])
  const model = BAILIAN_TTS_MODELS[0]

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
  // 不认识的语言不发送（交给上游自动判断），不报错。
  assert.equal('language_hints' in bodyOf(tts.request({ model, text: '你好', language: 'xx-YY' })).input, false)
  // 本地拒绝：空文本、超长、非法音色 / 格式 / 采样率 / 参数范围。
  for (const bad of [
    { text: '' }, { text: '   ' }, { text: 'x'.repeat(model.maxCharacters + 1) }, { voice: 'a b' }, { voice: '../x' },
    { format: 'pcm' }, { format: 'flac' }, { format: 'MP3' }, { sample_rate: 44100, format: 'opus' }, { sample_rate: 11025 },
    { speed: 3 }, { speed: 0 }, { volume: 500 }, { volume: -1 }, { pitch: 'x' }, { pitch: true },
  ]) {
    assert.throws(() => tts.request({ model, text: '你好', ...bad }), undefined, JSON.stringify(bad))
  }
  assert.throws(() => tts.request({ model: { ...model }, text: '你好' }), /模型无效/)

  const url = 'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/1d/ab/20251218/d2033070/audio.wav?Expires=1766113409&OSSAccessKeyId=LTAI5secret&Signature=NOrq%3D'
  const parsed = tts.parseResponse({ output: { text: null, finish_reason: 'stop', audio: { data: '', url, id: 'audio_5c63', expires_at: 1766113409 } }, usage: { input_tokens: 0, output_tokens: 11, characters: 11 } })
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

test('百炼语音识别：请求体（Data URI、format、language_hints）与响应解析', () => {
  const { asr } = bailian().audio
  assert.equal(asr.responseType, 'json')
  const model = BAILIAN_ASR_MODELS[0]
  assert.equal(model.maxSeconds, 300)
  const inputs = { data: `data:audio/wav;base64,${WAV.toString('base64')}`, format: 'wav', mediaType: 'audio/wav', sampleRate: 16000, bytes: WAV.length }

  const request = asr.request({ model, language: 'zh' }, { id: 'key-scope', key: KEY }, inputs)
  assert.equal(request.url, 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation')
  // 不发 SSE 头：一次返回最终结果，按 JSON 解析。
  assert.equal(request.init.headers['x-dashscope-sse'], undefined)
  assert.deepEqual(bodyOf(request), {
    model: 'qwen-audio-3.0-asr-flash',
    input: { messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: inputs.data } }] }] },
    parameters: { format: 'wav', sample_rate: '16000', language_hints: ['zh'] },
  })
  // 裸 Base64 + 仅给 MIME 也能归一；采样率缺省不发送。
  const bare = bodyOf(asr.request({ model, language: 'en-US' }, undefined, { data: WAV.toString('base64'), mediaType: 'audio/wav' }))
  assert.equal(bare.parameters.format, 'wav')
  assert.equal('sample_rate' in bare.parameters, false)
  assert.deepEqual(bare.parameters.language_hints, ['en'])
  assert.match(bare.input.messages[0].content[0].input_audio.data, /^data:audio\/wav;base64,UklGR/)
  // 本地拒绝：缺失 / 错误形态的输入、不支持的格式、字节数不符。
  for (const bad of [undefined, {}, { data: 'not base64 !!' }, { data: MP3.toString('base64'), format: 'xyz' }, { data: MP3.toString('base64'), format: 'mp3', bytes: 3 }]) {
    assert.throws(() => asr.request({ model }, undefined, bad), undefined, JSON.stringify(bad))
  }
  assert.throws(() => asr.request({ model: { id: model.id } }, undefined, inputs), /模型无效/)

  const final = { request_id: 'c1', output: { text: '请把漆园项目的报告发给罗科。', sentence: { sentence_id: 1, begin_time: 120, end_time: 6228, text: '请把漆园项目的报告发给罗科。', channel_id: 0, sentence_end: true, words: [{ text: '请把', begin_time: 120, end_time: 420 }] } }, usage: { duration: 6 } }
  const parsed = asr.parseResponse(final)
  assert.equal(parsed.text, '请把漆园项目的报告发给罗科。')
  assert.equal(parsed.durationSeconds, 6)
  assert.equal(JSON.parse(parsed.details).words[0].text, '请把')
  // 没有词级明细时不带 details。
  assert.deepEqual(asr.parseResponse({ output: { text: '你好', sentence: { sentence_id: 1, text: '你好' } }, usage: { duration: 0 } }), { text: '你好', durationSeconds: 0 })
  assert.deepEqual(asr.parseResponse({ output: { text: '' } }), { text: '' })
  assert.throws(() => asr.parseResponse({ code: 'Throttling.RateQuota', message: 'sk-sp-SECRET-0123456789' }), error => {
    assert.match(error.message, /Throttling\.RateQuota/)
    assert.doesNotMatch(error.message, /SECRET/)
    return true
  })
  assert.throws(() => asr.parseResponse({ output: { sentence: {} } }), /语音识别失败/)
  assert.throws(() => asr.parseResponse(null), /语音识别失败/)
})

test('Step Plan 语音合成：二进制请求体与二进制响应解析', () => {
  const { tts } = stepfun().audio
  assert.equal(tts.responseType, 'binary')
  const model = STEP_TTS_MODELS[0]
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
    { speed: 2.5 }, { volume: 0 }, { volume: 3 }, { pitch: 1.2 }, { emotion: 'x'.repeat(300), format: 1 },
  ]) {
    assert.throws(() => tts.request({ model, text: '你好', ...bad }), undefined, JSON.stringify(bad))
  }
  assert.equal(bodyOf(tts.request({ model, text: '你好', emotion: 'x'.repeat(300) })).instruction.length, 200)
  assert.throws(() => tts.request({ model: { ...model }, text: '你好' }), /模型无效/)

  assert.deepEqual(tts.parseResponse({ bytes: WAV, mediaType: 'application/octet-stream' }), { bytes: WAV, mediaType: 'audio/wav' })
  assert.equal(tts.parseResponse({ bytes: MP3, mediaType: 'audio/mpeg' }).mediaType, 'audio/mpeg')
  assert.equal(tts.parseResponse({ bytes: OPUS }).mediaType, 'audio/ogg')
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

test('Step Plan 语音识别：SSE 请求体与事件流解析', () => {
  const { asr } = stepfun().audio
  assert.equal(asr.responseType, 'sse')
  const model = STEP_ASR_MODELS[0]
  const inputs = { data: MP3.toString('base64'), format: 'mp3', mediaType: 'audio/mpeg', bytes: MP3.length }

  const request = asr.request({ model, language: 'ZH', hotwords: ['魔搭', '魔搭', '', 'x'.repeat(40)], word_info: true }, undefined, inputs)
  assert.equal(request.url, 'https://api.stepfun.com/step_plan/v1/audio/asr/sse')
  assert.equal(request.init.headers.accept, 'text/event-stream')
  assert.equal(request.init.headers['content-type'], 'application/json')
  assert.equal(request.init.headers.authorization, undefined)
  assert.deepEqual(bodyOf(request), {
    audio: {
      data: inputs.data,
      input: {
        transcription: { model: 'stepaudio-2.5-asr', language: 'zh', hotwords: ['魔搭', 'x'.repeat(32)], enable_timestamp: true },
        format: { type: 'mp3' },
      },
    },
  })
  // 缺省不带 language / hotwords / 时间戳。
  const plain = bodyOf(asr.request({ model }, undefined, inputs)).audio.input.transcription
  assert.deepEqual(plain, { model: 'stepaudio-2.5-asr' })
  // pcm 没有文件头：采样率必须由调用方提供。
  assert.throws(() => asr.request({ model }, undefined, { data: WAV.toString('base64'), format: 'pcm' }), /采样率/)
  assert.deepEqual(bodyOf(asr.request({ model }, undefined, { data: WAV.toString('base64'), format: 'pcm', sampleRate: 16000, channels: 2 })).audio.input.format, {
    type: 'pcm', codec: 'pcm_s16le', rate: 16000, bits: 16, channel: 2,
  })
  assert.throws(() => asr.request({ model }, undefined, { data: WAV.toString('base64'), format: 'pcm', sampleRate: 16000, channels: 0 }), /声道/)
  assert.throws(() => asr.request({ model, language: 'chinese' }, undefined, inputs), /语言/)
  assert.throws(() => asr.request({ model }, undefined, { ...inputs, format: 'amr' }), /格式/)
  assert.throws(() => asr.request({ model: { id: model.id } }, undefined, inputs), /模型无效/)

  const event = (data, name) => ({ ...(name ? { event: name } : {}), data: JSON.stringify(data) })
  const delta = { type: 'transcript.text.delta', meta: { session_id: 'sse_1', timestamp: 1 }, delta: '识别的', item_id: 'item_xxx', content_index: 0, start_time: 0, end_time: 500 }
  const done = { type: 'transcript.text.done', meta: { session_id: 'sse_1', timestamp: 2 }, text: '识别的完整文字内容', usage: { type: 'realtime_asr', input_tokens: 1000, total_tokens: 1050 } }
  // 以 done 的完整文本为准，增量只在没有 done 时参与拼接判断。
  assert.deepEqual(asr.parseResponse({ events: [event(delta), event(delta), event(done), { data: '[DONE]' }] }), {
    text: '识别的完整文字内容', details: JSON.stringify([{ text: '识别的', start_time: 0, end_time: 500 }, { text: '识别的', start_time: 0, end_time: 500 }]),
  })
  assert.deepEqual(asr.parseResponse({ events: [event(done)] }), { text: '识别的完整文字内容' })
  // 事件类型缺失时回落到 SSE 的 event: 行。
  assert.deepEqual(asr.parseResponse({ events: [{ event: 'transcript.text.done', data: JSON.stringify({ text: '回落' }) }] }), { text: '回落' })
  assert.deepEqual(asr.parseResponse({ events: [{ event: 'transcript.text.delta', data: JSON.stringify({ delta: 'A' }) }, { event: 'transcript.text.delta', data: JSON.stringify({ delta: 'B' }) }, { event: 'transcript.text.done', data: JSON.stringify({ text: 'AB' }) }] }), { text: 'AB' })
  // 坏帧跳过；错误事件脱敏后抛出。
  asr.parseResponse({ events: [{ data: 'not json' }, event(done)] })
  assert.throws(() => asr.parseResponse({ events: [{ data: 'not json' }] }), /语音识别失败/)
  assert.throws(() => asr.parseResponse({ events: [event({ type: 'error', message: 'audio decode failed, key=sk-SECRET-0123456789' })] }), error => {
    assert.match(error.message, /语音识别失败：audio decode failed/)
    assert.doesNotMatch(error.message, /SECRET/)
    return true
  })
  // 没收到 done 就结束：不完整的结果不返回半截文本。
  assert.throws(() => asr.parseResponse({ events: [event(delta)] }), /不完整/)
  assert.throws(() => asr.parseResponse({ events: [] }), /未返回识别结果/)
  assert.throws(() => asr.parseResponse(null), /未返回识别结果/)
  assert.throws(() => asr.parseResponse({ events: [{ data: '[DONE]' }] }), /未返回识别结果/)
})

test('显式模型不存在时直接报错：不会静默换成另一个计费模型', async () => {
  const registry = await loadRegistry()
  const entries = [bailian(), agnes(), stepfun()]
  // 把每个渠道全部模态与操作的模型并成一张表：一张表里都找不到的 id，在按模态筛选的真实候选里同样找不到。
  const usable = entries.map(entry => ({
    entry, contexts: [{ id: 'key-scope', key: KEY }],
    models: [...(entry.audio?.tts?.models ?? []), ...(entry.audio?.asr?.models ?? []), ...(entry.video?.models ?? [])],
  }))
  const pick = registry
    ? requested => registry.pickMediaProvider(usable, requested)
    : requested => fixturePick(usable, requested)
  // 省略参数 → 第一个可用模型；显式指定 → 精确命中。
  assert.equal(pick(undefined).model.id, 'qwen-audio-3.0-tts-plus')
  assert.equal(pick('agnes/agnes-video-2.5').entry.id, 'agnes')
  assert.equal(pick('bailian/happywan').model.id, 'happywan')
  assert.equal(pick('stepfun/stepaudio-2.5-asr').model.id, 'stepaudio-2.5-asr')
  // 未登记（含 P1 未开放的图生 / 参考模型）、拼错、空串、别的渠道的模型：一律 null，由执行器直接报错。
  for (const missing of [
    'bailian/happyhorse-1.1-i2v', 'bailian/happyhorse-1.1-r2v', 'bailian/wan9-video', 'bailian/', 'bailian', '', '   ',
    'agnes/agnes-video-2.5-flash', 'agnes/agnes-image-2.5-flash', 'stepfun/stepaudio-3-asr-max', 'stepfun/step-tts-mini',
    'agnes/wan3.0-video', 'stepfun/agnes-video-2.5', 'unisound/qwen-audio-3.0-tts-plus',
  ]) {
    assert.equal(pick(missing), null, missing)
  }
})

test('媒体模型只放媒体规格，不进聊天目录与兜底表', () => {
  const mediaIds = ['wan3.0-video', 'happyhorse-1.1-t2v', 'happyhorse-1.1-i2v', 'happyhorse-1.1-r2v', 'happywan', 'qwen-audio-3.0-tts-plus',
    'qwen-audio-3.0-asr-flash', 'qwen-audio-3.0-realtime-plus', 'agnes-video-2.5', 'stepaudio-2.5-tts', 'stepaudio-2.5-asr', 'stepaudio-2.5-realtime']
  // 各渠道的目录端点只回自己的模型；夹具按上游真实形状给行（百炼只回 id，StepFun 回 model_type）。
  const chatIds = {
    bailian: apikeyProvider('bailian').catalog.parse({ data: [
      ...['wan3.0-video', 'happyhorse-1.1-t2v', 'happyhorse-1.1-i2v', 'happyhorse-1.1-r2v', 'happywan', 'qwen-audio-3.0-tts-plus', 'qwen-audio-3.0-asr-flash', 'qwen-audio-3.0-realtime-plus'].map(id => ({ id })),
      { id: 'qwen4-max' },
    ] }).map(row => row.id),
    agnes: apikeyProvider('agnes').catalog.parse({ data: [{ id: 'agnes-video-2.5' }, { id: 'agnes-image-2.5-flash' }, { id: 'agnes-3.0-flash' }] }).map(row => row.id),
    stepfun: apikeyProvider('stepfun').catalog.parse({ data: [
      { id: 'stepaudio-2.5-tts', model_type: '语音合成' }, { id: 'stepaudio-2.5-asr', model_type: '语音识别' }, { id: 'stepaudio-2.5-realtime', model_type: '实时语音' },
      { id: 'step-3.7-flash', model_type: '大语言模型' },
    ] }).map(row => row.id),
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

test('注册表集成：三个渠道的 entry 可登记、按模态与操作筛选，关闭或无鉴权时不进入候选', async (t) => {
  const registry = await loadRegistry()
  if (!registry) return t.skip('lib/media-registry.js 尚未合入本 worktree；合入后由主代理运行本用例')
  registry.__resetMediaProviders()
  const disposers = [bailian(), agnes(), stepfun()].map(entry => registry.registerMediaProvider({ ...entry, isEnabled: () => true }))
  try {
    assert.deepEqual(registry.listMediaProviders('video').map(entry => entry.id), ['bailian', 'agnes'])
    assert.deepEqual(registry.listMediaProviders('audio').map(entry => entry.id), ['bailian', 'stepfun'])
    const usable = async (modality, operation) => (await registry.listUsableMediaProviders(modality, { operation })).map(item => [item.entry.id, ...item.models.map(model => model.id)])
    assert.deepEqual(await usable('video'), [['bailian', 'happyhorse-1.1-t2v', 'wan3.0-video', 'happywan'], ['agnes', 'agnes-video-2.5']])
    assert.deepEqual(await usable('audio', 'tts'), [['bailian', 'qwen-audio-3.0-tts-plus'], ['stepfun', 'stepaudio-2.5-tts']])
    assert.deepEqual(await usable('audio', 'asr'), [['bailian', 'qwen-audio-3.0-asr-flash'], ['stepfun', 'stepaudio-2.5-asr']])
    // 模态关闭（全局硬闸 / 渠道未许可）或取不到鉴权上下文：都不进入付费候选。
    for (const dispose of disposers) dispose()
    const gated = [bailianMedia(deps(true, { video: false })), agnesMedia(deps(true, { video: false })), stepfunMedia(deps(false))].map(entry => registry.registerMediaProvider(entry))
    try {
      assert.deepEqual(await usable('video'), [])
      assert.deepEqual((await usable('audio', 'asr')).map(item => item[0]), ['bailian'], '取不到鉴权上下文的渠道不进入候选')
    } finally { for (const dispose of gated) dispose() }
  } finally { for (const dispose of disposers) dispose() }
})

/* ------------------------------ 测试辅助 ------------------------------ */

// 运行时子代理的注册表在另一个 worktree；本 worktree 没有时用例跳过，合入后再跑真实注册表。
async function loadRegistry() {
  try { return await import(new URL('../lib/media-registry.js', import.meta.url).href) } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return null
    throw error
  }
}

// 与设计 §6.1 `pickMediaProvider` 同口径的最小替身（入参是已按模态筛选的候选）：只在注册表缺席时使用。
function fixturePick(usable, requested) {
  const text = typeof requested === 'string' ? requested.trim() : ''
  if (requested !== undefined && !text) return null
  const slash = text.indexOf('/')
  const providerId = slash > 0 ? text.slice(0, slash) : ''
  const modelId = slash > 0 ? text.slice(slash + 1) : text
  for (const item of usable) {
    if (providerId && item.entry.id !== providerId) continue
    const model = requested === undefined ? item.models[0] : item.models.find(candidate => candidate.id === modelId)
    if (model) return { entry: item.entry, model }
  }
  return null
}

test('共用工具：错误脱敏与地址校验的边界', () => {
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
  assert.equal(mediaHttpsUrl('https://[::1]/a.mp4', { upgradeHttp: true }), 'https://[::1]/a.mp4')
  // 输入归一：字节数、MIME、格式名互相印证。
  assert.deepEqual(audioInputOf({ data: WAV.toString('base64'), mediaType: 'audio/x-wav', bytes: WAV.length }), { base64: WAV.toString('base64'), format: 'wav', mediaType: 'audio/x-wav' })
  assert.equal(audioInputOf({ data: `data:;base64,${WAV.toString('base64')}`, name: 'clip.WAV' }).format, 'wav')
  assert.equal(audioInputOf({ data: new Uint8Array(WAV), format: 'opus' }).format, 'opus')
})

/* ------------------------- 云知声 TTS 产物附件化 ------------------------- */

const UNISOUND_KEY = 'sk-unisound-SECRET-42'
const MEDIA_ID = '11111111-2222-4333-8444-555555555555'
const TOKEN = 'f'.repeat(64)

// 只走语音合成链路的云知声假上游，记录每一次请求以断言「不重复合成 / 不重复下载」。
function ttsFetch(audio) {
  const requests = []
  const impl = async (url, init = {}) => {
    const u = String(url)
    requests.push({ url: u, method: init.method ?? 'GET' })
    if (u.endsWith('/v1/audio/voices/query')) return Response.json({ base_resp: { status_code: 0 }, system_voice: [{ voice_id: 'sys-1' }] })
    if (u.endsWith('/v1/audio/speech/tasks') && init.method === 'POST') return Response.json({ base_resp: { status_code: 0 }, task_id: 'tts-1', usage_characters: 4 })
    if (u.includes('/v1/audio/speech/tasks?')) return Response.json({ base_resp: { status_code: 0 }, status: 'success', file_id: 77 })
    if (u.includes('/v1/files/retrieve_content')) return new Response(audio)
    return Response.json({ base_resp: { status_code: 0 } })
  }
  return { impl, requests }
}

function attachmentsFixture({ fail = false, onChunk } = {}) {
  const saved = []
  return {
    saved,
    async saveFileStream({ data, name, signal }) {
      const chunks = []
      for await (const chunk of data) { chunks.push(Buffer.from(chunk)); onChunk?.() }
      const bytes = Buffer.concat(chunks)
      saved.push({ name, bytes })
      if (signal?.aborted) { const error = new Error('aborted'); error.name = 'AbortError'; throw error }
      if (fail) throw new Error('save failed')
      return { attachmentId: `sha256:${'c'.repeat(64)}`, name, bytes: bytes.length }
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

async function synthesizeFixture({ audio = Buffer.from([1, 2, 3]), args = {}, exec = {}, attachments = attachmentsFixture(), binding = bindingFixture(), injectBinding = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'unisound-media-'))
  const root = await realpath(dir)
  const wf = ttsFetch(audio)
  const tools = toolsStub()
  const dispose = await registerUnisoundTools({
    tools, resolveKey: async () => UNISOUND_KEY, fetchImpl: wf.impl, outputDir: dir, attachments, defineTool,
    ...(injectBinding ? binding : {}),
  })
  try {
    const definition = tools.registered.find(record => record.definition.name === 'unisound_synthesize').definition
    const value = await definition.execute({ text: '你好', voice_id: 'sys-1', ...args }, { signal: undefined, ...exec })
    // 产物信息在清理前读取：tmpdir 可能是符号链接，落盘路径以 realpath 为准。
    const file = value.file ? {
      bytes: await readFile(value.file).catch(() => null),
      mode: await stat(value.file).then(info => info.mode & 0o777).catch(() => null),
      dir: await stat(value.file).then(() => realpath(dirname(value.file))).catch(() => null),
    } : null
    return { value, definition, requests: wf.requests, attachments, binding, dir: root, tools, file }
  } finally {
    dispose()
    await rm(dir, { recursive: true, force: true })
  }
}

test('云知声 TTS：同一份合成产物存为附件并创建媒体绑定，不重复合成；旧字段与工具契约保留', async () => {
  const audio = Buffer.from([1, 2, 3, 4])
  const run = await synthesizeFixture({ audio, exec: { agent: { session: { id: 'sess-1' } } } })
  // 上游只被调用一次合成、一次下载：绑定复用本地已落盘的产物。
  assert.equal(run.requests.filter(r => r.url.endsWith('/v1/audio/speech/tasks') && r.method === 'POST').length, 1)
  assert.equal(run.requests.filter(r => r.url.includes('/v1/files/retrieve_content')).length, 1)
  assert.equal(run.attachments.saved.length, 1)
  assert.deepEqual(run.attachments.saved[0].bytes, audio, '入库字节与落盘产物一致')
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
  assert.deepEqual(run.file.bytes, audio, '落盘产物不变')
  assert.equal(run.file.mode, 0o600)
  assert.equal(run.file.dir, run.dir, '产物只落 outputDir')

  // 模型可见内容：旧 JSON 文本 + 文件内容块；capability token 不在其中。
  const content = run.definition.output.render({}, run.value)
  assert.equal(content[0].type, 'text')
  assert.doesNotMatch(content[0].text, new RegExp(TOKEN))
  assert.equal(JSON.parse(content[0].text).media_id, MEDIA_ID)
  assert.deepEqual(content[1], { type: 'file', attachment: { attachmentId: `sha256:${'c'.repeat(64)}`, name: run.attachments.saved[0].name, bytes: 4 } })
  assert.doesNotMatch(JSON.stringify(run.value), new RegExp(TOKEN))
  assert.doesNotMatch(JSON.stringify([run.value, content]), /SECRET/, 'Key 不进结果')
  // 客户端投影与 audio_generate 的媒体卡同形；token 只在这里出现。
  assert.deepEqual(run.definition.output.presentationMeta({}, run.value), {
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
  assert.ok(run.tools.registered.every(record => record.released), '注销函数释放全部工具')
  assert.equal(run.definition.output.schema.additionalProperties, true)
  const names = (await import('../lib/unisound-tools.js')).unisoundToolSpecs().map(spec => spec.name)
  assert.deepEqual(names, ['unisound_transcribe', 'unisound_list_voices', 'unisound_synthesize', 'unisound_clone_voice', 'unisound_parse_document', 'unisound_extract_image'])
})

test('云知声 TTS：pcm 产物入库前包 WAV 头，落盘的原始采样不变', async () => {
  const pcm = Buffer.alloc(3200)
  const run = await synthesizeFixture({ audio: pcm, args: { format: 'pcm', sample_rate: 16000 }, exec: { agent: { session: { id: 'sess-2' } } } })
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
})

test('云知声 TTS：没有绑定注入、没有会话、入库或绑定失败、调用方取消时都保持旧行为', async () => {
  const session = { agent: { session: { id: 'sess-3' } } }
  // 未注入绑定函数（旧宿主 / 模块缺席）：不建附件，结果与旧版完全相同。
  const legacy = await synthesizeFixture({ injectBinding: false, exec: session })
  assert.deepEqual(Object.keys(legacy.value).sort(), ['bytes', 'file', 'model', 'status', 'task_id', 'usage_characters', 'voice_id'])
  assert.equal(legacy.attachments.saved.length, 0)
  assert.equal(legacy.definition.output.presentationMeta({}, legacy.value), undefined)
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
  assert.equal(bindingFailed.file.dir, bindingFailed.dir, '绑定失败不影响已落盘的产物：仍在 outputDir')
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

test('云知声 TTS：只给 mediaBindingsDir 时动态载入 media-bindings.js 创建绑定', async (t) => {
  let module
  try { module = await import(new URL('../lib/media-bindings.js', import.meta.url).href) } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return t.skip('lib/media-bindings.js 尚未合入本 worktree；合入后由主代理运行本用例')
    throw error
  }
  const root = await mkdtemp(join(tmpdir(), 'unisound-bindings-'))
  const stateDir = join(root, 'state')
  const attachments = attachmentsFixture()
  const wf = ttsFetch(Buffer.from([9, 8, 7]))
  const tools = toolsStub()
  const dispose = await registerUnisoundTools({
    tools, resolveKey: async () => UNISOUND_KEY, fetchImpl: wf.impl, outputDir: join(stateDir, 'unisound-tools-output'), attachments, defineTool,
    mediaBindingsDir: stateDir,
  })
  try {
    const definition = tools.registered.find(record => record.definition.name === 'unisound_synthesize').definition
    const value = await definition.execute({ text: '你好', voice_id: 'sys-1' }, { signal: undefined, agent: { session: { id: 'sess-4' } } })
    assert.match(value.media_id, /^[0-9a-f-]{36}$/)
    const meta = definition.output.presentationMeta({}, value)
    assert.equal(meta.mediaId, value.media_id)
    // 真实绑定：记录落盘只存 token 的 hash，原文不出现在记录里。
    const record = await module.createMediaBindings({ dir: stateDir }).read(value.media_id)
    assert.equal(record.sessionId, 'sess-4')
    assert.equal(record.mediaType, 'audio/mpeg')
    assert.match(record.tokenHash, /^[0-9a-f]{64}$/)
    const token = new URL(meta.mediaUrl, 'https://local').searchParams.get('token')
    assert.equal(record.tokenHash === (await import('node:crypto')).createHash('sha256').update(token).digest('hex'), true)
    assert.equal(await readFile(join(stateDir, 'media-bindings', `${value.media_id}.json`), 'utf8').then(text => text.includes(token)), false)
  } finally {
    dispose()
    await rm(root, { recursive: true, force: true })
  }
})
