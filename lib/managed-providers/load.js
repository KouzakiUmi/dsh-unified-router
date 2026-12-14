import { MANAGED_PROVIDER_IDS } from '../rpc.js'

// 唯一可导入的名称来自已注册的渠道。延迟到该渠道实际使用时才解析它的登录和传输依赖。
export async function loadManagedProvider(id) {
  if (!MANAGED_PROVIDER_IDS.includes(id)) return undefined
  const { default: spec } = await import(`./${id}.js`)
  if (spec?.id !== id) throw new Error('自管渠道实现与注册标识不匹配')
  return spec
}
