import test from 'node:test'
import assert from 'node:assert/strict'
import { buildQuotaData, registerGoQuota } from '../lib/go-quota.js'

const turn = () => new Promise(resolve => setImmediate(resolve))
const entry = (value, at = 60_000) => ({ value, at, stale: false })
const archived = ['astudio']
const fixture = () => ({ version: 1, entries: {
  'stepfun/apikey.snapshot': entry({ quota: { status: 'ready', windows: [{ id: 'monthly-percent', remaining: 0, limit: 100 }] } }),
  'bailian-api/apikey.snapshot': entry({ hasApiKey: true }),
  // 真实升级前保存的形状：两个旧渠道都已启用，且有足以在概览占一行的余额。
  ...Object.fromEntries(archived.map(id => [`${id}/managed.snapshot`, entry({ enabled: true, registered: true,
    accounts: [{ id: `${id}-a`, name: '旧账号', signedIn: true, enabled: true, balance: 9876, unit: '积分' }] })])),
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

test('Go 旧会话及旧导航不恢复已归档的渠道，MiniMax Code 模型可跟随但无额度不猜读数', () => {
  const snapshot = fixture()
  snapshot.entries['minimax-code/managed.snapshot'] = entry({ accounts: [{ id: 'm', name: '测试账号', signedIn: true }] })
  for (const id of archived) {
    const overview = buildQuotaData(snapshot, { provider: id, model: 'old-model' }, id)
    assert.equal(overview.providerLabel, '全部渠道')
    assert.deepEqual(overview.rows.map(row => row.action.args.provider).sort(), ['bailian-api', 'minimax-code', 'stepfun'])
    assert.doesNotMatch(overview.summaryText, /AStudio|旧账号|9,876/i)
  }
  const selection = { provider: 'minimax-code', model: 'MiniMax-M3.1-Flash' }
  const current = buildQuotaData(snapshot, selection)
  assert.equal(current.providerLabel, 'MiniMax Code')
  assert.match(current.caption, /MiniMax-M3\.1-Flash/)
  assert.doesNotMatch(current.summaryText, /免费|0 积分/)
  assert.equal(current.hasReading, false, '有账号但无公开额度读数，不得编造积分')
  assert.match(current.status, /不提供额度查询/)
  snapshot.entries['minimax-code/managed.snapshot'].value.accounts[0].balance = 0
  const zero = buildQuotaData(snapshot, selection)
  assert.equal(zero.summary, '0 积分')
  assert.doesNotMatch(zero.status, /不提供额度查询/)
  const account = snapshot.entries['minimax-code/managed.snapshot'].value.accounts[0]
  delete account.balance
  for (const [field, expected] of [['balance', '剩余 0 次'], ['amount', '已用 0 次'], ['limit', '上限 0 次']]) {
    account.windows = [{ name: '测试窗口', unit: '次', [field]: 0 }]
    const window = buildQuotaData(snapshot, {}, 'minimax-code')
    assert.equal(window.hasReading, true)
    assert.equal(window.summary, expected)
    assert.doesNotMatch(window.status, /不提供额度查询/)
  }
})

test('大量长昵称不挤爆原生桥数据预算，摘要仍合计全部账号', async () => {
  const accounts = Array.from({ length: 90 }, (_, i) => ({ id: String(i), name: '甲'.repeat(160), plan: '乙'.repeat(80), signedIn: true, balance: 1 }))
  const host = bridge(() => ({ entries: { 'qwenwork/managed.snapshot': entry({ accounts }) } }))
  const s = {}; const a = host.watch(s)
  try {
    await turn(); host.actions.channel(s, { value: { provider: 'qwenwork' } })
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
    assert.equal(reads, 1); assert.match(host.openFile(), /state[\\/]fixture-profile[\\/]dsh-unified-router[\\/]settings\.json$/)
    resolve(fixture()); await turn()
    assert.equal(a.last().summary, '0%'); assert.equal(b.last().summary, '0%'); assert.equal(c.last().providerLabel, '全部渠道')
    host.actions.overview(s)
    assert.equal(a.last().providerLabel, '全部渠道')
    const row = a.last().body.find(n => n.type === 'list').items[1]
    host.actions.channel(s, { value: row.action.args })
    assert.equal(a.last().providerLabel, row.title); assert.equal(b.last().providerLabel, 'Step Plan')
    for (const provider of [...archived, 'not-a-channel']) {
      assert.equal(host.actions.channel(s, { value: { provider } }).toast, '渠道不可用')
      assert.equal(a.last().providerLabel, row.title, '旧导航动作不应离开当前明细')
    }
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
