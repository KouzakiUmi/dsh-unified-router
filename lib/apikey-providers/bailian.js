import { apiQuotaAmount as amount } from '../apikey-quota-projection.js'
import { withPiAiModelSpec } from '../pi-ai-catalog.js'
import { readableModelName } from '../model-catalog.js'
import { channelSpec } from '../channel-specs.js'
import { MEDIA_MOUNT as BAILIAN_MEDIA } from '../media-providers/bailian.js'
import { object, validId, modelSpecForId, positiveInt, openAiModels, supportedId } from './shared.js'
import { BAILIAN_CONSOLE_PAGE, bailianPercentWindow, bailianWorkspaceConnection, fetchBailianConsoleGateway } from './bailian-acs3.js'

/* --------------------- 阿里云百炼 Token Plan --------------------- */

// 官方文档：
// - 个人版支持模型：https://help.aliyun.com/zh/model-studio/token-plan-personal-overview（2027-01-02 复核）
// - OpenAI 兼容思考参数（enable_thinking / reasoning_effort）：https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions
// - 常见报错与限流码：https://help.aliyun.com/zh/model-studio/token-plan-faq（2026-11-21）
const BAILIAN_EFFORT_LEVELS = ['off', 'low', 'high', 'xhigh']
const BAILIAN_EFFORT_TOGGLE = ['off', 'high']
// 官方 OpenAI 兼容文档 reasoning_effort 表（2026-12-24 抓取）逐族发布「实际档位」，映射档不另列：
// - Qwen4-Max / Qwen4-35B-A3B：low / high / xhigh（minimal→low、medium→high、max→xhigh），none 关闭，默认 high；
// - Qwen3.8 / Qwen3.6-Flash：low / medium / xhigh（high、max 映射 xhigh），none 关闭，默认 xhigh；
// - DeepSeek V4.1 Flash、V4 Flash 0731、V4 Pro 0813：low / high / max，默认 high；
// - DeepSeek V4 Pro、GLM-5.2：high / max（low/medium→high、xhigh→max），默认 high；
// - GLM-5.4：low / high / max；GLM-5.3 系列始终思考（enable_thinking 只收 true）。
const BAILIAN_EFFORT_QWEN38 = ['off', 'low', 'medium', 'xhigh']
const BAILIAN_EFFORT_DEEPSEEK = ['off', 'low', 'high', 'max']
const BAILIAN_EFFORT_HIGH_MAX = ['off', 'high', 'max']
const BAILIAN_EFFORT_GLM_ON = ['low', 'high', 'max']
// 官方「支持的模型」名单（https://help.aliyun.com/zh/model-studio/token-plan-personal-overview，
// 2026-12-08 抓取；2027-01-02 复核更新）。兼容模式 `/models` 端点只回 id 不回类型，模型类型只能来自官方文档，
// 且该端点会混入 Token Plan 不支持的模型（如视频生成 happywan，2026-12-08 目录缓存真拉）。
//
// 这是一份**白名单**：只发布官方表标注「文本生成」的模型；名单外一律不发布
// （官方新增模型时同步更新此表）。图像/视频/语音模型在文本 Base URL 下无法调用，
// 决策模型走独立端点（decision-model-preview 实测 chat 端点回 400）。
//
// 2027-01-02 官方名单新增/变化：文本 `qwen4-35b-a3b`、`deepseek-v4.1-flash-1214`
//（`deepseek-v4.1-flash` 当前快照即 1214）；图片 `qwen-image-3.5`；决策模型现只列
// `decision-model`（走 /compatible-mode/v1/systemone，不进聊天目录）。`qwen4-max-preview`
// 已下线，官方说明旧 ID 会自动路由到 qwen4-max，名单按官方只列 `qwen4-max`。
const BAILIAN_MODEL_TYPES = {
  auto: 'chat',
  'qwen4-max': 'chat',
  'qwen4-35b-a3b': 'chat',
  'qwen3.8-max': 'chat',
  'qwen3.8-flash': 'chat',
  'qwen3.7-max': 'chat',
  'qwen3.7-plus': 'chat',
  'qwen3.6-flash': 'chat',
  'deepseek-v4.1-flash': 'chat',
  'deepseek-v4.1-flash-1017': 'chat',
  'deepseek-v4.1-flash-1214': 'chat',
  'deepseek-v4-pro': 'chat',
  'deepseek-v4-pro-0813': 'chat',
  'deepseek-v4-flash-0731': 'chat',
  'glm-5.4': 'chat',
  'glm-5.3': 'chat',
  'glm-5.2': 'chat',
  'qwen-image-3.0-pro': 'image',
  'qwen-image-3.5': 'image',
  'wan2.7-image': 'image',
  'wan2.7-image-pro': 'image',
  'wan3.0-video': 'video',
  happywan: 'video',
  'happyhorse-1.1-i2v': 'video',
  'happyhorse-1.1-t2v': 'video',
  'happyhorse-1.1-r2v': 'video',
  'qwen-audio-3.0-tts-plus': 'audio',
  'qwen-audio-3.0-realtime-plus': 'audio',
  'qwen-audio-3.0-asr-flash': 'audio',
  'decision-model': 'decision',
}
const bailianIsChatModel = id => modelSpecForId(BAILIAN_MODEL_TYPES, id) === 'chat'

const BAILIAN_SPECS = {
  'qwen4-max': {
    name: 'Qwen4 Max', context: 1_000_000, output: 262_144, attachment: true,
    efforts: BAILIAN_EFFORT_LEVELS, defaultEffort: 'high', mode: 'effort',
  },
  // 官方模型页 qwen4-35b-a3b：输入文本/图像/视频，上下文 1,000,000；非思考最大输出 128K、
  // 思考最大输出 256K；reasoning_effort 与 qwen4-max 同表（默认 high）。
  'qwen4-35b-a3b': {
    name: 'Qwen4 35B A3B', context: 1_000_000, output: 262_144, attachment: true,
    efforts: BAILIAN_EFFORT_LEVELS, defaultEffort: 'high', mode: 'effort',
  },
  'qwen3.8-max': {
    name: 'Qwen3.8 Max', context: 1_000_000, output: 131_072, attachment: true,
    efforts: BAILIAN_EFFORT_QWEN38, defaultEffort: 'xhigh', mode: 'effort',
  },
  'qwen3.8-flash': {
    name: 'Qwen3.8 Flash', context: 1_000_000, output: 131_072, attachment: true,
    efforts: BAILIAN_EFFORT_QWEN38, defaultEffort: 'xhigh', mode: 'effort',
  },
  // 官方：Qwen3.7 Max 上下文 1M、输出 131,072，纯文本（旧表 0/0）。
  'qwen3.7-max': {
    name: 'Qwen3.7 Max', context: 1_000_000, output: 131_072, attachment: false,
    efforts: BAILIAN_EFFORT_TOGGLE, defaultEffort: 'high', mode: 'toggle',
  },
  'qwen3.7-plus': {
    name: 'Qwen3.7 Plus', context: 1_000_000, output: 131_072, attachment: true,
    efforts: BAILIAN_EFFORT_TOGGLE, defaultEffort: 'high', mode: 'toggle',
  },
  'qwen3.6-flash': {
    name: 'Qwen3.6 Flash', context: 1_000_000, output: 65_536, attachment: true,
    efforts: BAILIAN_EFFORT_QWEN38, defaultEffort: 'xhigh', mode: 'effort',
  },
  'deepseek-v4.1-flash': {
    // 官方模型页（2027-01-02）：上下文 1,000,000、最大输出 393,216；不带日期后缀的当前快照为 1214。
    name: 'DeepSeek V4.1 Flash', context: 1_000_000, output: 393_216, attachment: true,
    efforts: BAILIAN_EFFORT_DEEPSEEK, defaultEffort: 'high', mode: 'effort',
  },
  'deepseek-v4.1-flash-1017': {
    name: 'DeepSeek V4.1 Flash 1017', context: 1_000_000, output: 393_216, attachment: true,
    efforts: BAILIAN_EFFORT_DEEPSEEK, defaultEffort: 'high', mode: 'effort',
  },
  'deepseek-v4.1-flash-1214': {
    name: 'DeepSeek V4.1 Flash 1214', context: 1_000_000, output: 393_216, attachment: true,
    efforts: BAILIAN_EFFORT_DEEPSEEK, defaultEffort: 'high', mode: 'effort',
  },
  'deepseek-v4-pro': {
    name: 'DeepSeek V4 Pro', context: 1_000_000, output: 393_216, attachment: false,
    efforts: BAILIAN_EFFORT_HIGH_MAX, defaultEffort: 'high', mode: 'effort',
  },
  'deepseek-v4-pro-0813': {
    name: 'DeepSeek V4 Pro 0813', context: 1_000_000, output: 393_216, attachment: false,
    efforts: BAILIAN_EFFORT_DEEPSEEK, defaultEffort: 'high', mode: 'effort',
  },
  'deepseek-v4-flash-0731': {
    name: 'DeepSeek V4 Flash 0731', context: 1_048_576, output: 393_216, attachment: false,
    efforts: BAILIAN_EFFORT_DEEPSEEK, defaultEffort: 'high', mode: 'effort',
  },
  // 官方：GLM-5.4 上下文 1,048,576、输出 131,072，支持图片，思考 low / high / max（旧表缺这一条，
  // 目录里出现时按 0/0、无图、无档位发布）。是否可关思考未写明，不发布 off。
  'glm-5.4': {
    name: 'GLM 5.4', context: 1_048_576, output: 131_072, attachment: true,
    efforts: BAILIAN_EFFORT_GLM_ON, defaultEffort: 'max', mode: 'effort',
  },
  // 实测（2026-11-26）：百炼 glm-5.3 发 enable_thinking:false 回 HTTP 400（restricted to True），仅支持开启；
  // 官方 2026-12 表：low / high / max，默认 max。
  'glm-5.3': {
    name: 'GLM 5.3', context: 1_048_576, output: 131_072, attachment: false,
    efforts: BAILIAN_EFFORT_GLM_ON, defaultEffort: 'max', mode: 'effort',
  },
  'glm-5.2': {
    name: 'GLM 5.2', context: 1_048_576, output: 131_072, attachment: false,
    efforts: BAILIAN_EFFORT_HIGH_MAX, defaultEffort: 'high', mode: 'effort',
  },
  auto: {
    name: 'Auto（智能路由）', context: 0, output: 0, attachment: false,
    efforts: [], defaultEffort: undefined, mode: 'none',
  },
}

const bailianRow = id => {
  const known = modelSpecForId(BAILIAN_SPECS, id)
  const efforts = known?.efforts ?? []
  return {
    id,
    name: BAILIAN_SPECS[id]?.name ?? readableModelName(id),
    context: known?.context ?? 0,
    output: known?.output ?? 0,
    attachment: known?.attachment ?? false,
    reasoning: efforts.length > 0,
    efforts: [...efforts],
    defaultEffort: known?.defaultEffort,
  }
}

export const bailian = {
  id: 'bailian',
  title: channelSpec('bailian').title,
  endpoint: 'https://token-plan.cn-beijing.maas.aliyuncs.com',
  chatPath: '/compatible-mode/v1/chat/completions',
  baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
  credentialRef: 'UNIFIED_ROUTER_BAILIAN_API_KEY',
  // 图像生成走 DashScope 协议的另一条路径，注册函数与聊天共用模块。
  tools: { module: './image-tools.js', register: 'registerBailianTools' },
  // 视频 / 语音的规格挂载（同上）。媒体模型只在这份规格里，不进聊天目录
  // （catalog.parse 只放行 BAILIAN_MODEL_TYPES 里的文本模型）。
  media: { module: './media-providers/bailian.js', ...BAILIAN_MEDIA },
  consoleCredentialRef: 'UNIFIED_ROUTER_BAILIAN_CONSOLE',
  consoleLogin: {
    url: BAILIAN_CONSOLE_PAGE,
    cookieUrls: ['https://bailian.console.aliyun.com', 'https://bailian-cs.console.aliyun.com', 'https://aliyun.com'],
    cookieDomains: ['bailian.console.aliyun.com', 'bailian-cs.console.aliyun.com', 'console.aliyun.com', 'aliyun.com'],
    async verify(cookie, fetchJson, signal) {
      const { expired, json } = await fetchBailianConsoleGateway(cookie, fetchJson, signal)
      if (expired) return false
      // 错误信封（successResponse:true 但 data.success:false / 带 errorCode）不算通过，
      // 必须拿到真实用量数据，否则会把 Bad Request / 无订阅误存为「会话有效」。
      if (json?.data?.success === false || json?.data?.errorCode) return false
      const usage = json?.data?.DataV2?.data?.data ?? json?.data?.data
      return object(usage) || json?.data?.DataV2?.data?.success === true
    },
  },
  catalog: {
    fallbackOnEmpty: true,
    request(key) {
      return {
        url: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/models',
        headers: { authorization: 'Bearer ' + key },
      }
    },
    parse(json) {
      if (!object(json) || !Array.isArray(json.data)) return []
      const rows = []
      const seen = new Set()
      for (const entry of json.data) {
        if (!object(entry) || !validId(entry.id) || seen.has(entry.id)) continue
        // 图像/视频/语音/决策模型在 Token Plan 文本 Base URL 下无法调用；
        // 官方名单外的 id（含上游误暴露的模型）一律不发布。
        if (!bailianIsChatModel(entry.id)) continue
        seen.add(entry.id)
        rows.push(bailianRow(entry.id))
      }
      return rows
    },
    // 读磁盘缓存时也过一遍：旧缓存是过滤规则加上去之前写的，可能仍含被过滤的 id。
    restore(row) { return bailianIsChatModel(row?.id) ? row : null },
    next() { return undefined },
  },
  fallback: Object.keys(BAILIAN_SPECS).map(bailianRow),
  // 官方：qwen4-max / qwen4-35b-a3b 非思考模式最大输出 131,072，思考模式（思考 + 回答）262,144。
  // 关思考时把默认 / 旧设置的大输出预算夹到非思考上限，否则上游 400。
  requestBody(body, row, effort) {
    if (effort !== 'off' || !['qwen4-max', 'qwen4-35b-a3b'].includes(String(body?.model ?? ''))) return body
    const next = { ...body }
    for (const field of ['max_tokens', 'max_completion_tokens']) {
      if (Number.isFinite(next[field]) && next[field] > 131_072) next[field] = 131_072
    }
    return next
  },
  effortBody(effort, row) {
    if (!Array.isArray(row?.efforts) || !row.efforts.includes(effort)) return undefined
    if (effort === 'off') return { enable_thinking: false }
    const mode = modelSpecForId(BAILIAN_SPECS, row.id)?.mode ?? 'toggle'
    return mode === 'effort'
      ? { enable_thinking: true, reasoning_effort: effort }
      : { enable_thinking: true }
  },
  balance: null, // Token Plan 专属 Key 只授权推理，额度走控制台会话
  consoleQuota: {
    consoleUrl: BAILIAN_CONSOLE_PAGE,
    baseUrl: 'https://bailian-cs.console.aliyun.com',
    credentialEnv: 'UNIFIED_ROUTER_BAILIAN_CONSOLE',
    async fetch(session, fetchJson, signal) {
      const { expired, json } = await fetchBailianConsoleGateway(session, fetchJson, signal)
      if (expired) return { expired: true }
      const usage = json?.data?.DataV2?.data?.data ?? json?.data?.data
      if (!object(usage)) return { windows: [], gifts: [], balance: null }
      const now = Date.now()
      const windows = [
        bailianPercentWindow('window-percent', usage.per5HourPercentage, usage.per5HourResetTime, now),
        bailianPercentWindow('weekly-percent', usage.per1WeekPercentage, usage.per1WeekResetTime, now),
        bailianPercentWindow('monthly-percent', usage.per1MonthPercentage, usage.per1MonthResetTime, now),
      ].filter(Boolean)
      return { windows, gifts: [], balance: null }
    },
  },
  rateLimit: {
    scanOnOk: false,
    codes: {
      rate_limit_exceeded: 'rpm',
      Throttling: 'rpm',
      'Throttling.RateQuota': 'rpm',
      'Throttling.ServiceOverloaded': 'rpm',
      'Throttling.AllocationQuota': 'tpm',
      'Throttling.ResourceExhausted': 'tpm',
      // 百炼把每分钟 Token 限流也标成 `insufficient_quota`（429 实测样本见
      // throttlePattern），按 TPM 限流处理；真正的额度用尽由 exhaustedPattern
      // 与 exhaustedCodes 拦住。
      insufficient_quota: 'tpm',
    },
    // 429 实测原文：`Allocated quota exceeded, please increase your quota limit.
    // For details, see: …/error-code#token-limit` —— message 与锚点都指向
    // **每分钟 Token 限流**，不是账户额度耗尽。
    throttlePattern: /token-limit|allocated[\s_-]+quota[\s_-]+exceeded|increase[\s_-]+your[\s_-]+quota[\s_-]+limit|quota[\s_-]+per[\s_-]+minute|\brate[\s_-]+limit|too[\s_-]+many[\s_-]+requests/i,
    exhaustedCodes: ['AllocationQuota.FreeTierOnly'],
    // 2026-12-24 实测套餐周期额度用完：429 `{"type":"insufficient_quota","code":"insufficient_quota",
    // "message":"Your token-plan 1-month quota has been exhausted. The quota will reset at 12-25
    // 16:00:00 UTC."}` + `retry-after: 89569`。这是 5 小时 / 周 / 月套餐窗口耗尽，交额度面板，
    // 不能按 TPM 限流显示 25 小时倒计时。
    exhaustedPattern: /free[\s_-]+tier|free[\s_-]+quota|欠费|arrears|balance[\s_-]+(?:exhausted|depleted)|out[\s_-]+of[\s_-]+(?:credits?|budget)|token-plan[\s\S]{0,40}quota[\s_-]+has[\s_-]+been[\s_-]+exhausted|quota[\s_-]+will[\s_-]+reset/i,
  },
}

// 但产品语义不是通用对话），放进对话选择器会让模型选到不能聊的条目。
const BAILIAN_API_NON_CHAT_IDS = Object.freeze(new Set(['decision-model', 'decision-model-preview']))

export const bailianApi = {
  id: 'bailian-api', title: '百炼 API · 按量', chatPath: '/compatible-mode/v1/chat/completions',
  credentialRef: 'UNIFIED_ROUTER_BAILIAN_STANDARD_API_KEY',
  resolveConnection: bailianWorkspaceConnection,
  catalog: {
    request(raw, page = 1) {
      const { endpoint, apiKey } = bailianWorkspaceConnection(raw)
      return { url: endpoint + '/api/v1/models?capabilities=TG&service_site=asia-pacific-china&page_size=100&page_no=' + page,
        headers: { authorization: 'Bearer ' + apiKey } }
    },
    parse(json) {
      if (json?.success !== true || !Array.isArray(json.output?.models)) throw new Error('目录格式无效')
      return json.output.models.filter(row => object(row) && validId(row.model)
        && (!Array.isArray(row.capabilities) || row.capabilities.includes('TG'))
        && !BAILIAN_API_NON_CHAT_IDS.has(row.model))
        .map(row => {
          // `request_modality` 缺席时**不写** `attachment` 键：让 pi-ai 按原厂口径补图。
          // 写成 `false` 等于声明「上游明确说不支持」，会把索引的补图能力挡在门外。
          const modalities = Array.isArray(row.inference_metadata?.request_modality)
            ? row.inference_metadata.request_modality.filter(value => typeof value === 'string') : undefined
          // 思考档位与 Token Plan 同源（同一 DashScope 兼容接口、同一官方 reasoning_effort 表），
          // 只给策展表里有官方档位的模型；表外不猜。
          const known = modelSpecForId(BAILIAN_SPECS, row.model)
          return withPiAiModelSpec({
            id: row.model,
            name: typeof row.name === 'string' && row.name.trim() ? row.name : readableModelName(row.model),
            context: positiveInt(row.model_info?.context_window), output: positiveInt(row.model_info?.max_output_tokens),
            ...(modalities === undefined ? {} : { attachment: modalities.some(value => value.toLowerCase() === 'image') }),
            efforts: [...(known?.efforts ?? [])],
            ...(known?.efforts?.length ? { reasoning: true } : {}),
            ...(known?.defaultEffort && known.efforts?.length ? { defaultEffort: known.defaultEffort } : {}),
          })
        })
    },
    next(json) {
      // ⚠️ 必须先归一化再运算：上游把分页字段回成字符串时（实测 `page_no: "1"`），
      // `page + 1` 是字符串拼接会得到 `"11"`，于是永远翻不到第 2 页 ——
      // 表现为「目录只有第一页的 100 个模型」。
      const total = positiveInt(json?.output?.total)
      const page = positiveInt(json?.output?.page_no)
      const size = positiveInt(json?.output?.page_size)
      if (total && page && size && page * size < total) return page + 1
    },
  },
  fallback: [],
  // 与 Token Plan 同一方言（enable_thinking + 分档 reasoning_effort）与同一限流 / 额度耗尽判据。
  effortBody(effort, row) { return bailian.effortBody(effort, row) },
  rateLimit: bailian.rateLimit,
}
