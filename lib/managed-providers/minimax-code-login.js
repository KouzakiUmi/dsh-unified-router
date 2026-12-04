// 浏览器登录：官方 OAuth 设备码流程（与 `mcode login --region cn` 同一组端点与参数）。
// 不再依赖本机安装 CLI；令牌由宿主凭据服务保存。
import { deviceLogin, fetchMiniMaxIdentity, miniMaxUid, sanitizeMiniMaxCredential } from './minimax-code-auth.js'

export async function loginMiniMaxCode({ fetch: fetchImpl = globalThis.fetch, signal, onUrl, openBrowser }) {
  const deadline = AbortSignal.timeout(600_000)
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline
  signal.throwIfAborted()
  const granted = await deviceLogin({ fetch: fetchImpl, signal, onUrl(url, ...userCode) {
    // 登录地址只经 onUrl 回传给客户端（设置页渲染成可点击链接，由宿主打开系统浏览器）；
    // 不再在 Node 侧 spawn xdg-open——手机 proot 没有该命令，会抛 ENOENT 而设备码轮询本身不依赖浏览器回调。
    onUrl?.(url, ...userCode)
    if (typeof openBrowser === 'function') { try { openBrowser(url) } catch { /* 自动打开失败不影响手动点击登录 */ } }
  } })
  signal.throwIfAborted()
  // realUserID 只是业务接口的附加身份，读不到不阻塞登录（签到时再补）。
  const identity = await fetchMiniMaxIdentity(fetchImpl, granted.accessToken, signal).catch(() => null)
  signal.throwIfAborted()
  const credential = sanitizeMiniMaxCredential({ ...granted, ...(identity ? { realUserID: identity.realUserID } : {}) })
  if (!credential) throw new Error('MiniMax Code 登录失败，请稍后重试')
  const uid = miniMaxUid(credential)
  return { uid, name: `MiniMax Code · ${uid.slice(-6)}`, credential }
}
