// 国内 MiniMax Code 模型与账号。鉴权与模型调用对齐官方 mcode，由插件直接完成；不接受开放平台按量 Key。
function miniMaxAccountQuota(account, model = '') {
  const view = miniMaxQuotaView(account, model)
  // 没选模型时并列窗口并注明作用域；切换模型后不列无关窗口。辅助积分只在详情出现。
  const details = view.windows.map(w => ({ label: w.name, value: w.display, fraction: w.remaining === null ? null : w.remaining / 100,
    primary: true, reset: w.resetsAt || '', note: model ? '' : w.models.join(' / ') }))
  for (const { value, label, note } of miniMaxCreditDetails(view.credits)) {
    details.push({ label, value: quotaValue(value, '积分'), note, fraction: null, primary: false })
  }
  if (view.expiresAt) details.push({ label: '套餐到期', value: displayTime(view.expiresAt), primary: false, fraction: null })
  return { summary: view.summary, details }
}

export const minimaxCode = managedChannel({
  id: 'minimax-code',
  title: 'MiniMax Code',
  authMethods: ['browser'],
  checkin: true,
  accountNotice: '登录后到「渠道」开启「模型提供方」；每日签到在账号行「签到」。',
  accountSetup: '还没有账号。点「浏览器登录」，在官方页面注册或登录国内账号并确认授权。',
  extraCaps: {
    accountQuotaView: miniMaxAccountQuota,
    modelNotice: '签到赠分只适用于 M3.1-Flash；Go / Explore / Build：M3.1-Flash 用 5 小时及每周额度，M4 与 DeepSeek-Flash 仅每周；Scale 仅每周。',
    loginFailure: '登录未完成。请点「浏览器登录」，在官方页面重新授权。',
  },
  accountLinks: [
    { label: '打开官方 Agent', href: 'https://agent.minimax.cn/' },
    { label: '签到与积分说明', href: 'https://code.minimax.cn/docs/code/account/usage' },
    { label: '套餐用量规则', href: 'https://platform.minimax.cn/docs/m-plan/usage-rules.md' },
  ],
})
