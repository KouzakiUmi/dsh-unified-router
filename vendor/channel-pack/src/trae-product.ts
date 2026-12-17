/**
 * TRAE CN 稳定版调用身份。登录与聊天/目录请求使用本机 TRAE CN 3.4.32 的客户端号，
 * 不是旧 SOLO 客户端号。对话与目录路径仍是既有 v3，不是桌面 v5。
 *
 * ## 数据来源
 *
 * 全部来自本插件自己的实测（2026-11 至 2026-12）：
 *
 * - 调用身份、端点与请求头：逐项对照本机 TRAE CN 3.4.32（内置构建 2.3.115364）
 *   的实际行为验证，含客户端号、版本码与设备字段；
 * - 兜底模型表：2026-11-18 首采 `solo_agent` 通道（74 条过滤后 20 条）；
 *   2026-12-16 用本机登录态按 `batch_get_detail_param` 全通道重采为 39 条
 *   （跨 `solo_agent` / `solo_coder` / `chat_v3` / `builder_v3` / `git_ai` /
 *   `code_reviewer` / `code_review_summary` 七个可调用通道），另保留 1 条当时
 *   已下架的历史 id（`Doubao-Seed-Evolving`）兼容旧黑名单与回归断言。
 *
 * `TraeProduct` 是本插件自己的产品差异单一真相源。
 */

/**
 * 兜底模型目录中的一个条目。
 *
 * 数据来源：2026-12-16 用本机登录态实测
 * `POST {agentHost}/api/ide/v1/batch_get_detail_param`（`function_configs` 全通道，
 * 经适配器同一套 usage / 开关 / 隐藏 / 自定义模型过滤），远端目录与磁盘缓存都
 * 不可用时用此表回退。
 *
 * ⚠️ `contextWindow` 用远端 `context_window_tokens.dev`（常规模式窗口）；
 * `maxContextWindow` 用 `context_window_tokens.max`、`maxMode` 对应
 * `display_config.max_mode`，二者同时成立且 max 严格大于 dev 时离线才开放 Max 档。
 * 2026-12-16 快照里 dev 并不统一：Doubao 系 256000、`solo_coder` 老模型与多数
 * 新模型 200000、`chat_v3`/`builder_v3`/`code_review_summary` 的小模型 116000、
 * `git_ai` 34096、`code_reviewer` 136192；Max 档多为 1_000_000，
 * `mimo-v2.6-*` 为 981_504。
 */
export interface TraeFallbackModel {
  id: string
  name: string
  contextWindow: number
  /**
   * 该模型在远端目录所属的可调用通道（`function`）。纯兜底路径下 `channelFor`
   * 据此选出站通道；缺省回退 `product.function`（`solo_work_lite`）。
   *
   * ⚠️ 不能让 `solo_coder` / `chat_v3` / `builder_v3` / `git_ai` 等通道模型统一
   * 走默认通道：实测发错通道上游回流内 `4001 param is invalid`（见
   * `TraeProduct.channels` 注释）。
   */
  channel?: string
  /**
   * 远端 `display_config.max_mode === true` 的策展标记。必须与
   * `maxContextWindow`（且严格大于常规窗口）同时成立，离线才认定具备独立 Max 档；
   * 只有标记、没有更大窗口的模型（如 `glm-5` / `kimi-k2.6`）不填这两个字段。
   * ⚠️ 仅在**无远端/缓存目录的纯兜底**路径参与判定；在线时 Max 只认真实远端元数据，
   * 避免凭本地表给上游未标记的模型附加 `strategy=max`。
   */
  maxMode?: boolean
  /** Max 档上下文窗口（`context_window_tokens.max`，通常 1_000_000）。 */
  maxContextWindow?: number
  /** Max 档输出上限（`model_detail_list` 的 `__max` 明细，通常 64_000）。 */
  maxModeOutputTokens?: number
  /** 常规档输出上限（`model_detail_list` 的 `__dev` 明细）；缺省用产品级兜底值。 */
  maxOutputTokens?: number
  /** 实测的思考档位配置（离线或未刷新远端时兜底）。 */
  reasoningConfig?: {
    options: readonly string[]
    defaultLevel?: string
    supportThinking?: boolean
  }
  /** 实测的图片多模态支持（离线或未刷新远端时兜底）。 */
  multimodal?: boolean
  /** 已知的上游内部/隐藏条目（远端不可用时也不该出现在目录里）。 */
  isHidden?: boolean
  /**
   * 订阅限定：仅付费会员（Pro / Pro+ / Ultra / Express）可调用，免费账号不可用。
   * 判据来自官方内置模型文档的会员门槛声明（见各条目注释），不按倍率推断。
   */
  subscriptionOnly?: boolean
  stale?: boolean
  staleReason?: string
}

// Standard individual-plan credit rates from TRAE's builtin-model offers.
// The live per-account catalog supplies any currently applicable discount.
export const TRAE_REFERENCE_RATES: Readonly<Record<string, number>> = {
  'Doubao-Seed-2.1-Turbo': 0.4,
  'Doubao-Seed-2.1-Pro': 0.8,
  'Doubao-Seed-Evolving': 0.8,
  'Doubao-Seed-Code': 0.12,
  'deepseek-v4.1-flash': 0.12,
  'DeepSeek-V4-Pro-Official': 0.72,
  'glm-5.3': 0.78,
  'glm-5.2': 0.78,
}

/**
 * TRAE 产品配置。
 */
export interface TraeProduct {
  /** provider 标识：注册到 `ctx.llm` 的路由名，也是账号列表的 provider 字段值。 */
  id: 'trae'
  /** 设置页 / 模型选择器展示名。 */
  displayName: string
  /** 上游 API 基址（Agent 服务：对话 + 模型列表）。 */
  agentHost: string
  /** 签到/积分/Ug 基址。 */
  ugHost: string
  /** OAuth/认证基址（ExchangeToken / GetUserInfo）。 */
  oauthHost: string
  /** 登录门户基址。 */
  consoleHost: string
  /** 客户端 ID（OAuth2 的 client_id）。 */
  clientId: string
  /** App ID（请求头 X-App-Id）。 */
  appId: string
  /**
   * IDE 版本号（控制模型可用性：0.1.52 才能用 glm-5.3）。
   *
   * 版本号是「模型可用的准入条件」—— 上游按 `X-Ide-Version` / `X-App-Version-Code`
   * 决定哪些模型可以返回，版本过低时 glm-5.3 等新模型会报 `4001 param is invalid`。
   */
  ideVersion: string
  /** IDE 版本号代码（日期式，如 `20260811`）。 */
  ideVersionCode: string
  /** 设备品牌（请求头 X-Device-Brand）。 */
  deviceBrand: string
  /** 操作系统版本（请求头 X-OS-Version）。留空则按宿主 `os.release()` 现算，不写死 macOS 版本。 */
  osVersion: string
  /**
   * **默认**对话通道（`function`），模型未标明所属通道时使用。
   *
   * ⚠️ 它不是「唯一的通道」——各通道模型集不同，真正的通道归属由远端目录
   * 的每条 `function` 决定（见 {@link channels}）。
   */
  function: string
  /**
   * **可调用通道白名单**，**顺序即优先级**。
   *
   * 真实 CN IDE 用 `batch_get_detail_param` 一次查 22 个 function，每个
   * function 各自一套模型目录；同一条目在不同通道的可用性（`is_custom_model`
   * / `is_invisible_to_user` / `config_switch`）**可以不同**，而且
   * **模型只在列出它的通道里可调用**（发错通道 → 流内错误码）。
   *
   * ⚠️ **本表是白名单，不只是排序表**（Issue IKJOZ7）：上游下发的 22 个
   * function 里，**只有一部分**在本插件的推理端点
   * （`/api/agent/v3/llm_utils_chat`）下真正可调用。此前实现让 `parseTraeBatchModelList`
   * 「目录声明了什么通道就照着发什么通道」，于是 38 条目录里有 **19 条（50%）**
   * 带着不可调用的 `function`（`chat` / `builder` / `inline_chat` / `git_ai` …），
   * 用户一选中就稳定失败 —— 而报错文案（`the model is unknown` /
   * `param is invalid`）指向**模型**，极易误判成「这个模型坏了」。
   *
   * 逐通道实测（2026-10-04，真实凭据，每个 function 各发一次最小请求；
   * 脚本 `scripts/probe-trae-channel-callable.mjs`）：
   *
   * | 结果 | function |
   * |---|---|
   * | ✅ 可调用（**本表内容，15 个**） | `solo_agent` / `solo_work_lite` / `solo_agent_remote` / `solo_work_remote` / `solo_agent_lite` / `solo_design_lite` / `solo_design_remote` / `solo_coder` / `chat_v3` / `builder_v3` / `git_ai` / `code_reviewer` / `code_review_summary` / `multimodal` / `system_diagnosis` |
   * | ❌ 稳定被拒 | `chat`（`code=4023 the model is unknown`）/ `builder`（`4001 param is invalid`）/ `inline_chat`（`3003 model service is unavailable`） |
   * | ⚪️ 目录恒空 | `ui_builder_v2` / `solo_builder` / `custom_agent_generation` / `utils` |
   *
   * ⚠️ 与 issue 原文的两处差异（都以上表实测为准，别照抄 issue 的推测）：
   * - **`chat_v3` 是可调用的**，不要与 `chat` 混为一谈（issue 把二者并列怀疑）；
   * - **`solo_coder` 首测超时、复测 4/4 成功** ⇒ 归为可调用；其独有模型
   *   （`minimax-m2.7` 等）因此得以保留。
   *
   * ⚠️ **顺序即优先级**：同一模型被多个白名单通道列出时，取更靠前者
   * （见 `parseTraeBatchModelList` 的规则 2）。`solo_agent` 排首位是对齐官方
   * Auto Mode 选择器；`solo_work_lite` 紧随其后以保既有模型的通道尽量不变。
   * `solo_coder` 排在 `builder_v3` 之前（2026-12-17 调整）：两通道同时列出的
   * `minimax-m2.7` / `qwen-3.6-plus` 在 `solo_coder` 声明 200K/32K、`builder_v3`
   * 只有 116K/16K，且倍率相同（0.27 / 0.26，真拉核对），取更大档不改计费。
   * 专用通道（`multimodal` / `git_ai` / `code_reviewer` …）排末尾：只有当某个
   * 模型**不在**任何通用通道里时，才会落到它们上面（如
   * `multimodal_image_kimi-k2.5`）。
   *
   * 可用 `DSH_TRAE_CHANNELS`（逗号分隔）覆盖以试验其它通道 —— ⚠️ 覆盖的是
   * **整张白名单**，写错即过滤掉全部模型（这是有意的：宁可空目录，也不要
   * 再让不可调用的通道流出去）。
   */
  channels: readonly string[]
  /**
   * 远端不可用时的兜底输出上限（`max_tokens`）。
   *
   * 2026-11-18 实测 `solo_agent` 全部 20 个保留模型的
   * `model_detail_list[__dev].max_tokens` 均为 **32000**；Max 模式那条
   * 明细是 128000（2026-12-17 服务端升级，此前 64000），由远端
   * `maxModeOutputTokens` 表达，不在本字段范围。
   * 远端可用时**以远端为准**。
   */
  fallbackMaxOutputTokens?: number
  /**
   * 是否启用 **Max 模式**（1M 上下文）。**默认开启**，显式设 `DSH_TRAE_MAX_MODE=0` 关闭。
   *
   * 默认开的原因（用户要求）：上下文应当用**最大的那一档**。开启后只有远端
   * `display_config.max_mode === true` 的模型才会走 1M —— 未标记的模型即便
   * 开关为开也仍走常规 `dev`(200K)，见 `TraeAdapter.maxModeContextFor`，所以开启
   * 不会让任何模型失败。
   *
   * ⚠️ Max 会话向 1M 窗口里塞入远超常规的上下文，**计费倍率与常规会话不同**
   * （远端按 `strategy=max` 单独计价）。需要省额度时设 `DSH_TRAE_MAX_MODE=0`。
   *
   * 与 `Trae2api-cn` 的 `TRAE_REMOTE_MAX_MODE` 同名（但那边默认 `0`，本插件
   * 按用户要求改为默认开）。
   */
  maxMode?: boolean
  /**
   * Max 模式白名单（逗号分隔，`DSH_TRAE_MAX_MODELS`）。留空 = 所有
   * `max_mode=true` 的模型都生效；含 `*` 亦表示全部。
   *
   * 对齐 `Trae2api-cn` 的 `TRAE_REMOTE_MAX_MODELS`。
   */
  maxModeModels?: readonly string[]
  /**
   * @deprecated **不再生效**。`is_invisible_to_user` 过滤已移至
   * `parseTraeBatchModelList` 作为硬性过滤执行，不再由本开关控制。保留字段
   * 仅为避免破坏现有 profile 配置中显式设置了该值的用户。
   */
  hideInternalModels?: boolean
  /**
   * 登录 URL 的 `plugin_version` 参数（**不是** IDE 版本号）。
   *
   * 本机 TRAE CN 3.4.32 内置构建 `2.3.115364`。与 `ideVersion` 是两个独立字段：
   * 前者是登录门户认的插件版本，后者是 chat 端点的应用版本。
   */
  pluginVersion: string
  /** 默认凭据 ref（无账号池时的单凭据回退）。 */
  defaultCredentialRef: string
  /** User-Agent。 */
  userAgent: string
  /** 远端模型列表不可用时的兜底模型目录。 */
  fallbackModels: readonly TraeFallbackModel[]
}

/** 上游 API 基址（Agent 服务）。 */
export const TRAE_AGENT_HOST = 'https://trae-api-cn.mchost.guru'
/** 签到/积分/Ug 基址。 */
export const TRAE_UG_HOST = 'https://api.trae.cn'
/** OAuth/认证基址。 */
export const TRAE_OAUTH_HOST = 'https://api.trae.com.cn'
/** 登录门户基址。 */
export const TRAE_CONSOLE_HOST = 'https://www.trae.cn'

/**
 * 兜底模型目录（39 个在线模型 + 1 个历史保留；2026-12-16 全通道重采，
 * 2026-12-17 随版本码升级重采）。
 *
 * 来源：`POST {agentHost}/api/ide/v1/batch_get_detail_param`（真实 CN IDE 用的
 * 批量目录端点，`functions` 一次传全部 22 个）。2026-12-17 以
 * `ideVersionCode=20261217` 对返回的全部可调用通道按适配器同一口径过滤，
 * 得到 39 条，按通道分组列出：`solo_agent` 23、`solo_coder` 11、`builder_v3` 1、
 * `git_ai` 2、`code_reviewer` 1、
 * `code_review_summary` 1。过滤口径：
 * - `usage === 'chat_completion'`（排除 summary / 非对话条目）；
 * - `config_switch !== false`（排除上游已停用）；
 * - `is_invisible_to_user !== true`（排除官方隐藏条目，54 条因此剔除）；
 * - `display_config.is_custom_model !== true`（排除需用户自行配置的自定义模型）；
 * - 所属 `function` 须在 {@link TRAE_CHANNELS} 可调用通道白名单内。
 *
 * 2026-11-18 首采时只取 `solo_agent`（74 条过滤后 20 条），旧表因此缺
 * `solo_coder` / `chat_v3` / `builder_v3` / `git_ai` 等通道模型；这些模型在纯
 * 离线兜底时必须带各自的 `channel`，否则 `channelFor` 回退默认的
 * `solo_work_lite` 通道会发错通道（上游回流 `4001 param is invalid`）。
 * ⚠️ 顺序照抄远端返回顺序，不重排；`name` 用远端 `display_config.display_name`。
 * ⚠️ `contextWindow` 用 `context_window_tokens.dev`（常规窗口），各通道并不统一：
 * Doubao 系 256000、`solo_agent` 主力 350000、`solo_coder` 老模型 200000、
 * `builder_v3` / `code_review_summary` 小模型 116000、`code_reviewer` 136192、
 * `git_ai` 34096。20 个模型另带 `maxMode: true` + 严格更大的 `maxContextWindow`
 * （多为 1_064_000，`mimo-v2.6-*` 为 1_045_504）与 `maxModeOutputTokens`（128_000）；
 * 只有 `max_mode` 标记但 max 窗口等于 dev 的 8 个模型（`Doubao-Seed-2.0-Code` /
 * `glm-5.1` / `glm-5v-turbo` / `glm-5` / `DeepSeek-V4-Flash` / `DeepSeek-V4-Pro` /
 * `kimi-k2.5` / `kimi-k2.6`）与缺 max 窗口的 2 个（`qwen-3.5` / `deepseek-V3.1`）
 * **不**写 Max 字段，与适配器「max 必须严格大于常规窗口」的判定保持一致。
 * ⚠️ 常规输出上限主流为 32000（走产品级 `fallbackMaxOutputTokens`），小窗口通道
 * 模型为 16000 / 8192 / 4096，逐条用 `maxOutputTokens` 表达。
 * ⚠️ `Doubao-Seed-Evolving` 在 2026-12-16 远端目录已下架，仅作历史 id 保留
 * （旧黑名单、推荐与徽标回归仍引用）；无新的 Max 证据，不标 Max。
 * ⚠️ `Kuka-T`（显示名 Coze-2.2-Turbo）**不入兜底表**：它是 2026-12-03 至 12-17
 * 的限时免费体验模型（每日限次、0 积分），且只在版本码 ≥20260925 时下发；
 * 试用期在线目录可见，结束后大概率下架，写进永久兜底表会离线给出死模型。
 */
/**
 * **订阅限定（付费专用）模型 id 集合**（2026-11-26 用户核实）。
 *
 * 依据：Qwen4（`qwen4-max`）、GLM-5.4（`glm-5.4`）、Kimi-K3.1 系列
 * （`kimi-k3.1-pro` / `kimi-k3.1-pro-highspeed`）只有付费订阅账号（会员/速通权益）
 * 能调用，免费账号调用会被上游拒绝。
 *
 * ⚠️ 远端目录**不下发**订阅标志，因此只能按 id 策展：{@link TRAE_FALLBACK_MODELS}
 * 里这 4 个 id 也冗余带了 `subscriptionOnly: true`（离线展示用），但本集合才是
 * 覆盖「远端在线 / 兜底离线」两条路径的唯一权威来源（`listAllModels()` 对集合与
 * 策展标志任一命中即挂标）。集合只放**已核实的 id**，不要按倍率或猜测扩充。
 */
export const TRAE_SUBSCRIPTION_ONLY_MODELS: ReadonlySet<string> = new Set([
  'qwen4-max',
  'glm-5.4',
  'kimi-k3.1-pro',
  'kimi-k3.1-pro-highspeed',
])

const TRAE_EFFORTS_2 = Object.freeze({ options: ['light', 'high'], defaultLevel: 'high', supportThinking: true })
const TRAE_EFFORTS_3_HIGH = Object.freeze({ options: ['light', 'high', 'extra_high'], defaultLevel: 'high', supportThinking: true })
const TRAE_EFFORTS_3_XHIGH = Object.freeze({ options: ['light', 'high', 'extra_high'], defaultLevel: 'extra_high', supportThinking: true })

const TRAE_FALLBACK_MODELS: readonly TraeFallbackModel[] = [
  // ── 通用 Agent 通道（官方 Auto Mode 首选；2026-12-17 版本码 20261217 目录 23 条） ──
  // 2026-12-17 服务端目录升级：主力常规窗口 200000→350000、Max 1000000→1064000
  // （mimo 981504→1045504）、Max 输出 64000→128000。原 chat_v3 的 2.2-turbo 与
  // 1214 日期快照在新版本码下也落 solo_agent（1214 升级为 350K/1064000/128K）。
  { id: 'Doubao-Seed-Code', name: 'Seed-Code', channel: 'solo_agent', contextWindow: 256_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_2, stale: true, staleReason: '上游目录已有同用途后继 Seed-2.0-Code。' },
  { id: 'Doubao-Seed-2.1-Turbo', name: 'Seed-2.1-Turbo', channel: 'solo_agent', contextWindow: 256_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_2 },
  { id: 'glm-5.4', name: 'GLM-5.4', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_3_XHIGH, subscriptionOnly: true },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_3_XHIGH },
  { id: 'glm-5.3-flashx', name: 'GLM-5.3-FlashX', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_3_XHIGH },
  { id: 'glm-5.3', name: 'GLM-5.3', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: false, reasoningConfig: TRAE_EFFORTS_3_XHIGH },
  { id: 'minimax-m4-highspeed', name: 'MiniMax-M4-Highspeed', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_3_XHIGH },
  { id: 'minimax-m4', name: 'MiniMax-M4', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_3_XHIGH },
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_3_HIGH },
  { id: 'DeepSeek-V4-Pro-Official', name: 'DeepSeek-V4-Pro', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: false, reasoningConfig: TRAE_EFFORTS_3_HIGH },
  { id: 'kimi-k3.1-pro-highspeed', name: 'Kimi-K3.1-Pro-Highspeed', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_3_XHIGH, subscriptionOnly: true },
  { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_3_XHIGH, subscriptionOnly: true },
  { id: 'kimi-k3', name: 'Kimi-K3', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_3_XHIGH, stale: true, staleReason: '同目录已有 Kimi-K3.1-Pro。' },
  { id: 'mimo-v2.6-flash', name: 'MiMo-V2.6-Flash', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_045_504, maxModeOutputTokens: 128_000, multimodal: true },
  { id: 'mimo-v2.6-pro', name: 'MiMo-V2.6-Pro', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_045_504, maxModeOutputTokens: 128_000, multimodal: true },
  { id: 'minimax-m3.1-flash', name: 'MiniMax-M3.1-Flash', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_3_XHIGH },
  { id: 'minimax-m3', name: 'MiniMax-M3', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, stale: true, staleReason: '同目录已有 MiniMax-M3.1-Flash。' },
  { id: 'step-5-preview', name: 'Step-5', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_2 },
  { id: 'qwen4-max', name: 'Qwen4-Max', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_3_HIGH, subscriptionOnly: true },
  { id: 'qwen3.8-flash', name: 'Qwen3.8-Flash', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_3_HIGH },
  { id: 'qwen3.8-max', name: 'Qwen3.8-Max', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_3_HIGH },
  { id: 'doubao-seed-2.2-turbo', name: 'Seed-2.2-Turbo', channel: 'solo_agent', contextWindow: 256_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_2 },
  { id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek-V4.1-Flash-1214', channel: 'solo_agent', contextWindow: 350_000, maxMode: true, maxContextWindow: 1_064_000, maxModeOutputTokens: 128_000, multimodal: true, reasoningConfig: TRAE_EFFORTS_3_HIGH },

  // ── builder_v3 通道（1 条） ──
  { id: 'Doubao-Seed-2.1-Pro', name: 'Seed-2.1-Pro', channel: 'builder_v3', contextWindow: 116_000, maxOutputTokens: 16_000, multimodal: true },

  // ── solo_coder 通道（11 条，多为上一代模型） ──
  // minimax-m2.7 / qwen-3.6-plus 原落 builder_v3（116K/16K）；2026-12-17 通道
  // 优先级调整后取 solo_coder 的 200K/32K（倍率相同，上游 __dev 明细 32000，
  // 走产品级兜底输出）。max_mode 标记虽为 true，但 max==dev / 缺 max，不开 Max。
  { id: 'minimax-m2.7', name: 'MiniMax-M2.7', channel: 'solo_coder', contextWindow: 200_000, multimodal: false },
  { id: 'qwen-3.6-plus', name: 'Qwen3.6-Plus', channel: 'solo_coder', contextWindow: 200_000, multimodal: true },
  { id: 'Doubao-Seed-2.0-Code', name: 'Doubao-Seed-2.0-Code', channel: 'solo_coder', contextWindow: 184_000, maxOutputTokens: 16_000, multimodal: true },
  { id: 'glm-5.1', name: 'GLM-5.1', channel: 'solo_coder', contextWindow: 200_000, multimodal: false },
  { id: 'glm-5v-turbo', name: 'GLM-5V-Turbo', channel: 'solo_coder', contextWindow: 200_000, multimodal: true },
  { id: 'glm-5', name: 'GLM-5', channel: 'solo_coder', contextWindow: 200_000, multimodal: false },
  { id: 'DeepSeek-V4-Flash', name: 'DeepSeek-V4-Flash', channel: 'solo_coder', contextWindow: 200_000, multimodal: false },
  { id: 'DeepSeek-V4-Pro', name: 'DeepSeek-V4-Pro', channel: 'solo_coder', contextWindow: 200_000, multimodal: false },
  { id: 'kimi-k2.6', name: 'Kimi-K2.6', channel: 'solo_coder', contextWindow: 200_000, multimodal: true },
  { id: 'kimi-k2.5', name: 'Kimi-K2.5', channel: 'solo_coder', contextWindow: 200_000, multimodal: true },
  { id: 'qwen-3.5', name: 'Qwen3.5-Plus', channel: 'solo_coder', contextWindow: 200_000, multimodal: true },

  // ── git_ai 通道（2 条，小窗口代码模型） ──
  { id: 'deepseek-V3', name: 'DeepSeek-V3', channel: 'git_ai', contextWindow: 34_096, maxOutputTokens: 4_096, multimodal: false },
  { id: 'doubao-2.0-mini', name: 'doubao-2.0-mini', channel: 'git_ai', contextWindow: 34_096, maxOutputTokens: 4_096, multimodal: false },

  // ── code_reviewer 通道（1 条） ──
  { id: 'deepseek-V3.1', name: 'DeepSeek-V3.1-Terminus', channel: 'code_reviewer', contextWindow: 136_192, maxOutputTokens: 8_192, multimodal: false },

  // ── code_review_summary 通道（1 条） ──
  { id: 'glm-4.7', name: 'GLM-4.7', channel: 'code_review_summary', contextWindow: 116_000, maxOutputTokens: 16_000, multimodal: false },

  // ── 历史保留：2026-11-18 兜底表收录、2026-12-16 远端目录已下架；保留以兼容旧黑名单/推荐/徽标回归，无新 Max 证据不标 Max ──
  { id: 'Doubao-Seed-Evolving', name: 'Seed-Evolving', channel: 'solo_agent', contextWindow: 256_000, multimodal: true },
]

/**
 * **可调用通道白名单**（顺序即优先级，详见 `TraeProduct.channels` 的注释）。
 *
 * 内容来自逐通道实测（2026-10-04）：只放行在
 * `/api/agent/v3/llm_utils_chat` 下真正可调用的 15 个 function。
 * `chat` / `builder` / `inline_chat` 实测稳定被拒，**不得**放入；
 * `ui_builder_v2` / `solo_builder` / `custom_agent_generation` / `utils`
 * 目录恒空，放进来也无意义。
 *
 * 前三条是通用通道（官方 Auto Mode 用的就是它们），其余为专用通道：
 * - `solo_agent`：**首位**，对应 Auto Mode 的模型列表，包含最多的模型
 *   （实测 18 条）与 `display_contact_config` / `reasoning_effort_config`。
 * - `solo_work_lite`：本项目既有通道。⚠️ 历史注释说 `glm-5-turbo` / `sagitta`
 *   在此可用 —— 那两个模型**已从目录下架**（2026-10-04 实测不在任何通道里），
 *   该说法是过期快照，不要据此断言。
 * - `solo_agent_remote`：补上 agent 专有模型（`glm-5.1` / `kimi-k2.7-code` 等）。
 * - `solo_coder` 在 `builder_v3` 之前（2026-12-17）：共享模型取更大窗口档，
 *   见 `TraeProduct.channels` 注释。
 *
 * 可用 `DSH_TRAE_CHANNELS`（逗号分隔）覆盖。
 */
export const TRAE_CHANNELS: readonly string[] = resolveChannelList(
  process.env.DSH_TRAE_CHANNELS,
)

/** 解析 `DSH_TRAE_CHANNELS`；空/非法时回退默认通道列表。 */
function resolveChannelList(raw: string | undefined): readonly string[] {
  const fallback: readonly string[] = [
    // ── 通用通道（顺序即优先级）──
    'solo_agent',
    'solo_work_lite',
    'solo_agent_remote',
    'solo_work_remote',
    'solo_agent_lite',
    // ── 专用通道（只有通用通道都不含某模型时才会命中）──
    'chat_v3',
    'solo_coder',
    'builder_v3',
    'solo_design_lite',
    'solo_design_remote',
    'git_ai',
    'code_reviewer',
    'code_review_summary',
    'multimodal',
    'system_diagnosis',
  ]
  if (raw === undefined) return fallback
  const parsed = raw.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
  return parsed.length > 0 ? parsed : fallback
}

/** 解析布尔型开关环境变量；只有显式真值才算开启。 */
function isTruthyFlag(raw: string | undefined): boolean {
  if (raw === undefined) return false
  const value = raw.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes'
}

/**
 * 解析 `DSH_TRAE_MAX_MODE`；**默认开启**（用户要求「上下文用最大的那一档」）。
 *
 * 只有显式假值（`0` / `false` / `no` / `off`）才关闭 —— 与
 * `isTruthyFlag` 的「默认关」语义相反，故单列一个函数，不要混用。
 */
function resolveMaxModeFlag(raw: string | undefined): boolean {
  if (raw === undefined) return true
  const value = raw.trim().toLowerCase()
  return !(value === '0' || value === 'false' || value === 'no' || value === 'off')
}

/**
 * 解析 `DSH_TRAE_MAX_MODELS` 白名单。
 *
 * 留空返回 `undefined`（而非空数组）：空数组在下游是「白名单存在但什么都不匹配」
 * 的语义，会把 Max 模式**全部**关掉，与「留空 = 全部生效」相反。
 */
function resolveMaxModeModels(raw: string | undefined): readonly string[] | undefined {
  if (raw === undefined) return undefined
  const parsed = raw.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
  return parsed.length > 0 ? parsed : undefined
}

/**
 * TRAE provider 配置。
 */
export const TRAE: TraeProduct = {
  id: 'trae',
  displayName: 'TRAE (字节)',
  agentHost: TRAE_AGENT_HOST,
  ugHost: TRAE_UG_HOST,
  oauthHost: TRAE_OAUTH_HOST,
  consoleHost: TRAE_CONSOLE_HOST,
  clientId: 'ono9krqynydwx5',
  appId: '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
  // 本机 TRAE CN 3.4.32 的稳定版客户端号与 appVersion。
  // ideVersionCode 须 ≥20260901 才能解锁服务端模型配置（实测）；product.json 的 traeVersionCode=20250325
  // 是桌面遥测值，不是聊天/目录请求的版本码，照抄会落入 config item is empty。
  // ⚠️ 版本码是服务端配置选择的门槛，桌面端经域配置动态取得
  // （extension.js `getDomainConfig().xVersionCode`），本值是实测快照、需定期重测：
  // 2026-12-17 实测 ≥20260925 解锁新目录（Kuka-T/Coze-2.2-Turbo、solo_agent 主力
  // 350K/1064000/128K）；20260918 及以下仍回旧目录（200K/1M/64K、无 Kuka-T）。
  // 服务器接受 3.4.32 + 新版本码的组合（目录 HTTP 200，聊天正常进入排队）。
  ideVersion: '3.4.32',
  ideVersionCode: '20261217',
  deviceBrand: 'PC',
  osVersion: '',
  function: 'solo_work_lite',
  channels: TRAE_CHANNELS,
  fallbackMaxOutputTokens: 32_000,
  maxMode: resolveMaxModeFlag(process.env.DSH_TRAE_MAX_MODE),
  maxModeModels: resolveMaxModeModels(process.env.DSH_TRAE_MAX_MODELS),
  hideInternalModels: isTruthyFlag(process.env.DSH_TRAE_HIDE_INTERNAL),
  pluginVersion: '2.3.115364',
  defaultCredentialRef: 'TRAE_ACCESS_TOKEN',
  userAgent: 'Trae CN/3.4.32',
  fallbackModels: TRAE_FALLBACK_MODELS,
}
