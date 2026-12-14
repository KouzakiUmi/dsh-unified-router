// `balanceForModel`：当前模型上可比较的真实积分余额。纯函数，全部样本在内存里。
import test from 'node:test'
import assert from 'node:assert/strict'
import { balanceForModel } from '../lib/workbuddy-balance.js'

const NOW = 1_800_000_000_000
const credit = (name, extra = {}) => ({ name, unit: 'credits', ...extra })
const used = (name, usedAmount, limit, extra = {}) => credit(name, { amount: usedAmount, limit, used: (100 * usedAmount) / limit, ...extra })
const account = (windows, extra = {}) => ({ id: 'workbuddy-aaaaaaaa', enabled: true, signedIn: true, error: '', updatedAt: NOW - 1000, windows, ...extra })
const paid = { id: 'glm-5.3', free: false, freeTier: false, rate: 0.03 }

// 上游 `usageOf` 的真实形状：Total 与它的组成部分同时下发，组成部分标 aside。
const split = [
  used('Credits', 120, 200, { aside: true }),
  used('Extra credits', 30, 100, { aside: true }),
  used('Total credits', 150, 300),
  credit('Prepaid credits', { balance: 50 }),
]

test('Total 与组成部分不重复合计：只取 Total + Prepaid', () => {
  assert.equal(balanceForModel(account(split), paid, NOW), 200)
  // 没有 Total 时退到 Credits（+ Prepaid + 其它非 aside），也不把 aside 的 Extra 重复算进去。
  const noTotal = split.filter(window => window.name !== 'Total credits')
  assert.equal(balanceForModel(account(noTotal), paid, NOW), 130)
  // 只有 aside 组成部分时（上游没给 Total）：与客户端同口径只认主窗口 Credits，
  // 不把 aside 的 Extra 当成独立额度相加（同一笔积分说两遍）。
  const onlyParts = split.filter(window => window.name === 'Credits' || window.name === 'Extra credits')
  assert.equal(balanceForModel(account(onlyParts), paid, NOW), 80)
})

test('读不出剩余的入选窗口 → 整条不参与排序（不给半截余额）', () => {
  // Prepaid 与 Total 并列入选：它读不出剩余，整条就不给余额（半截余额不能拿去排序）。
  assert.equal(balanceForModel(account([...split.slice(0, 3), credit('Prepaid credits', { display: '—' })]), paid, NOW), null)
  // 上游只给百分比（used）没有绝对量时不算积分。
  assert.equal(balanceForModel(account([credit('Credits', { used: 50, limit: 100 })]), paid, NOW), null)
  assert.equal(balanceForModel(account([credit('Credits', { display: '12 / 30' })]), paid, NOW), null)
})

test('百分比、token 与合成 0 的窗口不充积分', () => {
  const row = account([
    ...split,
    { name: '免费额度（token 窗口）', used: 100, limit: 100, balance: 0, unit: '', estimate: true, display: '已用尽 · 已自动转付费' },
    { name: 'deepseek-v4.1-flash tokens (est.)', used: 99, limit: 100, balance: 1, unit: '', aside: true },
    { name: 'Token', used: 25, unit: 'tokens', balance: 100 },
    { name: '周额度', used: 70, limit: 100, unit: '%', balance: 30 },
  ])
  assert.equal(balanceForModel(row, paid, NOW), 200)
  // 只有非积分窗口时：没有可比较的积分证据 → null，而不是 0。
  assert.equal(balanceForModel(account([{ name: 'Token', unit: 'tokens', balance: 100 }]), paid, NOW), null)
})

test('免费档、价格未知、窗口不适用当前模型 → 都不按积分避让', () => {
  const row = account(split)
  assert.equal(balanceForModel(row, { id: 'glm-5.3', free: true }, NOW), null)
  assert.equal(balanceForModel(row, { id: 'glm-5.3', freeTier: true }, NOW), null)
  assert.equal(balanceForModel(row, { id: 'glm-5.3', rate: 0 }, NOW), null)
  // 只给 id：价格事实未知，不猜它花不花积分。
  assert.equal(balanceForModel(row, 'glm-5.3', NOW), null)
  assert.equal(balanceForModel(row, { id: 'glm-5.3' }, NOW), null)
  assert.equal(balanceForModel(row, { id: 'glm-5.3', free: false, freeTier: false }, NOW), null)
  // 上游 `spareFree` 给 credits 窗口挂 notModels：x0.00 的模型不花积分。
  const excluded = account(split.map(window => ({ ...window, notModels: ['deepseek-v4.1-flash'] })))
  assert.equal(balanceForModel(excluded, { id: 'deepseek-v4.1-flash', free: false, rate: 0.01 }, NOW), null)
  // `models` 明确列出范围时，不在范围内的窗口同样不适用。
  const scoped = account([used('Credits', 10, 100, { models: ['other'] }), used('Extra credits', 5, 50)])
  assert.equal(balanceForModel(scoped, paid, NOW), 45)
})

test('账号行不可用（报错 / 未登录 / 停用 / 读数过期）不给余额', () => {
  for (const extra of [{ error: 'upstream_error' }, { signedIn: false }, { enabled: false }, { updatedAt: NOW - 10 * 60_000 - 1 }, { updatedAt: NOW + 1 }]) {
    assert.equal(balanceForModel(account(split, extra), paid, NOW), null, JSON.stringify(extra))
  }
  assert.equal(balanceForModel(null, paid, NOW), null)
  assert.equal(balanceForModel(account(split), paid, 'now'), null)
})

test('真实零余额是 0，不是缺失；负数与越界读数不采信', () => {
  assert.equal(balanceForModel(account([used('Credits', 100, 100)]), paid, NOW), 0)
  assert.equal(balanceForModel(account([credit('Prepaid credits', { balance: 0 })]), paid, NOW), 0)
  assert.equal(balanceForModel(account([credit('Prepaid credits', { balance: -5 })]), paid, NOW), null)
  for (const extra of [{ amount: -1, limit: 5 }, { balance: 0, estimate: true }, { balance: 0, resetsAt: new Date(NOW).toISOString() }]) {
    assert.equal(balanceForModel(account([credit('Credits', extra)]), paid, NOW), null)
  }
  assert.equal(balanceForModel(account([credit('Credits', { balance: 49.999 })]), paid, NOW), 49.999)
})
