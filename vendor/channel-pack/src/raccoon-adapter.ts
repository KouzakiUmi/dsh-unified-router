import { notePossibleInferenceOutput, withQueueAccountRotation } from './queue-rotation.js'
import { ModelQueuedError, throwIfModelQueued } from './model-queue.js'
/**
 * Raccoon Work LLM 适配器。
 *
 * ## 为什么复用 `openai-compat.ts`
 *
 * 实测 `POST /api/web/llm/v2/chat/completions` 是**标准 OpenAI 兼容 + 标准 SSE**
 * （`chat.completion.chunk` + `data: [DONE]`，无加密、无信封、无格式转换），
 * 与 Qoder / Loomy 同形，正是 `openai-compat.ts` 的适用场景。
 *
 * ⚠️ `openai-compat.ts` 是 qoder 等渠道的共享层；Raccoon 只在其默认关闭的
 * `upstreamError` 钩子里表达自己的错误语义，不改变未注入
 * 钩子时的既有行为。其余字段形态差异仍在本文件内做局部适配。
 *
 * ## 两个必须真的做到的点
 *
 * 1. **`tools` 必须下发到请求体顶层** —— Qoder 与 TRAE 都因漏发而让模型
 *    在正文里臆造 XML 工具调用、harness 认不出 → 任务终止。
 * 2. **`listAllModels()` 必须实现** —— 设置页要显示被关闭的模型及其倍率；
 *    缺了它会退化为裸 id（AGENTS.md 记录的真实缺陷）。
 */

import type { Context } from '@deepseek-ai/cordis'
import { platform as osPlatform, release as osRelease } from 'node:os'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { canonicalEffortId, privateEffortFor, uniqueCanonicalEfforts } from './reasoning-ladder.js'
import { AccountPool, accountCredentialContextOf, providerCatalogVisible, type AccountCredentialLease } from './account-pool.js'
import { readCatalogCache, saveCatalogCache } from '../../../lib/catalog-cache.js'
import { isModelDisabled } from './model-selection.js'
import { RemoteCatalogGate } from './remote-catalog-gate.js'
import { settingsNamespaceFor } from './settings-compat.js'
import { nextUtc8DayStartMs } from './model-queue.js'
import {
  applyRaccoonBillingDiscounts,
  classifyRaccoonErrorData,
  classifyRaccoonUpstreamError,
  isRaccoonExpired,
  raccoonOrgCode,
  raccoonMayHaveOutput,
  raccoonErrorSignals,
  RACCOON_ACCOUNT_RISK_CODES,
  RACCOON_MAX_RETRY_AFTER_MS,
  RACCOON_RISK_COOLDOWN_MS,
  type RaccoonBillingDiscount,
  type RaccoonCredential,
  type RaccoonUpstreamErrorInfo,
} from './raccoon.js'
import {
  RACCOON,
  RACCOON_EFFORT_OFF,
  raccoonThinkingEfforts,
  raccoonThinkingEffortName,
  type RaccoonFallbackModel,
  type RaccoonProduct,
  type RaccoonThinkingInfo,
} from './raccoon-product.js'
import { projectRequestImage, type ImageRequestTarget } from './image-budget.js'
import {
  registerAdapterIdempotent,
} from './llm-register-compat.js'
import {
  collectImages,
  consumeOpenAiSse,
  httpErrorCode,
  serializeMessages,
} from './openai-compat.js'
import { parseRateLimitError, RATE_LIMIT_FALLBACK_MS } from './rate-limit.js'
import { retryAfterMsFromResponse } from './retry-after.js'
import { modelRateBadge, type ModelRateBadge } from './model-rate-badge.js'
import { readableModelName, modelRecommendationExclusions } from '../../../lib/model-catalog.js'
import { raccoonBudget } from './raccoon-budget.js'

/** 本适配器注册的 provider 路由名（等价于 `RACCOON.id`）。 */
export const PROVIDER = 'raccoon'

type RaccoonRateLimitError = LlmError & {
  rateLimitResetAtMs?: number
  limitScope?: 'account' | 'model' | 'shared' | 'unknown'
}

/** Retry-After 优先，封顶 24 小时；缺失/非法才使用正文或本地估算。 */
function raccoonRateLimitResetAtMs(
  body: string,
  headers: { get(name: string): string | null } | undefined,
  nowMs: number = Date.now(),
): number {
  const retryAfter = retryAfterMsFromResponse(headers, nowMs)
  if (retryAfter !== undefined) return nowMs + Math.min(retryAfter, RACCOON_MAX_RETRY_AFTER_MS)
  const parsed = parseRateLimitError(body, '')
  if (parsed !== null) return Math.min(parsed.resetTimeMs, nowMs + RACCOON_MAX_RETRY_AFTER_MS)
  return nowMs + RATE_LIMIT_FALLBACK_MS
}

/**
 * 拒单正文是否**明确点名**账号风控码（200108/200109）。
 *
 * 只认结构化 code 信号，不认文案正则——`classifyRaccoonErrorData` 的
 * 文案兜底（「风控」「异常调用」等）可能命中其它场景，给它落 3 小时
 * 全号冷却会误伤；冷却只对上游明确宣判的这两个码生效。
 */
function raccoonSaysAccountRisk(body: string): boolean {
  try {
    const parsed: unknown = JSON.parse(body)
    return raccoonErrorSignals(parsed).codes.some(code => RACCOON_ACCOUNT_RISK_CODES.has(code))
  } catch {
    return false
  }
}

/** HTTP 拒绝、HTTP 200 普通 JSON 与 SSE 共用公开投影：从不把上游文案、报文或 cause 带出。 */
function raccoonFailure(info: RaccoonUpstreamErrorInfo, response: Response, detail: string): LlmError {
  const messages = {
    'account-risk': '账号风控终态，请按官方客户端提示处理', forbidden: '上游未授权此请求', auth: '当前账号凭据失效',
    quota: '上游可用额度不足', 'rate-limit': '上游限制请求频率，请稍后重试',
    server: '上游模型服务暂时不可用', client: '请求被上游拒绝',
  }
  const code = info.kind === 'account-risk' || info.kind === 'forbidden' ? 'PERMISSION_DENIED' : info.kind === 'auth' ? 'AUTH'
    : info.kind === 'quota' ? 'QUOTA_EXCEEDED' : info.kind === 'rate-limit' ? 'RATE_LIMIT'
    : response.ok ? 'SERVER' : httpErrorCode(response.status)
  const failure = new LlmError(`raccoon: ${messages[info.kind]}`, code, response.ok ? {} : { status: response.status }) as RaccoonRateLimitError
  if (info.kind === 'rate-limit') failure.rateLimitResetAtMs = raccoonRateLimitResetAtMs(detail, response.headers)
  if (info.scope !== undefined) failure.limitScope = info.scope
  return failure
}

/**
 * 把 DSH 的档位 id 映射成**旧方言**的 `extra_body.thinking` 字段。
 *
 * ⚠️ 只有**没有托管档位**（目录没下发 `params.raccoon_thinking`）的模型走这里。
 * 有托管档位的模型改用顶层 `raccoon_thinking_level`，两者互斥
 * （见 `raccoon-product.ts` 文件头的实测表）。
 *
 * 语义：档位为 `off` → `{ thinking: { type: 'disabled' } }`（真不产生思考内容）；
 * 其余（含 `on`）→ `{ thinking: { type: 'enabled' } }`。
 *
 * ⚠️ **不传档位时返回 `undefined`**（不发该字段），保持服务端默认行为 ——
 * 实测默认就是开启，故与 `on` 等价，但**少发一个字段**更稳。
 *
 * @returns 要写进 `extra_body` 的对象；`undefined` 表示不发该字段。
 */
export function raccoonThinkingExtraBody(
  effort: string | undefined,
): { thinking: { type: 'enabled' | 'disabled' } } | undefined {
  if (effort === undefined || effort.length === 0) return undefined
  // 只有明确的「关闭」才关；未知档位一律按开启处理（宁可多思考，不可静默关掉
  // —— 用户看不到思考内容会以为模型坏了）。
  const type = canonicalEffortId(effort) === RACCOON_EFFORT_OFF ? 'disabled' : 'enabled'
  return { thinking: { type } }
}

/** 只补 Raccoon 要求的根 schema 约束；已声明 type 的 schema 原样保留。 */
export function raccoonToolParameters(parameters: unknown): unknown {
  if (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters)) return parameters
  const schema = parameters as Record<string, unknown>
  if (Object.hasOwn(schema, 'type')) return parameters
  return { type: 'object', ...schema, ...(schema.properties ? {} : { properties: {} }) }
}

/**
 * 把 DSH 的档位 id 映射成**顶层** `raccoon_thinking_level` 的取值。
 *
 * 取值原样透传上游（`level_1`…`level_5`），不换算成 token 预算 ——
 * 档位语义由上游解释（客户端同样不映射）。
 *
 * **`off` 不发字段**（返回 `undefined`）：官方 `llm/reasoning.py` 的
 * `unified_thinking_params` 在关闭思考时返回空参数集（交服务端默认），
 * 且上游实测不认字面量 `"off"`（magpie 实测 `sn-deepseek-v4-1-flash-1017`：
 * `"off"` 452 思考 token，不发字段 409——发了也关不掉）。目录默认 off 的
 * 模型因此不思考；默认思考的模型保持自身默认，不编造一个上游会忽略的值。
 * 模型**不允许关闭**（`can_disable=false`，仅手改配置可达）时维持既有
 * 口径退回默认档（官方钳到 `level_1`，本仓库取默认档——宁可多思考）。
 *
 * 容错两条（都是「宁可多思考」的方向）：
 * - 档位不在该模型的档位表里（例如换了模型）：退回该模型的默认档；
 * - 未传档位：用该模型的默认档（上游默认可能是 off → 正文出现规划）。
 */
export function raccoonThinkingLevel(
  effort: string | undefined,
  thinking: RaccoonThinkingInfo,
): string | undefined {
  // 界面给的是 DSH 规范档位名，先翻译回上游 level_N（含 off）。
  const wireEffort = privateEffortFor(effort, thinking.levels, true)
  const candidate = wireEffort !== undefined
    ? wireEffort
    : thinking.defaultLevel
  const level = thinking.levels.includes(candidate) ? candidate : thinking.levels[0] ?? candidate
  if (level === RACCOON_EFFORT_OFF) {
    // 模型允许关闭（can_disable）→ 省略字段，交服务端默认（官方行为）。
    if (thinking.levels.includes(RACCOON_EFFORT_OFF)) return undefined
    // 不允许关闭（手改配置残留 off）→ 官方 `unified_thinking_params` 钳到
    // level_1；这里维持本仓库既有口径：退回该模型默认档（宁可多思考）。
    return thinking.defaultLevel
  }
  return level
}

/**
 * 该模型在 UI 上可选的思考档位。
 *
 * 有托管档位的模型按**上游逐模型目录**给档位（`level_1`…`level_5`，允许关闭的
 * 模型多一个 `off`）；没有的模型回退旧方言两态（开 / 关）。
 *
 * ⚠️ `defaultEffort` 必须落在 `efforts` 内 —— DSH 会直接拿它发请求，
 * 给一个不存在的档位会抛 `UNSUPPORTED_REASONING_EFFORT`。
 */
export function raccoonReasoningInfo(thinking?: RaccoonThinkingInfo): {
  efforts: Array<{ id: ReturnType<typeof ReasoningEffortId>; name: string }>
  defaultEffort: ReturnType<typeof ReasoningEffortId>
} {
  const source = raccoonThinkingEfforts(thinking)
  // id 必须是 DSH 规范档位名（level_1→minimal … level_5→xhigh、off 不变）：
  // 宿主聚合会丢弃不认识的 id，直接用 level_N 会让整个档位菜单消失。
  const efforts = uniqueCanonicalEfforts(source.efforts).map(({ id, wire }) => ({
    id: ReasoningEffortId(id),
    name: raccoonThinkingEffortName(wire),
  }))
  // ⚠️ 默认档必须确实在列表里（防御：目录被改乱时不至于抛错）
  const wanted = canonicalEffortId(source.defaultEffort)
  const defaultEffort = efforts.find(effort => effort.id === wanted)?.id ?? efforts[0]?.id ?? ReasoningEffortId(RACCOON_EFFORT_OFF)
  return { efforts, defaultEffort }
}

/** 远端模型条目（已归一）。 */
export interface RaccoonRemoteModel {
  id: string
  /** **已规范化**的展示名；倍率由原生徽标单独呈现。 */
  name: string
  contextWindow: number
  maxTokens: number
  supportsImage?: boolean
  /** 生效倍率（徽标用）；缺失 = 上游没下发，不折算成 0。 */
  effectiveMultiplier?: number
  /** 原价倍率（促销判定用）。 */
  baseMultiplier?: number
  /** 计费状态（限时免费 / 打折）。 */
  status?: 'normal' | 'discount' | 'limited_free'
  /** 状态角标文案。 */
  statusNote?: string
  /** 促销时间窗；每次展示按当前时刻重算。 */
  billingDiscounts?: readonly RaccoonBillingDiscount[]
  /** 逐模型托管思考档位；缺失 = 走旧方言两态。 */
  thinking?: RaccoonThinkingInfo
  /** 两侧各自的目录证据；缺字段表示未核实，不等于可用或明确缺席。 */
  unifiedAvailability?: { freeExcluded?: boolean; proId?: string | null }
}

/**
 * 只放行**安全正整数**。
 *
 * ⚠️ 远端是外部输入：`0` / 负数 / `NaN` 会让 DSH 在
 * `defaultMaxTokens` 的硬校验上抛 `INVALID_MODEL_MAX_TOKENS`，
 * **整轮对话起不来**（不是降级，是崩）。
 */
function positiveMaxTokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function catalogLimits(entry?: RaccoonRemoteModel, fallback?: RaccoonFallbackModel) {
  return {
    contextWindow: positiveMaxTokens(entry?.contextWindow) ?? fallback?.contextWindow,
    maxTokens: positiveMaxTokens(entry?.maxTokens) ?? fallback?.maxTokens,
  }
}

/** 兜底表条目转远端形状。 */
function fallbackToRemote(model: RaccoonFallbackModel): RaccoonRemoteModel {
  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    // 兜底表**声明**图片能力（它有该字段）；与 loomy 不同（那边兜底表没有该信息）。
    supportsImage: model.supportsImage,
    // 倍率与思考档位同样来自兜底表（2026-11-18 实测快照）：离线时徽标与
    // 思考档位都照实呈现，而不是「未知」。
    ...model.effectiveMultiplier === undefined ? {} : { effectiveMultiplier: model.effectiveMultiplier },
    ...model.baseMultiplier === undefined ? {} : { baseMultiplier: model.baseMultiplier },
    ...model.status === undefined ? {} : { status: model.status },
    ...model.statusNote === undefined ? {} : { statusNote: model.statusNote },
    ...model.billingDiscounts === undefined ? {} : { billingDiscounts: model.billingDiscounts },
    ...model.thinking === undefined ? {} : { thinking: model.thinking },
  }
}

/** {@link RaccoonAdapter} 的构造选项。 */
export interface RaccoonAdapterOptions {
  /** 单凭据回退 ref（无账号池时）。 */
  credentialRef: CredentialRef
  /** 解析当前可用凭据。 */
  resolveCredential: (modelId?: string) => Promise<RaccoonCredential | undefined>
  /** 凭据失效时的处理（raccoon 有 refresh 端点，会真续期）。 */
  refresh: (accountId?: string, reason?: 'auth', expectedGeneration?: number) => Promise<RaccoonCredential | void>
  /** 按请求租约显式续期；返回绑定同一账号的新凭据。 */
  refreshAccount?: (
    accountId: string,
    credentialRef: string,
    expectedGeneration?: number,
    reason?: 'auth',
  ) => Promise<unknown>
  /** Request-local rotation; callers must exclude already attempted accounts. */
  nextAccount?: (
    modelId: string,
    tried: ReadonlySet<string>,
  ) => Promise<{ accountId: string; credential: RaccoonCredential } | undefined>
  /** complete 表示本次读取覆盖了整个模型面；统一模式的单侧结果仍可展示。 */
  fetchRemoteModels?: (previous?: readonly RaccoonRemoteModel[]) => Promise<{ models: RaccoonRemoteModel[]; complete: boolean }>
  catalogFile?: string
  catalogScope?: () => string
  /** 模型已并入另一组时，隐藏此模型分组并保留既有会话的调用路由。 */
  isCatalogHidden?: () => boolean
  /**
   * 出站模型 id 翻译（统一免费/订阅模型用）。
   *
   * `options.model` 是 DSH 选择的**统一 id**；请求体与限流标记要用**该账号
   * 所属套餐的真实上游 id**（订阅账号优先使用原始目录 id，免费账号原样）。
   * 选号、Token 账本与调用账号记录仍用统一 id —— 它们描述「用户选了什么」，
   * 只有出站协议与限流键描述「上游怎么称呼它」。
   */
  outboundModelId?: (modelId: string, accountId: string | undefined) => string
  /** 读取图片附件的原始字节（内联为 data URL 用）。 */
  readImage?: (attachment: unknown) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /**
   * 读取图片附件的**请求版本**（按字节目标缩放后的字节）。
   *
   * ⚠️ 与 {@link readImage} 的错误契约相反：**不可用时要返回 `undefined`**
   * 而不是抛错，适配器据此回退原图。理由与桥接实现见
   * `src/index.ts` 的 `makeReadImageRequest`、`src/image-budget.ts` 的
   * `projectRequestImage`。
   *
   * 背景（issue !IKITT9 的 raccoon 变体）：该网关按**请求体字节**设限，
   * 实测 `HTTP_413: request body exceeds 10MB` —— 两张 2560×1600 的截图
   *（base64 后各 ≈3.9 MB）再加别的内容就可能被拒。
   */
  readImageRequest?: (
    attachment: unknown,
    target: ImageRequestTarget,
  ) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /** 账号池（目录门控与黑名单）。 */
  accountPool?: AccountPool
  /**
   * 低余额换号判据（宿主注入，只读已采集快照）：出错时该账号已知余额 < 50
   * 即立即冷却换号，不等「连续 5 次未识别失败」的兜底阈值（经 withQueueAccountRotation）。
   */
  lowBalanceAccount?: (provider: string, accountId: string) => boolean
  /** 产品配置；默认 {@link RACCOON}。 */
  product?: RaccoonProduct
  /** 注入的 fetch（测试用）。 */
  fetchImpl?: typeof fetch
  /**
   * 会话关联解析（`X-RACCOON-Turn-ID` / `X-RACCOON-Title` 的**唯一**来源）。
   *
   * 官方 box-agent 的 `_agent_headers` 发四个会话关联头、只发非空项；
   * 宿主 `GenerateOptions` 只有 `sessionId` / `purpose` 两个字段，turn id
   * 与对话标题必须由挂载层从宿主会话域（`sessions` / `sessionTitle` 服务）
   * 现查出来注入这里 —— 适配器自身**无从得知**，也**绝不编造**。
   * 未注入或返回 `undefined` 时两个头保持缺席（官方同样不发空项）。
   *
   * 同步契约：请求头发送路径是同步的，故解析必须同步现查，不许做 I/O。
   */
  correlation?: (
    sessionId: string,
  ) => { turnId?: string; title?: string } | undefined
}

/** Raccoon Work 模型适配器。 */
export class RaccoonAdapter extends LlmAdapter {
  private readonly product: RaccoonProduct
  private readonly fetchImpl: typeof fetch
  /** 兜底模型索引（id → 条目）。 */
  private readonly fallbackIndex: ReadonlyMap<string, RaccoonFallbackModel>
  /** 远端模型缓存；未拉取时为 undefined。 */
  private remoteModels: RaccoonRemoteModel[] | undefined
  /** 目录加载闸门：并发去重 + 失败/空结果冷却（见 `remote-catalog-gate.ts`）。 */
  private readonly catalogGate = new RemoteCatalogGate()
  private catalogSource: 'remote' | 'cached' | 'fallback' = 'fallback'
  private catalogComplete = false
  private catalogScope: string | undefined
  /** 每个账号最近一次成功读取的目录；只在新鲜期内可作为「明确不含」的证据。 */
  private readonly accountCatalogs = new Map<string, { ids: ReadonlySet<string>; at: number }>()

  constructor(private readonly options: RaccoonAdapterOptions) {
    super()
    this.product = options.product ?? RACCOON
    this.fetchImpl = options.fetchImpl ?? fetch
    this.syncCatalogScope()
    this.fallbackIndex = new Map(this.product.fallbackModels.map((model) => [model.id, model]))
  }

  private syncCatalogScope(): string {
    const scope = this.options.catalogScope?.() ?? ''
    if (scope !== this.catalogScope) {
      this.catalogScope = scope
      this.accountCatalogs.clear()
      this.remoteModels = readCatalogCache(this.catalogFileFor(scope), scope) as RaccoonRemoteModel[] | undefined
      this.catalogSource = this.remoteModels ? 'cached' : 'fallback'
      this.catalogComplete = false
      this.catalogGate.reset()
    }
    return scope
  }

  private catalogFileFor(scope: string): string | undefined {
    const file = this.options.catalogFile
    return file && scope ? `${file}.${scope}` : file
  }

  private catalogModelId(id: string): string {
    const bare = id.slice(id.lastIndexOf('/') + 1)
    return this.catalogScope === 'unified-routing-v1' ? bare.replace(/-p$/, '') : bare
  }

  /** 复用该账号最近一次成功目录拉取的结果；绝不为出站校验额外联网。 */
  rememberAccountCatalog(credential: RaccoonCredential, models: readonly RaccoonRemoteModel[]): void {
    const lease = accountCredentialContextOf(credential)
    if (lease === undefined || models.length === 0) return
    const key = `${lease.accountId}:${lease.credentialRef}:${lease.generation}`
    const ids = new Set(models.map(model => this.catalogModelId(model.id)))
    this.accountCatalogs.set(key, { ids, at: Date.now() })
    while (this.accountCatalogs.size > 32) this.accountCatalogs.delete(this.accountCatalogs.keys().next().value!)
  }

  /** undefined = 目录不可读/缓存缺失，保持原有宽松路由；false = 新鲜目录明确不含。 */
  private accountListsModel(lease: AccountCredentialLease, modelId: string): boolean | undefined {
    const key = `${lease.accountId}:${lease.credentialRef}:${lease.generation}`
    const cached = this.accountCatalogs.get(key)
    if (cached !== undefined && Date.now() - cached.at < 10 * 60_000) {
      return cached.ids.has(this.catalogModelId(modelId))
    }
    return undefined
  }

  unifiedAvailability(modelId: string): RaccoonRemoteModel['unifiedAvailability'] {
    this.syncCatalogScope()
    const models = this.remoteModels
    const available = models?.find(model => model.id === modelId)?.unifiedAvailability
    if (available?.freeExcluded === undefined && available && (available.proId === undefined
      || models?.some(row => row.unifiedAvailability?.freeExcluded === true || row.unifiedAvailability?.proId === null))) {
      // v1 的完整缓存省略了“免费可用”；有任一侧差集作证时仍可识别。
      return { ...available, freeExcluded: false }
    }
    return available
  }

  /**
   * 描述本适配器拥有的 provider 路由。
   *
   * 对入参做防御性归一化：DSH 会强制校验 `info.id === provider`，而模型设置页
   * 会用该 id 计算 `deriveKeyRef(provider)`（内部调 `provider.toUpperCase()`）。
   * 一旦 provider 不是字符串，直接回退到本产品的 id。
   */
  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    return { id, name: this.product.displayName }
  }

  catalogStatus() {
    this.syncCatalogScope()
    return { source: this.catalogSource }
  }

  isFreeInference(id: string): boolean {
    this.syncCatalogScope()
    const fallback = !this.remoteModels && this.fallbackIndex.get(id)
    const model = fallback ? fallbackToRemote(fallback) : this.remoteModels?.find(row => row.id === id)
    if (!model) return false
    const current = applyRaccoonBillingDiscounts(model)
    return current.status === 'limited_free' || current.effectiveMultiplier === 0
  }

  /** model.list 只能据本轮完整的远端目录清理模型偏好，单侧结果不是下架证据。 */
  isRemoteCatalog(): boolean {
    this.syncCatalogScope()
    return this.catalogSource === 'remote' && this.catalogComplete
  }

  listAllModels(): readonly { id: string; name: string; contextWindow?: number; maxTokens?: number; defaultMaxTokens?: number; efforts?: readonly string[]; defaultEffort?: string; supportsImage?: boolean; stale?: boolean; staleReason?: string; rateBadge?: ModelRateBadge }[] {
    this.syncCatalogScope()
    const source = this.remoteModels ?? this.product.fallbackModels.map(fallbackToRemote)
    return source.map((model) => {
      const current = applyRaccoonBillingDiscounts(model)
      const fallback = this.fallbackIndex.get(model.id)
      const limits = catalogLimits(model, fallback)
      const defaultMaxTokens = raccoonBudget(limits).maxTokens
      // 逐模型思考档位：有托管档位就按上游目录给（含允许关闭时的 `off`），
      // 没有则回退旧方言两态（开 / 关）。
      const reasoning = raccoonReasoningInfo(model.thinking ?? fallback?.thinking)
      return {
        id: model.id,
        rateBadge: modelRateBadge(current.effectiveMultiplier, { status: current.status, baseMultiplier: current.baseMultiplier }),
        name: model.name,
        ...(limits.contextWindow === undefined ? {} : { contextWindow: limits.contextWindow }),
        ...(limits.maxTokens === undefined ? {} : { maxTokens: limits.maxTokens }),
        ...(defaultMaxTokens === undefined ? {} : { defaultMaxTokens }),
        // 目录行同样只暴露 DSH 规范档位名（宿主聚合会丢弃 level_N 这类私有 id）。
        efforts: reasoning.efforts.map(effort => effort.id),
        defaultEffort: reasoning.defaultEffort,
        ...(typeof (model as any).supportsImage === 'boolean' ? { supportsImage: (model as any).supportsImage } : {}),
        ...(typeof fallback?.stale === 'boolean' ? { stale: fallback.stale } : {}),
        ...(typeof fallback?.staleReason === 'string' ? { staleReason: fallback.staleReason } : {}),
      }
    })
  }

  private async acceptCatalog(scope: string, fetchRemote: NonNullable<RaccoonAdapterOptions['fetchRemoteModels']>): Promise<boolean> {
    const { models, complete } = await fetchRemote(this.remoteModels)
    if (this.syncCatalogScope() !== scope || !models.length) return false
    this.remoteModels = models
    this.catalogSource = 'remote'
    this.catalogComplete = complete
    await saveCatalogCache(this.catalogFileFor(scope), models, scope).catch(() => {})
    return true
  }

  /**
   * 取远端模型目录；**失败时不把兜底表写进缓存**。
   *
   * ⚠ 原实现是 `this.remoteModels = fallback; return fallback` —— 把兜底表当成
   * 「已加载」记下，于是一次瞬时失败会让该 provider **整个进程生命周期**都只剩
   * 兜底模型（用户看不到自己的模型，且无从触发重试，只能重启）。
   * 改为：只缓存**真实远端目录**，兜底表每次现算（纯本地、零成本），
   * 并用 {@link RemoteCatalogGate} 的冷却挡住「每模型重试一次」的放大。
   */
  private async loadModels(): Promise<RaccoonRemoteModel[]> {
    const scope = this.syncCatalogScope()
    if (this.remoteModels !== undefined) return this.remoteModels
    const fetchRemote = this.options.fetchRemoteModels
    if (fetchRemote !== undefined) {
      await this.catalogGate.run(() => this.acceptCatalog(scope, fetchRemote))
      if (this.remoteModels !== undefined) return this.remoteModels
    }
    return this.product.fallbackModels.map(fallbackToRemote)
  }

  /** Refresh without clearing the last successful catalog. */
  async refreshRemoteModels() {
    const scope = this.syncCatalogScope()
    const fetchRemote = this.options.fetchRemoteModels
    let updated = false
    if (fetchRemote && !this.options.isCatalogHidden?.() && await providerCatalogVisible(this.options.accountPool, this.product.id)) {
      await this.catalogGate.run(async () => {
        updated = await this.acceptCatalog(scope, fetchRemote)
        return updated
      }, { force: true })
    }
    // 未取到新目录（包括隐藏分组或无账号跳过）时，不用旧目录证明上游已下架模型。
    if (!updated && this.syncCatalogScope() === scope && this.remoteModels) this.catalogSource = 'cached'
    return { count: this.remoteModels?.length ?? this.product.fallbackModels.length, source: this.catalogSource }
  }

  private inputModalitiesFor(model: RaccoonRemoteModel | undefined): readonly ('text' | 'image')[] {
    const override = model && this.options.accountPool?.modelParamsFor?.(this.product.id, model.id)?.supportsImage
    return (override ?? model?.supportsImage) === true ? ['text', 'image'] : ['text']
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    // ⚠️ 无已登录账号时返回 `[]` → DSH 的 buildModelCatalog 把整个 provider
    // 分组隐藏。**必须返回空数组而不能抛错**（抛错会被归入 catalog 的
    // failures，界面上反而多一条 provider 报错）。
    if (this.options.isCatalogHidden?.() || !await providerCatalogVisible(this.options.accountPool, this.product.id)) return []

    const all = await this.loadModels()
    const disabled = this.options.accountPool?.disabledModelsFor?.(this.product.id)
    const overrides = this.options.accountPool?.listDisabledModels?.(this.product.id) ?? {}
    // 精选策略来自本地索引，远端目录成功后同样适用；未知模型默认启用。
    const exclusions = modelRecommendationExclusions(this.listAllModels(), this.product.id)
    const listed = all.filter((model) => disabled?.has(model.id) !== true
      && !isModelDisabled({ id: model.id, stale: this.fallbackIndex.get(model.id)?.stale }, overrides, exclusions))

    return listed.map((model) => {
      // 当前价格倍率徽标：先按促销时间窗动态重算，再取生效倍率/状态/原价。
      // 窗口过期立即回到原价；无原价则撤掉价格结论，不继续展示缓存中的促销。
      // ⚠️ 只挂徽标，`name` 里既有的「· x倍率」文本保持不动（附加信息，不去重）。
      const current = applyRaccoonBillingDiscounts(model)
      const badge = modelRateBadge(current.effectiveMultiplier, {
        status: current.status,
        baseMultiplier: current.baseMultiplier,
      })
      return {
        provider: this.product.id,
        id: model.id,
        // 倍率只放原生 badge，不再拼进 name，避免同一信息重复展示。
        name: readableModelName(model.id, model.name),
        inputModalities: this.inputModalitiesFor(model),
        ...badge === undefined ? {} : { badge },
      }
    })
  }

  async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const all = await this.loadModels()
    const entry = all.find((item) => item.id === model)
    const fallback = this.fallbackIndex.get(model)
    // ⚠️ name **不带倍率**（与 qoder/trae/loomy 一致）：价格只属于选择列表语境。
    const bareName = fallback !== undefined ? fallback.name.replace(/ · .*$/, '') : model
    const resolved: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: readableModelName(model, entry !== undefined ? entry.name.replace(/ · .*$/, '') : bareName),
      inputModalities: this.inputModalitiesFor(entry),
    }
    const saved = this.options.accountPool?.modelParamsFor?.(provider, model)
    const { contextWindow, maxTokens } = raccoonBudget(catalogLimits(entry, fallback), saved)
    // 未知模型不编造 context（宁可让 DSH 用默认值，也不报一个假窗口）。
    if (contextWindow !== undefined && contextWindow > 0) {
      resolved.context = { contextWindow }
    }
    resolved.defaultMaxTokens = maxTokens
    // 思考档位：**逐模型**（有托管档位时按上游目录，否则旧方言两态）。
    // 实测与方言说明见 `raccoon-product.ts` 文件头。
    resolved.reasoning = raccoonReasoningInfo(entry?.thinking ?? fallback?.thinking)
    return resolved
  }

  /**
   * 兼容 0.1.1-rc.2：新版 `LlmRuntime.prepareCall()` 会调用
   * `registration.adapter.prepareCall(...)`，而本仓库链接的 dsh-llm 副本
   * 基类尚未提供该方法。与其余适配器同款 shim。
   */
  async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ model: LlmResolvedModelInfo; stream: (options: GenerateOptions) => AsyncIterable<StreamChunk> }> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // 图片能力按**模型**判定。不能放宽成「总是接受」：DSH 在 LlmRuntime 里
    // 按适配器播报的 `inputModalities` 决定要不要把图片投影成文本占位符，
    // 声明支持就必须真支持。
    const imageRefs = new Map<string, unknown>()
    for (const message of options.messages) {
      if (Array.isArray(message.content)) collectImages(message.content, imageRefs)
    }
    const all = await this.loadModels()
    const entry = all.find((item) => item.id === options.model)
    let imageUrls: Map<string, string> | undefined
    if (imageRefs.size > 0) {
      if (!this.inputModalitiesFor(entry).includes('image')) {
        throw new LlmError(`raccoon: 模型 "${options.model}" 不支持图片输入`, 'UNSUPPORTED_CONTENT')
      }
      if (this.options.readImage === undefined) {
        throw new LlmError('raccoon: 图片输入需要附件服务', 'UNSUPPORTED_CONTENT')
      }
      // 保留**空 Map**（而非降级为 undefined）：图片存在但全部读取失败时，
      // 空 Map 仍会让 userContentParts 产出 [image unavailable] 占位符。
      imageUrls = new Map()
      const readImage = this.options.readImage
      for (const [id, ref] of imageRefs) {
        // ⚠️ 先试**请求版本**：这家网关按请求体字节设限（实测
        // `HTTP_413: request body exceeds 10MB`），原图直发时两张大截图
        // 就能把配额吃掉大半。拿不到（老宿主 / 拒绝投影 / 缺尺寸）就回退原图。
        const projected = await projectRequestImage(ref, {
          readImageRequest: this.options.readImageRequest,
          pixelBudget: this.product.imagePixelBudget,
          maxBytes: this.product.imageMaxBytes,
        })
        const image = projected ?? await readImage(ref)
        if (image === undefined) continue
        imageUrls.set(id, `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`)
      }
    }

    // 1. 取凭据（过期则先续期）。账号身份来自选号时附带的租约，绝不靠
    // enabled-only token 反查：A 停用后反查为空会错误切到 B/默认账号。
    let credential = await this.options.resolveCredential(options.model)
    let lease = accountCredentialContextOf(credential)
    let accountId = lease?.accountId
    if (credential === undefined && entry?.unifiedAvailability?.freeExcluded === true) {
      throw new LlmError('raccoon: 此模型没有可用订阅账号', 'MISSING_CREDENTIAL')
    }
    if (typeof credential?.access_token !== 'string' || !credential.access_token) {
      throw new LlmError('raccoon: 没有可用凭据，请先登录', 'MISSING_CREDENTIAL')
    }

    const messages = serializeMessages(options.messages, imageUrls)
    // 出站 id：按实际服务的账号套餐翻译（未注入时恒为原样，即两侧独立模式）。
    const wireModelOf = (accountId: string | undefined): string =>
      this.options.outboundModelId?.(options.model, accountId) ?? options.model
    let wireModel = wireModelOf(accountId)
    const refreshActive = async (reason?: 'auth'): Promise<void> => {
      options.signal?.throwIfAborted()
      let refreshed: unknown
      if (lease !== undefined) {
        if (this.options.refreshAccount !== undefined) refreshed = await this.options.refreshAccount(lease.accountId, lease.credentialRef, lease.generation, reason)
        else refreshed = (await this.options.refresh(lease.accountId, reason, lease.generation))
          ?? await this.options.accountPool?.resolveCredentialForAccount(lease.accountId)
      } else refreshed = (await this.options.refresh(undefined, reason)) ?? await this.options.resolveCredential(options.model)
      const next = refreshed as RaccoonCredential | undefined
      const nextLease = accountCredentialContextOf(next)
      if (typeof next?.access_token !== 'string' || !next.access_token || lease?.accountId !== nextLease?.accountId
        || lease?.credentialRef !== nextLease?.credentialRef || lease?.generation !== nextLease?.generation) {
        throw new LlmError('raccoon: 未能确认同一账号的续期凭据', 'AUTH')
      }
      credential = next
    }
    if (isRaccoonExpired(credential)) await refreshActive()

    /**
     * 前置 system 消息（若有）。
     *
     * ⚠️ 必须**先拼再放进对象**，不要在对象字面量里写两次 `messages` ——
     * 后者依赖「后面的键覆盖前面」这一隐式行为，读者极易误判成漏了 system。
     */
    const wireMessages = options.system !== undefined && options.system.length > 0
      ? [{ role: 'system', content: options.system }, ...messages]
      : messages

    /**
     * 思考档位 → 请求字段（**在 `buildBody` 之外算一次**：重试时 `buildBody` 会被
     * 多次调用，每次重算虽无害但没必要）。
     *
     * 两套方言互斥，按模型分流：
     * - 目录给了托管档位 → **顶层** `raccoon_thinking_level`（实测唯一有效形态，
     *   放进 `extra_body` 会 400），且**不发** `extra_body`；
     * - 没有托管档位 → 旧方言 `extra_body.thinking.type`。
     */
    const thinkingInfo = entry?.thinking ?? this.fallbackIndex.get(options.model)?.thinking
    const thinkingLevel = thinkingInfo === undefined
      ? undefined
      : raccoonThinkingLevel(options.reasoningEffort, thinkingInfo)
    const thinking = thinkingInfo === undefined
      ? raccoonThinkingExtraBody(options.reasoningEffort)
      : undefined
    const saved = this.options.accountPool?.modelParamsFor?.(this.product.id, options.model)
    const { maxTokens } = raccoonBudget(catalogLimits(entry, this.fallbackIndex.get(options.model)), saved, options.maxTokens)

    /** 构造请求体。 */
    const buildBody = (): string => JSON.stringify({
      model: wireModel,
      messages: wireMessages,
      stream: true,
      max_tokens: maxTokens,
      ...options.temperature !== undefined ? { temperature: options.temperature } : {},
      ...options.stop !== undefined && options.stop.length > 0 ? { stop: options.stop } : {},
      // ⚠️ tools 必须真的下发到请求体**顶层**：Qoder/TRAE 都因漏发而让模型
      // 在正文里臆造 XML 工具调用，harness 认不出 → 任务终止。
      ...options.tools !== undefined && options.tools.length > 0
        ? {
            tools: options.tools.map((tool) => ({
              type: 'function',
              function: {
                name: tool.name,
                ...tool.description.length > 0 ? { description: tool.description } : {},
                ...tool.parameters === undefined ? {} : { parameters: raccoonToolParameters(tool.parameters) },
              },
            })),
          }
        : {},
      // 思考档位（开 / 关）。⚠️ **必须在 `extra_body` 内** —— 实测放顶层会被忽略
      //（连非法值都不报错）。不传档位时不发该字段，保持服务端默认（= 开）。
      ...thinking !== undefined ? { extra_body: thinking } : {},
      // 托管档位走**顶层**字段（实测：放进 `extra_body` 回 400 invalid）。
      ...thinkingLevel === undefined ? {} : { raccoon_thinking_level: thinkingLevel },
      // 官方 ACP 在流式请求里显式要 usage（`_request_body_params`：
      // `params.update(stream=True, stream_options={'include_usage': True})`）。
      // 缺它上游不回落 usage 帧，Token 账本会少一份上游权威读数
      // （本地估算仍在，但那是估算）。`consumeOpenAiSse` 已能解析该帧。
      stream_options: { include_usage: true },
    })

    /**
     * ACP 形态的推理请求头。
     *
     * 对齐 `box_agent/client_info.py` 的 `headers_for_url`：五个
     * `x-client-*` 字段（**全小写**），且**不含** `x-client-device-id`
     * —— 官方 ACP 那边 `buildBoxAgentClientInfo` 不填设备号
     * （见 `RaccoonProduct.acpClient` 的注释）。
     *
     * ⚠️ 只在**推理**路径用这套；积分端点走 `raccoonHeaders()` 的两段式
     * 形态（见 `raccoon-credits.ts`），两者取值不同、不可混用。
     */
    const acpHeaders = (): Record<string, string> => {
      const { name, platform, version, channel } = this.product.acpClient
      // 系统版本运行期现算：官方读 Electron 的 `getSystemVersion()`，
      // 宿主侧对应 `os.release()`。取不到、或宿主真实 OS 与声明平台
      // 不一致（Linux/Android 宿主 × Windows 形态）就**省略**（官方的
      // `_clean_header_value` 同样把空值过滤掉），不编造。
      const osVersion = resolveClientOsVersion(this.product.acpClient.osVersion, platform)
      return {
        'x-client-name': name,
        'x-client-platform': platform,
        'x-client-version': version,
        ...osVersion === undefined ? {} : { 'x-client-os-version': osVersion },
        'x-client-channel': channel,
      }
    }

    /**
     * 会话关联头（`LLMClientBase._agent_headers`）。
     *
     * 官方发 `X-RACCOON-Session-ID` / `-Turn-ID` / `-Title` / `-Call-Kind`，
     * 只发**非空**项。宿主能提供的是 `GenerateOptions.sessionId`（会话标识）
     * 与 `purpose`（辅助调用分类）：
     * - `sessionId` → `X-RACCOON-Session-ID`；
     * - `purpose` → `X-RACCOON-Call-Kind`（官方该字段正是调用类别，
     *   普通对话为空、辅助调用才有值 —— 与 `purpose` 语义一致）。
     *
     * `X-RACCOON-Turn-ID` / `X-RACCOON-Title` 则完全依赖挂载层注入的
     * `correlation` 解析（见 `RaccoonAdapterOptions.correlation`）：宿主
     * 会话域确实持有这两个值（`turn/start` 事件的 turn 号、`sessionTitle`
     * 服务的标题快照），但 `GenerateOptions` 不携带它们。解析缺席或返回
     * 空时值**保持缺席** —— 官方同样只发非空项，编造比不发更糟（服务端
     * 会把它当真实标识）。
     *
     * ⚠️ 官方 `_agent_headers` 对**非 ASCII** 值按 UTF-8 字节写出
     * （`cleaned.encode("utf-8")`），Node 侧对应 latin1 视图
     * （`Buffer.from(s, 'utf8').toString('latin1')`）—— 两边在线上是
     * 同一串字节；ASCII 值原样。
     */
    const agentHeaders = (): Record<string, string> => {
      /**
       * 与官方 `_agent_headers` 对齐：strip 后为空不发；非 ASCII 按 UTF-8 字节。
       *
       * ⚠️ **含控制字符（`\x00-\x1f` / `\x7f`）的值直接跳过**：`fetch` 对请求头
       * 值里的控制字符会抛 `ERR_INVALID_CHAR`，让整次推理失败。关联头是辅助
       * 信息，不值得让整轮推理失败 —— 宁可少一个头。
       */
      const put = (name: string, value: unknown): void => {
        if (typeof value !== 'string') return
        const cleaned = value.trim()
        if (cleaned.length === 0) return
        // eslint-disable-next-line no-control-regex -- 需显式识别控制字符
        if (/[\x00-\x1f\x7f]/u.test(cleaned)) return
        headers[name] = /^[\x20-\x7e]*$/u.test(cleaned)
          ? cleaned
          : Buffer.from(cleaned, 'utf8').toString('latin1')
      }
      const headers: Record<string, string> = {}
      put('X-RACCOON-Session-ID', options.sessionId)
      // ⚠️ 不是原样透传 `purpose`：官方 `acp/__init__.py` 的 `_run_llm_prompt`
      // 把宿主 purpose 映射成固定词表（见 `raccoonCallKind`）：
      // `title` → `title_generate`、`context_summary` → `context_summary`、
      // 其余 → `utility`。DSH 的 purpose 是 `session-title` / `compaction` /
      // `auto-review` / `timeline-report` 这套词，直接透传会让头值与官方不同。
      put('X-RACCOON-Call-Kind', raccoonCallKind(options.purpose))
      const correlation = typeof options.sessionId === 'string' && options.sessionId.length > 0
        ? this.options.correlation?.(options.sessionId)
        : undefined
      put('X-RACCOON-Turn-ID', correlation?.turnId)
      put('X-RACCOON-Title', correlation?.title)
      return headers
    }

    const headers = (): Record<string, string> => {
      // ⚠️ `X-Org-Code` 只在**非空**时才发（官方 `llm/base.py` 的
      // `_agent_headers` 同规则，取值经 `auth.py` 的 `org_code` 归一）。
      // 个人账号因此**不带**该头，而不是带 `personal` 或空串 ——
      // 旧实现恒发 `office_identity ?? ''`，个人账号会发出字面量
      // `personal`，与官方形态不符。
      const orgCode = raccoonOrgCode(credential?.office_identity)
      return {
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${credential?.access_token ?? ''}`,
        ...orgCode.length === 0 ? {} : { 'X-Org-Code': orgCode },
        'X-Raccoon-Language': 'zh',
        ...acpHeaders(),
        ...agentHeaders(),
      }
    }

    /** 发送一次 chat 请求。 */
    const send = async (): Promise<Response> => {
      options.signal?.throwIfAborted()
      try {
        return await this.fetchImpl(
          `${this.product.apiBase}${this.product.llmApiPrefix}/chat/completions`,
          {
            method: 'POST',
            headers: headers(),
            body: buildBody(),
            redirect: 'error',
            signal: options.signal,
          },
        )
      } catch (error) {
        if (options.signal?.aborted) throw error
        throw new LlmError('raccoon: 无法连接模型服务', 'TRANSPORT')
      }
    }

    const tried = new Set<string>()
    /**
     * 账号风控（200108/200109 明确码）→ 给**这份租约**落 3 小时全号冷却，
     * 让后续选号跳过已知被限制的账号（见 `RACCOON_RISK_COOLDOWN_MS`）。
     * 只标记、不重试、不换号；无账号池 / 无租约（单凭据回退）时静默跳过。
     * 标记失败不改变本次错误——风控拒单仍原样抛给宿主。
     */
    const markRiskCooldown = async (): Promise<void> => {
      if (lease === undefined || lease.accountId !== accountId) return
      try {
        await this.options.accountPool?.updateAccountRateLimit(lease, Date.now() + RACCOON_RISK_COOLDOWN_MS)
      } catch { /* 冷却是防护性标记，失败不掩盖风控错误 */ }
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      if (accountId) tried.add(accountId)
      let outputPossible = false
      try {
        // 鉴权重放只允许同一租约一次，且仅在还没产出任何 chunk 时进行。
        for (let authAttempt = 0; ; authAttempt++) {
          try {
            if (lease !== undefined && this.accountListsModel(lease, wireModel) === false) {
              throw new LlmError(`raccoon: 当前账号的模型目录不含 "${options.model}"`, 'MODEL_NOT_FOUND')
            }
            const response = await send()
            if (!response.ok) {
              const text = await response.text().catch(() => { throw new LlmError('raccoon: 无法确认上游拒单', 'SERVER') })
              const info = classifyRaccoonUpstreamError(response.status, text)
              outputPossible ||= info.outputPossible === true
              if (info.kind === 'account-risk' && raccoonSaysAccountRisk(text)) await markRiskCooldown()
              if (!outputPossible && response.status !== 403 && (info.kind === 'client' || info.kind === 'server')) throwIfModelQueued(text, response.headers)
              throw raccoonFailure(info, response, text)
            }
            for await (const chunk of consumeOpenAiSse(response, { signal: options.signal }, {
              label: 'raccoon', firstTokenTimeoutMs: resolveFirstTokenTimeoutMs(), chunkTimeoutMs: resolveChunkTimeoutMs(), maxTokens,
              redactUpstreamErrors: true,
              upstreamError: data => {
                // 即使消费器还在缓冲未命名工具或空白思考，也不能假定模型尚未产出。
                outputPossible ||= raccoonMayHaveOutput(data)
                const info = classifyRaccoonErrorData(data)
                // SSE 错误帧与 HTTP 拒单同一判据：明确风控码才落冷却（同步
                // 触发即可——租约与账号 id 在回调时已就绪，标记内部自吞异常）。
                if (info?.kind === 'account-risk'
                  && raccoonErrorSignals(data).codes.some(code => RACCOON_ACCOUNT_RISK_CODES.has(code))) {
                  void markRiskCooldown()
                }
                if (!outputPossible && data.choices == null && (info === undefined || info.kind === 'server' || info.kind === 'client')) {
                  throwIfModelQueued(data, response.headers)
                }
                return info && raccoonFailure(info, response, info.kind === 'rate-limit' ? JSON.stringify(data) : '')
              },
            })) {
              outputPossible = true
              yield chunk
            }
            return
          } catch (error) {
            if (options.signal?.aborted || !(error instanceof LlmError) || error.code !== 'AUTH' || outputPossible || authAttempt !== 0) throw error
            await refreshActive('auth')
          }
        }
      } catch (error) {
        if (outputPossible) notePossibleInferenceOutput()
        if (error instanceof ModelQueuedError) {
          // 不把 queueInfo 中的上游字符串传到宿主；只有未产出的同号请求可以等待。
          if (outputPossible) throw new LlmError('raccoon: 有输出后收到排队通知，未重放', 'QUEUE')
          throw new ModelQueuedError('raccoon: 模型排队中', { queueInfo: {}, retryAfterMs: error.retryAfterMs })
        }
        if (options.signal?.aborted || outputPossible || !(error instanceof LlmError)) throw error
        // 额度耗尽、频率限制与鉴权失效都表示「该账号暂时不可用」，共用换号路径；
        // 账号风控是 PERMISSION_DENIED，不会进入这里，也不会被换号/重试掩盖。
        if (error.code !== 'RATE_LIMIT' && error.code !== 'QUOTA_EXCEEDED' && error.code !== 'AUTH' && error.code !== 'MODEL_NOT_FOUND') throw error
        if (lease === undefined || lease.accountId !== accountId) throw error
        const { limitScope, rateLimitResetAtMs } = error as RaccoonRateLimitError
        if (error.code === 'MODEL_NOT_FOUND') {
          // 目录不含该模型不是限流：不冷却当前账号，直接换下一个候选。
        } else if (error.code === 'AUTH') {
          // 同账号续期已失败一次：冷却当前账号×模型 5 分钟并换下一个候选。
          await this.options.accountPool?.updateModelRateLimit?.(lease.accountId, wireModel, Date.now() + 5 * 60_000, lease.generation)
        } else if (error.code === 'RATE_LIMIT') {
          const resetAt = rateLimitResetAtMs ?? Date.now() + RATE_LIMIT_FALLBACK_MS
          if (limitScope === 'account') {
            await this.options.accountPool?.updateAccountRateLimit(lease, resetAt)
          } else if (limitScope === 'model') {
            await this.options.accountPool?.updateModelRateLimit(lease.accountId, wireModel, resetAt, lease.generation)
          } else {
            // 范围不明/共享的 429 只短冷却当前账号×模型并换号，不锁整个账号或全池。
            await this.options.accountPool?.updateModelRateLimit(lease.accountId, wireModel, Math.min(resetAt, Date.now() + 60_000), lease.generation)
          }
        } else {
          await this.options.accountPool?.updateModelRateLimit(lease.accountId, wireModel, nextUtc8DayStartMs(), lease.generation)
        }
        // A new SSE consumer starts block indices at zero; never replay after output.
        if (attempt === 2 || this.options.nextAccount === undefined) throw error
        options.signal?.throwIfAborted()
        const next = await this.options.nextAccount(options.model, tried)
        options.signal?.throwIfAborted()
        if (next === undefined || tried.has(next.accountId)) throw error
        const nextLease = accountCredentialContextOf(next.credential)
        if (nextLease === undefined || nextLease.accountId !== next.accountId
          || typeof next.credential?.access_token !== 'string' || !next.credential.access_token) throw error
        accountId = next.accountId
        credential = next.credential
        lease = nextLease
        wireModel = wireModelOf(accountId)
        if (isRaccoonExpired(credential)) await refreshActive()
      }
    }
  }
}

/**
 * DSH 的 `GenerateOptions.purpose` → 官方 `X-RACCOON-Call-Kind` 词表。
 *
 * ## 官方依据（`box_agent/acp/__init__.py` 的 `_run_llm_prompt`，反汇编核对）
 *
 * 官方把宿主传入的 purpose 归到这四类，**不是原样透传**：
 * - 含 `title` → `title_generate`
 * - 含 `context_summary` → `context_summary`
 * - 其余辅助调用 → `utility`
 * - 正常对话回合另走 `turn_usage`（`purpose` 为空时不发头，本插件同理）
 *
 * DSH 的 purpose 词表是 `session-title` / `compaction` / `auto-review` /
 * `timeline-report` 这一套（`dsh-session-title-llm`、`dsh-compaction-basic` 等），
 * 直接透传会让头值与官方不同。故这里按官方词表映射：
 * - `session-title` → `title_generate`
 * - `compaction` → `context_summary`（DSH 的 compaction 就是上下文压缩，
 *   与官方 `_summary_llm_for_session` 的用途一致）
 * - 其余非空 purpose → `utility`
 *
 * @returns 要发的词表值；`undefined` 表示**不发**该头（普通对话回合）。
 */
export function raccoonCallKind(purpose: string | undefined): string | undefined {
  if (typeof purpose !== 'string') return undefined
  const normalized = purpose.trim().toLowerCase()
  if (normalized.length === 0) return undefined
  if (normalized.includes('title')) return 'title_generate'
  if (normalized.includes('context_summary') || normalized.includes('compaction')) return 'context_summary'
  return 'utility'
}

/** 首 token 超时（毫秒）；可用环境变量覆盖（与其余适配器同约定）。 */
function resolveFirstTokenTimeoutMs(): number {
  const raw = Number(process.env.DSH_RACCOON_FIRST_TOKEN_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 120_000
}

/**
 * `x-client-os-version` 的取值。
 *
 * 官方 ACP 读 Electron 的 `getSystemVersion()`（如 `10.0.22631`），宿主侧
 * 对应的现算来源是 `os.release()`。产品配置里给了显式值时以它为准
 * （测试与固定形态用），否则现算；现算失败一律 `undefined` ⇒
 * 调用方**省略该头**（官方的 `_clean_header_value` 同样过滤空值），不编造。
 *
 * ⚠️ **平台一致性门控**：`x-client-platform` 声明的是发行版形态
 * （`desktop-windows-x64` 等），而 `os.release()` 给的是**真实内核**——
 * 在 Android proot / Linux 容器里会发出 `4.19.x-…-android…` 这类内核串，
 * 与声明的 Windows 形态自相矛盾，是最容易被风控规则命中的组合指纹。
 * 宿主真实平台与声明平台不属于同一 OS 时**省略该头**（官方对空值同样
 * 跳过，省略是官方形态；不硬编码假版本号）。同 OS 时照实现算
 * （Windows 宿主的 `os.release()` 正是官方 `getSystemVersion()` 的取值）。
 */
export function resolveClientOsVersion(explicit: string | undefined, declaredPlatform?: string): string | undefined {
  if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim()
  // 声明平台形如 `desktop-<os>-<arch>`；取 `<os>` 段与宿主真实平台比对。
  const declaredOs = declaredPlatform?.split('-')[1]
  if (declaredOs !== undefined && declaredOs.length > 0) {
    const hostOs = osPlatform() === 'win32' ? 'windows' : osPlatform() === 'darwin' ? 'mac' : 'linux'
    if (declaredOs !== hostOs) return undefined
  }
  try {
    const release = osRelease()
    return typeof release === 'string' && release.trim().length > 0 ? release.trim() : undefined
  } catch {
    return undefined
  }
}

/** chunk 间隔超时（毫秒）。 */
function resolveChunkTimeoutMs(): number {
  const raw = Number(process.env.DSH_RACCOON_CHUNK_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 120_000
}

/**
 * 在 `ctx.llm` 上注册 raccoon provider 路由与适配器。
 *
 * 返回适配器实例：Channel Pack「显示列表」需要 `listAllModels()`
 * （不受黑名单影响、带最终展示名）。`ctx.llm` 不透传自定义方法，
 * 故须由调用方持有引用并在 `index.ts` 的 `modelAdapters` 里登记。
 */
export function registerRaccoonLlm(ctx: Context, options: RaccoonAdapterOptions): RaccoonAdapter {
  const product = options.product ?? RACCOON
  // 排队只续原租约；风控、权限、频控等已有专属处理，不能因余额低而额外重放。
  const adapter = withQueueAccountRotation(product.id, {
    ...options, rotateQueuedAccounts: false,
  }, scoped => new RaccoonAdapter(scoped))
  registerAdapterIdempotent(ctx.llm, [product.id], adapter, undefined, options.accountPool && (() => options.accountPool!.isProviderEnabled(product.id)))
  return adapter
}
