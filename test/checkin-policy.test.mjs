// 自动签到策略（2026-12-07 用户决定：疑似自动轮询触发上游风控）。
//
// 被测的是**功能行为**，不是具体时刻表/阈值：
// 1. 自动路径每个业务日每账号至多一次提交；当日已有任何记录即停手
//    ——退避票据到期也不自动重试，pending 也不自动轮询核实。
// 2. 手动触发不受「当日已停」限制：确定失败（failed/inactive/ineligible）可显式重试；
//    pending 只读核实为 not-claimed 才换预留重试，其余结果不重放；done 直接应答。
// 3. 跨日后自动恢复（每日签到功能本身保留）。
// 4. 小浣熊每日领取已整体移除（2026-12-13）：不参与调度，端点不再存在。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDailyCheckin } from '../lib/daily-checkin.js'
import { settingsCheckinAdapters } from '../lib/settings-providers.js'
import { hashId } from '../lib/automation-journal.js'

const DAY = 86_400_000

async function harness(t, { claim, verify, start = Date.parse('2026-12-07T02:00:00Z') }) {
  const dir = await mkdtemp(join(tmpdir(), 'checkin-policy-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let clock = start
  const submissions = []
  const verifyCalls = []
  const adapters = new Map([['fixture', {
    resetHour: 0,
    balanceEvidence: false,
    list: async () => [{ id: 'a1', name: 'A1' }],
    claim: async accountId => { submissions.push(accountId); return claim(accountId) },
    ...(verify ? { verify: async accountId => { verifyCalls.push(accountId); return verify(accountId) } } : {}),
  }]])
  const checkin = createDailyCheckin({ dir, adapters, now: () => clock, readBalance: async () => null })
  t.after(() => checkin.dispose())
  return {
    checkin, submissions, verifyCalls,
    advance: ms => { clock += ms },
    auto: () => checkin.claim('fixture', 'a1', undefined, true),
    manual: () => checkin.claim('fixture', 'a1', undefined, false),
    query: () => checkin.query('fixture', 'a1'),
    dir,
    recordPath: () => join(dir, 'fixture', new Date(clock + 8 * 3_600_000).toISOString().slice(0, 10), hashId('a1')),
  }
}

test('自动路径：当日已有记录即停手——不重复提交、不重试退避票据、不轮询核实', async t => {
  let mode = 'pending'
  const h = await harness(t, {
    claim: () => mode === 'ticket' ? { kind: 'failed', unsubmitted: true, retryable: true } : { kind: 'pending', pendingReason: 'response-unconfirmed' },
    verify: () => ({ kind: 'already-claimed' }),
  })
  // 当日首次自动提交发生；之后无论过多久、跑多少轮，自动路径都不再提交。
  await h.auto()
  assert.equal(h.submissions.length, 1)
  h.advance(60_000)
  const again = await h.auto()
  assert.equal(again[0].repeated, true)
  assert.equal(h.submissions.length, 1, '当日已有记录，自动不再提交')
  // pending 的只读核实也不自动轮询（用户手动「查询状态」才核实）。
  h.advance(6 * 60_000)
  await h.auto()
  assert.deepEqual(h.verifyCalls, [], '自动路径不轮询核实')
  // 换成「未提交」退避票据：即使票据到期，自动路径当日也不重试。
  mode = 'ticket'
  const h2 = await harness(t, { claim: () => ({ kind: 'failed', unsubmitted: true, retryable: true }) })
  await h2.auto()
  assert.equal(h2.submissions.length, 1)
  h2.advance(DAY / 2) // 远超任何退避时长
  await h2.auto()
  assert.equal(h2.submissions.length, 1, '退避票据到期也不自动重试')
})

test('跨日后自动恢复：每日签到功能保留，新业务日重新允许一次自动提交', async t => {
  const h = await harness(t, { claim: () => ({ kind: 'claimed', credit: 100 }) })
  await h.auto()
  await h.auto()
  assert.equal(h.submissions.length, 1)
  h.advance(DAY)
  await h.auto()
  assert.equal(h.submissions.length, 2, '新业务日自动签到照常')
})

test('手动触发：确定失败可显式重试；pending 永不重放；done 直接应答', async t => {
  let mode = 'failed'
  const h = await harness(t, {
    claim: () => mode === 'failed' ? { kind: 'failed' } : { kind: 'pending', pendingReason: 'response-unconfirmed' },
  })
  await h.auto()
  assert.equal(h.submissions.length, 1)
  // 确定失败（非拒绝类）：用户手动按下 → 允许再试。
  await h.manual()
  assert.equal(h.submissions.length, 2, '手动可重试确定失败')
  // pending（已提交结果不明）：手动也不重放，只返回待确认。
  mode = 'pending'
  const h2 = await harness(t, { claim: () => ({ kind: 'pending', pendingReason: 'no-response' }) })
  await h2.auto()
  const repeated = await h2.manual()
  assert.equal(h2.submissions.length, 1, 'pending 手动也不重放')
  assert.equal(repeated[0].outcome.kind, 'pending')
  // done：自动与手动都直接应答，不再提交。
  const h3 = await harness(t, { claim: () => ({ kind: 'claimed', credit: 100 }) })
  await h3.auto()
  await h3.manual()
  await h3.auto()
  assert.equal(h3.submissions.length, 1)
})

test('无权限领取（rejected）是纯终态标记：自动/手动都不重试，跨业务日自动再核一次', async t => {
  const h = await harness(t, { claim: () => ({ kind: 'failed', rejected: true }) })
  await h.auto()
  assert.equal(h.submissions.length, 1)
  // 手动也不重试——拒绝类重试无益且徒增上游击打。
  const again = await h.manual()
  assert.equal(h.submissions.length, 1, 'rejected 手动不重试')
  assert.equal(again[0].outcome.rejected, true)
  await h.auto()
  assert.equal(h.submissions.length, 1, 'rejected 当日自动也不重试')
  // 跨业务日：自动路径重新核一次（风控/活动状态可能变化）。
  h.advance(DAY)
  await h.auto()
  assert.equal(h.submissions.length, 2, '新业务日自动再核一次')
})

test('手动查询核实：pending 经只读核实落确认票据，此后自动/手动都不再提交', async t => {
  const h = await harness(t, {
    claim: () => ({ kind: 'pending', pendingReason: 'response-unconfirmed' }),
    verify: () => ({ kind: 'already-claimed', credit: 500 }),
  })
  await h.auto()
  const rows = await h.query()
  assert.equal(rows[0].outcome.kind, 'already-claimed')
  assert.equal(rows[0].verified, true)
  assert.equal(h.verifyCalls.length, 1, '核实由手动查询触发')
  await h.auto()
  await h.manual()
  assert.equal(h.submissions.length, 1, '确认后不再提交')
})

test('手动 claim：pending 核实为可领未领时原子换预留并真正重试成功', async t => {
  let calls = 0
  const h = await harness(t, {
    claim: () => (++calls === 1 ? { kind: 'pending', pendingReason: 'no-response' } : { kind: 'claimed', credit: 100 }),
    verify: () => ({ kind: 'not-claimed' }),
  })
  await h.auto()
  const before = JSON.parse(await readFile(h.recordPath(), 'utf8'))
  assert.equal(typeof before.attemptId, 'string')
  assert.equal((await h.checkin.status()).providers.fixture.accounts[0].retryable, true)
  const [row] = await h.manual()
  assert.equal(row.outcome.kind, 'claimed')
  assert.equal(row.repeated, false)
  assert.equal(h.submissions.length, 2)
  assert.deepEqual(h.verifyCalls, ['a1'])
  const after = JSON.parse(await readFile(h.recordPath(), 'utf8'))
  assert.equal(after.outcome.kind, 'claimed')
  assert.notEqual(after.attemptId, before.attemptId, '重试使用新的预留 attemptId')
})

test('手动 claim：pending 核实已领时只写确认票据且不再提交', async t => {
  const h = await harness(t, {
    claim: () => ({ kind: 'pending', pendingReason: 'no-response' }),
    verify: () => ({ kind: 'already-claimed', credit: 100 }),
  })
  await h.auto()
  const before = JSON.parse(await readFile(h.recordPath(), 'utf8'))
  const [row] = await h.manual()
  assert.equal(row.outcome.kind, 'already-claimed')
  assert.equal(row.verified, true)
  assert.equal(row.repeated, true)
  assert.equal(h.submissions.length, 1)
  assert.deepEqual(JSON.parse(await readFile(h.recordPath(), 'utf8')), before, '手动核实不改写 pending 主记录')
  assert.equal(JSON.parse(await readFile(h.recordPath() + '.confirmed', 'utf8')).outcome.kind, 'already-claimed')
})

test('手动 claim：旧版无 attemptId 的 pending 也能安全核实后重试一次', async t => {
  let calls = 0
  const h = await harness(t, {
    claim: () => (++calls === 1 ? { kind: 'pending', pendingReason: 'no-response' } : { kind: 'claimed' }),
    verify: () => ({ kind: 'not-claimed' }),
  })
  await h.auto()
  const legacy = JSON.parse(await readFile(h.recordPath(), 'utf8'))
  delete legacy.attemptId
  await writeFile(h.recordPath(), JSON.stringify(legacy))
  const [row] = await h.manual()
  assert.equal(row.outcome.kind, 'claimed')
  assert.equal(h.submissions.length, 2)
  const upgraded = JSON.parse(await readFile(h.recordPath(), 'utf8'))
  assert.equal(typeof upgraded.attemptId, 'string')
})

test('手动 claim：pending 核实失败或 settling 时不提交并返回 pending repeated', async t => {
  for (const kind of ['failed', 'settling']) await t.test(kind, async () => {
    const h = await harness(t, {
      claim: () => ({ kind: 'pending', pendingReason: 'no-response' }),
      verify: () => ({ kind }),
    })
    await h.auto()
    const before = JSON.parse(await readFile(h.recordPath(), 'utf8'))
    const [row] = await h.manual()
    assert.equal(row.outcome.kind, 'pending')
    assert.equal(row.repeated, true)
    assert.equal(h.submissions.length, 1)
    assert.deepEqual(h.verifyCalls, ['a1'])
    assert.deepEqual(JSON.parse(await readFile(h.recordPath(), 'utf8')), before)
  })
})

test('手动 claim：pending 无 verify 时保持锁定且状态不可重试', async t => {
  const h = await harness(t, { claim: () => ({ kind: 'pending', pendingReason: 'no-response' }) })
  await h.auto()
  const [row] = await h.manual()
  assert.equal(row.outcome.kind, 'pending')
  assert.equal(row.repeated, true)
  assert.equal(h.submissions.length, 1)
  assert.equal((await h.checkin.status()).providers.fixture.accounts[0].retryable, false)
})

test('Qoder 体验版资格结论映为 ineligible（非 actionRequired），不误导去登录激活', async () => {
  const adapters = settingsCheckinAdapters({
    standalone: true, workbuddy: {}, managed: new Map(),
    rpc: async method => {
      if (method === 'account.list') return { accounts: [{ id: 'q1', provider: 'qodercn', enabled: true, nickname: 'Q1' }] }
      assert.equal(method, 'credits.status')
      return { accounts: [{ accountId: 'q1', status: { active: true, todayCheckedIn: false, planIneligible: true } }] }
    },
  })
  const verdict = await adapters.get('qodercn').verify('q1')
  assert.equal(verdict.kind, 'ineligible')
  assert.notEqual(verdict.actionRequired, true, '资格结论不是「去别处操作就能开通」')
})
test('自管渠道适配器原样带出 rejected：漏掉它会被记成普通失败并反复重试', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'checkin-rejected-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let claims = 0
  const adapters = settingsCheckinAdapters({
    standalone: false, workbuddy: {},
    managed: new Map([['loomy', { supportsCheckin: true, listAccounts: async () => [{ id: 'a1' }] }]]),
    // 上游 403 FREE_REWARD_REJECTED：账号级风控，官网也领不了。
    rpc: async method => { assert.equal(method, 'managed.checkin'); claims++; return { outcome: 'failed', rejected: true } },
  })
  const checkin = createDailyCheckin({ dir, adapters, now: () => Date.parse('2026-12-07T02:00:00Z') })
  t.after(() => checkin.dispose())
  await checkin.claim('loomy', 'a1')
  assert.equal(claims, 1)
  const row = (await checkin.status()).providers.loomy.accounts[0]
  assert.equal(row.rejected, true, '公开状态必须带 rejected，界面才显示「上游拒绝领取」')
  assert.equal(row.retryable, false, '被拒后今天不收重试')
  await checkin.claim('loomy', 'a1', undefined, false)
  assert.equal(claims, 1, '手动也不重发')
})

test('手动重试不留空窗：等额度基线期间进程退出，重启后的自动路径不会重复提交', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'checkin-no-window-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let submissions = 0
  const adapters = new Map([['fixture', {
    resetHour: 0, list: async () => [{ id: 'a1' }],
    claim: async () => { submissions++; return { kind: 'failed' } },
  }]])
  const now = () => Date.parse('2026-12-07T02:00:00Z')
  const first = createDailyCheckin({ dir, adapters, now, readBalance: async () => null })
  await first.claim('fixture', 'a1', undefined, true)
  assert.equal(submissions, 1)
  // 手动重试：基线读取挂起（模拟进程在「旧记录已删、新预留未落」的窗口里被杀）。
  const hanging = createDailyCheckin({ dir, adapters, now, readBalance: () => new Promise(() => {}) })
  void hanging.claim('fixture', 'a1', undefined, false)
  await new Promise(resolve => setImmediate(resolve))
  hanging.dispose(); first.dispose()
  // 重启：账本里必须仍有当天记录，自动路径因此停手。
  const restarted = createDailyCheckin({ dir, adapters, now, readBalance: async () => null })
  t.after(() => restarted.dispose())
  const rows = await restarted.claim('fixture', 'a1', undefined, true)
  assert.equal(submissions, 1, '空窗会让自动路径再提交一次')
  assert.equal(rows[0].repeated, true)
})

test('两个调度器实例共用账本：并发手动重试只提交一次（跨实例临界区）', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'checkin-two-instances-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  let submissions = 0
  let release
  let hold = false
  const gate = new Promise(resolve => { release = resolve })
  const adapters = new Map([['fixture', {
    resetHour: 0, list: async () => [{ id: 'a1' }],
    // 第一轮（自动）立即返回失败；之后的手动重试挂在「上游调用」上，模拟慢提交。
    claim: async () => { submissions++; if (hold) await gate; return hold ? { kind: 'pending', pendingReason: 'no-response' } : { kind: 'failed' } },
  }]])
  const now = () => Date.parse('2026-12-07T02:00:00Z')
  const a = createDailyCheckin({ dir, adapters, now, readBalance: async () => null })
  const b = createDailyCheckin({ dir, adapters, now, readBalance: async () => null })
  t.after(() => { a.dispose(); b.dispose() })
  await a.claim('fixture', 'a1', undefined, true)
  assert.equal(submissions, 1)
  // 两条手动重试同时进入：A 先预留，B 读到 pending 只会如实应答，绝不删掉 A 的预留重发。
  hold = true
  const first = a.claim('fixture', 'a1', undefined, false)
  const second = b.claim('fixture', 'a1', undefined, false)
  await new Promise(resolve => setImmediate(resolve))
  release()
  const [ra, rb] = await Promise.all([first, second])
  assert.equal(submissions, 2, '只多提交一次（手动重试）')
  assert.equal(rb[0].repeated, true)
  assert.equal(rb[0].outcome.kind, 'pending')
  assert.equal(ra[0].outcome.kind, 'pending')
})

test('两个调度器实例并发手动核实 pending：attemptId 防重只提交一次', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'checkin-pending-two-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const now = () => Date.parse('2026-12-07T02:00:00Z')
  const recordPath = join(dir, 'fixture', '2026-12-07', hashId('a1'))
  let submissions = 0, verifyCalls = 0, hold = false
  const verifyEntered = Promise.withResolvers(), releaseVerify = Promise.withResolvers()
  const claimEntered = Promise.withResolvers(), releaseClaim = Promise.withResolvers()
  const adapters = new Map([['fixture', {
    resetHour: 0, list: async () => [{ id: 'a1' }],
    claim: async () => {
      submissions++
      if (hold) { claimEntered.resolve(); await releaseClaim.promise; return { kind: 'claimed', credit: 100 } }
      return { kind: 'pending', pendingReason: 'no-response' }
    },
    verify: async () => {
      verifyCalls++
      if (verifyCalls === 2) { verifyEntered.resolve(); await releaseVerify.promise }
      return { kind: 'not-claimed' }
    },
  }]])
  const a = createDailyCheckin({ dir, adapters, now, readBalance: async () => null })
  const b = createDailyCheckin({ dir, adapters, now, readBalance: async () => null })
  t.after(() => { a.dispose(); b.dispose() })
  await a.claim('fixture', 'a1', undefined, true)
  const before = JSON.parse(await readFile(recordPath, 'utf8'))
  hold = true
  const first = a.claim('fixture', 'a1', undefined, false)
  const second = b.claim('fixture', 'a1', undefined, false)
  await verifyEntered.promise
  releaseVerify.resolve()
  await claimEntered.promise
  releaseClaim.resolve()
  const [ra, rb] = await Promise.all([first, second])
  assert.equal(submissions, 2, '首次 pending 加一次手动重试')
  assert.equal(verifyCalls, 2, '两个实例都基于同一 pending 做只读核实')
  assert.deepEqual([ra, rb].map(rows => rows[0].outcome.kind).sort(), ['claimed', 'pending'])
  assert.equal([ra, rb].filter(rows => rows[0].repeated).length, 1)
  const after = JSON.parse(await readFile(recordPath, 'utf8'))
  assert.equal(after.outcome.kind, 'claimed')
  assert.notEqual(after.attemptId, before.attemptId)
})

test('账号级账本采纳旧版 .confirmed：状态页显示已完成，run 就不会再提交', async t => {
  const { mkdir, writeFile } = await import('node:fs/promises')
  const { createHash } = await import('node:crypto')
  const dir = await mkdtemp(join(tmpdir(), 'checkin-adopt-confirmed-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const hash = createHash('sha256').update('a1').digest('hex')
  const legacy = join(dir, 'fixture', '2026-12-06')
  await mkdir(legacy, { recursive: true })
  // 旧按日账本里只有只读核实写下的 .confirmed（主记录已随日界清理）。
  await writeFile(join(legacy, hash + '.confirmed'), JSON.stringify({ id: 'a1', outcome: { kind: 'claimed', credit: 500 } }))
  let submissions = 0
  const checkin = createDailyCheckin({
    dir, now: () => Date.parse('2026-12-07T02:00:00Z'),
    adapters: new Map([['fixture', {
      doneScope: 'account', resetHour: 0, list: async () => [{ id: 'a1' }],
      claim: async () => { submissions++; return { kind: 'claimed' } },
    }]]),
  })
  t.after(() => checkin.dispose())
  const rows = await checkin.claim('fixture', 'a1', undefined, false)
  assert.equal(submissions, 0, '已核实完成的事项不得再提交')
  assert.equal(rows[0].outcome.kind, 'claimed')
  assert.equal(rows[0].outcome.credit, 500)
})

test('预留是原子发布：既有记录（哪怕读不出内容）不会被覆盖，也不会留下空文件', async t => {
  const { readdir, readFile, writeFile, mkdir } = await import('node:fs/promises')
  const { reserveRecord } = await import('../lib/automation-journal.js')
  const dir = await mkdtemp(join(tmpdir(), 'journal-reserve-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const path = join(dir, 'record')
  assert.equal(await reserveRecord(path, { id: 'a1', outcome: { kind: 'pending' } }), true)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { id: 'a1', outcome: { kind: 'pending' } })
  assert.equal(await reserveRecord(path, { id: 'a1', outcome: { kind: 'pending' } }), false, '已存在即失败，绝不覆盖')
  assert.deepEqual(await readdir(dir), ['record'], '不残留临时文件')
  // 崩溃留下的空预留：读不出内容，但绝不能被「清理」掉——删了就是重放。
  const broken = join(dir, 'broken')
  await mkdir(dir, { recursive: true })
  await writeFile(broken, '')
  assert.equal(await reserveRecord(broken, { id: 'a2', outcome: { kind: 'pending' } }), false)
  assert.equal(await readFile(broken, 'utf8'), '')
})
