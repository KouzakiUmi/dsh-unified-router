/**
 * Qoder / 千问办公「加密推理请求」的纯 JS 实现（替代原 `qoder-auth-wasm.wasm`）。
 *
 * ## 背景
 *
 * 早期实现直接调用 Qoder 官方客户端内嵌的 `qoder-auth-wasm.wasm`（298 KB，
 * wasm-bindgen 产物）生成请求。该二进制来自官方客户端，再分发许可不明确，
 * 因此本模块用纯 JS 复现了它在本插件里用到的全部行为（2026-12 逆向 + 逐字节验证）：
 *
 * - **请求体编码**：标准 base64 → 按 `n = floor(L/3)` 切三段倒序 → 自定义
 *   64 字符字母表 → `=` 换成 `$`。**不是加密**，没有密钥；14/14 样本与
 *   WASM 输出逐字节一致（含中文、emoji、1KB JSON）。
 * - **COSY 签名**：`md5(payloadB64\ncosyKey\ndate\n编码后body\npathSig)`，
 *   与 `qoder-cosy.ts` 的 `signRequest` 同式（实测 WASM 签名与 JS 计算结果一致）。
 * - **运行时鉴权字段**：tempKey = UUID v4（随机 16 字节**倒序**后设版本/变体位）
 *   去横线后的前 16 字符；`key` = RSA PKCS#1 v1.5 加密 tempKey（128 字节）；
 *   `encrypt_user_info` = AES-128-CBC（key = IV = tempKey）加密调用方传入的
 *   身份 JSON**原字符串**（UTF-8，PKCS7）。已用受控随机源解密验证明文逐字节一致。
 *
 * WASM 的 `model_cache_decrypt`（离线核对目录缓存）没有实际调用点，故未实现。
 *
 * 完整协议、逐字节证据与重新核对方法见 `docs/QODER-REQUEST-PROTOCOL.md`。
 *
 * @module dsh-unified-router/qoder-request
 */
import { createCipheriv, createHash, constants, publicEncrypt, randomBytes } from 'node:crypto'

/** 1024 位 COSY 服务端公钥（与 `qoder-cosy.ts` 同一把；公开算法的一部分）。 */
const SERVER_PUB_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----`

/** 加密推理端点路径与固定查询串。 */
const INFER_PATH = '/algo/api/v2/service/pro/sse/agent_chat_generation'
const INFER_QUERY = 'FetchKeys=llm_model_result&AgentId=agent_common&Encode=1'
/**
 * 签名覆盖的路径：**去掉 `/algo` 前缀**的 pathname。
 *
 * ⚠️ 用完整路径算签名会得到 `403 Signature invalid`。这条与 `qoder-cosy.ts`
 * 的 `pathSigOf` 同一规则（目录请求与推理请求共用），WASM 实测同样如此：
 * 用 `/api/v2/service/pro/sse/agent_chat_generation` 才与其签名一致。
 */
const INFER_PATH_SIG = INFER_PATH.replace(/^\/algo/, '')

/**
 * 客户端版本（CLI 身份）。
 *
 * 2027-01-02 核对官方 Qoder CN CLI 1.2.9（静态发布清单 2026-12-31）：
 * `client_version` / `business_version` / `Cosy-Version` 均为 `1.2.9`，
 * `client_type=5`、`business_product=cli`、`business_type=agent`、`scene=assistant`。
 * 推理信封沿用 CLI 身份，故 COSY 版本取当前官方 CLI；旧值 `1.1.49` 已过时。
 */
const COSY_VERSION = '1.2.9'

/** 请求体编码的自定义字母表（WASM data 段里的常量，64 字符）。 */
const BODY_ALPHABET = '_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!'
/** 标准 base64 字母表（用于取 6-bit 值）。 */
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export interface QoderRuntimeAuthFields {
  encrypt_user_info: string
  key: string
}

/** 构造 WASM 上下文所需的用户信息。 */
export interface QoderWasmUserInfo {
  uid: string
  securityOauthToken: string
  organizationId?: string
  organizationTags?: readonly string[]
  dataPolicyAgreed?: boolean
}

/** 客户端元数据（写入 `QoderContext`）。 */
export interface QoderClientMetadata {
  client_type: string
  business_product: string
  business_type: string
  scene: string
}

/** `prepareInferRequest` 的产物。 */
export interface QoderInferRequest {
  url: string
  headers: Record<string, string>
  body: string
}

/**
 * assistant 消息携带的一次工具调用（**OpenAI 风格**）。
 *
 * 形态取自客户端 `t2c()`：它把内部 `tool_use` 块转成
 * `{id, type:'function', index, function:{name, arguments}}` 后挂到
 * 消息的 `tool_calls` 上。
 *
 * ⚠️ **不要**用 Anthropic 风格的 `tool_use` / `input` —— 那是客户端给
 * Anthropic BYOK 走的另一条分支（`input_schema` / `tool_use_id`），
 * 加密端点 `agent_chat_generation` 不吃那套。
 */
export interface QoderInferToolCall {
  id: string
  type: 'function'
  /** 同一 assistant 消息内多个调用的序号（客户端会给）。 */
  index?: number
  function: { name: string; arguments: string }
}

/**
 * 加密推理请求里，单条待发送消息。
 *
 * - `content` 通常是**字符串**（客户端 `udn(r, '')`；工具调用消息的正文是 `''`）。
 * - ⚠️ **带图片的消息 `content` 是多模态数组**（`{type:'image_url',…}`）。
 *   客户端 `eQc()` / `bJc()` 就是这么把它放进 `messages[]` 的 ——
 *   图片**不走** `chat_context.imageUrls`（官方 `Hyc()` 把那个字段恒置 `null`）。
 *   早期实现把 content 压成纯文本，导致图片在下游全部消失（真实缺陷，用户报障）。
 * - `tool_calls` 只出现在 assistant 上。
 * - `tool_call_id` 只出现在 `role: 'tool'` 上（客户端 `A2c()` 的 `tool_result` 分支）。
 *
 * ⚠️ 这三者缺一不可：只发工具结果而不发对应的 assistant `tool_calls`，
 * 会让模型看不到自己调用过什么 —— 表现为反复重调同一工具或凭空编造结果。
 */
export interface QoderInferMessage {
  role: string
  content: string | ReadonlyArray<Record<string, unknown>>
  tool_calls?: readonly QoderInferToolCall[]
  tool_call_id?: string
}

/**
 * 下发给模型的工具定义（**OpenAI 风格**）。
 *
 * 客户端 `$Hc(A)` 的产物：`{type:'function', function:{name, description?, parameters?}}`，
 * 写入请求体**顶层** `tools`（源码：`tools: o?.tools ?? []`）。
 * `description` / `parameters` 缺省时该键**不出现**。
 */
export interface QoderInferTool {
  type: 'function'
  function: {
    name: string
    description?: string
    parameters?: Record<string, unknown>
  }
}

/** 构造加密推理请求的入参。 */
export interface QoderInferAsk {
  /** 模型目录 key（如 `qfmodel`）。

   * ⚠️ 这是**目录 key**，不是推理用的通用名 —— 本端点认的就是 key。 */
  modelKey: string
  /** 用户消息文本（`chat_context.text` 取最后一条 user 消息）。 */
  userText: string
  /** 系统提示（可选）。 */
  systemText?: string
  /** 该模型是否支持思考（写入 `model_config.is_reasoning`）。 */
  isReasoning?: boolean
  /** 会话里已发生的消息（历史），按顺序。首条 user 即 `userText`。 */
  history?: readonly QoderInferMessage[]
  /** 单次输出上限。 */
  maxTokens?: number
  /** 思考档位；`none` 表示关闭思考。 */
  reasoningEffort?: string
  /** 模型目录里的 `source`（默认 `system`）。 */
  source?: string
  /** 模型是否支持图片（`is_vl`）。 */
  isVl?: boolean
  /** 上下文长度（可选）。 */
  contextWindow?: number
  /**
   * 该模型在目录里的 `display_name`（写入 `model_config.display_name`）。
   *
   * 官方 `Uyc()` 的 `model_config` 有 10 个字段，这是其中之一；
   * 为对齐官方结构而带上（**不是**路由的决定因素 —— 那是 `business`）。
   */
  displayName?: string
  /** 目录里的 `format`（默认 `openai`）。 */
  format?: string
  /** 目录里的 `max_input_tokens`（写入 `model_config.max_input_tokens`）。 */
  maxInputTokens?: number
  /**
   * `session_type`。
   *
   * 官方源码：`session_type: process.env[SESSION_TYPE] ?? (r0() ? l7A : swe)`
   * —— 国际版是 **`qodercli`**（`swe`），国内版是 **`qoder_work`**（`l7A`）。
   * 早期传的是 `'cli'`（两边都不是）；现已对齐国际版。
   */
  sessionType?: string
  /**
   * **业务归属 —— 必填，它决定服务端路由。**
   *
   * ⚠️ 这是 `qfmodel`（Qwen3.8-Flash）`Execution failed` 的**真正根因**
   * （实测 2026-09-20）：**不带 `business`** 时请求恒被路由到故障节点
   * `oa_qwen-plus-2025-04-28`；补上后立即正常。
   *
   * 其余模型（如 `qmodel_38max`）恰好不受影响，故极易误判为
   * 「该模型服务端故障」—— 但同一模型在 IDE 里完全可用。
   *
   * 源码依据：`MPi(A) { return A === 'sec_scan' ? 'security' : 'default' }`
   * —— 服务端按 `business.type` 选路由池。
   */
  business?: Record<string, unknown>
  /**
   * 下发给模型的工具定义（OpenAI 风格）。
   *
   * ⚠️ **必须真的传**：加密端点认请求体**顶层** `tools`
   * （客户端源码 `tools: o?.tools ?? []`）。早期实现把它硬编码为 `[]`，
   * 模型拿不到任何函数 schema，只能用正文里的 XML 文本臆造工具调用
   * （用户报障：「qwen3.8-flash 执行任务出现任务调用 xml 泄露任务终止」）。
   *
   * 省略等价于空数组（与客户端一致：键恒在，值为 `[]`）。
   */
  tools?: readonly QoderInferTool[]
}

/**
 * 思考档位 → 上游 `reasoning_budget_tokens`。
 *
 * 取值是官方 `effortFromBudget()` 的**逆函数**（Qoder CN 0.4.x CLI worker
 * `qoder-worker-runtime.obf.mjs`）：
 * ```
 * A <= 0 → none | <=1024 → low | <=8192 → medium
 * <=24576 → high | <=49152 → xhigh | else → max
 * ```
 * 故各档取该区间上界（`max` 取 65536），回读时仍落在同一档。
 * 未知档位返回 `undefined`（不发预算，交给上游默认）。
 */
export function reasoningBudgetFor(effort: string): number | undefined {
  switch (effort) {
    case 'minimal':
    case 'low': return 1024
    case 'medium': return 8192
    case 'high': return 24_576
    case 'xhigh': return 49_152
    case 'max': return 65_536
    default: return undefined
  }
}

/**
 * 构造加密端点 `agent_chat_generation` 的**明文请求体**。
 *
 * 抽成纯函数有两个理由：
 * 1. **可测**：加密端点的请求体经 WASM 加密后本地不可解（朴素 `JSON.parse`
 *    会抛），把 payload 构造独立出来才能直接断言 `tools` / `messages` / `parameters`；
 * 2. **单一来源**：`prepareInfer` 只负责「拿它去加密」，不再内联一份结构。
 *
 * ⚠️ 结构逐项复刻官方 CLI worker 的 `bTr()`（`chat_task` / `chat_context` /
 * `messages` / `tools` / `parameters` / `model_config` / `business`）；
 * `chat_context` 不能传空对象、`business` 缺失会被路由到故障节点。
 *
 * @param ask - 上层适配器给出的请求参数。
 * @param requestId - 请求 id（默认随机；测试可固定以求确定性）。
 */
export function buildQoderInferPayload(
  ask: QoderInferAsk,
  requestId: string = crypto.randomUUID(),
): Record<string, unknown> {
  const isReasoning = ask.isReasoning ?? false
  const text = ask.userText

  const parameters: Record<string, unknown> = {}
  if (ask.maxTokens !== undefined) parameters.max_tokens = ask.maxTokens
  if (ask.reasoningEffort !== undefined) {
    // ⚠️ 官方 `lma()`（加密端点的 `parameters` 构造函数）只认 `none` 表示关闭，
    // 从不发 `off`。DSH 规范名是 `off`，漏翻译会让上游收到未知值 → 既不报错
    // 也不思考（用户报障「qoder 思考设置无效」）。
    const effort = ask.reasoningEffort === 'off' ? 'none' : ask.reasoningEffort
    parameters.reasoning_effort = effort
    // ⚠️ **必须同时给思考预算**：官方在同一分支（`thinking.type === 'enabled'`）里
    // 还发 `reasoning_budget_tokens`。只发 `reasoning_effort` + `enable_thinking`
    // 而缺预算时，上游按「没有预算」处理，回包不含 `reasoning_content`
    // —— 这就是「档位能选、但模型从不思考」的真实原因。
    if (effort !== 'none') parameters.reasoning_budget_tokens = reasoningBudgetFor(effort)
    parameters.enable_thinking = effort !== 'none'
  }
  if (ask.contextWindow !== undefined) parameters.context_length = ask.contextWindow

  const messages: QoderInferMessage[] = []
  for (const m of ask.history ?? []) {
    // 逐字段搬运而非整体展开：只保留协议认识的三个键，避免把调用方的
    // 内部字段（如 DSH 的 `id` / `source`）原样发给上游。
    messages.push({
      role: m.role,
      content: m.content,
      ...(m.tool_calls === undefined ? {} : { tool_calls: m.tool_calls }),
      ...(m.tool_call_id === undefined ? {} : { tool_call_id: m.tool_call_id }),
    })
  }
  if (messages.length === 0) messages.push({ role: 'user', content: text })

  return {
    request_id: requestId,
    request_set_id: requestId,
    chat_record_id: requestId,
    session_id: crypto.randomUUID(),
    stream: true,
    chat_task: 'FREE_INPUT',
    chat_context: {
      text,
      features: [],
      extra: {
        context: [],
        modelConfig: { key: ask.modelKey, is_reasoning: isReasoning },
        originalContent: text,
      },
      chatPrompt: '',
      imageUrls: null,
    },
    is_reply: true,
    is_retry: false,
    source: 1,
    version: '3',
    agent_id: 'agent_common',
    task_id: 'common',
    session_type: ask.sessionType ?? 'qodercli',
    aliyun_user_type: '',
    model_config: {
      key: ask.modelKey,
      // 官方 `Uyc()` 的 model_config 有 **10 个字段**，此处逐项对齐
      // （早期只传 6 个）。
      display_name: ask.displayName ?? '',
      model: '',
      format: ask.format ?? 'openai',
      is_vl: ask.isVl === true,
      is_reasoning: isReasoning,
      api_key: '',
      url: '',
      source: ask.source ?? 'system',
      max_input_tokens: ask.maxInputTokens ?? ask.contextWindow ?? 200_000,
    },
    custom_model: null,
    system: ask.systemText ? [{ type: 'text', text: ask.systemText }] : [],
    messages,
    // ⚠️ **必须把调用方的工具定义真的发出去**：它是**顶层** `tools`
    // （客户端源码 `tools: o?.tools ?? []`）。早期硬编码 `[]` 让模型拿不到
    // 任何函数 schema，只能用正文里的 XML 文本臆造工具调用 ——
    // 用户报障「qwen3.8-flash 执行任务出现任务调用 xml 泄露任务终止」。
    // 无工具时是**空数组**而非缺字段（与客户端一致）。
    tools: ask.tools ?? [],
    // ⚠️ **顶层 `reasoningEffort` 是官方客户端的第二个写入点**（用户报障
    // 「Qoder 思考设置无效」的真实原因）：反编译 Qoder 桌面端 agent SDK 可见
    // 请求体为
    // ```
    // {..., reasoningEffort:"none", parameters:{...A.parameters, reasoning_effort:"none"}}
    // ```
    // 即**顶层 `reasoningEffort` 与 `parameters.reasoning_effort` 双写**。
    // 只写 `parameters` 时上游照常回正文，但从不产出 `reasoning_content`
    // —— 实测：日志显示 parameters 正确（`reasoning_effort:"xhigh"` +
    // `enable_thinking:true` + 预算），而响应帧只有 `content`/`tool_calls`。
    // 证据：`@dmh2002/dsh-connect-qoder` CHANGELOG 的同一条反编译结论。
    ...(ask.reasoningEffort === undefined ? {} : {
      reasoningEffort: ask.reasoningEffort === 'off' ? 'none' : ask.reasoningEffort,
    }),
    parameters,
    // `business` 决定服务端路由（`sec_scan` → 安全池，其余 → 默认池）。
    ...(ask.business === undefined ? {} : { business: ask.business }),
  }
}

/**
 * WASM 实例的 glue 状态。
 *
 * 这些变量名沿用 wasm-bindgen 生成的约定，便于与官方产物对照。
 */

/**
 * 身份 JSON（`generateRuntimeAuthFields` 加密的明文）。
 *
 * ⚠️ 字段顺序是协议的一部分（服务端解密后按此结构解析，WASM 桥接同样按此顺序
 * 序列化）。实测 WASM 加密的就是这条 145 字节 JSON 的原字符串（含空数组与
 * `false`），不做 serde 重排。
 */
export function buildAuthFieldsPlaintext(user: QoderWasmUserInfo): string {
  return JSON.stringify({
    uid: user.uid,
    security_oauth_token: user.securityOauthToken,
    organization_id: user.organizationId ?? '',
    organization_tags: user.organizationTags ?? [],
    data_policy_agreed: user.dataPolicyAgreed ?? false,
  })
}

/**
 * 生成运行时鉴权字段（`encrypt_user_info` / `key`）。
 *
 * 这两个字段是服务端识别用户身份的依据，后续请求头 `Cosy-Key` 与
 * `Authorization` 载荷都会用到。
 *
 * 算法（已用受控随机源逐字节验证）：
 * 1. 取 16 字节随机数并**整串倒序**，设 UUID v4 的版本位（第 7 字节 `0x40`）
 *    与变体位（第 9 字节 `0x80`），得到 32 位小写 hex；
 * 2. tempKey = hex 的前 16 字符（ASCII 16 字节）；
 * 3. `key` = RSA PKCS#1 v1.5 加密 tempKey（1024 位公钥 → 128 字节密文）；
 * 4. `encrypt_user_info` = AES-128-CBC（key = IV = tempKey）+ PKCS7，
 *    明文是身份 JSON 的原字符串。
 */
export function generateRuntimeAuthFields(user: QoderWasmUserInfo): QoderRuntimeAuthFields {
  const bytes = Buffer.from(randomBytes(16)).reverse()
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  const compact = hex.slice(0, 8) + hex.slice(8, 12) + hex.slice(12, 16) + hex.slice(16, 20) + hex.slice(20)
  const tempKey = Buffer.from(compact.slice(0, 16), 'utf8')

  const cipher = createCipheriv('aes-128-cbc', tempKey, tempKey)
  const encryptUserInfo = Buffer.concat([
    cipher.update(buildAuthFieldsPlaintext(user), 'utf8'),
    cipher.final(),
  ]).toString('base64')

  const key = publicEncrypt(
    { key: SERVER_PUB_KEY, padding: constants.RSA_PKCS1_PADDING },
    tempKey,
  ).toString('base64')

  return { encrypt_user_info: encryptUserInfo, key }
}

/**
 * 请求体编码（加密端点的 `body`）。
 *
 * 规则（**不是加密，无密钥**）：
 * 1. 标准 base64（UTF-8 明文的字节）；
 * 2. 设 `L = base64.length`、`n = floor(L / 3)`，把字符串切成
 *    `前段 [0, n)`、`中段 [n, L-n)`、`后段 [L-n, L)` 三段并**倒序**拼成 `后中前`；
 * 3. 每个字符换成自定义字母表里同索引的字符；base64 的 `=` 换成 `$`。
 *
 * 14/14 样本（ASCII、中文、emoji、1KB JSON）与 WASM 输出逐字节一致。
 */
export function encodeInferBody(plaintext: string): string {
  const b64 = Buffer.from(plaintext, 'utf8').toString('base64')
  const n = Math.floor(b64.length / 3)
  const reordered = b64.slice(-n) + b64.slice(n, -n) + b64.slice(0, n)
  let out = ''
  for (const ch of reordered) {
    out += ch === '=' ? '$' : BODY_ALPHABET[BASE64_ALPHABET.indexOf(ch)]
  }
  return out
}

/**
 * 计算一次推理请求的 COSY 签名。
 *
 * `sig = md5(payloadB64 + '\n' + cosyKey + '\n' + date + '\n' + 编码后body + '\n' + pathSig)`。
 *
 * @param payloadB64 `Authorization` 载荷（base64）。
 * @param cosyKey 请求头 `Cosy-Key`（RSA 密文，base64）。
 * @param date 秒级时间戳（请求头 `Cosy-Date`）。
 * @param body 编码后的请求体（不是明文）。
 * @param pathSig **去掉 `/algo` 前缀**的 pathname。
 */
export function signInferRequest(
  payloadB64: string,
  cosyKey: string,
  date: string,
  body: string,
  pathSig: string,
): string {
  return createHash('md5')
    .update(`${payloadB64}\n${cosyKey}\n${date}\n${body}\n${pathSig}`)
    .digest('hex')
}

/** 生成一次请求的 UUID（与 COSY 载荷同格式）。 */
function newRequestId(): string {
  return crypto.randomUUID()
}

/**
 * Qoder 加密推理客户端（纯 JS）。
 *
 * 实例持有一份运行时鉴权字段（`encrypt_user_info` / `key`），用于反复生成
 * 加密推理请求。一个账号一个实例即可；`dispose()` 无资源需要释放（保留
 * 方法仅为兼容旧调用点）。
 */
export class QoderEncryptedInfer {
  private readonly fields: QoderRuntimeAuthFields
  private readonly user: QoderWasmUserInfo
  private readonly metadata: QoderClientMetadata
  private readonly host: string
  private readonly machineId: string
  private readonly version: string

  private constructor(
    fields: QoderRuntimeAuthFields,
    options: {
      user: QoderWasmUserInfo
      machineId: string
      metadata: QoderClientMetadata
      host: string
      clientVersion?: string
    },
  ) {
    this.fields = fields
    this.user = options.user
    this.metadata = options.metadata
    this.host = options.host
    this.machineId = options.machineId
    this.version = options.clientVersion ?? COSY_VERSION
  }

  /** 创建客户端（生成运行时鉴权字段）。 */
  static async create(options: {
    user: QoderWasmUserInfo
    machineId: string
    metadata: QoderClientMetadata
    host: string
    clientVersion?: string
  }): Promise<QoderEncryptedInfer> {
    return new QoderEncryptedInfer(generateRuntimeAuthFields(options.user), options)
  }

  /**
   * 构造加密推理请求（url / headers / body）。
   *
   * ⚠️ 返回的 `headers` **必须原样透传**：`Authorization` 是
   * `Bearer COSY.<载荷>.<签名>`，用普通 `Bearer <token>` 覆盖会
   * `403 Signature invalid`。
   */
  prepareInfer(ask: QoderInferAsk): QoderInferRequest {
    const payload = buildQoderInferPayload(ask)
    const body = encodeInferBody(JSON.stringify(payload))
    const date = String(Math.floor(Date.now() / 1000))
    const payloadB64 = Buffer.from(JSON.stringify({
      version: 'v1',
      requestId: newRequestId(),
      info: this.fields.encrypt_user_info,
      cosyVersion: this.version,
      ideVersion: '',
    }), 'utf8').toString('base64')
    const sig = signInferRequest(payloadB64, this.fields.key, date, body, INFER_PATH_SIG)

    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      Authorization: `Bearer COSY.${payloadB64}.${sig}`,
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Content-Type': 'application/json',
      'Cosy-Business-Product': this.metadata.business_product,
      'Cosy-Business-Type': this.metadata.business_type,
      'Cosy-ClientType': this.metadata.client_type,
      'Cosy-Data-Policy': this.user.dataPolicyAgreed === true ? 'agree' : 'disagree',
      'Cosy-Date': date,
      'Cosy-Key': this.fields.key,
      'Cosy-MachineId': this.machineId,
      'Cosy-MachineToken': this.machineId,
      'Cosy-MachineType': '5',
      'Cosy-Scene': this.metadata.scene,
      'Cosy-User': this.user.uid,
      'Cosy-Version': this.version,
      'Login-Version': 'v2',
      'X-Model-Key': ask.modelKey,
      'X-Model-Source': ask.source ?? 'system',
    }
    // 组织身份：有值才发（实测 WASM 在 organization_id='org'、tags=['a','b'] 时
    // 发 `Cosy-Organization-Id: org` 与 `Cosy-Organization-Tags: a,b`；无组织两头都不发）。
    if (this.user.organizationId) headers['Cosy-Organization-Id'] = this.user.organizationId
    if (this.user.organizationTags !== undefined && this.user.organizationTags.length > 0) {
      headers['Cosy-Organization-Tags'] = this.user.organizationTags.join(',')
    }

    return {
      url: `${this.host}${INFER_PATH}?${INFER_QUERY}`,
      headers,
      body,
    }
  }

  /** 兼容旧调用点：实例无原生资源需要释放。 */
  dispose(): void {}
}
