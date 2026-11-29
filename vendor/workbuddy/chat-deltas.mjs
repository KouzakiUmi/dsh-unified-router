// Local backport for the WorkBuddy chat wire format. Accept complete SSE events from
// the existing stream parser; never merge across a change in metadata, choices or tools.
export function workBuddyChatDeltas() {
  let held, timer
  const encoder = new TextEncoder()
  const encode = text => encoder.encode(text + '\n\n')
  function clear() {
    clearTimeout(timer)
    timer = held = undefined
  }
  function flush(controller) {
    const block = held
    clear()
    if (!block) return
    block.delta[block.field] = block.text
    controller.enqueue(encode('data: ' + JSON.stringify(block.frame)))
  }
  function event(raw, controller) {
    let frame
    if (/^data:[^\n]*$/.test(raw)) {
      try { frame = JSON.parse(raw.slice(5)) } catch { /* e.g. [DONE] */ }
    }
    const choices = frame?.choices
    let changed = false
    for (const choice of Array.isArray(choices) ? choices : []) {
      if (Array.isArray(choice?.delta?.tool_calls) && choice.delta.tool_calls.length === 0) {
        delete choice.delta.tool_calls
        changed = true
      }
    }
    const choice = Array.isArray(choices) && choices.length === 1 ? choices[0] : null
    const delta = choice?.delta
    const field = typeof delta?.reasoning_content === 'string' && delta.reasoning_content ? 'reasoning_content' : 'reasoning'
    const text = delta?.[field]
    if (typeof text !== 'string' || !text || choice.finish_reason || frame.usage != null ||
        Object.entries(delta).some(([k, v]) => k !== field && k !== 'role' && v != null && v !== '')) {
      flush(controller)
      controller.enqueue(encode(changed ? 'data: ' + JSON.stringify(frame) : raw))
      return
    }
    delta[field] = ''
    const key = JSON.stringify(frame)
    if (held && (held.key !== key || held.field !== field)) flush(controller)
    if (!held) {
      held = { key, frame, delta, field, text: '' }
      timer = setTimeout(() => {
        // A source error may already have errored the readable side.
        if (controller.desiredSize == null) clear()
        else flush(controller)
      }, 300)
    }
    held.text += text
    if (held.text.length >= 8192) flush(controller)
  }
  return { event, flush, clear }
}
