// 自动化配置持久化：统一管理全局与分渠道的「自动签到」「自动领取奖励」「自动执行完成任务」开关。
// 落盘为 <stateDir>/automation.json（原子写 + 串行队列，权限 0700/0600）。
// 分渠道字段为布尔时覆盖全局；缺省或显式设为 null 时继承全局设置。
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  COT_LOOP_GUARD_DEFAULTS,
  normalizeCotLoopGuardOptions,
  validateCotLoopGuardPatch,
} from './cot-loop-guard/options.js'
import { channelSpec } from './channel-specs.js'
import { decisionModelFor as normalizeDecisionModelFor } from './decision-tool.js'

export { AUTOMATION_METHODS } from './rpc.js'

/** 会触发上游提交的自动化开关。 */
const SUBMIT_FIELDS = ['autoCheckin', 'autoClaimRewards', 'autoCompleteTasks']
/** 分渠道布尔覆盖字段。 */
// `avoidRestrictedRoutes`：选号时跳过「路由检测判定有问题」的账号（Loomy 2.0 按
// `points/by-turn` 的实际模型名判定）。默认开启 —— 已知受限的账号继续被选中只会让每次请求都失败。
// `audioTools` / `videoGeneration`：付费媒体模态的**分渠道显式许可**。与全局硬闸
// 取「与」：全局关 → 全禁；全局开但渠道缺省 → 禁；只有渠道显式 true 才允许。
// 渠道 true 不能绕过全局 false（见 isAudioToolsEnabled / isVideoGenerationEnabled）。
const BOOL_FIELDS = [...SUBMIT_FIELDS, 'cotLoopGuard', 'avoidRestrictedRoutes', 'audioTools', 'videoGeneration', 'webSearch', 'webFetch', 'decision']
/** 付费媒体模态字段：readError / 错型时强制关闭（fail-closed）。 */
const MEDIA_BOOL_FIELDS = ['audioTools', 'videoGeneration']
const MEDIA_MODALITY = { audioTools: 'audio', videoGeneration: 'video' }
const WEB_MODALITY = { webSearch: 'search', webFetch: 'fetch' }
// `quotaIngest` 是全局开关（不分渠道）：向 subusage 推送额度，默认关闭，
// 避免接收端被一次塞入过多卡片。
// `imageGeneration` 是全局工具开关（不分渠道）：所有会生图的渠道共用一个
// `image_generate` 工具，这个开关决定它是否注册；单渠道的「渠道模型开关」
// 仍各自保留（`toolsEnabled`），两者同时成立才把该渠道的模型列进工具。
const GLOBAL_BOOL_FIELDS = [...BOOL_FIELDS, 'preferExpiringQuota', 'lowBalanceRotation', 'raccoonUnifiedModels', 'quotaIngest', 'imageGeneration']
// 已移除的 TRAE 设置项：不读入状态、不公开、不写回，只用于识别旧配置，
// 避免只含这些键的旧文件被当成损坏。
const REMOVED_FIELDS = ['traeMaxMode', 'traeGatewaySignatureEnabled', 'traeGatewayHelios', 'traeGatewayMedusa']
const SAVED_FIELDS = [...GLOBAL_BOOL_FIELDS, ...REMOVED_FIELDS, 'providers', 'routingMode', 'cotLoopGuardOptions']
// 分渠道的默认输出上限（token）：**只在上游没给输出规格时生效**
// （目录 `max_output` 缺失或为 null，如云知声 u2-med / u2-radimed）。
// 上游有值就用上游值，这个设置只补缺，不覆盖真实规格。
const PROVIDER_NUMBER_FIELDS = ['defaultMaxOutput']
const PROVIDER_STRING_FIELDS = ['decisionModel']
export const DEFAULT_MAX_OUTPUT_LIMIT = 10_000_000
const validMaxOutput = value => Number.isSafeInteger(value) && value > 0 && value <= DEFAULT_MAX_OUTPUT_LIMIT
const validDecisionModel = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(value)
// 智能选号模式（全局单选）。'expiring' 与旧布尔 preferExpiringQuota 双向兼容：
// 旧文件只有布尔时读入映射；新写入同时落两字段，旧版本读文件也一致。
export const ROUTING_MODES = Object.freeze(['manual', 'free', 'expiring', 'sticky'])
const routingModeOf = (saved, fallback) => ROUTING_MODES.includes(saved) ? saved
  : saved === true ? 'expiring' : fallback

function sanitizeProviderOverride(raw, provider = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const field of BOOL_FIELDS) {
    if (typeof raw[field] === 'boolean') out[field] = raw[field]
  }
  for (const field of PROVIDER_NUMBER_FIELDS) {
    if (validMaxOutput(raw[field])) out[field] = raw[field]
  }
  for (const field of PROVIDER_STRING_FIELDS) {
    if (!validDecisionModel(raw[field])) continue
    if (field === 'decisionModel' && provider && !normalizeDecisionModelFor(provider, raw[field])) continue
    out[field] = raw[field]
  }
  return out
}

function defaultConfig(defaults) {
  return {
    version: 1,
    autoCheckin: defaults.autoCheckin !== false,
    autoClaimRewards: defaults.autoClaimRewards !== false,
    autoCompleteTasks: defaults.autoCompleteTasks === true,
    cotLoopGuard: defaults.cotLoopGuard !== false,
    avoidRestrictedRoutes: defaults.avoidRestrictedRoutes !== false,
    cotLoopGuardOptions: normalizeCotLoopGuardOptions(defaults.cotLoopGuardOptions, COT_LOOP_GUARD_DEFAULTS),
    preferExpiringQuota: defaults.preferExpiringQuota === true,
    lowBalanceRotation: defaults.lowBalanceRotation !== false,
    raccoonUnifiedModels: defaults.raccoonUnifiedModels === true,
    quotaIngest: defaults.quotaIngest === true,
    imageGeneration: defaults.imageGeneration === true,
    audioTools: defaults.audioTools === true,
    videoGeneration: defaults.videoGeneration === true,
    webSearch: defaults.webSearch === true,
    webFetch: defaults.webFetch === true,
    decision: defaults.decision === true,
    routingMode: routingModeOf(defaults.routingMode, defaults.preferExpiringQuota === true ? 'expiring' : 'manual'),
    providers: {},
  }
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const READ_ERROR = '自动化配置读取失败，请恢复原配置后重试保存。'
// 允许旧配置缺字段、分渠道用 null 继承，但不能把错型的提交策略当作「缺省启用」。
const validSubmitFields = (row, override = false) => isRecord(row) && SUBMIT_FIELDS.every(field =>
  !Object.hasOwn(row, field) || typeof row[field] === 'boolean' || (override && row[field] === null))

function readSavedConfig(file, base, allowMissing = true) {
  if (!file) return base
  const paused = () => ({ ...base, autoCheckin: false, autoClaimRewards: false, autoCompleteTasks: false, lowBalanceRotation: false, quotaIngest: false, imageGeneration: false, audioTools: false, videoGeneration: false, webSearch: false, webFetch: false, decision: false, readError: true })
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    if (!validSubmitFields(saved) || (Object.hasOwn(saved, 'version') && saved.version !== 1)) return paused()
    if (['lowBalanceRotation', 'quotaIngest', 'decision', ...MEDIA_BOOL_FIELDS, ...Object.keys(WEB_MODALITY)].some(key => Object.hasOwn(saved, key) && typeof saved[key] !== 'boolean')) return paused()
    // 空壳或错放的其他 JSON 也不能当成首次安装；合法的部分旧设置仍按字段补默认。
    if (!SAVED_FIELDS.some(field => Object.hasOwn(saved, field))) return paused()
    const providers = {}
    if (Object.hasOwn(saved, 'providers')) {
      if (!isRecord(saved.providers)) return paused()
      for (const [id, entry] of Object.entries(saved.providers)) {
        if (typeof id !== 'string' || !id || id.length > 64 || ['__proto__', 'prototype', 'constructor'].includes(id)) continue
        if (!validSubmitFields(entry, true)) return paused()
        // 付费媒体许可错型按损坏配置处理（null 是合法的「清除覆盖」）。
        if (MEDIA_BOOL_FIELDS.some(field => Object.hasOwn(entry, field) && entry[field] !== null && typeof entry[field] !== 'boolean')) return paused()
        const clean = sanitizeProviderOverride(entry, id)
        if (Object.keys(clean).length) providers[id] = clean
      }
    }
    return {
      version: 1,
      autoCheckin: typeof saved.autoCheckin === 'boolean' ? saved.autoCheckin : base.autoCheckin,
      autoClaimRewards: typeof saved.autoClaimRewards === 'boolean' ? saved.autoClaimRewards : base.autoClaimRewards,
      autoCompleteTasks: typeof saved.autoCompleteTasks === 'boolean' ? saved.autoCompleteTasks : base.autoCompleteTasks,
      cotLoopGuard: typeof saved.cotLoopGuard === 'boolean' ? saved.cotLoopGuard : base.cotLoopGuard,
      avoidRestrictedRoutes: typeof saved.avoidRestrictedRoutes === 'boolean' ? saved.avoidRestrictedRoutes : base.avoidRestrictedRoutes,
      cotLoopGuardOptions: normalizeCotLoopGuardOptions(saved.cotLoopGuardOptions, base.cotLoopGuardOptions),
      // 优先读 routingMode；旧文件只有布尔 preferExpiringQuota 时迁移映射，
      // 旧字段随后由模式派生，保证新旧读者一致。
      routingMode: routingModeOf(saved.routingMode, saved.preferExpiringQuota === true ? 'expiring' : 'manual'),
      preferExpiringQuota: routingModeOf(saved.routingMode, saved.preferExpiringQuota === true ? 'expiring' : 'manual') === 'expiring',
      lowBalanceRotation: saved.lowBalanceRotation ?? base.lowBalanceRotation,
      raccoonUnifiedModels: typeof saved.raccoonUnifiedModels === 'boolean' ? saved.raccoonUnifiedModels : base.raccoonUnifiedModels,
      quotaIngest: typeof saved.quotaIngest === 'boolean' ? saved.quotaIngest : base.quotaIngest,
      imageGeneration: typeof saved.imageGeneration === 'boolean' ? saved.imageGeneration : base.imageGeneration,
      audioTools: typeof saved.audioTools === 'boolean' ? saved.audioTools : base.audioTools,
      videoGeneration: typeof saved.videoGeneration === 'boolean' ? saved.videoGeneration : base.videoGeneration,
      webSearch: typeof saved.webSearch === 'boolean' ? saved.webSearch : base.webSearch,
      webFetch: typeof saved.webFetch === 'boolean' ? saved.webFetch : base.webFetch,
      decision: typeof saved.decision === 'boolean' ? saved.decision : base.decision,
      providers,
    }
  } catch (error) {
    return allowMissing && error?.code === 'ENOENT' ? base : paused()
  }
}

export function publicAutomationConfig(value, allowedProviders = null) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const allow = allowedProviders ? new Set(allowedProviders) : null
  const providers = {}
  if (source.providers && typeof source.providers === 'object' && !Array.isArray(source.providers)) {
    for (const [id, entry] of Object.entries(source.providers)) {
      if (typeof id !== 'string' || !id || id.length > 64) continue
      if (allow && !allow.has(id)) continue
      const clean = sanitizeProviderOverride(entry, id)
      if (clean.decisionModel && channelSpec(id)?.capabilities?.decision !== true) delete clean.decisionModel
      if (Object.keys(clean).length) providers[id] = clean
    }
  }
  return {
    ...(source.readError === true ? { readError: true } : {}),
    autoCheckin: source.autoCheckin !== false,
    autoClaimRewards: source.autoClaimRewards !== false,
    autoCompleteTasks: source.autoCompleteTasks === true,
    cotLoopGuard: source.cotLoopGuard !== false,
    avoidRestrictedRoutes: source.avoidRestrictedRoutes !== false,
    cotLoopGuardOptions: normalizeCotLoopGuardOptions(source.cotLoopGuardOptions, COT_LOOP_GUARD_DEFAULTS),
    routingMode: routingModeOf(source.routingMode, source.preferExpiringQuota === true ? 'expiring' : 'manual'),
    preferExpiringQuota: routingModeOf(source.routingMode, source.preferExpiringQuota === true ? 'expiring' : 'manual') === 'expiring',
    lowBalanceRotation: source.readError !== true && source.lowBalanceRotation !== false,
    raccoonUnifiedModels: source.raccoonUnifiedModels === true,
    quotaIngest: source.quotaIngest === true,
    imageGeneration: source.readError !== true && source.imageGeneration === true,
    // 付费媒体 fail-closed：读取失败时一律关闭，不继承任何旧值。
    audioTools: source.readError !== true && source.audioTools === true,
    videoGeneration: source.readError !== true && source.videoGeneration === true,
    webSearch: source.readError !== true && source.webSearch === true,
    webFetch: source.readError !== true && source.webFetch === true,
    decision: source.readError !== true && source.decision === true,
    providers,
  }
}

export function createAutomationSettings({ file, defaults = {}, allowedProviders = () => [], onChange, familyOwner = id => id,
  // 渠道媒体能力声明（纯数据，来自 channel-specs 的 capabilities.media）。
  // 测试可注入 fixture；生产读唯一事实源。写入媒体许可前校验渠道确实声明了对应模态。
  mediaCapabilityOf = id => channelSpec(id)?.capabilities?.media } = {}) {
  const base = defaultConfig(defaults)
  let state = readSavedConfig(file, base)
  let queue = Promise.resolve()

  async function persist(next) {
    if (!file) return
    const temporary = file + '.' + randomUUID() + '.tmp'
    try {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      await writeFile(temporary, JSON.stringify(next), { mode: 0o600 })
      await rename(temporary, file)
    } catch {
      throw new Error('自动化配置保存失败。')
    } finally {
      await unlink(temporary).catch(() => {})
    }
  }

  function effective(field, provider) {
    if (!BOOL_FIELDS.includes(field)) return false
    if (typeof provider === 'string' && Object.hasOwn(state.providers, provider)) {
      const override = state.providers[provider]?.[field]
      if (typeof override === 'boolean') return override
    }
    if (typeof provider === 'string') {
      const owner = typeof familyOwner === 'function' ? familyOwner(provider) : provider
      if (owner && owner !== provider && Object.hasOwn(state.providers, owner)) {
        const inherited = state.providers[owner]?.[field]
        if (typeof inherited === 'boolean') return inherited
      }
    }
    return state[field] === true
  }

  // 付费媒体双闸：全局硬闸 × 渠道**显式**许可。不复用 effective()（那是「渠道覆盖全局」，
  // 会让渠道 true 绕过全局 false，且继承 true 可能把仅保存 Key 的新渠道误纳入付费候选）。
  // 渠道缺省 / null / false 一律视为未授权；不做家族继承（媒体能力按渠道独立声明）。
  function mediaEnabled(field, provider) {
    if (state.readError === true) return false
    if (state[field] !== true) return false
    if (typeof provider !== 'string' || !provider) return false
    return state.providers?.[provider]?.[field] === true
  }

  function snapshot() {
    const allowed = typeof allowedProviders === 'function' ? allowedProviders() : allowedProviders
    return publicAutomationConfig(state, allowed?.length ? allowed : null)
  }

  function update(patch = {}) {
    const task = queue.then(async () => {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new Error('自动化设置无效')
      }
      const allowed = new Set(typeof allowedProviders === 'function' ? allowedProviders() : allowedProviders)
      // 不能用临时的全关状态覆盖用户原件。只有重新读到合法文件，才合并这次显式修改；
      // 即使修复后，验证或写盘未成功也不解锁调度。故障后的 ENOENT 不能当成首次安装。
      const current = state.readError ? readSavedConfig(file, base, false) : state
      if (current.readError) throw new Error(READ_ERROR)
      const next = {
        ...current,
        providers: { ...current.providers },
      }
      if (patch.provider !== undefined) {
        if (patch.preferExpiringQuota !== undefined) throw new Error('额度优先是全局设置')
        if (patch.routingMode !== undefined) throw new Error('选号模式是全局设置')
        if (patch.lowBalanceRotation !== undefined) throw new Error('低余额自动换号是全局设置')
        if (patch.quotaIngest !== undefined) throw new Error('额度推送是全局设置')
        if (patch.cotLoopGuardOptions !== undefined) throw new Error('思考循环保护参数是全局设置')
        if (typeof patch.provider !== 'string' || !patch.provider || (allowed.size && !allowed.has(patch.provider))) {
          throw new Error('不支持此渠道')
        }
        const entry = { ...(next.providers[patch.provider] ?? {}) }
        let touched = false
        for (const field of BOOL_FIELDS) {
          if (patch[field] === undefined) continue
          // 媒体许可只能写给已注册且声明了对应模态的渠道；不支持模态的 patch 拒绝。
          if (MEDIA_MODALITY[field] && mediaCapabilityOf?.(patch.provider)?.[MEDIA_MODALITY[field]] !== true) {
            throw new Error('该渠道不支持此媒体能力')
          }
          if (WEB_MODALITY[field] && (mediaCapabilityOf?.(patch.provider)?.web ?? channelSpec(patch.provider)?.capabilities?.web)?.[WEB_MODALITY[field]] !== true) {
            throw new Error('该渠道不支持此网页能力')
          }
          if (field === 'decision' && channelSpec(patch.provider)?.capabilities?.decision !== true) {
            throw new Error('该渠道不支持结构化决策')
          }
          touched = true
          if (patch[field] === null) delete entry[field]
          else if (typeof patch[field] === 'boolean') entry[field] = patch[field]
          else throw new Error('自动化开关无效')
        }
        // 默认输出上限：null 清除（回到上游规格/通用推导），正整数写入。
        for (const field of PROVIDER_NUMBER_FIELDS) {
          if (patch[field] === undefined) continue
          touched = true
          if (patch[field] === null) delete entry[field]
          else if (validMaxOutput(patch[field])) entry[field] = patch[field]
          else throw new Error('输出上限无效')
        }
        for (const field of PROVIDER_STRING_FIELDS) {
          if (patch[field] === undefined) continue
          if (field === 'decisionModel' && channelSpec(patch.provider)?.capabilities?.decision !== true) {
            throw new Error('该渠道不支持结构化决策')
          }
          touched = true
          if (patch[field] === null) delete entry[field]
          else if (validDecisionModel(patch[field]) && (field !== 'decisionModel' || normalizeDecisionModelFor(patch.provider, patch[field]))) entry[field] = patch[field]
          else throw new Error('决策模型无效')
        }
        if (!touched) throw new Error('自动化设置无效')
        if (Object.keys(entry).length) next.providers[patch.provider] = entry
        else delete next.providers[patch.provider]
      } else {
        let touched = false
        if (patch.routingMode !== undefined) {
          if (!ROUTING_MODES.includes(patch.routingMode)) throw new Error('选号模式无效')
          next.routingMode = patch.routingMode
          next.preferExpiringQuota = patch.routingMode === 'expiring'
          touched = true
        }
        if (patch.cotLoopGuardOptions !== undefined) {
          touched = true
          if (patch.cotLoopGuardOptions === null) {
            next.cotLoopGuardOptions = { ...COT_LOOP_GUARD_DEFAULTS }
          } else {
            const validated = validateCotLoopGuardPatch(patch.cotLoopGuardOptions, next.cotLoopGuardOptions)
            if (!validated.ok) throw new Error(validated.error)
            next.cotLoopGuardOptions = validated.value
          }
        }
        for (const field of GLOBAL_BOOL_FIELDS) {
          if (patch[field] === undefined) continue
          touched = true
          if (typeof patch[field] !== 'boolean') throw new Error('自动化开关无效')
          next[field] = patch[field]
          // 旧布尔开关与 routingMode 双向同步：开启 = 临期优先；
          // 关闭只把「临期优先」降回手动，不推翻 free / sticky 等其它模式。
          if (field === 'preferExpiringQuota') {
            if (patch[field] === true) next.routingMode = 'expiring'
            else if (next.routingMode === 'expiring') next.routingMode = 'manual'
          }
        }
        if (!touched) throw new Error('自动化设置无效')
      }
      await persist(next)
      state = next
      const out = snapshot()
      await onChange?.(out, patch)
      return out
    })
    queue = task.catch(() => {})
    return task
  }

  return {
    snapshot,
    update,
    isAutoCheckinEnabled: provider => effective('autoCheckin', provider),
    isAutoClaimRewardsEnabled: provider => effective('autoClaimRewards', provider),
    isAutoCompleteTasksEnabled: provider => effective('autoCompleteTasks', provider),
    isCotLoopGuardEnabled: provider => effective('cotLoopGuard', provider),
    /** 选号时是否跳过路由检测判定有问题的账号（Loomy 2.0 提供该判定）。 */
    isAvoidRestrictedRoutesEnabled: provider => effective('avoidRestrictedRoutes', provider),
    cotLoopGuardOptions: () => ({ ...state.cotLoopGuardOptions }),
    isQuotaIngestEnabled: () => state.quotaIngest === true,
    /** 全局图像生成工具开关（所有会生图的渠道共用一个 `image_generate`）。 */
    isImageGenerationEnabled: () => state.readError !== true && state.imageGeneration === true,
    /** 音频工具双闸：全局 audioTools × 渠道显式许可。缺省 / 读取失败一律关闭。 */
    isAudioToolsEnabled: provider => mediaEnabled('audioTools', provider),
    /** 视频生成双闸：全局 videoGeneration × 渠道显式许可。缺省 / 读取失败一律关闭。 */
    isVideoGenerationEnabled: provider => mediaEnabled('videoGeneration', provider),
    isWebSearchEnabled: provider => effective('webSearch', provider),
    isWebFetchEnabled: provider => effective('webFetch', provider),
    isDecisionEnabled: provider => effective('decision', provider),
    decisionModelFor: provider => {
      const value = state.providers?.[provider]?.decisionModel
      return validDecisionModel(value) && normalizeDecisionModelFor(provider, value) ? value : undefined
    },
    isQuotaPriorityEnabled: () => state.preferExpiringQuota === true,
    isLowBalanceRotationEnabled: () => state.lowBalanceRotation === true,
    routingMode: () => state.routingMode,
    /**
     * 某渠道的默认输出上限（token）：**仅在上游缺输出规格时使用**。
     * 未设置返回 undefined（调用方回落到上游规格与通用推导）。
     */
    defaultMaxOutputFor: provider => {
      if (typeof provider !== 'string' || !provider) return undefined
      const value = state.providers?.[provider]?.defaultMaxOutput
      return validMaxOutput(value) ? value : undefined
    },
    isRaccoonUnifiedModels: () => state.raccoonUnifiedModels === true,
  }
}
