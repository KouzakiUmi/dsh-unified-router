// WPS 灵犀 2.0 实验渠道：自管账号只存用户显式导入的 wps_sid，由隔离的
// 官方运行时子进程调用。无公共 API、无官方 Cookie 导入、无自动签到或重试。
import { createLingxiRuntime, resolveLingxiRuntimeExe } from './lingxi-runtime.js'
import { createLingxiTransport } from './lingxi-transport.js'
import { createHash } from 'node:crypto'

const MAX_SID = 4096
const PROVIDER = 'lingxi'

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

export function sanitizeLingxiCredential(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const sid = text(raw.wpsSid ?? raw.wps_sid)
  if (!sid || sid.length > MAX_SID || /[\r\n\0]/.test(sid) || /[;\s,"'\\]/.test(sid)) return null
  // Only the session token is persisted in UR's credential store. Never
  // import the official desktop's other cookies or an auth file.
  return { wpsSid: sid }
}

export function parseLingxiInput(raw) {
  const input = text(raw)
  if (!input) return ''
  if (input.startsWith('{')) {
    try {
      const parsed = JSON.parse(input)
      return sanitizeLingxiCredential(parsed)?.wpsSid ?? ''
    } catch { return '' }
  }
  const cookie = input.replace(/^cookie\s*:\s*/i, '')
  if (/^wps_sid=/i.test(cookie)) {
    const value = cookie.slice('wps_sid='.length).split(';')[0].trim().replace(/^"|"$/g, '')
    return sanitizeLingxiCredential({ wpsSid: value })?.wpsSid ?? ''
  }
  return sanitizeLingxiCredential({ wpsSid: input })?.wpsSid ?? ''
}

function accountIdentity(sid) {
  return createHash('sha256').update(`ur-lingxi-account:${sid}`).digest('hex').slice(0, 12)
}

function accountName(sid) {
  return `WPS 灵犀实验账号 ${accountIdentity(sid)}`
}

export function lingxiModelsFromRuntime(rows) {
  if (!Array.isArray(rows)) return []
  const seen = new Set()
  const models = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const rawId = text(row.model_name ?? row.modelName ?? row.id)
    if (!rawId || rawId.length > 200 || /\p{C}/u.test(rawId) || seen.has(rawId)) continue
    // The public model/list schema is only partly observed. Publish metadata
    // only where the runtime explicitly supplied it; do not fabricate numbers.
    const context = Number.isSafeInteger(row.max_context_tokens) && row.max_context_tokens > 1 ? row.max_context_tokens
      : Number.isSafeInteger(row.context_window) && row.context_window > 1 ? row.context_window : 0
    const output = Number.isSafeInteger(row.max_new_tokens) && row.max_new_tokens > 0 ? row.max_new_tokens
      : Number.isSafeInteger(row.max_output_tokens) && row.max_output_tokens > 0 ? row.max_output_tokens : 0
    const declaredEfforts = Array.isArray(row.reasoning_efforts) ? row.reasoning_efforts
      : Array.isArray(row.reasoning_effort_options) ? row.reasoning_effort_options : []
    const efforts = ['low', 'high', 'max'].filter(level => declaredEfforts.includes(level))
    const name = text(row.name ?? row.display_name ?? row.model_name ?? row.id)
    if (!name) continue
    seen.add(rawId)
    models.push({
      id: rawId, name: name.slice(0, 160), context, output,
      attachment: false, // Images are not passed through the experimental text bridge.
      ...(efforts.length ? { efforts } : {}),
    })
  }
  return models
}

export async function fetchLingxiCatalog(handle, { signal } = {}) {
  const credential = sanitizeLingxiCredential(await handle.getCredential())
  if (!credential) throw Object.assign(new Error('WPS 灵犀登录态缺失，请重新导入 wps_sid。'), { status: 401 })
  const runtime = createLingxiRuntime({
    exePath: handle.runtimeExe ?? resolveLingxiRuntimeExe(), stateDir: handle.stateDir,
    wpsSid: credential.wpsSid, deviceId: handle.entry?.deviceId ? `ur-lingxi-${handle.entry.deviceId}` : undefined,
  })
  try {
    await runtime.ensureStarted()
    const raw = await runtime.listModels({ signal })
    return lingxiModelsFromRuntime(raw)
  } catch (error) {
    if (error?.status === 401) throw Object.assign(new Error('WPS 灵犀登录态无效或已过期，请重新导入 wps_sid。'), { status: 401 })
    throw error
  } finally {
    await runtime.dispose()
  }
}

export const lingxiSpec = Object.freeze({
  id: PROVIDER, title: '灵犀（实验）',
  get runtimeExe() { return resolveLingxiRuntimeExe() },
  authMethods: ['credential'],
  credentialHint: '粘贴 WPS 灵犀登录态 wps_sid（只接受本人显式导入；不读取官方客户端凭据）',
  credentialSetupNotice: 'WPS 灵犀实验版凭据格式无效，请粘贴有效的 wps_sid。',
  sanitizeCredential: sanitizeLingxiCredential,
  async parseCredential(raw) {
    const sid = parseLingxiInput(raw)
    if (!sid) throw new Error('WPS 灵犀实验版凭据格式无效，请粘贴有效的 wps_sid。')
    return { credential: { wpsSid: sid }, uid: `lingxi-${accountIdentity(sid)}`, name: accountName(sid) }
  },
  protocol: 'openai-completions', baseUrl: 'http://127.0.0.1.invalid/v1',
  fallbackModels: [],
  acceptEmptyCatalog: true,
  catalogUnion: false,
  async fetchModels(handle, options) { return fetchLingxiCatalog(handle, options) },
  async createTransport(handle, route) {
    return createLingxiTransport({ ...handle, runtimeExe: handle.runtimeExe ?? resolveLingxiRuntimeExe() }, route)
  },
  retryModelCall: false, retryRateLimited: false, rateLimitScope: () => 'provider',
  maxAccounts: 1,
  pauseDisabledAccounts: true,
  requireExplicitModelEnable: true,
  lockModelSelection: true,
})
