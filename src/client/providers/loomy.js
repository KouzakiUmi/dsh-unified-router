const loomyRouteLabels = Object.freeze({
  ready: ['路由正常 · 台账已核对', 'info'],
  'catalog-missing': ['目录缺少 DeepSeek V4.1 Flash', 'warn'],
  restricted: ['上游改路由或限制调用', 'warn'],
  exhausted: ['积分已用尽', 'warn'],
  'rate-limited': ['上游限流', 'warn'],
  expired: ['会话已过期', 'warn'],
  'missing-credential': ['未配置登录凭据', 'warn'],
  unknown: ['路由未核实', 'info'],
})

export const loomy = managedChannel({
  id: 'loomy', title: 'Loomy', authMethods: ['browser', 'credential'],
  credentialHint: 'Loomy 会话凭据 JSON，或 ref:LOOMY_ACCOUNT_…（推荐使用浏览器扫码 / 手机验证码登录）',
  accountLinks: [{ label: '签到与领取指引', href: 'https://loomy.xunfei.cn/docs/user-guide/credits#daily-check-in' }],
  extraCaps: {
    quotaAccount: { summaryMode: 'amount', poolMode: 'sumAmounts' },
    routeCheck: true,
    accountTags: account => {
      const observation = account.routeObservation
      return observation && loomyRouteLabels[observation.status] ? [loomyRouteLabels[observation.status]] : []
    },
  },
})
