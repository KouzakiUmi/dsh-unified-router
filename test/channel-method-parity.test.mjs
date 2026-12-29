// 客户端与宿主的**方法集一致性**（防漂移）。
//
// 背景：方法清单曾经在宿主 `lib/rpc.js` 与客户端 `core.js` 各写一遍。加渠道或改端点
// 名时漏改一侧的表现是「按钮点了报『不支持此操作』」或「界面能点、后端拒绝」，
// 而两处各自都能单测通过 —— 只有把两份放在一起比对才拦得住。
//
// 现在客户端由 `lib/channel-specs.js` 的 `clientMethodSets()` 派生，本用例锁死：
//   1. 客户端声明的每个方法，宿主都必须接受（否则就是死按钮）；
//   2. 宿主只比客户端多**明确登记的**宿主内部端点（挡住「新端点忘了接进界面」）；
//   3. 各分类集合与规格表逐项一致（挡住「又手写一份」）；
//   4. 规格表自身自洽（专属方法唯一归属、类别前缀不串）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { publicResult } from '../lib/web-host.js'
import { publicCheckinStatus, settingsCheckinAdapters, settingsResources, settingsTaskAdapters, updateSettingsSnapshots } from '../lib/settings-providers.js'
import {
  CHANNEL_SPECS, GLOBAL_METHODS, HOST_INTERNAL_METHODS, INVALIDATE_RULES, KIND_METHODS, KIND_RESOURCES, RETIRED_CHANNEL_IDS,
  allChannelMethods, clientMethodSets, invalidationRule, methodsOfKind,
} from '../lib/channel-specs.js'

/** 客户端可能发起的全部方法（各个分类集合的并集）。 */
function clientUnion(sets = clientMethodSets()) {
  return new Set([...sets.all, ...sets.plan, ...sets.workbuddy, ...sets.apikey, ...sets.managed, ...sets.automation])
}

test('客户端方法集全部落在宿主白名单内：不存在「界面能点、宿主拒绝」的死按钮', () => {
  const host = allChannelMethods()
  const unknown = [...clientUnion()].filter(method => !host.has(method))
  assert.deepEqual(unknown, [], '客户端声明了宿主不认识的方法')
})

test('宿主只比客户端多 HOST_INTERNAL_METHODS：新增端点时必须显式决定要不要开放给界面', () => {
  const host = allChannelMethods()
  const client = clientUnion()
  const hostOnly = [...host].filter(method => !client.has(method)).sort()
  assert.deepEqual(hostOnly, [...HOST_INTERNAL_METHODS].sort(),
    '宿主多出来的方法必须正好是登记的宿主内部端点；否则说明有新端点没接进客户端白名单')
  // 这些端点都必须真是宿主调度独占的：客户端既不声明，也不经由 provider.rpcMethods 声明。
  for (const method of HOST_INTERNAL_METHODS) {
    assert.ok(host.has(method), `${method} 必须仍在宿主白名单里`)
    assert.equal(client.has(method), false, `${method} 不该出现在客户端白名单里`)
  }
})

test('各分类集合与规格表逐项一致（挡住「又手写一份」）', () => {
  const sets = clientMethodSets()
  const omit = new Set(HOST_INTERNAL_METHODS)
  const expected = kind => [...new Set([...methodsOfKind(kind).read, ...methodsOfKind(kind).write])]
    .filter(method => !omit.has(method)).sort()

  assert.deepEqual([...sets.plan].sort(), expected('plan'), 'plan 类别的方法集漂移')
  assert.deepEqual([...sets.workbuddy].sort(), expected('workbuddy'), 'workbuddy 类别的方法集漂移')
  assert.deepEqual([...sets.apikey].sort(), expected('apikey'), 'apikey 类别的方法集漂移')
  assert.deepEqual([...sets.managed].sort(), expected('managed'), 'managed 类别的方法集漂移')
  assert.deepEqual([...sets.automation].sort(),
    GLOBAL_METHODS.filter(method => method.startsWith('automation.')).sort(), 'automation 方法集漂移')
  assert.deepEqual([...sets.extensions].sort(),
    GLOBAL_METHODS.filter(method => method.startsWith('extensions.')).sort(), 'extensions 方法集漂移')

  // `all` = pack 类别（收窄后）+ 全局方法 + 单 Key 订阅类别。
  const allExpected = new Set([...expected('pack'), ...GLOBAL_METHODS, ...expected('plan')])
  assert.deepEqual([...sets.all].sort(), [...allExpected].sort(), '客户端主白名单漂移')
})

test('规格表自洽：每个渠道的专属方法都被宿主白名单收录且只归属一个渠道', () => {
  const host = allChannelMethods()
  const owners = new Map()
  for (const spec of CHANNEL_SPECS) {
    for (const method of spec.methods?.extra ?? []) {
      assert.ok(host.has(method), `渠道 ${spec.id} 的专属方法 ${method} 没进宿主白名单`)
      assert.equal(owners.has(method), false, `专属方法 ${method} 被 ${owners.get(method)} 与 ${spec.id} 同时声明`)
      owners.set(method, spec.id)
    }
    if (spec.registered === false) continue
    const kindMethods = new Set([...methodsOfKind(spec.kind).read, ...methodsOfKind(spec.kind).write])
    for (const method of spec.methods?.write ?? []) {
      assert.ok(kindMethods.has(method), `渠道 ${spec.id} 声明了 ${spec.kind} 类别之外的方法 ${method}`)
    }
  }
})

test('KIND_METHODS 的方法都归属于它自己的类别前缀', () => {
  // 挡住「把某类别的方法写进另一个类别的表」这类手误：它不会报错，只会让宿主
  // 按错误的类别做渠道校验（例如把 managed.* 当成账号池方法）。
  const OWN_PREFIX = { plan: 'plan.', workbuddy: 'workbuddy.', apikey: 'apikey.', managed: 'managed.' }
  for (const [kind, group] of Object.entries(KIND_METHODS)) {
    for (const method of [...group.read, ...group.write]) {
      if (!OWN_PREFIX[kind]) {
        assert.equal(/^(plan|workbuddy|apikey|managed|automation)\./.test(method), false,
          `pack 类别里混进了别的类别的方法：${method}`)
        continue
      }
      assert.ok(method.startsWith(OWN_PREFIX[kind]), `${kind} 类别里混进了别的方法：${method}`)
    }
  }
})

test('退役渠道不得同时留在规格表里（否则会一边注册、一边被清扫）', () => {
  const registered = new Set(CHANNEL_SPECS.map(spec => spec.id))
  assert.deepEqual(RETIRED_CHANNEL_IDS.filter(id => registered.has(id)), [],
    '退役渠道仍在规格表里：宿主会注册它，同时启动清扫又会删它的账号')
})

test('每个类别写方法的成功响应过真实投影后，至少更新一项已登记资源', async () => {
  // 渠道写方法的归属不能从同一张方法表推断；实际运行处理器，且令补丁命中目标行。
  const resources = settingsResources(() => assert.fail('无需采集'), publicResult)
  const globals = new Set(['automation/automation.status', 'daily/checkin.status'])
  const id = 'fixture-account', modelId = 'fixture-model'
  for (const [kind, { write }] of Object.entries(KIND_METHODS)) {
    const provider = CHANNEL_SPECS.find(spec => spec.kind === kind && spec.registered !== false && spec.card !== false).id
    const previous = { statuses: { [provider]: {} }, models: [{ id: modelId }], accounts: [{ id, accountId: id }] }
    const payload = { provider, enabled: false, accountId: id, modelId, patch: { enabled: false } }
    const raw = { id, accountId: id, modelId, name: '新名', enabled: false, done: true, success: true, signedIn: true,
      loginUrl: 'https://login.example/', enabledModelIds: [], routeObservation: { status: 'restricted', checkedAt: 1 } }
    for (const method of write) {
      const touched = []
      await updateSettingsSnapshots({ changed(key, patch) {
        assert.ok(resources.has(key) || globals.has(key), `${method}: 未登记资源 ${key}`)
        patch?.(previous)
        touched.push(key)
      } }, method, payload, publicResult(method, raw))
      assert.ok(touched.length > 0, `${method}: 成功写入未触发失效`)
    }
  }
})

test('失效规则本身自洽：资源名合法、不重复、不吞掉只有读语义的方法', () => {
  const RESOURCES = new Set(['provider.status', 'account.list', 'model.list', 'model.params', 'credits.balances'])
  const seen = new Map()
  for (const rule of INVALIDATE_RULES) {
    assert.ok(rule.id && typeof rule.id === 'string', '规则必须有 id')
    assert.ok(rule.methods.length > 0, `${rule.id} 没有任何方法`)
    assert.ok(rule.resources.length > 0, `${rule.id} 没有任何资源`)
    for (const resource of rule.resources) assert.ok(RESOURCES.has(resource), `${rule.id} 声明了未采集的资源 ${resource}`)
    for (const method of rule.methods) {
      assert.equal(seen.has(method), false, `${method} 同时属于 ${seen.get(method)} 与 ${rule.id}`)
      seen.set(method, rule.id)
    }
  }
  // `credits.status` / `onboarding.status` 是**只读**核实端点：写进失效规则只会
  // 每次轮询都触发一次无意义的重采集。小浣熊的每日领取已整体移除，不再有对应端点。
  for (const readOnly of HOST_INTERNAL_METHODS.filter(method => method.endsWith('.status'))) {
    assert.equal(invalidationRule(readOnly), null, `${readOnly} 是只读端点，不该有失效规则`)
  }
  assert.equal(invalidationRule('raccoon.checkin'), null, '小浣熊签到端点已移除')
  // 登录结束（含失败清占位）才刷新；等待中不刷新。领取只刷额度。
  assert.equal(invalidationRule('login.poll').whenDone, true)
  assert.deepEqual([...invalidationRule('onboarding.claim').resources], ['credits.balances'])
  assert.deepEqual([...invalidationRule('account.delete').resources].sort(),
    ['account.list', 'credits.balances', 'provider.status'])
})

test('登录轮询只在终态刷新账号与额度，取消或失败也不能残留占位', async () => {
  for (const done of [false, true]) for (const success of [false, true]) {
    const touched = []
    await updateSettingsSnapshots({ changed(key) { touched.push(key) } }, 'login.poll',
      { provider: 'raccoon', accountId: 'fixture' }, { done, success })
    assert.deepEqual(touched, done ? ['provider.status', 'raccoon/account.list', 'raccoon/credits.balances'] : [])
  }
})

test('账号池渠道的 vendor 形参位：规格表登记的必须真实存在、且不重复', async () => {
  // 形参位错/漏的后果是把后面的 modelAdapters / config 顶到错误的形参上，类型层面
  // 看不出来。形参顺序住在 lib/pack-slots.js（实现与用例共用同一份）。
  const { VENDOR_SLOTS } = await import('../lib/pack-slots.js')
  const poolSpecs = CHANNEL_SPECS.filter(spec => spec.kind === 'pack' && spec.registered !== false && spec.accountPool !== false)
  assert.ok(poolSpecs.length > 0, '至少要有一个账号池渠道')
  for (const spec of poolSpecs) {
    assert.ok(typeof spec.packSlot === 'string', `${spec.id} 没有登记 packSlot`)
    assert.ok(VENDOR_SLOTS.includes(spec.packSlot), `${spec.id} 的 packSlot 不在 vendor 签名里：${spec.packSlot}`)
  }
  // 共用账号池的第二张模型面（raccoon-pro）不得再占一个形参位。
  const withPool = poolSpecs.map(spec => spec.packSlot)
  assert.deepEqual([...new Set(withPool)].sort(), [...withPool].sort(), '两个账号池渠道占用了同一个 vendor 形参位')
  const faces = CHANNEL_SPECS.filter(spec => spec.kind === 'pack' && spec.accountPool === false)
  assert.ok(faces.every(spec => spec.packSlot === undefined), '共用账号池的模型面不该登记形参位')
})

test('WorkBuddy 账号写结果只公开补丁所需字段，停用时不被缺省值覆盖', async () => {
  const id = 'workbuddy-12345678'
  for (const method of ['workbuddy.setAccountEnabled', 'workbuddy.updateAccount']) {
    const value = publicResult(method, { id, name: '新名', enabled: false, credentialRef: 'PRIVATE' })
    assert.deepEqual(value, { id, enabled: false, ...(method === 'workbuddy.updateAccount' ? { name: '新名' } : {}) })
    const old = { accounts: [{ id, name: '旧名', enabled: true }] }
    await updateSettingsSnapshots({ changed(key, patch) {
      assert.equal(key, 'workbuddy/workbuddy.snapshot')
      assert.deepEqual(patch(old).accounts[0], { id, name: method === 'workbuddy.updateAccount' ? '新名' : '旧名', enabled: false })
    } }, method, { provider: 'workbuddy', accountId: id }, value)
  }
})

test('账号池签到日界、核实与登录奖励适配器由规格声明派生', () => {
  const adapters = settingsCheckinAdapters({ standalone: true, rpc: async () => ({}) })
  assert.equal(adapters.get('qodercn').resetHour, 10)
  assert.equal(typeof adapters.get('qodercn').verify, 'function')
  assert.equal(typeof adapters.get('trae').verify, 'function')
  assert.equal(adapters.get('trae').resetHour, 0)
  const tasks = settingsTaskAdapters({ standalone: true, rpc: async () => ({}) })
  assert.equal(tasks.has('raccoon'), true)
  assert.equal(tasks.has('qodercn'), false)
})

test('账号池套餐刷新只对声明该能力的渠道发送', async () => {
  const reads = []
  const resources = settingsResources(async (method, payload) => {
    reads.push({ method, payload })
    return { accounts: [] }
  }, publicResult)
  await resources.get('raccoon/account.list').collect(new AbortController().signal, { fresh: false })
  await resources.get('qodercn/account.list').collect(new AbortController().signal, { fresh: true })
  assert.equal(reads[0].payload.refreshPlan, true)
  assert.equal(reads[1].payload.refreshPlan, undefined)
  assert.equal(reads[1].payload.forcePlanRefresh, undefined)
})

test('WorkBuddy 重登乐观补丁原位替换，不把账号移到末尾', async () => {
  const previous = { accounts: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }, { id: 'c', name: '丙' }] }
  const value = publicResult('workbuddy.login', { id: 'a', signedIn: true, accountId: 'acc-a', uid: 'u-a' })
  await updateSettingsSnapshots({ changed(key, patch) {
    if (key !== 'workbuddy/workbuddy.snapshot') return
    assert.deepEqual(patch(previous).accounts.map(account => account.id), ['a', 'b', 'c'])
  } }, 'workbuddy.login', { provider: 'workbuddy' }, value)
})

test('API Key 保存结果只公开已保存与已发布；旧管理器缺发布状态不臆造', () => {
  for (const published of [false, true, undefined]) {
    const value = publicResult('apikey.setKey', { hasApiKey: true, published, apiKey: 'PRIVATE' })
    assert.deepEqual(value, { hasApiKey: true, ...(published === undefined ? {} : { published }) })
  }
})

test('小浣熊签到端点已从宿主白名单移除：三个方法都不能再被调用', () => {
  // 每日领取整体移除后，残留的方法名必须真的调不动 —— 只比对「内部方法集差集」
  // 抓不到「方法还在白名单里但没人用」这种残留。
  const host = allChannelMethods()
  for (const method of ['raccoon.checkin', 'raccoon.checkinStatus', 'raccoon.claimRelay']) {
    assert.equal(host.has(method), false, `${method} 仍在宿主白名单里`)
    assert.equal(invalidationRule(method), null, `${method} 仍登记了写后失效规则`)
  }
  // 旧快照里残留的 raccoon 签到行必须被公开投影过滤掉，不能回到界面上。
  const projected = publicCheckinStatus({
    enabled: true,
    providers: {
      raccoon: { date: '2026-12-13', resetHour: 0, accounts: [{ accountId: 'raccoon-a', kind: 'inactive' }] },
      trae: { date: '2026-12-13', resetHour: 0, accounts: [{ accountId: 'trae-a', kind: 'claimed', credit: 100, creditEvidence: 'balance' }] },
    },
  })
  assert.deepEqual(Object.keys(projected.providers), ['trae'], '旧快照里的 raccoon 行必须被过滤')
  assert.equal(projected.providers.trae.accounts[0].creditEvidence, 'balance')
})

test('KIND_RESOURCES 覆盖全部渠道类型，且所有声明方法均落在对应 KIND_METHODS 内', () => {
  assert.deepEqual(Object.keys(KIND_RESOURCES).sort(), Object.keys(KIND_METHODS).sort())
  for (const [kind, resource] of Object.entries(KIND_RESOURCES)) {
    const read = new Set(KIND_METHODS[kind].read)
    const write = new Set(KIND_METHODS[kind].write)
    assert.ok(read.has(resource.quota), `${kind}.quota (${resource.quota}) 不在 read 方法集中`)
    assert.ok(read.has(resource.catalog), `${kind}.catalog (${resource.catalog}) 不在 read 方法集中`)
    if (resource.params) assert.ok(read.has(resource.params), `${kind}.params (${resource.params}) 不在 read 方法集中`)
    for (const item of resource.quotaResources) assert.ok(read.has(item), `${kind}.quotaResources (${item}) 不在 read 方法集中`)
    assert.ok(write.has(resource.setParams), `${kind}.setParams (${resource.setParams}) 不在 write 方法集中`)
  }
})
