import {
  apiQuotaAmount as amount, apiQuotaClampedAmount as clampedAmount,
  apiQuotaWindow as windowOf,
} from '../apikey-quota-projection.js'
import { withPiAiModelSpec } from '../pi-ai-catalog.js'
import { readableModelName } from '../model-catalog.js'
import { channelSpec } from '../channel-specs.js'
import { object, positiveInt, openAiModels, supportedId } from './shared.js'

/* ------------------------ 蚂蚁数科 Token Plan ------------------------ */

// 事实与未验证项见 docs/APIKEY-CHANNELS.md §「蚂蚁数科 Token Plan（`antmaas`）」。
// 已核实（2026-12-19，用本人套餐 Key 实测）：
// - 推理与目录都在 `maas-api.antdigital.com`；`maas.antdigital.com/v1/*` 的 POST 一律
//   返回 405「Request method 'POST' is not supported」（那是文档/控制台后端，不是网关）。
// - `POST /v1/chat/completions` 200：`choices[0].message.reasoning_content` + `content`，
//   说明思考流走 OpenAI 兼容响应体；`GET /v1/models` 返回 81 条，字段为
//   `id / display_name / max_input_tokens / max_tokens / type / capabilities:null / created_at`。
// - 目录默认只给 20 条且 `has_more: true`；`after` / `starting_after` / `page` / `offset`
//   都不翻页（返回同一页），只有 `?limit=100` 能一次拿全 81 条。
// Token Plan for Agent 是订阅套餐，官方当前口径以 **Credits** 统一计量
// （https://maas.antdigital.com/dt-maas-docs/en-US/token-plan-agent ，2026-12-24 抓取）；
// 套餐专属 Key 与通用 `sk-` 按量 Key 是两种凭证。额度读控制台会话（见 consoleQuota）。
const ANTMAAS_ENDPOINT = 'https://maas-api.antdigital.com'
// 官网公开的模型服务列表（无需鉴权，社区收录站也用它探测）：逐模型给 `tagList`
// （`INPUT_TYPE` 含 `IMAGE` / `VIDEO` = 支持该输入）与 `contextLength` / `maxCompletionTokens`。
// `/v1/models` 的 `capabilities` 恒为 null（官方文档：「该值不表示模型不支持某项能力」），
// 图片能力只能从这里取。它的 `enable_thinking` / `reasoning_effort` 声明与实测不符
// （如 deepseek-v4.1-flash-1017 标 false 但实测可调可关），思考档位**不用它**。
const ANTMAAS_PUBLIC_MODELS = 'https://maas.antdigital.com/api/v1/model-service/public/page-list'
const ANTMAAS_PUBLIC_PAGE_SIZE = 100

// 思考档位：网关把 `reasoning_effort` 透传给各原厂，允许值逐模型不同。
// 证据（2026-12-24，本人套餐 Key）：① 非法值探测拿上游校验报错里的允许清单；
// ② 逐档实测 `usage.completion_tokens_details.reasoning_tokens` / `reasoning_content`；
// ③ `none` 只在实测思考归零时才发布为 `off`（kimi-k3.1-pro、kimi-k2.7-code 接受 `none`
// 但照常思考；MiniMax 系列「requires adaptive thinking」拒收 `none`）。
// 非法值也 200 的模型（step-3.7-flash、qwen3-coder-*）说明参数被忽略，不发布档位。
// 表外的新模型不发布档位（没有证据就不猜），见 docs/APIKEY-CHANNELS.md 的实测表。
const ANTMAAS_EFFORTS = Object.freeze({
  full: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  noMax: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
  noOff: ['low', 'medium', 'high', 'xhigh', 'max'],
  onlyOn: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  onlyOnNoMax: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  trio: ['low', 'high', 'max'],
  m25: ['low', 'medium', 'high', 'xhigh'],
  none: [],
})
// 顺序即优先级（先具体后宽泛）。`defaultEffort` 只在官方文档写明默认档时给：
// DeepSeek V4 系列默认 high（DeepSeek 官方）、qwen4-max 默认 high（千问 Codex 接入文档）。
const ANTMAAS_EFFORT_RULES = Object.freeze([
  [/^(?:step-|qwen3-coder)/, ANTMAAS_EFFORTS.none],
  [/^kimi-k3\.1/, ANTMAAS_EFFORTS.onlyOn],
  [/^kimi-k2\.7-code/, ANTMAAS_EFFORTS.onlyOnNoMax],
  [/^kimi-k3/, ANTMAAS_EFFORTS.full],
  [/^kimi-k2/, ANTMAAS_EFFORTS.noMax],
  [/^glm-5\.[34]/, ANTMAAS_EFFORTS.trio],
  [/^glm-5\.2/, ANTMAAS_EFFORTS.full],
  [/^glm-5\.1/, ANTMAAS_EFFORTS.noMax],
  [/^minimax-m2\.5$/, ANTMAAS_EFFORTS.m25],
  [/^minimax-m/, ANTMAAS_EFFORTS.noOff],
  [/^deepseek-v4-pro$/, ANTMAAS_EFFORTS.noOff, 'high'],
  [/^deepseek/, ANTMAAS_EFFORTS.full, 'high'],
  [/^qwen4-max/, ANTMAAS_EFFORTS.full, 'high'],
  [/^qwen3\.8/, ANTMAAS_EFFORTS.full],
  [/^qwen3(?:\.[5-7]|-vl)/, ANTMAAS_EFFORTS.noMax],
  [/^ling/, ANTMAAS_EFFORTS.full],
])
function antmaasEffortSpec(id) {
  const lower = String(id ?? '').toLowerCase()
  const hit = ANTMAAS_EFFORT_RULES.find(([pattern]) => pattern.test(lower))
  return hit ? { efforts: [...hit[1]], defaultEffort: hit[2] } : { efforts: [], defaultEffort: undefined }
}
// 官方「Credits 消耗参考倍率」（以 qwen3.7-plus 基础档为 1x；Token Plan for Agent §4.1，
// 2027-01-02 核查）。峰谷或长短上下文两档写成区间，不挑一档冒充当前价。表外模型不挂。
const ANTMAAS_REFERENCE_RATES = Object.freeze({
  'ling-3.2-air': 0.2,
  'ling-3.2-flash': 0.8,
  'qwen3.7-plus': 1,
  'deepseek-v4.1-flash-1017': [0.5, 1],
  'minimax-m4': 2.5,
  'glm-5.4': 3.6,
  'qwen4-max': 4,
  'kimi-k3.1-pro': 8.1,
  'qwen3-coder-flash': [0.5, 3],
  'kimi-k2.7-code': 3.35,
})
function antmaasPublicCapabilities(item) {
  if (!object(item) || typeof item.name !== 'string' || !item.name) return null
  const inputs = (Array.isArray(item.tagList) ? item.tagList : [])
    .filter(tag => object(tag) && tag.type === 'INPUT_TYPE' && typeof tag.key === 'string')
    .map(tag => tag.key.toUpperCase())
  return {
    ...(inputs.length ? { attachment: inputs.includes('IMAGE') } : {}),
    context: positiveInt(item.contextLength),
    output: positiveInt(item.maxCompletionTokens),
    // 官网 typeList 是比模型名关键词更可靠的媒体判据。当前 MAGI-2 等视频模型
    // 名称不含 video/image 词元，旧规则会把它误发布成聊天模型。
    nonChat: Array.isArray(item.typeList) && item.typeList.length > 0
      && !item.typeList.some(type => type === 'TEXT_GENERATE' || type === 'CODE_GENERATE')
      && item.typeList.some(type => ['IMAGE_GENERATE', 'VIDEO_GENERATE', 'AUDIO_GENERATE', 'MUSIC_GENERATE'].includes(type)),
  }
}
// 非对话模型三类判据（官方 Token Plan 文档把模型分成文本与多模态 / 代码 / 图像 / 视频 /
// 语音与向量排序，但 `/v1/models` 的 `type` 全是 `model`、`capabilities` 全是 null，
// 只能按 id 判定；实测 2026-12-23 共 78 条，其中 36 条非对话）：
// ① 媒体生成系列前缀 —— 聚合网关保留原厂 id：`happywan*`、`happyhorse*`、`wan2/3*`、
//    `minimax-h3*`（含 -image / -fast）、`qwen-image*`、`agentar_*`（图像 / 视频 / 语音）；
//    这些模型没有 max_input_tokens / max_tokens，直接走 chat 会 400 或被当成聊天模型展示；
// ② 词元表 —— 模型 id 里带向量/重排/语音/图像/视频等词元（用词元而非子串，
//    避免 `qwen3.5-image2text` 这种图像理解模型被误伤）；
// ③ 实测清单 —— `lingdt-decision-*`（决策模型，实测 400 `Protocol conversion is not supported`）
//    在 chat 协议上打不通。
const ANTMAAS_NON_CHAT_TOKENS = Object.freeze(new Set([
  'embedding', 'embeddings', 'rerank', 'reranker', 'tts', 'asr', 'speech', 'voice',
  'audio', 'video', 'image', 'images', 'ocr', 'moderation', 'realtime',
]))
const ANTMAAS_MEDIA_PATTERN = /^(?:happywan|happyhorse|wan\d|minimax-h3|qwen-image|agentar_|qwen3-tts|qwen3-asr|qwen-audio)/
const ANTMAAS_NON_CHAT_PREFIXES = Object.freeze(['happywan', 'lingdt-decision'])
const ANTMAAS_NON_CHAT_IDS = Object.freeze(new Set(['magi-2']))
const antmaasIsChat = id => {
  const lower = String(id ?? '').toLowerCase()
  if (ANTMAAS_NON_CHAT_IDS.has(lower)) return false
  if (ANTMAAS_NON_CHAT_PREFIXES.some(prefix => lower.startsWith(prefix))) return false
  if (ANTMAAS_MEDIA_PATTERN.test(lower)) return false
  const tokens = lower.split(/[-_.:/]/).filter(Boolean)
  return !tokens.some(token => ANTMAAS_NON_CHAT_TOKENS.has(token))
}

// 控制台额度（2026-12-19 登录后实测，`tenants/me` 路径无需租户 ID）：
//   GET /api/v1/tenants/me/credit/plan/overview  -> data.totalCredit / totalRemainingCredit /
//        totalConsumedCredit / monthlyConsumedCredit / activePackages[] / nearestExpireDays
//   GET /api/v1/tenants/me/credit/plan/packages  -> data.packages[]（含 usedCredit / totalCredit /
//        expireTime / status:'ACTIVE'）
// 控制台的计量单位是 **Credit**（不是 Token Plan 文档里的 Prompt 次数）；会话是 Cookie
// （ALIPAYJSESSIONID + authorization），因此按 `cookie` 头发。
const ANTMAAS_CONSOLE_BASE = 'https://maas.antdigital.com'
const antmaasExpireMs = value => {
  // 上游只给日期（`YYYY-MM-DD`，CST），按当日 24:00 +08:00 视为到期。
  const match = String(value ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return null
  const ms = Date.parse(match[1] + '-' + match[2] + '-' + match[3] + 'T23:59:59+08:00')
  return Number.isFinite(ms) ? ms : null
}
const antmaasActivePackages = data => {
  const list = Array.isArray(data?.packages) ? data.packages : []
  return list.filter(item => object(item) && String(item.status ?? '').toUpperCase() === 'ACTIVE')
}

export const antmaas = {
  id: 'antmaas',
  title: channelSpec('antmaas').title,
  catalogRevision: 'params-20270102',
  endpoint: ANTMAAS_ENDPOINT,
  chatPath: '/v1/chat/completions',
  baseUrl: ANTMAAS_ENDPOINT + '/v1',
  credentialRef: 'UNIFIED_ROUTER_ANTMAAS_API_KEY',
  // 控制台会话（Cookie）独立凭据：设置页浏览器登录收割 / 粘贴导入，额度读取用。
  consoleCredentialRef: 'UNIFIED_ROUTER_ANTMAAS_CONSOLE',
  // 用户本人使用支付宝账号经官方 SSO 完成登录与实名认证。桌面直接收割；
  // 手机通过本机转接画面显示官方二维码，跨域流程不接单源反代；仍可粘贴 Cookie。
  consoleLogin: {
    url: ANTMAAS_CONSOLE_BASE + '/console/token-plan-agent',
    cookieUrls: [ANTMAAS_CONSOLE_BASE],
    // 官方前端会同时清理 host 域和父域 authorization；两种合法来源都接受。
    // 开启 cookieNames 后选择器按精确域匹配，因此这里必须显式列出父域。
    cookieDomains: ['maas.antdigital.com', 'antdigital.com'],
    cookieNames: ['ALIPAYJSESSIONID', 'authorization'],
    requiredCookie: 'ALIPAYJSESSIONID',
    preferCookieHost: 'maas.antdigital.com',
    // 与额度读取使用同一个真实只读接口：success:true 且 data 为对象才算登录成功，
    // 不能把登录页、错误信封或空响应当成有效会话。
    async verify(cookie, fetchJson, signal) {
      const json = await fetchJson({
        url: ANTMAAS_CONSOLE_BASE + '/api/v1/tenants/me/credit/plan/overview',
        headers: { cookie },
      }, signal)
      return json?.success === true && object(json?.data)
    },
  },
  catalog: {
    // 默认页只有 20 条：必须显式 `limit=100`，否则目录被截断（实测 81 条）。
    request(apiKey) {
      return { url: ANTMAAS_ENDPOINT + '/v1/models?limit=100', headers: { authorization: 'Bearer ' + apiKey } }
    },
    supplement: {
      request(_apiKey, page = 1) {
        return { url: `${ANTMAAS_PUBLIC_MODELS}?page=${page}&pageSize=${ANTMAAS_PUBLIC_PAGE_SIZE}`, headers: { accept: 'application/json' } }
      },
      parse(json) {
        if (json?.success !== true || !Array.isArray(json?.data?.items)) return []
        return json.data.items.map(item => [item?.name, antmaasPublicCapabilities(item)]).filter(([, value]) => value)
      },
      next(json, page = 1) {
        const total = positiveInt(json?.data?.total)
        return page * ANTMAAS_PUBLIC_PAGE_SIZE < total ? page + 1 : undefined
      },
    },
    parse(json, context = {}) {
      const supplement = context?.supplement instanceof Map ? context.supplement : null
      const rows = []
      const seen = new Set()
      for (const raw of openAiModels(json)) {
        if (!supportedId(raw)) continue
        const id = String(raw.id)
        if (seen.has(id)) continue
        const extra = supplement?.get(id)
        // 公开结构化类型优先；补充数据失败时仍按本地规则过滤。
        if (extra?.nonChat === true || !antmaasIsChat(id)) continue
        seen.add(id)
        const displayName = typeof raw.display_name === 'string' && raw.display_name.trim()
          ? raw.display_name.trim().slice(0, 120) : ''
        const effort = antmaasEffortSpec(id)
        const referenceRate = ANTMAAS_REFERENCE_RATES[id]
        rows.push(withPiAiModelSpec({
          id,
          name: displayName || readableModelName(id),
          // 实测字段名与 OpenAI 不同：上下文是 `max_input_tokens`，输出是 `max_tokens`。
          // 缺失时用官网公开列表补（不覆盖 `/v1/models` 给的值），再缺才交给 pi-ai。
          context: positiveInt(raw.max_input_tokens) || extra?.context || 0,
          output: positiveInt(raw.max_tokens) || extra?.output || 0,
          // 官网结构化输入模态优先于 pi-ai 口径（渠道差异不互相否定）。
          ...(typeof extra?.attachment === 'boolean' ? { attachment: extra.attachment } : {}),
          efforts: effort.efforts,
          reasoning: effort.efforts.length > 0,
          ...(effort.defaultEffort ? { defaultEffort: effort.defaultEffort } : {}),
          ...(referenceRate != null ? { referenceRate } : {}),
        }))
      }
      return rows
    },
    // 读磁盘缓存时也过一遍：旧缓存里可能仍混着过滤规则加上去之前的媒体模型。
    // 档位与参考倍率随规则表更新：旧缓存（规则加入前写的）按当前表重算，免得离线时仍无档位。
    restore: row => {
      if (!row || typeof row.id !== 'string' || !antmaasIsChat(row.id)) return null
      const effort = antmaasEffortSpec(row.id)
      const referenceRate = ANTMAAS_REFERENCE_RATES[row.id]
      const { defaultEffort: _staleDefault, referenceRate: _staleRate, ...rest } = row
      return {
        ...rest, efforts: effort.efforts, reasoning: effort.efforts.length > 0,
        ...(effort.defaultEffort ? { defaultEffort: effort.defaultEffort } : {}),
        ...(referenceRate != null ? { referenceRate } : {}),
      }
    },
  },
  // 不编造兜底清单：套餐档位不同、白名单不同，目录以 Key 拉取结果为准。
  fallback: [],
  // 规范名直发 `reasoning_effort`，`off` 翻译成上游的 `none`（只有实测能关的模型才发布 off）。
  effortBody(effort, row) {
    if (!Array.isArray(row?.efforts) || !row.efforts.includes(effort)) return undefined
    return { reasoning_effort: effort === 'off' ? 'none' : effort }
  },
  // 实测 429：`{"error":{"type":"rpm_limit_exceeded","code":"rpm_limit_exceeded","message":"rpm rate limit exceeded"}}`。
  rateLimit: {
    scanOnOk: false,
    codes: { rpm_limit_exceeded: 'rpm' },
  },
  // 推理 Key 没有余额接口，额度只能读控制台（Cookie 会话）。
  balance: null,
  consoleQuota: {
    consoleUrl: ANTMAAS_CONSOLE_BASE + '/console/token-plan-agent',
    baseUrl: ANTMAAS_CONSOLE_BASE,
    credentialEnv: 'UNIFIED_ROUTER_ANTMAAS_CONSOLE',
    // 控制台会话是 Cookie 串（浏览器登录收割或粘贴），不是推理 API Key。
    headers(session) {
      return { cookie: session }
    },
    paths: [
      '/api/v1/tenants/me/credit/plan/overview',
      '/api/v1/tenants/me/credit/plan/packages',
    ],
    // 成功码写在 `success`，数据在 `data`（与云知声的 errorCode/result 相反）。
    pick: json => (json?.success === true && object(json?.data) ? json.data : null),
    read([overview, packages]) {
      const now = Date.now()
      const used = amount(overview?.totalConsumedCredit ?? overview?.monthlyConsumedCredit)
      // 总量缺失时用「活跃套餐 totalCredit 之和」兜底：实测 overview 恒给 totalCredit，
      // 这里只是避免上游改字段后整条额度消失。
      const packagesTotal = antmaasActivePackages(packages).reduce((sum, item) => {
        const value = amount(item?.totalCredit)
        return value === null ? sum : sum + value
      }, 0)
      const packagesRemaining = antmaasActivePackages(packages).reduce((sum, item) => {
        const value = clampedAmount(item?.remainingCredit)
        return value === null ? sum : sum + value
      }, 0)
      const limit = amount(overview?.totalCredit) ?? (packagesTotal > 0 ? packagesTotal : null)
      const remaining = clampedAmount(overview?.totalRemainingCredit) ?? (packagesRemaining > 0 ? packagesRemaining : null)
      // 到期时间取最近到期的活跃套餐（`expireTime` 是日期，按 +08:00 当日 24:00 计）。
      const expiries = antmaasActivePackages(packages)
        .map(item => antmaasExpireMs(item?.expireTime))
        .filter(ms => ms !== null && ms > now)
      const resetInMs = expiries.length ? Math.round(Math.min(...expiries) - now) : undefined
      const win = windowOf('monthly-credits', used, limit, remaining, resetInMs)
      return { windows: win ? [win] : [], gifts: [], balance: null }
    },
    expiredCodes: ['401', '403'],
    // 会话失效时控制台网关回 success:false + 中文提示（实测字段名 errorMsg）。
    // 2026-12-24 实测：会话失效时 overview 回 `{"success":false,"errorMsg":"Forbidden"}`。
    expiredPattern: /未登录|登录已?失效|session.{0,6}(超时|过期)|unauthor|^forbidden$/i,
  },
}
