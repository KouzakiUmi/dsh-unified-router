// 千问办公（QwenWork）个人版自管多账号渠道视图。
// 登录走浏览器设备码授权；无签到、无任务。日钱包余额不等于登录赠分权益。
export const qwenwork = managedChannel({
  id: 'qwenwork',
  title: '千问办公',
  authMethods: ['browser', 'credential'],
  credentialHint: '粘贴含 device_token / refresh_token 的 JSON 凭据（或直接粘贴 device token）',
  extraCaps: {
    quotaAccount: { summaryMode: 'amount', poolMode: 'sumAmounts', windowDetailsOnly: true },
    permanentPackageNames: ['长期积分'],
  },
})
