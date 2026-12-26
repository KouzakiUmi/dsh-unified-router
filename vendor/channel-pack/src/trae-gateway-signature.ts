/**
 * TRAE 网关签名头（X-Helios / X-Medusa）：采用 dsh-providers-hub 插件的 TRAE 实现。
 *
 * 上游 2026-12-26 起对 `create_agent_task` 做 SDK 请求头校验：缺 `X-Helios` 或
 * `X-Medusa` 任一个返回 HTTP 403 `4011 access_rejected [U002]`，两个非空即可通过。
 * dsh-providers-hub（https://github.com/iJetLi/dsh-providers-hub）的实现是让这两个头
 * 与同请求的 `X-Custom-Trace-Id` / `Traceparent` 同源生成：
 *   `X-Helios = 1:<trace>:<span>`，`X-Medusa = m<trace 前 16 位>`。
 * 这里照搬该实现；是否启用由用户决定，可能触发平台风控、限制调用或封号，后果自负。
 */
export interface TraeGatewaySignature {
  enabled: boolean
}

/**
 * 返回可合并到请求头里的网关签名字段。
 *
 * 默认关闭，关闭时不产生任何字段；开启时按 dsh-providers-hub 的规则用本次请求的
 * trace/span 生成两个头，保证与同请求的 trace 头一致。
 */
export function traeGatewaySignatureHeaders(
  signature: TraeGatewaySignature | undefined,
  trace: string,
  span: string,
): Record<string, string> {
  if (signature?.enabled !== true) return {}
  return {
    'X-Helios': `1:${trace}:${span}`,
    'X-Medusa': `m${trace.slice(0, 16)}`,
  }
}
