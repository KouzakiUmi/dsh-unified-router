// 向 subusage 推送额度（ingest 被动接入）的载荷构造。
// 契约见 dsh-subusage 的 docs/ingest-handoff.md 与 lib/ingest.js。
// 关键口径：**按渠道拆源**（一渠道一张卡，卡标题 = 渠道名），条目才是账号名。
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildQuotaIngestPayloads, quotaIngestSourcesToRevoke, quotaIngestResourceKeys } from '../lib/quota-ingest.js'

const NOW = Date.parse('2026-11-27T10:00:00Z')
const build = resources => buildQuotaIngestPayloads(resources, { now: () => NOW })
const card = (resources, source) => build(resources).find(payload => payload.source === source)

test('账号池渠道：一张卡一个渠道，balance.total 变成 amount 元素', () => {
  const payload = card({
    'trae/credits.balances': { value: { accounts: [
      { accountId: 'trae-1', nickname: '账号一', balance: { total: 2196.998, packages: [] } },
    ] } },
  }, 'unified-router-trae')
  assert.ok(payload, '应生成 TRAE 卡')
  assert.equal(payload.label, 'TRAE')
  assert.equal(payload.state, 'ok')
  assert.equal(payload.ttlMs, 600000)
  assert.equal(payload.receivedAt, NOW)
  const [quota] = payload.quotas
  assert.equal(quota.type, 'amount')
  assert.equal(quota.role, 'balance')
  assert.equal(quota.label, '余额')
  assert.equal(quota.poolLabel, '账号一')
  assert.equal(quota.amount.value, 2196.998)
  assert.equal(quota.amount.unitKind, 'credit')
  assert.match(quota.id, /^unified-router:trae:[0-9a-z]+$/)
})

test('按渠道拆源：不同渠道各自成卡，不混在一张卡里', () => {
  const payloads = build({
    'trae/credits.balances': { value: { accounts: [{ accountId: 't1', nickname: 'T', balance: { total: 1 } }] } },
    'codearts/managed.snapshot': { value: { accounts: [{ id: 'c1', name: 'C', balance: 2, unit: '积分' }] } },
  })
  assert.deepEqual(payloads.map(payload => payload.source).sort(), ['unified-router-codearts', 'unified-router-trae'])
  const trae = payloads.find(payload => payload.source === 'unified-router-trae')
  assert.equal(trae.label, 'TRAE')
  assert.equal(trae.quotas.length, 1)
})

test('自管渠道：balance 数字 + 渠道单位', () => {
  const payload = card({
    'codearts/managed.snapshot': { value: { accounts: [
      { id: 'codearts-1', name: 'CodeArts 账号', balance: 3264.75, unit: '积分' },
    ] } },
  }, 'unified-router-codearts')
  const [quota] = payload.quotas
  assert.equal(quota.amount.value, 3264.75)
  assert.equal(quota.amount.unit, '积分')
  assert.equal(quota.amount.unitKind, 'credit')
})

test('WorkBuddy：used 已是百分比，缺失时按绝对已用量换算', () => {
  const payload = card({
    'workbuddy/workbuddy.snapshot': { value: { accounts: [
      { id: 'workbuddy-1', name: 'WB', windows: [
        { name: 'Total credits', used: 51, amount: 510, limit: 1000, resetsAt: '2026-11-30T15:59:59.000Z' },
        { name: 'Credits', used: 100, aside: true },
        { name: 'Tokens', used: null, amount: 31.13, limit: 500 },
        { name: 'Percent only', used: 100, limit: null },
      ] },
    ] } },
  }, 'unified-router-workbuddy')
  const [quota] = payload.quotas
  assert.equal(quota.type, 'window')
  assert.equal(quota.percent, 51)
  assert.equal(payload.quotas[1].percent, 6.2)
  assert.equal(payload.quotas[2].status, 'rate-limited')
  assert.equal(payload.quotas.length, 3, '参考窗口不进入接收端限流判断')
  assert.equal(quota.resetsAt, '2026-11-30T15:59:59.000Z')
  assert.equal(quota.poolScope, 'independent')
})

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
    'minimax-code/managed.snapshot': entry({ enabled: false, registered: true, accounts: [{ id: 'a', balance: 8 }] }),
    'workbuddy/workbuddy.snapshot': entry({ enabled: false, accounts: [{ id: 'a', windows: [{ name: '旧窗口', used: 10 }] }] }),
    'stepfun/apikey.snapshot': entry({ registerProvider: false, hasApiKey: true, providerRegistered: true, quota: { status: 'ready', balance: 8 } }),
    'sensenova-token-plan/plan.snapshot': entry({ registerProvider: false, hasApiKey: true, quota: { status: 'ready', pools: [{ name: '旧', grantBalance: 8 }] } }),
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
  assert.deepEqual(report(), [[owner, [0, 80]]]); assert.ok(revoked().includes(pro))
  rows['automation/automation.status'].stale = true
  assert.ok(!revoked().includes(pro), '历史合并设置不能作为新的一次撤回依据')
  rows['automation/automation.status'].stale = false; rows['automation/automation.status'].value.config.raccoonUnifiedModels = false
  rows['raccoon/account.list'].value.accounts = [subscribed]
  assert.deepEqual(report(), [[pro, [80]]], '没有免费号时不能保留升级前包含订阅余额的 owner 卡')
  rows['raccoon/account.list'].value.accounts = []
  rows['raccoon/account.list'].stale = true
  assert.ok(!revoked().includes(pro), '账号列表读取失败不应使已知的订阅卡消失')
})

test('MiniMax：只推真实套餐窗（已用比例）、按来源单列辅助积分，不算成通用余额', () => {
  const flash = 'MiniMax-M3.1-Flash', m4 = 'MiniMax-M4', resetsAt = new Date(NOW + 3600_000).toISOString()
  const key = 'minimax-code/managed.snapshot', id = 'unified-router-minimax-code'
  const quota = (windows, plan = 'M Plan Build', extra = {}) => card({ [key]: { at: NOW, value: { enabled: true, accounts: [{ id: 'a', plan, windows, ...extra }] } } }, id)
  const primary = (period, name, remaining) => ({ name, quotaRole: 'primary', period, models: period === '5h' ? [flash] : [flash, m4], unit: '%', balance: remaining, resetsAt })
  const reference = (creditKind, balance) => ({ name: creditKind, quotaRole: 'reference', creditKind, balance, unit: '积分' })
  const five = primary('5h', '5 小时额度', 0), weekly = primary('7d', '每周额度', 80)
  const amounts = [reference('total', 400), reference('free', 400), reference('purchased', 0), reference('checkin', 40)]
  const ok = quota([five, weekly, ...amounts])
  assert.equal(ok.coverage, 'complete')
  const windows = ok.quotas.filter(q => q.type === 'window')
  assert.deepEqual(windows.map(w => [w.period, w.percent, w.resetsAt]), [['5h', 100, new Date(resetsAt).toISOString()], ['7d', 20, new Date(resetsAt).toISOString()]])
  assert.ok(windows[0].scope.includes(flash) && !windows[0].scope.includes(m4)); assert.ok(windows[1].scope.includes(m4))
  const money = ok.quotas.filter(q => q.type === 'amount')
  assert.deepEqual(money.map(q => q.role).sort(), ['bonus', 'bonus', 'wallet'])
  assert.deepEqual(money.filter(q => q.role === 'wallet').map(q => q.amount.value), [0])
  assert.ok(money.every(q => !q.status && !Object.hasOwn(q, 'updatedAt') && q.aggregation?.balance === 'forbid'))
  const scale = quota([five, weekly], 'M Plan Scale'); assert.deepEqual(scale.quotas.map(q => q.period), ['7d'])
  const missing = quota([five, ...amounts]); assert.equal(missing.coverage, 'partial')
  assert.deepEqual(missing.quotas.filter(q => q.type === 'window').map(w => w.period), ['5h'])
  const expired = quota([{ ...five, resetsAt: new Date(NOW).toISOString() }, weekly])
  assert.equal(expired.coverage, 'partial'); assert.deepEqual(expired.quotas.map(q => [q.period, q.percent]), [['7d', 20]])
  const onlyGrant = quota(amounts); assert.equal(onlyGrant.coverage, 'partial')
  assert.ok(!onlyGrant.quotas.some(q => q.type === 'window' || q.role === 'balance'))
  const legacy = quota([{ name: '积分', balance: 399, unit: '积分', display: '赠送 399' }], 'M Plan Build', { balance: 399 })
  assert.equal(legacy.quotas.some(q => q.role === 'bonus' || q.role === 'wallet'), false)
  assert.match(JSON.stringify(legacy.quotas), /适用范围未核实/)
  const unlimited = quota([{ ...weekly, balance: null, unlimited: true }], 'M Plan Scale')
  assert.deepEqual(unlimited.quotas.map(q => q.type), ['status']); assert.match(JSON.stringify(unlimited), /不限量/)
  assert.deepEqual(quota([]), undefined, '完全缺失保留上次，不推算窗口、更不编零')
})

test('自管渠道只推明确声明的独立套餐窗及该账号自己的余额，不把钱包分项当窗口', () => {
  const payload = card({ 'qwenwork/managed.snapshot': { value: { accounts: [{ id: 'a', balance: 9, unit: '积分', windows: [
    { name: '日钱包', used: 100, limit: 10, balance: 0 },
    { name: '5 小时任务', period: '5h', quotaRole: 'primary', used: 20 },
    { name: '周任务', period: '7d', quotaRole: 'primary', amount: 30, limit: 200 },
    { name: '周参考', period: '7d', quotaRole: 'reference', used: 100 },
  ] }] } } }, 'unified-router-qwenwork')
  assert.deepEqual(payload.quotas.filter(q => q.type === 'amount').map(q => q.amount.value), [9])
  assert.deepEqual(payload.quotas.filter(q => q.type === 'window').map(q => [q.label, q.period, q.percent]), [['5 小时任务', '5h', 20], ['周任务', '7d', 15]])
})

test('API Key 渠道：quota.windows 折算百分比，*-percent 直接用 used', () => {
  const payloads = build({
    'qianfan/apikey.snapshot': { value: {
      quota: { status: 'ready', balance: null, updatedAt: NOW, windows: [
        { id: 'monthly-credits', used: 8661.32, limit: 22000, remaining: 13338.68, resetInMs: 2413997701 },
      ] },
      balance: null,
    } },
    'bailian/apikey.snapshot': { value: {
      quota: { status: 'ready', windows: [{ id: 'monthly-percent', used: 39.4, limit: 100, remaining: 60.6 }] },
      balance: null,
    } },
    'agnes/apikey.snapshot': { value: {
      quota: { status: 'needs-console' },
      balance: { used: 0, limit: null, unlimited: true, unit: 'USD' },
    } },
  })
  const qianfan = payloads.find(payload => payload.source === 'unified-router-qianfan')
  const credits = qianfan.quotas[0]
  assert.equal(credits.percent, 39.4)
  // 重置时间由数据时间（quota.updatedAt）+ resetInMs 推出，不随推送时刻后移。
  assert.equal(credits.resetsAt, new Date(NOW + 2413997701).toISOString())
  const bailian = payloads.find(payload => payload.source === 'unified-router-bailian')
  assert.equal(bailian.quotas[0].percent, 39.4)
  // needs-console + 无限额度 → 无条目，接收端会整条拒收，故不产出该卡。
  assert.equal(payloads.some(payload => payload.source === 'unified-router-agnes'), false)
})

test('控制台余额 0 优先于 API 余额，且不借 API 的 USD 单位', () => {
  const payload = card({
    'agnes/apikey.snapshot': { value: {
      quota: { status: 'ready', balance: 0, windows: [], updatedAt: NOW },
      balance: { used: 12, limit: 12, unlimited: false, unit: 'USD', updatedAt: NOW },
    } },
  }, 'unified-router-agnes')
  const balance = payload.quotas.find(quota => quota.type === 'amount')
  assert.ok(balance)
  assert.equal(balance.amount.value, 0, '控制台明确 0 要如实报')
  assert.equal(balance.amount.unit, undefined, '控制台投影没有单位字段，不能借 USD')
})

test('quota 非 ready 时仍报 API 余额', () => {
  const payload = card({
    'agnes/apikey.snapshot': { value: {
      quota: { status: 'needs-console' },
      balance: { used: 4, limit: 10, unlimited: false, unit: 'USD', updatedAt: NOW },
    } },
  }, 'unified-router-agnes')
  assert.equal(payload.quotas.find(quota => quota.type === 'amount')?.amount.value, 6)
})

test('窗口只给 remaining 时按 limit - remaining 折算', () => {
  const payload = card({
    'agnes/apikey.snapshot': { value: {
      quota: { status: 'ready', updatedAt: NOW, windows: [{ id: 'monthly-credits', used: null, limit: 10, remaining: 5 }] },
      balance: null,
    } },
  }, 'unified-router-agnes')
  assert.equal(payload.quotas[0].percent, 50)
})

test('商汤池窗口用绝对 resetAt 与真实周期（5h / 7d）', () => {
  const payload = card({
    'sensenova-token-plan/plan.snapshot': { value: {
      updatedAt: NOW,
      quota: { status: 'ready', plan: 'Free Plan', updatedAt: NOW, pools: [
        { name: '通用积分池', window5h: { limit: 120000, remaining: 60000, resetAt: 1795784382 },
          window7d: { limit: 1200000, remaining: 1200000, resetAt: 1796169582 }, grantBalance: 0 },
      ] },
    } },
  }, 'unified-router-sensenova-token-plan')
  const five = payload.quotas.find(quota => quota.id.includes(':window5h:'))
  assert.equal(five.period, '5h')
  assert.equal(five.percent, 50)
  assert.equal(five.resetsAt, new Date(1795784382 * 1000).toISOString())
  assert.equal(payload.quotas.find(quota => quota.id.includes(':window7d:')).period, '7d')
  assert.equal(payload.quotas.find(quota => quota.type === 'plan').value, 'Free Plan')
})

test('按接收端分别限制 16 个窗口和 40 个其他元素，截断标 partial', () => {
  const windows = Array.from({ length: 60 }, (_, index) => ({ id: `w-${index}`, used: 1, limit: 10 }))
  const payloads = build({
    'trae/credits.balances': { value: { accounts: Array.from({ length: 41 }, (_, i) => ({ accountId: `t${i}`, balance: { total: 5 }, updatedAt: i === 40 ? NOW - 1000 : NOW })) } },
    'agnes/apikey.snapshot': { value: { quota: { status: 'ready', updatedAt: NOW, windows, balance: 5 }, balance: null } },
  })
  const agnes = payloads.find(payload => payload.source === 'unified-router-agnes')
  assert.equal(agnes.quotas.filter(quota => quota.type === 'window').length, 16)
  assert.equal(agnes.quotas[0].type, 'amount')
  assert.equal(agnes.coverage, 'partial')
  const trae = payloads.find(payload => payload.source === 'unified-router-trae')
  assert.equal(trae.quotas.length, 40)
  assert.equal(trae.coverage, 'partial')
  assert.equal(trae.receivedAt, NOW, '被截断项的数据时间不影响已推送结果')
})

test('API Key 窗口使用可读名称，不重复渠道前缀', () => {
  const payload = card({
    'stepfun/apikey.snapshot': { value: { quota: { status: 'ready', updatedAt: NOW, windows: [
      { id: 'monthly-credits', used: 1, limit: 10, remaining: 9 },
    ] } } },
  }, 'unified-router-stepfun')
  assert.equal(payload.quotas[0].label, '月度 Credit')
  assert.equal(payload.quotas[0].poolLabel, 'Step Plan')
})

test('云知声赠送额度是次要金额，不作为可耗尽窗口', () => {
  const payload = card({
    'unisound/apikey.snapshot': { value: { quota: { status: 'ready', updatedAt: NOW, windows: [
      { id: 'window-points', used: 0, limit: 100, remaining: 100 },
      { id: 'weekly-points', used: 10, limit: 100, remaining: 90 },
    ], gifts: [
      { modelId: 'u2-radimed', used: 10, limit: 10, remaining: 0, unit: 'TOKEN' },
    ] } } },
  }, 'unified-router-unisound')
  assert.deepEqual(payload.quotas.filter(row => row.type === 'window').map(row => row.label), ['5 小时积分', '周积分'])
  const gift = payload.quotas.find(row => row.type === 'amount')
  assert.equal(gift.role, 'bonus')
  assert.equal(gift.label, 'u2-radimed 赠送')
  assert.equal(gift.amount.value, 0)
  assert.equal(gift.amount.unit, 'Token')
  assert.equal(gift.status, undefined)
})

test('账号与窗口标签只保留本地名称，池标题不重复账号', () => {
  const payload = card({
    'workbuddy/workbuddy.snapshot': { value: { accounts: [{ id: 'w1', name: '主号', windows: [
      { name: 'Total credits', used: 10, limit: 100, unit: 'credits' },
    ] }] } },
  }, 'unified-router-workbuddy')
  assert.equal(payload.quotas[0].poolLabel, '主号')
  assert.equal(payload.quotas[0].label, 'Total credits')
})

test('商汤赠送积分是 bonus，不进入主余额', () => {
  const payload = card({
    'sensenova-token-plan/plan.snapshot': { value: { quota: { status: 'ready', updatedAt: NOW, pools: [
      { name: '通用池', window5h: { limit: 100, remaining: 50 }, grantBalance: 0 },
    ] } } },
  }, 'unified-router-sensenova-token-plan')
  const bonus = payload.quotas.find(row => row.type === 'amount')
  assert.equal(bonus.role, 'bonus')
  assert.equal(bonus.label, '赠送')
})

test('receivedAt 取保留项里最旧的数据时间（新快照不能把旧数据洗成 fresh）', () => {
  const payload = card({
    'trae/credits.balances': { value: { accounts: [
      { accountId: 'trae-old', nickname: '旧', balance: { total: 10 }, updatedAt: NOW - 3600_000 },
      { accountId: 'trae-new', nickname: '新', balance: { total: 20 }, updatedAt: NOW },
    ] } },
  }, 'unified-router-trae')
  assert.equal(payload.receivedAt, NOW - 3600_000)
})

test('账号级 error 与目录失败报 partial；needs-console 不算', () => {
  const failed = card({
    'workbuddy/workbuddy.snapshot': { value: { accounts: [
      { id: 'wb-1', name: 'WB', error: 'auth_error', windows: [{ name: 'Credits', used: 1, limit: 10 }] },
    ] } },
  }, 'unified-router-workbuddy')
  assert.equal(failed.coverage, 'partial')
  const consoleMissing = card({
    'qianfan/apikey.snapshot': { value: { quota: { status: 'needs-console' }, balance: null } },
  }, 'unified-router-qianfan')
  assert.equal(consoleMissing, undefined, '无条目时不产出卡（接收端会拒收空载荷）')
})
