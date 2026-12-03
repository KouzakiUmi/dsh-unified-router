// Private, single-use child process only. The installed mcode owns authentication, request
// construction and stream decoding. Never use an agent session, execute a tool or switch routes.
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { miniMaxModelWindow } from './minimax-code-models.js'

const VERSION = '0.8.2'
// https://unpkg.com/@minimax-ai/code@0.8.2/?meta : all 651 published files. Sort the UTF-8
// `relative/path sha256-BASE64` lines in ordinal order, join with LF (no trailing LF), then SHA-256.
// Native dependencies in npm's node_modules are installed separately by npm, not in this archive.
const PACKAGE_HASH = 'Fswz3c7SXEDGEi0mofePAplweQxaIiO3eUW4S9wrsRs='
const FILE_COUNT = 651, ARCHIVE_BYTES = 258_634_264, TIMEOUT = 15 * 60_000
const MAX_TOOL_BYTES = 1024 * 1024
const plain = v => v !== null && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))
const positive = v => Number.isSafeInteger(v) && v > 0
const validName = v => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\s\p{C}]/u.test(v)
const validId = v => typeof v === 'string' && v.length > 0 && v.length <= 2048 && !/[\s\p{C}]/u.test(v)
const ownKeys = (v, allowed) => plain(v) && Object.keys(v).every(k => allowed.includes(k))
class RuntimeError extends Error {
  constructor(message, kind) { super(`MiniMax Code ${message}`); this.code = `MINIMAX_RUNTIME_${kind}` }
}
const reject = (message, kind = 'FAILED') => { throw new RuntimeError(message, kind) }
const installationError = () => reject('官方安装文件完整性校验失败', 'SETUP')
const active = signal => { if (signal.aborted) reject('推理已取消或超时') }
const identityError = () => reject('未能确认所选上游模型或上下文', 'MODEL')
const invalidStream = () => reject('模型响应不完整或格式不受支持')

async function collectPackageFiles(root, prefix, entries) {
  for (const item of await readdir(join(root, prefix), { withFileTypes: true })) {
    if (!prefix && item.name === 'node_modules') continue
    const rel = prefix ? `${prefix}/${item.name}` : item.name
    if (item.isFile()) entries.push(rel)
    else if (item.isDirectory() && rel.split('/').length < 20) await collectPackageFiles(root, rel, entries)
    else installationError()
    if (entries.length > FILE_COUNT) installationError()
  }
}

async function packageLine(root, rel, signal) {
  const path = join(root, rel), st = await lstat(path)
  if (!st.isFile() || st.size > ARCHIVE_BYTES) installationError()
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
  return `${rel} sha256-${hash.digest('base64')}`
}

async function fixedPackage(cliEntry, signal) {
  if (!isAbsolute(cliEntry) || basename(cliEntry) !== 'cli.js') installationError()
  const entry = await realpath(cliEntry), root = dirname(entry)
  if (basename(entry) !== 'cli.js' || basename(root) !== 'code' || basename(dirname(root)) !== '@minimax-ai') installationError()
  const files = [], lines = []
  await collectPackageFiles(root, '', files)
  if (files.length !== FILE_COUNT) installationError()
  files.sort()
  for (let i = 0; i < files.length; i += 8) {
    active(signal)
    lines.push(...await Promise.all(files.slice(i, i + 8).map(rel => packageLine(root, rel, signal))))
  }
  if (createHash('sha256').update(lines.join('\n')).digest('base64') !== PACKAGE_HASH) installationError()
  return root
}

function validateRequest(r) {
  try { miniMaxModelWindow(r.modelId, r.contextWindow) } catch { identityError() }
  if ((r.maxTokens !== undefined && !positive(r.maxTokens)) || typeof r.authorize !== 'function' || typeof r.onEvent !== 'function') reject('请求参数无效')
  const c = r.context
  if (!ownKeys(c, ['systemPrompt', 'messages', 'tools']) || (c.systemPrompt !== undefined && typeof c.systemPrompt !== 'string') ||
      !Array.isArray(c.messages) || !c.messages.length || !c.messages.every(validMessage)) reject('不支持此消息格式')
  if (c.tools !== undefined && (!Array.isArray(c.tools) || !c.tools.every(t => ownKeys(t, ['name', 'description', 'parameters']) &&
      validName(t.name) && typeof t.description === 'string' && plain(t.parameters)) || new Set(c.tools.map(t => t.name)).size !== c.tools.length)) reject('工具声明无效')
}

function validMessage(m) {
  if (!plain(m) || !['user', 'assistant', 'toolResult'].includes(m.role)) return false
  if (m.role === 'user' && typeof m.content === 'string') return true
  if (m.role === 'toolResult' && (!validId(m.toolCallId) || !validName(m.toolName))) return false
  return Array.isArray(m.content) && m.content.every(p => plain(p) && (
    (p.type === 'text' && typeof p.text === 'string') || (m.role === 'assistant' && (
      (p.type === 'thinking' && typeof p.thinking === 'string') ||
      (p.type === 'toolCall' && validId(p.id) && validName(p.name) && plain(p.arguments))))))
}

function managedModel(m, id, window) {
  if (m?.id !== id || m.provider !== 'minimax' || m.api !== 'anthropic-messages' || m.contextWindow !== window || !positive(m.maxTokens)) return false
  // A configuration can explicitly say managed-login even for a custom URL. Only validate the
  // official resolver's destination; do not construct it, send HTTP to it or supply credentials.
  const url = URL.parse(m.baseUrl)
  return url && ['https://agent.minimaxi.com', 'https://agent.minimax.cn'].includes(url.origin) && !url.username && !url.password &&
    !url.search && !url.hash && ['/mavis/api/v1/llm', '/mavis/api/v1/llm/v1'].includes(url.pathname)
}

async function resolveTurn(runtime, r) {
  const { adapter, host } = runtime
  if (await adapter.getMiniMaxModelSource() !== 'token_plan') reject('当前模型来源不是账号登录', 'AUTH')
  const account = await adapter.getAccountStatus(undefined, { includeMembership: false, requireManagedAuth: true })
  if (account?.managedTokenPresent !== true || account.modelSource !== 'token-plan' || account.authMode !== 'managed-login') reject('专用账号未登录或已失效', 'AUTH')
  const list = await adapter.listModels()
  const rows = list.filter(m => m.providerId === 'minimax' && m.modelId === r.modelId)
  if (rows.length !== 1 || rows[0].enabled !== true || rows[0].providerKind !== 'minimax-managed' ||
      !Array.isArray(rows[0].contextWindowOptions) || !rows[0].contextWindowOptions.includes(r.contextWindow) || !positive(rows[0].maxOutputTokens)) identityError()
  const resolved = await host.apiHost.modelResolver.resolveModel({ sessionId: randomUUID(), turnId: randomUUID(),
    agentConfig: { system_prompt: '', model: { provider: 'minimax', model_id: r.modelId, context_window: r.contextWindow }, tools: [], skills: [] } })
  if (resolved?.route !== 'managed_token_plan' || resolved.managedProvider !== true || !managedModel(resolved.model, r.modelId, r.contextWindow) ||
      typeof resolved.streamFn !== 'function' || typeof resolved.fetch !== 'function') identityError()
  if (r.maxTokens !== undefined && r.maxTokens > Math.min(rows[0].maxOutputTokens, resolved.model.maxTokens)) reject('请求的输出上限不受支持', 'MODEL')
  return resolved
}

function usageOf(u) {
  if (!u) return undefined
  const keys = ['input', 'output', 'cacheRead', 'cacheWrite']
  return keys.every(k => Number.isSafeInteger(u[k]) && u[k] >= 0) ? Object.fromEntries(keys.map(k => [k, u[k]])) : undefined
}

function finishedTools(e, context, fragments) {
  if (e.message?.role !== 'assistant' || e.message.stopReason !== e.reason || !Array.isArray(e.message.content) ||
      !['stop', 'length', 'toolUse'].includes(e.reason)) invalidStream()
  const ids = new Set(), names = new Set(context.tools?.map(t => t.name)), calls = []
  for (const [index, p] of e.message.content.entries()) {
    if (p.type !== 'toolCall') continue
    if (!validName(p.id) || ids.has(p.id) || !names.has(p.name) || !plain(p.arguments)) invalidStream()
    ids.add(p.id)
    const text = JSON.stringify(p.arguments)
    if (Buffer.byteLength(text) > MAX_TOOL_BYTES) invalidStream()
    const args = JSON.parse(text), raw = fragments.get(index)
    // pi-ai is tolerant when parsing a partial JSON object. Never hand a repaired/truncated
    // call to DSH as if it were granted: independently require a complete declared argument object.
    if (raw && !isDeepStrictEqual(JSON.parse(raw), args)) invalidStream()
    calls.push({ type: 'tool', id: p.id, name: p.name, arguments: args })
  }
  if (e.reason === 'toolUse' && !calls.length) invalidStream()
  const usage = usageOf(e.message.usage)
  return [...calls, { type: 'done', reason: calls.length ? 'toolUse' : e.reason, ...(usage ? { usage } : {}) }]
}

async function emitStream(stream, r, proof) {
  let terminal, toolBytes = 0
  const fragments = new Map()
  for await (const e of stream) {
    if (proof.mismatch) identityError()
    active(r.signal)
    if (e?.type === 'error' && proof.status === 401) reject('专用账号未登录或已失效', 'AUTH')
    if (e?.type === 'error' && proof.status === 429) reject('请求达到服务限额', 'LIMIT')
    if (terminal || !e || e.type === 'error') invalidStream()
    if (['start', 'text_start', 'text_end', 'thinking_start', 'thinking_end', 'toolcall_start', 'toolcall_end'].includes(e.type)) continue
    // In 0.8.2 pi-ai's Anthropic AssistantMessage.model is the *requested* name. The SDK's
    // read-only provider-event observation is needed to detect an upstream substitution.
    if (!proof.outgoing || !proof.incoming) identityError()
    if (e.type === 'text_delta' || e.type === 'thinking_delta') {
      if (typeof e.delta !== 'string') invalidStream()
      if (e.delta) await r.onEvent({ type: e.type === 'text_delta' ? 'text' : 'thinking', delta: e.delta })
    } else if (e.type === 'toolcall_delta') {
      if (typeof e.delta !== 'string' || !Number.isSafeInteger(e.contentIndex) || e.contentIndex < 0 ||
          (toolBytes += Buffer.byteLength(e.delta)) > MAX_TOOL_BYTES) invalidStream()
      fragments.set(e.contentIndex, (fragments.get(e.contentIndex) ?? '') + e.delta)
    } else if (e.type === 'done') {
      if (e.message?.model !== r.modelId || (e.message.responseModel !== undefined && e.message.responseModel !== r.modelId)) identityError()
      terminal = finishedTools(e, r.context, fragments)
    } else invalidStream()
  }
  if (!terminal) invalidStream()
  for (const frame of terminal) { active(r.signal); await r.onEvent(frame) }
}

// Separated from disk setup for offline tests. Neither a Runtime nor SDK options can be supplied
// via the worker protocol. Resolved options are handed back to the official SDK on the same object.
export async function streamMiniMaxTurn(runtime, r) {
  const controller = new AbortController(), signal = AbortSignal.any([controller.signal, r.signal])
  try {
    validateRequest(r); active(signal)
    const resolved = await resolveTurn(runtime, r), proof = { outgoing: false, incoming: false }
    active(signal)
    if (await r.authorize() !== true) reject('未获得本次推理授权')
    active(signal)
    Object.assign(resolved, { signal, timeoutMs: TIMEOUT, maxRetries: 0, ...(r.maxTokens !== undefined ? { maxTokens: r.maxTokens } : {}),
      onPayload(payload) { if (payload?.model !== r.modelId) { proof.mismatch = true; identityError() } proof.outgoing = true },
      onProviderError(err) { if (err?.status === 401 || err?.status === 429) proof.status = err.status },
      onProviderStreamEvent(event) {
        if (event?.type !== 'message_start') return
        if (proof.incoming || event.message?.model !== r.modelId) { proof.mismatch = true; controller.abort(); return }
        proof.incoming = true
      },
    })
    await emitStream(await resolved.streamFn(resolved.model, r.context, resolved), { ...r, signal }, proof)
  } catch (err) {
    active(r.signal)
    if (err instanceof RuntimeError) throw err
    reject('模型调用失败，请检查账号、模型及上下文设置')
  } finally { controller.abort() }
}

async function privateRuntime(root, dirs) {
  const load = name => import(pathToFileURL(join(root, 'chunks', name)).href)
  const { x: initializeEnvironment, i: oauthEndpoints } = await load('chunk-KFDJUZHD.js')
  const env = initializeEnvironment({ dataDir: dirs.scratchData, runtimeRegion: 'cn' })
  if (env.region !== 'cn' || env.buildEnv !== 'prod') reject('必须使用国内正式版运行时', 'SETUP')
  const [{ a: createOAuthCore }, lifecycle] = await Promise.all([load('chunk-5VEQDRBW.js'), load('lifecycle-B3MEUO4D.js')])
  const sharedAuthCore = createOAuthCore({ dataDir: dirs.accountData, region: 'cn', buildEnv: 'prod', oauthEndpoints: oauthEndpoints({}, env) })
  // Only this official auth core can access the profile. The actual Runtime sees an empty workspace
  // and a disposable data directory with the hash-verified distribution's minimal configuration.
  const configPath = join(dirs.scratchData, 'config.yaml')
  await copyFile(join(root, 'configs', 'data-minimal.yaml'), configPath)
  const runtime = await lifecycle.createTuiRuntime({ dataDir: dirs.scratchData, workspaceDir: dirs.scratchWorkspace, configPath,
    version: VERSION, surface: 'headless', runtimeOwnerKind: 'cli', startupExecutionPolicy: 'quarantined', diagnosticUploadsEnabled: false,
    ptcLaunchOverride: false }, { sharedAuthCore })
  return { runtime, close: () => lifecycle.shutdownTuiRuntime(runtime, { reportFailure: () => {} }) }
}

/** Child-only entry; never call in the DSH Host. The parent supplies a private HOME/TMP, a
 * prevalidated owned account path, cancellation and the final authority to make this request. */
export async function runMiniMaxModel(input) {
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(TIMEOUT)].filter(Boolean))
  const r = { ...input, signal }
  let session
  try {
    validateRequest(r); active(signal)
    if (!isAbsolute(r.dataDir) || !isAbsolute(r.workspaceDir) || !isAbsolute(process.env.TMPDIR ?? '') || process.env.MAVIS_REGION !== 'cn' ||
        process.env.MINIMAX_DATA_DIR !== r.dataDir || process.env.MAVIS_DATA_DIR !== r.dataDir) reject('专用运行环境无效', 'SETUP')
    const root = await fixedPackage(r.cliEntry, signal), accountData = await realpath(r.dataDir)
    // The parent exclusively owns this per-call cwd. Windows may hold the sqlite mmap until
    // process exit even after an official successful shutdown: ONLY the parent removes scratch,
    // after actual child close, on success, cancellation, death and failed preflight alike.
    const cwd = await realpath(r.workspaceDir)
    if (cwd !== await realpath(process.cwd()) || cwd !== await realpath(process.env.TMPDIR) || cwd === accountData) reject('专用工作目录不可用', 'SETUP')
    // The official SQLite backup adds a long timestamp/UUID filename. The parent's private
    // mkdtemp is already unique: do not nest another random prefix or the account's profile path.
    const scratchData = join(cwd, 'd'), scratchWorkspace = join(cwd, 'w')
    await Promise.all([mkdir(scratchData, { mode: 0o700 }), mkdir(scratchWorkspace, { mode: 0o700 })])
    process.chdir(scratchWorkspace)
    // Module initialization may consult these before the CLI's official environment bootstrap runs.
    // This process is disposable: never let the global config getter see the account data directory.
    process.env.MINIMAX_DATA_DIR = process.env.MAVIS_DATA_DIR = scratchData
    active(signal)
    session = await privateRuntime(root, { accountData, scratchData, scratchWorkspace })
    await streamMiniMaxTurn(session.runtime, r)
  } catch (err) {
    active(signal)
    if (err instanceof RuntimeError) throw err
    reject('官方运行时不可用，请检查固定版本及其原生依赖', 'SETUP')
  } finally {
    if (session && await session.close().catch(() => true)) reject('官方运行时未能正常关闭', 'SETUP')
  }
}
