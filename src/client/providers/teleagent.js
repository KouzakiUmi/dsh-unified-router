// TeleAgent 账号与模型。用本人账号直连云端，计费由服务端计量。
export const teleagent = managedChannel({
  id: 'teleagent',
  title: 'TeleAgent',
  authMethods: ['browser', 'local', 'credential'],
  accountNotice: '登录后到「渠道」开启「模型提供方」。积分由服务端按次计量，先扣活动积分池。',
  accountSetup: '还没有账号。点「浏览器登录」，在转接画面中完成官方登录；本机装过 TeleAgent 客户端也可以直接「导入本机登录」。',
  extraCaps: {
    modelNotice: '预置模型（智能 / 旗舰 / 极速）按倍率计分；尝鲜模型按各自倍率，限时免费条目以上游标记为准。',
    loginFailure: '登录未完成。请点「浏览器登录」重试，或在转接画面中完成验证。',
  },
  accountLinks: [
    { label: '打开 TeleAgent 官网', href: 'https://www.teleai.com.cn/product/teleagent' },
    { label: '积分与套餐', href: 'https://agent.teleai.com.cn/meter/super-agent/user/portal/companyStore/userCenter' },
  ],
})
