import test from 'node:test'
import assert from 'node:assert/strict'
import { createQuotaReporter } from '../lib/quota-reporter.js'

const now = () => 1_800_000_000_000
const key = 'qwenwork/managed.snapshot', source = 'unified-router-qwenwork'
const entry = balance => ({ at: now(), value: { accounts: [{ id: 'one', name: '私有备注', balance, signedIn: true }] } })

function fixture(t) {
  const sent = [], revoked = [], warnings = [], live = new Map(), entries = { [key]: entry(3) }
  let active = true, reads = 0
  const target = {
    listIngest: () => ({ sources: [...live].map(([source, receivedAt]) => ({ source, receivedAt })) }),
    ingest(p) { sent.push(p); live.set(p.source, p.receivedAt); return { ok: true } },
    revokeIngest(id) { revoked.push(id); live.delete(id); return { ok: true } },
  }
  const reporter = createQuotaReporter({ enabled: () => active, service: () => target, now,
    peek: id => { reads++; return entries[id] }, logger: { warn: msg => warnings.push(msg) } })
  t.after(() => reporter.dispose())
  return { reporter, target, live, entries, sent, revoked, warnings, reads: () => reads,
    enable(value) { active = value; return reporter.configure() } }
}

test('相同快照不重复写入；新读数、主动清卡和重新开启均会补报，关闭只撤本插件的卡', async t => {
  const f = fixture(t)
  f.live.set('unified-router-another-plugin', now())
  await f.reporter.request(); await f.reporter.request()
  assert.equal(f.sent.length, 1)
  f.entries[key] = entry(0)
  await f.reporter.request()
  assert.deepEqual(f.sent.map(row => row.quotas[0].amount.value), [3, 0])
  f.live.delete(source)
  await f.reporter.request()
  assert.equal(f.sent.length, 3)
  const reads = f.reads()
  await f.enable(false); await f.reporter.request()
  assert.equal(f.reads(), reads, '关闭后不再读取任何额度')
  assert.deepEqual(f.revoked, [source])
  assert.deepEqual([...f.live.keys()], ['unified-router-another-plugin'])
  await f.enable(true)
  assert.equal(f.sent.length, 4)
})

test('同一轮单源拒收或抛出不阻断其余渠道，失败不记成功、错误不回显账号或外部原文', async t => {
  const f = fixture(t), send = f.target.ingest
  f.entries['trae/credits.balances'] = { at: now(), value: { accounts: [{ accountId: 'a', balance: { total: 10 } }] } }
  f.entries['codearts/managed.snapshot'] = entry(5)
  f.target.ingest = p => {
    if (p.source === 'unified-router-trae') throw new Error('PRIVATE')
    if (p.source === 'unified-router-codearts') return { ok: false, error: 'PRIVATE' }
    return send(p)
  }
  await f.reporter.request()
  assert.deepEqual(f.sent.map(p => p.source), [source])
  await f.reporter.request()
  assert.equal(f.warnings.length, 2)
  assert.doesNotMatch(JSON.stringify([f.sent, f.warnings]), /PRIVATE|私有备注/)
  f.target.ingest = send
  await f.reporter.request()
  assert.equal(f.sent.length, 3)
})

test('已接收更新的采样不倒退；未确认撤回可以重试，其他来源不受阻', async t => {
  const f = fixture(t), revoke = f.target.revokeIngest
  f.entries[key].at -= 1_000
  f.live.set(source, now())
  f.live.set('unified-router-codearts', now())
  await f.reporter.request()
  assert.deepEqual(f.sent, [])
  f.target.revokeIngest = id => id === source ? { ok: false, error: 'PRIVATE' } : revoke(id)
  await f.enable(false)
  assert.deepEqual([...f.live.keys()], [source])
  f.target.revokeIngest = revoke
  await f.reporter.request()
  assert.equal(f.live.size, 0)
  assert.doesNotMatch(f.warnings.join(''), /PRIVATE/)
})

test('上报在途时关闭，迟到的旧摘要完成后仍会撤回；不会继续发后一个渠道', async t => {
  const f = fixture(t), send = f.target.ingest, gate = Promise.withResolvers(), began = Promise.withResolvers()
  f.entries['quwork/managed.snapshot'] = entry(9)
  f.target.ingest = async p => { began.resolve(); await gate.promise; return send(p) }
  const job = f.reporter.request()
  await began.promise
  const off = f.enable(false)
  gate.resolve()
  await Promise.all([job, off])
  assert.deepEqual(f.sent.map(p => p.source), [source])
  assert.deepEqual(f.revoked, [source])
  assert.equal(f.live.size, 0)
})

test('发布多份快照只使用最后一份，非额度资源与卸载后的更新不触发上报', async t => {
  const f = fixture(t), send = f.target.ingest, sent = Promise.withResolvers()
  f.target.ingest = p => { sent.resolve(); return send(p) }
  f.reporter.changed('qwenwork/managed.models')
  f.reporter.changed(key)
  f.entries[key] = entry(77)
  f.reporter.changed(key)
  const fallback = setTimeout(() => sent.reject(new Error('未收到快照变更')), 3000)
  try { await sent.promise } finally { clearTimeout(fallback) }
  assert.deepEqual(f.sent.map(p => p.quotas[0].amount.value), [77])
  f.reporter.dispose()
  f.entries[key] = entry(88)
  await f.reporter.request()
  assert.equal(f.sent.length, 1)
})
