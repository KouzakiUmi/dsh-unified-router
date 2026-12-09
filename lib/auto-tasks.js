// 被动领取奖励与主动完成任务使用独立的账本。账号级事项可采纳旧按日记录；
// 周期路径、预留、防旧代次写回与签到共用 automation-journal。
import { join } from 'node:path'
import { ACCOUNT_SCOPE, createAccountJournal, dayOf, readLedgerRows, scopeOf } from './automation-journal.js'

const MINUTE = 60_000
const RETRY_BACKOFF = 30 * MINUTE
const PENDING_VERIFY_INTERVAL = 5 * MINUTE
const MODES = new Set(['claimRewards', 'completeTasks'])
const OUTCOMES = new Set(['claimed', 'completed', 'done', 'empty', 'unsupported', 'failed', 'pending'])
const DONE_KINDS = new Set(['claimed', 'completed', 'done'])
const pending = { kind: 'pending' }
const verifyName = mode => 'verify' + mode[0].toUpperCase() + mode.slice(1)

function cleanOutcome(value) {
  const kind = OUTCOMES.has(value?.kind) ? value.kind : 'failed'
  return {
    kind,
    ...(Number.isFinite(value?.claimed) ? { claimed: value.claimed } : {}),
    ...(Number.isFinite(value?.completed) ? { completed: value.completed } : {}),
    ...(Number.isFinite(value?.points) ? { points: value.points } : {}),
  }
}
const sanitizeOutcome = value => OUTCOMES.has(value?.kind) ? cleanOutcome(value) : null

// 老 claimRewards 按日账本 → completeTasks 的一次性记录；pending 等不明记录也须采纳，绝不重放。
const LEGACY_MAPS = {
  'completeTasks<=claimRewards': value => {
    if (!value || typeof value !== 'object') return value
    if (value.kind === 'claimed') return {
      kind: 'completed', ...(Number.isFinite(value.claimed) ? { completed: value.claimed } : {}),
      ...(Number.isFinite(value.points) ? { points: value.points } : {}),
    }
    if (Number.isFinite(value.claimed) && !Number.isFinite(value.completed)) return { ...value, completed: value.claimed }
    return value
  },
}

function verifyState(value) {
  const outcome = sanitizeOutcome(value)
  if (!outcome || outcome.kind === 'unsupported') return null
  if (DONE_KINDS.has(outcome.kind)) return { state: 'done', outcome }
  if (['pending', 'empty'].includes(outcome.kind) || value.unsubmitted === true || value.retryable === true) return { state: 'open', outcome }
  return null
}

export function createAutoTasks({ dir, adapters, isEnabled, now = Date.now, onChange, logger, readBalance }) {
  const lifetime = new AbortController(), pendingVerifiedAt = new Map()
  let timer = null, running = null
  const journal = createAccountJournal({ dir, lifetime: lifetime.signal, now, taskModes: true, sanitize: sanitizeOutcome, pending, doneKinds: DONE_KINDS })
  const hasBalance = adapter => !!adapter && adapter.balanceEvidence !== false && typeof readBalance === 'function'
  const legacySources = (provider, mode, adapter) => {
    if (adapter.doneScope !== ACCOUNT_SCOPE || !Array.isArray(adapter.adoptFrom)) return []
    return adapter.adoptFrom.flatMap(entry => {
      const name = typeof entry === 'string' ? entry : entry?.name
      if (typeof name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(name)) return []
      const map = typeof entry?.map === 'function' ? entry.map : LEGACY_MAPS[`${mode}<=${name}`]
      return [{ root: join(dir, provider, name), sanitize: value => sanitizeOutcome(map ? map(value) : value) }]
    })
  }

  function perform(provider, mode, accountId, request, automatic, querying) {
    if (!MODES.has(mode)) throw new Error('不支持此任务类型')
    const adapter = adapters.get(provider), verify = adapter?.[verifyName(mode)]
    if (!adapter || (typeof adapter[mode] !== 'function' && (!querying || typeof verify !== 'function'))) throw new Error('该渠道不支持此任务操作')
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
        const shared = { root: join(dir, provider, mode), adapter, ticket, accountId: id, cross: legacySources(provider, mode, adapter),
          baseline: async signal => {
            if (!hasBalance(adapter)) return null
            try { return await readBalance(provider, id, signal) } catch { return null }
          }, notify: outcome => onChange?.(provider, mode, outcome, id) }
        const result = querying ? await journal.query({ ...shared, listed, classify: verifyState,
          verify: typeof verify === 'function' && ((signal, date) => verify.call(adapter, id, signal, date)),
          allowBalance: hasBalance(adapter), growthOutcome: growth => mode === 'completeTasks'
            ? { kind: 'completed', completed: 1, points: growth } : { kind: 'claimed', claimed: 1, points: growth },
        }) : await journal.submit({ ...shared, automatic,
          gate: ({ main, retry }) => main || (automatic && retry && retry.retryAt > now()) ? 'stop' : 'reserve',
          invoke: (signal, date) => adapter[mode](id, signal, date), clean: value => cleanOutcome(value ?? pending),
          defer: (value, outcome) => (value?.unsubmitted === true || value?.retryable === true) && !DONE_KINDS.has(outcome.kind) && outcome.kind !== 'unsupported',
          backoff: RETRY_BACKOFF, warn: () => logger?.warn?.('[unified-router] 自动任务结果写入失败'),
        })
        results.push({ accountId: id, nickname: account.name ?? (querying ? id : undefined), ...result })
      }
      return results
    })
  }
  const run = (provider, mode, accountId, signal = lifetime.signal, automatic = false) => perform(provider, mode, accountId, signal, automatic, false)
  const query = (provider, mode, accountId, signal = lifetime.signal) => perform(provider, mode, accountId, signal, false, true)
  const capabilitiesOf = provider => ({ claimRewards: typeof adapters.get(provider)?.claimRewards === 'function',
    completeTasks: typeof adapters.get(provider)?.completeTasks === 'function' })
  const canQuery = (provider, mode) => {
    const adapter = adapters.get(provider)
    return typeof adapter?.[mode] === 'function' && (typeof adapter[verifyName(mode)] === 'function' || hasBalance(adapter))
  }

  async function status() {
    const entries = await Promise.all([...adapters].map(async ([provider, adapter]) => {
      const date = dayOf(now(), adapter.resetHour), scope = scopeOf(adapter, date), capabilities = capabilitiesOf(provider)
      const readMode = async mode => {
        if (!capabilities[mode]) return []
        const root = join(dir, provider, mode)
        const rows = await readLedgerRows(root, join(root, scope), scope, sanitizeOutcome, legacySources(provider, mode, adapter))
        return rows.map(row => ({ accountId: row.id, ...row.outcome, retryable: row.retryAt !== null }))
      }
      const [claimRewards, completeTasks] = await Promise.all([readMode('claimRewards'), readMode('completeTasks')])
      return [provider, { date, doneScope: adapter.doneScope === ACCOUNT_SCOPE ? ACCOUNT_SCOPE : 'cycle', capabilities, claimRewards, completeTasks }]
    }))
    return { providers: Object.fromEntries(entries) }
  }

  function tick() {
    if (lifetime.signal.aborted) return Promise.resolve()
    if (running) return running
    running = (async () => {
      for (const [provider, adapter] of adapters) {
        if (lifetime.signal.aborted) break
        const time = now()
        if (dayOf(time, adapter.resetHour) !== dayOf(time)) continue
        for (const mode of MODES) {
          if (lifetime.signal.aborted) break
          if (typeof adapter[mode] !== 'function' || (typeof isEnabled === 'function' && !isEnabled(provider, mode))) continue
          try {
            const rows = await run(provider, mode, undefined, lifetime.signal, true)
            if (!canQuery(provider, mode)) continue
            for (const row of rows) {
              if (lifetime.signal.aborted) break
              if (row.outcome?.kind !== 'pending' || !row.repeated) continue
              const key = `${provider}:${mode}:${row.accountId}`, last = pendingVerifiedAt.get(key) ?? 0
              if (now() - last < PENDING_VERIFY_INTERVAL) continue
              pendingVerifiedAt.set(key, now())
              try { await query(provider, mode, row.accountId, lifetime.signal) } catch {}
            }
          } catch { if (!lifetime.signal.aborted) logger?.warn?.('[unified-router] 自动任务暂未完成') }
        }
      }
    })().finally(() => { running = null })
    return running
  }

  return {
    run, query, status, tick, canQuery, capabilitiesOf,
    canRun: (provider, mode) => typeof adapters.get(provider)?.[mode] === 'function',
    forgetAccount(provider, id) {
      for (const mode of MODES) pendingVerifiedAt.delete(`${provider}:${mode}:${id}`)
      return journal.forget(provider, id)
    },
    start(startupDelay = 75_000) {
      if (timer !== null || lifetime.signal.aborted) return
      timer = setTimeout(() => {
        void tick(); timer = setInterval(() => { void tick() }, MINUTE); timer.unref?.()
      }, startupDelay)
      timer.unref?.()
    },
    dispose() { clearTimeout(timer); clearInterval(timer); lifetime.abort() },
  }
}
