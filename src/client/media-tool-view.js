// 会话媒体工具卡片（语音 / 视频）。keyed 槽按工具名分派（不是按当前模型/渠道）。
// 卡片骨架改编自本仓库 image-tool-view.js；其媒体交互片段的原始出处、Apache-2.0
// 许可及 NOTICE 见 lib/third-party-licenses/README.md。
//
// ⚠️ MediaToolView 本体**不持有 Hook**：交互状态封装在具名子组件里（以元素形式
// 渲染），静态内容（状态徽标 / 规格 / 播放器 / 详情）由普通函数直接求值。离线
// React 桩按调用顺序共享 Hook 槽，顶层用 Hook 会污染随后单独渲染的子组件。
//
// 动作纪律（P1）：
// - 媒体 URL 只认 presentationMeta.mediaUrl 的**同源能力路由**（Host 鉴权 +
//   session 绑定 + capability token），绝不播放上游签名 URL 或任意地址。
// - 音频 / 视频都不自动播放（controls + preload="metadata"，无 autoPlay）。
// - pending / interrupted / submission-unknown 只复制任务号与查询指引，
//   不自动发送创建提示，也不把 session.cancel 冒充单工具取消。
// - submission-unknown 不显示重试；failed 只有宿主明确「未提交」（retryable）
//   时才给重试入口。
const MEDIA_TOOL_SLOT = 'tool.call.toolview'
const MEDIA_TOOLS = {
  audio_generate: { title: '生成语音', kind: 'audio' },
  audio_transcribe: { title: '语音转写', kind: 'transcribe' },
  video_generate: { title: '生成视频', kind: 'video' },
  video_task_status: { title: '视频任务状态', kind: 'video-status' },
  // 旧云知声合成工具：历史会话的工具块仍叫这个名字，复用同一张音频卡
  //（新产物带同源 mediaUrl 时可播放；旧记录无 meta 则降级为文本）。
  unisound_synthesize: { title: '云知声语音合成', kind: 'audio' },
}
// 同源媒体文件路由（lib/media-file-route.js）：只接受带 sessionId / mediaId /
// capability token 的相对地址；任何绝对 URL、协议相对地址或夹带字符都拒绝。
const MEDIA_FILE_ROUTE = '/api/unified-router/media/file?'
const MEDIA_STATES = {
  submitting: { label: '提交中…', tone: 'busy' },
  pending: { label: '等待上游完成', tone: 'busy' },
  running: { label: '生成中…', tone: 'busy' },
  downloading: { label: '下载中…', tone: 'busy' },
  done: { label: '已完成', tone: 'success' },
  failed: { label: '失败', tone: 'error' },
  canceled: { label: '已取消', tone: 'warn' },
  'task-expired': { label: '任务已过期', tone: 'warn' },
  interrupted: { label: '已中断', tone: 'warn' },
  'submission-unknown': { label: '提交结果未知', tone: 'warn' },
}
// 这些状态只提供「复制任务号 / 复制查询指引」，不提供重试或取消。
// running / downloading 同样是远端在途：停止本地等待不等于取消上游计费。
const MEDIA_WAITING_STATES = new Set(['submitting', 'pending', 'running', 'downloading', 'interrupted', 'submission-unknown'])
const MEDIA_INTERRUPT_PHASES = { poll: '轮询中断', download: '下载中断', 'auth-changed': '凭据已变化' }
const MEDIA_EXTENSIONS = new Map([
  ['audio/mpeg', 'mp3'], ['audio/mp3', 'mp3'], ['audio/wav', 'wav'], ['audio/x-wav', 'wav'],
  ['audio/opus', 'opus'], ['audio/ogg', 'ogg'], ['video/mp4', 'mp4'], ['video/webm', 'webm'],
])

function mediaText(content) {
  if (!Array.isArray(content)) return ''
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text.trim()).filter(Boolean).join('\n')
}

// presentationMeta **只信 block.meta**。嵌套调用不持久化 meta 时，回退解析结果
// 文本里的 canonical JSON，但仅用于显示（状态 / 任务号 / 文本）；capability token、
// mediaUrl、附件引用与 retryable 绝不从文本恢复——文本是模型可见面，不是授权面。
const MEDIA_TEXT_FALLBACK_KEYS = ['state', 'taskId', 'mediaId', 'phase', 'message', 'text', 'provider', 'model', 'tasks']
function mediaMeta(block) {
  const meta = block?.meta
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) return meta
  const raw = mediaText(block?.content)
  if (!raw.startsWith('{') || !raw.endsWith('}')) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const display = {}
    for (const key of MEDIA_TEXT_FALLBACK_KEYS) if (Object.hasOwn(parsed, key)) display[key] = parsed[key]
    // 列表项同样只保留显示字段：文本里的 capability / mediaUrl / 附件 / retryable 不采用。
    if (Array.isArray(display.tasks)) display.tasks = display.tasks.map(mediaDisplayTask)
    return display
  } catch { return {} }
}

function mediaDisplayTask(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return {}
  const display = {}
  for (const key of MEDIA_TEXT_FALLBACK_KEYS) if (Object.hasOwn(item, key)) display[key] = item[key]
  return display
}

function mediaStateOf(meta, failed) {
  if (failed) return 'failed'
  const state = typeof meta?.state === 'string' ? meta.state : ''
  return Object.hasOwn(MEDIA_STATES, state) ? state : 'done'
}

// 同源能力路由校验：缺参、夹带空白/引号/井号、绝对或协议相对地址一律拒绝。
// 会话与媒体绑定：query 里的 sessionId / mediaId 必须分别与 owner.sessionId、
// meta.mediaId 完全一致；任一不符（含 owner 缺席 sessionId、meta 缺席 mediaId）
// 一律拒绝播放——capability token 只授原会话原媒体的只读能力。
function mediaUrl(value, sessionId, mediaId) {
  if (typeof value !== 'string' || value.length > 2048 || !value.startsWith(MEDIA_FILE_ROUTE)) return ''
  if (/[\s"'<>\\]/.test(value) || value.includes('#')) return ''
  const session = value.match(/[?&]sessionId=([^&]+)/)
  const media = value.match(/[?&]mediaId=([^&]+)/)
  if (!session || !media || !/[?&]token=[^&]+/.test(value)) return ''
  if (typeof sessionId !== 'string' || sessionId === '') return ''
  if (typeof mediaId !== 'string' || mediaId === '') return ''
  // 宿主按原样写参数；若做了百分号编码，解码后仍须完全一致。
  if (!mediaParamEquals(session[1], sessionId) || !mediaParamEquals(media[1], mediaId)) return ''
  return value
}

function mediaParamEquals(raw, expected) {
  if (raw === expected) return true
  try { return decodeURIComponent(raw) === expected } catch { return false }
}

function mediaAttachment(meta) {
  const ref = meta?.attachment ?? meta?.audio ?? meta?.video
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return null
  if (typeof ref.attachmentId !== 'string' || !ref.attachmentId) return null
  if (!Number.isSafeInteger(ref.bytes) || ref.bytes <= 0) return null
  return { attachmentId: ref.attachmentId, name: typeof ref.name === 'string' ? ref.name : '', bytes: ref.bytes }
}

function mediaBytes(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return ''
  if (bytes < 1e3) return `${bytes} B`
  if (bytes < 1e6) return `${(bytes / 1e3).toFixed(bytes < 1e4 ? 1 : 0)} KB`
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`
}

function mediaFilename(attachment, mediaType, kind) {
  const name = typeof attachment?.name === 'string' ? attachment.name.split(/[/\\]/).at(-1).trim() : ''
  if (name && /\.[a-z0-9]+$/i.test(name)) return name
  const extension = MEDIA_EXTENSIONS.get(mediaType) || (kind === 'audio' ? 'mp3' : 'mp4')
  return `${name || (kind === 'audio' ? '语音' : '视频')}.${extension}`
}

function mediaSpecLine(meta, attachment, kind) {
  const parts = []
  const provider = text(meta?.provider, 64)
  const model = text(meta?.model, 160)
  if (provider && model) parts.push(`${provider}/${model}`)
  else if (model) parts.push(model)
  const mediaType = text(meta?.mediaType, 64)
  if (mediaType) parts.push(mediaType)
  if (attachment) parts.push(mediaBytes(attachment.bytes))
  const facts = meta?.video ?? meta?.audio ?? {}
  const width = Number.isSafeInteger(meta?.width) ? meta.width : Number.isSafeInteger(facts.width) ? facts.width : 0
  const height = Number.isSafeInteger(meta?.height) ? meta.height : Number.isSafeInteger(facts.height) ? facts.height : 0
  if (width > 0 && height > 0) parts.push(`${width}×${height}`)
  const seconds = Number.isFinite(meta?.durationSeconds) ? meta.durationSeconds
    : Number.isFinite(facts.durationSeconds) ? facts.durationSeconds
      : Number.isFinite(facts.durationMs) ? facts.durationMs / 1000 : null
  if (seconds !== null && seconds > 0) parts.push(`时长 ${Math.round(seconds * 10) / 10} 秒`)
  const credits = meta?.usage?.credits
  if (Number.isFinite(credits) && credits > 0) parts.push(`消耗 ${credits} 积分`)
  return parts.filter(Boolean).join(' · ')
}

// 调用参数：优先宿主惰性读取器 block.args（三态通用），回退 argsRaw JSON。
function mediaArgs(block) {
  const args = block?.args
  const readText = key => {
    if (args && typeof args.text === 'function') {
      const value = args.text(key)
      if (typeof value === 'string') return value
    }
    return undefined
  }
  let parsed
  const raw = typeof block?.argsRaw === 'string' ? block.argsRaw
    : typeof block?.call?.argsRaw === 'string' ? block.call.argsRaw : ''
  if (raw) { try { parsed = JSON.parse(raw) } catch { parsed = undefined } }
  const pick = key => readText(key) ?? (typeof parsed?.[key] === 'string' ? parsed[key] : '')
  return { prompt: pick('prompt').trim(), text: pick('text').trim(), taskId: pick('task_id').trim() }
}

// 查询指引：只查询既有任务，不是创建提示；用户粘贴后由模型调 video_task_status。
function mediaQueryText(taskId) {
  return `请用 video_task_status 查询视频任务 ${taskId} 的状态与结果。`
}

// 重试跟随提示词：仅在宿主明确「未提交」时使用，把原参数交回模型再次调用。
function mediaFollowUp(toolName, args, kind) {
  if (kind === 'audio') return `再合成一段语音，使用 ${toolName}，文本：\n${args.text}`
  return `再生成一个视频，使用 ${toolName}，提示词：\n${args.prompt}`
}

// 复制按钮（具名子组件，自带 pending/copied/failed 反馈）。
function MediaToolCopyButton({ value, label }) {
  const [state, setState] = React.useState('idle')
  const alive = React.useRef(true)
  React.useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  React.useEffect(() => {
    if (state === 'idle') return
    const timer = setTimeout(() => { if (alive.current) setState('idle') }, 2000)
    return () => clearTimeout(timer)
  }, [state])
  const copy = () => {
    if (!navigator.clipboard?.writeText) { setState('failed'); return }
    setState('pending')
    Promise.resolve().then(() => navigator.clipboard.writeText(value))
      .then(() => { if (alive.current) setState('copied') })
      .catch(() => { if (alive.current) setState('failed') })
  }
  const caption = state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : state === 'pending' ? '复制中…' : label
  return h('button', { type: 'button', className: 'eac-button', onClick: copy }, caption)
}

// 重试按钮（具名子组件）：经 sessions.binding(sessionId).session.prompt(…, 'queue')
// 发送跟随提示。sessions / sessionId 缺席时隐藏。绝不提供 session.cancel。
function MediaToolRetryButton({ sessionId, sessions, content, label, busyLabel }) {
  const [state, setState] = React.useState('idle')
  const alive = React.useRef(true)
  React.useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const enabled = typeof sessionId === 'string' && sessionId !== '' && sessions && typeof sessions.binding === 'function'
  if (!enabled) return null
  const onClick = () => {
    if (state === 'pending') return
    const session = sessions.binding(sessionId)?.session
    if (!session) { setState('failed'); return }
    setState('pending')
    Promise.resolve().then(() => session.prompt([{ type: 'text', text: content }], 'queue'))
      .then(result => { if (alive.current) setState(result?.ok === true ? 'idle' : 'failed') })
      .catch(() => { if (alive.current) setState('failed') })
  }
  return h('button', {
    type: 'button', className: 'eac-button',
    disabled: state === 'pending', 'aria-busy': state === 'pending', onClick,
  }, state === 'pending' ? busyLabel : state === 'failed' ? '操作失败' : label)
}

// 播放器（静态，普通函数直接求值）：不自动播放，URL 已通过同源能力路由校验。
function MediaToolPlayer({ url, kind, name }) {
  const onError = event => {
    const target = event?.currentTarget
    if (target) target.hidden = true
    const fallback = target?.nextElementSibling
    if (fallback?.dataset?.mediaFallback === 'true') fallback.hidden = false
  }
  const media = kind === 'audio'
    ? h('audio', { className: 'eac-media-audio', src: url, controls: true, preload: 'metadata', 'aria-label': name, onError })
    : h('video', { className: 'eac-media-video', src: url, controls: true, playsInline: true, preload: 'metadata', 'aria-label': name, onError })
  const fallback = h('p', { className: 'eac-media-muted', role: 'status', hidden: true, 'data-media-fallback': 'true' },
    '媒体播放失败（可能已过期或会话已重置）。')
  return h(React.Fragment, null, media, fallback)
}

// 详情折叠（静态，普通函数直接求值）。
function MediaToolDetails({ args, taskId, resultText, transcript }) {
  const source = args.prompt || args.text
  const hasText = resultText !== '' && resultText !== transcript
  if (!source && !taskId && !hasText && !transcript) return null
  return h('details', { className: 'eac-media-details' },
    h('summary', null, '详细信息'),
    h('div', { className: 'eac-media-details-body' },
      source ? h('section', { className: 'eac-media-section' },
        h('strong', null, args.prompt ? '提示词' : '文本'), h('pre', { className: 'eac-media-prompt' }, source)) : null,
      transcript ? h('section', { className: 'eac-media-section' },
        h('strong', null, '转写文本'), h('pre', { className: 'eac-media-prompt' }, transcript)) : null,
      taskId ? h('section', { className: 'eac-media-section' },
        h('strong', null, '任务号'), h('span', { className: 'eac-media-handle' }, taskId)) : null,
      hasText ? h('section', { className: 'eac-media-section' },
        h('strong', null, '结果文本'), h('pre', { className: 'eac-media-prompt' }, resultText)) : null))
}

// 等待 / 中断 / 提交未知：只给复制任务号与查询指引，不给重试或取消。
function mediaWaitingBody({ state, meta, taskId, resultText }) {
  const phase = MEDIA_INTERRUPT_PHASES[meta?.phase] ?? ''
  const warning = state === 'submission-unknown' || state === 'submitting'
    ? '创建请求可能已出站但未收到回执：请先用任务号查询，不要重复创建；重复创建可能再次计费。'
    : state === 'interrupted'
      ? `等待已中断${phase ? `（${phase}）` : ''}，任务可能仍在远端进行。复制下方查询指引，随时查看进度与结果。`
      : '任务仍在远端进行；停止等待不等于取消上游计费。'
  return h('div', { className: 'eac-media-waiting' },
    h('p', { className: 'eac-media-warning', role: state === 'submission-unknown' ? 'alert' : 'status' }, warning),
    meta?.phase === 'auth-changed' ? h('p', { className: 'eac-media-muted' }, '凭据已变化：请确认当前 Key / 账号后再查询原任务。') : null,
    resultText ? h('p', { className: 'eac-media-muted' }, resultText) : null,
    taskId ? h('div', { className: 'eac-media-actions' },
      h(MediaToolCopyButton, { key: 'copy-id', value: taskId, label: '复制任务号' }),
      h(MediaToolCopyButton, { key: 'copy-query', value: mediaQueryText(taskId), label: '复制查询指引' })) : null)
}

// 完成态：播放器（有同源 URL 才渲染）+ 下载 + 复制原文 + 详情。
function mediaDoneBody({ kind, meta, url, attachment, args, resultText, taskId }) {
  const filename = mediaFilename(attachment, text(meta?.mediaType, 64), kind)
  const source = args.prompt || args.text
  return h('div', { className: 'eac-media-done' },
    url ? MediaToolPlayer({ url, kind, name: filename })
      : h('p', { role: 'status' }, resultText || '媒体暂不可播放。'),
    h('div', { className: 'eac-media-actions' },
      url ? h('a', { className: 'eac-button', href: url, download: filename }, kind === 'audio' ? '下载音频' : '下载视频') : null,
      source ? h(MediaToolCopyButton, { value: source, label: kind === 'audio' ? '复制文本' : '复制提示词' }) : null),
    MediaToolDetails({ args, taskId, resultText }))
}

function mediaErrorBody({ kind, meta, args, resultText, toolName, sessionId, sessions }) {
  const message = resultText || text(meta?.message, 300) || '媒体工具调用失败。'
  // 只有宿主明确「未提交」（retryable: true）才允许重试；结果不明一律不给。
  const canRetry = (kind === 'video' || kind === 'audio') && meta?.retryable === true
    && (kind === 'audio' ? args.text !== '' : args.prompt !== '')
  return h('div', { className: 'eac-media-error' },
    h('p', { role: 'alert' }, message),
    canRetry ? h(MediaToolRetryButton, { sessionId, sessions, content: mediaFollowUp(toolName, args, kind), label: '重试', busyLabel: '发送中…' }) : null)
}

function MediaToolView(props) {
  const owner = props.owner ?? props
  const { phase, block, toolName, sessionId } = owner
  const sessions = props.sessions
  const title = props.mediaToolTitle
  const kind = props.mediaToolKind ?? 'video'
  const settled = phase === 'result' || (phase === undefined && block?.kind === 'tool-result')
  const failed = settled && block?.isError === true
  const meta = settled ? mediaMeta(block) : {}
  const args = mediaArgs(block)
  const resultText = settled ? mediaText(block?.content) : ''
  const state = settled ? mediaStateOf(meta, failed) : ''
  const status = !settled
    ? { label: kind === 'transcribe' ? '转写中…' : kind === 'audio' ? '合成中…' : '生成中…', tone: 'busy' }
    : MEDIA_STATES[state] ?? MEDIA_STATES.done
  const taskId = text(meta.taskId, 64) || text(meta.mediaId, 64)
  // 播放绑定以 meta.mediaId 为准（设计：taskId 与 mediaId 同值）；缺席时不播放。
  const mediaId = text(meta.mediaId, 64) || text(meta.taskId, 64)
  const attachment = mediaAttachment(meta)
  const url = state === 'done' ? mediaUrl(meta.mediaUrl, sessionId, mediaId) : ''
  const specLine = settled ? mediaSpecLine(meta, attachment, kind) : ''

  let body
  if (!settled) {
    const source = args.prompt || args.text
    body = h('div', { className: 'eac-media-pending' },
      source ? h('pre', { className: 'eac-media-prompt' }, source)
        : h('span', { className: 'eac-media-muted', role: 'status' }, '正在接收参数…'),
      h('progress', { className: 'eac-media-progress', 'aria-label': status.label }),
      // P1 不提供单工具取消：session.cancel 取消的是整个会话，不能冒充单任务取消。
      kind === 'video'
        ? h('p', { className: 'eac-media-muted' }, '视频为异步任务；提交后可在结果中复制任务号查询进度。')
        : null)
  } else if (kind === 'transcribe') {
    const transcript = text(meta.text, 20000) || resultText
    body = failed
      ? mediaErrorBody({ kind, meta, args, resultText, toolName, sessionId, sessions })
      : h('div', { className: 'eac-media-done' },
        transcript ? h('pre', { className: 'eac-media-prompt' }, transcript) : h('p', { role: 'status' }, '没有转写文本。'),
        transcript ? h('div', { className: 'eac-media-actions' },
          h(MediaToolCopyButton, { value: transcript, label: '复制转写文本' })) : null,
        MediaToolDetails({ args, taskId, resultText, transcript }))
  } else if (kind === 'video-status' && Array.isArray(meta.tasks)) {
    // 任务列表：逐条渲染状态与复制入口；done 且带同源 URL 的任务可播放。
    body = meta.tasks.length === 0
      ? h('p', { className: 'eac-media-muted', role: 'status' }, '当前会话没有视频任务。')
      : h('div', { className: 'eac-media-tasklist' }, meta.tasks.slice(0, 20).map((task, index) => {
      const item = task && typeof task === 'object' && !Array.isArray(task) ? task : {}
      const itemState = mediaStateOf(item, false)
      const itemId = text(item.taskId, 64) || text(item.mediaId, 64)
      const itemMediaId = text(item.mediaId, 64) || text(item.taskId, 64)
      const itemUrl = itemState === 'done' ? mediaUrl(item.mediaUrl, sessionId, itemMediaId) : ''
      const itemStatus = MEDIA_STATES[itemState] ?? MEDIA_STATES.done
      return h('div', { className: 'eac-media-task', key: itemId || index },
        h('div', { className: 'eac-media-head' },
          h('span', { className: 'eac-media-status', 'data-tone': itemStatus.tone, role: 'status' }, itemStatus.label),
          itemId ? h('span', { className: 'eac-media-handle' }, itemId) : null),
        MEDIA_WAITING_STATES.has(itemState)
          ? mediaWaitingBody({ state: itemState, meta: item, taskId: itemId, resultText: '' })
          : itemState === 'done'
            ? mediaDoneBody({ kind: 'video', meta: item, url: itemUrl, attachment: mediaAttachment(item), args: { prompt: '', text: '' }, resultText: text(item.message, 300), taskId: itemId })
            : h('p', { className: 'eac-media-muted' }, text(item.message, 300) || itemStatus.label))
    }))
  } else if (state === 'failed') {
    body = mediaErrorBody({ kind, meta, args, resultText, toolName, sessionId, sessions })
  } else if (MEDIA_WAITING_STATES.has(state)) {
    body = mediaWaitingBody({ state, meta, taskId, resultText })
  } else if (state === 'done') {
    body = mediaDoneBody({ kind, meta, url, attachment, args, resultText, taskId })
  } else {
    // canceled / task-expired 是远程终态：如实呈现，不给重试。
    body = h('div', { className: 'eac-media-error' },
      h('p', { role: 'status' }, resultText || text(meta.message, 300) || status.label))
  }

  return h('section', { className: 'eac-media-result', 'aria-label': title },
    h('header', { className: 'eac-media-head' },
      h('strong', { className: 'eac-media-title' }, title),
      h('span', { className: 'eac-media-status', 'data-tone': status.tone, role: 'status' }, status.label)),
    specLine ? h('div', { className: 'eac-media-spec' }, specLine) : null,
    body)
}

// 稳定的 sessions 引用座：基础卡注册一次（键不重复），sessions 服务后到时只更新
// 引用，inject() 每次渲染读当前值。服务缺席时返回 null，重试按钮自动隐藏，
// 复制任务号 / 查询指引等基础动作不受影响。
function createMediaSessionsFacade(initial) {
  let current = initial && typeof initial.binding === 'function' ? initial : null
  return {
    get: () => current,
    set(service) { current = service && typeof service.binding === 'function' ? service : null },
  }
}

export function registerMediaToolViews(ctx) {
  const facade = createMediaSessionsFacade(null)
  // 基础卡无条件注册一次：不依赖 sessions 服务是否缺席。单个 key 注册冲突
  //（如同名 toolview 已被其它插件占用）只跳过该 key，不中断整个 generator。
  ctx.slots.inject(MEDIA_TOOL_SLOT, function* () {
    for (const [key, meta] of Object.entries(MEDIA_TOOLS)) {
      let dispose
      try {
        dispose = ctx.slots.register({
          name: MEDIA_TOOL_SLOT, key,
          inject: () => ({ mediaToolTitle: meta.title, mediaToolKind: meta.kind, sessions: facade.get() }),
        }, MediaToolView)
      } catch { continue }
      yield dispose
    }
  })
  // sessions 服务存在时更新引用（重试入口随之可用）；缺席 / 注入失败只保留基础卡。
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['sessions'], scope => {
        facade.set(scope.sessions)
        return () => facade.set(null)
      })
    } catch { /* 服务缺席：基础卡已注册，重试按钮隐藏 */ }
  }
}