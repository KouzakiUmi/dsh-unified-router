// 国内 MiniMax Code 模型与账号。鉴权与模型调用对齐官方 mcode，由插件直接完成；不接受开放平台按量 Key。
export const minimaxCode = managedChannel({
  id: 'minimax-code',
  title: 'MiniMax Code',
  authMethods: ['browser'],
  checkin: true,
  accountNotice: '登录后到「渠道」开启「模型提供方」；每日签到在账号行「管理」→「签到」。',
  accountSetup: '还没有账号。点「浏览器登录」，在官方页面注册或登录国内账号并确认授权。',
  extraCaps: {
    modelNotice: '签到赠分只适用于 M3.1-Flash；Go / Explore / Build 的额度窗口为 5 小时 + 每周，Scale 仅每周。',
    loginFailure: '登录未完成。请点「浏览器登录」，在官方页面重新授权。',
  },
  accountLinks: [
    { label: '打开官方 Agent', href: 'https://agent.minimax.cn/' },
    { label: '签到与积分说明', href: 'https://code.minimax.cn/docs/code/account/usage' },
    { label: '套餐用量规则', href: 'https://platform.minimax.cn/docs/m-plan/usage-rules.md' },
  ],
})
