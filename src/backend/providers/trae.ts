import { TraeAuth } from '../../../vendor/channel-pack/src/trae-auth.js'
import { TRAE, TRAE_SUBSCRIPTION_ONLY_MODELS } from '../../../vendor/channel-pack/src/trae-product.js'
import { isKnownTraeFree } from '../../../vendor/channel-pack/src/trae-credits.js'
import { registerTraeLlm } from '../../../vendor/channel-pack/src/trae-adapter.js'
import { isTraeExpired, isTraeRefreshable, traeNeedsRelogin, type TraeCredential } from '../../../vendor/channel-pack/src/trae.js'
import { downloadMediaBytes } from '../../../lib/media-download.js'
import { createTraeImageProvider } from '../../../lib/media-providers/trae.js'
import type { PackMedia, ProviderContext } from './context.js'
import { pooledCredentials } from './pool-credentials.js'
import { createTraeMediaSender } from './trae-media.js'

/**
 * 登记 TRAE 的账号绑定图像提供方（文生图）。
 *
 * 只有宿主注入了 `media.registerImageProvider` 才登记；登记失败只记警告，绝不影响推理、
 * 登录与续期。条目是否可用由宿主的 `isMediaEnabled('image')` 决定——渠道的媒体能力位在真实
 * 探针之前保持关闭，所以条目会「已登记但不可用」：可用性判定不会去读凭据，也不会出站。
 *
 * 媒体请求走独立的固定账号发送器（见 `trae-media.ts`），不复用推理的重发 / 换号路径。
 */
function mountTraeMedia(context: ProviderContext, trae: TraeAuth, media: PackMedia | undefined): (() => void) | undefined {
  if (typeof media?.registerImageProvider !== 'function') return undefined
  let sender: ReturnType<typeof createTraeMediaSender> | undefined
  try {
    sender = createTraeMediaSender(context, trae, media.fetchImpl ? { fetchImpl: media.fetchImpl } : {})
    const entry = createTraeImageProvider({
      sender,
      download: downloadMediaBytes,
      title: TRAE.displayName,
      isEnabled: () => media.isMediaEnabled?.('image') === true,
    })
    const release = media.registerImageProvider(entry)
    let released = false
    return () => {
      if (released) return
      released = true
      // 先让发送器停摆：即使宿主侧的注销函数缺席，残留条目也绑不到账号、发不出请求。
      sender?.close()
      if (typeof release === 'function') release()
    }
  } catch {
    context.ctx.logger?.warn?.('[unified-router] TRAE 图像媒体登记失败，图片生成不可用；聊天、登录与续期不受影响。')
    sender?.close()
    return undefined
  }
}

export function mountTrae(
  context: ProviderContext,
  isMaxModeEnabled?: () => boolean,
  media?: PackMedia,
  gatewaySignature?: () => { enabled: boolean; helios: string; medusa: string },
) {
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
    ...(gatewaySignature ? { gatewaySignature } : {}),
    // 首发由账号池排序；仅可重放的未分类错误才走余额兜底。
    ...(context.lowBalanceAccount ? { lowBalanceAccount: context.lowBalanceAccount } : {}),
  })
  pool.setFreeInferenceCheck(TRAE.id, id => traeAdapter.isFreeInference(id))
  const disposeMedia = mountTraeMedia(context, trae, media)

  return {
    auth: trae,
    adapters: { [TRAE.id]: traeAdapter },
    maintain: () => trae.refreshAll(pool),
    // 没有注入媒体接口时不带这个键：返回形状与从前一致。
    ...(disposeMedia ? { dispose: disposeMedia } : {}),
  }
}
