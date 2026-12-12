// TeleAgent 云端网关签名（superagent-auth-v1）。逐项对照官方客户端 3.2.0 的
// `(*GatewaySigner).Sign` 与 `(*SuperAgentTransport).RoundTrip`（实测通过）：
//
// - 两轮链式 HMAC-SHA256，**第二轮的 key 是第一轮结果的 hex 文本**，不是 JWT 段；
// - 第一轮消息用 `/` 连接，第二轮用 `\n` 连接，两处顺序不可换；
// - 第一轮的 key 取 token 里 JWT 的第三段；`X-Token` 头仍发完整原文（保留 `<tenant>:` 前缀）；
// - 八个头缺一个即 `40101`；`X-App-Version` 是唯一不带 `X-SuperAgent-` 前缀的头；
// - `installId` 为空时官方不生成签名，这里同样返回 null 而不是发半套头。
//
// 时间戳是 Unix **秒**（发毫秒会回 `40103`）。`X-TeleAI-*` 那批头不参与验签，
// 官方在签名之后才写，因此不在本模块产出。
import { createHash, createHmac, randomUUID } from 'node:crypto'

export const TELEAGENT_APP_VERSION = '3.2.0'
const ALGORITHM = 'superagent-auth-v1'
const SIGN_VERSION = 'v1'

const hmacHex = (key, message) => createHmac('sha256', key).update(message).digest('hex')

/** token 形如 `<tenant>:<JWT>`；签名 key 只取 JWT 第三段，头里仍用完整原文。 */
export function teleAgentSigningKey(token) {
  if (typeof token !== 'string' || !token) return null
  const at = token.indexOf(':')
  const parts = (at >= 0 ? token.slice(at + 1) : token).split('.')
  return parts.length === 3 && parts[2] ? parts[2] : null
}

/**
 * 生成八个签名头。`timestamp` / `nonce` 可注入以便回归；缺省取当前秒与 uuid4。
 * 缺 token 的 JWT 段或缺 installId 时返回 null（调用方据此判登录材料不完整）。
 */
export function teleAgentSignedHeaders({
  token, installId, deviceId, method, uri, body,
  appVersion = TELEAGENT_APP_VERSION, timestamp, nonce,
}) {
  const key = teleAgentSigningKey(token)
  if (!key || typeof installId !== 'string' || !installId) return null
  const ts = String(timestamp ?? Math.floor(Date.now() / 1000))
  const useNonce = nonce ?? randomUUID()
  const version = appVersion || 'unknown'
  const first = hmacHex(key, [ALGORITHM, token, installId, ts, useNonce].join('/'))
  const bodyHash = createHash('sha256').update(body ?? '').digest('hex')
  const signature = hmacHex(first, [ALGORITHM, method, uri, ts, useNonce, version, bodyHash].join('\n'))
  return {
    'X-Token': token,
    'X-SuperAgent-Timestamp': ts,
    'X-SuperAgent-Nonce': useNonce,
    'X-SuperAgent-Install-Id': installId,
    'X-SuperAgent-Sign-Version': SIGN_VERSION,
    'X-SuperAgent-Signature': signature,
    'X-App-Version': version,
    ...(deviceId ? { 'X-SuperAgent-Device-Id': deviceId } : {}),
  }
}

export const __testing = { ALGORITHM, SIGN_VERSION, hmacHex }
