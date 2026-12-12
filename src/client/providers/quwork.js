// 只展示当前账号可用且产品配置仍启用的模型。这个渠道没有内置兜底目录。
function quWorkEmptyCatalog({ accounts, modelSource }) {
  if (!accounts.length) return '添加 QuWork 账号后可读取模型目录。'
  const active = accounts.filter(account => account.enabled !== false)
  if (!active.length) return '所有账号已停用。启用账号后刷新目录。'
  if (!active.some(account => account.signedIn)) return '账号授权已失效。重新登录后刷新目录。'
  return modelSource === 'remote' ? '当前账号没有可用的 QuWork 模型。' : '未能读取 QuWork 模型目录，请重试。'
}

export const quwork = managedChannel({
  id: 'quwork',
  title: 'QuWork',
  authMethods: ['sms'],
  checkin: true,
  accountSetup: '还没有 QuWork 账号。使用短信登录添加账号。',
  extraCaps: {
    // 限时、永久和订阅积分可能重叠。只有账户总积分可在账号间相加。
    quotaAccount: { summaryMode: 'amount', poolMode: 'sumAmounts', windowDetailsOnly: true },
    emptyCatalog: quWorkEmptyCatalog,
    websiteSms: {
      notice: '这是非官方接入，仅限本人获授权账号。UR 将向 QuWork 登录服务（llm.rrzu.com）提交手机号、验证码和本次安装生成的标识。跨端验证码可能无法使用，未注册的手机号可能自动创建账号。',
      url: 'https://quwork.cn/',
      terms: 'https://quwork.cn/terms',
      privacy: 'https://quwork.cn/privacy',
    },
    checkinActionNote: '请先前往 QuWork 官网完成微信确认。',
    checkinVerificationNotice: '领取每日积分需要微信确认。请前往 QuWork 官网完成确认后领取。',
    checkinHelpUrl: 'https://quwork.cn/',
  },
})
