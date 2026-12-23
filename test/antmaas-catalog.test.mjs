// 蚂蚁数科 Token Plan（`antmaas`）渠道规格回归：断言的是**用真实套餐 Key 实测过**的网关
// 事实与目录解析规则（2026-12-19），不把未验证的额度/思考能力写成契约。
// 核实来源见 docs/APIKEY-CHANNELS.md §「蚂蚁数科 Token Plan」。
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
  // `max_tokens` 缺失记 0，不编造；思考档位不发布。
  assert.equal(rows[1].context, 1024000)
  assert.equal(rows[1].output, 0)
  for (const row of rows) assert.deepEqual(row.efforts, [])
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
  assert.deepEqual(spec.catalog.restore({ id: 'qwen4-max', name: 'Qwen4-Max' }), { id: 'qwen4-max', name: 'Qwen4-Max' })
})

test('蚂蚁数科 Token Plan：目录形状非法时抛错，与其它 OpenAI 兼容渠道一致', () => {
  assert.throws(() => spec.catalog.parse({}), /目录格式无效/)
  assert.throws(() => spec.catalog.parse(null), /目录格式无效/)
})
