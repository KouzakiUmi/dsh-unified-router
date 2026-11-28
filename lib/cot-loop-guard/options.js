// 思维链死循环保护的参数默认值、范围边界与校验（宿主与客户端共用，零外部依赖）。

export const COT_LOOP_GUARD_DEFAULTS = Object.freeze({
  maxResumes: 2,
  emitEvents: false,
  windowChars: 2400,
  holdRepeatChars: 180,
  cutRepeatChars: 720,
  minCycleRepeats: 3,
  minPoolUnits: 16,
  maxPoolKinds: 8,
  poolShare: 0.72,
})

export const COT_LOOP_GUARD_BOUNDS = Object.freeze({
  maxResumes: Object.freeze({ min: 0, max: 10, integer: true }),
  windowChars: Object.freeze({ min: 400, max: 20_000, integer: true }),
  holdRepeatChars: Object.freeze({ min: 40, max: 10_000, integer: true }),
  cutRepeatChars: Object.freeze({ min: 40, max: 20_000, integer: true }),
  minCycleRepeats: Object.freeze({ min: 2, max: 20, integer: true }),
  minPoolUnits: Object.freeze({ min: 4, max: 200, integer: true }),
  maxPoolKinds: Object.freeze({ min: 1, max: 64, integer: true }),
  poolShare: Object.freeze({ min: 0.1, max: 1, integer: false }),
})

const COT_LOOP_GUARD_NUMBER_KEYS = Object.freeze(Object.keys(COT_LOOP_GUARD_BOUNDS))
const COT_LOOP_GUARD_KEYS = Object.freeze([...COT_LOOP_GUARD_NUMBER_KEYS, 'emitEvents'])

function clampCotGuardNumber(key, value, fallback) {
  const rule = COT_LOOP_GUARD_BOUNDS[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const normalized = rule.integer ? Math.floor(value) : Math.round(value * 1000) / 1000
  if (normalized < rule.min || normalized > rule.max) return fallback
  return normalized
}

/** 宽容归一（用于读盘/快照投影/启动默认）：非法字段回退 fallback，并保证暂存 <= 切断 <= 窗口。 */
export function normalizeCotLoopGuardOptions(raw, fallback = COT_LOOP_GUARD_DEFAULTS) {
  const base = fallback && typeof fallback === 'object' ? fallback : COT_LOOP_GUARD_DEFAULTS
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {
    maxResumes: clampCotGuardNumber('maxResumes', source.maxResumes, clampCotGuardNumber('maxResumes', base.maxResumes, COT_LOOP_GUARD_DEFAULTS.maxResumes)),
    emitEvents: typeof source.emitEvents === 'boolean' ? source.emitEvents : base.emitEvents === true,
    windowChars: clampCotGuardNumber('windowChars', source.windowChars, clampCotGuardNumber('windowChars', base.windowChars, COT_LOOP_GUARD_DEFAULTS.windowChars)),
    holdRepeatChars: clampCotGuardNumber('holdRepeatChars', source.holdRepeatChars, clampCotGuardNumber('holdRepeatChars', base.holdRepeatChars, COT_LOOP_GUARD_DEFAULTS.holdRepeatChars)),
    cutRepeatChars: clampCotGuardNumber('cutRepeatChars', source.cutRepeatChars, clampCotGuardNumber('cutRepeatChars', base.cutRepeatChars, COT_LOOP_GUARD_DEFAULTS.cutRepeatChars)),
    minCycleRepeats: clampCotGuardNumber('minCycleRepeats', source.minCycleRepeats, clampCotGuardNumber('minCycleRepeats', base.minCycleRepeats, COT_LOOP_GUARD_DEFAULTS.minCycleRepeats)),
    minPoolUnits: clampCotGuardNumber('minPoolUnits', source.minPoolUnits, clampCotGuardNumber('minPoolUnits', base.minPoolUnits, COT_LOOP_GUARD_DEFAULTS.minPoolUnits)),
    maxPoolKinds: clampCotGuardNumber('maxPoolKinds', source.maxPoolKinds, clampCotGuardNumber('maxPoolKinds', base.maxPoolKinds, COT_LOOP_GUARD_DEFAULTS.maxPoolKinds)),
    poolShare: clampCotGuardNumber('poolShare', source.poolShare, clampCotGuardNumber('poolShare', base.poolShare, COT_LOOP_GUARD_DEFAULTS.poolShare)),
  }
  if (out.holdRepeatChars > out.windowChars) out.holdRepeatChars = out.windowChars
  if (out.cutRepeatChars < out.holdRepeatChars) out.cutRepeatChars = out.holdRepeatChars
  if (out.cutRepeatChars > out.windowChars) out.cutRepeatChars = out.windowChars
  return out
}

/** 严格校验写补丁（用于 RPC 与设置表单）：拒绝越界、非法类型及冲突阈值。 */
export function validateCotLoopGuardPatch(patch, current = COT_LOOP_GUARD_DEFAULTS) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: '思考循环保护参数无效' }
  }
  const keys = Object.keys(patch).filter(key => patch[key] !== undefined)
  if (!keys.length) return { ok: false, error: '思考循环保护参数无效' }
  const next = normalizeCotLoopGuardOptions(current)
  for (const key of keys) {
    if (!COT_LOOP_GUARD_KEYS.includes(key)) return { ok: false, error: '思考循环保护参数无效' }
    const value = patch[key]
    if (key === 'emitEvents') {
      if (typeof value !== 'boolean') return { ok: false, error: '监控事件广播开关无效' }
      next.emitEvents = value
      continue
    }
    const rule = COT_LOOP_GUARD_BOUNDS[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, error: '思考循环保护数值无效' }
    }
    if (rule.integer && !Number.isSafeInteger(value)) {
      return { ok: false, error: '思考循环保护参数须为整数' }
    }
    if (value < rule.min || value > rule.max) {
      return { ok: false, error: '思考循环保护参数超出有效范围' }
    }
    next[key] = rule.integer ? value : Math.round(value * 1000) / 1000
  }
  if (next.holdRepeatChars > next.cutRepeatChars) {
    return { ok: false, error: '暂存阈值不能大于切断阈值' }
  }
  if (next.cutRepeatChars > next.windowChars) {
    return { ok: false, error: '切断阈值不能大于检测窗口' }
  }
  return { ok: true, value: next }
}
