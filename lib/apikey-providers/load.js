// API Key 渠道规格按需动态加载入口：避免冷启动时同时解析全部渠道实现。
export async function loadApikeyProvider(id) {
  switch (id) {
    case 'agnes': return (await import('./agnes.js')).agnes
    case 'unisound': return (await import('./unisound.js')).unisound
    case 'qianfan': return (await import('./qianfan.js')).qianfan
    case 'qianfan-api': return (await import('./qianfan.js')).qianfanApi
    case 'bailian': return (await import('./bailian.js')).bailian
    case 'bailian-api': return (await import('./bailian.js')).bailianApi
    case 'stepfun': return (await import('./stepfun.js')).stepfun
    case 'stepfun-api': return (await import('./stepfun.js')).stepfunApi
    case 'bailu': return (await import('./bailu.js')).bailu
    case 'teleai': return (await import('./teleai.js')).teleai
    case 'antmaas': return (await import('./antmaas.js')).antmaas
    default: return undefined
  }
}
