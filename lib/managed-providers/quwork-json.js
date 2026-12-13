// 登录、钱包和目录都禁止跨站跳转，并限制实际读取量（含没有 Content-Length 的响应）。
const MAX_BYTES = 512 * 1024
const unavailable = () => new Error('QuWork 响应不可用')

export async function readQuWorkJson(response, url, signal, { readClientError = false } = {}) {
  const clientError = readClientError && response?.status >= 400 && response.status < 500
  if ((!clientError && response?.status !== 200) || response.redirected || (response.url && response.url !== url) ||
      Number(response.headers.get('content-length')) > MAX_BYTES || !response.body) {
    void response?.body?.cancel().catch(() => {})
    throw unavailable()
  }
  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  const chunks = []
  let size = 0
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    for (;;) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > MAX_BYTES) throw unavailable()
      if (value.byteLength) chunks.push(value)
    }
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
}
