import { defaultModelOutputTokens } from '../../../lib/model-catalog.js'

type Limits = { contextWindow?: number; maxTokens?: number }

function positive(value?: number): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** 写入拒绝冲突，读取旧配置时则只收紧目录能力，不改存档。显式请求可覆盖默认输出。 */
export function raccoonBudget(row?: Limits, saved?: Limits, requested?: number) {
  const capacity = positive(row?.contextWindow)
  const ceiling = positive(row?.maxTokens)
  const window = positive(saved?.contextWindow)
  const supported = window !== undefined && window > 1 && capacity !== undefined && window <= capacity
  const contextWindow = supported ? window : capacity !== undefined && capacity > 1 ? capacity : undefined
  const output = positive(requested) ?? positive(saved?.maxTokens) ?? defaultModelOutputTokens(ceiling, capacity)
  const maxTokens = Math.min(output, ceiling ?? Infinity, contextWindow === undefined ? Infinity : contextWindow - 1)
  return {
    contextWindow, maxTokens,
    valid: (saved?.contextWindow == null || supported)
      && (saved?.maxTokens == null || positive(saved.maxTokens) !== undefined) && output === maxTokens,
  }
}
