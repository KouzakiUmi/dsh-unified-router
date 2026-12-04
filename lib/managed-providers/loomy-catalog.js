// Loomy 1.x / 2.0 的官方模型目录。只读元数据，不加载桌面运行时，不判断账号权益。
export const catalogItems = value => Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : null

const protocols = new Map([
  ['openai', 'openai-completions'], ['openai_chat', 'openai-completions'],
  ['openai-chat', 'openai-completions'], ['openai-completions', 'openai-completions'],
  ['anthropic', 'anthropic-messages'], ['anthropic_messages', 'anthropic-messages'],
  ['anthropic-messages', 'anthropic-messages'],
])
const effortsById = new Map([['none', 'off'], ...['low', 'medium', 'high', 'xhigh'].map(id => [id, id])])
// 旧目录偶尔把生图/视频标成 chat；只在没有结构化输出模态时用历史排除表。
const NON_CHAT_WORDS = [
  'seedance', 'seedream', 'video', 'image', 'imagen', 'dall-e', 'flux',
  'cogview', 'stable-diffusion', 'sdxl', 'wanx', 'wan2', 'kolors', 'hidream',
  'banana', 'qwen-image', 'sensenova-u1',
]
const modalities = (...fields) => fields.find(Array.isArray)?.flatMap(value =>
  typeof value === 'string' ? [value.trim().toLowerCase()] : [])
function tokenLimit(value) {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

export function parseLoomyModels(payload) {
  const seen = new Set()
  const rows = (catalogItems(payload) ?? []).slice(0, 256).flatMap(row => {
    if (typeof row?.id !== 'string' || !/^[\w.-]{1,128}$/.test(row.id) || seen.has(row.id)) return []
    const title = typeof row.name === 'string' && row.name.trim() ? row.name : row.id
    const protocol = protocols.get(row.protocol)
    if (row.protocol != null && !protocol) return [] // 不把未知协议当作旧版 OpenAI。
    const outputs = modalities(row.capabilities?.output_modalities, row.modalities?.output, row.architecture?.output_modalities)
    const legacyChat = row.type === 'chat' || (row.type == null && protocol !== undefined)
    const identity = `${row.id}\n${title}`.toLowerCase()
    if (outputs ? !outputs.includes('text') : !legacyChat || NON_CHAT_WORDS.some(w => identity.includes(w))) return []
    seen.add(row.id)

    const suffix = /\s*[（(]\s*[x×]\s*(\d+(?:\.\d+)?)\s*[）)]\s*$/i.exec(title)
    const rate = Object.hasOwn(row, 'display_multiplier') ? row.display_multiplier : (suffix ? Number(suffix[1]) : null)
    const inputs = modalities(row.capabilities?.input_modalities, row.modalities?.input, row.architecture?.input_modalities, row.input_modalities)
    const attachment = inputs ? inputs.includes('image') : row.capabilities?.vision
    const context = tokenLimit(row.contextWindow ?? row.context_length ?? row.context_window)
    const output = tokenLimit(row.outputTokenLimit ?? row.max_output_tokens ?? row.max_output_length ?? row.max_tokens ?? row.capabilities?.max_output_tokens)
    const efforts = [...new Set((Array.isArray(row.reasoning_efforts) ? row.reasoning_efforts : [])
      .map(id => effortsById.get(id)).filter(Boolean))]
    const defaultEffort = [effortsById.get(row.default_reasoning_effort), 'high', 'medium', 'low', 'off'].find(id => efforts.includes(id))
    return [{ id: row.id, name: (suffix ? title.slice(0, suffix.index).trim() : title) || row.id, context,
      rate: Number.isFinite(rate) && rate >= 0 ? rate : null,
      // 2.0 的展示倍率不是计费授权，0× 不自动变成免费；旧版名称后缀保留旧语义。
      ...(typeof row.is_free === 'boolean' ? { free: row.is_free } : row.display_multiplier === 0 ? { free: false } : {}),
      ...(protocol ? { protocol } : {}), ...(output && (!context || output <= context) ? { output } : {}),
      ...(typeof attachment === 'boolean' ? { attachment } : {}),
      reasoning: row.capabilities?.reasoning === true, efforts, defaultEffort }]
  })
  // 官方 normalizeOfficialModels 只对 auto 等缺窗口的聊天条目使用目录中最保守的容量。
  const least = key => {
    const values = rows.map(model => model[key]).filter(Number.isSafeInteger)
    return values.length ? Math.min(...values) : undefined
  }
  const context = least('context'), output = least('output')
  return rows.map(model => {
    const nextContext = model.context ?? context
    const ceiling = nextContext ?? Infinity
    const declaredOutput = model.output != null && model.output <= ceiling ? model.output : undefined
    const inheritedOutput = model.context == null && declaredOutput === undefined && output !== undefined && output <= ceiling ? output : undefined
    const nextOutput = declaredOutput ?? inheritedOutput
    const { output: _drop, ...base } = model
    return {
      ...base,
      ...(model.context == null && context !== undefined ? { context } : {}),
      ...(nextOutput !== undefined ? { output: nextOutput } : {}),
    }
  })
}
