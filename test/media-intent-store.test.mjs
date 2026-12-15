import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMediaIntentStore } from '../lib/media-intent-store.js'

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'media-intent-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
const base = { provider: 'fixture', sessionId: 'session-1', rootCallId: 'root-1', callId: 'call-1', modality: 'video', model: 'vid-1', promptHash: 'a'.repeat(64), credentialScope: 'scope-a' }

test('提交前预留：先落盘 submitting，分配 mediaId 与幂等键', async t => {
  const dir = await temp(t)
  const store = createMediaIntentStore({ dir })
  const { record, created } = await store.reserve(base)
  assert.equal(created, true)
  assert.equal(record.state, 'submitting')
  assert.match(record.id, /^[0-9a-f-]{36}$/)
  assert.match(record.idempotencyKey, /^[0-9a-f-]{36}$/)
  const raw = JSON.parse(await readFile(store.location(base.provider, base.sessionId, base.rootCallId).path, 'utf8'))
  assert.equal(raw.state, 'submitting')
  assert.ok(!JSON.stringify(raw).includes('sk-'), '不得落 Key')
})

test('同 rootCallId 重入返回同一 mediaId，不第二次预留', async t => {
  const dir = await temp(t)
  const store = createMediaIntentStore({ dir })
  const first = await store.reserve(base)
  const second = await store.reserve(base)
  assert.equal(second.created, false)
  assert.equal(second.record.id, first.record.id)
  assert.equal(second.record.idempotencyKey, first.record.idempotencyKey)
})

test('并发预留只有一个创建者（排他 link）', async t => {
  const dir = await temp(t)
  const store = createMediaIntentStore({ dir })
  const results = await Promise.all(Array.from({ length: 5 }, () => store.reserve(base)))
  assert.equal(results.filter(r => r.created).length, 1)
  assert.equal(new Set(results.map(r => r.record.id)).size, 1)
})

test('回执先落盘再轮询；结果不明转 submission-unknown', async t => {
  const dir = await temp(t)
  const store = createMediaIntentStore({ dir })
  await store.reserve(base)
  const submitted = await store.markSubmitted(base.provider, base.sessionId, base.rootCallId, 'remote-9')
  assert.equal(submitted.state, 'pending')
  assert.equal(submitted.remoteTaskId, 'remote-9')
  await store.reserve({ ...base, rootCallId: 'root-2' })
  const unknown = await store.markUnknown(base.provider, base.sessionId, 'root-2')
  assert.equal(unknown.state, 'submission-unknown')
})

test('重启恢复列出 submitting；0600/0700 权限', async t => {
  const dir = await temp(t)
  const store = createMediaIntentStore({ dir })
  await store.reserve(base)
  await store.reserve({ ...base, rootCallId: 'root-2' })
  await store.markSubmitted(base.provider, base.sessionId, 'root-2', 'remote-2')
  const submitting = await store.listSubmitting()
  assert.deepEqual(submitting.map(r => r.rootCallId), ['root-1'])
  const { stat } = await import('node:fs/promises')
  const path = store.location(base.provider, base.sessionId, base.rootCallId).path
  assert.equal((await stat(path)).mode & 0o777, 0o600)
})

test('顶层 call 预留（不含 provider）：排他创建、重入返回胜者、固定首渠道', async t => {
  const dir = await temp(t)
  const store = createMediaIntentStore({ dir })
  assert.equal(await store.readCall('session-1', 'root-1'), null)
  const first = await store.reserveCall({ sessionId: 'session-1', rootCallId: 'root-1', provider: 'fixture', model: 'vid-1', credentialScope: 'scope-a', promptHash: 'a'.repeat(64) })
  assert.equal(first.created, true)
  assert.equal(first.record.provider, 'fixture')
  // 并发竞争只有一个创建者；重入读到胜者固定的渠道。
  const raced = await Promise.all(Array.from({ length: 4 }, () => store.reserveCall({ sessionId: 'session-1', rootCallId: 'root-1', provider: 'fixture2', model: 'vid-1', credentialScope: 'scope-b', promptHash: 'a'.repeat(64) })))
  assert.equal(raced.filter(r => r.created).length, 0, '已存在不再创建')
  assert.ok(raced.every(r => r.record.provider === 'fixture'), '重入固定首渠道')
  const read = await store.readCall('session-1', 'root-1')
  assert.equal(read.provider, 'fixture')
  assert.equal(read.credentialScope, 'scope-a')
})
