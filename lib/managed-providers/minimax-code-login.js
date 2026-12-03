import { spawn } from 'node:child_process'
import { openSystemBrowser } from '../browser-login.js'
import { allocateMiniMaxProfile, miniMaxCliEnvironment, readMiniMaxIdentity, releaseMiniMaxProfile, resolveMiniMaxCli } from './minimax-code-profile.js'

const publicCode = /^[A-Za-z0-9_-]{1,128}$/u
const normalizeKey = key => key.toLowerCase().replace(/[^a-z]/gu, '')

function authorizationUrl(input) {
  if (typeof input !== 'string' || input.length > 4096 || /[\s\\"\p{Cc}]/u.test(input)) throw new Error('授权地址无效')
  const url = new URL(input)
  if (url.origin !== 'https://account.minimax.cn' || url.username || url.password || url.hash) throw new Error('授权地址无效')
  // Only the verification page returned by the genuine CN CLI is shown, never a token or arbitrary callback target.
  for (const [key] of url.searchParams) {
    const normalized = normalizeKey(key)
    if (/token|devicecode|codeverifier|clientsecret|apikey|password|redirect|callback|return(?:to|url)|^next$/u.test(normalized)) throw new Error('授权地址无效')
  }
  return url
}

function hasEmbeddedCode(url, printed) {
  // A URL with a conflicting (or ambiguous repeated) code is not the same authorization attempt.
  // In particular, a matching arbitrary query value must not mask a different user_code.
  const embedded = [...url.searchParams].filter(([key]) => ['usercode', 'verificationcode', 'code'].includes(normalizeKey(key)))
  if (embedded.length > 1 || (embedded.length === 1 && embedded[0][1] !== printed)) throw new Error('授权码不一致')
  return embedded.length === 1 || url.pathname.split('/').some(segment => decodeURIComponent(segment) === printed)
}

function runLogin({ cli, dirs, signal, onUrl, spawnCli }) {
  if (signal.aborted) throw new Error('登录已取消')
  return new Promise((resolve, reject) => {
    const fail = () => new Error('MiniMax Code 登录失败，请在官网重新授权')
    let child
    try { child = spawnCli(cli.executable, [...cli.args, 'login', '--region', 'cn', '--no-browser'], {
      shell: false, windowsHide: true, cwd: dirs.workspaceDir, env: miniMaxCliEnvironment(dirs, cli), stdio: ['ignore', 'ignore', 'pipe'],
    }) } catch { return reject(fail()) }
    let buffer = '', total = 0, url, code, seen = false, failure
    function stop(err) {
      if (failure) return
      failure = err
      // No shell/daemon started by this command. Wait for close before releasing the profile.
      try { child.kill('SIGKILL') } catch {}
    }
    const abort = () => stop(new Error('登录已取消或超时'))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    child.once('error', () => { failure ??= fail() })
    child.stderr.setEncoding('utf8')
    child.stderr.once('error', () => stop(fail()))
    child.stderr.on('data', value => {
      if (failure) return
      total += Buffer.byteLength(value)
      if (total > 65_536) return stop(fail())
      buffer += value
      let idx
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '')
        buffer = buffer.slice(idx + 1)
        try {
          if (line.startsWith('Open: ')) {
            if (url) throw fail()
            url = authorizationUrl(line.slice('Open: '.length))
          } else if (line.startsWith('Code: ')) {
            if (!url || code !== undefined) throw fail()
            code = line.slice('Code: '.length)
            if (!publicCode.test(code)) throw fail()
          } else if (line === 'Waiting for authorization…') {
            // 0.8.2 prints one progress frame: Open / Code / Waiting. Only the public Code line may
            // be displayed separately, and only if its URL is generic; never synthesize a complete URL.
            if (!url || !code || seen) throw fail()
            const embedded = hasEmbeddedCode(url, code)
            seen = true
            if (embedded) onUrl(url.href)
            else onUrl(url.href, code)
          }
        } catch { return stop(fail()) }
      }
    })
    child.once('close', code => {
      signal.removeEventListener('abort', abort)
      if (failure || code !== 0 || !seen) reject(failure ?? fail())
      else resolve()
    })
  })
}

export async function loginMiniMaxCode({ stateDir, signal, onUrl, openBrowser = openSystemBrowser, spawnCli = spawn, resolveCli = resolveMiniMaxCli }) {
  const deadline = AbortSignal.timeout(300_000)
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline
  signal.throwIfAborted()
  const cli = await resolveCli({ signal })
  signal.throwIfAborted()
  const dirs = await allocateMiniMaxProfile(stateDir).catch(() => { throw new Error('无法创建 MiniMax Code 专用账号资料') })
  try {
    await runLogin({ cli, dirs, signal, spawnCli, onUrl(url, ...publicUserCode) {
      if (publicUserCode.length && typeof onUrl !== 'function') throw new Error('无法展示公开授权码')
      onUrl?.(url, ...publicUserCode)
      openBrowser(url)
    } })
    signal.throwIfAborted()
    const uid = await readMiniMaxIdentity(dirs.dataDir)
    signal.throwIfAborted()
    return { uid, name: `MiniMax Code · ${uid.slice(-6)}`, credential: { version: 1, region: 'cn', profileId: dirs.profileId, binding: dirs.binding, uid } }
  } catch (err) {
    await releaseMiniMaxProfile(dirs, { stateDir })
    throw err
  }
}
