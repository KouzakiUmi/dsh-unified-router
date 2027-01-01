// 渠道规格表 —— **渠道清单的唯一事实源**。
//
// 为什么是「纯数据模块」：宿主（lib/rpc.js、lib/settings-providers.js、lib/web-host.js）
// 与客户端（构建期拼接进 lib/client.js）必须消费同一份清单。任何 Node API 都会让客户端
// 拼不进去，因此本文件只允许字面量、`Object.freeze` 与纯函数。
//
// 接入纪律（见 docs/CHANNEL-ARCHITECTURE.md）：
// - 新增渠道 = 这里加一条 + `channels/<id>.js` 实现 + 客户端 `providers/<id>.js` 视图。
// - 移除渠道 = 删上面那三处；**中心分派文件不需要改**。
// - 方法集合按 `kind` 归类：同一类别内第二个渠道不复制方法名，也不新增位置形参。
//
// 能力位（`capabilities`）是**声明**，不是分支依据：共享层只读声明，不得写
// `provider === '<某个渠道>'`。单渠道专属能力放 `methods.extra`，并在该渠道实现里处理。

/** 渠道接入范式。决定共用哪一套实现、哪一组 RPC 方法。 */
export const CHANNEL_KINDS = Object.freeze(['pack', 'managed', 'apikey', 'plan', 'workbuddy'])
export const AGENT_KINDS = Object.freeze(['pack', 'managed', 'workbuddy'])
// 积分阈值由设置页与运行期共享，不用于百分比、货币和 Token 窗口。
export const LOW_BALANCE_THRESHOLD = 50
// 全局风险提示：所有 Agent 渠道的「模型提供方」开关共用这一条，**不按渠道分级、不新增提示位**。
// 文案须点明「极有可能」+ 封号/风控（AStudio、Loomy 这类模拟官方客户端的渠道风险最高），
// 并统一结尾「使用后果自负」；渲染为警示红（`styles.js` 的 `.eac-provider-risk`）。
export const AGENT_ACCOUNT_WARNING = '通过第三方客户端调用，极有可能触发平台风控、限制调用或封号，使用后果自负。'

/**
 * 每类渠道共用的 RPC 方法集。
 *
 * ⚠️ 这里只放**类别级**方法。单渠道专属的端点写在规格的
 * `methods.extra` 里，否则同类别新增渠道会被迫声明自己不需要的端点。
 */
export const KIND_METHODS = Object.freeze({
  /** 账号池渠道（vendor channel-pack）：多账号轮换 + 目录 + 额度 + 签到 + 新手奖励。 */
  pack: Object.freeze({
    read: Object.freeze([
      'provider.status', 'account.list', 'model.list', 'model.params',
      'credits.balances', 'credits.status', 'onboarding.status',
    ]),
    write: Object.freeze([
      'provider.setEnabled', 'account.create', 'account.update', 'account.delete',
      'account.reorder', 'account.refresh', 'account.retest', 'account.reset', 'login.poll',
      'model.refresh', 'model.setDisabled', 'model.clearDead', 'model.setAllDisabled',
      'model.resetDefaults', 'model.setParams', 'credits.claimAll', 'onboarding.claim',
    ]),
  }),
  /** 自管多账号渠道（本插件 multi-account 框架）。 */
  managed: Object.freeze({
    read: Object.freeze(['managed.snapshot', 'managed.models', 'managed.routeStatus', 'managed.relayFrame', 'managed.relayInput']),
    write: Object.freeze([
      'managed.refreshModels', 'managed.login', 'managed.importLocal', 'managed.importCredential',
      'managed.updateAccount', 'managed.logout', 'managed.setEnabled',
      'managed.checkin', 'managed.claimRewards', 'managed.completeTasks',
      'managed.setModelEnabled', 'managed.setModelParams', 'managed.resetModels', 'managed.routeCheck',
    ]),
  }),
  /** API Key 渠道（单 Key + 目录 + 额度 + 可选的工具/控制台会话）。 */
  apikey: Object.freeze({
    read: Object.freeze(['apikey.snapshot']),
    write: Object.freeze([
      'apikey.setKey', 'apikey.setEnabled', 'apikey.setModelEnabled', 'apikey.setModelParams',
      'apikey.resetModels', 'apikey.setToolsEnabled', 'apikey.setConsoleSession',
      'apikey.consoleLogin', 'apikey.clearConsoleSession',
    ]),
  }),
  /** 单 Key 订阅渠道（商汤 Token Plan 控制器）。 */
  plan: Object.freeze({
    read: Object.freeze(['plan.snapshot']),
    write: Object.freeze([
      'plan.setKey', 'plan.setEnabled', 'plan.setModelEnabled', 'plan.setModelParams',
      'plan.resetModels', 'plan.consoleLogin', 'plan.loginWithPassword',
    ]),
  }),
  /** 自管单渠道路由（WorkBuddy）。 */
  workbuddy: Object.freeze({
    read: Object.freeze(['workbuddy.snapshot', 'workbuddy.models']),
    write: Object.freeze([
      'workbuddy.login', 'workbuddy.logout', 'workbuddy.checkin', 'workbuddy.setAccountEnabled',
      'workbuddy.updateAccount',
      'workbuddy.setEnabled',
      'workbuddy.setModelEnabled', 'workbuddy.setModelParams', 'workbuddy.resetModels',
    ]),
  }),
})

/** 与渠道无关的全局方法（设置快照、自动化调度）。 */
export const GLOBAL_METHODS = Object.freeze([
  'settings.snapshot', 'settings.refresh',
  'automation.status', 'automation.setConfig', 'automation.run', 'automation.query',
  'extensions.test',
  'extensions.testDecision',
  'extensions.setWebProvider',
  'relay.start', 'relay.frame', 'relay.input', 'relay.cancel',
])

/**
 * 每类渠道的快照资源与参数读写入口（单一事实源，供宿主与客户端共用）。
 */
export const KIND_RESOURCES = Object.freeze({
  pack: Object.freeze({
    quota: 'credits.balances',
    quotaResources: Object.freeze(['account.list', 'credits.balances']),
    catalog: 'model.list',
    params: 'model.params',
    setParams: 'model.setParams',
  }),
  plan: Object.freeze({
    quota: 'plan.snapshot',
    quotaResources: Object.freeze(['plan.snapshot']),
    catalog: 'plan.snapshot',
    setParams: 'plan.setModelParams',
  }),
  workbuddy: Object.freeze({
    quota: 'workbuddy.snapshot',
    quotaResources: Object.freeze(['workbuddy.snapshot']),
    catalog: 'workbuddy.models',
    setParams: 'workbuddy.setModelParams',
  }),
  apikey: Object.freeze({
    quota: 'apikey.snapshot',
    quotaResources: Object.freeze(['apikey.snapshot']),
    catalog: 'apikey.snapshot',
    setParams: 'apikey.setModelParams',
  }),
  managed: Object.freeze({
    quota: 'managed.snapshot',
    quotaResources: Object.freeze(['managed.snapshot']),
    catalog: 'managed.models',
    setParams: 'managed.setModelParams',
  }),
})

/**
 * 渠道规格。
 *
 * 字段：
 * - `id` / `title`：provider id 与状态行标题。
 * - `kind`：接入范式，决定共用实现与方法集（见 {@link KIND_METHODS}）。
 * - `card`：是否作为设置页渠道卡片（`false` = 只作为某张卡片的模型面存在）。
 * - `registered`：实现是否已注册（`false` = 停用：RPC 白名单、快照、签到与客户端卡片都不装配）。
 * - `claim`：是否参与签到/领取调度（同一账号池只允许一个代表 id）。
 * - `accountPool`：是否拥有独立账号池（`false` = 复用家族账号池）。
 * - `family`：同一张卡片下的多个模型面（Raccoon 族）。
 * - `capabilities`：能力声明，供界面与自动化读取。
 * - `mediaRegistryIds`：该渠道在媒体注册表里使用的**别名**条目 id（缺省即渠道 id）。统一生图工具的
 *   `provider/model` 与结果里的 `provider` 是公开契约，条目 id 不随渠道 id 改名；有效媒体名单
 *   计算时把这些别名归一成渠道 id（见 {@link mediaChannelIdOf}）。
 * - `methods.extra`：该渠道专属的额外方法。
 */
export const CHANNEL_SPECS = Object.freeze([
  // Raccoon 家族：同一上游账号体系拆成免费版 / 订阅版两个 provider（两侧各自用本侧
  // 账号凭据拉上游目录，不做倍率过滤；账号只有一个池）。每日积分领取已整体移除
  //（2026-12-13，改在官方 App 领取），因此两侧都不再注册签到能力位、也不参与调度。
  Object.freeze({
    id: 'raccoon',
    title: 'Raccoon 体验版',
    kind: 'pack',
    card: true,
    // 每日积分领取已整体移除（2026-12-13）：不再参与签到调度，也不注册签到能力位。
    claim: false,
    accountPool: true,
    // vendor `registerChannelPackRpc` 里承接 Raccoon 家族 auth 的形参位（见 lib/pack-slots.js）。
    packSlot: 'raccoon',
    familyTitle: 'Raccoon',
    family: Object.freeze([
      Object.freeze({ id: 'raccoon', title: '体验模型' }),
      Object.freeze({ id: 'raccoon-pro', title: '订阅模型' }),
    ]),
    capabilities: Object.freeze({
      accounts: true, models: true, quota: true, planTag: true, unifiedModels: true,
      catalogSwitch: 'raccoonUnifiedModels',
      accountPlanRefresh: true,
      // 赠送包名必须用余额解析的真实 wire 名「奖励积分」（raccoon-credits makePackage）；
      // 「注册礼包」只是概念名，写进策略永不命中（2026-12-17 修复的真实失配）。
      quotaPriority: Object.freeze({ daily: '每日积分', gifts: Object.freeze(['奖励积分']) }),
      onboarding: 'claim',
      web: Object.freeze({ search: true }),
      // 手机转接登录：系统浏览器不放行 127.0.0.1 回环导航，移动端经转接无头浏览器
      // 承载官方授权页（画面镜像到设置页），授权码仍回本机回环接收器。
      relayLogin: true,
    }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'raccoon-pro',
    title: 'Raccoon 订阅版',
    kind: 'pack',
    card: false,
    claim: false,
    accountPool: false,
    capabilities: Object.freeze({ accounts: false, models: true, quota: false }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'qodercn',
    title: 'Qoder 中国版',
    kind: 'pack',
    card: true,
    claim: true,
    accountPool: true,
    packSlot: 'qoderCn',
    // 签到只认 campaign 回执（CLAIMED / replayed）：其他活动、充值或会员发放同样会抬高总余额，
    // 不能当签到成功的证据（2026-12-24 审计，对照社区 native-checkin.test.mjs:66-75）。
    capabilities: Object.freeze({ accounts: true, models: true, quota: true, checkin: 'credits', checkinBalanceEvidence: false, onboarding: false,
      web: Object.freeze({ search: true, fetch: true }),
      checkinResetHour: 10, checkinStatus: true, quotaPriority: Object.freeze({}) }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'trae',
    title: 'TRAE',
    kind: 'pack',
    card: true,
    claim: true,
    accountPool: true,
    packSlot: 'trae',
    // 只保留账号与签到：上游收紧了风控和验证步骤，模型提供方暂时不注册（见更新记录 0.10.20）。
    capabilities: Object.freeze({ accounts: true, models: false, quota: true, checkin: 'credits', checkinBalanceEvidence: false, onboarding: false,
      checkinStatus: true }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'sensenova-token-plan',
    title: '商汤 Token Plan',
    kind: 'plan',
    card: true,
    claim: false,
    accountPool: false,
    // `media.image`：经统一生图工具（image_generate）提供图像生成 / 编辑（legacy 条目）。
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, tools: true, media: Object.freeze({ image: true }) }),
    // 统一生图工具自始就用 `sensenova` 作为该渠道的 provider id（`provider/model` 与结果里的
    // provider 都是它，属公开契约）；有效媒体名单里按渠道 id `sensenova-token-plan` 出现。
    mediaRegistryIds: Object.freeze(['sensenova']),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'workbuddy',
    title: 'WorkBuddy',
    kind: 'workbuddy',
    card: true,
    claim: true,
    accountPool: false,
    capabilities: Object.freeze({ accounts: true, models: true, quota: true, checkin: 'dedicated', web: Object.freeze({ search: true }) }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'agnes',
    title: 'Agnes',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    // `keyBilling`：规格带 `balance` 配方（推理 Key 直读账户用量），与控制台额度、
    // 免费档都无关 —— 展示端据此显示 Key 账单，不把它绑在「有免费档」上。
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, tools: true, decision: true, keyBilling: true, consoleCurrency: 'CNY',
      freeTier: true, preferCreditsWindows: true, media: Object.freeze({ image: true, video: true }) }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'unisound',
    title: '云知声',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    // 控制台会话手机反代（2026-12-15 开）：同源 JSESSIONID 符合反代判据；
    // 登录页挂腾讯 TCaptcha 第三方验证码，票据是否验调用域待真机实测，过不了即撤。
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, tools: true, consoleSession: true,
      consoleProxyLogin: true, media: Object.freeze({ audio: true }) }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'qianfan',
    title: '千帆 Token Plan',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, consoleSession: true, enforceCatalogLimits: true,
      web: Object.freeze({ search: true, fetch: true }) }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'bailian',
    title: '阿里云百炼',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    // `tools`：规格注册图像生成与编辑工具（`registerBailianTools`）。
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, consoleSession: true, tools: true, decision: true,
      media: Object.freeze({ image: true, audio: true, video: true }) }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'stepfun',
    title: 'Step Plan',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    // 套餐总额度用**推理 Key** 直读（规格的 `keyQuota`）；控制台会话是**可选增强**：
    // DeepSeek 专属池的真实已用/剩余只在控制台 RPC 下发且拒绝 API Key。
    // 登录在 account.stepfun.com（跨子域 SSO）：桌面独立浏览器收割，手机走本机
    // 转接画面（consoleRelayLogin，与蚂蚁数科同模式），不接单源反代；仍可粘贴。
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, creditMillions: true,
      consoleSession: true, consoleRelayLogin: true, showAllQuotaPools: true,
      web: Object.freeze({ search: true, fetch: true }), media: Object.freeze({ audio: true }) }),
    methods: Object.freeze({}),
  }),
  // 蚂蚁数科 Token Plan（订阅套餐）：推理走 `maas-api.antdigital.com/v1`；额度读控制台
  // 会话（Cookie），规格的 `consoleQuota` 拉 `tenants/me/credit/plan/overview|packages`。
  // 注意：控制台计量单位是 Credit，官方文档里的 Prompt 次数窗口没有公开接口。
  // 支付宝云 SSO 跨域：手机走本机转接画面，不使用单源反代。
  Object.freeze({
    id: 'antmaas',
    title: '蚂蚁数科 Token Plan',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, consoleSession: true, decision: true,
      consoleRelayLogin: true }),
    methods: Object.freeze({}),
  }),
  ...[
    // 第三项是**能力覆盖**：`quota` / `keyBilling` 只在规格真有对应配方时声明
    // （StepFun 按量有 `balance` 配方：官方 `/v1/accounts` 用 Key 直读）。
    ['stepfun-api', 'StepFun API · 按量', { quota: true, keyBilling: true, web: { search: true } }],
    ['qianfan-api', '千帆 API · 按量', { web: { search: true, fetch: true } }],
    ['bailian-api', '百炼 API · 按量'],
  ].map(([id, title, extra = {}]) => Object.freeze({
    id, title, kind: 'apikey', card: true, claim: false, accountPool: false,
    capabilities: Object.freeze({ accounts: false, models: true, quota: false, ...extra }),
    methods: Object.freeze({}),
  })),
  // 白鹿 OpenAPI：独立平台的 OpenAI 兼容接口（bailucode.com/openapi/v1），
  // 单 Key、目录逐模型下发上下文/输出/输入模态/思考档位；额度走门户会话（无 per-key 额度接口）。
  // 推理走 chat/completions（Messages 端点拒绝思考字段），思考经 reasoning_effort。
  Object.freeze({
    id: 'bailu', providerId: 'unified-router-bailu',
    title: '白鹿 OpenAPI',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    // 额度走门户会话 Cookie（规格的 `consoleQuota` + `consoleCredentialRef`）：
    // 缺会话是「未配置」，不是「不支持额度查询」。
    // 控制台会话登录：手机主路径走回环反代收割 Set-Cookie（consoleProxyLogin），
    // 桌面仍走独立浏览器收割。**不接转接兜底**：白鹿 cap 是 PoW 人机验证，
    // 转接的合成输入 / proot 环境过不了（2026-12-15 真机实测），留入口是死路。
    capabilities: Object.freeze({ accounts: false, models: true, quota: true, consoleSession: true,
      consoleProxyLogin: true }),
    methods: Object.freeze({}),
  }),
  // 天翼 AI 开放平台：OpenAI 兼容按量渠道，目录逐模型给 `protocols`。
  Object.freeze({
    id: 'teleai', providerId: 'unified-router-teleai',
    title: '天翼 AI',
    kind: 'apikey',
    card: true,
    claim: false,
    accountPool: false,
    capabilities: Object.freeze({ accounts: false, models: true, quota: false }),
    methods: Object.freeze({}),
  }),
  // AStudio 已确认封号情况严重，停止支持：仅停用注册，不加入退役清扫表。
  // Loomy、TeleAgent 同样停用。仅保留历史标识，旧配置不能重新装配渠道。
  Object.freeze({
    id: 'astudio',
    title: 'AStudio',
    kind: 'managed',
    registered: false,
    card: false,
    claim: false,
    accountPool: false,
    capabilities: Object.freeze({ accounts: true, models: true, quota: true, checkin: 'credits', onboarding: false }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'codearts',
    title: 'CodeArts',
    kind: 'managed',
    card: true,
    claim: true,
    accountPool: false,
    capabilities: Object.freeze({ accounts: true, models: true, quota: true, checkin: 'credits', onboarding: false,
      quotaPriority: Object.freeze({ daily: '免费日额度', total: '总积分包', gifts: Object.freeze(['赠送积分包']), byModel: true }) }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'loomy', title: 'Loomy', kind: 'managed', registered: false, card: false, claim: false, accountPool: false,
    // 历史数据仍遵守临时链接不落盘、余额增长不作为签到证据的约束。
    capabilities: Object.freeze({ loginUrlEphemeral: true, checkinBalanceEvidence: false }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'qwenwork', title: '千问办公', kind: 'managed', card: true, claim: false, accountPool: false,
    capabilities: Object.freeze({ accounts: true, models: true, quota: true, dataPolicyConsent: true }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'minimax-code', title: 'MiniMax Code', kind: 'managed', card: true, claim: true, accountPool: false,
    capabilities: Object.freeze({ accounts: true, models: true, quota: true, checkin: 'dedicated', checkinBalanceEvidence: false,
      quotaPolicy: 'plan-windows', loginUserCodeOrigin: 'https://account.minimax.cn', requireExplicitModelEnable: true, modelParams: 'context-only' }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'quwork', providerId: 'unified-router-quwork', title: 'QuWork', kind: 'managed', card: true, claim: true, accountPool: false,
    capabilities: Object.freeze({ accounts: true, models: true, quota: true, checkin: 'dedicated',
      checkinBalanceEvidence: false, requireExplicitModelEnable: true,
      // 转接登录：系统浏览器打开本机转接页全屏操作（canvas 绘制，触摸不被图片手势吞掉），
      // 设置页同时可镜像同一会话。
      relayLogin: true, loginUrlEphemeral: true }),
    methods: Object.freeze({}),
  }),
  Object.freeze({
    id: 'teleagent', title: 'TeleAgent', kind: 'managed', registered: false, card: false, claim: false, accountPool: false,
    capabilities: Object.freeze({ loginUrlEphemeral: true }),
    methods: Object.freeze({}),
  }),
])

/** 运行时只装配已注册渠道。保留规格不等于开放渠道，未知 id 也不放行。 */
export const REGISTERED_CHANNEL_SPECS = Object.freeze(CHANNEL_SPECS.filter(spec => spec.registered !== false))
export const isRegisteredChannel = id => REGISTERED_CHANNEL_SPECS.some(spec => spec.id === id)

export const providersWithCapability = key => REGISTERED_CHANNEL_SPECS.filter(spec => spec.capabilities[key] === true).map(spec => spec.id)

/** 媒体 provider 名单的模态（图像 / 音频 / 视频）。 */
export const MEDIA_PROVIDER_MODALITIES = Object.freeze(['image', 'audio', 'video'])

/**
 * 按模态收窄**有效媒体 provider 名单**：只保留规格声明了该模态能力位
 * （`capabilities.media.<modality> === true`）、且出现在来源数组里的渠道 id。
 *
 * 与 `unifiedModelProviders` / `maxModeProviders` 的投影同口径：按规格表顺序输出、
 * 逐 id 校验字符串、去重。来源缺席或不是数组一律按**空**处理（旧宿主 / 旧快照兼容）——
 * 媒体是付费面，名单缺席时界面宁可隐藏开关（fail-closed）。
 *
 * @param {{ image?: string[], audio?: string[], video?: string[] }|null|undefined} source 宿主给出的名单
 * @param {'image'|'audio'|'video'} modality
 * @param {(id: string) => ({ image?: boolean, audio?: boolean, video?: boolean })|null|undefined} [mediaCapabilityOf]
 *   能力来源（缺省读规格表；宿主与测试可注入）
 */
export function mediaProvidersOf(source, modality, mediaCapabilityOf) {
  const listed = Array.isArray(source?.[modality]) ? source[modality] : []
  const present = new Set(listed.filter(id => typeof id === 'string' && id))
  return REGISTERED_CHANNEL_SPECS
    .filter(spec => (mediaCapabilityOf ? mediaCapabilityOf(spec.id) : spec.capabilities.media)?.[modality] === true)
    .map(spec => spec.id)
    .filter(id => present.has(id))
}

/**
 * 媒体注册表里的条目 id → 规格渠道 id。
 *
 * 渠道以别名登记媒体 provider 时（规格的 `mediaRegistryIds`）归一成渠道 id；本身已是渠道 id、
 * 或不认识的 id 原样返回（后续仍要过规格能力位过滤）。纯数据驱动，不按渠道名分支。
 *
 * @param {string} registryId
 * @returns {string}
 */
export function mediaChannelIdOf(registryId) {
  if (typeof registryId !== 'string' || !registryId) return registryId
  if (REGISTERED_CHANNEL_SPECS.some(spec => spec.id === registryId)) return registryId
  return REGISTERED_CHANNEL_SPECS.find(spec => (spec.mediaRegistryIds ?? []).includes(registryId))?.id ?? registryId
}

export function catalogsChangedBy(patch) {
  return REGISTERED_CHANNEL_SPECS.flatMap(({ id, family, capabilities: { catalogSwitch } }) =>
    catalogSwitch && typeof patch?.[catalogSwitch] === 'boolean' ? family?.map(side => side.id) ?? [id] : [])
}

/** 按 id 取规格；未知渠道返回 `null`（调用方自行拒绝，不猜）。 */
export function channelSpec(id) {
  return CHANNEL_SPECS.find(spec => spec.id === id) ?? null
}

// 会话选择器给出的是推理路由；同名外部路由不应读取本插件的卡片设置。
export function settingsChannelForRoute(id) {
  return REGISTERED_CHANNEL_SPECS.find(spec => (spec.providerId ?? spec.id) === id)?.id
}

/** 家族子面（如 `raccoon-pro`）归属的主卡片渠道 id；非家族子面原样返回。 */
export function familyOwnerOf(id) {
  if (typeof id !== 'string' || !id) return id
  const owner = CHANNEL_SPECS.find(spec => Array.isArray(spec.family) && spec.family.some(side => side.id === id))
  return owner ? owner.id : id
}

/**
 * 小浣熊「统一免费与订阅模型」是否生效 —— 宿主与客户端**共用**这一条判据。
 *
 * 成立需要两件事同时为真：用户开关开着，且**宿主声明本家族可用**该开关
 * （`unifiedModelProviders`）。共用模式下宿主返回空数组，此时即使磁盘上留着
 * 旧开关（`raccoonUnifiedModels: true`）也不得按统一口径合并账号与积分 ——
 * 展示范围错误会把订阅积分混进免费面。
 *
 * - 允许名单**缺席**（旧快照 / 旧宿主）不拦，按开关走（保留旧快照兼容）；
 * - 开关缺席返回 `null`（未知），调用方不得当成开或关。
 *
 * @param automation `automation.status` 快照值（`{ config, unifiedModelProviders }`）
 * @param owner 家族主渠道 id
 */
export function unifiedModelsMode(automation, owner) {
  const allowed = automation?.unifiedModelProviders
  if (Array.isArray(allowed) && !allowed.includes(owner)) return false
  const flag = automation?.config?.[channelSpec(owner)?.capabilities.catalogSwitch]
  return typeof flag === 'boolean' ? flag : null
}

/** 某类别共用的读方法 + 写方法（未知类别返回空表，不抛错）。 */
export function methodsOfKind(kind) {
  return KIND_METHODS[kind] ?? { read: [], write: [] }
}

/** 某渠道的全部读方法（类别级 + 渠道专属）。 */
export function readMethodsOf(spec) {
  const base = methodsOfKind(spec?.kind).read
  return [...base, ...(spec?.methods?.extra ?? [])]
}

/** 某渠道的全部可写方法。 */
export function writeMethodsOf(spec) {
  const base = methodsOfKind(spec?.kind).write
  return [...base, ...(spec?.methods?.write ?? [])]
}

/** 全部渠道方法（读 + 写 + 渠道专属 + 全局）。宿主与客户端各建一份 Set 比对。 */
export function allChannelMethods() {
  const methods = new Set(GLOBAL_METHODS)
  for (const spec of REGISTERED_CHANNEL_SPECS) {
    for (const method of readMethodsOf(spec)) methods.add(method)
    for (const method of writeMethodsOf(spec)) methods.add(method)
  }
  return methods
}

/**
 * **只在宿主内部使用**的渠道方法：客户端从不调用，因此不在它的白名单里。
 *
 * - `credits.status` / `onboarding.status`：签到与奖励调度的**只读核实端点**，
 *   由 `settings-providers.js` 的 checkin / task 适配器独占（回答「这个号今天
 *   签过没 / 领过没」），界面没有任何入口需要直连；
 * 小浣熊的每日积分领取**已整体移除**（2026-12-13 用户决定）：上游强制人机
 * 验证，插件内无法可靠通过，改由用户在官方 App 自行领取。相关端点与账本
 * 适配器一并撤掉，不再出现在宿主白名单里。
 *
 * 客户端白名单比宿主窄这一档，是「界面只能调它真的需要的方法」这条安全属性的
 * 基础 —— 不要为了「一张表更短」而把它们放给客户端。
 */
export const HOST_INTERNAL_METHODS = Object.freeze(['credits.status', 'onboarding.status'])

/**
 * 客户端可调用的方法集（按类别派生，**不再由 `core.js` 手写第二份**）。
 *
 * 为什么要有它：`src/client/core.js` 过去手写了 `PLAN_METHODS` /
 * `WORKBUDDY_METHODS` / `APIKEY_METHODS` / `MANAGED_METHODS` /
 * `AUTOMATION_METHODS` / `METHODS` 六张表，与宿主这份并行维护。加一个渠道或
 * 改一个端点名，漏改客户端那张表的后果是「按钮点了报『不支持此操作』」，
 * 而漏改宿主那张表的后果是「界面能点但后端拒绝」—— 同一处事实被抄成两份。
 *
 * 返回的是**新 Set**（调用方各自持有；本函数每次调用都重建，不共享可变状态）。
 */
export function clientMethodSets() {
  const omit = new Set(HOST_INTERNAL_METHODS)
  const kindSet = kind => new Set(
    [...methodsOfKind(kind).read, ...methodsOfKind(kind).write].filter(method => !omit.has(method)),
  )
  const pack = kindSet('pack')
  const plan = kindSet('plan')
  return {
    plan,
    workbuddy: kindSet('workbuddy'),
    apikey: kindSet('apikey'),
    managed: kindSet('managed'),
    automation: new Set(GLOBAL_METHODS.filter(method => method.startsWith('automation.'))),
    extensions: new Set(GLOBAL_METHODS.filter(method => method.startsWith('extensions.'))),
    /** 渠道池主路径 + 全局方法 + 单 Key 订阅：与历史手写表逐项一致（回归锁死）。 */
    all: new Set([...pack, ...GLOBAL_METHODS, ...plan]),
  }
}

/**
 * **已退役的渠道**：实现与规格都已删除，但用户磁盘上可能还留着它们的账号、
 * 黑名单、目录缓存与账本目录。
 *
 * 宿主在独立模式下启动时会把这张表交给 `lib/retired-channels.js` 清理一次
 *（幂等）。加到这里而不是零散写在清扫逻辑里，是为了「移除一个渠道」仍然只有
 * 一处需要记得改 —— 删规格的同时往这里追加一行即可。
 *
 * ⚠️ 共用模式不清理：那时 `channel-pack` 状态由**原插件**拥有，它可能仍然支持
 * 这些渠道，删它的账号等于破坏别人的数据。
 */
export const RETIRED_CHANNEL_IDS = Object.freeze([])


/**
 * **写后失效规则**：某个写方法成功后，宿主应当重新采集哪些资源。
 *
 * 为什么做成数据表：过去这张清单是一串 `if (method.startsWith('account.'))` 分支，
 * 新增一个写方法时忘记同步的后果是「界面显示的还是旧状态，用户以为没生效」——
 * 不报错、不掉数据，只是静默不刷新，最难被发现。做成表以后，新增写方法必须显式
 * 登记，`test/channel-method-parity.test.mjs` 会核对「每个写方法都有归属」。
 *
 * 只声明**通用**规则（账号池的账号 / 模型 / 额度）。各类别的乐观补丁（把结果直接
 * 打在投影形状上）仍由 `lib/settings-providers.js` 的类别分支负责 —— 那是业务逻辑，
 * 不适合塞进数据表。
 *
 * 字段：
 * - `id`：规则名（诊断与用例用）。
 * - `methods`：触发该规则的方法。
 * - `resources`：需要重新采集的资源键（`provider` 取自 `payload.provider`）。
 * - `whenDone`：只在登录终态刷新（失败也会移除占位），等待中不采集。
 */
export const INVALIDATE_RULES = Object.freeze([
  Object.freeze({ id: 'channel-toggle', methods: Object.freeze(['provider.setEnabled']), resources: Object.freeze(['provider.status']) }),
  Object.freeze({ id: 'model-params', methods: Object.freeze(['model.setParams']), resources: Object.freeze(['model.params']) }),
  Object.freeze({
    id: 'model-catalog',
    methods: Object.freeze(['model.refresh', 'model.setDisabled', 'model.clearDead', 'model.setAllDisabled', 'model.resetDefaults']),
    resources: Object.freeze(['provider.status', 'model.list']),
  }),
  Object.freeze({
    id: 'account-change',
    methods: Object.freeze(['account.create', 'account.update', 'account.delete', 'account.reorder', 'account.refresh', 'account.retest', 'account.reset']),
    resources: Object.freeze(['provider.status', 'account.list', 'credits.balances']),
  }),
  Object.freeze({
    id: 'login-settled',
    methods: Object.freeze(['login.poll']),
    resources: Object.freeze(['provider.status', 'account.list', 'credits.balances']),
    whenDone: true,
  }),
  // 领取会改积分余额：`onboarding.claim` 是一次性登录奖励，与每日领取共用规则。
  Object.freeze({
    id: 'credits-change',
    methods: Object.freeze(['credits.claimAll', 'onboarding.claim']),
    resources: Object.freeze(['credits.balances']),
  }),
])

/** 某方法命中的失效规则；没有规则返回 `null`（调用方不得猜要刷新什么）。 */
export function invalidationRule(method) {
  return INVALIDATE_RULES.find(rule => rule.methods.includes(method)) ?? null
}
