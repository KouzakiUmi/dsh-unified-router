// 扩展功能宿主装配：集中管理渠道网页提供方（ctx.web）、结构化决策工具（decision）
// 与对应的 RPC 处理、快照状态与卸载释放，保持 web-host.js 精简。
import { channelSpec } from './channel-specs.js'
import { safePublicErrorMessage } from './channel-contract.js'
import { listWebProviderEntries, registerWebProviderEntry } from './web-provider-registry.js'
import { createWebProviderInstaller } from './web-provider-installer.js'
import { isWebError, webError } from './web-provider-utils.js'
import { createWorkBuddyWebProvider } from './web-providers/workbuddy.js'
import { API_WEB_PROVIDER_SPECS, createApiWebProviderEntries } from './web-providers/index.js'
import {
  DECISION_PROVIDERS,
  createDecisionRuntime,
  decisionProvider,
  decisionProviderStatus,
  executeDecision,
  isDecisionError,
  registerDecisionTool,
} from './decision-tool.js'

const CREDENTIAL_PROVIDER_IDS = new Set([
  ...API_WEB_PROVIDER_SPECS.map(spec => spec.channelId),
  ...DECISION_PROVIDERS.flatMap(spec => spec.credentialChannels ?? [spec.id]),
])

export function handlesExtensionCredentialProvider(providerId) {
  return typeof providerId === 'string' && CREDENTIAL_PROVIDER_IDS.has(providerId)
}

export function createExtensionsHost({
  ctx,
  host,
  workbuddy,
  automationSettings,
  readCredential,
  testDeps = {},
  onChanged,
  publicResult,
  workbuddyProviderId = 'workbuddy',
}) {
  const isWebEnabled = (provider, capability) => capability === 'search'
    ? automationSettings.isWebSearchEnabled(provider)
    : automationSettings.isWebFetchEnabled(provider)

  const isEntrySelectable = async entry => {
    if (!isWebEnabled(entry.channelId, entry.capability)) return false
    if (typeof entry.provider?.ready === 'function') {
      try { return (await entry.provider.ready()) === true } catch { return false }
    }
    return entry.provider?.available?.() !== false
  }

  const webProviders = createWebProviderInstaller({ shouldRegister: isEntrySelectable })
  let webProvidersFiber = null
  if (typeof ctx.inject === 'function') {
    try {
      // Cordis 的 inject 回调收到的是子作用域上下文（服务挂在 `scope.web`），不是服务本身；
      // 测试桩可能直接传服务，两种形态都接受。真实宿主里必须取 `scope.web`，否则提供方永远注册不上。
      webProvidersFiber = ctx.inject(['web'], scope => webProviders.attach(
        scope && typeof scope === 'object' && 'web' in scope ? scope.web : scope))
    } catch { /* 精简宿主没有网页服务 */ }
  }

  const releases = []
  const registerEntries = entries => {
    for (const entry of entries) releases.push(registerWebProviderEntry(entry))
    webProviders.add(entries)
  }

  const ownEntryById = providerId => listWebProviderEntries().find(entry => entry.provider?.id === providerId)

  const workbuddyWebProvider = createWorkBuddyWebProvider({
    isEnabled: (provider, capability) => capability === 'search' && isWebEnabled(provider, capability),
    hasReadyAccount: () => workbuddy.hasReadyWebAccount(),
    search: (query, maxResults, signal) => workbuddy.searchWeb(query, maxResults, signal,
      () => isWebEnabled(workbuddyProviderId, 'search')),
  })
  registerEntries([{ channelId: workbuddyProviderId, capability: 'search', provider: workbuddyWebProvider }])
  registerEntries(createApiWebProviderEntries({
    resolveKey: readCredential,
    isEnabled: isWebEnabled,
    ...(testDeps.webFetchImpl ? { fetchImpl: testDeps.webFetchImpl } : {}),
  }))

  const mountedWebProviders = () => listWebProviderEntries().flatMap(entry => {
    if (channelSpec(entry.channelId)?.capabilities?.web?.[entry.capability] !== true) return []
    return [{
      provider: entry.channelId,
      capability: entry.capability,
      id: entry.provider.id,
      title: typeof entry.provider.title === 'string' ? entry.provider.title
        : entry.provider.title?.zh ?? entry.provider.title?.en ?? entry.provider.id,
      registered: webProviders.isRegistered(entry.channelId, entry.capability),
    }]
  })

  const filterOptionRows = (rows, capability, predicate) => (Array.isArray(rows) ? rows : []).filter(row => {
    const entry = listWebProviderEntries().find(item => item.capability === capability && item.provider?.id === row?.id)
    return entry ? predicate(entry) : true
  })

  const restoreWebProviderOptions = options => ({
    search: filterOptionRows(options?.search, 'search', entry => isWebEnabled(entry.channelId, 'search')),
    fetch: filterOptionRows(options?.fetch, 'fetch', entry => isWebEnabled(entry.channelId, 'fetch')),
  })

  const webProviderOptions = async () => {
    await webProviders.sync()
    const web = host.get?.('web')
    if (!web || typeof web.listProviders !== 'function') {
      return { webProviderOptions: { search: [], fetch: [] }, webSelection: { search: '', fetch: '' } }
    }
    const options = await web.listProviders()
    return {
      webProviderOptions: {
        search: filterOptionRows(options?.search, 'search', entry => webProviders.isRegistered(entry.channelId, 'search')),
        fetch: filterOptionRows(options?.fetch, 'fetch', entry => webProviders.isRegistered(entry.channelId, 'fetch')),
      },
      webSelection: {
        search: web.config?.searchProvider?.get?.() ?? '',
        fetch: web.config?.fetchProvider?.get?.() ?? '',
      },
    }
  }

  // ---- SystemOne 结构化决策工具 -----------------------------------------
  // 一个全局工具复用三渠道现有 Key；渠道许可来自 automation.json，模型覆盖按渠道保存。
  const decisionModelFor = id => automationSettings.decisionModelFor(id) ?? decisionProvider(id)?.defaultModel ?? ''
  const decisionEnabled = id => channelSpec(id)?.capabilities?.decision === true && automationSettings.isDecisionEnabled(id)
  const decisionRuntime = createDecisionRuntime({
    readCredential,
    isEnabled: decisionEnabled,
    modelFor: decisionModelFor,
    fetchImpl: testDeps.decisionFetchImpl ?? globalThis.fetch,
  })
  const mountedDecisionProviders = () => decisionProviderStatus(decisionRuntime)
  // 冷启动恢复磁盘快照时同步对齐实时开关与模型选择，不做异步凭据 I/O。
  const restoreDecisionProviders = rows => {
    const saved = new Map((Array.isArray(rows) ? rows : [])
      .filter(row => row && typeof row.provider === 'string')
      .map(row => [row.provider, row]))
    return DECISION_PROVIDERS.map(spec => {
      const enabled = decisionEnabled(spec.id)
      const hasKey = saved.get(spec.id)?.hasKey === true
      const model = decisionModelFor(spec.id)
      return {
        provider: spec.id,
        title: spec.title,
        models: [...spec.models],
        model: spec.models.includes(model) ? model : spec.defaultModel,
        enabled,
        hasKey,
        available: enabled && hasKey,
      }
    })
  }

  let decisionToolsFiber = null
  if (typeof ctx.inject === 'function') {
    try {
      decisionToolsFiber = ctx.inject(['tools'], toolCtx => {
        let disposed = false
        let release = null
        void (async () => {
          try {
            const toolsModule = await (testDeps.loadToolsRuntime?.() ?? import('@deepseek-ai/dsh-tools'))
            const tools = toolCtx?.tools ?? toolCtx
            if (disposed || typeof tools?.register !== 'function') return
            release = registerDecisionTool({ tools, defineTool: toolsModule.defineTool, ...decisionRuntime })
          } catch { /* 精简宿主没有工具服务时保持其它功能可用。 */ }
        })()
        return () => { disposed = true; release?.(); release = null }
      })
    } catch { /* 精简宿主直接跳过。 */ }
  }

  async function handleRpc(method, payload, signal) {
    if (method === 'extensions.test') {
      const provider = typeof payload.provider === 'string' ? payload.provider : ''
      const capability = payload.capability === 'fetch' ? 'fetch' : 'search'
      const entry = listWebProviderEntries().find(row => row.channelId === provider && row.capability === capability)
      if (!entry) throw new Error('该渠道网页提供方未注册。')
      if (!isWebEnabled(provider, capability)) throw new Error('该渠道网页能力未开启。')
      try {
        if (capability === 'search') {
          const query = typeof payload.query === 'string' ? payload.query.trim() : ''
          if (!query) throw webError('搜索词不能为空。', 'WEB_INVALID_INPUT')
          const result = await entry.provider.search({ query, maxResults: payload.maxResults }, signal)
          return publicResult(method, { provider, capability, ok: true, count: result.sources.length })
        }
        const url = typeof payload.url === 'string' ? payload.url.trim() : ''
        if (!url) throw webError('网页地址不能为空。', 'WEB_INVALID_INPUT')
        const result = await entry.provider.fetch({ url }, signal)
        return publicResult(method, { provider, capability, ok: true, count: result.body.content.length })
      } catch (error) {
        if (signal?.aborted) throw error
        const message = isWebError(error) && error.message
          ? error.message.slice(0, 200)
          : safePublicErrorMessage(error?.message, '网页能力测试失败。')
        return publicResult(method, { provider, capability, ok: false, message })
      }
    }
    if (method === 'extensions.testDecision') {
      const provider = typeof payload.provider === 'string' ? payload.provider : ''
      if (!decisionProvider(provider)) throw new Error('不支持的决策渠道。')
      try {
        const value = await executeDecision({ provider, state: payload.state, questions: payload.questions }, { ...decisionRuntime, signal })
        return publicResult(method, { ...value, ok: true })
      } catch (error) {
        if (signal?.aborted) throw error
        const message = isDecisionError(error) && error.message
          ? error.message.slice(0, 200)
          : '结构化决策测试失败。'
        return publicResult(method, { provider, ok: false, message })
      }
    }
    if (method === 'extensions.setWebProvider') {
      const capability = payload.capability === 'fetch' ? 'fetch' : 'search'
      const providerId = typeof payload.providerId === 'string' ? payload.providerId : ''
      const web = host.get?.('web')
      const settings = host.get?.('settings')
      if (!web || typeof web.listProviders !== 'function' || !settings || typeof settings.mutate !== 'function') {
        throw new Error('宿主网页设置服务不可用。')
      }
      if (providerId) {
        await webProviders.sync()
        const own = ownEntryById(providerId)
        if (own && (own.capability !== capability || !webProviders.isRegistered(own.channelId, own.capability))) {
          throw new Error('该渠道网页能力未开启或未配置有效凭据，无法选择。')
        }
        const list = await web.listProviders()
        if (!(list?.[capability] ?? []).some(row => row.id === providerId)) throw new Error('网页提供方未加载。')
      }
      const field = capability === 'search' ? 'searchProvider' : 'fetchProvider'
      await settings.mutate('web', [providerId ? { op: 'set', path: [field], value: providerId } : { op: 'unset', path: [field] }])
      await onChanged?.()
      // dsh-tool-web 只在提供方注册/凭据/路由变化时重算工具可用性，不监听网页配置本身；
      // 切到可用提供方后需要唤醒一次，老会话里被隐藏的 web_search / web_fetch 才会出现。
      try { ctx.emit?.('web/providers-changed') } catch {}
      return publicResult(method, { provider: providerId, capability, ok: true })
    }
    return undefined
  }

  return {
    mountedWebProviders,
    mountedDecisionProviders,
    restoreDecisionProviders,
    restoreWebProviderOptions,
    syncWebProviders: () => webProviders.sync(),
    webProviderOptions,
    handlesCredentialProvider: handlesExtensionCredentialProvider,
    packWebOptions() {
      return {
        isEnabled: isWebEnabled,
        registerProviders: registerEntries,
        ...(testDeps.webFetchImpl ? { fetchImpl: testDeps.webFetchImpl } : {}),
      }
    },
    handleRpc,
    async dispose() {
      webProviders.dispose()
      for (const release of releases.splice(0)) try { release?.() } catch {}
      await webProvidersFiber?.dispose?.()
      await decisionToolsFiber?.dispose?.()
    },
  }
}
