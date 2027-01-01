import { apiQuotaAmount as amount, apiQuotaWindow as windowOf } from '../apikey-quota-projection.js'
import { readableModelName } from '../model-catalog.js'
import { channelSpec } from '../channel-specs.js'
import { MEDIA_MOUNT as AGNES_MEDIA } from '../media-providers/agnes.js'
import { object, validId } from './shared.js'

/* ------------------------------ Agnes ------------------------------ */

// 实测（agnes-3.0-flash）：reasoning_effort 取 none/low/medium/high，
// 默认不思考。旧一代模型与表外新 id 沿用这组档位；3.1 系列按官方文档逐模型声明
//（3.1 Flash none/low/high/xhigh；3.1 Pro low/medium/xhigh）。
const AGNES_EFFORTS = ['off', 'low', 'medium', 'high']

// 官方文档给出的文本模型规格（docs/APIKEY-CHANNELS.md §1）。
// 2027-01-02 复核 https://www.agnes-ai.cn/zh-Hans/docs/ 模型页与定价页：
// - 新增灰度上线 agnes-3.1-flash / agnes-3.1-pro（文档 lastModified 2026-12-31）；
//   3.1 Flash 推理档位 none/low/high/xhigh、上下文 1,048,576、输出 65,536、
//   天使用户体验价 ¥0；3.1 Pro 推理档位 low/medium/xhigh（不提供 none）、
//   上下文 1,000,000、输出 65,536、无免费体验价。
// - agnes-2.5-flash 文档已 308 重定向到 agnes-3.0-flash；agnes-2.5-pro-alpha 官方
//   模型页标「已废弃」（托管 API 废弃），两者都不再进兜底表。
// agnes-2.5-pro-theta 官方文档给输入模态（文本、图像）但未给上下文/输出具体值：
// 记 0，不编造。
const AGNES_EFFORTS_31_FLASH = Object.freeze(['off', 'low', 'high', 'xhigh'])
const AGNES_EFFORTS_31_PRO = Object.freeze(['low', 'medium', 'xhigh'])
// 旧一代模型未给逐模型档位表：沿用实测（agnes-3.0-flash none/low/medium/high）。
const AGNES_DEFAULT_EFFORTS = Object.freeze(AGNES_EFFORTS)
const AGNES_SPECS = {
  'agnes-3.0-flash': { name: 'Agnes 3.0 Flash', context: 524_288, output: 65_536, attachment: true, free: true },
  // 官方 2026-12 文档：上下文 1M、最大输出 256K（旧表沿用 2.5 Pro 的 65,536，把输出预算压到 1/4）。
  'agnes-3.0-pro': { name: 'Agnes 3.0 Pro', context: 1_048_576, output: 262_144, attachment: true, paidOnly: true },
  'agnes-3.1-flash': {
    name: 'Agnes 3.1 Flash', context: 1_048_576, output: 65_536, attachment: true, free: true,
    efforts: AGNES_EFFORTS_31_FLASH, defaultEffort: 'off',
  },
  'agnes-3.1-pro': {
    name: 'Agnes 3.1 Pro', context: 1_000_000, output: 65_536, attachment: true, paidOnly: true,
    efforts: AGNES_EFFORTS_31_PRO, defaultEffort: undefined,
  },
  'agnes-2.5-pro': { name: 'Agnes 2.5 Pro', context: 1_048_576, output: 65_536, attachment: true, paidOnly: true },
  // 官方模型页标「已废弃」（托管 API 废弃，仅保留历史资料）：不进兜底表；旧目录 id 仍可解析。
  'agnes-2.5-pro-alpha': { name: 'Agnes 2.5 Pro Alpha', context: 1_048_576, output: 65_536, attachment: true, paidOnly: true },
  'agnes-2.5-pro-beta': { name: 'Agnes 2.5 Pro Beta', context: 1_048_576, output: 65_536, attachment: true, paidOnly: true },
  // 官方 Theta 文档明确支持「文本 + 公开图像 URL」输入；上下文 / 输出未给具体值，记 0。
  'agnes-2.5-pro-theta': { name: 'Agnes 2.5 Pro Theta', context: 0, output: 0, attachment: true, paidOnly: true },
}

const agnesRow = id => {
  const known = AGNES_SPECS[id]
  const efforts = known?.efforts ?? AGNES_DEFAULT_EFFORTS
  return {
    id,
    name: known?.name ?? readableModelName(id),
    context: known?.context ?? 0,
    output: known?.output ?? 0,
    attachment: known?.attachment ?? false,
    reasoning: true,
    efforts: [...efforts],
    defaultEffort: known?.efforts ? known.defaultEffort : 'off',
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
    'agnes-3.1-flash',
    'agnes-3.1-pro',
    'agnes-3.0-flash',
    'agnes-3.0-pro',
    'agnes-2.5-pro',
    'agnes-2.5-pro-beta',
    'agnes-2.5-pro-theta',
  ].map(agnesRow),
  // 实测（agnes-3.0-flash）：thinking:{type:'disabled'} 关不掉思考，禁用；关思考发 'none'。
  // 只发行里声明的档位：3.1 Flash 支持 xhigh、3.1 Pro 不支持 off。
  effortBody(effort, row) {
    const allowed = Array.isArray(row?.efforts) ? row.efforts : AGNES_EFFORTS
    if (!allowed.includes(effort)) return undefined
    if (effort === 'off') return { reasoning_effort: 'none' }
    return { reasoning_effort: effort }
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
