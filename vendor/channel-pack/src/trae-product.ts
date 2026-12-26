/**
 * TRAE CN 稳定版的账号身份：登录、续期与签到使用本机 TRAE CN 3.4.32 的客户端号。
 *
 * `TraeProduct` 是本插件自己的产品差异单一真相源。模型目录与调用参数已随模型支持移除。
 */
export interface TraeProduct {
  /** 账号列表的 provider 字段值。 */
  id: 'trae'
  /** 设置页展示名。 */
  displayName: string
  /** 签到/积分/Ug 基址。 */
  ugHost: string
  /** OAuth/认证基址（ExchangeToken / GetUserInfo）。 */
  oauthHost: string
  /** 登录门户基址。 */
  consoleHost: string
  /** 客户端 ID（OAuth2 的 client_id）。 */
  clientId: string
  /** 客户端版本号（登录、续期与签到使用）。 */
  ideVersion: string
  deviceBrand: string
  osVersion: string
  pluginVersion: string
  defaultCredentialRef: string
  userAgent: string
}

/**
 * TRAE 账号配置。
 */
export const TRAE: TraeProduct = {
  id: 'trae',
  displayName: 'TRAE (字节)',
  ugHost: 'https://api.trae.cn',
  oauthHost: 'https://api.trae.com.cn',
  consoleHost: 'https://www.trae.cn',
  clientId: 'ono9krqynydwx5',
  ideVersion: '3.4.32',
  deviceBrand: 'PC',
  osVersion: '',
  pluginVersion: '2.3.115364',
  defaultCredentialRef: 'TRAE_ACCESS_TOKEN',
  userAgent: 'Trae CN/3.4.32',
}
