import test from 'node:test'
import assert from 'node:assert/strict'
import { parseQwenWorkCatalog, parseQwenWorkPersonalUsage } from '../lib/managed-providers/qwenwork-data.js'

test('千问办公目录只读取 qwork 分组并保持实际上游 ID', () => {
  const fixture = {
    chat: [{ key: 'qoder-only' }],
    qwork: [
      { key: 'flash', display_name: '标准', is_vl: false, is_reasoning: true, max_input_tokens: 1_000_000,
        thinking_config: { enabled: { efforts: { low: {}, medium: { is_default: true }, private: {} } }, disabled: {} } },
      { key: 'flash', display_name: '重复' },
      { key: 'default' }, { key: 'auto' }, { key: '__proto__' }, { key: 'gone', enable: false },
      { key: 'new.MODEL', max_output_tokens: 8192, price_factor: 0, is_vl: true },
    ],
  }
  assert.deepEqual(parseQwenWorkCatalog({ code: 'ok', data: fixture }), [
    { id: 'flash', name: '标准', context: 1_000_000, output: null, attachment: false, reasoning: true,
      efforts: ['off', 'low', 'medium'], defaultEffort: 'medium', rate: null },
    { id: 'new.MODEL', name: 'new.MODEL', context: null, output: 8192, attachment: true, efforts: [], rate: 0 },
  ])
})

test('千问办公目录区分有效空表、其他产品目录和无效载荷', () => {
  assert.deepEqual(parseQwenWorkCatalog({ qwork: [] }), [])
  assert.deepEqual(parseQwenWorkCatalog({ qwork: [{ key: 'inactive', enable: false }] }), [])
  for (const invalid of [{ chat: [] }, { qwork: [{ key: 'invalid id' }, null] }, { code: '403', data: { qwork: [] } }]) {
    assert.equal(parseQwenWorkCatalog(invalid), null)
  }
})

test('千问办公目录不把活动中的零值前置倍率当成免费', () => {
  const [row] = parseQwenWorkCatalog({ qwork: [{ key: 'flash', price_factor: 0,
    promotion: { active: true, before_promotion_price_factor: 0.8 } }] })
  assert.equal(row.rate, null)
})

test('千问办公个人剩余积分与钱包分开投影，不推导百分比', () => {
  const account = { data: { plan: { name: '个人免费版', user_type: 'personal' }, quota: { total: null, used: null, remaining: 48.5 } } }
  const wallets = { code: 'ok', data: { daily_credits: { total_balance: 0 }, monthly_credits: { total_balance: 2.5 }, longterm_credits: { total_balance: 45 } } }
  assert.deepEqual(parseQwenWorkPersonalUsage(account, wallets), {
    plan: '个人免费版', balance: 48.5, unit: '积分', windows: [
      { name: '每日积分', balance: 0, unit: '积分' },
      { name: '月度积分', balance: 2.5, unit: '积分' },
      { name: '长期积分', balance: 45, unit: '积分' },
    ],
  })
  assert.deepEqual(parseQwenWorkPersonalUsage(account, { code: 503 }), { plan: '个人免费版', balance: 48.5, unit: '积分', windows: [] })
  assert.equal(parseQwenWorkPersonalUsage({ ...account.data, user: { is_biz: true } }, wallets), null)
  assert.equal(parseQwenWorkPersonalUsage({ ...account.data, plan: { user_type: 'business' } }, wallets), null)
  assert.equal(parseQwenWorkPersonalUsage({ ...account.data, plan: {} }, wallets), null)
  assert.equal(parseQwenWorkPersonalUsage({ ...account.data, quota: { remaining: 0 } }, wallets).balance, 0)
  assert.equal(parseQwenWorkPersonalUsage({ ...account.data, quota: { remaining: -1 } }, wallets).balance, null)
})
