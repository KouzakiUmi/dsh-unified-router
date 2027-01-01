// 全部使用临时账本、假业务时钟和合成渠道；不连接真实账号或远端服务。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDailyCheckin } from '../lib/daily-checkin.js'
import { createAutoTasks } from '../lib/auto-tasks.js'
import { dayOf, hashId } from '../lib/automation-journal.js'
import { settingsCheckinAdapters } from '../lib/settings-providers.js'

const midnight = Date.parse('2026-12-10T00:00:00+08:00')
const id = 'local-a', provider = 'fixture', mode = 'claimRewards'

async function fixture(t, task, adapter, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'journal-boundary-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  let time = (options.reset ?? midnight) - 1
  const events = []
  const create = () => {
    const api = (task ? createAutoTasks : createDailyCheckin)({
      dir, now: () => time, onChange: (...args) => events.push(args), ...options,
      adapters: new Map([[provider, { list: async () => [{ id }], ...adapter }]]),
    })
    t.after(() => api.dispose())
    return { api,
      run: (signal, who = id) => task ? api.run(provider, mode, who, signal) : api.claim(provider, who, signal),
      query: () => task ? api.query(provider, mode, id) : api.query(provider, id),
      rows: async () => (await api.status()).providers[provider][task ? mode : 'accounts'],
    }
  }
  const root = task ? join(dir, provider, mode) : join(dir, provider)
  return { ...create(), create, events, dir, root,
    reset: () => { time = options.reset ?? midnight },
    path: (date, who = id) => join(root, date, hashId(who)),
  }
}

for (const task of [false, true]) {
  const title = task ? '周期任务' : '每日签到'
  const submit = task ? mode : 'claim', verify = task ? 'verifyClaimRewards' : 'verify'

  test(`${title}：异步基线跨业务日，只有真正出站的当天预留；重启不再提交`, async t => {
    const calls = []
    const reset = task ? midnight : midnight + 10 * 3_600_000
    const h = await fixture(t, task, { resetHour: task ? 0 : 10,
      [submit]: async (who, signal, date) => { calls.push([who, date]); return { kind: 'claimed' } },
    }, { reset, readBalance: async () => { h.reset(); return 500 } })
    await h.run()
    assert.equal((await h.rows())[0]?.kind, 'claimed', '新日账本必须有出站回执')
    assert.deepEqual(calls, [[id, '2026-12-10']])
    await assert.rejects(readFile(h.path('2026-12-09')), { code: 'ENOENT' })
    assert.equal((await h.create().run())[0].repeated, true)
    assert.equal(calls.length, 1)
  })

  test(`${title}：未带业务日的核实跨午夜，不能拿新回执或新余额确认旧基线`, async t => {
    const h = await fixture(t, task, { [submit]: async () => ({ kind: 'pending' }),
      [verify]: async () => { h.reset(); return { kind: 'claimed', credit: 500 } },
    }, { readBalance: async () => 600 })
    await h.run()
    const [row] = await h.query()
    assert.equal(row.verified, false)
    for (const day of ['2026-12-09', '2026-12-10']) {
      await assert.rejects(readFile(h.path(day) + '.confirmed'), { code: 'ENOENT' })
    }
  })

  test(`${title}：上游未定，读取余额增量期间换日，不写任何确认票`, async t => {
    let reads = 0
    const h = await fixture(t, task, { [submit]: async () => ({ kind: 'pending' }),
      [verify]: async () => ({ kind: 'pending' }) },
    { readBalance: async () => { if (!reads++) return 100; h.reset(); return 500 } })
    await h.run()
    assert.equal((await h.query())[0].verified, false); assert.equal(reads, 2)
    for (const day of ['2026-12-09', '2026-12-10']) await assert.rejects(readFile(h.path(day) + '.confirmed'), { code: 'ENOENT' })
  })

  test(`${title}：进程中断只留下原子在途预留，重开后下一业务日先防重、再用官方回执核实`, async t => {
    let calls = 0
    const h = await fixture(t, task, { [submit]: async () => { calls++; return { kind: 'claimed' } },
      [verify]: async () => ({ kind: 'claimed', businessDate: '2026-12-10' }) })
    await mkdir(join(h.root, '2026-12-09'), { recursive: true })
    const record = { id, outcome: { kind: 'pending' }, inFlight: true }
    await writeFile(h.path('2026-12-09'), JSON.stringify(record))
    h.reset(); const fresh = h.create()
    assert.equal((await fresh.run())[0].outcome.kind, 'pending')
    assert.equal((await fresh.rows())[0].kind, 'pending')
    assert.equal((await fresh.query())[0].verified, true)
    assert.equal((await fresh.run())[0].outcome.kind, 'claimed')
    assert.equal(calls, 0)
  })

  test(`${title}：出站后跨日且结果无日期，不并发打第二次，也不把旧结果当今日成功`, async t => {
    const entered = Promise.withResolvers(), reply = Promise.withResolvers()
    let calls = 0
    const h = await fixture(t, task, { [submit]: async () => { calls++; entered.resolve(); return reply.promise } })
    const job = h.run(); await entered.promise; h.reset()
    const reloaded = h.create()
    // 旧实例还在等响应，新实例只回应已在途，不能等待第二次上游请求。
    const second = reloaded.run()
    try { assert.equal((await second)[0].outcome.kind, 'pending') }
    finally { reply.resolve({ kind: 'claimed' }); await job }
    assert.equal((await reloaded.run())[0].repeated, true)
    assert.equal((await reloaded.rows())[0].kind, 'pending')
    assert.equal(calls, 1)
  })

  test(`${title}：提交回执跨日，只确认回执声明的业务日，并保留另一天的预留`, async t => {
    for (const date of ['2026-12-09', '2026-12-10']) {
      let calls = 0
      const h = await fixture(t, task, { requireBusinessDate: true, [submit]: async (_id, _signal, attempted) => {
        assert.equal(attempted, '2026-12-09'); calls++; h.reset()
        return { kind: 'claimed', businessDate: date, credit: 40, points: 40 }
      } })
      const [row] = await h.run()
      const older = JSON.parse(await readFile(h.path('2026-12-09'), 'utf8'))
      if (date === '2026-12-10') {
        assert.equal(older.outcome.kind, 'pending', '当日的回执绝不确认前日预留')
        const receipt = JSON.parse(await readFile(h.path(date) + '.confirmed', 'utf8'))
        assert.equal(receipt.outcome.kind, 'claimed')
        assert.equal((await h.create().run())[0].repeated, true)
        assert.equal(row.outcome.kind, 'claimed')
      } else {
        assert.equal(older.outcome.kind, 'claimed')
        assert.deepEqual(await h.rows(), [])
        assert.equal(row.outcome.kind, 'pending', '不能把前日领取当作今日已领取')
      }
      assert.equal(calls, 1)
    }
  })

  test(`${title}：取消第二个并发调用只解除自己的等待，不中断持有预留的首发`, async t => {
    const entered = Promise.withResolvers(), reply = Promise.withResolvers(), waiter = new AbortController()
    let calls = 0, ownerSignal
    const h = await fixture(t, task, { [submit]: async (_id, signal) => {
      ownerSignal = signal; calls++; entered.resolve(); await reply.promise; return { kind: 'claimed' }
    } })
    const first = h.run(); await entered.promise
    const second = h.run(waiter.signal)
    await new Promise(resolve => setImmediate(resolve))
    const cancelled = assert.rejects(second, { name: 'AbortError' })
    waiter.abort(); await cancelled
    assert.equal(ownerSignal.aborted, false)
    reply.resolve(); await first
    assert.equal((await h.create().run())[0].outcome.kind, 'claimed'); assert.equal(calls, 1)
  })

  test(`${title}：尚在基线读取中收到外部取消，不预留、不进入适配器`, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers(), caller = new AbortController()
    let calls = 0
    const h = await fixture(t, task, { [submit]: async () => { calls++; return { kind: 'claimed' } } },
      { readBalance: async () => { entered.resolve(); await release.promise; return 200 } })
    const first = h.run(caller.signal); await entered.promise
    caller.abort(); release.resolve(); await assert.rejects(first, { name: 'AbortError' })
    assert.equal(calls, 0); assert.deepEqual(await h.rows(), [])
    await assert.rejects(readFile(h.path('2026-12-09')), { code: 'ENOENT' })
  })

  test(`${title}：删除实际文件，旧实例的迟到回执、基线、名单和查询不能写回`, async t => {
    for (const delay of ['submit', 'baseline', 'roster', 'query']) {
      const entered = Promise.withResolvers(), release = Promise.withResolvers()
      const hold = async where => { if (where === delay) { entered.resolve(); await release.promise } }
      let submissions = 0, active = true
      const h = await fixture(t, task, {
        list: async () => { const list = active ? [{ id }] : []; await hold('roster'); return list },
        [submit]: async () => { submissions++; await hold('submit'); return { kind: 'claimed', credit: 400 } },
        [verify]: async () => { await hold('query'); return { kind: 'claimed', credit: 400 } },
      }, { readBalance: async () => { await hold('baseline'); return 500 } })
      const disk = h.path('2026-12-08')
      await mkdir(join(h.root, '2026-12-08'), { recursive: true })
      await mkdir(join(h.root, 'account'), { recursive: true })
      const other = h.path('2026-12-08', 'other')
      const keys = ['', '.retry', '.confirmed', '.confirmed.aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.tmp']
      for (const s of keys) await writeFile(disk + s, 'old')
      await writeFile(h.path('account'), 'old')
      if (task) {
        const legacy = join(h.dir, provider, 'completeTasks', '2026-12-08')
        await mkdir(legacy, { recursive: true }); await writeFile(join(legacy, hashId(id) + '.confirmed'), 'old')
      }
      await writeFile(other, 'keep')
      const old = (delay === 'query' ? h.query() : h.run()).catch(() => {})
      await entered.promise; active = false
      const current = h.create(); await current.api.forgetAccount(provider, id)
      release.resolve(); await old
      assert.equal(submissions, delay === 'submit' ? 1 : 0)
      assert.deepEqual(h.events, [], '旧回包不发采集通知')
      assert.deepEqual(await current.rows(), [])
      assert.deepEqual(await readdir(join(h.root, '2026-12-08')), [hashId('other')])
      assert.equal(await readFile(other, 'utf8'), 'keep')
      await assert.rejects(readFile(h.path('account')), { code: 'ENOENT' })
      if (task) assert.deepEqual(await readdir(join(h.dir, provider, 'completeTasks', '2026-12-08')), [])
      // 即便适配器对账外旧账号错误返回 done，公开查询也不能重新造出该账号的票据。
      assert.equal((await current.query())[0].verified, false)
      assert.deepEqual(await current.rows(), [])
      active = true
      // 只有新一轮真实名册再次拥有该本地身份，才容许作为新代次重建记录。
      await current.run()
      assert.equal((await current.rows())[0].kind, 'claimed')
    }
  })

  test(`${title}：首个 RPC 的取消会传到适配器；已经提交但结果不明不因取消可重放`, async t => {
    const entered = Promise.withResolvers(), reply = Promise.withResolvers(), caller = new AbortController()
    let calls = 0, received
    const h = await fixture(t, task, { [submit]: async (_id, signal) => {
      calls++; received = signal; entered.resolve(); await reply.promise; signal.throwIfAborted(); return { kind: 'claimed' }
    } })
    const first = h.run(caller.signal).catch(() => {})
    await entered.promise; caller.abort(); reply.resolve(); await first
    assert.equal(received.aborted, true)
    assert.equal((await h.create().run())[0].outcome.kind, 'pending')
    assert.equal(calls, 1)
  })
}

test('Loomy 同次只读请求跨日：只给回执声明的当前业务日落确认票，未核实绝不发领取', async t => {
  let state = { kind: 'pending', pendingReason: 'response-unconfirmed' }
  const h = await fixture(t, false, { requireBusinessDate: true, balanceEvidence: false,
    claim: async () => { throw new Error('本用例不应提交') }, verify: async () => { h.reset(); return state },
  })
  assert.equal((await h.query())[0].verified, false)
  state = { kind: 'already-claimed' }
  assert.equal((await h.query())[0].verified, false)
  state = { kind: 'already-claimed', businessDate: '2026-12-09' }
  assert.equal((await h.query())[0].verified, false)
  const h2 = await fixture(t, false, { requireBusinessDate: true,
    claim: async () => { throw new Error('本用例不应提交') },
    verify: async () => { h2.reset(); return { kind: 'already-claimed', businessDate: dayOf(midnight), credit: 500 } },
  })
  assert.equal((await h2.query())[0].verified, true)
  await assert.rejects(readFile(h2.path('2026-12-09') + '.confirmed'), { code: 'ENOENT' })
  assert.equal(JSON.parse(await readFile(h2.path('2026-12-10') + '.confirmed')).outcome.credit, 500)
})

test('Qoder 明确未开通／可领未领都不是余额增长的证据；真正的已领仍能核实', async t => {
  const provider = 'qodercn'
  let status = { active: true, todayCheckedIn: false, actionRequired: true }, balance = 100, claims = 0
  const dir = await mkdtemp(join(tmpdir(), 'journal-qoder-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const adapters = settingsCheckinAdapters({ standalone: true, workbuddy: {}, rpc: async method => {
    if (method === 'account.list') return { accounts: [{ id, provider }] }
    if (method === 'credits.status') return { accounts: [{ accountId: id, status }] }
    assert.equal(method, 'credits.claimAll'); claims++; return { results: [{ accountId: id, outcome: claims === 1 ? { kind: 'pending' } : { kind: 'claimed', credit: 60 } }] }
  } })
  const api = createDailyCheckin({ dir, adapters, now: () => midnight + 12 * 3_600_000, readBalance: async () => balance })
  t.after(() => api.dispose()); await api.claim(provider, id); balance = 160
  const check = async kind => {
    const [row] = await api.query(provider, id); assert.equal(row.verified, true); assert.equal(row.outcome.kind, kind)
  }
  await check('ineligible')
  status.actionRequired = false; await check('not-claimed')
  assert.equal((await api.status()).providers[provider].accounts[0].kind, 'pending')
  assert.equal((await api.status()).providers[provider].accounts[0].retryable, true)
  const retried = await api.claim(provider, id)
  assert.equal(retried[0].outcome.kind, 'claimed')
  assert.equal(retried[0].repeated, false)
  assert.equal(claims, 2, '可领未领经手动核实后真正重试一次')
  status.todayCheckedIn = true; await check('claimed')
  assert.equal(claims, 2)
})
