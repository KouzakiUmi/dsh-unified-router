// 宿主只提供公开快照和服务查找。合并在途变更，不回采余额，也不阻塞选路和设置保存。
import { buildQuotaIngestPayloads, quotaIngestResourceKeys, quotaIngestSources, quotaIngestSourcesToRevoke } from './quota-ingest.js'

export function createQuotaReporter({ enabled, service, peek, logger, now = Date.now }) {
  const keys = new Set(quotaIngestResourceKeys())
  const owned = new Set(quotaIngestSources())
  const delivered = new Map(), failures = new Set()
  let lastService, running, pending = false, clear = false, disposed = false, timer, boot, changes

  // 只缓存成功收据。接收方换实例、主动清卡或返回失败都要允许下次补送。
  async function report() {
    const sending = enabled()
    if (!sending && !clear) return
    const target = service()
    if (!target) return
    if (target !== lastService) { lastService = target; delivered.clear(); failures.clear() }
    let remote
    try {
      const list = target.listIngest?.()?.sources
      if (Array.isArray(list)) remote = new Map(list.filter(r => owned.has(r?.source)).map(r => [r.source, r.receivedAt]))
    } catch { /* 仍可以逐源上报 */ }
    const resources = {}
    if (sending) for (const key of keys) resources[key] = peek(key)
    const revoke = sending ? quotaIngestSourcesToRevoke(resources) : [...(remote?.keys() ?? delivered.keys())]
    const payloads = sending ? buildQuotaIngestPayloads(resources, { now }) : []
    if (sending) clear = false
    const current = () => !disposed && enabled() === sending && !pending
    const warn = (source, action) => {
      if (!failures.has(source)) logger?.warn?.(`[unified-router] ${source} 额度摘要${action}失败`)
      failures.add(source)
    }
    // 某一源抛错或拒收不应阻止其他卡更新。日志只含自身预定义的 source，不能转印外部错误。
    let failed = false
    for (const source of revoke) {
      if (!current()) return
      if (!target.revokeIngest || remote && !remote.has(source) || !remote && delivered.get(source) === null) continue
      try {
        const result = await target.revokeIngest(source)
        if (result?.ok === false) throw new Error()
        delivered.set(source, null)
        failures.delete(source)
      } catch {
        failed = true
        warn(source, '撤回')
      }
    }
    if (!sending) { clear = failed; return }
    for (const payload of payloads) {
      if (!current() || typeof target.ingest !== 'function') return
      const { source, receivedAt } = payload
      const signature = JSON.stringify(payload)
      if (remote?.get(source) > receivedAt) continue
      if (delivered.get(source) === signature && (!remote || remote.get(source) === receivedAt)) continue
      try {
        const result = await target.ingest(payload)
        if (result?.ok === false) throw new Error()
        if (result?.ok === true) delivered.set(source, signature)
        failures.delete(source)
      } catch { warn(source, '推送') }
    }
  }

  function request() {
    if (disposed || !enabled() && !clear) return
    if (running) { pending = true; return running }
    running = Promise.resolve().then(async () => {
      try {
        do {
          pending = false
          try { await report() } catch { /* 服务缺席或正在卸载，不影响宿主。 */ }
        } while (pending && !disposed)
      } finally { running = null }
    })
    return running
  }

  return {
    request,
    start() {
      boot = setTimeout(request, 20_000)
      timer = setInterval(request, 60_000)
      boot.unref?.(); timer.unref?.()
    },
    changed(key) {
      if (disposed || !enabled() || changes || !keys.has(key)) return
      // 一轮采集会连续发布几十个资源。按小批读取最新快照，避免每行一次全量推送。
      changes = setTimeout(() => { changes = null; void request() }, 250)
      changes.unref?.()
    },
    configure() {
      clear = !enabled()
      return request()
    },
    dispose() {
      disposed = true
      clearTimeout(boot); clearTimeout(changes); clearInterval(timer)
    },
  }
}
