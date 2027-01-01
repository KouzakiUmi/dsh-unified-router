import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

export const SNAPSHOT_INTERVAL_MS = 60_000
const fileWrites = new Map()
const owners = new Map()

// scope 是宿主内部的身份范围，只落盘用于重启后的沿用判断，不随公开快照下发。
const publicEntry = entry => {
  if (!entry) return entry
  const { scope: _scope, ...value } = entry
  return value
}

// 金额采集失败不能抹掉用户刚刚确认的渠道开关。只持久化有限个布尔值；
// 下一次完整采集取代提示（额度过期时仍保留开关），不伪造采集成功。
function confirmedSwitches(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const pairs = Object.entries(value).slice(0, 64).filter(([id, flag]) => /^[a-z][a-z0-9-]{0,63}$/.test(id) && typeof flag === 'boolean')
  return pairs.length ? { confirmedSwitches: Object.fromEntries(pairs) } : {}
}

// 一位读取者取消，不得取消仍有其他消费者的后台采集；同时释放本次等待者的监听器。
function waitForCaller(job, signal) {
  if (!signal) return job
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    job.then(value => { signal.removeEventListener('abort', stop); resolve(value) },
      error => { signal.removeEventListener('abort', stop); reject(error) })
  })
}

/**
 * Resources define their collection and public projection. Reads return the
 * last committed value while independent collectors run on the host.
 */
export function createSettingsSnapshots(file, resources, { logger, interval = SNAPSHOT_INTERVAL_MS, onPublish } = {}) {
  const entries = new Map()
  const entryRevisions = new Map()
  const jobs = new Map()
  const dirty = new Set()
  const freshRequested = new Set()
  const collectingFresh = new Set()
  const lifetime = new AbortController()
  const instance = randomUUID()
  let revision = 0
  const publish = (key, value) => {
    entries.set(key, value)
    revision++
    entryRevisions.set(key, revision)
    try { onPublish?.(key) } catch { /* 旁路观察失败不能把已采集的读数标成失败。 */ }
  }
  let scheduled = false
  let persistenceFailed = false
  let persistRevision = 0
  let persistedRevision = 0
  owners.set(file, instance)
  const ready = (async () => {
    try {
      await fileWrites.get(file)
      const saved = JSON.parse(await readFile(file, 'utf8'))
      if (saved.version !== 1) return
      for (const [key, resource] of resources) {
        const row = saved.entries?.[key]
        if (Number.isFinite(row?.at) && row?.value && typeof row.value === 'object') {
          try {
            entries.set(key, { at: row.at, value: resource.restore(row.value), stale: row.stale === true,
              ...(typeof row.scope === 'string' ? { scope: row.scope } : {}), ...confirmedSwitches(row.confirmedSwitches) })
          } catch { /* Discard the damaged resource. */ }
        }
      }
    } catch { /* First run or unreadable snapshot. Collectors rebuild it. */ }
  })()

  function persist() {
    persistRevision++
    if (scheduled) return
    scheduled = true
    const write = (fileWrites.get(file) ?? Promise.resolve()).then(async () => {
      scheduled = false
      if (owners.get(file) !== instance) return
      const temporary = file + '.' + randomUUID() + '.tmp'
      try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 })
        const captured = persistRevision
        await writeFile(temporary, JSON.stringify({ version: 1, entries: Object.fromEntries(entries) }), { mode: 0o600 })
        await rename(temporary, file)
        persistedRevision = captured
        persistenceFailed = false
      } catch {
        persistenceFailed = true
        await unlink(temporary).catch(() => {})
        logger?.warn?.('[unified-router] 设置快照写入失败')
      }
    }).finally(() => {
      if (fileWrites.get(file) === write) fileWrites.delete(file)
      if (owners.get(file) === instance && lifetime.signal.aborted && !scheduled) owners.delete(file)
    })
    fileWrites.set(file, write)
  }

  function collect(key) {
    if (lifetime.signal.aborted) return Promise.resolve()
    if (jobs.has(key)) return jobs.get(key)
    const resource = resources.get(key)
    if (!resource) return Promise.resolve()
    const task = ready.then(async () => {
      do {
        dirty.delete(key)
        const fresh = freshRequested.delete(key)
        if (fresh) collectingFresh.add(key)
        const previous = entries.get(key)
        const signal = lifetime.signal
        try {
          signal.throwIfAborted()
          const collected = await (resource.collectSnapshot ?? resource.collect)(signal, { fresh })
          signal.throwIfAborted()
          if (!dirty.has(key)) {
            const current = collected?.__settingsSnapshot === true ? collected.value : collected
            const meta = collected?.__settingsSnapshot === true ? collected : {}
            const merged = resource.merge?.(current, previous, meta) ?? { value: current, at: Date.now(), stale: false }
            const next = collected?.__settingsSnapshot === true
              ? { ...merged, ...(meta.scope ? { scope: meta.scope } : {}) }
              : merged
            publish(key, next.stale && previous?.confirmedSwitches ? { ...next, confirmedSwitches: previous.confirmedSwitches } : next)
            persist()
          }
        } catch {
          if (!lifetime.signal.aborted && !dirty.has(key) && !previous?.stale) {
            publish(key, { ...(previous ?? { at: null, value: null }), stale: true })
            if (previous?.value) persist()
          }
        } finally {
          collectingFresh.delete(key)
          // A concurrent write invalidated this sample: repeat with the same freshness.
          if (fresh && dirty.has(key)) freshRequested.add(key)
        }
      } while (dirty.has(key) && !lifetime.signal.aborted)
    }).finally(() => jobs.delete(key))
    jobs.set(key, task)
    return task
  }

  const refresh = keys => Promise.all([...keys].map(collect))
  // 只等待现有写入，不触发任何新采集。供显式刷新/用户写后更新正在打开的原生面板。
  const flushed = async () => {
    await ready
    const target = persistRevision
    while (persistedRevision < target) {
      const tail = fileWrites.get(file)
      if (!tail || lifetime.signal.aborted || owners.get(file) !== instance) return false
      await tail
    }
    return !lifetime.signal.aborted && owners.get(file) === instance && !persistenceFailed
  }
  const timer = setInterval(() => { void refresh(resources.keys()) }, interval)
  timer.unref?.()
  const collectPersisted = async (key, signal) => {
    if (!resources.has(key)) throw new Error('不支持此资源')
    signal?.throwIfAborted()
    await waitForCaller(collect(key), signal)
    for (;;) {
      const entry = entries.get(key)
      if (!entry?.value || entry.stale || !await waitForCaller(flushed(), signal)) throw new Error('额度快照未能更新')
      signal?.throwIfAborted()
      // 这份额度等待落盘时若被删号/重登替代，不能把旧行交回界面或错把未落盘的新行当成成功。
      if (entry === entries.get(key)) return publicEntry(entry)
    }
  }
  return {
    refresh, flushed,
    // 显式实时额度读取与定时采集共用这一个作业。返回前等待同一版公开快照
    // 落盘；否则 Web 能看见新余额时，原生 Go 面板重读的仍可能是旧文件。
    collectPersisted,
    // `restart`：调用方刚发生过上游写入，在途的实时采集可能发起于写入之前，必须再采一次。
    refreshFresh(keys, { restart = false } = {}) {
      return Promise.all([...keys].map(key => {
        if (resources.has(key) && (restart || !collectingFresh.has(key))) {
          freshRequested.add(key)
          // A routine collection already in flight must not satisfy an explicit refresh.
          if (jobs.has(key)) dirty.add(key)
        }
        return collect(key)
      }))
    },
    peek: key => entries.get(key) ?? null,
    async read(key, cursor) {
      await ready
      if (cursor === undefined) return publicEntry(entries.get(key) ?? null)
      const current = instance + ':' + (entryRevisions.get(key) ?? 0)
      return { cursor: current, entry: cursor === current ? null : publicEntry(entries.get(key) ?? null) }
    },
    async readAll(cursor) {
      await ready
      const current = instance + ':' + revision
      return { cursor: current, entries: cursor === current ? null : Object.fromEntries([...entries].map(([key, entry]) => [key, publicEntry(entry)])) }
    },
    async changed(key, patch, { create = false, providerSwitch } = {}) {
      await ready
      if (lifetime.signal.aborted || !resources.has(key)) return
      if (jobs.has(key)) dirty.add(key)
      const old = entries.get(key)
      if (patch && (old?.value || create)) {
        const value = resources.get(key).restore(patch(old?.value))
        publish(key, { ...(old?.value ? old : { at: Date.now(), stale: !!providerSwitch }),
          ...(providerSwitch ? confirmedSwitches({ ...old?.confirmedSwitches, ...providerSwitch }) : {}),
          value, scope: value?.quota ? old?.scope ?? null : null })
        persist()
      }
      void collect(key)
    },
    dispose() {
      clearInterval(timer)
      lifetime.abort()
      if (!fileWrites.has(file) && owners.get(file) === instance) owners.delete(file)
    },
  }
}
