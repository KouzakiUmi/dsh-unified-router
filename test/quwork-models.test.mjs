import assert from 'node:assert/strict'
import test from 'node:test'
import { publicManagedModel } from '../lib/managed-channel.js'
import { toManagedModelDescriptor } from '../lib/managed-llm.js'
import { quWorkSpec } from '../lib/managed-providers/quwork.js'
import { publicResult } from '../lib/web-host.js'
import { createManagedModelSettings } from '../lib/managed-models.js'
import { QUWORK_BASE_URL, QUWORK_DEEPSEEK_COMPAT, fetchQuWorkModels } from '../lib/managed-providers/quwork-models.js'

const configUrl = 'https://img1.rrzuji.cn/qurvis-package/latest/qurvis-desktop-model-config.json'
const accountUrl = 'https://llm.quwork.cn/v1/models'
const getCredential = async () => ({ modelKey: 'synthetic-model-key', other: 'unused-private' })
const safeError = { message: 'QuWork 模型目录不可用' }
const product = (id, extra) => ({
  id, name: 'Display ' + id, contextWindow: 1_000_000, maxTokens: 128_000, enabled: true, supportsImage: true, ...extra,
})
const config = (models, provider) => ({
  schemaVersion: 1, enabled: true, providers: [
    { id: 'other', models: [product('other')] },
    { id: 'qurwork', baseURL: QUWORK_BASE_URL, api: 'openai-completions', models, ...provider },
  ],
})
const query = (account, products) => fetchQuWorkModels({
  getCredential, fetch: async url => Response.json(url === accountUrl ? account : products),
})
const deepseek = {
  defaultEffort: 'high', reasoningEfforts: { off: 'off', low: 'low', high: 'high', max: 'max' },
  compat: {
    supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true,
    maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true,
    thinkingFormat: 'deepseek', supportsStrictMode: true,
  },
}

test('QuWork 只给固定账号目录发送授权，按账号顺序求启用型号交集，支持自管模型设置', async () => {
  const calls = []
  const rows = await fetchQuWorkModels({
    getCredential,
    async fetch(url, init) {
      calls.push(url)
      assert.equal(init.method, 'GET')
      assert.equal(init.redirect, 'error')
      assert.equal(init.credentials, 'omit')
      assert.ok(init.signal instanceof AbortSignal)
      assert.deepEqual([...new Headers(init.headers)], url === accountUrl
        ? [['accept', 'application/json'], ['authorization', 'Bearer synthetic-model-key']]
        : [['accept', 'application/json']])
      return Response.json(url === accountUrl ? {
        object: 'list', data: [
          { id: 'qwen4-max', name: 'Qwen4-Max', context_window: 256000, max_output_tokens: 64000,
            input_modalities: ['text'], api: { url: 'https://untrusted.invalid' }, private: 'unused-private' },
          { id: 'other' }, { id: 'disabled' }, { id: 'MiniMax-M4' }, { id: 'account-off', enabled: false },
          { id: 'only-account' }, { id: 'wrong-case' },
        ],
      } : config([
        product('MiniMax-M4', { maxTokens: 32768, description: 'unused-private', badge: { text: '7折特惠' } }),
        product('only-public'), product('disabled', { enabled: false }), product('account-off'),
        product('qwen4-max'), product('Wrong-Case'),
      ]))
    },
  })
  assert.deepEqual(calls, [accountUrl, configUrl])
  assert.deepEqual(rows, [
    { id: 'qwen4-max', name: 'Qwen4-Max', context: 256000, output: 64000, attachment: false, protocol: 'openai-completions' },
    { id: 'MiniMax-M4', name: 'Display MiniMax-M4', context: 1000000, output: 32768, attachment: true, protocol: 'openai-completions',
      rateLabel: '7折特惠', rateTone: 'success' },
  ])
  const settings = createManagedModelSettings(undefined, 'quwork', { enforceCatalogLimits: true })
  const models = await settings.list(rows.map(publicManagedModel))
  // 账号上限和宿主选定的默认输出预算分别保留。
  const display = publicResult('managed.models', { provider: 'quwork', models }).models[1]
  assert.deepEqual(display.rate, { label: '7折特惠', tone: 'success' })
  assert.deepEqual(toManagedModelDescriptor(models[1], 'unified-router-quwork', quWorkSpec).badge,
    { text: { en: '7折特惠', zh: '7折特惠' }, tone: 'success' })
  assert.deepEqual(models.map(m => [m.contextWindow, m.output, m.maxOutputLength, m.vision, m.efforts, m.free]),
    [[256000, 64000, 32768, false, [], false], [1000000, 32768, 32768, true, [], false]])
})

test('QuWork 两个已确认的 DeepSeek 型号开放四档思考和 high 默认，兼容参数固定且不透传', async () => {
  assert.ok(Object.isFrozen(QUWORK_DEEPSEEK_COMPAT))
  assert.deepEqual(QUWORK_DEEPSEEK_COMPAT, deepseek.compat)
  const data = [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }]
  const rows = await query({ data }, config(data.map(({ id }) => product(id, {
    ...deepseek,
    compat: { ...deepseek.compat, headers: { 'x-untrusted': 'unused-private' } },
    reasoningEfforts: { ...deepseek.reasoningEfforts, medium: 'medium', other: 'unused-private' },
    meta: { route: 'unused-private' },
  }))))
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.deepEqual(row.efforts, ['off', 'low', 'high', 'max'])
    assert.equal(row.reasoning, true)
    assert.equal(row.defaultEffort, 'high')
    assert.equal(row.serverDefaultEffort, undefined)
    assert.deepEqual(row.meta, { quworkDeepseek: true })
    assert.equal(row.compat, undefined)
    assert.doesNotMatch(JSON.stringify(row), /unused-private/)
  }
  const settings = createManagedModelSettings(undefined, 'quwork', { enforceCatalogLimits: true })
  const models = await settings.list(rows.map(publicManagedModel))
  assert.deepEqual(models.map(model => model.effectiveEffort), ['high', 'high'])
  assert.ok(models.every(model => model.meta.quworkDeepseek === true))
  const published = toManagedModelDescriptor(models[0], 'unified-router-quwork', quWorkSpec)
  assert.deepEqual(published.compat, deepseek.compat)
  assert.equal(published.thinkingLevelMap.medium, null)
  assert.equal(published.thinkingLevelMap.max, 'max')
  assert.equal(publicResult('managed.models', { provider: 'quwork', models }).models[0].meta, undefined)
})

test('QuWork 不由名称、账号字段或冲突配置推断兼容性，未声明的思考档与默认值不补齐', async () => {
  for (const key of Object.keys(deepseek.compat)) {
    const id = 'deepseek-flash'
    const [model] = await query({ data: [{ id, ...deepseek, meta: { quworkDeepseek: true } }] }, config([
      product(id, { ...deepseek, compat: { ...deepseek.compat, [key]: 'incompatible' } }),
    ]))
    assert.equal(model.meta, undefined)
    assert.equal(model.efforts, undefined)
  }
  const fake = product('deepseek-v4-pro-copy', deepseek)
  const unsupported = product('deepseek-flash', { ...deepseek, reasoningEfforts: { off: 'off', high: 'other' } })
  const subset = product('deepseek-v4-pro', { ...deepseek, reasoningEfforts: { off: 'off', high: 'wrong', low: 'low' } })
  const [a, b, c] = await query({ data: [fake, unsupported, subset].map(({ id }) => ({ id })) }, config([fake, unsupported, subset]))
  assert.equal(a.meta, undefined)
  assert.equal(b.meta, undefined)
  assert.deepEqual(c.efforts, ['off', 'low'])
  assert.equal(c.serverDefaultEffort, true)
  assert.equal(c.defaultEffort, undefined)
  const settings = createManagedModelSettings(undefined, 'quwork', { enforceCatalogLimits: true })
  const [model] = await settings.list([publicManagedModel(c)])
  assert.equal(model.effectiveEffort, undefined)
})

test('QuWork 只展示四种官方徽标与固定色调，不发布猜测倍率或账号返回的任意标签', async () => {
  const badges = ['7折特惠', '9折特惠', '积分消耗高', '旗舰特惠', '9折特惠 ', '免费', 'constructor', ['7折特惠'], undefined]
  const data = badges.map((_text, i) => ({ id: 'm' + i, badge: { text: '7折特惠' }, rate: 0 }))
  const rows = await query({ data }, config(data.map(({ id }, i) => product(id, { badge: { text: badges[i], tone: 'unused-private' } }))))
  assert.deepEqual(rows.slice(0, 4).map(row => [row.rateLabel, row.rateTone]), [
    ['7折特惠', 'success'], ['9折特惠', 'success'], ['积分消耗高', 'neutral'], ['旗舰特惠', 'info'],
  ])
  assert.ok(rows.slice(4).every(row => !('rateLabel' in row) && !('rateTone' in row)))
  assert.ok(rows.every(row => !('rate' in row) && !('free' in row)))
})

test('QuWork 账号明确为空、产品停用或没有交集时撤回目录，图片能力未知保持未知', async () => {
  const account = { data: [{ id: 'a' }] }
  assert.deepEqual(await query({ data: [] }, undefined), [])
  for (const products of [{ enabled: false }, config([], { enabled: false }), config([]),
    config([product('b')]), config([product('a', { enabled: false })])]) {
    assert.deepEqual(await query(account, products), [])
  }
  const [a] = await query(account, config([product('a', { name: '', supportsImage: undefined })]))
  assert.equal(a.attachment, null)
  assert.equal(a.name, 'a')
})

test('QuWork 不接受其它 provider、地址、混淆 ID、异常结构和不明额度规格，不将读取失败当作撤回', async () => {
  const valid = product('a')
  for (const account of [{}, { data: {} }, { error: 'unused-private', data: [] }, { object: 'error', data: [] },
    { success: false, data: [] },
    { data: [{ id: 'constructor' }] }, { data: [{ id: 'a' }, { id: 'a' }] }, { data: [{ id: 'a ' }] }]) {
    await assert.rejects(query(account, config([valid])), safeError)
  }
  const duplicate = config([valid])
  duplicate.providers.push(duplicate.providers[1])
  for (const snapshot of [
    {}, duplicate, { enabled: true, providers: [] }, config([valid], { enabled: 'false' }),
    config([valid], { id: 'quwork' }), config([valid], { api: 'openai-responses' }),
    config([valid], { baseURL: 'https://llm.quwork.cn.invalid/v1' }),
    config([valid], { baseURL: 'https://llm.quwork.cn/v1?other' }),
    config(undefined), config([valid, valid]), config([{ ...valid, enabled: undefined }]),
    config([{ ...valid, contextWindow: undefined }]), config([{ ...valid, maxTokens: '128000' }]),
    config([{ ...valid, maxTokens: 1000001 }]),
  ]) await assert.rejects(query({ data: [{ id: 'a' }] }, snapshot), safeError)
})

test('QuWork 缺凭据、目录鉴权失败、超大响应和非预期跳转均安全失败', async () => {
  let requests = 0
  for (const key of [null, 'bad\nkey', '']) {
    await assert.rejects(fetchQuWorkModels({
      getCredential: async () => ({ modelKey: key }), fetch() { requests++ },
    }), safeError)
  }
  assert.equal(requests, 0)
  for (const fetch of [
    () => { throw new Error('unused-private') },
    () => new Response('unused-private', { status: 401 }),
    () => Response.redirect('https://untrusted.invalid'),
    () => new Response('invalid JSON'),
    () => new Response('{}', { headers: { 'content-length': 2 ** 23 } }),
    () => new Response(new Uint8Array(600000)),
    url => url === accountUrl ? Response.json({ data: [{ id: 'a' }] }) : new Response('unused-private', { status: 500 }),
  ]) await assert.rejects(fetchQuWorkModels({ getCredential, fetch }), safeError)
})

test('QuWork 调用前取消不读凭据，宿主卸载会关闭仍在读取的公开目录响应', async () => {
  await assert.rejects(fetchQuWorkModels({ getCredential: assert.fail, fetch: assert.fail },
    { signal: AbortSignal.abort() }), { name: 'AbortError' })
  const lifetime = new AbortController()
  const started = Promise.withResolvers()
  let cancelled = false
  const result = fetchQuWorkModels({
    getCredential, signal: lifetime.signal,
    fetch: async url => url === accountUrl ? Response.json({ data: [{ id: 'a' }] }) :
      new Response(new ReadableStream({
        pull() { started.resolve() }, cancel() { cancelled = true },
      }, { highWaterMark: 0 })),
  })
  await started.promise
  lifetime.abort()
  await assert.rejects(result, { name: 'AbortError' })
  assert.equal(cancelled, true)
})

// v17 公开产品配置（2026-12-31）中 mentor-v1.0-max 只有 contextWindow、没有 maxTokens。
// 账号 /models 只回 id 时，输出规格缺席必须由「默认输出上限」补缺，不能让整份目录失败。
test('QuWork mentor-v1.0-max 缺 maxTokens 时整目录不失败，输出缺席由默认预算补缺', async () => {
  const mentor = product('mentor-v1.0-max', {
    name: 'Mentor-V1.0-Max', contextWindow: 1_048_576, maxTokens: undefined,
    badge: { text: '限时特惠' }, supportsImage: true,
  })
  const rows = await query(
    { data: [{ id: 'mentor-v1.0-max' }, { id: 'qwen3.7-plus' }] },
    config([mentor, product('qwen3.7-plus')]),
  )
  assert.equal(rows.length, 2)
  const [mentorRow, plusRow] = rows
  assert.equal(mentorRow.id, 'mentor-v1.0-max')
  assert.equal(mentorRow.context, 1_048_576)
  assert.ok(!('output' in mentorRow), '输出规格缺席时不写 output 键')
  assert.equal(mentorRow.attachment, true)
  assert.deepEqual([mentorRow.rateLabel, mentorRow.rateTone], ['限时特惠', 'info'])
  assert.equal(plusRow.output, 128_000)
  const publicRow = publicManagedModel(mentorRow)
  assert.equal(publicRow.output, null)
  const settings = createManagedModelSettings(undefined, 'quwork', { enforceCatalogLimits: true })
  const models = await settings.list(rows.map(publicManagedModel))
  const mentorModel = models.find(model => model.id === 'mentor-v1.0-max')
  assert.equal(mentorModel.contextWindow, 1_048_576)
  assert.equal(mentorModel.output, null)
  // 1M 级上下文的默认输出预算 = 128K 档（model-catalog 的 CONTEXT_OUTPUT_TIERS）。
  assert.equal(mentorModel.maxOutputLength, 131_072)
  assert.equal(mentorModel.vision, true)
})

// v17 公开产品配置（2026-12-31）新增四个徽标：最新·7折 / 轻任务首选 / 限时特惠 / 限时6折。
// 共享白名单 PRODUCT_RATE_NOTICES 已收录这四个标签；本用例锁定解析路径与期望映射。
test('QuWork v17 新徽标解析：最新·7折/轻任务首选/限时特惠/限时6折 经白名单映射固定色调', async () => {
  const newBadges = { '最新·7折': 'success', '轻任务首选': 'info', '限时特惠': 'info', '限时6折': 'info' }
  const labels = Object.keys(newBadges)
  const data = labels.map((text, i) => ({ id: 'm' + i, badge: { text } }))
  const rows = await query({ data }, config(labels.map((text, i) => product('m' + i, { badge: { text } }))))
  assert.deepEqual(rows.map(row => [row.rateLabel, row.rateTone]),
    labels.map(label => [label, newBadges[label]]))
})

// v17 公开产品配置（2026-12-31）的 DeepSeek 型号仍带 off/low/high/max 四档与 high 默认，
// 额外字段（description/sort/costMultiplierSchedule/protocolOverrides）不改变档位解析。
test('QuWork v17 DeepSeek 档位仍匹配：off/low/high/max 与 high 默认，额外字段不改变解析', async () => {
  const data = [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }]
  const v17 = (id) => product(id, {
    ...deepseek,
    name: id === 'deepseek-flash' ? 'DeepSeek-V4.1-Flash' : 'DeepSeek-V4-Pro 正式版',
    description: 'v17 描述', sort: 1, costMultiplier: 0.08,
    costMultiplierNote: '工作日高峰为 0.16x',
    costMultiplierSchedule: { timezone: 'Asia/Shanghai', rules: [] },
    protocolOverrides: { 'anthropic-messages': { defaultEffort: 'high', compat: { forceAdaptiveThinking: true } } },
  })
  const rows = await query({ data }, config([v17('deepseek-flash'), v17('deepseek-v4-pro')]))
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.deepEqual(row.efforts, ['off', 'low', 'high', 'max'])
    assert.equal(row.reasoning, true)
    assert.equal(row.defaultEffort, 'high')
    assert.equal(row.serverDefaultEffort, undefined)
    assert.deepEqual(row.meta, { quworkDeepseek: true })
  }
})

// 输出规格「给了但不合法」仍拒绝整目录：字符串、零、超过上下文都不是可补缺的缺席。
test('QuWork 输出规格非法时仍拒绝整目录：字符串 / 零 / 超过上下文', async () => {
  const base = { data: [{ id: 'a' }] }
  for (const snapshot of [
    config([product('a', { maxTokens: '128000' })]),
    config([product('a', { maxTokens: 0 })]),
    config([product('a', { contextWindow: 100, maxTokens: 101 })]),
  ]) {
    await assert.rejects(query(base, snapshot), safeError)
  }
})
