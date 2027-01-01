/** Qoder CN 原生 CLI 的只读文本目录。CLI 1.1.105 的 MODEL 列是显示名，不是请求 ID。 */
import { execFile } from 'node:child_process'
import { constants, readFileSync } from 'node:fs'
import { access, mkdir, open, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { userInfo } from 'node:os'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { QODER_CN_RETIRED_MODEL_KEYS, type QoderFallbackModel } from './qoder-product.js'

export const QODER_CLI_TIMEOUT_MS = 25_000
const MAX_BYTES = 256 * 1024
const MAX_ROWS = 512

export interface QoderCliResult {
  stdout: string
  stderr: string
  code: number
  spawnError?: string
}

export interface QoderCliModelRow { name: string; id?: string }
const MODEL_KEY = /^[A-Za-z0-9][A-Za-z0-9._+/-]{0,255}$/u
const MODEL_LABEL = /^[\p{L}\p{N}][\p{L}\p{N}._+ /-]{0,159}$/u
const QODER_ROUTE_KEYS: ReadonlySet<string> = new Set(['auto', 'fast'])

/** null = 非该版本的表形状，[] = 有效空结果。重复行留给归并层判断歧义。 */
export function parseQoderCliModels(stdout: string): QoderCliModelRow[] | null {
  if (Buffer.byteLength(stdout) > MAX_BYTES) return null
  const lines = stdout.trim().split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
  if (!lines.length) return []
  if (lines.shift() !== 'MODEL' || lines.length > MAX_ROWS) return null
  const out: QoderCliModelRow[] = []
  for (const line of lines) {
    if (/^Warning: no models available\b/i.test(line)) return lines.length === 1 ? [] : null
    const match = /^(.+?) \(([^()]+)\)$/u.exec(line)
    const name = match?.[1] ?? line, id = match?.[2]
    if (!MODEL_LABEL.test(name) || /\s{2}|\t/u.test(name) || name === 'MODEL' || (id && !MODEL_KEY.test(id))) return null
    out.push(id ? { name, id } : { name })
  }
  return out
}

/** 同名多 key 或同 key 多名字均不按出现顺序任选。null 记录冲突，不被后面的行冲掉。 */
function bind(index: Map<string, string | null>, key: string, value: string) {
  index.set(key, !index.has(key) || index.get(key) === value ? value : null)
}

export function mergeQoderCatalog(
  cli: readonly QoderCliModelRow[],
  fallback: readonly QoderFallbackModel[],
  previous: readonly QoderFallbackModel[] = [],
) {
  const retired = (id: string) => QODER_CN_RETIRED_MODEL_KEYS.has(id)
  // 已下线的调用 key 即使仍留在旧缓存、旧 CLI 输出或调用方传入的表里，也不能被复活。
  const byId = new Map(fallback.filter(model => !retired(model.id)).map(model => [model.id, model]))
  const byName = new Map<string, string | null>(), currentIds = new Map<string, string | null>()
  const counts = new Map<string, number>()
  for (const { name, id } of fallback) if (!retired(id)) bind(byName, name, id)
  // 旧缓存可能曾把名字本身当 ID；这样的缓存不能为纯显示名作证。
  for (const { name, id } of previous) if (!retired(id) && name !== id && MODEL_KEY.test(id)) bind(byName, name, id)
  for (const row of cli) {
    counts.set(row.name, (counts.get(row.name) ?? 0) + 1)
    if (row.id && retired(row.id)) continue
    const route = row.name.toLowerCase()
    if (QODER_ROUTE_KEYS.has(route)) bind(byName, row.name, route)
    if (row.id) bind(currentIds, row.id, row.name)
  }
  const candidates = cli.map(({ id, name }) => id ?? (counts.get(name) === 1 ? byName.get(name) : null))
  const namesForId = new Map(currentIds)
  cli.forEach(({ name }, i) => { if (candidates[i]) bind(namesForId, candidates[i]!, name) })
  const catalog: QoderFallbackModel[] = [], seen = new Set<string>()
  let partial = false, historical = false
  for (const [i, row] of cli.entries()) {
    const id = candidates[i]
    if ((counts.get(row.name) ?? 0) > 1) partial = true
    // 旧 CLI 或显式参数里带出的已下线 key：整份结果不再是可确认的完整目录。
    if (row.id && retired(row.id)) { partial = true; continue }
    // 当前显式 key 胜过历史别名；同一批纯名若抢同一个 key，则两者都不猜。
    if (!id || retired(id) || (currentIds.has(id) ? currentIds : namesForId).get(id) !== row.name || seen.has(id)) { partial = true; continue }
    if (!row.id && !QODER_ROUTE_KEYS.has(id)) historical = true
    seen.add(id)
    catalog.push({ ...(byId.get(id) ?? { id, contextWindow: 0 }), name: row.name })
  }
  return { catalog, partial, authoritative: catalog.length > 0 && !partial && !historical }
}

// Stable catalog capabilities only. Pricing may reflect a temporary promotion.
export function qoderCachedCapabilities(row: Partial<QoderFallbackModel> | undefined): Partial<QoderFallbackModel> {
  const validToken = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= 10_000_000
  const options = Array.isArray(row?.contextOptions) ? [...new Set<number>(row.contextOptions.filter(validToken))]
    .sort((a, b) => a - b).slice(0, 16) : []
  const context = row?.contextWindow
  const efforts = Array.isArray(row?.efforts)
    ? [...new Set<string>(row.efforts.filter(e => typeof e === 'string' && /^[a-z0-9_-]{1,32}$/i.test(e)))].slice(0, 16)
    : undefined
  return {
    ...(validToken(context) ? { contextWindow: context } : {}),
    ...(validToken(context) && options.includes(context) ? { contextOptions: options } : {}),
    ...(typeof row?.supportsImage === 'boolean' ? { supportsImage: row.supportsImage } : {}),
    ...(typeof row?.supportsThinking === 'boolean' ? { supportsThinking: row.supportsThinking } : {}),
    ...(typeof row?.supportsDisable === 'boolean' ? { supportsDisable: row.supportsDisable } : {}),
    ...(efforts !== undefined ? { efforts } : {}),
    ...(typeof row?.defaultEffort === 'string' && efforts?.includes(row.defaultEffort) ? { defaultEffort: row.defaultEffort } : {}),
    ...(validToken(row?.maxTokens) ? { maxTokens: row.maxTokens } : {}),
  }
}

export function readQoderCatalog(file: string, fallback: readonly QoderFallbackModel[]) {
  try {
    const rows = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(rows)) return null
    const input = rows.filter(row => typeof row?.id === 'string' && MODEL_KEY.test(row.id)
      && typeof row.name === 'string' && row.name.trim() && row.name.length <= 160).slice(0, MAX_ROWS)
    const byId = new Map(input.map(row => [row.id, row]))
    const catalog = mergeQoderCatalog(input, fallback).catalog.map(model =>
      ({ ...model, ...qoderCachedCapabilities(byId.get(model.id)) }))
    return catalog.length ? catalog : null
  } catch { return null }
}

export async function saveQoderCatalog(file: string, catalog: readonly QoderFallbackModel[]) {
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(temporary, JSON.stringify(catalog.map(model => ({
      id: model.id, name: model.name, ...qoderCachedCapabilities(model),
    }))), { mode: 0o600 })
    await rename(temporary, file)
  } finally { await unlink(temporary).catch(() => {}) }
}

export type QoderCatalogIssue = 'login-required' | 'cli-missing' | 'timeout' | 'cli-failed' | 'empty' | 'no-model-key' | 'partial-model-keys' | 'invalid-format' | 'partial-free-view'

export async function refreshQoderCatalog(
  runCli: () => Promise<QoderCliResult>,
  fallback: readonly QoderFallbackModel[],
  previous: readonly QoderFallbackModel[] = [],
): Promise<{ catalog: QoderFallbackModel[] | null; count: number; source: 'remote' | 'fallback'; authoritative: boolean; issue?: QoderCatalogIssue }> {
  const fail = (issue: QoderCatalogIssue) => ({ catalog: null, count: fallback.length, source: 'fallback' as const, authoritative: false, issue })
  try {
    const result = await runCli()
    if (result.spawnError === 'ENOENT') return fail('cli-missing')
    if (result.spawnError === 'timeout') return fail('timeout')
    if (result.spawnError) return fail('cli-failed')
    if (/^\s*(?:Not logged in\b|No qodercli login found\b)/im.test(`${result.stderr}\n${result.stdout}`)) return fail('login-required')
    if (result.code !== 0) return fail('cli-failed')
    const cli = parseQoderCliModels(result.stdout)
    if (cli === null) return fail('invalid-format')
    if (cli.length === 0) return fail('empty')
    const { catalog, partial, authoritative } = mergeQoderCatalog(cli, fallback, previous)
    if (catalog.length === 0) return fail('no-model-key')
    return { catalog, count: catalog.length, source: 'remote', authoritative, ...(partial ? { issue: 'partial-model-keys' as const } : {}) }
  } catch {
    return fail('cli-failed')
  }
}

function outside(dir: string, path: string) {
  const rel = relative(dir, path)
  return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)
}

/** 避免把同名 shell/npm 脚本当成原生 CLI；文件头只判文件类型，不是发布者签名。 */
async function nativeFile(file: string) {
  if (!(await stat(file)).isFile()) return false
  await access(file, constants.X_OK)
  const handle = await open(file, 'r')
  try {
    const magic = Buffer.alloc(4)
    if ((await handle.read(magic, 0, magic.length, 0)).bytesRead !== magic.length) return false
    if (process.platform === 'win32') return magic.readUInt16BE(0) === 0x4d5a
    if (process.platform === 'darwin') return ['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca'].includes(magic.toString('hex'))
    return magic.readUInt32BE(0) === 0x7f454c46
  } finally { await handle.close() }
}

export async function resolveQoderCli({ home = userInfo().homedir, path = process.env.PATH ?? '', cwd = process.cwd() } = {}): Promise<string | undefined> {
  const win = process.platform === 'win32', workspace = await realpath(cwd)
  // home 可能带符号链接祖先（如 /tmp→/var/tmp/...）：trusted 必须与候选的 realpath 同口径，
  // 否则同目录校验 relative(trusted, dirname(file)) 会因「字面 vs 规范化」不等而误拒用户内置安装。
  const homeReal = isAbsolute(home) ? await realpath(home).catch(() => home) : undefined
  const trusted = homeReal ? join(homeReal, '.qoder-cn', 'bin', 'qoderclicn') : undefined
  const names = win ? ['qoderclicn.exe'] : ['qoderclicn', 'qodercn']
  const dirs = [trusted, ...path.split(delimiter).map(dir => win ? dir.replace(/^"(.*)"$/, '$1') : dir)]
  for (const dir of new Set(dirs)) {
    // Win32 的 \relative 是盘符相对路径，UNC 也不是本机原生安装位置。
    if (!dir || !isAbsolute(dir) || (win && !/^[A-Za-z]:[\\/]/u.test(dir))) continue
    for (const name of names) {
      const candidate = resolve(dir, name)
      try {
        const file = await realpath(candidate)
        // 已知的用户安装只接受同目录真实目标（安装器的版本符号链接）。
        // 其余 PATH 候选连同其链接目标都不能从当前或下级工作目录取。
        if (dir === trusted ? relative(trusted, dirname(file)) !== '' : !outside(workspace, candidate) || !outside(workspace, file)) continue
        if (await nativeFile(file)) return file
      } catch { /* 不存在、不可执行或无权访问，继续查找独立安装 */ }
    }
  }
}

const exec = promisify(execFile)
const failed = (spawnError: string): QoderCliResult => ({ stdout: '', stderr: '', code: 1, spawnError })

/** 只转交现有 CLI 所需的用户/系统/网络环境，不把 DSH 或其他提供方的环境令牌传给子进程。 */
function cliEnvironment(file: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NO_COLOR: '1' }
  for (const key of ['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'WINDIR', 'SystemDrive', 'ProgramFiles', 'ProgramData',
    'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
    'QODERCN_CONFIG_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  env.PATH = [dirname(file), ...(process.platform === 'win32' ? (env.SystemRoot ? [join(env.SystemRoot, 'System32')] : []) : ['/usr/bin', '/bin'])].join(delimiter)
  return env
}

/** 子进程只看安装目录、所需环境及固定参数；不启用 shell，也不给提示词。 */
async function spawnCli(file: string, signal: AbortSignal, execute: typeof exec): Promise<QoderCliResult> {
  const pending = execute(file, ['--list-models'], { cwd: dirname(file), env: cliEnvironment(file), shell: false, windowsHide: true,
    encoding: 'utf8', signal, killSignal: 'SIGKILL', maxBuffer: MAX_BYTES })
  pending.child.stdin?.end()
  const { stdout, stderr } = await pending
  return { stdout, stderr, code: 0 }
}

/** 取消/超时/输出超限均不接收部分输出。 */
export async function defaultRunQoderCli(signal?: AbortSignal, { locate = resolveQoderCli, execute = exec, timeoutMs = QODER_CLI_TIMEOUT_MS } = {}): Promise<QoderCliResult> {
  if (signal?.aborted) return failed('aborted')
  const expiry = AbortSignal.timeout(timeoutMs)
  const life = signal ? AbortSignal.any([signal, expiry]) : expiry
  try {
    const file = await locate()
    life.throwIfAborted()
    if (!file) return failed('ENOENT')
    return await spawnCli(file, life, execute)
  } catch (error) {
    if (signal?.aborted) return failed('aborted')
    if (expiry.aborted) return failed('timeout')
    const err = error as { code?: unknown; stderr?: unknown; stdout?: unknown }
    if (typeof err?.code === 'number') return { code: err.code, stdout: typeof err.stdout === 'string' ? err.stdout : '', stderr: typeof err.stderr === 'string' ? err.stderr : '' }
    return failed(err?.code === 'ENOENT' ? 'ENOENT' : 'spawn-failed')
  }
}
