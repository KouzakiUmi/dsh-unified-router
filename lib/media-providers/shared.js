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

const asciiAt = (bytes, start, end) => Buffer.from(bytes.subarray(start, end)).toString('latin1')

/** 文件头嗅探（自描述容器）；裸 PCM 没有文件头，嗅不出来是预期行为。 */
export function sniffAudioMediaType(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return ''
  if (bytes.length >= 12 && asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 12) === 'WAVE') return 'audio/wav'
  if (asciiAt(bytes, 0, 4) === 'OggS') return 'audio/ogg'
  if (bytes.length >= 6 && asciiAt(bytes, 0, 6) === '#!AMR\n') return 'audio/amr'
  if (asciiAt(bytes, 0, 4) === 'fLaC') return 'audio/flac'
  if (bytes.length >= 8 && asciiAt(bytes, 4, 8) === 'ftyp') return 'audio/mp4'
  if (asciiAt(bytes, 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'audio/mpeg'
  return ''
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
  const format = audioFormatOf({ format: inputs?.format, mediaType, name: inputs?.name })
  if (!format) throw new Error('无法识别音频输入的格式。')
  if (!mediaType) mediaType = audioMimeOf(format)
  const bytes = inputs?.bytes
  // 声明的字节数必须与 Base64 解码长度吻合（防截断 / 张冠李戴），不实际解码整段。
  if (Number.isSafeInteger(bytes) && bytes >= 0 && Math.floor(base64.length * 3 / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0) !== bytes) {
    throw new Error('音频输入的字节数与内容不一致。')
  }
  return { base64, format, mediaType }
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
