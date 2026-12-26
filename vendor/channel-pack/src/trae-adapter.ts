import { notePossibleInferenceOutput, withQueueAccountRotation } from './queue-rotation.js'
import { checkQueuedResponse, ModelQueuedError, throwIfModelQueued } from './model-queue.js'
/**
 * TRAE（字节跳动 TRAE IDE）LLM 适配器。
 *
 * ## 与现有适配器的关键差异
 *
 * 复用的是 `src/sse.ts` 的三个工具函数（`readWithIdleTimeout` / `resolveToolPairing` /
 * `normalizeToolArguments` / `isTruncatedArguments`）——它们处理的是 OpenAI 协议层的通用陷阱。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { AccountPool, accountCredentialContextOf, isDefaultCredentialContext, providerCatalogVisible } from './account-pool.js'
import { canonicalEffortId, privateEffortFor, reasoningRankOf, uniqueCanonicalEfforts } from './reasoning-ladder.js'
import { readCatalogCache, saveCatalogCache } from '../../../lib/catalog-cache.js'
import { defaultModelEffort } from '../../../lib/model-catalog.js'
import { isModelDisabled } from './model-selection.js'
import { RemoteCatalogGate } from './remote-catalog-gate.js'
import { settingsNamespaceFor } from './settings-compat.js'
import {
  TRAE_DEFAULT_MODEL,
  TRAE_REQUEST_TIMEOUT_MS,
  clampTraeMaxTokens,
  isTraeExpired,
  parseTraeSSELine,
  buildOpenAIChunk,
  OPENAI_DONE,
  readStringField,
  readNumberField,
  isTraeModelCallable,
  TRAE_INTERNAL_MODEL_IDS,
  traeMaxModeFields,
  traeSOLOHeaders,
  transformToSOLOBody,
  type TraeCredential,
  type TraeSSEEvent,
  type TraeReasoningConfig,
  type TraeRemoteModel,
} from './trae.js'
import { traeCacheUsage } from './trae-cache.js'
import { TRAE, TRAE_REFERENCE_RATES, TRAE_SUBSCRIPTION_ONLY_MODELS, type TraeFallbackModel, type TraeProduct } from './trae-product.js'
import { traeAccessRejectedSubcode, traeFailure, traeQueueReceipt, shouldRotateTraeAccount, type TraeFailure } from './trae-errors.js'
import {
  TRAE_AGENT_TASK_PATH,
  buildTraeAgentTaskBody,
  flattenTraeAgentTaskMessages,
  mergeTraeAgentArgumentPieces,
  sealTraeAgentTaskBody,
  traeAgentTaskHeaders,
  unwrapTraeAgentToolCall,
  uploadTraeAgentTaskImage,
} from './trae-agent-task.js'
import type { TraeGatewaySignature } from './trae-gateway-signature.js'
import { retryAfterMsFromResponse } from './retry-after.js'
import { normalizeHarnessMessages } from './message-shape.js'
import { createBlankReasoningSuppressor, createReasoningLoopDetector, hasUsableToolName, isProseTruncatedByStopString, isReasoningLoopGuardEnabled, isTruncatedArguments, normalizeToolArguments, readWithIdleTimeout, reasoningLoopFailure, resolveEmptyResponseReason, resolveToolPairing, splitThinkTaggedContent, stripBareThinkCloseTagIfEnabled, stripCourseLeakFromHistoryContent, stripCourseLeakIfEnabled } from './sse.js'
import { traeToolArgumentDelta } from './trae-tool-args.js'
import { fetchTraeAgentTaskBilling } from './trae-billing.js'
import {
  registerAdapterIdempotent,
} from './llm-register-compat.js'
import { reportLedgerAccount } from './token-ledger.js'
import { modelRateBadge } from './model-rate-badge.js'
import { defaultModelOutputTokens, readableModelName, modelRecommendationExclusions } from '../../../lib/model-catalog.js'

/** 本适配器注册的 provider 路由名。 */
export const PROVIDER = 'trae'

/**
 * 推理档位 wire 值 → 展示名。
 *
 * ⚠️ 与 LobsterAI 不同，TRAE 的 `reasoning_effort_config.options` 是**单值**
 * （`light` / `high` / `extra_high` …），该字符串既是产品侧档位名、也是发给
 * 上游的取值，故本表**只用于展示**，不做 wire 映射。
 * 未登记的取值回退原样显示，避免远端新增档位时显示空白。
 */
const TRAE_EFFORT_NAMES: Readonly<Record<string, string>> = {
  light: '轻',
  minimal: '极少',
  low: '低',
  medium: '中',
  high: '高',
  extra_high: '极高',
  xhigh: '极高',
  max: '最大',
}

/** 将外部规范档位名（如 low / xhigh / max）兼容映射到该模型实际接受的 TRAE wire 值。 */
function resolveTraeWireEffort(
  requested: string | undefined,
  options: readonly string[] | undefined,
): string | undefined {
  if (typeof requested !== 'string' || requested.length === 0) return undefined
  if (!options || options.length === 0) return requested
  if (options.includes(requested)) return requested
  // 界面暴露的是 DSH 规范档位名（light→low、extra_high→xhigh），出站翻译回上游私有名。
  const translated = privateEffortFor(requested, options)
  if (translated !== undefined) return translated
  if (requested === 'max' && !options.includes('max') && options.includes('extra_high')) return 'extra_high'
  return undefined
}

/**
 * 推理档位强度序（数值越大越强）。
 *
 * ⚠️ **只用于挑「默认档」，不参与 wire 取值** —— wire 值就是远端
 * `reasoning_effort_config.options` 里的字符串本身，本表改了也不会影响下发。
 *
 * ⚠️ 表本体已收敛到 `src/reasoning-ladder.ts`（网关做「OpenAI 规范名 → 私有 id」
 * 翻译时用的是**同一份**强度序）。两处各写一份必然漂移，而漂移的症状是
 * 「同一个档位在挑默认档与在网关翻译时算出不同结果」。
 */
/**
 * 从 `options` 里挑**最强**的一档作默认值。
 *
 * 三条规则逐级退化：
 * 1. 显式含 `max` → 用它（最直观的「最高档」语义，也覆盖 LobsterAI 那套
 *    `level: max → openclawLevel: xhigh` 的习惯）；
 * 2. 否则取**已登记强度序**里排名最高的；
 * 3. 若全都未登记（上游新增了档位）→ 取数组**最后一项**（远端按强度升序给出）。
 *
 * 之所以不直接用「数组最后一项」：远端不保证升序，而规则 2 对已知档位是确定的。
 */
function strongestTraeEffort(options: readonly string[]): string | undefined {
  if (options.length === 0) return undefined
  if (options.includes('max')) return 'max'
  let best: string | undefined
  let bestRank = -1
  for (const option of options) {
    const rank = reasoningRankOf(option)
    if (rank !== undefined && rank > bestRank) {
      best = option
      bestRank = rank
    }
  }
  return best ?? options[options.length - 1]
}

/**
 * 挑默认思考档：**上游 `default_level` 优先**，缺失或非法才退到 `fallback`。
 *
 * ## 为什么是「采信上游」而不是自己定规则
 *
 * 早期实现一律取最强档（用户当时的要求），但那会让每次请求都顶格思考 ——
 * 思考 token **计入 `completion_tokens`**，与正文共享额度，于是正文更早撞
 * `max_tokens`、首字更慢。改为采信上游后，实测（2026-09-26，`solo_agent` 可见集）：
 *
 * | 模型 | options | 上游 `default_level` | 旧默认 | 新默认 |
 * |---|---|---|---|---|
 * | `deepseek-v4.1-flash` | light,high,extra_high | `high` | extra_high | **high** |
 * | `glm-5.2` | high,extra_high | `high` | extra_high | **high** |
 * | `qwen3.8-max` | light,high,extra_high | `high` | extra_high | **high** |
 * | `Doubao-Seed-2.1-Pro` | light,high | `high` | high | high |
 * | `glm-5.3` | light,high,extra_high | `extra_high` | extra_high | extra_high |
 * | `kimi-k3` | light,high,extra_high | `extra_high` | extra_high | extra_high |
 *
 * ⚠️ 注意后两行：上游**自己**在 `glm-5.3` / `kimi-k3` 上选了最高档。故不能改成
 * 「固定取次高档」——那会把这两个上游认可的最高档无谓降下来。
 *
 * ⚠️ `default_level` 是**外部输入**，必须校验它真的在 `options` 里：DSH 会拿
 * `defaultEffort` 直接发请求，给一个不存在的档位会抛 `UNSUPPORTED_REASONING_EFFORT`
 * （见 `dsh-llm` 的 `resolveCallWithInfo`）。实测上游确实会下发
 * `default_level: 'max'` 而 `options` 里没有 `max` —— 此时必须退到 `fallback`，
 * **不能**照抄。
 *
 * @param config 远端档位配置（`options` / `defaultLevel`）。
 * @param fallback `default_level` 不可用时的兜底档（通常是最强档）。
 */
function defaultTraeEffort(
  config: TraeReasoningConfig,
  fallback: string | undefined,
): string | undefined {
  const declared = config.defaultLevel
  if (declared !== undefined && declared.length > 0 && config.options.includes(declared)) {
    return declared
  }
  return fallback
}

/** SSE 空闲超时（分两阶段，环境变量可覆盖）。 */
function resolveFirstTokenTimeoutMs(): number {
  return Number.parseInt(process.env.DSH_TRAE_SSE_FIRST_TOKEN_TIMEOUT_MS ?? '', 10) || 120_000
}
function resolveChunkTimeoutMs(): number {
  return Number.parseInt(process.env.DSH_TRAE_SSE_CHUNK_TIMEOUT_MS ?? '', 10) || 120_000
}

/** 限流重置时间的本地兜底（毫秒，1 小时）。 */
const TRAE_RATE_LIMIT_FALLBACK_MS = 3_600_000
const TRAE_MAX_RETRY_AFTER_MS = 24 * 3_600_000

/** 单次请求最多换几个账号（含首次），防雪崩。 */
const TRAE_MAX_ROTATE = 3

/** `llm_utils_chat` 4011 后优先走 Agent 任务的时长（内存，1 小时）。 */
const TRAE_AGENT_TASK_PREFERENCE_MS = 3_600_000

/** Agent 任务前的账号级 4011/额度/凭据码不作为「本次请求被拒」的证据。 */
const AGENT_TASK_ACCOUNT_CODES = new Set([1001, 1002, 1003, 1005, 3004, 4007, 4008, 4010, 4011, 4017])

function shouldFallbackToAgentTask(failure: TraeFailure): boolean {
  return failure.code === 4011 && (failure.status === 403 || failure.status === 200)
}

/**
 * `access_rejected [U001]` 实测是该网关的上下文长度闸门（约 128k token，
 * dsh-providers-hub #303 2026-12-26 真机复现：480KB 文本通过、512KB 起被拒），
 * 与凭据、权限或设备无关——判成需要重新登录（旧版把 4011 一律当账号受限）会
 * 误导用户去重新授权，而真实修法是缩短本轮输入。取 110k 留 15% 余量；只在
 * 已确认是 `[U001]` 时才生效，不凭估算长度单独触发。
 */
const TRAE_LIKELY_CONTEXT_LIMIT_TOKENS = 110_000

function traeCharsOf(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + traeCharsOf(item), 0)
  if (value !== null && typeof value === 'object') return Object.values(value as Record<string, unknown>).reduce((sum, item) => sum + traeCharsOf(item), 0)
  return 0
}

/** 粗估一次请求的输入 token（`chars / 4`），只用于判断是否撞上 `[U001]` 的上下文闸门；不是精确 tokenizer。 */
function estimateTraeRequestTokens(messages: unknown, tools: unknown): number {
  return Math.ceil((traeCharsOf(messages) + traeCharsOf(tools)) / 4)
}

function traeContextOverflowError(tokens: number): LlmError {
  return new LlmError(
    `trae: 输入约 ${Math.round(tokens / 1000)}k token，接近或超过该通道实测的上下文上限`
    + '（约 128k，dsh-providers-hub #303 实测）。这不是凭据或权限问题，已按上下文超限上报；'
    + '支持压缩的宿主会自动压缩后重试，若无自动重试，请开新会话或减少一次性的长文本/工具结果。',
    'CONTEXT_WINDOW_EXCEEDED',
    { status: 413 },
  )
}

/**
 * 命中 `access_rejected [U001]` 且估算输入已接近实测上限时，直接抛上下文超限
 * （让宿主压缩重试），不落入下面的 4011 账号级分类——那条分类会把它误判成需要
 * 重新登录，且换号、换通道都不解决「这轮对话本身太长」。未命中 `[U001]` 或长度
 * 明显不够时不介入，交回调用方原有判据。`tokens` 由各调用点按自己手头的形态估算
 * （结构化 messages/tools 用 chars/4，只有序列化文本时用 text.length/4）。
 */
function traeThrowIfContextOverflow(status: number, data: unknown, tokens: number): void {
  if (status !== 403 && status !== 200) return
  if (traeAccessRejectedSubcode(data) !== 'U001') return
  if (tokens >= TRAE_LIKELY_CONTEXT_LIMIT_TOKENS) throw traeContextOverflowError(tokens)
}

function isAgentTaskRequestRefusal(failure: TraeFailure): boolean {
  if (failure.status === 401 || failure.status === 429 || failure.status >= 500) return false
  if (failure.code === undefined) return false
  return !AGENT_TASK_ACCOUNT_CODES.has(failure.code)
}

type TraeAgentTaskOutcome =
  | { kind: 'unavailable' }
  | { kind: 'answered' }
  | { kind: 'refused'; refusal: TraeRefusal }

interface TraeAgentTaskInputs {
  model: string
  messages: readonly Record<string, unknown>[]
  system?: string
  tools?: readonly { name: string; description?: string; parameters?: unknown }[]
  sees: boolean
  effort?: string
  conversationId?: string
}

/** 仅含已投影的错误类别、状态和已知业务码，不持有上游文本。 */
class TraeRefusal extends LlmError {
  constructor(readonly failure: TraeFailure, afterProgress = false) {
    const { kind, code, status } = failure
    const quota = kind === 'hard-plan' || kind === 'quota-exceeded'
    const type = quota ? 'QUOTA_EXCEEDED'
      : afterProgress ? 'TRAE_STREAM_INTERRUPTED'
      : kind === 'soft-rate' ? 'RATE_LIMIT'
      : kind === 'restricted' ? 'PERMISSION_DENIED' : httpErrorCode(status)
    // 设置页没有「原位重新登录」入口：行内「刷新凭据」只是换原票，
    // 「添加账号」每次都新建一行且不按 uid 去重。照「重新登录」去做会留下
    // 同 uid 的两行，两个随机设备号还会互相占用签到配额。所以文案指向
    // 现实中可达的动作：先移除，再重新添加。
    const notice = failure.reloginRequired ? '账号凭据已失效或受限，请移除该账号后用「添加账号」重新授权'
      : kind === 'hard-plan' ? '套餐权益不足或额度受限'
      : kind === 'quota-exceeded' ? '账号积分不足'
      : kind === 'soft-rate' ? '请求频率受限'
      : kind === 'restricted' ? '本次请求被拒绝'
      : code === 4001 ? 'TRAE 未接受本次模型请求，请在官方客户端核对当前账号可用的模型。'
      : 'TRAE 未完成本次请求'
    super(`trae: ${notice}${code === undefined ? '' : ` (code=${code})`}${status >= 400 ? ` (HTTP ${status})` : ''}`, type)
    this.replayAllowed = !afterProgress && shouldRotateTraeAccount(failure)
  }
  readonly replayAllowed: boolean
}

/** 静默 EOF 的唯一适配器内重试信号，不匹配外部错误的 message。 */
class TraeEmptyStream extends LlmError {
  constructor() { super('trae: upstream returned no events (empty response before first model event)', 'TRANSPORT') }
}

/**
 * TRAE 适配器选项。
 */
export interface TraeAdapterOptions {
  credentialRef: CredentialRef
  /**
   * 从凭据存储解析凭据。
   *
   * ⚠️ 入参是**本轮要用的模型 id**，实现**必须**透传给
   * `AccountPool.getAvailableAccount` 的 `modelId`：限流是**按模型**记的
   * （`modelRateLimits[model]`），传空串会让 `getAvailableAccount` 的限流
   * 过滤整体短路（`if (modelId.length === 0) return true`）—— 于是适配器
   * 刚写下的限流标记，下次选号时被完全忽略，**换号形同虚设**
   * （用户报障「没有切换」的两个根因之一）。
   *
   * 与 `LoomyAdapterOptions.resolveCredential` 同款（那里是既有正确实现）。
   */
  resolveCredential: (modelId?: string) => Promise<TraeCredential | undefined>
  /** 静默续期凭据；返回新凭据时适配器直接复用，不重新选号。 */
  refresh: (accountId?: string, reason?: 'auth', expectedGeneration?: number) => Promise<unknown>
  /** 显式绑定本次请求的账号/ref/代次；提供时优先于通用 refresh。 */
  refreshAccount?: (
    accountId: string,
    credentialRef: string,
    expectedGeneration?: number,
    reason?: 'auth',
  ) => Promise<unknown>
  /** 动态拉取远端模型列表；失败时回退到 `product.fallbackModels`。 */
  fetchRemoteModels?: (force?: boolean) => Promise<TraeRemoteModel[]>
  catalogFile?: string
  fetchImpl?: typeof fetch
  /** 多账号池（用于限流时切换账号）。 */
  accountPool?: AccountPool
  /**
   * 低余额换号判据（宿主注入，只读已采集快照）：出错时该账号已知余额 < 50
   * 即立即冷却换号，不等「连续 5 次未识别失败」的兜底阈值（经 withQueueAccountRotation）。
   */
  lowBalanceAccount?: (provider: string, accountId: string) => boolean
  /**
   * 读取图片附件的原始字节（内联为 `data:` URL 用）。
   *
   * 由调用方桥接 `ctx.attachments.readImage(ref)`。未提供时收到图片会报
   * `UNSUPPORTED_CONTENT`（而不是静默丢弃）—— 见 `stream()` 的图片分支。
   */
  readImage?: (attachment: unknown) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /** 产品配置；默认 {@link TRAE}。 */
  product?: TraeProduct
  /**
   * 「上下文扩展」（Max 模式）的实时开关，来自设置页；缺省时沿用产品级
   * `maxMode`（`DSH_TRAE_MAX_MODE`）。两者都为开时才对远端标了 `max_mode` 的模型生效。
   */
  isMaxModeEnabled?: () => boolean
  /** 用户显式启用的 TRAE 网关头（dsh-providers-hub 实现）；开启后自动生成 X-Helios / X-Medusa。 */
  gatewaySignature?: () => TraeGatewaySignature
}

/** 将消息内容载荷展平为纯文本字符串。 */
function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: string; text: unknown } =>
      typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text')
    .map((block) => String(block.text))
    .join('')
}

const TOOL_RESULT_IMAGE_TEXT = 'Attached image(s) from tool result:'

/**
 * 把 harness 内容块转成 OpenAI 多模态 parts（含图片）。
 *
 * 图片必须转成 `{type:'image_url', image_url:{url}}` —— **实测（2026-09-21）
 * 这是 SOLO 上游唯一接受的形态**：`transformToSOLOBody` 对数组 content 原样
 * 透传，而这种 parts 形状直发即可被模型读到（纯红图答「红色」、纯蓝图答
 * 「蓝色」，不带图则答「无法确定」）。故无需任何额外的协议转换。
 *
 * 返回 `undefined` 表示「无图」；只要出现过图片块就一定返回数组（即便字节
 * 解析失败也留 `[image unavailable]` 占位符），以免图片被静默吞掉。
 *
 * 与 `collectImages` **对称地递归**处理 `tool-result` 内层：收集侧是任意深度，
 * 序列化侧若只走一层，深层图片会被收进 refs 却在序列化时静默丢弃。
 */
function userContentParts(
  content: readonly unknown[],
  imageUrls: ReadonlyMap<string, string>,
): Array<Record<string, unknown>> | undefined {
  const parts: Array<Record<string, unknown>> = []
  let hasImage = false
  for (const raw of content) {
    if (typeof raw !== 'object' || raw === null) continue
    const block = raw as {
      type?: unknown
      text?: unknown
      attachment?: { attachmentId?: unknown }
      content?: unknown
    }
    if (block.type === 'text') {
      const text = String(block.text ?? '')
      if (text.length > 0) parts.push({ type: 'text', text })
      continue
    }
    if (block.type === 'image') {
      hasImage = true
      const url = block.attachment?.attachmentId === undefined
        ? undefined
        : imageUrls.get(String(block.attachment.attachmentId))
      // 解析不到字节时留占位文本，而不是静默吞掉整张图。
      parts.push(url === undefined
        ? { type: 'text', text: '[image unavailable]' }
        : { type: 'image_url', image_url: { url } })
      continue
    }
    if (block.type === 'tool-result' && Array.isArray(block.content)) {
      const inner = userContentParts(block.content, imageUrls)
      if (inner !== undefined) {
        hasImage = true
        parts.push(...inner)
      } else {
        // 内层无图：保留其文本，避免内容丢失。
        const text = contentToText(block.content)
        if (text.length > 0) parts.push({ type: 'text', text })
      }
    }
  }
  return hasImage && parts.length > 0 ? parts : undefined
}

/** 收集消息中的图片附件引用（含工具结果内嵌图片），按 attachmentId 去重。 */
function collectImages(content: readonly unknown[], refs: Map<string, unknown>): void {
  for (const raw of content) {
    if (typeof raw !== 'object' || raw === null) continue
    const block = raw as { type?: unknown; attachment?: { attachmentId?: unknown }; content?: unknown }
    if (block.type === 'image' && typeof block.attachment?.attachmentId === 'string') {
      refs.set(block.attachment.attachmentId, block.attachment)
      continue
    }
    if (block.type === 'tool-result' && Array.isArray(block.content)) collectImages(block.content, refs)
  }
}

/** 工具结果图片与用户贴图是两项独立能力；关闭前者时只替换工具结果内的图片块。 */
function withoutToolResultImages(messages: readonly { role: string; content: unknown }[]): Array<{ role: string; content: unknown }> {
  const strip = (content: readonly unknown[]): unknown[] => content.map((raw) => {
    if (typeof raw !== 'object' || raw === null) return raw
    const block = raw as { type?: unknown; content?: unknown }
    if (block.type === 'image') return { type: 'text', text: '[image unavailable]' }
    if (block.type === 'tool-result' && Array.isArray(block.content)) return { ...block, content: strip(block.content) }
    return raw
  })
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message
    return {
      ...message,
      content: message.role === 'tool' ? strip(message.content) : message.content.map((raw) => {
        if (typeof raw !== 'object' || raw === null) return raw
        const block = raw as { type?: unknown; content?: unknown }
        return block.type === 'tool-result' && Array.isArray(block.content)
          ? { ...block, content: strip(block.content) }
          : raw
      }),
    }
  })
}

/**
 * 将 harness 的 **DSH 原生消息块**序列化为 OpenAI 传输格式。
 *
 * ## ⚠️ 为什么必须有这一步（真实缺陷）
 *
 * DSH 交给适配器的 `GenerateOptions.messages` 用的是**原生块结构**：
 * `content: [{type:'tool-call',...}]`、`[{type:'tool-result',...}]`、
 * `[{type:'reasoning',...}]`。它**不是** OpenAI 的 wire 格式。
 *
 * 早期实现把 `options.messages` **原样**塞进 `transformToSOLOBody`，而后者只做
 * 「字符串 content → `[{type:'text'}]`」这一类改写，**不认识** DSH 的块类型。
 * 实测证据（把 DSH 原生形状喂给 `transformToSOLOBody`）：
 *
 * ```json
 * { "role": "assistant",
 *   "content": [ { "type": "reasoning", "text": "…" },
 *                { "type": "tool-call", "id": "call_1", "name": "read", "…" } ] }
 * ```
 *
 * 后果是**每一轮多步对话都坏掉**，且症状极隐蔽：
 *
 * 1. **工具调用对模型不可见**：`tool-call` 块不是 SOLO 认识的字段，
 *    上游只当它是未知 content 片段 —— 模型看不到自己刚才调用过什么；
 * 2. **工具结果丢失**：`tool-result` 块同样不被识别，模型**永远看不到
 *    工具返回值**，于是反复请求同一个工具，或凭空编造结果；
 * 3. `reasoning` 块被当作正文喂回，污染上下文。
 *
 * 序列化后的形状与 Go 端（`payload.go:PrepareBody`）的输入**完全一致**：
 * assistant 带 `tool_calls`（`function` 形态），工具结果展开为独立
 * `{role:'tool', tool_call_id}` 消息。随后 `transformToSOLOBody` 再按 SOLO
 * 规则把 `function` → `function_call`（与 Go 端同一条流水线）。
 *
 * ## 图片（`imageUrls`）
 *
 * `imageUrls` 为 `undefined` 表示整个请求没有图片；非 undefined（**含空 Map**）
 * 时把带图的 user 消息升级为多模态 parts（`{type:'image_url',...}`）。
 * 空 Map **不能**降级为 undefined —— 那会让「图片存在但字节读取失败」的
 * `[image unavailable]` 占位符也被跳过，图片静默消失。
 */
function serializeTraeMessages(
  messages: readonly { role: string; content: unknown }[],
  imageUrls?: ReadonlyMap<string, string>,
): Array<Record<string, unknown>> {
  const wire: Array<Record<string, unknown>> = []
  // ⚠️ 先归一化 DSH 0.1.7 的消息形状（见 `message-shape.ts`）：0.1.7 把工具结果
  // 改为一等 `role:'tool'` 消息，不再有 `tool-result` 块。若不归一化，下面的
  // `type === 'tool-result'` 判据恒不命中 → 工具结果被当成普通 user 消息下发、
  // `tool_call_id` 关联丢失，且 `resolveToolPairing` 会剔除全部 tool_calls。
  const normalized = normalizeHarnessMessages(messages)
  // 剔除无法配对的工具调用/结果：SOLO 上游同样要求 tool_calls 与 tool 结果
  // 严格配对，孤儿条目会让整条会话被拒（与三个兄弟适配器同款防线）。
  const { keepCallIds, keepResultIds } = resolveToolPairing(normalized)

  // 工具结果内嵌图片（`read_image` 等）不能并入 `role:'tool'` 消息：该角色的
  // content 只能是字符串，且必须紧跟其 assistant tool_call，中间插消息会 400。

  let pendingToolImages: Array<Record<string, unknown>> = []
  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return
    wire.push({
      role: 'user',
      content: [{ type: 'text', text: TOOL_RESULT_IMAGE_TEXT }, ...pendingToolImages],
    })
    pendingToolImages = []
  }

  for (const message of normalized) {
    if (message.role === 'assistant') {
      // 存量自愈：清洗历史里已持久化的行首 `course` / `课` 泄漏
      // （见 `stripCourseLeakFromHistoryContent`）。只清 assistant ——
      // 判据只对模型自己的输出成立，清洗用户输入等于篡改用户的话。
      const content = stripCourseLeakFromHistoryContent(
        message.role,
        Array.isArray(message.content) ? message.content : [],
      )
      const toolCalls = content
        .filter((block): block is { type: string; id: unknown; name: unknown; arguments: unknown } =>
          typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool-call')
        .filter(block => keepCallIds.has(String(block.id)))
        .map((block) => ({
          id: String(block.id),
          type: 'function' as const,
          function: {
            name: String(block.name),
            arguments: normalizeToolArguments(String(block.arguments)),
          },
        }))
      const text = contentToText(content)
      if (text.trim().length === 0 && toolCalls.length === 0) continue
      // 正文为空且有工具调用时 content 必须为 null（对齐 Go 端：纯 tool_calls
      // 的 assistant 不回写空 content）。
      flushToolImages()
      wire.push({
        role: 'assistant',
        content: text.length === 0 && toolCalls.length > 0 ? null : text,
        ...toolCalls.length > 0 ? { tool_calls: toolCalls } : {},
      })
      continue
    }
    if (message.role === 'system') {
      flushToolImages()
      wire.push({ role: 'system', content: contentToText(message.content) })
      continue
    }
    // user 角色：工具结果搭载在 harness 用户消息中，展开为独立的 role:'tool' 消息。
    const content = Array.isArray(message.content) ? message.content : []
    const toolResults = content.filter(
      (block): block is { type: string; toolCallId: unknown; content: unknown } =>
        typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool-result',
    )
    const text = contentToText(message.content)
    // 图片：仅当本请求带图（imageUrls 非 undefined）时升级为多模态 parts。
    //
    // ⚠️ **只收本消息自己的图片**（`outerContent` 先剔掉工具结果块）：工具结果内嵌的
    // 图片由下面 `pendingToolImages` 挂到 `role:'tool'` **之后**；在这里一并收进来会把
    // 它们排到 tool 消息**之前**（成因见下 `deferred` 的注释与 4027 回归用例）。
    const outerContent = content.filter(
      (block) => !(typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool-result'),
    )
    const parts = imageUrls === undefined ? undefined : userContentParts(outerContent, imageUrls)
    // ⚠️⚠️ **带工具结果时这条 user 消息必须延后到 `role:'tool'` 之后**：上游要求
    // tool 消息是「紧跟其 assistant `tool_calls` 的应答」，两者之间插任何消息
    // （哪怕只是本消息的正文或图片）都会被拒。
    //
    // **真实缺陷**（2026-10-04 用户报障）：`read_image`（工具结果内嵌图片）之后，
    // 整条会话在 trae 下**永久无法对话** —— 上游恒定回
    // `code=4027 Messages with role 'tool' must be a response to a preceding message
    // with 'tool_calls'`；坏报文已落进会话历史，每次请求原样重放，5 次重试与
    // 「继续」全部无效，只有换 provider 才能恢复。
    const deferred = toolResults.length > 0
    if (!deferred) {
      // 无工具结果：维持原语义立即发出（有图发多模态 parts，否则发纯文本）。
      if (parts !== undefined) {
        // 有图：正文与图片合并为一条多模态 user 消息（parts 里已含文本块）。
        flushToolImages()
        wire.push({ role: 'user', content: parts })
      } else if (text.trim().length > 0) {
        flushToolImages()
        wire.push({ role: 'user', content: text })
      }
    }
    for (const result of toolResults) {
      // 丢弃孤儿工具结果：没有对应 tool_call 同样会被上游拒绝。
      if (!keepResultIds.has(String(result.toolCallId))) continue
      const innerParts = imageUrls === undefined
        ? undefined
        : (Array.isArray(result.content) ? userContentParts(result.content, imageUrls) : undefined)
      if (innerParts !== undefined) {
        // 工具结果内嵌图片：该消息的 content 只能是字符串，图片挂到后续独立
        // user 消息里（不能就地展开，否则违反 role:'tool' 的协议约束）。
        pendingToolImages.push(...innerParts.filter((part) => part.type === 'image_url'))
      }
      wire.push({
        role: 'tool',
        tool_call_id: String(result.toolCallId),
        content: contentToText(result.content) || (innerParts !== undefined ? TOOL_RESULT_IMAGE_TEXT : '(no output)'),
      })
    }
    // 延后的正文/图片：排在 `role:'tool'` 之后（成因见上方 `deferred` 的注释）。
    if (deferred && (parts !== undefined || text.length > 0)) {
      flushToolImages()
      wire.push({ role: 'user', content: parts ?? text })
    }
  }
  flushToolImages()
  return wire
}

/** HTTP 状态码映射。 */
function httpErrorCode(status: number): string {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400) return 'INVALID_REQUEST'
  if (status >= 500) return 'SERVER'
  return status >= 400 ? `HTTP_${status}` : 'SERVER'
}

/** 传输失败仅显示本地文案，不把上游原文、嵌套 cause 或请求参数带进日志。 */
function transportFailure(afterProgress = false): LlmError {
  return new LlmError('trae: 模型连接中断', afterProgress ? 'TRAE_STREAM_INTERRUPTED' : 'TRANSPORT')
}

/** 排队只需要延迟和状态；上游任意 queueType/modelKey 不进入异常或日志。 */
function safeQueuedFailure(error: ModelQueuedError): ModelQueuedError {
  return new ModelQueuedError('模型排队中', { queueInfo: { isQueued: true }, retryAfterMs: error.retryAfterMs })
}

/** done 与完整工具参数都必须是 JSON 对象，不接受 null / 数组 / 截断。 */
function isCompleteJsonObject(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return false
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
  } catch {
    return false
  }
}


/**
 * 组装模型选择器里展示的名字：`模型名 · 倍率`。
 *
 * ## 为什么倍率必须拼进 `name`
 *
 * composer 的模型切换菜单**只渲染 `name`**（`dsh-client-ui-model-selection` 的
 * ModelSelect 里只有 `title: model.name` 与 `children: model.name`），
 * `description` **完全不读**。用户报障「消耗倍率没有显示在切换模型列表的后面」
 * 正是因为早期版本放进了 `description`。
 *
 * 安全性：`name` **纯属展示** —— DSH 的选择与持久化只用 `id`，故附加价格不会
 * 污染会话历史。`resolveModel` 的 `name` **不带**倍率（价格只属于选择列表语境，
 * 与 Qoder 的处理一致）。
 *
 * 形态：
 * - 常态 `Qwen3.8-Flash · x0.08`
 * - 活动期 `Doubao-Seed-2.1-Pro · x0.80→x0.08`（箭头比「（促销 …）」短，适合窄菜单）
 * - 无倍率信息时只显示模型名（**不编造** `x1`）
 */
export function traeDisplayName(model: TraeRemoteModel): string {
  // ⚠️ 不带倍率：选择器用核心原生 badge 显示倍率，名字里重复即冗余
  //（用户截图报障「完全冗余」）。上游 name 自带「· x…」时一并剥掉。
  const raw = typeof model.name === 'string' && model.name.trim() ? model.name.trim() : model.id
  return raw.replace(/\s*·\s*(?:x[\d.]+(?:→x[\d.]+)?|免费).*$/u, '').trim() || model.id
}

/**
 * TRAE 模型适配器。
 */
export class TraeAdapter extends LlmAdapter {
  private readonly product: TraeProduct
  private readonly fetchImpl: typeof fetch
  /** 动态模型缓存。 */
  private remoteModels: TraeRemoteModel[] | undefined
  /**
   * 目录加载闸门：并发去重 + 失败/空结果冷却。
   * 依据见 `src/remote-catalog-gate.ts`（首屏「加载模型巨长」的实测归因）。
   */
  private readonly catalogGate = new RemoteCatalogGate()
  private catalogSource: 'remote' | 'cached' | 'fallback' = 'fallback'
  /** 远端模型元数据索引。 */
  private remoteMeta: ReadonlyMap<string, TraeRemoteModel> = new Map()
  /** 产品级兜底模型索引。 */
  private readonly fallbackIndex: ReadonlyMap<string, TraeFallbackModel>
  /** 账号级：`llm_utils_chat` 4011 后优先走 Agent 任务的截止时间（内存）。 */
  private readonly agentTaskPreferredUntil = new Map<string, number>()

  constructor(private readonly options: TraeAdapterOptions) {
    super()
    this.product = options.product ?? TRAE
    this.fetchImpl = options.fetchImpl ?? fetch
    const cached = readCatalogCache(options.catalogFile) as TraeRemoteModel[] | undefined
    if (cached) {
      this.remoteModels = cached
      this.catalogSource = 'cached'
      this.remoteMeta = new Map(cached.map(model => [model.id, model]))
    }
    this.fallbackIndex = new Map(
      (this.product.fallbackModels ?? []).map((model) => [model.id, model]),
    )
  }

  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    return { id, name: this.product.displayName }
  }

  /** 懒加载远端模型目录（仅拉取一次）。 */
  private async ensureRemoteModels(): Promise<void> {
    const fetchRemote = this.options.fetchRemoteModels
    if (this.remoteModels !== undefined || fetchRemote === undefined) return
    // 闸门：并发去重 + 失败/空结果冷却（依据见 src/remote-catalog-gate.ts）。
    // Trae 的目录超时上限 30s（src/trae.ts:68），失败不冷却会被 buildModelCatalog
    // 放大成「每模型一次」。
    await this.catalogGate.run(async () => {
      const models = await fetchRemote()
      if (models.length === 0) return false
      this.remoteModels = models
      this.remoteMeta = new Map(models.map((model) => [model.id, model]))
      this.catalogSource = 'remote'
      await saveCatalogCache(this.options.catalogFile, models).catch(() => {})
      return true
    })
  }

  /** Refresh without clearing the last successful catalog. */
  async refreshRemoteModels() {
    const fetchRemote = this.options.fetchRemoteModels
    if (fetchRemote && await providerCatalogVisible(this.options.accountPool, this.product.id)) {
      let updated = false
      await this.catalogGate.run(async () => {
        const models = await fetchRemote(true)
        if (!models.length) return false
        this.remoteModels = models
        this.remoteMeta = new Map(models.map(model => [model.id, model]))
        this.catalogSource = 'remote'
        updated = true
        await saveCatalogCache(this.options.catalogFile, models).catch(() => {})
        return true
      }, { force: true })
      if (!updated && this.remoteModels) this.catalogSource = 'cached'
    }
    return { count: this.remoteModels?.length ?? this.product.fallbackModels.length, source: this.catalogSource }
  }

  /**
   * 模型接受的输入模态 —— **逐模型**判定，不是按 provider 一刀切。
   *
   * 判据是远端 `display_config.multimodal`（见
   * {@link TraeRemoteModel.multimodal} 的实测记录）：
   *
   * - `true` → `['text', 'image']`
   * - `false` / **未声明** → `['text']`（保守：兜底表没有该字段，
   *   且「远端没说」不等于「远端支持」）
   *
   * ⚠️ **这里返回的 `image` 是 DSH 的准入闸门**：不声明 `image` 时，图片会在
   * **附件入库阶段**就被拒（`session/attachment-invalid`），用户看到
   * 「当前模型不支持图片」——而图根本没发到上游。因此漏报 `image` 不只是
   * 「少个功能」，而是「连降级成文本占位符的机会都没有」。
   *
   * **历史缺陷**（Issue #IKHDKC）：早期这里恒返回 `['text']`（参数名甚至是
   * `_model`，即刻意忽略模型），理由是「SOLO 通道未见图片能力」—— 实测证伪：
   * 远端一直在目录里声明该能力，且直发图片后模型真的看得见。
   */
  private inputModalitiesFor(model: string): readonly ('text' | 'image')[] {
    const override = this.options.accountPool?.modelParamsFor?.(this.product.id, model)?.supportsImage
    const declared = this.remoteMeta.get(model)?.multimodal ?? this.fallbackIndex.get(model)?.multimodal
    return (override ?? declared) === true ? ['text', 'image'] : ['text']
  }

  private currentRate(model: string) {
    const remote = this.remoteMeta.get(model)
    const base = remote?.originalCreditsRate
    const hasDiscount = base !== undefined
    const canUseDiscount = this.catalogSource === 'remote'
      && (remote?.discountEndsAtSec === undefined || remote.discountEndsAtSec > Date.now() / 1000)
    const rate = hasDiscount && !canUseDiscount ? base : remote?.creditsRate
    return { rate, base, canUseDiscount }
  }

  isFreeInference(model: string): boolean {
    return this.currentRate(model).rate === 0
  }

  private rateBadgeFor(model: string) {
    const { rate, base, canUseDiscount } = this.currentRate(model)
    if (rate === undefined) {
      return modelRateBadge(TRAE_REFERENCE_RATES[model], { reference: true })
    }
    return modelRateBadge(rate, {
      status: canUseDiscount && base !== undefined && base > rate ? 'discount' : 'normal',
      baseMultiplier: base,
    })
  }

  /**
   * 该模型所属的聊天通道（`function`）。
   *
   * ⚠️ **模型只在列出它的通道里可调用**：发错通道上游会回流内
   * `code=4001 param is invalid`（实测 `glm-5.1` 在 `solo_work_lite` 报错、
   * 在 `solo_agent_remote` 正常；`glm-5-turbo` 恰好相反）。
   * 远端目录里每条模型都带自己的 `function`；查不到时回退默认通道。
   *
   * ⚠️ **这里拿到的一定是白名单内的通道**（Issue IKJOZ7）：非白名单通道的条目
   * 已在 `parseTraeBatchModelList` 里被整组剔除，故 `remoteMeta` 里不可能存在
   * 「通道不可调用」的模型。兜底路径（远端目录不可用 → 兜底表）优先用兜底条目
   * 自带的 `channel`（2026-12-16 重采后七通道均已落表）；旧兜底条目或未知 id
   * 没有该字段时才回退 `product.function`（`solo_work_lite`，已在白名单内）。
   *
   * ⚠️ 若在此处**再加**一层白名单校验，会让「用户用 `DSH_TRAE_CHANNELS` 自定义
   * 白名单 + 模型来自兜底表」的组合出现两条判据不一致；故准入只在解析器一处
   * 执行（单一真相源）。
   */
  private channelFor(model: string): string {
    const channel = this.remoteMeta.get(model)?.function
      ?? this.fallbackIndex.get(model)?.channel
    return channel !== undefined && channel.length > 0 ? channel : this.product.function
  }

  /**
   * 模型的上下文窗口：远端优先，兜底表次之。
   *
   * ⚠️ 开启 Max 模式时改用 `context_window_tokens.max`（1M）。两者**不能混用**：
   * 未开 Max 却声明 1M 会让 DSH 把超长上下文直接发出去，而上游按 200K 校验后
   * 拒绝（输入被截断或 4xx）。
   */
  private contextWindowFor(model: string): number | undefined {
    return this.maxModeContextFor(model) ?? this.regularContextFor(model)
  }

  private regularContextFor(model: string): number | undefined {
    return this.remoteMeta.get(model)?.contextWindow ?? this.fallbackIndex.get(model)?.contextWindow
  }

  /**
   * 本次实际是否走 Max 档：单模型开关优先，缺省跟随全局开关。
   *
   * 旧版用「上下文选常规档」表达关闭，这里继续兼容：保存的上下文恰为常规窗口时
   * 视同关闭（单模型开关显式为 true 时除外）。
   */
  private maxModeContextFor(model: string): number | undefined {
    const cap = this.maxModeSupportFor(model)
    if (cap === undefined) return undefined
    const params = this.options.accountPool?.modelParamsFor?.(this.product.id, model)
    const perModel = (params as { maxMode?: unknown } | undefined)?.maxMode
    if (perModel === false) return undefined
    if (perModel === true) return cap
    if (this.options.isMaxModeEnabled?.() === false) return undefined
    const regular = this.regularContextFor(model)
    return regular !== undefined && params?.contextWindow === regular ? undefined : cap
  }

  /**
   * 该模型本次是否启用 **Max 模式**（1M 上下文）。
   *
   * 三个条件缺一不可（对齐 `Trae2api-cn/trae_remote_client.py:249-277`）：
   * 1. 产品级开关（`DSH_TRAE_MAX_MODE`）未关 —— **默认开启**，用户要求
   *    「上下文用最大的那一档」；显式设 `0` / `false` 才关回 200K；
   * 2. 远端 `display_config.max_mode === true` —— **绝不**给未标记的模型硬套
   *    Max 参数，上游会拒绝（`_max_mode_requested` 的注释明写
   *    "Never fabricate max limits for a model the account config does not mark"）；
   * 3. 若配置了白名单，模型须在其中。
   */
  private maxModeSupportFor(model: string): number | undefined {
    if (this.product.maxMode !== true) return undefined
    const meta = this.remoteMeta.get(model)
    const curated = this.fallbackIndex.get(model)
    // ⚠️ 在线/缓存目录里出现过该模型（meta 存在）时，Max 只认真实远端元数据：
    // 即使 meta 因缺 max 窗口而判 false，也**绝不**回退策展表，避免给远端未标记
    // Max 的模型伪造 strategy=max。只有 meta 完全缺席（纯兜底，或已下架的固定
    // 旧会话模型）才使用策展的 maxMode / maxContextWindow。
    const marker = meta ? meta.maxMode === true : curated?.maxMode === true
    const max = meta ? meta.maxContextWindow : curated?.maxContextWindow
    const regular = meta?.contextWindow ?? curated?.contextWindow
    if (marker !== true || typeof max !== 'number' || !Number.isSafeInteger(max)
      || max <= 1 || (regular !== undefined && max <= regular)) return undefined
    const whitelist = this.product.maxModeModels
    if (whitelist?.length && !whitelist.includes('*') && !whitelist.includes(model)) return undefined
    return max
  }

  /**
   * 模型可选的推理强度档位（`reasoning_effort_config`）。
   *
   * TRAE 的 `options` 是**单值字符串**（既是产品侧档位名、也是 wire 值），
   * 与 LobsterAI 的 `level` / `openclawLevel` 双字段形态不同，故不需要映射表
   * 之外的转换（命名仅用于展示）。
   *
   * 不声明 `reasoning` 的两种情形：
   * - 远端没有该配置 → UI 显示「当前模型未提供推理等级」（而不是给个发了没用的档位）
   * - `support_thinking === false` → 远端明确说不支持思考
   *
   * `defaultEffort` 必须落在 `efforts` 内（DSH 会拿它直接发请求），远端数据
   * 不一致时退化为不声明默认值。
   */
  private reasoningFor(model: string): LlmResolvedModelInfo['reasoning'] {
    const config = this.remoteMeta.get(model)?.reasoningConfig ?? this.fallbackIndex.get(model)?.reasoningConfig
    if (config === undefined) return undefined
    if (config.supportThinking === false) return undefined
    const available = uniqueCanonicalEfforts(config.options)
    if (available.length === 0) return undefined
    // id 必须是 DSH 规范档位名（light→low、extra_high→xhigh）：宿主聚合时会丢弃
    // 不认识的 id，直接用私有名会让选择器只剩 high 一个档。wire 值在出站时翻译回去。
    const efforts = available.map(({ id, wire }) => ({
      id: ReasoningEffortId(id),
      name: TRAE_EFFORT_NAMES[wire] ?? id,
    }))
    // ⚠️ 默认档**优先采信上游 `default_level`**（见 {@link defaultTraeEffort}）。
    // 早期实现一律取最强档（用户当时要求「所有模型默认用 max」），代价是思考
    // token 与正文共享 `completion_tokens`、正文更早撞上限。改为采信上游后：
    // 实测 6 个模型里 4 个上游给的就是次高档 `high`，而 `glm-5.3` / `kimi-k3`
    // 上游自己选的是 `extra_high` —— 机械取「次高档」会把后两者无谓降档，
    // 故以**上游的判断**为准，而不是自己定一条规则。
    // 但**默认档不得落在关闭/低档**：上游给 `light` 时会被提到该模型支持的
    // 中/高档（`defaultModelEffort` 的统一策略，与 Loomy / Raccoon / API Key
    // 渠道同一套）；上游给 `high` / `extra_high` 时原样保留。
    const fallback = strongestTraeEffort(config.options)
    const declared = defaultTraeEffort(config, fallback)
    const chosen = defaultModelEffort(available.map(effort => effort.id), declared === undefined ? undefined : canonicalEffortId(declared))
    return {
      efforts,
      ...chosen !== undefined ? { defaultEffort: ReasoningEffortId(chosen) } : {},
    }
  }

  /**
   * 模型的输出上限：远端优先 → 兜底表 → 产品级兜底值。
   *
   * ⚠️ 实测远端主流模型声明的是 **32000**，而兜底表旧值写的 128000 会让
   * DSH 索要一个上游不接受的值。远端可用时一律以远端为准。
   */
  private maxOutputTokensFor(model: string): number | undefined {
    const meta = this.remoteMeta.get(model)
    const curated = this.fallbackIndex.get(model)
    // Max 模式下 `model_detail_list` 的 `__max` 那条声明的输出上限才是准的
    // （实测 `custom_model_1M__max` 384000 vs `__dev` 64000）。
    if (this.maxModeContextFor(model) !== undefined) {
      const maxOut = meta?.maxModeOutputTokens ?? (meta ? undefined : curated?.maxModeOutputTokens)
      if (maxOut !== undefined) return maxOut
    }
    // 在线/缓存见过该模型（meta 存在）时常规输出只信 meta：meta 缺字段就落产品
    // 级默认，**不借兜底表**（兜底值可能已随上游调整而过时）；纯离线（meta 缺席）
    // 才用兜底条目的常规输出上限。
    const regular = (meta ?? curated)?.maxOutputTokens ?? this.product.fallbackMaxOutputTokens
    // regular 通道的实际出站仍受 64K 安全上限约束；目录与宿主预算必须引用同一值。
    return clampTraeMaxTokens(regular)
  }

  /**
   * 该模型的**默认输出预算**：声明的输出是上游允许的最大值，默认值按本次生效的
   * 上下文级别取合理档（不超过窗口 1/4，≥250K 档只在 1M 级出现）。
   */
  private defaultOutputTokensFor(model: string): number | undefined {
    const maxOutput = this.maxOutputTokensFor(model)
    if (maxOutput === undefined) return undefined
    return defaultModelOutputTokens(maxOutput, this.contextWindowFor(model))
  }

  /**
   * 静态兜底模型目录。
   *
   * 始终过滤 `isHidden === true` 的条目（这些是上游内部/隐藏模型，不应出现在
   * 对话模型目录中）。与远端路径的过滤逻辑一致（`parseTraeBatchModelList` 中也
   * 硬性过滤 `isHidden === true`）。
   */
  private staticFallbackModels(): readonly { id: string; name: string }[] {
    return this.product.fallbackModels
      .filter((model) => model.isHidden !== true)
      .map((model) => ({ id: model.id, name: model.name }))
  }

  /**
   * 完整模型目录（**不应用用户黑名单**）。
   *
   * ## 为什么需要它
   *
   * `listModels` 会按用户黑名单过滤（Channel Pack「显示列表」开关），于是**被关闭的
   * 模型不在其返回值里**。而设置页必须把关闭的模型也渲染出来（否则用户无法重新
   * 打开），RPC 层只能凭黑名单的 key（裸 id）补回 —— 那条路径拿不到展示名，
   * 只能回退成裸 id，**倍率与模型显示名随之丢失**（用户报障：「关闭的就没有显示
   * 倍率，关闭的应该也显示倍率」）。
   *
   * 故这里提供「不过滤黑名单」的目录，由 `model.list` 端点使用：它据此拿到
   * 每个 id 的**真实展示名（含倍率）**，再自行回填 `disabled` 状态。
   * 对话框模型选择器读的仍是 `listModels`（已过滤），可见性行为不变。
   */
  /**
   * 当前目录是否来自**远端真拉**（而不是离线兜底表）。
   *
   * 调用方：`model.list` 用它决定能否按目录剪掉历史遗留的模型黑名单条目 ——
   * 只有远端目录才是「上游全量」的证据，兜底表只是精选子集。
   */
  catalogStatus() {
    return { source: this.catalogSource }
  }

  isRemoteCatalog(): boolean {
    return this.remoteModels !== undefined && this.catalogSource === 'remote'
  }

  listAllModels() {
    // 过滤逻辑与 `listModels` 的第一、二层一致（usage / config_switch /
    // is_invisible_to_user / TRAE_INTERNAL_MODEL_IDS 已在解析器里剔除；这里再挡
    // isHidden 与 is_custom_model），**唯一区别是不套用户黑名单**。
    // 内部 id 在这里同样复查：测试可以绕过解析器直接喂 `TraeRemoteModel[]`。
    const source = this.remoteModels === undefined
      ? this.staticFallbackModels()
      : this.remoteModels.filter((model) => isTraeModelCallable(model)
        && model.isHidden !== true && !TRAE_INTERNAL_MODEL_IDS.has(model.id))
    // 「同族旧版」标记来自兜底表（`kimi-k3` / `minimax-m3` 在同目录有更新一代），
    // 远端目录同样适用：它描述的是同一份目录里的世代关系，不是本地偏好。
    return source.map((model) => {
      const curated = this.fallbackIndex.get(model.id)
      const reasoning = this.reasoningFor(model.id)
      const maxOutput = this.maxOutputTokensFor(model.id)
      const defaultOutput = this.defaultOutputTokensFor(model.id)
      const supportContext = this.maxModeSupportFor(model.id)
      const maxContext = this.maxModeContextFor(model.id)
      const regularContext = this.regularContextFor(model.id)
      // 上下文只列本次实际生效的那一档：Max 与常规由开关决定，不再借上下文档位切换。
      const effectiveContext = maxContext ?? regularContext
      const contextOptions = effectiveContext === undefined ? [] : [effectiveContext]
      const supportsImage = this.remoteMeta.get(model.id)?.multimodal ?? curated?.multimodal
      return {
        id: model.id,
        name: readableModelName(model.id, traeDisplayName(model)),
        // 功能通道（`solo_agent` / `chat_v3` / `builder_v3` / …）：同一模型名在
        // 不同通道是不同部署，推荐算法的自动换代必须按通道隔离（见 model-catalog.js
        // 的 `scope`）。一律透传解析后的通道（含回退的 product.function），
        // 避免省略后被当成「无通道通配」而被别的通道顶掉。
        channel: this.channelFor(model.id),
        contextWindow: effectiveContext,
        ...(contextOptions.length ? { contextOptions } : {}),
        ...(supportContext !== undefined ? {
          maxModeCapable: true,
          maxModeContextWindow: supportContext,
          ...(regularContext !== undefined ? { regularContextWindow: regularContext } : {}),
        } : {}),
        ...(maxOutput !== undefined ? {
          maxTokens: maxOutput,
          ...(defaultOutput !== undefined ? { defaultMaxTokens: defaultOutput } : {}),
        } : {}),
        ...(supportsImage !== undefined ? { supportsImage } : {}),
        rateBadge: this.rateBadgeFor(model.id),
        ...(reasoning?.efforts?.length ? {
          efforts: reasoning.efforts.map(effort => effort.id),
        } : {}),
        ...(reasoning?.defaultEffort !== undefined ? { defaultEffort: reasoning.defaultEffort } : {}),
        // 订阅限定来自策展表的官方会员门槛声明 + 付费专用 id 集合（远端目录不下发该标志；
        // glm-5.4 等不在兜底表里的远端条目只能靠集合标注）。
        ...curated?.subscriptionOnly === true || TRAE_SUBSCRIPTION_ONLY_MODELS.has(model.id)
          ? { subscriptionOnly: true } : {},
        ...curated?.stale === true ? { stale: true } : {},
        ...curated?.staleReason === undefined ? {} : { staleReason: curated.staleReason },
      }
    })
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    // ⚠️ 门控放在 `ensureRemoteModels()` **之前**：没有已登录账号时连远端目录都
    // 不必拉（省掉一次无谓的 HTTP 请求）。没有任何已登录账号时返回空数组，让
    // DSH 的 `buildModelCatalog`（它 `.filter(group => group.models.length > 0)`）
    // 把整个 provider 分组隐藏，减少模型选择列表的臃肿（见 providerCatalogVisible）。
    // ⚠️ 这里必须返回 `[]` 而**不能抛错**：抛错会被归入 catalog 的 `failures`，
    // 界面上反而多出一条 provider 报错。
    if (!await providerCatalogVisible(this.options.accountPool, this.product.id)) return []
    await this.ensureRemoteModels()
    // 过滤逻辑分两层：
    //
    // 第一层（解析时，`parseTraeBatchModelList`）：硬性过滤 `usage !==
    // chat_completion` / `config_switch === false` / `is_invisible_to_user ===
    // true`。这些条件对 batch 端点（全功能配置表）有意义，避免 summary /
    // custom_model / multimodal 等非对话条目塞满目录。
    //
    // 第二层（运行时，`listAllModels`）：硬性过滤 `isHidden === true`（兜底表
    // 路径没有解析器，在 `staticFallbackModels` 里过滤；远端路径由解析器过滤，
    // 但测试绕过解析器直接喂 `TraeRemoteModel[]`，故此处再补一刀保持一致性）+
    // `is_custom_model === true`（自定义模型，需用户在 IDE 内绑定供应商，本
    // 插件调不通，一律 4001）。
    //
    // ⚠️ `is_invisible_to_user` **不再由 `hideInternalModels` 控制**：新设计
    // 要求目录与官方 Auto Mode 选择器一致，隐藏模型不在目录中展示。
    const source = this.listAllModels()
    // 「同族旧版默认关闭」是**默认值**，不是用户偏好：必须无条件套用，
    // 否则只有用户手动关过东西时才会生效（真实缺陷：kimi-k3 / minimax-m3 仍进选择器）。
    const overrides = this.options.accountPool?.listDisabledModels?.(this.product.id) ?? {}
    const exclusions = modelRecommendationExclusions(this.listAllModels(), this.product.id)
    const listed = source.filter((model) => !isModelDisabled({ id: model.id, stale: this.fallbackIndex.get(model.id)?.stale }, overrides, exclusions))
    return listed.map((model) => {
      // 当前价格倍率徽标（核心原生 `LlmModelInfo.badge`，见 `model-rate-badge.ts`）：
      // 数据源是远端 `features` 里解析出的 `creditsRate`（计费倍率）与
      // `originalCreditsRate`（**仅在活动确实生效时**才有，见 `readActivityDiscount`），
      // 与 `traeDisplayName` 的 `x原价→x折后价` 同源，两者不会互相矛盾。
      // ⚠️ 离线兜底表没有上游倍率 → `undefined` → 不挂徽标（未知不谎报）。
      const badge = this.rateBadgeFor(model.id)
      return {
        provider: this.product.id,
        id: model.id,
        name: readableModelName(model.id, model.name),
        // ⚠️ 逐模型判定（远端 `display_config.multimodal`）—— 早期这里硬编码
        // `['text']`，导致 DSH 在附件准入阶段就拒掉图片（Issue #IKHDKC）。
        inputModalities: this.inputModalitiesFor(model.id),
        ...badge === undefined ? {} : { badge },
      }
    })
  }

  async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    await this.ensureRemoteModels()
    const remoteName = this.remoteMeta.get(model)?.name
    const resolved: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: readableModelName(model, remoteName ?? this.fallbackIndex.get(model)?.name),
      // ⚠️ 与 listModels 同源：必须逐模型判定，否则准入闸门仍会拦下图。
      inputModalities: this.inputModalitiesFor(model),
    }
    const contextWindow = this.contextWindowFor(model)
    if (contextWindow !== undefined) resolved.context = { contextWindow }
    const maxTokens = this.maxOutputTokensFor(model)
    const savedOutput = this.options.accountPool?.modelParamsFor?.(provider, model)?.maxTokens
    if (maxTokens !== undefined) {
      const defaultOutput = this.defaultOutputTokensFor(model) ?? maxTokens
      resolved.defaultMaxTokens = Math.min(savedOutput ?? defaultOutput, maxTokens, contextWindow !== undefined ? contextWindow - 1 : Infinity)
    }
    // 推理强度档位：远端 `reasoning_effort_config` 权威（见 reasoningFor）。
    const reasoning = this.reasoningFor(model)
    if (reasoning !== undefined) resolved.reasoning = reasoning
    return resolved
  }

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
    // 0. 确保远端目录已加载 —— 发送时要用它决定该模型走哪个通道
    //    （`channelFor`）。`prepareCall` 通常已通过 `resolveModel` 触发过，
    //    这里只作兜底（已加载时是空操作）。
    await this.ensureRemoteModels()

    // 1. 获取凭据（过期则先静默续期）
    //
    // ⚠️ **必须传 `options.model`**：这是选号主路径，`resolveCredential` 会把
    // 它透传给 `getAvailableAccount` 的 `modelId` 过滤限流账号。传空串等于
    // 不按模型过滤，限流标记被忽略（用户报障「没有切换」的根因之一）。
    let credential = await this.options.resolveCredential(options.model)
    let lease = accountCredentialContextOf(credential)
    const pool = this.options.accountPool
    // 兼容没有附带租约的旧选号器：仅在初选按凭据识别一次，不能把失效池号当默认号。
    if (!lease && credential && pool && !isDefaultCredentialContext(credential)) {
      const id = await pool.findAccountIdByCredential(this.product.id, credential.access_token)
      lease = id ? pool.credentialLeaseForAccount(id) : undefined
      if (!lease) throw new LlmError('trae: 无法确认当前请求的账号', 'MISSING_CREDENTIAL')
    }
    const assertActive = () => {
      options.signal?.throwIfAborted()
      if (lease && pool) {
        if (!pool.isAccountCredentialLeaseCurrent(lease)) throw new LlmError('trae: 当前请求的账号已移除或凭据引用已变化', 'MISSING_CREDENTIAL')
        if (pool.findAccount?.(lease.accountId)?.enabled === false) throw new LlmError('trae: 当前请求的账号已停用', 'MISSING_CREDENTIAL')
      }
    }
    /** 过期与明确的 401 都只续当前租约；不能因账号重排、删除后同名重建而改用其他凭据。 */
    const renewActive = async (reason?: 'auth') => {
      assertActive()
      let next: unknown
      if (lease) {
        const { accountId, credentialRef, generation } = lease
        if (this.options.refreshAccount) {
          next = await this.options.refreshAccount(accountId, credentialRef, generation, reason)
        } else {
          next = await this.options.refresh(accountId, reason, generation)
          // 旧 refresh 可能不返回新票。只读指定账号的 ref；读前后复核同一代次。
          if (!accountCredentialContextOf(next) && pool) {
            assertActive()
            next = await pool.resolveCredentialForAccount(accountId)
          }
        }
        const bound = accountCredentialContextOf(next)
        if ((this.options.refreshAccount || bound || !pool)
          && (!bound || bound.accountId !== accountId || bound.credentialRef !== credentialRef || bound.generation !== generation)) {
          throw new LlmError('trae: 未能确认同一账号的续期凭据', 'AUTH')
        }
      } else {
        // 已经使用单凭据 ref 的请求不允许在续期时重新绑定刚出现的池号。
        if (pool?.listAccountsByProvider(this.product.id).length) throw new LlmError('trae: 不可用池号代替默认账号续期', 'AUTH')
        next = (await this.options.refresh(undefined, reason)) ?? await this.options.resolveCredential(options.model)
        if (accountCredentialContextOf(next) || (credential?.uid && (next as TraeCredential | undefined)?.uid !== credential.uid)) {
          throw new LlmError('trae: 未能确认同一账号的续期凭据', 'AUTH')
        }
      }
      assertActive()
      const fresh = next as TraeCredential | undefined
      if (typeof fresh?.access_token !== 'string' || !fresh.access_token || isTraeExpired(fresh)) {
        throw new LlmError('trae: credential expired and refresh failed', 'AUTH')
      }
      credential = fresh
    }

    // 2. 记录当前账号（Token 账本按流级上下文回报，不污染其它并发流）。
    if (lease) reportLedgerAccount(this.product.id, lease.accountId)

    // 3. 图片：按**模型**判定是否接受，并把字节读成 data URL
    //
    // ⚠️ **不能无条件拒绝**：实测（2026-09-21）TRAE 上游真的支持图片 ——
    // 远端目录里 `display_config.multimodal` 一直在声明该能力，且直发图片后
    // 模型确实读到了像素（红图答「红色」、蓝图答「蓝色」、无图答「无法确定」）。
    // 早期这里无条件抛错（理由「SOLO 通道不支持图片」），配合 `inputModalities`
    // 恒为 `['text']`，导致图片在**附件准入阶段**就被 DSH 拒掉（用户报障
    // Issue #IKHDKC）。
    //
    // 现在：`multimodal !== true` 的模型仍明确报错（实测 `DeepSeek-V4-Pro-Official`
    // 收到图后答「无法确定」、思考链说「但没有图片」，证明该标志是权威判据）；
    // `multimodal === true` 的模型读字节并转成 data URL 随请求发出。
    //
    // 宁可显式报错（DSH 会据此把图片投影成文本占位符），也不要静默吞掉。
    const toolResponseMultimodal = this.remoteMeta.get(options.model)?.toolResponseMultimodal
    const messages = toolResponseMultimodal === false ? withoutToolResultImages(options.messages) : options.messages
    const imageRefs = new Map<string, unknown>()
    for (const message of messages) {
      if (Array.isArray(message.content)) collectImages(message.content, imageRefs)
    }
    // `imageUrls` 为 undefined 表示「本请求没有图片」；非 undefined（含空 Map）
    // 时序列化层会把带图的 user 消息升级为多模态 parts。空 Map 不能降级为
    // undefined —— 那会让「图片存在但字节读取失败」的占位符也被跳过。
    let imageUrls: Map<string, string> | undefined
    if (imageRefs.size > 0) {
      if (!this.inputModalitiesFor(options.model).includes('image')) {
        throw new LlmError(
          `trae: model "${options.model}" does not accept image input.`,
          'UNSUPPORTED_CONTENT',
        )
      }
      if (this.options.readImage === undefined) {
        throw new LlmError(
          'trae: image input requires the attachment service; '
          + 'confirm the profile loads @deepseek-ai/dsh-attachment-local.',
          'UNSUPPORTED_CONTENT',
        )
      }
      imageUrls = new Map()
      for (const [id, ref] of imageRefs) {
        const image = await this.options.readImage(ref)
        if (image === undefined) continue
        imageUrls.set(id, `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`)
      }
    }

    // ⚠️ **tools / tool_choice 必须放进源的 OpenAI 对象里再交给
    // `transformToSOLOBody`**，不能在转换之后再补 —— SOLO 上游要求
    // `function.parameters` 是 **JSON 字符串**（OpenAI 标准是对象），
    // 那一步序列化发生在 `normalizeTools` 内部，只对**转换时已存在**的
    // tools 生效。若在转换后赋值，parameters 会保持对象形态发给上游，
    // 被反序列化拒绝（且错误信息不会指向这里）。
    //
    // ⚠️ 同理，messages 必须**先**经 `serializeTraeMessages` 转成 OpenAI
    // 传输格式（tool_calls / role:'tool' / 纯文本 content）。DSH 的
    // 原生 content 块（tool-call / tool-result / reasoning）不是 SOLO 认识的
    // 结构，原样下发会让模型看不到工具调用与工具结果（详见该函数注释）。
    const wireMessages = serializeTraeMessages(messages, imageUrls)

    const openaiBody: Record<string, unknown> = {
      model: options.model,
      messages: wireMessages,
      stream: true,
    }
    if (options.tools !== undefined && options.tools.length > 0) {
      openaiBody.tools = options.tools.map((tool) => ({
        type: 'function' as const,
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }))
    }
    if (options.temperature !== undefined) openaiBody.temperature = options.temperature
    if (options.stop !== undefined && options.stop.length > 0) openaiBody.stop = options.stop

    // 推理强度：DSH 注入的 `reasoningEffort` 原样透传给上游的 `reasoning_effort`。
    //
    // 取值来自 `resolveModel` 声明的 `reasoning.efforts`（即远端
    // `reasoning_effort_config.options` 的字符串），故这里不做白名单校验 ——
    // 校验只会把「远端新增档位」变成静默丢弃。
    const reasoningCfg = this.remoteMeta.get(options.model)?.reasoningConfig ?? this.fallbackIndex.get(options.model)?.reasoningConfig
    const requestedEffort = options.reasoningEffort ?? this.reasoningFor(options.model)?.defaultEffort
    const effort = resolveTraeWireEffort(requestedEffort, reasoningCfg?.options)
    if (effort !== undefined) {
      openaiBody.reasoning_effort = effort
    }

    // Max 模式（1M 上下文）：成套覆盖 `max_tokens` / `prompt_max_tokens` /
    // `context_window_size` 并注入 `strategy=max`（见 traeMaxModeFields）。
    //
    // ⚠️ 必须在 `clampTraeMaxTokens` **之后**执行：Max 会话的输出上限由远端
    // `__max` 明细声明（可能高于 64K 安全线），被 clamp 覆盖会让 Max 请求
    // 与常规请求的输出预算相同、失去意义。
    // 组装不同模式/通道的 SOLO 请求体（用于 1005 Max 降级或备用 function 回退，不改写原始 openaiBody）。
    const buildSoloBody = (useMaxMode: boolean, channel: string): string => {
      const payload: Record<string, unknown> = { ...openaiBody }
      const meta = this.remoteMeta.get(options.model)
      const curated = this.fallbackIndex.get(options.model)
      const maxContext = useMaxMode ? this.maxModeContextFor(options.model) : undefined
      // 与 maxOutputTokensFor 同口径：在线只信 meta（缺字段落产品默认），
      // 纯兜底（meta 缺席）才借策展条目的常规输出上限。
      const regularOutput = defaultModelOutputTokens(
        (meta ?? curated)?.maxOutputTokens ?? this.product.fallbackMaxOutputTokens,
      )
      // 与 maxOutputTokensFor 同口径：在线只信 meta；纯兜底（meta 缺席）才借策展
      // 的 maxModeOutputTokens，缺失时回落到常规默认预算。
      const maxOutput = meta?.maxModeOutputTokens
        ?? (meta ? undefined : curated?.maxModeOutputTokens)
      const output = maxContext === undefined ? regularOutput : maxOutput ?? regularOutput
      const requested = typeof options.maxTokens === 'number' && options.maxTokens > 0 ? options.maxTokens : output
      const bounded = Math.min(requested, output)
      if (maxContext !== undefined) Object.assign(payload, traeMaxModeFields(maxContext, bounded))
      else payload.max_tokens = clampTraeMaxTokens(bounded)
      if (options.system !== undefined && options.system.length > 0) {
        payload.messages = [
          { role: 'system', content: options.system },
          ...wireMessages,
        ]
      }
      const solo = transformToSOLOBody(payload, undefined, channel)
      if (!solo.request_id) solo.request_id = crypto.randomUUID()
      if (!solo.session_id) {
        const sid = (options as { sessionId?: unknown }).sessionId
        solo.session_id = typeof sid === 'string' && sid ? sid : crypto.randomUUID()
      }
      return JSON.stringify(solo)
    }

    let usingMaxMode = this.maxModeContextFor(options.model) !== undefined
    let activeChannel = this.channelFor(options.model)
    const fallbackChannels = ['solo_agent', 'chat_v3', 'solo_work_lite', 'solo_coder']
      .filter((fn) => fn !== activeChannel)
    let fallbackChannelIndex = 0
    let body = buildSoloBody(usingMaxMode, activeChannel)
    const sessionIdOption = (options as { sessionId?: unknown }).sessionId
    const agentTaskInputs: TraeAgentTaskInputs = {
      model: options.model,
      messages: wireMessages,
      sees: this.inputModalitiesFor(options.model).includes('image'),
      ...(options.system !== undefined && options.system.length > 0 ? { system: options.system } : {}),
      ...(options.tools !== undefined && options.tools.length > 0
        ? { tools: options.tools.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters })) }
        : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(typeof sessionIdOption === 'string' && sessionIdOption.length > 0 ? { conversationId: sessionIdOption } : {}),
    }
    const agentTaskKey = (current: TraeCredential): string => lease?.accountId ?? current.uid ?? 'default'
    const prefersAgentTask = (current: TraeCredential): boolean => {
      const until = this.agentTaskPreferredUntil.get(agentTaskKey(current))
      return until !== undefined && until > Date.now()
    }
    const markAgentTask = (current: TraeCredential): void => {
      this.agentTaskPreferredUntil.set(agentTaskKey(current), Date.now() + TRAE_AGENT_TASK_PREFERENCE_MS)
    }
    const clearAgentTask = (current: TraeCredential): void => {
      this.agentTaskPreferredUntil.delete(agentTaskKey(current))
    }

    // 所有初选/替补账号共用此出站点：已知过期先续；401 至多再续一次，403 不续。
    const tried = new Set<string>()
    if (lease) tried.add(lease.accountId)
    let rotateBudget = TRAE_MAX_ROTATE - 1
    let retriedEmpty = false
    let taskAttempted = false
    let pendingTaskRefusal: TraeRefusal | undefined
    let checkedExpiry = false, retriedAuth = false
    for (;;) {
      assertActive()
      if (!checkedExpiry) {
        checkedExpiry = true
        if (!credential || isTraeExpired(credential)) await renewActive()
      }
      if (!credential?.access_token) throw new LlmError('trae: no usable credential; log in first', 'MISSING_CREDENTIAL')
      assertActive()
      if (!taskAttempted && prefersAgentTask(credential)) {
        taskAttempted = true
        const outcome = yield* this.streamAgentTask(credential, agentTaskInputs, options)
        if (outcome.kind === 'answered') {
          markAgentTask(credential)
          return
        }
        if (outcome.kind === 'refused') {
          if (isAgentTaskRequestRefusal(outcome.refusal.failure)) pendingTaskRefusal = outcome.refusal
          else clearAgentTask(credential)
        }
      }
      const response = await this.send(credential, body, options)
      if (response.status === 401 && !retriedAuth) {
        retriedAuth = true
        void response.body?.cancel().catch(() => {})
        await renewActive('auth')
        continue
      }
      let refusal: TraeRefusal
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        // SOLO 老契约的明确排队：只准原账号限次等待；真实鉴权/风控仍优先。
        let data: Record<string, unknown> | undefined
        try { data = JSON.parse(text) ?? undefined } catch { /* 非 JSON */ }
        if (response.status === 403 || response.status === 429) {
          throwIfModelQueued(traeQueueReceipt(data), response.headers)
        }
        traeThrowIfContextOverflow(response.status, data, estimateTraeRequestTokens(wireMessages, options.tools))
        refusal = new TraeRefusal(traeFailure(response.status, data))
      } else {
        let streamYielded = false
        try {
          for await (const chunk of this.consumeSse(response, options)) {
            streamYielded = true
            yield chunk
          }
          return
        } catch (error) {
          if (options.signal?.aborted) throw error
          if (streamYielded) throw error
          if (error instanceof TraeEmptyStream && !retriedEmpty) {
            retriedEmpty = true
            continue
          }
          if (!(error instanceof TraeRefusal)) throw error
          refusal = error
        }
      }
      if (shouldFallbackToAgentTask(refusal.failure) && !taskAttempted && !options.signal?.aborted) {
        taskAttempted = true
        const outcome = yield* this.streamAgentTask(credential, agentTaskInputs, options)
        if (outcome.kind === 'answered') {
          markAgentTask(credential)
          return
        }
        if (outcome.kind === 'refused') {
          if (isAgentTaskRequestRefusal(outcome.refusal.failure)) refusal = outcome.refusal
          else clearAgentTask(credential)
        }
      }
      if (pendingTaskRefusal !== undefined && shouldFallbackToAgentTask(refusal.failure)) {
        refusal = pendingTaskRefusal
        pendingTaskRefusal = undefined
      }
      if (!refusal.replayAllowed || options.signal?.aborted) throw refusal
      if (refusal.failure.kind === 'hard-plan') {
        if (usingMaxMode) {
          usingMaxMode = false
          body = buildSoloBody(false, activeChannel)
          continue
        }
        if (fallbackChannelIndex < Math.min(2, fallbackChannels.length)) {
          activeChannel = fallbackChannels[fallbackChannelIndex++]!
          body = buildSoloBody(false, activeChannel)
          continue
        }
      }
      if (!pool || !lease) throw refusal
      const now = Date.now()
      const delay = refusal.failure.kind === 'soft-rate'
        ? Math.min(retryAfterMsFromResponse(response?.headers, now) ?? 60_000, TRAE_MAX_RETRY_AFTER_MS)
        : refusal.failure.kind === 'server' ? 60_000
        : refusal.failure.kind === 'restricted' || refusal.failure.reloginRequired || refusal.failure.kind === 'session-dead'
          ? 5 * 60_000
        : TRAE_RATE_LIMIT_FALLBACK_MS
      await pool.updateModelRateLimit(lease.accountId, options.model, now + delay, lease.generation)
      if (rotateBudget-- <= 0) throw refusal
      const next = await pool.getAvailableAccount(this.product.id, options.model, tried)
      if (!next || tried.has(next.entry.id)) throw refusal
      const nextLease = accountCredentialContextOf(next.credential)
      if (!nextLease || nextLease.accountId !== next.entry.id || (next.entry.credentialRef && nextLease.credentialRef !== next.entry.credentialRef)
        || !pool.isAccountCredentialLeaseCurrent(nextLease)) throw refusal
      tried.add(nextLease.accountId)
      lease = nextLease
      credential = next.credential as TraeCredential
      reportLedgerAccount(this.product.id, nextLease.accountId)
      checkedExpiry = false
      retriedAuth = false
    }
  }

  /**
   * 走新版 Agent 任务通道；当前轮图片先上传，无法上传时返回 `unavailable`。
   *
   * 只有 HTTP/流在产出任何 chunk 之前被拒才返回 `refused`：一旦已经向宿主
   * 吐出内容，后续失败必须原样抛出，不能重放到另一条通道重复计费/执行工具。
   */
  private async *streamAgentTask(
    credential: TraeCredential,
    inputs: TraeAgentTaskInputs,
    options: GenerateOptions,
  ): AsyncGenerator<StreamChunk, TraeAgentTaskOutcome> {
    const flat = flattenTraeAgentTaskMessages(inputs.messages, { sees: inputs.sees })
    if (!flat) return { kind: 'unavailable' }
    let imageIds: string[] = []
    if (flat.images.length > 0) {
      const uploadSignal = options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000)
      try {
        imageIds = await Promise.all(flat.images.map(image => uploadTraeAgentTaskImage(
          credential,
          this.product,
          image,
          { fetchImpl: this.fetchImpl, signal: uploadSignal, gatewaySignature: this.options.gatewaySignature?.() },
        )))
      } catch {
        if (options.signal?.aborted) throw new LlmError('trae: 请求已取消', 'ABORTED')
        return { kind: 'unavailable' }
      }
    }
    const taskBody = buildTraeAgentTaskBody({
      model: inputs.model,
      credential,
      messages: inputs.messages,
      flat,
      imageIds,
      ...(inputs.system !== undefined && inputs.system.length > 0 ? { system: inputs.system } : {}),
      ...(inputs.tools !== undefined && inputs.tools.length > 0 ? { tools: inputs.tools } : {}),
      ...(inputs.effort !== undefined && inputs.effort.length > 0 ? { effort: inputs.effort } : {}),
      ...(inputs.conversationId !== undefined && inputs.conversationId.length > 0 ? { conversationId: inputs.conversationId } : {}),
    })
    if (taskBody === undefined) return { kind: 'unavailable' }
    const sealed = sealTraeAgentTaskBody(JSON.stringify(taskBody))
    const headers = new Headers(traeAgentTaskHeaders(credential, this.product, sealed, this.options.gatewaySignature?.()))
    let response: Response
    try {
      response = await this.fetchImpl(`${this.product.agentHost}${TRAE_AGENT_TASK_PATH}`, {
        method: 'POST',
        headers,
        body: sealed.body,
        signal: options.signal,
      })
    } catch {
      if (options.signal?.aborted) throw new LlmError('trae: 请求已取消', 'ABORTED')
      throw transportFailure()
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      let data: unknown = text
      try {
        const parsed: unknown = JSON.parse(text)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
      } catch { /* 保留原始文本供分类器识别 */ }
      traeThrowIfContextOverflow(response.status, data, estimateTraeRequestTokens(inputs.messages, inputs.tools))
      return { kind: 'refused', refusal: new TraeRefusal(traeFailure(response.status, data)) }
    }
    const contentType = response.headers.get('content-type') ?? ''
    if (contentType !== '' && !contentType.toLowerCase().includes('event-stream')) {
      const text = await response.text().catch(() => '')
      let data: unknown = text
      try { data = JSON.parse(text) } catch { /* 保留文本 */ }
      traeThrowIfContextOverflow(response.status, data, estimateTraeRequestTokens(inputs.messages, inputs.tools))
      return { kind: 'refused', refusal: new TraeRefusal(traeFailure(response.status, data)) }
    }
    let emitted = false
    try {
      for await (let chunk of this.consumeSse(response, options)) {
        if (chunk.type === 'usage') {
          const billing = await fetchTraeAgentTaskBilling(credential, String(taskBody.session_id), {
            fetchImpl: this.fetchImpl,
            signal: options.signal,
          })
          if (billing?.cacheRead !== undefined) {
            const usage = chunk.usage as { inputTokens: number; cacheReadTokens?: number }
            const promptTokens = usage.inputTokens + (usage.cacheReadTokens ?? 0)
            const billedInput = billing.input ?? promptTokens
            const scaledCache = billedInput > promptTokens && promptTokens > 0
              ? Math.round(billing.cacheRead * promptTokens / billedInput)
              : billing.cacheRead
            const cacheReadTokens = Math.min(Math.max(0, scaledCache), promptTokens)
            chunk = {
              ...chunk,
              usage: {
                ...usage,
                inputTokens: Math.max(0, promptTokens - cacheReadTokens),
                ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
              },
            }
          }
        }
        emitted = true
        yield chunk
      }
    } catch (error) {
      if (emitted) throw error
      if (error instanceof TraeRefusal) return { kind: 'refused', refusal: error }
      throw error
    }
    return { kind: 'answered' }
  }

  /** 发起一次 chat 请求；网络失败映射为可重试的 TRANSPORT 错误。 */
  private async send(
    credential: TraeCredential,
    body: string,
    options: GenerateOptions,
  ): Promise<Response> {
    // 设备指纹每账号固定：machine_id / device_id 原样携带，绝不轮换
    //（官方设备身份稳定；周期性换值制造设备漂移，更容易触发风控）。
    const headers = new Headers(
      traeSOLOHeaders(credential, this.product, true),
    )
    try {
      return await this.fetchImpl(`${this.product.agentHost}/api/agent/v3/llm_utils_chat`, {
        method: 'POST',
        headers,
        body,
        signal: options.signal,
      }).then(response => response.ok ? checkQueuedResponse(response, (value, responseHeaders) => {
        const failure = traeFailure(response.status, value)
        const queue = traeQueueReceipt(value)
        if (queue) throwIfModelQueued(queue, responseHeaders)
        traeThrowIfContextOverflow(response.status, value, Math.ceil(body.length / 4))
        // 200 + JSON 错误信封不是可重放的空 SSE。
        throw new TraeRefusal(failure)
      }) : response)
    } catch (error) {
      if (options.signal?.aborted) throw new LlmError('trae: 请求已取消', 'ABORTED')
      if (error instanceof ModelQueuedError) throw safeQueuedFailure(error)
      throw transportFailure()
    }
  }

  /**
   * 消费 SOLO 自定义 SSE 流，转为 OpenAI StreamChunk。
   *
   * SOLO 事件格式（solosse.go）：
   * ```
   * event:output
   * data:{"response":"<增量>","reasoning_content":"<思考增量>","tool_calls":<null|数组>}
   *
   * event:token_usage
   * data:{"prompt_tokens":21,"completion_tokens":142,...}
   *
   * event:done
   * data:{"finish_reason":"stop"}
   *
   * event:error
   * data:{"code":4008,"message":"quota exceeded"}
   * ```
   */
  private async *consumeSse(
    response: Response,
    options: GenerateOptions,
  ): AsyncIterable<StreamChunk> {
    if (!response.body) throw new LlmError('trae: empty model response body', 'EMPTY_RESPONSE')

    const blocks: Array<{ index: number; kind: 'text' | 'reasoning'; text: string }> = []
    let nextIndex = 0
    /**
     * 思考死循环检测（见 `createReasoningLoopDetector`）。命中后丢弃后续
     * reasoning 增量，收尾时发截断后的 block，并让 finish 报 max-tokens。
     */
    const loopGuard = isReasoningLoopGuardEnabled() ? createReasoningLoopDetector() : undefined
    let loopDetected = false
    /**
     * **正文**死循环检测（**独立实例**，见 `createReasoningLoopDetector`）。
     *
     * 真实缺陷（用户报障，2026-09-25）：唯一活动 session 出现**正文**循环，
     * 而旧实现只在 reasoning 分支调 `observe` → 正文循环完全看不见。
     *
     * ⚠️ 两个实例不可合并：判据看尾部 3000 字符窗口的行去重率，两条通道
     * 混进同一窗口会互相稀释，使守卫双双失效。
     *
     * ⚠️ 语义差异：实测正文循环的工具调用在循环正文**之后**到达且有效，
     * 故正文守卫**只截断文本**，绝不 `reader.cancel()`、绝不改 finish reason。
     */
    const proseLoopGuard = isReasoningLoopGuardEnabled() ? createReasoningLoopDetector() : undefined
    let proseLoopDetected = false
    // ⚠️ 此处**曾有** `proseHasThinkTag` 门禁变量，2026-09-27 **删除**。
    // 逐帧探测在跨帧时必然漏判（实测二分帧 7/11 漏）→ 收尾不切分 → 标签泄漏。
    // 现改为收尾**无条件**调用 `splitThinkTaggedContent`。
    /**
     * 纯空白思考抑制器（见 `createBlankReasoningSuppressor`）。与 `blocks` /
     * `loopGuard` 同生命周期：**每个 `stream()` 调用建一个实例**。
     *
     * 为什么必须延后建块：`BlockAssembler` 在**没有 `block-end`** 时同样会用
     * `partial.text` 组装出块，故只在出口过滤挡不住空 Think 块 —— 必须从一开始
     * 就不发任何 chunk（与「空名字 tool_call」同型修法）。
     */
    const suppressor = createBlankReasoningSuppressor()
    const proseSuppressor = createBlankReasoningSuppressor()
    // 工具分片在本地积累；直到真正 done 且整批可关联之前，不把可执行的 partial 块交给宿主。
    const toolCalls = new Map<number, { text: string; callId?: string; name?: string }>()
    const idOwners = new Map<string, number>()
    /** Agent 任务的 `tool_call` 事件参数分片（按 wireIndex 累积）。 */
    const agentCallPieces = new Map<number, unknown[]>()
    const agentCallKeys = new Map<string, number>()
    // Agent 任务一回合会调用模型多次，每次一条 token_usage。后续 prompt 包含
    // 本轮已写内容，不能逐帧覆盖（DSH 组装器只保留末帧），也不能把 prompt 相加。
    const usageCalls: Record<string, unknown>[] = []
    let buffer = ''
    let streamEnded = false
    /**
     * 连接是否在没有 `event:done` 的情况下自然结束（EOF）。
     * EOF 仍要冲刷解码器并解析缺结尾空行的尾帧，但是否截断由收尾的
     * `truncatedStream` 判定，绝不能在这里伪造 done。
     */
    let eofReached = false
    let finishReason: string | undefined
    // SSE 事件累积状态（跨行累积 event + data）
    let currentEvent = ''
    let currentData = ''
    let hasDataField = false
    let badTerminator = false
    let malformedOutput = false
    // 不可重放的证据包括思考、工具分片与 usage，不只是正文。
    let sawModelProgress = false
    const noteProgress = () => {
      if (!sawModelProgress) notePossibleInferenceOutput()
      sawModelProgress = true
    }
    // 上游是否**明确**说本次请求挂了缓存池（`metadata.prompt_cache_pool_record`）。
    //
    // - `true`：池记录非空 ⇒ 缓存计数可信，`0` 就是「本次没命中」。
    // - `false`：显式 `null` ⇒ 上游说这次没挂池，计数不可采信（按未知处理）。
    //
    // ⚠️ 默认 `false`（未知）：`token_usage` 可能先于 `metadata` 到达，此时
    // 宁可不下发缓存字段，也不把缺失的计数当成 0% 未命中。
    let cachePoolAssigned = false
    /**
     * 是否收到过**任何**可解析的上游事件。
     *
     * ## 为什么需要它
     *
     * 上游有时会「会话创建成功、HTTP 200、然后一个事件都不发就结束流」
     * （CN 项目称之为 empty response，见 `main.py:3391-3408`）。这不是
     * 正常的空回复，而是可重试的瞬时故障。
     *
     * 关键是**只在首个模型事件之前**才允许重试：一旦已有 output / usage /
     * tool_calls 事件，重放请求会让上游**重复计费并可能重复执行工具**。
     * 因此本标记只在「一个事件都没收到」时才让调用方重试。
     */
    let sawAnyUpstreamEvent = false

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let firstTokenReceived = false

    try {
      for (;;) {
        if (streamEnded) break
        let result
        try {
          const timeoutMs = firstTokenReceived ? resolveChunkTimeoutMs() : resolveFirstTokenTimeoutMs()
          const phase = firstTokenReceived ? 'chunk' : 'first-token'
          result = await readWithIdleTimeout(reader, timeoutMs, 'trae', options.signal, phase)
          if (!result.done) firstTokenReceived = true
        } catch (error) {
          if (options.signal?.aborted) throw new LlmError('trae: 请求已取消', 'ABORTED')
          if (error instanceof TraeRefusal) throw new TraeRefusal(error.failure, sawModelProgress)
          if (error instanceof ModelQueuedError && !sawModelProgress) throw safeQueuedFailure(error)
          if (error instanceof LlmError && error.code === 'TIMEOUT' && !sawModelProgress) {
            throw new LlmError('trae: 等待模型响应超时', 'TIMEOUT')
          }
          throw transportFailure(sawModelProgress)
        }
        if (result.done) {
          // 先冲刷 TextDecoder 中残留的多字节序列，再补空行，让最后一条
          // 缺少结尾空行的 event:output / event:done 按同一套 SSE 规则解析。
          buffer += decoder.decode()
          buffer += '\n\n'
          eofReached = true
        } else {
          buffer += decoder.decode(result.value, { stream: true })
        }
        let newline: number
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)

          // 空行 = 事件分隔符 → 解析累积的事件
          if (line === '' || line === '\r') {
            if (currentEvent.length > 0) {
              const rawEvent = currentEvent
              const rawData = currentData
              const hasData = hasDataField
              currentEvent = ''
              currentData = ''
              hasDataField = false
              sawAnyUpstreamEvent = true
              // 只兼容真正空行结尾、完全没有 data 字段的裸 done；已声明的
              // data（即使为空/null/传输损坏）在真实分隔符或 EOF 下规则一致。
              const terminalEvent = rawEvent === 'done' || rawEvent === 'turn_completion' || rawEvent === 'chat_done'
              if (terminalEvent && (rawEvent === 'done' ? (hasData || eofReached) : hasData) && !isCompleteJsonObject(rawData)) {
                badTerminator = true
                continue
              }
              let ev: TraeSSEEvent | undefined
              try { ev = parseTraeSSELine(rawEvent, rawData) } catch (error) {
                if (error instanceof ModelQueuedError && !sawModelProgress) throw safeQueuedFailure(error)
                throw transportFailure(sawModelProgress)
              }
              if (ev === undefined) continue
              if (rawEvent === 'output' && hasData && rawData.trim() !== 'null'
                && !ev.response && !ev.reasoningContent && !ev.toolCalls && !isCompleteJsonObject(rawData)) {
                malformedOutput = true
                noteProgress()
              }

              // 分发事件
              switch (ev.event) {
                case 'metadata': {
                  // 只关心缓存池声明：`prompt_cache_pool_record` 非 null 表示
                  // 上游明确本次挂了缓存池，此时 `token_usage` 的 0 才是测量值。
                  const poolRecord = ev.metadata?.prompt_cache_pool_record
                  cachePoolAssigned = ev.metadata !== undefined
                    && poolRecord !== null && poolRecord !== undefined
                  break
                }
                case 'output':
                case 'thought':
                case 'message': {
                  const delta: Record<string, unknown> = {}
                  if (ev.response !== undefined && ev.response.length > 0) {
                    delta.content = ev.response
                  }
                  if (ev.reasoningContent !== undefined && ev.reasoningContent.length > 0) {
                    delta.reasoning_content = ev.reasoningContent
                  }
                  if (ev.toolCalls !== undefined && ev.toolCalls.length > 0) {
                    delta.tool_calls = ev.toolCalls
                  }

                  if (Object.keys(delta).length > 0) {
                    // 包括未命名工具分片、纯思考；从此处起不再重发本请求。
                    noteProgress()
                    // 按块类型分发
                    const textDelta = delta.content === undefined ? undefined : proseSuppressor.feed(delta.content as string)
                    if (textDelta !== undefined) {
                      let block = blocks.find(c => c.kind === 'text')
                      if (block === undefined) {
                        block = { index: nextIndex++, kind: 'text', text: '' }
                        blocks.push(block)
                        yield { type: 'block-start', index: block.index, blockType: 'text' }
                      }
                      // 正文死循环守卫（见 `proseLoopGuard` 注释）。命中后只停止
                      // 累积与发射，绝不 `reader.cancel()`、绝不改 finish reason。
                      if (proseLoopGuard !== undefined) {
                        if (proseLoopGuard.observe(textDelta)) proseLoopDetected = true
                      }
                      // ⚠️ **不要在这里逐帧探测 think 标签**（2026-09-27 移除）：
                      // 跨帧必然漏判（实测二分帧 7/11 漏）→ 收尾不切分 → 标签泄漏。
                      // 改为收尾无条件调用 `splitThinkTaggedContent`。
                      if (!proseLoopDetected) {
                        block.text += textDelta
                        yield { type: 'text-delta', index: block.index, text: textDelta }
                      }
                    }
                    if (delta.reasoning_content !== undefined) {
                      // 死循环守卫：命中后不再累积、不再发射。
                      //
                      // ⚠️ 这里**只跳过发射**：真正的止损（`reader.cancel()` +
                      // `break`）在本 chunk 的行循环**全部处理完之后**、外层
                      // `for (;;)` 末尾执行（见下方 ★ 止损块）—— 这样同一 chunk
                      // 里已到达的 `token_usage` / `done` 仍会被处理。
                      //
                      // ⚠️ 也**不能用 `continue`**（Task 2 审查发现，已独立复现）：
                      // 它会连带跳过本帧位于 reasoning 分支**之后**的处理。
                      // 本 provider 的 `usage` 走**独立** `token_usage` 事件、
                      // 不在此帧内，故被丢的是**同帧的 `tool_calls`**（一个
                      // `output` 事件确实可能同时携带两者，实测复现）。故用
                      // `if (!loopDetected)` 守卫分支体。
                      if (loopGuard !== undefined) {
                        if (loopGuard.observe(delta.reasoning_content as string)) loopDetected = true
                      }
                      if (!loopDetected) {
                        // 纯空白思考：`emit === undefined` ⇒ 本片一个 chunk 都不发，
                        // 于是既不建块、也不消耗 `nextIndex`（见 helper 注释）。
                        const emit = suppressor.feed(delta.reasoning_content as string)
                        if (emit !== undefined) {
                          let block = blocks.find(c => c.kind === 'reasoning')
                          if (block === undefined) {
                            block = { index: nextIndex++, kind: 'reasoning', text: '' }
                            blocks.push(block)
                            yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
                          }
                          // ⚠️ **整块回写**（赋值，不是 `+=`）：helper 内部已累积全部文本。
                          block.text = suppressor.text()
                          yield { type: 'reasoning-delta', index: block.index, text: emit }
                        }
                      }
                    }
                    if (delta.tool_calls !== undefined) {
                      const calls = delta.tool_calls as Array<Record<string, unknown>>
                      for (const call of calls) {
                        const wireIndex = call.index ?? 0
                        if (typeof wireIndex !== 'number' || !Number.isSafeInteger(wireIndex) || wireIndex < 0) {
                          throw new LlmError('TRAE 工具调用索引无效', 'MALFORMED_RESPONSE')
                        }
                        let block = toolCalls.get(wireIndex)
                        if (block === undefined) {
                          block = { text: '' }
                          toolCalls.set(wireIndex, block)
                        }
                        if (typeof call.id === 'string' && call.id.trim()) {
                          const owner = idOwners.get(call.id)
                          if ((owner !== undefined && owner !== wireIndex) || (block.callId && block.callId !== call.id)) {
                            throw new LlmError('TRAE 工具调用标识冲突', 'MALFORMED_RESPONSE')
                          }
                          block.callId = call.id
                          idOwners.set(call.id, wireIndex)
                        }
                        const callFn = call.function
                        const fn = typeof callFn === 'object' && callFn !== null ? callFn as Record<string, unknown> : undefined
                        if (fn !== undefined && ['arguments', 'partial_arguments'].some(key => fn[key] != null && typeof fn[key] !== 'string')) {
                          throw new LlmError('TRAE 工具参数分片格式无效', 'MALFORMED_RESPONSE')
                        }
                        if (fn !== undefined && typeof fn.name === 'string' && fn.name.length > 0) {
                          if (block.name && block.name !== fn.name) throw new LlmError('TRAE 工具调用名称冲突', 'MALFORMED_RESPONSE')
                          block.name = fn.name
                        }
                        const fragment = traeToolArgumentDelta(block.text, fn)
                        if (fragment === null) throw new LlmError('TRAE 返回了冲突的工具参数；本轮工具未执行', 'MALFORMED_RESPONSE')
                        block.text += fragment
                      }
                    }
                  }
                  break
                }
                case 'tool_call': {
                  const call = ev.agentToolCall
                  if (call === undefined || (!call.id && !call.name && call.arguments == null)) break
                  const key = call.id || `name:${call.name ?? ''}`
                  let wireIndex = agentCallKeys.get(key)
                  if (wireIndex === undefined) {
                    wireIndex = toolCalls.size
                    agentCallKeys.set(key, wireIndex)
                  }
                  let block = toolCalls.get(wireIndex)
                  if (block === undefined) {
                    block = { text: '' }
                    toolCalls.set(wireIndex, block)
                  }
                  if (call.id) {
                    const owner = idOwners.get(call.id)
                    if ((owner !== undefined && owner !== wireIndex) || (block.callId && block.callId !== call.id)) {
                      throw new LlmError('TRAE 工具调用标识冲突', 'MALFORMED_RESPONSE')
                    }
                    block.callId = call.id
                    idOwners.set(call.id, wireIndex)
                  }
                  if (call.name) {
                    if (block.name && block.name !== call.name) throw new LlmError('TRAE 工具调用名称冲突', 'MALFORMED_RESPONSE')
                    block.name = call.name
                  }
                  noteProgress()
                  if (call.arguments !== undefined && call.arguments !== null && call.arguments !== '') {
                    const pieces = agentCallPieces.get(wireIndex) ?? []
                    pieces.push(call.arguments)
                    agentCallPieces.set(wireIndex, pieces)
                  }
                  break
                }
                case 'token_usage': {
                  if (ev.usage !== undefined) {
                    noteProgress()
                    usageCalls.push(ev.usage)
                  }
                  break
                }
                case 'done':
                case 'turn_completion':
                case 'chat_done':
                  if (ev.finishReason !== undefined) {
                    finishReason = ev.finishReason
                  }
                  streamEnded = true
                  break
                case 'error': {
                  if (!isCompleteJsonObject(rawData)) break
                  throw new TraeRefusal(traeFailure(200, rawData), sawModelProgress)
                }
              }
            }
            if (streamEnded) break // done 后的字节（即使同一网络 chunk）不属于本条流
            currentData = ''
            hasDataField = false
            continue
          }

          const field = line.endsWith('\r') ? line.slice(0, -1) : line
          if (field.startsWith('event:')) {
            currentEvent = field.slice(6).trim()
          } else if (field.startsWith('data:') || field === 'data') {
            const part = field.slice(5).replace(/^ /, '')
            currentData += (hasDataField ? '\n' : '') + part
            hasDataField = true
          }
          // 注释行（":"）或其他忽略
        }
        // ★ 止损（终审 C1）：命中死循环后**中止上游**，否则 128000 token 照烧。
        // 原实现只跳过下行累积/发射，`for (;;)` 仍把流读到底 —— 实测上游
        // 200 帧被读 200 帧（守卫在 ~2304 字符即命中，99.5% 的额度仍被消耗）。
        //
        // ⚠️ 位置：内层行循环**之后**、外层 `for (;;)` 末尾 —— 同一 chunk 里已到达
        // 的 `token_usage` / `done` 事件因此仍会被处理，但命中后**立即**退出，
        // 不再读下一块。
        //
        // ⚠️ 只 cancel **reader**，绝不 abort `options.signal`：后者是调用方信号，
        // abort 会被上层报成「用户取消」而非**标记为不完整**的 `max-tokens`
        // （DSH 在 `max-tokens` 时**不自动重试**，由用户/上层决定是否继续）。
        // ⚠️ `.catch(() => {})` 不可省：连接已断时 `cancel()` 会抛错，不吞掉会把
        // 「正常止损」变成一次失败。
        if (loopDetected) {
          await reader.cancel().catch(() => {})
          break
        }
        if (eofReached) break
      }
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }

    if (usageCalls.length > 0) {
      // 同一 prompt 的重复帧是同一调用重报，不另算一次。首帧 prompt / cache
      // 是本回合的输入；各次 completion 与 reasoning 才是本回合累计写出。
      const calls = usageCalls.filter((usage, index) => usage.prompt_tokens !== usageCalls[index + 1]?.prompt_tokens)
      const first = calls[0]!
      const promptTokens = typeof first.prompt_tokens === 'number' ? first.prompt_tokens : 0
      const completionTokens = calls.reduce((sum, usage) =>
        sum + (typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0), 0)
      const reasoningTokens = calls.reduce((sum, usage) => {
        const details = usage.completion_tokens_details
        const nested = typeof details === 'object' && details !== null
          ? (details as Record<string, unknown>).reasoning_tokens
          : undefined
        return sum + (typeof usage.reasoning_tokens === 'number' ? usage.reasoning_tokens
          : typeof nested === 'number' ? nested : 0)
      }, 0)
      // prompt_tokens 含缓存；inputTokens 只计未命中部分，命中量单列。
      const cache = traeCacheUsage(first, cachePoolAssigned)
      const cachedTokens = Math.min(cache.read ?? 0, promptTokens)
      yield {
        type: 'usage',
        usage: {
          inputTokens: promptTokens - cachedTokens,
          outputTokens: completionTokens,
          ...(cache.read !== undefined ? { cacheReadTokens: cachedTokens } : {}),
          ...(cache.write !== undefined ? { cacheWriteTokens: cache.write } : {}),
          ...reasoningTokens > 0 ? { reasoningTokens } : {},
        },
      }
    }

    // ── 空响应判定（可重试信号）──
    //
    // 一个上游事件都没收到 = 上游静默结束事件流，属于**可重试的瞬时故障**，
    // 不是「模型决定不说话」。抛 TRANSPORT 让 DSH 的常规重试机制接管，
    // 同时保留精确原因（CN 项目同样把该情形归类为 retryable empty response）。
    //
    // 注意：这里**不能**改成返回一个空的正常 finish —— 那会让用户看到
    // 「模型回复为空」这种毫无线索的结果，且不会触发任何重试。
    if (!sawAnyUpstreamEvent) {
      throw new TraeEmptyStream()
    }

    /**
     * 本次响应**实际会发出的 `block-end` 数量**（＝真正落进 assistant 消息的块数）。
     *
     * ⚠️ **不能写成 `blocks.length`**：`blocks` 里可能留着**不会发出**的条目 ——
     * 纯空白思考块（已被 `suppressor` 压制，连 `block-start` 都没发）、
     * 或被清洗成空串的块。用 `blocks.length` 会把「零块响应」误判成「有块」，
     * 于是静默结束的缺陷原样保留。
     *
     * 故此处**在每个 `block-end` 的发射点自增**，与下面三段发射逻辑逐条对齐。
     *
     * ⚠️ 上方 `!sawAnyUpstreamEvent` 的 TRANSPORT 抛错**先于**本判据：
     * 「一个上游事件都没收到」是更具体的可重试信号，不该被泛化的零块判据
     * （EMPTY_RESPONSE）覆盖 —— 与 `kind !== 'stop'` 不改写同一条道理。
     */
    let blockCount = 0
    /** 本步**最终发出的正文**，供 finish 归类判定「是否被上游停止串截断」。 */
    let emittedProse = ''
    // 按创建顺序关闭每个块
    const textBlock = blocks.find(block => block.kind === 'text')
    // Agent 任务的工具参数按事件分片下发，收束时统一合并；无法合并的参数按残缺处理。
    for (const [wireIndex, pieces] of agentCallPieces) {
      if (pieces.length === 0) continue
      const block = toolCalls.get(wireIndex)
      if (block === undefined) continue
      const merged = mergeTraeAgentArgumentPieces(pieces)
      if (merged === undefined) {
        malformedOutput = true
        continue
      }
      block.text = JSON.stringify(merged)
    }
    // 把 run_mcp 封装还原成声明里的工具名与参数对象（只处理 Agent 任务的工具调用）。
    if (agentCallKeys.size > 0) {
      const declaredNames = new Set((options.tools ?? []).map(tool => tool.name))
      const offeredTools = options.tools ?? []
      const seen = new Set<number>()
      for (const wireIndex of agentCallKeys.values()) {
        if (seen.has(wireIndex)) continue
        seen.add(wireIndex)
        const block = toolCalls.get(wireIndex)
        if (block === undefined || block.name === undefined) continue
        const unwrapped = unwrapTraeAgentToolCall(block.name, block.text, declaredNames, offeredTools)
        block.name = unwrapped.name
        block.text = unwrapped.arguments
      }
    }
    const tools = [...toolCalls.values()]
    const incompleteTools = tools.some(block => !block.callId || !hasUsableToolName(block.name) || isTruncatedArguments(block.text))
    // 没有真实 done / length / 批内残缺时，不允许宿主把 partial 拼成工具，也不发送批内的“好”半批。
    const badToolFinish = tools.length > 0 && finishReason !== undefined && !['stop', 'tool_calls', 'function_call', 'length'].includes(finishReason)
    const emitTools = streamEnded && !loopDetected && !badTerminator && !malformedOutput && !badToolFinish && finishReason !== 'length' && !incompleteTools
    if (badToolFinish) throw new LlmError('TRAE 未确认本批工具正常完成', 'MALFORMED_RESPONSE')
    if (emitTools) {
      if (finishReason === 'tool_calls' && !tools.length) throw new LlmError('TRAE 声明了工具收尾但没有工具调用', 'MALFORMED_RESPONSE')
      // 空串是无参数工具。非空的标量/数组/语法错误绝不修成可执行的 {}。
      if (tools.some(block => block.text.trim() && !isCompleteJsonObject(block.text))) {
        throw new LlmError('TRAE 工具参数不是有效对象；整批工具未执行', 'MALFORMED_RESPONSE')
      }
      for (const block of tools) {
        const index = nextIndex++
        const id = ToolCallId(block.callId!)
        const name = block.name!
        const args = block.text.trim() || '{}'
        blockCount += 1
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id, name, argumentsDelta: args }
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } }
      }
    }
    if (textBlock !== undefined) {
      // ── think 标签归位（见 `splitThinkTaggedContent`）──
      // 标签**前**的内心独白 → reasoning 块；标签**后**的真正文 → 本 text 块。
      // 无标签时**逐字节不变**。
      //
      // ⚠️ **必须无条件调用，不得加「先探测有没有标签」的门禁**（2026-09-27 修）：
      // 标签会**跨帧**到达，任何逐帧探测都会漏判（实测二分帧 7/11 漏），
      // 漏了就不切分、标签原样泄漏。无标签时本函数返回 undefined，故普通响应
      // 逐字节不变（仅多一次字符串扫描）。
      let textOut = textBlock.text
      {
        const split = splitThinkTaggedContent(textBlock.text)
        if (split !== undefined) {
          // ⚠️ **必须同时喂 `suppressor`**：收尾以 `suppressor.text()` 为
          // reasoning 块的权威，只改 `blocks` 条目不生效。
          if (split.reasoning !== '') {
            const existing = blocks.find(candidate => candidate.kind === 'reasoning')
            if (existing === undefined) {
              blocks.push({ index: nextIndex++, kind: 'reasoning', text: split.reasoning })
            } else {
              existing.text += split.reasoning
            }
            suppressor.feed(split.reasoning)
          }
          textOut = split.text
        }
      }
      // ── 残留标签**兜底剥离**（见 `stripBareThinkCloseTag`）──
      //
      // ⚠️ **默认关闭**（`DSH_THINK_LEAK_STRIP=1` 才启用）。用户决定（2026-09-27）：
      // > 暂时不需要泄露过滤……**加了过滤可能有思考解析失败但是被过滤我们发现不了。**
      // 即兜底会**掩盖解析层的失败**；当前要让泄漏如实呈现以便观测。
      //
      // ⚠️ **必须在切分之后**：切分负责「解析」，本行只兜底纯标签块。
      //
      // ⚠️ **必须在 hex 切分之后**（顺序不可颠倒）：若放在切分之前，
      // `思考</think:6124c78e></think>` 这类「hex 后跟裸标签」的形态会漏 ——
      // 切分把裸标签留在正文侧，直接泄漏进 UI（审计实测到的真实缺陷）。
      // 放在末尾同时覆盖两种形态：切分产物再剥一次、纯裸标签块（无 hex）也在此剥离。
      textOut = stripBareThinkCloseTagIfEnabled(textOut)
      // 正文死循环截断：只保留循环前的干净前缀。
      // ⚠️ **不改 finish reason**：工具调用仍要被执行。
      const truncated = proseLoopDetected && proseLoopGuard?.cutAt !== undefined
        ? textOut.slice(0, proseLoopGuard.cutAt)
        : textOut
      // 行首 `course` / `课` 泄漏 token 清洗（见 `stripCourseLeak`）。
      const cleaned = stripCourseLeakIfEnabled(truncated)
      // ⚠️ 归位后正文可能为空串 —— 空块会污染会话，且 DSH 的
      // `EMPTY_RESPONSE` 契约禁止产出空内容块。思考段已归位，故仍有产出。
      if (cleaned.trim() !== '') {
        blockCount += 1
        emittedProse = cleaned
        yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: cleaned } }
      } else {
        yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: '' } }
      }
    }
    const reasoningBlock = blocks.find(block => block.kind === 'reasoning')
    // ⚠️ 判据收紧为 `trim() !== ''`：纯空白思考不得被算作「有 reasoning 产出」。
    if (reasoningBlock !== undefined && reasoningBlock.text.trim() !== '') {
      // 命中死循环时只保留循环前的干净前缀（`cutAt`）。`block-end` 是
      // **权威覆盖**（已由 `scripts/verify-blockend-override.ts` 实证）：
      // 即便前面已 yield 了全部重复 delta，这里发截断后的 block 即可，无需撤回。
      //
      // ⚠️ 文本以 helper 为权威（`suppressor.text()`），**不用**
      // `reasoningBlock.text` —— 两者累积口径若不一致，以 helper 为准才能
      // 保证落块内容与 wire 一致。
      const suppressedReasoning = suppressor.text()
      const reasoningText = loopDetected && loopGuard?.cutAt !== undefined
        ? suppressedReasoning.slice(0, loopGuard.cutAt)
        : suppressedReasoning
      // 行首 `course` / `课` 泄漏 token 清洗（见 `stripCourseLeak`）。
      const cleanedReasoning = stripCourseLeakIfEnabled(reasoningText)
      if (cleanedReasoning !== '') {
        blockCount += 1
        yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: cleanedReasoning } }
      }
    }
    /**
     * 正文是否被**上游停止串**掐断（见 `isProseTruncatedByStopString`）。
     *
     * 上游把 `</think>` 当停止串：模型在正文里写它（哪怕包在反引号里）就会被
     * 掐断，但仍报 `finish_reason:"stop"` —— 我们据此判「正常答完」会让本轮
     * **没有任何报错就停住**。
     */
    const proseCutByStopString = finishReason === 'stop'
      && tools.length === 0
      && isProseTruncatedByStopString(emittedProse)
    /**
     * 连接是否被掐断：没有显式 finish_reason / event:done，且已有可见块。
     * 只有 metadata / 空内容的提前 EOF 继续走 EMPTY_RESPONSE。
     */
    const truncatedStream = (!streamEnded || badTerminator) && (blockCount > 0 || sawModelProgress)
    /**
     * 思考死循环是否**是唯一的产出**（无正文、无工具调用）。
     */
    const reasoningLoopIsSoleOutput = loopDetected
      && emittedProse === ''
      && tools.length === 0
    const reason = reasoningLoopIsSoleOutput
      // 思考死循环且无可见产出：报**有分辨力的 error**（见 REASONING_LOOP_CODE）。
      // ⚠️ 不能报 max-tokens —— UI 对它的固定文案是「已达到输出 token 上限」，
      // 把「检测到死循环」误导成「额度用满」（真实缺陷，Gitee !IKIZNK）。
      ? { kind: 'error' as const, failure: reasoningLoopFailure(
          loopGuard?.diagnostics,
          options.maxTokens,
          'reasoning',
        ) }
      // 循环命中但另有可见产出：只能报 max-tokens（保住内容），不能报 error。
      : loopDetected
        ? { kind: 'max-tokens' as const }
      : finishReason === 'length'
        || incompleteTools
        || malformedOutput
        || proseCutByStopString
        || truncatedStream
        ? { kind: 'max-tokens' as const }
        : emitTools && tools.length > 0
          ? { kind: 'tool-calls' as const }
          : { kind: 'stop' as const }
    // 零内容块响应（例如本次只收到过那个被压制的空白 reasoning）否则会以
    // `stop` 收场 —— 那是 DSH `EMPTY_RESPONSE` 契约明令禁止的静默结束。
    // ⚠️ 传入的是**上面已算好的** `reason`（含 loopDetected / length /
    // 无名 tool-call 等全部既存判据）；helper 只在 `kind === 'stop'` 时改写。
    yield { type: 'finish', reason: resolveEmptyResponseReason(reason, blockCount) }
  }
}

/**
 * ⚠️ TRAE **没有**本地历史闸门（2026-10-04 删除）。改动本文件前请先读完这段。
 *
 * 这里原先有一道「请求体字符预算」裁剪：超预算就从最早的非系统消息开始整轮丢弃
 * （`trimTraeHistory` + `resolveMaxHistoryChars` + `TRAE_MAX_CHARS_PER_TOKEN`，
 * 以及逃生舱 `DSH_TRAE_MAX_HISTORY_CHARS`）。它已被**整体删除**，理由三条：
 *
 * 1. **它的依据是从别的项目抄来的，未在本仓库实测**。原文写的是「对齐
 *    `Trae2api-cn` 的实测结论：上游在 query 超过约 500K 字符时会静默结束事件流」，
 *    于是把那个项目的 `TRAE_REMOTE_MAX_HISTORY_CHARS=480000` 抄成本插件写死的
 *    480,000。而 `480000 = 2.4 × 200000` —— 那是**声明窗口本身的量级**，
 *    不是量出来的字符天花板。
 * 2. **它守的是别人客户端的形态**。那两道闸门的另一道是
 *    `TRAE_REMOTE_QUERY_MAX_CHARS`（**扁平化 query** 的硬上限），而本插件的 trae
 *    链路里**根本没有 `query` 字段** —— 我们发的是 OpenAI 形状的 `messages[]`
 *    （上游那句 `Messages with role 'tool' must be a response to a preceding
 *    message with 'tool_calls'` 本身就证明它在逐条读 role）。
 * 3. **它的前提被本仓库的探针推翻了**。2026-10-04 的实发探针（请求体抓下来打印确认
 *    档位）在**常规档**（非 Max，`含 strategy=false context_window_size=false`）实测：
 *
 *    | 正文字符 | 服务端 `input_tokens` | 字符/token | 结果 |
 *    |---|---|---|---|
 *    | 40,398（标定） | 9,827 | 4.11 | 200 + 正中标记命中 |
 *    | **700,404** | 173,712 | 4.03 | **200 + 正中标记命中** |
 *    | **1,000,484** | 249,351 | 4.01 | **200 + 正中标记命中**（比 200K 窗口还多 24%） |
 *    | 900,303（中文正文） | 422,672 | 2.13 | 200 + 正中标记命中 |
 *
 *    ⇒ 「约 500K 字符即静默断流」被**证伪到 2 倍**（100 万字符仍完整送达）；
 *    ⚠️ 并**更正一处旧误标**：早先那次 900,303 字符的记录被写成「Max 档」，
 *    但探针构造适配器时没有注入远端元数据，而 `maxModeFor()` 要求远端
 *    `display_config.max_mode === true`（见本文件 `maxModeFor`）—— 它其实是**常规档**。
 *
 * ## 它造成的是**净损害**（这是删除的决定性理由）
 *
 * 引入 Max 模式（声明 1M tokens）后，写死的 480,000 没跟着涨，与 DSH 的压缩点
 * （`窗口 × 0.8`，1M → 800K tokens ≈ 170 万字符）**脱钩**：界面显示「才用了 8%」，
 * 适配器却每轮静默丢掉约四分之三的历史（真实会话量：1,898,903 字符 = 旧预算的
 * **396%**）。用户报障原文「trae 显示的上下文长度不对」——
 * **那正是这道闸门造成的**，不是任何上游限制造成的。
 *
 * 中间版本把它改成「声明窗口 × 系数」（系数 2 → 5），能让**实测内容**下不再误伤，
 * 但仍有两个消不掉的问题：
 *
 * - **字符闸门在数学上不可能被证明「永不先于 DSH 的压缩点生效」**：DSH 的界是
 *   token、闸门是字符，只要内容的字符/token 足够高（系数 5 ⇒ 6.25），任何**有限**
 *   系数都会被绕过。系数 5 只是把触发条件推到实测值（中文 2.13、英文/代码 4.0）
 *   之外，而不是消灭它。
 * - 全仓库**只有 trae 有这条「静默丢历史」的路径**：其余 13 个 provider 把 DSH 的
 *   压缩点当唯一真相；唯一的另一类体积防护（`src/image-budget.ts`，13 家共用）
 *   作用在**单张图的编码字节**上，且压不下去时**抛 `UNSUPPORTED_CONTENT`**（可见），
 *   而不是悄悄丢消息。
 *
 * ⇒ 因此删掉它：**静默丢历史这一类缺陷在结构上消失**，trae 与其余 13 家同形，
 * 真正的限制只有一个 —— DSH 的压缩点。
 *
 * ## 如果将来要加回来
 *
 * 先做**实发探针**，不要抄常数、也不要按窗口折算：
 *
 * 1. 用真实链路量出「多大体积开始出问题」，以及出问题时是**可见错误**还是
 *    **静默结束**。⚠️ 截至 2026-10-04：常规档已知 **100 万字符 / 24.9 万 tokens
 *    仍正常返回**（正中标记命中），「约 50 万字符」那条传闻已被证伪到 2 倍；
 *    真正的 **Max 档**（注入远端 `max_mode=true` 后的 1M 声明）与常规档 > 100 万
 *    字符**都还没探** —— 但闸门已删，这两点只在「想加回来」时才需要补；
 * 2. 若确实要设闸门，它**必须可观测**（记日志/上报），不能静默改语义；
 * 3. 判据与全部取证见 `AGENTS.md` 的「TRAE 历史闸门（已删除）」段。
 *
 * 失败落点（**已知可见**，不是静默）：一个上游事件都没收到会抛 `TRANSPORT`
 * （"upstream returned no events"，见本文件 `stream()` 的 `!sawAnyUpstreamEvent`
 * 分支），适配器按专用空响应信号至多就地重试一次。
 *
 * ---
 *
 * 在 `ctx.llm` 上注册 TRAE provider 路由与适配器。
 */
export function registerTraeLlm(ctx: Context, options: TraeAdapterOptions): TraeAdapter {
  const product = options.product ?? TRAE
  const adapter = withQueueAccountRotation(product.id, { ...options, rotateQueuedAccounts: false }, scoped => new TraeAdapter(scoped))
  registerAdapterIdempotent(ctx.llm, [product.id], adapter, undefined, options.accountPool && (() => options.accountPool!.isProviderEnabled(product.id)))
  // 返回实例：Channel Pack 的「显示列表」需要它的 `listAllModels()`（不受用户黑名单
  // 影响的全量目录，带最终展示名/倍率）。DSH 的 `ctx.llm` 不透传自定义方法，
  // 故必须由调用方持有引用。
  return adapter
}
