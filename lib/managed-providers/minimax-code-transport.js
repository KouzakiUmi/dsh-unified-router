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
import { parseRetryAfterMs } from '../retry-after.js'
import { quotaExhaustedMessage } from '../quota-refusal.js'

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

/**
 * 额度耗尽拒单 → 账号级 429（供管理器冷却该账号并换号）。
 *
 * 对齐 magpie minimax 的策略（packages/minimax README「A refusal that says
 * the credits or quota ran out goes on as a 429」）：402 / 403 / 429 且正文
 * 明确说积分 / 额度用尽时，按 429 + `retry-after` 交给上层换号。
 *
 * 没有额度信号的 429 是频率限制：保留状态码与 Retry-After，正文换固定文案。
 * 按共享重试设计只冷却当前账号×模型并换号，不锁整个账号池。
 *
 * 冷却时长：上游给了有效 `Retry-After` 就用它；没给则到 UTC+8 次日 0 点
 * （积分按日发放 / 签到补充，与 Qoder / Raccoon 的额度冷却同口径；不猜 1 小时）。
 */
/** 只标记本模块刚生成的额度拒单响应（同 Loomy scopedLimits 的弱引用纪律）。 */
export const miniMaxQuotaRefusals = new WeakSet()
export const miniMaxModelRefusals = new WeakSet()
const MODEL_UNPAID = /\(1008\)|"(?:status_)?code"\s*:\s*1008\b/
function nextUtc8DayStartMs(nowMs = Date.now()) {
  const shifted = nowMs + 8 * 3_600_000
  return nowMs + (86_400_000 - ((shifted % 86_400_000) + 86_400_000) % 86_400_000)
}
function modelRefusal(response) {
  const retry = parseRetryAfterMs(response.headers.get('retry-after')) ?? 60_000
  const refusal = new Response(JSON.stringify({ type: 'error', error: { type: 'permission_error',
    message: 'MiniMax Code：当前账号无法使用该模型，其他模型不受影响。' } }), {
    status: 429,
    headers: { 'content-type': 'application/json; charset=utf-8', 'x-should-retry': 'false',
      'retry-after': String(Math.max(1, Math.ceil(retry / 1000))) },
  })
  miniMaxModelRefusals.add(refusal)
  return refusal
}

function frequencyRefusal(response) {
  const retryAfter = response.headers.get('retry-after')
  const refusal = new Response(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error',
    message: 'MiniMax Code：请求过于频繁，请稍后重试。' } }), {
    status: 429,
    headers: { 'content-type': 'application/json; charset=utf-8', 'x-should-retry': 'false',
      ...(retryAfter ? { 'retry-after': retryAfter } : {}) },
  })
  return refusal
}

async function quotaOrPassthrough(response, modelId) {
  if (response.status !== 402 && response.status !== 403 && response.status !== 429) return null
  // 先识别模型级 1008，再判断账号级额度文案；两种冷却范围绝不能颠倒。
  const text = await response.clone().text().catch(() => '')
  if (modelId && MODEL_UNPAID.test(text)) {
    await response.body?.cancel?.().catch(() => {})
    // 现有重试层用带内部标记的 429 表达「当前账号×模型」冷却；正文保持权限拒绝语义。
    return modelRefusal(response)
  }
  let message = text
  try {
    const data = JSON.parse(text)
    message = data?.base_resp?.status_msg ?? data?.error?.message ?? data?.message ?? data?.error?.type
  } catch { /* 上游也可能返回纯文本错误 */ }
  if (!quotaExhaustedMessage(message)) return null
  await response.body?.cancel?.().catch(() => {})
  const retryMs = parseRetryAfterMs(response.headers.get('retry-after')) ?? (nextUtc8DayStartMs() - Date.now())
  const refusal = new Response(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'MiniMax Code：当前账号额度不足，已切换账号或稍后重试。' } }), {
    status: 429,
    headers: { 'content-type': 'application/json; charset=utf-8', 'retry-after': String(Math.max(1, Math.ceil(retryMs / 1000))), 'x-should-retry': 'false' },
  })
  miniMaxQuotaRefusals.add(refusal)
  return refusal
}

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
      headers.set('accept-encoding', 'identity')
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
      try { credential = await freshMiniMaxCredential(handle, { signal, force: true }) } catch (error) {
        signal.throwIfAborted()
        return failure(401, error instanceof MiniMaxAuthError ? '登录已失效，请重新登录' : '登录续期暂时失败，请稍后重试')
      }
      response = await send(credential)
      if (response.status === 401) { await response.body?.cancel?.().catch(() => {}); return failure(401, '登录已失效，请重新登录') }
    }
    if (response.ok) return response
    // 额度耗尽（402/403/429 + 明确额度文案）→ 账号级 429，管理器冷却并换号。
    const quota = await quotaOrPassthrough(response, modelId)
    if (quota) return quota
    if (response.status === 429) {
      await response.body?.cancel?.().catch(() => {})
      return frequencyRefusal(response)
    }
    if (response.status === 403 || response.status === 402) {
      // quotaOrPassthrough 已读完正文；这里只按状态码投影，不透传上游原文。
      return failure(response.status, response.status === 403 ? '当前账号无权使用该模型' : '当前账号额度不足')
    }
    if (response.status >= 500 || (response.status >= 400 && response.status !== 429)) {
      await response.body?.cancel?.().catch(() => {})
      return failure(response.status >= 500 ? 502 : 400, `模型服务返回错误（HTTP ${response.status}）`)
    }
    return response
  } }
}

export const __testing = { ENDPOINT, managedBody, uuidFrom, MODEL_UNPAID }
