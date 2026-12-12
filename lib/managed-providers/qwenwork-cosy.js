// 千问办公（QwenWork）的 COSY 请求签名。
//
// 千问办公与 Qoder 是同一套 COSY 协议的不同部署（域名、client_id、模型命名空间不同），
// 算法移植自 vendor/channel-pack/src/qoder-cosy.ts（来源与许可见 vendor/channel-pack/NOTICE.md），
// 这里参数化为千问办公的客户端身份：Cosy-ClientType 6、business product `qoder_work`、
// 版本 1.1.32（生态真机验证可用；版本门 1.1.52–1.1.71 亦有报告可用）。
//
// 仅做请求签名，不发送任何请求。
import { createCipheriv, createHash, constants, publicEncrypt, randomBytes } from 'node:crypto'

export const QWENWORK_COSY_VERSION = '1.1.32'
export const QWENWORK_CLIENT_TYPE = '6'
export const QWENWORK_BUSINESS_PRODUCT = 'qoder_work'
export const QWENWORK_BUSINESS_TYPE = 'agent'
export const QWENWORK_SCENE = 'assistant'

const APP_CODE = 'cosy'
const SECRET_B64 = 'd2FyLCB3YXIgbmV2ZXIgY2hhbmdlcw=='
const SEP = '&'
/** 服务端公钥（公开算法的一部分，不是本机密钥）。 */
const SERVER_PUB_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----`

const md5Hex = (s) => createHash('md5').update(s).digest('hex')

const deriveID = (seed, salt, installSalt = '') =>
  md5Hex(`${salt}:${installSalt ? `${seed}|salt:${installSalt}` : seed}`)

/** 设备指纹：机器 id。 */
export const deriveMachineId = (seed, installSalt = '') => deriveID(seed, 'machine', installSalt)
/** 设备指纹：设备类型（取 18 位）。 */
export const deriveMachineType = (seed, installSalt = '') => deriveID(seed, 'machinetype', installSalt).slice(0, 18)
/** 设备指纹：设备令牌（base64url 前 43 位）。 */
export const deriveMachineToken = (seed, installSalt = '') =>
  createHash('sha512').update(`machinetoken:${installSalt ? `${seed}|salt:${installSalt}` : seed}`).digest()
    .toString('base64url').slice(0, 43)

const aesCbcEncrypt = (plain, key) => {
  // PKCS7 补齐，IV = key 前 16 字节（与公开实现一致）。
  const pad = 16 - (plain.length % 16)
  const padded = Buffer.concat([plain, Buffer.alloc(pad, pad)])
  const cipher = createCipheriv('aes-128-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(padded), cipher.final()])
}

const newUUID = () => {
  const hex = randomBytes(16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** 签名所需的身份字段（来自凭据，不落盘、不进日志）。 */
export function newQwenworkCosySession({ uid, securityOauthToken, refreshToken, machineId, dataPolicyAgreed }) {
  const tempKey = randomBytes(8).toString('hex')
  const cosyKey = publicEncrypt(
    { key: SERVER_PUB_KEY, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(tempKey, 'utf8'),
  ).toString('base64')
  const payload = JSON.stringify({
    name: '', aid: '', uid, yx_uid: '',
    organization_id: '', organization_name: '', user_type: '',
    security_oauth_token: securityOauthToken,
    refresh_token: refreshToken ?? '',
  })
  const info = aesCbcEncrypt(Buffer.from(payload, 'utf8'), Buffer.from(tempKey, 'utf8')).toString('base64')
  // 千问办公的 COSY 头与设备码流程使用同一份 machine_id 指纹。
  const seed = machineId || uid
  return {
    uid, info, cosyKey,
    dataPolicyAgreed: dataPolicyAgreed === true,
    machineId: deriveMachineId(seed),
    machineType: deriveMachineType(seed),
    machineToken: deriveMachineToken(seed),
  }
}

/** 路径签名：去掉 `/algo` 前缀后的 pathname。 */
export const pathSigOf = (rawUrl) => {
  const url = new URL(rawUrl)
  return url.pathname.startsWith('/algo') ? url.pathname.slice(5) : url.pathname
}

/** 请求签名：`md5(payloadB64\n cosyKey\n date\n body\n pathSig)`。 */
export const signRequest = (payloadB64, cosyKey, cosyDate, body, pathSig) =>
  md5Hex(`${payloadB64}\n${cosyKey}\n${cosyDate}\n${body}\n${pathSig}`)

/** 构造一次请求的鉴权头（目录等 `/algo` 端点使用）。 */
export function qwenworkCosyHeaders(session, fullUrl, body = '', accept = 'application/json') {
  const payloadB64 = Buffer.from(JSON.stringify({
    cosyVersion: QWENWORK_COSY_VERSION, ideVersion: '', info: session.info, requestId: newUUID(), version: 'v1',
  }), 'utf8').toString('base64')
  const date = String(Math.floor(Date.now() / 1000))
  const sig = signRequest(payloadB64, session.cosyKey, date, body, pathSigOf(fullUrl))
  return {
    'cosy-data-policy': session.dataPolicyAgreed === true ? 'agree' : 'disagree',
    'content-type': 'application/json',
    'cosy-machinetype': session.machineType,
    'cosy-clienttype': QWENWORK_CLIENT_TYPE,
    'cosy-date': date,
    'cosy-user': session.uid,
    'cosy-key': session.cosyKey,
    'cache-control': 'no-cache',
    accept,
    authorization: `Bearer COSY.${payloadB64}.${sig}`,
    'cosy-version': QWENWORK_COSY_VERSION,
    'cosy-machineid': session.machineId,
    'cosy-machinetoken': session.machineToken,
    'login-version': 'v2',
    'user-agent': 'Go-http-client/2.0',
    'cosy-scene': QWENWORK_SCENE,
    'cosy-business-product': QWENWORK_BUSINESS_PRODUCT,
    'cosy-business-type': QWENWORK_BUSINESS_TYPE,
  }
}
