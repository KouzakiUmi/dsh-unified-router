export const raccoon = {
  id: 'raccoon',
  title: 'Raccoon',
  pack: true,
  family: [
    { id: 'raccoon', title: '体验模型' },
    { id: 'raccoon-pro', title: '订阅模型' },
  ],
  // 每日积分领取**不在插件内提供**（2026-12-13 用户决定）：上游把阿里云滑块与
  // 领取写死在同一个前端回调里，插件内无论直接调用还是转接画面都无法稳定通过，
  // 由用户在官方 App / 网页里自己领。因此：
  // - `dailyReward: false`：没有「一键领取每日额度」（登录奖励走 `onboarding.claim`）；
  // - `autoCheckin: false`：不参与自动签到调度（不写账本、不重放）。
  // `familySide` 声明本 provider 代表家族的哪一侧（账号按 plan 分流用）。
  caps: {
    accountPlan: true, onboarding: true, rewardLabel: '领登录奖励',
    unifiedModels: true, dailyReward: false, autoCheckin: false,
    // 统一模型模式下的卡片标题（去掉「体验版」后缀）。
    unifiedTitle: 'Raccoon',
    familySide: 'free',
    quotaExtraResources: ['automation.status'],
    permanentPackageNames: ['奖励积分'],
  },
}