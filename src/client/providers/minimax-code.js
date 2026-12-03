// 国内 MiniMax Code 模型与账号。目录/上下文档位来自宿主，不接受开放平台按量 Key。
export const minimaxCode = managedChannel({
  id: 'minimax-code',
  title: 'MiniMax Code',
  authMethods: ['browser'],
  checkin: true,
  accountNotice: '登录后，在「渠道」开启「模型提供方」，即可在 DSH 会话中选择该账号可用的模型。每日签到请在账号行点「管理」→「签到」。签到积分与套餐额度分开；已到账的积分可用同一国内账号前往官方 Agent 查看和使用。',
  accountSetup: '还没有账号。请先在运行 DSH 的设备安装官方 mcode（@minimax-ai/code@0.8.2）及其支持的 Node.js，再点「浏览器登录」，在官方页面注册或登录国内账号。',
  extraCaps: {
    modelNotice: '免费账号的签到赠分可用于 M3.1-Flash，不适用于 M4。套餐额度：Go、Explore、Build 的 M3.1-Flash 受 5 小时和每周两个额度窗口限制，M4 只用周额度；Scale 两款都只用周额度。1M 上下文可能消耗更多额度。',
    loginFailure: '登录未完成。请确认运行 DSH 的设备已安装官方 mcode 0.8.2 和受支持的 Node.js，再点「浏览器登录」重新授权。',
  },
  accountLinks: [
    { label: '打开官方 Agent', href: 'https://agent.minimax.cn/' },
    { label: '签到与积分说明', href: 'https://code.minimax.cn/docs/code/account/usage' },
    { label: '套餐用量规则', href: 'https://platform.minimax.cn/docs/m-plan/usage-rules.md' },
  ],
})
