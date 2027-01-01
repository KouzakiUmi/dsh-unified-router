import { withPiAiModelSpec } from '../pi-ai-catalog.js'
import { readableModelName } from '../model-catalog.js'
import { channelSpec } from '../channel-specs.js'
import { positiveInt, openAiModels, supportedId } from './shared.js'

// 天翼 AI 开放平台（`api-maas`）：OpenAI 兼容，另有 anthropic / responses 两种协议。
//
// 官方文档核查（2027-01-02）：
// - `GET /v1/models` 逐模型给 `protocols`（`openai` / `anthropic` / `responses` /
//   `video_synthesis`），只发布能走 OpenAI 协议的对话模型；`Xing-Video2.0` 是视频合成。
// - Chat Completions 的 `reasoning_effort` 明确不支持（传入不生效也不报错）；
//   思考开关是 `chat_template_kwargs.enable_thinking`。因此只发布 off/high 两个
//   规范档：high 表示保持官方默认开启，不冒充思考强度。
// - Xing4.1-Preview、Xing4.0-29B-A4B、TeleChat3-438B-A24B、Xing4.0-29B-Intent
//   均可关闭思考；Xing-VL2.0 未声明思考开关。
// - 目录不给上下文与输出上限，且这些 `xing*` 型号不在 pi-ai 内置目录里，记 0 不编造。
// 来源：https://www.teleai.com.cn/doc/cQo5DXMRNoHECdaPasOv/hjQ3zhABy0YZFlT3o42b
//       https://www.teleai.com.cn/doc/gWIMlX7SG3URnprakWGF/zBu7z5IBYuEJwcDsFB8g
const teleaiEfforts = Object.freeze(['off', 'high'])
const teleaiThinkingIds = new Set(['xing4.1-preview', 'xing4.0-29b-a4b', 'telechat3-438b-a24b', 'xing4.0-29b-intent'])
// 视觉理解：实测 `xing-vl2.0` 走同一 chat 端点接受 `image_url` 内容块。
// 上游目录不给模态字段，这里按实测证据标注（同类做法见 Raccoon 的图片能力覆盖表）。
const teleaiVisionIds = new Set(['xing-vl2.0'])
const teleaiIsChat = raw => {
  const protocols = Array.isArray(raw?.protocols)
    ? raw.protocols.filter(value => typeof value === 'string').map(value => value.toLowerCase()) : []
  if (protocols.length > 0 && !protocols.includes('openai')) return false
  // 平台控制台按「文本 / 语音 / 多模态生成 / 多模态理解」四组管理服务。
  // 此处只筛聊天目录。视频、图片生成与 OCR 需要各自的任务接口；Xing-Video2.0
  // 的 Bearer 异步接口见 docs/APIKEY-CHANNELS.md，不能当作聊天模型发请求。
  // 视觉理解（`Xing-VL2.0`）是同一 chat 端点，作为视觉模型发布。
  // 用关键词排除而不是写死 id —— 上游新增文本模型时会自动进来。
  const lower = String(raw?.id ?? '').toLowerCase()
  return !/(?:^|[^a-z])(?:ocr|video|image)|^teleocr(?:[^a-z]|$)/.test(lower)
}
// 官方文档参数（2026-12-04 更新，见 docs/APIKEY-CHANNELS.md §天翼 AI）：目录
// `GET /v1/models` 不下发上下文/输出，`xing*` 又不在 pi-ai 内置目录，真拉时两
// 个字段都是 0 → 会落到 128K 默认上下文。这里按官方值补齐，兜底表与之同源。
// `Xing-VL2.0`：官方 VL 文档 max_tokens ≤6144，2026-12-24 实测 6144 即回
// `Input should be less than 6144`（HTTP 200 + 错误正文）→ 输出上限 6143，出站也夹取。
// 上下文官方未给，记 0 交共享层推导。
// ⚠️ 字段名必须是 `context` / `output`（API Key 模型设置只读这两个）；旧表写成
// `contextWindow` / `maxOutputLength`，拉不到目录时上限全部丢失。
const TELEAI_VL_OUTPUT_CAP = 6143
const teleaiCurated = [
  { id: 'Xing4.0-29B-A4B', name: 'Xing4.0-29B-A4B', context: 256000, output: 64000, efforts: [...teleaiEfforts], reasoning: true, defaultEffort: 'high' },
  { id: 'TeleChat3-438B-A24B', name: 'TeleChat3-438B-A24B', context: 256000, output: 64000, efforts: [...teleaiEfforts], reasoning: true, defaultEffort: 'high' },
  { id: 'Xing4.1-Preview', name: 'Xing4.1-Preview', context: 1024000, output: 128000, efforts: [...teleaiEfforts], reasoning: true, defaultEffort: 'high' },
  { id: 'Xing4.0-29B-Intent', name: 'Xing4.0-29B-Intent', context: 256000, output: 64000, efforts: [...teleaiEfforts], reasoning: true, defaultEffort: 'high' },
  { id: 'Xing-VL2.0', name: 'Xing-VL2.0', context: 0, output: TELEAI_VL_OUTPUT_CAP, attachment: true, efforts: [], reasoning: false },
]
const teleaiCuratedById = new Map(teleaiCurated.map(row => [row.id.toLowerCase(), row]))
// 模型级输出硬上限（出站夹取，防止旧设置或默认预算越界被拒）。
const TELEAI_OUTPUT_HARD_CAPS = Object.freeze({ 'xing-vl2.0': TELEAI_VL_OUTPUT_CAP })
const teleaiRow = (id, raw = {}) => {
  const lower = String(id ?? '').toLowerCase()
  const curated = teleaiCuratedById.get(lower)
  const reasoning = teleaiThinkingIds.has(lower)
  const vision = teleaiVisionIds.has(lower)
  return withPiAiModelSpec({
    id,
    name: curated?.name ?? readableModelName(id),
    context: positiveInt(raw.context_length) || curated?.context || 0,
    output: Math.min(positiveInt(raw.max_tokens) || curated?.output || 0, TELEAI_OUTPUT_HARD_CAPS[lower] ?? Infinity),
    ...(vision ? { attachment: true } : {}),
    efforts: reasoning ? [...teleaiEfforts] : [],
    reasoning,
    defaultEffort: reasoning ? 'high' : undefined,
  })
}
export const teleai = {
  id: 'teleai',
  providerId: channelSpec('teleai').providerId,
  title: channelSpec('teleai').title,
  catalogRevision: 'params-20270102',
  protocol: 'openai-completions',
  endpoint: 'https://api-maas.teleai.com.cn',
  chatPath: '/v1/chat/completions',
  baseUrl: 'https://api-maas.teleai.com.cn/v1',
  credentialRef: 'UNIFIED_ROUTER_TELEAI_API_KEY',
  catalog: {
    request: apiKey => ({
      url: 'https://api-maas.teleai.com.cn/v1/models',
      headers: { authorization: 'Bearer ' + apiKey },
    }),
    parse(json) {
      const out = []
      for (const raw of openAiModels(json)) {
        // 真拉目录逐条给 `protocols`；缺这个结构化字段的条目不发布（只靠 id 关键词判不了是不是对话模型）。
        // 兜底表与旧缓存（本地写入、本就没有 protocols）不走这一条。
        if (!supportedId(raw) || !Array.isArray(raw.protocols) || raw.protocols.length === 0 || !teleaiIsChat(raw)) continue
        const id = String(raw.id)
        out.push(teleaiRow(id, raw))
      }
      return out
    },
    restore: row => {
      if (!row || !teleaiIsChat(row)) return null
      return { ...row, ...teleaiRow(row.id, { context_length: row.context, max_tokens: row.output }) }
    },
  },
  // 兜底表与真拉目录共用同一份官方参数（见上方 teleaiCurated）。
  fallback: teleaiCurated,
  // 出站夹取模型级输出硬上限（官方 VL ≤6144；超限上游回 200 + 错误正文，不会触发重试）。
  requestBody(body) {
    const cap = TELEAI_OUTPUT_HARD_CAPS[String(body?.model ?? '').toLowerCase()]
    if (!cap) return body
    const next = { ...body }
    for (const field of ['max_tokens', 'max_completion_tokens']) {
      if (Number.isFinite(next[field]) && next[field] > cap) next[field] = cap
    }
    return next
  },
  // 官方 Chat 方言：off/high 都映射 enable_thinking 布尔开关，不发不支持的 reasoning_effort。
  effortBody(effort, row) {
    if (!Array.isArray(row?.efforts) || !row.efforts.includes(effort)) return undefined
    return { chat_template_kwargs: { enable_thinking: effort !== 'off' } }
  },
  // 官方公共错误码（https://www.teleai.com.cn/doc/8beomrqZ7wPMLDHCojTm/1u2ZwC1iRcHsrt4wvdRD）：
  // 10011001 = TOO_MANY_REQUESTS；10011041 = ORDER_NO_BALANCE（余额不足，不是限流）。
  rateLimit: {
    scanOnOk: false,
    codes: { 10011001: 'rpm' },
    exhaustedCodes: ['10011041'],
  },
  balance: null,
}
