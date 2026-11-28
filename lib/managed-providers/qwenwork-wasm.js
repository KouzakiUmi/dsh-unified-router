// 千问办公加密推理桥：复用 vendor 附带的 `qoder_auth_wasm.wasm` 生成加密请求。
//
// 千问办公与 Qoder 同属一套 COSY 协议（同 WASM、同请求路径、同编码），差异只在
// host、client_type（6）、business product（`qoder_work`）、session_type 与版本常量。
// 本文件移植自 vendor/channel-pack/src/qoder-wasm.ts（源头为 MIT 许可的公开实现），
// glue 保持与 wasm-bindgen 生成物逐字对齐；纯 JS，不依赖 TypeScript 类型剥离。
//
// ⚠️ 生成的 `headers` 必须原样透传：`Authorization` 是 WASM 签出的
// `Bearer COSY.<载荷>.<签名>`，用普通 Bearer 覆盖会 403 Signature invalid。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const WASM_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../qoder-auth-wasm.wasm')

/** 千问办公的 Cosy 版本（生态实测 1.1.32 真机可用；版本门 1.1.52–1.1.71 亦有报告）。 */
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

// ── wasm-bindgen glue（与官方产物对齐） ────────────────────────────────────────

function createGlue() {
  const bytes = readFileSync(WASM_PATH)
  return WebAssembly.compile(bytes).then(module => {
    let exports = {}
    let cachedHeap = null
    let cachedView = null
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true })
    const encoder = new TextEncoder()
    const heap = () => {
      if (cachedHeap === null || cachedHeap.byteLength === 0) {
        cachedHeap = new Uint8Array(exports.memory.buffer)
      }
      return cachedHeap
    }
    const view = () => {
      if (cachedView === null || cachedView.buffer !== exports.memory.buffer) {
        cachedView = new DataView(exports.memory.buffer)
      }
      return cachedView
    }
    const readString = (ptr, len) => decoder.decode(heap().subarray(ptr >>> 0, (ptr >>> 0) + len))

    const objects = new Array(1024).fill(undefined)
    objects.push(undefined, null, true, false)
    let firstFree = objects.length
    const heapObject = index => objects[index]
    const pushObject = value => {
      if (firstFree === objects.length) objects.push(objects.length + 1)
      const index = firstFree
      firstFree = objects[index]
      objects[index] = value
      return index
    }
    const takeObject = index => {
      const value = heapObject(index)
      if (index >= 1028) {
        objects[index] = firstFree
        firstFree = index
      }
      return value
    }

    let lastLength = 0
    const writeString = text => {
      const encoded = encoder.encode(text)
      const ptr = exports.__wbindgen_export2(encoded.length, 1) >>> 0
      heap().subarray(ptr, ptr + encoded.length).set(encoded)
      lastLength = encoded.length
      return ptr
    }

    const callString = invoke => {
      let ptr = 0
      let len = 0
      const stack = exports.__wbindgen_add_to_stack_pointer(-16)
      try {
        invoke(stack)
        const v = view()
        ptr = v.getInt32(stack + 0, true)
        len = v.getInt32(stack + 4, true)
        const isError = v.getInt32(stack + 12, true)
        if (isError) throw takeObject(v.getInt32(stack + 8, true))
        return readString(ptr, len)
      } finally {
        exports.__wbindgen_add_to_stack_pointer(16)
        if (ptr) exports.__wbindgen_export4(ptr, len, 1)
      }
    }

    const callPointer = invoke => {
      const stack = exports.__wbindgen_add_to_stack_pointer(-16)
      try {
        invoke(stack)
        const v = view()
        const isError = v.getInt32(stack + 4, true)
        if (isError) throw takeObject(v.getInt32(stack + 0, true))
        return v.getInt32(stack + 0, true)
      } finally {
        exports.__wbindgen_add_to_stack_pointer(16)
      }
    }

    const guard = (fn, args) => {
      try {
        fn(...args)
      } catch (error) {
        exports.__wbindgen_export(pushObject(error))
      }
    }

    const imports = {
      __wbindgen_object_drop_ref: a => takeObject(a),
      __wbindgen_object_clone_ref: a => pushObject(heapObject(a)),
      __wbindgen_cast_0000000000000001: (a, e) =>
        pushObject(heap().subarray(a >>> 0, (a >>> 0) + e)),
      __wbindgen_cast_0000000000000002: (a, e) => pushObject(readString(a, e)),
      __wbg_set_08463b1df38a7e29: (a, e, t) =>
        pushObject((heapObject(a)).set(heapObject(e), heapObject(t))),
      __wbg_getRandomValues_d49329ff89a07af1: (...a) =>
        guard((x, y) => {
          globalThis.crypto.getRandomValues(heap().subarray(x >>> 0, (x >>> 0) + y))
        }, a),
      __wbg_getRandomValues_c44a50d8cfdaebeb: (...a) =>
        guard((x, y) => {
          (heapObject(x)).getRandomValues(heapObject(y))
        }, a),
      __wbg_crypto_38df2bab126b63dc: a =>
        pushObject((heapObject(a)).crypto),
      __wbg_process_44c7a14e11e9f69e: a =>
        pushObject((heapObject(a)).process),
      __wbg_versions_276b2795b1c6a219: a =>
        pushObject((heapObject(a)).versions),
      __wbg_node_84ea875411254db1: a => pushObject((heapObject(a)).node),
      __wbg_require_b4edbdcf3e2a1ef0: (...a) => guard(a0 => pushObject(module), a),
      __wbg_msCrypto_bd5a034af96bcba6: a =>
        pushObject((heapObject(a)).msCrypto),
      __wbg_randomFillSync_6c25eac9869eb53c: (...a) =>
        guard((x, y) => {
          (heapObject(x)).randomFillSync(takeObject(y))
        }, a),
      __wbg_call_d578befcc3145dee: (...a) =>
        guard((fn, self, arg) => {
          pushObject((heapObject(fn)).call(heapObject(self), heapObject(arg)))
        }, a),
      __wbg_new_with_length_9cedd08484b73942: a => pushObject(new Uint8Array(a >>> 0)),
      __wbg_length_0c32cb8543c8e4c8: a => (heapObject(a)).length,
      __wbg_prototypesetcall_3e05eb9545565046: (a, e, t) => {
        Uint8Array.prototype.set.call(heap().subarray(a >>> 0, (a >>> 0) + e), heapObject(t))
      },
      __wbg_subarray_0f98d3fb634508ad: (a, e, t) =>
        pushObject((heapObject(a)).subarray(e >>> 0, t >>> 0)),
      __wbg_new_99cabae501c0a8a0: () => pushObject(new Map()),
      __wbg_now_88621c9c9a4f3ffc: () => Date.now(),
      __wbg_static_accessor_GLOBAL_THIS_a1248013d790bf5f: () => pushObject(globalThis),
      __wbg_static_accessor_GLOBAL_f2e0f995a21329ff: () => pushObject(globalThis),
      __wbg_static_accessor_SELF_24f78b6d23f286ea: () =>
        globalThis.self === undefined ? 0 : pushObject(globalThis.self),
      __wbg_static_accessor_WINDOW_59fd959c540fe405: () =>
        globalThis.window === undefined ? 0 : pushObject(globalThis.window),
      __wbg___wbindgen_throw_81fc77679af83bc6: (p, l) => {
        throw new Error(readString(p, l))
      },
      __wbg_Error_2e59b1b37a9a34c3: (p, l) => pushObject(new Error(readString(p, l))),
      __wbg___wbindgen_is_object_40c5a80572e8f9d3: id => {
        const v = heapObject(id)
        return typeof v === 'object' && v !== null
      },
      __wbg___wbindgen_is_string_b29b5c5a8065ba1a: id => typeof heapObject(id) === 'string',
      __wbg___wbindgen_is_function_49868bde5eb1e745: id => typeof heapObject(id) === 'function',
      __wbg___wbindgen_is_undefined_c0cca72b82b86f4d: id => heapObject(id) === undefined,
    }

    return WebAssembly.instantiate(module, { './qoder_auth_wasm_bg.js': imports }).then(instance => {
      exports = instance.exports
      return {
        exports,
        heap,
        view,
        readString,
        writeString,
        heapObject,
        pushObject,
        takeObject,
        callString,
        callPointer,
        lastLength: () => lastLength,
      }
    })
  })
}

let gluePromise = null
function getGlue() {
  gluePromise ??= createGlue()
  return gluePromise
}

/** 生成运行时鉴权字段（`encrypt_user_info` / `key`）。 */
async function generateRuntimeAuthFields(user) {
  const g = await getGlue()
  const payload = JSON.stringify({
    uid: user.uid,
    security_oauth_token: user.securityOauthToken,
    organization_id: user.organizationId ?? '',
    organization_tags: user.organizationTags ?? [],
    data_policy_agreed: user.dataPolicyAgreed ?? false,
  })
  const raw = g.callString(stack => {
    const a = g.writeString(payload)
    g.exports.generate_runtime_auth_fields(stack, a, g.lastLength())
  })
  return JSON.parse(raw)
}

/** 千问办公加密推理客户端。 */
export class QwenworkEncryptedInfer {
  constructor(glue, context, host) {
    this.glue = glue
    this.context = context
    this.host = host
  }

  static async create({ user, machineId, host, clientVersion = QWENWORK_COSY_VERSION }) {
    const g = await getGlue()
    const fields = await generateRuntimeAuthFields(user)
    const userInfoJson = JSON.stringify({
      uid: user.uid,
      encrypt_user_info: fields.encrypt_user_info,
      key: fields.key,
      organization_id: user.organizationId ?? '',
      organization_tags: user.organizationTags ?? [],
      data_policy_agreed: user.dataPolicyAgreed ?? false,
    })
    const context = g.callPointer((stack) => {
      const machine = g.writeString(machineId)
      const machineLen = g.lastLength()
      const ver = g.writeString(clientVersion)
      const verLen = g.lastLength()
      const info = g.writeString(userInfoJson)
      const infoLen = g.lastLength()
      const meta = g.writeString(JSON.stringify({
        client_type: QWENWORK_CLIENT_TYPE,
        business_product: QWENWORK_BUSINESS_PRODUCT,
        business_type: QWENWORK_BUSINESS_TYPE,
        scene: QWENWORK_SCENE,
      }))
      const metaLen = g.lastLength()
      g.exports.qodercontext_new(stack, machine, machineLen, ver, verLen, info, infoLen, meta, metaLen)
    })
    return new QwenworkEncryptedInfer(g, context, host)
  }

  /** 构造加密推理请求（url / headers / body）。 */
  prepareInfer(ask) {
    if (!this.context) throw new Error('千问办公加密上下文已释放')
    const g = this.glue
    const payload = buildQwenworkInferPayload(ask)

    const result = g.callPointer((stack) => {
      const host = g.writeString(this.host)
      const hostLen = g.lastLength()
      const body = g.writeString(JSON.stringify(payload))
      const bodyLen = g.lastLength()
      const key = g.writeString(ask.modelKey)
      const keyLen = g.lastLength()
      const source = g.writeString(ask.source ?? 'system')
      const sourceLen = g.lastLength()
      g.exports.qodercontext_prepareInferRequest(
        stack, this.context, host, hostLen, body, bodyLen, key, keyLen, source, sourceLen,
      )
    })

    try {
      const headerMap = g.takeObject(g.exports.requestresult_headers(result))
      const headers = {}
      if (headerMap instanceof Map) {
        for (const [k, v] of headerMap) headers[String(k)] = String(v)
      }

      const readResultString = invoke => {
        let ptr = 0
        let len = 0
        const stack = g.exports.__wbindgen_add_to_stack_pointer(-16)
        try {
          invoke(stack, result)
          // 必须在 WASM 调用之后重新获取 DataView，防止 memory.grow() 导致旧 view detached。
          const v = g.view()
          ptr = v.getInt32(stack + 0, true)
          len = v.getInt32(stack + 4, true)
          return ptr ? g.readString(ptr, len) : ''
        } finally {
          g.exports.__wbindgen_add_to_stack_pointer(16)
          if (ptr) g.exports.__wbindgen_export4(ptr, len, 1)
        }
      }

      return {
        url: readResultString((stack, ptr) => g.exports.requestresult_url(stack, ptr)),
        headers,
        body: readResultString((stack, ptr) => g.exports.requestresult_body(stack, ptr)),
      }
    } finally {
      if (result) g.exports.__wbg_requestresult_free?.(result, 0)
    }
  }

  /** 释放 WASM QoderContext，避免按请求创建导致线性内存泄漏。 */
  dispose() {
    if (!this.context) return
    const ptr = this.context
    this.context = 0
    this.glue.exports.__wbg_qodercontext_free?.(ptr, 0)
  }
}

/** 供测试隔离/复位。 */
export const __testing = {
  resetGlue() {
    gluePromise = null
  },
  wasmPath: WASM_PATH,
}
