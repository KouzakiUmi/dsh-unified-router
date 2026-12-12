// 向 subusage 插件（`ctx.get('subUsage').ingest()`）推送本插件的额度。
//
// 契约见 dsh-subusage 的 docs/ingest-handoff.md 与 lib/ingest.js 的
// parseIngestPayload（实现比文档权威）：推送方负责取数与形状，subusage 只做
// 校验、持久化与展示。这里只把宿主已采集的公开快照翻译成 QuotaEntry 元素
// （`type: 'amount' | 'window'`），不新增任何上游请求。
//
// **按渠道拆源**：每个渠道一张卡（`source = unified-router-<provider>`，
// 卡标题 = 渠道名），条目才是账号名。全部挤在一张卡里会让接收端无法识别
// provider，只看到一串账号名。
//
// 覆盖：账号池渠道（`credits.balances`）、商汤（`plan.snapshot` 的 `quota.pools`）、
// 自管多账号渠道（`managed.snapshot`）、WorkBuddy（`workbuddy.snapshot` 的额度窗口）、
// API Key 渠道（`apikey.snapshot` 的 `quota` / `balance`）。
//
// 三条硬约束：
// 1. **时间用数据时间，不用推送时间**：`receivedAt` 取该卡保留项里最旧的数据时间，
//    `resetsAt` 由数据时间 + `resetInMs`（或上游绝对 `resetAt`）推出。
// 2. **0 是合法值**：控制台明确余额 0 要如实报，不能被 API 余额顶掉。
// 3. **条数有上限**（接收端最多 16 个窗口、40 个其他元素）：超出截断并报
//    `coverage: 'partial'`，不静默丢。
import { CHANNEL_SPECS, REGISTERED_CHANNEL_SPECS, channelSpec, familyOwnerOf } from './channel-specs.js'
import { miniMaxQuotaView } from './channel-contract.js'
import { familyModeKey, packQuotaAccounts, quotaFamilyMode, quotaProviderEnabled, quotaSnapshotKey, snapshotValue } from './quota-channel-state.js'

/** source 前缀（每张卡是 `unified-router-<provider>`）。 */
export const QUOTA_INGEST_PREFIX = 'unified-router'
/** 展示名（单源兼容用）。 */
export const QUOTA_INGEST_LABEL = 'Unified Router'
/** 推送有效期：与宿主快照采集周期同量级，过期只标 stale。 */
export const QUOTA_INGEST_TTL_MS = 10 * 60_000
const MAX_WINDOWS = 16
const MAX_EXTRAS = 40
const API_WINDOW_LABELS = {
  'weekly-points': '周积分', 'window-points': '5 小时积分', 'monthly-credits': '月度 Credit',
  'monthly-tokens': '月度 Token', 'window-credits': '5 小时 Credit', 'pack-credits': '积分包 Credit',
  'window-percent': '5 小时额度', 'weekly-percent': '周额度', 'monthly-percent': '月度额度', 'pack-percent': '积分包额度',
  'weekly-requests': '每周请求数', 'window-requests': '5 小时请求数',
}
const GIFT_UNITS = { TOKEN: 'Token', HOUR: '小时', HOURS: '小时', DURATION: '小时', CHAR: '字', CHARS: '字', CHARACTER: '字', CREDIT: '积分', CREDITS: '积分' }
/** 接收端单条 64KiB；留一点余量后逐步丢尾。 */
const MAX_PAYLOAD_BYTES = 60_000

/** QuotaEntry 的 `amount.unitKind` 白名单：cash / credit / token / quota。 */
function unitKindOf(unit) {
  const text = String(unit ?? '').trim().toLowerCase()
  if (!text) return 'quota'
  if (text.includes('积分') || text === 'credit' || text === 'credits') return 'credit'
  if (text.includes('token')) return 'token'
  if (text.includes('元') || text === 'cny' || text === 'usd' || text === 'rmb') return 'cash'
  return 'quota'
}

/** 快照条目的采集时间（毫秒）；测试里直接给 value 时没有。 */
function atOf(entry) {
  const at = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry.at : undefined
  return typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : undefined
}

/** 有限数才收（0 合法；NaN / Infinity / 字符串不收）。 */
const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null

/** 原始百分比（未做展示取整）：`status` 判定必须用原始值，避免取整造假限流。 */
function rawPercent(id, used, limit, remaining) {
  if (String(id ?? '').endsWith('-percent')) return finite(used)
  const l = finite(limit)
  let u = finite(used)
  if (u === null) {
    // 上游只给 remaining（如 Agnes 的 `used: null, limit: 10, remaining: 5`）。
    const r = finite(remaining)
    if (l !== null && l > 0 && r !== null) u = l - r
  }
  if (l === null || l <= 0 || u === null || u < 0) return null
  return (u / l) * 100
}

/**
 * 百分比保留一位小数：非 100 的值绝不抬到 100%，接收端把 100% 判为
 * 「已耗尽 / blocked」——那是错误的状态翻转。
 */
function roundPercent(value) {
  if (value >= 100) return 100
  return Math.min(99.9, Math.max(0, Math.round(value * 10) / 10))
}

/** 接收端秘密闸门会整条拒绝含令牌形态的文本：所有自由文本先兜底成渠道名。 */
function safeLabel(value, fallback) {
  const text = String(value ?? '').trim().slice(0, 64)
  if (!text || /Bearer|sk-|eyJ|gh[pousr]_|github_pat_|xox[baprs]-|AKIA[0-9A-Z]{16}|cog_|devin-session-token/i.test(text)) return fallback
  return text
}

/**
 * 稳定短 ID：账号 id 可能很长（历史/手改状态无长度上限），原样进 id 会撑爆
 * 接收端的 64KiB 上限并让整源被拒。djb2 足够做展示用去重，且同输入恒定。
 */
function shortId(value) {
  const text = String(value ?? '')
  let hash = 5381
  for (let index = 0; index < text.length; index++) hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0
  return hash.toString(36)
}

/** 一个渠道的收集器：条目、每条的数据时间、stale 与截断标记。 */
function createCollector(now, resources) {
  const quotas = []
  const itemAts = []
  let stale = false
  // 当前账号的池归属：接收端按 `poolLabel` 分池，同名账号必须可区分。
  let pool
  let poolLabel
  const add = (item, dataAt) => {
    if (pool) item.pool = pool
    if (poolLabel) item.poolLabel = poolLabel
    // 窗口属于可独立耗尽的预算维度：不标 independent 会让「某个窗口用尽」
    // 被当成整张卡耗尽。
    if (item.type === 'window' && pool) item.poolScope = 'independent'
    item.order = quotas.length
    quotas.push(item)
    itemAts.push(Number.isFinite(dataAt) ? dataAt : undefined)
  }
  const read = key => {
    const entry = resources[key]
    if (entry && typeof entry === 'object' && entry.stale === true) stale = true
    return { value: snapshotValue(entry), at: atOf(entry) }
  }
  const setPool = (nextPool, nextLabel) => {
    pool = nextPool
    poolLabel = nextLabel
  }
  // 采样时间随 itemAts 进入 receivedAt；接收端没有金额元素的 updatedAt 字段。
  const pushAmount = (id, label, value, unit, dataAt, role = 'balance', metadata) => {
    const amount = finite(value)
    if (amount === null || amount < 0) return
    add({
      id,
      type: 'amount',
      role,
      label,
      ...metadata,
      // 单位只在来源明确时写：控制台余额没有单位字段，不能借 API 的 USD/CNY。
      amount: { value: amount, ...(unit ? { unit, unitKind: unitKindOf(unit) } : { unitKind: 'quota' }) },
    }, dataAt)
  }
  // `rawId` 是上游原始窗口 id（如 `monthly-percent`）：输出 id 已哈希，不能拿它判类型。
  const pushWindow = (id, label, used, limit, resetInMs, dataAt, remaining, rawId) => {
    const raw = rawPercent(rawId ?? id, used, limit, remaining)
    if (raw === null) return
    add({
      id,
      type: 'window',
      period: 'period',
      label,
      percent: roundPercent(raw),
      // 接收端只对显式 `rate-limited` 标限流；用原始值判定，取整不会造假限流。
      ...(raw >= 100 ? { status: 'rate-limited' } : {}),
      // 没有数据时间就不写 resetsAt：用 now 会让重置时间随每次推送后移。
      ...(Number.isSafeInteger(resetInMs) && resetInMs > 0 && Number.isFinite(dataAt)
        ? { resetsAt: new Date(dataAt + Math.min(resetInMs, 40 * 86400000)).toISOString() } : {}),
    }, dataAt)
  }
  const finish = spec => {
    // 截断前把 amount 提到前面（余额比窗口重要），同类型保持原有顺序。
    const ranked = quotas
      .map((item, index) => ({ item, at: itemAts[index] }))
      .sort((a, b) => (a.item.type === 'amount' ? 0 : 1) - (b.item.type === 'amount' ? 0 : 1))
    let windows = 0, extras = 0
    const kept = ranked.filter(({ item }) => item.type === 'window' ? ++windows <= MAX_WINDOWS : ++extras <= MAX_EXTRAS)
    if (!kept.length) return undefined
    const items = kept.map(entry => entry.item)
    // receivedAt 取保留项里**最旧**的数据时间：一条新快照不能把整批旧数据洗成 fresh。
    const dataTime = () => {
      const times = kept.map(entry => entry.at).filter(value => Number.isFinite(value))
      return times.length ? Math.min(...times) : now()
    }
    const payload = {
      source: `${QUOTA_INGEST_PREFIX}-${spec.id}`,
      label: spec.title,
      state: 'ok',
      coverage: stale || kept.length < ranked.length ? 'partial' : 'complete',
      quotas: items,
      ttlMs: QUOTA_INGEST_TTL_MS,
      receivedAt: dataTime(),
    }
    // 接收端单条上限 64KiB：超了就逐步丢尾部条目并标 partial。
    while (items.length && Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_PAYLOAD_BYTES) {
      items.pop()
      kept.pop()
      payload.coverage = 'partial'
      payload.receivedAt = dataTime()
    }
    return items.length ? payload : undefined
  }
  return { add, read, pushAmount, pushWindow, finish, setPool, markStale: () => { stale = true } }
}

/**
 * 参与推送的快照资源键（`settingsResourceKey(method, provider)` 形状）。
 * 由渠道规格表派生，不写渠道名清单。
 */
export function quotaIngestResourceKeys() {
  const keys = new Set()
  for (const spec of REGISTERED_CHANNEL_SPECS) {
    if (spec.capabilities.offlineTest) continue
    keys.add(quotaSnapshotKey(spec))
    if (spec.kind === 'pack') keys.add('provider.status')
    if (spec.capabilities.unifiedModels) { keys.add(`${spec.id}/account.list`); keys.add(familyModeKey) }
  }
  return [...keys]
}

/** 撤的是接收端展示卡，不清理本地历史。只有已停服、非 stale 的明确关闭/合并或已确认空表可撤。 */
export function quotaIngestSourcesToRevoke(resources = {}) {
  return CHANNEL_SPECS.filter(spec => {
    if (spec.capabilities.offlineTest) return false
    if (spec.registered === false || quotaProviderEnabled(resources, spec, { freshOnly: true }) === false) return true
    const owner = familyOwnerOf(spec.id)
    if (spec.kind === 'pack' && channelSpec(owner)?.capabilities.unifiedModels) {
      const mode = quotaFamilyMode(resources, owner, { freshOnly: true })
      if (mode === true && spec.id !== owner) return true
      // 从旧版单卡迁移：单池内已没有本面的账号时不能继续挂着以前合计了两面的旧值。
      const { completeList, side } = packQuotaAccounts(resources, spec)
      if (mode === false && completeList && !side.length) return true
    }
    const entry = resources[quotaSnapshotKey(spec)], value = snapshotValue(entry)
    return ['pack', 'managed', 'workbuddy'].includes(spec.kind) && entry?.stale !== true && Array.isArray(value?.accounts) && !value.accounts.length
      && (spec.kind !== 'workbuddy' || value.accountsEmptyConfirmed === true)
  }).map(spec => `${QUOTA_INGEST_PREFIX}-${spec.id}`)
}

// 接收端 window 强制要求有限的已用百分比。不能把「不限量」编码成 0% 已用，也不能把缺窗编成已耗尽。
function pushManagedPeriod(collector, prefix, window, usedPercent, dataAt) {
  const label = safeLabel(window.name, '套餐窗口'), id = `${prefix}:window:${window.period}:${shortId(label)}`
  const models = Array.isArray(window.models) ? window.models.map(m => safeLabel(m, '')).filter(Boolean) : []
  const scope = models.join(' / ').slice(0, 120)
  if (window.unlimited === true) {
    collector.add({ id, type: 'status', label, value: `${label}：不限量${scope ? ' · ' + scope : ''}` }, dataAt)
  } else if (Number.isFinite(usedPercent) && usedPercent >= 0 && usedPercent <= 100) {
    const reset = typeof window.resetsAt === 'string' ? Date.parse(window.resetsAt) : NaN
    collector.add({ id, type: 'window', period: window.period, label, percent: roundPercent(usedPercent),
      ...(scope ? { scope } : {}), ...(usedPercent >= 100 ? { status: 'rate-limited' } : {}),
      ...(Number.isFinite(reset) ? { resetsAt: new Date(reset).toISOString() } : {}) }, dataAt)
  } else collector.markStale() // 其余项仍可推，覆盖率降为 partial。
}

function pushManagedAccount(collector, spec, account, dataAt, now) {
  const prefix = `unified-router:${spec.id}:${shortId(account.id)}`
  if (spec.capabilities.quotaPolicy !== 'plan-windows') {
    collector.pushAmount(prefix, '余额', account.balance, account.unit, dataAt)
    for (const w of Array.isArray(account.windows) ? account.windows : []) {
      // 账号总额、积分包及其构成不是第二套独立的套餐限额；新自管规格显式声明主窗即可接入。
      if (w?.quotaRole !== 'primary' || !['5h', '7d'].includes(w.period)) continue
      const raw = finite(w.used) ?? rawPercent('', w.amount, w.limit, w.balance ?? w.remaining)
      pushManagedPeriod(collector, prefix, w, raw, dataAt)
    }
    return
  }
  const { windows, credits: { total, free, purchased, checkin }, state, partial } = miniMaxQuotaView(account, '', now())
  for (const w of windows) pushManagedPeriod(collector, prefix, w, w.remaining === null ? null : 100 - w.remaining, dataAt)
  if (partial || state === 'unknown') collector.markStale()
  if (state === 'no-plan') collector.add({ id: `${prefix}:plan-status`, type: 'status', value: '未订阅套餐' }, dataAt)

  // 每窗只报一次，scope 说明该预算覆盖的模型；辅助钱包不是所有模型通用余额。
  // 分项/合计即使都有数字也不能相加。只有来源确证的分项用结构金额；只知总额时用账号说明。
  const auxiliary = { aggregation: { balance: 'forbid' } }
  collector.pushAmount(`${prefix}:free`, '赠送积分 · 适用范围未核实', free, '积分', dataAt, 'bonus', auxiliary)
  collector.pushAmount(`${prefix}:purchased`, '已购积分 · 账号', purchased, '积分', dataAt, 'wallet', auxiliary)
  collector.pushAmount(`${prefix}:checkin`, '签到赠分 · M3.1-Flash 可用', checkin, '积分', dataAt, 'bonus',
    { ...auxiliary, ...(free !== null ? { componentOf: `${prefix}:free` } : {}) })
  if (total !== null && !(free !== null && purchased !== null && total === free + purchased)) {
    collector.add({ type: 'note', id: `${prefix}:credit-total`, label: '积分合计，适用范围未核实', value: `${total} 积分` }, dataAt)
  }
}

/**
 * 把宿主快照翻译成**按渠道拆分**的 ingest 载荷数组（每渠道一张卡）。
 *
 * @param resources 键为 `settingsResourceKey(method, provider)` 的对象
 * @param options.now 时间源（测试注入）
 */
export function buildQuotaIngestPayloads(resources = {}, { now = Date.now } = {}) {
  const payloads = []
  for (const spec of REGISTERED_CHANNEL_SPECS) {
    if (spec.capabilities.offlineTest) continue
    if (quotaProviderEnabled(resources, spec) === false) continue
    const owner = familyOwnerOf(spec.id)
    const family = spec.kind === 'pack' && channelSpec(owner)?.capabilities.unifiedModels
    const unified = family && quotaFamilyMode(resources, owner) === true
    if (unified && spec.id !== owner) continue
    const collector = createCollector(now, resources)
    const { add, read, pushAmount, pushWindow, finish, setPool, markStale } = collector
    if (spec.kind === 'pack') {
      read('provider.status') // 状态读取陈旧时不覆盖为完整的新卡。
      const { value: snapshot, at } = read(quotaSnapshotKey(spec))
      let accounts = Array.isArray(snapshot?.accounts) ? snapshot.accounts : []
      if (family) {
        read(`${owner}/account.list`); read(familyModeKey)
        // 历史单卡的 source 名保留；订阅子面的余额从同一账号池可靠分配，不虚构第二份账号池。
        accounts = packQuotaAccounts(resources, spec).rows.filter(row => row.balance).map(({ account, balance }) =>
          ({ ...balance, accountId: account.id, nickname: account.nickname || balance.nickname }))
      }
      for (const account of accounts) {
        if (account?.error) markStale()
        setPool(`${spec.id}:${shortId(account.accountId)}`, safeLabel(account?.nickname, spec.title))
        const dataAt = finite(account?.updatedAt) ?? at
        pushAmount(`unified-router:${spec.id}:${shortId(account.accountId)}`,
          '余额', account?.balance?.total ?? account?.total, '积分', dataAt)
      }
    } else if (spec.kind === 'plan') {
      const { value: snapshot, at } = read(`${spec.id}/plan.snapshot`)
      const quota = snapshot?.quota
      // `needs-console` 是「没配控制台会话」而非读取失败：不算 partial。
      if (quota && quota.status !== 'ready' && quota.status !== 'needs-console') markStale()
      if (quota?.status === 'ready' && Array.isArray(quota.pools)) {
        const dataAt = finite(quota.updatedAt) ?? finite(snapshot?.updatedAt) ?? at
        for (const poolRow of quota.pools) {
          const label = safeLabel(poolRow?.name, spec.title)
          setPool(`${spec.id}:${shortId(label)}`, label)
          const pushPoolWindow = (kind, period) => {
            const window = poolRow?.[kind]
            const raw = rawPercent(`pool:${kind}`, undefined, window?.limit, window?.remaining)
            if (raw === null) return
            const resetAt = Number.isFinite(window?.resetAt) ? window.resetAt * 1000 : undefined
            add({
              id: `unified-router:${spec.id}:${kind}:${shortId(label)}`,
              type: 'window',
              period,
              label: period === '5h' ? '5 小时积分' : '7 天积分',
              percent: roundPercent(raw),
              ...(raw >= 100 ? { status: 'rate-limited' } : {}),
              ...(resetAt !== undefined ? { resetsAt: new Date(resetAt).toISOString() } : {}),
            }, dataAt)
          }
          pushPoolWindow('window5h', '5h')
          pushPoolWindow('window7d', '7d')
          pushAmount(`unified-router:${spec.id}:grant:${shortId(label)}`, '赠送',
            poolRow?.grantBalance, '积分', dataAt, 'bonus')
        }
        if (typeof quota.plan === 'string' && quota.plan) {
          setPool(undefined, undefined)
          add({ id: `unified-router:${spec.id}:plan`, type: 'plan', value: safeLabel(quota.plan, spec.title), label: spec.title }, dataAt)
        }
      }
    } else if (spec.kind === 'managed') {
      const { value: snapshot, at } = read(`${spec.id}/managed.snapshot`)
      const accounts = Array.isArray(snapshot?.accounts) ? snapshot.accounts : []
      for (const account of accounts) {
        if (!account || typeof account !== 'object') continue
        if (account?.error) markStale()
        setPool(`${spec.id}:${shortId(account.id)}`, safeLabel(account?.name, spec.title))
        const dataAt = finite(account?.updatedAt) ?? at
        pushManagedAccount(collector, spec, account, dataAt, now)
      }
    } else if (spec.kind === 'workbuddy') {
      const { value: snapshot, at } = read('workbuddy/workbuddy.snapshot')
      const accounts = Array.isArray(snapshot?.accounts) ? snapshot.accounts : []
      for (const account of accounts) {
        if (account?.error) markStale()
        setPool(`workbuddy:${shortId(account.id)}`, safeLabel(account?.name, 'WorkBuddy'))
        const dataAt = finite(account?.updatedAt) ?? at
        for (const window of Array.isArray(account?.windows) ? account.windows : []) {
          // 参考窗口（Credits / Extra credits）不代表账号是否受限，只有 Total credits
          // 等主窗口可触发 rate-limited；避免接收端把参考包耗尽显示成整个账号受限。
          if (window?.aside === true) continue
          // WorkBuddy 的 used 已经是百分比；绝对已用量是 amount。
          const raw = finite(window?.used) ?? rawPercent('', window?.amount, window?.limit, window?.balance)
          if (raw === null || raw < 0) continue
          const resetsAt = typeof window?.resetsAt === 'string' && Number.isFinite(Date.parse(window.resetsAt))
            ? new Date(window.resetsAt).toISOString() : undefined
          add({
            id: `unified-router:workbuddy:${shortId(account.id)}:${shortId(window?.name)}`,
            type: 'window',
            period: 'period',
            label: safeLabel(window?.name, '窗口'),
            percent: roundPercent(raw),
            ...(raw >= 100 ? { status: 'rate-limited' } : {}),
            ...(resetsAt ? { resetsAt } : {}),
          }, dataAt)
        }
      }
    } else if (spec.kind === 'apikey') {
      const { value: snapshot, at } = read(`${spec.id}/apikey.snapshot`)
      const quota = snapshot?.quota
      const apiBalance = snapshot?.balance
      setPool(spec.id, spec.title)
      if (snapshot?.catalogError) markStale()
      if (quota && quota.status !== 'ready' && quota.status !== 'needs-console') markStale()
      const dataAt = finite(quota?.updatedAt) ?? finite(apiBalance?.updatedAt) ?? at
      if (quota?.status === 'ready') {
        for (const window of Array.isArray(quota.windows) ? quota.windows : []) {
          const label = API_WINDOW_LABELS[window?.id] ?? safeLabel(window?.id, '额度窗口')
          pushWindow(`unified-router:${spec.id}:window:${shortId(window?.id)}`, label,
            window?.used, window?.limit, window?.resetInMs, dataAt, window?.remaining, window?.id)
        }
        for (const gift of Array.isArray(quota.gifts) ? quota.gifts : []) {
          const limit = finite(gift?.limit), used = finite(gift?.used), remaining = finite(gift?.remaining)
          const value = remaining ?? (limit !== null && used !== null ? Math.max(0, limit - used) : null)
          const rawUnit = String(gift?.unit ?? '').trim()
          const unit = GIFT_UNITS[rawUnit.toUpperCase()] ?? rawUnit
          pushAmount(`unified-router:${spec.id}:gift:${shortId(gift?.modelId)}`,
            `${safeLabel(gift?.modelId, '模型')} 赠送`, value, unit, dataAt, 'bonus')
        }
      }
      // 控制台余额优先（明确 0 也如实报）；没有控制台余额时退回 API 余额，
      // 无限额度不编造。控制台投影没有单位字段，不借 API 的 USD/CNY。
      const consoleBalance = finite(quota?.balance)
      if (consoleBalance !== null && consoleBalance >= 0) {
        pushAmount(`unified-router:${spec.id}:balance`, '余额', consoleBalance, undefined, dataAt)
      } else if (apiBalance && apiBalance.unlimited !== true) {
        const limit = finite(apiBalance.limit)
        const used = finite(apiBalance.used)
        pushAmount(`unified-router:${spec.id}:balance`, '余额',
          limit !== null && used !== null ? Math.max(0, limit - used) : undefined, apiBalance.unit, dataAt)
      }
    }
    const payload = finish(unified ? { ...spec, title: 'Raccoon' } : spec)
    if (payload) payloads.push(payload)
  }
  return payloads
}
