// 把登记表安装到 DSH 公共 ctx.web。服务晚到时先排队，挂载/卸载都走公开 disposer。
import { isWebError } from './web-provider-utils.js'

let bridgedWebErrorClassPromise = null
const wrappedProviders = new WeakMap()

// HarnessError 由宿主 peerDependency 提供；只在真的遇到 WebError 时加载，
// 并缓存导入结果（包括缺失导出或加载失败），避免每次调用重复解析模块。
function loadBridgedWebErrorClass() {
  if (!bridgedWebErrorClassPromise) {
    bridgedWebErrorClassPromise = import('@deepseek-ai/dsh-llm')
      .then(module => {
        const HarnessError = module?.HarnessError
        if (typeof HarnessError !== 'function') return null
        return class WebError extends HarnessError {
          constructor(error) {
            super(error.message, error.code, error.cause === undefined ? {} : { cause: error.cause })
            this.name = 'WebError'
          }
        }
      })
      .catch(() => null)
  }
  return bridgedWebErrorClassPromise
}

async function bridgeWebError(error) {
  const WebError = await loadBridgedWebErrorClass()
  return WebError ? new WebError(error) : null
}

function rethrowWebError(error) {
  if (!isWebError(error)) throw error
  return bridgeWebError(error).then(bridged => {
    throw bridged ?? error
  })
}

function wrapMethod(original, receiver) {
  return function (...args) {
    let result
    try {
      result = original.apply(receiver === undefined ? this : receiver, args)
    } catch (error) {
      return rethrowWebError(error)
    }
    if (result && typeof result.then === 'function') {
      return Promise.resolve(result).catch(rethrowWebError)
    }
    return result
  }
}

function proxyProvider(provider, capability, wrapped) {
  const boundMethods = new Map()
  return new Proxy({}, {
    get(_target, property) {
      if (property === capability) return wrapped
      const value = Reflect.get(provider, property, provider)
      if (typeof value !== 'function' || property === 'constructor') return value
      if (!boundMethods.has(property)) boundMethods.set(property, value.bind(provider))
      return boundMethods.get(property)
    },
    has(_target, property) {
      return Reflect.has(provider, property)
    },
    ownKeys() {
      return Reflect.ownKeys(provider)
    },
    getOwnPropertyDescriptor(_target, property) {
      const descriptor = Reflect.getOwnPropertyDescriptor(provider, property)
      if (!descriptor) return undefined
      if (property === capability) {
        return { configurable: true, enumerable: descriptor.enumerable, writable: false, value: wrapped }
      }
      return { ...descriptor, configurable: true }
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(provider)
    },
  })
}

function wrapProviderMethod(provider, capability) {
  const original = provider[capability]
  const wrapped = wrapMethod(original)
  if (Object.isExtensible(provider)) {
    try {
      provider[capability] = wrapped
      return provider
    } catch {
      // 可扩展对象仍可能声明不可写方法；与冻结对象一样回退到转发代理。
    }
  }
  return proxyProvider(provider, capability, wrapMethod(original, provider))
}

export function createWebProviderInstaller({ shouldRegister } = {}) {
  let service = null
  let disposed = false
  let attachGen = 0
  let revision = 0
  let syncPromise = null
  let syncQueued = false
  const entries = new Map()
  const active = new Map()
  const dynamic = typeof shouldRegister === 'function'

  function wrapProvider(provider, capability) {
    let methods = wrappedProviders.get(provider)
    if (!methods) {
      methods = new Map()
      wrappedProviders.set(provider, methods)
    }
    if (!methods.has(capability)) methods.set(capability, wrapProviderMethod(provider, capability))
    return methods.get(capability)
  }

  function registerEntry(key, entry, currentService) {
    if (!currentService || active.has(key)) return false
    try {
      const provider = wrapProvider(entry.provider, entry.capability)
      const dispose = entry.capability === 'search'
        ? currentService.registerSearchProvider(provider)
        : currentService.registerFetchProvider(provider)
      active.set(key, { entry, dispose })
      revision++
      return true
    } catch {
      // 重复 id / 宿主暂不可用：保留登记项，下一次 sync/attach 再试。
      return false
    }
  }

  function unregisterEntry(key) {
    const existing = active.get(key)
    if (!existing) return false
    active.delete(key)
    try { existing.dispose?.() } catch {}
    revision++
    return true
  }

  function flush() {
    if (!service || disposed) return
    for (const [key, entry] of entries) {
      if (!active.has(key)) registerEntry(key, entry, service)
    }
  }

  async function syncPass() {
    const currentService = service
    const currentGen = attachGen
    if (!currentService || disposed) return
    for (const [key, entry] of [...entries]) {
      if (disposed || service !== currentService || attachGen !== currentGen) return
      let eligible = false
      try {
        eligible = (await shouldRegister(entry)) === true
      } catch {
        eligible = false
      }
      if (disposed || service !== currentService || attachGen !== currentGen) return
      if (entries.get(key) !== entry) continue
      if (eligible) registerEntry(key, entry, currentService)
      else unregisterEntry(key)
    }
    for (const key of [...active.keys()]) {
      if (disposed || service !== currentService || attachGen !== currentGen) return
      if (!entries.has(key)) unregisterEntry(key)
    }
  }

  function sync() {
    if (!dynamic) {
      const before = revision
      flush()
      return Promise.resolve(revision !== before)
    }
    const before = revision
    syncQueued = true
    if (!syncPromise) {
      syncPromise = (async () => {
        try {
          while (syncQueued && !disposed) {
            syncQueued = false
            await syncPass()
          }
        } finally {
          syncPromise = null
        }
      })()
    }
    return syncPromise.then(() => revision !== before)
  }

  return {
    attach(web) {
      if (disposed) return () => {}
      attachGen++
      service = web
      if (dynamic) void sync()
      else flush()
      return () => {
        if (service !== web) return
        attachGen++
        service = null
        for (const key of [...active.keys()]) unregisterEntry(key)
      }
    },
    add(list) {
      if (disposed) return
      for (const entry of Array.isArray(list) ? list : []) {
        entries.set(`${entry.channelId}:${entry.capability}`, entry)
      }
      if (dynamic) void sync()
      else flush()
    },
    sync,
    isRegistered(channelId, capability) {
      return active.has(`${channelId}:${capability}`)
    },
    dispose() {
      disposed = true
      attachGen++
      for (const key of [...active.keys()]) unregisterEntry(key)
      entries.clear()
      service = null
    },
  }
}
