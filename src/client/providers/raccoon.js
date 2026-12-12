export const raccoon = {
  id: 'raccoon',
  title: 'Raccoon',
  pack: true,
  family: [
    { id: 'raccoon', title: '体验模型' },
    { id: 'raccoon-pro', title: '订阅模型' },
  ],
  // 两个能力位是**不同维度**，不要合并：
  // - `dailyReward`：有没有「一键领取每日额度」（`credits.claimAll`）——raccoon 没有，
  //   该端点对它不适用（登录奖励走 `onboarding.claim`）；
  // - `autoCheckin`：有没有「自动每日签到」（`automation` 的 checkin 任务）——**没有**。
  //   1.3.0 起每日积分改为手动领取：`setting_info` 不再发放，只回
  //   `daily_point_claim.{enabled,status}`；真正领取要走 `v2/daily-claim/prepare`
  //   → 阿里云滑块 → `v2/daily-claim`，滑块是人机验证，插件不代做。
  //   所以这里改成「打开官方积分页让用户自己滑」，不参与自动签到调度。
  // `claimPageUrl` 已移除：2026-12-09 起上游每日积分改为「手动领取 + 阿里云滑块」，
  // 无头环境无法通过设备指纹，直接领取与转接领取均不可用。只保留余额查询与旧版
  // `setting_info` 自动发放（若账号仍是旧规则）。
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
