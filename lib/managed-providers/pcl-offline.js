import { createHash, randomUUID } from 'node:crypto'

export const pclTestOrigin = 'https://pcl-offline.invalid'

export const pclFixtureCatalog = {
  default_model: 'pcl-offline-chat',
  models: [
    { id: 'pcl-offline-chat', name: 'PCL 离线 · Chat', limits: { context_window: 128_000 }, modalities: { input: ['text'] } },
    { id: 'phana-offline', name: 'PCL 离线 · Messages', context_window: 200_000, max_output_tokens: 16_000 },
    { id: 'phano-offline', name: 'PCL 离线 · Responses', limits: { context_window: 256_000, max_output_tokens: 32_000 } },
  ],
}

const issue = () => 'offline:' + randomUUID()
const allowed = token => {
  if (typeof token !== 'string' || !token.startsWith('offline:')) throw Object.assign(new Error('离线凭据无效'), { status: 401 })
}

function modelFrames(protocol, model) {
  const text = 'PCL 离线测试：已收到 ' + protocol + ' 请求。未连接上游。'
  const usage = { input_tokens: 0, output_tokens: 0 }
  if (protocol === 'anthropic-messages') return [
    { type: 'message_start', message: { type: 'message', role: 'assistant', id: 'msg_offline', model, content: [], usage, stop_reason: null, stop_sequence: null } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
    { type: 'message_stop' },
  ]
  if (protocol === 'openai-responses') {
    const item = { type: 'message', id: 'msg_offline', role: 'assistant', content: [], status: 'in_progress' }
    const part = { type: 'output_text', text, annotations: [] }
    const completed = { ...item, content: [part], status: 'completed' }
    const response = { id: 'resp_offline', object: 'response', model, status: 'in_progress', output: [], created_at: 1 }
    const position = { output_index: 0, content_index: 0, item_id: item.id }
    return [
      { type: 'response.created', response },
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.content_part.added', ...position, part: { ...part, text: '' } },
      { type: 'response.output_text.delta', ...position, delta: text },
      { type: 'response.output_text.done', ...position, text },
      { type: 'response.content_part.done', ...position, part },
      { type: 'response.output_item.done', output_index: 0, item: completed },
      { type: 'response.completed', response: { ...response, status: 'completed', output: [completed], usage: { ...usage, total_tokens: 0 } } },
    ].map((frame, sequence_number) => ({ ...frame, sequence_number }))
  }
  const base = { object: 'chat.completion.chunk', id: 'chatcmpl_offline', created: 1, model }
  return [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } },
    '[DONE]',
  ]
}

export function createPclSimulator() {
  const grants = new Map()
  return {
    async authorize(params, signal) {
      signal.throwIfAborted()
      const code = issue()
      grants.set(code, new URLSearchParams(params))
      signal.addEventListener('abort', () => grants.delete(code), { once: true })
      const callback = new URL(params.get('redirect_uri'))
      callback.searchParams.set('code', code)
      callback.searchParams.set('state', params.get('state'))
      return callback.href
    },
    async exchange({ format, body, signal }) {
      signal.throwIfAborted()
      if (format === 'form') {
        const grant = grants.get(body.get('code'))
        grants.delete(body.get('code'))
        if (!grant || body.get('grant_type') !== 'authorization_code' || grant.get('code_challenge_method') !== 'S256' ||
          !['client_id', 'redirect_uri', 'state'].every(key => grant.get(key) === body.get(key)) ||
          grant.get('code_challenge') !== createHash('sha256').update(body.get('code_verifier')).digest('base64url')) {
          return { error: 'invalid_grant' }
        }
      } else {
        const refresh = JSON.parse(body)
        if (refresh.grant_type !== 'refresh_token') return { error: 'invalid_grant' }
        allowed(refresh.refresh_token)
      }
      return { access_token: issue(), refresh_token: issue(), expires_in: 3600 }
    },
    async read(part, { token, signal }) {
      signal.throwIfAborted()
      allowed(token)
      if (part === 'models') return structuredClone(pclFixtureCatalog)
      if (part === 'profile') return { account: { display_name: 'PCL 离线测试账号' } }
      if (part === 'balance') return { wallet: { availableBySource: { plan: 10, campaign: 2 }, reservedPoints: 1 } }
      if (part === 'usage') return { current_plan: { total_credits: 20, used_credits: 10, window_kind: 'daily' } }
      throw new Error('未知离线操作')
    },
    async infer({ protocol, model, token, signal }) {
      signal.throwIfAborted()
      allowed(token)
      const frames = modelFrames(protocol, model)
      const stream = new ReadableStream({
        pull(controller) {
          const frame = frames.shift()
          if (!frame) return controller.close()
          const event = frame.type ? 'event: ' + frame.type + '\n' : ''
          const data = typeof frame === 'string' ? frame : JSON.stringify(frame)
          controller.enqueue(new TextEncoder().encode(event + 'data: ' + data + '\n\n'))
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
    },
  }
}
