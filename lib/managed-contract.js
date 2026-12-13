// 自管渠道的 RPC 方法、结果枚举与公开字段投影。这里不读取账号、凭据或管理器状态。
import { MANAGED_MODEL_WRITES } from './managed-models.js'
import { readableModelName } from './model-catalog.js'
import { PLAN_EFFORTS } from './sensenova-params.js'
import { normalizeRateRange } from './rate-badge.js'
import { managedWindowScope } from './channel-contract.js'

export const MANAGED_METHODS = Object.freeze(new Set([
  'managed.snapshot',
  'managed.models',
  'managed.refreshModels',
  'managed.login',
  'managed.importLocal',
  'managed.importCredential',
  'managed.updateAccount',
  'managed.logout',
  'managed.setEnabled',
  'managed.checkin',
  'managed.claimRewards',
  'managed.completeTasks',
  'managed.routeCheck',
  'managed.routeStatus',
  'managed.relayFrame',
  'managed.relayInput',
  ...MANAGED_MODEL_WRITES,
]))

export const MANAGED_WRITE_METHODS = Object.freeze(new Set([
  // snapshot / models 可能触发凭据续期、目录落盘缓存或适配器注册，按写操作同源 + 主机授权门禁（与 workbuddy.snapshot 一致）。
  'managed.snapshot',
  'managed.models',
  'managed.login',
  'managed.importLocal',
  'managed.importCredential',
  'managed.updateAccount',
  'managed.logout',
  'managed.setEnabled',
  'managed.checkin',
  'managed.claimRewards',
  'managed.completeTasks',
  'managed.refreshModels',
  'managed.routeCheck',
  ...MANAGED_MODEL_WRITES,
]))

export const MANAGED_MAX_ACCOUNTS = 8
export const MANAGED_ERROR_CODES = Object.freeze(new Set([
  // `no_web_session`：账号能正常推理，但没有网页会话凭据，因此**读不到积分**。
  // 与 `credential_error` / `auth_expired` 不同：这不是故障，是能力边界，
  // 界面据此说明原因，而不是让数值位长期停在「额度待更新」。
  'not_configured', 'credential_error', 'auth_expired', 'auth_error', 'upstream_error', 'checkin_error', 'task_error', 'import_error', 'unsupported', 'no_web_session',
]))
export const MANAGED_CHECKIN_OUTCOMES = Object.freeze(new Set(['claimed', 'already-claimed', 'done', 'inactive', 'ineligible', 'failed', 'pending']))
export const MANAGED_CHECKIN_QUERY_OUTCOMES = Object.freeze(new Set([...MANAGED_CHECKIN_OUTCOMES, 'settling', 'not-claimed']))
export const MANAGED_TASK_OUTCOMES = Object.freeze(new Set(['claimed', 'completed', 'done', 'empty', 'unsupported', 'failed', 'pending']))

export const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null
// 展示字段按 Unicode 码点限长；UTF-16 slice 会把 emoji 截成半字符，并让写后回读不一致。
export const text = (value, max = 160) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : ''
export const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {}

export function assertLoginUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('登录地址无效')
  let url
  try { url = new URL(value) } catch { throw new Error('登录地址无效') }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) throw new Error('登录地址无效')
  return url.href
}

export function publicManagedWindow(source) {
  const row = object(source)
  const name = text(row.name, 80)
  if (!name) return null
  return {
    name,
    used: finite(row.used),
    amount: finite(row.amount),
    limit: finite(row.limit),
    balance: finite(row.balance),
    display: text(row.display, 120),
    unit: text(row.unit, 40),
    resetsAt: text(row.resetsAt, 48),
    expiresAt: text(row.expiresAt, 48),
    span: finite(row.span),
    runsOutAt: text(row.runsOutAt, 48),
    runsOut: finite(row.runsOut),
    ...managedWindowScope(row),
  }
}

export function publicManagedModel(source) {
  const row = object(source)
  const id = text(row.id, 256)
  if (!id || id.trim() !== id || ['__proto__', 'prototype', 'constructor'].includes(id)) return null
  const rawEfforts = Array.isArray(row.efforts) ? row.efforts.filter(e => typeof e === 'string').slice(0, 16) : []
  const mappedEfforts = rawEfforts.map(e => e === 'none' ? 'off' : e)
  const efforts = PLAN_EFFORTS.filter(level => mappedEfforts.includes(level))
  const declaredEffort = row.defaultEffort === 'none' ? 'off' : row.defaultEffort
  const rateRange = normalizeRateRange(row.rateRange)
  const contextOptions = Array.isArray(row.contextOptions) ? [...new Set(row.contextOptions
    .filter(value => Number.isSafeInteger(value) && value > 1 && value <= 10_000_000))].slice(0, 16) : []
  const policy = row.thinkingPolicy
  const thinkingPolicy = policy?.toggle === true && efforts.includes('off') && efforts.includes('medium')
    ? { toggle: true }
    : ['low', 'high'].every(level => efforts.includes(level) && PLAN_EFFORTS.includes(policy?.controls?.[level]) && policy.controls[level] !== 'off')
      ? { controls: { low: policy.controls.low, high: policy.controls.high }, automatic: policy.automatic === true }
      : undefined
  return {
    id,
    name: readableModelName(id, text(row.name, 160)),
    context: finite(row.context) ?? finite(row.contextWindow),
    ...(contextOptions.length ? { contextOptions } : {}),
    output: finite(row.output) ?? finite(row.maxOutputLength),
    ...(Number.isSafeInteger(row.maxInputLength) && row.maxInputLength > 0 && row.maxInputLength <= 10_000_000 ? { maxInputLength: row.maxInputLength } : {}),
    ...(row.toolStream === true ? { toolStream: true } : {}),
    attachment: typeof row.attachment === 'boolean' ? row.attachment : typeof row.vision === 'boolean' ? row.vision : null,
    reasoning: row.reasoning === true || efforts.length > 0,
    efforts,
    ...(thinkingPolicy ? { thinkingPolicy } : {}),
    ...(efforts.includes(declaredEffort) ? { defaultEffort: declaredEffort } : {}),
    // 目录声明「默认 = 服务端决定」（如 MiniMax 的 `default_effort: default`）：未选档位时不发 effort。
    ...(row.serverDefaultEffort === true && efforts.length ? { serverDefaultEffort: true } : {}),
    free: row.free === true || (row.free !== false && row.rate === 0),
    rate: finite(row.rate),
    rateWas: finite(row.rateWas),
    ...(rateRange ? { rateRange } : {}),
    rateLabel: text(row.rateLabel, 24),
    rateTone: ['neutral', 'info', 'success', 'warning'].includes(row.rateTone) ? row.rateTone : '',
    protocol: ['openai-completions', 'openai-responses', 'anthropic-messages'].includes(row.protocol) ? row.protocol : '',
    api: row.api && typeof row.api === 'object' ? {
      npm: text(row.api.npm, 120),
      url: text(row.api.url, 512),
      protocol: text(row.api.protocol, 40),
    } : null,
    // 严格白名单过滤内部路由元信息，防止上游任意字段透传进磁盘缓存。
    meta: row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta) ? Object.fromEntries([
      ...(typeof row.meta.maasType === 'string' && row.meta.maasType ? [['maasType', text(row.meta.maasType, 32)]] : []),
      ...(typeof row.meta.modelItemKey === 'string' && row.meta.modelItemKey ? [['modelItemKey', text(row.meta.modelItemKey, 160)]] : []),
      ...(typeof row.meta.itemId === 'string' || typeof row.meta.itemId === 'number' ? [['itemId', text(String(row.meta.itemId), 64)]] : []),
      ...(typeof row.meta.memoryProfile === 'string' && row.meta.memoryProfile ? [['memoryProfile', text(row.meta.memoryProfile, 64)]] : []),
      ...(row.meta.offEffortWire === 'none' ? [['offEffortWire', 'none']] : []),
      ...(row.meta.quworkDeepseek === true ? [['quworkDeepseek', true]] : []),
    ]) : undefined,
  }
}
