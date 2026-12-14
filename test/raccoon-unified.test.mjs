/**
 * Raccoon「统一免费与订阅模型」开关（raccoonUnifiedModels）。
 *
 * ## 被测契约
 *
 * 1. **目录合并**：订阅侧条目去 `-p` 后并入免费侧目录；免费侧条目优先
 *    （它是默认服务面），订阅独有的模型补进差集；`raccoon-pro` 从模型
 *    选择器整体隐藏（`listModels` 返回空），设置页目录不受影响。
 * 2. **跨侧选号**：免费侧优先（宁可用免费模型也不误扣付费额度）；
 *    免费侧无可用账号（受限/已试过）时自动改用订阅账号。
 * 3. **出站翻译**：请求体与限流键按**实际服务账号的套餐**翻译
 *    （订阅账号 = `<统一 id>-p`，免费账号 = 原样）；选号、账本与调用账号
 *    记录仍用统一 id。
 * 4. **开关恢复**：关闭后回到两侧独立 —— 订阅面重新可见、免费侧不再跨侧。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { createQuotaCallAccounts } from '../lib/quota-call-account.js'
import { createQuotaAccountOrder } from '../lib/quota-priority.js'

const hooks = registerHooks({ resolve(specifier, context, next) {
  return specifier.startsWith('@deepseek-ai/') ? { url: new URL('./kernel.mjs', import.meta.url).href, shortCircuit: true } : next(specifier, context)
} })

test('统一免费与订阅模型：合并目录、跨侧选号、出站 -p 翻译、订阅面隐藏', async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'unified-router-test-'))
  const originalHome = process.env.DSH_HOME
  const stateDir = process.env.DSH_CHANNEL_PACK_STATE_DIR
  const originalFetch = globalThis.fetch
  process.env.DSH_HOME = scratch
  process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch

  // 目录按账号套餐返回不同条目（免费：sn-a/sn-b；订阅：sn-a-p/sn-c-p），
  // 用于验证「合并按凭据取两侧、免费优先、订阅独有补差集」。
  const catalogRows = (ids, multiplier) => ({ code: 0, data: { categories: [{ type: 'chat', models: ids.map(id => ({
    name: id, description: `显示 ${id}`, visible: true,
    billing_effective_multiplier: multiplier, billing_multiplier: multiplier,
    params: { context_window: 256_000, max_tokens: 63_999 }, tags: [],
  })) }] } })
  const freeCatalog = catalogRows(['sn-a', 'sn-b', 'sn-d'], 0)
  const proCatalog = catalogRows(['sn-a-p', 'sn-c-p', 'sn-d'], 0.75)
  const chatBodies = []
  const balanceReads = []
  let catalogReads = 0
  let failPaidBalance = false
  let freeQuotaFails = true
  let freeCatalogFails = false
  let proCatalogFails = false
  let exhaustedPaidModel
  let lowBalanceFailure = false
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url)
    const token = String(init.headers?.Authorization ?? '')
    if (target.endsWith('/points/v1/balance')) {
      const isPaid = token.endsWith('pro-token')
      balanceReads.push({ method: init.method, isPaid })
      if (isPaid && failPaidBalance) return Response.json({}, { status: 503 })
      return Response.json({ code: 0, data: { available_points: isPaid ? 450 : 0, daily_points: isPaid ? 300 : 0 } })
    }
    if (target.includes('model_catalog')) {
      catalogReads++
      if (freeCatalogFails && token.endsWith('free-token')) return Response.json({}, { status: 503 })
      if (proCatalogFails && token.endsWith('pro-token')) return Response.json({}, { status: 503 })
      const payload = token.endsWith('free-token') ? freeCatalog : token.endsWith('pro-token') ? proCatalog : null
      if (payload === null) throw new Error(`unexpected catalog token: ${token}`)
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('chat/completions')) {
      chatBodies.push({ body: JSON.parse(init.body), token })
      const model = chatBodies.at(-1).body.model
      if (lowBalanceFailure) return new Response('', { status: 503 })
      if ((/^sn-c(?:-p)?$/.test(model) && (!token.endsWith('pro-token') || model !== 'sn-c-p')) || model === 'sn-d-p') {
        return Response.json({ error: { message: 'model not found' } }, { status: 404 })
      }
      if ((token.endsWith('free-token') && freeQuotaFails)
        || (token === 'Bearer pro-token' && model === exhaustedPaidModel)) {
        return new Response(JSON.stringify({ error: { code: '402', scope: 'account', message: '当前账号积分不足' } }),
          { status: 402, headers: { 'content-type': 'application/json' } })
      }
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    throw new Error(`unexpected fetch: ${target}`)
  }

  const cleanup = []
  const adapters = new Map()
  const credentials = new Map()
  const services = {
    profileContext: { home: scratch },
    credentials: {
      resolve: async ref => credentials.get(ref),
      describe: async () => undefined,
      set: async (ref, value) => { credentials.set(ref, { value }) },
      unset: async ref => credentials.delete(ref),
    },
    llm: {
      registerAdapter(ids, adapter) { for (const id of ids) adapters.set(id, adapter) },
      listProviders: () => [...adapters.keys()].map(id => ({ id })),
      listModels: async id => adapters.get(id).listModels(id),
    },
    connection: { fetch: { register() { throw new Error('native-only must not mount HTTP RPC') } } },
  }
  const ctx = {
    ...services,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get: key => services[key],
    provide(key, value) { this[key] = services[key] = value },
    effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanup.push(stop) },
    inject(deps, fn) { if (deps.every(d => services[d])) fn(this) },
    emit() {},
  }

  let unifiedFlag = true
  try {
    let rpc
    const { mountBackend, mergeUnifiedRaccoonCatalogs } = await import('../lib/backend.js')
    const quotaCalls = createQuotaCallAccounts(new Set(['raccoon', 'raccoon-pro']))
    const quotaAccountOrder = createQuotaAccountOrder({
      read: () => null, mode: () => 'sticky', lastAccount: quotaCalls.lastFor,
    })
    const pool = mountBackend(ctx, call => { rpc = call }, {
      catalogDir: scratch, isRaccoonUnifiedModels: () => unifiedFlag,
      quotaAccountOrder, noteQuotaAccount: quotaCalls.note,
      lowBalanceAccount: () => lowBalanceFailure,
    })
    for (const provider of ['raccoon', 'raccoon-pro']) await rpc('provider.setEnabled', { provider, enabled: true })

    // ---- 合并纯函数：免费优先、订阅去 -p 补差集、不覆盖同名 ----
    const merged = mergeUnifiedRaccoonCatalogs(
      [{ id: 'sn-a', name: 'A' }, { id: 'sn-b', name: 'B' }],
      [{ id: 'sn-a-p', name: 'A-p' }, { id: 'sn-c-p', name: 'C' }, { id: 'sn-d', name: 'D' }],
    )
    assert.deepEqual(merged.map(model => [model.id, model.name]), [
      ['sn-a', 'A'], ['sn-b', 'B'], ['sn-c', 'C'], ['sn-d', 'D'],
    ])

    credentials.set('REF_FREE', { value: JSON.stringify({ access_token: 'free-token', office_identity: 'org' }) })
    credentials.set('REF_PRO', { value: JSON.stringify({ access_token: 'pro-token', office_identity: 'org' }) })
    await pool.addAccount({ id: 'pro-acc', provider: 'raccoon', nickname: '订阅号', credentialRef: 'REF_PRO', enabled: true, refreshable: false, createdAt: 2, plan: 'pro' })

    const adapter = adapters.get('raccoon')
    const proAdapter = adapters.get('raccoon-pro')

    // 只读到订阅侧时不剪免费偏好，也不把表外模型擅自派给尚未读到目录的免费侧。
    assert.equal((await rpc('model.refresh', { provider: 'raccoon' })).value.source, 'remote')
    assert.equal((await adapter.options.nextAccount('sn-a', new Set())).accountId, 'pro-acc')
    await pool.setModelDisabled('raccoon', 'sn-b', true)
    await rpc('model.list', { provider: 'raccoon' })
    assert.equal(pool.listDisabledModels('raccoon')['sn-b'], true, '只有订阅侧结果，不能删掉免费独有模型偏好')
    await pool.setModelDisabled('raccoon', 'sn-b', false)
    await pool.addAccount({ id: 'free-acc', provider: 'raccoon', nickname: '免费号', credentialRef: 'REF_FREE', enabled: true, refreshable: false, createdAt: 1, plan: 'free' })
    freeCatalogFails = true
    assert.equal((await rpc('model.refresh', { provider: 'raccoon' })).value.source, 'remote')
    assert.equal((await adapter.options.nextAccount('sn-a', new Set())).accountId, 'pro-acc')
    freeCatalogFails = false

    await t.test('积分余额从共享账号池只读采集，保留真实 0 并隔离单账号失败', async () => {
      const lookup = async provider => {
        const response = await rpc('credits.balances', { provider })
        assert.equal(response.ok, true)
        return response.value.accounts
      }
      const rows = await lookup('raccoon')
      assert.deepEqual(Object.fromEntries(rows.map(row => [row.accountId, row.balance?.total])), { 'pro-acc': 450, 'free-acc': 0 })
      assert.equal(rows.find(row => row.accountId === 'pro-acc').balance.packages[0].remaining, 300)
      assert.deepEqual(balanceReads.map(read => read.isPaid).sort(), [false, true])
      assert.ok(balanceReads.every(read => read.method === 'GET'))
      assert.deepEqual(await lookup('raccoon-pro'), [])
      assert.equal(balanceReads.length, 2, '订阅模型面不会重复读取账号池')
      failPaidBalance = true
      const partial = await lookup('raccoon')
      assert.equal(partial.find(row => row.accountId === 'free-acc').balance.total, 0)
      const paid = partial.find(row => row.accountId === 'pro-acc')
      assert.equal(paid.balance, null)
      assert.equal(paid.error, '余额查询失败')
    })

    // ---- 统一模式：合并目录 + 订阅面隐藏 + 提供方名不带后缀 ----
    assert.equal(adapter.providerInfo('raccoon').name, 'Raccoon', '合并后不显示「体验版」后缀')
    const refresh = await rpc('model.refresh', { provider: 'raccoon' })
    assert.equal(refresh.value.source, 'remote')
    assert.deepEqual(adapter.listAllModels().map(model => model.id).sort(), ['sn-a', 'sn-b', 'sn-c', 'sn-d'])
    assert.deepEqual((await services.llm.listModels('raccoon')).map(model => model.id).sort(), ['sn-a', 'sn-b', 'sn-c', 'sn-d'])
    assert.deepEqual(await services.llm.listModels('raccoon-pro'), [], '统一模式下订阅面从选择器隐藏')
    await t.test('显示无账号渠道时，统一目录仍隐藏订阅分组并保留旧会话解析', async () => {
      const previous = process.env.DSH_HIDE_MODELS_WITHOUT_ACCOUNT
      process.env.DSH_HIDE_MODELS_WITHOUT_ACCOUNT = 'false'
      try {
        assert.deepEqual(await services.llm.listModels('raccoon-pro'), [])
        const call = await proAdapter.prepareCall('raccoon-pro', 'sn-a-p')
        assert.equal(call.model.id, 'sn-a-p')
      } finally {
        if (previous === undefined) delete process.env.DSH_HIDE_MODELS_WITHOUT_ACCOUNT
        else process.env.DSH_HIDE_MODELS_WITHOUT_ACCOUNT = previous
      }
    })
    // 订阅独有的模型可用统一 id 解析（出站时才翻译回 -p）。
    assert.equal((await adapter.resolveModel('raccoon', 'sn-c')).id, 'sn-c')
    for (const model of ['sn-c', 'sn-d']) {
      for await (const _chunk of adapter.stream({ model, messages: [{ role: 'user', content: 'hi' }] })) {}
    }
    assert.deepEqual(chatBodies.map(row => [row.body.model, row.token.endsWith('pro-token')]), [['sn-c-p', true], ['sn-d', false], ['sn-d', true]])
    assert.equal(await adapter.options.nextAccount('sn-c', new Set(['pro-acc'])), undefined)
    assert.equal(await adapter.options.nextAccount('sn-b', new Set(['free-acc'])), undefined)

    freeCatalogFails = true
    assert.equal((await rpc('model.refresh', { provider: 'raccoon' })).value.source, 'remote')
    assert.equal((await adapter.options.nextAccount('sn-a', new Set())).accountId, 'free-acc', '免费目录读失败不应改用订阅号')
    assert.equal((await adapter.options.nextAccount('sn-c', new Set())).accountId, 'pro-acc', '已知订阅独有模型沿用上次目录')
    freeCatalogFails = false

    await t.test('部分目录保留两侧证据：订阅原始 ID、免费缺席与免费独有；重建适配器后照旧', async () => {
      await pool.setModelDisabled('raccoon', 'sn-c', true)
      await pool.setModelDisabled('raccoon', 'sn-no-longer-offered', true)
      proCatalogFails = true
      try {
        assert.equal((await rpc('model.refresh', { provider: 'raccoon' })).value.source, 'remote')
        const { value } = await rpc('model.list', { provider: 'raccoon' })
        assert.deepEqual(value.models.map(model => model.id).sort(), ['sn-a', 'sn-b', 'sn-c', 'sn-d'])
        assert.equal(pool.listDisabledModels('raccoon')['sn-c'], true)
        assert.equal(pool.listDisabledModels('raccoon')['sn-no-longer-offered'], true)
        const checkRoutes = async candidate => {
          chatBodies.length = 0
          for (const model of ['sn-d', 'sn-c']) await Array.fromAsync(candidate.stream({ model, messages: [] }))
          assert.deepEqual(chatBodies.map(({ body, token }) => [body.model, token]), [['sn-d', 'Bearer pro-token'], ['sn-c-p', 'Bearer pro-token']])
          assert.equal(await candidate.options.nextAccount('sn-b', new Set(['free-acc'])), undefined)
          assert.equal(await candidate.options.nextAccount('sn-c', new Set(['pro-acc'])), undefined)
          chatBodies.length = 0
          await assert.rejects(Array.fromAsync(candidate.stream({ model: 'unknown-in-both', messages: [] })))
          assert.equal(chatBodies.length, 0, '未知型号不能靠猜测换套餐')
        }
        await checkRoutes(adapter)
        let restartedRpc
        mountBackend(ctx, call => { restartedRpc = call }, { catalogDir: scratch, isRaccoonUnifiedModels: () => true })
        const restarted = adapters.get('raccoon')
        const reads = catalogReads
        await checkRoutes(restarted)
        assert.equal(catalogReads, reads, '重建后从磁盘取证，不需联网补目录')
        await restartedRpc('model.refresh', { provider: 'raccoon' })
        await checkRoutes(restarted)
        adapters.set('raccoon', adapter); adapters.set('raccoon-pro', proAdapter)
      } finally { proCatalogFails = false }
      await rpc('model.refresh', { provider: 'raccoon' })
      await rpc('model.list', { provider: 'raccoon' })
      assert.equal(pool.listDisabledModels('raccoon')['sn-c'], true)
      assert.equal(pool.listDisabledModels('raccoon')['sn-no-longer-offered'], undefined, '两侧都确认后仍清理确已下架的模型')
      await pool.setModelDisabled('raccoon', 'sn-c', false)
    })

    // ---- 跨侧选号：免费优先；出站翻译按账号套餐 ----
    const outbound = adapter.options.outboundModelId
    assert.equal(typeof outbound, 'function')
    assert.equal(outbound('sn-a', 'free-acc'), 'sn-a')
    assert.equal(outbound('sn-a', 'pro-acc'), 'sn-a-p')
    assert.equal(outbound('sn-a', undefined), 'sn-a')
    assert.equal(proAdapter.options.outboundModelId, undefined, '订阅面不做出站翻译')
    assert.equal((await adapter.options.nextAccount('sn-a', new Set())).accountId, 'free-acc')
    assert.equal((await adapter.options.nextAccount('sn-a', new Set(['free-acc']))).accountId, 'pro-acc')
    assert.equal(await adapter.options.nextAccount('sn-a', new Set(['free-acc', 'pro-acc'])), undefined)

    await t.test('低余额未分类错误：零倍率不跨套餐，计费时可以有限轮换，两者都不锁死池', async () => {
      const row = freeCatalog.data.categories[0].models.find(m => m.name === 'sn-a')
      lowBalanceFailure = true
      try {
        for (const [model, multiplier, expected] of [['sn-c', 0, ['sn-c-p']], ['sn-a', 0, ['sn-a']], ['sn-a', 1, ['sn-a', 'sn-a-p']]]) {
          if (row.billing_effective_multiplier !== multiplier) {
            row.billing_multiplier = row.billing_effective_multiplier = multiplier
            await rpc('model.refresh', { provider: 'raccoon' })
          }
          chatBodies.length = 0
          await assert.rejects(Array.fromAsync(adapter.stream({ model, messages: [] })), { code: 'SERVER' })
          assert.deepEqual(chatBodies.map(row => row.body.model), expected, `${model} ×${multiplier}`)
          assert.equal(pool.findAccount('free-acc').modelRateLimits?.[model], undefined)
          assert.equal(pool.findAccount('pro-acc').modelRateLimits?.[`${model}-p`], undefined)
        }
      } finally {
        lowBalanceFailure = false
        row.billing_multiplier = row.billing_effective_multiplier = 0
        await rpc('model.refresh', { provider: 'raccoon' })
      }
    })

    // ---- 流式跨侧换号：免费号 402 → 限流键按统一 id → 换订阅号 → 出站 -p ----
    chatBodies.length = 0
    let chunks = 0
    for await (const _chunk of adapter.stream({ model: 'sn-a', messages: [{ role: 'user', content: 'hi' }] })) chunks++
    assert.ok(chunks > 0, '换号后拿到正文')
    assert.deepEqual(chatBodies.map(row => [row.body.model, row.token.endsWith('free-token') ? 'free' : 'pro']), [
      ['sn-a', 'free'], ['sn-a-p', 'pro'],
    ], '两笔请求的模型 id 按服务账号套餐翻译')
    const freeEntry = pool.listAccountsByProvider('raccoon').find(account => account.id === 'free-acc')
    assert.ok(Number.isFinite(freeEntry.modelRateLimits?.['sn-a']), '免费号的限流键是统一 id')
    assert.equal(freeEntry.modelRateLimits?.['sn-a-p'], undefined, '订阅侧键不得写进免费号')
    assert.equal((await adapter.options.nextAccount('sn-a', new Set())).accountId, 'pro-acc', '免费号受限后自动落到订阅号')

    // ---- 两侧都限流：报精确的限流原因，而不是误导性的「未登录」 ----
    await pool.updateModelRateLimit('pro-acc', 'sn-a-p', Date.now() + 60_000)
    await assert.rejects(adapter.options.resolveCredential('sn-a'), { code: 'QUOTA_EXCEEDED' })
    await pool.clearModelRateLimits('free-acc', ['sn-a'])
    await pool.clearModelRateLimits('pro-acc', ['sn-a-p'])

    await t.test('统一模型的全受限必须覆盖所有授权套餐，不能拿默认 ref 越过缺凭据候选', async () => {
      const now = Date.now(), reset = now + 60_000
      const free = pool.credentialLeaseForAccount('free-acc', 'REF_FREE')
      const paid = pool.credentialLeaseForAccount('pro-acc', 'REF_PRO')
      const saved = credentials.get('REF_PRO')
      await pool.updateAccountRateLimit(free, reset)
      credentials.delete('REF_PRO'); credentials.set('RACCOON_ACCESS_TOKEN', { value: JSON.stringify({ access_token: 'legacy-fixture' }) })
      try {
        await assert.rejects(adapter.options.resolveCredential('sn-a'), { code: 'MISSING_CREDENTIAL' })
        credentials.set('REF_PRO', saved)
        await pool.updateAccountRateLimit(paid, reset)
        // sn-d 的订阅原始 ID 没有 -p。它受真正的全号标记影响。
        await assert.rejects(adapter.options.resolveCredential('sn-d'), { code: 'QUOTA_EXCEEDED' })
        await assert.rejects(adapter.options.resolveCredential('sn-a'), { code: 'QUOTA_EXCEEDED' })
        await pool.clearModelRateLimits('pro-acc'); await pool.updateModelRateLimit('pro-acc', 'sn-d', reset)
        await assert.rejects(adapter.options.resolveCredential('sn-d'), { code: 'QUOTA_EXCEEDED' })
        assert.equal((await adapter.options.nextAccount('sn-a', new Set()))?.accountId, 'pro-acc')
      } finally {
        credentials.set('REF_PRO', saved); credentials.delete('RACCOON_ACCESS_TOKEN')
        await pool.clearModelRateLimits('free-acc'); await pool.clearModelRateLimits('pro-acc')
      }
    })

    // ---- 关闭开关：回到两侧独立 ----
    unifiedFlag = false
    assert.equal(adapter.providerInfo('raccoon').name, 'Raccoon 体验版', '关闭合并后恢复「Raccoon 体验版」')
    const proRefresh = await rpc('model.refresh', { provider: 'raccoon-pro' })
    assert.equal(proRefresh.value.source, 'remote')
    assert.deepEqual((await services.llm.listModels('raccoon-pro')).map(model => model.id).sort(), ['sn-a-p', 'sn-c-p', 'sn-d'])
    assert.equal(await adapter.options.nextAccount('sn-a', new Set(['free-acc'])), undefined, '关闭后免费侧不再跨侧选号')
    await rpc('model.refresh', { provider: 'raccoon' })
    assert.deepEqual(adapter.listAllModels().map(model => model.id), ['sn-a', 'sn-b', 'sn-d'])
    unifiedFlag = true
    assert.deepEqual(adapter.listAllModels().map(model => model.id).sort(), ['sn-a', 'sn-b', 'sn-c', 'sn-d'], '独立模式不覆盖统一目录缓存')
    assert.equal((await adapter.options.nextAccount('sn-d', new Set())).accountId, 'free-acc')

    await t.test('隐藏的订阅目录没有刷新，沿用上次结果且不剪模型偏好', async () => {
      const reads = catalogReads
      await pool.setModelDisabled('raccoon-pro', 'sn-outside-previous-catalog-p', true)
      const { value } = await rpc('model.refresh', { provider: 'raccoon-pro' })
      assert.equal(value.source, 'cached')
      const list = await rpc('model.list', { provider: 'raccoon-pro' })
      assert.equal(list.value.source, 'cached')
      assert.deepEqual(list.value.models.map(model => model.id).sort(), ['sn-a-p', 'sn-c-p', 'sn-d'])
      assert.equal(pool.listDisabledModels('raccoon-pro')['sn-outside-previous-catalog-p'], true)
      assert.equal(catalogReads, reads)
    })

    credentials.set('REF_PRO_SPARE', { value: JSON.stringify({ access_token: 'spare-pro-token', office_identity: 'org' }) })
    await pool.addAccount({ id: 'pro-spare', provider: 'raccoon', nickname: '备用订阅号', credentialRef: 'REF_PRO_SPARE', enabled: true, refreshable: false, createdAt: 3, plan: 'pro' })
    const invoke = async (provider, model) => {
      const options = { provider, model, sessionId: 'quota-test', messages: [{ role: 'user', content: 'hi' }] }
      const call = await adapters.get(provider).prepareCall(provider, model)
      chatBodies.length = 0
      for await (const _chunk of quotaCalls.track(options, () => call.stream(options))) {}
      return chatBodies.map(row => [row.body.model, row.token])
    }

    await t.test('统一模式按会话模型保持订阅账号粘滞，出站与限流用订阅模型 ID', async () => {
      exhaustedPaidModel = 'sn-c-p'
      assert.deepEqual(await invoke('raccoon', 'sn-c'), [
        ['sn-c-p', 'Bearer pro-token'], ['sn-c-p', 'Bearer spare-pro-token'],
      ])
      assert.equal(quotaCalls.lastFor('raccoon', 'sn-c'), 'pro-spare')
      assert.ok((pool.findAccount('pro-acc').modelRateLimits?.['sn-c-p'] ?? 0) > Date.now())
      assert.equal(pool.findAccount('pro-acc').modelRateLimits?.['sn-c'], undefined)
      await pool.clearModelRateLimits('pro-acc', ['sn-c-p'])
      exhaustedPaidModel = undefined
      assert.deepEqual(await invoke('raccoon', 'sn-c'), [['sn-c-p', 'Bearer spare-pro-token']])
    })

    await t.test('独立订阅面首次额度耗尽即标记正确账号，后续请求沿用备用账号', async () => {
      unifiedFlag = false
      exhaustedPaidModel = 'sn-a-p'
      assert.deepEqual(await invoke('raccoon-pro', 'sn-a-p'), [
        ['sn-a-p', 'Bearer pro-token'], ['sn-a-p', 'Bearer spare-pro-token'],
      ])
      assert.ok((pool.findAccount('pro-acc').modelRateLimits?.['sn-a-p'] ?? 0) > Date.now())
      assert.equal(quotaCalls.lastFor('raccoon-pro', 'sn-a-p'), 'pro-spare')
      await pool.clearModelRateLimits('pro-acc', ['sn-a-p'])
      exhaustedPaidModel = undefined
      assert.deepEqual(await invoke('raccoon-pro', 'sn-a-p'), [['sn-a-p', 'Bearer spare-pro-token']])
    })
  } finally {
    unifiedFlag = false
    for (const stop of cleanup.reverse()) await stop()
    globalThis.fetch = originalFetch
    if (originalHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = originalHome
    if (stateDir === undefined) delete process.env.DSH_CHANNEL_PACK_STATE_DIR
    else process.env.DSH_CHANNEL_PACK_STATE_DIR = stateDir
    fs.rmSync(scratch, { recursive: true, force: true })
    hooks.deregister()
  }
})
