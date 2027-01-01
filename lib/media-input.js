// 媒体输入统一解析：会话附件、批准目录本地文件、公网 HTTPS URL。
//
// 纪律（设计 §8）：
// - attachment_id 只从**当前会话可见消息**解析，再经宿主附件服务读取。
// - file_path 仅批准目录，realpath + O_NOFOLLOW + 大小限制；越界直接拒绝，不触发交互审批。
// - file_url 只接受公网 HTTPS，拒绝 localhost / 私网 / 用户信息 / 超长 URL。
// - 输出两种形态：data URI 或原始 HTTPS URL；provider 经 inputTypes 声明接受哪种，
//   **形态不匹配在本地拒绝，不创建计费任务**。
// 本模块不认识任何渠道名；共享执行器与测试共用。
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'

const HANDLE = /^sha256:[a-f0-9]{64}$/
const MAX_URL_LENGTH = 4096
export const DEFAULT_MAX_INPUT_BYTES = 20 * 1024 * 1024

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function pathWithin(root, candidate) {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

async function canonicalDirs(allowedInputDirs) {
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

/** 从当前会话可见消息里按 attachmentId + 内容块类型找附件引用（找不到即拒绝）。 */
export function sessionAttachmentRef(session, id, kind) {
  if (typeof id !== 'string' || !HANDLE.test(id)) throw new Error('附件句柄格式不对，应为 sha256:…。')
  const messages = session?.deriveMessages?.() ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = messages[i]?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (part?.type !== kind) continue
      const ref = part.attachment
      if (ref?.attachmentId === id) return ref
    }
  }
  throw new Error('找不到该附件，请先把文件附到当前对话后再试。')
}

/** 读批准目录内的本地文件字节（realpath + O_NOFOLLOW + 大小限制；越界拒绝）。 */
export async function readApprovedLocalBytes(path, { maxBytes = DEFAULT_MAX_INPUT_BYTES, allowedInputDirs, signal } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('本地输入必须是批准目录内的绝对路径')
  let canonical
  try { canonical = await realpath(resolve(path)) } catch { throw new Error('输入文件不存在或不可读取') }
  const roots = await canonicalDirs(allowedInputDirs)
  if (!roots.some(root => pathWithin(root, canonical))) throw new Error('输入路径不在用户批准的目录内')
  let handle
  try { handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)) }
  catch { throw new Error('输入文件不存在或不可读取') }
  try {
    signal?.throwIfAborted()
    const info = await handle.stat()
    if (!info.isFile() || info.size <= 0) throw new Error('输入文件为空或无效')
    if (info.size > maxBytes) throw new Error(`输入文件超过 ${maxBytes} 字节上限`)
    const data = await handle.readFile()
    signal?.throwIfAborted()
    if (data.byteLength !== info.size || data.byteLength > maxBytes) throw new Error('输入文件在读取过程中发生变化或超过上限')
    return { bytes: data, name: basename(canonical) }
  } finally { await handle.close().catch(() => {}) }
}

// 私网 / 回环 / 链路本地 / 保留地址的字面量判据。不做 DNS 解析（P1 输入 URL 交上游抓取，
// 本插件自身下载另走精确 host 白名单）；这里只挡明显的非公网字面量。
function ipv4FromMappedIPv6(host) {
  const dotted = /^(?:::ffff:(?:0:)?|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(host)
  if (dotted) return dotted[1]
  // WHATWG new URL() canonicalizes IPv4-mapped IPv6 to hex (e.g. ::ffff:7f00:1, ::ffff:0:1).
  const hex = /^(?:::ffff:(?:0:)?|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
  if (!hex) return null
  const hi = parseInt(hex[1], 16)
  const lo = parseInt(hex[2], 16)
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`
}

function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true
  if (host.includes(':')) {
    // IPv6：未指定 ::、回环 ::1、链路本地 fe80::/10、唯一本地 fc00::/7、组播 ff00::/8、IPv4 映射/转换与 NAT64
    if (host === '::1' || host === '::' || /^fe[89ab][0-9a-f]:/.test(host)
      || /^f[cd][0-9a-f]{2}:/.test(host) || /^ff[0-9a-f]{2}:/.test(host)) return true
    if (host.startsWith('::ffff:') || host.startsWith('64:ff9b:')) {
      const mapped = ipv4FromMappedIPv6(host)
      return mapped ? isPrivateIPv4(mapped) : true
    }
    return false
  }
  return isPrivateIPv4(host)
}

function isPrivateIPv4(host) {
  const parts = host.split('.')
  if (parts.length !== 4 || parts.some(p => !/^\d{1,3}$/.test(p))) return false
  const [a, b] = parts.map(Number)
  if (parts.some(p => Number(p) > 255)) return false
  if (a === 10 || a === 127 || a === 0) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
  if (a >= 224) return true // 组播 / 保留
  return false
}

function publicUrl(raw, httpsOnly) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URL_LENGTH) return ''
  let url
  try { url = new URL(raw) } catch { return '' }
  if (httpsOnly ? url.protocol !== 'https:' : !['http:', 'https:'].includes(url.protocol)) return ''
  if (url.username || url.password || url.hash) return ''
  const defaultPort = url.protocol === 'https:' ? '443' : '80'
  if (url.port && url.port !== defaultPort) return ''
  if (isPrivateHost(url.hostname)) return ''
  return url.href
}

/** 只接受公网 HTTPS URL；拒绝用户信息、非 443 端口、私网 / 回环、超长与 fragment。 */
export function publicHttpsUrl(raw) {
  return publicUrl(raw, true)
}

/** 网页抓取输入：允许公网 HTTP / HTTPS，其余边界与媒体 URL 一致。 */
export function publicWebUrl(raw) {
  return publicUrl(raw, false)
}

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
/** 基础魔数嗅探（图片 / 音频 / 视频），返回 mediaType 或 ''。 */
export function sniffMediaType(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return ''
  if (bytes.subarray(0, 8).equals(PNG)) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  const ascii = (start, end) => Buffer.from(bytes.subarray(start, end)).toString('ascii')
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav'
  if (ascii(0, 4) === 'OggS') return 'audio/ogg'
  if (ascii(0, 4) === 'fLaC') return 'audio/flac'
  if (ascii(0, 6) === '#!AMR\n') return 'audio/amr'
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'audio/webm'
  if (ascii(0, 3) === 'ID3') return 'audio/mpeg'
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return (bytes[1] & 0x06) === 0 ? 'audio/aac' : 'audio/mpeg'
  if (ascii(4, 8) === 'ftyp') {
    // M4A（音频）与 MP4（视频）共享 ftyp 容器，按 brand 区分，避免把 M4A 误判成视频/WAV。
    const brand = ascii(8, 12)
    return brand.startsWith('M4A') || brand === 'mp4a' ? 'audio/mp4' : 'video/mp4'
  }
  return ''
}

export function bytesToDataUri(bytes, mediaType) {
  return `data:${mediaType};base64,${Buffer.from(bytes).toString('base64')}`
}

/**
 * 把一个输入引用解析成 data URI 或公网 URL。三种来源互斥（恰好一个）。
 * @returns {Promise<{ form: 'data-uri'|'url', value: string, bytes?: Buffer, mediaType?: string, size: number }>}
 */
export async function resolveMediaInput({ attachmentId, filePath, fileUrl, session, attachments, kind = 'image',
  maxBytes = DEFAULT_MAX_INPUT_BYTES, allowedInputDirs, signal } = {}) {
  const sources = [attachmentId, filePath, fileUrl].filter(v => typeof v === 'string' && v.trim())
  if (sources.length !== 1) throw new Error('attachment_id、file_path 与 file_url 必须三选一')
  if (typeof fileUrl === 'string' && fileUrl.trim()) {
    const url = publicHttpsUrl(fileUrl.trim())
    if (!url) throw new Error('file_url 必须是公网 HTTPS 地址（拒绝私网 / 回环 / 用户信息）')
    return { form: 'url', value: url, size: 0 }
  }
  let bytes, mediaType, name
  if (typeof filePath === 'string' && filePath.trim()) {
    const local = await readApprovedLocalBytes(filePath.trim(), { maxBytes, allowedInputDirs, signal })
    bytes = local.bytes
    name = local.name
    mediaType = sniffMediaType(bytes)
    if (!mediaType) throw new Error('无法识别本地输入文件的媒体格式')
  } else {
    const ref = sessionAttachmentRef(session, attachmentId.trim(), kind)
    if (!Number.isSafeInteger(ref.bytes) || ref.bytes <= 0 || ref.bytes > maxBytes) throw new Error(`附件超过 ${maxBytes} 字节上限`)
    if (kind === 'image') {
      if (typeof attachments?.readImage !== 'function') throw new Error('宿主图片附件服务不可用')
      const stored = await attachments.readImage(ref, signal)
      if (!(stored?.data instanceof Uint8Array) || stored.data.byteLength !== ref.bytes) throw new Error('附件字节数与引用不一致')
      bytes = Buffer.from(stored.data.buffer, stored.data.byteOffset, stored.data.byteLength)
    } else {
      if (typeof attachments?.readFileStream !== 'function') throw new Error('宿主文件附件服务不可用')
      const chunks = []
      let total = 0
      for await (const chunk of attachments.readFileStream(ref, signal)) {
        signal?.throwIfAborted()
        total += chunk.byteLength
        if (total > maxBytes) throw new Error(`附件超过 ${maxBytes} 字节上限`)
        chunks.push(chunk)
      }
      bytes = Buffer.concat(chunks, total)
    }
    mediaType = ref.mediaType || sniffMediaType(bytes)
    name = ref.name
    if (!mediaType) throw new Error('无法识别附件的媒体格式')
  }
  signal?.throwIfAborted()
  return { form: 'data-uri', value: bytesToDataUri(bytes, mediaType), bytes, mediaType, size: bytes.byteLength, ...(name ? { name } : {}) }
}

const VIDEO_MODES = ['text-to-video', 'image-to-video', 'reference-to-video']

/**
 * 视频输入的**纯本地**校验（不读字节、不发请求）：模式、互斥、数量、P1 边界。
 * 形态（data-uri / url）兼容由执行器解析后按 model.inputTypes 再校验。
 * @returns {{ mode: string, image?: string, lastImage?: string, referenceImages: string[] }}
 */
export function videoInputPlan(args, model) {
  const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : ''
  if (!prompt || prompt.length > 8000) throw new Error('请输入 1 至 8,000 字符的视频描述。')
  // P1 本地拒绝参考视频 / 参考音频（留到后续阶段），不创建计费任务。
  if (Array.isArray(args?.reference_videos) && args.reference_videos.length) throw new Error('当前阶段不支持参考视频输入。')
  if (Array.isArray(args?.reference_audios) && args.reference_audios.length) throw new Error('当前阶段不支持参考音频输入。')
  const modes = Array.isArray(model?.modes) ? model.modes.filter(m => VIDEO_MODES.includes(m)) : []
  const image = typeof args?.image === 'string' && args.image.trim() ? args.image.trim() : ''
  const lastImage = typeof args?.last_image === 'string' && args.last_image.trim() ? args.last_image.trim() : ''
  const referenceImages = Array.isArray(args?.reference_images) ? args.reference_images.filter(v => typeof v === 'string' && v.trim()) : []
  if (image && referenceImages.length) throw new Error('首帧图与参考图不能同时使用。')
  if (lastImage && !image) throw new Error('尾帧图必须与首帧图一起使用。')
  let mode
  if (referenceImages.length) mode = 'reference-to-video'
  else if (image) mode = 'image-to-video'
  else mode = 'text-to-video'
  if (!modes.includes(mode)) throw new Error(`模型 ${model?.id ?? ''} 不支持 ${mode} 模式。`)
  const maxRefs = Number.isSafeInteger(model?.maxReferenceImages) ? model.maxReferenceImages : 0
  if (referenceImages.length > maxRefs) throw new Error(`参考图最多 ${maxRefs} 张。`)
  // 时长 / 分辨率 / 宽高比在创建 intent/task 前按模型声明本地校验（越界不计费）。
  if (args?.duration !== undefined && Array.isArray(model?.durations) && model.durations.length && !model.durations.includes(args.duration)) {
    throw new Error(`模型 ${model?.id ?? ''} 不支持时长 ${args.duration}（支持 ${model.durations.join('/')}）。`)
  }
  if (args?.resolution !== undefined && Array.isArray(model?.resolutions) && model.resolutions.length && !model.resolutions.includes(args.resolution)) {
    throw new Error(`模型 ${model?.id ?? ''} 不支持分辨率 ${args.resolution}。`)
  }
  if (args?.ratio !== undefined && Array.isArray(model?.ratios) && model.ratios.length && !model.ratios.includes(args.ratio)) {
    throw new Error(`模型 ${model?.id ?? ''} 不支持宽高比 ${args.ratio}。`)
  }
  return { mode, prompt, ...(image ? { image } : {}), ...(lastImage ? { lastImage } : {}), referenceImages }
}

/** 校验已解析输入的形态是否被模型 inputTypes 接受；不匹配本地拒绝（不计费）。 */
export function assertInputForm(model, type, form) {
  const accepted = model?.inputTypes?.[type]
  if (accepted === undefined) throw new Error(`模型 ${model?.id ?? ''} 不接受 ${type} 输入。`)
  const forms = Array.isArray(accepted) ? accepted : [accepted]
  if (!forms.includes(form)) throw new Error(`模型 ${model?.id ?? ''} 的 ${type} 输入只接受 ${forms.join(' / ')} 形态。`)
}

export { isRecord }
