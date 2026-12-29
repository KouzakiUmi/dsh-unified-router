// Unified Router 自己的网页提供方注册表。渠道适配器只登记数据与 provider 对象；
// 共享层不按渠道名分支，也不接触凭据。
const entries = new Map()

export function registerWebProviderEntry(entry) {
  const provider = entry?.channelId
  const capability = entry?.capability
  const instance = entry?.provider
  if (typeof provider !== 'string' || !provider || !['search', 'fetch'].includes(capability)
    || !instance || typeof instance.id !== 'string' || typeof instance.available !== 'function'
    || typeof instance[capability] !== 'function') {
    throw new Error('网页提供方登记无效')
  }
  const key = `${provider}:${capability}`
  entries.set(key, { channelId: provider, capability, provider: instance })
  return () => { if (entries.get(key)?.provider === instance) entries.delete(key) }
}

export function listWebProviderEntries() {
  return [...entries.values()]
}

export function clearWebProviderEntries() {
  entries.clear()
}
