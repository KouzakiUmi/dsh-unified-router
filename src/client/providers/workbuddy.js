// 模型负载（上游 `POST /v2/chat/busy` 的 `busy_level`）→ 徽标文案与色调。
// 与 dsh-connect-workbuddy 的 `busy-icon.tsx` 同词表：绿→黄→橙→红→灰。
// `unknown` 不挂徽标：上游答了但读不懂，给不出可行动的信息。
const BUDDY_BUSY_TAGS = Object.freeze({
  idle: ['空闲', 'success'],
  normal: ['正常', 'info'],
  busy: ['轻微拥堵', 'warn'],
  congested: ['极度拥堵', 'warn'],
  unavailable: ['不可用', 'warn'],
})

function workbuddyPoolSummary(accounts) {
  const pool = summarizePoolCredits(
    (accounts ?? []).filter(account => account?.signedIn && account.enabled !== false)
      .map(account => workbuddyAccountCredits(account.windows) ?? { amount: null, unit: '积分' }),
    workbuddy.id,
  )
  return pool.known ? `总计 ${pool.summary}` : ''
}

// 一次正常的额度读取必须给出账号行，或者明确核实了索引与迁移记录均无账号。
// 未确认的空表（含旧宿主缓存）也不能盖掉浏览器已有的行。
function workbuddyAccountsKnown(value) {
  return Array.isArray(value?.accounts) && (value.accounts.length > 0 || value.accountsEmptyConfirmed === true)
}

export const workbuddy = {
  id: 'workbuddy',
  title: 'WorkBuddy',
  caps: {
    // WorkBuddy 的签到走 `workbuddy.checkin`，共享层只读能力声明。
    autoCheckin: true,
    // 它的积分单位需要归一（上游给 credits / 点数等原始文本）。
    quotaWindow: { creditUnit: true, expiryKind: 'runsOut' },
    quotaAccount: { summaryMode: 'amount', poolMode: 'sumAmounts' },
    // 有独立的模型设置文件（`workbuddy-models.json`）→ 消费「默认输出上限」设置。
    defaultMaxOutput: true,
    // 媒体许可行的显示闸门：本渠道的媒体 provider 按账号动态注册 / 释放（账号移除即注销）。
    // 声明后，语音 / 视频许可行还要求 automation.status 的有效媒体名单（mediaProviders）
    // 确认对应模态已挂载才出现；名单缺席按未挂载（fail-closed，不留按了不生效的开关）。
    mediaMountedGate: true,
    // 媒体能力位（caps.media，如 { image: true, video: true }）**探针通过后才声明**：
    // 未完成真实探针前保持关闭，宿主的有效名单同样以规格能力位为准。
  },
  /** 账号列表挂在 state.workbuddy（单数）上，不是 `state.managed[id]` 映射。 */
  accountsOf: state => state.workbuddy?.accounts ?? [],
  rpcMethods: WORKBUDDY_METHODS,
  createActions: createWorkBuddyActions,
  managedAccount: (state, id) => state.workbuddy.accounts.find(account => account.id === id),
  removeAction: 'workbuddyLogout',
  snapshot: {
    methods: ['workbuddy.snapshot', 'workbuddy.models'],
    keep: ['workbuddy', 'workbuddyReady', 'workbuddyStale', 'workbuddyResourceStale', 'workbuddyError'],
    ready: state => state.workbuddyReady,
    failed: state => state.workbuddyError,
    accountsKnown: workbuddyAccountsKnown,
    readFailed: () => ({ workbuddyStale: true, workbuddyResourceStale: true, workbuddyError: true }),
    fromRead([snapshot, models], state) {
      const known = workbuddyAccountsKnown(snapshot)
      const { workbuddy, stale } = workbuddySnapshotFrom({ ...snapshot, accounts: known ? snapshot.accounts : state.workbuddy.accounts,
        models: models?.models, modelSource: models?.source }, state.workbuddy)
      return { workbuddy, workbuddyReady: known || state.workbuddyReady || typeof snapshot?.enabled === 'boolean',
        workbuddyStale: !known || stale || snapshot?.snapshot?.stale === true,
        workbuddyResourceStale: !known || snapshot?.snapshot?.stale === true, workbuddyError: !known }
    },
    apply(get, state) {
      const usage = get('workbuddy.snapshot')
      const models = get('workbuddy.models')
      if (!usage && !models?.value) return {}
      const known = workbuddyAccountsKnown(usage?.value)
      const projected = workbuddySnapshotFrom({
        enabled: usage?.value?.enabled,
        accounts: known ? usage.value.accounts : state.workbuddy.accounts,
        models: models?.value?.models,
        modelSource: models?.value?.source,
      }, state.workbuddy)
      return {
        workbuddy: projected.workbuddy,
        // 模型目录可以独立更新；用量缺席时不能把上次的 stale/error 清掉。
        workbuddyStale: usage ? !known || projected.stale || usage.stale === true : state.workbuddyStale,
        workbuddyResourceStale: usage ? !known || usage.stale === true : state.workbuddyResourceStale,
        workbuddyError: usage ? !known : state.workbuddyError,
        workbuddyReady: known || state.workbuddyReady || typeof usage?.value?.enabled === 'boolean',
        ...(usage && state.provider === workbuddy.id ? { loading: false } : {}),
      }
    },
  },
  statusFrom(state) {
    const { accounts, models, enabled } = state.workbuddy
    if (!state.workbuddyReady && !accounts.length) return null
    const signedIn = accounts.filter(account => account.signedIn && account.enabled !== false).length
    const closed = enabled !== true
    return {
      closed, accounts: signedIn, models: models.length,
      totalAccounts: accounts.length,
      cardMeta: signedIn === accounts.length ? `${accounts.length} 账号` : `启用 ${signedIn} / ${accounts.length} 账号`,
      label: closed ? '渠道已关闭' : signedIn ? 'WorkBuddy 已连接' : '待连接',
      tone: !closed && signedIn && !accounts.some(account => account.error) ? 'success' : 'warn',
    }
  },
  accounts(state) {
    return {
      ready: state.workbuddyReady || state.workbuddy.accounts.length > 0, failed: state.workbuddyError,
      poolSummary: workbuddyPoolSummary(state.workbuddy.accounts),
      autoCheckin: checkinEnabled(state, workbuddy.id),
      login: state.workbuddyLoginUrl || state.workbuddy.loginUrl
        ? { url: state.workbuddyLoginUrl || state.workbuddy.loginUrl, cancel: state.pending?.[`login:${workbuddy.id}`] ? ['workbuddyCancelLogin'] : null } : null,
      actions: [{ label: '添加账号', call: ['workbuddyLogin'], primary: true }],
      rows: state.workbuddy.accounts.map(account => {
        const name = account.name || account.uid || account.id
        const remaining = account.windows.filter(window => !window.aside)
          .map(window => quotaWindow(window, workbuddy.caps.quotaWindow).fraction).filter(value => value !== null)
        const lowest = remaining.length ? Math.min(...remaining) : null
        const credits = workbuddyAccountCredits(account.windows)
        const confirmation = state.pendingDelete?.accountId === account.id && state.pendingDelete.provider === 'workbuddy'
        const checkin = checkinEntry(state, workbuddy.id, account.id)
        const checkinAction = checkinActionState(checkin)
        return {
          id: account.id, name, updatedAt: account.updatedAt,
          // 账号开关：停用账号不参与选号与 429 轮换。
          enabled: account.enabled !== false,
          toggle: ['workbuddySetAccountEnabled', account.id, account.enabled === false],
          tags: [
            account.plan && [account.plan, 'info'],
            account.enabled === false && ['已停用'],
            !account.signedIn && ['待登录', 'warn'],
            account.restricted && ['账号受限', 'warn'],
            account.reloginRequired && !account.restricted && ['需重新登录', 'warn'],
            account.cooldownUntil > Date.now() && [`冷却中 · ${account.cooldownReason || '请稍后重试'}`, 'warn'],
            // 免费额度用尽：已自动转付费，不是「不可用」。与「读取失败」分开表达。
            account.freeTierExhausted && ['免费额度已用尽 · 已转付费', 'info'],
            // 「读取失败」与数值位的「—」是同一件事：没有读数。不要在同一行里
            // 一边写「额度读取失败」一边把数值位写成「额度待更新」（自相矛盾）。
            (account.error || account.stale === true || state.workbuddyResourceStale || state.workbuddyError) && [account.windows.length ? '上次额度' : '读取失败', 'warn'],
            checkin?.tag,
          ],
          metric: credits
            ? { value: credits.amount, unit: credits.unit, ...(credits.fraction !== null ? { fraction: credits.fraction } : {}) }
            : (percentMetric(lowest) ?? { value: account.error || account.stale === true || state.workbuddyResourceStale || state.workbuddyError ? '—' : '额度待更新' }),
          // 参考窗口（`aside`）是 Total 的组成部分，不单独成条；非参考窗口照旧全列。
          groups: account.windows.length ? [{ title: '额度窗口', items: (credits?.selected?.length
            ? account.windows.filter(window => credits.selected.includes(window) || window.aside !== true) : account.windows)
            .map(window => quotaWindowItem(window, workbuddy.caps.quotaWindow)) }] : [],
          quick: [
            account.signedIn && !checkinAction.hidden && {
              label: checkinAction.label, accessible: `为 ${name} ${checkinAction.label}`, call: ['workbuddyCheckin', account.id], quick: true,
              disabled: checkinAction.disabled || account.enabled === false,
              title: account.enabled === false ? '账号已停用：先打开开关再签到。' : checkinAction.reason,
            },
            account.signedIn && checkin && checkinAction.disabled && !checkinAction.rejected && {
              label: '查询状态', accessible: `查询 ${name} 的签到状态`,
              call: ['queryAutomationTask', workbuddy.id, 'checkin', account.id], quick: true,
              scope: taskScope(workbuddy.id, 'checkin'),
            },
          ],
          actions: [
            { label: '退出登录', accessible: `退出 ${name}`, call: ['requestDelete', account.id], danger: true },
          ],
          form: { kind: 'account', account: { id: account.id, nickname: name, enabled: account.enabled !== false }, call: ['workbuddyUpdateAccount'] },
          confirmation: confirmation ? { label: `退出「${name}」？账号凭据将从本机移除。`, confirmLabel: '退出登录',
            call: ['confirmDelete', state.pendingDelete], cancel: ['cancelDelete'] } : null,
        }
      }),
    }
  },
  models(state) {
    const { models, modelSource } = state.workbuddy
    return { groups: [{
      id: 'workbuddy',
      source: modelSource,
      // 没有可用账号时目录只是兜底表：从模型分区直达账号分区（§1.2）。
      hint: state.workbuddy.accounts.some(account => account.signedIn && account.enabled !== false)
        ? undefined : { label: '添加账号', panel: 'accounts' },
      actions: [
        { label: '刷新目录', call: ['refreshProviderModels', workbuddy.id] },
        { label: '恢复推荐', call: ['workbuddyResetModels'], disabled: !models.length, title: models.length ? undefined : '当前没有可恢复的模型。' },
      ],
      rows: models.map(model => ({
        ...model, key: modelKey('workbuddy', model.id),
        toggle: ['workbuddySetModelEnabled', model.id, !model.enabled],
        defaults: baseModelSummary(model),
        // 免费档是**这一行此刻的价格**，不是并列的第二个模型：免费额度用尽后
        // 自动按付费价继续，并在账号行提示（见 accounts() 的 freeTierExhausted）。
        tags: [
          model.rate ? [model.rate.label, model.rate.tone]
            : model.free ? ['免费额度', 'success', '免费额度用尽后自动按付费价继续，并会提醒。'] : undefined,
          // 模型负载：只读探针的实时值，不落盘。`unknown` 与缺席都不挂。
          BUDDY_BUSY_TAGS[model.busyLevel],
        ],
        editor: { kind: 'numeric', call: ['workbuddySetModelParams', model.id] },
      })),
    }] }
  },
  channel(state) {
    const { enabled, accounts } = state.workbuddy
    const connected = accounts.some(account => account.signedIn && account.enabled !== false)
    return [
      { id: 'models', name: '模型提供方', providerSwitch: true,
        enabled: state.workbuddyReady ? enabled === true : undefined,
        toggle: ['workbuddySetEnabled', enabled !== true] },
      { id: 'login', name: '浏览器授权', tags: [[connected ? '已连接' : '待连接', connected ? 'success' : undefined]],
        actions: [{ label: '管理账号', panel: 'accounts' }] },
    ]
  },
}

function createWorkBuddyActions({ getState, isDisposed, hasSnapshots, request, publish, mutate, loadManaged, loginUrlTimers, persistCards }) {
  let activeLogin = null
  const saveModels = (method, payload, message) => mutate(method, payload, { refresh: false, message, result(value) {
    const state = getState()
    if (state.provider === workbuddy.id && Array.isArray(value?.models)) {
      publish({ workbuddy: { ...state.workbuddy, models: workbuddyModelsFrom(value.models), modelSource: value.source || state.workbuddy.modelSource } })
    }
  } })
  return {
    workbuddySetEnabled(enabled) {
      if (typeof enabled !== 'boolean') return Promise.resolve(false)
      return mutate('workbuddy.setEnabled', { provider: workbuddy.id, enabled }, {
        refresh: false,
        progress: enabled ? '正在启用 WorkBuddy…' : '正在关闭 WorkBuddy…',
        message: enabled ? 'WorkBuddy 模型提供方已启用。' : 'WorkBuddy 模型提供方已关闭。',
        result(value) {
          if (isDisposed() || typeof value?.enabled !== 'boolean') return
          publish({ workbuddy: { ...getState().workbuddy, enabled: value.enabled } })
          persistCards?.()
        },
      })
    },
    workbuddySetModelEnabled(modelId, enabled) {
      return saveModels('workbuddy.setModelEnabled', { modelId, enabled }, '模型开关已保存。')
    },
    workbuddySetModelParams(modelId, params) {
      return saveModels('workbuddy.setModelParams', { modelId, params }, '模型参数已保存。')
    },
    workbuddyResetModels() {
      return saveModels('workbuddy.resetModels', {}, '已恢复推荐模型。')
    },
    // WorkBuddy 动作：登录是长操作（主机轮询浏览器授权，最长约 5 分钟），
    // 复用 mutate 链路——busy 期间按钮禁用，完成后 load 自动重读快照。
    // 登录地址由主机的阻塞 login 生成、经快照 loginUrl 字段透出：登录 pending
    // 期间每 2 秒补读一次快照直到结算（authorize 首跳可能超过数秒，只补读
    // 固定两次会永远错过地址）；定时器统一登记，dispose 时清理。
    workbuddyCancelLogin() { activeLogin?.abort() },
    workbuddyLogin() {
      if (activeLogin || getState().loading) return Promise.resolve(false)
      const controller = new AbortController()
      activeLogin = controller
      const options = { blocking: false, progress: '正在准备 WorkBuddy 登录…',
        controller, message: value => value?.signedIn === true ? '已添加 WorkBuddy 账号。' : 'WorkBuddy 登录未完成，请重试。' }
      const login = mutate('workbuddy.login', {}, options)
      let polling = true, timer = null
      const fetchUrl = async () => {
        if (!polling || getState().provider !== workbuddy.id) return
        try {
          const value = await request('workbuddy.snapshot', { provider: workbuddy.id, ...(hasSnapshots() ? { localOnly: true } : {}) }, controller.signal)
          if (polling && value?.loginUrl && !isDisposed() && getState().provider === workbuddy.id) publish({ workbuddyLoginUrl: value.loginUrl })
        } catch { /* 地址读取失败不影响登录本身；下一轮补读或面板回退兜底。 */ }
      }
      const schedule = () => {
        if (!polling || isDisposed() || typeof setTimeout !== 'function' || typeof clearTimeout !== 'function') return
        timer = setTimeout(async () => {
          loginUrlTimers.delete(timer)
          timer = null
          await fetchUrl()
          schedule()
        }, 2000)
        loginUrlTimers.add(timer)
      }
      schedule()
      // 登录结束（成功/失败/取消）后停止补读并清掉地址，避免旧地址复活。
      return login.finally(() => {
        polling = false
        controller.abort()
        activeLogin = null
        if (timer !== null) { clearTimeout(timer); loginUrlTimers.delete(timer) }
        if (!isDisposed() && getState().provider === workbuddy.id) publish({ workbuddyLoginUrl: null })
      })
    },
    // 退出/签到都按账号 id 操作：WorkBuddy 是自管多账号，没有「当前账号」概念。
    workbuddyLogout(accountId) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      return mutate('workbuddy.logout', { accountId }, { message: '已退出该 WorkBuddy 账号。' })
    },
    /**
     * 账号开关：停用后该账号不参与选号与 429 轮换（凭据保留，重新启用即可用）。
     * WorkBuddy 每个账号的 DS-V4.1-Flash 额度用尽后上游回 429，此开关用于
     * 主动把耗尽的账号摘出轮换池。
     */
    workbuddySetAccountEnabled(accountId, enabled) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      if (typeof enabled !== 'boolean') return Promise.resolve(false)
      return mutate('workbuddy.setAccountEnabled', { accountId, enabled }, {
        message: enabled ? '已启用该 WorkBuddy 账号。' : '已停用该 WorkBuddy 账号（不再参与选号）。',
      })
    },
    /**
     * 账号设置（备注 + 参与自动选号）：与账号池 / 自管渠道的账号表单同一形状，
     * 让「管理」展开区在 WorkBuddy 也能改备注，而不是只有行内开关。
     */
    workbuddyUpdateAccount(accountId, nickname, enabled) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      if (typeof nickname !== 'string' || !nickname.trim() || [...nickname.trim()].length > 80) {
        publish({ notice: '请填写 1–80 个字的账号备注。' })
        return Promise.resolve(false)
      }
      return mutate('workbuddy.updateAccount', { accountId, patch: { nickname: nickname.trim(), enabled: enabled !== false } }, {
        refresh: false,
        scope: `account:${accountId}`,
        message: '账号设置已保存。',
        result(value) {
          publish({ workbuddy: { ...getState().workbuddy, accounts: getState().workbuddy.accounts.map(row => row.id === accountId
            ? { ...row, name: value?.name ?? nickname.trim(), enabled: value?.enabled !== false }
            : row) } })
        },
      })
    },
    workbuddyCheckin(accountId) {
      if (typeof accountId !== 'string' || !accountId) return Promise.resolve(false)
      return mutate('workbuddy.checkin', { accountId }, { refresh: false, progress: '正在签到领取当日积分…',
        // 签到摘要按主机契约 {outcome, credit, streak} 生成；outcome 枚举与
        // lib/workbuddy.js 的 CHECKIN_OUTCOMES 一致（claimed/done/inactive/
        // ineligible/failed），未知值不谎报成功。完成后重读快照刷新状态。
        message: value => {
          const outcome = text(value?.outcome, 40)
          const evidence = checkinEvidenceLabel(value?.pendingReason, outcome)
          if (evidence) return `${evidence}。`
          if (outcome === 'claimed') return `签到成功${typeof value?.credit === 'number' ? `，领取 ${value.credit} 积分` : ''}${typeof value?.streak === 'number' ? `，已连续 ${value.streak} 天` : ''}。`
          if (outcome === 'done') return '今日已签到。'
          if (outcome === 'inactive') return '今日签到活动未开启，暂无可领取积分。'
          if (outcome === 'ineligible') return '当前登录方式不支持签到。'
          if (outcome === 'failed') return '签到未完成。'
          if (outcome === 'pending') return '签到待确认。'
          return '签到结果未知，请刷新用量确认。'
        },
        async result(_value, provider) { if (getState().provider === provider) await loadManaged(workbuddy.id) } })
    },
  }
}
