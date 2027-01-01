/**
 * Raccoon Work 积分（余额 + 一次性登录奖励）。
 *
 * ## ⚠️ 三个来源的语义（关键）
 *
 * | 来源 | 金额 | 触发方式 | 本模块 |
 * |---|---|---|---|
 * | 新人注册礼包 | 3000 | 注册时服务端自动发放 | 不涉及（用户注册即有） |
 * | 桌面端登录奖励 | 3000 | `POST …/login/points/grant` | ✅ `claimRaccoonLoginReward` |
 * | 每日积分发放 | 300 起（连续签到日更多） | 官方 App / 网页手动领取 | ⛔ 已移除（2026-12-13） |
 *
 * ⚠️ **每日积分不在插件内领取**：上游 2026-12-09 起把阿里云滑块与领取写死在
 * 同一个前端回调里，直接调用与转接画面都无法稳定通过；相关代码
 * （`checkInRaccoon` / `checkinStatusRaccoon`）已整体删除，改由用户在官方
 * App 或网页领取。本模块只保留**余额**与**一次性登录奖励**。
 *
 * ⚠️ **登录奖励是幂等一次性的**（已领过返回 `granted:false`），
 * 语义与 Loomy 的新手任务同构，故登记为 `onboardingTasks`。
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

/**
 * 构造一个资源包条目。
 *
 * ⚠️ 官方积分规则（`doc.xiaohuanxiong.com/zh-hans/saas-user/user_manual/office_app/points_rules.html`，
 * 2027-01-02 核对）：每日赠送积分每笔**领取后 7 天有效**（含领取当天，可用至领取日后第 6 天
 * 24:00），账户多笔未到期时按各自到期时间清零；奖励积分自到账起 1 年内有效；每月赠送积分
 * 在订阅周期内有效；加油包（充值）积分永久有效。上游 `points/v1/balance` 只给 `daily_points`
 * 等**合计值**、不逐笔给到期时间，无法据此算出可信到期时刻；因此这里不推导 `deductionEndTime`
 * （旧实现按 UTC+8 次日 0 点推导，已与当前 7 天规则不符）。
 */
function makePackage(name: string, remaining: number, deductionEndMs?: number): CreditPackage {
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
    ...(deductionEndMs !== undefined ? { deductionEndTime: deductionEndMs } : {}),
  }
}

/**
 * 查询积分余额（映射成既有的 `CreditBalance` 形状）。
 *
 * ⚠️ 各池**分开作 package**，让用户看出「奖励 / 每日 / 会员 / 充值」是独立来源
 * —— 它们的有效期与回补规则都不同（每日积分领取后 7 天有效、奖励积分 1 年、
 * 每月积分随订阅周期、加油包/充值积分永久有效）；余额接口不逐笔下发到期时间时不猜。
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
  // 每日积分是未到期各笔的合计（官方规则每笔领取后 7 天），余额不逐笔给到期时间，
  // 不按自然日次日 0 点伪造 deductionEndTime。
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

/** 账单行的稳定键（服务端可能只给其中一部分字段）。 */
function billKey(item: Record<string, unknown>): string {
  const id = item.bill_id
  if ((typeof id === 'string' && id.trim()) || (typeof id === 'number' && Number.isSafeInteger(id))) return `bill:${id}`
  // biz_id 是业务关联而非流水行主键；同一业务可有每日与连续签到等多条入账。
  return JSON.stringify([item.biz_id ?? '', item.biz_type ?? '', item.created_at ?? '', item.points ?? '', item.event_name ?? ''])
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
  fetchOnboardingStatus: (credential: RaccoonCredential, fetcher?: typeof fetch) =>
    fetchRaccoonOnboardingStatus(RACCOON, credential, fetcher),
}
