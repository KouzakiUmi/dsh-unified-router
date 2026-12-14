import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { channelSpec } from './channel-specs.js'
import { modelTokenBudget, normalizePlanParamMap, validateModelBudgetPatch, validatePlanParams } from './sensenova-params.js'
import { channelOutputBudget, defaultModelEffort, defaultModelOutputTokens, effectiveModelEffort, modelRecommendationExclusions, officialModelSpec } from './model-catalog.js'

export const APIKEY_MODEL_WRITES = ['apikey.setModelEnabled', 'apikey.setModelParams', 'apikey.resetModels']

// API Key 渠道（Agnes / 云知声）共用的模型开关与参数存储：形状与
// workbuddy-models.js 一致（{disabled, params} 落盘、原子写、串行队列），
// 目录行见 docs/APIKEY-CHANNELS.md §2；差异只在方法名前缀、providerId 注入
// 与 describe 额外返回 reasoning 标记。
export function createApiKeyModelSettings(file, providerId, options = {}) {
  // 渠道默认输出上限（设置页可调）：**只在上游与官方规格都没有输出值时生效**。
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
    //（不超过窗口的 1/4，≥250K 档只在 1M 级上下文启用）。
    const declaredOutput = model.output > 0 ? model.output : spec?.maxOutput > 0 ? spec.maxOutput : null
    const output = declaredOutput !== null
      ? defaultModelOutputTokens(declaredOutput, context)
      : (channelOutputBudget(defaultMaxOutput(providerId), context) ?? defaultModelOutputTokens(model.output, context))
    return {
      defaultContextWindow: context,
      defaultMaxOutputLength: model.defaultOutput > 0
        ? Math.min(defaultModelOutputTokens(model.defaultOutput, context), output)
        : output,
      defaultVision: model.attachment,
      defaultEffort: options.preserveDeclaredEffort && Array.isArray(model.efforts) && model.efforts.includes(model.defaultEffort)
        ? model.defaultEffort
        : defaultModelEffort(model.efforts, model.defaultEffort),
    }
  }
  // 仅在本模型确有目录上限时收紧，不能把默认推导值当成上游限制。
  const enforceLimits = channelSpec(providerId)?.capabilities.enforceCatalogLimits === true
  const caps = model => enforceLimits ? {
    context: model.context > 0 ? model.context : null,
    output: model.output > 0 ? model.output : null,
  } : { context: null, output: null }
  const capContext = (params, cap) => cap !== null && params?.contextWindow > cap
    ? { ...params, contextWindow: cap }
    : params
  const describe = catalog => {
    const exclusions = modelRecommendationExclusions(catalog, providerId)
    return catalog.map(model => {
      const defaultsForModel = defaults(model)
      const params = current.params[model.id] ?? {}
      const limits = caps(model)
      return {
        ...model, ...defaultsForModel, params,
        enabled: !(current.disabled[model.id] ?? exclusions.has(model.id)),
        ...modelTokenBudget(capContext(params, limits.context), defaultsForModel, limits.output),
        vision: (params.supportsImage ?? defaultsForModel.defaultVision) === true,
        effectiveEffort: effectiveModelEffort(model.efforts,
          options.normalizeEffort?.(model, params.reasoningEffort) ?? params.reasoningEffort,
          defaultsForModel.defaultEffort),
        reasoning: model.efforts.length > 0,
      }
    })
  }

  const write = async next => {
    if (!file) throw new Error('模型设置存储不可用')
    const temporary = file + '.' + randomUUID() + '.tmp'
    try {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      await writeFile(temporary, JSON.stringify(next), { mode: 0o600 })
      await rename(temporary, file)
    } finally { await unlink(temporary).catch(() => {}) }
    current = next
  }
  const cloneSettings = value => JSON.parse(JSON.stringify(value))
  return {
    async list(catalog) { await pending; return describe(catalog) },
    // 发布失败后的回滚必须恢复完整覆盖映射，不能靠 setModelParams 的 merge 逆操作：
    // 空对象无法通过参数校验，merge 也无法删掉本次新增的字段。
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
        if (method === 'apikey.resetModels') {
          await write({ ...current, disabled: {} })
          return describe(catalog)
        }
        const model = catalog.find(row => row.id === payload.modelId)
        if (!model) throw new Error('模型已变动，请刷新')
        if (method === 'apikey.setModelEnabled') {
          if (typeof payload.enabled !== 'boolean') throw new Error('模型开关无效')
          await write({ ...current, disabled: { ...current.disabled, [model.id]: !payload.enabled } })
        } else {
          const patch = validatePlanParams(payload.params)
          if (Object.hasOwn(patch, 'compat') || patch.reasoningEffort != null && !model.efforts.includes(patch.reasoningEffort)) throw new Error('模型参数无效')
          const limits = caps(model)
          if (limits.context !== null && patch.contextWindow > limits.context) throw new Error('上下文窗口超出模型限制')
          validateModelBudgetPatch(capContext(current.params[model.id], limits.context), patch, defaults(model), limits.output)
          await write({ ...current, params: { ...current.params, [model.id]: { ...current.params[model.id], ...patch } } })
        }
        return describe(catalog)
      })
      pending = task.catch(() => {})
      return task
    },
  }
}
