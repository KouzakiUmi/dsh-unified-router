import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { enrichQwenWorkCatalog, parseQwenWorkCatalog, parseQwenWorkPersonalUsage } from '../lib/managed-providers/qwenwork-data.js'
import { createManagedModelSettings } from '../lib/managed-models.js'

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

test('千问办公：旧目录区分不可调与开关；桌面策略补充经过声明的档位，不替换模型 ID', () => {
  const old = parseQwenWorkCatalog({ qwork: [
    { key: 'flash', is_reasoning: true, max_input_tokens: 1_000_000 },
    { key: 'plain', is_reasoning: false },
  ] })
  assert.deepEqual(old.map(row => row.efforts), [['off', 'medium'], []])
  const desktop = { schema_version: 2, catalog: [
    { key: 'flash', max_input_tokens: 1_000_000, context_config: { base: { is_default: true, token_count: 250_000 }, max: { token_count: 1_000_000 } },
      thinking_policy: { default_level: 'auto', levels: { low: { effort: 'minimal' }, auto: {}, high: { effort: 'xhigh' } } } },
    { key: 'desktop-only', is_reasoning: true },
  ] }
  const rows = enrichQwenWorkCatalog(old, desktop)
  assert.deepEqual(rows.map(row => row.id), ['flash', 'plain'])
  assert.deepEqual(rows[0].efforts, ['low', 'high'])
  assert.deepEqual(rows[0].thinkingPolicy, { controls: { low: 'low', high: 'xhigh' }, automatic: true })
  assert.equal(rows[0].context, 250_000)
  assert.deepEqual(rows[0].contextOptions, [250_000, 1_000_000])
})

test('千问办公目录不把活动中的零值前置倍率当成免费', () => {
  const [row] = parseQwenWorkCatalog({ qwork: [{ key: 'flash', price_factor: 0,
    promotion: { active: true, before_promotion_price_factor: 0.8 } }] })
  assert.equal(row.rate, null)
})

test('千问办公只展示上游实际声明的上下文选项，不把上限当成档位', () => {
  const windows = [200_000, 400_000]
  const rows = parseQwenWorkCatalog({ qwork: [
    { key: 'windows-only', available_context_windows: windows },
    { key: 'ceiling', max_input_tokens: 500_000, available_context_windows: windows },
    { key: 'declared', max_input_tokens: 500_000, default_context_window: 200_000, available_context_windows: windows },
  ] })
  assert.deepEqual(rows.map(({ context, contextOptions }) => [context, contextOptions]), [
    [400_000, windows], [400_000, windows], [200_000, windows],
  ])
})

test('千问办公设置能保存、读取、拒绝未知档并恢复自动', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'router-qw-policy-'))
  try {
    const file = join(dir, 'params.json')
    const catalog = [{ id: 'flash', context: 256_000, contextOptions: [256_000, 1_000_000],
      output: 64_000, efforts: ['low', 'high'], thinkingPolicy: { controls: { low: 'low', high: 'xhigh' }, automatic: true } }]
    const open = () => createManagedModelSettings(file, 'qwenwork')
    const update = (manager, params) => manager.change('managed.setModelParams', { modelId: 'flash', params }, () => catalog)
    let manager = open()
    assert.equal((await manager.list(catalog))[0].effectiveEffort, undefined)
    await assert.rejects(update(manager, { contextWindow: 500_000 }), /不支持此上下文/)
    await update(manager, { contextWindow: 1_000_000, reasoningEffort: 'high' })
    manager = open()
    let [row] = await manager.list(catalog)
    assert.equal(row.contextWindow, 1_000_000)
    assert.equal(row.effectiveEffort, 'high')
    ;[row] = await update(manager, { contextWindow: null, reasoningEffort: null })
    assert.equal(row.contextWindow, 256_000)
    assert.equal(row.effectiveEffort, undefined)
  } finally { await rm(dir, { recursive: true, force: true }) }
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
