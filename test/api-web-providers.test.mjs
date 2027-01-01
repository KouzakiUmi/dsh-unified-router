import test from 'node:test'
import assert from 'node:assert/strict'
import {
  STEPFUN_MCP_ENDPOINT,
  STEPFUN_SEARCH_MAX_RESULTS,
  buildStepFunFetchArgs,
  createStepFunFetchProvider,
  createStepFunWebProvider,
  parseStepFunMcpFetch,
  parseStepFunSearch,
} from '../lib/web-providers/stepfun.js'
import {
  QIANFAN_SEARCH_MAX_RESULTS,
  createQianfanFetchProvider,
  createQianfanSearchProvider,
  createQianfanWebProviders,
  parseQianfanFetch,
  parseQianfanSearch,
  publicQianfanWebUrl,
} from '../lib/web-providers/qianfan.js'
import { API_WEB_PROVIDER_SPECS, createApiWebProviderEntries } from '../lib/web-providers/index.js'
import { channelSpec } from '../lib/channel-specs.js'
import { APIKEY_PROVIDERS } from '../lib/apikey-providers.js'
import { normalizeSearchSources, postWebJson, readWebJson } from '../lib/web-provider-utils.js'

const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'content-type': 'application/json' },
})

function pendingResponse(signal) {
  return new Response(new ReadableStream({
    start(controller) {
      signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true })
    },
  }))
}

test('网页响应读取：父信号以普通 Error 取消时归类为 WEB_ABORTED', async () => {
  const controller = new AbortController()
  const pending = readWebJson(pendingResponse(controller.signal), 1024, controller.signal)
  controller.abort(new Error('cancelled'))
  await assert.rejects(pending, error => error.code === 'WEB_ABORTED' && /取消/.test(error.message))
})

test('网页响应读取：内部 timeout 触发时归类为 WEB_TIMEOUT', async () => {
  await assert.rejects(postWebJson({
    endpoint: 'https://example.com/search', timeoutMs: 5,
    fetchImpl: async (_url, init) => pendingResponse(init.signal),
  }), error => error.code === 'WEB_TIMEOUT' && /超时/.test(error.message))
})

test('网页响应读取：无 signal 的普通读取错误保持安全格式错误', async () => {
  const response = new Response(new ReadableStream({ start(controller) { controller.error(new Error('private detail')) } }))
  await assert.rejects(readWebJson(response), error => {
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.match(error.message, /格式异常/)
    assert.doesNotMatch(error.message, /private detail/)
    return true
  })
})

test('网页等待响应头：内部 timeout 与父信号普通取消分别归类', async t => {
  const pendingHeaders = (signal, entered) => new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    entered?.resolve()
  })
  await t.test('internal timeout', async () => {
    await assert.rejects(postWebJson({
      endpoint: 'https://example.com/search', timeoutMs: 5,
      fetchImpl: async (_url, init) => pendingHeaders(init.signal),
    }), error => error.code === 'WEB_TIMEOUT' && /超时/.test(error.message))
  })
  await t.test('parent abort', async () => {
    const controller = new AbortController(), entered = Promise.withResolvers()
    const pending = postWebJson({
      endpoint: 'https://example.com/search', signal: controller.signal,
      fetchImpl: async (_url, init) => pendingHeaders(init.signal, entered),
    })
    await entered.promise
    controller.abort(new Error('cancelled'))
    await assert.rejects(pending, error => error.code === 'WEB_ABORTED' && /取消/.test(error.message))
  })
})

test('StepFun 搜索：官方端点、Bearer、请求体与结果归一', async () => {
  const calls = []
  const provider = createStepFunWebProvider({
    channelId: 'stepfun-api',
    credentialRef: 'UNIFIED_ROUTER_STEPFUN_STANDARD_API_KEY',
    resolveKey: async ref => { assert.equal(ref, 'UNIFIED_ROUTER_STEPFUN_STANDARD_API_KEY'); return 'secret' },
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return jsonResponse({ results: [
        { url: 'https://a.example', title: 'A', snippet: 'short', content: 'full', time: '2026-12-30' },
        { url: 'https://a.example', title: 'duplicate', snippet: 'ignored' },
        { url: 'https://b.example', title: 'B', content: 'fallback' },
      ] })
    },
  })
  assert.equal(provider.id, 'unified-router-stepfun-api-search')
  assert.equal(await provider.ready(), true)
  const result = await provider.search({ query: '  hello  ', maxResults: 2 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.stepfun.com/v1/search')
  assert.equal(calls[0].init.headers.authorization, 'Bearer secret')
  assert.deepEqual(JSON.parse(calls[0].init.body), { query: 'hello', n: 2 })
  assert.deepEqual(result, { sources: [
    { url: 'https://a.example', title: 'A', snippet: 'short', publishedAt: '2026-12-30' },
    { url: 'https://b.example', title: 'B', snippet: 'fallback' },
  ], truncated: false })
})

test('StepFun 搜索：默认条数、category、上限与非法输入', async () => {
  const bodies = []
  const provider = createStepFunWebProvider({
    apiKey: 'secret',
    fetchImpl: async (_url, init) => { bodies.push(JSON.parse(init.body)); return jsonResponse({ results: [] }) },
  })
  await provider.search({ query: 'hello', category: 'research' })
  await provider.search({ query: 'hello', maxResults: 999 })
  assert.deepEqual(bodies, [
    { query: 'hello', n: 10, category: 'research' },
    { query: 'hello', n: STEPFUN_SEARCH_MAX_RESULTS },
  ])
  await assert.rejects(provider.search({ query: ' ' }), /搜索词不能为空/)
  await assert.rejects(provider.search({ query: 'x'.repeat(1001) }), /搜索词过长/)
  await assert.rejects(provider.search({ query: 'hello', category: 'other' }), /搜索场景无效/)
})

test('StepFun 搜索：关闭、缺 Key、HTTP 错误与取消均安全失败', async () => {
  const disabled = createStepFunWebProvider({ isEnabled: () => false, resolveKey: () => 'secret' })
  assert.equal(await disabled.ready(), false)
  assert.equal(disabled.available(), false, '关闭的提供方不参与宿主自动选择')
  await assert.rejects(disabled.search({ query: 'hello' }), /未启用/)
  const missing = createStepFunWebProvider({ resolveKey: () => '' })
  assert.equal(await missing.ready(), false)
  await assert.rejects(missing.search({ query: 'hello' }), /未配置/)
  for (const [status, pattern] of [[401, /API Key/], [429, /频繁/], [503, /暂时不可用/]]) {
    const provider = createStepFunWebProvider({ apiKey: 'secret', fetchImpl: async () => jsonResponse({ error: 'private detail' }, status) })
    await assert.rejects(provider.search({ query: 'hello' }), pattern)
  }
  const controller = new AbortController()
  controller.abort()
  const cancelled = createStepFunWebProvider({ apiKey: 'secret', fetchImpl: async () => { throw new Error('must not fetch') } })
  await assert.rejects(cancelled.search({ query: 'hello' }, controller.signal), /取消/)
})

test('StepFun 搜索：异步解析 Key 期间关闭开关则不出站', async () => {
  let enabled = true, fetched = 0
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const provider = createStepFunWebProvider({
    apiKey: 'unused',
    isEnabled: () => enabled,
    resolveKey: async () => { entered.resolve(); await release.promise; return 'secret' },
    fetchImpl: async () => { fetched++; return jsonResponse({ results: [] }) },
  })
  const request = provider.search({ query: 'hello' })
  await entered.promise
  enabled = false
  release.resolve()
  await assert.rejects(request, error => error.code === 'WEB_DISABLED' && /未启用/.test(error.message))
  assert.equal(fetched, 0)
})

test('StepFun 解析：错误响应与空结果', () => {
  assert.deepEqual(parseStepFunSearch({ results: [] }, 5), [])
  assert.throws(() => parseStepFunSearch({ error: { message: 'secret' } }), /拒绝/)
})

test('搜索来源裁剪：仅额外唯一 URL 标记 truncated，字段截断与重复不标记', () => {
  const items = [
    { url: 'https://a.example' },
    { url: 'https://a.example', title: 'duplicate' },
    { url: 'https://b.example' },
    { url: 'https://c.example' },
  ]
  const stats = {}
  assert.deepEqual(normalizeSearchSources(items, 2, stats), [
    { url: 'https://a.example' }, { url: 'https://b.example' },
  ])
  assert.equal(stats.truncated, true)
  assert.deepEqual(normalizeSearchSources(items.slice(0, 3), 2, stats), [
    { url: 'https://a.example' }, { url: 'https://b.example' },
  ])
  assert.equal(stats.truncated, false, '复用 stats 时重置旧标记')
  assert.deepEqual(normalizeSearchSources(items.slice(0, 2), 2, stats), [{ url: 'https://a.example' }])
  assert.equal(stats.truncated, false)
  assert.deepEqual(normalizeSearchSources([
    { url: 'https://a.example', title: 't'.repeat(350), snippet: 's'.repeat(2100) },
  ], 1, stats), [{ url: 'https://a.example', title: 't'.repeat(300), snippet: 's'.repeat(2000) }])
  assert.equal(stats.truncated, false, '标题与摘要字段截断不是丢弃来源')
})

test('搜索来源裁剪：trim URL、跳过空白值并在确认首个额外来源后立即停止', () => {
  const stats = {}
  assert.deepEqual(normalizeSearchSources([
    { url: '   ' },
    { link: ' \t ' },
    {},
    { url: ' https://a.example ', title: 'A' },
    { link: ' https://link.example ' },
  ], 2, stats), [
    { url: 'https://a.example', title: 'A' },
    { url: 'https://link.example' },
  ])
  assert.equal(stats.truncated, false, '空白 URL 不占来源名额')

  const items = [
    { url: 'https://a.example' },
    { url: 'https://a.example', title: 'duplicate' },
    { url: '   ' },
    {},
    { url: ' https://b.example ' },
  ]
  Object.defineProperty(items, 5, { get() { throw new Error('确认截断后不得继续扫描') } })
  assert.deepEqual(normalizeSearchSources(items, 1, stats), [{ url: 'https://a.example' }])
  assert.equal(stats.truncated, true, '上限后的重复与无效 URL 不标记，首个额外唯一 URL 才标记')

  const withoutStats = [{ url: 'https://a.example' }]
  Object.defineProperty(withoutStats, 1, { get() { throw new Error('未传 stats 时达到上限应立即停止') } })
  assert.deepEqual(normalizeSearchSources(withoutStats, 1), [{ url: 'https://a.example' }])
})

test('StepFun 搜索：超过 maxResults 且存在额外唯一 URL 时返回真实 truncated', async () => {
  const provider = createStepFunWebProvider({
    apiKey: 'secret',
    fetchImpl: async () => jsonResponse({ results: [
      { url: 'https://a.example' },
      { url: 'https://a.example', title: 'duplicate' },
      { url: 'https://b.example' },
      { url: 'https://c.example' },
    ] }),
  })
  const result = await provider.search({ query: 'hello', maxResults: 2 })
  assert.equal(result.sources.length, 2)
  assert.deepEqual(result.sources.map(source => source.url), ['https://a.example', 'https://b.example'])
  assert.equal(result.truncated, true)
})

test('千帆搜索：官方端点、消息体、top_k 与 references 归一', async () => {
  const calls = []
  const provider = createQianfanSearchProvider({
    channelId: 'qianfan-api',
    credentialRef: 'UNIFIED_ROUTER_QIANFAN_STANDARD_API_KEY',
    resolveKey: async ref => { assert.equal(ref, 'UNIFIED_ROUTER_QIANFAN_STANDARD_API_KEY'); return 'secret' },
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return jsonResponse({ request_id: 'r', references: [
        { id: 1, url: 'https://a.example', title: 'A', content: 'body', date: '2026-12-30', type: 'web' },
        { id: 2, url: 'https://a.example', title: 'duplicate', content: 'ignored', type: 'web' },
        { id: 3, url: 'https://image.example', title: 'image', type: 'image' },
      ] })
    },
  })
  assert.equal(provider.id, 'unified-router-qianfan-api-search')
  assert.equal(await provider.ready(), true)
  const result = await provider.search({ query: ' hello ', maxResults: 3 })
  assert.equal(calls[0].url, 'https://qianfan.baidubce.com/v2/ai_search/web_search')
  assert.equal(calls[0].init.headers.authorization, 'Bearer secret')
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    messages: [{ role: 'user', content: 'hello' }],
    search_source: 'baidu_search_v2',
    resource_type_filter: [{ type: 'web', top_k: 3 }],
  })
  assert.deepEqual(result, { sources: [{ url: 'https://a.example', title: 'A', snippet: 'body', publishedAt: '2026-12-30' }], truncated: false })
})

test('千帆搜索：超过 maxResults 且存在额外唯一 URL 时返回真实 truncated', async () => {
  const provider = createQianfanSearchProvider({
    apiKey: 'secret',
    fetchImpl: async () => jsonResponse({ references: [
      { url: 'https://a.example', type: 'web' },
      { url: 'https://a.example', type: 'web' },
      { url: 'https://b.example', type: 'web' },
      { url: 'https://c.example', type: 'web' },
    ] }),
  })
  const result = await provider.search({ query: 'hello', maxResults: 2 })
  assert.equal(result.sources.length, 2)
  assert.deepEqual(result.sources.map(source => source.url), ['https://a.example', 'https://b.example'])
  assert.equal(result.truncated, true)
})

test('千帆搜索：默认条数、50 条上限与业务错误', async () => {
  const bodies = []
  const provider = createQianfanSearchProvider({
    apiKey: 'secret',
    fetchImpl: async (_url, init) => { bodies.push(JSON.parse(init.body)); return jsonResponse({ references: [] }) },
  })
  await provider.search({ query: 'hello' })
  await provider.search({ query: 'hello', maxResults: 999 })
  assert.equal(bodies[0].resource_type_filter[0].top_k, 10)
  assert.equal(bodies[1].resource_type_filter[0].top_k, QIANFAN_SEARCH_MAX_RESULTS)
  await assert.rejects(provider.search({ query: '' }), /搜索词不能为空/)
  assert.throws(() => parseQianfanSearch({ code: 400, message: 'private' }), /请求失败/)
})

test('千帆抓取：公网 URL 校验覆盖私网、凭据、片段与异常端口', () => {
  assert.equal(publicQianfanWebUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1')
  assert.equal(publicQianfanWebUrl('http://example.com'), 'http://example.com/')
  for (const value of [
    'http://127.0.0.1/', 'http://localhost/', 'http://10.1.2.3/', 'http://169.254.1.1/',
    'http://[::1]/', 'https://user:pass@example.com/', 'https://example.com/#x',
    'https://example.com:8443/', 'file:///etc/passwd', 'not a url',
  ]) assert.equal(publicQianfanWebUrl(value), '', value)
})

test('千帆抓取：官方端点、单 URL、markdown 与响应映射', async () => {
  const calls = []
  const provider = createQianfanFetchProvider({
    channelId: 'qianfan-api',
    apiKey: 'secret',
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return jsonResponse({ request_id: 'r', results: [{
        url: 'https://example.com/final', title: 'Example', content: '# Hello', published_date: '2026-12-30',
      }] })
    },
  })
  assert.equal(provider.id, 'unified-router-qianfan-api-fetch')
  assert.equal(await provider.ready(), true)
  const result = await provider.fetch({ url: 'https://example.com' })
  assert.equal(calls[0].url, 'https://qianfan.baidubce.com/v2/ai_search/web_fetch')
  assert.equal(calls[0].init.headers.authorization, 'Bearer secret')
  assert.deepEqual(JSON.parse(calls[0].init.body), { urls: ['https://example.com/'], content: { format: 'markdown' } })
  assert.deepEqual(result, {
    url: 'https://example.com/final', statusCode: 200,
    body: { kind: 'text', content: '# Hello' }, truncated: false,
  })
  await assert.rejects(provider.fetch({ url: 'http://127.0.0.1/' }), /公网/)
})

test('千帆抓取：results 对象、failed_results、空正文与格式错误', () => {
  assert.deepEqual(parseQianfanFetch({ results: { url: 'https://example.com', content: '# ok', status_code: 201 } }, 'https://example.com'),
    { url: 'https://example.com/', statusCode: 201, body: { kind: 'text', content: '# ok' }, truncated: false })
  assert.deepEqual(parseQianfanFetch({ results: { url: 'https://example.com', content: '', status_code: 404 } }, 'https://example.com'),
    { url: 'https://example.com/', statusCode: 404, body: { kind: 'text', content: '' }, truncated: false })
  assert.throws(() => parseQianfanFetch({ results: { url: 'https://example.com', content: '' } }, 'https://example.com'), /抓取失败/)
  assert.throws(() => parseQianfanFetch({ failed_results: { url: 'https://example.com', error: 'private' } }, 'https://example.com'), /抓取失败/)
  assert.throws(() => parseQianfanFetch({ results: [{}] }, 'https://example.com'), /格式异常/)
  assert.throws(() => parseQianfanFetch({ code: 500, message: 'private' }, 'https://example.com'), /请求失败/)
  assert.throws(() => parseQianfanFetch({ results: [{ url: 'http://127.0.0.1/secret', content: 'x' }] }, 'https://example.com'), /不允许的最终地址/)
})

test('千帆搜索与抓取：异步解析 Key 期间关闭开关则不出站', async t => {
  for (const capability of ['search', 'fetch']) await t.test(capability, async () => {
    let enabled = true, fetched = 0
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const options = {
      isEnabled: (_id, requested) => requested === capability && enabled,
      resolveKey: async () => { entered.resolve(); await release.promise; return 'secret' },
      fetchImpl: async () => { fetched++; return jsonResponse({}) },
    }
    const providers = createQianfanWebProviders(options)
    const request = capability === 'search'
      ? providers.search.search({ query: 'hello' }) : providers.fetch.fetch({ url: 'https://example.com' })
    await entered.promise
    enabled = false
    release.resolve()
    await assert.rejects(request, error => error.code === 'WEB_DISABLED' && /未启用/.test(error.message))
    assert.equal(fetched, 0)
  })
})

test('API 网页规格表与渠道规格、凭据引用保持一致', () => {
  for (const spec of API_WEB_PROVIDER_SPECS) {
    assert.equal(channelSpec(spec.channelId)?.capabilities?.web?.search, true, spec.channelId)
    assert.equal(channelSpec(spec.channelId)?.capabilities?.web?.fetch === true, spec.fetch === true, spec.channelId)
    assert.equal(APIKEY_PROVIDERS[spec.channelId]?.credentialRef, spec.credentialRef, spec.channelId)
  }
  const entries = createApiWebProviderEntries({ resolveKey: async () => null, isEnabled: () => true })
  assert.ok(entries.some(entry => entry.channelId === 'stepfun' && entry.capability === 'fetch'))
  assert.equal(entries.some(entry => entry.channelId === 'stepfun-api' && entry.capability === 'fetch'), false)
  const titles = entries.map(entry => entry.provider.title)
  assert.equal(new Set(titles).size, titles.length, '套餐与按量渠道的提供方标题必须可区分')
})

test('千帆 provider 组合、开关与 HTTP 错误映射', async () => {
  const providers = createQianfanWebProviders({ apiKey: 'secret', isEnabled: (_id, capability) => capability === 'search' })
  assert.equal(providers.search.available(), true)
  assert.equal(providers.fetch.available(), false, '未开启的能力不参与宿主自动选择')
  assert.equal(await providers.search.ready(), true)
  assert.equal(await providers.fetch.ready(), false)
  await assert.rejects(providers.fetch.fetch({ url: 'https://example.com' }), /未启用/)
  for (const [status, pattern] of [[403, /API Key/], [429, /频繁/], [502, /暂时不可用/]]) {
    const provider = createQianfanSearchProvider({ apiKey: 'secret', fetchImpl: async () => jsonResponse({ message: 'private' }, status) })
    await assert.rejects(provider.search({ query: 'hello' }), pattern)
  }
})

test('取消与超时错误不泄露上游信息', async () => {
  const controller = new AbortController()
  controller.abort()
  const provider = createQianfanSearchProvider({ apiKey: 'secret', fetchImpl: async () => { throw new Error('must not fetch') } })
  await assert.rejects(provider.search({ query: 'hello' }, controller.signal), /取消/)
  const timeout = createQianfanSearchProvider({
    apiKey: 'secret',
    timeoutMs: 5,
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    }),
  })
  await assert.rejects(timeout.search({ query: 'hello' }), /超时/)
})

test('响应大小上限与网络错误安全归一', async () => {
  const oversized = createStepFunWebProvider({
    apiKey: 'secret',
    maxBytes: 32,
    fetchImpl: async () => new Response(JSON.stringify({ results: [], padding: 'x'.repeat(100) }), {
      headers: { 'content-length': '1000' },
    }),
  })
  await assert.rejects(oversized.search({ query: 'hello' }), /大小上限/)
  const network = createQianfanSearchProvider({
    apiKey: 'secret',
    fetchImpl: async () => { throw new TypeError('socket secret detail') },
  })
  await assert.rejects(network.search({ query: 'hello' }), error => {
    assert.match(error.message, /暂时不可用/)
    assert.doesNotMatch(error.message, /secret detail/)
    return true
  })
})

test('Step Plan MCP 抓取参数构造：匹配单值、复数、必填与空 schema', () => {
  assert.deepEqual(buildStepFunFetchArgs({ inputSchema: { properties: { url: { type: 'string' } } } }, 'https://example.com'),
    { url: 'https://example.com' })
  assert.deepEqual(buildStepFunFetchArgs({ inputSchema: { properties: { URL: { type: 'string' } } } }, 'https://example.com'),
    { URL: 'https://example.com' })
  assert.deepEqual(buildStepFunFetchArgs({ inputSchema: { properties: { urls: { type: 'array' } } } }, 'https://example.com'),
    { urls: ['https://example.com'] })
  assert.deepEqual(buildStepFunFetchArgs({ inputSchema: { properties: { target: { type: 'string' } }, required: ['target'] } }, 'https://example.com'),
    { target: 'https://example.com' })
  assert.deepEqual(buildStepFunFetchArgs({}, 'https://example.com'), { url: 'https://example.com' })
})

test('Step Plan MCP 抓取解析：纯文本、JSON、HTML 回退、空正文、错误与最终地址校验', () => {
  assert.deepEqual(parseStepFunMcpFetch({ content: [{ type: 'text', text: '# Hello' }] }, 'https://example.com/'), {
    url: 'https://example.com/', statusCode: 200, body: { kind: 'text', content: '# Hello' }, truncated: false,
  })
  assert.deepEqual(parseStepFunMcpFetch({
    structuredContent: { url: 'https://example.com/final', status_code: 201, markdown: '# OK', truncated: true },
  }, 'https://example.com/'), {
    url: 'https://example.com/final', statusCode: 201, body: { kind: 'text', content: '# OK' }, truncated: true,
  })
  assert.deepEqual(parseStepFunMcpFetch({
    content: [{ type: 'text', text: JSON.stringify({ results: [{ url: 'https://example.com/a', html: '', rawHtml: '<p>ok</p>', statusCode: 200 }] }) }],
  }, 'https://example.com/a'), {
    url: 'https://example.com/a', statusCode: 200, body: { kind: 'html', content: '<p>ok</p>' }, truncated: false,
  })
  assert.deepEqual(parseStepFunMcpFetch({
    content: [{ type: 'text', text: JSON.stringify({ statusCode: 404, content: '' }) }],
  }, 'https://example.com/missing'), {
    url: 'https://example.com/missing', statusCode: 404, body: { kind: 'text', content: '' }, truncated: false,
  })
  assert.throws(() => parseStepFunMcpFetch({ isError: true, content: [{ type: 'text', text: 'secret' }] }, 'https://example.com'), /抓取失败/)
  assert.throws(() => parseStepFunMcpFetch({ content: [{ type: 'text', text: JSON.stringify({ statusCode: 200, content: '' }) }] }, 'https://example.com'), /抓取失败/)
  assert.throws(() => parseStepFunMcpFetch({ content: [{ type: 'text', text: JSON.stringify({ code: 500, content: 'x' }) }] }, 'https://example.com'), /请求失败/)
  assert.throws(() => parseStepFunMcpFetch({ content: [{ type: 'text', text: JSON.stringify({ failed_results: [{ url: 'https://example.com/' }], results: [{ url: 'https://example.com/', content: 'x' }] }) }] }, 'https://example.com/'), /抓取失败/)
  assert.throws(() => parseStepFunMcpFetch({ content: [{ type: 'text', text: JSON.stringify({ final_url: 'http://127.0.0.1/secret', content: 'x' }) }] }, 'https://example.com/'), /不允许的最终地址/)
})

test('Step Plan MCP 抓取：SSE 有状态会话与 JSON 无状态会话完整链路', async t => {
  await t.test('SSE + mcp-session-id + urls schema', async () => {
    const requests = []
    const provider = createStepFunFetchProvider({
      channelId: 'stepfun',
      channelTitle: 'Step Plan',
      apiKey: 'step-key',
      fetchImpl: async (url, init) => {
        assert.equal(url, STEPFUN_MCP_ENDPOINT)
        assert.equal(init.headers.authorization, 'Bearer step-key')
        const body = JSON.parse(init.body)
        requests.push({ method: body.method, sessionId: init.headers['mcp-session-id'], params: body.params })
        if (body.method === 'initialize') {
          return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } })}\n\n`, {
            headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' },
          })
        }
        if (body.method === 'notifications/initialized') return new Response('', { status: 202 })
        if (body.method === 'tools/list') {
          return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'web_fetch', inputSchema: { properties: { urls: { type: 'array' } } } }] } })}\n\n`, {
            headers: { 'content-type': 'text/event-stream' },
          })
        }
        assert.deepEqual(body.params.arguments, { urls: ['https://example.com/page'] })
        return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: '# Step Page' }] } })}\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    })
    assert.equal(provider.id, 'unified-router-stepfun-fetch')
    assert.equal(await provider.ready(), true)
    assert.deepEqual(await provider.fetch({ url: 'https://example.com/page' }), {
      url: 'https://example.com/page', statusCode: 200, body: { kind: 'text', content: '# Step Page' }, truncated: false,
    })
    assert.deepEqual(requests.map(item => [item.method, item.sessionId ?? null]), [
      ['initialize', null],
      ['notifications/initialized', 'sess-1'],
      ['tools/list', 'sess-1'],
      ['tools/call', 'sess-1'],
    ])
  })

  await t.test('JSON 无 session id + url schema', async () => {
    const provider = createStepFunFetchProvider({
      apiKey: 'step-key',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body)
        if (body.method === 'initialize') return jsonResponse({ jsonrpc: '2.0', id: 1, result: {} })
        if (body.method === 'notifications/initialized') return jsonResponse({ jsonrpc: '2.0' })
        if (body.method === 'tools/list') {
          return jsonResponse({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'web_fetch', inputSchema: { properties: { url: { type: 'string' } } } }] } })
        }
        assert.deepEqual(body.params.arguments, { url: 'https://example.com/doc' })
        return jsonResponse({ jsonrpc: '2.0', id: 3, result: { structuredContent: { url: 'https://example.com/doc', content: 'Doc body', statusCode: 200 } } })
      },
    })
    assert.deepEqual(await provider.fetch({ url: 'https://example.com/doc' }), {
      url: 'https://example.com/doc', statusCode: 200, body: { kind: 'text', content: 'Doc body' }, truncated: false,
    })
  })
})

test('Step Plan MCP 抓取：关闸、地址拦截、取消、超时与 HTTP 错误映射', async () => {
  let enabled = true, fetched = 0
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const gated = createStepFunFetchProvider({
    isEnabled: (_id, cap) => cap === 'fetch' && enabled,
    resolveKey: async () => { entered.resolve(); await release.promise; return 'step-key' },
    fetchImpl: async () => { fetched++; return jsonResponse({}) },
  })
  const pending = gated.fetch({ url: 'https://example.com/' })
  await entered.promise
  enabled = false
  release.resolve()
  await assert.rejects(pending, error => error.code === 'WEB_DISABLED' && /未启用/.test(error.message))
  assert.equal(fetched, 0)

  const blocked = createStepFunFetchProvider({ apiKey: 'step-key', fetchImpl: async () => { throw new Error('must not fetch') } })
  await assert.rejects(blocked.fetch({ url: 'http://127.0.0.1/secret' }), error => error.code === 'WEB_INVALID_INPUT')

  const controller = new AbortController()
  controller.abort(new Error('cancelled'))
  await assert.rejects(blocked.fetch({ url: 'https://example.com/' }, controller.signal), error => error.code === 'WEB_ABORTED')

  const timeout = createStepFunFetchProvider({
    apiKey: 'step-key', timeoutMs: 5,
    fetchImpl: async (_url, init) => pendingResponse(init.signal),
  })
  await assert.rejects(timeout.fetch({ url: 'https://example.com/' }), error => error.code === 'WEB_TIMEOUT')

  for (const [status, code] of [[401, 'WEB_AUTH_ERROR'], [429, 'WEB_RATE_LIMITED'], [503, 'WEB_UPSTREAM_ERROR']]) {
    const provider = createStepFunFetchProvider({ apiKey: 'step-key', fetchImpl: async () => jsonResponse({ error: 'private' }, status) })
    await assert.rejects(provider.fetch({ url: 'https://example.com/' }), error => error.code === code && !/private/.test(error.message))
  }
})
