import test from 'node:test'
import assert from 'node:assert/strict'
import { buildQuotaData, goQuotaView, modelSelectionFromEvents, registerGoQuota } from '../lib/go-quota.js'

const doc = entries => ({ version: 1, entries: Object.fromEntries(Object.entries(entries).map(([key, value]) => [key, { value, at: 1000, stale: false }])) })

test('Step Plan 摘要显示百分比，详情显示完整 Credit 数字', () => {
  const data = buildQuotaData(doc({ 'stepfun/apikey.snapshot': { quota: { status: 'ready', plan: 'Token-Pro', windows: [{ id: 'monthly-credits', used: 2000000000, limit: 8000000000, remaining: 6000000000, resetInMs: 86400000 }] } } }), { provider: 'stepfun', model: 'step-5' })
  assert.equal(data.summary, '75%')
  assert.equal(data.plan, 'Token-Pro')
  assert.deepEqual(data.details, [
    ['剩余 Credit', '6,000,000,000'],
    ['总额 Credit', '8,000,000,000'],
    ['重置', '1970/01/02 08:00'],
  ])
})

test('WorkBuddy Token 窗口不冒充积分', () => {
  const data = buildQuotaData(doc({ 'workbuddy/workbuddy.snapshot': { accounts: [{ id: 'a', name: '甲', signedIn: true, windows: [{ name: '免费额度（token 窗口）', used: 100, limit: 100, balance: 0, unit: '', estimate: true }] }] } }), { provider: 'workbuddy', model: 'm' })
  assert.equal(data.summary, '0%')
  assert.doesNotMatch(data.details[0][1], /积分/)
  assert.ok(data.details.some(([label, value]) => label.endsWith('来源') && value === '估算'))
})

test('WorkBuddy 多账号汇总真实积分', () => {
  const data = buildQuotaData(doc({ 'workbuddy/workbuddy.snapshot': { accounts: [
    { id: 'a', name: '甲', signedIn: true, windows: [{ name: 'Total credits', amount: 200, limit: 1000, unit: 'credits' }] },
    { id: 'b', name: '乙', signedIn: true, windows: [{ name: 'Total credits', amount: 500, limit: 1500, unit: 'credits' }] },
  ] } }), { provider: 'workbuddy', model: 'm' })
  assert.equal(data.summary, '1,800 积分')
  assert.equal(data.accounts.length, 2)
})

test('Loomy 显示总积分而不是赠送比例', () => {
  const data = buildQuotaData(doc({ 'loomy/managed.snapshot': { accounts: [{ id: 'a', name: '甲', signedIn: true, balance: 120, unit: '积分', windows: [{ name: '每日赠送', balance: 20, limit: 100, unit: '积分' }] }] } }), { provider: 'loomy', model: 'm' })
  assert.equal(data.summary, '120 积分')
})

test('CodeArts 付费面显示积分，免费面显示比例', () => {
  const snapshot = doc({
    'codearts/managed.snapshot': { accounts: [{ id: 'a', name: '甲', signedIn: true, balance: 180, unit: '积分', windows: [
      { name: '总积分包', balance: 49, limit: 50, unit: '积分' },
      { name: '免费日额度', balance: 750, limit: 1000, unit: 'Tokens' },
    ] }] },
    'codearts/managed.models': { models: [{ id: 'free', free: true }, { id: 'paid', free: false }] },
  })
  assert.equal(buildQuotaData(snapshot, { provider: 'codearts', model: 'paid' }).summary, '180 积分')
  assert.equal(buildQuotaData(snapshot, { provider: 'codearts', model: 'free' }).summary, '75%')
})

test('账号池按昵称匹配余额并汇总', () => {
  const data = buildQuotaData(doc({
    'trae/account.list': { accounts: [{ id: 'a', nickname: '甲', enabled: true }, { id: 'b', nickname: '乙', enabled: true }] },
    'trae/credits.balances': { accounts: [{ nickname: '甲', total: 100 }, { nickname: '乙', total: 200 }] },
  }), { provider: 'trae', model: 'm' })
  assert.equal(data.summary, '300 积分')
  assert.equal(data.accounts.length, 2)
})

test('Go 面板布局：套餐名作 caption，详情分行，无空列表卡片', () => {
  const view = goQuotaView()
  const metric = view.children.find(node => node.type === 'metric')
  assert.deepEqual(metric.caption, { $: 'data.plan' })
  assert.equal(view.children.some(node => node.type === 'callout' || node.type === 'list' || node.type === 'progress'), false)
  assert.ok(view.children.some(node => node.type === 'keyValue'))
})

test('模型选择从会话事件还原，pending 优先于 lastUsed', () => {
  const events = [
    { type: 'request/header', data: { header: { config: { provider: 'stepfun', model: 'step-5' } } } },
    { type: 'model/selection', data: { provider: 'workbuddy', model: 'hy4flash' } },
  ]
  assert.deepEqual(modelSelectionFromEvents(events), { provider: 'workbuddy', model: 'hy4flash' })
  assert.deepEqual(modelSelectionFromEvents([...events, { type: 'request/header', data: { header: { config: { provider: 'workbuddy', model: 'hy4flash' } } } }]), { provider: 'workbuddy', model: 'hy4flash' })
})

test('Go 面板跟随会话模型切换事件', () => {
  let events = [{ type: 'model/selection', data: { provider: 'stepfun', model: 'step-5' } }]
  let panel, sessionEvent, cleanup
  const session = { id: 's1', snapshotEvents: () => events }
  const ctx = {
    inject(_names, callback) { callback({ dshGo: { panel(_id, value) { panel = value } }, effect(fn) { cleanup = fn } }) },
    get(name) { return name === 'sessions' ? { get: id => id === 's1' ? session : null } : undefined },
    on(name, callback) { if (name === 'session/event') sessionEvent = callback },
  }
  registerGoQuota(ctx)
  const emitted = []
  const stop = panel.data({ sessionId: 's1' }, data => emitted.push(data))
  assert.equal(emitted.at(-1).providerLabel, 'Step Plan')
  events = [{ type: 'request/header', data: { header: { config: { provider: 'workbuddy', model: 'hy4flash' } } } }]
  sessionEvent(session, events[0])
  assert.equal(emitted.at(-1).providerLabel, 'WorkBuddy')
  stop(); cleanup()
})

test('全部渠道概览不截掉 Step Plan', () => {
  const entries = {
    'trae/account.list': { accounts: [{ id: 't', nickname: 'T' }] },
    'trae/credits.balances': { accounts: [{ accountId: 't', total: 1 }] },
    'workbuddy/workbuddy.snapshot': { accounts: [{ id: 'w', name: 'W', signedIn: true, windows: [{ name: 'Total credits', used: 1, limit: 10, unit: 'credits' }] }] },
    'loomy/managed.snapshot': { accounts: [{ id: 'l', name: 'L', signedIn: true, balance: 1, unit: '积分' }] },
    'sensenova-token-plan/plan.snapshot': { quota: { status: 'ready', pools: [{ name: 'P', window5h: { limit: 10, remaining: 5 } }] } },
  }
  for (const id of ['agnes', 'unisound', 'qianfan', 'bailian', 'stepfun']) entries[`${id}/apikey.snapshot`] = { quota: { status: 'ready', windows: [{ id: 'monthly-percent', used: 10, limit: 100, remaining: 90 }] } }
  const data = buildQuotaData(doc(entries), { provider: 'other', model: 'm' })
  assert.ok(data.details.some(([label]) => label === 'Step Plan'))
})

test('非 Unified Router 模型显示全部渠道摘要', () => {
  const data = buildQuotaData(doc({ 'stepfun/apikey.snapshot': { quota: { status: 'ready', windows: [{ id: 'monthly-percent', used: 25, limit: 100, remaining: 75 }] } } }), { provider: 'other', model: 'm' })
  assert.equal(data.providerLabel, '全部渠道')
  assert.ok(data.details.some(([label]) => label === 'Step Plan'))
})
