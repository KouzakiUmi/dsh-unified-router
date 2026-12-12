// 只看错误对象中的明确拒绝信号。HTTP 403、空目录、普通文本回复都不是政策证据。
// 以下为兼容的语义匹配，不假设上游使用某个固定的数字错误码。
export function dataPolicyRequired(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value.choices)) return false
  const code = String(value.error?.code ?? value.code ?? '')
  if (/^(?:DATA_(?:USAGE_)?POLICY_(?:NOT_AGREED|CONSENT_REQUIRED|AGREEMENT_REQUIRED)|DATA_CONSENT_REQUIRED)$/i.test(code)) return true
  const message = value.error?.message ?? value.message ?? value.msg ?? value.error
  if (typeof message !== 'string') return false
  const text = message.slice(0, 512)
  if (/不需要同意|无需同意|不必同意|do not need to|not required/i.test(text)) return false
  return /(?:请先|请|需要|必须|尚未|未)(?:阅读并)?(?:勾选)?同意.{0,12}数据(?:使用|处理)?(?:政策|协议)|(?:must|need to|please) (?:first )?(?:agree to|accept) (?:the )?data (?:usage )?policy|(?:has|have) not (?:agreed to|accepted) (?:the )?data (?:usage )?policy|data (?:usage )?policy (?:agreement|consent) (?:is )?required/i.test(text)
}

export function dataPolicyMessage(entry) {
  const who = entry?.name ? `千问办公账号「${entry.name}」` : '千问办公当前账号'
  return entry?.dataPolicyAgreed === true
    ? `${who}已勾选同意，但服务端仍要求确认数据使用政策。请在官方客户端核对该账号的授权状态。`
    : `${who}未勾选同意数据使用政策，服务端拒绝了本次请求。可在「账号与额度」的「管理」中选择，或改用其他账号。`
}
