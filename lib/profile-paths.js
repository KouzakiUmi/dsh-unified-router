// Profile 路径段提取与可选服务探测：脱离 vendor/sensenova-token-plan/index.js 独立维护。
const PROFILE_SEGMENT_MAX = 64
const PROFILE_SEGMENT_RE = /^(?!\.)[A-Za-z0-9._-]+$/

/**
 * 读取可选服务，依次尝试 ctx.get(name)、ctx.reflect.get(name, false) 与直接属性访问。
 * 任一步缺失或抛错都静默降级为 undefined。
 */
export function readOptionalService(ctx, name) {
  if (ctx === null || typeof ctx !== 'object') return undefined
  if (typeof ctx.get === 'function') {
    try { return ctx.get(name) } catch {}
  }
  const reflect = ctx.reflect
  if (reflect && typeof reflect.get === 'function') {
    try { return reflect.get(name, false) } catch {}
  }
  try { return ctx[name] } catch { return undefined }
}

/** 校验候选 profile 名称是否可安全作为单个路径段。 */
export function isProfileSegment(value) {
  if (typeof value !== 'string') return false
  const name = value.trim()
  if (!name || name.length > PROFILE_SEGMENT_MAX) return false
  return PROFILE_SEGMENT_RE.test(name)
}

/** 当前宿主 profile 名；不可用或不安全时返回 null。 */
export function profileSegment(ctx) {
  if (ctx === null || typeof ctx !== 'object') return null
  const raw = readOptionalService(ctx, 'profileContext')
  if (raw === null || typeof raw !== 'object') return null
  const name = raw.name
  return isProfileSegment(name) ? String(name).trim() : null
}
