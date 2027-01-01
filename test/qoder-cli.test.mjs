// 原生 CLI 的 MODEL 单列输出：有调用 key 和只有展示名是两种目录证据。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// 源码的 TS 约定用 `./x.js` 指代源文件；直接跑 TS 时补上 `.js` → `.ts`。
const sourceHooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL !== undefined) {
      const parent = fileURLToPath(context.parentURL)
      if (parent.includes(`${sep}channel-pack${sep}src${sep}`)) {
        const candidate = resolve(dirname(parent), specifier.replace(/\.js$/u, '.ts'))
        if (fs.existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true }
      }
    }
    return next(specifier, context)
  },
})
const {
  defaultRunQoderCli, resolveQoderCli, parseQoderCliModels, mergeQoderCatalog,
  refreshQoderCatalog, readQoderCatalog, saveQoderCatalog,
} = await import('../vendor/channel-pack/src/qoder-cli.ts')
const { QODER_CN, QODER_CN_KNOWN_MODEL_KEYS } = await import('../vendor/channel-pack/src/qoder-product.ts')
const { readableModelName } = await import('../lib/model-catalog.js')
test.after(() => sourceHooks.deregister())

const ok = stdout => ({ stdout, stderr: '', code: 0 })

test('parseQoderCliModels：必须有 MODEL 单列表头；裸名称没有 id，重复保留到合并判断', () => {
  assert.deepEqual(parseQoderCliModels('\uFEFFMODEL\r\n  GLM-5.3 (gmodel)  \r\nAuto\r\nAuto\r\n'), [
    { name: 'GLM-5.3', id: 'gmodel' }, { name: 'Auto' }, { name: 'Auto' },
  ])
  for (const text of ['Not logged in.', 'MODEL  ID\nA  a', 'Usage: qoderclicn\nAuto', 'MODEL\nA (bogus key)',
    'MODEL\nMODEL\nAuto', 'MODEL\nAuto\t123', 'MODEL\nAuto\nWarning: no models available.']) {
    assert.equal(parseQoderCliModels(text), null)
  }
  assert.deepEqual(parseQoderCliModels(''), [])
  assert.deepEqual(parseQoderCliModels('MODEL\nWarning: no models available for your account.'), [])
})

const fallback = [
  { id: 'qfmodel', name: 'Qwen3.8-Flash', contextWindow: 1_000_000, priceFactor: 0, supportsImage: true },
  { id: 'gmodel', name: 'GLM-5.3', contextWindow: 1_000_000, priceFactor: 0.8, efforts: ['low', 'high'] },
  { id: 'old-model', name: 'Old', contextWindow: 200_000, priceFactor: 1 },
]

test('mergeQoderCatalog：id 以 CLI 为准、属性取策展表、新 id 最小不编造、下架不并入', () => {
  const cli = [
    { id: 'qfmodel', name: 'Qwen3.8-Flash' },
    { id: 'gmodel', name: 'GLM-5.3' },
    { id: 'brand-new', name: 'Brand New' },
  ]
  const { catalog: merged, authoritative } = mergeQoderCatalog(cli, fallback)
  assert.equal(authoritative, true)
  assert.deepEqual(merged.map(m => m.id), ['qfmodel', 'gmodel', 'brand-new'])
  // 命中策展表：保留全部能力/倍率属性。
  assert.equal(merged[0].priceFactor, 0)
  assert.equal(merged[0].contextWindow, 1_000_000)
  assert.deepEqual(merged[1].efforts, ['low', 'high'])
  // 新 id：最小条目，contextWindow=0 哨兵（不编造假窗口），无 priceFactor/efforts。
  assert.equal(merged[2].contextWindow, 0)
  assert.equal(merged[2].priceFactor, undefined)
  assert.equal(merged[2].efforts, undefined)
  // 策展表有、CLI 无（old-model）→ 不并入。
  assert.equal(merged.some(m => m.id === 'old-model'), false)
  // CLI 重复 id 去重。
  assert.deepEqual(mergeQoderCatalog([{ id: 'qfmodel', name: 'A' }, { id: 'qfmodel', name: 'A' }], fallback).catalog.map(m => m.id), ['qfmodel'])
})

test('refreshQoderCatalog：成功→remote+合并目录；未登录/非0/空/抛错→fallback', async () => {
  // 成功：CLI 给 id，合并策展属性。
  const good = await refreshQoderCatalog(async () => ok('MODEL\nQwen3.8-Flash (qfmodel)\nNew (new-id)'), fallback)
  assert.equal(good.source, 'remote')
  assert.equal(good.count, 2)
  assert.deepEqual(good.catalog.map(m => m.id), ['qfmodel', 'new-id'])
  assert.equal(good.catalog[0].priceFactor, 0)

  // 未登录（exit 1 + 文案）→ fallback，catalog=null。
  const notLogged = await refreshQoderCatalog(async () => ({ stdout: '', stderr: 'Not logged in. Run `qoderclicn login` to authenticate.', code: 1 }), fallback)
  assert.equal(notLogged.source, 'fallback')
  assert.equal(notLogged.catalog, null)
  assert.equal(notLogged.count, fallback.length)
  assert.equal(notLogged.issue, 'login-required')
  assert.equal((await refreshQoderCatalog(async () => ({ ...ok(''), code: 1, spawnError: 'timeout' }), fallback)).issue, 'timeout')

  // exit 0 但输出含未登录文案（保险）→ fallback。
  const textNotLogged = await refreshQoderCatalog(async () => ok('Not logged in. Run `qoderclicn login` to authenticate.'), fallback)
  assert.equal(textNotLogged.source, 'fallback')

  // 空表 / 解析 0 条 → fallback（不把解析 bug 当目录为空）。
  const empty = await refreshQoderCatalog(async () => ok('MODEL\n'), fallback)
  assert.equal(empty.source, 'fallback')
  assert.equal(empty.catalog, null)

  // spawn 抛错 → fallback，不抛到调用方。
  const threw = await refreshQoderCatalog(async () => { throw new Error('ENOENT') }, fallback)
  assert.equal(threw.source, 'fallback')
  assert.equal(threw.count, fallback.length)
})

test('Qoder 文本目录保留已知调用 ID 和模型能力，成功目录可跨进程读取', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qoder-cli-catalog-'))
  try {
    const file = join(dir, 'catalog.json')
    const { catalog } = mergeQoderCatalog(parseQoderCliModels(
      ['MODEL', 'Qwen3.8-Flash (qfmodel)', 'New-Model (newmodel)'].join(String.fromCharCode(10))), fallback)
    assert.equal(catalog[0].id, 'qfmodel')
    assert.equal(catalog[0].supportsImage, true)
    assert.equal(catalog[1].id, 'newmodel', '带 key 的新 id 以最小条目并入')
    assert.equal(catalog[1].supportsImage, undefined)
    await saveQoderCatalog(file, catalog)
    assert.deepEqual(readQoderCatalog(file, fallback), catalog)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('机械可读化保留版本小数和原模型标识', () => {
  for (const id of ['qwen-3.8-flash', 'qwen-3-8-flash', 'qwen3.8-flash']) {
    assert.equal(readableModelName(id), 'Qwen 3.8 Flash')
  }
  assert.equal(readableModelName('sn-glm-5-3-flash-p', 'GLM-5.3-Flash'), 'GLM 5.3 Flash')
  assert.equal(readableModelName('model-id', '正式模型 中文版'), '正式模型 中文版')
  assert.equal(readableModelName('opaque-model-id', 'Seed-Evolving'), 'Seed Evolving')
  assert.equal(readableModelName('provider-736', 'vendor/qwen3-8-flash 免费'), 'Qwen 3.8 Flash 免费')
  assert.equal(readableModelName('hy4flash', 'Hy4-flash (hy4flash)'), 'Hy4 Flash')
  assert.equal(readableModelName('sn-qwen4-max-p', 'sn-qwen4-max-p'), 'Qwen 4 Max')
})

// Windows 原生 1.1.105 --list-models 的公开 stdout 样本。这不代表其他账号的授权清单。
// 2027-01-02：官方公告已下线的 Kimi-K2.8-Preview 不再属于当前样本（见下方 retired 用例）。
const nativeLabels = ['Auto', 'Fast', 'Qwen4-Max', 'Qwen3.8-Max', 'Qwen3.8-Flash', 'MiniMax-M4', 'Step-5',
  'DeepSeek-V4-Pro', 'DeepSeek-Flash', 'GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash', 'Kimi-K3.1-Pro', 'MiniMax-M3.1-Flash']
const table = (...lines) => ['MODEL', ...lines].join('\n')

test('原生版纯名实表：逐行取已证实的 key，不把 Step-5 当预览款，不给未知型号造 ID', async () => {
  const r = await refreshQoderCatalog(async () => ok(table(...nativeLabels)), QODER_CN.fallbackModels)
  assert.equal(r.source, 'remote'); assert.equal(r.issue, 'partial-model-keys'); assert.equal(r.authoritative, false)
  assert.deepEqual(r.catalog.map(m => m.id), ['auto', 'fast', 'qmodel_latest', 'qmodel_38max', 'qfmodel', 'dmodel', 'dfmodel',
    'gmodel_latest', 'gmodel', 'gfmodel', 'kmodel_latest', 'mmodel'])
  assert.equal(r.catalog.find(m => m.id === 'fast').priceFactor, undefined, '路线名并不提供价格')
  const onlyHistorical = await refreshQoderCatalog(async () => ok(table('Qwen4-Max')), QODER_CN.fallbackModels)
  assert.equal(onlyHistorical.count, 1); assert.equal(onlyHistorical.authoritative, false)
  const older = await refreshQoderCatalog(async () => ok(table('Auto', 'Fast', 'New Model (new-key)')), QODER_CN.fallbackModels)
  assert.equal(older.authoritative, true); assert.equal(older.issue, undefined)
})

test('已下线的 Kimi-K2.8-Preview（kmodel）不会从兜底表、旧缓存或旧 CLI 输出复活', async () => {
  assert.equal(QODER_CN.fallbackModels.some(model => model.id === 'kmodel' || model.name === 'Kimi-K2.8-Preview'), false)
  assert.equal(QODER_CN_KNOWN_MODEL_KEYS.has('kmodel'), false)
  const fromCli = await refreshQoderCatalog(
    async () => ok(table('Qwen4-Max (qmodel_latest)', 'Kimi-K2.8-Preview (kmodel)')),
    QODER_CN.fallbackModels,
  )
  assert.deepEqual(fromCli.catalog.map(model => model.id), ['qmodel_latest'])
  assert.equal(fromCli.issue, 'partial-model-keys')
  assert.equal(fromCli.authoritative, false)
  const fromPrevious = await refreshQoderCatalog(
    async () => ok(table('Kimi-K2.8-Preview')),
    QODER_CN.fallbackModels,
    [{ id: 'kmodel', name: 'Kimi-K2.8-Preview', contextWindow: 200_000 }],
  )
  assert.equal(fromPrevious.catalog, null)
  assert.equal(fromPrevious.issue, 'no-model-key')
  const dir = await mkdtemp(join(tmpdir(), 'qoder-retired-cache-'))
  try {
    const file = join(dir, 'catalog.json')
    await writeFile(file, JSON.stringify([
      { id: 'kmodel', name: 'Kimi-K2.8-Preview', contextWindow: 200_000 },
      { id: 'qfmodel', name: 'Qwen3.8-Flash', contextWindow: 200_000 },
    ]))
    assert.deepEqual(readQoderCatalog(file, QODER_CN.fallbackModels).map(model => model.id), ['qfmodel'])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('名称冲突、重复与旧 key 不会误选，未识别格式与无 ID 不混作未登录', async () => {
  const previous = [{ name: 'Known', id: 'key-b' }, { name: 'Novel', id: 'verified-key' }, { name: 'Legacy', id: 'Legacy' }]
  const known = [{ name: 'Known', id: 'key-a', contextWindow: 200_000 }]
  const run = s => refreshQoderCatalog(async () => ok(s), known, previous)
  const r = await run(table('Known', 'Novel', 'Legacy', 'Unknown', 'novel'))
  assert.deepEqual(r.catalog.map(m => m.id), ['verified-key']); assert.equal(r.issue, 'partial-model-keys')
  for (const text of [table('Known'), table('Not in catalog'), table('Novel', 'Novel'), table('First (k)', 'Second (k)')]) {
    const failed = await run(text); assert.equal(failed.issue, 'no-model-key'); assert.equal(failed.catalog, null)
  }
  const mixed = await run(table('Known (new-key)', 'Novel', 'Current (verified-key)'))
  assert.deepEqual(mixed.catalog.map(m => [m.id, m.name]), [['new-key', 'Known'], ['verified-key', 'Current']])
  assert.equal(mixed.issue, 'partial-model-keys'); assert.equal(mixed.authoritative, false)
  const collision = await run(table('Equal (a)', 'Equal (b)', 'Known (key-a)', 'Known (key-a)'))
  assert.deepEqual(collision.catalog.map(m => m.id), ['a', 'b', 'key-a']); assert.equal(collision.authoritative, false)
  assert.equal((await run('NAME ID\nKnown\tid')).issue, 'invalid-format')
  assert.equal((await run('MODEL')).issue, 'empty')
})

test('只选当前用户安装或绝对 PATH 的原生文件，拒绝 cwd、相对项、脚本、链接回工作区', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qoder-cli-path-')); t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home'), cwd = join(root, 'project'), bin = join(root, 'installation'), shim = join(root, 'shim')
  const bundled = join(home, '.qoder-cn', 'bin', 'qoderclicn'), local = join(cwd, 'bin')
  for (const dir of [bundled, local, bin, shim]) await mkdir(dir, { recursive: true })
  const name = process.platform === 'win32' ? 'qoderclicn.exe' : 'qoderclicn'
  // 只测试格式识别与位置，不执行这些文件；测试不需要本机安装或登录 Qoder。
  const image = Buffer.from(process.platform === 'win32' ? '4d5a9000' : process.platform === 'darwin' ? 'cffaedfe' : '7f454c46', 'hex')
  const fake = async dir => writeFile(join(dir, name), image, { mode: 0o755 })
  await fake(cwd); await fake(local); await fake(bin)
  await writeFile(join(shim, name), '#!/bin/sh\nexit 0', { mode: 0o755 })
  const alias = join(root, 'linked-directory')
  await symlink(local, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const rejected = ['', '.', 'bin', cwd, local, shim, alias].join(delimiter)
  assert.equal(await resolveQoderCli({ home, cwd, path: rejected }), undefined)
  assert.equal(await resolveQoderCli({ home, cwd, path: [rejected, bin].join(delimiter) }), await realpath(join(bin, name)))
  await fake(bundled)
  assert.equal(await resolveQoderCli({ home, cwd, path: bin }), await realpath(join(bundled, name)))
})

test('home 经符号链接别名访问时仍优先用户内置安装（trusted 与候选 realpath 同口径）', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qoder-cli-home-alias-')); t.after(() => rm(root, { recursive: true, force: true }))
  const realHome = join(root, 'real-home'), aliasHome = join(root, 'home-alias'), cwd = join(root, 'project'), bin = join(root, 'installation')
  const bundled = join(realHome, '.qoder-cn', 'bin', 'qoderclicn')
  for (const dir of [bundled, cwd, bin]) await mkdir(dir, { recursive: true })
  await symlink(realHome, aliasHome, process.platform === 'win32' ? 'junction' : 'dir')
  const name = process.platform === 'win32' ? 'qoderclicn.exe' : 'qoderclicn'
  const image = Buffer.from(process.platform === 'win32' ? '4d5a9000' : process.platform === 'darwin' ? 'cffaedfe' : '7f454c46', 'hex')
  await writeFile(join(bundled, name), image, { mode: 0o755 })
  await writeFile(join(bin, name), image, { mode: 0o755 })
  // home 本身是符号链接别名：规范化后仍应优先内置 bundled，而非 PATH 里的 installation。
  assert.equal(await resolveQoderCli({ home: aliasHome, cwd, path: bin }), await realpath(join(bundled, name)))
})

test('原生 CLI 的固定只读参数、输出上限、取消及超时；不把中断前的半份模型表提交', async () => {
  const file = join(tmpdir(), 'fixture-binary'), locate = async () => file
  let entered = 0, ended = false
  const execute = (binary, args, opts) => {
    entered++; assert.equal(binary, file); assert.deepEqual(args, ['--list-models']); assert.equal(opts.cwd, dirname(file))
    assert.equal(opts.shell, false); assert.equal(opts.windowsHide, true); assert.equal(opts.killSignal, 'SIGKILL'); assert.ok(opts.maxBuffer <= 256 * 1024)
    return Object.assign(Promise.resolve({ stdout: table('Auto'), stderr: '' }), { child: { stdin: { end: () => { ended = true } } } })
  }
  assert.deepEqual(await defaultRunQoderCli(undefined, { locate, execute }), ok(table('Auto')))
  assert.equal(ended, true); assert.equal(entered, 1)
  assert.equal((await defaultRunQoderCli(AbortSignal.abort(), { locate, execute })).spawnError, 'aborted'); assert.equal(entered, 1)
  for (const cause of ['aborted', 'timeout', 'buffer']) {
    const ctl = new AbortController()
    const delayed = (_, _args, { signal }) => {
      const pending = new Promise((_, reject) => {
        const err = Object.assign(new Error('private fixture'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stdout: table('Auto'), stderr: 'not public' })
        // 模拟子进程活动的有界句柄；AbortSignal.timeout 不应单独保活进程。
        const timer = setTimeout(() => { if (cause === 'aborted') ctl.abort(); else reject(err) }, cause === 'timeout' ? 1000 : 2)
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(err) }, { once: true })
      })
      return Object.assign(pending, { child: { stdin: { end() {} } } })
    }
    const r = await defaultRunQoderCli(ctl.signal, { locate, execute: delayed, timeoutMs: cause === 'timeout' ? 10 : 5000 })
    assert.equal(r.spawnError, cause === 'buffer' ? 'spawn-failed' : cause); assert.equal(r.stdout, ''); assert.equal(r.stderr, '')
  }
})

test('QoderAdapter：CLI 部分目录即时展示但不剪枝/覆盖完整历史；失败和重启后回完整缓存', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qoder-adapter-catalog-')); t.after(() => rm(root, { recursive: true, force: true }))
  const kernel = new URL('./kernel.mjs', import.meta.url).href
  const hooks = registerHooks({ resolve: (id, context, next) => id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, context) })
  t.after(() => hooks.deregister())
  const { build } = await import('esbuild'), built = join(root, 'adapter.mjs')
  await build({ entryPoints: [fileURLToPath(new URL('../vendor/channel-pack/src/qoder-adapter.ts', import.meta.url))], outfile: built,
    bundle: true, platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'] })
  const { QoderAdapter, registerQoderLlm, qoderRateBadge } = await import(pathToFileURL(built).href)
  await t.test('实时目录错峰倍率随 UTC+8 时段切换，异常促销保留原读数', async () => {
    const { toQoderModelRow } = await import('../vendor/channel-pack/src/qoder-model-list.ts')
    const promotion = { active: true, discount_factor: '0.4', before_promotion_price_factor: 0.5,
      timezone: 'Asia/Singapore', window_start: '22:00', window_end: '08:00' }
    const live = toQoderModelRow({ key: 'qmodel_38max', price_factor: 0.2, original_price_factor: '0.5', promotion })
    assert.equal(live.originalPriceFactor, 0.5)
    assert.equal(qoderRateBadge(live, new Date('2026-12-23T22:00:00+08:00')).text.zh, 'x0.20')
    assert.equal(qoderRateBadge(live, new Date('2026-12-24T08:00:00+08:00')).text.zh, '参考 x0.50')
    for (const invalid of [{ window_end: '25:00' }, { discount_factor: false }, { timezone: 'UTC' }]) {
      const row = toQoderModelRow({ key: 'm', price_factor: 0.3, promotion: { ...promotion, ...invalid } })
      assert.equal(qoderRateBadge(row).text.zh, '参考 x0.30')
    }
  })
  const cache = join(root, 'catalog.json'), prior = [{ id: 'previous-verified', name: 'Verified', contextWindow: 250000 },
    { id: 'old', name: 'Omitted', contextWindow: 400000 }]
  await saveQoderCatalog(cache, prior)
  const before = await readFile(cache, 'utf8'); let reply = ok(table('Verified', 'Unmapped'))
  const options = { resolveCredential: async () => undefined, fetchImpl: () => assert.fail('测试不得打上游'), product: QODER_CN,
    cliCatalogFile: cache, runQoderCli: async () => reply }
  const adapter = new QoderAdapter(options), ids = a => a.listAllModels().map(m => m.id)
  assert.deepEqual(ids(adapter), ['previous-verified', 'old']); assert.equal(adapter.isRemoteCatalog(), false)
  let r = await adapter.refreshRemoteModels(); assert.equal(r.source, 'remote'); assert.equal(r.issue, 'partial-model-keys')
  assert.deepEqual(ids(adapter), ['previous-verified']); assert.equal(adapter.listAllModels()[0].contextWindow, 250000)
  assert.equal(adapter.isRemoteCatalog(), false); assert.equal(await readFile(cache, 'utf8'), before)
  assert.deepEqual(ids(new QoderAdapter(options)), ['previous-verified', 'old'])
  reply = ok('NAME ID\nchanged format'); r = await adapter.refreshRemoteModels()
  assert.equal(r.source, 'cached'); assert.equal(r.issue, 'invalid-format'); assert.equal(adapter.isRemoteCatalog(), false)
  assert.deepEqual(ids(adapter), ['previous-verified', 'old'])
  reply = ok(table('Qwen4-Max')); await adapter.refreshRemoteModels()
  assert.deepEqual(ids(adapter), ['qmodel_latest']); assert.equal(adapter.isRemoteCatalog(), false); assert.equal(await readFile(cache, 'utf8'), before)
  reply = ok(table('Current (confirmed-key)', 'Fast')); await adapter.refreshRemoteModels()
  assert.equal(adapter.isRemoteCatalog(), true); assert.deepEqual(ids(new QoderAdapter(options)), ['confirmed-key', 'fast'])
  reply = { code: 1, stdout: '', stderr: 'Not logged in.' }; r = await adapter.refreshRemoteModels()
  assert.equal(r.source, 'cached'); assert.equal(r.issue, 'login-required'); assert.equal(adapter.isRemoteCatalog(), false)
  const fresh = new QoderAdapter({ ...options, cliCatalogFile: undefined })
  reply = ok(table('Qwen4-Max', 'Unmapped')); await fresh.refreshRemoteModels(); assert.deepEqual(ids(fresh), ['qmodel_latest'])
  reply = ok(table('Unmapped')); r = await fresh.refreshRemoteModels(); assert.equal(r.source, 'fallback'); assert.equal(r.issue, 'no-model-key')
  let dispose, started, lifetime
  const ready = new Promise(resolve => { started = resolve })
  const mounted = registerQoderLlm({ effect: fn => { dispose = fn() }, llm: { registerAdapter() {} } }, { ...options, cliCatalogFile: undefined,
    runQoderCli: async signal => { lifetime = signal; started(); return new Promise(resolve => signal.addEventListener('abort', () => resolve({ code: 1, stdout: '', stderr: '', spawnError: 'aborted' }), { once: true })) } })
  const inFlight = mounted.refreshRemoteModels(); await ready; dispose(); await inFlight
  assert.equal(lifetime.aborted, true); assert.equal(mounted.isRemoteCatalog(), false)
})

test('Qoder 加密端点 parameters：思考档位带预算，关闭统一发 none（对齐官方 lma）', async () => {
  const { buildQoderInferPayload, reasoningBudgetFor } = await import('../vendor/channel-pack/src/qoder-request.ts')
  // 官方 effortFromBudget 的逆：<=1024 low | <=8192 medium | <=24576 high | <=49152 xhigh | else max
  assert.equal(reasoningBudgetFor('low'), 1024)
  assert.equal(reasoningBudgetFor('medium'), 8192)
  assert.equal(reasoningBudgetFor('high'), 24_576)
  assert.equal(reasoningBudgetFor('xhigh'), 49_152)
  assert.equal(reasoningBudgetFor('max'), 65_536)
  assert.equal(reasoningBudgetFor('nonsense'), undefined, '未知档位不发预算，交给上游默认')

  const params = effort => buildQoderInferPayload({ modelKey: 'GLM-5.4', userText: 'hi', reasoningEffort: effort }, 'fixed-id').parameters
  // 选档必须同时给预算 —— 只发 effort/enable_thinking 时上游按「无预算」处理，回包无 reasoning_content。
  assert.deepEqual(params('high'), { reasoning_effort: 'high', reasoning_budget_tokens: 24_576, enable_thinking: true })
  assert.deepEqual(params('max'), { reasoning_effort: 'max', reasoning_budget_tokens: 65_536, enable_thinking: true })
  // DSH 规范名 off 必须翻成上游唯一认识的 none，且不发预算。
  assert.deepEqual(params('off'), { reasoning_effort: 'none', enable_thinking: false })
  assert.deepEqual(params('none'), { reasoning_effort: 'none', enable_thinking: false })
  // 没有档位时一个思考键都不发（官方 lma 的同一判据）。
  assert.deepEqual(params(undefined), {})
})

test('Qoder 上下文档位按渠道声明为 200K/400K/1M，不改全局默认表', async () => {
  const { qodercn } = await import('../src/client/providers/qodercn.js')
  // 上游目录的 `context_config` 实测就是这三档；与全局默认表（256K/512K）不同，
  // 所以按渠道声明，避免某个渠道的口径改写所有渠道。
  assert.deepEqual(qodercn.caps.contextTiers.map(t => [t.label, t.tokens]), [
    ['200K', 200_000], ['400K', 400_000], ['1M', 1_000_000],
  ])
})

test('Qoder 目录解析对齐客户端：取 assistant 组、窗口取 context_config 默认档、URL 带 Encode=1', async () => {
  const { QODER_MODEL_LIST_PATH, parseQoderModelList } = await import('../vendor/channel-pack/src/qoder-model-list.ts')
  assert.match(QODER_MODEL_LIST_PATH, /Encode=1$/, '与官方用法一致')
  // 客户端按 assistant → developer → chat 取第一个非空组。
  const models = parseQoderModelList({
    chat: [{ key: 'from_chat', display_name: 'X' }],
    assistant: [{ key: 'gmodel_latest', display_name: 'GLM-5.4', price_factor: 0.8, max_input_tokens: 180_000,
      context_config: { '1M': { token_count: 1_000_000 }, '200K': { token_count: 200_000, is_default: true }, '400K': { token_count: 400_000 } } }],
    developer: [{ key: 'from_developer', display_name: 'Y' }],
  })
  assert.deepEqual(models.map(m => m.id), ['gmodel_latest'], 'assistant 优先')
  // 窗口取默认档 200K，而不是 max_input_tokens 的 180K（含输出预留）。
  assert.equal(models[0].contextWindow, 200_000)
  assert.deepEqual(models[0].contextOptions, [200_000, 400_000, 1_000_000])
  assert.equal(models[0].priceFactor, 0.8)
  // 一组都没有 → null（调用方据此回退，不猜）。
  assert.equal(parseQoderModelList({ chat: [], assistant: [], developer: [] }), null)
})

test('Qoder alternate context fields: accept advertised choices only, prefer rich config', async () => {
  const { toQoderModelRow } = await import('../vendor/channel-pack/src/qoder-model-list.ts')
  const row = fields => toQoderModelRow({ key: 'fixture', ...fields })
  const flat = row({ available_context_windows: [400_000, '200000', 0, 400_000, false, 11_000_000], default_context_window: '400000' })
  assert.deepEqual(flat.contextOptions, [200_000, 400_000])
  assert.equal(flat.contextWindow, 400_000)
  assert.equal(row({ availableContextWindows: [200_000], defaultContextWindow: 123 }).contextWindow, 200_000)
  for (const flag of ['1', 1]) {
    const rich = row({ contextConfig: { a: { token_count: 200_000 }, b: { token_count: 400_000, is_default: flag } }, available_context_windows: [1_000_000] })
    assert.deepEqual(rich.contextOptions, [200_000, 400_000]); assert.equal(rich.contextWindow, 400_000)
  }
})

test('Qoder 目录不发布 enable:false，禁用首条也不遮蔽同 key 的启用行', async () => {
  const { parseQoderModelList } = await import('../vendor/channel-pack/src/qoder-model-list.ts')
  const rows = parseQoderModelList({ assistant: [
    { key: 'same', display_name: 'Disabled', enable: false },
    { key: 'same', display_name: 'Enabled', enable: true },
    { key: 'off', enable: false },
  ] })
  assert.deepEqual(rows.map(row => [row.id, row.name]), [['same', 'Enabled']])
})

test('rich Qoder context options survive a restart without inventing legacy tiers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qoder-context-'))
  const file = join(root, 'catalog.json')
  try {
    await saveQoderCatalog(file, [
      { id: 'qfmodel', name: 'Fresh', contextWindow: 200_000, contextOptions: [200_000, 400_000] },
      { id: 'new', name: 'New', contextWindow: 256_000, contextOptions: [256_000], supportsImage: true, supportsThinking: true, efforts: ['low', 'high'], defaultEffort: 'high', supportsDisable: true },
      { id: 'old-model', name: 'Legacy', contextWindow: 200_000 },
    ])
    const [fresh, novel, legacy] = readQoderCatalog(file, fallback)
    assert.equal(fresh.contextWindow, 200_000)
    assert.deepEqual(fresh.contextOptions, [200_000, 400_000])
    assert.equal(novel.contextWindow, 256_000)
    assert.deepEqual(novel.contextOptions, [256_000])
    assert.equal(novel.supportsImage, true)
    assert.equal(novel.supportsThinking, true)
    assert.deepEqual(novel.efforts, ['low', 'high'])
    assert.equal(novel.defaultEffort, 'high')
    assert.equal(novel.supportsDisable, true)
    assert.equal(legacy.contextOptions, undefined)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Qoder missing or malformed price never becomes the free rate', async () => {
  const { toQoderModelRow } = await import('../vendor/channel-pack/src/qoder-model-list.ts')
  for (const price of [undefined, null, '', '  ', false, [], -5]) {
    assert.equal(toQoderModelRow({ key: 'fixture', price_factor: price }).priceFactor, undefined)
  }
  for (const price of [0, '0', 0.4, '0.4']) {
    assert.equal(toQoderModelRow({ key: 'fixture', price_factor: price }).priceFactor, Number(price))
  }
})
