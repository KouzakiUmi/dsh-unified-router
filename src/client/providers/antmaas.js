export const antmaas = apiKeyChannel({
  id: 'antmaas',
  title: '蚂蚁数科 Token Plan',
  host: 'maas.antdigital.com',
  // 官方 FAQ 明确了最容易踩的坑：通用 `sk-xxxxx` Key 会被上游识别为按量付费请求，
  // 抵扣不了套餐额度还会照常出账单。所以这里必须提示用 Token Plan 页面的套餐专属 Key。
  keyGuide: '请粘贴控制台「管理 → Token Plan」页面获取的套餐专属 Key。不要填通用 sk- 开头的按量 Key：那会被上游按按量计费，套餐额度不抵扣且照常出账单。',
  consoleMeta: '用于读取控制台 Token Plan 的 Credit 余额、各套餐用量与到期时间',
  // 蚂蚁的官方登录是支付宝扫码：保留专属按钮与等待文案（共享层默认是通用措辞）。
  consoleRelayLabel: '扫码登录',
  consoleRelayMeta: '用支付宝扫描画面中的官方二维码完成登录，二维码太小可点「放大」，验证后自动保存。',
  consoleFormHint: '粘贴 maas.antdigital.com 控制台的 Cookie 或 cURL',
  consoleFormGuide: '登录 maas.antdigital.com 控制台后，复制任意控制台请求的 Cookie（需含 ALIPAYJSESSIONID 与 authorization），或整段 cURL 粘贴。',
})
