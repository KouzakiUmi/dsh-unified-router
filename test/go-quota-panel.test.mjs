import test from 'node:test'
import assert from 'node:assert/strict'
import { buildQuotaData, registerGoQuota } from '../lib/go-quota.js'

const turn = () => new Promise(resolve => setImmediate(resolve))
const entry = (value, at = 60_000) => ({ value, at, stale: false })
const fixture = () => ({ version: 1, entries: {
  'stepfun/apikey.snapshot': entry({ quota: { status: 'ready', windows: [{ id: 'monthly-percent', remaining: 0, limit: 100 }] } }),
  'bailian-api/apikey.snapshot': entry({ hasApiKey: true }),
  'loomy/managed.snapshot': entry({ accounts: [] }),
} })
function bridge(load, options = {}) {
  let panel, stop, changed, openFile
  const ctx = {
    inject(_deps, fn) { fn({ dshGo: { panel(_id, def) { panel = def } }, effect(fn) { stop = fn() } }) },
    get(service) { if (service === 'sessions') return { get: () => ({ snapshotEvents: () => [
      { type: 'model/selection', data: { provider: 'stepfun', model: 'step-5' } },
    ] }) }; if (service === 'profileContext') return { name: 'fixture-profile' } },
    on(_event, fn) { changed = fn; return () => { changed = undefined } },
  }
  registerGoQuota(ctx, { ...options, load: file => { openFile = file; return load() } })
  const watch = target => { const events = []; const off = panel.data(target, data => events.push(data)); return { events, off, last: () => events.at(-1) } }
  return { watch, actions: panel.actions, stop, change: () => changed?.({ id: 's' }, { type: 'model/selection' }), openFile: () => openFile }
}

test('概览优先展示真读数（含零），未配置不占行；空态不建空列表或复制动作', () => {
  const page = buildQuotaData(fixture())
  assert.equal(page.summary, '1 个渠道有读数')
  assert.equal(page.rows.length, 2)
  assert.deepEqual(page.rows.map(r => r.trailing), ['0%', '—'])
  assert.match(page.rows[1].subtitle, /不支持/)
  const empty = buildQuotaData({ entries: {} })
  assert.equal(empty.rows.length, 0)
  assert.deepEqual(empty.body.map(node => node.type), ['text'])
  assert.equal(empty.actions.some(a => a.action === 'copy'), false)
  assert.equal(empty.updated, '')
})

test('大量长昵称不挤爆原生桥数据预算，摘要仍合计全部账号', async () => {
  const accounts = Array.from({ length: 90 }, (_, i) => ({ id: String(i), name: '甲'.repeat(160), plan: '乙'.repeat(80), signedIn: true, balance: 1 }))
  const host = bridge(() => ({ entries: { 'loomy/managed.snapshot': entry({ accounts }) } }))
  const s = {}; const a = host.watch(s)
  try {
    await turn(); host.actions.channel(s, { value: { provider: 'loomy' } })
    assert.equal(a.last().summary, '90 积分')
    assert.ok(Buffer.byteLength(JSON.stringify(a.last())) < 32768)
    assert.equal(a.last().body.find(n => n.type === 'list').items.at(-1).title, '其余明细')
  } finally { a.off(); host.stop() }
})

test('同一份在途快照只读一次；浏览明细与返回跟随不改变其它会话或真实模型', async () => {
  let reads = 0, resolve
  const host = bridge(() => { reads++; return new Promise(r => { resolve = r }) })
  const s = { sessionId: 's' }; const a = host.watch(s), b = host.watch({ sessionId: 'other' }), c = host.watch({})
  try {
    host.actions.refresh(s); await turn()
    assert.equal(reads, 1); assert.match(host.openFile(), /state\/fixture-profile\/dsh-unified-router\/settings\.json$/)
    resolve(fixture()); await turn()
    assert.equal(a.last().summary, '0%'); assert.equal(b.last().summary, '0%'); assert.equal(c.last().providerLabel, '全部渠道')
    host.actions.overview(s)
    assert.equal(a.last().providerLabel, '全部渠道')
    const row = a.last().body.find(n => n.type === 'list').items[1]
    host.actions.channel(s, { value: row.action.args })
    assert.equal(a.last().providerLabel, row.title); assert.equal(b.last().providerLabel, 'Step Plan')
    assert.equal(host.actions.channel(s, { value: { provider: 'not-a-channel' } }).toast, '渠道不可用')
    host.change(); assert.equal(a.last().providerLabel, row.title)
    host.actions.follow(s); assert.equal(a.last().providerLabel, 'Step Plan')
    assert.equal(reads, 1)
    a.off(); const reopened = host.watch(s); assert.equal(reopened.last().providerLabel, 'Step Plan'); reopened.off()
  } finally { a.off(); b.off(); c.off(); host.stop() }
})

test('手动重读失败保留额度与采样时刻，复制包含旧读数提示；重读成功清除错误', async () => {
  let bad = false
  const host = bridge(() => { if (bad) throw new Error('upstream-private'); return fixture() })
  const s = { sessionId: 's' }; const a = host.watch(s)
  try {
    await turn(); assert.equal(a.last().summary, '0%')
    bad = true; host.actions.refresh(s); await turn()
    const text = host.actions.copy(s).copy
    assert.match(text, /快照读取失败 · 显示上次结果/); assert.match(text, /0%/); assert.match(text, /1970\/01\/01 08:01/)
    assert.doesNotMatch(JSON.stringify(a.last()), /upstream-private/)
    bad = false; host.actions.refresh(s); await turn(); assert.doesNotMatch(host.actions.copy(s).copy, /显示上次结果/)
  } finally { a.off(); host.stop() }
})

test('仅面板可见期间定时重读；未创建快照不等于额度为零', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let reads = 0
  const host = bridge(() => { if (++reads === 1) throw Object.assign(new Error(), { code: 'ENOENT' }); return fixture() }, { interval: 100 })
  const s = { sessionId: 's' }, a = host.watch(s), b = host.watch({})
  try {
    await turn(); assert.equal(a.last().summary, '—'); assert.match(a.last().body[0].text, /尚未生成/)
    assert.equal(host.actions.copy(s).copy, undefined)
    t.mock.timers.tick(100); await turn(); assert.equal(reads, 2); assert.equal(a.last().summary, '0%')
    a.off(); t.mock.timers.tick(100); await turn(); assert.equal(reads, 3)
    b.off(); t.mock.timers.tick(300); await turn(); assert.equal(reads, 3)
  } finally { host.stop() }
})

test('卸载后即使旧读取才完成，也不再投递', async () => {
  let done
  const host = bridge(() => new Promise(r => { done = r })); const a = host.watch({ sessionId: 's' })
  await turn(); host.stop(); const count = a.events.length
  done(fixture()); await turn(); assert.equal(a.events.length, count); a.off()
})
