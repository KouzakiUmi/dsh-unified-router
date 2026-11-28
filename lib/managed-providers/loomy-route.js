import { isSseResponse, readSseFrames } from './sse-frames.js'

const modelFamily = value => typeof value === 'string' && /^(?:[\w.-]+\/){0,2}[\w. -]{1,128}$/.test(value.trim())
  ? /^(deepseek|spark|glm|qwen|mimo|kimi|minimax|step|doubao)(?=[-_.\s\d]|$)/i.exec(value.trim().split('/').at(-1))?.[1]?.toLowerCase() : undefined

/** 模型族（`deepseek` / `spark` / …）；识别不出返回 undefined。 */
export const modelFamilyOf = modelFamily

export function modelWasRerouted(requested, supplied) {
  const expected = modelFamily(requested)
  const actual = modelFamily(supplied)
  return !!expected && !!actual && expected !== actual
}

export function routeObservation(status, now = Date.now()) {
  return { status, checkedAt: now }
}

/**
 * 积分台账里最新一条扣费记录的模型族。
 *
 * 上游把请求静默降级到别的模型族时，响应体照旧谎报请求的模型名，只有
 * `/points/records` 的 `modelName` 记的是真实出站模型 —— 路由检测因此必须
 * 落到台账，不能只看目录或响应回显。
 */
export function ledgerModelFamily(modelName) {
  return modelFamily(typeof modelName === 'string' ? modelName.trim() : '')
}

/** 台账时间归一：秒级（< 1e12）补成毫秒；不可解析返回 null。 */
export function ledgerRecordTime(value) {
  const at = Number(value)
  if (!Number.isFinite(at) || at <= 0) return null
  return at < 1e12 ? at * 1000 : at
}

/**
 * 从台账页里挑「本次探测落下的那条」扣费记录。
 *
 * 页面按上游顺序（最新在前）遍历：第一条带 `modelName` 的记录即最新扣费。
 * 它的时间早于探测开始时刻就说明本次请求没落账（`null`），不能拿旧记录当证据。
 * 时间字段不可解析时退回按上游顺序取第一条。
 */
export function pickRouteRecord(rows, since) {
  for (const row of Array.isArray(rows) ? rows : []) {
    const model = typeof row?.modelName === 'string' ? row.modelName.trim() : ''
    if (!model) continue
    const at = ledgerRecordTime(row?.createdAt ?? row?.createTime ?? row?.time)
    if (at === null) return model
    if (since === undefined || at >= since) return model
    return null
  }
  return null
}

const frames = new TextEncoder()
const frameBytes = value => frames.encode(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`)
const errorFrame = message => frameBytes({ error: { message } })

export function observeLoomyStream(response, { modelId, signal, onMismatch, onRestricted }) {
  if (!isSseResponse(response) || !response.body) return response
  async function* check() {
    for await (const frame of readSseFrames(response.body, { signal, frameTooLarge: () => new Error('Loomy 回复事件过大') })) {
      const raw = frame.data.trim()
      if (raw === '[DONE]') { yield frameBytes(raw); return }
      let value
      try { value = JSON.parse(raw) } catch { value = raw }
      const supplied = typeof value === 'string' ? value : value?.model
      if (modelWasRerouted(modelId, supplied)) {
        onMismatch()
        yield errorFrame('Loomy 上游返回了不同模型族，已停止此次回复。')
        return
      }
      if (frame.event === 'error' || value?.error || (value?.code != null && !['0', '000000'].includes(String(value.code)))) {
        onRestricted?.(value)
        yield errorFrame('Loomy 上游拒绝此请求。')
        return
      }
      if (value && typeof value === 'object' && (Array.isArray(value.choices) || value.usage)) yield frameBytes(value)
    }
  }
  return new Response(ReadableStream.from(check()), { headers: { 'content-type': 'text/event-stream' } })
}
