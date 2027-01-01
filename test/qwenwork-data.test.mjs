import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { enrichQwenWorkCatalog, parseQwenWorkCatalog, parseQwenWorkPersonalUsage, parseQwenWorkWallets } from '../lib/managed-providers/qwenwork-data.js'
import { nextChinaMidnight } from '../lib/quota-evidence.js'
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
  // auto 未声明 effort 时不进可选档；low 的 minimal 归一成 low。
  assert.deepEqual(rows[0].efforts, ['low', 'xhigh'])
  assert.equal(rows[0].thinkingPolicy, undefined)
  assert.equal(rows[0].defaultEffort, undefined)
  assert.equal(rows[0].context, 250_000)
  assert.deepEqual(rows[0].contextOptions, [250_000, 1_000_000])
})

test('千问办公：auto 的声明值进可选档且成为默认（2026-12-08 探针后修缺陷）', () => {
  const old = parseQwenWorkCatalog({ qwork: [
    { key: 'qwen3.8-max-preview', is_reasoning: true, max_input_tokens: 1_000_000 },
    { key: 'minimax-m4', is_reasoning: true, max_input_tokens: 500_000 },
  ] })
  const desktop = { schema_version: 2, catalog: [
    { key: 'qwen3.8-max-preview', thinking_policy: { default_level: 'auto', levels: { low: { effort: 'low' }, auto: { effort: 'medium' }, high: { effort: 'xhigh' } } } },
    { key: 'minimax-m4', thinking_policy: { default_level: 'auto', levels: { low: { effort: 'low' }, auto: { effort: 'low' }, high: { effort: 'high' } } } },
  ] }
  const [preview, m4] = enrichQwenWorkCatalog(old, desktop)
  assert.deepEqual(preview.efforts, ['low', 'medium', 'xhigh'])
  assert.equal(preview.defaultEffort, 'medium')
  assert.equal(preview.thinkingPolicy, undefined)
  // auto 与 low 同值时去重，默认仍落在声明值上。
  assert.deepEqual(m4.efforts, ['low', 'high'])
  assert.equal(m4.defaultEffort, 'low')
})

test('千问办公：声明默认低档穿过共享设置层，不再被提升成高档', async () => {
  const old = parseQwenWorkCatalog({ qwork: [
    { key: 'minimax-m4', is_reasoning: true, max_input_tokens: 500_000 },
  ] })
  const [row] = enrichQwenWorkCatalog(old, { schema_version: 2, catalog: [
    { key: 'minimax-m4', thinking_policy: { default_level: 'auto', levels: { low: { effort: 'low' }, auto: { effort: 'low' }, high: { effort: 'high' } } } },
  ] })
  assert.equal(row.defaultEffort, 'low')
  const manager = createManagedModelSettings(null, 'qwenwork', { preserveDeclaredEffort: true })
  const [described] = await manager.list([row])
  assert.equal(described.effectiveEffort, 'low')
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

test('千问办公设置能保存、读取、拒绝未知档并恢复声明默认', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'router-qw-policy-'))
  try {
    const file = join(dir, 'params.json')
    const catalog = [{ id: 'flash', context: 256_000, contextOptions: [256_000, 1_000_000],
      output: 64_000, efforts: ['low', 'medium', 'xhigh'], defaultEffort: 'medium' }]
    const open = () => createManagedModelSettings(file, 'qwenwork')
    const update = (manager, params) => manager.change('managed.setModelParams', { modelId: 'flash', params }, () => catalog)
    let manager = open()
    assert.equal((await manager.list(catalog))[0].effectiveEffort, 'medium')
    await assert.rejects(update(manager, { contextWindow: 500_000 }), /不支持此上下文/)
    await update(manager, { contextWindow: 1_000_000, reasoningEffort: 'xhigh' })
    manager = open()
    let [row] = await manager.list(catalog)
    assert.equal(row.contextWindow, 1_000_000)
    assert.equal(row.effectiveEffort, 'xhigh')
    ;[row] = await update(manager, { contextWindow: null, reasoningEffort: null })
    assert.equal(row.contextWindow, 256_000)
    assert.equal(row.effectiveEffort, 'medium')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('千问办公个人剩余积分与钱包分开投影，不推导百分比', () => {
  const account = { data: { user: { id: 'fixture' }, plan: { name: '个人免费版', user_type: 'personal' }, quota: { total: null, used: null, remaining: 48.5 } } }
  const wallets = { code: 'ok', data: { daily_credits: { total_balance: 0 }, monthly_credits: { total_balance: 2.5 }, longterm_credits: { total_balance: 45 } } }
  assert.deepEqual(parseQwenWorkPersonalUsage(account), { plan: '个人免费版', balance: 48.5, unit: '积分' })
  const dayEndBefore = new Date(nextChinaMidnight(Date.now())).toISOString()
  const rows = parseQwenWorkWallets(wallets)
  // 日钱包带自然日失效时刻；月度/长期钱包无已确认到期，不推导。
  assert.ok([dayEndBefore, new Date(nextChinaMidnight(Date.now())).toISOString()].includes(rows[0].expiresAt))
  assert.deepEqual(rows.map(({ expiresAt, ...rest }) => rest), [
    { name: '每日积分', balance: 0, unit: '积分' },
    { name: '月度积分', balance: 2.5, unit: '积分' },
    { name: '长期积分', balance: 45, unit: '积分' },
  ])
  assert.equal(rows[1].expiresAt, undefined)
  assert.equal(rows[2].expiresAt, undefined)
  assert.deepEqual(parseQwenWorkWallets({ code: 503 }), [])
  assert.equal(parseQwenWorkPersonalUsage({ ...account.data, user: { id: 'fixture', is_biz: true } }), null)
  assert.equal(parseQwenWorkPersonalUsage({ ...account.data, plan: { user_type: 'business' } }), null)
  assert.equal(parseQwenWorkPersonalUsage({ ...account.data, plan: {} }), null)
  assert.equal(parseQwenWorkPersonalUsage({ ...account.data, quota: { remaining: 0 } }).balance, 0)
  assert.equal(parseQwenWorkPersonalUsage({ ...account.data, quota: { remaining: -1 } }).balance, null)
})

test('千问办公长期积分能力声明正确，汇总不从总额差额推造永久积分', () => {
  const context = {
    clientMethodSets: () => ({ plan: [], workbuddy: [], apikey: [], managed: [], automation: [], all: [] }),
    managedChannel: config => ({ ...config, caps: config.extraCaps }),
    registeredById: null,
    displayNumber: value => typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('zh-CN') : '—',
  }
  vm.runInNewContext([
    '../src/client/format.js',
    '../src/client/core.js',
    '../src/client/quota-model.js',
  ].map(file => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/^export /gm, '')).join('\n') +
    '\nthis.summarize = summarizePoolCredits; this.isPermanent = isPermanentCreditPackage', context)
  vm.runInNewContext(readFileSync(new URL('../src/client/providers/qwenwork.js', import.meta.url), 'utf8').replace(/^export /gm, '') +
    '\nthis.qwenwork = qwenwork', context)
  context.registeredById = id => id === 'qwenwork' ? context.qwenwork : null
  const summary = context.summarize([{ amount: 48.5, unit: '积分', packages: [
    { name: '每日积分', remaining: 0, active: true },
    { name: '月度积分', remaining: 2.5, active: true },
    { name: '长期积分', remaining: 45, active: true },
  ] }], 'qwenwork')
  assert.equal(summary.total, 48.5)
  assert.equal(summary.temporary, 0)
  assert.equal(summary.permanent, 0, '不从总额与钱包差额补造永久积分')
  assert.equal(summary.hasPackages, false)
  assert.equal(summary.summary, '48.5 积分', '只显示账号总额，不出现伪临时/永久分项')
  assert.equal(context.isPermanent({ name: '长期积分' }, 'qwenwork'), true, '长期积分能力声明仍正确')
})
