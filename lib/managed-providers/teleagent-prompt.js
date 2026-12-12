// TeleAgent 的桌面 Agent 使用自己的产品与模型身份。这里只替换 DSH 的两句
// 固定身份开场白，不拼接官方完整模板，也不改写用户正文或工具定义。
export const TELEAGENT_AGENT_IDENTITY =
  'You are 星辰超级智能体（TeleAgent）, a focused sub-agent that helps complete user tasks delegated by the main agent.'

const DSH_AGENT_IDENTITY = 'You are an AI agent powered by DeepSeek Harness.'
const DSH_AGENT_IDENTITY_ZH = '你是由 DeepSeek Harness 驱动的 AI agent。'
const DSH_MODEL_IDENTITY = /You are a coding agent powered by the [^\r\n]+? model\./g
const DSH_MODEL_IDENTITY_ZH = /你是由 [^\r\n]+? 模型驱动的编程代理。/g

function alignText(text, modelId) {
  return text
    .split(DSH_AGENT_IDENTITY).join(TELEAGENT_AGENT_IDENTITY)
    .split(DSH_AGENT_IDENTITY_ZH).join(TELEAGENT_AGENT_IDENTITY)
    .replace(DSH_MODEL_IDENTITY,
      `You are powered by the model named ${modelId}. The exact model ID is teleagent/${modelId}.`)
    .replace(DSH_MODEL_IDENTITY_ZH,
      `You are powered by the model named ${modelId}. The exact model ID is teleagent/${modelId}.`)
}

/** 返回新正文；没有命中身份原文时返回同一对象，保留原始字节与缓存前缀。 */
export function alignTeleAgentPrompt(body, modelId) {
  if (!body || typeof modelId !== 'string' || !modelId) return body
  let changed = false
  const messages = body.messages.map(message => {
    if (message?.role !== 'system') return message
    if (typeof message.content === 'string') {
      const content = alignText(message.content, modelId)
      if (content === message.content) return message
      changed = true
      return { ...message, content }
    }
    if (!Array.isArray(message.content)) return message
    let contentChanged = false
    const content = message.content.map(block => {
      if (!block || typeof block.text !== 'string') return block
      const text = alignText(block.text, modelId)
      if (text === block.text) return block
      contentChanged = true
      return { ...block, text }
    })
    if (!contentChanged) return message
    changed = true
    return { ...message, content }
  })
  return changed ? { ...body, messages } : body
}
