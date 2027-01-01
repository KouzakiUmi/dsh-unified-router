// API Key 渠道规格模块共享基础工具。

export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// 目录行 id 校验：非空字符串且 ≤256 字符（与快照投影的 id 上限一致）。
export const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 256

// 日期快照共享同族基础型号的参数与能力；只剥离末尾四位发布批次，
// 精确条目仍优先，后续快照无需逐个登记。
export const datedBaseId = id => String(id ?? '').toLowerCase().replace(/-\d{4}$/, '')
export const modelSpecForId = (specs, id) => specs[id] ?? specs[datedBaseId(id)]

/** 解析控制台返回的过期时间（支持 ISO 或 UTC+8 本地时间串 YYYY-MM-DD HH:mm:ss）。 */
export function parseCstTimeMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw > 1e12 ? raw : raw * 1000
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text) return null
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(text)
    ? text.replace(/\s+/, 'T') + '+08:00'
    : text
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? ms : null
}

// 三个按量渠道的目录端点普遍只回 id（千帆回 type/status/endpoints，百炼回
// model_info，StepFun 只回 id），缺上下文/输出是常态而非异常。因此解析结果一律
// 过 withPiAiModelSpec()：用宿主 pi-ai 内置目录（原厂口径）补齐上游缺的字段，
// 上游给了值的字段不覆盖。补齐不了就记 0，不编造。
export const meteredCatalog = (url, parse) => ({
  request: apiKey => ({ url, headers: { authorization: 'Bearer ' + apiKey } }),
  parse,
})

// 必须是 function declaration（提升）：部分渠道在模块初始化阶段即调用 positiveInt。
export function positiveInt(value) {
  if (Number.isSafeInteger(value)) return value > 0 ? value : 0
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
  }
  return 0
}

export const openAiModels = json => {
  if (!Array.isArray(json?.data)) throw new Error('目录格式无效')
  return json.data
}

export const supportedId = row => object(row) && validId(row.id)
