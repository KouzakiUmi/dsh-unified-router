// 千问办公（QwenWork）加密推理请求的纯 JS 实现。
//
// 原实现（qwenwork-wasm.js）复用 Qoder 官方客户端的 `qoder-auth-wasm.wasm`
// 生成请求；该二进制再分发许可不明确，现已换成与 Qoder 侧相同的纯 JS 复现，
// 算法经逐字节验证（2026-12）：
//
// - **请求体**：标准 base64 → 按 n = floor(L/3) 切三段倒序 → 自定义 64 字符
//   字母表 → '=' 换成 '$'。不是加密，没有密钥。
// - **签名**：md5(payloadB64\ncosyKey\ndate\n编码后body\npathSig)。
// - **鉴权字段**：tempKey = UUID v4（随机 16 字节倒序后设版本/变体位）去横线
//   前 16 字符；key = RSA PKCS#1 v1.5 加密 tempKey；encrypt_user_info =
//   AES-128-CBC（key = IV = tempKey）加密身份 JSON 原字符串。
//
// ⚠️ 生成的 `headers` 必须原样透传：`Authorization` 是签出的
// `Bearer COSY.<载荷>.<签名>`，用普通 Bearer 覆盖会 403 Signature invalid。
import { createCipheriv, createHash, constants, publicEncrypt, randomBytes } from 'node:crypto'

/** 1024 位 COSY 服务端公钥（与 qoder-cosy.ts / qoder-request.ts 同一把）。 */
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
 * 签名覆盖的路径：去掉 `/algo` 前缀的 pathname。
 *
 * ⚠️ 用完整路径算签名会 403 Signature invalid（WASM 实测与 qoder-cosy.ts
 * 的 pathSigOf 同规则）。
 */
const INFER_PATH_SIG = INFER_PATH.replace(/^\/algo/, '')

/** 请求体编码的自定义字母表（与 Qoder 同表）。 */
const BODY_ALPHABET = '_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!'
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export const QWENWORK_COSY_VERSION = '1.1.32'
/** 千问办公的 CLI 身份是 6（5 是 Qoder CLI 的值）。 */
export const QWENWORK_CLIENT_TYPE = '6'
export const QWENWORK_BUSINESS_PRODUCT = 'qoder_work'
export const QWENWORK_BUSINESS_TYPE = 'agent'
export const QWENWORK_SCENE = 'assistant'
/** 千问办公目录缺省上下文（`max_input_tokens` 缺省 180_000）。 */
export const QWENWORK_DEFAULT_CONTEXT = 180_000

/**
 * 思考档位 → 上游 `reasoning_budget_tokens`（官方 effortFromBudget 的逆函数）。
 * 未知档位返回 undefined（不发预算，交给上游默认）。
 */
export function reasoningBudgetFor(effort) {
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
 * 结构复刻 Qoder 官方 CLI worker 的 `bTr()`；千问办公差异：
 * - `session_type` 恒为 `qoder_work`；
 * - `business` 必须带 `product`/`version`/`type`/`stage`（缺字段会被路由到故障节点）；
 * - `parameters.context_length` 恒发（长对话缺该字段会被中途拒绝）；
 * - `tools` 恒为空数组（无工具时省略键会让模型臆造工具调用）。
 */
export function buildQwenworkInferPayload(ask, requestId = crypto.randomUUID()) {
  const isReasoning = ask.isReasoning ?? false
  const text = ask.userText ?? ''
  const parameters = {}
  if (ask.maxTokens !== undefined) parameters.max_tokens = ask.maxTokens
  if (ask.reasoningEffort !== undefined) {
    // 官方只认 `none` 表示关闭思考；DSH 规范名 `off` 必须翻译。
    const effort = ask.reasoningEffort === 'off' ? 'none' : ask.reasoningEffort
    parameters.reasoning_effort = effort
    if (effort !== 'none') parameters.reasoning_budget_tokens = reasoningBudgetFor(effort)
    parameters.enable_thinking = effort !== 'none'
  }
  parameters.context_length = ask.contextWindow ?? ask.maxInputTokens ?? QWENWORK_DEFAULT_CONTEXT

  const messages = []
  for (const m of ask.history ?? []) {
    messages.push({
      role: m.role,
      content: m.content,
      ...(m.tool_calls === undefined ? {} : { tool_calls: m.tool_calls }),
      ...(m.tool_call_id === undefined ? {} : { tool_call_id: m.tool_call_id }),
    })
  }
  if (messages.length === 0) messages.push({ role: 'user', content: text })

  const beginAt = Date.now()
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
    session_type: ask.sessionType ?? 'qoder_work',
    aliyun_user_type: '',
    model_config: {
      key: ask.modelKey,
      display_name: ask.displayName ?? '',
      model: '',
      format: ask.format ?? 'openai',
      is_vl: ask.isVl ?? false,
      is_reasoning: isReasoning,
      api_key: '',
      url: '',
      source: ask.source ?? 'system',
      max_input_tokens: ask.maxInputTokens ?? ask.contextWindow ?? QWENWORK_DEFAULT_CONTEXT,
    },
    custom_model: null,
    system: ask.systemText ? [{ type: 'text', text: ask.systemText }] : [],
    messages,
    tools: ask.tools ?? [],
    // 顶层 `reasoningEffort` 与 `parameters.reasoning_effort` 双写（官方客户端行为）。
    ...(ask.reasoningEffort === undefined ? {} : {
      reasoningEffort: ask.reasoningEffort === 'off' ? 'none' : ask.reasoningEffort,
    }),
    parameters,
    business: ask.business ?? {
      product: QWENWORK_BUSINESS_PRODUCT,
      version: QWENWORK_COSY_VERSION,
      type: QWENWORK_BUSINESS_TYPE,
      id: requestId,
      begin_at: beginAt,
      name: text.slice(0, 120),
      stage: 'start',
    },
  }
}


/**
 * 身份 JSON（`generateRuntimeAuthFields` 加密的明文）。
 *
 * ⚠️ 字段顺序是协议的一部分；WASM 侧加密的就是这条 JSON 的原字符串。
 */
export function buildAuthFieldsPlaintext({ uid, securityOauthToken, organizationId, organizationTags, dataPolicyAgreed }) {
  return JSON.stringify({
    uid,
    security_oauth_token: securityOauthToken,
    organization_id: organizationId ?? '',
    organization_tags: organizationTags ?? [],
    data_policy_agreed: dataPolicyAgreed ?? false,
  })
}

/**
 * 生成运行时鉴权字段（`encrypt_user_info` / `key`）。
 *
 * 算法（已用受控随机源逐字节验证）：
 * 1. 16 字节随机数**整串倒序**，设 UUID v4 版本位（第 7 字节 0x40）与变体位
 *    （第 9 字节 0x80），得到 32 位小写 hex；
 * 2. tempKey = hex 前 16 字符（ASCII 16 字节）；
 * 3. `key` = RSA PKCS#1 v1.5 加密 tempKey（1024 位公钥 → 128 字节密文）；
 * 4. `encrypt_user_info` = AES-128-CBC（key = IV = tempKey）+ PKCS7。
 */
export function generateRuntimeAuthFields(user) {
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
 * 标准 base64 → 设 n = floor(L/3)，切成前/中/后三段并倒序拼成「后中前」→
 * 换成自定义字母表 → '=' 换成 '$'。不是加密，没有密钥。
 */
export function encodeInferBody(plaintext) {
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
 * 计算一次推理请求的 COSY 签名：
 * md5(payloadB64 + '\n' + cosyKey + '\n' + date + '\n' + 编码后body + '\n' + pathSig)。
 * pathSig 必须是去掉 `/algo` 前缀的 pathname。
 */
export function signInferRequest(payloadB64, cosyKey, date, body, pathSig) {
  return createHash('md5')
    .update(`${payloadB64}\n${cosyKey}\n${date}\n${body}\n${pathSig}`)
    .digest('hex')
}

/** 千问办公加密推理客户端（纯 JS）。 */
export class QwenworkEncryptedInfer {
  constructor(fields, host, version, machineId, uid, dataPolicyAgreed, organizationId, organizationTags) {
    this.fields = fields
    this.host = host
    this.version = version
    this.machineId = machineId
    this.uid = uid
    this.dataPolicyAgreed = dataPolicyAgreed
    this.organizationId = organizationId
    this.organizationTags = organizationTags
  }

  static async create({ user, machineId, host, clientVersion = QWENWORK_COSY_VERSION }) {
    const fields = generateRuntimeAuthFields(user)
    return new QwenworkEncryptedInfer(
      fields,
      host,
      clientVersion,
      machineId,
      user.uid,
      user.dataPolicyAgreed === true,
      user.organizationId,
      user.organizationTags,
    )
  }

  /** 构造加密推理请求（url / headers / body）。 */
  prepareInfer(ask) {
    const payload = buildQwenworkInferPayload(ask)
    const body = encodeInferBody(JSON.stringify(payload))
    const date = String(Math.floor(Date.now() / 1000))
    const payloadB64 = Buffer.from(JSON.stringify({
      version: 'v1',
      requestId: crypto.randomUUID(),
      info: this.fields.encrypt_user_info,
      cosyVersion: this.version,
      ideVersion: '',
    }), 'utf8').toString('base64')
    const sig = signInferRequest(payloadB64, this.fields.key, date, body, INFER_PATH_SIG)

    const headers = {
      Accept: 'text/event-stream',
      Authorization: `Bearer COSY.${payloadB64}.${sig}`,
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Content-Type': 'application/json',
      'Cosy-Business-Product': QWENWORK_BUSINESS_PRODUCT,
      'Cosy-Business-Type': QWENWORK_BUSINESS_TYPE,
      'Cosy-ClientType': QWENWORK_CLIENT_TYPE,
      'Cosy-Data-Policy': this.dataPolicyAgreed ? 'agree' : 'disagree',
      'Cosy-Date': date,
      'Cosy-Key': this.fields.key,
      'Cosy-MachineId': this.machineId,
      'Cosy-MachineToken': this.machineId,
      'Cosy-MachineType': '5',
      'Cosy-Scene': QWENWORK_SCENE,
      'Cosy-User': this.uid,
      'Cosy-Version': this.version,
      'Login-Version': 'v2',
      'X-Model-Key': ask.modelKey,
      'X-Model-Source': ask.source ?? 'system',
    }
    // 组织身份：有值才发（与 Qoder 侧同规则）。
    if (this.organizationId) headers['Cosy-Organization-Id'] = this.organizationId
    if (Array.isArray(this.organizationTags) && this.organizationTags.length > 0) {
      headers['Cosy-Organization-Tags'] = this.organizationTags.join(',')
    }

    return {
      url: `${this.host}${INFER_PATH}?${INFER_QUERY}`,
      headers,
      body,
    }
  }

  /** 兼容旧调用点：实例无原生资源需要释放。 */
  dispose() {}
}
