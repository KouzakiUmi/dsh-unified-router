// 把登记表安装到 DSH 公共 ctx.web。服务晚到时先排队，挂载/卸载都走公开 disposer。
export function createWebProviderInstaller() {
  let service = null
  let disposed = false
  const pending = new Map()
  const active = new Map()

  function flush() {
    if (!service || disposed) return
    for (const [key, entry] of pending) {
      if (active.has(key)) continue
      try {
        const dispose = entry.capability === 'search'
          ? service.registerSearchProvider(entry.provider)
          : service.registerFetchProvider(entry.provider)
        active.set(key, { entry, dispose })
        pending.delete(key)
      } catch {
        // 重复 id / 宿主暂不可用：保留待登记项，下一次 add/attach 再试。
      }
    }
  }

  return {
    attach(web) {
      if (disposed) return () => {}
      service = web
      flush()
      return () => {
        if (service !== web) return
        service = null
        for (const { entry, dispose } of active.values()) {
          try { dispose?.() } catch {}
          pending.set(`${entry.channelId}:${entry.capability}`, entry)
        }
        active.clear()
      }
    },
    add(entries) {
      if (disposed) return
      for (const entry of Array.isArray(entries) ? entries : []) {
        pending.set(`${entry.channelId}:${entry.capability}`, entry)
      }
      flush()
    },
    isRegistered(channelId, capability) {
      return active.has(`${channelId}:${capability}`)
    },
    dispose() {
      disposed = true
      for (const { dispose } of active.values()) try { dispose?.() } catch {}
      active.clear()
      pending.clear()
      service = null
    },
  }
}
