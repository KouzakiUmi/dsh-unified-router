import { apiQuotaAmount as amount, apiQuotaWindow as windowOf } from '../apikey-quota-projection.js'
import { withPiAiModelSpec } from '../pi-ai-catalog.js'
import { readableModelName } from '../model-catalog.js'
import { channelSpec } from '../channel-specs.js'
import { object, validId, modelSpecForId, parseCstTimeMs, meteredCatalog, openAiModels, supportedId, positiveInt } from './shared.js'

/* --------------------- 百度千帆 Token Plan 个人版 --------------------- */

// 官方文档：
// - 模型范围与专属错误码：https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6（2027-01-02 复核）
// - 模型规格：https://cloud.baidu.com/doc/qianfan/s/rmh4stp0j（更新时间 2026-12-30）
// - 深度思考参数（thinking / reasoning_effort）：https://cloud.baidu.com/doc/qianfan-docs/s/Wm95lyynv（更新时间 2026-12-14）
// - 模型默认参数：https://cloud.baidu.com/doc/qianfan/s/6mh4stoyf
const QIANFAN_EFFORT_DEEPSEEK = ['off', 'high', 'max']
const QIANFAN_ERNIE_FLASH = 'ernie-5.5-flash-preview'
const QIANFAN_EFFORT_ERNIE_FLASH = ['off', 'low', 'medium', 'high']
const QIANFAN_EFFORT_ERNIE_LIGHT = ['off', 'low', 'high', 'max']
const QIANFAN_EFFORT_TOGGLE = ['off', 'high']
const QIANFAN_EFFORT_ALWAYS_ON = ['high']

// Token Plan 个人版官方支持模型（2027-01-02 抓取个人版页面的 API 指定模型表）：
// ernie-5.5-flash-preview、ernie-light-dt-1.0、deepseek-v4.1-flash-1017、
// deepseek-v4-pro-0813（标「即将下线」）、glm-5.3、glm-5.3-flash，以及控制台路由
// 别名 qianfan-code-latest。旧表里的 deepseek-v4.1-flash / deepseek-v4-pro /
// deepseek-v4-flash-0731 / glm-5.2 / glm-5.1 已不在当前 Token Plan 支持名单，
// 从兜底表删除（目录仍以上游 /v2/tokenplan/personal/models 为准）。
// 官方页的 unlimited-ocr-2 是文档解析模型（仅积分制），chat 目录仍按 -ocr 过滤。
const QIANFAN_SPECS = {
  [QIANFAN_ERNIE_FLASH]: {
    name: 'ERNIE 5.5 Flash Preview', context: 1_000_000, output: 1_000_000, defaultOutput: 65_536, attachment: false,
    efforts: QIANFAN_EFFORT_ERNIE_FLASH, defaultEffort: 'high', mode: 'thinking',
  },
  'ernie-light-dt-1.0': {
    name: 'ERNIE Light DT 1.0', context: 1_000_000, output: 131_072, attachment: false,
    efforts: QIANFAN_EFFORT_ERNIE_LIGHT, defaultEffort: 'max', mode: 'effort',
  },
  'deepseek-v4.1-flash-1017': {
    name: 'DeepSeek V4.1 Flash 1017', context: 1_000_000, output: 393_216, attachment: true,
    efforts: QIANFAN_EFFORT_DEEPSEEK, defaultEffort: 'high', mode: 'effort',
  },
  // 家族基线（不是当前 Token Plan 官方名单条目，不进 fallback）：日期快照（1017/1214）
  // 经 datedBaseId 继承同一组规格；不带日期的 id 由上游目录决定是否出现。
  'deepseek-v4.1-flash': {
    name: 'DeepSeek V4.1 Flash', context: 1_000_000, output: 393_216, attachment: true,
    efforts: QIANFAN_EFFORT_DEEPSEEK, defaultEffort: 'high', mode: 'effort',
  },
  'deepseek-v4-pro-0813': {
    // 官方模型列表（2026-12-30）：上下文 1M、最大输出 393,216。
    name: 'DeepSeek V4 Pro 0813', context: 1_000_000, output: 393_216, attachment: false,
    efforts: QIANFAN_EFFORT_DEEPSEEK, defaultEffort: 'high', mode: 'effort',
  },
  'glm-5.3': {
    name: 'GLM 5.3', context: 1_000_000, output: 131_072, attachment: false,
    efforts: QIANFAN_EFFORT_ALWAYS_ON, defaultEffort: 'high', mode: 'thinking',
  },
  'glm-5.3-flash': {
    name: 'GLM 5.3 Flash', context: 1_000_000, output: 131_072, attachment: true,
    efforts: QIANFAN_EFFORT_ALWAYS_ON, defaultEffort: 'high', mode: 'thinking',
  },
  'qianfan-code-latest': {
    name: 'Qianfan Code Latest', context: 0, output: 0, attachment: false,
    efforts: QIANFAN_EFFORT_TOGGLE, defaultEffort: 'high', mode: 'thinking',
  },
}

const qianfanRow = id => {
  const known = modelSpecForId(QIANFAN_SPECS, id)
  const efforts = known?.efforts ?? []
  return {
    id,
    name: QIANFAN_SPECS[id]?.name ?? readableModelName(id),
    context: known?.context ?? 0,
    output: known?.output ?? 0,
    ...(known?.defaultOutput ? { defaultOutput: known.defaultOutput } : {}),
    compat: { supportsReasoningEffort: false },
    attachment: known?.attachment ?? false,
    reasoning: efforts.length > 0,
    efforts: [...efforts],
    defaultEffort: known?.defaultEffort,
  }
}


const QIANFAN_CONSOLE_HEADERS = session => ({
  cookie: session,
  accept: 'application/json',
  'x-requested-with': 'XMLHttpRequest',
})

export const qianfan = {
  id: 'qianfan',
  title: channelSpec('qianfan').title,
  endpoint: 'https://qianfan.baidubce.com',
  chatPath: '/v2/tokenplan/personal/chat/completions',
  baseUrl: 'https://qianfan.baidubce.com/v2/tokenplan/personal',
  credentialRef: 'UNIFIED_ROUTER_QIANFAN_API_KEY',
  consoleCredentialRef: 'UNIFIED_ROUTER_QIANFAN_CONSOLE',
  consoleLogin: {
    url: 'https://console.bce.baidu.com/qianfan/resource/token-plan',
    cookieUrls: ['https://console.bce.baidu.com', 'https://bce.baidu.com', 'https://baidu.com'],
    cookieDomains: ['console.bce.baidu.com', 'bce.baidu.com', 'baidu.com'],
    // 统计类 Cookie 每次访问都换值，会让「两次收割一致才落盘」的复验永远不收口。
    ignoreCookies: /^(?:Hm_|_ga|_gid|_gat|_clck|_clsk)/i,
    async verify(cookie, fetchJson, signal) {
      const json = await fetchJson({
        url: 'https://console.bce.baidu.com/api/qianfan/charge/tokenPlanPersonal/resource',
        headers: QIANFAN_CONSOLE_HEADERS(cookie),
      }, signal)
      return json?.success === true && Array.isArray(json?.result?.items)
    },
  },
  catalog: {
    fallbackOnEmpty: true,
    request(key) {
      return {
        url: 'https://qianfan.baidubce.com/v2/tokenplan/personal/models',
        headers: { authorization: 'Bearer ' + key },
      }
    },
    parse(json) {
      if (!object(json) || !Array.isArray(json.data)) return []
      const rows = []
      const seen = new Set()
      for (const entry of json.data) {
        if (!object(entry) || !validId(entry.id) || seen.has(entry.id)) continue
        // 实测（2026-11-26）：目录含专用 OCR 模型（unlimited-ocr-2），走 chat/completions 回 400。
        // 官方 2027-01-02 的 Token Plan 支持表仍把 unlimited-ocr-2 列为文档解析模型（仅积分制），
        // 不进入对话选择器；只过滤 -ocr，不误伤其他目录模型。
        if (entry.id.toLowerCase().includes('-ocr')) continue
        seen.add(entry.id)
        rows.push(qianfanRow(entry.id))
      }
      return rows
    },
    next() { return undefined },
    // 能力来自本地规格而非目录响应；旧缓存恢复时重新应用当前规格。
    restore: row => ({ ...row, ...qianfanRow(row.id) }),
  },
  // 兜底只放当前官方 Token Plan 个人版页面列出的模型（+ 控制台路由别名）。
  fallback: [
    'ernie-5.5-flash-preview',
    'ernie-light-dt-1.0',
    'deepseek-v4.1-flash-1017',
    'deepseek-v4-pro-0813',
    'glm-5.3',
    'glm-5.3-flash',
    'qianfan-code-latest',
  ].map(qianfanRow),
  normalizeEffort(model, effort) {
    // 旧会话保存的档位在进入宿主适配器校验前归一化。
    return effort
  },
  requestBody(body, row, effort) {
    // 始终移掉通用适配器的档位字段；随后只合并千帆支持的方言。
    const { reasoning_effort: _genericEffort, ...payload } = body
    if (body.model === QIANFAN_ERNIE_FLASH) {
      // 千帆深度思考指南标明 Flash 固定 High，不发强度或不支持的思考预算/策略。
      // thinking 对象单独控制启停，不与通用布尔开关混用。
      delete payload.enable_thinking
      delete payload.thinking_budget
      delete payload.thinking_strategy
      const selected = this.normalizeEffort(body.model, effort)
      const configured = row?.id === body.model ? row.effectiveEffort : undefined
      const hasSelected = ['off', 'low', 'medium', 'high'].includes(selected)
      const off = selected === 'off' || !hasSelected && configured === 'off'
      // 单参数（官方《精细控制思考过程》：不建议同时使用多个思维链控制参数；与千帆按量同口径）：
      // low / medium 只发 reasoning_effort（思考默认开启）；high 显式开启；off 显式关闭。
      if (!off && (selected === 'low' || selected === 'medium')) payload.reasoning_effort = selected
      else payload.thinking = { type: off ? 'disabled' : 'enabled' }
    }
    const cap = Math.min(row?.output > 0 ? row.output : Infinity, row?.maxOutputLength ?? Infinity)
    if (Number.isSafeInteger(payload.max_tokens) && payload.max_tokens > cap) payload.max_tokens = cap
    return payload
  },
  effortBody(effort, row) {
    if (!Array.isArray(row?.efforts) || !row.efforts.includes(effort)) return undefined
    if (effort === 'off') return { thinking: { type: 'disabled' } }
    const mode = modelSpecForId(QIANFAN_SPECS, row.id)?.mode ?? 'thinking'
    return mode === 'effort'
      ? { thinking: { type: 'enabled' }, reasoning_effort: effort }
      : { thinking: { type: 'enabled' } }
  },
  balance: null, // 官方 OpenAPI 无余额接口，额度走控制台会话
  consoleQuota: {
    consoleUrl: 'https://console.bce.baidu.com/qianfan/resource/token-plan',
    baseUrl: 'https://console.bce.baidu.com/api/qianfan',
    credentialEnv: 'UNIFIED_ROUTER_QIANFAN_CONSOLE',
    headers: QIANFAN_CONSOLE_HEADERS,
    paths: ['/charge/tokenPlanPersonal/resource'],
    pick: json => (json?.success === true && Array.isArray(json?.result?.items) ? json.result.items : null),
    read([items]) {
      if (!Array.isArray(items) || !items.length) return { windows: [], gifts: [], balance: null }
      const now = Date.now()
      // 跳过已释放或已过期的历史订单；不读取响应中的 apiKey 字段。
      const active = items.find(item => {
        if (!object(item)) return false
        if (String(item.resourceStatus ?? '').toLowerCase() === 'released') return false
        const expiresMs = parseCstTimeMs(item.expiresAt)
        return expiresMs === null || expiresMs > now
      })
      if (!active) return { windows: [], gifts: [], balance: null }
      const expiresMs = parseCstTimeMs(active.expiresAt)
      const resetInMs = expiresMs !== null && expiresMs > now ? Math.round(expiresMs - now) : undefined
      const isCredit = String(active.billingMode ?? '').toLowerCase() === 'credit'
        || active.totalCredits !== undefined || active.usedCredits !== undefined
      const win = isCredit
        ? windowOf('monthly-credits', active.usedCredits, active.totalCredits, null, resetInMs)
        : windowOf('monthly-tokens', active.usedTokens, active.totalTokens, null, resetInMs)
      return { windows: win ? [win] : [], gifts: [], balance: null }
    },
    expiredCodes: ['401', '403'],
    expiredPattern: /未登录|登录|not.?log|unauth|session/i,
  },
  rateLimit: {
    scanOnOk: false,
    codes: {
      token_plan_person_rate_limit_exceeded: 'rpm',
      rate_limit_exceeded: 'rpm',
    },
    exhaustedCodes: ['token_quota_exceeded', 'quota_exceeded'],
  },
}

// 千帆 `type` 是**可选**字段（官方模型列表文档标可选，响应示例里有的行没有它）：
// 缺失按 chat 处理，只有明确写了别的类型才排除。写成 `type === 'chat'` 会把
// 省略该字段的在线对话模型整条丢掉 —— 这是「拉不到模型」的一种真实成因。
//
// ⚠️ 实测 2026-12-02 上游 `/v2/models` 的 type 词表比「chat」宽：
//   chat(11) / multimodal(3) / image2text(4) / embeddings(6) / text2image(1) / video(2)
// `multimodal`（glm-5.3-flash、deepseek-v4.1-flash-1017）与 `image2text`（qwen3.5 系列）
// **都是 `/v2/chat/completions` 上的对话模型**，旧实现只认 `chat` 会把它们整条丢掉
// （27 条里只剩 11 条）。embeddings / text2image / video 才是真的非对话。
const QIANFAN_CHAT_TYPES = Object.freeze(new Set(['chat', 'multimodal', 'image2text']))
const notChatType = row => typeof row.type === 'string' && row.type !== '' && !QIANFAN_CHAT_TYPES.has(row.type)

/**
 * 千帆的纯上下文窗口。
 *
 * 上游 `context_length` 是输入+输出的**总预算**，`max_tokens` 是输出上限，
 * 两者相减才是原厂上下文窗口（实测逐条吻合，见 qianfanApi 的 parse 注释）。
 * `max_tokens` 缺失或为 null（embeddings / text2image / video）时退回 `context_length`。
 */
const qianfanContextWindow = row => {
  const total = positiveInt(row?.context_length)
  const output = positiveInt(row?.max_tokens)
  if (total <= 0) return 0
  return output > 0 && total > output ? total - output : total
}
// `endpoints` 官方文档标 string、响应示例实际是数组；两种形态都接受，
// 只有「明确列出了端点、且其中没有一条是 chat 补全」才排除。缺失/空数组/不可判时
// 不挡 —— 目录端点普遍不回这个字段，按缺失处理才不会把在线对话模型整条丢掉。
//
// ⚠️ 必须按**规范化路径尾段**比对，不能用 `includes('/chat/completions')`：
// 那只要求子串出现，`.../v2/chat/completions-extra` 之类也会命中；反过来
// 只写 `chat/completions`（无前导斜杠）的合法形态会被漏掉。
const isChatEndpoint = entry => {
  if (typeof entry !== 'string' || !entry.trim()) return false
  const path = entry.trim().split(/[?#]/, 1)[0].replace(/\/+$/, '')
  return /(?:^|\/)chat\/completions$/.test(path)
}
const endpointsAllowChat = row => {
  if (typeof row.endpoints === 'string') {
    const value = row.endpoints.trim()
    return value === '' || value.split(/[,;\s]+/).some(isChatEndpoint)
  }
  if (!Array.isArray(row.endpoints) || row.endpoints.length === 0) return true
  return row.endpoints.some(isChatEndpoint)
}

// 官方《深度思考》支持清单（https://cloud.baidu.com/doc/qianfan-docs/s/Wm95lyynv，
// 正文更新 2026-12-14；2027-01-02 复核）逐条登记。**只登记文档明确给出档位、或明确
// 「仅支持开启」的模型**，表外模型保持无档位（不猜）。
// - ERNIE-5.5-Flash-Preview：官方模型默认参数页（/doc/qianfan/s/6mh4stoyf）与同页单独
//   条目都写 reasoning_effort 取值范围 low/medium/high、默认 high；Generic 段「low/medium
//   映射为 high」不覆盖这条逐模型声明，故保留三档 + off（thinking 可关闭）。
// - DeepSeek 系列：Generic 可选值 high/max（low/medium→high、xhigh→max），thinking 可切换
//   启停，发布 off/high/max（映射档不另列）；deepseek-v4.1-flash-1214 支持
//   reasoning_effort=none 关闭思考。
// - GLM-5.3 / GLM-5.3-Flash：仅支持开启，发布 high；GLM-5.2 / 5.1 / 5：仅 thinking 开关。
// - 旧表里的 deepseek-v4-flash-0731 已不在当前支持清单，删除该条。
const QIANFAN_API_EFFORTS = Object.freeze({
  'ernie-5.5-flash-preview': ['off', 'low', 'medium', 'high'],
  'ernie-light-dt-1.0': ['off', 'low', 'high', 'max'],
  'deepseek-v4-pro': ['off', 'high', 'max'],
  'deepseek-v4-pro-0813': ['off', 'high', 'max'],
  'deepseek-v4.1-flash': ['off', 'high', 'max'],
  'deepseek-v4.1-flash-1017': ['off', 'high', 'max'],
  'deepseek-v4.1-flash-1214': ['off', 'high', 'max'],
  // 官方《深度思考》thinking 支持清单含 GLM-5.2 / 5.1 / 5（开启 / 关闭），强度未给分档。
  'glm-5.2': ['off', 'high'],
  'glm-5.1': ['off', 'high'],
  'glm-5': ['off', 'high'],
  'glm-5.3': ['high'],
  'glm-5.3-flash': ['high'],
})

// 千帆按量渠道的思考方言。
//
// 官方口径（2026-12-01 直接读官方 HTML 核实）：
// - https://cloud.baidu.com/doc/qianfan-api/s/wmwbl48n4（正文更新 2026-11-26）：
//   `POST /v2/chat/completions` 的 `thinking.type` 取 `enabled`/`disabled`，
//   ERNIE-5.5-Flash-Preview「支持开启或关闭思考，默认开启」。
// - https://cloud.baidu.com/doc/qianfan-docs/s/Wm95lyynv（正文更新 2026-11-24）：
//   Flash 在 `thinking` 对象的支持清单里（**不在** `enable_thinking` 布尔开关清单里），
//   `reasoning_effort` 默认 high、取值 low/medium/high；同页通用段又说 low/medium
//   会兼容映射为 high —— 所以「发了 low/medium 就一定有不同效果」没有官方保证。
// - 同站指南《精细控制思考过程》开头写「不建议同时使用多个思维链控制参数」。
//
// 因此这里是**单参数**策略，不双发（双发是否被接受无官方证据，且被明确不建议）：
// - 实际档为 `high`（含官方默认）→ 只发 `thinking:{type:'enabled'}`，不再依赖默认值；
// - 实际档为 `low`/`medium` → 只发 `reasoning_effort`，思考由官方默认开启保持；
// - 实际档为 `off` → 只发 `thinking:{type:'disabled'}`。
//
// ⚠️ 判据必须是**实际生效的档位**，不能拿 `effort == null` 当「默认档」分支：
// 装配层（vendor 的 `withReclassifiedStream`）通常已经把模型默认档补进请求选项，
// 到这里几乎永远是非空值；而且 `lib/apikey-llm.js` 在档位缺席时压根不会调用本函数。
//
// ⚠️ 也别照搬 Token Plan 那条 `requestBody` 分支：它把 low/medium 折叠成 high、
// 允许落到 `disabled`，还带套餐自己的输出封顶。
const qianfanApiEffortBody = (effort, row) => {
  const efforts = Array.isArray(row?.efforts) ? row.efforts : []
  // 档位不受支持（含「仅支持开启」模型收到 off）→ 不发任何思考字段。
  if (!efforts.includes(effort)) return undefined
  if (effort === 'off') return { thinking: { type: 'disabled' } }
  // `high` 是官方默认档：显式发开启字段，不依赖服务端默认值。
  if (effort === 'high') return { thinking: { type: 'enabled' } }
  return { reasoning_effort: effort }
}

// 专用（非通用对话）模型：官方确有 `/v2/chat/completions`，但只服务文档解析/
// 结构化决策，放进通用对话选择器会让模型选到不能聊的条目。
const QIANFAN_API_NON_CHAT_IDS = Object.freeze(new Set(['unlimited-ocr-2']))

export const qianfanApi = {
  id: 'qianfan-api', title: '千帆 API · 按量', endpoint: 'https://qianfan.baidubce.com',
  baseUrl: 'https://qianfan.baidubce.com/v2', chatPath: '/v2/chat/completions', credentialRef: 'UNIFIED_ROUTER_QIANFAN_STANDARD_API_KEY',
  catalog: meteredCatalog('https://qianfan.baidubce.com/v2/models', json => openAiModels(json)
    .filter(row => supportedId(row) && row.status !== 'offline' && !notChatType(row)
      && endpointsAllowChat(row) && !QIANFAN_API_NON_CHAT_IDS.has(row.id))
    .map(row => {
      // 思考档位按官方支持清单逐条声明（QIANFAN_API_EFFORTS），表外模型不声明。
      const efforts = modelSpecForId(QIANFAN_API_EFFORTS, row.id) ?? []
      // `attachment` 保持「上游没说」的语义（不写该键）：pi-ai 才能按原厂口径补图。
      const modalities = Array.isArray(row.architecture?.input_modalities)
        ? row.architecture.input_modalities.filter(value => typeof value === 'string') : undefined
      // ⚠️ 千帆 `context_length` 是**输入+输出的总预算**，不是纯上下文窗口。
        // 实测 2026-12-02 逐条验证：`ctx - max_tokens` 恰好等于原厂上下文窗口
        // （1179648-131072=1048576、1441792-393216=1048576、294912-32768=262144、
        //  2097152-1048576=1048576、407552-65536=342016、248832-65536=183296）。
        // 旧实现直接拿 `context_length` 当上下文窗口，把窗口**高估了一个输出预算**
        // （1.375M 而非 1M），设置页的上下文分段与预算校验随之偏松。
      const model = withPiAiModelSpec({
        id: row.id,
        name: typeof row.model_name === 'string' && row.model_name.trim() ? row.model_name : readableModelName(row.id),
        context: qianfanContextWindow(row), output: positiveInt(row.max_tokens),
        ...(modalities === undefined ? {} : { attachment: modalities.some(value => value.toLowerCase() === 'image') }),
      })
      return { ...model, efforts, reasoning: efforts.length > 0, defaultEffort: efforts.length ? 'high' : undefined,
        compat: { supportsReasoningEffort: false } }
    })),
  fallback: [], effortBody: qianfanApiEffortBody,
  // 官方错误码（千帆 /v2 OpenAI 兼容）：RPM / TPM（含输入、输出分项）限流。
  rateLimit: {
    scanOnOk: false,
    codes: {
      rpm_rate_limit_exceeded: 'rpm',
      tpm_rate_limit_exceeded: 'tpm',
      input_tpm_rate_limit_exceeded: 'tpm',
      output_tpm_rate_limit_exceeded: 'tpm',
    },
  },
}
