// Channel-pack settings use the same view contract as managed accounts.
// Optional actions, forms, quota details and model groups are plain data.
// 媒体能力（caps.media）随 ...provider 原样透传，但 P1 不声明任何 pack 媒体位：
// 静态声明无法证明共用后端已挂载媒体 provider。P2 开放时必须在**原始 provider**
// 声明中加 media，并由 automation.status 的按模态有效名单驱动开关显隐。
export function packSettings(provider) {
  const { id, caps = {}, family } = provider
  const sides = family ?? [{ id }]
  const rewardLabel = `领${caps.rewardName ?? '新手任务'}`
  // 统一免费与订阅模型（仅小浣熊家族卡）：自动化状态声明本卡可用该开关，
  // 且用户已打开。开着时模型分区只显示一个「统一模型」组（合并目录由后端
  // 免费面适配器提供），订阅模型面整组隐藏。
  const unifiedModelsOn = state => !!(caps.unifiedModels
    && state.automation?.unifiedModelProviders?.includes(id)
    && state.automation?.config?.raccoonUnifiedModels)
  return {
    ...provider,
    // 卡片标题：统一模型模式下**不带套餐类型后缀**（「Raccoon 体验版」→「Raccoon」）。
    // 合并后是一个模型面，标题里还留着「体验版」会让人以为只服务免费账号。
    titleFor: state => unifiedModelsOn(state) && caps.unifiedTitle
      ? caps.unifiedTitle : provider.title,
    statusFrom(state) {
      const parts = sides.map(side => state.statuses[side.id]).filter(Boolean)
      if (parts.length === 0) return null
      return {
        closed: parts.every(side => side.closed),
        accounts: state.statuses[id]?.accounts ?? null,
        totalAccounts: state.statuses[id]?.totalAccounts ?? null,
        models: parts.some(side => side.models !== null)
          ? parts.reduce((sum, side) => sum + (side.models ?? 0), 0) : null,
      }
    },
    accounts(state) {
      const balances = new Map(state.balances.map(balance => [balance.accountId, balance]))
      const routingMode = state.automation?.config?.routingMode ?? 'manual'
      const login = state.login
      const relayFrame = caps.relayLogin && login?.relay ? relayFrameFor(state, id) : null
      const frame = relayFrame?.session === login?.session ? relayFrame : null
      const pool = summarizePoolCredits(
        state.accounts.filter(account => account.enabled !== false).map(account => {
          const bal = balances.get(account.id)
          return { amount: bal?.total ?? null, unit: '积分', packages: bal?.packages ?? [] }
        }),
        id,
      )
      return {
        ready: !state.loading || state.accounts.length > 0,
        failed: state.loadFailed,
        relay: frame,
        poolSummary: pool.known ? `总计 ${pool.summary}` : '',
        autoCheckin: checkinEnabled(state, id),
        actions: [
          caps.dailyReward !== false && { label: '全部领取', call: ['claim'],
            disabled: !state.accounts.some(account => account.enabled !== false && !checkinEntry(state, id, account.id)?.locked),
            scope: `channel:${state.provider}` },
          !login?.relay && { label: '添加账号', call: ['startLogin'], primary: true },
        ],
        login: login?.relay ? { relay: true, waiting: !frame, cancel: ['relayCancel', login.session] }
          : login && { url: login.url, canCheck: true, accountId: login.accountId },
        rows: state.accounts.map(account => {
          const { id: accountId, nickname, enabled, plan, planLabel, reloginRequired } = account
          const limited = Object.values(account.modelRateLimits).filter(expires => expires > Date.now()).length
          const balance = balances.get(accountId)
          const onboarding = caps.onboarding ? taskEntry(state, id, 'claimRewards', accountId) : null
          // 不参与签到调度的渠道（`autoCheckin: false`，如 Raccoon：每日积分改在官方
          // App 领取）不读签到账本：账本里可能还有历史记录，读出来会挂过期标签和一
          // 个点了报错的「查询状态」。
          const checkin = caps.autoCheckin === false ? null : checkinEntry(state, id, accountId)
          const taskAction = taskActionState(onboarding)
          const checkinAction = checkinActionState(checkin)
          const shownPackages = displayCreditPackages(balance?.packages)
          const groups = [
            ...(shownPackages.length ? [{ title: '额度包', items: shownPackages.map(pkg => ({
              label: pkg.name || '额度包', value: pkg.unlimited ? '无限' : pkg.remaining, unit: pkg.unit || undefined,
              // 已失效或已用完的包不再显示到期时间。
              notes: [!pkg.active && '已失效', pkg.exhausted && '已用完',
                pkg.active && !pkg.exhausted && pkg.expiresAt > 0 && `到期 ${displayTime(pkg.expiresAt)}`],
            })) }] : []),
          ]
          return {
            id: accountId, name: nickname, enabled,
            toggle: ['save', accountId, nickname, !enabled],
            tags: [
              // 订阅类型文案（TRAE 的 Free/Pro/Pro+/Ultra/Express 等）优先展示；
              // Raccoon 家族没有 planLabel，继续走 plan 枚举映射。
              planLabel && [planLabel, 'info'],
              // 统一模型开关打开后不再区分体验/订阅：合并的意义就是「一个模型面」，
              // 再挂套餐标签会让人以为还要按套餐挑账号。关闭时照旧按套餐标注。
              !planLabel && caps.accountPlan && !unifiedModelsOn(state)
                && (plan === 'pro' ? ['订阅', 'info'] : plan === 'free' ? ['体验版', 'success'] : ['套餐未知', 'warn']),
              !enabled && ['已停用'],
              // 旧客户端身份签发的凭据：续期可能被上游拒绝，只有重新授权能修。
              // 与「凭据过期」分开标——过期可静默续期，这个不能。
              reloginRequired && ['需重新授权', 'warn'],
              account.expiresAt > 0 && account.expiresAt <= Date.now() && ['凭据过期', 'warn'],
              account.accountRateLimitResetAtMs > Date.now() ? ['账号限流', 'warn'] : limited > 0 && [`受限 ${limited}`, 'warn'],
              balance?.stale && [balance.total === null ? '读取失败' : '上次余额', 'warn'],
              checkin?.tag,
              onboarding?.tag,
            ],
            // 没有读数（失败）就是「—」+「读取失败」；「额度待更新」只给还没有读数的账号。
            metric: { value: balance?.total ?? (balance?.stale ? '—' : '额度待更新'), unit: balance?.total != null ? '积分' : undefined },
            updatedAt: balance?.updatedAt,
            groups,
            form: { kind: 'account', account, call: ['save'] },
            // 行内快捷：登录奖励（一次性，领完即消失）与签到失败 / 待确认时的只读核实入口。
            // 不参与签到的渠道（`autoCheckin: false`）不渲染签到相关入口。
            quick: [
              // 宿主明确声明不支持时（共用模式）不渲染：这条走 `automation.run`，点下去只会报「不支持」。
              caps.onboarding && state.automation?.tasks?.[id]?.capabilities?.claimRewards !== false && !taskAction.hidden
                && { label: rewardLabel, accessible: `为 ${nickname} ${rewardLabel}`, call: ['onboarding', accountId], quick: true,
                  scope: taskScope(id, 'claimRewards'),
                  disabled: !enabled || taskAction.disabled, title: taskAction.reason },
              checkin && !checkinAction.hidden && !checkin.rejected && { label: '查询状态', accessible: `查询 ${nickname} 的签到状态`, quick: true,
                call: ['queryAutomationTask', id, 'checkin', accountId], scope: taskScope(id, 'checkin') },
            ],
            actions: [
              // 非「手动」选号模式下池内顺序会被额度重排覆盖：按钮必须禁用并说明，否则点了没效果。
              { label: '优先使用', call: ['prioritize', accountId], accessible: `优先使用 ${nickname}`,
                disabled: routingMode !== 'manual',
                title: routingMode !== 'manual' ? '智能选号模式按额度自动排序，此处设置不生效。可在「全局设置 → 智能选号模式」改回手动。' : undefined },
              { label: '刷新凭据', accessible: `刷新 ${nickname} 的凭据`, call: ['accountAction', 'account.refresh', accountId] },
              { label: '重置限流', accessible: `重置 ${nickname} 的限流标记`, call: ['accountAction', 'account.reset', accountId] },
              { label: '重测限流', accessible: `重测 ${nickname} 的限流`, call: ['accountAction', 'account.retest', accountId] },
              { label: '移除账号', accessible: `移除 ${nickname}`, call: ['requestDelete', accountId], danger: true },
            ],
            confirmation: state.pendingDelete?.accountId === accountId ? {
              label: `移除「${nickname}」？凭据与签到记录将一并清除。`,
              call: ['confirmDelete', state.pendingDelete], cancel: ['cancelDelete'],
            } : null,
          }
        }),
      }
    },
    models(state) {
      const shown = unifiedModelsOn(state) ? [{ id: sides[0].id, title: '统一模型' }] : sides
      return { groups: shown.map(side => {
        const rows = state.models.filter(model => model.provider === side.id).map(model => ({
          ...model,
          // 单模型 Max 开关的「跟随全局」显示需要全局值。
          ...(model.maxModeCapable ? { globalMaxMode: state.automation?.config?.traeMaxMode !== false } : {}),
          enabled: !model.disabled && !model.dead,
          toggle: ['toggleModel', model.key],
          defaults: defaultParamSummary(model),
          tags: [
            model.dead && ['已失效', 'error'],
            // 订阅限定与倍率/免费是独立维度：会员门槛先标，再标当前消耗倍率。
            model.subscriptionOnly && ['订阅限定', 'info'],
            model.rate ? [model.rate.label, model.rate.tone === 'warning' ? 'warn' : model.rate.tone]
              : model.isFree && ['免费', 'success'],
          ],
          editor: { kind: 'tiers', call: ['setModelParams', model.key], value: state.params[model.key] },
        }))
        return {
          id: side.id, title: side.title, rows, source: state.modelSource[side.id] ?? 'unknown',
          retry: ['refreshModels', side.id],
          // 没有可用账号时目录只是兜底表：从模型分区直达账号分区（§1.2）。
          hint: state.accounts.some(account => account.enabled !== false) ? undefined : { label: '添加账号', panel: 'accounts' },
          notice: caps.modelNotice ?? (caps.catalogIssue && Object.hasOwn(caps.catalogIssue, state.qoderCatalogIssue)
            ? caps.catalogIssue[state.qoderCatalogIssue] : undefined),
          actions: [
            { label: '刷新目录', call: ['refreshModels', side.id] },
            { label: '恢复推荐', call: ['resetModels', side.id], disabled: rows.length === 0, title: rows.length === 0 ? '当前分组没有可恢复的模型。' : undefined },
            // 一次误点就丢掉整组模型选择且不可撤销：必须二次点击确认。
            { label: '全部禁用', call: ['setModels', true, side.id], disabled: rows.length === 0, title: rows.length === 0 ? '当前分组没有可禁用的模型。' : undefined, danger: true,
              confirm: `bulk-disable:${side.id}`, confirmLabel: `确认禁用全部 ${rows.length} 个` },
          ],
        }
      }) }
    },
    channel(state) {
      return [
        ...(unifiedModelsOn(state) ? [{
          id: sides[0].id, name: '模型提供方',
          providerSwitch: true,
          enabled: state.statuses[sides[0].id] ? !state.statuses[sides[0].id].closed : undefined,
          toggle: ['setEnabled', state.statuses[sides[0].id]?.closed === true, sides[0].id],
        }] : sides.map(side => ({
          id: side.id, name: side.title ? `${side.title}提供方` : '模型提供方',
          providerSwitch: true,
          enabled: state.statuses[side.id] ? !state.statuses[side.id].closed : undefined,
          toggle: ['setEnabled', state.statuses[side.id]?.closed === true, side.id],
        }))),
        ...(caps.unifiedModels && state.automation?.unifiedModelProviders?.includes(id) ? [{
          id: 'unified-models', name: '统一体验与订阅模型',
          // 合并后是一个模型面：说明按「谁有额度用谁」讲，不再强调体验/订阅的先后，
          // 否则用户会以为还要按套餐挑账号。
          meta: '合并为一个模型面 · 额度用尽自动切换账号',
          enabled: state.automation?.config?.raccoonUnifiedModels === true,
          toggle: ['setAutomationConfig', { raccoonUnifiedModels: !(state.automation?.config?.raccoonUnifiedModels === true) }],
          toggleLabel: '统一体验与订阅模型',
        }] : []),
        ...(caps.maxMode && state.automation?.maxModeProviders?.includes(id) ? [{
          id: 'max-mode', name: '上下文扩展',
          // 官方 Max 模式：只对目录标了 max_mode 的模型生效，按 max 档计价。
          meta: '支持的模型路由到 Max 档，上下文切到 1M · 按 Max 档计费',
          enabled: state.automation?.config?.traeMaxMode !== false,
          toggle: ['setAutomationConfig', { traeMaxMode: !(state.automation?.config?.traeMaxMode !== false) }],
          toggleLabel: '上下文扩展',
        }] : []),
        ...(caps.gatewaySignature && state.automation?.gatewaySignatureProviders?.includes(id) ? [{
          id: 'gateway-signature', name: '自定义网关头（实验）',
          warning: '值由你提供，插件不会生成或验证。可能触发平台风控、限制调用或封号；使用后果自负。',
          meta: state.automation?.config?.traeGatewayHelios && state.automation?.config?.traeGatewayMedusa
            ? '已填写 · 关闭时不发送' : '先填写 X-Helios 与 X-Medusa 再启用',
          enabled: state.automation?.config?.traeGatewaySignatureEnabled === true
            || !!(state.automation?.config?.traeGatewayHelios && state.automation?.config?.traeGatewayMedusa)
            ? state.automation?.config?.traeGatewaySignatureEnabled === true : undefined,
          toggle: ['setAutomationConfig', { traeGatewaySignatureEnabled: !(state.automation?.config?.traeGatewaySignatureEnabled === true) }],
          toggleLabel: '启用自定义网关头',
          form: {
            kind: 'traeGatewaySignature', call: ['setAutomationConfig'],
            value: {
              helios: state.automation?.config?.traeGatewayHelios ?? '',
              medusa: state.automation?.config?.traeGatewayMedusa ?? '',
            },
          },
        }] : []),
      ]
    },
  }
}
