function chatMessage(message) {
  if (message.role === 'assistant' && message.content === null && message.tool_calls?.length) return { ...message, content: '' }
  const blocks = message.content
  if (message.role !== 'user' || !Array.isArray(blocks) || blocks.length !== 1) return message
  const first = blocks[0]
  if (first?.type !== 'text' || typeof first.text !== 'string' || Object.keys(first).some(key => key !== 'type' && key !== 'text')) return message
  return { ...message, content: first.text }
}

function messagesPayload(payload) {
  const messages = payload.messages.map((message, index) => {
    if (!Array.isArray(message.content)) return message
    const content = message.content.map((item, position) => {
      const block = { ...item }
      if (block.type === 'tool_result' && block.is_error === false) delete block.is_error
      if (block.type !== 'thinking' && block.type !== 'redacted_thinking' &&
        index >= payload.messages.length - 2 && position === message.content.length - 1) {
        block.cache_control ??= { type: 'ephemeral' }
      }
      return block
    })
    return { ...message, content }
  })
  return {
    ...payload, messages,
    ...(Array.isArray(payload.tools) ? {
      tools: payload.tools.map(tool => {
        const result = { ...tool }
        if (result.eager_input_streaming === true) delete result.eager_input_streaming
        if (result.cache_control?.type === 'ephemeral') delete result.cache_control
        return result
      }),
    } : {}),
  }
}

function responsesPayload(payload) {
  const reasoning = !/^(gpt-3|gpt-4|chatgpt-4o|gpt-5-chat)/.test(payload.model)
  const input = payload.input.map(item => {
    if (reasoning && item.role === 'system') return { ...item, role: 'developer' }
    if (item.role === 'assistant' && item.type === 'message' && item.status === 'completed' && !item.phase &&
      Array.isArray(item.content) && item.content.every(block => block.type === 'output_text' && !block.annotations?.length)) {
      const { type, id, status, ...message } = item
      return {
        ...message,
        ...(id && !/^msg_pi_\d+(?:_\d+)?$/.test(id) ? { id } : {}),
        content: item.content.map(({ annotations, ...block }) => block),
      }
    }
    if (item.type !== 'function_call' || item.status !== 'completed') return item
    const { status, ...call } = item
    return call
  })
  const include = payload.include ?? []
  return {
    ...payload, input,
    ...(reasoning && payload.store === false && !include.includes('reasoning.encrypted_content')
      ? { include: [...include, 'reasoning.encrypted_content'] } : {}),
    ...(Array.isArray(payload.tools) ? {
      tools: payload.tools.map(tool => tool.type === 'function' && tool.strict === undefined ? { ...tool, strict: false } : tool),
    } : {}),
  }
}

export function preparePclPayload(payload, row) {
  if (!row || payload?.model !== row.id) throw new Error('PCL：模型不匹配')
  if (row.protocol === 'openai-completions') return { ...payload, messages: payload.messages.map(chatMessage) }
  if (row.protocol === 'anthropic-messages') return messagesPayload(payload)
  if (row.protocol === 'openai-responses') return responsesPayload(payload)
  throw new Error('PCL：模型协议待确认')
}
