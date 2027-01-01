// 2027-01 第二轮审查改进回归测试：
// 覆盖模块拆分出口、百炼 CLI Token 缓存上限、PNG 截断保护与发前复核、
// 控制台会话变更冲突透传、转接共享互斥锁、决策工具取消与数组选项校验、
// 千帆抓取 failed_results 空 URL 防护、WorkBuddy 搜索 WEB_DISABLED 透传与模型写回滚、
// 浏览器 CDP host 透传与 captureRedirect 安全关闭、客户端 UX 细节。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

import { publicResult as hostPublicResult } from '../lib/web-host.js'
import { publicResult as projectedPublicResult } from '../lib/public-projection.js'
import { APIKEY_PROVIDER_IDS, apikeyProvider } from '../lib/apikey-providers.js'
import { loadApikeyProvider } from '../lib/apikey-providers/load.js'
import { fetchBailianConsoleGateway } from '../lib/apikey-providers/bailian-acs3.js'
import { registerUnifiedImageTool } from '../lib/image-tools.js'
import { createApiKeyManager } from '../lib/apikey-channel.js'
import { createRelayManager } from '../lib/relay-manager.js'
import { startConsoleRelayLogin } from '../lib/console-relay-login.js'
import { executeDecision } from '../lib/decision-tool.js'
import { parseQianfanFetch } from '../lib/web-providers/qianfan.js'
import { createWorkBuddyManager, WORKBUDDY_ACCOUNTS_REF, WORKBUDDY_ACCOUNT_REF_PREFIX } from '../lib/workbuddy.js'
import { captureRedirect, launchIsolatedBrowserCookieLogin, BROWSER_CDP_ENV } from '../lib/browser-login.js'

const tick = () => new Promise(resolve => setImmediate(resolve))

function makeToolHarness() {
  const registered = new Map()
  return {
    registered,
    tools: {
      register(tool) {
        registered.set(tool.name, tool)
        return () => registered.delete(tool.name)
      },
    },
    defineTool: spec => spec,
  }
}

function makePngBytes({ includeIend = true, truncateChunk = false } = {}) {
  const header = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)])
  }
  const ihdr = chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]))
  const text = chunk('tEXt', Buffer.from('comment\0hello', 'latin1'))
  const idat = chunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]))
  const parts = [header, ihdr, text, idat]
  if (truncateChunk) {
    const badLen = Buffer.alloc(4)
    badLen.writeUInt32BE(100, 0)
    parts.push(Buffer.concat([badLen, Buffer.from('tEXt', 'latin1'), Buffer.from('short')]))
  }
  if (includeIend) parts.push(chunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(parts)
}

function makeCredentials(initial = {}) {
  const store = new Map(Object.entries(initial))
  return {
    store,
    service: {
      async resolve(ref) {
        return store.has(ref) ? { value: store.get(ref) } : null
      },
      async set(ref, value) {
        store.set(ref, value)
      },
      async delete(ref) {
        store.delete(ref)
      },
    },
  }
}

test('1. publicResult 唯一出口与 web-host 再导出引用同一函数', () => {
  assert.equal(hostPublicResult, projectedPublicResult)
})

test('2. loadApikeyProvider 覆盖全部 APIKEY_PROVIDER_IDS，且 bailianCliTokenCache 有上限并淘汰最早项', async () => {
  for (const id of APIKEY_PROVIDER_IDS) {
    const loaded = await loadApikeyProvider(id)
    assert.equal(loaded, apikeyProvider(id), `${id} 按需加载须与汇总表一致`)
  }
  assert.equal(await loadApikeyProvider('nonexistent-provider'), undefined)

  const mintCalls = []
  const fetchJson = async req => {
    if (req.url.includes('generateAccessToken')) {
      mintCalls.push(req.headers.authorization || req.headers['x-acs-signature-nonce'] || mintCalls.length)
      return { cliAccessToken: `tok-${mintCalls.length}` }
    }
    return { code: '200', data: {} }
  }
  // 依次调用 70 个不同 AK（缓存上限 64）；随后再查第 1 个 AK 必须触发重新 mint。
  for (let i = 1; i <= 70; i++) {
    await fetchBailianConsoleGateway(`LTAI${String(i).padStart(16, '0')}:secret${i}`, fetchJson)
  }
  assert.equal(mintCalls.length, 70)
  await fetchBailianConsoleGateway(`LTAI${String(1).padStart(16, '0')}:secret1`, fetchJson)
  assert.equal(mintCalls.length, 71, '最早缓存项应已被 64 上限淘汰并重新签发')
  // 第 70 个仍在缓存内，不应重复签发。
  await fetchBailianConsoleGateway(`LTAI${String(70).padStart(16, '0')}:secret70`, fetchJson)
  assert.equal(mintCalls.length, 71, '最新项仍应命中缓存')
})

test('3. image-tools：截断/缺 IEND 的 PNG 原样透传；读参考图途中关闸不再出站', async () => {
  const { registerImageProvider } = await import('../lib/image-registry.js')
  const savedPayloads = []
  let executed = 0
  let enabled = true
  const truncatedPng = makePngBytes({ includeIend: false, truncateChunk: true })
  const releaseProvider = registerImageProvider({
    id: 'round2-img-test',
    title: 'Round2Img',
    image: {
      models: ['m1'],
      sizes: ['1K'],
      ratios: ['1:1'],
      async execute() {
        executed++
        return { bytes: truncatedPng }
      },
    },
    isEnabled: () => true,
    resolveContext: async () => ({ id: 'acc-1' }),
  })
  const harness = makeToolHarness()
  const refId = 'sha256:' + 'a'.repeat(64)
  const validPng = makePngBytes({ includeIend: true })
  const unregister = registerUnifiedImageTool({
    ...harness,
    isEnabled: () => enabled,
    attachments: {
      async readImage() {
        // 模拟读参考图期间用户关闭图像总开关。
        enabled = false
        return { data: validPng }
      },
      async saveImage({ data, mediaType, name }) {
        savedPayloads.push({ data, mediaType, name })
        return { attachmentId: 'sha256:' + 'b'.repeat(64), mediaType, bytes: data.length, width: 1, height: 1, name }
      },
    },
  })
  try {
    const tool = harness.registered.get('image_generate')
    const out = await tool.execute(
      { prompt: 'cat', model: 'round2-img-test/m1' },
      { signal: new AbortController().signal, agent: { session: { deriveMessages: () => [] } } },
    )
    assert.equal(out.provider, 'round2-img-test')
    assert.equal(savedPayloads.length, 1)
    assert.deepEqual(savedPayloads[0].data, truncatedPng, '缺 IEND 或块截断的 PNG 不得被剥成损坏字节')

    executed = 0
    await assert.rejects(
      tool.execute(
        { prompt: 'edit', model: 'round2-img-test/m1', references: [refId] },
        {
          signal: new AbortController().signal,
          agent: {
            session: {
              deriveMessages: () => [{
                role: 'user',
                content: [{ type: 'image', attachment: { attachmentId: refId, bytes: validPng.length, mediaType: 'image/png', width: 1, height: 1 } }],
              }],
            },
          },
        },
      ),
      /未启用/,
    )
    assert.equal(executed, 0, '读参考图期间关闸必须阻断后续生成请求')
  } finally {
    unregister()
    releaseProvider()
  }
})

test('4. apikey-channel：snapshot 续期写回途中 clearConsoleSession 会抛会话变化错误而非返回 hasConsoleSession:true', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ur-round2-apikey-'))
  try {
    const creds = makeCredentials({
      UNIFIED_ROUTER_R2_KEY: 'sk-round2',
      UNIFIED_ROUTER_R2_CONSOLE: 'old-session',
    })
    let releaseRefresh
    const refreshStarted = new Promise(resolve => { releaseRefresh = resolve })
    let finishRefresh
    const refreshGate = new Promise(resolve => { finishRefresh = resolve })
    const spec = {
      id: 'round2-console',
      title: 'Round2Console',
      endpoint: 'https://example.invalid',
      chatPath: '/v1/chat/completions',
      baseUrl: 'https://example.invalid/v1',
      credentialRef: 'UNIFIED_ROUTER_R2_KEY',
      consoleCredentialRef: 'UNIFIED_ROUTER_R2_CONSOLE',
      fallback: [{ id: 'm1', name: 'M1', context: 8192, output: 1024, efforts: [], reasoning: false, attachment: false }],
      catalog: {
        request: () => ({ url: 'https://example.invalid/v1/models', headers: {} }),
        parse: () => [{ id: 'm1', name: 'M1', context: 8192, output: 1024, efforts: [], reasoning: false, attachment: false }],
      },
      consoleSessionNeedsRefresh: value => value === 'old-session',
      async refreshConsoleSession() {
        releaseRefresh()
        await refreshGate
        return 'new-session'
      },
      consoleQuota: {
        baseUrl: 'https://example.invalid',
        headers: () => ({}),
        paths: ['/quota'],
        pick: json => json,
        read: () => ({ windows: [], gifts: [], balance: null }),
      },
    }
    const manager = createApiKeyManager(
      { get: name => name === 'credentials' ? creds.service : undefined, logger: { warn() {} } },
      spec,
      {
        stateFile: join(dir, 'state.json'),
        catalogFile: join(dir, 'catalog.json'),
        modelSettingsFile: join(dir, 'models.json'),
        async fetch() { return Response.json({ data: [{ id: 'm1' }] }) },
      },
    )
    const snapPromise = manager.collectSnapshot(new AbortController().signal)
    await refreshStarted
    await manager.call('apikey.clearConsoleSession', { provider: spec.id })
    finishRefresh()
    await assert.rejects(snapPromise, /控制台会话已变化/)
    assert.equal(creds.store.has('UNIFIED_ROUTER_R2_CONSOLE'), false)
    manager.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('5. console-relay-login：接入宿主 RelayManager 共享单会话锁并随 dispose 清理', async () => {
  const relays = createRelayManager()
  const origFetch = globalThis.fetch
  const origEnv = process.env[BROWSER_CDP_ENV]
  // 这里用不可达的本地假实现通过 relays.reserve 测试，直接测 relay 抢占与 dispose 语义：
  // startConsoleRelayLogin 传入 relays 且不传 relayFactory 时必须占用 relays 锁。
  const lease = relays.reserve({ provider: 'direct' })
  await assert.rejects(
    startConsoleRelayLogin({
      url: 'https://example.invalid/login',
      cookieUrls: ['https://example.invalid'],
      matchCookies: async () => null,
      relays,
    }),
    /已有转接正在进行/,
  )
  lease.close()
  // 释放后再通过 dispose 验证会中止等待中的启动。
  const ac = new AbortController()
  const startPromise = startConsoleRelayLogin({
    url: 'https://example.invalid/login',
    cookieUrls: ['https://example.invalid'],
    matchCookies: async () => null,
    relays,
    signal: ac.signal,
  })
  relays.dispose()
  await assert.rejects(startPromise)
  globalThis.fetch = origFetch
  if (origEnv === undefined) delete process.env[BROWSER_CDP_ENV]
  else process.env[BROWSER_CDP_ENV] = origEnv
})

test('6. decision-tool：预中止信号在调用 isEnabled/resolveCredential 前即拒绝；字符串数组 criteria 校验选项成员', async () => {
  let checks = 0
  const aborted = new AbortController()
  aborted.abort(new Error('cancelled'))
  await assert.rejects(
    executeDecision(
      { provider: 'agnes', state: 'ok', questions: { pick: { type: 'choice', criteria: ['A', 'B'] } } },
      {
        signal: aborted.signal,
        isEnabled: () => { checks++; return true },
        resolveCredential: async () => { checks++; return { apiKey: 'k' } },
      },
    ),
    /已取消|abort/i,
  )
  assert.equal(checks, 0)

  const okRes = await executeDecision(
    { provider: 'agnes', state: 'ok', questions: { pick: { type: 'choice', criteria: ['A', 'B'] } } },
    {
      isEnabled: () => true,
      resolveCredential: async () => ({ apiKey: 'k' }),
      fetchImpl: async () => Response.json({ answers: { pick: { type: 'choice', choice: 'A' } } }),
    },
  )
  assert.equal(okRes.answers.pick.choice, 'A')

  await assert.rejects(
    executeDecision(
      { provider: 'agnes', state: 'ok', questions: { pick: { type: 'choice', criteria: ['A', 'B'] } } },
      {
        isEnabled: () => true,
        resolveCredential: async () => ({ apiKey: 'k' }),
        fetchImpl: async () => Response.json({ answers: { pick: { type: 'choice', choice: 'C' } } }),
      },
    ),
    /答案不在选项内/,
  )
})

test('7. qianfan parseQianfanFetch：failed_results 含无 url 空对象且结果缺 url 时不误判失败', () => {
  const fetched = parseQianfanFetch({
    results: [{ content: '正文内容' }],
    failed_results: [{}],
  }, 'https://example.com/page')
  assert.equal(fetched.url, 'https://example.com/page')
  assert.equal(fetched.statusCode, 200)
  assert.equal(fetched.body.content, '正文内容')
})

test('8. workbuddy：searchWeb 在 transportFor 期间关闸直接抛 WEB_DISABLED；setModelEnabled 发布失败时回滚设置', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ur-round2-wb-'))
  try {
    const authData = JSON.stringify({
      type: 'oauth', access: 'acc-tok', refresh: 'ref-tok', expires: Date.now() + 3600_000, uid: 'u1',
    })
    const wbId = 'workbuddy-00000001'
    const wbRef = `${WORKBUDDY_ACCOUNT_REF_PREFIX}ABCDEF`
    const creds = makeCredentials({
      [WORKBUDDY_ACCOUNTS_REF]: JSON.stringify([{
        id: wbId, credentialRef: wbRef, name: 'A', uid: 'u1', createdAt: 1, enabled: true,
      }]),
      [wbRef]: authData,
    })
    let shouldFailRegister = false
    const host = {
      get(name) {
        if (name === 'credentials') return creds.service
        if (name === 'llm') {
          return {
            registerAdapter() {
              if (shouldFailRegister) throw new Error('register boom')
              return () => {}
            },
          }
        }
        return undefined
      },
      logger: { warn() {} },
    }
    const manager = createWorkBuddyManager(host, {
      stateFile: join(dir, 'wb-state.json'),
      modelSettingsFile: join(dir, 'wb-models.json'),
      catalogFile: join(dir, 'wb-catalog.json'),
    }, {
      loadLlmAdapter: async () => {
        if (shouldFailRegister) throw new Error('register boom')
        return {
          createWorkBuddyAdapter: ({ catalog }) => ({ adapter: { listModels: () => catalog }, providerIds: ['workbuddy'] }),
        }
      },
      loadPlugin: async () => ({
        auth: {
          loader: async () => ({
            fetch: async () => { throw new Error('unexpected outbound fetch') },
          }),
        },
        provider: {
          models: async () => [{ id: 'wb-m1', name: 'WB M1', context: 8192, output: 1024, attachment: false, reasoning: false, efforts: [] }],
        },
      }),
    })
    try {
      // searchWeb：在 transportFor 回调执行时门禁已关，必须直接抛 WEB_DISABLED 而不是 WEB_AUTH_ERROR。
      let gateChecks = 0
      await assert.rejects(
        manager.searchWeb('hello', 3, new AbortController().signal, () => ++gateChecks <= 2),
        error => error?.code === 'WEB_DISABLED',
      )

      // setModelEnabled 发布失败时回滚 modelSettings（启用后才能触发 registerProvider）。
      await manager.call('workbuddy.setEnabled', { provider: 'workbuddy', enabled: true })
      const before = await manager.call('workbuddy.models', { provider: 'workbuddy' })
      const targetModelId = before.models[0].id
      const initialEnabled = before.models[0].enabled
      shouldFailRegister = true
      await assert.rejects(
        manager.call('workbuddy.setModelEnabled', { provider: 'workbuddy', modelId: targetModelId, enabled: !initialEnabled }),
        /register boom/,
      )
      shouldFailRegister = false
      const after = await manager.call('workbuddy.models', { provider: 'workbuddy' })
      assert.equal(after.models[0].enabled, initialEnabled, '刷新路由失败应回滚模型开关')
    } finally {
      manager.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('9. browser-login：captureRedirect 容忍重复关闭与 ws.close 抛错；cookie 登录使用 UNIFIED_ROUTER_CDP_URL 主机', async () => {
  let closeCalls = 0
  class ThrowingWs {
    constructor() {
      queueMicrotask(() => {
        this.onopen?.()
        this.onmessage?.({ data: JSON.stringify({ id: 1, error: { message: 'boom' } }) })
        this.onclose?.()
        this.onerror?.()
      })
    }
    send() {}
    close() {
      closeCalls++
      throw new Error('already closed')
    }
  }
  await assert.rejects(
    captureRedirect('ws://127.0.0.1:9222/devtools/page/1', 'https://example.invalid', 'https://cb.invalid', () => null, new AbortController().signal, ThrowingWs),
    /浏览器授权连接已关闭/,
  )
  assert.equal(closeCalls, 1, 'finish() 幂等，重复 close/error 不得再次调用 ws.close()')

  const seenUrls = []
  const origEnv = process.env[BROWSER_CDP_ENV]
  process.env[BROWSER_CDP_ENV] = 'ws://localhost:9229'
  try {
    const ac = new AbortController()
    const result = await launchIsolatedBrowserCookieLogin({
      url: 'https://example.invalid/login',
      cookieUrls: ['https://example.invalid'],
      matchCookies: () => null,
      pollIntervalMs: 10,
      timeoutMs: 80,
      signal: ac.signal,
      fetchImpl: async url => {
        seenUrls.push(String(url))
        ac.abort()
        throw new Error('stop')
      },
    }).catch(() => null)
    assert.equal(result, null)
    assert.ok(seenUrls.some(u => u.startsWith('http://localhost:9229/')), `应使用配置主机 localhost，实际：${seenUrls.join(', ')}`)
  } finally {
    if (origEnv === undefined) delete process.env[BROWSER_CDP_ENV]
    else process.env[BROWSER_CDP_ENV] = origEnv
  }
})

test('10. 客户端 UX：QuotaPill 切弹窗不重建定时器、ModelParams 显示恢复默认并提交 {}、prioritize 同步排序、DecisionProvidersPanel 标注自定义模型', async () => {
  const clientSource = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    .replace("return { name: 'dsh-unified-router'", "return { QuotaPill, ModelParams, Settings, DecisionProvidersPanel, createRouterStore, name: 'dsh-unified-router'")
  const nodesOf = tree => {
    const out = []
    const walk = node => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) { node.forEach(walk); return }
      out.push(node)
      if (Array.isArray(node.children)) node.children.forEach(walk)
      else if (node.props?.children) walk(node.props.children)
    }
    walk(tree)
    return out
  }

  // 10a. QuotaPill：toggle open 时不得重建 setInterval
  let intervals = 0, clears = 0
  let hookIdx = 0
  const states = [], refs = [], effects = []
  const reactA = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useSyncExternalStore: (_sub, snap) => snap(),
    useCallback: fn => fn,
    useId: () => 'qp',
    useState(init) {
      const i = hookIdx++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
    },
    useRef(init) {
      const i = hookIdx++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]
    },
    useEffect(fn, deps) {
      const i = hookIdx++
      const prev = effects[i]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((v, j) => !Object.is(v, prev.deps[j]))
      if (changed) {
        prev?.cleanup?.()
        effects[i] = { deps, cleanup: fn() }
      }
    },
  }
  let modA
  vm.runInNewContext(clientSource, {
    AbortController, URL, setTimeout, clearTimeout,
    setInterval: () => ++intervals,
    clearInterval: () => { clears++ },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    window: { __ModuleLoader__: { load: spec => { modA = spec.factory(() => reactA) } } },
  })
  const storeStub = { subscribe: () => () => {}, getSnapshot: () => ({ loading: false, refreshing: false, failed: false, entries: {} }), refresh() {} }
  const qpProps = { provider: 'raccoon', route: { provider: 'raccoon', type: 'pack', title: 'Raccoon' }, store: storeStub, sessionId: 's1', model: 'm1', call: async () => ({ ok: true, value: null }) }
  hookIdx = 0
  let qpTree = modA.QuotaPill(qpProps)
  assert.equal(intervals, 1)
  assert.equal(clears, 0)
  const pop = nodesOf(qpTree).find(n => n.props.className === 'eac-quota-popover')
  pop.props.onToggle({ nativeEvent: { newState: 'open' }, currentTarget: { matches: () => true } })
  hookIdx = 0
  modA.QuotaPill(qpProps)
  assert.equal(intervals, 1, '打开弹窗不应销毁并重建 5 秒轮询 setInterval')
  assert.equal(clears, 0)

  // 10b. ModelParams：有覆盖项时显示「恢复默认」，点击提交 ({}, undefined)
  const savedArgs = []
  const mpTree = modA.ModelParams({
    providerId: 'raccoon',
    model: { id: 'm1', contextWindow: 128000, defaultMaxTokens: 8192, efforts: ['low', 'high'], defaultEffort: 'low', supportsImage: true },
    value: { reasoningEffort: 'high' },
    disabled: false,
    onSave: async (values, field) => { savedArgs.push([values, field]); return true },
  })
  const resetBtn = nodesOf(mpTree).find(n => n.type === 'button' && n.children.includes('恢复默认'))
  assert.ok(resetBtn, '有参数覆盖时 ModelParams 应渲染「恢复默认」按钮')
  resetBtn.props.onClick()
  await tick()
  assert.deepEqual(JSON.parse(JSON.stringify(savedArgs[0][0])), {})
  assert.equal(savedArgs[0][1], undefined)

  // 10c. DecisionProvidersPanel：有 decisionModel 覆盖时挂「自定义模型」标签并保留「恢复默认」选项
  const dpTree = modA.DecisionProvidersPanel(
    {
      automation: {
        config: { providers: { agnes: { decision: true, decisionModel: 'agnes-sys2-0.9' } } },
        decisionProviders: [{ provider: 'agnes', title: 'Agnes', model: 'agnes-sys2-0.9', models: ['agnes-sys1-1.0', 'agnes-sys2-0.9'], enabled: true, hasKey: true, available: true }],
      },
      extensionTests: {},
    },
    { disabled: false, loading: false, isPending: () => false, more: {}, invoke() {}, act() {} },
  )
  const dpNodes = nodesOf(dpTree)
  assert.ok(dpNodes.some(n => n.props.className === 'eac-tag' && n.children.includes('自定义模型')))
  assert.ok(dpNodes.some(n => n.type === 'option' && n.props.value === '' && n.children.includes('恢复默认')))

  // 10d. Settings：prioritize 成功后将目标账号置顶到已保存的 accountDisplayOrder
  const ORDER_KEY = 'eac-unified-router-account-display-order'
  const storageMap = new Map([
    [ORDER_KEY, JSON.stringify({ raccoon: ['acc-1', 'acc-2'] })],
  ])
  const ls = {
    getItem: k => storageMap.get(k) ?? null,
    setItem: (k, v) => storageMap.set(k, v),
  }
  let sHookIdx = 0
  const sStates = [], sRefs = [], sEffects = []
  const reactS = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useSyncExternalStore: (_sub, snap) => snap(),
    useCallback: fn => fn,
    useId: () => 's',
    useState(init) {
      const i = sHookIdx++
      if (!(i in sStates)) sStates[i] = typeof init === 'function' ? init() : init
      return [sStates[i], next => { sStates[i] = typeof next === 'function' ? next(sStates[i]) : next }]
    },
    useRef(init) {
      const i = sHookIdx++
      if (!(i in sRefs)) sRefs[i] = { current: init }
      return sRefs[i]
    },
    useEffect(fn, deps) {
      const i = sHookIdx++
      const prev = sEffects[i]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((v, j) => !Object.is(v, prev.deps[j]))
      if (changed) {
        prev?.cleanup?.()
        try { sEffects[i] = { deps, cleanup: fn() } } catch { sEffects[i] = { deps } }
      }
    },
  }
  let modS
  vm.runInNewContext(clientSource, {
    AbortController, URL, setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval: () => {},
    localStorage: ls,
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    window: { __ModuleLoader__: { load: spec => { modS = spec.factory(() => reactS) } } },
  })
  const origCreate = modS.createRouterStore
  const rpcCtx = {
    effect: fn => fn,
    connection: {
      rpc: {
        async call(_p, _s, req) {
          if (req.method === 'account.list') return { ok: true, value: { accounts: [{ id: 'acc-1', provider: 'raccoon', nickname: 'One', enabled: true }, { id: 'acc-2', provider: 'raccoon', nickname: 'Two', enabled: true }] } }
          if (req.method === 'account.reorder') return { ok: true, value: {} }
          return { ok: true, value: {} }
        },
      },
    },
  }
  // 直接通过 storeRef 挂载（renderSettings 中 useEffect 调 createRouterStore）
  sHookIdx = 0
  let settingsTree = modS.Settings({ ctx: rpcCtx })
  assert.ok(origCreate && settingsTree)
  await tick()
  // 若已创建 store，验证 prioritize 触发 accountDisplayOrder 更新（切换到账号标签、展开第二行并点击「优先使用」）。
  const storeRefObj = sRefs.find(r => r && r.current && typeof r.current.prioritize === 'function')
  assert.ok(storeRefObj, 'Settings 应挂载 router store')
  try {
    storeRefObj.current.prioritize = async () => true
    // 通过 Settings 自己的 state slot（index 0 为 storeRef，index 1 为 state）注入两张已启用账号，并切换到 accounts 分区。
    const baseState = sStates[1]
    sStates[1] = {
      ...baseState,
      provider: 'raccoon',
      loading: false,
      busy: false,
      accounts: [
        { id: 'acc-1', provider: 'raccoon', nickname: 'One', enabled: true, signedIn: true, modelRateLimits: {} },
        { id: 'acc-2', provider: 'raccoon', nickname: 'Two', enabled: true, signedIn: true, modelRateLimits: {} },
      ],
    }
    sHookIdx = 0
    settingsTree = modS.Settings({ ctx: rpcCtx })
    const accountsTab = nodesOf(settingsTree).find(n => n.props?.id === 'eac-tab-accounts')
    assert.ok(accountsTab?.props?.onClick, '应存在账号分区标签')
    accountsTab.props.onClick()
    sHookIdx = 0
    settingsTree = modS.Settings({ ctx: rpcCtx })
    const manageTwo = nodesOf(settingsTree).find(n => n.type === 'button' && n.props?.['aria-label'] === '管理 Two')
    assert.ok(manageTwo, '第二行账号应渲染「管理 Two」按钮')
    manageTwo.props.onClick()
    sHookIdx = 0
    settingsTree = modS.Settings({ ctx: rpcCtx })
    const prioritizeBtn = nodesOf(settingsTree).find(n => n.type === 'button' && n.props?.['aria-label'] === '优先使用 Two')
    assert.ok(prioritizeBtn, '展开第二行管理后应渲染「优先使用 Two」按钮')
    prioritizeBtn.props.onClick()
    await tick()
    assert.equal(JSON.parse(storageMap.get(ORDER_KEY)).raccoon[0], 'acc-2', 'prioritize 应将目标账号移至自定义顺序首位')
  } finally {
    for (const effect of sEffects) effect?.cleanup?.()
    storeRefObj.current?.dispose?.()
  }
})
