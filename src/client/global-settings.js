const GLOBAL_AUTOMATION_OPTIONS = [
  ['autoCheckin', '自动每日签到'],
  ['autoClaimRewards', '自动领取奖励'],
  ['autoCompleteTasks', '自动完成任务'],
  ['avoidRestrictedRoutes', '自动避开有问题路由'],
  ['cotLoopGuard', '思考循环保护'],
]

const COT_RESUME_TIERS = [
  { value: 0, label: '不续跑' },
  { value: 1, label: '1 次' },
  { value: 2, label: '2 次' },
  { value: 3, label: '3 次' },
  { value: 5, label: '5 次' },
]

function buildGlobalSettingGroups(state) {
  const { config, quotaProviders } = state.automation ?? {}
  if (!config) return { tools: [], defaults: [], guardRows: [], routing: [], data: [] }
  const save = patch => ['setAutomationConfig', patch, { globalNotice: true }]
  // 媒体与扩展硬闸按能力显隐：没有任何 provider 声明对应能力时不渲染死开关。
  const hasAudioMedia = PROVIDERS.some(p => p.caps?.media?.audio === true)
  const hasVideoMedia = PROVIDERS.some(p => p.caps?.media?.video === true)
  const hasWebSearch = (state.automation?.webProviders ?? []).some(entry => entry.capability === 'search')
  const hasWebFetch = (state.automation?.webProviders ?? []).some(entry => entry.capability === 'fetch')
  const hasDecision = (state.automation?.decisionProviders ?? []).length > 0
  const tools = [
    ...(hasWebSearch ? [{
      id: 'web-search', name: '网页搜索',
      meta: '全局默认开关；可在下方按渠道单独覆盖。',
      enabled: config.webSearch, toggle: save({ webSearch: !config.webSearch }),
    }] : []),
    ...(hasWebFetch ? [{
      id: 'web-fetch', name: '网页获取',
      meta: '全局默认开关；可在下方按渠道单独覆盖。',
      enabled: config.webFetch, toggle: save({ webFetch: !config.webFetch }),
    }] : []),
    ...(hasDecision ? [{
      id: 'decision', name: '结构化决策',
      meta: '统一 decision 工具；全局默认，可在下方按渠道覆盖。',
      enabled: config.decision, toggle: save({ decision: !config.decision }),
    }] : []),
    {
      // 全局图像开关：所有会生图的渠道共用一个 `image_generate` 工具，
      // 单渠道的「渠道模型开关」仍各自保留（需两者同时成立）。
      id: 'image-generation', name: '图像生成',
      meta: '统一一个生图工具，按已启用渠道的模型清单出图。',
      enabled: config.imageGeneration, toggle: save({ imageGeneration: !config.imageGeneration }),
    },
    // 语音 / 视频是付费模态：全局硬闸 + 渠道显式许可双闸，渠道开启不能绕过全局关闭。
    ...(hasAudioMedia ? [{
      id: 'audio-tools', name: '语音能力',
      meta: '语音合成 / 转写工具；开启后仍需在对应渠道单独授权。',
      enabled: config.audioTools, toggle: save({ audioTools: !config.audioTools }),
    }] : []),
    ...(hasVideoMedia ? [{
      id: 'video-generation', name: '视频生成',
      meta: '异步任务，可能消耗较多额度；停止等待不等于取消上游计费。',
      enabled: config.videoGeneration, toggle: save({ videoGeneration: !config.videoGeneration }),
    }] : []),
  ]
  const defaults = GLOBAL_AUTOMATION_OPTIONS
    .filter(([field]) => field !== 'avoidRestrictedRoutes' || PROVIDERS.some(p => p.caps?.routeCheck))
    .map(([field, name]) => ({
      id: field, name, enabled: config[field], toggle: save({ [field]: !config[field] }),
    }))
  const guardOpts = normalizeCotLoopGuardOptions(config.cotLoopGuardOptions)
  const resumeTiers = COT_RESUME_TIERS.some(option => option.value === guardOpts.maxResumes)
    ? COT_RESUME_TIERS
    : [...COT_RESUME_TIERS, { value: guardOpts.maxResumes, label: `${guardOpts.maxResumes} 次` }]
  const guardRows = [
    {
      id: 'cot-loop-guard-resumes',
      name: '自动续跑上限',
      meta: guardOpts.maxResumes === 0 ? '仅切断重复思考，不自动续跑' : `切断后最多自动续跑 ${guardOpts.maxResumes} 次`,
      value: guardOpts.maxResumes,
      options: resumeTiers.map(option => ({
        ...option,
        call: save({ cotLoopGuardOptions: { maxResumes: option.value } }),
      })),
    },
    {
      id: 'cot-loop-guard-events',
      name: '监控事件广播',
      meta: '对外广播元数据事件供监控插件订阅。',
      enabled: guardOpts.emitEvents === true,
      toggle: save({ cotLoopGuardOptions: { emitEvents: !guardOpts.emitEvents } }),
    },
    {
      id: 'cot-loop-guard-watch',
      name: '检测阈值',
      meta: `窗口 ${displayNumber(guardOpts.windowChars)} · 暂存 ${displayNumber(guardOpts.holdRepeatChars)} · 切断 ${displayNumber(guardOpts.cutRepeatChars)} · 占比 ${Math.round(guardOpts.poolShare * 100)}%`,
      moreLabel: '配置',
      form: { kind: 'cotLoopGuard', value: guardOpts, call: ['setAutomationConfig'] },
    },
  ]
  const routing = [
    ...(quotaProviders?.length ? [{
      id: 'routing-mode', name: '智能选号模式', value: config.routingMode,
      meta: { manual: '按账号列表顺序', free: '先用每日与赠送额度',
        expiring: '每日 → 赠送 → 7 天内到期', sticky: '优先沿用最近服务此模型的账号' }[config.routingMode],
      options: [
        { value: 'manual', label: '手动' }, { value: 'free', label: '免费优先' },
        { value: 'expiring', label: '临期优先' }, { value: 'sticky', label: '缓存优先' },
      ].map(option => ({ ...option, call: save({ routingMode: option.value }) })),
    }] : []),
    {
      id: 'low-balance-rotation', name: '低余额自动换号',
      meta: `发送前优先避开不足 ${LOW_BALANCE_THRESHOLD} 积分或当前模型额度已用尽的账号。没有可用备号时仍用原号。`,
      enabled: config.lowBalanceRotation, toggle: save({ lowBalanceRotation: !config.lowBalanceRotation }),
    },
  ]
  const data = [{
    id: 'quota-ingest', name: '向 subusage 推送额度',
    meta: '仅推送渠道可用额度摘要，不含账号名和账单明细。关闭后撤回摘要。',
    enabled: config.quotaIngest, toggle: save({ quotaIngest: !config.quotaIngest }),
  }]
  return { tools, defaults, guardRows, routing, data }
}

function GlobalSettingsPanel(state, ui, notice) {
  const config = state.automation?.config
  const scope = 'automation'
  const groups = buildGlobalSettingGroups(state)
  const rows = [...groups.data, ...groups.tools, ...groups.routing]
  // 全局区依赖全局快照，不受当前渠道的加载状态影响。
  const globalUi = { ...ui, loading: false }
  const settingsList = list => renderSettingRows(list, globalUi, 'global', scope)
  return h('details', { className: 'eac-global-settings', 'data-section': 'global-settings' },
    h('summary', { className: 'eac-global-summary' }, '全局设置'),
    h('div', { className: 'eac-global-body', 'aria-busy': ui.isPending(scope) },
      notice,
      config?.readError && h('p', { className: 'eac-summary', role: 'alert' }, '自动化配置读取失败，自动签到、领奖和任务已暂停，低余额自动换号已关闭。恢复配置后重试保存。'),
      config ? settingsList(rows) : h('div', { className: 'eac-empty' },
        h('span', { role: 'status' }, state.automationFailed ? '全局设置读取失败。' : '正在读取全局设置…'),
        state.automationFailed ? button('重新读取', () => ui.act('readHostSnapshots'), false, { 'aria-label': '重新读取全局设置' }) : null),
      config ? h('section', { className: 'eac-group', 'aria-labelledby': 'eac-automation-defaults' },
        h('h3', { id: 'eac-automation-defaults', className: 'eac-group-title' }, '自动化默认值'),
        h('p', { className: 'eac-summary' }, '适用于支持该功能且未单独设置的渠道。'),
        settingsList(groups.defaults)) : null,
      groups.guardRows.length ? h('section', { className: 'eac-group', 'aria-labelledby': 'eac-cot-loop-guard-settings' },
        h('h3', { id: 'eac-cot-loop-guard-settings', className: 'eac-group-title' }, '思考循环保护'),
        settingsList(groups.guardRows)) : null))
}
