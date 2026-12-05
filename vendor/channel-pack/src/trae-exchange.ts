/** TRAE ExchangeToken：旋转的票与签发它的端点是一组凭据。 */

import {
  TRAE_DEVICE_EXCHANGE_PATH,
  TRAE_EXCHANGE_PATH,
  TRAE_REQUEST_TIMEOUT_MS,
  parseTraeExchangeResponse,
  traeOAuthHeaders,
  type TraeCredential,
  type TraeExchangeResult,
  type TraeProduct,
} from './trae.js'
import { signTraeDeviceProof, type TraeDeviceInfo } from './trae-device.js'

export type TraeExchangeEndpoint = 'device' | 'legacy'
type ExchangeCode = 10101 | 20101 | 20403 | 20405
type FailureKind = 'contract' | 'auth' | 'temporary' | 'unconfirmed'

/** 错误只携带可公开的有限分类，不留 Response、上游原文、请求或 cause。 */
export class TraeExchangeError extends Error {
  constructor(
    readonly endpoint: TraeExchangeEndpoint,
    readonly status: number,
    readonly kind: FailureKind,
    readonly code?: ExchangeCode,
  ) {
    super(`TRAE ExchangeToken 失败（${endpoint} HTTP ${status}${code === undefined ? '' : ` code=${code}`}）`)
    this.name = 'TraeExchangeError'
  }
}

export class TraeExchangeTransportError extends Error {
  constructor() {
    super('TRAE 认证网络失败，未确认交换结果')
    this.name = 'TraeExchangeTransportError'
  }
}

export interface TraeRefreshCredential extends Pick<TraeCredential,
  'refresh_token' | 'api_host' | 'exchange_mode' | 'device_private_key' | 'device_public_key' | 'device_info'> {}

export interface TraeExchangeResultInfo {
  exchange: TraeExchangeResult
  host: string
  endpoint: TraeExchangeEndpoint
}

/** 旧凭据可记录产品的另一个官方认证 origin；不接受任意 URL、路径、用户信息或同后缀域名。 */
function officialAuthHost(product: TraeProduct, stored: unknown): string | undefined {
  if (stored === undefined || stored === '') return undefined
  if (typeof stored === 'string' && /^https:\/\/[^/\\?#@\s]+\/?$/i.test(stored)) {
    try {
      const origin = new URL(stored).origin
      if (origin === product.oauthHost || origin === product.ugHost) return origin
    } catch { /* 非法 origin：不出站，也不把输入拼进错误 */ }
  }
  throw new Error('TRAE 凭据中的认证地址不属于当前产品，请重新授权')
}

/** GetUserInfo 与当前票的签发地一致；缺省沿用老凭据的 OAuth 服务。 */
export function traeCredentialAuthHost(credential: Pick<TraeRefreshCredential, 'api_host' | 'exchange_mode'>, product: TraeProduct): string {
  const stored = officialAuthHost(product, credential.api_host)
  return credential.exchange_mode === 'device' ? product.ugHost : stored ?? product.oauthHost
}

function readExchangeError(data: Record<string, unknown> | undefined): { reported: boolean; code?: ExchangeCode } {
  if (data === undefined) return { reported: false }
  const metadata = data.ResponseMetadata ?? data.responseMetadata
  const error = typeof metadata === 'object' && metadata !== null
    ? (metadata as Record<string, unknown>).Error ?? (metadata as Record<string, unknown>).error
    : undefined
  const raw = typeof error === 'object' && error !== null
    ? (error as Record<string, unknown>).Code ?? (error as Record<string, unknown>).code
    : data.code
  for (const code of [10101, 20101, 20403, 20405] as const) {
    if (raw === code || raw === String(code)) return { reported: true, code }
  }
  // 即使不透露陌生业务码，也不能把明确的错误 envelope 当作签发成功。
  return { reported: (error !== undefined && error !== null) || (raw != null && raw !== 0 && raw !== '0' && raw !== '') }
}

/** 先认传输/瞬时状态，再认明确的业务拒绝。异常网关可在任意状态夹带旧业务码。 */
function failureKind(status: number, code: ExchangeCode | undefined, hasToken: boolean): FailureKind {
  if (status >= 500 || status === 408 || status === 425 || status === 429) return 'temporary'
  if (status < 200 || (status >= 300 && status < 400) || hasToken) return 'unconfirmed'
  if (status === 401 || code === 20403 || code === 20405) return 'auth'
  if (status === 403) return 'unconfirmed' // 禁止访问不等于票已失效，更不等于端点不存在。
  if (status === 404 || status === 405) return 'contract'
  if ((status < 300 || status === 400 || status === 422) && (code === 10101 || code === 20101)) return 'contract'
  return 'unconfirmed'
}

async function postExchange(options: {
  host: string
  endpoint: TraeExchangeEndpoint
  body: Record<string, unknown>
  headers: Record<string, string>
  fetcher: typeof fetch
  signal?: AbortSignal
}): Promise<TraeExchangeResultInfo> {
  const { host, endpoint } = options
  const path = endpoint === 'device' ? TRAE_DEVICE_EXCHANGE_PATH : TRAE_EXCHANGE_PATH
  const body = JSON.stringify(options.body)
  let response: Response
  let text: string
  try {
    response = await options.fetcher(`${host}${path}`, {
      method: 'POST', redirect: 'error', headers: options.headers, body,
      signal: options.signal ?? AbortSignal.timeout(TRAE_REQUEST_TIMEOUT_MS),
    })
    text = await response.text()
  } catch {
    // 请求已发出而响应/响应体丢失时可能已经轮换；不得重放或抛出传输层异常原文。
    throw new TraeExchangeTransportError()
  }
  let data: Record<string, unknown> | undefined
  try {
    const candidate: unknown = JSON.parse(text)
    if (typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)) {
      data = candidate as Record<string, unknown>
    }
  } catch { /* 非 JSON 没有业务码；只有明确的 HTTP 端点拒绝可回退。 */ }
  const { reported, code } = readExchangeError(data)
  const exchange = data === undefined ? undefined : parseTraeExchangeResponse(data)
  const result = data?.Result ?? data?.result
  const tokenFields = ['Token', 'token', 'accessToken', 'RefreshToken', 'refreshToken']
  const mentionsTicket = typeof result === 'object' && result !== null && tokenFields.some(key => {
    const value = (result as Record<string, unknown>)[key]
    return value != null && value !== ''
  })
  // 续期返回的 access 和已旋转 refresh 必须完整；不能把上轮旧票贴到新签发端点。
  if (response.ok && !reported && exchange !== undefined && (options.body.RefreshToken === undefined || exchange.refreshToken)) {
    return { exchange, host, endpoint }
  }
  throw new TraeExchangeError(endpoint, response.status, failureKind(response.status, code, mentionsTicket), code)
}

function deviceHeaders(product: TraeProduct, device: TraeDeviceInfo): Record<string, string> {
  return {
    ...traeOAuthHeaders(product),
    // 实测必须是空串；带旧 access token 会走错鉴权分支并返回 20405。
    'x-cloudide-token': '',
    'x-ide-version': device.ClientVersion,
    'x-app-version': device.ClientVersion,
    'x-app-type': 'stable',
    'x-device-id': device.DeviceID,
    'x-machine-id': device.MachineID,
  }
}

function hasDeviceMaterial(credential: TraeRefreshCredential): boolean {
  const info = credential.device_info
  const present = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
  return present(credential.device_private_key) && present(credential.device_public_key)
    && info != null && present(info.DeviceID) && present(info.MachineID) && present(info.ClientVersion)
    && info.DevicePublicKey === credential.device_public_key
}

export async function exchangeTraeRefreshToken(options: {
  credential: TraeRefreshCredential
  product: TraeProduct
  fetcher?: typeof fetch
  signal?: AbortSignal
  /** 无模式旧票的首选项，不能改写显式的设备绑定或 legacy 归属。 */
  preferDevice?: boolean
}): Promise<TraeExchangeResultInfo> {
  const { credential, product, signal } = options
  const fetcher = options.fetcher ?? fetch
  const material = hasDeviceMaterial(credential)
  const preferred = credential.exchange_mode ?? ((options.preferDevice ?? material) ? 'device' : 'legacy')
  if (preferred !== 'legacy' && preferred !== 'device') throw new Error('TRAE 续期模式无效，请重新授权')
  const stored = officialAuthHost(product, credential.api_host)
  const request = (endpoint: TraeExchangeEndpoint): Promise<TraeExchangeResultInfo> => {
    if (endpoint === 'legacy') {
      // 仅原本就在旧契约上的票可沿用其已校验的官方地址。设备票上的 api_host 不能移作旧端点。
      const host = preferred === 'legacy' ? stored ?? product.oauthHost : product.oauthHost
      return postExchange({ host, endpoint, fetcher, signal, headers: traeOAuthHeaders(product), body: {
        ClientID: product.clientId, RefreshToken: credential.refresh_token, ClientSecret: '-', UserID: '',
      } })
    }
    if (!material) throw new Error('TRAE 设备凭据缺少完整的设备密钥或 DeviceInfo，请重新授权')
    const device = credential.device_info!
    let proof: ReturnType<typeof signTraeDeviceProof>
    try {
      proof = signTraeDeviceProof(credential.device_private_key!, {
        path: TRAE_DEVICE_EXCHANGE_PATH, clientId: product.clientId, refreshToken: credential.refresh_token,
      })
    } catch { throw new Error('TRAE 无法使用保存的设备密钥，请重新授权') }
    return postExchange({ host: product.ugHost, endpoint, fetcher, signal, headers: deviceHeaders(product, device), body: {
      ClientID: product.clientId, ClientSecret: '', RefreshToken: credential.refresh_token,
      DeviceInfo: device, DeviceProof: proof, IDEVersion: device.ClientVersion,
    } })
  }
  try {
    return await request(preferred)
  } catch (error) {
    // 最多一次跨契约，不在传输结果不明、缺材料、签名或鉴权失败时降级。
    if (!(error instanceof TraeExchangeError) || error.kind !== 'contract' || (preferred === 'legacy' && !material)) throw error
    return request(preferred === 'legacy' ? 'device' : 'legacy')
  }
}

/** PKCE 授权码换 token：只走新端点，登录请求不携带 DeviceProof。 */
export function exchangeTraeAuthorizationCode(options: {
  authCode: string
  codeVerifier: string
  deviceInfo: TraeDeviceInfo
  product: TraeProduct
  fetcher?: typeof fetch
  signal?: AbortSignal
}): Promise<TraeExchangeResultInfo> {
  return postExchange({
    host: options.product.ugHost,
    endpoint: 'device',
    headers: deviceHeaders(options.product, options.deviceInfo),
    body: {
      ClientID: options.product.clientId,
      ClientSecret: '',
      AuthCode: options.authCode,
      CodeVerifier: options.codeVerifier,
      DeviceInfo: options.deviceInfo,
      IDEVersion: options.deviceInfo.ClientVersion,
    },
    fetcher: options.fetcher ?? fetch,
    signal: options.signal,
  })
}
