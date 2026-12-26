import { TraeAuth } from '../../../vendor/channel-pack/src/trae-auth.js'
import type { ProviderContext } from './context.js'

/**
 * TRAE 只挂载账号面：登录、续期与签到。
 *
 * 不注册模型提供方，也不登记媒体提供方。上游收紧了风控和验证步骤，本插件无法在合法的
 * 情况下同步官方客户端的实现，模型调用暂时不可用。
 */
export function mountTrae({ ctx, pool }: ProviderContext) {
  const trae = new TraeAuth(ctx)
  return {
    auth: trae,
    adapters: {},
    maintain: () => trae.refreshAll(pool),
  }
}
