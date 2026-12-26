import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { publicManagedWindow } from '../lib/managed-channel.js'

// 只模拟账户请求边界，固定方法、路径及信号。任何测试都不读取本机账号或访问上游。
const moduleURL = new URL('../lib/managed-providers/quwork-usage.js', import.meta.url)
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === moduleURL.href && specifier === './quwork-auth.js') {
      return { shortCircuit: true, url: 'data:text/javascript,export const quWorkAccountRequest=(h,p,o)=>h.request(p,o)' }
    }
    return next(specifier, context)
  },
})
const { fetchQuWorkUsage, quWorkCheckin, quWorkCheckinStatus } = await import(moduleURL.href).finally(() => hooks.deregister())

const self = 'GET /api/user/self'
const status = 'GET /api/user/daily-reward/status'
const claim = 'POST /api/user/daily-reward/claim'
const reset = 4_000_000_000
function account(...replies) {
  const calls = []
  const handle = {
    entry: { id: 'example', uid: '42' },
    isAccountCurrent: async () => true,
    async request(path, { method = 'GET', signal }) {
      calls.push({ key: method + ' ' + path, signal })
      const next = replies.shift()
      if (next instanceof Error) throw next
      return typeof next === 'function' ? next() : next
    },
    check(keys, signal) {
      assert.deepEqual(calls.map(c => c.key), keys)
      for (const call of calls) assert.equal(call.signal, signal)
    },
  }
  return handle
}

test('QuWork 总额以 self 的读数为准，订阅、永久和限时积分独立，零余额保留', async () => {
  const handle = account({
    id: 42, private: 'unrelated-field',
    points_entitlement: {
      total_points: '0.00', limited_points: '0', permanent_points: 0,
      active_subscription: {
        plan_name: 'QuWork Pro', total_points: 200, used_points: 0, remaining_points: '107.58',
        expires_at: 2_000_000_000, extra: 'private',
      },
    },
  })
  const { signal } = new AbortController()
  const usage = await fetchQuWorkUsage(handle, { signal })
  assert.deepEqual(usage, {
    signedIn: true, balance: 0, unit: '积分', plan: 'QuWork Pro',
    windows: [
      { name: '永久积分', balance: 0, unit: '积分' },
      { name: '限时积分', balance: 0, unit: '积分' },
      { name: '订阅积分', balance: 107.58, unit: '积分', limit: 200, expiresAt: '2033-05-18T03:33:20.000Z' },
    ],
  })
  assert.equal(publicManagedWindow(usage.windows.at(-1)).expiresAt, '2033-05-18T03:33:20.000Z')
  handle.check([self], signal)
})

test('QuWork 缺总额不把各池相加，完整的订阅总额与已用可算剩余，不用用户额度代替积分', async () => {
  const handle = account({
    quota: 42000, pointsEntitlement: {
      permanentPoints: '13.5', limitedPoints: null,
      activeSubscription: { planName: 'bad\nvalue', totalPoints: '100', usedPoints: 30, expiresAt: 0 },
    },
  })
  assert.deepEqual(await fetchQuWorkUsage(handle), {
    signedIn: true, balance: null, unit: '积分', plan: '',
    windows: [{ name: '永久积分', balance: 13.5, unit: '积分' }, { name: '订阅积分', balance: 70, unit: '积分', limit: 100 }],
  })
  handle.check([self])
})

test('QuWork 空钱包、非法数字与上游故障不显示假零，不透出响应正文', async () => {
  const unavailable = { signedIn: true, error: 'upstream_error', balance: null, windows: [] }
  for (const total_points of [undefined, true, null, ' ', '0x10', '1e5', Infinity, -2]) {
    assert.deepEqual(await fetchQuWorkUsage(account({ points_entitlement: { total_points } })), unavailable)
  }
  assert.deepEqual(await fetchQuWorkUsage(account(new Error('untrusted upstream detail'))), unavailable)
  const expired = Object.assign(new Error('untrusted auth detail'), { code: 'auth_expired' })
  assert.deepEqual(await fetchQuWorkUsage(account(expired)), { ...unavailable, signedIn: false, error: 'auth_expired' })
})

test('QuWork 签到只在明确可领时发一次 POST，已领回执和读状态都不重复提交', async () => {
  const result = { granted: true, points: '100', consecutive_days: 7, extra: 'private' }
  const observed = { claimed: true, can_claim: false, points: '100', consecutive_days: 7, next_refresh_at: reset }
  const { signal } = new AbortController()
  const handle = account({ claimed: false, can_claim: true, next_refresh_at: reset }, result, observed, observed, observed, { can_claim: true })
  assert.deepEqual(await quWorkCheckin(handle, { signal }), { outcome: 'claimed', credit: 100, streak: 7 })
  assert.deepEqual(await quWorkCheckin(handle, { signal }), { outcome: 'already-claimed', credit: 100, streak: 7 })
  assert.deepEqual(await quWorkCheckinStatus(handle, { signal }), { outcome: 'done', credit: 100, streak: 7 })
  assert.deepEqual(await quWorkCheckinStatus(handle, { signal }), { outcome: 'not-claimed' })
  handle.check([status, claim, status, status, status, status], signal)
})

test('QuWork 微信确认、不可领、身份变化和不明状态均不写，不可领不冒认成功', async () => {
  for (const [payload, outcome, extra = {}] of [
    [{ wechat_required: true, can_claim: true }, 'ineligible', { actionRequired: true }],
    [{ claimed: false, can_claim: false }, 'inactive'],
    [{ claimed: true, can_claim: true }, 'failed'],
    [{ claimed: 'false', can_claim: true }, 'failed'],
    [{ can_claim: true, wechat_required: 'false' }, 'failed'],
    [{ points: 10 }, 'failed'],
    [new Error('upstream unavailable'), 'failed'],
  ]) {
    const handle = account(payload)
    assert.deepEqual(await quWorkCheckin(handle), { outcome, unsubmitted: true, ...extra })
    handle.check([status])
  }
  const changed = account(() => {
    changed.isAccountCurrent = async () => false
    return { can_claim: true }
  })
  assert.deepEqual(await quWorkCheckin(changed), { outcome: 'failed', unsubmitted: true })
  changed.check([status])
  const stale = account()
  assert.deepEqual(await quWorkCheckin(stale, { businessDate: '2000-01-01' }), { outcome: 'failed', unsubmitted: true })
  stale.check([])
})

test('QuWork 提交不明保留 pending，查询只读，奖励数字、通用成功和空响应均不作为回执', async () => {
  for (const reply of [{ points: 10 }, { success: true }, { granted: false }, {}, null, new Error('timeout')]) {
    const handle = account({ can_claim: true, next_refresh_at: reset }, reply,
      { claimed: true, points: 0, consecutive_days: 2, next_refresh_at: reset })
    assert.deepEqual(await quWorkCheckin(handle), {
      outcome: 'pending', pendingReason: reply instanceof Error ? 'no-response' : 'response-unconfirmed',
    })
    assert.deepEqual(await quWorkCheckinStatus(handle), { outcome: 'done', credit: 0, streak: 2 })
    handle.check([status, claim, status])
  }
})

test('QuWork 状态不带重置时刻时照常领取，仍以回读 claimed 为准', async () => {
  const handle = account({ can_claim: true }, { granted: true, points: 100 }, { claimed: true, can_claim: false, points: 100 })
  assert.deepEqual(await quWorkCheckin(handle), { outcome: 'claimed', credit: 100 })
  handle.check([status, claim, status])
})

test('QuWork 领取后重置周期变化时不确认到账', async () => {
  const handle = account({ can_claim: true, next_refresh_at: reset }, { granted: true, points: 100 },
    { claimed: true, can_claim: false, points: 100, next_refresh_at: reset + 86_400 })
  assert.deepEqual(await quWorkCheckin(handle), { outcome: 'pending', pendingReason: 'response-unconfirmed' })
  handle.check([status, claim, status])
})

test('QuWork 明确 4xx/业务拒绝记 rejected，鉴权与限流记 failed，不混入 pending', async () => {
  for (const [error, outcome] of [
    [Object.assign(new Error('private upstream detail'), { code: 'request_rejected' }), 'rejected'],
    [Object.assign(new Error('private upstream detail'), { code: 'auth_expired' }), 'failed'],
    [Object.assign(new Error('private upstream detail'), { code: 'rate_limited' }), 'failed'],
    [Object.assign(new Error('private upstream detail'), { code: 'upstream_error' }), 'pending'],
  ]) {
    const handle = account({ can_claim: true, next_refresh_at: reset }, error, { can_claim: true, next_refresh_at: reset })
    const first = await quWorkCheckin(handle)
    assert.deepEqual(first, outcome === 'pending'
      ? { outcome, pendingReason: 'no-response' }
      : { outcome })
    assert.doesNotMatch(JSON.stringify(first), /private upstream detail/)
    handle.check([status, claim])
  }
})

test('QuWork 账号查询取消不吞异常，预检取消不提交', async () => {
  for (const fn of [fetchQuWorkUsage, quWorkCheckin, quWorkCheckinStatus]) {
    const stop = new AbortController()
    const handle = account(() => {
      stop.abort()
      return { can_claim: true, next_refresh_at: reset }
    })
    await assert.rejects(fn(handle, { signal: stop.signal }), { name: 'AbortError' })
    handle.check([fn === fetchQuWorkUsage ? self : status], stop.signal)
  }
})
