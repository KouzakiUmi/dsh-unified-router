export const loomy = managedChannel({
  id: 'loomy', title: 'Loomy', authMethods: ['browser', 'sms', 'credential'],
  credentialHint: 'Loomy 官网会话 Cookie（loomy_web_session 的值），或 {"website_session":"…"}',
  checkin: true,
  accountNotice: '每日积分需主动领取：账号行「管理」→「签到」（自动签到默认开启）。',
  accountLinks: [{ label: '签到与领取指引', href: 'https://loomy.xunfei.cn/docs/user-guide/credits#daily-check-in' }],
  extraCaps: { quotaAccount: { summaryMode: 'amount', poolMode: 'sumAmounts' }, routeCheck: true },
})
