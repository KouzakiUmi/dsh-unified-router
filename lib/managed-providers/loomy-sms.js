// Loomy 官方 Workspace 短信登录：挑战 → 官方人机验证页 → 状态轮询 → 短信码。
// 只复现官方客户端协议，不读取桌面登录态、不伪造验证结果、不绕过风控。
import { setTimeout as delay } from 'node:timers/promises'

const PHONE_PATTERN = /^1[3-9]\d{9}$/
const CODE_PATTERN = /^\d{6}$/
const MESSAGE_ID_PATTERN = /^[\x21-\x7e]{1,256}$/
const CHALLENGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/
const TOKEN_PATTERN = /^[\x21-\x7e]{1,1024}$/
const VERIFICATION_PATH = '/api/workspace/auth/sms-verification'

const failure = (message, code, status) => Object.assign(new Error(message), { code, status })
const invalid = () => failure('Loomy 短信验证响应无效，请重试', 'SMS_VERIFICATION_INVALID')
const expired = () => failure('人机验证已过期，请重新获取验证码', 'SMS_VERIFICATION_EXPIRED')
const cancelled = () => failure('已取消人机验证', 'SMS_VERIFICATION_CANCELLED')
const unavailable = () => failure('人机验证暂不可用，请稍后重试', 'SMS_VERIFICATION_UNAVAILABLE', 503)
const isDeadline = value => Number.isSafeInteger(value) && value > 0

export function normalizeLoomyPhone(value) {
  const phone = String(value ?? '').replace(/\D/g, '').slice(0, 11)
  if (!PHONE_PATTERN.test(phone)) throw failure('请输入正确的手机号', 'SMS_PHONE_INVALID', 400)
  return phone
}

export function normalizeLoomySmsCode(value) {
  const code = String(value ?? '').replace(/\D/g, '').slice(0, 6)
  if (!CODE_PATTERN.test(code)) throw failure('请输入 6 位短信验证码', 'SMS_CODE_INVALID', 400)
  return code
}

export function validLoomySmsMessageId(value) {
  return typeof value === 'string' && MESSAGE_ID_PATTERN.test(value)
}

/** 与官方 WorkspaceSmsVerification 同口径：只接受官网验证页及其原始 hash 参数。 */
export function resolveLoomySmsVerificationUrl(baseUrl, challenge) {
  const page = new URL(`${baseUrl}${VERIFICATION_PATH}`)
  if (page.protocol !== 'https:' || page.username || page.password) throw invalid()
  const { challengeId, claimToken, verificationUrl } = challenge ?? {}
  if (!CHALLENGE_ID_PATTERN.test(challengeId ?? '') || !TOKEN_PATTERN.test(claimToken ?? '') || !isDeadline(challenge?.expiresAt)) throw invalid()
  if (typeof verificationUrl !== 'string' || verificationUrl.length > 4096 || /[\\\s\x00-\x1f\x7f]/.test(verificationUrl) || verificationUrl.startsWith('//')) throw invalid()
  let url
  try { url = new URL(verificationUrl, `${baseUrl}/`) } catch { throw invalid() }
  if (url.href.split('#')[0] !== page.href || url.username || url.password) throw invalid()
  const fragment = new URLSearchParams(url.hash.slice(1))
  const pageToken = fragment.get('pageToken')
  if (fragment.getAll('challengeId').length !== 1 || fragment.get('challengeId') !== challengeId ||
      fragment.getAll('pageToken').length !== 1 || !TOKEN_PATTERN.test(pageToken ?? '') ||
      pageToken === claimToken || challengeId === claimToken) throw invalid()
  page.hash = new URLSearchParams({ challengeId, pageToken }).toString()
  return page.href
}

function rejection(result) {
  if (result?.code === 'CAPTCHA_RESTART_REQUIRED') return failure('人机验证未通过，请重新获取验证码', 'CAPTCHA_RESTART_REQUIRED', 409)
  if (result?.code === 'SMS_VERIFICATION_UNAVAILABLE') return unavailable()
  if (result?.code === 'SMS_RATE_LIMITED') return failure('操作过于频繁，请稍后重试', 'SMS_RATE_LIMITED', 429)
  if (result?.code === 'SMS_VERIFICATION_EXPIRED' || result?.status === 'expired') return expired()
  if (result?.code === 'SMS_VERIFICATION_FAILED') return failure('人机验证失败，请重新获取验证码', 'SMS_VERIFICATION_FAILED')
  if (result?.status === 'cancelled' && !result.code) return cancelled()
  return failure('人机验证未通过，请重试', 'CAPTCHA_REJECTED')
}

/**
 * 发送官方短信验证码。验证页由用户完成，插件只轮询官方状态。
 * `request(path, body, { signal })` 返回 Workspace 的 data 字段。
 */
export async function beginLoomySms({
  request,
  baseUrl,
  phone,
  signal,
  onUrl,
  openBrowser,
  pollMs = 750,
  now = Date.now,
}) {
  const normalizedPhone = normalizeLoomyPhone(phone)
  const challenge = await request('/api/workspace/auth/sms-challenges', {
    phone: normalizedPhone,
    purpose: 'sms_login',
  }, { signal })
  const claim = {
    challengeId: challenge?.challengeId,
    claimToken: challenge?.claimToken,
    expiresAt: challenge?.expiresAt,
    verificationUrl: challenge?.verificationUrl,
  }
  const claimValid = CHALLENGE_ID_PATTERN.test(claim.challengeId ?? '') && TOKEN_PATTERN.test(claim.claimToken ?? '')
  let sent = false
  try {
    if (!claimValid || !isDeadline(claim.expiresAt)) throw invalid()
    const url = resolveLoomySmsVerificationUrl(baseUrl, claim)
    let deadline = Math.min(now() + 180_000, claim.expiresAt)
    onUrl?.(url)
    let opened = false
    for (;;) {
      signal?.throwIfAborted()
      if (now() >= deadline) throw expired()
      const status = await request(`/api/workspace/auth/sms-challenges/${encodeURIComponent(claim.challengeId)}/status`, {
        claimToken: claim.claimToken,
      }, { signal })
      signal?.throwIfAborted()
      // 官方先处理终态再校验 expiresAt：失败响应可能没有 expiresAt，不能误报「响应无效」。
      if (['failed', 'cancelled', 'expired'].includes(status?.status)) throw rejection(status)
      if (!isDeadline(status?.expiresAt)) throw invalid()
      deadline = Math.min(deadline, status.expiresAt)
      if (now() >= deadline) throw expired()
      if (status.status === 'verified') break
      if (!['pending', 'verifying'].includes(status.status)) throw invalid()
      if (!opened) {
        opened = true
        try { await openBrowser?.(url) } catch { /* 设置页仍展示同一官方链接 */ }
      }
      await delay(Math.max(1, pollMs), undefined, { signal })
    }
    let sendStarted = false
    try {
      sendStarted = true
      const message = await request('/api/workspace/auth/sms-code', {
        phone: normalizedPhone,
        challengeId: claim.challengeId,
        claimToken: claim.claimToken,
      }, { signal })
      signal?.throwIfAborted()
      if (!validLoomySmsMessageId(message?.messageId)) throw failure('发送验证码失败，请重试', 'SMS_SEND_FAILED')
      sent = true
      const expiresIn = Number.isFinite(message.expiresIn) && message.expiresIn > 0 ? Math.min(300, Math.floor(message.expiresIn)) : 300
      return { messageId: message.messageId, expiresIn }
    } catch (error) {
      // 有 HTTP 业务响应时保留原错误；网络中断/超时/坏回执意味着可能已发，不能断言未发送。
      if (sendStarted && !Number.isFinite(error?.status)) {
        throw failure('短信发送结果未确认，请稍后查看短信，不要立即重发', 'SMS_SEND_UNCERTAIN')
      }
      throw error
    }
  } finally {
    if (!sent && claimValid) {
      void request(`/api/workspace/auth/sms-challenges/${encodeURIComponent(claim.challengeId)}/cancel`, {
        claimToken: claim.claimToken,
      }, { signal: AbortSignal.timeout(3000) }).catch(() => {})
    }
  }
}
