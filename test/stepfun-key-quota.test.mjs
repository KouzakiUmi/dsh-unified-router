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
