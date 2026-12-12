// TeleAgent 本机登录凭据读取。
// 数据布局与解密链对齐官方 Windows 客户端：Local State 中的 DPAPI 密钥，
// 以及 users/v1_public_<accountId>/app-auth/token.json 中的 AES-GCM 材料。
import { createDecipheriv } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const DPAPI_PREFIX = 'DPAPI'
const GCM_PREFIX = 'v10'
const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function directoryExists(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** 数据根目录；不存在返回 null。 */
export function teleAgentDataDir(env = process.env) {
  const home = process.platform === 'win32'
    ? env?.USERPROFILE || homedir()
    : env?.HOME || homedir()
  const dir = join(home, '.local', 'share', 'TeleAgent')
  return directoryExists(dir) ? dir : null
}

async function dpapiUnprotectBase64(base64Bytes) {
  if (process.platform !== 'win32') throw new Error('仅 Windows 支持 DPAPI 解密本机 TeleAgent 凭据')
  const script = [
    'Add-Type -AssemblyName System.Security',
    `$raw = [Convert]::FromBase64String('${base64Bytes}')`,
    '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($plain))',
  ].join('; ')
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 8000 })
  return Buffer.from(stdout.trim(), 'base64')
}

function decryptAesGcm(base64Value, aesKey) {
  if (typeof base64Value !== 'string' || !base64Value) return null
  const payload = Buffer.from(base64Value, 'base64')
  if (payload.length <= 31 || payload.subarray(0, 3).toString('utf8') !== GCM_PREFIX) return null
  const iv = payload.subarray(3, 15)
  const authTag = payload.subarray(payload.length - 16)
  const ciphertext = payload.subarray(15, payload.length - 16)
  const decipher = createDecipheriv('aes-256-gcm', aesKey, iv)
  decipher.setAuthTag(authTag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

function latestTokenPath(root) {
  const usersDir = join(root, 'users')
  if (!directoryExists(usersDir)) return null
  const entries = readdirSync(usersDir, { withFileTypes: true })
  let latest = null
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('v1_public_')) continue
    const tokenPath = join(usersDir, entry.name, 'app-auth', 'token.json')
    try {
      const stat = statSync(tokenPath)
      if (!stat.isFile()) continue
      if (!latest || stat.mtimeMs > latest.mtimeMs) latest = { path: tokenPath, mtimeMs: stat.mtimeMs }
    } catch {}
  }
  return latest?.path || null
}

function timestampMillis(value) {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(numeric) || numeric <= 0) return null
  const millis = numeric < 1_000_000_000_000 ? numeric * 1000 : numeric
  return Number.isFinite(millis) && millis > 0 ? millis : null
}

function parseToken(token) {
  if (typeof token !== 'string' || !token) return null
  const separator = token.indexOf(':')
  const prefixTenantId = separator >= 0 ? token.slice(0, separator).trim() : ''
  const jwt = separator >= 0 ? token.slice(separator + 1) : token
  const parts = jwt.split('.')
  if (parts.length !== 3 || parts.some(part => !part)) return null

  let payload
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null

  const tenantId = prefixTenantId || (typeof payload.tenant === 'string' ? payload.tenant.trim() : '')
  const userId = typeof payload.userId === 'string' && payload.userId.trim()
    ? payload.userId.trim()
    : typeof payload.accountId === 'string' ? payload.accountId.trim() : ''
  if (!tenantId || !userId) return null

  return {
    tenantId,
    userId,
    expiresAt: timestampMillis(payload.exp),
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

// 独立入口让离线测试注入临时根目录与 DPAPI 替代实现；上层使用 readLocalTeleAgentAccount。
export async function readLocalTeleAgentAccountFromDir(root, { unprotect = dpapiUnprotectBase64 } = {}) {
  try {
    if (typeof root !== 'string' || !root || typeof unprotect !== 'function') return null

    const localState = readJson(join(root, 'Local State'))
    const encryptedKey = localState?.os_crypt?.encrypted_key
    if (typeof encryptedKey !== 'string' || !encryptedKey) return null
    const encryptedKeyBytes = Buffer.from(encryptedKey, 'base64')
    if (encryptedKeyBytes.length <= 5 || encryptedKeyBytes.subarray(0, 5).toString('utf8') !== DPAPI_PREFIX) return null
    const aesKey = await unprotect(encryptedKeyBytes.subarray(5).toString('base64'))
    if (!Buffer.isBuffer(aesKey) || aesKey.length !== 32) return null

    const tokenPath = latestTokenPath(root)
    if (!tokenPath) return null
    const tokenFile = readJson(tokenPath)
    if (tokenFile?.version !== 1 || tokenFile.encrypted !== true) return null
    if (typeof tokenFile.scheme !== 'string' || tokenFile.scheme.length !== 12) return null

    const token = decryptAesGcm(tokenFile.encryptedToken, aesKey)
    const metaText = decryptAesGcm(tokenFile.encryptedMeta, aesKey)
    if (!token || !metaText) return null
    const parsedToken = parseToken(token)
    if (!parsedToken) return null

    let meta
    try {
      meta = JSON.parse(metaText)
    } catch {
      return null
    }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null

    const deviceMeta = readJson(join(root, 'app-auth', 'device-meta.json'))
    const installId = typeof deviceMeta?.installId === 'string' ? deviceMeta.installId.trim() : ''
    if (!UUID_PATTERN.test(installId)) return null
    const deviceId = deviceMeta?.deviceId == null
      ? ''
      : typeof deviceMeta.deviceId === 'string' ? deviceMeta.deviceId : null
    if (deviceId === null) return null

    const expiresAt = timestampMillis(meta.tokenExpiresAt) || parsedToken.expiresAt
    if (!expiresAt) return null

    return {
      token,
      installId,
      deviceId,
      tenantId: parsedToken.tenantId,
      userId: parsedToken.userId,
      expiresAt,
      name: `TeleAgent (${parsedToken.userId.slice(0, 6)})`,
    }
  } catch {
    return null
  }
}

/**
 * 读取本机已登录账号。非 Windows、未安装、未登录、解密失败、材料不完整一律返回 null（不抛）。
 */
export async function readLocalTeleAgentAccount({ env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') return null
  try {
    return await readLocalTeleAgentAccountFromDir(teleAgentDataDir(env))
  } catch {
    return null
  }
}
