// 阿里云百炼 Token Plan 的媒体规格：视频 + 语音合成 + 语音识别（设计 §6.2 的 provider entry）。
//
// 官方文档（2026-12-15 核对，均为公开文档，未做付费探针）：
// - 视频：https://docs.bailian.console.aliyun.com/zh/model-studio/token-plan-video-generation
//   提交 `POST /api/v1/services/aigc/video-generation/video-synthesis`（必须 `X-DashScope-Async: enable`），
//   查询 `GET /api/v1/tasks/{task_id}`；状态 PENDING / RUNNING / SUCCEEDED / FAILED / CANCELED / UNKNOWN，
//   成功后取 `output.video_url`（24 小时有效）。参数取值见万相 3.0 与 HappyHorse 文生视频 API 参考。
// - 语音合成：https://docs.bailian.console.aliyun.com/zh/model-studio/token-plan-speech-synthesis
//   `POST /api/v1/services/audio/tts/SpeechSynthesizer` → `output.audio.url` / `output.audio.expires_at` / `usage.characters`。
// - 语音识别：https://docs.bailian.console.aliyun.com/zh/model-studio/token-plan-speech-recognition
//   `POST /api/v1/services/aigc/multimodal-generation/generation` → `output.text` / `usage.duration`；
//   不发 `X-DashScope-SSE` 时一次返回最终结果（本规格按 JSON 解析，不接 SSE）。
//
// 本模块只声明数据与纯函数：不发请求、不读凭据、不拼 Key。Authorization 由共享执行器用
// `context.key` 统一放进请求头；`init.body` 是 JSON 字符串，`init.headers` 只含非凭据头。
//
// 未决项（需一次付费探针才能确认，代码按 fail-closed 处理）：
// - 结果文件主机的真实取值。默认白名单只放官方文档示例里出现过的 4 个精确主机；规格外的
//   主机由执行器经环境变量 `UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS` 追加。
// - `UNKNOWN` 在官方文档里表示 task_id 超过 24 小时或不存在；本规格把它映射成非终态的
//   `unknown`（继续有界查询，不把已计费任务误判为失效）。
// - DashScope 异步接口官方未提供幂等键，`idempotency` 为 null：创建请求结果不明时执行器只能
//   标记 `submission-unknown`，不得自动重发。
import {
  TASK_STATUS, audioInputOf, audioMimeOf, choice, exactHosts, integerInRange, isRecord, mediaHttpsUrl, numberInRange,
  redactText, remoteTaskIdOf, safeCode, sniffAudioMediaType, upstreamFailure,
} from './shared.js'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com'
const VIDEO_SUBMIT_URL = `${BASE}/api/v1/services/aigc/video-generation/video-synthesis`
const VIDEO_POLL_URL = `${BASE}/api/v1/tasks/`
const TTS_URL = `${BASE}/api/v1/services/audio/tts/SpeechSynthesizer`
const ASR_URL = `${BASE}/api/v1/services/aigc/multimodal-generation/generation`
const JSON_HEADERS = Object.freeze({ 'content-type': 'application/json', accept: 'application/json' })

/**
 * 结果文件主机白名单（精确主机名）。证据：万相 3.0 / 万相 2.x / HappyHorse 的官方 API 参考里
 * `video_url` 的示例主机，以及阿里云百炼官方 skills 仓库里语音合成响应示例的
 * `output.audio.url` 主机。官方未给出完整清单，不在表内的主机默认拒绝。
 */
export const BAILIAN_RESULT_HOSTS = exactHosts([
  'dashscope-result-bj.oss-cn-beijing.aliyuncs.com',
  'dashscope-result-bj.oss-accelerate.aliyuncs.com',
  'dashscope-result-sh.oss-accelerate.aliyuncs.com',
  'dashscope-result.oss-cn-beijing.aliyuncs.com',
])

const MAX_PROMPT = 8000
const MAX_VIDEO_BYTES = 512 * 1024 * 1024
const MAX_AUDIO_BYTES = 256 * 1024 * 1024
const MAX_ASR_BASE64 = 64 * 1024 * 1024
const MAX_DETAILS = 60_000
/** 语音合成文本的本地安全上限。官方未公布上限；这是一个付费调用，超长文本按次计费，先在本地拦住。 */
const MAX_TTS_CHARACTERS = 10_000

/* -------------------------------- 视频 -------------------------------- */

const RESOLUTIONS = Object.freeze(['480P', '720P', '1080P'])
// HappyHorse 文生视频 API 参考的宽高比清单。
const HAPPYHORSE_RATIOS = Object.freeze(['16:9', '9:16', '1:1', '4:3', '3:4', '4:5', '5:4', '9:21', '21:9'])
// 万相 3.0 / HappyWan 的宽高比清单（`adaptive` 为上游默认：按输入素材与意图自动推荐）。
const WAN_RATIOS = Object.freeze(['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'])
const integers = (from, to) => Object.freeze(Array.from({ length: to - from + 1 }, (_, index) => from + index))
const MAX_SEED = 2147483647

/**
 * 视频模型。P1 只开放文生视频（设计 §8）：`happyhorse-1.1-i2v` / `-r2v` 需要公网 URL 图片素材，
 * data URI 能力未确认前不登记 —— 显式请求它们会在选模型阶段直接报错，不会静默换成别的模型。
 *
 * 缺省档位取 Token Plan 官方接入文档的默认值（720P / 5 秒），而不是 API 的 1080P 默认值：
 * 视频按分辨率与时长计费，省略参数时落在较便宜的一档。
 */
export const BAILIAN_VIDEO_MODELS = Object.freeze([
  Object.freeze({
    id: 'happyhorse-1.1-t2v', title: 'HappyHorse 1.1 文生视频',
    modes: Object.freeze(['text-to-video']),
    durations: integers(3, 15), defaultDuration: 5,
    resolutions: RESOLUTIONS, defaultResolution: '720P',
    ratios: HAPPYHORSE_RATIOS, defaultRatio: '16:9',
  }),
  Object.freeze({
    id: 'wan3.0-video', title: '万相 3.0 视频',
    modes: Object.freeze(['text-to-video']),
    durations: integers(2, 30), defaultDuration: 5,
    resolutions: RESOLUTIONS, defaultResolution: '720P',
    ratios: WAN_RATIOS, defaultRatio: 'adaptive',
    // 官方：输出是否带音轨，默认 true；开关声音价格相同。
    audio: true,
  }),
  Object.freeze({
    id: 'happywan', title: 'HappyWan 视频',
    modes: Object.freeze(['text-to-video']),
    durations: integers(2, 45), defaultDuration: 5,
    resolutions: RESOLUTIONS, defaultResolution: '720P',
    ratios: WAN_RATIOS, defaultRatio: 'adaptive',
    audio: true,
    // 官方：文生视频与图生视频的 `reference_task_type` 必须为 `auto`（默认值）。
    referenceTaskType: 'auto',
  }),
])

const VIDEO_STATUS = Object.freeze({
  PENDING: TASK_STATUS.pending,
  RUNNING: TASK_STATUS.running,
  SUCCEEDED: TASK_STATUS.succeeded,
  FAILED: TASK_STATUS.failed,
  CANCELED: TASK_STATUS.canceled,
  UNKNOWN: TASK_STATUS.unknown,
})

const outputOf = json => (isRecord(json) && isRecord(json.output) ? json.output : {})
const videoError = output => ({ code: safeCode(output.code, 'VideoGenerationFailed'), message: redactText(output.message) || '上游未说明失败原因' })

/** 上游用量 → 统一形状。只投影有限数值，不认识的字段不透传。 */
function videoUsage(json) {
  const usage = isRecord(json) && isRecord(json.usage) ? json.usage : null
  const durationSeconds = [usage?.output_video_duration, usage?.duration].find(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)
  return durationSeconds === undefined ? undefined : { durationSeconds }
}

function submitParameters(args) {
  const model = args.model
  const parameters = {
    resolution: choice(model.resolutions, args.resolution, model.defaultResolution, '分辨率'),
    ratio: choice(model.ratios, args.ratio, model.defaultRatio, '宽高比'),
    duration: choice(model.durations, args.duration, model.defaultDuration, '时长'),
  }
  if (model.audio === true && typeof args.audio === 'boolean') parameters.audio = args.audio
  if (args.seed !== undefined && args.seed !== null && args.seed !== -1) parameters.seed = integerInRange(args.seed, 0, MAX_SEED, '随机种子')
  if (model.referenceTaskType) parameters.reference_task_type = model.referenceTaskType
  return parameters
}

const video = Object.freeze({
  models: BAILIAN_VIDEO_MODELS,
  // DashScope 异步接口官方未提供幂等键，也没有按幂等键反查的接口。
  idempotency: null,
  promptMaxLength: MAX_PROMPT,
  // 官方建议「合理的查询间隔（如 15 秒）」；生成通常需要数分钟，10 秒一次足够。
  pollIntervalMs: 10_000,

  submit(args) {
    const model = args?.model
    if (!BAILIAN_VIDEO_MODELS.includes(model)) throw new Error('视频模型无效。')
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
    if (!prompt || prompt.length > MAX_PROMPT) throw new Error(`请输入 1 至 ${MAX_PROMPT} 字符的视频描述。`)
    return {
      url: VIDEO_SUBMIT_URL,
      init: {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'x-dashscope-async': 'enable' },
        body: JSON.stringify({ model: model.id, input: { prompt }, parameters: submitParameters(args) }),
      },
    }
  },

  poll(remoteTaskId) {
    return {
      url: VIDEO_POLL_URL + encodeURIComponent(remoteTaskIdOf(remoteTaskId)),
      init: { method: 'GET', headers: { ...JSON_HEADERS } },
    }
  },

  /** 提交回执：`output.task_id` + `output.task_status`。没有任务号即视为提交失败（结果不明由执行器判定）。 */
  parseSubmission(json) {
    const output = outputOf(json)
    if (typeof output.task_id !== 'string' || !output.task_id) {
      // 2xx 的错误体只带错误码与脱敏文案；既无任务号也无错误体时如实说明，由执行器判为结果不明。
      if (isRecord(json) && (json.code || json.message)) throw upstreamFailure('视频任务提交失败', json)
      throw new Error('视频任务提交失败：上游未返回任务 ID。')
    }
    const remoteTaskId = remoteTaskIdOf(output.task_id)
    return { remoteTaskId, status: VIDEO_STATUS[String(output.task_status).toUpperCase()] ?? TASK_STATUS.unknown }
  },

  parseTask(json) {
    const output = outputOf(json)
    const status = VIDEO_STATUS[String(output.task_status).toUpperCase()] ?? TASK_STATUS.unknown
    if (status === TASK_STATUS.failed) return { status, error: videoError(output) }
    const result = { status }
    if (status === TASK_STATUS.succeeded) {
      const url = mediaHttpsUrl(output.video_url, { upgradeHttp: true })
      // 已计费但拿不到可用地址：保留 succeeded，由执行器按「下载中断」处理，不谎报任务失败。
      if (url) result.downloadUrl = url
      else result.error = { code: 'MissingVideoUrl', message: '上游未返回有效的视频地址。' }
    }
    const usage = videoUsage(json)
    if (usage) result.usage = usage
    return result
  },

  /** 官方示例给的是 `http://` 结果地址；同一签名的主机走 HTTPS 等价，白名单由执行器判定。 */
  resolveDownloadUrl(url) {
    return mediaHttpsUrl(url, { upgradeHttp: true })
  },

  download: Object.freeze({ allowedHosts: BAILIAN_RESULT_HOSTS, maxBytes: MAX_VIDEO_BYTES, validate: 'mp4' }),
})

/* ------------------------------ 语音合成 ------------------------------ */

const VOICE_ID = /^[A-Za-z0-9_.-]{1,128}$/
// `language_hints` 支持的语言代码（官方列表；`other` 只用于另一个模型，不列）。
const TTS_LANGUAGES = Object.freeze(['zh', 'en', 'fr', 'de', 'ja', 'ko', 'ru', 'pt', 'th', 'id', 'vi', 'es', 'it', 'ms', 'fil', 'ar'])
const LANGUAGE_ALIASES = Object.freeze({ auto: '', zh: 'zh', cn: 'zh', 'zh-cn': 'zh', en: 'en', 'en-us': 'en', 'en-gb': 'en' })
/** `zh-CN` / `en-US` / `zh` 这类写法归一成上游语言代码；不认识的语言不发送（交给上游自动判断）。 */
const languageCodeOf = value => {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!text) return ''
  if (TTS_LANGUAGES.includes(text)) return text
  const base = text.split(/[-_]/)[0]
  return LANGUAGE_ALIASES[text] ?? (TTS_LANGUAGES.includes(base) ? base : '')
}

/**
 * 语音合成模型。音色不是封闭枚举：官方音色列表里该模型的系统音色只有两个，但另有 500 余个
 * 基础音色（`qwen-audio-3.0-tts-plus-<后缀>`）与音色复刻得到的自定义音色，所以只校验形态。
 * 输出格式不含 `pcm`：本模型的音频经 URL 下载，裸采样没有文件头，下载后无法校验。
 */
export const BAILIAN_TTS_MODELS = Object.freeze([
  Object.freeze({
    id: 'qwen-audio-3.0-tts-plus', title: 'Qwen-Audio 3.0 TTS Plus',
    voices: Object.freeze(['longanlingxin', 'longanlufeng']),
    defaultVoice: 'longanlingxin',
    formats: Object.freeze(['mp3', 'wav', 'opus']), defaultFormat: 'mp3',
    sampleRates: Object.freeze([8000, 12000, 16000, 22050, 24000, 44100, 48000]), defaultSampleRate: 22050,
    // opus 只支持这几档采样率。
    opusSampleRates: Object.freeze([8000, 12000, 16000, 24000, 48000]),
    maxCharacters: MAX_TTS_CHARACTERS,
    languages: TTS_LANGUAGES,
    // 上游单位：音量 0–100（整数），语速 / 音调 0.5–2.0。
    speed: Object.freeze({ min: 0.5, max: 2, default: 1 }),
    volume: Object.freeze({ min: 0, max: 100, default: 50 }),
    pitch: Object.freeze({ min: 0.5, max: 2, default: 1 }),
  }),
])

const tts = Object.freeze({
  responseType: 'json',
  models: BAILIAN_TTS_MODELS,
  textMaxLength: MAX_TTS_CHARACTERS,

  request(args) {
    const model = args?.model
    if (!BAILIAN_TTS_MODELS.includes(model)) throw new Error('语音合成模型无效。')
    const text = typeof args.text === 'string' ? args.text.trim() : ''
    if (!text) throw new Error('请输入要合成的文本。')
    if (text.length > model.maxCharacters) throw new Error(`文本超过 ${model.maxCharacters} 字符上限，请分段合成。`)
    const voice = typeof args.voice === 'string' && args.voice.trim() ? args.voice.trim() : model.defaultVoice
    if (!VOICE_ID.test(voice)) throw new Error('音色 ID 无效。')
    const format = choice(model.formats, args.format, model.defaultFormat, '音频格式')
    const sampleRate = args.sample_rate ?? model.defaultSampleRate
    if (!model.sampleRates.includes(sampleRate)) throw new Error(`采样率无效，可选：${model.sampleRates.join('、')}。`)
    if (format === 'opus' && !model.opusSampleRates.includes(sampleRate)) {
      throw new Error(`opus 格式的采样率无效，可选：${model.opusSampleRates.join('、')}。`)
    }
    // 可选参数缺省不发送（用上游默认）；显式给出时必须是合法取值，不静默夹到边界。
    const input = { text, voice, format, sample_rate: sampleRate }
    if (args.volume !== undefined && args.volume !== null) input.volume = numberInRange(args.volume, model.volume.min, model.volume.max, '音量')
    if (args.speed !== undefined && args.speed !== null) input.rate = numberInRange(args.speed, model.speed.min, model.speed.max, '语速')
    if (args.pitch !== undefined && args.pitch !== null) input.pitch = numberInRange(args.pitch, model.pitch.min, model.pitch.max, '音调')
    const language = languageCodeOf(args.language)
    if (language) input.language_hints = [language]
    // 情感 / 风格是自然语言指令（官方：控制方言、情感或角色）。
    if (typeof args.emotion === 'string' && args.emotion.trim()) input.instruction = args.emotion.trim().slice(0, 200)
    return { url: TTS_URL, init: { method: 'POST', headers: { ...JSON_HEADERS }, body: JSON.stringify({ model: model.id, input }) } }
  },

  parseResponse(response) {
    const audio = outputOf(response).audio
    const url = mediaHttpsUrl(isRecord(audio) ? audio.url : '', { upgradeHttp: true })
    if (!url) throw upstreamFailure('语音合成失败', response)
    const result = { url }
    const extension = audioMimeOf(url.split(/[?#]/)[0].split('.').pop())
    if (extension && extension !== 'audio/pcm') result.mediaType = extension
    // `expires_at` 是 epoch 秒；只接受合理的正数。
    const expiresAt = isRecord(audio) && typeof audio.expires_at === 'number' && Number.isFinite(audio.expires_at) && audio.expires_at > 0
      ? audio.expires_at * 1000 : 0
    if (expiresAt) result.expiresAt = expiresAt
    const characters = isRecord(response) && isRecord(response.usage) ? response.usage.characters : undefined
    if (Number.isSafeInteger(characters) && characters >= 0) result.usage = { characters }
    return result
  },

  download: Object.freeze({
    allowedHosts: BAILIAN_RESULT_HOSTS,
    maxBytes: MAX_AUDIO_BYTES,
    // 按文件头校验（mp3 / wav / ogg 容器）；校验出的类型即落盘 MIME。
    validate: bytes => sniffAudioMediaType(bytes) || null,
  }),
})

/* ------------------------------ 语音识别 ------------------------------ */

// 官方接入脚本的 MIME 清单即支持的容器格式。
const ASR_FORMATS = Object.freeze(['aac', 'amr', 'flac', 'm4a', 'mp3', 'ogg', 'opus', 'wav', 'webm'])

export const BAILIAN_ASR_MODELS = Object.freeze([
  Object.freeze({
    id: 'qwen-audio-3.0-asr-flash', title: 'Qwen-Audio 3.0 ASR Flash',
    formats: ASR_FORMATS,
    // 官方：单次音频时长不超过 5 分钟。
    maxSeconds: 300,
    languages: TTS_LANGUAGES,
  }),
])

const asr = Object.freeze({
  responseType: 'json',
  models: BAILIAN_ASR_MODELS,

  request(args, context, inputs) {
    const model = args?.model
    if (!BAILIAN_ASR_MODELS.includes(model)) throw new Error('语音识别模型无效。')
    const audio = audioInputOf(inputs)
    if (!model.formats.includes(audio.format)) throw new Error(`音频格式无效，可选：${model.formats.join('、')}。`)
    if (audio.base64.length > MAX_ASR_BASE64) throw new Error('音频文件过大，无法提交识别。')
    const sampleRate = inputs?.sampleRate
    const language = languageCodeOf(args.language)
    return {
      url: ASR_URL,
      init: {
        method: 'POST',
        headers: { ...JSON_HEADERS },
        body: JSON.stringify({
          model: model.id,
          input: { messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: `data:${audio.mediaType};base64,${audio.base64}` } }] }] },
          parameters: {
            format: audio.format,
            // 官方把 `sample_rate` 记为字符串；PCM 之外可省略。
            ...(Number.isSafeInteger(sampleRate) && sampleRate > 0 ? { sample_rate: String(sampleRate) } : {}),
            ...(language && model.languages.includes(language) ? { language_hints: [language] } : {}),
          },
        }),
      },
    }
  },

  parseResponse(response) {
    const output = outputOf(response)
    if (typeof output.text !== 'string') throw upstreamFailure('语音识别失败', response)
    const result = { text: output.text.slice(0, MAX_DETAILS) }
    const duration = isRecord(response) && isRecord(response.usage) ? response.usage.duration : undefined
    if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) result.durationSeconds = duration
    const sentence = isRecord(output.sentence) ? output.sentence : null
    // 词级时间戳等明细只在确实存在时附带，且截断到上限。
    if (sentence && Array.isArray(sentence.words) && sentence.words.length) {
      result.details = JSON.stringify(sentence).slice(0, MAX_DETAILS)
    }
    return result
  },
})

/* -------------------------------- entry -------------------------------- */

/**
 * 构造百炼的媒体 provider entry。由管理器（`lib/apikey-channel.js`）经
 * `spec.media = { module, register }` 调用，并注入：
 * - `resolveContexts: async () => [{ id: keyScope, key }]`（无 Key 返回空数组）；
 * - `isEnabled: modality => boolean`（全局硬闸 × 渠道显式许可，由自动化设置计算）。
 */
export function createMediaProvider({ resolveContexts, isEnabled } = {}) {
  if (typeof resolveContexts !== 'function' || typeof isEnabled !== 'function') throw new Error('百炼媒体提供方声明无效')
  return Object.freeze({
    id: 'bailian',
    title: '阿里云百炼',
    modalities: Object.freeze({ audio: true, video: true }),
    resolveContexts,
    isEnabled,
    audio: Object.freeze({ tts, asr }),
    video,
  })
}
