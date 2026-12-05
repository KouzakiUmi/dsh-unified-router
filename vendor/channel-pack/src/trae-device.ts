/** TRAE 新 OAuth 契约的 PKCE 与 EC P-256 设备证明（纯本地，不发请求）。 */

import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { release as osRelease } from 'node:os'

export interface TraeDeviceKeyPair {
  privateKeyPem: string
  publicKeyPem: string
}

/** 登录时生成并随凭据持久化；续期必须复用同一把私钥。 */
export function generateTraeDeviceKeyPair(): TraeDeviceKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  return { privateKeyPem: privateKey, publicKeyPem: publicKey }
}

function base64Url(value: Buffer): string {
  return value.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

/** RFC 7636 S256：verifier 为 48 随机字节的无填充 base64url。 */
export function generateTraePkce(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = base64Url(randomBytes(48))
  return {
    codeVerifier,
    codeChallenge: base64Url(createHash('sha256').update(codeVerifier).digest()),
  }
}

/** DeviceInfo 必须与登录注册时的指纹一致，因此由调用方原样持久化。 */
export interface TraeDeviceInfo {
  DeviceID: string
  MachineID: string
  PlatformCode: string
  DeviceType: string
  DeviceName: string
  DeviceModel: string
  ClientVersion: string
  DevicePublicKey: string
  DeviceBrand: string
  DeviceCPU: string
  OSInfo: string
  OSVersion: string
}

export function buildTraeDeviceInfo(options: {
  machineId: string
  deviceId: string
  publicKeyPem: string
  clientVersion: string
  platformCode?: string
  osInfo?: string
  osVersion?: string
  deviceName?: string
}): TraeDeviceInfo {
  return {
    DeviceID: options.deviceId,
    MachineID: options.machineId,
    PlatformCode: options.platformCode ?? 'SOLO_PC',
    DeviceType: 'PC',
    DeviceName: options.deviceName ?? 'Unified Router',
    DeviceModel: '',
    ClientVersion: options.clientVersion,
    DevicePublicKey: options.publicKeyPem,
    DeviceBrand: '',
    DeviceCPU: '',
    // 报告当前运行平台，不冒充 Windows；版本在登录时记录，续期只复用已登记值。
    OSInfo: options.osInfo ?? (process.platform === 'win32' ? 'Windows' : process.platform),
    OSVersion: options.osVersion ?? osRelease(),
  }
}

export interface TraeDeviceProof {
  Signature: string
  Timestamp: number
  Nonce: string
}

/** 客户端签名原文，字段顺序与换行均属于协议契约。 */
export function traeDeviceProofCanonical(
  method: string,
  path: string,
  clientId: string,
  refreshToken: string,
  timestamp: number,
  nonce: string,
): string {
  return [method, path, clientId, refreshToken, String(timestamp), nonce].join('\n')
}

/** ECDSA P-256 / SHA-256 / DER / base64；字段名必须使用 PascalCase。 */
export function signTraeDeviceProof(
  privateKeyPem: string,
  options: {
    method?: string
    path: string
    clientId: string
    refreshToken: string
    timestamp?: number
    nonce?: string
  },
): TraeDeviceProof {
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000)
  const nonce = options.nonce ?? randomBytes(16).toString('hex')
  const canonical = traeDeviceProofCanonical(
    options.method ?? 'POST',
    options.path,
    options.clientId,
    options.refreshToken,
    timestamp,
    nonce,
  )
  const signature = sign('sha256', Buffer.from(canonical, 'utf8'), {
    key: privateKeyPem,
    dsaEncoding: 'der',
  })
  return { Signature: signature.toString('base64'), Timestamp: timestamp, Nonce: nonce }
}
