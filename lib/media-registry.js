// 音频 / 视频媒体提供方注册表（host-only，纯数据，无 Node 依赖、无网络）。
//
// 与 image-registry.js 同一分层纪律：渠道只把「自己会做哪种媒体」声明成**数据**
// （模型、请求构造、响应解析、下载白名单），共享执行器（media-tools.js）汇总成
// 按模态收敛的工具（audio_generate / audio_transcribe / video_generate /
// video_task_status），不按渠道线性注册工具，也不认识任何渠道名。
//
// 图像继续走 image-registry.js；本注册表只处理 audio / video 两个模态。
// 设计契约见 docs/NON-TEXT-MODEL-INTEGRATION-DESIGN.md §6。
import { CHANNEL_SPECS } from './channel-specs.js'

const registry = new Map()

const MODALITIES = ['audio', 'video']
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
// 候选按规格表顺序确定，不按异步注册时序（审查 P1-4）；规格表外的 fixture 排在最后。
const specOrder = id => {
  const index = CHANNEL_SPECS.findIndex(spec => spec.id === id)
  return index < 0 ? Number.MAX_SAFE_INTEGER : index
}

/** 某模态 + 操作下可用的模型清单（video 无子操作；audio 分 tts / asr）。 */
export function mediaModelsOf(entry, modality, operation) {
  if (modality === 'video') return Array.isArray(entry?.video?.models) ? entry.video.models : []
  if (modality === 'audio') {
    const branch = operation === 'asr' ? entry?.audio?.asr : entry?.audio?.tts
    return Array.isArray(branch?.models) ? branch.models : []
  }
  return []
}

/**
 * 登记一个媒体提供方。形状严格按设计 §6.2；非法声明直接拒绝（fail-closed）。
 * @returns {() => void} 幂等注销函数（只撤销本次登记的那份声明）。
 */
export function registerMediaProvider(entry) {
  const id = typeof entry?.id === 'string' ? entry.id : ''
  if (!id || id.length > 64) throw new Error('媒体提供方声明无效')
  if (!isRecord(entry.modalities) || !MODALITIES.some(m => entry.modalities[m] === true)) {
    throw new Error('媒体提供方声明无效')
  }
  if (typeof entry.resolveContexts !== 'function' || typeof entry.isEnabled !== 'function') {
    throw new Error('媒体提供方声明无效')
  }
  const modalities = Object.freeze({ audio: entry.modalities.audio === true, video: entry.modalities.video === true })
  const frozen = Object.freeze({
    id,
    title: typeof entry.title === 'string' && entry.title ? entry.title : id,
    modalities,
    resolveContexts: entry.resolveContexts,
    isEnabled: entry.isEnabled,
    ...(entry.audio ? { audio: entry.audio } : {}),
    ...(entry.video ? { video: entry.video } : {}),
    ...(entry.speech ? { speech: entry.speech } : {}),
  })
  registry.set(id, frozen)
  return () => { if (registry.get(id) === frozen) registry.delete(id) }
}

/** 当前登记的全部提供方（可按模态过滤；顺序即登记顺序）。 */
export function listMediaProviders(modality) {
  const all = [...registry.values()]
  if (modality === undefined) return all
  return all.filter(entry => entry.modalities[modality] === true)
}

/**
 * 当前**可用**的媒体提供方： isEnabled(modality) 为真且能解析出至少一个带稳定身份的鉴权上下文。
 * 逐个顺序解析（渠道数量少）；解析失败 / 无身份的渠道静默跳过，不进入付费候选。
 * @param {'audio'|'video'} modality
 * @param {{ operation?: 'tts'|'asr'|'video' }} [options]
 * @returns {Promise<Array<{ entry, contexts, models }>>}
 */
export async function listUsableMediaProviders(modality, options = {}) {
  if (!MODALITIES.includes(modality)) return []
  const operation = options.operation ?? (modality === 'video' ? 'video' : 'tts')
  const usable = []
  for (const entry of registry.values()) {
    if (entry.modalities[modality] !== true) continue
    try {
      if (entry.isEnabled(modality) !== true) continue
      const resolved = await entry.resolveContexts()
      const contexts = (Array.isArray(resolved) ? resolved : []).filter(ctx => isRecord(ctx) && typeof ctx.id === 'string' && ctx.id)
      if (!contexts.length) continue
      const models = mediaModelsOf(entry, modality, operation).filter(model => isRecord(model) && typeof model.id === 'string' && model.id)
      if (!models.length) continue
      usable.push({ entry, contexts, models })
    } catch { /* 凭据 / 开关读失败按「不可用」处理 */ }
  }
  // 按规格表顺序稳定排序（同序保持登记顺序），默认候选与付费顺序不受懒加载时序影响。
  return usable.sort((a, b) => specOrder(a.entry.id) - specOrder(b.entry.id))
}

/**
 * 从可用提供方里按 `provider/model` 选一个（省略时用第一个可用模型）。
 * 显式传空串 / 错型不静默降级到另一个计费模型（与 pickImageProvider 同口径）。
 * @param {Array<{ entry, contexts, models }>} usable
 * @param {string|undefined} requested
 * @param {(entry, model) => boolean} [predicate] 额外过滤（如模式 / 输入形态兼容）
 * @returns {{ entry, model, context }|null}
 */
export function pickMediaProvider(usable, requested, predicate) {
  const text = typeof requested === 'string' ? requested.trim() : ''
  if (requested !== undefined && !text) return null
  const slash = text.indexOf('/')
  const providerId = slash > 0 ? text.slice(0, slash) : ''
  const modelId = slash > 0 ? text.slice(slash + 1) : text
  for (const item of Array.isArray(usable) ? usable : []) {
    if (providerId && item.entry.id !== providerId) continue
    for (const model of item.models) {
      if (requested !== undefined && model.id !== modelId) continue
      if (typeof predicate === 'function' && predicate(item.entry, model) !== true) continue
      const context = item.contexts[0]
      if (!context) continue
      return { entry: item.entry, model, context }
    }
  }
  return null
}

/** 仅供测试：清空注册表。 */
export function __resetMediaProviders() {
  registry.clear()
}