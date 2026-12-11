/**
 * Raccoon 每日签到（`checkInRaccoon`）。
 *
 * ## 被测契约
 *
 * 上游**没有专门的签到端点**：当日积分由服务端在收到**带桌面端头**的
 * `GET /api/web/office/v3/setting_info` 时发放（`biz_type: 'daily_grant'`）。
 * 因此签到 = 发一次该 GET，再由 `/points/v2/bills?type=income` 的前后差值确认新增金额。
 *
 * 1. **新增即以账单为准**：只统计「当天 + 正积分 + 发放类 biz_type」的新增行，
 *    金额取 `points` 之和 —— 不按余额推断（余额是多个来源的合计）。
 * 2. **不重复加钱**：第二次调用账单无新增 ⇒ `already-claimed`，绝不报 `claimed: 0`。
 * 3. **账单读不到不编造**：返回回包未确认，
 *    而不是声称一个没确认的金额。
 * 4. **失败如实上报**：`setting_info` 非 0 码 ⇒ `failed` 且带上游 code。
 * 5. **必须带桌面端头**：缺 `X-Client-Platform` 时上游不发放。
 *
 * 实测依据：Magpie 的 `opencode-raccoon-auth` 插件（`performCheckIn`）用同一路径
 * 在 2026-11-17…11-24 连续签到成功，日志形如
 * `plugin check-in: Raccoon-pu-… +300` / `+500` / `: done`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 让单测能直接 import `vendor/channel-pack/src/*.ts`（同 raccoon-thinking 测试）。 */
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

installSourceHooks()
const { checkInRaccoon, checkinStatusRaccoon, claimRaccoonLoginReward, fetchRaccoonCreditBalance, fetchRaccoonOnboardingStatus } = await import('../vendor/channel-pack/src/raccoon-credits.ts')
const { RACCOON } = await import('../vendor/channel-pack/src/raccoon-product.ts')

/** 北京时间（UTC+8）的「今天」——与被测函数的口径一致。 */
const todayKey = () => new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
const yesterdayKey = () => new Date(Date.now() + 8 * 60 * 60 * 1000 - 86_400_000).toISOString().slice(0, 10)

const credential = { access_token: 'test-access-token' }
const json = (payload) => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })

/**
 * 桩 fetcher：`/setting_info` 回一个可配置的响应，`/bills` 第一次回 before、
 * 第二次回 after（模拟「签到前快照 → 签到后比对」）。
 */
function stubFetcher({ before = [], after = [], settingInfo, billsFail = false } = {}) {
  let billCalls = 0
  const calls = []
  const fetcher = async (url, init) => {
    const text = String(url)
    calls.push({ url: text, init })
    if (text.includes('/office/v3/setting_info')) {
      return settingInfo ?? json({ code: 0, data: { ok: true } })
    }
    if (text.includes('/points/v2/bills')) {
      if (billsFail) return json({ code: 50000, message: 'bills unavailable' })
      billCalls += 1
      return json({ code: 0, data: { items: billCalls === 1 ? before : after } })
    }
    throw new Error(`unexpected url: ${text}`)
  }
  return { fetcher, calls, billCalls: () => billCalls }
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
    const balance = await fetchRaccoonCreditBalance(RACCOON, { ...credential, office_identity: identity }, async (url, init) => {
      assert.match(String(url), /\/points\/v1\/balance$/)
      assert.equal(init.method, 'GET')
      assert.equal(init.headers['X-Org-Code'], identity === 'org-code-fixture' ? identity : undefined)
      return json({ code: 0, data: { available_points: 570, daily_points: 469, reward_points: 101 } })
    })
    assert.equal(balance.total, 570)
    assert.equal(balance.packages.find(p => p.name === '每日积分').remaining, 469)
  }
})

test('签到：一次性登录奖励既不算已签到，也不计入本次发放', async () => {
  const login = grant(3000, { biz_type: 'reward_grant', event_name: '桌面端登录奖励' })
  const unknown = grant(500, { biz_type: '', event_name: '' })
  const daily = grant(300.25, { biz_type: '', event_name: '每日积分发放' })
  const onlyRewards = stubFetcher({ before: [login], after: [login, unknown] })
  assert.equal((await checkInRaccoon(RACCOON, credential, onlyRewards.fetcher, { settleDelaysMs: [] })).kind, 'pending')
  const mixed = stubFetcher({ before: [], after: [daily, daily, login, unknown] })
  assert.equal((await checkInRaccoon(RACCOON, credential, mixed.fetcher)).credit, 300.25)
})

test('签到：账单新增即按差值回报 claimed 与金额，且请求带桌面端头', async () => {
  const { fetcher, calls } = stubFetcher({ before: [], after: [grant(300)] })
  const outcome = await checkInRaccoon(RACCOON, credential, fetcher)

  assert.equal(outcome.kind, 'claimed')
  assert.equal(outcome.credit, 300)
  // 连续天数上游不回报 → 报 0，不猜。
  assert.equal(outcome.streakDays, 0)

  // 顺序固定：先快照、再触发、再比对。
  // 账单走 v2（官方 `getBills` 的端点），余额仍走 v1/balance —— 两个前缀不同。
  assert.match(calls[0].url, /\/points\/v2\/bills/)
  assert.match(calls[1].url, /\/office\/v3\/setting_info/)
  assert.match(calls[2].url, /\/points\/v2\/bills/)
  // cursor 分页：带 `paging.limit` 与 `type=income`，且**不带** `paging.offset`
  // （v2 不认 offset，那是旧 v1 的写法）。
  assert.match(calls[0].url, /paging\.limit=20/)
  assert.match(calls[0].url, /type=income/)
  assert.equal(calls[0].url.includes('paging.offset'), false)

  // 桌面端头是发放的前提。
  assert.equal(calls[1].init.headers['X-Client-Platform'], RACCOON.clientPlatform)
  assert.equal(calls[1].init.method, 'GET')
})

test('签到：第二次调用无新增账单 ⇒ already-claimed，绝不报 0 积分', async () => {
  const same = grant(300)
  const { fetcher } = stubFetcher({ before: [same], after: [same] })
  const outcome = await checkInRaccoon(RACCOON, credential, fetcher)

  assert.equal(outcome.kind, 'already-claimed')
  assert.equal(outcome.message, '今日已签到')
  assert.equal('credit' in outcome, false)
})

test('签到：只统计当天新增，前一天与负积分/消费行不计入', async () => {
  const { fetcher } = stubFetcher({
    before: [],
    after: [
      grant(300),
      grant(500, { event_name: '连续签到奖励' }),
      // 昨天的不算（跨日重算会让今天的数字虚高）。
      { bill_id: 'old', points: 300, created_at: `${yesterdayKey()}T23:59:59`, biz_type: 'daily_grant' },
      // 消费/扣减不算（负积分）。
      { bill_id: 'spend', points: -120, created_at: `${todayKey()}T15:10:00`, biz_type: 'consume' },
    ],
  })
  const outcome = await checkInRaccoon(RACCOON, credential, fetcher)

  assert.equal(outcome.kind, 'claimed')
  assert.equal(outcome.credit, 800)
})

test('签到：setting_info 非 0 码 ⇒ failed 并带上游 code', async () => {
  const { fetcher } = stubFetcher({
    before: [],
    after: [grant(300)],
    settingInfo: json({ code: 40003, message: 'token invalid' }),
  })
  const outcome = await checkInRaccoon(RACCOON, credential, fetcher)

  assert.equal(outcome.kind, 'failed')
  assert.equal(outcome.code, 40003)
  assert.equal(outcome.message, '签到请求失败')
})

test('签到：账单读不到时报回包未确认，而不是已领', async () => {
  const { fetcher } = stubFetcher({ billsFail: true })
  const outcome = await checkInRaccoon(RACCOON, credential, fetcher)

  assert.equal(outcome.kind, 'pending')
  assert.equal(outcome.pendingReason, 'response-unconfirmed')
  assert.equal('credit' in outcome, false)
})

test('签到：空账单或触发未回包都不推断已签', async () => {
  const { fetcher } = stubFetcher()
  const replied = await checkInRaccoon(RACCOON, credential, fetcher, { settleDelaysMs: [] })
  assert.equal(replied.pendingReason, 'response-unconfirmed')
  const lost = await checkInRaccoon(RACCOON, credential, (url, init) => {
    if (String(url).includes('/setting_info')) throw new Error('offline')
    return fetcher(url, init)
  })
  assert.equal(lost.pendingReason, 'no-response')
})

test('账单端点：走 v2 + cursor 分页，个人账号在 v1/v2 都不发 X-Org-Code', async () => {
  // 官方 1.2.7 的 `getBills` 用 `points/v2/bills` + `paging.limit` / `type` / `cursor`；
  // 余额仍是 `points/v1/balance`。两个前缀不同版，必须分别判定。
  const seen = []
  for (const identity of [undefined, 'personal', 'org-code-fixture']) {
    await fetchRaccoonCreditBalance(
      RACCOON,
      { ...credential, office_identity: identity },
      async (url, init) => {
        seen.push({ url: String(url), init })
        const items = [{ bill_id: 'b1', points: 300, created_at: `${todayKey()}T10:00:00`, biz_type: 'daily_grant', event_name: '每日积分发放' }]
        if (String(url).includes('/balance')) {
          return json({ code: 0, data: { available_points: 300 } })
        }
        return json({ code: 0, data: { items } })
      },
    )
  }

  // 余额：v1 前缀，且个人账号不带组织头（既有行为不变）。
  const balances = seen.filter(call => call.url.includes('/balance'))
  for (const call of balances) {
    assert.match(call.url, /\/points\/v1\/balance$/)
  }
  assert.equal(balances[0].init.headers['X-Org-Code'], undefined)
  assert.equal(balances[1].init.headers['X-Org-Code'], undefined)
  assert.equal(balances[2].init.headers['X-Org-Code'], 'org-code-fixture')

  // 账单：v2 前缀。⚠️ 旧实现只按 `points/v1` 判前缀就剥组织头，
  // 换成 v2 后个人账号会把 `X-Org-Code: personal` 漏发出去 —— 这条专防它。
  const billCalls = []
  for (const identity of [undefined, 'personal', 'org-code-fixture']) {
    await checkInRaccoon(RACCOON, { ...credential, office_identity: identity }, async (url, init) => {
      const text = String(url)
      if (text.includes('/office/v3/setting_info')) return json({ code: 0, data: {} })
      if (text.includes('/points/v2/bills')) billCalls.push({ identity, url: text, headers: init.headers })
      return json({ code: 0, data: { items: [] } })
    }, { settleDelaysMs: [] })
  }
  // 每次签到会读两次账单（前快照 + 后比对），取第一次即可。
  const byIdentity = new Map()
  for (const call of billCalls) {
    if (!byIdentity.has(call.identity)) byIdentity.set(call.identity, call)
  }
  assert.equal(byIdentity.size, 3, '三种身份都应读到 v2 账单')
  for (const [identity, call] of byIdentity) {
    assert.match(call.url, /\/points\/v2\/bills\?/)
    assert.match(call.url, /type=income/)
    if (identity === undefined || identity === 'personal') {
      // 个人账号（含无身份）一律不发组织头 —— v1 与 v2 同规则。
      assert.equal(call.headers['X-Org-Code'], undefined, `identity=${identity} 不应发 X-Org-Code`)
    } else {
      assert.equal(call.headers['X-Org-Code'], 'org-code-fixture')
    }
  }
})

test('签到账单跟随 next_cursor：每日发放不在第一页也能确认', async () => {
  const daily = grant(300)
  const oldIncome = { bill_id: 'old-income', points: 100, created_at: `${yesterdayKey()}T10:00:00`, biz_type: 'reward_grant', event_name: '其它收入' }
  const calls = []
  let billReads = 0
  const outcome = await checkInRaccoon(RACCOON, credential, async (url, init) => {
    const text = String(url)
    calls.push(text)
    if (text.includes('/setting_info')) return json({ code: 0, data: {} })
    assert.match(text, /type=income/)
    assert.equal(text.includes('paging.offset'), false)
    billReads++
    if (billReads <= 2) {
      // 前快照两页都没有今日发放。
      const first = !text.includes('cursor=')
      return json({ code: 0, data: {
        items: first ? [oldIncome] : [],
        ...(first ? { next_cursor: 'page-2' } : {}),
      } })
    }
    // 后快照：第二页才是今日每日发放。
    const first = !text.includes('cursor=')
    return json({ code: 0, data: {
      items: first ? [oldIncome] : [daily],
      ...(first ? { next_cursor: 'page-2' } : {}),
    } })
  })
  assert.equal(outcome.kind, 'claimed')
  assert.equal(outcome.credit, 300)
  assert.equal(calls.filter(url => url.includes('cursor=page-2')).length, 2)
})

test('带时区的账单按北京时间业务日确定归属', async () => {
  const midnight = Date.parse(`${todayKey()}T00:00:00+08:00`)
  const after = [grant(17, { created_at: new Date(midnight + 1_000).toISOString() }), grant(99, { created_at: new Date(midnight - 1_000).toISOString() })]
  const result = await checkInRaccoon(RACCOON, credential, stubFetcher({ after }).fetcher)
  assert.equal(result.kind, 'claimed'); assert.equal(result.credit, 17)
})

test('账单后页断开、游标循环或超限：已有回执保留，但不虚报新增金额', async () => {
  for (const failure of ['offline', 'loop', 'cap']) for (const visible of ['before', 'after', 'neither']) {
    let stage = 'before', triggers = 0, pages = 0
    const outcome = await checkInRaccoon(RACCOON, credential, async (url, init) => {
      assert.equal(init.redirect, 'error')
      if (String(url).includes('/setting_info')) {
        stage = 'after'; triggers++
        return json({ code: 0, data: {} })
      }
      pages++
      const cursor = new URL(url).searchParams.get('cursor')
      if (cursor && failure === 'offline') throw new Error('offline')
      return json({ code: 0, data: { items: cursor === null && stage === visible ? [grant(300)] : [],
        has_more: true, next_cursor: failure === 'cap' ? `page-${pages}` : 'page-2' } })
    })
    assert.equal(outcome.kind, visible === 'neither' ? 'pending' : 'already-claimed')
    assert.equal('credit' in outcome, false)
    assert.equal(triggers, 1)
    assert.ok(pages <= 20)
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

test('签到：发放晚于回包落账时，只读重读仍能确认本次金额，且绝不重新触发', async () => {
  const amount = 730
  const daily = grant(amount)
  let triggers = 0, billReads = 0
  const fetcher = async url => {
    const text = String(url)
    if (text.includes('/setting_info')) { triggers++; return json({ code: 0, data: {} }) }
    if (text.includes('/points/v2/bills')) {
      billReads++
      // 前快照与触发后的前两次复查都未落账，第三次复查才看到发放（异步结算）。
      return json({ code: 0, data: { items: billReads >= 4 ? [daily] : [] } })
    }
    throw new Error(`unexpected url: ${text}`)
  }
  const outcome = await checkInRaccoon(RACCOON, credential, fetcher, { settleDelaysMs: [0, 0, 0] })
  assert.equal(outcome.kind, 'claimed')
  assert.equal(outcome.credit, amount, '金额来自落账账单，不是猜的')
  assert.equal(triggers, 1, '重读是只读复查，绝不重新触发发放')
})

test('签到：上游回包自带今日已领回执时，账单未落账也确认；金额取发放提示，取不到不报数', async () => {
  const midnight = Date.parse(`${todayKey()}T00:00:00+08:00`)
  const receipt = { daily_point_claim: { enabled: false, status: 'claimed', points: 0, business_date_timestamp: midnight } }
  const popupAmount = 640
  const withPopups = stubFetcher({ settingInfo: json({ code: 0, data: { ...receipt, point_grant_popups: [{ display_name: '每日积分发放', points: popupAmount }] } }) })
  const a = await checkInRaccoon(RACCOON, credential, withPopups.fetcher, { settleDelaysMs: [] })
  assert.equal(a.kind, 'claimed')
  assert.equal(a.credit, popupAmount)
  const noPopups = stubFetcher({ settingInfo: json({ code: 0, data: receipt }) })
  const b = await checkInRaccoon(RACCOON, credential, noPopups.fetcher, { settleDelaysMs: [] })
  assert.equal(b.kind, 'already-claimed')
  assert.equal('credit' in b, false, '回执确认已领但金额未知时不编造数字')
})

test('签到：昨日回执不能确认今日；今日发放已在时不再触发', async () => {
  const yesterdayMidnight = Date.parse(`${todayKey()}T00:00:00+08:00`) - 86_400_000
  const stale = stubFetcher({ settingInfo: json({ code: 0, data: { daily_point_claim: { status: 'claimed', business_date_timestamp: yesterdayMidnight } } }) })
  const outcome = await checkInRaccoon(RACCOON, credential, stale.fetcher, { settleDelaysMs: [] })
  assert.equal(outcome.kind, 'pending', '昨日回执不算今日证据')
  let triggers = 0
  const { fetcher } = stubFetcher({ before: [grant(410)], after: [grant(410)] })
  const wrapped = async (url, init) => { if (String(url).includes('/setting_info')) triggers++; return fetcher(url, init) }
  const early = await checkInRaccoon(RACCOON, credential, wrapped)
  assert.equal(early.kind, 'already-claimed')
  assert.equal(triggers, 0, '结算已完成，无需再触发上游')
})

test('只读核实：只看当日发放账单，绝不触发发放；金额是当日发放之和', async () => {
  let triggers = 0
  const first = 280, second = 320
  const fetcher = async url => {
    const text = String(url)
    if (text.includes('/setting_info')) { triggers++; return json({ code: 0, data: {} }) }
    if (text.includes('/points/v2/bills')) {
      return json({ code: 0, data: { items: [
        grant(first), grant(second, { event_name: '连续签到奖励' }),
        { bill_id: 'old', points: 999, created_at: `${yesterdayKey()}T10:00:00`, biz_type: 'daily_grant' },
      ] } })
    }
    throw new Error(`unexpected url: ${text}`)
  }
  const done = await checkinStatusRaccoon(RACCOON, credential, fetcher)
  assert.equal(done.kind, 'already-claimed')
  assert.equal(done.credit, first + second, '只计今日发放之和，昨日与其它收入不计')
  assert.equal(triggers, 0, '核实是只读，绝不触发领取动作')
  assert.equal((await checkinStatusRaccoon(RACCOON, credential, stubFetcher().fetcher)).kind, 'pending')
  assert.equal((await checkinStatusRaccoon(RACCOON, credential, stubFetcher({ billsFail: true }).fetcher)).kind, 'pending')
})

// ── 1.3.0 手动领取（`daily_point_claim.enabled === true`） ──
//
// 客户端 1.3.0 起 `setting_info` 不再发放积分，只回领取状态；真正领取要走
// `v2/daily-claim/prepare` → 阿里云滑块 → `v2/daily-claim`。滑块是人机验证，
// 插件不代做，所以这里必须**如实回报**而不是继续等账单（那条路必然空等）。

const claimState = (status, extra = {}) => json({
  code: 0,
  data: {
    daily_point_claim: {
      enabled: true,
      status,
      business_date_timestamp: Date.parse(`${todayKey()}T00:00:00+08:00`),
      ...extra,
    },
  },
})

test('签到：1.3.0 待领取态标 actionRequired，引导去官网且不等账单', async () => {
  const stub = stubFetcher({ settingInfo: claimState('claimable') })
  const outcome = await checkInRaccoon(RACCOON, credential, stub.fetcher, { settleDelaysMs: [] })
  assert.equal(outcome.kind, 'inactive')
  assert.equal(outcome.actionRequired, true, '界面据此显示「需到官网领取」')
  assert.equal(stub.billCalls(), 1, '只做前置快照，不进入等落账的重读')
})

test('签到：1.3.0 已领取态直接确认，不重读账单', async () => {
  const stub = stubFetcher({ settingInfo: claimState('claimed') })
  const outcome = await checkInRaccoon(RACCOON, credential, stub.fetcher, { settleDelaysMs: [] })
  assert.equal(outcome.kind, 'already-claimed')
  assert.equal(stub.billCalls(), 1)
})

test('签到：1.3.0 上游处理中报 pending，不报成功也不重试', async () => {
  for (const status of ['processing', 'verifying']) {
    const outcome = await checkInRaccoon(RACCOON, credential, stubFetcher({ settingInfo: claimState(status) }).fetcher, { settleDelaysMs: [] })
    assert.equal(outcome.kind, 'pending', `${status} 应保留待确认`)
  }
})

test('签到：1.3.0 状态的业务日不对时不当成今天，回落到账单判定', async () => {
  const stale = json({
    code: 0,
    data: {
      daily_point_claim: {
        enabled: true,
        status: 'claimable',
        business_date_timestamp: Date.parse(`${todayKey()}T00:00:00+08:00`) - 86_400_000,
      },
    },
  })
  const outcome = await checkInRaccoon(RACCOON, credential, stubFetcher({ settingInfo: stale }).fetcher, { settleDelaysMs: [] })
  assert.notEqual(outcome.kind, 'inactive', '昨日状态不能算今日待领取')
})

test('签到：enabled=false 时沿用旧规则（setting_info 仍发放），不误判为手动领取', async () => {
  const legacy = json({
    code: 0,
    data: { daily_point_claim: { enabled: false, status: 'claimable', business_date_timestamp: Date.parse(`${todayKey()}T00:00:00+08:00`) } },
  })
  const stub = stubFetcher({ settingInfo: legacy, before: [], after: [grant(320)] })
  const outcome = await checkInRaccoon(RACCOON, credential, stub.fetcher, { settleDelaysMs: [] })
  assert.equal(outcome.kind, 'claimed', '旧规则仍按账单差值确认')
  assert.equal(outcome.credit, 320)
})
