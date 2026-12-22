import test from 'node:test'
import assert from 'node:assert/strict'
import { CHANNEL_SPECS } from '../lib/channel-specs.js'
import { channelFor, isUnifiedRaccoon, timeText } from '../lib/go-quota/channels.js'
import { buildQuotaData } from '../lib/go-quota/panel.js'

// 所有样本均为内存中的公开快照，没有文件、RPC 或凭据依赖。
const doc = values => ({ version: 1, entries: Object.fromEntries(Object.entries(values).map(([k, value]) => [k, { at: 9000, value }])) })
const acc = (id, props = {}) => ({ id, name: id, signedIn: true, ...props })
const managed = (id, accounts) => doc({ [`${id}/managed.snapshot`]: { accounts } })
const buddy = accounts => doc({ 'workbuddy/workbuddy.snapshot': { accounts } })
const api = (id, value) => doc({ [`${id}/apikey.snapshot`]: value })

test('按规格分派并识别按量渠道的能力、配置状态与真实零用量', () => {
  for (const spec of CHANNEL_SPECS) {
    const empty = channelFor(null, spec.id)
    assert.equal(empty.title, spec.title)
    assert.equal(empty.hasReading, false)
    assert.equal(empty.configured, false)
    assert.deepEqual(empty.details, [])
    if (spec.kind === 'apikey' && !spec.capabilities.quota) {
      const ready = channelFor(api(spec.id, { hasApiKey: true }), spec.id)
      assert.equal(ready.configured, true)
      assert.equal(ready.hasReading, false)
      assert.match(ready.status, /不支持额度查询/)
      const withUsage = channelFor(api(spec.id, { hasApiKey: true, balance: { used: 0, limit: 10, unit: 'USD' } }), spec.id)
      assert.equal(withUsage.summary, '100%')
    }
  }
})

test('Raccoon 独立模式按套餐取账号；统一免费面合计，旧订阅面仍仅订阅', () => {
  const snapshot = doc({ 'raccoon/account.list': { accounts: [
    { id: 'f', plan: 'free' }, { id: 'p', plan: 'pro' }, { id: 'u', plan: 'unknown' }, { id: 'd', enabled: false },
  ] }, 'raccoon/credits.balances': { accounts: [0, 20, 5, 35].map((total, i) => ({ accountId: 'fpud'[i], updatedAt: (i+1)*100, balance: { total } })) } })
  const free = channelFor(snapshot, 'raccoon')
  assert.equal(free.summary, '5 积分')
  assert.deepEqual(free.accounts.map(a => a.subtitle), ['体验版', '套餐未知'])
  assert.equal(free.at, 100)
  assert.equal(channelFor(snapshot, 'raccoon-pro').summary, '20 积分')
  snapshot.entries['automation/automation.status'] = { value: { config: { raccoonUnifiedModels: true } } }
  assert.ok(isUnifiedRaccoon(snapshot))
  assert.equal(channelFor(snapshot, 'raccoon').summary, '25 积分')
  assert.equal(channelFor(snapshot, 'raccoon-pro').summary, '20 积分')
  snapshot.entries['automation/automation.status'].value.unifiedModelProviders = []
  assert.equal(isUnifiedRaccoon(snapshot), false)
})

test('Raccoon 共用账号池不共用开关，旧订阅会话不能看已经关闭的面', () => {
  const values = { 'provider.status': { statuses: { raccoon: { closed: true }, 'raccoon-pro': { closed: false } } },
    'raccoon/account.list': { accounts: [{ id: 'f', plan: 'free' }, { id: 'p', plan: 'pro' }] },
    'raccoon/credits.balances': { accounts: [{ accountId: 'f', total: 877 }, { accountId: 'p', total: 33 }] } }
  const overview = () => buildQuotaData(doc(values)), statuses = values['provider.status'].statuses
  assert.deepEqual(overview().rows.map(r => [r.action.args.provider, r.trailing]), [['raccoon-pro', '33 积分']])
  statuses.raccoon.closed = false; statuses['raccoon-pro'].closed = true
  assert.equal(buildQuotaData(doc(values), { provider: 'raccoon-pro', model: '旧订阅模型' }).id, 'all')
  assert.equal(channelFor(doc(values), 'raccoon-pro').hasReading, false)
  assert.deepEqual(overview().rows.map(r => [r.action.args.provider, r.trailing]), [['raccoon', '877 积分']])
  values['automation/automation.status'] = { config: { raccoonUnifiedModels: true }, unifiedModelProviders: ['raccoon'] }
  assert.deepEqual(overview().rows.map(r => [r.action.args.provider, r.trailing]), [['raccoon', '910 积分']])
})

test('MiniMax 按型号及档位展示真实主窗；旧钱包、新赠分与购买均不替代主额度', () => {
  const id = 'minimax-code', flash = 'MiniMax-M3.1-Flash', m4 = 'MiniMax-M4', reset = new Date(Date.now() + 3_600_000).toISOString()
  const windows = [
    { name: '5 小时额度', unit: '%', balance: 0, limit: 100, resetsAt: reset },
    { name: '每周额度', unit: '%', balance: 80, limit: 100 },
    { name: '积分', balance: 400, unit: '积分', display: '赠送 400' },
  ]
  const channel = (model, ws = windows, plan = 'M Plan Build') => channelFor(managed(id, [acc('one', { plan, windows: ws, balance: 400, unit: '积分', updatedAt: 1234 })]), id, model)
  const week = channel(m4), both = channel(flash), all = channel('')
  assert.deepEqual([week.summary, week.percent, both.summary, both.percent], ['周 80%', 80, '5 小时 0% · 周 80%', 0])
  assert.doesNotMatch(JSON.stringify(week.details), /5 小时|签到赠/)
  assert.match(JSON.stringify(all.details), /5 小时 · M3\.1-Flash/); assert.match(JSON.stringify(all.details), /周 · 全模型/)
  assert.ok(all.details.some(([k, v]) => k === '积分合计' && v === '400 积分')); assert.doesNotMatch(JSON.stringify(all.details), /签到赠|未核实/)
  assert.ok(both.details.some(([k, v]) => k.endsWith('重置') && v === timeText(reset))); assert.equal(both.at, 1234)
  const expired = channel(m4, [windows[0], { ...windows[1], balance: 0, resetsAt: '2000-01-01T12:00:00Z' }, windows[2]])
  assert.deepEqual([expired.hasReading, expired.percent, expired.summary], [false, null, '套餐额度未读到'])
  assert.doesNotMatch(JSON.stringify(expired.details), /0%|400 积分/)
  assert.equal(channel(flash, windows, 'M Plan Scale').summary, '周 80%')
  assert.equal(channel(m4, []).summary, '套餐额度未读到')
  assert.equal(channel(m4, []).hasReading, false); assert.doesNotMatch(JSON.stringify(channel(m4, []).details), /400 积分/)
  assert.equal(channel('', windows, '未订阅套餐').summary, '未订阅套餐')
  const unlimited = channel(m4, [{ name: '每周额度', unit: '%', display: '不限量' }])
  assert.deepEqual([unlimited.summary, unlimited.percent, unlimited.hasReading], ['周 不限量', null, true])
  const reference = (creditKind, balance) => ({ name: creditKind, unit: '积分', quotaRole: 'reference', creditKind, balance })
  const scoped = [...windows.slice(0, 2), reference('free', 400), reference('purchased', 0), reference('checkin', 35)]
  assert.match(JSON.stringify(channel(flash, scoped).details), /签到赠分.*35 积分/)
  assert.doesNotMatch(JSON.stringify(channel(m4, scoped).details), /签到赠分/)
  assert.match(JSON.stringify(channel(m4, scoped).details), /已购积分.*0 积分/)
})

test('ID 优先：重名异号、重名的无 ID 行、停用的重名账号均不得顶替', () => {
  const snapshot = doc({ 'trae/account.list': { accounts: [
    { id: 'a', nickname: '甲' }, { id: 'b', nickname: '乙' }, { id: 'c', nickname: '同名' }, { id: 'd', nickname: '同名', enabled: false },
  ] }, 'trae/credits.balances': { accounts: [
    { accountId: 'a', nickname: '乙', balance: { total: 4 } }, { accountId: 'x', nickname: '乙', total: 98 }, { nickname: '同名', total: 999 },
  ] } })
  const view = channelFor(snapshot, 'trae')
  assert.equal(view.summary, '4 积分')
  assert.deepEqual(view.accounts.map(a => a.trailing), ['4 积分', '—', '—'])
  assert.match(view.status, /仅合计/)
})

test('读数缺失不参与合计；有 0 积分的旧读数保留采样时间与部分失败提示', () => {
  const rows = [acc('old', { balance: 0, updatedAt: 2000, error: 'upstream_error' }), acc('fresh', { balance: 30, updatedAt: 3000 }), acc('unknown', { updatedAt: 10 })]
  const view = channelFor(managed('qwenwork', rows), 'qwenwork')
  assert.equal(view.summary, '30 积分')
  assert.equal(view.percent, null)
  assert.equal(view.at, 2000)
  assert.equal(view.hasReading, true)
  assert.match(view.status, /部分账号读取失败/)
  assert.match(view.status, /显示上次结果/)
  assert.match(view.status, /仅合计/)
  const none = channelFor(managed('qwenwork', [acc('empty', { error: 'raw fixture error', balance: '', windows: [{ name: '无读数', amount: null, limit: null, used: null }] })]), 'qwenwork')
  assert.deepEqual([none.hasReading, none.configured, none.summary, none.at, none.details], [false, true, '—', null, []])
  assert.match(none.status, /读取失败/)
  assert.doesNotMatch(JSON.stringify(none), /raw fixture error/)
  const disabled = channelFor(managed('qwenwork', [acc('d', { enabled: false, balance: 50 })]), 'qwenwork')
  assert.deepEqual([disabled.configured, disabled.hasReading], [true, false])
})

test('十个账号的合计对应十个明细；失败行没有原采样时间则不报整池更新时间', () => {
  const accounts = Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, nickname: `账号${i}` }))
  const balances = accounts.map(({ id }, i) => ({ accountId: id, updatedAt: 2000 + i, total: 1 }))
  balances[0] = { accountId: 'a0', balance: { total: 0 }, error: true, updatedAt: null }
  const view = channelFor(doc({ 'trae/account.list': { accounts }, 'trae/credits.balances': { accounts: balances } }), 'trae')
  assert.equal(view.summary, '9 积分')
  assert.equal(view.accounts.length, 10)
  assert.equal(view.at, null)
  assert.match(view.status, /上次结果/)
})

test('WorkBuddy 按模型选窗，Total + Prepaid 不重复累计构成项，Token 不冒充积分', () => {
  const credit = (name, balance, aside = false) => ({ name, balance, unit: 'credits', notModels: ['free'], aside })
  const snapshot = buddy([acc('a', { windows: [credit('Total credits', 100), credit('Credits', 70, true), credit('Extra credits', 30, true), credit('Prepaid credits', 15, true),
    { name: 'Token', used: 25, models: ['free'] }, { name: '其他', used: 100, models: ['another'] }] })])
  assert.equal(channelFor(snapshot, 'workbuddy', 'paid').summary, '115 积分')
  const free = channelFor(snapshot, 'workbuddy', 'free')
  assert.equal(free.summary, '75%')
  assert.doesNotMatch(JSON.stringify(free.details), /credits|积分|其他/i)
  const missing = channelFor(buddy([acc('a', { windows: [credit('Total credits', null)] })]), 'workbuddy', 'paid')
  assert.equal(missing.summary, '—')
  assert.equal(missing.hasReading, false)
})

test('CodeArts 目录缺项时分列账号两池，不替当前模型指定扣费池；免费 0% 仍是已知读数', () => {
  const snapshot = managed('codearts', [acc('a', { balance: 800, windows: [
    { name: '总积分包', balance: 800, limit: 900 }, { name: '免费日额度', used: 100 },
  ] })])
  snapshot.entries['codearts/managed.models'] = { value: { models: [{ id: 'free', free: true }, { id: 'paid', free: false }, { id: 'uncertain' }] } }
  for (const model of ['uncertain', 'new']) {
    const value = channelFor(snapshot, 'codearts', model)
    assert.deepEqual([value.summary, value.hasReading, value.hasReference, value.percent], ['账号额度', false, true, null])
    assert.deepEqual(value.details, [['免费日额度 · 剩余', '0%'], ['总积分包 · 剩余积分', '800'], ['总积分包 · 总额积分', '900']])
    const page = buildQuotaData(snapshot, { provider: 'codearts', model })
    assert.ok(page.actions.some(a => a.action === 'copy'))
    assert.doesNotMatch(page.summaryText, /未知|未核实/)
  }
  const free = channelFor(snapshot, 'codearts', 'free')
  assert.deepEqual([free.summary, free.percent, free.hasReading], ['0%', 0, true])
  assert.equal(channelFor(snapshot, 'codearts', 'paid').summary, '800 积分')
})

test('商汤只读匹配的池，专属优先；控制台采样时间不使用快照写入时间', () => {
  const id = 'sensenova-token-plan'
  const snapshot = doc({ [`${id}/plan.snapshot`]: { quota: { status: 'ready', updatedAt: 1000, pools: [
    { name: '通用池', modelIds: ['m'], window5h: { remaining: 0, limit: 100 } },
    { name: '专属池', poolType: 'dedicated', modelIds: ['m'], window5h: { remaining: 25, limit: 100 } },
  ] } } })
  const match = channelFor(snapshot, id, 'm'), other = channelFor(snapshot, id, 'new')
  assert.deepEqual([match.summary, match.at], ['25%', 1000])
  assert.deepEqual([other.summary, other.hasReading, other.configured, other.details], ['—', false, true, []])
  assert.match(other.status, /没有匹配/)
})

test('API 匹配模型赠送额度；重置从 quota.updatedAt 起算，元信息不冒充读数', () => {
  const id = 'unisound', value = { hasApiKey: true, quota: { status: 'ready', updatedAt: 60000, plan: 'Pro',
    windows: [{ id: 'window-points', limit: 100, used: 20, resetInMs: 60000 }],
    gifts: [{ modelId: 'm', remaining: 0, unit: 'TOKEN' }, { modelId: 'x', remaining: 12345, unit: 'TOKEN' }] } }
  const view = channelFor(api(id, value), id, 'm')
  assert.equal(view.summary, '80%')
  assert.equal(view.at, 60000)
  assert.deepEqual(view.details.slice(-2), [['重置', timeText(120000)], ['模型赠送额度', '0 Token']])
  const all = buildQuotaData(api(id, value), { provider: id, model: 'm' }, id)
  assert.deepEqual(all.details.slice(-2), [['m · 赠送额度', '0 Token'], ['x · 赠送额度', '12,345 Token']])
  assert.doesNotMatch(buildQuotaData(api(id, value), { provider: id, model: 'm' }).summaryText, /12,345/)
  const empty = channelFor(api(id, { quota: { status: 'ready', plan: 'Pro' } }), id)
  assert.deepEqual([empty.summary, empty.plan, empty.hasReading, empty.configured, empty.details], ['—', 'Pro', false, true, []])
})

test('Agnes 免费身份须有实际 0，优先可计算积分窗，不把旧请求窗当当前用量', () => {
  const id = 'agnes'
  assert.equal(channelFor(api(id, { quota: { status: 'ready', balance: 0 } }), id).summary, '免费用户')
  assert.equal(channelFor(api(id, { quota: { status: 'ready', balance: null } }), id).hasReading, false)
  assert.equal(channelFor(api(id, { balance: { used: 2.5, limit: 10, unit: 'USD' } }), id).summary, '75%')
  assert.equal(channelFor(api(id, { quota: { status: 'ready', windows: [{ id: 'weekly-requests', remaining: 0, limit: 10 }, { id: 'window-credits', remaining: 30, limit: 50 }] } }), id).summary, '60%')
})
