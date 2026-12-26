// TRAE（字节 TRAE IDE，中国版）provider 模块：走 channel-pack 通用账号池面板。
// 浏览器 OAuth 登录（本机回调）、每日签到领取（credits.claimAll）、余额查询。
export const trae = {
  id: 'trae',
  title: 'TRAE',
  pack: true,
  caps: {
    // 上游自 2026-10-27 起不再下发缓存命中计数（同前缀连发恒 0、metadata 说
    // 没挂缓存池），命中率只能按 0 计。模型分区用一行状态如实说明，避免用户
    // 以为缓存没生效。文案只写数据与状态，不写防御性句式。
    modelNotice: '缓存命中率：上游未上报（按 0 计）',
    // 官方「上下文扩展」（Max 模式）开关，渠道分区显示。
    maxMode: true,
    // TRAE 网关头开关：采用 dsh-providers-hub 的实现自动生成 X-Helios / X-Medusa，
    // 由用户决定是否启用（后果自负）；仅在独立后端显示。
    gatewaySignature: true,
    // 媒体许可行的显示闸门：本渠道的媒体 provider 由独立后端装配，共用模式下不会挂载。
    // 声明后，语音 / 视频许可行还要求 automation.status 的有效媒体名单（mediaProviders）
    // 确认对应模态已挂载才出现；名单缺席按未挂载（fail-closed，不留按了不生效的开关）。
    mediaMountedGate: true,
    // 媒体能力位（caps.media，如 { image: true }）**探针通过后才声明**：未完成真实探针前保持
    // 关闭，宿主的有效名单同样以规格能力位为准（lib/channel-specs.js 的 capabilities.media）。
  },
}
