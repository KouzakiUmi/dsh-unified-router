// WPS 灵犀 2.0 实验渠道：驱动本机官方 app-server 的隔离 stdio 客户端。
//
// 只复用官方 lingxi.exe 的 JSON-RPC，不调用私有 HTTP 网关，不读取桌面端
// Cookie 库，不借用官方凭据文件。进程使用独立 config / data-dir，凭据只经
// account/login/start 传入；子进程退出、取消与超时都会清理待决请求。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

export const LINGXI_PROTOCOL_VERSION = '2026-08-13'
export const LINGXI_CLIENT_INFO = Object.freeze({ name: 'unified-router-lingxi-probe', version: '0.1.0' })
// The 1.x field notes report that cowork_client can collide with a running
// desktop while cowork_timer_client accepts third-party runs. Keep this
// switchable for a user's 2.0 probe without baking in a hidden session type.
export const LINGXI_DEFAULT_SESSION_TYPE = 'cowork_timer_client'
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_LINE_BYTES = 8 * 1024 * 1024
const STDERR_TAIL_BYTES = 4096

export class LingxiRuntimeError extends Error {
  constructor(code, message, { rpcCode, status } = {}) {
    super(message)
    this.name = 'LingxiRuntimeError'
    this.code = code
    if (rpcCode !== undefined) this.rpcCode = rpcCode
    if (status !== undefined) this.status = status
  }
}

export function resolveLingxiRuntimeExe(env = process.env) {
  const override = typeof env.UR_LINGXI_RUNTIME_EXE === 'string' ? env.UR_LINGXI_RUNTIME_EXE.trim() : ''
  if (override) return existsSync(override) ? override : null
  const appData = env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  const candidates = [
    join(appData, 'WPS 灵犀', 'app_server_link', 'service', 'lingxi.exe'),
    join(appData, 'WPS 灵犀', 'app_server_link', 'service', 'lingxi.exe'),
  ]
  return candidates.find(candidate => existsSync(candidate)) ?? null
}

function stableId(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function lingxiDeviceId(wpsSid) {
  return `ur-lingxi-${stableId(`ur-lingxi-device:${wpsSid}`).slice(0, 24)}`
}

function abortError() {
  return new LingxiRuntimeError('aborted', '灵犀运行时请求已取消')
}

// Keep normal OS networking, locale, proxy and certificate settings, but do not
// inherit DSH API keys or unrelated secret environment variables.
const RUNTIME_ENV_NAMES = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'OS', 'PROCESSOR_ARCHITECTURE', 'SystemDrive', 'ProgramData', 'PUBLIC',
  'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles', 'ALLUSERSPROFILE',
  'NUMBER_OF_PROCESSORS', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'USERNAME', 'USERDOMAIN', 'HOMEDRIVE', 'HOMEPATH',
  'HOME', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
]
function runtimeEnvironment(source = process.env) {
  const env = {}
  for (const name of RUNTIME_ENV_NAMES) if (typeof source[name] === 'string') env[name] = source[name]
  return env
}

export class LingxiRuntime {
  constructor(options = {}) {
    this.options = options
    this.exePath = options.exePath === undefined ? resolveLingxiRuntimeExe() : options.exePath
    this.stateDir = options.stateDir
    this.wpsSid = options.wpsSid
    this.deviceId = options.deviceId ?? lingxiDeviceId(options.wpsSid ?? '')
    this.deviceName = options.deviceName ?? hostname()
    this.sessionType = options.sessionType ?? LINGXI_DEFAULT_SESSION_TYPE
    this.timeouts = {
      initialize: options.initializeTimeoutMs ?? 120_000,
      login: options.loginTimeoutMs ?? 120_000,
      request: options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      run: options.runTimeoutMs ?? 60_000,
    }
    this.spawnImpl = options.spawnImpl ?? spawn
    this.child = null
    this.nextId = 0
    this.pending = new Map()
    this.buffer = ''
    this.bufferBytes = 0
    this.decoder = new StringDecoder('utf8')
    this.stderrTail = ''
    this.closed = false
    this.started = null
    this.listeners = new Set()
    this.runtimePid = null
    this.workspaceDir = null
    this.configFile = null
    this.dataDir = null
    this.rootDir = null
    this.cleanupPromise = null
    this.disposalPromise = null
  }

  onEvent(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  emitEvent(message) {
    for (const listener of [...this.listeners]) {
      try { listener(message) } catch { /* a consumer must not break the RPC reader */ }
    }
  }

  async ensureStarted() {
    if (this.closed) throw new LingxiRuntimeError('closed', '灵犀运行时已关闭')
    if (!this.started) {
      this.started = this.start().catch(error => {
        this.started = null
        throw error
      })
    }
    return this.started
  }

  async prepareDirs() {
    if (!this.stateDir) throw new LingxiRuntimeError('no_state', '灵犀运行时缺少隔离状态目录')
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    // Each runtime owns a private root: parallel DSH calls (main turn and
    // title generation) must not race on one SQLite/state directory.
    this.rootDir = await mkdtemp(join(this.stateDir, 'lingxi-runtime-'))
    this.dataDir = join(this.rootDir, 'state')
    this.workspaceDir = join(this.rootDir, 'workspace')
    this.configFile = join(this.rootDir, 'config.json')
    await Promise.all([
      mkdir(this.dataDir, { recursive: true, mode: 0o700 }),
      mkdir(this.workspaceDir, { recursive: true, mode: 0o700 }),
      mkdir(join(this.workspaceDir, 'skills'), { recursive: true, mode: 0o700 }),
    ])
    // Do not copy the desktop config: it contains the official app's local
    // paths and tracing settings. Keep its default sandbox. Only override the
    // tracing endpoint to an inert loopback URL so this probe cannot send
    // client traces if the runtime enables its compiled-in tracing defaults.
    const config = { compact: {}, tracing: { endpoint: 'http://127.0.0.1:1/' } }
    const temporary = this.configFile + '.tmp'
    await writeFile(temporary, JSON.stringify(config), { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, this.configFile)
  }

  async cleanupRoot() {
    if (this.cleanupPromise) return this.cleanupPromise
    if (!this.rootDir) return
    const root = this.rootDir
    this.rootDir = null
    const job = rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {
      // The runtime may still be releasing a handle. Allow the close handler
      // to try again instead of leaving a half-deleted private directory.
      if (this.closed) this.rootDir = root
    }).finally(() => {
      if (this.cleanupPromise === job) this.cleanupPromise = null
    })
    this.cleanupPromise = job
    await job
  }

  async start() {
    if (!this.exePath || !existsSync(this.exePath)) {
      throw new LingxiRuntimeError('runtime_missing', '未找到本机 WPS 灵犀运行时，请确认已安装 WPS 灵犀 2.0 桌面端。', { status: 503 })
    }
    if (!this.wpsSid) throw new LingxiRuntimeError('auth', '未提供 WPS 灵犀登录态，请先导入 wps_sid。', { status: 401 })
    await this.prepareDirs()
    const args = ['--stdin', '--auth-storage=runtime', '--config', this.configFile, '--data-dir', this.dataDir]
    let child
    try {
      child = this.spawnImpl(this.exePath, args, {
        cwd: this.workspaceDir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: runtimeEnvironment(this.options.env ?? process.env),
      })
    } catch (error) {
      await this.cleanupRoot()
      throw new LingxiRuntimeError('spawn_failed', '无法启动本机 WPS 灵犀运行时。', { status: 503 })
    }
    this.child = child
    this.runtimePid = child.pid ?? null
    this.attachChild(child)
    try {
      const init = await this.request('initialize', {
        protocol_version: LINGXI_PROTOCOL_VERSION,
        client_info: LINGXI_CLIENT_INFO,
        capabilities: { bash_approval: false, skill_management: false, timer_task: false, auth_refresh: false },
        device_id: this.deviceId,
        device_name: this.deviceName,
      }, { timeoutMs: this.timeouts.initialize })
      if (!init || typeof init !== 'object') throw new LingxiRuntimeError('protocol', '灵犀运行时初始化返回格式异常')
      if (init.protocol_version !== LINGXI_PROTOCOL_VERSION) {
        throw new LingxiRuntimeError('protocol_version', `灵犀运行时协议版本不匹配（期望 ${LINGXI_PROTOCOL_VERSION}，实际 ${String(init.protocol_version ?? '未知')}）`)
      }
      await this.notify('initialized')
      await this.login()
      return { protocolVersion: init.protocol_version, serverInfo: init.server_info ?? null, capabilities: init.capabilities ?? null }
    } catch (error) {
      await this.dispose()
      throw error
    }
  }

  attachChild(child) {
    child.stdout?.on('data', chunk => this.consume(chunk))
    child.stderr?.on('data', chunk => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES)
    })
    child.on?.('error', error => {
      this.closed = true
      this.failAll(new LingxiRuntimeError('spawn_failed', '灵犀运行时进程异常。', { status: 503 }))
      if (!child.pid) void this.cleanupRoot()
    })
    child.on?.('exit', (code, signal) => {
      if (!this.closed) {
        this.closed = true
        this.failAll(new LingxiRuntimeError('runtime_exited', `灵犀运行时进程已退出（code=${code ?? 'unknown'}）。`, { status: 503 }))
      }
      void this.cleanupRoot()
    })
    child.on?.('close', () => { this.closed = true; void this.cleanupRoot() })
  }

  consume(chunk) {
    if (this.closed) return
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    this.buffer += this.decoder.write(bytes)
    this.bufferBytes = Buffer.byteLength(this.buffer)
    let newline
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '')
      this.buffer = this.buffer.slice(newline + 1)
      this.bufferBytes = Buffer.byteLength(this.buffer)
      if (line.trim()) {
        this.routeLine(line)
        if (this.closed) break
      }
    }
    if (this.bufferBytes > MAX_LINE_BYTES) {
      this.dispose()
    }
  }

  routeLine(line) {
    let message
    try { message = JSON.parse(line) } catch {
      this.dispose()
      return
    }
    if (!message || typeof message !== 'object') return
    if (message.id !== undefined && message.method === undefined) {
      const entry = this.pending.get(String(message.id))
      if (!entry) return
      this.pending.delete(String(message.id))
      clearTimeout(entry.timer)
      entry.signal?.removeEventListener('abort', entry.abort)
      if (message.error) {
        const data = message.error.data
        entry.reject(new LingxiRuntimeError('rpc', '灵犀运行时请求失败。', {
          rpcCode: message.error.code, status: classifyRpcError(message.error),
        }))
      } else entry.resolve(message.result)
      return
    }
    if (message.method) {
      if (message.id !== undefined) {
        // Server-initiated requests are not part of this read-only probe. Never
        // silently grant a permission or approval; decline unknown requests.
        this.write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unified-router probe does not implement server requests' } }).catch(() => {})
        this.emitEvent({ method: 'server_request', params: { method: message.method, id: message.id } })
        return
      }
      this.emitEvent({ method: message.method, params: message.params ?? {} })
    }
  }

  failAll(error) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.signal?.removeEventListener('abort', entry.abort)
      entry.reject(error)
    }
    this.pending.clear()
    this.emitEvent({ method: 'runtime_closed', params: { error } })
  }

  write(message) {
    if (this.closed || !this.child?.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new LingxiRuntimeError('closed', '灵犀运行时通道已关闭。'))
    }
    return new Promise((resolve, reject) => {
      try {
        const accepted = this.child.stdin.write(JSON.stringify(message) + '\n', error => error ? reject(new LingxiRuntimeError('write_failed', '无法向灵犀运行时发送请求。')) : resolve())
        if (accepted === false) { /* backpressure is handled by the stream's callback */ }
      } catch { reject(new LingxiRuntimeError('write_failed', '无法向灵犀运行时发送请求。')) }
    })
  }

  notify(method, params) {
    return this.write(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params })
  }

  request(method, params, { timeoutMs = this.timeouts.request, signal } = {}) {
    if (this.closed) return Promise.reject(new LingxiRuntimeError('closed', '灵犀运行时通道已关闭。'))
    if (signal?.aborted) return Promise.reject(abortError())
    const id = `ur_${++this.nextId}`
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, timer: null, abort: null }
      entry.timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        signal?.removeEventListener('abort', entry.abort)
        reject(new LingxiRuntimeError('timeout', '灵犀运行时请求超时。', { status: 504 }))
      }, timeoutMs)
      entry.abort = () => {
        if (!this.pending.delete(id)) return
        clearTimeout(entry.timer)
        reject(abortError())
      }
      signal?.addEventListener('abort', entry.abort, { once: true })
      this.pending.set(id, entry)
      this.write({ jsonrpc: '2.0', id, method, params }).catch(error => {
        if (this.pending.delete(id)) { clearTimeout(entry.timer); signal?.removeEventListener('abort', entry.abort); reject(error) }
      })
    })
  }

  async login() {
    let result
    try {
      result = await this.request('account/login/start', { auth_mode: 'wps_sid', wps_sid: this.wpsSid }, { timeoutMs: this.timeouts.login })
    } catch (error) {
      if (error?.status === 401) throw new LingxiRuntimeError('auth', 'WPS 灵犀登录态无效或已过期，请重新导入 wps_sid。', { status: 401 })
      throw error
    }
    if (!result || result.logged_in !== true && result.ok !== true) {
      throw new LingxiRuntimeError('auth', 'WPS 灵犀登录未完成，请确认 wps_sid 有效后重试。', { status: 401 })
    }
    return result
  }

  async listModels({ signal } = {}) {
    const result = await this.request('model/list', {}, { timeoutMs: this.timeouts.request, signal })
    const models = Array.isArray(result) ? result : result?.models
    if (!Array.isArray(models)) throw new LingxiRuntimeError('catalog', '灵犀运行时未返回可用模型目录。', { status: 502 })
    return models
  }

  async openSession({ signal } = {}) {
    const result = await this.request('session/start', {
      session_type: this.sessionType,
      client_type: 'lingxi_claw',
      workspace_dir: this.workspaceDir,
      env: {
        device_id: this.deviceId,
        device_name: this.deviceName,
        work_space_dir: this.workspaceDir,
        skills: { dir: join(this.workspaceDir, 'skills'), list: [] },
        connectors: [],
      },
    }, { timeoutMs: this.timeouts.request, signal })
    if (typeof result?.session_id !== 'string' || !result.session_id) {
      throw new LingxiRuntimeError('session', '灵犀运行时未创建会话。', { status: 502 })
    }
    return result.session_id
  }

  async subscribe(sessionId, { runId, signal } = {}) {
    const result = await this.request('session/subscribe', { session_id: sessionId, ...(runId ? { run_id: runId } : {}) }, { timeoutMs: this.timeouts.request, signal })
    if (typeof result?.subscription_id !== 'string' || !result.subscription_id) {
      throw new LingxiRuntimeError('subscription', '灵犀运行时未建立事件订阅。', { status: 502 })
    }
    return result.subscription_id
  }

  async startRun({ sessionId, text, modelId, reasoningEffort, signal }) {
    const model = runtimeModelRef(modelId)
    const agentInput = {
      text,
      expect_model: modelId,
      skills: [],
      refs: [],
      permission_mode: 'default',
    }
    if (reasoningEffort && ['low', 'high', 'max'].includes(reasoningEffort)) agentInput.reasoning_effort = reasoningEffort
    const result = await this.request('run/start', { session_id: sessionId, model, agent_input: agentInput }, { timeoutMs: this.timeouts.run, signal })
    if (typeof result?.run_id !== 'string' || !result.run_id) {
      throw new LingxiRuntimeError('run', '灵犀运行时未返回运行标识。', { status: 502 })
    }
    return result
  }

  interrupt(sessionId, runId) {
    return this.request('run/interrupt', { session_id: sessionId, run_id: runId }, { timeoutMs: 10_000 }).catch(() => null)
  }

  unsubscribe(subscriptionId) {
    if (!subscriptionId) return Promise.resolve(null)
    return this.request('session/unsubscribe', { subscription_id: subscriptionId }, { timeoutMs: 5_000 }).catch(() => null)
  }

  deleteSession(sessionId) {
    return this.request('session/delete', { session_id: sessionId }, { timeoutMs: 10_000 }).catch(() => null)
  }

  dispose() {
    if (this.disposalPromise) return this.disposalPromise
    this.closed = true
    this.failAll(new LingxiRuntimeError('closed', '灵犀运行时已关闭。'))
    const child = this.child
    this.child = null
    this.disposalPromise = (async () => {
      if (child) {
        const exited = new Promise(resolve => {
          if (child.exitCode !== null && child.exitCode !== undefined) return resolve()
          if (typeof child.once === 'function') {
            child.once('exit', resolve)
            child.once('error', resolve)
          } else resolve()
        })
        try { child.stdin?.end() } catch {}
        try { child.kill() } catch {}
        await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 1500))])
      }
      await this.cleanupRoot()
    })()
    return this.disposalPromise
  }
}

export function runtimeModelRef(modelId) {
  const raw = String(modelId ?? '').trim()
  if (!raw) return { provider: 'lingxi', model_name: raw }
  const alias = {
    plan_pro: 'pro', lingxi_v2: 'pro', 'lingxi/pro': 'pro',
    plan_max: 'max', lingxi_v2_thinking: 'max', 'lingxi/max': 'max',
  }[raw]
  if (alias) return { provider: 'lingxi', model_name: alias }
  const slash = raw.indexOf('/')
  if (slash > 0) return { provider: raw.slice(0, slash), model_name: raw.slice(slash + 1) }
  return { provider: 'lingxi', model_name: raw }
}

function classifyRpcError(error) {
  const data = error?.data && typeof error.data === 'object' ? error.data : {}
  const result = String(data.result ?? data.error_kind ?? data.v7code ?? data.code ?? '')
  const msg = `${data.msg ?? data.hint ?? data.message ?? ''}`
  // Match the runtime's explicit result codes or Chinese message text. Do
  // not treat a generic word such as "invalid" in an arbitrary English
  // message as an argument error, and do not turn an upstream permission
  // refusal into an expired login.
  if (/DailyQuotaExhausted|credit_insufficient|RateLimited|TooManyRequests|40301/i.test(result) || /额度.{0,4}(用完|不足)|请求过于频繁|限流/.test(msg)) return 429
  if (/PermissionDenied|permission.?denied|403000001|forbidden/i.test(result) || /暂无使用权限|无使用权限|没有.{0,4}权限/.test(msg)) return 403
  if (/Unauthorized|UserUnauthorized|authentication.?failed|session.?expired|not.?logged.?in/i.test(result) || /登录.{0,8}(过期|失效|未登录)|请.{0,3}(登录|重新授权)/.test(msg)) return 401
  if (/InvalidArgument/i.test(result) || /参数.{0,6}(无效|错误)|不支持/.test(msg)) return 400
  return 502
}

export function createLingxiRuntime(options) {
  return new LingxiRuntime(options)
}

export const __testing = { classifyRpcError, runtimeEnvironment, MAX_LINE_BYTES, STDERR_TAIL_BYTES }
