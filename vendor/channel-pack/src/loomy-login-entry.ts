// 自管渠道 Loomy 登录桥：从 vendor 历史实现导出微信扫码 + 短信验证码登录能力。
// 本入口仅供构建（scripts/build.mjs）打包为 lib/managed-providers/loomy-login.js，
// 供 `lib/managed-providers/loomy.js` 调用；账号池后端不引用。
export { startLoomyWechatLoginFlow, LOOMY_WECHAT_LOGIN_TIMEOUT_MS } from './loomy-wechat-login.js'
export { LOOMY } from './loomy-product.js'
export {
  LOOMY_CLIENT_BODY_COMMENT,
  LOOMY_CLIENT_USER_AGENT,
  LOOMY_CLIENT_VERSION,
  LOOMY_REQUEST_TIMEOUT_MS,
  loomyBusinessHeaders,
  loomyChatHeaders,
  newTraceparent,
  sessionAffinity,
} from './loomy.js'
export { LOOMY_SESSION_TTL_SECONDS, sendLoomySmsCode, loginLoomyBySmsCode } from './loomy-oauth.js'
