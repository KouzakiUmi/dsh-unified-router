// 回环反代控制台登录（手机主路径）：系统浏览器打开 http://127.0.0.1:<port>，
// 代理把官方站点原样转发，用户本人在页面里完成登录与人机验证；代理层收割
// Set-Cookie，交调用方 matchCookies 验证后保存。与小浣熊 loopback 接收器同形状：
// 只绑回环 + Host 校验 + 单会话 + 超时自毁；不启动浏览器、不依赖 ws、不注入页面脚本。
//
// 边界：代理只转发用户本人发起的请求与官方回执，不改写登录语义、不代发验证码、
// 不接触滑块；Cookie 原文只在内存 jar 与调用方验证链路里，不进日志与返回值。
import { createServer } from 'node:http'

import { readLimitedBytes } from './host-io.js'

const MAX_REQUEST_BODY = 4 * 1024 * 1024
const MAX_RESPONSE_BODY = 8 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 20_000
// 只重写文本正文里的绝对地址；二进制（图片/字体）原样透传。
const REWRITABLE_TYPE = /^(text\/html|text\/css|text\/javascript|application\/javascript|application\/x-javascript|application\/json)/i

const SUCCESS_PAGE = `<!DOCTYPE html><html lang="zh-cn"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录完成</title></head>
<body style="font:16px system-ui;padding:48px 24px;text-align:center;color:#16191c">
<p>登录完成，控制台会话已保存。</p><p style="color:#626b73">可以关闭本页，回到设置页查看额度。</p>
</body></html>`

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('已取消'))
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error('已取消')) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// Set-Cookie 拆条：Expires 的日期里也有逗号，只在「逗号后紧跟 cookie 名=」处切。
function splitSetCookie(header) {
  if (typeof header !== 'string' || !header) return []
  return header.split(/,\s*(?=[^;,\s]+=)/).map(part => part.trim()).filter(Boolean)
}

function parseSetCookie(raw) {
  const [pair, ...attrs] = raw.split(';')
  const eq = pair.indexOf('=')
  if (eq <= 0) return null
  const name = pair.slice(0, eq).trim()
  const value = pair.slice(eq + 1).trim()
  if (!name || /[;\r\n]/.test(value)) return null
  const cookie = { name, value, path: '/', expires: '' }
  for (const attr of attrs) {
    const [key, ...rest] = attr.trim().split('=')
    const val = rest.join('=').trim()
    const lower = key.toLowerCase()
    if (lower === 'path' && val) cookie.path = val
    else if (lower === 'expires' && val) cookie.expires = val
    else if (lower === 'max-age' && val) cookie.maxAge = Number(val)
  }
  return cookie
}

// 回环是 http：Secure 会让浏览器直接拒存；Domain 去掉落成 host-only；
// SameSite 收紧到 Lax（反代页与上游请求同源，Lax 不影响携带）。
function wireSetCookie(cookie) {
  const parts = [`${cookie.name}=${cookie.value}`, `Path=${cookie.path}`]
  if (cookie.expires) parts.push(`Expires=${cookie.expires}`)
  if (Number.isFinite(cookie.maxAge)) parts.push(`Max-Age=${Math.trunc(cookie.maxAge)}`)
  parts.push('SameSite=Lax')
  return parts.join('; ')
}

/**
 * 启动回环反代登录。返回 `{ url, port, result, dispose }`：
 * `result` 在 matchCookies 返回非空 Cookie 串时 resolve 该串，超时 resolve null，
 * 取消 reject；调用方保存凭据后 dispose（收割后页面统一落「登录完成」提示页）。
 */
export async function startConsoleProxyLogin({
  url,
  matchCookies,
  signal,
  timeoutMs = 10 * 60_000,
  pollIntervalMs = 1500,
  onUrl,
  fetchImpl = globalThis.fetch,
}) {
  const target = new URL(url)
  if (target.protocol !== 'https:') throw new Error('登录地址无效')
  const origin = target.origin
  const hostname = target.hostname
  const jar = new Map()
  let harvested = null
  let disposed = false
  let settle
  const result = new Promise((resolve, reject) => { settle = { resolve, reject } })
  result.catch(() => {})

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('代理请求失败')
    })
  })
  server.on('clientError', (_err, socket) => { try { socket.destroy() } catch {} })

  const dispose = () => {
    if (disposed) return
    disposed = true
    signal?.removeEventListener('abort', onAbort)
    clearTimeout(deadline)
    try { server.close() } catch {}
  }
  const onAbort = () => { dispose(); settle.reject(signal.reason ?? new Error('已取消')) }
  const deadline = setTimeout(() => { dispose(); settle.resolve(null) }, timeoutMs)
  deadline.unref?.()
  signal?.addEventListener('abort', onAbort, { once: true })

  const jarCookies = () => [...jar.values()].map(c => ({ name: c.name, value: c.value, domain: hostname, path: c.path }))
  let matching = false
  const tryMatch = async () => {
    if (disposed || harvested || matching || !jar.size) return
    matching = true
    try {
      const matched = await matchCookies(jarCookies()).catch(() => null)
      if (matched && !disposed && !harvested) {
        harvested = matched
        settle.resolve(matched)
      }
    } finally { matching = false }
  }

  const readBody = req => new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_REQUEST_BODY) { reject(new Error('request too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })

  async function handle(req, res) {
    const host = req.headers.host
    const port = server.address()?.port
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('请求来源无效'); return
    }
    if (disposed) { res.writeHead(503); res.end(); return }
    if (harvested) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(SUCCESS_PAGE); return
    }
    const path = req.url || '/'
    if (!path.startsWith('/') || path.startsWith('//')) { res.writeHead(400); res.end(); return }
    const loopback = `http://127.0.0.1:${port}`
    const headers = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (['host', 'connection', 'keep-alive', 'transfer-encoding', 'accept-encoding', 'content-length'].includes(key)) continue
      if (key === 'origin') { headers[key] = origin; continue }
      if (key === 'referer') { headers[key] = String(value).split(loopback).join(origin); continue }
      headers[key] = value
    }
    headers.host = target.host
    headers['accept-encoding'] = 'identity'
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req)
    const upstreamSignal = AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(signal ? [signal] : [])])
    const upstream = await fetchImpl(origin + path, {
      method: req.method, headers, body, redirect: 'manual',
      signal: upstreamSignal,
    })
    // 收割：官方 Set-Cookie 进 jar（换发的会话 ID 覆盖旧值），再交验证链路。
    // 上游可能把多条 Set-Cookie 合并在一个头值里（测试桩/某些代理），逐条再拆。
    const setCookies = (typeof upstream.headers.getSetCookie === 'function'
      ? upstream.headers.getSetCookie() : [upstream.headers.get('set-cookie')]).flatMap(splitSetCookie)
    let changed = false
    for (const raw of setCookies) {
      const cookie = parseSetCookie(raw)
      if (!cookie) continue
      const expired = cookie.maxAge !== undefined ? cookie.maxAge <= 0
        : cookie.expires ? Date.parse(cookie.expires) <= Date.now() : false
      if (expired) { jar.delete(cookie.name); changed = true; continue }
      jar.set(cookie.name, cookie)
      changed = true
    }
    const outHeaders = {}
    for (const [key, value] of upstream.headers.entries()) {
      // x-frame-options / CSP frame-ancestors 去掉：本页只供本机设置岛的同站 iframe
      // 嵌入（回环 + 单会话 + 超时自毁）；留着 SAMEORIGIN 会把内嵌登录页拒掉。
      if (['set-cookie', 'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'strict-transport-security', 'x-frame-options', 'content-security-policy'].includes(key)) continue
      if (key === 'location') { outHeaders[key] = String(value).split(origin).join(loopback); continue }
      outHeaders[key] = value
    }
    for (const raw of setCookies) {
      const cookie = parseSetCookie(raw)
      if (!cookie) continue
      outHeaders['set-cookie'] = [...(outHeaders['set-cookie'] ?? []), wireSetCookie(cookie)]
    }
    const payloadRaw = await readLimitedBytes(upstream, MAX_RESPONSE_BODY, upstreamSignal, { truncate: true })
    let payload = payloadRaw
    const type = upstream.headers.get('content-type') || ''
    if (REWRITABLE_TYPE.test(type)) {
      // 绝对地址 / JSON 转义 / 协议相对三种形态都落回回环，登录后的跳转才不出代理。
      const text = payload.toString('utf8')
        .split(origin).join(loopback)
        .split(origin.replace(/\//g, '\\/')).join(loopback.replace(/\//g, '\\/'))
        .split('//' + hostname).join('//' + `127.0.0.1:${port}`)
      payload = Buffer.from(text, 'utf8')
    }
    outHeaders['content-length'] = String(payload.byteLength)
    outHeaders['cache-control'] = 'no-store'
    res.writeHead(upstream.status, outHeaders)
    res.end(payload)
    if (changed) void tryMatch()
  }

  try {
    signal?.throwIfAborted()
    const port = await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        if (disposed) { server.close(); reject(new Error('请求已结束')); return }
        resolve(server.address().port)
      })
    })
    signal?.throwIfAborted()
    const loopback = `http://127.0.0.1:${port}`
    onUrl?.(loopback)
    // 轮询兜底：登录后的导航可能不再带 Set-Cookie，延迟复验靠周期 tick 推进。
    void (async () => {
      while (!disposed && !harvested) {
        await sleep(pollIntervalMs, signal).catch(() => {})
        if (disposed || harvested) return
        await tryMatch()
      }
    })()
    return { url: loopback, port, result, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}
