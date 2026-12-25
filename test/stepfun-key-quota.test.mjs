// Step Plan 套餐额度走**推理 API Key**（官方《查询套餐用量》）回归。
//
// 真实事故：浏览器登录收割不到 Oasis-Token（上游登录态可经服务端会话成立），
// 插件一直等到超时。官方另有 `GET https://api.stepfun.com/step_plan/v1/usage`，
// 用推理 API Key 本身即可读套餐额度 —— 不需要控制台 Cookie。
//
// 响应取自 2026-12-02 真拉（脱敏）：
// {"schema_version":1,"plan":{"state":"known","family":"token","name":"Token-Pro-季付-官方原价",...},
//  "quota":{"credit_buckets":[{"type":"subscription","total":"8000000000","remaining":"8000000000","used_percent":0,...}]}}
import test from 'node:test'
import assert from 'node:assert/strict'
import { apikeyProvider } from '../lib/apikey-providers.js'
import { readApiKeyQuota } from '../lib/apikey-quota.js'
import { projectApiKeyQuota } from '../lib/apikey-quota-projection.js'

const spec = apikeyProvider('stepfun')
const usage = {
  schema_version: 1,
  observed_at_ms: 1796157519181,
  scope: 'personal_account',
  plan: { state: 'known', family: 'token', name: 'Token-Pro-季付-官方原价', subscription: { id: '68245', expires_at_ms: 1803933094000 } },
  quota: {
    state: 'known', allowed: true, reason: null, windows: [],
    credit_buckets: [{ type: 'subscription', total: '8000000000', remaining: '8000000000', used_percent: 0, resets_at_ms: 1798749094000, expires_at_ms: 1803933094000 }],
  },
}

test('Step Plan：keyQuota 用推理 Key 读，不需要控制台会话', async () => {
  assert.equal(spec.keyQuota.credential, 'apiKey')
  assert.equal(spec.keyQuota.consoleCredentialRef, undefined)
  const calls = []
  const quota = await readApiKeyQuota(spec, async request => {
    calls.push(request)
    return usage
  }, undefined, {}, null, 'sk-FAKESTEPKEY')
  assert.equal(calls.length, 1, '没有控制台会话时只打 Key 主路径')
  assert.equal(calls[0].url, 'https://api.stepfun.com/step_plan/v1/usage')
  assert.equal(calls[0].headers.authorization, 'Bearer sk-FAKESTEPKEY')
  assert.equal(quota.status, 'ready')
  assert.deepEqual(quota.windows.map(row => [row.id, row.used, row.limit, row.remaining]),
    [['monthly-credits', 0, 8000000000, 8000000000]])
  // DeepSeek V4.1 Flash 月度上限 = 套餐月度总额度的 10%；用量接口不含分模型用量。
  assert.deepEqual(quota.caps, [{
    id: 'deepseek-monthly', modelId: 'deepseek-v4.1-flash', label: 'DeepSeek 月度上限',
    limit: 800000000, sharePercent: 10,
  }])
})

test('Step Plan：DeepSeek 上限只按月度套餐总额计算，不把加油包算进去', () => {
  const quota = spec.keyQuota.read([{ quota: { credit_buckets: [
    { type: 'subscription', total: '1600000000', remaining: '1000000000' },
    { type: 'pack', total: '1600000000', remaining: '1600000000' },
  ] } }])
  assert.equal(quota.caps[0].limit, 160000000)
  // 没有月度套餐总额（如旧 Coding Plan）时不报告上限，也不编造 0。
  const legacy = spec.keyQuota.read([{ quota: { credit_buckets: [{ type: 'pack', total: '400000000', remaining: '400000000' }] } }])
  assert.equal('caps' in legacy, false)
})

test('Step Plan：上限投影只保留白名单字段，坏行丢弃', () => {
  const projected = projectApiKeyQuota({
    status: 'ready', windows: [], updatedAt: 1,
    caps: [
      { id: 'deepseek-monthly', modelId: 'deepseek-v4.1-flash', label: 'DeepSeek 月度上限', limit: 800000000, sharePercent: 10, secret: 'x' },
      { id: 'bad id', modelId: 'm', limit: 1 },
      { id: 'zero', modelId: 'm', limit: 0 },
      { id: 'ok', modelId: 'm', limit: '123' },
    ],
  })
  assert.deepEqual(projected.caps, [
    { id: 'deepseek-monthly', modelId: 'deepseek-v4.1-flash', label: 'DeepSeek 月度上限', limit: 800000000, sharePercent: 10 },
    { id: 'ok', modelId: 'm', limit: 123 },
  ])
})

test('Step Plan：缺少绝对额度时才回退百分比', () => {
  const quota = spec.keyQuota.read([{ quota: { credit_buckets: [
    { type: 'subscription', used_percent: 12.5 },
  ] } }])
  assert.deepEqual(quota.windows.map(row => [row.id, row.used, row.limit, row.remaining]),
    [['monthly-percent', 12.5, 100, 87.5]])
})

test('Step Plan：积分包只有百分比时使用独立 pack-percent 窗口', () => {
  const quota = spec.keyQuota.read([{ quota: { credit_buckets: [
    { type: 'pack', used_percent: 12.5 },
  ] } }])
  const projected = projectApiKeyQuota({ ...quota, status: 'ready', updatedAt: Date.now() })
  assert.deepEqual(projected.windows.map(row => [row.id, row.used, row.remaining]), [['pack-percent', 12.5, 87.5]])
})

test('Step Plan：套餐名含连字符也保留（旧字符类会静默丢弃）', async () => {
  const quota = await readApiKeyQuota(spec, async () => usage, undefined, {}, null, 'sk-FAKESTEPKEY')
  const projected = projectApiKeyQuota({ ...quota, updatedAt: Date.now() })
  assert.equal(projected.plan, 'Token-Pro-季付-官方原价')
})

test('Step Plan：没有推理 Key 时不发请求（unavailable，不是 needs-console）', async () => {
  const quota = await readApiKeyQuota(spec, async () => assert.fail('不应发请求'), undefined, {}, null, null)
  assert.deepEqual(quota, { status: 'unavailable' })
})

test('Step Plan：401/403 判过期', async () => {
  const quota = await readApiKeyQuota(spec, async () => {
    throw Object.assign(new Error('upstream'), { status: 401 })
  }, undefined, {}, null, 'sk-FAKESTEPKEY')
  assert.deepEqual(quota, { status: 'expired' })
})

/* ---------- 控制台增强：DeepSeek 专属额度池（model_pool_rate_limits） ----------
 *
 * 2026-12-24 实测：`GET /step_plan/v1/usage` 只回总池；控制台 RPC
 * `QueryStepPlanRateLimit` 的响应才有 `model_pool_rate_limits`
 * （pool_key/models/limit/used/remaining/reset_time/window/left_rate，
 * 字段表取自控制台前端生成的 proto 代码），且该 RPC 拒绝 API Key
 * （403 "api key not permitted for this method"），必须用控制台会话。 */

const RATE_LIMIT_URL = 'https://platform.stepfun.com/api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit'
const REFRESH_URL = 'https://platform.stepfun.com/passport/proto.api.passport.v1.PassportService/RefreshToken'
const jwt = exp => Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url') + '.' +
  Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.signature'
const poolResponse = (now = Date.now()) => ({
  five_hour_usage_left_rate: 0.5,
  five_hour_usage_reset_time: Math.floor(now / 1000) + 3600,
  weekly_usage_left_rate: 0.8,
  weekly_usage_reset_time: Math.floor(now / 1000) + 3 * 86400,
  model_pool_rate_limits: [{
    pool_key: 'deepseek',
    models: ['deepseek-v4.1-flash'],
    limit: '800000000',
    used: '100000000',
    remaining: '700000000',
    reset_time: Math.floor(now / 1000) + 7 * 86400,
    window: 'monthly',
    left_rate: 0.875,
  }],
})

test('Step Plan：有控制台会话时补读 DeepSeek 专属池，真值覆盖推算上限', async () => {
  const calls = []
  const quota = await readApiKeyQuota(spec, async request => {
    calls.push(request)
    if (request.url === RATE_LIMIT_URL) return poolResponse()
    return usage
  }, undefined, {}, 'Oasis-Token=fixture-token', 'sk-FAKESTEPKEY')
  assert.equal(calls.length, 2)
  const consoleCall = calls.find(call => call.url === RATE_LIMIT_URL)
  assert.equal(consoleCall.method, 'POST')
  assert.equal(consoleCall.headers['oasis-token'], 'fixture-token')
  assert.equal(quota.status, 'ready')
  // 推算的 10% 上限被上游真池覆盖：带 used/remaining/resetInMs，不再带 sharePercent。
  assert.equal(quota.caps.length, 1)
  const cap = quota.caps[0]
  assert.equal(cap.id, 'deepseek-monthly')
  assert.equal(cap.modelId, 'deepseek-v4.1-flash')
  assert.equal(cap.label, 'DeepSeek V4.1 Flash 专属额度')
  assert.equal(cap.limit, 800000000)
  assert.equal(cap.used, 100000000)
  assert.equal(cap.remaining, 700000000)
  assert.ok(cap.resetInMs > 6 * 86400000 && cap.resetInMs <= 7 * 86400000)
  assert.equal('sharePercent' in cap, false)
  // Key 直读的月度绝对额度保留；控制台 5 小时 / 周百分比窗口补缺口。
  assert.deepEqual(quota.windows.map(row => row.id), ['monthly-credits', 'window-percent', 'weekly-percent'])
})

test('Step Plan：控制台两次失败只损失专属池明细，Key 主路径照常出数', async () => {
  for (const failure of [
    () => { throw Object.assign(new Error('console expired'), { status: 401 }) },
    () => ({ code: 'permission_denied', message: 'api key not permitted for this method' }),
  ]) {
    let consoleCalls = 0
    const quota = await readApiKeyQuota(spec, async request => {
      if (request.url === RATE_LIMIT_URL) consoleCalls++
      if (request.url === RATE_LIMIT_URL) return failure()
      return usage
    }, undefined, {}, 'Oasis-Token=fixture-token', 'sk-FAKESTEPKEY')
    assert.equal(consoleCalls, 2, '控制台补读失败后有界重试一次')
    assert.equal(quota.status, 'ready')
    assert.equal(quota.consoleFallback, true)
    assert.deepEqual(quota.caps, [{
      id: 'deepseek-monthly', modelId: 'deepseek-v4.1-flash', label: 'DeepSeek 月度上限',
      limit: 800000000, sharePercent: 10,
    }])
    assert.deepEqual(quota.windows.map(row => row.id), ['monthly-credits'])
  }
})

test('Step Plan：控制台首次瞬时失败后重试成功，不标记回退', async () => {
  let consoleCalls = 0
  const quota = await readApiKeyQuota(spec, async request => {
    if (request.url !== RATE_LIMIT_URL) return usage
    if (++consoleCalls === 1) throw Object.assign(new Error('temporary'), { status: 503 })
    return poolResponse()
  }, undefined, {}, 'Oasis-Token=fixture-token', 'sk-FAKESTEPKEY')
  assert.equal(consoleCalls, 2)
  assert.equal(quota.consoleFallback, undefined)
  assert.equal(quota.caps[0].remaining, 700000000)
})

test('Step Plan：专属池缺绝对余量时按 left_rate 推剩余；坏池行丢弃', async () => {
  const now = Date.now()
  const quota = await readApiKeyQuota(spec, async request => {
    if (request.url !== RATE_LIMIT_URL) return usage
    return {
      model_pool_rate_limits: [
        { pool_key: 'deepseek', models: ['deepseek-v4.1-flash'], limit: '800000000', left_rate: 0.5, reset_time: 0 },
        { pool_key: 'bad pool!', models: ['m'], limit: '100' },
        { pool_key: 'nomodel', models: [], limit: '100' },
        { pool_key: 'zero', models: ['m'], limit: '0' },
      ],
    }
  }, undefined, {}, 'Oasis-Token=fixture-token', 'sk-FAKESTEPKEY')
  assert.equal(quota.caps.length, 1)
  const cap = quota.caps[0]
  assert.equal(cap.remaining, 400000000)
  assert.equal(cap.used, 400000000)
  assert.equal('resetInMs' in cap, false, 'reset_time=0 不编造重置时间')
})

test('Step Plan：专属池投影保留 used/remaining/resetInMs 并钳到上限', () => {
  const projected = projectApiKeyQuota({
    status: 'ready', windows: [], updatedAt: 1,
    caps: [
      { id: 'deepseek-monthly', modelId: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash 专属额度', limit: 800, used: 900, remaining: 100, resetInMs: 7 * 86400000 },
      { id: 'only-used', modelId: 'm', limit: 100, used: 30 },
      { id: 'too-far', modelId: 'm', limit: 100, remaining: 50, resetInMs: 60 * 86400000 },
    ],
  })
  assert.deepEqual(projected.caps, [
    { id: 'deepseek-monthly', modelId: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash 专属额度', limit: 800, used: 800, remaining: 100, resetInMs: 7 * 86400000 },
    { id: 'only-used', modelId: 'm', limit: 100, used: 30, remaining: 70 },
    { id: 'too-far', modelId: 'm', limit: 100, used: 50, remaining: 50 },
  ])
})

test('Step Plan：沿用上次实测池时保留陈旧标记', () => {
  const projected = projectApiKeyQuota({
    status: 'ready', windows: [], updatedAt: 1,
    caps: [{ id: 'deepseek-monthly', modelId: 'deepseek-v4.1-flash', limit: 800, remaining: 200, stale: true }],
  })
  assert.equal(projected.caps[0].stale, true)
})

test('Step Plan：粘贴会话的有效性判据走控制台 RPC', async () => {
  const requests = []
  const fetchJson = async request => {
    requests.push(request)
    return requests.length === 1 ? {} : { code: 'unauthenticated' }
  }
  assert.equal(await spec.consoleLogin.verify('Oasis-Token=tok', fetchJson), true)
  assert.equal(await spec.consoleLogin.verify('Oasis-Token=bad', fetchJson), false)
  assert.equal(requests[0].url, RATE_LIMIT_URL)
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].headers['oasis-token'], 'tok')
})

test('Step Plan：access 过期时用 refresh 半段续期，身份保持稳定', async () => {
  const oldRefresh = jwt(Math.floor(Date.now() / 1000) + 30 * 86400)
  const oldAccess = jwt(Math.floor(Date.now() / 1000) - 60)
  const newAccess = jwt(Math.floor(Date.now() / 1000) + 1800)
  const session = `Oasis-Token=${oldAccess}...${oldRefresh}; Oasis-Webid=device-1`
  assert.equal(spec.consoleSessionNeedsRefresh(session), true)
  assert.equal(spec.consoleSessionIdentity(session), oldRefresh)
  const requests = []
  const renewed = await spec.refreshConsoleSession(session, async request => {
    requests.push(request)
    return { accessToken: { raw: newAccess }, refreshToken: { raw: oldRefresh } }
  })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, REFRESH_URL)
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].body, '{}')
  assert.equal(renewed, `Oasis-Token=${newAccess}...${oldRefresh}; Oasis-Webid=device-1`)
  assert.equal(spec.consoleSessionIdentity(renewed), oldRefresh)
  assert.equal(spec.consoleSessionNeedsRefresh(renewed), false)
})

test('Step Plan：控制台 401 后续期并重试专属池一次', async () => {
  const oldRefresh = jwt(Math.floor(Date.now() / 1000) + 30 * 86400)
  const oldAccess = jwt(Math.floor(Date.now() / 1000) + 1800)
  const newAccess = jwt(Math.floor(Date.now() / 1000) + 1800)
  const calls = []
  const quota = await readApiKeyQuota(spec, async request => {
    calls.push(request.url)
    if (request.url === REFRESH_URL) return { accessToken: { raw: newAccess }, refreshToken: { raw: oldRefresh } }
    if (request.url === RATE_LIMIT_URL) {
      if (calls.filter(url => url === RATE_LIMIT_URL).length === 1) {
        throw Object.assign(new Error('expired'), { status: 401 })
      }
      return poolResponse()
    }
    return usage
  }, undefined, {}, `Oasis-Token=${oldAccess}...${oldRefresh}`, 'sk-FAKESTEPKEY')
  assert.deepEqual(calls, [
    'https://api.stepfun.com/step_plan/v1/usage', RATE_LIMIT_URL, REFRESH_URL, RATE_LIMIT_URL,
  ])
  assert.equal(quota.caps[0].remaining, 700000000)
  assert.equal(quota.consoleSession, `Oasis-Token=${newAccess}...${oldRefresh}`)
})

test('Step Plan：多批加油包合并成一个窗口，到期取最早一批（不再产生重复窗口 id）', () => {
  const now = Date.now()
  const quota = spec.keyQuota.read([{ quota: { credit_buckets: [
    { type: 'subscription', total: '1600000000', remaining: '1000000000', resets_at_ms: now + 10 * 86400000 },
    { type: 'pack', total: '400000000', remaining: '100000000', expires_at_ms: now + 20 * 86400000 },
    { type: 'pack', total: '1600000000', remaining: '1600000000', expires_at_ms: now + 5 * 86400000 },
  ] } }])
  const packs = quota.windows.filter(row => row.id === 'pack-credits')
  assert.equal(packs.length, 1)
  assert.equal(packs[0].limit, 2000000000)
  assert.equal(packs[0].remaining, 1700000000)
  assert.ok(packs[0].resetInMs > 4 * 86400000 && packs[0].resetInMs <= 5 * 86400000)
  // 单批加油包也用它自己的到期时间。
  const single = spec.keyQuota.read([{ quota: { credit_buckets: [{ type: 'pack', total: '400000000', remaining: '400000000', expires_at_ms: now + 3 * 86400000 }] } }])
  assert.ok(single.windows[0].resetInMs > 2 * 86400000)
})
