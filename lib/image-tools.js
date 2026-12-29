import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import {
  imageContextId,
  listUsableImageProviders,
  registerImageProvider as registerImageProviderEntry,
} from './image-registry.js'

const MODELS = ['agnes-image-2.5-flash', 'agnes-image-2.1-flash']
const SIZES = ['1K', '2K', '3K', '4K']
const RATIOS = ['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2', '21:9']
const MAX_INPUT = 20 * 1024 * 1024
const MAX_RESPONSE = 40 * 1024 * 1024
const TIMEOUT = 360_000
const ENDPOINT = 'https://api.agnes-ai.cn/v1/images/generations'
const HANDLE = /^sha256:[a-f0-9]{64}$/
/** 宿主存储后的 mediaType → 文件名扩展名（宿主会转码，不能沿用上游判定的扩展名）。 */
const EXTENSION_BY_MEDIA_TYPE = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(PNG)) return ['image/png', 'png']
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return ['image/jpeg', 'jpg']
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return ['image/webp', 'webp']
  return null
}

// 宿主 saveImage 只在「无元数据、8-bit sRGB、未超限」时逐字节直通，否则按
// 有无 alpha 重编码成 JPEG/WebP（编码阶梯不产出 PNG）。上游生图 PNG 普遍带
// tEXt/iTXt/eXIf/iCCP 等附加块（含 AIGC 标识），会被判成带元数据而转码。
// 这里只保留解码必需块、丢掉其余附加块，让宿主直通保留 PNG —— 单份保存，
// 像素不变（实测：去块前后 raw 像素逐字节一致）。超出宿主尺寸/字节上限时
// 仍由宿主规范化，结果以宿主返回的 mediaType 为准。
const PNG_KEEP_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS'])
function stripPngMetadata(bytes) {
  const parts = [bytes.subarray(0, 8)]
  let offset = 8
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    const end = offset + 12 + length
    if (end > bytes.length) break
    // 未知 critical 块（首字母大写）按 PNG 规范应让解码器拒绝；这里不擅自丢弃，
    // 原样交回上游字节由宿主规范化，避免产出看似合法实则缺关键信息的 PNG。
    const first = type.charCodeAt(0)
    if (!PNG_KEEP_CHUNKS.has(type) && first >= 65 && first <= 90) return bytes
    if (PNG_KEEP_CHUNKS.has(type)) parts.push(bytes.subarray(offset, end))
    offset = end
    if (type === 'IEND') break
  }
  return Buffer.concat(parts)
}

function sessionReferences(session, ids) {
  if (!ids.length) return []
  const found = new Map()
  const wanted = new Set(ids)
  const messages = session?.deriveMessages?.() ?? []
  for (let i = messages.length - 1; i >= 0 && found.size < wanted.size; i--) {
    const content = messages[i]?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      const ref = part?.type === 'image' && part.attachment
      if (wanted.has(ref?.attachmentId) && !found.has(ref.attachmentId)) found.set(ref.attachmentId, ref)
    }
  }
  if (found.size !== wanted.size) throw new Error('找不到参考图，请把图片附到当前对话后再试。')
  return ids.map(id => found.get(id))
}


/**
 * 本轮用户消息里附带的图片 id（按出现顺序，最多 `limit` 张）。
 *
 * 只取**最后一条 user 消息**：读图工具要回答「用户刚发的这张图是什么」，
 * 翻历史会把上文的无关图片当成目标。
 */
function latestUserImageIds(session, limit) {
  const messages = session?.deriveMessages?.() ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== 'user') continue
    const content = messages[i]?.content
    if (!Array.isArray(content)) return []
    const ids = []
    for (const part of content) {
      const id = part?.type === 'image' ? part.attachment?.attachmentId : undefined
      if (typeof id === 'string' && HANDLE.test(id) && !ids.includes(id)) ids.push(id)
      if (ids.length >= limit) break
    }
    return ids
  }
  return []
}

/** 读图工具：把图片的 sha256 句柄交给模型，供生成/编辑工具填进 `references`。 */
export const IMAGE_READ_TOOL_NAME = 'image_read'
/** 统一的生图工具名（所有渠道共用这一个）。 */
export const IMAGE_GENERATE_TOOL_NAME = 'image_generate'

async function readReference(attachments, ref, remaining, signal) {
  try {
    signal.throwIfAborted()
    if (!Number.isSafeInteger(ref.bytes) || ref.bytes <= 0 || ref.bytes > remaining) throw new Error()
    const { data } = await attachments.readImage(ref, signal)
    if (!(data instanceof Uint8Array) || data.byteLength !== ref.bytes) throw new Error()
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    const type = imageType(bytes)
    if (!type) throw new Error()
    return { uri: `data:${type[0]};base64,${bytes.toString('base64')}`, size: bytes.length }
  } catch {
    signal.throwIfAborted()
    throw new Error('参考图无法读取：请使用 PNG、JPEG 或 WebP 对话附件，合计不超过 20 MiB。')
  }
}

async function parseResponse(response, signal, provider) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`${provider} 图片请求失败（HTTP ${response.status}）。`)
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error(`${provider} 未返回图片数据。`)
  const chunks = []
  let total = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_RESPONSE) throw new Error(`${provider} 图片响应超过 40 MiB。`)
      chunks.push(value)
    }
  } catch (error) {
    signal.throwIfAborted()
    if (total > MAX_RESPONSE) throw error
    throw new Error(`读取 ${provider} 图片响应失败。`)
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  let json
  try { json = JSON.parse(Buffer.concat(chunks, total).toString('utf8')) }
  catch { throw new Error(`${provider} 未返回有效的图片响应。`) }
  // 两种响应形状：OpenAI 风格 `data[0].b64_json`，与 DashScope 风格
  // `output.choices[0].message.content[].image`（`response_format:'b64_json'` 时是
  // `data:image/png;base64,…` 形式的 Data URL）。两者都还原成裸 Base64。
  const openAiBase64 = json?.data?.[0]?.b64_json
  const dashscope = Array.isArray(json?.output?.choices?.[0]?.message?.content)
    ? json.output.choices[0].message.content.find(part => typeof part?.image === 'string')?.image
    : undefined
  const raw = typeof openAiBase64 === 'string' ? openAiBase64 : dashscope
  const base64 = typeof raw === 'string' && raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw
  if (typeof base64 !== 'string' || !base64.length || base64.length % 4 || /[^A-Za-z0-9+/=]/.test(base64)) {
    throw new Error(`${provider} 未返回 Base64 图片。`)
  }
  const bytes = Buffer.from(base64, 'base64')
  const type = imageType(bytes)
  if (!type) throw new Error(`${provider} 返回了无法识别的图片格式。`)
  return { bytes, type }
}

/**
 * 把一次结果包成 image 内容块。
 *
 * ⚠️ **只挑附件字段**：结果对象可能带 `size` 之类额外字段，整块塞进 `attachment`
 * 会让附件引用多出非法键。可选字段（`name`）缺席时不能写成 `undefined`
 *（typert 逐值校验，`x: undefined` 会让整条作废）。
 */
function imageBlock(image) {
  if (!image?.attachmentId) return []
  const attachment = {
    attachmentId: image.attachmentId,
    mediaType: image.mediaType,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    ...(typeof image.name === 'string' && image.name.length > 0 ? { name: image.name } : {}),
    ...(image.originalDimensions ? { originalDimensions: image.originalDimensions } : {}),
  }
  return [{ type: 'image', attachment }]
}

function choice(values, value, label) {
  if (value === undefined) return values[0]
  if (!values.includes(value)) throw new Error(`${label}无效。`)
  return value
}

function validate(args, spec) {
  const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : ''
  if (!prompt || prompt.length > 8_000) throw new Error('请输入 1 至 8,000 字符的图片描述。')
  const model = choice(spec.models, args.model, '图像模型')
  const size = choice(spec.sizes, args.size, '分辨率')
  const ratio = choice(spec.ratios, args.ratio, '宽高比')
  const refs = args.references ?? []
  if (!Array.isArray(refs) || refs.length > 4 || refs.some(id => typeof id !== 'string' || !HANDLE.test(id))) {
    throw new Error('请选择最多 4 张对话图片附件作为参考。')
  }
  return { model, size, ratio, prompt, refs }
}

/** legacy 路径：规格构造请求 → Bearer 出站 → 解析 b64 响应（与引入执行钩子之前逐行一致）。 */
async function runLegacyRequest(spec, params, images, key, fetchImpl, signal) {
  let request
  try { request = spec.request(params, images) }
  catch {
    signal.throwIfAborted()
    const error = new Error(`${spec.title} 图片请求参数无效。`)
    error.code = 'not-sent'
    throw error
  }
  const { url, body } = request
  let response
  try {
    response = await fetchImpl(url, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      signal, redirect: 'error', body: JSON.stringify(body),
    })
  } catch {
    signal.throwIfAborted()
    throw new Error(`无法连接 ${spec.title} 图片接口。`)
  }
  return parseResponse(response, signal, spec.title)
}

// execute 抛出的 Error 约定为渠道给出的**面向用户的安全文案**（渠道模块自己保证不含凭据
// 与上游原始响应），原样透出；可带字符串 `code` 供诊断区分「已生成已扣费但取不回字节」
// 与「未提交」——前者不得自动重试，共享执行器对两条路径都不做自动重试。
//
// 约定之外，共享层自己再设一道防线（渠道漏网时不能把内部信息带出去）。出现下列任一情形，
// 整条文案泛化为通用失败，只保留形状安全的 code：
// - 不是 Error，或文案为空 / 超长 / 含控制字符；
// - 文案含链接或主机（签名 URL、下载地址、内网地址）；
// - 文案含查询串里的签名 / 凭据键（`q-signature=`、`X-Amz-Signature=`、`token=` …）或凭据形态
//   （`Bearer …`、`sk-…`）；
// - 文案像程序错误（`TypeError: …`、`Cannot read properties …`）或上游响应原文（JSON 片段）——
//   即运行时 / 上游的原始异常被原样抛出。
const MAX_HOOK_MESSAGE = 500
const LINK_LIKE = /(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|\bwww\.)/i
// 点分主机：以字母开头的多段标签（`xxx.example.com`）或 IPv4 字面量；纯数字版本号（`1.0`、`2K`）不命中。
const HOST_LIKE = /\b[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b|\b\d{1,3}(?:\.\d{1,3}){3}\b/i
const SIGNED_QUERY_LIKE = /(?:^|[?&\s(（])(?:q-[a-z-]+|x-amz-[a-z-]+|sig(?:nature)?|sign(?:ature)?|token|access_token|refresh_token|key|ak|secret|expires|credential)=/i
const CREDENTIAL_LIKE = /(?:\bbearer\s+[a-z0-9._~+/=-]{8,}|\bsk-[a-z0-9]{8,}|\bsecret\b|\bpassword\b|\bcookie\s*[:=])/i
const PROGRAM_ERROR_LIKE = /^(?:TypeError|ReferenceError|RangeError|SyntaxError|Error|DOMException|AbortError|InternalError)\b|Cannot read propert|is not a function|is not defined|is not iterable|Unexpected (?:token|end)|[a-z]+ \(reading|\bE(?:CONNRESET|CONNREFUSED|TIMEDOUT|NOTFOUND|AI_AGAIN|PIPE|CONNABORTED|HOSTUNREACH|NETUNREACH)\b|\b(?:net|dns)::/i
const UPSTREAM_BODY_LIKE = /^\s*[\[{]|"[a-z_$]+"\s*:\s*"[^"]*"/i
const CONTROL_CHARS = /[\u0000-\u0008\u000e-\u001f\u007f]/
// code 只允许短标识符字符：它来自渠道，可能进入诊断与界面，不能夹带链接 / 空白 / 超长内容。
const SAFE_CODE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/
function hookError(error, title) {
  const message = error instanceof Error && typeof error.message === 'string' ? error.message.trim() : ''
  const unsafe = !message || message.length > MAX_HOOK_MESSAGE || CONTROL_CHARS.test(message)
    || LINK_LIKE.test(message) || HOST_LIKE.test(message) || SIGNED_QUERY_LIKE.test(message)
    || CREDENTIAL_LIKE.test(message) || PROGRAM_ERROR_LIKE.test(message) || UPSTREAM_BODY_LIKE.test(message)
  const safe = new Error(unsafe ? `${title} 图片生成失败。` : message)
  // 安全的 code 在泛化分支也保留：「已生成已扣费但取不回」与「未提交」的区分不依赖文案。
  const code = error && typeof error === 'object' ? error.code : undefined
  if (typeof code === 'string' && SAFE_CODE.test(code)) safe.code = code
  return safe
}

/**
 * 账号绑定执行钩子（`image.execute`）：渠道负责请求构造、出站、响应解析与（必要的）无凭据
 * 下载；这里只做结果形状校验与**魔数**判定 —— 落盘格式以实际字节为准，不信任钩子声明的
 * mediaType（与 legacy 路径的 `parseResponse` 同口径）。
 * @returns {Promise<{ bytes: Buffer, type: [string, string], usage?: { credits: number } }>}
 */
async function runExecuteHook(spec, params, images, context, signal) {
  let result
  try {
    result = await spec.execute(params, images, { signal, context })
  } catch (error) {
    signal.throwIfAborted()
    throw hookError(error, spec.title)
  }
  const data = result?.bytes
  const bytes = Buffer.isBuffer(data) ? data
    : data instanceof Uint8Array ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : null
  if (!bytes?.length) throw new Error(`${spec.title} 未返回图片数据。`)
  if (bytes.length > MAX_RESPONSE) throw new Error(`${spec.title} 图片响应超过 40 MiB。`)
  const type = imageType(bytes)
  if (!type) throw new Error(`${spec.title} 返回了无法识别的图片格式。`)
  const credits = result?.usage?.credits
  return { bytes, type, ...(Number.isFinite(credits) ? { usage: { credits } } : {}) }
}

async function generate(args, signal, session, { attachments, resolveKey, resolveContext, fetchImpl, spec }) {
  signal.throwIfAborted()
  const { refs, ...params } = validate(args, spec)
  // legacy 条目按 Key 判可用；声明了 execute 的账号绑定条目按 resolveContext 判可用
  //（与 listUsableImageProviders 同一判据）。选择后到执行前 Key / 账号可能已变化，
  // 所以在读参考图之前先复核一次。
  const bound = typeof spec.execute === 'function'
  const context = bound ? await resolveContext?.() : null
  const key = bound ? null : await resolveKey()
  if (bound ? !imageContextId(context) : !key) {
    throw new Error(bound ? `${spec.title} 暂无可用账号，请先登录或启用账号。` : `请先在 ${spec.title} 渠道保存 API Key。`)
  }
  const images = []
  let remaining = MAX_INPUT
  for (const ref of sessionReferences(session, refs)) {
    const input = await readReference(attachments, ref, remaining, signal)
    images.push(input.uri)
    remaining -= input.size
  }
  signal.throwIfAborted()
  const output = bound
    ? await runExecuteHook(spec, params, images, context, signal)
    : await runLegacyRequest(spec, params, images, key, fetchImpl, signal)
  const { bytes, usage } = output
  const [mediaType, extension] = output.type
  // 工具规定输出 PNG 时就保存 PNG：先去掉附加元数据块让宿主直通，**只存一份**，
  // 不再另存 saveFile 原图。宿主返回的 mediaType 才是落盘的真实格式，文件名扩展名
  // 按它算（避免「.png 后缀装 JPEG 字节」）。
  const data = mediaType === 'image/png' ? stripPngMetadata(bytes) : bytes
  let saved
  try { saved = await attachments.saveImage({ data, mediaType, name: `${spec.id}-image.${extension}` }) }
  catch { throw new Error('图片已生成，但写入对话附件失败。') }
  const { attachmentId, mediaType: storedType, bytes: storedBytes, width, height, originalDimensions } = saved
  const storedExtension = EXTENSION_BY_MEDIA_TYPE[storedType] ?? extension
  const storedName = `${spec.id}-image.${storedExtension}`
  return { provider: spec.id, model: params.model, operation: images.length ? 'edit' : 'generate',
    image: { attachmentId, mediaType: storedType, bytes: storedBytes, width, height, name: storedName,
      ...(originalDimensions ? { originalDimensions: { width: originalDimensions.width, height: originalDimensions.height } } : {}) },
    ...(usage ? { usage } : {}) }
}

const agnes = {
  title: 'Agnes', id: 'agnes', models: MODELS, sizes: SIZES, ratios: RATIOS,
  request: (params, images) => ({ url: ENDPOINT, body: { ...params, ...(images.length ? { extra_body: { image: images, response_format: 'b64_json' } } : { return_base64: true }) } }),
}

/**
 * 阿里云百炼 Token Plan 的图像生成（DashScope 同步协议）。
 *
 * ⚠️ 三个实测出来的要点：
 * - 端点是 `/api/v1/services/aigc/multimodal-generation/generation`，
 *   **不是** OpenAI 兼容的 `/compatible-mode/v1/images/generations`（那条在
 *   Token Plan 域名下回 400 "url error"），也不是 `text2image/image-synthesis`。
 * - 图生图把参考图作为 `content` 数组里的 `{image}` **放在 `{text}` 之前**；
 *   顺序反了或只传 1×1 的占位图都会回 400 InvalidParameter。
 * - `response_format:'b64_json'` 只对 `qwen-image-3.0` 系列有效（wan 系列只回
 *   URL），所以这里只接 qwen-image-3.0-pro，省掉一次下载往返。
 */
const bailian = {
  title: '阿里云百炼', id: 'bailian',
  models: ['qwen-image-3.0-pro'],
  // 输出像素面积 512*512 至 2048*2048：1K/2K 两档安全，3K/4K 会超。
  sizes: ['1K', '2K'],
  ratios: RATIOS,
  request({ model, prompt, size, ratio }, images) {
    const [w, h] = ratio.split(':').map(Number)
    const edge = Number(size[0]) * 1024
    const factor = edge / Math.max(w, h)
    const dimensions = [w, h].map(side => Math.max(512, Math.round(side * factor / 64) * 64)).join('*')
    return {
      url: 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
      body: {
        model,
        input: { messages: [{ role: 'user', content: [...images.map(image => ({ image })), { text: prompt }] }] },
        parameters: { size: dimensions, n: 1, response_format: 'b64_json' },
      },
    }
  },
}

const senseNova = {
  // 2026-12-24 真拉 token.sensenova.cn/v1/models：生图模型已是 sensenova-u1.6-lite（官方文档同），u1.5 不再列出。
  title: '商汤 Token Plan', id: 'sensenova', models: ['sensenova-u1.6-lite'], sizes: SIZES,
  ratios: RATIOS.filter(ratio => ratio !== '21:9'),
  request({ ratio, size, ...params }, images) {
    const [w, h] = ratio.split(':').map(Number)
    const edge = Number(size[0]) * 1024
    const factor = edge / Math.max(w, h)
    const dimensions = [w, h].map(side => Math.round(side * factor / 32) * 32).join('x')
    return { url: `https://token.sensenova.cn/v1/images/${images.length ? 'edits' : 'generations'}`,
      body: { ...params, size: dimensions, n: 1, watermark: true, prompt_extend: false, response_format: 'b64_json',
        ...(images.length ? { images: images.map(image_url => ({ image_url })) } : { output_format: 'png' }) } }
  },
}

/**
 * 商汤 Token Plan：只声明图像数据，工具由宿主统一注册一份。
 *
 * 保留同名导出是为了既有调用点（`lib/sensenova.js`）不改也能工作；
 * 新代码应直接用 `registerImageProvider`。
 */
export function registerSenseNovaTools(options = {}) {
  return registerImageProvider({ ...options, id: senseNova.id, title: senseNova.title, image: senseNova })
}

/** 阿里云百炼 Token Plan：同上，只声明数据。 */
export function registerBailianTools(options = {}) {
  return registerImageProvider({ ...options, id: bailian.id, title: bailian.title, image: bailian })
}

/** Agnes：同上，只声明数据。 */
export function registerAgnesTools(options = {}) {
  return registerImageProvider({ ...options, id: agnes.id, title: agnes.title, image: agnes })
}

/**
 * 规格驱动的注册入口（`spec.tools.register` 缺省值）。
 *
 * 只把该渠道的图像数据登记进注册表；统一工具由宿主在 `tools`/`attachments`
 * 就绪后注册一份（`registerUnifiedImageTool`），不再每个渠道各注册一个。
 */
export function registerTools({ tools, defineTool, attachments, fetchImpl, spec = agnes, ...rest } = {}) {
  return registerImageProvider({
    ...rest, tools, defineTool, attachments, fetchImpl,
    id: spec.id, title: spec.title, image: spec,
    resolveKey: rest.resolveKey, isEnabled: rest.isEnabled,
  })
}

// 图像能力数据 → 注册表条目（渠道规格只写数据，这里做形状归一）。
// `request`（legacy）与 `execute`（账号绑定执行钩子）按实际声明透传，缺席不写该键。
const imageSpecOf = spec => ({
  models: Array.isArray(spec.models) ? spec.models.filter(id => typeof id === 'string' && id) : [],
  sizes: Array.isArray(spec.sizes) ? spec.sizes.filter(size => typeof size === 'string' && size) : [],
  ratios: Array.isArray(spec.ratios) ? spec.ratios.filter(ratio => typeof ratio === 'string' && ratio) : [],
  ...(typeof spec.request === 'function' ? { request: spec.request } : {}),
  ...(typeof spec.execute === 'function' ? { execute: spec.execute } : {}),
})

/**
 * 把「本渠道会生图」声明进注册表。
 *
 * 渠道侧只调这一个函数：数据进注册表，工具由宿主注册**一份**
 * （`registerUnifiedImageTool`）。这里**不**注册工具 —— 渠道各注册一份正是
 * 要消除的缺陷（工具数量随渠道线性增长，选择器里三个几乎一样的条目）。
 */
export function registerImageProvider({ tools, defineTool, attachments, fetchImpl, ...entry } = {}) {
  const image = imageSpecOf(entry.image ?? entry)
  if (!image.models.length || (typeof image.request !== 'function' && typeof image.execute !== 'function')) {
    throw new Error('图像提供方声明无效')
  }
  return registerImageProviderEntry({
    id: entry.id, title: entry.title, image,
    resolveKey: entry.resolveKey, isEnabled: entry.isEnabled,
    ...(typeof entry.resolveContext === 'function' ? { resolveContext: entry.resolveContext } : {}),
  })
}

/**
 * 注册**唯一**的生图工具（`image_generate`）。
 *
 * 模型枚举在每次调用时按「已启用且能取到 Key」的渠道现算 —— 工具描述里列出
 * 当前可用的 `provider/model`，模型不必逐个渠道各注册一个工具。
 * 幂等：重复调用返回同一个注销函数，不会注册出第二份。
 */
export function registerUnifiedImageTool({ tools, defineTool, attachments, fetchImpl = globalThis.fetch, isEnabled }) {
  if (typeof attachments?.saveImage !== 'function' || typeof attachments?.readImage !== 'function') {
    throw new Error('宿主图片附件服务未就绪。')
  }
  const lifetime = new AbortController()
  const title = args => `生成${args?.references?.length ? '（编辑）' : ''}图片`
  const failedOutput = (args, picked, error) => ({
    provider: picked?.provider.id ?? '', model: picked?.model ?? '',
    operation: Array.isArray(args?.references) && args.references.length ? 'edit' : 'generate',
    state: 'failed', retryable: true, errorCode: 'not-sent',
    message: error instanceof Error && error.message ? error.message : '图片请求未提交，请稍后重试。',
  })
  const unregister = tools.register(defineTool({
    name: IMAGE_GENERATE_TOOL_NAME,
    description: '生成或编辑一张图片，返回可预览、可再次用作参考的对话附件。'
      + '可用模型由当前已启用并配置了 API Key 的渠道决定，先调 image_read 拿到参考图的 sha256 句柄再填 references。'
      + '纯文字描述、没有参考图时省略 references 即文生图。',
    parameters: {
      prompt: { type: 'string', required: true, description: '描述要生成的画面。编辑时按参考图顺序说明要修改和保留的内容。' },
      references: { type: 'array', items: { type: 'string' }, description: '改图必填：先用 image_read 读出图片的 sha256 句柄，再按顺序填这里（主图放第一张，最多 4 张）。省略即纯文生图。' },
      model: { type: 'string', description: '图像模型，形如「渠道/模型」。省略时用第一个可用模型。' },
      size: { type: 'string', description: '分辨率档位（如 1K / 2K），省略用模型默认。' },
      ratio: { type: 'string', description: '输出宽高比（如 1:1 / 16:9），省略用模型默认。' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        provider: { type: 'string', required: true },
        model: { type: 'string', required: true }, operation: { type: 'string', enum: ['generate', 'edit'], required: true },
        image: { type: 'object', additionalProperties: false, properties: {
          attachmentId: { type: 'string', required: true }, mediaType: { type: 'string', required: true }, bytes: { type: 'number', required: true },
          width: { type: 'number', required: true }, height: { type: 'number', required: true }, name: { type: 'string' },
          originalDimensions: { type: 'object', additionalProperties: false, properties: { width: { type: 'number', required: true }, height: { type: 'number', required: true } } },
        } },
        state: { type: 'string', enum: ['done', 'failed'] },
        retryable: { type: 'boolean' }, errorCode: { type: 'string' }, message: { type: 'string' },
      } },
      render: (_args, value) => value.state === 'failed'
        ? [{ type: 'text', text: value.message }]
        : [{ type: 'text', text: `${value.operation === 'edit' ? '已编辑' : '已生成'} 1 张图片（${value.provider}/${value.model}）。附件 ID：${value.image.attachmentId}` }, ...imageBlock(value.image)],
      presentationMeta: (_args, value) => value.state === 'failed'
        ? { state: 'failed', retryable: value.retryable === true, errorCode: value.errorCode, message: value.message }
        : { image: value.image },
    },
    presentCall: args => ({ card: 'generic', title: title(args), kind: 'other' }),
    presentResult: (args, result) => result.isError ? undefined : result.meta?.state === 'failed'
      ? { card: 'generic', title: title(args), content: result.content }
      : { card: 'generic', title: title(args), content: imageBlock(result.meta?.image) },
    timeoutMs: TIMEOUT + 15_000,
    async execute(args, { signal, agent }) {
      let picked
      try {
        // 全局工具开关：关闭时直接拒绝，不读凭据也不发请求。
        if (typeof isEnabled === 'function' && !isEnabled()) {
          throw new Error('图像生成未启用：请在设置页打开「图像生成」开关。')
        }
        const usable = await listUsableImageProviders()
        if (!usable.length) throw new Error('没有可用的图像渠道：请先在设置页配置并启用渠道的 API Key。')
        picked = pickImageProvider(usable, args?.model)
        if (!picked) {
          const names = usable.map(provider => `${provider.id}/${provider.image.models[0]}`).join('、')
          throw new Error(`图像模型无效。当前可用：${names}`)
        }
        const output = await generate({ ...args, model: picked.model }, AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(TIMEOUT)]), agent?.session,
          { attachments, fetchImpl, spec: picked.spec, resolveKey: picked.provider.resolveKey, resolveContext: picked.provider.resolveContext })
        // 公开输出形状不变：执行钩子的 usage 回执暂不投影（计费展示后续再接入）。
        delete output.usage
        return output
      } catch (error) {
        // 只有渠道明确证明请求未出站时才返回可重试结构；网络中断 / 已生成取回失败继续抛出，
        // 视图因没有 retryable meta 而隐藏重试，避免重放结果不明请求。
        if (error?.code === 'not-sent') return failedOutput(args, picked, error)
        throw error
      }
    },
  }))
  return () => { lifetime.abort(); unregister() }
}

/** 只在这里拆 `provider/model`；校验、上游请求和结果均使用同一个渠道内 model id。 */
export function pickImageProvider(usable, requested) {
  // 仅省略参数时使用默认；显式传空或错型不能导致调用另一个计费模型。
  const text = typeof requested === 'string' ? requested.trim() : ''
  if (requested !== undefined && !text) return null
  const slash = text.indexOf('/')
  const providerId = slash > 0 ? text.slice(0, slash) : ''
  const modelId = slash > 0 ? text.slice(slash + 1) : text
  for (const provider of usable) {
    if (providerId && provider.id !== providerId) continue
    const model = requested === undefined ? provider.image.models[0] : modelId
    if (!model || !provider.image.models.includes(model)) continue
    return { provider, model, spec: { ...provider.image, id: provider.id, title: provider.title } }
  }
  return null
}

function pathWithin(root, candidate) {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

async function canonicalImageReadDirs(allowedInputDirs) {
  const defaults = [process.cwd(), '/sdcard/Download']
  const roots = []
  for (const dir of [...defaults, ...(Array.isArray(allowedInputDirs) ? allowedInputDirs : [])]) {
    if (typeof dir !== 'string' || !dir.trim()) continue
    try { roots.push(await realpath(resolve(dir))) } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return [...new Set(roots)]
}

async function readApprovedLocalImage(path, { maxBytes, allowedInputDirs, authorizePath, signal }) {
  if (!isAbsolute(path)) throw new Error('本地图片路径必须是绝对路径')
  let canonical
  try { canonical = await realpath(resolve(path)) }
  catch { throw new Error('读不到这个路径的图片。') }
  const roots = await canonicalImageReadDirs(allowedInputDirs)
  const inApprovedDir = roots.some(root => pathWithin(root, canonical))
  if (!inApprovedDir && typeof authorizePath !== 'function') throw new Error('本地图片路径不在用户批准的目录内')
  if (!inApprovedDir && await authorizePath(canonical, { signal }) !== true) throw new Error('读取这个本地图片需要用户明确授权')
  let handle
  try { handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)) }
  catch { throw new Error('读不到这个路径的图片。') }
  try {
    signal?.throwIfAborted()
    const info = await handle.stat()
    if (!info.isFile() || info.size <= 0) throw new Error('读不到这个路径的图片。')
    if (info.size > maxBytes) throw new Error('图片超过宿主允许的上限。')
    const data = await handle.readFile()
    signal?.throwIfAborted()
    if (data.byteLength !== info.size || data.byteLength > maxBytes) throw new Error('图片在读取过程中发生变化或超过上限')
    return data
  } finally { await handle.close().catch(() => {}) }
}

/**
 * 注册**读图工具**（`image_read`）：返回图片本体 + 它的 `sha256:` 句柄。
 *
 * 为什么需要专用工具：模型看不到对话里图片的附件句柄，要求它直接把
 * `sha256:…` 填进生成工具的 `references` 必然失败（用户报障「调用一直失败，
 * 模型不知道如何注入 sha256 让工具读取原图」）。读图工具把句柄显式印在结果
 * 文本里，模型复制即可。设计参照 `dsh-codex-connect` 的 `view_image`。
 *
 * 三种来源：`path`（批准目录本地图片，需图像总开关开启）→ `attachments.saveImage` 入库；
 * `attachmentId`（会话里已有）；省略则用用户这条消息附带的图片。
 */
export function registerImageReadTool({ tools, attachments, defineTool, limits, isEnabled, allowedInputDirs, authorizePath }) {
  const requestedMax = Number(limits?.maxImageBytes)
  const maxBytes = Number.isSafeInteger(requestedMax) && requestedMax > 0 ? Math.min(requestedMax, MAX_INPUT) : MAX_INPUT
  const unregister = tools.register(defineTool({
    name: IMAGE_READ_TOOL_NAME,
    description: '读取一张图片并把它的 sha256 句柄交给你。用户发来的图、当前对话附件都能读；'
      + '本地图片仅在图像生成总开关开启且路径位于批准目录（或获得明确授权）时读取。'
      + '句柄可直接填进图像生成/编辑工具的 references 用来改图。省略参数时读用户这条消息附带的图片。',
    // ⚠️ 参数用**扁平字段表**（键即字段名），不是 JSON Schema 的 `properties` 嵌套 ——
    // 本插件的 defineTool 走扁平格式，嵌套写法会在注册期抛
    // `Cannot read properties of undefined (reading 'render')`。
    parameters: {
      attachmentId: { type: 'string', description: '会话里已有图片的 sha256 句柄（形如 sha256:…）。' },
      path: { type: 'string', description: '批准目录内本地图片的绝对路径；需图像生成总开关开启。' },
    },
    async execute(args, { signal, agent }) {
      signal.throwIfAborted()
      const session = agent?.session
      const path = typeof args?.path === 'string' ? args.path.trim() : ''
      const explicit = typeof args?.attachmentId === 'string' ? args.attachmentId.trim() : ''
      let ref
      if (path) {
        if (typeof isEnabled !== 'function' || await isEnabled() !== true) {
          throw new Error('图像生成未启用：请在设置页打开「图像生成」开关。')
        }
        const data = await readApprovedLocalImage(path, { maxBytes, allowedInputDirs, authorizePath, signal })
        if (imageType(data) === null) throw new Error('这个文件不是 PNG / JPEG / WebP 图片。')
        // ⚠️ 契约是 `saveImage({data, mediaType, name})`，直接传 Buffer 会失败
        //（生图路径一直是对的，这里曾写错）。
        ref = await attachments.saveImage({ data, mediaType: imageType(data)[0], name: basename(path) })
      } else {
        const id = explicit || latestUserImageIds(session, 1)[0]
        if (!id) throw new Error('没有可读的图片：请先附图，或给出图片的 sha256 句柄。')
        if (!HANDLE.test(id)) throw new Error('图片句柄格式不对，应为 sha256:…。')
        const found = sessionReferences(session, [id])[0]
        if (!found) throw new Error('这张图不在当前对话里，请重新附上。')
        ref = found
      }
      signal.throwIfAborted()
      const size = Number(ref.width) > 0 && Number(ref.height) > 0 ? `${ref.width}×${ref.height}` : '尺寸未知'
      // ⚠️ 返回**业务值**（与生成类工具一致），content 由 render 生成 —— 直接返回
      // `{content, meta}` 与这套 defineTool 的约定不符。
      // ⚠️ 宿主对工具输出做 lossless-JSON 快照：值为 undefined 的属性会让整条结果
      // 作废。name 是可选字段（无名附件缺席），必须条件展开，不能无条件写。
      return {
        attachmentId: ref.attachmentId, mediaType: ref.mediaType, bytes: ref.bytes,
        width: ref.width, height: ref.height,
        ...(typeof ref.name === 'string' && ref.name ? { name: ref.name } : {}),
        size,
      }
    },
    // ⚠️ `render` / `presentationMeta` 必须挂在 **`output`** 下：`defineTool` 读的是
    // `options.output.render`，放顶层会让 `output` 为 undefined 并在注册期抛
    // `Cannot read properties of undefined (reading 'render')`。
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        attachmentId: { type: 'string', required: true }, mediaType: { type: 'string', required: true },
        bytes: { type: 'number', required: true }, width: { type: 'number', required: true },
        height: { type: 'number', required: true }, name: { type: 'string' }, size: { type: 'string' },
      } },
      // 句柄必须写进文本：模型要把这一串原样填进生成工具的 references。
      render: (_args, value) => [
        { type: 'text', text: `图片句柄 ${value.attachmentId}
${value.size}，${Math.round((value.bytes ?? 0) / 1024)} KB。`
          + '改图/生图时把这个句柄填进 references（主图放第一张）。' },
        ...imageBlock(value),
      ],
      presentationMeta: (_args, value) => ({ image: value }),
    },
    presentResult: (_args, result) => result.isError ? undefined : ({ card: 'generic', title: '读取图片', content: imageBlock(result.meta?.image) }),
    timeoutMs: 60_000,
  }))
  return () => unregister()
}
