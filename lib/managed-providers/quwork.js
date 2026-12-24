import { dayOf } from '../automation-journal.js'
import { loginQuWork, sanitizeQuWorkCredential } from './quwork-auth.js'
import { loginQuWorkWithRelay, quWorkRelayFrame, quWorkRelayInput } from './quwork-login.js'
import { quWorkQuotaRefusals } from './quwork-transport.js'
import { fetchQuWorkModels, QUWORK_BASE_URL, QUWORK_DEEPSEEK_COMPAT } from './quwork-models.js'
import { createQuWorkTransport } from './quwork-transport.js'
import { fetchQuWorkUsage, quWorkCheckin, quWorkCheckinStatus } from './quwork-usage.js'

export const quWorkSpec = Object.freeze({
  id: 'quwork', title: 'QuWork', authMethods: ['browser', 'sms'],
  loginWithSmsCode: loginQuWork, sanitizeCredential: sanitizeQuWorkCredential,
  // 转接登录：本人在真实浏览器画面里完成官网登录，插件只收割成功回执。
  loginWithBrowser: loginQuWorkWithRelay,
  relayFrame: quWorkRelayFrame, relayInput: quWorkRelayInput,
  fetchUsage: fetchQuWorkUsage, checkin: quWorkCheckin, checkinStatus: quWorkCheckinStatus,
  checkinBusinessDate: () => dayOf(Date.now()),
  pauseDisabledAccounts: true,
  fallbackModels: [], catalogUnion: true, acceptEmptyCatalog: true,
  fetchModels: fetchQuWorkModels,
  async fetchAccountCatalog(handle, options) {
    return { rows: await fetchQuWorkModels(handle, options), source: 'remote' }
  },
  // 没有逐账号目录时，即使旧会话仍保留该模型，也不得拿另一账号试发。
  catalogRouteKey: row => row && JSON.stringify([
    row.id, row.context, row.output, row.attachment, row.efforts, row.meta?.quworkDeepseek === true,
  ]),
  preserveDeclaredEffort: true,
  compatFor: row => row.meta?.quworkDeepseek ? QUWORK_DEEPSEEK_COMPAT : undefined,
  protocol: 'openai-completions', baseUrl: QUWORK_BASE_URL,
  lockModelSelection: true, enforceCatalogLimits: true, createTransport: createQuWorkTransport,
  // 普通 429 是 provider 级频控：只冷却当前账号×模型并换号（不锁整池）；
  // 正文明确额度耗尽的拒单转成账号级 429（冷却到日界）。
  retryRateLimited: true, retryModelCall: false,
  rateLimitScope: response => (quWorkQuotaRefusals.has(response) ? 'account' : 'provider'), retryServerErrors: true,
})
export default quWorkSpec
