// 仅展示当前账号已核实的官方设置。打开说明链接不等于确认协议或修改偏好。
function teleAgentAccountTags({ enabled, signedIn, source, error, serviceInfo }) {
  if (enabled === false) return []
  if (error === 'auth_expired' || error === 'credential_error') {
    return [[source === 'browser' ? '请重新登录' : '请重新导入', 'warn']]
  }
  if (error === 'upstream_error' || error === 'auth_error') return [['请刷新额度', 'warn']]
  if (!signedIn || !serviceInfo) return []

  const { concurrency, billing, improvement, pending, suspended, unavailable } = serviceInfo
  const failed = new Set(Array.isArray(unavailable) ? unavailable : [])
  const tags = []
  if (!failed.has('agreements') && Array.isArray(pending)) {
    const items = [
      pending.includes('privacy_notice') && '隐私告知',
      pending.includes('safety_compliance') && '安全合规',
      pending.includes('internal_specification') && '内部规范',
    ].filter(Boolean)
    if (items.length) tags.push([`官方待确认 · ${items.join('、')}`, 'warn'])
  }
  if (!failed.has('benefits') && suspended === true) tags.push(['套餐已暂停', 'warn'])
  if (!failed.has('settings') && billing === 'token') tags.push(['Token 计量 · 请核对官方用量', 'warn'])
  const limits = []
  if (!failed.has('settings') && billing === 'metering') limits.push('服务端计量')
  if (concurrency === null) limits.push('并发不限')
  else if (Number.isSafeInteger(concurrency) && concurrency >= 0) limits.push(`并发上限 ${concurrency}`)
  if (limits.length) tags.push([limits.join(' · '), concurrency === 0 ? 'warn' : 'info'])
  if (!failed.has('settings') && typeof improvement === 'boolean') {
    tags.push([improvement ? '体验改进已开启' : '体验改进已关闭'])
  }
  const missing = [
    failed.has('settings') && '设置',
    failed.has('agreements') && '协议',
    failed.has('benefits') && '权益',
    failed.has('overview') && '用量',
  ].filter(Boolean)
  if (missing.length) tags.push([`${missing.join('、')}读取失败 · 请刷新额度`, 'warn'])
  return tags
}

export const teleagent = managedChannel({
  id: 'teleagent',
  title: 'TeleAgent',
  authMethods: ['browser', 'local', 'credential'],
  accountSetup: '还没有 TeleAgent 账号。',
  extraCaps: {
    managedServiceFields,
    accountTags: teleAgentAccountTags,
    accountGroups(account) {
      const daily = account.serviceInfo?.daily
      if (!daily || account.error || !account.signedIn || !account.enabled) return []
      const items = [['积分消耗', daily.pointsUsed], ['任务数', daily.taskCount], ['调用次数', daily.callCount]]
        .filter(([, count]) => Number.isFinite(count))
        .map(([label, value]) => ({ label, value: displayNumber(value), notes: [] }))
      return items.length ? [{ title: `用量统计 · ${daily.date}`, items }] : []
    },
    loginFailure: 'TeleAgent 登录未完成，请重试。',
  },
  accountLinks: [
    { label: 'TeleAgent 官网', href: 'https://ta.teleai.com.cn/' },
    { label: '用量统计说明', href: 'https://www.teleai.com.cn/doc/0g6CvayhYhI5z96Z2pEY/F0ujBRcc8ZfWPpDECE5c' },
    { label: '订阅协议', href: 'https://www.teleai.com.cn/doc/x1TEk3vNCKaLyQXZw5nE/fVes3FOag3Sd1WzOtp1U' },
    { label: '用户协议', href: 'https://www.teleai.com.cn/doc/anoPahFngfdaAo7m4DGp/ylLY5ekif2kWnq76SP4I' },
    { label: '隐私政策', href: 'https://www.teleai.com.cn/doc/CVBJlzi8K6ITl5yT6LX4/msS5Cr2N0qrRc3SIxZmA' },
  ],
})
