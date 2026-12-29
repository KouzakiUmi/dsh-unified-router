const quotaRoute = id => {
  const pool = familyOwnerOf(id)
  const provider = providerById(pool)
  if (!provider) return null
  // 额度形态直接用规格表的 `kind`，不再按渠道名推断。`type` 沿用界面既有词汇：
  // `apikey` → `api`、`workbuddy` → `buddy`，其余同名（资源表沿用这些键）。
  const kind = channelSpec(id)?.kind ?? channelSpec(pool)?.kind ?? 'managed'
  const type = kind === 'apikey' ? 'api' : kind === 'workbuddy' ? 'buddy' : kind
  // 家族成员（`raccoon-pro`）不在 `PROVIDERS` 里（没有卡片），标题要从全部注册渠道取。
  // `unifiedTitle`：统一模型模式下的标题（去掉「体验版」这类套餐后缀）。
  return { provider: pool, type, title: registeredById(id)?.title ?? provider.title,
    unifiedTitle: provider.caps?.unifiedTitle ?? '' }
}

const quotaResources = {
  pack: KIND_RESOURCES.pack.quotaResources,
  api: KIND_RESOURCES.apikey.quotaResources,
  buddy: KIND_RESOURCES.workbuddy.quotaResources,
  managed: KIND_RESOURCES.managed.quotaResources,
  plan: KIND_RESOURCES.plan.quotaResources,
}
function quotaResourceNames(provider, type) {
  const extra = providerCaps(provider)?.quotaExtraResources
  return [...new Set([...quotaResources[type], ...(Array.isArray(extra) ? extra : [])])]
}

// One poller per visible provider pool, shared by any mounted composer. The
// single-resource snapshot reads use the host cache and do not start collectors.
function createQuotaSnapshotStore(call, visible = globalThis.document, focus = globalThis.window) {
  const pools = new Map()
  return route => {
    if (pools.has(route.provider)) return pools.get(route.provider)
    let state = { loading: true, refreshing: false, failed: false, entries: {} }, running, timer, queuedRefresh = false
    const cursors = new Map()
    const listeners = new Set()
    const publish = patch => { state = { ...state, ...patch }; for (const notify of listeners) notify() }
    const read = (manual = false) => {
      if (!listeners.size || visible?.hidden || visible?.visibilityState === 'hidden') return
      if (running) { if (manual) queuedRefresh = true; return }
      const controller = new AbortController()
      running = controller
      if (manual) publish({ refreshing: true })
      const timeout = setTimeout(() => controller.abort(), 8_000)
      // 小浣熊家族额外读自动化配置（统一模型开关决定药丸显示全部账号还是按套餐分侧）。
      // automation.status 是全局资源（键为 `automation/automation.status`），
      // 请求的 provider 必须是 'automation'，不能跟渠道走。
      // 额外资源由渠道声明（如 CodeArts 要读模型目录挑免费/付费窗口、Raccoon 要读
      // 统一模型开关）。缺省就只读本形态的基础资源。
      const requested = quotaResourceNames(route.provider, route.type)
      void Promise.all(requested.map(async resource => {
        const provider = resource === 'automation.status' ? 'automation' : route.provider
        const reply = await call('settings.snapshot', {
          resource,
          provider,
          cursor: manual ? null : (cursors.get(resource) ?? null),
        }, controller.signal)
        if (reply?.ok !== true) throw new Error('读取失败')
        const raw = reply.value
        if (raw && typeof raw === 'object' && typeof raw.cursor === 'string' && Object.hasOwn(raw, 'entry')) {
          if (raw.entry === null) return { resource, cursor: raw.cursor, entry: state.entries[resource] ?? null }
          return { resource, cursor: raw.cursor, entry: raw.entry && typeof raw.entry === 'object' ? raw.entry : null }
        }
        return { resource, cursor: null, entry: raw && typeof raw === 'object' ? raw : null }
      })).then(items => {
        if (running === controller && !controller.signal.aborted) {
          for (const item of items) if (item.cursor !== null) cursors.set(item.resource, item.cursor)
          publish({ loading: false, failed: false, entries: Object.fromEntries(items.map(item => [item.resource, item.entry])) })
        }
      }, () => {
        if (running === controller) publish({ loading: false, failed: true })
      }).finally(() => {
        clearTimeout(timeout)
        if (running === controller) {
          running = null
          if (state.refreshing || controller.signal.aborted) publish({ refreshing: false,
            ...(controller.signal.aborted ? { loading: false, failed: true } : {}) })
        }
        if (queuedRefresh && !controller.signal.aborted) {
          queuedRefresh = false
          void read(true)
        }
      })
    }
    const refresh = () => read()
    const store = {
      getSnapshot: () => state,
      refresh: () => read(true),
      subscribe(notify) {
        listeners.add(notify)
        if (listeners.size === 1) {
          visible?.addEventListener?.('visibilitychange', refresh)
          focus?.addEventListener?.('focus', refresh)
          timer = setInterval(refresh, 5_000)
          refresh()
        }
        return () => {
          listeners.delete(notify)
          if (listeners.size) return
          visible?.removeEventListener?.('visibilitychange', refresh)
          focus?.removeEventListener?.('focus', refresh)
          clearInterval(timer)
          const controller = running
          running = null
          controller?.abort()
          if (state.refreshing) publish({ refreshing: false })
        }
      },
    }
    pools.set(route.provider, store)
    return store
  }
}

/**
 * 额度窗口的统一渲染入口已移到 core.js：设置页账号详情与输入栏药丸共用
 * 同一套 remaining / limit / unit / fraction / reset 规则。
 */

function quotaShortWindowLabel(label) {
  const tail = String(label || '').split(' · ').at(-1).trim()
  if (/^(?:周积分|周额度|每周额度|每周请求数|本周)$/.test(tail)) return '周'
  if (/^7\s*天积分$/.test(tail)) return '7 天'
  if (/^5\s*小时(?:积分|\s*Credits|请求数|额度)?$/i.test(tail)) return '5 小时'
  if (/^(?:月度\s*Credits|月度\s*Token|月度额度|月额度|本月)$/i.test(tail)) return '月度'
  return tail.replace(/(?:积分|额度|请求数|\s*Credits|\s*Token)$/i, '').trim() || tail
}

function quotaAccountSummary(row) {
  const primaryMetrics = (row?.details ?? []).filter(item => item.primary !== false && Number.isFinite(item.fraction))
  const amountMode = row?.summaryMode === 'amount' && Number.isFinite(row?.amount)
  const tight = amountMode ? (Number.isFinite(row?.toneFraction) ? row.toneFraction : null)
    : primaryMetrics.length ? Math.min(...primaryMetrics.map(item => item.fraction)) : null
  const amount = Number.isFinite(row?.amount)
    ? row.money ? apikeyMoney(row.amount, 'CNY') : quotaValue(row.amount, row.unit)
    : ''
  const summary = row?.scopedSummary || (amountMode && amount ? amount : tight !== null ? quotaPercent(tight) : amount || row?.windowReading || row?.empty || row?.plan || '')
  const metrics = amountMode
    ? Number.isFinite(row?.toneFraction) ? [{ label: row?.amountLabel ?? '积分', fraction: row.toneFraction }] : []
    : primaryMetrics.slice(0, 3).map(item => item.fractionLabel ? { ...item, label: item.fractionLabel } : item)
  const windowSummary = primaryMetrics.length > 1
    ? primaryMetrics.map(item => `${quotaShortWindowLabel(item.label)} ${quotaPercent(item.fraction)}`).join(' · ')
    : ''
  const tone = tight ?? (Number.isFinite(row?.toneFraction) ? row.toneFraction : null)
  return { tight, tone, summary, windowSummary, metrics }
}

function quotaPillData(id, type, snapshot, selection, viewedId, model) {
  const owner = familyOwnerOf(id)
  // 旧版数组只在这里兼容。新快照用资源名，增加或重排额外资源不改变消费语义。
  const entries = Array.isArray(snapshot.entries)
    ? Object.fromEntries(quotaResourceNames(owner, type).map((name, i) => [name, snapshot.entries[i]])) : snapshot.entries
  const first = entries[quotaResources[type][0]], second = entries['credits.balances']
  let rows = [], empty = ''
  // 渠道能力声明读一次，后面所有渠道差异都从这里取。
  const caps = providerCaps(id)
  // 家族成员代表哪一侧（`free` / `pro`）：账号按 plan 分流用。
  const familySide = caps?.familySide ?? null
  // 统一模型模式下小浣熊药丸展示全部账号（服务账号可能是任意套餐）；
  // 订阅面（raccoon-pro）只服务旧会话，保持按套餐过滤。判据与宿主共用
  // `unifiedModelsMode`（宿主允许 + 用户开启）：共用模式（允许名单为空）下旧开关
  // 残留不得把订阅积分混进免费面。
  const unified = caps?.unifiedModels === true && unifiedModelsMode(entries['automation.status']?.value, owner) === true
  if (type === 'pack') {
    const balances = new Map(balancesFrom(second?.value).map(row => [row.accountId, row]))
    rows = accountsFrom(first?.value, owner)
      .filter(account => account.enabled && (!familySide || unified || (account.plan === 'pro') === (familySide === 'pro')))
      .map(account => {
        const bal = balances.get(account.id)
        const packages = bal?.packages ?? []
        const shownPackages = displayCreditPackages(packages)
        return { id: account.id, label: account.nickname, at: bal?.updatedAt, stale: bal?.stale,
          // 订阅类型文案优先（TRAE 的 Free/Pro/…）；Raccoon 家族回落到 plan 枚举映射。
          plan: unified ? '' : (account.planLabel || (account.plan === 'free' ? '体验版' : account.plan === 'pro' ? '订阅' : '')),
          amount: bal?.total ?? null, unit: '积分', summaryMode: 'amount', packages, details: shownPackages.map(pkg => ({
            label: pkg.name || '额度包', value: pkg.unlimited ? '无限' : pkg.remaining === null ? '' : quotaValue(pkg.remaining, pkg.unit),
            // 已失效或已用完的包不显示到期时间。
            expires: pkg.active === false || pkg.exhausted ? null : pkg.expiresAt,
            note: pkg.active === false ? '已失效' : pkg.exhausted ? '已用完' : '',
          })) }
      })
  } else if (type === 'plan') {
    const quota = first?.value?.quota
    const pools = senseNovaQuotaPools(quota, model)
    const details = pools.flatMap((pool, poolIndex) => senseNovaQuotaDetails(pool).map(detail => pools.length === 1 ? detail : {
      ...detail, label: `${pool.name || '积分池'} · ${detail.label}`, ...(poolIndex > 0 ? { primary: false } : {}),
    }))
    if (details.length) rows = [{ id, label: pools.length === 1 ? pools[0].name || '积分池' : '积分池', plan: quota.plan,
      at: quota.updatedAt, amount: null, details }]
    else empty = senseNovaQuotaStatus[quota?.status] || (quota?.status === 'ready' && !pools.length ? '当前模型没有匹配的积分池' : '')
  } else if (type === 'api') {
    const quota = projectApiKeyQuota(first?.value?.quota)
    const balance = apikeyBalanceFrom(first?.value?.balance)
    // Key 账单是该渠道**声明**的能力（规格带 `balance` 配方），与「有免费档」无关：
    // 按量渠道没有控制台额度时，Key 直读的账单与读取失败都要如实显示。
    const keyBilling = channelSpec(id)?.capabilities?.keyBilling === true
    if (caps?.freeTier && isFreeTierIdle(quota, balance)) {
      rows = [{
        id, label: '账户状态', plan: '免费用户', amount: null,
        at: quota?.updatedAt ?? balance?.updatedAt ?? first?.value?.updatedAt ?? null,
        details: [{ label: '账户类型', value: '免费用户', note: '额度读取为 0', fraction: null, primary: false, meter: false }],
      }]
    } else if (quota?.status === 'ready') {
      const quotaGifts = caps?.showAllQuotaPools ? quota.gifts ?? [] : (quota.gifts ?? []).filter(row => row.modelId === model)
      const quotaCaps = caps?.showAllQuotaPools ? quota.caps ?? [] : (quota.caps ?? []).filter(cap => cap.modelId === model)
      rows = [{ id, label: '账户额度', plan: quota.plan, amount: quota.balance, money: true, summaryMode: quota.balance !== null ? 'amount' : 'tightestPercent', at: quota.updatedAt,
        details: [
          ...quota.windows.map(row => ({ label: API_QUOTA_LABELS[row.id], fraction: remainingFraction(row.remaining, row.limit),
              note: apiQuotaResetHint(row, quota.updatedAt),
              primary: !caps?.preferCreditsWindows || !row.id.endsWith('-requests') || !quota.windows.some(item => item.id.endsWith('-credits') && item.limit > 0),
              value: apiQuotaValueText(row, false, caps?.creditMillions ? { ...caps, creditDetail: true } : caps) })),
          ...quotaGifts.map(row => ({ label: '模型赠送额度', primary: false,
            value: row.remaining === null ? `已用 ${quotaValue(row.used, row.unit)}` : quotaValue(row.remaining, row.unit) })),
          // 默认只列当前模型的专属池；声明 showAllQuotaPools 的渠道（Step Plan）
          // 把全部池平铺，真实余量统一参与摘要，只有推算上限时作为非主行展示。
          ...quotaCaps.map(cap => {
            const measured = cap.remaining != null || cap.used != null
            const row = { remaining: cap.remaining ?? null, used: cap.used ?? null, limit: cap.limit }
            return measured
              ? { label: cap.label || '模型专属额度', fraction: remainingFraction(row.remaining, row.limit), primary: true,
                note: [apiQuotaResetHint(cap, cap.observedAt ?? quota.updatedAt), cap.stale === true ? '显示上次读取' : ''].filter(Boolean).join(' · '),
                value: apiQuotaValueText(row, false, caps?.creditMillions ? { ...caps, creditDetail: true } : caps) }
              : { label: cap.label || '模型月度上限', primary: false, meter: false, fraction: null,
                value: `上限 ${displayNumber(cap.limit)}${cap.sharePercent ? ` · 月度总额度的 ${cap.sharePercent}%` : ''}` }
          }),
        ] }]
    } else if (keyBilling && balance && !balance.error) {
      const available = Number.isFinite(balance.available) ? balance.available : null
      const used = Number.isFinite(balance.used) ? balance.used : null
      const limit = Number.isFinite(balance.limit) ? balance.limit : null
      if (available !== null) {
        // 上游直读了**可用余额**：以可用金额为主，「已用 / 总额」只在真的推算得出来时留作明细。
        // 上游只给余额时 `used` 是 null —— 不填 0、不把余额读成「已用 0 元」。
        const fraction = limit !== null && limit > 0 ? remainingFraction(available, limit) : null
        rows = [{
          id, label: '账户余额', plan: balance.unlimited ? '无限额度' : '', amount: available, money: balance.unit === 'CNY',
          amountLabel: '可用余额', summaryMode: 'amount', toneFraction: fraction,
          at: balance.updatedAt ?? first?.value?.updatedAt ?? null,
          details: [
            // 带比例的明细必须叫「剩余」：旧实现把剩余比例挂在「已用额度」上，药丸提示与读屏标签都反了。
            ...(fraction !== null ? [{ label: '剩余额度', fraction, primary: true, meter: true,
              value: `${apikeyMoney(available, balance.unit)}${limit !== null ? ` / ${apikeyMoney(limit, balance.unit)}` : ''}` }] : []),
            ...(used !== null ? [{ label: '已用额度', primary: false, meter: false, fraction: null, value: apikeyMoney(used, balance.unit) }] : []),
            ...(limit !== null && fraction === null ? [{ label: '总额度', primary: false, meter: false, fraction: null, value: apikeyMoney(limit, balance.unit) }] : []),
          ],
        }]
      } else {
        const fraction = limit !== null && limit > 0 && used !== null
          ? remainingFraction(Math.max(0, limit - used), limit) : null
        rows = [{
          id, label: '账户用量', plan: balance.unlimited ? '无限额度' : '', amount: null,
          at: balance.updatedAt ?? first?.value?.updatedAt ?? null,
          details: [{
            label: '已用额度', fractionLabel: '剩余额度', fraction, primary: fraction !== null, meter: fraction !== null,
            value: `${apikeyMoney(used, balance.unit)}${limit !== null ? ` / ${apikeyMoney(limit, balance.unit)}` : ''}`,
          }],
        }]
      }
    } else if (keyBilling && balance?.error === true) empty = '读取失败'
    else empty = { 'needs-console': '未配置控制台会话', expired: '控制台会话已过期', error: '读取失败' }[quota?.status] ?? ''
  } else {
    const project = type === 'buddy' ? workbuddyAccountFrom : managedAccountFrom
    const noQuotaQuery = channelSpec(id)?.capabilities?.quota === false
    const raw = Array.isArray(first?.value?.accounts) ? first.value.accounts : []
    const catalog = entries['managed.models']?.value?.models
    // 没有模型计费分类时仅展示账号各池详情，避免将付费余额归给免费模型。
    const accountStyle = caps?.quotaAccount ?? {}
    const gateByModel = accountStyle.gateWindowsByModelFree === true
    const freeWindowName = accountStyle.freeWindowName
    const gatedModel = gateByModel && Array.isArray(catalog) ? catalog.find(row => row?.id === model) : null
    const modelUnknown = gateByModel && model && typeof gatedModel?.free !== 'boolean'
    rows = raw.slice(0, 8).map(row => project(row, id)).filter(account => account?.signedIn && account.enabled !== false).map(account => {
      const scoped = caps?.accountQuotaView?.(account, model)
      if (scoped) return { id: account.id, label: account.name, plan: account.plan, at: account.updatedAt, stale: Boolean(account.error),
        amount: null, scopedSummary: scoped.summary, details: scoped.details }
      if (modelUnknown) {
        const details = accountQuotaPools(account, freeWindowName, accountStyle.paidPrimaryWindowName)
          .map(w => ({ ...quotaWindow(w, caps), primary: false }))
        return { id: account.id, label: account.name, plan: account.plan, at: account.updatedAt, stale: !!account.error,
          amount: null, scopedSummary: details.length ? '账号额度' : '', details }
      }
      const windows = account.windows.filter(window => !model || (!window.models?.length || window.models.includes(model)) && !window.notModels?.includes(model))
        .filter(window => !gatedModel || !freeWindowName || (window.name === freeWindowName) === (gatedModel.free === true))
      const wbCredits = type === 'buddy' ? workbuddyAccountCredits(windows) : null
      // WorkBuddy 的 Credits / Extra credits 是 Total credits 的**组成部分**（Total = 两者之和），
      // 三条并列只会把同一个数说三遍：参考窗口（`aside`）不再单独成条，详情只留 `workbuddyAccountCredits`
      // 选中的那几条 + 非参考窗口（比例窗口等仍然是独立额度）。
      const shownWindows = (wbCredits?.selected?.length
        ? windows.filter(window => wbCredits.selected.includes(window) || window.aside !== true)
        : windows).filter(window => accountStyle.windowDetailsOnly || !isBalanceEchoWindow(window, account.balance))
      const details = shownWindows.map(window => quotaWindow(window, caps, noQuotaQuery))
      // `windowsAsCredits`：窗口本身就是积分包（没有独立的 packages 数组），
      // 因此不占详情主位、金额按窗口求和、packages 直接用窗口列表。
      const windowsAsCredits = accountStyle.windowsAsCredits === true
      if (windowsAsCredits || wbCredits || accountStyle.windowDetailsOnly) for (const detail of details) detail.primary = false
      if (gatedModel && !gatedModel.free && accountStyle.paidPrimaryWindowName) {
        for (const detail of details) detail.primary = detail.label === accountStyle.paidPrimaryWindowName
      }
      const pkgBalances = windows.map(windowRemainingAmount).filter(value => Number.isFinite(value))
      const derivedAmount = wbCredits?.amount ?? account.balance ?? (windowsAsCredits && pkgBalances.length ? pkgBalances.reduce((a, b) => a + b, 0) : null)
      const summaryMode = accountStyle.summaryMode === 'modelAmount'
        ? (gatedModel?.free === false ? 'amount' : 'tightestPercent')
        : accountStyle.summaryMode ?? 'tightestPercent'
      const amount = gatedModel?.free ? null : derivedAmount
      const windowReading = noQuotaQuery ? details.find(item => item.value)?.value || '' : ''
      return { id: account.id, label: account.name, plan: account.planLabel || account.plan,
        amount, summaryMode, windowReading, empty: noQuotaQuery && amount === null && !windowReading ? '不提供额度查询' : '',
        toneFraction: wbCredits?.fraction ?? null,
        packages: windowsAsCredits ? windows : (wbCredits?.packages ?? []),
        unit: wbCredits?.unit || account.unit || '积分', at: account.updatedAt, stale: Boolean(account.error), details }
    })
    if (noQuotaQuery && rows.length && rows.every(row => row.empty)) empty = '不提供额度查询'
  }
  const serving = type !== 'api' && selection?.accountId ? rows.find(row => row.id === selection.accountId) ?? null : null
  const primary = serving ?? (rows.length === 1 ? rows[0] : null)
  const viewed = rows.find(row => row.id === viewedId) ?? serving ?? rows[0] ?? null
  const accountMetrics = new Map(rows.map(row => [row, quotaAccountSummary(row)]))
  const isCreditPool = type === 'pack' || caps?.quotaAccount?.poolMode === 'sumAmounts'
    || caps?.quotaAccount?.windowsAsCredits === true
    || (type === 'buddy' && rows.some(row => Number.isFinite(row.amount)))
  const pool = isCreditPool ? summarizePoolCredits(rows, id) : null
  const showPoolTrigger = !serving && pool?.known && (rows.length > 1 || (type === 'pack' && pool.hasPackages))
  const showPoolPopover = !serving && pool?.known && (rows.length > 1 || (isCreditPool && pool.hasPackages))
  const pill = showPoolTrigger
    ? { summary: quotaValue(pool.total, pool.unit), windowSummary: '', tight: null, tone: null, metrics: [] }
    : (accountMetrics.get(primary) ?? { summary: rows.length > 1 ? empty || `${rows.length} 个账号` : '', windowSummary: '', tight: null, tone: null, metrics: [] })
  const staleSource = snapshot.failed || Object.values(entries).some(entry => entry?.stale)
  const staleOf = row => !!(staleSource || (row ? row.stale : rows.some(item => item.stale)))
  const viewedAt = Number.isFinite(viewed?.at) && viewed.at > 0 && viewed.at <= Date.now() ? viewed.at : null
  const poolRows = rows.filter(row => Number.isFinite(row.amount))
  const now = Date.now()
  const poolTimes = poolRows.map(row => row.at)
  const poolAt = poolTimes.length && poolTimes.every(value => Number.isFinite(value) && value > 0 && value <= now)
    ? Math.min(...poolTimes) : null
  const at = showPoolTrigger ? poolAt : viewedAt
  return { rows, serving, viewed, pool, showPool: showPoolPopover, accountMetrics, ...pill, at,
    stale: staleOf(primary), detailStale: staleOf(viewed),
    // 统一模型模式下标题去掉套餐后缀（与设置页卡片同一口径）。
    title: unified && caps?.unifiedTitle ? caps.unifiedTitle : '',
    empty: empty || (snapshot.loading ? '读取中…' : staleSource ? '读取失败' : '暂无额度数据') }
}
