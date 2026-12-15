// WorkBuddy（中国版）账号绑定的媒体规格：图像 execute 钩子 + 视频异步 entry（P2-0 离线骨架）。
//
// 证据分级与出处见 docs/NON-TEXT-MODEL-P2-RESEARCH.md §3（2026-12-16 另行核对社区实测文档
// dingminhua/dsh-connect-workbuddy 的 IMAGE_GEN.md / VIDEO_GEN.md，取证版本 4.13.2）：
// - 【官方】WorkBuddy CLI 工具参考列出 ImageGen / VideoGen（均需权限）；**HTTP 端点契约来自社区
//   对官方 CLI 的实测**，不是腾讯公开的模型 API。能力位（channel-specs 的 capabilities.media）在
//   真实探针之前保持关闭：本模块只是实现，登记后也因 isEnabled 恒为 false 而不可用。
// - 生图 / 改图：`POST {endpoint}/v2/images/generations`、`POST {endpoint}/v2/images/edits`。
//   请求体按官方 CLI `buildBaseRequestBody` 的分支：`hunyuan-*` → `{model, prompt, size, n:1}`
//   （只加 n，不加 response_format）；`gemini-*` → `{model, prompt, size}`；其它 → 再加
//   `response_format:'b64_json'`。改图把输入图（data URL 数组）放进 `image` 字段。
//   响应 `{code, msg, requestId, data:{created, data:[{url|b64_json}], usage:{credit}}}`；
//   **HTTP 200 也可能 `code !== 0`**。国内区产物是 24 小时有效的 COS 签名 URL。
// - 视频：`POST /v2/videos/generations` → `data.id`；`POST /v2/videos/tasks`（体 `{task_id}`）轮询；
//   `status === 'completed'` 取 `data.videos[].url` 与 `data.credit`，`failed` 为终态。
//   **`credit` 只在第一次查到 completed 时返回**，重复查询没有。
// - 计费只认回执（`usage.credit` / `data.credit`）；目录、套餐与社区单价都不是当前账号的结果。
//
// 纪律：
// - 本模块只声明数据与纯函数：不读凭据、不拼账号头。出站一律经管理器注入的**固定账号发送器**
//   （`context.fetch`）——它禁重放、不换号；本模块自己也不重试任何创建请求。创建请求出站后的
//   失败一律按「结果不明」报告，不自动重发。
// - 下载只认研究记录的**精确 host**（无通配），且始终无凭据。生图产物主机有实测记录；
//   **视频产物主机尚无记录**，白名单留空，由共享执行器在创建计费任务之前本地拒绝
//   （`UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS` 可由用户显式追加）。
// - 媒体目录取自**该账号自己的** `/v3/config`（按标签筛）；权益与参数清单逐账号，不跨账号复用。
// - 交给执行器的错误只有两种：本模块的**本地固定文案**（附白名单 code），或管理器的「未出站」拒绝。
//   上游正文、响应流的错误、带签名的产物地址都不进错误文案；「已答复但读不出 / 产物取不回」
//   一律提示可能已扣费且不会自动重试。
//
// 未决项（探针后收敛，代码按 fail-closed 处理）：
// - 请求头沿用仓库 vendor 的 `sign()` 与聊天头（与社区 `imageHeaders()` 大体同源但不完全一致），
//   兼容性待探针。
// - `hunyuan-image-alpha-edit` 的尺寸上限未单独实测，暂按同族文生图模型的实测边界本地校验。
// - 部分国内账号的目录条目没有 `videoGeneration`：此时时长 / 分辨率**原样透传**交上游判，不盲拒；
//   参考素材能力未声明一律不开放（P2 只开文生视频与首帧图生视频）。
import { assertDownloadUrl, downloadMediaBytes, resolveAllowedHosts } from '../media-download.js'
import { sniffMediaType } from '../media-input.js'
import { TASK_STATUS, exactHosts, isRecord, mediaHttpsUrl, remoteTaskIdOf, safeCode } from './shared.js'

/**
 * 生图产物主机白名单（精确主机名）。证据：2026-10-21 国内区实测，`data.data[0].url` 指向该 COS 桶
 * （`q-sign-time` 起止各 24 小时）。是否多桶 / 随账号变化未知：不在表内的主机默认拒绝。
 */
export const WORKBUDDY_IMAGE_HOSTS = exactHosts(['ai-corpus-backup-1258344699.cos.ap-beijing.myqcloud.com'])
/**
 * 视频产物主机白名单。社区实测只记录了「签名直链」（约 12 小时有效），**没有精确 host** ——
 * 不按 `*.cos.*.myqcloud.com` 之类的通配去猜。留空意味着共享执行器会在创建计费任务之前本地拒绝；
 * 探针登记实测 host 或用户显式配置环境变量后才可用。
 */
export const WORKBUDDY_VIDEO_HOSTS = exactHosts([])

/** `/v3/config` 里本规格认识的媒体标签。 */
export const MEDIA_TAGS = Object.freeze(['text-to-image', 'image-to-image', 'text-to-video', 'image-to-video'])

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/
const JSON_HEADERS = Object.freeze({ 'content-type': 'application/json', accept: 'application/json' })
// 社区工具的单张输入图上限（按解码后字节计）；上游只接受 data URL。
const MAX_INPUT_IMAGE_BYTES = 8 * 1024 * 1024
// 共享图像执行器对单张产物的上限是 40 MiB，这里取同一上限；b64 响应按 Base64 膨胀留余量。
const MAX_IMAGE_BYTES = 40 * 1024 * 1024
const MAX_IMAGE_JSON_BYTES = 64 * 1024 * 1024
const MAX_VIDEO_BYTES = 512 * 1024 * 1024
// 官方 CLI 对视频描述的上限（文生与反向提示词各 2500 字）。
const MAX_VIDEO_PROMPT = 2500
const DEFAULT_VIDEO_SECONDS = 5
// 文生视频可带的画面比例（首帧图生视频的比例由输入图决定，不带该字段）。
const TEXT_TO_VIDEO_RATIOS = Object.freeze(['16:9', '9:16', '1:1'])

/* -------------------------------- 目录 -------------------------------- */

/** 信封里的业务错误码：`code` 为 0 / 缺席时返回空串，否则给出可展示的短码。 */
function envelopeCode(json) {
  const raw = isRecord(json) ? json.code : undefined
  if (raw === undefined || raw === null || raw === '') return ''
  const number = Number(raw)
  return Number.isFinite(number) && number === 0 ? '' : safeCode(String(raw).trim()) || 'UpstreamError'
}

// 只搬已知字段：目录里的其它结构不进缓存，也不参与校验。
function videoGenerationOf(value) {
  if (!isRecord(value)) return undefined
  const out = {}
  if (Array.isArray(value.resolutions)) {
    const list = [...new Set(value.resolutions.filter(item => typeof item === 'string' && item).map(item => item.slice(0, 32)))].slice(0, 16)
    if (list.length) out.resolutions = Object.freeze(list)
  }
  if (typeof value.defaultResolution === 'string' && value.defaultResolution) out.defaultResolution = value.defaultResolution.slice(0, 32)
  for (const key of ['defaultSeconds', 'minSeconds', 'maxSeconds']) {
    if (Number.isFinite(value[key]) && value[key] > 0) out[key] = value[key]
  }
  return Object.keys(out).length ? Object.freeze(out) : undefined
}

/**
 * `/v3/config` 响应 → 媒体目录行：只保留带已知媒体标签的模型（`{ id, name, tags, videoGeneration? }`）。
 * 聊天模型、未实现的标签与畸形条目不产出。信封带业务错误码或没有 `data.models` 时抛错，
 * 由调用方回落该账号自己的旧缓存。
 */
export function parseMediaCatalog(json) {
  if (!isRecord(json) || envelopeCode(json) || !isRecord(json.data) || !Array.isArray(json.data.models)) {
    throw new Error('WorkBuddy 媒体目录形状异常。')
  }
  const rows = []
  const seen = new Set()
  for (const entry of json.data.models) {
    const id = typeof entry?.id === 'string' ? entry.id.trim() : ''
    if (!MODEL_ID.test(id) || seen.has(id)) continue
    const tags = [...new Set((Array.isArray(entry.tags) ? entry.tags : []).filter(tag => MEDIA_TAGS.includes(tag)))]
    if (!tags.length) continue
    seen.add(id)
    const videoGeneration = videoGenerationOf(entry.videoGeneration)
    rows.push(Object.freeze({
      id,
      name: typeof entry.name === 'string' && entry.name ? entry.name.slice(0, 160) : id,
      tags: Object.freeze(tags),
      ...(videoGeneration ? { videoGeneration } : {}),
    }))
  }
  return Object.freeze(rows)
}

const rowsOf = catalog => (Array.isArray(catalog?.models) ? catalog.models : []).filter(row => isRecord(row) && typeof row.id === 'string')
const imageRowsOf = catalog => rowsOf(catalog).filter(row => row.tags.some(tag => tag === 'text-to-image' || tag === 'image-to-image'))
const videoRowsOf = catalog => rowsOf(catalog).filter(row => row.tags.some(tag => tag === 'text-to-video' || tag === 'image-to-video'))

// 本模块交给外层的错误只有两种：这里的**本地固定文案**（MediaFailure，附白名单 code），或管理器
// 给出的「未出站」拒绝（notSent:true，同样是固定文案）。上游正文、响应流的错误与带签名的产物
// 地址都不进错误文案 —— 它们可能回显凭据形态或签名参数。
class MediaFailure extends Error {
  constructor(message, code) {
    super(message)
    this.code = code
  }
}
const failure = (message, code) => new MediaFailure(message, code)

/* -------------------------------- 图像 -------------------------------- */

const IMAGE_SIZES = Object.freeze(['1K', '2K'])
const IMAGE_RATIOS = Object.freeze(['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2'])
const TIER_EDGE = Object.freeze({ '1K': 1024, '2K': 2048 })

// 尺寸上限按**选中的模型**算（社区实测），不是全局常量。
// `hunyuan-image-alpha`（2026-10-25 逐档实测）：边长 512–2560，总像素约 419 万
// （`2048x2048` / `2560x1600` 通过，`2560x2560` 被拒）。
const MEASURED_IMAGE_LIMITS = Object.freeze({ minEdge: 512, maxEdge: 2560, maxPixels: 4_194_304 })
// 没有实测记录的模型按更窄的一档本地校验：宁可本地拒绝，也不拿一次扣费请求去撞上游上限。
const UNMEASURED_IMAGE_LIMITS = Object.freeze({ minEdge: 512, maxEdge: 2048, maxPixels: 1_048_576 })
const imageLimitsOf = modelId => (modelId.startsWith('hunyuan-image-alpha') ? MEASURED_IMAGE_LIMITS : UNMEASURED_IMAGE_LIMITS)

/**
 * 档位 + 比例 → 上游的 `size`（`宽x高`）：长边取档位边长（1K = 1024、2K = 2048），短边按比例取整。
 * 越界在本地拒绝，不缩放、不换成别的尺寸（社区工具会等比缩放，这里不替用户改诉求）。
 */
export function imageSizeOf(size, ratio, modelId) {
  const edge = typeof size === 'string' ? TIER_EDGE[size] : undefined
  const match = typeof ratio === 'string' ? /^(\d{1,3}):(\d{1,3})$/.exec(ratio) : null
  if (!edge || !match) throw failure('分辨率档位或宽高比无效。', 'invalid-arguments')
  const [left, right] = [Number(match[1]), Number(match[2])]
  const short = Math.round(edge * Math.min(left, right) / Math.max(left, right))
  const width = left >= right ? edge : short
  const height = left >= right ? short : edge
  const limits = imageLimitsOf(modelId)
  if (Math.min(width, height) < limits.minEdge || Math.max(width, height) > limits.maxEdge || width * height > limits.maxPixels) {
    throw failure(`模型 ${modelId} 不支持 ${size} ${ratio}（边长 ${limits.minEdge}–${limits.maxEdge}，总像素不超过约 ${Math.floor(limits.maxPixels / 10_000)} 万）。请改用更小的档位或别的比例。`, 'unsupported-size')
  }
  return { width, height, size: `${width}x${height}` }
}

/** 官方 CLI `buildBaseRequestBody` 的三个分支；改图在同一份请求体上加 `image`（data URL 数组）。 */
export function buildImageRequest({ endpoint, model, prompt, size, images = [] }) {
  const edit = Array.isArray(images) && images.length > 0
  const body = model.startsWith('hunyuan-') ? { model, prompt, size, n: 1 }
    : model.startsWith('gemini-') ? { model, prompt, size }
      : { model, prompt, size, response_format: 'b64_json' }
  return {
    url: endpoint + (edit ? '/v2/images/edits' : '/v2/images/generations'),
    init: { method: 'POST', headers: { ...JSON_HEADERS }, body: JSON.stringify({ ...body, ...(edit ? { image: images } : {}) }) },
  }
}

/**
 * 响应 → `{ url }` / `{ b64 }`，带 `usage.credits`（实扣，只认 `data.usage.credit`）。
 * 先看信封 `code`（HTTP 200 也可能不是 0），再取 `data.data[0]` 的 `url` 或 `b64_json`。
 * 失败文案只带白名单错误码，不复制上游的 `msg`。
 */
export function parseImageResponse(json) {
  const code = envelopeCode(json)
  if (code) throw failure(`图片生成失败（上游错误码 ${code}）。`, 'upstream-rejected')
  const data = isRecord(json?.data) ? json.data : {}
  const first = Array.isArray(data.data) ? data.data.find(isRecord) : null
  const result = {}
  if (typeof first?.url === 'string' && first.url) result.url = first.url
  else if (typeof first?.b64_json === 'string' && first.b64_json) {
    // OpenAI 风格是裸 Base64；个别网关会写成 Data URL，两种都还原成裸 Base64。
    const raw = first.b64_json
    result.b64 = raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw
  } else throw failure('WorkBuddy 未返回图片数据。', 'empty-result')
  const credit = isRecord(data.usage) ? data.usage.credit : undefined
  if (Number.isFinite(credit)) result.usage = { credits: credit }
  return result
}

const DATA_URI = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=]+)$/i
/** 改图输入必须是图片 data URL，且解码后不超过单张上限（按 Base64 长度推算，不解码整段）。 */
function assertInputImage(image) {
  const match = typeof image === 'string' ? DATA_URI.exec(image) : null
  if (!match) throw failure('改图输入必须是图片的 data URL（PNG / JPEG / WebP 对话附件）。', 'invalid-arguments')
  const base64 = match[1]
  const bytes = Math.floor(base64.length * 3 / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0)
  if (bytes > MAX_INPUT_IMAGE_BYTES) throw failure(`改图输入图超过 ${MAX_INPUT_IMAGE_BYTES / 1024 / 1024} MB 上限。`, 'invalid-arguments')
}

/** 按当次模式（文生 / 改图）的标签组选模型：不匹配的 id 不发上去换一个上游 404。 */
function pickImageModel(rows, requested, mode) {
  const tag = mode === 'edit' ? 'image-to-image' : 'text-to-image'
  const usable = rows.filter(row => row.tags.includes(tag))
  const names = usable.map(row => row.id).join('、') || '无'
  const id = typeof requested === 'string' ? requested : usable[0]?.id
  if (!id) throw failure(`该账号的媒体目录里没有${mode === 'edit' ? '图生图' : '文生图'}模型。`, 'no-media-model')
  if (!rows.some(row => row.id === id)) throw failure(`该账号的媒体目录里没有图像模型「${id}」。可用：${names}`, 'no-media-model')
  if (!usable.some(row => row.id === id)) {
    throw failure(mode === 'edit' ? `图像模型「${id}」不支持改图。可用的图生图模型：${names}` : `图像模型「${id}」只支持改图，不支持纯文字生图。可用的文生图模型：${names}`, 'mode-mismatch')
  }
  return id
}

async function readJsonBounded(response, maxBytes, signal) {
  const reader = response.body?.getReader()
  if (!reader) throw failure('WorkBuddy 未返回可读取的响应。', 'empty-result')
  const chunks = []
  let total = 0
  try {
    for (;;) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (!(value instanceof Uint8Array)) throw failure('WorkBuddy 响应的数据流形状异常。', 'empty-result')
      total += value.byteLength
      if (total > maxBytes) throw failure(`WorkBuddy 响应超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB 上限。`, 'response-too-large')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    try { reader.releaseLock() } catch {}
  }
  try { return JSON.parse(Buffer.concat(chunks, total).toString('utf8')) }
  catch { throw failure('WorkBuddy 未返回有效的 JSON 响应。', 'empty-result') }
}

// 创建请求出站后的失败：不重发。发送器标记为「未出站」的拒绝原样交出（固定文案，改好后可以
// 重试）；其余（网络中断、连接被重置）一律是本地固定文案 —— 结果不明，上游可能已经受理并扣费。
// 错误对象本身的 message 不外传：网络错误可能带着请求地址。
function afterSendFailure(error) {
  if (error?.notSent === true) return error
  return outcomeUnknown()
}
const outcomeUnknown = () => failure('图片请求已发出，但没有收到 WorkBuddy 的答复，结果不明，可能已扣费；请勿立即重试。', 'outcome-unknown')

// 上游已经答复（2xx）之后才失败 —— 空体、坏 JSON、超限、业务错误码、不是图片、地址无效：图片可能
// 已经生成并扣费。与「没有出站」「被上游拒绝」区分开，统一在这一阶段的固定文案末尾提示可能已扣费、
// 不要立即重试（重试就是再买一张）。本地未出站的错误与 4xx 拒绝不加这一句。
const MAYBE_CHARGED = '图片可能已生成并扣费，请勿立即重试。'

// 阶段决定「失败时钱可能花了没有」：出站之后、答复之前 = 结果不明；已答复但内容读不出 = 可能已
// 扣费（由 execute 统一补上提示）；产物取不回 = 已生成。任何不是本模块固定文案的异常都按所在阶段
// 收编成固定文案。
function stageFailure(stage) {
  if (stage.phase === 'request') return outcomeUnknown()
  if (stage.phase === 'read') return failure('WorkBuddy 已答复，但返回的内容无法读取。', 'response-unreadable')
  if (stage.phase === 'download') {
    return failure(`图片已生成${charged(stage.usage)}，但取回图片失败（连接中断或文件校验未通过）。不会自动重新生成，请勿立即重试。`, 'download-failed')
  }
  return failure('图片请求未能完成，没有发送请求；请稍后重试。', 'not-sent')
}

function httpFailure(status, label, routes) {
  if (status === 401 || status === 403) return failure(`WorkBuddy 拒绝了该账号的登录状态（HTTP ${status}），请重新登录后再试。`, 'auth')
  if (status === 404) return failure(`该账号没有可用的${routes}路由（HTTP 404）。`, 'no-route')
  if (status === 429) return failure(`WorkBuddy 限流（HTTP 429），${label}请求未被受理，请稍后再试。`, 'rate-limit')
  // 5xx 发生在出站之后，结果不明；4xx 是上游明确拒绝（未受理、未扣费），不提示可能已扣费。
  return failure(status >= 500
    ? `WorkBuddy ${label}接口出错（HTTP ${status}），结果不明，可能已扣费；请勿立即重试。`
    : `WorkBuddy ${label}请求失败（HTTP ${status}）。`, 'upstream')
}

const charged = usage => (Number.isFinite(usage?.credits) ? `（已扣 ${usage.credits} 积分）` : '（可能已扣积分）')

/* -------------------------------- 视频 -------------------------------- */

const VIDEO_STATUS = Object.freeze({
  pending: TASK_STATUS.pending,
  running: TASK_STATUS.running,
  completed: TASK_STATUS.succeeded,
  succeeded: TASK_STATUS.succeeded,
  failed: TASK_STATUS.failed,
})

// 执行器按精确值提前校验时长；区间过大时清单留空，改由 submit 按目录的上下限校验。
const MAX_DENSE_RANGE = 64
function durationsOf(config) {
  const min = config?.minSeconds, max = config?.maxSeconds
  if (!Number.isInteger(min) || !Number.isInteger(max) || min <= 0 || max < min || max - min > MAX_DENSE_RANGE) return []
  return Array.from({ length: max - min + 1 }, (_, index) => min + index)
}

// 执行器按精确值校验分辨率，而调用方常写小写（目录拼写多为「1080P」，社区实测）：
// 清单同时列出两种拼写，出站时再换回目录的拼写。
function resolutionsOf(config) {
  const list = Array.isArray(config?.resolutions) ? config.resolutions : []
  return [...new Set([...list, ...list.map(item => item.toLowerCase())])]
}

/** 目录行 → 执行器的模型行。参数清单只在目录声明时才用于本地校验；没声明就原样透传交上游判。 */
function toVideoModel(row) {
  const config = row.videoGeneration
  const modes = []
  if (row.tags.includes('text-to-video')) modes.push('text-to-video')
  if (row.tags.includes('image-to-video')) modes.push('image-to-video')
  return {
    id: row.id,
    title: row.name,
    modes,
    // 输入图必须是 data URL：传 COS 原始 URL 上游会报错（签名也只覆盖 GET，不能先发 HEAD 探测）。
    inputTypes: { image: ['data-uri'] },
    maxInputBytes: MAX_INPUT_IMAGE_BYTES,
    // P2 不开放参考素材（需逐模型声明 + 探针），执行器据此本地拒绝参考图 / 参考视频 / 参考音频。
    maxReferenceImages: 0,
    durations: durationsOf(config),
    resolutions: resolutionsOf(config),
    ratios: [...TEXT_TO_VIDEO_RATIOS],
    audio: true,
  }
}

function secondsOf(duration, config, modelId) {
  const seconds = duration ?? config?.defaultSeconds ?? DEFAULT_VIDEO_SECONDS
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) throw failure('视频时长必须是正数（秒）。', 'invalid-arguments')
  const min = config?.minSeconds, max = config?.maxSeconds
  // 只有目录确实给出了区间才在本地拦；没给出就原样透传，交给上游判。
  if (Number.isFinite(min) && Number.isFinite(max)) {
    if (!Number.isInteger(seconds) || seconds < min || seconds > max) {
      throw failure(`模型 ${modelId} 的时长必须是 ${min} 到 ${max} 秒之间的整数。`, 'invalid-arguments')
    }
  }
  return seconds
}

function resolutionOf(resolution, config, modelId) {
  const list = Array.isArray(config?.resolutions) ? config.resolutions : []
  if (!list.length) {
    // 目录没有清单：显式给出的值原样透传；类型不对在本地拦。
    if (resolution !== undefined && resolution !== null && (typeof resolution !== 'string' || !resolution.trim())) {
      throw failure('分辨率必须是字符串。', 'invalid-arguments')
    }
    return typeof resolution === 'string' && resolution.trim() ? resolution.trim() : undefined
  }
  if (resolution === undefined || resolution === null || resolution === '') return config.defaultResolution
  // 显式给出但不在清单内：本地拒绝并列出可选值，不静默换成另一个计费档位。
  const wanted = String(resolution).trim().toLowerCase()
  const matched = list.find(item => item.toLowerCase() === wanted)
  if (!matched) throw failure(`模型 ${modelId} 不支持分辨率 ${resolution}，可选：${list.join('、')}。`, 'invalid-arguments')
  return matched
}

/** 提交请求体照官方 CLI 的 `submitTask`：`watermark` 固定为 true（上游没有去水印开关）。 */
function videoBody({ model, prompt, seconds, mode, images, ratio, resolution, audio }) {
  const body = { prompt, model, seconds, watermark: true }
  if (mode === 'image-to-video') {
    body.image_url = images[0]
    if (images.length > 1) body.last_image_url = images[1]
  } else if (ratio) {
    body.aspect_ratio = ratio
  }
  body.extra_parameters = { ...(resolution ? { resolution } : {}), enable_audio: audio }
  return body
}

/** 提交回执：信封 `code` 为 0 且 `data.id` 是合法任务号；没有任务号即提交失败（结果不明由执行器判定）。 */
export function parseVideoSubmission(json) {
  const code = envelopeCode(json)
  // 上游已答复但回执无法认定：任务可能已创建并扣费，执行器会记为结果不明、不自动重发。
  if (code) throw failure(`视频任务提交失败（上游错误码 ${code}）。任务可能已创建并扣费，请先查询任务状态，不要立即重新提交。`, 'upstream-rejected')
  const id = isRecord(json?.data) ? json.data.id : undefined
  if (typeof id !== 'string' || !id) throw failure('视频任务提交失败：上游未返回任务 ID。任务可能已创建并扣费，请先查询任务状态，不要立即重新提交。', 'empty-result')
  return { remoteTaskId: remoteTaskIdOf(id, '任务 ID'), status: TASK_STATUS.pending }
}

/**
 * 轮询回执 → 统一任务状态。`completed` 取 `data.videos[].url` 与 `data.credit`；`failed` 为终态；
 * 其它（含未知状态）按未完成处理。`credit` 只在第一次查到 completed 时给出，有就带出落盘。
 * 「completed 但 videos 为空」按社区实测当作未完成，继续有界查询。
 */
export function parseVideoTask(json) {
  const code = envelopeCode(json)
  if (code) throw failure(`视频任务查询失败（上游错误码 ${code}）。`, 'upstream-rejected')
  const data = isRecord(json?.data) ? json.data : {}
  const status = VIDEO_STATUS[String(data.status)] ?? TASK_STATUS.unknown
  if (status === TASK_STATUS.failed) {
    const error = isRecord(data.error) ? data.error : {}
    // 失败原因只带白名单错误码：上游文案不进任务记录或输出。
    return { status, error: { code: safeCode(String(error.code ?? '')) || 'VideoTaskFailed', message: '上游报告视频任务失败。' } }
  }
  const result = { status }
  if (status === TASK_STATUS.succeeded) {
    const credit = data.credit
    if (Number.isFinite(credit)) result.usage = { credits: credit }
    const url = (Array.isArray(data.videos) ? data.videos : [])
      .map(video => mediaHttpsUrl(isRecord(video) ? video.url : '')).find(Boolean)
    if (!url) return { ...result, status: TASK_STATUS.running }
    result.downloadUrl = url
  }
  return result
}

/* -------------------------------- entry -------------------------------- */

/**
 * 构造 WorkBuddy 的图像 provider entry（账号绑定执行钩子）。管理器注入：
 * - `listMediaAccounts()` → `[{ id, name }]`（已启用且凭据可解析，按索引顺序）；
 * - `fetchForMediaAccount(accountId)` → 固定账号、禁重放的 `fetch(input, init)`；
 * - `fetchMediaCatalog(accountId)` → 该账号的媒体目录 `{ models: [{ id, name, tags, videoGeneration? }] }`；
 * - `isEnabled(modality)`：模态闸门（当前恒为 false，能力位未打开）；
 * - `downloadFetch` / `env`：产物下载用的无凭据 fetch 与环境（可信 host 追加）。
 *
 * 对外的模型清单取**索引顺序第一个带图像模型的账号**的目录，执行器固定把请求发给同一个账号
 * （`resolveContext()` 的返回值），所以清单、可用性与其后的出站三者同源。
 */
export function createImageProvider({ id, title, endpoint, listMediaAccounts, fetchForMediaAccount, fetchMediaCatalog,
  isEnabled, downloadFetch, env } = {}) {
  if (typeof endpoint !== 'string' || !/^https:\/\/[a-z0-9.-]+$/i.test(endpoint)) throw new Error('WorkBuddy 图像提供方声明无效')
  if (typeof listMediaAccounts !== 'function' || typeof fetchForMediaAccount !== 'function' || typeof fetchMediaCatalog !== 'function') {
    throw new Error('WorkBuddy 图像提供方声明无效')
  }
  let imageModels = []
  const fetchCatalog = async accountId => {
    try { return await fetchMediaCatalog(accountId) }
    catch { return null } // 目录读不到：该账号本次没有可用的图像模型，不跨账号借用。
  }
  // 账号的目录互不相同：按索引顺序取**第一个确有图像模型的账号**。执行器把请求发给
  // `resolveContext()` 返回的那一个账号，所以模型清单、可用性与随后的出站三者同源。
  const resolveContext = async () => {
    for (const account of await listMediaAccounts()) {
      const rows = imageRowsOf(await fetchCatalog(account.id))
      if (!rows.length) continue
      let fetch
      try { fetch = await fetchForMediaAccount(account.id) }
      catch { continue } // 列出账号后它被停用 / 删除：换下一个账号。
      imageModels = rows.map(row => row.id)
      return { id: account.id, fetch, catalog: rows }
    }
    imageModels = []
    return null
  }
  // 阶段标记随请求推进；任何异常都先在这里收编成固定文案再交给执行器。
  const execute = async (params, images, options) => {
    const stage = { phase: 'prepare', usage: undefined }
    try { return await runImage(params, images, options, stage) }
    catch (error) {
      options?.signal?.throwIfAborted()
      const safe = error instanceof MediaFailure || error?.notSent === true ? error : stageFailure(stage)
      // 只有「上游已答复之后」的本地固定文案统一补上可能已扣费的提示；未出站的错误不加。
      throw safe instanceof MediaFailure && stage.phase === 'read' ? new MediaFailure(safe.message + MAYBE_CHARGED, safe.code) : safe
    }
  }
  const runImage = async (params, images, { signal, context } = {}, stage) => {
    signal?.throwIfAborted()
    const inputs = Array.isArray(images) ? images : []
    const account = typeof context?.id === 'string' && context.id && typeof context.fetch === 'function' ? context : await resolveContext()
    if (!account) throw failure('没有可用的 WorkBuddy 账号：请先登录并启用账号。', 'no-account')
    const rows = Array.isArray(context?.catalog) ? imageRowsOf({ models: context.catalog }) : imageRowsOf(await fetchCatalog(account.id))
    const mode = inputs.length ? 'edit' : 'generate'
    const model = pickImageModel(rows, params?.model, mode)
    for (const image of inputs) assertInputImage(image)
    const prompt = typeof params?.prompt === 'string' ? params.prompt.trim() : ''
    if (!prompt || prompt.length > 8000) throw failure('请输入 1 至 8,000 字符的图片描述。', 'invalid-arguments')
    // 越界尺寸在本地拒绝：不拿一次扣费请求去撞上游上限。
    const { size } = imageSizeOf(params?.size, params?.ratio, model)
    const { url, init } = buildImageRequest({ endpoint, model, prompt, size, images: inputs })
    stage.phase = 'request'
    let response
    try {
      response = await account.fetch(url, { ...init, signal, redirect: 'error', credentials: 'omit' })
    } catch (error) {
      throw afterSendFailure(error)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw httpFailure(response.status, '图片', '生图')
    }
    stage.phase = 'read'
    // 响应流的错误原样向上抛即可：外层按「已答复但读不出」收编，不复制错误里的地址或正文。
    const result = parseImageResponse(await readJsonBounded(response, MAX_IMAGE_JSON_BYTES, signal))
    signal?.throwIfAborted()
    const usage = result.usage
    stage.usage = usage
    if (typeof result.b64 === 'string') {
      const bytes = Buffer.from(result.b64, 'base64')
      const mediaType = sniffMediaType(bytes)
      if (!mediaType.startsWith('image/')) throw failure('WorkBuddy 返回的内容不是可识别的图片（PNG / JPEG / WebP）。', 'invalid-image')
      return { bytes, mediaType, ...(usage ? { usage } : {}) }
    }
    const target = mediaHttpsUrl(result.url)
    if (!target) throw failure('WorkBuddy 返回的图片地址不是有效的公网 HTTPS 地址。', 'invalid-url')
    stage.phase = 'download'
    // 地址形状与精确主机白名单先按共享下载器的同一判据在本地判定，给出明确文案；
    // 之后下载过程的任何失败都不回显错误详情（可能带签名的产物地址）。
    try { assertDownloadUrl(target, resolveAllowedHosts(WORKBUDDY_IMAGE_HOSTS, env)) }
    catch {
      throw failure(`图片已生成${charged(usage)}，但产物地址不在受信任的主机白名单内（或不是有效的 HTTPS 地址），已拒绝下载。不会自动重新生成，请勿立即重试。`, 'download-refused')
    }
    // 始终无凭据、禁重定向、只认精确主机白名单；校验 PNG / JPEG / WebP 魔数。
    const downloaded = await downloadMediaBytes({ url: target, allowedHosts: WORKBUDDY_IMAGE_HOSTS, maxBytes: MAX_IMAGE_BYTES,
      validate: 'image', signal, fetchImpl: downloadFetch ?? globalThis.fetch, env })
    return { ...downloaded, ...(usage ? { usage } : {}) }
  }
  return Object.freeze({
    id,
    title,
    isEnabled: () => isEnabled?.('image') === true,
    resolveContext,
    image: Object.freeze({
      get models() { return imageModels },
      sizes: IMAGE_SIZES,
      ratios: IMAGE_RATIOS,
      execute,
    }),
  })
}

/**
 * 构造 WorkBuddy 的媒体 provider entry（P2 只有视频）。注入项同 `createImageProvider`。
 *
 * 多账号的目录互不相同（权益与参数清单逐账号）。执行器固定把新任务发给 `contexts[0]`，
 * 所以**索引顺序第一个带视频模型的账号**决定对外模型清单，并作为 `contexts[0]`；其余账号仍列入
 * contexts（带各自的发送器），只用于恢复已经绑定在它们身上的任务 —— 轮询不需要目录。
 * `submit` 一律按**这次出站账号自己的目录行**校验参数（`context.catalog`），不沿用条目层面的行。
 */
export function createMediaProvider({ id, title, endpoint, listMediaAccounts, fetchForMediaAccount, fetchMediaCatalog, isEnabled,
  // 仅供离线测试缩短轮询间隔；生产不传，取官方的 5 秒。
  pollIntervalMs = 5_000 } = {}) {
  if (typeof endpoint !== 'string' || !/^https:\/\/[a-z0-9.-]+$/i.test(endpoint)) throw new Error('WorkBuddy 媒体提供方声明无效')
  if (typeof listMediaAccounts !== 'function' || typeof fetchForMediaAccount !== 'function' || typeof fetchMediaCatalog !== 'function') {
    throw new Error('WorkBuddy 媒体提供方声明无效')
  }
  let videoModels = []
  const resolveContexts = async () => {
    const rest = []
    let primary = null
    for (const account of await listMediaAccounts()) {
      let fetch
      try { fetch = await fetchForMediaAccount(account.id) }
      catch { continue } // 列出账号后它被停用 / 删除：本次不参与。
      if (primary) {
        rest.push({ id: account.id, fetch })
        continue
      }
      let rows = []
      try { rows = videoRowsOf(await fetchMediaCatalog(account.id)) } catch { rows = [] }
      // 目录读不到或没有视频模型的账号不当首选；它仍可恢复旧任务，只是不发起这次的新任务。
      if (!rows.length) { rest.push({ id: account.id, fetch }); continue }
      videoModels = rows.map(toVideoModel)
      primary = { id: account.id, fetch, catalog: rows }
    }
    if (!primary) videoModels = []
    return primary ? [primary, ...rest] : rest
  }
  const submitUrl = endpoint + '/v2/videos/generations'
  const video = Object.freeze({
    get models() { return videoModels },
    responseType: 'json',
    // 上游没有幂等键，也没有按幂等键反查的接口：创建请求结果不明时只能停止，不得重发。
    idempotency: null,
    promptMaxLength: MAX_VIDEO_PROMPT,
    // 官方轮询间隔 5 秒；前台预算沿用共享执行器的缺省值（必须早于宿主工具超时返回，才能带回任务号）。
    pollIntervalMs,
    /** @param {{ model: object, prompt: string, duration?: number, resolution?: string, ratio?: string, audio?: boolean, seed?: number }} args */
    submit(args, context, inputs) {
      const modelId = typeof args?.model?.id === 'string' ? args.model.id : ''
      // 以这次出站账号自己的目录行为准（权益与清单逐账号）；没有目录就不提交。
      const row = Array.isArray(context?.catalog) ? context.catalog.find(item => item.id === modelId) : null
      if (!row) throw failure(`该账号的媒体目录里没有视频模型「${modelId}」，未提交请求。`, 'no-media-model')
      const mode = inputs?.mode === 'image-to-video' ? 'image-to-video' : 'text-to-video'
      if (!row.tags.includes(mode)) throw failure(mode === 'image-to-video' ? `视频模型「${modelId}」不支持图生视频。` : `视频模型「${modelId}」不支持文生视频。`, 'mode-mismatch')
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!prompt || prompt.length > MAX_VIDEO_PROMPT) throw failure(`请输入 1 至 ${MAX_VIDEO_PROMPT} 字符的视频描述。`, 'invalid-arguments')
      // 上游请求体没有随机种子字段：不带，也不假装支持（显式给出就在本地拒绝，不静默丢弃）。
      if (args.seed !== undefined && args.seed !== null) throw failure('该视频模型不支持随机种子参数。', 'invalid-arguments')
      if (args.audio !== undefined && args.audio !== null && typeof args.audio !== 'boolean') throw failure('音频开关必须是布尔值。', 'invalid-arguments')
      const images = Array.isArray(inputs?.images) ? inputs.images : []
      if (mode === 'image-to-video') {
        if (!images.length) throw failure('图生视频需要首帧图片。', 'invalid-arguments')
        for (const image of images) assertInputImage(image)
        // 比例由输入图决定：显式给出就在本地拒绝，不静默丢弃。
        if (args.ratio !== undefined && args.ratio !== null && args.ratio !== '') throw failure('图生视频的画面比例由输入图决定，不支持宽高比参数。', 'invalid-arguments')
      } else if (args.ratio !== undefined && args.ratio !== null && args.ratio !== '' && !TEXT_TO_VIDEO_RATIOS.includes(args.ratio)) {
        throw failure(`宽高比无效，可选：${TEXT_TO_VIDEO_RATIOS.join('、')}。`, 'invalid-arguments')
      }
      const config = row.videoGeneration
      const body = videoBody({
        model: modelId, prompt,
        seconds: secondsOf(args.duration, config, modelId),
        mode, images,
        ratio: mode === 'text-to-video' && typeof args.ratio === 'string' && args.ratio ? args.ratio : '',
        resolution: resolutionOf(args.resolution, config, modelId),
        audio: args.audio ?? true,
      })
      return { url: submitUrl, init: { method: 'POST', headers: { ...JSON_HEADERS }, body: JSON.stringify(body) } }
    },
    /** 轮询是幂等读：`POST /v2/videos/tasks`，体 `{task_id}`。 */
    poll(remoteTaskId) {
      return {
        url: endpoint + '/v2/videos/tasks',
        init: { method: 'POST', headers: { ...JSON_HEADERS }, body: JSON.stringify({ task_id: remoteTaskIdOf(remoteTaskId, '任务 ID') }) },
      }
    },
    parseSubmission: parseVideoSubmission,
    parseTask: parseVideoTask,
    // 视频产物主机尚无实测记录：留空，由共享执行器在创建计费任务之前本地拒绝。
    download: Object.freeze({ allowedHosts: WORKBUDDY_VIDEO_HOSTS, maxBytes: MAX_VIDEO_BYTES, validate: 'mp4' }),
  })
  return Object.freeze({
    id,
    title,
    modalities: Object.freeze({ audio: false, video: true }),
    resolveContexts,
    isEnabled: modality => isEnabled?.(modality) === true,
    video,
  })
}
