// API Key 渠道（Agnes / 云知声 / 百度千帆 Token Plan / 阿里云百炼 Token Plan）的规格对象：
// 端点、目录解析、兜底表、思考方言与余额/控制台额度解析。形状契约见 docs/APIKEY-CHANNELS.md §2「渠道规格」，
// 渠道事实（哪些是实测、哪些来自官方文档）见同文件 §1。这里不写文档外
// 的能力假设：未确认的上下文/输出记 0，未确认的能力一律 false / []。

import { createHash, createHmac, randomUUID } from 'node:crypto'
import {
  apiQuotaAmount as amount, apiQuotaClampedAmount as clampedAmount,
  apiQuotaGift as giftOf, apiQuotaWindow as windowOf,
} from './apikey-quota-projection.js'
import { withPiAiModelSpec } from './pi-ai-catalog.js'
import { readableModelName } from './model-catalog.js'
import { channelSpec } from './channel-specs.js'
import { PLAN_EFFORTS } from './sensenova-params.js'
// 媒体规格的挂载描述（模块、注册函数名、目录分流解析器、已核实的兜底行）。这三个模块是纯数据与
// 纯函数（只依赖 ./media-providers/shared.js），在加载期引入不会带来网络或凭据访问。
import { MEDIA_MOUNT as AGNES_MEDIA } from './media-providers/agnes.js'
import { MEDIA_MOUNT as BAILIAN_MEDIA } from './media-providers/bailian.js'
import { MEDIA_MOUNT as STEPFUN_MEDIA } from './media-providers/stepfun.js'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// 目录行 id 校验：非空字符串且 ≤256 字符（与快照投影的 id 上限一致）。
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 256

// 日期快照共享同族基础型号的参数与能力；只剥离末尾四位发布批次，
// 精确条目仍优先，后续快照无需逐个登记。
const datedBaseId = id => String(id ?? '').toLowerCase().replace(/-\d{4}$/, '')
const modelSpecForId = (specs, id) => specs[id] ?? specs[datedBaseId(id)]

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

const agnes = {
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

/* ---------------------------- 云知声 MaaS ---------------------------- */

// 思考档位按官方 OpenAI 兼容文档的 reasoning_effort 表（https://maas.unisound.com/docs/api/text/openai-compatible，
// 2026-12-24 抓取）逐模型发布：只发布「支持的档位」，映射档（如 u2-med 的 xhigh→high）不另列；
// `off`（出站 none）只给文档写明 none 关闭思考、或 2026-12-24 实测 reasoning_tokens 归零的模型。
// 始终思考的模型（kimi-k3、glm-5.3/5.4 等）不发布 off。u2-radimed 默认关闭且不支持开启。
const UNISOUND_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
// 可直接附图聊天的模型（官方模型页「输入模态」声明，2026-11-23 核对）：
// u2-flash 与 u2-med 均为「文本、图片」（u2-med 产品页关键信息表原话），
// u2-radimed 为影像与文本混合输入。u2 只声明文本输入，不挂图片。
const UNISOUND_IMAGE_MODELS = new Set(['u2-flash', 'u2-med', 'u2-radimed'])
/**
 * 云知声转售的第三方模型里**已知支持图片**的那些。
 *
 * 证据来源：云知声的 Anthropic 兼容目录（`/anthropic/v1/models`）**不下发任何能力
 * 字段**（2026-11-23 用真实付费 Key 拉 30 条实测，只有 `max_input` / `context_window`
 * / `max_output`），官方「文本生成」文档也只列 u2 系列。故对第三方模型，按**同 id
 * 模型在其它渠道上游目录里的明确声明**判定（WorkBuddy `supports_images`、Raccoon
 * `vision` 标签、TRAE `multimodal`、Agnes 目录），大小写归一并逐个核对过。
 *
 * 局限：这是跨渠道证据，不是云知声自身的声明；未列出的模型保守判「不支持」。
 * 误判可在该模型的参数里手动开关图片（`supportsImage`），不会静默失败——真发图
 * 时上游会明确报错。
 */
const UNISOUND_IMAGE_MODELS_CROSS_CHANNEL = new Set([
  // pi-ai 内置目录（`@earendil-works/pi-ai` 的 providers/data，2026-11-23 逐 provider 全票核对）
  // 判为支持图片的：
  'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-plus', 'qwen3.6-plus', 'qwen3.6-flash',
  // `qwen3.6-35b-a3b`：pi-ai 无此条目，按阿里云百炼官方模型页 ——「原生视觉语言模型」，
  // 输入模态 Image / Text / Video（https://www.alibabacloud.com/help/zh/model-studio/qwen3-6-35b-a3b）。
  'qwen3.6-35b-a3b',
  'kimi-k3', 'kimi-k2.5', 'kimi-k2.6',
  'deepseek-v4.1-flash',
  'minimax-m3',
  'mimo-v2.6-pro', 'mimo-v2.6-flash',
  // `glm-5.3-flash`：pi-ai 16 个 provider 里 15 个判支持，只有 radius 一家判纯文本 —
  // 按多数保留（与同系列的 `glm-5.3` 不同：那个是 7/7 全票纯文本）。
  'glm-5.3-flash',
  // 无 pi-ai 条目（转售独有 id），但 WorkBuddy 上游目录声明 `supports_images: true`。
  'doubao-seed-2.1-pro', 'doubao-seed-2.1-turbo',
])
/**
 * ⚠️ 以下模型**不**在图片集合里，pi-ai 全部 provider 都判纯文本，别凭"看起来是多模态"
 * 加回来：`glm-5.2` / `glm-5.3` / `glm-5.1` / `glm-5`、`deepseek-v4-pro` /
 * `deepseek-v4-flash-0731`、`qwen3.7-max`、`minimax-m2.5`、`hy3` / `hy4-preview`。
 * WorkBuddy 对 `glm-5.2` / `glm-5.3` / `deepseek-v4-pro` 声明 `supports_images: true`，
 * 那是它自己渠道的口径；云知声转售按原厂能力（pi-ai 的 zai / deepseek 等官方路由）判定。
 */
/** 该模型能否直接附图：先查官方文档确认的 u2 系列，再查跨渠道证据。 */
const unisoundSupportsImage = id => {
  const bare = String(id ?? '').trim().toLowerCase()
  return UNISOUND_IMAGE_MODELS.has(bare) || UNISOUND_IMAGE_MODELS_CROSS_CHANNEL.has(bare)
    || UNISOUND_IMAGE_MODELS_CROSS_CHANNEL.has(datedBaseId(bare))
}
const UNISOUND_THINKING = {
  // 官方：u2 / u2-flash 支持 none…max 全部七档（实测 u2-flash none 归零、max 生效）。
  'u2-flash': { efforts: UNISOUND_EFFORTS, defaultEffort: 'high' },
  u2: { efforts: UNISOUND_EFFORTS, defaultEffort: 'high' },
  // 官方：u2-med 仅 none/low/medium/high（minimal→low、xhigh/max→high 是服务端映射，不另列）。
  'u2-med': { efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'high' },
  'u2-radimed': { efforts: [], defaultEffort: undefined },
  // 转售第三方模型（同一官方表）。
  'deepseek-v4-pro': { efforts: ['high', 'max'], defaultEffort: 'high' },
  'glm-5.2': { efforts: ['high', 'max'], defaultEffort: 'high' },
  'glm-5.1': { efforts: ['high', 'max'], defaultEffort: 'high' },
  'glm-5': { efforts: ['high', 'max'], defaultEffort: 'high' },
  'deepseek-v4-flash-0731': { efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  'deepseek-v4.1-flash': { efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  'deepseek-v4.1-flash-1214': { efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high' },
  'deepseek-v4-pro-0813': { efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high' },
  'deepseek-v4.1-flash-1017': { efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high' },
  'kimi-k3': { efforts: ['low', 'high', 'max'], defaultEffort: 'max' },
  'glm-5.3': { efforts: ['low', 'high', 'max'], defaultEffort: 'max' },
  'glm-5.3-flash': { efforts: ['low', 'high', 'max'], defaultEffort: 'max' },
  'glm-5.3-flashx': { efforts: ['low', 'high', 'max'], defaultEffort: 'max' },
  'glm-5.4': { efforts: ['low', 'high', 'max'], defaultEffort: 'max' },
  'kimi-k3.1-pro': { efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  'kimi-k3.1-pro-highspeed': { efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  'mimo-v2.6-pro-ultraspeed': { efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  'qwen3.8-max': { efforts: ['off', 'low', 'medium', 'xhigh'], defaultEffort: 'xhigh' },
  'qwen3.8-flash': { efforts: ['off', 'low', 'medium', 'xhigh'], defaultEffort: 'xhigh' },
  'qwen3.8-omni-flash': { efforts: ['off', 'low', 'medium', 'xhigh'], defaultEffort: 'xhigh' },
  'qwen4-max': { efforts: ['off', 'low', 'high', 'xhigh'], defaultEffort: 'high' },
  'hy4-preview': { efforts: ['off', 'high'], defaultEffort: 'high' },
  'hy3': { efforts: ['off', 'low', 'high'], defaultEffort: 'high' },
  // mimo-v2.6-pro / flash：none 关闭，其余档位行为一致（现阶段不区分强度）→ 只给开 / 关。
  'mimo-v2.6-pro': { efforts: ['off', 'high'], defaultEffort: 'high' },
  'mimo-v2.6-flash': { efforts: ['off', 'high'], defaultEffort: 'high' },
  // doubao 的 none 映射 minimal、minimal 才关思考（私有语义），关闭档暂不发布。
  'doubao-seed-2.1-pro': { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  'doubao-seed-2.1-turbo': { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
}

// U Plan 订阅档位对应的 5 小时积分上限：上游没下发 `window5hLimit` 时才用它回落。
const UNISOUND_PLAN_BY_CODE = new Map([
  ['U-FREE', { plan: 'Free', windowLimit: 500 }],
  ['U-STANDARD', { plan: 'Standard', windowLimit: 2000 }],
  ['U-PLUS', { plan: 'Plus', windowLimit: 12000 }],
])

/**
 * 把上游「剩余 X 天 X 小时 / X 小时 X 分钟」这类**分段字段**折成毫秒。
 *
 * 上游不直接给 epoch，而是拆成 `weeklyResetInDays` + `weeklyResetInHours` 这类
 * 兄弟字段，并额外给「不足一小时」的哨兵布尔值。任一段超出合法范围就整条作废
 *（返回 null），不猜。
 */
function unisoundResetInMs(data, weekly) {
  const prefix = weekly ? 'weeklyResetIn' : 'window5hResetIn'
  const major = data?.[prefix + (weekly ? 'Days' : 'Hours')]
  const minor = data?.[prefix + (weekly ? 'Hours' : 'Minutes')]
  const unit = weekly ? 3600000 : 60000
  if (data?.[prefix + (weekly ? 'LessThanOneHour' : 'LessThanOneMinute')] === true) return unit
  const valid = (value, max) => Number.isInteger(value) && value >= 0 && value <= max
  if (major == null && minor == null || major != null && !valid(major, weekly ? 7 : 5) || minor != null && !valid(minor, weekly ? 23 : 59)) return null
  const count = (major ?? 0) * (weekly ? 24 : 60) + (minor ?? 0)
  return count <= (weekly ? 168 : 300) ? Math.max(count, 1) * unit : null
}

const unisoundRow = (id, name, context, output) => {
  const thinking = UNISOUND_THINKING[id] ?? UNISOUND_THINKING[String(id).toLowerCase()] ?? { efforts: [], defaultEffort: undefined }
  return {
    id,
    name,
    context,
    output,
    attachment: unisoundSupportsImage(id),
    reasoning: thinking.efforts.length > 0,
    efforts: [...thinking.efforts],
    defaultEffort: thinking.defaultEffort,
  }
}

const unisound = {
  id: 'unisound',
  title: channelSpec('unisound').title,
  endpoint: 'https://maas-api.unisound.com',
  chatPath: '/v1/chat/completions',
  baseUrl: 'https://maas-api.unisound.com/v1',
  credentialRef: 'UNIFIED_ROUTER_UNISOUND_API_KEY',
  // 控制台会话（Cookie）独立凭据：设置页浏览器登录收割 / 粘贴导入，额度读取用。
  consoleCredentialRef: 'UNIFIED_ROUTER_UNISOUND_CONSOLE',
  // 控制台登录页与 Cookie 域：launchIsolatedBrowserCookieLogin 用。
  // 直达 /login 登录页（而非 /admin/subscript SPA shell）：未登录时 SPA 会先下发
  // 匿名 JSESSIONID 再前端跳转，收割易抓到登录换发前的旧会话；直达登录页让
  // 登录成功后的认证态 JSESSIONID 成为浏览器里该域的唯一会话。
  consoleLogin: {
    url: 'https://maas.unisound.com/login',
    cookieUrls: ['https://maas.unisound.com'],
    cookieDomain: 'maas.unisound.com',
    // 会话有效判据与额度读取同一个只读接口（接入清单：verify 调额度接口）：账号信息有效但无
    // 订阅权限的会话不算登录成功。需要 errorCode '0' 且 result 为对象。
    async verify(cookie, fetchJson, signal) {
      const headers = { cookie }
      const xsrf = String(cookie).match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/)?.[1]
      if (xsrf) headers['x-xsrf-token'] = decodeURIComponent(xsrf)
      const json = await fetchJson({ url: 'https://maas.unisound.com/manager/u-plan/subscription/current', headers }, signal)
      return String(json?.errorCode ?? json?.code) === '0' && object(json?.result)
    },
  },
  // 多模态能力工具（官方 SkillHub 六个模型 Skill 的 Host 移植，lib/unisound-tools.js）。
  tools: { module: './unisound-tools.js', outputDirName: 'unisound-tools-output' },
  // 媒体挂载：宿主朗读 / 语音输入（speech）以及通用 audio_generate / audio_transcribe 的
  // audio.tts / audio.asr 分支。云知声是调用参数（model 前缀 unisound/），不再注册独立音频工具。
  media: { module: './media-providers/unisound.js', register: 'createMediaProvider' },
  catalog: {
    restore: row => ({ ...row, attachment: unisoundSupportsImage(row.id) }),
    // 目录走 Anthropic 兼容端点：官方文档写明 x-api-key 与 Bearer「选择其中一种」，
    // 只发 Bearer（2026-12-24 实测 Bearer 单独 200）。
    request(key, cursor) {
      let url = 'https://maas-api.unisound.com/anthropic/v1/models?limit=1000'
      if (cursor) url += '&after_id=' + encodeURIComponent(cursor)
      return { url, headers: { authorization: 'Bearer ' + key } }
    },
    parse(json) {
      if (!object(json) || !Array.isArray(json.data)) return []
      const rows = []
      const seen = new Set()
      for (const entry of json.data) {
        if (!object(entry) || !validId(entry.id) || seen.has(entry.id)) continue
        seen.add(entry.id)
        const name = typeof entry.display_name === 'string' && entry.display_name ? entry.display_name : entry.id
        const context = Number.isInteger(entry.context_window) && entry.context_window > 0 ? entry.context_window : 0
        const output = Number.isInteger(entry.max_output) && entry.max_output > 0 ? entry.max_output : 0
        rows.push(unisoundRow(entry.id, name, context, output))
      }
      return rows
    },
    next(json) {
      return object(json) && json.has_more === true && typeof json.last_id === 'string' && json.last_id.length > 0
        ? json.last_id
        : undefined
    },
  },
  // 兜底只放上游目录确认存在的 u2 系列，规格取 **2026-11-23 真实 Key 拉取的
  // `/anthropic/v1/models` 真值**（不是第三方转述）：
  // u2-flash 1,048,576 / 262,144；u2 160,000 / 64,000；u2-med 262,144；
  // u2-radimed 40,960。u2-med 与 u2-radimed 的 `max_output` 上游就是 `null`
  //（不公开）→ 记 0，输出预算走通用推导，不编造官方值。
  fallback: [
    unisoundRow('u2-flash', 'u2-flash', 1_048_576, 262_144),
    unisoundRow('u2', 'u2', 160_000, 64_000),
    unisoundRow('u2-med', 'u2-med', 262_144, 0),
    unisoundRow('u2-radimed', 'u2-radimed', 40_960, 0),
  ],
  effortBody(effort, row) {
    if (!Array.isArray(row?.efforts) || !row.efforts.includes(effort)) return undefined
    return { reasoning_effort: effort === 'off' ? 'none' : effort }
  },
  balance: null, // 官方文档没有公开余额接口
  consoleQuota: {
    consoleUrl: 'https://maas.unisound.com/admin/subscript',
    baseUrl: 'https://maas.unisound.com/manager',
    // 控制台会话是 Cookie（浏览器登录收割或粘贴），不是 API Key 本身。
    credentialEnv: 'UNIFIED_ROUTER_UNISOUND_CONSOLE_COOKIE',
    headers(session) {
      const headers = { cookie: session }
      // 控制台前端对写请求带 X-XSRF-TOKEN（取自 XSRF-TOKEN Cookie）；只读 GET 也照带，
      // 与浏览器行为一致，避免网关对缺失该头的会话请求另眼相待。
      const xsrf = String(session).match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/)?.[1]
      if (xsrf) headers['x-xsrf-token'] = decodeURIComponent(xsrf)
      return headers
    },
    paths: ['/u-plan/subscription/current'],
    // 成功码写在 `errorCode`，数据在 `result`（与 Agnes 的 code/data 相反）。
    pick: json => (String(json?.errorCode ?? json?.code) === '0' ? json.result : null),
    read([credits]) {
      const weeklyLimit = amount(credits?.weeklyPointsTotal)
      const weeklyRemain = clampedAmount(credits?.weeklyPointsRemain)
      const raw5hLimit = amount(credits?.window5hLimit)
      const raw5hRemain = clampedAmount(credits?.window5hRemain)
      // 上游没给 5 小时上限时按套餐档位回落，再不行按周额度的 1/5 估算。
      const code = typeof credits?.planCode === 'string' ? credits.planCode.trim().toUpperCase() : ''
      const knownPlan = UNISOUND_PLAN_BY_CODE.get(code)
      const plan5hLimit = knownPlan?.windowLimit
        ?? (weeklyLimit !== null && weeklyLimit > 0 ? Math.round(weeklyLimit / 5) : null)
      const window5hLimit = raw5hLimit ?? plan5hLimit
      const window5hRemain = raw5hRemain ?? (raw5hLimit === null ? plan5hLimit : null)
      const shortWindow = windowOf('window-points', null, window5hLimit, window5hRemain, unisoundResetInMs(credits, false))
      // 设置页可以补齐未激活的短窗，但不要让这条推算值取代真实周余量上报。
      if (shortWindow && raw5hLimit === null) shortWindow.estimate = true
      const windows = [
        shortWindow,
        windowOf('weekly-points', credits?.weeklyPointsUsed, weeklyLimit, weeklyRemain, unisoundResetInMs(credits, true)),
      ].filter(Boolean)
      const gifts = Array.isArray(credits?.giftQuotas)
        ? credits.giftQuotas
          .map(item => giftOf(item?.modelId, item?.usedAmount, item?.totalAmount, item?.remainAmount, item?.unit ?? item?.displayUnit))
          .filter(Boolean)
        : []
      return { windows, gifts, balance: null, ...(knownPlan ? { plan: knownPlan.plan } : {}) }
    },
    expiredCodes: ['401', '403', '521', '1000103'],
    // 会话失效还有中文错误串判据（上游对失效会话回 errorCode '1' + errorMsg「用户未登录或session超时」）。
    expiredPattern: /未登录|session.{0,5}超时/i,
  },
  // 上游用 2xx + 业务码表达限流（`100501` = RPM，`100502` = TPM），所以连 2xx 也要扫。
  rateLimit: { scanOnOk: true, codes: { '100501': 'rpm', '100502': 'tpm' } },
}

/* --------------------- 百度千帆 Token Plan 个人版 --------------------- */

// 官方文档：
// - 模型范围与专属错误码：https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6（2026-11-11）
// - 模型规格：https://cloud.baidu.com/doc/qianfan/s/rmh4stp0j（2026-11-25）；旧表：/doc/qianfan-docs/s/7m95lyy43
// - 深度思考参数（thinking / reasoning_effort）：https://cloud.baidu.com/doc/qianfan-docs/s/Wm95lyynv（2026-11-24）
const QIANFAN_EFFORT_DEEPSEEK = ['off', 'high', 'max']
const QIANFAN_ERNIE_FLASH = 'ernie-5.5-flash-preview'
const QIANFAN_EFFORT_ERNIE_FLASH = ['off', 'low', 'medium', 'high']
const QIANFAN_EFFORT_ERNIE_LIGHT = ['off', 'low', 'high', 'max']
const QIANFAN_EFFORT_TOGGLE = ['off', 'high']
const QIANFAN_EFFORT_ALWAYS_ON = ['high']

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
  'deepseek-v4.1-flash': {
    name: 'DeepSeek V4.1 Flash', context: 1_000_000, output: 393_216, attachment: true,
    efforts: QIANFAN_EFFORT_DEEPSEEK, defaultEffort: 'high', mode: 'effort',
  },
  'deepseek-v4-pro': {
    name: 'DeepSeek V4 Pro', context: 1_000_000, output: 131_072, attachment: false,
    efforts: QIANFAN_EFFORT_DEEPSEEK, defaultEffort: 'high', mode: 'effort',
  },
  'deepseek-v4-pro-0813': {
    name: 'DeepSeek V4 Pro 0813', context: 1_000_000, output: 131_072, attachment: false,
    efforts: QIANFAN_EFFORT_DEEPSEEK, defaultEffort: 'high', mode: 'effort',
  },
  'deepseek-v4-flash-0731': {
    name: 'DeepSeek V4 Flash 0731', context: 1_000_000, output: 131_072, attachment: false,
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
  'glm-5.2': {
    name: 'GLM 5.2', context: 1_000_000, output: 131_072, attachment: false,
    efforts: QIANFAN_EFFORT_TOGGLE, defaultEffort: 'high', mode: 'thinking',
  },
  'glm-5.1': {
    name: 'GLM 5.1', context: 198_000, output: 131_072, attachment: false,
    efforts: QIANFAN_EFFORT_TOGGLE, defaultEffort: 'high', mode: 'thinking',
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

/** 解析千帆控制台返回的过期时间（支持 ISO 或 UTC+8 本地时间串 `YYYY-MM-DD HH:mm:ss`）。 */
function parseCstTimeMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw > 1e12 ? raw : raw * 1000
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text) return null
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(text)
    ? text.replace(/\s+/, 'T') + '+08:00'
    : text
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? ms : null
}

const QIANFAN_CONSOLE_HEADERS = session => ({
  cookie: session,
  accept: 'application/json',
  'x-requested-with': 'XMLHttpRequest',
})

const qianfan = {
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
  fallback: Object.keys(QIANFAN_SPECS).map(qianfanRow),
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

/* --------------------- 阿里云百炼 Token Plan --------------------- */

// 官方文档：
// - 个人版支持模型：https://help.aliyun.com/zh/model-studio/token-plan-personal-overview（2026-11-16）
// - OpenAI 兼容思考参数（enable_thinking / reasoning_effort）：https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions
// - 常见报错与限流码：https://help.aliyun.com/zh/model-studio/token-plan-faq（2026-11-21）
const BAILIAN_EFFORT_LEVELS = ['off', 'low', 'high', 'xhigh']
const BAILIAN_EFFORT_TOGGLE = ['off', 'high']
// 官方 OpenAI 兼容文档 reasoning_effort 表（2026-12-24 抓取）逐族发布「实际档位」，映射档不另列：
// - Qwen3.8 / Qwen3.6-Flash：low / medium / xhigh（high、max 映射 xhigh），none 关闭，默认 xhigh；
// - DeepSeek V4.1 Flash、V4 Flash 0731、V4 Pro 0813：low / high / max，默认 high；
// - DeepSeek V4 Pro、GLM-5.2：high / max（low/medium→high、xhigh→max），默认 high；
// - GLM-5.4：low / high / max；GLM-5.3 系列始终思考（enable_thinking 只收 true）。
const BAILIAN_EFFORT_QWEN38 = ['off', 'low', 'medium', 'xhigh']
const BAILIAN_EFFORT_DEEPSEEK = ['off', 'low', 'high', 'max']
const BAILIAN_EFFORT_HIGH_MAX = ['off', 'high', 'max']
const BAILIAN_EFFORT_GLM_ON = ['low', 'high', 'max']
// 官方「支持的模型」名单（https://help.aliyun.com/zh/model-studio/token-plan-personal-overview，
// 2026-12-08 抓取）。兼容模式 `/models` 端点只回 id 不回类型，模型类型只能来自官方文档，
// 且该端点会混入 Token Plan 不支持的模型（如视频生成 happywan，2026-12-08 目录缓存真拉）。
//
// 这是一份**白名单**：只发布官方表标注「文本生成」的模型；名单外一律不发布
// （官方新增模型时同步更新此表）。图像/视频/语音模型在文本 Base URL 下无法调用，
// 决策模型走独立端点（decision-model-preview 实测 chat 端点回 400）。
const BAILIAN_MODEL_TYPES = {
  auto: 'chat',
  'qwen4-max': 'chat',
  'qwen3.8-max': 'chat',
  'qwen3.8-flash': 'chat',
  'qwen3.7-max': 'chat',
  'qwen3.7-plus': 'chat',
  'qwen3.6-flash': 'chat',
  'deepseek-v4.1-flash': 'chat',
  'deepseek-v4.1-flash-1017': 'chat',
  'deepseek-v4-pro': 'chat',
  'deepseek-v4-pro-0813': 'chat',
  'deepseek-v4-flash-0731': 'chat',
  'glm-5.4': 'chat',
  'glm-5.3': 'chat',
  'glm-5.2': 'chat',
  'qwen-image-3.0-pro': 'image',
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
  'decision-model-preview': 'decision',
}
const bailianIsChatModel = id => modelSpecForId(BAILIAN_MODEL_TYPES, id) === 'chat'

const BAILIAN_SPECS = {
  'qwen4-max': {
    name: 'Qwen4 Max', context: 1_000_000, output: 262_144, attachment: true,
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
    name: 'DeepSeek V4.1 Flash', context: 1_048_576, output: 393_216, attachment: true,
    efforts: BAILIAN_EFFORT_DEEPSEEK, defaultEffort: 'high', mode: 'effort',
  },
  'deepseek-v4.1-flash-1017': {
    name: 'DeepSeek V4.1 Flash 1017', context: 1_048_576, output: 393_216, attachment: true,
    efforts: BAILIAN_EFFORT_DEEPSEEK, defaultEffort: 'high', mode: 'effort',
  },
  'deepseek-v4-pro': {
    name: 'DeepSeek V4 Pro', context: 1_048_576, output: 393_216, attachment: false,
    efforts: BAILIAN_EFFORT_HIGH_MAX, defaultEffort: 'high', mode: 'effort',
  },
  'deepseek-v4-pro-0813': {
    name: 'DeepSeek V4 Pro 0813', context: 1_048_576, output: 393_216, attachment: false,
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

const BAILIAN_USAGE_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage'
const BAILIAN_CONSOLE_PAGE = 'https://bailian.console.aliyun.com/cn-beijing?tab=plan'
const BAILIAN_GATEWAY_URL = `https://bailian-cs.console.aliyun.com/data/api.json?action=BroadScopeAspnGateway&product=sfm_bailian&api=${encodeURIComponent(BAILIAN_USAGE_API)}`
const BAILIAN_CLI_TOKEN_URL = 'https://modelstudio.cn-beijing.aliyuncs.com/modelstudio/cli/generateAccessToken'
// RAM 子账号读个人版 Token Plan 用量需要的完整授权（阿里云 Token Plan 文档 / 官方 bl CLI 同口径）：
// ① 换 CLI token 需 modelstudio:GenerateCLIAccessToken（Token Plan 只读策略不含）；
// ② 读用量网关需 AliyunTokenPlanReadOnlyAccess + AliyunBSSReadOnlyAccess + Model Studio 账号管理页授权。
const BAILIAN_RAM_HINT = 'RAM 子账号读个人版 Token Plan 需主账号授予：① modelstudio:GenerateCLIAccessToken（可用 AliyunBailianFullAccess，或自定义策略单授此动作；AliyunTokenPlanReadOnlyAccess 等只读策略不含）；② AliyunTokenPlanReadOnlyAccess + AliyunBSSReadOnlyAccess 系统策略；③ Model Studio（百炼）控制台「账号管理」页给该 RAM 用户 Administrator 或 Subscribe Plan 权限。或直接用主账号 AccessKey。'

/** 用量网关 params：CLI token 与 Cookie 两条路都必须带 cornerstoneParam，否则网关回 Bad Request。 */
function bailianUsageParams() {
  return JSON.stringify({
    Api: BAILIAN_USAGE_API,
    V: '1.0',
    Data: {
      cornerstoneParam: {
        feURL: `${BAILIAN_CONSOLE_PAGE}#/efm/subscription/token-plan/personal`,
        protocol: 'V2',
        console: 'ONE_CONSOLE',
        productCode: 'p_efm',
        switchUserType: 3,
        domain: 'bailian.console.aliyun.com',
        consoleSite: 'BAILIAN_ALIYUN',
        userNickName: '',
        userPrincipalName: '',
      },
    },
  })
}

/** 网关 NotAuthorised（第②层授权缺失）：重签无益，带完整授权指引抛出，保存路径透给用户。 */
function bailianNotAuthorisedError(errCode) {
  const err = new Error(BAILIAN_RAM_HINT)
  err.expired = true
  err.userMessage = `百炼控制台拒绝（${errCode}）：${BAILIAN_RAM_HINT}`
  return err
}
const BAILIAN_CLI_GATEWAY_URL = `https://bailian-cs.console.aliyun.com/cli/api.json?action=BroadScopeAspnGateway&product=sfm_bailian&api=${encodeURIComponent(BAILIAN_USAGE_API)}`
const bailianCliTokenCache = new Map()

/**
 * 解析阿里云 AccessKey 凭据（支持 `AccessKeyId:AccessKeySecret` 或 JSON 对象）。
 * 与 Cookie 区分：Cookie 一定含 `=` 且不以 `LTAI` 开头，或经显式 JSON 指定。
 */
export function parseAliyunAccessKey(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text) return null
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text)
      const id = String(parsed?.accessKeyId ?? parsed?.AccessKeyId ?? '').trim()
      const secret = String(parsed?.accessKeySecret ?? parsed?.AccessKeySecret ?? '').trim()
      if (id && secret && !/\s/.test(id) && !/\s/.test(secret)) return { id, secret }
    } catch { return null }
    return null
  }
  const colon = text.indexOf(':')
  if (colon <= 0 || text.includes(';')) return null
  const id = text.slice(0, colon).trim()
  const secret = text.slice(colon + 1).trim()
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(id) || !secret || /\s/.test(secret) || secret.length > 256) return null
  return { id, secret }
}

/** 阿里云 OpenAPI V3 签名（ACS3-HMAC-SHA256），零外部依赖。 */
export function signAliyunAcs3({ accessKeyId, accessKeySecret, method = 'POST', url, action, version, body = '', now = new Date(), nonce = randomUUID() }) {
  const parsed = new URL(url)
  const payloadHash = createHash('sha256').update(body, 'utf8').digest('hex')
  const date = now.toISOString().replace(/\.\d{3}Z$/, 'Z')
  const canonicalHeaders = {
    host: parsed.host,
    'x-acs-action': action,
    'x-acs-content-sha256': payloadHash,
    'x-acs-date': date,
    'x-acs-signature-nonce': nonce,
    'x-acs-version': version,
  }
  const signedNames = Object.keys(canonicalHeaders).sort()
  const headerLines = signedNames.map(name => `${name}:${canonicalHeaders[name]}\n`).join('')
  const signedHeaders = signedNames.join(';')
  const queryPairs = [...parsed.searchParams.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')
  const canonicalRequest = [method.toUpperCase(), parsed.pathname || '/', queryPairs, headerLines, signedHeaders, payloadHash].join('\n')
  const hashedCanonical = createHash('sha256').update(canonicalRequest, 'utf8').digest('hex')
  const stringToSign = `ACS3-HMAC-SHA256\n${hashedCanonical}`
  const signature = createHmac('sha256', accessKeySecret).update(stringToSign, 'utf8').digest('hex')
  return {
    ...canonicalHeaders,
    accept: 'application/json',
    'content-type': 'application/json',
    authorization: `ACS3-HMAC-SHA256 Credential=${accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`,
  }
}

/**
 * 把阿里云 mint 拒绝映射成可读中文原因（只输出预定义文案与错误码枚举，不回显原始正文/密钥）。
 * `.expired=true` 让额度读取按过期处理；`.userMessage` 让手动保存把真实原因透给用户。
 */
function bailianAkError(error) {
  const code = String(error?.upstreamCode ?? '')
  const messages = {
    'InvalidAccessKeyId.NotFound': 'AccessKey 不存在或已禁用，请检查 AccessKeyId。',
    'InvalidAccessKeyId': 'AccessKey 无效，请检查 AccessKeyId。',
    'SignatureDoesNotMatch': 'AccessKeySecret 不正确（签名不匹配），请检查 Secret。',
    'NoPermission': `该 AccessKey 缺少 modelstudio:GenerateCLIAccessToken 权限。${BAILIAN_RAM_HINT}`,
    'Forbidden': `该 AccessKey 被拒绝访问。${BAILIAN_RAM_HINT}`,
    'Forbidden.RAM': `该 AccessKey 被 RAM 策略拒绝。${BAILIAN_RAM_HINT}`,
  }
  const userMessage = messages[code] ?? (code ? `阿里云拒绝该 AccessKey（${code}），请检查凭据与 RAM 授权。` : '')
  const err = new Error(userMessage || 'bailian_ak_invalid')
  err.expired = true
  if (userMessage) err.userMessage = userMessage
  return err
}

async function mintBailianCliToken(ak, fetchJson, signal, { force = false } = {}) {
  const cacheKey = createHash('sha256').update(`${ak.id}:${ak.secret}`).digest('hex').slice(0, 16)
  const cached = !force ? bailianCliTokenCache.get(cacheKey) : null
  if (cached && cached.expiresAt > Date.now()) return cached.token
  const body = '{}'
  const headers = signAliyunAcs3({
    accessKeyId: ak.id,
    accessKeySecret: ak.secret,
    method: 'POST',
    url: BAILIAN_CLI_TOKEN_URL,
    action: 'GenerateCLIAccessToken',
    version: '2026-02-10',
    body,
  })
  let json
  try {
    json = await fetchJson({ url: BAILIAN_CLI_TOKEN_URL, method: 'POST', headers, body }, signal)
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
    throw bailianAkError(error)
  }
  const token = json?.cliAccessToken ?? json?.data?.cliAccessToken ?? json?.Data?.cliAccessToken
  if (typeof token !== 'string' || !token.trim()) {
    throw bailianAkError({ upstreamCode: json?.Code ?? json?.code })
  }
  // 官方 token 有效期约 20 分钟；本地缓存 15 分钟，遇到 NotLogined 强制重签一次。
  bailianCliTokenCache.set(cacheKey, { token: token.trim(), expiresAt: Date.now() + 15 * 60_000 })
  return token.trim()
}

async function fetchBailianCliGateway(ak, fetchJson, signal) {
  const invoke = async force => {
    const cliToken = await mintBailianCliToken(ak, fetchJson, signal, { force })
    const body = new URLSearchParams({
      product: 'sfm_bailian',
      action: 'BroadScopeAspnGateway',
      region: 'cn-beijing',
      params: bailianUsageParams(),
    }).toString()
    return fetchJson({
      url: BAILIAN_CLI_GATEWAY_URL,
      method: 'POST',
      headers: {
        authorization: `Bearer ${cliToken}`,
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        accept: 'application/json',
      },
      body,
    }, signal)
  }
  let json = await invoke(false)
  const errCodeOf = res => String(res?.data?.errorCode ?? res?.errorCode ?? '')
  const codeOf = res => String(res?.code ?? '')
  const needsRemint = res => codeOf(res) === '401' || codeOf(res) === '403' || /NotLogined|Login/i.test(errCodeOf(res))
  if (needsRemint(json)) json = await invoke(true)
  if (/NotAuthorised|NotAuthorized/i.test(errCodeOf(json))) throw bailianNotAuthorisedError(errCodeOf(json))
  const expired = codeOf(json) === '401' || codeOf(json) === '403' || /NotLogined|Unauth|Login/i.test(errCodeOf(json))
  return { expired, json }
}

function bailianPercentWindow(id, rawPct, rawResetMs, now) {
  const pct = amount(rawPct)
  if (pct === null) return null
  const clamped = Math.min(1, Math.max(0, pct))
  const used = Math.round(clamped * 1000) / 10
  const remaining = Math.max(0, Math.round((1 - clamped) * 1000) / 10)
  const resetMs = parseCstTimeMs(rawResetMs)
  const resetInMs = resetMs !== null && resetMs > now ? Math.round(resetMs - now) : undefined
  return windowOf(id, used, 100, remaining, resetInMs)
}

/**
 * 读取百炼 Token Plan 个人版用量，支持两种凭据形态：
 * 1) 阿里云 AccessKey（`AccessKeyId:AccessKeySecret` / JSON）：走官方 `bl` CLI 同款
 *    ACS3-HMAC-SHA256 `GenerateCLIAccessToken` → `POST /cli/api.json`（全平台免浏览器、长期有效）；
 * 2) 控制台浏览器 Cookie：GET 控制台页提取 `SEC_TOKEN` → `POST /data/api.json`。
 * ⚠️ Cookie 模式 `cornerstoneParam` 绝不可硬编码某账号的 `switchAgent`。
 */
async function fetchBailianConsoleGateway(session, fetchJson, signal) {
  const ak = parseAliyunAccessKey(session)
  if (ak) return fetchBailianCliGateway(ak, fetchJson, signal)
  const html = await fetchJson({
    url: BAILIAN_CONSOLE_PAGE,
    headers: { cookie: session, accept: 'text/html,application/xhtml+xml' },
    responseType: 'text',
    maxBytes: 1_048_576,
  }, signal)
  const secToken = typeof html === 'string' ? /\bSEC_TOKEN\s*:\s*"([^"]+)"/.exec(html)?.[1] : null
  if (!secToken) return { expired: true, json: null }
  const body = new URLSearchParams({
    product: 'sfm_bailian',
    action: 'BroadScopeAspnGateway',
    region: 'cn-beijing',
    sec_token: secToken,
    params: bailianUsageParams(),
  }).toString()
  const json = await fetchJson({
    url: BAILIAN_GATEWAY_URL,
    method: 'POST',
    headers: {
      cookie: session,
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      accept: 'application/json',
      origin: 'https://bailian.console.aliyun.com',
      referer: BAILIAN_CONSOLE_PAGE,
    },
    body,
  }, signal)
  const code = String(json?.code ?? '')
  const errCode = String(json?.data?.errorCode ?? '')
  if (/NotAuthorised|NotAuthorized/i.test(errCode)) throw bailianNotAuthorisedError(errCode)
  if (code === '401' || code === '403' || /NotLogined|Unauth|Login/i.test(errCode)) {
    return { expired: true, json }
  }
  return { expired: false, json }
}

const bailian = {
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
  // 官方：qwen4-max 非思考模式最大输出 131,072，思考模式（思考 + 回答）262,144。
  // 关思考时把默认 / 旧设置的大输出预算夹到非思考上限，否则上游 400。
  requestBody(body, row, effort) {
    if (effort !== 'off' || String(body?.model ?? '') !== 'qwen4-max') return body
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

/* --------------------- 阶跃星辰 Step Plan（国内） --------------------- */

// 官方文档：
// - 推理模型接入与支持模型：https://platform.stepfun.com/docs/zh/step-plan/integrations/reasoning-api（2026-11-04）
// - 控制台额度：Connect-JSON `POST /api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit`
const STEPFUN_EFFORTS = ['low', 'medium', 'high']
// `step-5` 官方声明到 xhigh/max（2026-12-02 真拉 `/step_plan/v1/models`）。
const STEPFUN_EFFORTS_FULL = ['low', 'medium', 'high', 'xhigh', 'max']
// 非 chat 模型的判据。
//
// ⚠️ 上游 `/v1/models` 的**权威判据是 `model_type` 与 `supported_protocols`**
// （2026-12-02 真拉 39 条核对）：
//   `大语言模型`(11) / `语音合成` / `语音识别` / `实时语音`，另有无 `model_type` 的
//   `dr-search-api`、`search-image`。`supported_protocols` 含 `chat` 的才是可对话模型。
// 旧实现用一张**词元黑名单**（audio/tts/asr/…/gui/1x）近似，既漏 also 误伤：
// `step-gui` 是 `大语言模型` + `supported_protocols:["chat","messages","responses"]`
// 却被 `gui` 词元挡掉；`step-1o-turbo-vision` 是 `大语言模型` + `["chat"]`，
// 旧表没有它的规格于是 ctx/out 记 0。
//
// 现在优先用上游字段判定，词元表只作为**上游没给这两个字段时**的兜底。
const STEPFUN_NON_CHAT_TOKENS = Object.freeze([
  'audio', 'tts', 'asr', 'speech', 'voice', 'video', 'realtime', 'embedding', 'reranker',
  'search', 'gui', 'ocr', '1x',
])
// `realtime`：Step Plan 的实时语音模型（`stepaudio-2.5-realtime`，`model_type` 为「实时语音」）
// 在上游没给 `model_type` / `supported_protocols` 时曾因词元表缺这一项被当成聊天模型发布；
// 媒体模型只应出现在媒体规格里（设计 §5.4），不进聊天目录。
const STEPFUN_NON_CHAT_IDS = Object.freeze(new Set([
  'dr-search-api', 'search-image', 'step-gui',
]))
const STEPFUN_CHAT_ALLOW = Object.freeze(new Set([
  'step-5', 'step-5-preview', 'step-3.7-flash', 'step-3.5-flash', 'step-3.5-flash-2603',
]))
const stepfunIsChat = (id, raw) => {
  const lower = String(id).toLowerCase()
  // 上游权威字段**最先**判：`model_type` 明确写了非大语言模型 → 不是 chat。
  const modelType = typeof raw?.model_type === 'string' ? raw.model_type.trim() : ''
  if (modelType && modelType !== '大语言模型') return false
  // `supported_protocols` 明确列出协议时，必须含 `chat`。
  if (Array.isArray(raw?.supported_protocols) && raw.supported_protocols.length) {
    return raw.supported_protocols.some(entry => typeof entry === 'string' && entry.toLowerCase() === 'chat')
  }
  if (modelType === '大语言模型') return true
  // 上游没给这两个字段 → 才退回本地清单与词元表。
  if (STEPFUN_CHAT_ALLOW.has(lower)) return true
  if (STEPFUN_NON_CHAT_IDS.has(lower)) return false
  const tokens = lower.split(/[-_.]/).filter(Boolean)
  return !STEPFUN_NON_CHAT_TOKENS.some(token => tokens.includes(token))
}

const STEPFUN_SPECS = {
  'step-5': {
    name: 'Step 5', context: 1_024_000, output: 128_000, attachment: true,
    efforts: STEPFUN_EFFORTS_FULL, defaultEffort: undefined,
  },
  // Step Plan 新接入的第三方推理模型（2026-12-22 上线，对应 DeepSeek V4.1 Flash 1214）。
  // 官方文档：支持 `none` / `low` / `high` / `max`，默认 `high`；`none` 关闭思考模式。
  // `/step_plan/v1/models` 不下发 `reasoning_effort_support_list`，由策展表补齐档位。
  // 输出上限沿用上游目录的 64K：文档标称模型最高 384K，但按工程考虑不把最大值当默认上限。
  'deepseek-v4.1-flash': {
    name: 'DeepSeek V4.1 Flash', context: 1_024_000, output: 64_000, attachment: true,
    efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high', supportsOff: true,
  },
  'step-5-preview': {
    name: 'Step 5 Preview', context: 1_024_000, output: 64_000, attachment: true,
    efforts: STEPFUN_EFFORTS, defaultEffort: 'medium',
  },
  'step-3.7-flash': {
    name: 'Step 3.7 Flash', context: 262_144, output: 0, attachment: true,
    efforts: STEPFUN_EFFORTS, defaultEffort: 'medium',
  },
  'step-3.5-flash-2603': {
    name: 'Step 3.5 Flash 2603', context: 262_144, output: 0, attachment: false,
    efforts: STEPFUN_EFFORTS, defaultEffort: 'medium',
  },
  'step-3.5-flash': {
    name: 'Step 3.5 Flash', context: 262_144, output: 0, attachment: false,
    efforts: STEPFUN_EFFORTS, defaultEffort: 'medium',
  },
}
// Step Plan 已停服的型号（官方公告：step-5-preview 2026-12-18 12:00、step-router-v1
// 2026-12-22 12:00 在 Step Plan 停服；2026-12-24 真拉 `/step_plan/v1/models` 均已不列）。
// 目录解析、兜底表与旧缓存恢复三处都要过滤，否则离线或旧缓存会复活必失败的模型。
// 按量 API 的 step-5-preview 不受影响（公告只针对 Step Plan），step-router-v1 两边都下线。
const STEPFUN_PLAN_RETIRED = Object.freeze(new Set(['step-5-preview', 'step-router-v1']))
const STEPFUN_API_RETIRED = Object.freeze(new Set(['step-router-v1']))

/**
 * 目录行。**上游字段优先**，策展表只补上游缺的部分。
 *
 * 上游 `/step_plan/v1/models` 与 `/v1/models` 逐条给
 * `max_input_tokens` / `max_output_tokens` / `enable_vision_input` /
 * `reasoning_effort_support_list`（2026-12-02 真拉核对）。旧实现只读本地
 * `STEPFUN_SPECS`，于是上游真值被静默忽略：`step-5-preview` 的上下文被写成
 * 1048576（上游 1024000）、输出 65536（上游 64000），`step-5` 完全不在表里
 * 于是 ctx/out 记 0、五档思考被砍成三档。
 *
 * `attachment` 上游没给时**不写该键**（而不是 `false`）：pi-ai 索引才能按原厂口径补图。
 */
const stepfunRow = (id, raw = {}) => {
  const known = STEPFUN_SPECS[id]
  const context = positiveInt(raw?.max_input_tokens)
  const output = positiveInt(raw?.max_output_tokens)
  const declared = Array.isArray(raw?.reasoning_effort_support_list)
    ? raw.reasoning_effort_support_list.filter(effort => typeof effort === 'string' && STEPFUN_EFFORTS_FULL.includes(effort))
    : []
  let efforts = declared.length ? declared
    : raw?.enable_reason === false ? []
    : [...(known?.efforts ?? [])]
  // 上游档位表只列思考强度、不含关闭档时，由策展表补回 `off`（DeepSeek 的 `none`）。
  if (efforts.length && known?.supportsOff === true && !efforts.includes('off')) efforts = ['off', ...efforts]
  const attachment = typeof raw?.enable_vision_input === 'boolean' ? raw.enable_vision_input
    : known ? known.attachment === true : undefined
  return {
    id,
    name: known?.name ?? readableModelName(id),
    context: context || (known?.context ?? 0),
    output: output || (known?.output ?? 0),
    ...(attachment === undefined ? {} : { attachment }),
    // ⚠️ `reasoning` 不能由 `efforts.length` 反推：上游 `enable_reason=true`
    // 但没有档位表（`step-gui`、`step-router-v1`）时模型确实会思考，只是不接受
    // 强度参数。按 `efforts.length` 判会把「会思考但无档位」误标成不思考。
    reasoning: efforts.length > 0 || raw?.enable_reason === true,
    efforts: [...efforts],
    defaultEffort: known?.defaultEffort,
  }
}

const STEPFUN_CONSOLE_URL = 'https://platform.stepfun.com/step-plan'
const STEPFUN_RATE_LIMIT_URL = 'https://platform.stepfun.com/api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit'
const STEPFUN_REFRESH_URL = 'https://platform.stepfun.com/passport/proto.api.passport.v1.PassportService/RefreshToken'

function stepfunTokenPair(session) {
  const raw = String(session ?? '').trim()
  const token = raw.match(/(?:^|;\s*)Oasis-Token=([^;]+)/i)?.[1] ?? (raw.includes('=') ? null : raw)
  if (!token) return null
  let decoded = token
  try { decoded = decodeURIComponent(token) } catch { /* 原样使用。 */ }
  const parts = decoded.split(/\.{2,}/)
  return parts.length >= 2 && parts[0] && parts[1] ? { access: parts[0], refresh: parts[1] } : null
}

function stepfunJwtExp(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(String(jwt ?? '').split('.')[1] ?? '', 'base64url'))
    return Number.isFinite(payload?.exp) ? payload.exp * 1000 : null
  } catch { return null }
}

function stepfunReplaceToken(session, pair) {
  const raw = String(session ?? '').trim()
  if (!/(?:^|;\s*)Oasis-Token=/i.test(raw)) return pair
  return raw.replace(/((?:^|;\s*)Oasis-Token=)[^;]*/i, (_match, prefix) => prefix + pair)
}

async function refreshStepfunConsoleSession(session, fetchJson, signal) {
  const pair = stepfunTokenPair(session)
  if (!pair) throw new Error('控制台会话缺少刷新令牌')
  const json = await fetchJson({
    url: STEPFUN_REFRESH_URL, method: 'POST',
    headers: stepfunConsoleHeaders(session), body: '{}',
  }, signal)
  const access = typeof json?.accessToken?.raw === 'string' ? json.accessToken.raw.trim() : ''
  const refresh = typeof json?.refreshToken?.raw === 'string' && json.refreshToken.raw.trim()
    ? json.refreshToken.raw.trim() : pair.refresh
  if (!access) throw new Error('控制台会话续期响应无效')
  return stepfunReplaceToken(session, `${access}...${refresh}`)
}

function stepfunConsoleHeaders(session) {
  const raw = String(session ?? '').trim()
  // 与官方控制台前端的 Connect 拦截器一致：每个 RPC 都带 appID（国内站 10300）与平台标识。
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    origin: 'https://platform.stepfun.com',
    referer: STEPFUN_CONSOLE_URL,
    'oasis-appid': '10300',
    'oasis-platform': 'web',
  }
  // 兼容两种粘贴格式：完整 Cookie 头（含 Oasis-Token=...）或裸 Oasis-Token 值。
  // 收割结果可能只有一条任意名字的 Cookie（`name=value`、无分号），也按 Cookie 处理；
  // 只有不含 `=` 的整串才是裸 Oasis-Token。
  if (/(?:^|;\s*)(?:Oasis-Token|Oasis-Webid|INGRESSCOOKIE)=/i.test(raw) || raw.includes(';') || /^[A-Za-z0-9_.-]+=(?!=*$)\S/.test(raw)) {
    headers.cookie = raw
    const oasisToken = raw.match(/(?:^|;\s*)Oasis-Token=([^;]+)/i)?.[1]
    const oasisWebid = raw.match(/(?:^|;\s*)Oasis-Webid=([^;]+)/i)?.[1]
    const decode = value => { try { return decodeURIComponent(value) } catch { return value } }
    if (oasisToken) headers['oasis-token'] = decode(oasisToken)
    if (oasisWebid) headers['oasis-webid'] = decode(oasisWebid)
  } else if (raw) {
    headers['oasis-token'] = raw
    headers.cookie = `Oasis-Token=${raw}`
  }
  return headers
}

/**
 * 解析 Step Plan 剩余比例窗口（上游 `*_left_rate` 为 0..1 剩余比例，与百炼相反）。
 * 上游约定：无该窗口时返回 `leftRate === 0` 且 `resetTime === 0`（除非有显式 buckets），
 * 不得将「无窗口」误显示为「0% 已耗尽」。
 */
function stepfunLeftWindow(id, rawLeft, rawReset, now, { allowZeroReset = false } = {}) {
  const left = amount(rawLeft)
  if (left === null) return null
  const resetNum = amount(rawReset)
  const hasReset = resetNum !== null && resetNum > 0
  if (left === 0 && !hasReset && !allowZeroReset) return null
  const clamped = Math.min(1, Math.max(0, left))
  const remaining = Math.round(clamped * 1000) / 10
  const used = Math.max(0, Math.round((1 - clamped) * 1000) / 10)
  const resetMs = hasReset ? (resetNum > 1e12 ? resetNum : resetNum * 1000) : null
  const resetInMs = resetMs !== null && resetMs > now ? Math.round(resetMs - now) : undefined
  return windowOf(id, used, 100, remaining, resetInMs)
}

function parseStepfunRateLimitResponse(json, now = Date.now()) {
  if (!object(json)) return { windows: [], gifts: [], balance: null }
  const credit = object(json.plan_credit_rate_limit) ? json.plan_credit_rate_limit : null
  const hasBuckets = Array.isArray(credit?.credit_buckets) && credit.credit_buckets.length > 0
  const windows = [
    stepfunLeftWindow('window-percent', json.five_hour_usage_left_rate, json.five_hour_usage_reset_time, now),
    stepfunLeftWindow('weekly-percent', json.weekly_usage_left_rate, json.weekly_usage_reset_time, now),
    credit ? stepfunLeftWindow('monthly-percent', credit.subscription_credit_left_rate, credit.subscription_credit_reset_time, now, { allowZeroReset: hasBuckets }) : null,
  ].filter(Boolean)
  const caps = stepfunPoolCaps(json, now)
  return { windows, gifts: [], balance: null, ...(caps.length ? { caps } : {}) }
}

/**
 * 控制台 `QueryStepPlanRateLimit` 的 `model_pool_rate_limits`（proto 字段 12，
 * 2026-12-24 从控制台前端生成代码核实）：模型专属额度池的真实 limit/used/remaining。
 * DeepSeek V4.1 Flash 的 10% 月度专属池就在这里（`pool_key: "deepseek"`）。
 * 每条池：`pool_key` / `models[]` / `limit` / `used` / `remaining` / `reset_time` /
 * `window` / `left_rate`（0..1 剩余比例，与本渠道其它 left_rate 同约定）。
 * int64 在 Connect-JSON 里是十进制字符串，`amount` 已兼容。
 * 只报上游真值：缺 remaining 时用 left_rate×limit 推剩余，再缺就不写该键。
 */
function stepfunPoolCaps(json, now = Date.now()) {
  const pools = Array.isArray(json?.model_pool_rate_limits) ? json.model_pool_rate_limits.filter(object) : []
  return pools.map(pool => {
    const poolKeyRaw = typeof pool.pool_key === 'string' ? pool.pool_key.trim().toLowerCase() : ''
    const poolKey = /^[a-z0-9-]{1,16}$/.test(poolKeyRaw) ? poolKeyRaw : ''
    const modelId = Array.isArray(pool.models) ? pool.models.find(validId) : undefined
    const limit = amount(pool.limit)
    if (!poolKey || !modelId || limit === null || limit <= 0) return null
    let used = clampedAmount(pool.used)
    let remaining = clampedAmount(pool.remaining)
    const leftRate = typeof pool.left_rate === 'number' && Number.isFinite(pool.left_rate) && pool.left_rate >= 0 && pool.left_rate <= 1 ? pool.left_rate : null
    if (remaining === null && leftRate !== null) remaining = Math.round(limit * leftRate)
    if (used !== null) used = Math.min(limit, used)
    if (remaining !== null) remaining = Math.min(limit, remaining)
    if (remaining === null && used !== null) remaining = Math.max(0, limit - used)
    if (used === null && remaining !== null) used = Math.max(0, limit - remaining)
    const resetNum = amount(pool.reset_time)
    const resetMs = resetNum !== null && resetNum > 0 ? (resetNum > 1e12 ? resetNum : resetNum * 1000) : null
    const resetInMs = resetMs !== null && resetMs > now ? Math.round(resetMs - now) : undefined
    const windowTag = typeof pool.window === 'string' && /^[a-z0-9-]{1,16}$/.test(pool.window.trim().toLowerCase()) ? pool.window.trim().toLowerCase() : 'monthly'
    const name = STEPFUN_SPECS[modelId]?.name ?? readableModelName(modelId)
    return {
      id: `${poolKey}-${windowTag}`.slice(0, 32),
      modelId,
      label: `${name} 专属额度`.slice(0, 40),
      limit,
      ...(used !== null ? { used } : {}),
      ...(remaining !== null ? { remaining } : {}),
      ...(resetInMs !== undefined ? { resetInMs } : {}),
    }
  }).filter(Boolean)
}

/**
 * Key 直读的 `/step_plan/v1/usage` 解析（官方《查询套餐用量》：只含总池，
 * 不含分模型明细）。DeepSeek 月度上限按官方《套餐与计费》= 月度套餐总额 × 10%，
 * 只报上限、不推算已用；控制台真池可用时由 `mergeStepfunConsoleQuota` 覆盖。
 */
function parseStepfunUsage(json, now = Date.now()) {
  if (!object(json)) return { windows: [], gifts: [], balance: null }
  const quota = object(json.quota) ? json.quota : null
  const plan = object(json.plan) ? json.plan : null
  const buckets = Array.isArray(quota?.credit_buckets) ? quota.credit_buckets.filter(object) : []
  // 上游给的是 `used_percent`（0..100）与 Credit 整数字符串。
  // ⚠️ 窗口 id 必须落在 `projectApiKeyQuota` 的白名单内，否则整条被丢弃。
  // 加油包可能有多批（各 30 天有效期，官方《套餐与计费》），逐批写成同一个 `pack-credits` id 会重复；
  // 先合并成一个桶：总额 / 剩余求和，到期取最早一批（`expires_at_ms`，加油包不会周期重置）。
  const packBuckets = buckets.filter(bucket => bucket.type !== 'subscription')
  const mergedPack = packBuckets.length > 1 ? (() => {
    const sum = key => packBuckets.reduce((acc, bucket) => { const value = amount(bucket[key]); return acc === null || value === null ? null : acc + value }, 0)
    const expiries = packBuckets.map(bucket => bucket.expires_at_ms).filter(ms => Number.isFinite(ms) && ms > now)
    return { type: 'pack', total: sum('total'), remaining: sum('remaining'), resets_at_ms: expiries.length ? Math.min(...expiries) : null }
  })() : null
  const normalized = mergedPack ? [...buckets.filter(bucket => bucket.type === 'subscription'), mergedPack] : buckets
  const windows = normalized.map(bucket => {
    const usedPercent = Number.isFinite(bucket.used_percent) ? Math.min(100, Math.max(0, bucket.used_percent)) : null
    const total = amount(bucket.total)
    const remaining = amount(bucket.remaining)
    const subscription = bucket.type === 'subscription'
    // 订阅桶看周期重置；加油包不重置，用它自己的到期时间。
    const resetSource = subscription ? bucket.resets_at_ms : (bucket.resets_at_ms ?? bucket.expires_at_ms)
    const resetMs = Number.isFinite(resetSource) && resetSource > 0 ? resetSource : null
    const resetInMs = resetMs ? Math.max(0, Math.round(resetMs - now)) : undefined
    const absolute = subscription ? 'monthly-credits' : 'pack-credits'
    // 真实 Credit 额度优先于百分比：上游同时给出 total / remaining 时，
    // 界面展示绝对余量（Step Plan 再归一为 M），百分比只作缺字段时的兜底。
    if (remaining !== null || total !== null) {
      const used = total !== null && remaining !== null ? Math.max(0, total - remaining) : null
      return windowOf(absolute, used, total, remaining, resetInMs)
    }
    if (usedPercent !== null) {
      return windowOf(subscription ? 'monthly-percent' : 'pack-percent', Math.round(usedPercent * 10) / 10, 100,
        Math.round((100 - usedPercent) * 10) / 10, resetInMs)
    }
    return null
  }).filter(Boolean)
  const monthlyTotal = buckets
    .filter(bucket => bucket.type === 'subscription')
    .reduce((sum, bucket) => { const total = amount(bucket.total); return total === null ? sum : sum + total }, 0)
  const caps = monthlyTotal > 0
    ? [{ id: 'deepseek-monthly', modelId: 'deepseek-v4.1-flash', label: 'DeepSeek 月度上限', limit: Math.floor(monthlyTotal * 0.1), sharePercent: 10 }]
    : []
  return {
    windows,
    gifts: [],
    balance: null,
    plan: typeof plan?.name === 'string' && plan.name.trim() ? plan.name.trim().slice(0, 120) : '',
    ...(caps.length ? { caps } : {}),
  }
}

/**
 * 控制台增强合并：Key 直读的绝对额度优先；控制台真池（model_pool_rate_limits）
 * 覆盖同模型的推算上限；控制台的 5 小时 / 周百分比窗口只补 Key 路径没有的缺口
 * （月度已有绝对额度时不再叠加 monthly-percent）。控制台失败不调用本函数。
 */
function mergeStepfunConsoleQuota(base, rateLimitJson, now = Date.now()) {
  const extra = parseStepfunRateLimitResponse(rateLimitJson, now)
  const poolCaps = extra.caps ?? []
  const poolModels = new Set(poolCaps.map(cap => cap.modelId))
  const caps = [...(base.caps ?? []).filter(cap => !poolModels.has(cap.modelId)), ...poolCaps]
  const baseWindows = base.windows ?? []
  const haveIds = new Set(baseWindows.map(row => row.id))
  const haveMonthly = baseWindows.some(row => row.id.startsWith('monthly-'))
  const extraWindows = (extra.windows ?? []).filter(row =>
    !haveIds.has(row.id) && !(row.id.startsWith('monthly-') && haveMonthly))
  return {
    ...base,
    windows: [...baseWindows, ...extraWindows],
    ...(caps.length ? { caps } : {}),
  }
}

const stepfun = {
  id: 'stepfun',
  title: channelSpec('stepfun').title,
  // 2026-12-24：过滤停服型号（step-5-preview / step-router-v1），换 revision 让旧缓存重拉。
  catalogRevision: 'params-20261224',
  endpoint: 'https://api.stepfun.com',
  chatPath: '/step_plan/v1/chat/completions',
  baseUrl: 'https://api.stepfun.com/step_plan/v1',
  credentialRef: 'UNIFIED_ROUTER_STEPFUN_API_KEY',
  // 控制台会话（可选增强）：套餐总额度用推理 Key 直读（keyQuota），但 DeepSeek
  // 专属池的真实已用/剩余只在控制台 RPC `QueryStepPlanRateLimit` 的
  // `model_pool_rate_limits` 里下发，且该 RPC 拒绝 API Key（2026-12-24 实测 403
  // "api key not permitted for this method"），必须用控制台会话（Oasis-Token）。
  consoleCredentialRef: 'UNIFIED_ROUTER_STEPFUN_CONSOLE',
  // 平台会话只在走平台自己的 SSO 后建立：platform 页未登录 → account.stepfun.com
  // `/authorize?source_app&redirect_uri=<platform>/auth/callback&state` → 平台回调写会话
  // （2026-12-24 控制台前端代码核实）。**不能直开账号中心 `/login`**：那只登录账号中心，
  // 平台域不会有会话，收割永远等不到（0.10.8 的回归）。
  // 桌面独立浏览器 CDP 收割；手机本机转接画面（consoleRelayLogin，跨子域 SSO 不接单源反代）；
  // 粘贴 Cookie / cURL / 裸 Oasis-Token 仍保留。
  consoleLogin: {
    url: STEPFUN_CONSOLE_URL,
    // 只收「浏览器访问平台时会带上的 Cookie」（`Network.getCookies` 按 URL 过滤，含父域）：
    // 账号中心自己的 token 对平台 RPC 是 `token is illegal`，不能混进候选。
    // 不做 Cookie 名白名单：平台会话可能落在 HttpOnly 的其他名字上，以 verify 为准。
    cookieUrls: ['https://platform.stepfun.com/'],
    cookieDomains: ['platform.stepfun.com', 'stepfun.com'],
    preferCookieHost: 'platform.stepfun.com',
    // 统计类 Cookie 每次访问都换值，会让复验永远不收口（表现为登录后不关闭）。
    ignoreCookies: /^(?:Hm_|_ga|_gid|_gat|_clck|_clsk|sensorsdata|sajssdk|tfstk|isg|cna|ssxmod|acw_)/i,
    // 会话有效判据与额度增强同一个真实只读接口：错误信封（带 `code`）不算成功。
    async verify(cookie, fetchJson, signal) {
      const json = await fetchJson({
        url: STEPFUN_RATE_LIMIT_URL, method: 'POST',
        headers: stepfunConsoleHeaders(cookie), body: '{}',
      }, signal)
      return object(json) && json.code === undefined
    },
  },
  // Oasis-Token 是「30 分钟 access JWT...约 30 天 refresh JWT」。身份按 refresh
  // 半段计算，access 自动轮换后仍属于同一会话，可继续沿用上次实测额度。
  consoleSessionIdentity(session) { return stepfunTokenPair(session)?.refresh ?? session },
  consoleSessionNeedsRefresh(session, now = Date.now()) {
    const pair = stepfunTokenPair(session)
    const exp = pair ? stepfunJwtExp(pair.access) : null
    return exp !== null && exp <= now + 120_000
  },
  refreshConsoleSession: refreshStepfunConsoleSession,
  // 语音（合成 / 识别）的规格挂载，与 tools 同一先例。Step Plan 未找到视频权益证据，
  // 不声明视频；媒体模型不进聊天目录（stepfunIsChat 按 model_type / supported_protocols 过滤）。
  media: { module: './media-providers/stepfun.js', ...STEPFUN_MEDIA },
  catalog: {
    fallbackOnEmpty: true,
    request(key) {
      return {
        url: 'https://api.stepfun.com/step_plan/v1/models',
        headers: { authorization: 'Bearer ' + key },
      }
    },
    parse(json) {
      if (!object(json) || !Array.isArray(json.data)) return []
      const rows = []
      const seen = new Set()
      for (const entry of json.data) {
        if (!object(entry) || !validId(entry.id) || seen.has(entry.id)) continue
        if (STEPFUN_PLAN_RETIRED.has(entry.id) || !stepfunIsChat(entry.id, entry)) continue
        seen.add(entry.id)
        rows.push(stepfunRow(entry.id, entry))
      }
      return rows
    },
    next() { return undefined },
    restore: row => (row && !STEPFUN_PLAN_RETIRED.has(row.id) ? row : null),
  },
  // ⚠️ 必须显式只传 id：`.map(stepfunRow)` 会把 index 当第二参（上游行），
  // 兜底表因此读到 `undefined` 字段。
  fallback: Object.keys(STEPFUN_SPECS).filter(id => !STEPFUN_PLAN_RETIRED.has(id)).map(id => stepfunRow(id)),
  effortBody(effort, row) {
    if (!Array.isArray(row?.efforts) || !row.efforts.includes(effort)) return undefined
    // DeepSeek V4.1 Flash 的关闭思考在官方方言里是 `none`（DSH 规范名 `off`）。
    return { reasoning_effort: effort === 'off' ? 'none' : effort }
  },
  // 套餐额度用**推理 API Key 本身**查（官方《查询套餐用量》：
  // `GET https://api.stepfun.com/step_plan/v1/usage`，Bearer 鉴权）。
  // 这条路径不需要控制台 Cookie；有控制台会话时再补读 DeepSeek 专属池（可选增强，
  // 控制台失败不影响 Key 主路径）。
  balance: null,
  keyQuota: {
    credential: 'apiKey',
    consoleUrl: STEPFUN_CONSOLE_URL,
    baseUrl: 'https://api.stepfun.com',
    paths: ['/step_plan/v1/usage'],
    headers: key => ({ authorization: 'Bearer ' + key, accept: 'application/json' }),
    pick: json => json,
    read([json]) { return parseStepfunUsage(json) },
    async fetch(key, fetchJson, signal, extra = {}) {
      const usageJson = await fetchJson({
        url: 'https://api.stepfun.com/step_plan/v1/usage',
        headers: { authorization: 'Bearer ' + key, accept: 'application/json' },
      }, signal)
      const base = parseStepfunUsage(usageJson)
      let session = typeof extra?.consoleSession === 'string' ? extra.consoleSession.trim() : ''
      let renewedSession = null
      if (!session) return { ...base, consoleFallback: true }
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const rateLimitJson = await fetchJson({
            url: STEPFUN_RATE_LIMIT_URL, method: 'POST',
            headers: stepfunConsoleHeaders(session), body: '{}',
          }, signal)
          if (rateLimitJson?.code !== undefined || rateLimitJson?.errorCode !== undefined) {
            throw Object.assign(new Error('console quota unavailable'), { status: 502 })
          }
          const merged = mergeStepfunConsoleQuota(base, rateLimitJson)
          // 会话可读但专属池没读到真值：让快照层保留同身份的上一次实测值，
          // 而不是把「读取失败」误当成「只有推算上限」。
          return { ...merged, consoleFallback: !(merged.caps ?? []).some(cap => cap.remaining != null || cap.used != null),
            ...(renewedSession ? { consoleSession: renewedSession } : {}) }
        } catch (error) {
          signal?.throwIfAborted()
          if (attempt === 0 && [401, 403].includes(error?.status) && !extra?.consoleRefreshAttempted) {
            try {
              session = await refreshStepfunConsoleSession(session, fetchJson, signal)
              renewedSession = session
              continue
            } catch { /* refresh 也失败时保留 Key 主路径。 */ }
          }
          if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 250))
        }
      }
      // 两次都失败仍保留 Key 主路径；快照层只沿用同身份的上一次实测专属池。
      return { ...base, consoleFallback: true, ...(renewedSession ? { consoleSession: renewedSession } : {}) }
    },
    expiredCodes: [401, 403],
  },
  rateLimit: {
    scanOnOk: false,
    codes: { rate_limit_exceeded: 'rpm' },
    // 官方错误码：项目 / 成员月度 Credit 上限是 429 但不是可重试限流。
    exhaustedCodes: ['insufficient_quota', 'quota_exceeded', 'project_credit_limit_exceeded', 'member_project_credit_limit_exceeded', 'insufficient_credit'],
  },
}

// 普通 API 与套餐单独取密钥、保存目录、注册适配器；无跨入口回退。
//
// 三个按量渠道的目录端点普遍只回 id（千帆回 `type`/`status`/`endpoints`，百炼回
// `model_info`，StepFun 只回 id），缺上下文/输出是常态而非异常。因此解析结果一律
// 过 `withPiAiModelSpec()`：用宿主 pi-ai 内置目录（原厂口径）补齐上游缺的字段，
// 上游给了值的字段不覆盖。补齐不了就记 0，不编造。
const meteredCatalog = (url, parse) => ({
  request: apiKey => ({ url, headers: { authorization: 'Bearer ' + apiKey } }),
  parse,
})
// ⚠️ 必须是 **function declaration**（提升）：`stepfunRow()` 在模块初始化阶段
// 就被 `fallback: … .map(…)` 调用，而这里原先的 `const` 箭头函数在 TDZ 里，
// 直接 import 本模块会 `ReferenceError: Cannot access 'positiveInt' before
// initialization`，导致**全部 API Key 渠道**都加载失败。
function positiveInt(value) {
  if (Number.isSafeInteger(value)) return value > 0 ? value : 0
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
  }
  return 0
}
const openAiModels = json => {
  if (!Array.isArray(json?.data)) throw new Error('目录格式无效')
  return json.data
}
const supportedId = row => object(row) && validId(row.id)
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
const stepfunApi = {
  id: 'stepfun-api', title: 'StepFun API · 按量', endpoint: 'https://api.stepfun.com',
  catalogRevision: 'params-20261224',
  baseUrl: 'https://api.stepfun.com/v1', chatPath: '/v1/chat/completions', credentialRef: 'UNIFIED_ROUTER_STEPFUN_STANDARD_API_KEY',
  catalog: {
    ...meteredCatalog('https://api.stepfun.com/v1/models', json => openAiModels(json)
      .filter(row => supportedId(row) && !STEPFUN_API_RETIRED.has(row.id)
        && stepfunIsChat(row.id, row))
      .map(row => {
        // 与 Step Plan 共用 `stepfunRow(id, raw)`：上游字段优先，策展表只补缺字段，
        // 并保留策展的关闭档（DeepSeek `off`）与官方默认档（DeepSeek 默认 high）。
        // 旧实现另写一份：默认档按「有 medium 就 medium」猜，DeepSeek 的 high 默认丢失；
        // 上游档位表只列 low/high/max 时 off 也被丢掉。
        const model = withPiAiModelSpec(stepfunRow(row.id, row))
        return { ...model, compat: { supportsReasoningEffort: false } }
      })),
    restore: row => (row && !STEPFUN_API_RETIRED.has(row.id) ? row : null),
  },
  fallback: [],
  // 与 Step Plan 同一方言：DeepSeek 关闭思考是 `reasoning_effort:'none'`（官方《推理模型》），
  // 旧实现直接发 `off`。
  effortBody(effort, row) {
    if (!Array.isArray(row?.efforts) || !row.efforts.includes(effort)) return undefined
    return { reasoning_effort: effort === 'off' ? 'none' : effort }
  },
  // 官方错误码（https://platform.stepfun.com/docs/zh/api-reference/error-codes）：
  // 429 project_credit_limit_exceeded / member_project_credit_limit_exceeded 是项目 / 成员
  // 月度 Credit 上限，不是可重试的限流。
  rateLimit: {
    scanOnOk: false,
    codes: { rate_limit_exceeded: 'rpm' },
    exhaustedCodes: ['project_credit_limit_exceeded', 'member_project_credit_limit_exceeded', 'insufficient_credit'],
  },
  // 官方「账户信息」接口（Bearer Key 直读，无需控制台）：
  // `GET /v1/accounts` → `{balance, total_cash_balance, total_voucher_balance, type}`。
  // `balance` 是当前可用余额（已抵扣口径，含赠送）；total_* 是累计充值/赠送。
  // 证据：https://platform.stepfun.com/docs/zh/api-reference/accounts/get
  //
  // ⚠️ 真实响应**可能只带 `balance`**（两个 total_* 缺席或为 0）。这时「已用」无从推算：
  // 旧实现把缺席的累计额当 0，于是「仅含余额」的账户被显示成「已用 0 元」——那是编造。
  // 现在的规则：可用余额始终如实投影（`available`，真实 0 也是读数）；只有累计额**齐全、
  // 为正且不小于可用余额**时才推算 `used` / `limit`，否则两者都是「未知」（null），不填 0。
  balance: {
    requests(key) {
      return [{ url: 'https://api.stepfun.com/v1/accounts', headers: { authorization: 'Bearer ' + key } }]
    },
    parse(jsons) {
      const account = Array.isArray(jsons) ? jsons[0] : null
      const available = amount(account?.balance)
      if (available === null) return null
      const cash = amount(account?.total_cash_balance)
      const voucher = amount(account?.total_voucher_balance)
      const total = cash === null || voucher === null ? null : cash + voucher
      // 累计额缺失、为 0 或小于可用余额（口径对不上）时，用量与总额都是未知。
      const consistent = total !== null && total > 0 && total >= available
      return {
        available,
        used: consistent ? Math.round((total - available) * 100) / 100 : null,
        limit: consistent ? total : null,
        unlimited: false,
        unit: 'CNY',
      }
    },
  },
}

// 官方《深度思考》支持清单（https://cloud.baidu.com/doc/qianfan-docs/s/Wm95lyynv，
// 正文更新 2026-11-24）逐条登记。**只登记文档明确给出档位、或明确「仅支持开启」的模型**，
// 表外模型保持无档位（不猜）。
const QIANFAN_API_EFFORTS = Object.freeze({
  // Flash 官方「支持开启或关闭，默认开启」+ 三档强度，所以含 off。
  'ernie-5.5-flash-preview': ['off', 'low', 'medium', 'high'],
  'ernie-light-dt-1.0': ['off', 'low', 'high', 'max'],
  'deepseek-v4-pro': ['high', 'max'],
  'deepseek-v4-pro-0813': ['high', 'max'],
  'deepseek-v4.1-flash': ['high', 'max'],
  'deepseek-v4.1-flash-1017': ['high', 'max'],
  'deepseek-v4-flash-0731': ['high', 'max'],
  // 官方《深度思考》thinking 支持清单含 GLM-5.2 / 5.1（开启 / 关闭），强度未给分档。
  'glm-5.2': ['off', 'high'],
  'glm-5.1': ['off', 'high'],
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

const qianfanApi = {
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

/**
 * 解析百炼按量付费的凭据，支持官方三种接入域名里的两种：
 *
 * - **DashScope 共享域名**（`dashscope.aliyuncs.com`）：接受**任意工作空间**的 API Key，
 *   即最常见的裸 `sk-…` 形态。官方 Base URL 文档明确这是「按量付费」的合法入口
 *   （<https://help.aliyun.com/zh/model-studio/base-url>）。
 * - **业务空间专属域名**（`<workspace-id>.cn-beijing.maas.aliyuncs.com`）：需要
 *   `工作空间 ID:API Key` 形态（`llm-…:sk-…` 或 `ws-…:sk-…`），吞吐更高、带空间级隔离。
 *
 * ⚠️ 真实事故：旧实现**只**接受工作空间形态，于是正常的按量 `sk-…` Key 被本地校验
 * 直接挡掉，界面报「操作失败。」（校验提示又被通用 catch 吞了），用户反复重填也存不上。
 * 第三种「试用域名」（`trial.<region>.maas.aliyuncs.com`）不单独建模 —— 它由上游按
 * 账号类型路由，用 DashScope 域名即可覆盖。
 */
const BAILIAN_DASHSCOPE_ENDPOINT = 'https://dashscope.aliyuncs.com'
const BAILIAN_WORKSPACE_REF = /^((?:llm|ws)-[a-z0-9]{1,48}):(sk-[!-~]{1,4000})$/i
const BAILIAN_BARE_KEY = /^sk-[!-~]{1,4000}$/i

export function bailianWorkspaceConnection(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) throw new Error('请输入百炼 API Key（形如 sk-…），或「工作空间 ID:API Key」')
  const scoped = BAILIAN_WORKSPACE_REF.exec(text)
  if (scoped) {
    if (scoped[2].includes(':')) throw new Error('请输入百炼 API Key（形如 sk-…），或「工作空间 ID:API Key」')
    return { endpoint: 'https://' + scoped[1].toLowerCase() + '.cn-beijing.maas.aliyuncs.com', apiKey: scoped[2] }
  }
  // 裸 Key → DashScope 共享域名（官方「按量付费」入口，接受任意工作空间的 Key）。
  if (BAILIAN_BARE_KEY.test(text) && !text.includes(':')) {
    return { endpoint: BAILIAN_DASHSCOPE_ENDPOINT, apiKey: text }
  }
  throw new Error('请输入百炼 API Key（形如 sk-…），或「工作空间 ID:API Key」')
}

// 百炼的决策专用模型：官方明确只做结构化决策、不生成文本（`capabilities` 标 TG
// 但产品语义不是通用对话），放进对话选择器会让模型选到不能聊的条目。
const BAILIAN_API_NON_CHAT_IDS = Object.freeze(new Set(['decision-model', 'decision-model-preview']))

const bailianApi = {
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
const bailu = {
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

// 天翼 AI 开放平台（`api-maas`）：OpenAI 兼容，另有 anthropic / responses 两种协议。
//
// 2026-12-12 用真实 Key 实测：
// - `GET /v1/models` 逐模型给 `protocols`（`openai` / `anthropic` / `responses` /
//   `video_synthesis`），只发布能走 OpenAI 协议的对话模型；`Xing-Video2.1` 是视频合成。
// - 思考方言就是 OpenAI 的 `reasoning_effort`：传 `none` 关思考（`reasoning_content`
//   消失），`low`/`medium`/`high` 生效。实测只有 `xing4.1-preview`（38/164/118 tokens）
//   与 `xing4.0-29b-intent`（110/104/113）产出 `reasoning_tokens`；
//   `xing4.0-29b-a4b` 与 `xing-vl2.0` 在本协议下四档都不产出，故不给档位。
// - 目录不给上下文与输出上限，且这些 `xing*` 型号不在 pi-ai 内置目录里，记 0 不编造。
const teleaiEfforts = Object.freeze(['off', 'low', 'medium', 'high'])
const teleaiReasoningIds = new Set(['xing4.1-preview', 'xing4.0-29b-intent'])
// 视觉理解：实测 `xing-vl2.0` 走同一 chat 端点接受 `image_url` 内容块。
// 上游目录不给模态字段，这里按实测证据标注（同类做法见 Raccoon 的图片能力覆盖表）。
const teleaiVisionIds = new Set(['xing-vl2.0'])
const teleaiIsChat = raw => {
  const protocols = Array.isArray(raw?.protocols) ? raw.protocols : []
  if (protocols.length > 0 && !protocols.includes('openai')) return false
  // 平台控制台按「文本 / 语音 / 多模态生成 / 多模态理解」四组管理服务。
  // 此处只筛聊天目录。视频、图片生成与 OCR 需要各自的任务接口；Xing-Video2.1
  // 的 Bearer 异步接口见 docs/APIKEY-CHANNELS.md，不能当作聊天模型发请求。
  // 视觉理解（`Xing-VL2.0`）是同一 chat 端点，作为视觉模型发布。
  // 用关键词排除而不是写死 id —— 上游新增文本模型时会自动进来。
  return !/(^|[^a-z])(ocr|video|image)/.test(String(raw?.id ?? '').toLowerCase())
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
  { id: 'Xing4.0-29B-A4B', name: 'Xing4.0-29B-A4B', context: 256000, output: 64000, efforts: [], reasoning: false },
  { id: 'TeleChat3-438B-A24B', name: 'TeleChat3-438B-A24B', context: 256000, output: 64000, efforts: [], reasoning: false },
  { id: 'Xing4.1-Preview', name: 'Xing4.1-Preview', context: 1024000, output: 128000, efforts: [...teleaiEfforts], reasoning: true, defaultEffort: 'medium' },
  { id: 'Xing4.0-29B-Intent', name: 'Xing4.0-29B-Intent', context: 256000, output: 64000, efforts: [...teleaiEfforts], reasoning: true, defaultEffort: 'medium' },
  { id: 'Xing-VL2.0', name: 'Xing-VL2.0', context: 0, output: TELEAI_VL_OUTPUT_CAP, attachment: true, efforts: [], reasoning: false },
]
const teleaiCuratedById = new Map(teleaiCurated.map(row => [row.id.toLowerCase(), row]))
// 模型级输出硬上限（出站夹取，防止旧设置或默认预算越界被拒）。
const TELEAI_OUTPUT_HARD_CAPS = Object.freeze({ 'xing-vl2.0': TELEAI_VL_OUTPUT_CAP })
const teleai = {
  id: 'teleai',
  providerId: channelSpec('teleai').providerId,
  title: channelSpec('teleai').title,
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
        const reasoning = teleaiReasoningIds.has(id)
        const vision = teleaiVisionIds.has(id)
        // 上游缺上下文/输出时按官方值补齐（不覆盖上游给的值）。
        const curated = teleaiCuratedById.get(id.toLowerCase())
        out.push(withPiAiModelSpec({
          id,
          name: curated?.name ?? readableModelName(id),
          context: positiveInt(raw.context_length) || curated?.context || 0,
          output: Math.min(positiveInt(raw.max_tokens) || curated?.output || 0, TELEAI_OUTPUT_HARD_CAPS[id.toLowerCase()] ?? Infinity),
          ...(vision ? { attachment: true } : {}),
          efforts: reasoning ? [...teleaiEfforts] : [],
          reasoning,
          defaultEffort: reasoning ? 'medium' : undefined,
        }))
      }
      return out
    },
    restore: row => (row && teleaiIsChat(row) ? row : null),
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
  // off → none（实测 none 关思考）；其余规范名原样发。
  effortBody(effort, row) {
    if (!Array.isArray(row?.efforts) || !row.efforts.includes(effort)) return undefined
    return { reasoning_effort: effort === 'off' ? 'none' : effort }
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
// 官方「Credits 消耗参考倍率」（以 qwen3.7-plus 短上下文为 1x；Token Plan for Agent §4.1，
// 2026-12-24 抓取）。峰谷或长短上下文两档写成区间，不挑一档冒充当前价。表外模型不挂。
const ANTMAAS_REFERENCE_RATES = Object.freeze({
  'qwen3.8-flash': 0.4,
  'deepseek-v4-flash-0731': [0.6, 1.2],
  'qwen3.6-flash': [0.8, 3.4],
  'qwen3.7-plus': [1, 3],
  'minimax-m3': [1, 2.1],
  'deepseek-v4-pro-0813': [2, 4],
  'kimi-k2.6': 3,
  'kimi-k2.7-code': 3,
  'glm-5.3': 4,
  'qwen3.8-max': 5,
  'kimi-k3': 12,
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
const antmaasIsChat = id => {
  const lower = String(id ?? '').toLowerCase()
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

const antmaas = {
  id: 'antmaas',
  title: channelSpec('antmaas').title,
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
        if (seen.has(id) || !antmaasIsChat(id)) continue
        seen.add(id)
        const displayName = typeof raw.display_name === 'string' && raw.display_name.trim()
          ? raw.display_name.trim().slice(0, 120) : ''
        const extra = supplement?.get(id)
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

export const APIKEY_PROVIDERS = Object.freeze({
  agnes, unisound, qianfan, bailian, stepfun, 'stepfun-api': stepfunApi, 'qianfan-api': qianfanApi, 'bailian-api': bailianApi, bailu, teleai,
  antmaas,
})
export const APIKEY_PROVIDER_IDS = Object.freeze(Object.keys(APIKEY_PROVIDERS))

export function apikeyProvider(id) {
  return Object.hasOwn(APIKEY_PROVIDERS, id) ? APIKEY_PROVIDERS[id] : undefined
}
