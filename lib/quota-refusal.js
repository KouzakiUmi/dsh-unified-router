// 只接受明确的耗尽语义。普通「权限不足」「上下文上限」「查询余额失败」不能冷却账号。
const exhausted = /(?:余额|积分|额度|点数)(?:已|已经)?(?:不足|不够|用完|用尽|耗尽|达到上限|超出上限)|\b(?:insufficient|not enough|out of)[ _-]+(?:credits?|balance|quota)\b|\b(?:credits?|balance|quota)[ _-]+(?:(?:has been|is|are)\s+)?(?:insufficient|exhausted|depleted|exceeded)\b/i

export function quotaExhaustedMessage(message) {
  if (typeof message !== 'string') return false
  const text = message.slice(0, 512)
  return !/(?:即将|尚未|并未|没有|并非)(?:用完|用尽|耗尽|不足|达到上限)|(?:即将|并非)(?:余额|积分|额度|点数)/.test(text) && exhausted.test(text)
}
