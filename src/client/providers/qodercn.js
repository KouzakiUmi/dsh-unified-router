// Qoder 中国版 provider 模块：走 channel-pack 通用账号池面板。
// 无渠道专有能力（每日额度领取走上游活动，暂不在此暴露）。
export const qodercn = {
  id: 'qodercn',
  title: 'Qoder 中国版',
  pack: true,
  caps: {
    cliCatalog: true,
    // 仅提供显示名称；实际可选档位由模型各自的 contextOptions 决定。
    contextTiers: [
      { label: '200K', tokens: 200_000, nativeMax: 262_144 },
      { label: '400K', tokens: 400_000, nativeMax: 524_288 },
      { label: '1M', tokens: 1_000_000, nativeMax: 1_048_576 },
    ],
    // 宿主只透出有限的诊断码，不用 CLI stderr 作界面文案。
    catalogIssue: Object.freeze({
      'login-required': 'Qoder CLI 未登录，请先在终端完成 Qoder 登录。',
      'cli-missing': '找不到 Qoder 中国版 CLI。安装后可刷新目录。',
      timeout: 'Qoder CLI 读取超时，可稍后重试。',
      'cli-failed': 'Qoder CLI 读取失败，可稍后重试。',
      empty: 'Qoder CLI 本次返回空目录，可稍后重试。',
      'no-model-key': '本次目录没有可确认的模型 ID。',
      'partial-model-keys': '部分模型 ID 未确认；原有模型开关已保留。',
      'invalid-format': '未识别 Qoder CLI 目录格式，未覆盖原有目录。',
      'partial-free-view': '当前仅获取到免费模型视图，已保留完整目录缓存。',
    }),
    // 每日额度要在官方客户端里开通：领取结果里带 actionRequired 时给这句话。
    claimActionHint: '每日额度开通入口：Qoder 中国版官方客户端。',
    // 服务端明确「体验版不参与活动」（ineligible 且非 actionRequired）时的文案：
    // 这是资格结论，不引导去登录激活（2026-11-19 起官方规则）。
    checkinLabels: Object.freeze({
      ineligible: '体验版不参与每日积分活动',
    }),
  },
}
