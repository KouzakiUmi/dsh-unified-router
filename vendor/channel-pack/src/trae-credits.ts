/**
 * TRAE（字节跳动 TRAE IDE）每日签到与积分余额。
 *
 * 对照 TRAE CN 3.4.32 主进程。IDE 的 req_source 为 1，SOLO Lite 为 2。
 * 签到状态与领取使用同一请求体，余额另带 require_usage，付费状态单独构造。
 * 只有签到路径增加 UG 头，付费与余额使用基础头。
 *
 * ## 公共约定（与另三套协议一致）
 *
 * - 参加签到的账号由调度器筛选，停用账号不参加
 * - 逐账号**顺序执行**（并发易触发风控），单个账号失败不中断整批
 * - 返回同一个 `ClaimOutcome` / `CreditBalance` 判别联合
 */

import {
  TRAE_CHECKIN_CLAIM_PATH,
  TRAE_CHECKIN_STATUS_PATH,
  TRAE_ENT_USAGE_PATH,
  TRAE_PAY_STATUS_PATH,
  TRAE_REQUEST_TIMEOUT_MS,
  traeCheckinHeaders,
  traeCreditHeaders,
  traePayStatusDeviceId,
  type TraeCredential,
} from './trae.js'
import type { TraeProduct } from './trae-product.js'
import type { CheckinStatus, ClaimOutcome, CreditBalance, CreditPackage } from './credits.js'

// ── 错误分类与冷却时间（对齐 trae-mate `cooldown.rs`）──

/**
 * 签到错误分类，每类对应不同冷却策略。
 */
export interface TraeCheckinError {
  type: string     // PlanLimit | SoftRate | SessionDead | NotFound | Server | Client | BusinessError | Unknown
  cooldownSecs: number // -1=永久, 0=不冷却, >0=冷却秒数
}

/**
 * 分类签到错误，返回类型与冷却时间。
 *
 * 对齐 trae-mate `cooldown.rs:classify_error`：
 * - 200 + code=1005 → PlanLimit, 43200s (12h)
 * - HTTP 429 → SoftRate, 60s
 * - HTTP 401 → SessionDead, 永久
 * - HTTP 404 → NotFound, 60s
 * - 5xx → Server, 600s
 * - 4xx → Client, 600s
 * - 业务码非0 → BusinessError, 300s
 * - 成功/无码 → Unknown, 不冷却
 */
export function classifyTraeCheckinError(
  httpStatus: number,
  code: number | undefined,
): TraeCheckinError {
  if (httpStatus === 200 && code === 1005) {
    return { type: 'PlanLimit', cooldownSecs: 43_200 }
  }
  if (httpStatus === 429) {
    return { type: 'SoftRate', cooldownSecs: 60 }
  }
  if (httpStatus === 401) {
    return { type: 'SessionDead', cooldownSecs: -1 }
  }
  if (httpStatus === 404) {
    return { type: 'NotFound', cooldownSecs: 60 }
  }
  if (httpStatus >= 500 && httpStatus < 600) {
    return { type: 'Server', cooldownSecs: 600 }
  }
  if (httpStatus >= 400 && httpStatus < 500) {
    return { type: 'Client', cooldownSecs: 600 }
  }
  if (code !== undefined && code !== 0) {
    return { type: 'BusinessError', cooldownSecs: 300 }
  }
  return { type: 'Unknown', cooldownSecs: 0 }
}

/**
 * 签到业务码 **9074**：「签到人数过多」。
 *
 * 保留此常量作为公开引用（供测试与 RPC 使用）。
 */
export const TRAE_CHECKIN_BUSY_CODE = 9074

// ── JSON 安全读取 ──

function readNumber(source: Record<string, unknown>, key: string): number {
  const value = source[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function readString(source: Record<string, unknown>, key: string): string {
  const value = source[key]
  return typeof value === 'string' ? value : ''
}

function readTimestamp(source: Record<string, unknown>, key: string): number {
  const value = source[key]
  const numeric = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value
  return typeof numeric === 'number' && Number.isFinite(numeric) ? numeric : 0
}

/**
 * 读取业务码，兼容数字与字符串形态。
 *
 * ⚠️ 不能只 `typeof === 'number'`：后端在部分网关上以字符串 `"9074"` 返回，
 * 只认数字会误判为成功（code=0）。
 */
function readClaimCode(body: Record<string, unknown>): number {
  const raw = body.code
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) return Number(raw.trim())
  return raw === undefined ? 0 : -1
}

// ── HTTP 请求 ──

const IDE_REQUEST_SOURCE = 1

async function postJson(
  path: string,
  credential: TraeCredential,
  body: string,
  fetcher: typeof fetch,
  product: TraeProduct,
): Promise<{ ok: true; body: Record<string, unknown>; httpStatus: number } | { ok: false; message: string; httpStatus: number }> {
  const uid = credential.uid
  if (typeof uid !== 'string' || !uid) {
    return { ok: false, message: '缺少 user_id，无法构造设备身份', httpStatus: 0 }
  }
  try {
    const response = await fetcher(`https://api.trae.cn${path}`, {
      method: 'POST',
      headers: path === TRAE_CHECKIN_STATUS_PATH || path === TRAE_CHECKIN_CLAIM_PATH
        ? traeCheckinHeaders(credential, product)
        : traeCreditHeaders(credential),
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(TRAE_REQUEST_TIMEOUT_MS),
    })
    const httpStatus = response.status
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return { ok: false, message: `积分服务请求未完成（HTTP ${httpStatus}）`, httpStatus }
    }
    let parsed: unknown
    try {
      parsed = await response.json()
    } catch {
      return { ok: false, message: '积分服务响应格式未确认', httpStatus }
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, message: '响应不是对象', httpStatus }
    }
    return { ok: true, body: parsed as Record<string, unknown>, httpStatus }
  } catch {
    return { ok: false, message: '未收到积分服务的有效应答', httpStatus: 0 }
  }
}

// ── 签到状态查询 ──

/**
 * 查询签到状态。
 */
export async function fetchTraeCheckinStatus(
  credential: TraeCredential,
  product: TraeProduct,
  fetcher: typeof fetch = fetch,
): Promise<CheckinStatus | null> {
  const result = await postJson(TRAE_CHECKIN_STATUS_PATH, credential, JSON.stringify({ req_source: IDE_REQUEST_SOURCE }), fetcher, product)
  if (!result.ok) return null
  const body = result.body
  const code = readClaimCode(body)
  if (code !== 0 || typeof body.checked_in !== 'boolean') return null
  // `enable` 在旧/灰度响应里可能缺席（社区 dsh-router-traework 实测）。
  // 缺席 ≠ 活动关闭：只有显式 `enable:false` 才判 inactive；缺省按进行中，
  // 让领取接口以回执定夺。此前严格要求 boolean 会把整次预检压成 null →
  // targeted 模式下 failed+unsubmitted，一发 claim 都不发（2026-12-13 实缺陷）。
  return {
    active: body.enable !== false,
    todayCheckedIn: body.checked_in === true,
    streakDays: readNumber(body, 'streak_days') || 0,
    dailyCredit: readNumber(body, 'credits') || 0,
    todayCredit: 0,
    isStreakDay: false,
    totalCredits: readNumber(body, 'total_credits') || 0,
    checkinDates: [],
    activityName: '',
    themeName: '',
    endTime: '',
  }
}

// ── 签到领取 ──

/** 领取只提交一次，失败分类与待核实策略保持不变。 */
export async function claimTraeDailyCheckin(
  credential: TraeCredential,
  product: TraeProduct,
  fetcher: typeof fetch = fetch,
): Promise<ClaimOutcome & { errorType?: string; cooldownSecs?: number }> {
  if (!credential.uid) return { kind: 'failed', code: -1, message: '缺少账号身份', unsubmitted: true }
  const response = await postJson(TRAE_CHECKIN_CLAIM_PATH, credential, JSON.stringify({ req_source: IDE_REQUEST_SOURCE }), fetcher, product)
  if (!response.ok) {
    const status = response.httpStatus
    if (!status) return { kind: 'pending', pendingReason: 'no-response', message: '未收到签到结果' }
    if (status < 400 || status === 408 || status >= 500) {
      return { kind: 'pending', pendingReason: 'response-unconfirmed', message: '签到结果未确认' }
    }
    const { type, cooldownSecs } = classifyTraeCheckinError(status, undefined)
    return { kind: 'failed', code: status, message: response.message, errorType: type, cooldownSecs }
  }
  const rawCode = response.body.code
  const code = typeof rawCode === 'string' && /^-?\d{1,6}$/.test(rawCode) ? Number(rawCode) : rawCode
  if (typeof code !== 'number' || !Number.isSafeInteger(code) || Math.abs(code) > 999999) {
    return { kind: 'pending', pendingReason: 'response-unconfirmed', message: '签到结果未确认' }
  }
  // 服务端拒单不换设备、不改身份、不重放。
  if (code === TRAE_CHECKIN_BUSY_CODE) {
    // 9074 也先只读回查：社区实测它可能是「账号已签」的另一种表达（设备形态
    // 与账号形态两种观察并存），已签就如实报 already-claimed，不盲目重试。
    const busyRecheck = await fetchTraeCheckinStatus(credential, product, fetcher)
    if (busyRecheck?.todayCheckedIn) {
      return { kind: 'already-claimed', message: '今日已签到（上游回执未确认，按账号状态核实）' }
    }
    return { kind: 'failed', code, message: '签到服务繁忙，请稍后再试', errorType: 'BusinessError', cooldownSecs: 300 }
  }

  if (code === 0) {
    // ⚠️ **claim 响应不含积分数**：实测（2026-09-20）它的完整响应就是
    // `{"code":0,"message":"success"}`，没有 credits 字段。早期实现读
    // `body.credits` 因此恒为 0，界面显示「领取成功 +0 积分」（用户报障），
    // 而 IDE 里明明写着 150。
    //
    // 真实数值只在 **status 端点**的 `credits` 字段里（实测 `credits:150`，
    // 与积分余额中「签到奖励」包的 `credits_limit:150` 完全吻合）。
    // 故领取成功后补查一次状态 —— 多一次往返，换取如实报告所得。
    const status = await fetchTraeCheckinStatus(credential, product, fetcher)
    if (!status?.todayCheckedIn) return { kind: 'pending', pendingReason: 'response-unconfirmed', message: '收到签到回包，积分未确认' }
    return {
      kind: 'claimed',
      credit: status?.todayCheckedIn ? status.dailyCredit ?? 0 : 0,
      streakDays: status?.todayCheckedIn ? status.streakDays ?? 0 : 0,
      isStreakDay: false,
    }
  }

  const { type, cooldownSecs } = classifyTraeCheckinError(response.httpStatus, code)
  // 非零回执不等于没领到：上游可能已发放但回包报错（如重复领取/网关改写）。
  // 只读回查一次**账号级** checked_in（不是设备级 did_checked_in）：已签则如实
  // 报 already-claimed，不冒充本次发放；未签才按分类报 failed。绝不重放 claim。
  // 参考社区 dsh-router-traework 的判定（2026-12-13 对照）。
  const recheck = await fetchTraeCheckinStatus(credential, product, fetcher)
  if (recheck?.todayCheckedIn) {
    return { kind: 'already-claimed', message: '今日已签到（上游回执未确认，按账号状态核实）' }
  }
  return {
    kind: 'failed',
    code,
    message: `签到失败（code=${code}）`,
    errorType: type,
    cooldownSecs,
  }
}

// ── 积分余额查询 ──

/** IDE 余额按账号查询，无签到专用头。 */
export async function fetchTraeCreditBalance(
  credential: TraeCredential,
  product: TraeProduct,
  fetcher: typeof fetch = fetch,
): Promise<CreditBalance | null> {
  const result = await postJson(
    TRAE_ENT_USAGE_PATH,
    credential,
    JSON.stringify({ require_usage: true, req_source: IDE_REQUEST_SOURCE }),
    fetcher,
    product,
  )
  if (!result.ok) return null
  const body = result.body
  const packList = body.user_entitlement_pack_list
  if (!Array.isArray(packList) || packList.length === 0) return null

  const packages: CreditPackage[] = []
  let total = 0
  let expiredTotal = 0

  for (const item of packList) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as Record<string, unknown>
    const base = entry.entitlement_base_info as Record<string, unknown> | undefined
    if (typeof base !== 'object' || base === null) continue
    const quota = base.quota as Record<string, unknown> | undefined
    if (typeof quota !== 'object' || quota === null) continue
    const creditsLimit = readNumber(quota, 'credits_limit')
    if (creditsLimit === 0 || creditsLimit < -1) continue
    const unlimited = creditsLimit === -1

    const usage = entry.usage as Record<string, unknown> | undefined
    const used = typeof usage === 'object' && usage !== null
      ? readNumber(usage, 'credits_amount')
      : 0

    // 到期时间（2026-09-29 抓包取证，推翻早前"起始日期+31天"的推断方案）：
    // 服务端在**条目级**直接下发 `expire_time` —— **秒级** Unix 时间戳
    // （实测 1790783999 = 2026-09-30 23:59:59，与官方 UI "2026/09/30 23:59 到期"
    // 逐条吻合：每月登录赠送 500 的 1790783999、三个签到包的 10/28·29·30）。
    // ⚠️ 秒 → 毫秒必须 ×1000；不乘会让显示落在 1970 年。
    // `base_info.end_time` 与它同值（备用来源），`yearly_expire_time` 实测恒 0
    // 不取。拿不到（0/缺失）就不设置 deductionEndTime（前端显示"永久"）。
    const expireTime = readTimestamp(base, 'end_time') || readTimestamp(base, 'expire_time')
      || readTimestamp(entry, 'end_time') || readTimestamp(entry, 'expire_time')
    const deductionEndMs = expireTime > 0 ? expireTime < 1e12 ? expireTime * 1000 : expireTime : undefined
    const active = deductionEndMs === undefined || deductionEndMs > Date.now()
    const remaining = unlimited ? 0 : Math.max(0, creditsLimit - used)

    const pkg: CreditPackage = {
      // ⚠️ 包名用 `display_desc`（实测"每月登录赠送"/"签到奖励"/"免费"），
      // 不是 `base.name` —— 后者实测为 undefined，旧代码全部回退成了"资源包"。
      name: readString(base, 'display_desc') || readString(entry, 'display_desc') || '资源包',
      unit: 'credits',
      remaining,
      total: unlimited ? 0 : creditsLimit,
      used,
      active,
      ...(unlimited ? { unlimited: true } : {}),
      cycleStartTime: '',
      cycleEndTime: '',
      expiredTime: '',
      ...(deductionEndMs !== undefined ? { deductionEndTime: deductionEndMs } : {}),
    }
    packages.push(pkg)
    if (!active) expiredTotal += remaining
    else total += remaining
  }

  return { total, packages, expiredTotal }
}

// ── 付费/订阅状态查询 ──

/**
 * 账号订阅类型（`ide_user_pay_status` 的关键结果）。
 */
export interface TraePayStatus {
  /** 官方身份文案：`Free` / `Pro` / `Pro+` / `Ultra` / `Express`。 */
  identity: string
  /** 最近一次 Pro 权益到期时间（毫秒），缺失/0 时不设置。 */
  proEntitlementExpiresAt?: number
}

const PAY_STATUS_CACHE_TTL_MS = 60_000
const payStatusCache = new Map<string, { at: number; value: TraePayStatus | null }>()
const payStatusInFlight = new Map<string, Promise<TraePayStatus | null>>()

/** 推理选号只消费同一 UID 的新鲜成功记录，不补查，不把未知身份当成免费。 */
export function isKnownTraeFree(uid: string): boolean {
  if (!uid || payStatusInFlight.has(uid)) return false
  const cached = payStatusCache.get(uid)
  if (cached?.value?.identity !== 'Free') return false
  const age = Date.now() - cached.at
  return age >= 0 && age < PAY_STATUS_CACHE_TTL_MS
}

/**
 * 查询账号付费/订阅状态（只读）。
 *
 * `user_pay_identity_str` 是设置页「账号与额度」和会话药丸显示订阅类型的**唯一来源**：
 * GetUserInfo 不下发套餐，积分接口对免费账号也不含身份字段。
 *
 * 结果按 uid 缓存 60 秒（订阅状态变更不频繁；账号列表是轻量高频端点，不能每次都打上游），
 * 并用 in-flight Map 去重并发。查询失败返回 `null`，**绝不抛错** —— 订阅类型只是展示信息，
 * 不能让账号列表整条失败。
 */
export async function fetchTraePayStatus(
  credential: TraeCredential,
  product: TraeProduct,
  fetcher: typeof fetch = fetch,
  { force = false } = {},
): Promise<TraePayStatus | null> {
  // Avoid accepting an older background request as the user's fresh sample.
  if (force) await payStatusInFlight.get(credential.uid)
  const cached = payStatusCache.get(credential.uid)
  if (!force && cached !== undefined && Date.now() - cached.at < PAY_STATUS_CACHE_TTL_MS) {
    return cached.value
  }
  const inFlight = payStatusInFlight.get(credential.uid)
  if (inFlight !== undefined) return inFlight

  const request = (async () => {
    try {
      const result = await postJson(
        TRAE_PAY_STATUS_PATH,
        credential,
        JSON.stringify({ trae_client: 'IDE', device_id: traePayStatusDeviceId(credential) }),
        fetcher,
        product,
      )
      if (!result.ok) return null
      const identity = readString(result.body, 'user_pay_identity_str')
      if (identity.length === 0) return null
      const expiresAt = readNumber(result.body, 'last_pro_entitlement_expire_time')
      const value: TraePayStatus = {
        identity,
        ...(expiresAt !== undefined && expiresAt > 0 ? { proEntitlementExpiresAt: expiresAt } : {}),
      }
      return value
    } catch {
      return null
    } finally {
      payStatusInFlight.delete(credential.uid)
    }
  })()
  payStatusInFlight.set(credential.uid, request)
  const value = await request
  payStatusCache.set(credential.uid, { at: Date.now(), value })
  return value
}

/** 测试用：清空付费状态缓存。 */
export function clearTraePayStatusCache(): void {
  payStatusCache.clear()
  payStatusInFlight.clear()
}

// ── 处理器工厂（与 `channel-pack-rpc.ts` 协作）──

export function makeTraeCheckinStatusHandler(product: TraeProduct) {
  return async (credential: TraeCredential) => fetchTraeCheckinStatus(credential, product)
}

export function makeTraeClaimHandler(product: TraeProduct) {
  return async (credential: TraeCredential) => claimTraeDailyCheckin(credential, product)
}

export function makeTraeBalanceHandler(product: TraeProduct) {
  return async (credential: TraeCredential) => fetchTraeCreditBalance(credential, product)
}
