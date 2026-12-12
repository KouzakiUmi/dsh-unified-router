// 探测、持久化与设置页共用同一组身份，保留目录原 ID 的大小写；不按模型族猜测。
export const LOOMY_ROUTE_PROBE_IDS = Object.freeze(['deepseek-v4.1-flash-1017', 'deepseek-v4-flash-1017'])
export const LOOMY_ROUTE_TTL_MS = 24 * 60 * 60_000
export function isLoomyRouteProbeModel(value) {
  return typeof value === 'string' && LOOMY_ROUTE_PROBE_IDS.includes(value.toLowerCase())
}

export function isLoomyReportedModel(value) {
  return value === 'Spark' || value === 'X2.6' || value === 'Spark-X2.6-low' || isLoomyNonTargetReport(value)
}

export function isLoomyNonTargetReport(value) {
  return value === 'DeepSeek' || value === 'GPT' || value === 'Claude' || value === 'Other'
}

// 台账可返回带空格的型号。词法要求具体型号，不把仅族名/占位符/任意自由文本写入快照。
const LOOMY_LEDGER_BRAND = /^(deepseek|spark|glm|qwen|mimo|kimi|minimax|step|doubao|hy4|hunyuan|claude|gpt|gemini|llama|mistral|grok)/i
const LOOMY_VERSION_PART = /^(?:[vrxmko]?\d{1,8}[a-z]?|\d{1,3}b)$/i
const LOOMY_SKU_PART = /^(?:flash|lite|low|std|pro|max|ultra|turbo|plus|mini|nano|fast|base|high|medium|small|large|preview|latest|thinking|reasoning|chat|instruct|sonnet|opus|haiku|coder|reasoner|highspeed|seed)$/i
const LOOMY_NAMED_SKU = /^(?:spark[._ -](?:lite|pro|max|ultra)|deepseek[._ -](?:chat|reasoner|coder)|qwen[._ -](?:plus|max|flash|turbo)|hy4[._ -]?(?:flash|std))$/i

export function loomyLedgerModelName(value) {
  if (typeof value !== 'string' || value.length > 160 || /[\x00-\x1f\x7f\u2028\u2029]/.test(value)) return undefined
  const name = value.normalize('NFKC').trim().replace(/[‐‑–—]/g, '-').replace(/ +/g, ' ')
  if (name.length > 160 || !/^[a-z0-9]+(?:[._ -][a-z0-9]+)*$/i.test(name)) return undefined
  if (LOOMY_NAMED_SKU.test(name)) return name
  const brand = LOOMY_LEDGER_BRAND.exec(name)?.[0]
  if (!brand) return undefined
  const rest = name.slice(brand.length)
  if (!/^(?:[._ -]|[vrxmko]?\d)/i.test(rest)) return undefined
  const parts = rest.replace(/^[._ -]/, '').split(/[._ -]/)
  return parts.some(part => LOOMY_VERSION_PART.test(part)) && parts.every(part => LOOMY_VERSION_PART.test(part) || LOOMY_SKU_PART.test(part)) ? name : undefined
}

/** 调用方先由 loomyLedgerModelName 取得规范化的台账名；只放宽分隔符，不模糊匹配 SKU。 */
export function isLoomyLowRouteModel(name) {
  return typeof name === 'string' && /^spark[._ -]?x2[._ -]6[._ -]low$/i.test(name)
}

/** 输入先过 projectRouteObservation。历史假绿 / 失败被误记成受限 / 来源不匹配都不是新版的有效结论。 */
export function acceptsLoomyRouteObservation(route) {
  if (!route) return false
  if (route.status !== 'ready' && route.status !== 'restricted') return true
  if (!isLoomyRouteProbeModel(route.requestedModel)) return false
  if (route.status === 'ready') return (route.reason === 'ledger-model' && !!route.servedModel && !isLoomyLowRouteModel(route.servedModel))
    || (route.reason === 'self-report-non-target' && isLoomyNonTargetReport(route.reportedModel))
  return (route.reason === 'ledger-reroute' && isLoomyLowRouteModel(route.servedModel))
    || (route.reason === 'self-report-spark' && isLoomyReportedModel(route.reportedModel) && !isLoomyNonTargetReport(route.reportedModel))
}

/** 快照与直播共用同一绝对期限；旧避让独立过期，不能取消仍有效的本次诊断。 */
export function currentLoomyRouteObservation(route, now = Date.now()) {
  if (!route || route.checkedAt + LOOMY_ROUTE_TTL_MS <= now) return undefined
  const until = route.avoidanceUntil
  if (until > now && until <= route.checkedAt + LOOMY_ROUTE_TTL_MS) return route
  if (route.reason === 'previous-detection') return undefined
  if (until === undefined) return route
  const { avoidanceUntil, ...current } = route
  return current
}

export function projectLoomyRouteObservation(value) {
  if (!['ready', 'catalog-missing', 'restricted', 'forbidden', 'exhausted', 'expired', 'missing-credential', 'unknown', 'rate-limited'].includes(value?.status)
    || !Number.isSafeInteger(value?.checkedAt) || value.checkedAt <= 0) return undefined
  const selfReport = value.reason === 'self-report-spark' || value.reason === 'self-report-non-target'
  const hasReport = isLoomyReportedModel(value.reportedModel) && (isLoomyNonTargetReport(value.reportedModel)
    ? value.reason === 'self-report-non-target' && value.status === 'ready'
    : value.reason === 'self-report-spark' && value.status === 'restricted')
  const served = !selfReport && (isLoomyRouteProbeModel(value.requestedModel) ? loomyLedgerModelName(value.servedModel)
    : typeof value.servedModel === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/u.test(value.servedModel) && value.servedModel)
  return {
    status: value.status,
    checkedAt: value.checkedAt,
    ...(isLoomyRouteProbeModel(value.requestedModel) ? { requestedModel: value.requestedModel } : {}),
    ...(served ? { servedModel: served } : {}),
    ...(hasReport ? { reportedModel: value.reportedModel } : {}),
    ...(typeof value.reason === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(value.reason) ? { reason: value.reason } : {}),
    ...(Number.isSafeInteger(value.avoidanceUntil) && value.avoidanceUntil > 0 ? { avoidanceUntil: value.avoidanceUntil } : {}),
  }
}
