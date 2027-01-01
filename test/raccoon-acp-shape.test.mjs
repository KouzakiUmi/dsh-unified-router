/**
 * Raccoon 推理请求的**官方 ACP 形态**回归。
 *
 * ## 为什么要这组用例
 *
 * 本插件的推理链路对齐的是官方客户端里 **ACP（box-agent）** 那一层发出去的
 * 请求形态 —— 前端换成 DSH，但「发给上游的东西」要与官方一致。下面每一条
 * 都对应官方 1.2.7 里的一处实际实现，改坏了会让插件在协议上和官方分叉。
 *
 * | 断言 | 官方依据 |
 * |---|---|
 * | 五个 `x-client-*` 头（**全小写**） | `box_agent/client_info.py` 的 `ClientInfo.headers_for_url` |
 * | 推理平台是**三段** `desktop-windows-x64` | 同上 + 主进程 `normalizeDesktopPlatform` |
 * | ACP **不发** `x-client-device-id` | `buildBoxAgentClientInfo` 只填 5 个字段，设备号为空 |
 * | `stream_options.include_usage` | `openai_client.py` 的 `_request_body_params` |
 * | `X-RACCOON-Session-ID` / `-Call-Kind` | `llm/base.py` 的 `_agent_headers` |
 * | `X-RACCOON-Turn-ID` / `-Title` 有来源才发、无来源缺席 | 官方只发非空项；宿主经 `sessions`/`sessionTitle` 提供真实值（见文件尾说明） |
 *
 * ## ⚠️ 两套头不可混用
 *
 * 积分端点走 `X-Client-Platform: desktop-windows`（**两段**，Electron 主进程
 * `desktopDeviceIdentity.js` 的 `resolveDesktopClientPlatform`）。推理走三段。
 * 合并成一个字段会让积分端点的取值变错，故 {@link RACCOON} 里是两个字段。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { transformTsSource } from './ts-source.mjs'

/**
 * 让单测能直接 import `vendor/channel-pack/src/*.ts`。
 *
 * 三项映射缺一不可（同 `raccoon-thinking.test.mjs` / `raccoon-loopback-login.test.mjs`）：
 * - `@deepseek-ai/*` → 测试内核桩 `test/kernel.mjs`（本工作区不安装 peer 依赖）；
 * - channel-pack 源码目录内的 `./*.js` → 同名 `.ts`（源码按 TS 惯例写 `.js`）；
 * - `.ts` 走 esbuild 的完整 transform（`test/ts-source.mjs`）而非 strip-only：
 *   `raccoon-auth.ts` 用了 constructor parameter properties，strip-only 直接抛
 *   `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`；Node 26 又移除了内置 transform 模式。
 *   生产构建走 esbuild，这里同源同语义。
 */
function installSourceHooks() {
  const kernel = new URL('./kernel.mjs', import.meta.url).href
  return registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
      if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL !== undefined) {
        const parent = fileURLToPath(context.parentURL)
        if (parent.includes(`${path.sep}channel-pack${path.sep}src${path.sep}`)) {
          const candidate = path.resolve(path.dirname(parent), specifier.replace(/\.js$/u, '.ts'))
          if (fs.existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true }
        }
      }
      return next(specifier, context)
    },
    load(url, context, nextLoad) {
      if (!url.endsWith('.ts')) return nextLoad(url, context)
      const loaded = nextLoad(url, context)
      const source = typeof loaded.source === 'string'
        ? loaded.source
        : Buffer.from(loaded.source).toString('utf8')
      return {
        format: loaded.format,
        source: transformTsSource(source, fileURLToPath(url)),
        shortCircuit: true,
      }
    },
  })
}

const hooks = installSourceHooks()
const { RACCOON, RACCOON_PRO } = await import('../vendor/channel-pack/src/raccoon-product.ts')

/**
 * 起一个最小后端并把 raccoon 挂起来，返回「跑一次 stream 拿到的请求」。
 *
 * 结构照抄 `raccoon-thinking.test.mjs`：它已经验证过 mountBackend 能在
 * 离线环境里把 provider 装好，这里只关心**发出去的请求形态**。
 */
async function withRaccoonAdapter(run, opts = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'unified-router-acp-'))
  const originalHome = process.env.DSH_HOME
  const stateDir = process.env.DSH_CHANNEL_PACK_STATE_DIR
  const originalFetch = globalThis.fetch
  process.env.DSH_HOME = scratch
  process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch

  const catalog = {
    code: 0,
    data: { categories: [{ type: 'chat', models: [
      { name: 'sn-shape', visible: true, params: { context_window: 128_000, max_tokens: 8_192 }, tags: [] },
    ] }] },
  }
  /** 每次实发请求的 `{ url, init }`。 */
  const requests = []
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('model_catalog')) {
      return new Response(JSON.stringify(catalog), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    requests.push({ url: String(url), init })
    return new Response(
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  }

  const cleanup = []
  const adapters = new Map()
  const credentials = new Map()
  /** `ctx.on` 的监听表（仅注入会话域桩时启用，见下方 `sessionDomain`）。 */
  const listeners = new Map()
  const services = {
    profileContext: { home: scratch },
    credentials: {
      resolve: async ref => credentials.get(ref),
      describe: async () => undefined,
      set: async (ref, value) => { credentials.set(ref, { value }) },
      unset: async ref => credentials.delete(ref),
    },
    llm: {
      registerAdapter(ids, adapter) { for (const id of ids) adapters.set(id, adapter) },
      listProviders: () => [...adapters.keys()].map(id => ({ id })),
      listModels: async id => adapters.get(id).listModels(id),
    },
    connection: { fetch: { register() { throw new Error('native-only must not mount HTTP RPC') } } },
  }
  const ctx = {
    ...services,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get: key => services[key],
    provide(key, value) { this[key] = services[key] = value },
    effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanup.push(stop) },
    inject(deps, fn) { if (deps.every(d => services[d])) fn(this) },
    emit() {},
  }
  /**
   * 会话域桩（宿主的 `sessions` / `sessionTitle` 服务 + `ctx.on` 事件订阅）。
   *
   * 只在调用方传 `sessionDomain: true` 时注入：默认 harness 不装它，
   * 这本身就是「宿主服务缺席 → 两个头必须缺席」那条断言的前提。
   * `fireTurnStart(sessionId, turn)` 模拟 agent loop 落盘 `turn/start`。
   */
  let fireTurnStart
  if (opts.sessionDomain === true) {
    const sessionObjects = new Map()
    services.sessions = { get: id => sessionObjects.get(id) }
    services.sessionTitle = {
      get: session => sessionObjects.get(session?.id)?.title === undefined
        ? undefined
        : { title: sessionObjects.get(session?.id).title },
    }
    ctx.on = (channel, fn) => {
      const set = listeners.get(channel) ?? new Set()
      set.add(fn)
      listeners.set(channel, set)
    }
    fireTurnStart = (sessionId, turn, title) => {
      if (!sessionObjects.has(sessionId)) sessionObjects.set(sessionId, { id: sessionId })
      if (title !== undefined) sessionObjects.get(sessionId).title = title
      for (const fn of listeners.get('session/event') ?? []) {
        fn(sessionObjects.get(sessionId), { type: 'turn/start', data: { turn } })
      }
    }
  }

  try {
    let rpc
    const { mountBackend } = await import('../lib/backend.js')
    const pool = mountBackend(ctx, call => { rpc = call })
    await rpc('provider.setEnabled', { provider: 'raccoon', enabled: true })
    credentials.set('REF_SHAPE', { value: JSON.stringify({ access_token: 'token-shape' }) })
    await pool.addAccount({
      id: 'raccoon-shape', provider: 'raccoon', nickname: '形态测试', credentialRef: 'REF_SHAPE',
      enabled: true, refreshable: false, createdAt: 1, plan: 'free',
    })
    await rpc('model.refresh', { provider: 'raccoon' })

    const adapter = adapters.get('raccoon')
    /**
     * 跑一次流式请求，返回**这一次**实际发出的请求。
     *
     * @param extra 追加到 GenerateOptions 的字段（会话标识 / purpose 等）。
     */
    const capture = async (extra = {}) => {
      requests.length = 0
      for await (const _chunk of adapter.stream({
        provider: 'raccoon',
        model: 'sn-shape',
        messages: [{ role: 'user', content: 'hi' }],
        ...extra,
      })) { /* 只为触发一次请求 */ }
      assert.equal(requests.length, 1, '一次 stream 应只发一次请求')
      const { init } = requests[0]
      return { headers: init.headers, body: JSON.parse(init.body) }
    }

    await run({ adapter, capture, rpc, fireTurnStart })
  } finally {
    for (const stop of cleanup.reverse()) await stop()
    globalThis.fetch = originalFetch
    if (originalHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = originalHome
    if (stateDir === undefined) delete process.env.DSH_CHANNEL_PACK_STATE_DIR
    else process.env.DSH_CHANNEL_PACK_STATE_DIR = stateDir
    fs.rmSync(scratch, { recursive: true, force: true })
    hooks.deregister()
  }
}

test('产品配置：推理用三段式 ACP 形态，积分仍用两段式平台值', () => {
  // 两个字段都存在且**取值不同** —— 合并会让某一侧的请求头变错。
  assert.equal(RACCOON.clientPlatform, 'desktop-windows', '积分端点要两段式平台值')
  assert.equal(RACCOON.acpClient.platform, 'desktop-windows-x64', 'ACP 推理要三段式平台值')
  assert.notEqual(RACCOON.acpClient.platform, RACCOON.clientPlatform)

  // 官方 package.json 的 `name`（不是 `clientName`）：box-agent 的
  // `readOfficePackageName` 读 `name`。
  assert.equal(RACCOON.acpClient.name, '@raccoon/office-desktop')
  // 版本带 `v` 前缀（`normalizeClientVersion` 补的）。
  assert.match(RACCOON.acpClient.version, /^v\d+\.\d+\.\d+$/u)
  // 发行渠道固定 `official`（主进程 BOX_AGENT_CLIENT_CHANNEL）。
  assert.equal(RACCOON.acpClient.channel, 'official')

  // 订阅面复用同一套形态（同一上游账号体系，只是模型面不同）。
  assert.deepEqual(RACCOON_PRO.acpClient, RACCOON.acpClient)
  assert.equal(RACCOON_PRO.clientPlatform, RACCOON.clientPlatform)
})

test('推理请求带全五个小写 x-client-* 头，且不发设备号', async () => {
  await withRaccoonAdapter(async ({ capture }) => {
    const { headers } = await capture()

    // 官方 `headers_for_url` 的字典键**全小写**（与积分端点的
    // `X-Client-Platform` 大写形态不同）。
    assert.equal(headers['x-client-name'], '@raccoon/office-desktop')
    assert.equal(headers['x-client-platform'], 'desktop-windows-x64')
    // 版本跟随官方 Windows 下载目录（2027-01-02 → 1.4.0）；其余形态字段仍来自 1.2.7 核对。
    assert.equal(headers['x-client-version'], 'v1.4.0')
    assert.equal(headers['x-client-channel'], 'official')
    // 系统版本现算（`os.release()`），但**宿主真实 OS 必须与声明平台一致**：
    // Linux/Android 宿主 × `desktop-windows-x64` 形态会发出 Linux 内核串，
    // 与 Windows 声明自相矛盾（组合指纹）→ 省略该头（官方对空值同样跳过）。
    const hostOs = os.platform() === 'win32' ? 'windows' : os.platform() === 'darwin' ? 'mac' : 'linux'
    if (RACCOON.acpClient.platform.split('-')[1] === hostOs) {
      assert.equal(typeof headers['x-client-os-version'], 'string')
      assert.ok(headers['x-client-os-version'].length > 0)
    } else {
      assert.equal('x-client-os-version' in headers, false, '平台不一致时不得发真实内核串')
    }

    // ⚠️ 官方 ACP **不填设备号**（`buildBoxAgentClientInfo` 只有 5 个字段），
    // 故插件也不发 —— 大小写两种写法都不许出现。
    const lowered = Object.keys(headers).map(name => name.toLowerCase())
    assert.equal(lowered.includes('x-client-device-id'), false, 'ACP 推理不得发设备号')

    // 业务头保持原样（这些是积分/推理共用的既有形态）。
    assert.equal(headers['X-Raccoon-Language'], 'zh')
    assert.equal(headers.Authorization, 'Bearer token-shape')
  })
})

test('推理请求体带 stream_options.include_usage（官方 ACP 显式要 usage）', async () => {
  await withRaccoonAdapter(async ({ capture }) => {
    const { body } = await capture()
    assert.deepEqual(body.stream_options, { include_usage: true })
    // 流式仍是硬要求，且思考档位字段不受影响。
    assert.equal(body.stream, true)
    assert.equal(body.model, 'sn-shape')
  })
})

test('会话关联头：有 sessionId / purpose 才发，缺了就省略而不编造', async () => {
  await withRaccoonAdapter(async ({ capture }) => {
    // 两者都没有 → 两个头都不出现（官方 `_agent_headers` 只发非空项）。
    const bare = await capture()
    assert.equal('X-RACCOON-Session-ID' in bare.headers, false)
    assert.equal('X-RACCOON-Call-Kind' in bare.headers, false)

    // 宿主能提供的两项 → 映射到官方同名头。
    // ⚠️ `Call-Kind` **不是原样透传** `purpose`：官方 `acp/__init__.py` 的
    // `_run_llm_prompt` 把它映射成固定词表（`session-title` → `title_generate`）。
    const mapped = await capture({ sessionId: 'session-abc', purpose: 'session-title' })
    assert.equal(mapped.headers['X-RACCOON-Session-ID'], 'session-abc')
    assert.equal(mapped.headers['X-RACCOON-Call-Kind'], 'title_generate')

    // ⚠️ `X-RACCOON-Turn-ID` / `X-RACCOON-Title` 的唯一来源是挂载层注入的
    // `correlation` 解析。本测试内核**没有** `sessions`/`sessionTitle` 服务
    // （stub ctx 不提供），解析器不装配 → 两个头必须缺席 —— 这正是
    // 「无来源时保持缺席、绝不编造」的回归防线。
    assert.equal('X-RACCOON-Turn-ID' in mapped.headers, false)
    assert.equal('X-RACCOON-Title' in mapped.headers, false)
  })
})

test('Turn-ID / Title：宿主会话域提供真实来源时按官方规则发出', async () => {
  // 走完整装配链（mountBackend → mountRaccoon → 适配器）：会话域桩模拟
  // 宿主 `sessions` / `sessionTitle` 服务与 `turn/start` 事件 —— 这正是
  // 生产宿主上值的**真实来源**，断言「有来源时必须发出且取值正确」。
  await withRaccoonAdapter(async ({ capture, fireTurnStart }) => {
    // ① 会话还没有任何 turn → 解析为空，两个头缺席（只发非空项）。
    const before = await capture({ sessionId: 'session-abc' })
    assert.equal('X-RACCOON-Turn-ID' in before.headers, false)
    assert.equal('X-RACCOON-Title' in before.headers, false)

    // ② turn 1 落盘（agent loop 先于该轮首个模型请求 append `turn/start`）
    //    → `X-RACCOON-Turn-ID` 按官方 fallback 同格式 `<sessionId>-turn-<n>`。
    fireTurnStart('session-abc', 1)
    const first = await capture({ sessionId: 'session-abc' })
    assert.equal(first.headers['X-RACCOON-Turn-ID'], 'session-abc-turn-1')
    // 尚无标题快照 → Title 仍缺席。
    assert.equal('X-RACCOON-Title' in first.headers, false)

    // ③ 标题快照出现 → `X-RACCOON-Title` 发出；非 ASCII 按 UTF-8 字节
    // （官方 `cleaned.encode('utf-8')`，Node 侧对应 latin1 视图，
    // 线上是同一串字节）。
    fireTurnStart('session-abc', 2, '季度报表整理')
    const titled = await capture({ sessionId: 'session-abc' })
    assert.equal(titled.headers['X-RACCOON-Turn-ID'], 'session-abc-turn-2')
    assert.equal(titled.headers['X-RACCOON-Title'], Buffer.from('季度报表整理', 'utf8').toString('latin1'))

    // ④ 别的会话互不串扰；没有 sessionId 时两个头也不出现。
    fireTurnStart('session-other', 7)
    const other = await capture({ sessionId: 'session-other' })
    assert.equal(other.headers['X-RACCOON-Turn-ID'], 'session-other-turn-7')
    assert.equal('X-RACCOON-Title' in other.headers, false)
    const bare = await capture()
    assert.equal('X-RACCOON-Turn-ID' in bare.headers, false)
    assert.equal('X-RACCOON-Title' in bare.headers, false)
  }, { sessionDomain: true })
})

test('会话 turn 缓存有上限并按 LRU 淘汰历史会话', async () => {
  await withRaccoonAdapter(async ({ capture, fireTurnStart }) => {
    for (let i = 0; i < 512; i++) fireTurnStart(`session-${i}`, i)
    fireTurnStart('session-512', 512)
    assert.equal('X-RACCOON-Turn-ID' in (await capture({ sessionId: 'session-0' })).headers, false)

    // 读取会刷新 LRU；随后新增会话应淘汰第二旧的 session-2，而不是刚读过的 session-1。
    assert.equal((await capture({ sessionId: 'session-1' })).headers['X-RACCOON-Turn-ID'], 'session-1-turn-1')
    fireTurnStart('session-513', 513)
    assert.equal('X-RACCOON-Turn-ID' in (await capture({ sessionId: 'session-2' })).headers, false)
    assert.equal((await capture({ sessionId: 'session-511' })).headers['X-RACCOON-Turn-ID'], 'session-511-turn-511')
    assert.equal((await capture({ sessionId: 'session-513' })).headers['X-RACCOON-Turn-ID'], 'session-513-turn-513')
  }, { sessionDomain: true })
})

test('积分端点仍用两段式 X-Client-Platform（不与 ACP 形态串味）', async () => {
  const { raccoonHeaders } = await import('../vendor/channel-pack/src/raccoon.ts')
  const headers = raccoonHeaders(
    { access_token: 'token-shape', office_identity: 'personal' },
    { platform: RACCOON.clientPlatform, version: RACCOON.clientVersion },
  )
  // 大写形态 + 两段值：这是积分 / 桌面端端点的既有契约。
  assert.equal(headers['X-Client-Platform'], 'desktop-windows')
  // 且不带任何小写 ACP 头 —— 两套形态各自独立。
  assert.equal('x-client-platform' in headers, false)
  assert.equal('x-client-name' in headers, false)
  assert.equal('x-client-channel' in headers, false)
})

test('X-Org-Code：个人账号与空身份在推理请求里完全不带该头（官方 org_code 归一）', async () => {
  // 官方 `auth.py` 的 `org_code`：空 / `personal` / 非 ASCII / 含控制字符 → 空串，
  // 而 `llm/base.py` 只在非空时才发该头。旧实现恒发 `office_identity ?? ''`，
  // 个人账号会发出字面量 `personal`，与官方形态不符。
  //
  // 走端到端（真实 stream → 实际请求头）：本用例的账号凭据不带
  // `office_identity`，即「无身份」，等价于个人账号。
  await withRaccoonAdapter(async ({ capture }) => {
    const { headers } = await capture()
    const keys = Object.keys(headers).map(name => name.toLowerCase())
    assert.equal(keys.includes('x-org-code'), false, '个人账号的推理请求不得带 X-Org-Code')
    assert.equal(headers['X-Org-Code'], undefined)
  })

  // 归一函数本身（纯函数，不经适配器，故可直接取源码）。
  const { raccoonOrgCode } = await import('../vendor/channel-pack/src/raccoon.ts')
  assert.equal(raccoonOrgCode(undefined), '')
  assert.equal(raccoonOrgCode(''), '')
  assert.equal(raccoonOrgCode('personal'), '')
  assert.equal(raccoonOrgCode('组织码'), '')          // 非 ASCII
  assert.equal(raccoonOrgCode(`org${String.fromCharCode(1)}code`), '')  // 控制字符
  assert.equal(raccoonOrgCode('org-code-fixture'), 'org-code-fixture')  // 合法组织码
})

test('X-RACCOON-Call-Kind：按官方词表映射，不原样透传 DSH 的 purpose', async () => {
  // 官方 `acp/__init__.py` 的 `_run_llm_prompt`：
  // 含 title → title_generate；context_summary → context_summary；其余 → utility。
  // 这里走端到端（真实 stream → 实际请求头），不直接 import 适配器源码 ——
  // `.ts` 的解析依赖本文件的 load 钩子，而构建产物已在 lib/backend.js 里。
  await withRaccoonAdapter(async ({ capture }) => {
    /** 每个 DSH purpose 对应的官方词表值。 */
    const cases = [
      ['session-title', 'title_generate'],
      ['compaction', 'context_summary'],
      ['context_summary', 'context_summary'],
      ['auto-review', 'utility'],
      ['timeline-report', 'utility'],
    ]
    for (const [purpose, expected] of cases) {
      const { headers } = await capture({ sessionId: 'session-abc', purpose })
      assert.equal(headers['X-RACCOON-Call-Kind'], expected, `purpose=${purpose} 的映射不对`)
    }

    // 空 purpose（普通对话回合）→ 不发该头（官方也只发非空项）。
    const bare = await capture({ sessionId: 'session-abc' })
    assert.equal('X-RACCOON-Call-Kind' in bare.headers, false)
  })
})

test('会话关联头含控制字符时跳过该头，而不是让 fetch 抛 ERR_INVALID_CHAR', async () => {
  await withRaccoonAdapter(async ({ capture, fireTurnStart }) => {
    // 标题里带换行：官方 strip 只去首尾，中间的控制字符会让 fetch 直接抛错。
    // 关联头是辅助信息，跳过它而不是让整轮推理失败。
    fireTurnStart('session-ctrl', 1, '第一行\n第二行')
    const { headers } = await capture({ sessionId: 'session-ctrl' })
    // Turn-ID 仍正常发出（不含控制字符）。
    assert.equal(headers['X-RACCOON-Turn-ID'], 'session-ctrl-turn-1')
    // Title 被跳过，但请求本身没有失败。
    assert.equal('X-RACCOON-Title' in headers, false)
  }, { sessionDomain: true })
})

test('x-client-os-version：显式值优先；宿主 OS 与声明平台不一致时省略（端到端）', async () => {
  // 不直接 import 适配器源码（同 Call-Kind 用例的说明：构建产物已在
  // lib/backend.js 里，纯函数断言走 raccoon-confirmation 的 esbuild 束）。
  // 这里验证实际请求头：门控生效时该头必须缺席，且其余四头不受影响。
  await withRaccoonAdapter(async ({ capture }) => {
    const { headers } = await capture()
    const hostOs = os.platform() === 'win32' ? 'windows' : os.platform() === 'darwin' ? 'mac' : 'linux'
    if (RACCOON.acpClient.platform.split('-')[1] !== hostOs) {
      assert.equal('x-client-os-version' in headers, false)
    } else {
      assert.equal(headers['x-client-os-version'], os.release())
    }
    assert.equal(headers['x-client-name'], '@raccoon/office-desktop')
    assert.equal(headers['x-client-channel'], 'official')
  })
})
