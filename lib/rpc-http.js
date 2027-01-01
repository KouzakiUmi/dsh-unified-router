// /api/unified-router HTTP 边界：请求校验、同源/授权门禁、特殊 RPC 分派与写后快照/额度同步。
import { CHANNEL_SPECS, GLOBAL_METHODS, channelSpec, clientMethodSets, familyOwnerOf, writeMethodsOf } from './channel-specs.js'
import { APIKEY_PROVIDER_IDS, PLAN_PROVIDER_ID } from './rpc.js'
import { publicLoginUserCode } from './channel-contract.js'
import { settingsResourceKey, updateSettingsSnapshots } from './settings-providers.js'
import { startRelay, relayId } from './relay-manager.js'
import { publicResult, safeInputNotice } from './public-projection.js'

// 公开入口与内部 guardedRpc 不共用权限：后者还服务宿主调度器。quota.account 是独立的会话只读接口。
const publicMethods = new Set(['quota.account', ...Object.values(clientMethodSets()).flatMap(set => [...set])])
const protectedMethods = new Set([
  ...CHANNEL_SPECS.filter(spec => spec.registered !== false).flatMap(writeMethodsOf),
  ...GLOBAL_METHODS.filter(method => method !== 'settings.snapshot' && method !== 'automation.status'),
  // 保留既有读权限：这些直接读取可能续期 / 注册 / 更新目录；调用账号则是会话私有信息。
  'plan.snapshot', 'workbuddy.snapshot', 'managed.snapshot', 'managed.models', 'quota.account',
  'managed.relayFrame', 'managed.relayInput',
])
const needsRequestProtection = (method, payload) => protectedMethods.has(method)
  || (method === 'apikey.snapshot' && payload?.snapshot !== true)
  // WorkBuddy 的实时目录会经 vendor hook 续期并写回凭据；只有宿主快照读取免门禁。
  || (method === 'workbuddy.models' && payload?.snapshot !== true)

const WEB_STATE_METHODS = new Set([
  'apikey.setKey', 'workbuddy.login', 'workbuddy.logout', 'workbuddy.setAccountEnabled',
  'account.create', 'account.update', 'account.delete', 'login.poll',
])

function sameOriginRequest(request) {
  const origin = request.headers.get('origin')
  if (!origin) return true
  if (origin === 'null') return false
  try {
    const host = request.headers.get('host') || new URL(request.url).host
    return new URL(origin).host === host
  } catch { return false }
}

const reply = (rpcId, result) => Response.json({ type: 'server-response', rpcId, result: result?.ok === false
  ? { ...result, error: { ...result.error, details: {} } } : result }, { headers: { 'cache-control': 'no-store' } })

export function registerRouterHttpRoute({
  host,
  config,
  testDeps,
  isActive,
  getLoginScope,
  getRereadGoQuota,
  quotaCalls,
  extensions,
  relays,
  snapshots,
  resources,
  checkinKey,
  automationKey,
  plan,
  workbuddy,
  apikeyRouter,
  managedManagers,
  managedRouter,
  checkinAdapters,
  checkin,
  autoTasks,
  quotaReporter,
  rpc,
}) {
  host.effect(() => host.connection.fetch.register({
    path: '/api/unified-router', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 })
      if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return new Response('expected application/json', { status: 415 })
      let message
      try {
        // 先按 content-length 预判：超大请求直接拒，不把整份 body 读进内存。
        const declared = Number(request.headers.get('content-length'))
        if (Number.isFinite(declared) && declared > 65536) return new Response('request too large', { status: 413 })
        const body = await request.text()
        if (Buffer.byteLength(body) > 65536) return new Response('request too large', { status: 413 })
        message = JSON.parse(body)
      }
      catch { return new Response('invalid JSON', { status: 400 }) }
      const rpcId = typeof message?.rpcId === 'string' ? message.rpcId.slice(0, 256) : 'invalid-request'
      const call = message?.payload
      if (message?.type !== 'client-request' || message.method !== 'unified-router' || typeof message.rpcId !== 'string' || message.rpcId.length > 256 || typeof call?.method !== 'string' || !call.payload || typeof call.payload !== 'object' || Array.isArray(call.payload)) return reply(rpcId, { ok: false, error: { code: 'unified-router/bad-request', message: '请求无效。' } })
      if (!publicMethods.has(call.method)) return reply(rpcId, { ok: false, error: { code: 'unified-router/bad-request', message: '不支持此操作。' } })
      if (needsRequestProtection(call.method, call.payload)) {
        if (!sameOriginRequest(request)) return reply(rpcId, { ok: false, error: { code: 'unified-router/forbidden', message: '请求来源无效。' } })
        if (typeof host.connection.requestRejection === 'function') {
          let rejection = 403
          try { rejection = host.connection.requestRejection(request) } catch {}
          if (rejection !== undefined) return reply(rpcId, { ok: false, error: { code: 'unified-router/forbidden', message: '请求未通过主机授权。' } })
        }
      }
      if (!isActive()) return reply(rpcId, { ok: false, error: { code: 'unified-router/not-ready', message: '渠道后端未就绪，请检查后端模式和原插件状态。' } })
      try {
        const { method, payload } = call
        const rereadGoQuota = getRereadGoQuota()
        request.signal.throwIfAborted()
        if (method === 'quota.account') return reply(rpcId, { ok: true, value: quotaCalls.read(payload) })
        const extensionResult = await extensions.handleRpc(method, payload, request.signal)
        if (extensionResult !== undefined) return reply(rpcId, { ok: true, value: extensionResult })
        if (method === 'relay.start') {
          const url = typeof payload.url === 'string' ? payload.url : ''
          if (!url.startsWith('https://')) throw new Error('转接地址无效')
          return reply(rpcId, { ok: true, value: publicResult(method, await startRelay(relays, { url, signal: request.signal })) })
        }
        if (method === 'relay.frame' || method === 'relay.input' || method === 'relay.cancel') {
          const spec = channelSpec(payload.provider)
          const direct = payload.provider === 'direct'
          const managedCancel = method === 'relay.cancel' && spec?.kind === 'managed' && spec.capabilities.relayLogin
          const pack = spec?.kind === 'pack' && channelSpec(familyOwnerOf(payload.provider))?.capabilities.relayLogin
          if (!relayId(payload.relaySession) || (!direct && !managedCancel && !pack)) throw new Error('请求已结束')
          const loginScope = getLoginScope()
          const value = method === 'relay.frame' ? await relays.frame(payload)
            : method === 'relay.input' ? await relays.input(payload, payload)
              : { ok: direct || managedCancel ? relays.cancel(payload) : await loginScope?.cancel(payload) }
          return reply(rpcId, { ok: true, value: publicResult(method, value) })
        }
        if (method === 'settings.snapshot') {
          if (payload.resource === undefined) return reply(rpcId, { ok: true, value: await snapshots.readAll(payload.cursor) })
          const key = settingsResourceKey(payload.resource, payload.provider)
          if (!resources.has(key)) throw new Error('不支持此资源')
          const cursor = payload.cursor === undefined ? undefined : (typeof payload.cursor === 'string' ? payload.cursor : null)
          return reply(rpcId, { ok: true, value: await snapshots.read(key, cursor) })
        }
        if (method === 'settings.refresh') {
          const provider = payload.provider
          const wait = payload.wait === true
          if (payload.full === true) {
            if (typeof provider !== 'string' || provider === 'all') throw new Error('不支持此渠道')
            const family = CHANNEL_SPECS.find(spec => spec.id === provider)?.family?.map(side => side.id) ?? [provider]
            const ownKeys = [...resources.keys()].filter(key => family.some(id => key.startsWith(id + '/')))
            if (!ownKeys.length) throw new Error('不支持此渠道')
            const refreshKeys = [...ownKeys, 'provider.status', checkinKey, automationKey]
            await snapshots.refreshFresh(refreshKeys)
            request.signal.throwIfAborted()
            if (await snapshots.flushed()) await rereadGoQuota?.()
            const usage = ownKeys.map(key => snapshots.peek(key)?.value)
            const hasActive = usage.some(value => value?.accounts?.some(account => account.enabled !== false && account.signedIn !== false))
            let updated = 0, failed = 0
            for (const key of refreshKeys) {
              const entry = snapshots.peek(key)
              const value = entry?.value
              const incomplete = !value || entry.stale || value.catalogError === true
                || value.balance?.error === true || ['error', 'expired'].includes(value.quota?.status)
                || value.accounts?.some(account => account.enabled !== false && account.error)
                || (hasActive && ['model.list', 'managed.models', 'workbuddy.models'].includes(key.split('/')[1])
                  && ['cached', 'fallback'].includes(value.source))
              if (incomplete) failed++
              else updated++
            }
            return reply(rpcId, { ok: true, value: { updated, failed } })
          }
          if (provider === 'all') {
            const job = snapshots.refresh(resources.keys())
            if (wait) await job
            return reply(rpcId, { ok: true, value: null })
          }
          if (typeof provider !== 'string') throw new Error('不支持此渠道')
          const keys = [...resources.keys()].filter(key => key.startsWith(provider + '/'))
          if (!keys.length) throw new Error('不支持此渠道')
          let job = null
          if (provider === PLAN_PROVIDER_ID) {
            plan.invalidateCatalog()
            await snapshots.changed(settingsResourceKey('plan.snapshot', provider))
          } else if (APIKEY_PROVIDER_IDS.includes(provider)) {
            await apikeyRouter.get(provider).invalidate()
            await snapshots.changed(settingsResourceKey('apikey.snapshot', provider))
          } else if (managedManagers.has(provider)) {
            await managedRouter.invalidate(provider)
          }
          if (channelSpec(provider)?.capabilities?.accountPlanRefresh === true && wait && config.backend === 'standalone') {
            job = rpc('account.list', { provider, refreshPlan: true, forcePlanRefresh: true }, request.signal)
              .catch(() => {}).then(() => snapshots.changed(settingsResourceKey('account.list', provider)))
              .then(() => snapshots.refresh(['provider.status', checkinKey, automationKey, ...keys]))
          } else {
            job = snapshots.refresh(['provider.status', checkinKey, automationKey, ...keys])
          }
          if (wait) {
            await job
            if (await snapshots.flushed()) await rereadGoQuota?.()
          }
          return reply(rpcId, { ok: true, value: null })
        }
        if (method === 'workbuddy.snapshot' && payload.localOnly === true) {
          if (payload.provider !== 'workbuddy') throw new Error('不支持此渠道')
          return reply(rpcId, { ok: true, value: publicResult(method, { loginUrl: workbuddy.getLoginUrl() }) })
        }
        if (method === 'managed.snapshot' && payload.localOnly === true) {
          if (!managedManagers.has(payload.provider)) throw new Error('不支持此渠道')
          const { loginUrl, loginUserCode } = managedRouter.get(payload.provider).getLoginState(payload.relaySession)
          const value = publicResult(method, { provider: payload.provider, loginUrl })
          const code = publicLoginUserCode(channelSpec(payload.provider)?.capabilities.loginUserCodeOrigin, value.loginUrl, loginUserCode)
          return reply(rpcId, { ok: true, value: code ? { ...value, loginUserCode: code } : value })
        }
        if (payload.snapshot === true) {
          const key = settingsResourceKey(method, payload.provider)
          if (!resources.has(key)) throw new Error('不支持此资源')
          const entry = await snapshots.read(key)
          return reply(rpcId, { ok: true, value: {
            ...entry?.value,
            ...(method === 'model.params' && config.backend === 'standalone' && entry?.value ? { contextQuickWrite: true } : {}),
            snapshot: { at: entry?.at ?? null, stale: entry?.stale === true },
          } })
        }
        if (method === 'managed.snapshot' && payload.live === true) {
          if (!managedManagers.has(payload.provider)) throw new Error('不支持此渠道')
          const entry = await snapshots.collectPersisted(settingsResourceKey(method, payload.provider), request.signal)
          await rereadGoQuota?.()
          return reply(rpcId, { ok: true, value: { ...entry.value, snapshot: { at: entry.at, stale: false } } })
        }
        const checkinAdapter = checkinAdapters.get(payload.provider)
        if (checkinAdapter?.claimMethod === method) {
          if (checkinAdapter.claimShape === 'results') {
            const records = await checkin.claim(payload.provider, undefined, request.signal)
            const results = records.map(({ accountId, nickname, outcome, repeated }) => ({
              accountId, nickname, outcome: repeated && outcome.kind === 'claimed' ? { kind: 'already-claimed' } : outcome,
            }))
            return reply(rpcId, { ok: true, value: publicResult(method, { results }) })
          }
          if (typeof payload.accountId !== 'string' || !payload.accountId) throw new Error('账号无效')
          const [record] = await checkin.claim(payload.provider, payload.accountId, request.signal)
          const { kind, credit, streak, pendingReason, actionRequired, rejected } = record.outcome
          const outcome = kind === 'already-claimed' || record.repeated && kind === 'claimed' ? 'done' : kind
          return reply(rpcId, { ok: true, value: publicResult(method, { provider: payload.provider, outcome, credit, streak, pendingReason, actionRequired, rejected }) })
        }
        if (method === 'managed.claimRewards' || method === 'managed.completeTasks') {
          if (typeof payload.accountId !== 'string' || !payload.accountId) throw new Error('账号无效')
          const mode = method === 'managed.claimRewards' ? 'claimRewards' : 'completeTasks'
          const [record] = await autoTasks.run(payload.provider, mode, payload.accountId, request.signal, false)
          const outcome = record.repeated && ['claimed', 'completed'].includes(record.outcome.kind)
            ? { kind: 'done' } : record.outcome
          return reply(rpcId, { ok: true, value: publicResult(method, { provider: payload.provider, ...outcome }) })
        }
        if (method === 'onboarding.claim' && config.backend === 'standalone') throw new Error('请刷新页面后从任务入口操作')
        if (method === 'model.setParams' && payload.contextOnly === true && config.backend !== 'standalone') {
          throw new Error('当前后端不支持上下文快捷调整')
        }
        const sharedLogin = method === 'account.create' && config.backend !== 'standalone'
        const requestPayload = sharedLogin
          ? Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'relaySession' && (key !== 'method' || payload.method !== 'relay')))
          : method === 'model.setParams' && config.backend !== 'standalone'
            ? Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'field')) : payload
        const raw = await rpc(method, requestPayload, request.signal)
        const value = publicResult(method, sharedLogin ? { accountId: raw?.accountId, loginUrl: raw?.loginUrl } : raw)
        if (method === 'model.params' && config.backend === 'standalone') value.contextQuickWrite = true
        const webChanged = WEB_STATE_METHODS.has(method) ? await extensions.syncWebProviders() : false
        if (testDeps.autoCollect !== false) {
          const loginScope = getLoginScope()
          const handledByLogin = loginScope && (method === 'account.create' || method === 'login.poll')
            && channelSpec(familyOwnerOf(payload.provider))?.capabilities.relayLogin
          if (!handledByLogin) await updateSettingsSnapshots(snapshots, method, payload, value)
          if (webChanged || (method === 'apikey.setKey' && extensions.handlesCredentialProvider(payload.provider))) {
            await snapshots.refreshFresh([automationKey], { restart: true })
          }
          if (method.endsWith('.setEnabled') || method === 'apikey.setConsoleSession' || method === 'apikey.clearConsoleSession' ||
              (method === 'apikey.consoleLogin' && value?.signedIn)) {
            if (await snapshots.flushed()) await rereadGoQuota?.()
            if (method.endsWith('.setEnabled')) void quotaReporter.request()
          } else if (method === 'apikey.setKey' || method === 'plan.setKey' || method === 'workbuddy.setAccountEnabled' ||
              method === 'account.delete' || method === 'managed.logout' || method === 'workbuddy.logout') {
            void snapshots.flushed().then(ok => { if (ok) return rereadGoQuota?.() }).catch(() => {})
          }
        }
        return reply(rpcId, { ok: true, value })
      } catch (error) {
        const message = request.signal.aborted ? '请求已取消。' : safeInputNotice(error)
        return reply(rpcId, { ok: false, error: { code: request.signal.aborted ? 'unified-router/aborted' : 'unified-router/operation-failed', message } })
      }
    },
  }))
}
