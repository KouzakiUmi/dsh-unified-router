// TeleAgent 推理：宿主 pi-ai 的 OpenAI Completions 直连云端网关。
//
// 出站形态逐项对照官方客户端 3.2.0（实测通过，见 docs/TELEAGENT-DIRECT-CONNECT.md）：
// - 地址 `https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions`；
// - 鉴权走 `X-Token` 与八个签名头，不用 `Authorization`（官方不发，这里删掉 SDK 附加的）；
// - 签名见 teleagent-sign.js：两轮链式 HMAC，签名的 uri 是**含网关前缀的 pathname**；
// - 计费由服务端计量（实测一次 chat-pro 中等推理扣 0.79 积分），插件只按官方形态发请求，
//   不在本地判定计费是否成功，也不重发已出站的请求。
import { teleAgentSignedHeaders, TELEAGENT_APP_VERSION } from './teleagent-sign.js'
import { teleAgentResponse, loginRequired } from './teleagent-stream.js'
import { isSseResponse } from './sse-frames.js'
import { alignTeleAgentPrompt } from './teleagent-prompt.js'

export const TELEAGENT_GATEWAY = 'https://agent.teleai.com.cn/superCowork/sapi'
export const TELEAGENT_API_BASE = `${TELEAGENT_GATEWAY}/api/v1`
const CHAT_PATH = '/superCowork/sapi/api/v1/chat/completions'
const MAX_BODY_BYTES = 64 * 1024 * 1024

// 会话失效：换号与重发都无意义，须重新授权。
const SESSION_CODES = new Set(['40108', '40115'])
// 验签/请求形态被拒：本地材料或时钟问题，重发同样无效。
const SIGN_CODES = new Set(['40101', '40103', '40104'])
// 上游明示的高频拦截（实测两次真实请求间隔不足 60 秒即触发）。
const THROTTLE_CODES = new Set(['40105'])

const failure = (status, message) => Response.json({ error: { message: `TeleAgent：${message}` } }, {
  status, headers: { 'content-type': 'application/json; charset=utf-8' },
})

const codeOf = data => String(data?.code ?? data?.error?.code ?? '')

async function readBody(input, init) {
  const raw = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined)
  if (typeof raw !== 'string' || !raw || Buffer.byteLength(raw) > MAX_BODY_BYTES) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? { raw, parsed } : null
  } catch { return null }
}

export function createTeleAgentTransport(handle, { modelId, request } = {}) {
  let localRejection, current
  async function fetch(input, init = {}) {
    const raw = input instanceof Request ? input.url : String(input)
    let target
    try { target = new URL(raw) } catch { return failure(400, '请求地址无效') }
    const expected = new URL(TELEAGENT_API_BASE)
    if (target.origin !== expected.origin || target.pathname !== CHAT_PATH || target.search !== ''
      || (init.method ?? 'POST') !== 'POST') return failure(400, '请求地址无效')

    const body = await readBody(input, init)
    if (!body || body.parsed.model !== modelId || !Array.isArray(body.parsed.messages)) {
      return failure(400, '请求格式或模型参数不受支持')
    }
    // 官方推理恒为流式；非流式请求本地就没有可用的用量与收尾形态。
    if (body.parsed.stream !== true) return failure(400, 'TeleAgent 推理需要流式请求')
    const aligned = alignTeleAgentPrompt(body.parsed, modelId)
    const outgoing = aligned === body.parsed ? body : { parsed: aligned, raw: JSON.stringify(aligned) }

    const signal = AbortSignal.any([init.signal, input instanceof Request ? input.signal : undefined, handle.signal, request?.signal].filter(Boolean))
    signal.throwIfAborted()

    const credential = await handle.getCredential()
    if (!credential?.token || !credential?.installId) return failure(401, loginRequired)
    if (Number.isSafeInteger(credential.expiresAt) && credential.expiresAt <= Date.now()) {
      return failure(401, loginRequired)
    }

    let task
    try {
      task = await handle.beginTask?.(credential, signal)
    } catch (error) {
      if (error?.code === 'auth_expired') return failure(401, loginRequired)
      throw error
    }
    if (task?.limit != null) {
      const action = task.limit === 0 ? '请核对套餐权益' : '请等待当前任务结束后重试'
      localRejection = failure(409, `当前账号并发任务上限为 ${task.limit}，${action}。`)
      return localRejection
    }
    current = task
    try {
      const result = await send(input, init, signal, credential, outgoing, task)
      if (!result.ok) task?.release()
      return result
    } catch (error) {
      task?.release()
      throw error
    }
  }

  async function send(input, init, signal, credential, body, task) {
    signal.throwIfAborted()
    const signed = teleAgentSignedHeaders({
      token: credential.token,
      installId: credential.installId,
      deviceId: credential.deviceId,
      method: 'POST',
      uri: CHAT_PATH,
      body: body.raw,
      appVersion: TELEAGENT_APP_VERSION,
    })
    if (!signed) return failure(401, loginRequired)

    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
    for (const [key, value] of Object.entries(signed)) headers.set(key, value)
    headers.set('content-type', 'application/json')
    // 官方只用 X-Token 鉴权；SDK 附加的鉴权头与长度头不参与验签，删掉以对齐形态。
    headers.delete('authorization')
    headers.delete('x-api-key')
    headers.delete('content-length')
    headers.delete('x-session-affinity')

    const response = await handle.fetch(`${TELEAGENT_GATEWAY}/api/v1/chat/completions`, {
      method: 'POST', headers, body: body.raw, redirect: 'error', signal,
    })
    signal.throwIfAborted()

    if (response.ok && response.body && isSseResponse(response)) return teleAgentResponse(response, signal, task?.release)

    // 错误正文只用于分类，不透传上游原文。
    const data = await response.json().catch(() => null)
    signal.throwIfAborted()
    const code = codeOf(data)
    await response.body?.cancel?.().catch(() => {})
    if (SESSION_CODES.has(code)) return failure(401, loginRequired)
    if (SIGN_CODES.has(code)) return failure(400, '本机登录材料或时钟与服务端不一致，请重新导入本机登录。')
    if (THROTTLE_CODES.has(code) || response.status === 429) return failure(429, '请求过于频繁，请稍后重试。')
    if (response.status === 401) return failure(401, loginRequired)
    if (response.ok) return failure(502, '未返回可用的流式响应，请核对任务状态。')
    if (response.status === 403) return failure(403, '当前账号无权使用该模型')
    return failure(response.status >= 500 ? 502 : 400, `模型服务返回错误（HTTP ${response.status}）`)
  }
  return {
    fetch,
    isLocalRejection: response => response === localRejection,
    onStreamEnd: () => current?.release(),
  }
}

export const __testing = { CHAT_PATH, SESSION_CODES, SIGN_CODES, THROTTLE_CODES }
