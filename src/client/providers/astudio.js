export const astudio = managedChannel({
  id: 'astudio',
  title: 'AStudio',
  authMethods: ['local', 'browser', 'credential'],
  credentialHint: '粘贴 modelBearerToken（JWT）、astron-session.json 内容，或仅 ssoSessionId（自动换取推理 Token）',
  checkin: true,
  claimRewards: true,
  extraCaps: {
    // AStudio 的窗口没有可算的百分比：上游只给剩余量与一段展示文本，
    // 强行算 fraction 会画出错误的进度条，所以不画、不占主位、也不显示重置时刻。
    quotaWindow: { noFraction: true, resetKind: 'none' },
    // 该渠道的额度以「窗口列表」本身就是积分包（没有独立的 packages 数组）。
    quotaAccount: { windowsAsCredits: true, summaryMode: 'amount', poolMode: 'sumAmounts' },
  },
})
