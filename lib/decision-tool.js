// 统一 SystemOne 决策工具。渠道只声明端点、模型与凭据解析方式；请求校验、
// 安全错误、响应投影与工具注册由本模块共享，不把决策模型塞进聊天目录。
import { wireJson } from './channel-contract.js'
import { channelSpec } from './channel-specs.js'
import { isWebError, readWebJson, throwIfWebAborted, withWebTimeout } from './web-provider-utils.js'

export const DECISION_TOOL_NAME = 'decision'
export const DECISION_TIMEOUT_MS = 60_000
export const DECISION_MAX_BYTES = 2 * 1024 * 1024
export const DECISION_MAX_QUESTIONS = 32
export const DECISION_MAX_OPTIONS = 255
export const DECISION_MAX_STATE_CHARS = 1_000_000
export const DECISION_QUESTION_TYPES = Object.freeze(['choice', 'noul', 'score'])

class DecisionError extends Error {
  constructor(message, cause) {
    super(message, cause === undefined ? {} : { cause })
    this.name = 'DecisionError'
  }
}

const decisionError = (message, cause) => new DecisionError(message, cause)

export function isDecisionError(error) {
  return error instanceof DecisionError || error?.name === 'DecisionError'
}

export const DECISION_PROVIDERS = Object.freeze([
  Object.freeze({
    id: 'agnes',
    title: channelSpec('agnes')?.title ?? 'Agnes',
    endpoint: 'https://api.agnes-ai.cn/v1/systemone',
    credentialRefs: Object.freeze(['UNIFIED_ROUTER_AGNES_API_KEY']),
    credentialChannels: Object.freeze(['agnes']),
    models: Object.freeze(['agnes-sys1-1.0']),
    defaultModel: 'agnes-sys1-1.0',
  }),
  Object.freeze({
    id: 'bailian',
    title: channelSpec('bailian')?.title ?? '阿里云百炼',
    endpoint: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone',
    credentialRefs: Object.freeze(['UNIFIED_ROUTER_BAILIAN_API_KEY']),
    standardCredentialRef: 'UNIFIED_ROUTER_BAILIAN_STANDARD_API_KEY',
    credentialChannels: Object.freeze(['bailian', 'bailian-api']),
    models: Object.freeze(['decision-model']),
    defaultModel: 'decision-model',
  }),
  Object.freeze({
    id: 'antmaas',
    title: channelSpec('antmaas')?.title ?? '蚂蚁数科 Token Plan',
    endpoint: 'https://maas-api.antdigital.com/v1/systemone',
    credentialRefs: Object.freeze(['UNIFIED_ROUTER_ANTMAAS_API_KEY']),
    credentialChannels: Object.freeze(['antmaas']),
    models: Object.freeze([
      'lingdt-decision-1.1-4b', 'lingdt-decision-1.1-27b', 'lingdt-decision-1.0', 'lingdt-decision-fast-1.0',
    ]),
    defaultModel: 'lingdt-decision-1.1-4b',
  }),
])

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const unsafeKey = key => ['__proto__', 'prototype', 'constructor'].includes(key)

export function decisionProvider(id) {
  return DECISION_PROVIDERS.find(provider => provider.id === id) ?? null
}

export function decisionModelFor(provider, requested) {
  const spec = decisionProvider(provider)
  if (!spec) return ''
  const value = typeof requested === 'string' && requested.trim() ? requested.trim() : spec.defaultModel
  if (provider === 'bailian' && value === 'decision-model-preview') return 'decision-model'
  return spec.models.includes(value) ? value : ''
}

function stateText(value) {
  let text
  if (typeof value === 'string') text = value.trim()
  else {
    try { text = JSON.stringify(value) } catch { throw decisionError('决策状态必须是可序列化的 JSON。') }
  }
  if (!text || text === 'null' || text === '{}' || text === '[]') throw decisionError('决策状态不能为空。')
  if (text.length > DECISION_MAX_STATE_CHARS) throw decisionError('决策状态过长。')
  return text
}

function cleanJson(value, label) {
  const clean = wireJson(value)
  if (clean === undefined) throw decisionError(`${label}必须是有效 JSON。`)
  return clean
}

function normalizeCriteria(type, value) {
  if (value === undefined) {
    if (type === 'noul') return undefined
    throw decisionError(`${type === 'choice' ? '选择题' : '评分题'}必须提供 criteria。`)
  }
  if (type === 'choice') {
    if (!isRecord(value) && !Array.isArray(value)) throw decisionError('选择题 criteria 必须是对象或数组。')
    const count = Array.isArray(value) ? value.length : Object.keys(value).length
    if (count < 1 || count > DECISION_MAX_OPTIONS) throw decisionError(`选择题选项数量须在 1–${DECISION_MAX_OPTIONS} 之间。`)
    if (!Array.isArray(value) && Object.keys(value).some(unsafeKey)) throw decisionError('选择题选项名称无效。')
  } else if (type === 'score') {
    if (!Array.isArray(value) || value.length < 2 || value.length > DECISION_MAX_OPTIONS) {
      throw decisionError(`评分题 criteria 须包含 2–${DECISION_MAX_OPTIONS} 个等级。`)
    }
  } else if (!isRecord(value)) {
    throw decisionError('判断题 criteria 必须是对象。')
  }
  return cleanJson(value, 'criteria')
}

export function normalizeDecisionQuestions(value) {
  if (!isRecord(value)) throw decisionError('questions 必须是按名称组织的问题对象。')
  const entries = Object.entries(value)
  if (!entries.length || entries.length > DECISION_MAX_QUESTIONS) {
    throw decisionError(`问题数量须在 1–${DECISION_MAX_QUESTIONS} 之间。`)
  }
  return Object.fromEntries(entries.map(([name, raw]) => {
    if (!name || name.length > 64 || unsafeKey(name)) throw decisionError('问题名称无效。')
    if (!isRecord(raw)) throw decisionError(`问题 ${name} 必须是对象。`)
    if (Object.keys(raw).some(key => !['type', 'instructions', 'criteria'].includes(key))) {
      throw decisionError(`问题 ${name} 含有不支持的字段。`)
    }
    const type = raw.type
    if (!DECISION_QUESTION_TYPES.includes(type)) throw decisionError(`问题 ${name} 的类型无效。`)
    const criteria = normalizeCriteria(type, raw.criteria)
    const instructions = raw.instructions === undefined ? undefined : cleanJson(raw.instructions, `问题 ${name} 的 instructions`)
    if (instructions !== undefined && typeof instructions !== 'string' && !Array.isArray(instructions) && !isRecord(instructions)) {
      throw decisionError(`问题 ${name} 的 instructions 类型无效。`)
    }
    if (instructions === undefined && criteria === undefined) throw decisionError(`问题 ${name} 必须提供 instructions 或 criteria。`)
    if (typeof instructions === 'string' && instructions.length > DECISION_MAX_STATE_CHARS) throw decisionError(`问题 ${name} 的 instructions 过长。`)
    return [name, {
      type,
      ...(instructions !== undefined ? { instructions } : {}),
      ...(criteria !== undefined ? { criteria } : {}),
    }]
  }))
}

export function normalizeDecisionInput(args) {
  if (!isRecord(args)) throw decisionError('决策参数无效。')
  const provider = typeof args.provider === 'string' && args.provider.trim() ? args.provider.trim() : ''
  if (provider && !decisionProvider(provider)) throw decisionError('不支持的决策渠道。')
  const model = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : ''
  if (model && !DECISION_PROVIDERS.some(spec => decisionModelFor(spec.id, model))) throw decisionError('不支持的决策模型。')
  if (provider && model && !decisionModelFor(provider, model)) throw decisionError('决策模型与渠道不匹配。')
  return { provider, model, state: stateText(args.state), questions: normalizeDecisionQuestions(args.questions) }
}

function httpError(status) {
  if (status === 401 || status === 403) return decisionError('决策服务鉴权失败，请检查 API Key。')
  if (status === 429) return decisionError('决策服务请求过于频繁，请稍后重试。')
  if (status >= 500) return decisionError('决策服务暂时不可用，请稍后重试。')
  return decisionError('决策服务拒绝了请求。')
}

function projectUsage(value) {
  if (!isRecord(value)) return undefined
  const usage = {}
  for (const field of ['input_tokens', 'output_tokens', 'total_tokens']) {
    if (Number.isFinite(value[field]) && value[field] >= 0) usage[field] = value[field]
  }
  return Object.keys(usage).length ? usage : undefined
}

function projectResponse(spec, model, payload, questions) {
  if (!isRecord(payload) || payload.error !== undefined && payload.error !== null) throw decisionError('决策服务响应异常。')
  if (!isRecord(payload.answers) || !Object.keys(payload.answers).length) throw decisionError('决策服务未返回有效 answers。')
  const requested = isRecord(questions) ? questions : {}
  const answerKeys = Object.keys(payload.answers)
  if (answerKeys.some(name => !Object.hasOwn(requested, name))) throw decisionError('决策服务返回了未请求的问题。')
  const answers = {}
  for (const [name, question] of Object.entries(requested)) {
    const value = payload.answers[name]
    if (!isRecord(value)) throw decisionError('决策服务未返回完整 answers。')
    if (value.type !== undefined && value.type !== question.type) throw decisionError('决策服务返回的答案类型不匹配。')
    const valid = question.type === 'choice' ? typeof value.choice === 'string' && value.choice.length > 0
      : question.type === 'noul' ? typeof value.noul === 'number' && Number.isFinite(value.noul)
        : question.type === 'score' ? typeof value.score === 'number' && Number.isFinite(value.score) : false
    if (!valid) throw decisionError('决策服务返回的答案格式异常。')
    if (question.type === 'choice' && (
      (isRecord(question.criteria) && Object.keys(question.criteria).length > 0 && !Object.hasOwn(question.criteria, value.choice))
      || (Array.isArray(question.criteria) && question.criteria.length > 0 && question.criteria.every(item => typeof item === 'string') && !question.criteria.includes(value.choice))
    )) {
      throw decisionError('决策服务返回的答案不在选项内。')
    }
    answers[name] = cleanJson(value, 'answer')
  }
  if (!Object.keys(answers).length) throw decisionError('决策服务未返回有效 answers。')
  const usage = projectUsage(payload.usage)
  return {
    provider: spec.id,
    model: typeof payload.model === 'string' && payload.model ? payload.model.slice(0, 160) : model,
    answers,
    ...(usage ? { usage } : {}),
    ...(typeof payload.request_id === 'string' && payload.request_id ? { requestId: payload.request_id.slice(0, 160) } : {}),
    ...(Number.isFinite(payload.latency_ms) && payload.latency_ms >= 0 ? { latencyMs: payload.latency_ms } : {}),
  }
}

export function createDecisionRuntime({
  readCredential = async () => null,
  isEnabled = () => false,
  modelFor = id => decisionProvider(id)?.defaultModel ?? '',
  fetchImpl = globalThis.fetch,
} = {}) {
  const resolveCredential = async id => {
    const spec = decisionProvider(id)
    if (!spec) return null
    for (const ref of spec.credentialRefs) {
      const apiKey = await readCredential(ref)
      if (apiKey) return { apiKey, endpoint: spec.endpoint }
    }
    if (spec.standardCredentialRef) {
      const raw = await readCredential(spec.standardCredentialRef)
      if (!raw) return null
      const { bailianWorkspaceConnection } = await import('./apikey-providers/bailian-acs3.js')
      const connection = bailianWorkspaceConnection(raw)
      return { apiKey: connection.apiKey, endpoint: connection.endpoint + '/compatible-mode/v1/systemone' }
    }
    return null
  }
  return {
    isEnabled,
    resolveCredential,
    modelFor,
    fetchImpl,
  }
}

export async function executeDecision(args, {
  isEnabled = () => false,
  resolveCredential = async () => null,
  modelFor,
  fetchImpl = globalThis.fetch,
  timeoutMs = DECISION_TIMEOUT_MS,
  maxBytes = DECISION_MAX_BYTES,
  signal,
} = {}) {
  const input = normalizeDecisionInput(args)
  throwIfWebAborted(signal)
  let candidates = DECISION_PROVIDERS
  if (input.provider) candidates = DECISION_PROVIDERS.filter(spec => spec.id === input.provider)
  else if (input.model) candidates = DECISION_PROVIDERS.filter(spec => decisionModelFor(spec.id, input.model))
  for (const spec of candidates) {
    throwIfWebAborted(signal)
    if (!(await isEnabled(spec.id))) {
      if (input.provider) throw decisionError('该渠道的结构化决策未开启。')
      continue
    }
    let credential = null
    try { credential = await resolveCredential(spec.id) } catch { /* 自动选择时跳过不可读凭据。 */ }
    if (!credential || typeof credential.apiKey !== 'string' || !credential.apiKey) {
      if (input.provider) throw decisionError('该渠道未配置可用的决策 API Key。')
      continue
    }
    const configured = !input.model && typeof modelFor === 'function' ? modelFor(spec.id) : ''
    const model = input.model
      ? decisionModelFor(spec.id, input.model)
      : (decisionModelFor(spec.id, configured) || spec.defaultModel)
    if (!model) throw decisionError('不支持的决策模型。')
    // 凭据解析可能跨 await（含百炼动态导入）；真正提交前复核开关，避免解析途中已撤销仍计费。
    if (!(await isEnabled(spec.id))) {
      if (input.provider) throw decisionError('该渠道的结构化决策未开启。')
      continue
    }
    const endpoint = typeof credential.endpoint === 'string' && credential.endpoint ? credential.endpoint : spec.endpoint
    return withWebTimeout(signal, timeoutMs, async timeout => {
      try {
        if (!(await isEnabled(spec.id))) throw decisionError('该渠道的结构化决策未开启。')
        throwIfWebAborted(timeout)
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${credential.apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ model, state: input.state, questions: input.questions }),
          signal: timeout,
          redirect: 'error',
        })
        if (!response.ok) {
          try { await response.body?.cancel() } catch {}
          throw httpError(response.status)
        }
        return projectResponse(spec, model, await readWebJson(response, maxBytes, timeout), input.questions)
      } catch (error) {
        if (signal?.aborted === true) throw decisionError('决策请求已取消。', error)
        if (timeout.aborted) throw decisionError('决策请求超时。', error)
        if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.code === 'ETIMEDOUT') {
          throw decisionError('决策请求超时。', error)
        }
        if (isWebError(error)) throw decisionError(error.message.replace(/^网页服务/, '决策服务'), error)
        if (isDecisionError(error)) throw error
        throw decisionError('决策服务请求失败。', error)
      }
    })
  }
  throw decisionError(input.provider ? '该渠道的结构化决策不可用。' : '没有可用的结构化决策渠道，请配置并开启至少一个渠道。')
}

export async function decisionProviderStatus({ isEnabled = () => false, resolveCredential = async () => null, modelFor = (id) => decisionProvider(id)?.defaultModel ?? '' } = {}) {
  const rows = []
  for (const spec of DECISION_PROVIDERS) {
    const enabled = await isEnabled(spec.id) === true
    let hasKey = false
    try {
      const credential = await resolveCredential(spec.id)
      hasKey = typeof credential?.apiKey === 'string' && credential.apiKey.length > 0
    } catch { /* 状态只报告可用性，不暴露凭据读取错误。 */ }
    const model = modelFor(spec.id)
    rows.push({
      provider: spec.id,
      title: spec.title,
      models: [...spec.models],
      model: spec.models.includes(model) ? model : spec.defaultModel,
      enabled,
      hasKey,
      available: enabled && hasKey,
    })
  }
  return rows
}

export function registerDecisionTool({ tools, defineTool, ...runtime } = {}) {
  if (typeof tools?.register !== 'function' || typeof defineTool !== 'function') throw new Error('宿主工具服务未就绪。')
  const unregister = tools.register(defineTool({
    name: DECISION_TOOL_NAME,
    description: '调用 SystemOne 结构化决策模型，在 answers 中返回 choice / noul / score 结果与概率、置信度。'
      + '适用于路由、审核、分流、评分和结果校验，不生成聊天正文。provider 可省略；model 须与 provider 匹配。',
    parameters: {
      provider: { type: 'string', enum: DECISION_PROVIDERS.map(spec => spec.id), description: '决策渠道：agnes / bailian / antmaas；省略时选择第一个已开启且有 Key 的渠道。' },
      model: { type: 'string', description: '决策模型；省略时使用该渠道默认模型。' },
      state: { type: 'json', required: true, description: '当前状态文本或可序列化的结构化 JSON。' },
      questions: { type: 'object', additionalProperties: true, required: true, description: '命名问题对象。每题含 type（choice/noul/score）、可选 instructions 与 criteria。' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        provider: { type: 'string', required: true },
        model: { type: 'string', required: true },
        answers: { type: 'object', additionalProperties: true, required: true },
        usage: { type: 'object', additionalProperties: true },
        requestId: { type: 'string' },
        latencyMs: { type: 'number' },
      } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      presentationMeta: (_args, value) => ({ provider: value.provider, model: value.model, answers: value.answers }),
    },
    presentCall: () => ({ card: 'generic', title: '结构化决策', kind: 'other' }),
    timeoutMs: DECISION_TIMEOUT_MS + 15_000,
    execute: (args, { signal }) => executeDecision(args, { ...runtime, signal }),
  }))
  return () => unregister()
}
