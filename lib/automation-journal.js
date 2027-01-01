// 自动化动作周期账本共享模块（daily-checkin 与 auto-tasks 共用）。
//
// 布局：<dir>/<provider>[/<mode>]/<scope>/<sha256(accountId)>[.retry|.confirmed]
// - scope：日界周期为 YYYY-MM-DD；adapter.doneScope === 'account' 的一次性事项固定为 'account'。
// - 主记录：提交预留 + 结论（先 wx 原子创建 pending，再请求上游，最后原子改写终态）。
// - .retry：上游/适配器明确"未提交成功"后的退避重试票据。
//
// 铁律：主记录一旦存在（尤其 pending = 已提交但结果不明），绝不因陈旧、重启或手动
// 触发而重放。只有预留持有人能依据明确的未提交结果释放记录。
import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export const HOUR = 60 * 60_000
export const ACCOUNT_SCOPE = 'account'
const DATE_NAME = /^\d{4}-\d{2}-\d{2}$/
const RECORD_NAME = /^[0-9a-f]{64}(?:\.(?:retry|confirmed))?$/

export const dayOf = (now, resetHour = 0) => new Date(now + (8 - resetHour) * HOUR).toISOString().slice(0, 10)
export const hashId = id => createHash('sha256').update(id).digest('hex')

// adapter.doneScope === 'account' → 跨日一次性账本；否则当日周期账本。
export const scopeOf = (adapter, date) => adapter?.doneScope === 'account' ? ACCOUNT_SCOPE : date

export function parseRecord(text, sanitizeOutcome) {
  try {
    const value = JSON.parse(text)
    if (typeof value?.id !== 'string') return null
    const outcome = sanitizeOutcome(value.outcome)
    if (!outcome) return null
    const record = { id: value.id, outcome, retryAt: Number.isFinite(value.retryAt) ? value.retryAt : null }
    // 提交前的额度基线：只由持有预留的 run 写入，用于「额度增长即确认」核实。
    if (Number.isFinite(value.baseline)) record.baseline = value.baseline
    if (value.inFlight === true) record.inFlight = true
    if (typeof value.attemptId === 'string' && value.attemptId) record.attemptId = value.attemptId
    return record
  } catch { return null }
}

// 额度增长判定的异常上限：超过它更可能是其它收入或脏数据，不作为到账证据。
export const BALANCE_DELTA_MAX = 1_000_000

/**
 * 「点数增加即确认」的证据判定：提交前基线与当前额度都必须是有限数，
 * 且增量落在 (0, BALANCE_DELTA_MAX] 内，否则返回 null（证据不足，保持原状态）。
 */
export function balanceGrowth(baseline, current, max = BALANCE_DELTA_MAX) {
  if (!Number.isFinite(baseline) || !Number.isFinite(current)) return null
  const delta = current - baseline
  if (!Number.isFinite(delta) || delta <= 0 || delta > max) return null
  return delta
}

export async function readRecord(path, sanitizeOutcome) {
  try { return parseRecord(await readFile(path, 'utf8'), sanitizeOutcome) }
  catch { return null }
}

// 主记录或退避票据：账本的当前真相（主记录优先）。
export const effectiveRecord = async (path, deferred, sanitizeOutcome) =>
  await readRecord(path, sanitizeOutcome) ?? await readRecord(deferred, sanitizeOutcome)

// 进程内按账本路径串行化。`localJobs` 只在单个调度器实例内去重；两个实例共用同一账本目录
// （插件重载期间的旧实例未退场、测试里的双实例）时，手动路径的「读 failed → 删主记录 → 重新
// 预留」不是原子的：A 删掉旧记录并提交后，B 会把 A 刚写的 pending 当成旧失败再删一次，于是
// 同一账号被提交两次——正是「pending 绝不重放」要防的事。锁覆盖整个读-改-预留临界区，
// 后到者等前一个结束后重新读到最新记录，只会如实应答。
const pathLocks = new Map()
export function withPathLock(path, run) {
  const previous = pathLocks.get(path) ?? Promise.resolve()
  const result = previous.then(run, run)
  const tail = result.then(() => {}, () => {})
  pathLocks.set(path, tail)
  void tail.then(() => { if (pathLocks.get(path) === tail) pathLocks.delete(path) })
  return result
}

// 只清除精确账号哈希的主记录、两种票据及它们的原子写临时文件（包括损坏记录）。
// 不递归删除目录，不跟随渠道/模式/日期目录的符号链接；删号失败不能当作清理成功。
async function removeAccountFiles(dir, provider, hash, taskModes) {
  const entries = async path => {
    try { return await readdir(path, { withFileTypes: true }) }
    catch (error) { if (error?.code === 'ENOENT') return []; throw error }
  }
  if (!(await entries(dir)).some(entry => entry.isDirectory() && entry.name === provider)) return
  const home = join(dir, provider)
  const roots = taskModes ? (await entries(home)).filter(e => e.isDirectory()).map(e => join(home, e.name)) : [home]
  const owned = new RegExp(`^${hash}(?:\\.(?:retry|confirmed))?(?:\\.[0-9a-f-]{36}\\.tmp)?$`)
  for (const root of roots) {
    for (const scope of await entries(root)) {
      if (!scope.isDirectory() || (scope.name !== ACCOUNT_SCOPE && !DATE_NAME.test(scope.name))) continue
      const folder = join(root, scope.name)
      for (const file of await entries(folder)) {
        if (!file.isDirectory() && owned.test(file.name)) await unlink(join(folder, file.name)).catch(error => {
          if (error?.code !== 'ENOENT') throw error
        })
      }
    }
  }
}

// 这个内存边界由同一账本的所有存活实例共享（包括插件热重载时尚未结束的作业）。
// 在 list 之前登记，才能撤销慢名册或批量任务中尚未轮到的账号。永久记录只有实际动作的
// 账本；删除后不留下私有墓碑，最后一个实例与在途读写结束时内存也释放。
const runtimes = new Map()
function accountFences(directory, lifetime, taskModes) {
  const dir = resolve(directory)
  let state = runtimes.get(dir)
  if (!state) runtimes.set(dir, state = { owners: 0, batches: new Set(), removed: new Set(), flights: new Map() })
  state.owners++
  const cleanup = () => { if (!state.owners && !state.batches.size && !state.flights.size && runtimes.get(dir) === state) runtimes.delete(dir) }
  lifetime.addEventListener('abort', () => { state.owners--; cleanup() }, { once: true })
  const keyFor = (provider, hash) => join(dir, provider, '#' + hash)

  const batch = async (provider, fn) => {
    lifetime.throwIfAborted()
    const revoked = new Set(), controllers = new Map()
    const entry = { provider, revoke(hash) { revoked.add(hash); controllers.get(hash)?.abort() } }
    state.batches.add(entry)
    const ticket = (accountId, listed, signal) => {
      const hash = hashId(accountId), key = keyFor(provider, hash)
      // 只有「删除后开始、且真实名册仍列有该 ID」的动作可以建立新代次。
      if (listed && !revoked.has(hash)) state.removed.delete(key)
      const controller = new AbortController()
      controllers.set(hash, controller)
      const current = () => !revoked.has(hash) && !state.removed.has(key)
      return { hash, key, current, signal: AbortSignal.any([lifetime, signal, controller.signal]),
        check() { if (!current()) throw new Error('账号已移除') } }
    }
    try { return await fn(ticket) }
    finally { state.batches.delete(entry); cleanup() }
  }

  const forget = async (provider, accountId) => {
    if (typeof provider !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(provider)
        || typeof accountId !== 'string' || !accountId.length) throw new Error('账号无效')
    const hash = hashId(accountId), key = keyFor(provider, hash)
    state.removed.add(key)
    for (const batch of state.batches) if (batch.provider === provider) batch.revoke(hash)
    await withPathLock(key, () => removeAccountFiles(dir, provider, hash, taskModes))
  }
  return { batch, forget, flights: state.flights }
}

function waitForJob(job, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    job.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

// 签到与奖励/任务只在结果词表、手动重试和退避策略上不同；周期选择、代次和防重闸共用。
export function createAccountJournal({ dir, lifetime, now, taskModes = false, sanitize, pending, doneKinds }) {
  const fence = accountFences(dir, lifetime, taskModes), localJobs = new Map()
  const read = path => readRecord(path, sanitize)
  const done = record => !!record && doneKinds.has(record.outcome.kind)
  const location = (root, adapter, date, hash) => {
    const scope = scopeOf(adapter, date), folder = join(root, scope)
    return { root, scope, folder, path: join(folder, hash), date }
  }
  const at = (root, adapter, hash) => location(root, adapter, dayOf(now(), adapter.resetHour), hash)
  const inspect = async (loc, hash, cross = [], adopt = true) => {
    const { root, scope, folder, path } = loc
    let main = await read(path), retry = await read(path + '.retry'), confirmed = await read(path + '.confirmed')
    if (adopt && scope === ACCOUNT_SCOPE && !main && !retry && !confirmed) {
      const adopted = await adoptAccountRecord(root, folder, hash, sanitize, cross, done)
      if (adopted?.kind === 'main') main = adopted.record
      if (adopted?.kind === 'retry') retry = adopted.record
    }
    return { main, retry, confirmed, record: main ?? retry, outcome: (done(confirmed) ? confirmed : main ?? retry)?.outcome ?? pending }
  }

  async function submit({ root, adapter, accountId, ticket, cross, automatic, gate, baseline, invoke, clean, confirm, defer, backoff, notify, warn, expectedAttemptId, matchAttemptId = false }) {
    const { hash, key, signal } = ticket
    ticket.check(); signal.throwIfAborted()
    const operation = join(root, hash), previous = localJobs.get(operation)
    const cycle = at(root, adapter, hash)
    if (previous && previous.current() && previous.scope === cycle.scope) {
      const result = await waitForJob(previous.job, signal)
      return { ...result, repeated: true }
    }
    const flight = fence.flights.get(operation)
    if (flight && flight.current()) {
      // 同一动作仍在上游，不因日期目录变了就再发一次；旧实例也无需等慢请求才能应答。
      return { outcome: pending, repeated: true }
    }
    const owner = { current: ticket.current, scope: cycle.scope, job: null }
    // 先锁内做无副作用的快读，避免有记录的自动轮询无谓读取余额；锁不跨任何宿主/上游读取。
    const replay = outcome => ({ outcome, repeated: true })
    const work = async () => {
      if (automatic) {
        const early = await withPathLock(key, async () => {
          ticket.check()
          const ledger = await inspect(cycle, hash, cross, false)
          return done(ledger.confirmed) || gate(ledger, automatic) === 'stop' ? replay(ledger.outcome) : null
        })
        if (early && at(root, adapter, hash).scope === cycle.scope) return early
      }
      const balanceDay = dayOf(now(), adapter.resetHour)
      const balance = await baseline(signal)
      const started = await withPathLock(key, async () => {
        // 写入工作在同账号锁内；读取基线/排队期间换日时按当前日重选路径和防重记录。
        // 只在从未交给上游时允许重定位。写预留本身若跨日，将自己的临时意图回滚后再选。
        for (let attempt = 0; attempt < 3; attempt++) {
          ticket.check(); signal.throwIfAborted()
          const loc = at(root, adapter, hash), { scope, folder, path, date } = loc
          owner.scope = scope
          const ledger = await inspect(loc, hash, cross)
          const action = gate(ledger, automatic)
          if (at(root, adapter, hash).scope !== scope) continue
          if (done(ledger.confirmed) || action === 'stop') return { early: replay(ledger.outcome) }
          if (fence.flights.get(operation)?.current()) return { early: replay(pending) }
          // 一个硬中断留下的「仍在途」主记录可能跨越到下一业务日。普通已完成或
          // 已经以 pending 收尾的记录没有此标记，不妨碍已确认进入的新周期。
          if (scope !== ACCOUNT_SCOPE && !(action === 'replace' && matchAttemptId)) {
            const yesterday = dayOf(now() - 24 * HOUR, adapter.resetHour)
            const unfinished = await read(join(root, yesterday, hash))
            if (unfinished?.inFlight) {
              await mkdir(folder, { recursive: true, mode: 0o700 })
              await reserve(path, accountId, pending, { attemptId: randomUUID() })
              return { early: replay(pending) }
            }
          }
          if (at(root, adapter, hash).scope !== scope) continue
          await mkdir(folder, { recursive: true, mode: 0o700 })
          const attemptId = randomUUID()
          const extra = { ...(Number.isFinite(balance) && (scope === ACCOUNT_SCOPE || date === balanceDay) ? { baseline: balance } : {}), attemptId }
          const intent = { id: accountId, outcome: pending, ...extra, ...(scope !== ACCOUNT_SCOPE ? { inFlight: true } : {}) }
          const reserved = action === 'replace'
            ? await replaceReserved(path, read, row => row.id === accountId && row.outcome.kind === ledger.main.outcome.kind
              && (!matchAttemptId || row.attemptId === expectedAttemptId), intent)
            : await reserveRecord(path, intent)
          if (!reserved) return { early: replay((await inspect(loc, hash, cross, false)).outcome) }
          if (!ticket.current() || signal.aborted || at(root, adapter, hash).scope !== scope) {
            // 这是本作业的预留，尚未发出。恢复重试前的确定失败，不留假 pending 或空窗。
            if (action === 'replace') await finish(path, ledger.main)
            else await unlink(path)
            ticket.check(); signal.throwIfAborted(); continue
          }
          // 真正把请求交给适配器前，无 await 再换代/换日。把在途 Promise 装箱，
          // 文件锁立即释放，其他账号、删除以及只读应答都不等待上游。
          fence.flights.set(operation, owner)
          let reply
          try { reply = Promise.resolve(invoke(signal, date)).catch(() => null) } catch { reply = Promise.resolve(null) }
          return { loc, extra, reply }
        }
        throw new Error('业务日已变化，请刷新后重试')
      })
      if (started.early) return started.early
      const value = await started.reply
      const { loc, extra } = started
      let received = clean(value)
      if (confirm && doneKinds.has(received.kind)) {
        try { received = await confirm({ value, outcome: received, baseline: extra?.baseline, signal }) ?? received } catch { /* 核实失败不推翻上游终态 */ }
      }
      const completed = doneKinds.has(received.kind)
      const safeDefer = defer(value, received)
      const displayed = await withPathLock(key, async () => {
        ticket.check()
        const current = at(root, adapter, hash)
        const dated = value?.businessDate !== undefined || adapter.requireBusinessDate
        let outcome = completed && dated && loc.scope !== ACCOUNT_SCOPE && value?.businessDate !== loc.date ? pending : received
        let displayed = outcome
        try {
          if (current.scope !== loc.scope) {
            const provesOriginal = completed && value?.businessDate === loc.date
            if (!safeDefer && !provesOriginal) {
              // 先落实新日防重再收尾旧意图：只要回包明确是当前日的成功就记该日 .confirmed，
              // 没有可信业务日只占 pending，不冒认发放。绝不覆盖新日已有的提交或票据。
              await mkdir(current.folder, { recursive: true, mode: 0o700 })
              if (completed && value.businessDate === current.date) await reserve(current.path + '.confirmed', accountId, received)
              else await reserve(current.path, accountId, pending, { attemptId: randomUUID() })
              outcome = pending
            }
            // 旧日已完成也不是今天已完成；当前请求的公开结果跟随当前业务日。
            displayed = (await inspect(current, hash, cross, false)).outcome
          }
          if (safeDefer) await releaseDeferred(loc.path, loc.path + '.retry', accountId, outcome, now() + backoff)
          else {
            await finish(loc.path, { id: accountId, outcome, ...extra })
            await unlink(loc.path + '.retry').catch(() => {})
          }
        } catch { warn?.() }
        ticket.check()
        return displayed
      })
      // 宿主可能等待快照、回调也可能再次读取该账号；回调不得占用文件锁。
      ticket.check()
      await notify(displayed)
      return { outcome: displayed, repeated: false }
    }
    owner.job = work().finally(() => {
      if (localJobs.get(operation) === owner) localJobs.delete(operation)
      if (fence.flights.get(operation) === owner) fence.flights.delete(operation)
    })
    localJobs.set(operation, owner)
    return owner.job
  }

  // 手动 claim 的只读快照：取得 pending 的 attemptId，供后续 submit 在锁内核对同一预留。
  // 不调用 verify、不写确认票、不改写主记录。
  async function peek({ root, adapter, accountId, ticket, cross, listed }) {
    const { hash, key, signal } = ticket
    if (!ticket.current()) return null
    signal.throwIfAborted()
    const loc = at(root, adapter, hash)
    return withPathLock(key, () => ticket.current() ? inspect(loc, hash, cross, listed) : null)
  }

  async function query({ root, adapter, accountId, ticket, cross, verify, classify, baseline, growthOutcome, allowBalance, listed, notify }) {
    const { hash, key, signal } = ticket
    const unknown = outcome => ({ outcome: outcome ?? pending, repeated: true, verified: false })
    if (!ticket.current()) return unknown()
    signal.throwIfAborted()
    const loc = at(root, adapter, hash)
    const row = await withPathLock(key, () => ticket.current() ? inspect(loc, hash, cross, listed) : null)
    if (!row || !ticket.current()) return unknown()
    if (localJobs.get(join(root, hash))?.current() || fence.flights.get(join(root, hash))?.current()) return unknown(row.outcome)
    let value, queryFailed = false
    if (verify) {
      try { value = await verify(signal, loc.date); signal.throwIfAborted(); queryFailed = value?.kind === 'failed' }
      catch (error) { if (signal.aborted) throw error; queryFailed = true }
    }
    if (!ticket.current()) return unknown()
    let verdict = classify(value)
    const missingDate = adapter.requireBusinessDate && verdict?.state === 'done' && !value?.businessDate
    let balanceConfirmed = false
    const uncertain = !verdict || verdict.state === 'open' && verdict.outcome.kind === 'pending'
    if (uncertain && allowBalance && listed && !done(row.record) && !done(row.confirmed) && Number.isFinite(row.record?.baseline)
        && (value?.businessDate === undefined || value.businessDate === loc.date)
        && loc.scope === at(root, adapter, hash).scope) {
      const growth = balanceGrowth(row.record.baseline, await baseline(signal))
      if (growth !== null) { verdict = { state: 'done', outcome: growthOutcome(growth) }; balanceConfirmed = true }
    }
    let changed = false
    const result = await withPathLock(key, async () => {
      if (!ticket.current()) return unknown()
      signal.throwIfAborted()
      const current = at(root, adapter, hash), switched = current.scope !== loc.scope
      const validDay = current.scope === ACCOUNT_SCOPE || (!missingDate && !(balanceConfirmed && switched) && (value?.businessDate !== undefined
        ? value.businessDate === current.date : !switched))
      // 换日后不得将旧账本的确认/基线混入新日。只有官方明确标注「当前日」的回执可跨日。
      const latest = await inspect(current, hash, cross, listed)
      if (!validDay || !verdict || (!listed && verdict.state === 'done')) {
        return { ...unknown(latest.outcome), ...(queryFailed ? { queryFailed: true } : {}) }
      }
      const { outcome, verified } = await applyVerdict({ state: verdict.state, path: current.path, accountId,
        outcome: verdict.outcome, local: latest.record, localIsDone: done(latest.record),
        confirmed: latest.confirmed, confirmedIsDone: done(latest.confirmed) })
      changed = verified && verdict.state === 'done' && !done(latest.record) && !done(latest.confirmed)
      const observed = outcome.kind === 'pending' && !outcome.pendingReason && latest.outcome.pendingReason
        ? { ...outcome, pendingReason: latest.outcome.pendingReason } : outcome
      return { outcome: observed, repeated: true, verified }
    })
    if (!ticket.current()) return unknown()
    if (changed) await notify(result.outcome)
    return result
  }
  return { ...fence, submit, query, peek }
}

// 以原子方式**排他**发布一条完整记录：并发预留/采纳冲突时只认先到者，绝不覆盖。
//
// 不能先 `open(path, 'wx')` 再写内容：崩溃或写失败会留下一个空文件——`parseRecord` 读不出
// 记录（状态页显示「查无此事」），而之后每次 reserve 都撞 EEXIST，于是这个账号永远停在
// 「已预留、结果不明」，账号级一次性事项跨日也不恢复。正确做法是先把完整内容写进临时文件
// 并落盘，再用 `link()` 排他地发布到最终名（目标已存在即失败，语义与 wx 相同且不覆盖）。
// 不支持硬链接的文件系统退回「wx 创建后立刻写入」（宁可留旧缺陷，也不覆盖既有预留）。
export async function reserveRecord(path, record) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600, flush: true })
    try {
      await link(temporary, path)
      return true
    } catch (error) {
      if (error?.code === 'EEXIST') return false
      if (error?.code !== 'EPERM' && error?.code !== 'ENOTSUP' && error?.code !== 'EOPNOTSUPP' && error?.code !== 'ENOSYS') throw error
    }
    let handle
    try { handle = await open(path, 'wx', 0o600) }
    catch (error) {
      if (error?.code === 'EEXIST') return false
      throw error
    }
    try {
      await handle.writeFile(JSON.stringify(record))
      await handle.sync()
    } finally { await handle.close() }
    return true
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

export const reserve = (path, id, initialOutcome, extra) =>
  reserveRecord(path, { id, outcome: initialOutcome, ...(extra ?? {}) })

export async function finish(path, record) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600, flush: true })
    await rename(temporary, path)
  } finally { await unlink(temporary).catch(() => {}) }
}

// preflight/适配器明确声明"未提交成功"（unsubmitted / retryable）：
// 撤销主记录预留，改写为退避票据，到期前自动路径不再提交。
export async function releaseDeferred(path, deferred, id, outcome, retryAt) {
  await finish(deferred, { id, outcome, retryAt })
  await unlink(path).catch(() => {})
}

/**
 * 手动重试的**原子换预留**：磁盘上的主记录必须仍是「我们决定重试的那条确定失败」，
 * 才把它换成新的 pending 预留。替换走「写临时文件 + rename」，磁盘上任何时刻都有一条
 * 完整记录。
 *
 * 旧实现是先 unlink 再等额度基线 / 检查取消：进程若在那个空窗里退出，重启后的自动路径
 * 会看到空账本而再提交一次——直接违反「每业务日每账号至多一次自动提交」。记录若已被别处
 * 改写（并发实例已重试、只读核实落了票据），返回 false，由调用方如实应答，绝不覆盖。
 */
export async function replaceReserved(path, read, isExpected, record) {
  const current = await read(path)
  if (!current || !isExpected(current)) return false
  await finish(path, record)
  return true
}

// 只读核实结论处理：绝不删除/覆盖任何预留，不做读-改-写，天然并发安全。
// - done：写 `${path}.confirmed` 观察票据（wx 原子一次成型，先到为准，永不覆盖）。
//   本地/票据已确认完成的保留其细节；pending 主记录原样保留，由票据提供核实事实，
//   后续 run 在 reserve 前后检查票据，见票即答、绝不提交。
// - open：只应答不落账。本地或票据已确认完成的不被"未达成"推翻（verified:false）。
//   撤票不在此发生——真正"未提交"只能由持有预留的 run 依据上游应答自行释放。
// 返回 {outcome, verified}。
export async function applyVerdict({ state, path, accountId, outcome, local, localIsDone, confirmed, confirmedIsDone }) {
  try {
    if (state === 'done') {
      if (localIsDone) return { outcome: local.outcome, verified: true }
      if (confirmedIsDone) return { outcome: confirmed.outcome, verified: true }
      try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        await reserveRecord(path + '.confirmed', { id: accountId, outcome })
      } catch { /* 观察票据写入失败不影响应答 */ }
      return { outcome, verified: true }
    }
    if (state === 'open') {
      // 已确认成功（本地终态或确认票据）不被"未达成"结论推翻。
      if (localIsDone) return { outcome: local.outcome, verified: false }
      if (confirmedIsDone) return { outcome: confirmed.outcome, verified: false }
      return { outcome, verified: true }
    }
    return { outcome: local?.outcome ?? outcome, verified: false }
  } catch {
    return { outcome: local?.outcome ?? outcome, verified: false }
  }
}

// 一次性事项的最小迁移机制：账号级账本缺失时，回扫旧版按日账本目录。
// 历史主记录（含 pending"不明"）、.retry 退避票据与 .confirmed 核实票据一律采纳到
// 账号级账本，确保"已确认或不明"都不会被再次提交；按日界取最新一条。root 是渠道/模式
// 根目录，folder 是账号级账本目录（root 下的 'account' 子目录）。crossRoots 声明可跨模式
// 采纳的旧版账本源（如老 claimRewards 账本迁入 completeTasks），每个源可带
// 自己的 sanitize 做 outcome 换算。isDone 判定某条记录是否已是完成态（各调度器自己的
// 完成词表）。采纳写入一律用 wx 原子创建：并发实例先到的预留/记录优先，绝不覆盖。
export async function adoptAccountRecord(root, folder, accountHash, sanitizeOutcome, crossRoots = [], isDone = () => false) {
  const trySource = async (sourceRoot, sanitize) => {
    let entries
    try { entries = await readdir(sourceRoot, { withFileTypes: true }) }
    catch { return null }
    const dates = entries
      .filter(entry => entry.isDirectory() && DATE_NAME.test(entry.name))
      .map(entry => entry.name)
      .sort()
      .reverse()
    for (const date of dates) {
      const base = join(sourceRoot, date, accountHash)
      const main = await readRecord(base, sanitize)
      // 核实票据（只存 done 结论）是比主记录更硬的既成事实：主记录还没到完成态时以票据为准。
      // 旧实现只看 main/.retry，把只读核实写下的 `.confirmed` 整个漏掉 —— 状态页按
      // readLedgerRows 显示已完成，真正 run 起来却会把旧 pending 再提交一次。
      // `main` 可能压根不存在（只有票据），此时 isDone 收不到记录，必须按「未完成」处理。
      const confirmed = await readRecord(base + '.confirmed', sanitize)
      const settled = !!confirmed && isDone(confirmed) && (!main || !isDone(main))
      const retry = main || confirmed ? null : await readRecord(base + '.retry', sanitize)
      const found = settled ? confirmed : main ?? retry
      if (!found) continue
      try {
        await mkdir(folder, { recursive: true, mode: 0o700 })
        const target = join(folder, accountHash + (retry ? '.retry' : ''))
        await reserveRecord(target, retry
          ? { id: found.id, outcome: found.outcome, retryAt: found.retryAt }
          // 提交前基线必须一起带走：丢了它，后续「额度增长即确认」就再也拿不到证据。
          : { id: found.id, outcome: found.outcome, ...(Number.isFinite(main?.baseline) ? { baseline: main.baseline } : {}),
            ...(typeof main?.attemptId === 'string' && main.attemptId ? { attemptId: main.attemptId } : {}) })
      } catch { /* 持久化失败仍返回读到的事实，由主记录读取路径兜底 */ }
      return { record: found, kind: retry ? 'retry' : 'main' }
    }
    return null
  }
  const own = await trySource(root, sanitizeOutcome)
  if (own) return own
  for (const cross of crossRoots) {
    const adopted = await trySource(cross.root, cross.sanitize ?? sanitizeOutcome)
    if (adopted) return adopted
  }
  return null
}

// 读取一个账本目录内的全部记录（主记录优先于 .retry 票据）。
// account 作用域额外只读并入旧版按日目录中未被覆盖的账号记录（含 crossRoots
// 跨模式旧账本），防止历史"已确认/不明"结果在状态页里消失
// （不写盘，真正采纳发生在 run/query）。
export async function readLedgerRows(root, folder, scope, sanitizeOutcome, crossRoots = []) {
  const rows = new Map()
  const collect = async (ledgerDir, sanitize = sanitizeOutcome) => {
    let files
    try { files = await readdir(ledgerDir) }
    catch { return }
    for (const name of files) {
      if (!RECORD_NAME.test(name)) continue
      const key = name.slice(0, 64)
      if (rows.has(key)) continue
      const base = join(ledgerDir, key)
      const record = await readRecord(base, sanitize) ?? await readRecord(base + '.retry', sanitize)
      const confirmed = await readRecord(base + '.confirmed', sanitize)
      // 核实票据（只存 done 结论）作为展示覆盖层：本地仍 pending/failed 时如实显示已核实结果。
      const merged = confirmed ? { id: record?.id ?? confirmed.id, outcome: confirmed.outcome, retryAt: null } : record
      if (merged) rows.set(key, merged)
    }
  }
  await collect(folder)
  if (scope === ACCOUNT_SCOPE) {
    const sources = [
      { root, sanitize: sanitizeOutcome },
      ...crossRoots.map(cross => ({ root: cross.root, sanitize: cross.sanitize ?? sanitizeOutcome })),
    ]
    for (const source of sources) {
      let entries
      try { entries = await readdir(source.root, { withFileTypes: true }) }
      catch { continue }
      const dates = entries
        .filter(entry => entry.isDirectory() && DATE_NAME.test(entry.name))
        .map(entry => entry.name)
        .sort()
        .reverse()
      for (const date of dates) await collect(join(source.root, date), source.sanitize)
    }
  }
  return [...rows.values()]
}
