// 「额度增长即确认」：签到与自动化任务在上游核实给不出 done 证据时，
// 用「当前额度 > 提交前基线」作为到账证据，落 .confirmed 观察票据。
// 铁律不变：主记录（含 pending 预留）绝不覆盖、绝不重放。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDailyCheckin } from '../lib/daily-checkin.js'
import { createAutoTasks } from '../lib/auto-tasks.js'
import { settingsCheckinAdapters, settingsTaskAdapters } from '../lib/settings-providers.js'

const sha = id => createHash('sha256').update(id).digest('hex')
const NOW = Date.parse('2026-11-20T02:00:00Z')

async function seed(dir, relative, id, record) {
  const folder = join(dir, ...relative)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, sha(id)), JSON.stringify(record))
  return join(folder, sha(id))
}

test('MiniMax Code：没有签到回执时，账户总积分增加也不确认、不重放', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'receipt-only-checkin-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const id = 'minimax-code', accountId = 'fixture'
  let claims = 0, reads = 0
  const adapters = settingsCheckinAdapters({ standalone: false, workbuddy: {},
    managed: new Map([[id, { supportsCheckin: true, listAccounts: async () => [{ id: accountId }] }]]),
    rpc: async method => { assert.equal(method, 'managed.checkin'); claims++; return { outcome: 'pending' } },
  })
  const checkin = createDailyCheckin({ dir, adapters, now: () => NOW, readBalance: async () => ++reads * 100 })
  t.after(() => checkin.dispose())
  await checkin.claim(id, accountId)
  assert.equal(checkin.canQuery(id), false, '不能按钱包总额作只读核实')
  assert.equal((await checkin.query(id, accountId))[0].outcome.kind, 'pending')
  assert.equal((await checkin.claim(id, accountId))[0].repeated, true)
  assert.deepEqual({ claims, reads }, { claims: 1, reads: 0 })
})

test('签到：额度增长即确认（pending + 基线 → .confirmed 票据，主记录不被覆盖）', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'balance-checkin-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const main = await seed(dir, ['astudio', '2026-11-20'], 'a1', { id: 'a1', outcome: { kind: 'pending' }, baseline: 120 })
  const checkin = createDailyCheckin({
    dir,
    adapters: new Map([['astudio', {
      resetHour: 0,
      list: async () => [{ id: 'a1', name: 'A1' }],
      claim: async () => { throw new Error('不应提交') },
      async verify() { return { kind: 'pending', unsubmitted: true } },
    }]]),
    now: () => NOW,
    readBalance: async () => 220,
  })
  try {
    const rows = await checkin.query('astudio')
    assert.equal(rows[0].outcome.kind, 'claimed')
    assert.equal(rows[0].outcome.credit, 100)
    assert.equal(rows[0].verified, true)
    // 账本契约：主记录原样保留，核实事实只写 .confirmed 观察票据
    assert.equal(JSON.parse(await readFile(main, 'utf8')).outcome.kind, 'pending', '核实不覆盖预留')
    const confirmed = JSON.parse(await readFile(main + '.confirmed', 'utf8'))
    assert.equal(confirmed.outcome.kind, 'claimed')
    assert.equal(confirmed.outcome.credit, 100)
    // 状态页经票据如实显示已确认，并带本次到账量
    const row = (await checkin.status()).providers.astudio.accounts.find(item => item.accountId === 'a1')
    assert.equal(row.kind, 'claimed')
    assert.equal(row.credit, 100)
  } finally { checkin.dispose() }
})

test('签到：额度未增长 / 无基线 / 无额度通道时一律保持 pending', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'balance-checkin-neg-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await seed(dir, ['astudio', '2026-11-20'], 'flat', { id: 'flat', outcome: { kind: 'pending' }, baseline: 120 })
  await seed(dir, ['astudio', '2026-11-20'], 'nobase', { id: 'nobase', outcome: { kind: 'pending' } })
  const adapter = {
    resetHour: 0,
    list: async () => [{ id: 'flat', name: 'F' }, { id: 'nobase', name: 'N' }],
    claim: async () => { throw new Error('不应提交') },
    async verify() { return { kind: 'pending', unsubmitted: true } },
  }
  const make = readBalance => createDailyCheckin({
    dir, adapters: new Map([['astudio', adapter]]), now: () => NOW, readBalance,
  })
  try {
    // 额度没变（120 → 120）：不是到账证据
    const flat = await make(async () => 120)
    const flatRow = (await flat.query('astudio', 'flat'))[0]
    assert.equal(flatRow.outcome.kind, 'pending')
    assert.equal(flatRow.verified, true, '上游明确未达成 → verified，但额度无增长不确认')
    flat.dispose()

    // 无基线（旧记录/读取失败）：即使有增长也不确认
    const nobase = await make(async () => 999)
    const nobaseRow = (await nobase.query('astudio', 'nobase'))[0]
    assert.equal(nobaseRow.outcome.kind, 'pending')
    nobase.dispose()

    // 没有额度通道：保持账本现状
    const none = await make(undefined)
    const noneRow = (await none.query('astudio', 'flat'))[0]
    assert.equal(noneRow.outcome.kind, 'pending')
    none.dispose()
  } finally { /* 三个实例已在上面分别 dispose */ }
})

test('签到：提交时写入额度基线，终态改写仍保留基线', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'balance-checkin-base-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const checkin = createDailyCheckin({
    dir,
    adapters: new Map([['astudio', {
      resetHour: 0,
      list: async () => [{ id: 'a1', name: 'A1' }],
      claim: async () => ({ kind: 'pending' }),
    }]]),
    now: () => NOW,
    readBalance: async () => 120,
  })
  try {
    const rows = await checkin.claim('astudio')
    assert.equal(rows[0].outcome.kind, 'pending')
    const record = JSON.parse(await readFile(join(dir, 'astudio', '2026-11-20', sha('a1')), 'utf8'))
    assert.equal(record.baseline, 120, '基线随主记录落盘，供后续核实比对')
  } finally { checkin.dispose() }
})

test('签到：pending 不自动轮询；手动查询时额度增长即确认，落确认票据', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'balance-checkin-tick-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const main = await seed(dir, ['astudio', '2026-11-20'], 'a1', { id: 'a1', outcome: { kind: 'pending' }, baseline: 120 })
  const checkin = createDailyCheckin({
    dir,
    adapters: new Map([['astudio', {
      resetHour: 0,
      list: async () => [{ id: 'a1', name: 'A1' }],
      claim: async () => ({ kind: 'pending' }),
      async verify() { return { kind: 'pending', unsubmitted: true } },
    }]]),
    now: () => NOW,
    readBalance: async () => 260,
  })
  try {
    await checkin.tick()
    // 自动路径不轮询核实：尚无确认票据（2026-12-07 策略）。
    await assert.rejects(readFile(main + '.confirmed', 'utf8'), /ENOENT/)
    // 手动查询：额度增长是到账证据，落 .confirmed 观察票据。
    const rows = await checkin.query('astudio', 'a1')
    assert.equal(rows[0].outcome.kind, 'claimed')
    const confirmed = JSON.parse(await readFile(main + '.confirmed', 'utf8'))
    assert.equal(confirmed.outcome.kind, 'claimed')
    assert.equal(confirmed.outcome.credit, 140)
  } finally { checkin.dispose() }
})

test('Raccoon 登录奖励：只有收入回执能确认，空响应或余额增长不伪造已领、不重发', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'raccoon-reward-evidence-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const id = 'local-a', provider = 'raccoon'
  let claims = 0, reads = 0, confirmed = false
  const adapters = settingsTaskAdapters({ standalone: true, rpc: async (method, payload) => {
    if (method === 'account.list') { assert.equal(payload.forCheckin, true, '不能领取未完成登录的占位账号'); return { accounts: [{ provider, id }] } }
    if (method === 'onboarding.claim') { claims++; return { claimed: [], skipped: [] } }
    assert.equal(method, 'onboarding.status')
    if (!confirmed) throw new Error('账单未读全')
    return { tasks: { desktop_login_reward: true }, earned: 150 }
  } })
  const tasks = createAutoTasks({ dir, adapters, now: () => NOW, readBalance: async () => ++reads * 100 })
  t.after(() => tasks.dispose())
  assert.equal((await tasks.run(provider, 'claimRewards', id))[0].outcome.kind, 'pending')
  assert.equal((await tasks.query(provider, 'claimRewards', id))[0].verified, false)
  assert.equal((await tasks.run(provider, 'claimRewards', id))[0].repeated, true)
  assert.equal(claims, 1)
  assert.equal(reads, 0)
  confirmed = true
  const row = (await tasks.query(provider, 'claimRewards', id))[0]
  assert.equal(row.outcome.kind, 'done'); assert.equal(row.verified, true)
  assert.equal(row.outcome.points, 150)
})

test('领取奖励：额度增长即确认（claimed + points，主记录不被覆盖）', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'balance-tasks-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const main = await seed(dir, ['astudio', 'claimRewards', '2026-11-20'], 'a1', {
    id: 'a1', outcome: { kind: 'pending' }, baseline: 400,
  })
  const changes = []
  const tasks = createAutoTasks({
    dir,
    adapters: new Map([['astudio', {
      resetHour: 0,
      list: async () => [{ id: 'a1', name: 'A1' }],
      claimRewards: async () => { throw new Error('不应提交') },
      verifyClaimRewards: async () => ({ kind: 'pending' }),
    }]]),
    now: () => NOW,
    readBalance: async () => 500,
    onChange: (provider, mode, outcome) => { changes.push([provider, mode, outcome.kind]) },
  })
  try {
    await tasks.tick()
    assert.deepEqual(changes, [['astudio', 'claimRewards', 'claimed']], '自动核实也应通知刷新')
    const rows = await tasks.query('astudio', 'claimRewards')
    assert.equal(changes.length, 1, '再次查询不重复通知已确认记录')
    assert.deepEqual(rows[0].outcome, { kind: 'claimed', claimed: 1, points: 100 })
    assert.equal(JSON.parse(await readFile(main, 'utf8')).outcome.kind, 'pending', '核实不覆盖预留')
    const confirmed = JSON.parse(await readFile(main + '.confirmed', 'utf8'))
    assert.equal(confirmed.outcome.points, 100)
  } finally { tasks.dispose() }
})

test('完成任务：额度增长即确认（completed + points）', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'balance-tasks-done-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const main = await seed(dir, ['codearts', 'completeTasks', '2026-11-20'], 'c1', {
    id: 'c1', outcome: { kind: 'pending' }, baseline: 50,
  })
  const tasks = createAutoTasks({
    dir,
    adapters: new Map([['codearts', {
      resetHour: 0,
      list: async () => [{ id: 'c1', name: 'C1' }],
      completeTasks: async () => { throw new Error('不应提交') },
    }]]),
    now: () => NOW,
    readBalance: async () => 80,
  })
  try {
    // 无 verify 通道：额度增长也能确认
    const rows = await tasks.query('codearts', 'completeTasks')
    assert.equal(rows[0].outcome.kind, 'completed')
    assert.equal(rows[0].outcome.completed, 1)
    assert.equal(rows[0].outcome.points, 30)
    assert.equal(JSON.parse(await readFile(main, 'utf8')).outcome.kind, 'pending')
  } finally { tasks.dispose() }
})

test('额度异常（非有限数 / 超上限 / 负数）不作为到账证据', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'balance-tasks-edge-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // 上限是「增量」上限：1_000_101 - 100 = 1_000_001 恰好越界。
  const values = [Number.NaN, Infinity, 1_000_101, -5]
  for (const [index, value] of values.entries()) {
    const id = `e${index}`
    await seed(dir, ['astudio', 'claimRewards', '2026-11-20'], id, {
      id, outcome: { kind: 'pending' }, baseline: 100,
    })
    const tasks = createAutoTasks({
      dir,
      adapters: new Map([['astudio', {
        resetHour: 0,
        list: async () => [{ id, name: id }],
        claimRewards: async () => { throw new Error('不应提交') },
      }]]),
      now: () => NOW,
      readBalance: async () => value,
    })
    try {
      const rows = await tasks.query('astudio', 'claimRewards', id)
      assert.equal(rows[0].outcome.kind, 'pending', `额度 ${String(value)} 不应确认`)
    } finally { tasks.dispose() }
  }
})

test('签到：额度基线期间取消不写 pending，也不调用上游', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'checkin-cancel-before-submit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let claims = 0
  let checkin
  checkin = createDailyCheckin({
    dir,
    adapters: new Map([['astudio', {
      resetHour: 0,
      list: async () => [{ id: 'a1', name: 'A1' }],
      claim: async () => { claims++; return { kind: 'claimed' } },
    }]]),
    now: () => NOW,
    readBalance: async () => { checkin.dispose(); return null },
  })
  try {
    await assert.rejects(checkin.claim('astudio', 'a1'), { name: 'AbortError' })
    assert.equal(claims, 0)
    await assert.rejects(readFile(join(dir, 'astudio', '2026-11-20', sha('a1'))), /ENOENT/)
  } finally { checkin.dispose() }
})

test('自动任务：额度基线期间取消不写 pending，也不调用上游', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'task-cancel-before-submit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let claims = 0
  let tasks
  tasks = createAutoTasks({
    dir,
    adapters: new Map([['astudio', {
      resetHour: 0,
      list: async () => [{ id: 'a1', name: 'A1' }],
      claimRewards: async () => { claims++; return { kind: 'claimed' } },
    }]]),
    now: () => NOW,
    readBalance: async () => { tasks.dispose(); return null },
  })
  try {
    await assert.rejects(tasks.run('astudio', 'claimRewards', 'a1'), { name: 'AbortError' })
    assert.equal(claims, 0)
    await assert.rejects(readFile(join(dir, 'astudio', 'claimRewards', '2026-11-20', sha('a1'))), /ENOENT/)
  } finally { tasks.dispose() }
})

test('上游明确给出未达成结论时，余额增长不得覆盖（CodeArts 多活动：A 已到账、B 仍在 settling）', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'balance-explicit-open-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // 明确结论：结算中 / 可领未领 / 活动未开启。余额上涨来自别的活动，不能据此把整批记成已签。
  for (const kind of ['settling', 'not-claimed', 'inactive']) {
    const id = `a-${kind}`
    const main = await seed(dir, ['codearts', '2026-11-20'], id, { id, outcome: { kind: 'pending' }, baseline: 100 })
    const checkin = createDailyCheckin({
      dir,
      adapters: new Map([['codearts', {
        resetHour: 0,
        list: async () => [{ id, name: id }],
        claim: async () => { throw new Error('不应提交') },
        verify: async () => ({ kind }),
      }]]),
      now: () => NOW,
      readBalance: async () => 500,
    })
    try {
      const rows = await checkin.query('codearts', id)
      assert.equal(rows[0].outcome.kind, kind, `${kind} 不被余额增长覆盖`)
      await assert.rejects(readFile(main + '.confirmed', 'utf8'), /ENOENT/, `${kind} 不得落确认票据`)
    } finally { checkin.dispose() }
  }
  // 结果不明（pending）仍按原规则用余额增长确认。
  const id = 'a-pending'
  const main = await seed(dir, ['codearts', '2026-11-20'], id, { id, outcome: { kind: 'pending' }, baseline: 100 })
  const checkin = createDailyCheckin({
    dir,
    adapters: new Map([['codearts', {
      resetHour: 0,
      list: async () => [{ id, name: id }],
      claim: async () => { throw new Error('不应提交') },
      verify: async () => ({ kind: 'pending' }),
    }]]),
    now: () => NOW,
    readBalance: async () => 500,
  })
  try {
    const rows = await checkin.query('codearts', id)
    assert.equal(rows[0].outcome.kind, 'claimed')
    assert.equal(JSON.parse(await readFile(main + '.confirmed', 'utf8')).outcome.credit, 400)
  } finally { checkin.dispose() }
})

test('签到终态复核：上游回报 +100 但余额未增长时，不落 +100', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'checkin-credit-flat-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const checkin = createDailyCheckin({
    dir,
    adapters: new Map([['astudio', {
      resetHour: 0,
      list: async () => [{ id: 'a1', name: 'A1' }],
      claim: async () => ({ kind: 'claimed', credit: 100 }),
    }]]),
    now: () => NOW,
    readBalance: async () => 100,
    refreshBalance: async () => {},
  })
  try {
    const rows = await checkin.claim('astudio', 'a1')
    assert.equal(rows[0].outcome.kind, 'claimed')
    assert.equal(rows[0].outcome.credit, undefined)
    assert.equal(rows[0].outcome.pendingReason, 'response-unconfirmed')
    const row = (await checkin.status()).providers.astudio.accounts[0]
    assert.equal(row.credit, undefined)
    assert.equal(row.pendingReason, 'response-unconfirmed')
  } finally { checkin.dispose() }
})

test('签到终态复核：余额净增量匹配上游奖励时才显示 +N', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'checkin-credit-growth-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let reads = 0
  const checkin = createDailyCheckin({
    dir,
    adapters: new Map([['astudio', {
      resetHour: 0,
      list: async () => [{ id: 'a1', name: 'A1' }],
      claim: async () => ({ kind: 'claimed', credit: 100 }),
    }]]),
    now: () => NOW,
    readBalance: async () => ++reads === 1 ? 100 : 200,
    refreshBalance: async () => {},
  })
  try {
    const rows = await checkin.claim('astudio', 'a1')
    assert.equal(rows[0].outcome.credit, 100)
    assert.equal(rows[0].outcome.creditEvidence, 'balance')
    const row = (await checkin.status()).providers.astudio.accounts[0]
    assert.equal(row.credit, 100)
    assert.equal(row.creditEvidence, 'balance')
  } finally { checkin.dispose() }
})

test('签到终态复核：增量对不上或已在别处签到时，不把上游奖励当净增量', async t => {
  for (const sample of [
    { name: 'mismatch', claim: { kind: 'claimed', credit: 100 }, after: 150 },
    { name: 'already', claim: { kind: 'already-claimed', credit: 100 }, after: 100 },
  ]) await t.test(sample.name, async t => {
    const dir = await mkdtemp(join(tmpdir(), `checkin-credit-${sample.name}-`))
    t.after(() => rm(dir, { recursive: true, force: true }))
    let reads = 0
    const checkin = createDailyCheckin({
      dir,
      adapters: new Map([['astudio', {
        resetHour: 0,
        list: async () => [{ id: 'a1', name: 'A1' }],
        claim: async () => sample.claim,
      }]]),
      now: () => NOW,
      readBalance: async () => ++reads === 1 ? 100 : sample.after,
      refreshBalance: async () => {},
    })
    try {
      const rows = await checkin.claim('astudio', 'a1')
      assert.equal(rows[0].outcome.credit, undefined)
      assert.equal(rows[0].outcome.creditEvidence, undefined)
      if (sample.claim.kind === 'claimed') assert.equal(rows[0].outcome.pendingReason, 'response-unconfirmed')
      else assert.equal(rows[0].outcome.pendingReason, undefined)
    } finally { checkin.dispose() }
  })
})
