// 同一笔登录奖励的 points 也会随历史账单返回，不能当成本次新增。
// done 包括点领取时上游告知已领；以前的 claimed 也可能由本地记录重放。
function raccoonRewardMessage(records, { querying, accountId }) {
  const title = '桌面端登录奖励'
  const limit = '每个账号限领一次'
  const single = accountId && records.length === 1
  const counts = new Map()
  for (const { outcome, repeated, verified } of records) {
    const kind = outcome?.kind
    const received = kind === 'claimed' || kind === 'done' || kind === 'already-claimed'
    let label = Object.hasOwn(AUTOMATION_OUTCOME_LABELS, kind) ? AUTOMATION_OUTCOME_LABELS[kind] : '待确认'
    if (querying) {
      if (received) label = '已领取'
      if (verified !== true) label += '（本地记录）'
    } else if (received && (kind !== 'claimed' || repeated === true)) {
      if (single) return `${title}已领过，本次未新增积分。${limit}。`
      label = '此前已领'
    } else if (kind === 'claimed' && repeated === false && outcome.claimed !== 0) {
      if (single) return `本次已领取${title}。${limit}。`
      label = '本次领取'
    }
    if (single) return `${title}：${label}。`
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const summary = Array.from(counts, ([label, count]) => `${count} 个账号${label}`).join('，')
  if (querying) return `${title}状态：${summary}。`
  const allPrior = counts.get('此前已领') === records.length
  return `${title}（${limit}）：${summary}${allPrior ? '，本次未新增积分' : ''}。`
}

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
    accountPlan: true, onboarding: true, rewardName: '一次性登录奖励', rewardMessage: raccoonRewardMessage,
    unifiedModels: capabilities.unifiedModels, dailyReward: false, autoCheckin: false,
    // 手机转接登录（能力来自规格表）：移动端 startLogin 据此走 relay 并镜像画面。
    relayLogin: capabilities.relayLogin === true,
    // 统一模型模式下的卡片标题（去掉「体验版」后缀）。
    unifiedTitle: familyTitle,
    familySide: 'free',
    quotaExtraResources: ['automation.status'],
    // 官方积分规则（2027-01-02）：加油包/充值积分永久有效；奖励积分自到账起 1 年内有效
    // （不是永久）。这里只声明确实永久的真实包名，避免把奖励积分算进「永久额度」。
    permanentPackageNames: ['充值积分'],
  },
})
