import { homedir } from 'node:os'
import { join } from 'node:path'
import { ALL_PROVIDER_IDS, PROVIDERS, PLAN_PROVIDER_ID, WORKBUDDY_PROVIDER_ID, APIKEY_PROVIDER_IDS, APIKEY_METHODS, MANAGED_PROVIDER_IDS, MANAGED_METHODS, AUTOMATION_METHODS } from './rpc.js'
import { profileSegment } from '../vendor/sensenova-token-plan/index.js'
import { WORKBUDDY_MODEL_WRITES } from './workbuddy-models.js'
import { MANAGED_MODEL_WRITES } from './managed-models.js'
import { publicAutomationConfig } from './automation-settings.js'
import { checkinPendingReason, decisionProvidersWire, managedLoginAccounts, webProviderOptionsWire, webProvidersWire, webSelectionWire } from './channel-contract.js'
import { quotaPriorityProviders } from './quota-priority.js'
import { channelSpec, invalidationRule, providersWithCapability, mediaProvidersOf, mediaChannelIdOf, MEDIA_PROVIDER_MODALITIES } from './channel-specs.js'

export const settingsResourceKey = (method, provider) => method === 'provider.status' ? method : provider + '/' + method

export function settingsSnapshotFile(host) {
  const root = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'state')
  const profile = profileSegment(host)
  return join(root, ...(profile ? [profile] : []), 'dsh-unified-router', 'settings.json')
}

const clock = () => Date.now()
const row = (value, stale = false, at = clock()) => ({ value, at, stale })

function mergeBalances(current, previous) {
  const old = new Map(previous?.value?.accounts.map(account => [account.accountId, account]))
  const accounts = current.accounts.map(account => {
    const prior = old.get(account.accountId)
    return account.error && prior?.balance ? { ...account, balance: prior.balance, updatedAt: prior.updatedAt } : {
      ...account, updatedAt: account.balance && !account.error ? account.updatedAt ?? clock() : null,
    }
  })
  const refreshed = accounts.length === 0 || accounts.some(account => account.balance && !account.error)
  return row({ accounts }, false, refreshed ? clock() : previous?.at ?? clock())
}

function mergeWorkBuddy(current, previous) {
  // 索引或旧账号凭据暂不可读时管理器返回「未确认空表」，不能用它清掉旧账号，
  // 也不能推进本资源的成功时间。首次即失败时也不伪造一份已采集过的空表。
  if (!current.accounts.length && current.accountsEmptyConfirmed !== true) {
    return { ...(previous ?? { at: null, value: null }), stale: true }
  }
  const old = new Map(previous?.value?.accounts.map(account => [account.id, account]))
  const accounts = current.accounts.map(account => {
    const prior = old.get(account.id)
    if (!prior?.windows.length || !['upstream_error', 'auth_error'].includes(account.error)) return account
    return { ...account, windows: prior.windows, plan: account.plan || prior.plan, updatedAt: prior.updatedAt }
  })
  return row({ ...current, accounts })
}

function mergeManaged(current, previous) {
  const old = new Map((previous?.value?.accounts ?? []).map(account => [account.id, account]))
  const accounts = (current.accounts ?? []).map(account => {
    const prior = old.get(account.id)
    if (!prior || !['upstream_error', 'auth_error'].includes(account.error)) return account
    const keepWindows = prior.windows?.length ? prior.windows : account.windows
    const keepBalance = prior.balance !== null && prior.balance !== undefined ? prior.balance : account.balance
    if (!keepWindows?.length && keepBalance === null) return account
    return { ...account, windows: keepWindows, balance: keepBalance, plan: account.plan || prior.plan, updatedAt: prior.updatedAt }
  })
  return row({ ...current, accounts })
}

// 控制台增强失败时，Key 主路径仍会给出推算上限。只有身份范围一致才沿用
// 上一次实测专属池；换 Key、主动换/清会话都会先清掉 quota 与其 scope。
function mergeApiKeyQuota(current, previous, { scope, consoleFallback } = {}) {
  const priorQuota = previous?.value?.quota
  const sameIdentity = scope && (scope === previous?.scope ||
    scope.endsWith(':unreadable') && previous?.scope?.startsWith(scope.slice(0, -':unreadable'.length)))
  if (!consoleFallback || !sameIdentity || current?.quota?.status !== 'ready' || priorQuota?.status !== 'ready') return row(current)
  const measured = (priorQuota.caps ?? []).filter(cap => cap.remaining != null || cap.used != null)
  if (!measured.length) return row(current)
  const caps = (current.quota.caps ?? []).map(cap => {
    const old = measured.find(item => item.modelId === cap.modelId && item.limit === cap.limit)
    return old ? { ...old, id: cap.id, stale: true, ...(priorQuota.updatedAt != null ? { observedAt: priorQuota.updatedAt } : {}) } : cap
  })
  return row({ ...current, quota: { ...current.quota, caps } })
}

export function settingsResources(read, publicResult, { managedIds = MANAGED_PROVIDER_IDS, beforeFresh } = {}) {
  const resources = new Map()
  function register(method, provider, { merge, payload = { provider }, project = value => publicResult(method, value),
    restore = project, freshMethod = method, freshPayload = payload, snapshot = false, scope } = {}) {
    const collector = async (signal, { fresh } = {}) => {
      if (fresh) await beforeFresh?.(method, provider, signal)
      const value = await read(fresh ? freshMethod : method, fresh ? freshPayload : payload, signal)
      if (!snapshot) return project(value)
      return { __settingsSnapshot: true, value: project(value), scope: scope?.(value) ?? null,
        consoleFallback: value?.quota?.consoleFallback === true }
    }
    resources.set(settingsResourceKey(method, provider), {
      collect: async (signal, options) => {
        const value = await collector(signal, options)
        return snapshot ? value.value : value
      },
      ...(snapshot ? { collectSnapshot: collector } : {}),
      restore,
      merge,
    })
  }
  register('provider.status', '', { payload: { providers: PROVIDERS.map(provider => provider.id) } })
  for (const provider of PROVIDERS) {
    // 模型目录作为宿主中间态快照持久化（打开设置页和重启后秒出目录，后台自动更新）。
    if (provider.models !== false) {
      register('model.list', provider.id)
      register('model.params', provider.id)
    }
    if (provider.accountPool === false) continue
    register('account.list', provider.id, {
      payload: { provider: provider.id, ...(channelSpec(provider.id)?.capabilities.accountPlanRefresh === true ? { refreshPlan: true } : {}) },
      freshPayload: { provider: provider.id, ...(channelSpec(provider.id)?.capabilities.accountPlanRefresh === true ? { refreshPlan: true, forcePlanRefresh: true } : {}) },
      project: value => publicResult('account.list', {
        accounts: value?.accounts?.filter(account => account.provider === provider.id),
      }),
    })
    register('credits.balances', provider.id, { merge: mergeBalances })
  }
  register('plan.snapshot', PLAN_PROVIDER_ID)
  register('workbuddy.snapshot', WORKBUDDY_PROVIDER_ID, {
    project: value => {
      const { loginUrl: _omit, ...rest } = publicResult('workbuddy.snapshot', value)
      return rest
    },
    merge: mergeWorkBuddy,
  })
  register('workbuddy.models', WORKBUDDY_PROVIDER_ID)
  // API Key 渠道：每渠道一份 <id>/apikey.snapshot；collect 经 read → collectSnapshot。
  for (const id of APIKEY_PROVIDER_IDS) register('apikey.snapshot', id, {
    // 登录链接是暂态：从采集与旧快照恢复的输入中都剔除，不让过期/损坏的地址影响额度。
    // 客户端 localOnly 读取仍由正在运行的登录会话直接提供。
    project: value => {
      const { consoleLoginUrl: _omit, ...rest } = value ?? {}
      return publicResult('apikey.snapshot', rest)
    },
    snapshot: true,
    scope: value => value?.quotaScope ?? null,
    merge: mergeApiKeyQuota,
  })
  // 自管渠道有账号快照，只有提供模型时才装配目录快照。
  for (const id of managedIds) {
    const hasModels = channelSpec(id)?.capabilities.models !== false
    register('managed.snapshot', id, {
      project: value => {
        const { loginUrl: _omit, ...rest } = publicResult('managed.snapshot', value)
        return hasModels ? rest : { ...rest, enabled: false, registered: false }
      },
      merge: mergeManaged,
    })
    if (hasModels) register('managed.models', id, { freshMethod: 'managed.refreshModels' })
  }
  return resources
}

export function settingsCheckinAdapters({ standalone, rpc, workbuddy, managed }) {
  const adapters = new Map()
  // 每个适配器同时声明它在宿主 RPC 上的公开契约，web-host 的签到分派只查
  // 这张表，不再按渠道名分支：
  // - `claimMethod`：界面「签到」按钮经 web-host 调用的**公开**写方法；
  //   缺省 = 本渠道没有公开签到方法（其签到只由宿主调度器走内部方法）。
  // - `claimShape`：`claimMethod` 的入参/返回形态：
  //   `'results'` = 不校验 accountId、对全部账号执行并返回 `{results:[…]}`；
  //   `'single'`  = 必须传 accountId、执行单个账号并返回单对象。
  // - `writeMethod`：调度器 onChange 记账用的写方法（驱动 INVALIDATE_RULES
  //   决定重采哪些快照资源）。
  // 只给 `claim: true` 的渠道建适配器：Raccoon 的每日领取已整体移除（2026-12-13），
  // 规格里 `claim: false`，因此不再需要单独的排除名单。
  for (const { id, claim } of PROVIDERS) {
    if (!standalone || !claim) continue
    const capabilities = channelSpec(id)?.capabilities
    adapters.set(id, {
      claimMethod: 'credits.claimAll',
      claimShape: 'results',
      writeMethod: 'credits.claimAll',
      balanceEvidence: capabilities?.checkinBalanceEvidence !== false,
      resetHour: capabilities?.checkinResetHour ?? 0,
      async list(signal) {
        const { accounts } = await rpc('account.list', { provider: id, forCheckin: true }, signal)
        return accounts.filter(account => account.provider === id && account.enabled !== false && typeof account.id === 'string' && account.id)
          .map(account => ({ id: account.id, name: account.nickname }))
      },
      async claim(accountId, signal) {
        const { results } = await rpc('credits.claimAll', { provider: id, accountIds: [accountId] }, signal)
        const outcome = results.find(row => row.accountId === accountId)?.outcome
        if (!outcome) return outcome
        // 服务端的套餐资格结论（如 Qoder 体验版不参与活动）记 ineligible，与只读核实同源；
        // 落成 inactive 会被界面显示成「签到活动未开启」，还暗示可以重试。
        return outcome.planIneligible === true ? { ...outcome, kind: 'ineligible' } : outcome
      },
      ...(capabilities?.checkinStatus === true ? {
        async verify(accountId, signal) {
          const value = await rpc('credits.status', { provider: id, accountId }, signal)
          const status = value?.accounts?.find(row => row.accountId === accountId)?.status
          if (!status || typeof status.active !== 'boolean' || typeof status.todayCheckedIn !== 'boolean') return { kind: 'failed' }
          // 服务端明确的套餐资格结论（如 Qoder 体验版不参与活动）：记 ineligible，
          // 不是「去登录激活」的 actionRequired —— 登录改变不了资格。
          if (status.planIneligible === true) return { kind: 'ineligible' }
          if (status.actionRequired === true) return { kind: 'ineligible', actionRequired: true }
          if (status.todayCheckedIn) return { kind: 'already-claimed' }
          // 明确未领/未开通与结果不明不同：充值等其它活动的增量不能将它确认成成功。
          return { kind: status.active ? 'not-claimed' : 'inactive' }
        },
      } : {}),
    })
  }
  adapters.set(WORKBUDDY_PROVIDER_ID, {
    claimMethod: 'workbuddy.checkin',
    claimShape: 'single',
    writeMethod: 'workbuddy.checkin',
    list: signal => workbuddy.listCheckinAccounts(signal),
    verify: (accountId, signal) => workbuddy.verifyCheckin(accountId, signal),
    async claim(accountId, signal) {
      const result = await rpc('workbuddy.checkin', { provider: WORKBUDDY_PROVIDER_ID, accountId }, signal)
      const kind = result.outcome === 'done' ? 'already-claimed' : result.outcome
      return { kind, credit: result.credit, streak: result.streak, pendingReason: result.pendingReason, unsubmitted: result.unsubmitted === true }
    },
  })
  if (managed) {
    for (const [id, entry] of managed.entries()) {
      if (!entry.supportsCheckin) continue
      adapters.set(id, {
        claimMethod: 'managed.checkin',
        claimShape: 'single',
        writeMethod: 'managed.checkin',
        balanceEvidence: channelSpec(id)?.capabilities?.checkinBalanceEvidence !== false,
        requireBusinessDate: entry.checkinRequiresBusinessDate === true,
        resetHour: entry.checkinResetHour ?? 0,
        list: signal => entry.listAccounts(signal),
        ...(entry.supportsCheckinStatus ? {
          async verify(accountId, signal, businessDate) {
            const result = await entry.call('managed.checkinStatus', { provider: id, accountId, businessDate }, signal)
            return {
              kind: result.outcome === 'done' ? 'already-claimed' : result.outcome, credit: result.credit,
              ...(result.businessDate !== undefined ? { businessDate: result.businessDate } : {}),
              pendingReason: result.pendingReason,
              rejected: result.rejected === true, actionRequired: result.actionRequired === true,
            }
          },
        } : {}),
        async claim(accountId, signal, businessDate) {
          const result = await rpc('managed.checkin', { provider: id, accountId, businessDate }, signal)
          const kind = result.outcome === 'done' ? 'already-claimed' : result.outcome
          // `rejected`（上游拒绝领取，账号级风控）必须原样带出：漏掉它会被记成普通
          // `failed`，手动重试会一遍遍去撞上游风控，界面也显示不出「上游拒绝领取」。
          return {
            kind, credit: result.credit, streak: result.streak, pendingReason: result.pendingReason,
            ...(result.businessDate !== undefined ? { businessDate: result.businessDate } : {}),
            unsubmitted: result.unsubmitted === true, actionRequired: result.actionRequired === true,
            rejected: result.rejected === true,
          }
        },
      })
    }
  }
  return adapters
}

export function settingsTaskAdapters({ standalone, rpc, managed }) {
  const adapters = new Map()
  // 账号池渠道的登录奖励：Raccoon 族是**幂等的登录奖励领取**（无副作用被动领积分），
  // 归 `claimRewards` —— 默认开启的自动领取照常生效。账号级一次性事项
  //（`doneScope: 'account'`），`verifyClaimRewards` 走只读的 `onboarding.status`
  // 供调度器查询已办状态。
  const onboardingVerify = async (id, accountId, signal) => {
    let result
    try {
      result = await rpc('onboarding.status', { provider: id, accountId }, signal)
    } catch {
      return { kind: 'failed' }
    }
    const received = result?.tasks?.desktop_login_reward
    if (typeof received !== 'boolean') return { kind: 'failed' }
    return {
      kind: received ? 'done' : 'pending',
      completed: received ? 1 : 0,
      points: Number.isFinite(result?.earned) ? result.earned : undefined,
    }
  }
  if (standalone) {
    for (const { id } of PROVIDERS) {
      if (channelSpec(id)?.capabilities.onboarding !== 'claim') continue
      adapters.set(id, {
        resetHour: 0,
        // 一次性事项：账本幂等按账号粒度判定（非每日周期）。
        doneScope: 'account',
        balanceEvidence: false, // 总余额上涨可能来自其他发放，不是登录奖励的回执。
        async list(signal) {
          const { accounts } = await rpc('account.list', { provider: id, forCheckin: true }, signal)
          return (accounts ?? []).filter(account => account.provider === id && account.enabled !== false)
            .map(account => ({ id: account.id, name: account.nickname }))
        },
        async claimRewards(accountId, signal) {
          const result = await rpc('onboarding.claim', { provider: id, accountId }, signal)
          if (result?.outcome === 'pending') return { kind: 'pending' }
          const claimed = Array.isArray(result?.claimed) && result.claimed.some(row => row?.key === 'desktop_login_reward') ? 1 : 0
          const already = Array.isArray(result?.skipped) && result.skipped.includes('desktop_login_reward')
          if (!claimed && !already) return { kind: 'pending' }
          return {
            kind: claimed > 0 ? 'claimed' : 'done',
            claimed,
            points: Number.isFinite(result?.earned) ? result.earned : undefined,
          }
        },
        verifyClaimRewards: (accountId, signal) => onboardingVerify(id, accountId, signal),
      })
    }
  }
  if (managed) {
    for (const [id, entry] of managed.entries()) {
      if (!entry.supportsClaimRewards && !entry.supportsCompleteTasks) continue
      adapters.set(id, {
        resetHour: entry.taskResetHour ?? 0,
        doneScope: entry.taskDoneScope ?? 'cycle',
        list: signal => entry.listAccounts(signal),
        ...(entry.supportsClaimRewards ? {
          claimRewards: (accountId, signal) => rpc('managed.claimRewards', { provider: id, accountId }, signal),
          ...(entry.supportsRewardStatus ? {
            verifyClaimRewards: (accountId, signal) => entry.call('managed.rewardStatus', { provider: id, accountId }, signal),
          } : {}),
        } : {}),
        ...(entry.supportsCompleteTasks ? {
          completeTasks: (accountId, signal) => rpc('managed.completeTasks', { provider: id, accountId }, signal),
        } : {}),
      })
    }
  }
  return adapters
}

export function publicCheckinStatus(value, extraIds = MANAGED_PROVIDER_IDS) {
  const supported = new Set([...PROVIDERS.filter(provider => provider.claim).map(provider => provider.id), WORKBUDDY_PROVIDER_ID, ...extraIds])
  const kinds = new Set(['claimed', 'already-claimed', 'inactive', 'ineligible', 'failed', 'pending'])
  return {
    enabled: value?.enabled === true,
    providers: Object.fromEntries(Object.entries(value?.providers ?? {}).flatMap(([id, row]) => {
      if (!supported.has(id) || !/^\d{4}-\d{2}-\d{2}$/.test(row?.date) || !Array.isArray(row.accounts)) return []
      return [[id, {
        date: row.date,
        resetHour: channelSpec(id)?.capabilities.checkinResetHour ?? 0,
        ...(typeof row.enabled === 'boolean' ? { enabled: row.enabled } : {}),
        accounts: row.accounts
          .filter(account => typeof account?.accountId === 'string' && kinds.has(account.kind))
          .map(account => ({
            accountId: account.accountId, kind: account.kind,
            // balance = 前后余额净增量；upstream = 上游回报的奖励额，二者不能混用。
            ...(Number.isFinite(account.credit) ? { credit: account.credit } : {}),
            ...(Number.isFinite(account.credit) ? { creditEvidence: account.creditEvidence === 'balance' ? 'balance' : 'upstream' } : {}),
            ...(checkinPendingReason(account.pendingReason) ? { pendingReason: account.pendingReason } : {}),
            ...(account.actionRequired === true ? { actionRequired: true } : {}),
            ...(account.rejected === true ? { rejected: true } : {}),
            retryable: account.retryable === true,
          })),
      }]]
    })),
  }
}

export function publicAutomationStatus(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const taskKinds = new Set(['claimed', 'completed', 'done', 'empty', 'unsupported', 'failed', 'pending'])
  const cleanTaskRows = rows => (Array.isArray(rows) ? rows : [])
    .filter(item => typeof item?.accountId === 'string' && taskKinds.has(item.kind))
    .map(item => ({
      accountId: item.accountId,
      kind: item.kind,
      ...(Number.isFinite(item.claimed) ? { claimed: item.claimed } : {}),
      ...(Number.isFinite(item.completed) ? { completed: item.completed } : {}),
      ...(Number.isFinite(item.points) ? { points: item.points } : {}),
      retryable: item.retryable === true,
    }))
  const tasks = {}
  if (source.tasks && typeof source.tasks === 'object' && !Array.isArray(source.tasks)) {
    for (const [id, entry] of Object.entries(source.tasks)) {
      if (!ALL_PROVIDER_IDS.includes(id) || !entry || typeof entry !== 'object') continue
      tasks[id] = {
        date: typeof entry.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(entry.date) ? entry.date : '',
        ...(entry.doneScope === 'account' || entry.doneScope === 'cycle' ? { doneScope: entry.doneScope } : {}),
        capabilities: {
          claimRewards: entry.capabilities?.claimRewards === true,
          completeTasks: entry.capabilities?.completeTasks === true,
        },
        claimRewards: cleanTaskRows(entry.claimRewards),
        completeTasks: cleanTaskRows(entry.completeTasks),
      }
    }
  }
  // 宿主没有为该渠道登记任何任务适配器（例如共用模式下账号池任务仍由原插件执行）：明确给出
  // 「不支持」。缺项时界面会退回静态能力表，渲染出永远点不动的「立即领取 / 立即执行 / 领新手任务」。
  for (const id of ALL_PROVIDER_IDS) {
    if (tasks[id]) continue
    tasks[id] = { date: '', capabilities: { claimRewards: false, completeTasks: false }, claimRewards: [], completeTasks: [] }
  }
  return {
    config: publicAutomationConfig(source.config, ALL_PROVIDER_IDS),
    quotaProviders: quotaPriorityProviders(true).filter(id => Array.isArray(source.quotaProviders) && source.quotaProviders.includes(id)),
    unifiedModelProviders: providersWithCapability('unifiedModels').filter(id => Array.isArray(source.unifiedModelProviders) && source.unifiedModelProviders.includes(id)),
    // 按模态的有效媒体 provider 名单：规格能力位 ∩ 来源数组（逐 id 校验）；来源缺席按空。
    mediaProviders: mediaProvidersProjection(source.mediaProviders),
    webProviders: webProvidersProjection(source.webProviders),
    decisionProviders: decisionProvidersProjection(source.decisionProviders),
    webProviderOptions: webProviderOptionsWire(source.webProviderOptions),
    webSelection: webSelectionWire(source.webSelection),
    tasks,
  }
}

/** 已注册的网页提供方公开清单；能力位与渠道 id 都再校验一次。 */
export function webProvidersProjection(source) {
  return webProvidersWire(source, (provider, capability) =>
    ALL_PROVIDER_IDS.includes(provider) && channelSpec(provider)?.capabilities?.web?.[capability] === true)
}

/** 结构化决策渠道的公开状态；不携带凭据、端点或上游错误。 */
export function decisionProvidersProjection(source) {
  const allowed = new Set(providersWithCapability('decision'))
  return decisionProvidersWire(source, provider => allowed.has(provider))
}

/** 名单 → 公开投影：三个模态各过滤一次，输出固定含三个数组（不写 undefined 键）。 */
export function mediaProvidersProjection(source) {
  return { image: mediaProvidersOf(source, 'image'), audio: mediaProvidersOf(source, 'audio'), video: mediaProvidersOf(source, 'video') }
}

/**
 * 按模态的**有效**媒体 provider 名单（宿主采集时现算）。
 *
 * 语义 = **已注册（mounted）**，不是「此刻有凭据（usable）」：注册是装配事实，凭据可用性
 * 由工具执行时现算，名单采集因此不做任何凭据 I/O。名单是动态的（懒加载管理器、账号增删、
 * 开关切换都会改变注册表），所以每次采集都重新读注册表，不缓存。
 *
 * - 音频 / 视频来自 `media-registry`（按模态过滤），图像来自 `image-registry`。注册表条目 id 先
 *   归一成规格渠道 id（渠道以别名登记时，如 legacy 商汤图像登记为 `sensenova`、渠道 id 是
 *   `sensenova-token-plan`），名单里始终是渠道 id。
 * - 再与规格能力位取交集：注册了但规格未声明该模态的渠道不进名单（能力位未探针前保持关闭）。
 * - **pack 渠道**（账号池）的媒体由本插件的独立后端装配：只有独立模式（`standalone`）才可能
 *   挂载，共用模式由原插件管理，一律不进名单。WorkBuddy / API Key / 自管渠道由本插件自装配，
 *   两种模式都按注册表实际条目入选。
 *
 * @param {{ backend?: string, image?: string[], audio?: string[], video?: string[] }} registries
 *   当前后端模式与各注册表的条目 id（缺席按空）
 * @param {(id: string) => object|null|undefined} [mediaCapabilityOf] 能力来源（缺省读规格表）
 * @returns {{ image: string[], audio: string[], video: string[] }}
 */
export function liveMediaProviders(registries, mediaCapabilityOf) {
  const standalone = registries?.backend === 'standalone'
  const of = modality => mediaProvidersOf({
    // 注册表条目 id 先归一成规格渠道 id（渠道以别名登记时，如 legacy 商汤图像的 `sensenova`）。
    [modality]: (Array.isArray(registries?.[modality]) ? registries[modality] : []).map(mediaChannelIdOf)
      .filter(id => standalone || channelSpec(id)?.kind !== 'pack'),
  }, modality, mediaCapabilityOf)
  return Object.fromEntries(MEDIA_PROVIDER_MODALITIES.map(modality => [modality, of(modality)]))
}

export function updateSettingsSnapshots(snapshots, method, payload, value) {
  const { provider, accountId, modelId, enabled } = payload
  const switchValue = method === 'provider.setEnabled' ? enabled : method.endsWith('.setEnabled') ? value?.enabled : undefined
  const change = (resource, patch) => snapshots.changed(settingsResourceKey(resource, provider), patch, typeof switchValue === 'boolean'
    ? { create: true, providerSwitch: { [provider]: switchValue } } : undefined)
  if (method === 'plan.consoleLogin' || method === 'plan.loginWithPassword') return change('plan.snapshot', previous => ({ ...previous, quota: value.quota }))
  if (method === 'plan.setKey') {
    return change('plan.snapshot', previous => ({ ...previous, hasApiKey: value.hasApiKey, catalogAvailable: false, models: [], enabledModelIds: [] }))
  }
  if (method === 'plan.setEnabled') {
    return change('plan.snapshot', previous => ({ ...previous, registerProvider: value.enabled, providerRegistered: value.providerRegistered }))
  }
  if (method === 'plan.setModelEnabled' || method === 'plan.setModelParams') {
    const patch = method === 'plan.setModelEnabled' ? { enabled: value.enabled }
      : { ...value }
    return change('plan.snapshot', previous => ({
      ...previous, models: previous.models.map(model => model.id === modelId ? { ...model, ...patch } : model),
    }))
  }
  if (method === 'plan.resetModels') {
    const ids = new Set(value.enabledModelIds)
    return change('plan.snapshot', previous => ({ ...previous, enabledModelIds: value.enabledModelIds,
      models: previous.models.map(model => ({ ...model, enabled: ids.has(model.id) })) }))
  }
  // API Key 渠道：与 plan.* 同构——乐观补丁打在投影形状上，随后后台重采集。
  if (APIKEY_METHODS.has(method)) {
    if (method === 'apikey.snapshot') return
    if (method === 'apikey.setKey') {
      return change('apikey.snapshot', previous => ({ ...previous,
        hasApiKey: value.hasApiKey, catalogSource: 'fallback', catalogError: false, models: [], balance: null, quota: null, rateLimit: null }))
    }
    if (method === 'apikey.setEnabled') {
      return change('apikey.snapshot', previous => ({ ...previous, registerProvider: value.enabled, providerRegistered: value.providerRegistered }))
    }
    if (method === 'apikey.setModelEnabled' || method === 'apikey.setModelParams') {
      const patch = method === 'apikey.setModelEnabled' ? { enabled: value.enabled } : { ...value }
      return change('apikey.snapshot', previous => ({
        ...previous, models: previous.models.map(model => model.id === modelId ? { ...model, ...patch } : model),
      }))
    }
    if (method === 'apikey.resetModels') {
      const enabledIds = new Set(value.enabledModelIds)
      return change('apikey.snapshot', previous => ({ ...previous,
        models: previous.models.map(model => ({ ...model, enabled: enabledIds.has(model.id) })) }))
    }
    if (method === 'apikey.setToolsEnabled') {
      return change('apikey.snapshot', previous => ({ ...previous, toolsEnabled: value.toolsEnabled, toolsRegistered: value.toolsRegistered }))
    }
    if (method === 'apikey.setConsoleSession' || method === 'apikey.clearConsoleSession' || method === 'apikey.consoleLogin') {
      if (method === 'apikey.consoleLogin' && value.signedIn !== true) return
      // 这份 quota 属于旧控制台会话；balance 是独立 Key 的账单，保留至下次采集。
      return change('apikey.snapshot', previous => ({ ...previous, hasConsoleSession: value.hasConsoleSession === true, consoleLoginUrl: null, quota: null }))
    }
  }
  if (MANAGED_METHODS.has(method)) {
    if (method === 'managed.snapshot' || method === 'managed.models' || method === 'managed.relayFrame' || method === 'managed.relayInput') return
    if (MANAGED_MODEL_WRITES.includes(method) || method === 'managed.refreshModels') return change('managed.models', () => value)
    if (method === 'managed.setEnabled') {
      return Promise.all([
        change('managed.snapshot', previous => ({ ...previous, enabled: value.enabled, registered: value.registered })),
        change('managed.models'),
      ])
    }
    if (method === 'managed.routeCheck' && value.routeObservation) return change('managed.snapshot', previous => ({ ...previous,
      accounts: (previous.accounts ?? []).map(row => row.id === accountId ? { ...row, routeObservation: value.routeObservation } : row),
    }))
    if (method === 'managed.logout') {
      return Promise.all([
        change('managed.snapshot', previous => ({ ...previous, accounts: (previous.accounts ?? []).filter(account => account.id !== accountId) })),
        change('managed.models'),
      ])
    }
    if (method === 'managed.login' || method === 'managed.importLocal' || method === 'managed.importCredential') {
      if (method === 'managed.login' && value?.challengeId && value?.signedIn !== true) return
      const source = method === 'managed.importLocal' ? 'local' : method === 'managed.importCredential' ? 'credential' : value?.source === 'sms' ? 'sms' : 'browser'
      return Promise.all([
        change('managed.snapshot', previous => value?.signedIn ? {
          ...previous,
          ...(typeof value.enabled === 'boolean' ? { enabled: value.enabled } : {}),
          ...(typeof value.registered === 'boolean' ? { registered: value.registered } : {}),
          accounts: managedLoginAccounts(previous.accounts, value, source),
        } : previous),
        change('managed.models'),
      ])
    }
    if (method === 'managed.updateAccount') {
      const catalogRelevant = payload?.patch?.enabled !== undefined || payload?.patch?.dataPolicyAgreed !== undefined
      return Promise.all([
        change('managed.snapshot', previous => ({
          ...previous,
          accounts: (previous.accounts ?? []).map(account => account.id === accountId ? {
            ...account, name: value.name, enabled: value.enabled,
            ...(typeof value.dataPolicyAgreed === 'boolean' ? { dataPolicyAgreed: value.dataPolicyAgreed } : {}),
          } : account),
        })),
        ...(catalogRelevant ? [change('managed.models')] : []),
      ])
    }
    if (method === 'managed.checkin' || method === 'managed.claimRewards' || method === 'managed.completeTasks') {
      return Promise.all([
        change('managed.snapshot'),
        snapshots.changed(settingsResourceKey('automation.status', 'automation')),
      ])
    }
  }
  if (AUTOMATION_METHODS.has(method)) {
    return Promise.all([
      method !== 'automation.setConfig' && snapshots.changed(settingsResourceKey('automation.status', 'automation')),
      snapshots.changed(settingsResourceKey('checkin.status', 'daily')),
    ])
  }
  if (WORKBUDDY_MODEL_WRITES.includes(method)) return change('workbuddy.models', () => value)
  // 账号开关与改名：写进索引后必须让 `workbuddy.snapshot` 失效并重采集。
  // 少了这条的表现为「停用开关回弹」——客户端写后读到的是宿主旧快照（最多 60 秒），
  // 额度药丸也仍把已停用账号算进可用集合。
  if (method === 'workbuddy.setAccountEnabled' || method === 'workbuddy.updateAccount') {
    const usage = change('workbuddy.snapshot', previous => ({ ...previous,
      accounts: (previous.accounts ?? []).map(account => account.id === accountId
        ? { ...account, enabled: value.enabled !== false, ...(typeof value.name === 'string' && value.name ? { name: value.name } : {}) }
        : account),
    }))
    return value.catalogChanged ? Promise.all([usage, change('workbuddy.models')]) : usage
  }
  if (method === 'workbuddy.setEnabled') return change('workbuddy.snapshot', previous => ({ ...previous, enabled: value.enabled }))
  if (method === 'workbuddy.logout') {
    return Promise.all([
      change('workbuddy.snapshot', previous => ({ ...previous, accounts: previous.accounts.filter(account => account.id !== accountId) })),
      change('workbuddy.models'),
    ])
  }
  if (method === 'workbuddy.login') {
    return Promise.all([
      change('workbuddy.snapshot', previous => {
        if (!value.signedIn) return previous
        const accounts = previous.accounts ?? []
        const existing = accounts.find(account => account.id === value.id)
        const optimistic = existing ? {
          ...existing,
          name: existing.name || value.accountId || existing.id,
          uid: value.uid || existing.uid || '',
          signedIn: true,
          // 重登不是采集成功。已有窗口只沿用原采样时间；属另一身份时不能带过去。
          ...(existing.uid && value.uid && existing.uid !== value.uid ? { windows: [], plan: '', updatedAt: null } : {}),
          error: existing.error || '',
        } : {
          id: value.id, name: value.accountId || value.id, uid: value.uid || '', enabled: true,
          signedIn: true, plan: '', windows: [], signIn: 'kept', updatedAt: null, error: '',
        }
        return { ...previous, accounts: existing ? accounts.map(account => account.id === value.id ? optimistic : account) : [...accounts, optimistic] }
      }),
      change('workbuddy.models'),
    ])
  }
  if (method === 'workbuddy.checkin') return change('workbuddy.snapshot')
  // ── 通用失效：规则表在 `lib/channel-specs.js` 的 `INVALIDATE_RULES` ──
  //
  // 这里只保留「乐观补丁」：把本次写的结果直接打在投影形状上，界面立刻显示新状态，
  // 随后 `changed()` 触发的后台重采集再以真实数据覆盖。**要刷新哪些资源**由规则表
  // 决定，不在这里写 if —— 新增写方法漏登记时，一致性用例会报出来。
  const rule = invalidationRule(method)
  if (rule === null) return undefined
  if (rule.whenDone === true && value?.done !== true) return undefined
  const patches = optimisticPatches(method, { provider, accountId, payload, value, enabled })
  return Promise.all(rule.resources.map(resource => change(resource, patches[resource])))
}

/**
 * 写后失效的**乐观补丁**：资源 → 投影形状的局部更新函数。
 *
 * 缺省（没有对应键）表示「只重采集、不预改」—— 多数写方法不需要预改。补丁必须
 * **幂等且只动自己那一块**：它打在已完成投影的形状上，写错字段会让界面在后台
 * 采集回来之前显示错的数据。
 */
function optimisticPatches(method, { provider, accountId, payload, value, enabled }) {
  const withoutAccount = previous => ({ accounts: (previous?.accounts ?? []).filter(account => account.id !== accountId) })
  if (method === 'provider.setEnabled') {
    return {
      'provider.status': previous => ({
        statuses: { ...previous?.statuses, [provider]: { ...previous?.statuses?.[provider], closed: !enabled } },
      }),
    }
  }
  if (method === 'model.setParams') return { 'model.params': () => value }
  if (['model.setDisabled', 'model.setAllDisabled', 'model.resetDefaults'].includes(method)) {
    const disabledModels = value?.disabledModels?.[provider] ?? value?.disabledModels ?? {}
    return {
      'model.list': previous => ({
        ...previous,
        models: (previous?.models ?? []).map(model => ({ ...model, disabled: disabledModels[model.id] === true })),
      }),
    }
  }
  if (method === 'model.clearDead') {
    const deadModels = new Set(Array.isArray(value?.deadModels) ? value.deadModels : [])
    return {
      'model.list': previous => ({
        ...previous,
        models: (previous?.models ?? []).map(model => ({ ...model, dead: deadModels.has(model.id) })),
      }),
    }
  }
  if (method === 'account.delete') {
    return {
      'account.list': withoutAccount,
      'credits.balances': previous => ({ accounts: (previous?.accounts ?? []).filter(account => account.accountId !== accountId) }),
    }
  }
  if (method === 'account.update') {
    return {
      'account.list': previous => ({
        accounts: (previous?.accounts ?? []).map(account => account.id === accountId
          ? { ...account, ...payload.patch, nickname: payload.patch.nickname?.trim() ?? account.nickname }
          : account),
      }),
    }
  }
  return {}
}
