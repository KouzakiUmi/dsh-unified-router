import test from 'node:test'
import assert from 'node:assert/strict'
import { miniMaxQuotaView } from '../lib/channel-contract.js'
import { publicManagedWindow } from '../lib/managed-channel.js'
import { publicResult } from '../lib/web-host.js'

const flash = 'MiniMax-M3.1-Flash', m4 = 'MiniMax-M4', ds = 'DeepSeek-Flash'
const reset = new Date(Date.now() + 5 * 3_600_000).toISOString()
// 已发布的快照，没写 period/models/主辅角色；旧人读积分行的 display 丢过购买零值，也经过舍入。
const legacy = { id: 'fixture', signedIn: true, plan: 'M Plan Build', balance: 400, unit: '积分', windows: [
  { name: '积分', balance: 400, unit: '积分', display: '赠送 400' },
  { name: '5 小时额度', balance: 0, limit: 100, used: 100, unit: '%', resetsAt: reset },
  { name: '每周额度', balance: 80, limit: 100, used: 20, unit: '%' },
] }

test('旧快照：按套餐和当前模型还原窗口；积分属于账号，格式化文案不是精确分项', () => {
  for (const tier of ['Build', 'Go', 'Explore']) {
    const account = { ...legacy, plan: `M Plan ${tier}` }
    const summary = miniMaxQuotaView(account, flash)
    assert.equal(summary.summary, '5 小时 0% · 周 80%')
    assert.deepEqual(summary.windows.map(w => w.models), [[flash], [flash, m4, ds]])
    assert.equal(summary.windows[0].resetsAt, reset)
    assert.deepEqual(summary.credits, { total: null, free: null, purchased: null, checkin: null })
    assert.equal(miniMaxQuotaView(account).credits.total, 400)
    assert.equal(miniMaxQuotaView(account, m4).summary, '周 80%')
    // DeepSeek V4.1 Flash 与 M4 同规则：仅周额度，签到赠分不适用（官方排除清单）。
    assert.equal(miniMaxQuotaView(account, ds).summary, '周 80%')
    assert.equal(miniMaxQuotaView(account, ds).credits.checkin, null)
    assert.equal(miniMaxQuotaView(account).summary, summary.summary)
  }
  for (const model of ['', m4, ds, flash]) assert.equal(miniMaxQuotaView({ ...legacy, plan: 'M Plan Scale' }, model).summary, '周 80%')
})

test('未订阅、未知、缺读数、无限、耗尽分别表达；辅助积分不能变成主额度', () => {
  const view = (plan, windows, model = flash) => miniMaxQuotaView({ ...legacy, plan, windows }, model)
  assert.equal(view('', []).summary, '额度待更新')
  assert.equal(view('M Plan', []).summary, '套餐额度未读到')
  assert.equal(view('M Plan Build', legacy.windows.slice(0, 2), m4).summary, '套餐额度未读到')
  assert.equal(view('未订阅套餐', legacy.windows, m4).state, 'no-plan', '明确无套餐胜过残留窗口')
  assert.equal(view('未订阅套餐', [], flash).summary, '未订阅套餐')
  assert.equal(view('M Plan Build', legacy.windows.slice(0, 2)).summary, '5 小时 0% · 周 未读到')
  assert.equal(view('M Plan Build', legacy.windows.slice(0, 2)).partial, true)
  const unlimited = [{ name: '每周额度', unit: '%', display: '不限量' }]
  assert.equal(view('M Plan Scale', unlimited, m4).state, 'unlimited')
  assert.equal(view('M Plan Scale', unlimited, m4).summary, '周 不限量')
  assert.equal(view('M Plan Build', unlimited, flash).state, 'unknown', '已读到的一窗不限量不能让整份套餐不限量')
  assert.equal(view('M Plan Build', [{ name: '每周额度', used: 100, unit: '%' }], m4).summary, '周 0%')
  assert.equal(view('M Plan Scale', [{ name: '每周额度', balance: .01, unit: '%' }], m4).summary, '周 <0.1%')
  assert.equal(view('M Plan Build', legacy.windows, 'unsupported-model').windows.length, 0)
})

test('已过可信重置点/套餐到期：旧零值、非零或不限量都不延续至新周期', () => {
  const now = Date.parse(reset)
  for (const value of [{ balance: 0 }, { used: 20 }, { display: '不限量' }]) {
    const account = { ...legacy, windows: [{ name: '每周额度', unit: '%', resetsAt: reset, ...value }] }
    assert.notEqual(miniMaxQuotaView(account, m4, now - 1).state, 'unknown')
    const actual = miniMaxQuotaView(account, m4, now)
    assert.equal(actual.summary, '套餐额度未读到')
    assert.deepEqual([actual.windows[0].remaining, actual.windows[0].unlimited, actual.partial], [null, false, true])
  }
  const account = { ...legacy, windows: [...legacy.windows, { name: '套餐到期', expiresAt: reset }] }
  assert.equal(miniMaxQuotaView(account, '', now).credits.total, 400)
  assert.equal(miniMaxQuotaView(account, m4, now).state, 'unknown')
})

test('新窗口：管理器和宿主的双重白名单保留适用范围、余额零值和主辅角色', () => {
  const raw = [
    { name: '每周额度', period: '7d', quotaRole: 'primary', models: [flash, m4, ds], unit: '%', unlimited: true },
    { name: '赠送积分', creditKind: 'free', quotaRole: 'reference', balance: 400, unit: '积分' },
    { name: '已购积分', creditKind: 'purchased', quotaRole: 'reference', balance: 0, unit: '积分' },
    { name: '签到赠分', creditKind: 'checkin', quotaRole: 'reference', balance: 50, unit: '积分', models: [flash] },
  ].map(w => ({ ...w, upstreamPrivate: 'must-not-appear' }))
  const account = { ...legacy, balance: 987654, windows: raw.map(publicManagedWindow) }
  const projected = publicResult('managed.snapshot', { provider: 'minimax-code', accounts: [account] }).accounts[0]
  assert.doesNotMatch(JSON.stringify(projected), /must-not-appear|upstreamPrivate/)
  assert.deepEqual(projected.windows[0].models, [flash, m4, ds])
  assert.equal(projected.windows[0].period, '7d')
  assert.equal(projected.windows[0].quotaRole, 'primary')
  assert.equal(projected.windows[0].unlimited, true)
  assert.equal(miniMaxQuotaView(projected, flash).credits.checkin, 50)
  assert.deepEqual(miniMaxQuotaView(projected, m4).credits, { total: null, free: null, purchased: 0, checkin: null })
  assert.equal(miniMaxQuotaView(projected, ds).credits.checkin, null)
  assert.equal(miniMaxQuotaView(projected, ds).windows[0].unlimited, true)
  const narrowed = { ...projected, windows: [{ ...projected.windows[0], models: [m4] }] }
  assert.equal(miniMaxQuotaView(narrowed, flash).windows.some(w => w.unlimited), false)
  assert.equal(miniMaxQuotaView(narrowed, m4).windows[0].unlimited, true)
  const excluded = { ...projected, windows: [{ ...projected.windows[3], notModels: [flash] }] }
  for (const model of ['', flash, m4, ds]) assert.equal(miniMaxQuotaView(excluded, model).credits.checkin, null)
})

test('积分按类型与模型范围取交集，旧分项遵守同一矩阵，缺项不反推', () => {
  const credit = (creditKind, balance, extra) => ({ quotaRole: 'reference', creditKind, unit: '积分', balance, ...extra })
  const view = (model, ...windows) => miniMaxQuotaView({ ...legacy, windows }, model)
  const wallet = [credit('total', 600), credit('free', 400), credit('purchased', 200)]
  for (const model of [m4, ds]) assert.deepEqual(view(model, ...wallet).credits, { total: null, free: null, purchased: 200, checkin: null })
  assert.deepEqual(view(flash, ...wallet).credits, { total: null, free: 400, purchased: 200, checkin: null })
  assert.deepEqual(view('', ...wallet).creditDetails.map(d => d.note), ['', 'M3.1-Flash', '全模型'])
  assert.equal(view(m4, ...wallet.slice(0, 2)).credits.purchased, null)
  assert.equal(view(m4, credit('free', 400, { models: [m4] })).credits.free, null)
  assert.equal(view(flash, credit('free', 400, { models: [] })).credits.free, null)
  assert.equal(view(ds, credit('purchased', 200, { notModels: [ds] })).credits.purchased, null)
  assert.equal(view('', credit('purchased', 200, { models: [m4] })).creditDetails[0].note, 'M4')
  assert.deepEqual(view('not-in-catalog', ...wallet).creditDetails, [])
})
