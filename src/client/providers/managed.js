// 通用自管多账号渠道前端视图与动作工厂（供 AStudio、CodeArts 共用）。
// 新增同类渠道只需提供 5 行声明（id / title / authMethods / capabilities），不再手写 UI 或状态流。
const EMPTY_MANAGED = Object.freeze({
  enabled: false, registered: false, authMethods: [], credentialHint: '',
  accounts: [], models: [], modelSource: undefined, loginUrl: '',
})

const SOURCE_LABELS = { local: '本机导入', credential: '凭据导入', browser: '浏览器登录', sms: '短信登录' }

function contextOnlyModelRow(model, id) {
  const context = declaredContextView(model)
  const labels = context ? contextWindowTiers(context.capacity, undefined, context.exact) : []
  const selected = labels.find(tier => tier.tokens === (context?.override ?? context?.capacity))
  // 目录声明的思考深度（如 MiniMax 的 effort_options）；未选 = 服务端默认。
  const efforts = Array.isArray(model.thinkingLevels) ? model.thinkingLevels : []
  const effort = efforts.includes(model.params?.reasoningEffort) ? model.params.reasoningEffort : ''
  return {
    id: model.id, name: model.name, key: modelKey(id, model.id), enabled: model.enabled,
    toggle: [`${id}SetModelEnabled`, model.id, !model.enabled],
    defaults: context?.unavailable ? '原上下文档位已撤回，请重选'
      : [selected ? `上下文 ${selected.label}` : '', efforts.length ? `思考 ${effort ? EFFORT_LABELS[effort] || effort : '默认'}` : ''].filter(Boolean).join(' · '),
    editor: context || efforts.length ? { kind: 'context-only', context, efforts, effort, call: [`${id}SetModelParams`, model.id] } : undefined,
  }
}

// 「有问题路由」的判定集合：只有这些状态算需要重测。`unknown`（路由待核实）不算 ——
// 刚登录、还没检测过的账号也是 unknown，算进来会让新账号一出现就挂 warn。
// problemCount 与「重测异常」必须用同一份集合，否则按钮数量与列表对不上。
const ROUTE_PHASE_LABELS = Object.freeze({
  preflight: '核对目录与会话…',
  response: '等待上游响应…',
  ledger: '等待入账…',
})

const ROUTE_STATUS_LABELS = Object.freeze({
  ready: ['路由正常 · 台账已核对', 'info'],
  'catalog-missing': ['目录缺少探测模型', 'warn'],
  restricted: ['上游改路由或限制调用', 'warn'],
  forbidden: ['请求被拒', 'warn'],
  exhausted: ['积分已用尽', 'warn'],
  'rate-limited': ['上游限流', 'warn'],
  expired: ['会话已过期', 'warn'],
  'missing-credential': ['未配置登录凭据', 'warn'],
  unknown: ['路由未核实', 'info'],
})

function currentAccountRoute(state, id, account) {
  const live = state.liveRoutes?.[id]?.[account.id]
  const snapshot = managedRouteFrom(account.routeObservation, id)
  // 直播空行权威。按次报告的诊断连 unknown 也是新结论，不可拿旧受限代替；
  // 未声明该语义的自管渠道沿用原有的 unknown 合并规则。
  if (live) {
    const liveObservation = managedRouteFrom(live.routeObservation, id)
    if (liveObservation && snapshot && snapshot.checkedAt > liveObservation.checkedAt &&
      (providerCaps(id)?.routeDiagnostics || snapshot.status !== 'unknown')) return snapshot
    return liveObservation
  }
  return snapshot
}

const PROBLEM_ROUTE_STATUSES = new Set(['restricted', 'forbidden', 'expired', 'exhausted', 'rate-limited', 'catalog-missing'])

function needsRouteRecheck(state, id, account) {
  const route = currentAccountRoute(state, id, account)
  return PROBLEM_ROUTE_STATUSES.has(route?.status) || providerCaps(id)?.routeDiagnostics?.needsRecheck?.(route) === true
}

/** 路由检测视图：可检测账号、批量进度与「有问题」账号数（共享层只读，不写渠道名）。 */
function routeCheckView(state, id, current) {
  const run = state.routeChecks?.[id] ?? null
  const checkable = current.accounts.filter(account => account.signedIn && account.enabled !== false && !account.error)
  const problems = checkable.filter(account => needsRouteRecheck(state, id, account))
  const running = run?.running === true
  return {
    running,
    total: run?.total ?? checkable.length,
    done: run?.done ?? 0,
    failed: run?.failed ?? 0,
    current: running ? run?.current ?? null : null,
    checkable: checkable.map(account => account.id),
    problemCount: problems.length,
    ...(providerCaps(id)?.routeDiagnostics ? { problemSummary: `${problems.length} 个账号待重测`,
      problemAction: `重测待查账号 ${problems.length}`, checkedLabel: '已检查' } : {}),
    // 正在检测的账号：行内显示「检测中…」，避免界面看起来卡住。
    checking: running && run?.current ? run.current : null,
  }
}

function managedConnectionStatus(current) {
  const accounts = current.accounts ?? []
  const active = accounts.filter(account => account.enabled !== false)
  const connected = active.filter(account => account.signedIn).length
  return { connected, label: connected ? `已连接 ${connected} 个` : !accounts.length ? '待添加账号'
    : !active.length ? '账号已停用' : '账号需重新登录' }
}

/**
 * 构造自管渠道的客户端视图。
 *
 * `card`：是否在渠道选择器里显示卡片（默认显示）。置 `false` 用于**停用渠道**——
 * `providers/index.js` 的 `PROVIDERS` 会按 `card !== false` 过滤，于是该渠道的
 * 卡片、模型分组与轮询都不再出现。⚠️ 这个字段必须在这里**显式解构**，否则会被
 * 静默丢弃（早期 `astudio` 传了 `card: false` 却没生效，就是这个原因）。
 */
export function managedChannel({
  id, title, card = true, authMethods = ['browser'], credentialHint = '',
  checkin = false, claimRewards = false, completeTasks = false, accountLinks = [], accountNotice = '', accountSetup = '',
  // 渠道专属的界面能力声明（额度窗口/账号行的渲染差异）。合并进生成好的 caps，
  // 共享渲染层只读声明，不写 `=== 'codearts'` 这类分支。
  extraCaps = {},
}) {
  const entry = state => state.managed?.[id]
  const withEntry = (state, next) => ({ managed: { ...state.managed, [id]: next } })
  const capabilities = channelSpec(id)?.capabilities
  const hasModels = capabilities?.models !== false
  const contextOnly = capabilities?.modelParams === 'context-only'
  const canRefreshQuota = capabilities?.quota !== false
  const ephemeralLoginUrl = capabilities?.loginUserCodeOrigin || capabilities?.loginUrlEphemeral

  const provider = {
    id,
    title,
    ...(!hasModels ? { panelIds: ['accounts', 'advanced'] } : {}),
    ...card === false ? { card: false } : {},
    rpcMethods: MANAGED_METHODS,
    caps: {
      dailyReward: checkin,
      claimRewards,
      completeTasks,
      authMethods,
      // 有独立的模型设置文件（`managed-models.json`）→ 消费「默认输出上限」设置。
      defaultMaxOutput: hasModels && !contextOnly,
      ...extraCaps,
    },
    /** 该渠道的账号列表在 state 的哪个位置，由渠道自己说（共享层不猜结构）。 */
    accountsOf: state => state.managed?.[id]?.accounts ?? [],
    createActions: context => createManagedActions(provider, context),
    managedAccount: (state, accountId) => (entry(state)?.accounts ?? []).find(account => account.id === accountId),
    removeAction: `${id}Logout`,
    snapshot: {
      methods: hasModels ? ['managed.snapshot', 'managed.models'] : ['managed.snapshot'],
      keep: ['managed'],
      ready: state => entry(state)?.ready === true,
      failed: state => entry(state)?.error === true,
      readFailed: state => withEntry(state, { ...(entry(state) ?? EMPTY_MANAGED), ready: entry(state)?.ready === true, stale: true, error: true }),
      fromRead([snapshot, models], state) {
        const previous = entry(state) ?? EMPTY_MANAGED
        const { managed, stale } = managedSnapshotFrom({ ...snapshot, models: models?.models, modelSource: models?.source, policyBlocked: models?.policyBlocked }, previous, id)
        const usageAt = Number.isFinite(snapshot?.snapshot?.at) ? snapshot.snapshot.at : Date.now()
        const modelsAt = models ? (Number.isFinite(models?.snapshot?.at) ? models.snapshot.at : Date.now()) : (previous.modelsAt ?? 0)
        return withEntry(state, { ...managed, loginUrl: ephemeralLoginUrl ? '' : previous.loginUrl || managed.loginUrl, ready: true, stale: stale || snapshot?.snapshot?.stale === true, usageStale: snapshot?.snapshot?.stale === true, error: false, usageAt, modelsAt })
      },
      apply(get, state) {
        const usage = get('managed.snapshot')
        const models = hasModels ? get('managed.models') : null
        if (!usage && !models?.value) return {}
        const previous = entry(state) ?? EMPTY_MANAGED
        const usageAt = previous.usageAt ?? 0
        const modelsAt = previous.modelsAt ?? 0
        const freshUsage = usage && (!usageAt || !Number.isFinite(usage.at) || usage.at >= usageAt) ? usage : null
        const freshModels = models?.value && (!modelsAt || !Number.isFinite(models.at) || models.at >= modelsAt) ? models : null
        if (!freshUsage && !freshModels) return {}
        const { managed } = managedSnapshotFrom({
          ...(freshUsage?.value ?? previous),
          accounts: freshUsage?.value?.accounts ?? previous.accounts,
          models: freshModels?.value?.models,
          modelSource: freshModels?.value?.source,
          policyBlocked: freshModels?.value?.policyBlocked,
          loginUrl: ephemeralLoginUrl ? '' : previous.loginUrl,
        }, previous, id)
        return {
          ...withEntry(state, {
            ...managed,
            stale: freshUsage ? freshUsage.stale === true : previous.stale === true,
            usageStale: freshUsage ? freshUsage.stale === true : previous.usageStale === true,
            error: freshUsage ? (freshUsage.stale === true && !freshUsage.value) : previous.error === true,
            ready: !!freshUsage?.value || previous.ready === true,
            usageAt: freshUsage ? freshUsage.at : usageAt,
            modelsAt: freshModels ? freshModels.at : modelsAt,
          }),
          ...(freshUsage && state.provider === id ? { loading: false } : {}),
        }
      },
    },
    statusFrom(state) {
      const current = entry(state)
      if (!current?.ready && !(current?.accounts?.length)) return null
      const accounts = current.accounts ?? []
      const { connected: signedIn, label: connectionLabel } = managedConnectionStatus(current)
      if (!hasModels) return {
        accounts: signedIn, totalAccounts: accounts.length, label: connectionLabel,
        cardMeta: `${accounts.length} 账号${checkin ? ' · 签到' : ''}`, tone: signedIn ? 'success' : 'warn',
      }
      const closed = current.enabled === false
      const label = closed ? '渠道已关闭' : signedIn ? (current.registered ? '渠道运行中' : '已连接 · 待注册') : connectionLabel
      return {
        closed,
        accounts: signedIn,
        totalAccounts: accounts.length,
        models: (current.models ?? []).length,
        label,
        tone: !closed && current.registered && signedIn && !accounts.some(account => account.error && account.error !== 'upstream_error') ? 'success' : 'warn',
      }
    },
    accounts(state) {
      const current = entry(state) ?? EMPTY_MANAGED
      const windowsAsCredits = extraCaps.quotaAccount?.windowsAsCredits === true
      const summaryEchoWindows = new Set(extraCaps.quotaAccount?.summaryEchoWindows ?? [])
      // 宿主快照可以收窄当前登录方式，不能添加此渠道不支持的导入入口。
      const methods = current.authMethods?.length ? authMethods.filter(method => current.authMethods.includes(method)) : authMethods
      // 浏览器转接渠道：短信只是备用入口，画面面板不能被短信表单声明压掉。
      const relayCapable = capabilities?.relayLogin === true
      // 画面只认**归属本卡**的帧：切走立即隐藏，切回仍在；没有转接能力的卡不接收画面。
      const relayFrame = relayCapable ? relayFrameFor(state, id) : null
      // 设备授权的链接和公开手输码属于这一次登录，不来自账号/卡片快照。
      // 长轮询登录（Loomy 短信人机验证）使用非阻塞 pending：只锁重复提交，
      // 不锁整页；因此这里按登录状态本身判断，不能再用 pending 作为链接/取消按钮的显示条件。
      const deviceLogin = state.login?.provider === id ? state.login : null
      // 同时声明短信表单与一次性登录页的渠道（QuWork 转接页）两者都要能显示：
      // 短信表单压掉链接的前提是「该渠道只有短信一条路」。
      const loginUrl = extraCaps.websiteSms && !ephemeralLoginUrl ? '' : ephemeralLoginUrl ? deviceLogin?.url : current.loginUrl
      // 非临时 URL（CodeArts / 千问办公）只写 entry.loginUrl，按本渠道登录 pending
      // 也能暴露取消；动作层只终止当前渠道的 activeLogin controller。
      const loginCancellable = deviceLogin || state.pending?.[`login:${id}`] === true
      const detailsOnly = extraCaps.quotaAccount?.windowDetailsOnly === true
      // 套餐百分比不能与辅助积分相加，也不能算成临时/永久积分包。
      const pool = extraCaps.accountQuotaView ? null : summarizePoolCredits(
        current.accounts
          .filter(account => account.enabled !== false && account.signedIn && (windowsAsCredits || account.balance !== null))
          .map(account => ({
            amount: account.balance,
            unit: account.unit || '积分',
            packages: windowsAsCredits
              ? account.windows
              : account.windows.filter(w => !summaryEchoWindows.has(w.name)),
          })),
        id,
      )
      return {
        ready: current.ready === true || current.accounts.length > 0,
        failed: current.error === true,
        canRefreshQuota,
        notice: accountNotice,
        emptyText: accountSetup,
        relay: relayFrame?.image ? { ...relayFrame, inputCall: [`${id}RelayInput`, relayFrame.session], cancelCall: [`${id}CancelLogin`, relayFrame.session] } : null,
        poolSummary: pool?.known ? `总计 ${pool.summary}` : '',
        autoCheckin: checkin ? automationEffective(state, id, 'autoCheckin') : undefined,
        // 路由检测（只有声明 `routeCheck` 的渠道会用到）：批量入口 + 实时进度。
        routeCheck: extraCaps.routeCheck ? routeCheckView(state, id, current) : undefined,
        quotaRefresh: extraCaps.routeCheck ? state.quotaRefresh?.[id] : undefined,
        login: loginUrl ? { url: loginUrl, userCode: deviceLogin?.userCode, canCopy: true,
          cancel: loginCancellable ? [`${id}CancelLogin`, ...(deviceLogin?.session ? [deviceLogin.session] : [])] : null } : null,
        importForm: methods.includes('credential') ? {
          hint: current.credentialHint || credentialHint,
          call: [`${id}ImportCredential`],
        } : null,
        smsForm: methods.includes('sms') ? {
          call: [`${id}SmsLogin`], cancel: [`${id}CancelSmsLogin`], website: extraCaps.websiteSms,
        } : null,
        actions: [
          methods.includes('local') && { label: '导入本机登录', call: [`${id}ImportLocal`], primary: !methods.includes('browser') },
          methods.includes('browser') && { label: '浏览器登录', call: [`${id}Login`], primary: true },
          methods.includes('sms') && { label: '短信登录', call: ['toggleSmsForm', id], primary: !methods.includes('browser') },
          methods.includes('credential') && { label: '粘贴凭据', call: ['toggleImportForm', id] },
          ...accountLinks,
        ],
        rows: current.accounts.map(account => {
          const name = account.name || account.uid || account.id
          // 纯余额窗口（无上限、剩余恰等于账号余额）只是把余额行又说一遍，不单独成条。
          const scoped = extraCaps.accountQuotaView?.(account)
          const shownWindows = scoped ? [] : detailsOnly ? account.windows : account.windows.filter(window => !isBalanceEchoWindow(window, account.balance))
          const windows = scoped?.details ?? shownWindows.map(window => quotaWindow(window, extraCaps.quotaWindow, !canRefreshQuota))
          const remaining = windows.map(window => window.fraction).filter(Number.isFinite)
          const lowest = !detailsOnly && remaining.length ? Math.min(...remaining) : null
          const confirmation = state.pendingDelete?.accountId === account.id && state.pendingDelete.provider === id
          const ck = checkin ? checkinEntry(state, id, account.id) : null
          const rw = claimRewards ? taskEntry(state, id, 'claimRewards', account.id) : null
          const tw = completeTasks ? taskEntry(state, id, 'completeTasks', account.id) : null
          // 已完成的动作按钮不再出现（状态已在标签里）；今天不能重试的按钮留着并写明原因。
          const checkinAction = checkinActionState(ck)
          const rewardAction = taskActionState(rw)
          const taskAction = taskActionState(tw)
          const routeRun = extraCaps.routeCheck && state.routeChecks?.[id]?.running ? state.routeChecks[id] : null
          const routeChecking = routeRun?.current === account.id
          const routeQueued = routeRun?.queued?.includes(account.id) === true
          const phase = extraCaps.routeCheck && account.enabled !== false && state.liveRoutes?.[id]?.[account.id]?.phase
          const phaseLabel = ROUTE_PHASE_LABELS[phase]
          const routeObservation = currentAccountRoute(state, id, account)
          const diagnostic = routeObservation && extraCaps.routeDiagnostics?.view(routeObservation, state, id)
          const routeTag = diagnostic?.tag ?? (routeObservation && ROUTE_STATUS_LABELS[routeObservation.status])
          const routeNote = diagnostic ? diagnostic.note : routeObservation?.servedModel && `实际服务 ${routeObservation.servedModel}`
          // 标签只留结论。来源和请求型号来自同一次观察，检测中不拿上轮副行充当本轮证据。
          const showRoute = !phaseLabel && !routeChecking && !routeQueued
          const quotaState = extraCaps.routeCheck ? state.quotaRefresh?.[id] : undefined
          const quotaRefreshing = quotaState?.running && account.enabled !== false
          // 不可主动查询不等于余额为零。已有快照读数优先，空态也不承诺稍后更新。
          const windowValue = windows.find(window => window.value)?.value
          const noQuotaReading = !canRefreshQuota && account.balance === null && !windowValue
          const metric = scoped ? { value: scoped.summary, ...(lowest !== null ? { fraction: lowest } : {}) } : account.balance !== null
            ? { value: account.balance, unit: account.unit || '积分' }
            : percentMetric(lowest)
              ?? { value: canRefreshQuota ? (account.error ? '—' : '额度待更新') : (windowValue || '不提供额度查询') }
          return {
            id: account.id,
            name,
            enabled: account.enabled !== false,
              enabledLabel: !hasModels ? '启用账号' : undefined,
              toggle: [`${id}UpdateAccount`, account.id, name, account.enabled === false],
              updatedAt: account.updatedAt,
              updatedLabel: extraCaps.accountUpdatedLabel,
              ...(showRoute && diagnostic ? { checkedAt: routeObservation.checkedAt } : {}),
              note: current.policyBlocked?.includes(account.id)
                ? (account.dataPolicyAgreed ? '上次目录请求被拒，已勾选同意。刷新后仍失败可核对官方授权' : '目录请求被拒，服务端要求同意数据使用政策')
                : ck?.actionRequired && extraCaps.checkinActionNote ? extraCaps.checkinActionNote
                : showRoute && routeTag ? routeNote : undefined,
            tags: [
               account.plan && [account.plan, 'info'],
               account.source && SOURCE_LABELS[account.source] && [SOURCE_LABELS[account.source]],
              account.enabled === false && ['已停用'],
               !account.signedIn && ['凭据失效', 'warn'],
              // `no_web_session` 不是故障：账号能推理，只是没有网页会话因而读不到积分。
              // 按 info 呈现原因，不要挂 warn（那会让用户以为账号坏了）。
              account.error === 'no_web_session' && ['仅推理 Token · 不读积分', 'info'],
                !noQuotaReading && account.error && account.error !== 'no_web_session' && [(account.windows.length || account.balance !== null) ? '上次额度' : '读取失败', 'warn'],
                !noQuotaReading && !account.error && (current.usageStale || account.stale === true) && [(account.windows.length || account.balance !== null) ? '上次额度' : '读取失败', 'warn'],
              ck?.tag,
              rw?.tag,
              quotaRefreshing && ['正在读取额度…', 'info'],
              (phaseLabel || routeChecking) && !routeQueued && [phaseLabel ?? '核对目录与会话…', 'info'],
              routeQueued && ['等待检测', 'info'],
              ...(showRoute ? extraCaps.accountTags?.({ ...account, routeObservation }) ?? (routeTag ? [routeTag] : []) : []),
            ],
             metric,
            groups: [...(scoped ? ['套餐额度', '账号辅助信息'].map((title, index) => ({ title,
              items: scoped.details.filter(d => (d.primary === false) === (index === 1)).map(d => ({ ...d,
                notes: [d.note, d.reset && `重置 ${displayTime(d.reset)}`].filter(Boolean) })),
            })).filter(g => g.items.length) : shownWindows.length ? [{
              title: windowsAsCredits ? '额度包' : '额度窗口',
              items: shownWindows.map(window => quotaWindowItem(window, extraCaps.quotaWindow, !canRefreshQuota)),
            }] : []), ...(extraCaps.accountGroups?.(account) ?? [])],
            consent: capabilities?.dataPolicyConsent ? {
              label: `我同意${title}的数据使用政策`,
              checked: account.dataPolicyAgreed === true,
              call: [`${id}SetDataPolicy`, account.id],
            } : undefined,
            form: { kind: 'account', account: { id: account.id, nickname: name, enabled: account.enabled !== false }, call: [`${id}UpdateAccount`] },
            // 行内快捷：只放「这一刻最该点的一步」。已签到不再出现；结果未确认时换成只读核实
            // （核实不会重放提交），不让用户对着一个灰按钮猜原因。
            quick: [
              checkin && account.signedIn && account.enabled !== false && !checkinAction.hidden && {
                label: checkinAction.label, accessible: `为 ${name} ${checkinAction.label}`, call: [`${id}Checkin`, account.id],
                disabled: checkinAction.disabled, title: checkinAction.reason, quick: true,
              },
              checkin && account.signedIn && account.enabled !== false && checkinAction.disabled && !checkinAction.rejected && {
                label: '查询状态', accessible: `查询 ${name} 的签到状态`, quick: true,
                call: ['queryAutomationTask', id, 'checkin', account.id], scope: taskScope(id, 'checkin'),
              },
            ],
            actions: [
              ...(current.policyBlocked?.includes(account.id) ? [{
                label: '刷新目录', call: [`${id}RefreshModels`], scope: `models:${id}`,
              }] : []),
               extraCaps.routeCheck && account.signedIn && account.enabled !== false && {
                 label: routeChecking ? '检测中…' : routeQueued ? '等待检测' : '检测路由',
                 call: [`${id}RouteCheck`, account.id],
                 disabled: routeRun !== null,
                 title: routeRun !== null ? '正在检测其它账号，轮到这一行时自动开始。' : undefined,
               },
              // 上游要求人机验证（actionRequired）且渠道声明了官网领取地址：给出打开浏览器的入口。
               // 能力驱动、不按渠道名分支；有官网回执的渠道可在刷新额度时只读确认，不再领取。
              checkin && ck?.actionRequired && extraCaps.checkinHelpUrl && account.signedIn && account.enabled !== false && {
                label: '去官网领取', href: extraCaps.checkinHelpUrl, accessible: `到官网为 ${name} 完成人机验证并领取每日积分`,
              },
               claimRewards && account.signedIn && account.enabled !== false && !rewardAction.hidden && {
                 label: '领奖励', accessible: `为 ${name} 领取奖励`, call: [`${id}ClaimRewards`, account.id],
                 disabled: rewardAction.disabled, title: rewardAction.reason,
               },
               completeTasks && account.signedIn && account.enabled !== false && !taskAction.hidden && {
                 label: '执行任务', accessible: `为 ${name} 执行任务`, call: [`${id}CompleteTasks`, account.id],
                 disabled: taskAction.disabled, title: taskAction.reason,
               },
              { label: '移除账号', accessible: `移除 ${name}`, call: ['requestDelete', account.id], danger: true },
            ],
            confirmation: confirmation ? {
              label: `移除「${name}」？凭据与签到记录将一并清除。`,
              confirmLabel: '移除',
              call: ['confirmDelete', state.pendingDelete],
              cancel: ['cancelDelete'],
            } : null,
          }
        }),
      }
    },
    models(state) {
      const current = entry(state) ?? EMPTY_MANAGED
      const models = current.models ?? []
      const blocked = current.accounts.filter(account => current.policyBlocked?.includes(account.id))
      const emptyText = !models.length && current.ready && extraCaps.emptyCatalog?.(current)
      return {
        groups: [{
          id,
          source: emptyText && current.modelSource === 'fallback' ? undefined : current.modelSource,
          ...(emptyText ? { emptyText } : {}),
          notice: blocked.length
            ? `${title}要求确认数据使用政策，以下账号上次获取目录被拒。${blocked.map(a => a.name || a.id).join('、')}`
            : extraCaps.modelNotice,
          hint: blocked.length ? { label: '管理账号', panel: 'accounts' } : accountSetup && current.ready && !current.error && !current.stale && !current.accounts.length
            ? { label: '添加账号', panel: 'accounts' } : undefined,
          retry: [`${id}RefreshModels`],
          actions: [
            { label: '刷新目录', call: [`${id}RefreshModels`] },
            { label: '恢复推荐', call: [`${id}ResetModels`], disabled: !models.length, title: models.length ? undefined : '当前没有可恢复的模型。' },
          ],
          rows: models.map(model => contextOnly ? contextOnlyModelRow(model, id) : ({
            ...model,
            key: modelKey(id, model.id),
            toggle: [`${id}SetModelEnabled`, model.id, !model.enabled],
            defaults: model.maxInputLength && model.maxInputLength < model.contextWindow
              ? [baseModelSummary(model), `输入上限 ${formatTokens(model.maxInputLength)}`].filter(Boolean).join(' · ')
              // 「目录输出」按能力声明显示（CodeArts 网关硬上限、QuWork 默认预算收口都会
              // 让目录允许值高于默认值），不按渠道名分支。
              : extraCaps.catalogOutputHint ? [baseModelSummary(model),
              model.output > 0 && model.output !== model.defaultMaxOutputLength ? `目录输出 ${formatTokens(model.output)}` : ''].filter(Boolean).join(' · ')
              : baseModelSummary(model),
            tags: [model.rate ? [model.rate.label, model.rate.tone] : model.free && ['免费', 'success']],
            editor: { kind: 'numeric', call: [`${id}SetModelParams`, model.id] },
          })),
        }],
      }
    },
    channel(state) {
      const current = entry(state) ?? EMPTY_MANAGED
      const { connected, label } = managedConnectionStatus(current)
      return [
        ...(hasModels ? [{
          id: 'models', name: '模型提供方',
          providerSwitch: true,
          enabled: current.ready || entry(state) ? current.enabled === true : undefined,
          toggle: [`${id}SetEnabled`, current.enabled !== true],
           tags: [current.enabled !== false && current.accounts.some(a => a.signedIn && a.enabled !== false) && !current.registered && ['待注册', 'warn']],
        }] : []),
        {
          id: 'accounts', name: '账号连接',
          tags: [[current.ready || current.accounts.length ? label : '待读取', connected ? 'success' : undefined]],
          actions: [{ label: '管理账号', panel: 'accounts' }],
        },
      ]
    },
  }
  return provider
}

function createManagedActions(provider, { getState, isDisposed, hasSnapshots, request, publish, mutate, loadManaged, loginUrlTimers, writes, persistCards, runRouteChecks, cancelRouteChecks }) {
  const { id, title } = provider
  const capabilities = channelSpec(id)?.capabilities
  const deviceOrigin = capabilities?.loginUserCodeOrigin
  const ephemeralLoginUrl = deviceOrigin || capabilities?.loginUrlEphemeral
  let activeLogin = null
  let activeLoginFlow = ''
  // 转接会话按「渠道 + 登录代次」归属：每次转接登录换一个代次，帧、输入与取消都只认当前代次。
  // 旧会话的迟到帧 / 收尾不得覆盖或清空新会话的画面。
  let relayGeneration = 0
  let activeRelaySession = null
  const relayOwned = session => activeRelaySession !== null && activeRelaySession.provider === id && activeRelaySession.session === session
  const clearDeviceLogin = () => { if (getState().login?.provider === id) publish({ login: null }) }
  const entry = state => state.managed?.[id] ?? EMPTY_MANAGED
  const patchEntry = update => {
    const state = getState()
    const current = state.managed?.[id] ?? EMPTY_MANAGED
    publish({ managed: { ...state.managed, [id]: update(current) } })
    persistCards?.()
  }
  const refreshCatalogOnly = async () => {
    try {
      const value = await request('managed.models', { provider: id })
      if (!Array.isArray(value?.models)) return false
      patchEntry(cur => ({
        ...cur,
        models: workbuddyModelsFrom(value.models),
        modelSource: ['remote', 'cached', 'fallback'].includes(value.source) ? value.source : cur.modelSource,
        ...(capabilities?.dataPolicyConsent ? { policyBlocked: Array.isArray(value.policyBlocked) ? value.policyBlocked.slice(0, 16) : [] } : {}),
      }))
      return true
    } catch {
      return false
    }
  }
  const saveModels = (method, payload, message) => mutate(method, { provider: id, ...payload }, {
    refresh: false,
    scope: `models:${id}`,
    message,
    result(value) {
      if (Array.isArray(value?.models)) {
        patchEntry(cur => ({
          ...cur, models: workbuddyModelsFrom(value.models), modelSource: value.source || cur.modelSource,
          ...(capabilities?.dataPolicyConsent && Array.isArray(value.policyBlocked) ? { policyBlocked: value.policyBlocked } : {}),
        }))
      }
    },
  })
  const applyLoginResult = (value, source) => {
    if (value?.signedIn === true && value.id) {
      patchEntry(cur => ({
        ...cur,
        ready: true,
        enabled: typeof value.enabled === 'boolean' ? value.enabled : cur.enabled,
        registered: typeof value.registered === 'boolean' ? value.registered : cur.registered,
        accounts: managedLoginAccounts(cur.accounts, value, value.source === 'sms' ? 'sms' : source),
      }))
    }
  }
  const runLogin = (payload, options) => {
    if (activeLogin) return Promise.resolve(null)
    const controller = new AbortController()
    activeLogin = controller
    activeLoginFlow = options.flow === 'sms' ? 'sms' : 'browser'
    writes.add(controller)
    if (ephemeralLoginUrl) controller.signal.addEventListener('abort', clearDeviceLogin, { once: true })
    const loginOptions = { scope: `login:${id}`, controller, ...options }
    const login = mutate('managed.login', { provider: id, ...payload }, loginOptions)
    const polling = options.pollUrl !== false
    let timer = null
    const fetchUrl = async () => {
      if (!polling || controller.signal.aborted || getState().provider !== id) return
      try {
        const value = await request('managed.snapshot', { provider: id, ...(ephemeralLoginUrl || hasSnapshots() ? { localOnly: true } : {}) }, controller.signal)
        if (!polling || controller.signal.aborted || isDisposed() || getState().provider !== id) return
        const loginUrl = safeLoginUrl(value?.loginUrl, deviceOrigin)
        if (ephemeralLoginUrl) {
          const userCode = publicLoginUserCode(deviceOrigin, loginUrl, value?.loginUserCode)
          publish({ login: { provider: id, url: loginUrl, userCode, ...(isRelay ? { session: relaySession } : {}) } })
        } else patchEntry(cur => ({ ...cur, loginUrl }))
      } catch { if (ephemeralLoginUrl && activeLogin === controller) clearDeviceLogin() }
    }
    const schedule = (delay = 1000) => {
      if (!polling || controller.signal.aborted || isDisposed() || typeof setTimeout !== 'function' || typeof clearTimeout !== 'function') return
      timer = setTimeout(async () => {
        loginUrlTimers.delete(timer)
        timer = null
        await fetchUrl()
        schedule(1000)
      }, delay)
      loginUrlTimers.add(timer)
    }
    if (polling) schedule(250)
    // 浏览器转接：轮询画面帧，发布到 state.relay 供面板渲染。
    const isRelay = options.relay === true
    const relaySession = isRelay ? ++relayGeneration : 0
    if (isRelay) activeRelaySession = { provider: id, session: relaySession }
    let relayTimer = null
    const fetchFrame = async () => {
      if (!isRelay || controller.signal.aborted || isDisposed() || getState().provider !== id) return
      try {
        const frame = await request('managed.relayFrame', { provider: id }, controller.signal)
        // 只发布**本代次**的帧：切走期间不写（切回仍显示最后一帧），旧会话的迟到帧不覆盖新会话。
        if (!controller.signal.aborted && !isDisposed() && getState().provider === id && relayOwned(relaySession)) {
          publish({ relay: frame?.image ? { ...frame, provider: id, session: relaySession } : null })
        }
      } catch {}
    }
    const scheduleRelay = (delay = 500) => {
      if (!isRelay || controller.signal.aborted || isDisposed() || typeof setTimeout !== 'function') return
      relayTimer = setTimeout(async () => {
        loginUrlTimers.delete(relayTimer)
        relayTimer = null
        await fetchFrame()
        scheduleRelay(400)
      }, delay)
      loginUrlTimers.add(relayTimer)
    }
    if (isRelay) scheduleRelay(800)
    return login.finally(() => {
      if (activeLogin === controller) {
        activeLogin = null
        activeLoginFlow = ''
      }
      controller.abort()
      writes.delete(controller)
      if (timer !== null) { clearTimeout(timer); loginUrlTimers.delete(timer) }
      if (relayTimer !== null) { clearTimeout(relayTimer); loginUrlTimers.delete(relayTimer) }
      // 只清自己这一代：旧请求收尾不能清空新会话的画面。
      if (isRelay && !isDisposed() && relayOwned(relaySession)) { activeRelaySession = null; publish({ relay: null }) }
      if (ephemeralLoginUrl) clearDeviceLogin()
      else if (!isDisposed()) patchEntry(cur => ({ ...cur, loginUrl: '' }))
    })
  }
  return {
    [`${id}SetModelEnabled`](modelId, enabled) {
      return saveModels('managed.setModelEnabled', { modelId, enabled }, '模型开关已保存。')
    },
    [`${id}SetModelParams`](modelId, params) {
      return saveModels('managed.setModelParams', { modelId, params }, '模型参数已保存。')
    },
    [`${id}ResetModels`]() {
      return saveModels('managed.resetModels', {}, '已恢复推荐模型。')
    },
    [`${id}RefreshModels`]() {
      return saveModels('managed.refreshModels', {}, value =>
        value?.policyBlocked?.length ? '有账号的目录请求被拒，请检查数据使用政策选项。'
          : provider.caps.emptyCatalog && !value?.models?.length ? provider.caps.emptyCatalog(entry(getState()))
          : value?.source === 'cached' ? '目录未完全更新，显示上次结果。'
          : value?.source === 'fallback' ? '未取得账号目录，显示内置目录。' : '模型目录已刷新。')
    },
    [`${id}SetEnabled`](enabled) {
      return mutate('managed.setEnabled', { provider: id, enabled: enabled === true }, {
        refresh: false,
        scope: `channel:${id}`,
        progress: enabled ? `正在启用 ${title}…` : `正在关闭 ${title}…`,
        message: enabled ? `${title} 模型提供方已启用。` : `${title} 模型提供方已关闭。`,
        async result(value) {
          patchEntry(cur => ({ ...cur, enabled: value?.enabled !== false, registered: value?.registered === true }))
          await refreshCatalogOnly()
        },
      })
    },
    [`${id}CancelLogin`](session) {
      // 检查的是发出事件的画面，而非重新读取当前位置来猜测事件归属。
      if (session !== undefined && (!relayOwned(session) || getState().provider !== id)) return
      if (activeRelaySession) {
        activeRelaySession = null
        if (!isDisposed() && relayFrameFor(getState(), id)) publish({ relay: null })
      }
      activeLogin?.abort()
    },
    [`${id}RelayInput`](session, event) {
      const state = getState()
      return state.provider === id && relayOwned(session) && relayFrameFor(state, id)?.session === session
        ? request('managed.relayInput', { ...event, provider: id }, activeLogin.signal).catch(() => ({ ok: false }))
        : Promise.resolve({ ok: false })
    },
    // 短信表单可能只是空着打开；取消不能误终止同渠道正在进行的浏览器授权。
    [`${id}CancelSmsLogin`]() { if (activeLoginFlow === 'sms') activeLogin?.abort() },
    [`${id}Login`]() {
      const relay = capabilities?.relayLogin === true
      // 转接登录由用户在浏览里完成，界面不能整体锁死，也不能等登录结束才刷新——
      // 否则「打开登录页」按钮永远不会出现。
      return runLogin({}, {
        flow: 'browser',
        ...(relay ? { blocking: false, pollUrl: true, relay: true } : {}),
        progress: relay ? `正在启动 ${title} 登录转接…` : `正在打开 ${title} 浏览器登录…`,
        message: value => value?.signedIn === true ? `已添加 ${title} 账号。` : provider.caps.loginFailure || `${title} 登录未完成，请重试。`,
        failure: provider.caps.loginFailure,
        result: value => applyLoginResult(value, 'browser'),
      })
    },
    [`${id}SmsLogin`](input) {
      const sms = input && typeof input === 'object' ? input : {}
      const website = provider.caps.websiteSms
      const issue = website && websiteSmsError(sms)
      if (issue) {
        publish({ notice: issue })
        return Promise.resolve(false)
      }
      const complete = !!website || typeof sms.code === 'string'
      const payload = website
        ? { sms: { phone: sms.phone, code: sms.code, agreed: sms.agreed } }
        : complete
          ? { sms: { challengeId: text(sms.challengeId, 64), code: text(sms.code, 16) } }
          : { sms: { phone: text(sms.phone, 32) } }
      return runLogin(payload, {
        flow: 'sms',
        returnResult: true,
        pollUrl: !complete,
        // 获取验证码需要等待用户在浏览器完成人机验证，后台轮询即可；使用非阻塞
        // pending 只锁重复提交，不锁整页，「打开登录页」和「取消」保持可点。
        // 提交验证码是短请求，仍按普通阻塞处理。
        ...(!complete ? { blocking: false } : {}),
        progress: complete ? `正在验证 ${title} 短信验证码…` : `正在获取 ${title} 短信验证码…`,
        message: value => value?.signedIn === true ? `已添加 ${title} 账号。`
          : !website && value?.challengeId ? '验证码已发送，请查收短信。'
            : provider.caps.loginFailure || `${title} 登录未完成，请重试。`,
        failure: provider.caps.loginFailure,
        result: value => applyLoginResult(value, 'sms'),
      })
    },
    [`${id}ImportLocal`]() {
      return mutate('managed.importLocal', { provider: id }, {
        scope: `login:${id}`,
        progress: `正在读取本机 ${title} 登录态…`,
        message: value => value?.signedIn ? `已导入本机 ${title} 账号。` : `未检测到本机 ${title} 登录态。`,
        result: value => applyLoginResult(value, 'local'),
      })
    },
    [`${id}ImportCredential`](credential) {
      if (typeof credential !== 'string' || !credential.trim()) {
        publish({ notice: '请输入凭据内容。' })
        return Promise.resolve(false)
      }
      return mutate('managed.importCredential', { provider: id, credential: credential.trim() }, {
        scope: `login:${id}`,
        progress: `正在验证 ${title} 凭据…`,
        message: `已导入 ${title} 账号。`,
        result: value => applyLoginResult(value, 'credential'),
      })
    },
    [`${id}SetDataPolicy`](accountId, dataPolicyAgreed) {
      if (!capabilities?.dataPolicyConsent || typeof dataPolicyAgreed !== 'boolean') return Promise.resolve(false)
      return mutate('managed.updateAccount', { provider: id, accountId, patch: { dataPolicyAgreed } }, {
        refresh: false,
        scope: `account:${accountId}`,
        message: dataPolicyAgreed ? '已同意此账号的数据使用政策。' : '已取消同意，后续请求不再声明同意。',
        failure: '数据使用偏好保存失败，请刷新核对后重试。',
        async result(value) {
          if (value?.id !== accountId || value.dataPolicyAgreed !== dataPolicyAgreed) throw new Error('未确认数据使用偏好')
          patchEntry(cur => ({
            ...cur, accounts: cur.accounts.map(a => a.id === accountId ? { ...a, dataPolicyAgreed } : a),
          }))
          await refreshCatalogOnly()
        },
      })
    },
    [`${id}UpdateAccount`](accountId, nickname, enabled) {
      if (typeof nickname !== 'string' || !nickname.trim() || [...nickname.trim()].length > 80) {
        publish({ notice: '请填写 1–80 个字的账号备注。' })
        return Promise.resolve(false)
      }
      const current = entry(getState()).accounts.find(account => account.id === accountId)
      const enabledChanged = current !== undefined && current.enabled !== (enabled !== false)
      return mutate('managed.updateAccount', { provider: id, accountId, patch: { nickname: nickname.trim(), enabled: enabled !== false } }, {
        refresh: false,
        scope: `account:${accountId}`,
        message: '账号设置已保存。',
        async result(value) {
          patchEntry(cur => ({
            ...cur,
            accounts: cur.accounts.map(a => a.id === accountId ? { ...a, name: value?.name ?? nickname.trim(), enabled: typeof value?.enabled === 'boolean' ? value.enabled : enabled !== false } : a),
          }))
          if (enabledChanged) await refreshCatalogOnly()
        },
      })
    },
    [`${id}Logout`](accountId) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      return mutate('managed.logout', { provider: id, accountId }, {
        scope: `account:${accountId}`,
        message: `已移除该 ${title} 账号。`,
      })
    },
    [`${id}RouteCheck`](accountId) {
      return runRouteChecks(id, [accountId])
    },
    // 一键检测全部可检测账号（串行，逐个发布进度）。
    [`${id}RouteCheckAll`]() {
      const run = getState().routeChecks?.[id]
      if (run?.running) { publish({ notice: '检测正在进行。' }); return Promise.resolve(false) }
      const ids = (entry(getState())?.accounts ?? [])
        .filter(account => account.signedIn && account.enabled !== false && !account.error).map(account => account.id)
      if (!ids.length) { publish({ notice: '没有可检测的账号。' }); return Promise.resolve(false) }
      return runRouteChecks(id, ids)
    },
    // 只重测已标明值得再查的账号，和批量工具条显示的数量使用同一谓词。
    [`${id}RouteCheckProblems`]() {
      const run = getState().routeChecks?.[id]
      if (run?.running) { publish({ notice: '检测正在进行。' }); return Promise.resolve(false) }
      const ids = (entry(getState())?.accounts ?? [])
        .filter(account => account.signedIn && account.enabled !== false && !account.error
          && needsRouteRecheck(getState(), id, account))
        .map(account => account.id)
      if (!ids.length) { publish({ notice: '没有需要重测的账号。' }); return Promise.resolve(false) }
      return runRouteChecks(id, ids)
    },
    [`${id}RouteCheckCancel`]() { cancelRouteChecks(id) },
    [`${id}Checkin`](accountId) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      return mutate('managed.checkin', { provider: id, accountId }, {
        refresh: false,
        scope: `account:${accountId}`,
        progress: '正在签到领取当日积分…',
        message: value => {
          const outcome = text(value?.outcome, 40)
          const evidence = checkinEvidenceLabel(value?.pendingReason, outcome)
          if (evidence) return `${evidence}。`
          if (value?.actionRequired === true) return provider.caps?.checkinVerificationNotice ?? '每日积分需要到官网完成安全验证后领取。'
          if (value?.rejected === true) return '该账号无权限领取每日积分（账号风控或活动已结束），无需重试。'
          if (outcome === 'claimed') return `签到成功${typeof value?.credit === 'number' ? `，领取 ${value.credit} 积分` : ''}。`
          if (outcome === 'done' || outcome === 'already-claimed') return '今日已签到。'
            if (outcome === 'inactive') return provider.caps?.checkinLabels?.inactive ?? '今日签到活动未开启。'
          if (outcome === 'ineligible') return '当前账号暂不支持签到。'
          if (outcome === 'pending') return '签到待确认。'
          return '签到未完成。'
        },
        async result() { if (getState().provider === id) await loadManaged(id) },
      })
    },
    [`${id}ClaimRewards`](accountId) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      return mutate('managed.claimRewards', { provider: id, accountId }, {
        refresh: false,
        scope: `account:${accountId}`,
        progress: '正在领取可领奖励…',
        message: value => {
          if (value?.kind === 'claimed') return `领取成功${typeof value?.points === 'number' ? `，获得 ${value.points} 积分` : ''}。`
          if (value?.kind === 'done' || value?.kind === 'empty') return '当前无可领奖励。'
          return '奖励领取未完成。'
        },
        async result() { if (getState().provider === id) await loadManaged(id) },
      })
    },
    [`${id}CompleteTasks`](accountId) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      return mutate('managed.completeTasks', { provider: id, accountId }, {
        refresh: false,
        scope: `account:${accountId}`,
        progress: '正在执行平台任务…',
        message: value => {
          if (value?.kind === 'completed') return `已完成 ${value?.completed ?? 1} 项任务。`
          if (value?.kind === 'done' || value?.kind === 'empty') return '今日任务均已完成。'
          return '任务执行未完成。'
        },
        async result() { if (getState().provider === id) await loadManaged(id) },
      })
    },
  }
}
