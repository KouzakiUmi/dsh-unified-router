// API Key 渠道网页提供方注册表：声明渠道 ID、协议族与凭据引用，
// 避免宿主装配层硬编码渠道清单，同时不静态导入体积较大的 apikey-providers.js。
import { createStepFunWebProvider } from './stepfun.js'
import { createQianfanWebProviders } from './qianfan.js'
import { channelSpec } from '../channel-specs.js'

export const API_WEB_PROVIDER_SPECS = Object.freeze([
  Object.freeze({ channelId: 'stepfun', kind: 'stepfun', credentialRef: 'UNIFIED_ROUTER_STEPFUN_API_KEY' }),
  Object.freeze({ channelId: 'stepfun-api', kind: 'stepfun', credentialRef: 'UNIFIED_ROUTER_STEPFUN_STANDARD_API_KEY' }),
  Object.freeze({ channelId: 'qianfan', kind: 'qianfan', credentialRef: 'UNIFIED_ROUTER_QIANFAN_API_KEY' }),
  Object.freeze({ channelId: 'qianfan-api', kind: 'qianfan', credentialRef: 'UNIFIED_ROUTER_QIANFAN_STANDARD_API_KEY' }),
])

export function createApiWebProviderEntries({ resolveKey, isEnabled, fetchImpl } = {}) {
  return API_WEB_PROVIDER_SPECS.flatMap(({ channelId, kind, credentialRef }) => {
    const channelTitle = channelSpec(channelId)?.title ?? channelId
    const common = {
      channelId,
      channelTitle,
      credentialRef,
      resolveKey,
      isEnabled,
      ...(fetchImpl ? { fetchImpl } : {}),
    }
    if (kind === 'stepfun') {
      return [{ channelId, capability: 'search', provider: createStepFunWebProvider({ ...common, title: `${channelTitle} Web Search` }) }]
    }
    const providers = createQianfanWebProviders({
      ...common,
      title: `${channelTitle} Web Search`,
      fetchTitle: `${channelTitle} Web Fetch`,
    })
    return [
      { channelId, capability: 'search', provider: providers.search },
      { channelId, capability: 'fetch', provider: providers.fetch },
    ]
  })
}
