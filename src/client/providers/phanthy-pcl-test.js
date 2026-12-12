export const phanthyPclTest = managedChannel({
  id: 'phanthy-pcl-test',
  title: 'PCL 离线测试',
  authMethods: ['browser'],
  accountNotice: 'Phanthy 单账号演练，积分和用量均为样例。',
  accountSetup: '尚未载入测试账号',
  extraCaps: {
    singleAccount: true,
    loginLabel: '载入测试账号',
    reloginLabel: '重新载入测试账号',
    loginProgress: '正在模拟本地授权…',
    sourceLabel: '离线样例',
    modelNotice: '仅返回离线测试消息。Phanthy 上游权限和实际扣费尚未验证。',
    emptyModelNotice: '在「账号与额度」载入测试账号，再到「渠道」开启模型提供方。已开启时点「刷新目录」。',
  },
})
