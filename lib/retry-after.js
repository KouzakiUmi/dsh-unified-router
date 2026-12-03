// HTTP Retry-After → 毫秒。协议值与调用方自己的最短冷却/估算策略分开；
// 0 表示上游没有要求额外等待，undefined 表示未给出可用的时间。
export function parseRetryAfterMs(raw, now = Date.now()) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) return undefined
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const ms = Math.ceil(Number(value) * 1000)
    return Number.isSafeInteger(ms) ? ms : undefined
  }
  // 不让 Date.parse 把负数解释成年份。HTTP 日期为 GMT，旧 asctime 形态没有时区后缀。
  const asctime = /^[a-z]{3} [a-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/i.test(value)
  if (!asctime && !/^[a-z]{3,9}, (?:\d{2} [a-z]{3} \d{4}|\d{2}-[a-z]{3}-\d{2}) \d{2}:\d{2}:\d{2} GMT$/i.test(value)) return undefined
  const at = Date.parse(asctime ? `${value} GMT` : value)
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined
}
