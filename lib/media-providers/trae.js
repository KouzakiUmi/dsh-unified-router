// TRAE 文生图的媒体规格与账号绑定执行钩子（P2-0 离线骨架，能力位保持关闭）。
//
// 协议事实来自社区对 TRAE CN 个人版的活体实测（dingminhua/dsh-connect-trae，2026-10-25/26），
// 汇总见 docs/NON-TEXT-MODEL-P2-RESEARCH.md §4.2：
//   - POST {chat}/api/ide/v1/tool_text_to_image，请求体**只有** {prompt, image_size?}；多带已知字段
//     （mode_type / request_type / chat_mode / session_id / access_type / image_urls / watermark）
//     网关回 400 空 body。
//   - 成功应答是扁平 {message:"success", uri:"<对象 key>"}；业务失败是扁平 {code:3003, message}，
//     没有 {code, msg, data} 信封。
//   - image_size 取 'WIDTHxHEIGHT'，总像素 ∈ [3686400, 16777216]（1024x1024 被拒且不扣费）；
//     服务端缺省 1920x1920。
//   - 取图分两步、不额外计费：POST /api/ide/v1/get_resource_url，请求体只能是 {uri_list:[key]} →
//     {url_map:{key: 签名地址}}；再 GET 签名地址拿字节（签名在 query 里，不带任何 TRAE 头）。
//   - ⚠️ GET 陷阱：对创建路径发 GET **不是取图，而是又一次生成**（再扣一张）。账号发送器只提供
//     post，结构上发不出带鉴权的 GET；下载只走无凭据的字节下载器。
//
// 分层纪律（设计 §7）：本模块只放协议数据与三步编排。账号固定、出站前续期、禁重放、鉴权头都在
// 注入的 `sender`（src/backend/providers/trae-media.ts）；字节下载走注入的 `download`
// （media-download 的 bytes 模式：精确 host 白名单、禁重定向、无凭据、限额、魔数校验）。
// 本模块不 import fetch、不读凭据、不拼鉴权头，也不认识宿主注册表。
//
// 计费口径：每张图按张扣 TRAE 积分（社区实测 1920x1920 约 8.8），上游通常不回传数字。因此
// 创建请求**出站后一律不重发**；图片已生成后的任何取图失败都归为 IMAGE_UNAVAILABLE。
// 图片先生成、后下载，而下载只认精确 host 白名单：白名单为空且没有配置可信主机时，字节一定
// 取不回来，所以这种情况下**创建请求也不发送**（`DOWNLOAD_NOT_CONFIGURED`），不会白扣积分。
//
// 文案纪律：面向用户的失败文案全部是本模块的固定文字，`error.code` 取自下面的固定分类；需要
// 区分时只附带白名单后的数字（HTTP 状态码、1 至 6 位数字的上游错误码）。上游应答正文、对象 key、
// 签名下载地址，以及发送器 / 下载器异常的原文一律不进入文案——它们是不可信输入，而通用脱敏器
// 抹不掉一整条签名地址。异常对象上除 `code` 外不携带任何上游数据。
//
// 未决项（真实探针前能力位保持关闭，见研究文档 §8 / §11）：
//   - UR 现有请求头能否用于生图端点未经探针，由发送器决定，本模块不关心。
//   - 签名下载地址的精确 host 未知：白名单留空（fail-closed），只认环境变量显式追加；
//     探针确认后把实测 host 逐一写进 `TRAE_IMAGE_DOWNLOAD_HOSTS`。
//   - 档位 → 宽高的换算与各档可用比例未经探针：当前按「长边 = 档位 × 1024、对齐 32」换算，
//     并在本地做像素区间校验（2K 只有 1:1 达到上游最小像素）。
//   - 签名地址过期后重新解析（不重新生成）暂未实现，有效期未实测。
//   - 改图、视频、音频没有已验证通路：不实现，也不留入口。
import { resolveAllowedHosts } from '../media-download.js'
import { sniffMediaType } from '../media-input.js'
import { isRecord } from './shared.js'

/** 上游为图片工具固定的模型；请求体里没有 model 字段，由服务端自选。 */
export const TRAE_IMAGE_MODEL = 'seedream_5'
/** 分辨率档位。1K（1024×1024）低于上游最小像素、会被拒绝，所以不提供。 */
export const TRAE_IMAGE_SIZES = Object.freeze(['2K', '3K', '4K'])
export const TRAE_IMAGE_RATIOS = Object.freeze(['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2', '21:9'])
/** 单张图片的总像素区间（上游校验的原始数字）。 */
export const TRAE_IMAGE_MIN_PIXELS = 3_686_400
export const TRAE_IMAGE_MAX_PIXELS = 16_777_216
/** 文生图（同步）端点路径；基址由账号发送器按产品配置补全。 */
export const TRAE_TEXT_TO_IMAGE_PATH = '/api/ide/v1/tool_text_to_image'
/** 把对象 key 换成签名下载地址的端点路径（不生成、不额外计费）。 */
export const TRAE_RESOURCE_URL_PATH = '/api/ide/v1/get_resource_url'
/**
 * 签名下载地址的精确 host 白名单。**留空即 fail-closed**：下载域的精确 host 尚无实测记录，
 * 不能按通配或猜测填写。探针前只认环境变量 `UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS`
 * 的显式追加；两者都没有时连创建请求都不发送（见 `DOWNLOAD_NOT_CONFIGURED`）。
 */
export const TRAE_IMAGE_DOWNLOAD_HOSTS = Object.freeze([])
/** 单张图片的下载上限（与统一生图工具的响应上限一致）。 */
export const TRAE_IMAGE_MAX_DOWNLOAD_BYTES = 40 * 1024 * 1024

const MAX_PROMPT = 8_000
/** 宽高对齐粒度（未经探针确认，见文件头的未决项）。 */
const ALIGN = 32
const RATIO = /^(\d{1,2}):(\d{1,2})$/

/**
 * 失败分类，挂在 `error.code` 上（固定白名单）。
 *
 * 「没有发送请求」的几类在排除原因后可以安全地重新发起；其余各类的创建请求可能已经到达上游，
 * 不得自动重试。
 */
export const TRAE_IMAGE_FAILURE = Object.freeze({
  /** 本地参数校验失败；没有发送请求。 */
  INVALID_ARGS: 'INVALID_ARGS',
  /** 没有可用于图片生成的账号；没有发送请求。 */
  NO_ACCOUNT: 'NO_ACCOUNT',
  /** 读取账号状态时出错，无法确认可用账号；没有发送请求。 */
  ACCOUNT_UNAVAILABLE: 'ACCOUNT_UNAVAILABLE',
  /** 下载白名单为空且没有配置可信下载主机：图片生成后也取不回字节，所以创建请求没有发送。 */
  DOWNLOAD_NOT_CONFIGURED: 'DOWNLOAD_NOT_CONFIGURED',
  /** 绑定的账号在请求发出前被移除、重新添加或停用；没有发送请求。 */
  ACCOUNT_CHANGED: 'ACCOUNT_CHANGED',
  /** 登录已过期且续期失败；没有发送请求。 */
  AUTH: 'AUTH',
  /** 创建请求被上游拒绝（HTTP 401 / 403）：图片没有生成，也没有重发。 */
  REJECTED: 'REJECTED',
  /** 创建请求被限流（HTTP 429）：图片没有生成，没有重发，也没有切换账号。 */
  RATE_LIMIT: 'RATE_LIMIT',
  /** 创建请求失败（其它 HTTP 状态或业务错误码）；没有重发。 */
  UPSTREAM: 'UPSTREAM',
  /** 创建请求已发出，但拿不到可确认的结果：可能已生成并扣费，不得自动重试。 */
  SUBMISSION_UNKNOWN: 'SUBMISSION_UNKNOWN',
  /** 图片已生成（积分已扣），但下载地址解析或字节下载失败：不得自动重试。 */
  IMAGE_UNAVAILABLE: 'IMAGE_UNAVAILABLE',
})
const {
  INVALID_ARGS, NO_ACCOUNT, ACCOUNT_UNAVAILABLE, DOWNLOAD_NOT_CONFIGURED, ACCOUNT_CHANGED, AUTH, REJECTED, RATE_LIMIT, UPSTREAM, SUBMISSION_UNKNOWN, IMAGE_UNAVAILABLE,
} = TRAE_IMAGE_FAILURE

/** 异常对象上只有 `code` 一个自有属性，不携带任何上游数据。 */
function failure(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

const dimension = ({ width, height }) => `${width}x${height}`

/** 上游业务错误码：只认 1 至 6 位数字（已知形态如 3003 / 1001）；其余一律视为未知，不回显原值。 */
function upstreamCodeLabel(value) {
  const text = typeof value === 'number' ? (Number.isInteger(value) ? String(value) : '')
    : typeof value === 'string' ? value.trim() : ''
  return /^\d{1,6}$/.test(text) ? `上游错误码 ${text}` : '上游错误码未知'
}

/** 上游是否给出了失败错误码（0 与缺省都按「没有错误码」处理）。 */
function failedCodeOf(record) {
  const code = record.code
  return code === undefined || code === null || code === 0 || code === '0' ? undefined : code
}

/** HTTP 状态码文案：只接受 100 至 599 的整数，其余为空串（不会带上其它字符）。 */
const httpStatus = status => Number.isInteger(status) && status >= 100 && status <= 599 ? `HTTP ${status}` : ''
const parenthesise = detail => detail ? `（${detail}）` : ''

/**
 * 档位 + 宽高比 → 上游接受的 `WIDTHxHEIGHT`。
 *
 * 长边取「档位 × 1024」，短边按比例换算并对齐到 32，再核对总像素区间。低于最小像素的组合
 * （例如 2K 16:9）在本地拒绝并提示改用更高档位，不拿一个注定被拒的尺寸去打扰上游。
 */
export function traeImageSizeOf(size = TRAE_IMAGE_SIZES[0], ratio = TRAE_IMAGE_RATIOS[0]) {
  const matched = RATIO.exec(typeof ratio === 'string' ? ratio.trim() : '')
  if (!TRAE_IMAGE_SIZES.includes(size) || matched === null || !TRAE_IMAGE_RATIOS.includes(ratio)) {
    throw failure(INVALID_ARGS, '分辨率或宽高比无效。')
  }
  const [w, h] = [Number(matched[1]), Number(matched[2])]
  const edge = Number(size[0]) * 1024
  const align = value => Math.round(value / ALIGN) * ALIGN
  const width = align(edge * w / Math.max(w, h))
  const height = align(edge * h / Math.max(w, h))
  const pixels = width * height
  if (pixels < TRAE_IMAGE_MIN_PIXELS || pixels > TRAE_IMAGE_MAX_PIXELS) {
    // `size` 与 `ratio` 此时都已通过上面的白名单校验，只会是本模块自己声明的档位名。
    throw failure(INVALID_ARGS, `TRAE 不支持 ${size} ${ratio}：换算后为 ${width}×${height}，总像素不在上游允许的`
      + ` ${TRAE_IMAGE_MIN_PIXELS} 至 ${TRAE_IMAGE_MAX_PIXELS} 之间。请改用更高的分辨率档位。`)
  }
  return { width, height }
}

/**
 * 组一次文生图请求体。按白名单构造，只会有 `prompt` 与 `image_size` 两个字段：入参里的其它键
 * （执行器传来的 model，或任何上游会拒绝的已知字段）一律不进入请求体。
 */
export function buildTraeImageBody({ prompt, size, ratio } = {}) {
  const text = typeof prompt === 'string' ? prompt.trim() : ''
  if (!text || text.length > MAX_PROMPT) throw failure(INVALID_ARGS, `请输入 1 至 ${MAX_PROMPT} 字符的图片描述。`)
  return { prompt: text, image_size: dimension(traeImageSizeOf(size, ratio)) }
}

/** 上游若回传扣费数字才带出来；没有就保持缺省，不编造。 */
function creditsOf(record) {
  const raw = typeof record.credit === 'number' ? record.credit : isRecord(record.usage) ? record.usage.credit : undefined
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined
}

/**
 * 解析创建应答。业务失败（如尺寸不合法的 3003）只按白名单后的错误码报告，上游文案不进入异常。
 */
export function parseTraeImageCreated(json) {
  const record = isRecord(json) ? json : {}
  const code = failedCodeOf(record)
  if (code !== undefined) {
    throw failure(UPSTREAM, `TRAE 图片生成失败（${upstreamCodeLabel(code)}）。没有自动重试。`)
  }
  const uri = typeof record.uri === 'string' ? record.uri.trim() : ''
  if (!uri) {
    throw failure(SUBMISSION_UNKNOWN, 'TRAE 已受理图片请求，但没有返回图片地址，图片可能已经生成并扣费。'
      + '请先在 TRAE 额度面板确认，不要立即重试。')
  }
  const credits = creditsOf(record)
  return credits === undefined ? { uri } : { uri, credits }
}

/** 解析下载地址的请求体：只能是 `{uri_list:[key]}`，其它形态上游只回空表。 */
export function buildTraeResourceUrlBody(uri) {
  const key = typeof uri === 'string' ? uri.trim() : ''
  if (!key) throw failure(INVALID_ARGS, '缺少图片对象标识，无法解析下载地址。')
  return { uri_list: [key] }
}

/**
 * 图片已生成之后取图失败的原因。全部是本模块的固定文案；需要区分时只在括号里附上白名单后的
 * 数字（HTTP 状态码或上游错误码），绝不放入上游正文、对象 key 或签名地址。
 */
const RETRIEVAL_FAILURES = Object.freeze({
  /** 解析下载地址的请求没有完成（发送器中止或应答丢失）。 */
  resolveAborted: '解析下载地址的请求没有完成',
  resolveHttp: '解析下载地址失败',
  resolveBody: '解析下载地址的应答无法识别',
  /** 上游认不出这个对象，或给出了失败错误码。 */
  noUrl: '上游没有给出这张图片的下载地址',
  downloadHttp: '下载图片字节失败',
  download: '下载图片字节失败',
  downloadEmpty: '下载到的图片内容为空',
  /** 下载到的字节不是 PNG / JPEG / WebP。 */
  downloadType: '下载到的内容不是图片',
})

/** 图片已生成之后的一切失败：重试等于再买一张，所以只如实报告、不重试。 */
function unavailable(kind, detail = '') {
  return failure(IMAGE_UNAVAILABLE, `图片已生成，TRAE 积分可能已扣除，但没能取回图片：${RETRIEVAL_FAILURES[kind]}${parenthesise(detail)}。`
    + '为避免重复扣费，没有自动重试。')
}

/** 从解析应答里取该对象的签名下载地址；上游认不出 key 或给出错误码时按取图失败报告。 */
export function signedTraeResourceUrl(json, uri) {
  const record = isRecord(json) ? json : {}
  const map = isRecord(record.url_map) ? record.url_map : {}
  const signed = typeof map[uri] === 'string' ? map[uri].trim() : ''
  if (signed) return signed
  const code = failedCodeOf(record)
  throw unavailable('noUrl', code === undefined ? '' : upstreamCodeLabel(code))
}

/** 创建请求的 HTTP 失败：请求已被上游明确拒绝或出错，图片没有生成，也不会重发。 */
function createHttpFailure(status) {
  const detail = parenthesise(httpStatus(status) || 'HTTP 状态未知')
  if (status === 401 || status === 403) return failure(REJECTED, `TRAE 拒绝了本次图片请求${detail}，图片没有生成。`)
  if (status === 429) return failure(RATE_LIMIT, `TRAE 图片生成被限流${detail}，图片没有生成；没有切换账号。`)
  return failure(UPSTREAM, `TRAE 图片生成失败${detail}。`)
}

/**
 * 创建请求阶段的发送器失败。发送器只在**尚未出站**时用 `ACCOUNT_CHANGED` / `AUTH` 中止，
 * 这里按 code 换成本模块的固定文案；其余情况（连接中断、应答读取失败等）请求可能已经到达
 * 上游，按结果不明报告。发送器的异常原文一律不进入文案。
 */
function createSendFailure(error) {
  if (error?.code === 'ACCOUNT_CHANGED') {
    return failure(ACCOUNT_CHANGED, 'TRAE 账号在请求发出前被移除、重新添加或停用，本次图片请求没有发送。')
  }
  if (error?.code === 'AUTH') {
    return failure(AUTH, 'TRAE 登录已过期且续期失败，本次图片请求没有发送。请重新登录该账号后再试。')
  }
  return failure(SUBMISSION_UNKNOWN, 'TRAE 图片请求没有得到应答，图片可能已经生成并扣费。'
    + '请先在 TRAE 额度面板确认，不要立即重试。')
}

/** 创建请求出站后应答无法识别：结果不明，按可能已扣费处理。 */
const UNREADABLE_REPLY = 'TRAE 返回了无法识别的应答，图片可能已经生成并扣费。请先在 TRAE 额度面板确认，不要立即重试。'

async function createImage(binding, body, signal) {
  let reply
  try {
    reply = await binding.post(TRAE_TEXT_TO_IMAGE_PATH, body, signal)
  } catch (error) {
    signal?.throwIfAborted()
    throw createSendFailure(error)
  }
  signal?.throwIfAborted()
  if (reply?.ok !== true) throw createHttpFailure(reply?.status)
  let json
  try {
    json = JSON.parse(reply.body)
  } catch {
    throw failure(SUBMISSION_UNKNOWN, UNREADABLE_REPLY)
  }
  return parseTraeImageCreated(json)
}

async function resolveSignedUrl(binding, uri, signal) {
  let reply
  try {
    reply = await binding.post(TRAE_RESOURCE_URL_PATH, buildTraeResourceUrlBody(uri), signal)
  } catch (error) {
    // 取图阶段发送器中止（包括出站前的账号变化、续期失败）：图片已经生成，同样只按固定文案报告。
    signal?.throwIfAborted()
    throw unavailable('resolveAborted')
  }
  signal?.throwIfAborted()
  if (reply?.ok !== true) throw unavailable('resolveHttp', httpStatus(reply?.status))
  let json
  try {
    json = JSON.parse(reply.body)
  } catch {
    throw unavailable('resolveBody')
  }
  return signedTraeResourceUrl(json, uri)
}

/**
 * 构造 TRAE 的图像 provider entry（image-registry 的账号绑定执行钩子条目）。
 *
 * 注入：
 * - `sender`：账号发送器。`sender.bind(accountId?)` 固定一个账号，返回
 *   `{ accountId, post(path, body, signal) }`，`post` 解析为 `{ ok, status, body }`；
 *   没有可用账号时 `bind` 返回 null。固定账号、出站前续期、出站后不重发都由它保证。
 *   它抛出的错误只按 `code`（`ACCOUNT_CHANGED` / `AUTH`）识别，异常原文不进入用户文案。
 * - `download`：无凭据字节下载器（`downloadMediaBytes` 的形状）。它抛出的错误只读取整数
 *   `status`，异常原文不进入用户文案。
 * - `isEnabled`：图像生成当前是否启用。缺省恒为 false（fail-closed）。
 * - `fetchImpl`：原样交给下载器，供测试替换。
 * - `env`：下载白名单与下载器共用的环境变量来源，缺省为 `process.env`。
 */
export function createTraeImageProvider({ sender, download, isEnabled, fetchImpl, env, title = 'TRAE' } = {}) {
  if (typeof sender?.bind !== 'function' || typeof download !== 'function') throw new Error('TRAE 图像提供方声明无效')
  const enabled = typeof isEnabled === 'function' ? isEnabled : () => false
  // 下载白名单与下载器读同一份环境变量：预检与真正下载必须得出同一个结论。
  const downloadEnv = env ?? process.env
  /**
   * 图片先生成、后下载。下载白名单为空且没有显式配置可信主机时，字节下载一定被拒——
   * 那时图片已经生成并扣费。所以在发出创建请求之前先确认「下载走得通」，走不通就什么都不发。
   */
  const assertDownloadable = () => {
    if (resolveAllowedHosts(TRAE_IMAGE_DOWNLOAD_HOSTS, downloadEnv).size === 0) {
      throw failure(DOWNLOAD_NOT_CONFIGURED, 'TRAE 图片下载还没有配置可信的下载主机。为避免图片生成后取不回来，'
        + '本次没有发送生成请求（不扣积分）。')
    }
  }
  const resolveContext = async () => {
    try {
      assertDownloadable()
      const binding = await sender.bind()
      return binding ? { id: binding.accountId } : null
    } catch {
      // 读取账号状态出错与没有可用账号同样视为不可用；异常原文不对外透出。
      return null
    }
  }
  return Object.freeze({
    id: 'trae',
    title,
    image: Object.freeze({
      models: Object.freeze([TRAE_IMAGE_MODEL]),
      sizes: TRAE_IMAGE_SIZES,
      ratios: TRAE_IMAGE_RATIOS,
      async execute(params, images, options = {}) {
        const signal = options?.signal
        signal?.throwIfAborted()
        // 改图没有已验证的上传通路：带参考图的请求在本地拒绝，不绑定账号、不发送请求。
        if (Array.isArray(images) && images.length > 0) {
          throw failure(INVALID_ARGS, 'TRAE 目前只支持文生图，不支持参考图。请去掉参考图后再试。')
        }
        if (params?.model !== undefined && params.model !== TRAE_IMAGE_MODEL) throw failure(INVALID_ARGS, '图像模型无效。')
        const body = buildTraeImageBody({ prompt: params?.prompt, size: params?.size, ratio: params?.ratio })
        assertDownloadable()
        // 一次生成从头到尾只用同一个账号。执行器给出了账号上下文时就只认那个账号，不悄悄换成别的账号。
        const requested = options?.context?.id
        let binding
        try {
          binding = await sender.bind(requested === undefined || requested === null ? undefined : String(requested))
        } catch (error) {
          // 发送器的异常原文不进入文案：读取账号状态失败同样意味着请求没有发送。
          signal?.throwIfAborted()
          throw failure(ACCOUNT_UNAVAILABLE, '无法确认可用于图片生成的 TRAE 账号，本次图片请求没有发送。请稍后重试。')
        }
        if (!binding) throw failure(NO_ACCOUNT, '没有可用于图片生成的 TRAE 账号：请先登录，或为需要重新授权的账号重新授权。')
        // 第一步：生成（出站后不重发）→ 第二步：解析签名地址 → 第三步：无凭据下载字节。
        const { uri, credits } = await createImage(binding, body, signal)
        const signed = await resolveSignedUrl(binding, uri, signal)
        let file
        try {
          file = await download({
            url: signed, allowedHosts: TRAE_IMAGE_DOWNLOAD_HOSTS, maxBytes: TRAE_IMAGE_MAX_DOWNLOAD_BYTES,
            validate: 'image', signal, fetchImpl, env: downloadEnv,
          })
        } catch (error) {
          signal?.throwIfAborted()
          throw unavailable('download', httpStatus(error?.status))
        }
        signal?.throwIfAborted()
        const bytes = file?.bytes
        if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw unavailable('downloadEmpty')
        // 落盘格式以字节魔数为准，不采信下载器或上游声明的类型。
        const mediaType = sniffMediaType(bytes)
        if (!mediaType.startsWith('image/')) throw unavailable('downloadType')
        return { bytes, mediaType, ...(credits === undefined ? {} : { usage: { credits } }) }
      },
    }),
    resolveContext,
    isEnabled: () => enabled() === true,
  })
}
