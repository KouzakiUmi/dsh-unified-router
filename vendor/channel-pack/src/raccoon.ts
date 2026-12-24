/**
 * Raccoon Work（商汤小浣熊）协议常量与纯函数。
 *
 * ## 与既有 provider 的关系
 *
 * raccoon 是本插件第 9 个 provider。默认登录走官方 loopback 浏览器授权：
 * 授权页由上游托管，授权码回到 `127.0.0.1` 的临时 HTTP 服务；旧扫码/短信
 * 本地页仅保留为显式 fallback。两种流程的敏感状态都只留在宿主侧。
 *
 * ## 三个必须记住的坑
 *
 * 1. **自定义协议回调不可复用，但官方 loopback 可以**：宿主 Node 进程收不到
 *    `office-raccoon://auth/callback`，但官方 1.2.7 同时支持
 *    `desktop_callback=loopback` + `state`，授权码可重定向到本机回环。
 *    默认走这条官方链路；旧「本地生成 code + 自行轮询」只作显式 fallback。
 * 2. **手机号必须 AES-128-CFB 加密**（密钥见 `RACCOON_PHONE_CIPHER_SECRET`），
 *    否则 `send_sms` 回 `100003 params_encryted_error`。
 * 3. **每日积分没有专门的「签到」端点，但可由桌面端请求触发**：服务端按日
 *    发放（`daily_grant`），触发条件是带桌面端头的
 *    `GET /api/web/office/v3/setting_info`（该 GET **有副作用**）。
 *    见 `raccoon-credits.ts` 的 `checkInRaccoon`。
 */

import { createCipheriv, randomBytes } from 'node:crypto'

/** API 基址。 */
export const RACCOON_API_BASE = 'https://xiaohuanxiong.com'

/** 认证端点前缀。 */
export const RACCOON_AUTH_PREFIX = '/api/web/auth/v1'
/** 推理与模型目录前缀。 */
export const RACCOON_LLM_PREFIX = '/api/web/llm/v2'
/** 积分端点前缀（余额读 `v1/balance`）。 */
export const RACCOON_POINTS_PREFIX = '/api/web/points/v1'

/**
 * 积分端点前缀（**账单**用 v2）。
 *
 * 官方 1.2.7 的账单走 `GET /api/web/points/v2/bills`，与余额的 `v1` 不同版；
 * 两者不是同一个前缀，故单列常量（见 `raccoon-credits.ts` 的 `readBills`）。
 */
export const RACCOON_POINTS_V2_PREFIX = '/api/web/points/v2'

/** 桌面端端点前缀（含一次性登录奖励）。 */
export const RACCOON_DESKTOP_PREFIX = '/api/web/desktop/v1'

/**
 * 办公端端点前缀。
 *
 * `GET setting_info` 是**签到触发器**：带桌面端头请求一次即触达服务端当日积分
 * 发放（副作用，见 `raccoon-credits.ts` 的 `checkInRaccoon`）。
 */
export const RACCOON_OFFICE_PREFIX = '/api/web/office/v3'

/**
 * 手机号传输层加密密钥。
 *
 * ⚠️ 这是**公开常量**（客户端把它硬编码在前端 bundle 里），只用于防止手机号
 * 明文出现在日志/代理里，**不是安全边界**。故放在本文件不引入新的泄露面。
 * 与 Loomy 的 AccessKey 同性质。
 */
export const RACCOON_PHONE_CIPHER_SECRET = 'senseraccoon2023'

/**
 * 续期提前窗口（秒）。
 *
 * 照抄官方 `scheduleAuth.js` 的 `TOKEN_REFRESH_WINDOW_SECONDS = 300`：
 * access_token 寿命约 3 小时（实测 `exp - nbf = 10805s`），提前 5 分钟刷新
 * 可避免边界失败。
 */
export const RACCOON_TOKEN_REFRESH_WINDOW_SECONDS = 300

/** 请求超时（毫秒）。 */
export const RACCOON_REQUEST_TIMEOUT_MS = 60_000

/** 扫码轮询间隔（毫秒）。与客户端一致。 */
export const RACCOON_QR_POLL_INTERVAL_MS = 2_000

/** 扫码登录整体超时（毫秒）。 */
export const RACCOON_LOGIN_TIMEOUT_MS = 5 * 60 * 1000

/** 扫码状态机的状态值。 */
export const RACCOON_QR_STATUS = {
  pending: 'pending',
  logging: 'logging',
  canceled: 'canceled',
  success: 'success',
} as const

/**
 * raccoon 凭据。
 */
export interface RaccoonCredential {
  /** JWT（服务端下发）。 */
  access_token: string
  /** 续期用（服务端下发）。 */
  refresh_token: string
  /** 过期时间（**毫秒时间戳字符串**），由 JWT 的 exp 推算。 */
  expires_at?: string
  /** `personal` 或组织码。 */
  office_identity?: string
  /** 用户 id。 */
  user_id?: string
  /**
   * 展示用昵称。
   *
   * ⚠️ **服务端的 `name` 是自动生成的默认名**（实测本机账号为 `RaccoonAva`，
   * 即「Raccoon」+ 随机串），微信扫码**不回传微信昵称**
   *（`wechat_bindings` 只有绑定 id 与时间）。故它**不适合做多账号区分** ——
   * 详见 `src/channel-pack-rpc.ts` 的昵称回填逻辑。
   */
  nickname?: string
  /**
   * 绑定/注册的手机号（远端 `user_info.phone`）。
   *
   * 用于**多账号消歧**：昵称是通用默认名时，手机号尾号是唯一可靠的区分依据。
   */
  phone?: string
  /** 设备指纹（32 位 hex），用于 `X-Client-Device-ID`。 */
  device_id?: string
}

/**
 * 解码 JWT payload 的 `exp`，换算成**毫秒**时间戳。
 *
 * ⚠️ 只解码、**不验签** —— 我们只需要知道什么时候该续期，签名由服务端校验。
 * ⚠️ 任何解析失败都返回 `undefined` 而**不抛错**：凭据可能被手工改坏，
 * 那时应当降级成「无过期信息」（宁可试一次），而不是让整个 provider 崩。
 */
export function decodeJwtExpMs(token: string): number | undefined {
  if (typeof token !== 'string' || token.length === 0) return undefined
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  try {
    // JWT 用 base64url；Node 的 base64 解码器接受 base64url 字符集
    const payload: unknown = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8'))
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
    const exp = (payload as Record<string, unknown>).exp
    if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) return undefined
    return exp * 1000
  } catch {
    return undefined
  }
}

/**
 * 解析凭据的过期时刻（毫秒）。
 *
 * 取值优先级：`expires_at`（显式字段）→ **JWT 的 `exp`**。
 *
 * ⚠️ **回退到 JWT 是必需的，不是锦上添花**：`expires_at` 是可选字段，
 * 老凭据或手工导入的凭据可能没有它。只读 `expires_at` 会让过期判定
 * **恒为 false**，于是 `refreshAll` 永远跳过这些账号 —— 表现为
 * 「凭据悄悄过期、续期从不触发」，与 AGENTS.md 里「续期按 enabled 过滤」
 * 那次缺陷是同一类（静默失效，无任何报错）。
 */
export function raccoonCredentialExpiresAtMs(credential: RaccoonCredential): number | undefined {
  const raw = credential.expires_at
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  // 回退：access_token 是 JWT，本地解码 exp 即可
  return decodeJwtExpMs(credential.access_token)
}

/**
 * 凭据是否已过期。
 *
 * 无任何过期信息（既无 `expires_at` 也不是 JWT）时视为**不过期**：
 * 宁可用一个可能过期的凭据去试（服务端会回 401，我们能识别并续期），
 * 也不要凭猜测阻止用户使用。
 */
export function isRaccoonExpired(credential: RaccoonCredential): boolean {
  const expiresAt = raccoonCredentialExpiresAtMs(credential)
  return expiresAt !== undefined && expiresAt <= Date.now()
}

/**
 * 凭据是否可静默续期。
 *
 * 判据是 `refresh_token` 非空 —— raccoon **有** refresh 端点
 * （`POST /api/web/auth/v1/refresh`），与 Loomy（恒 false）不同。
 */
export function isRaccoonRefreshable(credential: RaccoonCredential): boolean {
  return typeof credential.refresh_token === 'string' && credential.refresh_token.trim().length > 0
}

/**
 * 加密手机号，供 `send_sms` / `login_with_sms` 使用。
 *
 * 算法照抄客户端（渲染层模块 68284 的 `yv()`）：
 *
 * ```
 * key   = UTF8("senseraccoon2023")  → 16 字节 ⇒ AES-128
 * iv    = 随机 16 字节
 * mode  = CFB, padding = NoPadding
 * 输出  = Base64(iv ‖ ciphertext)
 * ```
 *
 * ⚠️ 必须**显式**写 `aes-128-cfb`：密钥是 16 字节，写成 `aes-256-cfb` 会因
 * 长度不足而抛错（不会自动补齐）。
 * ⚠️ 填充语义已实测：CFB 是流密码，`setAutoPadding(true/false)` 输出**完全一致**
 * （11 字节手机号两种设置下密文都是 11 字节）。这里显式关掉以对齐 CryptoJS
 * 的 `NoPadding`，避免读者误以为有填充。
 *
 * @param iv 仅供单测注入固定值；生产路径省略（随机）。
 */
export function encryptRaccoonPhone(phone: string, iv?: Buffer): string {
  const key = Buffer.from(RACCOON_PHONE_CIPHER_SECRET, 'utf8')
  const nonce = iv ?? randomBytes(16)
  const cipher = createCipheriv('aes-128-cfb', key, nonce)
  cipher.setAutoPadding(false)
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(phone, 'utf8')), cipher.final()])
  return Buffer.concat([nonce, ciphertext]).toString('base64')
}

/** 模型促销时间窗；时间字段沿用上游 snake_case 语义。 */
export interface RaccoonBillingDiscount {
  /** 促销名（上游 `name`）。 */
  name: string
  /** 相对原价的倍率因子（0 = 免费），不是最终生效倍率。 */
  multiplier: number
  /** 每日窗口起点（北京时间 `HH:mm`）。 */
  dailyStart?: string
  /** 每日窗口终点（北京时间 `HH:mm`）；早于起点表示跨午夜。 */
  dailyEnd?: string
  /** 绝对窗口起点。 */
  startAt?: string
  /** 绝对窗口终点。 */
  endAt?: string
  /** 上游本次目录快照里的活跃标记；无时间窗时仅以此为准。 */
  active?: boolean
}

/** 目录行里与计价有关的字段（远端形状与兜底形状共用）。 */
export interface RaccoonBillingFields {
  effectiveMultiplier?: number
  baseMultiplier?: number
  status?: 'normal' | 'discount' | 'limited_free'
  statusNote?: string
  billingDiscounts?: readonly RaccoonBillingDiscount[]
}

/** 解析上游 `billing_discounts`；非法条目丢弃，不编造促销。 */
export function parseRaccoonBillingDiscounts(value: unknown): RaccoonBillingDiscount[] {
  if (!Array.isArray(value)) return []
  const out: RaccoonBillingDiscount[] = []
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const row = raw as Record<string, unknown>
    const name = typeof row.name === 'string' ? row.name.trim() : ''
    const multiplier = typeof row.multiplier === 'number' && Number.isFinite(row.multiplier) && row.multiplier >= 0
      ? row.multiplier
      : undefined
    if (name.length === 0 || name.length > 256 || multiplier === undefined) continue
    const text = (key: string): string | undefined => {
      const item = row[key]
      if (typeof item !== 'string') return undefined
      const trimmed = item.trim()
      return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : undefined
    }
    const dailyStart = text('daily_start')
    const dailyEnd = text('daily_end')
    const startAt = text('start_at')
    const endAt = text('end_at')
    out.push({
      name,
      multiplier,
      ...(dailyStart === undefined ? {} : { dailyStart }),
      ...(dailyEnd === undefined ? {} : { dailyEnd }),
      ...(startAt === undefined ? {} : { startAt }),
      ...(endAt === undefined ? {} : { endAt }),
      ...(typeof row.active === 'boolean' ? { active: row.active } : {}),
    })
    if (out.length >= 32) break
  }
  return out
}

/** 解析北京时间边界；无时区的日期/时间按 UTC+8 解释，日期终点包含整日。 */
function parseBillingBoundary(value: string | undefined, endOfDay: boolean): number | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text.length === 0) return undefined
  if (/^\d+(?:\.\d+)?$/u.test(text)) {
    const numeric = Number(text)
    if (!Number.isFinite(numeric) || numeric <= 0) return undefined
    const milliseconds = numeric > 1_000_000_000_000 ? numeric : numeric * 1000
    return Number.isSafeInteger(milliseconds) ? milliseconds : undefined
  }
  let normalized = text
  if (/^\d{4}-\d{2}-\d{2}$/u.test(text)) {
    normalized = `${text}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}+08:00`
  } else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.test(text)) {
    normalized = `${text.replace(' ', 'T')}+08:00`
  }
  const parsed = Date.parse(normalized)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** 解析北京时间内的每日分钟数；非法值返回 undefined。 */
function billingMinutes(value: string | undefined, fallback: number): number | undefined {
  if (value === undefined) return fallback
  if (typeof value !== 'string') return undefined
  const match = /^(\d{1,2}):(\d{2})$/u.exec(value.trim())
  if (match === null) return undefined
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) return undefined
  return hours * 60 + minutes
}

/** 促销窗口是否覆盖指定时刻；无法解析的边界按不活跃处理。 */
export function raccoonDiscountIsLive(discount: RaccoonBillingDiscount, nowMs: number = Date.now()): boolean {
  if (typeof discount !== 'object' || discount === null || typeof discount.name !== 'string'
    || typeof discount.multiplier !== 'number' || !Number.isFinite(discount.multiplier) || discount.multiplier < 0) return false
  const hasAbsolute = discount.startAt !== undefined || discount.endAt !== undefined
  const hasDaily = discount.dailyStart !== undefined || discount.dailyEnd !== undefined
  if (!hasAbsolute && !hasDaily) return discount.active === true
  if (hasAbsolute) {
    const from = parseBillingBoundary(discount.startAt, false) ?? Number.NEGATIVE_INFINITY
    const to = parseBillingBoundary(discount.endAt, true) ?? Number.POSITIVE_INFINITY
    if ((discount.startAt !== undefined && !Number.isFinite(from))
      || (discount.endAt !== undefined && !Number.isFinite(to))) return false
    if (nowMs < from || nowMs > to) return false
  }
  if (hasDaily) {
    const from = billingMinutes(discount.dailyStart, 0)
    const to = billingMinutes(discount.dailyEnd, 1440)
    if (from === undefined || to === undefined) return false
    const shifted = new Date(nowMs + 8 * 3_600_000)
    const minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
    const inside = from <= to ? minutes >= from && minutes < to : minutes >= from || minutes < to
    if (!inside) return false
  }
  return true
}

/**
 * 按当前时刻重算目录行的计价字段。
 *
 * 上游 `billing_effective_multiplier` / `billing_status` 只是拉取那一刻的快照；
 * `billing_discounts[].multiplier` 才是相对原价的因子。窗口全部过期后必须回到
 * 原价（拿不到原价就撤掉促销结论），不能继续展示缓存中的「免费 / 折扣」。
 */
export function applyRaccoonBillingDiscounts<T extends RaccoonBillingFields>(model: T, nowMs: number = Date.now()): T {
  const discounts = model.billingDiscounts
  if (discounts === undefined || discounts.length === 0) return model
  const live = discounts.filter(discount => raccoonDiscountIsLive(discount, nowMs))
  const base = model.baseMultiplier
  if (base === undefined || !Number.isFinite(base) || base < 0) {
    // 没有原价就无法从因子重算最终价格；无论窗口是否活跃，都撤掉快照里的
    // effective/status，保留活跃窗口名作为 note，避免把未知价格装扮成折扣。
    const { effectiveMultiplier: _effective, status: _status, statusNote: _note, ...rest } = model
    return {
      ...rest,
      statusNote: live.map(discount => discount.name).join(' + '),
      billingDiscounts: discounts,
    } as T
  }
  if (live.length === 0) {
    return { ...model, effectiveMultiplier: base, status: 'normal', statusNote: '' } as T
  }
  const best = live.reduce((cheapest, discount) => discount.multiplier < cheapest.multiplier ? discount : cheapest)
  const effective = base * best.multiplier
  return {
    ...model,
    effectiveMultiplier: effective,
    status: effective === 0 ? 'limited_free' : 'discount',
    statusNote: live.map(discount => discount.name).join(' + '),
  }
}

/** Raccoon 上游错误分类；账号风控必须与可恢复限流分开。 */
export type RaccoonUpstreamErrorKind = 'account-risk' | 'forbidden' | 'auth' | 'quota' | 'rate-limit' | 'server' | 'client'

export interface RaccoonUpstreamErrorInfo {
  kind: RaccoonUpstreamErrorKind
  /** 限流作用域；账号级限流不能只标记当前模型。 */
  scope?: 'account' | 'model' | 'shared' | 'unknown'
  /** 拒单也携带了产出/计量信息，不能安全重放。 */
  outputPossible?: boolean
}

/** 只看字段存在性，不拿模型内容当错误信号。 */
export function raccoonMayHaveOutput(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (Array.isArray(row.choices) && row.choices.length > 0) || row.usage != null || row.output != null
    || row.delta != null || row.content != null || row.tool_calls != null || row.reasoning_content != null
    || (depth < 3 && ['data', 'result', 'response', 'body'].some(key => raccoonMayHaveOutput(row[key], depth + 1)))
}

/** Retry-After 的最大冷却时间：24 小时，避免异常头把账号永久锁死。 */
export const RACCOON_MAX_RETRY_AFTER_MS = 24 * 3_600_000

/**
 * 账号风控（200108/200109）后的账号级冷却时长。
 *
 * 上游 200109 文案明说「限制将在几小时后自动解除，期间不支持提前恢复」，
 * magpie 社区插件按 3 小时休息该账号（plugins#1839）。命中风控后若不做
 * 标记，下一条消息 / 后台用途仍会选中该账号继续请求一个已知被限制的号
 * ——这正是「异常调用」画像。冷却只让**选号**跳过该账号，不重试、不换号
 * 掩盖本次失败（错误仍以 PERMISSION_DENIED 原样抛给宿主）。
 */
export const RACCOON_RISK_COOLDOWN_MS = 3 * 3_600_000

export const RACCOON_ACCOUNT_RISK_CODES = new Set(['200108', '200109'])
const RACCOON_AUTH_CODES = new Set(['401', '200003', '200822'])
const RACCOON_QUOTA_CODES = new Set(['402', '200402', '200429', '100402', '1000007'])
// 只把明确点名「账号」的限流码视为全号；account_model_rate_limited 这类
// 带 model 的码仍按账号×模型处理，避免一次模型限流冷却整个账号。
const RACCOON_ACCOUNT_RATE_CODES = new Set(['user_rate_limited', 'account_rate_limited'])

/** 收集错误对象里的 code/message/type 信号；跳过正常 choices，避免正文误判。 */
export function raccoonErrorSignals(root: unknown): { codes: string[]; texts: string[]; scopes: string[] } {
  const codes: string[] = []
  const texts: string[] = []
  const scopes: string[] = []
  const seen = new Set<unknown>()
  const queue: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }]
  while (queue.length > 0 && seen.size < 48) {
    const current = queue.shift()!
    if (current.value === null || typeof current.value !== 'object' || seen.has(current.value)) continue
    seen.add(current.value)
    if (Array.isArray(current.value)) {
      if (current.depth >= 6) continue
      for (const item of current.value.slice(0, 16)) queue.push({ value: item, depth: current.depth + 1 })
      continue
    }
    const record = current.value as Record<string, unknown>
    // 含 choices 的正常帧绝不检查正文；有独立 error 时只读该错误信封。
    if (record.choices !== undefined && record.error == null) continue
    if (record.isQueued === true) texts.push('queued')
    for (const key of ['code', 'type', 'scope', 'rate_limit_scope', 'statusCodeValue', 'message', 'msg', 'details', 'error']) {
      const value = record[key]
      if (typeof value === 'number' && Number.isFinite(value)) codes.push(String(value))
      else if (typeof value === 'string') {
        const text = value.trim()
        if (text.length === 0) continue
        if (key === 'code' || key === 'type') codes.push(text.toLowerCase())
        if (key === 'scope' || key === 'rate_limit_scope') scopes.push(text.toLowerCase())
        if (key !== 'code') {
          texts.push(text)
          if (text.startsWith('{') || text.startsWith('[')) {
            try { queue.push({ value: JSON.parse(text), depth: current.depth + 1 }) } catch { /* 普通文案 */ }
          }
        }
      } else if (value !== null && typeof value === 'object' && current.depth < 6) {
        queue.push({ value, depth: current.depth + 1 })
      }
    }
    for (const key of ['data', 'result', 'body', 'response']) {
      const value = record[key]
      if (value !== null && typeof value === 'object' && current.depth < 6) queue.push({ value, depth: current.depth + 1 })
    }
  }
  return { codes, texts, scopes }
}

/** 分类已解析的错误对象（HTTP 错误体或 SSE 错误帧）。 */
export function classifyRaccoonErrorData(data: unknown, status?: number): RaccoonUpstreamErrorInfo | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const record = data as Record<string, unknown>
  if (record.choices !== undefined && record.error == null) return undefined
  const { codes, texts, scopes } = raccoonErrorSignals(data)
  const lower = texts.join(' ').toLowerCase()
  const signals = [...codes, lower].join(' ').toLowerCase()
  const explicitlyShared = /(?:^|[^a-z])(?:global|shared|org(?:anization)?|tenant|team|workspace|ip)(?:[^a-z]|$)|全局|全站|组织|团队|共享|网关(?:级|限流)/iu.test(signals)
  if (codes.some(value => RACCOON_ACCOUNT_RISK_CODES.has(value))
    || /账号存在异常调用|异常调用|风控|模型调用功能已暂时受限|账号(?:已被|遭到|触发).{0,4}限制/u.test(lower)) {
    return { kind: 'account-risk', scope: 'account' }
  }
  if (codes.some(value => RACCOON_AUTH_CODES.has(value))) return { kind: 'auth' }
  const modelScope = scopes.some(scope => ['account_model', 'user_model', 'account:model', 'user:model'].includes(scope))
  const accountScope = scopes.some(scope => ['account', 'user', 'personal'].includes(scope))
  const scopedAccount = accountScope || modelScope
  // 结构化字段若给出其它范围，不能用单独的错误码推翻它；单纯 scope=model 不保证是账号×模型。
  const ambiguous = scopes.some(scope => !['account', 'user', 'personal', 'account_model', 'user_model', 'account:model', 'user:model'].includes(scope))
    || /(?:^|[^a-z])(?:model_queued|queued|busy|overloaded)(?:[^a-z]|$)|排队|服务繁忙/u.test(signals)
  const creditDenied = /积分不足|余额不足|点数不足|insufficient[_\s]+(?:points|balance|credits)/u.test(lower)
  const accountWallet = scopedAccount || /(?:当前|该|本|您的)账号.{0,10}(?:积分|余额|点数)|(?:current|this|your) (?:account|user).{0,24}(?:balance|credits|points)/u.test(lower)
  const quotaCode = codes.some(value => RACCOON_QUOTA_CODES.has(value))
  if (quotaCode || creditDenied || /quota exceeded|payment required/u.test(lower)) {
    // 含明确余额/积分不足的独立账号才按当前出站模型标记；仅凭 402 的语义不能证明归属。
    return { kind: 'quota', scope: explicitlyShared ? 'shared' : !ambiguous && accountWallet ? 'model' : 'unknown' }
  }
  // 普通 403 仍是权限/风控拒绝；带明确额度或鉴权业务码的 403 已在上面优先分类。
  if (status === 403 || codes.includes('403')) return { kind: 'forbidden' }
  const modelScoped = codes.some(value => /^(?:account|user)_model_rate_limited$/u.test(value))
    || /(?:当前账号(?:的|该)?|该账号(?:的|该)?|您的)模型(?:请求)?频率(?:限制|超限)/u.test(lower)
  const accountScoped = codes.some(value => RACCOON_ACCOUNT_RATE_CODES.has(value)) || /全号限流|账号级限流|账号请求频率/u.test(lower)
  if (accountScoped || modelScoped || codes.includes('429') || codes.some(value => /rate[_\s-]?limit/u.test(value))
    || /频率限制|频率超限|请求频繁|too many requests|rate[_\s-]?limit/u.test(lower) || status === 429) {
    return { kind: 'rate-limit', scope: explicitlyShared ? 'shared' : ambiguous ? 'unknown'
      : modelScoped || modelScope ? 'model' : accountScoped || accountScope ? 'account' : 'unknown' }
  }
  // 明确的业务码优先于 HTTP 兜底；只凭 HTTP 402 不能证明额度限制只作用于一份账号。
  if (status === 401) return { kind: 'auth' }
  if (status === 402) return { kind: 'quota', scope: 'unknown' }
  if (status !== undefined && status >= 500) return { kind: 'server' }
  if (status !== undefined && status >= 400) return { kind: 'client' }
  // 带 type / message 的正常元数据、空 choices 的 usage 和成功信封不是错误。
  const errorEnvelope = record.error != null || (record.code !== undefined && ![0, '0', 200, '200'].includes(record.code as number | string))
    || record.type === 'error' || record.type === 'model_error' || record.stackTrace !== undefined
    || (typeof record.statusCodeValue === 'number' && record.statusCodeValue >= 400)
  return errorEnvelope ? { kind: 'server' } : undefined
}

/** 分类 HTTP 错误体；非 JSON 文案只按状态码与明确短语判断。 */
export function classifyRaccoonUpstreamError(status: number, body: string): RaccoonUpstreamErrorInfo {
  try {
    const parsed: unknown = JSON.parse(body)
    // 即便 HTTP 失败，也不可把正常模型正文里的字符重新当成错误信号。
    const classified = classifyRaccoonErrorData(parsed, status) ?? classifyRaccoonErrorData({}, status) ?? { kind: 'server' as const }
    return raccoonMayHaveOutput(parsed) ? { ...classified, outputPossible: true } : classified
  } catch {
    if (body.trimStart().startsWith('{') || body.trimStart().startsWith('[') || /(?:^|\n)data:/u.test(body)) {
      return { kind: 'server', outputPossible: true } // 拒单体不完整或可能已带流，不能继续执行。
    }
    return classifyRaccoonErrorData({ message: body }, status) ?? { kind: 'server' }
  }
}

/** 远端模型条目中本插件关心的字段。 */
export interface RaccoonModelMeta {
  /** 模型 id（发给 `chat/completions` 的 `model`）。 */
  id: string
  /** 展示名主体（远端 `description`）。 */
  description: string
  /** **当前生效**倍率（远端 `billing_effective_multiplier`）。 */
  effectiveMultiplier: number
  /** 原价倍率（远端 `billing_multiplier`）。 */
  baseMultiplier: number
  /** 计费状态。 */
  status: 'normal' | 'discount' | 'limited_free'
  /** 状态角标文案（远端 `billing_status_note`，如「限免一个月」）。 */
  statusNote: string
}

/**
 * 最终展示名只保留模型描述/ID；倍率（含 1 倍）由原生 `LlmModelInfo.badge`
 * 单独呈现。早期把倍率拼进 `name` 的做法会造成同一信息显示两次，已移除。
 */
export function raccoonDisplayName(model: RaccoonModelMeta): string {
  // ⚠️ 这里**不再拼倍率**（`· x0.75` / `· 免费`）：DSH 0.2.2+ 的模型选择器会原生渲染
  // `LlmModelInfo.badge`，我们在 `listModels()` 里已经挂了当前生效倍率徽标。
  // 名字后面再写一遍就是同一信息出现两次（用户截图报障「完全冗余」）。
  // 倍率本身保留在 `RaccoonModelMeta` 的字段里，供徽标与设置页角标使用。
  return typeof model.description === 'string' && model.description.length > 0
    ? model.description
    : model.id
}

/**
 * 归一化 `X-Org-Code` 的取值 —— 官方 `org_code` 属性的等价实现。
 *
 * ## 依据（box-agent `auth.py` 的 `org_code`，反汇编核对）
 *
 * ```python
 * identity = self.office_identity
 * if not identity: return ''
 * if identity == 'personal': return ''
 * if not identity.isascii(): return ''
 * if any(ord(c) < 32 or ord(c) == 127 for c in identity): return ''
 * return identity
 * ```
 *
 * 即：**空值、`'personal'`、非 ASCII、含控制字符**一律归为空串，
 * 而 `llm/base.py` 的 `_agent_headers` 只在**非空**时才发 `X-Org-Code`。
 * 故个人账号在官方推理请求里**根本不带该头**（不是带一个空串值）。
 *
 * ⚠️ 旧实现让推理路径恒发 `'X-Org-Code': office_identity ?? ''`
 * —— 个人账号会发出字面量 `personal`，无身份时会发出空串头，
 * 两者都与官方形态不同。服务端虽容忍，但属实际指纹偏差。
 *
 * @returns 应发送的组织码；空串表示**不应发送该头**。
 */
export function raccoonOrgCode(officeIdentity: string | undefined): string {
  const identity = typeof officeIdentity === 'string' ? officeIdentity : ''
  if (identity.length === 0) return ''
  if (identity === 'personal') return ''
  if (!/^[\x20-\x7e]*$/u.test(identity)) return ''
  return identity
}

/**
 * 业务端点请求头。
 *
 * 依据客户端 `createHeaders()`。`X-Client-Platform` 对
 * `desktop/v1/login/points/grant` **必需**（取值必须是
 * `desktop-windows` / `desktop-macos` / `desktop-linux`）。
 *
 * ⚠️ `X-Org-Code` 的取值经 {@link raccoonOrgCode} 归一：官方 `org_code`
 * 对个人账号返回空串，而客户端在这一层**总是发送该头**（空值即空串）。
 * 需要「个人账号完全不带该头」的端点（推理、登录奖励、签到触发）由调用方
 * 自行按 `raccoonOrgCode(...)` 是否为空决定，见 `raccoon-credits.ts`。
 */
export function raccoonHeaders(
  credential: RaccoonCredential,
  opts: { platform?: string; version?: string } = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${credential.access_token}`,
    // 个人账号为空串；客户端总是发送该头
    'X-Org-Code': raccoonOrgCode(credential.office_identity),
    'X-Raccoon-Language': 'zh',
  }
  if (opts.platform !== undefined && opts.platform.length > 0) {
    headers['X-Client-Platform'] = opts.platform
  }
  if (opts.version !== undefined && opts.version.length > 0) {
    headers['X-Client-Version'] = opts.version
  }
  if (credential.device_id !== undefined && credential.device_id.length > 0) {
    headers['X-Client-Device-ID'] = credential.device_id
  }
  return headers
}
