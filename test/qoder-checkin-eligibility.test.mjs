// Qoder CN 签到资格判定回归：体验版（personal_standard）自 2026-11-19 起被
// 官方排除在每日 100 Credits 活动外（https://docs.qoder.cn/events/100credits）。
// 资格结论优先于「未开通」提示 —— 对体验版说「去客户端登录激活」是误导。
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const kernel = new URL('./kernel.mjs', import.meta.url).href
const hooks = registerHooks({
  resolve(id, context, next) {
    return id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, context)
  },
})
const { outputFiles } = await build({
  stdin: {
    contents: `
      export { fetchQoderCheckinStatus, claimQoderDailyCheckin, isQoderNotActivated } from './vendor/channel-pack/src/qoder-credits.ts'
      export { QODER_CN } from './vendor/channel-pack/src/qoder-product.ts'
    `,
    resolveDir: root, sourcefile: 'qoder-checkin-eligibility-entry.ts', loader: 'ts',
  },
  bundle: true, write: false, platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'],
})
const { fetchQoderCheckinStatus, claimQoderDailyCheckin, isQoderNotActivated, QODER_CN } =
  await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)
hooks.deregister()

const credential = { accessToken: 'fixture-token', uid: 'fixture-user' }
// 2026-12-13 12:00（UTC+8）：活动已刷新（每日 10:00）。
const NOW = Date.parse('2026-12-13T12:00:00+08:00')

function stub({ campaigns, userType, addOnQuota }) {
  return async (url) => {
    const target = String(url)
    if (target.includes('/campaigns')) return Response.json({ showCampaign: true, claimable: false, campaigns })
    if (target.includes('/usage') || target.includes('/me')) {
      return Response.json({ qoderUsage: { userType, ...(addOnQuota !== undefined ? { addOnQuota } : {}) } })
    }
    return Response.json({})
  }
}

test('体验版无每日权益活动：状态与领取都给资格结论，不提示去登录激活', async () => {
  const fetcher = stub({ campaigns: [], userType: 'personal_standard' })
  const status = await fetchQoderCheckinStatus(credential, QODER_CN, fetcher, NOW)
  assert.equal(status.planIneligible, true)
  assert.notEqual(status.actionRequired, true, '资格结论不是「去别处操作就能开通」')
  const outcome = await claimQoderDailyCheckin(credential, QODER_CN, fetcher, NOW)
  assert.equal(outcome.kind, 'inactive')
  assert.equal(outcome.unsubmitted, true)
  assert.notEqual(outcome.actionRequired, true)
  assert.match(outcome.message, /体验版|2026-11-19/)
})

test('付费/试用版缺 addOnQuota 仍按未开通提示（actionRequired），不被资格结论抢走', async () => {
  const fetcher = stub({ campaigns: [], userType: 'personal_professional' })
  const status = await fetchQoderCheckinStatus(credential, QODER_CN, fetcher, NOW)
  assert.notEqual(status.planIneligible, true)
  assert.equal(status.actionRequired, true)
  const outcome = await claimQoderDailyCheckin(credential, QODER_CN, fetcher, NOW)
  assert.equal(outcome.actionRequired, true)
})

test('体验版但有 CLAIMABLE 活动（如有效会员卡）：正常可领，不被套餐标签误挡', async () => {
  const fetcher = stub({
    campaigns: [{ campaignId: 'card-1', actionType: 'CLAIM_BENEFIT', claimStatus: 'CLAIMABLE', benefit: { amount: 100 } }],
    userType: 'personal_standard',
  })
  const status = await fetchQoderCheckinStatus(credential, QODER_CN, fetcher, NOW)
  assert.notEqual(status.planIneligible, true)
  assert.equal(status.todayCheckedIn, false)
  assert.equal(status.dailyCredit, 100)
})

test('Qoder 领取响应兼容嵌套 data.status，并保留积分到期记录', async () => {
  const fetcher = async url => {
    const target = String(url)
    if (target.includes('/campaigns/') && target.endsWith('/claim')) return Response.json({ data: {
      status: 'CLAIMED', benefit: { amount: 100 }, expiresAt: '2027-01-01T00:00:00.000Z',
    } })
    if (target.includes('/campaigns')) return Response.json({ showCampaign: true, claimable: true, campaigns: [
      { campaignId: 'card-1', actionType: 'CLAIM_BENEFIT', claimStatus: 'CLAIMABLE', benefit: { amount: 100 } },
    ] })
    return Response.json({})
  }
  const outcome = await claimQoderDailyCheckin(credential, QODER_CN, fetcher, NOW)
  assert.equal(outcome.kind, 'claimed')
  assert.equal(outcome.credit, 100)
  assert.deepEqual(outcome.grants, [{ amount: 100, expiresAtMs: Date.parse('2027-01-01T00:00:00.000Z') }])
})

test('Qoder 设备锁 failureCode 不被 replayed 吞掉，按已领但说明设备原因', async () => {
  const fetcher = async url => {
    const target = String(url)
    if (target.includes('/campaigns/') && target.endsWith('/claim')) return Response.json({
      replayed: true, failureCode: 'SAME_PERSON_ALREADY_CLAIMED',
    })
    if (target.includes('/campaigns')) return Response.json({ showCampaign: true, claimable: true, campaigns: [
      { campaignId: 'card-1', actionType: 'CLAIM_BENEFIT', claimStatus: 'CLAIMABLE', benefit: { amount: 100 } },
    ] })
    return Response.json({})
  }
  const outcome = await claimQoderDailyCheckin(credential, QODER_CN, fetcher, NOW)
  assert.equal(outcome.kind, 'already-claimed')
  assert.match(outcome.message, /设备锁|其它 Qoder 账号/)
})

test('isQoderNotActivated 原判据不变：有权益活动或 addOnQuota 存在（含 0）都不算未开通', () => {
  const campaigns = { showCampaign: true, claimable: false, campaigns: [] }
  assert.equal(isQoderNotActivated(campaigns, { qoderUsage: {} }), true)
  assert.equal(isQoderNotActivated(campaigns, { qoderUsage: { addOnQuota: { total: 100, remaining: 0 } } }), false)
  assert.equal(isQoderNotActivated({ ...campaigns, campaigns: [{ campaignId: 'c', actionType: 'CLAIM_BENEFIT', claimStatus: 'CLAIMED' }] }, { qoderUsage: {} }), false)
  assert.equal(isQoderNotActivated(undefined, { qoderUsage: {} }), false)
})
