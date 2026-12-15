// Step Plan（阶跃星辰）的媒体规格：语音合成 + 语音识别（设计 §6.2 的 provider entry，P1 只有音频）。
//
// 官方文档（2026-12-15 核对，公开文档，未做付费探针）：
// - 接入总览：https://platform.stepfun.com/docs/zh/step-plan/integrations/audio-api
//   Step Plan 的语音接口统一走 `/step_plan/v1/...`，参数与开放平台一致；套餐内模型为
//   `stepaudio-2.5-tts`（语音合成）与 `stepaudio-2.5-asr`，后者只能经 HTTP + SSE 调用。
// - 语音合成：https://platform.stepfun.com/docs/zh/api-reference/audio/create-audio
//   `POST /step_plan/v1/audio/speech` → **音频二进制**。`input` ≤ 1000 字符；`voice` 必填；
//   `response_format` 为 wav / mp3 / flac / opus / pcm；`speed` 0.5–2；`volume` 0.1–2.0；
//   `sample_rate` 为 8000 / 16000 / 22050 / 24000 / 48000；`instruction` 仅本模型生效、≤ 200 字符。
//   ⚠️ `stepaudio-2.5-tts` 不支持 `voice_label`，传入会报错 —— 情感一律走 `instruction`。
// - 语音识别：https://platform.stepfun.com/docs/zh/api-reference/audio/asr-sse
//   `POST /step_plan/v1/audio/asr/sse`，`Accept: text/event-stream`，音频以 Base64 放在
//   `audio.data`。SSE 事件：`transcript.text.delta`（增量）、`transcript.text.done`（完整文本）、
//   `error`（失败）。
//
// 协议差异落在这里，共享执行器不认识渠道（审查 P1-3）：TTS 是**二进制**响应、ASR 是 **SSE**，
// 都由 `responseType` 声明，执行器负责有界读取与拆帧，规格只做语义解析。
//
// 本模块只声明数据与纯函数：不发请求、不读凭据、不拼 Key。
//
// 未决项：
// - 官方音色表来自开放平台文档；Step Plan 套餐内实际可用的音色子集未做探针确认，所以音色只校验形态。
// - 上游非 2xx 时的错误体形状官方未给示例，由执行器按 HTTP 状态报错，规格不解析错误体。
import {
  audioInputOf, choice, isRecord, numberInRange, redactText,
  resolveMediaModels, sniffAudioMediaType, upstreamFailure,
} from './shared.js'
import { STEP_TTS_VOICES } from './data/step-tts-voices.js'

const BASE = 'https://api.stepfun.com/step_plan/v1'
const TTS_URL = `${BASE}/audio/speech`
const ASR_URL = `${BASE}/audio/asr/sse`
const JSON_HEADERS = Object.freeze({ 'content-type': 'application/json' })

const VOICE_ID = /^[A-Za-z0-9_.-]{1,128}$/
const LANGUAGE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/
const MAX_INSTRUCTION = 200
const MAX_HOTWORDS = 200
const MAX_HOTWORD_LENGTH = 32
const MAX_ASR_BASE64 = 64 * 1024 * 1024
const MAX_DETAILS = 60_000

/* ------------------------------ 语音合成 ------------------------------ */

/**
 * 语音合成模型。输出格式不含 `pcm`：裸采样没有文件头，而 `parseResponse` 拿不到本次请求的
 * 采样率，无法在规格内可靠地包成 WAV。宿主朗读需要的 `pcm-s16le` 属于 `entry.speech`（设计 §12），
 * 不在 P1 的 Agent 工具范围内。
 */
export const STEP_TTS_MODELS = Object.freeze([
  Object.freeze({
    id: 'stepaudio-2.5-tts', title: 'StepAudio 2.5 TTS',
    // 官方音色表中标注适用于本模型的音色（开放平台文档）；套餐内可用子集未探针确认，故非封闭枚举。
    voices: STEP_TTS_VOICES,
    defaultVoice: 'cixingnansheng',
    formats: Object.freeze(['mp3', 'wav', 'opus']), defaultFormat: 'mp3',
    sampleRates: Object.freeze([8000, 16000, 22050, 24000, 48000]), defaultSampleRate: 24000,
    maxCharacters: 1000,
    supportsInstruction: true,
    // 上游单位：语速 0.5–2，音量 0.1–2.0；本模型没有音调参数。
    speed: Object.freeze({ min: 0.5, max: 2, default: 1 }),
    volume: Object.freeze({ min: 0.1, max: 2, default: 1 }),
  }),
])

const ttsSpec = models => Object.freeze({
  responseType: 'binary',
  models,
  textMaxLength: 1000,

  request(args) {
    const model = args?.model
    if (!models.includes(model)) throw new Error('语音合成模型无效。')
    const text = typeof args.text === 'string' ? args.text.trim() : ''
    if (!text) throw new Error('请输入要合成的文本。')
    if (text.length > model.maxCharacters) throw new Error(`文本超过 ${model.maxCharacters} 字符上限，请分段合成。`)
    const voice = typeof args.voice === 'string' && args.voice.trim() ? args.voice.trim() : model.defaultVoice
    if (!VOICE_ID.test(voice)) throw new Error('音色 ID 无效。')
    if (args.pitch !== undefined && args.pitch !== null) throw new Error('该语音合成模型不支持音调参数。')
    const sampleRate = args.sample_rate ?? model.defaultSampleRate
    if (!model.sampleRates.includes(sampleRate)) throw new Error(`采样率无效，可选：${model.sampleRates.join('、')}。`)
    // 可选参数缺省不发送（用上游默认）；显式给出时必须是合法取值，不静默夹到边界。
    const body = { model: model.id, input: text, voice, response_format: choice(model.formats, args.format, model.defaultFormat, '音频格式'), sample_rate: sampleRate }
    if (args.speed !== undefined && args.speed !== null) body.speed = numberInRange(args.speed, model.speed.min, model.speed.max, '语速')
    if (args.volume !== undefined && args.volume !== null) body.volume = numberInRange(args.volume, model.volume.min, model.volume.max, '音量')
    // 情感 / 风格是自然语言指令（官方：全局语境，设定整段音频的情绪基调）。
    if (typeof args.emotion === 'string' && args.emotion.trim()) body.instruction = args.emotion.trim().slice(0, MAX_INSTRUCTION)
    return { url: TTS_URL, init: { method: 'POST', headers: { ...JSON_HEADERS }, body: JSON.stringify(body) } }
  },

  /** 二进制响应。上游偶有 2xx + JSON 错误体的写法，先识别再决定是音频还是错误。 */
  parseResponse(response) {
    const bytes = response?.bytes
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength) throw new Error('语音合成失败：上游未返回音频数据。')
    const head = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 64 * 1024))).toString('utf8')
    if (/^\s*\{/.test(head)) {
      let json = null
      try { json = JSON.parse(Buffer.from(bytes).toString('utf8')) } catch { /* 不是 JSON，按音频继续 */ }
      if (isRecord(json)) throw upstreamFailure('语音合成失败', json)
    }
    const mediaType = sniffAudioMediaType(bytes)
    if (!mediaType) throw new Error('语音合成失败：上游返回了无法识别的音频数据。')
    return { bytes, mediaType }
  },
})

/* ------------------------------ 语音识别 ------------------------------ */

// 官方：音频容器格式支持 ogg、mp3、wav、pcm、m4a。
export const STEP_ASR_MODELS = Object.freeze([
  Object.freeze({ id: 'stepaudio-2.5-asr', title: 'StepAudio 2.5 ASR', formats: Object.freeze(['ogg', 'mp3', 'wav', 'pcm', 'm4a']) }),
])

const hotwordsOf = value => {
  if (!Array.isArray(value)) return undefined
  const words = [...new Set(value.filter(word => typeof word === 'string' && word.trim()).map(word => word.trim().slice(0, MAX_HOTWORD_LENGTH)))].slice(0, MAX_HOTWORDS)
  return words.length ? words : undefined
}

const asrSpec = models => Object.freeze({
  responseType: 'sse',
  models,

  request(args, context, inputs) {
    const model = args?.model
    if (!models.includes(model)) throw new Error('语音识别模型无效。')
    // 本模型的音频必须以 Base64 提交；只给公网 URL 的输入在本地拒绝（不替调用方下载）。
    if (typeof inputs?.url === 'string' && inputs.url.trim() && inputs.data === undefined) {
      throw new Error('该语音识别模型不支持 URL 直接提交，请提供音频文件或对话附件。')
    }
    const audio = audioInputOf(inputs)
    // 官方的 `format.type` 是**容器**格式（ogg / mp3 / wav / pcm / m4a）：Opus 封在 Ogg 容器里，按 ogg 提交。
    const container = audio.format === 'opus' ? 'ogg' : audio.format
    if (!model.formats.includes(container)) throw new Error(`音频格式无效，可选：${model.formats.join('、')}。`)
    if (audio.base64.length > MAX_ASR_BASE64) throw new Error('音频文件过大，无法提交识别。')
    // pcm 没有文件头：采样率、位深、声道必须由调用方给出，缺了在本地拒绝。
    const format = { type: container }
    if (container === 'pcm') {
      const rate = inputs?.sampleRate
      const channels = inputs?.channels ?? 1
      if (!Number.isSafeInteger(rate) || rate <= 0) throw new Error('PCM 音频需要提供采样率。')
      if (!Number.isSafeInteger(channels) || channels < 1 || channels > 8) throw new Error('PCM 音频的声道数无效。')
      Object.assign(format, { codec: 'pcm_s16le', rate, bits: 16, channel: channels })
    }
    const language = typeof args.language === 'string' ? args.language.trim().toLowerCase() : ''
    if (language && !LANGUAGE.test(language)) throw new Error('识别语言代码无效。')
    const transcription = { model: model.id }
    if (language) transcription.language = language
    const hotwords = hotwordsOf(args.hotwords)
    if (hotwords) transcription.hotwords = hotwords
    // 时间戳明细只在调用方明确要词级信息时请求。
    if (args.word_info === true) transcription.enable_timestamp = true
    return {
      url: ASR_URL,
      init: {
        method: 'POST',
        headers: { ...JSON_HEADERS, accept: 'text/event-stream' },
        body: JSON.stringify({ audio: { data: audio.base64, input: { transcription, format } } }),
      },
    }
  },

  /**
   * SSE 事件流 → `{ text, details? }`。
   * - 以 `transcript.text.done` 的完整文本为准；没有收到 done 就结束的流视为结果不完整，不返回半截文本。
   * - 事件类型优先取 JSON 的 `type`，缺失时回落到 SSE 的 `event:` 行。
   * - `error` 事件只带出脱敏后的文案。
   */
  parseResponse(response) {
    let text = ''
    let done = false
    let failed = null
    const timestamps = []
    for (const event of Array.isArray(response?.events) ? response.events : []) {
      if (typeof event?.data !== 'string' || !event.data.trim() || event.data.trim() === '[DONE]') continue
      let data
      try { data = JSON.parse(event.data) } catch { continue }
      if (!isRecord(data)) continue
      const type = typeof data.type === 'string' ? data.type : typeof event.event === 'string' ? event.event : ''
      if (type === 'transcript.text.delta') {
        if (typeof data.delta === 'string') {
          text += data.delta
          if (Number.isFinite(data.start_time) && Number.isFinite(data.end_time)) {
            timestamps.push({ text: data.delta, start_time: data.start_time, end_time: data.end_time })
          }
        }
      } else if (type === 'transcript.text.done') {
        if (typeof data.text === 'string') text = data.text
        done = true
      } else if (type === 'error') {
        failed = redactText(data.message) || '上游未说明失败原因'
      }
    }
    if (failed) throw new Error(`语音识别失败：${failed}`)
    if (!done) throw new Error(text ? '语音识别失败：识别结果不完整。' : '语音识别失败：上游未返回识别结果。')
    const result = { text: text.slice(0, MAX_DETAILS) }
    if (timestamps.length) result.details = JSON.stringify(timestamps).slice(0, MAX_DETAILS)
    return result
  },
})

/* -------------------------------- entry -------------------------------- */

/* -------------------------------- 目录 -------------------------------- */

/** 已核实的媒体目录行：语音合成为 audio/tts，语音识别为 audio/asr。 */
export const STEP_MEDIA_ROWS = Object.freeze([
  ...STEP_TTS_MODELS.map(model => Object.freeze({ id: model.id, modality: 'audio', operation: 'tts' })),
  ...STEP_ASR_MODELS.map(model => Object.freeze({ id: model.id, modality: 'audio', operation: 'asr' })),
])

// 上游 `model_type` 是权威判据（2026-12-02 真拉核对）：语音合成 / 语音识别 / 实时语音。
const STEP_MEDIA_TYPES = Object.freeze({ 语音合成: 'tts', 语音识别: 'asr' })

/**
 * 从聊天目录的同一次 `/step_plan/v1/models` 响应分流媒体行：按上游 `model_type` 判定类别，
 * 且只收录本规格已实现并经官方文档核实的 id（`stepaudio-2.5-tts` / `stepaudio-2.5-asr`）；
 * 实时语音模型与开放平台的其他语音模型不在 P1 范围内，不产出。
 */
export function parseMediaCatalog(json) {
  if (!isRecord(json) || !Array.isArray(json.data)) return []
  const known = new Map(STEP_MEDIA_ROWS.map(row => [row.id, row]))
  const rows = []
  const seen = new Set()
  for (const entry of json.data) {
    const id = isRecord(entry) ? entry.id : undefined
    const operation = STEP_MEDIA_TYPES[String(isRecord(entry) ? entry.model_type : '').trim()]
    const row = typeof id === 'string' ? known.get(id) : undefined
    if (!row || !operation || row.operation !== operation || seen.has(id)) continue
    seen.add(id)
    rows.push(row)
  }
  return rows
}

/* -------------------------------- entry -------------------------------- */

/**
 * 构造 Step Plan 的媒体 provider entry。由管理器经 `spec.media = { module, register }` 调用，并注入
 * `resolveContexts: async () => [{ id: keyScope, key }]`、`isEnabled: modality => boolean` 与
 * `readMediaCatalog: async () => { models, source, error }`：来源是远端 / 缓存时只提供目录里有的
 * 已核实模型；来源是 fallback（或管理器未提供该接口）时才使用静态清单。
 */
export async function createMediaProvider({ resolveContexts, isEnabled, readMediaCatalog } = {}) {
  if (typeof resolveContexts !== 'function' || typeof isEnabled !== 'function') throw new Error('Step Plan 媒体提供方声明无效')
  let catalog = null
  if (typeof readMediaCatalog === 'function') {
    try { catalog = await readMediaCatalog() } catch { catalog = null }
  }
  const of = (verified, operation) => resolveMediaModels({ catalog, verified, modality: 'audio', operation })
  return Object.freeze({
    id: 'stepfun',
    title: 'Step Plan',
    modalities: Object.freeze({ audio: true }),
    resolveContexts,
    isEnabled,
    audio: Object.freeze({ tts: ttsSpec(of(STEP_TTS_MODELS, 'tts')), asr: asrSpec(of(STEP_ASR_MODELS, 'asr')) }),
  })
}

/** 规格挂载描述：`lib/apikey-providers.js` 的 `media` 字段与此保持同一份语义。 */
export const MEDIA_MOUNT = Object.freeze({ register: 'createMediaProvider', parseCatalog: parseMediaCatalog, fallback: STEP_MEDIA_ROWS })
