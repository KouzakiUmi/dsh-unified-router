// 并集目录渠道（spec.catalogUnion === true）的逐账号目录证据：合并、持久化与读取。
//
// 为什么单独一份：账号池渠道的目录按账号可能不同（上游按账号下发模型集合）。
// 共享管理器把每个账号的目录分别拉取后取并集展示，选号时再按「该账号目录里
// 有没有这个模型」过滤。逐账号证据必须落盘：重启后选号过滤不等上游慢响应，
// 也不因一次拉取失败就把某账号的模型从并集里抹掉。
//
// 安全边界：与 catalog-cache.js 相同 —— 只存解析后的公开模型元数据，
// 绝不存凭据或上游响应原文；账号 id 按渠道形状校验，杜绝原型链键。
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const MAX_MODELS_PER_ACCOUNT = 512

/** 逐账号目录缓存与渠道级并集缓存同目录存放，文件名派生自后者（宿主无需新增配置）。 */
export function accountCatalogFileFor(catalogFile) {
  if (!catalogFile) return null
  return catalogFile.endsWith('.json') ? `${catalogFile.slice(0, -5)}-accounts.json` : `${catalogFile}-accounts.json`
}

/**
 * 按账号顺序合并目录：同 id 保留先出现的条目（倍率/徽标以第一个提供该模型的
 * 账号为准），顺序确定、可复现。总量截断到缓存上限，避免并集超出落盘限制。
 */
export function mergeAccountCatalogs(accountIds, rowsByAccount, limit = MAX_MODELS_PER_ACCOUNT) {
  const seen = new Set()
  const merged = []
  for (const accountId of accountIds) {
    for (const row of rowsByAccount.get(accountId) ?? []) {
      if (!row || typeof row.id !== 'string' || !row.id || seen.has(row.id)) continue
      seen.add(row.id)
      merged.push(row)
      if (merged.length >= limit) return merged
    }
  }
  return merged
}

/**
 * 读取逐账号目录证据。返回 `null` = 文件缺失/不可读/形状不符（「从未取得证据」，
 * 调用方据此走仅旧缓存的兼容回退）；返回 Map（可为空）= 侧车可读，是权威证据，
 * 调用方必须按索引启停/删号对齐，不得拿旧并集复活已禁用/删除账号。不抛错、不阻塞启动。
 */
export function readAccountCatalogs(file, scope, { accountIdPattern, maxAccounts = 8 } = {}) {
  if (!file) return null
  let saved
  try { saved = JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
  if (saved?.version !== 1 || saved.scope !== scope || !saved.accounts
    || typeof saved.accounts !== 'object' || Array.isArray(saved.accounts)) return null
  const rowsByAccount = new Map()
  for (const [accountId, entry] of Object.entries(saved.accounts).slice(0, maxAccounts)) {
    if (accountIdPattern && !accountIdPattern.test(accountId)) continue
    const models = entry?.models
    if (!Array.isArray(models) || models.length > MAX_MODELS_PER_ACCOUNT) continue
    if (models.some(model => typeof model?.id !== 'string' || !model.id || model.id.length > 256
      || typeof model.name !== 'string' || !model.name || model.name.length > 512)) continue
    rowsByAccount.set(accountId, models)
  }
  return rowsByAccount
}

/** 原子落盘（tmp + rename，0600）。空映射也写：它是「当前没有已知目录」的诚实证据。 */
export async function saveAccountCatalogs(file, scope, rowsByAccount) {
  if (!file) return
  const accounts = {}
  for (const [accountId, models] of rowsByAccount) {
    if (!Array.isArray(models) || models.length > MAX_MODELS_PER_ACCOUNT) continue
    accounts[accountId] = { models }
  }
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(temp, JSON.stringify({ version: 1, scope, accounts }), { mode: 0o600 })
    await rename(temp, file)
  } finally { await unlink(temp).catch(() => {}) }
}