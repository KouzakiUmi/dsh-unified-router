import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerMediaFileRoute, parseRange, MEDIA_FILE_PATH } from '../lib/media-file-route.js'
import { createMediaBindings } from '../lib/media-bindings.js'
import { mockAttachments } from './media-fixtures.mjs'

async function setup(t, { rejection, bytes = Buffer.from('0123456789abcdef'), hostPath } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'media-route-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const attachments = mockAttachments()
  if (hostPath) {
    const file = join(dir, 'media.bin')
    await writeFile(file, bytes)
    attachments.fileHostPath = () => file
  }
  const ref = await attachments.saveFileStream({ data: (async function* () { yield bytes })(), name: 'a.mp4' })
  const bindings = createMediaBindings({ dir })
  const { mediaId, token } = await bindings.create({ sessionId: 's1', modality: 'video', mediaType: 'video/mp4', attachment: ref })
  // 在线会话含该附件的可见消息（fail-closed 路由要求可核实可见性）。
  const sessions = { get: id => (id === 's1' ? { id: 's1', deriveMessages: () => [{ role: 'tool', content: [{ type: 'file', attachment: ref }] }] } : undefined) }
  let route
  const connection = {
    requestRejection: () => rejection,
    fetch: { register(r) { route = r; return () => {} } },
  }
  registerMediaFileRoute({ connection, bindings, attachments, sessions })
  const url = (extra = {}) => `http://dsh.internal${MEDIA_FILE_PATH}?sessionId=${extra.sessionId ?? 's1'}&mediaId=${extra.mediaId ?? mediaId}&token=${extra.token ?? token}`
  const get = (extra, headers = {}) => route.fetch(new Request(url(extra), { method: 'GET', headers }))
  return { get, mediaId, token, bytes, dir }
}

test('Host 鉴权：requestRejection 拒绝 / 跨来源拒绝', async t => {
  const { get } = await setup(t, { rejection: 403 })
  assert.equal((await get()).status, 403)
  const ok = await setup(t, {})
  const cross = await ok.get({}, { origin: 'https://evil.example' })
  assert.equal(cross.status, 403)
})

test('session / mediaId / token 校验', async t => {
  const { get, mediaId, token } = await setup(t, {})
  assert.equal((await get({ sessionId: 'other' })).status, 403)
  assert.equal((await get({ token: 'f'.repeat(64) })).status, 403)
  assert.equal((await get({ mediaId: 'not-uuid' })).status, 403)
  assert.equal((await get({ mediaId, token })).status, 200)
})

test('完整响应带安全头与 Content-Length', async t => {
  const { get, bytes } = await setup(t, {})
  const res = await get()
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'video/mp4')
  assert.equal(res.headers.get('content-length'), String(bytes.length))
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(res.headers.get('accept-ranges'), 'bytes')
  assert.match(res.headers.get('content-disposition'), /inline/)
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes)
})

test('Range：闭区间 / 开放 / 后缀 → 206；无效 / 多段 → 416', async t => {
  const { get, bytes } = await setup(t, {})
  const closed = await get({}, { range: 'bytes=2-5' })
  assert.equal(closed.status, 206)
  assert.equal(closed.headers.get('content-range'), `bytes 2-5/${bytes.length}`)
  assert.equal(closed.headers.get('content-length'), '4')
  assert.deepEqual(Buffer.from(await closed.arrayBuffer()), bytes.subarray(2, 6))
  const open = await get({}, { range: 'bytes=10-' })
  assert.equal(open.status, 206)
  assert.deepEqual(Buffer.from(await open.arrayBuffer()), bytes.subarray(10))
  const suffix = await get({}, { range: 'bytes=-4' })
  assert.equal(suffix.status, 206)
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), bytes.subarray(bytes.length - 4))
  assert.equal((await get({}, { range: 'bytes=999-' })).status, 416)
  assert.equal((await get({}, { range: 'bytes=0-1,4-5' })).status, 416)
  const bad = await get({}, { range: 'bytes=abc' })
  assert.equal(bad.status, 416)
  assert.equal(bad.headers.get('content-range'), `bytes */${bytes.length}`)
})

test('fileHostPath 路径与 readFileStream 回退一致', async t => {
  const bytes = Buffer.from('host-path-content')
  const a = await setup(t, { bytes })
  const b = await setup(t, { bytes, hostPath: true })
  assert.deepEqual(Buffer.from(await (await a.get()).arrayBuffer()), bytes)
  assert.deepEqual(Buffer.from(await (await b.get()).arrayBuffer()), bytes)
  const rangeA = await a.get({}, { range: 'bytes=5-9' })
  const rangeB = await b.get({}, { range: 'bytes=5-9' })
  assert.deepEqual(Buffer.from(await rangeA.arrayBuffer()), bytes.subarray(5, 10))
  assert.deepEqual(Buffer.from(await rangeB.arrayBuffer()), bytes.subarray(5, 10))
})

test('parseRange 单元：后缀 / 开放 / 闭 / 不可满足', () => {
  assert.equal(parseRange(null, 100), null)
  assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 })
  assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 })
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 })
  assert.deepEqual(parseRange('bytes=0-999', 100), { start: 0, end: 99 })
  assert.deepEqual(parseRange('bytes=100-', 100), { error: 416 })
  assert.deepEqual(parseRange('bytes=-0', 100), { error: 416 })
})

test('sessions 存在性 + 附件可见性：已删会话 404，附件不在会话 403', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-route-sess-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const attachments = mockAttachments()
  const bytes = Buffer.from('visible-media')
  const ref = await attachments.saveFileStream({ data: (async function* () { yield bytes })(), name: 'a.mp4' })
  const bindings = createMediaBindings({ dir })
  const { mediaId, token } = await bindings.create({ sessionId: 's1', modality: 'video', mediaType: 'video/mp4', attachment: ref })
  const visibleSession = { id: 's1', deriveMessages: () => [{ role: 'tool', content: [{ type: 'file', attachment: ref }] }] }
  const emptySession = { id: 's1', deriveMessages: () => [] }
  let currentSession = visibleSession
  const sessions = { get: id => (id === 's1' ? currentSession : undefined) }
  let route
  const connection = { requestRejection: () => undefined, fetch: { register(r) { route = r; return () => {} } } }
  registerMediaFileRoute({ connection, bindings, attachments, sessions })
  const get = () => route.fetch(new Request(`http://dsh.internal${MEDIA_FILE_PATH}?sessionId=s1&mediaId=${mediaId}&token=${token}`, { method: 'GET' }))
  assert.equal((await get()).status, 200, '附件在会话可见消息中放行')
  currentSession = emptySession
  assert.equal((await get()).status, 403, '附件不在会话可见消息拒绝')
  currentSession = undefined
  assert.equal((await get()).status, 404, '已删会话拒绝')
})

test('requestBody buffered 已声明', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-route-buffered-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let registered
  const connection = { fetch: { register(r) { registered = r; return () => {} } } }
  registerMediaFileRoute({ connection, bindings: createMediaBindings({ dir }), attachments: mockAttachments() })
  assert.equal(registered.requestBody, 'buffered')
  assert.deepEqual(registered.methods, ['GET'])
})

test('冷历史：在线会话缺席时用只读历史事件核实附件；核实不到拒绝', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-route-cold-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const attachments = mockAttachments()
  const bytes = Buffer.from('cold-media')
  const ref = await attachments.saveFileStream({ data: (async function* () { yield bytes })(), name: 'a.mp4' })
  const bindings = createMediaBindings({ dir })
  const { mediaId, token } = await bindings.create({ sessionId: 's1', modality: 'video', mediaType: 'video/mp4', attachment: ref })
  const sessions = { get: () => undefined } // 仅在线会话，冷会话缺席
  // 真实 wire：records[].event.data.message.content（tool/result）。
  let page = { cursor: 10, hasMore: false, records: [{ type: 'event', event: { seq: 10, data: { message: { content: [{ type: 'file', attachment: ref }] } } } }] }
  const history = { events: async () => page }
  let route
  const connection = { requestRejection: () => undefined, fetch: { register(r) { route = r; return () => {} } } }
  registerMediaFileRoute({ connection, bindings, attachments, sessions, history })
  const get = () => route.fetch(new Request(`http://dsh.internal${MEDIA_FILE_PATH}?sessionId=s1&mediaId=${mediaId}&token=${token}`, { method: 'GET' }))
  assert.equal((await get()).status, 200, '冷历史核实附件可见放行')
  page = { cursor: 10, hasMore: false, records: [] }
  assert.equal((await get()).status, 403, '冷历史核实不到拒绝')
})

test('冷历史分页：固定 throughSeq，hasMore 用首条 seq 向前直到找到附件', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-route-page-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const attachments = mockAttachments()
  const ref = await attachments.saveFileStream({ data: (async function* () { yield Buffer.from('paged') })(), name: 'a.mp4' })
  const bindings = createMediaBindings({ dir })
  const { mediaId, token } = await bindings.create({ sessionId: 's1', modality: 'video', mediaType: 'video/mp4', attachment: ref })
  const sessions = { get: () => undefined }
  const requests = []
  const history = {
    events: async req => {
      requests.push(req)
      if (req.beforeSeq === undefined) {
        // 最新一页不含附件，hasMore=true，cursor=30，首条 seq=30。
        return { cursor: 30, hasMore: true, records: [{ type: 'event', event: { seq: 30, data: { message: { content: [{ type: 'text', text: 'hi' }] } } } }] }
      }
      // 向前一页（beforeSeq=30）含附件。
      return { cursor: 30, hasMore: false, records: [{ type: 'event', event: { seq: 5, data: { message: { content: [{ type: 'file', attachment: ref }] } } } }] }
    },
  }
  let route
  const connection = { requestRejection: () => undefined, fetch: { register(r) { route = r; return () => {} } } }
  registerMediaFileRoute({ connection, bindings, attachments, sessions, history })
  const res = await route.fetch(new Request(`http://dsh.internal${MEDIA_FILE_PATH}?sessionId=s1&mediaId=${mediaId}&token=${token}`, { method: 'GET' }))
  assert.equal(res.status, 200, '分页向前找到附件放行')
  assert.equal(requests.length, 2)
  assert.equal(requests[1].throughSeq, 30, '固定 throughSeq=首次 cursor')
  assert.equal(requests[1].beforeSeq, 30, 'beforeSeq=首条 record.event.seq')
})

test('冷历史分页超最大页数 fail-closed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-route-maxpage-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const attachments = mockAttachments()
  const ref = await attachments.saveFileStream({ data: (async function* () { yield Buffer.from('x') })(), name: 'a.mp4' })
  const bindings = createMediaBindings({ dir })
  const { mediaId, token } = await bindings.create({ sessionId: 's1', modality: 'video', mediaType: 'video/mp4', attachment: ref })
  const sessions = { get: () => undefined }
  let seq = 1000
  const history = { events: async () => ({ cursor: 1000, hasMore: true, records: [{ type: 'event', event: { seq: seq--, data: { message: { content: [{ type: 'text', text: 'no' }] } } } }] }) }
  let route
  const connection = { requestRejection: () => undefined, fetch: { register(r) { route = r; return () => {} } } }
  registerMediaFileRoute({ connection, bindings, attachments, sessions, history })
  const res = await route.fetch(new Request(`http://dsh.internal${MEDIA_FILE_PATH}?sessionId=s1&mediaId=${mediaId}&token=${token}`, { method: 'GET' }))
  assert.equal(res.status, 403, '超最大页数仍核实不到拒绝')
})

test('缺验证能力 fail-closed：无 sessions / history 一律 403', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-route-nocap-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const attachments = mockAttachments()
  const ref = await attachments.saveFileStream({ data: (async function* () { yield Buffer.from('x') })(), name: 'a.mp4' })
  const bindings = createMediaBindings({ dir })
  const { mediaId, token } = await bindings.create({ sessionId: 's1', modality: 'video', mediaType: 'video/mp4', attachment: ref })
  let route
  const connection = { requestRejection: () => undefined, fetch: { register(r) { route = r; return () => {} } } }
  registerMediaFileRoute({ connection, bindings, attachments }) // 无 sessions / history
  const res = await route.fetch(new Request(`http://dsh.internal${MEDIA_FILE_PATH}?sessionId=s1&mediaId=${mediaId}&token=${token}`, { method: 'GET' }))
  assert.equal(res.status, 403, '缺核实能力不放行')
})
