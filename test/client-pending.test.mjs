import test from 'node:test'
import assert from 'node:assert/strict'
import { createPendingTracker } from '../src/client/store/pending.js'

test('非阻塞 pending 可防重复提交但不计入全局 busy', () => {
  const events = []
  const pending = createPendingTracker((map, busy) => events.push({ map, busy }))
  const releaseRoute = pending.enterNonBlocking('route:loomy')

  assert.deepEqual(pending.snapshot(), { 'route:loomy': true })
  assert.equal(pending.has('route:loomy'), true)
  assert.equal(pending.hasAny(), false)
  assert.deepEqual(events.at(-1), { map: { 'route:loomy': true }, busy: false })

  const releaseWrite = pending.enter('models:loomy')
  assert.equal(pending.hasAny(), true)
  releaseRoute()
  assert.equal(pending.has('route:loomy'), false)
  assert.equal(pending.hasAny(), true, '释放非阻塞域不能清掉仍在途的阻塞写操作')
  releaseWrite()
  assert.equal(pending.hasAny(), false)
  assert.deepEqual(pending.snapshot(), {})
})

test('同一 scope 的阻塞与非阻塞操作分别计数', () => {
  const pending = createPendingTracker()
  const releaseWaiting = pending.enterNonBlocking('login:loomy')
  const releaseWrite = pending.enter('login:loomy')
  assert.equal(pending.hasAny(), true)

  releaseWaiting()
  assert.equal(pending.has('login:loomy'), true)
  assert.equal(pending.hasAny(), true)
  releaseWrite()
  assert.equal(pending.has('login:loomy'), false)
  assert.equal(pending.hasAny(), false)
})
