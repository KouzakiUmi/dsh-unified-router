// 媒体共享执行器 + 四个按模态收敛的工具：
//   audio_generate / audio_transcribe / video_generate / video_task_status
//
// 纪律（设计 §7 / §8 / §9，审查 P0/P1）：
// - 四工具常驻注册，执行时按注册表可用 provider 现算（全局硬闸 × 渠道许可已在 entry.isEnabled）。
// - 共享执行器只选 provider/model/context、校验参数与输入、调 request/submit/poll、
//   调 parseResponse/parseSubmission/parseTask（有界 JSON / 二进制 / SSE）、写任务/附件/结果。
//   **不含渠道名、渠道 URL 或渠道专属状态码分支。**
// - video_generate 用 rootCallId + sessionId 提交前预留 intent；同执行重入返回同一 mediaId；
//   远程回执先落盘再轮询；结果不明只查不重发；创建 POST 不自动重试。
// - video_task_status 只查询 / 恢复，绝不创建；从 exec.agent.session 取身份，缺席拒绝。
// - 所有 execute 转发 exec.signal；取消只停止本地等待。视频工具独占（不声明 isConcurrencySafe）。
// - 输出 canonical lossless JSON；可选字段缺席不写属性。token 只入 presentationMeta，不进模型文本。
// - 工具重名只让对应媒体能力注册失败并记安全诊断，不拖垮整个插件。
import { createHash } from 'node:crypto'
import { listUsableMediaProviders, pickMediaProvider } from './media-registry.js'
import { resolveMediaInput, videoInputPlan, assertInputForm, sniffMediaType } from './media-input.js'
import { downloadMedia, resolveAllowedHosts } from './media-download.js'
import { PHASES as VIDEO_PHASES } from './media-task-store.js'

export const AUDIO_GENERATE_TOOL = 'audio_generate'
export const AUDIO_TRANSCRIBE_TOOL = 'audio_transcribe'
export const VIDEO_GENERATE_TOOL = 'video_generate'
export const VIDEO_TASK_STATUS_TOOL = 'video_task_status'

const FORMAT_MIME = { mp3: 'audio/mpeg', wav: 'audio/wav', pcm: 'audio/wav', opus: 'audio/ogg' }
const EXT_BY_MIME = { 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'video/mp4': 'mp4' }
const MAX_AUDIO_RESPONSE = 64 * 1024 * 1024
const MAX_JSON_RESPONSE = 8 * 1024 * 1024
const MAX_ASR_INPUT = 64 * 1024 * 1024 // data URI 输入默认上限 64MiB（模型 maxBytes 可更小）；URL 输入不读本地
const AUDIO_TOOL_TIMEOUT_MS = 720_000 // 覆盖上游异步任务轮询 + 查询/上传/下载的完整预算
const DEFAULTS = { pollIntervalMs: 3000, foregroundMs: 90_000, taskTimeoutMs: 600_000, maxVideoBytes: 512 * 1024 * 1024 }
const sha256 = value => createHash('sha256').update(value).digest('hex')

// 去掉 undefined 字段（lossless JSON：值为 undefined 的属性会让整条结果作废）。
const clean = obj => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined))

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已取消'))
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(new Error('已取消')) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 执行器统一加鉴权与非凭据默认；规格不拼 Key / 不拼账号头。
 *
 * 两种鉴权上下文（由渠道的 `resolveContexts` 决定，规格只消费）：
 * - `context.key`：执行器加 `authorization: Bearer <key>`，经 `fetchImpl` 出站（API Key 渠道）。
 * - `context.fetch`：**账号绑定发送器**（订阅渠道）。执行器不注入任何凭据，账号身份由
 *   发送器内部绑定；出站仍是 `context.fetch(url, init)`，且 init **强制**带
 *   `redirect:'error'`、`credentials:'omit'`、`signal` —— 规格或发送器都不得放宽这三项。
 *   发送器须把收到的 init 原样交给底层 fetch。
 */
async function fetchWithAuth(fetchImpl, url, init, context, signal) {
  const headers = { ...(init?.headers ?? {}) }
  // 鉴权方式二选一：有账号绑定发送器就只走它（账号身份由发送器内部绑定）；Bearer 只属于
  // Key 分支 —— 即使上下文同时带了 key，发送器分支也不额外拼任何凭据（避免把 Key 混进账号请求）。
  const bound = typeof context?.fetch === 'function'
  const sender = bound ? context.fetch : fetchImpl
  if (!bound && typeof context?.key === 'string' && context.key) headers.authorization = `Bearer ${context.key}`
  return sender(url, {
    method: init?.method ?? 'POST',
    headers,
    ...(init?.body !== undefined ? { body: init.body } : {}),
    redirect: 'error', credentials: 'omit', signal,
    ...(init?.duplex ? { duplex: init.duplex } : {}),
  })
}

async function readLimited(response, maxBytes, signal) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('上游未返回可读取的数据流')
  const chunks = []
  let total = 0
  try {
    for (;;) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (!(value instanceof Uint8Array)) throw new Error('上游数据流形状异常')
      total += value.byteLength
      if (total > maxBytes) throw new Error(`上游响应超过 ${maxBytes} 字节上限`)
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(() => {}); try { reader.releaseLock() } catch {} }
  return Buffer.concat(chunks, total)
}

/** SSE 拆帧：按空行分隔，聚合 event / data 行（执行器负责，规格只做语义解析）。 */
export function parseSseFrames(text) {
  const events = []
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue
    let event
    const data = []
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith(':')) continue
      const idx = line.indexOf(':')
      const field = idx < 0 ? line : line.slice(0, idx)
      let value = idx < 0 ? '' : line.slice(idx + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') event = value
      else if (field === 'data') data.push(value)
    }
    if (data.length || event) events.push({ ...(event ? { event } : {}), data: data.join('\n') })
  }
  return events
}

/** 按 responseType 有界读取并归一成规格 parseResponse 的入参。 */
async function readResponse(response, responseType, { maxBytes, signal }) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    const error = new Error(`上游请求失败（HTTP ${response.status}）`)
    error.status = response.status
    throw error
  }
  if (responseType === 'binary') {
    const bytes = await readLimited(response, maxBytes ?? MAX_AUDIO_RESPONSE, signal)
    const mediaType = sniffMediaType(bytes) || response.headers.get('content-type')?.split(';')[0].trim() || 'application/octet-stream'
    return { bytes, mediaType }
  }
  const text = (await readLimited(response, maxBytes ?? MAX_JSON_RESPONSE, signal)).toString('utf8')
  if (responseType === 'sse') return { events: parseSseFrames(text) }
  try { return JSON.parse(text) } catch { throw new Error('上游响应不是有效 JSON') }
}

/** 裸 PCM s16le 包装 WAV 头（浏览器不承诺直接播放裸 PCM）。 */
export function wrapWav(pcm, sampleRate = 32000, channels = 1) {
  const data = Buffer.from(pcm)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8)
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22); header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * 2, 28); header.writeUInt16LE(channels * 2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

async function saveAudioBytes(attachments, bytes, mediaType, name, signal) {
  const ref = await attachments.saveFileStream({ data: (async function* () { yield bytes })(), name, signal })
  return { attachmentId: ref.attachmentId, name: ref.name ?? name, bytes: ref.bytes, mediaType }
}

/* ------------------------------ audio_generate ------------------------------ */

async function executeAudioGenerate(args, exec, deps) {
  const { attachments, fetchImpl, bindings } = deps
  const signal = exec.signal
  const sessionId = exec.agent?.session?.id
  if (!sessionId) throw new Error('会话身份缺失，无法生成语音。')
  const usable = await listUsableMediaProviders('audio', { operation: 'tts' })
  if (!usable.length) throw new Error('没有可用的语音渠道：请在设置页打开「语音能力」并配置渠道 Key。')
  const picked = pickMediaProvider(usable, args?.model)
  if (!picked) throw new Error(`语音模型无效。当前可用：${usable.map(u => `${u.entry.id}/${u.models[0].id}`).join('、')}`)
  const { entry, model, context } = picked
  const spec = entry.audio?.tts
  if (typeof spec?.execute !== 'function' && (!spec?.request || !spec?.parseResponse)) throw new Error('该渠道未声明语音合成能力。')
  const text = typeof args?.text === 'string' ? args.text.trim() : ''
  if (!text) throw new Error('text 不能为空。')
  const maxChars = Number.isSafeInteger(model.maxCharacters) ? model.maxCharacters : 50_000
  if (text.length > maxChars) throw new Error(`文本超过 ${maxChars} 字上限。`)
  const format = args?.format ?? (Array.isArray(model.formats) ? model.formats[0] : 'mp3')
  if (!['mp3', 'wav', 'pcm', 'opus'].includes(format)) throw new Error('不支持的音频格式（mp3/wav/pcm/opus）。')
  // 格式范围由模型行声明（P1 渠道不含 pcm）；越界本地拒绝，不夹边界、不创建计费请求。
  if (Array.isArray(model.formats) && model.formats.length && !model.formats.includes(format)) {
    throw new Error(`模型 ${model.id} 不支持 ${format} 格式（支持 ${model.formats.join('/')}）。`)
  }
  const params = clean({ text, voice: args?.voice, format, speed: args?.speed, volume: args?.volume, pitch: args?.pitch,
    emotion: args?.emotion, language: args?.language, sample_rate: args?.sample_rate })
  // 新请求前复核闸门与凭据身份（选择后到提交前开关/Key 可能已变）。
  if (entry.isEnabled('audio') !== true) throw new Error('语音能力未启用：请在设置页打开「语音能力」并允许该渠道。')
  const live = await resolveLiveContext(entry, context.id)
  if (!live) throw new Error('渠道凭据已变化，请重试。')
  // 最终异步解析之后再复核一次闸门，关闭 resolveContexts 期间关闸的竞态。
  if (entry.isEnabled('audio') !== true) throw new Error('语音能力未启用：请在设置页打开「语音能力」并允许该渠道。')
  if (typeof spec.execute === 'function') {
    const result = await spec.execute({
      args, params, model, context: live, entry,
      session: exec.agent?.session, sessionId, signal, deps,
    })
    return clean({ provider: entry.id, model: model.id, operation: 'generate', ...result })
  }
  const { url, init } = spec.request({ ...params, model }, live, {})
  const response = await fetchWithAuth(fetchImpl, url, init, live, signal)
  const parsed = await readResponse(response, spec.responseType ?? 'json', { maxBytes: spec.maxResponseBytes ?? MAX_AUDIO_RESPONSE, signal })
  const result = await spec.parseResponse(parsed, live)
  // 完整音频字节已经收到：取消只能停止等待，不能把已计费产物丢弃在落盘前。
  let audio
  if (result?.bytes instanceof Uint8Array && result.bytes.byteLength) {
    let bytes = Buffer.from(result.bytes)
    let mediaType = result.mediaType || sniffMediaType(bytes) || FORMAT_MIME[format]
    if (format === 'pcm' || mediaType === 'audio/pcm' || mediaType === 'application/octet-stream') {
      const rate = Number.isSafeInteger(args?.sample_rate) ? args.sample_rate : (Array.isArray(model.sampleRates) ? model.sampleRates[0] : 32000)
      bytes = wrapWav(bytes, rate); mediaType = 'audio/wav'
    }
    audio = await saveAudioBytes(attachments, bytes, mediaType, `${entry.id}-audio.${EXT_BY_MIME[mediaType] ?? 'bin'}`, undefined)
  } else if (typeof result?.url === 'string' && result.url) {
    // 合成已经完成并可能计费：用户取消只停止等待，不放弃取回已购买的产物；插件卸载仍需中止。
    const dl = await downloadMedia({ url: result.url, allowedHosts: spec.download?.allowedHosts, maxBytes: spec.download?.maxBytes,
      validate: spec.download?.validate ?? null, signal: deps.lifetimeSignal, fetchImpl, attachments,
      name: `${entry.id}-audio.${EXT_BY_MIME[FORMAT_MIME[format]] ?? format ?? 'mp3'}`, env: deps.env })
    audio = { attachmentId: dl.attachmentId, name: dl.name, bytes: dl.bytes, mediaType: dl.mediaType }
  } else throw new Error('语音渠道未返回音频数据。')
  const { mediaId, token } = await bindings.create({ sessionId, modality: 'audio', mediaType: audio.mediaType, attachment: audio })
  deps.rememberToken?.(mediaId, token, sessionId)
  const usage = result.usage && typeof result.usage === 'object' ? clean({ characters: result.usage.characters, credits: result.usage.credits }) : undefined
  return clean({
    provider: entry.id, model: model.id, operation: 'generate', mediaId,
    audio: clean({ attachmentId: audio.attachmentId, name: audio.name, bytes: audio.bytes, mediaType: audio.mediaType, durationMs: result.durationMs }),
    usage: usage && Object.keys(usage).length ? usage : undefined,
  })
}

/* ------------------------------ audio_transcribe ------------------------------ */

async function executeAudioTranscribe(args, exec, deps) {
  const { attachments, fetchImpl, allowedInputDirs } = deps
  const signal = exec.signal
  const session = exec.agent?.session
  const usable = await listUsableMediaProviders('audio', { operation: 'asr' })
  if (!usable.length) throw new Error('没有可用的转写渠道：请在设置页打开「语音能力」并配置渠道 Key。')
  const picked = pickMediaProvider(usable, args?.model)
  if (!picked) throw new Error(`转写模型无效。当前可用：${usable.map(u => `${u.entry.id}/${u.models[0].id}`).join('、')}`)
  const { entry, model, context } = picked
  const spec = entry.audio?.asr
  if (typeof spec?.execute !== 'function' && (!spec?.request || !spec?.parseResponse)) throw new Error('该渠道未声明语音转写能力。')
  if (typeof spec.execute === 'function') {
    if (entry.isEnabled('audio') !== true) throw new Error('语音能力未启用：请在设置页打开「语音能力」并允许该渠道。')
    const live = await resolveLiveContext(entry, context.id)
    if (!live) throw new Error('渠道凭据已变化，请重试。')
    if (entry.isEnabled('audio') !== true) throw new Error('语音能力未启用：请在设置页打开「语音能力」并允许该渠道。')
    const result = await spec.execute({
      args, model, context: live, entry,
      session, sessionId: session?.id, signal, deps,
    })
    return clean({ provider: entry.id, model: model.id, operation: 'transcribe', ...result })
  }
  // data URI 读取前按模型 maxBytes 限长（默认 64MiB，模型可更小）；URL 输入不读本地字节。
  const input = await resolveMediaInput({ attachmentId: args?.attachment_id, filePath: args?.file_path, fileUrl: args?.file_url,
    session, attachments, kind: 'file', maxBytes: model.maxBytes ?? MAX_ASR_INPUT, allowedInputDirs, signal })
  if (model.inputTypes?.audio) assertInputForm(model, 'audio', input.form)
  let inputs
  if (input.form === 'url') inputs = { url: input.value }
  else {
    // 格式嗅探与白名单由 provider 的 audioInputOf 统一处理；共享层不再用粗 MIME 表预过滤。
    inputs = clean({ data: input.value, mediaType: input.mediaType, bytes: input.size, name: input.name })
  }
  // 读完输入后、发请求前复核闸门与凭据身份（读输入期间开关/Key 可能已变；恢复不受限）。
  if (entry.isEnabled('audio') !== true) throw new Error('语音能力未启用：请在设置页打开「语音能力」并允许该渠道。')
  const live = await resolveLiveContext(entry, context.id)
  if (!live) throw new Error('渠道凭据已变化，请重试。')
  // 最终异步解析之后再复核一次闸门，关闭 resolveContexts 期间关闸的竞态。
  if (entry.isEnabled('audio') !== true) throw new Error('语音能力未启用：请在设置页打开「语音能力」并允许该渠道。')
  const params = clean({ language: args?.language, enable_speaker: args?.enable_speaker, word_info: args?.word_info,
    hotwords: Array.isArray(args?.hotwords) ? args.hotwords.slice(0, 200) : undefined })
  const { url, init } = spec.request({ ...params, model }, live, inputs)
  const response = await fetchWithAuth(fetchImpl, url, init, live, signal)
  const parsed = await readResponse(response, spec.responseType ?? 'json', { maxBytes: spec.maxResponseBytes ?? MAX_JSON_RESPONSE, signal })
  const result = await spec.parseResponse(parsed, live)
  if (typeof result?.text !== 'string') throw new Error('转写渠道未返回文本。')
  const usage = result.usage && typeof result.usage === 'object' ? clean({ credits: result.usage.credits }) : undefined
  return clean({
    provider: entry.id, model: model.id, operation: 'transcribe', text: result.text,
    durationSeconds: result.durationSeconds, details: result.details,
    usage: usage && Object.keys(usage).length ? usage : undefined,
  })
}

/* ------------------------------ video helpers ------------------------------ */

async function resolveLiveContext(entry, credentialScope) {
  const contexts = await entry.resolveContexts()
  return (Array.isArray(contexts) ? contexts : []).find(ctx => ctx?.id === credentialScope) ?? null
}

function videoTiming(entry) {
  const v = entry.video ?? {}
  return {
    intervalMs: Number.isSafeInteger(v.pollIntervalMs) && v.pollIntervalMs > 0 ? v.pollIntervalMs : DEFAULTS.pollIntervalMs,
    foregroundMs: Number.isSafeInteger(v.foregroundMs) && v.foregroundMs > 0 ? v.foregroundMs : DEFAULTS.foregroundMs,
    taskTimeoutMs: Number.isSafeInteger(v.taskTimeoutMs) && v.taskTimeoutMs > 0 ? v.taskTimeoutMs : DEFAULTS.taskTimeoutMs,
  }
}

/** 把远程 parseTask 状态映射成本地状态机动作。 */
function remoteToLocal(status) {
  switch (status) {
    case 'pending': return { state: 'pending' }
    case 'running': return { state: 'running' }
    case 'succeeded': return { state: 'downloading' }
    case 'failed': return { state: 'failed' }
    case 'canceled': return { state: 'canceled' }
    case 'expired': return { state: 'task-expired' }
    default: return null // unknown：继续有界查询
  }
}

async function pollOnce(entry, task, context, signal, fetchImpl) {
  const { url, init } = entry.video.poll(task.remoteTaskId, context)
  const response = await fetchWithAuth(fetchImpl, url, { method: 'GET', ...init }, context, signal)
  const parsed = await readResponse(response, entry.video.responseType ?? 'json', { maxBytes: MAX_JSON_RESPONSE, signal })
  return entry.video.parseTask(parsed)
}

async function downloadAndBind(entry, task, downloadUrl, context, signal, deps) {
  const { attachments, fetchImpl, bindings, taskStore } = deps
  const spec = entry.video
  const resolved = typeof spec.resolveDownloadUrl === 'function' ? spec.resolveDownloadUrl(downloadUrl, context) : downloadUrl
  const dl = await downloadMedia({ url: resolved, allowedHosts: spec.download?.allowedHosts, maxBytes: spec.download?.maxBytes ?? DEFAULTS.maxVideoBytes,
    validate: spec.download?.validate ?? 'mp4', signal, fetchImpl, attachments, name: `${entry.id}-video.mp4`, env: deps.env })
  signal?.throwIfAborted()
  const attachment = { attachmentId: dl.attachmentId, name: dl.name, bytes: dl.bytes }
  const { mediaId, token } = await bindings.create({ sessionId: task.sessionId, modality: 'video', mediaType: dl.mediaType, attachment, mediaId: task.id })
  deps.rememberToken?.(mediaId, token, task.sessionId)
  const next = await taskStore.update(task.provider, task.credentialScope, task.id,
    { state: 'done', attachment, mediaType: dl.mediaType, usage: task.usage }, { expectedRevision: task.revision })
  return next
}

/**
 * 前台有界轮询 + 下载。超时返回当前状态（不丢 taskId）；取消只停本地等待；
 * 轮询网络错误 → interrupted(poll)；下载 URL 过期 → 重查原任务。创建 POST 不在此重发。
 */
async function runVideoForeground(entry, task, context, signal, deps, budgetMs) {
  const { taskStore, fetchImpl } = deps
  const timing = videoTiming(entry)
  const budget = Math.min(budgetMs ?? timing.foregroundMs, timing.foregroundMs)
  const deadline = Date.now() + budget
  // 实际超时 signal：前台 / 轮询 / 下载都在预算内强制中止，不只靠循环顶比较时钟。
  const timeoutSignal = AbortSignal.timeout(budget)
  const workSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  const MAX_EXPIRED_RETRIES = 3
  let expiredRetries = 0
  let current = task
  const interrupt = (phase, errorCode) => taskStore.update(current.provider, current.credentialScope, current.id,
    clean({ state: 'interrupted', phase, errorCode }), { expectedRevision: current.revision }).catch(() => current)
  for (;;) {
    if (signal?.aborted) return await interrupt('poll') // 取消只停本地等待，任务保留可恢复
    if (current.state === 'done' || current.state === 'failed' || current.state === 'canceled' || current.state === 'task-expired') return current
    if (Date.now() >= deadline || timeoutSignal.aborted) return current
    // 无 remoteTaskId 绝不轮询（避免 poll /video/undefined）；提交态须先经 recoverSubmitting 补回。
    if (!current.remoteTaskId) return authChangedTask(current)
    // 每轮重新解析上下文并精确比对作用域；换 Key → 合成 interrupted(auth-changed)，**不改 task**。
    const live = await resolveLiveContext(entry, current.credentialScope)
    if (!live) return authChangedTask(current)
    let result
    try {
      result = await pollOnce(entry, current, live, workSignal, fetchImpl)
    } catch (error) {
      if (signal?.aborted) return await interrupt('poll')
      if (timeoutSignal.aborted) return current // 前台预算耗尽，返回当前状态（不丢 taskId）
      if (error?.status === 429) { await sleep(timing.intervalMs, workSignal).catch(() => {}); continue }
      return await interrupt('poll', 'poll-network') // 轮询网络错误可恢复同一任务，不重提创建
    }
    const action = remoteToLocal(result?.status)
    if (result?.usage) current = { ...current, usage: result.usage }
    if (!action) { await sleep(timing.intervalMs, workSignal).catch(() => {}); continue } // unknown
    if (action.state === 'downloading') {
      const url = result.downloadUrl
      if (typeof url !== 'string' || !url) {
        // 上游已成功但地址无效（任务已计费）：按下载中断处理，可经 video_task_status 重查，不记 failed。
        return await interrupt('download', result.error?.code ?? 'missing-download-url')
      }
      current = await taskStore.update(current.provider, current.credentialScope, current.id,
        // 不带 usage / expiresAt 的回执保留已落盘的值：上游只在首次 completed 时回执 usage，而任务存储
        // 按 `{ ...current, ...patch }` 合并，显式的 undefined 会把已落盘的回执抹掉。
        clean({ state: 'downloading', usage: result.usage, expiresAt: result.expiresAt }), { expectedRevision: current.revision })
      try {
        return await downloadAndBind(entry, current, url, live, workSignal, deps)
      } catch (error) {
        if (signal?.aborted) return await interrupt('download')
        if (timeoutSignal.aborted) return current
        // 签名 URL 过期（403/410）只重查原任务，带退避与次数上限，不自动重新生成。
        if (error?.status === 403 || error?.status === 410 || error?.code === 'download-expired') {
          expiredRetries += 1
          if (expiredRetries > MAX_EXPIRED_RETRIES) return await interrupt('download', 'download-expired')
          await sleep(timing.intervalMs * expiredRetries, workSignal).catch(() => {})
          current = await taskStore.update(current.provider, current.credentialScope, current.id,
            { state: 'running' }, { expectedRevision: current.revision }).catch(() => current)
          continue
        }
        return await interrupt('download', 'download-network')
      }
    }
    current = await taskStore.update(current.provider, current.credentialScope, current.id,
      clean({ state: action.state, usage: result.usage, expiresAt: result.expiresAt, errorCode: result.error?.code }),
      { expectedRevision: current.revision })
    if (action.state === 'failed' || action.state === 'canceled' || action.state === 'task-expired') return current
    await sleep(timing.intervalMs, workSignal).catch(() => {})
  }
}

/** submitting 意图恢复：先认 intent.remoteTaskId 补回 pending，再幂等键反查，否则 submission-unknown（绝不重发）。 */
async function recoverSubmitting(entry, task, intent, signal, deps) {
  const { taskStore, intentStore, fetchImpl } = deps
  // ⚠️ 审查 P0-2：崩溃可能发生在「回执已落 intent、task 尚未更新」之间。
  // 必须先检查 intent.remoteTaskId（或 task 自带的）补回 task pending，绝不忽略它直接 markUnknown。
  const knownRemoteId = intent?.remoteTaskId || task.remoteTaskId
  if (knownRemoteId) {
    if (intent && intent.state !== 'pending') {
      await intentStore.markSubmitted(task.provider, task.sessionId, task.rootCallId, knownRemoteId).catch(() => {})
    }
    if (task.state === 'pending' && task.remoteTaskId === knownRemoteId) return task
    return await taskStore.update(task.provider, task.credentialScope, task.id,
      { state: 'pending', remoteTaskId: knownRemoteId }, { expectedRevision: task.revision }).catch(() => task)
  }
  // 无回执才考虑按幂等键反查（provider 不支持则保持 submission-unknown）。
  const query = entry.video?.idempotency?.queryByIdempotencyKey
  if (typeof query === 'function' && intent?.idempotencyKey) {
    const live = await resolveLiveContext(entry, task.credentialScope)
    if (live) {
      try {
        const req = query(intent.idempotencyKey, live)
        if (req) {
          const response = await fetchWithAuth(fetchImpl, req.url, { method: 'GET', ...req.init }, live, signal)
          const parsed = await readResponse(response, 'json', { maxBytes: MAX_JSON_RESPONSE, signal })
          const submission = entry.video.parseSubmission(parsed)
          if (submission?.remoteTaskId) {
            await intentStore.markSubmitted(task.provider, task.sessionId, task.rootCallId, submission.remoteTaskId)
            return await taskStore.update(task.provider, task.credentialScope, task.id,
              { state: 'pending', remoteTaskId: submission.remoteTaskId }, { expectedRevision: task.revision })
          }
        }
      } catch { /* 反查失败 → submission-unknown */ }
    }
  }
  await intentStore.markUnknown(task.provider, task.sessionId, task.rootCallId).catch(() => {})
  return await taskStore.update(task.provider, task.credentialScope, task.id,
    { state: 'submission-unknown' }, { expectedRevision: task.revision })
}

// 中断阶段词表取自任务存储（单一来源，与客户端 MEDIA_INTERRUPT_PHASES 同词表）；
// 记录里的未知值不透出，避免输出过不了 schema。
const MAX_ERROR_CODE = 128

/**
 * 中断阶段与错误码的透出规则（单任务查询与任务列表共用同一规则）。
 *
 * - 中断阶段只在 interrupted 状态下有意义：任务记录按合并语义更新，恢复成 running / done 之后
 *   旧的 phase 仍可能留在记录里，不能跟着别的状态出门；词表外的值也不透出。
 * - 错误码只在 failed / interrupted 下透出：同理，中断恢复成 done 之后旧的 errorCode 仍留在记录里，
 *   不能跟着成功结果出门。只透出短字符串，不透出其它形状。
 * @returns {{ phase?: string, errorCode?: string }} 已去掉缺席的键
 */
function taskCodes(task) {
  return clean({
    phase: task.state === 'interrupted' && VIDEO_PHASES.has(task.phase) ? task.phase : undefined,
    errorCode: (task.state === 'failed' || task.state === 'interrupted')
      && typeof task.errorCode === 'string' && task.errorCode && task.errorCode.length <= MAX_ERROR_CODE
      ? task.errorCode : undefined,
  })
}

function videoOutput(entry, model, task, operation) {
  return clean({
    provider: entry.id, model: model?.id ?? task.model, operation: operation ?? 'generate',
    mediaId: task.id, taskId: task.id, state: task.state,
    retryable: task.state === 'failed' && task.retryable === true ? true : undefined,
    ...taskCodes(task),
    video: task.attachment ? clean({ attachmentId: task.attachment.attachmentId, name: task.attachment.name, bytes: task.attachment.bytes,
      mediaType: task.mediaType, durationSeconds: task.usage?.durationSeconds }) : undefined,
    usage: task.usage ? clean({ credits: task.usage.credits, durationSeconds: task.usage.durationSeconds }) : undefined,
    message: task.state === 'submission-unknown' ? '创建请求结果不明，已停止自动重发；请用 video_task_status 查询，避免重复计费。'
      : task.state === 'interrupted' ? `任务已中断（${task.phase ?? 'poll'}），可用 video_task_status 恢复。`
      : task.state === 'downloading' ? '正在下载结果，若中断可用 video_task_status 恢复下载。'
      : task.state === 'pending' || task.state === 'running' ? '任务仍在进行，可用 video_task_status 查询进度。' : undefined,
  })
}

/** 凭据作用域不可用的合成中断态（**不落盘**）：保留原 task，恢复原 Key 后可继续，绝不空 id 轮询。 */
const authChangedTask = task => ({ ...task, state: 'interrupted', phase: 'auth-changed' })

/** 单次轮询 / 恢复下载（video_task_status 用，不做前台循环）。 */
async function advanceVideoOnce(entry, task, live, signal, deps) {
  const { taskStore, fetchImpl } = deps
  let current = task
  const interrupt = (phase, errorCode) => taskStore.update(current.provider, current.credentialScope, current.id,
    clean({ state: 'interrupted', phase, errorCode }), { expectedRevision: current.revision }).catch(() => current)
  if (current.state === 'downloading' || (current.state === 'interrupted' && current.phase === 'download')) {
    current = await taskStore.update(current.provider, current.credentialScope, current.id, { state: 'running' }, { expectedRevision: current.revision }).catch(() => current)
  }
  // 无 remoteTaskId 绝不轮询（避免 poll /video/undefined）。
  if (!current.remoteTaskId) return authChangedTask(current)
  let result
  try {
    result = await pollOnce(entry, current, live, signal, fetchImpl)
  } catch (error) {
    if (signal?.aborted) return await interrupt('poll')
    if (error?.status === 429) return current // 退避，下次再查
    return await interrupt('poll', 'poll-network')
  }
  const action = remoteToLocal(result?.status)
  if (!action) return current // unknown：保持，继续有界查询由后续调用承担
  if (action.state === 'downloading') {
    const url = result.downloadUrl
    if (typeof url !== 'string' || !url) return await interrupt('download', result.error?.code ?? 'missing-download-url')
    current = await taskStore.update(current.provider, current.credentialScope, current.id,
      // 同 runVideoForeground：不带 usage / expiresAt 的回执不抹掉已落盘的值。
      clean({ state: 'downloading', usage: result.usage, expiresAt: result.expiresAt }), { expectedRevision: current.revision })
    try {
      return await downloadAndBind(entry, current, url, live, signal, deps)
    } catch (error) {
      if (signal?.aborted) return await interrupt('download')
      if (error?.status === 403 || error?.status === 410 || error?.code === 'download-expired') return await interrupt('download', 'download-expired')
      return await interrupt('download', 'download-network')
    }
  }
  return await taskStore.update(current.provider, current.credentialScope, current.id,
    clean({ state: action.state, usage: result.usage, expiresAt: result.expiresAt, errorCode: result.error?.code }),
    { expectedRevision: current.revision })
}

/* ------------------------------ video_generate ------------------------------ */

/** 按顶层 call 预留固定渠道；渠道关闭 / 模型不可用返回 null（绝不重选）。 */
async function fixedCallChannel(call, deps) {
  const entry = await deps.lookupEntry(call.provider)
  const model = (entry?.video?.models ?? []).find(item => item.id === call.model)
  if (!entry || !model || entry.isEnabled('video') !== true) return null
  return { entry, model, credentialScope: call.credentialScope }
}

/** 渠道关闭 / 凭据变化时的中断结果（不 POST、不重选渠道）。 */
async function closedCallResult(call, deps) {
  const intent = await deps.intentStore.read(call.provider, call.sessionId, call.rootCallId).catch(() => null)
  const mediaId = intent?.id ?? call.id
  return clean({ provider: call.provider, model: call.model, operation: 'generate', mediaId, taskId: mediaId,
    state: 'interrupted', message: '渠道已关闭或凭据已变化，任务中断；可用 video_task_status 查询，不会重新创建。' })
}

// 同一进程内的同 root 重入共享胜者执行；崩溃恢复仍由 intent/task 账本负责。
// 这可避免竞争者在胜者尚未拿到远程回执时把 submitting 误判为 submission-unknown。
const activeVideoCalls = new WeakMap()
const videoCallSignature = args => JSON.stringify([
  args?.model, args?.prompt, args?.image, args?.last_image, args?.reference_images,
  args?.reference_videos, args?.reference_audios, args?.duration, args?.resolution,
  args?.ratio, args?.audio, args?.seed,
])

async function executeVideoGenerate(args, exec, deps) {
  const sessionId = exec.agent?.session?.id
  const rootCallId = exec.rootCallId ?? exec.callId
  if (!sessionId || !rootCallId) return runVideoGenerate(args, exec, deps)
  let calls = activeVideoCalls.get(deps.intentStore)
  if (!calls) { calls = new Map(); activeVideoCalls.set(deps.intentStore, calls) }
  const key = sessionId + '\0' + rootCallId
  const signature = videoCallSignature(args)
  const active = calls.get(key)
  if (active) {
    if (active.signature !== signature) throw new Error('同一调用的模型或提示词不一致，拒绝重入。')
    return active.promise
  }
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  calls.set(key, { signature, promise })
  runVideoGenerate(args, exec, deps).then(resolve, reject).finally(() => {
    if (calls.get(key)?.promise === promise) calls.delete(key)
  })
  return promise
}

async function runVideoGenerate(args, exec, deps) {
  const { attachments, fetchImpl, intentStore, taskStore, allowedInputDirs } = deps
  const signal = exec.signal
  const session = exec.agent?.session
  const sessionId = session?.id
  if (!sessionId) throw new Error('会话身份缺失，无法创建视频任务。')
  const rootCallId = exec.rootCallId ?? exec.callId
  if (!rootCallId) throw new Error('调用身份缺失，无法预留视频任务。')
  if (Array.isArray(args?.reference_videos) && args.reference_videos.length) throw new Error('当前阶段不支持参考视频输入。')
  if (Array.isArray(args?.reference_audios) && args.reference_audios.length) throw new Error('当前阶段不支持参考音频输入。')
  // 顶层调用预留（不含 provider）：同 session+root 固定首渠道，防第一渠道结果不明后关闭、重入重选第二渠道补单。
  const existingCall = await intentStore.readCall(sessionId, rootCallId)
  let channel
  let plan
  if (existingCall) {
    channel = await fixedCallChannel(existingCall, deps)
    if (!channel) return closedCallResult(existingCall, deps)
    plan = videoInputPlan(args, channel.model)
    if (existingCall.promptHash && existingCall.promptHash !== sha256(plan.prompt)) throw new Error('同一调用的模型或提示词不一致，拒绝重入。')
  } else {
    const usable = await listUsableMediaProviders('video', { operation: 'video' })
    if (!usable.length) throw new Error('没有可用的视频渠道：请在设置页打开「视频生成」并配置渠道 Key。')
    const preliminaryMode = Array.isArray(args?.reference_images) && args.reference_images.length ? 'reference-to-video'
      : (typeof args?.image === 'string' && args.image.trim() ? 'image-to-video' : 'text-to-video')
    const withHosts = usable.filter(u => resolveAllowedHosts(u.entry.video?.download?.allowedHosts, deps.env).size > 0)
    const pool = !args?.model && withHosts.length ? withHosts : usable
    const picked = pickMediaProvider(pool, args?.model, (entry, model) => Array.isArray(model.modes) && model.modes.includes(preliminaryMode))
    if (!picked) throw new Error(`视频模型无效或无可用渠道。当前可用：${usable.map(u => `${u.entry.id}/${u.models[0].id}`).join('、')}`)
    // 在写 media-calls 预留前先做本地参数校验，避免无效输入留下永久占位记录。
    plan = videoInputPlan(args, picked.model)
    const promptHashEarly = sha256(plan.prompt)
    // 排他创建顶层调用预留；只有创建者继续提交。竞争失败按胜者固定的渠道走恢复路径。
    const { record: call, created } = await intentStore.reserveCall({ sessionId, rootCallId, provider: picked.entry.id,
      model: picked.model.id, credentialScope: picked.context.id, promptHash: promptHashEarly })
    if (created) channel = { entry: picked.entry, model: picked.model, credentialScope: picked.context.id }
    else {
      const winner = await intentStore.readCall(sessionId, rootCallId) ?? call
      channel = await fixedCallChannel(winner, deps)
      if (!channel) return closedCallResult(winner, deps)
      plan = videoInputPlan(args, channel.model)
      if (winner.promptHash && winner.promptHash !== sha256(plan.prompt)) throw new Error('同一调用的模型或提示词不一致，拒绝重入。')
    }
  }
  const { entry, model, credentialScope } = channel
  // 审查追加：下载白名单为空且 env 无可信 host → 本地拒绝，不创建计费任务（如 Agnes 未声明下载 host）。
  // 保留在顶层调用预留之后，确保同调用重入仍固定首渠道。
  if (!resolveAllowedHosts(entry.video?.download?.allowedHosts, deps.env).size) {
    throw new Error('该视频渠道未声明受信任的下载主机，已拒绝创建任务。')
  }
  // 解析输入并校验形态（不匹配本地拒绝，不创建计费任务）。
  const images = []
  let totalBytes = 0
  const maxInput = model.maxInputBytes ?? 20 * 1024 * 1024
  for (const ref of [plan.image, plan.lastImage, ...plan.referenceImages].filter(Boolean)) {
    const input = await resolveMediaInput({ attachmentId: ref.startsWith('sha256:') ? ref : undefined,
      filePath: ref.startsWith('sha256:') ? undefined : (ref.startsWith('/') ? ref : undefined),
      fileUrl: /^https:\/\//i.test(ref) ? ref : undefined,
      session, attachments, kind: 'image', maxBytes: maxInput, allowedInputDirs, signal })
    assertInputForm(model, 'image', input.form)
    totalBytes += input.size
    if (totalBytes > maxInput) throw new Error(`参考素材合计超过 ${maxInput} 字节上限。`)
    images.push(input.value)
  }
  const inputs = clean({ mode: plan.mode, images: images.length ? images : undefined })
  const promptHash = sha256(plan.prompt)
  // 提交前排他预留 per-provider intent（同 rootCallId 重入返回同一 mediaId）。
  const { record: intent, created } = await intentStore.reserve({ provider: entry.id, sessionId, rootCallId,
    callId: exec.callId, modality: 'video', model: model.id, promptHash, credentialScope })
  const mediaId = intent.id
  // ⚠️ 审查 P0-1：一律用 intent.credentialScope 查回/恢复。换 Key / 终态淘汰 / 旧文件不可读时
  // 不得用同一 intent.id 在新身份下补单重发。只有 reserve.created 且 task.create.created 才允许 POST。
  const scope = intent.credentialScope
  let task = await taskStore.get(entry.id, scope, mediaId)

  // 恢复路径（绝不 POST）：intent 已存在，或 fresh intent 但 task 竞争已存在。
  const recover = () => taskStore.merge(mediaId, async () => {
    if (task.state === 'submission-unknown') return videoOutput(entry, model, task)
    if (task.state === 'done' || task.state === 'failed' || task.state === 'canceled' || task.state === 'task-expired') return videoOutput(entry, model, task)
    const live = await resolveLiveContext(entry, scope)
    if (!live) {
      // scope 不匹配：不改 task 为 interrupted。有回执先补回 pending；否则保留原 task，合成中断返回。
      if (task.state === 'submitting' && intent?.remoteTaskId) {
        const recovered = await recoverSubmitting(entry, task, intent, signal, deps)
        return videoOutput(entry, model, authChangedTask(recovered))
      }
      return videoOutput(entry, model, authChangedTask(task))
    }
    let advanced = task
    if (advanced.state === 'submitting') {
      advanced = await recoverSubmitting(entry, advanced, intent, signal, deps)
      // 结果不明 / 终态：直接返回，不轮询（无 remoteTaskId 可查）。
      if (advanced.state === 'submission-unknown' || advanced.state === 'failed' || advanced.state === 'canceled' || advanced.state === 'task-expired') {
        return videoOutput(entry, model, advanced)
      }
    }
    advanced = await runVideoForeground(entry, advanced, live, signal, deps)
    return videoOutput(entry, model, advanced)
  })

  if (!created) {
    // 同 rootCallId 的 model / promptHash 必须一致，否则本地拒绝（防伪造重入补单）。
    if (intent.model !== model.id || intent.promptHash !== promptHash) throw new Error('同一调用的模型或提示词不一致，拒绝重入。')
    if (intent.state === 'failed') {
      return videoOutput(entry, model, { id: intent.id, model: intent.model, state: 'failed', errorCode: 'not-sent', retryable: true })
    }
    if (!task) {
      // 任务文件被淘汰/不可读：从 intent 重建记录（不 POST），再走恢复。有回执则直接 pending。
      const rebuilt = await taskStore.create({ id: mediaId, provider: entry.id, credentialScope: scope, sessionId, rootCallId,
        callId: exec.callId, modality: 'video', model: intent.model, promptHash: intent.promptHash, idempotencyKey: intent.idempotencyKey,
        state: intent.remoteTaskId ? 'pending' : 'submitting', ...(intent.remoteTaskId ? { remoteTaskId: intent.remoteTaskId } : {}) })
      task = rebuilt.record
    }
    return await recover()
  }

  // created===true：fresh intent。只有 task 也确为新建（双 created）才允许 POST。
  let createdTask
  try {
    createdTask = await taskStore.create({ id: mediaId, provider: entry.id, credentialScope: scope, sessionId, rootCallId,
      callId: exec.callId, modality: 'video', model: model.id, promptHash, idempotencyKey: intent.idempotencyKey, state: 'submitting' })
  } catch {
    // intent 已预留但 task 尚未创建：请求肯定没有出站，不能留下 submitting 占满活跃槽。
    await intentStore.update(entry.id, sessionId, rootCallId, { state: 'failed' }).catch(() => {})
    return videoOutput(entry, model, { id: mediaId, model: model.id, state: 'failed', errorCode: 'task-create-failed', retryable: true })
  }
  task = createdTask.record
  if (!createdTask.created) return await recover() // 竞争：task 已存在，不 POST

  return await taskStore.merge(mediaId, async () => {
    // POST 前确定性失败（scope / 闸门 / 请求构造）→ failed（retryable）+ intent failed，释放活跃配额，
    // 不遗留 submitting 占满 50 槽。只有 fetch 已可能出站后的未知结果才 submission-unknown。
    const failBeforePost = async errorCode => {
      const failed = await taskStore.update(entry.id, scope, mediaId, { state: 'failed', errorCode, retryable: true }, { expectedRevision: task.revision }).catch(() => task)
      await intentStore.update(entry.id, sessionId, rootCallId, { state: 'failed' }).catch(() => {})
      return videoOutput(entry, model, failed)
    }
    let live
    try { live = await resolveLiveContext(entry, scope) }
    catch { return failBeforePost('auth-changed') }
    if (!live) return failBeforePost('auth-changed')
    // 新提交前复核全局硬闸 × 渠道许可（选择后到提交前开关可能已关）；已提交任务恢复不受此限。
    let enabled
    try { enabled = entry.isEnabled('video') === true }
    catch { return failBeforePost('revoked') }
    if (!enabled) return failBeforePost('revoked')
    // 构造提交请求（确定性参数错误如 seed:-3 在此抛出）；执行器按 idempotency 声明通用放置幂等键。
    let url, init, headers, body
    try {
      const params = clean({ prompt: plan.prompt, duration: args?.duration, resolution: args?.resolution, ratio: args?.ratio, audio: args?.audio, seed: args?.seed })
      const request = entry.video.submit({ ...params, model }, live, inputs, intent)
      url = request.url; init = request.init
      const idem = entry.video.idempotency
      headers = { ...(init?.headers ?? {}) }
      body = init?.body
      if (idem?.field === 'header' && idem.name) headers[idem.name] = intent.idempotencyKey
      else if (idem?.field === 'body' && idem.name && typeof body === 'string') {
        try { const parsed = JSON.parse(body); parsed[idem.name] = intent.idempotencyKey; body = JSON.stringify(parsed) } catch {}
      }
    } catch (error) {
      return failBeforePost(error?.upstreamCode ?? 'invalid-request')
    }
    // fetch 已可能出站：此后结果不明才 submission-unknown，绝不自动重发。
    let submission
    try {
      const response = await fetchWithAuth(fetchImpl, url, { ...init, headers, body }, live, signal)
      const parsed = await readResponse(response, entry.video.responseType ?? 'json', { maxBytes: MAX_JSON_RESPONSE, signal })
      submission = entry.video.parseSubmission(parsed)
    } catch (error) {
      // 发送器在真正出站**之前**拒绝（账号已停用 / 删除 / 代次变化，约定 `notSent: true`）：
      // 创建请求根本没发，按「未提交」处理（failed，可重试）。不得记成结果不明 ——
      // 那等于告诉用户「可能已扣费、不要重发」，而实际上什么都没发生。
      if (error?.notSent === true) return failBeforePost(typeof error.code === 'string' && error.code ? error.code : 'auth-changed')
      if (error?.status >= 400 && error?.status < 500 && error?.status !== 429) {
        return failBeforePost(error.upstreamCode ?? 'rejected') // 明确拒绝（未提交）→ failed，可重试
      }
      const unknown = await taskStore.update(entry.id, scope, mediaId, { state: 'submission-unknown' }, { expectedRevision: task.revision }).catch(() => task)
      await intentStore.markUnknown(entry.id, sessionId, rootCallId).catch(() => {})
      return videoOutput(entry, model, unknown)
    }
    if (!submission?.remoteTaskId) {
      const unknown = await taskStore.update(entry.id, scope, mediaId, { state: 'submission-unknown' }, { expectedRevision: task.revision }).catch(() => task)
      await intentStore.markUnknown(entry.id, sessionId, rootCallId).catch(() => {})
      return videoOutput(entry, model, unknown)
    }
    // 远程回执先落 intent（崩溃可恢复），再更新 task，再开始轮询。
    await intentStore.markSubmitted(entry.id, sessionId, rootCallId, submission.remoteTaskId)
    task = await taskStore.update(entry.id, scope, mediaId, { state: 'pending', remoteTaskId: submission.remoteTaskId }, { expectedRevision: task.revision })
    const advanced = await runVideoForeground(entry, task, live, signal, deps)
    return videoOutput(entry, model, advanced)
  })
}

/* ------------------------------ video_task_status ------------------------------ */

async function executeVideoTaskStatus(args, exec, deps) {
  const { taskStore } = deps
  const signal = exec.signal
  const sessionId = exec.agent?.session?.id
  if (!sessionId) throw new Error('会话身份缺失，无法查询视频任务。')
  const taskId = typeof args?.task_id === 'string' ? args.task_id.trim() : ''
  if (!taskId) {
    const tasks = await taskStore.listAllSession(sessionId, 20)
    const rows = []
    for (const task of tasks) {
      let mediaType
      if (task.state === 'done') {
        if (!deps.hasMediaToken?.(task.id) && typeof deps.bindings?.reissue === 'function') {
          const reissued = await deps.bindings.reissue({ mediaId: task.id, sessionId }).catch(() => null)
          if (reissued?.token) deps.rememberToken?.(task.id, reissued.token, sessionId)
          mediaType = reissued?.record?.mediaType
        }
        if (!mediaType && typeof deps.bindings?.read === 'function') {
          mediaType = (await deps.bindings.read(task.id).catch(() => null))?.mediaType
        }
        mediaType = mediaType ?? 'video/mp4'
      }
      rows.push(clean({
        provider: task.provider, model: task.model, mediaId: task.id, taskId: task.id, state: task.state,
        // 与单任务查询同一规则：恢复后的任务不带历史中断阶段 / 错误码。
        createdAt: task.createdAt, ...taskCodes(task),
        ...(task.state === 'done' && task.attachment ? { attachment: task.attachment, mediaType } : {}),
      }))
    }
    return { tasks: rows }
  }
  const task = await taskStore.findById(taskId)
  if (!task || task.sessionId !== sessionId) throw new Error('找不到该视频任务（仅限当前会话）。')
  if (task.state === 'done' || task.state === 'failed' || task.state === 'canceled' || task.state === 'task-expired' || task.state === 'submission-unknown') {
    // done 任务经原会话受控补发 token，重建 mediaUrl（重启后内存 token 丢失的播放恢复）；内存已有则不重复补发。
    if (task.state === 'done' && !deps.hasMediaToken?.(task.id)) {
      const reissued = await deps.bindings.reissue({ mediaId: task.id, sessionId })
      if (reissued?.token) deps.rememberToken?.(task.id, reissued.token, sessionId)
    }
    return videoOutput({ id: task.provider, title: task.provider }, { id: task.model }, task)
  }
  // 只查询 / 恢复，绝不创建。单任务合并；每次只做一次轮询或恢复下载。
  return await taskStore.merge(task.id, async () => {
    const entry = await deps.lookupEntry(task.provider)
    if (!entry) return videoOutput({ id: task.provider, title: task.provider }, { id: task.model }, task)
    const live = await resolveLiveContext(entry, task.credentialScope)
    if (!live) {
      // scope 不匹配：不改 task。有回执先补回 pending；否则保留原 task，合成中断返回（绝不空 id 轮询）。
      if (task.state === 'submitting') {
        const intent = await deps.intentStore.read(task.provider, task.sessionId, task.rootCallId)
        if (intent?.remoteTaskId) {
          const recovered = await recoverSubmitting(entry, task, intent, signal, deps)
          return videoOutput(entry, { id: task.model }, authChangedTask(recovered))
        }
      }
      return videoOutput(entry, { id: task.model }, authChangedTask(task))
    }
    let current = task
    if (current.state === 'submitting') {
      const intent = await deps.intentStore.read(task.provider, task.sessionId, task.rootCallId)
      current = await recoverSubmitting(entry, current, intent, signal, deps)
      if (current.state === 'submission-unknown') return videoOutput(entry, { id: task.model }, current)
    }
    const advanced = await advanceVideoOnce(entry, current, live, signal, deps)
    if (advanced.state === 'done' && !deps.hasMediaToken?.(advanced.id)) {
      const reissued = await deps.bindings.reissue({ mediaId: advanced.id, sessionId })
      if (reissued?.token) deps.rememberToken?.(advanced.id, reissued.token, sessionId)
    }
    return videoOutput(entry, { id: task.model }, advanced)
  })
}

/* ------------------------------ 注册 ------------------------------ */

const fileBlock = value => {
  const attachment = value?.audio ?? value?.video
  if (!attachment?.attachmentId) return []
  return [{ type: 'file', attachment: clean({ attachmentId: attachment.attachmentId, name: attachment.name, bytes: attachment.bytes }) }]
}

/**
 * 注册四个媒体工具。重名只让对应能力失败并记安全诊断，不拖垮整个插件。
 * @returns {() => void} 注销函数。
 */
export function registerMediaTools(deps) {
  const { tools, defineTool, attachments, fetchImpl = globalThis.fetch, intentStore, taskStore, bindings,
    allowedInputDirs, lookupEntry, logger, env = process.env, statusBudgetMs } = deps
  if (typeof tools?.register !== 'function' || typeof defineTool !== 'function') throw new Error('宿主工具服务未就绪')
  if (typeof attachments?.saveFileStream !== 'function') throw new Error('宿主文件附件服务未就绪')
  const lifetime = new AbortController()
  const MAX_MEDIA_TOKENS = 512
  const tokens = new Map()
  const rememberToken = (mediaId, token, sessionId) => {
    if (!token) return
    if (tokens.has(mediaId)) tokens.delete(mediaId)
    tokens.set(mediaId, { token, sessionId })
    while (tokens.size > MAX_MEDIA_TOKENS) tokens.delete(tokens.keys().next().value)
  }
  const hasMediaToken = mediaId => tokens.has(mediaId)
  const shared = { attachments, fetchImpl, intentStore, taskStore, bindings, allowedInputDirs, lookupEntry, rememberToken, hasMediaToken, env, statusBudgetMs, lifetimeSignal: lifetime.signal }
  const mediaUrl = value => {
    const mediaId = value?.mediaId
    const grant = mediaId ? tokens.get(mediaId) : null
    if (!mediaId || !grant?.token || !grant?.sessionId) return undefined
    return `/api/unified-router/media/file?sessionId=${encodeURIComponent(grant.sessionId)}&mediaId=${mediaId}&token=${grant.token}`
  }
  const disposers = []
  const register = (name, definition) => {
    try { disposers.push(tools.register(defineTool(definition))) }
    catch (error) { logger?.warn?.(`[unified-router] 媒体工具 ${name} 注册失败（重名或宿主拒绝），仅该能力不可用。`) }
  }
  const signalOf = exec => AbortSignal.any([exec.signal, lifetime.signal])

  register(AUDIO_GENERATE_TOOL, {
    name: AUDIO_GENERATE_TOOL,
    description: '生成一段语音（TTS），返回可播放的对话音频附件。可用模型由当前已启用并配置 Key 的渠道决定。',
    parameters: {
      text: { type: 'string', required: true, description: '待合成文本。' },
      model: { type: 'string', description: '语音模型，形如「渠道/模型」。省略用第一个可用模型。' },
      voice: { type: 'string', description: '音色 ID。' },
      format: { type: 'string', enum: ['mp3', 'wav', 'pcm', 'opus'], description: '输出格式，默认 mp3。' },
      speed: { type: 'number' }, volume: { type: 'number' }, pitch: { type: 'number' },
      emotion: { type: 'string' }, language: { type: 'string' }, sample_rate: { type: 'integer' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        provider: { type: 'string', required: true }, model: { type: 'string', required: true },
        operation: { type: 'string', enum: ['generate'], required: true }, mediaId: { type: 'string', required: true },
        audio: { type: 'object', additionalProperties: false, required: true, properties: {
          attachmentId: { type: 'string', required: true }, name: { type: 'string' }, bytes: { type: 'number', required: true },
          mediaType: { type: 'string', required: true }, durationMs: { type: 'number' } } },
        usage: { type: 'object', additionalProperties: false, properties: { characters: { type: 'number' }, credits: { type: 'number' } } },
      } },
      render: (_args, value) => [{ type: 'text', text: `已生成语音（${value.provider}/${value.model}），附件 ID：${value.audio.attachmentId}` }, ...fileBlock(value)],
      presentationMeta: (_args, value) => clean({ provider: value.provider, model: value.model, state: 'done', mediaId: value.mediaId,
        mediaType: value.audio.mediaType, usage: value.usage, attachment: value.audio, mediaUrl: mediaUrl(value) }),
    },
    timeoutMs: AUDIO_TOOL_TIMEOUT_MS,
    execute: (args, exec) => executeAudioGenerate(args, { ...exec, signal: signalOf(exec) }, shared),
  })

  register(AUDIO_TRANSCRIBE_TOOL, {
    name: AUDIO_TRANSCRIBE_TOOL,
    description: '语音转写（ASR）：当前对话文件附件、批准目录本地音频或公网 URL → 文本。可用模型由当前已启用渠道决定。',
    parameters: {
      file_path: { type: 'string' }, attachment_id: { type: 'string' }, file_url: { type: 'string' },
      model: { type: 'string' }, language: { type: 'string' }, enable_speaker: { type: 'boolean' },
      word_info: { type: 'boolean' }, hotwords: { type: 'array', items: { type: 'string' } },
      format: { type: 'string', description: '音频格式（部分渠道支持显式声明；缺省从文件推断）。' },
      enable_auto_lang: { type: 'boolean', description: '自动语种识别。' },
      speaker_num: { type: 'integer', description: '说话人数量（需同时开启 enable_speaker）。' },
      context: { type: 'string', description: '场景上下文，提升专有名词识别。' },
      sample_rate: { type: 'integer', description: '采样率（部分渠道支持）。' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        provider: { type: 'string', required: true }, model: { type: 'string', required: true },
        operation: { type: 'string', enum: ['transcribe'], required: true }, text: { type: 'string', required: true },
        durationSeconds: { type: 'number' }, details: { type: 'string' }, file: { type: 'string' },
        usage: { type: 'object', additionalProperties: false, properties: { credits: { type: 'number' } } },
      } },
      render: (_args, value) => [{ type: 'text', text: [
        value.text,
        value.details ? `详情：${String(value.details).slice(0, 20_000)}` : '',
        value.file ? `完整结果已保存到：${value.file}` : '',
      ].filter(Boolean).join('\n\n') }],
    },
    timeoutMs: AUDIO_TOOL_TIMEOUT_MS,
    execute: (args, exec) => executeAudioTranscribe(args, { ...exec, signal: signalOf(exec) }, shared),
  })

  register(VIDEO_GENERATE_TOOL, {
    name: VIDEO_GENERATE_TOOL,
    description: '生成视频（异步任务，可能消耗较多额度）。提交后做有界前台轮询；超时返回 pending 与本地 taskId，可用 video_task_status 查询。停止等待不等于取消上游计费。',
    parameters: {
      prompt: { type: 'string', required: true, description: '视频描述。' },
      model: { type: 'string' }, image: { type: 'string' }, last_image: { type: 'string' },
      reference_images: { type: 'array', items: { type: 'string' } },
      reference_videos: { type: 'array', items: { type: 'string' } }, reference_audios: { type: 'array', items: { type: 'string' } },
      duration: { type: 'number' }, resolution: { type: 'string' }, ratio: { type: 'string' },
      audio: { type: 'boolean' }, seed: { type: 'integer' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        provider: { type: 'string', required: true }, model: { type: 'string', required: true },
        operation: { type: 'string', enum: ['generate', 'edit'], required: true },
        mediaId: { type: 'string', required: true }, taskId: { type: 'string', required: true },
        state: { type: 'string', required: true },
        retryable: { type: 'boolean' },
        // 中断阶段与错误码供界面给出结构化提示（轮询中断 / 下载中断 / 凭据已变化）。
        phase: { type: 'string', enum: ['poll', 'download', 'auth-changed'] },
        errorCode: { type: 'string' },
        video: { type: 'object', additionalProperties: false, properties: {
          attachmentId: { type: 'string', required: true }, name: { type: 'string' }, bytes: { type: 'number', required: true },
          mediaType: { type: 'string' }, durationSeconds: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } } },
        usage: { type: 'object', additionalProperties: false, properties: { credits: { type: 'number' }, durationSeconds: { type: 'number' } } },
        message: { type: 'string' },
      } },
      render: (_args, value) => [{ type: 'text', text: `视频任务 ${value.taskId}（${value.provider}/${value.model}）：${value.state}${value.message ? '。' + value.message : ''}` }, ...fileBlock(value)],
      presentationMeta: (_args, value) => clean({ provider: value.provider, model: value.model, state: value.state, mediaId: value.mediaId,
        retryable: value.retryable, phase: value.phase, errorCode: value.errorCode, mediaType: value.video?.mediaType, usage: value.usage, attachment: value.video, mediaUrl: mediaUrl(value) }),
    },
    timeoutMs: DEFAULTS.foregroundMs + 30_000,
    execute: (args, exec) => executeVideoGenerate(args, { ...exec, signal: signalOf(exec) }, shared),
  })

  register(VIDEO_TASK_STATUS_TOOL, {
    name: VIDEO_TASK_STATUS_TOOL,
    description: '查询或恢复当前会话的视频任务（只查询，绝不创建新任务）。省略 task_id 列出最近任务；给 task_id 做一次轮询或恢复下载。',
    parameters: { task_id: { type: 'string', description: '本地任务号（video_generate 返回的 taskId）。省略列出当前会话最近任务。' } },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: value.tasks
        ? (value.tasks.length ? value.tasks.map(task => `${task.taskId}：${task.state}`).join('\n') : '当前会话没有视频任务。')
        : `视频任务 ${value.taskId}：${value.state}${value.message ? '。' + value.message : ''}` }, ...fileBlock(value)],
      presentationMeta: (_args, value) => value.tasks
        ? { tasks: value.tasks.map(task => clean({ ...task, mediaUrl: task.state === 'done' ? mediaUrl(task) : undefined })) }
        : clean({ provider: value.provider, model: value.model, state: value.state, mediaId: value.mediaId, mediaType: value.video?.mediaType,
          retryable: value.retryable, phase: value.phase, errorCode: value.errorCode, usage: value.usage, attachment: value.video, mediaUrl: mediaUrl(value) }),
    },
    timeoutMs: Number.isSafeInteger(statusBudgetMs) && statusBudgetMs > 0 ? statusBudgetMs : 180_000,
    execute: (args, exec) => executeVideoTaskStatus(args, { ...exec, signal: signalOf(exec) }, shared),
  })

  return () => { lifetime.abort(); tokens.clear(); for (const dispose of disposers) { try { dispose() } catch {} } }
}
