import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fetchModels, isKnownModelWindow, miniMaxModelWindow } from '../lib/managed-providers/minimax-code-models.js'
import { createManagedModelSettings } from '../lib/managed-models.js'

const url = 'https://agent.minimax.cn/mavis/api/v1/models?region=cn&buildEnv=prod'
const flash = 'MiniMax-M3.1-Flash', m4 = 'MiniMax-M4', m3 = 'MiniMax-M3', ds = 'DeepSeek-Flash'

// Minimal CN/prod response fixture. The provider's options/other providers are never public model fields.
// Both published rows distinguish limit.context from the optional, higher-usage 1M tier.
function fixture() {
  const model = (name, context) => ({
    name, limit: { context, output: 128_000 }, context_window_options: [context, 1_000_000],
    context_window_option_hints: { '1000000': 'higher_usage' }, reasoning: true, attachment: true, tool_call: true,
    modalities: { input: ['text', 'image', 'video'], output: ['text'] },
    thinking_config: { mode: 'forced_on' }, variants: { thinking: {}, 'none-thinking': {} },
    effort_options: ['low', 'medium', 'high', 'xhigh', 'max', 'default'], default_effort: 'default',
  })
  return { version: '1.0', ttlSeconds: 300, providers: [{ providerId: 'minimax', config: {
    models: { [m3]: { name: 'M3' }, [flash]: model('M3.1-Flash', 512_000), [m4]: model('M4', 400_000), [ds]: model('DeepSeek-Flash', 400_000) },
    // 2026-12-13 真拉形状：DeepSeek-Flash 在 models 与 model_order 里，whitelist 暂缺。
    model_order: [m4, ds, flash, m3], whitelist: [m4, m3, flash],
    options: { apiKey: 'fixture-never-expose', baseURL: 'https://unrelated.invalid' },
  } }] }
}

const catalog = snapshot => fetchModels({ fetch: async () => Response.json(snapshot) })
const safeError = { message: 'MiniMax Code 国内模型目录不可用' }

test('匿名读取固定 CN/prod 目录；上下文默认值不是最大档，DSH ID 与 mcode 选择值分开', async () => {
  let calls = 0
  const rows = await fetchModels({
    entry: { id: 'fixture-account' }, getCredential: assert.fail, saveCredential: assert.fail,
    async fetch(target, init) {
      calls++
      assert.equal(target, url)
      assert.equal(init.method, 'GET')
      assert.equal(init.credentials, 'omit')
      assert.equal(init.redirect, 'error')
      assert.deepEqual([...new Headers(init.headers)], [['accept', 'application/json']])
      assert.equal(init.body, undefined)
      assert(init.signal instanceof AbortSignal)
      return Response.json(fixture())
    },
  })
  assert.equal(calls, 1)
  assert.deepEqual(rows, [
    { id: m4, name: 'M4', context: 400_000, contextOptions: [400_000, 1_000_000], output: 128_000, attachment: true, protocol: 'anthropic-messages',
      contextOptionHints: { '1000000': 'higher_usage' },
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'], reasoning: true, serverDefaultEffort: true },
    { id: ds, name: 'DeepSeek-Flash', context: 400_000, contextOptions: [400_000, 1_000_000], output: 128_000, attachment: true, protocol: 'anthropic-messages',
      contextOptionHints: { '1000000': 'higher_usage' },
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'], reasoning: true, serverDefaultEffort: true },
    { id: flash, name: 'M3.1-Flash', context: 512_000, contextOptions: [512_000, 1_000_000], output: 128_000, attachment: true, protocol: 'anthropic-messages',
      contextOptionHints: { '1000000': 'higher_usage' },
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'], reasoning: true, serverDefaultEffort: true },
  ])
})

test('只认已启用的国内官方模型键，不从 M Plan、BYOK、别名或已撤回项目补齐型号', async () => {
  const snapshot = fixture(), conf = snapshot.providers[0].config
  snapshot.providers.unshift({ providerId: 'minimax_api', config: structuredClone(conf) })
  conf.models[flash].enabled = false
  conf.models.MPlan = { ...conf.models[m4], id: m4 }
  delete conf.models[m4]
  conf.model_order.push('MPlan')
  conf.whitelist.push('MPlan')
  // MPlan 别名不发布；DeepSeek-Flash 是 models 里的显式第三方条目，仍按目录发布。
  assert.deepEqual((await catalog(snapshot)).map(row => row.id), [ds])
  conf.models[ds].enabled = false
  assert.deepEqual(await catalog(snapshot), [])
  conf.models[ds].enabled = true
  conf.models[flash].enabled = true
  conf.models[flash].name = 'M4'
  conf.model_order.push(flash, flash)
  assert.deepEqual((await catalog(snapshot)).map(row => [row.id, row.name]), [[ds, 'DeepSeek-Flash'], [flash, 'M4']])
  conf.whitelist = [m4]
  // whitelist 只约束 MiniMax 自家型号；DeepSeek-Flash 以 models 显式条目为准。
  assert.deepEqual((await catalog(snapshot)).map(row => row.id), [ds])
  conf.models[ds].enabled = false
  assert.deepEqual(await catalog(snapshot), [])
  conf.models[ds].enabled = true
  conf.enabled = false
  delete conf.whitelist
  assert.deepEqual(await catalog(snapshot), [])
  for (const id of [m3, 'M4', 'MiniMax-M3.1', `minimax/${m4}`, `${m4}#1m`, `${flash} `, m4.toLowerCase(), null, '__proto__']) {
    assert.throws(() => miniMaxModelWindow(id, 400_000), { message: 'MiniMax Code 模型不受支持' })
  }
  // DeepSeek-Flash 与 M4 同档：400K 默认 / 1M 高用量，其余值拒绝。
  assert.equal(miniMaxModelWindow(ds, 400_000), 400_000)
  assert.equal(miniMaxModelWindow(ds, 1_000_000), 1_000_000)
  assert.throws(() => miniMaxModelWindow(ds, 512_000), { message: 'MiniMax Code 上下文档位无效' })
})

test('上游撤回 1M 后保留旧覆盖并标记不可用，不静默切回默认档', async () => {
  const snapshot = fixture()
  await catalog(snapshot)
  snapshot.providers[0].config.models[m4].context_window_options = [400_000]
  const rows = await catalog(snapshot)
  assert.deepEqual(rows.find(row => row.id === m4).contextOptions, [400_000])
  assert.equal(isKnownModelWindow(m4, 1_000_000), true)
  const dir = await mkdtemp(join(tmpdir(), 'minimax-withdraw-'))
  try {
    const file = join(dir, 'params.json')
    await writeFile(file, JSON.stringify({ params: { [m4]: { contextWindow: 1_000_000 } } }))
    const settings = createManagedModelSettings(file, 'minimax-code', {
      contextOnly: true, enforceCatalogLimits: true, isKnownModelWindow,
    })
    const [row] = await settings.list(rows)
    assert.equal(row.params.contextWindow, 1_000_000)
    assert.equal(row.contextUnavailable, true)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('未公布的长窗口不补齐；上游新默认仍保留，缺选项列表才是无效目录', async () => {
  const snapshot = fixture(), models = snapshot.providers[0].config.models
  models[m4].context_window_options = [400_000, 2_000_000, '1000000', 512_000]
  models[m4].variants['1m'] = { context: 1_000_000 }
  models[flash].limit.output = 65_536
  models[flash].context_window_options = [512_000]
  const rows = await catalog(snapshot)
  assert.deepEqual(rows.map(r => [r.id, r.contextOptions, r.output]), [[m4, [400_000, 512_000, 1_000_000, 2_000_000], 128_000], [ds, [400_000, 1_000_000], 128_000], [flash, [512_000], 65_536]])
  models[m4].limit.context = 1_000_000
  assert.deepEqual((await catalog(snapshot)).map(r => [r.id, r.context]), [[m4, 1_000_000], [ds, 400_000], [flash, 512_000]])
  delete models[flash].context_window_options
  await assert.rejects(catalog(snapshot), safeError)
  delete models[ds].context_window_options
  await assert.rejects(catalog(snapshot), safeError)
  models[flash].context_window_options = [512_000]
  models[ds].context_window_options = [400_000, 1_000_000]
  // ds 的默认改成上游仍声明的 1M：保留该档，不按旧硬编码丢掉整条模型。
  models[ds].limit.context = 1_000_000
  assert.deepEqual((await catalog(snapshot)).map(r => [r.id, r.context]), [[m4, 1_000_000], [ds, 1_000_000], [flash, 512_000]])
})

test('MiniMax 思考档兼容 thinking.effortOptions / effort_options 两种上游别名', async () => {
  const snapshot = fixture(), models = snapshot.providers[0].config.models
  delete models[m4].effort_options
  models[m4].thinking = { effortOptions: ['low', 'high', 'default'] }
  delete models[ds].effort_options
  models[ds].thinking = { effort_options: ['medium', 'max'] }
  const rows = await catalog(snapshot)
  assert.deepEqual(rows.find(r => r.id === m4).efforts, ['low', 'high'])
  assert.deepEqual(rows.find(r => r.id === ds).efforts, ['medium', 'max'])
})

test('失效来源、鉴权失败、畸形结构或响应过大均不回填型号，不透传上游错误', async () => {
  const invalidLimit = fixture()
  invalidLimit.providers[0].config.models[m4].limit.context = '400000'
  const sources = [
    () => { throw new Error('fixture-sensitive upstream diagnostic') },
    () => Response.json({ message: 'fixture-sensitive' }, { status: 401 }),
    () => Response.redirect('https://unrelated.invalid'),
    () => new Response('invalid-json:fixture-sensitive'),
    () => new Response(new Uint8Array(256 * 1024 + 1)),
    () => new Response('{}', { headers: { 'content-length': 2 ** 25 } }),
    ...[invalidLimit, { data: [{ id: m4 }] }, { ...fixture(), providers: [] },
      { ...fixture(), providers: fixture().providers.concat(fixture().providers) },
      { ...fixture(), providers: [{ providerId: 'minimax', config: { models: [] } }] },
    ].map(snapshot => () => Response.json(snapshot)),
  ]
  for (const fetch of sources) await assert.rejects(fetchModels({ fetch }), safeError)
})

test('发布方明确清空模型映射或停用时撤回缓存；活动配置缺字段不是清空', async () => {
  const snapshot = fixture(), cfg = snapshot.providers[0].config
  cfg.models = {}
  assert.deepEqual(await catalog(snapshot), [])
  delete cfg.models
  await assert.rejects(catalog(snapshot), safeError)
  cfg.enabled = false
  assert.deepEqual(await catalog(snapshot), [])
})

test('调用前取消不发请求；请求或读流期间取消会传播，并关闭悬挂流', async () => {
  const pre = AbortSignal.abort()
  let started = 0
  await assert.rejects(fetchModels({ fetch() { started++ } }, { signal: pre }), { name: 'AbortError' })
  assert.equal(started, 0)

  const request = new AbortController()
  const inFlight = fetchModels({ fetch: (_target, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }) }, { signal: request.signal })
  request.abort()
  await assert.rejects(inFlight, { name: 'AbortError' })

  const lifetime = new AbortController()
  let canceled = false
  const { promise: reading, resolve } = Promise.withResolvers()
  const result = fetchModels({ signal: lifetime.signal, fetch: async () => new Response(new ReadableStream({
    pull() { resolve() }, cancel() { canceled = true },
  }, { highWaterMark: 0 })) })
  await reading
  lifetime.abort()
  await assert.rejects(result, { name: 'AbortError' })
  assert.equal(canceled, true)
})

test('只发布官方托管路由会删掉 thinking 的强制思考模型', async () => {
  const snapshot = fixture()
  snapshot.providers[0].config.models[m4].thinking_config = { mode: 'switchable', default_value: 'true' }
  assert.deepEqual((await catalog(snapshot)).map(row => row.id), [ds, flash])
})
