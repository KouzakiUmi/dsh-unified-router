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
