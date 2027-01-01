import {
  apiQuotaAmount as amount, apiQuotaClampedAmount as clampedAmount,
  apiQuotaWindow as windowOf,
} from '../apikey-quota-projection.js'
import { withPiAiModelSpec } from '../pi-ai-catalog.js'
import { readableModelName } from '../model-catalog.js'
import { channelSpec } from '../channel-specs.js'
import { MEDIA_MOUNT as STEPFUN_MEDIA } from '../media-providers/stepfun.js'
import { object, validId, positiveInt, meteredCatalog, openAiModels, supportedId } from './shared.js'

/* --------------------- 阶跃星辰 Step Plan（国内） --------------------- */

// 官方文档：
// - 推理模型接入与支持模型：https://platform.stepfun.com/docs/zh/step-plan/integrations/reasoning-api（2026-11-04）
// - 控制台额度：Connect-JSON `POST /api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit`
const STEPFUN_EFFORTS = ['low', 'medium', 'high']
// Step 3.5 Flash 与 2603 官方当前只发布 low/high；medium 会被拒绝或忽略。
// 来源：https://platform.stepfun.com/docs/zh/guides/developer/reasoning （2027-01-02 核查）
const STEPFUN_EFFORTS_LOW_HIGH = ['low', 'high']
// `step-5` 官方声明到 xhigh/max（2026-12-02 真拉 `/step_plan/v1/models`）。
const STEPFUN_EFFORTS_FULL = ['low', 'medium', 'high', 'xhigh', 'max']
// 非 chat 模型的判据。
//
// ⚠️ 上游 `/v1/models` 的**权威判据是 `model_type` 与 `supported_protocols`**
// （2026-12-02 真拉 39 条核对）：
//   `大语言模型`(11) / `语音合成` / `语音识别` / `实时语音`，另有无 `model_type` 的
//   `dr-search-api`、`search-image`。`supported_protocols` 含 `chat` 的才是可对话模型。
// 旧实现用一张**词元黑名单**（audio/tts/asr/…/gui/1x）近似，既漏 also 误伤：
// `step-gui` 是 `大语言模型` + `supported_protocols:["chat","messages","responses"]`
// 却被 `gui` 词元挡掉；`step-1o-turbo-vision` 是 `大语言模型` + `["chat"]`，
// 旧表没有它的规格于是 ctx/out 记 0。
//
// 现在优先用上游字段判定，词元表只作为**上游没给这两个字段时**的兜底。
const STEPFUN_NON_CHAT_TOKENS = Object.freeze([
  'audio', 'tts', 'asr', 'speech', 'voice', 'video', 'realtime', 'embedding', 'reranker',
  'search', 'gui', 'ocr', '1x',
])
// `realtime`：Step Plan 的实时语音模型（`stepaudio-2.5-realtime`，`model_type` 为「实时语音」）
// 在上游没给 `model_type` / `supported_protocols` 时曾因词元表缺这一项被当成聊天模型发布；
// 媒体模型只应出现在媒体规格里（设计 §5.4），不进聊天目录。
const STEPFUN_NON_CHAT_IDS = Object.freeze(new Set([
  'dr-search-api', 'search-image', 'step-gui',
]))
const STEPFUN_CHAT_ALLOW = Object.freeze(new Set([
  'step-5', 'step-5-preview', 'step-3.7-flash', 'step-3.5-flash', 'step-3.5-flash-2603',
]))
const stepfunIsChat = (id, raw) => {
  const lower = String(id).toLowerCase()
  // 上游权威字段**最先**判：`model_type` 明确写了非大语言模型 → 不是 chat。
  const modelType = typeof raw?.model_type === 'string' ? raw.model_type.trim() : ''
  if (modelType && modelType !== '大语言模型') return false
  // `supported_protocols` 明确列出协议时，必须含 `chat`。
  if (Array.isArray(raw?.supported_protocols) && raw.supported_protocols.length) {
    return raw.supported_protocols.some(entry => typeof entry === 'string' && entry.toLowerCase() === 'chat')
  }
  if (modelType === '大语言模型') return true
  // 上游没给这两个字段 → 才退回本地清单与词元表。
  if (STEPFUN_CHAT_ALLOW.has(lower)) return true
  if (STEPFUN_NON_CHAT_IDS.has(lower)) return false
  const tokens = lower.split(/[-_.]/).filter(Boolean)
  return !STEPFUN_NON_CHAT_TOKENS.some(token => tokens.includes(token))
}

const STEPFUN_SPECS = {
  'step-5': {
    name: 'Step 5', context: 1_024_000, output: 64_000, attachment: true,
    efforts: STEPFUN_EFFORTS_FULL, defaultEffort: undefined,
  },
  // Step Plan 新接入的第三方推理模型（2026-12-22 上线，对应 DeepSeek V4.1 Flash 1214）。
  // 官方文档：支持 `none` / `low` / `high` / `max`，默认 `high`；`none` 关闭思考模式。
  // `/step_plan/v1/models` 不下发 `reasoning_effort_support_list`，由策展表补齐档位。
  // 输出上限沿用上游目录的 64K：文档标称模型最高 384K，但按工程考虑不把最大值当默认上限。
  'deepseek-v4.1-flash': {
    name: 'DeepSeek V4.1 Flash', context: 1_024_000, output: 64_000, attachment: true,
    efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high', supportsOff: true,
  },
  'step-5-preview': {
    name: 'Step 5 Preview', context: 1_024_000, output: 64_000, attachment: true,
    efforts: STEPFUN_EFFORTS, defaultEffort: 'medium',
  },
  'step-3.7-flash': {
    name: 'Step 3.7 Flash', context: 262_144, output: 0, attachment: true,
    efforts: STEPFUN_EFFORTS, defaultEffort: 'medium',
  },
  'step-3.5-flash-2603': {
    name: 'Step 3.5 Flash 2603', context: 262_144, output: 0, attachment: false,
    efforts: STEPFUN_EFFORTS_LOW_HIGH, defaultEffort: undefined,
  },
  'step-3.5-flash': {
    name: 'Step 3.5 Flash', context: 262_144, output: 0, attachment: false,
    efforts: STEPFUN_EFFORTS_LOW_HIGH, defaultEffort: undefined,
  },
}
// Step Plan 已停服的型号（官方公告：step-5-preview 2026-12-18 12:00、step-router-v1
// 2026-12-22 12:00 在 Step Plan 停服；2026-12-24 真拉 `/step_plan/v1/models` 均已不列）。
// 目录解析、兜底表与旧缓存恢复三处都要过滤，否则离线或旧缓存会复活必失败的模型。
// 按量 API 的 step-5-preview 不受影响（公告只针对 Step Plan），step-router-v1 两边都下线。
const STEPFUN_PLAN_RETIRED = Object.freeze(new Set(['step-5-preview', 'step-router-v1']))
const STEPFUN_API_RETIRED = Object.freeze(new Set(['step-router-v1']))

/**
 * 目录行。**上游字段优先**，策展表只补上游缺的部分。
 *
 * 上游 `/step_plan/v1/models` 与 `/v1/models` 逐条给
 * `max_input_tokens` / `max_output_tokens` / `enable_vision_input` /
 * `reasoning_effort_support_list`（2026-12-02 真拉核对）。旧实现只读本地
 * `STEPFUN_SPECS`，于是上游真值被静默忽略：`step-5-preview` 的上下文被写成
 * 1048576（上游 1024000）、输出 65536（上游 64000），`step-5` 完全不在表里
 * 于是 ctx/out 记 0、五档思考被砍成三档。
 *
 * `attachment` 上游没给时**不写该键**（而不是 `false`）：pi-ai 索引才能按原厂口径补图。
 */
const stepfunRow = (id, raw = {}) => {
  const known = STEPFUN_SPECS[id]
  const context = positiveInt(raw?.max_input_tokens)
  const output = positiveInt(raw?.max_output_tokens)
  const declared = Array.isArray(raw?.reasoning_effort_support_list)
    ? raw.reasoning_effort_support_list.filter(effort => typeof effort === 'string' && STEPFUN_EFFORTS_FULL.includes(effort))
    : []
  let efforts = declared.length ? declared
    : raw?.enable_reason === false ? []
    : [...(known?.efforts ?? [])]
  // 上游档位表只列思考强度、不含关闭档时，由策展表补回 `off`（DeepSeek 的 `none`）。
  if (efforts.length && known?.supportsOff === true && !efforts.includes('off')) efforts = ['off', ...efforts]
  const attachment = typeof raw?.enable_vision_input === 'boolean' ? raw.enable_vision_input
    : known ? known.attachment === true : undefined
  return {
    id,
    name: known?.name ?? readableModelName(id),
    context: context || (known?.context ?? 0),
    output: output || (known?.output ?? 0),
    ...(attachment === undefined ? {} : { attachment }),
    // ⚠️ `reasoning` 不能由 `efforts.length` 反推：上游 `enable_reason=true`
    // 但没有档位表（`step-gui`、`step-router-v1`）时模型确实会思考，只是不接受
    // 强度参数。按 `efforts.length` 判会把「会思考但无档位」误标成不思考。
    reasoning: efforts.length > 0 || raw?.enable_reason === true,
    efforts: [...efforts],
    defaultEffort: known?.defaultEffort,
  }
}

const STEPFUN_CONSOLE_URL = 'https://platform.stepfun.com/step-plan'
const STEPFUN_RATE_LIMIT_URL = 'https://platform.stepfun.com/api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit'
const STEPFUN_REFRESH_URL = 'https://platform.stepfun.com/passport/proto.api.passport.v1.PassportService/RefreshToken'

function stepfunTokenPair(session) {
  const raw = String(session ?? '').trim()
  const token = raw.match(/(?:^|;\s*)Oasis-Token=([^;]+)/i)?.[1] ?? (raw.includes('=') ? null : raw)
  if (!token) return null
  let decoded = token
  try { decoded = decodeURIComponent(token) } catch { /* 原样使用。 */ }
  const parts = decoded.split(/\.{2,}/)
  return parts.length >= 2 && parts[0] && parts[1] ? { access: parts[0], refresh: parts[1] } : null
}

function stepfunJwtExp(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(String(jwt ?? '').split('.')[1] ?? '', 'base64url'))
    return Number.isFinite(payload?.exp) ? payload.exp * 1000 : null
  } catch { return null }
}

function stepfunReplaceToken(session, pair) {
  const raw = String(session ?? '').trim()
  if (!/(?:^|;\s*)Oasis-Token=/i.test(raw)) return pair
  return raw.replace(/((?:^|;\s*)Oasis-Token=)[^;]*/i, (_match, prefix) => prefix + pair)
}

async function refreshStepfunConsoleSession(session, fetchJson, signal) {
  const pair = stepfunTokenPair(session)
  if (!pair) throw new Error('控制台会话缺少刷新令牌')
  const json = await fetchJson({
    url: STEPFUN_REFRESH_URL, method: 'POST',
    headers: stepfunConsoleHeaders(session), body: '{}',
  }, signal)
  const access = typeof json?.accessToken?.raw === 'string' ? json.accessToken.raw.trim() : ''
  const refresh = typeof json?.refreshToken?.raw === 'string' && json.refreshToken.raw.trim()
    ? json.refreshToken.raw.trim() : pair.refresh
  if (!access) throw new Error('控制台会话续期响应无效')
  return stepfunReplaceToken(session, `${access}...${refresh}`)
}

function stepfunConsoleHeaders(session) {
  const raw = String(session ?? '').trim()
  // 与官方控制台前端的 Connect 拦截器一致：每个 RPC 都带 appID（国内站 10300）与平台标识。
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    origin: 'https://platform.stepfun.com',
    referer: STEPFUN_CONSOLE_URL,
    'oasis-appid': '10300',
    'oasis-platform': 'web',
  }
  // 兼容两种粘贴格式：完整 Cookie 头（含 Oasis-Token=...）或裸 Oasis-Token 值。
  // 收割结果可能只有一条任意名字的 Cookie（`name=value`、无分号），也按 Cookie 处理；
  // 只有不含 `=` 的整串才是裸 Oasis-Token。
  if (/(?:^|;\s*)(?:Oasis-Token|Oasis-Webid|INGRESSCOOKIE)=/i.test(raw) || raw.includes(';') || /^[A-Za-z0-9_.-]+=(?!=*$)\S/.test(raw)) {
    headers.cookie = raw
    const oasisToken = raw.match(/(?:^|;\s*)Oasis-Token=([^;]+)/i)?.[1]
    const oasisWebid = raw.match(/(?:^|;\s*)Oasis-Webid=([^;]+)/i)?.[1]
    const decode = value => { try { return decodeURIComponent(value) } catch { return value } }
    if (oasisToken) headers['oasis-token'] = decode(oasisToken)
    if (oasisWebid) headers['oasis-webid'] = decode(oasisWebid)
  } else if (raw) {
    headers['oasis-token'] = raw
    headers.cookie = `Oasis-Token=${raw}`
  }
  return headers
}

/**
 * 解析 Step Plan 剩余比例窗口（上游 `*_left_rate` 为 0..1 剩余比例，与百炼相反）。
 * 上游约定：无该窗口时返回 `leftRate === 0` 且 `resetTime === 0`（除非有显式 buckets），
 * 不得将「无窗口」误显示为「0% 已耗尽」。
 */
function stepfunLeftWindow(id, rawLeft, rawReset, now, { allowZeroReset = false } = {}) {
  const left = amount(rawLeft)
  if (left === null) return null
  const resetNum = amount(rawReset)
  const hasReset = resetNum !== null && resetNum > 0
  if (left === 0 && !hasReset && !allowZeroReset) return null
  const clamped = Math.min(1, Math.max(0, left))
  const remaining = Math.round(clamped * 1000) / 10
  const used = Math.max(0, Math.round((1 - clamped) * 1000) / 10)
  const resetMs = hasReset ? (resetNum > 1e12 ? resetNum : resetNum * 1000) : null
  const resetInMs = resetMs !== null && resetMs > now ? Math.round(resetMs - now) : undefined
  return windowOf(id, used, 100, remaining, resetInMs)
}

function parseStepfunRateLimitResponse(json, now = Date.now()) {
  if (!object(json)) return { windows: [], gifts: [], balance: null }
  const credit = object(json.plan_credit_rate_limit) ? json.plan_credit_rate_limit : null
  const hasBuckets = Array.isArray(credit?.credit_buckets) && credit.credit_buckets.length > 0
  const windows = [
    stepfunLeftWindow('window-percent', json.five_hour_usage_left_rate, json.five_hour_usage_reset_time, now),
    stepfunLeftWindow('weekly-percent', json.weekly_usage_left_rate, json.weekly_usage_reset_time, now),
    credit ? stepfunLeftWindow('monthly-percent', credit.subscription_credit_left_rate, credit.subscription_credit_reset_time, now, { allowZeroReset: hasBuckets }) : null,
  ].filter(Boolean)
  const caps = stepfunPoolCaps(json, now)
  return { windows, gifts: [], balance: null, ...(caps.length ? { caps } : {}) }
}

/**
 * 控制台 `QueryStepPlanRateLimit` 的 `model_pool_rate_limits`（proto 字段 12，
 * 2026-12-24 从控制台前端生成代码核实）：模型专属额度池的真实 limit/used/remaining。
 * DeepSeek V4.1 Flash 的 10% 月度专属池就在这里（`pool_key: "deepseek"`）。
 * 每条池：`pool_key` / `models[]` / `limit` / `used` / `remaining` / `reset_time` /
 * `window` / `left_rate`（0..1 剩余比例，与本渠道其它 left_rate 同约定）。
 * int64 在 Connect-JSON 里是十进制字符串，`amount` 已兼容。
 * 只报上游真值：缺 remaining 时用 left_rate×limit 推剩余，再缺就不写该键。
 */
function stepfunPoolCaps(json, now = Date.now()) {
  const pools = Array.isArray(json?.model_pool_rate_limits) ? json.model_pool_rate_limits.filter(object) : []
  return pools.map(pool => {
    const poolKeyRaw = typeof pool.pool_key === 'string' ? pool.pool_key.trim().toLowerCase() : ''
    const poolKey = /^[a-z0-9-]{1,16}$/.test(poolKeyRaw) ? poolKeyRaw : ''
    const modelId = Array.isArray(pool.models) ? pool.models.find(validId) : undefined
    const limit = amount(pool.limit)
    if (!poolKey || !modelId || limit === null || limit <= 0) return null
    let used = clampedAmount(pool.used)
    let remaining = clampedAmount(pool.remaining)
    const leftRate = typeof pool.left_rate === 'number' && Number.isFinite(pool.left_rate) && pool.left_rate >= 0 && pool.left_rate <= 1 ? pool.left_rate : null
    if (remaining === null && leftRate !== null) remaining = Math.round(limit * leftRate)
    if (used !== null) used = Math.min(limit, used)
    if (remaining !== null) remaining = Math.min(limit, remaining)
    if (remaining === null && used !== null) remaining = Math.max(0, limit - used)
    if (used === null && remaining !== null) used = Math.max(0, limit - remaining)
    const resetNum = amount(pool.reset_time)
    const resetMs = resetNum !== null && resetNum > 0 ? (resetNum > 1e12 ? resetNum : resetNum * 1000) : null
    const resetInMs = resetMs !== null && resetMs > now ? Math.round(resetMs - now) : undefined
    const windowTag = typeof pool.window === 'string' && /^[a-z0-9-]{1,16}$/.test(pool.window.trim().toLowerCase()) ? pool.window.trim().toLowerCase() : 'monthly'
    const name = STEPFUN_SPECS[modelId]?.name ?? readableModelName(modelId)
    return {
      id: `${poolKey}-${windowTag}`.slice(0, 32),
      modelId,
      label: `${name} 专属额度`.slice(0, 40),
      limit,
      ...(used !== null ? { used } : {}),
      ...(remaining !== null ? { remaining } : {}),
      ...(resetInMs !== undefined ? { resetInMs } : {}),
    }
  }).filter(Boolean)
}

/**
 * Key 直读的 `/step_plan/v1/usage` 解析（官方《查询套餐用量》：只含总池，
 * 不含分模型明细）。DeepSeek 月度上限按官方《套餐与计费》= 月度套餐总额 × 10%，
 * 只报上限、不推算已用；控制台真池可用时由 `mergeStepfunConsoleQuota` 覆盖。
 */
function parseStepfunUsage(json, now = Date.now()) {
  if (!object(json)) return { windows: [], gifts: [], balance: null }
  const quota = object(json.quota) ? json.quota : null
  const plan = object(json.plan) ? json.plan : null
  const buckets = Array.isArray(quota?.credit_buckets) ? quota.credit_buckets.filter(object) : []
  // 上游给的是 `used_percent`（0..100）与 Credit 整数字符串。
  // ⚠️ 窗口 id 必须落在 `projectApiKeyQuota` 的白名单内，否则整条被丢弃。
  // 加油包可能有多批（各 30 天有效期，官方《套餐与计费》），逐批写成同一个 `pack-credits` id 会重复；
  // 先合并成一个桶：总额 / 剩余求和，到期取最早一批（`expires_at_ms`，加油包不会周期重置）。
  const packBuckets = buckets.filter(bucket => bucket.type !== 'subscription')
  const mergedPack = packBuckets.length > 1 ? (() => {
    const sum = key => packBuckets.reduce((acc, bucket) => { const value = amount(bucket[key]); return acc === null || value === null ? null : acc + value }, 0)
    const expiries = packBuckets.map(bucket => bucket.expires_at_ms).filter(ms => Number.isFinite(ms) && ms > now)
    return { type: 'pack', total: sum('total'), remaining: sum('remaining'), resets_at_ms: expiries.length ? Math.min(...expiries) : null }
  })() : null
  const normalized = mergedPack ? [...buckets.filter(bucket => bucket.type === 'subscription'), mergedPack] : buckets
  const windows = normalized.map(bucket => {
    const usedPercent = Number.isFinite(bucket.used_percent) ? Math.min(100, Math.max(0, bucket.used_percent)) : null
    const total = amount(bucket.total)
    const remaining = amount(bucket.remaining)
    const subscription = bucket.type === 'subscription'
    // 订阅桶看周期重置；加油包不重置，用它自己的到期时间。
    const resetSource = subscription ? bucket.resets_at_ms : (bucket.resets_at_ms ?? bucket.expires_at_ms)
    const resetMs = Number.isFinite(resetSource) && resetSource > 0 ? resetSource : null
    const resetInMs = resetMs ? Math.max(0, Math.round(resetMs - now)) : undefined
    const absolute = subscription ? 'monthly-credits' : 'pack-credits'
    // 真实 Credit 额度优先于百分比：上游同时给出 total / remaining 时，
    // 界面展示绝对余量（Step Plan 再归一为 M），百分比只作缺字段时的兜底。
    if (remaining !== null || total !== null) {
      const used = total !== null && remaining !== null ? Math.max(0, total - remaining) : null
      return windowOf(absolute, used, total, remaining, resetInMs)
    }
    if (usedPercent !== null) {
      return windowOf(subscription ? 'monthly-percent' : 'pack-percent', Math.round(usedPercent * 10) / 10, 100,
        Math.round((100 - usedPercent) * 10) / 10, resetInMs)
    }
    return null
  }).filter(Boolean)
  const monthlyTotal = buckets
    .filter(bucket => bucket.type === 'subscription')
    .reduce((sum, bucket) => { const total = amount(bucket.total); return total === null ? sum : sum + total }, 0)
  const caps = monthlyTotal > 0
    ? [{ id: 'deepseek-monthly', modelId: 'deepseek-v4.1-flash', label: 'DeepSeek 月度上限', limit: Math.floor(monthlyTotal * 0.1), sharePercent: 10 }]
    : []
  return {
    windows,
    gifts: [],
    balance: null,
    plan: typeof plan?.name === 'string' && plan.name.trim() ? plan.name.trim().slice(0, 120) : '',
    ...(caps.length ? { caps } : {}),
  }
}

/**
 * 控制台增强合并：Key 直读的绝对额度优先；控制台真池（model_pool_rate_limits）
 * 覆盖同模型的推算上限；控制台的 5 小时 / 周百分比窗口只补 Key 路径没有的缺口
 * （月度已有绝对额度时不再叠加 monthly-percent）。控制台失败不调用本函数。
 */
function mergeStepfunConsoleQuota(base, rateLimitJson, now = Date.now()) {
  const extra = parseStepfunRateLimitResponse(rateLimitJson, now)
  const poolCaps = extra.caps ?? []
  const poolModels = new Set(poolCaps.map(cap => cap.modelId))
  const caps = [...(base.caps ?? []).filter(cap => !poolModels.has(cap.modelId)), ...poolCaps]
  const baseWindows = base.windows ?? []
  const haveIds = new Set(baseWindows.map(row => row.id))
  const haveMonthly = baseWindows.some(row => row.id.startsWith('monthly-'))
  const extraWindows = (extra.windows ?? []).filter(row =>
    !haveIds.has(row.id) && !(row.id.startsWith('monthly-') && haveMonthly))
  return {
    ...base,
    windows: [...baseWindows, ...extraWindows],
    ...(caps.length ? { caps } : {}),
  }
}

export const stepfun = {
  id: 'stepfun',
  title: channelSpec('stepfun').title,
  // 2026-12-24：过滤停服型号（step-5-preview / step-router-v1），换 revision 让旧缓存重拉。
  catalogRevision: 'params-20270102',
  endpoint: 'https://api.stepfun.com',
  chatPath: '/step_plan/v1/chat/completions',
  baseUrl: 'https://api.stepfun.com/step_plan/v1',
  credentialRef: 'UNIFIED_ROUTER_STEPFUN_API_KEY',
  // 控制台会话（可选增强）：套餐总额度用推理 Key 直读（keyQuota），但 DeepSeek
  // 专属池的真实已用/剩余只在控制台 RPC `QueryStepPlanRateLimit` 的
  // `model_pool_rate_limits` 里下发，且该 RPC 拒绝 API Key（2026-12-24 实测 403
  // "api key not permitted for this method"），必须用控制台会话（Oasis-Token）。
  consoleCredentialRef: 'UNIFIED_ROUTER_STEPFUN_CONSOLE',
  // 平台会话只在走平台自己的 SSO 后建立：platform 页未登录 → account.stepfun.com
  // `/authorize?source_app&redirect_uri=<platform>/auth/callback&state` → 平台回调写会话
  // （2026-12-24 控制台前端代码核实）。**不能直开账号中心 `/login`**：那只登录账号中心，
  // 平台域不会有会话，收割永远等不到（0.10.8 的回归）。
  // 桌面独立浏览器 CDP 收割；手机本机转接画面（consoleRelayLogin，跨子域 SSO 不接单源反代）；
  // 粘贴 Cookie / cURL / 裸 Oasis-Token 仍保留。
  consoleLogin: {
    url: STEPFUN_CONSOLE_URL,
    // 只收「浏览器访问平台时会带上的 Cookie」（`Network.getCookies` 按 URL 过滤，含父域）：
    // 账号中心自己的 token 对平台 RPC 是 `token is illegal`，不能混进候选。
    // 不做 Cookie 名白名单：平台会话可能落在 HttpOnly 的其他名字上，以 verify 为准。
    cookieUrls: ['https://platform.stepfun.com/'],
    cookieDomains: ['platform.stepfun.com', 'stepfun.com'],
    preferCookieHost: 'platform.stepfun.com',
    // 统计类 Cookie 每次访问都换值，会让复验永远不收口（表现为登录后不关闭）。
    ignoreCookies: /^(?:Hm_|_ga|_gid|_gat|_clck|_clsk|sensorsdata|sajssdk|tfstk|isg|cna|ssxmod|acw_)/i,
    // 会话有效判据与额度增强同一个真实只读接口：错误信封（带 `code`）不算成功。
    async verify(cookie, fetchJson, signal) {
      const json = await fetchJson({
        url: STEPFUN_RATE_LIMIT_URL, method: 'POST',
        headers: stepfunConsoleHeaders(cookie), body: '{}',
      }, signal)
      return object(json) && json.code === undefined
    },
  },
  // Oasis-Token 是「30 分钟 access JWT...约 30 天 refresh JWT」。身份按 refresh
  // 半段计算，access 自动轮换后仍属于同一会话，可继续沿用上次实测额度。
  consoleSessionIdentity(session) { return stepfunTokenPair(session)?.refresh ?? session },
  consoleSessionNeedsRefresh(session, now = Date.now()) {
    const pair = stepfunTokenPair(session)
    const exp = pair ? stepfunJwtExp(pair.access) : null
    return exp !== null && exp <= now + 120_000
  },
  refreshConsoleSession: refreshStepfunConsoleSession,
  // 语音（合成 / 识别）的规格挂载，与 tools 同一先例。Step Plan 未找到视频权益证据，
  // 不声明视频；媒体模型不进聊天目录（stepfunIsChat 按 model_type / supported_protocols 过滤）。
  media: { module: './media-providers/stepfun.js', ...STEPFUN_MEDIA },
  catalog: {
    fallbackOnEmpty: true,
    request(key) {
      return {
        url: 'https://api.stepfun.com/step_plan/v1/models',
        headers: { authorization: 'Bearer ' + key },
      }
    },
    parse(json) {
      if (!object(json) || !Array.isArray(json.data)) return []
      const rows = []
      const seen = new Set()
      for (const entry of json.data) {
        if (!object(entry) || !validId(entry.id) || seen.has(entry.id)) continue
        if (STEPFUN_PLAN_RETIRED.has(entry.id) || !stepfunIsChat(entry.id, entry)) continue
        seen.add(entry.id)
        rows.push(stepfunRow(entry.id, entry))
      }
      return rows
    },
    next() { return undefined },
    restore: row => (row && !STEPFUN_PLAN_RETIRED.has(row.id) ? row : null),
  },
  // ⚠️ 必须显式只传 id：`.map(stepfunRow)` 会把 index 当第二参（上游行），
  // 兜底表因此读到 `undefined` 字段。
  fallback: Object.keys(STEPFUN_SPECS).filter(id => !STEPFUN_PLAN_RETIRED.has(id)).map(id => stepfunRow(id)),
  effortBody(effort, row) {
    if (!Array.isArray(row?.efforts) || !row.efforts.includes(effort)) return undefined
    // DeepSeek V4.1 Flash 的关闭思考在官方方言里是 `none`（DSH 规范名 `off`）。
    return { reasoning_effort: effort === 'off' ? 'none' : effort }
  },
  // 套餐额度用**推理 API Key 本身**查（官方《查询套餐用量》：
  // `GET https://api.stepfun.com/step_plan/v1/usage`，Bearer 鉴权）。
  // 这条路径不需要控制台 Cookie；有控制台会话时再补读 DeepSeek 专属池（可选增强，
  // 控制台失败不影响 Key 主路径）。
  balance: null,
  keyQuota: {
    credential: 'apiKey',
    consoleUrl: STEPFUN_CONSOLE_URL,
    baseUrl: 'https://api.stepfun.com',
    paths: ['/step_plan/v1/usage'],
    headers: key => ({ authorization: 'Bearer ' + key, accept: 'application/json' }),
    pick: json => json,
    read([json]) { return parseStepfunUsage(json) },
    async fetch(key, fetchJson, signal, extra = {}) {
      const usageJson = await fetchJson({
        url: 'https://api.stepfun.com/step_plan/v1/usage',
        headers: { authorization: 'Bearer ' + key, accept: 'application/json' },
      }, signal)
      const base = parseStepfunUsage(usageJson)
      let session = typeof extra?.consoleSession === 'string' ? extra.consoleSession.trim() : ''
      let renewedSession = null
      if (!session) return { ...base, consoleFallback: true }
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const rateLimitJson = await fetchJson({
            url: STEPFUN_RATE_LIMIT_URL, method: 'POST',
            headers: stepfunConsoleHeaders(session), body: '{}',
          }, signal)
          if (rateLimitJson?.code !== undefined || rateLimitJson?.errorCode !== undefined) {
            throw Object.assign(new Error('console quota unavailable'), { status: 502 })
          }
          const merged = mergeStepfunConsoleQuota(base, rateLimitJson)
          // 会话可读但专属池没读到真值：让快照层保留同身份的上一次实测值，
          // 而不是把「读取失败」误当成「只有推算上限」。
          return { ...merged, consoleFallback: !(merged.caps ?? []).some(cap => cap.remaining != null || cap.used != null),
            ...(renewedSession ? { consoleSession: renewedSession } : {}) }
        } catch (error) {
          signal?.throwIfAborted()
          if (attempt === 0 && [401, 403].includes(error?.status) && !extra?.consoleRefreshAttempted) {
            try {
              session = await refreshStepfunConsoleSession(session, fetchJson, signal)
              renewedSession = session
              continue
            } catch { /* refresh 也失败时保留 Key 主路径。 */ }
          }
          if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 250))
        }
      }
      // 两次都失败仍保留 Key 主路径；快照层只沿用同身份的上一次实测专属池。
      return { ...base, consoleFallback: true, ...(renewedSession ? { consoleSession: renewedSession } : {}) }
    },
    expiredCodes: [401, 403],
  },
  rateLimit: {
    scanOnOk: false,
    codes: { rate_limit_exceeded: 'rpm' },
    // 官方错误码：项目 / 成员月度 Credit 上限是 429 但不是可重试限流。
    exhaustedCodes: ['insufficient_quota', 'quota_exceeded', 'project_credit_limit_exceeded', 'member_project_credit_limit_exceeded', 'insufficient_credit'],
  },
}

// 普通 API 与套餐单独取密钥、保存目录、注册适配器；无跨入口回退。
//
// 三个按量渠道的目录端点普遍只回 id（千帆回 `type`/`status`/`endpoints`，百炼回
// `model_info`，StepFun 只回 id），缺上下文/输出是常态而非异常。因此解析结果一律
// 过 `withPiAiModelSpec()`：用宿主 pi-ai 内置目录（原厂口径）补齐上游缺的字段，

export const stepfunApi = {
  id: 'stepfun-api', title: 'StepFun API · 按量', endpoint: 'https://api.stepfun.com',
  catalogRevision: 'params-20270102',
  baseUrl: 'https://api.stepfun.com/v1', chatPath: '/v1/chat/completions', credentialRef: 'UNIFIED_ROUTER_STEPFUN_STANDARD_API_KEY',
  catalog: {
    ...meteredCatalog('https://api.stepfun.com/v1/models', json => openAiModels(json)
      .filter(row => supportedId(row) && !STEPFUN_API_RETIRED.has(row.id)
        && stepfunIsChat(row.id, row))
      .map(row => {
        // 与 Step Plan 共用 `stepfunRow(id, raw)`：上游字段优先，策展表只补缺字段，
        // 并保留策展的关闭档（DeepSeek `off`）与官方默认档（DeepSeek 默认 high）。
        // 旧实现另写一份：默认档按「有 medium 就 medium」猜，DeepSeek 的 high 默认丢失；
        // 上游档位表只列 low/high/max 时 off 也被丢掉。
        const model = withPiAiModelSpec(stepfunRow(row.id, row))
        return { ...model, compat: { supportsReasoningEffort: false } }
      })),
    restore: row => (row && !STEPFUN_API_RETIRED.has(row.id) ? row : null),
  },
  fallback: [],
  // 与 Step Plan 同一方言：DeepSeek 关闭思考是 `reasoning_effort:'none'`（官方《推理模型》），
  // 旧实现直接发 `off`。
  effortBody(effort, row) {
    if (!Array.isArray(row?.efforts) || !row.efforts.includes(effort)) return undefined
    return { reasoning_effort: effort === 'off' ? 'none' : effort }
  },
  // 官方错误码（https://platform.stepfun.com/docs/zh/api-reference/error-codes）：
  // 429 project_credit_limit_exceeded / member_project_credit_limit_exceeded 是项目 / 成员
  // 月度 Credit 上限，不是可重试的限流。
  rateLimit: {
    scanOnOk: false,
    codes: { rate_limit_exceeded: 'rpm' },
    exhaustedCodes: ['project_credit_limit_exceeded', 'member_project_credit_limit_exceeded', 'insufficient_credit'],
  },
  // 官方「账户信息」接口（Bearer Key 直读，无需控制台）：
  // `GET /v1/accounts` → `{balance, total_cash_balance, total_voucher_balance, type}`。
  // `balance` 是当前可用余额（已抵扣口径，含赠送）；total_* 是累计充值/赠送。
  // 证据：https://platform.stepfun.com/docs/zh/api-reference/accounts/get
  //
  // ⚠️ 真实响应**可能只带 `balance`**（两个 total_* 缺席或为 0）。这时「已用」无从推算：
  // 旧实现把缺席的累计额当 0，于是「仅含余额」的账户被显示成「已用 0 元」——那是编造。
  // 现在的规则：可用余额始终如实投影（`available`，真实 0 也是读数）；只有累计额**齐全、
  // 为正且不小于可用余额**时才推算 `used` / `limit`，否则两者都是「未知」（null），不填 0。
  balance: {
    requests(key) {
      return [{ url: 'https://api.stepfun.com/v1/accounts', headers: { authorization: 'Bearer ' + key } }]
    },
    parse(jsons) {
      const account = Array.isArray(jsons) ? jsons[0] : null
      const available = amount(account?.balance)
      if (available === null) return null
      const cash = amount(account?.total_cash_balance)
      const voucher = amount(account?.total_voucher_balance)
      const total = cash === null || voucher === null ? null : cash + voucher
      // 累计额缺失、为 0 或小于可用余额（口径对不上）时，用量与总额都是未知。
      const consistent = total !== null && total > 0 && total >= available
      return {
        available,
        used: consistent ? Math.round((total - available) * 100) / 100 : null,
        limit: consistent ? total : null,
        unlimited: false,
        unit: 'CNY',
      }
    },
  },
}
