/**
 * Qoder 产品配置。
 *
 * Qoder 的协议与现有四个 provider **都不同源**：
 *
 * ## 数据来源
 *
 * 全部来自本机 Qoder 0.3.4 产物逆向 + 实测，详见
 * `docs/superpowers/specs/2026-09-19-qoder-provider-design.md` §2。
 * 逆向目标：
 * - `C:\Users\Jet\AppData\Local\Programs\Qoder\resources\app.asar`
 * - `...\@qoder-ai\qoder-agent-sdk\dist\_worker\qoder-worker-runtime.obf.mjs`
 *   （字符串经 `_$d = base64 → XOR("tqrRVttEZQ4G")` 编码）
 */

/** 兜底模型目录中的一个条目（字段口径见下方 `QODER_FALLBACK_MODELS` 的注释）。 */
export interface QoderFallbackModel {
  /** 模型目录 **key**（如 `qfmodel`）。
   * ⚠️ **必须走加密端点** `agent_chat_generation` —— 公开的
   * `/model/v1/chat/completions` 不认这些 key（见 `src/qoder-request.ts`）。 */
  id: string
  /** 展示名（取自目录 `display_name`）。 */
  name: string
  /**
   * 上下文窗口（**总上下文**，DSH 以它 × 0.8 作压缩阈值）。
   *
   * 优先取目录给出的默认档，不作为可选档位的上限。
   */
  contextWindow: number
  /** Only the exact sizes advertised for this model. */
  contextOptions?: readonly number[]
  /** 是否接受图片输入（远端 `is_vl`；实测 17 个全为 true）。 */
  supportsImage?: boolean
  /** 默认禁用的备选模型；综合渠道价格、后继型号和用途判断，可手动启用。 */
  stale?: boolean
  /** 默认禁用的具体原因；不是上游不可用的判定。 */
  staleReason?: string
  /** 渠道已核实的单次输出上限。 */
  maxTokens?: number
  /** 是否支持思考档位（远端 `is_reasoning`）。 */
  supportsThinking?: boolean
  /** 是否免费额度模型（远端 `is_free`）。 */
  isFree?: boolean
  /**
   * 订阅限定：仅付费订阅账号可调用，免费账号不可用。
   *
   * ⚠️ 与 {@link isFree} / {@link priceFactor} 独立。Qoder 的会员门槛由上游目录
   * `strategies[].tag`（对照账号 `tags`/`soft_status`）表达，CLI `--list-models`
   * 只回 id/name、不下发该标志，故策展表暂无已核实的订阅限定条目；待富目录
   * （`--sdk daemon.get_models`）接入后按 strategies 填充，不凭倍率推断。
   */
  subscriptionOnly?: boolean
  /**
   * 计费倍率（目录 `price_factor`）。
   *
   * ⚠️ 字段名是 **`price_factor`**，不是 `cost_multiplier`（后者不存在于
   * Qoder 目录；`cost_multiplier` 是有道 LobsterAI 的字段，别混淆）。
   *
   * ⚠️ **它是「目录下发那一刻」的生效价，会随错峰窗口变化** ——
   * 窗口内是折后价、窗口外是原价。因此本表存的是**采集时刻的值**，
   * 展示时须结合 {@link QoderModelPromotion} 的窗口**本地推算**当前价
   * （见 `qoderDisplayName`），不要把它当成恒定原价。
   *
   * 实测本机 catalog（2026-09-21，17 个 chat 模型）：
   * `qfmodel`（Qwen3.8-Flash）= **0**、`qmodel` = 0.04、`qmodel_latest`/
   * `dfmodel`/`gfmodel` = 0.1 …… `smodel`（Sonus）= 8。
   *
   * **0 是合法值**（免费），故不能用 `!== undefined && > 0` 过滤 ——
   * 那会把用户最关心的免费模型漏掉。
   */
  priceFactor?: number
  /**
   * 促销前的原价倍率（目录 `original_price_factor` / `before_promotion_price_factor`）。
   *
   * 与 {@link priceFactor} 是**两个独立字段**：实测 `qfmodel` 的
   * `price_factor=0` 而 `original_price_factor=0.1`，即免费额度是在原价
   * 0.1 的基础上打折到 0。只在两者不同时才值得展示。
   */
  originalPriceFactor?: number
  /**
   * 错峰折扣（目录 `promotion`）。
   *
   * ⚠️ **`active` 是「目录下发那一刻」的快照，不可作为长期判据**：
   * 用户长时间不重启客户端时它会过期。真实窗口由 `windowStart`/`windowEnd`
   * 描述且稳定，故展示时**按当前时间本地推算**是否在窗口内
   * （见 `qoderDisplayName` 的 `promotionActiveNow`），`active` 仅作回退。
   *
   * 实测三档（`qfmodel` 无 promotion；`qmodel_38max` 是 4 折、
   * `qmodel_latest` 是 2 折），窗口统一为 22:00–08:00（Asia/Singapore）。
   *
   * 关系式（实测三条全部吻合）：
   * `priceFactor === beforePromotionPriceFactor × discountFactor`
   * —— 故可据原价与折扣推算任意时刻的生效价。
   */
  promotion?: QoderModelPromotion
  /**
   * 可选思考档位（远端 `thinking_config.enabled.efforts` 的**键**）。
   *
   * ## ⚠️ 三个必须记住的口径
   *
   * 1. **取值来源是 `efforts` 的键名，不是值**：目录形如
   *    `efforts: { xhigh: {}, low: {}, medium: { is_default: true } }`，
   *    键即档位 id。本字段按**目录原始顺序**保存（客户端也按对象键序渲染）。
   * 2. **`*`（`is_default`）是"默认选中"，不是"多选"**：
   *    IDE 里是**下拉单选**，「极高/低/中」三选一，默认落在「中」
   *    （见 {@link defaultEffort}）。
   * 3. **「关闭思考」不在这个数组里** —— 它由 `disabled` 分支决定，
   *    通过 {@link supportsDisable} 表达。客户端是在 `gU()` 里**追加** `none` 的：
   *    `gU(A){ let e=…efforts; return A.supports_disabled||A.supportsDisabled||e.includes("none") ? e : [...e,"none"] }`
   *    —— 故这里**不要**手动塞 `none`，否则会与 `supportsDisable` 语义重复。
   *
   * ⚠️ **档位必须在客户端的白名单内**才会被接受，不在的会被 `ao()`
   * **静默丢弃**。白名单（asar 常量 `Qj`）：
   * `['none','low','medium','high','xhigh','max']`；
   * 另有别名表 `_lc`：`disabled`→`none`、`off`→`none`。
   * 官方 UI 的中文名（asar i18n `settings.efforts`）：
   * `none:关闭思考 / minimal:最小 / low:低 / medium:中 / high:高 / xhigh:极高 / max:最大`。
   */
  efforts?: readonly string[]
  /**
   * 默认思考档位（目录 `efforts.<key>.is_default === true` 的那一项）。
   *
   * ⚠️ **必须落在 {@link efforts} 内**，否则 DSH 会拿一个不存在的档位发请求
   * （同 `trae-adapter.ts` 的教训：给不存在的档位会抛 `UNSUPPORTED_REASONING_EFFORT`）。
   * 无 `is_default` 时不设该字段，让 DSH 显示「Default」由上游自行决定。
   */
  defaultEffort?: string
  /**
   * 是否提供「关闭思考」（目录 `thinking_config.disabled` 分支存在即 true）。
   *
   * ⚠️ 与 {@link efforts} **相互独立**：实测 `gfmodel` / `gmodel` / `kmodel` 等
   * 有档位但**不能关闭**（目录无 `disabled`），而 CN 的 `qmodel` / `qmodel_latest`
   * **没有档位但能关闭**（目录只有 `disabled` + `enabled.is_default`，
   * 无 `efforts` 键）。两者不能用一个标志表达。
   */
  supportsDisable?: boolean
}

/** 目录 `promotion` 字段（错峰折扣）。 */
export interface QoderModelPromotion {
  /**
   * 目录下发时是否处于折扣时段内（远端 `active`）—— **快照值，会过期**。
   *
   * 长期运行的会话里它会与真实时段脱节，故只作回退：
   * `windowStart`/`windowEnd` 齐备时以**本地时间推算**为准。
   */
  active: boolean
  /** 折扣后倍率（远端 `discount_factor`），如 0.4 = 4 折。 */
  discountFactor?: number
  /** 折扣前倍率（远端 `before_promotion_price_factor`）。 */
  beforePromotionPriceFactor?: number
  /** 时段起点（远端 `window_start`，如 `22:00`）。 */
  windowStart?: string
  /** 时段终点（远端 `window_end`，如 `08:00`）。 */
  windowEnd?: string
  /**
   * 中文角标文案（远端 `badge.zh`，如「错峰 4 折」）。
   */
  badgeZh?: string
}

/**
 * Qoder 产品配置。
 */
export interface QoderProduct {
  /**
   * provider 标识：注册到 `ctx.llm` 的路由名，也是账号列表的 provider 字段值。
   *
   * ⚠️ 两个取值**共用同一套协议实现**（`qoder.ts` / `qoder-oauth.ts` /
   * `qoder-credits.ts` / `qoder-adapter.ts` / `qoder-request.ts`）—— 中国版与国际版
   * 的差异全部是本配置里的字段值，不存在「CN 要另写一份协议」的情况。
   * 新增同族产品时只加本联合类型的值与一份配置，**不要**复制实现文件。
   */
  id: 'qoder' | 'qodercn'
  /** 设置页 / 模型选择器展示名。 */
  displayName: string
  /** 登录与 OAuth 基址。 */
  authBase: string
  /** OpenAPI 基址（轮询、续期、userinfo 都走它）。 */
  openApiBase: string
  /**
   * 推理基址（**公开的 OpenAI 兼容端点**）。
   *
   * ⚠️ **不是** `environments.prod.inferBaseUrl`（那是 `https://api2.qoder.sh`）。
   * 推理实际走独立的 model server host `api2-v2.qoder.sh`
   * （源码 `Sja = { prod: "api2-v2.qoder.sh", ... }`）。
   *
   * ⚠️ 该端点只认**通用模型名**（`qwen-flash` 等），**不认目录 key**
   * （`qfmodel` → `Unsupported model`）。要按目录 key 推理必须走
   * `encryptedInferBase`。
   */
  inferBase: string
  /**
   * **加密推理**基址（`agent_chat_generation` 端点所在 host）。
   *
   * ⚠️ 与 `inferBase` **不是同一个 host**：加密端点走 `api2.qoder.sh`
   * （即源码里的 `environments.prod.inferBaseUrl`），实测写错会 404。
   * 请求体由 `src/qoder-request.ts` 生成，该端点**认模型目录 key**。
   */
  encryptedInferBase: string
  /**
   * OAuth client id —— **prod 环境用的那一个**（源码 `J_a` 解码值）。
   *
   * ⚠️ 两个 client id 的对应关系**容易读反**，这里记录正确语义：
   *
   * ```js
   * async function __a(A, e, t, i = true, n, r) {   // i 是第 4 参
   *   ...client_id: i ? J_a : G_a
   * }
   * // 调用点（loginWithDeviceFlow）：
   * ({authUrl, pollForCompletion} = await A(o, s, i, n(), r.signal, a))
   * //                                          ↑ n() = isProd()
   * // $Oa(){return "prod"===db()}
   * ```
   *
   * 即第 4 参是 **`isProd()`（布尔）**：prod → `true` → **`J_a`**；
   * 非 prod（daily/test）→ `false` → `G_a`。
   *
   * **真实缺陷**（用户报障）：早期把第 4 参误读成「useIdeClientId」，
   * 于是 prod 用了 `G_a`，GitHub 授权回调后被服务端拒绝，页面报
   * 「参数无效 / 你可以稍后前往 IDE 客户端并登录Qoder」。
   */
  clientId: string
  /**
   * 非 prod 环境（daily / test）用的 client id（源码 `G_a`）。
   *
   * 仅作记录 —— 本插件只支持 prod，**不要**拿它当 prod 的 client id。
   */
  testClientId: string
  /** 请求体 `metadata.context` 的客户端标识（源码 `Fp()` 的 CLI 默认值）。 */
  clientMetadata: {
    client_type: string
    business_product: string
    business_type: string
    scene: string
  }
  /**
   * `/sash/` 端点（用量、活动）的 `Cosy-ClientType` 头取值。
   *
   * ⚠️ **与 `clientMetadata.client_type` 不是同一个身份，不要合并**：
   *
   * - `clientMetadata.client_type`（`'5'` + `business_product:'cli'`）对应源码
   *   `Fp()` 的 **CLI** 默认值，用于**推理请求体**的加密信封 `metadata`；
   * - 本值（`'10'`）对应官方**桌面客户端**身份 —— 源码里是一个冻结常量
   *   `Mh = Object.freeze({ clientType: 10, businessProduct: 'app', sessionType: 'app' })`，
   *   官方拿它请求 `/sash/api/v1/me/campaigns`。
   *
   * 服务端按这个头进入活动下发分支（真实缺陷，2026-09-25 定位）：
   *
   * | `Cosy-ClientType` | `/sash/api/v1/me/campaigns` 响应 |
   * |---|---|
   * | `'5'`（旧值） | `{"showCampaign":false,"claimable":false,"campaignUrl":"","campaigns":[]}` |
   * | `'10'`（本值） | `{"showCampaign":true,…,"campaigns":[1 条 VIEW_DETAILS]}` |
   *
   * ⚠️ **`'10'` 只是必要前提，不足以拿到「可领取」的活动**。要让服务端下发
   * `CLAIM_BENEFIT/CLAIMABLE`，还必须同时带 `Cosy-MachineToken` +
   * `Cosy-MachineType`（成对，见 `src/qoder-machine.ts`）。同一账号对照：
   *
   * | 头 | 结果 |
   * |---|---|
   * | 仅 `'10'` | 1 条 `VIEW_DETAILS`，`claimable:false` |
   * | `'10'` ＋ MachineToken ＋ MachineType | **2 条**，含 `CLAIM_BENEFIT/CLAIMABLE/100` |
   *
   * 该结论由 2026-09-21 抓包（`qoder积分.pcapng` + `SSLKEYLOGFILE` 解密）
   * 与逐项消融实验共同证实，详见 `qoder-machine.ts`。
   */
  sashClientType: string
  /** `User-Agent` 头取值前缀（源码拼 `qoder/{version}`）。 */
  userAgentPrefix: string
  /** 默认凭据 ref（无账号池时的单凭据回退）。 */
  defaultCredentialRef: string
  /**
   * 单张请求图片的像素预算（issue !IKITT9）。
   */
  imagePixelBudget?: number
  /**
   * 单张请求图片的编码字节目标。
   *
   * 未配置时用 `DEFAULT_BODY_LIMITED_IMAGE_MAX_BYTES`（1 MiB）——
   * 取值的算术依据记在 `src/image-budget.ts`。
   * ⚠️ 与 raccoon 的 512 KB 不同值是**有意的**（那家硬限 10 MB），别合并。
   */
  imageMaxBytes?: number
  /**
   * 模型列表不可用时的兜底模型目录（本插件不发远端请求，恒用它）。
   *
   * ⚠️ **只有模型列表需要 WASM 签名**，不要据此推断其它端点：
   * 推理（`model/v1/chat/completions`）、用户信息（`api/v1/userinfo`）、
   * **积分余额（`sash/api/v2/me/usage`）** 都只需 Bearer。
   * 早期因「模型列表要签名」而误以为余额也要，把积分能力误登记为 false
   * （见 `src/qoder-credits.ts` 的模块注释）。
   */
  fallbackModels: readonly QoderFallbackModel[]
}

/**
 * 模型目录（**实测数据**，2026-09-20）。
 *
 * ## `id` 是目录 key，且**必须走加密端点**
 *
 * 这些 key（`qfmodel` / `dmodel` / …）是 Qoder 客户端的**真实模型标识**，
 * 但公开的 `/model/v1/chat/completions` **不认它们**：
 *
 * ```
 * {"code":"invalid_model_error","message":"Unsupported model \"qfmodel\""}
 * ```
 *
 * 客户端真实推理走**加密端点**（见 `src/qoder-request.ts`）：
 * ```
 * POST {host}/algo/api/v2/service/pro/sse/agent_chat_generation
 *      ?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1
 * body: <WASM 加密>
 * ```
 * 该端点**认这些 key**（实测 17 个全部可用）。
 *
 * ⚠️ 但请求体**必须带 `business` 字段**（见 `src/qoder-adapter.ts`）：
 * 缺了服务端会把请求路由到故障节点 `oa_qwen-plus-2025-04-28` 并返回
 * `[FAIL]node:... msg:Execution failed`。`qfmodel` 曾因此被误判为
 * 「服务端故障」（而 IDE 里同一模型完全正常）。
 *
 * ## ⚠️ 两套名字不可混用（踩过两次的坑）
 *
 * | 名字来源 | 示例 | 用途 |
 * |---|---|---|
 * | **目录 key**（本表） | `qfmodel` / `dmodel` | **加密端点**的 `model` 字段 |
 * | 通用名 | `qwen-flash` / `qwen-plus` | 公开端点的 `model` 字段（**不是**同一批模型） |
 *
 * 早期误把目录 key 发给公开端点 → `Unsupported model`；
 * 又误以为只有 11 个可用 → 表里换成通用名，结果拿到的是 Qwen3.5/2.5
 * 而非 Qwen3.8 系列（用户报障）。
 *
 * ## 数据来源
 *
 * 从本机 Qoder 的 `~/.qoder/.models/{uid}/catalog-v6` 解密取得
 * （`model_cache_decrypt`），字段逐项实测。
 *
 * ## 字段口径
 *
 * - `contextWindow`：目录 `max_input_tokens`。
 * - `supportsImage`：目录 `is_vl`（实测全为 true）。
 * - `supportsThinking`：目录 `is_reasoning`。
 * - `isFree`：目录 `is_free`（仅 Qwen3.8-Max / Qwen3.8-Flash）。
 * - `priceFactor`：目录 `price_factor`（**实测 2026-09-21，逐条对照本机
 *   catalog-v6 的 `chat` 场景**）。注意 `qfmodel` 的值是 **0**（免费），
 *   0 是合法值不能当缺失处理。
 * - `originalPriceFactor`：目录 `original_price_factor`（仅部分模型下发）。
 * - `promotion`：目录 `promotion`（错峰折扣，三档实测）。
 * - `efforts`：目录 `thinking_config.enabled.efforts` 的键。
 */
/**
 * ⚠️ **已清空**：本插件只服务 Qoder **中国版**（`QODER_CN`），国际版数据整表移除。
 *
 * 表保留为空数组而不删常量 —— `QODER` / `QoderProduct` 仍被账号探针、RPC 与
 * 适配器按类型引用（只在 `provider === 'qoder'` 时才读到这张表）。空表让国际版
 * provider 保留注册路径，但不再携带任何模型数据。
 */
const QODER_FALLBACK_MODELS: readonly QoderFallbackModel[] = []

/** Qoder provider 配置（国际版）。 */
export const QODER: QoderProduct = {
  id: 'qoder',
  displayName: 'Qoder',
  authBase: 'https://qoder.com',
  openApiBase: 'https://openapi.qoder.sh',
  inferBase: 'https://api2-v2.qoder.sh',
  encryptedInferBase: 'https://api2.qoder.sh',
  clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
  testClientId: 'e93fe488-5778-4c35-a6fc-0f54ed7b3139',
  clientMetadata: {
    client_type: '5',
    business_product: 'cli',
    business_type: 'agent',
    scene: 'assistant',
  },
  // 官方桌面客户端身份（源码常量 `Mh.clientType`）。仅用于 `/sash/` 端点。
  sashClientType: '10',
  userAgentPrefix: 'qoder',
  defaultCredentialRef: 'QODER_ACCESS_TOKEN',
  fallbackModels: QODER_FALLBACK_MODELS,
}

/**
 * 中国版目录：以用户提供的官方客户端截图为准，公开文档复核于 2026-11-02；
 * 2027-01-02 按官方模型下线公告移除已下线的 Kimi-K2.8-Preview（`kmodel`）。
 * 仅包含 CN 已确认的 12 项；不把国际版档位或免费活动加入 CN。
 * 倍率保留该账号采样值（含错峰折扣），实际价格以客户端为准。
 * 上下文采用官方 200K / 400K / 1M 档位；思考档位保留官方截图取值。
 * 默认选型与来源见根目录 MODEL-CURATION.md；标为备选不代表上游不可用。
 */
const QODER_CN_FALLBACK_MODELS: readonly QoderFallbackModel[] = [
  // ⚠️ **本表按上游目录接口逐项对齐**（`GET /algo/api/v2/model/list` 的 `chat`
  // 分组，2026-11-26 实测）。`id` 是**真实调用 key**，不是显示名 —— 两者常常
  // 不同（Qwen4-Max=`qmodel_latest`、GLM-5.4=`gmodel_latest`、
  // Step-5-Preview=`jmodel`）；拿显示名当 `model` 发请求会回落默认模型且
  // 不产出 `reasoning_content`（用户报障「Qoder 思考设置无效」）。
  //
  // `--list-models` 只作接口不可用时的回退，它对这些条目只给显示名。
  // 倍率 `0` 是合法值（免费），不能当缺失。
  { id: 'auto', name: 'Auto', contextWindow: 200_000, priceFactor: 0.3, supportsImage: true, supportsThinking: true },
  {
    id: 'qmodel_latest', name: 'Qwen4-Max', contextWindow: 1_000_000, priceFactor: 0.4,
    supportsImage: true, supportsThinking: true,
    efforts: ['xhigh', 'high', 'low'], defaultEffort: 'high', supportsDisable: true,
  },
  {
    id: 'qmodel_38max', name: 'Qwen3.8-Max', contextWindow: 200_000, priceFactor: 0.5,
    supportsImage: true, supportsThinking: true, isFree: true,
    efforts: ['xhigh', 'low', 'medium'], defaultEffort: 'medium', supportsDisable: true,
    promotion: { active: true, discountFactor: 0.4, beforePromotionPriceFactor: 0.5, windowStart: '22:00', windowEnd: '08:00', badgeZh: '错峰 4 折' },
  },
  {
    id: 'qfmodel', name: 'Qwen3.8-Flash', contextWindow: 200_000, priceFactor: 0.1,
    supportsImage: true, supportsThinking: true, isFree: true,
    efforts: ['xhigh', 'low', 'medium'], defaultEffort: 'medium', supportsDisable: true,
  },
  {
    id: 'dmodel', name: 'DeepSeek-V4-Pro', contextWindow: 1_000_000, priceFactor: 0.5,
    supportsImage: true, supportsThinking: true,
    efforts: ['high', 'max'], defaultEffort: 'max', supportsDisable: true,
  },
  // 上游 `is_reasoning:false` 但目录给了三档，实测有思考帧 —— 以档位为准。
  {
    id: 'dfmodel', name: 'DeepSeek-Flash', contextWindow: 1_000_000, maxTokens: 393_216, priceFactor: 0.1,
    supportsImage: true, supportsThinking: true,
    efforts: ['high', 'max', 'low'], defaultEffort: 'high', supportsDisable: true,
  },
  // ⚠️ 实测：`high` / `low` 档**不产出** reasoning_content（各 0 帧），
  // 只有 `max` 档会（423/540 帧）。故默认档取 `max`，并把 `max` 排在最前，
  // 让宿主默认落在能真正思考的那一档。
  {
    id: 'gmodel_latest', name: 'GLM-5.4', contextWindow: 200_000, priceFactor: 0.8,
    supportsImage: true, supportsThinking: true,
    efforts: ['max', 'high', 'low'], defaultEffort: 'max',
  },
  {
    id: 'gmodel', name: 'GLM-5.3', contextWindow: 200_000, priceFactor: 0.8,
    supportsImage: true, supportsThinking: true,
    efforts: ['high', 'low', 'max'], defaultEffort: 'high',
  },
  {
    id: 'gfmodel', name: 'GLM-5.3-Flash', contextWindow: 1_000_000, priceFactor: 0.1,
    supportsImage: true, supportsThinking: true,
    efforts: ['high', 'max'], defaultEffort: 'max',
  },
  {
    id: 'kmodel_latest', name: 'Kimi-K3.1-Pro', contextWindow: 200_000, priceFactor: 1.0,
    supportsImage: true, supportsThinking: true,
    efforts: ['high', 'low', 'max'], defaultEffort: 'high',
  },
  {
    id: 'jmodel', name: 'Step-5-Preview', contextWindow: 1_000_000, priceFactor: 0.3,
    supportsImage: true, supportsThinking: true,
    efforts: ['high', 'low', 'medium'], defaultEffort: 'high', supportsDisable: true,
  },
  {
    id: 'mmodel', name: 'MiniMax-M3.1-Flash', contextWindow: 200_000, priceFactor: 0.1,
    supportsImage: true, supportsThinking: true,
    efforts: ['xhigh', 'high', 'low', 'max', 'medium'], defaultEffort: 'xhigh',
  },

]

/**
 * Qoder CN 目录里**真实可用的调用 key**（本机 0.4.11 目录实测，2026-11-26）。
 *
 * ⚠️ 为什么必须有这张表：`qoderclicn --list-models` 输出的是**显示名**，
 * 括号里才是 key（`显示名 (key)`）。没有括号的条目（`Qwen4-Max`、`GLM-5.4`
 * 这类新上架的展示项）**只有名字、没有 key**；拿显示名当 `model` 发请求时，
 * 服务端回落到默认模型 —— 实测自称 `Qwen3.5`，且**一帧 `reasoning_content`
 * 都不返回**（用户报障「Qoder 思考设置无效」的真实原因）。
 *
 * 判据是两条独立取证：本机 0.4.11 目录的 15 个逻辑键；
 * `dsh-router-qoder` 的实测结论「显示用名字、请求用 key，拿显示名请求上游
 * 只会 404，不要照规律猜 key」。
 * 2027-01-02：`kmodel`（Kimi-K2.8-Preview）已按官方下线公告从可调用集合移除。
 */
export const QODER_CN_KNOWN_MODEL_KEYS: ReadonlySet<string> = new Set([
  'auto', 'fast',
  'gmodel', 'gfmodel', 'gm51model',
  'dmodel', 'dfmodel',
  'mmodel',
  'kmodel_latest',
  'qmodel', 'qmodel_latest', 'qmodel_38max', 'q37fmodel', 'qfmodel',
])

/**
 * 官方已下线的 Qoder CN 调用 key：旧缓存、旧 CLI 输出和远端残留条目都不能再把它们复活。
 *
 * - `kmodel`（Kimi-K2.8-Preview）：官方下线公告（2026-12-09）——
 *   常规账号 2026-12-15 00:00、Service Account 2027-01-01 00:00 下线；
 *   2027-01-02 核对时两类账号均已过下线时间。
 *   来源：https://docs.qoder.cn/product-overview/kimi-k2-8-preview-retirement
 */
export const QODER_CN_RETIRED_MODEL_KEYS: ReadonlySet<string> = new Set([
  'kmodel',
])

/** Qoder provider 配置（**中国版**）。 */
export const QODER_CN: QoderProduct = {
  // ⚠️ id 不带连字符：它同时是 cordis 服务名（`qodercnAuth`）、LLM 路由名
  // （`llm-qodercn`）与凭据 ref 前缀（`QODERCN_ACCESS_TOKEN`）的组成部分，
  // 带连字符会让服务名不符合 camelCase 惯例。
  id: 'qodercn',
  displayName: 'Qoder (中国版)',
  // E4：CN endpoint-cache.json + asar `environments.prod`（website/auth/collaboration
  // 三个都指向 qoder.cn，openApi 指向 openapi.qoder.com.cn）。
  authBase: 'https://qoder.cn',
  openApiBase: 'https://openapi.qoder.com.cn',
  // ⚠️ CN **没有**可用的公开 OpenAI 兼容端点：实测
  // `gateway.qoder.com.cn/model/v1/chat/completions` 与
  // `openapi.qoder.com.cn/model/v1/chat/completions` 都回 503（alb 无上游路由）。
  // 而 `inferBase` 在本代码里**没有任何调用方**（公开端点方案早已被加密
  // 端点取代，见 `QODER_CHAT_PATH` 同样无人使用），故这里填成与
  // `encryptedInferBase` 同值仅表示「没有独立公开端点」，**不要**据此发请求。
  // 不删该字段：删除属于与本任务无关的重构，且会牵动国际版注释。
  inferBase: 'https://gateway.qoder.com.cn',
  // E4 + E9：`algo` 网关在 CN 换域名，路径与协议同形
  // （零凭据 POST 的错误响应形态与国际版逐字节一致）。
  encryptedInferBase: 'https://gateway.qoder.com.cn',
  // E2：取自 CN asar 的 `Vpe.authClientIds.prod`。
  // ⚠️ **与国际版完全不同** —— 国际版两个 id 在 CN asar 里命中 0 次。
  // 用错的症状是「授权页 302 正常、点击授权后报参数无效」，
  // 故**不能**靠探测入口验证，必须真实登录闭环（tests/e2e/qodercn-probe）。
  clientId: '732aef47-9cf2-46a2-95fe-4cebb5d0d1fa',
  // E2：CN 的 `authClientIds.test` 与 `prod` **同一个值**，因此不存在国际版
  // `J_a` / `G_a` 被读反的那类风险。字段仍保留以免改动 `QoderProduct` 形状。
  testClientId: '732aef47-9cf2-46a2-95fe-4cebb5d0d1fa',
  // 沿用国际版的 **CLI** 身份（源码 `Fp()` 默认值）。
  // ⚠️ CN 桌面端自己用的是 `Fh`（clientType 10 / businessProduct 'app' /
  // sessionType 'app' / scene 'app'）。插件走 CLI 身份在国际版实测可用；
  // CN 是否接受由 e2e 对话探针验证 —— 若被拒，改这一组值，
  // 但**不要**顺手把下面 `sashClientType` 一起改（那是两个不同身份，
  // 见 `QoderProduct.sashClientType` 的注释）。
  clientMetadata: {
    client_type: '5',
    business_product: 'cli',
    business_type: 'agent',
    scene: 'assistant',
  },
  // E10：CN asar 里同样是 `Fh = Object.freeze({ clientType: 10, … })`。
  sashClientType: '10',
  // E11：CN asar 的 sash 请求头 UA 恒为 `"Qoder"`，与国际版一致。
  userAgentPrefix: 'qoder',
  defaultCredentialRef: 'QODERCN_ACCESS_TOKEN',
  fallbackModels: QODER_CN_FALLBACK_MODELS,
}

/**
 * 全部 Qoder 产品配置（国际版 + 中国版）。
 *
 * 顺序即 `qoderProductById()` 的查找顺序，也是续期调度遍历的顺序。
 * 新增同族产品（如将来的其它区域版本）只在此追加一项 + 一份配置，
 * **不要**复制 `src/qoder*.ts` 的任何实现文件。
 */
export const ALL_QODER_PRODUCTS: readonly QoderProduct[] = [QODER, QODER_CN]

/**
 * 按 provider id 取 Qoder 产品配置；未知 id 返回 undefined。
 */
export function qoderProductById(id: string): QoderProduct | undefined {
  return ALL_QODER_PRODUCTS.find((product) => product.id === id)
}
