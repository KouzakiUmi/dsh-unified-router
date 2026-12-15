import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMediaTaskStore } from '../lib/media-task-store.js'

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'media-task-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
const base = { provider: 'fixture', credentialScope: 'scope-a', sessionId: 'session-1', rootCallId: 'root-1', model: 'vid-1', promptHash: 'a'.repeat(64) }
const uuid = () => 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16) })

test('创建 submitting 任务，原子更新带 revision', async t => {
  const dir = await temp(t)
  const store = createMediaTaskStore({ dir })
  const id = uuid()
  const { record, created } = await store.create({ ...base, id, state: 'submitting' })
  assert.equal(created, true)
  assert.equal(record.revision, 0)
  const pending = await store.update('fixture', 'scope-a', id, { state: 'pending', remoteTaskId: 'remote-1' }, { expectedRevision: 0 })
  assert.equal(pending.state, 'pending')
  assert.equal(pending.revision, 1)
  const raw = JSON.parse(await readFile(store.taskPath('fixture', 'scope-a', id), 'utf8'))
  assert.ok(!JSON.stringify(raw).includes('sk-') && !raw.downloadUrl, '不落 Key / 签名 URL')
})

test('version 防迟到：expectedRevision 不符拒绝；终态不可回退', async t => {
  const dir = await temp(t)
  const store = createMediaTaskStore({ dir })
  const id = uuid()
  await store.create({ ...base, id, state: 'pending' })
  await store.update('fixture', 'scope-a', id, { state: 'running' }, { expectedRevision: 0 })
  await store.update('fixture', 'scope-a', id, { state: 'downloading' }, { expectedRevision: 1 })
  await assert.rejects(store.update('fixture', 'scope-a', id, { state: 'pending' }, { expectedRevision: 0 }), /迟到/)
  const done = await store.update('fixture', 'scope-a', id, { state: 'done', attachment: { attachmentId: 'sha256:' + 'c'.repeat(64), bytes: 10 }, mediaType: 'video/mp4' }, { expectedRevision: 2 })
  assert.equal(done.state, 'done')
  await assert.rejects(store.update('fixture', 'scope-a', id, { state: 'running' }, { expectedRevision: 3 }), /非法任务状态转换/)
})

test('done 必须带附件；非法转换拒绝', async t => {
  const dir = await temp(t)
  const store = createMediaTaskStore({ dir })
  const id = uuid()
  await store.create({ ...base, id, state: 'downloading' })
  await assert.rejects(store.update('fixture', 'scope-a', id, { state: 'done' }, { expectedRevision: 0 }), /必须带媒体附件/)
  const id2 = uuid()
  await store.create({ ...base, id: id2, state: 'pending' })
  await assert.rejects(store.update('fixture', 'scope-a', id2, { state: 'submitting' }, { expectedRevision: 0 }), /非法任务状态转换/)
})

test('单任务在途操作合并', async t => {
  const dir = await temp(t)
  const store = createMediaTaskStore({ dir })
  let calls = 0
  const fn = async () => { calls++; await new Promise(r => setTimeout(r, 20)); return 'ok' }
  const [a, b] = await Promise.all([store.merge('t1', fn), store.merge('t1', fn)])
  assert.equal(a, 'ok'); assert.equal(b, 'ok'); assert.equal(calls, 1)
  await store.merge('t1', fn)
  assert.equal(calls, 2, '在途结束后新调用重新执行')
})

test('保留策略：只淘汰可清理终态，活跃满额拒绝新建', async t => {
  const dir = await temp(t)
  const store = createMediaTaskStore({ dir, maxPerScope: 3 })
  const ids = []
  for (let i = 0; i < 3; i++) {
    const id = uuid(); ids.push(id)
    await store.create({ ...base, id, state: 'downloading' })
    await store.update('fixture', 'scope-a', id, { state: 'done', attachment: { attachmentId: 'sha256:' + 'c'.repeat(64), bytes: 1 }, mediaType: 'video/mp4' }, { expectedRevision: 0 })
  }
  // 满额但都是可清理终态 → 淘汰最旧，新建成功
  const newId = uuid()
  const { created } = await store.create({ ...base, id: newId, state: 'pending' })
  assert.equal(created, true)
  // 现在都是活跃 → 满额拒绝
  const id2 = uuid()
  await store.create({ ...base, id: id2, state: 'pending' })
  const id3 = uuid()
  await store.create({ ...base, id: id3, state: 'pending' })
  await assert.rejects(store.create({ ...base, id: uuid(), state: 'pending' }), /活跃媒体任务已满/)
})

test('重启恢复与跨作用域查找', async t => {
  const dir = await temp(t)
  const store = createMediaTaskStore({ dir })
  const id = uuid()
  await store.create({ ...base, id, state: 'running', remoteTaskId: 'remote-1' })
  const recoverable = await store.listRecoverable()
  assert.ok(recoverable.some(r => r.id === id))
  assert.equal((await store.findById(id)).id, id)
  assert.equal((await store.listAllSession('session-1')).length, 1)
  assert.equal((await store.listAllSession('other')).length, 0)
})

test('状态表补 submitting→interrupted、downloading→running（URL 过期重查）', async t => {
  const dir = await temp(t)
  const store = createMediaTaskStore({ dir })
  const id = uuid()
  await store.create({ ...base, id, state: 'submitting' })
  const interrupted = await store.update('fixture', 'scope-a', id, { state: 'interrupted', phase: 'auth-changed' }, { expectedRevision: 0 })
  assert.equal(interrupted.state, 'interrupted')
  const id2 = uuid()
  await store.create({ ...base, id: id2, state: 'downloading' })
  const running = await store.update('fixture', 'scope-a', id2, { state: 'running' }, { expectedRevision: 0 })
  assert.equal(running.state, 'running', '下载 URL 过期回 running 重查')
})

test('容量预留按 credentialScope 串行：并发新建不超额', async t => {
  const dir = await temp(t)
  const store = createMediaTaskStore({ dir, maxPerScope: 3 })
  const results = await Promise.all(Array.from({ length: 6 }, () => store.create({ ...base, id: uuid(), state: 'pending' }).catch(e => ({ error: e.message }))))
  const created = results.filter(r => r.created).length
  const rejected = results.filter(r => r.error).length
  assert.equal(created, 3, '最多 3 条活跃')
  assert.equal(rejected, 3, '超额拒绝')
})
