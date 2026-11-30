import { isSseResponse, readSseFrames } from './sse-frames.js'

const modelFamily = value => typeof value === 'string' && /^(?:[\w.-]+\/){0,2}[\w. -]{1,128}$/.test(value.trim())
  ? /^(?:(deepseek|spark|glm|qwen|mimo|kimi|minimax|step|doubao)(?=[-_.\s\d]|$)|(hy4)(?=flash|std|[-_.\s\d]|$))/i
    .exec(value.trim().split('/').at(-1))?.slice(1).find(Boolean)?.toLowerCase() : undefined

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

/**
 * 从 `/points/by-turn?turnId=` 的回执里取「本次调用实际由谁服务」。
 *
 * 这是**权威判据**：`/points/records` 是分页副本（`pageSize=10` 甚至会命中
 * 边缘缓存页、滞后数小时），而 `by-turn` 按 `turnId` 精确回溯**本次**那一笔，
 * 实测四个账号都是在请求结束后立即 `found:true`，不需要等待台账刷新。
 *
 * 只认 `found === true` 且带非空 `modelName` 的回执；其余（参数错、未落账、
 * 空 `modelName`）一律返回 `undefined`，让调用方保留原结论而不是误判。
 */
export function servedModelFromTurn(body) {
  const data = body?.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : undefined
  if (!data || data.found !== true) return undefined
  const model = typeof data.modelName === 'string' ? data.modelName.trim() : ''
  return model || undefined
}

/** 本次调用实际消耗的积分（`by-turn` / 响应 usage 里的 `points_consumed`）。 */
export function pointsConsumedOf(body) {
  const value = Number(body?.data?.points_consumed ?? body?.points_consumed)
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** 台账时间归一：秒级（< 1e12）补成毫秒；不可解析返回 null。 */
export function ledgerRecordTime(value) {
  const at = Number(value)
  if (!Number.isFinite(at) || at <= 0) return null
  return at < 1e12 ? at * 1000 : at
}

/**
 * 把「探测开始时刻」的毫秒时间戳折算成**台账所在的秒级刻度**（毫秒表示）。
 *
 * 上游台账的 `createdAt` 是 epoch **秒**（`1795885490`），探测侧拿到的是
 * 毫秒（`1795987400651`）。两者直接比较时，秒级记录经 `*1000` 归一后最高
 * 只到该秒的整点，**永远小于**探测开始时刻里的毫秒尾数 —— 于是「本次刚
 * 落账」的记录会被判成「未落账」，检测恒为 `unknown`（真实缺陷）。
 *
 * 所以比较前先把探测时刻向下取整到秒，再留 `slackMs` 的余量吸收「探测请求
 * 发起与台账落点跨秒」的边界。只用于**时间比较**，不要拿它当时间戳存盘。
 */
export function ledgerSinceFloor(since, slackMs = 1000) {
  const at = Number(since)
  if (!Number.isFinite(at) || at <= 0) return null
  return Math.floor(at / 1000) * 1000 - Math.max(0, Number(slackMs) || 0)
}

/**
 * 从台账页里挑「本次探测落下的那条」扣费记录。
 *
 * 提供 turnId 时，只接受与本次请求关联的记录；空 ID 或别的轮次不能充当证据。
 * 提供开始时间时，记录还须通过时间下限检查。
 *
 * ⚠ `since` 会被 `ledgerSinceFloor` 归一到秒级刻度后再比较 —— 传毫秒原值
 * 直接比 `at >= since` 会让刚落账的记录被判成未落账（见该函数注释）。
 */
export function pickRouteRecord(rows, since, turnId) {
  const floor = since === undefined ? undefined : ledgerSinceFloor(since)
  for (const row of Array.isArray(rows) ? rows : []) {
    // A recent charge can be from concurrent chat. Do not use its timestamp
    // alone to decide whether to block the account.
    if (turnId !== undefined && (row?.turnId ?? row?.turn_id) !== turnId) continue
    const model = typeof row?.modelName === 'string' ? row.modelName.trim() : ''
    if (!model) continue
    const at = ledgerRecordTime(row?.createdAt ?? row?.createTime ?? row?.time)
    if (floor === undefined || (floor !== null && at !== null && at >= floor)) return model
    return null
  }
  return null
}

const frames = new TextEncoder()
const frameBytes = value => frames.encode(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`)
const errorFrame = message => frameBytes({ error: { message } })

export function observeLoomyStream(response, { modelId, signal, onMismatch, onRestricted, onSettled }) {
  if (!isSseResponse(response) || !response.body) return response
  async function* check() {
    let complete = false, usable = false, finished = false, notified = false
    try {
      for await (const frame of readSseFrames(response.body, { signal, frameTooLarge: () => new Error('Loomy 回复事件过大') })) {
        const raw = frame.data.trim()
        if (raw === '[DONE]') {
          notified = true
          onSettled?.(usable && !signal?.aborted)
          yield frameBytes(raw)
          return
        }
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
        if (value && typeof value === 'object' && (Array.isArray(value.choices) || value.usage)) {
          usable ||= value.choices?.length > 0 || !!value.usage
          finished ||= value.choices?.some(choice => typeof choice?.finish_reason === 'string' && !!choice.finish_reason) === true
          yield frameBytes(value)
        }
      }
      complete = usable && finished
    } finally { if (!notified) onSettled?.(complete && !signal?.aborted) }
  }
  return new Response(ReadableStream.from(check()), { headers: { 'content-type': 'text/event-stream' } })
}
