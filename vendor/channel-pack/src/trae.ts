/**
 * TRAE（字节跳动 TRAE IDE）账号与签到：协议常量、凭据结构与响应解析。
 *
 * 本插件只保留账号登录、续期、签到和积分余额，不再调用 TRAE 模型，也不注册模型提供方。
 *
 * | 用途 | 方法 | 路径 | Host | 认证 |
 * |------|------|------|------|------|
 * | 换 token（新） | POST | `/trae/api/v3/oauth/ExchangeToken` | api.trae.cn | DeviceInfo + ECDSA P-256 DeviceProof |
 * | 换 token（旧） | POST | `/cloudide/api/v3/trae/oauth/ExchangeToken` | api.trae.com.cn | 无（用 refreshToken） |
 * | 用户信息 | POST | `/cloudide/api/v3/trae/GetUserInfo` | (同上) | Cloud-IDE-JWT |
 * | 签到状态 | POST | `/trae/api/v2/ug/checkin_credits/status` | api.trae.cn | Cloud-IDE-JWT |
 * | 签到领取 | POST | `/trae/api/v2/ug/checkin_credits/claim` | (同上) | Cloud-IDE-JWT |
 * | 积分余额 | POST | `/trae/api/v2/pay/ide_user_ent_usage` | (同上) | Cloud-IDE-JWT |
 *
 * `device_id` 每个账号必须不同：同一天两个账号共用会被「该设备已签到」拦截。
 */

import { createHash } from 'node:crypto'
import { jwtExpiresAtMs } from './credential-expiry.js'
import type { TraeDeviceInfo } from './trae-device.js'
import type { TraeProduct } from './trae-product.js'

// ── 端点路径 ──

/** ExchangeToken（refreshToken 换 accessToken）。 */
export const TRAE_EXCHANGE_PATH = '/cloudide/api/v3/trae/oauth/ExchangeToken'
/** 新 ExchangeToken（DeviceInfo + ECDSA P-256 DeviceProof）。 */
export const TRAE_DEVICE_EXCHANGE_PATH = '/trae/api/v3/oauth/ExchangeToken'
/** 用户信息。 */
export const TRAE_USER_INFO_PATH = '/cloudide/api/v3/trae/GetUserInfo'
/** 签到状态。 */
export const TRAE_CHECKIN_STATUS_PATH = '/trae/api/v2/ug/checkin_credits/status'
/** 签到领取。 */
export const TRAE_CHECKIN_CLAIM_PATH = '/trae/api/v2/ug/checkin_credits/claim'
/** 积分余额。 */
export const TRAE_ENT_USAGE_PATH = '/trae/api/v2/pay/ide_user_ent_usage'
/** 登录回调路径（对齐 Go 端 `authorizeCallback` 与 TRAE 登录页强制回传）。 */
export const TRAE_CALLBACK_PATH = '/authorize'

/** 控制面请求超时（毫秒）；对话流式请求不适用。 */
export const TRAE_REQUEST_TIMEOUT_MS = 30_000
/** 登录流程总超时（毫秒，对齐 Go 端 login timeout）。 */
export const TRAE_LOGIN_TIMEOUT_MS = 10 * 60 * 1000

// ── 凭据结构 ──

/**
 * 持久化的 TRAE 凭据。
 *
 * 与 `TraeCredential` 的字段名与 Go 端 `auth.Auth` 结构对齐，
 * 但这里用 `snake_case` 保持与 `StoredTokenCredential` / `LobsteraiCredential` 一致。
 *
 * ## 关键持久化字段
 *
 * - `machine_id`：32 位 hex 字符串（设备指纹），登录时生成，**不可每次重新生成**。
 *   上传端按 `machine_id` 标识设备，换机器需要重新登录。
 * - `device_id`：16 位纯数字（签到设备号），登录时生成。同一天内两个账号
 *   共用同一 device_id 会让签到互斥（第二个账号报已签到）。
 *   因此每个账号必须有自己的 device_id。
 * - `refresh_token`：ExchangeToken 每次返回会轮换，续期后必须回写。
 */
export interface TraeCredential {
  /** 访问令牌（`Authorization: Cloud-IDE-JWT <access_token>`）。 */
  access_token: string
  /** 刷新令牌（ExchangeToken 轮换，续期后必须回写）。 */
  refresh_token: string
  /**
   * 过期时间（**毫秒时间戳字符串**）。
   *
   * 统一存毫秒字符串而非秒/ISO：与 `StoredTokenCredential.expires_at` 的存储约定
   * 保持一致，`credentialExpiresAtMs` 一套解析逻辑可通用于两者。
   * Go 端存储的是 Unix 秒（`int64`），这里转换时需 `expiresAt * 1000`。
   */
  expires_at?: string
  /** 用户唯一 ID（账号池去重标识）。 */
  uid: string
  /** 昵称（UI 展示）。 */
  nickname?: string
  /**
   * **脱敏手机号**（`GetUserInfo` 的 `NonPlainTextMobile`，形如 `130******00`）。
   *
   * ## 为什么需要它
   *
   * `ScreenName` 是字节 passport **按 uid 自动生成的默认名**
   * （`用户` + uid 片段，实测四个账号全是 `用户26815487395` 这种），
   * 多账号时彼此几乎无法区分 —— 与 Raccoon 的 `RaccoonAva` 是同一类问题。
   *
   * 而 `GetUserInfo` 会下发 `NonPlainTextMobile`（中间 6 位打码），
   * 实测末两位互不相同，**足以区分账号**；`NonPlainTextEmail` 只在邮箱
   * 登录时才有值（本机四个账号都是 `LastLoginType: "sms"`，故为空）。
   *
   * ⚠️ 是**脱敏**号码，插件拿不到完整手机号 —— 这是 passport 的下发口径，
   * 展示与消歧都用它，不要试图拼回完整号码。
   */
  phone?: string
  /**
   * **脱敏邮箱**（`GetUserInfo` 的 `NonPlainTextEmail`）。
   *
   * 与 {@link TraeCredential.phone} 同源同用途：`ScreenName` 是自动生成的默认名，
   * 需要一个真实账号标识来消歧。
   *
   * ⚠️ 实测（2026-09-27）本机四个账号的该字段**全为空** —— 它们都是
   * `LastLoginType: "sms"`（短信登录）。字段名与 `NonPlainTextMobile` 并列，
   * 形态也一致，故对**邮箱登录**的账号按同一口径采集，作为手机号缺失时的兜底。
   */
  email?: string
  /**
   * 设备指纹（32 hex 字符）。
   *
   * **不可每次重新生成**：TRAE 使用 `machine_id` 标识设备，
   * 同一账号用不同的 `machine_id` 可能会触发风控或要求重新登录。
   * 登录时由调用方生成并持久化。
   */
  machine_id: string
  /**
   * 签到设备号（16 位纯数字）。
   *
   * 每个账号必须互不相同。Go 端 `deviceid.go` 用 `crypto/rand` 生成。
   * 登录时生成并持久化，签到接口需要它（空值会报 9004）。
   */
  device_id: string
  /**
   * 新 OAuth 设备契约的私钥/公钥（PEM）。私钥只进宿主凭据存储，不进公开投影；
   * 续期用同一把私钥生成 DeviceProof，缺失时只能回退旧端点。
   */
  device_private_key?: string
  device_public_key?: string
  /** 登录时注册的 DeviceInfo 指纹；续期原样复用，避免系统升级后漂移。 */
  device_info?: TraeDeviceInfo
  /** 该 refresh_token 属于新设备契约还是旧网页授权契约；缺省按密钥推断。 */
  exchange_mode?: 'device' | 'legacy'
  /** 域名（如 `trae.cn`）。 */
  domain?: string
  /** API Host（ExchangeToken 的基址，默认 `https://api.trae.com.cn`）。 */
  api_host?: string
  /** 企业 ID。 */
  enterprise_id?: string
}

// ── 过期时间与可刷新判定 ──

/**
 * 从凭据的 `expires_at` 解析毫秒时间戳。
 *
 * 后备来源：`expires_at` 为空时回退解析 `access_token` 这个 JWT 的 `exp`。
 */
export function traeCredentialExpiresAtMs(credential: TraeCredential): number | undefined {
  const raw = credential.expires_at
  if (typeof raw === 'string' && raw.length > 0) {
    if (/^\d+$/.test(raw)) {
      const value = Number(raw)
      return value > 1_000_000_000_000 ? value : value * 1000
    }
    const parsed = Date.parse(raw)
    if (!Number.isNaN(parsed)) return parsed
  }
  return jwtExpiresAtMs(credential.access_token)
}

/** 凭据是否已过期；无法解析过期时间时**不**判定过期。 */
export function isTraeExpired(credential: TraeCredential): boolean {
  const expiresAt = traeCredentialExpiresAtMs(credential)
  return expiresAt === undefined ? false : Date.now() >= expiresAt
}

/** 凭据是否携带可静默续期的 refresh_token。 */
export function isTraeRefreshable(credential: TraeCredential): boolean {
  return typeof credential.refresh_token === 'string' && credential.refresh_token.length > 0
}

// ── 请求头构造 ──

// TRAE CN 3.4.32 的 _buildRequestConfig 供额度使用。
// _requestCheckinCredits 另加 _applyUgDeviceHeaders，版本缺失时省略。
export function traeCreditHeaders(credential: TraeCredential): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Cloud-IDE-JWT ${credential.access_token}`,
  }
}

export function traeCheckinHeaders(
  credential: TraeCredential,
  product: TraeProduct,
): Record<string, string> {
  return {
    ...traeCreditHeaders(credential),
    'X-Device-Id': traeWireDeviceId(credential),
    ...(product.ideVersion ? { 'X-App-Version': product.ideVersion } : {}),
  }
}

// 兼容旧凭据：只用于签到头的存档设备号转换。
function deriveDeviceId15(userId: string): string {
  return seededDigits(15, userId, 'devid')
}

/**
 * SHA-256 确定性伪随机流。
 *
 * 输入 `(seed, salt)` 永远产生相同的输出序列。每个调用生成 `nbytes` 字节。
 * 算法：`SHA256(utf8(salt:seed) ++ counterBE32)` 串联直到达到 `nbytes`。
 */
function seededStream(seed: string, salt: string, nbytes: number): number[] {
  const prefix = `${salt}:${seed}`
  const result: number[] = []
  let counter = 0
  while (result.length < nbytes) {
    const counterBuf = new Uint8Array(4)
    counterBuf[0] = (counter >> 24) & 0xFF
    counterBuf[1] = (counter >> 16) & 0xFF
    counterBuf[2] = (counter >> 8) & 0xFF
    counterBuf[3] = counter & 0xFF
    const h = createHash('sha256')
    h.update(prefix, 'utf8')
    h.update(counterBuf)
    for (const b of h.digest()) {
      result.push(b)
      if (result.length >= nbytes) break
    }
    counter++
  }
  return result.slice(0, nbytes)
}

/**
 * 确定性派生 N 位数字字符串。
 */
function seededDigits(n: number, seed: string, salt: string): string {
  const bs = seededStream(seed, salt, n)
  return bs.map((b) => (b % 10).toString()).join('')
}

/**
 * 构造 OAuth（ExchangeToken / GetUserInfo）请求头。
 *
 * 对齐 Go 端 `OAuthHeaders`（`headers.go:60-64`）：无签名，仅 UA。
 * GetUserInfo 需要额外 `X-Cloudide-Token` 头，由调用方自行添加。
 */
export function traeOAuthHeaders(product: TraeProduct): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': product.userAgent,
  }
}

// ── ExchangeToken / GetUserInfo 响应解析 ──

/** ExchangeToken 响应体的 Result 部分。 */
export interface TraeExchangeResult {
  accessToken: string
  refreshToken: string
  /** 过期 Unix 秒（Go 端 `TokenExpireAt`，毫秒级）。 */
  tokenExpireAt: number
  /** 相对过期秒数。 */
  tokenExpireDuration: number
  /** refresh_token 过期 Unix 秒。 */
  refreshExpireAt: number
}

/**
 * 解析 ExchangeToken 响应。
 *
 * Go 端响应结构：`{ Result: { Token, TokenExpireAt, TokenExpireDuration, RefreshToken, RefreshExpireAt } }`
 */
export function parseTraeExchangeResponse(data: Record<string, unknown>): TraeExchangeResult | undefined {
  const result = data.Result ?? data.result
  if (typeof result !== 'object' || result === null) return undefined
  const r = result as Record<string, unknown>
  // Token 是不透明字符串；与 uid 不同，不能把数字、空白或头部控制字符转成票据。
  const token = (keys: string[]) => keys.map(key => r[key]).find((value): value is string =>
    typeof value === 'string' && value.length > 0 && !/[\s\x00-\x1f\x7f]/.test(value)) ?? ''
  const accessToken = token(['Token', 'token', 'accessToken'])
  const refreshToken = token(['RefreshToken', 'refreshToken'])
  if (!accessToken) return undefined
  return {
    accessToken,
    refreshToken,
    tokenExpireAt: readNumberField(r, 'TokenExpireAt') ?? readNumberField(r, 'tokenExpireAt') ?? 0,
    tokenExpireDuration: readNumberField(r, 'TokenExpireDuration') ?? readNumberField(r, 'tokenExpireDuration') ?? 0,
    refreshExpireAt: readNumberField(r, 'RefreshExpireAt') ?? readNumberField(r, 'refreshExpireAt') ?? 0,
  }
}

/** GetUserInfo 响应体的 Result 部分。 */
export interface TraeUserInfoResult {
  uid: string
  screenName: string
  enterpriseId: string
  /**
   * 脱敏手机号（`NonPlainTextMobile`，形如 `130******00`）；无则空串。
   *
   * 见 {@link TraeCredential.phone} 说明 —— 这是多账号消歧最有效的字段。
   */
  phone: string
  /**
   * 脱敏邮箱（`NonPlainTextEmail`）；短信登录的账号为空串。
   *
   * 见 {@link TraeCredential.email} 说明 —— 作为手机号缺失时的兜底。
   */
  email: string
}

/**
 * 解析 GetUserInfo 响应。
 *
 * Go 端响应结构：`{ Result: { UserID, ScreenName, EnterpriseID, NonPlainTextMobile } }`
 *
 * ⚠️ `NonPlainTextMobile` 实测**确实下发**（2026-09-27 用四个真实账号核对
 */
export function parseTraeUserInfoResponse(data: Record<string, unknown>): TraeUserInfoResult | undefined {
  const result = data.Result ?? data.result
  if (typeof result !== 'object' || result === null) return undefined
  const r = result as Record<string, unknown>
  const uid = readStringField(r, 'UserID') || readStringField(r, 'userId') || readStringField(r, 'uid')
  if (uid.length === 0) return undefined
  return {
    uid,
    screenName: readStringField(r, 'ScreenName') || readStringField(r, 'screenName') || uid,
    enterpriseId: readStringField(r, 'EnterpriseID') || readStringField(r, 'enterpriseId') || '',
    // ⚠️ 字段名是 **NonPlainTextMobile / NonPlainTextEmail**（不是 Mobile /
    // Phone / Email）—— 实测 `GetUserInfo` 只下发这两个脱敏形态。
    phone: readStringField(r, 'NonPlainTextMobile') || readStringField(r, 'nonPlainTextMobile'),
    email: readStringField(r, 'NonPlainTextEmail') || readStringField(r, 'nonPlainTextEmail'),
  }
}

/**
 * 由 ExchangeToken 结果 + 用户信息组装凭据。
 *
 * `expires_at` 取值顺序（对齐 Go 端 `normalizeExpiresAt` / `refreshLocked`）：
 * 1. `tokenExpireAt`（绝对值，Go 端归一化为秒，这里再转毫秒）；
 * 2. `tokenExpireDuration`（相对秒数，以当前时刻为基准）；
 * 3. 都拿不到则留空（由 JWT exp 兜底）。
 *
 * `machine_id` / `device_id` 由调用方传入（它们在登录流程中生成，不在响应里）。
 */
export function buildTraeCredential(
  exchange: TraeExchangeResult,
  userInfo: TraeUserInfoResult,
  session: {
    machineId: string
    deviceId: string
    devicePrivateKey?: string
    devicePublicKey?: string
    deviceInfo?: TraeDeviceInfo
    exchangeMode?: 'device' | 'legacy'
  },
  nowMs: number = Date.now(),
): TraeCredential {
  // Go 端 normalizeExpiresAt：毫秒→秒；我们存毫秒，所以要 *1000。
  let expiresAt: string
  if (exchange.tokenExpireAt > 1e12) {
    // 毫秒值（如 1786847930141）→ 直接写毫秒
    expiresAt = String(exchange.tokenExpireAt)
  } else if (exchange.tokenExpireAt > 0) {
    // 秒值（Go 端归一化后）→ 转毫秒
    expiresAt = String(exchange.tokenExpireAt * 1000)
  } else if (exchange.tokenExpireDuration > 0) {
    expiresAt = String(nowMs + exchange.tokenExpireDuration * 1000)
  } else {
    // 从 access_token JWT 兜底
    const exp = jwtExpiresAtMs(exchange.accessToken)
    expiresAt = exp === undefined ? '' : String(exp)
  }
  return {
    access_token: exchange.accessToken,
    refresh_token: exchange.refreshToken,
    expires_at: expiresAt,
    uid: userInfo.uid,
    nickname: userInfo.screenName,
    ...userInfo.phone.length > 0 ? { phone: userInfo.phone } : {},
    ...userInfo.email.length > 0 ? { email: userInfo.email } : {},
    machine_id: session.machineId,
    device_id: session.deviceId,
    ...session.devicePrivateKey ? { device_private_key: session.devicePrivateKey } : {},
    ...session.devicePublicKey ? { device_public_key: session.devicePublicKey } : {},
    ...session.deviceInfo ? { device_info: session.deviceInfo } : {},
    ...session.exchangeMode ? { exchange_mode: session.exchangeMode } : {},
    enterprise_id: userInfo.enterpriseId,
  }
}

/**
 * 构造 TRAE 账号在 Channel Pack 里的**展示名**：手机号优先，缺失时回退 ScreenName。
 *
 * ## 为什么不是直接用 ScreenName（真实缺陷，用户报障 2026-09-27）
 *
 * > 用 trae provider 登录后用户名字显示无法区分各个用户，有其他名字昵称或者
 * > 手机尾号之类的信息可以区分吗？
 *
 * 根因：`ScreenName` 是字节 passport **按 uid 自动生成的默认名**
 * （`用户` + uid 片段）。实测四个账号分别是
 * `用户26815487395` / `用户9340371069` / `用户5061993825` / `用户86180215561`
 * —— 长度、形态完全一致，一屏列出来根本认不出谁是谁。
 * 这与 Raccoon 的 `RaccoonAva` 是同一类问题（那边用「名字 + 手机尾号」消歧）。
 *
 * 可用字段实测（2026-09-27，四个真实账号）：
 *
 * | 字段 | 值 | 可区分性 |
 * |---|---|---|
 * | `ScreenName` | `用户26815487395` 等 | ❌ 自动生成，形态雷同 |
 * | `NonPlainTextMobile` | `130******00` | ✅ 末两位互异 |
 * | `NonPlainTextEmail` | 全为空（`LastLoginType` 均为 `sms`） | ❌ 短信登录无邮箱 |
 * | `Description` | 全为空 | ❌ |
 * | `UserID` | `4056564292660009` 等 | ⚠️ 可区分但过长、不可读 |
 *
 * 故**取手机号优先**（用户明确要求的展示形态）：
 * 手机号 → 邮箱 → ScreenName → 账号 id。
 *
 * ⚠️ 手机号与邮箱都是**脱敏**形态，照原样展示即可，不要试图还原或截取后四位
 * —— 中间本就打码，`130******00` 整体已经足够短且可辨认。
 */
export function traeDisplayNickname(
  credential: Pick<TraeCredential, 'phone' | 'email' | 'nickname' | 'uid'> | undefined,
  fallbackId: string,
): string {
  const phone = typeof credential?.phone === 'string' ? credential.phone.trim() : ''
  if (phone.length > 0) return phone
  // 邮箱登录的账号没有手机号（`LastLoginType` 为 email），用脱敏邮箱兜底。
  const email = typeof credential?.email === 'string' ? credential.email.trim() : ''
  if (email.length > 0) return email
  const nickname = typeof credential?.nickname === 'string' ? credential.nickname.trim() : ''
  if (nickname.length > 0) return nickname
  const uid = typeof credential?.uid === 'string' ? credential.uid.trim() : ''
  return uid.length > 0 ? uid : fallbackId
}

/**
 * 把脱敏手机号 / 邮箱写进凭据（返回新对象，不改原凭据）。
 *
 * 与 `withQoderNickname` 同因：账号条目会随 Channel Pack 的账号操作整体重写，
 * 而凭据里存一份才能在续期后（`applyTraeRefresh` 会保留它）与其它面板
 * （积分、模型）都稳定拿到。
 *
 * 空串与 undefined 均视为「没有」，此时**原样返回**（不写入空字段）。
 */
export function withTraePhone(
  credential: TraeCredential,
  phone: string | undefined,
  email?: string | undefined,
): TraeCredential {
  const hasPhone = phone !== undefined && phone.length > 0
  const hasEmail = email !== undefined && email.length > 0
  if (!hasPhone && !hasEmail) return credential
  return {
    ...credential,
    ...hasPhone ? { phone } : {},
    ...hasEmail ? { email } : {},
  }
}

/**
 * 用续期结果更新凭据。
 *
 * ExchangeToken 响应会轮换 access_token 和 refresh_token。
 * 保留所有身份字段（machine_id / device_id / uid / nickname / enterprise_id）。
 */
export function applyTraeRefresh(
  previous: TraeCredential,
  exchange: TraeExchangeResult,
  nowMs: number = Date.now(),
): TraeCredential {
  let expiresAt: string
  if (exchange.tokenExpireAt > 1e12) {
    expiresAt = String(exchange.tokenExpireAt)
  } else if (exchange.tokenExpireAt > 0) {
    expiresAt = String(exchange.tokenExpireAt * 1000)
  } else if (exchange.tokenExpireDuration > 0) {
    expiresAt = String(nowMs + exchange.tokenExpireDuration * 1000)
  } else {
    const exp = jwtExpiresAtMs(exchange.accessToken)
    expiresAt = exp === undefined ? '' : String(exp)
  }
  return {
    ...previous,
    access_token: exchange.accessToken,
    // refresh_token 也会被轮换，新值不为空时才更新。
    refresh_token: exchange.refreshToken.length > 0 ? exchange.refreshToken : previous.refresh_token,
    expires_at: expiresAt,
  }
}

// ── 身份 ID 与随机值生成 ──

/**
 * 生成 32 位 hex 字符的 machine_id。
 *
 * 对齐 Go 端 `randomHex(16)` → 16 字节 → 32 hex 字符。
 * 登录时生成并持久化，不可每次重新生成。
 */
export function generateMachineId(): string {
  const buf = new Uint8Array(16)
  crypto.getRandomValues(buf)
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 生成 15 位数字的 `device_id`。
 *
 * ## 为什么不是 hex32（2026-12-11 实测纠正）
 *
 * 旧实现照抄社区 `login.sh:34` 的 `openssl rand -hex 16`，产出 32 hex。但官方
 * 桌面客户端出站的是**15 位纯数字**设备号（本机 `Trae CN 3.4.32` 日志实测形态，
 * 具体值不入库）。同一账号、同一模型、只改这一个头：
 *
 * | `X-Device-Id` 形态 | 结果 |
 * |---|---|
 * | 32 hex（旧值） | `HTTP 200` + SSE `error 4011` |
 * | 15 位数字（随机或按 uid 派生） | 正常输出 |
 *
 * 服务端只校验形态，不校验归属 —— 随机 15 位与派生值同样通过。因此 4011
 * 的成因是**设备标识形态不符**，不是账号风控。
 *
 * 每个账号必须互不相同 —— 同一天两个账号共用会被「该设备已签到」拦截。
 * 随机生成不承诺全局唯一（15 位数字空间足够大但不做去重）；按 uid 派生同理。
 */
export function generateDeviceId(): string {
  const buf = new Uint8Array(15)
  crypto.getRandomValues(buf)
  const digits = Array.from(buf, (b) => String(b % 10))
  // 与官方形态一致：15 位数字，首位非零。
  if (digits[0] === '0') digits[0] = '1'
  return digits.join('')
}

/**
 * 出站 `X-Device-Id` 取值：官方客户端用 15 位数字。
 *
 * 旧账号凭据里存的是 32 hex（登录时的旧规则），这里按 uid 确定性派生 15 位
 * 兼容，不要求用户重新登录；新登录会直接存 15 位数字。
 */
export function traeWireDeviceId(
  credential: Pick<TraeCredential, 'uid' | 'device_id'>,
): string {
  const stored = typeof credential.device_id === 'string' ? credential.device_id.trim() : ''
  if (/^\d{15}$/.test(stored)) return stored
  return deriveDeviceId15(credential.uid)
}

/**
 * 旧身份凭据：续期会按已过时的客户端身份签名，只能靠重新授权修复。
 *
 * ## 判据（只认有证据的形态差异，不猜）
 *
 * - `device_info.ClientVersion` 记录的不是当前客户端版本（旧 SOLO 票记 `0.1.69`）：
 *   续期时的 `DeviceProof` 与 `DeviceInfo` 都按旧身份，上游可能拒绝。
 * - 记录了当前版本却缺私钥：根本无法签出 `DeviceProof`。
 * - 有私钥却缺完整 `DeviceInfo`：`hasDeviceMaterial` 为假，`exchangeTraeRefreshToken`
 *   会退回 legacy 契约（仍然带当前 `ClientID`），与签发时的身份不一致。
 *
 * ## 不在此列的形态
 *
 * `device_id` 存的是 32 hex 的旧存档**不**算 —— 出站会经 `traeWireDeviceId`
 * 派生 15 位，推理与签到都正常，不需要用户做任何操作。
 */
export function traeNeedsRelogin(
  credential: Pick<TraeCredential, 'device_info' | 'device_private_key'>,
  currentClientVersion: string,
): boolean {
  const recorded = credential.device_info?.ClientVersion
  const version = typeof recorded === 'string' ? recorded.trim() : ''
  const key = typeof credential.device_private_key === 'string' ? credential.device_private_key.trim() : ''
  if (version.length > 0 && version !== currentClientVersion) return true
  if (version.length > 0 && key.length === 0) return true
  // 有设备私钥却没有 DeviceInfo：续期会退回 legacy 契约，与当前客户端身份不一致。
  if (version.length === 0 && key.length > 0) return true
  return false
}


// ── JSON 安全读取 ──

/** 从 JSON 安全读取字符串字段（兼容后端把数字返回成 number）。 */
export function readStringField(source: Record<string, unknown>, key: string): string {
  const value = source[key]
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/** 从 JSON 安全读取数字字段（兼容字符串形态的数字）。 */
export function readNumberField(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value)
  return undefined
}

/**
 * 从 JSON 安全读取布尔字段。
 *
 * 只有**明确**的布尔语义才返回值：字段缺失返回 `undefined`（「上游没说」与
 * 「上游说 false」是两回事，调用方据此决定是否过滤）。不接受任意 truthy 值 ——
 * 例如空字符串在 JS 里是 falsy，但把它当成 `false` 会是一个没有依据的断言。
 */
export function readBooleanField(source: Record<string, unknown>, key: string): boolean | undefined {
  const value = source[key]
  if (typeof value === 'boolean') return value
  if (value === 1 || value === 'true') return true
  if (value === 0 || value === 'false') return false
  return undefined
}
