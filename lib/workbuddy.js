// Independent WorkBuddy（腾讯 CodeBuddy 中国版）controller for Unified Router.
// 协议与网络原语在 vendor/workbuddy/index.mjs（上游
// @magpie-community/opencode-workbuddy-auth 0.2.35，并回移 0.2.54 的续期写回
// 重试/待补写与浏览器登录 poll 超时修复，MIT）中维护；本模块负责
// 插件生命周期、DSH 凭据服务封装，以及对外的、不含秘密的快照契约。
//
// 驱动方式：WorkBuddyAuthPlugin 已是绑定中国站（SITES.workbuddy，
// copilot.tencent.com）的插件工厂，await 后得到 OpenCode 1.x 插件对象，本模块调用
// 其公开 hooks——auth.methods[].authorize()（浏览器登录）、auth.usage(getAuth)
// （额度）、auth.checkin(getAuth)（每日签到）、provider.models(provider,{auth})
// （模型目录）。_internal 另提供目录兜底与下线错误解析；不复制插件内部逻辑。
//
// 多账号：WorkBuddy 与 channel-pack 的账号池无关，自己维护一份账号索引——
//   UNIFIED_ROUTER_WORKBUDDY_ACCOUNTS          JSON 数组 [{id, credentialRef, name, uid, createdAt}]
//   UNIFIED_ROUTER_WORKBUDDY_ACCOUNT_<6HEX大写> 该账号的 auth JSON（sanitizeAuth 后的形状）
// 上游 hooks 都接受 getAuth 形参，故按账号闭包绑定 getAuth 即可隔离读取；续期回写
// 走 client.auth.set，而 client 是插件工厂期绑定的——所以**每个账号一个插件实例**，
// 每个实例的 client.auth.set 只知道自己那个账号的凭据引用，绝不会把 A 的续期结果
// 写到 B 名下（见 clientFor）。插件实例本身不持有账号状态（缓存按 uid 分键）。
//
// 旧单账号（UNIFIED_ROUTER_WORKBUDDY_AUTH）在索引缺失/为空时采纳为第一个账号，
// 采纳成功后清除旧引用——项目约定旧名只许「清除」，不复活。
//
// 安全性：凭据原文、上游响应正文与错误消息绝不进入快照或返回值。错误一律收编为
// SAFE_ERROR_CODES 里的固定码；窗口/模型/签到结果走白名单字段投影。
// 账号展示名（auth.accountId）与 uid 属账号标识，按契约出现在快照的 name/uid 字段。
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { writeJsonAtomicSync } from './host-io.js'
import { WorkBuddyAuthPlugin, _internal } from '../vendor/workbuddy/index.mjs'
import { createWorkBuddyModelSettings, WORKBUDDY_MODEL_WRITES } from './workbuddy-models.js'
import { readableModelName } from './model-catalog.js'
import { readCatalogCache, saveCatalogCache } from './catalog-cache.js'
import { PLAN_EFFORTS } from './sensenova-params.js'
import { parseLoginUrl } from './login-url.js'
import { balanceForModel, buddyCreditReading } from './workbuddy-balance.js'
import { parseWorkBuddySearch, WORKBUDDY_SEARCH_MAX_RESULTS, WORKBUDDY_SEARCH_PATH, WORKBUDDY_SEARCH_TIMEOUT_MS } from './web-providers/workbuddy.js'
import { isWebError, readWebJson, throwIfWebAborted, webError } from './web-provider-utils.js'

import { WORKBUDDY_METHODS, WORKBUDDY_PROVIDER_ID } from './rpc.js'
export { WORKBUDDY_METHODS, WORKBUDDY_PROVIDER_ID }

// 存储布局（迁移脚本需要对齐这三个名字）。
export const WORKBUDDY_ACCOUNTS_REF = 'UNIFIED_ROUTER_WORKBUDDY_ACCOUNTS'
export const WORKBUDDY_ACCOUNT_REF_PREFIX = 'UNIFIED_ROUTER_WORKBUDDY_ACCOUNT_'
// 改名前的单账号引用：采纳后只清除，不再写入。
export const WORKBUDDY_LEGACY_AUTH_REF = 'UNIFIED_ROUTER_WORKBUDDY_AUTH'
// 旧账号已采纳的持久墓碑：即使旧引用清除失败，也不会在账号删空后再次采纳复活。
export const WORKBUDDY_LEGACY_ADOPTED_REF = 'UNIFIED_ROUTER_WORKBUDDY_LEGACY_ADOPTED'

// 账号上限：索引里最多 8 条，登录时超过即拒绝。
export const WORKBUDDY_MAX_ACCOUNTS = 8

// 客户端身份（版本头）跟随官方当前正式归档。vendor/workbuddy 内保留的
// 5.9.3 / @genie/agent-cli 2.165.0 是 2026-10-28 的协议取样；这里的值来自
// 2027-01-02 核对的官方 Windows 正式归档 5.13.2（构建 46730741，2026-12-18）
// 与安装包 resources/app.asar.unpacked/cli/package.json 的
// @genie/agent-cli 2.185.0。两处独立取值：app 用于 X-IDE-Version 与
// WorkBuddy/<app> UA，cli 用于 UA 尾部 CLI/<cli>。
export const WORKBUDDY_DESKTOP_VERSION = '5.13.2'
export const WORKBUDDY_CLI_VERSION = '2.185.0'
if (_internal?.SITES?.[WORKBUDDY_PROVIDER_ID]) {
  _internal.SITES[WORKBUDDY_PROVIDER_ID].app = WORKBUDDY_DESKTOP_VERSION
  _internal.SITES[WORKBUDDY_PROVIDER_ID].cli = WORKBUDDY_CLI_VERSION
}

// 媒体目录（GET /v3/config）的独立缓存 TTL：与社区实测工具同值（5 分钟）。该读取只读、不花积分，
// 但冷缓存时确实多一次请求；按账号缓存（权益与参数清单逐账号），与聊天目录互不影响。
export const WORKBUDDY_MEDIA_CATALOG_TTL_MS = 5 * 60_000
const MEDIA_CATALOG_PATH = '/v3/config'
const MEDIA_CATALOG_MAX_BYTES = 8 * 1024 * 1024
const MEDIA_CATALOG_TIMEOUT_MS = 15_000

const ACCOUNT_ID_PATTERN = /^workbuddy-[0-9a-f]{8}$/
const ACCOUNT_REF_PATTERN = new RegExp(`^${WORKBUDDY_ACCOUNT_REF_PREFIX}[0-9A-F]{6}$`)

// 快照/签到/读凭据的固定文案：账号不存在（含刚被删除、并发变化）。
const ACCOUNT_CHANGED = '账号已变化，请刷新后重试'
class WorkBuddyRequestStopped extends Error {}
// 账号级停止（账号已变化 / 已停用）：只影响这一个候选，推理换号时应跳过它而不是
// 让整个请求失败 —— 凭据缺失或刚被停用的账号不能挡住其它可用账号。
class WorkBuddyAccountUnavailable extends WorkBuddyRequestStopped {}
class WorkBuddyCatalogSuperseded extends Error {}
class CredentialReadUnavailable extends Error {
  constructor() { super('账号凭据暂不可读') }
}
// 媒体发送器的「未出站」拒绝：账号已变化 / 已停用 / 凭据不可读 / 出站前续期失败，请求根本没有发出。
// notSent 让媒体执行器把它与「已出站、结果不明」区分开——后者绝不重发，前者改好后可以重试。
class WorkBuddyMediaNotSent extends WorkBuddyRequestStopped {
  constructor(message, code) {
    super(message)
    this.notSent = true
    this.code = code
  }
}

// 签到 outcome 白名单：上游可能附带 message（上游原文），按设计不透出，只留 outcome。
const CHECKIN_OUTCOMES = new Set(['claimed', 'done', 'inactive', 'ineligible', 'failed', 'pending'])

// 凭据字段白名单：只存登录成功对象给出的这几类标量字段；type 固定为 oauth。
// 不白名单的字段一律丢弃，避免凭据文件里长出未知结构。
const AUTH_STRING_FIELDS = new Set(['access', 'refresh', 'accountId', 'uid', 'domain', 'tokenType', 'enterpriseId', 'plan', 'machineId'])
const AUTH_NUMBER_FIELDS = new Set(['expires', 'refreshExpiresAt'])
const MAX_AUTH_FIELD = 8192

const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null
const text = (value, max = 160) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : ''
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
const isoText = (value, max = 64) => typeof value === 'string' ? value.slice(0, max) : ''

function serviceOf(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined) return value
    }
  } catch {}
  try { return ctx?.[name] } catch { return undefined }
}

function assertProvider(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.provider !== WORKBUDDY_PROVIDER_ID) {
    throw new Error('不支持此渠道')
  }
}

// 登录地址与 RPC / 客户端共用纯函数校验；失败时整个登录作废，不把可疑地址交出去。
function assertLoginUrl(value) {
  return parseLoginUrl(value)
}

// sanitizeAuth 把任意输入收敛为可存储/可回喂给插件的 auth 对象：
// 必须有非空 access（或 source 非空——本模块不接 desktop/key，故只认 access），
// 字符串字段限长，数字字段须有限。解析失败的凭据按「损坏」处理而不是误当未登录。
function sanitizeAuth(value) {
  const row = object(value)
  const auth = { type: 'oauth' }
  for (const key of AUTH_STRING_FIELDS) {
    if (typeof row[key] === 'string' && row[key]) auth[key] = row[key].slice(0, MAX_AUTH_FIELD)
  }
  for (const key of AUTH_NUMBER_FIELDS) {
    if (typeof row[key] === 'number' && Number.isFinite(row[key])) auth[key] = row[key]
  }
  if (typeof auth.access !== 'string' || !auth.access) return null
  return auth
}

// sanitizeEntry 收敛索引条目：id/credentialRef 必须符合命名规则，否则整条丢弃
// （索引被手工改坏时按「少一个账号」处理，不让脏结构流进快照）。
function sanitizeEntry(value) {
  const row = object(value)
  const id = typeof row.id === 'string' && ACCOUNT_ID_PATTERN.test(row.id) ? row.id : ''
  const credentialRef = typeof row.credentialRef === 'string' && ACCOUNT_REF_PATTERN.test(row.credentialRef) ? row.credentialRef : ''
  if (!id || !credentialRef) return null
  return {
    id,
    credentialRef,
    name: text(row.name, 80),
    uid: text(row.uid, 120),
    createdAt: finite(row.createdAt) ?? Date.now(),
    ...(typeof row.enterpriseId === 'string' ? { enterpriseId: text(row.enterpriseId, 120) } : {}),
    // 账号开关：缺省视为启用（旧索引没有该字段）。只在显式关闭时落盘，
    // 避免给既有条目凭空加上字段。
    ...(row.enabled === false ? { enabled: false } : {}),
  }
}

// publicWindow 是 usage hook 返回窗口的白名单投影：上游窗口字段名固定（见
// usageOf/creditWindow/totalOf/enterpriseUsageOf/freeWindowOf），逐个按类型收敛，
// display 之类上游拼好的展示串保留但限长。
function publicWindow(source) {
  const row = object(source)
  const name = text(row.name, 80)
  if (!name) return null
  const out = {
    name,
    used: finite(row.used),
    amount: finite(row.amount),
    limit: finite(row.limit),
    balance: finite(row.balance),
    display: text(row.display, 120),
    unit: text(row.unit, 40),
    resetsAt: isoText(row.resetsAt),
    span: finite(row.span),
    runsOutAt: isoText(row.runsOutAt),
    runsOut: finite(row.runsOut),
    aside: row.aside === true,
    estimate: row.estimate === true,
  }
  if (Array.isArray(row.notModels)) {
    out.notModels = row.notModels.filter(id => typeof id === 'string').slice(0, 256).map(id => id.slice(0, 256))
  }
  if (Array.isArray(row.models)) {
    out.models = row.models.filter(id => typeof id === 'string').slice(0, 256).map(id => id.slice(0, 256))
  }
  return out
}

// publicModel 统一两种来源的模型投影：provider.models hook 的 OpenCode 条目
// （limit.context/limit.output、capabilities、free/rate）与 configModels 兜底
// （同名 limit 结构）。能力字段逐白名单，未声明的按 null/false。
function publicModel(source) {
  const row = object(source)
  const id = text(row.id, 256)
  if (!id || id.trim() !== id || ['__proto__', 'prototype', 'constructor'].includes(id)) return null
  const limit = object(row.limit)
  const capabilities = object(row.capabilities)
  const api = object(row.api).url !== undefined || object(row.provider).api !== undefined
    ? { npm: text(object(row.api).npm ?? object(row.provider).npm, 120), url: text(object(row.api).url ?? object(row.provider).api, 512) }
    : null
  const efforts = Array.isArray(row.efforts) ? row.efforts.filter(e => typeof e === 'string').slice(0, 32).map(e => e.slice(0, 40)) : null
  const variants = row.variants && typeof row.variants === 'object' && !Array.isArray(row.variants)
    ? Object.keys(row.variants).filter(e => typeof e === 'string').slice(0, 32).map(e => e.slice(0, 40))
    : null
  const effortIds = (efforts ?? variants ?? []).map(effort => effort === 'none' ? 'off' : effort)
  return {
    id,
    name: readableModelName(id, text(row.name, 160)),
    context: finite(limit.context) ?? finite(row.context),
    output: finite(limit.output) ?? finite(row.output),
    attachment: [object(capabilities.input).image, row.attachment, capabilities.attachment].find(value => typeof value === 'boolean') ?? null,
    ...(typeof capabilities.toolcall === 'boolean' ? { supportsToolCall: capabilities.toolcall } : {}),
    reasoning: row.reasoning === true || capabilities.reasoning === true,
    efforts: PLAN_EFFORTS.filter(effort => effortIds.includes(effort)),
    defaultEffort: row.defaultEffort === 'none' ? 'off' : text(row.defaultEffort, 40),
    free: row.free === true || (row.free !== false && row.rate === 0),
    rate: finite(row.rate),
    rateWas: finite(row.rateWas),
    // 免费档工作模式：免费额度用尽后**自动**切到付费并提醒，而不是并列第二条模型。
    // 判据来自上游价格事实（rate 0 = 当前免费），与 dsh-connect-workbuddy 的
    // `pickFreeModel`/`priceOf` 同口径：免费是「这一行此刻的价格」，不是另一个 id。
    freeTier: row.freeTier === true || row.free === true || (row.free !== false && row.rate === 0),
    api,
  }
}

// 把 `<base>-free` 折叠进 `<base>`：**免费档是同一模型的「此刻价格」，不是第二个模型**。
//
// 上游 `/v3/config` 会同时下发两行（实测 2026-12-01）：
//   `hy4flash-free` rate 0（免费）与 `hy4flash` rate 0.03（付费）
// 旧实现把两行都发布出去，于是模型选择器里出现两个「Hy4 flash」，用户分不清该选哪个。
// dsh-connect-workbuddy 5.35.1 同口径：免费档不占独立条目，它是该行的价格事实
// （促销徽标 / `creditMultiplier` 0），额度用尽后自动按付费价继续。
//
// 合并规则（保守，只减不增）：
// - 保留 `<base>` 行的身份与规格（id / 上下文 / 输出 / 档位）；
// - `freeTier: true` 表示「本模型有免费额度面」，用尽后自动按付费价继续；
// - `<base>` 行自身 rate 为 0 时（上游只下发免费行）保留 `free: true`；
// - 没有 `<base>` 行的 `-free` 条目**原样保留**（不猜它的付费孪生是谁）。
const FREE_SUFFIX = '-free'

export function mergeFreeTierRows(rows) {
  const list = Array.isArray(rows) ? rows : []
  const byId = new Map(list.map(row => [row.id, row]))
  const merged = []
  for (const row of list) {
    if (row.id.endsWith(FREE_SUFFIX)) {
      // 有付费孪生 → 折叠掉；没有 → 原样保留（不猜孪生）。
      if (byId.has(row.id.slice(0, -FREE_SUFFIX.length))) continue
      merged.push(row)
      continue
    }
    const free = byId.get(row.id + FREE_SUFFIX)
    if (!free) {
      merged.push(row)
      continue
    }
    merged.push({
      ...row,
      freeTier: true,
      // 上游只给免费行时，把「免费」这个事实留在合并行上。
      ...(row.rate === 0 ? { free: true } : {}),
    })
  }
  return merged
}

function publicCheckin(result) {
  const row = object(result)
  return {
    outcome: CHECKIN_OUTCOMES.has(row.outcome) ? row.outcome : 'failed',
    credit: finite(row.credit),
    streak: finite(row.streak),
  }
}

// 账号标识生成：id 是 workbuddy-<8hex>，凭据引用是 <前缀><6HEX 大写>。
// 两者都在已有序列表之外取值，避免碰撞（碰撞时重试，最多 32 次）。
function newAccountId(existing) {
  for (let i = 0; i < 32; i += 1) {
    const candidate = `workbuddy-${randomBytes(4).toString('hex')}`
    if (!existing.some(entry => entry.id === candidate)) return candidate
  }
  throw new Error('账号标识生成失败')
}

function newCredentialRef(existing) {
  for (let i = 0; i < 32; i += 1) {
    const candidate = `${WORKBUDDY_ACCOUNT_REF_PREFIX}${randomBytes(3).toString('hex').toUpperCase()}`
    if (!existing.some(entry => entry.credentialRef === candidate)) return candidate
  }
  throw new Error('凭据引用生成失败')
}

function readProviderEnabled(stateFile) {
  if (!stateFile) return false
  try { return JSON.parse(readFileSync(stateFile, 'utf8'))?.enabled === true }
  catch { return false }
}

async function saveProviderEnabled(stateFile, enabled) {
  if (!stateFile) throw new Error('渠道状态存储不可用')
  const temporary = `${stateFile}.${randomUUID()}.tmp`
  try {
    await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 })
    await writeFile(temporary, JSON.stringify({ enabled }), { mode: 0o600 })
    await rename(temporary, stateFile)
  } catch {
    throw new Error('保存 WorkBuddy 模型提供方开关失败')
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

// Cordis 重新注入时 manager 和 service 代理都会重建；实际宿主给每个 Profile
// 独立的 stateFile。仅在同进程共享写队列与账号续期代次，不将密钥写入状态文件。
const profileStores = new Map(), credentialStores = new WeakMap()
function workBuddyStore(file, service) {
  const stores = file ? profileStores : credentialStores, key = file ? resolve(file) : service
  const store = stores.get(key) ?? { tail: Promise.resolve(), accounts: new Map(), mediaCatalogs: new Map(), mediaCatalogEpochs: new Map() }
  if (key) stores.set(key, store)
  return store
}

export function createWorkBuddyManager(ctx, rawConfig = {}, testDeps = {}) {
  const credentials = () => serviceOf(ctx, 'credentials') ?? null
  const stateFile = typeof rawConfig.stateFile === 'string' ? rawConfig.stateFile : ''
  const store = workBuddyStore(stateFile, credentials())
  const logger = serviceOf(ctx, 'logger') ?? ctx?.logger
  const emit = typeof ctx?.emit === 'function' ? ctx.emit.bind(ctx) : undefined
  let disposed = false
  let loginQueue = Promise.resolve()
  // logout 使启动时捕获的旧登录代次失效；新发起登录捕获新代次，不受影响。
  let loginGeneration = 0
  const activeLogins = new Set()
  // 所有账号索引读-改-写、旧账号采纳与续期回写共用这一条队列。
  const serializeIndex = task => {
    const run = store.tail.then(task, task)
    store.tail = run.then(() => {}, () => {})
    return run
  }
  // pendingLoginUrl：authorize() 给出的浏览器登录地址，仅在一次登录窗口内存在；
  // 快照透出它，让前端在 login 调用阻塞期间也能取到地址打开浏览器。
  let pendingLoginUrl = null
  // 每账号一个插件实例（client 绑定该账号的凭据引用），'' 表示无账号上下文
  // 的默认实例（登录流程与未登录时的站点目录兜底用，不会触发续期回写）。
  const pluginCache = new Map()
  // 续期代次与业务写权限分开：停用期间已花费的轮换仍可保存，但先停再开不能放行旧请求。
  const scopeFor = entry => {
    let scope = store.accounts.get(entry.id)
    if (scope?.credentialRef !== entry.credentialRef) {
      scope = { credentialRef: entry.credentialRef, permission: 0 }
      store.accounts.set(entry.id, scope)
    }
    return scope
  }
  // 退出或同身份重登后，该账号的媒体目录一并作废（权益随登录态，不沿用旧读数），并递增媒体目录
  // 代次：在此之前发出的目录读取若迟到，既不写回缓存也不交给调用方。
  const forgetPlugin = id => {
    store.accounts.delete(id)
    store.mediaCatalogs.delete(id)
    store.mediaCatalogEpochs.set(id, (store.mediaCatalogEpochs.get(id) ?? 0) + 1)
    pluginCache.delete(id)
  }
  const modelSettings = createWorkBuddyModelSettings(rawConfig.modelSettingsFile, { defaultMaxOutput: rawConfig.defaultMaxOutput })
  let enabled = readProviderEnabled(stateFile)
  let stateWrites = Promise.resolve()

  /**
   * 429 限流记账：账号 → 「被拒到什么时候」。
   *
   * ## 为什么需要它
   *
   * WorkBuddy 的免费模型（`deepseek-v4.1-flash`，中国版）有**独立于 credits** 的
   * 每账号 24 小时 token 窗口（约 2e8）。撞墙时上游回 429 并在文案里给出重置时刻：
   * `... your usage will reset at 2026-10-20 19:47:41 UTC+8, ...`。
   *
   * vendor 自带的 token 窗口计算**只读 Magpie 的 usage.jsonl**，DSH 的调用不写那里，
   * 所以在纯 DSH 环境该窗口永远不会亮。这里退一步：只记**被拒信号本身**，用于在
   * 额度面板如实显示「已满 · 重置于 X」——不需要 token 统计就能回答「还能不能用」。
   *
   * ⚠️ 记账必须发生在**换号之前**：换号成功后上层只看到 200，429 信号会丢失。
   *
   * ## 模型范围：证据只支持「同账号同模型」
   *
   * 上游拒绝文案自己写明范围：`... your usage will reset at 2026-10-20 19:47:41
   * UTC+8, alternatively, you can switch to the other models to continue using it.`
   * （中国站同义：「您也可以切换其他模型继续使用」）。vendor 实测也确认该窗口按
   * **账号 × 模型**计（`deepseek-v4.1-flash` 与它的付费别名 `-sg` 共用同一窗口，
   * 其它模型不受影响）。因此记账按 `(账号, 模型)` 落盘，选号时**只避让同一模型**，
   * 绝不把一个模型的 429 推给其它模型。
   *
   * 落盘形状：`{ "<accountId>": { models: { "<modelId>": {untilMs, kind, reason} } } }`；旧版写的
   * `{ "<accountId>": untilMs }`（模型范围未知）只读兼容 —— 它按账号级冷却避让，
   * 并在快照里继续显示到它自己的重置时刻为止。
   */
  // 路径未知时置空：记账退化为不持久化（快照里也就不显示该窗口），不影响推理。
  const limitsFile = typeof rawConfig.limitsFile === 'string' && rawConfig.limitsFile
    ? rawConfig.limitsFile
    : typeof rawConfig.modelSettingsFile === 'string' && rawConfig.modelSettingsFile
      ? join(dirname(rawConfig.modelSettingsFile), 'workbuddy-limits.json')
      : ''

  const readLimits = () => {
    if (!limitsFile) return {}
    try {
      const parsed = JSON.parse(readFileSync(limitsFile, 'utf8'))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch { return {} }
  }

  const writeLimits = next => {
    if (!limitsFile) return
    try {
      writeJsonAtomicSync(limitsFile, next)
    } catch { /* 记账失败不得影响推理 */ }
  }

  /**
   * 从 429 文案里取重置时刻（毫秒）。取不到返回 null（不猜）。
   * 两个站点都自带时区：WorkBuddy AI 写 `will reset at …`，中国站写 `将在 … 重置`，
   * 时间形状相同（与 vendor 的 `windowReset` 同口径）。文案里读不出 `UTC±N` 时不猜，
   * 宁可丢掉这次记账，也不写一个可能错误的重置时刻。
   */
  const parseResetAt = text => {
    const said = String(text ?? '')
    const match = /reset at\s+(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/i.exec(said)
      ?? /将在\s*(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(said)
    if (!match) return null
    const zone = /\b(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\b/i.exec(said)
    if (!zone) return null
    const minutes = Number(zone[2]) * 60 + Number(zone[3] ?? 0)
    if (!Number.isFinite(minutes) || minutes > 14 * 60) return null
    const at = Date.parse(`${match[1]}T${match[2]}${zone[1] === '-' ? '-' : '+'}${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`)
    return Number.isFinite(at) ? at : null
  }

  /** 账号记录归一：`{ legacy: 账号级时刻, models: { 模型: {until,kind,reason} } }`。 */
  const limitRecord = raw => {
    if (Number.isFinite(raw)) return { legacy: raw, models: {} }
    const row = object(raw)
    const models = Object.fromEntries(Object.entries(object(row.models)).flatMap(([model, value]) => {
      const until = Number.isFinite(value) ? value : finite(object(value).until)
      return until > Date.now() ? [[model, { until, kind: text(object(value).kind, 40), reason: text(object(value).reason, 120), resetKnown: object(value).resetKnown !== false }]] : []
    }))
    return { legacy: Number.isFinite(row.until) ? row.until : null, kind: text(row.kind, 40), reason: text(row.reason, 120), models }
  }
  const writeRecord = (limits, accountId, record) => {
    const next = { ...limits }
    const value = {
      ...(record.legacy === null ? {} : { until: record.legacy }),
      ...(record.legacy === null ? {} : record.kind ? { kind: record.kind } : {}),
      ...(record.legacy === null ? {} : record.reason ? { reason: record.reason } : {}),
      ...(Object.keys(record.models).length ? { models: record.models } : {}),
    }
    if (!value.models && value.until && !value.kind && !value.reason) next[accountId] = value.until
    else if (Object.keys(value).length) next[accountId] = value
    else delete next[accountId]
    writeLimits(next)
  }

  const noteRateLimited = (accountId, until, modelId = '', kind = 'rate-limit', reason = '请求限流', resetKnown = true) => {
    if (!accountId || !Number.isFinite(until) || until <= Date.now()) return
    const limits = readLimits()
    const record = limitRecord(limits[accountId])
    if (modelId) {
      // 同一 (账号, 模型) 只保留更晚的重置时刻（并发请求可能先后撞墙）。
      const previous = record.models[modelId]
      if (previous && previous.until >= until) return
      record.models = { ...record.models, [modelId]: { until, kind, reason, resetKnown } }
    } else {
      // 没有模型上下文（鉴权/服务器/额度）：退回账号级记账，避让所有模型。
      if (Number.isFinite(record.legacy) && record.legacy >= until) return
      record.legacy = until
      record.kind = kind
      record.reason = reason
    }
    writeRecord(limits, accountId, record)
  }

  const clearRateLimited = (accountId, modelId = '') => {
    const limits = readLimits()
    if (!(accountId in limits)) return
    const record = limitRecord(limits[accountId])
    if (modelId) {
      // 该模型又能用了：只解除它自己的记账；其它模型的 429 仍然有效。
      if (!Object.hasOwn(record.models, modelId) && record.legacy === null) return
      delete record.models[modelId]
      // 账号级记录的范围未知：成功一次即按旧行为解除。
      record.legacy = null
    } else {
      record.legacy = null
      record.models = {}
    }
    writeRecord(limits, accountId, record)
  }
  const site = _internal.SITES[WORKBUDDY_PROVIDER_ID]
  const offlineModels = new Set()
  let catalog = []
  let catalogAccount = null
  let catalogSource = 'fallback'
  let catalogGeneration = 0, providerGeneration = 0
  let catalogWrites = Promise.resolve()
  let selectionsPending = 0
  let catalogJob = null
  let releaseAdapter = null
  let currentAdapter = null
  let adapterSignature = ''
  let routingJob = Promise.resolve()
  const lifetime = new AbortController()

  const BUSY_TIMEOUT_MS = 5_000

  // ---- 凭据服务封装 -------------------------------------------------------
  const credentialRaw = async ref => {
    const service = credentials()
    if (!service || typeof service.resolve !== 'function') return { readable: false, raw: null }
    try {
      const raw = (await service.resolve(ref))?.value
      return { readable: true, raw: raw == null || raw === '' ? null : raw }
    } catch {
      // 凭据服务读失败等同「读不到」；按未登录处理，不让一次快照因存储故障抛错。
      return { readable: false, raw: null }
    }
  }

  const writeCredential = async (ref, value) => {
    const service = credentials()
    if (!service || typeof service.set !== 'function') throw new Error('凭据服务不可用')
    await service.set(ref, value)
  }

  const clearCredential = async ref => {
    const service = credentials()
    if (service && typeof service.unset === 'function') { await service.unset(ref); return }
    if (service && typeof service.delete === 'function') { await service.delete(ref); return }
    throw new Error('凭据服务不可用')
  }

  // ---- 账号索引 -----------------------------------------------------------
  const readIndex = async () => {
    const { readable, raw } = await credentialRaw(WORKBUDDY_ACCOUNTS_REF)
    if (!readable) return { state: 'unavailable', entries: [], raw: null }
    if (raw === null) return { state: 'absent', entries: [], raw: null }
    let parsed
    try { parsed = JSON.parse(raw) } catch { return { state: 'corrupt', entries: [], raw } }
    if (!Array.isArray(parsed)) return { state: 'corrupt', entries: [], raw }
    const entries = []
    for (const item of parsed) {
      const entry = sanitizeEntry(item)
      if (!entry) continue
      if (entries.some(other => other.id === entry.id || other.credentialRef === entry.credentialRef)) continue
      entries.push(entry)
      if (entries.length >= WORKBUDDY_MAX_ACCOUNTS) break
    }
    // 非空数组全部损坏不能证明已经删空，也不得成为覆盖原索引的写基线。
    return { state: entries.length ? 'ok' : parsed.length ? 'corrupt' : 'empty', entries, raw }
  }

  const writeIndex = async entries => {
    // ⚠️ 必须透传 `enabled`：早期这里按字段白名单重建条目，新增字段会被静默丢弃。
    const rows = entries.slice(0, WORKBUDDY_MAX_ACCOUNTS).map(({ id, credentialRef, name, uid, enterpriseId, createdAt, enabled }) => ({
      id, credentialRef, name, uid, createdAt,
      ...(typeof enterpriseId === 'string' ? { enterpriseId } : {}),
      ...(enabled === false ? { enabled: false } : {}),
    }))
    await writeCredential(WORKBUDDY_ACCOUNTS_REF, JSON.stringify(rows))
  }

  // 旧单账号采纳使用 pending → committed 两阶段标记。pending 里保留账号行与
  // 凭据引用，进程在两步之间退出后可续；committed 只作为墓碑，绝不把已删账号写回。
  const clearLegacyWithWarning = async () => {
    try { await clearCredential(WORKBUDDY_LEGACY_AUTH_REF) } catch {
      logger?.warn?.('[unified-router] WorkBuddy 旧账号引用清除失败；已写迁移墓碑，不会重复采纳。')
    }
  }

  const parseLegacyAuth = raw => {
    if (raw == null) return null
    try { return sanitizeAuth(JSON.parse(raw)) } catch { return null }
  }
  const identityOf = auth => auth && typeof auth.uid === 'string' && auth.uid
    ? { uid: text(auth.uid, 120), enterpriseId: text(auth.enterpriseId, 120) }
    : null
  const sameIdentity = (left, right) => {
    const a = identityOf(left), b = identityOf(right)
    return !!a && !!b && a.uid === b.uid && a.enterpriseId === b.enterpriseId
  }
  const writeLegacyMarker = (state, entry, extra = {}) => writeCredential(WORKBUDDY_LEGACY_ADOPTED_REF, JSON.stringify({
    version: 2, state, at: Date.now(), ...(entry ? { entry } : {}), ...extra,
  }))
  const findVerifiedLegacyMatch = async (entries, legacyAuth) => {
    for (const entry of entries) {
      const { auth } = await readAccountAuth(entry, true)
      if (sameIdentity(auth, legacyAuth)) return { entry: { ...entry, uid: auth.uid, enterpriseId: text(auth.enterpriseId, 120) }, auth }
    }
    return null
  }

  const reconcileLegacy = async (index, status, strict = false) => {
    const markerResult = await credentialRaw(WORKBUDDY_LEGACY_ADOPTED_REF)
    const legacyResult = await credentialRaw(WORKBUDDY_LEGACY_AUTH_REF)
    if (strict && !markerResult.readable) throw new Error('旧账号迁移标记暂不可读')
    if (strict && !legacyResult.readable) throw new Error('旧账号凭据暂不可读')
    // 标记不可读时不能证明“尚未采纳”，保守不采纳，避免已删旧账号复活。
    if (!markerResult.readable || !legacyResult.readable) return index.entries
    const legacyAuth = parseLegacyAuth(legacyResult.raw)
    let marker = null
    if (markerResult.raw !== null) {
      try {
        const parsed = JSON.parse(markerResult.raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid marker')
        if (parsed.version === 1 && parsed.state === undefined) {
          marker = { ...parsed, state: 'committed', entry: null }
        } else {
          if (!['pending', 'committed', 'retired'].includes(parsed.state)) throw new Error('invalid marker')
          marker = parsed
        }
      } catch {
        logger?.warn?.('[unified-router] WorkBuddy 旧账号迁移标记损坏，本次不采纳旧账号。')
        return index.entries
      }
    }

    if (marker?.state === 'pending') {
      const entry = sanitizeEntry(marker.entry)
      const { auth } = entry ? await readAccountAuth(entry, strict) : { auth: null }
      if (!entry || !auth || !sameIdentity(auth, { uid: entry.uid, enterpriseId: entry.enterpriseId ?? '' })) {
        logger?.warn?.('[unified-router] WorkBuddy 旧账号迁移待续记录无效，本次不覆盖索引。')
        return index.entries
      }
      const verified = { ...entry, uid: auth.uid, enterpriseId: text(auth.enterpriseId, 120) }
      let entries = index.entries
      const existing = entries.find(row => row.id === verified.id && row.credentialRef === verified.credentialRef)
      if (!existing) {
        if (entries.length) {
          logger?.warn?.('[unified-router] WorkBuddy 旧账号迁移待续记录与当前索引冲突，本次不覆盖。')
          return entries
        }
        try { await writeIndex([verified]) } catch (error) {
          if (strict) throw new Error('旧账号索引未能保存')
          logger?.warn?.('[unified-router] WorkBuddy 旧账号迁移未能续写索引。')
          return entries
        }
        entries = [verified]
      }
      await writeLegacyMarker('committed', verified)
      if (sameIdentity(legacyAuth, auth)) await clearLegacyWithWarning()
      if (status) status.empty = false
      return entries
    }

    if (marker?.state === 'committed') {
      const entry = sanitizeEntry(marker.entry)
      if (entry && sameIdentity(legacyAuth, { uid: entry.uid, enterpriseId: entry.enterpriseId ?? '' })) {
        await clearLegacyWithWarning()
      }
      if (status && !index.entries.length) status.empty = true
      return index.entries
    }

    // retired 表示已确认旧引用不得再采纳，但不清除身份无法精确核对的旧凭据。
    if (marker?.state === 'retired') {
      if (status && !index.entries.length) status.empty = true
      return index.entries
    }

    if (legacyResult.raw === null) {
      if (status && !index.entries.length) status.empty = true
      return index.entries
    }
    if (!legacyAuth) return index.entries
    if (!legacyAuth.uid) {
      await writeLegacyMarker('retired', null, { legacy: { accountId: text(legacyAuth.accountId, 160) } })
      return index.entries
    }

    if (index.entries.length) {
      let match
      try { match = await findVerifiedLegacyMatch(index.entries, legacyAuth) } catch (error) {
        if (strict) throw error
        return index.entries // 读失败不是身份不匹配。下次再核验，不能写 retired。
      }
      if (match) {
        await writeLegacyMarker('committed', match.entry)
        await clearLegacyWithWarning()
      } else {
        // 升级前旧索引已采纳过账号、但旧 ref 没删干净时，只按 uid+enterpriseId
        // 精确核对后才清旧 ref；不匹配则留下凭据并写 retired，防止退出最后一号后复活。
        await writeLegacyMarker('retired', null, { legacy: identityOf(legacyAuth) })
      }
      return index.entries
    }

    const entry = {
      id: newAccountId([]),
      credentialRef: newCredentialRef([]),
      name: text(legacyAuth.accountId, 80),
      uid: text(legacyAuth.uid, 120),
      enterpriseId: text(legacyAuth.enterpriseId, 120),
      createdAt: Date.now(),
    }
    try {
      await writeCredential(entry.credentialRef, JSON.stringify(legacyAuth))
      await writeLegacyMarker('pending', entry)
      await writeIndex([entry])
      await writeLegacyMarker('committed', entry)
    } catch {
      try { await clearCredential(entry.credentialRef) } catch {}
      try { await clearCredential(WORKBUDDY_LEGACY_ADOPTED_REF) } catch {}
      try {
        if (index.raw == null) await clearCredential(WORKBUDDY_ACCOUNTS_REF)
        else await writeCredential(WORKBUDDY_ACCOUNTS_REF, index.raw)
      } catch {
        logger?.warn?.('[unified-router] WorkBuddy 旧账号采纳失败，索引恢复也失败，请检查存储。')
      }
      if (strict) throw new Error('旧账号采纳未能完整保存')
      return []
    }
    await clearLegacyWithWarning()
    if (status) status.empty = false
    return [entry]
  }

  // 写路径在队列内重读；损坏/不可读索引必须失败关闭，不能当成空表覆盖。
  const mutableAccounts = async (status, strict = false) => {
    const index = await readIndex()
    if (index.state === 'corrupt') throw new Error('账号索引异常，请先检查存储')
    if (index.state === 'unavailable') throw new Error('账号索引暂不可读')
    return reconcileLegacy(index, status, strict)
  }

  // accounts 是所有方法的账号来源：索引损坏按空处理（不采纳、不覆盖，避免把
  // 损坏状态写成“一个账号都没有”的数据丢失），缺失/为空才走旧单账号采纳。
  const accounts = (status, strict = false) => serializeIndex(async () => {
    const index = await readIndex()
    if (strict && index.state === 'unavailable') throw new Error('账号索引暂不可读')
    if (strict && index.state === 'corrupt') throw new Error('账号索引异常，请先检查存储')
    if (index.state === 'unavailable' || index.state === 'corrupt') return []
    const entries = await reconcileLegacy(index, status, strict)
    // 在与账号写操作相同的本地队列中拍下业务租约；后续读取/续期不能为旧请求换新代次。
    return entries.map(entry => {
      const scope = scopeFor(entry)
      return { ...entry, scope, permission: scope.permission }
    })
  })

  const readAccountAuth = async (entry, strict = false) => {
    const { readable, raw } = await credentialRaw(entry.credentialRef)
    if (!readable) {
      if (strict) throw new CredentialReadUnavailable()
      return { auth: null, unavailable: true }
    }
    if (raw === null) return { auth: null, corrupt: false }
    let parsed
    try { parsed = JSON.parse(raw) } catch { return { auth: null, corrupt: true } }
    const auth = sanitizeAuth(parsed)
    return { auth, corrupt: auth === null }
  }

  // ---- 插件实例 -----------------------------------------------------------
  // client 是 OpenCode 插件工厂参数：上游只在续期成功时调 client.auth.set，
  // body 已是合并后的完整账号对象。实例按账号绑定，回写只落到本账号的引用；
  // 账号已被删除时丢弃（不复活已登出的账号）。写盘故障必须抛给 vendor，
  // 让它按已花费的 refresh token 做三次重试并在下次使用前补写；代次/CAS
  // 冲突与账号已删除则是确定的丢弃，不缓存成待补写状态。
  const clientFor = ({ accountId = '', credentialRef = '', expectedRaw = null, scope } = {}) => testDeps.client ?? {
    renewalScope: scope,
    auth: {
      async set({ body, previous } = {}) {
        const sanitized = sanitizeAuth(body)
        if (!sanitized || !accountId) return
        await serializeIndex(async () => {
          if (store.accounts.get(accountId) !== scope) return
          // 旧 manager 不再写；已花费的轮换留在本代次供新 manager CAS 补写。
          if (disposed) throw new Error('请求已结束')
          const index = await readIndex()
          // absent/empty 表示账号已删除：旧实例不能把凭据写回来。
          if (index.state === 'absent' || index.state === 'empty') return
          if (index.state !== 'ok') throw new Error('账号索引暂不可读')
          const entry = index.entries.find(row => row.id === accountId)
          if (!entry || entry.credentialRef !== credentialRef) return
          const current = await credentialRaw(credentialRef)
          if (!current.readable) throw new CredentialReadUnavailable()
          // 代次 + 旧值 CAS：旧插件不能覆盖同身份重登或其它路径写入的新凭据。
          const nextRaw = JSON.stringify(sanitized)
          if (current.raw === nextRaw) { expectedRaw = nextRaw; return } // 另一并发提交已完成
          if (current.raw === null) return
          // 优先比较本次副作用实际读取的旧凭据；同一个 client 也可能并发
          // 或在其创建后已由另一方更新。无来源参数的旧 hook 沿用原始值 CAS。
          if (previous ? JSON.stringify(parseLegacyAuth(current.raw)) !== JSON.stringify(sanitizeAuth(previous)) : current.raw !== expectedRaw) return
          if (disposed) throw new Error('请求已结束')
          await writeCredential(credentialRef, nextRaw)
          expectedRaw = nextRaw
        })
      },
    },
    app: {
      log() {
        logger?.warn?.('[unified-router] WorkBuddy 登录续期未能写回凭据，将在下次使用时重试。')
      },
    },
  }

  // 插件实例按需创建：工厂只注册 hooks，不发请求。创建时捕获账号插件代次与
  // 凭据旧值；同身份重登会清缓存并递增代次，后续请求自然使用新插件。
  const pluginFor = accountId => {
    const cached = pluginCache.get(accountId)
    if (cached) return cached
    const built = Promise.resolve().then(async () => {
      const client = accountId ? await serializeIndex(async () => {
        if (disposed) throw new Error('请求已结束')
        const index = await readIndex()
        if (index.state === 'unavailable') throw new Error('账号索引暂不可读')
        const entry = index.entries.find(row => row.id === accountId)
        if (!entry) throw new Error('请重新登录 WorkBuddy')
        const { credentialRef } = entry, current = await credentialRaw(credentialRef)
        if (!current.readable) throw new CredentialReadUnavailable()
        if (current.raw === null) throw new Error('请重新登录 WorkBuddy')
        const scope = scopeFor(entry)
        return clientFor({ accountId, credentialRef, expectedRaw: current.raw, scope })
      }) : clientFor()
      if (testDeps.plugin) {
        return typeof testDeps.plugin === 'function' ? testDeps.plugin(accountId, { client }) : testDeps.plugin
      }
      return WorkBuddyAuthPlugin({ client, magpie: undefined })
    })
    const promise = built.catch(error => {
      if (pluginCache.get(accountId) === promise) pluginCache.delete(accountId)
      throw error
    })
    pluginCache.set(accountId, promise)
    return promise
  }

  // getAuth 喂给插件 hooks：返回该账号当前凭据（不含 type 以外的附加结构）。
  // 上游 current()/fresh() 会自行判断 access 是否临近过期并续期；
  // 续期结果经 client.auth.set 回写本账号的凭据引用。
  const getAuthFor = entry => async () => (await readAccountAuth(entry, true)).auth

  /** 参与选号/轮换的账号：`enabled !== false` 且凭据可用，保持索引顺序。 */
  const activeAccounts = async () => {
    const status = { empty: false }, entries = await accounts(status)
    if (!entries.length && !status.empty) throw new Error('账号索引暂不可读')
    return entries.filter(entry => entry.enabled !== false)
  }

  const firstReadyAccount = async () => {
    for (const entry of await activeAccounts()) {
      const { auth } = await readAccountAuth(entry, true)
      if (auth) return { entry, auth }
    }
    return null
  }

  /** 取某账号的推理 transport（凭据过期由上游 hook 自行续期并回写本账号引用）。 */
  const transportFor = async (entry, dispatchRequest, replayOn401 = true) => {
    const plugin = await pluginFor(entry.id)
    const transport = await plugin.auth.loader(getAuthFor(entry), { dispatchRequest, replayOn401 })
    if (typeof transport?.fetch !== 'function') throw new Error('请重新登录 WorkBuddy')
    return transport.fetch
  }

  const hasReadyWebAccount = async () => {
    for (const entry of await activeAccounts()) {
      const { auth } = await readAccountAuth(entry, true)
      if (auth?.access) return true
    }
    return false
  }

  // 官方 /agenttool/v1/search：只在出站前换号；已收到 429 才换下一个账号，
  // 网络中断或其它已出站结果不自动重放。401 不静默续期重发，交给用户显式重试。
  const searchWeb = async (query, maxResults = 5, signal, gate = () => true) => {
    const assertEnabled = () => {
      if (!gate()) throw webError('WorkBuddy 网页搜索未启用。', 'WEB_DISABLED')
    }
    assertEnabled()
    const entries = await activeAccounts()
    assertEnabled()
    if (!entries.length) throw webError('没有启用的 WorkBuddy 账号。', 'WEB_NOT_CONFIGURED')
    let lastRefusal = null
    for (const entry of entries) {
      throwIfWebAborted(signal)
      let fetch
      try {
        const dispatchRequest = send => {
          throwIfWebAborted(signal)
          assertEnabled()
          return send()
        }
        fetch = await transportFor(entry, dispatchRequest, false)
      } catch (error) {
        if (signal?.aborted) throw webError('搜索请求已取消。', 'WEB_ABORTED', error)
        if (isWebError(error)) throw error
        lastRefusal = webError('WorkBuddy 账号凭据不可用，请重新登录。', 'WEB_AUTH_ERROR', error)
        continue
      }
      assertEnabled()
      const timeout = AbortSignal.timeout(WORKBUDDY_SEARCH_TIMEOUT_MS)
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
      let response
      try {
        response = await fetch(_internal.SITES.workbuddy.endpoint + WORKBUDDY_SEARCH_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query, type: 'text2text', max_results: Math.min(maxResults, WORKBUDDY_SEARCH_MAX_RESULTS) }),
          signal: requestSignal,
          redirect: 'error',
        })
      } catch (error) {
        if (signal?.aborted === true) throw webError('搜索请求已取消。', 'WEB_ABORTED', error)
        if (isWebError(error)) throw error
        if (timeout.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.code === 'ETIMEDOUT') {
          throw webError('搜索请求超时。', 'WEB_TIMEOUT', error)
        }
        throw webError('WorkBuddy 搜索暂时不可用。', 'WEB_PROVIDER_ERROR', error)
      }
      if (response.status === 429 && entry !== entries[entries.length - 1]) {
        await response.body?.cancel().catch(() => {})
        lastRefusal = webError('WorkBuddy 搜索额度不足。', 'WEB_RATE_LIMITED')
        continue
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        if (response.status === 401 || response.status === 403) {
          throw webError('WorkBuddy 账号鉴权失败，请重新登录。', 'WEB_AUTH_ERROR')
        }
        if (response.status === 429) throw webError('WorkBuddy 搜索请求过于频繁，请稍后重试。', 'WEB_RATE_LIMITED')
        if (response.status >= 500) throw webError('WorkBuddy 搜索服务暂时不可用。', 'WEB_UPSTREAM_ERROR')
        throw webError('WorkBuddy 搜索请求被拒绝。', 'WEB_REQUEST_ERROR')
      }
      try {
        const payload = await readWebJson(response, 1024 * 1024, requestSignal)
        const stats = {}
        const sources = parseWorkBuddySearch(payload, maxResults, stats)
        return { sources, truncated: stats.truncated === true }
      } catch (error) {
        if (isWebError(error)) throw error
        if (signal?.aborted === true) throw webError('搜索请求已取消。', 'WEB_ABORTED', error)
        if (timeout.aborted) throw webError('搜索请求超时。', 'WEB_TIMEOUT', error)
        throw webError('WorkBuddy 搜索响应格式异常。', 'WEB_PROVIDER_ERROR', error)
      }
    }
    throw lastRefusal ?? webError('WorkBuddy 搜索暂时不可用。', 'WEB_PROVIDER_ERROR')
  }

  // 只问本次目录所属的账号、只收本批的模型。不缓存：失败或漏报时不展示上次的读数。
  const refreshBusyLevels = async (entry, rows, signal) => {
    const levels = new Map()
    if (!entry || !rows.length) return levels
    try {
      const fetch = await transportFor(entry)
      const busyUrl = site.endpoint + _internal.MODEL_BUSY_PATH
      for (const batch of _internal.batchModelIds(rows.map(row => row.id))) {
        signal?.throwIfAborted()
        if (disposed) break
        try {
          const response = await fetch(busyUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ models: batch }),
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(BUSY_TIMEOUT_MS)]) : AbortSignal.timeout(BUSY_TIMEOUT_MS),
          })
          if (!response.ok) continue
          const json = await response.json()
          if (json?.code != null && json.code !== 0) continue
          for (const [id, level] of _internal.parseBusyLevels(json?.data ?? json)) {
            if (batch.includes(id) && level !== 'unknown') levels.set(id, level)
          }
        } catch { /* 某一批不可读，不影响其他批的读数 */ }
      }
    } catch { /* 账号不可读时，仍返回没有负载的目录 */ }
    signal?.throwIfAborted()
    return levels
  }

  /**
   * 推理请求的 fetch：**按账号顺序尝试，429 时自动切到下一个账号**。
   *
   * ## 为什么需要它
   *
   * WorkBuddy 的 `DeepSeek-V4.1-Flash` 每账号有约 2 亿 token 的额度，**用尽后上游
   * 直接回 429**，而早期实现把推理固定绑在「目录来源账号」上：该账号耗尽后，
   * 整个 provider 一起 429，其它已登录账号完全用不上。
   *
   * ## 边界
   *
   * - 只对 429 或明确额度耗尽换号；其它错误（401/5xx/网络）原样返回。
   * - 请求体必须是**可重放**的（JSON 字符串 / Uint8Array）。pi-ai 的
   *   openai-completions / anthropic-messages 都是这种形态；若是流式 body 就不重试。
   * - 同一次请求每个账号只试一次；限流重置后自然恢复原顺序。
   * - **出站之前**先排好序：同模型撞过 429 的账号排后（证据见 `noteRateLimited`），
   *   再把候选交给智能选号（`quotaAccountOrder`，低余额排后）。排序只重排已筛候选，
   *   不新增候选、不发上游查询、不重发请求。
   * - 单个候选的账号级失败（凭据缺失/损坏、账号已停用或已变化）**跳过它继续试**，
   *   不能让一个坏号挡住可用原号；全部候选都不可用才把第一个错误抛回去。
   */
  const assertInferenceEnabled = (generation, providerVersion) => {
    if (disposed) throw new WorkBuddyRequestStopped('请刷新 WorkBuddy 目录或重新登录')
    if (!enabled) throw new WorkBuddyRequestStopped('WorkBuddy 模型提供方已关闭')
    if (generation !== catalogGeneration || providerVersion !== providerGeneration) throw new WorkBuddyRequestStopped('WorkBuddy 目录已变化，请刷新后重试')
  }

  const getInferenceFetch = async (preferredAccountId, generation, providerVersion, modelId = '', models = []) => {
    assertInferenceEnabled(generation, providerVersion)
    const entries = await activeAccounts()
    assertInferenceEnabled(generation, providerVersion)
    if (entries.length === 0) throw new Error('没有启用的 WorkBuddy 账号，请在设置中启用账号')
    // 首选账号置前，其余按索引顺序；同 id 只出现一次。
    const candidates = []
    for (const entry of entries) {
      if (entry.id === preferredAccountId) candidates.unshift(entry)
      else candidates.push(entry)
    }
    const model = models.find(row => row?.id === modelId) ?? null
    // 每次换号都重新选：排除本次已试账号 → 重读限流记账 → 重新读取余额快照排序。
    const pickNext = tried => {
      const remaining = candidates.filter(entry => !tried.has(entry.id))
      if (!remaining.length) return null
      const now = Date.now()
      const limits = modelId && remaining.length > 1 ? readLimits() : {}
      const rested = entry => {
        if (!modelId) return false
        const record = limitRecord(limits[entry.id])
        if (record.legacy > now) return true
        const row = record.models[modelId]
        const until = Number.isFinite(row) ? row : row?.until
        return Number.isFinite(until) && until > now
      }
      // ① 智能选号：把已筛候选的 id 交给排序方重排；只接受候选内的排列。
      let order = remaining.map(entry => entry.id)
      if (typeof testDeps.quotaAccountOrder === 'function' && remaining.length > 1) {
        const ranked = testDeps.quotaAccountOrder(WORKBUDDY_PROVIDER_ID, [...order], {
          modelId, model, balanceForModel,
        })
        if (Array.isArray(ranked)) order = ranked.filter(id => order.includes(id))
      }
      const byId = new Map(remaining.map(entry => [entry.id, entry]))
      const ranked = []
      for (const id of [...order, ...remaining.map(entry => entry.id)]) {
        const entry = byId.get(id)
        if (entry && !ranked.includes(entry)) ranked.push(entry)
      }
      // ② 冷却：账号级鉴权/服务器限制避让所有模型；模型级 429 只避让同一模型。
      return [...ranked.filter(entry => !rested(entry)), ...ranked.filter(entry => rested(entry))]
    }
    const replayable = body => body === undefined || body === null
      || typeof body === 'string' || body instanceof Uint8Array || body instanceof ArrayBuffer

    return async (input, init) => {
      let lastResponse, firstAccountError = null, lastNetworkError = null
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      const tried = new Set()
      for (;;) {
        signal?.throwIfAborted()
        assertInferenceEnabled(generation, providerVersion)
        const entry = pickNext(tried)?.[0]
        if (!entry) break
        tried.add(entry.id)
        const dispatchRequest = send => assertAccountCurrent(entry, { run() {
          signal?.throwIfAborted()
          assertInferenceEnabled(generation, providerVersion)
          return send()
        } })
        let fetch
        try {
          fetch = await transportFor(entry, dispatchRequest)
        } catch (error) {
          // 凭据缺失/损坏/暂不可读：这是**这个账号**的问题，换下一个候选。
          // 提供方级停止（已关闭、目录已变、已卸载）与取消不换号，原样抛出。
          if (signal?.aborted) throw error
          if (error instanceof WorkBuddyRequestStopped && !(error instanceof WorkBuddyAccountUnavailable)) throw error
          firstAccountError ??= error
          continue
        }
        // Request 自带的 body 是一次性流。不能用 clone/tee 隐式缓存后重发。
        const canReplay = replayable(init?.body ?? (input instanceof Request ? input.body : null))
        const attemptInput = canReplay && input instanceof Request ? input.clone() : input
        let response
        try {
          response = await dispatchRequest(() => fetch(attemptInput, init))
        } catch (error) {
          // 出站前账号已变化/已停用：跳过这个账号；提供方级停止与取消原样抛出。
          if (signal?.aborted) throw error
          if (error instanceof WorkBuddyRequestStopped && !(error instanceof WorkBuddyAccountUnavailable)) throw error
          if (error instanceof WorkBuddyAccountUnavailable) {
            firstAccountError ??= error
            continue
          }
          // 网络中断/超时：尚未收到响应且请求可重放时冷却当前账号并换下一个候选。
          if (!canReplay) throw error
          noteRateLimited(entry.id, Date.now() + 60_000, modelId, 'transport', '网络错误')
          lastNetworkError = error
          continue
        }
        let said = ''
        if (!response.ok) { try { said = await response.clone().text() } catch {} }
        const offline = said ? _internal.offlineSaid(said, modelId) : null
        if (offline) {
          offlineModels.add(offline.id)
          catalog = catalog.filter(row => row.id !== offline.id)
          catalogJob = null
          void refreshRouting()
          if (lastResponse) void lastResponse.body?.cancel().catch(() => {})
          return _internal.offlineAnswer(response, offline)
        }
        // 渠道级内容拒绝换号无用，也不能把账号记成限流。
        if (response.status === 403 && /unapproved channel|illegal api invocation/i.test(said)) {
          if (lastResponse) void lastResponse.body?.cancel().catch(() => {})
          return response
        }
        const restricted = response.status === 403 && (/account has been restricted due to unusual activity|账号存在异常行为|帳號存在異常行為|["']code["']\s*:\s*["']?11140(?![\d.])/i.test(said))
        const exhausted = /credits exhausted|额度已用尽|["']code["']\s*:\s*["']?14018(?![\d.])/i.test(said)
        if (lastResponse) void lastResponse.body?.cancel().catch(() => {})
        const authFailure = response.status === 401 || response.status === 403
        const serverFailure = response.status >= 500
        if (response.status !== 429 && !exhausted && !authFailure && !serverFailure) {
          // 该账号又能用了：清掉上一次的限流记账，面板随之恢复。
          if (response.ok) clearRateLimited(entry.id, modelId)
          testDeps.noteQuotaAccount?.(WORKBUDDY_PROVIDER_ID, entry.id, modelId)
          return response
        }
        // ⚠️ 必须在换号之前记账：换到下个账号后上层只看到 200，429 会丢失。
        // body 只能读一次，用 clone 读文案、原响应继续向下传。
        if (restricted) {
          noteRateLimited(entry.id, Date.now() + 24 * 60 * 60_000, '', 'restricted', '账号受限，需申诉或重新登录')
        } else if (exhausted) {
          noteRateLimited(entry.id, parseResetAt(said) ?? Date.now() + 60_000, '', 'quota', '额度已用尽')
        } else if (response.status === 429) {
          const model = catalog.find(row => row.id === modelId)
          const freeTier = model?.freeTier === true || model?.free === true ||
            modelId.endsWith('-sg') && catalog.find(row => row.id === modelId.slice(0, -3))?.freeTier === true
          const resetAt = parseResetAt(said)
          noteRateLimited(entry.id, resetAt ?? Date.now() + 60_000, modelId,
            freeTier ? 'free-tier' : 'rate-limit', freeTier ? '免费额度已用尽' : '请求限流', resetAt !== null)
        } else if (authFailure) {
          noteRateLimited(entry.id, Date.now() + 5 * 60_000, '', 'auth', response.status === 401 ? '登录已失效' : '权限拒绝')
        } else if (serverFailure) {
          noteRateLimited(entry.id, Date.now() + 60_000, '', 'server', '服务器错误')
        }
        lastResponse = response
        // 已耗尽：换下一个账号。body 不可重放时不再尝试（避免发出空请求）。
        if (!canReplay) break
      }
      // 全部 429：如实返回最后一次响应，由上层按限流处理。
      if (lastResponse) return lastResponse
      if (lastNetworkError) throw lastNetworkError
      // 全部候选都因账号级原因不可用：抛第一个错误（与单账号时的行为一致）。
      if (firstAccountError) throw firstAccountError
      throw new Error('WorkBuddy 请求失败')
    }
  }

  function clearRouting() {
    releaseAdapter?.()
    releaseAdapter = null
    currentAdapter = null
    adapterSignature = ''
  }

  function refreshRouting({ strict = false } = {}) {
    const run = routingJob.then(async () => {
      const llm = serviceOf(ctx, 'llm')
      if (disposed || typeof llm?.registerAdapter !== 'function') return
      if (!enabled) {
        if (releaseAdapter) {
          clearRouting()
          llm.emitAdaptersUpdated?.()
        }
        return
      }
      const accountId = catalogAccount
      const generation = catalogGeneration, providerVersion = providerGeneration
      const active = accountId ? await modelSettings.list(catalog) : []
      const models = active.filter(row => row.enabled)
      const signature = JSON.stringify([generation, providerVersion, accountId, models])
      if (disposed || !enabled || generation !== catalogGeneration || providerVersion !== providerGeneration || signature === adapterSignature) return
      if (models.length || currentAdapter) {
        const { createWorkBuddyAdapter } = await (testDeps.loadLlmAdapter?.() ?? import('./workbuddy-llm.js'))
        if (disposed || !enabled || generation !== catalogGeneration || providerVersion !== providerGeneration) return
        const built = createWorkBuddyAdapter({ catalog: models, getFetch: modelId => getInferenceFetch(accountId, generation, providerVersion, modelId, models),
          providerId: WORKBUDDY_PROVIDER_ID, endpoint: site.endpoint, sessionHeader: _internal.SESSION, get: name => serviceOf(ctx, name) })
        currentAdapter = built.adapter
        if (!releaseAdapter) {
          const delegate = new Proxy(built.adapter, { get(_target, key) {
            const adapter = currentAdapter ?? built.adapter
            const value = Reflect.get(adapter, key)
            return typeof value === 'function' ? value.bind(adapter) : value
          } })
          const disposer = llm.registerAdapter(built.providerIds, delegate)
          releaseAdapter = typeof disposer === 'function' ? disposer : () => disposer?.dispose?.()
        }
      }
      adapterSignature = signature
      llm.emitAdaptersUpdated?.()
    })
    routingJob = run.catch(() => logger?.warn?.('[unified-router] WorkBuddy 模型目录发布失败。'))
    return strict ? run : routingJob
  }

  // authorize 只取浏览器方式：methods 里还有 desktop 与 api key，渠道决策不接。
  const browserMethod = pluginObject => {
    const methods = pluginObject?.auth?.methods
    if (!Array.isArray(methods)) return null
    return methods.find(method => method?.type === 'oauth' && typeof method.authorize === 'function' && typeof method.label === 'string' && /browser/i.test(method.label))
      ?? methods.find(method => method?.type === 'oauth' && typeof method.authorize === 'function')
  }

  const raceAbort = (promise, signal) => {
    if (!signal) return promise
    return new Promise((resolve, reject) => {
      let settled = false
      const cleanup = () => signal.removeEventListener('abort', fail)
      const finish = (settle, value) => {
        if (settled) return
        settled = true
        cleanup()
        settle(value)
      }
      const fail = () => finish(reject, signal.reason instanceof Error ? signal.reason : new Error('请求已取消'))
      signal.addEventListener('abort', fail, { once: true })
      // 即使取消先发生，也要消费底层 promise 的最终结果，避免遗留 rejection。
      Promise.resolve(promise).then(
        value => finish(resolve, value),
        error => finish(reject, error),
      )
      if (signal.aborted) fail()
    })
  }

  // 按 accountId 定位账号：多账号下没有「当前账号」，缺 id 与 id 不存在都按
  // 「账号已变化」处理（客户端提示刷新后重试）。
  const resolveAccount = (payload, entries) => {
    const accountId = typeof payload?.accountId === 'string' ? payload.accountId : ''
    const entry = accountId ? entries.find(row => row.id === accountId) : undefined
    if (!entry) throw new Error(ACCOUNT_CHANGED)
    return entry
  }

  // 管理写操作与推理 attempt 在异步边界后重读索引：账号必须仍存在、引用未变且启用。
  const assertAccountCurrent = async (entry, { enabled = true, run } = {}) => {
    const index = await readIndex()
    const current = index.state === 'ok' ? index.entries.find(row => row.id === entry.id) : null
    // 账号级停止：推理换号时跳过这个候选，不让整个请求失败。
    if (!current || current.credentialRef !== entry.credentialRef) throw new WorkBuddyAccountUnavailable(ACCOUNT_CHANGED)
    if (enabled && current.enabled === false) throw new WorkBuddyAccountUnavailable('账号已停用')
    if (entry.scope && (entry.scope !== store.accounts.get(entry.id) || (enabled && entry.scope.permission !== entry.permission))) {
      throw new WorkBuddyAccountUnavailable(ACCOUNT_CHANGED)
    }
    // 出站与上面的「当前代次」检查同一 JS 回调，不在中间再 await 一个可失效的许可。
    return run ? run() : current
  }

  // ---- 媒体（图像 / 视频；P2-0 离线骨架，能力位未打开）-----------------------
  // 边界见 docs/NON-TEXT-MODEL-P2-RESEARCH.md §3.5–3.6：
  // - **固定账号、禁重放**：媒体创建请求出站后任何失败都不重发，也不换号（换号 = 换计费身份 +
  //   重发）。发送器用 vendor loader 的 replayOn401:false 建立，每次实际出站前在同一回调内核对
  //   账号仍存在、未停用、代次未变（assertAccountCurrent）；到期续期只发生在出站之前。
  // - **未出站的拒绝**带 notSent:true：媒体执行器据此不把它记成「创建请求结果不明」。
  // - **媒体目录独立**（研究 B 案）：经固定账号另发一次只读 GET /v3/config，按账号缓存 TTL；
  //   不读、不写聊天目录的任何状态（catalog / catalogGeneration / catalogJob）。读取失败只回落
  //   该账号自己的旧媒体缓存，没有就如实失败；权益与参数清单逐账号，不跨账号复用。
  // 闸门关闭时不会走到这里：媒体条目的 isEnabled 先于 resolveContext(s) 判定，不读凭据、不发请求。
  const mediaCatalogTtlMs = Number.isSafeInteger(rawConfig.mediaCatalogTtlMs) && rawConfig.mediaCatalogTtlMs > 0
    ? rawConfig.mediaCatalogTtlMs : WORKBUDDY_MEDIA_CATALOG_TTL_MS
  const mediaCatalogJobs = new Map()
  const mediaCatalogEpochOf = accountId => store.mediaCatalogEpochs.get(accountId) ?? 0
  let mediaProtocol = null

  // 出站前的拒绝收成固定文案：续期失败的上游原文不外放，原因分类见 code。
  const mediaNotSent = error => {
    if (error instanceof WorkBuddyMediaNotSent) return error
    if (error instanceof WorkBuddyAccountUnavailable) return new WorkBuddyMediaNotSent(`${error.message}，未发送请求`, 'auth-changed')
    if (error instanceof CredentialReadUnavailable) return new WorkBuddyMediaNotSent('账号凭据暂不可读，未发送请求。', 'credential-unavailable')
    if (error instanceof WorkBuddyRequestStopped) return new WorkBuddyMediaNotSent(`${error.message}，未发送请求`, 'stopped')
    return new WorkBuddyMediaNotSent('WorkBuddy 登录已失效或续期失败，未发送请求；请重新登录后再试。', 'auth')
  }

  /** 参与媒体的账号：已启用且凭据可解析，保持索引顺序。只读凭据，不发任何请求。 */
  const listMediaAccounts = async (signal) => {
    signal?.throwIfAborted()
    if (disposed) throw new Error('请求已结束')
    const entries = await activeAccounts()
    const out = []
    for (const entry of entries) {
      signal?.throwIfAborted()
      const { auth } = await readAccountAuth(entry)
      if (auth) out.push({ id: entry.id, name: entry.name || text(auth.accountId, 80) })
    }
    return out
  }

  /**
   * 固定账号、禁重放的媒体发送器：`fetch(input, init)` 形状，init 原样交给 vendor transport
   * （调用方强制的 redirect / credentials / signal 不被覆盖）。账号在创建发送器时锁定，之后
   * 不存在、被停用或代次变化都在出站前拒绝；不换号、不重发。
   */
  const fetchForMediaAccount = async (accountId, { signal } = {}) => {
    if (typeof accountId !== 'string' || !accountId) throw new WorkBuddyMediaNotSent(ACCOUNT_CHANGED, 'auth-changed')
    if (disposed) throw new WorkBuddyMediaNotSent('请求已结束', 'stopped')
    signal?.throwIfAborted()
    const entry = (await accounts()).find(row => row.id === accountId)
    if (!entry) throw new WorkBuddyMediaNotSent(ACCOUNT_CHANGED, 'auth-changed')
    if (entry.enabled === false) throw new WorkBuddyMediaNotSent('账号已停用', 'auth-changed')
    return async (input, init) => {
      // 每次调用各自建立 transport 与出站闸门：并发调用互不串标记。
      const state = { sent: false }
      const dispatchRequest = (send = () => {}) => assertAccountCurrent(entry, { enabled: true, run() {
        signal?.throwIfAborted()
        init?.signal?.throwIfAborted()
        if (disposed) throw new WorkBuddyRequestStopped('请求已结束')
        state.sent = true
        return send()
      } })
      try {
        // 先核对账号仍在索引里、未停用且代次未变，再去读凭据、建 transport。
        await assertAccountCurrent(entry, { enabled: true })
        const plugin = await pluginFor(entry.id)
        const transport = await plugin.auth.loader(getAuthFor(entry), { dispatchRequest, replayOn401: false })
        if (typeof transport?.fetch !== 'function') throw new WorkBuddyRequestStopped('请重新登录 WorkBuddy')
        return await transport.fetch(input, init)
      } catch (error) {
        if (signal?.aborted || init?.signal?.aborted) throw error
        // 出站前失败：请求根本没有发出。出站后的失败（网络、上游答复）原样交出，
        // 由调用方按「结果不明、不重发」处理。
        throw state.sent ? error : mediaNotSent(error)
      }
    }
  }

  const readJsonBounded = async (response, maxBytes, signal) => {
    const reader = response.body?.getReader()
    if (!reader) throw new Error('媒体目录读取失败')
    const chunks = []
    let total = 0
    try {
      for (;;) {
        signal?.throwIfAborted()
        const { done, value } = await reader.read()
        if (done) break
        if (!(value instanceof Uint8Array)) throw new Error('媒体目录读取失败')
        total += value.byteLength
        if (total > maxBytes) throw new Error('媒体目录超过大小上限')
        chunks.push(value)
      }
    } finally {
      await reader.cancel().catch(() => {})
      try { reader.releaseLock() } catch {}
    }
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'))
  }

  const loadMediaCatalog = async accountId => {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(MEDIA_CATALOG_TIMEOUT_MS)])
    const send = await fetchForMediaAccount(accountId)
    const response = await send(site.endpoint + MEDIA_CATALOG_PATH, { method: 'GET', headers: { accept: 'application/json' }, signal })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error('媒体目录读取失败')
    }
    mediaProtocol ??= await import('./media-providers/workbuddy.js')
    const models = mediaProtocol.parseMediaCatalog(await readJsonBounded(response, MEDIA_CATALOG_MAX_BYTES, signal))
    return { accountId, models, fetchedAt: Date.now() }
  }

  /**
   * 某账号的媒体目录（/v3/config 里带媒体标签的模型行及其 videoGeneration 配置）。
   * TTL 内直接用缓存；过期或 force 时经该账号的禁重放发送器重读。读取失败只回落该账号
   * 自己的旧缓存（可能已过 TTL），没有旧缓存则抛出。不触碰聊天目录。
   */
  const fetchMediaCatalog = async (accountId, { force = false } = {}) => {
    if (disposed) throw new Error('请求已结束')
    if (typeof accountId !== 'string' || !accountId) throw new Error(ACCOUNT_CHANGED)
    const cached = store.mediaCatalogs.get(accountId)
    if (!force && cached && Date.now() - cached.at < mediaCatalogTtlMs) return cached.value
    let job = mediaCatalogJobs.get(accountId)
    if (!job) {
      // 读取期间账号若被退出 / 重登，代次会变：迟到的旧目录不写回、不交出，也不回落到已作废的缓存。
      const epoch = mediaCatalogEpochOf(accountId)
      const superseded = () => mediaCatalogEpochOf(accountId) !== epoch
      job = loadMediaCatalog(accountId).then(value => {
        if (superseded()) throw new Error(ACCOUNT_CHANGED)
        store.mediaCatalogs.set(accountId, { at: Date.now(), value })
        return value
      }, error => {
        if (disposed || superseded() || !store.mediaCatalogs.has(accountId)) throw error
        return store.mediaCatalogs.get(accountId).value
      }).finally(() => { if (mediaCatalogJobs.get(accountId) === job) mediaCatalogJobs.delete(accountId) })
      mediaCatalogJobs.set(accountId, job)
    }
    return job
  }

  // 媒体 provider 登记：装配层注入登记回调时才建条目。条目是读实时状态的闭包，登记本身不读
  // 凭据、不发请求；可用性（闸门 × 账号 × 目录）在每次工具调用时现算，账号增删无需重新登记。
  let releaseMedia = []
  const mediaRegistration = (async () => {
    const { registerMediaProvider, registerImageProvider } = testDeps
    if (typeof registerMediaProvider !== 'function' && typeof registerImageProvider !== 'function') return
    mediaProtocol ??= await import('./media-providers/workbuddy.js')
    if (disposed) return
    const shared = {
      id: WORKBUDDY_PROVIDER_ID, title: site.name, endpoint: site.endpoint,
      listMediaAccounts, fetchMediaCatalog, fetchForMediaAccount,
      // 模态闸门由装配层计算（全局硬闸 × 渠道显式许可）；未注入即恒关。
      isEnabled: modality => testDeps.isMediaEnabled?.(modality) === true,
      // 产物下载是无凭据的独立请求，不走账号发送器。
      downloadFetch: (...args) => globalThis.fetch(...args),
      env: process.env,
      // 仅供离线测试缩短视频轮询间隔；生产不传，规格取官方的 5 秒。
      ...(Number.isSafeInteger(rawConfig.mediaPollIntervalMs) && rawConfig.mediaPollIntervalMs > 0 ? { pollIntervalMs: rawConfig.mediaPollIntervalMs } : {}),
    }
    if (typeof registerMediaProvider === 'function') {
      const release = registerMediaProvider(mediaProtocol.createMediaProvider(shared))
      if (typeof release === 'function') releaseMedia.push(release)
    }
    if (typeof registerImageProvider === 'function') {
      const release = registerImageProvider(mediaProtocol.createImageProvider(shared))
      if (typeof release === 'function') releaseMedia.push(release)
    }
    try { testDeps.onMediaChanged?.() } catch {}
  })().catch(() => logger?.warn?.('[unified-router] WorkBuddy 媒体提供方注册失败。'))

  // 只有可能改变目录来源的已提交账号写才重拉。当前来源或在途来源下线应立即作废，
  // 无须等旧请求返回；恢复一个顺序更靠前的账号也要重选。纯改名不影响这里。
  function invalidateSource(id, entries, joining = false) {
    const source = catalogJob?.accountId ?? catalogAccount
    if (!source && !enabled && !catalog.length && !catalogJob && !selectionsPending) return false
    const index = entries.findIndex(entry => entry.id === id)
    const canPrecedeSource = joining && (!source || index < entries.findIndex(entry => entry.id === source))
    if (id !== catalogAccount && id !== source && !canPrecedeSource && !((enabled || selectionsPending) && !source)) return false
    catalogGeneration++
    catalogJob = null
    catalog = []
    catalogAccount = null
    catalogSource = 'fallback'
    return true
  }

  function onAccountToggle(previous, next, entries) {
    if ((previous.enabled !== false) === (next.enabled !== false)) return false
    scopeFor(previous).permission++
    return invalidateSource(next.id, entries, next.enabled !== false)
  }

  // ---- 快照 ---------------------------------------------------------------
  const readAccount = async (entry, signal) => {
    const base = {
      id: entry.id, name: entry.name, uid: entry.uid,
      // 账号开关（缺省启用）：客户端据此渲染开关，选号/轮换按同一判据过滤。
      enabled: entry.enabled !== false,
      signedIn: false, plan: '', windows: [], signIn: 'kept', updatedAt: Date.now(), error: '',
    }
    const { auth, corrupt, unavailable } = await readAccountAuth(entry)
    if (unavailable) return { ...base, signedIn: true, error: 'auth_error' }
    if (!auth) return { ...base, error: corrupt ? 'credential_error' : 'not_configured' }
    // 索引里的展示名可能为空（老索引/手改过）：回退到凭据里的 accountId。
    const named = { ...base, name: entry.name || text(auth.accountId, 80) }
    let result
    try {
      const pluginObject = await pluginFor(entry.id)
      if (typeof pluginObject?.auth?.usage !== 'function') throw new Error('usage hook missing')
      result = await raceAbort(Promise.resolve(pluginObject.auth.usage(getAuthFor(entry))), signal)
    } catch (error) {
      if (signal?.aborted) throw error
      return { ...named, signedIn: true, error: 'upstream_error' }
    }
    signal?.throwIfAborted()
    const row = object(result)
    if (row.error !== undefined || !Array.isArray(row.windows)) {
      // usage 把「登录已失效」与「读失败」都放在 error 字段；原文不透出。
      const expired = row.signIn === 'expired' || /not signed in/i.test(String(row.error))
      return { ...named, signedIn: !expired, error: expired ? 'auth_expired' : 'auth_error' }
    }
    return {
      ...named,
      signedIn: true,
      plan: text(row.plan, 120),
      windows: row.windows.slice(0, 32).map(publicWindow).filter(Boolean),
      signIn: row.signIn === 'renewed' ? 'renewed' : 'kept',
      updatedAt: Date.now(),
      error: '',
    }
  }

  // 快照逐账号读额度（Promise.all）：单个账号失败只污染自己那一行，
  // 不影响其他账号的读数。
  /** 只有免费档模型的真实 429 才生成免费额度窗口；其它拒绝只表达冷却。 */
  const withRateLimitWindow = row => {
    const record = limitRecord(readLimits()[row.id])
    const active = [
      ...(record.legacy ? [{ until: record.legacy, kind: record.kind, reason: record.reason }] : []),
      ...Object.entries(record.models).map(([model, value]) => ({ model, ...value })),
    ].filter(value => value.until > Date.now())
    const free = active.find(value => value.kind === 'free-tier')
    const cooldown = active.filter(value => value.kind !== 'free-tier').sort((a, b) => b.until - a.until)[0]
    return {
      ...row,
      ...(free ? { freeTierExhausted: true } : {}),
      ...(cooldown ? { cooldownUntil: cooldown.until, cooldownKind: cooldown.kind, cooldownReason: cooldown.reason,
        ...(cooldown.kind === 'restricted' ? { restricted: true, reloginRequired: true } : {}),
        ...(cooldown.kind === 'auth' ? { reloginRequired: true } : {}) } : {}),
      windows: free ? [...(Array.isArray(row.windows) ? row.windows : []), {
        name: '免费额度（token 窗口）', used: 100, limit: 100, balance: 0, unit: '',
        display: '已用尽 · 已自动转付费', resetsAt: free.resetKnown === false ? null : new Date(free.until).toISOString(), estimate: true, aside: false,
      }] : row.windows,
    }
  }

  const snapshot = async signal => {
    signal?.throwIfAborted()
    if (disposed) throw new Error('请求已结束')
    const indexStatus = { empty: false }
    const entries = await accounts(indexStatus)
    signal?.throwIfAborted()
    const rows = (await Promise.all(entries.map(entry => readAccount(entry, signal).catch(error => {
      if (signal?.aborted) throw error
      return { id: entry.id, name: entry.name, uid: entry.uid, signedIn: false, plan: '', windows: [], signIn: 'kept', updatedAt: Date.now(), error: 'upstream_error' }
    }))))
      // 免费档 429 追加「已满」窗口；鉴权/服务器/付费限流只显示冷却。
      .map(row => {
        const next = withRateLimitWindow(row)
        const reading = buddyCreditReading(Array.isArray(next.windows) ? next.windows : [], Date.now())
        return reading.value === null ? next : { ...next, balance: { total: reading.value } }
      })
    signal?.throwIfAborted()
    return { enabled, accounts: rows, loginUrl: pendingLoginUrl, ...(indexStatus.empty ? { accountsEmptyConfirmed: true } : {}) }
  }

  // 重复登录只按可验证的 uid + enterpriseId 合并；个人账号双方均无 enterpriseId
  // 可视为同一身份。显示名/accountId 不参与去重，uid 单独相同也不合并。
  const findDuplicateAccount = async (entries, auth) => {
    const incoming = identityOf(auth)
    if (!incoming) return null
    for (const entry of entries) {
      const { auth: stored } = await readAccountAuth(entry, true)
      if (sameIdentity(stored, incoming)) return entry
    }
    return null
  }

  // ---- 登录（新增账号） ---------------------------------------------------
  const login = async (payload, signal) => {
    assertProvider(payload)
    signal?.throwIfAborted()
    if (disposed) throw new Error('请求已结束')
    const generation = loginGeneration
    const controller = new AbortController()
    activeLogins.add(controller)
    const loginSignal = signal
      ? AbortSignal.any([signal, controller.signal, lifetime.signal])
      : AbortSignal.any([controller.signal, lifetime.signal])
    const assertLoginCurrent = () => {
      loginSignal.throwIfAborted()
      if (disposed || generation !== loginGeneration) throw new Error('请求已结束')
    }
    // 登录串行：两次浏览器登录共用 WorkBuddy 的 state 轮询会互相顶掉。
    const task = async () => {
      assertLoginCurrent()
      const pluginObject = await raceAbort(pluginFor(''), loginSignal)
      const method = testDeps.authorize ? { authorize: testDeps.authorize } : browserMethod(pluginObject)
      if (typeof method?.authorize !== 'function') throw new Error('登录方式不可用')
      let flow
      try { flow = await raceAbort(Promise.resolve(method.authorize(undefined, { signal: loginSignal })), loginSignal) }
      catch { assertLoginCurrent(); throw new Error('登录未完成') }
      assertLoginCurrent()
      const loginUrl = assertLoginUrl(object(flow).url)
      pendingLoginUrl = loginUrl
      // 让前端在阻塞等待期间能从快照取到地址；事件只是提示，快照才是取地址的面。
      try { emit?.('unified-router.workbuddy.login-url', { loginUrl }) } catch {}
      try {
        const done = await raceAbort(Promise.resolve(flow.callback(undefined, { signal: loginSignal })), loginSignal)
        assertLoginCurrent()
        if (object(done).type !== 'success' || typeof done.access !== 'string' || !done.access) {
          // 登录失败原因（上游原文）不透出；用户侧统一报通用错误。
          throw new Error('登录未完成')
        }
        const auth = sanitizeAuth({ ...done, type: 'oauth' })
        if (!auth) throw new Error('登录未完成')
        let catalogChanged = false
        const committed = await serializeIndex(async () => {
          assertLoginCurrent()
          const entries = await mutableAccounts(undefined, true)
          assertLoginCurrent()
          // mutableAccounts 可能已经完成 legacy 采纳并清掉旧 ref；回滚基线必须
          // 取迁移成功后的索引，否则新号写失败会把刚采纳的旧号一起抹掉。
          const beforeIndex = await readIndex()
          if (beforeIndex.state === 'unavailable') throw new Error('账号索引暂不可读')
          if (beforeIndex.state === 'corrupt') throw new Error('账号索引异常，请先检查存储')
          const restoreIndexBaseline = async () => {
            try {
              // 只有明确读到 absent 才能 unset；unavailable 的 raw:null 不是空索引。
              if (beforeIndex.state === 'absent') await clearCredential(WORKBUDDY_ACCOUNTS_REF)
              else if ((beforeIndex.state === 'ok' || beforeIndex.state === 'empty') && typeof beforeIndex.raw === 'string') {
                await writeCredential(WORKBUDDY_ACCOUNTS_REF, beforeIndex.raw)
              } else {
                throw new Error('账号索引基线不可读')
              }
            } catch { logger?.warn?.('[unified-router] WorkBuddy 取消登录后未能恢复账号索引。') }
          }
          const duplicate = await findDuplicateAccount(entries, auth)
          if (duplicate) {
            const previous = await credentialRaw(duplicate.credentialRef)
            if (!previous.readable) throw new CredentialReadUnavailable()
            try {
              await writeCredential(duplicate.credentialRef, JSON.stringify(auth))
              const updated = {
                ...duplicate,
                uid: text(auth.uid, 120),
                enterpriseId: text(auth.enterpriseId, 120),
                ...(!duplicate.name && auth.accountId ? { name: text(auth.accountId, 80) } : {}),
              }
              if (JSON.stringify(updated) !== JSON.stringify(duplicate)) {
                await writeIndex(entries.map(row => row.id === duplicate.id ? updated : row))
              }
              assertLoginCurrent()
              const current = await assertAccountCurrent(updated, { enabled: false })
              assertLoginCurrent()
              forgetPlugin(duplicate.id)
              catalogChanged = invalidateSource(duplicate.id, entries, current.enabled !== false)
              return current
            } catch (error) {
              if (previous.readable) {
                try {
                  if (previous.raw === null) await clearCredential(duplicate.credentialRef)
                  else await writeCredential(duplicate.credentialRef, previous.raw)
                } catch { logger?.warn?.('[unified-router] WorkBuddy 取消重登后未能恢复旧凭据。') }
              }
              await restoreIndexBaseline()
              throw error
            }
          }
          if (entries.length >= WORKBUDDY_MAX_ACCOUNTS) throw new Error('账号数量已达上限')
          const entry = {
            id: newAccountId(entries),
            credentialRef: newCredentialRef(entries),
            name: text(auth.accountId, 80),
            uid: text(auth.uid, 120),
            enterpriseId: text(auth.enterpriseId, 120),
            createdAt: Date.now(),
          }
          // 先写凭据再写索引（索引是账号存在性的唯一来源）；索引写失败时回滚凭据。
          await writeCredential(entry.credentialRef, JSON.stringify(auth))
          try {
            await writeIndex([...entries, entry])
            assertLoginCurrent()
            const current = await assertAccountCurrent(entry, { enabled: false })
            assertLoginCurrent()
            catalogChanged = invalidateSource(entry.id, [...entries, entry], true)
            return current
          } catch (error) {
            try { await clearCredential(entry.credentialRef) } catch {}
            await restoreIndexBaseline()
            throw error
          }
        })
        assertLoginCurrent()
        if (catalogChanged) await publishSelectedCatalog()
        return { id: committed.id, signedIn: true, accountId: text(auth.accountId, 160), uid: text(auth.uid, 160) }
      } finally {
        pendingLoginUrl = null
      }
    }
    const guardedTask = async () => {
      try { return await task() } finally { activeLogins.delete(controller) }
    }
    const run = loginQueue.then(guardedTask, guardedTask)
    loginQueue = run.then(() => {}, () => {})
    return run
  }

  // ---- 按账号操作 ---------------------------------------------------------
  const logout = async (payload, signal) => {
    assertProvider(payload)
    signal?.throwIfAborted()
    if (disposed) throw new Error('请求已结束')
    // 先校验目标，再作废在途登录；无效 accountId 不能中断另一段登录。
    // 这里只读低层索引，不排队等待登录提交，才能中止最后回读期间的旧登录。
    const initialIndex = await readIndex()
    if (initialIndex.state === 'corrupt') throw new Error('账号索引异常，请先检查存储')
    if (initialIndex.state === 'unavailable') throw new Error('账号索引暂不可读')
    const initialTarget = resolveAccount(payload, initialIndex.entries)
    loginGeneration += 1
    for (const active of activeLogins) active.abort()
    const catalogChanged = await serializeIndex(async () => {
      signal?.throwIfAborted()
      const entries = await mutableAccounts(undefined, true)
      const target = resolveAccount(payload, entries)
      if (target.id !== initialTarget.id) throw new Error(ACCOUNT_CHANGED)
      const rawIndex = await credentialRaw(WORKBUDDY_ACCOUNTS_REF)
      if (!rawIndex.readable) throw new Error('账号索引暂不可读')
      if (rawIndex.raw === null) throw new Error(ACCOUNT_CHANGED)
      // 先提交索引（账号存在性的唯一来源）再清凭据：索引写失败时令牌还在，
      // 账号仍可用；反过来先清凭据则会把账号留在无法恢复的「未登录」状态。
      await writeIndex(entries.filter(row => row.id !== target.id))
      try {
        await clearCredential(target.credentialRef)
      } catch {
        let restored = false
        try { await writeCredential(WORKBUDDY_ACCOUNTS_REF, rawIndex.raw); restored = true } catch {}
        logger?.warn?.(`[unified-router] WorkBuddy 账号凭据清理失败${restored ? '，已恢复账号索引，请重试' : '，索引恢复也失败，请检查存储'}。`)
        throw new Error('退出登录失败，请重试')
      }
      forgetPlugin(target.id)
      const changed = invalidateSource(target.id, entries)
      const latest = await readIndex()
      if (latest.state !== 'ok' && latest.state !== 'empty' && latest.state !== 'absent') throw new Error(ACCOUNT_CHANGED)
      if (latest.entries.some(row => row.id === target.id || row.credentialRef === target.credentialRef)) throw new Error(ACCOUNT_CHANGED)
      return changed
    })
    if (catalogChanged) await publishSelectedCatalog()
    signal?.throwIfAborted()
    return { signedIn: false }
  }

  /**
   * 账号开关：启用 / 停用某个 WorkBuddy 账号。
   *
   * 停用只改索引条目的 `enabled`，**不动凭据**——重新启用后无需再次登录。
   * 选号与 429 轮换都按同一判据过滤（`enabled !== false`），所以停用账号
   * 既不会被选中，也不会成为轮换目标。
   */
  const setAccountEnabled = async (payload, signal) => {
    assertProvider(payload)
    if (typeof payload.enabled !== 'boolean') throw new Error('账号开关无效')
    signal?.throwIfAborted()
    if (disposed) throw new Error('请求已结束')
    const { updated, catalogChanged } = await serializeIndex(async () => {
      signal?.throwIfAborted()
      const entries = await mutableAccounts(undefined, true)
      const target = resolveAccount(payload, entries)
      const next = { ...target, enabled: payload.enabled }
      await writeIndex(entries.map(row => row.id === target.id ? next : row))
      const catalogChanged = onAccountToggle(target, next, entries)
      const current = await assertAccountCurrent(next, { enabled: false })
      if ((current.enabled === false) !== (payload.enabled === false)) throw new Error(ACCOUNT_CHANGED)
      return { updated: current, catalogChanged }
    })
    if (catalogChanged) await publishSelectedCatalog()
    signal?.throwIfAborted()
    return { id: updated.id, enabled: updated.enabled !== false, ...(catalogChanged ? { catalogChanged: true } : {}) }
  }

  /**
   * 账号设置：备注（展示名）与「参与自动选号」开关。
   *
   * 与 `setAccountEnabled` 同一判据（停用只改索引条目的 `enabled`，不动凭据），
   * 另允许改展示名 —— 之前 WorkBuddy 账号行没有「管理」表单，备注与开关只能二选一。
   */
  const updateAccount = async (payload, signal) => {
    assertProvider(payload)
    signal?.throwIfAborted()
    if (disposed) throw new Error('请求已结束')
    const patch = object(payload.patch)
    if (patch.nickname !== undefined && (typeof patch.nickname !== 'string' || !patch.nickname.trim() || [...patch.nickname.trim()].length > 80)) {
      throw new Error('账号名称无效')
    }
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') throw new Error('账号开关无效')
    const { updated, catalogChanged } = await serializeIndex(async () => {
      signal?.throwIfAborted()
      const entries = await mutableAccounts(undefined, true)
      const target = resolveAccount(payload, entries)
      const next = {
        ...target,
        ...(patch.nickname !== undefined ? { name: patch.nickname.trim() } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      }
      await writeIndex(entries.map(row => row.id === target.id ? next : row))
      const catalogChanged = onAccountToggle(target, next, entries)
      const current = await assertAccountCurrent(next, { enabled: false })
      if (patch.nickname !== undefined && current.name !== patch.nickname.trim()) throw new Error(ACCOUNT_CHANGED)
      if (patch.enabled !== undefined && (current.enabled === false) !== (patch.enabled === false)) throw new Error(ACCOUNT_CHANGED)
      return { updated: current, catalogChanged }
    })
    if (catalogChanged) await publishSelectedCatalog()
    signal?.throwIfAborted()
    return { id: updated.id, name: updated.name, enabled: updated.enabled !== false, ...(catalogChanged ? { catalogChanged: true } : {}) }
  }

  const checkin = async (payload, signal, statusOnly = false) => {
    assertProvider(payload)
    signal?.throwIfAborted()
    if (disposed) throw new Error('请求已结束')
    const entry = resolveAccount(payload, await accounts())
    if (!statusOnly && entry.enabled === false) throw new Error('账号已停用')
    const dispatchRequest = (send = () => {}) => assertAccountCurrent(entry, { enabled: !statusOnly, run() {
      signal?.throwIfAborted()
      if (disposed) throw new WorkBuddyRequestStopped('请求已结束')
      return send()
    } })
    const { auth, corrupt, unavailable } = await readAccountAuth(entry)
    if (!auth) {
      await dispatchRequest()
      return { outcome: 'failed', credit: null, streak: null, error: unavailable ? 'auth_error' : corrupt ? 'credential_error' : 'not_configured' }
    }
    let result
    let attempted = false
    try {
      const pluginObject = await pluginFor(entry.id)
      if (typeof pluginObject?.auth?.checkin !== 'function') throw new Error('checkin hook missing')
      // plugin 工厂/凭据读取都是异步边界；真正提交签到前再复核账号。
      result = await raceAbort(dispatchRequest(() => pluginObject.auth.checkin(getAuthFor(entry), { waits: [], statusOnly, dispatchRequest,
        onSubmit() { attempted = true },
      })), signal)
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof WorkBuddyRequestStopped) throw error
      await dispatchRequest() // 预检/续期同时失败也不能覆盖取消或停用。
      if (error instanceof CredentialReadUnavailable) {
        return { outcome: 'failed', credit: null, streak: null, unsubmitted: true, error: 'auth_error' }
      }
      // 上游约定：拿到 WorkBuddy 答复的失败以 {outcome} 返回，发不出请求的才抛。
      // 抛出的（离线、超时）同样收成固定码。
      if (attempted && !statusOnly && error?.status === undefined && error?.code === undefined) {
        return { outcome: 'pending', credit: null, streak: null, pendingReason: 'no-response', error: 'checkin_error' }
      }
      return { outcome: 'failed', credit: null, streak: null, error: 'checkin_error', ...(attempted ? {} : { unsubmitted: true }) }
    }
    await dispatchRequest()
    return { ...publicCheckin(result), error: '', ...(result?.unsubmitted === true ? { unsubmitted: true } : {}) }
  }

  // 目录：指定账号优先，否则用第一个已登录（凭据可解析）的账号；
  // 都没有时把 null 交给 hook（返回站点内置清单，不发请求）。
  const collectModels = async (target, auth, publish, signal, generation) => {
    signal?.throwIfAborted()
    if (disposed) throw new Error('请求已结束')
    let listed = null
    let fromAccount = false
    try {
      const pluginObject = await pluginFor(target ? target.id : '')
      if (typeof pluginObject?.provider?.models === 'function') {
        const config = {}
        if (typeof pluginObject.config === 'function') await pluginObject.config(config)
        const provider = object(object(config.provider)[WORKBUDDY_PROVIDER_ID])
        const result = await raceAbort(Promise.resolve(pluginObject.provider.models(provider, { auth: auth ?? null })), signal)
        // hook 返回 {id: entry} 映射；configModels 兜底条目自身不带 id，用键补上。
        if (Array.isArray(result)) {
          listed = result.map(row => ({ ...object(row), id: text(row?.id, 256) })).filter(row => row.id)
          fromAccount = !!auth
        } else if (result && typeof result === 'object') {
          listed = Object.entries(result).map(([id, row]) => ({ id, ...object(row) }))
          fromAccount = !!auth && result !== provider.models
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error
      listed = null
    }
    const siteFallbackModels = () => Object.entries(
      _internal?.configModels ? object(_internal.configModels(object(_internal.SITES)[WORKBUDDY_PROVIDER_ID])) : {},
    ).map(([id, row]) => ({ id, ...object(row) }))
    if (listed === null || listed.length === 0) {
      // 兜底：站点自带清单（configModels），结构与 hook 返回一致（OpenCode 条目映射）。
      // 明确空目录与拉取失败同等处理（不把它当成「站点内置表已空」发布空模型面）：
      // 有旧缓存时下方仍保留旧缓存；没有缓存才展示这份站点内置清单。
      listed = siteFallbackModels()
      fromAccount = false
    }
    let normalized = listed.map(publicModel).filter(Boolean)
    // 远端返回了条目但没有任何一条可解析（畸形/未知结构）：与空目录同判，不发布空模型面。
    if (normalized.length === 0 && fromAccount) {
      listed = siteFallbackModels()
      fromAccount = false
      normalized = listed.map(publicModel).filter(Boolean)
    }
    // 免费档折叠：`<base>-free` 不是独立模型，它是该行的价格事实（见 mergeFreeTierRows）。
    const cacheRows = mergeFreeTierRows(normalized).slice(0, 256)
    // 下线状态只存内存：磁盘继续保存上游原目录，发布视图才过滤。
    const rows = cacheRows.filter(row => !offlineModels.has(row.id))
    fromAccount &&= rows.length > 0
    if (!publish) return { rows, source: fromAccount ? 'remote' : 'fallback' }
    if (generation !== catalogGeneration) throw new WorkBuddyCatalogSuperseded()
    signal?.throwIfAborted()
    const activeId = target?.id ?? null
    if (!fromAccount && activeId && (activeId !== catalogAccount || !catalog.length)) {
      const cached = readCatalogCache(rawConfig.catalogFile, activeId)
      if (cached) {
        // 旧缓存里可能仍有 `<base>-free` 两行（折叠逻辑是后加的）：
        // 读缓存时也过一遍，避免升级后仍显示两个「Hy4 flash」。
        catalog = mergeFreeTierRows(cached.map(({ busyLevel, ...row }) => row)).filter(row => !offlineModels.has(row.id))
        catalogAccount = activeId
        catalogSource = 'cached'
      }
    }
    if (activeId !== catalogAccount || fromAccount || !catalog.length) {
      catalog = rows
      catalogSource = fromAccount ? 'remote' : 'fallback'
    } else if (catalogSource === 'remote') {
      catalogSource = 'cached'
    }
    catalogAccount = activeId
    // 发布先完成；从这里起，展示只消费本轮这份目录和来源，不再读取可变的全局 catalog。
    const snapshot = { rows: catalog, source: catalogSource }
    if (fromAccount && activeId && rows.length) {
      catalogWrites = catalogWrites.then(() => {
        if (!disposed && generation === catalogGeneration) return saveCatalogCache(rawConfig.catalogFile, cacheRows, activeId)
      }).catch(() => {})
      await catalogWrites
    }
    await refreshRouting()
    return snapshot
  }

  const models = async (payload, signal, publishOnly = false) => {
    signal?.throwIfAborted()
    if (typeof payload.accountId === 'string' && payload.accountId) {
      const target = resolveAccount(payload, await accounts())
      const { auth } = await readAccountAuth(target)
      const { rows, source } = await collectModels(target, auth, false, signal)
      return { models: await modelSettings.list(rows), source }
    }
    // 索引本身已按序读取；不要让一个挂起的旧凭据读取挡住下一代次的选号。
    const generation = catalogGeneration
    lifetime.signal.throwIfAborted()
    selectionsPending++
    const target = await raceAbort(firstReadyAccount().finally(() => { selectionsPending-- }), signal)
    signal?.throwIfAborted()
    if (generation !== catalogGeneration) return models(payload, signal, publishOnly)
    if (target?.entry && (store.accounts.get(target.entry.id) !== target.entry.scope || target.entry.permission !== target.entry.scope.permission)) {
      return models(payload, signal, publishOnly)
    }
    const accountId = target?.entry.id ?? null
    let job = catalogJob
    if (!job || job.accountId !== accountId || job.generation !== generation) {
      // 账号集合在队列外也可能已变化；新的来源不依赖旧上游响应。
      if (job && job.accountId !== accountId) catalogGeneration++
      const version = catalogGeneration
      job = { accountId, generation: version }
      job.published = collectModels(target?.entry, target?.auth, true, lifetime.signal, version)
        .finally(() => { if (!job.result && catalogJob === job) catalogJob = null })
      catalogJob = job
    }
    if (!publishOnly && !job.result) {
      job.result = job.published.then(async ({ rows, source }) => {
        const levels = await refreshBusyLevels(target?.entry, rows, lifetime.signal)
        return { models: await modelSettings.list(_internal.attachBusyLevels(rows, levels)), source }
      }).finally(() => { if (catalogJob === job) catalogJob = null })
    }
    try {
      // 启停/删号只等新目录发布，不因非必需的模型负载探针而延迟。
      return await raceAbort(publishOnly ? job.published : job.result, signal)
    } catch (error) {
      if (error instanceof WorkBuddyCatalogSuperseded) return models(payload, signal, publishOnly)
      throw error
    }
  }

  // 已提交的账号写不能因目录暂时失败变成「账号没改」。失败时先发布空的可调用集，
  // 不用上一来源的特有模型顶替；随后宿主目录快照照常重试。
  async function publishSelectedCatalog() {
    try { await models({}, undefined, true) } catch {
      if (!disposed) { await refreshRouting(); logger?.warn?.('[unified-router] WorkBuddy 目录来源暂不可读。') }
    }
  }

  const setEnabled = (payload, signal) => {
    if (typeof payload.enabled !== 'boolean') throw new Error('模型提供方开关无效')
    const next = payload.enabled
    const run = stateWrites.then(async () => {
      signal?.throwIfAborted()
      if (disposed) throw new Error('请求已结束')
      if (enabled !== next) {
        await saveProviderEnabled(stateFile, next)
        enabled = next
        providerGeneration++
      }
      return { enabled }
    })
    stateWrites = run.then(() => {}, () => {})
    return run.then(async result => {
      if (enabled && (!catalog.length || !catalogAccount) && !disposed) await models({ provider: WORKBUDDY_PROVIDER_ID })
      else await refreshRouting()
      return result
    })
  }

  const call = async (method, payload = {}, signal) => {
    if (!WORKBUDDY_METHODS.has(method)) throw new Error('不支持此操作')
    if (disposed) throw new Error('请求已结束')
    if (method === 'workbuddy.snapshot') return snapshot(signal)
    assertProvider(payload)
    if (method === 'workbuddy.login') return login(payload, signal)
    if (method === 'workbuddy.logout') return logout(payload, signal)
    if (method === 'workbuddy.checkin') return checkin(payload, signal)
    if (method === 'workbuddy.setEnabled') return setEnabled(payload, signal)
    if (method === 'workbuddy.setAccountEnabled') return setAccountEnabled(payload, signal)
    if (method === 'workbuddy.updateAccount') return updateAccount(payload, signal)
    if (method === 'workbuddy.models') return models(payload, signal)
    if (WORKBUDDY_MODEL_WRITES.includes(method)) {
      if (!catalog.length) await models(payload, signal)
      const previous = await modelSettings.snapshot()
      const rows = await modelSettings.change(method, payload, () => catalog, signal)
      try {
        await refreshRouting({ strict: true })
      } catch (error) {
        await modelSettings.restore(previous).catch(() => {})
        throw error
      }
      return { models: rows, source: catalogSource }
    }
    throw new Error('不支持此操作')
  }

  return {
    call,
    getLoginUrl: () => pendingLoginUrl,
    // 媒体窄接口（不进 RPC 白名单、不进快照）：媒体 provider 条目经闭包使用，宿主不直接暴露。
    listMediaAccounts,
    fetchMediaCatalog,
    fetchForMediaAccount,
    hasReadyWebAccount,
    searchWeb,
    /** 登记完成（或因未注入回调而跳过）后落定；失败只记诊断，不影响聊天。 */
    mediaReady: () => mediaRegistration,
    async verifyCheckin(accountId, signal) {
      const result = await checkin({ provider: WORKBUDDY_PROVIDER_ID, accountId }, signal, true)
      return { kind: result.outcome === 'done' ? 'already-claimed' : result.outcome, credit: result.credit }
    },
    // 迁移不能把凭据 I/O 失败当成空账号；其它调用保持原来的容错。
    async listCheckinAccounts(signal, { strict = false } = {}) {
      signal?.throwIfAborted()
      const entries = await accounts(undefined, strict)
      const available = await Promise.all(entries.filter(entry => entry.enabled !== false).map(async entry => {
        const { auth } = await readAccountAuth(entry, strict)
        return auth ? { id: entry.id, name: entry.name } : null
      }))
      signal?.throwIfAborted()
      return available.filter(Boolean)
    },
    dispose() {
      if (disposed) return
      disposed = true
      loginGeneration += 1
      for (const active of activeLogins) active.abort()
      activeLogins.clear()
      lifetime.abort()
      pendingLoginUrl = null
      // 媒体条目先注销再清缓存：在途的目录读取随 lifetime 一起中止。
      const released = releaseMedia
      releaseMedia = []
      for (const release of released) { try { release() } catch {} }
      mediaCatalogJobs.clear()
      try { testDeps.onMediaChanged?.() } catch {}
      pluginCache.clear()
      clearRouting()
    },
  }
}
