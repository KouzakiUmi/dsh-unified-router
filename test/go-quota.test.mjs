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

test('Step Plan 原生面板显示 DeepSeek 月度上限', () => {
  const data = buildQuotaData(doc({ 'stepfun/apikey.snapshot': { quota: {
    status: 'ready', plan: 'Token-Pro', windows: [{ id: 'monthly-credits', used: 2000000000, limit: 8000000000, remaining: 6000000000 }],
    caps: [{ id: 'deepseek-monthly', modelId: 'deepseek-v4.1-flash', label: 'DeepSeek 月度上限', limit: 800000000, sharePercent: 10 }],
  } } }), { provider: 'stepfun', model: 'deepseek-v4.1-flash' })
  assert.ok(data.details.some(([label, value]) => label === 'DeepSeek 月度上限' && value === '800,000,000 Credit · 月度总额度的 10%'))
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
  assert.deepEqual(data.details, [['甲', '800 积分'], ['乙', '1,000 积分']])
})

test('千问办公显示总积分而不是赠送比例', () => {
  const data = buildQuotaData(doc({ 'qwenwork/managed.snapshot': { accounts: [{ id: 'a', name: '甲', signedIn: true, balance: 120, unit: '积分', windows: [{ name: '每日赠送', balance: 20, limit: 100, unit: '积分' }] }] } }), { provider: 'qwenwork', model: 'm' })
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
  assert.deepEqual(data.details, [['甲', '100 积分'], ['乙', '200 积分']])
})

test('单账号额度包只显示分项，不重复顶部总积分', () => {
  const data = buildQuotaData(doc({
    'trae/account.list': { accounts: [{ id: 'a', nickname: '甲' }] },
    'trae/credits.balances': { accounts: [{ accountId: 'a', total: 300, packages: [
      { name: '签到奖励', remaining: 100 }, { name: '每月赠送', remaining: 200 },
    ] }] },
  }), { provider: 'trae', model: 'm' })
  assert.equal(data.summary, '300 积分')
  assert.deepEqual(data.details, [['签到奖励', '100'], ['每月赠送', '200']])
})

test('WorkBuddy 单账号不重复顶部剩余积分', () => {
  const data = buildQuotaData(doc({ 'workbuddy/workbuddy.snapshot': { accounts: [{ id: 'a', name: '甲', signedIn: true, windows: [
    { name: 'Total credits', amount: 200, limit: 1000, unit: 'credits', resetsAt: '2027-01-01T00:00:00Z' },
  ] }] } }), { provider: 'workbuddy', model: 'm' })
  assert.equal(data.summary, '800 积分')
  assert.deepEqual(data.details, [['总额积分', '1,000'], ['重置', '2027/01/01 08:00']])
})

test('CodeArts 多账号只显示账号余额，不混入首号窗口', () => {
  const data = buildQuotaData(doc({ 'codearts/managed.snapshot': { accounts: [
    { id: 'a', name: '甲', signedIn: true, balance: 100, unit: '积分', windows: [{ name: '总积分包', balance: 100, limit: 100, unit: '积分' }] },
    { id: 'b', name: '乙', signedIn: true, balance: 200, unit: '积分', windows: [{ name: '总积分包', balance: 200, limit: 200, unit: '积分' }] },
  ] }, 'codearts/managed.models': { models: [{ id: 'paid', free: false }] } }), { provider: 'codearts', model: 'paid' })
  assert.equal(data.summary, '300 积分')
  assert.deepEqual(data.details, [['甲', '100 积分'], ['乙', '200 积分']])
})

test('云知声多窗口标签可读且不重复单位', () => {
  const data = buildQuotaData(doc({ 'unisound/apikey.snapshot': { quota: { status: 'ready', windows: [
    { id: 'window-points', remaining: 1850, limit: 2000 },
    { id: 'weekly-points', remaining: 9094, limit: 10000 },
  ] } } }), { provider: 'unisound', model: 'u2' })
  assert.deepEqual(data.details, [
    ['5 小时 · 剩余积分', '1,850'], ['5 小时 · 总额积分', '2,000'],
    ['周 · 剩余积分', '9,094'], ['周 · 总额积分', '10,000'],
  ])
})

test('商汤单窗口不重复窗口名', () => {
  const data = buildQuotaData(doc({ 'sensenova-token-plan/plan.snapshot': { quota: { status: 'ready', pools: [
    { name: '通用池', modelIds: ['m'], window5h: { limit: 100, remaining: 50, resetAt: 1900000000 } },
  ] } } }), { provider: 'sensenova-token-plan', model: 'm' })
  assert.equal(data.summary, '50%')
  assert.deepEqual(data.details, [['剩余积分', '50'], ['总额积分', '100'], ['重置', '2030/03/18 01:46']])
})

test('Go 面板布局：摘要在首位，列表和状态只在有内容时出现', () => {
  const view = goQuotaView()
  assert.equal(view.children[0].type, 'metric')
  assert.deepEqual(view.children[0].caption, { $: 'data.caption' })
  assert.deepEqual(view.children[1].children, { $: 'data.body' })
  assert.equal(view.children.at(-1).type, 'actions')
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
  registerGoQuota(ctx, { load: async () => doc({}) })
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
    'qwenwork/managed.snapshot': { accounts: [{ id: 'q', name: 'Q', signedIn: true, balance: 1, unit: '积分' }] },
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

// 用户报障「Go 额度面板没有更新」：0.10.8 起快照已带 DeepSeek 专属池真实已用/剩余，
// 原生面板仍只显示「上限」。跟随模型时：专属池按窗口口径展示并参与摘要；换成别的模型不列该池。
test('Step Plan 原生面板：DeepSeek 专属池真实余量按窗口展示，并限制该模型的摘要', () => {
  const snapshot = { 'stepfun/apikey.snapshot': { quota: {
    status: 'ready', plan: 'Token-Pro', windows: [{ id: 'monthly-credits', used: 2000000000, limit: 8000000000, remaining: 6000000000 }],
    caps: [{ id: 'deepseek-monthly', modelId: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash 专属额度', limit: 800000000, used: 600000000, remaining: 200000000, resetInMs: 86400000 }],
  } } }
  const deepseek = buildQuotaData(doc(snapshot), { provider: 'stepfun', model: 'deepseek-v4.1-flash' })
  assert.equal(deepseek.summary, '25%', '专属池剩 25% 比总池 75% 更紧，摘要取瓶颈')
  assert.deepEqual(deepseek.details.filter(([label]) => label.startsWith('DeepSeek')), [
    ['DeepSeek V4.1 Flash 专属额度 · 剩余 Credit', '200,000,000'],
    ['DeepSeek V4.1 Flash 专属额度 · 总额 Credit', '800,000,000'],
    ['DeepSeek V4.1 Flash 专属额度 · 重置', '1970/01/02 08:00'],
  ])
  const step = buildQuotaData(doc(snapshot), { provider: 'stepfun', model: 'step-5' })
  assert.equal(step.summary, '75%')
  assert.equal(step.details.some(([label]) => label.startsWith('DeepSeek')), false, 'Step 系列不占 DeepSeek 额度，不列该池')
})
