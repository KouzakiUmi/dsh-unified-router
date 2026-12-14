// StepFun 按量「仅含余额」的真实样本回归：官方 `/v1/accounts` 只带 `balance` 时，
// 旧实现把缺席的累计额当 0，于是可用余额被显示成「已用 0 元」，剩余百分比还挂在「已用」文案上。
// 这里按「真实样本 → 规格解析 → 宿主公开投影 → Web 药丸 / 设置页 → 原生（Go）面板」端到端验证，
// 并确认其它 Key 账单渠道（Agnes）形状不变。全部样本在内存里，不发请求、不碰真实账号与账单。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { apikeyProvider } from '../lib/apikey-providers.js'
import { publicResult } from '../lib/web-host.js'
import { channelFor } from '../lib/go-quota/channels.js'
import { buildQuotaData } from '../lib/go-quota/panel.js'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  .replace("return { name: 'dsh-unified-router',", "return { quotaPillData, quotaRoute, providerById, createRouterStore, name: 'dsh-unified-router',")
let client
const React = { createElement: (type, props, ...children) => ({ type, props, children }),
  useSyncExternalStore: (_subscribe, snapshot) => snapshot(), useCallback: fn => fn,
  useId: () => 'fixture', useState: initial => [initial, () => {}], useEffect() {}, useRef: value => ({ current: value }) }
vm.runInNewContext(source, { AbortController, setTimeout, clearTimeout, setInterval, clearInterval, URL,
  localStorage: { getItem: () => null, setItem() {} },
  window: { __ModuleLoader__: { load: module => { client = module.factory(() => React) } } } })

const spec = apikeyProvider('stepfun-api')
/** 官方样本 → 规格解析 → 宿主公开投影（与落盘快照同一出口）。 */
const project = (id, sample) => publicResult('apikey.snapshot', {
  provider: id, hasKey: true, enabled: true, registered: true, catalogSource: 'remote', models: [],
  balance: sample === null ? null : { ...spec.balance.parse([sample]), updatedAt: 1_000 },
})
const doc = (id, value) => ({ version: 1, entries: { [`${id}/apikey.snapshot`]: { value, at: 1_000, stale: false } } })
const pill = (id, value) => client.quotaPillData(id, client.quotaRoute(id).type, { entries: [{ value }], failed: false, loading: false }, null, '', 'step-3.7-flash')
const usageRow = async (id, value) => {
  const store = client.createRouterStore(async method => ({ ok: true, value: method === 'apikey.snapshot' ? value : {} }), id)
  await store.load(id)
  const rows = client.providerById(id).channel(store.getSnapshot())
  store.dispose()
  return rows.find(row => row.id === 'usage')
}

test('解析：只带余额的官方样本不编造已用，真实 0 仍是读数', () => {
  assert.deepEqual(spec.balance.parse([{ object: 'account', type: 'prepaid', balance: 13.5 }]),
    { available: 13.5, used: null, limit: null, unlimited: false, unit: 'CNY' })
  assert.deepEqual(spec.balance.parse([{ balance: 0 }]), { available: 0, used: null, limit: null, unlimited: false, unit: 'CNY' })
})

test('宿主投影：可用余额如实透出，已用 / 总额缺读数为 null，二次投影稳定', () => {
  const projected = project('stepfun-api', { balance: 13.5 })
  assert.equal(JSON.stringify(projected.balance), JSON.stringify({ available: 13.5, used: null, limit: null, unlimited: false, unit: 'CNY', updatedAt: 1_000 }))
  // 快照文件恢复 / 写后乐观补丁会把已投影的值再投影一次。
  assert.equal(JSON.stringify(publicResult('apikey.snapshot', { provider: 'stepfun-api', balance: projected.balance }).balance), JSON.stringify(projected.balance))
})

test('仅含余额：Web 药丸、设置页与原生面板都给出可用金额，不出现「已用 0」', async () => {
  const value = project('stepfun-api', { balance: 13.5 })

  // Web 输入栏药丸
  const web = pill('stepfun-api', value)
  assert.equal(web.rows.length, 1)
  assert.equal(web.summary, '¥13.50', '药丸摘要应是可用金额')
  assert.equal(web.rows[0].amount, 13.5)
  assert.equal(web.rows[0].details.some(detail => detail.label === '已用额度'), false, '推不出已用时不得出现已用明细')
  assert.equal(JSON.stringify(web.rows[0].details).includes('¥0.00'), false, '不得把余额读成已用 0 元')

  // 设置页「渠道」分区的 Key 账单行
  const row = await usageRow('stepfun-api', value)
  assert.ok(row, '设置页应有 Key 账单行')
  assert.equal(row.name, '账户余额')
  assert.match(row.meta, /可用 ¥13\.50/)
  assert.doesNotMatch(row.meta, /已用/)

  // 原生（Go）面板
  const native = channelFor(doc('stepfun-api', value), 'stepfun-api')
  assert.equal(native.hasReading, true)
  assert.equal(native.summary, '¥13.5')
  assert.equal(JSON.stringify(native.details), JSON.stringify([['可用余额', '¥13.5']]))
  const panel = buildQuotaData(doc('stepfun-api', value), { provider: 'stepfun-api', model: 'step-3.7-flash' })
  assert.equal(panel.id, 'stepfun-api')
  assert.doesNotMatch(panel.status, /不支持|暂无/)
  assert.match(panel.summaryText, /可用余额：¥13\.5/)
})

test('累计额齐全：可用金额为主，已用 / 总额留作明细，剩余比例不再挂在「已用」上', async () => {
  const value = project('stepfun-api', { balance: 13.5, total_cash_balance: 20, total_voucher_balance: 6.5 })
  const web = pill('stepfun-api', value)
  assert.equal(web.summary, '¥13.50')
  const remaining = web.rows[0].details.find(detail => Number.isFinite(detail.fraction))
  assert.equal(remaining?.label, '剩余额度', '带比例的明细必须叫剩余')
  assert.equal(remaining?.value, '¥13.50 / ¥26.50')
  assert.equal([...web.rows[0].details.filter(detail => detail.label === '已用额度')].map(detail => detail.value).join('|'), '¥13.00')
  // 药丸提示把比例与标签放在一起：标签必须是剩余口径。
  assert.equal(web.metrics?.[0]?.label, '可用余额')

  const row = await usageRow('stepfun-api', value)
  assert.match(row.meta, /可用 ¥13\.50/)
  assert.match(row.meta, /剩余 50\.9%/)
  assert.match(row.meta, /已用 ¥13\.00/)
  assert.match(row.meta, /总额 ¥26\.50/)

  const native = channelFor(doc('stepfun-api', value), 'stepfun-api')
  assert.equal(native.summary, '¥13.5')
  assert.equal(JSON.stringify(native.details), JSON.stringify([['可用余额', '¥13.5'], ['已用额度', '¥13'], ['总额度', '¥26.5']]))
})

test('真实零余额：0 是读数，不是缺失', async () => {
  const value = project('stepfun-api', { balance: 0 })
  assert.equal(pill('stepfun-api', value).summary, '¥0.00')
  assert.equal(channelFor(doc('stepfun-api', value), 'stepfun-api').summary, '¥0')
  assert.match((await usageRow('stepfun-api', value)).meta, /可用 ¥0\.00/)
})

test('Agnes 不受影响：没有可用余额读数的渠道保持原有「账户用量」形状', async () => {
  const agnes = { provider: 'agnes', hasApiKey: true, registerProvider: true, models: [],
    balance: { used: 2, limit: 10, unlimited: false, unit: 'USD', updatedAt: 1_000 } }
  const web = pill('agnes', agnes)
  assert.equal(web.rows[0].label, '账户用量')
  assert.equal(web.rows[0].details[0].label, '已用额度')
  assert.equal(web.rows[0].details[0].value, '$2.00 / $10.00')
  assert.equal(web.summary, '80%')
  assert.equal(web.metrics[0].label, '剩余额度')
  assert.equal(web.rows[0].amount, null)

  const row = await usageRow('agnes', agnes)
  assert.equal(row.name, '账户用量')
  assert.equal(row.meta, '已用 $2.00 / $10.00')

  const native = channelFor(doc('agnes', agnes), 'agnes')
  assert.equal(native.summary, '80%')
  assert.equal(JSON.stringify(native.details), JSON.stringify([['已用额度', '$2'], ['总额度', '$10']]))
})
