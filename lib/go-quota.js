// DSH Go 原生额度面板的宿主桥。只读当前 profile 的公开快照，不触发采集。
import { readFile } from 'node:fs/promises'
import { quotaChannelVisible } from './quota-channel-state.js'
import { settingsSnapshotFile } from './settings-providers.js'
import { buildQuotaData, describeQuota, goQuotaView } from './go-quota/panel.js'
export { buildQuotaData, goQuotaView }

async function readSnapshot(file) {
  const direct = globalThis[Symbol.for('dsh.go.direct')]
  const doc = JSON.parse(await readFile(direct?.toHost?.(file) ?? file, 'utf8'))
  if (doc?.version !== 1 || !doc.entries || typeof doc.entries !== 'object' || Array.isArray(doc.entries)) throw new Error('额度快照格式无效')
  return doc
}

/** 从官方会话事件还原当前模型：pending 的 model/selection 优先于已落地的 request/header。 */
export function modelSelectionFromEvents(events) {
  if (!Array.isArray(events)) return null
  const same = (a, b) => a === b || (a && b && a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort)
  const pick = value => {
    const provider = typeof value?.provider === 'string' ? value.provider : ''
    const model = typeof value?.model === 'string' ? value.model : ''
    if (!provider || !model) return null
    return { provider, model, ...(typeof value.reasoningEffort === 'string' && value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
  }
  let lastUsed = null, pending = null
  for (const event of events) {
    if (event?.type === 'model/selection') {
      const selected = pick(event.data)
      if (selected && !same(selected, pending)) pending = selected
      continue
    }
    if (event?.type !== 'request/header') continue
    const selected = pick(event.data?.header?.config)
    if (!selected) continue
    lastUsed = same(selected, lastUsed) ? lastUsed : selected
    if (same(pending, selected)) pending = null
  }
  return pending ?? lastUsed
}

function selectionFor(ctx, sessionId) {
  if (!sessionId) return {}
  try {
    const session = ctx.get?.('sessions', false)?.get?.(sessionId)
    const selected = modelSelectionFromEvents(session?.snapshotEvents?.())
    if (selected) return selected
  } catch { /* 会话投影不可用时回退 Agent 当前选择 */ }
  try {
    return ctx.get?.('agents', false)?.get?.(sessionId)?.model?.current?.() ?? {}
  } catch { return {} }
}

/** 没有 dshGo 桥时不影响设置页和推理；重读与定时器在所有面板间共用。 */
export function registerGoQuota(ctx, { snapshotFile, load = readSnapshot, interval = 60_000, onPublisherReady } = {}) {
  if (typeof ctx?.inject !== 'function') return
  return ctx.inject(['dshGo'], scope => {
    if (!scope?.dshGo) return
    const file = snapshotFile ?? (process.env.UNIFIED_ROUTER_SNAPSHOT_FILE || settingsSnapshotFile(ctx))
    const listeners = new Set(), navigation = new Map(), selections = new Map()
    let cache = null, error = '', pending = null, reread = false, changedWhileHidden = false, timer, disposed = false
    const dataFor = key => {
      const snapshot = changedWhileHidden ? null : cache
      const data = buildQuotaData(snapshot, selections.get(key), navigation.get(key))
      if (!snapshot) return describeQuota({ ...data, summary: '—', plan: '', caption: '', rows: [] }, error || '正在读取快照…')
      if (error) return describeQuota(data, [...new Set([error, ...(data.hasReading || data.hasReference ? ['显示上次结果'] : []), ...data.status.split(' · ')].filter(Boolean))].join(' · '))
      return data
    }
    const emitTo = ({ key, emit }) => {
      const { providerLabel, summary, caption, tone, body, actions } = dataFor(key)
      emit({ providerLabel, summary, caption, tone, body, actions }) // 不传内部账目、复制文本或重复的详情数组。
    }
    const publish = key => {
      for (const listener of listeners) if (key === undefined || key === listener.key) {
        try { emitTo(listener) } catch { /* 单个订阅失败不影响其它面板 */ }
      }
    }
    const read = () => {
      if (disposed || !listeners.size || pending) return pending
      pending = Promise.resolve().then(() => load(file)).then(doc => {
        if (disposed || reread) return
        cache = doc; error = ''; changedWhileHidden = false
        for (const [key, id] of navigation) if (id && id !== 'all' && !quotaChannelVisible(doc?.entries, id)) navigation.set(key, 'all')
      }, cause => {
        if (!disposed && !reread) { changedWhileHidden = false; error = cause?.code === 'ENOENT' && !cache ? '尚未生成额度快照' : '快照读取失败' }
      }).finally(() => {
        pending = null
        if (reread) {
          reread = false
          if (!listeners.size) { if (!disposed) changedWhileHidden = true; return }
          return read()
        }
        if (!disposed) publish()
      })
      return pending
    }
    // 宿主已经提交开关快照。如果旧读仍在途，不能用它满足本次通知；仅在面板可见时补读一次。
    onPublisherReady?.(() => {
      if (disposed) return
      if (pending) reread = true
      if (!listeners.size) { changedWhileHidden = true; return }
      return read()
    })
    const offSession = ctx.on?.('session/event', (session, event) => {
      if (!selections.has(session?.id) || !['model/selection', 'request/header'].includes(event?.type)) return
      selections.set(session.id, selectionFor(ctx, session.id)); publish(session.id)
    })
    const keyOf = target => target?.sessionId || ''
    const navigate = (target, id) => {
      const key = keyOf(target)
      if (disposed || !selections.has(key)) return {}
      navigation.set(key, id); publish(key)
      return {}
    }
    scope.dshGo.panel('quota', {
      view: goQuotaView,
      data(target, emit) {
        if (disposed) return () => {}
        const key = keyOf(target), listener = { key, emit }
        if (!selections.has(key)) selections.set(key, selectionFor(ctx, key))
        listeners.add(listener); emitTo(listener)
        if (!timer) { timer = setInterval(read, interval); timer.unref?.() }
        void read()
        return () => {
          listeners.delete(listener)
          if (![...listeners].some(other => other.key === key)) { navigation.delete(key); selections.delete(key) }
          if (!listeners.size) { clearInterval(timer); timer = undefined }
        }
      },
      actions: {
        overview: target => navigate(target, 'all'), follow: target => navigate(target, null),
        channel: (target, event) => {
          const id = event?.value?.provider
          return quotaChannelVisible(changedWhileHidden ? null : cache?.entries, id) ? navigate(target, id) : { toast: '渠道不可用' }
        },
        refresh: () => { void read(); return { toast: '正在重读额度快照' } },
        copy: target => {
          const data = dataFor(keyOf(target))
          return data.hasReading || data.hasReference ? { copy: data.summaryText, toast: '额度摘要已复制' } : { toast: '暂无额度可复制' }
        },
      },
    })
    scope.effect(() => () => { disposed = true; onPublisherReady?.(null); clearInterval(timer); offSession?.(); listeners.clear(); selections.clear(); navigation.clear(); cache = null }, 'unified-router: Go quota')
  })
}
