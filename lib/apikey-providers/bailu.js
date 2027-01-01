import {
  apiQuotaAmount as amount, apiQuotaGift as giftOf, apiQuotaWindow as windowOf,
} from '../apikey-quota-projection.js'
import { readableModelName } from '../model-catalog.js'
import { channelSpec } from '../channel-specs.js'
import { PLAN_EFFORTS } from '../sensenova-params.js'
import { object, validId, positiveInt } from './shared.js'

/* ------------------------------ 白鹿 OpenAPI ------------------------------ */
//
// 契约来源（2026-12-11 用真实 Key 复测核实，非文档转述）：
// - 端点：平台 `https://bailucode.com/openapi`，推理走 OpenAI 兼容
//   `POST /openapi/v1/chat/completions`，模型列表 `GET /openapi/v1/models`
//   （Bearer sk- Key 鉴权）。
// - **为什么不用 Anthropic Messages**：`POST /openapi/v1/messages` 是严格请求体
//   白名单，拒绝一切思考字段（`thinking` / `effort` / `reasoning_effort` /
//   `reasoning` / `output_config` 实测均 400 `Unsupported Messages request`），
//   物理上无法提供思考档位。chat 端点是能力超集：思考档位逐请求真实生效
//   （low 与 max 的 reasoning_content 长度可对照）、标准 tool_calls、视觉 data URL、
//   标准 SSE 流。故 2026-12-11 起整渠道切到 chat（取代 12-09「只接 Anthropic」决定）。
// - 目录逐模型下发 `reasoning.{supported_efforts,default_effort}`，按上游真值发布
//   思考档位（规范名 low/medium/high/xhigh/max），不编造、不用 pi-ai 索引覆盖。
//   非规范值（如 `bailu-2.7-lite` 的 `instant`）不发布，思考交服务端决定。
// - 关思考发 `reasoning_effort:'none'`（实测 200 且无 reasoning_content）；字面量
//   `'off'` 实测 503，故 off 映射 none。非法档位值上游回 503 gateway_unavailable。
// - `reasoning` 为 null 的模型不发布思考档位（服务端自行决定，不假设可关）。
// - 原 messages 端点 404 的 `bailu-2.8-free` / `bailu-apex-2.8` 在 chat 实测可用，
//   不再下架；embedding / OCR 仍过滤。临时 503 不作为下架依据。
// - 网关无 per-key 额度 / 账单接口（`balance: null`）；额度走**门户会话 Cookie**：
//   `POST /api/auth` 的 `check_session` 返回 credits / tokens 额度（见 consoleQuota）。
//   ⚠️ 该契约来源为**社区实现**（magpie-community/plugins PR #2021），非白鹿官方文档
//   （官网无公开 API 文档）；若上游变更导致 400/Unsupported，按读取失败处理、不当 0。

// 非聊天模型：嵌入与 OCR，不进对话模型选择器。
const bailuIsChat = row => row?.id && !/embedding|ocr/i.test(row.id)
// 上游 supported_efforts 里可发布的规范档位。
const BAILU_THINKING_LEVELS = PLAN_EFFORTS.filter(level => level !== 'off' && level !== 'minimal')
// `none` 能否关思考逐模型不同（2026-12-24 本人 Key 两轮复测 `reasoning_content`）：只有
// apex-openclaw 发 none 归零；bailu-2.8 / 2.8-nvfp8 / apex-2.8 / im-30b-test 发 none 照常思考。
// 旧实现「off 恒可选」会让用户以为关了思考。只给实测能关的模型发布 off。
const BAILU_OFF_VERIFIED = Object.freeze(new Set(['bailu-apex-openclaw']))
// 目录 `reasoning` 为 null、但实测默认不思考、发 low/medium/high/max 才开启思考的模型
// （apex-2.1 / Yuyu-Legend-Preview / edge 两轮复测一致；minimal 不开启，故不发布）。
// 默认档 off = 服务端默认，出站 `none` 与不传等价。
const BAILU_HYBRID_DEFAULT_OFF = Object.freeze(new Set(['bailu-apex-2.1', 'Yuyu-Legend-Preview', 'bailu-edge']))
const bailuThinking = (raw, id) => {
  if (BAILU_HYBRID_DEFAULT_OFF.has(id) && !Array.isArray(raw?.supported_efforts)) {
    return { reasoning: true, efforts: ['off', 'low', 'medium', 'high', 'max'], defaultEffort: 'off' }
  }
  const declared = Array.isArray(raw?.supported_efforts) ? raw.supported_efforts : []
  const levels = BAILU_THINKING_LEVELS.filter(level => declared.includes(level))
  if (!levels.length) return { reasoning: false, efforts: [], defaultEffort: undefined }
  const declaredDefault = typeof raw?.default_effort === 'string' && levels.includes(raw.default_effort)
    ? raw.default_effort : undefined
  return { reasoning: true, efforts: [...(BAILU_OFF_VERIFIED.has(id) ? ['off'] : []), ...levels], defaultEffort: declaredDefault }
}
// 门户 `api_directed_packs` 是字符串化 JSON：`{"<方向>":{"c":"周期日","q":总量,"u":已用}}`。
// 总量为 0 的方向是「未开通」，不是「已用完」，不展示。
const bailuDirectedPacks = raw => {
  if (typeof raw !== 'string' || !raw.trim()) return []
  let parsed
  try { parsed = JSON.parse(raw) } catch { return [] }
  if (!object(parsed)) return []
  return Object.entries(parsed)
    .map(([modelId, pack]) => (object(pack) && amount(pack.q) > 0 ? giftOf(modelId, pack.u, pack.q, undefined, 'TOKEN') : null))
    .filter(Boolean)
}
// 门户会话失效：`POST /api/auth` 回 HTTP 400 `{"success":false,"code":"not_logged_in","message":"未登录"}`
// （2026-12-24 实测）。必须判「已过期」提示重新登录，不能落成读取失败继续显示上次额度。
const BAILU_LOGGED_OUT = new Set(['not_logged_in', 'session_expired', 'unauthorized'])
const bailuCheckSession = async (session, fetchJson, signal) => {
  try {
    const json = await fetchJson({
      url: 'https://bailucode.com/api/auth', method: 'POST',
      headers: { cookie: session, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'check_session' }),
    }, signal)
    if (json?.success === true && object(json?.user)) return { user: json.user }
    return BAILU_LOGGED_OUT.has(String(json?.code ?? '')) ? { expired: true } : {}
  } catch (error) {
    if (BAILU_LOGGED_OUT.has(String(error?.upstreamCode ?? ''))) return { expired: true }
    throw error
  }
}
// 套餐未开通的窗口（总量 0 且剩余 0）不展示：那是「没有这项额度」，不是「额度已耗尽」。
const bailuWindow = (id, used, limit, remaining) => {
  if (amount(limit) === 0 && !(amount(remaining) > 0)) return null
  return windowOf(id, used, limit, remaining)
}
// 目录的 `input_modalities` 明确给出输入模态（2026-12-24 真拉核对：纯文本模型是 `["text"]`），
// 优先于 `multimodal.vision`；两者都缺时不写，交给保守判定。
const bailuAttachment = raw => {
  if (Array.isArray(raw?.input_modalities)) return raw.input_modalities.includes('image')
  if (typeof raw?.multimodal?.vision === 'boolean') return raw.multimodal.vision
  return undefined
}
export const bailu = {
  id: 'bailu',
  providerId: channelSpec('bailu').providerId,
  title: channelSpec('bailu').title,
  protocol: 'openai-completions',
  endpoint: 'https://bailucode.com',
  chatPath: '/openapi/v1/chat/completions',
  baseUrl: 'https://bailucode.com/openapi/v1',
  credentialRef: 'UNIFIED_ROUTER_BAILU_API_KEY',
  // 控制台会话（门户 Cookie）独立凭据：设置页浏览器登录收割 / 粘贴导入，额度读取用。
  consoleCredentialRef: 'UNIFIED_ROUTER_BAILU_CONSOLE',
  consoleLogin: {
    url: 'https://bailucode.com/auth/',
    cookieUrls: ['https://bailucode.com/auth/', 'https://bailucode.com/dashboard/'],
    cookieDomain: 'bailucode.com',
    // 统计类 Cookie 每次访问都换值，会让「两次收割一致才落盘」的复验永远不收口。
    ignoreCookies: /^(?:Hm_|_ga|_gid|_gat|_clck|_clsk|cna|acw_)/i,
    // 会话有效判据：POST /api/auth {action:'check_session'} 返回 success:true 且 user 非空。
    verify: async (cookie, fetchConsole, signal) => {
      const result = await bailuCheckSession(cookie, fetchConsole, signal).catch(() => ({}))
      return Boolean(result.user)
    },
  },
  // 默认思考档尊重上游目录声明（如 bailu-2.8 默认 max），不提升到通用 medium。
  preserveDeclaredEffort: true,
  catalog: {
    request: apiKey => ({ url: 'https://bailucode.com/openapi/v1/models', headers: { authorization: 'Bearer ' + apiKey } }),
    parse(json) {
      const list = Array.isArray(json?.data) ? json.data : []
      const out = []
      for (const raw of list) {
        if (!object(raw) || !validId(raw.id) || !bailuIsChat(raw)) continue
        const attachment = bailuAttachment(raw)
        out.push({
          id: raw.id,
          name: typeof raw.name === 'string' && raw.name ? raw.name : readableModelName(raw.id),
          context: positiveInt(raw.context_length),
          output: positiveInt(raw.max_tokens),
          ...(attachment === undefined ? {} : { attachment }),
          ...bailuThinking(raw.reasoning, raw.id),
        })
      }
      return out
    },
    // 旧缓存（0.10.10 及更早）给所有声明档位的模型都写了 off：恢复时按实测表去掉。
    restore: row => {
      if (!row || !bailuIsChat(row)) return null
      if (!Array.isArray(row.efforts) || !row.efforts.includes('off') || BAILU_OFF_VERIFIED.has(row.id) || BAILU_HYBRID_DEFAULT_OFF.has(row.id)) return row
      return { ...row, efforts: row.efforts.filter(effort => effort !== 'off') }
    },
  },
  // 不写兜底 id：拉不到目录时是空表，避免发布未经官网目录确认的模型。
  fallback: [],
  // 思考方言：off → none（字面量 off 实测 503）；其余规范名原样发。只有发布了 off 的模型才会发 none。
  effortBody(effort, row) {
    if (!Array.isArray(row?.efforts) || !row.efforts.includes(effort)) return undefined
    return { reasoning_effort: effort === 'off' ? 'none' : effort }
  },
  // 2026-12-24 约 230 次实测未触发 429（频繁的是 503 gateway_unavailable，属服务端暂不可用）；
  // 先按 HTTP 429 + 正文措辞通用识别，观测到错误码后再补 `codes`。
  rateLimit: { scanOnOk: false },
  // 门户额度：POST /api/auth 的 check_session（非 REST 路径），故用自定义 fetch。
  // ⚠️ 社区来源（magpie-community/plugins PR #2021），非官方契约；白鹿官网无公开 API 文档。
  // 失败（非 200 / 非 JSON / success:false）返回 null → 执行器标 error/unavailable，
  // 绝不当余额 0（社区实现同口径：保留上次读数）。
  consoleQuota: {
    consoleUrl: 'https://bailucode.com/auth/',
    baseUrl: 'https://bailucode.com',
    credentialEnv: 'UNIFIED_ROUTER_BAILU_CONSOLE_COOKIE',
    headers: session => ({ cookie: session, 'content-type': 'application/json' }),
    fetch: async (session, fetchJson, signal) => {
      const result = await bailuCheckSession(session, fetchJson, signal)
      if (result.expired) return { expired: true }
      if (!result.user) return null
      const user = result.user
      const windows = [
        bailuWindow('monthly-credits', user.credits_used, user.credits_quota, user.credits_remaining),
        windowOf('pack-credits', null, null, user.credits_addon_remaining),
        bailuWindow('monthly-tokens', user.api_tokens_used, user.api_tokens_quota),
      ].filter(Boolean)
      return { windows, gifts: bailuDirectedPacks(user.api_directed_packs), balance: null }
    },
  },
  balance: null,
}
