// 浏览器转接画面：官方页留在本机无头浏览器，设置页只镜像画面并转发明确输入。
// 状态按「渠道 + 登录代次」隔离；旧帧的异步图片加载不能覆盖新帧。
const RELAY_FRAME_TOKEN = Symbol('unified-router-relay-frame')
let relayDrag = null
let relaySuppressClick = null

export function RelayPanel({ frame, ui, providerId }) {
  if (!frame?.image && !frame?.url) return null
  if (frame.provider && providerId && frame.provider !== providerId) return null
  const owner = frame.provider ?? providerId
  const session = frame.session ?? null
  const sameRelay = record => !!record && record.owner === owner && record.session === session
  const send = event => {
    if (frame.inputCall) ui.act(...frame.inputCall, event)
  }
  const coords = e => {
    const rect = e.currentTarget.getBoundingClientRect()
    return { x: (e.clientX - rect.left) / rect.width * (frame.width || 390), y: (e.clientY - rect.top) / rect.height * (frame.height || 844) }
  }
  const primaryPointer = e => typeof e.button !== 'number' || e.button === 0
  const onDown = e => {
    if (!primaryPointer(e)) return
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
    if (!primaryPointer(e)) return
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
  // canvas 避免 Android WebView 接管 img 的图片手势；代次标记防止旧 Image.onload 晚到。
  const canvasRef = el => {
    if (!el || !frame?.image || typeof Image !== 'function') return
    const token = {}
    el[RELAY_FRAME_TOKEN] = token
    const ctx = el.getContext?.('2d')
    if (!ctx) return
    const img = new Image()
    img.onload = () => {
      if (el[RELAY_FRAME_TOKEN] !== token) return
      try { ctx.drawImage(img, 0, 0, el.width, el.height) } catch { /* 帧已过期 */ }
    }
    img.src = frame.image
  }
  const clearPointer = e => {
    if (sameRelay(relayDrag) && relayDrag.pointerId === e.pointerId) relayDrag = null
  }
  return h('div', { className: 'eac-relay-panel', key: `relay:${owner}:${session}` },
    h('p', { className: 'eac-muted eac-relay-url' }, frame.url || '官方登录页'),
    h('canvas', {
      ref: canvasRef, width: frame.width || 390, height: frame.height || 844,
      className: `eac-relay-frame${(frame.width || 390) > 600 ? ' is-wide' : ''}`,
      role: 'img', 'aria-label': '官方登录页画面；页面按钮与滑块使用指针操作，文字可用下方输入框发送',
      onPointerDown: onDown, onPointerMove: onMove, onPointerUp: onUp, onClick,
      onPointerCancel: clearPointer, onLostPointerCapture: clearPointer,
    }),
    h('div', { className: 'eac-relay-input' },
      h('input', {
        type: 'text', placeholder: '点击页面输入框后，在此输入文字',
        ref: el => { inputRef = el },
        className: 'eac-input eac-relay-text', 'aria-label': '输入到官方登录页的文字', autoComplete: 'off', spellCheck: false,
        onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); sendText() } },
      }),
      button('发送', sendText, false, { key: 'relay-send' }),
      button(frame.cancelLabel || '取消登录', () => {
        if (ui.providerId && owner && ui.providerId !== owner) return
        if (frame.cancelCall) ui.act(...frame.cancelCall)
      }, false, { key: 'relay-cancel' }),
    ),
    h('p', { className: 'eac-muted eac-relay-help' }, '画面来自本机无头浏览器，输入直接转发到官方页面。滑块请直接在画面上拖动。'))
}
