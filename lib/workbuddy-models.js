import { readFile } from 'node:fs/promises'
import { writeJsonAtomic } from './host-io.js'
import { modelTokenBudget, normalizePlanParamMap, validateModelBudgetPatch, validatePlanParams } from './sensenova-params.js'
import { channelOutputBudget, defaultModelEffort, defaultModelOutputTokens, effectiveModelEffort, modelRecommendationExclusions } from './model-catalog.js'

export const WORKBUDDY_MODEL_WRITES = ['workbuddy.setModelEnabled', 'workbuddy.setModelParams', 'workbuddy.resetModels']

export function createWorkBuddyModelSettings(file, options = {}) {
  // 渠道默认输出上限（设置页可调）：只在上游目录没给输出规格时生效。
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
    const context = model.context > 0 ? model.context : 128_000
    // 目录声明的输出只是上游允许的最大值；默认值按上下文级别收口
    //（不超过窗口的 1/4，≥250K 档只在 1M 级上下文启用）。
    const declaredOutput = model.output > 0
      ? model.output
      : channelOutputBudget(defaultMaxOutput('workbuddy'), context)
    return {
      defaultContextWindow: context,
      defaultMaxOutputLength: declaredOutput !== null
        ? defaultModelOutputTokens(declaredOutput, context)
        : defaultModelOutputTokens(model.output, context),
    defaultVision: model.attachment,
    defaultEffort: defaultModelEffort(model.efforts, model.defaultEffort),
    }
  }
  const describe = catalog => {
    const exclusions = modelRecommendationExclusions(catalog, 'workbuddy')
    return catalog.map(model => {
      const defaultsForModel = defaults(model)
      const params = current.params[model.id] ?? {}
      return {
        ...model, ...defaultsForModel, params,
        enabled: !(current.disabled[model.id] ?? exclusions.has(model.id)),
        ...modelTokenBudget(params, defaultsForModel),
        vision: (params.supportsImage ?? defaultsForModel.defaultVision) === true,
        effectiveEffort: effectiveModelEffort(model.efforts, params.reasoningEffort, defaultsForModel.defaultEffort),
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
        if (method === 'workbuddy.resetModels') {
          await write({ ...current, disabled: {} })
          return describe(catalog)
        }
        const model = catalog.find(row => row.id === payload.modelId)
        if (!model) throw new Error('模型已变动，请刷新')
        if (method === 'workbuddy.setModelEnabled') {
          if (typeof payload.enabled !== 'boolean') throw new Error('模型开关无效')
          await write({ ...current, disabled: { ...current.disabled, [model.id]: !payload.enabled } })
        } else {
          const patch = validatePlanParams(payload.params)
          if (Object.hasOwn(patch, 'compat') || patch.reasoningEffort != null && !model.efforts.includes(patch.reasoningEffort)) throw new Error('模型参数无效')
          validateModelBudgetPatch(current.params[model.id], patch, defaults(model))
          await write({ ...current, params: { ...current.params, [model.id]: { ...current.params[model.id], ...patch } } })
        }
        return describe(catalog)
      })
      pending = task.catch(() => {})
      return task
    },
  }
}
