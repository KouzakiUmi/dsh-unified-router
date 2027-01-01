/**
 * TRAE CN 稳定版的账号身份：登录、续期与签到使用 TRAE CN 3.4.46（构建 2.3.127174）的客户端号。
 *
 * 版本来源：2027-01-02 查询官方版本接口
 * `GET https://api.trae.cn/icube/api/v1/native/version/trae/cn/latest`
 * 返回 Windows CN stable `3.4.46`（`releases/stable/2.3.127174/...`）；官网更新日志页
 * 当时只列到 3.4.38（2026-12-16），落后于实际发布。协议字段（端点、请求形态）仍来自
 * 2026-12 对本机 TRAE CN 3.4.32 主进程的核对。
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
  ideVersion: '3.4.46',
  deviceBrand: 'PC',
  osVersion: '',
  pluginVersion: '2.3.127174',
  defaultCredentialRef: 'TRAE_ACCESS_TOKEN',
  userAgent: 'Trae CN/3.4.46',
}
