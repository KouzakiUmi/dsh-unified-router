import type { Context } from '@deepseek-ai/cordis'
import type { AccountPool } from '../../../vendor/channel-pack/src/account-pool.js'
import type { ProviderAccountEntry } from '../../../vendor/channel-pack/src/types.js'
import type { ImageRequestTarget } from '../../../vendor/channel-pack/src/image-budget.js'

export type ReadImageFn = (attachment: unknown) => Promise<{ data: Uint8Array; mediaType: string }>
export type ReadImageRequestFn = (
  attachment: unknown,
  target: ImageRequestTarget,
) => Promise<{ data: Uint8Array; mediaType: string } | undefined>

/**
 * 账号池渠道的媒体注册接口：由宿主注入，可选。缺席时各挂载函数的行为与从前完全一致。
 *
 * ⚠️ `lib/backend.js` 是 esbuild 的独立 bundle，bundle 内**不能 import 注册表**：
 * image-registry / media-registry 是模块级单例，内联进 bundle 后与宿主侧不是同一份 Map，
 * 注册进去的条目宿主永远看不到。注册一律经这里的回调交给宿主侧的实例。
 */
export interface PackMedia {
  /** 登记一个账号绑定的图像提供方（执行钩子条目）；返回幂等的注销函数。 */
  registerImageProvider?: (entry: {
    id: string
    title: string
    image: {
      models: readonly string[]
      sizes: readonly string[]
      ratios: readonly string[]
      execute: (...args: any[]) => unknown
    }
    resolveContext: () => Promise<{ id: string } | null>
    isEnabled: () => boolean
  }) => unknown
  /** 某模态的媒体生成当前是否启用（全局开关与渠道能力位共同决定）；缺省按未启用处理。 */
  isMediaEnabled?: (modality: 'image' | 'audio' | 'video') => boolean
  /** 媒体请求使用的 fetch（测试注入）；缺省为全局 fetch。 */
  fetchImpl?: typeof fetch
}

/** 网页提供方注册接口；与媒体同理，必须回调到宿主侧注册表实例。 */
export interface PackWeb {
  isEnabled?: (provider: string, capability: 'search' | 'fetch') => boolean
  registerProviders?: (entries: readonly unknown[]) => void
  fetchImpl?: typeof fetch
}

export interface ProviderContext {
  ctx: Context
  pool: AccountPool
  noteQuotaAccount?: (provider: string, accountId: string, model?: string) => void
  /** 首发和失败兜底只读宿主已采集快照，未知既不算低，也不算足。 */
  lowBalanceAccount?: (provider: string, accountId: string) => boolean
  hasSufficientBalance?: (provider: string, accountId: string) => boolean
  catalogFile(provider: string): string | undefined
  readImage: ReadImageFn
  readImageRequest: ReadImageRequestFn
  accountForRefresh(provider: string, id?: string): Promise<{ entry: ProviderAccountEntry } | null | undefined>
  throwIfAllAccountsRateLimited(
    product: { id: string; displayName: string },
    modelId?: string,
    entries?: readonly Pick<ProviderAccountEntry, 'enabled' | 'modelRateLimits' | 'accountRateLimitResetAtMs'>[],
  ): void
  /** 宿主注入的媒体注册接口；缺席表示本实例不提供账号绑定的媒体能力。 */
  media?: PackMedia
  /** 宿主注入的网页提供方接口；缺席时不登记渠道网页能力。 */
  web?: PackWeb
}
