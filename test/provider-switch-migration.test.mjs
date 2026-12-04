// 提供方开关的「升级采纳」：0.8.6 新增的开关对老安装缺键，按关闭处理会让
// 升级用户的渠道全部消失（真实事故）。这里锁死三件事：
// 1. 老安装（有账号 + 状态文件没有 enabled 键）升级后恢复启用；
// 2. 新装（没有账号）不会被误开，之后添加账号也不会被自动启用（标记只跑一次）；
// 3. 用户显式关闭过的渠道不被迁移覆盖。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateProviderSwitches } from '../lib/provider-switch-migration.js'
import { createManagedChannelManager } from '../lib/managed-channel.js'
import { loomySpec } from '../lib/managed-providers/loomy.js'

const readJson = async file => JSON.parse(await readFile(file, 'utf8'))

function memoryHost() {
  const store = new Map()
  return {
    store,
    credentials: {
      async resolve(ref) { return store.has(ref) ? { value: store.get(ref) } : null },
      async set(ref, value) { store.set(ref, value) },
      async delete(ref) { store.delete(ref) },
    },
    llm: { registerAdapter: () => () => {}, emitAdaptersUpdated() {} },
  }
}

test('迁移：老安装（有账号 + 状态文件无 enabled 键）恢复启用，新装不被误开', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'provider-switch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const markerFile = join(dir, 'provider-switch-migration.json')
  const legacyState = join(dir, 'loomy-state.json')
  const freshState = join(dir, 'codearts-state.json')
  const disabledState = join(dir, 'astudio-state.json')
  await writeFile(legacyState, JSON.stringify({ note: '0.8.6 之前写下的文件，没有 enabled 键' }))
  await writeFile(disabledState, JSON.stringify({ enabled: false }))

  const adopted = []
  const candidates = [
    { id: 'loomy', stateFile: legacyState, hasAccounts: async () => true, enable: async () => { adopted.push('loomy') } },
    { id: 'codearts', stateFile: freshState, hasAccounts: async () => false, enable: async () => { adopted.push('codearts') } },
    { id: 'astudio', stateFile: disabledState, hasAccounts: async () => true, enable: async () => { adopted.push('astudio') } },
  ]
  const first = await migrateProviderSwitches({ markerFile, candidates })
  assert.deepEqual(first.adopted, ['loomy'], '只采纳「有账号且从未显式设置」的老安装')
  assert.deepEqual(adopted, ['loomy'])
  assert.equal((await readJson(markerFile)).version, 1)

  // 只跑一次：新装后来添加了账号，也不会被自动启用。
  const second = await migrateProviderSwitches({ markerFile, candidates: [
    { id: 'codearts', stateFile: freshState, hasAccounts: async () => true, enable: async () => { adopted.push('codearts') } },
  ] })
  assert.equal(second.skipped, true)
  assert.deepEqual(adopted, ['loomy'], '标记存在后不再采纳')
})

test('迁移：任何一步失败都不抛错、不写标记（下次启动重试）', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'provider-switch-fail-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const markerFile = join(dir, 'provider-switch-migration.json')
  const logs = []
  const result = await migrateProviderSwitches({
    markerFile,
    candidates: [{ id: 'loomy', stateFile: join(dir, 'loomy-state.json'), hasAccounts: async () => true, enable: async () => { throw new Error('boom') } }],
    log: message => logs.push(message),
  })
  assert.deepEqual(result.adopted, [])
  assert.match(logs.join('\n'), /loomy/)
  await assert.rejects(readFile(markerFile, 'utf8'), /ENOENT/, '失败不得留下「已完成」标记')
})

test('迁移与自管 reader：损坏/错型状态保持关闭且不覆盖；缺文件才可按账号采纳', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'provider-switch-corrupt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const invalidStates = ['{not-json', '[]', 'null', '{"enabled":"yes"}', '{"enabled":null}']
  for (const [index, raw] of invalidStates.entries()) {
    const stateFile = join(dir, `invalid-${index}.json`)
    await writeFile(stateFile, raw)
    let enabled = 0
    const result = await migrateProviderSwitches({
      markerFile: join(dir, `marker-${index}.json`),
      candidates: [{ id: 'loomy', stateFile, hasAccounts: async () => true, enable: async () => { enabled += 1 } }],
    })
    assert.deepEqual(result.adopted, [], raw)
    assert.equal(enabled, 0, '损坏/错型不得被当成合法旧对象采纳')
    assert.equal(await readFile(stateFile, 'utf8'), raw, '原文件必须逐字保留')

    const manager = createManagedChannelManager(memoryHost(), loomySpec, {
      stateFile, catalogFile: join(dir, `catalog-${index}.json`), modelSettingsFile: join(dir, `models-${index}.json`),
      createAdapter: async ({ providerId }) => ({ providerIds: [providerId], adapter: { id: providerId } }),
      fetch: async () => Response.json({ code: '000000', data: [] }),
    })
    try {
      assert.equal((await manager.call('managed.snapshot', { provider: 'loomy' })).enabled, false, raw)
    } finally { manager.dispose() }
  }

  const missingState = join(dir, 'missing.json')
  const adopted = []
  const result = await migrateProviderSwitches({
    markerFile: join(dir, 'marker-missing.json'),
    candidates: [{ id: 'loomy', stateFile: missingState, hasAccounts: async () => true, enable: async () => { adopted.push('loomy') } }],
  })
  assert.deepEqual(result.adopted, ['loomy'], '缺文件 + 已有账号仍是可迁移的老安装')
  assert.deepEqual(adopted, ['loomy'])
})

test('自管状态文件：存在但没有 enabled 键 = 升级前写的 → 视为启用；文件不存在 = 新装 → 关闭', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-switch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'loomy-state.json')
  const create = () => createManagedChannelManager(memoryHost(), loomySpec, {
    stateFile, catalogFile: join(dir, 'catalog.json'), modelSettingsFile: join(dir, 'models.json'),
    createAdapter: async ({ providerId }) => ({ providerIds: [providerId], adapter: { id: providerId } }),
    fetch: async () => Response.json({ code: '000000', data: [] }),
  })

  const fresh = create()
  try {
    assert.equal((await fresh.call('managed.snapshot', { provider: 'loomy' })).enabled, false, '新装默认关闭')
  } finally { fresh.dispose() }

  await writeFile(stateFile, JSON.stringify({ note: 'legacy' }))
  const legacy = create()
  try {
    assert.equal((await legacy.call('managed.snapshot', { provider: 'loomy' })).enabled, true, '老状态文件缺键 → 升级前是启用')
  } finally { legacy.dispose() }

  await writeFile(stateFile, JSON.stringify({ enabled: false }))
  const disabled = create()
  try {
    assert.equal((await disabled.call('managed.snapshot', { provider: 'loomy' })).enabled, false, '显式关闭必须保留')
  } finally { disabled.dispose() }
})

test('账号池（Raccoon / Qoder CN / TRAE）：老文档缺键视为启用，新装缺键仍关闭', async t => {
  const { registerHooks } = await import('node:module')
  const kernel = new URL('./kernel.mjs', import.meta.url).href
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return specifier.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(specifier, context)
  } })
  const scratch = await mkdtemp(join(tmpdir(), 'pack-legacy-'))
  const previous = { home: process.env.DSH_HOME, dir: process.env.DSH_CHANNEL_PACK_STATE_DIR }
  process.env.DSH_HOME = scratch
  process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
  t.after(async () => {
    process.env.DSH_HOME = previous.home
    process.env.DSH_CHANNEL_PACK_STATE_DIR = previous.dir
    hooks.deregister?.()
    await rm(scratch, { recursive: true, force: true })
  })
  const stateDir = join(scratch, 'channel-pack')
  const stateFile = join(stateDir, 'state.json')
  const services = {
    profileContext: { home: scratch },
    credentials: { resolve: async () => undefined, describe: async () => undefined, set: async () => {}, unset: async () => {} },
    llm: { registerAdapter() {}, listProviders: () => [], listModels: async () => [] },
    connection: { fetch: { register() { throw new Error('native-only must not mount HTTP RPC') } } },
  }
  const ctx = { ...services, logger: { info() {}, warn() {}, error() {}, debug() {} }, get: key => services[key],
    on() {}, provide(key, value) { this[key] = services[key] = value }, effect() {},
    inject(deps, fn) { if (deps.every(dep => services[dep])) fn(this) }, emit() {} }
  const { mountBackend } = await import('../lib/backend.js')

  // 老文档：有账号、没有 providerEnabled 键（0.8.6 之前写下的）。
  await mkdir(stateDir, { recursive: true })
  await writeFile(stateFile, JSON.stringify({ accounts: [], disabledModels: {}, modelParams: {}, gatewayEnabled: true, providerOrder: [] }))
  const legacy = mountBackend(ctx, () => {}, {})
  assert.equal(new legacy.constructor(ctx).isProviderEnabled('trae'), true, '升级前是启用 → 采纳为启用')
  await new Promise(resolve => setImmediate(resolve))
  const saved = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(saved.providerEnabled.trae, true, '采纳结果要落盘')
  assert.equal(saved.providerEnabledLegacy, true, 'legacy 标记跟着落盘，其余渠道继续按老语义')

  // 新装文档（providerEnabled 键存在但为空）→ 缺键按关闭。
  await writeFile(stateFile, JSON.stringify({ accounts: [], disabledModels: {}, modelParams: {}, providerEnabled: {}, providerEnabledLegacy: false }))
  const fresh = mountBackend(ctx, () => {}, {})
  assert.equal(new fresh.constructor(ctx).isProviderEnabled('trae'), false, '新装缺键仍是关闭')
  legacy.dispose?.()
  fresh.dispose?.()
})
