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
  // `claimPageUrl`：官方网页控制台的积分页，用户在那里完成手动领取。
  // 额度药丸要多读一份自动化配置：统一模型开关决定药丸显示全部账号还是按套餐分侧。
  // 领取结果里带 actionRequired 时给的提示文案；「奖励积分」这类包算永久积分。
  // `familySide` 声明本 provider 代表家族的哪一侧（账号按 plan 分流用）。
  caps: {
    accountPlan: true, onboarding: true, rewardLabel: '领登录奖励',
    unifiedModels: true, dailyReward: false, autoCheckin: false,
    claimPageUrl: 'https://office-console.xiaohuanxiong.com/points',
    // 统一模型模式下的卡片标题（去掉「体验版」后缀）。
    unifiedTitle: 'Raccoon',
    familySide: 'free',
    quotaExtraResources: ['automation.status'],
    permanentPackageNames: ['奖励积分'],
  },
}
