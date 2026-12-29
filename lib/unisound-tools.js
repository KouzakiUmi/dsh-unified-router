// 云知声多模态能力工具（官方 U2 SkillHub 六个模型 Skill 的 Host 移植）。
// 契约来源：skill.unisound.com 公开包 u2-asr-pro / u2-tts-pro / u2-tts-clone-pro /
// u1-ocr-parser-pro / u1-ocr-extract-pro / u1-ocr-med-pro 的脚本（2026-11-20 下载），
// 端点统一走 maas-api.unisound.com；同步 OCR 抽取使用当前 U2 接口的表单契约。
//
// 与官方 Skill 的差异（有意）：
// - 凭据不落盘：调用时经 resolveKey() 从宿主 credentials 服务取 UNIFIED_ROUTER_UNISOUND_API_KEY，
//   不写 .env.local / api-keys.json，Key 不进入返回值与错误文案。
// - 医疗分类提示词取自 u1-ocr-med-pro 1.0.0 的「文书分类.txt」，仅有空格差异；
//   通用分类指令与 schema 模板前缀则取自 u1-ocr-extract-pro 1.0.4。
//   两组文本的再分发授权均未核实，详见根 NOTICE.md 与 lib/third-party-licenses/README.md。
// - 输入只来自批准目录或当前会话附件；输出只落 outputDir，0600、禁止覆盖。
// - 上传流式且有界；下载/JSON 响应读取时逐块限额，不整份 arrayBuffer/readFile。
// - TTS 产物附件化（设计 §7.1 / 审查 P1-2）：同一次合成的落盘文件同时存成会话附件并创建持久
//   媒体绑定，供会话内播放；**不重新合成、不重新下载**，旧工具名 / 参数 / 返回字段原样保留。
//   capability token 只经 presentationMeta 交给客户端，不进入模型可见文本。
import { constants } from 'node:fs'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { wavHeader } from './media-providers/shared.js'

const BASE = 'https://maas-api.unisound.com'
const UPLOAD_URL = `${BASE}/v1/files/upload`
const ASR_TASK_URL = `${BASE}/v1/audio/asr/tasks`
const SPEECH_TASK_URL = `${BASE}/v1/audio/speech/tasks`
const VOICE_QUERY_URL = `${BASE}/v1/audio/voices/query`
const VOICE_CLONE_URL = `${BASE}/v1/audio/voices/clone`
const PARSER_TASK_URL = `${BASE}/v1/files/parser/tasks`
const EXTRACT_URL = `${BASE}/v1/ocr/image/extract`
const DOWNLOAD_URL = `${BASE}/v1/files/retrieve_content`

const MAX_INPUT_BYTES = 1024 * 1024 * 1024 // 官方音频上限 1GB；流式上传，不整份读入内存
const DEFAULT_TTS_SAMPLE_RATE = 32000      // 与语音合成请求里 audio_sample_rate 的缺省值一致
const MAX_SPEECH_INPUT_BYTES = 64 * 1024 * 1024 // 宿主语音输入的临时文件上限；官方音频上限 1GB 是上游侧约束
const SPEECH_VOICE_QUERY_TIMEOUT_MS = 15_000    // 查询音色表的单次超时
const SPEECH_VOICE_RETRY_MS = 15_000            // 音色表查询失败后的最短重试间隔（每次鉴权解析都可能触发重试）
const MAX_EXTRACT_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_JSON_BYTES = 8 * 1024 * 1024
const MAX_MARKDOWN_BYTES = 16 * 1024 * 1024
const MAX_TEXT_RESULT = 60_000             // 转写/Markdown 直接返回的上限
const MAX_JSON_RESULT = 200_000
const POLL_INTERVAL_MS = 3_000
const POLL_TIMEOUT_MS = 10 * 60_000
const HTTP_TIMEOUT_MS = 120_000
const HANDLE = /^sha256:[a-f0-9]{64}$/
const ALLOWED_INPUT_DIRS_ENV = 'UNIFIED_ROUTER_UNISOUND_ALLOWED_INPUT_DIRS'
const TRUSTED_DOWNLOAD_HOSTS_ENV = 'UNIFIED_ROUTER_UNISOUND_TRUSTED_DOWNLOAD_HOSTS'

const AUDIO_FORMATS = new Set(['mp3', 'opus', 'wav', 'amr', 'm4a', 'ogg'])
const ASR_LANGUAGES = ['zh-CN', 'en-US', 'ar-SA', 'de-DE', 'es-MX', 'fr-FR', 'id-ID', 'ja-JP', 'ko-KR', 'pt-BR', 'ru-RU', 'tr-TR', 'vi-VN', 'th-TH', 'it-IT']
const MIME_BY_FORMAT = {
  mp3: 'audio/mpeg', opus: 'audio/ogg', wav: 'audio/wav', amr: 'audio/amr', m4a: 'audio/mp4', ogg: 'audio/ogg',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', bmp: 'image/bmp', pdf: 'application/pdf', txt: 'text/plain',
}
const EXTENSION_BY_MIME = {
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/wav': 'wav',
  'audio/x-wav': 'wav', 'audio/amr': 'amr', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a',
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/bmp': 'bmp', 'application/pdf': 'pdf', 'text/plain': 'txt',
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function pathWithin(root, candidate) {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

async function canonicalDirectories(dirs) {
  const roots = []
  for (const dir of Array.isArray(dirs) ? dirs : []) {
    if (typeof dir !== 'string' || !dir.trim()) continue
    try { roots.push(await realpath(resolve(dir))) } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return [...new Set(roots)]
}

function configuredInputDirs({ allowedInputDirs, outputDir }, env = process.env) {
  const defaults = [process.cwd(), '/sdcard/Download', outputDir]
  const raw = env[ALLOWED_INPUT_DIRS_ENV]
  const fromEnv = typeof raw === 'string' ? raw.split(delimiter).map(value => value.trim()).filter(Boolean) : null
  return [...new Set([...(fromEnv ?? defaults), ...(Array.isArray(allowedInputDirs) ? allowedInputDirs : [])])]
}

function normalizeHost(value) {
  if (typeof value !== 'string') return ''
  return value.trim().toLowerCase().replace(/\.$/, '')
}

function configuredTrustedHosts(explicit, env = process.env) {
  const raw = env[TRUSTED_DOWNLOAD_HOSTS_ENV]
  const extra = typeof raw === 'string' ? raw.split(/[,\s]+/).map(normalizeHost).filter(Boolean) : []
  return new Set([...(Array.isArray(explicit) ? explicit.map(normalizeHost).filter(Boolean) : []), ...extra])
}

function trustedMarkdownUrl(raw, trustedHosts) {
  if (typeof raw !== 'string' || !raw || raw.length > 4096) return ''
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return ''
    if (url.port && url.port !== '443') return ''
    const host = normalizeHost(url.hostname)
    return host.endsWith('.unisound.com') || trustedHosts.has(host) ? url.href : ''
  } catch { return '' }
}

function safeHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 4096) return ''
  try {
    const url = new URL(raw)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return ''
    return url.href
  } catch { return '' }
}

// 上游业务错误：base_resp.status_code 非 0 即失败。错误文案只带业务码与
// 截断后的 status_msg（上游该字段是短枚举文案，不含凭据）。
function ensureApiSuccess(json, operation) {
  if (!object(json)) throw new Error(`${operation}：上游响应形状异常`)
  const base = object(json.base_resp) ? json.base_resp : {}
  const code = base.status_code
  if (code === undefined || code === null || code === 0) return json
  const msg = typeof base.status_msg === 'string' ? base.status_msg.slice(0, 200) : ''
  throw new Error(`${operation}失败（业务码 ${code}${msg ? `：${msg}` : ''}）`)
}

function taskIdOf(json) {
  const id = json?.task_id ?? json?.task?.task_id ?? json?.data?.task_id ?? json?.id
  if (id === undefined || id === null || !/^[A-Za-z0-9_-]{1,128}$/.test(String(id))) throw new Error('上游未返回有效 task_id')
  return String(id)
}

function fileIdOf(json) {
  const id = json?.file_id ?? json?.file?.file_id
  if (id === undefined || id === null || !/^[A-Za-z0-9_-]{1,128}$/.test(String(id))) throw new Error('上游未返回有效 file_id')
  return String(id)
}

function numericFileId(json) {
  const id = fileIdOf(json)
  if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error('上游返回的 file_id 无效')
  return Number(id)
}

function statusOf(json) {
  const raw = json?.status ?? json?.task?.status ?? json?.data?.status
  return typeof raw === 'string' ? raw.toLowerCase() : ''
}
const SUCCESS = new Set(['success', 'succeeded', 'completed', 'done', 'finished'])
const FAILURE = new Set(['failed', 'error', 'cancelled', 'canceled'])

function sleep(ms, signal) {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) return reject(new Error('已取消'))
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolvePromise() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(new Error('已取消')) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function readLimited(response, maxBytes, { signal, operation = '响应' } = {}) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error(`${operation}未返回可读取的数据流`)
  const chunks = []
  let total = 0
  try {
    for (;;) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (!(value instanceof Uint8Array)) throw new Error(`${operation}数据流形状异常`)
      total += value.byteLength
      if (total > maxBytes) throw new Error(`${operation}超过 ${maxBytes} 字节上限`)
      chunks.push(value)
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (total > maxBytes) throw error
    throw new Error(`${operation}读取失败`)
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

function parseJsonBytes(bytes, operation) {
  try { return JSON.parse(bytes.toString('utf8')) }
  catch { throw new Error(`${operation}：上游响应不是有效 JSON`) }
}

async function ensureOutputRoot(outputDir) {
  if (!outputDir) throw new Error('云知声工具输出目录未配置')
  const raw = resolve(outputDir)
  await mkdir(raw, { recursive: true, mode: 0o700 })
  return { raw, root: await realpath(raw) }
}

async function outputFile(outputDir, requested, defaultName) {
  const { raw, root } = await ensureOutputRoot(outputDir)
  let name = defaultName
  if (requested !== undefined) {
    if (typeof requested !== 'string' || !requested || requested.includes('\0')) throw new Error('输出路径无效')
    const candidate = isAbsolute(requested) ? resolve(requested) : resolve(raw, requested)
    if (dirname(candidate) !== raw) throw new Error('输出路径必须直接位于 outputDir 内')
    name = basename(candidate)
  }
  if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name)) throw new Error('输出文件名无效')
  return join(root, name)
}

async function writeNewText(file, text) {
  await writeFile(file, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
}

// 有界结果：超长文本落盘（outputDir 由装配层给到状态目录），返回路径 + 截断预览。
async function boundedText(text, { outputDir, name, signal }) {
  if (typeof text !== 'string') return { text: '', truncated: false }
  if (text.length <= MAX_TEXT_RESULT) return { text, truncated: false }
  if (outputDir) {
    signal?.throwIfAborted()
    const file = await outputFile(outputDir, undefined, `${name}-${Date.now()}-${randomUUID()}.txt`)
    await writeNewText(file, text)
    signal?.throwIfAborted()
    return { text: text.slice(0, MAX_TEXT_RESULT), truncated: true, file }
  }
  return { text: text.slice(0, MAX_TEXT_RESULT), truncated: true }
}

function sniffFormat(bytes, name = '') {
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') return 'wav'
  if (bytes.length >= 4 && bytes.toString('ascii', 0, 4) === 'OggS') return bytes.includes(Buffer.from('OpusHead')) ? 'opus' : 'ogg'
  if (bytes.length >= 6 && bytes.toString('ascii', 0, 6) === '#!AMR\n') return 'amr'
  if (bytes.length >= 8 && bytes.toString('ascii', 4, 8) === 'ftyp') return 'm4a'
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'mp3'
  if (bytes.length >= 3 && bytes.toString('ascii', 0, 3) === 'ID3') return 'mp3'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png'
  if (bytes.length >= 2 && bytes.toString('ascii', 0, 2) === 'BM') return 'bmp'
  if (bytes.length >= 5 && bytes.toString('ascii', 0, 5) === '%PDF-') return 'pdf'
  if (extname(name).toLowerCase() === '.txt' && !bytes.includes(0)) return 'txt'
  return ''
}

function safeUploadName(name) {
  const base = basename(typeof name === 'string' && name ? name : 'upload')
  if (/^[\x20-\x7e]+$/.test(base) && !/["\\]/.test(base)) return base
  const rawExt = extname(base).toLowerCase()
  const ext = /^\.[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : ''
  return `upload${ext}`
}

function formatFromName(name) {
  const ext = extname(typeof name === 'string' ? name : '').toLowerCase().replace(/^\./, '')
  return ext === 'jpeg' ? 'jpg' : ext
}

function sessionAttachment(session, id, kind) {
  if (!HANDLE.test(id ?? '')) throw new Error('附件句柄格式不对，应为 sha256:…。')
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

async function localSource(filePath, roots, maxBytes) {
  if (typeof filePath !== 'string' || !filePath || !isAbsolute(filePath)) throw new Error('本地输入必须是批准目录内的绝对路径')
  let canonical
  try { canonical = await realpath(resolve(filePath)) }
  catch { throw new Error('输入文件不存在或不可读取') }
  if (!roots.some(root => pathWithin(root, canonical))) throw new Error('输入路径不在用户批准的目录内')
  let handle
  try { handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)) }
  catch { throw new Error('输入文件不存在或不可读取') }
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size <= 0) throw new Error('输入文件为空或无效')
    if (info.size > maxBytes) throw new Error(`输入文件超过 ${maxBytes} 字节上限`)
    return {
      name: basename(canonical), size: info.size,
      stream: () => createReadStream(canonical, { fd: handle.fd, autoClose: false }),
      close: () => handle.close(),
    }
  } catch (error) {
    await handle.close().catch(() => {})
    throw error
  }
}

async function attachmentSource(id, session, kind, attachments, maxBytes, signal) {
  const ref = sessionAttachment(session, id, kind)
  if (!Number.isSafeInteger(ref.bytes) || ref.bytes <= 0 || ref.bytes > maxBytes) throw new Error(`附件超过 ${maxBytes} 字节上限`)
  if (kind === 'image') {
    if (typeof attachments?.readImage !== 'function') throw new Error('宿主图片附件服务不可用')
    const stored = await attachments.readImage(ref, signal)
    if (!(stored?.data instanceof Uint8Array) || stored.data.byteLength !== ref.bytes) throw new Error('附件字节数与引用不一致')
    const name = ref.name ?? `upload.${EXTENSION_BY_MIME[ref.mediaType] ?? 'bin'}`
    return { name, size: ref.bytes, mediaType: ref.mediaType, stream: async function* () { yield stored.data }, close: async () => {} }
  }
  if (typeof attachments?.readFileStream !== 'function') throw new Error('宿主文件附件服务不可用')
  return {
    name: ref.name ?? `upload.${EXTENSION_BY_MIME[ref.mediaType] ?? 'bin'}`, size: ref.bytes, mediaType: ref.mediaType,
    stream: streamSignal => attachments.readFileStream(ref, streamSignal), close: async () => {},
  }
}

async function inputSource({ filePath, attachmentId, session, kind, roots, attachments, maxBytes, signal }) {
  if (!!filePath === !!attachmentId) throw new Error('本地路径与附件句柄必须二选一')
  return filePath
    ? localSource(filePath, roots, maxBytes)
    : attachmentSource(attachmentId, session, kind, attachments, maxBytes, signal)
}

// 先读取文件头做魔数校验，再原样放回流；读取与上传都不会突破 size/maxBytes。
async function validatedSource(source, allowedFormats, maxBytes, signal) {
  const iterator = source.stream(signal)?.[Symbol.asyncIterator]()
  if (!iterator) throw new Error('输入文件不可读取')
  const prefix = []
  let prefixBytes = 0
  let done = false
  try {
    while (prefixBytes < 64 * 1024 && !done) {
      signal?.throwIfAborted()
      const next = await iterator.next()
      done = next.done === true
      if (!done) {
        if (!(next.value instanceof Uint8Array)) throw new Error('输入文件数据流形状异常')
        prefixBytes += next.value.byteLength
        if (prefixBytes > maxBytes || (source.size && prefixBytes > source.size)) throw new Error('输入文件超过大小上限')
        prefix.push(next.value)
      }
    }
    const head = Buffer.concat(prefix, prefixBytes)
    const format = sniffFormat(head, source.name)
    if (!allowedFormats.has(format)) throw new Error('输入文件内容与声明格式不符')
    return {
      ...source, format,
      stream: async function* () {
        let total = 0
        try {
          for (const chunk of prefix) {
            total += chunk.byteLength
            yield chunk
          }
          while (!done) {
            signal?.throwIfAborted()
            const next = await iterator.next()
            if (next.done === true) break
            if (!(next.value instanceof Uint8Array)) throw new Error('输入文件数据流形状异常')
            total += next.value.byteLength
            if (total > maxBytes || (source.size && total > source.size)) throw new Error('输入文件超过大小上限')
            yield next.value
          }
          if (source.size && total !== source.size) throw new Error('输入文件在读取过程中发生变化')
        } finally { await iterator.return?.().catch(() => {}) }
      },
    }
  } catch (error) {
    await iterator.return?.().catch(() => {})
    throw error
  }
}

async function collectSource(source, maxBytes, signal) {
  const chunks = []
  let total = 0
  for await (const chunk of source.stream(signal)) {
    signal?.throwIfAborted()
    total += chunk.byteLength
    if (total > maxBytes) throw new Error(`输入文件超过 ${maxBytes} 字节上限`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, total)
}

function safeMediaType(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(value)
    ? value : 'application/octet-stream'
}

function multipartBody(source, purpose, boundary, signal) {
  const encoder = new TextEncoder()
  const name = safeUploadName(source.name)
  const mediaType = safeMediaType(source.mediaType || MIME_BY_FORMAT[source.format])
  const prefix = encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\n${purpose}\r\n`
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mediaType}\r\n\r\n`,
  )
  const suffix = encoder.encode(`\r\n--${boundary}--\r\n`)
  const iterator = (async function* () {
    yield prefix
    yield* source.stream(signal)
    yield suffix
  })()
  return new ReadableStream({
    async pull(controller) {
      try {
        const next = await iterator.next()
        if (next.done === true) controller.close()
        else controller.enqueue(next.value)
      } catch (error) { controller.error(error) }
    },
    async cancel() { await iterator.return?.().catch(() => {}) },
  })
}

async function createClient({ resolveKey, fetchImpl = globalThis.fetch, outputDir, allowedInputDirs, attachments, trustedMarkdownHosts, createMediaBinding, rememberGrant }) {
  if (outputDir) await mkdir(outputDir, { recursive: true, mode: 0o700 })
  const inputRoots = await canonicalDirectories(configuredInputDirs({ allowedInputDirs, outputDir }))
  const trustedHosts = configuredTrustedHosts(trustedMarkdownHosts)
  const headers = async extra => {
    const key = await resolveKey()
    if (!key) throw new Error('云知声 API Key 未配置，请先在设置页保存 Key')
    return { authorization: `Bearer ${key}`, ...extra }
  }
  const fetchResponse = async (url, { method = 'GET', body, form, signal, timeoutMs = HTTP_TIMEOUT_MS, operation = '请求', auth = true } = {}) => {
    const deadline = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
    const init = { method, signal: combined, redirect: 'error', headers: auth ? await headers(form ? {} : { 'content-type': 'application/json' }) : {} }
    if (form) init.body = form
    else if (body !== undefined) init.body = JSON.stringify(body)
    return fetchImpl(url, init)
  }
  const json = async (url, options = {}) => {
    const response = await fetchResponse(url, options)
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`云知声${options.operation ?? '请求'}失败（HTTP ${response.status}）`)
    }
    return ensureApiSuccess(parseJsonBytes(await readLimited(response, MAX_JSON_BYTES, { signal: options.signal, operation: '云知声 JSON 响应' }), options.operation ?? '请求'), options.operation ?? '请求')
  }
  const upload = async (source, purpose, signal) => {
    if (!Number.isSafeInteger(source.size) || source.size <= 0 || source.size > MAX_INPUT_BYTES) throw new Error('输入文件超过 1GB 上限')
    const boundary = `dsh-${randomUUID()}`
    const deadline = AbortSignal.timeout(HTTP_TIMEOUT_MS)
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
    const body = multipartBody(source, purpose, boundary, combined)
    try {
      const response = await fetchImpl(UPLOAD_URL, {
        method: 'POST', body, duplex: 'half', redirect: 'error', signal: combined,
        headers: { ...await headers(), 'content-type': `multipart/form-data; boundary=${boundary}` },
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`云知声文件上传失败（HTTP ${response.status}）`)
      }
      return ensureApiSuccess(parseJsonBytes(await readLimited(response, MAX_JSON_BYTES, { signal: combined, operation: '云知声上传响应' }), '文件上传'), '文件上传')
    } catch (error) {
      await body.cancel().catch(() => {})
      throw error
    } finally { await source.close().catch(() => {}) }
  }
  const poll = async (getTask, taskId, signal) => {
    const deadline = Date.now() + POLL_TIMEOUT_MS
    let last = null
    for (;;) {
      signal?.throwIfAborted()
      last = ensureApiSuccess(await getTask(taskId, signal), '查询任务')
      const status = statusOf(last)
      if (SUCCESS.has(status)) return last
      if (FAILURE.has(status)) throw new Error(`任务失败（状态 ${status}）`)
      if (Date.now() >= deadline) throw new Error(`任务轮询超时，task_id=${taskId}，可稍后用同 id 查询`)
      await sleep(POLL_INTERVAL_MS, signal)
    }
  }
  return { json, upload, poll, fetchResponse, outputDir, inputRoots, attachments, trustedHosts, createMediaBinding, rememberGrant }
}

async function streamToOutput(response, handle, maxBytes, signal) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`下载音频失败（HTTP ${response.status}）`)
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('下载音频未返回数据流')
  let total = 0
  try {
    for (;;) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (!(value instanceof Uint8Array)) throw new Error('下载音频数据流形状异常')
      total += value.byteLength
      if (total > maxBytes) throw new Error(`下载音频超过 ${maxBytes} 字节上限`)
      await handle.writeFile(value)
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (total > maxBytes) throw error
    throw new Error('下载音频写入失败')
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  // 预留者只在这里关闭成功句柄；关闭后、返回成功前再查一次取消，
  // 避免调用方已取消却仍看到成功提交。失败回滚统一由 synthesize 负责。
  await handle.close()
  signal?.throwIfAborted()
  return total
}

// 去掉值为 undefined 的键：宿主对工具输出做 lossless-JSON 快照，`x: undefined` 会让整条结果作废。
const clean = value => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))

/**
 * 把**已落盘的同一份合成产物**存成会话附件并创建持久媒体绑定。
 *
 * - 只读本地刚写出的文件（流式，不整份读入内存），不再访问上游：合成只发生一次。
 * - `pcm` 没有文件头，浏览器不承诺直接播放，入库前包上 WAV 头（采样率取本次请求的值）并以
 *   `audio/wav` 保存；落盘的原始产物不变，旧字段 `file` / `bytes` 仍指向它。
 * - 合成已完成且已计费：附件或绑定任一环节失败都只回落为旧结果（只有文件路径），不让这次
 *   调用报失败；调用方取消时同样不追加附件。
 *
 * @returns {Promise<{ mediaId: string, mediaType: string, attachment: object }|null>}
 */
async function attachSynthesizedAudio(client, { target, bytes, format, sampleRate, sessionId, signal }) {
  if (typeof client.createMediaBinding !== 'function' || typeof client.attachments?.saveFileStream !== 'function') return null
  if (typeof sessionId !== 'string' || !sessionId) return null
  const pcm = format === 'pcm'
  const mediaType = pcm ? 'audio/wav' : MIME_BY_FORMAT[format]
  if (!mediaType) return null
  try {
    signal?.throwIfAborted()
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    let ref
    try {
      const stream = handle.createReadStream({ autoClose: false })
      const data = pcm
        ? (async function* () { yield wavHeader(bytes, sampleRate); yield* stream; })()
        : stream
      ref = await client.attachments.saveFileStream({ data, name: `unisound-tts-${randomUUID()}.${pcm ? 'wav' : format}`, signal })
    } finally { await handle.close().catch(() => {}) }
    const storedBytes = bytes + (pcm ? 44 : 0)
    if (!ref?.attachmentId || ref.bytes !== storedBytes) return null
    const attachment = clean({
      attachmentId: ref.attachmentId, bytes: ref.bytes, mediaType,
      ...(typeof ref.name === 'string' && ref.name ? { name: ref.name } : {}),
    })
    const { mediaId, token } = await client.createMediaBinding({ sessionId, modality: 'audio', mediaType, attachment })
    if (!mediaId) return null
    client.rememberGrant?.(mediaId, token, sessionId)
    return { mediaId, mediaType, attachment }
  } catch {
    return null
  }
}

/* ------------------------------ 工作流 ------------------------------ */

async function transcribe(client, args, signal, session) {
  const hasFile = typeof args.file_path === 'string' && args.file_path
  const hasAttachment = typeof args.attachment_id === 'string' && args.attachment_id
  const hasUrl = typeof args.file_url === 'string' && args.file_url
  if (Number(!!hasFile) + Number(!!hasAttachment) + Number(!!hasUrl) !== 1) throw new Error('file_path、attachment_id 与 file_url 必须三选一')
  let source
  let fileUrl = ''
  let format = args.format
  let fileId
  try {
    if (hasFile || hasAttachment) {
      source = await inputSource({ filePath: hasFile, attachmentId: hasAttachment, session, kind: 'file', roots: client.inputRoots, attachments: client.attachments, maxBytes: MAX_INPUT_BYTES, signal })
      source = await validatedSource(source, AUDIO_FORMATS, MAX_INPUT_BYTES, signal)
      if (format && format !== source.format) throw new Error('声明音频格式与文件内容不符')
      format ??= source.format
    } else {
      fileUrl = safeHttpUrl(args.file_url)
      if (!fileUrl) throw new Error('file_url 必须是合法的 HTTP(S) URL')
      format ??= extname(new URL(fileUrl).pathname).toLowerCase().replace(/^\./, '')
    }
    if (!AUDIO_FORMATS.has(format)) throw new Error(`不支持的音频格式 ${format}（支持 ${[...AUDIO_FORMATS].join('/')}）`)
    if (source) fileId = numericFileId(await client.upload(source, 'a2t_async_input', signal))
  } finally { await source?.close?.().catch(() => {}) }
  const payload = {
    model: 'u2-asr', format, sample_rate: args.sample_rate ?? 16000,
    enable_auto_lang: args.enable_auto_lang === true, enable_itn: args.enable_itn !== false,
    channel: args.channel ?? 1, enable_speaker: args.enable_speaker === true, word_info: args.word_info === true,
    ...(fileId !== undefined ? { file_id: fileId } : { file_url: fileUrl }),
    ...(args.language ? { language: args.language } : {}),
    ...(args.enable_speaker === true && args.speaker_num ? { speaker_num: args.speaker_num } : {}),
    ...(args.context ? { context: String(args.context).slice(0, 500) } : {}),
    ...(Array.isArray(args.hotwords) && args.hotwords.length ? { hotwords: args.hotwords.slice(0, 200).map(w => String(w).slice(0, 5)) } : {}),
  }
  // 宿主语音路径的现时授权复核：上传之后、创建可能计费的任务之前，闸可能已经关闭、凭据可能已经更换。
  await client.authorize?.()
  const created = ensureApiSuccess(await client.json(ASR_TASK_URL, { method: 'POST', body: payload, signal }), '创建转写任务')
  const taskId = taskIdOf(created)
  const final = await client.poll((id, s) => client.json(`${ASR_TASK_URL}/${encodeURIComponent(id)}`, { signal: s }), taskId, signal)
  const results = Array.isArray(final.results) ? final.results : []
  const text = results.map(item => String(item?.text ?? '').trim()).filter(Boolean).join(' ')
  const bounded = await boundedText(text, { outputDir: client.outputDir, name: 'asr', signal })
  return {
    task_id: taskId, status: statusOf(final), duration: final.duration ?? null,
    result_count: results.length, ...bounded,
    ...(args.word_info === true || args.enable_speaker === true ? { details: JSON.stringify(results).slice(0, MAX_JSON_RESULT) } : {}),
  }
}

async function listVoices(client, args, signal) {
  const queried = ensureApiSuccess(await client.json(VOICE_QUERY_URL, { method: 'POST', body: { voice_type: 'all' }, signal }), '查询音色')
  const pick = list => (Array.isArray(list) ? list : []).map(v => ({
    voice_id: String(v?.voice_id ?? ''), name: String(v?.name ?? v?.voice_name ?? ''),
    ...(v?.language ? { language: String(v.language) } : {}), ...(v?.gender ? { gender: String(v.gender) } : {}),
  })).filter(v => v.voice_id)
  return { system_voice: pick(queried.system_voice), voice_cloning: pick(queried.voice_cloning) }
}

async function synthesize(client, args, signal, session) {
  if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('text 不能为空')
  if (typeof args.voice_id !== 'string' || !args.voice_id) throw new Error('voice_id 不能为空（可先用 unisound_list_voices 查询）')
  const format = args.format ?? 'mp3'
  if (!['mp3', 'wav', 'pcm', 'opus'].includes(format)) throw new Error('不支持的输出音频格式')
  const queried = ensureApiSuccess(await client.json(VOICE_QUERY_URL, { method: 'POST', body: { voice_type: 'all' }, signal }), '查询音色')
  const system = (queried.system_voice ?? []).find(v => v?.voice_id === args.voice_id)
  const cloned = (queried.voice_cloning ?? []).find(v => v?.voice_id === args.voice_id)
  if (!system && !cloned) throw new Error(`voice_id ${args.voice_id} 不在可用音色中，先查询音色再选择`)
  const model = system ? 'u2-tts' : 'u2-tts-clone'
  const limit = model === 'u2-tts' ? 50_000 : 20_000
  if (args.text.length > limit) throw new Error(`文本超过 ${model} 的 ${limit} 字上限`)
  const payload = {
    model, text: args.text,
    voice_setting: {
      voice_id: args.voice_id, speed: args.speed ?? 50, volume: args.volume ?? 50,
      pitch: args.pitch ?? 50, bright: 50, language: args.language ?? 'zh',
      ...(args.emotion ? { emotion: args.emotion } : {}),
    },
    audio_setting: { audio_sample_rate: args.sample_rate ?? 32000, format, channel: 1 },
  }
  // 先独占预留输出目标，再创建可能计费的任务；无效/已存在路径不得先产生上游费用。
  const target = await outputFile(client.outputDir, args.output_path, `tts-${randomUUID()}.${format}`)
  let reserved
  let result
  let bytes = 0
  try { reserved = await open(target, 'wx', 0o600) }
  catch (error) {
    if (error?.code === 'EEXIST') throw new Error('输出文件已存在，拒绝覆盖')
    throw error
  }
  try {
    // 宿主语音路径的现时授权复核：音色查询之后、创建可能计费的任务之前，闸可能已经关闭、凭据可能已经更换。
    await client.authorize?.()
    const created = ensureApiSuccess(await client.json(SPEECH_TASK_URL, { method: 'POST', body: payload, signal }), '创建语音合成任务')
    const taskId = taskIdOf(created)
    const final = await client.poll((id, s) => client.json(`${SPEECH_TASK_URL}?task_id=${encodeURIComponent(id)}`, { signal: s }), taskId, signal)
    const fileId = fileIdOf({ file_id: final.file_id ?? created.file_id })
    const response = await client.fetchResponse(`${DOWNLOAD_URL}?file_id=${encodeURIComponent(fileId)}`, { signal, operation: '下载音频' })
    bytes = await streamToOutput(response, reserved, MAX_INPUT_BYTES, signal)
    result = { task_id: taskId, status: statusOf(final), voice_id: args.voice_id, model,
      usage_characters: created.usage_characters ?? null, file: target, bytes }
  } catch (error) {
    // 只有预留者回滚：先在句柄仍占位时删除路径，再关闭句柄，
    // 避免旧请求的第二次清理删掉同名重试刚创建的文件。
    await unlink(target).catch(() => {})
    await reserved.close().catch(() => {})
    throw error
  }
  // 同一份产物附件化并创建媒体绑定；放在回滚块之后 —— 绑定失败不回滚已成功落盘的音频，
  // 也不让一次已计费且成功的合成报失败，只回落为旧结果。
  const media = await attachSynthesizedAudio(client, {
    target, bytes, format, sampleRate: args.sample_rate ?? DEFAULT_TTS_SAMPLE_RATE, sessionId: session?.id, signal,
  })
  return media ? {
    ...result, media_id: media.mediaId, media_type: media.mediaType,
    attachment_id: media.attachment.attachmentId, attachment_bytes: media.attachment.bytes,
    ...(typeof media.attachment.name === 'string' && media.attachment.name ? { attachment_name: media.attachment.name } : {}),
  } : result
}

async function cloneVoice(client, args, signal, session) {
  if (typeof args.voice_id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(args.voice_id)) throw new Error('voice_id 需为 1–64 位字母/数字/下划线/连字符')
  const hasPromptPath = typeof args.prompt_audio_path === 'string' && args.prompt_audio_path
  const hasPromptAttachment = typeof args.prompt_attachment_id === 'string' && args.prompt_attachment_id
  if (Boolean(args.prompt_text) !== Boolean(hasPromptPath || hasPromptAttachment)) throw new Error('prompt_audio_path/prompt_attachment_id 与 prompt_text 必须成对提供')
  if (hasPromptPath && hasPromptAttachment) throw new Error('prompt_audio_path 与 prompt_attachment_id 必须二选一')
  const cloneSource = await inputSource({ filePath: args.audio_path, attachmentId: args.attachment_id, session, kind: 'file', roots: client.inputRoots, attachments: client.attachments, maxBytes: MAX_INPUT_BYTES, signal })
  let cloneFileId
  try {
    const checked = await validatedSource(cloneSource, AUDIO_FORMATS, MAX_INPUT_BYTES, signal)
    cloneFileId = numericFileId(await client.upload(checked, 'voice_clone', signal))
  } finally { await cloneSource.close?.().catch(() => {}) }
  let promptFileId
  if (hasPromptPath || hasPromptAttachment) {
    const promptSource = await inputSource({ filePath: hasPromptPath, attachmentId: hasPromptAttachment, session, kind: 'file', roots: client.inputRoots, attachments: client.attachments, maxBytes: MAX_INPUT_BYTES, signal })
    try {
      const checked = await validatedSource(promptSource, AUDIO_FORMATS, MAX_INPUT_BYTES, signal)
      promptFileId = numericFileId(await client.upload(checked, 'prompt_audio', signal))
    } finally { await promptSource.close?.().catch(() => {}) }
  }
  const payload = {
    file_id: cloneFileId, voice_id: args.voice_id, model: 'u2-tts-clone',
    ...(args.text ? { text: args.text } : {}),
    ...(promptFileId !== undefined ? { clone_prompt: { prompt_audio: promptFileId, prompt_text: args.prompt_text } } : {}),
  }
  const cloned = ensureApiSuccess(await client.json(VOICE_CLONE_URL, { method: 'POST', body: payload, signal }), '声音克隆')
  return { voice_id: args.voice_id, demo_audio_present: cloned.demo_audio !== undefined && cloned.demo_audio !== null,
    input_sensitive: cloned.input_sensitive ?? null }
}

async function parseDocument(client, args, signal, session) {
  const source = await inputSource({ filePath: args.file_path, attachmentId: args.attachment_id, session, kind: 'file', roots: client.inputRoots, attachments: client.attachments, maxBytes: MAX_INPUT_BYTES, signal })
  let fileId
  try {
    const checked = await validatedSource(source, new Set(['jpg', 'png', 'pdf', 'txt']), MAX_INPUT_BYTES, signal)
    fileId = fileIdOf(await client.upload(checked, 'ocr_async_input', signal))
  } finally { await source.close?.().catch(() => {}) }
  const payload = { file_id: fileId, model: 'u2-ocr',
    ...(args.start_page ? { start_page_id: args.start_page } : {}),
    ...(args.end_page ? { end_page_id: args.end_page } : {}) }
  const created = ensureApiSuccess(await client.json(PARSER_TASK_URL, { method: 'POST', body: payload, signal }), '创建文档解析任务')
  const taskId = taskIdOf(created)
  const final = await client.poll((id, s) => client.json(`${PARSER_TASK_URL}/${encodeURIComponent(id)}`, { signal: s }), taskId, signal)
  let markdown = ''
  if (final.md_file_id !== undefined && final.md_file_id !== null && String(final.md_file_id) !== '') {
    const mdFileId = fileIdOf({ file_id: final.md_file_id })
    const response = await client.fetchResponse(`${DOWNLOAD_URL}?file_id=${encodeURIComponent(mdFileId)}`, { signal, operation: '下载 Markdown' })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`下载 Markdown 失败（HTTP ${response.status}）`)
    }
    markdown = (await readLimited(response, MAX_MARKDOWN_BYTES, { signal, operation: 'Markdown 响应' })).toString('utf8')
  } else if (typeof final.md_file_url === 'string' && final.md_file_url) {
    const trusted = trustedMarkdownUrl(final.md_file_url, client.trustedHosts)
    if (!trusted) throw new Error('Markdown 下载来源不受信任，已拒绝访问')
    const response = await client.fetchResponse(trusted, { signal, operation: '下载 Markdown', auth: false })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`下载 Markdown 失败（HTTP ${response.status}）`)
    }
    markdown = (await readLimited(response, MAX_MARKDOWN_BYTES, { signal, operation: 'Markdown 响应' })).toString('utf8')
  }
  const bounded = await boundedText(markdown, { outputDir: client.outputDir, name: 'ocr', signal })
  return { task_id: taskId, status: statusOf(final), num_pages: final.data_info?.num_pages ?? null, ...bounded }
}

let medicalClassifyPrompt = null
async function loadMedicalClassifyPrompt() {
  if (medicalClassifyPrompt === null) {
    medicalClassifyPrompt = await readFile(fileURLToPath(new URL('./unisound-tools-prompts/medical-classify.txt', import.meta.url)), 'utf8')
  }
  return medicalClassifyPrompt
}

async function extractImage(client, args, signal, session) {
  const taskType = args.task_type ?? 'general_classify'
  if (!['general_classify', 'general_extract', 'medical_classify', 'medical_extract'].includes(taskType)) throw new Error('不支持的图片任务类型')
  const medical = taskType.startsWith('medical_')
  const model = medical ? 'u2-ocr-med' : 'u2-ocr'
  let prompt
  if (taskType === 'general_classify') {
    prompt = '你是一名专业的文档/卡证识别专家。根据传入图片的外观及内容判断这是什么文档，即文档的类别，直接给出分类结果。'
  } else if (taskType === 'medical_classify') {
    prompt = await loadMedicalClassifyPrompt()
  } else {
    if (typeof args.schema !== 'string' || !args.schema.trim()) throw new Error('抽取任务需要 schema（JSON 字符串）')
    let normalized
    try { normalized = JSON.stringify(JSON.parse(args.schema)) } catch { throw new Error('schema 必须是合法 JSON') }
    prompt = `请提取图片中信息，schema如下：${normalized}`
  }
  const source = await inputSource({ filePath: args.image_path, attachmentId: args.attachment_id, session, kind: 'image', roots: client.inputRoots, attachments: client.attachments, maxBytes: MAX_EXTRACT_IMAGE_BYTES, signal })
  let bytes
  try {
    const checked = await validatedSource(source, new Set(['jpg', 'png', 'bmp']), MAX_EXTRACT_IMAGE_BYTES, signal)
    bytes = await collectSource(checked, MAX_EXTRACT_IMAGE_BYTES, signal)
  } finally { await source.close?.().catch(() => {}) }
  const mime = MIME_BY_FORMAT[sniffFormat(bytes, source.name)] ?? MIME_BY_FORMAT[formatFromName(source.name)]
  if (!mime || !['image/jpeg', 'image/png', 'image/bmp'].includes(mime)) throw new Error('图片格式须为 JPG、JPEG、PNG 或 BMP')
  const form = new FormData()
  form.set('model', model)
  form.set('type', 'image')
  form.set('file', `data:${mime};base64,${bytes.toString('base64')}`)
  form.set('prompt', prompt)
  const extracted = ensureApiSuccess(await client.json(EXTRACT_URL, { method: 'POST', form, signal, operation: '图片信息抽取' }), '图片信息抽取')
  const content = typeof extracted.content === 'string' ? extracted.content : JSON.stringify(extracted.content ?? extracted.data ?? null)
  return { task_type: taskType, model, content: content.slice(0, MAX_JSON_RESULT) }
}

/* ------------------------------ 工具定义 ------------------------------ */

const textOutput = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }],
}

// 持久媒体绑定的同源播放地址（设计 §10.2 的路由与参数名）。token 只出现在这里，
// 而 presentationMeta 不进入模型可见文本。
function mediaUrlOf(grant) {
  return `/api/unified-router/media/file?sessionId=${encodeURIComponent(grant.sessionId)}&mediaId=${encodeURIComponent(grant.mediaId)}&token=${encodeURIComponent(grant.token)}`
}

/**
 * `unisound_synthesize` 的输出投影。返回值仍是旧的扁平对象（附加 media_* / attachment_* 字段）；
 * presentationMeta 与 `audio_generate` 的媒体卡同形（provider / model / state / mediaId / mediaType /
 * usage / attachment / mediaUrl），客户端可用同一张音频卡渲染。
 */
function synthesizeOutput(grants) {
  return {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => [
      { type: 'text', text: JSON.stringify(value, null, 1) },
      // 产物同时是对话附件（文件内容块），宿主可直接下载。
      ...(value?.media_id ? [{ type: 'file', attachment: clean({ attachmentId: value.attachment_id, name: value.attachment_name, bytes: value.attachment_bytes }) }] : []),
    ],
    presentationMeta: (_args, value) => {
      // 宿主把投影结果按 lossless JSON 校验：没有媒体时给空对象，不能给 undefined。
      if (typeof value?.media_id !== 'string' || !value.media_id) return {}
      const grant = grants.get(value.media_id)
      return clean({
        provider: 'unisound', model: value.model, state: 'done',
        mediaId: value.media_id, mediaType: value.media_type,
        usage: Number.isFinite(value.usage_characters) ? { characters: value.usage_characters } : undefined,
        attachment: clean({
          attachmentId: value.attachment_id, name: value.attachment_name, bytes: value.attachment_bytes, mediaType: value.media_type,
        }),
        mediaUrl: grant ? mediaUrlOf({ ...grant, mediaId: value.media_id }) : undefined,
      })
    },
  }
}

export function unisoundToolSpecs() {
  return [
    {
      name: 'unisound_transcribe',
      description: '云知声 U2-ASR 语音转写：当前对话文件附件、批准目录本地音频或公网音频 URL → 带标点文本。支持多语种/方言、说话人分离、热词。异步任务自动轮询到完成；超长转写落盘并返回文件路径。',
      parameters: {
        file_path: { type: 'string', description: '批准目录内的本地音频绝对路径（与 attachment_id/file_url 三选一）。格式 mp3/opus/wav/amr/m4a/ogg，≤1GB' },
        attachment_id: { type: 'string', description: '当前对话文件附件的 sha256 句柄（与 file_path/file_url 三选一）' },
        file_url: { type: 'string', description: '公网 HTTP(S) 音频 URL（与 file_path/attachment_id 三选一）' },
        format: { type: 'string', enum: [...AUDIO_FORMATS], description: '音频格式；缺省从文件头/扩展名推断' },
        language: { type: 'string', enum: ASR_LANGUAGES, description: '指定语种；缺省中文' },
        enable_auto_lang: { type: 'boolean', description: '自动语种识别' },
        enable_speaker: { type: 'boolean', description: '说话人分离' },
        speaker_num: { type: 'integer', description: '说话人数量（须开启 enable_speaker）' },
        word_info: { type: 'boolean', description: '返回词级时间戳' },
        context: { type: 'string', description: '场景上下文（≤500 字），提升专有名词识别' },
        hotwords: { type: 'array', items: { type: 'string' }, description: '热词（≤200 个，每个 ≤5 字）' },
        sample_rate: { type: 'integer', description: '采样率，默认 16000' },
      },
      run: transcribe,
    },
    {
      name: 'unisound_list_voices',
      description: '查询云知声可用音色：系统音色与已克隆音色（voice_id 供 unisound_synthesize 使用）。',
      parameters: {},
      run: listVoices,
    },
    {
      name: 'unisound_synthesize',
      description: '云知声 U2-TTS 语音合成：文本 → 音频文件（u2-tts ≤5 万字；克隆音色 ≤2 万字）。voice_id 先用 unisound_list_voices 查询。音频只落 outputDir，0600 且禁止覆盖，返回文件路径；同一份产物同时保存为对话附件（media_id 可在会话内播放）。',
      output: synthesizeOutput,
      parameters: {
        text: { type: 'string', required: true, description: '待合成文本' },
        voice_id: { type: 'string', required: true, description: '音色 ID（系统或已克隆）' },
        output_path: { type: 'string', description: '可选：outputDir 内的文件名或同目录绝对路径；禁止越界与覆盖' },
        format: { type: 'string', enum: ['mp3', 'wav', 'pcm', 'opus'], description: '输出格式，默认 mp3' },
        speed: { type: 'integer', description: '语速 0–100，默认 50' },
        volume: { type: 'integer', description: '音量 0–100，默认 50' },
        pitch: { type: 'integer', description: '语调 0–100，默认 50' },
        emotion: { type: 'string', description: '情感（如 happy/sad/neutral，按音色支持）' },
        language: { type: 'string', description: '语言，默认 zh' },
        sample_rate: { type: 'integer', description: '采样率，默认 32000' },
      },
      run: synthesize,
    },
    {
      name: 'unisound_clone_voice',
      description: '云知声声音克隆：上传当前对话附件或批准目录内的参考音频（WAV）创建自定义 voice_id，之后可在 unisound_synthesize 使用。可选风格音频+对应文本增强克隆效果。',
      parameters: {
        audio_path: { type: 'string', description: '批准目录内的参考音频绝对路径（与 attachment_id 二选一）' },
        attachment_id: { type: 'string', description: '当前对话文件附件的 sha256 句柄（与 audio_path 二选一）' },
        voice_id: { type: 'string', required: true, description: '自定义音色 ID（1–64 位字母/数字/下划线/连字符）' },
        prompt_audio_path: { type: 'string', description: '批准目录内的风格音频绝对路径（与 prompt_attachment_id 二选一）' },
        prompt_attachment_id: { type: 'string', description: '当前对话风格音频附件句柄（与 prompt_audio_path 二选一）' },
        prompt_text: { type: 'string', description: '风格音频对应文本（与风格音频二选一后成对提供）' },
        text: { type: 'string', description: '试听文本（可选）' },
      },
      run: cloneVoice,
    },
    {
      name: 'unisound_parse_document',
      description: '云知声 U2-OCR 文档解析：当前对话文件附件或批准目录内的 JPG/PNG/PDF/TXT → Markdown（版式还原、表格、手写）。异步任务自动轮询；超长 Markdown 落盘并返回文件路径。',
      parameters: {
        file_path: { type: 'string', description: '批准目录内的文档绝对路径（与 attachment_id 二选一）' },
        attachment_id: { type: 'string', description: '当前对话文件附件的 sha256 句柄（与 file_path 二选一）' },
        start_page: { type: 'integer', description: '起始页码（可选）' },
        end_page: { type: 'integer', description: '结束页码（可选）' },
      },
      run: parseDocument,
    },
    {
      name: 'unisound_extract_image',
      description: '云知声图片信息抽取与分类：当前对话图片附件或批准目录内图片；general_classify 通用文档分类；general_extract 按 JSON schema 结构化抽取；medical_classify / medical_extract 使用 U2-OCR-Med。',
      parameters: {
        image_path: { type: 'string', description: '批准目录内的图片绝对路径（与 attachment_id 二选一，JPG/JPEG/PNG/BMP，≤10 MB）' },
        attachment_id: { type: 'string', description: '当前对话图片附件的 sha256 句柄（与 image_path 二选一）' },
        task_type: { type: 'string', enum: ['general_classify', 'general_extract', 'medical_classify', 'medical_extract'], description: '任务类型，默认 general_classify' },
        schema: { type: 'string', description: '抽取任务的 schema JSON 字符串（*_extract 必填）' },
      },
      run: extractImage,
    },
  ]
}

// 注册全部工具；返回 dispose。tools 服务缺失（旧核心）时抛错由装配层兜底。
/**
 * 解析媒体绑定函数：宿主注入的 `createMediaBinding` 优先；其次按 `mediaBindingsDir` 动态载入
 * `./media-bindings.js`；两者都没有（或模块缺席）时为 null —— 工具保持旧行为，只返回文件路径。
 */
async function resolveMediaBinding({ createMediaBinding, mediaBindingsDir }) {
  if (typeof createMediaBinding === 'function') return createMediaBinding
  if (typeof mediaBindingsDir !== 'string' || !mediaBindingsDir) return null
  try {
    const module = await import('./media-bindings.js')
    return typeof module.createMediaBindings === 'function' ? module.createMediaBindings({ dir: mediaBindingsDir }).create : null
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return null
    throw error
  }
}

export async function registerUnisoundTools({ tools, resolveKey, fetchImpl, outputDir, allowedInputDirs, attachments, trustedMarkdownHosts, defineTool, createMediaBinding, mediaBindingsDir }) {
  // capability token 的原文只在进程内按 mediaId 暂存，供 presentationMeta 生成播放地址；
  // 绑定记录本身只存 hash（media-bindings 负责）。
  const grants = new Map()
  const client = await createClient({
    resolveKey, fetchImpl, outputDir, allowedInputDirs, attachments, trustedMarkdownHosts,
    createMediaBinding: await resolveMediaBinding({ createMediaBinding, mediaBindingsDir }),
    rememberGrant: (mediaId, token, sessionId) => { if (mediaId && token && sessionId) grants.set(mediaId, { token, sessionId }) },
  })
  const disposers = []
  try {
    for (const spec of unisoundToolSpecs()) {
      const output = typeof spec.output === 'function' ? spec.output(grants) : textOutput
      const definition = defineTool({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        output,
        timeoutMs: POLL_TIMEOUT_MS + HTTP_TIMEOUT_MS,
        execute: (args, exec) => spec.run(client, args, exec.signal, exec.agent?.session),
      })
      disposers.push(tools.register(definition))
    }
  } catch (error) {
    for (const dispose of disposers) { try { dispose() } catch {} }
    throw error
  }
  return () => { for (const dispose of disposers) { try { dispose() } catch {} } }
}

export { registerUnisoundTools as registerTools }

/* ------------------------- 宿主语音 provider（设计 §12） ------------------------- */

/** 宿主语言提示 → 语音识别参数：`auto`（或空）交给上游自动识别；其余必须是上游支持的语言代码。 */
function speechLanguageArgs(language) {
  const text = typeof language === 'string' ? language.trim() : ''
  if (!text || text === 'auto') return { enable_auto_lang: true }
  if (ASR_LANGUAGES.includes(text)) return { language: text }
  // 宿主可能给 `zh` / `en` 这类短码：只在能唯一对应到一种上游语言时采用。
  const base = text.toLowerCase().split(/[-_]/)[0]
  const matches = ASR_LANGUAGES.filter(code => code.toLowerCase().split('-')[0] === base)
  if (matches.length === 1) return { language: matches[0] }
  throw new Error(`不支持的识别语言：${text.slice(0, 32)}`)
}

/**
 * 构造云知声的媒体 provider entry，供宿主「朗读」与「语音输入」使用。
 *
 * 复用上面同一套工作流（同一个 client、同一段 `synthesize` / `transcribe` / `listVoices`），不另写协议：
 * - 朗读：以 `pcm` 输出走一次现有合成流程，把落盘产物**流式**读出后删除临时文件；合成只发生一次。
 * - 语音输入：把宿主给的 WAV 字节写进临时目录（已在批准输入目录内），复用现有转写流程后删除。
 * - 音色表经现有 `listVoices` 向上游查询。**只在授权有效时查询**（宿主要求非空音色表，且第一个是默认音色）：
 *   注册时查一次；查询失败或音色表为空时，后续每次鉴权解析（宿主 roster 刷新会先解析鉴权）都会在
 *   退避期之后重试，不会把空表永久缓存。查询成功后沿用缓存，不重复请求。
 *
 * entry 只有 `modalities.audio` 与 `speech`，不提供通用 audio 分支：云知声的音频仍由旧六工具调用。
 * 宿主语音复用的是旧六工具的能力，所以开关是两重的（设计 §12.3）：语音能力的全局硬闸 × 渠道许可
 * （由注入的 `isEnabled` 计算）**并且**旧工具开关 `isToolsEnabled()` 打开；任一未开都不进入宿主 roster，
 * 也不发任何上游请求。
 *
 * @param {{ resolveContexts: Function, isEnabled: Function, isToolsEnabled?: Function, fetchImpl?: Function,
 *   outputDir?: string, allowedInputDirs?: string[], attachments?: object, now?: Function }} options
 *   管理器经 `spec.media.register` 注入；`now` 仅供测试注入时钟。
 */
export async function createUnisoundSpeechProvider({ resolveContexts, isEnabled, isToolsEnabled, fetchImpl = globalThis.fetch, outputDir, allowedInputDirs, attachments, now = Date.now } = {}) {
  if (typeof resolveContexts !== 'function' || typeof isEnabled !== 'function') throw new Error('云知声媒体提供方声明无效')
  // 旧工具开关未注入时按关闭处理：拿不到开关状态就不注册宿主语音，宁可少一项能力。
  const legacyToolsEnabled = () => typeof isToolsEnabled === 'function' && isToolsEnabled() === true
  const authorized = () => legacyToolsEnabled() && isEnabled('audio') === true
  // 临时产物目录：优先用管理器给的 outputDir（本身就在批准输入目录内）；缺省时落到系统临时目录下的固定子目录。
  const speechDir = typeof outputDir === 'string' && outputDir ? outputDir : join(tmpdir(), 'dsh-unified-router-unisound-speech')
  // 闸可能在任何一次 await 之间关闭（鉴权解析、音色查询、上传之后）：所以不只在这里查一次，
  // 返回的 client 还带「现时授权」复核 —— 每个请求 / 上传发出前都再验一遍。
  //
  // 凭据同理，不能在闭包里固定成调用开始时那一份 Key：每次取 Key 都用注入的**原始** resolveContexts
  // 重新解析（不经过下面带音色查询的包装），并核对作用域与本次调用拿到的一致。换 Key 或作用域
  // 不符时拒绝 —— 不发请求、不创建任务，由调用方按新的凭据重试。
  const unauthorized = () => new Error('云知声宿主语音未启用')
  const currentKey = async expected => {
    if (!authorized()) throw unauthorized()
    const resolved = await resolveContexts()
    // 解析凭据期间闸可能已经关闭：返回 Key 之前立即再验一次，否则拿着 Key 的请求会直接出站。
    if (!authorized()) throw unauthorized()
    const current = Array.isArray(resolved) ? resolved[0] : null
    const same = !!current && typeof current.key === 'string' && !!current.key
      && typeof current.id === 'string' && !!current.id
      && typeof expected?.id === 'string' && !!expected.id
      && current.id === expected.id && current.key === expected.key
    if (!same) throw new Error('云知声凭据已变化，请重试')
    return current.key
  }
  const clientFor = async context => {
    if (!authorized()) throw unauthorized()
    // 创建 client 之前先确认凭据仍是本次调用的这一份。
    await currentKey(context)
    // 最终出站时刻的同步复核：前面的检查与真正的 fetch 之间都隔着 await，所以把检查包在
    // 注入的 fetchImpl 最外层 —— 不论调用路径如何变化，真正发出请求之前闸必须是开的。
    const gatedFetch = async (url, init) => {
      if (!authorized()) throw unauthorized()
      return fetchImpl(url, init)
    }
    const client = await createClient({ resolveKey: () => currentKey(context), fetchImpl: gatedFetch, outputDir: speechDir, allowedInputDirs, attachments })
    if (!authorized()) throw unauthorized()
    const guarded = operation => async (...args) => {
      if (!authorized()) throw unauthorized()
      return operation(...args)
    }
    return {
      ...client,
      json: guarded(client.json),
      upload: guarded(client.upload),
      fetchResponse: guarded(client.fetchResponse),
      // 工作流在创建可能计费的任务前显式调用（见 synthesize / transcribe）；旧工具路径没有这个钩子。
      authorize: () => currentKey(context),
    }
  }

  /* ------------------------------- 音色表 ------------------------------- */
  // 缓存的是最近一次**查询成功**的结果；查询失败保持原值（可能是空表），不写入「空表已定」的状态。
  let voices = []
  let voicesJob = null        // 在途查询（合并并发的重试）
  let voicesRetryAt = 0       // 上次失败后最早可重试的时刻
  const voiceIdsOf = queried => {
    const ids = []
    for (const voice of [...(queried?.system_voice ?? []), ...(queried?.voice_cloning ?? [])]) {
      if (typeof voice?.voice_id === 'string' && voice.voice_id && !ids.includes(voice.voice_id)) ids.push(voice.voice_id)
    }
    return ids
  }
  /**
   * 确保音色表可用。授权无效时不发请求；已有音色表时不发请求；否则发起一次有界查询
   * （单在途、失败后 SPEECH_VOICE_RETRY_MS 内不再重试）。
   * @param {Array|null} [contexts] 已解析的鉴权上下文（调用方若已解析则复用，不重复读凭据）。
   */
  const ensureVoices = async contexts => {
    if (!authorized() || voices.length) return voices
    if (voicesJob) return voicesJob
    if (now() < voicesRetryAt) return voices
    voicesJob = (async () => {
      try {
        const resolved = Array.isArray(contexts) ? contexts : await resolveContexts()
        const context = Array.isArray(resolved) ? resolved[0] : null
        // 解析鉴权期间闸可能已关闭：查询音色前再验一次。
        if (!authorized()) return voices
        if (typeof context?.key !== 'string' || !context.key) return voices
        const queried = await listVoices(await clientFor(context), {}, AbortSignal.timeout(SPEECH_VOICE_QUERY_TIMEOUT_MS))
        const next = voiceIdsOf(queried)
        // 只有拿到非空结果才替换：失败或空响应都保留上一次的表。
        if (next.length) voices = next
        else voicesRetryAt = now() + SPEECH_VOICE_RETRY_MS
        return voices
      } catch {
        voicesRetryAt = now() + SPEECH_VOICE_RETRY_MS
        return voices
      } finally { voicesJob = null }
    })()
    return voicesJob
  }
  // 注册时：授权有效才查询一次；闸关闭时不触碰上游。
  await ensureVoices()

  const synthesizeSpeech = async function* ({ text, voice }, context, signal) {
    const client = await clientFor(context)
    // 现有合成流程会先校验音色、文本长度，再创建可能计费的任务。
    const result = await synthesize(client, {
      text, voice_id: typeof voice === 'string' && voice ? voice : voices[0], format: 'pcm', sample_rate: DEFAULT_TTS_SAMPLE_RATE,
    }, signal)
    const stream = createReadStream(result.file)
    try {
      for await (const chunk of stream) {
        signal?.throwIfAborted()
        yield chunk
      }
    } finally {
      stream.destroy()
      await unlink(result.file).catch(() => {})
    }
  }

  const transcribeSpeech = async ({ audio, language }, context, signal) => {
    if (!(audio instanceof Uint8Array) || audio.byteLength === 0) throw new Error('没有可识别的音频数据。')
    if (audio.byteLength > MAX_SPEECH_INPUT_BYTES) throw new Error('音频数据超过大小上限。')
    const languageArgs = speechLanguageArgs(language)
    const client = await clientFor(context)
    // 临时文件写进 outputDir 的规范路径：它本身就在批准输入目录内，现有转写流程的路径校验据此放行。
    const { root } = await ensureOutputRoot(speechDir)
    const file = join(root, `unisound-asr-${randomUUID()}.wav`)
    await writeFile(file, audio, { mode: 0o600, flag: 'wx' })
    const started = Date.now()
    try {
      const result = await transcribe(client, { file_path: file, ...languageArgs }, signal)
      let text = result.text
      if (result.truncated && result.file) {
        try { text = await readFile(result.file, 'utf8') }
        finally { await unlink(result.file).catch(() => {}) }
      }
      return {
        // 超长转写在工具路径里落盘并返回截断预览；宿主要完整文本，这里把落盘的那份读回来。
        text,
        audioSeconds: Number.isFinite(result.duration) ? Math.max(0, result.duration) : 0,
        inferenceSeconds: Math.max(0, (Date.now() - started) / 1000),
      }
    } finally {
      await unlink(file).catch(() => {})
    }
  }

  return Object.freeze({
    id: 'unisound',
    title: '云知声',
    modalities: Object.freeze({ audio: true }),
    // 宿主 roster 每次刷新都会先解析鉴权：借这个时机为空表重试音色查询（授权有效时），失败不会永久缓存。
    resolveContexts: async () => {
      const contexts = await resolveContexts()
      await ensureVoices(contexts)
      return contexts
    },
    isEnabled: modality => authorized() && isEnabled(modality) === true,
    speech: Object.freeze({
      tts: Object.freeze({
        sampleRate: DEFAULT_TTS_SAMPLE_RATE,
        // 读取时给出当前缓存的一份快照（宿主在每次 roster 刷新时读取）。
        get voices() { return Object.freeze([...voices]) },
        // 克隆音色的文本上限是 2 万字（系统音色 5 万）；两种音色都可能被选中，取较小者。
        maxCharacters: 20_000,
        synthesize: synthesizeSpeech,
      }),
      asr: Object.freeze({ languages: Object.freeze([...ASR_LANGUAGES]), transcribe: transcribeSpeech }),
    }),
  })
}
