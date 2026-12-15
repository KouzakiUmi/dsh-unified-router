// 媒体下载共享执行器：精确 host 白名单、禁止重定向、始终无凭据、流式字节限额、格式校验。
//
// 纪律（设计 §9.3 / 审查 P1-3）：
// - 下载 URL 先转绝对地址，再命中**精确** host 白名单（无子域名通配）；只接受 HTTPS。
// - fetch redirect:'error'（3xx 直接失败）、credentials:'omit'、不带任何 Authorization / Cookie。
// - 第一方鉴权文件接口与外部 URL 下载分离：本模块**只**做无凭据外部下载，不接受 headers 注入凭据。
// - 流式写入 attachments.saveFileStream，不整份读入内存；先校验文件头再提交。
// - 视频校验 MP4 ISO-BMFF 签名；音频按 provider 声明的 validate(bytes) 校验。
// - 规格外可信 host 由执行器统一读 UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS 追加（单一来源）。
import { sniffMediaType } from './media-input.js'

const TRUSTED_HOSTS_ENV = 'UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS'
const MAX_URL_LENGTH = 4096
const HEADER_BYTES = 64 * 1024
export const DEFAULT_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024

const normalizeHost = value => typeof value === 'string' ? value.trim().toLowerCase().replace(/\.$/, '') : ''

/** 合并规格白名单与环境追加的可信 host（去重、归一）。 */
export function resolveAllowedHosts(allowedHosts, env = process.env) {
  const extra = typeof env?.[TRUSTED_HOSTS_ENV] === 'string'
    ? env[TRUSTED_HOSTS_ENV].split(/[,\s]+/).map(normalizeHost).filter(Boolean) : []
  return new Set([...(Array.isArray(allowedHosts) ? allowedHosts.map(normalizeHost).filter(Boolean) : []), ...extra])
}

/** 校验下载 URL：HTTPS、无用户信息 / fragment、非默认端口拒绝、精确 host 命中白名单。 */
export function assertDownloadUrl(raw, hosts) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URL_LENGTH) throw new Error('下载地址无效')
  let url
  try { url = new URL(raw) } catch { throw new Error('下载地址无效') }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('下载地址必须是公网 HTTPS')
  if (url.port && url.port !== '443') throw new Error('下载地址端口不受信任')
  if (!hosts.has(normalizeHost(url.hostname))) throw new Error('下载来源不在受信任主机白名单内')
  return url.href
}

/** MP4 ISO-BMFF：偏移 4..8 为 'ftyp'，且首 box 长度合理。 */
export function isMp4(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return false
  if (Buffer.from(bytes.subarray(4, 8)).toString('ascii') !== 'ftyp') return false
  const size = Buffer.from(bytes.subarray(0, 4)).readUInt32BE(0)
  return size >= 8 && size <= bytes.length + 8
}

function validateHeader(prefix, validate) {
  if (validate === 'mp4') return isMp4(prefix) ? 'video/mp4' : null
  if (typeof validate === 'function') {
    const type = validate(prefix)
    return typeof type === 'string' && type ? type : null
  }
  // 未声明校验：按魔数嗅探，嗅探不到也放行（provider 未要求格式校验）。
  return sniffMediaType(prefix) || 'application/octet-stream'
}

/**
 * 无凭据流式下载并写入宿主附件。先读文件头校验格式，再提交 saveFileStream。
 * @returns {Promise<{ attachmentId, name, bytes, mediaType }>}
 */
export async function downloadMedia({ url, allowedHosts, maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES, validate = null,
  signal, fetchImpl = globalThis.fetch, attachments, name = 'media', env = process.env }) {
  if (typeof attachments?.saveFileStream !== 'function') throw new Error('宿主文件附件服务不可用')
  const hosts = resolveAllowedHosts(allowedHosts, env)
  const target = assertDownloadUrl(url, hosts)
  const cap = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_DOWNLOAD_BYTES
  signal?.throwIfAborted()
  let response
  try {
    // 始终无凭据：不带 Authorization / Cookie，credentials omit，禁止重定向。
    response = await fetchImpl(target, { method: 'GET', redirect: 'error', credentials: 'omit', signal, headers: {} })
  } catch (error) {
    signal?.throwIfAborted()
    throw new Error('无法连接媒体下载地址')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    const error = new Error(`媒体下载失败（HTTP ${response.status}）`)
    error.status = response.status
    throw error
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('媒体下载未返回数据流')

  // 先缓冲文件头做格式校验（不提交），再连同剩余流一起写入附件。
  const prefix = []
  let prefixBytes = 0
  let done = false
  let total = 0
  try {
    while (prefixBytes < HEADER_BYTES && !done) {
      signal?.throwIfAborted()
      const next = await reader.read()
      done = next.done === true
      if (!done) {
        if (!(next.value instanceof Uint8Array)) throw new Error('媒体下载数据流形状异常')
        total += next.value.byteLength
        if (total > cap) throw new Error(`媒体下载超过 ${cap} 字节上限`)
        prefix.push(next.value)
        prefixBytes += next.value.byteLength
      }
    }
    const head = Buffer.concat(prefix, prefixBytes)
    const mediaType = validateHeader(head, validate)
    if (!mediaType) throw new Error('媒体文件格式校验未通过')
    if (total === 0) throw new Error('媒体下载内容为空')

    const data = (async function* () {
      try {
        for (const chunk of prefix) yield chunk
        while (!done) {
          signal?.throwIfAborted()
          const next = await reader.read()
          if (next.done === true) break
          if (!(next.value instanceof Uint8Array)) throw new Error('媒体下载数据流形状异常')
          total += next.value.byteLength
          if (total > cap) throw new Error(`媒体下载超过 ${cap} 字节上限`)
          yield next.value
        }
      } finally { await reader.cancel().catch(() => {}) }
    })()
    const ref = await attachments.saveFileStream({ data, name, signal })
    signal?.throwIfAborted()
    return { attachmentId: ref.attachmentId, name: ref.name ?? name, bytes: ref.bytes, mediaType }
  } catch (error) {
    await reader.cancel().catch(() => {})
    signal?.throwIfAborted()
    throw error
  } finally {
    try { reader.releaseLock() } catch {}
  }
}