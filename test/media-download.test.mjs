import test from 'node:test'
import assert from 'node:assert/strict'
import { downloadMedia, downloadMediaBytes, resolveAllowedHosts, assertDownloadUrl, isMp4 } from '../lib/media-download.js'
import { mockAttachments, mockFetch, mp4Bytes } from './media-fixtures.mjs'

const hosts = ['cdn.fixture.example']
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2sAAAAASUVORK5CYII=', 'base64')
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20, 0x11)])
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)])
const bytesFetch = (bytes, seen = []) => mockFetch([{ match: /cdn\.fixture\.example/, respond: (url, init) => { seen.push({ url, init }); return new Response(bytes, { status: 200 }) } }])

test('精确 host 白名单：拒绝非白名单 / 子域名 / 非 HTTPS / 用户信息', () => {
  const set = resolveAllowedHosts(hosts, {})
  assert.equal(assertDownloadUrl('https://cdn.fixture.example/a.mp4', set), 'https://cdn.fixture.example/a.mp4')
  for (const bad of ['https://evil.example/a.mp4', 'https://sub.cdn.fixture.example/a.mp4', 'http://cdn.fixture.example/a.mp4',
    'https://user:pass@cdn.fixture.example/a.mp4', 'https://cdn.fixture.example:8443/a.mp4']) {
    assert.throws(() => assertDownloadUrl(bad, set), /白名单|HTTPS|端口/, bad)
  }
})

test('环境追加可信 host（单一来源，执行器读 env）', () => {
  const set = resolveAllowedHosts(hosts, { UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS: 'extra.example, cdn2.example' })
  assert.ok(set.has('extra.example'))
  assert.ok(set.has('cdn2.example'))
  assert.ok(set.has('cdn.fixture.example'))
})

test('MP4 ISO-BMFF 签名校验', () => {
  assert.equal(isMp4(mp4Bytes()), true)
  assert.equal(isMp4(Buffer.from('not a video')), false)
  assert.equal(isMp4(Buffer.alloc(4)), false)
})

test('下载始终无凭据、禁止重定向', async () => {
  const attachments = mockAttachments()
  let seenInit
  const fetchImpl = mockFetch([{ match: /cdn\.fixture\.example/, respond: (url, init) => { seenInit = init; return new Response(mp4Bytes(), { status: 200 }) } }])
  const result = await downloadMedia({ url: 'https://cdn.fixture.example/a.mp4', allowedHosts: hosts, validate: 'mp4', fetchImpl, attachments, env: {} })
  assert.equal(result.mediaType, 'video/mp4')
  assert.equal(result.bytes, mp4Bytes().length)
  assert.equal(seenInit.credentials, 'omit')
  assert.equal(seenInit.redirect, 'error')
  assert.ok(!seenInit.headers.authorization && !seenInit.headers.cookie, '不得带凭据')
})

test('重定向（3xx）直接失败', async () => {
  const attachments = mockAttachments()
  const fetchImpl = async () => { const e = new Error('redirect'); throw e }
  await assert.rejects(downloadMedia({ url: 'https://cdn.fixture.example/a.mp4', allowedHosts: hosts, validate: 'mp4', fetchImpl, attachments, env: {} }), /无法连接/)
})

test('字节上限：超限拒绝，不提交附件', async () => {
  const attachments = mockAttachments()
  const big = Buffer.concat([mp4Bytes(), Buffer.alloc(1024)])
  const fetchImpl = mockFetch([{ match: /cdn/, respond: () => new Response(big, { status: 200 }) }])
  await assert.rejects(downloadMedia({ url: 'https://cdn.fixture.example/a.mp4', allowedHosts: hosts, maxBytes: 32, validate: 'mp4', fetchImpl, attachments, env: {} }), /字节上限/)
  assert.equal(attachments.files.size, 0)
})

test('格式校验未通过拒绝；音频 validate 函数', async () => {
  const attachments = mockAttachments()
  const fetchImpl = mockFetch([{ match: /cdn/, respond: () => new Response(Buffer.from('plain text not mp4'), { status: 200 }) }])
  await assert.rejects(downloadMedia({ url: 'https://cdn.fixture.example/a.mp4', allowedHosts: hosts, validate: 'mp4', fetchImpl, attachments, env: {} }), /格式校验/)
  const ok = await downloadMedia({ url: 'https://cdn.fixture.example/a.mp3', allowedHosts: hosts, validate: bytes => bytes.length ? 'audio/mpeg' : null, fetchImpl, attachments, env: {} })
  assert.equal(ok.mediaType, 'audio/mpeg')
})

// ---- bytes 返回模式（图像等需要「字节 → saveImage」的场景）：与流式模式同一条校验链 ----

test('bytes 模式：返回完整字节与魔数判定的 mediaType，不需要宿主附件服务', async () => {
  for (const [label, bytes, mediaType] of [['PNG', PNG, 'image/png'], ['JPEG', JPEG, 'image/jpeg'], ['WebP', WEBP, 'image/webp']]) {
    const result = await downloadMediaBytes({ url: `https://cdn.fixture.example/a.${label}`, allowedHosts: hosts, validate: 'image',
      fetchImpl: bytesFetch(bytes), env: {} })
    assert.equal(Buffer.isBuffer(result.bytes), true)
    assert.ok(result.bytes.equals(bytes), `${label} 字节原样返回`)
    assert.equal(result.mediaType, mediaType)
  }
  const mp4 = await downloadMediaBytes({ url: 'https://cdn.fixture.example/a.mp4', allowedHosts: hosts, validate: 'mp4', fetchImpl: bytesFetch(mp4Bytes()), env: {} })
  assert.equal(mp4.mediaType, 'video/mp4')
})

test('bytes 模式与流式模式同一套下载约束：无凭据、禁止重定向、空 headers、带 signal', async () => {
  const seen = []
  const controller = new AbortController()
  await downloadMediaBytes({ url: 'https://cdn.fixture.example/a.png', allowedHosts: hosts, validate: 'image',
    fetchImpl: bytesFetch(PNG, seen), env: {}, signal: controller.signal })
  const streamSeen = []
  await downloadMedia({ url: 'https://cdn.fixture.example/a.mp4', allowedHosts: hosts, validate: 'mp4',
    fetchImpl: bytesFetch(mp4Bytes(), streamSeen), attachments: mockAttachments(), env: {}, signal: controller.signal })
  const [bytesInit, streamInit] = [seen[0].init, streamSeen[0].init]
  for (const init of [bytesInit, streamInit]) {
    assert.equal(init.method, 'GET')
    assert.equal(init.credentials, 'omit')
    assert.equal(init.redirect, 'error')
    assert.equal(init.signal, controller.signal)
    assert.deepEqual(init.headers, {}, '不接受任何 headers 注入（不带 Authorization / Cookie）')
  }
})

test('bytes 模式的 host 白名单与流式一致：非白名单 / 子域名 / 非 HTTPS 本地拒绝，不发请求；空名单只认环境变量', async () => {
  for (const allowed of [hosts, []]) {
    const seen = []
    for (const bad of ['https://evil.example/a.png', 'https://sub.cdn.fixture.example/a.png', 'http://cdn.fixture.example/a.png']) {
      await assert.rejects(downloadMediaBytes({ url: bad, allowedHosts: allowed, validate: 'image', fetchImpl: bytesFetch(PNG, seen), env: {} }),
        /白名单|HTTPS/)
    }
    assert.equal(seen.length, 0, `${allowed.length ? '白名单' : '空名单'}：被拒的地址不得发请求`)
  }
  // 名单为空（host 尚未探针，fail-closed）：只认用户显式配置的环境变量追加。
  await assert.rejects(downloadMediaBytes({ url: 'https://cdn.fixture.example/a.png', allowedHosts: [], validate: 'image', fetchImpl: bytesFetch(PNG), env: {} }), /白名单/)
  const ok = await downloadMediaBytes({ url: 'https://cdn.fixture.example/a.png', allowedHosts: [], validate: 'image', fetchImpl: bytesFetch(PNG),
    env: { UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS: 'cdn.fixture.example' } })
  assert.equal(ok.mediaType, 'image/png')
})

test('bytes 模式：图像魔数校验只放行 PNG / JPEG / WebP；非图像与空内容拒绝', async () => {
  const bad = 'https://cdn.fixture.example/a.bin'
  await assert.rejects(downloadMediaBytes({ url: bad, allowedHosts: hosts, validate: 'image', fetchImpl: bytesFetch(Buffer.from('<html>login page</html>')), env: {} }), /格式校验/)
  await assert.rejects(downloadMediaBytes({ url: bad, allowedHosts: hosts, validate: 'image', fetchImpl: bytesFetch(Buffer.alloc(0)), env: {} }), /格式校验/)
  await assert.rejects(downloadMediaBytes({ url: bad, allowedHosts: hosts, fetchImpl: bytesFetch(Buffer.alloc(0)), env: {} }), /内容为空/)
  // 未声明校验时按魔数嗅探（嗅探不到放行 octet-stream），与流式模式同口径。
  const sniffed = await downloadMediaBytes({ url: bad, allowedHosts: hosts, fetchImpl: bytesFetch(PNG), env: {} })
  assert.equal(sniffed.mediaType, 'image/png')
  const custom = await downloadMediaBytes({ url: bad, allowedHosts: hosts, validate: bytes => bytes[0] === 0x3c ? 'text/html' : null, fetchImpl: bytesFetch(Buffer.from('<!doctype html>')), env: {} })
  assert.equal(custom.mediaType, 'text/html')
})

test('bytes 模式：超过上限拒绝并中止读取；HTTP 失败带状态码；重定向 / 连接失败按安全文案拒绝', async () => {
  let cancelled = false
  const big = Buffer.concat([PNG, Buffer.alloc(4096)])
  const fetchImpl = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(big.subarray(0, PNG.length + 1024)); controller.enqueue(big.subarray(PNG.length + 1024)) },
    cancel() { cancelled = true },
  }), { status: 200 })
  await assert.rejects(downloadMediaBytes({ url: 'https://cdn.fixture.example/a.png', allowedHosts: hosts, maxBytes: 2048, validate: 'image', fetchImpl, env: {} }), /字节上限/)
  assert.equal(cancelled, true, '超限后取消上游流，不继续读取')
  await assert.rejects(downloadMediaBytes({ url: 'https://cdn.fixture.example/a.png', allowedHosts: hosts, fetchImpl: async () => new Response('gone', { status: 403 }), env: {} }),
    error => error.status === 403 && /HTTP 403/.test(error.message))
  const redirecting = async () => { throw new Error('unexpected redirect') }
  await assert.rejects(downloadMediaBytes({ url: 'https://cdn.fixture.example/a.png', allowedHosts: hosts, fetchImpl: redirecting, env: {} }), /无法连接/)
  await assert.rejects(downloadMediaBytes({ url: 'https://cdn.fixture.example/a.png', allowedHosts: hosts, fetchImpl: async () => new Response(null, { status: 200 }), env: {} }), /未返回数据流/)
})
