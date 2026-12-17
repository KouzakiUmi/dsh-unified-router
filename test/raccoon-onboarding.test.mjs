// Raccoon 保留能力的离线回归（每日打卡已移除，仅登录奖励与余额）。
// 2026-12-13 随每日领取功能删除原 raccoon-checkin 用例后，把与登录奖励/余额
// 相关的五个用例抽出来继续守：余额只读与组织头、账单不完整不推断、畸形回执
// 只报待确认、无金额不编造、多页 cursor 与命中早停。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

function installSourceHooks() {
  return registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL !== undefined) {
        const parent = fileURLToPath(context.parentURL)
        if (parent.includes(`${path.sep}channel-pack${path.sep}src${path.sep}`)) {
          const candidate = path.resolve(path.dirname(parent), specifier.replace(/\.js$/u, '.ts'))
          if (fs.existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true }
        }
      }
      return next(specifier, context)
    },
  })
}
const hooks = installSourceHooks()
const { claimRaccoonLoginReward, fetchRaccoonCreditBalance, fetchRaccoonOnboardingStatus, chinaDayEndMs } =
  await import('../vendor/channel-pack/src/raccoon-credits.ts')
const { RACCOON } = await import('../vendor/channel-pack/src/raccoon-product.ts')

test.after(() => hooks.deregister())

const credential = { access_token: 'test-access-token' }
const json = (payload) => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })

const todayKey = () => new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)

function billsFetcher(pages, { fail = false } = {}) {
  let n = 0
  return {
    fetcher: async (url) => {
      assert.match(String(url), /\/points\/v2\/bills/)
      if (fail) return json({ code: 50000, message: 'bills unavailable' })
      const page = pages[Math.min(n, pages.length - 1)]
      n += 1
      return json({ code: 0, data: page })
    },
    calls: () => n,
  }
}

const grant = (points, extra = {}) => ({
  bill_id: `bill-${points}-${Math.random().toString(36).slice(2, 8)}`,
  points,
  created_at: `${todayKey()}T15:06:25`,
  biz_type: 'daily_grant',
  event_name: '每日积分发放',
  ...extra,
})


test('余额始终只读，个人不发组织头，组织账号保持原组织范围', async () => {
  for (const identity of [undefined, 'personal', 'org-code-fixture']) {
    const dayEndBefore = chinaDayEndMs(Date.now())
    const balance = await fetchRaccoonCreditBalance(RACCOON, { ...credential, office_identity: identity }, async (url, init) => {
      assert.match(String(url), /\/points\/v1\/balance$/)
      assert.equal(init.method, 'GET')
      assert.equal(init.headers['X-Org-Code'], identity === 'org-code-fixture' ? identity : undefined)
      return json({ code: 0, data: { available_points: 570, daily_points: 469, reward_points: 101 } })
    })
    assert.equal(balance.total, 570)
    assert.equal(balance.packages.find(p => p.name === '每日积分').remaining, 469)
    // 每日积分带自然日失效时刻（UTC+8 次日 0 点）；奖励积分无已确认到期，不推导。
    const dailyPkg = balance.packages.find(p => p.name === '每日积分')
    assert.ok([dayEndBefore, chinaDayEndMs(Date.now())].includes(dailyPkg.deductionEndTime))
    assert.equal(balance.packages.find(p => p.name === '奖励积分').deductionEndTime, undefined)
  }
})

test('一次性奖励不完整读数为未知；服务端/网络/畸形提交只报告待确认', async () => {
  await assert.rejects(fetchRaccoonOnboardingStatus(RACCOON, credential, async () => json({ code: 0, data: { items: [], has_more: true } })), /暂未核实/)
  const complete = await fetchRaccoonOnboardingStatus(RACCOON, credential, async () => json({ code: 0, data: { items: [] } }))
  assert.equal(complete.claimed, false)
  for (const result of [() => { throw new Error('offline-marker') }, () => json({}), () => json({ data: { granted: true } }), () => json({ code: 0, data: {} }), () => new Response(null, { status: 503 }), () => new Response(JSON.stringify({ code: 50003 }), { status: 503 })]) {
    let submitted = 0
    const outcome = await claimRaccoonLoginReward(RACCOON, credential, (...args) => { submitted++; return result(...args) })
    assert.equal(submitted, 1)
    assert.equal(outcome.kind, 'pending'); assert.equal('credit' in outcome, false)
    assert.doesNotMatch(outcome.message, /offline-marker/)
  }
})

test('登录发放或账单有回执但无金额时，不编造历史活动额度', async () => {
  for (const value of [undefined, 'unknown', -1]) {
    const outcome = await claimRaccoonLoginReward(RACCOON, credential, async () => json({ code: 0, data: { granted: true, popup: { points: value } } }))
    assert.equal(outcome.kind, 'claimed'); assert.equal('credit' in outcome, false)
    const bill = grant(value, { biz_type: 'reward_grant', event_name: '桌面端登录奖励' })
    const status = await fetchRaccoonOnboardingStatus(RACCOON, credential, async () => json({ code: 0, data: { items: [bill] } }))
    assert.deepEqual(status, { claimed: true })
  }
})

test('已看到登录奖励即确认，后面页面不可读不影响', async () => {
  let calls = 0
  const status = await fetchRaccoonOnboardingStatus(RACCOON, credential, async () => {
    assert.equal(++calls, 1)
    return json({ code: 0, data: { next_cursor: 'unavailable', items: [grant(3111, { biz_type: 'reward_grant', event_name: '桌面端登录奖励' })] } })
  })
  assert.deepEqual(status, { claimed: true, points: 3111 })
})

test('登录奖励查询同样读完 income 多页，不被其它流水挤出', async () => {
  const login = grant(3000, { biz_type: 'reward_grant', event_name: '桌面端登录奖励' })
  const calls = []
  const status = await fetchRaccoonOnboardingStatus(RACCOON, credential, async url => {
    const text = String(url)
    calls.push(text)
    assert.match(text, /type=income/)
    if (!text.includes('cursor=')) {
      return json({ code: 0, data: { items: [{ bill_id: 'other', points: 10, created_at: `${todayKey()}T09:00:00`, biz_type: 'reward_grant', event_name: '其它奖励' }], next_cursor: 'reward-page' } })
    }
    assert.match(text, /cursor=reward-page/)
    return json({ code: 0, data: { items: [login] } })
  })
  assert.deepEqual(status, { claimed: true, points: 3000 })
  assert.equal(calls.length, 2)
})

// ── 异步结算与上游回执（2026-12-07 实测：发放落账晚于触发回包数秒）──
// 断言的是功能：迟到的发放终被确认、金额来自真实账单/回执、绝不重新触发领取。
