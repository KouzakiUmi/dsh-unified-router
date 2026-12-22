import test from 'node:test'
import assert from 'node:assert/strict'
import { buildQuotaData, registerGoQuota } from '../lib/go-quota.js'

const turn = () => new Promise(resolve => setImmediate(resolve))
const entry = (value, at = 60_000) => ({ value, at, stale: false })
const archived = ['astudio', 'loomy', 'teleagent']
const fixture = () => ({ version: 1, entries: {
  'stepfun/apikey.snapshot': entry({ quota: { status: 'ready', windows: [{ id: 'monthly-percent', remaining: 0, limit: 100 }] } }),
  'bailian-api/apikey.snapshot': entry({ hasApiKey: true }),
  // 真实升级前保存的形状：已停用渠道都已启用，且有足以在概览占一行的余额。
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

test('五类提供方关闭后不再展示或复制历史额；注册、Key、账号开关都不替代提供方开关', () => {
  const snapshot = { entries: {
    'provider.status': entry({ statuses: { trae: { closed: true } } }),
    'trae/account.list': entry({ accounts: [{ id: 'old' }] }),
    'trae/credits.balances': entry({ accounts: [{ accountId: 'old', balance: { total: 876 } }] }),
    'codearts/managed.snapshot': entry({ enabled: false, registered: true, accounts: [{ id: 'old', signedIn: true, balance: 876 }] }),
    'workbuddy/workbuddy.snapshot': entry({ enabled: false, accounts: [{ id: 'old', signedIn: true, windows: [{ name: 'Credits', unit: '积分', balance: 876 }] }] }),
    'agnes/apikey.snapshot': entry({ registerProvider: false, hasApiKey: true, providerRegistered: true, quota: { status: 'ready', balance: 876 } }),
    'sensenova-token-plan/plan.snapshot': entry({ registerProvider: false, hasApiKey: true, quota: { status: 'ready', pools: [{ name: '旧额度', grantBalance: 876 }] } }),
    'qwenwork/managed.snapshot': entry({ enabled: true, registered: false, accounts: [{ id: 'live', signedIn: true, balance: 0 }] }),
    'qianfan/apikey.snapshot': entry({ hasApiKey: false, providerRegistered: false, quota: { status: 'ready', balance: 0 } }),
  } }
  for (const stale of [false, true]) {
    for (const row of Object.values(snapshot.entries)) row.stale = stale
    const before = JSON.stringify(snapshot)
    const page = buildQuotaData(snapshot)
    assert.deepEqual(page.rows.map(r => r.action.args.provider).sort(), ['qianfan', 'qwenwork'])
    assert.equal(page.summary, '2 个渠道有读数')
    assert.doesNotMatch(page.summaryText, /876|旧额度/)
    if (stale) assert.match(page.summaryText, /显示上次结果/)
    for (const provider of ['trae', 'codearts', 'workbuddy', 'agnes', 'sensenova-token-plan']) {
      for (const navigation of [null, provider]) {
        const current = buildQuotaData(snapshot, { provider, model: '旧模型' }, navigation)
        assert.equal(current.id, 'all')
        assert.doesNotMatch(current.summaryText, /876|旧模型/)
      }
    }
    assert.equal(JSON.stringify(snapshot), before, '筛选不能篡改历史快照')
  }
})

test('面板重读后的旧导航、跟随和点击复制使用同一开关；重开不复活作废的旧导航', async () => {
  const snapshot = fixture()
  snapshot.entries['codearts/managed.snapshot'] = entry({ enabled: true, accounts: [{ id: 'old', signedIn: true, balance: 876 }] })
  const host = bridge(() => structuredClone(snapshot))
  const s = { sessionId: 's' }, a = host.watch(s)
  try {
    await turn(); host.actions.channel(s, { value: { provider: 'codearts' } })
    assert.match(host.actions.copy(s).copy, /876/)
    snapshot.entries['codearts/managed.snapshot'].value.enabled = false
    snapshot.entries['stepfun/apikey.snapshot'].value.registerProvider = false
    host.actions.refresh(s); await turn()
    assert.equal(a.last().providerLabel, '全部渠道')
    for (const provider of ['codearts', 'stepfun']) assert.equal(host.actions.channel(s, { value: { provider } }).toast, '渠道不可用')
    assert.equal(host.actions.copy(s).copy, undefined)
    snapshot.entries['codearts/managed.snapshot'].value.enabled = true
    host.actions.refresh(s); await turn()
    assert.equal(a.last().providerLabel, '全部渠道', '用户没有重新点开明细')
  } finally { a.off(); host.stop() }
})

test('Go 旧会话及旧导航不恢复已归档的渠道，MiniMax Code 模型可跟随，尚无读数时不猜积分', () => {
  const snapshot = fixture()
  snapshot.entries['minimax-code/managed.snapshot'] = entry({ accounts: [{ id: 'm', name: '测试账号', signedIn: true }] })
  for (const id of archived) {
    const overview = buildQuotaData(snapshot, { provider: id, model: 'old-model' }, id)
    assert.equal(overview.providerLabel, '全部渠道')
    assert.deepEqual(overview.rows.map(row => row.action.args.provider).sort(), ['bailian-api', 'minimax-code', 'stepfun'])
    assert.doesNotMatch(overview.summaryText, /AStudio|Loomy|TeleAgent|旧账号|9,876/i)
  }
  const selection = { provider: 'minimax-code', model: 'MiniMax-M3.1-Flash' }
  const current = buildQuotaData(snapshot, selection)
  assert.equal(current.providerLabel, 'MiniMax Code')
  assert.match(current.caption, /MiniMax-M3\.1-Flash/)
  assert.doesNotMatch(current.summaryText, /免费|0 积分/)
  assert.equal(current.hasReading, false, '尚无额度读数时不得编造积分')
  assert.doesNotMatch(current.status, /不提供额度查询/, 'MiniMax Code 已支持额度读取')
  snapshot.entries['minimax-code/managed.snapshot'].value.accounts[0].balance = 0
  const zero = buildQuotaData(snapshot, selection)
  assert.equal(zero.summary, '额度待更新', '账号积分真实为零，仍不是模型主额度')
  assert.equal(zero.hasReference, false)
  assert.deepEqual(buildQuotaData(snapshot, selection, 'minimax-code').details, [['积分合计', '0 积分']])
  const account = snapshot.entries['minimax-code/managed.snapshot'].value.accounts[0]
  delete account.balance; account.plan = 'M Plan Build'
  account.windows = [{ name: '5 小时额度', used: 40, balance: 60, limit: 100, unit: '%' }]
  const window = buildQuotaData(snapshot, {}, 'minimax-code')
  assert.equal(window.hasReading, true)
  assert.doesNotMatch(window.status, /不提供额度查询/)
})

test('统一额度：切换 MiniMax 型号、手动查看账号与复制摘要使用同一份积分范围', () => {
  const provider = 'minimax-code'
  const credit = (creditKind, balance) => ({ name: creditKind, unit: '积分', quotaRole: 'reference', creditKind, balance })
  const account = { id: 'm', signedIn: true, plan: 'M Plan Go', windows: [
    { name: '每周额度', unit: '%', balance: 77 }, { name: '5 小时额度', unit: '%', balance: 0 },
    credit('total', 13600), credit('free', 13600), credit('purchased', 0),
  ] }
  const accounts = [account], snapshot = { entries: { 'minimax-code/managed.snapshot': entry({ accounts }) } }
  const page = (model, navigation) => buildQuotaData(snapshot, { provider, model }, navigation)
  for (const model of ['MiniMax-M4', 'DeepSeek-Flash']) {
    const current = page(model)
    assert.equal(current.summary, '周 77%')
    assert.deepEqual(current.body.find(n => n.type === 'keyValue').items, [['周', '77%'], ['已购积分', '0 积分']])
    assert.match(current.summaryText, /已购积分：0 积分/)
    assert.doesNotMatch(current.summaryText, /赠送|13,600|积分合计|未核实|5 小时/)
  }
  const flash = page('MiniMax-M3.1-Flash')
  assert.equal(flash.summary, '5 小时 0% · 周 77%')
  assert.match(flash.summaryText, /赠送积分：13,600 积分/)
  assert.equal(flash.summaryText.match(/13,600/g).length, 1)
  const wallet = page('MiniMax-M4', provider)
  assert.match(wallet.summaryText, /积分合计：13,600 积分\n赠送积分 · M3\.1-Flash：13,600 积分\n已购积分 · 全模型：0 积分/)
  assert.ok(wallet.actions.some(a => a.action === 'follow'))
  assert.doesNotMatch(wallet.caption, /MiniMax-M4/)
  assert.equal(page('archived').summary, '未收录此模型')
  assert.doesNotMatch(page('archived').summaryText, /积分|未核实|77%/)
  account.windows = account.windows.slice(2)
  assert.equal(page('MiniMax-M4').summary, '套餐额度未读到')
  const overview = () => page('MiniMax-M4', 'all')
  assert.equal(overview().summary, '1 个渠道有读数')
  assert.match(overview().summaryText, /账号积分 13,600/)
  accounts.push({ ...account, id: 'm2' })
  assert.match(overview().summaryText, /2 个账号有积分读数/)
  assert.ok(overview().actions.some(a => a.action === 'copy'))
  assert.doesNotMatch(overview().summaryText, /27,200|未核实/)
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

test('落盘通知与在途读竞争：不发布旧结果、最多合并补读一次；无人订阅不读，下次打开不闪旧余额', async () => {
  let notify, reads = 0, release, block = true, bad = false
  const snapshot = fixture()
  const host = bridge(() => {
    reads++; if (bad) throw new Error('synthetic')
    return block ? new Promise(resolve => { release = resolve }) : structuredClone(snapshot)
  }, { onPublisherReady(fn) { notify = fn } })
  const s = { sessionId: 's' }, a = host.watch(s)
  try {
    await turn(); assert.equal(reads, 1)
    const pending = [notify(), notify()]
    snapshot.entries['stepfun/apikey.snapshot'].value.registerProvider = false
    block = false; release(fixture()); await Promise.all(pending)
    assert.equal(reads, 2)
    assert.equal(a.last().providerLabel, '全部渠道'); assert.ok(a.events.every(data => data.summary !== '0%'))
    snapshot.entries['stepfun/apikey.snapshot'].value.registerProvider = true
    await notify(); assert.equal(a.last().summary, '0%')
    bad = true; await notify(); assert.match(host.actions.copy(s).copy, /显示上次结果/)
    a.off(); const before = reads; bad = false; snapshot.entries['stepfun/apikey.snapshot'].value.registerProvider = false
    await notify(); assert.equal(reads, before)
    const b = host.watch(s); assert.equal(b.last().summary, '—'); await turn()
    assert.ok(b.events.every(data => data.summary !== '0%')); b.off()
  } finally { a.off(); host.stop(); assert.equal(notify, null) }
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
