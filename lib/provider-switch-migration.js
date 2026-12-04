// 一次性迁移：把「升级前就在用」的模型提供方恢复成启用。
//
// 背景（真实事故）：0.8.6 给所有 Agent 渠道加了「模型提供方」开关，缺键按**关闭**
// 处理。可是老安装的状态文件里根本没有这个键 —— 于是升级后 Raccoon / Qoder CN /
// TRAE / AStudio / CodeArts / Loomy / 千问办公 / WorkBuddy 会**全部变成已关闭**，
// 用户看到的是「更新了一下，渠道全没了」。
//
// 迁移判据（三个条件同时满足才采纳）：
// 1. 该渠道的状态文件**没有** `enabled` 键（从未被显式设置过）；
// 2. 该渠道**有账号**（升级前确实在用；新装没有账号，不会被误开）；
// 3. 迁移标记文件还不存在（只跑一次，之后新装添加账号也不会被自动启用）。
//
// 不变量：绝不抛错、绝不阻塞启动；任何一步失败都只记一条日志，保持原状。
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

export const PROVIDER_SWITCH_MIGRATION_VERSION = 1

const readJson = async (file, fallback = null) => {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback
  } catch {
    return fallback
  }
}

// 状态文件必须区分「不存在」「合法旧对象」「损坏/错型」。旧实现把后两者都
// 折叠成 null，损坏文件会被误判成缺 enabled 的老安装并重新启用。
const readProviderState = async file => {
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    return error?.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'invalid' }
  }
  let parsed
  try { parsed = JSON.parse(raw) } catch { return { kind: 'invalid' } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'invalid' }
  if (Object.hasOwn(parsed, 'enabled')) {
    return typeof parsed.enabled === 'boolean' ? { kind: 'explicit', enabled: parsed.enabled } : { kind: 'invalid' }
  }
  return { kind: 'legacy' }
}

/**
 * 执行迁移。
 *
 * @param {object} options
 * @param {string} options.markerFile 迁移标记（存在即跳过）。
 * @param {Array<{id: string, stateFile: string, hasAccounts: () => Promise<boolean>, enable: () => Promise<unknown>}>} options.candidates
 * @param {(message: string) => void} [options.log]
 * @returns {Promise<{skipped: boolean, adopted: string[]}>}
 */
export async function migrateProviderSwitches({ markerFile, candidates = [], log } = {}) {
  const adopted = []
  let failed = false
  if (!markerFile) return { skipped: false, adopted }
  try {
    if (await readJson(markerFile)) return { skipped: true, adopted }
    for (const candidate of candidates) {
      if (!candidate?.id || typeof candidate.enable !== 'function') continue
      try {
        // 状态文件里有显式布尔 enabled = 用户设置过（含显式关闭），一律不动。
        // 损坏/错型不是老安装：保持关闭并保留原文件，绝不能覆盖成 enabled:true。
        const state = await readProviderState(candidate.stateFile)
        if (state.kind === 'explicit') continue
        if (state.kind === 'invalid') {
          log?.(`[provider-switch] ${candidate.id} 状态文件损坏或类型无效，保持关闭且不覆盖`)
          continue
        }
        if (typeof candidate.hasAccounts === 'function' && !(await candidate.hasAccounts())) continue
        await candidate.enable()
        adopted.push(candidate.id)
      } catch (error) {
        failed = true
        log?.(`[provider-switch] 采纳 ${candidate.id} 失败：${String(error?.message ?? error)}`)
      }
    }
    // 有渠道采纳失败就不落标记：下次启动重试，不把「没采纳完」记成已完成。
    if (failed) return { skipped: false, adopted }
    await mkdir(dirname(markerFile), { recursive: true, mode: 0o700 })
    const temporary = `${markerFile}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify({ version: PROVIDER_SWITCH_MIGRATION_VERSION, at: Date.now(), adopted }), { mode: 0o600 })
      await rename(temporary, markerFile)
    } finally {
      await unlink(temporary).catch(() => {})
    }
    return { skipped: false, adopted }
  } catch (error) {
    log?.(`[provider-switch] 迁移未完成：${String(error?.message ?? error)}`)
    return { skipped: false, adopted }
  }
}