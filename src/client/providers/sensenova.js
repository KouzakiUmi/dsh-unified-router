const senseNovaQuotaStatus = {
  'needs-console': '未登录', expired: '登录已失效', error: '额度读取失败',
}

function senseNovaQuotaPools(quota, model) {
  if (quota?.status !== 'ready' || !Array.isArray(quota.pools)) return []
  if (!model) return quota.pools
  const matches = quota.pools.filter(pool => Array.isArray(pool?.modelIds) && pool.modelIds.includes(model))
  const hasCredit = pool => {
    const windows = [pool?.window5h, pool?.window7d].filter(Boolean)
    const unknown = windows.some(row => !Number.isFinite(row.remaining))
    const positive = windows.some(row => Number.isFinite(row.remaining) && row.remaining > 0)
    const drained = windows.some(row => Number.isFinite(row.limit) && row.limit > 0 && row.remaining === 0)
    const grantActive = Number.isFinite(pool?.grantBalance) && pool.grantBalance > 0 &&
      (!Number.isFinite(pool?.nearestGrantExpiry) || pool.nearestGrantExpiry * 1000 > Date.now())
    return !drained && (unknown || positive || grantActive)
  }
  const rank = pool => (hasCredit(pool) ? 0 : 1) * 2 + (['dedicated', 'flash'].includes(String(pool.poolType ?? '').toLowerCase()) ? 0 : 1)
  // 专属池优先，但耗尽后必须让仍有余额的通用池成为摘要；两者都保留展示。
  return [...matches].sort((a, b) => rank(a) - rank(b))
}

function senseNovaQuotaDetails(pool) {
  const windows = [[pool.window5h, '5 小时积分'], [pool.window7d, '7 天积分']].flatMap(([row, label]) => !row ? [] : [{
    label, fraction: remainingFraction(row.remaining, row.limit),
    value: row.limit > 0 ? `${displayNumber(row.remaining)} / ${displayNumber(row.limit)} 积分` : `${displayNumber(row.remaining)} 积分`,
    reset: row.resetAt ? row.resetAt * 1000 : null,
  }])
  // 赠送积分为 0 时不占一行：既没有余额也没有到期时间，它只是「没有赠送额度」这句废话。
  if (Number.isFinite(pool.grantBalance) && pool.grantBalance > 0) {
    const expired = Number.isFinite(pool.nearestGrantExpiry) && pool.nearestGrantExpiry * 1000 <= Date.now()
    windows.push({ label: '赠送积分', value: expired ? '已失效' : `${displayNumber(pool.grantBalance)} 积分`,
      expires: !expired && pool.nearestGrantExpiry ? pool.nearestGrantExpiry * 1000 : null,
      expiringAmount: !expired && pool.nearestGrantExpiringBalance > 0 ? `${displayNumber(pool.nearestGrantExpiringBalance)} 积分` : '' })
  }
  return windows
}

export const sensenova = {
  id: 'sensenova-token-plan',
  title: '商汤 Token Plan',
  panelIds: ['models', 'advanced'],
  createActions: createSenseNovaActions,
  snapshot: {
    methods: ['plan.snapshot'],
    keep: ['plan', 'planStale', 'planError'],
    ready: state => !!state.plan,
    failed: state => state.planError || state.plan?.catalogError,
    fromRead([value], state) {
      const { plan, stale } = mergePlanSnapshot(value, state.plan)
      return { plan, planStale: stale, planError: false }
    },
    apply(get, state) {
      const entry = get('plan.snapshot')
      if (!entry) return {}
      const selected = state.provider === sensenova.id
      if (!entry.value) return {
        planStale: entry.stale, planError: entry.stale,
        ...(selected && entry.stale ? { loading: false } : {}),
      }
      return { plan: planSnapshotFrom(entry.value), planStale: entry.stale || entry.value.catalogError === true, planError: false,
        ...(selected ? { loading: false } : {}) }
    },
  },
  statusFrom({ plan }) {
    if (!plan) return null
    if (!plan.hasApiKey) return {
      closed: !plan.registerProvider, accounts: 0, cardMeta: `待配置 Key · ${plan.models.length} 模型`, models: plan.models.length,
      label: '待配置 Key', tone: 'warn',
    }
    return {
      closed: !plan.registerProvider, accounts: 1, models: plan.models.length,
      // 关闭态必须落在卡片文字上：只靠圆点颜色，色觉障碍与读屏都读不到「已关闭」。
      cardMeta: !plan.registerProvider ? `已关闭 · ${plan.models.length} 模型` : `Key 已配置 · ${plan.models.length} 模型`,
      label: !plan.registerProvider ? '渠道已关闭' : plan.providerRegistered ? '渠道运行中' : '待注册',
      tone: plan.providerRegistered ? 'success' : 'warn',
    }
  },
  models({ plan }) {
    return { groups: [{
      id: 'sensenova-token-plan',
      source: plan?.catalogAvailable ? 'remote' : plan?.catalogError && plan.models.length ? 'cached' : undefined,
      hint: !plan?.hasApiKey && plan ? { label: '配置 API Key', panel: 'advanced', open: 'key' } : undefined,
      actions: plan?.hasApiKey ? [
        { label: '刷新目录', call: ['refreshProviderModels', sensenova.id] },
        { label: '恢复推荐', call: ['planResetModels'], disabled: !plan.models.length, title: plan.models.length ? undefined : '当前没有可恢复的模型。' },
      ] : [],
      rows: (plan?.models ?? []).map(model => ({
        ...model, key: modelKey('sensenova-token-plan', model.id),
        toggle: ['planSetModelEnabled', model.id, !model.enabled],
         defaults: baseModelSummary(model),
        editor: { kind: 'numeric', call: ['planSetModelParams', model.id] },
      })),
    }] }
  },
  channel({ plan, pending }) {
    const signingIn = pending?.['console-login:sensenova-token-plan'] === true
    const pools = senseNovaQuotaPools(plan?.quota)
    const quotaRows = pools.flatMap((pool, index) => senseNovaQuotaDetails(pool).map((detail, detailIndex) => ({
      id: `pool-${index}-${detailIndex}`,
      name: pools.length === 1 ? detail.label : `${pool.name || '积分池'} · ${detail.label}`,
      meta: [
        Number.isFinite(detail.fraction) ? `${detail.value} · ${quotaPercentText(detail.fraction)}` : detail.value,
        displayTime(detail.reset) !== '—' ? `重置 ${displayTime(detail.reset)}` : '',
        displayTime(detail.expires) !== '—' ? `到期 ${displayTime(detail.expires)}${detail.expiringAmount ? ` · ${detail.expiringAmount}` : ''}` : '',
      ].filter(Boolean).join(' · '),
      metric: percentMetric(detail.fraction),
    })))
    return [
      { id: 'models', name: '模型提供方', enabled: plan?.hasApiKey ? plan.registerProvider : undefined, toggle: ['planSetEnabled', !plan?.registerProvider],
        // 开关被禁用时必须给出原因：与 API Key 渠道同位置的口径一致。
        tags: [plan && !plan.hasApiKey && ['先配置 API Key', 'warn'],
          plan?.registerProvider && !plan.providerRegistered && ['待注册', 'warn']] },
      { id: 'key', name: '模型 API Key', tags: [[plan?.hasApiKey ? '已配置' : '待配置', plan?.hasApiKey ? 'success' : undefined]],
        form: { kind: 'key', call: ['planSetKey'] } },
      { id: 'console-quota', name: '控制台额度', scope: 'console-actions:sensenova-token-plan',
        meta: signingIn ? '等待浏览器授权' : plan?.quota?.status === 'ready' ? `${pools.length} 个积分池${plan?.quota?.plan ? ` · ${plan.quota.plan}` : ''}` : senseNovaQuotaStatus[plan?.quota?.status],
        actions: signingIn ? [{ label: '取消登录', call: ['planCancelConsoleLogin'] }] : [
          { label: plan?.quota?.status === 'ready' ? '重新登录' : '浏览器登录', call: ['planConsoleLogin'], primary: plan?.quota?.status !== 'ready' },
          { label: '打开控制台', href: 'https://platform.sensenova.cn/' },
        ] },
      { id: 'console-password', name: '账号密码登录（免浏览器）', scope: 'console-actions:sensenova-token-plan',
        meta: '手机/无桌面推荐：填控制台账号密码，令牌自动续期',
        form: { kind: 'password', call: ['planLoginWithPassword'], disabled: signingIn } },
      ...quotaRows,
    ]
  },
}

function createSenseNovaActions({ getState, publish, planMutate }) {
  let consoleLogin
  return {
    planConsoleLogin() {
      if (consoleLogin) return Promise.resolve(false)
      const controller = new AbortController()
      consoleLogin = controller
      return planMutate('plan.consoleLogin', {}, {
        controller, scope: 'console-login:sensenova-token-plan',
        progress: '正在等待商汤控制台浏览器授权…', failure: '商汤控制台登录失败。',
        message: value => value?.quota?.status === 'ready' ? '商汤控制台已连接。' : '登录成功，额度暂未读取。',
        result(value) {
          const plan = getState().plan
          if (plan) publish({ plan: { ...plan, quota: value.quota ?? null } })
        },
      }).finally(() => { consoleLogin = null })
    },
    planCancelConsoleLogin() { consoleLogin?.abort() },
    planLoginWithPassword(username, password) {
      if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password.trim()) {
        publish({ notice: '请输入商汤控制台账号和密码。' }); return Promise.resolve(false)
      }
      return planMutate('plan.loginWithPassword', { username: username.trim(), password }, {
        scope: 'console-login:sensenova-token-plan',
        progress: '正在用账号密码登录商汤控制台…', failure: '商汤控制台登录失败。',
        message: value => value?.quota?.status === 'ready' ? '商汤控制台已连接，令牌将自动续期。' : '登录成功，额度暂未读取。',
        result(value) {
          const plan = getState().plan
          if (plan) publish({ plan: { ...plan, quota: value.quota ?? null } })
        },
      })
    },
    planResetModels() {
      return planMutate('plan.resetModels', {}, { message: '已恢复推荐模型。', result(value) {
        const plan = getState().plan
        const enabled = new Set(value?.enabledModelIds)
        if (plan) publish({ plan: { ...plan, models: plan.models.map(model => ({ ...model, enabled: enabled.has(model.id) })) } })
      } })
    },
    planSetKey(apiKey) {
      if (typeof apiKey !== 'string' || !apiKey.trim()) { publish({ notice: '请输入商汤 API Key。' }); return Promise.resolve(false) }
      return planMutate('plan.setKey', { apiKey }, { progress: '正在保存商汤 API Key…', message: '商汤 API Key 已保存。' })
        .then(async saved => {
          // 填 Key 就是要用这个渠道：与 API Key 渠道一致，仍关闭时顺手启用并说明。
          if (saved && getState().provider === sensenova.id && getState().plan?.hasApiKey && getState().plan?.registerProvider === false) {
            await planMutate('plan.setEnabled', { enabled: true }, { progress: '正在启用商汤模型提供方…', message: '商汤 API Key 已保存，模型提供方已启用。' })
          }
          return saved
        })
    },
    planSetEnabled(enabled) {
      return planMutate('plan.setEnabled', { enabled: enabled === true }, { progress: enabled ? '正在启用商汤模型提供方…' : '正在关闭商汤模型提供方…', message: enabled ? '商汤模型提供方已启用。' : '商汤模型提供方已关闭。' })
    },
    planSetModelEnabled(modelId, enabled) {
      if (typeof modelId !== 'string' || typeof enabled !== 'boolean' || !getState().plan?.models.some(m => m.id === modelId)) return Promise.resolve(false)
      return planMutate('plan.setModelEnabled', { modelId, enabled }, { message: '模型显示设置已保存。', result(value) {
        if (!getState().plan || value?.modelId !== modelId || typeof value?.enabled !== 'boolean') throw new Error('invalid model response')
        publish({ plan: { ...getState().plan, models: getState().plan.models.map(m => m.id === modelId ? { ...m, enabled: value.enabled } : m) } })
      } })
    },
    planSetModelParams(modelId, params) {
      if (typeof modelId !== 'string' || !getState().plan?.models.some(model => model.id === modelId)) return Promise.resolve(false)
      try { params = validatePlanParams(typeof params === 'object' && params !== null ? params : { maxTokens: params }) }
      catch { publish({ notice: '模型参数无效。' }); return Promise.resolve(false) }
      return planMutate('plan.setModelParams', { modelId, params }, { message: '模型参数已保存。', result(value) {
        const plan = getState().plan
        if (!plan || value?.modelId !== modelId) throw new Error('invalid model response')
        publish({ plan: { ...plan, models: plan.models.map(model =>
          model.id === modelId ? { ...model, ...planModelFields({ ...model, ...value }) } : model) } })
      } })
    },
  }
}
