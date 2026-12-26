const SETTINGS_PANELS = [
  { id: 'models', label: '模型' },
  { id: 'accounts', label: '账号与额度' },
  { id: 'advanced', label: '渠道' },
]

function renderTags(tags = []) {
  return tags.filter(Boolean).map(([label, tone, title]) => tag(label, tone, title))
}

function renderActions(actions = [], ui, scope) {
  const locked = scope ? (ui.loading || ui.isPending(scope)) : ui.disabled
  return actions.filter(Boolean).flatMap(({ label, call, panel, open, href, primary: main, danger: destructive, disabled, accessible, scope: actionScope, confirm, confirmLabel, title, quick }) => {
    // 回环 http 也要能点：控制台反代登录的地址是 http://127.0.0.1:<port>，
    // 只认 https 会让「打开登录页」落成无 call 的死按钮（2026-12-15 手机实测）。
    // 与宿主 loginUrl / 客户端 safeLoginUrl 同口径：仅回环主机放行 http。
    if (href && (/^https:\/\//.test(href) || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(href))) {
      return [h('a', { key: label, href, target: '_blank', rel: 'noopener noreferrer', className: 'eac-button' }, label)]
    }
    // 不可撤销的批量动作：第一次点击只把按钮换成确认文案，第二次才执行；4 秒不点自动恢复。
    const armed = !!confirm && ui.confirmKey === confirm
    const run = armed ? () => { ui.act('askConfirm', ''); ui.act(...call) }
      : confirm ? () => ui.act('askConfirm', confirm)
        : panel ? () => ui.setPanel(panel, open) : () => ui.act(...call)
    const makeButton = main ? primary : destructive ? danger : button
    const element = makeButton(armed ? (confirmLabel ?? `确认${label}`) : label, run, locked || disabled || (actionScope && ui.isPending(actionScope)),
      { key: label, 'aria-label': accessible, title, className: quick ? 'is-quick' : undefined })
    // 禁用原因必须**看得见**：`title` 只有鼠标悬停才出现，触屏上禁用按钮既点不动也读不到原因，
    // 等于把用户留在死路上。只在动作自身声明不可用时印出来；进行中（加载 / pending）不印——
    // 那不是「不能用」，是「正在做」。
    if (!disabled || !title) return [element]
    return [h('span', { key: label, className: 'eac-action' }, element, h('span', { className: 'eac-action-note' }, title))]
  })
}

const SETTINGS_FORMS = { account: AccountForm, key: PlanKeyForm, password: PlanPasswordForm, console: ConsoleCookieForm, cotLoopGuard: CotLoopGuardForm, traeGatewaySignature: TraeGatewaySignatureForm }
function renderForm(form, ui, key, scope) {
  if (!form) return null
  const save = (...args) => ui.invoke(...form.call, ...args)
  const formScope = scope || `channel:${ui.providerId}`
  return h(SETTINGS_FORMS[form.kind], {
    key, account: form.account, enabledLabel: form.enabledLabel, value: form.value, hint: form.hint, guide: form.guide,
    disabled: form.disabled === true || ui.loading || ui.isPending(formScope), save, onSave: save,
  })
}

/** 单选分段控件：复用参数编辑器的 .eac-tier 外观与 aria-pressed。 */
function renderOptionTiers({ options, value, name }, ui, disabled) {
  // 返回数组：Row 的 controls 按数组展开（单个元素没有 length 会被丢掉）。
  // 逐项 disabled/title 为附加能力：整行 disabled 之外，单个选项也可禁用（如媒体「允许」
  // 在下载主机缺失时禁用，但「未授权/禁止」仍可点以撤权）。既有调用方不声明 option.disabled，行为不变。
  return [h('div', { className: 'eac-tier-row', role: 'group', 'aria-label': name },
    options.map(option => h('button', {
      key: String(option.value), type: 'button', className: 'eac-tier',
      'aria-pressed': option.value === value, disabled: disabled || option.disabled === true,
      ...(option.title ? { title: option.title } : {}),
      onClick: () => { if (option.value !== value) ui.act(...option.call) },
    }, option.label)))]
}

function renderQuotaGroup(group) {
  return h('div', { className: 'eac-group', key: group.title },
    h('p', { className: 'eac-group-title' }, group.title),
    h('div', { className: 'eac-usage-list' }, ...group.items.map((item, index) => h('div', { className: 'eac-usage-detail', key: index },
      h('div', { className: 'eac-plan-window-head' },
        h('span', null, item.label),
        h('strong', null, displayNumber(item.value), item.unit ? ` ${item.unit}` : null)),
      remainingBar(item.fraction, item.label),
      item.notes?.some(Boolean) ? h('div', { className: 'eac-plan-window-meta' },
        ...item.notes.filter(Boolean).map(note => h('span', { key: note }, note))) : null))))
}

function renderConfirmation(confirmation, ui) {
  if (!confirmation) return null
  return h('div', { className: 'eac-danger-panel', role: 'alert', 'aria-label': `确认${confirmation.confirmLabel || '移除账号'}` },
    h('p', null, confirmation.label),
    h('div', { className: 'eac-danger-actions' },
      danger(confirmation.confirmLabel || '移除', () => ui.act(...confirmation.call), ui.disabled),
      button('取消', () => ui.act(...confirmation.cancel), ui.disabled)))
}

function renderLogin(login, ui) {
  if (!login) return null
  // 首帧未到或暂时断帧时也必须可取消；画面出现后只保留面板自己的取消按钮。
  if (login.relay) return login.waiting ? h('div', { className: 'eac-callout' },
    h('span', { className: 'eac-muted', role: 'status' }, '正在连接登录画面…'),
    button('取消登录', () => ui.act(...login.cancel))) : null
  return h('div', { className: 'eac-callout' },
    h('div', { className: 'eac-callout-copy' },
      h('p', { className: 'eac-callout-title' }, '账号授权'),
      login.userCode ? h('p', { className: 'eac-muted', role: 'status' }, '在刚打开的官方页面输入：', h('code', null, login.userCode)) : null,
      login.url.startsWith('http://') ? h('p', { className: 'eac-muted' }, '本机浏览器') : null,
      login.canCheck ? h('p', { className: 'eac-callout-url' }, login.url) : null),
    h('div', { className: 'eac-callout-actions' },
      h('a', { href: login.url, target: '_blank', rel: 'noopener noreferrer', className: 'eac-button is-primary' }, '打开登录页'),
      login.cancel ? button('取消授权', () => ui.act(...login.cancel)) : null,
      login.canCopy || login.canCheck ? button('复制链接', async () => {
        try {
          await globalThis.navigator.clipboard.writeText(login.url)
          ui.act('message', '登录链接已复制。')
        } catch { ui.act('message', '复制失败。') }
      }, ui.disabled) : null,
      login.canCheck ? button('检查登录', () => ui.act('pollLogin', login.accountId), ui.disabled) : null,
      login.canCheck ? button('取消', () => ui.act('forgetLogin', login.accountId), ui.disabled) : null))
}

// 浏览器转接面板：proot 无头 Chrome 画面 ↔ GUI 输入，全程本地回环。
// 拖动状态按「渠道 + 登录代次」记：帧轮询会跨拖动重渲染（新树要继承「已拖动」），
// 但换了渠道或换了一代登录就必须作废，否则会把按下/移动/抬起发到别的会话上。
let relayDrag = null
let relaySuppressClick = null
function RelayPanel({ frame, ui, providerId }) {
  if (!frame?.image && !frame?.url) return null
  // 画面按渠道归属：不属于当前卡的帧一律不渲染（跨卡展示会把输入与取消指向错误对象）。
  if (frame.provider && providerId && frame.provider !== providerId) return null
  const owner = frame.provider ?? providerId
  const session = frame.session ?? null
  const sameRelay = record => !!record && record.owner === owner && record.session === session
  // 动作携带来源代次；真正执行时再用当前状态验证，绝不把旧事件转交给新会话。
  const send = event => {
    if (frame.inputCall) ui.act(...frame.inputCall, event)
  }
  const coords = e => {
    const rect = e.currentTarget.getBoundingClientRect()
    return { x: (e.clientX - rect.left) / rect.width * (frame.width || 390), y: (e.clientY - rect.top) / rect.height * (frame.height || 844) }
  }
  // 按下/松开本身就是一次完整点击，浏览器随后生成的 click 不能再发第二次。
  const onDown = e => {
    e.currentTarget.setPointerCapture?.(e.pointerId)
    const { x, y } = coords(e)
    relayDrag = { owner, session, pointerId: e.pointerId }
    relaySuppressClick = null
    send({ type: 'mousePressed', x, y })
  }
  const onMove = e => {
    if (!sameRelay(relayDrag) || relayDrag.pointerId !== e.pointerId) return
    const { x, y } = coords(e)
    send({ type: 'mouseMoved', x, y })
  }
  const onUp = e => {
    if (!sameRelay(relayDrag) || relayDrag.pointerId !== e.pointerId) return
    const { x, y } = coords(e)
    relaySuppressClick = { owner, session }
    relayDrag = null
    send({ type: 'mouseReleased', x, y })
  }
  const onClick = e => {
    if (sameRelay(relaySuppressClick)) { relaySuppressClick = null; return }
    const { x, y } = coords(e)
    send({ type: 'click', x, y })
  }
  let inputRef = null
  const sendText = () => {
    const value = inputRef?.value?.trim()
    if (!value) return
    send({ type: 'insertText', text: value })
    if (inputRef) inputRef.value = ''
  }
  // 用 canvas 而不是 img 显示帧：Android Chrome/WebView 会接管 img 的触摸手势
  // （长按预览、拖拽图片），点击与滑块拖动会被吞掉。canvas 不触发图片手势。
  const canvasRef = el => {
    if (!el || !frame?.image || typeof Image !== 'function') return
    const ctx = el.getContext?.('2d')
    if (!ctx) return
    const img = new Image()
    img.onload = () => { try { ctx.drawImage(img, 0, 0, el.width, el.height) } catch { /* 帧已过期 */ } }
    img.src = frame.image
  }
  const clearPointer = e => {
    if (sameRelay(relayDrag) && relayDrag.pointerId === e.pointerId) relayDrag = null
  }
  return h('div', { className: 'eac-relay-panel', key: `relay:${owner}:${session}` },
    h('p', { className: 'eac-muted eac-relay-url' }, frame.url || '官方登录页'),
    h('canvas', {
      ref: canvasRef, width: frame.width || 390, height: frame.height || 844,
      className: 'eac-relay-frame', 'aria-label': '官方登录页画面',
      // 窄屏窄画面用 420 上限；桌面视口（领取工作台）给满宽度，否则缩到看不清。
      style: { width: '100%', maxWidth: (frame.width || 390) > 600 ? '100%' : 420, height: 'auto', touchAction: 'none', cursor: 'pointer', borderRadius: 8, border: '1px solid var(--eac-border)', WebkitTouchCallout: 'none', userSelect: 'none' },
      onPointerDown: onDown, onPointerMove: onMove, onPointerUp: onUp, onClick,
      onPointerCancel: clearPointer, onLostPointerCapture: clearPointer,
    }),
    h('div', { className: 'eac-relay-input', style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 } },
      h('input', {
        type: 'text', placeholder: '点击页面输入框后，在此输入文字',
        ref: el => { inputRef = el },
        className: 'eac-input', style: { flex: '1 1 180px', minWidth: 0 },
        onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); sendText() } },
      }),
      button('发送', sendText, false, { key: 'relay-send' }),
      // 不猜测取消方法或当前代次：只执行这张画面携带的动作。
      button(frame.cancelLabel || '取消登录', () => {
        if (ui.providerId && owner && ui.providerId !== owner) return
        if (frame.cancelCall) ui.act(...frame.cancelCall)
      }, false, { key: 'relay-cancel' }),
    ),
    h('p', { className: 'eac-muted', style: { fontSize: 12, marginTop: 4 } }, '画面来自本机无头浏览器，输入直接转发到官方页面。滑块请直接在画面上拖动。'),
  )
}

// Display preferences are deliberately separate from account priority and quota routing.
const ACCOUNT_DISPLAY_ORDER_KEY = 'eac-unified-router-account-display-order'
const accountOrderIds = value => Array.isArray(value)
  ? [...new Set(value.filter(id => typeof id === 'string' && id.length > 0 && id.length <= 128))].slice(0, 128) : []

function restoredAccountDisplayOrder() {
  try {
    const orders = JSON.parse(globalThis.localStorage?.getItem(ACCOUNT_DISPLAY_ORDER_KEY) || '{}')
    return Object.fromEntries(PROVIDERS.flatMap(({ id }) => {
      const order = accountOrderIds(orders?.[id])
      return order.length ? [[id, order]] : []
    }))
  } catch { return {} }
}

function storeAccountDisplayOrder(orders) {
  try { globalThis.localStorage?.setItem(ACCOUNT_DISPLAY_ORDER_KEY, JSON.stringify(orders)) } catch { /* In-memory still works. */ }
}

function orderAccountRows(rows, order) {
  if (!order?.length) return rows
  const byId = new Map(rows.map(row => [row.id, row]))
  const known = order.flatMap(id => byId.has(id) ? [byId.get(id)] : [])
  const ranked = new Set(order)
  return [...known, ...rows.filter(row => !ranked.has(row.id))]
}

function AccountsPanel(view, ui) {
  const rows = orderAccountRows(view.rows, ui.accountDisplayOrder?.[ui.providerId])
  const summary = []
  // 账号数与渠道卡片、额度药丸同口径：优先报「启用 / 总数」，三者对不上时
  // 用户会以为额度算错了（总数含停用账号，可计算的额度只来自启用账号）。
  const activeCount = rows.filter(row => row.enabled !== false).length
  const accountCount = !rows.length ? '' : activeCount === rows.length ? `${rows.length} 个账号`
    : `启用 ${activeCount} / ${rows.length} 个账号`
  const counts = [accountCount, view.poolSummary || ''].filter(Boolean).join(' · ')
  if (counts) summary.push(counts)
  if (typeof view.autoCheckin === 'boolean') {
    summary.push(tag(view.autoCheckin ? '自动签到已开启' : '自动签到已关闭'))
  }
  const route = view.routeCheck
  const routeRunning = route?.running === true
  if (routeRunning) summary.push(tag(`检测 ${route.done}/${route.total}`))
  else if (route && route.problemCount) summary.push(tag(route.problemSummary || `${route.problemCount} 个账号路由异常`, 'warn'))
  const showImport = view.importForm && ui.importOpen === ui.providerId
  const showSms = view.smsForm && ui.smsOpen === ui.providerId
  const refreshScope = `refresh:${ui.providerId}`
  const quota = view.quotaRefresh
  const quotaNotice = !quota ? null : h('p', { className: 'eac-muted', role: 'status', 'aria-live': 'polite' },
    quota.running ? '正在读取账号额度，完成前显示上次读数。'
      : quota.error ? '额度刷新未完成，保留上次读数。请稍后重试。'
      : !quota.total ? '没有启用的账号可刷新。'
      : `额度刷新完成：${quota.ok}/${quota.total} 个账号已更新${quota.failed ? `，${quota.failed} 个未更新，请查看账号状态` : ''}。`)
  // 路由检测的批量入口与进度收在账号列表上方的工具条里（不挤分区标题的按钮行：
  // Loomy 的标题已经有浏览器登录 / 粘贴凭据 / 指引 / 刷新额度四个）。
  // live region 只包进度文字：把按钮一起放进去，读屏会把「检测全部」当状态播报。
  const routeBar = !route ? null : h('div', { className: 'eac-route-check' },
    h('div', { className: 'eac-route-check-copy' },
      h('span', { role: 'status', 'aria-live': 'polite' }, routeRunning ? `正在检测 ${Math.min(route.done + 1, route.total)}/${route.total}`
        : route.done ? `${route.checkedLabel || '已检测'} ${route.done}/${route.total}` : '路由检测'),
      h('span', { className: 'eac-muted' }, routeRunning ? '每个账号依次发最小探测，可能消耗积分。' : '仅手动检测会发最小探测，可能消耗积分。'),
      route.failed ? h('span', null, `${route.failed} 个未完成`) : null,
      h('div', { className: 'eac-route-check-actions' },
        routeRunning
          ? button('停止检测', () => ui.act(`${ui.providerId}RouteCheckCancel`), false, { key: 'routeStop', 'aria-label': '停止路由检测' })
          : button('检测全部', () => ui.act(`${ui.providerId}RouteCheckAll`), !route.checkable.length, { key: 'routeAll', 'aria-label': '检测全部账号的路由', title: route.checkable.length ? undefined : '没有可检测的启用账号。' }),
        !routeRunning && route.problemCount ? button(route.problemAction || `重测异常 ${route.problemCount}`, () => ui.act(`${ui.providerId}RouteCheckProblems`), false, {
          key: 'routeProblems', 'aria-label': route.problemAction || `重新检测 ${route.problemCount} 个有问题账号的路由`,
        }) : null)),
    routeRunning ? h('progress', { className: 'eac-route-check-bar', max: Math.max(1, route.total), value: route.done,
      'aria-label': '路由检测进度' }) : null)
  const canReorder = rows.length > 1 && rows.length <= 128
  const reorderHint = ui.reorder && canReorder
    ? h('p', { className: 'eac-muted', role: 'status' }, '调整显示顺序只改变这里的排列，不影响自动选号。') : null
  return Section({
    title: '账号与额度',
    summary: summary.length ? summary : null,
    actions: [
      ...renderActions(view.actions, ui, `login:${ui.providerId}`),
      // 只有可主动查询额度的渠道显示刷新入口；渠道信息（连接、目录来源等）的刷新留在页头。
      view.canRefreshQuota !== false && button(ui.isPending(refreshScope) ? '正在刷新额度…' : '刷新额度', () => ui.act('refreshQuota'), ui.loading || ui.isPending(refreshScope), {
        key: 'refreshBalances',
        'aria-label': '刷新额度',
      }),
      // 多账号才给排序入口：开启后每行直接给出置顶 / 上移 / 下移，不必逐行展开。
      canReorder && button(ui.reorder ? '完成排序' : '调整顺序', () => ui.setReorder(!ui.reorder), ui.loading, {
        key: 'reorder', 'aria-pressed': ui.reorder, 'aria-label': ui.reorder ? '完成排序' : '调整顺序',
      }),
    ],
    children: [
      view.notice ? h('p', { className: 'eac-muted' }, view.notice) : null,
      renderLogin(view.login, ui),
      view.relay ? RelayPanel({ frame: view.relay, ui, providerId: ui.providerId }) : null,
      routeBar,
      quotaNotice,
      reorderHint,
      showImport ? h('div', { className: 'eac-callout' },
        h(CredentialImportForm, {
          key: `import:${ui.providerId}`,
          hint: view.importForm.hint,
          disabled: ui.loading || ui.isPending(`login:${ui.providerId}`),
          onSave: async raw => {
            const ok = await ui.invoke(...view.importForm.call, raw)
            if (ok) ui.act('toggleImportForm', '')
            return ok
          },
          onCancel: () => ui.act('toggleImportForm', ''),
        })) : null,
      showSms ? h('div', { className: 'eac-callout' },
        h(view.smsForm.website ? WebsiteSmsLoginForm : SmsLoginForm, {
          key: `sms:${ui.providerId}`,
          website: view.smsForm.website,
          autoCheckin: view.autoCheckin,
          disabled: ui.loading || ui.isPending(`login:${ui.providerId}`),
          onSave: async input => {
            const result = await ui.invoke(...view.smsForm.call, input)
            if (result?.signedIn === true) ui.act('toggleSmsForm', '')
            return result
          },
          onCancel: () => {
            if (view.smsForm.cancel) ui.act(...view.smsForm.cancel)
            ui.act('toggleSmsForm', '')
          },
        })) : null,
      rows.length ? ListBox({ children: rows.map((row, index) => {
        const key = `${ui.providerId}:account:${row.id}`
        const accountScope = `account:${row.id}`
        const rowDisabled = ui.loading || ui.isPending(accountScope)
        const sortable = canReorder
        const moveTo = target => {
          if (target < 0 || target >= rows.length || target === index) return
          const order = rows.map(item => item.id)
          const [moved] = order.splice(index, 1)
          order.splice(target, 0, moved)
          ui.setAccountDisplayOrder(ui.providerId, order)
        }
        const move = offset => moveTo(index + offset)
        const manageable = !!(sortable || row.groups?.length || row.form || row.consent || row.actions?.length)
        // 动作分层（由渠道声明，共享层只按声明渲染）：
        //   行内快捷 = 这一刻最该点的那一步（签到 / 查询状态 / 领新手任务）；
        //   展开区   = 维护动作；危险动作独占最后一行并弱化，和排序、上移下移不再同权重混排。
        const maintenance = (row.actions ?? []).filter(action => action && !action.danger)
        const destructive = (row.actions ?? []).filter(action => action?.danger)
        const orderButton = (label, target, disabled) => button(label, () => moveTo(target), rowDisabled || disabled,
          { key: label, 'aria-label': `${label}第 ${index + 1} 个账号：${row.name}`, title: '仅调整显示顺序' })
        const reorderControls = !ui.reorder || !sortable ? []
          : [orderButton('置顶', 0, index === 0), orderButton('上移', index - 1, index === 0), orderButton('下移', index + 1, index === rows.length - 1)]
        // 同日只占 HH:mm；跨日保留上海本地日期，23 小时前的探测不会被误认成刚刷新的额度。
        const todayPrefix = row.updatedLabel ? displayTime(Date.now()).replace(/\d{2}:\d{2}$/, '') : ''
        const stamp = value => {
          const full = displayTime(value)
          return todayPrefix && full.startsWith(todayPrefix) ? full.slice(todayPrefix.length) : full
        }
        const updated = row.updatedAt ? `${row.updatedLabel || '更新于'} ${stamp(row.updatedAt)}` : undefined
        // 次要时间仍用 row-meta；读者用来判断结果的证据单独用主题前景，避免叠加两层低对比色。
        const checked = row.checkedAt ? `检测于 ${stamp(row.checkedAt)}` : undefined
        const note = (row.note || checked) && h('span', { key: 'note', className: 'eac-muted', style: { color: 'var(--eac-text)' } }, [checked, row.note].filter(Boolean).join(' · '))
        return Row({
          key, name: row.name, avatar: avatarText(row.name), tags: renderTags(row.tags),
          meta: updated && note ? [updated, note] : note || updated,
          metric: row.metric ? Metric({ ...row.metric, label: row.name }) : undefined,
          tone: row.enabled === false ? 'off' : undefined,
          switchControl: row.toggle ? Switch({ checked: row.enabled, disabled: rowDisabled,
            label: `${row.enabledLabel || '参与自动选号'} ${row.name}`, onChange: () => ui.act(...row.toggle) }) : undefined,
          controls: [...renderActions(row.quick, ui, accountScope), ...reorderControls],
          moreLabel: manageable ? '管理' : undefined, expanded: ui.more[key] === true,
          onToggle: () => ui.act('toggleMore', key),
          detail: [
            ...(row.groups ?? []).map(renderQuotaGroup),
            row.consent ? h('label', { className: 'eac-checkbox', key: 'account-consent' },
              h('input', { type: 'checkbox', checked: row.consent.checked, disabled: rowDisabled,
                onChange: e => ui.act(...row.consent.call, e.target.checked) }),
              row.consent.label) : null,
            row.form ? h('div', { key: 'form' }, renderForm({ ...row.form, enabledLabel: row.enabledLabel }, ui, `${ui.providerId}:${row.id}`, accountScope)) : null,
            maintenance.length ? h('div', { className: 'eac-row-links', key: 'actions' }, ...renderActions(maintenance, ui, accountScope)) : null,
            sortable ? h('div', { className: 'eac-row-links', key: 'account-order', role: 'group', 'aria-label': '账号显示顺序' },
              button('上移', () => move(-1), rowDisabled || index === 0,
                { 'aria-label': `上移第 ${index + 1} 个账号：${row.name}`, title: '仅调整显示顺序' }),
              button('下移', () => move(1), rowDisabled || index === rows.length - 1,
                { 'aria-label': `下移第 ${index + 1} 个账号：${row.name}`, title: '仅调整显示顺序' })) : null,
            destructive.length ? h('div', { className: 'eac-row-danger', key: 'danger' }, ...renderActions(destructive, ui, accountScope)) : null,
            row.confirmation ? h('div', { key: 'confirm' }, renderConfirmation(row.confirmation, ui)) : null,
          ],
        })
      }) }) : EmptyState({ loading: !view.ready && !view.failed, failed: view.failed,
        onRetry: () => ui.act('refreshSettings'), emptyText: view.emptyText || '还没有账号。', loadingText: '正在读取账号…' }),
    ],
  })
}

function renderModelEditor(model, ui, modelDisabled) {
  const { editor, key } = model
  const onSave = (...args) => ui.invoke(...editor.call, ...args)
  if (editor.kind === 'context-only') return h('div', { className: 'eac-params', key },
    editor.context ? ContextWindowField({ ...editor.context, disabled: modelDisabled,
      onChange: contextWindow => onSave({ contextWindow }) }) : null,
    editor.efforts?.length ? h('div', { className: 'eac-param-group' },
      h('p', { className: 'eac-group-title' }, '思考深度'),
      h('div', { className: 'eac-tier-row', role: 'group', 'aria-label': '思考深度' },
        h('button', { type: 'button', className: 'eac-tier', disabled: modelDisabled, 'aria-pressed': !editor.effort,
          title: '不指定档位，由服务端按模型默认', onClick: () => { if (editor.effort) onSave({ reasoningEffort: null }) } }, '默认'),
        ...editor.efforts.map(level => h('button', {
          key: level, type: 'button', className: 'eac-tier', disabled: modelDisabled, 'aria-pressed': editor.effort === level,
          onClick: () => { if (editor.effort !== level) onSave({ reasoningEffort: level }) },
        }, EFFORT_LABELS[level] || level)))) : null)
  const providerId = model.provider || ui.providerId
  if (editor.kind === 'tiers') return h(ModelParams, { key, model, providerId, value: editor.value, disabled: modelDisabled, onSave })
  return h(PlanModelParams, { key, model, providerId, disabled: modelDisabled, value: model.params, onSave })
}

function ModelRow(model, ui, modelDisabled) {
  const name = modelDisplayName(model)
  const custom = paramSummary(model.editor?.value ?? model.params)
  const editing = ui.editParams === model.key
  const editorId = 'eac-params-' + encodeURIComponent(model.key)
  return h('article', { className: 'eac-model', key: model.key, 'data-disabled': model.enabled === false ? 'true' : undefined },
    h('div', { className: 'eac-model-head' },
      model.toggle ? Switch({ checked: model.enabled, disabled: modelDisabled, label: `${model.dead ? '恢复' : '启用'}模型 ${name}`,
        onChange: () => ui.act(...model.toggle) }) : null,
      h('div', { className: 'eac-model-copy' },
        h('div', { className: 'eac-model-name', title: name }, name),
        h('div', { className: 'eac-model-id', title: model.id }, model.id)),
      model.defaults ? h('p', { className: 'eac-model-defaults', title: model.defaults }, model.defaults) : null,
      h('div', { className: 'eac-model-aside' },
         h('span', { className: 'eac-model-tags' }, ...renderTags(model.tags), custom ? tag(`自定义 ${custom}`, 'info') : null),
        model.editor ? button(editing ? '收起' : '参数', () => ui.act('toggleParams', model.key), modelDisabled,
          { className: 'is-quiet', 'aria-label': `${name} 的参数`, 'aria-expanded': editing, 'aria-controls': editorId }) : null)),
    editing ? h('div', { id: editorId }, renderModelEditor(model, ui, modelDisabled)) : null)
}

function catalogSourceTag(source) {
  if (source === 'remote') return tag('远端目录', 'success')
  if (source === 'fallback') return tag('内置目录', 'warn')
  if (source === 'cached') return tag('上次目录', 'warn')
  if (source === 'unknown') return tag('来源未知')
  return null
}

function emptyModelList(group, ui) {
  const missing = !group?.rows.length
  return EmptyState({
    loading: missing && ui.loading, failed: missing && ui.failed,
    onRetry: () => ui.act(...(group?.retry ?? ['refreshSettings'])),
    emptyText: ui.query.trim() ? '没有匹配的模型。' : group?.emptyText ?? '暂无模型。', loadingText: '正在读取模型…',
  })
}

function ModelsPanel({ groups }, ui) {
  const all = groups.flatMap(group => group.rows)
  const found = filterModels(all, ui.query)
  if (ui.enabledFirst !== false) found.sort((a, b) => Number(b.enabled === true) - Number(a.enabled === true))
  const grouped = groups.length > 1
  const pageCount = grouped ? 1 : Math.max(1, Math.ceil(found.length / MODEL_PAGE_SIZE))
  const page = Math.min(ui.page, pageCount - 1)
  const shown = grouped ? found : found.slice(page * MODEL_PAGE_SIZE, (page + 1) * MODEL_PAGE_SIZE)
  const activeCount = all.filter(model => model.enabled).length
  const primaryGroup = groups[0]
  const modelScope = `models:${ui.providerId}`
  const modelDisabled = ui.loading || ui.isPending(modelScope)
  // 分组渠道搜不到时只在最上面说一次「没有匹配的模型。」，不在每个分组里重复一遍。
  const groupedNoMatch = grouped && ui.query.trim() !== '' && !found.length
  return Section({
    title: '模型目录',
    summary: [
      all.some(model => model.toggle) ? `${activeCount} / ${all.length} 已启用` : `${all.length} 个模型`,
      !grouped ? catalogSourceTag(primaryGroup?.source) : null,
    ],
    actions: grouped ? null : renderActions(primaryGroup?.actions, ui, modelScope),
    children: [
      h('div', { className: 'eac-model-tools' },
        h('input', { className: 'eac-input eac-model-search', type: 'search', value: ui.query, 'aria-label': '搜索全部模型',
          placeholder: '搜索模型名称或 ID', onChange: event => { ui.setQuery(event.target.value); ui.setPage(0) } }),
        all.some(model => model.toggle) ? h('label', { className: 'eac-checkbox' },
          h('input', { type: 'checkbox', checked: ui.enabledFirst !== false,
            onChange: event => { ui.setEnabledFirst(event.target.checked); ui.setPage(0) } }),
          '启用的模型放在前面') : null),
      ...groups.map(group => {
        const rows = shown.filter(model => group.rows.includes(model))
        const exclusions = modelRecommendationExclusions(group.rows, group.id)
        const byId = new Map(group.rows.map(model => [model.id, model]))
        const groupScope = `models:${group.id}`
        const groupDisabled = ui.loading || ui.isPending(groupScope) || ui.isPending(modelScope)
        return h('div', { className: 'eac-group', key: group.id, 'data-model-provider': grouped ? group.id : undefined },
          grouped ? h('div', { className: 'eac-group-head' },
            h('p', { className: 'eac-group-title' }, `${group.title} · ${group.rows.length}`, catalogSourceTag(group.source)),
            h('div', { className: 'eac-group-actions' }, ...renderActions(group.actions, ui, groupScope))) : null,
          group.hint ? h('div', null, ...renderActions([group.hint], ui, groupScope)) : null,
          group.notice ? h('p', { className: 'eac-muted', role: 'status' }, group.notice) : null,
          rows.length ? h('div', { className: 'eac-model-list' }, ...rows.map(model => {
            const reason = exclusions.get(model.id)
            const alternative = byId.get(reason?.alternative)
            const tag = reason?.kind === 'older' ? ['旧版', 'warn',
              alternative ? `同目录已有 ${modelDisplayName(alternative)}。` : (model.staleReason || '已由新一代模型替代。')]
              : reason?.kind === 'value' ? ['性价比偏低', 'warn',
                `${modelDisplayName(alternative)} 的渠道倍率更低，可用于同类任务。`] : null
            return ModelRow({ ...model, tags: [...(model.tags ?? []), tag] }, ui, groupDisabled)
          }))
             : grouped && !groupedNoMatch ? emptyModelList(group, ui) : null)
      }),
      !grouped && !found.length ? emptyModelList(primaryGroup, ui) : null,
      groupedNoMatch ? emptyModelList(primaryGroup, ui) : null,
      pageCount > 1 ? h('div', { className: 'eac-pagination', role: 'group', 'aria-label': '模型分页' },
        button('上一页', () => ui.setPage(page - 1), page === 0),
        h('span', null, `${page + 1} / ${pageCount}`), button('下一页', () => ui.setPage(page + 1), page + 1 >= pageCount)) : null,
    ],
  })
}

const CHANNEL_AUTOMATION_MODES = [
  { value: null, label: '跟随全局' },
  { value: true, label: '单独开启' },
  { value: false, label: '单独关闭' },
]

function channelAutomationRow(provider, config, { id, name, field, actions }) {
  const override = config?.providers?.[provider.id]?.[field]
  const value = config ? override ?? null : undefined
  return {
    id, name, value, actions, scope: 'automation', disabled: !config,
    meta: !config ? '正在读取设置…' : value === null ? `当前按全局${config[field] ? '开启' : '关闭'}` : undefined,
    options: CHANNEL_AUTOMATION_MODES.map(option => ({
      ...option, call: ['setAutomationConfig', { provider: provider.id, [field]: option.value }],
    })),
  }
}

// 付费媒体（语音 / 视频）的渠道许可是三档，不是「跟随全局」：
// 缺省**未授权** —— 保存 Key、启用聊天提供方、加载目录都不会自动授权；
// 「允许」仍受全局硬闸控制（全局关闭时渠道允许也不新建任务）；
// 「禁止」显式拒绝。关闭只阻止新建，已提交任务的查询与下载继续可用。
const MEDIA_AUTOMATION_MODES = [
  { value: null, label: '未授权' },
  { value: true, label: '允许' },
  { value: false, label: '禁止' },
]

function mediaAutomationRow(provider, config, { id, name, field }, media) {
  const override = config?.providers?.[provider.id]?.[field]
  const value = config ? (typeof override === 'boolean' ? override : null) : undefined
  const globalOn = config?.[field] === true
  // 视频下载可信主机缺失时，创建会被白名单直接拒绝：「允许」是一个按了也不生效的死开关，
  // 只禁用「允许」这一档；「未授权/禁止」保持可点，既有 true 许可仍能撤权（Astra P2）。
  // 整行不禁用，meta + warn 标写出可见原因与配置指引（设计 §1.3：禁用必须写出原因）。
  const hostsMissing = field === 'videoGeneration' && media?.downloadHostsMissing === true
  const meta = !config ? '正在读取设置…'
    : hostsMissing ? '下载主机未配置，暂无法生成视频；可改为「禁止/未授权」撤权。设置环境变量 UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS 为受信任的结果主机（逗号分隔）并重启后方可允许。'
      : value === true ? (globalOn ? '已允许；全局硬闸开启，可新建任务' : '已允许，但全局硬闸未开启，暂不生效')
        : value === false ? '已禁止新建任务；已提交任务的查询与下载不受影响'
          : '未授权：默认不新建任务；「允许」仍受全局硬闸控制'
  return {
    id, name, value, scope: 'automation', disabled: !config, meta,
    ...(hostsMissing ? { tags: [['下载主机未配置', 'warn']] } : {}),
    options: MEDIA_AUTOMATION_MODES.map(option => ({
      ...option,
      // 只禁「允许」（value===true）；其余档可点，保证撤权路径畅通。
      ...(hostsMissing && option.value === true ? { disabled: true, title: '下载主机未配置，允许后仍会被拒绝创建' } : {}),
      call: ['setAutomationConfig', { provider: provider.id, [field]: option.value }],
    })),
  }
}

function automationRowsFor(provider, state) {
  const id = provider.id
  // `autoCheckin` 是显式覆盖位：签到（automation 任务）与「一键领取每日额度」
  // （`credits.claimAll`，由 `dailyReward` 控制）是不同端点，不能共用一个标志。
  // 例：Raccoon 有签到（靠只读 `setting_info` 触发），但没有 claimAll 入口。
  // 宿主签到快照里有没有这个渠道，是「调度器真的管它」的一手证据：共用模式下账号池签到仍由
  // 原插件执行、本插件的调度器没有适配器，这时再渲染开关就是一个永远不生效的死开关。
  // 宿主完全不给签到快照（旧宿主 / 离线）才退回静态能力表。
  const staticCheckin = provider.caps?.autoCheckin === true
    || (provider.caps?.autoCheckin !== false && (provider.pack
      ? provider.caps?.dailyReward !== false
      : provider.caps?.dailyReward === true))
  const supportsCheckin = state.checkin ? state.checkin.providers?.[id] !== undefined : staticCheckin
  const capabilities = state.automation?.tasks?.[id]?.capabilities
  const supportsRewards = capabilities?.claimRewards ?? (provider.caps?.onboarding === true && provider.caps?.completeTasks !== true || provider.caps?.claimRewards === true)
  const supportsTasks = capabilities?.completeTasks ?? (provider.caps?.completeTasks === true)
  const config = state.automation?.config
  // 账号列表的位置由渠道自己说（`managed.js` / `workbuddy.js` 各提供 `accountsOf`）。
  const accounts = provider.pack ? state.accounts : (provider.accountsOf?.(state) ?? [])
  const eligible = accounts.some(account => account.enabled !== false && (provider.pack || account.signedIn))
  const query = mode => ({ label: '查询状态', call: ['queryAutomationTask', id, mode], disabled: !eligible, title: eligible ? undefined : '没有已启用的可用账号。', scope: taskScope(id, mode) })
  const scope = 'automation'
  const rows = []
  // 默认输出上限（分渠道）：只在上游没给输出规格时生效（目录 max_output 缺失/为 null
  // 的模型，如云知声 u2-med）。上游有真实规格就用上游值，这里只补缺。
  // 只有自带模型设置文件的三类渠道会消费这个值（API Key、自管、WorkBuddy）；
  // 账号池与商汤套餐渠道走各自兜底表、不读它，故不给它们渲染这一行 ——
  // 否则会出现「能保存但不生效」。
  // 只有带独立模型设置文件的渠道才消费这个值（声明在各自 `caps`）。
  const supportsDefaultMaxOutput = provider.caps?.defaultMaxOutput === true
  const configuredOutput = state.automation?.config?.providers?.[id]?.defaultMaxOutput
  const outputChosen = Number.isSafeInteger(configuredOutput) && configuredOutput > 0
  if (supportsDefaultMaxOutput) rows.push({ id: 'default-max-output', name: '默认输出上限', scope,
    meta: outputChosen ? `上游未给输出规格时用 ${formatTokens(configuredOutput)}` : '上游未给输出规格时按上下文推导',
    value: outputChosen ? configuredOutput : 0,
    options: [
      { value: 0, label: '默认' },
      { value: 64_000, label: '64K' },
      { value: 128_000, label: '128K' },
      { value: 256_000, label: '256K' },
    ].map(option => ({ ...option, call: ['setAutomationConfig', { provider: id, defaultMaxOutput: option.value || null }] })) })
  const add = (id, name, field, actions) => rows.push(channelAutomationRow(provider, config, { id, name, field, actions }))
  const run = (mode, label) => ({ label, call: ['runAutomationTask', id, mode], disabled: !eligible, title: eligible ? undefined : '没有已启用的可用账号。', scope: taskScope(id, mode) })
  if (channelSpec(id)?.capabilities?.models !== false) add('cot-loop-guard', '思考循环保护', 'cotLoopGuard')
  // 自动避开有问题路由：只有声明 `routeCheck` 的渠道（当前是 Loomy）有这行，
  // 否则会出现「能关但选号根本不看路由」的空开关。
  if (provider.caps?.routeCheck === true) add('avoid-restricted-routes', '自动避开有问题路由', 'avoidRestrictedRoutes')
  if (supportsCheckin) add('auto-checkin', '自动每日签到', 'autoCheckin', [query('checkin')])
  if (supportsRewards) add('auto-claim-rewards', `自动领取${provider.caps?.rewardName ?? '奖励'}`, 'autoClaimRewards', [run('claimRewards', '立即领取'), query('claimRewards')])
  if (supportsTasks) add('auto-complete-tasks', '自动完成任务', 'autoCompleteTasks', [run('completeTasks', '立即执行'), query('completeTasks')])
  // 媒体许可行（能力驱动）：只有声明 caps.media 对应模态的渠道才显示。
  // 账号绑定媒体渠道（`caps.mediaMountedGate`）还要求宿主的有效名单确认该模态的 provider
  // **已挂载**（`automation.mediaProviders`，共用模式下 pack 渠道恒空）：静态能力位只说明
  // 「已实现」，共用模式或注销后开关按了也不生效，不能留这样的死开关。名单缺席按未挂载。
  // 媒体诊断（下载主机是否缺失）来自宿主快照，按渠道 id 读，不按渠道名分支。
  const mediaDiag = state.apikeys?.[id]?.media
  const mediaRowShown = modality => provider.caps?.media?.[modality] === true
    && (provider.caps?.mediaMountedGate !== true || mediaProviderMounted(state, id, modality))
  if (mediaRowShown('audio')) rows.push(mediaAutomationRow(provider, config, { id: 'audio-tools', name: '语音能力', field: 'audioTools' }, mediaDiag))
  if (mediaRowShown('video')) rows.push(mediaAutomationRow(provider, config, { id: 'video-generation', name: '视频生成', field: 'videoGeneration' }, mediaDiag))
  return rows
}

function renderSettingRows(list, ui, keyPrefix, defaultScope) {
  return ListBox({
    children: list.map(row => {
      const key = `${keyPrefix}:${row.id}`
      const scope = row.scope || defaultScope
      const rowDisabled = ui.loading || ui.isPending(scope)
      const expandable = !!(row.form || row.groups?.length)
      const warningId = row.warning ? `eac-switch-warning-${encodeURIComponent(key)}` : undefined
      return Row({
        key, name: row.name, meta: row.warning ? h('span', { id: warningId, className: 'eac-provider-risk' }, row.warning) : row.meta, tags: renderTags(row.tags),
        metric: row.metric ? Metric({ ...row.metric, label: row.name }) : undefined,
        switchControl: row.toggle ? Switch({ checked: row.enabled ?? false, disabled: rowDisabled || row.enabled === undefined,
          label: row.toggleLabel || row.name, describedBy: warningId, onChange: () => ui.act(...row.toggle) }) : undefined,
        controls: [
          ...(row.options ? renderOptionTiers(row, ui, rowDisabled || row.disabled === true) : []),
          ...(row.href ? [h('a', { className: 'eac-button', href: row.href, target: '_blank', rel: 'noopener noreferrer' }, '打开控制台')] : []),
          ...renderActions(row.actions, ui, scope),
        ],
        moreLabel: expandable ? (row.moreLabel || '配置') : undefined, expanded: ui.more[key] === true,
        onToggle: () => ui.act('toggleMore', key),
        detail: expandable ? [
          ...(row.groups ?? []).map(renderQuotaGroup),
          row.form ? h('div', { key: 'form' }, renderForm(row.form, ui, key, scope)) : null,
        ] : undefined,
      })
    }),
  })
}

function ChannelPanel(rows, ui, provider, state) {
  const autoRows = provider ? automationRowsFor(provider, state) : []
  if (AGENT_KINDS.includes(channelSpec(provider?.id)?.kind)) {
    rows = rows.map(row => row.providerSwitch ? { ...row, warning: AGENT_ACCOUNT_WARNING } : row)
  }
  const renderRows = list => renderSettingRows(list, ui, `${ui.providerId}:channel`, `channel:${ui.providerId}`)
  // 控制台反代 / 转接页用同站 iframe 内嵌：不能同标签导航，否则会销毁设置页 JS、
  // 中止维持登录的长请求；_blank 在 WebView 又可能被静默丢弃。
  const consoleFrameUrl = (provider?.caps?.consoleProxyLogin === true || provider?.caps?.consoleRelayLogin === true)
    && state.pending?.[`console-login:${provider.id}`] === true
    ? state.apikeys?.[provider.id]?.consoleLoginUrl : ''
  const consoleFrame = typeof consoleFrameUrl === 'string' && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(consoleFrameUrl)
    ? h('iframe', { key: 'console-login', src: consoleFrameUrl, title: '官方登录页（本机登录会话）',
      style: { width: '100%', height: '62vh', border: 0, background: '#fff', borderRadius: 8 } })
    : null
  return Section({
    title: '渠道设置',
    children: [
      consoleFrame,
      rows.length ? h('div', { className: 'eac-group', key: 'channel' },
        autoRows.length ? h('p', { className: 'eac-group-title' }, '渠道连接与配置') : null,
        renderRows(rows)) : null,
      autoRows.length ? h('div', { className: 'eac-group', key: 'automation' },
        h('p', { className: 'eac-group-title' }, '自动化与策略'),
        renderRows(autoRows)) : null,
    ].filter(Boolean),
  })
}

export function renderSettingsPanel(panel, provider, state, ui) {
  if (panel === 'accounts') return AccountsPanel(provider.accounts(state), ui)
  if (panel === 'models') return ModelsPanel(provider.models(state), ui)
  return ChannelPanel(provider.channel(state), ui, provider, state)
}
