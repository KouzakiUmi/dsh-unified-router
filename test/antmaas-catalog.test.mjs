// 蚂蚁数科 Token Plan（`antmaas`）渠道规格回归：断言的是用真实套餐 Key 实测过的网关事实
// 与官方文档 / 官网公开接口给出的结构化数据（2026-12-19 首测，2026-12-24 补思考档位、
// 图片能力、参考倍率与限流）。核实来源见 docs/APIKEY-CHANNELS.md §「蚂蚁数科 Token Plan」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { apikeyProvider, APIKEY_PROVIDER_IDS } from '../lib/apikey-providers.js'
import { channelSpec } from '../lib/channel-specs.js'
import { selectConsoleCookies } from '../lib/apikey-channel.js'
import { modelRecommendationExclusions } from '../lib/model-catalog.js'

const spec = apikeyProvider('antmaas')

test('蚂蚁数科 Token Plan：推理网关在 maas-api，不是 maas.antdigital.com', () => {
  assert.ok(APIKEY_PROVIDER_IDS.includes('antmaas'))
  assert.equal(spec.id, 'antmaas')
  assert.equal(spec.endpoint, 'https://maas-api.antdigital.com')
  assert.equal(spec.chatPath, '/v1/chat/completions')
  assert.equal(spec.baseUrl, 'https://maas-api.antdigital.com/v1')
  assert.equal(spec.credentialRef, 'UNIFIED_ROUTER_ANTMAAS_API_KEY')
})

test('蚂蚁数科 Token Plan：目录请求必须带 limit=100，否则只拿回默认 20 条', () => {
  const request = spec.catalog.request('sk-test')
  // 实测：默认页 20 条且 has_more=true；after/starting_after/page/offset 都不翻页，
  // 只有 limit=100 能一次取全（81 条）。
  assert.equal(request.url, 'https://maas-api.antdigital.com/v1/models?limit=100')
  assert.equal(request.headers.authorization, 'Bearer sk-test')
})

test('蚂蚁数科 Token Plan：额度只走控制台会话（Cookie），推理 Key 不声明余额接口', () => {
  assert.equal(spec.balance, null)
  assert.equal(spec.keyQuota, undefined)
  assert.deepEqual(spec.fallback, [])
  // 2026-12-19 登录控制台实测：tenants/me 路径无需租户 ID。
  const console = spec.consoleQuota
  assert.ok(console)
  assert.deepEqual(console.paths, [
    '/api/v1/tenants/me/credit/plan/overview',
    '/api/v1/tenants/me/credit/plan/packages',
  ])
  assert.equal(console.baseUrl, 'https://maas.antdigital.com')
  assert.deepEqual(console.headers('ALIPAYJSESSIONID=x; authorization=y'), { cookie: 'ALIPAYJSESSIONID=x; authorization=y' })
  // 成功码在 `success`，数据在 `data`；没有 success:true 时交给执行器判不可用。
  assert.deepEqual(console.pick({ success: true, data: { totalCredit: 1 } }), { totalCredit: 1 })
  assert.equal(console.pick({ success: false, errorMsg: '未登录' }), null)
  assert.equal(channelSpec('antmaas').capabilities.quota, true)
  assert.equal(channelSpec('antmaas').capabilities.consoleSession, true)
  assert.equal(channelSpec('antmaas').kind, 'apikey')
  assert.equal(channelSpec('antmaas').title, '蚂蚁数科 Token Plan')
})

test('蚂蚁数科 Token Plan：复用桌面浏览器登录，筛选 host/父域 Cookie 并验证会话', async () => {
  const login = spec.consoleLogin
  assert.ok(login)
  assert.equal(login.url, 'https://maas.antdigital.com/console/token-plan-agent')
  assert.deepEqual(login.cookieUrls, ['https://maas.antdigital.com'])
  // 官方 authUrl 指向 auth.cloud.alipay.com：跨域 SSO 不适用现有单源反代。
  assert.equal(channelSpec('antmaas').capabilities.consoleProxyLogin, undefined)
  assert.equal(channelSpec('antmaas').capabilities.consoleRelayLogin, true)

  const cookies = [
    { domain: '.maas.antdigital.com', name: 'ALIPAYJSESSIONID', value: 'session-fixture' },
    { domain: '.antdigital.com', name: 'authorization', value: 'token-fixture' },
    { domain: 'maas.antdigital.com', name: 'unrelated', value: 'not-exported' },
    { domain: 'example.test', name: 'ALIPAYJSESSIONID', value: 'wrong-origin' },
  ]
  assert.equal(selectConsoleCookies(cookies, login.cookieDomains, login),
    'ALIPAYJSESSIONID=session-fixture; authorization=token-fixture')
  assert.equal(selectConsoleCookies([
    ...cookies,
    { domain: 'maas.antdigital.com', name: 'authorization', value: 'host-preferred' },
  ], login.cookieDomains, login), 'ALIPAYJSESSIONID=session-fixture; authorization=host-preferred')
  assert.equal(selectConsoleCookies(cookies.slice(1, 2), login.cookieDomains, login), null)

  const requests = []
  let response = { success: true, data: { totalCredit: 1 } }
  const fetchJson = async request => { requests.push(request); return response }
  assert.equal(await login.verify('ALIPAYJSESSIONID=session-fixture; authorization=token-fixture', fetchJson), true)
  assert.equal(requests[0].url, 'https://maas.antdigital.com/api/v1/tenants/me/credit/plan/overview')
  assert.deepEqual(requests[0].headers, { cookie: 'ALIPAYJSESSIONID=session-fixture; authorization=token-fixture' })
  response = { success: false, errorMsg: '未登录' }
  assert.equal(await login.verify('ALIPAYJSESSIONID=expired', fetchJson), false)
  response = { success: true, data: null }
  assert.equal(await login.verify('ALIPAYJSESSIONID=empty', fetchJson), false)
})

test('蚂蚁数科 Token Plan：控制台额度归一化按实测字段（totalCredit / remaining / 最近到期）', () => {
  const now = Date.now()
  const overview = {
    totalRemainingCredit: 2997.9752, totalCredit: 3000, monthlyConsumedCredit: 2.0248,
    totalConsumedCredit: 2.0248, nearestExpireDays: 30, nearestExpirePackageName: '邀请奖励(被推荐人)',
    activePackages: [{ packageCode: 'Referral', totalCredit: 2000, remainingCredit: 1997.9752, expireDays: 30 }],
  }
  const packages = {
    packages: [
      { instanceUniqueId: 'creditpkg-1', status: 'ACTIVE', totalCredit: 2000, usedCredit: 2.0248, remainingCredit: 1997.9752, expireTime: '2027-01-18' },
      { instanceUniqueId: 'acpkg-2', status: 'ACTIVE', totalCredit: 1000, usedCredit: 0, remainingCredit: 1000, expireTime: '2027-01-20' },
      { instanceUniqueId: 'old-3', status: 'EXPIRED', totalCredit: 500, expireTime: '2026-01-01' },
    ],
  }
  const parsed = spec.consoleQuota.read([overview, packages])
  assert.equal(parsed.windows.length, 1)
  const win = parsed.windows[0]
  assert.equal(win.id, 'monthly-credits')
  assert.equal(win.used, 2.0248)
  assert.equal(win.limit, 3000)
  assert.equal(win.remaining, 2997.9752)
  // 到期取最近的有效套餐（2027-01-18），且不做超过 40 天的上限推断以外的事。
  assert.ok(win.resetInMs > 0 && win.resetInMs <= 40 * 86400000)
  assert.deepEqual(parsed.gifts, [])
  assert.equal(parsed.balance, null)
  // overview 缺失时才用活跃套餐的 totalCredit / remainingCredit 之和兜底；EXPIRED 不计入。
  const fallbackWin = spec.consoleQuota.read([{}, packages]).windows[0]
  assert.equal(fallbackWin.limit, 3000)
  assert.equal(fallbackWin.remaining, 2997.9752)
  assert.ok(now > 0)
})

test('蚂蚁数科 Token Plan：目录字段按实测映射（display_name / max_input_tokens / max_tokens）', () => {
  const json = {
    data: [
      // 实测 200：普通对话
      { type: 'model', id: 'ling-3.1-flash', display_name: 'Ling-3.1-Flash', max_input_tokens: 1000000, max_tokens: 256000, capabilities: null },
      { type: 'model', id: 'lingsante-3.1-flash', display_name: 'LingSante-3.1-flash', max_input_tokens: 1024000, max_tokens: null, capabilities: null },
      { type: 'model', id: 'minimax-m4', display_name: 'MiniMax-M4', max_input_tokens: 1000000, max_tokens: 512000, capabilities: null },
      // 实测 400（非 chat）：万相视频、决策模型
      { type: 'model', id: 'happywan-prime', display_name: 'HappyWan-Prime', max_input_tokens: null, max_tokens: null },
      { type: 'model', id: 'happywan', display_name: 'HappyWan', max_input_tokens: null, max_tokens: null },
      { type: 'model', id: 'lingdt-decision-1.1-27b', display_name: 'LingDT-Decision-1.1-27B', max_input_tokens: null, max_tokens: null },
      // 媒体模型：按词元排除
      { type: 'model', id: 'qwen-audio-3.1-tts-next', display_name: 'Qwen-Audio-3.1-TTS-Next' },
      { type: 'model', id: 'minimax-h3-image', display_name: 'MiniMax-H3-Image' },
      { type: 'model', id: 'minimax-h3', display_name: 'MiniMax-H3', max_input_tokens: null, max_tokens: null },
      { type: 'model', id: 'minimax-h3-fast', display_name: 'MiniMax-H3-Fast' },
      { type: 'model', id: 'happyhorse-1.1-r2v', display_name: 'HappyHorse-1.1-R2V' },
      { type: 'model', id: 'wan2.7-t2v', display_name: 'Wan2.7-T2V' },
      { type: 'model', id: 'wan2.6-t2i', display_name: 'Wan2.6-T2I' },
      { type: 'model', id: 'wan3.0-video', display_name: 'Wan3.0-Video' },
      { type: 'model', id: 'qwen-image-2.0', display_name: 'Qwen-Image-2.0' },
      { type: 'model', id: 'agentar_video_pro', display_name: 'Agentar-Video-Pro' },
      { type: 'model', id: 'qwen3-tts-flash', display_name: 'Qwen3-TTS-Flash' },
      { type: 'model', id: 'qwen3-asr-flash', display_name: 'Qwen3-ASR-Flash' },
      { type: 'model', id: 'text-embedding-v4', display_name: 'Embedding V4' },
      { type: 'model', id: 'gte-rerank', display_name: 'GTE Rerank' },
      // 词元判据不得误伤「图像理解」类对话模型（image 与 text 连写）
      { type: 'model', id: 'qwen3.5-image2text', display_name: 'Qwen3.5 Image2Text' },
      // 视觉语言对话模型仍属于 LLM
      { type: 'model', id: 'qwen3-vl-plus', display_name: 'Qwen3-VL-Plus', max_input_tokens: 128000, max_tokens: 32000 },
      // 重复行与空 id
      { type: 'model', id: 'minimax-m4', display_name: 'MiniMax-M4' },
      { type: 'model', id: '' },
      null,
    ],
  }
  const rows = spec.catalog.parse(json)
  assert.deepEqual(rows.map(row => row.id), [
    'ling-3.1-flash', 'lingsante-3.1-flash', 'minimax-m4', 'qwen3.5-image2text', 'qwen3-vl-plus',
  ])
  assert.equal(rows[0].name, 'Ling-3.1-Flash')
  assert.equal(rows[0].context, 1000000)
  assert.equal(rows[0].output, 256000)
  // `max_tokens` 缺失记 0，不编造。
  assert.equal(rows[1].context, 1024000)
  assert.equal(rows[1].output, 0)
  // 思考档位按逐模型实测表发布；同家族新 id 沿用家族规则（Qwen 3.5 家族实测均为 off…xhigh）。
  assert.deepEqual(rows[2].efforts, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(rows.find(row => row.id === 'qwen3.5-image2text').efforts, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])
})

test('蚂蚁数科 Token Plan：多媒体模型不进 LLM 列表，老旧模型按同渠道规则打「旧版」', () => {
  // 2026-12-23 真实目录中的代表行（字段与线上一致）。
  const rows = spec.catalog.parse({ data: [
    { id: 'deepseek-v4.1-flash-1214', display_name: 'DeepSeek-V4.1-Flash-1214', max_input_tokens: 1000000, max_tokens: 384000 },
    { id: 'deepseek-v4.1-flash-1017', display_name: 'DeepSeek-V4.1-Flash-1017', max_input_tokens: 1000000, max_tokens: 384000 },
    { id: 'deepseek-flash', display_name: 'DeepSeek-V4.1-Flash', max_input_tokens: 1000000, max_tokens: 384000 },
    { id: 'ling-3.2-flash', display_name: 'Ling-3.2-flash', max_input_tokens: 1000000, max_tokens: 256000 },
    { id: 'ling-3.1-flash', display_name: 'Ling-3.1-Flash', max_input_tokens: 1000000, max_tokens: 256000 },
    { id: 'ling-3.0-flash-fin', display_name: 'Ling-3.0-flash-Fin', max_input_tokens: 256000, max_tokens: 256000 },
    { id: 'qwen4-max', display_name: 'Qwen4-Max', max_input_tokens: 1000000, max_tokens: 128000 },
    { id: 'qwen3.8-max', display_name: 'Qwen3.8-Max', max_input_tokens: 1000000, max_tokens: 128000 },
    { id: 'qwen3.5-27b', display_name: 'qwen3.5-27b', max_input_tokens: 256000, max_tokens: 64000 },
    { id: 'qwen3-coder-flash', display_name: 'Qwen3-Coder-Flash', max_input_tokens: 1000000, max_tokens: null },
    { id: 'qwen3-coder-plus', display_name: 'Qwen3-Coder-Plus', max_input_tokens: 1000000, max_tokens: 64000 },
    { id: 'qwen-coder-turbo', display_name: 'Qwen-Coder-Turbo', max_input_tokens: 128000, max_tokens: 8000 },
    { id: 'qwen3-vl-plus', display_name: 'Qwen3-VL-Plus', max_input_tokens: 128000, max_tokens: 32000 },
    // 多媒体模型不得混入
    { id: 'happyhorse-1.1-r2v', display_name: 'HappyHorse-1.1-R2V' },
    { id: 'wan2.7-t2v', display_name: 'Wan2.7-T2V' },
    { id: 'minimax-h3', display_name: 'MiniMax-H3' },
    { id: 'minimax-h3-fast', display_name: 'MiniMax-H3-Fast' },
    { id: 'qwen-image-max', display_name: 'Qwen-Image-Max' },
    { id: 'qwen3-tts-flash', display_name: 'Qwen3-TTS-Flash' },
  ] })
  const ids = rows.map(row => row.id)
  for (const media of ['happyhorse-1.1-r2v', 'wan2.7-t2v', 'minimax-h3', 'minimax-h3-fast', 'qwen-image-max', 'qwen3-tts-flash']) {
    assert.equal(ids.includes(media), false, `${media} 不应进入 LLM 列表`)
  }
  const exclusions = modelRecommendationExclusions(rows, 'antmaas')
  // 同族新版与未带日期的别名
  assert.equal(exclusions.get('deepseek-v4.1-flash-1017')?.alternative, 'deepseek-v4.1-flash-1214')
  assert.equal(exclusions.get('deepseek-flash')?.kind, 'older')
  assert.equal(exclusions.has('deepseek-v4.1-flash-1214'), false)
  assert.equal(exclusions.get('ling-3.1-flash')?.alternative, 'ling-3.2-flash')
  assert.equal(exclusions.has('ling-3.2-flash'), false)
  assert.equal(exclusions.get('ling-3.0-flash-fin')?.kind, 'older')
  // Qwen 旧代与旧代码模型
  assert.equal(exclusions.get('qwen3.8-max')?.alternative, 'qwen4-max')
  assert.equal(exclusions.get('qwen3.5-27b')?.kind, 'older')
  assert.equal(exclusions.get('qwen3-coder-flash')?.kind, 'older')
  assert.equal(exclusions.get('qwen3-coder-plus')?.kind, 'older')
  assert.equal(exclusions.get('qwen-coder-turbo')?.kind, 'older')
  assert.equal(exclusions.get('qwen3-vl-plus')?.kind, 'older')
  assert.equal(exclusions.has('qwen4-max'), false)
  // 旧缓存里的媒体行在恢复时同样被过滤，LLM 行原样保留。
  assert.equal(spec.catalog.restore({ id: 'happyhorse-1.1-r2v' }), null)
  assert.equal(spec.catalog.restore({ id: 'minimax-h3' }), null)
  assert.equal(spec.catalog.restore({ id: 'wan2.7-t2v' }), null)
  // LLM 行保留原字段，档位按当前实测表重算（旧缓存写于规则加入前也能离线显示档位）。
  assert.deepEqual(spec.catalog.restore({ id: 'qwen4-max', name: 'Qwen4-Max', efforts: [] }), {
    id: 'qwen4-max', name: 'Qwen4-Max', reasoning: true, defaultEffort: 'high', referenceRate: 4,
    efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  })
})

test('蚂蚁数科 Token Plan：目录形状非法时抛错，与其它 OpenAI 兼容渠道一致', () => {
  assert.throws(() => spec.catalog.parse({}), /目录格式无效/)
  assert.throws(() => spec.catalog.parse(null), /目录格式无效/)
})

/* ---------- 2026-12-24 补全：思考档位、图片能力、参考倍率、限流 ---------- */
// 证据：本人套餐 Key 对 41 个对话模型做非法值探测（上游校验报错的允许清单）+ 逐档与
// `none` 实测（reasoning_tokens / reasoning_content），官网公开模型服务列表的 INPUT_TYPE，
// Token Plan for Agent 文档 §4.1 的 Credits 参考倍率表。

test('蚂蚁：思考档位逐模型按实测发布，off 只给实测能关的模型', () => {
  const effortsOf = id => spec.catalog.parse({ data: [{ id }] })[0].efforts
  const full = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  assert.deepEqual(effortsOf('deepseek-v4.1-flash-1214'), full)
  assert.deepEqual(effortsOf('qwen4-max'), full)
  assert.deepEqual(effortsOf('ling-3.2-flash'), full)
  // Qwen 3.5–3.7 / VL 上游不收 max。
  assert.deepEqual(effortsOf('qwen3.7-plus'), ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])
  // 接受 none 却照常思考：不发布 off。
  assert.deepEqual(effortsOf('kimi-k3.1-pro'), ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(effortsOf('kimi-k2.7-code'), ['minimal', 'low', 'medium', 'high', 'xhigh'])
  // MiniMax「requires adaptive thinking」拒收 none；GLM 5.3/5.4 只收 low/high/max。
  assert.deepEqual(effortsOf('minimax-m4'), ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(effortsOf('glm-5.4'), ['low', 'high', 'max'])
  assert.deepEqual(effortsOf('deepseek-v4-pro'), ['low', 'medium', 'high', 'xhigh', 'max'])
  // 非法值也 200 = 参数被忽略：不发布档位，也不标会思考的档位开关。
  assert.deepEqual(effortsOf('step-3.7-flash'), [])
  assert.deepEqual(effortsOf('qwen3-coder-flash'), [])
  // 表外新模型不猜。
  assert.deepEqual(effortsOf('brand-new-model'), [])
  // 默认档只在官方文档写明时声明。
  assert.equal(spec.catalog.parse({ data: [{ id: 'deepseek-flash' }] })[0].defaultEffort, 'high')
  assert.equal('defaultEffort' in spec.catalog.parse({ data: [{ id: 'minimax-m4' }] })[0], false)
})

test('蚂蚁：effortBody 发 reasoning_effort，off 翻译成上游 none，未发布的档位不发', () => {
  const [row] = spec.catalog.parse({ data: [{ id: 'deepseek-flash' }] })
  assert.deepEqual(spec.effortBody('off', row), { reasoning_effort: 'none' })
  assert.deepEqual(spec.effortBody('xhigh', row), { reasoning_effort: 'xhigh' })
  const [glm] = spec.catalog.parse({ data: [{ id: 'glm-5.4' }] })
  assert.equal(spec.effortBody('medium', glm), undefined)
  assert.equal(spec.effortBody('off', glm), undefined)
})

test('蚂蚁：官网公开列表补图片能力与缺失的上下文/输出，不覆盖 /v1/models 的值', () => {
  const pub = { success: true, data: { total: 3, items: [
    { name: 'glm-5.3-flash', contextLength: '1000000', maxCompletionTokens: 131072,
      tagList: [{ type: 'INPUT_TYPE', key: 'TEXT' }, { type: 'INPUT_TYPE', key: 'IMAGE' }, { type: 'MODEL_TYPE', key: 'TEXT_GENERATE' }] },
    { name: 'deepseek-v4-pro-0813', contextLength: '1000000', maxCompletionTokens: 384000, tagList: [{ type: 'INPUT_TYPE', key: 'TEXT' }] },
    { name: 'no-tags', contextLength: '64000', tagList: [] },
  ] } }
  const supplement = new Map(spec.catalog.supplement.parse(pub))
  const rows = spec.catalog.parse({ data: [
    { id: 'glm-5.3-flash', max_input_tokens: 1000000 },
    { id: 'deepseek-v4-pro-0813', max_input_tokens: 500000, max_tokens: 1000 },
    { id: 'no-tags' },
  ] }, { supplement })
  const byId = Object.fromEntries(rows.map(row => [row.id, row]))
  assert.equal(byId['glm-5.3-flash'].attachment, true)
  assert.equal(byId['glm-5.3-flash'].output, 131072, '目录缺输出时用官网值补')
  // 官网明确只收文本 → false，pi-ai 不得改回 true；目录自带的值不被官网覆盖。
  assert.equal(byId['deepseek-v4-pro-0813'].attachment, false)
  assert.equal(byId['deepseek-v4-pro-0813'].context, 500000)
  assert.equal(byId['deepseek-v4-pro-0813'].output, 1000)
  // 官网没给输入模态：不写 attachment（交给 pi-ai 或保守判定）。
  assert.equal('attachment' in byId['no-tags'], false)
  assert.equal(byId['no-tags'].context, 64000)
  // 分页：按 total 翻页，非成功信封不产出条目。
  assert.equal(spec.catalog.supplement.next(pub, 1), undefined)
  assert.equal(spec.catalog.supplement.next({ data: { total: 137 } }, 1), 2)
  assert.equal(spec.catalog.supplement.next({ data: { total: 137 } }, 2), undefined)
  assert.deepEqual(spec.catalog.supplement.parse({ success: false }), [])
  assert.match(spec.catalog.supplement.request('sk', 2).url, /page=2&pageSize=100$/)
  assert.equal('authorization' in spec.catalog.supplement.request('sk', 1).headers, false, '公开接口不带推理 Key')
})

test('蚂蚁：官方参考倍率挂「参考」徽标，峰谷/长短上下文两档显示区间', async () => {
  const { apiKeyRowBadge } = await import('../lib/apikey-llm.js')
  const rows = spec.catalog.parse({ data: [
    { id: 'kimi-k3.1-pro' }, { id: 'deepseek-v4.1-flash-1017' },
    { id: 'qwen3-coder-flash' }, { id: 'ling-3.2-flash' }, { id: 'kimi-k3' },
  ] })
  const byId = Object.fromEntries(rows.map(row => [row.id, row]))
  assert.equal(apiKeyRowBadge(byId['kimi-k3.1-pro']).text.zh, '参考 x8.10')
  assert.equal(apiKeyRowBadge(byId['deepseek-v4.1-flash-1017']).text.zh, '参考 x0.50–x1.00')
  assert.equal(apiKeyRowBadge(byId['qwen3-coder-flash']).text.zh, '参考 x0.50–x3.00')
  assert.equal(apiKeyRowBadge(byId['ling-3.2-flash']).text.zh, '参考 x0.80')
  assert.equal(apiKeyRowBadge(byId['kimi-k3']), undefined, '已从当前官方倍率表移除的旧值不得继续显示')
})

test('蚂蚁：官网 typeList 过滤无媒体词元的新视频模型，补充失败仍保留本地反例', () => {
  const pub = { success: true, data: { total: 1, items: [{
    name: 'magi-2', contextLength: null, maxCompletionTokens: null,
    typeList: ['VIDEO_GENERATE'], tagList: [],
  }] } }
  const supplement = new Map(spec.catalog.supplement.parse(pub))
  assert.deepEqual(spec.catalog.parse({ data: [{ id: 'magi-2' }, { id: 'ling-3.3-flash' }] }, { supplement })
    .map(row => row.id), ['ling-3.3-flash'])
  // 补充接口失败时，已知媒体反例仍不能靠名字漏进聊天目录。
  assert.deepEqual(spec.catalog.parse({ data: [{ id: 'magi-2' }] }).map(row => row.id), [])
  assert.equal(spec.catalog.restore({ id: 'magi-2' }), null)
})

test('蚂蚁：429 rpm_limit_exceeded 识别为 RPM 限流', async () => {
  const { detectApiKeyRateLimit } = await import('../lib/apikey-quota.js')
  const response = new Response(JSON.stringify({ error: { message: 'rpm rate limit exceeded', type: 'rpm_limit_exceeded', code: 'rpm_limit_exceeded' } }),
    { status: 429, headers: { 'content-type': 'application/json' } })
  const hit = await detectApiKeyRateLimit(spec, response, 1_000)
  assert.equal(hit.reason, 'rpm')
  assert.equal(hit.until, 61_000)
})

test('蚂蚁：控制台会话失效（success:false + Forbidden）判过期，不显示成暂无数据', async () => {
  const { readApiKeyQuota } = await import('../lib/apikey-quota.js')
  const quota = await readApiKeyQuota(spec, async () => ({ success: false, data: null, errorMsg: 'Forbidden' }),
    undefined, {}, 'ALIPAYJSESSIONID=stale', 'sk-test')
  assert.deepEqual(quota, { status: 'expired' })
})
