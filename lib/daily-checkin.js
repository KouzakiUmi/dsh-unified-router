// 每业务日每账号至多一次自动提交；手动可重试确定失败，pending 仅经只读核实确认「可领未领」后换预留重试。
// 业务日、文件预留、只读确认和删号代次共用 automation-journal 的同一套边界。
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { checkinPendingReason } from './channel-contract.js'
import {
  ACCOUNT_SCOPE, BALANCE_DELTA_MAX, createAccountJournal, dayOf, readLedgerRows, readRecord, reserve, scopeOf, withPathLock,
} from './automation-journal.js'

const MINUTE = 60_000
const PREFLIGHT_BACKOFF = 15 * MINUTE
const CREDIT_EPSILON = 0.01
const OUTCOMES = new Set(['claimed', 'already-claimed', 'inactive', 'ineligible', 'failed', 'pending'])
const DONE_KINDS = new Set(['claimed', 'already-claimed'])
const MANUAL_RETRY_KINDS = new Set(['failed', 'inactive', 'ineligible'])
const pending = { kind: 'pending' }
// actionRequired（需用户去官网/客户端完成人机验证等）不是插件重试能解决的：
// 标可重试只会诱导用户反复撞必败的领取。与 rejected 同口径锁住。
const retryable = (record, adapter) => !!record && record.outcome.rejected !== true && record.outcome.actionRequired !== true
  && (MANUAL_RETRY_KINDS.has(record.outcome.kind) || record.outcome.kind === 'pending' && typeof adapter?.verify === 'function')

function cleanOutcome(value) {
  const kind = OUTCOMES.has(value?.kind) ? value.kind : 'failed'
  const reason = checkinPendingReason(value?.pendingReason)
    ?? (kind === 'claimed' && !(Number.isFinite(value?.credit) && value.credit > 0) ? 'response-unconfirmed' : undefined)
  return {
    kind,
    ...(Number.isFinite(value?.credit) ? {
      credit: value.credit,
      // 没有前后余额证据时，credit 只是上游回报的奖励额，不是余额净增量。
      creditEvidence: value?.creditEvidence === 'balance' ? 'balance' : 'upstream',
    } : {}),
    ...(Number.isFinite(value?.streak) ? { streak: value.streak } : {}),
    ...(value?.actionRequired === true ? { actionRequired: true } : {}),
    ...(value?.rejected === true ? { rejected: true } : {}),
    ...(reason && kind !== 'already-claimed' ? { pendingReason: reason } : {}),
  }
}
const sanitizeOutcome = value => OUTCOMES.has(value?.kind) ? cleanOutcome(value) : null

function verifyState(value) {
  if (value?.kind === 'settling' || value?.kind === 'not-claimed') return { state: 'open', outcome: { kind: value.kind } }
  const outcome = sanitizeOutcome(value)
  if (!outcome) return null
  if (DONE_KINDS.has(outcome.kind)) return { state: 'done', outcome }
  // 缺业务回执/请求未获回应不是已核实的「可领未领」。上游明确未开通、未达标或未提交则保留原判断。
  if (outcome.kind === 'pending' && outcome.pendingReason) return null
  if (['pending', 'inactive', 'ineligible'].includes(outcome.kind) || value.unsubmitted === true || value.retryable === true) {
    return { state: 'open', outcome }
  }
  return null
}

export function createDailyCheckin({ dir, adapters, enabled = true, isEnabled, now = Date.now, onChange, logger, readBalance, refreshBalance }) {
  const lifetime = new AbortController()
  let timer = null, running = null
  const journal = createAccountJournal({ dir, lifetime: lifetime.signal, now, sanitize: sanitizeOutcome, pending, doneKinds: DONE_KINDS })
  const providerEnabled = provider => typeof isEnabled === 'function' ? isEnabled(provider) === true : enabled === true
  const anyEnabled = () => typeof isEnabled === 'function'
    ? (adapters.size ? [...adapters.keys()].some(providerEnabled) : isEnabled() === true) : enabled === true
  const hasBalance = adapter => !!adapter && adapter.balanceEvidence !== false && typeof readBalance === 'function'
  const balance = (adapter, provider, accountId) => async signal => {
    if (!hasBalance(adapter)) return null
    try { return await readBalance(provider, accountId, signal) } catch { return null }
  }
  const read = path => readRecord(path, sanitizeOutcome)

  // 只消费已由钱包端按本账号代次认证的官网回执。绝不调用 list/verify/claim，也不覆盖主记录。
  async function observeReceipt(provider, accountId, receipt) {
    const adapter = adapters.get(provider)
    if (!adapter || adapter.doneScope === ACCOUNT_SCOPE || typeof accountId !== 'string' || !accountId ||
        receipt?.status !== 'claimed' || lifetime.signal.aborted) return false
    return journal.batch(provider, async makeTicket => {
      const ticket = makeTicket(accountId, false, lifetime.signal)
      const date = dayOf(now(), adapter.resetHour)
      if (date !== receipt.businessDate) return false
      const folder = join(dir, provider, date), path = join(folder, ticket.hash)
      return withPathLock(ticket.key, async () => {
        if (!ticket.current() || ticket.signal.aborted) return false
        if (DONE_KINDS.has((await read(path + '.confirmed'))?.outcome.kind) || DONE_KINDS.has((await read(path))?.outcome.kind)) return false
        await mkdir(folder, { recursive: true, mode: 0o700 })
        if (!ticket.current() || ticket.signal.aborted || dayOf(now(), adapter.resetHour) !== date) return false
        const outcome = { kind: 'already-claimed', ...(Number.isFinite(receipt.credit) && receipt.credit >= 0 ? { credit: receipt.credit, creditEvidence: 'upstream' } : {}) }
        return reserve(path + '.confirmed', accountId, outcome)
      })
    })
  }

  function perform(provider, accountId, request, automatic, querying) {
    const adapter = adapters.get(provider)
    if (!adapter) throw new Error('不支持每日签到')
    const signal = AbortSignal.any([request, lifetime.signal])
    signal.throwIfAborted()
    return journal.batch(provider, async makeTicket => {
      const accounts = await (querying ? adapter.list(signal).catch(() => []) : adapter.list(signal))
      const targets = accountId === undefined ? accounts : accounts.filter(account => account.id === accountId)
      const listed = targets.length > 0
      if (!querying && accountId !== undefined && !listed) throw new Error('账号已移除')
      const results = []
      for (const account of !listed && querying && accountId !== undefined ? [{ id: accountId }] : targets) {
        signal.throwIfAborted()
        const id = account.id, ticket = makeTicket(id, listed, signal)
        const confirmBalance = hasBalance(adapter) ? async ({ outcome, baseline, signal }) => {
          if (!Number.isFinite(baseline)) return outcome
          await refreshBalance?.(provider, id, signal)
          const current = await balance(adapter, provider, id)(signal)
          if (!Number.isFinite(current)) return outcome
          const delta = current - baseline
          const expected = Number.isFinite(outcome.credit) && outcome.credit > 0 ? outcome.credit : null
          const matches = expected === null || Math.abs(delta - expected) <= CREDIT_EPSILON
          if (!Number.isFinite(delta) || delta <= 0 || delta > BALANCE_DELTA_MAX || !matches) {
            return cleanOutcome({
              ...outcome,
              credit: undefined,
              creditEvidence: undefined,
              ...(outcome.kind === 'claimed' ? { pendingReason: 'response-unconfirmed' } : {}),
            })
          }
          return cleanOutcome({ ...outcome, credit: delta, creditEvidence: 'balance' })
        } : undefined
        const shared = { root: join(dir, provider), adapter, ticket, accountId: id,
          baseline: balance(adapter, provider, id), notify: outcome => onChange?.(provider, outcome, id) }
        const queryOptions = { ...shared, listed, classify: verifyState,
          verify: adapter.verify && ((signal, date) => adapter.verify(id, signal, date)),
          allowBalance: hasBalance(adapter), growthOutcome: growth => ({ kind: 'claimed', credit: growth, creditEvidence: 'balance' }),
        }
        const submitOptions = { ...shared, automatic,
          gate: ({ main, retry }) => automatic ? (main || retry ? 'stop' : 'reserve')
            : main ? (main.outcome.kind !== 'pending' && retryable(main) ? 'replace' : 'stop') : 'reserve',
          invoke: (signal, date) => adapter.claim(id, signal, date),
          clean: value => cleanOutcome(value ?? { kind: 'pending', pendingReason: 'no-response' }),
          confirm: confirmBalance,
          defer: (value, outcome) => (value?.unsubmitted === true || value?.retryable === true) && !DONE_KINDS.has(outcome.kind),
          backoff: PREFLIGHT_BACKOFF, warn: () => logger?.warn?.('[unified-router] 签到结果写入失败'),
        }
        let result
        if (querying) result = await journal.query(queryOptions)
        else if (!automatic && typeof adapter.verify === 'function') {
          const seen = await journal.peek({ ...shared, listed })
          const main = seen?.main
          const confirmedDone = DONE_KINDS.has(seen?.confirmed?.outcome.kind)
          if (main?.outcome.kind === 'pending' && main.outcome.rejected !== true && main.outcome.actionRequired !== true && !confirmedDone) {
            const checked = await journal.query(queryOptions)
            if (checked.verified === true && checked.outcome.kind === 'not-claimed') {
              result = await journal.submit({ ...submitOptions, expectedAttemptId: main.attemptId, matchAttemptId: true,
                gate: ({ main: current }) => current?.outcome.kind === 'pending' && current.attemptId === main.attemptId ? 'replace' : 'stop',
              })
            } else if (DONE_KINDS.has(checked.outcome.kind) || ['inactive', 'ineligible'].includes(checked.outcome.kind)) {
              result = checked
            } else {
              result = { outcome: main.outcome, repeated: true, verified: checked.verified === true,
                ...(checked.queryFailed ? { queryFailed: true } : {}) }
            }
          } else result = await journal.submit(submitOptions)
        } else result = await journal.submit(submitOptions)
        results.push({ accountId: id, nickname: account.name ?? (querying ? id : undefined), ...result })
      }
      return results
    })
  }
  const claim = (provider, accountId, signal = lifetime.signal, automatic = false) => perform(provider, accountId, signal, automatic, false)
  const query = (provider, accountId, signal = lifetime.signal) => perform(provider, accountId, signal, false, true)

  async function status() {
    const providers = await Promise.all([...adapters].map(async ([id, adapter]) => {
      const date = dayOf(now(), adapter.resetHour), scope = scopeOf(adapter, date), root = join(dir, id)
      const rows = await readLedgerRows(root, join(root, scope), scope, sanitizeOutcome)
      return [id, {
        date, resetHour: adapter.resetHour ?? 0,
        doneScope: adapter.doneScope === ACCOUNT_SCOPE ? ACCOUNT_SCOPE : 'cycle', enabled: providerEnabled(id),
        accounts: rows.map(row => ({
          accountId: row.id, kind: row.outcome.kind,
          ...(Number.isFinite(row.outcome.credit) ? { credit: row.outcome.credit } : {}),
          ...(Number.isFinite(row.outcome.credit) ? { creditEvidence: row.outcome.creditEvidence === 'balance' ? 'balance' : 'upstream' } : {}),
          ...(row.outcome.pendingReason ? { pendingReason: row.outcome.pendingReason } : {}),
          ...(row.outcome.actionRequired === true ? { actionRequired: true } : {}),
          ...(row.outcome.rejected === true ? { rejected: true } : {}),
          retryable: row.retryAt !== null || retryable(row, adapter),
        })),
      }]
    }))
    return { enabled: typeof isEnabled === 'function' ? isEnabled() === true : enabled === true, providers: Object.fromEntries(providers) }
  }

  function tick() {
    if (lifetime.signal.aborted || !anyEnabled()) return Promise.resolve()
    if (running) return running
    running = (async () => {
      for (const [provider, adapter] of adapters) {
        if (lifetime.signal.aborted) break
        if (!providerEnabled(provider)) continue
        const time = now()
        if (dayOf(time, adapter.resetHour) !== dayOf(time)) continue
        try { await claim(provider, undefined, lifetime.signal, true) }
        catch { if (!lifetime.signal.aborted) logger?.warn?.('[unified-router] 自动签到暂未完成') }
      }
    })().finally(() => { running = null })
    return running
  }

  return {
    claim, status, tick, query, observeReceipt, forgetAccount: journal.forget,
    canClaim: provider => adapters.has(provider),
    canQuery: provider => typeof adapters.get(provider)?.verify === 'function' || hasBalance(adapters.get(provider)),
    start(startupDelay = 65_000) {
      if ((typeof isEnabled !== 'function' && !enabled) || timer !== null || lifetime.signal.aborted) return
      timer = setTimeout(() => {
        void tick(); timer = setInterval(() => { void tick() }, MINUTE); timer.unref?.()
      }, startupDelay)
      timer.unref?.()
    },
    dispose() { clearTimeout(timer); clearInterval(timer); lifetime.abort() },
  }
}
