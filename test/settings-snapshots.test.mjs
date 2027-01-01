// 宿主设置快照：游标、重启恢复、共用模式与媒体字段的兼容（设计 §16 测试矩阵点名的用例）。
// 装配真实 web-host，经它注册的 /api/unified-router 路由读写；凭据、fetch 与宿主服务是替身，
// 不访问网络、不读取真实凭据。
//
// 「媒体诊断字段」指快照里与付费媒体有关的布尔位：
// - automation.status 的 config.audioTools / videoGeneration（全局硬闸）与
//   config.providers[<渠道>].audioTools / videoGeneration（渠道显式许可）；
// - apikey.snapshot 的 toolsSupported / toolsEnabled / toolsRegistered（能力工具开关，以及
//   「开关已开但是否真的注册到了宿主」这一诊断位——界面据此显示「待注册」）。
//
// 这些用例按生产配置启用启动采集与写后重采集（autoCollect:true）：API Key 渠道的快照条目正是
// 由它们产生的。读取前先等一轮采集完成，再断言游标。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import vm from 'node:vm'
import { CHANNEL_SPECS } from '../lib/channel-specs.js'
import { KEYS, createCredentials, jsonResponse, mediaHost, reactHarness, until } from './media-host-fixture.mjs'

const AUTOMATION = 'automation/automation.status'
const snapshotOf = provider => `${provider}/apikey.snapshot`
const UNISOUND = 'https://maas-api.unisound.com'
const PACKS = CHANNEL_SPECS.filter(spec => spec.kind === 'pack').map(spec => spec.id)

// 云知声假上游：目录、音色查询与合成任务。能力工具的三个诊断位在它（以及 Agnes、百炼的生图工具）的快照上出现。
async function unisoundUpstream(url, init = {}) {
  if (url === `${UNISOUND}/anthropic/v1/models?limit=1000`) return jsonResponse({ data: [{ id: 'u2-tts' }, { id: 'u2-asr' }] })
  if (url === `${UNISOUND}/v1/audio/voices/query`) return jsonResponse({ base_resp: { status_code: 0 }, system_voice: [{ voice_id: 'sys-1' }], voice_cloning: [] })
  if (url === `${UNISOUND}/v1/audio/speech/tasks` && init.method === 'POST') return jsonResponse({ base_resp: { status_code: 0 }, task_id: 'tts-1' })
  return null
}
/** 按生产配置装配，并等启动采集跑完一轮（之后游标只随写入变化）。 */
async function collectingHost(t, options = {}) {
  const h = await mediaHost(t, { autoCollect: true, fetch: unisoundUpstream, ...options })
  await h.call('settings.refresh', { provider: 'all', wait: true })
  return h
}
/** 保存 Key、打开能力工具与语音许可。 */
async function configureUnisound(h) {
  await h.call('apikey.setKey', { provider: 'unisound', apiKey: KEYS.unisound })
  await h.call('apikey.setToolsEnabled', { provider: 'unisound', enabled: true })
  await h.openGate('unisound', 'audio')
}
/** 某条快照的条目；不存在时抛错（调用方声明它必须已经在场）。 */
function entryOf(snapshot, key) {
  const entry = snapshot.entries?.[key]
  assert.ok(entry, `快照里应有 ${key}`)
  return entry
}
const toolsOf = entry => [entry.value.toolsSupported, entry.value.toolsEnabled, entry.value.toolsRegistered]
/** 当前注册在宿主工具服务上的云知声通用能力工具（音频合成/转写已并入 audio_generate / audio_transcribe）。 */
const UNISOUND_TOOL_NAMES = ['voice_list', 'voice_clone', 'document_parse', 'image_extract']
const unisoundTools = h => [...h.tools.registered.keys()].filter(name => UNISOUND_TOOL_NAMES.includes(name))
/** 等到某条快照已经写进落盘文件（重启恢复读的就是它）。 */
async function persisted(h, ...keys) {
  await until(async () => {
    if (!existsSync(join(h.dir, 'settings.json'))) return false
    const entries = JSON.parse(await readFile(join(h.dir, 'settings.json'), 'utf8')).entries ?? {}
    return keys.every(key => Object.hasOwn(entries, key))
  }, { label: `${keys.join('、')} 落盘` })
  return readFile(join(h.dir, 'settings.json'), 'utf8')
}

test('共用模式：首屏 settings.snapshot 一次给出自动化配置与渠道快照，媒体字段照常、账号池渠道不进名单', async t => {
  const h = await collectingHost(t)
  await configureUnisound(h)
  await h.call('settings.refresh', { provider: 'all', wait: true })
  const first = await h.call('settings.snapshot', {})
  assert.equal(typeof first.cursor, 'string')
  assert.equal(typeof first.entries, 'object', '不带游标的首读给出全部条目')

  const automation = entryOf(first, AUTOMATION).value
  // 付费媒体双闸：全局硬闸 × 渠道显式许可，两者都为 true 才授权；未打开的模态缺省关闭。
  assert.equal(automation.config.audioTools, true)
  assert.equal(automation.config.videoGeneration, false)
  assert.deepEqual(automation.config.providers.unisound, { audioTools: true })
  // 共用模式下账号池由原插件负责：pack 渠道不进名单（自管渠道照常）；API Key 渠道的媒体字段不受影响。
  assert.ok(PACKS.length > 0)
  assert.equal(automation.quotaProviders.some(id => PACKS.includes(id)), false, '共用模式不转发账号池渠道')
  assert.deepEqual(automation.unifiedModelProviders, [], '统一模型开关只在独立模式提供')

  const unisound = entryOf(first, snapshotOf('unisound'))
  assert.deepEqual(toolsOf(unisound), [true, true, true], '能力工具已注册到宿主工具服务')
  assert.equal(unisound.value.hasApiKey, true)
  assert.equal(unisound.value.catalogSource, 'remote')
  assert.equal(typeof unisound.at, 'number', '已采集的条目带采集时刻')
  // 能力工具诊断位跟随渠道是否声明了工具（含各渠道的生图工具），与媒体许可是两组独立的开关。
  for (const provider of ['agnes', 'bailian']) assert.deepEqual(toolsOf(entryOf(first, snapshotOf(provider))), [true, false, false], `${provider} 声明了能力工具，缺省关闭`)
  assert.equal(entryOf(first, snapshotOf('stepfun')).value.toolsSupported, undefined, 'stepfun 未声明能力工具：不写诊断字段')
})

test('游标：快照未变化时不再下发条目；媒体开关写入后游标前进并带回更新后的条目', async t => {
  const h = await collectingHost(t)
  await configureUnisound(h)
  await h.call('settings.refresh', { provider: 'all', wait: true })
  const first = await h.call('settings.snapshot', {})
  const unchanged = await h.call('settings.snapshot', { cursor: first.cursor })
  assert.equal(unchanged.cursor, first.cursor)
  assert.equal(unchanged.entries, null, '游标相同：没有条目要更新')

  // 关闭渠道许可：只有该渠道的许可变化，全局硬闸不动；显式 false 保留在条目里。
  await h.call('automation.setConfig', { provider: 'unisound', audioTools: false })
  const next = await h.call('settings.snapshot', { cursor: first.cursor })
  assert.notEqual(next.cursor, first.cursor, '写入推动游标')
  assert.equal(entryOf(next, AUTOMATION).value.config.providers.unisound.audioTools, false)
  assert.equal(entryOf(next, AUTOMATION).value.config.audioTools, true, '全局硬闸不受渠道许可影响')
  assert.equal((await h.call('settings.snapshot', { cursor: next.cursor })).entries, null, '新游标稳定')

  // 关闭能力工具开关：诊断位随写后更新立即反映（工具随即从宿主注销），不必等下一轮定时采集。
  await h.call('apikey.setToolsEnabled', { provider: 'unisound', enabled: false })
  const afterTools = entryOf(await h.call('settings.snapshot', {}), snapshotOf('unisound'))
  assert.deepEqual(toolsOf(afterTools), [true, false, false])
  assert.deepEqual(unisoundTools(h), [], '开关关闭：云知声的能力工具随即从宿主注销')
  await h.call('settings.refresh', { provider: 'unisound', wait: true })
  assert.deepEqual(toolsOf(entryOf(await h.call('settings.snapshot', {}), snapshotOf('unisound'))), [true, false, false], '重新采集后诊断位一致')
})

test('凭据边界：读取结果与落盘快照都不含 Key 原文；换 Key 后目录来源立即回落，工具开关与注册状态不变', async t => {
  const h = await collectingHost(t)
  await configureUnisound(h)
  await h.call('settings.refresh', { provider: 'unisound', wait: true })
  const rotated = 'sk-fixture-uni-0002'
  await h.call('apikey.setKey', { provider: 'unisound', apiKey: rotated })
  const snapshot = await h.call('settings.snapshot', {})
  const unisound = entryOf(snapshot, snapshotOf('unisound'))
  assert.equal(unisound.value.hasApiKey, true)
  assert.equal(unisound.value.catalogSource, 'fallback', '新 Key 的目录尚未采集：不沿用旧 Key 的目录')
  assert.equal(unisound.value.catalogError, false)
  assert.deepEqual(toolsOf(unisound), [true, true, true], '换 Key 不改用户的工具开关，工具仍注册在宿主上')
  const disk = await persisted(h, snapshotOf('unisound'))
  for (const secret of [KEYS.unisound, rotated]) {
    assert.equal(JSON.stringify(snapshot).includes(secret), false, '快照读取结果不含 Key 原文')
    assert.equal(disk.includes(secret), false, '落盘快照不含 Key 原文')
  }
  await h.call('settings.refresh', { provider: 'unisound', wait: true })
  assert.equal(entryOf(await h.call('settings.snapshot', {}), snapshotOf('unisound')).value.catalogSource, 'remote')
})

test('重启恢复：落盘快照在重启后无需采集即可读回，媒体字段与采集时刻原样保留；重采集后诊断位反映新进程的真实注册状态', async t => {
  // 关闭后台自动采集，避免断言与重启之间又写入一轮新快照，导致时间戳比较出现竞态。
  const first = await mediaHost(t, { autoCollect: false, fetch: unisoundUpstream })
  await configureUnisound(first)
  await first.call('settings.refresh', { provider: 'all', wait: true })
  const before = entryOf(await first.call('settings.snapshot', {}), snapshotOf('unisound'))
  await persisted(first, snapshotOf('unisound'), AUTOMATION)
  await first.dispose()

  // 重启：同一状态目录、同一份持久凭据，尚未做任何采集。
  const restarted = await mediaHost(t, { dir: first.dir, credentials: first.host.credentials, fetch: unisoundUpstream, autoCollect: false })
  const restored = await restarted.call('settings.snapshot', {})
  const automation = entryOf(restored, AUTOMATION).value
  assert.equal(automation.config.audioTools, true)
  assert.deepEqual(automation.config.providers.unisound, { audioTools: true })
  const unisound = entryOf(restored, snapshotOf('unisound'))
  // 数据新鲜度是快照的采集时刻，不是这次读取的时刻：重启不会把旧读数伪装成新采集。
  assert.equal(unisound.at, before.at)
  assert.equal(unisound.stale, false)
  assert.deepEqual(toolsOf(unisound), toolsOf(before), '恢复的是重启前采集到的读数')

  // 新进程重新采集：管理器首次加载即注册能力工具，诊断位如实反映新进程的状态。
  assert.deepEqual(unisoundTools(restarted), [], '重启后的进程尚未注册任何云知声工具')
  await restarted.call('settings.refresh', { provider: 'unisound', wait: true })
  const recollected = entryOf(await restarted.call('settings.snapshot', {}), snapshotOf('unisound'))
  assert.ok(recollected.at > unisound.at, '重新采集推进数据新鲜度')
  assert.equal(recollected.value.hasApiKey, true, '凭据是持久的：重启后 Key 仍在')
  assert.deepEqual(toolsOf(recollected), [true, true, true])
})

test('旧版快照兼容：自动化配置的媒体许可以当前配置为准（缺省关闭）；渠道快照的工具诊断位先按旧读数恢复、重采集后校正', async t => {
  const scratch = await mediaHost(t)
  const dir = scratch.dir
  await scratch.dispose()
  // 旧版本写下的快照声称媒体已授权、工具已注册，但当前的配置与渠道状态里并没有这些设置。
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ version: 1, entries: {
    [AUTOMATION]: { at: 1, value: { config: { audioTools: true, videoGeneration: true, autoCheckin: true, autoClaimRewards: true, providers: { unisound: { audioTools: true } } },
      quotaProviders: PACKS.slice(0, 1), unifiedModelProviders: ['raccoon'], tasks: {} } },
    [snapshotOf('unisound')]: { at: 1, value: { provider: 'unisound', hasApiKey: true, toolsSupported: true, toolsEnabled: true, toolsRegistered: true, models: [] } },
  } }))
  const upgraded = await mediaHost(t, { dir, fetch: unisoundUpstream, credentials: createCredentials({ UNIFIED_ROUTER_UNISOUND_API_KEY: KEYS.unisound }) })
  const restored = (await upgraded.call('settings.snapshot', {})).entries
  const config = entryOf({ entries: restored }, AUTOMATION).value
  // 付费媒体 fail-closed：自动化配置以当前配置文件为准，不采信旧快照里的已授权声明。
  assert.equal(config.config.audioTools, false)
  assert.equal(config.config.videoGeneration, false)
  assert.equal(config.config.autoCheckin, true, '与媒体无关的旧设置照常恢复')
  assert.equal(config.config.providers.unisound, undefined, '旧的媒体许可覆盖不带入当前配置')
  assert.ok(!config.quotaProviders.some(id => PACKS.includes(id)), '账号池专属名单按当前后端模式重新裁定：共用模式为空')
  // 渠道快照条目按落盘读数原样恢复：恢复时渠道管理器尚未加载，宿主无从得知当前的工具开关，
  // 因此旧读数会先原样出现，由随后的一轮采集按渠道状态文件（缺省关闭）校正。
  assert.deepEqual(toolsOf(entryOf({ entries: restored }, snapshotOf('unisound'))), [true, true, true])
  await upgraded.call('settings.refresh', { provider: 'unisound', wait: true })
  assert.deepEqual(toolsOf(entryOf(await upgraded.call('settings.snapshot', {}), snapshotOf('unisound'))), [true, false, false], '重新采集后诊断位取自渠道状态文件，不采信旧快照的已注册声明')
})

test('只读读取：已采集的条目由落盘快照供给并附采集时刻；宿主尚未采集时新鲜度为空；不带的读取走实时路径', async t => {
  const h = await collectingHost(t)
  await configureUnisound(h)
  await h.call('settings.refresh', { provider: 'all', wait: true })
  const served = await h.call('apikey.snapshot', { provider: 'unisound', snapshot: true })
  assert.equal(typeof served.snapshot.at, 'number')
  assert.equal(served.snapshot.stale, false)
  assert.deepEqual([served.toolsSupported, served.toolsEnabled, served.toolsRegistered], [true, true, true])
  // 尚未配置 Key 的渠道同样有采集时刻：读数是「没有 Key」，不是「没采集过」。
  const withoutKey = await h.call('apikey.snapshot', { provider: 'agnes', snapshot: true })
  assert.equal(typeof withoutKey.snapshot.at, 'number')
  assert.equal(withoutKey.hasApiKey, false)
  // 不带 snapshot 的读取会触发采集，属于受保护的写类请求，返回形状不带数据新鲜度标记。
  const live = await h.call('apikey.snapshot', { provider: 'agnes' })
  assert.equal('snapshot' in live, false)

  // 宿主还没采集过这份资源（全新安装、首轮采集未完成）：新鲜度为空，客户端据此回落一次实时读取并请宿主补采。
  const idle = await mediaHost(t, { fetch: unisoundUpstream })
  const fresh = await idle.call('apikey.snapshot', { provider: 'unisound', snapshot: true })
  assert.deepEqual({ ...fresh.snapshot }, { at: null, stale: false })
})

test('客户端消费：共用模式下 store 从真实宿主快照拿到媒体双闸与工具诊断位，读取本身不访问上游', async t => {
  const h = await collectingHost(t)
  await configureUnisound(h)
  await h.call('settings.refresh', { provider: 'all', wait: true })
  const react = reactHarness()
  t.after(() => react.dispose())
  let client
  const context = { URL, AbortController, AbortSignal, crypto: globalThis.crypto, setTimeout, clearTimeout, setImmediate, navigator: {},
    window: { __ModuleLoader__: { load(spec) { client = spec.factory(name => { if (name === 'react') return react; throw new Error(`unexpected module ${name}`) }) } } } }
  vm.runInNewContext(await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'), context, { filename: 'client.js' })
  const requests = []
  // 客户端与宿主之间只隔着宿主自己的 RPC 路由（与真实部署一致）。
  const store = client.createRouterStore((method, payload) => { requests.push({ method, payload: { ...payload } }); return h.rpc(method, payload) }, 'unisound')
  t.after(() => store.dispose())
  const upstreamBefore = h.upstream.calls.length
  await store.load()
  await store.readHostSnapshots()
  // store 在 vm 沙箱中创建对象（跨 realm 原型），用形状断言而非 deepStrictEqual。
  const state = store.getSnapshot()
  const automation = JSON.parse(JSON.stringify(state.automation))
  assert.equal(automation.config.audioTools, true)
  assert.equal(automation.config.videoGeneration, false)
  assert.deepEqual(automation.config.providers.unisound, { audioTools: true })
  const card = JSON.parse(JSON.stringify(state.apikeys.unisound))
  assert.equal(card.toolsSupported, true)
  assert.equal(card.toolsEnabled, true)
  assert.equal(card.toolsRegistered, true, '开关已开且工具确已注册：界面不显示「待注册」')
  assert.equal(card.hasApiKey, true)
  assert.equal(card.ready, true)
  // 客户端对 API Key 渠道的首屏读取带 snapshot:true；这一轮读取没有产生任何上游请求。
  const reads = requests.filter(request => request.method === 'apikey.snapshot')
  assert.ok(reads.length >= 1)
  assert.ok(reads.every(request => request.payload.snapshot === true && request.payload.provider === 'unisound'))
  assert.equal(requests.some(request => request.method === 'settings.snapshot'), true, '自动化配置经统一快照同步')
  assert.equal(h.upstream.calls.length, upstreamBefore)
})
