// MiniMax Code（国内版）自管渠道：鉴权与模型调用对齐官方 `mcode` 0.8.2，但由插件原生实现，
// 不再要求本机安装 CLI、不起子进程。开放平台 / Token Plan 按量 Key 不能替代 Code 账号积分。
import { sanitizeMiniMaxCredential } from './minimax-code-auth.js'
import { minimaxCodeCheckin, minimaxCodeCheckinStatus } from './minimax-code-checkin.js'
import { loginMiniMaxCode } from './minimax-code-login.js'
import { fetchModels, isKnownModelWindow } from './minimax-code-models.js'
import { MINIMAX_LLM_BASE_URL, createMiniMaxTransport, miniMaxQuotaRefusals } from './minimax-code-transport.js'
import { fetchMiniMaxUsage } from './minimax-code-usage.js'
import { miniMaxQuotaView } from '../channel-contract.js'

export const minimaxCodeSpec = Object.freeze({
  id: 'minimax-code', title: 'MiniMax Code', authMethods: ['browser'],
  // 目录是匿名的产品目录，不代表账号权益或付费来源。
  fallbackModels: [], publicCatalog: true, acceptEmptyCatalog: true, catalogCacheRevision: 'code-cn-v3-deepseek', fetchModels,
  protocol: 'anthropic-messages', baseUrl: MINIMAX_LLM_BASE_URL, createTransport: createMiniMaxTransport,
  // 思考深度走官方的 `output_config.effort`：让 pi-ai 按自适应思考发 effort 档位，
  // 而不是按预算发 `thinking.budget_tokens`（传输层再按官方删掉 `thinking`）。
  anthropicCompat: { forceAdaptiveThinking: true },
  lockModelSelection: true, isKnownModelWindow,
  // 账号积分是辅助信息，不拿旧快照的积分或百分比套用 50 分阈值。
  balanceForModel: () => null,
  quotaStateForModel(account, model, now) {
    if (!model?.id) return null
    const { windows, partial } = miniMaxQuotaView(account, model.id, now)
    if (windows.some(w => w.remaining === 0)) return 'empty'
    return windows.length && !partial ? 'ready' : null
  },
  // 额度耗尽拒单由传输层转成带 retry-after 的 429 并打内部标记（对齐 magpie
  // minimax）：按账号级冷却并换号；无额度信号的 429 是频率限制，provider 级、
  // 不换号（上游也可能自带 Retry-After，不能拿公开头当判据）。
  retryRateLimited: true, retryModelCall: false,
  rateLimitScope: response => (miniMaxQuotaRefusals.has(response) ? 'account' : 'provider'),
  sanitizeCredential: sanitizeMiniMaxCredential, loginWithBrowser: loginMiniMaxCode,
  checkin: minimaxCodeCheckin, checkinStatus: minimaxCodeCheckinStatus,
  // 积分、套餐档位与 5 小时 / 每周窗口（对照官方 /status、/usage）。
  fetchUsage: fetchMiniMaxUsage,
})
export default minimaxCodeSpec
