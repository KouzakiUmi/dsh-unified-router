import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { registerImageProvider, __resetImageProviders } from '../lib/image-registry.js'
import { registerUnifiedImageTool } from '../lib/image-tools.js'
import { registerMediaProvider, listMediaProviders, __resetMediaProviders } from '../lib/media-registry.js'
import { registerMediaTools, AUDIO_GENERATE_TOOL, AUDIO_TRANSCRIBE_TOOL, VIDEO_GENERATE_TOOL } from '../lib/media-tools.js'
import { createMediaIntentStore } from '../lib/media-intent-store.js'
import { createMediaTaskStore } from '../lib/media-task-store.js'
import { createMediaBindings } from '../lib/media-bindings.js'
import { sameOriginRequest } from '../lib/media-file-route.js'
import { createUnisoundSpeechProvider } from '../lib/unisound-tools.js'
import { buildAsrProvider } from '../lib/media-speech.js'
import { fixtureProvider, mockAttachments, mockTools, defineToolStub, mockExec, mockFetch, jsonResponse, mp4Bytes } from './media-fixtures.mjs'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2sAAAAASUVORK5CYII=', 'base64')

function treeNodes(tree) {
  if (!tree || typeof tree !== 'object') return []
  return [tree, ...(tree.children || []).flatMap(treeNodes)]
}

function loadToolViews() {
  const registrations = new Map()
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: initial => ({ current: initial }),
    useEffect() {},
    useId: () => 'fixture',
  }
  const context = {
    React, h: React.createElement, URL, AbortController, AbortSignal,
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate,
    navigator: {}, console,
    text: (value, max) => typeof value === 'string' ? value.slice(0, max) : '',
  }
  vm.createContext(context)
  for (const [file, exported] of [
    ['src/client/image-tool-view.js', 'registerImageToolViews'],
    ['src/client/media-tool-view.js', 'registerMediaToolViews'],
  ]) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
      .replace(`export function ${exported}`, `function ${exported}`)
      + `\nglobalThis.__${exported} = ${exported}`
    vm.runInContext(source, context, { filename: file })
  }
  const slots = {
    inject(slot, run) { if (slot === 'tool.call.toolview') for (const dispose of run()) dispose },
    register(spec, component) { registrations.set(spec.key, { spec, component }); return () => registrations.delete(spec.key) },
  }
  context.__registerImageToolViews({ slots })
  context.__registerMediaToolViews({ slots })
  return registrations
}

function imageHarness(t, execute) {
  __resetImageProviders()
  const saved = []
  const tools = mockTools()
  const attachments = {
    async readImage() { return { data: PNG } },
    async saveImage(value) { saved.push(value); return { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', bytes: value.data.length, width: 1, height: 1 } },
  }
  const disposeData = registerImageProvider({
    id: 'fixture-image', title: 'Fixture Image',
    image: { models: ['image-1'], sizes: ['1K'], ratios: ['1:1'], execute },
    resolveContext: async () => ({ id: 'acct-1' }),
  })
  const disposeTool = registerUnifiedImageTool({ tools, defineTool: defineToolStub, attachments, isEnabled: () => true })
  t.after(() => { disposeTool(); disposeData(); __resetImageProviders() })
  return { tool: tools.registered.get('image_generate'), saved }
}

async function mediaHarness(t, provider, handlers = [], allowedInputDirs = []) {
  __resetMediaProviders()
  const dir = await mkdtemp(join(tmpdir(), 'media-safety-'))
  const attachments = mockAttachments()
  const tools = mockTools()
  const intentStore = createMediaIntentStore({ dir })
  const taskStore = createMediaTaskStore({ dir })
  const bindings = createMediaBindings({ dir })
  const fetchImpl = mockFetch(handlers)
  registerMediaProvider(provider)
  const dispose = registerMediaTools({ tools, defineTool: defineToolStub, attachments, fetchImpl, intentStore, taskStore, bindings,
    lookupEntry: async id => listMediaProviders().find(entry => entry.id === id), allowedInputDirs, env: {} })
  t.after(async () => { dispose(); __resetMediaProviders(); await rm(dir, { recursive: true, force: true }) })
  return { tools, attachments, fetchImpl, intentStore, taskStore, bindings, dir }
}

test('图片失败卡只有宿主明确 notSent/meta.retryable 才显示重试', async t => {
  const views = loadToolViews()
  const image = views.get('image_generate')
  const props = image.spec.inject()
  const render = meta => treeNodes(image.component({ ...props, phase: 'result', toolName: 'image_generate', sessionId: 's1',
    block: { kind: 'tool-result', isError: true, meta, call: { name: 'image_generate', argsRaw: JSON.stringify({ prompt: '猫' }) },
      content: [{ type: 'text', text: '失败' }] } }))
  assert.ok(!render(undefined).some(node => node.type?.name === 'ImageToolSessionButton' && node.props.label === '重试'))
  assert.ok(!render({ retryable: false }).some(node => node.type?.name === 'ImageToolSessionButton' && node.props.label === '重试'))
  assert.ok(render({ state: 'failed', retryable: true }).some(node => node.type?.name === 'ImageToolSessionButton' && node.props.label === '重试'))

  const notSent = imageHarness(t, async () => { const error = new Error('账号未提交，请稍后重试。'); error.code = 'not-sent'; throw error })
  const value = await notSent.tool.execute({ prompt: '猫' }, { signal: new AbortController().signal })
  assert.equal(value.state, 'failed')
  assert.equal(value.retryable, true)
  assert.equal(notSent.tool.output.presentationMeta({}, value).retryable, true)

  const unknown = imageHarness(t, async () => { const error = new Error('结果不明，可能已扣费。'); error.code = 'outcome-unknown'; throw error })
  await assert.rejects(unknown.tool.execute({ prompt: '猫' }, { signal: new AbortController().signal }), error => error.code === 'outcome-unknown')
})

test('图片完整产物收到后取消仍完成保存', async t => {
  const controller = new AbortController()
  const h = imageHarness(t, async () => { controller.abort(); return { bytes: PNG } })
  const value = await h.tool.execute({ prompt: '猫' }, { signal: controller.signal })
  assert.equal(value.image.attachmentId, 'sha256:' + 'a'.repeat(64))
  assert.equal(h.saved.length, 1)
})

test('同 root 并发重入共享胜者，不把在途 submitting 误判为结果不明', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const h = await mediaHarness(t, fixtureProvider(), [
    { match: /\/video$/, respond: async () => { await gate; return jsonResponse({ task_id: 'remote-1', status: 'pending' }) } },
    { match: /\/video\/remote-1$/, respond: () => jsonResponse({ status: 'succeeded', url: 'https://cdn.fixture.example/video.mp4', usage: { credits: 1 } }) },
    { match: /\/video\.mp4$/, respond: () => new Response(mp4Bytes(), { headers: { 'content-type': 'video/mp4' } }) },
  ])
  const tool = h.tools.registered.get(VIDEO_GENERATE_TOOL)
  const first = tool.execute({ prompt: '猫' }, mockExec({ callId: 'call-a' }))
  const second = tool.execute({ prompt: '猫' }, mockExec({ callId: 'call-b' }))
  await assert.rejects(tool.execute({ prompt: '狗' }, mockExec({ callId: 'call-c' })), /模型或提示词不一致/)
  while (!h.fetchImpl.calls.some(call => /\/video$/.test(call.url))) await new Promise(resolve => setImmediate(resolve))
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.state, 'done')
  assert.equal(b.state, 'done')
  assert.equal(b.taskId, a.taskId)
  assert.equal(h.fetchImpl.calls.filter(call => /\/video$/.test(call.url)).length, 1, '并发重入只发一次创建 POST')
})

test('音频完整产物收到后取消仍完成保存与媒体绑定', async t => {
  const controller = new AbortController()
  const provider = fixtureProvider()
  provider.audio.tts.parseResponse = async () => {
    controller.abort()
    return { bytes: Buffer.from('ID3fake-mp3'), mediaType: 'audio/mpeg' }
  }
  const h = await mediaHarness(t, provider, [{ match: /\/tts$/, respond: () => jsonResponse({}) }])
  const value = await h.tools.registered.get(AUDIO_GENERATE_TOOL).execute({ text: '你好' }, mockExec({ signal: controller.signal }))
  assert.equal(value.audio.mediaType, 'audio/mpeg')
  assert.equal(h.attachments.files.size, 1)
  assert.ok(await h.bindings.verify({ mediaId: value.mediaId, sessionId: 'session-1',
    token: h.tools.registered.get(AUDIO_GENERATE_TOOL).output.presentationMeta({}, value).mediaUrl.split('token=')[1] }))
})

test('音频 URL 产物在取消后仍取回并保存，不重复合成', async t => {
  const controller = new AbortController()
  const provider = fixtureProvider()
  provider.audio.tts.parseResponse = async () => {
    controller.abort()
    return { url: 'https://cdn.fixture.example/out.mp3' }
  }
  const h = await mediaHarness(t, provider, [
    { match: /\/tts$/, respond: () => jsonResponse({}) },
    { match: /cdn\.fixture\.example/, respond: () => new Response(Buffer.from('ID3fake-mp3')) },
  ])
  const value = await h.tools.registered.get(AUDIO_GENERATE_TOOL).execute({ text: '你好' }, mockExec({ signal: controller.signal }))
  assert.equal(value.audio.mediaType, 'audio/mpeg')
  assert.equal(h.fetchImpl.calls.filter(call => /\/tts$/.test(call.url)).length, 1)
  assert.equal(h.fetchImpl.calls.filter(call => /cdn\.fixture\.example/.test(call.url)).length, 1)
})

test('视频 notSent 的 retryable 生产链路可达输出、meta、任务账本与视图', async t => {
  let posts = 0
  const provider = fixtureProvider()
  const h = await mediaHarness(t, provider, [{ match: /\/video$/, respond: () => { posts++; const error = new Error('账号已停用'); error.notSent = true; error.code = 'auth-changed'; throw error } }])
  const tool = h.tools.registered.get(VIDEO_GENERATE_TOOL)
  const exec = mockExec()
  const first = await tool.execute({ prompt: '猫' }, exec)
  assert.equal(first.state, 'failed')
  assert.equal(first.retryable, true)
  assert.equal(tool.output.presentationMeta({}, first).retryable, true)
  assert.equal((await h.taskStore.findById(first.taskId)).retryable, true)
  const second = await tool.execute({ prompt: '猫' }, exec)
  assert.equal(second.state, 'failed')
  assert.equal(second.retryable, true)
  assert.equal(posts, 1, '同 root 重入不得再次出站')

  const views = loadToolViews()
  const media = views.get('video_generate')
  const nodes = treeNodes(media.component({ ...media.spec.inject(), phase: 'result', toolName: 'video_generate', sessionId: 's1',
    block: { kind: 'tool-result', meta: tool.output.presentationMeta({}, first), content: tool.output.render({}, first),
      call: { name: 'video_generate', argsRaw: JSON.stringify({ prompt: '猫' }) } } }))
  assert.ok(nodes.some(node => node.type?.name === 'MediaToolRetryButton'))
})

test('视频 POST 前凭据解析抛错不遗留 submitting，也不假报结果不明', async t => {
  let resolutions = 0
  const provider = fixtureProvider({ resolveContexts: async () => {
    resolutions++
    if (resolutions === 2) throw new Error('credential read failed')
    return [{ id: 'scope-a', key: 'sk-test' }]
  } })
  const h = await mediaHarness(t, provider)
  const tool = h.tools.registered.get(VIDEO_GENERATE_TOOL)
  const exec = mockExec()
  const first = await tool.execute({ prompt: '猫' }, exec)
  assert.equal(first.state, 'failed')
  assert.equal(first.retryable, true)
  assert.equal((await h.intentStore.read('fixture', 'session-1', 'root-1')).state, 'failed')
  assert.equal((await h.taskStore.findById(first.taskId)).state, 'failed')
  const second = await tool.execute({ prompt: '猫' }, exec)
  assert.equal(second.state, 'failed')
  assert.notEqual(second.state, 'submission-unknown')
  assert.equal(h.fetchImpl.calls.length, 0)
})

test('视频 task 创建失败不遗留 submitting，同 root 重入不假报结果不明', async t => {
  const provider = fixtureProvider()
  const h = await mediaHarness(t, provider)
  const create = h.taskStore.create
  h.taskStore.create = async () => { throw new Error('scope full') }
  const tool = h.tools.registered.get(VIDEO_GENERATE_TOOL)
  const exec = mockExec()
  const first = await tool.execute({ prompt: '猫' }, exec)
  assert.equal(first.state, 'failed')
  assert.equal(first.retryable, true)
  assert.equal((await h.intentStore.read('fixture', 'session-1', 'root-1')).state, 'failed')
  h.taskStore.create = create
  const second = await tool.execute({ prompt: '猫' }, exec)
  assert.equal(second.state, 'failed')
  assert.notEqual(second.state, 'submission-unknown')
  assert.equal(h.fetchImpl.calls.length, 0)
})

test('ASR 不再预过滤 FLAC/AAC/AMR/WebM，会话附件与本地文件均交 provider 识别', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-asr-formats-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const seen = []
  const provider = fixtureProvider()
  provider.audio.asr.models = [{ id: 'asr-all', formats: ['flac', 'aac', 'amr', 'webm'], maxBytes: 1024 * 1024 }]
  provider.audio.asr.request = (args, context, inputs) => { seen.push(inputs); return { url: 'https://api.fixture.example/asr', init: { method: 'POST', body: '{}' } } }
  const h = await mediaHarness(t, provider, [{ match: /\/asr$/, respond: () => jsonResponse({ text: 'ok' }) }], [dir])
  const formats = [
    ['flac', 'audio/flac', Buffer.from('fLaC00000000000000')],
    ['aac', 'audio/aac', Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f, 0xfc])],
    ['amr', 'audio/amr', Buffer.from('#!AMR\n000000000000')],
    ['webm', 'audio/webm', Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00])],
  ]
  for (const [format, mediaType, bytes] of formats) {
    const ref = await h.attachments.saveFileStream({ data: (async function* () { yield bytes })(), name: `a.${format}` })
    const session = { id: 'session-1', deriveMessages: () => [{ role: 'user', content: [{ type: 'file', attachment: { ...ref, mediaType } }] }] }
    const value = await h.tools.registered.get(AUDIO_TRANSCRIBE_TOOL).execute({ attachment_id: ref.attachmentId }, mockExec({ session }))
    assert.equal(value.text, 'ok')
    assert.equal(seen.at(-1).mediaType, mediaType)
    assert.match(seen.at(-1).data, new RegExp(`^data:${mediaType.replace('/', '\\/')};base64,`))

    const file = join(dir, `local.${format}`)
    await writeFile(file, bytes)
    await h.tools.registered.get(AUDIO_TRANSCRIBE_TOOL).execute({ file_path: file }, mockExec({ signal: new AbortController().signal }))
    assert.equal(seen.at(-1).mediaType, mediaType)
  }
  assert.equal(h.fetchImpl.calls.length, formats.length * 2)
})

test('媒体文件同源比较包含 protocol', () => {
  assert.equal(sameOriginRequest(new Request('https://dsh.internal/x', { headers: { origin: 'http://dsh.internal' } })), false)
  assert.equal(sameOriginRequest(new Request('https://dsh.internal/x', { headers: { origin: 'https://dsh.internal' } })), true)
  assert.equal(sameOriginRequest(new Request('https://dsh.internal/x', { headers: { origin: 'null' } })), false)
  assert.equal(sameOriginRequest(new Request('https://dsh.internal/x')), true)
})

test('账号池汇总时间任一已知余额缺失即 at=null，完整时取最旧', async () => {
  const { KIND_RESOURCES } = await import('../lib/channel-specs.js')
  const context = {
    KIND_RESOURCES,
    familyOwnerOf: id => id,
    providerCaps: () => ({}),
    channelSpec: () => ({ kind: 'pack' }),
    balancesFrom: value => value?.accounts ?? [],
    accountsFrom: value => value?.accounts ?? [],
    displayCreditPackages: packages => packages,
    quotaValue: value => String(value),
    quotaPercent: value => `${Math.round(value * 100)}%`,
    apikeyMoney: value => String(value),
    unifiedModelsMode: () => false,
    summarizePoolCredits: rows => ({ known: rows.some(row => Number.isFinite(row.amount)), total: rows.reduce((sum, row) => sum + (Number.isFinite(row.amount) ? row.amount : 0), 0), unit: '积分', hasPackages: false }),
  }
  vm.createContext(context)
  const source = readFileSync(new URL('../src/client/store/quota.js', import.meta.url), 'utf8')
    + '\nglobalThis.__quotaPillData = quotaPillData'
  vm.runInContext(source, context, { filename: 'store/quota.js' })
  const accounts = [{ id: 'a', enabled: true }, { id: 'b', enabled: true }]
  const sample = balances => context.__quotaPillData('fixture', 'pack', { entries: {
    'account.list': { value: { accounts } },
    'credits.balances': { value: { accounts: balances } },
  } })
  const missing = sample([{ accountId: 'a', total: 10, updatedAt: 1000 }, { accountId: 'b', total: 20 }])
  assert.equal(missing.at, null)
  const complete = sample([{ accountId: 'a', total: 10, updatedAt: 2000 }, { accountId: 'b', total: 20, updatedAt: 1000 }])
  assert.equal(complete.at, 1000)
})

test('云知声宿主 ASR 超长转写读回完整文本后清理临时文件', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'unisound-speech-cleanup-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const longText = '字'.repeat(60_001)
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith('/v1/audio/voices/query')) return Response.json({ base_resp: { status_code: 0 }, system_voice: [{ voice_id: 'sys-1' }] })
    if (u.endsWith('/v1/files/upload')) return Response.json({ base_resp: { status_code: 0 }, file_id: 42 })
    if (u.endsWith('/v1/audio/asr/tasks') && init.method === 'POST') return Response.json({ base_resp: { status_code: 0 }, task_id: 't-asr' })
    if (u.includes('/v1/audio/asr/tasks/')) return Response.json({ base_resp: { status_code: 0 }, status: 'success', duration: 1, results: [{ text: longText }] })
    return Response.json({ base_resp: { status_code: 0 } })
  }
  const entry = await createUnisoundSpeechProvider({ resolveContexts: async () => [{ id: 'scope', key: 'sk-test' }],
    isEnabled: () => true, isToolsEnabled: () => true, fetchImpl, outputDir: dir, allowedInputDirs: [dir] })
  const provider = buildAsrProvider(entry, 'unisound')
  const audio = Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '), Buffer.alloc(32)])
  const result = await provider.transcribe({ audio, language: 'auto' }, new AbortController().signal)
  assert.equal(result.text, longText)
  assert.deepEqual(await readdir(dir), [])
})
