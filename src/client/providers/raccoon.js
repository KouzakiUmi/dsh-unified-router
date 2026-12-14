// 由客户端注册入口注入共享规格，不在声明模块求值时依赖拼接作用域。
export const raccoonSettings = ({ id, familyTitle, family, capabilities }) => ({
  id,
  title: familyTitle,
  pack: true,
  family,
  // 每日积分领取**不在插件内提供**（2026-12-13 用户决定）：上游把阿里云滑块与
  // 领取写死在同一个前端回调里，插件内无论直接调用还是转接画面都无法稳定通过，
  // 由用户在官方 App / 网页里自己领。因此：
  // - `dailyReward: false`：没有「一键领取每日额度」（登录奖励走 `onboarding.claim`）；
  // - `autoCheckin: false`：不参与自动签到调度（不写账本、不重放）。
  // `familySide` 声明本 provider 代表家族的哪一侧（账号按 plan 分流用）。
  caps: {
    accountPlan: true, onboarding: true, rewardLabel: '领登录奖励',
    unifiedModels: capabilities.unifiedModels, dailyReward: false, autoCheckin: false,
    // 手机转接登录（能力来自规格表）：移动端 startLogin 据此走 relay 并镜像画面。
    relayLogin: capabilities.relayLogin === true,
    // 统一模型模式下的卡片标题（去掉「体验版」后缀）。
    unifiedTitle: familyTitle,
    familySide: 'free',
    quotaExtraResources: ['automation.status'],
    permanentPackageNames: ['奖励积分'],
  },
})
