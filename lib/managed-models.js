// 自管多账号渠道共用的模型开关与参数持久化（{disabled, params} 原子写 + 串行队列）。
// 与 apikey-models.js / workbuddy-models.js 同构，按 providerId 隔离推荐排除规则。
import { readFile } from 'node:fs/promises'
import { writeJsonAtomic } from './host-io.js'
import { modelTokenBudget, modelTokenValue, normalizePlanParamMap, validateModelBudgetPatch, validatePlanParams } from './sensenova-params.js'
import { channelOutputBudget, channelOutputHardCap, defaultModelEffort, defaultModelOutputTokens, effectiveModelEffort, modelRecommendationExclusions, officialModelSpec } from './model-catalog.js'

export const MANAGED_MODEL_WRITES = Object.freeze([
  'managed.setModelEnabled',
  'managed.setModelParams',
  'managed.resetModels',
])

export function createManagedModelSettings(file, providerId, options = {}) {
  const hardCap = channelOutputHardCap(providerId)
  const outputCap = model => options.enforceCatalogLimits && model.output > 0
    ? Math.min(model.output, hardCap ?? Infinity) : hardCap
  const savedParams = model => {
    const saved = { ...current.params[model.id] }
    if (options.enforceCatalogLimits) {
      if (saved.maxTokens > model.output && model.output > 0) delete saved.maxTokens
      if (!model.contextOptions?.length && model.context > 0 && saved.contextWindow > model.context) delete saved.contextWindow
    }
    // 不能用旧设置把该传输未实现的图片、思考、协议等能力重新打开。
    const { contextWindow, ...rest } = saved
    const listed = Array.isArray(model.contextOptions) && model.contextOptions.includes(contextWindow)
    if (options.contextOnly) {
      // A withdrawn, once-supported selection is not permission to use the default instead.
      // 只保留目录声明过的档位：上下文与思考深度；图片、输出、compat 不从旧设置复活。
      const { maxTokens, ...capabilities } = rest
      const effort = typeof capabilities.reasoningEffort === 'string' && Array.isArray(model.efforts) && model.efforts.includes(capabilities.reasoningEffort)
        ? { reasoningEffort: rest.reasoningEffort } : {}
      const cap = outputCap(model)
      return { ...(contextWindow != null && (listed || options.isKnownModelWindow?.(model.id, contextWindow)) ? { contextWindow } : {}),
        ...(modelTokenValue(maxTokens) && (cap === null || maxTokens <= cap) ? { maxTokens } : {}), ...effort }
    }
    // 其它渠道保留自身已保存的参数（包括显式 null），只丢已撤回的离散窗。
    return contextWindow != null && Array.isArray(model.contextOptions) && !listed ? rest : saved
  }
  // 渠道默认输出上限（设置页可调）：只在上游与官方规格都没给输出值时生效。
  const defaultMaxOutput = typeof options.defaultMaxOutput === 'function' ? options.defaultMaxOutput : () => undefined
  let pending = file ? readFile(file, 'utf8').then(JSON.parse).catch(() => ({})) : Promise.resolve({})
  let current = { disabled: {}, params: {} }
  pending = pending.then(saved => {
    current = {
      disabled: Object.fromEntries(Object.entries(saved?.disabled ?? {}).filter(([, disabled]) => typeof disabled === 'boolean')),
      params: normalizePlanParamMap(saved?.params),
    }
  })

  const defaults = model => {
    const spec = officialModelSpec(model.id, providerId)
    const context = model.context > 0 ? model.context : (spec?.context > 0 ? spec.context : 128_000)
    // 目录/官方规格声明的输出只是「上游允许的最大值」，默认值还要按上下文级别收口
    //（不超过窗口的 1/4，≥250K 档只在 1M 级上下文启用），否则输出预算会把输入窗口挤死。
    const declaredOutput = model.output > 0 ? model.output : spec?.maxOutput > 0 ? spec.maxOutput : null
    const rawOutput = declaredOutput !== null
      ? defaultModelOutputTokens(declaredOutput, context)
      : (channelOutputBudget(defaultMaxOutput(providerId), context) ?? defaultModelOutputTokens(model.output, context))
    const output = hardCap !== null ? Math.min(hardCap, rawOutput) : rawOutput
    return {
      defaultContextWindow: context,
      defaultMaxOutputLength: output,
      defaultVision: typeof model.attachment === 'boolean' ? model.attachment : null,
      defaultEffort: model.thinkingPolicy?.automatic || model.serverDefaultEffort
        ? undefined
        : options.preserveDeclaredEffort && Array.isArray(model.efforts) && model.efforts.includes(model.defaultEffort)
          ? model.defaultEffort
          : defaultModelEffort(model.efforts ?? [], model.defaultEffort),
    }
  }

  const describe = catalog => {
    const exclusions = modelRecommendationExclusions(catalog, providerId)
    return catalog.map(model => {
      const defaultsForModel = defaults(model)
      const params = savedParams(model)
      const contextUnavailable = options.contextOnly && params.contextWindow != null && !model.contextOptions?.includes(params.contextWindow)
      const efforts = Array.isArray(model.efforts) ? model.efforts : []
      return {
        ...model,
        ...defaultsForModel,
        efforts,
        params,
        ...(contextUnavailable ? { contextUnavailable: true } : {}),
        enabled: !(current.disabled[model.id] ?? exclusions.has(model.id)),
        ...modelTokenBudget(params, defaultsForModel, outputCap(model)),
        ...(options.enforceCatalogLimits && model.contextOptions?.length && params.contextWindow != null
          ? { maxInputLength: params.contextWindow } : {}),
        vision: (params.supportsImage ?? defaultsForModel.defaultVision) === true,
        effectiveEffort: effectiveModelEffort(efforts, params.reasoningEffort, defaultsForModel.defaultEffort),
        reasoning: efforts.length > 0 || model.reasoning === true,
      }
    })
  }

  const write = async next => {
    if (!file) throw new Error('模型设置存储不可用')
    await writeJsonAtomic(file, next)
    current = next
  }
  const cloneSettings = value => JSON.parse(JSON.stringify(value))

  return {
    async list(catalog) { await pending; return describe(catalog) },
    async snapshot() {
      await pending
      return cloneSettings(current)
    },
    restore(saved) {
      const task = pending.then(async () => {
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)
          || !saved.disabled || typeof saved.disabled !== 'object' || Array.isArray(saved.disabled)
          || !saved.params || typeof saved.params !== 'object' || Array.isArray(saved.params)) {
          throw new Error('模型设置快照无效')
        }
        await write(cloneSettings({ disabled: saved.disabled, params: saved.params }))
      })
      pending = task.catch(() => {})
      return task
    },
    change(method, payload, getCatalog, signal) {
      const task = pending.then(async () => {
        signal?.throwIfAborted()
        const catalog = getCatalog()
        if (!catalog.length) throw new Error('请先刷新模型目录')
        if (method === 'managed.resetModels') {
          await write({ ...current, disabled: {} })
          return describe(catalog)
        }
        const model = catalog.find(row => row.id === payload.modelId)
        if (!model) throw new Error('模型已变动，请刷新')
        if (method === 'managed.setModelEnabled') {
          if (typeof payload.enabled !== 'boolean') throw new Error('模型开关无效')
          await write({ ...current, disabled: { ...current.disabled, [model.id]: !payload.enabled } })
        } else {
          const patch = validatePlanParams(payload.params)
          if (options.contextOnly && Object.keys(patch).some(field => !['contextWindow', 'maxTokens', 'reasoningEffort'].includes(field))) throw new Error('该模型仅支持调整上下文档位、输出上限与思考深度')
          const efforts = Array.isArray(model.efforts) ? model.efforts : []
          if (patch.reasoningEffort != null && !efforts.includes(patch.reasoningEffort)) {
            throw new Error('模型参数无效')
          }
          if (patch.contextWindow != null && (Array.isArray(model.contextOptions) ? !model.contextOptions.includes(patch.contextWindow) : options.contextOnly)) {
            throw new Error('该模型不支持此上下文档位，请刷新目录')
          }
          const prev = savedParams(model)
          if (options.enforceCatalogLimits) {
            if (!model.contextOptions?.length && model.context > 0 && patch.contextWindow > model.context) throw new Error('上下文窗口超出模型限制')
          }
          validateModelBudgetPatch(prev, patch, defaults(model), outputCap(model))
          const merged = { ...prev, ...patch }
          if (patch.compat === null) delete merged.compat
          else if (patch.compat && typeof patch.compat === 'object') merged.compat = { ...(prev.compat ?? {}), ...patch.compat }
          await write({ ...current, params: { ...current.params, [model.id]: merged } })
        }
        return describe(catalog)
      })
      pending = task.catch(() => {})
      return task
    },
  }
}
