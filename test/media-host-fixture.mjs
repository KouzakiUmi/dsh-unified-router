// 媒体离线端到端夹具：装配**真实 web-host**（lib/web-host.js 的 apply），再把它接到
// 可撤销 / 可重挂的宿主服务表上。宿主内部照常创建懒加载 API Key 管理器、媒体注册表、
// 共享执行器、意图 / 任务 / 绑定账本、文件路由与宿主语音控制器——这些都不替换；
// 被替换的只有宿主之外的边界：fetch（按 URL 路由的假上游）、凭据服务（内存）、
// 宿主服务替身（tools / attachments / sessions / textToSpeech / speechToText）。
//
// 纪律：
// - 不访问网络、不调用付费接口、不读取真实凭据；Key 一律是夹具字符串。
// - 服务替身按宿主包的真实契约书写（register 重复 id 抛错、disposer 为 async、
//   在途调用随注销中止），避免替身比宿主宽松而掩盖问题。
// - 宿主 effect 清理与依赖 fiber 的释放顺序照 apply 的写法执行；重挂 = 服务重新可解析。
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { registerHooks } from 'node:module'
import { apply } from '../lib/web-host.js'
import { mockAttachments, mockExec, mockSession, mockTools } from './media-fixtures.mjs'

export const MEDIA_TOOL_NAMES = ['audio_generate', 'audio_transcribe', 'video_generate', 'video_task_status']
export const TRUSTED_HOSTS_ENV = 'UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS'
/** 各渠道夹具 Key（不是真实凭据）。 */
export const KEYS = Object.freeze({
  agnes: 'sk-fixture-agn-0001', bailian: 'sk-fixture-bai-0001', stepfun: 'sk-fixture-step-0001', unisound: 'sk-fixture-uni-0001',
})

const RPC_PATH = '/api/unified-router'
const MEDIA_PATH = '/api/unified-router/media/file'
/** 宿主工具运行时包：离线环境里由桩应答，管理器仍走生产时的动态导入路径。 */
const TOOLS_RUNTIME = '@deepseek-ai/dsh-tools'
const TOOLS_RUNTIME_STUB = 'data:text/javascript,' + encodeURIComponent('export const defineTool = definition => definition\n')
/**
 * 把宿主工具运行时包解析为桩。web-host 只把 testDeps.loadToolsRuntime 交给媒体 / 图像工具的 fiber；
 * API Key 管理器注册渠道自带工具（如云知声六工具）时按生产路径动态导入该包，离线测试在此兜住。
 * 钩子只作用于本测试进程（node:test 每个文件一个子进程）。
 */
export const stubToolsRuntime = () => registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === TOOLS_RUNTIME) return { url: TOOLS_RUNTIME_STUB, format: 'module', shortCircuit: true }
    return nextResolve(specifier, context)
  },
})
const tick = () => new Promise(resolve => setImmediate(resolve))
// 进程级全局值（fetch / DSH_HOME / 环境变量）以首次装配前的状态为基线：同一测试里先后装配多个实例
//（模拟崩溃后重启）时，后一个实例的清理不会把前一个实例的替身当成「原值」留下。
let baseline = null
const capture = keys => {
  if (!baseline) baseline = { fetch: globalThis.fetch, home: process.env.DSH_HOME, env: new Map(keys.map(key => [key, process.env[key]])) }
  for (const key of keys) if (!baseline.env.has(key)) baseline.env.set(key, process.env[key])
  return baseline
}

/** 等到条件成立；超时抛错（夹具里的异步注册 / roster 刷新都必须有界）。 */
export async function until(predicate, { label = '条件', timeoutMs = 4000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() >= deadline) throw new Error(`等待超时：${label}`)
    await tick()
  }
}

export const settle = (rounds = 6) => { let chain = Promise.resolve(); for (let i = 0; i < rounds; i++) chain = chain.then(tick); return chain }

/**
 * 宿主语音服务替身（textToSpeech / speechToText）。契约对照宿主包 dsh-text-to-speech：
 * register 同步返回、重复 id 抛错且不替换原 provider、空 voices 抛错；返回的 disposer 是 async，
 * 撤销时先移出 roster、再中止在途调用并等待其收尾。
 */
export function speechService(kind, { joinInflight = true } = {}) {
  const providers = new Map()
  const inflight = new Set()
  const log = []
  const register = provider => {
    const id = provider?.info?.id
    if (typeof id !== 'string' || !id) throw new Error('provider info.id required')
    if (providers.has(id)) throw new Error(`speech ${kind} provider already registered: ${id}`)
    if (kind === 'tts' && (!Array.isArray(provider.info.voices) || provider.info.voices.length === 0)) {
      throw new Error(`speech synthesis provider lists no voice: ${id}`)
    }
    const registration = { provider, aborted: false }
    providers.set(id, registration)
    log.push({ type: 'register', id })
    return async () => {
      if (providers.get(id) !== registration) return
      providers.delete(id)
      registration.aborted = true
      // 与宿主一致：先中止在途调用的 lifetime，再等待它们收尾，注销才算完成。
      for (const call of inflight) registration.abort?.()
      log.push({ type: 'dispose', id })
      if (joinInflight) await Promise.allSettled([...inflight])
    }
  }
  /** 宿主发起一次合成的入口：登记在途调用，注销时随 lifetime 中止。 */
  const speak = (id, input) => {
    const registration = providers.get(id)
    if (!registration) throw new Error(`speech ${kind} provider not registered: ${id}`)
    const lifetime = new AbortController()
    const call = (async () => {
      const chunks = []
      if (kind === 'tts') {
        for await (const chunk of registration.provider.synthesize(input, lifetime.signal)) chunks.push(Buffer.from(chunk))
        return Buffer.concat(chunks)
      }
      return await registration.provider.transcribe(input, lifetime.signal)
    })().finally(() => inflight.delete(call))
    inflight.add(call)
    const abort = () => lifetime.abort(new Error(`speech ${kind} provider unloaded`))
    registration.abort = abort
    return { call, lifetime }
  }
  return { kind, providers, register, speak, log, inflight, ids: () => [...providers.keys()], active: () => inflight.size }
}

/** 会话服务替身：`sessions.get(id)` 只认在线会话。 */
export function sessionsService(sessions = new Map()) {
  return { sessions, get: id => sessions.get(id), binding: id => sessions.get(id) && { session: sessions.get(id) } }
}

/** 宿主工具注册表替身（契约：同步返回 disposer；重名抛错）。 */
export function toolsService() {
  return mockTools()
}

export function createCredentials(initial = {}) {
  const values = new Map(Object.entries(initial))
  return {
    values,
    async resolve(key) { return values.has(key) ? { value: values.get(key) } : undefined },
    async set(key, value) { values.set(key, value) },
    async unset(key) { values.delete(key) },
    async delete(key) { values.delete(key) },
  }
}

/**
 * 装配真实 web-host。
 * @param t node:test 的 TestContext（登记清理）
 * @param {object} [options]
 * @param {Function} [options.fetch] 假上游 `(url, init) => Promise<Response>`；缺省一律 404
 * @param {Record<string,string>} [options.env] 追加到 process.env 的变量（用完恢复）
 * @param {object} [options.config] 插件配置（缺省共用模式）
 * @param {object} [options.testDeps] apply 的第三参
 * @param {boolean} [options.boot] 是否立即 apply（缺省 true；false 时由调用方先登记服务）
 * @param {boolean} [options.autoCollect] 是否启用启动采集、后台定时器与写后重采集（生产配置为 true；
 *   缺省 false 以保持离线用例确定性——关闭时写操作不会产生 API Key 渠道的快照条目）
 * @param {object} [options.credentials] 沿用的凭据服务（模拟重启：真实宿主的凭据是持久的，跨实例保留）
 */
export async function mediaHost(t, { fetch, env = {}, config = { backend: 'shared' }, testDeps = {}, boot = true, autoCollect = false, dir: givenDir, credentials } = {}) {
  const dir = givenDir ?? await mkdtemp(join(tmpdir(), 'router-media-host-'))
  const owned = !givenDir
  const runtimeHooks = stubToolsRuntime()
  const previous = capture(Object.keys(env))
  process.env.DSH_HOME = dir
  for (const [key, value] of Object.entries(env)) process.env[key] = value
  /** 测试中途改环境变量（如运行时追加可信下载主机）；用完一律恢复原值。 */
  const setEnv = (key, value) => {
    if (!previous.env.has(key)) previous.env.set(key, process.env[key])
    if (value === undefined) delete process.env[key]; else process.env[key] = value
  }
  let keepDir = false

  const services = new Map()
  const fibers = []
  const cleanups = []
  const routes = new Map()
  const listeners = new Map()
  const warnings = []
  const upstream = { calls: [] }
  const fetchImpl = async (url, init = {}) => {
    upstream.calls.push({ url: String(url), init })
    if (fetch) {
      const response = await fetch(String(url), init)
      if (response) return response
    }
    return new Response(JSON.stringify({ error: 'fixture-not-found' }), { status: 404, headers: { 'content-type': 'application/json' } })
  }
  globalThis.fetch = fetchImpl

  const resolveService = name => (services.has(name) ? services.get(name) : host[name])
  const host = {
    logger: { warn: message => warnings.push(String(message)), info() {}, error: message => warnings.push(String(message)) },
    get: name => resolveService(name),
    inject(deps, fn) {
      const state = { deps, fn, disposer: null, active: false }
      const fiber = {
        get active() { return state.active },
        dispose: async () => {
          if (!state.active) return
          state.active = false
          const disposer = state.disposer
          state.disposer = null
          await disposer?.()
        },
      }
      fibers.push({ state, fiber })
      run(fibers.at(-1))
      return fiber
    },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose) },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(handler)
      return () => listeners.get(event)?.delete(handler)
    },
    // 模拟重启时沿用上一实例的凭据表：宿主凭据服务是持久的，Key 不会随进程消失。
    credentials: credentials ?? createCredentials(),
    llm: {},
    connection: {
      createPeer: () => ({ dispose() {} }),
      createSharedFetchHandler: () => ({}),
      fetch: {
        register(route) {
          if (routes.has(route.path)) throw new Error(`route already registered: ${route.path}`)
          routes.set(route.path, route)
          return () => { if (routes.get(route.path) === route) routes.delete(route.path) }
        },
      },
    },
  }
  const scope = new Proxy(host, { get: (target, key) => (services.has(key) ? services.get(key) : target[key]) })
  function run(entry) {
    const { state, fiber } = entry
    if (state.active || !state.deps.every(name => resolveService(name) !== undefined)) return
    state.active = true
    state.disposer = state.fn(scope) ?? null
    fiber.state = state
  }
  function refreshFibers() { for (const entry of fibers) if (!entry.state.active) run(entry) }

  /** 提供宿主服务（后到 / 重挂），并让等待它的依赖 fiber 生效。 */
  const provide = (name, service) => { services.set(name, service); refreshFibers() }
  /** 撤走宿主服务：先释放依赖它的 fiber（与宿主卸载依赖的顺序一致），再移出服务表。 */
  const revoke = async name => {
    for (const { state, fiber } of fibers) {
      if (state.active && state.deps.includes(name)) await fiber.dispose()
    }
    services.delete(name)
  }

  const tools = toolsService()
  const attachments = mockAttachments()
  const tts = speechService('tts')
  const asr = speechService('asr')

  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    for (const stop of cleanups.splice(0).reverse()) await stop?.()
    for (const { fiber } of fibers) await fiber.dispose()
  }
  /** 等同进程消失：不运行任何清理（在途调用与内存 token 随进程丢失，落盘状态保留）。 */
  const crash = () => { disposed = true; keepDir = true }

  const restore = async () => {
    runtimeHooks.deregister()
    globalThis.fetch = previous.fetch
    if (previous.home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous.home
    for (const [key, value] of previous.env) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
  }
  // 目录由创建它的实例在测试结束时统一删除：崩溃实例的落盘状态要留给重启后的实例使用。
  t.after(async () => { await dispose(); await restore(); if (owned) await rm(dir, { recursive: true, force: true, maxRetries: 5 }) })

  const harness = {
    dir, host, services, fibers, routes, tools, attachments, tts, asr, upstream, warnings, listeners,
    provide, revoke, dispose, crash, setEnv,
    emit: event => { for (const handler of listeners.get(event) ?? []) handler() },
    /** 经宿主注册的 /api/unified-router 路由发起 RPC，返回 result（ok / value / error）。 */
    async rpc(method, payload = {}) {
      const route = routes.get(RPC_PATH)
      if (!route) throw new Error('unified-router 路由未注册')
      const response = await route.fetch(new Request(`http://dsh.internal${RPC_PATH}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method: 'unified-router', payload: { method, payload } }),
      }))
      return (await response.json()).result
    },
    /** 同 rpc，但失败时抛出宿主的公开文案。 */
    async call(method, payload = {}) {
      const result = await harness.rpc(method, payload)
      if (result.ok !== true) throw new Error(result.error?.message ?? '操作失败')
      return result.value
    },
    /** 经宿主注册的媒体文件路由取回媒体（卡片里的 src / href 就是这个地址）。 */
    async media(url, init = {}) {
      const route = routes.get(MEDIA_PATH)
      if (!route) return new Response('media route not registered', { status: 404 })
      return route.fetch(new Request(new URL(url, 'http://dsh.internal').href, init))
    },
    tool: name => {
      const tool = tools.registered.get(name)
      if (!tool) throw new Error(`媒体工具未注册：${name}`)
      return tool
    },
    /** 经工具的 presentationMeta 渲染出卡片所需的 block（meta 即宿主持久化的展示元数据）。 */
    meta: (name, args, value) => harness.tool(name).output.presentationMeta(args, value),
    exec: (options = {}) => mockExec({ session: mockSession('session-1'), ...options }),
    async files(...parts) {
      const root = join(dir, ...parts)
      return existsSync(root) ? (await Promise.all((await readdir(root)).map(async name => (await stat(join(root, name))).isDirectory() ? `${name}/` : name))).sort() : []
    },
    async text(...parts) { return readFile(join(dir, ...parts), 'utf8') },
    async setKey(provider, apiKey = KEYS[provider]) { return harness.call('apikey.setKey', { provider, apiKey }) },
    posts: () => upstream.calls.filter(call => (call.init.method ?? 'GET').toUpperCase() === 'POST').map(call => call.url),
    /** 开启付费媒体的全局硬闸与渠道显式许可（双闸缺一不可）。 */
    async openGate(provider, modality) {
      await harness.call('automation.setConfig', { [modality === 'audio' ? 'audioTools' : 'videoGeneration']: true })
      await harness.call('automation.setConfig', { provider, [modality === 'audio' ? 'audioTools' : 'videoGeneration']: true })
    },
  }

  /** 装配真实 web-host（boot:false 的夹具由调用方在安排好宿主服务后自行调用）。 */
  // boot:false 的夹具由调用方先安排宿主服务：tools / attachments 是否在场由调用方决定
  //（缺 attachments 时宿主不注册媒体工具，等待集合须相应给出）。
  harness.start = async (extra = {}, { expect = MEDIA_TOOL_NAMES } = {}) => {
    apply(host, config, { snapshotFile: join(dir, 'settings.json'), autoCollect, providerSwitchMigration: false, managedProviderIds: [],
      loadToolsRuntime: async () => ({ defineTool: definition => definition }), ...testDeps, ...extra })
    await until(() => expect.every(name => tools.registered.has(name)), { label: '媒体工具注册' })
  }
  if (boot) {
    provide('tools', tools)
    provide('attachments', attachments)
    await harness.start()
  }
  return harness
}

/** 读取某渠道在状态目录里的 credentialScope 目录名（= keyScope）。 */
export async function scopeOf(harness, provider) {
  const scopes = await harness.files('media-tasks', provider)
  if (scopes.length !== 1) throw new Error(`expected exactly one ${provider} scope, got ${scopes.join(',')}`)
  return scopes[0].replace(/\/$/, '')
}

// ---- 客户端 bundle（lib/client.js）：与 web-client.test.mjs 相同的离线 React 桩 ----

export function reactHarness() {
  const hooks = []; let cursor = 0; const scheduled = []
  return {
    hooks, begin() { cursor = 0 }, flush() { for (const run of scheduled.splice(0)) run() },
    dispose() { for (const hook of hooks) hook?.cleanup?.() },
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
      const index = cursor++
      if (!hooks[index]) hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
      return [hooks[index].value, value => { hooks[index].value = typeof value === 'function' ? value(hooks[index].value) : value }]
    },
    useRef(initial) { const index = cursor++; if (!hooks[index]) hooks[index] = { current: initial }; return hooks[index] },
    useEffect(run, deps) {
      const index = cursor++, old = hooks[index]
      if (!old || deps.some((value, i) => value !== old.deps[i])) scheduled.push(() => { old?.cleanup?.(); hooks[index] = { deps, cleanup: run() } })
    },
  }
}

/** 加载真实客户端 bundle，并返回 `tool.call.toolview` 槽里按工具名登记的卡片组件。 */
export function loadClientToolViews(react = reactHarness()) {
  let module
  const registrations = new Map()
  const context = { URL, AbortController, AbortSignal, crypto: globalThis.crypto, setTimeout, clearTimeout, setImmediate, navigator: {}, window: { __ModuleLoader__: {
    load(spec) { module = spec.factory(name => { if (name === 'react') return react; throw new Error(`unexpected module ${name}`) }) },
  } } }
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), context, { filename: 'client.js' })
  module.apply({ slots: {
    inject(slot, run) { if (slot === 'tool.call.toolview') for (const dispose of run()) assertDispose(dispose) },
    register(spec, component) { registrations.set(spec.key, { spec, component }); return () => registrations.delete(spec.key) },
  } })
  const view = key => {
    const entry = registrations.get(key)
    if (!entry) throw new Error(`客户端未登记媒体卡片：${key}`)
    return entry
  }
  return { react, registrations, view }
}
const assertDispose = dispose => { if (typeof dispose !== 'function') throw new Error('toolview 注册必须返回注销函数') }

export function treeNodes(tree) { return !tree || typeof tree !== 'object' ? [] : [tree, ...(tree.children || []).flatMap(treeNodes)] }
export const nodeText = tree => treeNodes(tree).flatMap(node => (node.children || []).filter(child => typeof child === 'string')).join('')
/** 把宿主 `output.render` 的内容块放进会话消息——这是文件路由核实「附件对会话可见」的真实形状。 */
export const messageWith = (role, content) => ({ role, content })
export const jsonResponse = value => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
