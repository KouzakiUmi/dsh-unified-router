// API Key 渠道规格汇总出口（实现已拆分为 lib/apikey-providers/*.js）。
// 保留完整具名导出以兼容宿主、工具与既有测试。
import { agnes } from './apikey-providers/agnes.js'
import { unisound } from './apikey-providers/unisound.js'
import { qianfan, qianfanApi } from './apikey-providers/qianfan.js'
import { bailian, bailianApi } from './apikey-providers/bailian.js'
import { stepfun, stepfunApi } from './apikey-providers/stepfun.js'
import { bailu } from './apikey-providers/bailu.js'
import { teleai } from './apikey-providers/teleai.js'
import { antmaas } from './apikey-providers/antmaas.js'
export { parseAliyunAccessKey, signAliyunAcs3, bailianWorkspaceConnection } from './apikey-providers/bailian-acs3.js'
export { loadApikeyProvider } from './apikey-providers/load.js'

export const APIKEY_PROVIDERS = Object.freeze({
  agnes, unisound, qianfan, bailian, stepfun, 'stepfun-api': stepfunApi, 'qianfan-api': qianfanApi, 'bailian-api': bailianApi, bailu, teleai,
  antmaas,
})
export const APIKEY_PROVIDER_IDS = Object.freeze(Object.keys(APIKEY_PROVIDERS))

export function apikeyProvider(id) {
  return Object.hasOwn(APIKEY_PROVIDERS, id) ? APIKEY_PROVIDERS[id] : undefined
}
