// 测试专用 peer 桩：只为验证 WorkBuddy 适配器把「真实当前模型」交给 `getFetch`。
//
// 与 `rate-badge-peers.mjs` 的区别只有两点：
// - `createProvider` 保留装配层传入的 `api`（真实实现里有，简化桩里被丢掉了）；
// - `PiAiAdapter.stream` 真的把请求交给协议层，协议层真的调用 `options.fetch`，
//   因此 WorkBuddy 自己的出站改写（地址校验、会话头、`getFetch`）会被执行到。
// 仍然不发任何网络请求：`options.fetch` 由测试注入。

export * from './rate-badge-peers.mjs'

export const createProvider = ({ id, name, models, api }) => ({ id, name, models, api, getModels: () => models })

async function* callFetch(model, options) {
  const response = await options.fetch('https://example.invalid/v2/chat/completions', {
    method: 'POST', body: JSON.stringify({ model: model.id, messages: options.messages ?? [] }), signal: options.signal,
  })
  yield { status: response.status, model: model.id, text: await response.text() }
}

export const openAICompletionsApi = () => ({
  stream: (model, _context, options) => callFetch(model, options),
  streamSimple: (model, _context, options) => callFetch(model, options),
})
export const anthropicMessagesApi = () => ({
  stream: (model, _context, options) => callFetch(model, options),
  streamSimple: (model, _context, options) => callFetch(model, options),
})

export class PiAiAdapter {
  constructor(parts) { this.parts = parts }

  profileOf(provider) {
    const profile = this.parts.profiles().get(provider)
    if (profile === undefined) throw new Error(`no provider ${provider}`)
    return profile
  }

  async resolveModel(provider, model) {
    if (!this.profileOf(provider).piProvider.getModels().some(entry => entry.id === model)) throw new Error(`unknown model ${model}`)
    return { provider, id: model }
  }

  listModels() { return [] }

  async prepareCall(provider, model) {
    return { model: await this.resolveModel(provider, model), stream: options => this.stream(options) }
  }

  async *stream(options) {
    const profile = this.profileOf(options.provider)
    const model = profile.piProvider.getModels().find(entry => entry.id === options.model)
    if (!model) throw new Error(`unknown model ${options.model}`)
    yield* profile.piProvider.api.stream(model, { messages: options.messages ?? [] }, options)
  }
}
