// 全量枚举供契约验证及兼容入口使用；宿主只通过 load.js 加载目标渠道。
import { MANAGED_PROVIDER_IDS } from '../rpc.js'
import { loadManagedProvider } from './load.js'

export { MANAGED_PROVIDER_IDS }
export const MANAGED_PROVIDERS = Object.freeze(await Promise.all(MANAGED_PROVIDER_IDS.map(loadManagedProvider)))

export function managedProvider(id) {
  return MANAGED_PROVIDERS.find(spec => spec.id === id)
}
