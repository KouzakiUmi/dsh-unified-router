import { TraeAuth } from '../../../vendor/channel-pack/src/trae-auth.js'
import { TRAE, TRAE_SUBSCRIPTION_ONLY_MODELS } from '../../../vendor/channel-pack/src/trae-product.js'
import { isKnownTraeFree } from '../../../vendor/channel-pack/src/trae-credits.js'
import { registerTraeLlm } from '../../../vendor/channel-pack/src/trae-adapter.js'
import { isTraeExpired, isTraeRefreshable, traeNeedsRelogin, type TraeCredential } from '../../../vendor/channel-pack/src/trae.js'
import type { ProviderContext } from './context.js'
import { pooledCredentials } from './pool-credentials.js'

export function mountTrae(context: ProviderContext, isMaxModeEnabled?: () => boolean) {
  const { ctx, pool, readImage } = context
  const trae = new TraeAuth(ctx)
  pool.setInferenceEligibility(TRAE.id, (stored, model) => {
    const credential = stored as TraeCredential
    if (typeof credential.access_token !== 'string' || traeNeedsRelogin(credential, TRAE.ideVersion)) return false
    if (isTraeExpired(credential) ? !isTraeRefreshable(credential) : !credential.access_token) return false
    return !TRAE_SUBSCRIPTION_ONLY_MODELS.has(model) || !isKnownTraeFree(credential.uid)
  })
  const traeAdapter = registerTraeLlm(ctx, {
    ...pooledCredentials<TraeCredential>(context, TRAE, trae),
    catalogFile: context.catalogFile(TRAE.id),
    fetchRemoteModels: force => trae.fetchModels(pool, force),
    // 图片字节桥接：TRAE 上游支持图片（模态按模型判定），这里只负责读字节。
    readImage,
    accountPool: pool,
    product: TRAE,
    ...(isMaxModeEnabled ? { isMaxModeEnabled } : {}),
    // 首发由账号池排序；仅可重放的未分类错误才走余额兜底。
    ...(context.lowBalanceAccount ? { lowBalanceAccount: context.lowBalanceAccount } : {}),
  })
  pool.setFreeInferenceCheck(TRAE.id, id => traeAdapter.isFreeInference(id))

  return { auth: trae, adapters: { [TRAE.id]: traeAdapter }, maintain: () => trae.refreshAll(pool) }
}
