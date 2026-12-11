/**
 * Raccoon Work 积分（余额 + 一次性登录奖励）。
 *
 * ## ⚠️ 三个来源的语义（关键）
 *
 * | 来源 | 金额 | 触发方式 | 本模块 |
 * |---|---|---|---|
 * | 新人注册礼包 | 3000 | 注册时服务端自动发放 | 不涉及（用户注册即有） |
 * | 桌面端登录奖励 | 3000 | `POST …/login/points/grant` | ✅ `claimRaccoonLoginReward` |
 * | 每日积分发放 | 300 起（连续签到日更多） | `GET …/office/v3/setting_info` 触发 | ✅ `checkInRaccoon` |
 *
 * ⚠️ **没有专门的「签到」端点，但不等于不能签**：服务端在收到**带桌面端头**的
 * `GET /api/web/office/v3/setting_info` 时发放当日积分（`biz_type: 'daily_grant'`）。
 * 该 GET 因此**有副作用**，这正是官方客户端「打开就加积分」的行为。
 * 早期结论（「无端点 ⇒ 不可实现」）只对了前半句：端点不存在，但触发器存在。
 * 依据见 `checkInRaccoon`。
 *
 * ⚠️ **登录奖励是幂等一次性的**（已领过返回 `granted:false`），
 * 语义与 Loomy 的新手任务同构，故登记为 `onboardingTasks` 而**不是**
 * `dailyCheckin` —— 两者是不同来源，见 `checkInRaccoon` 的账单判据。
 *
 * ## 只读优先
 *
 * 余额查询用 `GET /points/v1/balance`（**只读**）。在「打开面板」这类
 * 高频路径上**绝不**触碰写端点（Loomy 的 `first-login` 就踩过这个坑：
 * 打开面板即意外触发签到）。
 */

import {
  RACCOON_POINTS_PREFIX,
  RACCOON_POINTS_V2_PREFIX,
  RACCOON_DESKTOP_PREFIX,
  RACCOON_OFFICE_PREFIX,
  RACCOON_REQUEST_TIMEOUT_MS,
  raccoonHeaders,
  raccoonOrgCode,
  type RaccoonCredential,
} from './raccoon.js'
import { RACCOON, type RaccoonProduct } from './raccoon-product.js'
import type { ClaimOutcome, CreditBalance, CreditPackage } from './credits.js'

/** 登录奖励的回执可能只确认已发放，而不含本次实际金额。 */
export type RaccoonRewardOutcome = Exclude<ClaimOutcome, { kind: 'claimed' }> |
  (Omit<Extract<ClaimOutcome, { kind: 'claimed' }>, 'credit'> & { credit?: number })

/** 登录奖励在账单里的 `event_name`（用于判定是否已领）。 */
export const RACCOON_LOGIN_REWARD_EVENT_NAME = '桌面端登录奖励'

/** 账单读取页数上限；部分结果只用于正面佐证。 */
export const RACCOON_BILLS_MAX_PAGES = 10

/** 业务响应信封。 */
interface Envelope {
  ok: boolean
  code: number
  data: Record<string, unknown> | undefined
  receivedResponse?: boolean
}

/** 解析信封；`code === 0` 为成功。 */
function parseEnvelope(payload: unknown, status: number): Envelope {
  const record = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : {}
  const raw = typeof record.code === 'string' && /^\d{1,9}$/u.test(record.code) ? Number(record.code) : record.code
  const code = typeof raw === 'number' && Number.isSafeInteger(raw) && raw !== 0 ? raw
    : (status < 200 || status >= 300 ? status : (record.error == null && record.success !== false && raw === 0 ? 0 : -1))
  const data = typeof record.data === 'object' && record.data !== null && !Array.isArray(record.data)
    ? record.data as Record<string, unknown>
    : undefined
  return { ok: code === 0, code, data, receivedResponse: true }
}

/** 读成有限数字；非法返回 undefined（**不编造 0**）。 */
function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 发一次业务请求并拆信封。
 *
 * ⚠️ 不抛错 —— 调用方按 `ok` 分支处理。积分查询/领取属「尽力而为」，
 * 批量操作时单个账号失败不应中断其余账号。
 */
async function requestJson(
  url: string,
  credential: RaccoonCredential,
  product: RaccoonProduct,
  init: { method: string; body?: string },
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<Envelope> {
  const timeout = AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS)
  let receivedResponse = false
  try {
    const headers = raccoonHeaders(credential, {
      platform: product.clientPlatform,
      version: product.clientVersion,
    })
    // 官方对个人账号的组织码是**空值且不发该头**（`auth.py` 的 `org_code` +
    // `llm/base.py` 的「非空才发」；渲染层的 `e && "personal" !== e && (d = e)` 同结论）。
    // 故这里统一：取值归一为空的端点一律**删掉**该头，而不是发空串或 `personal`。
    //
    // ⚠️ 覆盖范围是**全部**积分/桌面端端点，不只 `v1`：
    // - `points/v1`（余额）、`points/v2`（账单）—— 旧实现只认 v1，
    //   换成 v2 后个人账号会把 `X-Org-Code: personal` 漏发到账单端点；
    // - `desktop/v1`（一次性登录奖励）—— 同样不该带个人身份。
    // 推理与模型目录走自己的条件发送逻辑（`raccoon-adapter.ts` / `raccoon-auth.ts`）。
    if ((url.startsWith(`${product.apiBase}${RACCOON_POINTS_PREFIX}/`)
      || url.startsWith(`${product.apiBase}${RACCOON_POINTS_V2_PREFIX}/`)
      || url.startsWith(`${product.apiBase}${RACCOON_DESKTOP_PREFIX}/`))
      && raccoonOrgCode(credential.office_identity).length === 0) {
      delete headers['X-Org-Code']
    }
    const response = await fetcher(url, {
      method: init.method,
      redirect: 'error',
      headers,
      ...init.body === undefined ? {} : { body: init.body },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    receivedResponse = true
    const parsed: unknown = await response.json()
    const parsedEnvelope = parseEnvelope(parsed, response.status)
    // 代理或服务端失败不能证明有副作用的请求未执行，不能安全重提。
    return response.status >= 500 || response.status === 408 ? { ...parsedEnvelope, ok: false, code: -1 } : parsedEnvelope
  } catch {
    return {
      ok: false,
      code: -1,
      data: undefined, receivedResponse,
    }
  }
}

/** 构造一个资源包条目。 */
function makePackage(name: string, remaining: number): CreditPackage {
  return {
    name,
    unit: '积分',
    remaining,
    total: remaining,
    used: 0,
    active: true,
    cycleStartTime: '',
    cycleEndTime: '',
    expiredTime: '',
  }
}

/**
 * 查询积分余额（映射成既有的 `CreditBalance` 形状）。
 *
 * ⚠️ 各池**分开作 package**，让用户看出「注册礼包 / 每日 / 充值」是独立来源
 * —— 它们的有效期与回补规则都不同（每日积分每日刷新、充值积分长期有效）。
 *
 * @returns 查不到时返回 `null`（卡片显示原因，**不是** 0）。
 */
export async function fetchRaccoonCreditBalance(
  product: RaccoonProduct,
  credential: RaccoonCredential,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<CreditBalance | null> {
  signal?.throwIfAborted()
  if (typeof credential?.access_token !== 'string' || !credential.access_token) return null
  const envelope = await requestJson(
    `${product.apiBase}${RACCOON_POINTS_PREFIX}/balance`,
    credential,
    product,
    { method: 'GET' },
    fetcher,
    signal,
  )
  signal?.throwIfAborted()
  if (!envelope.ok || envelope.data === undefined) return null

  const available = readNumber(envelope.data.available_points)
  // `available_points` 是核心字段：没有它就说明响应形状不对，不编造数字。
  if (available === undefined) return null

  const packages: CreditPackage[] = []
  const reward = readNumber(envelope.data.reward_points)
  const daily = readNumber(envelope.data.daily_points)
  const topup = readNumber(envelope.data.topup_points)
  const monthly = readNumber(envelope.data.monthly_points)
  if (reward !== undefined) packages.push(makePackage('奖励积分', reward))
  if (daily !== undefined) packages.push(makePackage('每日积分', daily))
  if (monthly !== undefined && monthly > 0) packages.push(makePackage('会员积分', monthly))
  if (topup !== undefined) packages.push(makePackage('充值积分', topup))

  return {
    total: available,
    // 极端情形（服务端只给 total 不给分项）也要有至少一个包，否则 UI 空列表
    packages: packages.length > 0 ? packages : [makePackage('可用积分', available)],
    expiredTotal: 0,
  }
}

/**
 * 领取「桌面端登录奖励」（一次性，幂等）。
 *
 * ⚠️ **不是每日签到**：实测该端点是幂等一次性的（已领过返回 `granted:false`
 * 且账单里能看到上一次的记录）。映射到 `onboardingTasks` 能力。
 *
 * ⚠️ 需要 `X-Client-Platform` 头（值见 `product.clientPlatform`）——
 * 它标识「来自桌面端」，缺了会被拒。见 `raccoonHeaders`。
 *
 * 明确拒单返回 `failed`；应答不明返回 `pending`，不得据此自动重提。
 */
export async function claimRaccoonLoginReward(
  product: RaccoonProduct,
  credential: RaccoonCredential,
  fetcher: typeof fetch = fetch,
): Promise<RaccoonRewardOutcome> {
  const envelope = await requestJson(
    `${product.apiBase}${RACCOON_DESKTOP_PREFIX}/login/points/grant`,
    credential,
    product,
    { method: 'POST' },
    fetcher,
  )

  if (!envelope.ok) {
    if (envelope.code === -1) {
      return { kind: 'pending', pendingReason: envelope.receivedResponse ? 'response-unconfirmed' : 'no-response', message: '登录奖励暂未核实' }
    }
    return {
      kind: 'failed',
      code: envelope.code,
      message: '领取登录奖励失败',
    }
  }

  // ⚠️ 幂等判据是 `granted`（重复领取同样返回 HTTP 200 + `granted:false`），
  // 故映射成 `already-claimed` 而**不是** `claimed` ——
  // 后者会让用户以为每天都真的加了额度。
  if (typeof envelope.data?.granted !== 'boolean') return { kind: 'pending', pendingReason: 'response-unconfirmed', message: '登录奖励暂未核实' }
  if (!envelope.data.granted) {
    return {
      kind: 'already-claimed',
      message: '该账号已领取过桌面端登录奖励（每号一次）',
    }
  }

  const popup = typeof envelope.data.popup === 'object' && envelope.data.popup !== null
    ? envelope.data.popup as Record<string, unknown>
    : undefined
  const credit = readNumber(popup?.points)
  return { kind: 'claimed', ...(credit !== undefined && credit >= 0 ? { credit } : {}), streakDays: 0, isStreakDay: false }
}

/** 北京时间（UTC+8）的「今天」日键；与账单 `created_at` 的日历口径一致。 */
function beijingDayKey(now: number = Date.now()): string {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

/** 账单行的稳定键（服务端可能只给其中一部分字段）。 */
function billKey(item: Record<string, unknown>): string {
  const id = item.bill_id
  if ((typeof id === 'string' && id.trim()) || (typeof id === 'number' && Number.isSafeInteger(id))) return `bill:${id}`
  // biz_id 是业务关联而非流水行主键；同一业务可有每日与连续签到等多条入账。
  return JSON.stringify([item.biz_id ?? '', item.biz_type ?? '', item.created_at ?? '', item.points ?? '', item.event_name ?? ''])
}

/**
 * 签到账单须有每日发放的明确信号。通用 reward_grant 也可能是一次性登录礼包。
 */
function isDailyGrantBill(item: Record<string, unknown>, today: string): boolean {
  const points = readNumber(item.points)
  if (points === undefined || points <= 0) return false
  const created = item.created_at
  if (typeof created !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:$|[T ])/u.test(created)) return false
  if (/(?:Z|[+-]\d{2}:?\d{2})$/iu.test(created)) {
    const ms = Date.parse(created)
    if (!Number.isFinite(ms) || beijingDayKey(ms) !== today) return false
  } else if (created.slice(0, 10) !== today) return false
  const biz = String(item.biz_type ?? '')
  const name = typeof item.event_name === 'string' ? item.event_name.trim() : ''
  if (name === RACCOON_LOGIN_REWARD_EVENT_NAME) return false
  return biz === 'daily_grant' || ((biz === '' || biz === 'reward_grant')
    && ['每日积分发放', '每日签到奖励', '连续签到奖励'].includes(name))
}

/** 从 v2 账单响应里取下一页 cursor；兼容官方与网关的两种包裹位置。 */
function nextBillsCursor(data: Record<string, unknown>): string | undefined {
  const paging = typeof data.paging === 'object' && data.paging !== null && !Array.isArray(data.paging)
    ? data.paging as Record<string, unknown>
    : undefined
  for (const value of [data.next_cursor, data.cursor, paging?.next_cursor, paging?.cursor]) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/** 读取 `has_more`；非布尔值视为未声明。 */
function billsHasMore(data: Record<string, unknown>): boolean | undefined {
  if (typeof data.has_more === 'boolean') return data.has_more
  const paging = typeof data.paging === 'object' && data.paging !== null && !Array.isArray(data.paging)
    ? data.paging as Record<string, unknown>
    : undefined
  return typeof paging?.has_more === 'boolean' ? paging.has_more : undefined
}

/**
 * 读账单明细；失败或分页不完整保留已见条目并标记不完整（不能推算新增金额）。
 *
 * ## 端点与分页（2026-12-04 对齐官方 1.2.7）
 *
 * 官方 `getBills` 用 **`GET /api/web/points/v2/bills`** + **cursor 分页**：
 *
 * ```js
 * new URLSearchParams({ 'paging.limit': String(limit), type: 'income' })
 * cursor && params.set('cursor', cursor)
 * // 响应：items / next_cursor ?? cursor ?? paging.next_cursor ?? paging.cursor
 * //       has_more ?? paging.has_more
 * ```
 *
 * ⚠️ 只取 `type=income`：消费流水会把当天的每日发放挤出第一页，导致签到
 * 被误报为「未核实」或「已领取」。仍须跟随 `next_cursor` 读完有限页数，
 * 不能假设 20 条一定够。旧实现的 `v1/bills?paging.offset=0` 与 `type=all`
 * 均已废弃。
 */
async function readBills(
  product: RaccoonProduct,
  credential: RaccoonCredential,
  fetcher: typeof fetch,
  limit = 20,
  found?: (item: Record<string, unknown>) => boolean,
): Promise<{ items: Record<string, unknown>[]; complete: boolean }> {
  const pageLimit = Math.max(1, Math.min(100, Math.trunc(limit)))
  const items = new Map<string, Record<string, unknown>>()
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < RACCOON_BILLS_MAX_PAGES; page++) {
    const params = new URLSearchParams({
      'paging.limit': String(pageLimit),
      // 只读收入流水；每日发放/登录奖励不会被消费记录挤掉。
      type: 'income',
    })
    if (cursor !== undefined) params.set('cursor', cursor)
    const envelope = await requestJson(
      `${product.apiBase}${RACCOON_POINTS_V2_PREFIX}/bills?${params.toString()}`,
      credential,
      product,
      { method: 'GET' },
      fetcher,
    )
    if (!envelope.ok || envelope.data === undefined || !Array.isArray(envelope.data.items)) break
    for (const raw of envelope.data.items) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
      const item = raw as Record<string, unknown>
      items.set(billKey(item), item)
      if (found?.(item)) return { items: [...items.values()], complete: false }
    }
    const hasMore = billsHasMore(envelope.data)
    const next = nextBillsCursor(envelope.data)
    if (hasMore === false || (next === undefined && hasMore !== true)) return { items: [...items.values()], complete: true }
    if (next === undefined || next === cursor || seenCursors.has(next)) break
    seenCursors.add(next)
    cursor = next
  }
  // 读取失败、游标不推进或达到上限：保留已经看到的正面证据，绝不用部分结果推断不存在。
  return { items: [...items.values()], complete: false }
}

/**
 * 每日签到：触发服务端当日积分发放，并回报**本次新增**了多少。
 *
 * ## 为什么是「请求一个只读端点」
 *
 * 当日积分由服务端在收到**带桌面端头**的 `GET /api/web/office/v3/setting_info`
 * 时发放（`biz_type: 'daily_grant'`）—— 这就是官方客户端「打开即加积分」的行为。
 * 故签到 = 发一次该 GET，再由 `points/v2/bills` 的前后差值确认新增金额。
 *
 * ## 异步结算与上游回执（2026-12-07 实测修正）
 *
 * 发放落账**晚于触发回包数秒**（实测四账号 00:00:25–00:01:13 才落账，而调度器
 * 00:00 触发后立即读账单读不到）——旧实现因此天天「未核实」。现在：
 * 1. 触发回包自带 `daily_point_claim`（`status:'claimed'` + 当日业务日时间戳）
 *    与 `point_grant_popups` 发放提示，**先认这两个上游回执**；
 * 2. 无回执且账单完整但无新增时，对账单做**有界只读重读**（默认累计 5/15/30s，
 *    测试经 `opts.settleDelaysMs` 注入）——绝不重新触发、绝不按余额推断；
 * 3. 今日发放账单已在时直接早退 `already-claimed`，省一次触发。
 * 只读核实（调度器 verify / 查询状态）走 `checkinStatusRaccoon`，不触发发放。
 *
 * ⚠️ **官方另有显式签到端点，但插件用不了**（2026-12-04 核验）：
 * 1.2.7 走 `POST /points/v2/daily-claim/prepare` 拿 `claim_token` →
 * **阿里云滑块验证**（SceneId `18ft7tr8`，popup 模式，需要浏览器 DOM 与
 * 真实按钮点击）→ `POST /points/v2/daily-claim`，成功判据是
 * `status === 'claimed'` + `granted_points` + `available_points` 三个字段齐全。
 * 插件不代做滑块。沿用既有的 `setting_info` 请求，但不能由端点仍存在
 * 推断当前服务端一定会发积分，须以当天收入账单确认。
 * 证据见 `docs/AGENT-PROVIDER-PROTOCOL-AUDIT.md` 的小浣熊一节。
 *
 * ## 幂等性
 *
 * 有当日发放账单才返回 `already-claimed`；无证据则保留待确认。宿主按账号和业务日防重，
 * 不因一次调用没有新增账单而再次触发。
 *
 * ## 读不到账单时
 *
 * 没有明确旧账或新增账单时只报告领取未核实，不从零增量推断已经签到。
 */
/** 异步结算的有界只读重读时刻表（累计 5/15/30s）；测试经 opts 注入短时刻表。 */
const RACCOON_SETTLE_DELAYS_MS = [5_000, 10_000, 15_000]

/** 触发回包里的「今日已领」回执（2026-12-07 实测形态）。 */
function dailyClaimReceipt(data: Record<string, unknown>, today: string): boolean {
  const claim = data.daily_point_claim
  if (typeof claim !== 'object' || claim === null || Array.isArray(claim)) return false
  const record = claim as Record<string, unknown>
  if (record.status !== 'claimed') return false
  const stamp = readNumber(record.business_date_timestamp)
  return stamp !== undefined && beijingDayKey(stamp) === today
}

/**
 * `setting_info` 回包里的领取状态（1.3.0 起；`enabled` 为开关位）。
 *
 * - `claimed`：今日已领取
 * - `claimable` / `unclaimed`：今日可领但**需手动**（要走阿里云滑块，插件不代做）
 * - `processing` / `verifying`：上游处理中，结果不明
 * - `unknown`：没有该字段或 `enabled !== true` —— 旧规则，沿用账单判定
 */
function readDailyClaimState(
  data: Record<string, unknown>,
  today: string,
): 'claimed' | 'claimable' | 'processing' | 'unknown' {
  const raw = data.daily_point_claim
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'unknown'
  const record = raw as Record<string, unknown>
  if (record.enabled !== true) return 'unknown'
  // 业务日对不上时不当成今天的状态，否则跨夜会误报。
  const stamp = readNumber(record.business_date_timestamp)
  if (stamp !== undefined && beijingDayKey(stamp) !== today) return 'unknown'
  const status = typeof record.status === 'string' ? record.status : ''
  if (status === 'claimed') return 'claimed'
  if (status === 'claimable' || status === 'unclaimed') return 'claimable'
  if (status === 'processing' || status === 'verifying') return 'processing'
  return 'unknown'
}

/**
 * 尝试**直接领取**当日积分：`v2/daily-claim/prepare` 取 `claim_token` →
 * `v2/daily-claim` 提交。
 *
 * ## 为什么不带 `captcha_param`
 *
 * 官方客户端的完整流程是「prepare → 阿里云滑块 → 带 `captcha_param` 提交」，
 * 但服务端并非每次都要验证（用户实测：点「领取积分」直接到账）。所以这里
 * **不带验证结果**发一次：服务端认为可信就直接发放，要求人机验证则由它拒绝。
 *
 * 插件不伪造验证结论，也不模拟滑块 —— 被要求验证就返回 `captcha`，由界面
 * 引导用户到官方页面自行完成。
 */
async function attemptDailyClaim(
  product: RaccoonProduct,
  credential: RaccoonCredential,
  fetcher: typeof fetch,
): Promise<{ granted: true; credit: number } | { granted: false; reason: 'captcha' | 'failed' }> {
  const prepared = await requestJson(
    `${product.apiBase}${RACCOON_POINTS_PREFIX}/v2/daily-claim/prepare`,
    credential,
    product,
    { method: 'POST', body: '{}' },
    fetcher,
  )
  if (!prepared.ok) return { granted: false, reason: 'failed' }
  const rawToken = (prepared.data as Record<string, unknown> | undefined)?.claim_token
  const token = typeof rawToken === 'string' ? rawToken : undefined
  if (token === undefined || token.length === 0) return { granted: false, reason: 'failed' }
  const claimed = await requestJson(
    `${product.apiBase}${RACCOON_POINTS_PREFIX}/v2/daily-claim`,
    credential,
    product,
    { method: 'POST', body: JSON.stringify({ claim_token: token }) },
    fetcher,
  )
  if (!claimed.ok) return { granted: false, reason: 'captcha' }
  const data = claimed.data as Record<string, unknown> | undefined
  // 成功判据与官方一致：status 必须是 claimed，金额以 granted_points 为准。
  if (data?.status !== 'claimed') return { granted: false, reason: 'captcha' }
  return { granted: true, credit: readNumber(data.granted_points) ?? 0 }
}

/** 触发回包自带的发放提示金额（`point_grant_popups`；当日已结算过则为空）。 */
function popupPoints(data: Record<string, unknown>): number {
  let total = 0
  for (const raw of Array.isArray(data.point_grant_popups) ? data.point_grant_popups : []) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const points = readNumber((raw as Record<string, unknown>).points)
    if (points !== undefined && points > 0) total += points
  }
  return total
}

export async function checkInRaccoon(
  product: RaccoonProduct,
  credential: RaccoonCredential,
  fetcher: typeof fetch = fetch,
  opts: { settleDelaysMs?: readonly number[] } = {},
): Promise<ClaimOutcome> {
  const today = beijingDayKey()

  // 前置快照：今天已发放的账单键。读不到就记为「无法比对」。
  const before = await readBills(product, credential, fetcher)
  const beforeKeys = new Set(before.items.filter(item => isDailyGrantBill(item, today)).map(billKey))
  // 今日发放账单已在：结算已完成，无需再触发（账单不完整时不早退，保留原保守口径）。
  if (before.complete && beforeKeys.size > 0) return { kind: 'already-claimed', message: '今日已签到' }

  // 触发器：只读 GET，副作用是服务端发放当日积分。
  const trigger = await requestJson(
    `${product.apiBase}${RACCOON_OFFICE_PREFIX}/setting_info`,
    credential,
    product,
    { method: 'GET' },
    fetcher,
  )
  if (!trigger.ok) {
    if (beforeKeys.size) return { kind: 'already-claimed', message: '今日已签到' }
    if (trigger.code === -1) return { kind: 'pending', pendingReason: trigger.receivedResponse ? 'response-unconfirmed' : 'no-response', message: '此次签到未能核实' }
    return {
      kind: 'failed',
      code: trigger.code,
      message: '签到请求失败',
    }
  }

  const triggerData = (trigger.data ?? {}) as Record<string, unknown>
  const receipt = dailyClaimReceipt(triggerData, today)
  const popups = popupPoints(triggerData)

  // 1.3.0 起每日积分改为**手动领取**：`setting_info` 不再发放，只回
  // `daily_point_claim.{enabled,status}`。真正领取要 `v2/daily-claim/prepare`
  // → 阿里云滑块 → `v2/daily-claim`，滑块是人机验证，插件不代做。
  // 因此这里按状态如实回报，`claimable` 标 `actionRequired`（界面引导去官网），
  // 不再进入「等账单落账」那条必然空等的路径。
  const claimState = readDailyClaimState(triggerData, today)
  if (claimState === 'claimed') return { kind: 'already-claimed', message: '今日积分已领取' }
  if (claimState === 'claimable') {
    // 服务端不一定强制人机验证：先按 `claim_token` 直接领一次，被要求验证才算需要手动。
    const attempt = await attemptDailyClaim(product, credential, fetcher)
    if (attempt.granted) {
      return { kind: 'claimed', credit: attempt.credit, streakDays: 0, isStreakDay: false }
    }
    return {
      kind: 'inactive',
      actionRequired: true,
      message: '今日积分需到官网手动领取（需人机验证）',
    }
  }
  if (claimState === 'processing') {
    return { kind: 'pending', pendingReason: 'response-unconfirmed', message: '积分领取处理中' }
  }

  const unsettled = { kind: 'pending', pendingReason: 'response-unconfirmed', message: '已收到回包，积分未确认' } as const
  // 金额只从**完整**的前后账单差值来；不完整读数不参与金额判定（既有纪律）。
  const collect = (after: { items: Record<string, unknown>[] }) => {
    let credit = 0
    const names: string[] = []
    for (const item of after.items) {
      if (!isDailyGrantBill(item, today)) continue
      if (beforeKeys.has(billKey(item))) continue
      beforeKeys.add(billKey(item))
      credit += readNumber(item.points) ?? 0
      const event = item.event_name
      if (typeof event === 'string' && ['每日积分发放', '每日签到奖励', '连续签到奖励'].includes(event) && !names.includes(event)) names.push(event)
    }
    return { credit, names }
  }
  let after = await readBills(product, credential, fetcher)
  let credit = 0
  let names: string[] = []
  if (before.complete && after.complete) ({ credit, names } = collect(after))
  // 异步结算：无回执、账单完整但无新增时，有界只读重读；绝不重新触发。
  if (credit <= 0 && !receipt && before.complete && after.complete) {
    for (const wait of opts.settleDelaysMs ?? RACCOON_SETTLE_DELAYS_MS) {
      await new Promise(resolve => setTimeout(resolve, Math.max(0, wait)))
      after = await readBills(product, credential, fetcher)
      if (!after.complete) break
      ;({ credit, names } = collect(after))
      if (credit > 0) break
    }
  }

  if (credit > 0) {
    return {
      kind: 'claimed',
      credit,
      // 上游不回报连续天数：报 0 而不是猜。
      streakDays: 0,
      isStreakDay: false,
      ...(names.length > 0 ? { delayedMessage: names.join(' + ') } : {}),
    }
  }
  // 上游回执确认今日已领（账单可能尚未落账）：金额取发放提示，取不到就不报数。
  if (receipt) {
    return popups > 0
      ? { kind: 'claimed', credit: popups, streakDays: 0, isStreakDay: false }
      : { kind: 'already-claimed', message: '今日已签到' }
  }
  if (!before.complete || !after.complete) {
    // 即使不知道旧页是否完整，只要看到今日发放就能确认已签；不能宣称是这次新赚了多少。
    return beforeKeys.size > 0 || after.items.some(item => isDailyGrantBill(item, today))
      ? { kind: 'already-claimed', message: '今日已签到' } : unsettled
  }
  return beforeKeys.size ? { kind: 'already-claimed', message: '今日已签到' } : unsettled
}

/**
 * 只读核实今日签到（调度器 verify / 界面「查询状态」）：只看当日收入账单。
 * **绝不触发 `setting_info`**（那是领取动作），也不按余额推断。
 * 有今日发放账单 → `already-claimed`（附金额）；读不到或未见 → 保留待确认。
 */
export async function checkinStatusRaccoon(
  product: RaccoonProduct,
  credential: RaccoonCredential,
  fetcher: typeof fetch = fetch,
): Promise<ClaimOutcome & { credit?: number }> {
  const today = beijingDayKey()
  const bills = await readBills(product, credential, fetcher)
  const grants = bills.items.filter(item => isDailyGrantBill(item, today))
  if (grants.length > 0) {
    const credit = grants.reduce((sum, item) => sum + (readNumber(item.points) ?? 0), 0)
    return { kind: 'already-claimed', message: '今日已签到', ...(credit > 0 ? { credit } : {}) }
  }
  return {
    kind: 'pending',
    pendingReason: 'response-unconfirmed',
    message: bills.complete ? '今日发放未见账单' : '签到状态未能核实',
  }
}

/**
 * 查询「桌面端登录奖励」是否已领（供 `onboarding.status` 用）。
 *
 * 判据：`GET /points/v2/bills` 里是否已有
 * `biz_type === 'reward_grant'` 且 `event_name === '桌面端登录奖励'` 的记录。
 *
 * ⚠️ **不能靠 `balance` 推断** —— 余额是多个来源（注册礼包/每日/充值）的
 * 合计，无法区分某一项是否已领。
 * ⚠️ **不能只按 `biz_type === 'reward_grant'` 判定** —— 「新人注册礼包」
 * 也是 `reward_grant`，把它算作登录奖励会让新用户一开始就显示「已领取」。
 * ⚠️ **服务端没有单独的奖励状态端点**（实测），故只能查账单明细。
 * ⚠️ 有明确账单即可证明已领；读不全且没看到时向调用方报告未核实，不能据此重提。
 */
export async function fetchRaccoonOnboardingStatus(
  product: RaccoonProduct,
  credential: RaccoonCredential,
  fetcher: typeof fetch = fetch,
): Promise<{ claimed: boolean; points?: number }> {
  // 与 `readBills` 同源（v2 + cursor 分页 + `type=income`）：登录奖励可能
  // 不在第一页，且消费流水不能把它挤掉；旧实现的 v1/offset 已废弃。
  const { items, complete } = await readBills(product, credential, fetcher, 50,
    row => row.biz_type === 'reward_grant' && row.event_name === RACCOON_LOGIN_REWARD_EVENT_NAME)

  for (const item of items) {
    if (item.biz_type !== 'reward_grant' || item.event_name !== RACCOON_LOGIN_REWARD_EVENT_NAME) continue
    const points = readNumber(item.points)
    return { claimed: true, ...(points !== undefined && points >= 0 ? { points } : {}) }
  }
  if (!complete) throw new Error('登录奖励账单未能完整读取，领取状态暂未核实')
  return { claimed: false }
}

/** 默认产品配置下的便捷包装（供 `RaccoonAuth` 调用）。 */
export const raccoonCreditsForDefaultProduct = {
  fetchBalance: (credential: RaccoonCredential, fetcher?: typeof fetch) =>
    fetchRaccoonCreditBalance(RACCOON, credential, fetcher),
  claimLoginReward: (credential: RaccoonCredential, fetcher?: typeof fetch) =>
    claimRaccoonLoginReward(RACCOON, credential, fetcher),
  checkIn: (credential: RaccoonCredential, fetcher?: typeof fetch) =>
    checkInRaccoon(RACCOON, credential, fetcher),
  fetchOnboardingStatus: (credential: RaccoonCredential, fetcher?: typeof fetch) =>
    fetchRaccoonOnboardingStatus(RACCOON, credential, fetcher),
}
