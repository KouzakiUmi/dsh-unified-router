const allowedInputs = new Set(['text', 'image', 'audio', 'video', 'pdf'])

export function pclSdk(id) {
  const key = id.toLowerCase()
  if (key.includes('claude') || key.startsWith('phana') || key === 'phanthy-pro' || key === 'phanthy-ultra') {
    return '@ai-sdk/anthropic'
  }
  if (key.startsWith('gpt') || key.startsWith('phano')) return '@ai-sdk/openai'
  return '@ai-sdk/openai-compatible'
}

const positive = (...values) => values.find(value => Number.isSafeInteger(value) && value > 0)

function describeModel(row) {
  const declared = row.modalities?.input
  const inputs = Array.isArray(declared) ? declared.filter(value => allowedInputs.has(value)) : ['text', 'image']
  const context = positive(row.limits?.context_window, row.context_window)
  const output = positive(row.limits?.max_output_tokens, row.max_output_tokens) ?? 32_000
  const input = positive(row.limits?.max_input_tokens)
  return {
    id: row.id,
    npm: pclSdk(row.id),
    name: row.name || row.label || row.id,
    attachment: inputs.some(modality => modality !== 'text'),
    modalities: { input: inputs.length ? inputs : ['text'], output: ['text'] },
    ...(context ? { limit: { context, output: Math.min(context, output), ...(input ? { input } : {}) } } : {}),
  }
}

export function pclCatalog(source) {
  const entries = new Map()
  for (const row of Array.isArray(source?.models) ? source.models : []) {
    if (typeof row?.id === 'string' && row.id.trim()) entries.set(row.id, row)
  }
  if (!entries.size) throw new Error('PCL：没有有效模型，保留上次目录')
  return {
    defaultModel: entries.has(source.default_model) ? source.default_model : entries.keys().next().value,
    models: Array.from(entries.values(), describeModel),
  }
}

export function pclManagedRows(catalog, openaiProtocol) {
  const protocols = {
    '@ai-sdk/anthropic': 'anthropic-messages',
    '@ai-sdk/openai-compatible': 'openai-completions',
    '@ai-sdk/openai': ['openai-responses', 'openai-completions'].includes(openaiProtocol) ? openaiProtocol : null,
  }
  return catalog.models.flatMap(model => {
    const protocol = protocols[model.npm]
    if (!protocol || !model.limit || model.id.trim() !== model.id || Array.from(model.id).length > 256 ||
      ['constructor', 'prototype', '__proto__'].includes(model.id)) return []
    return [{
      id: model.id, name: model.name, protocol, api: { npm: model.npm },
      attachment: model.modalities.input.includes('image'),
      context: model.limit.context, output: model.limit.output,
    }]
  })
}
