/**
 * Qoder 模型目录：**直连上游目录接口**（`GET /algo/api/v2/model/list`）。
 *
 * ## 为什么不再用 `--list-models`
 *
 * CLI 的纯文本表只给「显示名」或「显示名 (key)」，**对部分条目只给显示名**，
 * 而且这些显示名不是可调用 id：
 *
 * | 显示名 | CLI 输出 | 真实 key |
 * |---|---|---|
 * | Qwen4-Max | `Qwen4-Max` | `qmodel_latest` |
 * | GLM-5.4 | `GLM-5.4` | `gmodel_latest` |
 * | Step-5-Preview | `Step-5-Preview` | `jmodel` |
 *
 * 拿显示名当 `model` 发请求时服务端**回落默认模型**，一帧 `reasoning_content`
 * 都不返回（用户报障「Qoder 思考设置无效」）。目录接口还额外给出
 * `price_factor` / `thinking_config.enabled.efforts` / `max_input_tokens`，
 * 这些正是档位选择器与倍率徽标需要的证据，过去只能靠手抄。
 *
 * 签名见 `qoder-cosy.ts`（移植自 MIT 许可的公开实现）。
 *
 * @module dsh-unified-router/qoder-model-list
 */
import { QODER_CN_RETIRED_MODEL_KEYS, type QoderFallbackModel } from './qoder-product.js'

/**
 * 目录接口路径。
 *
 * ⚠️ 带上 `Encode=1`：与客户端一致（实测两者返回同一份明文 JSON，但照官方
 * 用法走，避免上游日后按 `Encode` 切换编码）。
 */
export const QODER_MODEL_LIST_PATH = '/algo/api/v2/model/list?Encode=1'
/**
 * 取哪一组：按客户端优先级 `assistant` → `developer` → `chat` 取第一个非空组。
 * 三组内容基本一致，但某组可能缺条目（如 `developer` 没有 `jmodel`）。
 */
const QODER_MODEL_GROUPS = ['assistant', 'developer', 'chat'] as const

/** 目录里一行的形状（只声明用到的字段）。 */
interface QoderModelListRow {
  key?: unknown
  display_name?: unknown
  enable?: unknown
  price_factor?: unknown
  original_price_factor?: unknown
  promotion?: unknown
  is_vl?: unknown
  is_reasoning?: unknown
  max_input_tokens?: unknown
  max_output_tokens?: unknown
  maxOutputTokens?: unknown
  context_config?: unknown
  contextConfig?: unknown
  available_context_windows?: unknown
  availableContextWindows?: unknown
  default_context_window?: unknown
  defaultContextWindow?: unknown
  thinking_config?: {
    enabled?: { efforts?: Record<string, { is_default?: unknown }> }
    disabled?: unknown
  }
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const nonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256

function factor(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined
}

// 实时目录的 price_factor 是采集当刻的价格。只有明确的折扣、原价和可复算的
// UTC+8 时段同时存在时才随时段切价；其余情况保留目录给出的当前倍率。
function timedPromotion(raw: unknown, original?: number): QoderFallbackModel['promotion'] {
  if (!object(raw) || (raw.timezone != null && raw.timezone !== 'Asia/Singapore' && raw.timezone !== 'Asia/Shanghai')) return
  const before = factor(raw.before_promotion_price_factor ?? original)
  const discount = factor(raw.discount_factor)
  const clock = (v: unknown): v is string => typeof v === 'string' && /^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(v)
  if (!before || !discount || discount >= 1 || !clock(raw.window_start) || !clock(raw.window_end)
    || raw.window_start === raw.window_end || Number((before * discount).toFixed(4)) === 0) return
  return { active: raw.active === true, beforePromotionPriceFactor: before, discountFactor: discount,
    windowStart: raw.window_start, windowEnd: raw.window_end }
}

/** 把一条目录行转成本插件的模型条目；缺 id 的行返回 `null`。 */
export function toQoderModelRow(entry: unknown): QoderFallbackModel | null {
  if (!object(entry) || !nonEmptyString(entry.key) || entry.enable === false) return null
  const row = entry as QoderModelListRow
  const efforts = object(row.thinking_config?.enabled?.efforts)
    ? Object.keys(row.thinking_config.enabled.efforts)
    : []
  const defaultEffort = efforts.find(effort => {
    const value = (row.thinking_config?.enabled?.efforts as Record<string, { is_default?: unknown }>)[effort]
    return value?.is_default === true
  })
  // ⚠️ 上下文窗口取 `context_config` 里 `is_default` 那一档（实测 200000），
  // **不是** `max_input_tokens`（实测 180000 —— 那是扣掉输出预留后的可用值）。
  // 客户端展示与档位基准都用 200K，用 180K 会让档位合并对不上、窗口少 10%。
  const contextConfig = row.context_config ?? row.contextConfig
  const windowSize = (raw: unknown) => {
    const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw
    return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= 10_000_000 ? n : 0
  }
  const sizes = object(contextConfig) ? Object.values(contextConfig).flatMap(cfg => {
    if (!object(cfg)) return []
    const tokens = windowSize(cfg.token_count)
    return tokens ? [{ tokens, preferred: cfg.is_default === true || cfg.is_default === 1 || cfg.is_default === '1' }] : []
  }) : []
  const available = row.available_context_windows ?? row.availableContextWindows
  if (!sizes.length && Array.isArray(available)) {
    const def = windowSize(row.default_context_window ?? row.defaultContextWindow)
    for (const raw of available) {
      const tokens = windowSize(raw)
      if (tokens) sizes.push({ tokens, preferred: tokens === def })
    }
  }
  const contextOptions = [...new Set(sizes.map(cfg => cfg.tokens))].sort((a, b) => a - b).slice(0, 16)
  const contextWindow = sizes.find(cfg => cfg.preferred && contextOptions.includes(cfg.tokens))?.tokens
    ?? contextOptions[0] ?? Number(row.max_input_tokens)
  const priceFactor = factor(row.price_factor)
  const originalPriceFactor = factor(row.original_price_factor)
  const promotion = priceFactor !== undefined ? timedPromotion(row.promotion, originalPriceFactor) : undefined
  const maxTokens = windowSize(row.max_output_tokens ?? row.maxOutputTokens)
  return {
    id: row.key,
    name: nonEmptyString(row.display_name) ? row.display_name : row.key,
    // `0` 是「未知窗口」哨兵（宿主投影按 `> 0` 过滤），不编造。
    contextWindow: Number.isSafeInteger(contextWindow) && contextWindow > 0 && contextWindow <= 10_000_000 ? contextWindow : 0,
    ...(contextOptions.length ? { contextOptions } : {}),
    ...(maxTokens > 0 ? { maxTokens } : {}),
    ...(typeof row.is_vl === 'boolean' ? { supportsImage: row.is_vl } : {}),
    // ⚠️ 上游 `is_reasoning` 与「是否产出 reasoning_content」不完全一致：
    // `dfmodel` 报 `is_reasoning:false` 但实测 50/57 帧有思考，且目录给了
    // 三个档位。有档位即可思考 —— 不要用 `is_reasoning:false` 把档位选择器关掉。
    supportsThinking: row.is_reasoning === true || efforts.length > 0,
    efforts,
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    supportsDisable: row.thinking_config?.disabled !== undefined,
    // ⚠️ `0` 是合法的「免费」倍率，不能当缺失处理（`Number.isFinite` 判据）。
    ...(priceFactor !== undefined ? { priceFactor } : {}),
    ...(originalPriceFactor !== undefined ? { originalPriceFactor } : {}),
    ...(promotion ? { promotion } : {}),
  }
}

/** 上游把非本人账号回复成「付费模型全关、免费模型全开」的临时视图。 */
export function isQoderFreeView(entries: readonly unknown[]): boolean {
  let paidOff = false
  let freeOn = false
  const enabled = (value: unknown): boolean => value === true || value === 1 || value === '1'
  for (const entry of entries) {
    if (!object(entry)) continue
    const key = typeof entry.key === 'string' ? entry.key.trim() : ''
    if (key === '' || key === 'auto' || key === 'default') continue
    const price = factor(entry.price_factor ?? (entry as Record<string, unknown>).priceFactor)
    const rawPromotion = entry.promotion ?? entry.prommotion
    const promotion = object(rawPromotion) ? rawPromotion : undefined
    const before = factor(promotion?.before_promotion_price_factor ?? promotion?.beforePromotionPriceFactor)
    const free = price === 0
      ? !(promotion?.active === true && before !== undefined && before > 0)
      : price === undefined && (entry.is_free === true || (entry as Record<string, unknown>).isFree === true)
    if (free && enabled(entry.enable)) freeOn = true
    if (!free) {
      if (enabled(entry.enable)) return false
      paidOff = true
    }
  }
  return paidOff && freeOn
}

/** 解析目录响应；形状不认识时返回 `null`（调用方据此判为失败，不猜）。 */
export function parseQoderModelList(json: unknown): QoderFallbackModel[] | null {
  return parseQoderModelCatalog(json)?.models ?? null
}

/** 同时保留免费视图判据，避免过滤 enable:false 后丢失该证据。 */
export function parseQoderModelCatalog(json: unknown): { models: QoderFallbackModel[]; freeView: boolean } | null {
  if (!object(json)) return null
  let rows: unknown[] | null = null
  for (const group of QODER_MODEL_GROUPS) {
    const candidate = json[group]
    if (Array.isArray(candidate) && candidate.length > 0) { rows = candidate; break }
  }
  if (rows === null) return null
  const freeView = isQoderFreeView(rows)
  const out: QoderFallbackModel[] = []
  const seen = new Set<string>()
  for (const entry of rows) {
    const row = toQoderModelRow(entry)
    if (row === null || seen.has(row.id) || QODER_CN_RETIRED_MODEL_KEYS.has(row.id)) continue
    seen.add(row.id)
    out.push(row)
  }
  return out.length > 0 ? { models: out, freeView } : null
}
