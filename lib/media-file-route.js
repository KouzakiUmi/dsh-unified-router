// 任务绑定的同源媒体下载 / Range 播放路由。
//
// GET /api/unified-router/media/file?sessionId=<id>&mediaId=<uuid>&token=<capability>
// 纪律（设计 §10.2 / 审查 P0-4）：
// - 复用 /api/unified-router 的同源 / Host 授权检查（requestRejection）。
// - 只接受本地 mediaId + capability token，不接受任意附件 ID / 文件路径 / 远程 URL。
// - 校验 Host 已鉴权、binding.sessionId 与请求 session 一致、token hash 匹配、绑定 done。
// - 不依赖临时任务记录是否存在；清理视频任务后历史媒体仍可播放。
// - 开放 / 后缀 Range；无效范围 416；单段带 Content-Length / Content-Range / Accept-Ranges；多段拒绝。
// - MIME 来自绑定；Content-Disposition inline；no-store / no-referrer / nosniff；断流取消。
// - 不记录 query（含 token）；关闭生成开关不阻止已存在绑定的下载。
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const TOKEN = /^[0-9a-f]{64}$/
export const MEDIA_FILE_PATH = '/api/unified-router/media/file'
export const DEFAULT_MAX_ROUTE_BYTES = 512 * 1024 * 1024
const SAFE_MEDIA_MIME = /^(?:audio|video)\/[a-z0-9.+-]+$/i

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'accept-ranges': 'bytes',
}

function sameOriginRequest(request) {
  const origin = request.headers.get('origin')
  if (!origin) return true
  if (origin === 'null') return false
  try {
    return new URL(origin).origin === new URL(request.url).origin
  } catch { return false }
}

function safeFilename(name, mediaId) {
  const base = typeof name === 'string' && name ? name : mediaId
  const clean = base.replace(/[^\w.\-]+/g, '_').slice(0, 128)
  return clean || mediaId
}

/** 附件是否确实出现在会话可见消息的内容块里（file / image 块的 attachmentId）。 */
function sessionHasAttachment(session, attachmentId) {
  const messages = session?.deriveMessages?.() ?? []
  for (const message of messages) {
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if ((part?.type === 'file' || part?.type === 'image') && part.attachment?.attachmentId === attachmentId) return true
    }
  }
  return false
}

/** 内容块数组里是否出现该附件（file / image 块）。 */
function contentHasAttachment(content, attachmentId) {
  if (!Array.isArray(content)) return false
  for (const part of content) {
    if ((part?.type === 'file' || part?.type === 'image') && part.attachment?.attachmentId === attachmentId) return true
  }
  return false
}

/**
 * 冷历史事件页里是否出现该附件。真实 wire 为 records[].event.data.message.content（tool/result）；
 * 优先解析 record.event，兼容保留旧 record.data.content 形状。
 */
function eventsHaveAttachment(page, attachmentId) {
  const records = Array.isArray(page?.records) ? page.records : []
  for (const record of records) {
    const event = record?.event ?? record
    const data = event?.data
    const content = data?.message?.content ?? data?.content ?? record?.data?.content ?? record?.content
    if (contentHasAttachment(content, attachmentId)) return true
  }
  return false
}

/**
 * 附件可见性核实（fail-closed）：在线会话 deriveMessages 优先；缺席则走只读冷历史事件。
 * 冷历史分页：首次固定 throughSeq=page.cursor，hasMore 时以首条 record.event.seq 作 beforeSeq
 * 继续向前，直到找到附件或 hasMore=false；限制最大页数，超限或无法核实一律 false。
 */
async function attachmentVisible({ live, history, sessionId, attachmentId, signal }) {
  if (live && typeof live.deriveMessages === 'function') return sessionHasAttachment(live, attachmentId)
  if (history && typeof history.events === 'function') {
    const MAX_PAGES = 20
    try {
      const address = { kind: 'session', sessionId }
      let page = await history.events({ address }, signal)
      const throughSeq = page?.cursor
      for (let pages = 0; pages < MAX_PAGES; pages++) {
        if (eventsHaveAttachment(page, attachmentId)) return true
        if (!page?.hasMore) return false
        const records = Array.isArray(page.records) ? page.records : []
        const beforeSeq = records[0]?.event?.seq
        if (beforeSeq === undefined) return false // 无法继续向前分页，fail-closed
        page = await history.events({ address, throughSeq, beforeSeq }, signal)
      }
      return false // 超过最大页数仍核实不到，fail-closed
    } catch { return false }
  }
  return false
}

/** 解析单段 Range；不可满足 / 多段 /  malformed 返回 { error:416 }；无 Range 返回 null。 */
export function parseRange(header, size) {
  if (header === null || header === undefined || header === '') return null
  const match = /^bytes=(.+)$/i.exec(String(header).trim())
  if (!match) return { error: 416 }
  const spec = match[1].trim()
  if (spec.includes(',')) return { error: 416 } // 多段明确拒绝
  const suffix = /^-(\d+)$/.exec(spec)
  if (suffix) {
    const length = Number(suffix[1])
    if (!Number.isSafeInteger(length) || length <= 0 || size <= 0) return { error: 416 }
    const start = Math.max(0, size - length)
    return { start, end: size - 1 }
  }
  const open = /^(\d+)-$/.exec(spec)
  if (open) {
    const start = Number(open[1])
    if (!Number.isSafeInteger(start) || start >= size) return { error: 416 }
    return { start, end: size - 1 }
  }
  const closed = /^(\d+)-(\d+)$/.exec(spec)
  if (closed) {
    const start = Number(closed[1])
    const end = Number(closed[2])
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return { error: 416 }
    return { start, end: Math.min(end, size - 1) }
  }
  return { error: 416 }
}

/** 由宿主文件路径或附件流构造指定字节区间的 web ReadableStream（断流随 signal 取消）。 */
function byteStream({ attachments, ref, start, end, signal }) {
  const hostPath = typeof attachments.fileHostPath === 'function' ? attachments.fileHostPath(ref) : undefined
  if (typeof hostPath === 'string' && hostPath) {
    const node = createReadStream(hostPath, { start, end, signal, highWaterMark: 65536 })
    return Readable.toWeb(node)
  }
  // 回退：readFileStream 顺序跳过 start 之前字节，读到 end 为止。
  const iterator = attachments.readFileStream(ref, signal)[Symbol.asyncIterator]()
  let skipped = 0
  let sent = 0
  const want = end - start + 1
  return new ReadableStream({
    async pull(controller) {
      try {
        for (;;) {
          signal?.throwIfAborted()
          const { done, value } = await iterator.next()
          if (done) { controller.close(); return }
          let chunk = value
          if (skipped < start) {
            const need = start - skipped
            if (chunk.byteLength <= need) { skipped += chunk.byteLength; continue }
            chunk = chunk.subarray(need)
            skipped = start
          }
          if (sent + chunk.byteLength > want) chunk = chunk.subarray(0, want - sent)
          sent += chunk.byteLength
          controller.enqueue(chunk)
          if (sent >= want) { await iterator.return?.().catch(() => {}); controller.close(); return }
          return
        }
      } catch (error) { await iterator.return?.().catch(() => {}); controller.error(error) }
    },
    async cancel() { await iterator.return?.().catch(() => {}) },
  })
}

/**
 * 注册媒体文件路由。返回注销函数。
 * @param {{ connection, bindings, attachments, maxBytes?, logger? }} deps
 */
export function registerMediaFileRoute({ connection, bindings, attachments, sessions, history, maxBytes = DEFAULT_MAX_ROUTE_BYTES, logger }) {
  if (typeof connection?.fetch?.register !== 'function') throw new Error('宿主连接服务不可用')
  const cap = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_ROUTE_BYTES
  const deny = (status, message) => new Response(message, { status, headers: { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8' } })

  const unregister = connection.fetch.register({
    path: MEDIA_FILE_PATH, methods: ['GET'], requestBody: 'buffered',
    async fetch(request) {
      try {
        if (request.method !== 'GET') return deny(405, 'method not allowed')
        // Host 鉴权：同源 + 主机授权（与 /api/unified-router 同口径）。
        if (!sameOriginRequest(request)) return deny(403, 'forbidden')
        if (typeof connection.requestRejection === 'function') {
          let rejection
          try { rejection = connection.requestRejection(request) } catch { rejection = 403 }
          if (rejection !== undefined) return deny(403, 'forbidden')
        }
        const url = new URL(request.url)
        const sessionId = url.searchParams.get('sessionId') ?? ''
        const mediaId = url.searchParams.get('mediaId') ?? ''
        const token = url.searchParams.get('token') ?? ''
        if (!UUID.test(mediaId) || !sessionId || sessionId.length > 256 || !TOKEN.test(token)) return deny(403, 'forbidden')
        const binding = await bindings.verify({ mediaId, sessionId, token })
        if (!binding || binding.state !== 'done') return deny(403, 'forbidden')
        const ref = binding.attachment
        // 会话存在性 + 附件可见性校验（fail-closed）：在线会话用 deriveMessages；冷历史（sessions.get
        // 仅在线）用只读历史事件核实附件可见性；无法核实一律拒绝，绝不放行。
        const live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
        const visible = await attachmentVisible({ live, history, sessionId, attachmentId: ref.attachmentId, signal: request.signal })
        if (!visible) {
          // 在线查询明确不存在且无冷历史核实能力 → 404；其余核实失败 → 403。
          if (sessions && typeof sessions.get === 'function' && live === undefined && !(history && typeof history.events === 'function')) {
            return deny(404, 'session not found')
          }
          return deny(403, 'forbidden')
        }
        const size = Number.isSafeInteger(ref.bytes) ? ref.bytes : 0
        if (size <= 0) return deny(404, 'not found')
        if (size > cap) return deny(413, 'media too large')
        const range = parseRange(request.headers.get('range'), size)
        if (range?.error) {
          return new Response('range not satisfiable', { status: 416, headers: { ...SECURITY_HEADERS, 'content-range': `bytes */${size}`, 'content-type': 'text/plain; charset=utf-8' } })
        }
        const start = range ? range.start : 0
        const end = range ? range.end : size - 1
        const length = end - start + 1
        const safeInline = SAFE_MEDIA_MIME.test(binding.mediaType)
        const headers = {
          ...SECURITY_HEADERS,
          'content-type': safeInline ? binding.mediaType : 'application/octet-stream',
          'content-length': String(length),
          'content-disposition': `${safeInline ? 'inline' : 'attachment'}; filename="${safeFilename(ref.name, mediaId)}"`,
          ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
        }
        request.signal?.throwIfAborted()
        const body = byteStream({ attachments, ref, start, end, signal: request.signal })
        return new Response(body, { status: range ? 206 : 200, headers })
      } catch (error) {
        if (request.signal?.aborted) return deny(499, 'client closed request')
        // 不记录 query / token；只记安全诊断。
        logger?.warn?.('[unified-router] 媒体文件路由读取失败。')
        return deny(500, 'media read failed')
      }
    },
  })
  return () => { try { unregister?.() } catch {} }
}

export { sameOriginRequest }
