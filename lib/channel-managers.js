// 渠道管理器懒加载、路由器装配与一次性开关迁移。
import { dirname, join } from 'node:path'
import { loadApikeyProvider } from './apikey-providers/load.js'
import { createManagedChannelManager } from './managed-channel.js'
import { loadManagedProvider } from './managed-providers/load.js'
import { migrateProviderSwitches } from './provider-switch-migration.js'
import { APIKEY_PROVIDER_IDS, MANAGED_PROVIDER_IDS } from './rpc.js'
import { channelSpec } from './channel-specs.js'
import { settingsResourceKey } from './settings-providers.js'

export function resolveSpecOverride(providers) {
  if (typeof providers === 'function') return providers
  if (providers && typeof providers === 'object') {
    return id => typeof providers.apikeyProvider === 'function' ? providers.apikeyProvider(id) : (providers.APIKEY_PROVIDERS ?? providers)[id]
  }
  return () => undefined
}

function createLazyManager({ loadSpec, createManager, buildFacade }) {
  let manager = null
  let loading = null
  let disposed = false
  const load = () => {
    if (manager) return Promise.resolve(manager)
    if (disposed) throw new Error('请求已结束')
    if (loading) return loading
    loading = (async () => {
      const spec = await loadSpec()
      if (!spec) throw new Error('不支持此渠道')
      if (disposed) throw new Error('请求已结束')
      const created = await createManager(spec)
      if (disposed) { created?.dispose?.(); throw new Error('请求已结束') }
      manager = created
      return created
    })().catch(error => { loading = null; throw error })
    return loading
  }
  const invalidate = async () => {
    const loaded = loading ? await loading.catch(() => null) : manager
    await loaded?.invalidate?.()
  }
  const dispose = () => {
    if (disposed) return
    disposed = true
    // 未完成的工厂由 load() 在交接时释放；这里仅拥有已交接的实例。
    manager?.dispose?.()
    manager = null
  }
  return buildFacade({ load, getManager: () => manager, invalidate, dispose })
}

export function createApiKeyChannelRouter({
  host,
  snapshotFile,
  testDeps,
  defaultMaxOutputFor,
  snapshotsRef,
  mediaStateDir,
  getMediaRuntime,
  registerMediaProvider,
  relays,
}) {
  const injectedSpecs = resolveSpecOverride(testDeps.apiKeyProviders)
  const createLazyApiKeyManager = id => createLazyManager({
    loadSpec: async () => injectedSpecs(id) ?? await loadApikeyProvider(id).catch(() => undefined),
    async createManager(spec) {
      const factory = testDeps.createApiKeyManager ?? await import('./apikey-channel.js').then(m => m.createApiKeyManager, () => undefined)
      if (typeof factory !== 'function') throw new Error('API Key 渠道模块未就绪')
      const media = getMediaRuntime()
      return factory(host, spec, {
        relays,
        stateFile: join(dirname(snapshotFile), `${id}-state.json`),
        catalogFile: join(dirname(snapshotFile), `${id}-catalog.json`),
        modelSettingsFile: join(dirname(snapshotFile), `${id}-models.json`),
        mediaCatalogFile: join(dirname(snapshotFile), `${id}-media-catalog.json`),
        defaultMaxOutput: defaultMaxOutputFor,
        onRateLimit: hit => snapshotsRef.get()?.changed(settingsResourceKey('apikey.snapshot', id), previous => ({ ...previous, rateLimit: hit })),
        registerMediaProvider: entry => registerMediaProvider(entry),
        isMediaEnabled: modality => media.mediaEnabled(id, modality),
        createMediaBinding: input => media.mediaBindings.create(input),
        mediaBindingsDir: mediaStateDir,
        onMediaChanged: () => { media.mediaProvidersChanged(); void media.mediaSpeech.refresh().catch(() => {}) },
      })
    },
    buildFacade: ({ load, invalidate, dispose }) => ({
      call: (method, payload, signal) => load().then(loaded => loaded.call(method, payload, signal)),
      collectSnapshot: signal => load().then(loaded => loaded.collectSnapshot(signal)).then(snapshot => ({ ...snapshot, provider: id })),
      invalidate,
      dispose,
    }),
  })
  const apikeyManagers = new Map(APIKEY_PROVIDER_IDS.map(id => [id, createLazyApiKeyManager(id)]))
  const apikeyRouter = {
    get(provider) {
      return apikeyManagers.get(provider) ?? { call: () => { throw new Error('不支持此渠道') } }
    },
    async invalidate() { await Promise.all([...apikeyManagers.values()].map(entry => entry.invalidate())) },
    dispose() { for (const entry of apikeyManagers.values()) entry.dispose() },
  }
  const apikeyManagerShim = {
    call: (method, payload, signal) => method === 'apikey.snapshot' && payload?.localOnly !== true
      ? apikeyRouter.get(payload?.provider).collectSnapshot(signal)
      : apikeyRouter.get(payload?.provider).call(method, payload, signal),
  }
  return { apikeyManagers, apikeyRouter, apikeyManagerShim }
}

export function createManagedChannelRouter({
  host,
  snapshotFile,
  testDeps,
  relays,
  quotaAccountOrder,
  defaultMaxOutputFor,
  quotaCalls,
  lowBalanceAccount,
  isActive,
  checkinRef,
  snapshotsRef,
  checkinKey,
  getAutomationSettings,
}) {
  const injectedManagedSpecs = resolveSpecOverride(testDeps.managedProviders)
  const managedIds = Array.isArray(testDeps.managedProviderIds)
    ? MANAGED_PROVIDER_IDS.filter(id => testDeps.managedProviderIds.includes(id)) : MANAGED_PROVIDER_IDS
  const createLazyManagedManager = id => {
    let cachedSpec = injectedManagedSpecs(id)
    const checkinSupported = method => cachedSpec ? typeof cachedSpec[method] === 'function' : channelSpec(id)?.claim === true
    return createLazyManager({
      loadSpec: async () => {
        const spec = cachedSpec ?? await loadManagedProvider(id)
        if (spec) cachedSpec = spec
        return spec
      },
      createManager(spec) {
        const factory = testDeps.createManagedManager ?? createManagedChannelManager
        return factory(host, spec, {
          relays,
          stateFile: join(dirname(snapshotFile), `${id}-state.json`),
          catalogFile: join(dirname(snapshotFile), `${id}-catalog.json`),
          modelSettingsFile: join(dirname(snapshotFile), `${id}-models.json`),
          quotaAccountOrder,
          defaultMaxOutput: defaultMaxOutputFor,
          noteQuotaAccount: quotaCalls.note,
          lowBalanceAccount,
          async onCheckinReceipt(accountId, receipt) {
            const checkin = checkinRef.get()
            const snapshots = snapshotsRef.get()
            if (!isActive() || !await checkin?.observeReceipt(id, accountId, receipt)) return
            await snapshots?.changed(checkinKey)
            await snapshots?.refresh([checkinKey])
          },
          avoidRestrictedRoute: managedId => getAutomationSettings()?.isAvoidRestrictedRoutesEnabled(managedId),
        })
      },
      buildFacade: ({ load, getManager, invalidate, dispose }) => ({
        id,
        get supportsCheckin() { return checkinSupported('checkin') },
        get supportsCheckinStatus() { return checkinSupported('checkinStatus') },
        get checkinResetHour() { return cachedSpec?.checkinResetHour ?? 0 },
        get checkinRequiresBusinessDate() { return cachedSpec?.checkinRequiresBusinessDate === true },
        get supportsClaimRewards() { return typeof cachedSpec?.claimRewards === 'function' },
        get supportsRewardStatus() { return typeof cachedSpec?.rewardStatus === 'function' },
        get supportsCompleteTasks() { return typeof cachedSpec?.completeTasks === 'function' },
        get taskResetHour() { return cachedSpec?.taskResetHour ?? 0 },
        get taskDoneScope() { return cachedSpec?.taskDoneScope },
        call: (method, payload, signal) => load().then(loaded => loaded.call(method, payload, signal)),
        collectSnapshot: signal => load().then(loaded => loaded.collectSnapshot(signal)),
        listAccounts: signal => load().then(loaded => loaded.listAccounts(signal)),
        getLoginState: session => getManager()?.getLoginState?.(session) ?? {},
        invalidate,
        dispose,
      }),
    })
  }
  const managedManagers = new Map(managedIds.map(id => [id, createLazyManagedManager(id)]))
  const managedRouter = {
    get(provider) {
      return managedManagers.get(provider) ?? { call: () => { throw new Error('不支持此渠道') } }
    },
    async invalidate(provider) {
      if (provider) await managedManagers.get(provider)?.invalidate?.()
      else await Promise.all([...managedManagers.values()].map(entry => entry.invalidate()))
    },
    dispose() { for (const entry of managedManagers.values()) entry.dispose() },
  }
  const managedManagerShim = {
    call: (method, payload, signal) => method === 'managed.snapshot' && payload?.localOnly !== true
      ? managedRouter.get(payload?.provider).collectSnapshot(signal)
      : managedRouter.get(payload?.provider).call(method, payload, signal),
  }
  return { managedIds, managedManagers, managedRouter, managedManagerShim }
}

export function runProviderSwitchMigration({ snapshotFile, testDeps, managedIds, managedManagers, workbuddy, logger }) {
  if (testDeps.providerSwitchMigration === false) return
  void migrateProviderSwitches({
    markerFile: join(dirname(snapshotFile), 'provider-switch-migration.json'),
    candidates: [
      ...managedIds.filter(id => {
        const caps = channelSpec(id)?.capabilities
        // 此前仅为签到绑定的账号不等于用户同意将对话交给它推理或消费积分。
        return caps?.models !== false && !caps?.requireExplicitModelEnable
      }).map(id => ({
        id,
        stateFile: join(dirname(snapshotFile), `${id}-state.json`),
        hasAccounts: async () => {
          const entry = managedManagers.get(id)
          if (typeof entry?.listAccounts !== 'function') return false
          const rows = await entry.listAccounts()
          return Array.isArray(rows) && rows.length > 0
        },
        enable: () => managedManagers.get(id).call('managed.setEnabled', { provider: id, enabled: true }),
      })),
      {
        id: 'workbuddy',
        stateFile: join(dirname(snapshotFile), 'workbuddy-state.json'),
        hasAccounts: async () => {
          if (typeof workbuddy.listCheckinAccounts !== 'function') return false
          const rows = await workbuddy.listCheckinAccounts(undefined, { strict: true })
          return Array.isArray(rows) && rows.length > 0
        },
        enable: () => workbuddy.call('workbuddy.setEnabled', { provider: 'workbuddy', enabled: true }),
      },
    ],
    log: message => logger?.warn?.(message),
  }).catch(() => {})
}
