import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDailyCheckin } from '../lib/daily-checkin.js'
import { settingsCheckinAdapters } from '../lib/settings-providers.js'
import { minimaxCodeCheckin } from '../lib/managed-providers/minimax-code-checkin.js'
import { minimaxCodeSpec } from '../lib/managed-providers/minimax-code.js'

// Shape from @minimax-ai/code@0.8.2's interactive formatTuiDailyCheckinOutcome, not a
// copy of any online user's transcript. Use the real ledger but never the user's CLI/PTY.
const claimed = 'Checked in: Cycle day 4, +725 Credits'
const streak = '1-day streak this cycle' // Wiped streak: cycle day 4 is NOT a four-day streak.
const panel = 'This cycle: ✓ · · ✓ · · ·'
const frame = (first = claimed) => `  ${first}\r\n  ${streak}\r\n  ${panel}\r\n`
const noResponse = { outcome: 'pending', pendingReason: 'no-response' }
const unconfirmed = { outcome: 'pending', pendingReason: 'response-unconfirmed' }
const notSent = { outcome: 'failed', unsubmitted: true }

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'router-minimax-checkin-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data'), workspaceDir = join(root, 'workspace'), user = join(root, 'user')
  await Promise.all([dataDir, workspaceDir, user].map(dir => mkdir(dir, { mode: 0o700 })))
  const accountId = 'fixture-account-one'
  const profile = { owned: true, region: 'cn', accountId, dataDir, workspaceDir,
    cli: { version: '0.8.2', executable: process.execPath, args: [join(root, '@minimax-ai', 'code', 'cli.js')] },
    env: { HOME: user, USERPROFILE: user, MINIMAX_DATA_DIR: dataDir, MAVIS_DATA_DIR: dataDir, MAVIS_REGION: 'cn', TZ: 'Asia/Shanghai' } }
  const handle = { entry: { id: accountId, uid: 'fixture-subject' }, isAccountCurrent: async () => true }
  return { root, handle, profile }
}

function terminal(play) {
  const spy = { calls: [], kills: 0, writes: 0, disposed: 0 }
  const pty = { spawn(exe, args, opts) {
    spy.calls.push({ exe, args, opts })
    const listeners = {}
    const listen = (type, cb) => { listeners[type] = cb; return { dispose() { delete listeners[type]; spy.disposed++ } } }
    queueMicrotask(() => play?.({ data: s => listeners.data?.(s), exit: () => listeners.exit?.({ exitCode: 0 }),
      socketError: () => listeners.error?.(new Error('private fixture socket error')) }))
    return { onData: cb => listen('data', cb), onExit: cb => listen('exit', cb), on: (type, cb) => { listeners[type] = cb },
      kill() { spy.kills++ }, write() { spy.writes++ } }
  } }
  return { spy, pty }
}

function run(f, pty, extra = {}) {
  return minimaxCodeCheckin(f.handle, { prepareCheckinProfile: async () => f.profile, loadPty: () => pty, ...extra })
}

test('只运行一次官方交互 TUI；私有 workspace/环境，写死 argv，积分与连续天数来自不同回执行', async t => {
  const f = await fixture(t)
  // Fragmented ANSI, cursor positioning and a repeated rendering of the final frame.
  const { pty, spy } = terminal(({ data }) => {
    for (const part of ['\x1b[', '2K\r  \x1b[32mChecked in: Cycle d', 'ay 4, +725 Credits\x1b[0m',
      '\r\n  1-day streak this cycle\r\n  This cycle: ✓ · · ', '✓ · · ·\x1b[23;1H', frame()]) data(part)
  })
  let checked = 0
  assert.deepEqual(await run(f, pty, { prepareCheckinProfile: async () => { checked++; return f.profile } }),
    { outcome: 'claimed', credit: 725, streak: 1 })
  assert.equal(checked, 2, '确认收据前再次核对当前绑定')
  assert.equal(spy.calls.length, 1)
  const [{ exe, args, opts }] = spy.calls
  assert.equal(exe, process.execPath)
  assert.deepEqual(args, [f.profile.cli.args[0], '--tui-mode', 'regular', '/checkin'])
  assert.equal(opts.cwd, f.profile.workspaceDir)
  assert.deepEqual(opts.env, { ...f.profile.env, TERM: 'xterm-256color' })
  assert.deepEqual([spy.kills, spy.writes, spy.disposed], [1, 0, 2])
})

test('已领不造金额；不可用不宣称已领或编造无法从 CLI 分辨的资格', async t => {
  const f = await fixture(t)
  const already = terminal(({ data }) => data(frame('Already checked in today.')))
  assert.deepEqual(await run(f, already.pty), { outcome: 'already-claimed', streak: 1 })
  const inactive = terminal(({ data }) => data('  Daily check-in is unavailable right now.\r\n  This cycle: · · · · · · ·\r\n'))
  assert.deepEqual(await run(f, inactive.pty), { outcome: 'inactive' })
})

test('单条成功文案、网页预览、零/未知积分、提示、截断、冲突及非显示 ANSI 字段都不是凭证', async t => {
  const f = await fixture(t)
  for (const output of [claimed, `${claimed}\r\n`, 'Check in daily with /checkin.\r\n',
    frame('Checked in: Cycle day 4, +0 Credits'), frame('Checked in: Cycle day 4, +? Credits'),
    frame('Checked in: Cycle day 9, +725 Credits'), frame('Checked in: Cycle day 4, +9999999999999999 Credits'),
    frame(`Example: ${claimed}`), frame().replace(panel, 'This cycle: ✓ · · · · · ·'),
    frame().replace(panel, 'This cycle: ✓ · · ✓ · ·'), frame().replace(streak, 'Offer ends soon'),
    `\x1b]0;${frame()}\x07`, `\x1bP${frame()}\x1b\\`, 'local-signin-preview:success\n',
    'Balance 1000 → 1725\n', "! Warning  Couldn't complete daily check-in. Check the connection, then retry /checkin.\r\n",
    'Sign in with /login to use official MiniMax models.\n', `\x1b[32m${'a'.repeat(70)}\x1b[0m\n`]) {
    const { pty, spy } = terminal(({ data, exit }) => { data(output); exit() })
    assert.deepEqual(await run(f, pty), unconfirmed, JSON.stringify(output).slice(0, 100))
    assert.equal(spy.calls.length, 1); assert.equal(spy.writes, 0)
  }
})

test('非专属/错号/错地区、CLI 参数或版本不符、账号停用、有项目文件、宿主无 PTY 均不投递', async t => {
  const f = await fixture(t), { pty, spy } = terminal()
  const p = f.profile
  for (const bad of [null, { ...p, owned: false }, { ...p, region: 'global' }, { ...p, accountId: 'different' },
    { ...p, dataDir: '' }, { ...p, env: process.env }, { ...p, env: { ...p.env, MINIMAX_DATA_DIR: p.workspaceDir } },
    { ...p, cli: { ...p.cli, version: '0.8.3' } }, { ...p, cli: { ...p.cli, executable: 'mcode' } },
    { ...p, cli: { ...p.cli, args: [...p.cli.args, 'exec'] } }]) {
    assert.deepEqual(await run(f, pty, { prepareCheckinProfile: async () => bad }), notSent)
  }
  assert.deepEqual(await run(f, null), notSent)
  assert.deepEqual(await run(f, pty, { loadPty: () => { throw new Error('No optional Host binding') } }), notSent)
  assert.deepEqual(await run(f, pty, { prepareCheckinProfile: async () => { throw new Error('subject mismatch') } }), notSent)
  assert.deepEqual(await run(f, pty, { signal: AbortSignal.abort() }), notSent)
  assert.deepEqual(await run({ ...f, handle: { ...f.handle, entry: { ...f.handle.entry, enabled: false } } }, pty), notSent)
  assert.deepEqual(await run({ ...f, handle: { ...f.handle, isAccountCurrent: async () => false } }, pty), notSent)
  await writeFile(join(p.workspaceDir, 'AGENTS.md'), 'A normal project must not be used as the check-in cwd.')
  assert.deepEqual(await run(f, pty), notSent)
  assert.equal(spy.calls.length, 0)
})

test('超时、退出、取消、启动状态不明和终端输出超界绝不重新提交或泄露终端数据', async t => {
  const f = await fixture(t)
  const silent = terminal()
  assert.deepEqual(await run(f, silent.pty, { timeoutMs: 5 }), noResponse)
  assert.equal(silent.spy.kills, 1); assert.equal(silent.spy.calls.length, 1)
  const exited = terminal(({ exit }) => exit())
  assert.deepEqual(await run(f, exited.pty), noResponse)
  const broken = terminal(({ socketError }) => socketError())
  assert.deepEqual(await run(f, broken.pty), noResponse)
  assert.equal(broken.spy.kills, 1)
  const ac = new AbortController()
  const cancelled = terminal(({ data }) => { data('request started\n'); ac.abort() })
  assert.deepEqual(await run(f, cancelled.pty, { signal: ac.signal }), unconfirmed)
  assert.equal(cancelled.spy.kills, 1); assert.equal(cancelled.spy.writes, 0)
  const flood = terminal(({ data }) => data('x'.repeat(1_048_577)))
  assert.deepEqual(await run(f, flood.pty), unconfirmed)
  assert.equal(flood.spy.kills, 1)
  assert.deepEqual(await run(f, { spawn() { throw new Error('private fixture detail') } }), unconfirmed)
})

test('中途账号停用或 profile 替换，即使终端打印真的成功回执也不记到旧账号', async t => {
  const f = await fixture(t)
  for (const change of ['account', 'profile', 'subject']) {
    let changed = false
    const handle = { ...f.handle, isAccountCurrent: async () => !(changed && change === 'account') }
    const { pty, spy } = terminal(({ data }) => { changed = true; data(frame()) })
    const result = await run({ ...f, handle }, pty, { prepareCheckinProfile: async () => {
      if (changed && change === 'subject') throw new Error('credential belongs to a different subject')
      if (changed && change === 'profile') {
        const dataDir = join(f.root, 'replacement')
        return { ...f.profile, dataDir, env: { ...f.profile.env, MINIMAX_DATA_DIR: dataDir, MAVIS_DATA_DIR: dataDir } }
      }
      return f.profile
    } })
    assert.deepEqual(result, unconfirmed); assert.equal(spy.calls.length, 1)
  }
})

test('真实调度账本：同号同日并发与重启只启动一次，查询不运行 CLI、不以余额增长确认', async t => {
  const f = await fixture(t), id = minimaxCodeSpec.id
  assert.equal(typeof minimaxCodeSpec.checkin, 'function')
  assert.equal(minimaxCodeSpec.checkinStatus, undefined)
  const { pty, spy } = terminal(({ exit }) => exit())
  const entry = { supportsCheckin: true, supportsCheckinStatus: false,
    listAccounts: async () => [{ id: f.handle.entry.id }], call() { throw new Error('must not query the CLI') } }
  const adapters = settingsCheckinAdapters({ managed: new Map([[id, entry]]), rpc: (method, args) => {
    assert.equal(method, 'managed.checkin'); assert.deepEqual(args, { provider: id, accountId: f.handle.entry.id })
    return run(f, pty)
  } })
  assert.equal(adapters.get(id).verify, undefined); assert.equal(adapters.get(id).balanceEvidence, false)
  let balanceReads = 0, clock = Date.parse('2026-10-10T15:59:00Z')
  const make = () => createDailyCheckin({ dir: join(f.root, 'ledger'), adapters, now: () => clock,
    readBalance: async () => { balanceReads++; return balanceReads * 1000 } })
  const account = f.handle.entry.id
  let daily = make()
  try {
    await daily.query(id, account)
    assert.equal(spy.calls.length, 0)
    const results = await Promise.all([daily.claim(id, account), daily.claim(id, account)])
    assert.equal(spy.calls.length, 1)
    for (const [row] of results) assert.equal(row.outcome.kind, 'pending')
    daily.dispose(); daily = make()
    assert.equal((await daily.status()).providers[id].date, '2026-10-10')
    assert.equal((await daily.query(id, account))[0].outcome.kind, 'pending')
    assert.equal((await daily.claim(id, account))[0].repeated, true)
    assert.equal(spy.calls.length, 1); assert.equal(balanceReads, 0)
    clock = Date.parse('2026-10-10T16:00:00Z')
    assert.equal((await daily.status()).providers[id].date, '2026-10-11')
    assert.equal((await daily.claim(id, account, undefined, true))[0].repeated, false, '新一天可以重新签')
    assert.equal((await daily.claim(id, account))[0].repeated, true, '手动和自动共用新一天的预留')
    assert.equal(spy.calls.length, 2)
  } finally { daily.dispose() }
})
