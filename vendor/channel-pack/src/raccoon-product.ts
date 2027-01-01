/**
 * Raccoon Work（商汤小浣熊）产品配置。
 *
 * ## 数据来源
 *
 * - API 基址与各前缀：`app.asar` 的 `.env.electron`
 * - 手机号加密密钥：渲染层模块 68284 的 `yv(e, t = "senseraccoon2023")`
 * - 阿里云验证码：渲染层模块 37907 的 `q3`（SceneId）/ `$j`（prefix）
 * - 兜底模型表：**2026-11-18** 用本机登录态实测
 *   `GET /api/web/llm/v2/model_catalog`（免费账号 7 条 / 订阅账号 7 条）
 * - 思考档位：同一次目录拉取的 `params.raccoon_thinking`
 * - 请求字段：2026-11-18 实测 `POST /chat/completions` 三层对照（见下）
 */

import { RACCOON_API_BASE, RACCOON_PHONE_CIPHER_SECRET, raccoonDisplayName, type RaccoonBillingDiscount } from './raccoon.js'
import { RACCOON_REQUEST_IMAGE_MAX_BYTES } from './image-budget.js'
import { defaultModelEffort } from '../../../lib/model-catalog.js'

/**
 * 思考档位有**两套方言**，按模型分流 —— 这是本文件最容易搞错的地方。
 *
 * ## 一、目录托管档位（`params.raccoon_thinking`，2026-11 上线）
 *
 * 上游在模型目录里逐模型下发：
 *
 * ```json
 * { "managed": true, "supported": true, "can_disable": false,
 *   "display_levels": [{ "value": "level_1", "label": "Minimal" }, ...],
 *   "default_level": "level_1" }
 * ```
 *
 * **请求字段是顶层 `raccoon_thinking_level`**，取值原样透传
 * （`level_1`…`level_5`；关闭时**省略字段**，见 `RACCOON_EFFORT_OFF`）。
 * 2026-11-18 实测三层对照
 * （模型 `sn-qwen4-max-p`，pro 目录生效倍率 0，不产生扣费）：
 *
 * | 请求 | 结果 |
 * |---|---|
 * | 不发音思参数 | `delta.content` 有值、**无** `reasoning_content`，`reasoning_tokens=0` |
 * | 顶层 `raccoon_thinking_level:"level_3"` | ✅ `reasoning_content` 独立成通道，`reasoning_tokens=6` |
 * | `extra_body:{"raccoon_thinking_level":"level_3"}` | ❌ `HTTP 400 param raccoon_thinking_level invalid` |
 *
 * ⇒ 顶层字段才有效，放进 `extra_body` 会被判为非法参数。
 * 官方客户端同口径：box-agent 给 OpenAI SDK 传
 * `extra_body={'raccoon_thinking_level': level}`，SDK 把它**平铺进顶层 body**。
 *
 * ## 二、旧方言（`extra_body.thinking.type`）—— 仅用于没有托管档位的模型
 *
 * 报错原文：``thinking.type: expected one of `adaptive`, `enabled`, `disabled` ``。
 * 实测（每组 6~8 次，判据为服务端上报的 `reasoning_tokens`）：
 *
 * | 请求 | 结果 |
 * |---|---|
 * | 基线（不发参数） | 均值 **222**，6/6 有思考 |
 * | `extra_body.thinking={type:'disabled'}` | **6/6、8/8 全为 0** → ✅ 真关闭 |
 * | `extra_body.thinking={type:'enabled'}` | 均值 **218** → ✅ 与默认等价 |
 *
 * 而 `reasoning_effort`（8 个枚举值）**被接受但无效果**：8 轮配对实验里
 * `max - minimal` 正差 4 次 / 负差 4 次（纯随机），且 `none` 不关闭思考。
 * 故旧方言只暴露「开 / 关」两态。
 *
 * ## ⚠️ 两套方言**不能同时发**
 *
 * 官方 box-agent 在托管路径上会**跳过**旧路径（不再发 `thinking.type` 与
 * `reasoning_effort`），且两者互斥。本插件照此分流：模型有托管档位就只发
 * `raccoon_thinking_level`，没有才发 `extra_body.thinking`。
 *
 * ## ⚠️ 为什么默认档不照抄上游 `default_level: "off"`
 *
 * 实测会话记录（2026-11-17~18，`sn-qwen4-max-p`）里有 **18 处**正文
 * 泄漏规划：`assistant` 消息只有 `text` 块（无 `reasoning` 块），内容是
 * 「Let me add the new design facts to AGENTS.md: 1. …」这类逐步计划。
 *
 * 机制：这类推理模型在**思考关闭**时没有隐藏草稿区，规划就写进正文 ——
 * 探针 A 证实关闭时 `reasoning_content` 完全为空、`reasoning_tokens=0`，
 * 而文档型回答照样产出。用户看到的就是「CoT 泄漏到 assistant」。
 *
 * 故 `default_level` 为 `off` 时，本插件的 DSH 默认档**不取 off**；同时也不取
 * 最低思考档 —— 默认档统一交给 `defaultModelEffort`：上游给了有效的中/高档
 * （`level_3` 及以上）就照抄，否则取该模型支持的中档/更强档。`off` 与低档
 * 仍可手动选择（有人要最快速度）。
 */

/**
 * 旧方言档位 id：**开启**思考（`extra_body.thinking:{type:'enabled'}`）。
 *
 * ⚠️ id 用 `on` 而不是 `high`：服务端虽接受 `high` 字样，但它走的是
 * `reasoning_effort` 通道、**实测无效果**。用 `on` 避免让用户误以为
 * 「选的是高强度档」—— 旧方言能表达的只有「开 / 关」。
 */
export const RACCOON_EFFORT_ON = 'on'

/**
 * 「关闭」档位 id。
 *
 * 两套方言共用这一个字面量：旧方言映射成
 * `extra_body.thinking:{type:'disabled'}`；托管档位**省略**
 * `raccoon_thinking_level` 字段（官方 `unified_thinking_params` 关闭时
 * 返回空参数集；上游实测不认字面量 `"off"`，发了也关不掉默认思考的
 * 模型）。`can_disable` 为 false 的模型不暴露 `off`，手改残留退默认档。
 */
export const RACCOON_EFFORT_OFF = 'off'

/**
 * 旧方言档位展示名（DSH 直接渲染 `efforts[].name`，不本地化）。
 *
 * ⚠️ 用「开启 / 关闭」而非「深度思考 / 关闭思考」（用户 2026-09-28 要求：
 * 「现在开启档位显示的深度思考，就显示开启就行了」）—— 旧方言只有布尔维度。
 */
export const RACCOON_EFFORT_NAMES: Readonly<Record<string, string>> = Object.freeze({
  [RACCOON_EFFORT_ON]: '开启',
  [RACCOON_EFFORT_OFF]: '关闭',
})

/**
 * 托管档位展示名。
 *
 * 上游 `display_levels[].label` 是英文（Minimal / Low / Medium / High / Max），
 * `level_N` 与服务端的对应关系在**所有模型上都一致**（实测 7 条目录逐条核对：
 * `level_1`=Minimal … `level_5`=Max），故这里用固定中文名，与
 * `src/client/ui.js` 的 `EFFORT_LABELS` 保持一致（两处都要有）。
 */
export const RACCOON_THINKING_LEVEL_NAMES: Readonly<Record<string, string>> = Object.freeze({
  [RACCOON_EFFORT_OFF]: '关闭',
  level_1: '极少',
  level_2: '低',
  level_3: '中',
  level_4: '高',
  level_5: '最大',
})

/**
 * 一个模型的托管思考档位（来自目录 `params.raccoon_thinking`）。
 */
export interface RaccoonThinkingInfo {
  /** 可选档位，按上游顺序；`can_disable` 为 true 时 `off` 在最前。 */
  levels: readonly string[]
  /**
   * 逐模型默认档（已按本插件口径修正）：
   * 上游 `default_level` 是有效中/高档时照抄；是 `off` / 缺失 / 低档时取该
   * 模型支持的中档或更强档（`defaultModelEffort` 的统一默认档策略，理由见
   * 文件头「为什么默认档不照抄 upstream off」）。
   */
  defaultLevel: string
}

/** 托管档位的合法取值（顺序即强度顺序）。 */
const RACCOON_THINKING_LEVELS: readonly string[] = Object.freeze([
  'level_1', 'level_2', 'level_3', 'level_4', 'level_5',
])

/**
 * 解析目录里的 `params.raccoon_thinking`。
 *
 * 返回 `undefined` 的情形（都按「该模型没有托管档位」处理 → 回退旧方言）：
 * - 没有该字段 / 不是对象 / `managed !== true`（上游明确说不是托管模型）；
 * - `supported === false`（声明不支持思考）；
 * - 既没有可选档位、又不允许关闭（那就没有任何可选项，不编造）。
 *
 * ⚠️ 这是**外部输入**：`display_levels` 可能含未知 value（上游改档位命名），
 * 只采纳 `level_1`…`level_5`，其余丢弃；重复项去重保序。
 */
export function parseRaccoonThinking(value: unknown): RaccoonThinkingInfo | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (raw.managed === false) return undefined
  if (raw.supported === false) return undefined
  if (raw.managed !== true && raw.supported !== true
    && !(Array.isArray(raw.display_levels) && raw.display_levels.length > 0)) return undefined

  const levels: string[] = []
  if (Array.isArray(raw.display_levels)) {
    for (const entry of raw.display_levels) {
      const level = typeof entry === 'object' && entry !== null
        ? (entry as Record<string, unknown>).value
        : entry
      if (typeof level !== 'string') continue
      const normalized = level.trim()
      if (!RACCOON_THINKING_LEVELS.includes(normalized) || levels.includes(normalized)) continue
      levels.push(normalized)
    }
    // 上游顺序即强度顺序；万一被乱序下发，按强度重排（避免 UI 出现「最大→极少」）。
    levels.sort((a, b) => RACCOON_THINKING_LEVELS.indexOf(a) - RACCOON_THINKING_LEVELS.indexOf(b))
  }

  const canDisable = raw.can_disable === true
  if (levels.length === 0 && !canDisable) return undefined

  const options = canDisable ? [RACCOON_EFFORT_OFF, ...levels] : [...levels]
  const upstreamDefault = typeof raw.default_level === 'string' ? raw.default_level.trim() : ''
  // 默认档规则由 `defaultModelEffort` 统一收口：
  // - 上游 `default_level` 是**有效中/高档**（level_3 及以上）时照抄；
  // - 是 off / 缺失 / 偏低档（level_1/level_2）时取该模型支持的中/高档，
  //   而不是「最低思考档」—— 默认落在 minimal/low 会让用户觉得档位设置没用；
  // - 模型只有低档时尊重能力（返回列表里实际存在的最强档）。
  // 见文件头「默认档为什么不取最低档」。
  const defaultLevel = defaultModelEffort(levels, upstreamDefault)
    ?? levels[0] ?? RACCOON_EFFORT_OFF
  return { levels: options, defaultLevel: options.includes(defaultLevel) ? defaultLevel : options[0]! }
}

/**
 * 该模型的 DSH 档位表（`{ id, name }` 数组）+ 默认档。
 *
 * 没有托管档位时回退旧方言两态（开 / 关），保证每个模型都有可选档。
 */
export function raccoonThinkingEfforts(info: RaccoonThinkingInfo | undefined): {
  efforts: readonly string[]
  defaultEffort: string
} {
  if (info === undefined) {
    return { efforts: RACCOON_REASONING_EFFORTS, defaultEffort: RACCOON_DEFAULT_EFFORT }
  }
  return { efforts: info.levels, defaultEffort: info.defaultLevel }
}

/** 档位 id → 展示名（托管档位与旧方言共用一张表）。 */
export function raccoonThinkingEffortName(id: string): string {
  return RACCOON_THINKING_LEVEL_NAMES[id] ?? RACCOON_EFFORT_NAMES[id] ?? id
}

/**
 * 旧方言可选的思考档位（按展示顺序）。
 *
 * ⚠️ 只给**没有托管档位**的模型用（`raccoonThinkingEfforts` 的回退分支）。
 */
export const RACCOON_REASONING_EFFORTS: readonly string[] = Object.freeze([
  RACCOON_EFFORT_ON,
  RACCOON_EFFORT_OFF,
])

/**
 * 旧方言默认档位 = `on`。
 *
 * 依据：实测「不发参数」与「显式 `{type:'enabled'}`」的思考量**等价**
 * （均值 222 vs 218），即**服务端默认就是开启**。故默认标成 `on`
 * 是**如实描述**，不是我们强行改变行为。
 */
export const RACCOON_DEFAULT_EFFORT = RACCOON_EFFORT_ON

/**
 * 兜底模型目录中的一个条目。
 */
export interface RaccoonFallbackModel {
  /** 模型 ID（传给 `chat/completions` 的 `model`）。 */
  id: string
  /** **已规范化**的展示名；倍率/促销由适配器徽标单独呈现。 */
  name: string
  /** 上下文窗口。 */
  contextWindow: number
  /** 单次输出上限（远端 `params.max_tokens`）。 */
  maxTokens: number
  /** 是否支持图片输入（远端 `tags` 含 `vision`）。 */
  supportsImage: boolean
  /** 生效倍率（`billing_effective_multiplier`）；离线时也如实带上，供徽标显示。 */
  effectiveMultiplier?: number
  /** 原价倍率（`billing_multiplier`）。 */
  baseMultiplier?: number
  /** 计费状态（促销区分用，见 `model-rate-badge.ts`）。 */
  status?: 'normal' | 'discount' | 'limited_free'
  /** 状态角标文案（远端 `billing_status_note`）。 */
  statusNote?: string
  /** 促销时间窗；过期后由适配器按当前时刻撤回促销结论。 */
  billingDiscounts?: readonly RaccoonBillingDiscount[]
  /** 托管思考档位；缺失 = 该模型走旧方言两态。 */
  thinking?: RaccoonThinkingInfo
  /** 默认禁用的备选模型；用户仍可手动启用。 */
  stale?: boolean
  /** 默认禁用的具体原因。 */
  staleReason?: string
}

/** Raccoon 产品配置。 */
export interface RaccoonProduct {
  /**
   * provider 标识：注册到 `ctx.llm` 的路由名，也是账号列表的 provider 字段值。
   *
   * ⚠️ 两个取值对应**同一上游账号体系**的两个产品面：`raccoon` = 免费版、
   * `raccoon-pro` = 订阅版。它们共用 API 基址与登录协议，只在「展示哪些模型」
   * 与「凭据默认 ref」上分叉，故用同一 `RaccoonProduct` 形状、两个实例表达。
   */
  id: 'raccoon' | 'raccoon-pro'
  /** 设置页 / 模型选择器展示名。 */
  displayName: string
  /** API 基址。 */
  apiBase: string
  /** 认证端点前缀。 */
  authApiPrefix: string
  /** 推理与模型目录前缀。 */
  llmApiPrefix: string
  /** 积分端点前缀。 */
  pointsApiPrefix: string
  /** 桌面端端点前缀。 */
  desktopApiPrefix: string
  /**
   * 单张请求图片的像素预算（issue !IKITT9 的 raccoon 变体）。
   */
  imagePixelBudget?: number
  /**
   * 单张请求图片的**编码字节目标**（base64 展开前）。
   *
   * 取 **512 KB**：base64 膨胀 4/3 → 每张约占 683 KB，
   * 10 MB 的配额可放约 **14 张**（原图只能放 2 张）。
   * ⚠️ 这是"每张固定预算"路线的固有上限：图再多仍会 413。
   * 按张数分摊总配额会把每张压到 600×400 以下、UI 小字直接糊掉，
   * 权衡后选择「保住可辨认性 + 覆盖到 14 张」（用户 2026-09-28 定，方案 A）。
   */
  imageMaxBytes?: number
  /**
   * 客户端平台标识。
   *
   * ⚠️ 取值必须是 `desktop-windows` / `desktop-macos` / `desktop-linux`
   * —— 依据主进程 `desktopDeviceIdentity.js` 的 `resolveDesktopClientPlatform`
   * （`win32` → `desktop-windows`）。`desktop/v1/login/points/grant`
   * **要求**该头，猜错会被拒。
   */
  clientPlatform: string
  /** 既有请求使用的历史兼容值，不是本机桌面版本，不随客户端发行更新。 */
  clientVersion: string
  /**
   * ACP（box-agent）推理链路的客户端形态头。
   *
   * ## ⚠️ 与 {@link clientPlatform} / {@link clientVersion} 是**两套不同取值**
   *
   * 官方客户端内部两条路径分别发不同的头，**不能共用一个字段**：
   *
   * | 路径 | 头名与取值 | 来源 |
   * |---|---|---|
   * | 积分 / 桌面端端点 | `X-Client-Platform: desktop-windows`（两段） | Electron 主进程 `resolveDesktopClientPlatform` |
   * | ACP 推理 | `x-client-platform: desktop-windows-x64`（三段） | `box-agent` 的 `ClientInfo.headers_for_url` |
   *
   * 三段值来自 `box_agent/client_info.py` 的 `headers_for_url`：它把
   * `normalizeDesktopPlatform(platform, arch)` 的结果原样发出
   * （`desktop-` + os 名 + `-` + arch，见主进程 `normalizeDesktopPlatform`）。
   * 两段值则来自 `desktopDeviceIdentity.js` 的 `resolveDesktopClientPlatform`。
   *
   * ⚠️ **一律小写**：`headers_for_url` 的字典键全小写（`x-client-name` 等），
   * 与积分路径的 `X-Client-Platform` 大写形态不同。
   *
   * ## ⚠️ ACP **不发** `x-client-device-id`
   *
   * `buildBoxAgentClientInfo` 只填 `name` / `platform` / `version` /
   * `os_version` / `channel` 五个字段，设备号那一格是空的，
   * 且 `headers_for_url` 对空值直接跳过。故本插件也不需要读客户端
   * 的 `desktop-device-identity.json`。
   */
  acpClient: {
    /** `x-client-name`：取自客户端 `package.json` 的 `name` 字段。 */
    name: string
    /** `x-client-platform`：`desktop-<os>-<arch>` 三段形态。 */
    platform: string
    /** `x-client-version`：`v` 前缀的三段版本（当前官方稳定版 `v1.4.0`）。 */
    version: string
    /** `x-client-os-version`：系统版本串；运行期用 `os.release()` 现算。 */
    osVersion?: string
    /**
     * `x-client-channel`：官方发行渠道标记。
     *
     * 固定为 `official`（主进程 `BOX_AGENT_CLIENT_CHANNEL`），
     * 不随安装来源变化。
     */
    channel: string
  }
  /** 默认凭据 ref（无账号池时的单凭据回退）。 */
  defaultCredentialRef: string
  /**
   * 官方**回环（loopback）授权码登录链路**的授权页常量。
   *
   * ## `appname` 为什么是 `商汤小浣熊客户端` 而不是 `办公小浣熊客户端`
   *
   * 官方 1.2.7 的 `build/shared/client/web-login.js` 里 `appname` 取的是
   * `${enterpriseName('zh')}客户端`，而 `enterpriseName` 默认读 `defaults.js`
   * 的 **`raccoon.brand.name.zh` = `商汤小浣熊`** —— 故实际值是
   * **`商汤小浣熊客户端`**。
   *
   * ⚠️ `build/electron/main/account/desktopLogin.js` 里另有一个旧常量
   * `appname: '办公小浣熊客户端'`，那是**旧路径**（品牌改名前的残留），
   * 不要照抄它 —— 授权页按 appname 决定展示文案，用错值服务端侧可能
   * 不认识或给出错误的产品形态。
   *
   * 回环链路的完整拼装与校验见 `raccoon-loopback-login.ts`。
   */
  authorization: {
    /** 授权页路径（`build/shared/client/web-login.js`：`new URL('/authorize', base)`）。 */
    authorizePath: string
    /** `login_source` 固定值（官方桌面端恒为 `desktop`）。 */
    loginSource: string
    /** `appname`：见上方注释 —— 取 `brand.name.zh` + 「客户端」，不是旧常量。 */
    appName: string
  }
  /** 手机号传输层加密密钥（见 `raccoon.ts` 的说明：公开常量，非安全边界）。 */
  phoneCipherSecret: string
  /** 阿里云滑块验证码配置（短信登录必需）。 */
  aliyunCaptcha: { sceneId: string; prefix: string }
  /** 远端模型列表不可用时的兜底目录（只放本产品这一侧的模型，见下方拆表说明）。 */
  fallbackModels: readonly RaccoonFallbackModel[]
}

/** 兜底表条目构造器：展示名由 `raccoonDisplayName` 生成，避免与倍率字段漂移。 */
function fallbackModel(entry: {
  id: string
  displayName: string
  contextWindow: number
  maxTokens: number
  supportsImage: boolean
  effectiveMultiplier: number
  baseMultiplier: number
  status: 'normal' | 'discount' | 'limited_free'
  statusNote?: string
  billingDiscounts?: readonly RaccoonBillingDiscount[]
  thinking: RaccoonThinkingInfo
  stale?: boolean
  staleReason?: string
}): RaccoonFallbackModel {
  return {
    id: entry.id,
    name: raccoonDisplayName({
      id: entry.id,
      description: entry.displayName,
      effectiveMultiplier: entry.effectiveMultiplier,
      baseMultiplier: entry.baseMultiplier,
      status: entry.status,
      statusNote: entry.statusNote ?? '',
    }),
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    supportsImage: entry.supportsImage,
    effectiveMultiplier: entry.effectiveMultiplier,
    baseMultiplier: entry.baseMultiplier,
    status: entry.status,
    ...entry.statusNote === undefined ? {} : { statusNote: entry.statusNote },
    ...entry.billingDiscounts === undefined ? {} : { billingDiscounts: entry.billingDiscounts },
    thinking: entry.thinking,
    ...entry.stale === undefined ? {} : { stale: entry.stale },
    ...entry.staleReason === undefined ? {} : { staleReason: entry.staleReason },
  }
}

/** 五档全开（`level_1`…`level_5`），不允许关闭。 */
const THINKING_5_NO_OFF: RaccoonThinkingInfo = { levels: ['level_1', 'level_2', 'level_3', 'level_4', 'level_5'], defaultLevel: 'level_3' }
/** 四档（无 Medium），允许关闭；上游默认 off → 按统一默认档策略取最强可用档 `level_4`。 */
const THINKING_4_OFF: RaccoonThinkingInfo = { levels: ['off', 'level_1', 'level_2', 'level_4', 'level_5'], defaultLevel: 'level_4' }
/** 三档（Minimal / Medium / Max），允许关闭。 */
const THINKING_3_OFF: RaccoonThinkingInfo = { levels: ['off', 'level_1', 'level_3', 'level_5'], defaultLevel: 'level_3' }
/** 三档，不允许关闭。 */
const THINKING_3_NO_OFF: RaccoonThinkingInfo = { levels: ['level_1', 'level_3', 'level_5'], defaultLevel: 'level_3' }

/** 2026-11 采集到的促销窗口；当前时间已过期，展示时必须动态撤回。 */
const SENSENOVA_LIMITED_FREE_TO_NOV30: readonly RaccoonBillingDiscount[] = [{
  name: '限免到11月30日', multiplier: 0, endAt: '2026-11-30',
}]
const QWEN_DISCOUNT_TO_NOV22: readonly RaccoonBillingDiscount[] = [{
  name: '限时折扣至11月22日', multiplier: 0.5 / 0.75, endAt: '2026-11-22',
}]
const QWEN_LIMITED_FREE_TO_NOV22: readonly RaccoonBillingDiscount[] = [{
  name: '活动限免至11月22日', multiplier: 0, endAt: '2026-11-22',
}]

/**
 * 兜底模型目录（**2026-11-18** 实测 `GET /api/web/llm/v2/model_catalog`，
 * 免费账号看到 7 条 `visible:true`）。
 *
 * 顺序**照抄远端返回顺序**，不重排 —— 重排会让「与远端对比」这类排查失去可比性。
 *
 * ## 免费版 / 订阅版是两个 provider
 *
 * 两侧是**两个独立的模型池**：联机时各自用本侧账号的凭据去上游拉目录
 * （`RaccoonAuth.fetchModelsWithCredential`），上游给该账号什么模型就展示什么
 * 模型，**不做任何倍率过滤**（`billing_effective_multiplier` 只是展示信息）。
 *
 * 这里的拆表只针对**离线兜底**：拉不到远端目录时，免费面用下面这份、
 * 订阅面用 {@link RACCOON_PRO_FALLBACK_MODELS}（id 带 `-p` 的订阅侧模型）。
 * ⚠️ **不要**把这份兜底的拆分方式套回远端目录：按倍率过滤同一份远端目录
 * 会删掉免费账号明明看得到的计费模型（上一版的实际缺陷）。
 *
 * ⚠️ 早期这份表只有 2 条（「免费版只列 0× 模型」），与实测不符：免费账号
 * 在上游看到的就是**全部 7 条**，其中 4 条计费。兜底表对齐实测，倍率照实标注。
 */
export const RACCOON_FREE_FALLBACK_MODELS: readonly RaccoonFallbackModel[] = [
  fallbackModel({
    id: 'sn-sensenova-6-8-flash',
    displayName: 'SenseNova-6.8-Flash',
    contextWindow: 256_000,
    maxTokens: 63_999,
    supportsImage: true,
    effectiveMultiplier: 0,
    baseMultiplier: 0.5,
    status: 'limited_free',
    statusNote: '限免到11月30日',
    billingDiscounts: SENSENOVA_LIMITED_FREE_TO_NOV30,
    thinking: THINKING_5_NO_OFF,
  }),
  fallbackModel({
    id: 'sn-sensenova-6-8-flash-lite',
    displayName: 'SenseNova-6.8-Flash-Lite',
    contextWindow: 256_000,
    maxTokens: 63_999,
    supportsImage: true,
    effectiveMultiplier: 0,
    baseMultiplier: 0.5,
    status: 'limited_free',
    statusNote: '限免到11月30日',
    billingDiscounts: SENSENOVA_LIMITED_FREE_TO_NOV30,
    thinking: THINKING_4_OFF,
  }),
  fallbackModel({
    id: 'sn-qwen4-max',
    displayName: 'Qwen4-Max',
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    supportsImage: true,
    effectiveMultiplier: 0.5,
    baseMultiplier: 0.75,
    status: 'discount',
    statusNote: '限时折扣至11月22日',
    billingDiscounts: QWEN_DISCOUNT_TO_NOV22,
    thinking: THINKING_3_OFF,
  }),
  fallbackModel({
    id: 'sn-glm-5-3',
    displayName: 'GLM-5-3',
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    // 远端 tags 无 `vision`，但实测能看图（1/3 成功，另两次是节点侧纯文本
    // fallback 组，属 provider 缺陷；见 RACCOON_IMAGE_CAPABILITY_OVERRIDES）。
    supportsImage: true,
    effectiveMultiplier: 0.75,
    baseMultiplier: 0.75,
    status: 'normal',
    thinking: THINKING_3_NO_OFF,
  }),
  fallbackModel({
    id: 'sn-kimi-k3-1-pro',
    displayName: 'Kimi-K3.1-Pro',
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    supportsImage: true,
    effectiveMultiplier: 1,
    baseMultiplier: 1,
    status: 'normal',
    thinking: THINKING_3_NO_OFF,
  }),
  fallbackModel({
    id: 'sn-glm-5-3-flash',
    displayName: 'GLM-5-3-Flash',
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    supportsImage: true,
    effectiveMultiplier: 0.2,
    baseMultiplier: 0.2,
    status: 'normal',
    thinking: THINKING_3_NO_OFF,
  }),
  fallbackModel({
    id: 'sn-deepseek-v4-1-flash-1017',
    displayName: 'DeepSeek-V4.1-Flash-1017',
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    supportsImage: true,
    effectiveMultiplier: 0.25,
    baseMultiplier: 0.25,
    status: 'normal',
    thinking: THINKING_3_OFF,
  }),
]

/**
 * 「Raccoon 订阅版」（`raccoon-pro`）的兜底目录：订阅账号在上游看到的 7 条，
 * id 一律带 `-p` 后缀（**订阅专属**）。
 *
 * ⚠️ 旧版这份表用的是**不带 `-p`** 的免费侧 id，已实测确认是缺陷：
 * 订阅面把免费 id 发出去会走到另一条模型线上。id 必须以订阅目录为准。
 * 与免费侧同源同时刻实测；倍率按订阅账号所见（`sn-qwen4-max-p` 采集时限免）。
 */
export const RACCOON_PRO_FALLBACK_MODELS: readonly RaccoonFallbackModel[] = [
  fallbackModel({
    id: 'sn-sensenova-6-8-flash-p',
    displayName: 'SenseNova-6.8-Flash',
    contextWindow: 256_000,
    maxTokens: 63_999,
    supportsImage: true,
    effectiveMultiplier: 0,
    baseMultiplier: 0.5,
    status: 'limited_free',
    statusNote: '限免到11月30日',
    billingDiscounts: SENSENOVA_LIMITED_FREE_TO_NOV30,
    thinking: THINKING_5_NO_OFF,
  }),
  fallbackModel({
    id: 'sn-sensenova-6-8-flash-lite-p',
    displayName: 'SenseNova-6.8-Flash-Lite',
    contextWindow: 256_000,
    maxTokens: 63_999,
    supportsImage: true,
    effectiveMultiplier: 0,
    baseMultiplier: 0.5,
    status: 'limited_free',
    statusNote: '限免到11月30日',
    billingDiscounts: SENSENOVA_LIMITED_FREE_TO_NOV30,
    thinking: THINKING_4_OFF,
  }),
  fallbackModel({
    id: 'sn-qwen4-max-p',
    displayName: 'Qwen4-Max',
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    supportsImage: true,
    effectiveMultiplier: 0,
    baseMultiplier: 0.75,
    status: 'limited_free',
    statusNote: '活动限免至11月22日',
    billingDiscounts: QWEN_LIMITED_FREE_TO_NOV22,
    thinking: THINKING_3_OFF,
  }),
  fallbackModel({
    id: 'sn-glm-5-3-p',
    displayName: 'GLM-5-3',
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    supportsImage: true,
    effectiveMultiplier: 0.75,
    baseMultiplier: 0.75,
    status: 'normal',
    thinking: THINKING_3_NO_OFF,
  }),
  fallbackModel({
    id: 'sn-kimi-k3-1-pro-p',
    displayName: 'Kimi-K3.1-Pro',
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    supportsImage: true,
    effectiveMultiplier: 1,
    baseMultiplier: 1,
    status: 'normal',
    thinking: THINKING_3_NO_OFF,
  }),
  fallbackModel({
    id: 'sn-glm-5-3-flash-p',
    displayName: 'GLM-5-3-Flash',
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    supportsImage: true,
    effectiveMultiplier: 0.2,
    baseMultiplier: 0.2,
    status: 'normal',
    thinking: THINKING_3_NO_OFF,
  }),
  fallbackModel({
    id: 'sn-deepseek-v4-1-flash-1017-p',
    displayName: 'DeepSeek-V4.1-Flash-1017',
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    supportsImage: true,
    effectiveMultiplier: 0.25,
    baseMultiplier: 0.25,
    status: 'normal',
    thinking: THINKING_3_OFF,
  }),
]

/**
 * 远端 `tags` 缺 `vision`、但**实测能看图**的模型。
 *
 * ## ⚠️ 为什么需要它：`tags` 不是能力契约（真实缺陷，用户 2026-10-03 报障）
 *
 * 症状：给 `sn-deepseek-v4-1-flash` 发图，模型回「无法读取图片 / 不支持图片」。
 *
 * ### 根因链
 *
 * 1. 我们把「远端 `tags` 含 `vision`」当成了服务端能力声明；
 * 2. `sn-deepseek-v4-1-flash` 的 `tags` 是
 *    `["general","code","html","analysis","reasoning","auto"]` —— **没有** `vision`
 *    （`display_description` 也只写「通用对话、代码开发、复杂分析」，不提图像识别）；
 * 3. ⇒ `inputModalities` 播报 `['text']`；
 * 4. ⇒ **DSH 在 `LlmRuntime` 里把图片替换成文本占位符**
 *    （`dsh-llm/lib/index.js` 的 `projectImagesForTextModel`，产出
 *    `[image omitted because this model accepts text only; attachment sha256:…]`）
 *    —— **图片根本没发出去**；
 * 5. ⇒ 用户看到模型说「读不到图片」，而端点其实完全正常。
 *
 * ### 决定性证据：带图实测 6/6 全部读对
 *
 * 同一张「随机 6 位数字」图（模型无法猜）打 `POST /api/web/llm/v2/chat/completions`：
 *
 * | 模型 | 远端 tags 含 vision | 实测读图 |
 * |---|---|---|
 * | `sn-deepseek-v4-1-flash` | ❌ | ✅ **5/5**（208063/942977/999889/123015/478368） |
 * | `sn-glm-5-3-flash` | ❌ | ✅ 1/1 |
 * | `sn-sensenova-6-8-flash` | ✅ | ✅ 2/2 |
 * | `sn-sensenova-6-8-flash-lite` | ✅ | ✅ 1/1 |
 * | `sn-kimi-k3` | ✅ | ✅ 1/1 |
 * | `sn-glm-5-3` | ✅ | ⚠️ 1/3（**provider 侧节点不一致**，见下） |
 *
 * ### 为什么不能指望远端补字段
 *
 * 已穷举条目的**键并集**：顶层 14 个键，`params` 里原本只有 `context_window`
 * 与 `max_tokens`（2026-11 起多出 `raccoon_thinking`，仍无模态字段）。
 * 用 `/modal|vision|image|img|multimodal|media|type|capab|support|input|output/i`
 * 扫描，**命中 0 个**。⇒ 远端从未下发模态字段，`tags` 是唯一信号，而它被证伪。
 *
 * `tags` 的真实用途是**客户端「Raccoon-Auto 选模」的偏好标签**
 * （`TASK_TAG_PATTERNS` 给消息打 vision 标记后，挑一个带 `vision` 的模型）——
 * 它回答的是「该模型适不适合处理这类任务」，**不是**「能不能吃图」。
 *
 * ### ⚠️ `sn-glm-5-3` 的两个问题（2026-11-23 更新口径）
 *
 * 1. **节点不一致（provider 侧缺陷，不归我们）**：它 3 次里只对 1 次，两次回
 *    「当前模型不支持图片或视频输入」。错误体暴露网关有 3 个 fallback 组
 *    （`raccoon-4eb26a` / `raccoon-0c119c` / `raccoon-ecc5fd`），**部分节点是纯文本**。
 * 2. **目录标签缺失（我方判定分叉，已修）**：2026-11-23 审计发现这一版远端目录里
 *    它**没有** `vision` 标签（早期记录说「本来就带」，已与现状不符），于是兜底表说
 *    支持、远端路径判不支持。现已进白名单，两个真相源重新一致。
 */
export const RACCOON_IMAGE_CAPABILITY_OVERRIDES: ReadonlySet<string> = new Set([
  // 白名单 = **兜底表里声明支持图片的全部模型**。两者的关系是「兜底表是真值来源，
  // 白名单保证远端目录丢了标签也不退化」，由 `test/raccoon-thinking.test.mjs`
  // 「兜底表声明支持 ⇒ 空标签下也判支持」一条正向锁死。
  //
  // `sn-glm-5-3` 是 2026-11-23 审计发现的真实分叉：兜底表说支持、远端这一版目录的
  // tags 却没有 `vision`，导致远端路径判为不支持（它实测能看图，3 次里 1 次成功，
  // 另两次落在纯文本 fallback 节点，属 provider 侧缺陷）。
  'sn-sensenova-6-8-flash',
  'sn-sensenova-6-8-flash-lite',
  'sn-qwen4-max',
  'sn-glm-5-3',
  'sn-kimi-k3-1-pro',
  'sn-glm-5-3-flash',
  'sn-deepseek-v4-1-flash',
  'sn-deepseek-v4-1-flash-1017',
])

/**
 * 远端目录条目的图片能力判定 —— **远端解析路径专用**。
 *
 * ⚠️ 兜底表路径（`fallbackToRemote`）不走本函数：它的真相源是
 * 兜底条目的 `supportsImage`（已按同一批实测证据修正为 `true`）。
 * 两个真相源由测试的「兜底表与远端判定必须一致」一条锁死 —— **别让它们分叉**。
 *
 * ⚠️ **订阅侧 id 带 `-p`**（`sn-glm-5-3-flash-p` 等），白名单里存的是免费侧
 * 形态；故先去后缀再比对，否则订阅面永远命中不了白名单。
 *
 * @param modelId 模型 id。
 * @param tags 远端 `tags`（`normalizeRemoteModel` 已小写化；无标签时传空数组）。
 */
export function raccoonSupportsImage(modelId: string, tags: readonly string[]): boolean {
  const bare = modelId.replace(/-p$/u, '')
  if (RACCOON_IMAGE_CAPABILITY_OVERRIDES.has(bare)) return true
  return tags.includes('vision') || tags.includes('image') || tags.includes('image-understanding')
}

/** Raccoon **体验版**（`raccoon`）产品配置。 */
export const RACCOON: RaccoonProduct = {
  id: 'raccoon',
  // ⚠️ 展示名必须能一眼区分体验版 / 订阅版，且避免用「免费版」误导模型或用户以为零消耗。
  // 合并统一模式下由宿主挂载层覆写为不带后缀的 `Raccoon`。
  displayName: 'Raccoon 体验版',
  apiBase: RACCOON_API_BASE,
  authApiPrefix: '/api/web/auth/v1',
  llmApiPrefix: '/api/web/llm/v2',
  pointsApiPrefix: '/api/web/points/v1',
  desktopApiPrefix: '/api/web/desktop/v1',
  clientPlatform: 'desktop-windows',
  clientVersion: 'v1.0.35',
  // ACP 推理形态头：结构在 2026-12-04 从本机签名有效的桌面端 1.2.7 实测采集
  // （`app.asar` 的 package.json + box-agent 的 `ClientInfo.headers_for_url`）；
  // 版本号按 2027-01-02 官方 Windows 下载目录更新为 1.4.0
  // （`xiaohuanxiong.com/download/catalog?platform=windows-x64` → 1.4.0 exe；
  // 更新清单 `office-agent/win/latest.yml` 当时仍标 1.3.9，属发布滞后）。
  // ⚠️ 与上面两段式的 `clientPlatform` 是两套取值，别合并。
  acpClient: {
    // 客户端 package.json 的 `name`（不是 `clientName`）：box-agent 的
    // `readOfficePackageName` 读 `name`，缺省才退到 `app.getName()`。
    name: '@raccoon/office-desktop',
    platform: 'desktop-windows-x64',
    version: 'v1.4.0',
    channel: 'official',
  },
  defaultCredentialRef: 'RACCOON_ACCESS_TOKEN',
  // 回环授权链路的授权页常量：appname 取 `brand.name.zh`（`商汤小浣熊`）+「客户端」，
  // 依据 `defaults.js` 的品牌名；`办公小浣熊客户端` 是旧路径常量，不用。
  authorization: {
    authorizePath: '/authorize',
    loginSource: 'desktop',
    appName: '商汤小浣熊客户端',
  },
  // 实测该网关按**请求体字节**卡（`HTTP_413: request body exceeds 10MB`），
  // 所以字节目标是主约束；像素预算保证图不至于大到压不进那个字节目标。
  imagePixelBudget: 640_000,
  imageMaxBytes: RACCOON_REQUEST_IMAGE_MAX_BYTES,
  phoneCipherSecret: RACCOON_PHONE_CIPHER_SECRET,
  aliyunCaptcha: { sceneId: '1pkmy0x3', prefix: 'hk1r5l' },
  fallbackModels: RACCOON_FREE_FALLBACK_MODELS,
}

/**
 * Raccoon **订阅版**（`raccoon-pro`）产品配置。
 *
 * ## 与免费版的差异只有四处
 *
 * | 字段 | 免费版 | 订阅版 |
 * |---|---|---|
 * | `id` | `raccoon` | `raccoon-pro` |
 * | `displayName` | Raccoon 体验版 | Raccoon 订阅版 |
 * | `defaultCredentialRef` | `RACCOON_ACCESS_TOKEN` | `RACCOON_PRO_ACCESS_TOKEN` |
 * | `fallbackModels` | 免费目录 7 条 | 订阅目录 7 条（id 带 `-p`） |
 *
 * 其余（API 基址、各前缀、设备标识、验证码、图片预算、手机号密钥、
 * ACP 形态头、回环授权常量）**完全相同** —— 上游是同一套服务，账号体系
 * 也是同一个：两个 provider 的差别只是「展示哪批模型」，不是「连不同后端」。
 * 故这里用 `...RACCOON` 派生，避免把十几个字段抄两遍后悄悄漂移。
 *
 * ## 为什么账号池天然隔离
 *
 * channel-pack 的账号池按 `provider` 字段隔离（`pool.listAccountsByProvider` /
 * `getAvailableAccount` 都以 provider 为键），因此两个产品**各自独立**：
 * 选号互不影响。这里不做套餐自动探测 —— 用户选哪个卡片就进哪个账号池。
 */
export const RACCOON_PRO: RaccoonProduct = {
  ...RACCOON,
  id: 'raccoon-pro',
  displayName: 'Raccoon 订阅版',
  defaultCredentialRef: 'RACCOON_PRO_ACCESS_TOKEN',
  fallbackModels: RACCOON_PRO_FALLBACK_MODELS,
}

/** 全部 Raccoon 产品配置（免费版 + 订阅版）。 */
export const ALL_RACCOON_PRODUCTS: readonly RaccoonProduct[] = [RACCOON, RACCOON_PRO]

/**
 * 按 provider id 取产品配置；未知 id 返回 undefined。
 */
export function raccoonProductById(id: string): RaccoonProduct | undefined {
  return ALL_RACCOON_PRODUCTS.find((product) => product.id === id)
}
