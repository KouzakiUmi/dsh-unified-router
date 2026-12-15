import test from 'node:test'
import assert from 'node:assert/strict'
import { downloadMedia, resolveAllowedHosts, assertDownloadUrl, isMp4 } from '../lib/media-download.js'
import { mockAttachments, mockFetch, mp4Bytes } from './media-fixtures.mjs'

const hosts = ['cdn.fixture.example']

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