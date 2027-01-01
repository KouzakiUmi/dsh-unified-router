// API Key 渠道管理器（Agnes / 云知声共用，契约见 docs/APIKEY-CHANNELS.md）。
// 本模块只持有生命周期与编排：Key 存取、目录拉取与缓存、适配器发布、
// 状态持久化与快照；渠道差异全部在 spec（lib/apikey-providers.js）里，
// 模型设置与推理适配器分别委托 apikey-models.js / apikey-llm.js。
//
// 安全边界与工作伙伴渠道一致：Key 原文、上游响应正文与错误消息绝不进入
// 返回值、错误文案或日志；外部可见的只有存在性与白名单投影。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readCatalogCache, saveCatalogCache } from './catalog-cache.js'
import { readableModelName } from './model-catalog.js'
import { readApiKeyQuota } from './apikey-quota.js'
import { channelSpec } from './channel-specs.js'
import { resolveAllowedHosts } from './media-download.js'

import { APIKEY_METHODS } from './rpc.js'
export { APIKEY_METHODS }

const MODEL_WRITE_METHODS = new Set(['apikey.setModelEnabled', 'apikey.setModelParams', 'apikey.resetModels'])

const MAX_API_KEY = 4096
const MAX_CATALOG_PAGES = 20
const MAX_CATALOG_BODY = 2 * 1024 * 1024
const MAX_BALANCE_BODY = 256 * 1024
const MAX_ERROR_BODY_BYTES = 4096
const CATALOG_TIMEOUT_MS = 10_000
const BALANCE_TIMEOUT_MS = 5_000
const CATALOG_REUSE_MS = 60_000

/**
 * 归一化用户粘贴的控制台会话凭据（全渠道共用，不含渠道名判断）。
 * 兼容五类常见复制形态，方便手机抓包与桌面开发者工具一键粘贴：
 * 1) 完整 `curl` 命令（提取 `-H 'Cookie: ...'` / `-H "Cookie: ..."` / `-b '...'` / `--cookie '...'`）；
 * 2) JSON 对象（`{"cookie":"..."}` 直接取 cookie；`{"accessKeyId":...,"accessKeySecret":...}` 保留 JSON）；
 * 3) 多行原始 HTTP 请求头块（提取其中的 `Cookie:` 行）；
 * 4) 单行 `Cookie: k=v; ...` 前缀（剥离前缀）；
 * 5) 原始 `k=v; ...`、裸 Token（如 Step Plan `Oasis-Token`）或 `AccessKeyId:AccessKeySecret`。
 */
/**
 * 从粘贴文本里提取阿里云 AccessKey 对，归一成 `AccessKeyId:AccessKeySecret`。
 * 兼容网站实际复制形态：① 带标签（AccessKeyId/AccessKeySecret，中英文冒号或等号）；
 * ② 阿里云下载的 CSV（表头 + 数据行）；③ 裸两行（第一行 LTAI 开头的 Id，第二行 Secret）。
 * 只在能明确识别为 AK 对时返回，避免把普通多行文本误判成凭据。
 */
export function extractAliyunAccessKeyPair(text) {
  if (typeof text !== 'string') return null
  const idLabel = /access[\s_-]*key[\s_-]*id\s*[:：=]\s*([A-Za-z0-9_-]{8,128})/i.exec(text)
  const secLabel = /access[\s_-]*key[\s_-]*secret\s*[:：=]\s*([A-Za-z0-9]{6,256})/i.exec(text)
  if (idLabel && secLabel) return `${idLabel[1]}:${secLabel[1]}`
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (lines.length >= 2 && /accesskeyid/i.test(lines[0]) && /accesskeysecret/i.test(lines[0])) {
    const cols = lines[1].split(',').map(col => col.trim())
    if (cols.length >= 2 && /^[A-Za-z0-9_-]{8,128}$/.test(cols[0]) && /^[A-Za-z0-9]{6,256}$/.test(cols[1])) return `${cols[0]}:${cols[1]}`
  }
  if (lines.length === 2 && /^LTAI[A-Za-z0-9]{6,124}$/i.test(lines[0]) && /^[A-Za-z0-9]{6,256}$/.test(lines[1])) {
    return `${lines[0]}:${lines[1]}`
  }
  return null
}

export function normalizeConsoleCookieInput(raw) {
  if (typeof raw !== 'string') return ''
  let text = raw.trim()
  if (!text) return ''
  // 1) JSON：书签工具或结构化 AK/SK
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const cookieVal = parsed.cookie ?? parsed.Cookie
        if (typeof cookieVal === 'string' && cookieVal.trim()) return cookieVal.trim()
        const akId = parsed.accessKeyId ?? parsed.AccessKeyId
        const akSec = parsed.accessKeySecret ?? parsed.AccessKeySecret
        if (typeof akId === 'string' && akId.trim() && typeof akSec === 'string' && akSec.trim()) {
          return JSON.stringify({ accessKeyId: akId.trim(), accessKeySecret: akSec.trim() })
        }
      }
    } catch {}
  }
  // 2) cURL 命令（bash / cmd / PowerShell，兼容多行续行与 <input> 压成单行的形态）
  if (/^\s*curl(?:\.exe)?\s/i.test(text)) {
    const flat = text.replace(/\s*[\\^`]\s*[\r\n]+\s*/g, ' ')
    const patterns = [
      /(?:-H|--header)\s+(?:'([^']*(?:\\'|[^'])*)'|"([^"]*(?:\\"|[^"])*)")/gi,
      /(?:-b|--cookie)\s+(?:'([^']+)'|"([^"]+)")/gi,
    ]
    for (const m of flat.matchAll(patterns[0])) {
      const header = (m[1] ?? m[2] ?? '').replace(/\\(['"])/g, '$1').trim()
      const cookieMatch = /^cookie\s*:\s*(.+)$/i.exec(header)
      if (cookieMatch?.[1]?.trim()) return cookieMatch[1].trim()
    }
    for (const m of flat.matchAll(patterns[1])) {
      const val = (m[1] ?? m[2] ?? '').replace(/\\(['"])/g, '$1').trim()
      if (val) return val
    }
    // 也兼容 cURL 中直接携带 Oasis-Token 请求头
    for (const m of flat.matchAll(patterns[0])) {
      const header = (m[1] ?? m[2] ?? '').replace(/\\(['"])/g, '$1').trim()
      const tokenMatch = /^oasis-token\s*:\s*(.+)$/i.exec(header)
      if (tokenMatch?.[1]?.trim()) return tokenMatch[1].trim()
    }
  }
  // 3) 多行原始请求头：从中提取 Cookie: 或 Oasis-Token: 行
  if (/[\r\n]/.test(text)) {
    const lines = text.split(/\r?\n/)
    for (const line of lines) {
      const m = /^\s*cookie\s*:\s*(.+)$/i.exec(line)
      if (m?.[1]?.trim()) return m[1].trim()
    }
    for (const line of lines) {
      const m = /^\s*oasis-token\s*:\s*(.+)$/i.exec(line)
      if (m?.[1]?.trim()) return m[1].trim()
    }
    const pair = extractAliyunAccessKeyPair(text)
    if (pair) return pair
    return ''
  }
  // 4) 单行带前缀 `Cookie: ...` 或 `Oasis-Token: ...`
  const prefix = /^(?:cookie|oasis-token)\s*:\s*(.+)$/i.exec(text)
  if (prefix?.[1]?.trim()) return prefix[1].trim()
  const pair = extractAliyunAccessKeyPair(text)
  if (pair) return pair
  return text
}

function serviceOf(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined) return value
    }
  } catch {}
  try { return ctx?.[name] } catch { return undefined }
}

export function selectConsoleCookies(cookies, domains, login) {
  const names = new Map((login.cookieNames ?? []).map(name => [name.toLowerCase(), name]))
  // 规格可声明要忽略的 Cookie 名（如统计类 `Hm_lpvt_*` 每次访问都换值）：
  // 这类 Cookie 不参与鉴权，却会让「连续两次收割一致才落盘」的复验永远不收口。
  const ignored = login.ignoreCookies instanceof RegExp ? login.ignoreCookies : null
  const picked = new Map()
  for (const c of cookies) {
    const domain = String(c?.domain ?? '').toLowerCase().replace(/^\./, '')
    if (!domains.some(parent => names.size ? domain === parent : domain === parent || domain.endsWith('.' + parent))) continue
    if (!c?.name || typeof c.value !== 'string' || !c.value || /[;\r\n]/.test(c.value)) continue
    if (ignored?.test(String(c.name))) continue
    const name = names.size ? names.get(String(c.name).toLowerCase()) : c.name
    if (!name) continue
    const rank = domain === login.preferCookieHost ? 1 : 0
    if (!picked.has(name) || picked.get(name).rank <= rank) picked.set(name, { value: c.value, rank })
  }
  if (!picked.size || login.requiredCookie && !picked.has(login.requiredCookie)) return null
  return [...picked].sort(([a], [b]) => a.localeCompare(b)).map(([name, { value }]) => `${name}=${value}`).join('; ')
}

export function createApiKeyManager(ctx, spec, deps = {}) {
  const credentials = () => serviceOf(ctx, 'credentials') ?? null
  const logger = serviceOf(ctx, 'logger') ?? ctx?.logger
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const stateFile = deps.stateFile
  const catalogFile = deps.catalogFile
  const modelSettingsFile = deps.modelSettingsFile
  const mediaCatalogFile = deps.mediaCatalogFile
  let disposed = false
  let rateLimit = null

  // ---- 状态文件（{enabled, toolsEnabled}） --------------------------------
  // 开关默认 false；文件损坏/缺失都按默认处理，但已存在且可解析时以文件为准。
  const readState = () => {
    if (!stateFile) return { enabled: false, toolsEnabled: false }
    try {
      const saved = JSON.parse(readFileSync(stateFile, 'utf8'))
      return {
        enabled: typeof saved?.enabled === 'boolean' ? saved.enabled : false,
        toolsEnabled: typeof saved?.toolsEnabled === 'boolean' ? saved.toolsEnabled : false,
      }
    } catch { return { enabled: false, toolsEnabled: false } }
  }
  let { enabled, toolsEnabled } = readState()

  const writeState = async () => {
    if (!stateFile) throw new Error('渠道状态存储不可用')
    const temporary = stateFile + '.' + createHash('sha256').update(String(Math.random()) + Date.now()).digest('hex').slice(0, 16) + '.tmp'
    try {
      await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 })
      await writeFile(temporary, JSON.stringify({ enabled, toolsEnabled }), { mode: 0o600 })
      await rename(temporary, stateFile)
    } finally {
      await unlink(temporary).catch(() => {})
    }
  }

  // ---- 凭据服务封装（照 workbuddy.js 的 credentialRaw/writeCredential） ----
  const readKey = async () => {
    const service = credentials()
    if (!service || typeof service.resolve !== 'function') return null
    try {
      const raw = (await service.resolve(spec.credentialRef))?.value
      return typeof raw === 'string' && raw ? raw : null
    } catch {
      // 凭据服务读失败等同「读不到」，按未配置 Key 处理。
      return null
    }
  }

  const writeKey = async value => {
    const service = credentials()
    if (!service || typeof service.set !== 'function') throw new Error('凭据服务不可用')
    await service.set(spec.credentialRef, value)
  }

  // ---- 控制台会话（独立凭据，额度读取用；原文不进返回值/日志） ------------
  // 登录尝试的代次用于取消旧写；额度读只认已成功提交的会话变更。
  let consoleSessionRevision = 0
  const readConsoleSession = async () => {
    if (!spec.consoleCredentialRef) return { readable: true, value: null }
    for (let attempt = 0; attempt < 2; attempt++) {
      const service = credentials()
      if (service && typeof service.resolve === 'function') {
        try {
          const raw = (await service.resolve(spec.consoleCredentialRef))?.value
          return { readable: true, value: typeof raw === 'string' && raw.trim() ? raw.trim() : null }
        } catch { /* 冷启动凭据服务可能尚未就绪，重试一次。 */ }
      }
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 150))
    }
    return { readable: false, value: null }
  }
  const writeConsoleSession = async value => {
    const service = credentials()
    if (!service || typeof service.set !== 'function') throw new Error('凭据服务不可用')
    await service.set(spec.consoleCredentialRef, value)
    consoleSessionRevision++
  }
  const unsetConsoleSession = async () => {
    const service = credentials()
    if (service && typeof service.unset === 'function') {
      await service.unset(spec.consoleCredentialRef)
    } else if (service && typeof service.delete === 'function') {
      await service.delete(spec.consoleCredentialRef)
    } else throw new Error('凭据服务不可用')
    consoleSessionRevision++
  }

  // ---- 多模态工具注册（spec.tools 声明的渠道才有） ------------------------
  // 条件：toolsEnabled && hasKey。注册串行化（toolsJob），dispose 释放。
  let releaseTools = null
  let toolsJob = Promise.resolve()
  const refreshTools = () => {
    const run = toolsJob.then(async () => {
      if (disposed || !spec.tools) return
      const tools = serviceOf(ctx, 'tools')
      const key = await readKey()
      const want = toolsEnabled && !!key && typeof tools?.register === 'function'
      if (want && releaseTools) return
      if (!want) {
        releaseTools?.()
        releaseTools = null
        return
      }
      try {
        const [module, toolsModule] = await Promise.all([
          deps.loadToolsModule ? deps.loadToolsModule() : import(spec.tools.module),
          deps.loadToolsRuntime ? deps.loadToolsRuntime() : import('@deepseek-ai/dsh-tools'),
        ])
        if (disposed || !toolsEnabled || !(await readKey())) return
        const outputDir = stateFile ? join(dirname(stateFile), spec.tools.outputDirName ?? `${spec.id}-tools-output`) : undefined
        // 渠道用同一模块、不同注册函数（如百炼的图像规格与 Agnes 不同）。
        const register = module[spec.tools.register ?? 'registerTools']
        const unregister = await register({
          tools, attachments: serviceOf(ctx, 'attachments'), resolveKey: readKey, fetchImpl, outputDir, defineTool: toolsModule.defineTool,
          // 媒体绑定注入（云知声 TTS 产物附件化）：宿主绑定存储优先，其次目录，皆无则保持旧行为。
          ...(deps.createMediaBinding ? { createMediaBinding: deps.createMediaBinding } : {}),
          ...(deps.mediaBindingsDir ? { mediaBindingsDir: deps.mediaBindingsDir } : {}),
        })
        if (disposed) unregister()
        else releaseTools = unregister
      } catch (error) {
        releaseTools?.()
        releaseTools = null
        logger?.warn?.(`[unified-router] ${spec.id} 能力工具注册失败。`)
        throw error
      }
    })
    toolsJob = run.catch(() => {})
    return run
  }

  // ---- 媒体提供方注册（spec.media 声明的渠道才有；实例级回调注入） ----------
  // 窄接口 resolveMediaContext 返回非秘密 keyScope 身份；readMediaCatalog 返回
  // 与聊天目录同一次原始响应分流的媒体行。媒体注册 / 释放回调由装配层注入，
  // 懒包装器不转发这些方法（设计 §6.4）。
  const resolveMediaContext = async () => {
    const key = await readKey()
    return key ? { id: keyScope(key), key } : null
  }
  const readMediaCatalog = async () => {
    await loadCatalog(await readKey())
    return { models: mediaRows, source: mediaSource, error: mediaError }
  }
  let releaseMedia = null
  // 最近一次成功登记的媒体 entry（仅用于快照诊断：模态声明与视频下载白名单）。
  // 不进入返回值序列化；释放 / 换 Key / dispose 时清空，避免拿旧 entry 诊断新状态。
  let mediaEntry = null
  let mediaSignature = ''
  let mediaJob = Promise.resolve()
  // options.loaded/key：snapshot/setKey 本轮已 loadCatalog 并结算时传入，refreshMedia 直接消费该快照，
  // 不再 load（失败轮也不双拉）；独立调用（无快照）才自行加载。manager 独立 readMediaCatalog 仍可加载。
  const refreshMedia = (options = {}) => {
    const run = mediaJob.then(async () => {
      if (disposed || !spec.media || typeof deps.registerMediaProvider !== 'function') return
      const key = await readKey()
      if (!key) {
        if (releaseMedia) { releaseMedia(); releaseMedia = null; mediaEntry = null; mediaSignature = ''; deps.onMediaChanged?.() }
        return
      }
      // 本轮已加载且 Key 未变 → 消费已结算快照，不重复拉取；否则自行加载（旧 Key 由 checkCatalog 守卫）。
      if (!(options.loaded === true && options.key === key)) {
        await loadCatalog(key)
        if (disposed) return
      }
      // 按 keyScope + 媒体目录 + toolsEnabled 签名跟踪：变化须注销旧 entry 重建，不沿用。
      const signature = `${keyScope(key)}|${mediaSource}|${mediaRows.map(row => row.id).join(',')}|${toolsEnabled}`
      if (releaseMedia && signature === mediaSignature) return
      releaseMedia?.()
      releaseMedia = null
      mediaEntry = null
      mediaSignature = ''
      try {
        const module = deps.loadMediaModule ? await deps.loadMediaModule() : await import(spec.media.module)
        if (disposed || !(await readKey())) return
        const register = module[spec.media.register ?? 'registerMediaProvider']
        if (typeof register !== 'function') throw new Error('media register missing')
        const outputDir = stateFile ? join(dirname(stateFile), spec.media.outputDirName ?? `${spec.id}-media-output`) : undefined
        // 当次快照副本（不重新 loadCatalog），避免 collectSnapshot 双拉。
        const snapshotCatalog = async () => ({ models: mediaRows, source: mediaSource, error: mediaError })
        const entry = await register({
          resolveContexts: async () => { const context = await resolveMediaContext(); return context ? [context] : [] },
          isEnabled: modality => deps.isMediaEnabled?.(modality) === true,
          isToolsEnabled: () => toolsEnabled,
          // 媒体目录窄接口 + 复用现有工具客户端所需宿主服务（云知声 speech provider 等）。
          readMediaCatalog: snapshotCatalog,
          outputDir,
          attachments: serviceOf(ctx, 'attachments'),
          fetchImpl,
          allowedInputDirs: deps.allowedInputDirs,
          ...(deps.createMediaBinding ? { createMediaBinding: deps.createMediaBinding } : {}),
        })
        if (disposed) return
        const unregister = deps.registerMediaProvider(entry)
        if (disposed) unregister?.()
        else { releaseMedia = unregister ?? null; mediaEntry = entry; mediaSignature = signature }
        deps.onMediaChanged?.()
      } catch (error) {
        releaseMedia?.()
        releaseMedia = null
        mediaEntry = null
        mediaSignature = ''
        logger?.warn?.(`[unified-router] ${spec.id} 媒体提供方注册失败。`)
        deps.onMediaChanged?.()
      }
    })
    mediaJob = run.catch(() => {})
    return run
  }

  // ---- 媒体诊断（仅安全字段；经 publicResult 白名单投影后才出门） --------------
  // 只在 spec.media 声明的渠道出现：已实现模态、媒体模型 id/name、目录来源/错误，
  // 以及视频下载可信主机是否缺失。不含 Key/token/签名 URL/上游原文；downloadHostsMissing
  // 只是布尔，不透出主机清单。entry 缺席（无 Key）时无法核对下载白名单，省略该字段（不谎报）。
  const mediaDiagnostic = () => {
    const declared = channelSpec(spec.id)?.capabilities?.media ?? {}
    const entryModalities = mediaEntry?.modalities ?? {}
    // 已实现模态三源取并：规格能力声明 / 已登记 entry / 媒体目录行的 modality。
    // 无 Key（entry 缺席）时仍可由规格声明或兜底目录行如实给出，不谎报也不漏报。
    const rowModalities = new Set(mediaRows.map(row => row?.modality))
    const audio = declared.audio === true || entryModalities.audio === true || rowModalities.has('audio')
    const video = declared.video === true || entryModalities.video === true || rowModalities.has('video')
    const models = []
    const seenModels = new Set()
    const addModel = (id, name, modality) => {
      if (typeof id !== 'string' || !id || seenModels.has(id)) return
      seenModels.add(id)
      models.push({ id, name: typeof name === 'string' && name ? name : id,
        ...(modality === 'audio' || modality === 'video' ? { modality } : {}) })
    }
    for (const row of mediaRows) addModel(row?.id, row?.name, row?.modality)
    // 无媒体目录的渠道（如云知声）：从已登记 entry 的模型声明补齐，避免「已实现但暂无可用模型」。
    for (const [modality, branch] of [['audio', mediaEntry?.audio], ['video', mediaEntry?.video]]) {
      if (!branch) continue
      const groups = modality === 'audio' ? [branch.tts?.models, branch.asr?.models] : [branch.models]
      for (const group of groups) {
        for (const model of Array.isArray(group) ? group : []) {
          addModel(model?.id, typeof model?.title === 'string' && model.title ? model.title : model?.name, modality)
        }
      }
    }
    if (models.length > 64) models.length = 64
    const downloadHostsMissing = video && mediaEntry
      && resolveAllowedHosts(mediaEntry.video?.download?.allowedHosts, deps.env).size === 0
    return {
      audio, video, models,
      catalogSource: mediaSource,
      catalogError: mediaError === true,
      ...(downloadHostsMissing ? { downloadHostsMissing: true } : {}),
    }
  }

  // ---- 串行写队列：状态/模型写操作按序提交，避免并发写交错 ----------------
  let stateQueue = Promise.resolve()
  const queue = task => {
    const run = stateQueue.then(task, task)
    stateQueue = run.then(() => {}, () => {})
    return run
  }

  // ---- 目录 ---------------------------------------------------------------
  // 目录按 Key 指纹与规格 revision 分作用域：换 Key 或规格后旧 scope 的
  // 内存复用与磁盘缓存都自然读不到。同一 Key 的远端结果 60 秒内复用，
  // 并发请求合并为一个在途任务（catalogJob 不记入 memo，失败可立即重试）。
  let catalogRows = []
  let catalogSource = 'fallback'
  let catalogError = false
  let catalogMemo = null // { scope, at }；仅远端成功的轮次记入
  let catalogJob = null  // { scope, promise }
  let catalogScope = ''  // 始终绑定 catalogRows（包括缓存/兜底，而非只绑定远端成功的 memo）
  let catalogRevision = 0
  let keyRevision = 0 // 丢弃换 Key 前已发起、换 Key 后才完成的凭据读取
  let catalogWrites = Promise.resolve()
  // ---- 媒体目录（与聊天目录同一次原始响应分流，独立缓存 / 回落） ------------
  // 媒体解析失败只回落媒体缓存，不改变聊天目录结果；媒体行不进入聊天 models[]。
  let mediaRows = []
  let mediaSource = 'fallback'
  let mediaError = false
  const mediaFallback = () => Array.isArray(spec.media?.fallback) ? spec.media.fallback : []
  const invalidateCatalog = () => {
    catalogRevision += 1
    catalogMemo = null
    catalogJob = null
  }
  const checkCatalog = revision => {
    if (disposed || revision !== catalogRevision) throw new Error('模型目录已变化，请重试')
  }

  const keyScope = key => key ? createHash('sha256').update(key).digest('hex').slice(0, 12) : ''
  // 缓存与发布使用同一目录身份；限流仍仅属于 Key，不随目录规则升级而消失。
  const catalogScopeOf = fingerprint => fingerprint && spec.catalogRevision ? `${fingerprint}:${spec.catalogRevision}` : fingerprint

  // 上游正文必须在读取过程中限流：先 arrayBuffer/text 再检查上限仍会把超大响应完整读进内存。
  // truncate 用于错误信封，只保留前 cap 字节；普通正文最多读到 cap+1 后立即取消。
  const readResponseBytes = async (response, cap, { truncate = false } = {}) => {
    const reader = response.body?.getReader()
    if (!reader) {
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength > cap) {
        if (!truncate) throw new Error('upstream')
        return bytes.subarray(0, cap)
      }
      return bytes
    }
    const chunks = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!(value instanceof Uint8Array)) throw new Error('upstream')
        const remaining = cap - total
        if (value.byteLength > remaining) {
          const kept = truncate ? remaining : remaining + 1
          if (kept > 0) {
            chunks.push(value.subarray(0, kept))
            total += kept
          }
          if (!truncate) throw new Error('upstream')
          break
        }
        chunks.push(value)
        total += value.byteLength
        if (truncate && total === cap) break
      }
    } finally {
      try { await reader.cancel() } catch {}
      try { reader.releaseLock() } catch {}
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return bytes
  }

  const fetchJson = async (request, { timeoutMs, maxBytes, signal, redirect } = {}) => {
    const deadline = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
    const init = {
      ...(request.method ? { method: request.method } : {}),
      headers: request.headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
      signal: combined,
      ...(redirect ? { redirect } : {}),
    }
    const response = await fetchImpl(request.url, init)
    if (!response.ok) {
      const error = Object.assign(new Error('upstream'), { status: response.status })
      // 只提取上游错误码枚举（如阿里云 `Code`），绝不回显原始正文或密钥。
      try {
        const body = JSON.parse(new TextDecoder().decode(await readResponseBytes(response, MAX_ERROR_BODY_BYTES, { truncate: true })))
        const code = body?.Code ?? body?.code ?? body?.error?.code
        if (typeof code === 'string' && code && code.length <= 64) error.upstreamCode = code
      } catch {}
      throw error
    }
    const cap = Number.isInteger(request.maxBytes) && request.maxBytes > 0
      ? Math.min(request.maxBytes, MAX_CATALOG_BODY) : maxBytes ?? MAX_CATALOG_BODY
    const bytes = await readResponseBytes(response, cap)
    const text = new TextDecoder().decode(bytes)
    return request.responseType === 'text' ? text : JSON.parse(text)
  }

  // 目录补充数据（规格可选 `catalog.supplement`）：上游另有公开的结构化数据（如官网
  // 模型服务列表的输入模态）时取一次，交给 `catalog.parse(json, { supplement })` 按规格
  // 自己的优先级合并。补充失败不影响主目录，只是少了这部分证据。
  const fetchCatalogSupplement = async key => {
    const recipe = spec.catalog.supplement
    if (!recipe || typeof recipe.request !== 'function' || typeof recipe.parse !== 'function') return null
    try {
      const merged = new Map()
      let cursor
      for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
        const json = await fetchJson(recipe.request(key, cursor), { timeoutMs: CATALOG_TIMEOUT_MS, maxBytes: MAX_CATALOG_BODY, redirect: 'error' })
        for (const [id, value] of recipe.parse(json) ?? []) {
          if (typeof id === 'string' && id && !merged.has(id) && value && typeof value === 'object') merged.set(id, value)
        }
        cursor = recipe.next?.(json, cursor)
        if (cursor === undefined || cursor === null) break
      }
      return merged
    } catch { return null }
  }

  const fetchCatalogRemote = async key => {
    const merged = []
    const seen = new Set()
    const mediaMerged = []
    const mediaSeen = new Set()
    let mediaFailed = false
    let cursor
    const supplement = await fetchCatalogSupplement(key)
    for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
      const request = spec.catalog.request(key, cursor)
      const json = await fetchJson(request, { timeoutMs: CATALOG_TIMEOUT_MS, maxBytes: MAX_CATALOG_BODY, redirect: 'error' })
      for (const raw of spec.catalog.parse(json, { supplement }) ?? []) {
        if (!raw || typeof raw.id !== 'string' || !raw.id || raw.id.length > 256 || seen.has(raw.id)) continue
        seen.add(raw.id)
        merged.push({ ...raw, name: typeof raw.name === 'string' && raw.name ? raw.name : readableModelName(raw.id) })
      }
      // 媒体分流：同一份原始响应交媒体解析器；失败只标记媒体错误，不拖累聊天目录。
      if (typeof spec.media?.parseCatalog === 'function') {
        try {
          for (const raw of spec.media.parseCatalog(json) ?? []) {
            if (!raw || typeof raw.id !== 'string' || !raw.id || raw.id.length > 256 || mediaSeen.has(raw.id)) continue
            mediaSeen.add(raw.id)
            mediaMerged.push(raw)
          }
        } catch { mediaFailed = true }
      }
      cursor = spec.catalog.next?.(json)
      if (cursor === undefined || cursor === null) break
    }
    // 请求局部媒体分流结果（不写共享闭包，避免并发轮次互相覆盖）。
    return { rows: merged, media: { rows: mediaMerged, error: mediaFailed } }
  }

  const loadCatalog = async key => {
    const scope = catalogScopeOf(keyScope(key))
    if (scope !== catalogScope) {
      invalidateCatalog()
      catalogScope = scope
      catalogRows = []
      mediaRows = []
    }
    if (!key) {
      catalogRows = Array.isArray(spec.fallback) ? spec.fallback : []
      catalogSource = 'fallback'
      catalogError = false
      mediaRows = mediaFallback()
      mediaSource = 'fallback'
      mediaError = false
      return catalogRows
    }
    if (catalogMemo && catalogMemo.scope === scope && Date.now() - catalogMemo.at < CATALOG_REUSE_MS) {
      // 复用上一轮的目录与来源；远端失败过的轮次保持 catalogError。
      return catalogRows
    }
    if (catalogJob && catalogJob.scope === scope) return catalogJob.promise
    const revision = catalogRevision
    const promise = (async () => {
      let remote = null
      try {
        remote = await fetchCatalogRemote(key)
      } catch {}
      checkCatalog(revision) // 换 Key / 显式刷新已取代本轮，旧响应不得写内存或磁盘。
      const chatRows = remote?.rows ?? null
      // 媒体分流独立结算（传当次快照），不被 chat 空表 fallback 短路丢弃。
      if (remote) await settleMediaRemote(scope, remote.media)
      checkCatalog(revision) // 媒体缓存写盘后也复查代次，旧 Key 迟到响应不得覆盖。
      // 远端成功（含空表）即记复用窗口，避免 refreshMedia / 后续读再拉一次；失败轮不记。
      if (remote) catalogMemo = { scope, at: Date.now() }
      if (chatRows && (chatRows.length > 0 || spec.catalog.fallbackOnEmpty !== true)) {
        catalogRows = chatRows
        catalogSource = 'remote'
        catalogError = false
        if (chatRows.length) {
          catalogWrites = catalogWrites.then(() => saveCatalogCache(catalogFile, chatRows, scope)).catch(() => {})
          await catalogWrites
          checkCatalog(revision)
        }
        return chatRows
      }
      const cached = readCatalogCache(catalogFile, scope)
      if (cached?.length) {
        // `restore` 返回 null 表示该缓存行在当前规则下不再发布（旧缓存可能含已过滤的 id）。
        catalogRows = spec.catalog.restore ? cached.map(spec.catalog.restore).filter(Boolean) : cached
        catalogSource = 'cached'
      } else {
        catalogRows = Array.isArray(spec.fallback) ? spec.fallback : []
        catalogSource = 'fallback'
      }
      // 远端返回空表且规格声明回落内置清单时不算目录报错。
      catalogError = !(chatRows && chatRows.length === 0 && spec.catalog.fallbackOnEmpty === true)
      // 远端整体失败（无快照）才让媒体回落缓存；远端成功时媒体已在上面独立结算，不连带清空。
      if (!remote) { settleMediaFallback(scope); mediaError = true }
      // 失败轮不记入复用窗口：下一次读仍重试远端（仅在途请求合并）。
      return catalogRows
    })()
    catalogJob = { scope, promise }
    try {
      return await promise
    } finally {
      if (catalogJob?.promise === promise) catalogJob = null
    }
  }

  // 媒体目录远端分流结果落内存 + 独立缓存（请求局部）。
  // 部分解析失败优先保成功缓存（不用 fallback 覆盖）；远端成功含空表也写缓存（空表替换旧缓存）。
  async function settleMediaRemote(scope, media) {
    if (!spec.media) return
    // catalog-cache 默认要求 name：媒体行保存前补 name = row.name || row.id。
    const rows = (media?.rows ?? []).map(row => ({ ...row, name: row.name || row.id }))
    if (media?.error) {
      settleMediaFallback(scope)
      mediaError = true
      return
    }
    mediaRows = rows
    mediaSource = 'remote'
    mediaError = false
    catalogWrites = catalogWrites.then(() => saveCatalogCache(mediaCatalogFile, rows, scope, { allowEmpty: true })).catch(() => {})
    await catalogWrites
  }
  function settleMediaFallback(scope) {
    if (!spec.media) return
    // allowEmpty + Array.isArray：远端空表写入的空缓存也是有效缓存（替换旧 fallback）。
    const cached = readCatalogCache(mediaCatalogFile, scope, { allowEmpty: true })
    if (Array.isArray(cached)) { mediaRows = cached; mediaSource = 'cached' }
    else { mediaRows = mediaFallback(); mediaSource = 'fallback' }
  }

  // 模型设置：测试经 deps.modelSettings 注入；默认实现走 apikey-models.js，
  // 惰性加载（文件由并行的渠道规格任务提供，首次使用时才解析）。
  const settingsReady = deps.modelSettings !== undefined
    ? Promise.resolve(deps.modelSettings)
    : import('./apikey-models.js').then(module => module.createApiKeyModelSettings(modelSettingsFile, spec.id,
      { defaultMaxOutput: deps.defaultMaxOutput,
        preserveDeclaredEffort: spec.preserveDeclaredEffort === true,
        normalizeEffort: spec.normalizeEffort }))
  // 默认模块可能尚未就绪：加载失败的拒绝只在使用处抛出，不制造未处理 rejection。
  settingsReady.catch(() => {})
  const settingsOf = () => settingsReady

  const describeRows = async rows => {
    try {
      const listed = await (await settingsOf())?.list(rows)
      if (Array.isArray(listed)) return listed
    } catch {}
    return rows.map(row => ({ ...row, enabled: true }))
  }

  // ---- 适配器发布（refreshRouting 的等价物，模式照 workbuddy.js） ---------
  // 首次注册时建一个 Proxy 作为稳定句柄交给 llm.registerAdapter；之后只换
  // currentAdapter，条件不再满足时释放注册。发布串行化（routingJob），
  // 用签名（scope + enabled + 启用行）去重。
  let releaseAdapter = null
  let currentAdapter = null
  let adapterSignature = ''
  let routingJob = Promise.resolve()
  const unpublishAdapter = () => {
    releaseAdapter?.()
    releaseAdapter = null
    currentAdapter = null
    adapterSignature = ''
  }

  const refreshRouting = () => {
    const run = routingJob.then(async () => {
      const llm = serviceOf(ctx, 'llm')
      if (disposed || typeof llm?.registerAdapter !== 'function') return
      const revision = catalogRevision
      const key = await readKey()
      const fingerprint = keyScope(key)
      const scope = catalogScopeOf(fingerprint)
      const current = () => !disposed && revision === catalogRevision && (!enabled || !key || scope === catalogScope)
      if (!current()) return
      const rows = await describeRows(catalogRows)
      if (!current()) return
      const active = key && enabled ? rows.filter(row => row.enabled === true) : []
      const signature = JSON.stringify([scope, enabled, active])
      if (signature === adapterSignature) return
      try {
        if (active.length) {
          const factory = deps.loadLlmAdapter
            ? await deps.loadLlmAdapter()
            : (await import('./apikey-llm.js')).createApiKeyAdapter
          const createApiKeyAdapter = factory?.createApiKeyAdapter ?? factory
          if (typeof createApiKeyAdapter !== 'function') throw new Error('adapter factory missing')
          if (!current()) return
          const connection = spec.resolveConnection?.(key)
          const adapterSpec = connection ? { ...spec, endpoint: connection.endpoint,
            baseUrl: connection.endpoint + '/compatible-mode/v1' } : spec
          const built = await createApiKeyAdapter({
            spec: adapterSpec,
            rows: active,
            resolveKey: async () => {
              const live = await readKey()
              if (disposed || !enabled || live !== key) return null
              return connection ? connection.apiKey : live
            },
            get: name => serviceOf(ctx, name),
            providerId: spec.providerId ?? spec.id,
            onRateLimit: async hit => {
              if (disposed || key !== await readKey() || disposed || hit.until <= Date.now()) return
              if (rateLimit?.scope === fingerprint && rateLimit.value.until >= hit.until) return
              rateLimit = { scope: fingerprint, value: hit }
              await deps.onRateLimit?.(hit)
            },
          })
          if (!current()) return
          currentAdapter = built.adapter
          if (!releaseAdapter) {
            const delegate = new Proxy(built.adapter, { get(_target, prop) {
              const value = Reflect.get(currentAdapter, prop)
              return typeof value === 'function' ? value.bind(currentAdapter) : value
            } })
            releaseAdapter = llm.registerAdapter(built.providerIds, delegate)
          }
        } else {
          unpublishAdapter()
        }
        adapterSignature = signature
        llm.emitAdaptersUpdated?.()
      } catch (error) {
        logger?.warn?.(`[unified-router] ${spec.id} 模型目录发布失败。`)
        throw error
      }
    })
    routingJob = run.catch(() => {})
    return run
  }

  // ---- 余额 ---------------------------------------------------------------
  const readBalance = async key => {
    if (!spec.balance || !key) return null
    try {
      const requests = spec.balance.requests(key)
      if (!Array.isArray(requests) || !requests.length) return null
      const jsons = await Promise.all(requests.map(request =>
        fetchJson(request, { timeoutMs: BALANCE_TIMEOUT_MS, maxBytes: MAX_BALANCE_BODY })))
      const parsed = spec.balance.parse(jsons)
      if (parsed === null || parsed === undefined) return null
      return { ...parsed, updatedAt: Date.now() }
    } catch {
      return { error: true }
    }
  }

  // ---- 快照 ---------------------------------------------------------------
  const snapshot = async signal => {
    signal?.throwIfAborted()
    if (disposed) throw new Error('请求已结束')
    const credentialTicket = keyRevision
    const key = await readKey()
    if (credentialTicket !== keyRevision) throw new Error('模型目录已变化，请重试')
    const loading = loadCatalog(key)
    const revision = catalogRevision
    const rows = await loading
    checkCatalog(revision)
    if (enabled || releaseAdapter) await refreshRouting().catch(() => {})
    if (spec.tools) await refreshTools().catch(() => {})
    // 本轮已 loadCatalog 并结算（含失败轮），refreshMedia 消费该快照不再拉取。
    if (spec.media) await refreshMedia({ loaded: true, key }).catch(() => {})
    const models = await describeRows(rows)
    let sessionTicket = consoleSessionRevision
    const consoleSessionRead = await readConsoleSession()
    let consoleSession = consoleSessionRead.value
    const fetchConsole = (request, sig) => fetchJson(request, {
      signal: sig, timeoutMs: BALANCE_TIMEOUT_MS, maxBytes: MAX_BALANCE_BODY, redirect: 'error',
    })
    const persistRenewedConsoleSession = async (expectedRevision, value) => {
      await queue(async () => {
        signal?.throwIfAborted()
        if (disposed || expectedRevision !== consoleSessionRevision) {
          const changed = new Error('控制台会话已变化，请重试')
          changed.code = 'console_session_changed'
          throw changed
        }
        const service = credentials()
        if (!service || typeof service.set !== 'function') throw new Error('凭据服务不可用')
        await service.set(spec.consoleCredentialRef, value)
        consoleSessionRevision++
        sessionTicket = consoleSessionRevision
      })
    }
    let consoleRefreshAttempted = false
    if (consoleSession && typeof spec.consoleSessionNeedsRefresh === 'function' && spec.consoleSessionNeedsRefresh(consoleSession)) {
      consoleRefreshAttempted = true
      try {
        const renewed = await spec.refreshConsoleSession(consoleSession, fetchConsole, signal)
        if (renewed && renewed !== consoleSession) {
          await persistRenewedConsoleSession(sessionTicket, renewed)
          consoleSession = renewed
        }
      } catch (error) {
        if (error?.code === 'console_session_changed') throw error
        signal?.throwIfAborted()
      }
    }
    const [balance, quotaResult] = await Promise.all([
      readBalance(key),
      key ? readApiKeyQuota(spec, fetchConsole, signal, deps.env, consoleSession, key, {
        consoleRefreshAttempted,
      }) : null,
    ])
    let quota = quotaResult
    signal?.throwIfAborted()
    checkCatalog(revision) // 额度也绑定这把 Key；不能把旧余额拼到新目录上。
    if (sessionTicket !== consoleSessionRevision) throw new Error('控制台会话已变化，请重试')
    if (typeof quota?.consoleSession === 'string' && quota.consoleSession) {
      const renewed = quota.consoleSession
      if (renewed !== consoleSession) {
        try { await persistRenewedConsoleSession(sessionTicket, renewed) } catch (error) {
          if (error?.code === 'console_session_changed') throw error
          signal?.throwIfAborted()
        }
        consoleSession = renewed
      }
      const { consoleSession: _omit, ...publicQuota } = quota
      quota = publicQuota
    }
    return {
      hasKey: !!key,
      enabled,
      registered: releaseAdapter !== null,
      catalogSource,
      catalogError,
      updatedAt: Date.now(),
      models,
      balance,
      quota,
      rateLimit: key && rateLimit?.scope === keyScope(key) && rateLimit.value.until > Date.now() ? rateLimit.value : null,
      ...(spec.tools ? { toolsSupported: true, toolsEnabled, toolsRegistered: releaseTools !== null } : {}),
      // 媒体诊断（可选）：仅 spec.media 渠道；字段缺席时客户端不报错（旧宿主/共用模式兼容）。
      ...(spec.media ? { media: mediaDiagnostic() } : {}),
      ...(spec.consoleCredentialRef ? { hasConsoleSession: !!consoleSession, consoleLoginUrl: activeConsoleLoginUrl || null } : {}),
      // 私有身份标记只供设置快照判断能否沿用上次实测额度；公开投影会剔除。
      // 凭据服务暂时不可读与「确实没有会话」必须区分，否则重启时会误清旧读数。
      ...(spec.consoleCredentialRef && key ? { quotaScope: createHash('sha256').update(key).digest('hex') + ':' + (
        consoleSessionRead.readable
          ? consoleSession ? createHash('sha256').update(spec.consoleSessionIdentity?.(consoleSession) ?? consoleSession).digest('hex') : 'none'
          : 'unreadable'
      ) } : {}),
      // 控制台 Web 页面地址：UI「打开控制台」链接。从规格透出，客户端不再维护一份
      // 渠道 id → URL 的映射表（那张表是第二份真源，加渠道时必漏）。
      // keyQuota 渠道（Step Plan）同样声明 consoleUrl：控制台会话是可选增强入口。
      ...((spec.consoleQuota ?? spec.keyQuota)?.consoleUrl ? { consoleQuotaUrl: (spec.consoleQuota ?? spec.keyQuota).consoleUrl } : {}),
    }
  }

  // ---- 写操作 -------------------------------------------------------------
  //
  // ⚠️ 「已保存」与「已发布」是两件事，返回值必须分开表达。
  //
  // 真实事故：`setKey()` 先写凭据、再 `refreshRouting()`；后者失败（宿主
  // `llm.emitAdaptersUpdated()` 抛错、适配器工厂异常等）会让整个 `setKey`
  // 抛错，于是凭据**已经落盘**而界面报「操作失败」。用户按提示重填一遍，
  // 仍然失败 —— 表现为「API Key 无法保存」，但根因在发布环节。
  // 现在的规则：凭据写成功即返回成功（`hasApiKey` + `published` 标记），
  // 发布失败只记警告并把 `published: false` 带回界面，由界面提示「已保存，
  // 但模型提供方未能刷新」。
  const setKey = async (payload, signal) => {
    const apiKey = payload.apiKey
    if (typeof apiKey !== 'string') throw new Error('API Key 无效')
    // 粘贴常带首尾空白/换行，trim 后仍含内部空白（含全角空格）的 Key 必然鉴权失败，
    // 保存前就拒绝，避免把坏 Key 存进凭据后推理一直 401/403。
    const trimmed = apiKey.trim()
    if (!trimmed || trimmed.length > MAX_API_KEY || /\s/.test(trimmed)) throw new Error('API Key 无效')
    // 渠道专属形态校验（如百炼按量的「工作空间 ID:API Key」）。失败文案是
    // 渠道自己的输入提示，不含 Key 原文。
    spec.resolveConnection?.(trimmed)
    signal?.throwIfAborted()
    return queue(async () => {
      signal?.throwIfAborted()
      if (disposed) throw new Error('请求已结束')
      const previous = await readKey()
      await writeKey(trimmed)
      // 到这里凭据已经落盘：即使调用方这时取消，仍须失效旧目录并同步适配器。
      let published = true
      try {
        if (previous !== trimmed) {
          keyRevision += 1
          rateLimit = null
          invalidateCatalog()
          // 先撤掉旧套餐，再拉新目录。新目录装配失败也不能留着旧的已注册目录。
          if (releaseAdapter) {
            unpublishAdapter()
            serviceOf(ctx, 'llm')?.emitAdaptersUpdated?.()
          }
        }
        await loadCatalog(trimmed)
        await refreshRouting()
        if (spec.tools) await refreshTools().catch(() => {})
        if (spec.media) await refreshMedia({ loaded: true, key: trimmed }).catch(() => {})
      } catch (error) {
        published = false
        logger?.warn?.(`[unified-router] ${spec.id} API Key 已保存，但模型目录/提供方刷新失败。`)
      }
      signal?.throwIfAborted()
      return { hasApiKey: (await readKey()) !== null, published }
    })
  }

  const setEnabled = async (payload, signal) => {
    if (typeof payload.enabled !== 'boolean') throw new Error('渠道开关无效')
    const value = payload.enabled
    signal?.throwIfAborted()
    return queue(async () => {
      signal?.throwIfAborted()
      if (disposed) throw new Error('请求已结束')
      const previous = enabled
      if (value !== enabled) {
        enabled = value
        await writeState()
      }
      try {
        // 启用前尽量让目录就绪：注册条件要求至少一个启用行。
        if (value && !catalogRows.length) await loadCatalog(await readKey())
        await refreshRouting()
      } catch (error) {
        enabled = previous
        await writeState().catch(() => {})
        await refreshRouting().catch(() => {})
        throw new Error('模型提供方未能启用')
      }
      signal?.throwIfAborted()
      return { enabled: value, providerRegistered: releaseAdapter !== null }
    })
  }

  // 模型写：先保存完整原始覆盖映射，再落盘并发布。发布失败时按原快照整体
  // replace，而不是回放 setModelParams 的 merge 逆操作（空原参数无法校验，
  // merge 也删不掉本次新增字段）。
  const changeModels = async (method, payload, signal) => {
    return queue(async () => {
      signal?.throwIfAborted()
      if (disposed) throw new Error('请求已结束')
      await loadCatalog(await readKey())
      const settings = await settingsOf()
      const before = await settings.snapshot()
      const afterRows = await settings.change(method, payload, () => catalogRows, signal)
      if (!Array.isArray(afterRows)) throw new Error('模型设置更新失败')
      try {
        await refreshRouting()
      } catch {
        try { await settings.restore(before) } catch {
          logger?.warn?.(`[unified-router] ${spec.id} 模型设置回滚失败。`)
        }
        await refreshRouting().catch(() => {})
        throw new Error('模型设置更新失败')
      }
      if (method === 'apikey.resetModels') {
        return { enabledModelIds: afterRows.filter(row => row.enabled === true).map(row => row.id) }
      }
      const row = afterRows.find(item => item.id === payload.modelId)
      if (!row) throw new Error('模型设置更新失败')
      if (method === 'apikey.setModelEnabled') return { modelId: row.id, enabled: row.enabled === true }
      const { id: modelId, name, enabled: _enabled, ...rest } = row
      return { modelId, ...rest }
    })
  }

  // ---- 控制台会话写操作与浏览器登录 ---------------------------------------
  let activeConsoleLogin = null
  let activeConsoleLoginUrl = ''
  // clear / set / dispose 使旧浏览器登录的迟到写回失效。
  let consoleLoginGeneration = 0

  // 会话有效性验证：规格声明 `verify` 时走规格逻辑，否则默认 GET verifyUrl 判断 errorCode/code === '0'。
  const verifyConsoleSession = async (cookie, signal) => {
    const fetchConsole = (req, sig) => fetchJson(req, {
      signal: sig, timeoutMs: BALANCE_TIMEOUT_MS, maxBytes: MAX_BALANCE_BODY, redirect: 'error',
    })
    if (typeof spec.consoleLogin?.verify === 'function') {
      return Boolean(await spec.consoleLogin.verify(cookie, fetchConsole, signal))
    }
    const headers = { cookie }
    const xsrf = cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/)?.[1]
    if (xsrf) headers['x-xsrf-token'] = decodeURIComponent(xsrf)
    const json = await fetchConsole({ url: spec.consoleLogin.verifyUrl, headers }, signal)
    return String(json?.errorCode ?? json?.code) === '0' && json?.result != null
  }

  const setConsoleSession = async (payload, signal) => {
    if (!spec.consoleCredentialRef) throw new Error('不支持此渠道')
    const cookie = normalizeConsoleCookieInput(payload.cookie)
    if (!cookie || cookie.length > 8192 || /[\r\n]/.test(cookie)) throw new Error('控制台凭据无效')
    signal?.throwIfAborted()
    const generation = ++consoleLoginGeneration
    const previousLogin = activeConsoleLogin
    activeConsoleLogin = null
    previousLogin?.abort()
    activeConsoleLoginUrl = ''
    return queue(async () => {
      signal?.throwIfAborted()
      if (disposed) throw new Error('请求已结束')
      if (generation !== consoleLoginGeneration) throw new Error('控制台会话已变化，请重试')
      let verified = false
      try { verified = await verifyConsoleSession(cookie, signal) }
      catch (error) { if (error?.userMessage) throw new Error(error.userMessage) }
      if (!verified) throw new Error('控制台会话无效或已过期')
      signal?.throwIfAborted()
      if (generation !== consoleLoginGeneration) throw new Error('控制台会话已变化，请重试')
      await writeConsoleSession(cookie)
      return { hasConsoleSession: true }
    })
  }

  const clearConsoleSession = async (_payload, signal) => {
    if (!spec.consoleCredentialRef) throw new Error('不支持此渠道')
    signal?.throwIfAborted()
    const generation = ++consoleLoginGeneration
    const previousLogin = activeConsoleLogin
    activeConsoleLogin = null
    previousLogin?.abort()
    activeConsoleLoginUrl = ''
    return queue(async () => {
      signal?.throwIfAborted()
      if (disposed) throw new Error('请求已结束')
      if (generation !== consoleLoginGeneration) throw new Error('控制台会话已变化，请重试')
      try {
        await unsetConsoleSession()
      } catch {
        logger?.warn?.(`[unified-router] ${spec.id} 控制台会话清除失败。`)
        throw new Error('控制台会话清除失败，请重试')
      }
      return { hasConsoleSession: false }
    })
  }

  // Cookie 候选判据（三条登录路径共用）：域白名单挑选 → 会话验证 → 延迟复验。
  // 登录成功瞬间服务端可能换发会话 ID（session fixation 防护），浏览器 cookie jar
  // 更新有延迟：首次 verify 通过的可能是换发前短暂仍有效的旧 ID。记录候选并延迟
  // 复验——下一轮收割（1.5s 后）拿到同一会话且仍有效才接受。
  const createConsoleCookieMatcher = loginSignal => {
    const domains = Array.isArray(spec.consoleLogin.cookieDomains) && spec.consoleLogin.cookieDomains.length
      ? spec.consoleLogin.cookieDomains : [spec.consoleLogin.cookieDomain]
    const now = deps.consoleClock ?? Date.now
    let pendingConsoleCookie = null
    return async cookies => {
      const cookie = selectConsoleCookies(cookies, domains, spec.consoleLogin)
      if (!cookie || !(await verifyConsoleSession(cookie, loginSignal).catch(() => false))) {
        pendingConsoleCookie = null
        return null
      }
      if (pendingConsoleCookie?.cookie === cookie) {
        return now() - pendingConsoleCookie.at >= 1500 ? cookie : null
      }
      pendingConsoleCookie = { cookie, at: now() }
      return null
    }
  }

  const commitConsoleSession = (harvested, loginSignal, generation) => queue(async () => {
    loginSignal.throwIfAborted()
    if (disposed || generation !== consoleLoginGeneration) throw new Error('请求已结束')
    await writeConsoleSession(harvested)
    return { signedIn: true, hasConsoleSession: true }
  })

  // 浏览器登录：三条路径共用同一套验证与写回链路，单飞 + onUrl 照 managed.login。
  // - 缺省：桌面独立临时 Profile Chromium，CDP 收割 Cookie；
  // - proxy：手机主路径，回环反代官方登录页，代理层收割 Set-Cookie（不需要本机浏览器）。
  // - relay：跨域 SSO 在本机无头浏览器完成，设置页 / 系统浏览器只显示回环转接画面。
  // 路径开关是规格能力声明（channel-specs 的 capabilities），不按渠道名分支。
  // 未声明 consoleRelayLogin 的渠道不接转接（如白鹿 cap 的 PoW 过不了合成输入）。
  const consoleLogin = async (payload, signal) => {
    if (!spec.consoleLogin) throw new Error('不支持此渠道')
    // 只声明 verify、没有登录页 url 的渠道没有可收割的页面：明确引导粘贴，
    // 不启动浏览器空等。
    if (!spec.consoleLogin.url) throw new Error('该渠道不支持浏览器登录，请粘贴控制台会话')
    if (activeConsoleLogin) throw new Error('已有登录正在进行')
    const method = payload?.method
    if (method !== undefined && method !== 'proxy' && method !== 'relay') throw new Error('不支持此操作')
    const caps = channelSpec(spec.id)?.capabilities ?? {}
    if (method === 'proxy' && !caps.consoleProxyLogin) throw new Error('不支持此操作')
    if (method === 'relay' && !caps.consoleRelayLogin) throw new Error('不支持此操作')
    const generation = ++consoleLoginGeneration
    const controller = new AbortController()
    activeConsoleLogin = controller
    const loginSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const matcher = createConsoleCookieMatcher(loginSignal)
    const timeoutMs = 10 * 60_000
    const onUrl = url => {
      if (!disposed && !loginSignal.aborted && activeConsoleLogin === controller && generation === consoleLoginGeneration) {
        activeConsoleLoginUrl = url
      }
    }
    let manualLoginUrl = ''
    try {
      let harvested = null
      if (method === 'relay') {
        const { startConsoleRelayLogin } = deps.consoleRelayLogin
          ? { startConsoleRelayLogin: deps.consoleRelayLogin }
          : await import('./console-relay-login.js')
        const relay = await startConsoleRelayLogin({
          url: spec.consoleLogin.url, cookieUrls: spec.consoleLogin.cookieUrls,
          matchCookies: matcher, signal: loginSignal, timeoutMs, onUrl, fetchImpl,
          relays: deps.relays,
          title: `${spec.title} · 官方登录`,
        })
        try { harvested = await relay.result } finally { relay.dispose() }
      } else if (method === 'proxy') {
        const { startConsoleProxyLogin } = deps.consoleProxyLogin
          ? { startConsoleProxyLogin: deps.consoleProxyLogin }
          : await import('./console-proxy-login.js')
        const proxy = await startConsoleProxyLogin({
          url: spec.consoleLogin.url, matchCookies: matcher, signal: loginSignal, timeoutMs, onUrl, fetchImpl,
        })
        try { harvested = await proxy.result } finally { proxy.dispose() }
      } else {
        const { launchIsolatedBrowserCookieLogin } = deps.browserLogin
          ? { launchIsolatedBrowserCookieLogin: deps.browserLogin }
          : await import('./browser-login.js')
        harvested = await launchIsolatedBrowserCookieLogin({
          url: spec.consoleLogin.url,
          cookieUrls: spec.consoleLogin.cookieUrls,
          signal: loginSignal,
          fetchImpl,
          onUrl,
          onUnavailable(url) { manualLoginUrl = url },
          matchCookies: matcher,
        })
      }
      loginSignal.throwIfAborted()
      if (!harvested) return { signedIn: false }
      return await commitConsoleSession(harvested, loginSignal, generation)
    } catch (error) {
      if (generation !== consoleLoginGeneration || loginSignal.aborted) throw error
      if (manualLoginUrl) return { signedIn: false, manual: true, consoleLoginUrl: manualLoginUrl }
      throw error
    } finally {
      if (activeConsoleLogin === controller) {
        activeConsoleLoginUrl = ''
        activeConsoleLogin = null
      }
    }
  }

  const setToolsEnabled = async (payload, signal) => {
    if (!spec.tools) throw new Error('不支持此渠道')
    if (typeof payload.enabled !== 'boolean') throw new Error('工具开关无效')
    const value = payload.enabled
    signal?.throwIfAborted()
    return queue(async () => {
      signal?.throwIfAborted()
      if (disposed) throw new Error('请求已结束')
      if (value && !(await readKey())) throw new Error('请先配置 API Key')
      const previous = toolsEnabled
      toolsEnabled = value
      try {
        await writeState()
        await refreshTools()
        // 工具开关变化重建媒体 entry（消费当前快照，不拉取）；通知**无条件**触发，不依赖 refreshMedia 签名命中。
        if (spec.media) {
          await refreshMedia({ loaded: true, key: await readKey() }).catch(() => {})
          try { deps.onMediaChanged?.() } catch (error) { logger?.warn?.(`[unified-router] ${spec.id} 媒体变更通知失败。`) }
        }
      } catch (error) {
        toolsEnabled = previous
        await writeState().catch(() => {})
        await refreshTools().catch(() => {})
        throw new Error(value ? '能力工具未能启用' : '能力工具未能关闭')
      }
      signal?.throwIfAborted()
      return { toolsEnabled, toolsRegistered: releaseTools !== null }
    })
  }

  const call = async (method, payload = {}, signal) => {
    if (!APIKEY_METHODS.has(method)) throw new Error('不支持此操作')
    if (disposed) throw new Error('请求已结束')
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.provider !== spec.id) {
      throw new Error('不支持此渠道')
    }
    signal?.throwIfAborted()
    if (method === 'apikey.snapshot') return payload.localOnly === true
      ? { consoleLoginUrl: activeConsoleLoginUrl || null } : snapshot(signal)
    if (method === 'apikey.setKey') return setKey(payload, signal)
    if (method === 'apikey.setEnabled') return setEnabled(payload, signal)
    if (method === 'apikey.setToolsEnabled') return setToolsEnabled(payload, signal)
    if (method === 'apikey.setConsoleSession') return setConsoleSession(payload, signal)
    if (method === 'apikey.clearConsoleSession') return clearConsoleSession(payload, signal)
    if (method === 'apikey.consoleLogin') return consoleLogin(payload, signal)
    if (MODEL_WRITE_METHODS.has(method)) return changeModels(method, payload, signal)
    throw new Error('不支持此操作')
  }

  return {
    call,
    // 与 call('apikey.snapshot') 等价：内部补齐 provider 走同一入口。
    collectSnapshot: signal => call('apikey.snapshot', { provider: spec.id }, signal),
    invalidate: invalidateCatalog,
    // 媒体窄接口（不进 RPC 白名单，不改 snapshot）：装配层据此注册媒体 provider。
    resolveMediaContext,
    readMediaCatalog,
    dispose() {
      if (disposed) return
      disposed = true
      consoleLoginGeneration += 1
      try { activeConsoleLogin?.abort() } catch {}
      activeConsoleLogin = null
      activeConsoleLoginUrl = ''
      try { releaseTools?.() } catch {}
      releaseTools = null
      try { releaseMedia?.() } catch {}
      releaseMedia = null
      mediaEntry = null
      try { releaseAdapter?.() } catch {}
      releaseAdapter = null
      currentAdapter = null
    },
  }
}
