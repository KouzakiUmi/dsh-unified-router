import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../vendor/sensenova-token-plan/llm-adapter-core.js', import.meta.url), 'utf8')
const pure = source.slice(source.indexOf('//#region src/host/llm-retry.ts'), source.indexOf('//#region src/host/llm-adapter-core.ts'))
const context = {}
vm.runInNewContext(`${pure}\nthis.api = { shouldReclassifyQuotaToRate, buildRetryPolicyConfig, reclassifyFinish }`, context)
const { shouldReclassifyQuotaToRate, buildRetryPolicyConfig, reclassifyFinish } = context.api

test('商汤共享资源池耗尽保持 QUOTA，不按 RPM 原位重试', () => {
  for (const message of [
    '429 resource pool tpm exhausted',
    '429 resource pool instance tpm exhausted',
    '{"type":"quota_exceeded_error","message":"resource pool tpm exhausted"}',
  ]) assert.equal(shouldReclassifyQuotaToRate({ code: 'QUOTA', message }), false, message)
})

test('商汤普通 RPM/TPM 仍纠正为 RATE_LIMIT 并有界退避', () => {
  assert.equal(shouldReclassifyQuotaToRate({ code: 'QUOTA', message: '429 rpm limit exceeded' }), true)
  const policy = buildRetryPolicyConfig()
  assert.equal(policy.maxRetries, 8)
  assert.ok(policy.retryableCodes.includes('RATE_LIMIT'))
  assert.ok(!policy.retryableCodes.includes('QUOTA'))
})

test('商汤 RPM 纠正不丢弃上游 Retry-After，交由宿主退避遵守', () => {
  const chunk = { type: 'finish', reason: { kind: 'error', failure: {
    code: 'QUOTA', message: '429 rpm limit exceeded', providerRetryAfterMs: 60_000,
  } } }
  const result = reclassifyFinish(chunk)
  assert.equal(result.reason.failure.code, 'RATE_LIMIT')
  assert.equal(result.reason.failure.providerRetryAfterMs, 60_000)
})
