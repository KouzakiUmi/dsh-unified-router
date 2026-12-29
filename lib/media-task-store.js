// 视频异步任务账本：持久化、状态机、单任务并发合并、version 防迟到、保留策略。
//
// 布局：<dir>/media-tasks/<provider>/<credentialScope>/<taskId>.json（taskId = 本地 mediaId）
// 纪律（设计 §9 / 审查 P1-1）：
// - 状态机：submitting→pending→running→downloading→done；submission-unknown 只查不重发；
//   interrupted 带 phase(poll|download|auth-changed)；done 不回退；远程终态 failed/canceled/task-expired。
// - 每次更新带 revision；迟到响应（expectedRevision 不符）不得覆盖，终态不可回退。
// - 单任务在途轮询 / 下载合并（merge）；0600/0700；创建排他、更新原子 rename。
// - 每 credentialScope 最多 50 条，只淘汰可清理终态；活跃任务满额拒绝新建。
// - 不存 Key / token / 签名 URL / 完整提示词 / 参考图 Base64；远程 task id 仅宿主内部用。
import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withPathLock } from './automation-journal.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const PROVIDER_NAME = /^[a-z0-9][a-z0-9-]*$/
const SCOPE_NAME = /^[A-Za-z0-9_-]{1,128}$/

export const TASK_STATES = Object.freeze(['submitting', 'pending', 'running', 'downloading', 'done',
  'failed', 'canceled', 'task-expired', 'interrupted', 'submission-unknown'])
const TERMINAL = new Set(['done', 'failed', 'canceled', 'task-expired'])
const CLEANABLE = new Set(['done', 'failed', 'canceled', 'task-expired'])
const ACTIVE = new Set(['submitting', 'pending', 'running', 'downloading', 'interrupted', 'submission-unknown'])
const PHASES = new Set(['poll', 'download', 'auth-changed'])

// 合法状态转换（含同态刷新）。done / 远程终态不可再转出。
const TRANSITIONS = {
  submitting: new Set(['pending', 'submission-unknown', 'failed', 'canceled', 'task-expired', 'interrupted']),
  pending: new Set(['running', 'downloading', 'failed', 'canceled', 'task-expired', 'interrupted']),
  running: new Set(['pending', 'downloading', 'failed', 'canceled', 'task-expired', 'interrupted']),
  downloading: new Set(['done', 'running', 'interrupted', 'failed', 'task-expired']),
  interrupted: new Set(['pending', 'running', 'downloading', 'failed', 'canceled', 'task-expired']),
  'submission-unknown': new Set(['pending', 'running', 'failed', 'canceled', 'task-expired']),
  done: new Set(), failed: new Set(), canceled: new Set(), 'task-expired': new Set(),
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function sanitizeAttachment(value) {
  if (!isRecord(value) || typeof value.attachmentId !== 'string' || !value.attachmentId) return null
  const attachment = { attachmentId: value.attachmentId, bytes: Number.isSafeInteger(value.bytes) ? value.bytes : 0 }
  if (typeof value.name === 'string' && value.name) attachment.name = value.name.slice(0, 256)
  return attachment
}

function sanitizeUsage(value) {
  if (!isRecord(value)) return null
  const usage = {}
  if (Number.isFinite(value.credits)) usage.credits = value.credits
  if (Number.isFinite(value.durationSeconds)) usage.durationSeconds = value.durationSeconds
  if (Number.isFinite(value.characters)) usage.characters = value.characters
  return Object.keys(usage).length ? usage : null
}

export function sanitizeTaskRecord(value) {
  if (!isRecord(value) || value.version !== 1) return null
  if (typeof value.id !== 'string' || !UUID.test(value.id)) return null
  if (typeof value.provider !== 'string' || !PROVIDER_NAME.test(value.provider)) return null
  if (typeof value.credentialScope !== 'string' || !SCOPE_NAME.test(value.credentialScope)) return null
  if (typeof value.sessionId !== 'string' || !value.sessionId || value.sessionId.length > 256) return null
  if (!TASK_STATES.includes(value.state)) return null
  const record = {
    version: 1, id: value.id, provider: value.provider, credentialScope: value.credentialScope,
    sessionId: value.sessionId, modality: 'video', state: value.state,
    model: typeof value.model === 'string' ? value.model.slice(0, 256) : '',
    promptHash: typeof value.promptHash === 'string' && /^[0-9a-f]{64}$/.test(value.promptHash) ? value.promptHash : '',
    idempotencyKey: typeof value.idempotencyKey === 'string' && UUID.test(value.idempotencyKey) ? value.idempotencyKey : '',
    revision: Number.isSafeInteger(value.revision) && value.revision >= 0 ? value.revision : 0,
    createdAt: Number.isFinite(value.createdAt) ? value.createdAt : 0,
    updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
  }
  if (typeof value.rootCallId === 'string' && value.rootCallId) record.rootCallId = value.rootCallId.slice(0, 256)
  if (typeof value.callId === 'string' && value.callId) record.callId = value.callId.slice(0, 256)
  if (typeof value.remoteTaskId === 'string' && value.remoteTaskId) record.remoteTaskId = value.remoteTaskId.slice(0, 256)
  if (value.state === 'interrupted' && PHASES.has(value.phase)) record.phase = value.phase
  if (typeof value.mediaType === 'string' && value.mediaType) record.mediaType = value.mediaType.slice(0, 128)
  const attachment = sanitizeAttachment(value.attachment)
  if (attachment) record.attachment = attachment
  const usage = sanitizeUsage(value.usage)
  if (usage) record.usage = usage
  if (Number.isFinite(value.expiresAt)) record.expiresAt = value.expiresAt
  if (typeof value.errorCode === 'string' && value.errorCode) record.errorCode = value.errorCode.slice(0, 64)
  if (value.retryable === true) record.retryable = true
  return record
}

export function createMediaTaskStore({ dir, now = Date.now, maxPerScope = 50 } = {}) {
  if (!dir) throw new Error('媒体任务目录未配置')
  const root = join(dir, 'media-tasks')
  const flights = new Map()
  const scopeDir = (provider, credentialScope) => join(root, provider, credentialScope)
  const taskPath = (provider, credentialScope, taskId) => join(scopeDir(provider, credentialScope), taskId + '.json')

  async function readAt(path) {
    try { return sanitizeTaskRecord(JSON.parse(await readFile(path, 'utf8'))) } catch { return null }
  }
  async function publish(path, record) {
    await mkdir(join(path, '..'), { recursive: true, mode: 0o700 })
    const temp = path + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(temp, JSON.stringify(record), { mode: 0o600 })
      await rename(temp, path)
    } finally { await unlink(temp).catch(() => {}) }
  }
  const entries = async path => { try { return await readdir(path, { withFileTypes: true }) } catch { return [] } }

  async function listScope(provider, credentialScope) {
    const folder = scopeDir(provider, credentialScope)
    const out = []
    for (const file of await entries(folder)) {
      if (!file.isFile() || !UUID.test(file.name.replace(/\.json$/, ''))) continue
      const record = await readAt(join(folder, file.name))
      if (record) out.push(record)
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  /** 保留策略：满额时只淘汰可清理终态（最旧优先）；活跃 / submission-unknown 满额则拒绝。 */
  async function evictForRoom(provider, credentialScope) {
    const records = await listScope(provider, credentialScope)
    if (records.length < maxPerScope) return true
    const cleanable = records.filter(r => CLEANABLE.has(r.state)).sort((a, b) => a.createdAt - b.createdAt)
    let count = records.length
    for (const record of cleanable) {
      if (count < maxPerScope) break
      await unlink(taskPath(provider, credentialScope, record.id)).catch(() => {})
      count -= 1
    }
    return count < maxPerScope
  }

  /** 排他创建任务记录（taskId = mediaId）。满额且无可清理终态时拒绝新建。 */
  async function create(input) {
    const record = sanitizeTaskRecord({ ...input, version: 1, state: input.state ?? 'submitting', revision: 0, createdAt: now(), updatedAt: now() })
    if (!record) throw new Error('媒体任务记录无效')
    const path = taskPath(record.provider, record.credentialScope, record.id)
    // 容量预留按 credentialScope 串行：同作用域的并发新建/淘汰不会互相超额。
    return withPathLock(scopeDir(record.provider, record.credentialScope), async () => {
      const existing = await readAt(path)
      if (existing) return { record: existing, created: false }
      if (!(await evictForRoom(record.provider, record.credentialScope))) throw new Error('该账号活跃媒体任务已满，请稍后再试')
      await mkdir(join(path, '..'), { recursive: true, mode: 0o700 })
      const temp = path + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(temp, JSON.stringify(record), { mode: 0o600 })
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

  async function get(provider, credentialScope, taskId) {
    if (!UUID.test(taskId ?? '')) return null
    return readAt(taskPath(provider, credentialScope, taskId))
  }

  /**
   * 原子更新：校验状态转换 + revision 防迟到。done / 远程终态不可回退；
   * expectedRevision 不符（迟到响应）拒绝。同态刷新允许（更新 usage/expiresAt 等）。
   */
  async function update(provider, credentialScope, taskId, patch, { expectedRevision } = {}) {
    const path = taskPath(provider, credentialScope, taskId)
    return withPathLock(path, async () => {
      const current = await readAt(path)
      if (!current) throw new Error('媒体任务不存在')
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        const error = new Error('迟到的任务响应已被忽略')
        error.code = 'late-response'
        throw error
      }
      const nextState = patch.state ?? current.state
      if (nextState !== current.state && !TRANSITIONS[current.state]?.has(nextState)) {
        const error = new Error(`非法任务状态转换：${current.state} → ${nextState}`)
        error.code = 'bad-transition'
        throw error
      }
      const next = sanitizeTaskRecord({ ...current, ...patch, version: 1, id: current.id, provider, credentialScope,
        sessionId: current.sessionId, revision: current.revision + 1, updatedAt: now() })
      if (!next) throw new Error('媒体任务更新无效')
      // done 必须带附件绑定；不允许把 done 写回非终态。
      if (next.state === 'done' && !next.attachment) throw new Error('完成任务必须带媒体附件')
      await publish(path, next)
      return next
    })
  }

  /** 当前会话最近任务（video_task_status 省略 task_id 时用）。 */
  async function listSession({ provider, credentialScope, sessionId, limit = 20 }) {
    const records = credentialScope
      ? await listScope(provider, credentialScope)
      : (await listProvider(provider)).filter(r => r.sessionId === sessionId)
    return records.filter(r => r.sessionId === sessionId).slice(0, limit)
  }

  async function listProvider(provider) {
    const out = []
    for (const scope of await entries(join(root, provider))) {
      if (!scope.isDirectory() || !SCOPE_NAME.test(scope.name)) continue
      out.push(...await listScope(provider, scope.name))
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  /** 按本地 taskId 跨 provider / scope 查找（video_task_status 只给 taskId 时用）。 */
  async function findById(taskId) {
    if (typeof taskId !== 'string' || !UUID.test(taskId)) return null
    for (const provider of await entries(root)) {
      if (!provider.isDirectory() || !PROVIDER_NAME.test(provider.name)) continue
      for (const scope of await entries(join(root, provider.name))) {
        if (!scope.isDirectory() || !SCOPE_NAME.test(scope.name)) continue
        const record = await readAt(taskPath(provider.name, scope.name, taskId))
        if (record) return record
      }
    }
    return null
  }

  /** 跨 provider / scope 列出某会话最近任务（省略 task_id 时用）。 */
  async function listAllSession(sessionId, limit = 20) {
    const out = []
    for (const provider of await entries(root)) {
      if (!provider.isDirectory() || !PROVIDER_NAME.test(provider.name)) continue
      for (const record of await listProvider(provider.name)) {
        if (record.sessionId === sessionId) out.push(record)
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit)
  }

  /** 重启恢复：列出活跃 / 可恢复任务（submitting 优先反查，其余继续轮询 / 下载）。 */
  async function listRecoverable() {
    const out = []
    for (const provider of await entries(root)) {
      if (!provider.isDirectory() || !PROVIDER_NAME.test(provider.name)) continue
      for (const record of await listProvider(provider.name)) {
        if (ACTIVE.has(record.state)) out.push(record)
      }
    }
    return out
  }

  /** 单任务在途操作合并：同 key 的并发调用共享同一个 Promise，不重复轮询 / 下载。 */
  function merge(key, fn) {
    const existing = flights.get(key)
    if (existing) return existing
    const promise = (async () => fn())().finally(() => { if (flights.get(key) === promise) flights.delete(key) })
    flights.set(key, promise)
    return promise
  }

  return { create, get, update, findById, listSession, listAllSession, listProvider, listRecoverable, merge, taskPath, scopeDir }
}

export { TERMINAL, CLEANABLE, ACTIVE, TRANSITIONS, PHASES }
