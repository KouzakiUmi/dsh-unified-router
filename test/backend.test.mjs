import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { modelRecommendationExclusions, readableModelName } from '../lib/model-catalog.js'

test('请求图片投影同时提供 alpha.3 的硬上限和旧宿主的编码目标', async () => {
  const kernel = new URL('./kernel.mjs', import.meta.url).href
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return specifier.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(specifier, context)
    },
  })
  try {
    const { makeReadImageRequest } = await import('../lib/backend.js')
    const attachment = { width: 1200, height: 800 }
    const data = Uint8Array.of(1, 2, 3)
    const service = {
      async readImageRequest(ref, target) {
        assert.equal(ref, attachment)
        assert.deepEqual(target, { width: 600, height: 400, maxBytes: 1024, maxImageBytes: 1024, imageTargetBytes: 1024 })
        return { data, mediaType: 'image/webp' }
      },
    }
    const project = makeReadImageRequest({ get: () => service })
    assert.deepEqual(await project(attachment, { width: 600, height: 400, maxBytes: 1024 }), { data, mediaType: 'image/webp' })
  } finally {
    hook.deregister()
  }
})

test('推荐按发版批次和同渠道性能倍率筛选，保留能力有差异及缺少证据的型号', () => {
  const model = (id, rate, extra = {}) => ({ id, rate, contextWindow: 1_000_000, supportsImage: true, ...extra })
  const exclusions = modelRecommendationExclusions([
    model('deepseek-v4-1-flash-0901', 0.1),
    model('deepseek-v4-1-flash-1017', 0.3),
    model('glm-5-3', 0.6),
    model('step-5-preview', 0.5),
    model('kimi-k3-1-pro', 0.5, { supportsImage: false }),
    model('glm-5-3-flash', 0, { free: true }),
    model('unknown-expensive', 1),
    model('qwen-4-max', 0.5, { contextWindow: 128_000 }),
    model('qwen-5-max-preview', 0.4, { contextWindow: 128_000 }),
  ])
  assert.deepEqual([...exclusions].map(([id, reason]) => [id, reason.kind, reason.alternative]), [
    ['deepseek-v4-1-flash-0901', 'older', 'deepseek-v4-1-flash-1017'],
    ['glm-5-3', 'older', undefined],
    ['step-5-preview', 'value', 'glm-5-3-flash'],
  ])
  const samePrice = modelRecommendationExclusions([
    model('glm-5-3-flash', 0.4), model('qwen-4-max', 0.4),
  ])
  assert.equal(samePrice.size, 0, '保留同价、用途不同的模型')
  const qoder = rate => [
    model('dmodel', rate, { name: '随时可变的供应商显示名' }),
    model('dfmodel', 0.1),
    model('unrelated', 0.9, { name: 'DeepSeek V4 Pro 0813' }),
  ]
  // dmodel 归一化为 deepseek-v4-pro，已列入全平台旧版（不再走性价比分支，无条件标旧版）。
  assert.deepEqual([...modelRecommendationExclusions(qoder(0.5), 'qodercn')], [
    ['dmodel', { kind: 'older', alternative: undefined }],
  ])
  assert.deepEqual([...modelRecommendationExclusions(qoder(0.12), 'qodercn')], [
    ['dmodel', { kind: 'older', alternative: undefined }],
  ])
  assert.equal(modelRecommendationExclusions(qoder(0.5), 'raccoon').size, 0, 'Qoder 的别名不外溢')
  // DeepSeek V4 Pro（含日期/别名）、Qwen3.8 Flash 与 GLM-5.3 全渠道标为旧版，但目录只有它们时不清空渠道。
  assert.deepEqual(
    [...modelRecommendationExclusions([
      model('deepseek-v4-pro', 0.5),
      model('deepseek-v4-pro-0813', 0.5),
      model('qwen3.8-flash', 0.1),
      model('glm-5.3', 0.5),
      model('qwen4-max', 0.5),
    ])],
    [
      ['deepseek-v4-pro', { kind: 'older', alternative: undefined }],
      ['deepseek-v4-pro-0813', { kind: 'older', alternative: undefined }],
      ['qwen3.8-flash', { kind: 'older', alternative: undefined }],
      ['glm-5.3', { kind: 'older', alternative: undefined }],
    ],
  )
})

test('DeepSeek 1214 在所有渠道均为最新，1017 与无后缀旧版让位', () => {
  const providers = [
    'qodercn', 'trae', 'workbuddy', 'codearts', 'sensenova-token-plan',
    'agnes', 'unisound', 'qianfan', 'bailian', 'minimax-code', 'quwork',
  ]
  for (const provider of providers) {
    for (const date of ['1214', '1301']) {
      const latest = `deepseek-v4-1-flash-${date}`
      const exclusions = modelRecommendationExclusions([
        { id: 'deepseek-v4-1-flash' },
        { id: 'deepseek-v4-1-flash-1017' },
        { id: latest },
      ], provider)
      assert.equal(exclusions.has(latest), false, `${provider} 的 ${date} 不应标旧版`)
      assert.equal(exclusions.get('deepseek-v4-1-flash-1017')?.alternative, latest, provider)
    }
  }
  for (const suffix of ['', '-p']) {
    const exclusions = modelRecommendationExclusions([
      { id: `sn-deepseek-v4-1-flash${suffix}` },
      { id: `sn-deepseek-v4-1-flash-1017${suffix}` },
      { id: `sn-deepseek-v4-1-flash-1214${suffix}` },
    ], suffix ? 'raccoon-pro' : 'raccoon')
    assert.equal(exclusions.has(`sn-deepseek-v4-1-flash-1214${suffix}`), false)
    assert.equal(exclusions.get(`sn-deepseek-v4-1-flash-1017${suffix}`)?.alternative, `sn-deepseek-v4-1-flash-1214${suffix}`)
  }
  const loomy = modelRecommendationExclusions([
    { id: 'DeepSeek-V4.1-Flash' },
    { id: 'deepseek-v4-flash-1017' },
    { id: 'deepseek-v4-flash-1214' },
  ], 'loomy')
  assert.equal(loomy.has('deepseek-v4-flash-1214'), false)
  assert.equal(loomy.get('deepseek-v4-flash-1017')?.alternative, 'deepseek-v4-flash-1214')
})

test('old badges distinguish exact Qoder generations and WorkBuddy pricing lanes', () => {
  const rows = (...ids) => ids.map(id => ({ id, name: '同一展示名' }))
  const qoder = modelRecommendationExclusions(rows('qmodel_38max', 'qfmodel', 'qwen3.8-plus', 'qmodel_latest', 'gmodel', 'gmodel_latest', 'gfmodel'), 'qodercn')
  assert.equal(qoder.get('qmodel_38max')?.alternative, 'qmodel_latest')
  assert.equal(qoder.get('qfmodel')?.kind, 'older')
  assert.equal(qoder.get('qwen3.8-plus')?.kind, 'older')
  assert.equal(qoder.get('gmodel')?.alternative, 'gmodel_latest')
  for (const id of ['qmodel_latest', 'gmodel_latest', 'gfmodel']) assert.equal(qoder.has(id), false)
  assert.equal(readableModelName('qmodel_latest'), 'Qwen 4 Max')
  for (const provider of ['trae', 'bailian']) {
    const result = modelRecommendationExclusions(rows('qwen3.8-max', 'qwen3.8-flash', 'qwen4-max'), provider)
    assert.equal(result.get('qwen3.8-max')?.alternative, 'qwen4-max')
    assert.equal(result.get('qwen3.8-flash')?.kind, 'older')
    assert.equal(result.has('qwen4-max'), false)
  }
  const workbuddy = modelRecommendationExclusions([
    { id: 'hy4flash', name: 'HY4 Flash', rate: 0.03 },
    { id: 'hy4flash-free', name: 'HY4 Flash', rate: 0 },
  ], 'workbuddy')
  assert.equal(workbuddy.has('hy4flash'), false, '同版本的免费入口不是付费入口的后继')
  assert.equal(workbuddy.has('hy4flash-free'), false)
})

test('带 channel 的目录：自动换代只在同通道内，人工命名后继仍可跨通道', () => {
  const rows = (...items) => items.map(([id, channel]) => ({ id, name: '同一显示名', ...(channel ? { channel } : {}) }))
  // TRAE 2026-12-16 七通道目录的真实冲突：
  // solo_agent 现役主力不得被 chat_v3 的 2.2-turbo / 1214 日期快照判成旧版。
  const trae = modelRecommendationExclusions(rows(
    ['Doubao-Seed-2.1-Turbo', 'solo_agent'],
    ['doubao-seed-2.2-turbo', 'chat_v3'],
    ['deepseek-v4.1-flash', 'solo_agent'],
    ['deepseek-v4.1-flash-1214', 'chat_v3'],
    // 同通道旧版仍要标：solo_coder 的 glm-5 让位 glm-5.1，solo_agent 的 glm-5.3 让位 glm-5.4。
    ['glm-5', 'solo_coder'], ['glm-5.1', 'solo_coder'],
    ['glm-5.3', 'solo_agent'], ['glm-5.4', 'solo_agent'],
    // 人工命名后继（精确目标）允许跨通道：code_reviewer 的 V3.1 → solo_agent 的 v4.1-flash。
    ['deepseek-V3.1', 'code_reviewer'],
  ), 'trae')
  assert.equal(trae.has('Doubao-Seed-2.1-Turbo'), false, 'solo_agent 的 2.1-Turbo 不得被 chat_v3 的 2.2 顶掉')
  assert.equal(trae.has('deepseek-v4.1-flash'), false, 'solo_agent 的 v4.1-flash 不得被 chat_v3 的 1214 顶掉')
  assert.equal(trae.has('doubao-seed-2.2-turbo'), false)
  assert.equal(trae.has('deepseek-v4.1-flash-1214'), false)
  assert.equal(trae.get('glm-5')?.alternative, 'glm-5.1', '同通道内旧版照常标记')
  assert.equal(trae.get('glm-5.3')?.alternative, 'glm-5.4')
  // glm-5.1 本身在全局过时表里（`obsoleteIdentities`），与通道无关；这里只确认
  // 同通道换代仍指向正确的后继。
  assert.equal(trae.has('glm-5.1'), true)
  assert.equal(trae.get('glm-5.1')?.alternative, undefined, '全局过时模型只标旧版、不指后继')
  assert.equal(trae.get('deepseek-V3.1')?.alternative, 'deepseek-v4.1-flash', '人工命名后继仍可跨通道')
  // 同一行不带 channel 时维持原行为（其它渠道不受影响）。
  const plain = modelRecommendationExclusions(rows(
    ['deepseek-v4.1-flash'], ['deepseek-v4.1-flash-1214'],
  ), 'trae')
  assert.equal(plain.get('deepseek-v4.1-flash')?.alternative, 'deepseek-v4.1-flash-1214')
  // 带 scope 的模糊回退只接受同代同族：同通道只有旧代（V2 Flash）时，
  // 不得把 V3.1 的跨通道目标缺失回退到 V2。
  const olderOnly = modelRecommendationExclusions(rows(
    ['deepseek-V3.1', 'code_reviewer'],
    ['deepseek-v2-flash', 'code_reviewer'],
  ), 'trae')
  assert.equal(olderOnly.get('deepseek-V3.1')?.alternative, undefined,
    'V3.1 的目标 v4.1-flash 缺失时不得回退到旧代 V2')
})

test('新渠道按真实调用 ID 标注旧版，不把后继或不同用途型号标旧', () => {
  for (const [provider, old, next, other] of [
    ['astudio', 'xopdsv4flash0731in', 'xdeepseek-flash-in', 'glm-5.3-flash'],
    ['codearts', 'openpangu-2.0-pro', 'openpangu-2.1-pro', 'openpangu-2.0-flash'],
    ['agnes', 'agnes-2.5-flash', 'agnes-3.0-flash', 'agnes-3.0-pro'],
    ['trae', 'kimi-k2.6', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'],
    ['trae', 'DeepSeek-V3.1', 'deepseek-v4.1-flash', 'glm-5.3-flash'],
    ['trae', 'qwen-3.5', 'qwen4-max', 'Doubao-Seed-Evolving'],
    // `seed-code` 与 `seed-2.0-code` 均已过时，优先由同目录 Seed 2.1 系列接替。
    ['trae', 'Doubao-Seed-Code', 'Doubao-Seed-2.1-Turbo', 'Doubao-Seed-Evolving'],
    ['trae', 'Doubao-Seed-2.0-Code', 'Doubao-Seed-2.1-Turbo', 'Doubao-Seed-Evolving'],
    // `qwen-3.6-plus` 与 `qwen-3.8-max` 分属不同 generation 组（tail 不同），
    // 只能由 TRAE 专属命名规则连接。
    ['trae', 'Qwen-3.6-Plus', 'qwen3.8-max', 'Doubao-Seed-Evolving'],
    ['trae', 'minimax-m2.7', 'minimax-m3.1-flash', 'Doubao-Seed-Evolving'],
  ]) {
    const rows = [old, next, other].map(id => ({ id, name: '同一显示名' }))
    assert.deepEqual([...modelRecommendationExclusions(rows, provider)], [[old, { kind: 'older', alternative: next }]])
    assert.equal(modelRecommendationExclusions([{ id: old }], provider).size, 0)
  }
  // 渠道专属命名后继映射不外溢（未命中全局过时或目录内无现代后继时，不误标旧）；
  // 目录全为旧代时（无现代模型存活）不清空整个目录。
  for (const rows of [
    [{ id: 'seed-code' }, { id: 'seed-2-0-code' }],
    [{ id: 'Doubao-Seed-Code' }, { id: 'Doubao-Seed-2.0-Code' }],
  ]) {
    assert.equal(modelRecommendationExclusions(rows, 'raccoon').size, 0)
    assert.equal(modelRecommendationExclusions(rows).size, 0)
  }
  // 全局明显过时模型（如 qwen-3.5 / qwen-3.6-plus / agnes-2.5-pro）在存在现代模型的任何渠道下均默认移出推荐。
  assert.equal(modelRecommendationExclusions([{ id: 'qwen-3.5' }, { id: 'qwen4-max' }], 'raccoon').has('qwen-3.5'), true)
  assert.equal(modelRecommendationExclusions([{ id: 'Qwen-3.6-Plus' }, { id: 'qwen3.8-max' }], 'astudio').has('Qwen-3.6-Plus'), true)
  assert.equal(modelRecommendationExclusions([{ id: 'agnes-2.5-pro' }, { id: 'agnes-3.0-flash' }], 'agnes').has('agnes-2.5-pro'), true)
})

test('独立后端渠道的精选列表、启停恢复与持久化', async t => {
  // tmpdir 可能是符号链接：realpath 规范化，使清理断言与 lib canonical 路径一致。
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unified-router-test-')))
  const kernel = new URL('./kernel.mjs', import.meta.url).href
  const hooks = registerHooks({ resolve(specifier, context, next) { return specifier.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(specifier, context) } })
  const originalHome = process.env.DSH_HOME; const stateDir = process.env.DSH_CHANNEL_PACK_STATE_DIR; const originalFetch = globalThis.fetch
  process.env.DSH_HOME = scratch; process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
  let network = 0; globalThis.fetch = async () => { network++; throw new Error('offline fixture') }
  const cleanup = []; const adapters = new Map(); const credentials = new Map(); const writes = []
  const services = {
    profileContext: { home: scratch },
    credentials: { resolve: async ref => credentials.get(ref), describe: async () => undefined,
      set: async (ref,value) => { writes.push(ref); credentials.set(ref, { value }) }, unset: async ref => credentials.delete(ref) },
    llm: { registerAdapter(ids, adapter) { for (const id of ids) adapters.set(id, adapter) }, listProviders: () => [...adapters.keys()].map(id => ({ id })),
      listModels: async id => adapters.get(id).listModels(id) },
    connection: { fetch: { register() { throw new Error('native-only must not mount HTTP RPC') } } },
  }
  const streamHooks = []
  const events = []
  const ctx = { ...services, streamHooks, events, logger: { info() {}, warn() {}, error() {}, debug() {} }, get: key => services[key],
    // 宿主事件总线：后端用它挂 `llm/stream` 参数补丁（真实 Context 才有 `on`）。
    on(channel, handler, options) { streamHooks.push({ channel, handler, options }) },
    provide(key, value) { this[key] = services[key] = value },
    effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanup.push(stop) },
    inject(deps, fn) { if (deps.every(d => services[d])) fn(this) }, emit(event) { events.push(event) } }
  try {
    let rpc
    const { mountBackend } = await import('../lib/backend.js')
    let prioritize = false
    let orderContext = null
    const pool = mountBackend(ctx, call => { rpc = call }, {
      quotaAccountOrder: (provider, ids, context) => {
        orderContext = context
        return provider === 'trae' && prioritize ? ids.toReversed() : ids
      },
    })
    // raccoon 家族拆成免费版 / 订阅版两个 provider（各自独立的适配器与账号池）。
    assert.deepEqual([...adapters.keys()].sort(), ['qodercn', 'raccoon', 'raccoon-pro', 'trae'])
    assert.notEqual(ctx.traeAuth, undefined); assert.equal(ctx.qoderAuth, undefined)
    assert.equal(writes.length, 0); assert.equal(network, 0)
    assert.equal(typeof rpc, 'function')
    await pool.addAccount({ id: 'trae-fixture', provider: 'trae', nickname: '离线测试', credentialRef: 'FIXTURE', enabled: true, refreshable: false, createdAt: 1 })
    const list = await rpc('account.list', { provider: 'trae' }); assert.equal(list.ok, true); assert.equal(list.value.accounts.length, 1)
    for (const provider of ['qodercn', 'raccoon', 'raccoon-pro', 'trae']) {
      const catalog = await rpc('model.list', { provider }); assert.equal(catalog.ok, true)
      assert.ok(catalog.value.models.length > 0, provider)
      const modelId = catalog.value.models[0].id
      assert.equal((await rpc('model.setDisabled', { provider, modelId, disabled: true })).ok, true)
      const disabled = await rpc('model.list', { provider }); assert.equal(disabled.value.models.find(m => m.id === modelId).disabled, true)
      assert.equal((await rpc('model.setDisabled', { provider, modelId, disabled: false })).ok, true)
    }
    await pool.addAccount({ id: 'trae-second', provider: 'trae', nickname: '第二账号', credentialRef: 'FIXTURE_TWO', enabled: true, refreshable: false, createdAt: 2 })
    credentials.set('FIXTURE', { value: '{"access_token":"fixture-a"}' }); credentials.set('FIXTURE_TWO', { value: '{"access_token":"fixture-b"}' })
    await t.test('额度排序只重排现有候选，关掉恢复手动顺序；不影响目录选取', async () => {
      for (const [enabled, first] of [[false, 'trae-fixture'], [true, 'trae-second'], [false, 'trae-fixture']]) {
        prioritize = enabled
        assert.equal((await pool.getAvailableAccount('trae', 'trae-offline-model')).entry.id, first)
        assert.equal((await pool.getAvailableAccount('trae', '')).entry.id, 'trae-fixture')
      }
      prioritize = true
      assert.equal((await pool.getAvailableAccount('trae', 'trae-offline-model', new Set(['trae-second']))).entry.id, 'trae-fixture')
      // 池路径把 modelId 传给重排器（粘滞按 provider+模型找最近服务账号）。
      assert.deepEqual(orderContext, { modelId: 'trae-offline-model' })
      prioritize = false
    })
    const { publicResult } = await import('../lib/web-host.js')
    const providers = ['raccoon', 'raccoon-pro', 'qodercn', 'trae']
    // 恢复推荐只更新开关，目录仍保留所有上游模型。
    const expected = {
      raccoon: { total: 7, off: ['sn-glm-5-3'], legacy: [] },
      'raccoon-pro': { total: 7, off: ['sn-glm-5-3-p'], legacy: [] },
      // 新的 Qwen4 Max/GLM-5.4 与旧路线共存；恢复推荐不删除旧路线。
      qodercn: { total: 13, off: ['dmodel', 'gmodel', 'kmodel', 'qfmodel', 'qmodel_38max'], legacy: ['kmodel'] },
      // 同族旧版：kimi-k3 / minimax-m3 / Doubao-Seed-Code；其余是全局过时表与同通道旧版。
      // 2026-12-17 版本码 20261217 重采：39 个在线可调用模型 + 1 个历史保留（Doubao-Seed-Evolving）= 40。
      // ⚠️ 推荐排除按 `channel` 隔离：跨通道同名/同族模型不算后继。2026-12-17 新目录里
      // 2.2-turbo / 1214 已落 solo_agent，与 2.1-Turbo / v4.1-flash 同通道，按同族旧版
      // 正常顶替（跨通道保护逻辑仍由下方合成 fixture 用例锁死）。
      trae: {
        total: 40,
        off: [
          'DeepSeek-V4-Flash', 'DeepSeek-V4-Pro', 'DeepSeek-V4-Pro-Official',
          'Doubao-Seed-2.0-Code', 'Doubao-Seed-2.1-Turbo', 'Doubao-Seed-Code',
          'deepseek-V3', 'deepseek-V3.1', 'deepseek-v4.1-flash',
          'doubao-2.0-mini', 'glm-4.7', 'glm-5', 'glm-5.1', 'glm-5.3', 'glm-5v-turbo',
          'kimi-k2.5', 'kimi-k2.6', 'kimi-k3', 'minimax-m2.7', 'minimax-m3',
          'qwen-3.5', 'qwen-3.6-plus', 'qwen3.8-flash', 'qwen3.8-max',
        ],
        legacy: ['Doubao-Seed-Code', 'kimi-k3', 'minimax-m3'],
      },
    }
    // ⚠️ 每个被断言 `visible()` 的 provider 都必须有账号：适配器的
    // `providerCatalogVisible` 门禁在「无已登录账号」时返回 []（隐藏分组），
    // 不给 fixture 渠道加账号会让 `visible(provider)` 恒为空而非目录内容。
    for (const provider of ['qodercn', 'trae']) {
      if (pool.findAccount(`${provider}-fixture`) === undefined) await pool.addAccount({
        id: `${provider}-fixture`, provider, nickname: '离线测试', credentialRef: 'FIXTURE', enabled: true, refreshable: false, createdAt: 3,
      })
    }
    // Raccoon 家族：**单池**（账号都在 `raccoon`），靠 `plan` 分流到两个模型面。
    // 免费侧要一个 plan≠'pro' 的账号、订阅侧要一个 plan==='pro' 的账号。
    await pool.addAccount({
      id: 'raccoon-fixture', provider: 'raccoon', nickname: '免费账号', credentialRef: 'FIXTURE',
      enabled: true, refreshable: false, createdAt: 3, plan: 'free',
    })
    await pool.addAccount({
      id: 'raccoon-pro-fixture', provider: 'raccoon', nickname: '订阅账号', credentialRef: 'FIXTURE',
      enabled: true, refreshable: false, createdAt: 4, plan: 'pro',
    })
    const visible = async provider => (await services.llm.listModels(provider)).map(m => m.id).sort()
    for (const provider of providers) {
      assert.equal((await rpc('provider.status', { providers: [provider] })).value.statuses[provider].closed, true)
      assert.deepEqual(await visible(provider), [])
      assert.equal((await rpc('provider.setEnabled', { provider, enabled: true })).ok, true)
    }
    const catalog = async provider => {
      const result = await rpc('model.list', { provider })
      assert.equal(result.ok, true)
      return publicResult('model.list', result.value).models
    }

    await t.test('停用账号不进入签到名单', async () => {
      await pool.updateAccount('trae-second', { enabled: false })
      await pool.updateAccount('raccoon-fixture', { enabled: false })
      try {
        const forCheckin = await rpc('account.list', { provider: 'trae', forCheckin: true })
        assert.equal(forCheckin.ok, true)
        assert.deepEqual(forCheckin.value.accounts.map(account => account.id), ['trae-fixture'])

        const claim = await rpc('credits.claimAll', { provider: 'trae' })
        assert.equal(claim.ok, true)
        assert.deepEqual(claim.value.results.map(result => result.accountId), ['trae-fixture'])

        // 小浣熊每日领取已整体移除：端点不再存在，调用一律被拒。
        const removed = await rpc('raccoon.checkin', { provider: 'raccoon', accountId: 'raccoon-fixture' })
        assert.notEqual(removed.ok, true)
      } finally {
        await pool.updateAccount('trae-second', { enabled: true })
        await pool.updateAccount('raccoon-fixture', { enabled: true })
      }
    })

    await t.test('关闭提供方阻止旧会话出站，不覆盖账号与模型状态', async () => {
      const provider = 'trae'
      const [modelId] = await visible(provider)
      const adapter = adapters.get(provider)
      const prepared = await adapter.prepareCall(provider, modelId)
      await rpc('model.setDisabled', { provider, modelId, disabled: false })
      const before = pool.listAccountsByProvider(provider).map(account => [account.id, account.enabled])
      await rpc('provider.setEnabled', { provider, enabled: false })
      assert.deepEqual(await visible(provider), [])
      const start = { provider, model: modelId, messages: [] }
      await assert.rejects(adapter.prepareCall(provider, modelId), /已关闭/)
      await assert.rejects(adapter.stream(start)[Symbol.asyncIterator]().next(), /已关闭/)
      await assert.rejects(prepared.stream(start)[Symbol.asyncIterator]().next(), /已关闭/)
      assert.deepEqual(pool.listAccountsByProvider(provider).map(account => [account.id, account.enabled]), before)
      assert.equal(pool.listDisabledModels(provider)[modelId], false)
      assert.equal(new pool.constructor(ctx).isProviderEnabled(provider), false)
      await rpc('provider.setEnabled', { provider, enabled: true })
      assert.equal(new pool.constructor(ctx).isProviderEnabled(provider), true)
      await rpc('model.resetDefaults', { provider })
    })

    await t.test('恢复推荐关闭旧版和可替代的低性价比型号，仍可逐项打开', async () => {
      for (const provider of providers) {
        let models = await catalog(provider)
        assert.equal(models.length, expected[provider].total)
        // 只允许「同族旧版」这一种标记（trae: kimi-k3 / minimax-m3；qoder: kmodel）；
        // 它不是主观性价比判断，而是「同目录已有更新一代」这条事实。
        const legacy = models.filter(m => m.stale).map(m => m.id).sort()
        assert.deepEqual(legacy, [...(expected[provider].legacy ?? [])].sort(), `${provider} 的旧版标记`)
        assert.deepEqual(models.filter(m => m.disabled).map(m => m.id).sort(), [...expected[provider].off].sort(), provider)

        assert.deepEqual(await visible(provider), models.filter(m => !m.disabled).map(m => m.id).sort())
        const status = await rpc('provider.status', { providers: [provider] })
        assert.equal(status.value.statuses[provider].models.disabled, expected[provider].off.length)
        for (const modelId of expected[provider].off) {
          for (const disabled of [false, true]) {
            assert.equal((await rpc('model.setDisabled', { provider, modelId, disabled })).ok, true)
            models = await catalog(provider)
            assert.equal(models.find(m => m.id === modelId).disabled, disabled)
            assert.equal((await visible(provider)).includes(modelId), !disabled)
          }
        }
        await rpc('model.resetDefaults', { provider })
      }
    })

    await t.test('Raccoon 单池 + plan 选号：离线兜底表各自独立、账号只在一个池、选号按 plan', async () => {
      // 离线（fetch 桩一律抛错）时走各自兜底表：两侧各 7 条，订阅侧 id 带 `-p`。
      // ⚠️ 这里是**两张静态兜底表**的差异，不是把同一份远端目录按倍率切开 ——
      // 联机时两侧各用本侧账号凭据拉上游目录，互不裁剪（见文件末尾的同名用例）。
      const freeIds = (await catalog('raccoon')).map(m => m.id).sort()
      const proIds = (await catalog('raccoon-pro')).map(m => m.id).sort()
      assert.deepEqual(freeIds, [
        'sn-deepseek-v4-1-flash-1017', 'sn-glm-5-3', 'sn-glm-5-3-flash',
        'sn-kimi-k3-1-pro', 'sn-qwen4-max', 'sn-sensenova-6-8-flash', 'sn-sensenova-6-8-flash-lite',
      ])
      assert.deepEqual(proIds, [
        'sn-deepseek-v4-1-flash-1017-p', 'sn-glm-5-3-flash-p', 'sn-glm-5-3-p',
        'sn-kimi-k3-1-pro-p', 'sn-qwen4-max-p', 'sn-sensenova-6-8-flash-lite-p', 'sn-sensenova-6-8-flash-p',
      ])
      // 两张兜底表不相交：订阅侧 id 一律带 `-p`，不会与免费侧撞 id。
      assert.deepEqual(freeIds.filter(id => proIds.includes(id)), [])

      // **单池**：全部账号都在 `raccoon` 池（含订阅套餐账号），`raccoon-pro` 池为空。
      const freeAccounts = (await rpc('account.list', { provider: 'raccoon' })).value.accounts
      const proAccounts = (await rpc('account.list', { provider: 'raccoon-pro' })).value.accounts
      assert.deepEqual(freeAccounts.map(a => a.id), ['raccoon-fixture', 'raccoon-pro-fixture'])
      // 投影白名单带上 plan（界面徽标与分流判断都靠它）。
      assert.deepEqual(publicResult('account.list', { accounts: freeAccounts }).accounts.map(a => a.plan), ['free', 'pro'])
      assert.deepEqual(proAccounts, [])
      const status = (await rpc('provider.status', { providers: ['raccoon', 'raccoon-pro'] })).value.statuses
      assert.equal(status.raccoon.accounts.total, 2)
      assert.equal(status['raccoon-pro'].accounts.total, 0)
      assert.equal(status.raccoon.models.total, 7)
      assert.equal(status['raccoon-pro'].models.total, 7)

      // 选号按 plan：免费侧绝不选订阅账号，订阅侧绝不选免费账号。
      // 这里用 `nextAccount` 直观看「可选的号只剩哪一侧」：
      // 传空的 tried 集合时，免费侧只会给出免费账号、订阅侧只会给出订阅账号。
      const freePick = await adapters.get('raccoon').options.nextAccount('', new Set())
      assert.equal(freePick.accountId, 'raccoon-fixture')
      const proPick = await adapters.get('raccoon-pro').options.nextAccount('', new Set())
      assert.equal(proPick.accountId, 'raccoon-pro-fixture')
      // 本侧唯一的账号被排除（模拟请求内轮换已试过）后返回 undefined，
      // **不会**退而求其次拿对侧账号顶替。
      assert.equal(await adapters.get('raccoon').options.nextAccount('', new Set(['raccoon-fixture'])), undefined)
      assert.equal(await adapters.get('raccoon-pro').options.nextAccount('', new Set(['raccoon-pro-fixture'])), undefined)

      // 家族分派：订阅版被 onboarding 接受（走到「账号不存在」而不是
      // 「unsupported provider」），非家族渠道仍被拒。
      const proOnboarding = await rpc('onboarding.status', { provider: 'raccoon-pro', accountId: 'missing' })
      assert.equal(proOnboarding.ok, false)
      assert.match(proOnboarding.error.message, /账号不存在/)
      const otherOnboarding = await rpc('onboarding.status', { provider: 'qodercn', accountId: 'missing' })
      assert.match(otherOnboarding.error.message, /unsupported provider/)
      // 两个变体都通过专门入口核实账单，不能经通用领取入口重复触发。
      for (const provider of ['raccoon', 'raccoon-pro']) {
        const claim = await rpc('credits.claimAll', { provider })
        assert.equal(claim.ok, false)
        assert.match(claim.error.message, /官方 App 或网页领取/)
      }
    })

    await t.test('小浣熊奖励 RPC 不接受异渠道/停用账号，不把待确认投影为已领', async () => {
      const auth = ctx.raccoonAuth, claim = auth.claimLoginReward, query = auth.fetchOnboardingStatus
      const resolve = ctx.credentials.resolve
      let reads = 0, claims = 0, queries = 0
      ctx.credentials.resolve = async ref => { reads++; return resolve(ref) }
      auth.claimLoginReward = async () => { claims++; return { kind: 'pending' } }
      auth.fetchOnboardingStatus = async () => { queries++; throw new Error('offline') }
      try {
        for (const method of ['onboarding.status', 'onboarding.claim']) {
          const result = await rpc(method, { provider: 'raccoon-pro', accountId: 'trae-fixture' })
          assert.equal(result.ok, false)
        }
        await pool.updateAccount('raccoon-fixture', { enabled: false })
        try {
          const disabled = await rpc('onboarding.claim', { provider: 'raccoon', accountId: 'raccoon-fixture' })
          assert.equal(disabled.ok, false)
        } finally { await pool.updateAccount('raccoon-fixture', { enabled: true }) }
        assert.deepEqual([reads, claims, queries], [0, 0, 0])
        const pending = await rpc('onboarding.claim', { provider: 'raccoon', accountId: 'raccoon-fixture' })
        assert.deepEqual(pending.value, { outcome: 'pending', claimed: [], skipped: [] })
        const wire = publicResult('onboarding.claim', pending.value)
        assert.equal(wire.outcome, 'pending'); assert.equal(wire.earned, null)
        assert.deepEqual([claims, queries], [1, 0])
        auth.fetchOnboardingStatus = async () => ({ claimed: true })
        for (const kind of ['claimed', 'already-claimed']) {
          auth.claimLoginReward = async () => ({ kind })
          const result = await rpc('onboarding.claim', { provider: 'raccoon', accountId: 'raccoon-fixture' })
          assert.equal(result.ok, true)
          assert.equal(Object.hasOwn(result.value, 'earned'), false)
          assert.equal(Object.hasOwn(result.value, 'total'), false)
          if (kind === 'claimed') assert.deepEqual(result.value.claimed, [{ key: 'desktop_login_reward', title: '桌面端登录奖励' }])
          else assert.deepEqual(result.value.skipped, ['desktop_login_reward'])
        }
      } finally { auth.claimLoginReward = claim; auth.fetchOnboardingStatus = query; ctx.credentials.resolve = resolve }
    })

    await t.test('小浣熊已登录账号随权益更新归组，短时合并且查失败不降级', async () => {
      const raccoon = ctx.raccoonAuth
      const originalFetch = globalThis.fetch
      const originalPlan = raccoon.fetchPlan
      const originalResolve = pool.resolveCredentialForAccount
      let nestedPlan = true
      let failed = false
      let checks = 0
      const check = force => rpc('account.list', { provider: 'raccoon', refreshPlan: true, forcePlanRefresh: force })
      const planOf = response => response.value.accounts.find(row => row.id === 'raccoon-fixture')?.plan
      try {
        // Give the second account an unknown result throughout; keep its known Pro plan.
        pool.resolveCredentialForAccount = async id => ({
          access_token: id === 'raccoon-fixture' ? 'first-fixture-token' : 'second-fixture-token',
          office_identity: 'personal',
        })
        raccoon.fetchPlan = (credential, signal) => credential.access_token === 'first-fixture-token'
          ? originalPlan.call(raccoon, credential, signal) : Promise.resolve('unknown')
        globalThis.fetch = async (url, init) => {
          if (String(url).endsWith('/model_catalog')) return Response.json({})
          assert.match(String(url), /\/entitlement_info$/)
          assert.equal(init.method, 'GET')
          assert.equal(init.headers['X-Org-Code'], undefined)
          checks += 1
          return failed ? new Response('', { status: 503 })
            : Response.json({ code: 0, data: { office: { pro_enable: nestedPlan,
              active_plan: { type: nestedPlan ? 'one_time_purchase' : 'free' } } } })
        }
        assert.equal(planOf(await check(false)), 'pro')
        assert.equal((await adapters.get('raccoon-pro').options.nextAccount('', new Set())).accountId, 'raccoon-fixture')
        assert.equal(planOf(await check(false)), 'pro')
        assert.equal(checks, 1)
        failed = true
        const [one, two] = await Promise.all([check(true), check(true)])
        assert.equal(planOf(one), 'pro')
        assert.equal(planOf(two), 'pro')
        assert.equal(checks, 2)
        failed = false
        nestedPlan = false
        assert.equal(planOf(await check(true)), 'free')
        assert.equal((await adapters.get('raccoon').options.nextAccount('', new Set())).accountId, 'raccoon-fixture')
        assert.equal((await adapters.get('raccoon-pro').options.nextAccount('', new Set())).accountId, 'raccoon-pro-fixture')
      } finally {
        globalThis.fetch = originalFetch
        raccoon.fetchPlan = originalPlan
        pool.resolveCredentialForAccount = originalResolve
        await pool.updateAccount('raccoon-fixture', { plan: 'free' })
      }
    })

    await t.test('登录一律进 raccoon 池，并按套餐探测结果自动打 plan 标', async () => {
      // 只替换浏览器和上游 HTTP；用真实 persistLogin 把凭据写入内存服务。
      // ⚠️ 家族有**两个** auth 实例（免费 / 订阅各一个服务名），两条分支的
      // 登录后台任务共用同一段打标逻辑，故两个实例都要桩。
      const raccoon = ctx.raccoonAuth
      const raccoonPro = ctx.raccoonProAuth
      const originalStart = raccoon.startLogin
      const originalStartPro = raccoonPro.startLogin
      const originalFetch = globalThis.fetch
      const entitlement = { office: { pro_enable: true, active_plan: { type: 'subscription' } } }
      const sawUrls = []
      try {
        const fakeStart = async () => ({
          loginUrl: 'http://127.0.0.1:9/login',
          result: Promise.resolve({ access_token: 'login-token', refresh_token: 'refresh', office_identity: 'org' }),
        })
        raccoon.startLogin = fakeStart
        raccoonPro.startLogin = fakeStart
        globalThis.fetch = async url => {
          sawUrls.push(String(url))
          return new Response(JSON.stringify(entitlement), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        const listedPlan = async id => {
          const accounts = (await rpc('account.list', { provider: 'raccoon' })).value.accounts
          return accounts.find(account => account.id === id)?.plan ?? ''
        }
        const waitForPlan = async id => {
          for (let i = 0; i < 100; i++) {
            const plan = await listedPlan(id)
            if (plan !== '') return plan
            await new Promise(resolve => setTimeout(resolve, 5))
          }
          return ''
        }
        // 请求的是**订阅版**，但账号必须进 `raccoon` 池（单池），套餐只体现在 plan 上。
        const created = await rpc('account.create', { provider: 'raccoon-pro' })
        assert.equal(created.ok, true)
        const id = created.value.accountId
        // 仅在实际保存后才成为公开账号，不能把「已预留」断言成「已登录」。
        assert.equal(await waitForPlan(id), 'pro')
        assert.ok((await rpc('account.list', { provider: 'raccoon' })).value.accounts.some(a => a.id === id))
        assert.deepEqual((await rpc('account.list', { provider: 'raccoon-pro' })).value.accounts, [])
        assert.deepEqual((await rpc('login.poll', { provider: 'raccoon-pro', accountId: id })).value, { done: true, success: true })
        assert.deepEqual((await rpc('login.poll', { provider: 'trae', accountId: id })).value, { done: false })
        assert.ok(sawUrls.some(url => url.endsWith('/api/web/auth/v1/entitlement_info')), '套餐探测打的是权益端点')
        assert.ok(!sawUrls.some(url => url.includes('grant')), '账号池登录不替用户提交奖励')

        // 探测**失败**（403）时标 unknown（按免费侧处理），且登录本身照常成功。
        globalThis.fetch = async () => new Response('forbidden', { status: 403 })
        const failed = await rpc('account.create', { provider: 'raccoon' })
        assert.equal(failed.ok, true)
        assert.equal(await waitForPlan(failed.value.accountId), 'unknown')
        // 账号仍在池里（探测失败不删号、不阻塞登录）。
        assert.ok((await rpc('account.list', { provider: 'raccoon' })).value.accounts.some(a => a.id === failed.value.accountId))
      } finally {
        raccoon.startLogin = originalStart
        raccoonPro.startLogin = originalStartPro
        globalThis.fetch = originalFetch
      }
    })

    await t.test('后台登录只清本代空占位，失败可轮询且不回显原始异常', async () => {
      const auth = ctx.raccoonAuth, start = auth.startLogin, warn = ctx.logger.warn
      const warnings = [], marker = 'offline-private-diagnostic'
      ctx.logger.warn = (...args) => warnings.push(args)
      try {
        auth.startLogin = async () => { throw new Error(marker) }
        const before = (await pool.listAllAccounts()).length
        await assert.rejects(rpc('account.create', { provider: 'raccoon' }), error => error.message.includes('无法启动账号授权') && !String(error).includes(marker))
        assert.equal((await pool.listAllAccounts()).length, before)
        const create = async () => {
          let reject
          auth.startLogin = async () => ({ loginUrl: 'https://xiaohuanxiong.com/authorize', result: new Promise((_, no) => { reject = no }) })
          const { value: { accountId } } = await rpc('account.create', { provider: 'raccoon' })
          return { id: accountId, reject: () => reject(new Error(marker)) }
        }
        const failed = await create()
        failed.reject()
        let status
        for (let i = 0; i < 100; i++) {
          status = (await rpc('login.poll', { provider: 'raccoon', accountId: failed.id })).value
          if (status.done) break
          await new Promise(resolve => setTimeout(resolve, 5))
        }
        assert.deepEqual(status, { done: true, success: false })
        assert.equal(pool.findAccount(failed.id), undefined)
        assert.deepEqual((await rpc('login.poll', { provider: 'trae', accountId: failed.id })).value, { done: false })
        assert.deepEqual((await rpc('login.poll', { provider: 'raccoon', accountId: failed.id })).value, status)

        const old = await create(), entry = pool.findAccount(old.id)
        assert.equal(entry.pendingLogin, true)
        assert.ok(!(await rpc('account.list', { provider: 'raccoon' })).value.accounts.some(a => a.id === old.id))
        assert.ok(!pool.listAccountsByProvider('raccoon').some(a => a.id === old.id))
        await pool.removeAccount(old.id)
        await pool.addAccount({ ...entry, pendingLogin: false, nickname: 'new-generation' })
        await ctx.credentials.set(entry.credentialRef, '{}')
        old.reject()
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(pool.findAccount(old.id)?.nickname, 'new-generation')
        assert.equal((await ctx.credentials.resolve(entry.credentialRef))?.value, '{}')
        assert.deepEqual((await rpc('login.poll', { provider: 'raccoon', accountId: old.id })).value, { done: true, success: true })
        assert.ok(warnings.length > 0)
        assert.ok(!JSON.stringify(warnings).includes(marker))
        await pool.removeAccount(old.id)
      } finally { auth.startLogin = start; ctx.logger.warn = warn }
    })

    await t.test('目录默认值与实际解析一致，输出上限不冒充默认，关图不改默认能力', async () => {
      for (const provider of providers) {
        const models = await catalog(provider)
        for (const model of models) {
          const adapter = adapters.get(provider)
          const resolved = await adapter.resolveModel(provider, model.id)
          assert.equal(model.defaultEffort, resolved.reasoning?.defaultEffort)
          assert.equal(model.defaultMaxTokens, resolved.defaultMaxTokens)
          const prepared = (await adapter.prepareCall(provider, model.id)).model
          assert.deepEqual(prepared.reasoning, resolved.reasoning)
          assert.equal(prepared.defaultMaxTokens, resolved.defaultMaxTokens)
          if (resolved.context) assert.ok(Number.isSafeInteger(resolved.context.contextWindow) && resolved.context.contextWindow > 0)
          if (resolved.reasoning) {
            const efforts = resolved.reasoning.efforts.map(({ id }) => id)
            assert.ok(efforts.length && new Set(efforts).size === efforts.length)
            assert.ok(efforts.every(id => ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(id)))
            assert.ok(resolved.reasoning.defaultEffort === undefined || efforts.includes(resolved.reasoning.defaultEffort))
          }
        }
      }
      const provider = 'raccoon', modelId = 'sn-sensenova-6-8-flash'
      await rpc('model.setParams', { provider, modelId, params: { supportsImage: false } })
      const model = (await catalog(provider)).find(m => m.id === modelId)
      assert.equal(model.supportsImage, true)
      // Raccoon 的思考档位改成了**逐模型**（上游 `params.raccoon_thinking`）：
      // 该模型 5 档、不允许关闭，默认档取目录的 `default_level`。
      // 对外暴露的是 DSH 规范档位名（level_N→minimal/low/medium/high/xhigh），
      // 因为宿主聚合会丢弃不认识的 id；wire 值仍在出站时翻译回 level_N。
      assert.deepEqual(model.efforts, ['minimal', 'low', 'medium', 'high', 'xhigh'])
      // 上游 default_level=off → 默认档取该模型支持的中档（level_3 → medium），
      // 既不是「关思考」也不是最低档 minimal。
      assert.equal(model.defaultEffort, 'medium')
      // 256K 窗口的默认输出按级别取 32K 档（上游 63,999 是能力上限，不作默认值）。
      assert.equal(model.defaultMaxTokens, 32_768)
      const listed = (await services.llm.listModels(provider)).find(m => m.id === modelId)
      assert.equal(listed.inputModalities.includes('image'), false)
      await rpc('model.setParams', { provider, modelId, params: {} })
    })

    await t.test('显式启用 false 与模型参数经过真实磁盘加载仍保留', async () => {
      const preferences = new Map()
      for (const provider of providers) {
        // TRAE 兜底表没有默认关闭（stale）条目，`off` 为空时退回目录首项：
        // 该断言只关心「显式 false」的持久化语义，不挑默认态。
        const models = await catalog(provider)
        const modelId = expected[provider].off[0] ?? models[0].id
        const row = models.find(model => model.id === modelId)
        const params = { contextWindow: row.contextOptions?.[0] ?? 200000, supportsImage: false }
        preferences.set(provider, { modelId, params })
        await rpc('model.setDisabled', { provider, modelId, disabled: false })
        assert.equal((await rpc('model.setParams', { provider, modelId, params })).ok, true)
      }
      const restored = new pool.constructor(ctx)
      const saved = JSON.parse(fs.readFileSync(path.join(scratch, 'channel-pack/state.json'), 'utf8'))
      for (const provider of providers) {
        const { modelId, params } = preferences.get(provider)
        assert.equal(saved.disabledModels[provider][modelId], false)
        assert.equal(restored.listDisabledModels(provider)[modelId], false)
        assert.deepEqual(restored.modelParamsFor(provider, modelId), params)
        // `raccoon-pro` 的适配器拿到的是「按 plan 门控」的池视图（单池后它的
        // 真池恒为空），换成裸池会让目录可见性判定变成「没有已登录账号」→ 空目录。
        // 那是单池架构的正确行为，不是持久化缺陷，故这里只断到黑名单/参数这一层。
        if (provider === 'raccoon-pro') continue
        const adapter = adapters.get(provider), originalPool = adapter.options.accountPool
        adapter.options.accountPool = restored
        try { assert.ok((await visible(provider)).includes(modelId)) }
        finally { adapter.options.accountPool = originalPool }
      }
    })

    await t.test('TRAE only advertises Max with a confirmed wider window', async () => {
      const adapter = adapters.get('trae')
      const old = adapter.remoteMeta
      const originalCredential = credentials.get('FIXTURE')
      const originalSend = adapter.send
      const originalReadImage = adapter.options.readImage
      let capture
      // 只截获最终发送，不绕过真实选号与账号/ref/代次租约。
      credentials.set('FIXTURE', { value: JSON.stringify({ access_token: 'fixture' }) })
      adapter.send = (_credential, body) => { capture = JSON.parse(body); throw new Error('offline capture') }
      const context = async model => (await adapter.resolveModel('trae', model)).context?.contextWindow
      const request = async (model, maxTokens) => {
        await assert.rejects(async () => {
          for await (const _ of adapter.stream({ provider: 'trae', model, messages: [], maxTokens })) {}
        }, /offline capture/)
        return capture
      }
      const meta = (id, fields) => [id, { id, name: id, function: 'solo_agent', contextWindow: 256_000, maxOutputTokens: 32_000, maxMode: true, ...fields }]
      try {
        adapter.remoteMeta = new Map([
          meta('trae-confirmed', { maxContextWindow: 1_000_000, maxModeOutputTokens: 64_000 }),
          meta('trae-missing', {}),
          meta('trae-equal', { maxContextWindow: 256_000, maxModeOutputTokens: 32_000 }),
          meta('trae-wider', { maxContextWindow: 400_000, maxModeOutputTokens: 64_000 }),
          meta('trae-flag-off', { maxMode: false, maxContextWindow: 1_000_000 }),
          meta('trae-regular-large', { maxOutputTokens: 128_000 }),
          meta('trae-tool-images', { multimodal: true, toolResponseMultimodal: false }),
        ])
        assert.equal(await context('trae-confirmed'), 1_000_000)
        assert.equal(await context('trae-missing'), 256_000)
        assert.equal(await context('trae-equal'), 256_000)
        assert.equal(await context('trae-flag-off'), 256_000)
        assert.equal((await adapter.resolveModel('trae', 'trae-regular-large')).defaultMaxTokens, 32_768, 'regular 默认预算按 256K 窗口取 32K 档；显式请求仍受 64K 出站安全上限约束')
        assert.equal((await request('trae-regular-large', 128_000)).max_tokens, 64_000)
        adapter.options.readImage = async () => ({ data: Uint8Array.of(1, 2, 3), mediaType: 'image/png' })
        const requestMessages = async (model, messages) => {
          await assert.rejects(async () => {
            for await (const _ of adapter.stream({ provider: 'trae', model, messages })) {}
          }, /offline capture/)
          return capture
        }
        const toolBody = await requestMessages('trae-tool-images', [
          { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_image', arguments: '{}' }] },
          { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_1', content: [
            { type: 'image', attachment: { attachmentId: 'tool-img' } },
          ] }] },
        ])
        assert.doesNotMatch(JSON.stringify(toolBody), /data:image/, 'tool_response_multimodal:false 不发工具结果图片')
        const userBody = await requestMessages('trae-tool-images', [
          { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'user-img' } }] },
        ])
        assert.match(JSON.stringify(userBody), /data:image/, 'multimodal:true 仍允许用户贴图')
        assert.equal((await request('trae-equal')).model_auto_selection?.strategy, undefined)
        assert.equal((await request('trae-missing', 64_000)).max_tokens, 32_000)
        const wider = await request('trae-wider', 32_000)
        assert.equal(wider.model_auto_selection.strategy, 'max')
        assert.equal(wider.context_window_size, 400_000)
        assert.equal(wider.max_tokens, 32_000)
        assert.equal(wider.prompt_max_tokens, 368_000)
        await pool.setModelParams('trae', 'trae-confirmed', { contextWindow: 256_000 })
        assert.equal(await context('trae-confirmed'), 256_000)
        const regular = await request('trae-confirmed', 64_000)
        assert.equal(regular.model_auto_selection?.strategy, undefined)
        assert.equal(regular.max_tokens, 32_000)
        await pool.setModelParams('trae', 'trae-confirmed', { contextWindow: 500_000 })
        assert.equal(await context('trae-confirmed'), 1_000_000, 'ignore stale undeclared tiers')
        assert.equal((await request('trae-confirmed')).model_auto_selection.strategy, 'max')
        // 设置页「上下文扩展」关闭：所有模型回到常规档，不发 strategy=max。
        adapter.options.isMaxModeEnabled = () => false
        assert.equal(await context('trae-confirmed'), 256_000)
        assert.equal((await request('trae-confirmed', 64_000)).model_auto_selection?.strategy, undefined)
        adapter.options.isMaxModeEnabled = () => true
        assert.equal(await context('trae-confirmed'), 1_000_000)
        // 单模型开关优先于全局：全局开时单独关、全局关时单独开。
        await pool.setModelParams('trae', 'trae-confirmed', { maxMode: false })
        assert.equal(await context('trae-confirmed'), 256_000)
        assert.equal((await request('trae-confirmed', 64_000)).model_auto_selection?.strategy, undefined)
        adapter.options.isMaxModeEnabled = () => false
        await pool.setModelParams('trae', 'trae-confirmed', { maxMode: true })
        assert.equal(await context('trae-confirmed'), 1_000_000)
        assert.equal((await request('trae-confirmed')).model_auto_selection.strategy, 'max')
        await pool.setModelParams('trae', 'trae-flag-off', { maxMode: true })
        assert.equal(await context('trae-flag-off'), 256_000, '目录未标 max_mode 的模型单独开也不生效')
        await pool.setModelParams('trae', 'trae-flag-off', undefined)
        adapter.options.isMaxModeEnabled = () => true
        // RPC：目录投影 Max 能力；只有支持的模型能写 maxMode。
        const oldRemote = adapter.remoteModels
        adapter.remoteModels = [...adapter.remoteMeta.values()].map(m => ({ ...m, usage: 'chat_completion', isEnabled: true, isCustomModel: false }))
        try {
          await pool.setModelParams('trae', 'trae-confirmed', undefined)
          const rows = (await rpc('model.list', { provider: 'trae' })).value.models
          const confirmed = rows.find(m => m.id === 'trae-confirmed')
          assert.deepEqual([confirmed.maxModeCapable, confirmed.maxModeContextWindow, confirmed.regularContextWindow, confirmed.contextWindow],
            [true, 1_000_000, 256_000, 1_000_000])
          assert.equal(rows.find(m => m.id === 'trae-flag-off')?.maxModeCapable, undefined)
          const set = (modelId, maxMode) => rpc('model.setParams', { provider: 'trae', modelId, field: 'maxMode', params: { maxMode } })
          assert.equal((await set('trae-confirmed', false)).ok, true)
          assert.equal(pool.modelParamsFor('trae', 'trae-confirmed').maxMode, false)
          assert.equal((await rpc('model.list', { provider: 'trae' })).value.models.find(m => m.id === 'trae-confirmed').contextWindow, 256_000)
          assert.equal((await set('trae-confirmed', null)).ok, true)
          assert.equal(pool.modelParamsFor('trae', 'trae-confirmed'), undefined, '清除覆盖回到跟随全局')
          assert.equal((await set('trae-flag-off', true)).ok, false)
          assert.equal((await set('trae-confirmed', 'yes')).ok, false)
        } finally { adapter.remoteModels = oldRemote }
      } finally {
        await pool.setModelParams('trae', 'trae-confirmed', undefined)
        delete adapter.options.isMaxModeEnabled
        adapter.remoteMeta = old
        credentials.set('FIXTURE', originalCredential)
        adapter.send = originalSend
        adapter.options.readImage = originalReadImage
      }
    })

    await t.test('Qoder advertised context reaches settings RPC, host model and real payload builder', async () => {
      const provider = 'qodercn', modelId = 'qoder-test-context'
      const adapter = adapters.get(provider)
      const old = adapter.cliCatalog
      const oldOptions = { ...adapter.options }
      const { buildQoderInferPayload } = await import('../vendor/channel-pack/src/qoder-request.ts')
      let captured
      const stop = new Error('fixture stops before network')
      adapter.cliCatalog = [
        { id: modelId, name: 'Fixture', contextWindow: 200_000, contextOptions: [200_000, 400_000, 1_000_000] },
        { id: 'single', name: 'Single', contextWindow: 256_000 },
        { id: 'disabled-only', name: 'Disabled only', contextWindow: 200_000, supportsDisable: true, efforts: [] },
        { id: 'qmodel_latest', name: 'Qwen4 Max', contextWindow: 200_000, contextOptions: [200_000] },
      ]
      adapter.options.resolveCredential = async () => ({ uid: 'fixture', access_token: 'fixture', expires_at: Date.now() + 600000 })
      adapter.options.createEncryptedInfer = async () => ({
        prepareInfer(ask) { captured = buildQoderInferPayload(ask, 'fixture'); throw stop },
        dispose() {},
      })
      const resolve = async () => (await adapter.resolveModel(provider, modelId)).context.contextWindow
      const budget = async () => (await adapter.resolveModel(provider, modelId)).defaultMaxTokens
      const request = async expected => {
        await assert.rejects(async () => {
          for await (const _ of adapter.stream({ provider, model: modelId, messages: [] })) {}
        })
        assert.equal(captured?.parameters.context_length, expected)
        assert.equal(captured.model_config.max_input_tokens, 200_000)
      }
      try {
        const result = await rpc('model.list', { provider })
        const exposed = publicResult('model.list', result.value).models.find(model => model.id === modelId)
        assert.equal(exposed.contextWindow, 1_000_000, '默认取声明的最大档，不再是目录 is_default 的 200K')
        assert.deepEqual(exposed.contextOptions, [200_000, 400_000, 1_000_000])
        assert.equal(exposed.maxTokens, 65_536, '没有输出规格时也给出可调的输出上限')
        const disabledOnly = await adapter.resolveModel(provider, 'disabled-only')
        assert.deepEqual(disabledOnly.reasoning?.efforts.map(effort => effort.id), ['off'])
        assert.equal(disabledOnly.reasoning?.defaultEffort, undefined, '仅关闭模型不补默认档')
        assert.equal((await adapter.resolveModel(provider, 'qmodel_latest')).inputModalities.includes('image'), true, '远端缺图片字段时沿用同 ID 策展证据')
        adapter.cliCatalog.find(model => model.id === 'qmodel_latest').supportsImage = false
        assert.equal((await adapter.resolveModel(provider, 'qmodel_latest')).inputModalities.includes('image'), false, '远端明确 false 不被策展覆盖')
        const options = (contextWindow, quick = true) => rpc('model.setParams', {
          provider, modelId, ...(quick ? { contextOnly: true } : { field: 'contextWindow' }), params: { contextWindow },
        })
        assert.equal(await resolve(), 1_000_000)
        assert.equal(await budget(), 65_536)
        assert.equal((await options(400_000, false)).ok, true)
        assert.equal(await resolve(), 400_000)
        await request(400_000)
        assert.equal((await options(500_000)).ok, false)
        assert.equal((await options(200_000)).ok, true)
        assert.equal(await resolve(), 200_000)
        await request(200_000)
        assert.equal((await options(null)).ok, true)
        assert.equal(await resolve(), 1_000_000)
        await request(1_000_000)
        assert.equal(captured.parameters.max_tokens, 65_536)
        assert.equal((await rpc('model.setParams', { provider, modelId, field: 'maxTokens', params: { maxTokens: 8192 } })).ok, true)
        assert.equal(await budget(), 8192)
        assert.equal((await rpc('model.setParams', { provider, modelId, field: 'maxTokens', params: { maxTokens: null } })).ok, true)
        assert.equal((await rpc('model.setParams', { provider, modelId: 'single', contextOnly: true, params: { contextWindow: 400_000 } })).ok, false)
        await pool.setModelParams(provider, modelId, { contextWindow: 500_000 })
        assert.equal(await resolve(), 1_000_000, 'old unadvertised override does not become the host budget')
        await request(1_000_000)
        await pool.setModelParams(provider, modelId, { contextWindow: 1_000_000, maxTokens: 800_000 })
        assert.equal(await budget(), 65_536, 'requested output is clamped to the catalog ceiling')
        adapter.cliCatalog[0] = { ...adapter.cliCatalog[0], maxTokens: 393_216, contextOptions: [200_000, 400_000] }
        assert.equal(await resolve(), 400_000)
        assert.equal(await budget(), 393_216, 'stale output override is clamped to the new catalog ceiling')
        await request(400_000)
        assert.equal(captured.parameters.max_tokens, 393_216)
        assert.equal(pool.modelParamsFor(provider, modelId).maxTokens, 800_000, 'runtime fallback does not rewrite preferences')
      } finally {
        await pool.setModelParams(provider, modelId, undefined)
        adapter.cliCatalog = old
        Object.assign(adapter.options, oldOptions)
        if (!Object.hasOwn(oldOptions, 'createEncryptedInfer')) delete adapter.options.createEncryptedInfer
      }
    })

    await t.test('上下文覆盖进入宿主模型信息；设置目录保留原生窗口', async () => {
      const provider = 'raccoon'
      const { id: modelId, contextWindow: reference } = (await catalog(provider)).find(row => row.id === 'sn-kimi-k3-1-pro')
      const adapter = adapters.get(provider)
      const original = await adapter.resolveModel(provider, modelId)
      const contextWindow = reference - 1_000
      try {
        assert.equal((await rpc('model.setParams', { provider, modelId, params: { supportsImage: false, maxTokens: 8_192 } })).ok, true)
        assert.equal((await rpc('model.setParams', { provider, modelId, field: 'maxTokens', params: { maxTokens: 1_000_000 } })).ok, false, '不能保存超过目录输出上限的值')
        const write = contextWindow => rpc('model.setParams', { provider, modelId, contextOnly: true, params: { contextWindow } })
        assert.equal((await write(reference + 1)).ok, false, '不能超过渠道原生容量')
        assert.equal((await write(8_192)).ok, false, '必须为输入留下空间')
        assert.equal((await write(contextWindow)).ok, true)
        assert.equal((await adapter.resolveModel(provider, modelId)).context?.contextWindow, contextWindow)
        assert.equal((await catalog(provider)).find(row => row.id === modelId).contextWindow, reference)
        assert.equal((await rpc('model.setParams', { provider, modelId, field: 'maxTokens', params: { maxTokens: 4_096 } })).ok, true)
        assert.equal((await adapter.resolveModel(provider, modelId)).defaultMaxTokens, 4_096)
        assert.equal((await adapter.prepareCall(provider, modelId)).model.defaultMaxTokens, 4_096)
        assert.deepEqual(pool.modelParamsFor(provider, modelId), { contextWindow, supportsImage: false, maxTokens: 4_096 })
        await pool.setModelParams(provider, modelId, { contextWindow, supportsImage: false, maxTokens: 1_000_000 })
        const ceiling = (await catalog(provider)).find(row => row.id === modelId).maxTokens
        assert.equal((await adapter.resolveModel(provider, modelId)).defaultMaxTokens, ceiling, '旧存超限覆盖在宿主解析前被钳到目录上限')
        await pool.setModelParams(provider, modelId, { contextWindow, supportsImage: false, maxTokens: 4_096 })
        assert.equal((await write(null)).ok, true)
        assert.deepEqual(pool.modelParamsFor(provider, modelId), { supportsImage: false, maxTokens: 4_096 })
      } finally {
        await rpc('model.setParams', { provider, modelId, params: {} })
      }
      assert.equal((await adapter.resolveModel(provider, modelId)).context?.contextWindow, original.context?.contextWindow)
    })

    await t.test('小浣熊双面：输出与窗口双向校验，旧冲突在解析和预备调用时收紧', async () => {
      for (const [provider, modelId] of [['raccoon', 'sn-glm-5-3'], ['raccoon-pro', 'sn-glm-5-3-p']]) {
        const adapter = adapters.get(provider)
        const write = (params, field) => rpc('model.setParams', { provider, modelId, field, params })
        const valid = { maxTokens: 4096, contextWindow: 32768 }
        const previous = pool.modelParamsFor(provider, modelId)
        try {
          await pool.setModelParams(provider, modelId, undefined)
          assert.equal((await write({ maxTokens: 4096 }, 'maxTokens')).ok, true)
          assert.equal((await write({ contextWindow: 32768 }, 'contextWindow')).ok, true)
          for (const maxTokens of [32768, 65536]) {
            assert.equal((await write({ maxTokens }, 'maxTokens')).ok, false)
            assert.equal((await write({ ...valid, maxTokens })).ok, false)
          }
          assert.equal((await write({}, 'maxTokens')).ok, false)
          assert.equal((await write({ contextWindow: 4096 }, 'contextWindow')).ok, false)
          assert.equal((await write({ ...valid, contextWindow: 9999999 })).ok, false)
          assert.deepEqual(pool.modelParamsFor(provider, modelId), valid)
          assert.equal((await write({ ...valid, maxTokens: 32767 })).ok, true)
          await pool.setModelParams(provider, modelId, { ...valid, maxTokens: 65536 })
          for (const info of [await adapter.resolveModel(provider, modelId), (await adapter.prepareCall(provider, modelId)).model]) {
            assert.equal(info.context.contextWindow, 32768)
            assert.equal(info.defaultMaxTokens, 32767)
          }
        } finally { await pool.setModelParams(provider, modelId, previous) }
      }
    })

    await t.test('思考默认档：设置页的档位进入解析结果，但不覆盖会话里的显式选择', async () => {
      // 设置页「思考深度」保存的是**该模型的默认档**（客户端按钮文案「默认（X）」）。
      // 它必须同时满足两件事：① 选择器的默认档就是它（resolveModel 投影）；
      // ② prepareCall 也要提供同一个默认档，宿主在调用前补缺。
      const provider = 'raccoon'
      const modelId = 'sn-glm-5-3'
      const adapter = adapters.get(provider)
      const baseline = (await adapter.resolveModel(provider, modelId)).reasoning.defaultEffort
      try {
        // 只有该模型真实声明的档位能写进来（写进去就会成为默认档、被直接发请求）。
        const rejected = await rpc('model.setParams', { provider, modelId, params: { reasoningEffort: 'ultra' } })
        assert.equal(rejected.ok, false, '不能写入模型不支持的思考档位')
        const broadcasts = () => events.filter(event => event === 'llm/adapters-updated').length
        const before = broadcasts()
        assert.equal((await rpc('model.setParams', { provider, modelId, params: { reasoningEffort: 'minimal' } })).ok, true)
        assert.equal(broadcasts(), before + 1, '思考默认档变化要广播模型目录刷新（选择器显示「默认（X）」）')
        assert.equal((await rpc('model.setParams', { provider, modelId, params: { reasoningEffort: 'minimal' } })).ok, true)
        assert.equal(broadcasts(), before + 1, '档位没变就不必重复广播')
        const resolved = await adapter.resolveModel(provider, modelId)
        assert.equal(resolved.reasoning.defaultEffort, 'minimal', '设置值成为该模型的默认思考档')
        assert.equal((await adapter.prepareCall(provider, modelId)).model.reasoning.defaultEffort, 'minimal')
        // 模拟旧目录留下的覆盖：调用元数据不得注入失效档位。
        await pool.setModelParams(provider, modelId, { reasoningEffort: 'ultra' })
        assert.equal((await adapter.resolveModel(provider, modelId)).reasoning.defaultEffort, baseline)
        assert.equal((await adapter.prepareCall(provider, modelId)).model.reasoning.defaultEffort, baseline)
      } finally {
        await rpc('model.setParams', { provider, modelId, params: {} })
      }
      assert.equal((await adapter.resolveModel(provider, modelId)).reasoning.defaultEffort, baseline, '清掉覆盖后回到适配器默认档')
    })

    await t.test('模型参数并发写不同字段不丢失', async () => {
      const provider = 'raccoon', modelId = 'sn-glm-5-3'
      const reference = (await catalog(provider)).find(row => row.id === modelId).contextWindow
      const contextWindow = reference - 1_000
      try {
        const [contextWrite, effortWrite] = await Promise.all([
          rpc('model.setParams', { provider, modelId, contextOnly: true, params: { contextWindow } }),
          rpc('model.setParams', { provider, modelId, field: 'reasoningEffort', params: { reasoningEffort: 'minimal' } }),
        ])
        assert.equal(contextWrite.ok, true)
        assert.equal(effortWrite.ok, true)
        assert.deepEqual(pool.modelParamsFor(provider, modelId), { contextWindow, reasoningEffort: 'minimal' })
      } finally {
        await pool.setModelParams(provider, modelId, undefined)
      }
    })

    await t.test('联网目录缓存保留实时价格和能力；未知模型默认启用', async () => {
      for (const provider of ['raccoon', 'raccoon-pro']) {
        await rpc('model.setAllDisabled', { provider, disabled: false })
        const adapter = adapters.get(provider)
        const originalRemote = adapter.remoteModels
        const source = adapter.listAllModels().map(m => ({ id: m.id, name: `实时报价 ${m.id}`, contextWindow: 400000, supportsImage: true }))
        adapter.remoteModels = [...source, { id: 'unreviewed-next-model', name: '新上架模型', contextWindow: 200000, supportsImage: false }]
        try {
          const models = await catalog(provider)
          // 目录就是上游/缓存原样：没有策展标记，全部默认启用（含上游新上的未知模型）。
          assert.equal(models.filter(m => m.stale).length, 0)
          assert.equal(models.filter(m => m.disabled).length, 0)
          const selected = await visible(provider)
          assert.ok(selected.includes('unreviewed-next-model'))
          const first = models.find(m => m.id === models[0].id)
          assert.equal(first.contextWindow, 400000)
          assert.equal(first.supportsImage, true)
          assert.match(first.name, /^实时报价 /)
        } finally { adapter.remoteModels = originalRemote }
      }
    })

    await t.test('恢复推荐只重置本渠道显示偏好，保留参数和账号', async () => {
      const qoderBefore = pool.listDisabledModels('qodercn')
      const accountCount = (await rpc('account.list', { provider: 'raccoon' })).value.accounts.length
      await rpc('model.setAllDisabled', { provider: 'raccoon', disabled: false })
      assert.equal((await visible('raccoon')).length, expected.raccoon.total)
      assert.equal((await catalog('raccoon')).filter(m => m.disabled).length, 0)
      await rpc('model.resetDefaults', { provider: 'raccoon' })
      const defaultOff = expected.raccoon.off.length
      assert.equal((await visible('raccoon')).length, expected.raccoon.total - defaultOff)
      assert.equal((await catalog('raccoon')).filter(m => m.disabled).length, defaultOff)
      assert.deepEqual(pool.listDisabledModels('raccoon'), {})
      assert.deepEqual(pool.listDisabledModels('qodercn'), qoderBefore)
      // 参数是**用户数据**：目录重置显示偏好不能把它清掉（上一轮用例在 sn-glm-5-3 上写过参数）。
      const paramModel = 'sn-glm-5-3'
      assert.equal((await rpc('model.setParams', { provider: 'raccoon', modelId: paramModel, contextOnly: true, params: { contextWindow: 900_000 } })).ok, true)
      const paramsBefore = pool.modelParamsFor('raccoon', paramModel)
      assert.ok(paramsBefore && Object.keys(paramsBefore).length > 0, '参数仍是用户数据')
      assert.equal((await rpc('account.list', { provider: 'raccoon' })).value.accounts.length, accountCount)
      const restored = new pool.constructor(ctx)
      assert.deepEqual(restored.modelParamsFor('raccoon', paramModel), paramsBefore)
    })

    assert.equal((await rpc('account.create', { provider: 'qoder' })).ok, false)
    // 白名单之外的 provider 必须被拒绝（trae 已接入后用 devin 代位）。
    assert.equal((await rpc('provider.status', { providers: ['devin'] })).ok, false)
    const disk = JSON.parse(fs.readFileSync(path.join(scratch, 'channel-pack/state.json'), 'utf8'))
    assert.equal(disk.accounts[0].id, 'trae-fixture')

    await t.test('后端重载后，选择器和实际调用读取新实例的图片能力设置', async () => {
      const provider = 'raccoon', modelId = 'sn-sensenova-6-8-flash'
      const listModel = async () => (await services.llm.listModels(provider)).find(model => model.id === modelId)
      assert.equal((await rpc('model.setParams', { provider, modelId, params: { supportsImage: false } })).ok, true)
      assert.deepEqual((await listModel()).inputModalities, ['text'])
      for (const stop of cleanup.splice(0).reverse()) await stop()
      mountBackend(ctx, call => { rpc = call })
      assert.deepEqual((await listModel()).inputModalities, ['text'], '重载保留已保存的参数')
      assert.equal((await rpc('model.setParams', { provider, modelId, params: { supportsImage: true } })).ok, true)
      assert.deepEqual((await adapters.get(provider).prepareCall(provider, modelId)).model.inputModalities, ['text', 'image'])
      assert.deepEqual((await listModel()).inputModalities, ['text', 'image'])
    })
  } finally {
    for (const stop of cleanup.reverse()) await stop()
    hooks.deregister(); globalThis.fetch = originalFetch
    if (originalHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = originalHome
    if (stateDir === undefined) delete process.env.DSH_CHANNEL_PACK_STATE_DIR; else process.env.DSH_CHANNEL_PACK_STATE_DIR = stateDir
    assert.equal(path.dirname(scratch), fs.realpathSync(os.tmpdir()))
    assert.ok(path.basename(scratch).startsWith('unified-router-test-'))
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})

/**
 * 联机路径：两侧模型池完全独立。
 *
 * 为什么单独起一个 test（而不是塞进上面的大用例）：远端目录在适配器里是
 * **成功即永久缓存**、失败则进入 `RemoteCatalogGate` 的 30s 冷却。上面的大用例
 * 全程离网，两个 raccoon 适配器早已记下「拉取失败」，冷却窗口内不会再发请求 ——
 * 在那里换掉 fetch 桩也拉不到目录。故这里新建一个干净的后端实例。
 *
 * ⚠️ 本用例锁死的是「**不按倍率过滤**」：免费面与订阅面各自用本侧账号的凭据去
 * 拉上游目录，上游对这个账号返回什么模型就展示什么模型。上一版把同一份目录按
 * `billing_effective_multiplier === 0` 劈成两半，结果免费账号明明看得到计费模型，
 * 却被目录过滤整条删掉。两侧目录的独立性来自「用不同账号拉」，不是来自过滤。
 */
test('两侧模型池完全独立：各用自己的账号凭据拉上游目录，不按倍率过滤', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'unified-router-test-'))
  const kernel = new URL('./kernel.mjs', import.meta.url).href
  const hooks = registerHooks({ resolve(specifier, context, next) { return specifier.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(specifier, context) } })
  const originalHome = process.env.DSH_HOME; const stateDir = process.env.DSH_CHANNEL_PACK_STATE_DIR; const originalFetch = globalThis.fetch
  process.env.DSH_HOME = scratch; process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
  // 免费账号看到 A、订阅账号看到 B：两组**不同**模型，且倍率**混杂**
  //（A 里有 >0× 的模型，B 里有 0× 与缺字段的模型 —— 倍率不是归属判据）。
  const catalog = models => ({ code: 0, data: { categories: [{ type: 'chat', models }] } })
  const entry = (name, multiplier) => ({
    name,
    visible: true,
    params: { context_window: 256_000, max_tokens: 63_999 },
    tags: ['vision'],
    ...multiplier === undefined ? {} : { billing_effective_multiplier: multiplier },
  })
  const freeCatalog = catalog([
    entry('sn-sensenova-6-8-flash', 0),
    // ⚠️ 免费账号的目录里出现的计费模型必须保留（过滤方案正是在这里删掉了它）。
    entry('sn-glm-5-3', 0.75),
  ])
  const paidCatalog = catalog([
    entry('sn-kimi-k3', 1),
    // ⚠️ 订阅账号目录里也可能有 0× 模型（活动赠送）：同样必须保留。
    entry('sn-free-for-paid', 0),
    // 缺 `billing_effective_multiplier` 的模型照旧展示（字段缺失不是归属判据）。
    entry('sn-multiplier-missing', undefined),
  ])
  let network = 0
  const authorization = []
  globalThis.fetch = async (_url, init) => {
    network++
    const bearer = String(init?.headers?.Authorization ?? '')
    authorization.push(bearer)
    const body = bearer === 'Bearer token-raccoon-free' ? freeCatalog
      : bearer === 'Bearer token-raccoon-paid' ? paidCatalog
        : undefined
    // 用错凭据就报错：证明两侧确实各用各的账号，没有互相借用。
    if (body === undefined) throw new Error(`unexpected credential: ${bearer}`)
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const cleanup = []; const adapters = new Map(); const credentials = new Map()
  const services = {
    profileContext: { home: scratch },
    credentials: { resolve: async ref => credentials.get(ref), describe: async () => undefined,
      set: async (ref, value) => { credentials.set(ref, { value }) }, unset: async ref => credentials.delete(ref) },
    llm: { registerAdapter(ids, adapter) { for (const id of ids) adapters.set(id, adapter) }, listProviders: () => [...adapters.keys()].map(id => ({ id })),
      listModels: async id => adapters.get(id).listModels(id) },
    connection: { fetch: { register() { throw new Error('native-only must not mount HTTP RPC') } } },
  }
  const ctx = { ...services, logger: { info() {}, warn() {}, error() {}, debug() {} }, get: key => services[key],
    provide(key, value) { this[key] = services[key] = value },
    effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanup.push(stop) },
    inject(deps, fn) { if (deps.every(d => services[d])) fn(this) }, emit() {} }
  try {
    let rpc
    const { mountBackend } = await import('../lib/backend.js')
    const pool = mountBackend(ctx, call => { rpc = call })
    // **单池**两个账号（同一 provider、不同 plan），各自一份可用凭据。
    for (const [accountId, plan] of [['raccoon-free', 'free'], ['raccoon-paid', 'pro']]) {
      const ref = `REF_${accountId.toUpperCase()}`
      credentials.set(ref, { value: JSON.stringify({ access_token: `token-${accountId}` }) })
      await pool.addAccount({
        id: accountId, provider: 'raccoon', nickname: accountId, credentialRef: ref,
        enabled: true, refreshable: false, createdAt: 1, plan,
      })
    }
    const ids = async provider => {
      const result = await rpc('model.list', { provider })
      assert.equal(result.ok, true, provider)
      return result.value.models.map(m => m.id).sort()
    }
    // 免费面 = 免费账号的上游目录（含 0.75× 那条，没有被过滤掉）。
    await rpc('model.refresh', { provider: 'raccoon' })
    await rpc('model.refresh', { provider: 'raccoon-pro' })
    assert.deepEqual(await ids('raccoon'), ['sn-glm-5-3', 'sn-sensenova-6-8-flash'])
    // 订阅面 = 订阅账号的上游目录（含 0× 与缺倍率字段的两条）。
    assert.deepEqual(await ids('raccoon-pro'), ['sn-free-for-paid', 'sn-kimi-k3', 'sn-multiplier-missing'])
    // 两个模型面各真拉一次，且各自用的是本侧账号的凭据。
    assert.equal(network, 2)
    assert.deepEqual(authorization, ['Bearer token-raccoon-free', 'Bearer token-raccoon-paid'])
  } finally {
    for (const stop of cleanup.reverse()) await stop()
    hooks.deregister(); globalThis.fetch = originalFetch
    if (originalHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = originalHome
    if (stateDir === undefined) delete process.env.DSH_CHANNEL_PACK_STATE_DIR; else process.env.DSH_CHANNEL_PACK_STATE_DIR = stateDir
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})

/**
 * `model.refresh`：设置页「刷新目录」与首次进模型分区的唯一拉取入口。
 *
 * `model.list` 是同步读缓存（缓存空就用硬编码兜底表），所以「真去上游拉一次」
 * 必须单独成一个方法。本用例覆盖四件事：突破失败冷却、成功写缓存并被后续读取
 * 看见、无本侧账号如实回报兜底且**不发请求**、拉取失败回落兜底且不写缓存。
 */
test('model.refresh：成功目录跨重启保存，刷新失败保留，免费与订阅隔离', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'unified-router-test-'))
  const kernel = new URL('./kernel.mjs', import.meta.url).href
  const hooks = registerHooks({ resolve(specifier, context, next) { return specifier.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(specifier, context) } })
  const originalHome = process.env.DSH_HOME; const stateDir = process.env.DSH_CHANNEL_PACK_STATE_DIR; const originalFetch = globalThis.fetch
  process.env.DSH_HOME = scratch; process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
  const catalog = models => ({ code: 0, data: { categories: [{ type: 'chat', models }] } })
  const entry = name => ({ name, visible: true, params: { context_window: 256_000, max_tokens: 63_999 }, tags: [] })
  let online = false, requests = 0
  globalThis.fetch = async () => {
    requests++
    if (!online) throw new Error('offline fixture')
    return new Response(JSON.stringify(catalog([
      entry('sn-glm-5-3'), entry('sn-kimi-k3'), entry('sn-deepseek-v4-1-flash-1017'),
    ])), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const cleanup = []; const adapters = new Map(); const credentials = new Map()
  const services = {
    profileContext: { home: scratch },
    credentials: { resolve: async ref => credentials.get(ref), describe: async () => undefined,
      set: async (ref, value) => { credentials.set(ref, { value }) }, unset: async ref => credentials.delete(ref) },
    llm: { registerAdapter(ids, adapter) { for (const id of ids) adapters.set(id, adapter) }, listProviders: () => [...adapters.keys()].map(id => ({ id })),
      listModels: async id => adapters.get(id).listModels(id) },
    connection: { fetch: { register() { throw new Error('native-only must not mount HTTP RPC') } } },
  }
  const ctx = { ...services, logger: { info() {}, warn() {}, error() {}, debug() {} }, get: key => services[key],
    provide(key, value) { this[key] = services[key] = value },
    effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanup.push(stop) },
    inject(deps, fn) { if (deps.every(d => services[d])) fn(this) }, emit() {} }
  try {
    let rpc
    const { mountBackend } = await import('../lib/backend.js')
    const mount = target => mountBackend(target, call => { rpc = call }, { catalogDir: scratch })
    const pool = mount(ctx)
    credentials.set('REF_FREE', { value: JSON.stringify({ access_token: 'token-free' }) })
    await pool.addAccount({
      id: 'raccoon-free', provider: 'raccoon', nickname: '免费账号', credentialRef: 'REF_FREE',
      enabled: true, refreshable: false, createdAt: 1, plan: 'free',
    })
    const ids = async provider => (await rpc('model.list', { provider })).value.models.map(m => m.id).sort()
    const FALLBACK_IDS = [
      'sn-deepseek-v4-1-flash-1017', 'sn-glm-5-3', 'sn-glm-5-3-flash',
      'sn-kimi-k3-1-pro', 'sn-qwen4-max', 'sn-sensenova-6-8-flash', 'sn-sensenova-6-8-flash-lite',
    ]
    // 1) 首次读取立即返回本地目录，显式刷新才打上游。
    assert.deepEqual(await ids('raccoon'), FALLBACK_IDS)
    assert.equal(requests, 0)
    assert.equal((await rpc('model.refresh', { provider: 'raccoon' })).value.source, 'fallback')
    // 2) 上游恢复：手动刷新必须**绕过冷却**真拉一次（自动路径在冷却内不会重试）。
    online = true
    const refreshed = await rpc('model.refresh', { provider: 'raccoon' })
    assert.equal(refreshed.ok, true)
    assert.deepEqual(refreshed.value, { count: 3, source: 'remote' })
    // 缓存已写：紧接的 model.list 读到真目录，不需要再打上游。
    const afterRefresh = requests
    assert.deepEqual(await ids('raccoon'), ['sn-deepseek-v4-1-flash-1017', 'sn-glm-5-3', 'sn-kimi-k3'])
    assert.equal(requests, afterRefresh, 'model.list 只读缓存，不得自己触发拉取')
    // 3) 订阅面没有本侧账号：不打上游，如实回报兜底表条数（7 条）。
    const beforePro = requests
    const pro = await rpc('model.refresh', { provider: 'raccoon-pro' })
    assert.deepEqual(pro.value, { count: 7, source: 'fallback' })
    assert.equal(requests, beforePro, '没有本侧账号时不得发上游请求')
    // 4) 上游再次失败：保留原目录。新实例立即读到已保存目录，且无需发请求。
    online = false
    const failed = await rpc('model.refresh', { provider: 'raccoon' })
    assert.deepEqual(failed.value, { count: 3, source: 'cached' })
    assert.deepEqual(await ids('raccoon'), ['sn-deepseek-v4-1-flash-1017', 'sn-glm-5-3', 'sn-kimi-k3'])
    const beforeRestart = requests
    mount({ ...ctx })
    const reopened = await rpc('model.list', { provider: 'raccoon' })
    assert.equal(reopened.value.source, 'cached')
    assert.deepEqual(reopened.value.models.map(m => m.id).sort(), await ids('raccoon'))
    assert.equal((await rpc('model.list', { provider: 'raccoon-pro' })).value.source, 'fallback')
    assert.equal(requests, beforeRestart)
    // 5) 白名单之外的 provider 仍被拒绝。
    assert.equal((await rpc('model.refresh', { provider: 'devin' })).ok, false)
  } finally {
    for (const stop of cleanup.reverse()) await stop()
    hooks.deregister(); globalThis.fetch = originalFetch
    if (originalHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = originalHome
    if (stateDir === undefined) delete process.env.DSH_CHANNEL_PACK_STATE_DIR; else process.env.DSH_CHANNEL_PACK_STATE_DIR = stateDir
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})

/**
 * TRAE 远端目录的「内部条目剔除 + 旧版默认关闭」回归（真实 batch_get_detail_param
 * 快照发现的两类缺陷）：
 *
 * 1. `code-review-judge` / `multimodal_image_kimi-k2.5` 以完全正常的标志位
 *    （usage=chat_completion、config_switch=true、非隐藏）开启下发——它们是
 *    官方 Auto Mode 的内部工作流条目，必须**按 id 剔除**且不可被开关复活；
 * 2. `DeepSeek-V3.1` / `Doubao-Seed-Code` / `qwen-3.5` / `minimax-m2.7` /
 *    `kimi-k2.6` 与各自后继同目录共存且上游仍开启——须默认关（exclusion，
 *    用户可手动恢复），其中 `seed-code` 无版本数字、只能靠命名后继规则；
 * 3. 这些 TRAE 专属规则不得影响其他渠道。
 */
test('TRAE 远端目录：内部模型按 id 剔除、旧版默认关闭可手动恢复', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'unified-router-test-'))
  const kernel = new URL('./kernel.mjs', import.meta.url).href
  const hooks = registerHooks({ resolve(specifier, context, next) { return specifier.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(specifier, context) } })
  const originalHome = process.env.DSH_HOME; const stateDir = process.env.DSH_CHANNEL_PACK_STATE_DIR; const originalFetch = globalThis.fetch
  process.env.DSH_HOME = scratch; process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
  const entry = (name, display) => ({ config_name: name, usage: 'chat_completion', config_switch: true,
    display_config: { display_name: display ?? name } })
  const batch = { function_configs: [{ function: 'solo_agent', config_info_list: [
    // 内部工作流条目：标志位与正常模型完全一致（真实快照即如此）。
    entry('code-review-judge', 'DeepSeek V3.1 Terminus'),
    entry('multimodal_image_kimi-k2.5', 'Kimi K2.5'),
    // 上游仍开启、但有明确后继的同目录旧版（id 取自真实快照）。
    entry('DeepSeek-V3.1'), entry('Doubao-Seed-Code'), entry('qwen-3.5'),
    entry('Qwen-3.6-Plus'), entry('minimax-m2.7'), entry('kimi-k2.6'),
    // 后继与普通在役模型（`mimo-v2.6-pro` 不带参考倍率也无规则命中，恒开；
    // `qwen3.8-max` 只作 `qwen-3.6-plus` 的后继存在，它自身在世代组里也比
    // `qwen4-max` 旧，不列为应开）。
    entry('deepseek-v4.1-flash'), entry('Doubao-Seed-2.0-Code'), entry('Doubao-Seed-2.1-Turbo'),
    entry('qwen4-max'), entry('qwen3.8-max'), entry('minimax-m3.1-flash'),
    entry('kimi-k3.1-pro'), entry('mimo-v2.6-pro'),
  ] }] }
  const urls = []
  globalThis.fetch = async url => {
    urls.push(String(url))
    return new Response(JSON.stringify(batch), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const cleanup = []; const adapters = new Map(); const credentials = new Map()
  const services = {
    profileContext: { home: scratch },
    credentials: { resolve: async ref => credentials.get(ref), describe: async () => undefined,
      set: async (ref, value) => { credentials.set(ref, { value }) }, unset: async ref => credentials.delete(ref) },
    llm: { registerAdapter(ids, adapter) { for (const id of ids) adapters.set(id, adapter) }, listProviders: () => [...adapters.keys()].map(id => ({ id })),
      listModels: async id => adapters.get(id).listModels(id) },
    connection: { fetch: { register() { throw new Error('native-only must not mount HTTP RPC') } } },
  }
  const ctx = { ...services, logger: { info() {}, warn() {}, error() {}, debug() {} }, get: key => services[key],
    provide(key, value) { this[key] = services[key] = value },
    effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanup.push(stop) },
    inject(deps, fn) { if (deps.every(d => services[d])) fn(this) }, emit() {} }
  try {
    let rpc
    const { mountBackend } = await import('../lib/backend.js')
    const pool = mountBackend(ctx, call => { rpc = call }, { catalogDir: scratch })
    credentials.set('TRAE_FIXTURE', { value: JSON.stringify({ access_token: 'tok', uid: '1', machine_id: '', device_id: '' }) })
    await pool.addAccount({ id: 'trae-remote', provider: 'trae', nickname: '远端测试', credentialRef: 'TRAE_FIXTURE', enabled: true, refreshable: false, createdAt: 1 })
    await rpc('provider.setEnabled', { provider: 'trae', enabled: true })

    const refreshed = await rpc('model.refresh', { provider: 'trae' })
    assert.equal(refreshed.ok, true)
    assert.deepEqual(refreshed.value, { count: 14, source: 'remote' }, '两个内部 id 必须被剔除，不计入目录')
    assert.ok(urls.some(url => url.includes('batch_get_detail_param')))

    const rows = async () => (await rpc('model.list', { provider: 'trae' })).value.models
    const listed = await rows()
    const ids = listed.map(model => model.id)
    assert.equal(ids.includes('code-review-judge'), false)
    assert.equal(ids.includes('multimodal_image_kimi-k2.5'), false)
    for (const legacy of ['DeepSeek-V3.1', 'Doubao-Seed-Code', 'Doubao-Seed-2.0-Code', 'qwen-3.5', 'Qwen-3.6-Plus', 'minimax-m2.7', 'kimi-k2.6']) {
      assert.equal(listed.find(model => model.id === legacy)?.disabled, true, `${legacy} 应默认关闭`)
    }
    for (const current of ['deepseek-v4.1-flash', 'Doubao-Seed-2.1-Turbo', 'qwen4-max', 'minimax-m3.1-flash', 'kimi-k3.1-pro', 'mimo-v2.6-pro']) {
      assert.equal(listed.find(model => model.id === current)?.disabled, false, `${current} 应保持开启`)
    }

    // 会话选择器发布面（`adapter.listModels` 套黑名单与默认关闭）：内部 id
    // 与默认关闭的旧版都不应出现，发布集合恰好是「开启中」的那 6 条
    // （`qwen3.8-max` 只作 `qwen-3.6-plus` 的后继存在，它自身在世代组里也比
    // `qwen4-max` 旧，同样默认关）。
    const publishedIds = async () => (await adapters.get('trae').listModels('trae')).map(model => model.id)
    assert.equal((await publishedIds()).includes('code-review-judge'), false)
    assert.equal((await publishedIds()).includes('multimodal_image_kimi-k2.5'), false)
    assert.deepEqual((await publishedIds()).sort(), [
      'Doubao-Seed-2.1-Turbo', 'deepseek-v4.1-flash',
      'kimi-k3.1-pro', 'mimo-v2.6-pro', 'minimax-m3.1-flash', 'qwen4-max',
    ], '会话选择器应只发布开启中的模型')

    // 显式手动开启必须生效（旧版只是默认关，不是封禁）。
    assert.equal((await rpc('model.setDisabled', { provider: 'trae', modelId: 'qwen-3.5', disabled: false })).ok, true)
    assert.equal((await rows()).find(model => model.id === 'qwen-3.5')?.disabled, false)
    assert.equal((await publishedIds()).includes('qwen-3.5'), true, '手动开启后应进入会话选择器')
    // 内部条目则不可被开关复活。
    assert.equal((await rpc('model.setDisabled', { provider: 'trae', modelId: 'code-review-judge', disabled: false })).ok, true)
    assert.equal((await rows()).find(model => model.id === 'code-review-judge'), undefined)
    // 恢复推荐后旧版回到默认关闭。
    assert.equal((await rpc('model.resetDefaults', { provider: 'trae' })).ok, true)
    assert.equal((await rows()).find(model => model.id === 'qwen-3.5')?.disabled, true)
    assert.equal((await publishedIds()).includes('qwen-3.5'), false, '恢复默认后应退出会话选择器')

    // 「TRAE 专属规则不外溢」用已装配的其它渠道作对照；
    // 该对照失去载体，故此处移除。
  } finally {
    for (const stop of cleanup.reverse()) await stop()
    hooks.deregister(); globalThis.fetch = originalFetch
    if (originalHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = originalHome
    if (stateDir === undefined) delete process.env.DSH_CHANNEL_PACK_STATE_DIR; else process.env.DSH_CHANNEL_PACK_STATE_DIR = stateDir
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})

/**
 * TRAE 账号订阅类型（`ide_user_pay_status` → `user_pay_identity_str`）：
 *
 * - 每个启用账号在 `account.list` 时附上 `planLabel`（设置页与额度药丸共用）；
 * - 停用账号不查询；
 * - 上游失败时静默跳过，账号列表本身不受影响；
 * - 凭据不可解析时同样静默跳过。
 */
test('TRAE 账号列表附带订阅类型，失败静默且不影响账号', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'unified-router-test-'))
  const kernel = new URL('./kernel.mjs', import.meta.url).href
  const hooks = registerHooks({ resolve(specifier, context, next) { return specifier.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(specifier) } })
  const originalHome = process.env.DSH_HOME; const stateDir = process.env.DSH_CHANNEL_PACK_STATE_DIR; const originalFetch = globalThis.fetch
  process.env.DSH_HOME = scratch; process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
  const requests = []
  globalThis.fetch = async (url, options = {}) => {
    const auth = String(options.headers?.Authorization ?? '')
    requests.push({ url: String(url), auth })
    if (String(url).endsWith('/trae/api/v2/pay/ide_user_pay_status')) {
      if (auth.includes('tok-trae-fail')) return new Response('boom', { status: 500 })
      return new Response(JSON.stringify({ user_pay_identity_str: 'Pro' }), { status: 200 })
    }
    return new Response('{}', { status: 200 })
  }
  const cleanup = []; const credentials = new Map()
  const services = {
    profileContext: { home: scratch },
    credentials: {
      resolve: async ref => credentials.get(ref),
      set: async (ref, value) => { credentials.set(ref, { value }) },
      unset: async ref => credentials.delete(ref),
    },
    llm: { registerAdapter() {}, listProviders: () => [], listModels: async () => [] },
    connection: { fetch: { register() { throw new Error('native-only must not mount HTTP RPC') } } },
  }
  const ctx = { ...services, logger: { info() {}, warn() {}, error() {}, debug() {} }, get: key => services[key],
    on() {}, provide(key, value) { this[key] = services[key] = value },
    effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanup.push(stop) },
    inject(deps, fn) { if (deps.every(d => services[d])) fn(this) }, emit() {} }
  try {
    let rpc
    const { mountBackend } = await import('../lib/backend.js')
    const pool = mountBackend(ctx, call => { rpc = call })
    const add = async (id, uid, enabled = true) => {
      credentials.set(`REF_${id.toUpperCase()}`, { value: JSON.stringify({ access_token: `tok-${id}`, uid, machine_id: '', device_id: '' }) })
      await pool.addAccount({ id, provider: 'trae', nickname: id, enabled, credentialRef: `REF_${id.toUpperCase()}`, refreshable: false, createdAt: 1 })
    }
    await add('trae-pro', 'pay-ok')
    await add('trae-fail', 'pay-bad')
    await add('trae-off', 'pay-off', false)
    // 凭据损坏的账号：解析失败 → 静默跳过。
    credentials.set('REF_TRAE_BROKEN', { value: 'not-json' })
    await pool.addAccount({ id: 'trae-broken', provider: 'trae', nickname: 'broken', enabled: true, credentialRef: 'REF_TRAE_BROKEN', refreshable: false, createdAt: 1 })

    const reply = await rpc('account.list', { provider: 'trae' })
    assert.equal(reply.ok, true)
    const byId = new Map(reply.value.accounts.map(account => [account.id, account]))
    assert.equal(byId.get('trae-pro').planLabel, 'Pro')
    assert.equal('planLabel' in byId.get('trae-fail'), false, '付费状态失败时不得编造订阅类型')
    assert.equal('planLabel' in byId.get('trae-off'), false, '停用账号不查询订阅状态')
    assert.equal('planLabel' in byId.get('trae-broken'), false, '凭据解析失败静默跳过')
    // 停用账号与凭据损坏账号都不产生 pay_status 请求（只有 pro / fail 各一次）。
    assert.equal(requests.filter(r => r.url.endsWith('/trae/api/v2/pay/ide_user_pay_status')).length, 2)
    // 宿主公共投影会带上 planLabel。
    const projected = (await import('../lib/web-host.js')).publicResult('account.list', { accounts: reply.value.accounts })
    assert.equal(projected.accounts.find(account => account.id === 'trae-pro').planLabel, 'Pro')
    assert.equal('planLabel' in projected.accounts.find(account => account.id === 'trae-fail'), false)
  } finally {
    for (const stop of cleanup.reverse()) await stop()
    hooks.deregister(); globalThis.fetch = originalFetch
    if (originalHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = originalHome
    if (stateDir === undefined) delete process.env.DSH_CHANNEL_PACK_STATE_DIR; else process.env.DSH_CHANNEL_PACK_STATE_DIR = stateDir
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})

test('Qoder CN uses same-account quota userType and coalesces plan with credits reads', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'router-qoder-plan-test-'))
  const kernel = new URL('./kernel.mjs', import.meta.url).href
  const hooks = registerHooks({ resolve(specifier, context, next) { return specifier.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(specifier) } })
  const env = new Map(['DSH_HOME', 'DSH_CHANNEL_PACK_STATE_DIR', 'QODER_RUNTIME_INFO', 'QODER_MACHINE_TOKEN_PATH'].map(key => [key, process.env[key]]))
  process.env.DSH_HOME = scratch
  process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
  process.env.QODER_RUNTIME_INFO = path.join(scratch, 'no-runtime')
  process.env.QODER_MACHINE_TOKEN_PATH = path.join(scratch, 'no-token')
  const originalFetch = globalThis.fetch
  const cleanup = [], credentials = new Map(), calls = []
  let userType = 'personal_professional_trial'
  globalThis.fetch = async (url, options = {}) => {
    if (!String(url).endsWith('/sash/api/v2/me/usage')) return Response.json({})
    assert.equal(new URL(url).origin, 'https://openapi.qoder.com.cn')
    assert.equal(options.method, 'GET')
    const auth = new Headers(options.headers).get('authorization')
    calls.push(auth)
    const accountType = auth === 'Bearer fixture-qoder-a' ? userType : 'unrecognized-account'
    return Response.json({ displayMode: 'qoder',
      qoderUsage: { userType: accountType, userQuota: { total: 100, used: 30, remaining: 70, unit: 'credits' } } })
  }
  const services = {
    profileContext: { home: scratch },
    credentials: {
      resolve: async ref => credentials.get(ref),
      set: async (ref, value) => { credentials.set(ref, { value }) },
      unset: async ref => credentials.delete(ref),
    },
    llm: { registerAdapter() {}, listProviders: () => [], listModels: async () => [] },
    connection: { fetch: { register() { throw new Error('native-only must not mount HTTP RPC') } } },
  }
  const ctx = { ...services, logger: { info() {}, warn() {}, error() {}, debug() {} }, get: key => services[key],
    on() {}, provide(key, value) { this[key] = services[key] = value },
    effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanup.push(stop) },
    inject(deps, fn) { if (deps.every(d => services[d])) fn(this) }, emit() {} }
  try {
    let rpc
    const { mountBackend } = await import('../lib/backend.js')
    const pool = mountBackend(ctx, call => { rpc = call })
    const add = async (id, enabled = true) => {
      const ref = 'REF_' + id.toUpperCase()
      credentials.set(ref, { value: JSON.stringify({ security_oauth_token: 'fixture-qoder-' + id, uid: id }) })
      await pool.addAccount({ id: 'qodercn-' + id, provider: 'qodercn', nickname: id, enabled, credentialRef: ref, refreshable: false, createdAt: 1 })
    }
    await add('a')
    await add('b')
    const provider = 'qodercn'
    const [listed, credits] = await Promise.all([rpc('account.list', { provider }), rpc('credits.balances', { provider })])
    assert.equal(listed.ok, true)
    const projected = (await import('../lib/web-host.js')).publicResult('account.list', listed.value)
    const rows = new Map(projected.accounts.map(row => [row.id, row]))
    assert.equal(rows.get('qodercn-a').planLabel, '专业试用版')
    assert.equal(rows.get('qodercn-b').planLabel, undefined)
    assert.equal(credits.value.accounts[0].balance.total, 70)
    assert.equal(calls.length, 2, 'same account plan and quota share the verified usage read')
    await add('off', false)
    userType = 'personal_professional_plus'
    const list = forcePlanRefresh => rpc('account.list', { provider, refreshPlan: true, forcePlanRefresh })
    assert.equal((await list(false)).value.accounts[0].planLabel, '专业试用版')
    assert.equal(calls.length, 2, 'automatic account list uses the recent plan')
    assert.equal((await list(true)).value.accounts[0].planLabel, '高级版')
    assert.equal(calls.length, 4, 'force refresh re-reads exactly the two enabled accounts')
    assert.ok(!calls.includes('Bearer fixture-qoder-off'))

    const stops = cleanup.splice(0)
    for (const stop of stops.reverse()) await stop()
    await assert.rejects(pool.updateAccount('qodercn-a', { nickname: 'late' }), /已关闭/)
  } finally {
    for (const stop of cleanup.reverse()) await stop()
    hooks.deregister()
    globalThis.fetch = originalFetch
    for (const [key, value] of env) if (value === undefined) delete process.env[key]; else process.env[key] = value
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})
