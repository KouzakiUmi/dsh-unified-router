// 第 08–10 项的回归：会话路由映射、API 额度能力声明与两端展示、小浣熊统一模型判据。
// 全部样本都是内存里的公开快照，不读文件、不发请求、不碰真实账号与账单。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { CHANNEL_SPECS, catalogsChangedBy, channelSpec, providersWithCapability, settingsChannelForRoute, unifiedModelsMode } from '../lib/channel-specs.js'
import { apikeyProvider } from '../lib/apikey-providers.js'
import { buildQuotaData } from '../lib/go-quota/panel.js'
import { channelFor } from '../lib/go-quota/channels.js'
import { quotaFamilyMode } from '../lib/quota-channel-state.js'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  .replace('return { name: \'dsh-unified-router\'', 'return { quotaPillData, quotaRoute, name: \'dsh-unified-router\'')
let plugin
const React = { createElement: (type, props, ...children) => ({ type, props, children }),
  useSyncExternalStore: (_subscribe, snapshot) => snapshot(), useCallback: fn => fn,
  useId: () => 'fixture', useState: initial => [initial, () => {}], useEffect() {} }
vm.runInNewContext(source, { AbortController, setTimeout, clearTimeout, setInterval, clearInterval, URL,
  window: { __ModuleLoader__: { load: module => { plugin = module.factory(() => React) } } } })
const { quotaPillData, quotaRoute } = plugin

const doc = values => ({ version: 1, entries: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value, at: 60_000, stale: false }])) })
const api = (id, value) => doc({ [`${id}/apikey.snapshot`]: value })
const pill = (id, ...values) => quotaPillData(id, quotaRoute(id).type, { entries: values.map(value => ({ value })), failed: false, loading: false })
const billing = { used: 13, limit: 26.5, unlimited: false, unit: 'CNY', updatedAt: 1_000 }

test('药丸按资源名而非快照下标消费：额外资源前置不影响余额或套餐范围', () => {
  const entries = {
    'automation.status': { value: { config: { raccoonUnifiedModels: true }, unifiedModelProviders: ['raccoon'] } },
    'credits.balances': { value: { accounts: [{ accountId: 'a', balance: { total: 12 } }] } },
    'account.list': { value: { accounts: [{ id: 'a', nickname: 'A', plan: 'pro', provider: 'raccoon' }] } },
  }
  const view = quotaPillData('raccoon', 'pack', { entries })
  assert.equal(view.title, 'Raccoon')
  assert.equal(view.summary, '12 积分')
  assert.equal(view.stale, false)
  entries['account.list'].stale = true
  assert.equal(quotaPillData('raccoon', 'pack', { entries }).stale, true)
})

test('可配置渠道与目录刷新来自同一份规格，关开双向均刷新，不因上报开关重采目录', () => {
  assert.deepEqual(providersWithCapability('unifiedModels'), ['raccoon'])
  assert.deepEqual(providersWithCapability('maxMode'), ['trae'])
  assert.deepEqual(catalogsChangedBy({ raccoonUnifiedModels: false, traeMaxMode: true }), ['raccoon', 'raccoon-pro', 'trae'])
  assert.deepEqual(catalogsChangedBy({ quotaIngest: true, lowBalanceRotation: true }), [])
})

// ── 08：原生额度面板跟随独立推理路由 ────────────────────────────────────────

test('会话选择按推理路由映射：三条独立路由进对应渠道，外部短名回总览', () => {
  const snapshot = doc({
    'bailu/apikey.snapshot': { hasApiKey: true, registerProvider: true, quota: { status: 'ready', windows: [{ id: 'monthly-credits', remaining: 40, limit: 100 }] } },
    'teleai/apikey.snapshot': { hasApiKey: true, registerProvider: true, balance: { used: 1, limit: 4, unit: 'CNY' } },
    'quwork/managed.snapshot': { enabled: true, accounts: [{ id: 'q', name: '甲', signedIn: true, balance: 12, unit: '积分' }] },
  })
  for (const [route, id] of [['unified-router-bailu', 'bailu'], ['unified-router-teleai', 'teleai'], ['unified-router-quwork', 'quwork']]) {
    const data = buildQuotaData(snapshot, { provider: route, model: 'm' })
    assert.equal(data.id, id, route)
    assert.equal(data.providerLabel, channelSpec(id).title, route)
  }
  // 同名外部短 ID 不是本插件的推理路由：不得读取本插件卡片。
  for (const foreign of ['bailu', 'teleai', 'quwork', 'unified-router-unknown', 'other', '']) {
    assert.equal(buildQuotaData(snapshot, { provider: foreign, model: 'm' }).id, 'all', foreign)
  }
  // 手动导航用设置 id，不做路由转换。
  assert.equal(buildQuotaData(snapshot, {}, 'quwork').id, 'quwork')
  assert.equal(buildQuotaData(snapshot, { provider: 'unified-router-bailu', model: 'm' }, 'teleai').id, 'teleai')
  assert.equal(buildQuotaData(snapshot, {}, 'unified-router-bailu').id, 'all', '导航不是路由，不转换')
  // 关闭的渠道仍不显示：路由转换后同样受开关约束。
  snapshot.entries['bailu/apikey.snapshot'].value.registerProvider = false
  assert.equal(buildQuotaData(snapshot, { provider: 'unified-router-bailu', model: 'm' }).id, 'all')
})

test('路由映射只认本插件注册的路由 id', () => {
  for (const spec of CHANNEL_SPECS.filter(spec => spec.registered !== false && spec.providerId)) {
    assert.equal(settingsChannelForRoute(spec.providerId), spec.id)
    assert.equal(settingsChannelForRoute(spec.id), undefined, `${spec.id} 的短名是外部 id`)
  }
  assert.equal(settingsChannelForRoute('raccoon'), 'raccoon')
  assert.equal(settingsChannelForRoute('unified-router-bailu-x'), undefined)
})

// ── 09：API 额度能力声明与两端展示 ─────────────────────────────────────────

test('能力声明与实际配方逐条一致（额度来源 / 控制台会话 / 工具 / Key 账单）', () => {
  const specs = CHANNEL_SPECS.filter(spec => spec.kind === 'apikey' && spec.registered !== false)
  assert.ok(specs.length >= 10)
  for (const spec of specs) {
    const recipe = apikeyProvider(spec.id)
    assert.ok(recipe, `${spec.id} 缺规格`)
    const caps = spec.capabilities
    assert.equal(caps.quota === true, Boolean(recipe.balance || recipe.consoleQuota || recipe.keyQuota), `${spec.id} quota`)
    assert.equal(caps.consoleSession === true, Boolean(recipe.consoleCredentialRef), `${spec.id} consoleSession`)
    assert.equal(caps.tools === true, Boolean(recipe.tools), `${spec.id} tools`)
    assert.equal(caps.keyBilling === true, Boolean(recipe.balance), `${spec.id} keyBilling`)
  }
  // Step Plan 用推理 Key 查总额度；控制台会话是可选增强（DeepSeek 专属池），
  // 跨子域 SSO 走转接（与蚂蚁同模式），不接单源反代。
  assert.equal(channelSpec('stepfun').capabilities.consoleSession, true)
  assert.equal(channelSpec('stepfun').capabilities.consoleRelayLogin, true)
  assert.equal(channelSpec('stepfun').capabilities.consoleProxyLogin, undefined)
  assert.equal(channelSpec('stepfun').capabilities.quota, true)
  assert.equal(channelSpec('bailu').capabilities.consoleSession, true)
  assert.equal(channelSpec('bailian').capabilities.tools, true)
  assert.equal(channelSpec('stepfun-api').capabilities.quota, true)
  assert.equal(channelSpec('qianfan-api').capabilities.quota, false)
})

test('StepFun 按量：同一组快照在原生面板与 Web 药丸都给出真实 Key 账单 / 错误 / 零值', () => {
  const id = 'stepfun-api'
  const ok = { hasApiKey: true, registerProvider: true, balance: billing }
  const native = channelFor(api(id, ok), id)
  assert.equal(native.summary, '50.9%')
  assert.equal(native.hasReading, true)
  assert.deepEqual(native.details, [['已用额度', '¥13'], ['总额度', '¥26.5']])
  const web = pill(id, ok)
  assert.equal(web.rows.length, 1)
  assert.equal(web.rows[0].details[0].value, '¥13.00 / ¥26.50')
  assert.equal(web.summary, '50%')
  assert.equal(web.viewed, web.rows[0])

  // 读取失败：两端都说是读取失败，不说「不支持额度查询」也不说「暂无额度数据」。
  const failed = { hasApiKey: true, registerProvider: true, balance: { error: true } }
  const nativeFailed = channelFor(api(id, failed), id)
  assert.match(nativeFailed.status, /读取失败/)
  assert.doesNotMatch(nativeFailed.status, /不支持/)
  assert.equal(nativeFailed.hasReading, false)
  assert.equal(pill(id, failed).empty, '读取失败')

  // 真实零用量：0 是读数，不是缺失。
  const zero = { hasApiKey: true, registerProvider: true, balance: { ...billing, used: 0 } }
  assert.equal(channelFor(api(id, zero), id).summary, '100%')
  assert.equal(pill(id, zero).summary, '100%')

  // 没有 Key：缺凭据不等于余额为零。
  const missing = channelFor(api(id, { hasApiKey: false, registerProvider: true }), id)
  assert.equal(missing.hasReading, false)
  assert.match(missing.status, /未配置 API Key/)
})

test('白鹿：缺控制台会话是「未配置」，不是「不支持额度查询」', () => {
  const id = 'bailu'
  const needs = channelFor(api(id, { hasApiKey: true, registerProvider: true, quota: { status: 'needs-console' } }), id)
  assert.match(needs.status, /未配置控制台会话/)
  assert.doesNotMatch(needs.status, /不支持/)
  assert.equal(needs.hasReading, false)
  const ready = channelFor(api(id, { hasApiKey: true, registerProvider: true, quota: { status: 'ready', updatedAt: 60_000,
    windows: [{ id: 'monthly-credits', used: 60, limit: 100, remaining: 40 }] } }), id)
  assert.equal(ready.summary, '40%')
  assert.equal(ready.hasReading, true)
  const broken = channelFor(api(id, { hasApiKey: true, registerProvider: true, quota: { status: 'error' } }), id)
  assert.match(broken.status, /额度读取失败/)
  assert.doesNotMatch(broken.status, /不支持/)
  assert.equal(pill(id, { hasApiKey: true, quota: { status: 'needs-console' } }).empty, '未配置控制台会话')
})

// ── 10：小浣熊统一模型判据由宿主与客户端共用 ────────────────────────────────

test('统一模型判据是纯函数：宿主允许且用户开启才成立，旧快照不拦', () => {
  assert.equal(unifiedModelsMode({ config: { raccoonUnifiedModels: true }, unifiedModelProviders: ['raccoon'] }, 'raccoon'), true)
  assert.equal(unifiedModelsMode({ config: { raccoonUnifiedModels: true }, unifiedModelProviders: [] }, 'raccoon'), false)
  assert.equal(unifiedModelsMode({ config: { raccoonUnifiedModels: true }, unifiedModelProviders: ['codearts'] }, 'raccoon'), false)
  assert.equal(unifiedModelsMode({ config: { raccoonUnifiedModels: true } }, 'raccoon'), true, '旧快照没有允许名单')
  assert.equal(unifiedModelsMode({ config: {} }, 'raccoon'), null, '开关未知')
  assert.equal(unifiedModelsMode(null, 'raccoon'), null)
  const entries = { 'automation/automation.status': { value: { config: { raccoonUnifiedModels: true }, unifiedModelProviders: [] } } }
  assert.equal(quotaFamilyMode(entries, 'raccoon'), false)
  assert.equal(quotaFamilyMode({ 'automation/automation.status': { value: { config: { raccoonUnifiedModels: true } } } }, 'raccoon'), true)
})

test('共用模式下旧开关残留不得让药丸合并订阅积分', () => {
  const accounts = [{ id: 'free', plan: 'free', nickname: '免费账号', provider: 'raccoon' },
    { id: 'pro', plan: 'pro', nickname: '订阅账号', provider: 'raccoon' }]
  const balances = [{ accountId: 'free', balance: { total: 10 } }, { accountId: 'pro', balance: { total: 1_000 } }]
  const view = automation => quotaPillData('raccoon', 'pack', { entries: [{ value: { accounts } }, { value: { accounts: balances } }, { value: automation }] }, null)
  const shared = view({ config: { raccoonUnifiedModels: true }, unifiedModelProviders: [] })
  assert.deepEqual(shared.rows.map(row => row.id), ['free'])
  assert.equal(shared.summary, '10 积分')
  assert.equal(shared.title, '')
  const unified = view({ config: { raccoonUnifiedModels: true }, unifiedModelProviders: ['raccoon'] })
  assert.deepEqual(unified.rows.map(row => row.id), ['free', 'pro'])
  assert.equal(unified.summary, '1,010 积分')
  const off = view({ config: { raccoonUnifiedModels: false }, unifiedModelProviders: ['raccoon'] })
  assert.deepEqual(off.rows.map(row => row.id), ['free'])
  // 旧快照（没有允许名单）按开关；订阅面始终只看订阅账号。
  assert.deepEqual(view({ config: { raccoonUnifiedModels: true } }).rows.map(row => row.id), ['free', 'pro'])
  const pro = quotaPillData('raccoon-pro', 'pack', { entries: [{ value: { accounts } }, { value: { accounts: balances } },
    { value: { config: { raccoonUnifiedModels: true }, unifiedModelProviders: ['raccoon'] } }] }, null)
  assert.deepEqual(pro.rows.map(row => row.id), ['pro'])
})
