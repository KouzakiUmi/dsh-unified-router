// QuWork 转接登录：本机无头 Chrome 起「转接服务」，系统浏览器打开 http://127.0.0.1:<port>
// 全屏操作官网（TeleAgent 同款映射思路）。用户在真实浏览器会话里完成滑块、短信或
// 微信登录；插件只收割 `client/login` / 微信 exchange 的成功回执，不代发验证码、
// 不接触滑块、不自动解题。全程 127.0.0.1 回环，凭据只交宿主保存。
import { setTimeout as delay } from 'node:timers/promises'
import { startRelayPage } from '../relay-page.js'
import { findChromiumBrowser } from '../browser-login.js'
import { createRelayManager } from '../relay-manager.js'
import { quWorkLoginFromResponse, sanitizeQuWorkCredential } from './quwork-auth.js'

// Chat 登录页才是官方插件入口：它向 platform.quwork.cn 取码与登录。
// 官网首页的注册弹窗属网页版（llm.rrzu.com），验证码不适用于本流程。
const LOGIN_URL = 'https://quwork.cn/chat/login'
const API_ORIGIN = 'https://platform.quwork.cn'
// 本机通常只有 chrome-headless-shell，它自报 `HeadlessChrome`，官网风控会直接拒。
// 这里只改写客户端标识，不添加任何授权、设备证明或计费声明字段。
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
// 两条登录路径的成功回执端点，都在 Chat 账号服务上。
// 微信 need_bind 回执没有 token，解析自然落空。
const RECEIPTS = new Set([
  API_ORIGIN + '/api/user/client/login',
  API_ORIGIN + '/api/oauth/wechat/share/exchange',
])

// 测试注入点：离线用例不拉起真实浏览器。
let openRelay = startRelayPage
let findBrowser = findChromiumBrowser

/**
 * 从官网登录回执解析账号。响应可能是 {success,data} 包装或裸对象；
 * 失败回执（如「阿里云验证码校验失败」）解析为 null，转接继续等下一次。
 */
export function harvestQuWorkLogin(body) {
  let data
  try { data = JSON.parse(body) } catch { return null }
  // 区分「登录成功但缺模型授权」：返回哨兵，让编排立刻失败而不是等到超时。
  return quWorkLoginFromResponse(data, { reportMissingModelAuth: true })
}

/**
 * 转接登录：起本地转接页（画面由本机浏览器渲染并推流），用户在系统浏览器里
 * 全屏完成官网登录。收工条件只有两个：拿到成功回执，或用户取消。
 */
export async function loginQuWorkWithRelay({ signal, onUrl, relays = createRelayManager(), relaySession } = {}) {
  signal?.throwIfAborted()
  if (!findBrowser()) throw new Error('未找到本机浏览器，无法启动转接登录。请改用「短信登录」。')
  const lease = relays.reserve({ provider: 'quwork', relaySession, signal })
  try { return await runLogin(lease, onUrl) }
  finally { lease.close() }
}

async function runLogin(lease, onUrl) {
  const { signal } = lease
  let harvested = null
  let pending = Promise.resolve()
  const server = await lease.open(() => openRelay({
    url: LOGIN_URL,
    signal,
    userAgent: BROWSER_UA,
    hideAutomation: true,
    timeoutMs: 10 * 60_000,
    observeResponses({ url, status, body }) {
      if (harvested || status !== 200 || !RECEIPTS.has(String(url).split('?')[0])) return
      // 串行取正文，避免并发 CDP 请求相互排队超时。
      pending = pending.then(async () => {
        if (harvested || signal?.aborted) return
        const result = harvestQuWorkLogin(await body())
        if (result) harvested = result
      }).catch(() => {})
    },
  }))
  // 只暴露回环地址：客户端据此显示「打开登录页」，不会有外站链接。
  onUrl?.(server.url)
  // 回执由观察器串行处理；不要让在途的正文读取阻塞取消或超时。
  while (!harvested) {
    if (server.session?.closed) throw new Error('登录窗口已关闭，请重试。')
    await delay(700, undefined, { signal })
  }
  signal.throwIfAborted()
  if (harvested.missingModelAuthorization === true || !sanitizeQuWorkCredential(harvested.credential)) {
    throw new Error('登录未完成：QuWork 未签发模型授权。请在官网确认账号权益后重试。')
  }
  return harvested
}

export const __testing = {
  LOGIN_URL, RECEIPTS, BROWSER_UA,
  setRelayFactory(fn) { openRelay = fn ?? startRelayPage },
  setBrowserFinder(fn) { findBrowser = fn ?? findChromiumBrowser },
}

// 不从请求体取渠道名，不接受其它渠道的登录代次。
export function quWorkRelayFrame({ relays, relaySession } = {}) {
  return relays?.frame({ provider: 'quwork', relaySession }) ?? null
}
export function quWorkRelayInput(event, { relays, relaySession } = {}) {
  return relays?.input({ provider: 'quwork', relaySession }, event) ?? { ok: false }
}
