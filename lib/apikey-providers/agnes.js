import { apiQuotaAmount as amount, apiQuotaWindow as windowOf } from '../apikey-quota-projection.js'
import { readableModelName } from '../model-catalog.js'
import { channelSpec } from '../channel-specs.js'
import { MEDIA_MOUNT as AGNES_MEDIA } from '../media-providers/agnes.js'
import { object, validId } from './shared.js'

/* ------------------------------ Agnes ------------------------------ */

// 实测（agnes-3.0-flash）：reasoning_effort 取 none/low/medium/high，
// 默认不思考。档位对所有聊天文本模型统一声明，包括目录里的新 id ——
// 该字段逐请求生效，新模型规格未知只影响 context/output/attachment。
const AGNES_EFFORTS = ['off', 'low', 'medium', 'high']

// 官方文档给出的文本模型规格（docs/APIKEY-CHANNELS.md §1）。
// agnes-2.5-pro-theta 实测在目录里存在但文档未给规格：仍给可读名，但
// context/output 与表外新 id 同样记 0，且不假设图片输入，不编值。
const AGNES_SPECS = {
  'agnes-2.5-flash': { name: 'Agnes 2.5 Flash', context: 524_288, output: 65_536, attachment: true, free: true },
  'agnes-3.0-flash': { name: 'Agnes 3.0 Flash', context: 524_288, output: 65_536, attachment: true, free: true },
  // 官方 2026-12 文档：上下文 1M、最大输出 256K（旧表沿用 2.5 Pro 的 65,536，把输出预算压到 1/4）。
  'agnes-3.0-pro': { name: 'Agnes 3.0 Pro', context: 1_048_576, output: 262_144, attachment: true, paidOnly: true },
  'agnes-2.5-pro': { name: 'Agnes 2.5 Pro', context: 1_048_576, output: 65_536, attachment: true, paidOnly: true },
  'agnes-2.5-pro-alpha': { name: 'Agnes 2.5 Pro Alpha', context: 1_048_576, output: 65_536, attachment: true, paidOnly: true },
  'agnes-2.5-pro-beta': { name: 'Agnes 2.5 Pro Beta', context: 1_048_576, output: 65_536, attachment: true, paidOnly: true },
  // 官方 Theta 文档明确支持「文本 + 公开图像 URL」输入；上下文 / 输出未给具体值，记 0。
  'agnes-2.5-pro-theta': { name: 'Agnes 2.5 Pro Theta', context: 0, output: 0, attachment: true, paidOnly: true },
}

const agnesRow = id => {
  const known = AGNES_SPECS[id]
  return {
    id,
    name: known?.name ?? readableModelName(id),
    context: known?.context ?? 0,
    output: known?.output ?? 0,
    attachment: known?.attachment ?? false,
    reasoning: true,
    efforts: [...AGNES_EFFORTS],
    defaultEffort: 'off',
    ...(known?.free ? { free: true } : {}),
    ...(known?.paidOnly ? { paidOnly: true } : {}),
  }
}

export const agnes = {
  id: 'agnes',
  title: channelSpec('agnes').title,
  // 官方/实测默认明确为不思考；共享设置层不得把它提升成 medium。
  preserveDeclaredEffort: true,
  endpoint: 'https://api.agnes-ai.cn',
  chatPath: '/v1/chat/completions',
  baseUrl: 'https://api.agnes-ai.cn/v1',
  credentialRef: 'UNIFIED_ROUTER_AGNES_API_KEY',
  tools: { module: './image-tools.js' },
  // 视频生成的规格挂载，与 tools 同一先例：管理器动态 import module，调用
  // module[register](...) 得到设计 §6.2 的媒体 provider entry；parseCatalog 从聊天目录同一次
  // 响应分流媒体行，fallback 是已核实的兜底行。媒体模型不进聊天目录（catalog.parse 按 id 前缀过滤 agnes-video-*）。
  media: { module: './media-providers/agnes.js', ...AGNES_MEDIA },
  catalog: {
    request(key) {
      return { url: 'https://api.agnes-ai.cn/v1/models', headers: { authorization: 'Bearer ' + key } }
    },
    parse(json) {
      if (!object(json) || !Array.isArray(json.data)) return []
      const rows = []
      const seen = new Set()
      for (const entry of json.data) {
        if (!object(entry) || !validId(entry.id) || seen.has(entry.id)) continue
        // 同一目录混入图片/视频生成模型，以及只挂内部端点的模型。
        // ⚠️ 实测 2026-12-02：`agnes-sys1-1.0` 的 `supported_endpoint_types` 是
        // `["systemone"]`（不再是旧注释里的 `[]`），旧规则只挡空数组所以漏收。
        // 现在按「必须含聊天端点」判：缺失该字段时不挡（目录普遍不回）。
        if (entry.id.startsWith('agnes-image') || entry.id.startsWith('agnes-video')) continue
        if (Array.isArray(entry.supported_endpoint_types)
          && (entry.supported_endpoint_types.length === 0
            || !entry.supported_endpoint_types.some(type => typeof type === 'string' && /chat|openai/i.test(type)))) continue
        seen.add(entry.id)
        rows.push(agnesRow(entry.id))
      }
      return rows
    },
    next() { return undefined },
  },
  // 拉不到上游目录时的兜底：只放确认存在的文本模型 id（实测目录 + 官方文档）。
  fallback: [
    'agnes-2.5-flash',
    'agnes-3.0-flash',
    'agnes-3.0-pro',
    'agnes-2.5-pro',
    'agnes-2.5-pro-beta',
    'agnes-2.5-pro-alpha',
    'agnes-2.5-pro-theta',
  ].map(agnesRow),
  // 实测：thinking:{type:'disabled'} 关不掉思考，禁用；关思考发 'none'。
  effortBody(effort) {
    if (effort === 'off') return { reasoning_effort: 'none' }
    if (AGNES_EFFORTS.includes(effort)) return { reasoning_effort: effort }
    return undefined
  },
  // 站点是 New API 分支：字段名沿用 OpenAI 的 `*_usd`，但中国站按人民币计价
  // （官方定价页为人民币；2026-12-24 实测余额不足报错写「剩余额度: ￥0.000000」）→ 单位 CNY。
  // usage.total_usage 按 OpenAI 账单口径是「分」。实测无限额度的 hard_limit_usd 为 100,000,000
  // （New API 的无限标记）；旧阈值 10,000,000 会把 1000 万–1 亿之间的有限额度误显示成无限。
  balance: {
    requests(key) {
      const headers = { authorization: 'Bearer ' + key, accept: 'application/json' }
      return [
        { url: 'https://api.agnes-ai.cn/v1/dashboard/billing/subscription', headers },
        { url: 'https://api.agnes-ai.cn/v1/dashboard/billing/usage', headers },
      ]
    },
    parse(jsons) {
      const [sub, usage] = Array.isArray(jsons) ? jsons : []
      // 200 但带 error 的信封、负数都不是读数（不能当余额 / 已用展示）。
      if (sub?.error || usage?.error) return null
      const limit = sub?.hard_limit_usd
      const total = usage?.total_usage
      if (!Number.isFinite(limit) || !Number.isFinite(total)) return null
      if (limit < 0 || total < 0) return null
      const unlimited = limit >= 100_000_000
      return { used: total / 100, limit: unlimited ? null : limit, unlimited, unit: 'CNY' }
    },
  },
  /**
   * **控制台额度配方**（与 `catalog.request/parse` 同构）。
   *
   * 为什么写在规格里：控制台额度的取数与解析每家都不一样（Bearer vs Cookie、
   * 成功码在 `code` 还是 `errorCode`、窗口字段各一套）。上一版把两家写成共享层
   * 里的一串 `provider === 'agnes' ? … : …`，第三个渠道接进来就只能继续嵌套三元。
   * 现在共享执行器（`lib/apikey-quota.js`）只负责取凭据、并发请求、归一化状态，
   * **加一个 API Key 渠道时不需要动执行器**。
   *
   * 命中 `consoleUrl` 的渠道才会显示「控制台额度」行。
   */
  consoleQuota: {
    consoleUrl: 'https://platform.agnes-ai.cn/subscribe/subscription',
    baseUrl: 'https://platform-backend.agnes-ai.cn/api',
    // 控制台会话是独立的 Bearer Token（不是 API Key 本身）。
    credentialEnv: 'UNIFIED_ROUTER_AGNES_CONSOLE_TOKEN',
    headers: session => ({
      authorization: `Bearer ${String(session).replace(/^Bearer\s+/i, '')}`,
      'x-user-language': 'zh-CN',
    }),
    paths: ['/user/agentplan/credits', '/cn/user/subscription', '/user/balance'],
    // 站点是 New API 分支：成功码写在 `code`，数据在 `data`。
    pick: json => (String(json?.code) === '200' ? json.data : null),
    read([credits, legacy, cash]) {
      const windows = [
        windowOf('monthly-credits', null, credits?.plan_quota_credits, credits?.plan_balance_credits),
        windowOf('window-credits', credits?.window_used_credits, credits?.window_limit_credits),
        windowOf('pack-credits', null, null, credits?.pack_balance_credits),
        windowOf('window-requests', legacy?.usage?.text_generation?.windowed?.used, legacy?.usage?.text_generation?.windowed?.limit),
        windowOf('weekly-requests', legacy?.usage?.text_generation?.weekly?.used, legacy?.usage?.text_generation?.weekly?.limit),
      ].filter(Boolean)
      const minor = /^cny$/i.test(cash?.currency ?? '') ? amount(cash.available_total_minor ?? cash.total_minor) : null
      return { windows, gifts: [], balance: minor === null ? null : minor / 100 }
    },
    // 521 是源站故障（Cloudflare origin down），不是会话失效，不能提示重新登录。
    expiredCodes: ['401', '403', '1000103'],
  },
  /** 限流信号识别：`scanOnOk` 决定是否连 2xx 响应也扫（有的上游用 200 回限流体）。 */
  rateLimit: { scanOnOk: false, codes: {} },
}
