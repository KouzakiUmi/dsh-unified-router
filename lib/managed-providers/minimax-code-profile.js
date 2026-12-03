// Only profiles created by this channel's explicit `mcode login --region cn` are eligible.
// Do not import the user's MiniMax installation data, copy tokens, or rotate a refresh token.
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

const CLI_VERSION = '0.8.2'
export const MINIMAX_CODE_SETUP_NOTICE = `请先安装官方 @minimax-ai/code@${CLI_VERSION} 及受支持的 Node.js，再登录 MiniMax Code`
const PROFILE_DIR = 'minimax-code-profiles'
const OWNER_FILE = '.router-owner'
const ID = /^[0-9a-f]{32}$/
const UID = /^mc-[0-9a-f]{32}$/
const BINDING = /^[0-9a-f]{64}$/
const hash = value => createHash('sha256').update(value).digest('hex')
const invalid = () => new Error('MiniMax Code 专用账号资料不可用，请重新登录')
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value)

export function sanitizeMiniMaxProfile(value) {
  if (!record(value) || value.version !== 1 || value.region !== 'cn' || !matches(value.profileId, ID) ||
      !matches(value.binding, BINDING) || !matches(value.uid, UID)) return null
  return { version: 1, region: 'cn', profileId: value.profileId, binding: value.binding, uid: value.uid }
}

async function privateDir(path, create = false) {
  if (create) await mkdir(path, { mode: 0o700 }).catch(err => { if (err.code !== 'EEXIST') throw err })
  const st = await lstat(path)
  if (!st.isDirectory() || st.isSymbolicLink() || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077)))) throw invalid()
  return path
}

async function profileRoot(stateDir, create = false) {
  if (typeof stateDir !== 'string' || !isAbsolute(stateDir)) throw invalid()
  if (create) await mkdir(stateDir, { recursive: true, mode: 0o700 })
  // The Host chooses its state root. Every descendant we open below that trust boundary has a fixed name.
  return privateDir(join(await realpath(stateDir), PROFILE_DIR), create)
}

async function smallFile(path, limit) {
  const initial = await lstat(path)
  if (!initial.isFile() || initial.isSymbolicLink() || initial.nlink > 1 || initial.size > limit ||
      (process.getuid && (initial.uid !== process.getuid() || (initial.mode & 0o077)))) throw invalid()
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const current = await file.stat()
    if (!current.isFile() || current.dev !== initial.dev || current.ino !== initial.ino || current.size > limit) throw invalid()
    const data = Buffer.alloc(limit + 1)
    let n = 0
    while (n < data.length) {
      const { bytesRead } = await file.read(data, n, data.length - n, null)
      if (!bytesRead) break
      n += bytesRead
    }
    if (n > limit) throw invalid()
    return data.toString('utf8', 0, n)
  } finally { await file.close() }
}

function paths(home) {
  return { home, dataDir: join(home, 'data'), workspaceDir: join(home, 'workspace'), userDir: join(home, 'user'), tempDir: join(home, 'tmp') }
}

export async function allocateMiniMaxProfile(stateDir) {
  const root = await profileRoot(stateDir, true)
  const profileId = randomBytes(16).toString('hex'), binding = randomBytes(32).toString('hex')
  const dirs = paths(join(root, profileId))
  await mkdir(dirs.home, { mode: 0o700 }) // Never adopt a preexisting profile, even on a name collision.
  try {
    await writeFile(join(dirs.home, OWNER_FILE), hash(binding), { flag: 'wx', mode: 0o600 })
    for (const path of [dirs.dataDir, dirs.workspaceDir, dirs.userDir, dirs.tempDir]) await mkdir(path, { mode: 0o700 })
    return { ...dirs, profileId, binding }
  } catch (err) {
    // The exclusive mkdir above is the ownership proof even if marker creation failed.
    await rm(dirs.home, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}

async function ownedDirs(stateDir, reference) {
  if (!record(reference) || !matches(reference.profileId, ID) || !matches(reference.binding, BINDING)) throw invalid()
  const root = await profileRoot(stateDir)
  const dirs = paths(await privateDir(join(root, reference.profileId)))
  if (await smallFile(join(dirs.home, OWNER_FILE), 64) !== hash(reference.binding)) throw invalid()
  return dirs
}

export async function releaseMiniMaxProfile(reference, { stateDir } = {}) {
  if (!reference) return
  const dirs = await ownedDirs(stateDir, reference).catch(() => null)
  // Never delete arbitrary paths or the default CLI account. rm unlinks symlink entries, not their targets.
  if (dirs) await rm(dirs.home, { recursive: true, force: true, maxRetries: 2 }).catch(() => { throw invalid() })
}

// Read only the fixed prod/cn record in *this* explicit login's profile; take no secrets out of it.
// subject/accountId are optional (opaque grants). In that case the official loginEpoch UUID
// identifies this login, not a person: refresh preserves it, a different login rotates it.
export async function readMiniMaxIdentity(dataDir) {
  try {
    const auth = join(dataDir, 'auth')
    let root = dataDir
    for (const part of ['auth', 'prod', 'cn', 'mcode-public']) {
      root = join(root, part)
      const st = await lstat(root)
      if (!st.isDirectory() || st.isSymbolicLink() || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o022)))) throw invalid()
    }
    const state = JSON.parse(await smallFile(join(root, 'auth-state.json'), 16_384))
    if (![1, 2].includes(state.schemaVersion) || state.status !== 'authenticated' || state.storeKind !== 'file' || state.clientId !== 'mcode-public' ||
        state.audience !== 'agent-backend' || !Array.isArray(state.scopes) || !state.scopes.includes('agent.default') ||
        (state.region !== undefined && state.region !== 'cn') || (state.buildEnv !== undefined && state.buildEnv !== 'prod')) throw invalid()
    const payload = JSON.parse(await smallFile(join(root, 'auth.json'), 131_072))
    const key = `com.minimax.mcode.oauth.prod.cn\0${createHash('sha256').update(`${auth}\0mcode-public`).digest('base64url')}`
    const row = payload?.records?.[key]
    if (payload.schemaVersion !== 1 || !record(payload.records) || !record(row) || row.schemaVersion !== 1 || row.tokenType !== 'Bearer' ||
        row.clientId !== 'mcode-public' || row.audience !== 'agent-backend' || !Array.isArray(row.scopes) || !row.scopes.includes('agent.default') ||
        typeof row.accessToken !== 'string' || !row.accessToken || typeof row.refreshToken !== 'string' || !row.refreshToken || !Number.isFinite(row.expiresAtMs) ||
        !Number.isSafeInteger(row.generation) || row.generation < 0 || row.generation !== state.generation) throw invalid()
    const id = [row.subject, row.accountId]
    if (id.some(s => s !== undefined && (typeof s !== 'string' || !s.trim() || s.length > 512))) throw invalid()
    if (id.some(Boolean)) return `mc-${hash(JSON.stringify(['cn', ...id])).slice(0, 32)}`
    if (typeof row.loginEpoch !== 'string' || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u.test(row.loginEpoch)) throw invalid()
    return `mc-${hash(`mcode-grant-v1\0${JSON.stringify(['cn', row.loginEpoch])}`).slice(0, 32)}`
  } catch { throw invalid() }
}

// Official package engines: >=22.19 <23 || >=24 <27. Do not try an Electron/CLI/shim as the Node binary.
function supportedNode(version) {
  const match = /^v?(\d+)\.(\d+)\.\d+$/u.exec(version.trim())
  return match && ((+match[1] === 22 && +match[2] >= 19) || (+match[1] >= 24 && +match[1] < 27))
}

async function nodeAvailable(executable, signal) {
  if (!/^node(?:\.exe)?$/iu.test(basename(executable))) return false
  if (!process.versions.electron && executable === await realpath(process.execPath)) return Boolean(supportedNode(process.versions.node))
  const env = process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}
  return new Promise(resolve => execFile(executable, ['--version'], {
    shell: false, windowsHide: true, env, cwd: dirname(executable), signal, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 256,
  }, (error, version) => resolve(!error && Boolean(supportedNode(version)))))
}

// Do not walk up from the conversation workspace or run a .cmd/.ps1/PATH shim. The optional absolute
// override is an operator setting, never an RPC field. The installed official package owns all its runtime dependencies.
export async function resolveMiniMaxCli({ signal } = {}) {
  const override = process.env.UNIFIED_ROUTER_MINIMAX_CODE_CLI
  const candidates = override ? [override] : process.platform === 'win32'
    ? [join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'npm', 'node_modules', '@minimax-ai', 'code', 'cli.js')]
    : ['/usr/local/lib/node_modules', '/opt/homebrew/lib/node_modules', '/usr/lib/node_modules', ...(process.versions.electron ? [] : [resolve(dirname(process.execPath), '../lib/node_modules')])]
        .map(dir => join(dir, '@minimax-ai', 'code', 'cli.js'))
  for (const candidate of candidates) {
    if (!isAbsolute(candidate) || basename(candidate) !== 'cli.js') continue
    try {
      const entry = await realpath(candidate), directory = dirname(entry)
      const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
      if (basename(entry) !== 'cli.js' || basename(directory) !== 'code' || basename(dirname(directory)) !== '@minimax-ai' ||
          pkg.name !== '@minimax-ai/code' || pkg.version !== CLI_VERSION || !['./cli.js', 'cli.js'].includes(pkg.bin?.mcode) || !(await stat(entry)).isFile()) continue
      // Prefer an independent Node for the CLI's native dependencies when the Host is Electron.
      const node = process.env.UNIFIED_ROUTER_MINIMAX_CODE_NODE || (!process.versions.electron ? process.execPath : null)
      const runtimes = node ? [node] : process.platform === 'win32' ? [join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe')] : ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']
      for (const runtime of runtimes) {
        if (!isAbsolute(runtime)) continue
        if (!(await stat(runtime).catch(() => null))?.isFile()) continue
        const executable = await realpath(runtime)
        if (await nodeAvailable(executable, signal)) return { executable, args: [entry], version: CLI_VERSION }
      }
    } catch { /* Invalid or unavailable installation: never execute it. */ }
  }
  throw new Error(MINIMAX_CODE_SETUP_NOTICE)
}

export function miniMaxCliEnvironment(dirs, cli) {
  // Explicit allowlist: no agent credentials, provider keys, HTTP proxies, NODE_OPTIONS, dynamic loader,
  // plugin settings, or ambient MiniMax/DSH profiles. Even OS home/config/temp discovery stays private.
  const env = {
    HOME: dirs.userDir, USERPROFILE: dirs.userDir, APPDATA: dirs.userDir, LOCALAPPDATA: dirs.userDir,
    XDG_CONFIG_HOME: dirs.userDir, XDG_DATA_HOME: dirs.userDir, XDG_STATE_HOME: dirs.userDir,
    XDG_CACHE_HOME: dirs.tempDir, TEMP: dirs.tempDir, TMP: dirs.tempDir, TMPDIR: dirs.tempDir,
    MINIMAX_DATA_DIR: dirs.dataDir, MAVIS_DATA_DIR: dirs.dataDir, MAVIS_REGION: 'cn',
    DO_NOT_TRACK: '1', LANG: 'en_US.UTF-8', TZ: 'Asia/Shanghai',
    PATH: dirname(cli.executable),
  }
  if (process.platform === 'win32' && process.env.SystemRoot) {
    env.SystemRoot = process.env.SystemRoot
    env.WINDIR = env.SystemRoot
    env.PATH += `;${join(env.SystemRoot, 'System32')}`
  }
  return env
}

export async function prepareMiniMaxProfile(handle, { signal, resolveCli = resolveMiniMaxCli } = {}) {
  const active = () => { if (signal?.aborted || handle.signal?.aborted) throw new Error('操作已取消') }
  active()
  if (!await handle.isAccountCurrent()) throw invalid()
  const ref = sanitizeMiniMaxProfile(await handle.getCredential())
  if (!ref || !handle.entry?.id || handle.entry.enabled === false || ref.uid !== handle.entry.uid) throw invalid()
  const dirs = await ownedDirs(handle.stateDir, ref).catch(() => { throw invalid() })
  for (const dir of [dirs.dataDir, dirs.workspaceDir, dirs.userDir, dirs.tempDir]) await privateDir(dir).catch(() => { throw invalid() })
  if (await readMiniMaxIdentity(dirs.dataDir) !== ref.uid) throw invalid()
  const cli = await resolveCli({ signal })
  const latest = sanitizeMiniMaxProfile(await handle.getCredential())
  if (latest?.profileId !== ref.profileId || latest.binding !== ref.binding || latest.uid !== ref.uid || !await handle.isAccountCurrent()) throw invalid()
  active()
  return { owned: true, accountId: handle.entry.id, region: 'cn', dataDir: dirs.dataDir, workspaceDir: dirs.workspaceDir,
    env: miniMaxCliEnvironment(dirs, cli), cli }
}
