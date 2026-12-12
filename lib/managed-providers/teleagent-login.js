// TeleAgent 网页登录：在隔离浏览器里登录官方页面，收割网页会话 Cookie，
// 再用它换 agent 域 accessToken（`X-Token`）。全程用用户本人账号，不依赖官方客户端已安装。
//
// 链路依据见 docs/TELEAGENT-LOGIN-FLOW.md：网页登录后站点写 `operationToken` Cookie
// （3 天、sameSite=None、secure），客户端侧以 operToken 参与 `cowork/auth/token-refresh`。
import { randomUUID } from 'node:crypto'
import { launchIsolatedBrowserCookieLogin, findChromiumBrowser } from '../browser-login.js'
import { startRelayServer } from '../browser-relay-server.js'
import { relayFrame as globalRelayFrame, relayInput as globalRelayInput } from '../relay-manager.js'
import { readLocalTeleAgentAccount } from './teleagent-local.js'
import { TELEAGENT_APP_VERSION } from './teleagent-sign.js'

const LOGIN_URL = 'https://agent.teleai.com.cn/meter/teleagent-login/login'
const COOKIE_URLS = ['https://agent.teleai.com.cn', 'https://www.teleai.com.cn']
const REFRESH_URL = 'https://agent.teleai.com.cn/superCowork/sapi/cowork/auth/token-refresh'
const SESSION_COOKIE = 'operationToken'

// 测试注入点（与 Loomy 的 setCookieLogin 同口径）：离线用例不拉起真实浏览器，
// 也**不读本机真实凭据**——否则真实 installId / deviceId 会进断言输出。
let openCookieLogin = launchIsolatedBrowserCookieLogin
let readLocal = readLocalTeleAgentAccount

/** 只认站点真正下发的会话 Cookie；未登录时的同名空值不算。 */
function pickSessionCookie(cookies) {
  const rows = Array.isArray(cookies) ? cookies : []
  const hit = rows.find(c => c?.name === SESSION_COOKIE && typeof c.value === 'string' && c.value)
  return hit ? hit.value : null
}

const osType = () => process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux'

/**
 * 从续期回执的 set-cookie 里取滚动下发的新会话。
 * 实测一次回执带 5 条 cookie（`acw_tc` + 3 条 `operationToken` + `operToken`），
 * 同名多条按 domain/path 区分；取第一条有值的 `operationToken`，并读它的 Max-Age/Expires。
 * 没有滚动值时返回 null——调用方保留原会话，不伪造。
 */
export function rolledSession(res, now = Date.now()) {
  const rows = typeof res?.headers?.getSetCookie === 'function' ? res.headers.getSetCookie() : []
  for (const row of rows) {
    const [pair, ...attrs] = String(row).split(';')
    const eq = pair.indexOf('=')
    if (eq < 0) continue
    if (pair.slice(0, eq).trim() !== SESSION_COOKIE) continue
    const value = pair.slice(eq + 1).trim()
    if (!value) continue
    let expiresAt = 0
    for (const attr of attrs) {
      const [k, v = ''] = attr.split('=')
      const key = k.trim().toLowerCase()
      if (key === 'max-age' && /^\d+$/.test(v.trim())) expiresAt = now + Number(v.trim()) * 1000
      else if (key === 'expires' && !expiresAt) {
        const parsed = Date.parse(v.trim())
        if (Number.isFinite(parsed)) expiresAt = parsed
      }
    }
    return { session: value, ...(expiresAt ? { sessionExpiresAt: expiresAt } : {}) }
  }
  return null
}

/**
 * 用网页会话换 agent 域 token。成功返回 `{token, expiresAt, session?, sessionExpiresAt?}`；
 * 会话被拒返回 null（调用方据此继续等待或判失败）。
 *
 * 实测：回执会滚动下发新的 `operationToken`（会话本体 29 天），所以续期能长期自持——
 * 每次都把新会话存回凭据，下一次续期用它。
 */
export async function exchangeTeleAgentToken(fetchImpl, session, { installId, deviceId }, signal) {
  const res = await fetchImpl(REFRESH_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-App-Version': TELEAGENT_APP_VERSION,
      'X-OS-Type': osType(),
      'X-SuperAgent-Install-Id': installId,
      ...(deviceId ? { 'X-SuperAgent-Device-Id': deviceId } : {}),
      Cookie: `${SESSION_COOKIE}=${session}`,
    },
    body: '{}',
    redirect: 'error',
    signal,
  })
  const rolled = rolledSession(res)
  const data = await res.json().catch(() => null)
  await res.body?.cancel?.().catch(() => {})
  signal?.throwIfAborted()
  if (res.status >= 500 || res.status === 429) throw new Error('TeleAgent 续期服务暂不可用，请稍后重试')
  if (!res.ok || data?.success === false || (data?.code != null && ![0, 200].includes(data.code))) return null
  const token = data?.accessToken ?? data?.data?.accessToken
  const expiresIn = Number(data?.expiresIn ?? data?.data?.expiresIn)
  if (typeof token !== 'string' || !token || !Number.isFinite(expiresIn) || expiresIn <= 0) return null
  return {
    token, expiresAt: Date.now() + expiresIn * 1000,
    ...(rolled ?? { session }),
  }
}

const exchangeToken = exchangeTeleAgentToken

/**
 * 浏览器登录。`installId` 优先用本机官方客户端的真实值；本机没有时生成一个并随凭据保存
 * （它是安装标识，不是凭证）。
 */
export async function loginTeleAgentWithBrowser({ fetch: fetchImpl = globalThis.fetch, signal, onUrl }) {
  signal?.throwIfAborted()
  const local = await readLocal().catch(() => null)
  signal?.throwIfAborted()
  const installId = local?.installId || randomUUID()
  const deviceId = local?.deviceId || ''
  let unavailable = false
  let lastSession = ''
  const result = await openCookieLogin({
    url: LOGIN_URL,
    cookieUrls: COOKIE_URLS,
    signal,
    fetchImpl,
    onUrl,
    onUnavailable() { unavailable = true },
    async matchCookies(cookies) {
      const session = pickSessionCookie(cookies)
      // 同一份会话只换一次，避免轮询反复打续期端点。
      if (!session || session === lastSession) return null
      lastSession = session
      const exchanged = await exchangeToken(fetchImpl, session, { installId, deviceId }, signal).catch(() => null)
      if (!exchanged) return null
      return { exchanged, installId, deviceId }
    },
  }).catch(error => {
    if (unavailable) return null
    throw error
  })
  signal?.throwIfAborted()
  if (!result) {
    if (unavailable) throw new Error('TeleAgent 网页登录未完成：当前环境不支持浏览器授权，官网登录不会添加插件账号')
    throw new Error('TeleAgent 网页登录未完成或已取消')
  }
  return { ...result, session: undefined }
}

export const __testing = {
  pickSessionCookie, LOGIN_URL, SESSION_COOKIE, exchangeToken,
  setCookieLogin(fn) { openCookieLogin = fn ?? launchIsolatedBrowserCookieLogin },
  setLocalReader(fn) { readLocal = fn ?? readLocalTeleAgentAccount },
  setRelayFactory(fn) { createRelayServer = fn ?? startRelayServer },
}

let createRelayServer = startRelayServer

/** 无头转接登录：起本地 HTTP+WS 转发页，系统浏览器打开后正常操作，插件收割 Cookie。 */
export async function loginTeleAgentWithRelay({ fetch: fetchImpl = globalThis.fetch, signal, onUrl }) {
  signal?.throwIfAborted()
  const local = await readLocal().catch(() => null)
  signal?.throwIfAborted()
  const installId = local?.installId || randomUUID()
  const deviceId = local?.deviceId || ''
  const server = await createRelayServer({ url: LOGIN_URL, signal, fetchImpl })
  onUrl?.(server.url)
  let lastSession = ''
  try {
    while (!signal?.aborted) {
      const cookies = await server.session.getCookies(COOKIE_URLS)
      const token = pickSessionCookie(cookies)
      if (token && token !== lastSession) {
        lastSession = token
        const exchanged = await exchangeToken(fetchImpl, token, { installId, deviceId }, signal).catch(() => null)
        if (exchanged) return { exchanged, installId, deviceId }
      }
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 1500)
        t.unref?.()
        signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason) }, { once: true })
      })
    }
    return null
  } finally {
    server.dispose()
  }
}

export function relayFrame() { return globalRelayFrame() }
export function relayInput(event) { return globalRelayInput(event) }
export function hasRelayBrowser() { return Boolean(findChromiumBrowser()) }
