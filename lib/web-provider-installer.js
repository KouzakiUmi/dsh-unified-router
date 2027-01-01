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

export function createWebProviderInstaller() {
  let service = null
  let disposed = false
  const pending = new Map()
  const active = new Map()

  function wrapProvider(provider, capability) {
    let methods = wrappedProviders.get(provider)
    if (!methods) {
      methods = new Map()
      wrappedProviders.set(provider, methods)
    }
    if (!methods.has(capability)) methods.set(capability, wrapProviderMethod(provider, capability))
    return methods.get(capability)
  }

  function flush() {
    if (!service || disposed) return
    for (const [key, entry] of pending) {
      if (active.has(key)) continue
      try {
        const provider = wrapProvider(entry.provider, entry.capability)
        const dispose = entry.capability === 'search'
          ? service.registerSearchProvider(provider)
          : service.registerFetchProvider(provider)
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
