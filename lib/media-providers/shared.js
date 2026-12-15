// 渠道媒体规格（lib/media-providers/*.js）共用的纯函数：无 Node 模块依赖、无网络、不认识渠道名。
//
// 分层纪律（设计 §6.2 / 审查 P1-3）：共享执行器（lib/media-tools.js）负责鉴权头、有界读取、
// SSE 拆帧、下载白名单与落盘；渠道规格只做两件事 —— **构造请求**（不含凭据）与**解析语义**
// （上游字段 → 统一形状）。本模块是两边都用得到的小工具，任何函数都不得出现渠道名、渠道 URL
// 或渠道专属状态码。
//
// 上游错误文案属于不可信输入：进入统一形状前一律过 `redactText()`。它做三件事 ——
// 去控制字符、抹掉形似凭据 / 签名的片段、截断到上限；它**不是**通用脱敏器，规格仍须只挑
// 白名单字段（code / message），绝不回显原始正文。

/** 任务状态词表（共享执行器与全部渠道规格共用）。 */
export const TASK_STATUS = Object.freeze({
  pending: 'pending',
  running: 'running',
  succeeded: 'succeeded',
  failed: 'failed',
  canceled: 'canceled',
  unknown: 'unknown',
  expired: 'expired',
})

export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

const SECRET_PATTERNS = Object.freeze([
  // 各家 API Key 的常见前缀形态（sk-… / sk-sp-…）。
  [/\bsk-[A-Za-z0-9_-]{4,}/g, '[redacted]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [redacted]'],
  [/\b(?:api[-_ ]?key|access[-_ ]?key|token|secret|authorization|signature|ossaccesskeyid|security-token)["'`]*\s*[:=]\s*["']?[^\s,;&"'`]{4,}/gi, '[redacted]'],
])

/**
 * 把上游文案收敛成「可以给用户看」的短文本：去控制字符、抹凭据形态、截断。
 * 非字符串一律返回空串（不把对象 / 数组 toString 出来）。
 */
export function redactText(value, max = 200) {
  if (typeof value !== 'string') return ''
  let text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement)
  if (text.length > max) text = text.slice(0, Math.max(0, max - 1)) + '…'
  return text
}

/** 错误码白名单：只放行短的可打印标识；其余（含整段正文）回落到 `fallback`。 */
export function safeCode(value, fallback = 'UpstreamError') {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : fallback
}

const normalizeHost = value => typeof value === 'string' ? value.trim().toLowerCase().replace(/\.$/, '') : ''

/** 精确主机名白名单（去重、小写、去尾点、冻结）。执行器按 `new URL(url).hostname` 全等比对。 */
export function exactHosts(hosts) {
  return Object.freeze([...new Set((Array.isArray(hosts) ? hosts : []).map(normalizeHost).filter(Boolean))])
}

/**
 * 媒体地址校验：只接受 HTTPS、无用户信息、无 fragment、默认端口，长度有界。
 *
 * `upgradeHttp` 用于**已知结果主机**的签名地址：官方示例给的是 `http://`，同一签名的
 * `https://` 形式等价可用。是否命中白名单由执行器在下载前判定，这里只管形状。
 */
export function mediaHttpsUrl(raw, { upgradeHttp = false } = {}) {
  if (typeof raw !== 'string' || !raw || raw.length > 4096) return ''
  let url
  try { url = new URL(raw) } catch { return '' }
  if (url.username || url.password || url.hash) return ''
  if (url.protocol === 'https:') return url.port && url.port !== '443' ? '' : url.href
  if (url.protocol !== 'http:' || !upgradeHttp) return ''
  if (url.port && url.port !== '80') return ''
  url.protocol = 'https:'
  url.port = ''
  return url.href
}

/** 远端任务号：只允许路径与查询里都安全的字符，长度有界。 */
export const REMOTE_TASK_ID = /^[A-Za-z0-9_-]{1,128}$/
export function remoteTaskIdOf(value, label = '任务 ID') {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!REMOTE_TASK_ID.test(id)) throw new Error(`上游未返回有效的${label}。`)
  return id
}

// 只认 number：字符串、布尔、数组（[1] 会被 Number 转成 1）等错型一律视为无效，不做静默转换。
const finite = value => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  return null
}

/** 数值参数：只接受有限数，并落在 `[min, max]` 内；否则抛出可读的本地错误（不创建计费任务）。 */
export function numberInRange(value, min, max, label) {
  const number = finite(value)
  if (number === null || number < min || number > max) {
    throw new Error(`${label}须为 ${min} 到 ${max} 之间的数值。`)
  }
  return number
}

/** 整数参数（如随机种子）：同 `numberInRange`，且必须是整数。 */
export function integerInRange(value, min, max, label) {
  const number = numberInRange(value, min, max, label)
  if (!Number.isInteger(number)) throw new Error(`${label}必须是整数。`)
  return number
}

/** 枚举参数：缺省用 `fallback`；显式传入时必须在 `allowed` 内（不静默改成别的计费档位）。 */
export function choice(allowed, value, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback
  if (!allowed.includes(value)) throw new Error(`${label}无效，可选：${allowed.join('、')}。`)
  return value
}

/* ------------------------------ 音频格式 ------------------------------ */

const AUDIO_MIME_BY_FORMAT = Object.freeze({
  mp3: 'audio/mpeg', wav: 'audio/wav', pcm: 'audio/pcm', opus: 'audio/ogg', ogg: 'audio/ogg',
  flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac', amr: 'audio/amr', webm: 'audio/webm', speex: 'audio/speex',
})

/** 音频容器格式 → MIME（`pcm` 是内部记法：裸采样无文件头，落盘前须包成 WAV）。 */
export function audioMimeOf(format) {
  return Object.hasOwn(AUDIO_MIME_BY_FORMAT, format) ? AUDIO_MIME_BY_FORMAT[format] : ''
}

const FORMAT_BY_AUDIO_MIME = Object.freeze({
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/vnd.wave': 'wav',
  'audio/ogg': 'ogg', 'audio/opus': 'opus', 'application/ogg': 'ogg',
  'audio/flac': 'flac', 'audio/x-flac': 'flac',
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a',
  'audio/aac': 'aac', 'audio/amr': 'amr', 'audio/webm': 'webm', 'audio/speex': 'speex',
})

/** 各容器格式在上游 Data URI 里应写的规范 MIME（调用方给的 MIME 别名不直接透传）。 */
const CANONICAL_AUDIO_MIME = Object.freeze({
  mp3: 'audio/mpeg', wav: 'audio/wav', opus: 'audio/opus', ogg: 'audio/ogg',
  flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac', amr: 'audio/amr', webm: 'audio/webm',
})
export function canonicalAudioMime(format) {
  return Object.hasOwn(CANONICAL_AUDIO_MIME, format) ? CANONICAL_AUDIO_MIME[format] : ''
}

const asciiAt = (bytes, start, end) => Buffer.from(bytes.subarray(start, end)).toString('latin1')

/**
 * 按文件头判断音频容器格式。裸 PCM 没有文件头，返回空串是预期行为。
 * AAC（ADTS）与 MP3 的同步字相同：ADTS 的 layer 位为 0，MP3 的 layer 位非 0。
 */
export function sniffAudioFormat(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return ''
  if (bytes.length >= 12 && asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 12) === 'WAVE') return 'wav'
  // Opus 的第一页在偏移 28 处是 OpusHead；其余 Ogg 容器按 ogg 处理。
  if (asciiAt(bytes, 0, 4) === 'OggS') return bytes.length >= 36 && asciiAt(bytes, 28, 36) === 'OpusHead' ? 'opus' : 'ogg'
  if (bytes.length >= 6 && asciiAt(bytes, 0, 6) === '#!AMR\n') return 'amr'
  if (asciiAt(bytes, 0, 4) === 'fLaC') return 'flac'
  if (bytes.length >= 8 && asciiAt(bytes, 4, 8) === 'ftyp') return 'm4a'
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'webm'
  if (asciiAt(bytes, 0, 3) === 'ID3') return 'mp3'
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return (bytes[1] & 0x06) === 0 ? 'aac' : 'mp3'
  return ''
}

/** 文件头嗅探（自描述容器）→ 规范 MIME；嗅不出返回空串。 */
export function sniffAudioMediaType(bytes) {
  return canonicalAudioMime(sniffAudioFormat(bytes))
}

/** 从格式名 / MIME / 文件名推断音频容器格式；推断不出返回空串。 */
export function audioFormatOf({ format, mediaType, name } = {}) {
  if (typeof format === 'string' && Object.hasOwn(AUDIO_MIME_BY_FORMAT, format.trim().toLowerCase())) return format.trim().toLowerCase()
  if (typeof mediaType === 'string') {
    const bare = mediaType.split(';')[0].trim().toLowerCase()
    if (Object.hasOwn(FORMAT_BY_AUDIO_MIME, bare)) return FORMAT_BY_AUDIO_MIME[bare]
  }
  const ext = typeof name === 'string' && name.includes('.') ? name.toLowerCase().split('.').pop() : ''
  return ['mp3', 'wav', 'pcm', 'opus', 'ogg', 'flac', 'm4a', 'aac', 'amr', 'webm'].includes(ext) ? ext : ''
}

/**
 * 归一执行器交来的音频输入（设计 §8 的 data URI 或 base64）：
 * `{ data, format?, mediaType?, name?, sampleRate?, channels?, bytes? }` → `{ base64, format, mediaType }`。
 * 执行器已做来源鉴权、大小与路径校验；这里只做形态归一，任一环节缺失都在本地拒绝。
 *
 * 格式以**文件头**为准（只解码开头一小段），调用方声明的格式 / MIME / 文件名只作补充：
 * 执行器按 MIME 推断的格式较粗（m4a、flac 都会被当成 wav），把声明原样发给上游会得到错误结果。
 */
export function audioInputOf(inputs) {
  let base64 = ''
  let mediaType = typeof inputs?.mediaType === 'string' ? inputs.mediaType : ''
  const raw = inputs?.data
  if (typeof raw === 'string') {
    const text = raw.trim()
    const dataUri = /^data:([a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*)?(?:;[a-z0-9=]+)*;base64,([A-Za-z0-9+/=\s]+)$/i.exec(text)
    if (dataUri) {
      if (dataUri[1] && !mediaType) mediaType = dataUri[1].toLowerCase()
      base64 = dataUri[2].replace(/\s+/g, '')
    } else if (/^[A-Za-z0-9+/=\s]+$/.test(text)) {
      base64 = text.replace(/\s+/g, '')
    }
  } else if (raw instanceof Uint8Array) {
    base64 = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('base64')
  }
  if (!base64) throw new Error('音频输入缺失或不是 Base64 / Data URI 形态。')
  const format = sniffAudioFormat(Buffer.from(base64.slice(0, 128), 'base64'))
    || audioFormatOf({ format: inputs?.format, mediaType, name: inputs?.name })
  if (!format) throw new Error('无法识别音频输入的格式。')
  mediaType = canonicalAudioMime(format) || mediaType || audioMimeOf(format)
  const bytes = inputs?.bytes
  // 声明的字节数必须与 Base64 解码长度吻合（防截断 / 张冠李戴），不实际解码整段。
  if (Number.isSafeInteger(bytes) && bytes >= 0 && Math.floor(base64.length * 3 / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0) !== bytes) {
    throw new Error('音频输入的字节数与内容不一致。')
  }
  return { base64, format, mediaType }
}

/** 只接受公网 HTTPS 地址：拒绝用户信息、fragment、非默认端口，以及回环 / 私网 / 链路本地字面量主机。 */
export function publicHttpsUrl(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 4096) return ''
  let url
  try { url = new URL(raw) } catch { return '' }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return ''
  if (url.port && url.port !== '443') return ''
  return isPrivateHostLiteral(url.hostname) ? '' : url.href
}

function isPrivateIPv4(host) {
  const parts = host.split('.')
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false
  const [a, b] = parts.map(Number)
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224
}

function isPrivateHostLiteral(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true
  if (host.includes(':')) {
    if (host === '::' || host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)
    return mapped ? isPrivateIPv4(mapped[1]) : false
  }
  return isPrivateIPv4(host)
}

/** URL 路径的扩展名是否指向音频容器（不依赖 MIME）。 */
const AUDIO_EXTENSION = /\.(mp3|wav|ogg|opus|flac|m4a|aac|amr|webm)$/i
export function urlAudioFormat(raw) {
  if (typeof raw !== 'string') return ''
  let path
  try { path = new URL(raw).pathname } catch { return '' }
  const matched = AUDIO_EXTENSION.exec(path)
  return matched ? matched[1].toLowerCase() : ''
}

/**
 * 按「目录来源」决定对外提供哪些模型（设计 §6.2 目录复用纪律）：
 * - 目录来源是远端或缓存：只提供**同时出现在目录里**的已核实模型；目录里没有就是不提供，
 *   不静默回落到静态清单（目录里存在也不等于有权益，所以也不收录清单外的 id）。
 * - 目录来源是 fallback（远端失败且无缓存）：才使用已核实的静态清单。
 * `catalog` 缺席（管理器未提供目录接口）或读取抛错时与 fallback 同处理。
 */
export function resolveMediaModels({ catalog, verified, modality, operation }) {
  const rows = Array.isArray(verified) ? verified : []
  if (!catalog || typeof catalog !== 'object' || catalog.source === 'fallback') return Object.freeze([...rows])
  const listed = new Set((Array.isArray(catalog.models) ? catalog.models : [])
    .filter(row => isRecord(row) && typeof row.id === 'string' && row.modality === modality && (operation === undefined || row.operation === operation))
    .map(row => row.id))
  return Object.freeze(rows.filter(model => listed.has(model.id)))
}

/**
 * WAV（PCM s16le）文件头，44 字节。裸采样没有文件头，宿主附件与浏览器都不承诺直接播放
 * （设计 §10.1）；落盘或入库前包上它，`dataBytes` 必须已知（流式写入时先给文件头再给采样）。
 */
export function wavHeader(dataBytes, sampleRate, { channels = 1, bitsPerSample = 16 } = {}) {
  if (!Number.isSafeInteger(dataBytes) || dataBytes < 0 || dataBytes > 0xffffffff) throw new Error('WAV 数据长度无效。')
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new Error('WAV 采样率无效。')
  if (!Number.isSafeInteger(channels) || channels < 1 || channels > 8) throw new Error('WAV 声道数无效。')
  const blockAlign = channels * bitsPerSample / 8
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + dataBytes, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)                                    // PCM
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * blockAlign, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(dataBytes, 40)
  return header
}

/** 上游 2xx 却回了 JSON 错误体时统一抛出的安全错误：只带错误码与脱敏文案。 */
export function upstreamFailure(prefix, json) {
  if (isRecord(json) && (json.code || json.message)) {
    return new Error(`${prefix}（${safeCode(json.code)}）：${redactText(json.message) || '上游未说明原因'}`)
  }
  return new Error(`${prefix}：上游响应形状异常。`)
}
