import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMediaBindings } from '../lib/media-bindings.js'

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'media-bind-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
const attachment = { attachmentId: 'sha256:' + 'c'.repeat(64), name: 'a.mp3', bytes: 1024 }

test('音频直接创建 done 绑定，记录只存 token hash', async t => {
  const dir = await temp(t)
  const bindings = createMediaBindings({ dir })
  const { mediaId, token, record } = await bindings.create({ sessionId: 's1', modality: 'audio', mediaType: 'audio/mpeg', attachment })
  assert.match(mediaId, /^[0-9a-f-]{36}$/)
  assert.match(token, /^[0-9a-f]{64}$/)
  assert.equal(record.state, 'done')
  assert.equal(record.tokenHashes.length, 1)
  assert.equal(record.tokenHashes[0].length, 64)
  const raw = await readFile(join(dir, 'media-bindings', mediaId + '.json'), 'utf8')
  assert.ok(!raw.includes(token), 'token 原文不落盘')
})

test('视频完成绑定 mediaId = taskId；重复创建返回原记录不覆盖', async t => {
  const dir = await temp(t)
  const bindings = createMediaBindings({ dir })
  const taskId = '11111111-2222-4333-8444-555555555555'
  const first = await bindings.create({ sessionId: 's1', modality: 'video', mediaType: 'video/mp4', attachment, mediaId: taskId })
  assert.equal(first.mediaId, taskId)
  const second = await bindings.create({ sessionId: 's1', modality: 'video', mediaType: 'video/mp4', attachment, mediaId: taskId })
  assert.equal(second.token, null)
  assert.deepEqual(second.record.tokenHashes, first.record.tokenHashes)
})

test('verify：session / token / done 校验，常量时间比对', async t => {
  const dir = await temp(t)
  const bindings = createMediaBindings({ dir })
  const { mediaId, token } = await bindings.create({ sessionId: 's1', modality: 'audio', mediaType: 'audio/mpeg', attachment })
  assert.ok(await bindings.verify({ mediaId, sessionId: 's1', token }))
  assert.equal(await bindings.verify({ mediaId, sessionId: 'other', token }), null, '跨会话拒绝')
  assert.equal(await bindings.verify({ mediaId, sessionId: 's1', token: 'f'.repeat(64) }), null, '错 token 拒绝')
  assert.equal(await bindings.verify({ mediaId: 'not-uuid', sessionId: 's1', token }), null)
})

test('任务清理后绑定仍在（历史可播放）', async t => {
  const dir = await temp(t)
  const bindings = createMediaBindings({ dir })
  const { mediaId, token } = await bindings.create({ sessionId: 's1', modality: 'video', mediaType: 'video/mp4', attachment })
  // 模拟任务目录被清理：绑定目录独立，不受影响。
  await rm(join(dir, 'media-tasks'), { recursive: true, force: true })
  assert.ok(await bindings.verify({ mediaId, sessionId: 's1', token }))
})

test('受控补发：新 token 有效、旧 token 保持有效、跨会话拒绝', async t => {
  const dir = await temp(t)
  const bindings = createMediaBindings({ dir })
  const { mediaId, token: oldToken } = await bindings.create({ sessionId: 's1', modality: 'video', mediaType: 'video/mp4', attachment })
  const reissued = await bindings.reissue({ mediaId, sessionId: 's1' })
  assert.match(reissued.token, /^[0-9a-f]{64}$/)
  assert.notEqual(reissued.token, oldToken)
  assert.equal(reissued.record.tokenHashes.length, 2)
  assert.ok(await bindings.verify({ mediaId, sessionId: 's1', token: oldToken }), '旧 token 仍有效')
  assert.ok(await bindings.verify({ mediaId, sessionId: 's1', token: reissued.token }), '新 token 有效')
  assert.equal(await bindings.reissue({ mediaId, sessionId: 'other' }), null, '跨会话拒绝补发')
  const raw = await readFile(join(dir, 'media-bindings', mediaId + '.json'), 'utf8')
  assert.ok(!raw.includes(reissued.token) && !raw.includes(oldToken), 'token 原文不落盘')
})

test('补发不截断：多次补发后原始 token 仍有效（旧历史卡不失效）', async t => {
  const dir = await temp(t)
  const bindings = createMediaBindings({ dir })
  const { mediaId, token: original } = await bindings.create({ sessionId: 's1', modality: 'video', mediaType: 'video/mp4', attachment })
  for (let i = 0; i < 20; i++) await bindings.reissue({ mediaId, sessionId: 's1' })
  const record = await bindings.read(mediaId)
  assert.equal(record.tokenHashes.length, 21, '保留全部原始 hash，不截尾')
  assert.ok(await bindings.verify({ mediaId, sessionId: 's1', token: original }), '原始 token 多次补发后仍有效')
})
