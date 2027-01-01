import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const kernel = path.join(root, 'test/kernel.mjs')
const bundled = await build({
  stdin: {
    contents: `
      export { QoderAdapter, buildQoderHistory, qoderRateBadge } from './vendor/channel-pack/src/qoder-adapter.ts'
      export { parseQoderModelCatalog, parseQoderModelList, isQoderFreeView, toQoderModelRow } from './vendor/channel-pack/src/qoder-model-list.ts'
      export { parseQoderCreditBalance } from './vendor/channel-pack/src/qoder-credits.ts'
      export { buildQoderInferPayload } from './vendor/channel-pack/src/qoder-request.ts'
      export { QODER_CN } from './vendor/channel-pack/src/qoder-product.ts'
      export { isBillingBusinessCode, isPaidConfirmationBusinessCode, isPaidConfirmationError, looksLikeBillingError } from './vendor/channel-pack/src/model-queue.ts'
      export { parseRateLimitError } from './vendor/channel-pack/src/rate-limit.ts'
      export { QoderAuth } from './vendor/channel-pack/src/qoder-auth.ts'
    `,
    resolveDir: root,
    sourcefile: 'qoder-fix-pack-entry.ts',
    loader: 'ts',
  },
  alias: {
    '@deepseek-ai/cordis': kernel,
    '@deepseek-ai/dsh-credentials': kernel,
    '@deepseek-ai/dsh-llm': kernel,
    '@deepseek-ai/schemastery': kernel,
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
})
const {
  QoderAdapter, buildQoderHistory, qoderRateBadge,
  parseQoderModelCatalog, parseQoderModelList, isQoderFreeView, toQoderModelRow,
  parseQoderCreditBalance, buildQoderInferPayload, QODER_CN,
  isBillingBusinessCode, isPaidConfirmationBusinessCode, isPaidConfirmationError, looksLikeBillingError,
  parseRateLimitError, QoderAuth,
} = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)

const model = (key, enable, price_factor) => ({ key, enable, price_factor, display_name: key })

test('Qoder 免费视图识别与完整目录过滤分离', () => {
  const rows = [model('free', true, 0), model('paid', false, 0.5), model('auto', false, 0.3)]
  assert.equal(isQoderFreeView(rows), true)
  assert.equal(isQoderFreeView([...rows, model('paid-on', true, 0.5)]), false)
  assert.equal(isQoderFreeView([model('free', true, 0)]), false)
  assert.equal(isQoderFreeView([model('free', false, 0), model('paid', false, 0.5)]), false)
  const catalog = parseQoderModelCatalog({ assistant: rows })
  assert.equal(catalog.freeView, true)
  assert.deepEqual(catalog.models.map(row => row.id), ['free'])
  assert.deepEqual(parseQoderModelList({ assistant: rows }).map(row => row.id), ['free'])
})

test('Qoder 免费视图不覆盖完整缓存、不置 authoritative、不剪付费模型', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-fix-pack-'))
  const file = path.join(dir, 'catalog.json')
  try {
    const full = { assistant: [model('free', true, 0), model('paid', true, 0.5)] }
    const freeView = { assistant: [model('free', true, 0), model('paid', false, 0.5)] }
    const responses = [full, freeView]
    const adapter = new QoderAdapter({ product: QODER_CN, cliCatalogFile: file,
      resolveCredential: async () => ({ uid: 'u', access_token: 'a', security_oauth_token: 's' }),
      fetchImpl: async () => Response.json(responses.shift()),
    })
    assert.equal((await adapter.refreshRemoteModels()).count, 2)
    assert.equal(adapter.isRemoteCatalog(), true)
    assert.equal((await adapter.refreshRemoteModels()).source, 'cached')
    assert.equal(adapter.isRemoteCatalog(), false)
    assert.equal(adapter.catalogStatus().issue, 'partial-free-view')
    assert.deepEqual(adapter.listAllModels().map(row => row.id), ['free', 'paid'])
    const restored = new QoderAdapter({ product: QODER_CN, cliCatalogFile: file })
    assert.deepEqual(restored.listAllModels().map(row => row.id), ['free', 'paid'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Qoder 目录解析 max_output_tokens/maxOutputTokens 输出上限', () => {
  assert.equal(toQoderModelRow({ key: 'a', max_output_tokens: '32768' }).maxTokens, 32768)
  assert.equal(toQoderModelRow({ key: 'b', maxOutputTokens: 65536 }).maxTokens, 65536)
  assert.equal(toQoderModelRow({ key: 'c', max_output_tokens: 0 }).maxTokens, undefined)
  assert.equal(QODER_CN.fallbackModels.find(row => row.id === 'dmodel').contextWindow, 1_000_000)
  assert.equal(QODER_CN.fallbackModels.find(row => row.id === 'dfmodel').contextWindow, 1_000_000)
})

test('Qoder 实时目录解析过滤已下线的 kmodel（Kimi-K2.8-Preview）', () => {
  const rows = [model('qmodel_latest', true, 0.4), model('kmodel', true, 0.8)]
  assert.deepEqual(parseQoderModelList({ assistant: rows }).map(row => row.id), ['qmodel_latest'])
  assert.equal(parseQoderModelList({ assistant: [model('kmodel', true, 0.8)] }), null, '只含已下线条目不算有效目录')
  assert.equal(QODER_CN.fallbackModels.some(row => row.id === 'kmodel'), false)
})

test('Qoder 额度：cap/snake_case/组织包计入通用余额，专用包与过期包排除', () => {
  const future = new Date(Date.now() + 86_400_000).toISOString()
  const past = new Date(Date.now() - 86_400_000).toISOString()
  const balance = parseQoderCreditBalance({ displayMode: 'qoder', expires_at: future, qoderUsage: {
    user_quota: { cap: 100, used: 20, unit: 'credits' },
    add_on_quota: { total: 50, remaining: 40, unit: 'credits' },
    org_resource_package: { total: 30, used: 0, unit: 'credits' },
    dedicated_resource_packages: [
      { name: '模型包', total: 500, remaining: 500, expiresAt: future, models: ['m1', 'm2'] },
      { name: '过期包', total: 20, remaining: 20, expires_at: past },
    ],
  } })
  assert.equal(balance.total, 150)
  assert.equal(balance.expiredTotal, 20)
  assert.deepEqual(balance.packages.map(pkg => pkg.name), ['套餐额度', '资源包', '组织共享包', '模型包（仅 m1、m2）', '过期包'])
  assert.equal(balance.packages[0].deductionEndTime, Date.parse(future))
  assert.equal(balance.packages[3].active, true)
  assert.equal(balance.packages[4].active, false)
})

test('Qoder 额度：顶层订阅到期后套餐余额不计入 total', () => {
  const balance = parseQoderCreditBalance({ displayMode: 'qoder', expiresAt: new Date(Date.now() - 1000).toISOString(),
    qoderUsage: { userQuota: { total: 100, remaining: 80 }, addOnQuota: { total: 10, remaining: 10 } } })
  assert.equal(balance.total, 10)
  assert.equal(balance.expiredTotal, 80)
  assert.equal(balance.packages[0].active, false)
})

test('Qoder 额度：qoderUsage 顶层毫秒到期与专用包显示标签均可解析', () => {
  const future = Date.now() + 86_400_000
  const balance = parseQoderCreditBalance({ displayMode: 'qoder', qoderUsage: {
    expiresAt: future,
    userQuota: { cap: 100, remaining: 80 },
    dedicatedResourcePackages: [{ name: 'internal-id', total: 10, remaining: 10, expiresAt: future,
      displayLabels: [{ dimension: 'description', valueI18n: { 'zh-CN': '仅 Sonus 模型可用' } }] }],
  } })
  assert.equal(balance.packages[0].deductionEndTime, future)
  assert.equal(balance.packages[0].used, 20)
  assert.equal(balance.packages[1].name, 'internal-id（仅 Sonus 模型可用）')
})

test('Qoder 错误码：额度/付费确认/文案分类与普通频控分离', () => {
  for (const code of ['110', 112, '113', '114', '115', '116', '117', '118', '119', '122', '145', '146']) {
    assert.equal(isBillingBusinessCode(code), true, String(code))
  }
  assert.equal(isBillingBusinessCode(429), false)
  assert.equal(isPaidConfirmationBusinessCode(145), true)
  assert.equal(isPaidConfirmationBusinessCode(146), true)
  assert.equal(isPaidConfirmationBusinessCode(110), false)
  assert.equal(isPaidConfirmationError('qoder: refused (145/model_error)'), true)
  assert.equal(looksLikeBillingError('Daily allowance exhausted. Confirm to continue.'), true)
  assert.equal(looksLikeBillingError('user quota exhausted'), true)
  assert.equal(looksLikeBillingError('ordinary server error'), false)
})

test('Qoder 限流：message/details 与 Retry-After 都能给出重置时刻', () => {
  const now = Date.now()
  const fromMessage = parseRateLimitError(JSON.stringify({ message: { details: '将在 2026-12-25 10:00:00 UTC+08:00 重置' } }), 'm', 429)
  assert.equal(fromMessage.resetTimeMs, Date.parse('2026-12-25T10:00:00+08:00'))
  const fromHeader = parseRateLimitError(JSON.stringify({ message: 'too many requests' }), 'm', 429,
    { get: name => name.toLowerCase() === 'retry-after' ? '120' : null })
  assert.ok(fromHeader.resetTimeMs >= now + 119_000 && fromHeader.resetTimeMs <= Date.now() + 120_000)
})

test('Qoder is_vl 默认 false，只有模型声明支持图片才为 true', () => {
  assert.equal(buildQoderInferPayload({ modelKey: 'm', userText: 'x' }).model_config.is_vl, false)
  assert.equal(buildQoderInferPayload({ modelKey: 'm', userText: 'x', isVl: true }).model_config.is_vl, true)
})

test('Qoder 历史 assistant 回传 reasoning_content，工具调用思考也保留', () => {
  const history = buildQoderHistory([
    { role: 'assistant', content: 'answer', reasoning_content: 'thought' },
    { role: 'assistant', content: null, reasoning_content: 'tool thought', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    { role: 'assistant', content: 'no thought' },
  ])
  assert.deepEqual(history.map(row => row.reasoning_content), ['thought', 'tool thought', undefined])
  assert.equal(history[1].tool_calls[0].id, 'c1')
})

test('Qoder 活跃促销的原价优先于目录中的 0 倍率，不误报免费', () => {
  const parsed = toQoderModelRow({ key: 'm', display_name: 'M', price_factor: 0, promotion: {
    active: true, before_promotion_price_factor: 0.5, discount_factor: 0.4, window_start: '00:00', window_end: '23:59',
  } })
  assert.equal(parsed.priceFactor, 0)
  assert.equal(parsed.promotion.beforePromotionPriceFactor, 0.5)
  const badge = qoderRateBadge(parsed, new Date('2026-12-25T04:00:00Z'))
  assert.deepEqual(badge, { text: { en: 'x0.20', zh: 'x0.20' }, tone: 'info' })
})

test('Qoder HTTP 429 携带额度码时先按额度拒绝，不按普通频控', async () => {
  let sends = 0
  const adapter = new QoderAdapter({ product: { id: 'qodercn', fallbackModels: [], clientMetadata: {} },
    resolveCredential: async () => ({ uid: 'u', access_token: 'a', machine_id: 'm' }),
    createEncryptedInfer: async () => ({ prepareInfer: () => ({ url: 'https://fixture.invalid', headers: {}, body: 'body' }), dispose() {} }),
    fetchImpl: async () => { sends++; return Response.json({ code: 112, message: 'quota exhausted' }, { status: 429 }) },
  })
  await assert.rejects(async () => { for await (const _ of adapter.stream({ model: 'm', messages: [] })) {} }, { code: 'QUOTA_EXCEEDED' })
  assert.equal(sends, 1)
})

test('Qoder HTTP 145/146 最终拒绝且不自动发送付费确认头', async () => {
  for (const code of [145, 146]) {
    const sends = []
    const adapter = new QoderAdapter({ product: { id: 'qodercn', fallbackModels: [], clientMetadata: {} },
      resolveCredential: async () => ({ uid: 'u', access_token: 'a', machine_id: 'm' }),
      createEncryptedInfer: async () => ({ prepareInfer: () => ({ url: 'https://fixture.invalid', headers: {}, body: 'body' }), dispose() {} }),
      fetchImpl: async (_url, init) => { sends.push(init); return Response.json({ code, message: 'free usage limit reached' }, { status: 403 }) },
    })
    await assert.rejects(async () => { for await (const _ of adapter.stream({ model: 'm', messages: [] })) {} }, { code: 'QUOTA_EXCEEDED' })
    assert.equal(sends.length, 1)
    assert.equal(new Headers(sends[0].headers).has('Cosy-Paid-Confirmed'), false)
  }
})

function authContext(values) {
  return { provide() {}, logger: { warn() {} }, credentials: {
    resolve: async ref => values.get(ref),
    set: async (ref, value) => { values.set(ref, { value }) },
    unset: async ref => { values.delete(ref) },
    describe: async () => ({ configured: false }),
  } }
}

test('Qoder 同账号续期 single-flight，锁内只读一次最新凭据', async () => {
  const values = new Map([['QODER_ACCOUNT_A', { value: JSON.stringify({ access_token: 'old', refresh_token: 'r', machine_id: 'm' }) }]])
  let release
  const gate = new Promise(resolve => { release = resolve })
  let calls = 0
  const auth = new QoderAuth(authContext(values), { product: QODER_CN, fetcher: async () => {
    calls++; await gate; return Response.json({ access_token: 'new', refresh_token: 'r2' })
  } })
  const first = auth.refreshAccountCredential('QODER_ACCOUNT_A', undefined, 'account-a')
  const second = auth.refreshAccountCredential('QODER_ACCOUNT_A', undefined, 'account-a')
  release()
  assert.equal((await first).access_token, 'new')
  assert.equal((await second).access_token, 'new')
  assert.equal(calls, 1)
  assert.equal(JSON.parse(values.get('QODER_ACCOUNT_A').value).access_token, 'new')
})

test('Qoder 续期被旧票拒绝时采纳其他请求已保存的新票', async () => {
  const values = new Map([['QODER_ACCOUNT_A', { value: JSON.stringify({ access_token: 'old', refresh_token: 'r', machine_id: 'm' }) }]])
  let release
  const gate = new Promise(resolve => { release = resolve })
  const auth = new QoderAuth(authContext(values), { product: QODER_CN, fetcher: async () => {
    await gate; return Response.json({ code: 401 }, { status: 401 })
  } })
  const pending = auth.refreshAccountCredential('QODER_ACCOUNT_A', undefined, 'account-a')
  values.set('QODER_ACCOUNT_A', { value: JSON.stringify({ access_token: 'new', refresh_token: 'r2', machine_id: 'm' }) })
  release()
  assert.equal((await pending).access_token, 'new')
})
