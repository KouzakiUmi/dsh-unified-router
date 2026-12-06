// Loomy 2.0 路由检测：只认 Workspace `points/by-turn` 返回的实际模型名。
// 响应体里的 `model` 是请求回显，不能证明上游真的用了该模型。

const MODEL_FAMILY = /^(?:(deepseek|spark|glm|qwen|mimo|kimi|minimax|step|doubao)(?=[-_.\s\d]|$)|(hy4)(?=flash|std|[-_.\s\d]|$))/i

export function modelFamilyOf(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!text || text.length > 160) return undefined
  return MODEL_FAMILY.exec(text.split('/').at(-1))?.slice(1).find(Boolean)?.toLowerCase()
}

export function modelWasRerouted(requested, supplied) {
  const expected = modelFamilyOf(requested)
  const actual = modelFamilyOf(supplied)
  return !!expected && !!actual && expected !== actual
}

// 实测（2026-12-05/06/07，真实受限账号）：改路由目标恒为 spark 族（spark-x2.6-low）。
// 请求 spark 族时，受限与否都会得到 spark 回执 —— 这种同族回执没有鉴别力。
export const ROUTE_FALLBACK_FAMILIES = new Set(['spark'])

/**
 * 延迟补判的判据（只认台账回执，不认响应回显）：
 * - 请求/回执任一模型族缺失（auto、未知族）→ 不判；
 * - 异族改路由 → restricted；
 * - 同族且请求族不是已知兜底族 → ready（有鉴别力：受限账号本会被改路由）；
 * - 同族但请求族是兜底族且已有受限结论 → 不判（不能证明账号已恢复，不清旧限制）。
 * 同步手测的判据保持原样（目录只有 spark 时探测 spark 属既有语义），本函数只用于补判。
 */
export function deferredRouteVerdict(requested, served, previousStatus) {
  const expected = modelFamilyOf(requested)
  const actual = modelFamilyOf(served)
  if (!expected || !actual) return undefined
  if (expected !== actual) return 'restricted'
  if (previousStatus === 'restricted' && ROUTE_FALLBACK_FAMILIES.has(expected)) return undefined
  return 'ready'
}

export function routeObservation(status, extra = {}) {
  return { status, checkedAt: Date.now(), ...extra }
}

/** `workspaceRequest` 已解包 data；兼容直接传完整信封。 */
export function servedModelFromTurn(value) {
  const data = value?.data && typeof value.data === 'object' && !Array.isArray(value.data) ? value.data : value
  if (!data || data.found !== true) return undefined
  const model = typeof data.modelName === 'string' ? data.modelName.trim() : ''
  return model || undefined
}
