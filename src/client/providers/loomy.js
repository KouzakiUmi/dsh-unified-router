// 这是指定目标的当次探测，不是整条账号路由的健康检查。相同型号只展示一次，
// 且「台账」和「模型自报」严格分开；自报字段经公开投影只保留约定的固定名字。
const LOOMY_ROUTE_LABELS = Object.freeze({
  ready: ['本次未检出 Spark-X2.6-low', 'info'], restricted: ['本次检出降级', 'warn'],
  unknown: ['本次未核实', 'info'], forbidden: ['请求被拒', 'warn'],
  'catalog-missing': ['目录无 1017，未探测', 'warn'], 'missing-credential': ['缺少凭据，未探测', 'warn'],
  exhausted: ['积分已用尽', 'warn'], 'rate-limited': ['上游限流', 'warn'], expired: ['会话已过期', 'warn'],
})
const LOOMY_ROUTE_DETAILS = Object.freeze({
  'probe-timeout': '探测超时', 'catalog-unavailable': '目录未能读取', 'ledger-not-ready': '台账尚无本次记录',
  'ledger-unavailable': '台账未能读取', 'ledger-forbidden': '台账拒绝访问', 'ledger-rate-limited': '台账查询限流',
  'ledger-payment-required': '台账查询受限', 'ledger-cookie-invalid': '台账会话已失效', 'ledger-unverified': '台账未给出可核实型号',
})

const loomyRouteDiagnostics = {
  project: projectLoomyRouteObservation,
  // 旧缓存的 ready/restricted 没有可鉴别的请求型号/来源，不能沿用成这次的结论。
  current: route => acceptsLoomyRouteObservation(route) ? currentLoomyRouteObservation(route) : undefined,
  // 旧证据还在有效期时可主动重测；未测的新账号和一般的 unknown 不因此加入批次。
  needsRecheck: route => route?.status === 'unknown' && route.reason === 'previous-detection',
  view(route, state, id) {
    const requested = route.requestedModel
    const served = ['ready', 'restricted'].includes(route.status) ? route.servedModel : undefined
    const details = []
    if (requested && served && requested.toLowerCase() === served.toLowerCase()) {
      details.push(`请求与台账同为 ${served}`)
    } else {
      if (requested) details.push(`请求 ${requested}`)
      if (route.reportedModel === 'Other') details.push('回答未出现星火身份特征')
      else if (route.reportedModel) details.push(`模型自报 ${route.reportedModel}`)
      else if (served) details.push(`台账型号 ${served}`)
    }
    if (route.status === 'unknown' && LOOMY_ROUTE_DETAILS[route.reason]) details.push(LOOMY_ROUTE_DETAILS[route.reason])
    if (route.status !== 'restricted' && route.avoidanceUntil > Date.now()) {
      details.push(automationEffective(state, id, 'avoidRestrictedRoutes') === true ? '此前检出降级，仍暂避' : '此前检出降级')
    }
    const tag = route.reason === 'previous-detection' ? ['待重测', 'info'] : LOOMY_ROUTE_LABELS[route.status]
    return { tag, note: details.length ? details.join(' · ') : undefined }
  },
  summary(results) {
    const detected = results.filter(status => status === 'restricted').length
    const notDetected = results.filter(status => status === 'ready').length
    return `已检查 ${results.length} 个账号，${notDetected} 个未检出目标降级，${detected} 个检出降级，${results.length - notDetected - detected} 个未核实`
  },
}

export const loomy = managedChannel({
  id: 'loomy', title: 'Loomy', authMethods: ['browser', 'sms', 'credential'],
  credentialHint: 'Loomy 官网会话 Cookie（loomy_web_session 的值），或 {"website_session":"…"}',
  checkin: true,
  accountNotice: '显示桌面端官网钱包。桌面领取后可计入手机已显示的同一笔每日积分，两端不重复相加。刷新额度只同步官网当天的已领回执，不会再次领取。若领取开始要求人机验证，建议在本插件停用该账号。',
  accountLinks: [{ label: '签到与领取指引', href: 'https://loomy.xunfei.cn/docs/user-guide/credits#daily-check-in' }],
  extraCaps: {
    quotaAccount: { summaryMode: 'amount', poolMode: 'sumAmounts' },
    quotaRefreshCheckin: true,
    accountUpdatedLabel: '额度更新',
    routeCheck: true,
    routeDiagnostics: loomyRouteDiagnostics,
    // 上游要求 GT4 人机验证时，账号行给出「去官网领取」：App 调起手机浏览器打开官网，
    // 用户在官网完成验证并领取（官网自带 GT4），插件不代做验证码；刷新额度读回已领状态。
    checkinHelpUrl: 'https://loomy.xunfei.cn/',
    checkinVerificationNotice: '官网领取已要求人机验证，建议在本插件停用该账号；领取请使用官网。',
  },
})
