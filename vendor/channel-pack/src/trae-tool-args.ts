function isObjectJson(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch { return false }
}

// SOLO declares partial_arguments as the exact delta. The legacy arguments
// field can be a whole growing snapshot; never merge independent objects.
export function traeToolArgumentDelta(current: string, fn?: Record<string, unknown>): string | null {
  const partial = fn?.partial_arguments
  if (typeof partial === 'string' && partial !== '') {
    return isObjectJson(current) && partial.trim() !== '' ? null : partial
  }
  const value = fn?.arguments
  if (typeof value !== 'string' || value === '') return ''
  if (!current) return value
  if (isObjectJson(current)) return value === current || value.trim() === '' ? '' : null
  if (current.startsWith('{') && value.startsWith(current)) return value.slice(current.length)
  return value
}
