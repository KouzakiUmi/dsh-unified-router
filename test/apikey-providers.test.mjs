import test from 'node:test'
import assert from 'node:assert/strict'
import { APIKEY_PROVIDERS, APIKEY_PROVIDER_IDS, apikeyProvider, parseAliyunAccessKey } from '../lib/apikey-providers.js'
import { detectApiKeyRateLimit, readApiKeyQuota } from '../lib/apikey-quota.js'
import { API_QUOTA_LABELS, API_QUOTA_WINDOW_IDS, projectApiKeyQuota } from '../lib/apikey-quota-projection.js'
import { channelSpec, settingsChannelForRoute } from '../lib/channel-specs.js'
import { normalizeConsoleCookieInput, extractAliyunAccessKeyPair } from '../lib/apikey-channel.js'

// 规格对象就是额度执行器的入参：渠道差异全在规格里，执行器不含渠道名。
const SPEC_UNISOUND = apikeyProvider('unisound')
const SPEC_AGNES = apikeyProvider('agnes')

test('控制台会话能力、独立凭据与登录规格必须一致', () => {
  for (const id of APIKEY_PROVIDER_IDS) {
    const spec = apikeyProvider(id)
    const declared = channelSpec(id)?.capabilities.consoleSession === true
    assert.equal(declared, Boolean(spec.consoleCredentialRef), `${id}：consoleSession 与 consoleCredentialRef 不一致`)
    assert.equal(declared, Boolean(spec.consoleLogin), `${id}：声明控制台会话却缺少登录校验与收割规格`)
  }
})

test('白鹿使用独立路由，思考 off 映射 none', () => {
  const spec = apikeyProvider('bailu')
  assert.equal(spec.providerId, 'unified-router-bailu')
  assert.equal(settingsChannelForRoute(spec.providerId), 'bailu'); assert.equal(settingsChannelForRoute('bailu'), undefined)
  const row = { efforts: ['off', 'low', 'high', 'max'] }
  assert.deepEqual(spec.effortBody('off', row), { reasoning_effort: 'none' })
  assert.deepEqual(spec.effortBody('max', row), { reasoning_effort: 'max' })
  assert.equal(spec.effortBody('medium', row), undefined, '未声明档位不出站')
  assert.equal(spec.effortBody('low', { efforts: [] }), undefined)
})

test('普通 API 目录与 Plan 密钥隔离，按各家合同解析', () => {
  const step = apikeyProvider('stepfun-api')
  const qianfan = apikeyProvider('qianfan-api')
  const bailian = apikeyProvider('bailian-api')
  for (const id of ['stepfun', 'qianfan', 'bailian']) {
    assert.notEqual(apikeyProvider(id).credentialRef, apikeyProvider(id + '-api').credentialRef)
    assert.equal(apikeyProvider(id + '-api').consoleCredentialRef, undefined)
  }
  assert.equal(step.catalog.request('fixture').url, 'https://api.stepfun.com/v1/models')
  assert.equal(step.chatPath, '/v1/chat/completions')
  const [flash] = step.catalog.parse({ data: [{ id: 'step-3.5-flash-2603' }, { id: 'step-router-v1' }, { id: 'stepaudio-fixture' }] })
  // 上游真拉（2026-12-02）该 id 声明 reasoning_effort_support_list 为 low/medium/high；
  // 无上游字段时回落到策展表的 STEPFUN_EFFORTS（同为三档）。
  assert.deepEqual(flash.efforts, ['low', 'medium', 'high'])
  assert.equal(step.catalog.parse({ data: [{ id: 'step-router-v1' }] }).length, 0)
  assert.equal(qianfan.catalog.request('fixture').url, 'https://qianfan.baidubce.com/v2/models')
  const [ernie] = qianfan.catalog.parse({ data: [
    { id: 'ernie-5.5-flash-preview', type: 'chat', status: 'online', context_length: 262144, max_tokens: 32000,
      max_completions_tokens: 64000, architecture: { input_modalities: ['image'] }, endpoints: ['/v2/chat/completions'] },
    { id: 'non-chat', type: 'embedding' }, { id: 'offline', type: 'chat', status: 'offline' },
    { id: 'responses-only', type: 'chat', endpoints: ['/v2/responses'] },
  ] })
  assert.equal(ernie.output, 32000)
  assert.equal(ernie.attachment, true)
  // 官方三档合法；单参数策略（不双发 thinking + reasoning_effort）。
  assert.deepEqual(qianfan.effortBody('low', ernie), { reasoning_effort: 'low' })
  assert.throws(() => bailian.catalog.request('https://example.com:sk-fixture'), /工作空间/)
  const request = bailian.catalog.request('llm-fixture:sk-example', 2)
  assert.equal(new URL(request.url).origin, 'https://llm-fixture.cn-beijing.maas.aliyuncs.com')
  assert.equal(new URL(request.url).searchParams.get('page_no'), '2')
  assert.equal(request.headers.authorization, 'Bearer sk-example')
  const json = { success: true, output: { total: 301, page_no: 2, page_size: 100, models: [
    { model: 'qwen-fixture', name: 'Qwen fixture', capabilities: ['TG', 'VU'],
      inference_metadata: { request_modality: ['Text', 'Image'] },
      model_info: { context_window: 1000000, max_output_tokens: 32768 } },
    { model: 'image-only', capabilities: ['IG'] },
  ] } }
  assert.equal(bailian.catalog.next(json), 3)
  assert.deepEqual(bailian.catalog.parse(json), [{ id: 'qwen-fixture', name: 'Qwen fixture',
    context: 1000000, output: 32768, attachment: true, efforts: [] }])
})

// 三个按量渠道「拉不到模型」的回归：目录端点普遍省略可选字段，解析不得因此丢行。
test('按量目录：可选字段缺失不得丢行，字符串分页不得拼错页', () => {
  const qianfan = apikeyProvider('qianfan-api')
  const step = apikeyProvider('stepfun-api')
  const bailian = apikeyProvider('bailian-api')
  // 千帆 `type` / `status` / `endpoints` 官方均标可选：缺省按 chat 处理。
  const rows = qianfan.catalog.parse({ data: [
    { id: 'no-type' },
    { id: 'no-endpoints', type: 'chat' },
    { id: 'empty-endpoints', type: 'chat', endpoints: [] },
    { id: 'chat-no-slash', type: 'chat', endpoints: ['chat/completions'] },
    { id: 'responses-only', type: 'chat', endpoints: ['/v2/responses'] },
    { id: 'responses-only-string', type: 'chat', endpoints: '/v2/responses' },
    { id: 'chat-string', type: 'chat', endpoints: '/v2/chat/completions' },
    { id: 'embedding', type: 'embedding' },
  ] })
  assert.deepEqual(rows.map(row => row.id),
    ['no-type', 'no-endpoints', 'empty-endpoints', 'chat-no-slash', 'chat-string'])
  // StepFun 目录只有 id：自家规格表给了 `step-3.7-flash` 的上下文，而 pi-ai 索引
  // 不覆盖上游/规格表已有的值；完全未知的 id 保持 0，不编造。
  const [known, unknown] = step.catalog.parse({ data: [{ id: 'step-3.7-flash' }, { id: 'step-router-v9' }] })
  assert.equal(known.context, 262144)
  assert.equal(unknown.context, 0)
  assert.equal(unknown.output, 0)
  // 百炼分页字段回成字符串时（实测 `page_no: "1"`）必须归一化再运算，
  // 否则 `"1" + 1 === "11"`，永远翻不到第 2 页。
  const page = (total, pageNo, size) => ({ success: true, output: { total, page_no: pageNo, page_size: size, models: [] } })
  assert.equal(bailian.catalog.next(page(301, '1', '100')), 2)
  assert.equal(bailian.catalog.next(page('301', 1, 100)), 2)
  // 第 3 页已覆盖 300 < 301，还有第 4 页；第 4 页起没有下一页。
  assert.equal(bailian.catalog.next(page(301, 3, 100)), 4)
  assert.equal(bailian.catalog.next(page(301, 4, 100)), undefined)
})

// ERNIE Flash 的官方思考口径：三档合法、默认 high；显式 off 才关。
test('千帆按量 ERNIE Flash：思考三档并显式声明 thinking', () => {
  const qianfan = apikeyProvider('qianfan-api')
  const [ernie] = qianfan.catalog.parse({ data: [{ id: 'ernie-5.5-flash-preview', type: 'chat' }] })
  assert.deepEqual(ernie.efforts, ['off', 'low', 'medium', 'high'])
  assert.equal(ernie.defaultEffort, 'high')
  // 官方三档合法；单参数策略（不双发 thinking + reasoning_effort）。
  // 默认档 high 显式发开启字段，不依赖服务端默认值。
  assert.deepEqual(qianfan.effortBody('low', ernie), { reasoning_effort: 'low' })
  assert.deepEqual(qianfan.effortBody('medium', ernie), { reasoning_effort: 'medium' })
  assert.deepEqual(qianfan.effortBody('high', ernie), { thinking: { type: 'enabled' } })
  assert.deepEqual(qianfan.effortBody('off', ernie), { thinking: { type: 'disabled' } })
  // 档位不受支持（含「仅支持开启」模型收到 off）→ 不发任何思考字段。
  const [alwaysOn] = qianfan.catalog.parse({ data: [{ id: 'glm-5.3', type: 'chat' }] })
  assert.deepEqual(alwaysOn.efforts, ['high'])
  assert.deepEqual(qianfan.effortBody('off', alwaysOn), undefined)
  // 表外模型不声明档位，走通用方言。
  const [other] = qianfan.catalog.parse({ data: [{ id: 'lingdt-3.0-flash', type: 'chat' }] })
  assert.deepEqual(other.efforts, [])
  assert.deepEqual(qianfan.effortBody('high', other), undefined)
})


// 白鹿 OpenAPI：2026-12-11 用真实 Key 复测核实的契约（OpenAI chat，思考档位按上游发布）。
test('白鹿 OpenAPI：目录按上游真值解析并发布思考档位，端点走 OpenAI chat', () => {
  const bailu = apikeyProvider('bailu')
  assert.equal(bailu.protocol, 'openai-completions')
  assert.equal(bailu.endpoint, 'https://bailucode.com')
  assert.equal(bailu.chatPath, '/openapi/v1/chat/completions')
  assert.equal(bailu.baseUrl, 'https://bailucode.com/openapi/v1')
  assert.equal(bailu.credentialRef, 'UNIFIED_ROUTER_BAILU_API_KEY')
  assert.equal(bailu.preserveDeclaredEffort, true)
  assert.equal(bailu.catalog.request('sk-x').url, 'https://bailucode.com/openapi/v1/models')
  assert.equal(bailu.catalog.request('sk-x').headers.authorization, 'Bearer sk-x')
  assert.equal(bailu.balance, null)
  assert.deepEqual(bailu.fallback, [], '拉不到目录就是空表，不发布未经官网目录确认的模型')
  // 实测目录行：字段完整（context_length / max_tokens / multimodal / reasoning）。
  const rows = bailu.catalog.parse({ data: [
    { id: 'bailu-2.8', name: 'BaiLu 2.8', context_length: 1000000, max_tokens: 128000,
      multimodal: { vision: true, audio: true, video: true },
      reasoning: { supported_efforts: ['low', 'high', 'max'], default_effort: 'max' } },
    { id: 'bailu-auto', name: 'BaiLu Auto', context_length: 256000, max_tokens: 128000, multimodal: { vision: true } },
    // 非规范档位 instant 不发布（语义未核实，思考交服务端）
    { id: 'bailu-2.7-lite', name: 'BaiLu 2.7 Lite', context_length: 131072, max_tokens: 50000,
      reasoning: { supported_efforts: ['instant'], default_effort: 'instant' } },
    // embedding / ocr 非聊天 → 过滤
    { id: 'bailu-embedding', name: 'BaiLu-Embedding', context_length: 4096, max_tokens: 8000 },
    { id: 'bailu-ocr', name: 'BaiLu OCR', context_length: 128000, max_tokens: 8000 },
    // 原 messages 404 的两个模型在 chat 实测可用 → 恢复发布
    { id: 'bailu-2.8-free', name: 'BaiLu 2.8 Free', context_length: 1000000, max_tokens: 128000,
      reasoning: { supported_efforts: ['low', 'high', 'max'], default_effort: 'max' } },
    { id: 'bailu-apex-2.8', name: 'Apex 2.8', context_length: 256000, max_tokens: 128000,
      reasoning: { supported_efforts: ['low', 'medium', 'xhigh'], default_effort: 'xhigh' } },
    // 坏形状行（缺 id）→ 跳过，不抛错
    { name: 'no-id' },
  ] })
  assert.deepEqual(rows.map(row => row.id), ['bailu-2.8', 'bailu-auto', 'bailu-2.7-lite', 'bailu-2.8-free', 'bailu-apex-2.8'])
  assert.deepEqual(bailu.catalog.parse({}), [])
  assert.deepEqual(bailu.catalog.parse(null), [])
  const [row] = rows
  assert.equal(row.name, 'BaiLu 2.8')
  assert.equal(row.context, 1000000, '上游给的 context_length 原样采用')
  assert.equal(row.output, 128000)
  assert.equal(row.attachment, true, 'multimodal.vision=true → attachment')
  // 只给 multimodal.vision 或什么都没给的行：vision 为布尔时照写，缺席不写。
  assert.equal('attachment' in rows.find(r => r.id === 'bailu-2.7-lite'), false)
  // 思考档位按上游 supported_efforts 发布（规范名），默认尊重上游声明；
  // bailu-2.8 发 none 实测照常思考，不发布 off。
  assert.deepEqual(row.efforts, ['low', 'high', 'max'])
  assert.equal(row.reasoning, true)
  assert.equal(row.defaultEffort, 'max')
  // reasoning 为 null → 不发布档位，思考交服务端。
  const auto = rows.find(r => r.id === 'bailu-auto')
  assert.deepEqual(auto.efforts, []); assert.equal(auto.reasoning, false); assert.equal(auto.defaultEffort, undefined)
  // 非规范 instant → 不发布。
  const lite = rows.find(r => r.id === 'bailu-2.7-lite')
  assert.deepEqual(lite.efforts, []); assert.equal(lite.reasoning, false)
  // apex-2.8 默认 xhigh。
  const apex = rows.find(r => r.id === 'bailu-apex-2.8')
  assert.deepEqual(apex.efforts, ['low', 'medium', 'xhigh']); assert.equal(apex.defaultEffort, 'xhigh')
  // restore 只过滤非聊天；原 messages-unavailable 不再下架。
  assert.equal(bailu.catalog.restore({ id: 'bailu-ocr' }), null)
  assert.deepEqual(bailu.catalog.restore({ id: 'bailu-2.8-free', context: 8 }), { id: 'bailu-2.8-free', context: 8 })
  assert.deepEqual(bailu.catalog.restore({ id: 'bailu-2.8', context: 8 }), { id: 'bailu-2.8', context: 8 })
})

test('白鹿 OpenAPI：chat 端点不做请求体白名单，思考经 effortBody 出站', () => {
  const spec = apikeyProvider('bailu')
  assert.equal(spec.requestBody, undefined, 'chat 端点接受标准 OpenAI 字段，无需白名单剥离')
  const row = { efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] }
  for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) assert.deepEqual(spec.effortBody(level, row), { reasoning_effort: level })
  assert.deepEqual(spec.effortBody('off', row), { reasoning_effort: 'none' }, 'off 映射 none（字面量 off 实测 503）')
  assert.equal(spec.effortBody('minimal', row), undefined, '未声明档位不出站')
})

test('控制台额度使用独立凭据，按渠道投影且丢弃敏感字段', async () => {
  assert.deepEqual(await readApiKeyQuota(SPEC_UNISOUND, () => assert.fail('未配置不发请求'), undefined, {}), { status: 'needs-console' })
  const u = await readApiKeyQuota(SPEC_UNISOUND, async ({ url, headers }) => {
    assert.equal(url, 'https://maas.unisound.com/manager/u-plan/subscription/current')
    assert.deepEqual(headers, { cookie: 'session=fake' })
    return { errorCode: '0', result: { weeklyPointsTotal: 2500, weeklyPointsUsed: 100, window5hLimit: 500, window5hRemain: 300, apiKey: 'NEVER_DISPLAY' } }
  }, undefined, { UNIFIED_ROUTER_UNISOUND_CONSOLE_COOKIE: 'session=fake' })
  assert.deepEqual(u.windows.map(row => [row.id, row.remaining]), [['window-points', 300], ['weekly-points', 2400]])
  assert.doesNotMatch(JSON.stringify(projectApiKeyQuota(u)), /NEVER_DISPLAY|session/)
  const a = await readApiKeyQuota(SPEC_AGNES, async ({ url, headers }) => {
    assert.equal(new URL(url).origin, 'https://platform-backend.agnes-ai.cn')
    assert.equal(headers.authorization, 'Bearer console-fixture')
    if (url.endsWith('/credits')) return { code: 200, data: { plan_quota_credits: 200, plan_balance_credits: 150 } }
    if (url.endsWith('/balance')) return { code: 200, data: { available_total_minor: 1234, currency: 'cny' } }
    throw new Error('isolated failed resource')
  }, undefined, { UNIFIED_ROUTER_AGNES_CONSOLE_TOKEN: 'console-fixture' })
  assert.equal(a.balance, 12.34)
  assert.equal(a.windows[0].remaining, 150)
  const denied = await readApiKeyQuota(SPEC_UNISOUND, async () => ({ errorCode: '1', errorMsg: '用户未登录或session超时' }), undefined, { UNIFIED_ROUTER_UNISOUND_CONSOLE_COOKIE: 'session=fake' })
  assert.deepEqual(denied, { status: 'expired' })
})

test('云知声控制台额度：兼容字符串积分与赠送额度 giftQuotas 投影', async () => {
  // 真实接口返回 weeklyPointsTotal/Remain/Used 为十进制字符串，且未开启 5 小时窗口时省略 window5h*。
  const u = await readApiKeyQuota(SPEC_UNISOUND, async () => ({
    errorCode: '0',
    result: {
      weeklyPointsTotal: '10000',
      weeklyPointsUsed: '0',
      weeklyPointsRemain: '10000',
      giftQuotas: [
        { modelId: 'u2-asr', remainAmount: 30, totalAmount: 30, usedAmount: 0, unit: 'HOUR', displayUnit: '小时' },
        { modelId: 'u2-tts', remainAmount: '150000', totalAmount: '150000', usedAmount: '0', unit: 'CHAR', displayUnit: '字' },
        { modelId: 'u2-ocr', remainAmount: 29500000, totalAmount: 29500000, usedAmount: 0, unit: 'TOKEN', displayUnit: 'Token' },
        { modelId: 'bad id with spaces', remainAmount: 1, totalAmount: 1, unit: 'TOKEN' },
      ],
      apiKey: 'NEVER_DISPLAY',
    },
  }), undefined, {}, 'session=fake')
  assert.equal(u.status, 'ready')
  assert.deepEqual(u.windows, [
    { id: 'window-points', used: 0, limit: 2000, remaining: 2000, estimate: true },
    { id: 'weekly-points', used: 0, limit: 10000, remaining: 10000 },
  ])
  const projected = projectApiKeyQuota(u)
  assert.equal(projected.status, 'ready')
  assert.deepEqual(projected.windows, [
    { id: 'window-points', used: 0, limit: 2000, remaining: 2000, estimate: true },
    { id: 'weekly-points', used: 0, limit: 10000, remaining: 10000 },
  ])
  assert.deepEqual(projected.gifts, [
    { modelId: 'u2-asr', used: 0, limit: 30, remaining: 30, unit: '小时' },
    { modelId: 'u2-tts', used: 0, limit: 150000, remaining: 150000, unit: '字' },
    { modelId: 'u2-ocr', used: 0, limit: 29500000, remaining: 29500000, unit: 'Token' },
  ])
  assert.doesNotMatch(JSON.stringify(projected), /NEVER_DISPLAY/)
  const freeIdle = await readApiKeyQuota(SPEC_UNISOUND, async () => ({
    errorCode: '0',
    result: { planCode: 'U-FREE', weeklyPointsTotal: '2500', weeklyPointsUsed: '100', weeklyPointsRemain: '2400' },
  }), undefined, {}, 'session=fake')
  assert.deepEqual(freeIdle.windows[0], { id: 'window-points', used: 0, limit: 500, remaining: 500, estimate: true })
  const clamped = await readApiKeyQuota(SPEC_UNISOUND, async () => ({
    errorCode: '0',
    result: { window5hLimit: '500', window5hRemain: '-3.5', weeklyPointsTotal: 10000, weeklyPointsRemain: -1 },
  }), undefined, {}, 'session=fake')
  assert.deepEqual(clamped.windows, [
    { id: 'window-points', used: 500, limit: 500, remaining: 0 },
    { id: 'weekly-points', used: 10000, limit: 10000, remaining: 0 },
  ])
})

test('DeepSeek 1214 沿用 1017 的渠道参数、思考档位与图片能力', () => {
  for (const id of ['qianfan', 'bailian']) {
    const spec = apikeyProvider(id)
    const previous = spec.catalog.parse({ data: [{ id: 'deepseek-v4.1-flash-1017' }] })[0]
    for (const date of ['1214', '1301']) {
      const latest = spec.catalog.parse({ data: [{ id: `deepseek-v4.1-flash-${date}` }] })[0]
      assert.ok(previous && latest, `${id} 应解析同族日期快照`)
      assert.deepEqual({ ...latest, id: previous.id, name: previous.name }, previous, `${id} 的 ${date} 参数应继承 1017`)
    }
  }
  for (const date of ['1214', '1301']) {
    const latestId = `deepseek-v4.1-flash-${date}`
    const qianfanApi = apikeyProvider('qianfan-api').catalog.parse({ data: [{
      id: latestId, type: 'multimodal', status: 'active',
      context_length: 1_441_792, max_tokens: 393_216, endpoints: ['/v2/chat/completions'],
    }] })[0]
    assert.deepEqual(qianfanApi.efforts, ['high', 'max'])
    assert.equal(qianfanApi.context, 1_048_576)
    assert.equal(qianfanApi.output, 393_216)
    const unisound = apikeyProvider('unisound').catalog.parse({ data: [{
      id: latestId, display_name: `DeepSeek V4.1 Flash ${date}`,
      context_window: 1_048_576, max_output: 393_216,
    }] })[0]
    assert.equal(unisound.attachment, true)
  }
})

test('云知声 U Plan 只展示本账号订阅接口明确返回的已知档位', async () => {
  const read = result => readApiKeyQuota(SPEC_UNISOUND, async ({ url }) => {
    assert.equal(url, 'https://maas.unisound.com/manager/u-plan/subscription/current')
    return { errorCode: '0', result }
  }, undefined, {}, 'session=fake')
  for (const [planCode, name] of [['U-FREE', 'Free'], ['U-STANDARD', 'Standard'], ['U-PLUS', 'Plus']]) {
    const info = await read({ planCode, weeklyPointsRemain: '0' })
    assert.equal(projectApiKeyQuota(info).plan, name, '余额为零不影响真实套餐')
  }
  const unknown = await read({ planCode: 'SK-DO-NOT-RENDER', weeklyPointsTotal: '2500', weeklyPointsRemain: '100' })
  const missing = await read({ weeklyPointsTotal: '2500', weeklyPointsRemain: '0' })
  assert.equal('plan' in projectApiKeyQuota(unknown), false)
  assert.equal('plan' in projectApiKeyQuota(missing), false, '不能按额度猜套餐')
})

test('云知声保留窗口重置倒计时，不借用套餐结束时间', async () => {
  const quota = await readApiKeyQuota(SPEC_UNISOUND, async () => ({ errorCode: '0', result: {
    weeklyPointsTotal: 2500, weeklyPointsRemain: 2000, weeklyResetInDays: 2, weeklyResetInHours: 3,
    window5hLimit: 500, window5hRemain: 300, window5hResetInLessThanOneMinute: true,
    periodEnd: '2030-01-01',
  } }), undefined, {}, 'session=fake')
  assert.deepEqual(projectApiKeyQuota(quota).windows.map(row => row.resetInMs), [60000, 51 * 3600000])
  assert.ok(Number.isFinite(quota.updatedAt))
  assert.doesNotMatch(JSON.stringify(quota), /periodEnd/)
})

test('限速区分 RPM/TPM、账单耗尽、明确等待时间与估算', async () => {
  const now = 1_800_000_000_000
  const rpm = Response.json({ base_resp: { status_code: 100501 } })
  assert.deepEqual(await detectApiKeyRateLimit(SPEC_UNISOUND, rpm, now), { reason: 'rpm', until: now + 60_000, estimated: true })
  assert.equal((await rpm.json()).base_resp.status_code, 100501, '观察不消费原始响应')
  const tpm = Response.json({ base_resp: { status_code: 100502 } }, { status: 429, headers: { 'Retry-After': '12' } })
  assert.deepEqual(await detectApiKeyRateLimit(SPEC_UNISOUND, tpm, now), { reason: 'tpm', until: now + 12_000, estimated: false })
  const quota = Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 })
  assert.equal(await detectApiKeyRateLimit(SPEC_AGNES, quota, now), null)
  assert.equal(await detectApiKeyRateLimit(SPEC_UNISOUND, new Response('data: test\n\n', { headers: { 'Content-Type': 'text/event-stream' } }), now), null)
})

// API Key 渠道规格（docs/APIKEY-CHANNELS.md §2）：端点、目录解析、兜底表、
// 思考方言与余额解析。测试全程离线，只验证纯函数形状与文档给出的事实。

const agnes = apikeyProvider('agnes')
const unisound = apikeyProvider('unisound')
const AGNES_EFFORTS = ['off', 'low', 'medium', 'high']
const UNISOUND_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

test('注册表：十一个渠道、id 顺序与冻结', () => {
  assert.deepEqual(APIKEY_PROVIDER_IDS, ['agnes', 'unisound', 'qianfan', 'bailian', 'stepfun', 'stepfun-api', 'qianfan-api', 'bailian-api', 'bailu', 'teleai', 'antmaas'])
  assert.deepEqual(Object.keys(APIKEY_PROVIDERS), ['agnes', 'unisound', 'qianfan', 'bailian', 'stepfun', 'stepfun-api', 'qianfan-api', 'bailian-api', 'bailu', 'teleai', 'antmaas'])
  assert.equal(apikeyProvider('agnes'), APIKEY_PROVIDERS.agnes)
  assert.equal(apikeyProvider('unisound'), APIKEY_PROVIDERS.unisound)
  assert.equal(apikeyProvider('qianfan'), APIKEY_PROVIDERS.qianfan)
  assert.equal(apikeyProvider('bailian'), APIKEY_PROVIDERS.bailian)
  assert.equal(apikeyProvider('stepfun'), APIKEY_PROVIDERS.stepfun)
  assert.equal(apikeyProvider('teleai'), APIKEY_PROVIDERS.teleai)
  assert.equal(Object.isFrozen(APIKEY_PROVIDERS), true)
  assert.throws(() => { APIKEY_PROVIDERS.x = 1 }, TypeError)
})

test('API Key 标题从渠道规格派生，额度窗口 ID 与标签同源', () => {
  for (const id of APIKEY_PROVIDER_IDS) assert.equal(apikeyProvider(id).title, channelSpec(id).title, `${id} 标题漂移`)
  for (const id of API_QUOTA_WINDOW_IDS) assert.equal(typeof API_QUOTA_LABELS[id], 'string', `${id} 缺少显示标签`)
  const quota = projectApiKeyQuota({ status: 'ready', windows: [{ id: 'monthly-credits', used: 1, limit: 10, remaining: 9 }] })
  assert.equal(API_QUOTA_LABELS[quota.windows[0].id], '月度 Credits')
})

test('apikeyProvider 对未知 id 返回 undefined', () => {
  for (const id of [undefined, null, '', 'AGNES', 'raccoon', 'u2', 'constructor', 'hasOwnProperty']) {
    assert.equal(apikeyProvider(id), undefined, `id=${String(id)}`)
  }
})

test('两个 spec 的静态字段', () => {
  assert.deepEqual(
    {
      id: agnes.id, title: agnes.title, endpoint: agnes.endpoint, chatPath: agnes.chatPath,
      baseUrl: agnes.baseUrl, credentialRef: agnes.credentialRef,
    },
    {
      id: 'agnes', title: 'Agnes', endpoint: 'https://api.agnes-ai.cn', chatPath: '/v1/chat/completions',
      baseUrl: 'https://api.agnes-ai.cn/v1', credentialRef: 'UNIFIED_ROUTER_AGNES_API_KEY',
    },
  )
  assert.deepEqual(
    {
      id: unisound.id, title: unisound.title, endpoint: unisound.endpoint, chatPath: unisound.chatPath,
      baseUrl: unisound.baseUrl, credentialRef: unisound.credentialRef,
    },
    {
      id: 'unisound', title: '云知声', endpoint: 'https://maas-api.unisound.com', chatPath: '/v1/chat/completions',
      baseUrl: 'https://maas-api.unisound.com/v1', credentialRef: 'UNIFIED_ROUTER_UNISOUND_API_KEY',
    },
  )
})

test('Agnes catalog.request：URL 与 Bearer 头；next 恒 undefined', () => {
  assert.deepEqual(agnes.catalog.request('KEY-1'), {
    url: 'https://api.agnes-ai.cn/v1/models',
    headers: { authorization: 'Bearer KEY-1' },
  })
  assert.equal(agnes.catalog.next({ has_more: true, last_id: 'x' }), undefined)
  assert.equal(agnes.catalog.next({ data: [] }), undefined)
  assert.equal(agnes.catalog.next(undefined), undefined)
})

test('Agnes parse：规格合并、图片/视频与无端点决策模型过滤、免费/付费区分、去重', () => {
  const rows = agnes.catalog.parse({ data: [
    { id: 'agnes-2.5-flash', supported_endpoint_types: ['chat'] },
    { id: 'agnes-image-pro' },
    { id: 'agnes-video-x' },
    { id: 'agnes-sys1-1.0', supported_endpoint_types: [] }, // 非聊天决策模型：过滤
    { id: 'agnes-3.0-flash' },
    { id: 'agnes-3.0-pro' },
    { id: 'agnes-2.5-pro' },
    { id: 'agnes-2.5-pro-beta' },
    { id: 'agnes-2.5-pro-alpha' },
    { id: 'agnes-2.5-pro-theta' },
    { id: 'agnes-9.9-new' },     // 表外新 id：不编造规格
    { id: 'agnes-2.5-flash' },   // 重复 id 去重（保留首个）
  ] })
  assert.deepEqual(rows.map(row => row.id), [
    'agnes-2.5-flash', 'agnes-3.0-flash', 'agnes-3.0-pro', 'agnes-2.5-pro',
    'agnes-2.5-pro-beta', 'agnes-2.5-pro-alpha', 'agnes-2.5-pro-theta', 'agnes-9.9-new',
  ])
  assert.deepEqual(rows[0], {
    id: 'agnes-2.5-flash', name: 'Agnes 2.5 Flash', context: 524_288, output: 65_536,
    attachment: true, reasoning: true, efforts: AGNES_EFFORTS, defaultEffort: 'off', free: true,
  })
  assert.equal(rows.find(entry => entry.id === 'agnes-3.0-flash').free, true)
  // 官方 2026-12 文档：agnes-3.0-pro 最大输出 256K（其余 Pro 仍 65,536）。
  assert.equal(rows.find(row => row.id === 'agnes-3.0-pro').output, 262_144)
  for (const id of ['agnes-2.5-pro', 'agnes-2.5-pro-beta', 'agnes-2.5-pro-alpha']) {
    const row = rows.find(entry => entry.id === id)
    assert.equal(row.context, 1_048_576, id)
    assert.equal(row.output, 65_536, id)
    assert.equal(row.attachment, true, id)
    assert.equal(row.reasoning, true, id)
    assert.equal(row.paidOnly, true, id)
  }
  // theta：官方文档明确支持「文本 + 公开图像 URL」；上下文/输出未给值，记 0。表外新 id 不假设图片输入。
  const theta = rows.find(row => row.id === 'agnes-2.5-pro-theta')
  assert.equal(theta.context, 0)
  assert.equal(theta.output, 0)
  assert.equal(theta.attachment, true)
  assert.equal(theta.name, 'Agnes 2.5 Pro Theta')
  const fresh = rows.find(row => row.id === 'agnes-9.9-new')
  assert.equal(fresh.context, 0)
  assert.equal(fresh.output, 0)
  assert.equal(fresh.attachment, false)
  // 表外 id 也要有可读展示名（模型选择器按 name 显示，回落裸 id 会让选择器
  // 出现 `agnes-9.9-new` 这种技术串）。
  assert.equal(fresh.name, 'Agnes 9.9 New')
  // 所有聊天文本模型统一思考档位（实测 reasoning_effort，默认关思考）。
  assert.ok(rows.every(row => row.reasoning === true))
  assert.ok(rows.every(row => assert.deepEqual(row.efforts, AGNES_EFFORTS) === undefined))
  assert.ok(rows.every(row => row.defaultEffort === 'off'))
})

test('Agnes parse：坏形状返回 []，坏条目跳过', () => {
  for (const bad of [undefined, null, 'x', 42, [], { data: 'x' }, { data: {} }, { data: null }]) {
    assert.deepEqual(agnes.catalog.parse(bad), [], JSON.stringify(bad))
  }
  const longId = 'a'.repeat(257)
  assert.deepEqual(agnes.catalog.parse({ data: [
    { id: '' }, { id: longId }, { id: 12 }, 'not-object', null, {}, { id: 'agnes-ok' },
  ] }).map(row => row.id), ['agnes-ok'])
  assert.equal(agnes.catalog.parse({ data: [{ id: 'a'.repeat(256) }] }).length, 1, '256 字符 id 合法')
})

test('Agnes effortBody：off→none、有效档直发、其他 undefined', () => {
  const row = agnes.fallback[0]
  assert.deepEqual(agnes.effortBody('off', row), { reasoning_effort: 'none' })
  for (const effort of ['low', 'medium', 'high']) {
    assert.deepEqual(agnes.effortBody(effort, row), { reasoning_effort: effort })
  }
  for (const effort of [undefined, 'none', 'minimal', 'xhigh', 'max', 'banana', '']) {
    assert.equal(agnes.effortBody(effort, row), undefined, `effort=${String(effort)}`)
  }
  // 绝不使用 thinking:{type:'disabled'}（实测关不掉思考）。
  assert.equal(JSON.stringify(agnes.effortBody('off', row)).includes('thinking'), false)
})

test('Agnes balance：两个请求、分换算、unlimited 阈值、缺字段与错误信封 null', () => {
  const requests = agnes.balance.requests('KEY-2')
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0], {
    url: 'https://api.agnes-ai.cn/v1/dashboard/billing/subscription',
    headers: { authorization: 'Bearer KEY-2', accept: 'application/json' },
  })
  assert.deepEqual(requests[1], {
    url: 'https://api.agnes-ai.cn/v1/dashboard/billing/usage',
    headers: { authorization: 'Bearer KEY-2', accept: 'application/json' },
  })
  // total_usage 是「分」（OpenAI 账单口径），hard_limit_usd 字段名沿用 OpenAI，但中国站按人民币计价。
  assert.deepEqual(
    agnes.balance.parse([{ hard_limit_usd: 50 }, { total_usage: 12345 }]),
    { used: 123.45, limit: 50, unlimited: false, unit: 'CNY' },
  )
  // 1000 万是有限额度（旧阈值误判无限）；实测无限标记是 1 亿。
  assert.deepEqual(
    agnes.balance.parse([{ hard_limit_usd: 10_000_000 }, { total_usage: 100 }]),
    { used: 1, limit: 10_000_000, unlimited: false, unit: 'CNY' },
  )
  assert.deepEqual(
    agnes.balance.parse([{ hard_limit_usd: 100_000_000 }, { total_usage: 0 }]),
    { used: 0, limit: null, unlimited: true, unit: 'CNY' },
  )
  assert.equal(agnes.balance.parse([{ hard_limit_usd: 99_999_999 }, { total_usage: 0 }]).unlimited, false)
  // 带 error 的 200 信封、负数不是读数。
  assert.equal(agnes.balance.parse([{ error: { message: 'x' }, hard_limit_usd: 50 }, { total_usage: 1 }]), null)
  assert.equal(agnes.balance.parse([{ hard_limit_usd: 50 }, { total_usage: -1 }]), null)
  assert.equal(agnes.consoleQuota.expiredCodes.includes('521'), false, '521 是源站故障，不是会话失效')
  for (const bad of [
    undefined, null, [], [{}, {}], [null, null],
    [{ hard_limit_usd: '50' }, { total_usage: 1 }],
    [{ hard_limit_usd: 50 }, { total_usage: 'x' }],
    [{ hard_limit_usd: Number.NaN }, { total_usage: 1 }],
    [{ hard_limit_usd: 50 }, { total_usage: Number.POSITIVE_INFINITY }],
    [{ hard_limit_usd: 50 }],
  ]) {
    assert.equal(agnes.balance.parse(bad), null, JSON.stringify(bad))
  }
})

test('Agnes fallback：七个确认存在的文本模型，字段与 parse 一致', () => {
  assert.deepEqual(agnes.fallback.map(row => row.id), [
    'agnes-2.5-flash', 'agnes-3.0-flash', 'agnes-3.0-pro', 'agnes-2.5-pro',
    'agnes-2.5-pro-beta', 'agnes-2.5-pro-alpha', 'agnes-2.5-pro-theta',
  ])
  const parsed = Object.fromEntries(
    agnes.catalog.parse({ data: agnes.fallback.map(row => ({ id: row.id })) }).map(row => [row.id, row]),
  )
  assert.deepEqual(Object.fromEntries(agnes.fallback.map(row => [row.id, row])), parsed)
  assert.equal(agnes.fallback.find(row => row.id === 'agnes-3.0-flash').name, 'Agnes 3.0 Flash')
  assert.equal(agnes.fallback.find(row => row.id === 'agnes-2.5-pro-theta').context, 0)
})

test('云知声 catalog.request：固定分页 URL、游标拼接，只发 Bearer（官方：二选一）', () => {
  assert.deepEqual(unisound.catalog.request('KEY-3'), {
    url: 'https://maas-api.unisound.com/anthropic/v1/models?limit=1000',
    headers: { authorization: 'Bearer KEY-3' },
  })
  const paged = unisound.catalog.request('KEY-3', 'model id/1')
  assert.equal(paged.url, 'https://maas-api.unisound.com/anthropic/v1/models?limit=1000&after_id=model%20id%2F1')
  assert.deepEqual(paged.headers, { authorization: 'Bearer KEY-3' })
})

test('云知声 parse：字段映射、校验、去重', () => {
  const rows = unisound.catalog.parse({ data: [
    { id: 'u2-flash', display_name: '宇视 U2 Flash', context_window: 1_048_576, max_output: 131_072 },
    { id: 'u2', display_name: 'U2', context_window: 262_144, max_output: 65_536 },
    { id: 'u2-med', context_window: 128_000, max_output: 32_768 }, // 缺 display_name → 用 id
    { id: 'u2-radimed', display_name: 'U2 RadiMed', context_window: 0, max_output: -1 },
    { id: 'doubao-seed-1-6', display_name: '豆包', context_window: 'x', max_output: 1.5 }, // 非正整数 → 0
    { id: 'u2-flash' }, // 去重
    { id: '' }, { id: 'x'.repeat(257) }, { id: 9 }, 'junk', {},
  ], has_more: false })
  assert.deepEqual(rows.map(row => row.id), ['u2-flash', 'u2', 'u2-med', 'u2-radimed', 'doubao-seed-1-6'])
  const flash = rows[0]
  assert.equal(flash.name, '宇视 U2 Flash')
  assert.equal(flash.context, 1_048_576)
  assert.equal(flash.output, 131_072)
  assert.equal(rows.find(row => row.id === 'u2-med').name, 'u2-med')
  assert.equal(rows.find(row => row.id === 'u2-radimed').context, 0)
  assert.equal(rows.find(row => row.id === 'u2-radimed').output, 0)
  const doubao = rows.find(row => row.id === 'doubao-seed-1-6')
  assert.equal(doubao.context, 0)
  assert.equal(doubao.output, 0)
  // 官方模型页「输入模态」声明：u2-flash / u2-med 为「文本、图片」，
  // u2-radimed 为影像与文本混合输入；u2 只声明文本输入。
  // u2 系列按官方文档；转售第三方模型按「同 id 在其它渠道上游目录的声明」
  //（大小写归一）。未列出的保守判不支持。
  assert.deepEqual(rows.filter(row => row.attachment).map(row => row.id), ['u2-flash', 'u2-med', 'u2-radimed'])
  // 转售第三方模型按 pi-ai 内置目录（@earendil-works/pi-ai providers/data）逐 provider
  // 全票判定；大小写归一后匹配。
  const cross = unisound.catalog.parse({ data: [
    { id: 'Qwen3.8-Max', context_window: 1_048_576, max_output: 131_072 },
    { id: 'qwen3.7-plus', context_window: 1_048_576, max_output: 131_072 },
    { id: 'glm-5.3-flash', context_window: 1_048_576, max_output: 131_072 },
    { id: 'doubao-seed-2.1-turbo', context_window: 262_144, max_output: 262_144 },
    { id: 'GLM-5.3', context_window: 1_048_576, max_output: 131_072 },
    { id: 'deepseek-v4-pro', context_window: 1_048_576, max_output: 393_216 },
    { id: 'qwen3.7-max', context_window: 1_048_576, max_output: 131_072 },
    { id: 'hy3', context_window: 262_144, max_output: 131_072 },
  ] })
  assert.equal(cross.find(r => r.id === 'Qwen3.8-Max').attachment, true, '大小写归一到 pi-ai 判定')
  assert.equal(cross.find(r => r.id === 'qwen3.7-plus').attachment, true)
  // pi-ai 无条目时按官方文档：阿里云百炼「原生视觉语言模型」，输入 Image/Text/Video。
  assert.equal(unisound.catalog.parse({ data: [{ id: 'Qwen3.6-35B-A3B' }] })[0].attachment, true)
  assert.equal(cross.find(r => r.id === 'glm-5.3-flash').attachment, true, 'pi-ai 多数 provider 判支持')
  assert.equal(cross.find(r => r.id === 'doubao-seed-2.1-turbo').attachment, true, '无 pi-ai 条目时按渠道上游声明')
  // pi-ai 全部 provider 判纯文本的模型不得放开（WorkBuddy 声明支持也不改云知声口径）。
  for (const id of ['GLM-5.3', 'deepseek-v4-pro', 'qwen3.7-max', 'hy3'])
    assert.equal(cross.find(r => r.id === id).attachment, false, id + ' 应判纯文本')
  assert.deepEqual(doubao.efforts, [])
  assert.equal(doubao.reasoning, false)
  for (const bad of [undefined, null, 'x', [], { data: {} }, { data: 'list' }]) {
    assert.deepEqual(unisound.catalog.parse(bad), [], JSON.stringify(bad))
  }
})

test('云知声 u2 系列思考档位', () => {
  const catalog = unisound.catalog.parse({ data: [
    { id: 'u2-flash' }, { id: 'u2' }, { id: 'u2-med' }, { id: 'u2-radimed' }, { id: 'kimi-k2' },
  ] })
  // 官方 reasoning_effort 表：u2 / u2-flash 支持 none…max 全部七档；u2-med 仅 none/low/medium/high。
  for (const id of ['u2-flash', 'u2']) {
    const row = catalog.find(entry => entry.id === id)
    assert.deepEqual(row.efforts, UNISOUND_EFFORTS, id)
    assert.equal(row.defaultEffort, 'high', id)
    assert.equal(row.reasoning, true, id)
  }
  assert.deepEqual(catalog.find(entry => entry.id === 'u2-med').efforts, ['off', 'low', 'medium', 'high'])
  assert.equal(unisound.normalizeEffort, undefined, 'max 是 u2 的独立档位，不再迁移成 xhigh')
  // u2-radimed 默认关闭且不支持开启。
  const radimed = catalog.find(row => row.id === 'u2-radimed')
  assert.deepEqual(radimed.efforts, [])
  assert.equal(radimed.reasoning, false)
  // 其余模型不确认就不声明。
  const kimi = catalog.find(row => row.id === 'kimi-k2')
  assert.deepEqual(kimi.efforts, [])
  assert.equal(kimi.reasoning, false)
})

test('云知声 catalog.next：has_more+last_id 才翻页', () => {
  assert.equal(unisound.catalog.next({ has_more: true, last_id: 'u2' }), 'u2')
  for (const json of [
    undefined, null, 'x', {},
    { has_more: false, last_id: 'u2' },
    { has_more: true },
    { has_more: true, last_id: '' },
    { has_more: true, last_id: 7 },
    { has_more: 'true', last_id: 'u2' },
  ]) {
    assert.equal(unisound.catalog.next(json), undefined, JSON.stringify(json))
  }
})

test('云知声 effortBody：只在行档位表内发 reasoning_effort', () => {
  const u2 = unisound.fallback.find(row => row.id === 'u2')
  assert.deepEqual(unisound.effortBody('off', u2), { reasoning_effort: 'none' })
  for (const effort of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    assert.deepEqual(unisound.effortBody(effort, u2), { reasoning_effort: effort })
  }
  for (const effort of [undefined, 'banana', 'none']) {
    assert.equal(unisound.effortBody(effort, u2), undefined, `effort=${String(effort)}`)
  }
  // 无思考档位的行（含兜底表外模型）任何档位都不发。
  const radimed = unisound.fallback.find(row => row.id === 'u2-radimed')
  for (const effort of ['off', 'low', 'high']) {
    assert.equal(unisound.effortBody(effort, radimed), undefined)
  }
  assert.equal(unisound.effortBody('low'), undefined)
  assert.equal(unisound.effortBody('low', {}), undefined)
})

test('云知声 fallback：四个官方确认的 u2 模型取官方规格；无余额接口', () => {
  assert.deepEqual(unisound.fallback.map(row => row.id), ['u2-flash', 'u2', 'u2-med', 'u2-radimed'])
  const flash = unisound.fallback[0]
  assert.equal(flash.context, 1_048_576) // 官方产品页：上下文 1M
  assert.equal(flash.output, 262_144)    // 1118 官方规格：最大输出 256K
  const u2 = unisound.fallback[1]
  // 上游目录真值（2026-11-23 真实 Key 拉取），优先于第三方转述的 163K/65K
  assert.equal(u2.context, 160_000)
  assert.equal(u2.output, 64_000)
  const med = unisound.fallback[2]
  assert.equal(med.context, 262_144)
  assert.equal(med.output, 0, '上游 max_output 为 null，记 0 不编造')
  const radimed = unisound.fallback[3]
  assert.equal(radimed.context, 40_960, '上游目录真值')
  assert.equal(radimed.output, 0, '上游 max_output 为 null')
  assert.deepEqual(unisound.fallback.filter(row => row.attachment).map(row => row.id), ['u2-flash', 'u2-med', 'u2-radimed'])
  assert.equal(unisound.balance, null)
})

test('云知声断网时沿用旧目录并修正图片标记', () => {
  const source = { id: 'u2-flash', name: '缓存名称', attachment: false, context: 1048576, output: 131072 }
  assert.deepEqual(unisound.catalog.restore(source), { ...source, attachment: true })
  // u2-med 官方声明支持图片：旧缓存里 attachment=false 也要按当前声明修正。
  assert.equal(unisound.catalog.restore({ ...source, id: 'u2-med', attachment: false }).attachment, true)
  // u2 只声明文本输入：旧缓存里的 true 同样按当前声明修正。
  assert.equal(unisound.catalog.restore({ ...source, id: 'u2', attachment: true }).attachment, false)
})

test('分渠道默认输出上限：只在上游缺输出规格时生效，上游有值不覆盖', async () => {
  const { createApiKeyModelSettings } = await import('../lib/apikey-models.js')
  const remote = [
    // 上游给了真实规格 → 必须用上游值，即使配了默认上限
    { id: 'u2-flash', name: 'U2 Flash', context: 1_048_576, output: 262_144, attachment: true, efforts: [], defaultEffort: undefined },
    // 上游 max_output 为 null → 用渠道默认上限（受上下文约束）
    { id: 'u2-med', name: 'U2 Med', context: 262_144, output: 0, attachment: true, efforts: [], defaultEffort: undefined },
    // 上下文比配置值小时取上下文
    { id: 'small', name: 'Small', context: 40_960, output: 0, attachment: false, efforts: [], defaultEffort: undefined },
  ]
  const none = await createApiKeyModelSettings(null, 'unisound').list(remote)
  assert.equal(none.find(r => r.id === 'u2-med').maxOutputLength, 32_768, '未配置时按上下文推导')
  const capped = await createApiKeyModelSettings(null, 'unisound', { defaultMaxOutput: () => 131_072 }).list(remote)
  // 上游声明的输出是「能力上限」；默认预算按窗口级别取合理档（1M 级 → 128K），不用最大值。
  assert.equal(capped.find(r => r.id === 'u2-flash').maxOutputLength, 131_072, '上游声明只作上限，默认取窗口级别合理值')
  // 渠道默认配置同样受窗口级别上限约束（256K 窗口 → 64K 档）。
  assert.equal(capped.find(r => r.id === 'u2-med').maxOutputLength, 65_536, '上游缺失时用渠道默认并按 1/4 收口')
  // modelTokenBudget 始终保留「输出 < 上下文」的保护，故取 context - 1。
  assert.equal(capped.find(r => r.id === 'small').maxOutputLength, 10_240, '不超过上下文窗口的 1/4')
  // 设置清除后回到推导
  const cleared = await createApiKeyModelSettings(null, 'unisound', { defaultMaxOutput: () => undefined }).list(remote)
  assert.equal(cleared.find(r => r.id === 'u2-med').maxOutputLength, 32_768)
})

/* --------------------- 百度千帆 Token Plan 个人版 --------------------- */

test('千帆 Token Plan：静态字段、目录解析、思考参数方言与限流/耗尽区分', async () => {
  const qianfan = apikeyProvider('qianfan')
  assert.equal(qianfan.endpoint, 'https://qianfan.baidubce.com')
  assert.equal(qianfan.baseUrl, 'https://qianfan.baidubce.com/v2/tokenplan/personal')
  assert.equal(qianfan.chatPath, '/v2/tokenplan/personal/chat/completions')
  assert.equal(qianfan.credentialRef, 'UNIFIED_ROUTER_QIANFAN_API_KEY')
  assert.equal(qianfan.consoleCredentialRef, 'UNIFIED_ROUTER_QIANFAN_CONSOLE')
  assert.equal(qianfan.catalog.fallbackOnEmpty, true)
  const req = qianfan.catalog.request('bce-v3/test')
  assert.equal(req.url, 'https://qianfan.baidubce.com/v2/tokenplan/personal/models')
  assert.equal(req.headers.authorization, 'Bearer bce-v3/test')
  const parsed = qianfan.catalog.parse({ data: [{ id: 'ernie-5.5-flash-preview' }, { id: 'deepseek-v4.1-flash-1017' }, { id: 'glm-5.3' }, { id: 'unlimited-ocr-2' }, { id: 'ernie-5.5-flash-preview' }] })
  assert.deepEqual(parsed.map(r => r.id), ['ernie-5.5-flash-preview', 'deepseek-v4.1-flash-1017', 'glm-5.3'])
  assert.equal(parsed[0].context, 1_000_000)
  assert.equal(parsed[1].attachment, true)
  assert.equal(parsed[2].attachment, false)
  // 思考方言：DeepSeek V4 带 reasoning_effort，GLM-5.2 两态 thinking，GLM-5.3 仅支持开启。
  const ds = qianfan.fallback.find(r => r.id === 'deepseek-v4-pro')
  assert.deepEqual(qianfan.effortBody('off', ds), { thinking: { type: 'disabled' } })
  assert.deepEqual(qianfan.effortBody('max', ds), { thinking: { type: 'enabled' }, reasoning_effort: 'max' })
  const glm52 = qianfan.fallback.find(r => r.id === 'glm-5.2')
  assert.deepEqual(qianfan.effortBody('high', glm52), { thinking: { type: 'enabled' } })
  assert.deepEqual(qianfan.effortBody('off', glm52), { thinking: { type: 'disabled' } })
  const glm53 = qianfan.fallback.find(r => r.id === 'glm-5.3')
  assert.equal(qianfan.effortBody('off', glm53), undefined)
  assert.deepEqual(qianfan.effortBody('high', glm53), { thinking: { type: 'enabled' } })
  // 429 区分限流与月额度耗尽
  const { detectApiKeyRateLimit } = await import('../lib/apikey-quota.js')
  const rateLimited = await detectApiKeyRateLimit(qianfan, new Response(
    JSON.stringify({ error: { code: 'token_plan_person_rate_limit_exceeded', type: 'rate_limit_exceeded' } }),
    { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '15' } },
  ), 1_000_000)
  assert.equal(rateLimited?.reason, 'rpm')
  assert.equal(rateLimited?.until, 1_015_000)
  const exhausted = await detectApiKeyRateLimit(qianfan, new Response(
    JSON.stringify({ error: { code: 'token_quota_exceeded', type: 'quota_exceeded' } }),
    { status: 429, headers: { 'content-type': 'application/json' } },
  ), 1_000_000)
  assert.equal(exhausted, null, '月度额度用尽不得识别为短时限流')
})

test('千帆控制台额度：跳过已释放套餐、支持积分制与 Token 制、不外泄响应里的 apiKey', async () => {
  const { readApiKeyQuota } = await import('../lib/apikey-quota.js')
  const { projectApiKeyQuota } = await import('../lib/apikey-quota-projection.js')
  const qianfan = apikeyProvider('qianfan')
  const futureIso = new Date(Date.now() + 10 * 86_400_000).toISOString()
  const creditQuota = await readApiKeyQuota(qianfan, async req => {
    assert.equal(req.url, 'https://console.bce.baidu.com/api/qianfan/charge/tokenPlanPersonal/resource')
    assert.equal(req.headers['x-requested-with'], 'XMLHttpRequest')
    return {
      success: true,
      status: 200,
      result: {
        items: [
          { resourceStatus: 'Released', billingMode: 'credit', usedCredits: '6600', totalCredits: '6600', expiresAt: '2026-01-01 00:00:00', apiKey: 'SECRET-OLD' },
          { resourceStatus: 'Running', billingMode: 'credit', usedCredits: '1500', totalCredits: '11500', expiresAt: futureIso, apiKey: 'SECRET-KEY-NEVER-LEAK' },
        ],
      },
    }
  }, undefined, {}, 'BDUSS=fake-cookie')
  assert.equal(creditQuota.status, 'ready')
  const projected = projectApiKeyQuota(creditQuota)
  assert.equal(projected.windows.length, 1)
  assert.equal(projected.windows[0].id, 'monthly-credits')
  assert.equal(projected.windows[0].used, 1500)
  assert.equal(projected.windows[0].limit, 11500)
  assert.equal(projected.windows[0].remaining, 10000)
  assert.ok(projected.windows[0].resetInMs > 9 * 86_400_000)
  assert.doesNotMatch(JSON.stringify(projected), /SECRET-KEY-NEVER-LEAK/)
  // Token 制回落到 monthly-tokens
  const tokenQuota = await readApiKeyQuota(qianfan, async () => ({
    success: true,
    result: { items: [{ resourceStatus: 'Running', billingMode: 'token', usedTokens: 2_000_000, totalTokens: 42_000_000, expiresAt: futureIso }] },
  }), undefined, {}, 'BDUSS=fake-cookie')
  assert.equal(projectApiKeyQuota(tokenQuota).windows[0].id, 'monthly-tokens')
  assert.equal(projectApiKeyQuota(tokenQuota).windows[0].remaining, 40_000_000)
  // 登录验证回调
  assert.equal(await qianfan.consoleLogin.verify('BDUSS=ok', async () => ({ success: true, result: { items: [] } })), true)
  assert.equal(await qianfan.consoleLogin.verify('BDUSS=bad', async () => ({ success: false })), false)
})

/* --------------------- 阿里云百炼 Token Plan --------------------- */

test('阿里云百炼 Token Plan：静态字段、过滤非聊天模型与思考方言', async () => {
  const bailian = apikeyProvider('bailian')
  assert.equal(bailian.endpoint, 'https://token-plan.cn-beijing.maas.aliyuncs.com')
  assert.equal(bailian.baseUrl, 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')
  assert.equal(bailian.chatPath, '/compatible-mode/v1/chat/completions')
  assert.equal(bailian.credentialRef, 'UNIFIED_ROUTER_BAILIAN_API_KEY')
  assert.equal(bailian.consoleCredentialRef, 'UNIFIED_ROUTER_BAILIAN_CONSOLE')
  const parsed = bailian.catalog.parse({
    data: [
      { id: 'qwen4-max' }, { id: 'qwen3.8-flash' }, { id: 'qwen-image-3.0-pro' },
      { id: 'qwen-audio-3.0-tts-plus' }, { id: 'wan2.7-image-pro' }, { id: 'happyhorse-1.1-t2v' },
      { id: 'happywan' }, { id: 'glm-5.4' }, { id: 'glm-5.3' },
      { id: 'decision-model-preview' }, { id: 'qwen-image-4.0-hypothetical' }, { id: 'future-chat-model' },
    ],
  })
  // 官方支持模型名单是白名单：只有名单内「文本生成」模型发布，名单外一律丢弃
  // （图片/视频/语音/决策模型，以及上游误暴露的未知 id）。
  assert.deepEqual(parsed.map(r => r.id), ['qwen4-max', 'qwen3.8-flash', 'glm-5.4', 'glm-5.3'])
  assert.equal(parsed[0].attachment, true)
  // glm-5.4：官方支持图片输入（旧表缺这一条时按无图发布）。
  assert.equal(parsed[2].attachment, true)
  // `happywan` 是视频生成模型（官方支持模型表；2026-12-08 目录缓存真拉），不在名单 → 过滤；
  // 读磁盘缓存时也过一遍，旧缓存里的被过滤行不得复活。
  assert.equal(bailian.catalog.restore({ id: 'happywan', name: 'happywan' }), null)
  assert.equal(bailian.catalog.restore({ id: 'happyhorse-1.1-t2v', name: 'x' }), null)
  assert.equal(bailian.catalog.restore({ id: 'future-chat-model', name: 'Future' }), null)
  assert.deepEqual(bailian.catalog.restore({ id: 'qwen4-max', name: 'Qwen4 Max' }),
    { id: 'qwen4-max', name: 'Qwen4 Max' })
  // 思考方言：Qwen4/3.8/DS-V4 带 enable_thinking + reasoning_effort；GLM-5.3 仅开启；GLM-5.2/Qwen3.7 两态；auto 不发。
  const qwen4 = bailian.fallback.find(r => r.id === 'qwen4-max')
  assert.deepEqual(bailian.effortBody('off', qwen4), { enable_thinking: false })
  assert.deepEqual(bailian.effortBody('high', qwen4), { enable_thinking: true, reasoning_effort: 'high' })
  assert.deepEqual(bailian.effortBody('xhigh', qwen4), { enable_thinking: true, reasoning_effort: 'xhigh' })
  const glm53 = bailian.fallback.find(r => r.id === 'glm-5.3')
  // 官方 2026-12 表：GLM-5.3 low/high/max、默认 max，始终思考。
  assert.deepEqual(glm53.efforts, ['low', 'high', 'max'])
  assert.deepEqual(bailian.effortBody('max', glm53), { enable_thinking: true, reasoning_effort: 'max' })
  assert.equal(bailian.effortBody('off', glm53), undefined, '实测 glm-5.3 发 enable_thinking:false 回 HTTP 400')
  const glm52 = bailian.fallback.find(r => r.id === 'glm-5.2')
  assert.deepEqual(bailian.effortBody('off', glm52), { enable_thinking: false })
  assert.deepEqual(glm52.efforts, ['off', 'high', 'max'])
  // Qwen3.8：low/medium/xhigh 是实际档位（high/max 映射 xhigh，不另列）。
  assert.deepEqual(bailian.fallback.find(r => r.id === 'qwen3.8-max').efforts, ['off', 'low', 'medium', 'xhigh'])
  // DeepSeek V4.1 Flash：low/high/max（旧表的 xhigh 实际映射到 high）。
  assert.deepEqual(bailian.fallback.find(r => r.id === 'deepseek-v4.1-flash').efforts, ['off', 'low', 'high', 'max'])
  // qwen4-max 关思考时输出夹到非思考上限 131,072。
  assert.deepEqual(bailian.requestBody({ model: 'qwen4-max', max_tokens: 262144 }, qwen4, 'off'), { model: 'qwen4-max', max_tokens: 131072 })
  assert.deepEqual(bailian.requestBody({ model: 'qwen4-max', max_tokens: 262144 }, qwen4, 'high'), { model: 'qwen4-max', max_tokens: 262144 })
  // Qwen3.7 Max 规格（官方 1M / 131,072）。
  assert.equal(bailian.fallback.find(r => r.id === 'qwen3.7-max').output, 131072)
  const auto = bailian.fallback.find(r => r.id === 'auto')
  assert.equal(bailian.effortBody('high', auto), undefined)
})

test('阿里云百炼 429：按 message 区分每分钟 Token 限流与真正的额度用尽', async () => {
  const { detectApiKeyRateLimit } = await import('../lib/apikey-quota.js')
  const bailian = apikeyProvider('bailian')
  const now = 1_800_000_000_000
  // 实测原文（顶层信封，非 error 包裹）：锚点 #token-limit 与措辞都指向 TPM 限流，
  // 但错误码却叫 insufficient_quota —— 不得据此报「额度已用尽」。
  const throttled = new Response(JSON.stringify({
    message: 'Allocated quota exceeded, please increase your quota limit. For details, see: https://www.alibabacloud.com/help/en/model-studio/error-code#token-limit',
    id: 'dacc8047-6976-9b04-b0d3-f1302b5010d5',
    type: 'insufficient_quota',
    code: 'insufficient_quota',
  }), { status: 429, headers: { 'content-type': 'application/json' } })
  assert.deepEqual(await detectApiKeyRateLimit(bailian, throttled, now),
    { reason: 'tpm', until: now + 60_000, estimated: true })
  // 带 Retry-After 时用上游给的等待时间。
  const withRetry = new Response(JSON.stringify({
    message: 'Allocated quota exceeded, please increase your quota limit. #token-limit', code: 'insufficient_quota',
  }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '9' } })
  assert.deepEqual(await detectApiKeyRateLimit(bailian, withRetry, now),
    { reason: 'tpm', until: now + 9_000, estimated: false })
  // OpenAI 兼容信封同样能取到码与消息。
  const nested = new Response(JSON.stringify({
    error: { code: 'insufficient_quota', type: 'insufficient_quota', message: 'Allocated quota exceeded, please increase your quota limit. #token-limit' },
  }), { status: 429, headers: { 'content-type': 'application/json' } })
  assert.deepEqual(await detectApiKeyRateLimit(bailian, nested, now),
    { reason: 'tpm', until: now + 60_000, estimated: true })
  // 真正的额度用尽：免费额度消耗完，message 不指向限流 → 不当作可重试限流。
  const exhausted = new Response(JSON.stringify({
    code: 'AllocationQuota.FreeTierOnly',
    message: 'The free tier of the model has been exhausted. Please disable the "use free tier only" mode.',
  }), { status: 429, headers: { 'content-type': 'application/json' } })
  assert.equal(await detectApiKeyRateLimit(bailian, exhausted, now), null)
  // 自定义的 RPM 显式码走 rpm。
  const rpm = new Response(JSON.stringify({ code: 'Throttling.RateQuota', message: 'Requests rate limit exceeded' }),
    { status: 429, headers: { 'content-type': 'application/json' } })
  assert.equal((await detectApiKeyRateLimit(bailian, rpm, now))?.reason, 'rpm')
})

test('通用正文判据：没有渠道专属词表时也能把「每分钟限流」与「真额度用尽」分开', async () => {
  const { detectApiKeyRateLimit } = await import('../lib/apikey-quota.js')
  const now = 1_800_000_000_000
  const stepfun = apikeyProvider('stepfun') // 未声明 throttlePattern，走默认词表
  const make = (payload, status = 429) => new Response(JSON.stringify(payload),
    { status, headers: { 'content-type': 'application/json' } })
  // 与限流同码但正文说「每分钟 / rate limit」：判限流，不报额度用尽。
  for (const message of [
    'Rate limit exceeded, please try again later.',
    'You exceeded your current quota, per-minute token limit reached, retry in 20s.',
    'Too many requests, slow down.',
    '请求速率超限：每分钟 Token 数已达上限，请稍后重试。',
    '频率限制：请求过于频繁。',
  ]) {
    const hit = await detectApiKeyRateLimit(stepfun, make({ error: { code: 'insufficient_quota', message } }), now)
    assert.equal(hit?.reason, 'tpm', `应判限流：${message}`)
  }
  // 真额度/余额用尽：即使同一个码，也不能当成可重试限流。
  for (const message of [
    'Insufficient balance, please top up your account.',
    'credit_balance_exhausted',
    'Budget has been exceeded! Current cost: 1.2, Max budget: 1.0',
    '余额不足，请充值后重试。',
    'The free tier of the model has been exhausted.',
  ]) {
    assert.equal(await detectApiKeyRateLimit(stepfun, make({ error: { code: 'insufficient_quota', message } }), now), null,
      `应判耗尽：${message}`)
  }
  // 无正文时保持原语义：不猜，交给额度面板。
  assert.equal(await detectApiKeyRateLimit(stepfun, make({ error: { code: 'insufficient_quota' } }), now), null)
  // 千帆的额度类码同样按正文分流。
  const qianfan = apikeyProvider('qianfan')
  assert.equal((await detectApiKeyRateLimit(qianfan,
    make({ error: { code: 'token_quota_exceeded', message: 'token rate limit per minute exceeded' } }), now))?.reason, 'tpm')
  assert.equal(await detectApiKeyRateLimit(qianfan,
    make({ error: { code: 'token_quota_exceeded', message: 'monthly quota exhausted, please upgrade' } }), now), null)
})

test('阿里云百炼控制台额度：两步 SEC_TOKEN + 网关查询（不含 switchAgent）、百分比窗口投影与过期识别', async () => {
  const { readApiKeyQuota } = await import('../lib/apikey-quota.js')
  const { projectApiKeyQuota } = await import('../lib/apikey-quota-projection.js')
  const bailian = apikeyProvider('bailian')
  const resetWeek = Date.now() + 3 * 86_400_000
  const resetMonth = Date.now() + 20 * 86_400_000
  const seen = []
  const quota = await readApiKeyQuota(bailian, async req => {
    seen.push(req)
    if (req.responseType === 'text') {
      assert.equal(req.url, 'https://bailian.console.aliyun.com/cn-beijing?tab=plan')
      return '<html><script>window.ALIYUN_CONSOLE_CONFIG = { SEC_TOKEN: "sec-tok-123" };</script></html>'
    }
    assert.equal(req.method, 'POST')
    assert.match(req.url, /^https:\/\/bailian-cs\.console\.aliyun\.com\/data\/api\.json\?action=BroadScopeAspnGateway/)
    const form = new URLSearchParams(req.body)
    assert.equal(form.get('sec_token'), 'sec-tok-123')
    assert.equal(form.get('region'), 'cn-beijing')
    const params = JSON.parse(form.get('params'))
    assert.equal(params.Api, 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage')
    assert.equal('switchAgent' in params.Data.cornerstoneParam, false, '不得硬编码账号私有 switchAgent')
    return {
      code: '200',
      successResponse: true,
      data: {
        DataV2: {
          data: {
            code: 'SUCCESS',
            success: true,
            data: {
              per1WeekPercentage: 0.331,
              per1WeekResetTime: resetWeek,
              per1MonthPercentage: 0.125,
              per1MonthResetTime: resetMonth,
            },
          },
        },
      },
    }
  }, undefined, {}, 'login_aliyunid_ticket=fake')
  assert.equal(seen.length, 2)
  assert.equal(quota.status, 'ready')
  const projected = projectApiKeyQuota(quota)
  assert.deepEqual(projected.windows.map(w => [w.id, w.used, w.limit, w.remaining]), [
    ['weekly-percent', 33.1, 100, 66.9],
    ['monthly-percent', 12.5, 100, 87.5],
  ])
  assert.ok(projected.windows[1].resetInMs > 19 * 86_400_000)
  // 无 SEC_TOKEN 或网关报 NotLogined 时判 expired
  const expiredNoToken = await readApiKeyQuota(bailian, async () => '<html>login page</html>', undefined, {}, 'cookie=expired')
  assert.equal(expiredNoToken.status, 'expired')
  const expiredGateway = await readApiKeyQuota(bailian, async req => req.responseType === 'text'
    ? 'SEC_TOKEN: "t"'
    : { code: '200', data: { errorCode: 'BailianGateway.Login.NotLogined' } }, undefined, {}, 'cookie=expired')
  assert.equal(expiredGateway.status, 'expired')
})

/* --------------------- 阶跃星辰 Step Plan --------------------- */

test('Step Plan：静态字段、非聊天模型过滤与三档 reasoning_effort 思考方言', () => {
  const stepfun = apikeyProvider('stepfun')
  assert.equal(stepfun.endpoint, 'https://api.stepfun.com')
  assert.equal(stepfun.baseUrl, 'https://api.stepfun.com/step_plan/v1')
  assert.equal(stepfun.chatPath, '/step_plan/v1/chat/completions')
  assert.equal(stepfun.credentialRef, 'UNIFIED_ROUTER_STEPFUN_API_KEY')
  // 套餐总额度用推理 Key 查（keyQuota）；控制台会话是可选增强（DeepSeek 专属池）。
  assert.equal(stepfun.consoleCredentialRef, 'UNIFIED_ROUTER_STEPFUN_CONSOLE')
  assert.equal(typeof stepfun.consoleLogin.verify, 'function')
  // 平台会话只经平台自己的 SSO 回调建立：入口必须是平台页，不能直开账号中心 /login（0.10.8 回归）。
  assert.equal(stepfun.consoleLogin.url, 'https://platform.stepfun.com/step-plan')
  assert.deepEqual(stepfun.consoleLogin.cookieUrls, ['https://platform.stepfun.com/'])
  assert.deepEqual(stepfun.consoleLogin.cookieDomains, ['platform.stepfun.com', 'stepfun.com'])
  // 不按 Cookie 名白名单筛：平台会话名字以 verify 为准。
  assert.equal(stepfun.consoleLogin.cookieNames, undefined)
  assert.equal(stepfun.consoleLogin.requiredCookie, undefined)
  assert.equal(stepfun.keyQuota.credential, 'apiKey')
  const parsed = stepfun.catalog.parse({
    data: [
      { id: 'step-5-preview' }, { id: 'step-3.7-flash' }, { id: 'step-router-v1' },
      { id: 'stepaudio-2.5-asr' }, { id: 'step-tts-mini' }, { id: 'step-1x-medium' },
    ],
  })
  // step-5-preview（2026-12-18）与 step-router-v1（2026-12-22）已在 Step Plan 停服：
  // 目录、兜底表与旧缓存恢复都不发布。
  assert.deepEqual(parsed.map(r => r.id), ['step-3.7-flash'])
  assert.equal(parsed[0].attachment, true)
  assert.equal(stepfun.fallback.some(row => ['step-5-preview', 'step-router-v1'].includes(row.id)), false)
  assert.equal(stepfun.catalog.restore({ id: 'step-5-preview' }), null)
  assert.equal(stepfun.catalog.restore({ id: 'step-router-v1' }), null)
  assert.deepEqual(stepfun.catalog.restore({ id: 'step-5' }), { id: 'step-5' })
  // 思考方言：low / medium / high 直发 reasoning_effort；未声明的档位不发。
  assert.deepEqual(stepfun.effortBody('high', parsed[0]), { reasoning_effort: 'high' })
  assert.equal(stepfun.effortBody('off', parsed[0]), undefined)
})

test('Step Plan 套餐额度：用推理 Key 查 /step_plan/v1/usage（不再需要控制台会话）', async () => {
  const { readApiKeyQuota } = await import('../lib/apikey-quota.js')
  const { projectApiKeyQuota } = await import('../lib/apikey-quota-projection.js')
  const stepfun = apikeyProvider('stepfun')
  const nowMs = Date.now()
  const quota = await readApiKeyQuota(stepfun, async req => {
    assert.equal(req.url, 'https://api.stepfun.com/step_plan/v1/usage')
    assert.equal(req.headers.authorization, 'Bearer sk-FAKESTEPKEY')
    return {
      schema_version: 1,
      observed_at_ms: nowMs,
      scope: 'personal_account',
      plan: { state: 'known', family: 'token', name: 'Token-Pro-季付-官方原价', subscription: { id: '68245', expires_at_ms: nowMs + 15 * 86400000 } },
      quota: {
        state: 'known', allowed: true, reason: null, windows: [],
        credit_buckets: [{ type: 'subscription', total: '8000000000', remaining: '6000000000', used_percent: 25, resets_at_ms: nowMs + 15 * 86400000, expires_at_ms: nowMs + 30 * 86400000 }],
      },
    }
  }, undefined, {}, null, 'sk-FAKESTEPKEY')
  assert.equal(quota.status, 'ready')
  const projected = projectApiKeyQuota(quota)
  // 套餐名含连字符，旧字符类会静默丢弃。
  assert.equal(projected.plan, 'Token-Pro-季付-官方原价')
  assert.deepEqual(projected.windows.map(w => [w.id, w.used, w.limit, w.remaining]),
    [['monthly-credits', 2000000000, 8000000000, 6000000000]])
  assert.ok(projected.windows[0].resetInMs > 14 * 86_400_000)
  // 没有推理 Key → unavailable（不是 needs-console），不发请求。
  assert.deepEqual(await readApiKeyQuota(stepfun, async () => assert.fail('不应发请求'), undefined, {}, null, null), { status: 'unavailable' })
  // 401 判 expired。
  assert.deepEqual(await readApiKeyQuota(stepfun, async () => {
    throw Object.assign(new Error('upstream'), { status: 401 })
  }, undefined, {}, null, 'sk-FAKESTEPKEY'), { status: 'expired' })
})

test('API Key 额度投影：越界值归一且坏行不挤掉合法窗口', async () => {
  const { projectApiKeyQuota } = await import('../lib/apikey-quota-projection.js')
  const windows = [
    ...Array.from({ length: 9 }, () => ({ id: 'unknown', used: 1, limit: 1, remaining: 0 })),
    { id: 'monthly-credits', used: 150, limit: 100, remaining: 120 },
    { id: 'monthly-percent', used: 120, limit: 100, remaining: 80 },
  ]
  const projected = projectApiKeyQuota({ status: 'ready', windows })
  assert.deepEqual(projected.windows, [
    { id: 'monthly-credits', used: 0, limit: 100, remaining: 100 },
    { id: 'monthly-percent', used: 20, limit: 100, remaining: 80 },
  ])
})

test('阿里云百炼 AccessKey（ACS3-HMAC-SHA256）免浏览器额度读取与过期自动重签', async () => {
  const { parseAliyunAccessKey, signAliyunAcs3 } = await import('../lib/apikey-providers.js')
  const { readApiKeyQuota } = await import('../lib/apikey-quota.js')
  const { projectApiKeyQuota } = await import('../lib/apikey-quota-projection.js')
  const { normalizeConsoleCookieInput } = await import('../lib/apikey-channel.js')
  const bailian = apikeyProvider('bailian')
  assert.deepEqual(parseAliyunAccessKey('LTAI5tDemoKeyId:DemoSecret123'), { id: 'LTAI5tDemoKeyId', secret: 'DemoSecret123' })
  assert.deepEqual(parseAliyunAccessKey('{"accessKeyId":"LTAI5tJsonId","accessKeySecret":"JsonSec"}'), { id: 'LTAI5tJsonId', secret: 'JsonSec' })
  assert.equal(parseAliyunAccessKey('login_aliyunid_ticket=abc; foo=bar'), null, 'Cookie 不得误判为 AccessKey')
  const signed = signAliyunAcs3({
    accessKeyId: 'LTAI5tDemoKeyId', accessKeySecret: 'DemoSecret123',
    url: 'https://modelstudio.cn-beijing.aliyuncs.com/modelstudio/cli/generateAccessToken',
    action: 'GenerateCLIAccessToken', version: '2026-02-10', body: '{}',
    now: new Date('2026-11-26T00:00:00Z'), nonce: 'fixed-nonce',
  })
  assert.match(signed.authorization, /^ACS3-HMAC-SHA256 Credential=LTAI5tDemoKeyId,SignedHeaders=host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,Signature=[0-9a-f]{64}$/)
  // 模拟首次 cliAccessToken 被拒 NotLogined 后自动重签一次并成功返回月度窗口
  let mintCount = 0, usageCount = 0
  const resetMonth = Date.now() + 18 * 86_400_000
  const quota = await readApiKeyQuota(bailian, async req => {
    if (req.url.includes('generateAccessToken')) {
      mintCount++
      assert.match(req.headers.authorization, /^ACS3-HMAC-SHA256 Credential=LTAI5tRetryId/)
      return { cliAccessToken: `cli-tok-${mintCount}` }
    }
    usageCount++
    assert.equal(req.url.startsWith('https://bailian-cs.console.aliyun.com/cli/api.json?'), true)
    assert.equal(req.headers.authorization, `Bearer cli-tok-${mintCount}`)
    if (usageCount === 1) return { code: '200', data: { errorCode: 'BailianGateway.Login.NotLogined' } }
    return {
      code: '200', successResponse: true,
      data: { DataV2: { data: { code: 'SUCCESS', success: true, data: { per1MonthPercentage: 0.2, per1MonthResetTime: resetMonth } } } },
    }
  }, undefined, {}, 'LTAI5tRetryId:RetrySecret999')
  assert.equal(mintCount, 2)
  assert.equal(usageCount, 2)
  assert.equal(quota.status, 'ready')
  assert.deepEqual(projectApiKeyQuota(quota).windows.map(w => [w.id, w.remaining]), [['monthly-percent', 80]])
  // 智能粘贴归一化：cURL / Cookie 头 / 多行头 / JSON / AK:SK
  assert.equal(normalizeConsoleCookieInput("curl 'https://console.bce.baidu.com/api/qianfan/charge/tokenPlanPersonal/resource' \\\n -H 'Cookie: BDUSS=bd1; a=2'"), 'BDUSS=bd1; a=2')
  assert.equal(normalizeConsoleCookieInput("curl 'https://example.test' -b 'JSESSIONID=abc'"), 'JSESSIONID=abc')
  assert.equal(normalizeConsoleCookieInput('Cookie: BDUSS=bd2; x=1'), 'BDUSS=bd2; x=1')
  assert.equal(normalizeConsoleCookieInput('Host: platform.stepfun.com\nOasis-Token: tok-99\nAccept: */*'), 'tok-99')
  assert.equal(normalizeConsoleCookieInput('{"cookie":"k=v"}'), 'k=v')
  assert.equal(normalizeConsoleCookieInput('LTAI5tDemo:Sec'), 'LTAI5tDemo:Sec')
})

test('百炼控制台凭据归一化：网站复制的 AK换行SK / CSV / 带标签都解析为 AK:SK', () => {
  const id = 'LTAI5tDemoKeyId', secret = 'DemoSecret1234567890'
  // 网站实际复制形态：AK 换行 SK
  assert.equal(normalizeConsoleCookieInput(`${id}\n${secret}`), `${id}:${secret}`)
  assert.deepEqual(parseAliyunAccessKey(normalizeConsoleCookieInput(`${id}\n${secret}`)), { id, secret })
  // 阿里云下载的 CSV（表头 + 数据行）
  assert.equal(normalizeConsoleCookieInput(`AccessKeyId,AccessKeySecret\n${id},${secret}`), `${id}:${secret}`)
  // 带标签（中英文冒号 / 等号，单行或多行）
  assert.equal(normalizeConsoleCookieInput(`AccessKeyId：${id} AccessKeySecret：${secret}`), `${id}:${secret}`)
  assert.equal(normalizeConsoleCookieInput(`AccessKeyId=${id}\nAccessKeySecret=${secret}`), `${id}:${secret}`)
  // 普通多行文本不得误判为凭据
  assert.equal(extractAliyunAccessKeyPair('你好\n世界'), null)
  assert.equal(normalizeConsoleCookieInput('第一行说明\n第二行说明'), '')
})

test('百炼 CLI 网关 params 必须带 cornerstoneParam，否则网关回 Bad Request', async () => {
  const bailian = apikeyProvider('bailian')
  let capturedParams = null
  const fetchJson = async req => {
    if (req.url.includes('generateAccessToken')) return { cliAccessToken: 'cli-tok' }
    capturedParams = JSON.parse(new URLSearchParams(req.body).get('params'))
    return { code: '200', successResponse: true, data: { DataV2: { data: { success: true, data: { per1MonthPercentage: 0.1 } } } } }
  }
  await bailian.consoleLogin.verify('LTAI5tDemoKeyId:DemoSecret123', fetchJson, undefined)
  assert.equal(capturedParams.Api, 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage')
  assert.ok(capturedParams.Data.cornerstoneParam, 'CLI 路径必须带 cornerstoneParam')
  assert.equal(capturedParams.Data.cornerstoneParam.consoleSite, 'BAILIAN_ALIYUN')
})

test('百炼 verify 拒绝错误信封：Bad Request / success:false 不算会话有效', async () => {
  const bailian = apikeyProvider('bailian')
  const badRequest = async req => req.url.includes('generateAccessToken')
    ? { cliAccessToken: 'cli-tok' }
    : { code: '200', successResponse: true, data: { success: false, errorCode: 'Bad Request', errorMsg: 'Bad Request' } }
  assert.equal(await bailian.consoleLogin.verify('LTAI5tDemoKeyId:DemoSecret123', badRequest, undefined), false)
})

test('百炼网关 NotAuthorised 带完整 RAM 授权指引（第②层缺失）', async () => {
  const bailian = apikeyProvider('bailian')
  const notAuthorised = async req => req.url.includes('generateAccessToken')
    ? { cliAccessToken: 'cli-tok' }
    : { code: '200', successResponse: true, data: { success: false, errorCode: 'BailianGateway.Team.NotAuthorised', errorMsg: 'not authorised' } }
  await assert.rejects(
    bailian.consoleLogin.verify('LTAI5tDemoKeyId:DemoSecret123', notAuthorised, undefined),
    error => {
      assert.equal(error.expired, true)
      assert.match(error.userMessage, /NotAuthorised/)
      assert.match(error.userMessage, /AliyunTokenPlanReadOnlyAccess/)
      assert.match(error.userMessage, /AliyunBSSReadOnlyAccess/)
      assert.match(error.userMessage, /GenerateCLIAccessToken/)
      return true
    },
  )
  // 额度读取路径把 NotAuthorised 当过期，不崩溃
  const quota = await readApiKeyQuota(bailian, notAuthorised, undefined, {}, 'LTAI5tDemoKeyId:DemoSecret123')
  assert.equal(quota.status, 'expired')
})

test('百炼 mint NoPermission 映射为可读授权指引（第①层缺失）', async () => {
  const bailian = apikeyProvider('bailian')
  const noPermission = async req => {
    if (req.url.includes('generateAccessToken')) throw Object.assign(new Error('upstream'), { status: 403, upstreamCode: 'NoPermission' })
    return {}
  }
  await assert.rejects(
    bailian.consoleLogin.verify('LTAI5tNoPermId:NoPermSecret123', noPermission, undefined),
    error => {
      assert.equal(error.expired, true)
      assert.match(error.userMessage, /GenerateCLIAccessToken/)
      assert.match(error.userMessage, /AliyunBailianFullAccess/)
      return true
    },
  )
})

test('天翼 AI：目录缺上下文/输出时按官方值补齐，上游给值不覆盖', () => {
  const spec = apikeyProvider('teleai')
  const rows = spec.catalog.parse({ data: [
    { id: 'xing4.1-preview', protocols: ['openai'] },
    { id: 'xing4.0-29b-a4b', protocols: ['openai'] },
    { id: 'xing4.0-29b-intent', protocols: ['openai'] },
    { id: 'xing-vl2.0', protocols: ['openai'] },
  ] })
  const byId = new Map(rows.map(row => [row.id, row]))
  // 官方文档（2026-12-04）：Xing4.1-Preview 1M/128K，其余文本模型 256K/64K。
  assert.equal(byId.get('xing4.1-preview').context, 1024000)
  assert.equal(byId.get('xing4.1-preview').output, 128000)
  assert.equal(byId.get('xing4.0-29b-a4b').context, 256000)
  assert.equal(byId.get('xing4.0-29b-a4b').output, 64000)
  assert.equal(byId.get('xing4.0-29b-intent').context, 256000)
  assert.equal(byId.get('xing4.0-29b-intent').output, 64000)
  // xing-vl2.0：官方未给上下文（记 0）；输出官方 ≤6144，实测 6144 即拒 → 6143。
  assert.equal(byId.get('xing-vl2.0').context, 0)
  assert.equal(byId.get('xing-vl2.0').output, 6143)
  assert.equal(byId.get('xing-vl2.0').name, 'Xing-VL2.0')
  // 上游真给值时原样采用，不被策展值覆盖。
  const [override] = spec.catalog.parse({ data: [
    { id: 'xing4.1-preview', protocols: ['openai'], context_length: 500000, max_tokens: 64000 },
  ] })
  assert.equal(override.context, 500000)
  assert.equal(override.output, 64000)
  // 兜底表与真拉目录同源，字段名是模型设置真正读取的 context/output（旧表写错导致离线丢上限）。
  const fallback = spec.fallback.find(row => row.id === 'Xing4.1-Preview')
  assert.equal(fallback.context, 1024000)
  assert.equal(fallback.output, 128000)
  assert.equal(spec.fallback.find(row => row.id === 'Xing-VL2.0').output, 6143)
})

test('天翼 AI：VL 输出出站夹到 6143；429 按官方码区分限流与余额不足', async () => {
  const { detectApiKeyRateLimit } = await import('../lib/apikey-quota.js')
  const spec = apikeyProvider('teleai')
  assert.deepEqual(spec.requestBody({ model: 'xing-vl2.0', max_tokens: 32000, max_completion_tokens: 8000 }),
    { model: 'xing-vl2.0', max_tokens: 6143, max_completion_tokens: 6143 })
  assert.deepEqual(spec.requestBody({ model: 'xing4.1-preview', max_tokens: 32000 }), { model: 'xing4.1-preview', max_tokens: 32000 })
  const reply = body => new Response(JSON.stringify(body), { status: 429, headers: { 'content-type': 'application/json' } })
  assert.equal((await detectApiKeyRateLimit(spec, reply({ code: '10011001', message: 'TOO_MANY_REQUESTS' }), 1000)).reason, 'rpm')
  assert.equal(await detectApiKeyRateLimit(spec, reply({ code: '10011041', message: 'ORDER_NO_BALANCE' }), 1000), null)
})

test('StepFun 按量：余额用 /v1/accounts 直读 Key（可用余额 + 累计充值/赠送）', () => {
  const spec = apikeyProvider('stepfun-api')
  const requests = spec.balance.requests('sk-fixture')
  assert.deepEqual(requests, [{ url: 'https://api.stepfun.com/v1/accounts', headers: { authorization: 'Bearer sk-fixture' } }])
  // 官方示例：可用余额 0、赠送 26 → 已用 26 / 总额 26。
  assert.deepEqual(spec.balance.parse([{ object: 'account', type: 'prepaid', balance: 0, total_cash_balance: 0, total_voucher_balance: 26 }]),
    { available: 0, used: 26, limit: 26, unlimited: false, unit: 'CNY' })
  // 部分消费：可用 13.5、累计 26.5 → 已用 13。
  assert.deepEqual(spec.balance.parse([{ balance: 13.5, total_cash_balance: 20, total_voucher_balance: 6.5 }]),
    { available: 13.5, used: 13, limit: 26.5, unlimited: false, unit: 'CNY' })
  // 真实响应可能**只带余额**：累计额缺席 / 为 0 / 口径对不上时，已用与总额都是未知，不填 0。
  assert.deepEqual(spec.balance.parse([{ object: 'account', type: 'prepaid', balance: 13.5 }]),
    { available: 13.5, used: null, limit: null, unlimited: false, unit: 'CNY' })
  assert.deepEqual(spec.balance.parse([{ balance: 13.5, total_cash_balance: 0, total_voucher_balance: 0 }]),
    { available: 13.5, used: null, limit: null, unlimited: false, unit: 'CNY' })
  assert.deepEqual(spec.balance.parse([{ balance: 30, total_cash_balance: 20, total_voucher_balance: 5 }]),
    { available: 30, used: null, limit: null, unlimited: false, unit: 'CNY' })
  // 只给了一半累计额（另一项缺席）同样推不出总额：缺席不等于 0。
  assert.deepEqual(spec.balance.parse([{ balance: 13.5, total_cash_balance: 20 }]),
    { available: 13.5, used: null, limit: null, unlimited: false, unit: 'CNY' })
  // 真实零余额是读数，不是缺失；上游给字符串金额按官方口径接受。
  assert.deepEqual(spec.balance.parse([{ balance: 0 }]), { available: 0, used: null, limit: null, unlimited: false, unit: 'CNY' })
  assert.equal(spec.balance.parse([{ balance: '13.50' }]).available, 13.5)
  // 无 balance 字段 → 不产出余额。
  assert.equal(spec.balance.parse([{}]), null)
})

test('白鹿：额度走门户会话 check_session（credits/tokens/定向包），失败不填 0', async () => {
  const spec = apikeyProvider('bailu')
  const sample = { success: true, user: {
    credits_quota: 8000, credits_used: 0, credits_remaining: 8000,
    credits_addon_remaining: 25500, api_tokens_quota: 320000000, api_tokens_used: 1201157,
    api_directed_packs: '{"openclaw":{"c":"2026-12-06","q":0,"u":0},"anthropic":{"c":"2026-12-06","q":25000000,"u":0}}',
  } }
  let seen
  const fetchJson = async req => { seen = req; return sample }
  const out = await spec.consoleQuota.fetch('白鹿通行证=xyz', fetchJson, undefined)
  assert.equal(seen.method, 'POST')
  assert.equal(seen.url, 'https://bailucode.com/api/auth')
  assert.deepEqual(JSON.parse(seen.body), { action: 'check_session' })
  const byId = new Map(out.windows.map(row => [row.id, row]))
  assert.equal(byId.get('monthly-credits').remaining, 8000)
  assert.equal(byId.get('pack-credits').remaining, 25500)
  assert.equal(byId.get('monthly-tokens').remaining, 318798843)
  // 总量 0 的定向方向（openclaw）是「未开通」，不展示成「已用完」。
  assert.deepEqual(out.gifts.map(g => [g.modelId, g.remaining, g.unit]), [['anthropic', 25000000, 'Token']])
  // 会话有效 / 失效判据。
  assert.equal(await spec.consoleLogin.verify('白鹿通行证=xyz', async () => sample, undefined), true)
  assert.equal(await spec.consoleLogin.verify('x', async () => ({ success: false }), undefined), false)
  // 失败（success:false）→ null（执行器转 unavailable/error），绝不产出 0 余额。
  assert.equal(await spec.consoleQuota.fetch('x', async () => ({ success: false }), undefined), null)
  // 403 → 抛错，执行器转 expired。
  await assert.rejects(spec.consoleQuota.fetch('x', async () => { throw Object.assign(new Error('upstream'), { status: 403 }) }, undefined),
    error => error.status === 403)
})

// 2026-12-24 用户报障「白鹿登录和模型参数」：本机会话过期后门户回 HTTP 400 `not_logged_in`，
// 旧实现落成「读取失败」继续显示上次额度、不提示重新登录；纯文本模型的图片能力留空导致
// 设置页没有图片开关；未开通的月度积分（0/0）与定向包显示成「已用完」。
test('白鹿：会话过期（400 not_logged_in / success:false 同码）判过期，提示重新登录', async () => {
  const spec = apikeyProvider('bailu')
  const thrown = async () => { throw Object.assign(new Error('upstream'), { status: 400, upstreamCode: 'not_logged_in' }) }
  assert.deepEqual(await readApiKeyQuota(spec, thrown, undefined, {}, 'PHPSESSID=stale', 'sk-x'), { status: 'expired' })
  const enveloped = async () => ({ success: false, code: 'not_logged_in', message: '未登录' })
  assert.deepEqual(await readApiKeyQuota(spec, enveloped, undefined, {}, 'PHPSESSID=stale', 'sk-x'), { status: 'expired' })
  assert.equal(await spec.consoleLogin.verify('PHPSESSID=stale', thrown, undefined), false)
  // 其它 400（非登录态问题）仍按读取失败处理，不冒充过期。
  const other = async () => { throw Object.assign(new Error('upstream'), { status: 400, upstreamCode: 'bad_request' }) }
  assert.deepEqual(await readApiKeyQuota(spec, other, undefined, {}, 'PHPSESSID=x', 'sk-x'), { status: 'error' })
})

test('白鹿：图片能力按 input_modalities 给确定的 true/false，未开通的窗口不显示', async () => {
  const spec = apikeyProvider('bailu')
  const rows = spec.catalog.parse({ data: [
    { id: 'bailu-2.7', input_modalities: ['text'], multimodal: null },
    { id: 'bailu-2.8-lite', input_modalities: ['text', 'image'], multimodal: { vision: true } },
    { id: 'bailu-2.8-nvfp8', input_modalities: ['text'], multimodal: { vision: false } },
    { id: 'legacy', multimodal: { vision: false } },
    { id: 'unknown' },
  ] })
  assert.deepEqual(rows.map(row => [row.id, row.attachment]),
    [['bailu-2.7', false], ['bailu-2.8-lite', true], ['bailu-2.8-nvfp8', false], ['legacy', false], ['unknown', undefined]])
  // 真实快照：月度积分 0/0/0（无订阅）与定向包 q=0 都不是「已用完」。
  const out = await spec.consoleQuota.fetch('PHPSESSID=x', async () => ({ success: true, user: {
    credits_quota: 0, credits_used: 0, credits_remaining: 0, credits_addon_remaining: 21000,
    api_tokens_quota: 180000000, api_tokens_used: 0,
    api_directed_packs: '{"anthropic":{"c":"2026-12-06","q":30000000,"u":227403},"openclaw":{"c":"2026-12-06","q":0,"u":0}}',
  } }), undefined)
  assert.deepEqual(out.windows.map(row => [row.id, row.remaining]), [['pack-credits', 21000], ['monthly-tokens', 180000000]])
  assert.deepEqual(out.gifts.map(row => row.modelId), ['anthropic'])
  // 有订阅但已用完（总量 > 0、剩余 0）仍如实显示 0。
  const spent = await spec.consoleQuota.fetch('PHPSESSID=x', async () => ({ success: true, user: { credits_quota: 8000, credits_used: 8000, credits_remaining: 0 } }), undefined)
  assert.deepEqual(spent.windows.map(row => [row.id, row.remaining]), [['monthly-credits', 0]])
})

test('白鹿：控制台收割忽略统计 Cookie，复验能收口', async () => {
  const { selectConsoleCookies } = await import('../lib/apikey-channel.js')
  const spec = apikeyProvider('bailu')
  const harvest = stamp => selectConsoleCookies([
    { domain: 'bailucode.com', name: 'PHPSESSID', value: 'sess' },
    { domain: '.bailucode.com', name: 'Hm_lpvt_x', value: String(stamp) },
  ], [spec.consoleLogin.cookieDomain], spec.consoleLogin)
  assert.equal(harvest(1), 'PHPSESSID=sess')
  assert.equal(harvest(1), harvest(2))
})

test('白鹿：off 只给实测能关思考的模型；目录未声明但实测默认不思考的模型开放开关', () => {
  const spec = apikeyProvider('bailu')
  const rows = spec.catalog.parse({ data: [
    { id: 'bailu-apex-openclaw', reasoning: { supported_efforts: ['low', 'medium', 'high'], default_effort: 'medium' } },
    { id: 'bailu-2.8-nvfp8', reasoning: { supported_efforts: ['low', 'medium', 'high'], default_effort: 'high' } },
    { id: 'Yuyu-Legend-Preview', reasoning: null },
    { id: 'bailu-2.7-1m', reasoning: null },
  ] })
  const byId = Object.fromEntries(rows.map(row => [row.id, row]))
  assert.deepEqual(byId['bailu-apex-openclaw'].efforts, ['off', 'low', 'medium', 'high'], 'none 实测归零')
  assert.deepEqual(byId['bailu-2.8-nvfp8'].efforts, ['low', 'medium', 'high'], 'none 实测照常思考')
  // 实测默认不思考、发 low…max 才开启：默认 off（出站 none 与不传等价）。
  assert.deepEqual(byId['Yuyu-Legend-Preview'].efforts, ['off', 'low', 'medium', 'high', 'max'])
  assert.equal(byId['Yuyu-Legend-Preview'].defaultEffort, 'off')
  assert.equal(byId['Yuyu-Legend-Preview'].reasoning, true)
  // 默认就思考、各档位差异不稳定的模型：不发布档位，思考交服务端。
  assert.deepEqual(byId['bailu-2.7-1m'].efforts, [])
  // 旧缓存的 off 在恢复时按实测表去掉。
  assert.deepEqual(spec.catalog.restore({ id: 'bailu-2.8', efforts: ['off', 'low', 'high', 'max'] }).efforts, ['low', 'high', 'max'])
  assert.deepEqual(spec.catalog.restore({ id: 'bailu-apex-openclaw', efforts: ['off', 'low'] }).efforts, ['off', 'low'])
  assert.ok(spec.rateLimit, '限流识别已声明')
})

test('云知声转售第三方模型：按官方 reasoning_effort 表发布，off 只给文档写明 none 关闭的模型', () => {
  const rows = unisound.catalog.parse({ data: [
    { id: 'deepseek-v4.1-flash-1214' }, { id: 'kimi-k3' }, { id: 'glm-5.4' }, { id: 'qwen3.8-max' }, { id: 'qwen4-max' },
    { id: 'deepseek-v4-pro' }, { id: 'doubao-seed-2.1-pro' }, { id: 'hy3' }, { id: 'MiniMax-M3' },
  ] })
  const byId = Object.fromEntries(rows.map(row => [row.id, row]))
  assert.deepEqual(byId['deepseek-v4.1-flash-1214'].efforts, ['off', 'low', 'high', 'max'])
  // 始终思考：不发布 off。
  assert.deepEqual(byId['kimi-k3'].efforts, ['low', 'high', 'max'])
  assert.equal(byId['glm-5.4'].defaultEffort, 'max')
  assert.deepEqual(byId['qwen3.8-max'].efforts, ['off', 'low', 'medium', 'xhigh'])
  assert.deepEqual(byId['qwen4-max'].efforts, ['off', 'low', 'high', 'xhigh'])
  assert.deepEqual(byId['deepseek-v4-pro'].efforts, ['high', 'max'])
  // doubao 的 none 语义是 minimal，关闭档暂不发布。
  assert.equal(byId['doubao-seed-2.1-pro'].efforts.includes('off'), false)
  assert.deepEqual(byId['hy3'].efforts, ['off', 'low', 'high'])
  // 表外模型不猜。
  assert.deepEqual(byId['MiniMax-M3'].efforts, [])
})

test('阿里云百炼：套餐周期额度用完的 429 判额度耗尽，不按 TPM 限流显示长倒计时', async () => {
  const { detectApiKeyRateLimit } = await import('../lib/apikey-quota.js')
  const bailian = apikeyProvider('bailian')
  // 2026-12-24 真实信封（月额度用完，retry-after 约 25 小时）。
  const exhausted = new Response(JSON.stringify({ error: { message: 'Your token-plan 1-month quota has been exhausted. The quota will reset at 12-25 16:00:00 UTC.', type: 'insufficient_quota', code: 'insufficient_quota' } }),
    { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '89569' } })
  assert.equal(await detectApiKeyRateLimit(bailian, exhausted, 1_800_000_000_000), null)
})

test('千帆 / 百炼按量：限流码与思考方言补齐（接入清单缺口清零）', async () => {
  const { detectApiKeyRateLimit } = await import('../lib/apikey-quota.js')
  const reply = code => new Response(JSON.stringify({ error: { code, message: 'limited' } }), { status: 429, headers: { 'content-type': 'application/json' } })
  const qianfan = apikeyProvider('qianfan-api')
  assert.equal((await detectApiKeyRateLimit(qianfan, reply('rpm_rate_limit_exceeded'), 1000)).reason, 'rpm')
  assert.equal((await detectApiKeyRateLimit(qianfan, reply('output_tpm_rate_limit_exceeded'), 1000)).reason, 'tpm')
  const [glm52] = qianfan.catalog.parse({ data: [{ id: 'glm-5.2' }] })
  assert.deepEqual(glm52.efforts, ['off', 'high'])
  assert.deepEqual(qianfan.effortBody('off', glm52), { thinking: { type: 'disabled' } })
  const bailianApi = apikeyProvider('bailian-api')
  const [qwen38, unknown] = bailianApi.catalog.parse({ success: true, output: { models: [
    { model: 'qwen3.8-max', name: 'Qwen3.8 Max', capabilities: ['TG'] }, { model: 'brand-new', capabilities: ['TG'] },
  ] } })
  assert.deepEqual(qwen38.efforts, ['off', 'low', 'medium', 'xhigh'])
  assert.equal(qwen38.defaultEffort, 'xhigh')
  assert.deepEqual(bailianApi.effortBody('medium', qwen38), { enable_thinking: true, reasoning_effort: 'medium' })
  assert.deepEqual(unknown.efforts, [])
  assert.equal((await detectApiKeyRateLimit(bailianApi, reply('Throttling.RateQuota'), 1000)).reason, 'rpm')
})

test('千帆 Token Plan Flash：思考参数单发（不建议同时使用多个思维链控制参数）', () => {
  const qianfan = apikeyProvider('qianfan')
  const row = qianfan.fallback.find(r => r.id === 'ernie-5.5-flash-preview') ?? { id: 'ernie-5.5-flash-preview', output: 0 }
  const send = effort => qianfan.requestBody({ model: 'ernie-5.5-flash-preview', reasoning_effort: 'x' }, row, effort)
  assert.deepEqual(send('low'), { model: 'ernie-5.5-flash-preview', reasoning_effort: 'low' })
  assert.deepEqual(send('high'), { model: 'ernie-5.5-flash-preview', thinking: { type: 'enabled' } })
  assert.deepEqual(send('off'), { model: 'ernie-5.5-flash-preview', thinking: { type: 'disabled' } })
})
