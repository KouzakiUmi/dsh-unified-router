// 登录地址校验的唯一纯函数实现：宿主与客户端共用同一套回环/HTTPS/用户信息规则。
// 调用方保留自己的错误文案；浏览器打开器额外拒绝引号与换行。
export function parseLoginUrl(value, { expectedOrigin, browser = false, message = '登录地址无效' } = {}) {
  const invalid = () => { throw new Error(message) }
  if (typeof value !== 'string' || !value || value.length > 4096 || browser && /["\r\n]/.test(value)) invalid()
  let url
  try { url = new URL(value) } catch { invalid() }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) invalid()
  if (expectedOrigin && (url.origin !== expectedOrigin || url.hash)) invalid()
  return url.href
}
