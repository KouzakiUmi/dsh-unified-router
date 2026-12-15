// 视频提交意图账本：POST 前按 provider + sessionId + rootCallId 持久预留，防重复计费。
//
// 布局：<dir>/media-intents/<provider>/<sessionHash>/<sha256(rootCallId)>.json
// 铁律（设计 §9.3 / 审查 P0-1）：
// - intent 在创建 POST **之前**落盘，状态先为 submitting，分配本地 mediaId 与幂等键。
// - 同一次执行重入（同 rootCallId）返回**同一** mediaId，绝不第二次预留 / 提交。
// - 远程回执先落盘再轮询；结果不明（POST 可能已出站但无远程关联）转 submission-unknown，
//   **只查不重发**。provider 不支持按幂等键反查时保持 submission-unknown。
// - 0600 文件 / 0700 目录；创建用临时文件 + 排他 link，更新用临时文件 + rename。
// - 不存 Key / OAuth token / 签名 URL / 完整提示词；只存 credentialScope 与 promptHash。
import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withPathLock } from './automation-journal.js'

const hashId = value => createHash('sha256').update(String(value)).digest('hex')
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const PROVIDER_NAME = /^[a-z0-9][a-z0-9-]*$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// 意图状态：submitting（已预留未确认回执）→ pending（有远程回执）；
// submission-unknown（可能已出站但无远程关联，禁止自动重提）；其余终态由任务账本承担。
const INTENT_STATES = new Set(['submitting', 'pending', 'submission-unknown', 'failed', 'done', 'canceled', 'task-expired'])

function sanitizeRecord(value) {
  if (!isRecord(value) || value.version !== 1) return null
  if (typeof value.id !== 'string' || !UUID.test(value.id)) return null
  if (typeof value.provider !== 'string' || !PROVIDER_NAME.test(value.provider)) return null
  if (typeof value.sessionId !== 'string' || !value.sessionId || value.sessionId.length > 256) return null
  if (typeof value.rootCallId !== 'string' || !value.rootCallId || value.rootCallId.length > 256) return null
  if (!INTENT_STATES.has(value.state)) return null
  const record = {
    version: 1, id: value.id, provider: value.provider, sessionId: value.sessionId,
    rootCallId: value.rootCallId, state: value.state,
    credentialScope: typeof value.credentialScope === 'string' ? value.credentialScope.slice(0, 128) : '',
    modality: value.modality === 'audio' ? 'audio' : 'video',
    model: typeof value.model === 'string' ? value.model.slice(0, 256) : '',
    promptHash: typeof value.promptHash === 'string' && /^[0-9a-f]{64}$/.test(value.promptHash) ? value.promptHash : '',
    idempotencyKey: typeof value.idempotencyKey === 'string' && UUID.test(value.idempotencyKey) ? value.idempotencyKey : '',
    createdAt: Number.isFinite(value.createdAt) ? value.createdAt : 0,
    updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
  }
  if (typeof value.callId === 'string' && value.callId) record.callId = value.callId.slice(0, 256)
  if (typeof value.remoteTaskId === 'string' && value.remoteTaskId) record.remoteTaskId = value.remoteTaskId.slice(0, 256)
  return record
}

export function createMediaIntentStore({ dir, now = Date.now } = {}) {
  if (!dir) throw new Error('媒体意图目录未配置')
  const root = join(dir, 'media-intents')
  const location = (provider, sessionId, rootCallId) => {
    const folder = join(root, provider, hashId(sessionId))
    return { folder, path: join(folder, hashId(rootCallId) + '.json') }
  }

  async function readAt(path) {
    try { return sanitizeRecord(JSON.parse(await readFile(path, 'utf8'))) } catch { return null }
  }

  async function publish(folder, path, record) {
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const temp = path + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(temp, JSON.stringify(record), { mode: 0o600 })
      await rename(temp, path)
    } finally { await unlink(temp).catch(() => {}) }
  }

  /**
   * 提交前排他预留。已存在同 rootCallId 的意图时返回原记录（created:false），
   * 调用方据此幂等重入，绝不第二次提交。
   */
  async function reserve({ provider, sessionId, rootCallId, callId, modality = 'video', model = '', promptHash = '', credentialScope = '' }) {
    if (typeof provider !== 'string' || !PROVIDER_NAME.test(provider)) throw new Error('媒体渠道无效')
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256) throw new Error('会话身份缺失')
    if (typeof rootCallId !== 'string' || !rootCallId || rootCallId.length > 256) throw new Error('调用身份缺失')
    const { folder, path } = location(provider, sessionId, rootCallId)
    return withPathLock(path, async () => {
      const existing = await readAt(path)
      if (existing) return { record: existing, created: false }
      const at = now()
      const record = sanitizeRecord({
        version: 1, id: randomUUID(), provider, sessionId, rootCallId,
        ...(typeof callId === 'string' && callId ? { callId } : {}),
        modality: modality === 'audio' ? 'audio' : 'video', model, promptHash,
        idempotencyKey: randomUUID(), credentialScope, state: 'submitting', createdAt: at, updatedAt: at,
      })
      if (!record) throw new Error('媒体意图预留失败')
      await mkdir(folder, { recursive: true, mode: 0o700 })
      const temp = path + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(temp, JSON.stringify(record), { mode: 0o600 })
        // 排他 link：并发 / 崩溃重入时只有一个预留者能发布，其余读到既有记录。
        await link(temp, path)
      } catch (error) {
        if (error?.code === 'EEXIST') {
          const raced = await readAt(path)
          if (raced) return { record: raced, created: false }
        }
        throw error
      } finally { await unlink(temp).catch(() => {}) }
      return { record, created: true }
    })
  }

  async function read(provider, sessionId, rootCallId) {
    return readAt(location(provider, sessionId, rootCallId).path)
  }

  /** 原子更新意图状态（锁内读-改-写）；非法状态拒绝。 */
  async function update(provider, sessionId, rootCallId, patch) {
    const { folder, path } = location(provider, sessionId, rootCallId)
    return withPathLock(path, async () => {
      const current = await readAt(path)
      if (!current) throw new Error('媒体意图不存在')
      const next = sanitizeRecord({ ...current, ...patch, version: 1, id: current.id, provider, sessionId, rootCallId, updatedAt: now() })
      if (!next) throw new Error('媒体意图更新无效')
      await publish(folder, path, next)
      return next
    })
  }

  const markSubmitted = (provider, sessionId, rootCallId, remoteTaskId) =>
    update(provider, sessionId, rootCallId, { state: 'pending', remoteTaskId })
  const markUnknown = (provider, sessionId, rootCallId) =>
    update(provider, sessionId, rootCallId, { state: 'submission-unknown' })

  // ---- 顶层调用预留（不含 provider）：固定首渠道，防同 session+root 重选渠道补单 ----
  // 布局：<dir>/media-calls/<sessionHash>/<sha256(rootCallId)>.json
  const callRoot = join(dir, 'media-calls')
  const callLocation = (sessionId, rootCallId) => {
    const folder = join(callRoot, hashId(sessionId))
    return { folder, path: join(folder, hashId(rootCallId) + '.json') }
  }
  function sanitizeCall(value) {
    if (!isRecord(value) || value.version !== 1) return null
    if (typeof value.id !== 'string' || !UUID.test(value.id)) return null
    if (typeof value.sessionId !== 'string' || !value.sessionId || value.sessionId.length > 256) return null
    if (typeof value.rootCallId !== 'string' || !value.rootCallId || value.rootCallId.length > 256) return null
    if (typeof value.provider !== 'string' || !PROVIDER_NAME.test(value.provider)) return null
    return {
      version: 1, id: value.id, sessionId: value.sessionId, rootCallId: value.rootCallId,
      provider: value.provider, model: typeof value.model === 'string' ? value.model.slice(0, 256) : '',
      credentialScope: typeof value.credentialScope === 'string' ? value.credentialScope.slice(0, 128) : '',
      promptHash: typeof value.promptHash === 'string' && /^[0-9a-f]{64}$/.test(value.promptHash) ? value.promptHash : '',
      createdAt: Number.isFinite(value.createdAt) ? value.createdAt : 0,
    }
  }
  async function readCall(sessionId, rootCallId) {
    if (typeof sessionId !== 'string' || !sessionId || typeof rootCallId !== 'string' || !rootCallId) return null
    try { return sanitizeCall(JSON.parse(await readFile(callLocation(sessionId, rootCallId).path, 'utf8'))) } catch { return null }
  }
  /** 排他创建顶层调用预留；已存在返回原记录（created:false），只有创建者继续选渠道提交。 */
  async function reserveCall({ sessionId, rootCallId, provider, model = '', credentialScope = '', promptHash = '' }) {
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256) throw new Error('会话身份缺失')
    if (typeof rootCallId !== 'string' || !rootCallId || rootCallId.length > 256) throw new Error('调用身份缺失')
    if (typeof provider !== 'string' || !PROVIDER_NAME.test(provider)) throw new Error('媒体渠道无效')
    const { folder, path } = callLocation(sessionId, rootCallId)
    return withPathLock(path, async () => {
      try { const existing = sanitizeCall(JSON.parse(await readFile(path, 'utf8'))); if (existing) return { record: existing, created: false } } catch {}
      const record = sanitizeCall({ version: 1, id: randomUUID(), sessionId, rootCallId, provider, model, credentialScope, promptHash, createdAt: now() })
      if (!record) throw new Error('调用预留失败')
      await mkdir(folder, { recursive: true, mode: 0o700 })
      const temp = path + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(temp, JSON.stringify(record), { mode: 0o600 })
        await link(temp, path)
      } catch (error) {
        if (error?.code === 'EEXIST') {
          try { const raced = sanitizeCall(JSON.parse(await readFile(path, 'utf8'))); if (raced) return { record: raced, created: false } } catch {}
        }
        throw error
      } finally { await unlink(temp).catch(() => {}) }
      return { record, created: true }
    })
  }

  /** 重启恢复：列出所有 submitting 意图（优先按幂等键反查，不支持则转 submission-unknown）。 */
  async function listSubmitting() {
    const out = []
    const entries = async path => { try { return await readdir(path, { withFileTypes: true }) } catch { return [] } }
    for (const provider of await entries(root)) {
      if (!provider.isDirectory() || !PROVIDER_NAME.test(provider.name)) continue
      for (const session of await entries(join(root, provider.name))) {
        if (!session.isDirectory() || !/^[0-9a-f]{64}$/.test(session.name)) continue
        for (const file of await entries(join(root, provider.name, session.name))) {
          if (!file.isFile() || !/^[0-9a-f]{64}\.json$/.test(file.name)) continue
          const record = await readAt(join(root, provider.name, session.name, file.name))
          if (record?.state === 'submitting') out.push(record)
        }
      }
    }
    return out
  }

  return { reserve, read, update, markSubmitted, markUnknown, listSubmitting, location, readCall, reserveCall }
}

export { hashId, sanitizeRecord as sanitizeIntentRecord }