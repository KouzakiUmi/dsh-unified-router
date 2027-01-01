export const unisound = apiKeyChannel({
  id: 'unisound',
  host: 'maas-api.unisound.com',
  // 只读 U Plan 订阅接口（5 小时 / 每周积分与赠送额度）；按量余额走另一接口，
  // 当前入口不读取（官方文档：云知声只保留 U Plan 入口，不读取按量额度）。
  consoleMeta: '用于读取控制台额度（U Plan 积分与赠送额度）',
  consoleFormHint: '粘贴 maas.unisound.com 的 Cookie（含 JSESSIONID）或 cURL',
  consoleFormGuide: '登录 maas.unisound.com 后，复制任意 /manager/ 请求的 Cookie 头或整段 cURL（需含 JSESSIONID）粘贴。',
})
