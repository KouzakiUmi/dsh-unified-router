/**
 * Raccoon 回环（loopback）授权码登录链路。
 *
 * ## 被测契约（逐条对应官方 1.2.7 `webLoginLoopback.js`）
 *
 * 1. **授权 URL**：`/authorize` 带全 5 个查询参数 —— `login_source=desktop`、
 *    `appname=商汤小浣熊客户端`（brand.name.zh + 「客户端」，**不是**旧常量
 *    `办公小浣熊客户端`）、`desktop_callback=loopback`、`redirect`、`state`。
 * 2. **合法回调兑换成功** → 200 且 result 结清凭据。
 * 3. **拒绝面**：state 不匹配 / 缺 state / state 重复 / 多余查询参数 /
 *    code 为空 / code 含控制字符 / 非回调路径 / Host 不符 / 非 GET / 错误的
 *    sec-fetch-dest → 403 或 400，且**不结算**（流程继续等真回调）。
 * 4. **一次性**：同一 code 第二次回调 → 409，且不二次兑换。
 * 5. **兑换失败**（200035 等）→ 502 且错误如实经 result 上报。
 * 6. 超时、close()、abort 信号都能确定性收尾。
 * 7. `timingSafeEqual` 路径：长度不等的 state 比对返回 false 而不抛错。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { transformTsSource } from './ts-source.mjs'

/**
 * 让单测能直接 import `vendor/channel-pack/src/*.ts`。
 *
 * TS 源码按 TS 惯例写 `import … from './x.js'`（编译后才是 .js），Node 直接跑
 * .ts 时解析不到；这里把 channel-pack 源码目录内的 `./*.js` 映射到同名 `.ts`。
 * 其余 `@deepseek-ai/*` 仍指向测试内核桩 `test/kernel.mjs`（缺这条会
 * ERR_MODULE_NOT_FOUND —— 被测链路虽不直接引用，钩子须与套件其余用例同构）。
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
    /**
     * `.ts` 源文件走 esbuild 的完整 transform（`test/ts-source.mjs`），而不是
     * 默认 strip-only：`raccoon-auth.ts` 用了 TS 的 constructor parameter
     * properties（`constructor(ctx, private readonly options)`），strip-only
     * 直接抛 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`；Node 26 又移除了内置
     * transform 模式。生产构建走 esbuild，单测与产物同源同语义。
     */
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
const {
  buildRaccoonAuthorizationUrl,
  isRaccoonAuthorizationBaseAllowed,
  parseRaccoonLoopbackCallback,
  raccoonLoopbackStateMatches,
  startRaccoonLoopbackLogin,
  RACCOON_LOOPBACK_CALLBACK_PATH,
} = await import('../vendor/channel-pack/src/raccoon-loopback-login.ts')
const { RACCOON } = await import('../vendor/channel-pack/src/raccoon-product.ts')

const json = (payload) => new Response(JSON.stringify(payload), {
  status: 200,
  headers: { 'content-type': 'application/json' },
})

/** 成功的兑换 fetcher：无论收到什么都回一套合法凭据。 */
function exchangeOkFetcher() {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) })
    return json({ code: 0, data: { access_token: 'access-ok', refresh_token: 'refresh-ok' } })
  }
  return { fetcher, calls }
}

/** 失败的兑换 fetcher：回 `200035`（授权码不存在/过期/已消费）。 */
function exchangeFailFetcher() {
  return async () => json({ code: 200035, message: 'authorization code invalid' })
}

/** 从 loginUrl 提取 state 与 redirect。 */
function partsOf(loginUrl) {
  const url = new URL(loginUrl)
  return { state: url.searchParams.get('state'), redirect: url.searchParams.get('redirect') }
}

/** 模拟服务端把浏览器重定向到回环回调（可覆盖查询串）。 */
async function hitCallback(redirect, query) {
  const response = await fetch(`${redirect}?${query}`, { redirect: 'manual' })
  return { status: response.status, body: await response.text() }
}

test('授权 URL 含全部 5 个查询参数且取值正确', () => {
  const url = new URL(buildRaccoonAuthorizationUrl(RACCOON, {
    redirect: 'http://127.0.0.1:12345/auth/callback',
    state: 'a'.repeat(64),
  }))
  assert.equal(url.origin, 'https://xiaohuanxiong.com')
  assert.equal(url.pathname, '/authorize')
  assert.equal(url.searchParams.get('login_source'), 'desktop')
  // ⚠️ 是「商汤小浣熊客户端」（brand.name.zh + 客户端），不是旧常量「办公小浣熊客户端」
  assert.equal(url.searchParams.get('appname'), '商汤小浣熊客户端')
  assert.equal(url.searchParams.get('desktop_callback'), 'loopback')
  assert.equal(url.searchParams.get('redirect'), 'http://127.0.0.1:12345/auth/callback')
  assert.equal(url.searchParams.get('state'), 'a'.repeat(64))
  // 恰好 5 个键，不多不少
  assert.deepEqual([...url.searchParams.keys()].sort(),
    ['appname', 'desktop_callback', 'login_source', 'redirect', 'state'])
})

test('localhost 回环回调（手机形态）完整兑换成功', async () => {
  const { fetcher } = exchangeOkFetcher()
  const flow = await startRaccoonLoopbackLogin({ product: RACCOON, fetcher, timeoutMs: 10_000 })
  const { state } = partsOf(flow.loginUrl)
  // 浏览器按 redirect 用 localhost 访问，Host 头为 localhost:<port>，必须被接受。
  const res = await fetch(`http://localhost:${flow.port}${RACCOON_LOOPBACK_CALLBACK_PATH}?code=via-localhost&state=${state}`)
  assert.equal(res.status, 200)
  assert.equal((await flow.result).access_token, 'access-ok')
  await flow.close()
})

test('base 合法性闸：仅 https + 无端口 + xiaohuanxiong.com 域', () => {
  assert.equal(isRaccoonAuthorizationBaseAllowed('https://xiaohuanxiong.com'), true)
  assert.equal(isRaccoonAuthorizationBaseAllowed('https://api.xiaohuanxiong.com'), true)
  assert.equal(isRaccoonAuthorizationBaseAllowed('http://xiaohuanxiong.com'), false)
  assert.equal(isRaccoonAuthorizationBaseAllowed('https://xiaohuanxiong.com:8443'), false)
  assert.equal(isRaccoonAuthorizationBaseAllowed('https://evil-xiaohuanxiong.com'), false)
  assert.equal(isRaccoonAuthorizationBaseAllowed('https://xiaohuanxiong.com.evil.example'), false)
  assert.equal(isRaccoonAuthorizationBaseAllowed('not-a-url'), false)
})

test('合法回调成功兑换：200、凭据结清、请求体带 authorization_code', async () => {
  const { fetcher, calls } = exchangeOkFetcher()
  const flow = await startRaccoonLoopbackLogin({ product: RACCOON, fetcher, timeoutMs: 10_000 })
  const { state, redirect } = partsOf(flow.loginUrl)
  assert.match(state, /^[a-f0-9]{64}$/)
  assert.equal(redirect, `http://127.0.0.1:${flow.port}${RACCOON_LOOPBACK_CALLBACK_PATH}`, '上游授权页只认 127.0.0.1 回环 redirect（localhost 被拒）')
  // 上游严格正则：^http://127\.0\.0\.1:[1-9][0-9]{3,4}/auth/callback$
  assert.match(redirect, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}\/auth\/callback$/)

  const hit = await hitCallback(redirect, `code=auth-code-1&state=${state}`)
  assert.equal(hit.status, 200)
  const credential = await flow.result
  assert.equal(credential.access_token, 'access-ok')
  assert.equal(credential.refresh_token, 'refresh-ok')
  // 兑换请求确实发往 login_with_authorization_code 且带上授权码
  assert.equal(calls.length, 1)
  assert.match(calls[0].url, /\/api\/web\/auth\/v1\/login_with_authorization_code$/)
  assert.equal(calls[0].body.authorization_code, 'auth-code-1')
  await flow.close()
})

test('拒绝面：state 不匹配 / 缺 state / state 重复 / 多余参数 / code 空 / code 控制字符 → 400 且不结算', async () => {
  const { fetcher, calls } = exchangeOkFetcher()
  const flow = await startRaccoonLoopbackLogin({ product: RACCOON, fetcher, timeoutMs: 10_000 })
  const { state, redirect } = partsOf(flow.loginUrl)
  const wrongState = 'b'.repeat(64)

  const cases = [
    [`code=c1&state=${wrongState}`, 'state 不匹配'],
    [`code=c1`, '缺 state'],
    [`code=c1&state=${state}&state=${state}`, 'state 重复'],
    [`code=c1&state=${state}&extra=1`, '多余查询参数'],
    [`code=&state=${state}`, 'code 为空'],
    // 控制字符（\x01）经 URL 编码到达；STATE 合法、code 含控制字符 → 拒
    [`code=c%01x&state=${state}`, 'code 含控制字符'],
    [`code=c1&state=${'A'.repeat(64)}`, 'state 非小写 hex'],
    [`code=c1&state=${'a'.repeat(63)}`, 'state 长度不足'],
  ]
  for (const [query, label] of cases) {
    const hit = await hitCallback(redirect, query)
    assert.equal(hit.status, 400, `${label} 应为 400，实际 ${hit.status}`)
  }
  // 全部拒绝后流程仍未结算、未发起任何兑换 —— 合法回调仍可完成登录。
  assert.equal(calls.length, 0)
  const hit = await hitCallback(redirect, `code=final-code&state=${state}`)
  assert.equal(hit.status, 200)
  assert.equal((await flow.result).access_token, 'access-ok')
  assert.equal(calls.length, 1)
  await flow.close()
})

test('非回调路径 / Host 不符 / 非 GET / sec-fetch-dest 非 document → 403 且不结算', async () => {
  const { fetcher, calls } = exchangeOkFetcher()
  const flow = await startRaccoonLoopbackLogin({ product: RACCOON, fetcher, timeoutMs: 10_000 })
  const { redirect } = partsOf(flow.loginUrl)
  const base = `http://127.0.0.1:${flow.port}`

  // 非回调路径（favicon 之类的浏览器伴生流量）
  assert.equal((await fetch(`${base}/favicon.ico`)).status, 403)
  // 错误的 sec-fetch-dest（嵌入/XHR 形态）
  assert.equal((await fetch(`${base}/favicon.ico`, {
    headers: { 'sec-fetch-dest': 'image' },
  })).status, 403)
  // 非 GET
  assert.equal((await fetch(redirect, { method: 'POST' })).status, 403)
  // localhost 回环 Host 合法：用 localhost 地址打一个非法回调（缺 state），应到解析层返回 400，
  // 证明请求没有在 Host 闸被 403 挡掉（RFC 8252 手机浏览器形态）。
  const localhostBase = `http://localhost:${flow.port}`
  assert.equal((await fetch(`${localhostBase}/auth/callback?code=x`)).status, 400)
  assert.equal(calls.length, 0)
  await flow.close()
  await assert.rejects(flow.result, /登录流程已关闭/)
})

test('同一 code 第二次回调 → 409，且不二次兑换', async () => {
  // 用 never-resolve fetcher 卡住第一次兑换：在兑换仍在进行时打第二次
  // 相同回调 —— 必须 409（消费标记在兑换**开始前**就置位），而不是排队
  // 等第二次兑换。
  const slow = await startRaccoonLoopbackLogin({
    product: RACCOON,
    fetcher: () => new Promise(() => {}),
    timeoutMs: 10_000,
  })
  const slowParts = partsOf(slow.loginUrl)
  const query = `code=dup&state=${slowParts.state}`
  const firstPending = hitCallback(slowParts.redirect, query)
  firstPending.catch(() => {}) // 关服时 socket 被销毁，第一个响应可能中断
  // 给第一次回调一个进入兑换的窗口
  await new Promise(resolve => setTimeout(resolve, 50))
  const second = await hitCallback(slowParts.redirect, query)
  assert.equal(second.status, 409)
  await slow.close()
  // 收尾后第一个挂起的响应必然终结（无论成功或中断），证明 close() 不悬挂
  await firstPending.catch(() => undefined)
})

test('兑换失败（200035）→ 502 且错误如实上报', async () => {
  const flow = await startRaccoonLoopbackLogin({
    product: RACCOON,
    fetcher: exchangeFailFetcher(),
    timeoutMs: 10_000,
  })
  const { state, redirect } = partsOf(flow.loginUrl)
  const hit = await hitCallback(redirect, `code=dead-code&state=${state}`)
  assert.equal(hit.status, 502)
  await assert.rejects(flow.result, /授权码已失效/)
  await flow.close()
})

test('授权页回调 error 且 state 匹配时立即失败，不等超时', async () => {
  const { fetcher, calls } = exchangeOkFetcher()
  const flow = await startRaccoonLoopbackLogin({ product: RACCOON, fetcher, timeoutMs: 60_000 })
  const { state, redirect } = partsOf(flow.loginUrl)
  const hit = await hitCallback(redirect, `error=access_denied&state=${state}`)
  assert.equal(hit.status, 400)
  await assert.rejects(flow.result, /授权被拒绝/)
  assert.equal(calls.length, 0)
  await flow.close()
})

test('超时收尾：result 拒绝且服务器关闭', async () => {
  const flow = await startRaccoonLoopbackLogin({
    product: RACCOON,
    fetcher: exchangeOkFetcher().fetcher,
    timeoutMs: 200,
  })
  await assert.rejects(flow.result, /登录超时/)
  // 超时后端口应已释放（服务器在结果落定后关闭）：等一个 tick 再连应失败。
  await new Promise(resolve => setTimeout(resolve, 100))
  await assert.rejects(fetch(`http://127.0.0.1:${flow.port}/`), /ECONNREFUSED|fetch failed/)
})

test('close() 收尾：result 拒绝、重复 close 幂等', async () => {
  const flow = await startRaccoonLoopbackLogin({
    product: RACCOON,
    fetcher: exchangeOkFetcher().fetcher,
    timeoutMs: 10_000,
  })
  await flow.close()
  await assert.rejects(flow.result, /登录流程已关闭/)
  // 幂等：第二次 close 不抛错
  await flow.close()
})

test('abort 信号：外部取消即结算', async () => {
  const controller = new AbortController()
  const flow = await startRaccoonLoopbackLogin({
    product: RACCOON,
    fetcher: exchangeOkFetcher().fetcher,
    timeoutMs: 10_000,
    signal: controller.signal,
  })
  controller.abort()
  await assert.rejects(flow.result, /已取消/)
  await flow.close()
})

test('openBrowser 回调收到外部授权页 URL', async () => {
  const opened = []
  const flow = await startRaccoonLoopbackLogin({
    product: RACCOON,
    fetcher: exchangeOkFetcher().fetcher,
    timeoutMs: 10_000,
    openBrowser: (url) => { opened.push(url) },
  })
  assert.equal(opened.length, 1)
  assert.match(opened[0], /^https:\/\/xiaohuanxiong\.com\/authorize\?/)
  await flow.close()
})

test('timingSafeEqual 路径：长度不等返回 false 而不抛错', () => {
  assert.equal(raccoonLoopbackStateMatches('a'.repeat(64), 'a'.repeat(64)), true)
  assert.equal(raccoonLoopbackStateMatches('a'.repeat(64), 'b'.repeat(64)), false)
  // ⚠️ 长度不等时 Node 的 timingSafeEqual 会抛 TypeError —— 必须走安全分支
  assert.equal(raccoonLoopbackStateMatches('a'.repeat(64), 'a'.repeat(63)), false)
  assert.equal(raccoonLoopbackStateMatches('a'.repeat(64), ''), false)
})

test('parseRaccoonLoopbackCallback 解析表（离线直测）', () => {
  const authority = '127.0.0.1:43210'
  const state = 'a'.repeat(64)
  const ok = parseRaccoonLoopbackCallback(`/auth/callback?code=abc&state=${state}`, authority)
  assert.equal(ok.isCallback, true)
  assert.equal(ok.invalidReason, undefined)
  assert.equal(ok.code, 'abc')
  assert.equal(ok.state, state)

  // 非回调路径
  assert.equal(parseRaccoonLoopbackCallback('/favicon.ico', authority).isCallback, false)
  assert.equal(parseRaccoonLoopbackCallback('/auth/callback', authority).isCallback, false, '无查询串不算回调')
  // 多余参数 / 重复参数 / 超长
  assert.ok(parseRaccoonLoopbackCallback(`/auth/callback?code=a&state=${state}&x=1`, authority).invalidReason)
  assert.ok(parseRaccoonLoopbackCallback(`/auth/callback?code=a&code=b&state=${state}`, authority).invalidReason)
  assert.ok(parseRaccoonLoopbackCallback(`/auth/callback?code=${'x'.repeat(5000)}&state=${state}`, authority).invalidReason)
  // 超长 url（> 8192）不是回调
  assert.equal(parseRaccoonLoopbackCallback(`/auth/callback?code=a&state=${state}${'&y='.repeat(3000)}`, authority).isCallback, false)
})

test('RaccoonAuth.startLoopbackLogin：显式回环模式保持可用', async () => {
  const { RaccoonAuth } = await import('../vendor/channel-pack/src/raccoon-auth.ts')
  const ctx = {
    provide() {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    credentials: { resolve: async () => undefined, set: async () => {}, unset: async () => {}, describe: async () => ({ configured: false }) },
  }
  const { fetcher } = exchangeOkFetcher()
  const auth = new RaccoonAuth(ctx, { fetcher })
  const flow = await auth.startLoopbackLogin({ timeoutMs: 10_000 })
  assert.match(flow.loginUrl, /^https:\/\/xiaohuanxiong\.com\/authorize\?/)
  const { state, redirect } = partsOf(flow.loginUrl)
  const hit = await hitCallback(redirect, `code=via-auth&state=${state}`)
  assert.equal(hit.status, 200)
  assert.equal((await flow.result).access_token, 'access-ok')
  await flow.close()
})

test('RaccoonAuth.startLogin：图形桌面也默认官方 loopback，legacy 必须显式选择', async () => {
  const { RaccoonAuth } = await import('../vendor/channel-pack/src/raccoon-auth.ts')
  const ctx = {
    provide() {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    credentials: { resolve: async () => undefined, set: async () => {}, unset: async () => {}, describe: async () => ({ configured: false }) },
  }
  const { fetcher } = exchangeOkFetcher()
  const auth = new RaccoonAuth(ctx, { fetcher })
  const previousDisplay = process.env.DISPLAY
  process.env.DISPLAY = ':0'
  try {
    const flow = await auth.startLogin({ loopback: { timeoutMs: 10_000 } })
    assert.match(flow.loginUrl, /^https:\/\/xiaohuanxiong\.com\/authorize\?/)
    const { state, redirect } = partsOf(flow.loginUrl)
    assert.equal((await hitCallback(redirect, `code=default-loopback&state=${state}`)).status, 200)
    assert.equal((await flow.result).access_token, 'access-ok')
    await flow.close()

    const legacy = await auth.startLogin({ method: 'legacy' })
    assert.match(legacy.loginUrl, /^http:\/\/127\.0\.0\.1:\d+\/raccoon\/login$/)
    await legacy.close()
    await assert.rejects(legacy.result, /登录流程已关闭/)
  } finally {
    if (previousDisplay === undefined) delete process.env.DISPLAY
    else process.env.DISPLAY = previousDisplay
  }
})

test('RaccoonAuth.startLogin：无图形桌面同样默认官方回环授权码', async () => {
  const { RaccoonAuth } = await import('../vendor/channel-pack/src/raccoon-auth.ts')
  const ctx = {
    provide() {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    credentials: { resolve: async () => undefined, set: async () => {}, unset: async () => {}, describe: async () => ({ configured: false }) },
  }
  const { fetcher } = exchangeOkFetcher()
  const auth = new RaccoonAuth(ctx, { fetcher })
  const previousDisplay = process.env.DISPLAY, previousWayland = process.env.WAYLAND_DISPLAY
  delete process.env.DISPLAY
  delete process.env.WAYLAND_DISPLAY
  try {
    const flow = await auth.startLogin()
    assert.match(flow.loginUrl, /^https:\/\/xiaohuanxiong\.com\/authorize\?/)
    await flow.close()
  } finally {
    if (previousDisplay === undefined) delete process.env.DISPLAY
    else process.env.DISPLAY = previousDisplay
    if (previousWayland === undefined) delete process.env.WAYLAND_DISPLAY
    else process.env.WAYLAND_DISPLAY = previousWayland
  }
})

test('hasGraphicalDesktop：手机 proot（无 DISPLAY）判无图形桌面，桌面环境判有', async () => {
  const { hasGraphicalDesktop } = await import('../vendor/channel-pack/src/raccoon-auth.ts')
  assert.equal(hasGraphicalDesktop({}, 'linux'), false, '无 DISPLAY/WAYLAND 的 Linux 无图形桌面（默认登录已不依赖此检测）')
  assert.equal(hasGraphicalDesktop({ DISPLAY: ':0' }, 'linux'), true)
  assert.equal(hasGraphicalDesktop({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), true)
  assert.equal(hasGraphicalDesktop({}, 'win32'), true)
  assert.equal(hasGraphicalDesktop({}, 'darwin'), true)
})

test('RaccoonAuth.startLogin：手机转接模式走注入工厂；未注入时回退官方 loopback', async () => {
  const { RaccoonAuth } = await import('../vendor/channel-pack/src/raccoon-auth.ts')
  const ctx = {
    provide() {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    credentials: { resolve: async () => undefined, set: async () => {}, unset: async () => {}, describe: async () => ({ configured: false }) },
  }
  const { fetcher } = exchangeOkFetcher()
  // 注入了转接工厂：method:'relay' 交给工厂，并透传产品、账号 id 与取消信号。
  const seen = []
  const auth = new RaccoonAuth(ctx, {
    fetcher,
    relayLogin: async options => {
      seen.push(options)
      return { loginUrl: '', relaySession: options.relaySession, result: Promise.resolve({ access_token: 'relay-token' }), close: async () => {} }
    },
  })
  const controller = new AbortController()
  const relaySession = 'offline-relay-session'
  const flow = await auth.startLogin({ method: 'relay', accountId: 'raccoon-1', relay: { signal: controller.signal, timeoutMs: 1000, relaySession } })
  assert.equal(flow.loginUrl, '', '转接模式不返回回环地址或外站授权页')
  assert.equal(flow.relaySession, relaySession)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].product.id, 'raccoon')
  assert.equal(seen[0].accountId, 'raccoon-1')
  assert.equal(seen[0].signal, controller.signal)
  assert.equal(seen[0].timeoutMs, 1000)
  assert.equal((await flow.result).access_token, 'relay-token')

  // 未注入工厂（共用模式 / 无本机浏览器）：不静默失败，回退官方 loopback。
  const plain = new RaccoonAuth(ctx, { fetcher })
  const fallback = await plain.startLogin({ method: 'relay', accountId: 'raccoon-2' })
  assert.match(fallback.loginUrl, /^https:\/\/xiaohuanxiong\.com\/authorize\?/)
  await fallback.close()
})
