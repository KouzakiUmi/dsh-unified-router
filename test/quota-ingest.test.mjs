// 向 subusage 推送额度（ingest 被动接入）的载荷构造。
// 契约见 dsh-subusage 的 docs/ingest-handoff.md 与 lib/ingest.js。
// 关键口径：**按渠道拆源**（一渠道一张卡，卡标题 = 渠道名），条目只有可用额度，不含账号明细。
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildQuotaIngestPayloads, quotaIngestSourcesToRevoke, quotaIngestResourceKeys } from '../lib/quota-ingest.js'

const NOW = Date.parse('2026-11-27T10:00:00Z')
const build = resources => buildQuotaIngestPayloads(Object.fromEntries(Object.entries(resources).map(([key, entry]) =>
  [key, entry && { at: NOW, ...entry }])), { now: () => NOW })
const card = (resources, source) => build(resources).find(payload => payload.source === source)

test('没有可用额度时不产出卡（不伪造空成功）', () => {
  assert.deepEqual(build({}), [])
})

test('停服渠道的旧卡一律撤回，活动渠道只有确认没有账号才撤回', () => {
  const resources = {
    'codearts/managed.snapshot': { value: { accounts: [] }, at: NOW },
    'qwenwork/managed.snapshot': { value: { accounts: [] }, stale: true, at: NOW },
    'loomy/managed.snapshot': { value: { enabled: true, accounts: [{ id: 'old-l', balance: 12 }] }, at: NOW },
    'teleagent/managed.snapshot': { value: { enabled: true, accounts: [{ id: 'old-t', balance: 13 }] }, at: NOW },
    'astudio/managed.snapshot': { value: { accounts: [{ id: 'old-a', balance: 30 }] }, at: NOW },
    'workbuddy/workbuddy.snapshot': { value: { accounts: [] }, at: NOW },
    'trae/credits.balances': null,
  }
  assert.deepEqual(build(resources), [])
  const revoked = ['unified-router-astudio', 'unified-router-codearts', 'unified-router-loomy', 'unified-router-teleagent']
  assert.deepEqual(quotaIngestSourcesToRevoke(resources).sort(), revoked)
  resources['workbuddy/workbuddy.snapshot'].value.accountsEmptyConfirmed = true
  assert.deepEqual(quotaIngestSourcesToRevoke(resources).sort(), [...revoked, 'unified-router-workbuddy'])
})

test('五种渠道的权威关闭撤回旧卡，余额不再上报；读失败或缺字段既非关闭也非确认空表', () => {
  const entry = value => ({ value, at: NOW })
  const rows = {
    'provider.status': entry({ statuses: { trae: { closed: true } } }),
    'trae/credits.balances': entry({ accounts: [{ accountId: 'a', balance: { total: 8 } }] }),
    'minimax-code/managed.snapshot': entry({ enabled: false, registered: true, accounts: [mini('a', 90, 80)] }),
    'workbuddy/workbuddy.snapshot': entry({ enabled: false, accounts: [{ id: 'a', windows: [{ name: 'Credits', unit: 'credits', balance: 10 }] }] }),
    'stepfun/apikey.snapshot': entry({ registerProvider: false, hasApiKey: true, providerRegistered: true, quota: { status: 'ready', balance: 8 } }),
    'sensenova-token-plan/plan.snapshot': entry({ registerProvider: false, hasApiKey: true, quota: { status: 'ready', pools: [{ name: '通用', window7d: { limit: 10, remaining: 8 } }] } }),
  }
  const providers = ['trae', 'minimax-code', 'workbuddy', 'stepfun', 'sensenova-token-plan']
  const revoked = r => quotaIngestSourcesToRevoke(r).filter(id => !['unified-router-astudio', 'unified-router-loomy', 'unified-router-teleagent'].includes(id)).sort()
  const sources = providers.map(id => 'unified-router-' + id).sort()
  assert.ok(quotaIngestResourceKeys().includes('provider.status'), '宿主确实要 peek 账号池模型面开关')
  assert.deepEqual(build(rows), [])
  assert.deepEqual(revoked(rows), sources)
  for (const row of Object.values(rows)) row.stale = true
  assert.deepEqual(build(rows), [], '上次明确关闭，旧数据不再复活为新推送')
  assert.deepEqual(revoked(rows), [], 'stale 不能作为一次破坏性撤回依据')
  for (const row of Object.values(rows)) row.stale = false
  delete rows['provider.status'].value.statuses.trae.closed
  for (const [key, row] of Object.entries(rows)) if (key.endsWith('.snapshot')) {
    delete row.value.enabled; delete row.value.registerProvider
    row.value.registered = false; row.value.providerRegistered = false; row.value.hasApiKey = false
  }
  assert.deepEqual(build(rows).map(p => p.source).sort(), sources)
  assert.deepEqual(revoked(rows), [])
})

test('非法数值（NaN / Infinity / 字符串 / 负数）一律不收', () => {
  const payloads = build({
    'trae/credits.balances': { value: { accounts: [
      { accountId: 'a', nickname: 'A', balance: { total: Number.NaN } },
      { accountId: 'b', nickname: 'B', balance: { total: -1 } },
      { accountId: 'c', nickname: 'C', balance: { total: '12' } },
    ] } },
  })
  assert.deepEqual(payloads, [])
})

test('资源键由渠道规格表派生（账号池 / 商汤 / 自管 / API Key / WorkBuddy）', () => {
  const keys = quotaIngestResourceKeys()
  for (const key of ['trae/credits.balances', 'sensenova-token-plan/plan.snapshot',
    'codearts/managed.snapshot', 'minimax-code/managed.snapshot', 'qianfan/apikey.snapshot', 'workbuddy/workbuddy.snapshot']) {
    assert.ok(keys.includes(key), `缺少 ${key}`)
  }
  assert.equal(new Set(keys).size, keys.length, '不应重复')
  assert.ok(keys.every(key => !/^(astudio|loomy|teleagent)\//.test(key)))
})

test('Raccoon 旧单卡迁移：按套餐推到对应模型面；合并或关停撤旧源，缺读数不撤', () => {
  const owner = 'unified-router-raccoon', pro = owner + '-pro', entry = value => ({ at: NOW, value })
  const free = { id: 'f', plan: 'free' }, subscribed = { id: 'p', plan: 'pro' }
  const rows = {
    'provider.status': entry({ statuses: { raccoon: { closed: false }, 'raccoon-pro': { closed: false } } }),
    'automation/automation.status': entry({ config: { raccoonUnifiedModels: false }, unifiedModelProviders: ['raccoon'] }),
    'raccoon/account.list': entry({ accounts: [free, subscribed] }),
    'raccoon/credits.balances': entry({ accounts: [{ accountId: 'f', balance: { total: 0 } }, { accountId: 'p', balance: { total: 80 } }] }),
  }
  // 旧版本只在 owner 报了一份两侧合计；按新一轮实际 push/revoke 模拟接收方最终持有的卡。
  const live = new Map([[owner, [0, 80]]]), revoked = () => quotaIngestSourcesToRevoke(rows)
  function report() {
    for (const p of build(rows)) live.set(p.source, p.quotas.map(q => q.amount.value))
    for (const source of revoked()) live.delete(source)
    return [...live].sort()
  }
  assert.ok(quotaIngestResourceKeys().includes('raccoon/account.list'))
  assert.ok(!quotaIngestResourceKeys().includes('raccoon-pro/credits.balances'), '子面本身没有第二份余额快照')
  assert.deepEqual(report(), [[owner, [0]], [pro, [80]]])
  rows['provider.status'].value.statuses.raccoon.closed = true
  assert.deepEqual(report(), [[pro, [80]]])
  rows['provider.status'].value.statuses.raccoon.closed = false
  rows['automation/automation.status'].value.config.raccoonUnifiedModels = true
  assert.deepEqual(report(), [[owner, [80]]]); assert.ok(revoked().includes(pro))
  rows['automation/automation.status'].stale = true
  assert.ok(!revoked().includes(pro), '历史合并设置不能作为新的一次撤回依据')
  rows['automation/automation.status'].stale = false; rows['automation/automation.status'].value.config.raccoonUnifiedModels = false
  rows['raccoon/account.list'].value.accounts = [subscribed]
  assert.deepEqual(report(), [[pro, [80]]], '没有免费号时不能保留升级前包含订阅余额的 owner 卡')
  rows['raccoon/account.list'].value.accounts = []
  rows['raccoon/account.list'].stale = true
  assert.ok(!revoked().includes(pro), '账号列表读取失败不应使已知的订阅卡消失')
  rows['raccoon/credits.balances'].value.accounts = []
  assert.ok(!revoked().includes(pro), '余额临时为空不能代替账号列表确认删号')
})

const managed = (accounts, id = 'qwenwork') => card({ [`${id}/managed.snapshot`]: { value: { accounts } } }, `unified-router-${id}`)
const api = (quota, balance = null, id = 'agnes') => card({ [`${id}/apikey.snapshot`]: { value: { quota, balance } } }, `unified-router-${id}`)
const buddy = accounts => card({ 'workbuddy/workbuddy.snapshot': { value: { accounts } } }, 'unified-router-workbuddy')
const plan = pools => card({ 'sensenova-token-plan/plan.snapshot': { value: {
  quota: { status: 'ready', plan: '套餐名称不外传', pools, updatedAt: NOW },
} } }, 'unified-router-sensenova-token-plan')

test('账号池聚合成一条：每号只算一次，不再发 40 行；姓名、分项和内部标识不出现在上报里', () => {
  const accounts = Array.from({ length: 45 }, (_, i) => ({ accountId: `private-${i}`, nickname: '同名用户',
    updatedAt: NOW - i, balance: { total: i, packages: [{ name: 'private-gift', remaining: 10 }] } }))
  const c = card({ 'trae/credits.balances': { value: { accounts } } }, 'unified-router-trae')
  assert.deepEqual(c.quotas, [{ id: 'balance', type: 'amount', label: '可用合计', role: 'balance', amount: { value: 990, unit: '积分', unitKind: 'credit' } }])
  assert.equal(c.coverage, 'complete')
  assert.equal(c.receivedAt, NOW - 44)
  assert.equal(c.ttlMs, 180_000)
  assert.ok(JSON.stringify(c).length < 300)
  assert.doesNotMatch(JSON.stringify(c), /private|同名用户|packages|nickname|poolLabel/)
})

test('账号列表才是启用依据：剔除停用、失效、账号冷却与失去归属的余额，模型冷却不代表全号不可用', () => {
  for (const provider of ['trae', 'qodercn']) {
    const ids = ['disabled', 'bad', 'limited', 'model', 'gone', 'expired']
    const resources = {
      [`${provider}/account.list`]: { value: { accounts: [{ id: ids[0], enabled: false }, { id: ids[1], reloginRequired: true },
        { id: ids[2], accountRateLimitResetAtMs: NOW + 10 }, { id: ids[3], modelRateLimits: { m: NOW + 10 } },
        { id: 'expired', expiresAt: NOW - 1, refreshable: false }] } },
      [`${provider}/credits.balances`]: { value: { accounts: ids.map((accountId, i) => ({ accountId, balance: { total: i + 1 } })) } },
    }
    assert.ok(quotaIngestResourceKeys().includes(`${provider}/account.list`))
    assert.equal(build(resources)[0].quotas[0].amount.value, 4)
    assert.equal(build(resources)[0].coverage, 'partial')
    resources[`${provider}/account.list`].value.accounts = [{ id: 'model', enabled: false }]
    assert.deepEqual(build(resources), [])
    assert.ok(quotaIngestSourcesToRevoke(resources).includes(`unified-router-${provider}`))
  }
})

test('自管账号仅合计当前可用积分，绝不把钱包组成、重复身份或停用账号加到合计', () => {
  const rows = [{ id: 'a', uid: 'first', name: '私有', balance: 20, unit: '积分', windows: [{ name: '赠送', balance: 10 }] },
    { id: 'b', uid: 'second', balance: 0, unit: '积分' }, { id: 'c', enabled: false, balance: 100 }, { id: 'd', uid: 'first', balance: 20 }]
  for (const id of ['qwenwork', 'quwork', 'codearts']) {
    const c = managed(rows, id)
    assert.equal(c.quotas.length, 1)
    assert.equal(c.quotas[0].amount.value, 20)
    assert.doesNotMatch(JSON.stringify(c), /first|second|赠送|私有/)
  }
  assert.equal(managed([{ id: 'a', balance: 0 }]).quotas[0].amount.value, 0)
  assert.equal(managed([{ id: 'a', signedIn: false, balance: 5 }]), undefined)
  assert.equal(managed([{ id: 'a', enabled: false, balance: 5 }]), undefined)
})

test('过期或失败行不拖累整张卡，不用发送时间洗新快照；有效项取最旧采样时间', () => {
  const a = { id: 'a', balance: 99 }
  for (const extra of [{ updatedAt: NOW - 300_000 }, { updatedAt: NOW + 1 }, { updatedAt: 0 }, { error: 'upstream_error' }, { stale: true }]) {
    const row = { ...a, ...extra }
    assert.equal(managed([row]), undefined)
    const c = managed([row, { id: 'b', balance: 13, updatedAt: NOW - 2000 }, { id: 'c', balance: 9, updatedAt: NOW }])
    assert.equal(c.receivedAt, NOW - 2000)
    assert.equal(c.coverage, 'partial')
    assert.equal(c.quotas[0].amount.value, 22)
  }
  const value = { accounts: [a] }
  for (const entry of [{ value }, { at: NOW, value, stale: true }, { at: NOW - 300_000, value }, { at: NOW + 2, value }]) {
    assert.deepEqual(buildQuotaIngestPayloads({ 'qwenwork/managed.snapshot': entry }, { now: () => NOW }), [])
  }
  assert.equal(managed([{ ...a, updatedAt: NOW - 299_999 }]).receivedAt, NOW - 299_999)
})

test('WorkBuddy 只报 Total 与独立预付积分之和，估算窗口不产生 100% 限流', () => {
  const credit = (name, extra) => ({ name, unit: 'credits', ...extra })
  const estimate = { name: '免费额度（token 窗口）', used: 100, estimate: true, balance: 0 }
  const a = { id: 'a', windows: [credit('Credits', { amount: 10, limit: 100, aside: true }),
    credit('Extra credits', { amount: 10, limit: 20, aside: true }), credit('Total credits', { amount: 20, limit: 120 }),
    credit('Prepaid credits', { balance: 40 }), estimate] }
  const c = buddy([a, { id: 'b', windows: [credit('Prepaid credits', { balance: 60 })] }])
  assert.equal(c.quotas.length, 1)
  assert.equal(c.quotas[0].amount.value, 200)
  assert.equal(c.coverage, 'complete')
  assert.doesNotMatch(JSON.stringify(c), /rate-limited|免费额度|预付|Prepaid|Total credits/)
  assert.equal(buddy([{ id: 'a', windows: [estimate] }]), undefined)
  assert.equal(buddy([{ id: 'a', windows: [credit('Total credits', { used: 51 })] }]).quotas[0].percent, 51)
  assert.equal(buddy([{ id: 'a', windows: [{ name: 'Total credits', unit: 'Tokens', used: 100 }] }]), undefined)
  assert.equal(buddy([{ ...a, error: 'auth_error' }]), undefined)
})

test('CodeArts 免费日 Token 与计费积分分别汇总，日界不把旧额度带到今天', () => {
  const a = { id: 'a', balance: 7, windows: [{ name: '总积分包', balance: 7, unit: '积分' },
    { name: '免费日额度', balance: 450, limit: 500, unit: 'Tokens', period: 'day', quotaRole: 'primary' }] }
  const c = managed([a, { ...a, id: 'b' }], 'codearts')
  assert.deepEqual(c.quotas.map(q => [q.amount.value, q.amount.unit]), [[14, '积分'], [900, 'Token']])
  const midnight = Date.parse('2026-11-28T00:01:00+08:00')
  const [next] = buildQuotaIngestPayloads({ 'codearts/managed.snapshot': { at: midnight, value: { accounts: [{ ...a, updatedAt: midnight - 120000 }] } } }, { now: () => midnight })
  assert.deepEqual(next.quotas.map(q => q.amount.value), [7])
})

const mini = (id, five, week, extra = {}) => ({ id, plan: 'M Plan Build', windows: [
  { name: '5 小时额度', unit: '%', balance: five, period: '5h', quotaRole: 'primary' },
  { name: '每周额度', unit: '%', balance: week, period: '7d', quotaRole: 'primary' },
  { name: '赠送积分', creditKind: 'free', quotaRole: 'reference', balance: 999, unit: '积分' },
], ...extra })

test('MiniMax 主窗已用比例正确，套餐档位决定是否需要短窗；不报账号辅助积分', () => {
  const summary = row => managed([row], 'minimax-code')
  const row = mini('account-1', 0, 80)
  const c = summary(row)
  assert.deepEqual(c.quotas.map(w => [w.period, w.percent]), [['5h', 100], ['7d', 20]])
  assert.match(c.quotas[0].label, /M3.1/)
  assert.equal(c.quotas[0].status, 'rate-limited')
  assert.doesNotMatch(JSON.stringify(c), /赠送|积分|999|account-1|模型|M Plan/)
  assert.deepEqual(summary({ ...row, plan: 'M Plan Scale' }).quotas.map(w => w.period), ['7d'])
  row.windows[0].resetsAt = new Date(NOW).toISOString()
  assert.equal(summary(row).coverage, 'partial')
  assert.deepEqual(summary(row).quotas.map(w => w.period), ['7d'])
  row.windows[1].unlimited = true
  assert.match(summary(row).quotas[0].value, /不限量/)
  assert.equal(summary(mini('a', null, null)), undefined)
})

test('多套餐按单号瓶颈而非跨号拼接：90/10 和 20/80 对 M3.1 最高只剩 20%', () => {
  const c = managed([mini('a', 90, 10), mini('b', 20, 80)], 'minimax-code')
  assert.deepEqual(c.quotas.map(w => [w.label, w.percent]), [['M3.1 单号最高', 80], ['周单号最高', 20]])
})

test('API 套餐只发主要窗口，百分比为已用，绝对量折算；不混入旧请求数、赠送明细和重复计量', () => {
  const windows = [{ id: 'window-percent', used: 39.4, remaining: 60.6, resetInMs: 1000 },
    { id: 'monthly-credits', used: 8661.32, limit: 22000, remaining: 13338.68 }, { id: 'weekly-points', remaining: 5, limit: 10 },
    { id: 'weekly-requests', used: 100, limit: 100 }, { id: 'pack-credits', remaining: 40 }]
  const c = api({ status: 'ready', plan: 'private', windows, gifts: [{ modelId: 'private', remaining: 900 }] })
  assert.deepEqual(c.quotas.map(w => [w.period, w.percent]), [['week', 50]])
  for (const w of windows.slice(0, 2)) assert.equal(api({ status: 'ready', windows: [w] }).quotas[0].percent, 39.4)
  assert.doesNotMatch(JSON.stringify(c), /private|900|8661|poolLabel|resetsAt|rate-limited/)
  assert.equal(api({ status: 'ready', windows: [{ id: 'pack-credits', remaining: 40 }] }).quotas[0].amount.value, 40)
  assert.equal(api({ status: 'ready', gifts: [{ modelId: 'private', remaining: 100 }] }), undefined)
})

test('只有实际耗尽才报限流和重置，重置后不继续上报；百分比不靠舍入造假限流', () => {
  const q = remaining => api({ status: 'ready', updatedAt: NOW - 200, windows: [{ id: 'monthly-percent', remaining, resetInMs: 1000 }] })
  assert.equal(q(0.01).quotas[0].percent, 99.9)
  assert.equal(q(0.01).quotas[0].status, undefined)
  assert.equal(q(0).quotas[0].status, 'rate-limited')
  assert.equal(q(0).quotas[0].resetsAt, new Date(NOW + 800).toISOString())
  assert.equal(api({ status: 'ready', updatedAt: NOW - 2000, windows: [{ id: 'monthly-percent', used: 100, resetInMs: 1000 }] }), undefined)
})

test('云知声：设置页估算的 5 小时满额不能冒充真实读数；无总量时保留真实周余量', () => {
  const short = { id: 'window-points', limit: 2000, remaining: 2000, estimate: true }
  const current = windows => api({ status: 'ready', windows }, null, 'unisound')
  assert.equal(current([short]), undefined)
  assert.equal(current([short, { id: 'weekly-points', limit: 500, remaining: 500 }]).quotas[0].period, 'week')
  const c = current([short, { id: 'weekly-points', remaining: 0, limit: null }])
  assert.equal(c.quotas[0].amount.value, 0)
  assert.equal(c.quotas[0].percent, undefined)
})

test('控制台明确零优先；读不到才回退独立 Key 的币种和采样时刻，按量账单只有可用金额也能上报', () => {
  const key = { used: 4, limit: 10, unit: 'USD', updatedAt: NOW - 1000 }
  const zero = api({ status: 'ready', balance: 0 }, key)
  assert.deepEqual(zero.quotas[0].amount, { value: 0, unit: 'CNY', unitKind: 'cash' })
  const fallback = api({ status: 'needs-console', updatedAt: NOW }, key)
  assert.equal(fallback.receivedAt, NOW - 1000)
  assert.deepEqual(fallback.quotas[0].amount, { value: 6, unit: 'USD', unitKind: 'cash' })
  for (const available of [0, 13.5]) {
    const result = api(null, { available, used: null, limit: null, unit: 'CNY', updatedAt: NOW }, 'stepfun-api')
    assert.equal(result.quotas[0].amount.value, available)
  }
  assert.equal(api(null, { used: 0, unlimited: true }), undefined)
  assert.equal(api(null, { ...key, error: true }), undefined)
})

test('商汤每池只报当前较紧的真实周期，池不相加；不重复发套餐名、赠分与正常重置时间', () => {
  const row = { name: '通用池', window5h: { limit: 1200, remaining: 600, resetAt: 1795784382 },
    window7d: { limit: 9000, remaining: 9000 }, grantBalance: 50 }
  const single = plan([row])
  assert.deepEqual(single.quotas.map(q => [q.period, q.percent]), [['5h', 50]])
  assert.doesNotMatch(JSON.stringify(single), /套餐名称|赠送|reset|通用池|poolLabel/)
  const multi = plan([row, { name: '专用池', window7d: { limit: 100, remaining: 0 } }])
  assert.deepEqual(multi.quotas.map(q => [q.poolLabel, q.period, q.percent]), [['通用池', '5h', 50], ['专用池', '7d', 100]])
  assert.ok(multi.quotas.every(q => q.poolScope === 'independent'))
  assert.equal(plan([{ name: '赠送', grantBalance: 15 }]), undefined)
})

test('窗口与摘要数量有硬上限，意外坏数据不能把下一个渠道一起阻断', () => {
  const c = plan(Array.from({ length: 80 }, () => ({ name: 'sk-PRIVATE-DO-NOT-SEND', window7d: { limit: 100, remaining: 30 } })))
  assert.equal(c.quotas.length, 3)
  assert.equal(c.coverage, 'partial')
  assert.doesNotMatch(JSON.stringify(c), /PRIVATE/)
  const data = { 'trae/credits.balances': { at: NOW, value: { get accounts() { throw new Error('bad') } } },
    'qwenwork/managed.snapshot': { at: NOW, value: { accounts: [{ id: 'a', balance: 7 }] } } }
  assert.deepEqual(buildQuotaIngestPayloads(data, { now: () => NOW }).map(p => p.source), ['unified-router-qwenwork'])
})
