import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { downloadMediaBytes } from '../lib/media-download.js'
import { registerUnifiedImageTool } from '../lib/image-tools.js'
import { __resetImageProviders, listUsableImageProviders, registerImageProvider } from '../lib/image-registry.js'
import { VENDOR_SLOT_ORDER } from '../lib/pack-slots.js'
import {
  TRAE_IMAGE_DOWNLOAD_HOSTS, TRAE_IMAGE_FAILURE, TRAE_IMAGE_MAX_DOWNLOAD_BYTES, TRAE_IMAGE_MAX_PIXELS,
  TRAE_IMAGE_MIN_PIXELS, TRAE_IMAGE_MODEL, TRAE_IMAGE_RATIOS, TRAE_IMAGE_SIZES, TRAE_RESOURCE_URL_PATH,
  TRAE_TEXT_TO_IMAGE_PATH, buildTraeImageBody, buildTraeResourceUrlBody, createTraeImageProvider,
  parseTraeImageCreated, signedTraeResourceUrl, traeImageSizeOf,
} from '../lib/media-providers/trae.js'

// TRAE 账号绑定文生图（P2-0 离线骨架）。全部用社区实测的请求 / 应答形状做离线夹具：
// 不访问网络、不调用付费接口、不读取真实凭据。能力位在真实探针前保持关闭（缺省 isEnabled 为 false）。

const root = fileURLToPath(new URL('..', import.meta.url))
const kernel = new URL('./kernel.mjs', import.meta.url).href
// 宿主包（@deepseek-ai/*）换成最小契约桩，其余模块保持真实实现。
registerHooks({ resolve(id, context, next) { return id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, context) } })

/** 把 TypeScript 源码打包成一份独立模块（与 credential-refresh-safety 用例同一办法）。 */
async function bundleTs(key, exports) {
  const { outputFiles } = await build({
    stdin: {
      contents: Object.entries(exports).map(([from, names]) => `export { ${names.join(', ')} } from './${from}'`).join('\n'),
      resolveDir: root, sourcefile: `${key}-entry.ts`, loader: 'ts',
    },
    bundle: true, write: false, platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'],
  })
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)
}
// 发送器与挂载都只在 TypeScript 源码里；与凭据续期安全用例同一办法，打包成独立模块后导入。
const { AccountPool, withAccountCredentialContext, TRAE, createTraeMediaSender, mountTrae } = await bundleTs('trae-media', {
  './vendor/channel-pack/src/account-pool.ts': ['AccountPool', 'withAccountCredentialContext'],
  './vendor/channel-pack/src/trae-product.ts': ['TRAE'],
  './src/backend/providers/trae-media.ts': ['createTraeMediaSender'],
  './src/backend/providers/trae.ts': ['mountTrae'],
})

/* --------------------------------- 夹具 --------------------------------- */

const URI = 'tos-cn-i-fixture/cn/1000000001/gen_image/1790000000_ab12cd_jpeg_1920x1920'
// 签名地址带签名参数：任何面向用户的文案都不得回显它。
const SIGNED = 'https://cdn.fixture.invalid/gen/ab.jpeg?x-expires=1790003600&Signature=SECRET-SIGNATURE-123'
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)])
// 共享执行器交给钩子的参数：`{ model, size, ratio, prompt }`（参考图只以 data URI 放在 images 里）。
const PARAMS = { model: TRAE_IMAGE_MODEL, size: '2K', ratio: '1:1', prompt: '一只在阳台晒太阳的猫' }
const IMAGE_SIZE = '2048x2048'
const { INVALID_ARGS, NO_ACCOUNT, ACCOUNT_UNAVAILABLE, DOWNLOAD_NOT_CONFIGURED, ACCOUNT_CHANGED, AUTH, REJECTED, RATE_LIMIT, UPSTREAM, SUBMISSION_UNKNOWN, IMAGE_UNAVAILABLE } = TRAE_IMAGE_FAILURE
const withCode = code => error => error?.code === code
// 下载白名单留空时的默认行为另有专门用例；其余用例都显式配置一个可信下载主机。
const TRUSTED = { UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS: 'cdn.fixture.invalid' }
const traeProvider = (options = {}) => createTraeImageProvider({ env: TRUSTED, ...options })
const json = (status, value) => ({ ok: status >= 200 && status < 300, status, body: typeof value === 'string' ? value : JSON.stringify(value) })
const CREATED = json(200, { message: 'success', uri: URI })
// 不可信输入的「金丝雀」：上游正文、内部异常原文、签名地址的各个部分、对象 key 里的账号标识。
const CANARY = 'UPSTREAM-CANARY-7f3a'
const CANARIES = [CANARY, 'tok-CANARY', 'SECRET-SIGNATURE-123', 'x-expires', 'cdn.fixture.invalid', '1000000001', 'gen_image']
/**
 * 断言失败文案**逐字等于**本模块的固定文案：`code` 取自固定分类，异常对象上只有 `code`，
 * 文案里没有任何金丝雀（上游正文、签名地址、对象 key、异常原文）。
 */
function rejectsFixed(run, code, message, label) {
  return assert.rejects(run, error => {
    assert.equal(error?.code, code, `${label}: code`)
    assert.equal(error?.message, message, `${label}: 文案`)
    assert.deepEqual(Object.keys(error), ['code'], `${label}: 异常对象携带了额外字段`)
    for (const canary of CANARIES) assert.equal(message.includes(canary), false, `${label}: 固定文案本身含金丝雀`)
    return true
  }, label)
}
const RESOLVED = json(200, { url_map: { [URI]: SIGNED } })

/** 假的账号发送器：记录每次绑定与出站。只有 post，没有 get。 */
function fakeSender({ accounts = ['acc-1'], replies = {}, bindError } = {}) {
  const binds = []
  const calls = []
  const sender = {
    async bind(accountId) {
      binds.push(accountId ?? null)
      if (bindError) throw bindError
      const id = accountId === undefined ? accounts[0] : accounts.includes(accountId) ? accountId : undefined
      if (id === undefined) return null
      return {
        accountId: id,
        async post(path, body, signal) {
          const record = { accountId: id, path, body: JSON.parse(JSON.stringify(body)), signal }
          calls.push(record)
          const reply = replies[path]
          if (reply instanceof Error) throw reply
          return reply ?? (path === TRAE_TEXT_TO_IMAGE_PATH ? CREATED : RESOLVED)
        },
      }
    },
  }
  return { sender, binds, calls }
}
function fakeDownload(result = { bytes: JPEG, mediaType: 'image/jpeg' }) {
  const calls = []
  const download = async arg => { calls.push(arg); if (result instanceof Error) throw result; return result }
  return { download, calls }
}
function entryOf(id, credentialRef, extra = {}) {
  return { id, provider: 'trae', credentialRef, nickname: id, enabled: true, createdAt: 1, refreshable: true, ...extra }
}
function traeCredential(token, extra = {}) {
  return {
    access_token: token, refresh_token: `${token}-refresh`, expires_at: String(Date.now() + 3_600_000),
    uid: `${token}-uid`, machine_id: `${token}-machine`, device_id: '123456789012345', ...extra,
  }
}
function credentialStore(initial) {
  const values = new Map(Object.entries(initial))
  return {
    values,
    async resolve(ref) { const value = values.get(ref); return value === undefined ? undefined : { value } },
    async describe() { return { source: 'fixture' } },
    async set(ref, value) { values.set(ref, value) },
    async unset(ref) { values.delete(ref) },
  }
}
/** 真实账号池 + 假的凭据存储；`records` 是「账号 id → 凭据」，`order` 决定池内顺序。 */
function pooled(records, order = Object.keys(records)) {
  const accounts = order.map(id => entryOf(id, `REF_${id}`))
  const credentials = credentialStore(Object.fromEntries(accounts.map(account => [account.credentialRef, JSON.stringify(records[account.id])])))
  const state = { accounts, disabledModels: {}, providerEnabled: { trae: true } }
  const services = { credentials, settings: { register: () => ({ get: () => structuredClone(state), replace: async () => {} }) } }
  const warnings = []
  const ctx = {
    ...services, warnings, llm: { registerAdapter() {} },
    logger: { info() {}, debug() {}, error() {}, warn(message) { warnings.push(String(message)) } },
    get: key => services[key], provide(key, value) { services[key] = value }, effect: fn => fn(),
  }
  return { pool: new AccountPool(ctx), ctx, credentials }
}
function providerContext(pool, ctx) {
  return {
    ctx, pool,
    accountForRefresh: async (provider, id) => {
      if (id === undefined) return pool.getAvailableAccount(provider, '')
      const account = pool.findAccount(id)
      if (account === undefined) throw new Error(`${provider}: 当前请求的账号已移除`)
      return { entry: account }
    },
    throwIfAllAccountsRateLimited() {}, catalogFile: () => undefined,
    readImage: async () => undefined, readImageRequest: async () => undefined,
  }
}
/** 假的认证服务：默认回一份绑定同一租约的新凭据（真实路径的 CAS 回写由既有用例覆盖）。 */
function fakeAuth(credentials, renew) {
  const refreshes = []
  return {
    refreshes,
    refresh: async () => assert.fail('媒体请求不得回退到默认凭据续期'),
    async refreshAccountCredential(ref, _pool, id, generation) {
      refreshes.push([ref, id, generation])
      if (renew) return renew(ref, id, generation)
      const previous = JSON.parse(credentials.values.get(ref))
      const refreshed = { ...previous, access_token: `${previous.access_token}-new`, expires_at: String(Date.now() + 3_600_000) }
      credentials.values.set(ref, JSON.stringify(refreshed))
      return withAccountCredentialContext(refreshed, { accountId: id, credentialRef: ref, generation })
    },
  }
}
function recordingFetch(responder) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const call = {
      url: String(url), method: init.method, redirect: init.redirect, credentials: init.credentials ?? null, body: init.body, signal: init.signal ?? null,
      headers: new Headers(init.headers),
    }
    calls.push(call)
    const reply = responder ? responder(call, calls) : new Response('{"message":"success"}', { status: 200 })
    if (reply instanceof Error) throw reply
    return reply
  }
  return { fetchImpl, calls }
}

/* ------------------------------ 纯协议与条目 ------------------------------ */

test('TRAE 图像条目：只声明文生图模型，下载白名单留空（fail-closed），缺省不可用', async () => {
  assert.equal(TRAE_IMAGE_MODEL, 'seedream_5')
  assert.deepEqual([...TRAE_IMAGE_SIZES], ['2K', '3K', '4K'])
  assert.deepEqual([...TRAE_IMAGE_RATIOS], ['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2', '21:9'])
  assert.deepEqual([...TRAE_IMAGE_DOWNLOAD_HOSTS], [], '签名下载域未经探针，不得猜测或使用通配')
  assert.throws(() => createTraeImageProvider({}), /声明无效/)
  assert.throws(() => createTraeImageProvider({ sender: {}, download: fakeDownload().download }), /声明无效/)

  const { download } = fakeDownload()
  const { sender, binds } = fakeSender()
  const entry = traeProvider({ sender, download, title: 'TRAE (字节)' })
  assert.equal(Object.isFrozen(entry), true)
  assert.equal(Object.isFrozen(entry.image), true)
  assert.equal(entry.id, 'trae')
  assert.equal(entry.title, 'TRAE (字节)')
  assert.equal(traeProvider({ sender, download }).title, 'TRAE')
  // 账号绑定条目没有 request：可用性由 resolveContext 判定，出站由 execute 负责。
  assert.equal(entry.image.request, undefined)
  assert.equal(typeof entry.image.execute, 'function')
  assert.equal(typeof entry.resolveContext, 'function')
  assert.deepEqual(entry.image.models, ['seedream_5'])
  assert.deepEqual(entry.image.sizes, TRAE_IMAGE_SIZES)
  assert.deepEqual(entry.image.ratios, TRAE_IMAGE_RATIOS)
  // 能力位保持关闭：宿主没有给出启用判定时恒不可用，且只认布尔 true。
  assert.equal(entry.isEnabled(), false)
  assert.equal(traeProvider({ sender, download, isEnabled: () => 'yes' }).isEnabled(), false)
  assert.equal(traeProvider({ sender, download, isEnabled: () => true }).isEnabled(), true)
  // 可用性判据返回稳定账号身份；没有可用账号返回 null。
  assert.deepEqual(await entry.resolveContext(), { id: 'acc-1' })
  assert.deepEqual(binds, [null])
  assert.equal(await traeProvider({ sender: fakeSender({ accounts: [] }).sender, download }).resolveContext(), null)
})

test('请求体形状：创建请求只有 prompt 与 image_size，地址解析只有 uri_list', async () => {
  assert.deepEqual(buildTraeImageBody({ prompt: '  一只猫  ', size: '2K', ratio: '1:1' }), { prompt: '一只猫', image_size: IMAGE_SIZE })
  assert.deepEqual(Object.keys(buildTraeImageBody({ prompt: '猫', size: '3K', ratio: '16:9' })), ['prompt', 'image_size'])
  assert.deepEqual(buildTraeResourceUrlBody(`  ${URI}  `), { uri_list: [URI] })
  assert.deepEqual(Object.keys(buildTraeResourceUrlBody(URI)), ['uri_list'])
  for (const bad of ['', '   ', 'x'.repeat(8001)]) {
    assert.throws(() => buildTraeImageBody({ prompt: bad }), withCode(INVALID_ARGS), JSON.stringify(bad.slice(0, 8)))
  }
  assert.throws(() => buildTraeResourceUrlBody('  '), withCode(INVALID_ARGS))

  // 执行器传来的 model，以及任何上游会拒绝的已知字段，都不得进入请求体。
  const { sender, calls } = fakeSender()
  const entry = traeProvider({ sender, download: fakeDownload().download, isEnabled: () => true })
  await entry.image.execute({
    ...PARAMS, mode_type: 'chat', request_type: 'x', chat_mode: 'y', session_id: 'z', access_type: 'native', image_urls: ['u'], watermark: false,
  }, [], {})
  assert.deepEqual(calls[0].body, { prompt: PARAMS.prompt, image_size: IMAGE_SIZE })
  assert.deepEqual(Object.keys(calls[0].body), ['prompt', 'image_size'])
  assert.deepEqual(calls[1].body, { uri_list: [URI] })
})

test('像素区间：档位换算落在上游允许的总像素区间内，过小的组合在本地拒绝', () => {
  const size = (tier, ratio) => { const { width, height } = traeImageSizeOf(tier, ratio); return `${width}x${height}` }
  assert.equal(size('2K', '1:1'), '2048x2048')
  assert.equal(size('3K', '1:1'), '3072x3072')
  assert.equal(size('3K', '16:9'), '3072x1728')
  assert.equal(size('3K', '3:4'), '2304x3072')
  assert.equal(size('4K', '16:9'), '4096x2304')
  assert.equal(size('4K', '9:16'), '2304x4096')
  assert.equal(size('4K', '21:9'), '4096x1760')
  // 区间两端都是闭区间：上游最小值恰为缺省尺寸 1920x1920，最大值恰为 4096x4096。
  assert.equal(1920 * 1920, TRAE_IMAGE_MIN_PIXELS)
  assert.equal(4096 * 4096, TRAE_IMAGE_MAX_PIXELS)
  assert.deepEqual(traeImageSizeOf('4K', '1:1'), { width: 4096, height: 4096 })
  const rejected = []
  for (const tier of TRAE_IMAGE_SIZES) {
    for (const ratio of TRAE_IMAGE_RATIOS) {
      try {
        const { width, height } = traeImageSizeOf(tier, ratio)
        const pixels = width * height
        assert.ok(pixels >= TRAE_IMAGE_MIN_PIXELS && pixels <= TRAE_IMAGE_MAX_PIXELS, `${tier} ${ratio} → ${width}x${height}`)
        assert.equal(width % 32, 0); assert.equal(height % 32, 0)
      } catch (error) {
        assert.equal(error.code, INVALID_ARGS, `${tier} ${ratio}`)
        rejected.push(`${tier} ${ratio}`)
      }
    }
  }
  // 2K 的非方形组合低于上游最小像素：提示换档位，不拿注定被拒的尺寸去打扰上游。
  assert.deepEqual(rejected, ['2K 3:4', '2K 4:3', '2K 16:9', '2K 9:16', '2K 2:3', '2K 3:2', '2K 21:9'])
  assert.throws(() => traeImageSizeOf('2K', '16:9'), error => error.code === INVALID_ARGS && /2K 16:9/.test(error.message) && /分辨率档位/.test(error.message))
  for (const [tier, ratio] of [['1K', '1:1'], ['5K', '1:1'], ['2k', '1:1'], ['2K', '1:1:1'], ['2K', 'auto'], ['2K', '1:0'], ['2K', 1], ['2K', ''], ['2K', ' 1:1'], [undefined, 'auto'], [null, '1:1']]) {
    assert.throws(() => traeImageSizeOf(tier, ratio), withCode(INVALID_ARGS), `${tier} ${ratio}`)
  }
  // 省略档位与比例时取首个档位（2K）与首个比例（1:1）。
  assert.deepEqual(traeImageSizeOf(), { width: 2048, height: 2048 })
})

test('像素区间校验发生在绑定账号之前：被拒的请求不解析账号、不出站', async () => {
  const { sender, binds, calls } = fakeSender()
  const { download, calls: downloads } = fakeDownload()
  const entry = traeProvider({ sender, download, isEnabled: () => true })
  await assert.rejects(() => entry.image.execute({ ...PARAMS, ratio: '16:9' }, [], {}), withCode(INVALID_ARGS))
  assert.deepEqual(binds, [])
  assert.deepEqual(calls, [])
  assert.deepEqual(downloads, [])
})

test('应答解析：扁平成功 / 业务错误码 / 空地址表', () => {
  assert.deepEqual(parseTraeImageCreated({ message: 'success', uri: URI }), { uri: URI })
  assert.deepEqual(parseTraeImageCreated({ message: 'success', uri: ` ${URI} `, credit: 8.8 }), { uri: URI, credits: 8.8 })
  assert.deepEqual(parseTraeImageCreated({ uri: URI, usage: { credit: 3 } }), { uri: URI, credits: 3 })
  // 上游不回传扣费数字时不编造；不是非负有限数的值不采信。
  assert.deepEqual(parseTraeImageCreated({ uri: URI, credit: '8.8' }), { uri: URI })
  assert.deepEqual(parseTraeImageCreated({ uri: URI, credit: -1 }), { uri: URI })
  const createdError = json => { try { parseTraeImageCreated(json); return null } catch (error) { return error } }
  // 业务失败：固定文案加白名单后的错误码（只认 1 至 6 位数字）；上游文案不进入异常。
  const failed = 'TRAE 图片生成失败（上游错误码 3003）。没有自动重试。'
  assert.equal(createdError({ code: 3003, message: 'image size invalid' }).message, failed)
  assert.equal(createdError({ code: ' 3003 ', message: CANARY }).message, failed)
  assert.equal(createdError({ code: 3003, message: CANARY }).code, UPSTREAM)
  for (const code of ['<script>', 'sk-SECRET-0123456789', 30031234567, -1, 1.5, true, {}, [], '', '3003;x', NaN, CANARY]) {
    const error = createdError({ code, message: CANARY })
    assert.equal(error.code, UPSTREAM, `code=${String(code)}`)
    assert.equal(error.message, 'TRAE 图片生成失败（上游错误码未知）。没有自动重试。', `code=${String(code)}`)
    assert.deepEqual(Object.keys(error), ['code'])
  }
  const unconfirmed = 'TRAE 已受理图片请求，但没有返回图片地址，图片可能已经生成并扣费。请先在 TRAE 额度面板确认，不要立即重试。'
  for (const bad of [null, {}, { message: CANARY }, { code: 0 }, { code: '0' }, 'text']) {
    const error = createdError(bad)
    assert.equal(error.code, SUBMISSION_UNKNOWN, JSON.stringify(bad))
    assert.equal(error.message, unconfirmed, JSON.stringify(bad))
  }

  assert.equal(signedTraeResourceUrl({ url_map: { [URI]: SIGNED } }, URI), SIGNED)
  const missing = '图片已生成，TRAE 积分可能已扣除，但没能取回图片：上游没有给出这张图片的下载地址'
  const notRetrieved = '。为避免重复扣费，没有自动重试。'
  for (const bad of [null, {}, { url_map: [] }, { url_map: { [URI]: 42 } }, { url_map: { [URI]: `  ` } }, { message: CANARY }]) {
    assert.throws(() => signedTraeResourceUrl(bad, URI), error =>
      error.code === IMAGE_UNAVAILABLE && error.message === missing + notRetrieved, JSON.stringify(bad))
  }
  assert.throws(() => signedTraeResourceUrl({ code: 1001, message: `denied token=SECRET-TOKEN-9876 ${CANARY}` }, URI), error =>
    error.code === IMAGE_UNAVAILABLE && error.message === `${missing}（上游错误码 1001）${notRetrieved}`)
  assert.throws(() => signedTraeResourceUrl({ code: CANARY }, URI), error =>
    error.code === IMAGE_UNAVAILABLE && error.message === `${missing}（上游错误码未知）${notRetrieved}`)
})

/* -------------------------------- 三步编排 -------------------------------- */

test('三步编排：生成 → 解析签名地址 → 无凭据下载；带鉴权的出站只有两次 POST', async () => {
  const { sender, calls, binds } = fakeSender()
  const { download, calls: downloads } = fakeDownload()
  const entry = traeProvider({ sender, download, isEnabled: () => true, fetchImpl: 'fetch-stub', env: { ENV: '1', ...TRUSTED } })
  const controller = new AbortController()
  const result = await entry.image.execute(PARAMS, [], { signal: controller.signal })
  assert.deepEqual(Object.keys(result).sort(), ['bytes', 'mediaType'], '上游不回传扣费数字时不编造 usage')
  assert.deepEqual({ bytes: Buffer.from(result.bytes), mediaType: result.mediaType }, { bytes: JPEG, mediaType: 'image/jpeg' })
  assert.deepEqual(binds, [null])

  assert.deepEqual(calls.map(call => call.path), [TRAE_TEXT_TO_IMAGE_PATH, TRAE_RESOURCE_URL_PATH])
  assert.ok(calls.every(call => call.accountId === 'acc-1' && call.signal === controller.signal), '三步用同一个账号与同一个取消信号')
  assert.deepEqual(calls[0].body, { prompt: PARAMS.prompt, image_size: IMAGE_SIZE })
  assert.deepEqual(calls[1].body, { uri_list: [URI] })
  // 下载不经过账号发送器：签名地址只交给无凭据的字节下载器，下载参数里没有任何头部或账号信息。
  assert.equal(downloads.length, 1)
  assert.equal(calls.some(call => JSON.stringify(call).includes('cdn.fixture.invalid')), false, '签名地址不得进入带鉴权的发送器')
  assert.deepEqual(downloads[0], {
    url: SIGNED, allowedHosts: TRAE_IMAGE_DOWNLOAD_HOSTS, maxBytes: TRAE_IMAGE_MAX_DOWNLOAD_BYTES,
    validate: 'image', signal: controller.signal, fetchImpl: 'fetch-stub', env: { ENV: '1', ...TRUSTED },
  })
  assert.equal(TRAE_IMAGE_MAX_DOWNLOAD_BYTES, 40 * 1024 * 1024)

  // 上游回传扣费数字时才带 usage。
  const billed = traeProvider({
    sender: fakeSender({ replies: { [TRAE_TEXT_TO_IMAGE_PATH]: json(200, { message: 'success', uri: URI, credit: 8.8 }) } }).sender,
    download, isEnabled: () => true,
  })
  assert.deepEqual(await billed.image.execute(PARAMS, [], {}), { bytes: JPEG, mediaType: 'image/jpeg', usage: { credits: 8.8 } })
})

test('GET 陷阱：每次生成只命中一次创建路径，绝不向带鉴权的发送器请求 GET', async () => {
  const { sender, calls } = fakeSender({ replies: { [TRAE_RESOURCE_URL_PATH]: json(401, '') } })
  const entry = traeProvider({ sender, download: fakeDownload().download, isEnabled: () => true })
  await assert.rejects(() => entry.image.execute(PARAMS, [], {}), withCode(IMAGE_UNAVAILABLE))
  // 取图失败之后既不重新生成、也不重新解析：重试等于再买一张。
  assert.equal(calls.filter(call => call.path === TRAE_TEXT_TO_IMAGE_PATH).length, 1)
  assert.equal(calls.filter(call => call.path === TRAE_RESOURCE_URL_PATH).length, 1)
  // 发送器与绑定对象在结构上只有 post：没有可被误用来「取图」的 GET。
  assert.deepEqual(Object.keys(sender), ['bind'])
  const binding = await sender.bind()
  assert.deepEqual(Object.keys(binding), ['accountId', 'post'])
})

test('参考图在本地拒绝：改图没有已验证的上传通路，不绑定账号、不出站', async () => {
  for (const images of [['data:image/png;base64,iVBORw0KGgo='], ['data:image/jpeg;base64,/9j/', 'data:image/webp;base64,UklGR']]) {
    const { sender, binds, calls } = fakeSender()
    const { download, calls: downloads } = fakeDownload()
    const entry = traeProvider({ sender, download, isEnabled: () => true })
    await assert.rejects(() => entry.image.execute(PARAMS, images, {}), error => error.code === INVALID_ARGS && /不支持参考图/.test(error.message))
    assert.deepEqual(binds, []); assert.deepEqual(calls, []); assert.deepEqual(downloads, [])
  }
  // 模型不是上游固定的那一个：同样是本地参数错误。
  const { sender, binds } = fakeSender()
  const entry = traeProvider({ sender, download: fakeDownload().download, isEnabled: () => true })
  await assert.rejects(() => entry.image.execute({ ...PARAMS, model: 'seedream_4' }, [], {}), withCode(INVALID_ARGS))
  assert.deepEqual(binds, [])
})

test('失败分类（生成阶段）：被拒的请求只发送一次，不重发、不换号，文案只有固定文字', async () => {
  const panel = '请先在 TRAE 额度面板确认，不要立即重试。'
  const cases = [
    [json(401, CANARY), REJECTED, 'TRAE 拒绝了本次图片请求（HTTP 401），图片没有生成。'],
    [json(403, CANARY), REJECTED, 'TRAE 拒绝了本次图片请求（HTTP 403），图片没有生成。'],
    [json(429, CANARY), RATE_LIMIT, 'TRAE 图片生成被限流（HTTP 429），图片没有生成；没有切换账号。'],
    [json(500, CANARY), UPSTREAM, 'TRAE 图片生成失败（HTTP 500）。'],
    [{ ok: false, status: CANARY, body: CANARY }, UPSTREAM, 'TRAE 图片生成失败（HTTP 状态未知）。'],
    [json(200, { code: 3003, message: `image size invalid ${CANARY}` }), UPSTREAM, 'TRAE 图片生成失败（上游错误码 3003）。没有自动重试。'],
    [json(200, { code: `ERR-${CANARY}`, message: CANARY }), UPSTREAM, 'TRAE 图片生成失败（上游错误码未知）。没有自动重试。'],
    [json(200, { message: CANARY }), SUBMISSION_UNKNOWN, `TRAE 已受理图片请求，但没有返回图片地址，图片可能已经生成并扣费。${panel}`],
    [json(200, `<html>${CANARY}</html>`), SUBMISSION_UNKNOWN, `TRAE 返回了无法识别的应答，图片可能已经生成并扣费。${panel}`],
    [new Error(`socket hang up ${CANARY}`), SUBMISSION_UNKNOWN, `TRAE 图片请求没有得到应答，图片可能已经生成并扣费。${panel}`],
  ]
  for (const [reply, expected, message] of cases) {
    const { sender, calls } = fakeSender({ accounts: ['acc-1', 'acc-2'], replies: { [TRAE_TEXT_TO_IMAGE_PATH]: reply } })
    const { download, calls: downloads } = fakeDownload()
    const entry = traeProvider({ sender, download, isEnabled: () => true })
    await rejectsFixed(() => entry.image.execute(PARAMS, [], {}), expected, message, JSON.stringify(reply?.body ?? reply?.message ?? reply?.status))
    assert.equal(calls.length, 1, '生成请求出站后不重发')
    assert.equal(calls[0].accountId, 'acc-1', '失败后不切换账号')
    assert.deepEqual(downloads, [])
  }
  // 发送器在出站前中止（账号变化 / 续期失败）：按 code 换成本模块的固定文案，不转发发送器的异常原文。
  for (const [code, message] of [
    [ACCOUNT_CHANGED, 'TRAE 账号在请求发出前被移除、重新添加或停用，本次图片请求没有发送。'],
    ['AUTH', 'TRAE 登录已过期且续期失败，本次图片请求没有发送。请重新登录该账号后再试。'],
  ]) {
    const { sender, calls } = fakeSender({ replies: { [TRAE_TEXT_TO_IMAGE_PATH]: Object.assign(new Error(`${CANARY} ${SIGNED}`), { code }) } })
    const entry = traeProvider({ sender, download: fakeDownload().download, isEnabled: () => true })
    await rejectsFixed(() => entry.image.execute(PARAMS, [], {}), code, message, code)
    assert.equal(calls.length, 1)
  }
  // 发送器的其它异常（带着别的 code 或上游正文）：请求可能已经发出，按结果不明报告。
  const unknown = fakeSender({ replies: { [TRAE_TEXT_TO_IMAGE_PATH]: Object.assign(new Error(CANARY), { code: 'TRANSPORT' }) } })
  await rejectsFixed(() => traeProvider({ sender: unknown.sender, download: fakeDownload().download, isEnabled: () => true }).image.execute(PARAMS, [], {}),
    SUBMISSION_UNKNOWN, `TRAE 图片请求没有得到应答，图片可能已经生成并扣费。${panel}`, 'transport')
  // 没有可用账号：不发送任何请求。
  const idle = fakeSender({ accounts: [] })
  await rejectsFixed(() => traeProvider({ sender: idle.sender, download: fakeDownload().download, isEnabled: () => true }).image.execute(PARAMS, [], {}),
    NO_ACCOUNT, '没有可用于图片生成的 TRAE 账号：请先登录，或为需要重新授权的账号重新授权。', 'idle')
  assert.deepEqual(idle.calls, [])
  // 读取账号状态时出错（发送器绑定阶段抛错）：同样没有发送请求，异常原文不进入文案。
  const broken = fakeSender({ bindError: new Error(`credential store failure ref=UNIFIED_ROUTER_TRAE_ACCOUNT ${CANARY}`) })
  const brokenEntry = traeProvider({ sender: broken.sender, download: fakeDownload().download, isEnabled: () => true })
  await rejectsFixed(() => brokenEntry.image.execute(PARAMS, [], {}), ACCOUNT_UNAVAILABLE,
    '无法确认可用于图片生成的 TRAE 账号，本次图片请求没有发送。请稍后重试。', 'bind')
  assert.equal(await brokenEntry.resolveContext(), null)
  assert.deepEqual(broken.calls, [])
})

test('失败分类（取图阶段）：图片已生成，一律归为取不回字节并提示可能已扣费，不重试', async () => {
  const prefix = '图片已生成，TRAE 积分可能已扣除，但没能取回图片：'
  const suffix = '。为避免重复扣费，没有自动重试。'
  const run = async (reply, label) => {
    const { sender, calls } = fakeSender({ replies: { [TRAE_RESOURCE_URL_PATH]: reply } })
    const { download, calls: downloads } = fakeDownload()
    const entry = traeProvider({ sender, download, isEnabled: () => true })
    return { calls, downloads, rejection: rejectsFixed(() => entry.image.execute(PARAMS, [], {}), IMAGE_UNAVAILABLE, prefix + label + suffix, label) }
  }
  for (const [reply, reason] of [
    [json(401, CANARY), '解析下载地址失败（HTTP 401）'],
    [json(500, CANARY), '解析下载地址失败（HTTP 500）'],
    [{ ok: false, status: CANARY, body: CANARY }, '解析下载地址失败'],
    [json(200, { url_map: {} }), '上游没有给出这张图片的下载地址'],
    [json(200, { code: 1001, message: CANARY, url_map: {} }), '上游没有给出这张图片的下载地址（上游错误码 1001）'],
    [json(200, { code: CANARY, message: CANARY }), '上游没有给出这张图片的下载地址（上游错误码未知）'],
    [json(200, `<html>${CANARY}</html>`), '解析下载地址的应答无法识别'],
    // 取图阶段的 401 不再是「凭据被拒」：图已生成、积分已扣，不能引导用户去重新登录。
    [Object.assign(new Error(`${CANARY} ${SIGNED}`), { code: 'AUTH' }), '解析下载地址的请求没有完成'],
    [Object.assign(new Error(CANARY), { code: ACCOUNT_CHANGED }), '解析下载地址的请求没有完成'],
    [new Error(CANARY), '解析下载地址的请求没有完成'],
  ]) {
    const { calls, downloads, rejection } = await run(reply, reason)
    await rejection
    assert.equal(calls.length, 2, '不重新生成，也不重新解析')
    assert.deepEqual(downloads, [])
  }
  // 下载失败：只读取整数 HTTP 状态，下载器的异常原文不进入文案。
  for (const [failed, reason] of [
    [new Error(`下载来源不在受信任主机白名单内 ${SIGNED}`), '下载图片字节失败'],
    [Object.assign(new Error(`${CANARY} ${SIGNED}`), { status: 403 }), '下载图片字节失败（HTTP 403）'],
    [Object.assign(new Error(CANARY), { status: '403' }), '下载图片字节失败'],
    [Object.assign(new Error(CANARY), { status: 99999 }), '下载图片字节失败'],
    [null, '下载到的图片内容为空'],
    [{ bytes: Buffer.alloc(0), mediaType: 'image/jpeg' }, '下载到的图片内容为空'],
    // 声称是图片、字节却不是：以字节魔数为准，不采信声明的类型。
    [{ bytes: Buffer.from(`<html>${CANARY}</html>`), mediaType: `text/html; x=${CANARY}` }, '下载到的内容不是图片'],
    [{ bytes: Buffer.from('RIFFxxxxWAVEfmt '), mediaType: 'image/webp' }, '下载到的内容不是图片'],
  ]) {
    const { sender, calls } = fakeSender()
    const entry = traeProvider({ sender, download: fakeDownload(failed).download, isEnabled: () => true })
    await rejectsFixed(() => entry.image.execute(PARAMS, [], {}), IMAGE_UNAVAILABLE, prefix + reason + suffix, reason)
    assert.equal(calls.length, 2)
  }
})

test('脱敏：上游正文、对象 key、签名地址与异常原文都不会进入失败文案', async () => {
  const prefix = '图片已生成，TRAE 积分可能已扣除，但没能取回图片：'
  const suffix = '。为避免重复扣费，没有自动重试。'
  const { fetchImpl, calls: fetches } = recordingFetch()
  // 上游给出无效的下载地址（非 HTTPS、带用户信息、脚本协议、根本不是地址）：
  // 真实下载器在发请求之前拒绝，文案同样只有固定文字。
  for (const url of [`javascript:alert(1)//${CANARY}`, `http://cdn.fixture.invalid/${CANARY}?Signature=SECRET-SIGNATURE-123`,
    `https://user:${CANARY}@cdn.fixture.invalid/x`, ` ${CANARY} `, 'https://cdn.fixture.invalid:8443/x?x-expires=1']) {
    const { sender, calls } = fakeSender({ replies: { [TRAE_RESOURCE_URL_PATH]: json(200, { url_map: { [URI]: url } }) } })
    const entry = traeProvider({ sender, download: downloadMediaBytes, isEnabled: () => true, fetchImpl })
    await rejectsFixed(() => entry.image.execute(PARAMS, [], {}), IMAGE_UNAVAILABLE, `${prefix}下载图片字节失败${suffix}`, url)
    assert.equal(calls.length, 2)
  }
  assert.deepEqual(fetches, [], '无效地址不发请求')
  // 逐条走过全部失败路径后，任何一条文案都不含金丝雀。
  const messages = []
  const collect = async run => { try { await run() } catch (error) { messages.push(error.message); return } throw new Error('应当失败') }
  const wired = (replies, download = fakeDownload().download) => traeProvider({ sender: fakeSender({ replies }).sender, download, isEnabled: () => true })
  await collect(() => wired({ [TRAE_TEXT_TO_IMAGE_PATH]: json(200, { code: 3003, message: `${CANARY} ${SIGNED} ${URI}` }) }).image.execute(PARAMS, [], {}))
  await collect(() => wired({ [TRAE_TEXT_TO_IMAGE_PATH]: json(200, `${CANARY} ${SIGNED}`) }).image.execute(PARAMS, [], {}))
  await collect(() => wired({ [TRAE_TEXT_TO_IMAGE_PATH]: json(500, `${CANARY} ${SIGNED}`) }).image.execute(PARAMS, [], {}))
  await collect(() => wired({ [TRAE_RESOURCE_URL_PATH]: json(200, { code: 1001, message: `${CANARY} ${SIGNED}` }) }).image.execute(PARAMS, [], {}))
  await collect(() => wired({ [TRAE_RESOURCE_URL_PATH]: json(502, `${CANARY} ${SIGNED}`) }).image.execute(PARAMS, [], {}))
  await collect(() => wired({}, fakeDownload(new Error(`${CANARY} ${SIGNED} ${URI}`)).download).image.execute(PARAMS, [], {}))
  assert.equal(messages.length, 6)
  for (const message of messages) {
    for (const canary of CANARIES) assert.equal(message.includes(canary), false, `文案泄露了 ${canary}`)
    assert.ok(message.length < 200, `文案过长：${message.length}`)
  }
})

test('账号固定：执行器给出账号上下文时只认那个账号；取消信号原样传递', async () => {
  const pinned = fakeSender({ accounts: ['acc-1', 'acc-7'] })
  const entry = traeProvider({ sender: pinned.sender, download: fakeDownload().download, isEnabled: () => true })
  await entry.image.execute(PARAMS, [], { context: { id: 'acc-7' } })
  assert.deepEqual(pinned.binds, ['acc-7'])
  assert.ok(pinned.calls.every(call => call.accountId === 'acc-7'))
  // 指定的账号不可用时直接失败，不悄悄换成别的计费身份。
  const missing = fakeSender({ accounts: ['acc-1'] })
  const other = traeProvider({ sender: missing.sender, download: fakeDownload().download, isEnabled: () => true })
  await assert.rejects(() => other.image.execute(PARAMS, [], { context: { id: 'acc-9' } }), withCode(NO_ACCOUNT))
  assert.deepEqual(missing.binds, ['acc-9'])
  assert.deepEqual(missing.calls, [])

  // 省略档位时用首个档位与首个比例（2K 1:1）。
  const { sender, calls } = fakeSender()
  await traeProvider({ sender, download: fakeDownload().download, isEnabled: () => true })
    .image.execute({ model: TRAE_IMAGE_MODEL, prompt: '雪山的清晨' }, [], {})
  assert.deepEqual(calls[0].body, { prompt: '雪山的清晨', image_size: IMAGE_SIZE })

  // 已取消的请求不出站。
  const controller = new AbortController()
  controller.abort(new DOMException('aborted', 'AbortError'))
  const cancelled = fakeSender()
  await assert.rejects(() => traeProvider({ sender: cancelled.sender, download: fakeDownload().download, isEnabled: () => true })
    .image.execute(PARAMS, [], { signal: controller.signal }), error => error.name === 'AbortError')
  assert.deepEqual(cancelled.binds, [])
  assert.deepEqual(cancelled.calls, [])
})

/* ------------------------------ 固定账号发送器 ------------------------------ */

const senderFor = (fixture, auth, fetchImpl) => createTraeMediaSender(providerContext(fixture.pool, fixture.ctx), auth, { fetchImpl })

test('固定账号：绑定首个可用账号，跳过需要重新授权、已停用与无法续期的账号', async () => {
  const fixture = pooled({
    legacy: traeCredential('legacy', { device_info: { ClientVersion: 'legacy' } }),
    disabled: traeCredential('disabled'),
    dead: traeCredential('dead', { expires_at: '1', refresh_token: '' }),
    fresh: traeCredential('fresh'),
  }, ['legacy', 'disabled', 'dead', 'fresh'])
  await fixture.pool.updateAccount('disabled', { enabled: false })
  const { fetchImpl } = recordingFetch()
  const sender = senderFor(fixture, fakeAuth(fixture.credentials), fetchImpl)

  assert.equal((await sender.bind()).accountId, 'fresh')
  // 指定账号时只认它：不可用的账号不会出站，也不会换成别的账号。
  for (const id of ['legacy', 'dead', 'disabled', 'missing']) assert.equal(await sender.bind(id), null, id)
  assert.equal((await sender.bind('fresh')).accountId, 'fresh')
  // 读取凭据期间被删除的账号同样绑不到。
  const only = pooled({ a: traeCredential('a') })
  await only.pool.removeAccount('a')
  assert.equal(await senderFor(only, fakeAuth(only.credentials), fetchImpl).bind(), null)
})

test('出站：带现有 TRAE 请求头的 POST、禁止重定向，地址为产品基址加路径', async () => {
  const fixture = pooled({ a: traeCredential('a') })
  const { fetchImpl, calls } = recordingFetch()
  const binding = await senderFor(fixture, fakeAuth(fixture.credentials), fetchImpl).bind()
  const controller = new AbortController()
  const reply = await binding.post(TRAE_TEXT_TO_IMAGE_PATH, { prompt: '猫', image_size: IMAGE_SIZE }, controller.signal)
  assert.deepEqual(reply, { ok: true, status: 200, body: '{"message":"success"}' })
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.equal(call.url, `${TRAE.agentHost}${TRAE_TEXT_TO_IMAGE_PATH}`)
  assert.equal(call.method, 'POST')
  assert.equal(call.redirect, 'error', '跟随重定向等于把创建请求再发一次')
  assert.equal(call.body, JSON.stringify({ prompt: '猫', image_size: IMAGE_SIZE }))
  assert.equal(call.signal, controller.signal)
  assert.equal(call.headers.get('authorization'), 'Cloud-IDE-JWT a')
  assert.equal(call.headers.get('accept'), 'application/json')
  assert.equal(call.headers.get('content-type'), 'application/json')
  assert.equal(call.headers.get('x-ide-token'), 'a')
  assert.equal(call.headers.get('x-machine-id'), 'a-machine')
  assert.match(call.headers.get('x-device-id'), /^\d{15}$/, '出站设备号沿用账号固定的 15 位数字')
  // 不添加现有推理请求之外的头部。
  assert.equal(call.headers.get('x-plugin-channel'), null)
})

test('401 不重发：出站后的任何结果都原样交回，每个请求只发送一次', async () => {
  const fixture = pooled({ a: traeCredential('a') })
  for (const [status, body] of [[401, 'denied'], [429, ''], [500, 'x']]) {
    const auth = fakeAuth(fixture.credentials)
    const { fetchImpl, calls } = recordingFetch(() => new Response(body, { status }))
    const binding = await senderFor(fixture, auth, fetchImpl).bind()
    assert.deepEqual(await binding.post(TRAE_TEXT_TO_IMAGE_PATH, {}), { ok: false, status, body })
    assert.equal(calls.length, 1, `HTTP ${status} 之后不重发`)
    assert.equal(auth.refreshes.length, 0, '出站后的 401 不触发续期重发')
  }
  // 连接失败与应答读取失败都视为结果不明，同样不重发；取消信号原样交给 fetch。
  const offline = recordingFetch(() => new Error('socket hang up'))
  const binding = await senderFor(fixture, fakeAuth(fixture.credentials), offline.fetchImpl).bind()
  await assert.rejects(() => binding.post(TRAE_TEXT_TO_IMAGE_PATH, {}), error => error.code === 'TRANSPORT' && !error.message.includes('socket hang up'))
  assert.equal(offline.calls.length, 1)
  const huge = recordingFetch(() => new Response('x'.repeat(1024 * 1024 + 1)))
  await assert.rejects(() => senderFor(fixture, fakeAuth(fixture.credentials), huge.fetchImpl).bind().then(active => active.post(TRAE_TEXT_TO_IMAGE_PATH, {})), withCode('RESPONSE'))
  assert.equal(huge.calls.length, 1)
  const controller = new AbortController()
  const watched = recordingFetch()
  await senderFor(fixture, fakeAuth(fixture.credentials), watched.fetchImpl).bind().then(active => active.post(TRAE_RESOURCE_URL_PATH, {}, controller.signal))
  assert.equal(watched.calls[0].signal, controller.signal)
})

test('出站前续期：凭据过期时先按同一账号续期，再用新令牌发送', async () => {
  const fixture = pooled({ a: traeCredential('a', { expires_at: '1' }) })
  const auth = fakeAuth(fixture.credentials)
  const { fetchImpl, calls } = recordingFetch()
  const binding = await senderFor(fixture, auth, fetchImpl).bind()
  await binding.post(TRAE_TEXT_TO_IMAGE_PATH, { prompt: '猫' })
  assert.equal(calls.length, 1, '创建端点只收到续期之后的那一次请求')
  assert.equal(calls[0].headers.get('authorization'), 'Cloud-IDE-JWT a-new')
  // 续期显式绑定账号 / 引用 / 代次，续期之后也没有重新选号。
  assert.deepEqual(auth.refreshes, [['REF_a', 'a', fixture.pool.credentialLeaseForAccount('a', 'REF_a').generation]])
  // 凭据未过期时不出站续期。
  auth.refreshes.length = 0
  await binding.post(TRAE_RESOURCE_URL_PATH, {})
  assert.deepEqual(auth.refreshes, [])

  // 续期失败、或续期之后凭据仍然过期：都不出站，并如实说明请求没有发送。
  for (const renew of [
    (ref, id, generation) => withAccountCredentialContext(traeCredential('a-new', { expires_at: '1' }), { accountId: id, credentialRef: ref, generation }),
    () => { throw new Error('refresh token expired') },
  ]) {
    const { fetchImpl: blocked, calls: sent } = recordingFetch()
    const staleFixture = pooled({ a: traeCredential('a', { expires_at: '1' }) })
    const stale = await senderFor(staleFixture, fakeAuth(staleFixture.credentials, renew), blocked).bind()
    await assert.rejects(() => stale.post(TRAE_TEXT_TO_IMAGE_PATH, {}), error => error.code === 'AUTH' && /请求没有发送/.test(error.message))
    assert.deepEqual(sent, [])
  }
  // 绑定之后账号被删除并同名重建：续期会拒绝旧代次的写回。这属于账号变化，不是登录失效。
  const replaced = pooled({ a: traeCredential('a', { expires_at: '1' }) })
  const { fetchImpl: blocked, calls: sent } = recordingFetch()
  const orphan = await senderFor(replaced, fakeAuth(replaced.credentials), blocked).bind()
  await replaced.pool.removeAccount('a')
  await replaced.pool.addAccount(entryOf('a', 'REF_a'))
  replaced.credentials.values.set('REF_a', JSON.stringify(traeCredential('a-again', { expires_at: '1' })))
  await assert.rejects(() => orphan.post(TRAE_TEXT_TO_IMAGE_PATH, {}), error =>
    error.code === 'ACCOUNT_CHANGED' && /请求没有发送/.test(error.message))
  assert.deepEqual(sent, [])
})

test('代次租约：账号删除后同名重建、被停用或发送器关闭，旧绑定都拒绝出站', async () => {
  const fixture = pooled({ a: traeCredential('a'), b: traeCredential('b') })
  const make = async () => {
    const { fetchImpl, calls } = recordingFetch()
    return { calls, sender: senderFor(fixture, fakeAuth(fixture.credentials), fetchImpl) }
  }
  // 删除后同名重建：id 与引用都没变，但代次变了。
  const rebuilt = await make()
  const stale = await rebuilt.sender.bind()
  await fixture.pool.removeAccount('a')
  assert.equal(await rebuilt.sender.bind('a'), null, '账号已删除：不再接受新的绑定')
  await fixture.pool.addAccount(entryOf('a', 'REF_a'))
  // 删除账号会清掉它的凭据；重新登录之后才有新的凭据。
  fixture.credentials.values.set('REF_a', JSON.stringify(traeCredential('a-again')))
  await assert.rejects(() => stale.post(TRAE_TEXT_TO_IMAGE_PATH, {}), error => error.code === 'ACCOUNT_CHANGED' && /重新添加/.test(error.message))
  assert.deepEqual(rebuilt.calls, [])
  // 重建的账号排在池尾：指定它时重新绑定可用，出站用的是重新登录后的凭据。
  assert.equal((await rebuilt.sender.bind('a')).accountId, 'a')
  await rebuilt.sender.bind('a').then(active => active.post(TRAE_TEXT_TO_IMAGE_PATH, {}))
  assert.equal(rebuilt.calls.length, 1)
  assert.equal(rebuilt.calls[0].headers.get('authorization'), 'Cloud-IDE-JWT a-again')

  const disabled = await make()
  const active = await disabled.sender.bind('a')
  await fixture.pool.updateAccount('a', { enabled: false })
  await assert.rejects(() => active.post(TRAE_TEXT_TO_IMAGE_PATH, {}), error => error.code === 'ACCOUNT_CHANGED' && /停用/.test(error.message))
  assert.deepEqual(disabled.calls, [])
  await fixture.pool.updateAccount('a', { enabled: true })

  const closed = await make()
  const before = await closed.sender.bind()
  closed.sender.close()
  await assert.rejects(() => before.post(TRAE_TEXT_TO_IMAGE_PATH, {}), withCode('ACCOUNT_CHANGED'))
  assert.equal(await closed.sender.bind(), null)
  assert.deepEqual(closed.calls, [])

  // 发送器与绑定对象都只暴露固定账号所需的最小接口。
  assert.deepEqual(Object.keys(closed.sender).sort(), ['bind', 'close'])
  assert.deepEqual(Object.keys(before).sort(), ['accountId', 'post'])
})

/* -------------------------------- 挂载与装配 -------------------------------- */

test('mountTrae：没有注入媒体接口时，返回形状与从前一致', async () => {
  const fixture = pooled({ a: traeCredential('a') })
  const mounted = mountTrae(providerContext(fixture.pool, fixture.ctx))
  assert.deepEqual(Object.keys(mounted).sort(), ['adapters', 'auth', 'maintain'])
  assert.deepEqual(Object.keys(mounted.adapters), ['trae'])
  assert.equal(typeof mounted.maintain, 'function')
})

test('mountTrae：注入媒体接口后登记图像条目；缺省不可用，注销幂等，登记失败不影响推理', async t => {
  // 挂载时不传 env，下载白名单取进程环境变量；这里显式配置一个可信下载主机，用例结束后恢复。
  const previous = process.env.UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS
  t.after(() => {
    if (previous === undefined) delete process.env.UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS
    else process.env.UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS = previous
  })
  const fixture = pooled({ a: traeCredential('a') })
  const context = providerContext(fixture.pool, fixture.ctx)
  const registered = []
  let released = 0
  const { fetchImpl, calls } = recordingFetch()
  const media = {
    fetchImpl,
    registerImageProvider(entry) { registered.push(entry); return () => { released++ } },
  }
  const mounted = mountTrae(context, undefined, media)
  assert.deepEqual(Object.keys(mounted).sort(), ['adapters', 'auth', 'dispose', 'maintain'])
  assert.equal(registered.length, 1)
  const [entry] = registered
  assert.equal(entry.id, 'trae')
  assert.equal(entry.title, 'TRAE (字节)')
  assert.equal(typeof entry.image.execute, 'function')
  // 下载白名单留空且没有配置可信下载主机：条目暂不可用，也不会去解析账号。
  assert.equal(await entry.resolveContext(), null)
  process.env.UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS = 'cdn.fixture.invalid'
  assert.deepEqual(await entry.resolveContext(), { id: 'a' })
  // 能力位保持关闭：宿主没有给出启用判定时，条目已登记但不可用。
  assert.equal(entry.isEnabled(), false)
  // 宿主给出启用判定后条目才可用；渠道的媒体能力位本身尚未打开，由宿主侧 gating。
  const enabling = mountTrae(context, undefined, { ...media, isMediaEnabled: modality => modality === 'image' })
  assert.deepEqual(Object.keys(enabling).sort(), ['adapters', 'auth', 'dispose', 'maintain'])
  assert.equal(registered.length, 2)
  assert.equal(registered[1].isEnabled(), true)
  assert.deepEqual(await registered[1].resolveContext(), { id: 'a' })

  // 登记失败只记一条警告，推理适配器照常挂载；没有登记函数的媒体接口等于没有注入。
  const failing = mountTrae(context, undefined, { registerImageProvider() { throw new Error('图像提供方声明无效') } })
  assert.deepEqual(Object.keys(failing).sort(), ['adapters', 'auth', 'maintain'])
  assert.deepEqual(Object.keys(failing.adapters), ['trae'])
  assert.equal(fixture.ctx.warnings.filter(message => message.includes('TRAE 图像媒体登记失败')).length, 1)
  assert.deepEqual(Object.keys(mountTrae(context, undefined, {})).sort(), ['adapters', 'auth', 'maintain'])
  assert.deepEqual(calls, [])

  mounted.dispose()
  mounted.dispose()
  assert.equal(released, 1, '注销幂等')
  assert.equal(await entry.resolveContext(), null, '关闭后残留的条目绑不到账号')
})

test('mountBackend：注入媒体接口不改变 vendor 形参位与 native-only 装配', async t => {
  // 形参顺序是实现与用例共用的唯一一份；少传或错位会把 modelAdapters 与 config 顶到错误的位置。
  assert.deepEqual([...VENDOR_SLOT_ORDER], ['qoder', 'qoderCn', 'trae', 'raccoon'])
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'trae-media-test-')))
  const previous = { home: process.env.DSH_HOME, dir: process.env.DSH_CHANNEL_PACK_STATE_DIR, fetch: globalThis.fetch }
  let network = 0
  t.after(() => {
    for (const [key, value] of [['DSH_HOME', previous.home], ['DSH_CHANNEL_PACK_STATE_DIR', previous.dir]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
    globalThis.fetch = previous.fetch
    fs.rmSync(scratch, { recursive: true, force: true })
  })
  process.env.DSH_HOME = scratch
  process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
  globalThis.fetch = async () => { network++; throw new Error('offline fixture') }

  const { mountBackend } = await import('../lib/backend.js')
  const mount = async withMedia => {
    const cleanup = []
    const adapters = new Map()
    const credentials = new Map()
    const registered = []
    let released = 0
    let rpc
    const services = {
      profileContext: { home: scratch },
      credentials: { resolve: async ref => credentials.get(ref), describe: async () => undefined,
        set: async (ref, value) => credentials.set(ref, { value }), unset: async ref => credentials.delete(ref) },
      llm: { registerAdapter(ids, adapter) { for (const id of ids) adapters.set(id, adapter) } },
      connection: { fetch: { register() { throw new Error('native-only must not mount HTTP RPC') } } },
    }
    const ctx = { ...services, logger: { info() {}, warn() {}, error() {}, debug() {} }, get: key => services[key],
      on() {}, provide(key, value) { this[key] = services[key] = value },
      effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanup.push(stop) },
      inject(deps, fn) { if (deps.every(dep => services[dep])) fn(this) }, emit() {} }
    const pool = mountBackend(ctx, call => { rpc = call }, withMedia ? { media: {
      registerImageProvider(entry) { registered.push(entry); return () => { released++ } },
      isMediaEnabled: modality => modality === 'image',
    } } : {})
    return { ctx, adapters, credentials, registered, pool, rpc: (...args) => rpc(...args),
      dispose: async () => { for (const stop of cleanup.splice(0)) await stop() }, released: () => released }
  }

  const plain = await mount(false)
  try {
    assert.deepEqual([...plain.adapters.keys()].sort(), ['qodercn', 'raccoon', 'raccoon-pro', 'trae'])
    assert.equal(plain.registered.length, 0)
    assert.equal(network, 0)
  } finally { await plain.dispose() }

  const injected = await mount(true)
  try {
    // 适配器集合不变；只有 TRAE 登记了媒体条目，且只登记一次。
    assert.deepEqual([...injected.adapters.keys()].sort(), ['qodercn', 'raccoon', 'raccoon-pro', 'trae'])
    assert.deepEqual(injected.registered.map(entry => entry.id), ['trae'])
    // 各渠道的 auth 仍落在各自的形参位上：TRAE 的账号列表经 RPC 只认 TRAE 账号。
    assert.equal(typeof injected.ctx.traeAuth?.refreshAccountCredential, 'function')
    assert.equal(typeof injected.ctx.raccoonAuth?.refreshAccountCredential, 'function')
    assert.notEqual(injected.ctx.traeAuth, injected.ctx.raccoonAuth)
    assert.equal(network, 0)
    await injected.pool.addAccount({ id: 'trae-fixture', provider: 'trae', nickname: '离线测试', credentialRef: 'FIXTURE', enabled: true, refreshable: false, createdAt: 1 })
    injected.credentials.set('FIXTURE', { value: JSON.stringify(traeCredential('fixture')) })
    const list = await injected.rpc('account.list', { provider: 'trae' })
    assert.equal(list.ok, true)
    assert.deepEqual(list.value.accounts.map(account => account.id), ['trae-fixture'])
    // 宿主给出启用判定时条目可用；渠道的媒体能力位本身尚未打开（由宿主侧 gating）。
    assert.equal(injected.registered[0].isEnabled(), true)
  } finally { await injected.dispose() }
  assert.equal(injected.released(), 1, '后端关闭时注销媒体条目')
})

/* ---------------------- 真实字节下载器 ---------------------- */

test('下载白名单留空（fail-closed）：没有可信下载主机时连生成请求都不发送', async () => {
  const blocked = fakeSender()
  const { download, calls: downloads } = fakeDownload()
  // 默认环境：白名单为空，也没有显式配置可信主机。图片生成后字节一定取不回，所以创建请求不发送、不扣积分。
  const entry = createTraeImageProvider({ sender: blocked.sender, download, isEnabled: () => true, env: {} })
  assert.equal(await entry.resolveContext(), null, '下载走不通时条目不可用')
  await assert.rejects(() => entry.image.execute(PARAMS, [], {}), error =>
    error.code === DOWNLOAD_NOT_CONFIGURED && /可信的下载主机/.test(error.message) && /没有发送生成请求/.test(error.message))
  assert.deepEqual(blocked.binds, [], '预检在绑定账号之前')
  assert.deepEqual(blocked.calls, [])
  assert.deepEqual(downloads, [])
  // 可信主机来自环境变量的显式追加；配置之后才正常生成与下载。
  assert.deepEqual(await createTraeImageProvider({ sender: blocked.sender, download, isEnabled: () => true, env: TRUSTED }).resolveContext(), { id: 'acc-1' })
})

test('真实字节下载器：下载不带任何 TRAE 头；主机不在白名单时下载在本地拒绝', async () => {
  const { fetchImpl, calls } = recordingFetch(() => new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } }))
  const wired = { sender: fakeSender().sender, download: downloadMediaBytes, isEnabled: () => true, fetchImpl }
  const result = await traeProvider(wired).image.execute(PARAMS, [], {})
  assert.deepEqual({ bytes: Buffer.from(result.bytes), mediaType: result.mediaType }, { bytes: JPEG, mediaType: 'image/jpeg' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, SIGNED)
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[0].redirect, 'error')
  assert.equal(calls[0].credentials, 'omit')
  assert.deepEqual([...calls[0].headers.keys()], [], '下载不带任何 TRAE 头或凭据')
  // 预检只看「有没有可信主机」；签名地址的主机不在其中时，下载仍在发请求之前被拒，
  // 结果如实归为「已生成但取不回」，不重试。
  const other = traeProvider({ ...wired, env: { UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS: 'other.fixture.invalid' } })
  // 下载器自己的拒绝原因不进入文案：只有固定的「下载图片字节失败」。
  await rejectsFixed(() => other.image.execute(PARAMS, [], {}), IMAGE_UNAVAILABLE,
    '图片已生成，TRAE 积分可能已扣除，但没能取回图片：下载图片字节失败。为避免重复扣费，没有自动重试。', 'host')
  assert.equal(calls.length, 1, '主机不在白名单：下载没有发请求')
})

/* ---------------------------- 统一 image_generate 工具 ---------------------------- */

function unifiedTool() {
  let definition
  const saved = []
  const disposeTool = registerUnifiedImageTool({
    tools: { register(tool) { definition = tool; return () => {} } },
    defineTool: value => value,
    attachments: {
      async readImage() { return { data: JPEG } },
      async saveImage({ data, mediaType }) {
        const bytes = Buffer.from(data).length
        saved.push({ bytes, mediaType })
        return { attachmentId: `sha256:${'d'.repeat(64)}`, mediaType, bytes, width: 3072, height: 1728 }
      },
    },
    isEnabled: () => true,
  })
  return { definition: () => definition, saved, disposeTool }
}

test('经统一 image_generate 工具端到端：TRAE 条目可被选中并出图；未启用时不解析账号', async t => {
  __resetImageProviders()
  t.after(__resetImageProviders)
  const { sender, binds, calls } = fakeSender()
  let enabled = false
  const unregister = registerImageProvider(traeProvider({ sender, download: fakeDownload().download, isEnabled: () => enabled }))
  const tool = unifiedTool()
  t.after(tool.disposeTool)
  const signal = new AbortController().signal
  // 渠道的媒体能力位没有打开（宿主判定为未启用）：条目不可用，统一工具也不会去解析账号。
  assert.deepEqual(await listUsableImageProviders(), [])
  await assert.rejects(tool.definition().execute({ prompt: '画图' }, { signal }), /没有可用的图像渠道/)
  assert.deepEqual(binds, [])

  enabled = true
  assert.deepEqual((await listUsableImageProviders()).map(provider => provider.id), ['trae'])
  const result = await tool.definition().execute({ prompt: '画图', model: 'trae/seedream_5', size: '3K', ratio: '16:9' }, { signal })
  assert.deepEqual(Object.keys(result).sort(), ['image', 'model', 'operation', 'provider'])
  assert.equal(result.provider, 'trae')
  assert.equal(result.model, 'seedream_5')
  assert.equal(result.operation, 'generate')
  assert.equal(result.image.attachmentId, `sha256:${'d'.repeat(64)}`)
  assert.equal(result.image.name, 'trae-image.jpg', '落盘格式以字节魔数为准')
  assert.deepEqual(calls.map(call => call.path), [TRAE_TEXT_TO_IMAGE_PATH, TRAE_RESOURCE_URL_PATH])
  assert.deepEqual(calls[0].body, { prompt: '画图', image_size: '3072x1728' })
  assert.deepEqual(tool.saved, [{ bytes: JPEG.length, mediaType: 'image/jpeg' }])
  // 统一工具在列举候选与执行前复核时各解析一次账号（共三次，含上面那次列举）；
  // 钩子执行时只认执行器给出的那个账号，三步出站都用它。
  assert.deepEqual(binds, [null, null, null, 'acc-1'])
  assert.ok(calls.every(call => call.accountId === 'acc-1'))
  // 显式写错模型不会落到别的模型或渠道。
  await assert.rejects(tool.definition().execute({ prompt: '画图', model: 'trae/seedream_4' }, { signal }), /图像模型无效/)
  assert.equal(calls.length, 2)
  unregister()
})

test('经统一 image_generate 工具带参考图：钩子在本地拒绝，不出站', async t => {
  __resetImageProviders()
  t.after(__resetImageProviders)
  const { sender, binds, calls } = fakeSender()
  const unregister = registerImageProvider(traeProvider({ sender, download: fakeDownload().download, isEnabled: () => true }))
  const tool = unifiedTool()
  t.after(tool.disposeTool)
  const handle = `sha256:${'a'.repeat(64)}`
  const session = { deriveMessages: () => [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: handle, bytes: JPEG.length } }] }] }
  await assert.rejects(tool.definition().execute({ prompt: '把这张图改成水彩风', references: [handle] }, { signal: new AbortController().signal, agent: { session } }),
    /不支持参考图/)
  // 统一工具照常解析账号（列举候选与执行前复核各一次），但钩子在本地拒绝：不出站、不下载、不落盘。
  assert.deepEqual(binds, [null, null])
  assert.deepEqual(calls, [])
  assert.deepEqual(tool.saved, [])
  unregister()
})
