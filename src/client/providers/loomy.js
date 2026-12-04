export const loomy = managedChannel({
  id: 'loomy', title: 'Loomy', authMethods: ['browser', 'sms', 'credential'],
  credentialHint: 'Loomy 官网会话 Cookie（loomy_web_session 的值），或 {"website_session":"…"}',
  checkin: true,
  accountNotice: '登录后即可选择模型；每日积分需要主动领取，在账号行点「签到」（默认开启自动签到）。需要安全验证时会提示你到官网完成。',
  accountLinks: [{ label: '签到与领取指引', href: 'https://loomy.xunfei.cn/docs/user-guide/credits#daily-check-in' }],
  extraCaps: { quotaAccount: { summaryMode: 'amount', poolMode: 'sumAmounts' }, routeCheck: true },
})
