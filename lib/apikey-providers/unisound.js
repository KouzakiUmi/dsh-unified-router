import {
  apiQuotaAmount as amount, apiQuotaClampedAmount as clampedAmount,
  apiQuotaGift as giftOf, apiQuotaWindow as windowOf,
} from '../apikey-quota-projection.js'
import { channelSpec } from '../channel-specs.js'
import { object, validId, datedBaseId } from './shared.js'

/* ---------------------------- 云知声 MaaS ---------------------------- */

// 思考档位按官方 OpenAI 兼容文档的 reasoning_effort 表（https://maas.unisound.com/docs/api/text/openai-compatible，
// 2026-12-24 抓取、2027-01-02 复核）逐模型发布：只发布「支持的档位」，映射档（如 u2-med 的 xhigh→high）不另列；
// `off`（出站 none；hy4 系出站 no_think）只给文档写明可关闭思考、或 2026-12-24 实测 reasoning_tokens 归零的模型。
// 始终思考的模型（kimi-k3、glm-5.3/5.4 等）不发布 off。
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
  // 2027-01-02 复核官方模型广场（https://maas.unisound.com/model-hub）模型页能力声明：
  // 模型页「图像」能力标签 / 描述「支持图片理解、图像与视频输入、原生多模态视觉理解」。
  'qwen4-max', 'qwen3.8-omni-flash',
  'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed',
  'glm-5.4',
  'hy4', 'hy4-flash',
  'minimax-m4', 'minimax-m3.1-flash',
  'mimo-v2.6-pro-ultraspeed',
])
/**
 * ⚠️ 以下模型**不**在图片集合里，pi-ai 全部 provider 都判纯文本，别凭"看起来是多模态"
 * 加回来：`glm-5.2` / `glm-5.3` / `glm-5.1` / `glm-5`、`deepseek-v4-pro` /
 * `deepseek-v4-flash-0731`、`qwen3.7-max`、`minimax-m2.5`、`hy3` / `hy4-preview`。
 * WorkBuddy 对 `glm-5.2` / `glm-5.3` / `deepseek-v4-pro` 声明 `supports_images: true`，
 * 那是它自己渠道的口径；云知声转售按原厂能力（pi-ai 的 zai / deepseek 等官方路由）判定。
 * 2027-01-02 官方模型广场复核：`glm-5.4` / `hy4` / `hy4-flash` / `minimax-m4` /
 * `minimax-m3.1-flash` / `qwen4-max` / `qwen3.8-omni-flash` / `kimi-k3.1-pro` 系 /
 * `mimo-v2.6-pro-ultraspeed` 在模型页明确声明图像输入，已按上面证据加入支持集合。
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
  // 未决冲突（2027-01-02 抓取同一页）：reasoning_effort 表把 u2-radimed 与 u2-med 并列为
  // none/low/medium/high，但同页 thinking 参数说明写「u2-radimed 默认关闭思考，不支持开启」。
  // 两处矛盾且无实测证据，维持不发布档位（不猜）。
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
  // 官方 reasoning_effort 表（2027-01-02 抓取）：hy4-flash / hy4 支持 high、默认 high，
  // 关闭值是私有字面量 `no_think`（见 effortBody）；thinking.type=disabled 亦可关闭。
  hy4: { efforts: ['off', 'high'], defaultEffort: 'high' },
  'hy4-flash': { efforts: ['off', 'high'], defaultEffort: 'high' },
  // mimo-v2.6-pro / flash：none 关闭，其余档位行为一致（现阶段不区分强度）→ 只给开 / 关。
  'mimo-v2.6-pro': { efforts: ['off', 'high'], defaultEffort: 'high' },
  'mimo-v2.6-flash': { efforts: ['off', 'high'], defaultEffort: 'high' },
  // doubao 的 none 映射 minimal、minimal 才关思考（私有语义），关闭档暂不发布。
  'doubao-seed-2.1-pro': { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  'doubao-seed-2.1-turbo': { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
}

// 上游把关闭思考的私有字面量写在 reasoning_effort 上的模型（与 off→none 的通用映射不同）。
const UNISOUND_NO_THINK_MODELS = new Set(['hy4', 'hy4-flash'])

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

export const unisound = {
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
    if (effort === 'off') {
      return { reasoning_effort: UNISOUND_NO_THINK_MODELS.has(String(row.id).toLowerCase()) ? 'no_think' : 'none' }
    }
    return { reasoning_effort: effort }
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
