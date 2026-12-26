/** TRAE 网关自定义签名头：只承载用户显式提供的值，插件不生成、不验证。 */
export interface TraeGatewaySignature {
  enabled: boolean
  helios: string
  medusa: string
}

export const TRAE_GATEWAY_SIGNATURE_MAX_LENGTH = 16_384

/**
 * 返回可合并到请求头里的自定义签名字段。
 *
 * 默认关闭；开启后必须同时提供 X-Helios 与 X-Medusa，缺项直接拒绝请求，
 * 避免把“半配置”状态误当成已启用。值只做首尾空白清理和长度限制，不解释、不重写。
 */
export function traeGatewaySignatureHeaders(
  signature?: TraeGatewaySignature,
): Record<string, string> {
  if (signature?.enabled !== true) return {}
  const helios = typeof signature.helios === 'string' ? signature.helios.trim() : ''
  const medusa = typeof signature.medusa === 'string' ? signature.medusa.trim() : ''
  if (!helios || !medusa) {
    throw new Error('TRAE 自定义网关头已启用，但 X-Helios 或 X-Medusa 为空；请补齐或关闭该开关。')
  }
  if (helios.length > TRAE_GATEWAY_SIGNATURE_MAX_LENGTH || medusa.length > TRAE_GATEWAY_SIGNATURE_MAX_LENGTH) {
    throw new Error('TRAE 自定义网关头过长；请检查 X-Helios 与 X-Medusa。')
  }
  return { 'X-Helios': helios, 'X-Medusa': medusa }
}
