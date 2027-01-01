// MiniMax Code（国内版）自管渠道：鉴权与模型调用对齐官方 `mcode` 0.8.2，但由插件原生实现，
// 不再要求本机安装 CLI、不起子进程。开放平台 / Token Plan 按量 Key 不能替代 Code 账号积分。
import { sanitizeMiniMaxCredential } from './minimax-code-auth.js'
import { minimaxCodeCheckin, minimaxCodeCheckinStatus } from './minimax-code-checkin.js'
import { loginMiniMaxCode } from './minimax-code-login.js'
import { fetchModels, isKnownModelWindow } from './minimax-code-models.js'
import { MINIMAX_LLM_BASE_URL, createMiniMaxTransport, miniMaxQuotaRefusals, miniMaxModelRefusals } from './minimax-code-transport.js'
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
  lockModelSelection: true, isKnownModelWindow, enforceCatalogLimits: true,
  // 账号积分是辅助信息，不拿旧快照的积分或百分比套用 50 分阈值。
  balanceForModel: () => null,
  quotaStateForModel(account, model, now) {
    if (!model?.id) return null
    const { windows, partial, credits } = miniMaxQuotaView(account, model.id, now)
    if (windows.some(w => w.remaining === 0)) {
      const applicable = model.id === 'MiniMax-M3.1-Flash'
        ? [credits.free, credits.purchased]
        : [credits.purchased]
      // 套餐窗口用尽后，上游会继续扣除当前模型适用的赠送/已购积分。
      // 只有适用积分明确为 0 或未知时才判空；辅助总积分不参与。
      if (applicable.some(value => typeof value === 'number' && value > 0)) return 'ready'
      return 'empty'
    }
    return windows.length && !partial ? 'ready' : null
  },
  // 额度耗尽拒单由传输层转成带 retry-after 的 429 并打内部标记：账号级冷却并换号。
  // 普通 429 按 2026-12-24 共享重试设计只冷却当前账号×模型并换号；模型 1008 拒单同样只冷却当前账号×模型。
  retryRateLimited: true, retryModelCall: false,
  rateLimitScope: response => (miniMaxQuotaRefusals.has(response) ? 'account' : miniMaxModelRefusals.has(response) ? 'account-model' : 'provider'),
  sanitizeCredential: sanitizeMiniMaxCredential, loginWithBrowser: loginMiniMaxCode,
  checkin: minimaxCodeCheckin, checkinStatus: minimaxCodeCheckinStatus,
  // 积分、套餐档位与 5 小时 / 每周窗口（对照官方 /status、/usage）。
  fetchUsage: fetchMiniMaxUsage,
})
export default minimaxCodeSpec
