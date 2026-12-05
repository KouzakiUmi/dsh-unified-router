// MiniMax Code 推理：宿主 pi-ai 的 Anthropic Messages 直连官方托管网关。
//
// 出站形态逐项对照官方 `mcode` 0.8.2 的托管路由（`managed_token_plan`）：
// - 地址：国内正式版 `https://agent.minimax.cn/mavis/api/v1/llm/v1/messages`
//   （官方 `lo["cn-prod"]` 经 `Jv` 去掉 `/v1` 后由 Anthropic SDK 拼回 `/v1/messages`）；
// - 鉴权：`apiKey` 占位 `sk-xxx`（SDK 据此发 `x-api-key`）+ `Authorization: Bearer <OAuth access token>`；
// - 头：`User-Agent: MiniMaxAgent`、`X-Mavis-Session-Id`、`X-Mavis-Agent-Id`、
//   `X-Mavis-Timezone-Offset`、`X-Mavis-Turn-Id`、`X-Mavis-Turn-Phase`（官方 `Vgs` / `jL`）；
// - 请求体：目录 `thinking_config.mode = forced_on` 的模型删掉 `thinking`；用户选了思考深度时
//   只发 `output_config.effort`（官方 `FOc`）；其余字段由 pi-ai 按 Anthropic 协议构造。
// - 401：强制续期后重放一次（官方 `Xgs` 的同口径），仍 401 判登录失效。
import { createHash, randomUUID } from 'node:crypto'
import { MiniMaxAuthError, freshMiniMaxCredential } from './minimax-code-auth.js'

export const MINIMAX_LLM_BASE_URL = 'https://agent.minimax.cn/mavis/api/v1/llm'
const ENDPOINT = `${MINIMAX_LLM_BASE_URL}/v1/messages`
const MANAGED_API_KEY = 'sk-xxx'
const USER_AGENT = 'MiniMaxAgent'
const AGENT_ID = 'main'
const MAX_BODY_BYTES = 64 * 1024 * 1024
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

const failure = (status, message) => new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `MiniMax Code：${message}` } }), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'x-should-retry': 'false' },
})

function uuidFrom(seed) {
  const hex = createHash('sha256').update(seed).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${(8 | (parseInt(hex[16], 16) & 3)).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

const isToolResultTurn = message => message?.role === 'user' && Array.isArray(message.content) &&
  message.content.length > 0 && message.content.every(part => part?.type === 'tool_result')

/**
 * 官方一个「轮次」= 一条用户输入后的全部请求：首个请求 `initial`，工具回填后的续调 `iteration`，
 * 压缩用 `compaction`。轮次 ID 按会话 + 用户输入序号确定性派生，同一轮的续调共用。
 */
export function turnHeaders(body, request) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const userTurns = messages.filter(m => m?.role === 'user' && !isToolResultTurn(m)).length
  const sessionId = typeof request?.sessionId === 'string' && request.sessionId ? request.sessionId : randomUUID()
  const phase = request?.purpose === 'compaction' ? 'compaction' : isToolResultTurn(messages.at(-1)) ? 'iteration' : 'initial'
  return {
    sessionId,
    turnId: request?.purpose === 'compaction' ? randomUUID() : uuidFrom(`minimax-turn\0${sessionId}\0${userTurns}`),
    phase,
  }
}

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
/**
 * 官方 `FOc`（forced_on）：删掉 `thinking`；`output_config` 只保留用户选定的 `effort`。
 * 未选档位（或 pi-ai 发了 `thinking.disabled`）时不发 effort，由服务端按模型默认。
 */
function managedBody(body) {
  const next = { ...body }
  const thinkingOff = next.thinking?.type === 'disabled'
  const effort = next.output_config?.effort
  delete next.thinking
  delete next.output_config
  if (!thinkingOff && EFFORTS.has(effort)) next.output_config = { effort }
  return next
}

async function readJson(input, init) {
  const raw = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined)
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_BODY_BYTES) return null
  try { const parsed = JSON.parse(raw); return record(parsed) ? parsed : null } catch { return null }
}

export function createMiniMaxTransport(handle, { modelId } = {}) {
  return { async fetch(input, init = {}, context = {}) {
    // pi-ai 恒走 Anthropic SDK 的 `client.beta.messages.create`，即使没有 beta
    // 特性也会带上 `?beta=true`（SDK 对空 betas 数组仍加该参数，2026-12-06 实测）。
    // 校验只比 origin + pathname；**出站仍用裸 ENDPOINT**（官方 mcode 不带该参数，
    // 不把 SDK 的附加 query 转发上游）。其余 path / query / host 一律拒绝。
    const raw = input instanceof Request ? input.url : String(input)
    let target
    try { target = new URL(raw) } catch { return failure(400, '请求地址无效') }
    const expected = new URL(ENDPOINT)
    if (target.origin !== expected.origin || target.pathname !== expected.pathname
      || (target.search !== '' && target.search !== '?beta=true')
      || (init.method ?? 'POST') !== 'POST') return failure(400, '请求地址无效')
    const parsed = await readJson(input, init)
    if (!parsed || parsed.model !== modelId) return failure(400, '请求格式或模型参数不受支持')
    const body = JSON.stringify(managedBody(parsed))
    const turn = turnHeaders(parsed, context.request)
    const signal = AbortSignal.any([init.signal, input instanceof Request ? input.signal : undefined, handle.signal].filter(Boolean))
    const send = credential => {
      const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
      headers.set('x-api-key', MANAGED_API_KEY)
      headers.set('Authorization', `Bearer ${credential.accessToken}`)
      headers.set('User-Agent', USER_AGENT)
      headers.set('X-Mavis-Session-Id', turn.sessionId)
      headers.set('X-Mavis-Agent-Id', AGENT_ID)
      headers.set('X-Mavis-Timezone-Offset', String(new Date().getTimezoneOffset() * -60))
      headers.set('X-Mavis-Turn-Id', turn.turnId)
      headers.set('X-Mavis-Turn-Phase', turn.phase)
      headers.delete('x-session-affinity')
      headers.delete('content-length')
      return handle.fetch(ENDPOINT, { method: 'POST', headers, body, redirect: 'error', signal })
    }
    let credential
    try { credential = await freshMiniMaxCredential(handle, { signal }) } catch (error) {
      signal.throwIfAborted()
      return failure(401, error instanceof MiniMaxAuthError ? '登录已失效，请重新登录' : '登录续期暂时失败，请稍后重试')
    }
    let response = await send(credential)
    if (response.status === 401) {
      await response.body?.cancel?.().catch(() => {})
      try { credential = await freshMiniMaxCredential(handle, { signal, force: true }) } catch {
        signal.throwIfAborted()
        return failure(401, '登录已失效，请重新登录')
      }
      response = await send(credential)
      if (response.status === 401) { await response.body?.cancel?.().catch(() => {}); return failure(401, '登录已失效，请重新登录') }
    }
    if (response.ok || response.status === 429) return response
    await response.body?.cancel?.().catch(() => {})
    if (response.status === 403) return failure(403, '当前账号无权使用该模型')
    if (response.status === 402) return failure(402, '当前账号额度不足')
    return failure(response.status >= 500 ? 502 : 400, `模型服务返回错误（HTTP ${response.status}）`)
  } }
}

export const __testing = { ENDPOINT, managedBody, uuidFrom }
