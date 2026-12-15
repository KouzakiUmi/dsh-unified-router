// Agnes Video 2.5 的媒体规格（设计 §6.2 的 provider entry，P1 只有视频）。
//
// 官方文档（2026-12-15 核对，公开文档，未做付费探针）：
// https://wiki.agnes-ai.cn/zh-Hans/docs/agnes-video-25
// - 创建：`POST https://api.agnes-ai.cn/v1/videos`，Bearer 鉴权。请求体 `model` / `prompt` / `mode` /
//   `seconds`（字符串 "4"–"12"）/ `size`（"720P" | "1080P" | "1K" | "2K"）/ `aspect_ratio` / 可选 `seed`。
// - 创建回执里的 **`video_id` 才是查询用的视频 ID**；`id` / `task_id` 只是任务标识，拿去查询会 404。
// - 查询：`GET https://api.agnes-ai.cn/agnesapi?video_id=<VIDEO_ID>&model_name=agnes-video-2.5`，
//   状态 `queued` / `in_progress` / `completed` / `failed`；只有 `completed` 时顶层 `url` 才是可交付地址。
//
// P1 边界（设计 §8）：只开放文生视频。首尾帧与多模态参考要求**公网可访问的 URL** 素材，
// 会话图片是 data URI、形态不匹配，在本地拒绝、不创建计费任务；后续阶段再开放。
//
// 本模块只声明数据与纯函数：不发请求、不读凭据、不拼 Key。
//
// 未决项：官方文档的结果地址只给了 `https://example.com/...` 占位示例，没有披露真实下载主机。
// 因此 `download.allowedHosts` 默认为空 —— 结果主机需经一次付费探针确认后，由执行器通过环境变量
// `UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS` 追加；在那之前下载会被精确白名单拒绝（fail-closed）。
import { TASK_STATUS, choice, exactHosts, integerInRange, isRecord, mediaHttpsUrl, redactText, remoteTaskIdOf, resolveMediaModels, safeCode } from './shared.js'

const BASE = 'https://api.agnes-ai.cn'
const VIDEO_SUBMIT_URL = `${BASE}/v1/videos`
const VIDEO_POLL_URL = `${BASE}/agnesapi`
const JSON_HEADERS = Object.freeze({ 'content-type': 'application/json', accept: 'application/json' })

const MAX_PROMPT = 8000
const MAX_VIDEO_BYTES = 512 * 1024 * 1024
const MAX_SEED = 2147483647
const integers = (from, to) => Object.freeze(Array.from({ length: to - from + 1 }, (_, index) => from + index))

/** 缺省档位取官方示例用的 720P / 5 秒 / 16:9：视频按分辨率与时长计费，省略参数时落在较便宜的一档。 */
export const AGNES_VIDEO_MODELS = Object.freeze([
  Object.freeze({
    id: 'agnes-video-2.5', title: 'Agnes Video 2.5',
    modes: Object.freeze(['text-to-video']),
    durations: integers(4, 12), defaultDuration: 5,
    resolutions: Object.freeze(['720P', '1080P', '1K', '2K']), defaultResolution: '720P',
    ratios: Object.freeze(['21:9', '16:9', '4:3', '1:1', '3:4', '9:16']), defaultRatio: '16:9',
    // 查询接口要求随视频 ID 一起带上模型名。
    pollModelName: 'agnes-video-2.5',
  }),
])

const VIDEO_STATUS = Object.freeze({
  QUEUED: TASK_STATUS.pending,
  IN_PROGRESS: TASK_STATUS.running,
  COMPLETED: TASK_STATUS.succeeded,
  FAILED: TASK_STATUS.failed,
})
const statusOf = value => VIDEO_STATUS[String(value).toUpperCase()] ?? TASK_STATUS.unknown

// 函数名保持 `video`（理由见 ./bailian.js 的同名函数）。
const video = models => Object.freeze({
  models,
  // 官方未提供幂等键，也没有按幂等键反查任务的接口。
  idempotency: null,
  promptMaxLength: MAX_PROMPT,
  // 官方建议每隔 1–2 秒查询一次，直至 completed 或 failed。
  pollIntervalMs: 2000,

  submit(args) {
    const model = args?.model
    if (!models.includes(model)) throw new Error('视频模型无效。')
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
    if (!prompt || prompt.length > MAX_PROMPT) throw new Error(`请输入 1 至 ${MAX_PROMPT} 字符的视频描述。`)
    const body = {
      model: model.id,
      prompt,
      mode: 'text',
      // 官方要求 `seconds` 是字符串。
      seconds: String(choice(model.durations, args.duration, model.defaultDuration, '时长')),
      size: choice(model.resolutions, args.resolution, model.defaultResolution, '分辨率'),
      aspect_ratio: choice(model.ratios, args.ratio, model.defaultRatio, '宽高比'),
    }
    if (args.seed !== undefined && args.seed !== null) body.seed = integerInRange(args.seed, 0, MAX_SEED, '随机种子')
    return { url: VIDEO_SUBMIT_URL, init: { method: 'POST', headers: { ...JSON_HEADERS }, body: JSON.stringify(body) } }
  },

  poll(remoteTaskId) {
    // 官方：带 `model_name` 的查询适用于全部模式，是推荐轮询方式。
    const query = new URLSearchParams({ video_id: remoteTaskIdOf(remoteTaskId, '视频 ID'), model_name: AGNES_VIDEO_MODELS[0].pollModelName })
    return { url: `${VIDEO_POLL_URL}?${query}`, init: { method: 'GET', headers: { ...JSON_HEADERS } } }
  },

  /**
   * 创建回执 → 远端任务号。**只认 `video_id`**：`id` / `task_id` 查询会 404，宁可判为
   * 「提交结果不明」也不能拿错 ID 去轮询一个已计费的任务。
   */
  parseSubmission(json) {
    if (!isRecord(json) || typeof json.video_id !== 'string' || !json.video_id.trim()) {
      throw new Error('视频任务提交失败：上游未返回 video_id。')
    }
    return { remoteTaskId: remoteTaskIdOf(json.video_id, '视频 ID'), status: statusOf(json.status) }
  },

  parseTask(json) {
    if (!isRecord(json)) return { status: TASK_STATUS.unknown }
    const status = statusOf(json.status)
    if (status === TASK_STATUS.failed) {
      const error = isRecord(json.error) ? json.error : {}
      return {
        status,
        error: { code: safeCode(error.code, 'VideoGenerationFailed'), message: redactText(error.message) || '上游未说明失败原因' },
      }
    }
    const result = { status }
    if (status === TASK_STATUS.succeeded) {
      const url = mediaHttpsUrl(json.url)
      // 官方：只有 `completed` 时 `url` 才可交付。已计费却拿不到可用地址时保留 succeeded，
      // 由执行器按「下载中断」处理，不谎报任务失败。
      if (url) result.downloadUrl = url
      else result.error = { code: 'MissingVideoUrl', message: '上游未返回有效的视频地址。' }
    }
    // 官方示例里 `expires_at` 为 null；有值时按 epoch 秒转毫秒。
    if (typeof json.expires_at === 'number' && Number.isFinite(json.expires_at) && json.expires_at > 0) result.expiresAt = json.expires_at * 1000
    return result
  },

  // 真实结果主机官方未披露（见文件头未决项）；规格外主机由执行器经环境变量追加。
  download: Object.freeze({ allowedHosts: exactHosts([]), maxBytes: MAX_VIDEO_BYTES, validate: 'mp4' }),
})

/* -------------------------------- 目录 -------------------------------- */

/** 已核实的媒体目录行。 */
export const AGNES_MEDIA_ROWS = Object.freeze(AGNES_VIDEO_MODELS.map(model => Object.freeze({ id: model.id, modality: 'video' })))

/**
 * 从聊天目录的同一次 `/v1/models` 响应分流媒体行。该目录只有 id（没有类型字段），所以只收录
 * 本规格已实现且经官方文档核实的 id；`agnes-image-*` 与旧的视频模型 id 不产出。
 */
export function parseMediaCatalog(json) {
  if (!isRecord(json) || !Array.isArray(json.data)) return []
  const known = new Map(AGNES_MEDIA_ROWS.map(row => [row.id, row]))
  const rows = []
  const seen = new Set()
  for (const entry of json.data) {
    const id = isRecord(entry) ? entry.id : undefined
    const row = typeof id === 'string' ? known.get(id) : undefined
    if (!row || seen.has(id)) continue
    seen.add(id)
    rows.push(row)
  }
  return rows
}

/* -------------------------------- entry -------------------------------- */

/**
 * 构造 Agnes 的媒体 provider entry。由管理器经 `spec.media = { module, register }` 调用，并注入
 * `resolveContexts: async () => [{ id: keyScope, key }]`、`isEnabled: modality => boolean` 与
 * `readMediaCatalog: async () => { models, source, error }`：来源是远端 / 缓存时只提供目录里有的
 * 已核实模型（目录里没有视频模型就没有可用视频模型）；来源是 fallback（或管理器未提供该接口）
 * 时才使用静态清单。
 */
export async function createMediaProvider({ resolveContexts, isEnabled, readMediaCatalog } = {}) {
  if (typeof resolveContexts !== 'function' || typeof isEnabled !== 'function') throw new Error('Agnes 媒体提供方声明无效')
  let catalog = null
  if (typeof readMediaCatalog === 'function') {
    try { catalog = await readMediaCatalog() } catch { catalog = null }
  }
  return Object.freeze({
    id: 'agnes',
    title: 'Agnes',
    modalities: Object.freeze({ video: true }),
    resolveContexts,
    isEnabled,
    video: video(resolveMediaModels({ catalog, verified: AGNES_VIDEO_MODELS, modality: 'video' })),
  })
}

/** 规格挂载描述：`lib/apikey-providers.js` 的 `media` 字段与此保持同一份语义。 */
export const MEDIA_MOUNT = Object.freeze({ register: 'createMediaProvider', parseCatalog: parseMediaCatalog, fallback: AGNES_MEDIA_ROWS })
