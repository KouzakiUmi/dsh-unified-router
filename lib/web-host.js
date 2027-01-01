// Unified Router 宿主组合根：装配各渠道管理器、媒体运行时、自动化/签到/额度与 HTTP RPC 入口。
import { dirname, join } from 'node:path'
import { guardedRpc, sharedTransport, PROVIDERS, PLAN_METHODS, WORKBUDDY_METHODS, WORKBUDDY_PROVIDER_ID, APIKEY_METHODS, MANAGED_METHODS, AUTOMATION_METHODS, ALL_PROVIDER_IDS } from './rpc.js'
import { createSenseNovaManager } from './sensenova.js'
import { createWorkBuddyManager } from './workbuddy.js'
import { createAutomationSettings } from './automation-settings.js'
import { createQuotaAccountOrder, quotaPriorityProviders } from './quota-priority.js'
import { createBalanceRouting } from './low-balance.js'
import { createQuotaCallAccounts } from './quota-call-account.js'
import { createAutoTasks } from './auto-tasks.js'
import { installCotLoopGuard } from './cot-loop-guard/index.js'
import { createSettingsSnapshots } from './settings-snapshots.js'
import { RETIRED_CHANNEL_IDS, catalogsChangedBy, channelSpec, familyOwnerOf, providersWithCapability, settingsChannelForRoute } from './channel-specs.js'
import { pruneRetiredChannels } from './retired-channels.js'
import { createDailyCheckin } from './daily-checkin.js'
import { createQuotaReporter } from './quota-reporter.js'
import { quotaSnapshotKey } from './quota-channel-state.js'
import { publicAutomationStatus, publicCheckinStatus, settingsCheckinAdapters, settingsTaskAdapters, settingsResources, settingsResourceKey, settingsSnapshotFile, updateSettingsSnapshots } from './settings-providers.js'
import { registerGoQuota } from './go-quota.js'
import { createRelayManager } from './relay-manager.js'
import { startRaccoonRelayLogin } from './raccoon-relay-login.js'
import { registerMediaProvider } from './media-registry.js'
import { registerImageProvider } from './image-registry.js'
import { createExtensionsHost } from './extensions-host.js'
import { publicResult } from './public-projection.js'
import { createApiKeyChannelRouter, createManagedChannelRouter, runProviderSwitchMigration } from './channel-managers.js'
import { createMediaRuntime, installImageToolsFibers } from './media-host.js'
import { registerRouterHttpRoute } from './rpc-http.js'

export const name = 'dsh-unified-router'
export { publicResult }

export function apply(ctx, config = {}, testDeps = {}) {
  let rereadGoQuota = null
  registerGoQuota(ctx, { snapshotFile: testDeps.snapshotFile, onPublisherReady: read => { rereadGoQuota = read } })
  installImageToolsFibers(ctx, testDeps)
  ctx.inject(['connection', 'credentials', 'llm'], host => {
    let channelRpc = null
    const relays = createRelayManager()
    let loginScope
    let active = true
    let markReady = () => {}
    const ready = new Promise(resolve => { markReady = resolve })
    const BACKEND_READY_TIMEOUT_MS = 15_000
    const plan = createSenseNovaManager(host, config.sensenova ?? {}, testDeps.sensenova)
    const snapshotFile = testDeps.snapshotFile ?? settingsSnapshotFile(host)
    const quotaCallProviders = new Set([
      'workbuddy', ...ALL_PROVIDER_IDS.filter(id => channelSpec(id)?.kind === 'managed'),
      ...(config.backend === 'standalone' ? PROVIDERS.map(row => row.id) : []),
    ])
    const quotaCalls = createQuotaCallAccounts(quotaCallProviders)
    const defaultMaxOutputFor = id => automationSettings.defaultMaxOutputFor(id)
    const offQuotaStream = host.on?.('llm/stream', (options, next) => {
      const provider = settingsChannelForRoute(options?.provider)
      return provider ? quotaCalls.track({ ...options, provider }, next) : next()
    }, { global: true })
    host.effect(() => () => { offQuotaStream?.(); quotaCalls.clear() })
    let mediaRuntime = null
    let snapshots = null
    let checkin = null
    const snapshotsRef = { get: () => snapshots }
    const checkinRef = { get: () => checkin }
    const workbuddy = createWorkBuddyManager(host, { ...config.workbuddy,
      stateFile: join(dirname(snapshotFile), 'workbuddy-state.json'),
      modelSettingsFile: join(dirname(snapshotFile), 'workbuddy-models.json'),
      catalogFile: join(dirname(snapshotFile), 'workbuddy-catalog.json'),
      defaultMaxOutput: defaultMaxOutputFor,
    }, {
      noteQuotaAccount: quotaCalls.note, quotaAccountOrder: (...args) => quotaAccountOrder(...args),
      registerMediaProvider: entry => registerMediaProvider(entry),
      registerImageProvider: entry => registerImageProvider(entry),
      isMediaEnabled: modality => modality === 'video' && mediaRuntime?.mediaEnabled(WORKBUDDY_PROVIDER_ID, 'video') === true,
      onMediaChanged: () => mediaRuntime?.mediaProvidersChanged(),
    })
    const readCredential = async ref => {
      const service = host.get?.('credentials')
      if (!service || typeof service.resolve !== 'function') return null
      try {
        const raw = (await service.resolve(ref))?.value
        return typeof raw === 'string' && raw.trim() ? raw.trim() : null
      } catch { return null }
    }
    const quotaProviders = quotaPriorityProviders(config.backend === 'standalone')
    const order = createQuotaAccountOrder({
      read: key => snapshots?.peek(key),
      mode: provider => {
        const current = automationSettings.routingMode()
        if (current === 'sticky') return quotaCallProviders.has(provider) ? 'sticky' : 'manual'
        return quotaProviders.includes(provider) ? current : 'manual'
      },
      lastAccount: (provider, modelId) => quotaCalls.lastFor(provider, modelId),
    })
    const { quotaAccountOrder, lowBalanceAccount, hasSufficientBalance, readBalance } = createBalanceRouting({
      order, read: key => snapshots?.peek(key), enabled: () => automationSettings.isLowBalanceRotationEnabled(),
    })
    const unifiedModelProviders = config.backend === 'standalone' ? providersWithCapability('unifiedModels') : []
    const mediaStateDir = dirname(snapshotFile)
    const { apikeyRouter, apikeyManagerShim } = createApiKeyChannelRouter({
      host, snapshotFile, testDeps, defaultMaxOutputFor, snapshotsRef, mediaStateDir,
      getMediaRuntime: () => mediaRuntime, registerMediaProvider, relays,
    })
    const checkinKey = settingsResourceKey('checkin.status', 'daily')
    const automationKey = settingsResourceKey('automation.status', 'automation')
    const { managedIds, managedManagers, managedRouter, managedManagerShim } = createManagedChannelRouter({
      host, snapshotFile, testDeps, relays, quotaAccountOrder, defaultMaxOutputFor,
      quotaCalls, lowBalanceAccount, isActive: () => active, checkinRef, snapshotsRef, checkinKey,
      getAutomationSettings: () => automationSettings,
    })
    runProviderSwitchMigration({ snapshotFile, testDeps, managedIds, managedManagers, workbuddy, logger: host.logger })
    let automationService = null
    const automationShim = {
      call: (method, payload, signal) => {
        if (!automationService) throw new Error('自动化服务未就绪')
        return automationService.call(method, payload, signal)
      },
    }
    const managers = new Map([
      ...[...PLAN_METHODS].map(method => [method, plan]),
      ...[...WORKBUDDY_METHODS].map(method => [method, workbuddy]),
      ...[...APIKEY_METHODS].map(method => [method, apikeyManagerShim]),
      ...[...MANAGED_METHODS].map(method => [method, managedManagerShim]),
      ...[...AUTOMATION_METHODS].map(method => [method, automationShim]),
    ])
    const dispatch = async (method, payload, signal) => {
      const manager = managers.get(method)
      let result
      if (manager) result = { ok: true, value: await manager.call(method, payload, signal) }
      else {
        if (!channelRpc) {
          let timeout
          try {
            await Promise.race([ready, new Promise(resolve => { timeout = setTimeout(resolve, BACKEND_READY_TIMEOUT_MS); timeout.unref?.() })])
          } finally { clearTimeout(timeout) }
        }
        signal?.throwIfAborted()
        if (!channelRpc) throw new Error('渠道后端未就绪')
        result = await channelRpc(method, payload, signal)
      }
      const removed = method === 'account.delete' ||
        ((method === 'managed.logout' || method === 'workbuddy.logout') && result?.value?.signedIn === false)
      if (removed && result?.ok === true && typeof payload.accountId === 'string' && payload.accountId) {
        await Promise.all([checkin.forgetAccount(payload.provider, payload.accountId), autoTasks.forgetAccount(payload.provider, payload.accountId)])
        await Promise.all([snapshots.changed(checkinKey), snapshots.changed(automationKey)])
        await snapshots.refresh([checkinKey, automationKey])
        if (await snapshots.flushed()) await rereadGoQuota?.()
      }
      return result
    }
    const rpc = guardedRpc(dispatch)
    const automationSettings = createAutomationSettings({
      file: testDeps.automationFile ?? join(dirname(snapshotFile), 'automation.json'),
      defaults: {
        autoCheckin: config.autoCheckin !== false,
        autoClaimRewards: config.autoClaimRewards !== false,
        autoCompleteTasks: config.autoCompleteTasks === true,
        cotLoopGuard: config.cotLoopGuard?.enabled !== false,
        cotLoopGuardOptions: config.cotLoopGuard,
        lowBalanceRotation: config.lowBalanceRotation !== false,
        quotaIngest: config.quotaIngest === true,
        imageGeneration: config.imageGeneration === true,
      },
      allowedProviders: () => [...ALL_PROVIDER_IDS, ...managedIds],
      familyOwner: familyOwnerOf,
      onChange: async next => {
        await extensions.syncWebProviders()
        const web = await extensions.webProviderOptions()
        const decisionProviders = await extensions.mountedDecisionProviders()
        await snapshots.changed(automationKey, previous => ({
          ...previous, config: next, quotaProviders, unifiedModelProviders,
          mediaProviders: mediaRuntime.mountedMediaProviders(),
          webProviders: extensions.mountedWebProviders(), decisionProviders,
          ...web,
        }), { create: true })
      },
    })
    ctx.__unifiedRouterImageSettingsRef?.set?.(automationSettings)
    mediaRuntime = createMediaRuntime({
      ctx, host, config, snapshotFile, testDeps, automationSettings,
      snapshotsRef, automationKey, isActive: () => active,
    })
    const extensions = createExtensionsHost({
      ctx, host, workbuddy, automationSettings, readCredential, testDeps,
      onChanged: () => snapshots?.refreshFresh([automationKey], { restart: true }),
      publicResult, workbuddyProviderId: WORKBUDDY_PROVIDER_ID,
    })
    const cotLoopGuard = installCotLoopGuard(host, {
      watch: () => automationSettings.cotLoopGuardOptions(),
      maxResumes: () => automationSettings.cotLoopGuardOptions().maxResumes,
      emitEvents: () => automationSettings.cotLoopGuardOptions().emitEvents === true,
      isEnabled: provider => automationSettings.isCotLoopGuardEnabled(settingsChannelForRoute(provider)),
      createMessage: testDeps.createUserMessage,
    })
    const checkinAdapters = settingsCheckinAdapters({ standalone: config.backend === 'standalone', rpc, workbuddy, managed: managedManagers })
    const refreshCheckinBalance = async provider => {
      const spec = channelSpec(provider)
      if (spec) await snapshots.refreshFresh([quotaSnapshotKey(spec)], { restart: true })
    }
    checkin = createDailyCheckin({
      dir: join(dirname(snapshotFile), 'daily-checkin'),
      adapters: checkinAdapters,
      isEnabled: provider => automationSettings.isAutoCheckinEnabled(provider),
      logger: host.logger,
      readBalance,
      refreshBalance: refreshCheckinBalance,
      async onChange(provider, outcome) {
        await snapshots.changed(checkinKey)
        if (outcome.kind === 'claimed') {
          const writeMethod = checkinAdapters.get(provider)?.writeMethod ?? 'credits.claimAll'
          await updateSettingsSnapshots(snapshots, writeMethod, { provider }, null)
        }
      },
    })
    const autoTasks = createAutoTasks({
      dir: join(dirname(snapshotFile), 'auto-tasks'),
      adapters: settingsTaskAdapters({ standalone: config.backend === 'standalone', rpc, managed: managedManagers }),
      isEnabled: (provider, mode) => mode === 'completeTasks'
        ? automationSettings.isAutoCompleteTasksEnabled(provider)
        : automationSettings.isAutoClaimRewardsEnabled(provider),
      logger: host.logger,
      readBalance,
      async onChange(provider, mode, outcome) {
        await snapshots.changed(automationKey)
        if (outcome.kind === 'claimed' || outcome.kind === 'completed') {
          const writeMethod = managedManagers.has(provider)
            ? (mode === 'completeTasks' ? 'managed.completeTasks' : 'managed.claimRewards')
            : 'onboarding.claim'
          await updateSettingsSnapshots(snapshots, writeMethod, { provider }, null)
        }
      },
    })
    const buildAutomationStatus = async () => {
      const tasks = await autoTasks.status()
      await extensions.syncWebProviders()
      const web = await extensions.webProviderOptions()
      return {
        config: automationSettings.snapshot(),
        tasks: tasks.providers,
        quotaProviders,
        unifiedModelProviders,
        mediaProviders: mediaRuntime.mountedMediaProviders(),
        webProviders: extensions.mountedWebProviders(),
        decisionProviders: await extensions.mountedDecisionProviders(),
        ...web,
      }
    }
    automationService = {
      async call(method, payload, signal) {
        if (method === 'automation.status') return buildAutomationStatus()
        if (method === 'automation.setConfig') {
          await automationSettings.update(payload)
          if (payload?.webSearch !== undefined || payload?.webFetch !== undefined) {
            await extensions.syncWebProviders()
            try { ctx.emit?.('web/providers-changed') } catch {}
          }
          void mediaRuntime.mediaSpeech.refresh().catch(() => {})
          if (typeof payload?.quotaIngest === 'boolean') void quotaReporter.configure()
          const refreshProviders = catalogsChangedBy(payload)
          if (refreshProviders.length) {
            for (const provider of refreshProviders) {
              try {
                await rpc('model.refresh', { provider, broadcast: true })
                await snapshots.changed(settingsResourceKey('model.list', provider))
              } catch {}
            }
            if (await snapshots.flushed()) await rereadGoQuota?.()
          }
          if (testDeps.autoCollect !== false) {
            if (payload.autoCheckin === true) void checkin.tick()
            if (payload.autoClaimRewards === true || payload.autoCompleteTasks === true) void autoTasks.tick()
          }
          return buildAutomationStatus()
        }
        if (method === 'automation.run' || method === 'automation.query') {
          const { mode, provider, accountId } = payload
          if (accountId !== undefined && (typeof accountId !== 'string' || !accountId || accountId.length > 256)) throw new Error('账号无效')
          if (method === 'automation.query' && mode === 'checkin') {
            const results = await checkin.query(provider, accountId, signal)
            if (testDeps.autoCollect !== false) await snapshots.changed(checkinKey)
            return { provider, mode, results }
          }
          if (method === 'automation.run' && mode === 'checkin') {
            const results = await checkin.claim(provider, accountId, signal)
            if (testDeps.autoCollect !== false) await snapshots.changed(checkinKey)
            return { provider, mode, results }
          }
          if (!['claimRewards', 'completeTasks'].includes(mode)) throw new Error('任务类型无效')
          const results = method === 'automation.query' ? await autoTasks.query(provider, mode, accountId, signal)
            : await autoTasks.run(provider, mode, accountId, signal, false)
          if (method === 'automation.query' && testDeps.autoCollect !== false) await snapshots.changed(automationKey)
          return { provider, mode, results }
        }
        throw new Error('不支持此操作')
      },
    }
    const resources = settingsResources((method, payload, signal) =>
      method === 'plan.snapshot' ? plan.collectSnapshot(signal) : rpc(method, payload, signal), publicResult, {
      managedIds,
      async beforeFresh(method, provider, signal) {
        if (method === 'plan.snapshot') plan.invalidateCatalog()
        else if (method === 'apikey.snapshot') await apikeyRouter.get(provider).invalidate()
        else if (method === 'model.list') await rpc('model.refresh', { provider }, signal)
      },
    })
    resources.set(checkinKey, {
      collect: async () => publicCheckinStatus(await checkin.status(), managedIds),
      restore: value => publicCheckinStatus(value, managedIds),
    })
    resources.set(automationKey, {
      collect: async () => publicAutomationStatus(await buildAutomationStatus()),
      restore: value => publicAutomationStatus({ ...value, config: automationSettings.snapshot(),
        quotaProviders, unifiedModelProviders, mediaProviders: mediaRuntime.mountedMediaProviders(),
        webProviders: extensions.mountedWebProviders(),
        webProviderOptions: extensions.restoreWebProviderOptions(value?.webProviderOptions),
        decisionProviders: extensions.restoreDecisionProviders(value?.decisionProviders) }),
    })
    const quotaReporter = createQuotaReporter({
      enabled: automationSettings.isQuotaIngestEnabled, service: () => ctx.get?.('subUsage'),
      peek: key => key === automationKey ? { value: { config: automationSettings.snapshot(), unifiedModelProviders } } : snapshots.peek(key),
      logger: host.logger,
    })
    snapshots = createSettingsSnapshots(snapshotFile, resources, { logger: host.logger, onPublish: quotaReporter.changed })
    const offWebProvidersChanged = host.on?.('web/providers-changed', () => {
      if (active) void snapshots.changed(automationKey)
    })
    const offCredentialsUpdated = host.on?.('credentials/reference-updated', () => {
      if (!active) return
      void extensions.syncWebProviders().then(changed => {
        if (changed && active && testDeps.autoCollect !== false) return snapshots.changed(automationKey)
      }).catch(() => {})
    })
    quotaReporter.start()
    let catalogBootTimer = null
    let catalogIntervalTimer = null
    const runBackgroundCatalogRefresh = async () => {
      if (!active) return
      const packCatalogProviders = PROVIDERS.filter(p => p.models !== false).map(p => p.id)
      for (const provider of packCatalogProviders) {
        if (!active) return
        try {
          await rpc('model.refresh', { provider })
          await snapshots.changed(settingsResourceKey('model.list', provider))
        } catch {}
      }
      for (const id of managedIds) {
        if (!active) return
        try {
          await managedRouter.get(id).call('managed.refreshModels', { provider: id })
          await snapshots.changed(settingsResourceKey('managed.models', id))
        } catch {}
      }
    }
    if (testDeps.autoCollect !== false) {
      void snapshots.refresh(resources.keys())
      checkin.start()
      autoTasks.start()
      catalogBootTimer = setTimeout(() => {
        catalogBootTimer = null
        void runBackgroundCatalogRefresh()
        catalogIntervalTimer = setInterval(() => { void runBackgroundCatalogRefresh() }, 30 * 60_000)
        catalogIntervalTimer.unref?.()
      }, 8_000)
      catalogBootTimer.unref?.()
    }
    host.effect(() => async () => {
      active = false
      clearTimeout(catalogBootTimer); clearInterval(catalogIntervalTimer)
      relays.dispose()
      quotaReporter.dispose(); markReady(); channelRpc = null; cotLoopGuard.dispose()
      checkin.dispose(); autoTasks.dispose(); snapshots.dispose(); plan.dispose(); workbuddy.dispose(); apikeyRouter.dispose(); managedRouter.dispose()
      offWebProvidersChanged?.()
      offCredentialsUpdated?.()
      await extensions.dispose()
      await mediaRuntime.dispose()
    })
    if (config.backend === 'standalone') {
      if (host.get('accountPool')) {
        host.logger?.warn?.('[unified-router] 原插件账号池正在运行，请先选择共用模式。')
        markReady()
      } else void (testDeps.loadBackend?.() ?? import('./backend.js')).then(async ({ mountBackend, startRaccoonLoopbackLogin }) => {
        if (!active) return
        const imageTools = await (testDeps.loadImageTools?.() ?? import('./image-tools.js')).catch(() => null)
        if (!active) return
        const pool = mountBackend(host, raw => { if (active) { channelRpc = raw; markReady() } },
          { qoderCatalogFile: join(dirname(snapshotFile), 'qoder-cn-catalog.json'), catalogDir: dirname(snapshotFile), quotaAccountOrder,
            routingMode: automationSettings.routingMode, isRaccoonUnifiedModels: automationSettings.isRaccoonUnifiedModels,
            noteQuotaAccount: quotaCalls.note, lowBalanceAccount, hasSufficientBalance,
            media: imageTools ? { registerImageProvider: imageTools.registerImageProvider, isMediaEnabled: mediaRuntime.backendMediaEnabled } : undefined,
            web: extensions.packWebOptions(),
            raccoonRelayLogin: options => startRaccoonRelayLogin({ ...options, relays, startLoopback: startRaccoonLoopbackLogin }),
            onLoginScope: scope => { loginScope = scope },
            onLoginSettled(provider, accountId, success) {
              if (!active) return
              void extensions.syncWebProviders().then(changed => {
                if (changed && active && testDeps.autoCollect !== false) return snapshots.changed(automationKey)
              }).catch(() => {})
              if (testDeps.autoCollect === false) return
              void updateSettingsSnapshots(snapshots, 'login.poll', { provider, accountId }, { done: true, success })
                ?.catch(() => {})
            } })
        mediaRuntime.mediaProvidersChanged()
        void pruneRetiredChannels({
          pool, retiredIds: RETIRED_CHANNEL_IDS, stateDir: dirname(snapshotFile), logger: host.logger,
        }).then(result => {
          if (result.accounts > 0) {
            host.logger?.info?.(`[unified-router] 已清理退役渠道（${result.providers.join('、')}）的 ${result.accounts} 个账号`)
          }
          if (active) void snapshots?.refresh?.([...resources.keys()])?.catch?.(() => {})
        }).catch(() => {})
      }).catch((error) => {
        host.logger?.warn?.(`[unified-router] 独立后端启动失败：${error instanceof Error ? error.message : String(error)}`)
        markReady()
      })
    } else {
      try { channelRpc = sharedTransport(host.connection, host); markReady() }
      catch {
        host.logger?.warn?.('[unified-router] 当前主机不支持共用渠道后端。')
        markReady()
      }
    }
    registerRouterHttpRoute({
      host, config, testDeps, isActive: () => active,
      getLoginScope: () => loginScope, getRereadGoQuota: () => rereadGoQuota,
      quotaCalls, extensions, relays, snapshots, resources, checkinKey, automationKey,
      plan, workbuddy, apikeyRouter, managedManagers, managedRouter,
      checkinAdapters, checkin, autoTasks, quotaReporter, rpc,
    })
  })
}
