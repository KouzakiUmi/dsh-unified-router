// UI 原语与表单组件。
// 原语（button/primary/danger/tag/avatarText）是普通函数调用而不是组件元素，
// 测试按 props 断言；表单（AccountForm/ModelParams 等）是 React 组件，自带 Hook。

export const button = (label, onClick, disabled, props = {}) => h('button', {
  ...props, type: props.type || 'button', onClick, disabled,
  className: `eac-button${props.className ? ` ${props.className}` : ''}`,
}, label)
export const primary = (label, onClick, disabled, props = {}) => button(label, onClick, disabled, { ...props, className: `is-primary${props.className ? ` ${props.className}` : ''}` })
export const danger = (label, onClick, disabled, props = {}) => button(label, onClick, disabled, { ...props, className: `is-danger${props.className ? ` ${props.className}` : ''}` })
export const avatarText = name => { const first = Array.from(name || '?')[0] || '?'; return first.toUpperCase() }
export const tag = (label, tone, title) => h('span', { key: label, className: 'eac-tag', 'data-tone': tone === 'warning' ? 'warn' : tone || undefined, title }, label)
/**
 * 单个模型的可调参数。档位与校验由 model-params.js 计算，本组件只负责交互与提交。
 */

function outputButtons({ choices, value, context, disabled, onChange }) {
  return choices.map(tier => {
    const conflict = outputConflicts(tier.tokens, context)
    return h('button', {
      key: tier.label, type: 'button', className: 'eac-tier', disabled: disabled || conflict,
      'aria-pressed': tier.restore && value == null || matchesTierValue(value, tier),
      title: conflict ? '输出上限须小于上下文窗口' : tier.restore ? '恢复默认输出上限' : undefined,
      onClick: () => { if (!disabled && !conflict) onChange(tier.restore ? null : tier.tokens) },
    }, tier.label)
  })
}

export function ModelParams({ value, model, providerId, disabled, onSave }) {
  const current = value || {}
  const contextOverride = model.contextOptions && !model.contextOptions.includes(current.contextWindow)
    ? null : current.contextWindow
  const outputTiers = outputTiersForModel(model, providerId)
  const efforts = Array.isArray(model.efforts) ? model.efforts : []
  // 即点即存，保存成功或失败都留在当前编辑器，便于连续调整或重试。
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState('')
  const [saved, setSaved] = React.useState(false)
  const [outputDraft, setOutputDraft] = React.useState(null)
  const locked = disabled || pending
  const save = async (values, field) => {
    if (locked) return false
    setPending(true); setError(''); setSaved(false)
    const ok = await onSave(values, field)
    setPending(false)
    if (ok === false) setError('保存失败，可重试。'); else setSaved(true)
    return ok !== false
  }
  const set = (key, value) => { if (current[key] !== (value ?? undefined)) void save({ ...current, [key]: value ?? undefined }, key) }
  const vision = typeof model.supportsImage === 'boolean' ? model.supportsImage : null
  // TRAE 支持 Max 的模型：上下文是「常规 / Max」两档（写 maxMode），不走通用
  // 上下文档位（那会写 contextWindow）；档位直接显示上下文大小，与其他模型一致。
  const showContextTiers = model.maxModeCapable !== true
  // 自定义输出上限：目录档位之外、在模型能力上限内取任意值（规范 §3）；失焦或回车才提交，
  // 避免每敲一位数字就写一次。
  const outputCeiling = modelOutputCeiling(model, providerId)
  const outputContext = contextOverride ?? model.contextWindow
  const commitOutput = async () => {
    if (outputDraft === null) return
    const raw = outputDraft.trim()
    if (raw === '') {
      if (current.maxTokens != null && await save({ ...current, maxTokens: null }, 'maxTokens')) setOutputDraft(null)
      else if (current.maxTokens == null) setOutputDraft(null)
      return
    }
    const tokens = Number(raw)
    if (!modelTokenValue(tokens)) { setError('请输入 1 至 10,000,000 的整数。'); return }
    if (outputCeiling && tokens > outputCeiling) { setError(`输出上限最多 ${formatTokens(outputCeiling)}。`); return }
    if (outputConflicts(tokens, outputContext)) { setError('输出上限须小于上下文窗口。'); return }
    if (await save({ ...current, maxTokens: tokens }, 'maxTokens')) setOutputDraft(null)
  }
  return h('div', { className: 'eac-params' },
    showContextTiers && (modelTokenValue(model.contextWindow) || modelTokenValue(current.contextWindow))
      ? ContextWindowField({ capacity: model.contextWindow, exact: model.contextOptions,
        override: contextOverride,
        reserve: current.maxTokens ?? model.defaultMaxTokens,
        // 渠道自己声明的上下文档位（如 Qoder 的 200K/400K/1M）；没声明用默认表。
        tiers: providerCaps(providerId)?.contextTiers,
        disabled: locked, onChange: value => set('contextWindow', value) }) : null,
    outputTiers.length || current.maxTokens !== undefined ? h('div', { className: 'eac-param-group' },
      h('p', { className: 'eac-group-title' }, '输出上限'),
      h('div', { className: 'eac-tier-row', role: 'group', 'aria-label': '输出上限' },
        ...outputButtons({ choices: outputChoices(outputTiers, model.defaultMaxTokens), value: current.maxTokens,
          context: outputContext, disabled: locked, onChange: value => set('maxTokens', value) })),
      h('input', { className: 'eac-input', type: 'number', inputMode: 'numeric', min: 1, max: outputCeiling ?? 10_000_000,
        step: 1, disabled: locked, 'aria-label': '自定义输出上限', value: outputDraft ?? (current.maxTokens ?? ''),
        placeholder: '自定义 Token 数', onChange: event => setOutputDraft(event.target.value),
        onBlur: () => { void commitOutput() },
        onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); void commitOutput() } } })) : null,
    efforts.length ? h('div', { className: 'eac-param-group' },
      h('p', { className: 'eac-group-title' }, '思考深度'),
      h('div', { className: 'eac-tier-row', role: 'group', 'aria-label': '思考深度' },
        !efforts.includes(model.defaultEffort) ? h('button', {
          type: 'button', className: 'eac-tier', disabled: locked, 'aria-pressed': current.reasoningEffort === undefined,
          onClick: () => set('reasoningEffort', null),
        }, '清除覆盖') : null,
        ...efforts.map(level => h('button', {
          type: 'button', key: level, className: 'eac-tier', disabled: locked,
          'aria-pressed': (current.reasoningEffort ?? model.defaultEffort) === level,
          title: level === model.defaultEffort ? '恢复默认思考深度' : undefined,
          onClick: () => set('reasoningEffort', level === model.defaultEffort ? null : level),
        }, EFFORT_LABELS[level] || level)))) : null,
    // 图片开关：默认跟随模型能力，可显式关掉（该渠道发图总失败时有用）。
    vision !== null ? h('div', { className: 'eac-param-group' },
      h('p', { className: 'eac-group-title' }, '图片输入'),
      h('div', { className: 'eac-tier-row', role: 'group', 'aria-label': '图片输入' },
        ...[true, false].map(enabled => h('button', {
          key: String(enabled), type: 'button', className: 'eac-tier', disabled: locked,
          'aria-pressed': (current.supportsImage ?? vision) === enabled,
          title: enabled === vision ? '恢复默认图片输入' : undefined,
          onClick: () => set('supportsImage', enabled === vision ? null : enabled),
        }, enabled ? '开' : '关')))) : null,
    // 上下文两档（TRAE 上下文扩展）：只对目录确认有 Max 档的模型出现。
    model.maxModeCapable ? MaxModeField({ value: current.maxMode, global: model.globalMaxMode !== false,
      maxContext: model.maxModeContextWindow, regularContext: model.regularContextWindow,
      disabled: locked, onChange: value => set('maxMode', value) }) : null,
    pending ? h('p', { className: 'eac-params-note', role: 'status' }, '正在保存…') : null,
    error ? h('p', { className: 'eac-model-reason', role: 'alert' }, error) : null,
    saved && !pending && !error ? h('p', { className: 'eac-params-note', role: 'status' }, '已保存。') : null,
    // 说明性段落一律不渲染：档位与上限本身就是信息，解释它们只会把页面读成说明书。
    !modelTokenValue(model.contextWindow) && !modelTokenValue(current.contextWindow) && !outputTiers.length && current.maxTokens === undefined && !efforts.length && vision === null && !model.maxModeCapable
      ? h('p', { className: 'eac-muted' }, '该模型未上报可调能力')
      : null)
}
/**
 * Max 模式两档：常规档与 Max 档，与其他渠道的上下文档位一致，直接写上下文大小。
 * 「跟随全局」不再单列按钮：`value` 缺省时由全局开关决定选中哪一档（继承只作为
 * 默认档位语义存在）；用户点选即写显式 `maxMode`（`false`=常规档 / `true`=Max 档）。
 * 设置页与会话输入栏药丸共用。
 */
export function maxModeSegments({ value, global, maxContext, regularContext }) {
  const size = n => modelTokenValue(n) ? formatTokens(n) : ''
  const on = value === true || (value == null && global !== false)
  return [
    { key: 'regular', value: false, label: size(regularContext) || '常规',
      title: `常规档${size(regularContext) ? ` · ${size(regularContext)}` : ''}` },
    { key: 'max', value: true, label: size(maxContext) || 'Max',
      title: `Max 档${size(maxContext) ? ` · ${size(maxContext)}` : ''} · 按 Max 档计费` },
  ].map(item => ({ ...item, pressed: item.key === 'max' ? on : !on }))
}
export function MaxModeField({ value, global, maxContext, regularContext, disabled, onChange }) {
  return h('div', { className: 'eac-param-group' },
    h('p', { className: 'eac-group-title' }, '上下文'),
    h('div', { className: 'eac-tier-row', role: 'group', 'aria-label': '上下文窗口' },
      ...maxModeSegments({ value, global, maxContext, regularContext }).map(item => h('button', {
        key: item.key, type: 'button', className: 'eac-tier', disabled, 'aria-pressed': item.pressed, title: item.title,
        onClick: () => { if (!disabled && !item.pressed) onChange(item.value) },
      }, item.label))))
}
export function AccountForm({ account, disabled, save, enabledLabel = '参与自动选号' }) {
  const [nickname, setNickname] = React.useState(account.nickname)
  const [enabled, setEnabled] = React.useState(account.enabled)
  // 行内开关只改变 enabled；不能因此重置尚未保存的备注草稿。
  React.useEffect(() => { setNickname(account.nickname) }, [account.id, account.nickname])
  React.useEffect(() => { setEnabled(account.enabled) }, [account.id, account.enabled])
  return h('form', { className: 'eac-account-form', onSubmit: event => { event.preventDefault(); void save(account.id, nickname, enabled) } },
    h('label', { className: 'eac-field' },
      h('span', null, '账号备注'),
      h('input', { className: 'eac-input', type: 'text', value: nickname, required: true, disabled, placeholder: '例如：主力账号',
        // HTML maxLength 按 UTF-16 码元计数，会把一个 emoji 算成两个；这里按码点截到 80。
        onChange: e => setNickname(Array.from(e.target.value).slice(0, 80).join('')) })),
    h('label', { className: 'eac-checkbox' },
      h('input', { type: 'checkbox', checked: enabled, disabled, onChange: e => setEnabled(e.target.checked) }),
      enabledLabel),
    h('div', { className: 'eac-form-actions' }, primary('保存账号', undefined, disabled, { type: 'submit' })))
}
export function displayNumber(value) {
  if (typeof value === 'string') return value
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('zh-CN') : '—'
}
export function displayTime(value) {
  const date = new Date(value)
  if (!value || !Number.isFinite(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}
export function remainingFraction(remaining, limit) {
  return typeof remaining === 'number' && limit > 0 ? Math.max(0, Math.min(1, remaining / limit)) : null
}
export function PlanKeyForm({ disabled, guide, onSave }) {
  const [apiKey, setApiKey] = React.useState('')
  return h('form', { className: 'eac-account-form', onSubmit: async event => {
    event.preventDefault()
    const saved = await onSave(apiKey)
    if (saved) setApiKey('')
  } },
    h('label', { className: 'eac-field' }, h('span', null, 'API Key'), h('input', { className: 'eac-input', type: 'password', autoComplete: 'off', required: true, disabled, value: apiKey, onChange: e => setApiKey(e.target.value) })),
    guide ? h('p', { className: 'eac-params-note' }, guide) : null,
    h('div', { className: 'eac-form-actions' }, primary('保存 API Key', undefined, disabled, { type: 'submit' })))
}
// TRAE 自定义网关头：值由用户提供，插件不生成、不验证；默认关闭，见渠道行风险提示。
export function TraeGatewaySignatureForm({ value, disabled, hint, onSave }) {
  const current = value && typeof value === 'object' ? value : {}
  const [helios, setHelios] = React.useState(typeof current.helios === 'string' ? current.helios : '')
  const [medusa, setMedusa] = React.useState(typeof current.medusa === 'string' ? current.medusa : '')
  const signature = `${current.helios ?? ''}\u0000${current.medusa ?? ''}`
  React.useEffect(() => {
    setHelios(typeof current.helios === 'string' ? current.helios : '')
    setMedusa(typeof current.medusa === 'string' ? current.medusa : '')
  }, [signature])
  return h('form', { className: 'eac-account-form', onSubmit: event => {
    event.preventDefault()
    void onSave({ traeGatewayHelios: helios.trim(), traeGatewayMedusa: medusa.trim() })
  } },
    h('label', { className: 'eac-field' }, h('span', null, 'X-Helios'),
      h('input', { className: 'eac-input', type: 'password', autoComplete: 'off', disabled, value: helios,
        onChange: event => setHelios(event.target.value) })),
    h('label', { className: 'eac-field' }, h('span', null, 'X-Medusa'),
      h('input', { className: 'eac-input', type: 'password', autoComplete: 'off', disabled, value: medusa,
        onChange: event => setMedusa(event.target.value) })),
    h('p', { className: 'eac-params-note' }, hint || '仅保存在本地设置，不写入日志；关闭开关后不再发送。'),
    h('div', { className: 'eac-form-actions' }, primary('保存自定义网关头', undefined, disabled, { type: 'submit' })))
}
// 控制台账号密码登录表单（免浏览器）：密码仅本次提交，不落盘；宿主换 refresh token 自动续期。
export function PlanPasswordForm({ disabled, guide, onSave }) {
  const [username, setUsername] = React.useState('')
  const [password, setPassword] = React.useState('')
  return h('form', { className: 'eac-account-form', onSubmit: async event => {
    event.preventDefault()
    const saved = await onSave(username, password)
    if (saved) setPassword('')
  } },
    h('label', { className: 'eac-field' }, h('span', null, '控制台账号'), h('input', { className: 'eac-input', type: 'text', autoComplete: 'username', required: true, disabled, placeholder: '手机号 / 邮箱', value: username, onChange: e => setUsername(e.target.value) })),
    h('label', { className: 'eac-field' }, h('span', null, '控制台密码'), h('input', { className: 'eac-input', type: 'password', autoComplete: 'current-password', required: true, disabled, value: password, onChange: e => setPassword(e.target.value) })),
    h('p', { className: 'eac-params-note' }, guide || '密码仅用于本次登录、绝不保存；登录后令牌自动续期。账号若需短信/扫码验证码，请改用浏览器登录。'),
    h('div', { className: 'eac-form-actions' }, primary('账号密码登录', undefined, disabled, { type: 'submit' })))
}
// 控制台会话粘贴表单：展示渠道专属字段引导，接受 Cookie / 请求头 / cURL / JSON / 阿里云 AccessKey。
export function ConsoleCookieForm({ disabled, hint, guide, onSave }) {
  const [cookie, setCookie] = React.useState('')
  return h('form', { className: 'eac-account-form', onSubmit: async event => {
    event.preventDefault()
    const saved = await onSave(cookie)
    if (saved) setCookie('')
  } },
    h('label', { className: 'eac-field' },
      h('span', null, '控制台凭据 / Cookie'),
      h('input', {
        className: 'eac-input', type: 'password', autoComplete: 'off', required: true, disabled,
        placeholder: hint || '粘贴控制台 Cookie、请求头或 cURL',
        value: cookie, onChange: e => setCookie(e.target.value),
      }),
      guide ? h('p', { className: 'eac-params-note' }, guide) : null,
      h('p', { className: 'eac-params-note' }, '浏览器登录仅在宿主桌面端弹出；手机或无桌面环境请先打开控制台，按上方说明粘贴保存。')),
    h('div', { className: 'eac-form-actions' }, primary('保存会话', undefined, disabled, { type: 'submit' })))
}
export function CredentialImportForm({ disabled, hint, onSave, onCancel }) {
  const [credential, setCredential] = React.useState('')
  return h('form', { className: 'eac-account-form', onSubmit: async event => {
    event.preventDefault()
    const saved = await onSave(credential)
    if (saved) setCredential('')
  } },
    h('label', { className: 'eac-field' },
      h('span', null, '凭据内容'),
      h('input', {
        className: 'eac-input', type: 'password', autoComplete: 'off', required: true, disabled,
        placeholder: hint || '粘贴 Token、Cookie 或 JSON 凭据', value: credential,
        onChange: e => setCredential(e.target.value),
      })),
    h('div', { className: 'eac-form-actions' },
      primary('导入凭据', undefined, disabled, { type: 'submit' }),
      onCancel ? button('取消', onCancel, disabled) : null))
}
// 官网负责发码，插件只按用户明确确认的手机号和本次验证码提交一次。
// 两个输入框不绑定状态，组件卸载即丢弃；登录同意也仅限本次。
function websiteSmsError({ phone, code, agreed }) {
  if (agreed !== true) return '请先阅读并勾选登录授权。'
  if (typeof phone !== 'string' || !/^1[3-9]\d{9}$/.test(phone)) return '请输入正确的 11 位手机号。'
  if (typeof code !== 'string' || !/^\d{4,8}$/.test(code)) return '请输入 4 至 8 位数字短信验证码。'
  return ''
}

export function WebsiteSmsLoginForm({ website, autoCheckin, disabled, onSave, onCancel }) {
  const phone = React.useRef(null)
  const code = React.useRef(null)
  const pending = React.useRef(false)
  const [agreed, setAgreed] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const locked = busy || disabled
  const clear = () => {
    if (phone.current) phone.current.value = ''
    if (code.current) code.current.value = ''
    setAgreed(false)
    setError('')
  }
  const submit = async event => {
    event.preventDefault()
    if (locked || pending.current) return
    const input = { phone: phone.current.value.trim(), code: code.current.value.trim(), agreed }
    const issue = websiteSmsError(input)
    if (issue) return setError(issue)
    pending.current = true
    setBusy(true)
    setError('')
    try {
      const result = await onSave(input)
      if (result?.signedIn === true) clear()
      else if (code.current) code.current.value = ''
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const link = (href, label, className) => h('a', { href, className, target: '_blank', rel: 'noopener noreferrer' }, label)
  return h('form', { className: 'eac-account-form eac-website-sms', autoComplete: 'off', onSubmit: submit },
    h('p', { className: 'eac-muted' }, website.notice),
    autoCheckin !== false && h('p', { className: 'eac-muted' }, autoCheckin === true
      ? '自动签到已开启，登录后将按设置领取每日积分。可在「渠道」中关闭。'
      : '登录后可能按已有设置自动签到。请在「渠道」中核对。'),
    h('div', { className: 'eac-form-actions' }, link(website.url, website.label, 'eac-button'),
      h('span', { className: 'eac-params-note' }, website.hint)),
    h('label', { className: 'eac-field' }, h('span', null, '手机号'),
      h('input', { className: 'eac-input', ref: phone, type: 'tel', inputMode: 'tel', autoComplete: 'off',
        placeholder: '11 位手机号', required: true, disabled: locked })),
    h('label', { className: 'eac-field' }, h('span', null, '短信验证码'),
      h('input', { className: 'eac-input', ref: code, type: 'password', inputMode: 'numeric', autoComplete: 'off',
        placeholder: '4 至 8 位数字', required: true, disabled: locked })),
    h('label', { className: 'eac-checkbox' },
      h('input', { type: 'checkbox', required: true, disabled: locked, checked: agreed, onChange: event => setAgreed(event.target.checked) }),
      h('span', null, '我已阅读并同意', link(website.terms, '用户协议'), '和', link(website.privacy, '隐私政策'),
        '，授权 UR 提交本次登录并保存登录状态。')),
    error ? h('p', { className: 'eac-model-reason', role: 'alert' }, error) : null,
    h('div', { className: 'eac-form-actions' },
      primary(busy ? '验证中…' : '验证并登录', undefined, locked || !agreed, { type: 'submit' }),
      button('取消', () => { clear(); onCancel() }, false)))
}
export function SmsLoginForm({ disabled, onSave, onCancel }) {
  const [phone, setPhone] = React.useState('')
  const [code, setCode] = React.useState('')
  const [challenge, setChallenge] = React.useState(null)
  const [error, setError] = React.useState('')
  const [phase, setPhase] = React.useState('')
  const phaseRef = React.useRef('')
  const [now, setNow] = React.useState(Date.now())
  React.useEffect(() => {
    if (!challenge || typeof setInterval !== 'function') return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => { if (typeof clearInterval === 'function') clearInterval(timer) }
  }, [challenge])
  const submit = async (nextPhase, action, failure) => {
    if (phaseRef.current || disabled) return null
    phaseRef.current = nextPhase
    setPhase(nextPhase)
    setError('')
    try {
      const result = await action()
      if (result === false) setError(failure)
      return result
    } finally {
      phaseRef.current = ''
      setPhase('')
    }
  }
  const send = async event => {
    event.preventDefault()
    if (phaseRef.current || disabled) return
    const normalized = phone.replace(/\D/g, '').slice(0, 11)
    if (!/^1[3-9]\d{9}$/.test(normalized)) return setError('请输入正确的手机号')
    return submit('send', async () => {
      const result = await onSave({ phone: normalized })
      if (result?.challengeId) {
        setChallenge(result)
        setCode('')
        setNow(Date.now())
      }
      return result
    }, '验证码发送失败，请稍后重试。')
  }
  const verify = async event => {
    event.preventDefault()
    if (phaseRef.current || disabled) return
    const normalized = code.replace(/\D/g, '').slice(0, 6)
    if (!/^\d{6}$/.test(normalized)) return setError('请输入 6 位短信验证码')
    return submit('verify', () => onSave({ challengeId: challenge.challengeId, code: normalized }), '验证失败，可重试；验证码过期请重新获取。')
  }
  const reset = () => { setChallenge(null); setCode(''); setError(''); setNow(Date.now()) }
  const resendReady = !challenge || now >= (challenge.resendAfter ?? 0)
  const busy = disabled || phase !== ''
  const phaseNote = phase === 'send' ? '正在等待短信发送，请完成登录页验证。'
    : phase === 'verify' ? '正在验证短信验证码…' : '点击「打开登录页」完成官方人机验证后，等待验证码发送。'
  const submitLabel = phase === 'send' ? '等待验证码…' : phase === 'verify' ? '验证中…' : challenge ? '验证并登录' : '获取验证码'
  return h('form', { className: 'eac-account-form', onSubmit: challenge ? verify : send },
    challenge ? h('label', { className: 'eac-field' },
      h('span', null, '短信验证码'),
      h('input', {
        className: 'eac-input', type: 'text', inputMode: 'numeric', autoComplete: 'one-time-code',
        required: true, disabled: busy, maxLength: 6, value: code, placeholder: '6 位验证码',
        onChange: event => setCode(event.target.value.replace(/\D/g, '').slice(0, 6)),
      }),
      h('p', { className: 'eac-params-note' }, challenge.maskedPhone ? `验证码已发送至 ${challenge.maskedPhone}。` : '验证码已发送。'))
      : h('label', { className: 'eac-field' },
        h('span', null, '手机号'),
        h('input', {
          className: 'eac-input', type: 'tel', inputMode: 'tel', autoComplete: 'tel',
          required: true, disabled: busy, maxLength: 11, value: phone, placeholder: '11 位手机号',
          onChange: event => setPhone(event.target.value.replace(/\D/g, '').slice(0, 11)),
        })),
    h('p', { className: 'eac-params-note' }, phaseNote),
    error ? h('p', { className: 'eac-model-reason', role: 'alert' }, error) : null,
    h('div', { className: 'eac-form-actions' },
      primary(submitLabel, undefined, busy, { type: 'submit' }),
      challenge ? button('重新获取', reset, busy || !resendReady) : null,
      onCancel ? button('取消', onCancel, false) : null))
}
export function PlanModelParams({ model, providerId, disabled, value, onSave }) {
  const [error, setError] = React.useState('')
  const [saved, setSaved] = React.useState(false)
  const [pending, setPending] = React.useState(false)
  const [outputDraft, setOutputDraft] = React.useState(null)
  const current = value ?? model.params ?? {}
  const locked = disabled || pending
  const contextCeiling = model.defaultContextWindow ?? model.contextWindow
  const effortLabels = model.thinkingToggle ? { off: '关闭', medium: '开启' } : EFFORT_LABELS
  const outputDefault = model.defaultMaxOutputLength ?? model.maxOutputLength
  const outputTiers = outputTiersForModel(model, providerId)
  const outputCeiling = modelOutputCeiling(model, providerId)
  const context = current.contextWindow == null ? contextCeiling : Number(current.contextWindow)
  const save = async patch => {
    if (locked) return false
    const next = { ...current, ...patch }
    const params = Object.fromEntries(['maxTokens', 'contextWindow', 'supportsImage', 'reasoningEffort']
      .filter(field => (next[field] ?? undefined) !== (model.params?.[field] ?? undefined))
      .map(field => [field, next[field] ?? null]))
    for (const field of ['maxTokens', 'contextWindow'].filter(field => Object.hasOwn(params, field))) {
      params[field] = params[field] == null || params[field] === '' ? null : Number(params[field])
      if (params[field] !== null && !modelTokenValue(params[field])) {
        setError('请输入 1 至 10,000,000 的整数。')
        return false
      }
    }
    if (params.maxTokens != null && outputCeiling && params.maxTokens > outputCeiling) {
      setError(`输出上限最多 ${formatTokens(outputCeiling)}。`)
      return false
    }
    if ((Object.hasOwn(params, 'maxTokens') || Object.hasOwn(params, 'contextWindow')) &&
      outputConflicts(next.maxTokens == null || next.maxTokens === '' ? outputDefault : Number(next.maxTokens), next.contextWindow == null ? contextCeiling : Number(next.contextWindow))) {
      setError('输出上限须小于上下文窗口。')
      return false
    }
    const editingOutput = Object.hasOwn(patch, 'maxTokens')
    if (!Object.keys(params).length) {
      if (editingOutput) { setOutputDraft(null); setError('') }
      return true
    }
    setPending(true); setError(''); setSaved(false)
    try {
      if (await onSave(params) !== false) {
        if (editingOutput) setOutputDraft(null)
        setSaved(true)
        return true
      }
    } catch { /* 保存失败时保留输入，允许用户重试。 */ }
    finally { setPending(false) }
    setError('保存失败，可重试。')
    return false
  }
  const choose = (label, field, selected, values, labels, fallback, fallbackLabel) => h('label', { className: 'eac-field', key: label },
    h('span', null, label), h('select', { className: 'eac-input', value: selected ?? fallback ?? '', disabled: locked,
      onChange: event => { const next = event.target.value === fallback ? '' : event.target.value; void save({ [field]: field === 'reasoningEffort' ? next || null : next === '' ? null : next === 'true' }) } },
    fallback ? null : h('option', { value: '' }, fallbackLabel),
    ...values.map(option => h('option', { key: option, value: option }, labels?.[option] ?? option))))
  const commitOutput = async () => {
    if (outputDraft === null) return
    const raw = outputDraft.trim()
    const patch = { maxTokens: raw === '' ? null : Number(raw) }
    await save(patch)
  }
  return h('div', { className: 'eac-params', 'aria-label': modelDisplayName(model) + ' 的模型设置' },
    modelTokenValue(contextCeiling) || modelTokenValue(Number(current.contextWindow))
      ? ContextWindowField({ capacity: contextCeiling, exact: model.contextOptions, override: Number(current.contextWindow), reserve: Number(current.maxTokens || outputDefault),
        disabled: locked, onChange: next => void save({ contextWindow: next }) }) : null,
    outputTiers.length || current.maxTokens != null ? h('div', { className: 'eac-param-group' },
      h('p', { className: 'eac-group-title' }, '输出上限'),
      h('div', { className: 'eac-tier-row', role: 'group', 'aria-label': '输出上限' },
        ...outputButtons({ choices: outputChoices(outputTiers, outputDefault), value: current.maxTokens || null,
          context, disabled: locked, onChange: next => void save({ maxTokens: next }) })),
      h('input', { className: 'eac-input', type: 'number', inputMode: 'numeric', min: 1, max: outputCeiling ?? 10_000_000,
        step: 1, disabled: locked, 'aria-label': '自定义输出上限', value: outputDraft ?? current.maxTokens ?? '', placeholder: '自定义 Token 数',
        onChange: event => setOutputDraft(event.target.value),
        onBlur: () => { void commitOutput() },
        onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); void commitOutput() } } })) : null,
    h('div', { className: 'eac-param-grid' },
      (model.efforts?.length || model.thinkingLevels?.length) ? choose('默认思考档位', 'reasoningEffort', current.reasoningEffort, model.efforts ?? model.thinkingLevels,
        effortLabels,
        (model.efforts ?? model.thinkingLevels)?.includes(model.defaultEffort) ? model.defaultEffort : null, model.thinkingAutomatic ? '自动（跟随上游）' : '清除覆盖') : null,
      choose('图片输入', 'supportsImage', current.supportsImage == null ? undefined : String(current.supportsImage), ['true', 'false'],
        { true: '开启', false: '关闭' },
        model.defaultVision === null ? null : String(model.defaultVision), '自动')),
    pending ? h('p', { className: 'eac-params-note', role: 'status' }, '正在保存…') : null,
    error ? h('p', { className: 'eac-model-reason', role: 'alert' }, error) : null,
    saved && !pending && !error ? h('p', { className: 'eac-params-note', role: 'status' }, '已保存。') : null,
    h('div', { className: 'eac-form-actions' },
      button('恢复默认', () => void save({ maxTokens: null, contextWindow: null, supportsImage: null, reasoningEffort: null }), locked)))
}

const COT_GUARD_FIELDS = Object.freeze([
  { key: 'maxResumes', label: '自动续跑上限', step: 1 },
  { key: 'windowChars', label: '检测窗口（字符）', step: 100 },
  { key: 'holdRepeatChars', label: '暂存阈值（字符）', step: 20 },
  { key: 'cutRepeatChars', label: '切断阈值（字符）', step: 20 },
  { key: 'minCycleRepeats', label: '周期最少重复次', step: 1 },
  { key: 'minPoolUnits', label: '子句池最少句数', step: 1 },
  { key: 'maxPoolKinds', label: '子句池最大句型数', step: 1 },
  { key: 'poolShare', label: '子句池重复占比', step: 0.01 },
])

export function CotLoopGuardForm({ value, disabled, onSave }) {
  const current = normalizeCotLoopGuardOptions(value)
  const [draft, setDraft] = React.useState(() => Object.fromEntries(COT_GUARD_FIELDS.map(f => [f.key, String(current[f.key])])))
  const [error, setError] = React.useState('')
  const signature = COT_GUARD_FIELDS.map(f => current[f.key]).join(',')
  React.useEffect(() => {
    setDraft(Object.fromEntries(COT_GUARD_FIELDS.map(f => [f.key, String(current[f.key])])))
    setError('')
  }, [signature])
  const submit = async event => {
    event.preventDefault()
    const patch = {}
    for (const field of COT_GUARD_FIELDS) {
      const raw = String(draft[field.key] ?? '').trim()
      if (!raw) { setError(`请填写${field.label}。`); return }
      const parsed = Number(raw)
      if (!Number.isFinite(parsed)) { setError(`${field.label}须为有效数字。`); return }
      patch[field.key] = parsed
    }
    const check = validateCotLoopGuardPatch(patch, current)
    if (!check.ok) { setError(`${check.error}。`); return }
    setError('')
    const ok = await onSave({ cotLoopGuardOptions: patch }, { globalNotice: true })
    if (!ok) setError('保存失败，请重试。')
  }
  const reset = async () => {
    setError('')
    const ok = await onSave({ cotLoopGuardOptions: null }, { globalNotice: true })
    if (!ok) setError('恢复默认失败，请重试。')
  }
  return h('form', { className: 'eac-params', onSubmit: submit, noValidate: true, 'aria-label': '思考循环保护检测参数' },
    h('div', { className: 'eac-param-grid' },
      ...COT_GUARD_FIELDS.map(field => {
        const rule = COT_LOOP_GUARD_BOUNDS[field.key]
        return h('label', { className: 'eac-field', key: field.key },
          h('span', null, field.label),
          h('input', {
            className: 'eac-input', type: 'number', inputMode: rule.integer ? 'numeric' : 'decimal',
            min: rule.min, max: rule.max, step: field.step, disabled,
            value: draft[field.key] ?? '',
            onChange: event => { setError(''); setDraft(prev => ({ ...prev, [field.key]: event.target.value })) },
          }))
      })),
    error ? h('p', { className: 'eac-model-reason', role: 'alert' }, error) : null,
    h('div', { className: 'eac-form-actions' },
      primary('保存参数', undefined, disabled, { type: 'submit' }),
      button('恢复默认', () => void reset(), disabled)))
}
