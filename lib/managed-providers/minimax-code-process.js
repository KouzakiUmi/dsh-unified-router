// Transport only. The model adapter, owned login profile, and public channel each have their own
// boundary. Nothing from model input can select a command, module, path, account or environment.
import { execFile, spawn as spawnNode } from 'node:child_process'
import { lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { MINIMAX_CODE_SETUP_NOTICE, prepareMiniMaxProfile } from './minimax-code-profile.js'
import { MODEL_INPUT_BYTES, MODEL_OUTPUT_BYTES, MODEL_EVENT_BYTES, MODEL_FAILURES, modelLines, modelLine, modelPayload, modelEvent } from './minimax-code-worker.js'

const ENTRY = fileURLToPath(new URL('./minimax-code-worker.js', import.meta.url))
const MAX_MS = 10 * 60_000
const MAX_ACTIVE = 4
let active = 0
const execFileAsync = promisify(execFile)
const messages = {
  ABORTED: 'MiniMax Code 模型请求已取消', TIMEOUT: 'MiniMax Code 模型请求超时',
  BUSY: 'MiniMax Code 模型进程繁忙', INVALID: 'MiniMax Code 模型请求无效',
  ROUTE: 'MiniMax Code 专用账号或模型路由已失效', FAILED: 'MiniMax Code 模型运行失败',
  SETUP: MINIMAX_CODE_SETUP_NOTICE, AUTH: 'MiniMax Code 账号登录已失效，请重新登录',
  MODEL: '当前 MiniMax Code 账号无法使用所选模型或上下文档位',
  QUOTA: '当前 MiniMax Code 账号的模型额度不足', LIMIT: '请求超过 MiniMax Code 模型的使用限制',
}
class ProcessFailure extends Error {
  constructor(key) {
    super(messages[key]); this.code = `MINIMAX_PROCESS_${key}`
    if (key === 'ABORTED') this.name = 'AbortError'
    delete this.stack // Even a host which serializes Error.stack must not disclose local paths.
  }
}
const fault = key => new ProcessFailure(key)
const absolute = value => typeof value === 'string' && isAbsolute(value) && !/[\x00-\x1f]/u.test(value)
const keepEnv = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
  'TEMP', 'TMP', 'TMPDIR', 'MINIMAX_DATA_DIR', 'MAVIS_DATA_DIR', 'MAVIS_REGION', 'DO_NOT_TRACK', 'LANG', 'TZ', 'PATH', 'SystemRoot', 'WINDIR']

async function privateScratch(cwd, signal) {
  const entry = await lstat(cwd)
  if (!entry.isDirectory() || entry.isSymbolicLink() || (await readdir(cwd)).length) throw fault('SETUP')
  if (process.platform !== 'win32') {
    if (entry.uid !== process.getuid() || (entry.mode & 0o077) !== 0) throw fault('SETUP')
    return
  }
  // 0.8.2's mandatory migration backup appends 112 UTF-16 units to cwd (122 incl. metadata).
  // Native SQLite can fail well below the Win32 extended-path limit. Never turn off the backup.
  if (cwd.length > 128) throw fault('SETUP')
  const root = process.env.SystemRoot
  if (!absolute(root)) throw fault('SETUP')
  const system = join(root, 'System32'), options = { cwd: system, shell: false, windowsHide: true, timeout: 5000,
    maxBuffer: 8192, killSignal: 'SIGKILL', env: { SystemRoot: root, WINDIR: root }, signal }
  // mkdtemp is exclusive, but Windows ignores POSIX mode. Protect *only the new empty directory*
  // before handing it to the worker. No user/model input is a utility/path/argument on this route.
  try {
    const { stdout } = await execFileAsync(join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options)
    const sid = /,"(S-1-\d+(?:-\d+)+)"$/u.exec(stdout.trim())?.[1]
    if (!sid) throw fault('SETUP')
    await execFileAsync(join(system, 'icacls.exe'), [cwd, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/L'], options)
    const bound = await lstat(cwd)
    if (!bound.isDirectory() || bound.isSymbolicLink() || entry.dev !== bound.dev || entry.ino !== bound.ino || (await readdir(cwd)).length) throw fault('SETUP')
  } catch { throw fault('SETUP') }
}

function boundProfile(p, accountId) {
  const cli = p?.cli, env = p?.env
  if (p?.owned !== true || p.accountId !== accountId || p.region !== 'cn' ||
      !absolute(p.dataDir) || !absolute(p.workspaceDir) || !env || env === process.env ||
      !absolute(env.HOME) || env.USERPROFILE !== env.HOME || !absolute(env.TMPDIR) ||
      env.MINIMAX_DATA_DIR !== p.dataDir || env.MAVIS_DATA_DIR !== p.dataDir || env.MAVIS_REGION !== 'cn' ||
      new Set([p.dataDir, p.workspaceDir, env.HOME, env.TMPDIR]).size !== 4) throw fault('ROUTE')
  if (cli?.version !== '0.8.2' || !absolute(cli.executable) || !/^node(?:\.exe)?$/iu.test(basename(cli.executable)) ||
      !Array.isArray(cli.args) || cli.args.length !== 1 || !absolute(cli.args[0]) || basename(cli.args[0]) !== 'cli.js') throw fault('SETUP')
  return { cliEntry: cli.args[0], node: cli.executable, dataDir: p.dataDir, workspaceDir: p.workspaceDir,
    env: Object.fromEntries(keepEnv.filter(k => typeof env[k] === 'string').map(k => [k, env[k]])) }
}

// Race only the caller's wait, never leave an actual child behind. No rejected signal reason or
// dependency exception leaves this module; some contain credentials, transcripts or filesystem paths.
function untilAbort(promise, signal) {
  if (signal.aborted) { Promise.resolve(promise).catch(() => {}); return Promise.reject(fault('ABORTED')) }
  return new Promise((ok, fail) => {
    const stop = () => fail(fault('ABORTED'))
    signal.addEventListener('abort', stop, { once: true })
    Promise.resolve(promise).then(ok, fail).finally(() => signal.removeEventListener('abort', stop))
  })
}

async function prepareBinding({ handle, accountId, uid, signal, prepareProfile }) {
  signal.throwIfAborted()
  let p
  try { p = await untilAbort(prepareProfile(handle, { signal }), signal) } catch (e) {
    throw fault(e instanceof Error && e.message === MINIMAX_CODE_SETUP_NOTICE ? 'SETUP' : 'ROUTE')
  }
  const profile = boundProfile(p, accountId)
  if (handle.entry.id !== accountId || handle.entry.uid !== uid || handle.entry.enabled === false ||
      !await untilAbort(handle.isRouteCurrent(), signal)) throw fault('ROUTE')
  signal.throwIfAborted()
  return profile
}

function payloadPacket(value) {
  try {
    const payload = modelPayload(value)
    const names = new Set((payload.context.tools ?? []).map(tool => tool.name))
    // Snapshot before any await: changing the caller's object afterwards cannot change the request.
    return { encoded: modelLine(payload, MODEL_INPUT_BYTES).slice(0, -1), names }
  } catch { throw fault('INVALID') }
}

function initialLine(profile, workspaceDir, encoded) {
  const meta = JSON.stringify({ type: 'init', cliEntry: profile.cliEntry, dataDir: profile.dataDir, workspaceDir })
  const line = `${meta.slice(0, -1)},"payload":${encoded}}\n`
  if (Buffer.byteLength(line) > MODEL_INPUT_BYTES) throw fault('INVALID')
  return line
}

function watchChild(child, signal) {
  const died = new AbortController()
  const life = AbortSignal.any([signal, died.signal])
  const onError = () => died.abort()
  let closed = false
  // Drain fd 3 even on nonzero exit: a complete, fixed failure code can still be in the pipe.
  const close = new Promise(ok => child.once('close', (code, sig) => { closed = true; ok(code === 0 && !sig) }))
  const kill = () => {
    if (!closed) { child.stdin?.destroy(); try { child.kill('SIGKILL') } catch { /* wait for actual close */ } }
  }
  child.on('error', onError); child.stdin?.on('error', onError); child.stdio[3]?.on('error', onError)
  life.addEventListener('abort', kill, { once: true })
  if (life.aborted) kill()
  return { life, close, kill, detach: () => life.removeEventListener('abort', kill) }
}

function writeLine(writable, line) {
  return new Promise((ok, fail) => writable.write(line, error => error ? fail(fault('FAILED')) : ok()))
}

async function collect({ child, life, approve, names, onEvent }) {
  const ids = new Set(), tail = []
  let granted = false, terminal, count = 0
  for await (const msg of modelLines(child.stdio[3], MODEL_EVENT_BYTES, MODEL_OUTPUT_BYTES)) {
    life.throwIfAborted()
    if (++count > 256_000 || terminal) throw fault('FAILED')
    if (msg?.type === 'failed') {
      const safe = Object.keys(msg).length === 2 && MODEL_FAILURES.includes(msg.code) ? msg.code : 'FAILED'
      throw fault(safe)
    }
    if (!granted) {
      if (msg?.type !== 'ready' || Object.keys(msg).length !== 1) throw fault('FAILED')
      await approve()
      life.throwIfAborted()
      await writeLine(child.stdin, '{"type":"go"}\n'); granted = true
      continue
    }
    const event = modelEvent(msg)
    if (event.type === 'tool') {
      if (!names.has(event.name) || ids.has(event.id) || ids.size >= 1024) throw fault('FAILED')
      ids.add(event.id)
    }
    if (event.type === 'done') {
      if ((event.reason === 'toolUse') !== (ids.size !== 0)) throw fault('FAILED')
      terminal = event
    } else if (ids.size) tail.push(event) // Never publish a partial/uncommitted tool batch.
    else await untilAbort(onEvent(event), life)
  }
  if (!granted || !terminal) throw fault('FAILED')
  return [...tail, terminal]
}

async function interact({ spawn, binding, workspaceDir, line, names, onEvent, scope }) {
  scope.signal.throwIfAborted()
  // Runtime-owned temporary state is a descendant of the directory we remove after close, including
  // when SIGKILL prevents the upstream adapter's finally from running. Persist only the owned login.
  const env = { ...binding.env, TEMP: workspaceDir, TMP: workspaceDir, TMPDIR: workspaceDir, XDG_CACHE_HOME: workspaceDir }
  const child = spawn(binding.node, [ENTRY], {
    shell: false, windowsHide: true, cwd: workspaceDir, env, stdio: ['pipe', 'ignore', 'ignore', 'pipe'],
  })
  const { life, close, kill, detach } = watchChild(child, scope.signal)
  try {
    const approve = async () => {
      const latest = await prepareBinding({ ...scope, signal: life })
      if (JSON.stringify(latest) !== JSON.stringify(binding)) throw fault('ROUTE')
    }
    await untilAbort(writeLine(child.stdin, line), life)
    const tail = await untilAbort(collect({ child, life, approve, names, onEvent }), life)
    if (!await untilAbort(close, life)) throw fault('FAILED')
    scope.signal.throwIfAborted()
    for (const event of tail) { scope.signal.throwIfAborted(); await untilAbort(onEvent(event), scope.signal) }
  } finally {
    kill(); await close; detach() // kill() is delivery, NOT a process/stdio-exit confirmation.
  }
}

/** Start one authorized model request. Internal DI parameters are never projected from model input. */
export async function runMiniMaxProcess(handle, payload, {
  signal, onEvent, prepareProfile = prepareMiniMaxProfile, spawn = spawnNode, timeoutMs = MAX_MS, tempRoot = tmpdir(),
} = {}) {
  if (active >= MAX_ACTIVE) throw fault('BUSY')
  if (typeof onEvent !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw fault('INVALID')
  const caller = AbortSignal.any([handle?.signal, signal].filter(Boolean))
  if (caller.aborted) throw fault('ABORTED')
  const expiry = AbortSignal.timeout(Math.min(timeoutMs, MAX_MS))
  const lifetime = AbortSignal.any([caller, expiry])
  const scope = { handle, accountId: handle?.entry?.id, uid: handle?.entry?.uid, signal: lifetime, prepareProfile }
  let cwd
  active++
  try {
    if (!scope.accountId || !scope.uid || typeof handle.isRouteCurrent !== 'function' || handle.entry.enabled === false) throw fault('ROUTE')
    const { encoded, names } = payloadPacket(payload)
    if (!await untilAbort(handle.isRouteCurrent(), lifetime)) throw fault('ROUTE')
    const binding = await prepareBinding(scope)
    // The login/profile path may itself exceed MAX_PATH once SQLite appends its backup filename.
    // Only the invocation's scratch tree belongs here, not the account's data, grants or HOME.
    if (!absolute(tempRoot)) throw fault('SETUP')
    cwd = await mkdtemp(join(await realpath(tempRoot), 'mc-'))
    await privateScratch(cwd, lifetime)
    const line = initialLine(binding, cwd, encoded)
    await interact({ spawn, binding, workspaceDir: cwd, line, names, onEvent, scope })
  } catch (e) {
    if (caller.aborted) throw fault('ABORTED')
    if (expiry.aborted) throw fault('TIMEOUT')
    throw e instanceof ProcessFailure && e.code !== 'MINIMAX_PROCESS_ABORTED' ? e : fault('FAILED')
  } finally {
    try { if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 75 }) }
    catch { throw fault('FAILED') } finally { active-- }
  }
}
