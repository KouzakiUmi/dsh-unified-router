// 持久媒体播放绑定：音频 / 视频完成后创建 done 绑定，与临时任务记录分离。
//
// 布局：<dir>/media-bindings/<mediaId>.json
// 纪律（设计 §9.2 / 审查 P0-4、P1-2、追加 7）：
// - 音频直接创建 done 绑定；视频完成后创建绑定（mediaId = taskId）。
// - 清理视频任务记录**不删除**媒体绑定；历史卡片继续可播放。
// - capability token 原文只经 presentationMeta 交客户端，记录只存 sha256 hash。
// - 支持受控补发：记录多个 token hash，旧 token 保持有效；done 任务经原会话可补发新 mediaUrl
//   （解决重启后内存 token 丢失、无播放入口）。补发只验会话归属，不依赖当前 Key。
// - 播放只验媒体绑定 + 会话 + token，不依赖当前 Key / 任务记录是否存在。
// - 0600/0700；排他 wx 创建，不覆盖；token 比对用 timingSafeEqual。
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withPathLock } from './automation-journal.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const HASH = /^[0-9a-f]{64}$/
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const sha256 = value => createHash('sha256').update(value).digest('hex')

const SAFE_MEDIA_MIME = /^(?:audio|video)\/[a-z0-9.+-]+$/i
const isSafeMediaMime = (value, modality) => {
  if (typeof value !== 'string' || !SAFE_MEDIA_MIME.test(value)) return false
  return modality ? value.toLowerCase().startsWith(modality + '/') : true
}

function sanitizeBinding(value) {
  if (!isRecord(value) || value.version !== 1) return null
  if (typeof value.mediaId !== 'string' || !UUID.test(value.mediaId)) return null
  if (typeof value.sessionId !== 'string' || !value.sessionId || value.sessionId.length > 256) return null
  if (value.modality !== 'audio' && value.modality !== 'video') return null
  if (value.state !== 'done') return null
  if (!isSafeMediaMime(value.mediaType, value.modality)) return null
  // 多 token hash（受控补发）；兼容旧单 tokenHash 记录。
  const hashes = Array.isArray(value.tokenHashes) ? value.tokenHashes.filter(h => typeof h === 'string' && HASH.test(h))
    : (typeof value.tokenHash === 'string' && HASH.test(value.tokenHash) ? [value.tokenHash] : [])
  if (!hashes.length) return null
  const attachment = value.attachment
  if (!isRecord(attachment) || typeof attachment.attachmentId !== 'string' || !attachment.attachmentId) return null
  const record = {
    version: 1, mediaId: value.mediaId, sessionId: value.sessionId, modality: value.modality,
    state: 'done', mediaType: value.mediaType.slice(0, 128), tokenHashes: [...new Set(hashes)],
    attachment: { attachmentId: attachment.attachmentId, bytes: Number.isSafeInteger(attachment.bytes) ? attachment.bytes : 0 },
    createdAt: Number.isFinite(value.createdAt) ? value.createdAt : 0,
  }
  if (typeof attachment.name === 'string' && attachment.name) record.attachment.name = attachment.name.slice(0, 256)
  return record
}

export function createMediaBindings({ dir, now = Date.now } = {}) {
  if (!dir) throw new Error('媒体绑定目录未配置')
  const root = join(dir, 'media-bindings')
  const pathOf = mediaId => join(root, mediaId + '.json')

  async function read(mediaId) {
    if (typeof mediaId !== 'string' || !UUID.test(mediaId)) return null
    try { return sanitizeBinding(JSON.parse(await readFile(pathOf(mediaId), 'utf8'))) } catch { return null }
  }

  async function publish(path, record) {
    await mkdir(root, { recursive: true, mode: 0o700 })
    const temp = path + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(temp, JSON.stringify(record), { mode: 0o600 })
      await rename(temp, path)
    } finally { await unlink(temp).catch(() => {}) }
  }

  /**
   * 创建 done 媒体绑定（createMediaBinding 契约，供 unisound-tools / 视频完成调用）。
   * 已存在同 mediaId 时返回原记录（token:null，原文不可恢复），不覆盖。
   * @returns {Promise<{ mediaId: string, token: string|null, record: object }>}
   */
  async function create({ sessionId, modality, mediaType, attachment, mediaId }) {
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256) throw new Error('会话身份缺失')
    if (modality !== 'audio' && modality !== 'video') throw new Error('媒体模态无效')
    if (!isSafeMediaMime(mediaType, modality)) throw new Error('媒体类型无效')
    if (!isRecord(attachment) || typeof attachment.attachmentId !== 'string' || !attachment.attachmentId) throw new Error('媒体附件无效')
    const id = typeof mediaId === 'string' && UUID.test(mediaId) ? mediaId : randomUUID()
    const path = pathOf(id)
    return withPathLock(path, async () => {
      const existing = await read(id)
      if (existing) return { mediaId: id, token: null, record: existing }
      const token = randomBytes(32).toString('hex')
      const record = sanitizeBinding({
        version: 1, mediaId: id, sessionId, modality, state: 'done', mediaType,
        attachment, tokenHashes: [sha256(token)], createdAt: now(),
      })
      if (!record) throw new Error('媒体绑定创建失败')
      await mkdir(root, { recursive: true, mode: 0o700 })
      const temp = path + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx' })
        await rename(temp, path)
      } finally { await unlink(temp).catch(() => {}) }
      return { mediaId: id, token, record }
    })
  }

  /**
   * 受控补发 token：仅原会话、仅 done 绑定。追加新 token hash（旧 token 保持有效），
   * 返回新 token 原文供 presentationMeta 重建 mediaUrl（重启后无播放入口的恢复路径）。
   * @returns {Promise<{ mediaId, token, record }|null>}
   */
  async function reissue({ mediaId, sessionId }) {
    const path = pathOf(mediaId)
    return withPathLock(path, async () => {
      const record = await read(mediaId)
      if (!record || record.state !== 'done') return null
      if (typeof sessionId !== 'string' || record.sessionId !== sessionId) return null
      const token = randomBytes(32).toString('hex')
      // 保留全部原始 hash（不截断，旧历史卡持续有效），去重避免重复补发累积。
      const tokenHashes = [...new Set([...record.tokenHashes, sha256(token)])]
      const next = sanitizeBinding({ ...record, tokenHashes })
      if (!next) return null
      await publish(path, next)
      return { mediaId, token, record: next }
    })
  }

  /**
   * 播放授权校验：绑定存在 + state done + sessionId 一致 + token hash 匹配任一（常量时间）。
   * 任一不满足返回 null（路由据此拒绝，不降级为公开 URL）。
   */
  async function verify({ mediaId, sessionId, token }) {
    const record = await read(mediaId)
    if (!record || record.state !== 'done') return null
    if (typeof sessionId !== 'string' || record.sessionId !== sessionId) return null
    if (typeof token !== 'string' || !HASH.test(token)) return null
    const provided = Buffer.from(sha256(token), 'hex')
    const matched = record.tokenHashes.some(hash => {
      const expected = Buffer.from(hash, 'hex')
      return provided.length === expected.length && timingSafeEqual(provided, expected)
    })
    return matched ? record : null
  }

  return { create, read, verify, reissue, root }
}

export { sanitizeBinding }