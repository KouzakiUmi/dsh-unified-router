import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as nextTick } from 'node:timers/promises'
import { qwenworkSpec, __testing } from '../lib/managed-providers/qwenwork.js'
import { buildQwenworkInferPayload } from '../lib/managed-providers/qwenwork-request.js'
import { createManagedModelSettings } from '../lib/managed-models.js'
import { createManagedAdapter } from '../lib/managed-llm.js'
import { nextChinaMidnight } from '../lib/quota-evidence.js'

const {
  buildAuthUrl, buildPollUrl, createDeviceSession, parseTokenPayload,
  sanitizeQwenworkCredential, applyRefresh, buildInferAsk, parseErrorBody, setOpenLoginBrowser,
} = __testing

const CREDENTIAL = Object.freeze({
  deviceToken: 'device-token',
  refreshToken: 'refresh-token',
  uid: 'uid-1',
  name: '测试用户',
  machineId: '11111111-2222-3333-4444-555555555555',
})

function jsonResponse(url, payload, status = 200) {
  return Response.json(payload, { status, headers: { 'content-type': 'application/json' } })
}

test('千问办公凭据规范化、解析与续期保留身份', () => {
  const session = createDeviceSession()
  assert.equal(buildAuthUrl(session).startsWith('https://gateway.qwenwork.cn/device/selectAccounts?'), true)
  const authUrl = new URL(buildAuthUrl(session))
  assert.equal(authUrl.searchParams.get('client_id'), 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb')
  assert.equal(authUrl.searchParams.get('redirect_uri'), 'qwenwork-cn://')
  assert.equal(authUrl.searchParams.get('challenge_method'), 'S256')
  assert.equal(authUrl.searchParams.get('machine_id'), session.machineId)
  assert.match(authUrl.searchParams.get('challenge'), /^[A-Za-z0-9_-]{43}$/)
  const pollUrl = new URL(buildPollUrl(session))
  assert.equal(pollUrl.searchParams.get('verifier'), session.verifier)
  assert.equal(pollUrl.searchParams.get('nonce'), session.nonce)
  assert.equal(pollUrl.searchParams.has('client_id'), false)

  assert.deepEqual(parseTokenPayload({ token: 't', refresh_token: 'r', expire_time: 1_700_000_000 }), {
    accessToken: 't', refreshToken: 'r', expiresAt: 1_700_000_000_000,
  })
  assert.equal(parseTokenPayload({ data: { device_token: 'd' } }).accessToken, 'd')
  assert.equal(parseTokenPayload(null).accessToken, '')
  assert.equal(parseTokenPayload({ token: 't', refresh_token_expires_at: 1_900_000_000 }).refreshTokenExpiresAt, 1_900_000_000_000)

  const credential = sanitizeQwenworkCredential({ device_token: 'd', machine_id: 'm', uid: 'u' })
  assert.equal(credential.deviceToken, 'd')
  assert.equal(credential.machineId, 'm')
  assert.equal(sanitizeQwenworkCredential({ refresh_token: 'r' }), null)
  // machine_id 缺失时从 uid 确定性派生，重复读取不漂移。
  assert.equal(sanitizeQwenworkCredential({ device_token: 'd', uid: 'u' }).machineId,
    sanitizeQwenworkCredential({ device_token: 'd', uid: 'u' }).machineId)

  const refreshed = applyRefresh(CREDENTIAL, parseTokenPayload({ token: 't2' }))
  assert.equal(refreshed.deviceToken, 't2')
  assert.equal(refreshed.refreshToken, CREDENTIAL.refreshToken)
  assert.equal(refreshed.uid, CREDENTIAL.uid)
  assert.equal(refreshed.name, CREDENTIAL.name)
  assert.equal(refreshed.machineId, CREDENTIAL.machineId)
  const expiring = sanitizeQwenworkCredential({ device_token: 'd', refresh_token: 'r', refresh_token_expires_at: 1_900_000_000 })
  assert.equal(expiring.refreshTokenExpiresAt, 1_900_000_000_000)
  assert.equal(applyRefresh(expiring, parseTokenPayload({ token: 't2' })).refreshTokenExpiresAt, 1_900_000_000_000,
    '刷新响应缺 refresh token 到期时不删除旧值')
})

test('千问办公设备码登录轮询 404 继续等待并在授权后补账号档案', async () => {
  let polls = 0
  let openedUrl = ''
  setOpenLoginBrowser(url => { openedUrl = url })
  try {
    const fetchImpl = async (url) => {
      if (url.includes('/deviceToken/poll')) {
        polls += 1
        if (polls === 1) return jsonResponse(url, { errorCode: 'NotFound' }, 404)
        return jsonResponse(url, {
          token: 'device-token',
          refresh_token: 'refresh-token',
          expire_time: Date.now() + 3_600_000,
        })
      }
      if (url.includes('/adapter/user/account-context')) {
        assert.equal(url.startsWith('https://gateway.qwenwork.cn/api/v1/adapter/user/account-context'), true)
        return jsonResponse(url, {
          code: 'ok',
          data: {
            user: { id: 'uid-1', name: '测试用户' },
            plan: { name: '个人免费版', user_type: 'personal' },
            quota: { remaining: 48.5 },
          },
        })
      }
      throw new Error(`意外的请求: ${url}`)
    }

    const result = await qwenworkSpec.loginWithBrowser({ fetch: fetchImpl, signal: new AbortController().signal, onUrl: () => {} })
    assert.equal(openedUrl.startsWith('https://gateway.qwenwork.cn/device/selectAccounts?'), true)
    assert.equal(polls, 2)
    assert.equal(result.uid, 'uid-1')
    assert.equal(result.name, '测试用户')
    assert.equal(result.credential.deviceToken, 'device-token')
    assert.equal(result.credential.refreshToken, 'refresh-token')
    assert.equal(result.credential.machineId, new URL(openedUrl).searchParams.get('machine_id'))
    assert.ok(Number.isFinite(result.credential.expiresAt))
  } finally {
    setOpenLoginBrowser(() => {})
  }
})

test('千问办公粘贴凭据：校验有效凭据并补账号身份，无效凭据拒绝', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/adapter/user/account-context')) {
      return jsonResponse(url, {
        code: 'ok',
        data: { user: { id: 'uid-9', name: '账号九' }, plan: { name: '个人免费版', user_type: 'personal' } },
      })
    }
    throw new Error(`意外的请求: ${url}`)
  }
  const ok = await qwenworkSpec.parseCredential(JSON.stringify({ device_token: 'd', refresh_token: 'r', machine_id: 'm' }), { fetch: fetchImpl })
  assert.equal(ok.uid, 'uid-9')
  assert.equal(ok.name, '账号九')
  assert.equal(ok.credential.uid, 'uid-9')
  assert.equal(ok.credential.machineId, 'm')

  const invalidFetch = async () => jsonResponse('', { code: 'INVALID_TOKEN' }, 401)
  await assert.rejects(qwenworkSpec.parseCredential('{"device_token":"bad"}', { fetch: invalidFetch }), /凭据无效|凭据格式|device token/)
})

test('千问办公目录拉取使用 COSY 签名并解析 qwork 桶', async () => {
  const fetchImpl = async (url, init) => {
    assert.equal(url, 'https://gateway.qwenwork.cn/algo/api/v2/model/list?Encode=1')
    assert.match(init.headers.authorization, /^Bearer COSY\./)
    assert.equal(init.headers['cosy-clienttype'], '6')
    assert.equal(init.headers['cosy-business-product'], 'qoder_work')
    assert.equal(init.headers['cosy-scene'], 'assistant')
    return jsonResponse(url, {
      code: 'ok',
      data: {
        chat: [{ key: 'chat-only' }],
        qwork: [
          {
            key: 'flash', display_name: '标准', max_input_tokens: 1_000_000, is_vl: false, is_reasoning: true,
            thinking_config: { enabled: { efforts: { low: {}, medium: { is_default: true } } }, disabled: {} },
          },
          { key: 'new.MODEL', max_output_tokens: 8192, price_factor: 0, is_vl: true },
        ],
      },
    })
  }
  const rows = await qwenworkSpec.fetchModels({
    entry: { id: 'qwenwork-aaaaaaaa' },
    fetch: fetchImpl,
    getCredential: async () => CREDENTIAL,
  }, {})
  assert.deepEqual(rows, [
    { id: 'flash', name: '标准', context: 1_000_000, output: null, attachment: false, reasoning: true,
      efforts: ['off', 'low', 'medium'], defaultEffort: 'medium', rate: null },
    { id: 'new.MODEL', name: 'new.MODEL', context: null, output: 8192, attachment: true, efforts: [], rate: 0 },
  ])
})

test('千问办公额度读取：个人版余额 + 三钱包窗口', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/adapter/user/account-context')) {
      return jsonResponse(url, {
        code: 'ok',
        data: {
          user: { id: 'uid-1', name: '测试用户' },
          plan: { name: '个人免费版', user_type: 'personal' },
          quota: { total: null, used: null, remaining: 48.5 },
        },
      })
    }
    if (url.includes('/adapter/user/wallets')) {
      return jsonResponse(url, {
        code: 'ok',
        data: {
          daily_credits: { total_balance: 0 },
          monthly_credits: { total_balance: 2.5 },
          longterm_credits: { total_balance: 45 },
        },
      })
    }
    throw new Error(`意外的请求: ${url}`)
  }
  const dayEndBefore = new Date(nextChinaMidnight(Date.now())).toISOString()
  const usage = await qwenworkSpec.fetchUsage({
    entry: { id: 'qwenwork-aaaaaaaa' },
    fetch: fetchImpl,
    getCredential: async () => CREDENTIAL,
  }, {})
  assert.equal(usage.signedIn, true)
  assert.equal(usage.uid, 'uid-1')
  assert.equal(usage.plan, '个人免费版')
  assert.equal(usage.balance, 48.5)
  assert.equal(usage.unit, '积分')
  assert.ok([dayEndBefore, new Date(nextChinaMidnight(Date.now())).toISOString()].includes(usage.windows[0].expiresAt))
  assert.deepEqual(usage.windows.map(({ expiresAt, ...rest }) => rest), [
    { name: '每日积分', balance: 0, unit: '积分' },
    { name: '月度积分', balance: 2.5, unit: '积分' },
    { name: '长期积分', balance: 45, unit: '积分' },
  ])
  assert.equal(usage.error, '')
})

const personalContext = { user: { id: 'uid-1' }, plan: { name: '个人版', user_type: 'personal' }, quota: { remaining: 7 } }

async function readQuotaFixture(reply, signal, entryUid = 'uid-1') {
  const calls = []
  const result = await qwenworkSpec.fetchUsage({
    entry: { uid: entryUid },
    getCredential: async () => ({ deviceToken: 'fixture', uid: 'uid-1' }),
    transportScope: {},
    fetch: async (url, init) => {
      const resource = new URL(url).pathname.split('/').at(-1)
      calls.push(resource)
      return reply(resource, init)
    },
  }, { signal })
  return { calls, result }
}

test('千问办公在请求前核对当前个人空间，企业、未知或矛盾身份不查钱包', async () => {
  const user = personalContext.user, plan = personalContext.plan
  for (const changes of [
    { plan: { name: '企业版', user_type: 'enterprise' } }, { plan: { user_type: 'business' } },
    { plan: { name: '个人版' } }, { plan: { ...plan, userType: 'business' } },
    { user: null }, { user: { name: '没有 ID' } }, { user: { id: 'other' } }, { user: { ...user, user_id: 'other' } },
    { user: { ...user, is_biz: true } }, { user: { ...user, is_biz: false, isBiz: true } },
    { user: { ...user, is_biz: 'false' } },
  ]) {
    const context = { ...personalContext, ...changes }
    const { calls, result } = await readQuotaFixture(resource => resource === 'account-context'
      ? Response.json({ data: context }) : new Response(null, { status: 403 }))
    assert.deepEqual(calls, ['account-context'])
    assert.equal(result.signedIn, true)
    assert.equal(result.balance, null)
    assert.deepEqual(result.windows, [])
    if (context.plan.user_type === 'enterprise') assert.equal(result.plan, '企业版')
    if (context.user?.id === 'other') assert.equal(result.uid, undefined, '不投影其他账户的资料')
  }
  const mismatched = await readQuotaFixture(() => Response.json(personalContext), undefined, 'different-entry')
  assert.deepEqual(mismatched.calls, ['account-context'])
  assert.equal(mismatched.result.error, 'upstream_error')
  for (const invalid of [new Response(null, { status: 503 }), new Response('not JSON'), Response.json({ code: 'failed', data: personalContext })]) {
    const { calls, result } = await readQuotaFixture(() => invalid)
    assert.deepEqual(calls, ['account-context'])
    assert.equal(result.error, 'upstream_error')
  }
})

test('千问办公区分凭据失效和单独钱包不可用；后者不抹去总余额', async () => {
  for (const status of [401, 403, 503]) {
    const { calls, result } = await readQuotaFixture(resource => resource === 'account-context'
      ? Response.json(personalContext) : new Response(null, { status }))
    assert.deepEqual(calls, ['account-context', 'wallets'])
    if (status === 401) assert.deepEqual(result, { signedIn: false, error: 'auth_expired' })
    else {
      assert.equal(result.signedIn, true)
      assert.equal(result.balance, 7)
      assert.deepEqual(result.windows, [])
      assert.equal(result.error, '')
    }
  }
})

test('千问办公取消账号上下文或钱包读取时不追加请求、不把取消吞成登录失效', async () => {
  const notSent = []
  await assert.rejects(readQuotaFixture(resource => notSent.push(resource), AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(notSent, [])
  for (const stage of ['account-context', 'wallets']) {
    const controller = new AbortController(), calls = []
    const pending = readQuotaFixture((resource, { signal }) => {
      calls.push(resource)
      if (resource !== stage) return Response.json(personalContext)
      controller.abort()
      signal.throwIfAborted()
    }, controller.signal)
    await assert.rejects(pending, { name: 'AbortError' })
    assert.deepEqual(calls, stage === 'account-context' ? ['account-context'] : ['account-context', 'wallets'])
  }
})

test('千问办公用同源可选桌面目录补能力，401 不撤下有效旧目录', async () => {
  for (const desktopCode of [200, 401]) {
    const calls = []
    const rows = await qwenworkSpec.fetchModels({
      getCredential: async () => CREDENTIAL,
      fetch: async (url, init) => {
        calls.push(new URL(url).pathname)
        assert.equal(new URL(url).origin, 'https://gateway.qwenwork.cn')
        if (calls.length === 1) return jsonResponse(url, { data: { qwork: [
          { key: 'flash', is_reasoning: true, max_input_tokens: 1_000_000 },
        ] } })
        assert.equal(init.redirect, 'error')
        return jsonResponse(url, { schema_version: 2, catalog: [
          { key: 'flash', thinking_policy: { default_level: 'auto', levels: { low: { effort: 'low' }, auto: {}, high: { effort: 'xhigh' } } } },
        ] }, desktopCode)
      },
    }, {})
    assert.equal(calls.length, 2)
    assert.deepEqual(rows[0].efforts, desktopCode === 200 ? ['low', 'xhigh'] : ['off', 'medium'])
  }
})

test('千问办公推理请求：OpenAI 请求转换为加密 COSY 请求', async () => {
  const row = { id: 'flash', name: '标准', context: 1_000_000, output: null, attachment: false, reasoning: true }
  const ask = buildInferAsk({
    model: 'flash',
    messages: [
      { role: 'system', content: '系统提示' },
      { role: 'user', content: [{ type: 'text', text: '你好' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] },
      { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
    ],
    max_tokens: 120,
    tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }, { type: 'other' }],
  }, row, { maxTokens: 99, reasoningEffort: 'high' })
  assert.equal(ask.systemText, '系统提示')
  assert.equal(ask.userText, '你好')
  assert.equal(ask.maxTokens, 99)
  assert.equal(ask.reasoningEffort, 'high')
  assert.equal(ask.isReasoning, true)
  assert.equal(ask.contextWindow, 1_000_000)
  assert.equal(ask.tools.length, 1)
  assert.deepEqual(ask.tools, [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
    '工具定义不能带历史 tool_call 的 id/arguments')
  assert.equal(ask.history.length, 2)
  assert.equal(ask.history[0].role, 'user')
  assert.ok(Array.isArray(ask.history[0].content))
  assert.equal(ask.history[1].tool_calls[0].id.startsWith('call_'), true)

  const payload = buildQwenworkInferPayload({ modelKey: 'flash', userText: 'hi', reasoningEffort: 'off' })
  assert.equal(payload.session_type, 'qoder_work')
  assert.equal(payload.parameters.reasoning_effort, 'none')
  assert.equal(payload.parameters.enable_thinking, false)
  assert.equal(payload.parameters.context_length, 180_000)
  assert.deepEqual(payload.tools, [])
  assert.equal(payload.business.product, 'qoder_work')
  assert.equal(payload.business.version, '1.1.32')
  assert.equal(payload.business.stage, 'start')
  assert.equal(payload.model_config.key, 'flash')
  assert.equal(payload.model_config.max_input_tokens, 180_000)
})

const encoder = new TextEncoder()

test('千问办公：当前会话的上下文与思考选择进入实际请求体；自动不等于关闭', () => {
  const base = { id: 'flash', context: 1_000_000, contextWindow: 256_000, reasoning: true, vision: true }
  const bodyFor = (policy, reasoningEffort) => buildQwenworkInferPayload(buildInferAsk(
    { model: 'flash', messages: [], reasoning_effort: 'high' }, { ...base, thinkingPolicy: policy }, { reasoningEffort },
  ))
  const off = bodyFor({ toggle: true }, 'off')
  assert.equal(off.model_config.is_reasoning, false)
  assert.equal(off.model_config.is_vl, true)
  assert.equal(off.model_config.max_input_tokens, 256_000)
  assert.equal(off.parameters.context_length, 256_000)
  assert.equal('reasoningEffort' in off, false)
  const high = bodyFor({ controls: { low: 'low', high: 'xhigh' }, automatic: true }, 'high')
  assert.equal(high.parameters.reasoning_effort, 'xhigh')
  const auto = buildQwenworkInferPayload(buildInferAsk({}, { ...base, thinkingPolicy: { controls: { low: 'low', high: 'xhigh' }, automatic: true } }, {}))
  assert.equal(auto.model_config.is_reasoning, true)
  assert.equal('reasoningEffort' in auto, false)
})

test('千问办公：声明默认档进入实际请求体（auto 的 wire 值，不再省略 effort）', () => {
  const row = { id: 'qwen3.8-max-preview', context: 1_000_000, contextWindow: 200_000, reasoning: true, efforts: ['low', 'medium', 'xhigh'], defaultEffort: 'medium' }
  const payload = buildQwenworkInferPayload(buildInferAsk({ model: row.id, messages: [] }, row, { reasoningEffort: 'medium' }))
  assert.equal(payload.parameters.reasoning_effort, 'medium')
  assert.equal(payload.parameters.reasoning_budget_tokens, 8192)
  assert.equal(payload.parameters.enable_thinking, true)
  assert.equal(payload.parameters.context_length, 200_000)
  const picked = buildQwenworkInferPayload(buildInferAsk({ model: row.id, messages: [] }, row, { reasoningEffort: 'xhigh' }))
  assert.equal(picked.parameters.reasoning_effort, 'xhigh')
  assert.equal(picked.parameters.reasoning_budget_tokens, 49_152)
})

test('千问办公：上游声明 low 默认时，设置层与实际出站都保持 low', async () => {
  assert.equal(qwenworkSpec.preserveDeclaredEffort, true)
  const manager = createManagedModelSettings(null, 'qwenwork', { preserveDeclaredEffort: true })
  const [row] = await manager.list([{
    id: 'minimax-m4', context: 500_000, reasoning: true,
    efforts: ['low', 'high'], defaultEffort: 'low',
  }])
  assert.equal(row.effectiveEffort, 'low')
  const payload = buildQwenworkInferPayload(buildInferAsk(
    { model: row.id, messages: [] }, row, { reasoningEffort: row.effectiveEffort },
  ))
  assert.equal(payload.parameters.reasoning_effort, 'low')
  assert.equal(payload.parameters.reasoning_budget_tokens, 1024)
  assert.equal(payload.parameters.enable_thinking, true)
})
test('千问办公：生产适配器把声明 low 默认注入宿主，缺省 dispatch 不会升高', async () => {
  const manager = createManagedModelSettings(null, 'qwenwork', { preserveDeclaredEffort: true })
  const [row] = await manager.list([{
    id: 'minimax-m4', context: 500_000, reasoning: true, enabled: true,
    efforts: ['low', 'high'], defaultEffort: 'low',
  }])
  let assembled
  await createManagedAdapter({
    spec: qwenworkSpec, rows: [row], providerId: 'qwenwork',
    selectTransport: () => assert.fail('本用例不发送请求'),
  }, {
    assemblePiAiAdapter(options) { assembled = options; return { adapter: {}, providerIds: ['qwenwork'] } },
    openAICompletionsApi: () => ({}), anthropicMessagesApi: () => ({}),
  })
  assert.equal(assembled.modelEfforts.get('minimax-m4'), 'low')
  assert.equal(assembled.models[0].thinkingLevelMap.low, 'low')
  assert.equal(assembled.models[0].thinkingLevelMap.high, 'high')
})

const chunk = (delta, finish_reason = null) => JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason }] })
const envelope = body => JSON.stringify({ statusCodeValue: 200, body })
const sse = body => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })

function makeHandle(responseFactory) {
  const captured = []
  return {
    captured,
    entry: { id: 'qwenwork-aaaaaaaa' },
    fetch: async (url, init) => {
      captured.push({ url, init })
      return responseFactory(url, init)
    },
    getCredential: async () => CREDENTIAL,
    saveCredential: async () => true,
  }
}

test('千问办公目录与推理仅采信用户勾选，登录、续期和粘贴字段不能替用户同意', async () => {
  for (const policy of [undefined, 'true', null, false, true]) {
    const { credential } = await qwenworkSpec.parseCredential(JSON.stringify({ ...CREDENTIAL, dataPolicyAgreed: true }), {
      fetch: async () => Response.json({ data: { user: { id: CREDENTIAL.uid, data_policy_agreed: true } } }),
    })
    const h = makeHandle(url => url.includes('/model/list') ? Response.json({ qwork: [] }) : sse('data: [DONE]\n\n'))
    assert.equal(credential.dataPolicyAgreed, undefined)
    h.entry.dataPolicyAgreed = policy
    h.getCredential = async () => credential
    await qwenworkSpec.fetchModels(h, {})
    const transport = await qwenworkSpec.createTransport(h)
    const res = await transport.fetch('https://gateway.qwenwork.cn/v1/chat/completions', {
      method: 'POST', body: JSON.stringify({ model: 'flash', messages: [{ role: 'user', content: 'fixture' }] }),
    }, { row: { id: 'flash' } })
    await res.body?.cancel()
    const expected = policy === true ? 'agree' : 'disagree'
    assert.deepEqual(h.captured.map(({ init }) => new Headers(init.headers).get('cosy-data-policy')), [expected, expected])
  }
  const yes = applyRefresh(CREDENTIAL, parseTokenPayload({ token: 'next', data_policy_agreed: true }))
  assert.equal(yes.dataPolicyAgreed, undefined)
  assert.equal(applyRefresh(yes, parseTokenPayload({ token: 'other', user_id: 'other' })), yes)
  await assert.rejects(qwenworkSpec.parseCredential(JSON.stringify(CREDENTIAL), {
    fetch: async () => Response.json({ user: { id: 'other', data_policy_agreed: true } }),
  }), /身份不一致/)
})

test('千问办公明确要求数据政策时，目录、推理及流式拒绝提示原因，拒绝不触发续期或泄漏原文', async () => {
  const denied = { message: '请先同意数据使用政策 NEVER_DISPLAY' }
  const h = makeHandle(() => Response.json(denied, { status: 403 }))
  await assert.rejects(qwenworkSpec.fetchModels(h, {}), { code: 'data_policy_required' })
  assert.equal(h.captured.length, 1)
  const ask = async (response, agreed = false) => {
    const handle = makeHandle(() => response)
    handle.entry.name = '测试账号'
    handle.entry.dataPolicyAgreed = agreed
    const transport = await qwenworkSpec.createTransport(handle)
    const result = await transport.fetch('https://gateway.qwenwork.cn/v1/chat/completions', {
      method: 'POST', body: JSON.stringify({ model: 'flash', messages: [] }),
    }, { row: { id: 'flash' } })
    const body = await result.text()
    assert.doesNotMatch(body, /NEVER_DISPLAY/)
    assert.equal(handle.captured.length, 1)
    return body
  }
  assert.match(await ask(new Response('请先同意数据使用政策', { status: 403 })), /未勾选/)
  assert.match(await ask(Response.json(denied, { status: 403 })), /测试账号.*未勾选.*数据使用政策.*管理/)
  assert.match(await ask(Response.json({ error: { code: 'DATA_POLICY_NOT_AGREED' } }), true), /已勾选.*仍要求确认/)
  assert.match(await ask(sse('data: ' + envelope(JSON.stringify({ error: denied })) + '\n\n')), /数据使用政策/)
  assert.match(await ask(sse('event: error\ndata: 请先同意数据使用政策 NEVER_DISPLAY\n\n')), /数据使用政策/)
  assert.doesNotMatch(await ask(Response.json({ message: 'permission denied' }, { status: 400 })), /数据使用政策/)
  assert.doesNotMatch(await ask(Response.json({ message: '不需要同意数据使用政策' }, { status: 400 })), /数据使用政策/)
  assert.match(await ask(Response.json({ code: '110', ...denied })), /积分不足/)
})

test('千问办公推理传输：生成签名加密请求并解包嵌套信封流', async () => {
  const handle = makeHandle(() => sse(
    `data: ${envelope(chunk({ content: '你好' }))}\n\n`
    + `data: ${envelope(chunk({}, 'stop'))}\n\n`
    + `data: [DONE]\n\n`,
  ))
  const transport = await qwenworkSpec.createTransport(handle)
  const response = await transport.fetch('https://gateway.qwenwork.cn/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'flash', messages: [{ role: 'user', content: '你好' }], stream: true }),
  })
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  const text = await response.text()
  assert.match(text, /你好/)
  assert.match(text, /\[DONE\]/)

  assert.equal(handle.captured.length, 1)
  const { url, init } = handle.captured[0]
  assert.equal(new URL(url).href, 'https://gateway.qwenwork.cn/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1')
  assert.match(init.headers.Authorization, /^Bearer COSY\./)
  assert.equal(init.headers['Cosy-ClientType'], '6')
  assert.equal(init.headers['Cosy-Business-Product'], 'qoder_work')
  assert.equal(init.headers['X-QwenWork-Version'], '2.1.0')
  assert.equal(init.headers['x-internal-model-key'], 'flash')
  // 请求体已被 WASM 编码，不包含明文对话。
  assert.doesNotMatch(init.body, /你好/)
})

test('千问办公推理传输：鉴权失效与额度受限分别返回 401 / 429', async () => {
  const authHandle = makeHandle(() => jsonResponse('', { code: '105', message: 'auth error' }, 401))
  const authTransport = await qwenworkSpec.createTransport(authHandle)
  const authResponse = await authTransport.fetch('https://gateway.qwenwork.cn/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'flash', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(authResponse.status, 401)
  assert.equal((await authResponse.json()).error.message, '千问办公登录已失效，请重新登录。')

  const quotaHandle = makeHandle(() => jsonResponse('', { code: '110', message: 'quota' }, 200))
  const quotaTransport = await qwenworkSpec.createTransport(quotaHandle)
  const quotaResponse = await quotaTransport.fetch('https://gateway.qwenwork.cn/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'flash', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(quotaResponse.status, 429)
  assert.match((await quotaResponse.json()).error.message, /积分不足或额度受限/)
  // 额度码拒单必须账号级（冷却换号），且带每日重置的 retry-after。
  assert.equal(qwenworkSpec.rateLimitScope(quotaResponse), 'account')
  const retry = Number(quotaResponse.headers.get('retry-after'))
  assert.ok(retry > 0 && retry <= 86_400, '冷却到每日重置，不超过一天')
  // 无额度信号的 429 是频控：provider 级，不换号。
  const rateHandle = makeHandle(() => jsonResponse('', { code: '999', message: 'slow down' }, 429))
  const rateTransport = await qwenworkSpec.createTransport(rateHandle)
  const rateResponse = await rateTransport.fetch('https://gateway.qwenwork.cn/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'flash', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(rateResponse.status, 429)
  assert.equal(qwenworkSpec.rateLimitScope(rateResponse), 'provider')
})

test('千问办公错误信封解析', () => {
  assert.deepEqual(parseErrorBody(JSON.stringify({ statusCodeValue: 503, body: JSON.stringify({ code: '110' }) })), { code: '110' })
  assert.deepEqual(parseErrorBody('{"code":"105"}'), { code: '105' })
  assert.equal(parseErrorBody('not json'), null)
})

test('千问办公：无错误码但正文明确额度耗尽的拒单同样账号级 429，未知码不猜', async () => {
  const ask = async response => {
    const handle = makeHandle(() => response)
    const transport = await qwenworkSpec.createTransport(handle)
    return transport.fetch('https://gateway.qwenwork.cn/v1/chat/completions', {
      method: 'POST', body: JSON.stringify({ model: 'flash', messages: [] }),
    }, { row: { id: 'flash' } })
  }
  const textual = await ask(Response.json({ message: '积分不足，请充值后重试' }, { status: 400 }))
  assert.equal(textual.status, 429)
  assert.equal(qwenworkSpec.rateLimitScope(textual), 'account')
  assert.match((await textual.json()).error.message, /积分不足或额度受限/)

  const unknown = await ask(Response.json({ code: '999', message: '积分不足' }, { status: 429 }))
  assert.equal(unknown.status, 429)
  assert.equal(qwenworkSpec.rateLimitScope(unknown), 'provider', '有未知码不按文案猜成账号耗尽')
  await unknown.body?.cancel()

  const other = await ask(Response.json({ message: 'permission denied' }, { status: 400 }))
  assert.equal(other.status, 502)
  await other.body?.cancel()
})

// 用真实千问办公传输和流解析，只替换最后的上游发送；每一项都是该账号的第一份回执。
async function runRotation(sequence, { beforeSelect, low = false } = {}) {
  const sent = [], marked = []
  const quota = { code: '110', message: '积分不足' }
  const frame = value => `data: ${envelope(JSON.stringify(value))}\n\n`
  const responses = {
    H: () => Response.json(quota, { status: 429 }), S: () => sse(frame(quota)),
    P: () => Response.json({ message: '请先同意数据使用政策' }, { status: 403 }),
    U: () => sse(frame({ code: '999', message: '积分不足' })),
    R: () => sse(`data: ${JSON.stringify({ statusCodeValue: 429, body: JSON.stringify({ code: 999, message: '积分不足' }) })}\n\n`),
    J: () => Response.json({ choices: [{ message: { content: '已完成' } }], usage: { total_tokens: 42 } }),
    M: () => sse(frame({ message: '上下文超过上限' })),
    O: () => sse(`data: ${envelope(chunk({ content: '已经输出' }))}\n\n` + frame(quota)),
    T: () => sse(frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: -1 }] } }], usage: { total_tokens: 7 } })),
    L: () => sse(frame({ code: '999', message: 'internal' })),
    E: () => new Response('connection failed', { status: 502 }),
    Y: () => sse(`data: ${envelope(chunk({ content: '成功' }))}\n\ndata: [DONE]\n\n`),
  }
  const { adapter } = await createManagedAdapter({
    spec: qwenworkSpec, rows: [{ id: 'flash', name: '标准', enabled: true }],
    lowBalanceAccount: () => low,
    async selectTransport(_model, _request, tried) {
      await beforeSelect?.(tried.size)
      const index = tried.size, id = 'ABCDE'[index], reply = responses[sequence[index]]
      if (!id || !reply) throw new Error('没有候选')
      const handle = makeHandle(() => { sent.push(id); return reply() })
      handle.entry.id = id
      return { ...await qwenworkSpec.createTransport(handle), accountId: id, markRateLimited(_ms, scope) { marked.push([id, scope]) } }
    },
  }, {
    assemblePiAiAdapter: options => ({ adapter: options }),
    openAICompletionsApi: () => ({ stream: (_model, _ctx, options) => options }), anthropicMessagesApi: () => ({}),
  })
  const sdk = adapter.api.stream(adapter.models[0], {}, {})
  const response = await sdk.fetch('https://gateway.qwenwork.cn/v1/chat/completions', {
    method: 'POST', body: JSON.stringify({ model: 'flash', messages: [], stream: true }),
  })
  return { response, sent, marked }
}

test('千问办公同一额度预算覆盖所有 HTTP 与流内组合；最后被拒账号也冷却', async () => {
  for (const sequence of ['HHHHY', 'SSSSY', 'HHSHY', 'HHSSY', 'SHHSY', 'HSHSY', 'SHSSY']) {
    const f = await runRotation(sequence)
    assert.match(await f.response.text(), /积分不足/, sequence)
    assert.deepEqual(f.sent, ['A', 'B', 'C'], sequence)
    assert.deepEqual(f.marked, f.sent.map(id => [id, 'account']), sequence)
  }
  for (const sequence of ['ELLEY', 'LEELY']) {
    const f = await runRotation(sequence, { low: true })
    await f.response.text()
    assert.deepEqual(f.sent, ['A', 'B', 'C'], sequence)
    assert.deepEqual(f.marked, [], '全低池不能靠低余额连锁锁死')
  }
})

test('千问办公未知码或一般上限不当作额度，政策明确拒绝不重发，正文后只冷却', async () => {
  for (const kind of ['U', 'M', 'P', 'O', 'T', 'R', 'J']) {
    const f = await runRotation(kind + 'Y', { low: kind !== 'M' })
    const body = await f.response.text()
    if (kind === 'P') assert.match(body, /数据使用政策/)
    if (kind === 'O') assert.match(body, /已经输出/)
    assert.deepEqual(f.sent, ['A'])
    assert.deepEqual(f.marked, kind === 'O' ? [['A', 'account']] : kind === 'R' ? [['A', 'account-model']] : [])
  }
})

test('千问办公下游在等备号时取消，取得备号后也不再发送', async () => {
  let started, release
  const selecting = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const f = await runRotation('SY', { beforeSelect(index) { if (index === 1) { started(); return gate } } })
  const reader = f.response.body.getReader()
  const read = reader.read()
  await selecting
  const cancel = reader.cancel()
  await nextTick()
  release()
  await Promise.all([read, cancel])
  assert.deepEqual(f.sent, ['A'])
  assert.deepEqual(f.marked, [['A', 'account']])
})

test('千问办公过期且无法续期的账号在选号时就失败，不携旧票试发', async () => {
  const handle = makeHandle(() => new Response('no', { status: 401 }))
  handle.getCredential = async () => ({ ...CREDENTIAL, refreshToken: '', expiresAt: Date.now() - 1 })
  await assert.rejects(qwenworkSpec.createTransport(handle), /过期/)
  assert.equal(handle.captured.length, 0)
})

// 真实事故回归：点数不够时上游以 HTTP 200 的流内拒绝收尾（不带额度码），
// 旧实现判成「流式请求错误」，账号不冷却也不换号，坏号一直报错。
test('千问办公流内额度拒单经适配器立即换号重试；单账号冷却该号供下次选号', async () => {
  const peers = () => {
    let capturedFetch = null
    return {
      getFetch: () => capturedFetch,
      assemblePiAiAdapter: ({ api }) => ({ providerIds: ['qwenwork'], adapter: { api } }),
      openAICompletionsApi: () => ({
        stream: (_m, _c, opts) => { capturedFetch = opts.fetch; return [] },
        streamSimple: (_m, _c, opts) => { capturedFetch = opts.fetch; return [] },
      }),
      anthropicMessagesApi: () => ({}),
      openAIResponsesApi: null,
    }
  }
  const rows = [{ id: 'flash', name: '标准', enabled: true, contextWindow: 200_000, maxOutputLength: 8192, efforts: [] }]
  const refusalSse = () => sse(
    `data: ${envelope(chunk({ role: 'assistant' }))}\n\n`
    + `data: ${envelope(chunk({}))}\n\n`
    + `data: ${envelope(JSON.stringify({ message: '积分不足' }))}\n\n`,
  )
  const okSse = () => sse(
    `data: ${envelope(chunk({ content: '来自B' }))}\n\n`
    + `data: ${envelope(chunk({}, 'stop'))}\n\n`
    + 'data: [DONE]\n\n',
  )
  const makeTransport = async (id, factory, marked) => {
    const handle = makeHandle(factory)
    handle.entry.id = id
    const base = await qwenworkSpec.createTransport(handle)
    return {
      accountId: id,
      markRateLimited(ms, scope) { marked.push([id, ms, scope]) },
      noteSuccess() {},
      fetch: base.fetch,
    }
  }

  // 双账号：A 流内额度拒单 → 冷却 A（账号级、到每日重置）并重放，B 正常回复。
  const marked = []
  const triedOrder = []
  const trA = await makeTransport('acc-A', () => { triedOrder.push('A'); return refusalSse() }, marked)
  const trB = await makeTransport('acc-B', () => { triedOrder.push('B'); return okSse() }, marked)
  const p1 = peers()
  const built = await createManagedAdapter({
    spec: qwenworkSpec, rows,
    selectTransport: async (_m, _r, exclude) => {
      const pick = [trA, trB].find(t => !exclude?.has(t.accountId))
      if (!pick) throw new Error('exhausted')
      return pick
    },
  }, p1)
  built.adapter.api.stream({ id: 'flash', api: 'openai-completions' }, {}, {})
  const res = await p1.getFetch()('https://gateway.qwenwork.cn/v1/chat/completions', {
    method: 'POST', body: JSON.stringify({ model: 'flash', messages: [{ role: 'user', content: 'hi' }], stream: true }),
  })
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.match(text, /来自B/, '换号后必须续读新账号的回复')
  assert.doesNotMatch(text, /积分不足|流式请求错误/, '换号成功不得留下拒单错误帧')
  assert.deepEqual(triedOrder, ['A', 'B'])
  assert.equal(marked.length, 1)
  assert.equal(marked[0][0], 'acc-A')
  assert.equal(marked[0][2], 'account')
  assert.ok(marked[0][1] > 0 && marked[0][1] <= 86_400_000, '冷却到每日重置，不超过一天')

  // 单账号：不换号，按拒单帧收尾，但账号已冷却（下一次请求选号避开）。
  const markedSingle = []
  const trOnly = await makeTransport('acc-A', () => refusalSse(), markedSingle)
  const p2 = peers()
  const builtSingle = await createManagedAdapter({
    spec: qwenworkSpec, rows,
    selectTransport: async (_m, _r, exclude) => {
      if (exclude?.has('acc-A')) throw new Error('exhausted')
      return trOnly
    },
  }, p2)
  builtSingle.adapter.api.stream({ id: 'flash', api: 'openai-completions' }, {}, {})
  const single = await p2.getFetch()('https://gateway.qwenwork.cn/v1/chat/completions', {
    method: 'POST', body: JSON.stringify({ model: 'flash', messages: [], stream: true }),
  })
  assert.equal(single.status, 200)
  assert.match(await single.text(), /积分不足或额度受限/)
  assert.equal(markedSingle.length, 1)
  assert.equal(markedSingle[0][2], 'account')
})

test('千问办公备号非 SSE 额度拒单继续冷却并切换第三账号', async () => {
  const peers = () => {
    let capturedFetch = null
    return {
      getFetch: () => capturedFetch,
      assemblePiAiAdapter: ({ api }) => ({ providerIds: ['qwenwork'], adapter: { api } }),
      openAICompletionsApi: () => ({
        stream: (_m, _c, opts) => { capturedFetch = opts.fetch; return [] },
        streamSimple: (_m, _c, opts) => { capturedFetch = opts.fetch; return [] },
      }),
      anthropicMessagesApi: () => ({}),
      openAIResponsesApi: null,
    }
  }
  const rows = [{ id: 'flash', name: '标准', enabled: true, contextWindow: 200_000, maxOutputLength: 8192, efforts: [] }]
  const refusalSse = () => sse(
    `data: ${envelope(chunk({ role: 'assistant' }))}\n\n`
    + `data: ${envelope(JSON.stringify({ message: '积分不足' }))}\n\n`,
  )
  const okSse = () => sse(
    `data: ${envelope(chunk({ content: '来自C' }))}\n\n`
    + `data: ${envelope(chunk({}, 'stop'))}\n\n`
    + 'data: [DONE]\n\n',
  )
  const marked = [], triedOrder = []
  const makeTransport = async (id, factory) => {
    const handle = makeHandle(factory)
    handle.entry.id = id
    const base = await qwenworkSpec.createTransport(handle)
    return {
      accountId: id,
      markRateLimited(ms, scope) { marked.push([id, ms, scope]) },
      noteSuccess() {},
      fetch: base.fetch,
    }
  }
  const trA = await makeTransport('acc-A', () => { triedOrder.push('A'); return refusalSse() })
  const trB = await makeTransport('acc-B', () => { triedOrder.push('B'); return Response.json({ code: '110', message: 'quota' }, { status: 402 }) })
  const trC = await makeTransport('acc-C', () => { triedOrder.push('C'); return okSse() })
  const p = peers()
  const built = await createManagedAdapter({
    spec: qwenworkSpec, rows,
    selectTransport: async (_m, _r, exclude) => {
      const pick = [trA, trB, trC].find(t => !exclude?.has(t.accountId))
      if (!pick) throw new Error('exhausted')
      return pick
    },
  }, p)
  built.adapter.api.stream({ id: 'flash', api: 'openai-completions' }, {}, {})
  const res = await p.getFetch()('https://gateway.qwenwork.cn/v1/chat/completions', {
    method: 'POST', body: JSON.stringify({ model: 'flash', messages: [{ role: 'user', content: 'hi' }], stream: true }),
  })
  const text = await res.text()
  assert.match(text, /来自C/)
  assert.doesNotMatch(text, /积分不足|流式请求错误/)
  assert.deepEqual(triedOrder, ['A', 'B', 'C'])
  assert.deepEqual(marked.map(([id, , scope]) => [id, scope]), [['acc-A', 'account'], ['acc-B', 'account']])
})

test('千问办公凭据临期自动续期，回写新令牌并保留设备标识', async () => {
  const expired = { ...CREDENTIAL, expiresAt: Date.now() - 1_000 }
  let saved = null
  const seenAuth = []
  const fetchImpl = async (url, init) => {
    if (url.includes('/deviceToken/refresh')) {
      assert.equal(url, 'https://gateway.qwenwork.cn/api/v1/deviceToken/refresh')
      assert.equal(init.method, 'POST')
      assert.equal(JSON.parse(init.body).refresh_token, 'refresh-token')
      return jsonResponse(url, { token: 'new-token', refresh_token: 'new-refresh' })
    }
    if (url.includes('/algo/api/v2/model/list')) {
      seenAuth.push(init.headers.authorization)
      return jsonResponse(url, { qwork: [] })
    }
    throw new Error(`意外的请求: ${url}`)
  }
  const rows = await qwenworkSpec.fetchModels({
    entry: { id: 'qwenwork-aaaaaaaa' },
    fetch: fetchImpl,
    getCredential: async () => expired,
    saveCredential: async (next, expected) => { saved = { next, expected } },
  }, {})
  assert.deepEqual(rows, [])
  assert.equal(seenAuth.length, 1)
  assert.match(seenAuth[0], /^Bearer COSY\./)
  assert.equal(saved.next.deviceToken, 'new-token')
  assert.equal(saved.next.refreshToken, 'new-refresh')
  assert.equal(saved.next.machineId, expired.machineId)
  assert.equal(saved.next.uid, expired.uid)
  assert.equal(saved.expected.deviceToken, 'device-token')
})

test('千问办公首个调用取消等待后，其他调用仍加入已在途的同一次续期', async () => {
  let current = { ...CREDENTIAL, expiresAt: Date.now() - 1_000 }
  let finishRefresh
  const refreshGate = new Promise(resolve => { finishRefresh = resolve })
  let refreshes = 0
  const usageHeaders = []
  const handle = {
    entry: { id: 'qwenwork-test' }, transportScope: {},
    getCredential: async () => current,
    saveCredential: async next => { current = next },
    fetch: async (url, init) => {
      if (url.includes('/deviceToken/refresh')) {
        refreshes++
        await refreshGate
        return jsonResponse(url, { token: 'renewed-fixture' })
      }
      usageHeaders.push(init.headers.Authorization)
      return jsonResponse(url, url.includes('/account-context') ? personalContext : {})
    },
  }
  const controller = new AbortController()
  const first = qwenworkSpec.fetchUsage(handle, { signal: controller.signal })
  await nextTick()
  controller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  const second = qwenworkSpec.fetchUsage(handle, {})
  await nextTick()
  finishRefresh()
  await second
  assert.equal(refreshes, 1)
  assert.deepEqual(usageHeaders, ['Bearer renewed-fixture', 'Bearer renewed-fixture'])
})

test('千问办公账号上下文 401/403 时保留鉴权错误，续期失败也不读钱包', async () => {
  for (const status of [401, 403]) {
    const calls = []
    const usage = await qwenworkSpec.fetchUsage({
      transportScope: {}, getCredential: async () => CREDENTIAL,
      fetch: async url => {
        calls.push(new URL(url).pathname.split('/').at(-1))
        return new Response(null, { status })
      },
    }, {})
    assert.deepEqual(calls, ['account-context', 'refresh'])
    assert.deepEqual(usage, { signedIn: false, error: 'auth_expired' })
  }
})

test('千问办公钱包 401 续期后重新确认账号，不沿用旧个人身份', async () => {
  for (const stillValid of [true, false]) {
    let current = CREDENTIAL
    const calls = []
    const usage = await qwenworkSpec.fetchUsage({
      transportScope: {}, getCredential: async () => current, saveCredential: async next => { current = next },
      fetch: async url => {
        const resource = new URL(url).pathname.split('/').at(-1)
        calls.push(resource)
        if (resource === 'refresh') return Response.json({ token: 'renewed-fixture' })
        if (resource === 'wallets') return new Response(null, { status: 401 })
        if (current === CREDENTIAL) return Response.json(personalContext)
        return stillValid ? Response.json({ ...personalContext, plan: { name: '企业版', user_type: 'enterprise' } }) : new Response(null, { status: 401 })
      },
    }, {})
    assert.deepEqual(calls, ['account-context', 'wallets', 'refresh', 'account-context'])
    assert.equal(usage.signedIn, stillValid)
    assert.equal(usage.error, stillValid ? '' : 'auth_expired')
    if (stillValid) assert.equal(usage.plan, '企业版')
  }
})

test('千问办公推理传输：200 SSE 空 body 时返回 502 而非 null', async () => {
  const transport = await qwenworkSpec.createTransport({
    entry: { id: 'qwenwork-empty-sse' },
    transportScope: {},
    fetch: async () => new Response(null, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    getCredential: async () => CREDENTIAL,
  })
  const res = await transport.fetch('https://gateway.qwenwork.cn/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'qwen-test', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.ok(res instanceof Response)
  assert.equal(res.status, 502)
})
