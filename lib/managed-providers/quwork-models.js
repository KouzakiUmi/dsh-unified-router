import { readQuWorkJson } from './quwork-json.js'
import { PRODUCT_RATE_NOTICES } from '../channel-contract.js'
import { modelTokenValue } from '../sensenova-params.js'

export const QUWORK_BASE_URL = 'https://llm.quwork.cn/v1'
const CONFIG_URL = 'https://img1.rrzuji.cn/qurvis-package/latest/qurvis-desktop-model-config.json'
const unavailable = () => new Error('QuWork 模型目录不可用')

// 官方产品配置 v17（2026-12-31）。远端字段只用于核对，实际出站的 compat 仅由这组固定值构造。
export const QUWORK_DEEPSEEK_COMPAT = Object.freeze({
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  maxTokensField: 'max_tokens',
  requiresReasoningContentOnAssistantMessages: true,
  thinkingFormat: 'deepseek',
  supportsStrictMode: true,
})

function deepseekSettings(model) {
  if (model.id !== 'deepseek-flash' && model.id !== 'deepseek-v4-pro') return {}
  if (!Object.entries(QUWORK_DEEPSEEK_COMPAT).every(([key, value]) => model.compat?.[key] === value)) return {}
  const efforts = ['off', 'low', 'high', 'max'].filter(level => model.reasoningEfforts?.[level] === level)
  if (!efforts.some(level => level !== 'off')) return {}
  return {
    reasoning: true, efforts, meta: { quworkDeepseek: true },
    ...(efforts.includes(model.defaultEffort) ? { defaultEffort: model.defaultEffort } : { serverDefaultEffort: true }),
  }
}

// 两处来源均限制响应体，禁止跳转。公开配置只能描述模型，不能决定凭据的发送目标。
async function readCatalog(handle, url, signal, modelKey) {
  signal.throwIfAborted()
  const headers = { Accept: 'application/json' }
  if (modelKey) headers.Authorization = 'Bearer ' + modelKey
  const response = await handle.fetch(url, { method: 'GET', headers, credentials: 'omit', redirect: 'error', signal })
  return readQuWorkJson(response, url, signal)
}

function indexModels(rows) {
  if (!Array.isArray(rows)) throw unavailable()
  const result = new Map()
  for (const row of rows) {
    const id = row?.id
    if (typeof id !== 'string' || !id || id.length > 256 || id.trim() !== id || /\p{C}/u.test(id) ||
        ['__proto__', 'constructor', 'prototype', '__hide_all__'].includes(id) || result.has(id)) throw unavailable()
    result.set(id, row)
  }
  return result
}

function intersect(account, config) {
  if (config?.enabled === false) return []
  if (config?.enabled !== true || (config.schemaVersion !== undefined && config.schemaVersion !== 1) ||
      !Array.isArray(config.providers)) throw unavailable()
  const providers = config.providers.filter(row => row?.id === 'qurwork')
  if (providers.length !== 1) throw unavailable()
  const provider = providers[0]
  if (provider.enabled === false) return []
  if ((provider.enabled !== undefined && provider.enabled !== true) ||
      provider.api !== 'openai-completions' || provider.baseURL !== QUWORK_BASE_URL) throw unavailable()
  const declared = indexModels(provider.models)
  const models = []
  for (const [id, row] of account) {
    const model = declared.get(id)
    if (!model || model.enabled === false || row.enabled === false) continue
    if (model.enabled !== true || (row.enabled !== undefined && row.enabled !== true)) throw unavailable()
    // 标准 /models 可以只给 ID。只用同 ID 的产品配置补齐账号缺失的规格。
    const context = row.context_window ?? row.contextWindow ?? model.contextWindow
    if (!modelTokenValue(context)) throw unavailable()
    // 输出规格缺席（账号与产品配置都没有 maxTokens）不是错误：由渠道「默认输出上限」
    // 设置按上下文收口补缺（设计规范 §3.3）。只有「给了但不合法」或超过上下文才拒绝。
    const output = row.max_output_tokens ?? row.max_tokens ?? row.maxTokens ?? model.maxTokens
    if (output !== undefined && (!modelTokenValue(output) || output > context)) throw unavailable()
    const attachment = row.supportsImage ?? (Array.isArray(row.input_modalities)
      ? row.input_modalities.includes('image') : model.supportsImage)
    const name = [row.name, model.name].find(value =>
      typeof value === 'string' && value.trim() && value.length <= 160 && !/\p{C}/u.test(value))
    const rateLabel = model.badge?.text
    models.push({
      id, name: name?.trim() || id, context,
      ...(modelTokenValue(output) ? { output } : {}),
      protocol: 'openai-completions',
      attachment: typeof attachment === 'boolean' ? attachment : null,
      ...deepseekSettings(model),
      ...(typeof rateLabel === 'string' && Object.hasOwn(PRODUCT_RATE_NOTICES, rateLabel)
        ? { rateLabel, rateTone: PRODUCT_RATE_NOTICES[rateLabel] } : {}),
    })
  }
  return models
}

export async function fetchQuWorkModels(handle, { signal } = {}) {
  const request = AbortSignal.any([signal, handle.signal, AbortSignal.timeout(10_000)].filter(Boolean))
  request.throwIfAborted()
  try {
    const key = (await handle.getCredential())?.modelKey
    if (typeof key !== 'string' || !/^[!-~]{1,8192}$/.test(key)) throw unavailable()
    const catalog = await readCatalog(handle, QUWORK_BASE_URL + '/models', request, key)
    if (catalog?.error != null || catalog?.success === false ||
        (catalog?.object !== undefined && catalog.object !== 'list')) throw unavailable()
    const account = indexModels(catalog?.data)
    // 只有明确空目录才能撤回旧证据。网络或格式错误交给管理器保留上次成功结果。
    if (!account.size) return []
    return intersect(account, await readCatalog(handle, CONFIG_URL, request))
  } catch {
    request.throwIfAborted()
    throw unavailable()
  }
}
